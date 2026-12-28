import { ConflictException } from '@nestjs/common';
import { z } from 'zod';
import { round2 } from '../common/money';
import type { Prisma } from '../generated/prisma/client';
import { type Applied, allocate, type CustomerContext, priceCart, type Quote, type Rule } from '../storefronts/discounts';

/** A discount staff give on the whole order, on top of line discounts and offers. */
export const orderDiscountSchema = z
  .object({
    type: z.enum(['PERCENT', 'FIXED']),
    value: z.number().min(0).max(10_000_000),
    reason: z.string().trim().max(120).optional(),
  })
  .refine((d) => d.type !== 'PERCENT' || d.value <= 100, { path: ['value'], message: 'Use a percentage up to 100' });
export type OrderDiscount = z.infer<typeof orderDiscountSchema>;

export interface PricedLine {
  productSku: string;
  categorySlug: string | null;
  quantity: number;
  unitPrice: number;
  /** Rupees off this line. */
  discount: number;
}

/**
 * Prices a staff order: line discounts first, then the brand's offers, then the order discount on what is left.
 * Offers and the order discount are spread over the lines, so line totals plus delivery always equal the total.
 */
export function priceOrder(
  lines: PricedLine[],
  opts: {
    rules?: Rule[];
    couponCode?: string | null;
    customer?: CustomerContext;
    orderDiscount?: OrderDiscount;
    shipping?: number;
    now?: Date;
  } = {},
) {
  const gross = lines.map((l) => round2(l.quantity * l.unitPrice));
  let discounts = lines.map((l) => round2(l.discount));
  let shipping = round2(opts.shipping ?? 0);
  let applied: Applied[] = [];
  let coupon: Quote['coupon'] = null;
  const lineDiscount = round2(discounts.reduce((a, b) => a + b, 0));

  if (opts.rules?.length || opts.couponCode) {
    const q = priceCart(
      lines.map((l, i) => ({ ...l, unitPrice: l.quantity ? (gross[i]! - discounts[i]!) / l.quantity : 0 })),
      opts.rules ?? [],
      { code: opts.couponCode, customer: opts.customer, shipping, now: opts.now },
    );
    discounts = discounts.map((d, i) => round2(d + (q.lineDiscounts[i] ?? 0)));
    ({ shipping, applied, coupon } = q);
  }

  let orderDiscount = 0;
  if (opts.orderDiscount?.value) {
    const net = lines.map((l, i) => ({ ...l, quantity: 1, unitPrice: round2(gross[i]! - discounts[i]!) }));
    const base = round2(net.reduce((s, l) => s + l.unitPrice, 0));
    const { type, value } = opts.orderDiscount;
    orderDiscount = Math.min(base, type === 'PERCENT' ? round2((base * value) / 100) : round2(value));
    const shares = allocate(
      orderDiscount,
      net,
      net.map(() => true),
    );
    discounts = discounts.map((d, i) => round2(d + shares[i]!));
  }

  const lineTotals = gross.map((g, i) => round2(g - discounts[i]!));
  const subtotal = round2(gross.reduce((a, b) => a + b, 0));
  const discountTotal = round2(discounts.reduce((a, b) => a + b, 0));
  return {
    discounts,
    lineTotals,
    subtotal,
    lineDiscount,
    applied,
    coupon,
    orderDiscount,
    discountTotal,
    shipping,
    total: round2(subtotal - discountTotal + shipping),
  };
}

/** Records the offers used on an order. Counts a use only while the limit allows it, so two orders can't share the last one. */
export async function redeemOffers(tx: Prisma.TransactionClient, applied: Applied[], sale: { id: string; customerId: string | null }) {
  for (const a of applied) {
    const d = await tx.discount.findUniqueOrThrow({ where: { id: a.id } });
    const res = await tx.discount.updateMany({
      where: { id: a.id, ...(d.usageLimit !== null && { usedCount: { lt: d.usageLimit } }) },
      data: { usedCount: { increment: 1 } },
    });
    if (!res.count) throw new ConflictException(`${a.name} has just been fully used`);
    await tx.discountRedemption.create({ data: { discountId: a.id, saleId: sale.id, customerId: sale.customerId, amount: a.amount } });
  }
}
