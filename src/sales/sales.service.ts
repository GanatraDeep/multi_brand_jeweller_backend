import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { CompanyScopeValue, companyWhere } from '../common/decorators';
import { discounted, round2 } from '../common/money';
import { paginate } from '../common/pagination';
import { type PaymentInput, paymentMethodSchema, paymentStatusFor } from '../common/payments';
import type { Prisma, SaleStatus } from '../generated/prisma/client';
import { recordEvent } from '../integrations/events';
import { InventoryService } from '../inventory/inventory.service';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';

export const saleSchema = z.object({
  source: z.enum(['ERP', 'WEBSITE', 'DESKTOP_APP', 'PHONE', 'MANUAL']).default('ERP'),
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
        discount: z.number().min(0).default(0),
      }),
    )
    .min(1),
  amountPaid: z.number().min(0).default(0),
  paymentMethod: paymentMethodSchema.optional(),
  salesPersonId: z.uuid().optional(),
  notes: z.string().optional(),
});
export type SaleInput = z.infer<typeof saleSchema>;

/** Extra details of an order placed on a website. */
export interface WebOrderExtra {
  shippingTotal: number;
  shippingAddress: Prisma.InputJsonValue;
  discountCodes: string[];
  accessToken: string;
  paymentProvider?: string;
  /** Runs inside the same transaction once the order exists, e.g. to record coupon use. */
  afterCreate?: (tx: Prisma.TransactionClient, sale: { id: string; customerId: string | null }) => Promise<void>;
}

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
  ) {}

  /**
   * Records a sale and removes its quantities from stock; fails without changes if any SKU lacks stock.
   * `userId` is null for orders customers place on a website.
   */
  create(companyId: string, userId: string | null, input: SaleInput, web?: WebOrderExtra) {
    return this.prisma.$transaction(async (tx) => {
      const variants = await this.inventory.variantsBySku(
        tx,
        input.items.map((i) => i.sku),
      );

      let listings = new Map<string, { price: number; discountPercent: number }>();
      if (input.storefrontId) {
        const sf = await tx.storefront.findFirst({ where: { id: input.storefrontId, companyId } });
        if (!sf) throw new BadRequestException('Storefront does not belong to this company');
        const rows = await tx.storefrontProduct.findMany({
          where: { storefrontId: sf.id, productId: { in: [...variants.values()].map((v) => v.productId) } },
        });
        listings = new Map(rows.map((r) => [r.productId, { price: Number(r.price), discountPercent: Number(r.discountPercent) }]));
      }

      const lines = input.items.map((i) => {
        const v = variants.get(i.sku)!;
        if (v.product.status !== 'ACTIVE') throw new ConflictException(`${i.sku} is not active`);
        const listing = listings.get(v.productId);
        const unitPrice = i.unitPrice ?? (listing ? discounted(listing.price, listing.discountPercent) : undefined);
        if (unitPrice === undefined) throw new BadRequestException(`unitPrice is required for ${i.sku}`);
        return {
          variantId: v.id,
          sku: v.sku,
          productName: v.product.name,
          quantity: i.quantity,
          unitPrice,
          discount: i.discount,
          lineTotal: round2(i.quantity * unitPrice - i.discount),
        };
      });
      const subtotal = round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
      const discountTotal = round2(lines.reduce((s, l) => s + l.discount, 0));
      const shippingTotal = round2(web?.shippingTotal ?? 0);
      const total = round2(subtotal - discountTotal + shippingTotal);

      let customerId = input.customerId;
      if (!customerId && input.customer) {
        customerId = (await tx.customer.create({ data: { companyId, storefrontId: input.storefrontId, ...input.customer } })).id;
      }

      const seq = await nextCounter(tx, `sale:${companyId}`);
      const sale = await tx.sale.create({
        data: {
          companyId,
          storefrontId: input.storefrontId,
          number: `SO-${String(seq).padStart(5, '0')}`,
          source: input.source,
          customerId,
          saleDate: input.saleDate,
          subtotal,
          discountTotal,
          total,
          amountPaid: input.amountPaid,
          paymentStatus: paymentStatusFor(total, input.amountPaid),
          paymentMethod: input.paymentMethod,
          salesPersonId: input.salesPersonId ?? userId,
          createdById: userId,
          notes: input.notes,
          items: { create: lines },
          ...(web && {
            shippingTotal,
            shippingAddress: web.shippingAddress,
            discountCodes: web.discountCodes,
            accessToken: web.accessToken,
            paymentProvider: web.paymentProvider,
          }),
        },
      });
      await tx.saleEvent.create({ data: { saleId: sale.id, status: 'CREATED', userId } });
      if (input.amountPaid > 0 && input.paymentMethod) {
        await tx.payment.create({ data: { companyId, saleId: sale.id, amount: input.amountPaid, method: input.paymentMethod } });
      }
      for (const l of lines) {
        await this.inventory.stockOut(
          tx,
          { variantId: l.variantId, quantity: l.quantity, type: 'SALE', saleId: sale.id, createdById: userId ?? undefined },
          l.sku,
        );
      }
      await web?.afterCreate?.(tx, sale);
      await recordEvent(tx, 'order.created', { saleId: sale.id });
      return tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include: saleInclude });
    });
  }

  /** Cancels a sale and returns its stock. */
  cancel(companyId: string, userId: string, id: string, reason?: string) {
    return this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findFirst({ where: { id, companyId }, include: { items: true } });
      if (!sale) throw new NotFoundException();
      if (sale.status === 'CANCELLED') throw new ConflictException('Sale is already cancelled');
      for (const item of sale.items) {
        await this.inventory.stockIn(tx, {
          variantId: item.variantId,
          quantity: item.quantity,
          type: 'SALE_CANCELLED',
          saleId: sale.id,
          note: reason,
          createdById: userId,
        });
      }
      await tx.sale.update({
        where: { id },
        data: { status: 'CANCELLED', notes: reason ? `${sale.notes ?? ''}\nCancelled: ${reason}`.trim() : sale.notes },
      });
      await recordEvent(tx, 'order.cancelled', { saleId: id, previousStatus: sale.status, reason });
      return tx.sale.findUniqueOrThrow({ where: { id }, include: saleInclude });
    });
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
      await recordEvent(tx, 'order.status_changed', { saleId: id, status, previousStatus: sale.status });
      return tx.sale.findUniqueOrThrow({ where: { id }, include: saleInclude });
    });
  }

  async list(scope: CompanyScopeValue, q: SaleQuery) {
    const where: Prisma.SaleWhereInput = {
      ...companyWhere(scope),
      status: q.status,
      storefrontId: q.storefrontId,
      ...(q.search
        ? {
            OR: [
              { number: { contains: q.search, mode: 'insensitive' } },
              { customer: { name: { contains: q.search, mode: 'insensitive' } } },
              { customer: { phone: { contains: q.search } } },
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
export const ORDER_FLOW = ['CREATED', 'PROCESSING', 'VERIFIED', 'PACKED', 'SHIPPED', 'COMPLETED'] as const;

export const saleQuerySchema = z.object({
  status: z.enum([...ORDER_FLOW, 'CANCELLED']).optional(),
  storefrontId: z.uuid().optional(),
  search: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export type SaleQuery = z.infer<typeof saleQuerySchema>;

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
} as const;
