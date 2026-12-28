/** Round to 2 decimals (paise). Amounts are stored as Decimal(12,2). */
export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/** Price after a percentage discount. */
export const discounted = (price: number, discountPercent: number): number => round2(price * (1 - discountPercent / 100));
