import { discounted } from '../common/money';

type PriceDisplay = 'ACTUAL_AND_DISCOUNTED' | 'DISCOUNTED_ONLY' | 'ACTUAL_ONLY';

/** What a storefront shows for a price, according to its display mode (PRD §33). */
export function presentPrice(price: number, discountPercent: number, mode: PriceDisplay) {
  const finalPrice = discounted(price, discountPercent);
  switch (mode) {
    case 'ACTUAL_ONLY':
      return { price, finalPrice: price, compareAtPrice: null, discountPercent: 0 };
    case 'DISCOUNTED_ONLY':
      return { price: finalPrice, finalPrice, compareAtPrice: null, discountPercent: 0 };
    default:
      return { price: finalPrice, finalPrice, compareAtPrice: discountPercent > 0 ? price : null, discountPercent };
  }
}

/** Images chosen for a storefront in its order, or all images; optionally shuffled (PRD §6). */
export function pickImages<T extends { id: string }>(all: T[], imageIds: string[], randomize: boolean, rand = Math.random): T[] {
  const chosen = imageIds.length ? imageIds.map((id) => all.find((i) => i.id === id)).filter((i): i is T => Boolean(i)) : [...all];
  if (randomize) {
    for (let i = chosen.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [chosen[i], chosen[j]] = [chosen[j], chosen[i]];
    }
  }
  return chosen;
}
