import { Injectable, NotFoundException } from '@nestjs/common';
import { paginate } from '../common/pagination';
import { formatSku, variantSku } from '../catalog/sku';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { BulkProductsInput, ListingInput, ProductInput } from './products.schemas';

const productInclude = {
  category: { select: { id: true, name: true, skuPrefix: true } },
  images: { orderBy: { sortOrder: 'asc' } },
  variants: { orderBy: { sku: 'asc' } },
  storefronts: { include: { storefront: { select: { id: true, name: true, slug: true } } } },
} satisfies Prisma.ProductInclude;

@Injectable()
export class ProductsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(q: { search?: string; categoryId?: string; status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED'; page: number; pageSize: number }) {
    const where: Prisma.ProductWhereInput = {
      categoryId: q.categoryId,
      status: q.status,
      ...(q.search
        ? { OR: [{ name: { contains: q.search, mode: 'insensitive' } }, { sku: { contains: q.search, mode: 'insensitive' } }] }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.product.findMany({ where, include: productInclude, orderBy: { createdAt: 'desc' }, ...paginate(q.page, q.pageSize) }),
      this.prisma.product.count({ where }),
    ]);
    return { items: items.map(withStock), total, page: q.page, pageSize: q.pageSize };
  }

  async get(id: string) {
    const product = await this.prisma.product.findUnique({ where: { id }, include: productInclude });
    if (!product) throw new NotFoundException();
    return withStock(product);
  }

  /** Creates a product with an auto-generated category SKU, its variants, images and storefront listings. */
  async create(input: ProductInput) {
    return this.prisma
      .$transaction(async (tx) => {
        // Atomic increment: concurrent creates in the same category never get the same number.
        const category = await tx.category.update({
          where: { id: input.categoryId },
          data: { nextSkuNumber: { increment: 1 } },
        });
        const sku = formatSku(category.skuPrefix, category.nextSkuNumber - 1, category.skuPadding);

        // Per-variant stock gives each combination its own SKU; otherwise one SKU, with the choices kept as options.
        const byVariant = input.stockByVariant ?? category.stockByVariant;
        const options: Record<string, string[]> = {};
        if (!byVariant) {
          for (const v of input.variants) {
            for (const [k, val] of Object.entries(v)) {
              const values = options[k] ?? [];
              if (!values.includes(val)) values.push(val);
              options[k] = values;
            }
          }
        }
        const variants =
          input.variants.length === 0 || !byVariant
            ? [{ sku, attributes: {} }]
            : input.variants.map((attributes, i) => ({ sku: variantSku(sku, i + 1), attributes }));

        const product = await tx.product.create({
          data: {
            sku,
            name: input.name,
            description: input.description,
            categoryId: input.categoryId,
            status: input.status,
            costPrice: input.costPrice,
            trackStock: input.trackStock,
            options,
            variants: { create: variants },
            images: { create: input.images.map((img, i) => ({ ...img, sortOrder: i })) },
          },
          include: { images: true },
        });

        for (const listing of input.listings) {
          await tx.storefrontProduct.create({ data: toListingData(product.id, product.images, listing) });
        }
        return tx.product.findUniqueOrThrow({ where: { id: product.id }, include: productInclude });
      })
      .then(withStock);
  }

  async update(id: string, data: Prisma.ProductUpdateInput) {
    await this.get(id);
    await this.prisma.product.update({ where: { id }, data });
    return this.get(id);
  }

  /**
   * Bulk actions on many products. "delete" removes products with no orders, purchases or stock history;
   * those with history are archived instead so past bills stay intact.
   */
  async bulk(input: BulkProductsInput) {
    const statusFor = { archive: 'ARCHIVED', activate: 'ACTIVE', draft: 'DRAFT' } as const;
    if (input.action === 'trackStock' || input.action === 'untrackStock') {
      const r = await this.prisma.product.updateMany({
        where: { id: { in: input.ids } },
        data: { trackStock: input.action === 'trackStock' },
      });
      return { updated: r.count, deleted: 0, archived: 0 };
    }
    if (input.action !== 'delete') {
      const r = await this.prisma.product.updateMany({ where: { id: { in: input.ids } }, data: { status: statusFor[input.action] } });
      return { updated: r.count, deleted: 0, archived: 0 };
    }
    const withHistory = await this.prisma.product.findMany({
      where: {
        id: { in: input.ids },
        variants: { some: { OR: [{ saleItems: { some: {} } }, { purchaseItems: { some: {} } }, { stockMovements: { some: {} } }] } },
      },
      select: { id: true },
    });
    const keep = new Set(withHistory.map((p) => p.id));
    const removable = input.ids.filter((id) => !keep.has(id));
    await this.prisma.$transaction([
      this.prisma.storefrontProduct.deleteMany({ where: { productId: { in: removable } } }),
      this.prisma.product.deleteMany({ where: { id: { in: removable } } }),
      this.prisma.product.updateMany({ where: { id: { in: [...keep] } }, data: { status: 'ARCHIVED' } }),
    ]);
    return { updated: 0, deleted: removable.length, archived: keep.size };
  }

  /**
   * Sets the product's images in order. Images kept by URL keep their id (so brand listings
   * that pick specific images stay intact); removed images are dropped from every listing too.
   */
  async setImages(productId: string, images: { url: string; alt?: string }[]) {
    await this.get(productId);
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.productImage.findMany({ where: { productId } });
      const keep = new Set(images.map((i) => i.url));
      const removed = existing.filter((e) => !keep.has(e.url)).map((e) => e.id);
      if (removed.length) {
        await tx.productImage.deleteMany({ where: { id: { in: removed } } });
        const listings = await tx.storefrontProduct.findMany({ where: { productId } });
        for (const l of listings) {
          const imageIds = l.imageIds.filter((id) => !removed.includes(id));
          if (imageIds.length !== l.imageIds.length) await tx.storefrontProduct.update({ where: { id: l.id }, data: { imageIds } });
        }
      }
      for (const [sortOrder, img] of images.entries()) {
        const found = existing.find((e) => e.url === img.url);
        if (found) await tx.productImage.update({ where: { id: found.id }, data: { sortOrder, alt: img.alt ?? found.alt } });
        else await tx.productImage.create({ data: { productId, url: img.url, alt: img.alt, sortOrder } });
      }
    });
    return this.get(productId);
  }

  /** Creates or replaces this product's listing on one storefront (price, discount, MOQ, images). */
  async upsertListing(productId: string, listing: ListingInput) {
    const images = await this.prisma.productImage.findMany({ where: { productId } });
    const data = toListingData(productId, images, listing);
    await this.prisma.storefrontProduct.upsert({
      where: { storefrontId_productId: { storefrontId: listing.storefrontId, productId } },
      create: data,
      update: data,
    });
    return this.get(productId);
  }
}

function toListingData(productId: string, images: { id: string; url: string }[], l: ListingInput) {
  const imageIds = l.imageUrls.map((url) => images.find((img) => img.url === url)?.id).filter((id): id is string => Boolean(id));
  return {
    productId,
    storefrontId: l.storefrontId,
    price: l.price,
    discountPercent: l.discountPercent,
    moq: l.moq ?? null,
    isVisible: l.isVisible,
    imageIds,
    randomizeImages: l.randomizeImages,
  };
}

function withStock<T extends { variants: { stockQuantity: number }[] }>(p: T) {
  return { ...p, stockQuantity: p.variants.reduce((sum, v) => sum + v.stockQuantity, 0) };
}
