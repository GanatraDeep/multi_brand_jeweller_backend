import { Injectable, NotFoundException } from '@nestjs/common';
import { paginate } from '../common/pagination';
import { formatSku, variantSku } from '../catalog/sku';
import type { Prisma } from '../generated/prisma/client';
import { InventoryService } from '../inventory/inventory.service';
import { PrismaService } from '../prisma/prisma.service';
import type { BulkProductsInput, ListingInput, ProductInput, ProductSheetEdit } from './products.schemas';

const productInclude = {
  category: { select: { id: true, name: true, skuPrefix: true } },
  images: { orderBy: { sortOrder: 'asc' } },
  variants: { orderBy: { sku: 'asc' } },
  storefronts: { include: { storefront: { select: { id: true, name: true, slug: true } } } },
} satisfies Prisma.ProductInclude;

/**
 * Creates a product inside a transaction: the next category SKU, its variants (or one SKU with options),
 * images and storefront listings. Used for direct adds and for new designs on a purchase.
 */
export async function createProductInTx(tx: Prisma.TransactionClient, input: Omit<ProductInput, 'openingStock'>) {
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
      weightGrams: input.weightGrams,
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
}

/** Sets a product's price on some storefronts, listing it where it is new. Discount, MOQ and visibility stay as they are. */
export async function setPricesInTx(tx: Prisma.TransactionClient, productId: string, prices: { storefrontId: string; price: number }[]) {
  for (const { storefrontId, price } of prices) {
    await tx.storefrontProduct.upsert({
      where: { storefrontId_productId: { storefrontId, productId } },
      create: { storefrontId, productId, price },
      update: { price },
    });
  }
}

/** A new product's variants in the order of its `variants` input (RG001-01, -02 … -100 sorted by number). */
export function variantsInOrder<T extends { sku: string }>(variants: T[]): T[] {
  const n = (sku: string) => Number(sku.split('-').pop()) || 0;
  return [...variants].sort((a, b) => n(a.sku) - n(b.sku));
}

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
  ) {}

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

  /** Creates a product with an auto-generated category SKU, its variants, images, listings and any opening stock. */
  async create(input: ProductInput, userId?: string) {
    return this.prisma
      .$transaction(async (tx) => {
        const product = await createProductInTx(tx, input);
        const opening = input.openingStock ?? [];
        if (product.trackStock && opening.some((q) => q > 0)) {
          // A single-SKU product takes the total; otherwise quantities follow the variant order.
          const perVariant = product.variants.length === 1 ? [opening.reduce((a, b) => a + b, 0)] : opening;
          for (const [i, v] of variantsInOrder(product.variants).entries()) {
            const quantity = perVariant[i] ?? 0;
            if (quantity > 0)
              await this.inventory.stockIn(tx, {
                variantId: v.id,
                quantity,
                type: 'ADJUSTMENT',
                unitCost: Number(product.costPrice),
                note: 'Opening stock',
                createdById: userId,
              });
          }
          return tx.product.findUniqueOrThrow({ where: { id: product.id }, include: productInclude });
        }
        return product;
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

  /** Applies one row of the bulk-update sheet in a single transaction. */
  async applySheetEdit(edit: ProductSheetEdit) {
    const { productId } = edit;
    if (edit.images) await this.setImages(productId, edit.images);
    await this.prisma.$transaction(async (tx) => {
      if (edit.data && Object.keys(edit.data).length) await tx.product.update({ where: { id: productId }, data: edit.data });
      for (const l of edit.listings ?? []) {
        const where = { storefrontId_productId: { storefrontId: l.storefrontId, productId } };
        if (l.remove) {
          await tx.storefrontProduct.deleteMany({ where: { storefrontId: l.storefrontId, productId } });
          continue;
        }
        const set = l.set ?? {};
        const current = await tx.storefrontProduct.findUnique({ where });
        if (current) await tx.storefrontProduct.update({ where, data: set });
        else if (set.price !== undefined)
          await tx.storefrontProduct.create({
            data: {
              productId,
              storefrontId: l.storefrontId,
              price: set.price,
              discountPercent: set.discountPercent ?? 0,
              moq: set.moq ?? null,
              isVisible: set.isVisible ?? true,
            },
          });
      }
    });
  }

  /** Changes only the prices, leaving each listing's discount, MOQ, visibility and images alone. */
  async setPrices(productId: string, prices: { storefrontId: string; price: number }[]) {
    await this.prisma.$transaction((tx) => setPricesInTx(tx, productId, prices));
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
