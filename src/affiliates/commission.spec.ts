import { describe, expect, it } from 'vitest';
import { type CommissionRules, commissionOn, earnsOn, orderCommission, rateFor } from './commission';

const ring = { productId: 'ring', categoryId: 'rings' };
const chain = { productId: 'chain', categoryId: 'chains' };
const rules = (over: Partial<CommissionRules> = {}): CommissionRules => ({
  special: [],
  own: null,
  program: { type: 'PERCENT', value: 10 },
  assigned: [],
  ...over,
});
const special = (affiliateId: string | null, target: { productId?: string; categoryId?: string }, value: number) => ({
  affiliateId,
  productId: null,
  categoryId: null,
  ...target,
  type: 'PERCENT' as const,
  value,
});
const line = (item: typeof ring, lineTotal: number, quantity = 1) => ({ ...item, sku: 'S', name: 'N', quantity, lineTotal });

describe('rateFor', () => {
  it('uses the most specific rate that exists', () => {
    const all = [
      special('a', { productId: 'ring' }, 50),
      special('a', { categoryId: 'rings' }, 40),
      special(null, { productId: 'ring' }, 30),
      special(null, { categoryId: 'rings' }, 20),
    ];
    const own = { type: 'PERCENT' as const, value: 15 };
    for (const [i, value] of [50, 40, 30, 20, 15].entries()) expect(rateFor(rules({ special: all.slice(i), own }), ring).value).toBe(value);
    expect(rateFor(rules({ special: all }), chain)).toMatchObject({ value: 10, source: 'DEFAULT' });
  });
});

describe('commissionOn', () => {
  it('pays a fixed amount per piece, never more than the pieces sold for', () => {
    expect(commissionOn({ type: 'FIXED', value: 25 }, 3, 900)).toBe(75);
    expect(commissionOn({ type: 'FIXED', value: 25 }, 3, 60)).toBe(60);
    expect(commissionOn({ type: 'PERCENT', value: 12.5 }, 3, 99.99)).toBe(12.5);
  });
});

describe('orderCommission', () => {
  it('counts only assigned products and categories', () => {
    const r = rules({ assigned: [{ productId: null, categoryId: 'rings' }] });
    expect(earnsOn(r, chain)).toBe(false);
    expect(orderCommission(r, [line(ring, 500), line(chain, 1000)], null)).toMatchObject({ eligibleValue: 500, commission: 50, net: 50 });
  });

  it('takes the coupon out of the commission without counting it twice', () => {
    // 1000 less a 5% coupon: 10% of 1000 is 100, less the 50 given away.
    const got = orderCommission(rules(), [line(ring, 570), line(chain, 380)], { amount: 50, fromCommission: true });
    expect(got).toMatchObject({ eligibleValue: 1000, commission: 100, couponDiscount: 50, net: 50 });
  });

  it('works on the discounted price when the brand pays for the coupon, and never goes below zero', () => {
    expect(orderCommission(rules(), [line(ring, 950)], { amount: 50, fromCommission: false })).toMatchObject({
      eligibleValue: 950,
      couponDiscount: 0,
      net: 95,
    });
    expect(orderCommission(rules(), [line(ring, 800)], { amount: 200, fromCommission: true })).toMatchObject({ commission: 100, net: 0 });
  });
});
