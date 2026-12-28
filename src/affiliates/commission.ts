import { round2 } from '../common/money';
import type { CommissionType } from './program';

/** Which commission applies to a product, and what an order earns. Pure, so the panel and the orders always agree. */

export interface Rate {
  type: CommissionType;
  value: number;
}
export type RateSource = 'OWN_PRODUCT' | 'OWN_CATEGORY' | 'PRODUCT' | 'CATEGORY' | 'OWN_DEFAULT' | 'DEFAULT';

/** A special rate: `affiliateId` null applies to every affiliate of the brand. */
export interface SpecialRate extends Rate {
  affiliateId: string | null;
  productId: string | null;
  categoryId: string | null;
}

export interface CommissionRules {
  special: SpecialRate[];
  /** The affiliate's own default, when they have one. */
  own: Rate | null;
  program: Rate;
  /** Empty means the whole catalogue. */
  assigned: { productId: string | null; categoryId: string | null }[];
}

interface Item {
  productId: string;
  categoryId: string;
}

/**
 * Most specific first: this affiliate's product rate, their category rate, the brand's product rate,
 * the brand's category rate, this affiliate's default, the program default.
 */
export function rateFor(rules: CommissionRules, item: Item): Rate & { source: RateSource } {
  const find = (own: boolean, by: 'productId' | 'categoryId') =>
    rules.special.find((r) => (r.affiliateId !== null) === own && r[by] === item[by]);
  const steps: [RateSource, Rate | null | undefined][] = [
    ['OWN_PRODUCT', find(true, 'productId')],
    ['OWN_CATEGORY', find(true, 'categoryId')],
    ['PRODUCT', find(false, 'productId')],
    ['CATEGORY', find(false, 'categoryId')],
    ['OWN_DEFAULT', rules.own],
  ];
  for (const [source, r] of steps) if (r) return { type: r.type, value: r.value, source };
  return { ...rules.program, source: 'DEFAULT' };
}

export const earnsOn = (rules: CommissionRules, item: Item) =>
  !rules.assigned.length || rules.assigned.some((a) => a.productId === item.productId || a.categoryId === item.categoryId);

/** Commission on `quantity` pieces worth `value` together. A fixed amount never exceeds what the pieces sold for. */
export const commissionOn = (rate: Rate, quantity: number, value: number) =>
  Math.max(0, rate.type === 'PERCENT' ? round2((value * rate.value) / 100) : Math.min(round2(rate.value * quantity), round2(value)));

export interface OrderLine extends Item {
  sku: string;
  name: string;
  quantity: number;
  /** After every discount. */
  lineTotal: number;
}

/**
 * What an order earns. When the affiliate's coupon comes out of their commission, commission is worked out on
 * the price before that coupon and the coupon is then taken off, so the discount is not counted twice.
 */
export function orderCommission(rules: CommissionRules, lines: OrderLine[], coupon: { amount: number; fromCommission: boolean } | null) {
  const total = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
  const addBack = coupon?.fromCommission ? coupon.amount : 0;
  const out = lines
    .filter((l) => earnsOn(rules, l))
    .map((l) => {
      const share = addBack ? (total > 0 ? (addBack * l.lineTotal) / total : addBack / lines.length) : 0;
      const value = round2(l.lineTotal + share);
      const rate = rateFor(rules, l);
      return {
        sku: l.sku,
        name: l.name,
        quantity: l.quantity,
        value,
        type: rate.type,
        rate: rate.value,
        commission: commissionOn(rate, l.quantity, value),
      };
    });
  const commission = round2(out.reduce((s, l) => s + l.commission, 0));
  const couponDiscount = round2(addBack);
  return {
    lines: out,
    eligibleValue: round2(out.reduce((s, l) => s + l.value, 0)),
    commission,
    couponDiscount,
    net: round2(Math.max(0, commission - couponDiscount)),
  };
}
