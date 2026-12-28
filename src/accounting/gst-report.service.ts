import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { AuthUser } from '../common/decorators';
import { round2 } from '../common/money';
import type { Prisma } from '../generated/prisma/client';
import { addDays, istDay } from '../payroll/dates';
import { PrismaService } from '../prisma/prisma.service';
import { BooksAccess } from './access';
import { type Heads, placeOfSupply, setOff } from './gst';
import { lockBooks } from './posting';
import { BooksSync } from './sync.service';
import { daySchema, VouchersService } from './vouchers.service';

export const gstCloseSchema = z.object({ book: z.string(), from: daySchema, to: daySchema });

/** Sales to people without a GST number in another state are listed one by one above this value (from August 2024). */
const LARGE_B2C = 100_000;
const LARGE_B2C_BEFORE = { until: '2024-07-31', value: 250_000 };
const day = (d: Date) => d.toISOString().slice(0, 10);
const at = (d: string) => new Date(`${d}T00:00:00+05:30`);

interface Party {
  name: string;
  gstin?: string | null;
}
interface Amounts extends Heads {
  taxable: number;
  total: number;
}
const zero = (): Amounts => ({ taxable: 0, total: 0, cgst: 0, sgst: 0, igst: 0 });
function plus(to: Amounts, x: Amounts, sign = 1) {
  for (const k of ['taxable', 'total', 'cgst', 'sgst', 'igst'] as const) to[k] = round2(to[k] + sign * x[k]);
  return to;
}

/**
 * Figures for GSTR-1 and GSTR-3B of one brand, in the sections of the GST portal. It prepares the numbers; filing is
 * done on the portal or by the accountant.
 */
@Injectable()
export class GstReports {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BooksAccess,
    private readonly sync: BooksSync,
    private readonly vouchers: VouchersService,
  ) {}

  async report(user: AuthUser, bookKey: string | undefined, from: string, to: string) {
    const books = await this.access.read(user, bookKey);
    const book = books[0];
    if (books.length > 1 || !book.companyId) throw new BadRequestException('Choose one brand: GST is filed per GST number');
    await this.sync.run();
    const companyId = book.companyId;
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId } });
    const range = { gte: at(from), lt: at(addDays(to, 1)) };
    const dates = { gte: new Date(from), lte: new Date(to) };

    const invoices = await this.prisma.invoice.findMany({
      where: { companyId, invoiceDate: range },
      orderBy: [{ invoiceDate: 'asc' }, { number: 'asc' }],
      include: { sale: { select: { items: { select: { quantity: true } } } } },
    });
    const notes = await this.prisma.accountingNote.findMany({
      where: { bookId: book.id, kind: 'CREDIT', date: dates },
      orderBy: [{ date: 'asc' }, { number: 'asc' }],
      include: { sale: { include: { invoice: true, items: { select: { quantity: true } } } } },
    });
    const threshold = (d: string) => (d <= LARGE_B2C_BEFORE.until ? LARGE_B2C_BEFORE.value : LARGE_B2C);
    const isLarge = (x: { interState: boolean; total: number; date: string }) => x.interState && x.total > threshold(x.date);

    const sales = invoices.map((i) => {
      const billTo = i.billTo as unknown as Party;
      const row = {
        id: i.id,
        number: i.number,
        date: istDay(i.invoiceDate),
        customer: billTo.name,
        gstin: billTo.gstin ?? null,
        place: placeOfSupply(i.placeOfSupply, billTo.gstin ?? company.gstin),
        interState: i.interState,
        rate: Number(i.taxRate),
        taxable: Number(i.taxableValue),
        cgst: Number(i.cgst),
        sgst: Number(i.sgst),
        igst: Number(i.igst),
        total: Number(i.total),
        hsn: (i.seller as { hsnCode?: string }).hsnCode ?? company.hsnCode,
        pieces: i.sale.items.reduce((t, x) => t + x.quantity, 0),
      };
      return { ...row, kind: row.gstin ? ('b2b' as const) : isLarge(row) ? ('b2cl' as const) : ('b2cs' as const) };
    });
    const credits = notes.map((x) => {
      const inv = x.sale!.invoice!;
      const billTo = inv.billTo as unknown as Party;
      const original = { interState: inv.interState, total: Number(inv.total), date: istDay(inv.invoiceDate) };
      const returned = (x.items as unknown as { quantity: number }[]).reduce((t, i) => t + i.quantity, 0);
      return {
        id: x.id,
        number: x.number,
        date: day(x.date),
        invoice: inv.number,
        invoiceDate: original.date,
        reason: x.reason,
        customer: billTo.name,
        gstin: billTo.gstin ?? null,
        place: placeOfSupply(inv.placeOfSupply, billTo.gstin ?? company.gstin),
        interState: x.interState,
        rate: Number(x.taxRate),
        taxable: Number(x.taxableValue),
        cgst: Number(x.cgst),
        sgst: Number(x.sgst),
        igst: Number(x.igst),
        total: Number(x.total),
        hsn: (inv.seller as { hsnCode?: string }).hsnCode ?? company.hsnCode,
        pieces: x.isCancellation ? x.sale!.items.reduce((t, i) => t + i.quantity, 0) : returned,
        kind: billTo.gstin ? ('cdnr' as const) : isLarge(original) ? ('cdnur' as const) : ('b2cs' as const),
      };
    });

    // Small sales to the public are reported as totals per state and rate, already less their credit notes.
    const small = new Map<string, Amounts & { place: string; rate: number; interState: boolean }>();
    const hsn = new Map<string, Amounts & { hsn: string; rate: number; side: 'B2B' | 'B2C'; pieces: number }>();
    for (const [list, sign] of [
      [sales, 1],
      [credits, -1],
    ] as const)
      for (const x of list) {
        if (x.kind === 'b2cs') {
          const k = `${x.place}|${x.rate}`;
          const cur = small.get(k) ?? { place: x.place, rate: x.rate, interState: x.interState, ...zero() };
          small.set(k, plus(cur, x, sign) as typeof cur);
        }
        const side = x.gstin ? 'B2B' : 'B2C';
        const k = `${side}|${x.hsn}|${x.rate}`;
        const cur = hsn.get(k) ?? { side, hsn: x.hsn, rate: x.rate, pieces: 0, ...zero() };
        cur.pieces += sign * x.pieces;
        hsn.set(k, plus(cur, x, sign) as typeof cur);
      }

    const bills = await this.prisma.purchase.findMany({
      where: { gstCompanyId: companyId, purchaseDate: range, gstAmount: { gt: 0 } },
      include: { supplier: { select: { name: true, gstin: true } } },
      orderBy: { purchaseDate: 'asc' },
    });
    const debitNotes = await this.prisma.accountingNote.findMany({
      where: { kind: 'DEBIT', date: dates, purchase: { gstCompanyId: companyId } },
      include: { purchase: { select: { number: true, supplier: { select: { name: true, gstin: true } } } } },
    });
    const expenses = await this.prisma.$queryRaw<
      {
        id: string;
        number: string;
        date: Date;
        reference: string | null;
        supplier: string | null;
        gstin: string | null;
        amount: string;
        cgst: string;
        sgst: string;
        igst: string;
      }[]
    >`
      SELECT v.id, v.number, v.date, v.reference, s.name AS supplier, s.gstin, v.amount,
        SUM(l.debit - l.credit) FILTER (WHERE a.key = 'gst_in_cgst') AS cgst,
        SUM(l.debit - l.credit) FILTER (WHERE a.key = 'gst_in_sgst') AS sgst,
        SUM(l.debit - l.credit) FILTER (WHERE a.key = 'gst_in_igst') AS igst
      FROM "Voucher" v JOIN "JournalEntry" e ON e.key = 'voucher:' || v.id JOIN "JournalLine" l ON l."entryId" = e.id
        JOIN "Account" a ON a.id = l."accountId" LEFT JOIN "Supplier" s ON s.id = v."partyId"
      WHERE v."bookId" = ${book.id}::uuid AND v.type = 'MONEY_OUT' AND v."voidedAt" IS NULL AND v.date >= ${from}::date AND v.date <= ${to}::date
        AND a.key IN ('gst_in_cgst', 'gst_in_sgst', 'gst_in_igst')
      GROUP BY v.id, s.name, s.gstin ORDER BY v.date`;
    const inward = [
      ...bills.map((p) => {
        const tax = Number(p.gstAmount);
        const half = round2(tax / 2);
        return {
          id: p.id,
          kind: 'Purchase',
          number: p.number,
          billNumber: p.billNumber,
          date: istDay(p.purchaseDate),
          supplier: p.supplier?.name ?? '',
          gstin: p.supplier?.gstin ?? null,
          taxable: round2(Number(p.total) - tax),
          cgst: p.gstInterState ? 0 : half,
          sgst: p.gstInterState ? 0 : round2(tax - half),
          igst: p.gstInterState ? tax : 0,
          total: Number(p.total),
        };
      }),
      ...expenses.map((v) => {
        const heads = { cgst: Number(v.cgst ?? 0), sgst: Number(v.sgst ?? 0), igst: Number(v.igst ?? 0) };
        return {
          id: v.id,
          kind: 'Expense',
          number: v.number,
          billNumber: v.reference,
          date: day(v.date),
          supplier: v.supplier ?? '',
          gstin: v.gstin,
          taxable: round2(Number(v.amount) - heads.cgst - heads.sgst - heads.igst),
          ...heads,
          total: Number(v.amount),
        };
      }),
      ...debitNotes.map((x) => ({
        id: x.id,
        kind: 'Debit note',
        number: x.number,
        billNumber: x.purchase!.number,
        date: day(x.date),
        supplier: x.purchase!.supplier?.name ?? '',
        gstin: x.purchase!.supplier?.gstin ?? null,
        taxable: -Number(x.taxableValue),
        cgst: -Number(x.cgst),
        sgst: -Number(x.sgst),
        igst: -Number(x.igst),
        total: -Number(x.total),
      })),
    ];

    const outward = zero();
    for (const s of sales) plus(outward, s);
    for (const c of credits) plus(outward, c, -1);
    const credit = zero();
    for (const i of inward) plus(credit, i);

    const uninvoiced = await this.prisma.sale.aggregate({
      where: { companyId, status: { not: 'CANCELLED' }, invoice: null, saleDate: range },
      _sum: { total: true },
      _count: true,
    });
    const closed = await this.prisma.voucher.findFirst({
      where: { bookId: book.id, voidedAt: null, data: { path: ['gstPeriod'], equals: `${from}:${to}` } },
      select: { id: true, number: true, createdBy: true, createdAt: true, data: true },
    });
    const ledger = await this.standing(this.prisma, book.id, to);
    return {
      company: { id: company.id, name: company.legalName || company.name, gstin: company.gstin, state: company.state },
      book: { id: book.id, name: book.name, canWrite: book.canWrite },
      from,
      to,
      b2b: sales.filter((s) => s.kind === 'b2b'),
      b2cl: sales.filter((s) => s.kind === 'b2cl'),
      b2cs: [...small.values()].sort((a, b) => a.place.localeCompare(b.place)),
      cdnr: credits.filter((c) => c.kind === 'cdnr'),
      cdnur: credits.filter((c) => c.kind === 'cdnur'),
      smallNotes: credits.filter((c) => c.kind === 'b2cs').length,
      hsn: [...hsn.values()].sort((a, b) => a.side.localeCompare(b.side) || a.hsn.localeCompare(b.hsn)),
      documents: [series('Invoices', sales), series('Credit notes', credits)].filter((d) => d !== null),
      inward,
      outward,
      credit,
      /** Tax and credit standing in the books at the end of the period, with whatever was brought forward. */
      standing: { ...ledger, ...setOff(ledger.liability, ledger.credit) },
      warnings: {
        uninvoiced: { count: uninvoiced._count, total: Number(uninvoiced._sum.total ?? 0) },
        noGstin: !company.gstin,
        /** Credit claimed on bills whose supplier has no GST number saved. */
        supplierGstin: inward.filter((i) => !i.gstin).length,
      },
      closed: closed && { id: closed.id, number: closed.number, createdBy: closed.createdBy, createdAt: closed.createdAt },
    };
  }

  private async standing(db: Prisma.TransactionClient, bookId: string, to: string) {
    const rows = await db.$queryRaw<{ key: string; amount: string }[]>`
      SELECT a.key, SUM(l.debit - l.credit) AS amount FROM "JournalLine" l
      JOIN "JournalEntry" e ON e.id = l."entryId" JOIN "Account" a ON a.id = l."accountId"
      WHERE e."bookId" = ${bookId}::uuid AND e.date <= ${to}::date
        AND a.key IN ('gst_out_cgst', 'gst_out_sgst', 'gst_out_igst', 'gst_in_cgst', 'gst_in_sgst', 'gst_in_igst')
      GROUP BY a.key`;
    const of = (key: string) => round2(Number(rows.find((r) => r.key === key)?.amount ?? 0));
    const net = (h: keyof Heads) => {
      const liability = -of(`gst_out_${h}`);
      const credit = of(`gst_in_${h}`);
      // More returns than sales leaves tax to get back, which works like credit; the other way round for debit notes.
      return {
        liability: round2(Math.max(0, liability) + Math.max(0, -credit)),
        credit: round2(Math.max(0, credit) + Math.max(0, -liability)),
      };
    };
    const [cgst, sgst, igst] = [net('cgst'), net('sgst'), net('igst')];
    return {
      liability: { cgst: cgst.liability, sgst: sgst.liability, igst: igst.liability },
      credit: { cgst: cgst.credit, sgst: sgst.credit, igst: igst.credit },
    };
  }

  /**
   * Once a period's return is filed: uses the credit against the tax in the books and moves what must be paid in
   * cash to "GST to pay", where the challan payment is recorded.
   */
  async close(user: AuthUser, input: z.infer<typeof gstCloseSchema>) {
    const book = await this.access.write(user, input.book);
    if (!book.companyId) throw new BadRequestException('Choose one brand: GST is filed per GST number');
    if (input.to >= istDay()) throw new BadRequestException('This period is not over yet');
    await this.sync.run();
    const id = await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      const gstPeriod = `${input.from}:${input.to}`;
      const done = await tx.voucher.findMany({
        where: { bookId: book.id, voidedAt: null, date: { gte: new Date(input.from) }, data: { path: ['gstPeriod'], not: '' } },
        select: { number: true, data: true },
      });
      const clash = done.find((v) => typeof (v.data as { gstPeriod?: string }).gstPeriod === 'string');
      if (clash) throw new ConflictException(`GST for this or a later period is already recorded (${clash.number})`);
      const { liability, credit } = await this.standing(tx, book.id, input.to);
      const { used, cash, total } = setOff(liability, credit);
      const accounts = new Map((await tx.account.findMany({ where: { key: { startsWith: 'gst_' } } })).map((a) => [a.key!, a.id]));
      const lines = (['cgst', 'sgst', 'igst'] as const).flatMap((h) => [
        { accountId: accounts.get(`gst_out_${h}`)!, amount: liability[h] },
        { accountId: accounts.get(`gst_in_${h}`)!, amount: -used[h] },
        { accountId: accounts.get('gst_payable')!, amount: -cash[h], memo: h.toUpperCase() },
      ]);
      const real = lines.filter((l) => l.amount);
      if (!real.length) throw new ConflictException('There is no GST to record for this period');
      const id = await this.vouchers.save(
        tx,
        user,
        book,
        {
          type: 'JOURNAL',
          book: book.id,
          date: input.to,
          notes: `GST for ${input.from} to ${input.to}${total ? `, ₹${total} to pay` : ', nothing to pay'}`,
          lines: real,
        },
        { gstPeriod },
      );
      return id;
    });
    return this.vouchers.get(user, id);
  }
}

function series(label: string, rows: { number: string }[]) {
  if (!rows.length) return null;
  const numbers = rows.map((r) => r.number).sort();
  return { label, from: numbers[0], to: numbers[numbers.length - 1], count: rows.length };
}
