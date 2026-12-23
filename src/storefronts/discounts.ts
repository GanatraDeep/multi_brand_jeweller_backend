import { z } from 'zod';
import { round2 } from '../common/money';

/**
 * Coupons and automatic sales: the rules a brand sets in the studio, and the pure calculation that
 * applies them to a cart. The same function prices the cart preview and, later, the order itself.
 */

const money = z.coerce.number().min(0).max(10_000_000);

export const discountSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    kind: z.enum(['COUPON', 'AUTOMATIC']),
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9_-]{3,30}$/, 'Use 3 to 30 letters, numbers, - or _')
      .nullable()
      .optional(),
    type: z.enum(['PERCENT', 'FIXED', 'FREE_SHIPPING']),
    value: money.default(0),
    maxDiscount: money.nullable().optional(),
    minOrder: money.nullable().optional(),
    minQuantity: z.number().int().min(1).max(1000).nullable().optional(),
    scope: z.enum(['ALL', 'CATEGORIES', 'PRODUCTS']).default('ALL'),
    categorySlugs: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
    productSkus: z.array(z.string().trim().min(1).max(60)).max(200).default([]),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    usageLimit: z.number().int().min(1).nullable().optional(),
    perCustomerLimit: z.number().int().min(1).nullable().optional(),
    firstOrderOnly: z.boolean().default(false),
    combinesWithAutomatic: z.boolean().default(false),
    showOnSite: z.boolean().default(true),
    isActive: z.boolean().default(true),
  })
  .superRefine((d, ctx) => {
    if (d.kind === 'COUPON' && !d.code) ctx.addIssue({ code: 'custom', path: ['code'], message: 'A coupon needs a code' });
    if (d.type === 'PERCENT' && (d.value <= 0 || d.value > 100))
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'Use a percentage from 1 to 100' });
    if (d.type === 'FIXED' && d.value <= 0) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Enter the amount off' });
    if (d.startsAt && d.endsAt && d.endsAt <= d.startsAt)
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'The end must be after the start' });
  });
export type DiscountInput = z.infer<typeof discountSchema>;

/** A discount rule with plain numbers (from the database row). */
export interface Rule {
  id: string;
  name: string;
  kind: 'COUPON' | 'AUTOMATIC';
  code: string | null;
  type: 'PERCENT' | 'FIXED' | 'FREE_SHIPPING';
  value: number;
  maxDiscount: number | null;
  minOrder: number | null;
  minQuantity: number | null;
  scope: 'ALL' | 'CATEGORIES' | 'PRODUCTS';
  categorySlugs: string[];
  productSkus: string[];
  startsAt: Date | null;
  endsAt: Date | null;
  usageLimit: number | null;
  perCustomerLimit: number | null;
  usedCount: number;
  firstOrderOnly: boolean;
  combinesWithAutomatic: boolean;
  isActive: boolean;
}

export function toRule(d: { value: unknown; maxDiscount: unknown; minOrder: unknown; [k: string]: unknown }): Rule {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return { ...(d as unknown as Rule), value: Number(d.value), maxDiscount: num(d.maxDiscount), minOrder: num(d.minOrder) };
}

export interface CartLine {
  /** Product SKU (the design), used for product-scoped offers. */
  productSku: string;
  categorySlug: string | null;
  unitPrice: number;
  quantity: number;
}

export interface CustomerContext {
  /** Orders placed before; undefined when the shopper is not signed in yet. */
  previousOrders?: number;
  /** Times this customer used each discount. */
  uses?: Record<string, number>;
}

export interface Applied {
  id: string;
  name: string;
  kind: Rule['kind'];
  code: string | null;
  amount: number;
  freeShipping: boolean;
}

export interface Quote {
  subtotal: number;
  applied: Applied[];
  discountTotal: number;
  shipping: number;
  total: number;
  /** Discount per line, in line order, summing to the item discounts (not shipping). */
  lineDiscounts: number[];
  coupon: { code: string; status: 'applied' | 'invalid' | 'not_eligible' | 'not_better'; message: string } | null;
  /** Nudges such as "Add ₹300 more to get Festive sale". */
  hints: string[];
}

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Short human summary, e.g. "20% off orders above ₹1,499 (up to ₹500)". */
export function describe(
  r: Pick<Rule, 'type' | 'value' | 'maxDiscount' | 'minOrder' | 'minQuantity' | 'scope'> &
    Partial<Pick<Rule, 'categorySlugs' | 'productSkus'>>,
  categoryNames?: Map<string, string>,
) {
  const what = r.type === 'PERCENT' ? `${r.value}% off` : r.type === 'FIXED' ? `${inr(r.value)} off` : 'Free shipping';
  const named = (r.categorySlugs ?? []).map((s) => categoryNames?.get(s)).filter((n): n is string => !!n);
  const list = named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}` : named[0];
  const designs = r.productSkus?.length ?? 0;
  const on =
    r.scope === 'ALL'
      ? ''
      : r.scope === 'CATEGORIES'
        ? ` ${list && named.length <= 3 ? list : 'selected categories'}`
        : ` ${designs ? `${designs} selected design${designs === 1 ? '' : 's'}` : 'selected designs'}`;
  const parts = [what + (on ? ` on${on}` : '')];
  if (r.minOrder) parts.push(`on orders above ${inr(r.minOrder)}`);
  if (r.minQuantity) parts.push(`when you buy ${r.minQuantity} or more`);
  let text = parts.join(' ');
  if (r.type === 'PERCENT' && r.maxDiscount) text += ` (up to ${inr(r.maxDiscount)})`;
  return text;
}

type Check = { ok: true; amount: number; eligible: boolean[] } | { ok: false; reason: string; hint?: string };

function check(r: Rule, lines: CartLine[], customer: CustomerContext, shipping: number, now: Date): Check {
  if (!r.isActive) return { ok: false, reason: 'This code is no longer active' };
  if (r.startsAt && r.startsAt > now) return { ok: false, reason: 'This offer has not started yet' };
  if (r.endsAt && r.endsAt <= now) return { ok: false, reason: 'This offer has ended' };
  if (r.usageLimit !== null && r.usedCount >= r.usageLimit) return { ok: false, reason: 'This code has been fully used' };
  if (r.perCustomerLimit !== null && (customer.uses?.[r.id] ?? 0) >= r.perCustomerLimit)
    return { ok: false, reason: 'You have already used this code' };
  if (r.firstOrderOnly && (customer.previousOrders ?? 0) > 0) return { ok: false, reason: 'This code is for first orders only' };

  const skus = new Set(r.productSkus.map((s) => s.toUpperCase()));
  const cats = new Set(r.categorySlugs);
  const eligible = lines.map((l) =>
    r.scope === 'ALL' ? true : r.scope === 'PRODUCTS' ? skus.has(l.productSku.toUpperCase()) : !!l.categorySlug && cats.has(l.categorySlug),
  );
  const base = round2(lines.reduce((s, l, i) => s + (eligible[i] ? l.unitPrice * l.quantity : 0), 0));
  const qty = lines.reduce((s, l, i) => s + (eligible[i] ? l.quantity : 0), 0);
  if (qty === 0) return { ok: false, reason: 'No item in your bag is part of this offer' };
  if (r.minOrder !== null && base < r.minOrder)
    return {
      ok: false,
      reason: `Add ${inr(round2(r.minOrder - base))} more to use this code`,
      hint: `Add ${inr(round2(r.minOrder - base))} more to get ${r.name}`,
    };
  if (r.minQuantity !== null && qty < r.minQuantity)
    return {
      ok: false,
      reason: `Add ${r.minQuantity - qty} more item${r.minQuantity - qty === 1 ? '' : 's'} to use this code`,
      hint: `Add ${r.minQuantity - qty} more item${r.minQuantity - qty === 1 ? '' : 's'} to get ${r.name}`,
    };

  let amount = 0;
  if (r.type === 'PERCENT') amount = Math.min(round2((base * r.value) / 100), r.maxDiscount ?? Number.POSITIVE_INFINITY);
  else if (r.type === 'FIXED') amount = Math.min(r.value, base);
  else amount = shipping;
  return { ok: true, amount: round2(amount), eligible };
}

/** Splits an amount over the eligible lines by their value; the last line takes the rounding. */
export function allocate(amount: number, lines: CartLine[], eligible: boolean[]) {
  const totals = lines.map((l, i) => (eligible[i] ? l.unitPrice * l.quantity : 0));
  const base = totals.reduce((a, b) => a + b, 0);
  const out = lines.map(() => 0);
  if (!base || !amount) return out;
  let left = amount;
  const last = totals.map((t, i) => (t > 0 ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  totals.forEach((t, i) => {
    if (!t) return;
    const share = i === last ? round2(left) : round2((amount * t) / base);
    out[i] = share;
    left = round2(left - share);
  });
  return out;
}

/**
 * Prices a cart: the best automatic sale, plus the coupon when it is valid. A coupon that does not
 * combine with sales replaces the sale only when it saves more.
 */
export function priceCart(
  lines: CartLine[],
  rules: Rule[],
  opts: { code?: string | null; customer?: CustomerContext; shipping?: number; now?: Date } = {},
): Quote {
  const now = opts.now ?? new Date();
  const customer = opts.customer ?? {};
  const shippingFee = opts.shipping ?? 0;
  const subtotal = round2(lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0));
  const hints: string[] = [];

  type Cand = { rule: Rule; amount: number; eligible: boolean[] };
  let auto: Cand | null = null;
  for (const r of rules.filter((x) => x.kind === 'AUTOMATIC')) {
    const c = check(r, lines, customer, shippingFee, now);
    if (c.ok) {
      if (!auto || c.amount > auto.amount) auto = { rule: r, amount: c.amount, eligible: c.eligible };
    } else if (c.hint && r.isActive && (!r.startsAt || r.startsAt <= now) && (!r.endsAt || r.endsAt > now)) hints.push(c.hint);
  }

  let coupon: Quote['coupon'] = null;
  let couponCand: Cand | null = null;
  const code = opts.code?.trim().toUpperCase();
  if (code) {
    const r = rules.find((x) => x.kind === 'COUPON' && x.code === code);
    if (!r) coupon = { code, status: 'invalid', message: 'This code is not valid' };
    else {
      const c = check(r, lines, customer, shippingFee, now);
      if (!c.ok) coupon = { code, status: 'not_eligible', message: c.reason };
      else {
        couponCand = { rule: r, amount: c.amount, eligible: c.eligible };
        coupon = { code, status: 'applied', message: `${r.name} applied` };
      }
    }
  }

  let chosen: Cand[] = auto ? [auto] : [];
  if (couponCand) {
    if (couponCand.rule.combinesWithAutomatic || !auto) chosen = [...chosen, couponCand];
    else if (couponCand.amount > auto.amount) chosen = [couponCand];
    else coupon = { code: code!, status: 'not_better', message: `Your ${auto.rule.name} already saves more than this code` };
  }

  // Item discounts can never take the bag below zero; free shipping only removes the fee.
  const lineDiscounts = lines.map(() => 0);
  let freeShipping = false;
  const applied: Applied[] = [];
  for (const c of chosen) {
    if (c.rule.type === 'FREE_SHIPPING') {
      freeShipping = true;
      applied.push({ id: c.rule.id, name: c.rule.name, kind: c.rule.kind, code: c.rule.code, amount: c.amount, freeShipping: true });
      continue;
    }
    const room = round2(subtotal - lineDiscounts.reduce((a, b) => a + b, 0));
    const amount = Math.min(c.amount, room);
    allocate(amount, lines, c.eligible).forEach((v, i) => {
      lineDiscounts[i] = round2(lineDiscounts[i]! + v);
    });
    applied.push({ id: c.rule.id, name: c.rule.name, kind: c.rule.kind, code: c.rule.code, amount, freeShipping: false });
  }
  const shipping = freeShipping ? 0 : shippingFee;
  const itemDiscount = round2(lineDiscounts.reduce((a, b) => a + b, 0));
  const discountTotal = round2(itemDiscount + (freeShipping ? shippingFee : 0));
  return {
    subtotal,
    applied,
    discountTotal,
    shipping,
    total: round2(subtotal - itemDiscount + shipping),
    lineDiscounts,
    coupon,
    hints: [...new Set(hints)].slice(0, 2),
  };
}
