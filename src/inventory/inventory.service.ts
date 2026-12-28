import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { paginate } from '../common/pagination';
import type { Prisma, StockMovementType } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface StockChange {
  variantId: string;
  quantity: number; // always positive; direction comes from the method
  type: StockMovementType;
  unitCost?: number;
  purchaseId?: string;
  saleId?: string;
  noteId?: string;
  note?: string;
  createdById?: string;
}

@Injectable()
export class InventoryService {
  constructor(private readonly prisma: PrismaService) {}

  /** Looks up variants by SKU inside a transaction; throws if any is missing. */
  async variantsBySku(tx: Prisma.TransactionClient, skus: string[]) {
    const variants = await tx.productVariant.findMany({
      where: { sku: { in: skus } },
      include: { product: { select: { id: true, name: true, status: true } } },
    });
    const missing = skus.filter((s) => !variants.some((v) => v.sku === s));
    if (missing.length) throw new NotFoundException(`Unknown SKU: ${missing.join(', ')}`);
    return new Map(variants.map((v) => [v.sku, v]));
  }

  /** Products with stock tracking off never gain or lose stock. */
  private async tracked(tx: Prisma.TransactionClient, variantId: string) {
    const v = await tx.productVariant.findUnique({ where: { id: variantId }, select: { product: { select: { trackStock: true } } } });
    return v?.product.trackStock ?? true;
  }

  async stockIn(tx: Prisma.TransactionClient, c: StockChange) {
    if (!(await this.tracked(tx, c.variantId))) return;
    await tx.productVariant.update({ where: { id: c.variantId }, data: { stockQuantity: { increment: c.quantity } } });
    await tx.stockMovement.create({ data: { ...c, quantity: c.quantity } });
  }

  /**
   * Removes stock only if enough is on hand. The conditional UPDATE is atomic, so two storefronts
   * selling the last piece at the same moment cannot both succeed.
   */
  async stockOut(tx: Prisma.TransactionClient, c: StockChange, sku: string) {
    if (!(await this.tracked(tx, c.variantId))) return;
    const res = await tx.productVariant.updateMany({
      where: { id: c.variantId, stockQuantity: { gte: c.quantity } },
      data: { stockQuantity: { decrement: c.quantity } },
    });
    if (res.count === 0) {
      const v = await tx.productVariant.findUnique({ where: { id: c.variantId } });
      throw new ConflictException(`Not enough stock for ${sku}: ${v?.stockQuantity ?? 0} available, ${c.quantity} requested`);
    }
    await tx.stockMovement.create({ data: { ...c, quantity: -c.quantity } });
  }

  /**
   * Moves many SKUs in or out at once: a wholesale order can hold thousands. Rows are locked in a fixed order,
   * so two orders for the last piece can't both succeed and never deadlock. Untracked products are left alone.
   */
  async moveMany(
    tx: Prisma.TransactionClient,
    direction: 'in' | 'out',
    lines: { variantId: string; quantity: number }[],
    common: Omit<StockChange, 'variantId' | 'quantity' | 'unitCost'>,
  ) {
    const wanted = new Map<string, number>();
    for (const l of lines) wanted.set(l.variantId, (wanted.get(l.variantId) ?? 0) + l.quantity);
    const rows = await tx.$queryRaw<{ id: string; sku: string; stock: number }[]>`
      SELECT v.id, v.sku, v."stockQuantity" AS stock FROM "ProductVariant" v JOIN "Product" p ON p.id = v."productId"
      WHERE v.id = ANY(${[...wanted.keys()]}::uuid[]) AND p."trackStock" ORDER BY v.id FOR UPDATE OF v`;
    if (direction === 'out') {
      const short = rows.filter((r) => r.stock < wanted.get(r.id)!);
      if (short.length) {
        const list = short.slice(0, 5).map((r) => `${r.sku}: ${r.stock} available, ${wanted.get(r.id)} requested`);
        throw new ConflictException(`Not enough stock for ${list.join('; ')}${short.length > 5 ? `; and ${short.length - 5} more` : ''}`);
      }
    }
    if (!rows.length) return;
    const sign = direction === 'in' ? 1 : -1;
    const changes = rows.map((r) => ({ variantId: r.id, quantity: sign * wanted.get(r.id)! }));
    await tx.$executeRaw`
      UPDATE "ProductVariant" v SET "stockQuantity" = v."stockQuantity" + d.qty, "updatedAt" = ${new Date()}
      FROM unnest(${changes.map((c) => c.variantId)}::uuid[], ${changes.map((c) => c.quantity)}::int[]) AS d(id, qty)
      WHERE v.id = d.id`;
    await tx.stockMovement.createMany({ data: changes.map((c) => ({ ...common, ...c })) });
  }

  /** Stock list with quantity and value (quantity × product cost price). */
  async stockList(q: { search?: string; categoryId?: string; outOfStock?: boolean; page: number; pageSize: number }) {
    const where: Prisma.ProductVariantWhereInput = {
      isActive: true,
      ...(q.outOfStock ? { stockQuantity: { lte: 0 } } : {}),
      product: {
        categoryId: q.categoryId,
        ...(q.search
          ? { OR: [{ name: { contains: q.search, mode: 'insensitive' } }, { sku: { contains: q.search, mode: 'insensitive' } }] }
          : {}),
      },
    };
    const [variants, total, totals] = await this.prisma.$transaction([
      this.prisma.productVariant.findMany({
        where,
        include: {
          product: {
            select: {
              id: true,
              name: true,
              costPrice: true,
              category: { select: { name: true } },
              images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } },
            },
          },
        },
        orderBy: { sku: 'asc' },
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.productVariant.count({ where }),
      this.prisma.$queryRaw<{ pieces: bigint | null; value: string | null }[]>`
        SELECT SUM(v."stockQuantity") AS pieces, SUM(v."stockQuantity" * p."costPrice") AS value
        FROM "ProductVariant" v JOIN "Product" p ON p.id = v."productId"
        WHERE v."isActive" = true AND v."stockQuantity" > 0`,
    ]);
    return {
      items: variants.map((v) => ({
        variantId: v.id,
        sku: v.sku,
        attributes: v.attributes,
        productId: v.product.id,
        productName: v.product.name,
        category: v.product.category.name,
        imageUrl: v.product.images[0]?.url ?? null,
        quantity: v.stockQuantity,
        costPrice: Number(v.product.costPrice),
        value: Number(v.product.costPrice) * v.stockQuantity,
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
      summary: { totalPieces: Number(totals[0]?.pieces ?? 0), totalValue: Number(totals[0]?.value ?? 0) },
    };
  }

  movements(q: { variantId?: string; page: number; pageSize: number }) {
    return this.prisma.stockMovement.findMany({
      where: { variantId: q.variantId },
      include: { variant: { select: { sku: true } }, createdBy: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      ...paginate(q.page, q.pageSize),
    });
  }
}
