import { describe, expect, it } from 'vitest';
import { toRule } from '../storefronts/discounts';
import { priceOrder } from './order-pricing';

const line = (unitPrice: number, quantity = 1, discount = 0) => ({ productSku: 'A', categorySlug: null, unitPrice, quantity, discount });
const coupon = toRule({
  id: 'c1',
  name: 'Festive',
  kind: 'COUPON',
  code: 'FEST10',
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
});

describe('priceOrder', () => {
  it('takes line discounts, then the coupon, then the order discount', () => {
    const p = priceOrder([line(100, 10, 100), line(100, 1)], {
      rules: [coupon],
      couponCode: 'fest10',
      orderDiscount: { type: 'PERCENT', value: 10 },
      shipping: 50,
    });
    // 1100 − 100 = 1000, less 10% = 900, less 10% = 810, plus delivery.
    expect(p).toMatchObject({ subtotal: 1100, lineDiscount: 100, orderDiscount: 90, discountTotal: 290, total: 860 });
    expect(p.applied[0]).toMatchObject({ code: 'FEST10', amount: 100 });
  });

  it('spreads the order discount so line totals always add up', () => {
    const p = priceOrder([line(33.33), line(33.33), line(33.33)], { orderDiscount: { type: 'FIXED', value: 10 } });
    expect(p.orderDiscount).toBe(10);
    expect(p.lineTotals.reduce((a, b) => a + b, 0)).toBeCloseTo(p.total, 2);
    expect(p.total).toBe(89.99);
  });

  it('never goes below zero', () => {
    expect(priceOrder([line(50)], { orderDiscount: { type: 'FIXED', value: 500 }, shipping: 20 })).toMatchObject({
      orderDiscount: 50,
      total: 20,
    });
  });

  it('says why a coupon does not apply', () => {
    expect(priceOrder([line(50)], { couponCode: 'NOPE' }).coupon).toMatchObject({ status: 'invalid' });
  });
});
