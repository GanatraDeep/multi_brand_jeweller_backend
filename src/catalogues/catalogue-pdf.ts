import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import PDFDocument from 'pdfkit';
import { uploadDir } from '../media/media.service';
import type { CatalogueOptions } from './catalogue-settings';

export interface CatalogueItem {
  sku: string;
  name: string;
  variant: string;
  category: string;
  imageUrl: string | null;
  /** Small JPEG below the upload folder; null while building or when the photo can't be read. */
  thumb: string | null;
  quantity: number;
  price: number | null;
}

export interface CataloguePdf {
  title: string;
  brand: string;
  color: string;
  /** PNG or JPEG. */
  logo: Buffer | null;
  contact: string;
  customerName: string | null;
  date: Date;
  options: CatalogueOptions;
  items: CatalogueItem[];
  part: number;
  parts: number;
  /** Pieces and amount of the whole catalogue, for the cover. */
  totals: { items: number; pieces: number; amount: number };
}

const fontFile = createRequire(join(process.cwd(), 'package.json')).resolve;
const FONTS = {
  latin: ['@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf', '@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf'],
  gujarati: [
    '@expo-google-fonts/noto-sans-gujarati/400Regular/NotoSansGujarati_400Regular.ttf',
    '@expo-google-fonts/noto-sans-gujarati/600SemiBold/NotoSansGujarati_600SemiBold.ttf',
  ],
  hindi: [
    '@expo-google-fonts/noto-sans-devanagari/400Regular/NotoSansDevanagari_400Regular.ttf',
    '@expo-google-fonts/noto-sans-devanagari/600SemiBold/NotoSansDevanagari_600SemiBold.ttf',
  ],
} as const;

/** The font that can draw a text: product names may be written in Gujarati or Hindi. */
const fontFor = (text: string, bold: boolean) => {
  const script = /[\u0A80-\u0AFF]/.test(text) ? 'gujarati' : /[\u0900-\u097F]/.test(text) ? 'hindi' : 'latin';
  return fontFile(FONTS[script][bold ? 1 : 0]);
};

const COLUMNS = { 6: [2, 3], 9: [3, 3], 12: [3, 4], 20: [4, 5] } as const;
const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 32;
const HEAD = 26;
const FOOT = 24;
const GAP = 10;
const INK = '#1c1814';
const SOFT = '#6f655b';

const inr = (n: number) =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const breathe = () => new Promise<void>((r) => setImmediate(r));

/** Writes one PDF: a cover, then the photos in a grid. Returns its number of pages. */
export async function writeCataloguePdf(file: string, c: CataloguePdf): Promise<number> {
  const doc = new PDFDocument({
    size: 'A4',
    margin: 0,
    autoFirstPage: false,
    info: { Title: `${c.brand} - ${c.title}`, Author: c.brand },
  });
  const out = createWriteStream(file);
  const written = finished(out);
  // Handled below by awaiting; this keeps an early disk error from being reported as unhandled.
  written.catch(() => undefined);
  doc.pipe(out);

  const text = (
    value: string,
    x: number,
    y: number,
    size: number,
    o: PDFKit.Mixins.TextOptions & { bold?: boolean; color?: string } = {},
  ) => {
    const { bold = false, color = INK, ...rest } = o;
    doc
      .font(fontFor(value, bold))
      .fontSize(size)
      .fillColor(color)
      .text(value, x, y, { lineBreak: true, ...rest });
  };

  cover(doc, c, text);

  const [cols, rows] = COLUMNS[c.options.perPage];
  const width = (PAGE.width - 2 * MARGIN - (cols - 1) * GAP) / cols;
  const top = MARGIN + 6;
  const bottom = PAGE.height - MARGIN - FOOT;
  // Every page has room for one category heading above its rows.
  const height = (bottom - top - HEAD - (rows - 1) * GAP) / rows;
  let pages = 1;
  let y = bottom;
  let col = 0;
  let category: string | null = null;

  const newPage = () => {
    doc.addPage();
    pages++;
    y = top;
    col = 0;
    const part = c.parts > 1 ? ` · Part ${c.part} of ${c.parts}` : '';
    text(`${c.brand} · ${c.title}${part}`, MARGIN, PAGE.height - MARGIN - 8, 7.5, { width: 400, height: 10, ellipsis: true, color: SOFT });
    text(String(pages), PAGE.width - MARGIN - 60, PAGE.height - MARGIN - 8, 7.5, { width: 60, align: 'right', color: SOFT });
  };
  const heading = (label: string) => {
    text(label, MARGIN, y + 2, 12, { bold: true, color: c.color, width: PAGE.width - 2 * MARGIN, height: 16, ellipsis: true });
    doc
      .moveTo(MARGIN, y + HEAD - 6)
      .lineTo(PAGE.width - MARGIN, y + HEAD - 6)
      .lineWidth(0.6)
      .strokeColor(c.color)
      .stroke();
    y += HEAD;
  };

  for (const item of c.items) {
    const changed = c.options.groupByCategory && item.category !== category;
    if (changed && col > 0) {
      y += height + GAP;
      col = 0;
    }
    if (col === 0 && y + (changed ? HEAD : 0) + height > bottom + 0.5) {
      newPage();
      await breathe();
      if (c.options.groupByCategory) heading(changed ? item.category : `${item.category} (continued)`);
    } else if (changed) heading(item.category);
    category = item.category;

    await card(doc, c, item, MARGIN + col * (width + GAP), y, width, height, text);
    if (++col === cols) {
      col = 0;
      y += height + GAP;
    }
  }
  doc.end();
  await written;
  return pages;
}

type Text = (value: string, x: number, y: number, size: number, o?: PDFKit.Mixins.TextOptions & { bold?: boolean; color?: string }) => void;

function cover(doc: PDFKit.PDFDocument, c: CataloguePdf, text: Text) {
  doc.addPage();
  doc.rect(0, 0, PAGE.width, PAGE.height).fill('#faf8f4');
  doc.rect(0, 0, PAGE.width, 10).fill(c.color);
  const center = { width: PAGE.width - 2 * MARGIN, align: 'center' as const };
  if (c.logo) doc.image(c.logo, PAGE.width / 2 - 90, 190, { fit: [180, 110], align: 'center', valign: 'center' });
  text(c.brand, MARGIN, 325, 30, { ...center, bold: true, color: c.color });
  text(c.title, MARGIN, doc.y + 10, 16, center);
  if (c.customerName) text(`For ${c.customerName}`, MARGIN, doc.y + 24, 13, { ...center, color: SOFT });
  text(
    c.date.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }),
    MARGIN,
    doc.y + 6,
    11,
    { ...center, color: SOFT },
  );
  const n = (v: number) => v.toLocaleString('en-IN');
  const facts = [`${n(c.totals.items)} designs`];
  if (c.options.showQuantity) facts.push(`${n(c.totals.pieces)} pieces`);
  if (c.options.showTotal && c.options.showPrices) facts.push(inr(c.totals.amount));
  text(facts.join('   ·   '), MARGIN, doc.y + 28, 13, { ...center, bold: true });
  if (c.parts > 1)
    text(`Part ${c.part} of ${c.parts} · ${n(c.items.length)} designs in this file`, MARGIN, doc.y + 8, 11, { ...center, color: SOFT });
  if (c.contact) text(c.contact, MARGIN, PAGE.height - 90, 10, { ...center, color: SOFT });
}

async function card(doc: PDFKit.PDFDocument, c: CataloguePdf, item: CatalogueItem, x: number, y: number, w: number, h: number, text: Text) {
  const small = c.options.perPage === 20;
  const line = small ? 8 : 9;
  const withFacts = c.options.showQuantity || (c.options.showPrices && item.price !== null);
  const textHeight = (line + 4) * (withFacts ? 3 : 2) + 8;
  const photo = h - textHeight;
  doc.roundedRect(x, y, w, h, 6).lineWidth(0.6).fillAndStroke('#ffffff', '#e4ddd4');
  const jpeg = item.thumb ? await readFile(join(uploadDir(), item.thumb)).catch(() => null) : null;
  if (jpeg) doc.image(jpeg, x + 5, y + 5, { fit: [w - 10, photo - 8], align: 'center', valign: 'center' });
  else text('No photo', x, y + photo / 2 - 5, line, { width: w, align: 'center', color: '#c4bbb1' });

  const one = { width: w - 14, height: line + 3, ellipsis: true };
  let ty = y + photo + 2;
  text(item.sku, x + 7, ty, line, { ...one, bold: true });
  ty += line + 4;
  text([item.name, item.variant].filter(Boolean).join(' · '), x + 7, ty, line - 1, { ...one, color: SOFT });
  ty += line + 4;
  if (c.options.showPrices && item.price !== null)
    text(inr(item.price), x + 7, ty, line, { ...one, width: (w - 14) * 0.6, bold: true, color: c.color });
  if (c.options.showQuantity)
    text(`${item.quantity} pcs`, x + 7 + (w - 14) * 0.6, ty, line, { ...one, width: (w - 14) * 0.4, align: 'right' });
}
