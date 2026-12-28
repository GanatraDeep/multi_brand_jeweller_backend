import { describe, expect, it } from 'vitest';
import { formatSku, variantSku } from './sku';

describe('formatSku', () => {
  it('pads the number to the category padding', () => {
    expect(formatSku('RG', 1, 3)).toBe('RG001');
    expect(formatSku('ch', 42, 3)).toBe('CH042');
  });

  it('keeps growing past the padding', () => {
    expect(formatSku('RG', 1000, 3)).toBe('RG1000');
  });
});

describe('variantSku', () => {
  it('suffixes a two-digit variant index', () => {
    expect(variantSku('RG007', 2)).toBe('RG007-02');
  });
});
