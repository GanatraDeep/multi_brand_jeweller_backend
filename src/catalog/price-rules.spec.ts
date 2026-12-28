import { describe, expect, it } from 'vitest';
import { applyPriceRule, calculatePrices, type PriceRule, priceRuleSchema, pricingSchema } from './price-rules';

const rule = (steps: PriceRule['bands'][number]['steps'], round: PriceRule['round'] = { to: 0, mode: 'NEAREST' }): PriceRule => ({
  bands: [{ upTo: null, steps }],
  round,
});
const FEZY = '11111111-1111-4111-8111-111111111111';
const TWO = '22222222-2222-4222-8222-222222222222';
const THREE = '33333333-3333-4333-8333-333333333333';
const RINGS = '44444444-4444-4444-8444-444444444444';

describe('applyPriceRule', () => {
  it('adds or takes off rupees and percentages, in order', () => {
    expect(applyPriceRule(rule([{ op: 'SUBTRACT', value: 20 }]), 120)).toBe(100);
    expect(applyPriceRule(rule([{ op: 'ADD_PERCENT', value: 25 }]), 120)).toBe(150);
    expect(applyPriceRule(rule([{ op: 'SUBTRACT_PERCENT', value: 10 }]), 99)).toBe(89.1);
    expect(
      applyPriceRule(
        rule([
          { op: 'ADD_PERCENT', value: 50 },
          { op: 'ADD', value: 10 },
        ]),
        120,
      ),
    ).toBe(190);
  });

  it('never goes below zero', () => {
    expect(applyPriceRule(rule([{ op: 'SUBTRACT', value: 50 }]), 20)).toBe(0);
  });

  it('rounds nearest, up or down without lifting exact multiples', () => {
    expect(applyPriceRule(rule([], { to: 10, mode: 'NEAREST' }), 124)).toBe(120);
    expect(applyPriceRule(rule([], { to: 10, mode: 'UP' }), 121)).toBe(130);
    expect(applyPriceRule(rule([], { to: 5, mode: 'DOWN' }), 124)).toBe(120);
    expect(applyPriceRule(rule([{ op: 'ADD_PERCENT', value: 10 }], { to: 10, mode: 'UP' }), 100)).toBe(110);
  });

  it('uses the band the base price falls in', () => {
    const banded: PriceRule = {
      bands: [
        { upTo: 100, steps: [{ op: 'ADD', value: 50 }] },
        { upTo: null, steps: [{ op: 'ADD_PERCENT', value: 30 }] },
      ],
      round: { to: 0, mode: 'NEAREST' },
    };
    expect(applyPriceRule(banded, 100)).toBe(150);
    expect(applyPriceRule(banded, 200)).toBe(260);
  });

  it('rejects bands that leave a gap at the top or go down', () => {
    expect(priceRuleSchema.safeParse({ bands: [{ upTo: 100, steps: [] }] }).success).toBe(false);
    expect(
      priceRuleSchema.safeParse({
        bands: [
          { upTo: 200, steps: [] },
          { upTo: 100, steps: [] },
          { upTo: null, steps: [] },
        ],
      }).success,
    ).toBe(false);
  });
});

describe('calculatePrices', () => {
  const pricing = pricingSchema.parse({
    baseStorefrontId: FEZY,
    rules: {
      cost: rule([{ op: 'SUBTRACT', value: 20 }]),
      brands: { [TWO]: rule([{ op: 'ADD', value: 80 }]), [THREE]: rule([{ op: 'ADD', value: 105 }]) },
    },
    categories: [{ categoryId: RINGS, rules: { cost: null, brands: { [TWO]: rule([{ op: 'ADD_PERCENT', value: 100 }]) } } }],
  });

  it("matches the client's example: 120 gives 100, 200 and 225", () => {
    expect(calculatePrices(pricing, undefined, 120)).toEqual({ cost: 100, brands: { [TWO]: 200, [THREE]: 225 } });
  });

  it("uses a category's own rules instead", () => {
    expect(calculatePrices(pricing, RINGS, 120)).toEqual({ cost: undefined, brands: { [TWO]: 240 } });
  });
});
