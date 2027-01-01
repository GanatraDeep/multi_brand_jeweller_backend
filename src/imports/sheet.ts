import { BadRequestException } from '@nestjs/common';
import { readSheet } from 'read-excel-file/node';

export type CellValue = string | number | boolean | Date | null;

export interface SheetRow {
  /** 1-based row number as the person sees it in Excel (the header is row 1). */
  row: number;
  cells: Record<string, CellValue>;
}

/** Most rows in a category or purchase sheet. Product sheets have no row limit: they run in batches of this size. */
export const MAX_IMPORT_ROWS = 2000;
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_PRODUCT_IMPORT_BYTES = 50 * 1024 * 1024;

/** Splits a long list into parts of at most `size`. */
export function batches<T>(all: T[], size = MAX_IMPORT_ROWS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < all.length; i += size) out.push(all.slice(i, i + size));
  return out;
}

/** Maps a long list a batch at a time, letting other requests run in between. */
export async function mapInBatches<T, R>(all: T[], fn: (item: T) => R): Promise<R[]> {
  const out: R[] = [];
  for (const batch of batches(all)) {
    for (const item of batch) out.push(fn(item));
    await new Promise((r) => setImmediate(r));
  }
  return out;
}

/** Header key used for matching: lower case, letters and digits only ("Cost price *" → "costprice"). */
export const headerKey = (h: string) => h.toLowerCase().replace(/[^a-z0-9%]/g, '');

/** Reads the first sheet of an .xlsx file, or a .csv file, into rows keyed by normalised header. Blank rows are skipped. */
export async function readTable(
  buffer: Buffer,
  filename = '',
  maxRows = MAX_IMPORT_ROWS,
): Promise<{ headers: string[]; rows: SheetRow[] }> {
  let data: CellValue[][];
  const isZip = buffer.subarray(0, 2).toString('latin1') === 'PK';
  if (isZip) {
    try {
      data = (await readSheet(buffer)) as CellValue[][];
    } catch {
      throw new BadRequestException('Could not read this Excel file. Save it as .xlsx or .csv and try again.');
    }
  } else if (/\.xls$/i.test(filename)) {
    throw new BadRequestException('Old .xls files are not supported. Save the sheet as .xlsx or .csv.');
  } else {
    data = parseCsv(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  }
  const [head, ...body] = data;
  if (!head?.some((c) => c !== null && String(c).trim())) throw new BadRequestException('The first row must hold the column names.');
  const headers = head.map((h) => (h === null ? '' : String(h).trim()));
  const keys = headers.map(headerKey);
  const rows: SheetRow[] = [];
  body.forEach((r, i) => {
    if (!r.some((c) => c !== null && String(c).trim() !== '')) return;
    const cells: Record<string, CellValue> = {};
    keys.forEach((k, j) => {
      if (k) cells[k] = typeof r[j] === 'string' ? (r[j] as string).trim() || null : (r[j] ?? null);
    });
    rows.push({ row: i + 2, cells });
  });
  if (rows.length > maxRows) throw new BadRequestException(`At most ${maxRows} rows per file. Split the sheet and import it in parts.`);
  return { headers, rows };
}

/** RFC 4180 CSV: quoted fields, doubled quotes, commas or semicolons, CRLF or LF. */
export function parseCsv(text: string): CellValue[][] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: CellValue[][] = [];
  let row: CellValue[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.map((r) => r.map((v) => (v === '' ? null : v)));
}

/** Cell helpers that collect a readable error instead of throwing. */
export function text(v: CellValue | undefined): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v).trim();
  return s || undefined;
}

export function num(v: CellValue | undefined, label: string, errors: string[], opts: { min?: number; max?: number; int?: boolean } = {}) {
  const s = text(v);
  if (s === undefined) return undefined;
  const n = typeof v === 'number' ? v : Number(s.replace(/[₹,\s]/g, ''));
  if (!Number.isFinite(n)) {
    errors.push(`${label} "${s}" is not a number`);
    return undefined;
  }
  if (opts.int && !Number.isInteger(n)) errors.push(`${label} must be a whole number`);
  else if (opts.min !== undefined && n < opts.min) errors.push(`${label} must be at least ${opts.min}`);
  else if (opts.max !== undefined && n > opts.max) errors.push(`${label} must be at most ${opts.max}`);
  else return Math.round(n * 100) / 100;
  return undefined;
}

/** Splits a list cell on commas, semicolons, pipes or new lines. */
export const list = (v: CellValue | undefined) =>
  (text(v) ?? '')
    .split(/[,;|\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Yes/No cell: yes, y, true, 1 or no, n, false, 0. Empty gives the fallback. */
export function yesNo(v: CellValue | undefined, label: string, errors: string[], fallback: boolean) {
  if (typeof v === 'boolean') return v;
  const s = text(v)?.toLowerCase();
  if (s === undefined) return fallback;
  if (['yes', 'y', 'true', '1'].includes(s)) return true;
  if (['no', 'n', 'false', '0'].includes(s)) return false;
  errors.push(`${label} must be Yes or No`);
  return fallback;
}
