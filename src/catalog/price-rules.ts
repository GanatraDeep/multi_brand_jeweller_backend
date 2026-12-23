import { z } from 'zod';
import { round2 } from '../common/money';

export const PRICE_STEP_OPS = ['ADD', 'SUBTRACT', 'ADD_PERCENT', 'SUBTRACT_PERCENT'] as const;

const stepSchema = z
  .object({ op: z.enum(PRICE_STEP_OPS), value: z.number().min(0).max(1_000_000) })
  .refine((s) => s.op !== 'SUBTRACT_PERCENT' || s.value <= 100, { message: 'Cannot take off more than 100%', path: ['value'] });

/** What to do for base prices up to `upTo` rupees (null = any price above the bands before it). */
const bandSchema = z.object({ upTo: z.number().positive().nullable(), steps: z.array(stepSchema).max(5) });

/** How one price follows from the base sale price: the steps of its price band in order, then rounding. */
export const priceRuleSchema = z.object({
  bands: z
    .array(bandSchema)
    .min(1)
    .max(10)
    .refine(
      (bands) =>
        bands.every((b, i) => {
          if (i === bands.length - 1) return b.upTo === null;
          const next = bands[i + 1]!;
          return b.upTo !== null && (next.upTo === null || next.upTo > b.upTo);
        }),
      { message: 'Price ranges must go up, and the last one must cover every higher price' },
    ),
  /** Round to a multiple of `to` rupees; 0 keeps paise. */
  round: z.object({ to: z.number().min(0).max(1000), mode: z.enum(['NEAREST', 'UP', 'DOWN']) }).default({ to: 0, mode: 'NEAREST' }),
});
export type PriceRule = z.infer<typeof priceRuleSchema>;

export const ruleSetSchema = z.object({
  /** Purchase price per piece; null = typed by hand. */
  cost: priceRuleSchema.nullable().default(null),
  /** Sale price per storefront id. A storefront without a rule is priced by hand. */
  brands: z.record(z.uuid(), priceRuleSchema).default({}),
});
export type PriceRuleSet = z.infer<typeof ruleSetSchema>;

export const pricingSchema = z.object({
  /** The brand whose sale price is typed in; the rest is calculated from it. */
  baseStorefrontId: z.uuid().nullable().default(null),
  rules: ruleSetSchema.default({ cost: null, brands: {} }),
  /** Categories with their own rules, used instead of `rules`. */
  categories: z
    .array(z.object({ categoryId: z.uuid(), rules: ruleSetSchema }))
    .max(200)
    .refine((list) => new Set(list.map((c) => c.categoryId)).size === list.length, { message: 'A category can have only one set of rules' })
    .default([]),
});
export type Pricing = z.infer<typeof pricingSchema>;

export function applyPriceRule(rule: PriceRule, base: number): number {
  const band = rule.bands.find((b) => b.upTo === null || base <= b.upTo);
  let price = base;
  for (const { op, value } of band?.steps ?? []) {
    if (op === 'ADD') price += value;
    else if (op === 'SUBTRACT') price -= value;
    else if (op === 'ADD_PERCENT') price *= 1 + value / 100;
    else price *= 1 - value / 100;
  }
  price = round2(Math.max(0, price));
  const { to, mode } = rule.round;
  if (to > 0) {
    // Clears binary noise first, so an exact multiple is never rounded up a whole step.
    const units = Number((price / to).toFixed(6));
    price = (mode === 'UP' ? Math.ceil(units) : mode === 'DOWN' ? Math.floor(units) : Math.round(units)) * to;
  }
  return round2(price);
}

/** Purchase price and the other brands' sale prices for one base sale price. Prices without a rule are left out. */
export function calculatePrices(pricing: Pricing, categoryId: string | undefined, base: number) {
  const rules = pricing.categories.find((c) => c.categoryId === categoryId)?.rules ?? pricing.rules;
  const brands: Record<string, number> = {};
  for (const [storefrontId, rule] of Object.entries(rules.brands)) {
    if (storefrontId !== pricing.baseStorefrontId) brands[storefrontId] = applyPriceRule(rule, base);
  }
  return { cost: rules.cost ? applyPriceRule(rules.cost, base) : undefined, brands };
}
