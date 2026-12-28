import { z } from 'zod';

/** Fields a label can show. `text` prints fixed text the owner types (e.g. a shop name or "Made in India"). */
export const LABEL_FIELDS = ['barcode', 'name', 'sku', 'variant', 'price', 'mrp', 'category', 'brand', 'text'] as const;

const fieldSchema = z.object({
  key: z.enum(LABEL_FIELDS),
  show: z.boolean().default(true),
  /** Text size in points; for the barcode, its bar height in millimetres. */
  size: z.number().min(4).max(40).default(8),
  bold: z.boolean().default(false),
  /** Fixed text for `text`; label prefix for others (e.g. "MRP"). */
  text: z.string().max(60).optional(),
  /** Barcode only: print the code under the bars. */
  showCode: z.boolean().optional(),
});

export const labelConfigSchema = z.object({
  widthMm: z.number().min(15).max(150),
  heightMm: z.number().min(10).max(150),
  /** roll = one label per page (thermal printers); a4 = a grid of labels on A4 sheets. */
  sheet: z.enum(['roll', 'a4']).default('roll'),
  columns: z.number().int().min(1).max(6).default(3),
  paddingMm: z.number().min(0).max(10).default(1.5),
  align: z.enum(['left', 'center']).default('center'),
  /** Which brand's selling price to print; null prints no brand price. */
  priceStorefrontId: z.uuid().nullable().default(null),
  fields: z.array(fieldSchema).min(1).max(12),
});

export type LabelConfig = z.infer<typeof labelConfigSchema>;

export const DEFAULT_LABEL_CONFIG: LabelConfig = {
  widthMm: 50,
  heightMm: 25,
  sheet: 'roll',
  columns: 3,
  paddingMm: 1.5,
  align: 'center',
  priceStorefrontId: null,
  fields: [
    { key: 'name', show: true, size: 8, bold: true },
    { key: 'barcode', show: true, size: 9, bold: false, showCode: true },
    { key: 'variant', show: true, size: 7, bold: false },
    { key: 'price', show: true, size: 9, bold: true, text: '₹' },
    { key: 'sku', show: false, size: 7, bold: false },
    { key: 'mrp', show: false, size: 7, bold: false, text: 'MRP' },
    { key: 'category', show: false, size: 7, bold: false },
    { key: 'brand', show: false, size: 7, bold: false },
    { key: 'text', show: false, size: 7, bold: false, text: '' },
  ],
};
