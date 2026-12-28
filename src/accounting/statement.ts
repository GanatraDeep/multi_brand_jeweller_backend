import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { readSheet } from 'read-excel-file/node';
import { type CellValue, headerKey, parseCsv, text } from '../imports/sheet';
import { round2 } from '../common/money';

export interface StatementLine {
  date: string;
  description: string;
  reference: string | null;
  /** Positive is money in. */
  amount: number;
  balance: number | null;
  fingerprint: string;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Column names banks use, matched on letters and digits only. */
const COLUMNS = {
  date: ['date', 'txndate', 'transactiondate', 'trandate', 'valuedate', 'postdate', 'postingdate', 'bookingdate'],
  description: [
    'description',
    'narration',
    'particulars',
    'transactionremarks',
    'remarks',
    'details',
    'transactiondetails',
    'transactionparticulars',
  ],
  reference: [
    'refno',
    'chqrefno',
    'refnochequeno',
    'chequeno',
    'chqno',
    'referenceno',
    'reference',
    'chequerefno',
    'utr',
    'utrno',
    'transactionid',
    'tranid',
    'chqrefnumber',
    'chequenumber',
  ],
  debit: [
    'debit',
    'withdrawal',
    'withdrawals',
    'withdrawalamt',
    'withdrawalamount',
    'debitamount',
    'debitamt',
    'dr',
    'paidout',
    'withdrawaldr',
  ],
  credit: ['credit', 'deposit', 'deposits', 'depositamt', 'depositamount', 'creditamount', 'creditamt', 'cr', 'paidin', 'depositcr'],
  amount: ['amount', 'transactionamount', 'txnamount', 'amt'],
  kind: ['drcr', 'crdr', 'type', 'debitcredit', 'transactiontype'],
  balance: ['balance', 'closingbalance', 'runningbalance', 'availablebalance', 'balanceamt', 'balanceamount'],
} as const;
type Column = keyof typeof COLUMNS;

/** "₹1,200.50", "(500)", "1,200.00 Cr" → number; empty or text → null. */
export function parseAmount(v: CellValue | undefined): number | null {
  if (typeof v === 'number') return round2(v);
  const s = text(v);
  if (!s) return null;
  const m = /^\(?\s*(?:₹|rs\.?|inr)?\s*([+-]?)\s*([\d,]*\.?\d+)\s*\)?\s*(cr|dr)?\.?$/i.exec(s);
  if (!m) return null;
  const value = Number(m[2].replace(/,/g, ''));
  const negative = m[1] === '-' || s.startsWith('(') || m[3]?.toLowerCase() === 'dr';
  return round2(negative ? -value : value);
}

/** Indian statements put the day first: 05/12/2026, 05-12-26, 5 Dec 2026, 05-Dec-26, or an Excel date. */
export function parseDay(v: CellValue | undefined): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = text(v);
  if (!s) return null;
  let y: number;
  let m: number;
  let d: number;
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  const local = /^(\d{1,2})[-/. ]([A-Za-z]{3,9}|\d{1,2})[-/., ]+(\d{4}|\d{2})\b/.exec(s);
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (local) {
    d = Number(local[1]);
    m = /\d/.test(local[2]) ? Number(local[2]) : MONTHS.indexOf(local[2].slice(0, 3).toLowerCase()) + 1;
    y = Number(local[3]);
    if (y < 100) y += 2000;
  } else return null;
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? at.toISOString().slice(0, 10) : null;
}

const NAMES = new Map<string, Column>();
for (const [column, names] of Object.entries(COLUMNS)) for (const name of names) NAMES.set(name, column as Column);
/** "Withdrawal Amt (INR)" and "Debit (₹)" name the same columns without the currency. */
const columnOf = (cell: CellValue): Column | undefined => {
  if (typeof cell !== 'string') return undefined;
  const key = headerKey(cell);
  return NAMES.get(key) ?? NAMES.get(key.replace(/(inr|rs|inrs)$/, ''));
};

/** Reads a bank's Excel or CSV statement. The heading row may come after the bank's address and account details. */
export async function readStatement(buffer: Buffer, filename: string): Promise<{ lines: StatementLine[]; skipped: number }> {
  let rows: CellValue[][];
  if (buffer.subarray(0, 2).toString('latin1') === 'PK') {
    try {
      rows = (await readSheet(buffer)) as CellValue[][];
    } catch {
      throw new BadRequestException('Could not read this Excel file. Save it as .xlsx or .csv and try again.');
    }
  } else if (/\.(xls|pdf)$/i.test(filename) || buffer.subarray(0, 4).toString('latin1') === '%PDF')
    throw new BadRequestException(
      'Download the statement from the bank as .xlsx or .csv. Old .xls files can be opened in Excel and saved as .xlsx.',
    );
  else rows = parseCsv(buffer.toString('utf8').replace(/^\uFEFF/, ''));

  const at = rows.slice(0, 60).findIndex((r) => {
    const found = new Set(r.map(columnOf));
    return found.has('date') && (found.has('amount') || (found.has('debit') && found.has('credit')));
  });
  if (at < 0)
    throw new BadRequestException(
      'No heading row was found. The file needs columns for date, description and debit and credit (or amount).',
    );
  const index: Partial<Record<Column, number>> = {};
  rows[at].forEach((c, i) => {
    const column = columnOf(c);
    if (column && index[column] === undefined) index[column] = i;
  });
  const get = (r: CellValue[], c: Column) => (index[c] === undefined ? undefined : r[index[c]!]);

  const lines: StatementLine[] = [];
  const seen = new Map<string, number>();
  let skipped = 0;
  for (const r of rows.slice(at + 1)) {
    const date = parseDay(get(r, 'date'));
    let amount: number | null;
    if (index.debit !== undefined && index.credit !== undefined)
      amount = round2(Math.abs(parseAmount(get(r, 'credit')) ?? 0) - Math.abs(parseAmount(get(r, 'debit')) ?? 0));
    else {
      amount = parseAmount(get(r, 'amount'));
      if (amount !== null && /^(d|w)/i.test(text(get(r, 'kind')) ?? '')) amount = -Math.abs(amount);
    }
    if (!date || !amount) {
      if (date || amount) skipped++;
      continue;
    }
    const description = text(get(r, 'description')) ?? '';
    const reference = text(get(r, 'reference'))?.slice(0, 100) ?? null;
    const balance = parseAmount(get(r, 'balance'));
    // Two equal payments on one day are both real; the count tells them apart, the same way in every upload.
    const base = [date, amount, description.replace(/\s+/g, ' ').toLowerCase(), reference ?? '', balance ?? ''].join('|');
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    lines.push({
      date,
      description: description.slice(0, 500),
      reference: reference && !/^[0-]+$/.test(reference) ? reference : null,
      amount,
      balance,
      fingerprint: createHash('sha256').update(`${base}|${count}`).digest('hex').slice(0, 32),
    });
  }
  if (!lines.length) throw new BadRequestException('No transactions were found in this file');
  if (lines.length > 20_000) throw new BadRequestException('At most 20,000 transactions per file. Upload a shorter period.');
  // Some banks list the newest first.
  if (lines[0].date > lines[lines.length - 1].date) lines.reverse();
  return { lines, skipped };
}
