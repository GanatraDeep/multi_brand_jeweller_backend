import { z } from 'zod';

/** What a shipping sticker can show. `text` can be added many times and may hold placeholders such as {order}. */
export const STICKER_BLOCKS = ['brand', 'to', 'from', 'payment', 'order', 'barcode', 'courier', 'items', 'parcel', 'text'] as const;

const blockSchema = z.object({
  id: z.string().min(1).max(40),
  key: z.enum(STICKER_BLOCKS),
  show: z.boolean().default(true),
  /** Text size in points; for the barcode, its bar height in millimetres. */
  size: z.number().min(4).max(60).default(9),
  bold: z.boolean().default(false),
  align: z.enum(['left', 'center', 'right']).default('left'),
  /** Two half-width blocks in a row sit side by side. */
  half: z.boolean().default(false),
  /** none, a line underneath, a box, or white text on black. */
  frame: z.enum(['none', 'line', 'box', 'solid']).default('line'),
  /** Small heading above the block, e.g. "Deliver to". */
  title: z.string().max(40).default(''),
  /** The text of a `text` block, or a sender address that replaces the company's in `from`. */
  text: z.string().max(500).default(''),
});

export const stickerConfigSchema = z.object({
  widthMm: z.number().min(40).max(210),
  heightMm: z.number().min(30).max(297),
  /** roll = one sticker per page (label printers); a4 = a grid on A4 sheets. */
  sheet: z.enum(['roll', 'a4']).default('roll'),
  columns: z.number().int().min(1).max(4).default(2),
  paddingMm: z.number().min(0).max(15).default(3),
  border: z.boolean().default(true),
  font: z.enum(['sans', 'serif', 'mono']).default('sans'),
  /** The barcode holds the courier's tracking number when there is one, or always the order number. */
  barcodeOf: z.enum(['tracking', 'order']).default('tracking'),
  blocks: z.array(blockSchema).min(1).max(20),
});
export type StickerConfig = z.infer<typeof stickerConfigSchema>;

const block = (key: (typeof STICKER_BLOCKS)[number], patch: Partial<z.input<typeof blockSchema>> = {}) => ({ id: key, key, ...patch });

export const DEFAULT_STICKER_CONFIG: StickerConfig = stickerConfigSchema.parse({
  widthMm: 100,
  heightMm: 150,
  blocks: [
    block('brand', { size: 14, bold: true, half: true }),
    block('order', { size: 9, half: true, align: 'right' }),
    block('to', { size: 12, title: 'Deliver to' }),
    block('payment', { size: 16, bold: true, align: 'center', frame: 'solid' }),
    block('courier', { size: 9, half: true }),
    block('parcel', { size: 9, half: true, align: 'right' }),
    block('barcode', { size: 16, align: 'center' }),
    block('items', { size: 8, title: 'Contents' }),
    block('from', { size: 8, title: 'If undelivered, return to' }),
    block('text', { size: 8, align: 'center', frame: 'none', text: 'Handle with care' }),
  ],
});
