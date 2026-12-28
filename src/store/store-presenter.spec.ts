import { describe, expect, it } from 'vitest';
import { pickImages, presentPrice } from './store-presenter';

describe('presentPrice', () => {
  it('shows actual and discounted price', () => {
    expect(presentPrice(100, 10, 'ACTUAL_AND_DISCOUNTED')).toEqual({ price: 90, finalPrice: 90, compareAtPrice: 100, discountPercent: 10 });
  });
  it('hides the actual price in discounted-only mode', () => {
    expect(presentPrice(100, 10, 'DISCOUNTED_ONLY')).toMatchObject({ price: 90, compareAtPrice: null });
  });
  it('ignores the discount in actual-only mode', () => {
    expect(presentPrice(100, 10, 'ACTUAL_ONLY')).toMatchObject({ price: 100, finalPrice: 100 });
  });
});

describe('pickImages', () => {
  const imgs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  it('returns all images when none are selected', () => {
    expect(pickImages(imgs, [], false).map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });
  it('keeps the storefront selection and order', () => {
    expect(pickImages(imgs, ['c', 'a'], false).map((i) => i.id)).toEqual(['c', 'a']);
  });
  it('shuffles when randomize is on', () => {
    expect(pickImages(imgs, [], true, () => 0).map((i) => i.id)).toEqual(['b', 'c', 'a']);
  });
});
