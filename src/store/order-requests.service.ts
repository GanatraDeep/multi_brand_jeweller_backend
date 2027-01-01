import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { round2 } from '../common/money';
import { paginate, paginationSchema } from '../common/pagination';
import type { Customer, OrderRequest, Prisma } from '../generated/prisma/client';
import { recordEvent } from '../integrations/events';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { type Address, addressText } from '../sales/address';
import { SalesService } from '../sales/sales.service';
import { type AccessStore, StoreAccessService } from './access.service';
import { CheckoutService, checkoutSchema, inr } from './checkout.service';

export const orderRequestSchema = checkoutSchema.pick({ items: true, code: true, address: true, note: true, cartToken: true }).extend({
  contact: checkoutSchema.shape.contact.extend({
    /** People who came through a link may have none. */
    email: z.email().max(120).optional(),
    businessName: z.string().trim().max(120).optional(),
  }),
});
export type OrderRequestInput = z.infer<typeof orderRequestSchema>;

export const listRequestsSchema = paginationSchema.extend({
  status: z.enum(['PENDING', 'ACCEPTED', 'REJECTED']).optional(),
  search: z.string().trim().max(100).optional(),
});
export const acceptSchema = z.object({
  /** What can be sent, when that is less than asked for. Lines left out stay as they are; 0 takes a line off. */
  items: z
    .array(z.object({ sku: z.string().trim().min(1).max(60), quantity: z.number().int().min(0).max(9999) }))
    .max(100)
    .default([]),
  reply: z.string().trim().max(500).optional(),
});
export const declineSchema = z.object({ reply: z.string().trim().max(500).optional() });

interface Line {
  sku: string;
  productSku: string;
  name: string;
  variant: string;
  imageUrl: string | null;
  quantity: number;
  unitPrice: number;
  discount: number;
}
interface Contact {
  name: string;
  phone: string;
  email?: string;
  businessName?: string;
}
interface UsedOffer {
  id: string;
  name: string;
  code: string | null;
  amount: number;
}
type Store = AccessStore & {
  priceDisplay: 'ACTUAL_AND_DISCOUNTED' | 'DISCOUNTED_ONLY' | 'ACTUAL_ONLY';
  defaultMoq: number;
};

/** Orders of a private brand: the customer sends the bag as a request, and it becomes an order once the brand accepts it. */
@Injectable()
export class OrderRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly checkout: CheckoutService,
    private readonly sales: SalesService,
    private readonly access: StoreAccessService,
  ) {}

  // ───────────── Website ─────────────

  /** Saves the bag at today's prices. No stock is held and no money is asked for. */
  async create(sf: Store, input: OrderRequestInput, customer: Customer | null, linkId: string | null) {
    const quote = await this.checkout.quote(sf, input.items, input.code, undefined, customer);
    this.checkout.checkBag(sf, quote, input.code);
    const contact: Contact = { ...input.contact, email: input.contact.email?.toLowerCase() ?? customer?.email ?? undefined };
    const items: Line[] = quote.lines.map((l) => ({
      sku: l.sku,
      productSku: l.productSku,
      name: l.name,
      variant: Object.values(l.attributes).join(' / '),
      imageUrl: l.imageUrl,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      discount: l.discount,
    }));
    const offers: UsedOffer[] = quote.applied.map((a) => ({ id: a.id, name: a.name, code: a.code, amount: a.amount }));
    const saved = await this.prisma.$transaction(async (tx) => {
      const cart = input.cartToken
        ? await tx.cart.findFirst({
            where: {
              token: input.cartToken,
              storefrontId: sf.id,
              status: 'OPEN',
              OR: [{ customerId: null }, { customerId: customer?.id ?? null }],
            },
            select: { id: true },
          })
        : null;
      const r = await tx.orderRequest.create({
        data: {
          storefrontId: sf.id,
          number: `REQ-${String(await nextCounter(tx, `order-request:${sf.id}`)).padStart(5, '0')}`,
          token: randomBytes(18).toString('base64url'),
          customerId: customer?.id,
          linkId,
          contact: contact as unknown as Prisma.InputJsonValue,
          address: { ...input.address, name: contact.name, phone: contact.phone },
          items: items as unknown as Prisma.InputJsonValue,
          offers: offers as unknown as Prisma.InputJsonValue,
          subtotal: quote.subtotal,
          // Without free delivery, which already shows as no delivery charge.
          discountTotal: round2(items.reduce((s, i) => s + i.discount, 0)),
          shippingTotal: quote.shipping,
          total: quote.total,
          note: input.note || null,
          cartId: cart?.id,
        },
      });
      // Closed, so the bag does not come back; it is tied to the order once the request is accepted.
      if (cart)
        await tx.cart.update({
          where: { id: cart.id },
          data: { status: 'ORDERED', orderedAt: new Date(), lastActivityAt: new Date(), ...(customer && { customerId: customer.id }) },
        });
      await recordEvent(tx, 'order_request.created', { orderRequestId: r.id });
      return r;
    });
    const pieces = items.reduce((s, i) => s + i.quantity, 0);
    this.access.notifyTeam(sf, `Order request ${saved.number} from ${contact.name}`, [
      `${contact.name}${contact.businessName ? ` (${contact.businessName})` : ''} sent an order request: ${pieces} pieces of ${items.length} designs, ${inr(quote.total)}.`,
      `Phone: ${contact.phone}`,
      ...(input.note ? [`Note: ${input.note}`] : []),
      'Accept or reject it under Private stores in the admin.',
    ]);
    await this.access.tell(
      sf,
      { email: contact.email ?? null },
      `We received your request ${saved.number}`,
      [
        `Hi ${contact.name}, your order request of ${inr(quote.total)} is with ${sf.name}. We will confirm it soon.`,
        'Nothing has to be paid yet.',
      ],
      `/requests/${saved.token}`,
    );
    return this.view(sf, saved.token);
  }

  /** The customer's page of a request, opened with its secret link. */
  async view(sf: { id: string }, token: string) {
    const r = await this.prisma.orderRequest.findFirst({
      where: { storefrontId: sf.id, token },
      include: { sale: { select: { number: true, accessToken: true } } },
    });
    if (!r) throw new NotFoundException();
    const { businessName: _b, ...contact } = r.contact as unknown as Contact;
    return {
      ...summary(r),
      contact,
      address: r.address as unknown as Address,
      items: withTotals(r),
      codes: (r.offers as unknown as UsedOffer[]).flatMap((o) => (o.code ? [o.code] : [])),
      note: r.note,
      reply: r.reply,
      decidedAt: r.decidedAt,
      order: r.sale && { number: r.sale.number, token: r.sale.accessToken },
    };
  }

  /** A signed-in customer's requests that have not become orders, newest first. */
  async ofCustomer(sf: { id: string }, customerId: string) {
    const rows = await this.prisma.orderRequest.findMany({
      where: { storefrontId: sf.id, customerId, status: { not: 'ACCEPTED' } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map(summary);
  }

  // ───────────── Admin ─────────────

  async list(storefrontId: string, q: z.infer<typeof listRequestsSchema>) {
    const has = { string_contains: q.search, mode: 'insensitive' as const };
    const where: Prisma.OrderRequestWhereInput = {
      storefrontId,
      status: q.status,
      ...(q.search
        ? {
            OR: [
              { number: { contains: q.search, mode: 'insensitive' } },
              ...['name', 'phone', 'businessName'].map((key) => ({ contact: { path: [key], ...has } })),
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.orderRequest.findMany({ where, orderBy: { createdAt: 'desc' }, include: adminInclude, ...paginate(q.page, q.pageSize) }),
      this.prisma.orderRequest.count({ where }),
    ]);
    return { items: rows.map(presentRow), total, page: q.page, pageSize: q.pageSize };
  }

  async get(storefrontId: string, id: string) {
    const r = await this.prisma.orderRequest.findFirst({ where: { id, storefrontId }, include: adminInclude });
    if (!r) throw new NotFoundException();
    const lines = withTotals(r);
    // Only an open request needs to know what is in stock now.
    const variants =
      r.status === 'PENDING'
        ? await this.prisma.productVariant.findMany({
            where: { sku: { in: lines.map((l) => l.sku) } },
            select: { sku: true, stockQuantity: true, product: { select: { trackStock: true } } },
          })
        : [];
    return {
      ...presentRow(r),
      address: r.address as unknown as Address,
      offers: r.offers as unknown as UsedOffer[],
      note: r.note,
      reply: r.reply,
      lines: lines.map((l) => {
        const v = variants.find((x) => x.sku === l.sku);
        return { ...l, stock: v?.product.trackStock ? v.stockQuantity : null };
      }),
    };
  }

  /**
   * Turns a request into an order at the prices the customer saw, taking its stock. Quantities can be lowered
   * or lines taken off; their offers shrink with them.
   */
  async accept(sf: Store, id: string, input: z.infer<typeof acceptSchema>, user: { id: string; name: string }) {
    const r = await this.pending(sf.id, id);
    const wanted = new Map(input.items.map((i) => [i.sku, i.quantity]));
    const asked = r.items as unknown as Line[];
    const unknown = input.items.find((i) => !asked.some((l) => l.sku === i.sku));
    if (unknown) throw new BadRequestException(`${unknown.sku} is not part of this request`);
    const lines = asked
      .map((l) => {
        const quantity = wanted.get(l.sku) ?? l.quantity;
        return { ...l, quantity, discount: quantity === l.quantity ? l.discount : round2((l.discount * quantity) / l.quantity) };
      })
      .filter((l) => l.quantity > 0);
    if (!lines.length) throw new BadRequestException('Keep at least one item, or reject the request');
    const changed = lines.length !== asked.length || lines.some((l) => l.quantity !== asked.find((a) => a.sku === l.sku)!.quantity);

    const contact = r.contact as unknown as Contact;
    const offers = r.offers as unknown as UsedOffer[];
    const discountOf = (list: Line[]) => list.reduce((s, l) => s + l.discount, 0);
    const kept = changed && discountOf(asked) > 0 ? discountOf(lines) / discountOf(asked) : 1;
    const accessToken = randomBytes(18).toString('base64url');
    const sale = await this.sales.create(
      sf.companyId,
      user.id,
      {
        source: 'WEBSITE',
        storefrontId: sf.id,
        customerId: r.customerId ?? (await this.knownCustomer(sf.id, contact)),
        customer: { name: contact.name, phone: contact.phone, email: contact.email },
        items: lines.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice, discount: l.discount })),
        shippingAddress: r.address as unknown as Address,
        notes: [
          `From order request ${r.number}${changed ? ' (changed by us before accepting)' : ''}`,
          ...(contact.businessName ? [`Business: ${contact.businessName}`] : []),
          ...offers.map((o) => `Offer: ${o.name}${o.code ? ` (${o.code})` : ''}`),
          ...(r.note ? [`Customer note: ${r.note}`] : []),
        ].join('\n'),
      },
      {
        shippingTotal: Number(r.shippingTotal),
        shippingAddress: r.address as Prisma.InputJsonValue,
        discountCodes: offers.flatMap((o) => (o.code ? [o.code] : [])),
        accessToken,
        afterCreate: async (tx, created) => {
          // Claimed inside the order's transaction: of two clicks, the second order is undone whole.
          const claimed = await tx.orderRequest.updateMany({
            where: { id, status: 'PENDING' },
            data: { status: 'ACCEPTED', saleId: created.id, reply: input.reply || null, decidedAt: new Date(), decidedBy: user.name },
          });
          if (!claimed.count) throw new ConflictException('This request was just decided');
          // The price was promised with the request, so an offer that has since run out still counts.
          for (const o of offers) {
            const { count } = await tx.discount.updateMany({ where: { id: o.id }, data: { usedCount: { increment: 1 } } });
            if (count)
              await tx.discountRedemption.create({
                data: { discountId: o.id, saleId: created.id, customerId: created.customerId, amount: round2(o.amount * kept) },
              });
          }
          if (r.cartId)
            await tx.cart.updateMany({
              where: { id: r.cartId, saleId: null },
              data: { saleId: created.id, customerId: created.customerId },
            });
        },
      },
    );
    await this.access.tell(
      sf,
      { email: contact.email ?? null },
      `Your order ${sale.number} is confirmed`,
      [
        `Hi ${contact.name}, ${sf.name} accepted your request ${r.number}. It is now order ${sale.number} for ${inr(Number(sale.total))}.`,
        ...(changed ? ['Some quantities were changed. Please check the order.'] : []),
        ...(input.reply ? [input.reply] : []),
      ],
      `/orders/${accessToken}`,
    );
    return this.get(sf.id, id);
  }

  async reject(sf: Store, id: string, reply: string | undefined, by: string) {
    const r = await this.pending(sf.id, id);
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.orderRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: 'REJECTED', reply: reply || null, decidedAt: new Date(), decidedBy: by, cartId: null },
      });
      if (!claimed.count) throw new ConflictException('This request was just decided');
      // It never became an order, so it must not count as one in the cart figures. The request keeps the items.
      if (r.cartId) await tx.cart.deleteMany({ where: { id: r.cartId, saleId: null } });
    });
    const contact = r.contact as unknown as Contact;
    await this.access.tell(
      sf,
      { email: contact.email ?? null },
      `Your order request ${r.number}`,
      [`Hi ${contact.name}, ${sf.name} could not accept your order request ${r.number}.`, ...(reply ? [reply] : [])],
      `/requests/${r.token}`,
    );
    return this.get(sf.id, id);
  }

  private async pending(storefrontId: string, id: string) {
    const r = await this.prisma.orderRequest.findFirst({ where: { id, storefrontId } });
    if (!r) throw new NotFoundException();
    if (r.status !== 'PENDING') throw new ConflictException(`This request is already ${r.status.toLowerCase()}`);
    return r;
  }

  /** Someone who came through a link may have bought from the brand before. */
  private async knownCustomer(storefrontId: string, c: Contact) {
    const found = await this.prisma.customer.findFirst({
      where: { storefrontId, ...(c.email ? { email: { equals: c.email, mode: 'insensitive' } } : { phone: c.phone }) },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    return found?.id;
  }
}

const adminInclude = {
  customer: { select: { id: true, name: true, email: true, phone: true } },
  link: { select: { id: true, label: true } },
  sale: { select: { id: true, number: true } },
} satisfies Prisma.OrderRequestInclude;

function summary(r: OrderRequest) {
  const lines = r.items as unknown as Line[];
  return {
    number: r.number,
    token: r.token,
    status: r.status,
    createdAt: r.createdAt,
    designs: lines.length,
    pieces: lines.reduce((s, l) => s + l.quantity, 0),
    subtotal: Number(r.subtotal),
    discountTotal: Number(r.discountTotal),
    shippingTotal: Number(r.shippingTotal),
    total: Number(r.total),
  };
}

const withTotals = (r: OrderRequest) =>
  (r.items as unknown as Line[]).map((l) => ({ ...l, lineTotal: round2(l.quantity * l.unitPrice - l.discount) }));

function presentRow(r: Prisma.OrderRequestGetPayload<{ include: typeof adminInclude }>) {
  const { token: _t, ...s } = summary(r);
  return {
    id: r.id,
    ...s,
    contact: r.contact as unknown as Contact,
    addressText: addressText(r.address),
    customer: r.customer,
    link: r.link,
    sale: r.sale,
    decidedAt: r.decidedAt,
    decidedBy: r.decidedBy,
  };
}
