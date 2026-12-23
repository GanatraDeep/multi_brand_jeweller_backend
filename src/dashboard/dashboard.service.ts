import { Injectable } from '@nestjs/common';
import { CompanyScopeValue } from '../common/decorators';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { dayStart } from '../reports/reports.service';

/** Business days are counted in Indian time. Timestamps are stored as UTC without a zone. */
const TZ = 'Asia/Kolkata';

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  /** Key figures for the last `days` days across the companies in scope (stock is shared, so always global). */
  async summary(scope: CompanyScopeValue, days: number) {
    const now = Date.now();
    const dayMs = 24 * 3600 * 1000;
    const dayAgo = (n: number) => new Date(now - n * dayMs).toLocaleDateString('en-CA', { timeZone: TZ });
    // Whole Indian calendar days, today included, so the totals always equal the sum of the daily chart.
    const since = dayStart(dayAgo(days - 1));
    // The same stretch just before it, up to the same time of day, for the "vs previous" change.
    const prevSince = new Date(since.getTime() - days * dayMs);
    const prevUntil = new Date(now - days * dayMs);
    const companyFilter = scope.companyIds
      ? Prisma.sql`AND s."companyId" IN (${Prisma.join(scope.companyIds.map((id) => Prisma.sql`${id}::uuid`))})`
      : Prisma.empty;
    // Central purchases (no company) count in the "All brands" view only.
    const purchaseCompanyFilter = scope.companyIds
      ? Prisma.sql`AND (p."companyId" IN (${Prisma.join(scope.companyIds.map((id) => Prisma.sql`${id}::uuid`))})${
          scope.includeCentral ? Prisma.sql` OR p."companyId" IS NULL` : Prisma.empty
        })`
      : Prisma.empty;

    const [
      totals,
      purchases,
      outstanding,
      payable,
      byDay,
      byStorefront,
      topProducts,
      stock,
      lowStock,
      outOfStock,
      prevSales,
      prevPurchases,
      purchasesByDay,
    ] = await Promise.all([
      this.prisma.$queryRaw<{ total: string | null; count: bigint; collected: string | null }[]>`
          SELECT SUM(s.total) AS total, COUNT(*) AS count, SUM(s."amountPaid") AS collected
          FROM "Sale" s WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${since} ${companyFilter}`,
      this.prisma.$queryRaw<{ total: string | null; count: bigint }[]>`
          SELECT SUM(p.total) AS total, COUNT(*) AS count
          FROM "Purchase" p WHERE p."purchaseDate" >= ${since} ${purchaseCompanyFilter}`,
      this.prisma.$queryRaw<{ due: string | null }[]>`
          SELECT SUM(s.total - s."amountPaid") AS due
          FROM "Sale" s WHERE s.status <> 'CANCELLED' ${companyFilter}`,
      this.prisma.$queryRaw<{ due: string | null }[]>`
          SELECT SUM(p.total - p."amountPaid") AS due FROM "Purchase" p WHERE true ${purchaseCompanyFilter}`,
      this.prisma.$queryRaw<{ day: string; total: string; count: bigint }[]>`
          SELECT to_char(date_trunc('day', (s."saleDate" AT TIME ZONE 'UTC') AT TIME ZONE ${TZ}), 'YYYY-MM-DD') AS day,
                 SUM(s.total) AS total, COUNT(*) AS count
          FROM "Sale" s WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${since} ${companyFilter}
          GROUP BY 1 ORDER BY 1`,
      this.prisma.$queryRaw<{ id: string | null; name: string | null; total: string; count: bigint }[]>`
          SELECT sf.id, sf.name, SUM(s.total) AS total, COUNT(*) AS count
          FROM "Sale" s LEFT JOIN "Storefront" sf ON sf.id = s."storefrontId"
          WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${since} ${companyFilter}
          GROUP BY sf.id, sf.name ORDER BY total DESC`,
      this.prisma.$queryRaw<{ sku: string; name: string; quantity: bigint; revenue: string }[]>`
          SELECT i.sku, i."productName" AS name, SUM(i.quantity) AS quantity, SUM(i."lineTotal") AS revenue
          FROM "SaleItem" i JOIN "Sale" s ON s.id = i."saleId"
          WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${since} ${companyFilter}
          GROUP BY i.sku, i."productName" ORDER BY revenue DESC LIMIT 5`,
      this.prisma.$queryRaw<{ pieces: bigint | null; value: string | null }[]>`
          SELECT SUM(v."stockQuantity") AS pieces, SUM(v."stockQuantity" * p."costPrice") AS value
          FROM "ProductVariant" v JOIN "Product" p ON p.id = v."productId"
          WHERE v."isActive" AND v."stockQuantity" > 0`,
      this.prisma.productVariant.findMany({
        where: { isActive: true, stockQuantity: { gt: 0, lte: 5 }, product: { status: 'ACTIVE' } },
        select: {
          sku: true,
          stockQuantity: true,
          product: { select: { name: true, images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } } } },
        },
        orderBy: { stockQuantity: 'asc' },
        take: 6,
      }),
      this.prisma.productVariant.count({ where: { isActive: true, stockQuantity: { lte: 0 }, product: { status: 'ACTIVE' } } }),
      this.prisma.$queryRaw<{ total: string | null; count: bigint; collected: string | null }[]>`
          SELECT SUM(s.total) AS total, COUNT(*) AS count, SUM(s."amountPaid") AS collected
          FROM "Sale" s WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${prevSince} AND s."saleDate" < ${prevUntil} ${companyFilter}`,
      this.prisma.$queryRaw<{ total: string | null }[]>`
          SELECT SUM(p.total) AS total FROM "Purchase" p
          WHERE p."purchaseDate" >= ${prevSince} AND p."purchaseDate" < ${prevUntil} ${purchaseCompanyFilter}`,
      this.prisma.$queryRaw<{ day: string; total: string }[]>`
          SELECT to_char((p."purchaseDate" AT TIME ZONE 'UTC') AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS day, SUM(p.total) AS total
          FROM "Purchase" p WHERE p."purchaseDate" >= ${since} ${purchaseCompanyFilter} GROUP BY 1`,
    ]);

    // One point per day, zeros included, so the trend line has no gaps.
    const series = new Map(byDay.map((d) => [d.day, d]));
    const bought = new Map(purchasesByDay.map((d) => [d.day, Number(d.total)]));
    const salesByDay = Array.from({ length: days }, (_, i) => {
      const day = dayAgo(days - 1 - i);
      const row = series.get(day);
      return { date: day, total: Number(row?.total ?? 0), orders: Number(row?.count ?? 0), purchases: bought.get(day) ?? 0 };
    });

    return {
      days,
      sales: { total: Number(totals[0]?.total ?? 0), orders: Number(totals[0]?.count ?? 0), collected: Number(totals[0]?.collected ?? 0) },
      purchases: { total: Number(purchases[0]?.total ?? 0), count: Number(purchases[0]?.count ?? 0) },
      previous: {
        sales: Number(prevSales[0]?.total ?? 0),
        orders: Number(prevSales[0]?.count ?? 0),
        collected: Number(prevSales[0]?.collected ?? 0),
        purchases: Number(prevPurchases[0]?.total ?? 0),
      },
      receivable: Number(outstanding[0]?.due ?? 0),
      payable: Number(payable[0]?.due ?? 0),
      salesByDay,
      salesByStorefront: byStorefront.map((r) => ({
        storefrontId: r.id,
        name: r.name ?? 'Direct (ERP / phone)',
        total: Number(r.total),
        orders: Number(r.count),
      })),
      topProducts: topProducts.map((r) => ({ sku: r.sku, name: r.name, quantity: Number(r.quantity), revenue: Number(r.revenue) })),
      stock: { pieces: Number(stock[0]?.pieces ?? 0), value: Number(stock[0]?.value ?? 0), outOfStock },
      lowStock: lowStock.map((v) => ({
        sku: v.sku,
        name: v.product.name,
        quantity: v.stockQuantity,
        imageUrl: v.product.images[0]?.url ?? null,
      })),
    };
  }
}
