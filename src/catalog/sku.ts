/** Formats a category SKU, e.g. ("RG", 7, 3) → "RG007". Numbers past the padding keep growing (RG1000). */
export function formatSku(prefix: string, n: number, padding: number): string {
  return `${prefix.toUpperCase()}${String(n).padStart(padding, '0')}`;
}

/** SKU for the n-th variant of a product with several variants, e.g. ("RG007", 2) → "RG007-02". */
export function variantSku(productSku: string, index: number): string {
  return `${productSku}-${String(index).padStart(2, '0')}`;
}
