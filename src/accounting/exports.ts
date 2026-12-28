import type { Response } from 'express';
import writeXlsxFile, { type Row } from 'write-excel-file/node';
import type { GstReports } from './gst-report.service';
import type { BooksReports, ReportRow, ReportSection } from './reports.service';

type Sheet = { sheet: string; data: Row[] };
type Result<K extends keyof BooksReports> = BooksReports[K] extends (...a: never[]) => Promise<infer R> ? R : never;

const head = (cells: string[]): Row => cells.map((value) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#F3EBDD' }));
const money = (value: number) => ({ value, type: Number, format: '#,##0.00' }) as const;
const strong = (label: string, values: number[]): Row => [
  { value: label, fontWeight: 'bold' as const },
  ...values.map((v) => ({ ...money(v), fontWeight: 'bold' as const })),
];

export async function sendWorkbook(res: Response, filename: string, sheets: Sheet[]) {
  const buf = await writeXlsxFile(
    sheets.map((s) => ({
      ...s,
      stickyRowsCount: 1,
      columns: Array.from({ length: Math.max(...s.data.map((r) => r?.length ?? 0), 1) }, (_, i) => ({ width: i ? 18 : 34 })),
    })),
  ).toBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buf);
}

/** Section rows with one column per brand when several are shown. */
function statement(books: { id: string; name: string }[], withPrevious: boolean) {
  const values = (r: Pick<ReportRow, 'amount' | 'previous' | 'byBook'>) => [
    r.amount,
    ...(withPrevious ? [r.previous] : []),
    ...(books.length > 1 ? books.map((b) => r.byBook[b.id] ?? 0) : []),
  ];
  return {
    values,
    header: (title: string) =>
      head([title, 'Total', ...(withPrevious ? ['Period before'] : []), ...(books.length > 1 ? books.map((b) => b.name) : [])]),
    section: (s: ReportSection): Row[] => [
      [{ value: s.label, fontWeight: 'bold' as const }],
      ...s.rows.map((r): Row => [{ value: `   ${r.name}` }, ...values(r).map(money)]),
      strong(`Total ${s.label.toLowerCase()}`, values(s)),
    ],
  };
}

export function profitSheets(r: Result<'profitAndLoss'>): Sheet[] {
  const t = statement(r.books, true);
  return [
    {
      sheet: 'Profit and loss',
      data: [
        t.header(`${r.from} to ${r.to}`),
        ...r.income.flatMap(t.section),
        ...r.cost.flatMap(t.section),
        strong('Gross profit', t.values(r.gross)),
        ...r.other.flatMap(t.section),
        ...r.expenses.flatMap(t.section),
        strong('Net profit', t.values(r.net)),
      ],
    },
  ];
}

export function balanceSheets(r: Result<'balanceSheet'>): Sheet[] {
  const t = statement(r.books, false);
  return [
    {
      sheet: 'Balance sheet',
      data: [
        t.header(`As on ${r.date}`),
        ...r.assets.flatMap(t.section),
        strong('Total assets', t.values(r.totalAssets)),
        ...r.liabilities.flatMap(t.section),
        ...t.section(r.equity),
        strong("Total liabilities and owner's money", t.values(r.totalLiabilities)),
      ],
    },
  ];
}

export function trialSheets(r: Result<'trialBalance'>): Sheet[] {
  return [
    {
      sheet: 'Trial balance',
      data: [
        head(['Account', 'Group', 'Opening', 'Debit', 'Credit', 'Closing debit', 'Closing credit']),
        ...r.items.map(
          (i): Row => [
            { value: i.name },
            { value: i.groupLabel },
            ...[i.opening, i.debit, i.credit, Math.max(0, i.closing), Math.max(0, -i.closing)].map(money),
          ],
        ),
        [
          { value: 'Total', fontWeight: 'bold' as const },
          null,
          null,
          ...[r.totals.debit, r.totals.credit, r.totals.closingDebit, r.totals.closingCredit].map(money),
        ],
      ],
    },
  ];
}

export function ledgerSheets(r: Result<'ledger'>): Sheet[] {
  return [
    {
      sheet: 'Ledger',
      data: [
        head(['Details', 'Date', 'Books', 'Account', 'Name', 'Reference', 'Debit', 'Credit', 'Balance']),
        [{ value: `Opening balance of ${r.title}` }, { value: r.from }, null, null, null, null, null, null, money(r.opening)],
        ...r.items.map(
          (i): Row => [
            { value: i.narration },
            { value: i.date },
            { value: i.book },
            { value: i.account },
            { value: i.party ?? '' },
            { value: i.reference ?? '' },
            money(i.debit),
            money(i.credit),
            money(i.balance),
          ],
        ),
        [{ value: 'Closing balance' }, { value: r.to }, null, null, null, null, money(r.debit), money(r.credit), money(r.closing)],
      ],
    },
  ];
}

export function dayBookSheets(r: Result<'dayBook'>): Sheet[] {
  return [
    {
      sheet: 'Day book',
      data: [
        head(['Details', 'Date', 'Books', 'Account', 'Name', 'Reference', 'Debit', 'Credit']),
        ...r.items.flatMap((e) =>
          e.lines.map(
            (l): Row => [
              { value: e.narration },
              { value: e.date },
              { value: e.book },
              { value: l.account },
              { value: l.party ?? '' },
              { value: e.reference ?? '' },
              money(l.debit),
              money(l.credit),
            ],
          ),
        ),
      ],
    },
  ];
}

/** One sheet per section of the return, named as on the GST portal. */
export function gstSheets(r: Awaited<ReturnType<GstReports['report']>>): Sheet[] {
  const amounts = (x: { taxable: number; igst: number; cgst: number; sgst: number }) => [x.taxable, x.igst, x.cgst, x.sgst].map(money);
  const taxHead = ['Taxable value', 'IGST', 'CGST', 'SGST'];
  const t = (value: string | null) => ({ value: value ?? '' });
  const invoices = (rows: typeof r.b2b): Row[] => [
    head(['Customer', 'GSTIN', 'Invoice', 'Date', 'Invoice value', 'Place of supply', 'Rate %', ...taxHead]),
    ...rows.map((s): Row => [t(s.customer), t(s.gstin), t(s.number), t(s.date), money(s.total), t(s.place), money(s.rate), ...amounts(s)]),
  ];
  const notes = (rows: typeof r.cdnr): Row[] => [
    head(['Customer', 'GSTIN', 'Note', 'Date', 'Invoice', 'Invoice date', 'Note value', 'Place of supply', 'Rate %', ...taxHead]),
    ...rows.map(
      (s): Row => [
        t(s.customer),
        t(s.gstin),
        t(s.number),
        t(s.date),
        t(s.invoice),
        t(s.invoiceDate),
        money(s.total),
        t(s.place),
        money(s.rate),
        ...amounts(s),
      ],
    ),
  ];
  const s = r.standing;
  const heads = (x: { igst: number; cgst: number; sgst: number }) => [x.igst, x.cgst, x.sgst].map(money);
  return [
    {
      sheet: 'GSTR-3B',
      data: [
        head([`${r.company.name} ${r.company.gstin ?? ''}: ${r.from} to ${r.to}`, ...taxHead]),
        [t('3.1 Sales, less credit notes'), ...amounts(r.outward)],
        [t('4 Credit on purchases and expenses'), ...amounts(r.credit)],
        head(['At the end of the period, with what was brought forward', '', 'IGST', 'CGST', 'SGST']),
        [t('Tax collected'), null, ...heads(s.liability)],
        [t('Credit available'), null, ...heads(s.credit)],
        [t('Credit used'), null, ...heads(s.used)],
        [t('To pay in cash'), null, ...heads(s.cash)],
        [t('Credit carried forward'), null, ...heads(s.carried)],
      ],
    },
    { sheet: 'B2B', data: invoices(r.b2b) },
    { sheet: 'B2C large', data: invoices(r.b2cl) },
    {
      sheet: 'B2C small',
      data: [head(['Place of supply', 'Rate %', ...taxHead]), ...r.b2cs.map((x): Row => [t(x.place), money(x.rate), ...amounts(x)])],
    },
    { sheet: 'Credit notes registered', data: notes(r.cdnr) },
    { sheet: 'Credit notes unregistered', data: notes(r.cdnur) },
    {
      sheet: 'HSN',
      data: [
        head(['HSN', 'Sold to', 'Pieces', 'Total value', 'Rate %', ...taxHead]),
        ...r.hsn.map((x): Row => [t(x.hsn), t(x.side), { value: x.pieces }, money(x.total), money(x.rate), ...amounts(x)]),
      ],
    },
    {
      sheet: 'Documents',
      data: [
        head(['Document', 'From', 'To', 'Count']),
        ...r.documents.map((d): Row => [t(d.label), t(d.from), t(d.to), { value: d.count }]),
      ],
    },
    {
      sheet: 'Purchases and expenses',
      data: [
        head(['Supplier', 'GSTIN', 'Kind', 'Entry', 'Bill no.', 'Date', 'Bill value', ...taxHead]),
        ...r.inward.map(
          (i): Row => [t(i.supplier), t(i.gstin), t(i.kind), t(i.number), t(i.billNumber), t(i.date), money(i.total), ...amounts(i)],
        ),
      ],
    },
  ];
}
