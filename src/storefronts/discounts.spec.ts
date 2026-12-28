import { describe as group, expect, it } from 'vitest';
import { type CartLine, describe, priceCart, type Rule } from './discounts';

const rule = (r: Partial<Rule>): Rule => ({
  id: r.code ?? r.name ?? 'r',
  name: 'Offer',
  kind: 'AUTOMATIC',
  code: null,
  type: 'PERCENT',
  value: 10,
  maxDiscount: null,
  minOrder: null,
  minQuantity: null,
  scope: 'ALL',
  categorySlugs: [],
  productSkus: [],
  startsAt: null,
  endsAt: null,
  usageLimit: null,
  perCustomerLimit: null,
  usedCount: 0,
  firstOrderOnly: false,
  combinesWithAutomatic: false,
  isActive: true,
  ...r,
});
const bag: CartLine[] = [
  { productSku: 'ER001', categorySlug: 'earrings', unitPrice: 500, quantity: 2 },
  { productSku: 'RG001', categorySlug: 'rings', unitPrice: 999, quantity: 1 },
];

group('priceCart', () => {
  it('applies the best automatic sale and splits it over the lines', () => {
    const q = priceCart(bag, [rule({ name: 'Small', value: 5 }), rule({ name: 'Big', value: 20 })]);
    expect(q.subtotal).toBe(1999);
    expect(q.applied.map((a) => a.name)).toEqual(['Big']);
    expect(q.discountTotal).toBe(399.8);
    expect(q.lineDiscounts.reduce((a, b) => a + b, 0)).toBeCloseTo(399.8, 2);
    expect(q.total).toBe(1599.2);
  });

  it('limits an offer to categories or designs, with a cap', () => {
    const q = priceCart(bag, [rule({ scope: 'CATEGORIES', categorySlugs: ['earrings'], value: 50, maxDiscount: 300 })]);
    expect(q.discountTotal).toBe(300);
    expect(q.lineDiscounts).toEqual([300, 0]);
    const p = priceCart(bag, [rule({ scope: 'PRODUCTS', productSkus: ['rg001'], type: 'FIXED', value: 2000 })]);
    expect(p.discountTotal).toBe(999);
  });

  it('checks coupons: unknown, minimum order, used up, first order, dates', () => {
    const now = new Date('2026-12-20T10:00:00Z');
    const rules = [
      rule({ kind: 'COUPON', code: 'SHINE20', name: 'Shine', value: 20, minOrder: 2500 }),
      rule({ kind: 'COUPON', code: 'GONE', usageLimit: 5, usedCount: 5 }),
      rule({ kind: 'COUPON', code: 'WELCOME', firstOrderOnly: true }),
      rule({ kind: 'COUPON', code: 'LATER', startsAt: new Date('2027-01-01') }),
    ];
    expect(priceCart(bag, rules, { code: 'nope', now }).coupon).toMatchObject({ status: 'invalid' });
    expect(priceCart(bag, rules, { code: 'shine20', now }).coupon).toMatchObject({
      status: 'not_eligible',
      message: 'Add ₹501 more to use this code',
    });
    expect(priceCart(bag, rules, { code: 'GONE', now }).coupon?.status).toBe('not_eligible');
    expect(priceCart(bag, rules, { code: 'WELCOME', now, customer: { previousOrders: 2 } }).coupon?.status).toBe('not_eligible');
    expect(priceCart(bag, rules, { code: 'WELCOME', now, customer: { previousOrders: 0 } }).coupon?.status).toBe('applied');
    expect(priceCart(bag, rules, { code: 'LATER', now }).coupon?.message).toBe('This offer has not started yet');
  });

  it('keeps the bigger of a sale and a coupon unless the coupon combines', () => {
    const sale = rule({ name: 'Sale', value: 20 });
    const small = rule({ kind: 'COUPON', code: 'TEN', value: 10 });
    const q = priceCart(bag, [sale, small], { code: 'TEN' });
    expect(q.coupon?.status).toBe('not_better');
    expect(q.applied.map((a) => a.name)).toEqual(['Sale']);
    const big = rule({ kind: 'COUPON', code: 'FLAT', type: 'FIXED', value: 1000, name: 'Flat' });
    expect(priceCart(bag, [sale, big], { code: 'FLAT' }).applied.map((a) => a.name)).toEqual(['Flat']);
    const stack = rule({ kind: 'COUPON', code: 'PLUS', type: 'FIXED', value: 100, combinesWithAutomatic: true });
    expect(priceCart(bag, [sale, stack], { code: 'PLUS' }).discountTotal).toBe(499.8);
  });

  it('removes shipping with a free-shipping offer and nudges towards a minimum', () => {
    const q = priceCart(bag, [rule({ name: 'Free delivery', type: 'FREE_SHIPPING', value: 0 })], { shipping: 99 });
    expect(q).toMatchObject({ shipping: 0, total: 1999, discountTotal: 99 });
    const n = priceCart(bag, [rule({ name: 'Festive sale', minOrder: 2999 })]);
    expect(n.hints).toEqual(['Add ₹1,000 more to get Festive sale']);
  });

  it('describes an offer in words', () => {
    expect(describe(rule({ value: 20, minOrder: 1499, maxDiscount: 500 }))).toBe('20% off on orders above ₹1,499 (up to ₹500)');
    expect(describe(rule({ type: 'FREE_SHIPPING' }))).toBe('Free shipping');
  });
});
