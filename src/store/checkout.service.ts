import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { z } from 'zod';
import { round2 } from '../common/money';
import type { Customer, Prisma } from '../generated/prisma/client';
import { emailLayout, MailService } from '../mail/mail.service';
import { OrderMailer } from '../mail/order-mailer';
import { PrismaService } from '../prisma/prisma.service';
import { redeemOffers } from '../sales/order-pricing';
import { SalesService } from '../sales/sales.service';
import { checkoutDetails, type PayMethod, publicCheckout, razorpayKeys } from '../storefronts/checkout-settings';
import { CartService } from './cart.service';
import { createRazorpayOrder, verifyPaymentSignature, verifyWebhookSignature } from './razorpay';

export const checkoutSchema = z.object({
  items: z
    .array(z.object({ sku: z.string().trim().min(1).max(60), quantity: z.number().int().min(1).max(999) }))
    .min(1)
    .max(100),
  code: z.string().trim().max(30).nullable().optional(),
  paymentMethod: z.enum(['RAZORPAY', 'UPI', 'BANK', 'COD']),
  /** Partial COD: how the advance is paid. */
  advanceMethod: z.enum(['RAZORPAY', 'UPI', 'BANK']).optional(),
  contact: z.object({
    name: z.string().trim().min(2).max(80),
    email: z.email().max(120),
    phone: z
      .string()
      .trim()
      .regex(/^[+\d][\d\s-]{8,15}$/, 'Enter a valid phone number'),
  }),
  address: z.object({
    line1: z.string().trim().min(3).max(200),
    line2: z.string().trim().max(200).optional(),
    landmark: z.string().trim().max(120).optional(),
    city: z.string().trim().min(2).max(80),
    state: z.string().trim().min(2).max(80),
    pincode: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'Enter a 6-digit PIN code'),
  }),
  note: z.string().trim().max(500).optional(),
  /** The saved cart this order comes from; it is kept as history once the order is placed. */
  cartToken: z.string().trim().max(60).optional(),
});
export type CheckoutInput = z.infer<typeof checkoutSchema>;

const SALE_METHOD = { RAZORPAY: 'OTHER', UPI: 'UPI', BANK: 'BANK_TRANSFER', COD: 'CASH' } as const;

interface Store {
  id: string;
  name: string;
  companyId: string;
  settings: unknown;
  priceDisplay: 'ACTUAL_AND_DISCOUNTED' | 'DISCOUNTED_ONLY' | 'ACTUAL_ONLY';
  defaultMoq: number;
}

export const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Places website orders and takes their payment. */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cart: CartService,
    private readonly sales: SalesService,
    private readonly mail: MailService,
    private readonly orderMailer: OrderMailer,
  ) {}

  /** Orders and coupon uses of a customer, for first-order and per-customer limits. */
  private async history(customerId: string | null | undefined) {
    if (!customerId) return { previousOrders: 0, uses: {} };
    const [previousOrders, uses] = await Promise.all([
      this.prisma.sale.count({ where: { customerId, status: { not: 'CANCELLED' } } }),
      this.prisma.discountRedemption.groupBy({ by: ['discountId'], where: { customerId }, _count: true }),
    ]);
    return { previousOrders, uses: Object.fromEntries(uses.map((u) => [u.discountId, u._count])) };
  }

  /** Prices a bag for the checkout page, with the shopper's history when known. */
  async quote(sf: Store, items: CheckoutInput['items'], code: string | null | undefined, method?: PayMethod, customer?: Customer | null) {
    return this.cart.quote(sf, items, { code, paymentMethod: method, customer: await this.history(customer?.id) });
  }

  /** Refuses a priced bag that can't be ordered: sold out, below a minimum, or with a code that does not apply. */
  checkBag(sf: Store, quote: Awaited<ReturnType<CartService['quote']>>, code: string | null | undefined) {
    const { minOrder } = publicCheckout(sf.settings);
    if (quote.missing.length) throw new ConflictException(`No longer available: ${quote.missing.join(', ')}`);
    if (code && quote.coupon?.status !== 'applied' && quote.coupon?.status !== 'not_better')
      throw new BadRequestException(quote.coupon?.message ?? 'This code is not valid');
    for (const l of quote.lines) {
      if (l.quantity < l.moq) throw new BadRequestException(`${l.name} has a minimum order of ${l.moq} pieces`);
      if (l.available !== null && l.quantity > l.available)
        throw new ConflictException(
          l.available > 0 ? `Only ${l.available} of ${l.name} left. Please lower the quantity.` : `${l.name} is sold out`,
        );
    }
    const itemsNet = round2(quote.subtotal - quote.lines.reduce((s, l) => s + l.discount, 0));
    if (minOrder && itemsNet < minOrder) throw new BadRequestException(`The minimum order is ${inr(minOrder)}`);
  }

  /** `affiliateRef` is the code of the affiliate whose link brought the shopper here. */
  async place(
    sf: Store,
    input: CheckoutInput,
    signedIn: Customer | null,
    affiliateRef?: string,
    source: 'WEBSITE' | 'DESKTOP_APP' = 'WEBSITE',
  ) {
    const settings = publicCheckout(sf.settings);
    if (!settings.enabled) throw new BadRequestException('This website is not taking orders online yet');
    if (!settings.methods.includes(input.paymentMethod)) throw new BadRequestException('That payment method is not available');

    const email = input.contact.email.toLowerCase();
    const existing =
      signedIn ??
      (await this.prisma.customer.findFirst({
        where: { storefrontId: sf.id, email: { equals: email, mode: 'insensitive' } },
        orderBy: { createdAt: 'asc' },
      }));
    const quote = await this.quote(sf, input.items, input.code, input.paymentMethod, existing);

    this.checkBag(sf, quote, input.code);
    if (input.paymentMethod === 'COD' && settings.cod.maxOrder && quote.total > settings.cod.maxOrder)
      throw new BadRequestException(`Cash on delivery is available up to ${inr(settings.cod.maxOrder)}`);

    const isCod = input.paymentMethod === 'COD';
    const advance = quote.advance;
    const advanceMethod = advance > 0 ? (input.advanceMethod ?? settings.cod.advanceMethods[0]) : undefined;
    if (advance > 0 && (!advanceMethod || !settings.cod.advanceMethods.includes(advanceMethod)))
      throw new BadRequestException('Choose how to pay the advance');
    /** What is paid now: the whole order, or the advance on a COD order. */
    const payNow = isCod ? advance : quote.total;

    // Online payments: create the Razorpay order first, so a refusal leaves nothing behind.
    const accessToken = randomBytes(18).toString('base64url');
    let razorpay: { keyId: string; orderId: string; amount: number; currency: string } | null = null;
    if (input.paymentMethod === 'RAZORPAY' || advanceMethod === 'RAZORPAY') {
      const keys = razorpayKeys(sf.settings);
      if (!keys) throw new BadRequestException('Online payment is not set up');
      const order = await createRazorpayOrder(keys, {
        amountPaise: Math.round(payNow * 100),
        receipt: accessToken.slice(0, 40),
        notes: { storefront: sf.name, email },
      });
      razorpay = { keyId: keys.keyId, orderId: order.id, amount: order.amount, currency: order.currency };
    }

    const address = [
      input.address.line1,
      input.address.line2,
      input.address.landmark,
      input.address.city,
      input.address.state,
      input.address.pincode,
    ]
      .filter(Boolean)
      .join(', ');
    const customer = existing
      ? await this.prisma.customer.update({
          where: { id: existing.id },
          data: { name: input.contact.name, phone: input.contact.phone, email: existing.email ?? email, address },
        })
      : await this.prisma.customer.create({
          data: {
            companyId: sf.companyId,
            storefrontId: sf.id,
            name: input.contact.name,
            email,
            phone: input.contact.phone,
            address,
          },
        });

    const applied = quote.applied;
    const sale = await this.sales.create(
      sf.companyId,
      null,
      {
        source,
        storefrontId: sf.id,
        customerId: customer.id,
        items: quote.lines.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPrice, discount: l.discount })),
        amountPaid: 0,
        paymentMethod: SALE_METHOD[input.paymentMethod],
        isCod,
        advanceAmount: advance,
        notes: [
          `Paid by: ${{ RAZORPAY: 'Online (Razorpay)', UPI: 'UPI', BANK: 'Bank transfer', COD: 'Cash on delivery' }[input.paymentMethod]}`,
          ...applied.map((a) => `Offer: ${a.name}${a.code ? ` (${a.code})` : ''} −${inr(a.amount)}`),
          ...(advance ? [`Advance ${inr(advance)}, ${inr(quote.codBalance)} on delivery`] : []),
          ...(quote.codFee ? [`COD charge ${inr(quote.codFee)}`] : []),
          ...(input.note ? [`Customer note: ${input.note}`] : []),
        ].join('\n'),
      },
      {
        shippingTotal: round2(quote.shipping + quote.codFee),
        shippingAddress: { ...input.address, name: input.contact.name, phone: input.contact.phone } as Prisma.InputJsonValue,
        discountCodes: applied.flatMap((a) => (a.code ? [a.code] : [])),
        accessToken,
        advanceMethod,
        paymentProvider: razorpay ? 'razorpay' : undefined,
        affiliateRef,
        afterCreate: async (tx, created) => {
          if (razorpay) await tx.sale.update({ where: { id: created.id }, data: { paymentRef: razorpay.orderId } });
          await redeemOffers(tx, applied, created);
          if (input.cartToken)
            await tx.cart.updateMany({
              where: { token: input.cartToken, storefrontId: sf.id, status: 'OPEN' },
              data: { status: 'ORDERED', saleId: created.id, orderedAt: new Date(), customerId: customer.id, lastActivityAt: new Date() },
            });
        },
      },
    );
    void this.confirmByEmail(sf, sale.id).catch((e) => this.logger.warn(`Order email failed: ${(e as Error).message}`));
    const view = await this.view(sf, accessToken);
    return {
      order: view,
      razorpay: razorpay && {
        ...razorpay,
        name: sf.name,
        prefill: { name: input.contact.name, email, contact: input.contact.phone },
      },
    };
  }

  private async confirmByEmail(sf: Store, saleId: string) {
    const sale = await this.prisma.sale.findUniqueOrThrow({ where: { id: saleId }, include: { customer: true, items: true } });
    if (!sale.customer?.email) return;
    const content = emailLayout({
      brand: sf.name,
      heading: `Thank you for your order ${sale.number}`,
      lines: [
        `Hi ${sale.customer.name}, we have received your order.`,
        ...sale.items.map((i) => `${i.quantity} × ${i.productName}: ${inr(Number(i.lineTotal))}`),
        `Total: ${inr(Number(sale.total))}`,
        ...(sale.isCod && Number(sale.advanceAmount) > 0
          ? [
              `Advance to pay now: ${inr(Number(sale.advanceAmount))}. On delivery: ${inr(Number(sale.total) - Number(sale.advanceAmount))}.`,
            ]
          : []),
        "We'll email you again as your order moves along.",
      ],
      footer: `Sent by ${sf.name}.`,
    });
    await this.mail.trySend('ORDER_UPDATES', { to: sale.customer.email, subject: `Order ${sale.number} received`, ...content });
  }

  /** The customer's view of an order, opened with its secret link. */
  async view(sf: Store, accessToken: string) {
    const sale = await this.prisma.sale.findFirst({
      where: { storefrontId: sf.id, accessToken },
      include: { items: true, events: { orderBy: { createdAt: 'asc' } }, customer: true },
    });
    if (!sale) throw new NotFoundException();
    const details = checkoutDetails(sf.settings);
    const due = round2(Number(sale.total) - Number(sale.amountPaid));
    const method = sale.isCod
      ? 'COD'
      : sale.paymentProvider === 'razorpay'
        ? 'RAZORPAY'
        : ({ UPI: 'UPI', BANK_TRANSFER: 'BANK', CASH: 'COD' } as Record<string, PayMethod>)[sale.paymentMethod ?? ''];
    // On a COD order only the advance is paid online; the courier collects the rest.
    const advanceDue = sale.isCod ? round2(Math.max(0, Math.min(due, Number(sale.advanceAmount) - Number(sale.amountPaid)))) : 0;
    const payNow = sale.isCod ? advanceDue : due;
    const payBy = sale.isCod ? (advanceDue > 0 ? (sale.advanceMethod as PayMethod | null) : null) : method;
    const upiLink =
      payBy === 'UPI' && details.upi.vpa && payNow > 0
        ? `upi://pay?${new URLSearchParams({ pa: details.upi.vpa, pn: details.upi.payeeName || sf.name, am: payNow.toFixed(2), cu: 'INR', tn: `Order ${sale.number}` })}`
        : null;
    return {
      number: sale.number,
      token: accessToken,
      placedAt: sale.createdAt,
      status: sale.status,
      paymentStatus: sale.paymentStatus,
      paymentMethod: method ?? null,
      items: sale.items.map((i) => ({
        sku: i.sku,
        name: i.productName,
        quantity: i.quantity,
        unitPrice: Number(i.unitPrice),
        discount: Number(i.discount),
        lineTotal: Number(i.lineTotal),
      })),
      subtotal: Number(sale.subtotal),
      discountTotal: Number(sale.discountTotal),
      shippingTotal: Number(sale.shippingTotal),
      total: Number(sale.total),
      amountPaid: Number(sale.amountPaid),
      due,
      payNow,
      advance: Number(sale.advanceAmount),
      courier: sale.courier,
      trackingNumber: sale.trackingNumber,
      discountCodes: sale.discountCodes,
      shippingAddress: sale.shippingAddress,
      contact: sale.customer && { name: sale.customer.name, email: sale.customer.email, phone: sale.customer.phone },
      timeline: sale.events.map((e) => ({ status: e.status, at: e.createdAt })),
      pay: {
        upi: payBy === 'UPI' ? { vpa: details.upi.vpa, payeeName: details.upi.payeeName || sf.name, link: upiLink } : null,
        bank: payBy === 'BANK' ? details.bank.details : null,
        razorpay:
          payBy === 'RAZORPAY' && payNow > 0 && sale.status !== 'CANCELLED'
            ? { keyId: razorpayKeys(sf.settings)?.keyId ?? null, orderId: sale.paymentRef }
            : null,
      },
      orderNote: details.orderNote,
      shippingNote: details.shipping.note,
      canCancel: canCancel(details.selfCancel, sale),
      cancelReason: sale.status === 'CANCELLED' ? (/Cancelled: (?:by customer: )?(.+)$/m.exec(sale.notes ?? '')?.[1] ?? null) : null,
    };
  }

  /** The shopper cancels their own order before it is processed; stock goes back and both sides hear of it. */
  async cancel(sf: Store, accessToken: string, reason: string) {
    const sale = await this.prisma.sale.findFirst({ where: { storefrontId: sf.id, accessToken } });
    if (!sale) throw new NotFoundException();
    const rules = checkoutDetails(sf.settings).selfCancel;
    if (sale.status === 'CANCELLED') throw new ConflictException('This order is already cancelled');
    if (!canCancel(rules, sale))
      throw new ConflictException(
        rules.enabled
          ? 'This order is already being prepared. Please contact the store to cancel it.'
          : 'Please contact the store to cancel this order.',
      );
    await this.sales.cancel(sale.companyId, null, sale.id, `by customer: ${reason}`);
    this.orderMailer.notify(sale.id, `Cancelled at your request: ${reason}`);
    return this.view(sf, accessToken);
  }

  /** Records a Razorpay payment once its signature checks out. Safe to call twice. */
  async confirmRazorpay(sf: Store, accessToken: string, p: { orderId: string; paymentId: string; signature: string }) {
    const keys = razorpayKeys(sf.settings);
    const sale = await this.prisma.sale.findFirst({ where: { storefrontId: sf.id, accessToken } });
    if (!sale || !keys) throw new NotFoundException();
    if (sale.paymentRef !== p.orderId || !verifyPaymentSignature(keys.keySecret, p.orderId, p.paymentId, p.signature))
      throw new UnauthorizedException('The payment could not be verified');
    await this.recordOnline(sale.id, sale.companyId, p.paymentId);
    return this.view(sf, accessToken);
  }

  /** Razorpay webhook (payment.captured / order.paid): the fallback when the browser closes early. */
  async webhook(sf: Store, rawBody: Buffer | undefined, signature: string | undefined) {
    const keys = razorpayKeys(sf.settings);
    if (!keys?.webhookSecret || !rawBody || !signature || !verifyWebhookSignature(keys.webhookSecret, rawBody, signature))
      throw new UnauthorizedException();
    const event = JSON.parse(rawBody.toString('utf8')) as {
      event: string;
      payload?: { payment?: { entity?: { id: string; order_id: string; status: string } } };
    };
    const pay = event.payload?.payment?.entity;
    if (!pay || !['payment.captured', 'order.paid'].includes(event.event)) return { ok: true, ignored: true };
    const sale = await this.prisma.sale.findFirst({ where: { storefrontId: sf.id, paymentRef: pay.order_id } });
    if (!sale) return { ok: true, ignored: true };
    await this.recordOnline(sale.id, sale.companyId, pay.id);
    return { ok: true };
  }

  private async recordOnline(saleId: string, companyId: string, paymentId: string) {
    if (await this.prisma.payment.findFirst({ where: { saleId, reference: paymentId } })) return;
    const sale = await this.prisma.sale.findUniqueOrThrow({ where: { id: saleId } });
    const due = round2(Number(sale.total) - Number(sale.amountPaid));
    if (due <= 0 || sale.status === 'CANCELLED') return;
    // Razorpay was asked for the advance only on a partial COD order.
    const amount = sale.isCod ? Math.min(due, Number(sale.advanceAmount)) : due;
    await this.sales.recordPayment(companyId, saleId, { amount, method: 'OTHER', reference: paymentId, notes: 'Razorpay' });
  }

  /** A signed-in customer's orders on this brand, newest first. */
  async orders(sf: Store, customerId: string) {
    const rows = await this.prisma.sale.findMany({
      where: { storefrontId: sf.id, customerId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { items: { select: { productName: true, quantity: true } } },
    });
    return rows.map((s) => ({
      number: s.number,
      token: s.accessToken,
      placedAt: s.createdAt,
      status: s.status,
      paymentStatus: s.paymentStatus,
      total: Number(s.total),
      items: s.items.map((i) => `${i.quantity} × ${i.productName}`),
    }));
  }
}

const CANCEL_STEPS = ['CREATED', 'PROCESSING', 'VERIFIED'] as const;

function canCancel(
  rules: { enabled: boolean; until: (typeof CANCEL_STEPS)[number]; paid: boolean },
  sale: { status: string; amountPaid: unknown },
) {
  if (!rules.enabled || sale.status === 'CANCELLED') return false;
  const at = CANCEL_STEPS.indexOf(sale.status as (typeof CANCEL_STEPS)[number]);
  if (at < 0 || at > CANCEL_STEPS.indexOf(rules.until)) return false;
  return rules.paid || Number(sale.amountPaid) <= 0;
}
