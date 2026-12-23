import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** At most this many labels lines in one answer; more than a day's printing. */
export const MAX_LABEL_ITEMS = 10_000;

const list = (v: unknown) =>
  typeof v === 'string'
    ? v
        .split(/[,\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    : v;

export const labelItemsQuery = z.object({
  /** Product SKUs (every variant) or variant SKUs, separated by commas or spaces. */
  codes: z.preprocess(list, z.array(z.string().max(40)).max(MAX_LABEL_ITEMS)).optional(),
  categoryId: z.uuid().optional(),
  /** Only products listed on this storefront. */
  storefrontId: z.uuid().optional(),
  status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']).optional(),
  inStock: z.enum(['true', 'false']).optional(),
  /** Products added on or after this day (YYYY-MM-DD). */
  since: z.iso.date().optional(),
  /** Product SKU range, both ends included, e.g. RG001 to RG150. */
  skuFrom: z.string().max(40).optional(),
  skuTo: z.string().max(40).optional(),
  search: z.string().max(100).optional(),
  /** Only count the matches. */
  countOnly: z.enum(['true', 'false']).optional(),
});
type LabelItemsQuery = z.infer<typeof labelItemsQuery>;

/** Items to print barcode labels for, one per SKU, picked by filters instead of one by one. */
@Controller('admin/labels')
export class LabelItemsController {
  constructor(private readonly prisma: PrismaService) {}

  @RequirePermission(PERMISSIONS.productsRead)
  @Get('items')
  async items(@Query(new ZodPipe(labelItemsQuery)) q: LabelItemsQuery) {
    const product: Prisma.ProductWhereInput = {
      categoryId: q.categoryId,
      status: q.status,
      ...(q.storefrontId ? { storefronts: { some: { storefrontId: q.storefrontId } } } : {}),
      ...(q.since ? { createdAt: { gte: new Date(`${q.since}T00:00:00+05:30`) } } : {}),
      ...(q.skuFrom || q.skuTo
        ? { sku: { ...(q.skuFrom ? { gte: q.skuFrom.toUpperCase() } : {}), ...(q.skuTo ? { lte: q.skuTo.toUpperCase() } : {}) } }
        : {}),
      ...(q.search
        ? {
            OR: [{ name: { contains: q.search, mode: 'insensitive' } }, { sku: { contains: q.search, mode: 'insensitive' } }],
          }
        : {}),
    };
    const where: Prisma.ProductVariantWhereInput = {
      isActive: true,
      product,
      ...(q.inStock === 'true' ? { stockQuantity: { gt: 0 } } : {}),
      ...(q.codes?.length
        ? { OR: [{ sku: { in: q.codes, mode: 'insensitive' } }, { product: { sku: { in: q.codes, mode: 'insensitive' } } }] }
        : {}),
    };
    if (q.countOnly === 'true') {
      const [count, stock] = await Promise.all([
        this.prisma.productVariant.count({ where }),
        this.prisma.productVariant.aggregate({ where, _sum: { stockQuantity: true } }),
      ]);
      return { count, stock: Math.max(0, stock._sum.stockQuantity ?? 0), items: [] };
    }
    const variants = await this.prisma.productVariant.findMany({
      where,
      take: MAX_LABEL_ITEMS + 1,
      orderBy: { sku: 'asc' },
      select: {
        sku: true,
        attributes: true,
        stockQuantity: true,
        product: {
          select: {
            name: true,
            category: { select: { name: true } },
            images: { orderBy: { sortOrder: 'asc' }, take: 1, select: { url: true } },
            storefronts: { select: { storefrontId: true, price: true, discountPercent: true } },
          },
        },
      },
    });
    const items = variants.slice(0, MAX_LABEL_ITEMS).map((v) => ({
      sku: v.sku,
      name: v.product.name,
      variant: Object.values((v.attributes ?? {}) as Record<string, string>).join(' / '),
      category: v.product.category.name,
      imageUrl: v.product.images[0]?.url,
      stock: v.stockQuantity,
      prices: v.product.storefronts.map((l) => {
        const mrp = Number(l.price);
        return { storefrontId: l.storefrontId, mrp, price: Math.round(mrp * (1 - Number(l.discountPercent) / 100) * 100) / 100 };
      }),
    }));
    return {
      count: items.length,
      stock: items.reduce((s, i) => s + Math.max(0, i.stock), 0),
      items,
      truncated: variants.length > MAX_LABEL_ITEMS,
    };
  }
}
