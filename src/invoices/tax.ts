import { z } from 'zod';
import { round2 } from '../common/money';

/**
 * A company's tax setup. Selling prices always include tax, so an invoice splits each amount into its
 * taxable value and the tax lines; order totals and dues never change.
 */
export const taxConfigSchema = z.object({
  /** GST: CGST + SGST within the state, IGST across states. CUSTOM: fixed components such as VAT. NONE: no tax. */
  scheme: z.enum(['GST', 'CUSTOM', 'NONE']).default('GST'),
  /** Printed beside the company's registration number, e.g. GSTIN, VAT No, TRN. */
  registrationLabel: z.string().max(20).optional(),
  /** Overrides the document title, e.g. "VAT invoice". */
  documentTitle: z.string().max(40).optional(),
  /** CUSTOM only: each one is charged on the taxable value. */
  components: z
    .array(z.object({ name: z.string().min(1).max(30), rate: z.number().min(0).max(100) }))
    .max(5)
    .default([]),
});
export type TaxConfig = z.infer<typeof taxConfigSchema>;

export interface TaxLine {
  name: string;
  rate: number;
  amount: number;
}

export const readTaxConfig = (raw: unknown): TaxConfig => {
  const parsed = taxConfigSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : taxConfigSchema.parse({});
};

/** Splits a tax-inclusive total into taxable value and tax lines. The last line absorbs rounding. */
export function computeTax(total: number, config: TaxConfig, gstRate: number, interState: boolean) {
  const parts: { name: string; rate: number }[] =
    config.scheme === 'NONE'
      ? []
      : config.scheme === 'CUSTOM'
        ? config.components.filter((c) => c.rate > 0)
        : gstRate <= 0
          ? []
          : interState
            ? [{ name: 'IGST', rate: gstRate }]
            : [
                { name: 'CGST', rate: gstRate / 2 },
                { name: 'SGST', rate: gstRate / 2 },
              ];
  const rate = parts.reduce((s, p) => s + p.rate, 0);
  const taxableValue = rate > 0 ? round2((total * 100) / (100 + rate)) : round2(total);
  const tax = round2(total - taxableValue);
  let left = tax;
  const taxes: TaxLine[] = parts.map((p, i) => {
    const amount = i === parts.length - 1 ? round2(left) : round2((taxableValue * p.rate) / 100);
    left = round2(left - amount);
    return { ...p, amount };
  });
  const title = config.documentTitle || (rate === 0 ? 'Bill of supply' : config.scheme === 'GST' ? 'Tax invoice' : 'Invoice');
  const by = (n: string) => taxes.find((t) => t.name === n)?.amount ?? 0;
  return { rate, taxableValue, taxes, title, cgst: by('CGST'), sgst: by('SGST'), igst: by('IGST') };
}
