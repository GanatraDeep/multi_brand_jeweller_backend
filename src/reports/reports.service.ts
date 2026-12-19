import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { CompanyScopeValue } from '../common/decorators';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** Business days are Indian days; stored timestamps are UTC. */
const TZ = 'Asia/Kolkata';
const OFFSET = '+05:30';

export const todayIst = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });

/** Start of an Indian calendar day (YYYY-MM-DD) as a UTC instant. */
export const dayStart = (d: string) => new Date(`${d}T00:00:00${OFFSET}`);
const addDays = (d: string, n: number) => new Date(dayStart(d).getTime() + n * 86400000).toLocaleDateString('en-CA', { timeZone: TZ });

export interface Range {
  from: string;
  to: string;
}

/** Inclusive date range, defaulting to the last 30 days. */
export function range(from?: string, to?: string): Range & { start: Date; end: Date } {
  const t = to ?? todayIst();
  const f = from ?? addDays(t, -29);
  if (f > t) throw new BadRequestException('"From" must be on or before "To"');
  return { from: f, to: t, start: dayStart(f), end: dayStart(addDays(t, 1)) };
}

/** Indian financial year (1 April) that contains the given day. */
const fyStart = (d: string) => {
  const [y, m] = d.split('-').map(Number);
  return dayStart(`${m >= 4 ? y : y - 1}-04-01`);
};

const uuidList = (ids: string[]) => Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));
const n = (v: unknown) => Number(v ?? 0);

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private salesFilter(scope: CompanyScopeValue, alias = 's') {
    return scope.companyIds ? Prisma.sql`AND ${Prisma.raw(`${alias}."companyId"`)} IN (${uuidList(scope.companyIds)})` : Prisma.empty;
  }

  /** Purchases and their payments: a company's own, plus central ones in the all-brands view. */
  private purchaseFilter(scope: CompanyScopeValue, alias = 'p') {
    if (!scope.companyIds) return Prisma.empty;
    const col = Prisma.raw(`${alias}."companyId"`);
    return scope.includeCentral
      ? Prisma.sql`AND (${col} IN (${uuidList(scope.companyIds)}) OR ${col} IS NULL)`
      : Prisma.sql`AND ${col} IN (${uuidList(scope.companyIds)})`;
  }

  /** Daily closing report for one day: stock, sales, purchases, money in and out, outstanding. */
  async daily(scope: CompanyScopeValue, date = todayIst()) {
    const start = dayStart(date);
    const end = dayStart(addDays(date, 1));
    const fy = fyStart(date);
    const sf = this.salesFilter(scope);
    const pf = this.purchaseFilter(scope);
    const payS = this.salesFilter(scope, 'pay');
    const payP = this.purchaseFilter(scope, 'pay');

    const [sales, purchases, salePays, purchasePays, receivable, payable, stock, outOfStock, perCompany] = await Promise.all([
      this.prisma.$queryRaw<{ total: string; count: bigint; paid: string }[]>`
        SELECT COALESCE(SUM(s.total),0) AS total, COUNT(*) AS count, COALESCE(SUM(s."amountPaid"),0) AS paid
        FROM "Sale" s WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${start} AND s."saleDate" < ${end} ${sf}`,
      this.prisma.$queryRaw<{ total: string; count: bigint; paid: string }[]>`
        SELECT COALESCE(SUM(p.total),0) AS total, COUNT(*) AS count, COALESCE(SUM(p."amountPaid"),0) AS paid
        FROM "Purchase" p WHERE p."purchaseDate" >= ${start} AND p."purchaseDate" < ${end} ${pf}`,
      this.prisma.$queryRaw<{ method: string; amount: string }[]>`
        SELECT pay.method, SUM(pay.amount) AS amount FROM "Payment" pay
        WHERE pay."saleId" IS NOT NULL AND pay."paidAt" >= ${start} AND pay."paidAt" < ${end} ${payS} GROUP BY pay.method`,
      this.prisma.$queryRaw<{ method: string; amount: string }[]>`
        SELECT pay.method, SUM(pay.amount) AS amount FROM "Payment" pay
        WHERE pay."purchaseId" IS NOT NULL AND pay."paidAt" >= ${start} AND pay."paidAt" < ${end} ${payP} GROUP BY pay.method`,
      this.prisma.$queryRaw<{ fy: string; all: string }[]>`
        SELECT COALESCE(SUM(s.total - s."amountPaid") FILTER (WHERE s."saleDate" >= ${fy}),0) AS fy,
               COALESCE(SUM(s.total - s."amountPaid"),0) AS all
        FROM "Sale" s WHERE s.status <> 'CANCELLED' AND s."saleDate" < ${end} ${sf}`,
      this.prisma.$queryRaw<{ fy: string; all: string }[]>`
        SELECT COALESCE(SUM(p.total - p."amountPaid") FILTER (WHERE p."purchaseDate" >= ${fy}),0) AS fy,
               COALESCE(SUM(p.total - p."amountPaid"),0) AS all
        FROM "Purchase" p WHERE p."purchaseDate" < ${end} ${pf}`,
      this.prisma.$queryRaw<{ pieces: bigint | null; value: string | null }[]>`
        SELECT SUM(v."stockQuantity") AS pieces, SUM(v."stockQuantity" * p."costPrice") AS value
        FROM "ProductVariant" v JOIN "Product" p ON p.id = v."productId" WHERE v."isActive" AND v."stockQuantity" > 0`,
      this.prisma.productVariant.findMany({
        where: { isActive: true, stockQuantity: { lte: 0 }, product: { status: 'ACTIVE' } },
        select: {
          sku: true,
          product: {
            select: {
              name: true,
              category: { select: { name: true } },
              images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } },
            },
          },
        },
        orderBy: { sku: 'asc' },
        take: 100,
      }),
      this.prisma.$queryRaw<{ id: string; name: string; sales: string; orders: bigint; collected: string; receivable: string }[]>`
        SELECT c.id, c.name,
          COALESCE((SELECT SUM(s.total) FROM "Sale" s WHERE s."companyId" = c.id AND s.status <> 'CANCELLED' AND s."saleDate" >= ${start} AND s."saleDate" < ${end}),0) AS sales,
          (SELECT COUNT(*) FROM "Sale" s WHERE s."companyId" = c.id AND s.status <> 'CANCELLED' AND s."saleDate" >= ${start} AND s."saleDate" < ${end}) AS orders,
          COALESCE((SELECT SUM(pay.amount) FROM "Payment" pay WHERE pay."companyId" = c.id AND pay."saleId" IS NOT NULL AND pay."paidAt" >= ${start} AND pay."paidAt" < ${end}),0) AS collected,
          COALESCE((SELECT SUM(s.total - s."amountPaid") FROM "Sale" s WHERE s."companyId" = c.id AND s.status <> 'CANCELLED' AND s."saleDate" < ${end}),0) AS receivable
        FROM "Company" c WHERE true ${scope.companyIds ? Prisma.sql`AND c.id IN (${uuidList(scope.companyIds)})` : Prisma.empty}
        ORDER BY c.name`,
    ]);

    const byMethod = (rows: { method: string; amount: string }[]) => {
      const out = { CASH: 0, UPI: 0, BANK_TRANSFER: 0, CARD: 0, OTHER: 0 } as Record<string, number>;
      for (const r of rows) out[r.method] = (out[r.method] ?? 0) + n(r.amount);
      return out;
    };
    const received = byMethod(salePays);
    const paidOut = byMethod(purchasePays);
    const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
    const online = (o: Record<string, number>) => sum(o) - (o.CASH ?? 0);
    const s0 = sales[0];
    const p0 = purchases[0];

    return {
      date,
      inventory: {
        pieces: n(stock[0]?.pieces),
        value: n(stock[0]?.value),
        outOfStock: outOfStock.map((v) => ({
          sku: v.sku,
          name: v.product.name,
          category: v.product.category.name,
          imageUrl: v.product.images[0]?.url ?? null,
        })),
      },
      sales: {
        total: n(s0?.total),
        orders: n(s0?.count),
        paidAtSale: n(s0?.paid),
        credit: n(s0?.total) - n(s0?.paid),
        received,
        receivedTotal: sum(received),
      },
      purchases: { total: n(p0?.total), bills: n(p0?.count), credit: n(p0?.total) - n(p0?.paid), paid: paidOut, paidTotal: sum(paidOut) },
      outstanding: {
        receivableThisYear: n(receivable[0]?.fy),
        receivableTillDate: n(receivable[0]?.all),
        payableThisYear: n(payable[0]?.fy),
        payableTillDate: n(payable[0]?.all),
      },
      cashBank: {
        cashIn: received.CASH ?? 0,
        cashOut: paidOut.CASH ?? 0,
        cashNet: (received.CASH ?? 0) - (paidOut.CASH ?? 0),
        onlineIn: online(received),
        onlineOut: online(paidOut),
        onlineNet: online(received) - online(paidOut),
      },
      companies: perCompany.map((c) => ({
        id: c.id,
        name: c.name,
        sales: n(c.sales),
        orders: n(c.orders),
        collected: n(c.collected),
        receivable: n(c.receivable),
      })),
    };
  }

  /** Stock movement per SKU over a range: opening, in, out and closing, valued at cost. */
  async stock(q: { from?: string; to?: string; categoryId?: string; search?: string }) {
    const r = range(q.from, q.to);
    const cat = q.categoryId ? Prisma.sql`AND p."categoryId" = ${q.categoryId}::uuid` : Prisma.empty;
    const search = q.search ? Prisma.sql`AND (v.sku ILIKE ${`%${q.search}%`} OR p.name ILIKE ${`%${q.search}%`})` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<
      {
        sku: string;
        name: string;
        category: string;
        cost: string;
        imageUrl: string | null;
        opening: bigint;
        inward: bigint;
        outward: bigint;
        closing: bigint;
      }[]
    >`
      SELECT v.sku, p.name, c.name AS category, p."costPrice" AS cost,
        (SELECT i.url FROM "ProductImage" i WHERE i."productId" = p.id ORDER BY i."sortOrder" LIMIT 1) AS "imageUrl",
        COALESCE(SUM(m.quantity) FILTER (WHERE m."createdAt" < ${r.start}),0) AS opening,
        COALESCE(SUM(m.quantity) FILTER (WHERE m."createdAt" >= ${r.start} AND m."createdAt" < ${r.end} AND m.quantity > 0),0) AS inward,
        COALESCE(-SUM(m.quantity) FILTER (WHERE m."createdAt" >= ${r.start} AND m."createdAt" < ${r.end} AND m.quantity < 0),0) AS outward,
        COALESCE(SUM(m.quantity) FILTER (WHERE m."createdAt" < ${r.end}),0) AS closing
      FROM "ProductVariant" v
      JOIN "Product" p ON p.id = v."productId"
      JOIN "Category" c ON c.id = p."categoryId"
      LEFT JOIN "StockMovement" m ON m."variantId" = v.id
      WHERE v."isActive" ${cat} ${search}
      GROUP BY v.id, v.sku, p.id, p.name, c.name, p."costPrice"
      ORDER BY v.sku`;
    const items = rows.map((x) => ({
      sku: x.sku,
      name: x.name,
      category: x.category,
      imageUrl: x.imageUrl,
      opening: n(x.opening),
      inward: n(x.inward),
      outward: n(x.outward),
      closing: n(x.closing),
      closingValue: n(x.closing) * n(x.cost),
      status: n(x.closing) <= 0 ? 'OUT' : n(x.closing) <= 5 ? 'LOW' : 'IN',
    }));
    const t = (k: 'opening' | 'inward' | 'outward' | 'closing' | 'closingValue') => items.reduce((s, i) => s + i[k], 0);
    return {
      from: r.from,
      to: r.to,
      items,
      totals: { opening: t('opening'), inward: t('inward'), outward: t('outward'), closing: t('closing'), closingValue: t('closingValue') },
    };
  }

  /** SKUs in stock that sold nothing in the range, oldest last sale first. */
  async nonMoving(scope: CompanyScopeValue, q: { from?: string; to?: string; categoryId?: string }) {
    const r = range(q.from, q.to);
    const sf = this.salesFilter(scope);
    const cat = q.categoryId ? Prisma.sql`AND p."categoryId" = ${q.categoryId}::uuid` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<
      {
        sku: string;
        name: string;
        category: string;
        quantity: number;
        cost: string;
        imageUrl: string | null;
        lastSold: Date | null;
        addedAt: Date;
      }[]
    >`
      SELECT v.sku, p.name, c.name AS category, v."stockQuantity" AS quantity, p."costPrice" AS cost, v."createdAt" AS "addedAt",
        (SELECT i.url FROM "ProductImage" i WHERE i."productId" = p.id ORDER BY i."sortOrder" LIMIT 1) AS "imageUrl",
        (SELECT MAX(s."saleDate") FROM "SaleItem" si JOIN "Sale" s ON s.id = si."saleId"
          WHERE si."variantId" = v.id AND s.status <> 'CANCELLED' ${sf}) AS "lastSold"
      FROM "ProductVariant" v
      JOIN "Product" p ON p.id = v."productId"
      JOIN "Category" c ON c.id = p."categoryId"
      WHERE v."isActive" AND v."stockQuantity" > 0 AND p.status = 'ACTIVE' ${cat}
        AND NOT EXISTS (
          SELECT 1 FROM "SaleItem" si JOIN "Sale" s ON s.id = si."saleId"
          WHERE si."variantId" = v.id AND s.status <> 'CANCELLED' AND s."saleDate" >= ${r.start} AND s."saleDate" < ${r.end} ${sf})
      ORDER BY "lastSold" ASC NULLS FIRST, v.sku`;
    const items = rows.map((x) => ({
      sku: x.sku,
      name: x.name,
      category: x.category,
      imageUrl: x.imageUrl,
      quantity: n(x.quantity),
      value: n(x.quantity) * n(x.cost),
      lastSold: x.lastSold,
      addedAt: x.addedAt,
    }));
    return {
      from: r.from,
      to: r.to,
      items,
      totals: { skus: items.length, pieces: items.reduce((s, i) => s + i.quantity, 0), value: items.reduce((s, i) => s + i.value, 0) },
    };
  }

  /** Sales and purchases grouped by category, with the top SKUs of each. */
  async categories(scope: CompanyScopeValue, q: { from?: string; to?: string }) {
    const r = range(q.from, q.to);
    const sf = this.salesFilter(scope);
    const pf = this.purchaseFilter(scope);
    const [sales, purchases, cats, top] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; qty: bigint; value: string; orders: bigint }[]>`
        SELECT p."categoryId" AS id, SUM(si.quantity) AS qty, SUM(si."lineTotal") AS value, COUNT(DISTINCT s.id) AS orders
        FROM "SaleItem" si JOIN "Sale" s ON s.id = si."saleId" JOIN "ProductVariant" v ON v.id = si."variantId" JOIN "Product" p ON p.id = v."productId"
        WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${r.start} AND s."saleDate" < ${r.end} ${sf} GROUP BY p."categoryId"`,
      this.prisma.$queryRaw<{ id: string; qty: bigint; value: string }[]>`
        SELECT pr."categoryId" AS id, SUM(pi.quantity) AS qty, SUM(pi."lineTotal") AS value
        FROM "PurchaseItem" pi JOIN "Purchase" p ON p.id = pi."purchaseId" JOIN "ProductVariant" v ON v.id = pi."variantId" JOIN "Product" pr ON pr.id = v."productId"
        WHERE p."purchaseDate" >= ${r.start} AND p."purchaseDate" < ${r.end} ${pf} GROUP BY pr."categoryId"`,
      this.prisma.category.findMany({ select: { id: true, name: true, skuPrefix: true, imageUrl: true }, orderBy: { name: 'asc' } }),
      this.prisma.$queryRaw<{ id: string; sku: string; name: string; qty: bigint; value: string }[]>`
        SELECT * FROM (
          SELECT p."categoryId" AS id, si.sku, si."productName" AS name, SUM(si.quantity) AS qty, SUM(si."lineTotal") AS value,
                 ROW_NUMBER() OVER (PARTITION BY p."categoryId" ORDER BY SUM(si."lineTotal") DESC) AS rn
          FROM "SaleItem" si JOIN "Sale" s ON s.id = si."saleId" JOIN "ProductVariant" v ON v.id = si."variantId" JOIN "Product" p ON p.id = v."productId"
          WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${r.start} AND s."saleDate" < ${r.end} ${sf}
          GROUP BY p."categoryId", si.sku, si."productName") t WHERE rn <= 5`,
    ]);
    const sBy = new Map(sales.map((x) => [x.id, x]));
    const pBy = new Map(purchases.map((x) => [x.id, x]));
    const items = cats.map((c) => ({
      id: c.id,
      name: c.name,
      skuPrefix: c.skuPrefix,
      imageUrl: c.imageUrl,
      salesQty: n(sBy.get(c.id)?.qty),
      salesValue: n(sBy.get(c.id)?.value),
      orders: n(sBy.get(c.id)?.orders),
      purchaseQty: n(pBy.get(c.id)?.qty),
      purchaseValue: n(pBy.get(c.id)?.value),
      topSkus: top.filter((t) => t.id === c.id).map((t) => ({ sku: t.sku, name: t.name, quantity: n(t.qty), revenue: n(t.value) })),
    }));
    const t = (k: 'salesQty' | 'salesValue' | 'purchaseQty' | 'purchaseValue') => items.reduce((s, i) => s + i[k], 0);
    return {
      from: r.from,
      to: r.to,
      items,
      totals: { salesQty: t('salesQty'), salesValue: t('salesValue'), purchaseQty: t('purchaseQty'), purchaseValue: t('purchaseValue') },
    };
  }

  /** How often one product or SKU sold in a range. A product SKU covers all its variants. */
  async sku(scope: CompanyScopeValue, q: { sku: string; from?: string; to?: string }) {
    const r = range(q.from, q.to);
    const code = q.sku.trim().toUpperCase();
    const product = await this.prisma.product.findFirst({
      where: {
        OR: [{ sku: { equals: code, mode: 'insensitive' } }, { variants: { some: { sku: { equals: code, mode: 'insensitive' } } } }],
      },
      select: {
        id: true,
        sku: true,
        name: true,
        images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } },
        variants: { select: { id: true, sku: true, stockQuantity: true } },
      },
    });
    if (!product) throw new NotFoundException(`No product with SKU ${code}`);
    const variants = product.sku.toUpperCase() === code ? product.variants : product.variants.filter((v) => v.sku.toUpperCase() === code);
    const ids = variants.map((v) => v.id);
    const sf = this.salesFilter(scope);
    const [orders, byStorefront, byDay] = await Promise.all([
      this.prisma.$queryRaw<
        {
          id: string;
          number: string;
          saleDate: Date;
          company: string;
          storefront: string | null;
          sku: string;
          quantity: number;
          lineTotal: string;
        }[]
      >`
        SELECT s.id, s.number, s."saleDate", c.name AS company, sf.name AS storefront, si.sku, si.quantity, si."lineTotal"
        FROM "SaleItem" si JOIN "Sale" s ON s.id = si."saleId" JOIN "Company" c ON c.id = s."companyId" LEFT JOIN "Storefront" sf ON sf.id = s."storefrontId"
        WHERE si."variantId" IN (${uuidList(ids)}) AND s.status <> 'CANCELLED' AND s."saleDate" >= ${r.start} AND s."saleDate" < ${r.end} ${sf}
        ORDER BY s."saleDate" DESC LIMIT 500`,
      this.prisma.$queryRaw<{ name: string | null; qty: bigint; value: string; orders: bigint }[]>`
        SELECT sf.name, SUM(si.quantity) AS qty, SUM(si."lineTotal") AS value, COUNT(DISTINCT s.id) AS orders
        FROM "SaleItem" si JOIN "Sale" s ON s.id = si."saleId" LEFT JOIN "Storefront" sf ON sf.id = s."storefrontId"
        WHERE si."variantId" IN (${uuidList(ids)}) AND s.status <> 'CANCELLED' AND s."saleDate" >= ${r.start} AND s."saleDate" < ${r.end} ${sf}
        GROUP BY sf.name ORDER BY value DESC`,
      this.prisma.$queryRaw<{ day: string; qty: bigint }[]>`
        SELECT to_char(date_trunc('day', (s."saleDate" AT TIME ZONE 'UTC') AT TIME ZONE ${TZ}), 'YYYY-MM-DD') AS day, SUM(si.quantity) AS qty
        FROM "SaleItem" si JOIN "Sale" s ON s.id = si."saleId"
        WHERE si."variantId" IN (${uuidList(ids)}) AND s.status <> 'CANCELLED' AND s."saleDate" >= ${r.start} AND s."saleDate" < ${r.end} ${sf}
        GROUP BY 1 ORDER BY 1`,
    ]);
    return {
      from: r.from,
      to: r.to,
      product: { id: product.id, sku: product.sku, name: product.name, imageUrl: product.images[0]?.url ?? null },
      skus: variants.map((v) => v.sku),
      inStock: variants.reduce((s, v) => s + v.stockQuantity, 0),
      timesSold: new Set(orders.map((o) => o.id)).size,
      pieces: orders.reduce((s, o) => s + n(o.quantity), 0),
      revenue: orders.reduce((s, o) => s + n(o.lineTotal), 0),
      byStorefront: byStorefront.map((b) => ({
        name: b.name ?? 'Direct (ERP / phone)',
        quantity: n(b.qty),
        revenue: n(b.value),
        orders: n(b.orders),
      })),
      byDay: byDay.map((d) => ({ date: d.day, quantity: n(d.qty) })),
      orders: orders.map((o) => ({ ...o, quantity: n(o.quantity), lineTotal: n(o.lineTotal) })),
    };
  }

  /** Who created, processed, verified, packed and shipped orders, and who sold how much (PRD §12). */
  async staff(scope: CompanyScopeValue, q: { from?: string; to?: string }) {
    const r = range(q.from, q.to);
    const sf = this.salesFilter(scope);
    const [events, sold] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; name: string; status: string; count: bigint }[]>`
        SELECT u.id, u.name, e.status, COUNT(*) AS count FROM "SaleEvent" e JOIN "User" u ON u.id = e."userId" JOIN "Sale" s ON s.id = e."saleId"
        WHERE e."createdAt" >= ${r.start} AND e."createdAt" < ${r.end} ${sf} GROUP BY u.id, u.name, e.status`,
      this.prisma.$queryRaw<{ id: string; name: string; orders: bigint; value: string }[]>`
        SELECT u.id, u.name, COUNT(*) AS orders, SUM(s.total) AS value FROM "Sale" s JOIN "User" u ON u.id = COALESCE(s."salesPersonId", s."createdById")
        WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${r.start} AND s."saleDate" < ${r.end} ${sf} GROUP BY u.id, u.name`,
    ]);
    const people = new Map<string, { id: string; name: string; sold: number; soldValue: number; steps: Record<string, number> }>();
    const get = (id: string, name: string) => {
      if (!people.has(id)) people.set(id, { id, name, sold: 0, soldValue: 0, steps: {} });
      return people.get(id)!;
    };
    for (const e of events) get(e.id, e.name).steps[e.status] = n(e.count);
    for (const s of sold) Object.assign(get(s.id, s.name), { sold: n(s.orders), soldValue: n(s.value) });
    return { from: r.from, to: r.to, items: [...people.values()].sort((a, b) => b.soldValue - a.soldValue) };
  }
}
