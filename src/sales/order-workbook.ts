import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import type { Row, Sheet } from 'write-excel-file/node';
import { thumbFor } from '../catalogues/thumbs';
import { uploadDir } from '../media/media.service';
import type { PrismaService } from '../prisma/prisma.service';
import { addressText } from './address';

const head = (cells: string[]): Row => cells.map((value) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#F3EBDD' }));
const CHANNEL: Record<string, string> = { ERP: 'Staff order', WEBSITE: 'Website', DESKTOP_APP: 'App', PHONE: 'Phone' };
const label = (value: string) => ({ value, fontWeight: 'bold' as const, color: '#6B6259', alignVertical: 'top' as const });
const MONEY = new Set(['Subtotal', 'Discount', 'Delivery', 'Total', 'Paid', 'Due']);
const METHOD: Record<string, string> = {
  CASH: 'Cash',
  UPI: 'UPI',
  BANK_TRANSFER: 'Bank transfer',
  CARD: 'Card',
  CREDIT: 'Credit',
  OTHER: 'Other',
};
const words = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replaceAll('_', ' ');
/** Shown size of a photo in the sheet, in pixels. */
const PHOTO = 72;
const ROW_HEIGHT = 58; // points, a little more than the photo

/** A small square JPEG of the item's first photo, or null when there is none or it can't be read. */
async function photo(url: string | undefined) {
  if (!url) return null;
  const thumb = await thumbFor(url);
  if (!thumb) return null;
  try {
    const file = await readFile(join(uploadDir(), thumb.path));
    return await sharp(file)
      .resize({ width: PHOTO * 2, height: PHOTO * 2, fit: 'contain', background: '#ffffff' })
      .jpeg({ quality: 75 })
      .toBuffer();
  } catch {
    return null;
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/**
 * The order as two sheets (PRD §22): who ordered and what it costs, then every item with its photo.
 * Sent with invoices and downloadable from the order.
 */
export async function orderSheets(prisma: PrismaService, saleId: string): Promise<Sheet<Buffer>[]> {
  const sale = await prisma.sale.findUniqueOrThrow({
    where: { id: saleId },
    include: {
      customer: true,
      company: { select: { name: true } },
      storefront: { select: { name: true } },
      invoice: { select: { number: true } },
      items: {
        include: {
          variant: {
            select: {
              attributes: true,
              product: {
                select: {
                  category: { select: { name: true } },
                  images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  const n = (v: unknown) => Number(v ?? 0);
  const due = Math.max(0, Math.round((n(sale.total) - n(sale.amountPaid)) * 100) / 100);
  const c = sale.customer;
  const shipTo = addressText(sale.shippingAddress);
  const info: [string, string | number | Date | null][] = [
    ['Order', sale.number],
    ['Date', sale.saleDate],
    ['Brand', sale.storefront?.name ?? sale.company.name],
    ['Channel', CHANNEL[sale.source] ?? sale.source],
    ['Status', words(sale.status)],
    ['Invoice', sale.invoice?.number ?? null],
    ['Customer', c?.name ?? 'Walk-in customer'],
    ['Phone', c?.phone ?? null],
    ['Email', c?.email ?? null],
    ['GSTIN', c?.gstin ?? null],
    ['Billing address', c?.address ?? null],
    ['Delivery address', shipTo],
    ['Items', sale.items.length],
    ['Pieces', sale.items.reduce((t, i) => t + i.quantity, 0)],
    ['Subtotal', n(sale.subtotal)],
    ['Discount', n(sale.discountTotal)],
    ['Delivery', n(sale.shippingTotal)],
    ['Total', n(sale.total)],
    ['Paid', n(sale.amountPaid)],
    ['Due', due],
    [
      'Payment',
      [
        words(sale.paymentStatus),
        sale.isCod ? 'Cash on delivery' : sale.paymentMethod && (METHOD[sale.paymentMethod] ?? sale.paymentMethod),
      ]
        .filter(Boolean)
        .join(' · '),
    ],
    ['Notes', sale.notes ?? null],
  ];

  const photos = await mapLimit(sale.items, 6, (i) => photo(i.variant.product.images[0]?.url));
  const lines: Row[] = sale.items.map((i, k) => {
    const attrs = Object.values((i.variant.attributes ?? {}) as Record<string, string>).join(' / ');
    return [
      { value: k + 1, height: ROW_HEIGHT, alignVertical: 'center' as const },
      null,
      { value: i.sku, alignVertical: 'center' as const },
      { value: i.productName, alignVertical: 'center' as const, wrap: true },
      { value: attrs, alignVertical: 'center' as const },
      { value: i.variant.product.category?.name ?? '', alignVertical: 'center' as const },
      { value: i.quantity, alignVertical: 'center' as const },
      { value: n(i.unitPrice), alignVertical: 'center' as const, format: '#,##0.00' },
      { value: n(i.discount), alignVertical: 'center' as const, format: '#,##0.00' },
      { value: n(i.lineTotal), alignVertical: 'center' as const, format: '#,##0.00' },
    ];
  });
  const totalRow: Row = [
    { value: 'Total', fontWeight: 'bold' },
    null,
    null,
    null,
    null,
    null,
    { value: sale.items.reduce((t, i) => t + i.quantity, 0), fontWeight: 'bold' },
    null,
    { value: sale.items.reduce((t, i) => t + n(i.discount), 0), fontWeight: 'bold', format: '#,##0.00' },
    { value: sale.items.reduce((t, i) => t + n(i.lineTotal), 0), fontWeight: 'bold', format: '#,##0.00' },
  ];

  return [
    {
      sheet: 'Order',
      data: [
        head(['Order details', '']),
        ...info.map(
          ([k, v]) =>
            [label(k), { value: v, wrap: true, align: 'left', alignVertical: 'top', ...(MONEY.has(k) && { format: '#,##0.00' }) }] as Row,
        ),
      ],
      columns: [{ width: 20 }, { width: 60 }],
      dateFormat: 'dd/mm/yyyy',
    },
    {
      sheet: 'Items',
      data: [head(['#', 'Photo', 'SKU', 'Item', 'Variant', 'Category', 'Qty', 'Rate', 'Discount', 'Amount']), ...lines, totalRow],
      columns: [
        { width: 5 },
        { width: 12 },
        { width: 14 },
        { width: 34 },
        { width: 14 },
        { width: 14 },
        { width: 7 },
        { width: 12 },
        { width: 12 },
        { width: 14 },
      ],
      stickyRowsCount: 1,
      images: photos.flatMap((content, k) =>
        content
          ? [
              {
                content,
                contentType: 'image/jpeg',
                width: PHOTO,
                height: PHOTO,
                dpi: 96,
                anchor: { row: k + 2, column: 2 },
                offsetX: 6,
                offsetY: 3,
                title: sale.items[k].sku,
              },
            ]
          : [],
      ),
    },
  ];
}
