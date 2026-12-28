import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { AffiliateLedger, usableCoupons } from '../affiliates/ledger.service';
import { CompanyScopeValue, companyWhere } from '../common/decorators';
import { discounted, round2 } from '../common/money';
import { paginate } from '../common/pagination';
import { type PaymentInput, paymentMethodSchema, paymentStatusFor } from '../common/payments';
import { Prisma, type SaleStatus } from '../generated/prisma/client';
import { recordEvent } from '../integrations/events';
import { InventoryService } from '../inventory/inventory.service';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { range } from '../reports/reports.service';
import { toRule } from '../storefronts/discounts';
import { addressSchema, addressText } from './address';
import { orderDiscountSchema, priceOrder, redeemOffers } from './order-pricing';
import { SOURCE_GROUPS, SOURCE_KEYS, type SourceGroup, sourceGroup } from './sources';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-06-30');

export const saleSchema = z.object({
  source: z.enum(['ERP', 'WEBSITE', 'DESKTOP_APP', 'PHONE', 'MANUAL', 'VIDEO_CALL', 'OFFLINE']).default('ERP'),
  /** When set, unit prices default to that storefront's listing price after discount. */
  storefrontId: z.uuid().optional(),
  customerId: z.uuid().optional(),
  customer: z.object({ name: z.string().min(1), phone: z.string().optional(), email: z.email().optional() }).optional(),
  saleDate: z.coerce.date().optional(),
  items: z
    .array(
      z.object({
        sku: z.string().min(1),
        quantity: z.number().int().min(1),
        unitPrice: z.number().min(0).optional(),
        /** Rupees off the line, or a percentage of it. */
        discount: z.number().min(0).default(0),
        discountPercent: z.number().min(0).max(100).optional(),
      }),
    )
    .min(1)
    .max(5000),
  /** Discount on the whole order. */
  orderDiscount: orderDiscountSchema.optional(),
  /** A coupon of the chosen brand. */
  couponCode: z.string().trim().max(30).optional(),
  /** Also apply the brand's running automatic offers. */
  applyOffers: z.boolean().default(false),
  /** Orders that are sent out: where to, and what delivery costs the buyer. */
  shippingAddress: addressSchema.optional(),
  shippingCharge: z.number().min(0).max(10_000_000).default(0),
  /** Cash on delivery. `advanceAmount` is the part agreed to be paid first; `amountPaid` is what has arrived. */
  isCod: z.boolean().default(false),
  advanceAmount: z.number().min(0).default(0),
  amountPaid: z.number().min(0).default(0),
  paymentMethod: paymentMethodSchema.optional(),
  salesPersonId: z.uuid().optional(),
  notes: z.string().optional(),
});
/** What callers pass in: fields with defaults may be left out. */
export type SaleInput = Omit<z.input<typeof saleSchema>, 'saleDate'> & { saleDate?: Date };

/** The pricing half of an order, for the running totals while staff type it. */
export const saleQuoteSchema = saleSchema
  .pick({
    storefrontId: true,
    customerId: true,
    items: true,
    orderDiscount: true,
    couponCode: true,
    applyOffers: true,
    shippingCharge: true,
  })
  .extend({ companyId: z.uuid().optional(), customerPhone: z.string().max(30).optional() });
export type SaleQuoteInput = z.input<typeof saleQuoteSchema>;

/** Details that can change after an order is saved. Null clears a value. */
export const saleUpdateSchema = z.object({
  companyId: z.uuid().optional(),
  source: z.enum(SOURCE_KEYS).optional(),
  shippingAddress: addressSchema.optional(),
  courier: z.string().trim().max(60).nullable().optional(),
  trackingNumber: z.string().trim().max(60).nullable().optional(),
  packageCount: z.number().int().min(1).max(200).optional(),
  packageWeight: z.number().positive().max(10_000).nullable().optional(),
});
export type SaleUpdateInput = z.infer<typeof saleUpdateSchema>;

/** Extra details of an order placed on a website. */
export interface WebOrderExtra {
  shippingTotal: number;
  shippingAddress: Prisma.InputJsonValue;
  discountCodes: string[];
  accessToken: string;
  advanceMethod?: string;
  paymentProvider?: string;
  /** Code of the affiliate whose link brought the shopper. */
  affiliateRef?: string;
  /** Runs inside the same transaction once the order exists, e.g. to record coupon use. */
  afterCreate?: (tx: Prisma.TransactionClient, sale: { id: string; customerId: string | null }) => Promise<void>;
}

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly affiliates: AffiliateLedger,
  ) {}

  /**
   * Records a sale and removes its quantities from stock; fails without changes if any SKU lacks stock.
   * `userId` is null for orders customers place on a website.
   */
  create(companyId: string, userId: string | null, input: SaleInput, web?: WebOrderExtra) {
    return this.prisma.$transaction(async (tx) => {
      const priced = await this.price(tx, companyId, input, web?.shippingTotal);
      const issue = priced.lines.find((l) => l.issue)?.issue;
      if (issue) throw issue;
      const { totals } = priced;
      if (input.couponCode && !['applied', 'not_better'].includes(totals.coupon?.status ?? ''))
        throw new BadRequestException(totals.coupon?.message ?? 'This code is not valid');
      const lines = priced.lines.map((l, i) => ({
        variantId: l.variantId!,
        sku: l.sku,
        productName: l.name!,
        quantity: l.quantity,
        unitPrice: l.unitPrice!,
        discount: totals.discounts[i]!,
        lineTotal: totals.lineTotals[i]!,
      }));
      const { total } = totals;
      const amountPaid = input.amountPaid ?? 0;
      const advanceAmount = input.isCod ? round2(input.advanceAmount ?? 0) : 0;
      if (round2(amountPaid) > total) throw new BadRequestException(`The amount received is more than the order total of ₹${total}`);
      if (advanceAmount > total) throw new BadRequestException(`The advance is more than the order total of ₹${total}`);

      let customerId = input.customerId;
      if (!customerId && input.customer) {
        customerId = (
          await tx.customer.create({
            data: { companyId, storefrontId: input.storefrontId, address: addressText(input.shippingAddress), ...input.customer },
          })
        ).id;
      }

      const seq = await nextCounter(tx, `sale:${companyId}`);
      const sale = await tx.sale.create({
        data: {
          companyId,
          storefrontId: input.storefrontId,
          number: `SO-${String(seq).padStart(5, '0')}`,
          source: input.source ?? 'ERP',
          customerId,
          saleDate: input.saleDate,
          subtotal: totals.subtotal,
          discountTotal: totals.discountTotal,
          total,
          amountPaid,
          paymentStatus: paymentStatusFor(total, amountPaid),
          orderDiscountType: totals.orderDiscount > 0 ? input.orderDiscount?.type : undefined,
          orderDiscountValue: totals.orderDiscount > 0 ? input.orderDiscount?.value : undefined,
          orderDiscountAmount: totals.orderDiscount,
          orderDiscountReason: totals.orderDiscount > 0 ? input.orderDiscount?.reason || undefined : undefined,
          isCod: input.isCod ?? false,
          advanceAmount,
          shippingTotal: totals.shipping,
          shippingAddress: input.shippingAddress,
          discountCodes: totals.applied.flatMap((x) => (x.code ? [x.code] : [])),
          paymentMethod: input.paymentMethod,
          salesPersonId: input.salesPersonId ?? userId,
          createdById: userId,
          notes: input.notes,
          ...(web && {
            shippingAddress: web.shippingAddress,
            discountCodes: web.discountCodes,
            accessToken: web.accessToken,
            advanceMethod: web.advanceMethod,
            paymentProvider: web.paymentProvider,
          }),
        },
      });
      await tx.saleItem.createMany({ data: lines.map((l) => ({ ...l, saleId: sale.id })) });
      await tx.saleEvent.create({ data: { saleId: sale.id, status: 'CREATED', userId } });
      if (amountPaid > 0 && input.paymentMethod) {
        await tx.payment.create({ data: { companyId, saleId: sale.id, amount: amountPaid, method: input.paymentMethod } });
      }
      await this.inventory.moveMany(tx, 'out', lines, { type: 'SALE', saleId: sale.id, createdById: userId ?? undefined });
      await redeemOffers(tx, totals.applied, sale);
      await web?.afterCreate?.(tx, sale);
      await this.affiliates.attribute(tx, sale.id, web?.affiliateRef);
      await recordEvent(tx, 'order.created', { saleId: sale.id });
      return tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include: saleInclude });
    }, LONG_TX);
  }

  /** Looks up each line and prices the order. Problems are reported per line, so a preview can show them all. */
  private async price(
    db: Prisma.TransactionClient,
    companyId: string,
    input: Pick<
      SaleInput,
      'storefrontId' | 'customerId' | 'customer' | 'items' | 'orderDiscount' | 'couponCode' | 'applyOffers' | 'shippingCharge'
    >,
    webShipping?: number,
  ) {
    if (input.storefrontId && !(await db.storefront.count({ where: { id: input.storefrontId, companyId } })))
      throw new BadRequestException('Storefront does not belong to this company');
    if (input.couponCode && !input.storefrontId) throw new BadRequestException('Choose the brand this coupon belongs to');

    const found = await db.productVariant.findMany({
      where: { sku: { in: [...new Set(input.items.map((i) => i.sku))] } },
      select: {
        id: true,
        sku: true,
        attributes: true,
        stockQuantity: true,
        product: {
          select: {
            sku: true,
            name: true,
            status: true,
            trackStock: true,
            category: { select: { slug: true } },
            images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } },
            storefronts: { where: { storefrontId: input.storefrontId ?? '00000000-0000-0000-0000-000000000000' } },
          },
        },
      },
    });
    const bySku = new Map(found.map((v) => [v.sku, v]));
    const unknown = input.items.filter((i) => !bySku.has(i.sku)).map((i) => i.sku);

    const lines = input.items.map((i) => {
      const v = bySku.get(i.sku);
      const listing = v?.product.storefronts[0];
      const listPrice = listing ? discounted(Number(listing.price), Number(listing.discountPercent)) : null;
      const unitPrice = i.unitPrice ?? listPrice;
      const gross = round2(i.quantity * (unitPrice ?? 0));
      const discount = i.discountPercent !== undefined ? round2((gross * i.discountPercent) / 100) : round2(i.discount ?? 0);
      let issue: HttpException | null = null;
      if (!v) issue = new NotFoundException(`Unknown SKU: ${unknown.slice(0, 20).join(', ')}`);
      else if (v.product.status !== 'ACTIVE') issue = new ConflictException(`${i.sku} is not active`);
      else if (unitPrice === null) issue = new BadRequestException(`Enter a price for ${i.sku}`);
      else if (discount > gross) issue = new BadRequestException(`The discount on ${i.sku} is more than its price`);
      return {
        sku: i.sku,
        variantId: v?.id,
        name: v?.product.name,
        attributes: (v?.attributes ?? {}) as Record<string, string>,
        imageUrl: v?.product.images[0]?.url ?? null,
        /** Null when stock is not tracked. */
        stock: v?.product.trackStock ? v.stockQuantity : null,
        listPrice,
        quantity: i.quantity,
        unitPrice,
        issue,
        pricing: {
          productSku: v?.product.sku ?? i.sku,
          categorySlug: v?.product.category.slug ?? null,
          quantity: i.quantity,
          unitPrice: unitPrice ?? 0,
          discount: Math.min(discount, gross),
        },
      };
    });

    const useOffers = !!input.storefrontId && (!!input.couponCode || input.applyOffers);
    const rules = useOffers
      ? (
          await db.discount.findMany({
            where: {
              storefrontId: input.storefrontId,
              isActive: true,
              ...usableCoupons,
              ...(input.applyOffers ? {} : { kind: 'COUPON' as const }),
            },
          })
        ).map(toRule)
      : [];
    const totals = priceOrder(
      lines.map((l) => l.pricing),
      {
        rules,
        couponCode: input.couponCode || null,
        customer: useOffers ? await this.history(db, companyId, input.customerId, input.customer?.phone) : undefined,
        orderDiscount: input.orderDiscount,
        shipping: webShipping ?? input.shippingCharge ?? 0,
      },
    );
    return { lines, totals };
  }

  /** Past orders and coupon uses, by customer or by phone number, for first-order and per-customer limits. */
  private async history(db: Prisma.TransactionClient, companyId: string, customerId?: string, phone?: string) {
    if (!customerId && !phone) return {};
    const customer = customerId ? { id: customerId } : { companyId, phone };
    // One after the other: a transaction runs on a single connection.
    const previousOrders = await db.sale.count({ where: { customer, status: { not: 'CANCELLED' } } });
    const uses = await db.discountRedemption.groupBy({ by: ['discountId'], where: { customer }, _count: true });
    return { previousOrders, uses: Object.fromEntries(uses.map((u) => [u.discountId, u._count])) };
  }

  /** Prices an order without saving it. */
  async quote(companyId: string, input: SaleQuoteInput) {
    const { lines, totals } = await this.price(this.prisma, companyId, {
      ...input,
      customer: input.customerPhone ? { name: 'Customer', phone: input.customerPhone } : undefined,
    });
    const { discounts, lineTotals, ...rest } = totals;
    return {
      ...rest,
      lines: lines.map(({ variantId: _v, pricing: _p, issue, ...l }, i) => ({
        ...l,
        discount: discounts[i]!,
        lineTotal: lineTotals[i]!,
        issue: issue?.message ?? null,
      })),
    };
  }

  /** Changes the source, delivery address or shipment details of an order. */
  async update(companyId: string, id: string, input: SaleUpdateInput) {
    const sale = await this.prisma.sale.findFirst({ where: { id, companyId } });
    if (!sale) throw new NotFoundException();
    if (input.source && input.source !== sourceGroup(sale.source) && sale.accessToken)
      throw new ConflictException('This order was placed on the website, so its source stays Website');
    return this.prisma.sale.update({
      where: { id },
      data: {
        source: input.source && input.source !== sourceGroup(sale.source) ? input.source : undefined,
        shippingAddress: input.shippingAddress,
        courier: input.courier === '' ? null : input.courier,
        trackingNumber: input.trackingNumber === '' ? null : input.trackingNumber,
        packageCount: input.packageCount,
        packageWeight: input.packageWeight,
      },
      include: saleInclude,
    });
  }

  /** Which source and brand sell best: orders, pieces and value over a range, cancelled orders left out. */
  async summary(scope: CompanyScopeValue, q: SaleSummaryQuery) {
    const r = range(q.from, q.to);
    const company = scope.companyIds ? Prisma.sql`AND s."companyId" = ANY(${scope.companyIds}::uuid[])` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<
      {
        storefrontId: string | null;
        brand: string | null;
        source: Prisma.SaleGetPayload<object>['source'];
        orders: bigint;
        total: string;
        collected: string;
        pieces: bigint;
      }[]
    >`
      SELECT s."storefrontId", sf.name AS brand, s.source, COUNT(*) AS orders, SUM(s.total) AS total, SUM(s."amountPaid") AS collected,
        COALESCE(SUM((SELECT SUM(i.quantity) FROM "SaleItem" i WHERE i."saleId" = s.id)), 0) AS pieces
      FROM "Sale" s LEFT JOIN "Storefront" sf ON sf.id = s."storefrontId"
      WHERE s.status <> 'CANCELLED' AND s."saleDate" >= ${r.start} AND s."saleDate" < ${r.end} ${company}
      GROUP BY s."storefrontId", sf.name, s.source`;
    const blank = () => ({ orders: 0, pieces: 0, total: 0, collected: 0 });
    type Sum = ReturnType<typeof blank>;
    const add = (to: Sum, x: (typeof rows)[number]) => {
      to.orders += Number(x.orders);
      to.pieces += Number(x.pieces);
      to.total = round2(to.total + Number(x.total));
      to.collected = round2(to.collected + Number(x.collected));
    };
    const totals = blank();
    const sources = new Map(SOURCE_KEYS.map((k) => [k, blank()]));
    const brands = new Map<string | null, { name: string; sums: Sum; bySource: Map<SourceGroup, Sum> }>();
    for (const x of rows) {
      const g = sourceGroup(x.source);
      if (!brands.has(x.storefrontId))
        brands.set(x.storefrontId, { name: x.brand ?? 'No brand', sums: blank(), bySource: new Map(SOURCE_KEYS.map((k) => [k, blank()])) });
      const b = brands.get(x.storefrontId)!;
      for (const t of [totals, sources.get(g)!, b.sums, b.bySource.get(g)!]) add(t, x);
    }
    return {
      from: r.from,
      to: r.to,
      totals,
      sources: SOURCE_KEYS.map((source) => ({ source, ...sources.get(source)! })).sort((a, b) => b.total - a.total),
      brands: [...brands]
        .map(([storefrontId, b]) => ({
          storefrontId,
          name: b.name,
          ...b.sums,
          bySource: Object.fromEntries(b.bySource) as Record<SourceGroup, Sum>,
        }))
        .sort((a, b) => b.total - a.total),
    };
  }

  /** Cancels a sale and returns its stock. */
  cancel(companyId: string, userId: string | null, id: string, reason?: string) {
    return this.prisma.$transaction(async (tx) => {
      // Locked, so a credit note can't be raised on it at the same moment.
      await tx.$queryRaw`SELECT id FROM "Sale" WHERE id = ${id}::uuid FOR UPDATE`;
      const sale = await tx.sale.findFirst({ where: { id, companyId }, include: { items: true } });
      if (!sale) throw new NotFoundException();
      if (sale.status === 'CANCELLED') throw new ConflictException('Sale is already cancelled');
      if (await tx.accountingNote.count({ where: { saleId: id } }))
        throw new ConflictException('This order has a credit note. Raise another one for the rest instead of cancelling.');
      await this.inventory.moveMany(tx, 'in', sale.items, {
        type: 'SALE_CANCELLED',
        saleId: sale.id,
        note: reason,
        createdById: userId ?? undefined,
      });
      await tx.sale.update({
        where: { id },
        data: { status: 'CANCELLED', notes: reason ? `${sale.notes ?? ''}\nCancelled: ${reason}`.trim() : sale.notes },
      });
      await tx.saleEvent.create({
        data: {
          saleId: id,
          status: 'CANCELLED',
          userId,
          note: reason ? (reason.startsWith('by ') ? `Cancelled ${reason}` : `Cancelled: ${reason}`) : null,
        },
      });
      await this.affiliates.syncSale(tx, id);
      await recordEvent(tx, 'order.cancelled', { saleId: id, previousStatus: sale.status, reason });
      return tx.sale.findUniqueOrThrow({ where: { id }, include: saleInclude });
    }, LONG_TX);
  }

  /** Records money received against an order; refuses more than is due. */
  recordPayment(companyId: string, id: string, p: PaymentInput) {
    return this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findFirst({ where: { id, companyId } });
      if (!sale) throw new NotFoundException();
      if (sale.status === 'CANCELLED') throw new ConflictException('This order is cancelled');
      const due = round2(Number(sale.total) - Number(sale.amountPaid));
      if (round2(p.amount) > due) throw new ConflictException(`Only ₹${due} is due on this order`);
      const paid = round2(Number(sale.amountPaid) + p.amount);
      await tx.payment.create({
        data: { companyId, saleId: id, amount: p.amount, method: p.method, reference: p.reference, notes: p.notes },
      });
      await tx.sale.update({
        where: { id },
        data: {
          amountPaid: paid,
          paymentStatus: paymentStatusFor(Number(sale.total), paid),
          paymentMethod: sale.paymentMethod ?? p.method,
        },
      });
      await this.affiliates.syncSale(tx, id);
      await recordEvent(tx, 'order.payment_received', {
        saleId: id,
        payment: { amount: p.amount, method: p.method, reference: p.reference },
      });
      return tx.sale.findUniqueOrThrow({ where: { id }, include: saleInclude });
    });
  }

  /** Moves an order one step along its lifecycle and records who did it. */
  advance(companyId: string, userId: string, id: string, status: SaleStatus, note?: string) {
    return this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findFirst({ where: { id, companyId } });
      if (!sale) throw new NotFoundException();
      const from = ORDER_FLOW.indexOf(sale.status as (typeof ORDER_FLOW)[number]);
      const to = ORDER_FLOW.indexOf(status as (typeof ORDER_FLOW)[number]);
      if (from < 0 || to <= from) throw new ConflictException(`Cannot move an order from ${sale.status} to ${status}`);
      await tx.sale.update({ where: { id }, data: { status } });
      await tx.saleEvent.create({ data: { saleId: id, status, userId, note } });
      await this.affiliates.syncSale(tx, id);
      await recordEvent(tx, 'order.status_changed', { saleId: id, status, previousStatus: sale.status });
      return tx.sale.findUniqueOrThrow({ where: { id }, include: saleInclude });
    });
  }

  async list(scope: CompanyScopeValue, q: SaleQuery) {
    const where: Prisma.SaleWhereInput = {
      ...companyWhere(scope),
      status: q.status,
      storefrontId: q.storefrontId,
      ...(q.source ? { source: { in: [...SOURCE_GROUPS[q.source]] } } : {}),
      ...(q.cod ? { isCod: true } : {}),
      ...(q.from || q.to ? { saleDate: dates(q.from, q.to) } : {}),
      ...(q.search
        ? {
            OR: [
              { number: { contains: q.search, mode: 'insensitive' } },
              { customer: { name: { contains: q.search, mode: 'insensitive' } } },
              { customer: { phone: { contains: q.search } } },
              { trackingNumber: { contains: q.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.sale.findMany({
        where,
        include: {
          company: { select: { id: true, name: true } },
          customer: { select: { name: true, phone: true } },
          storefront: { select: { id: true, name: true, theme: true } },
          salesPerson: { select: { name: true } },
          _count: { select: { items: true } },
        },
        orderBy: { saleDate: 'desc' },
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.sale.count({ where }),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  async get(scope: CompanyScopeValue, id: string) {
    const s = await this.prisma.sale.findFirst({ where: { id, ...companyWhere(scope) }, include: saleInclude });
    if (!s) throw new NotFoundException();
    return s;
  }
}

/** Forward order lifecycle (PRD §15). CANCELLED is reached through cancel(). */
export const ORDER_FLOW = ['CREATED', 'PROCESSING', 'VERIFIED', 'PACKED', 'SHIPPED', 'DELIVERED', 'COMPLETED'] as const;

export const saleQuerySchema = z.object({
  status: z.enum([...ORDER_FLOW, 'CANCELLED']).optional(),
  storefrontId: z.uuid().optional(),
  source: z.enum(SOURCE_KEYS).optional(),
  /** Only cash-on-delivery orders. */
  cod: z.stringbool().optional(),
  from: day.optional(),
  to: day.optional(),
  search: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export type SaleQuery = z.infer<typeof saleQuerySchema>;

export const saleSummarySchema = z.object({ from: day.optional(), to: day.optional() });
export type SaleSummaryQuery = z.infer<typeof saleSummarySchema>;

/** Orders of a couple of thousand lines take longer than Prisma's 5-second default. */
const LONG_TX = { timeout: 60_000, maxWait: 10_000 };

/** Open-ended Indian calendar days as a date filter. */
function dates(from?: string, to?: string): Prisma.DateTimeFilter {
  const r = range(from ?? '2000-01-01', to);
  return { ...(from ? { gte: r.start } : {}), ...(to ? { lt: r.end } : {}) };
}

const saleInclude = {
  company: { select: { id: true, name: true } },
  customer: true,
  storefront: { select: { id: true, name: true } },
  salesPerson: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
  items: true,
  payments: true,
  events: { include: { user: { select: { name: true } } }, orderBy: { createdAt: 'asc' } },
  invoice: { select: { id: true, number: true } },
  referral: {
    select: { via: true, net: true, status: true, affiliate: { select: { id: true, name: true, code: true, storefrontId: true } } },
  },
  redemptions: { select: { id: true, amount: true, discount: { select: { name: true, code: true, type: true } } } },
} as const;
