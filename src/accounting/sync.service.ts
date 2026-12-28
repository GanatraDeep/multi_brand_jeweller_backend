import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { maintenance } from '../backup/maintenance';
import { round2 } from '../common/money';
import { Prisma } from '../generated/prisma/client';
import { computeTax, readTaxConfig } from '../invoices/tax';
import { financialYear } from '../invoices/invoices.service';
import { istDay, monthDays } from '../payroll/dates';
import type { SlipDetail } from '../payroll/pay';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { type BookInfo, type Chart, ensureBooks, type MethodKey, readChart, type SharedAccount } from './chart';
import { gstHeads } from './gst';
import { lockBooks, type Party, type Posting, type PostLine, post } from './posting';

type Tx = Prisma.TransactionClient;
const EVERY_MS = 10 * 60_000;
/** Looks this far behind the last run again, for changes that were still being saved at the time. */
const OVERLAP_MS = 10 * 60_000;
const STOCK_BATCH = 2000;
const DOC_BATCH = 200;
const MARK = 'accounting.sync';
const LONG_TX = { timeout: 300_000, maxWait: 120_000 };

const day = (d: Date) => d.toISOString().slice(0, 10);
const n = (v: unknown) => Number(v ?? 0);
const sum = (xs: number[]) => round2(xs.reduce((a, b) => a + b, 0));

/**
 * Keeps the books in step with the rest of the software. Orders, bills, payments, stock, payroll and commission are
 * read from where they already live and turned into entries, so nobody types anything twice and records from before
 * the books existed are included. It runs before every report and every few minutes; running it again changes nothing.
 */
@Injectable()
export class BooksSync implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BooksSync.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private next?: Promise<void>;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      if (!maintenance.active) void this.run().catch((e) => this.logger.error(`Updating the books: ${(e as Error).message}`));
    }, EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /**
   * Brings the books up to date. A call during a run is answered by one more run after it, shared by everyone who
   * asked meanwhile, so the caller's own change is always included.
   */
  run(): Promise<void> {
    if (!this.running) return this.start(false);
    this.next ??= this.running
      .catch(() => {})
      .then(() => {
        this.next = undefined;
        return this.start(false);
      });
    return this.next;
  }

  /** Works every document out again, moving payments to the accounts now chosen for their method. */
  async rebuild(): Promise<void> {
    while (this.running) await this.running.catch(() => {});
    return this.start(true);
  }

  private start(all: boolean) {
    const run = this.sync(all).finally(() => {
      if (this.running === run) this.running = undefined;
    });
    this.running = run;
    return run;
  }

  private step<T>(run: (tx: Tx, chart: Chart) => Promise<T>) {
    return this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      return run(tx, await readChart(tx));
    }, LONG_TX);
  }

  private async sync(all: boolean) {
    const started = new Date();
    await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      await ensureBooks(tx);
    }, LONG_TX);
    const mark = (await this.prisma.appSetting.findUnique({ where: { key: MARK } }))?.value as { at?: string } | undefined;
    const since = all || !mark?.at ? new Date(0) : new Date(Date.parse(mark.at) - OVERLAP_MS);

    const touched = { sales: new Set<string>(), purchases: new Set<string>(), notes: new Set<string>() };
    while (await this.step((tx, chart) => this.valueStock(tx, chart, since, touched))) {
      /* next batch */
    }

    const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
    const changed = { updatedAt: { gte: since } };
    const purchases = ids(await this.prisma.purchase.findMany({ where: changed, select: { id: true } }));
    await this.batches([...purchases, ...touched.purchases], (tx, chart, batch) => this.purchases(tx, chart, batch, all));
    const sales = ids(await this.prisma.sale.findMany({ where: { OR: [changed, { invoice: changed }] }, select: { id: true } }));
    await this.batches([...sales, ...touched.sales], (tx, chart, batch) => this.sales(tx, chart, batch, all));
    const notes = ids(await this.prisma.accountingNote.findMany({ where: { createdAt: { gte: since } }, select: { id: true } }));
    await this.batches([...notes, ...touched.notes], (tx, chart, batch) => this.notes(tx, chart, batch));
    await this.step((tx, chart) => this.payroll(tx, chart, all));
    await this.step((tx, chart) => this.affiliates(tx, chart, since));

    const value = { at: started.toISOString() };
    await this.prisma.appSetting.upsert({ where: { key: MARK }, create: { key: MARK, value }, update: { value } });
  }

  private async batches(ids: string[], run: (tx: Tx, chart: Chart, ids: string[]) => Promise<unknown>) {
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += DOC_BATCH) await this.step((tx, chart) => run(tx, chart, unique.slice(i, i + DOC_BATCH)));
  }

  // ───────────────────────── Stock ─────────────────────────

  /**
   * Values stock movements in the order they happened, at the average cost of what was in stock. Returns whether
   * there may be more. Goods coming back from a customer return at the cost they left with.
   */
  private async valueStock(tx: Tx, chart: Chart, since: Date, touched: { sales: Set<string>; purchases: Set<string>; notes: Set<string> }) {
    const rows = await tx.stockMovement.findMany({
      where: { valuation: null, createdAt: { gte: since } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: STOCK_BATCH,
      include: { variant: { select: { product: { select: { costPrice: true } } } } },
    });
    if (!rows.length) return false;
    const variantIds = [...new Set(rows.map((r) => r.variantId))];
    const state = new Map(
      (await tx.stockCost.findMany({ where: { variantId: { in: variantIds } } })).map((s) => [
        s.variantId,
        { quantity: s.quantity, value: n(s.value) },
      ]),
    );
    const purchaseIds = [...new Set(rows.flatMap((r) => (r.type === 'PURCHASE' && r.purchaseId ? [r.purchaseId] : [])))];
    const bills = new Map(
      (await tx.purchase.findMany({ where: { id: { in: purchaseIds } }, select: { id: true, gstMode: true, gstRate: true } })).map((b) => [
        b.id,
        b.gstMode === 'INCLUDED' ? 100 / (100 + n(b.gstRate)) : 1,
      ]),
    );
    // What each order's pieces cost when they left, for the ones coming back.
    const backSales = [...new Set(rows.flatMap((r) => (r.saleId && r.quantity > 0 ? [r.saleId] : [])))];
    const left = new Map<string, { quantity: number; value: number }>();
    const leave = (saleId: string, variantId: string, quantity: number, value: number) => {
      const k = `${saleId}|${variantId}`;
      const cur = left.get(k) ?? { quantity: 0, value: 0 };
      left.set(k, { quantity: cur.quantity + quantity, value: round2(cur.value + value) });
    };
    if (backSales.length)
      for (const m of await tx.stockMovement.findMany({
        where: { saleId: { in: backSales }, type: 'SALE', valuation: { isNot: null } },
        include: { valuation: true },
      }))
        leave(m.saleId!, m.variantId, -m.quantity, -n(m.valuation!.value));

    const values: { movementId: string; value: number }[] = [];
    const postings: Posting[] = [];
    const central = chart.book(null);
    for (const m of rows) {
      const s = state.get(m.variantId) ?? { quantity: 0, value: 0 };
      state.set(m.variantId, s);
      const listCost = n(m.variant.product.costPrice);
      let value: number;
      if (m.quantity > 0) {
        const sold = m.saleId ? left.get(`${m.saleId}|${m.variantId}`) : undefined;
        value = sold?.quantity
          ? round2((sold.value * m.quantity) / sold.quantity)
          : round2(m.quantity * n(m.unitCost ?? listCost) * (m.purchaseId ? (bills.get(m.purchaseId) ?? 1) : 1));
      } else {
        const out = -m.quantity;
        const held = Math.max(0, Math.min(out, s.quantity));
        const known = held && s.value > 0 ? (held === s.quantity ? s.value : round2((s.value * held) / s.quantity)) : 0;
        value = -round2(known + (held && s.value > 0 ? out - held : out) * listCost);
        if (m.type === 'SALE' && m.saleId) leave(m.saleId, m.variantId, out, -value);
      }
      s.quantity += m.quantity;
      s.value = round2(s.value + value);
      values.push({ movementId: m.id, value });
      if (m.noteId) touched.notes.add(m.noteId);
      else if (m.saleId) touched.sales.add(m.saleId);
      else if (m.purchaseId) touched.purchases.add(m.purchaseId);
      else {
        const opening = m.quantity > 0;
        postings.push({
          key: `stock:${m.id}`,
          source: 'stock',
          sourceId: m.id,
          date: istDay(m.createdAt),
          narration: m.note || (opening ? 'Opening stock' : 'Stock correction'),
          lines: [
            { bookId: central.id, accountId: chart.account('stock'), amount: value },
            { bookId: central.id, accountId: chart.account(opening ? 'opening' : 'stock_adjusted'), amount: -value },
          ],
        });
      }
    }
    await tx.stockValuation.createMany({ data: values });
    const now = [...state].map(([variantId, s]) => ({ variantId, ...s }));
    await tx.$executeRaw`
      INSERT INTO "StockCost" ("variantId", "quantity", "value")
      SELECT * FROM unnest(${now.map((x) => x.variantId)}::uuid[], ${now.map((x) => x.quantity)}::int[], ${now.map((x) => x.value)}::numeric[])
      ON CONFLICT ("variantId") DO UPDATE SET "quantity" = EXCLUDED."quantity", "value" = EXCLUDED."value"`;
    await post(tx, chart, postings);
    return rows.length === STOCK_BATCH;
  }

  /** Total value of the stock movements of each document. */
  private async stockValues(tx: Tx, where: Prisma.StockMovementWhereInput, by: 'saleId' | 'purchaseId' | 'noteId') {
    const out = new Map<string, { value: number; at: Date }>();
    for (const m of await tx.stockMovement.findMany({
      where: { ...where, valuation: { isNot: null } },
      select: { saleId: true, purchaseId: true, noteId: true, createdAt: true, valuation: { select: { value: true } } },
    })) {
      const cur = out.get(m[by]!);
      out.set(m[by]!, { value: round2((cur?.value ?? 0) + n(m.valuation!.value)), at: cur?.at ?? m.createdAt });
    }
    return out;
  }

  // ───────────────────────── Payments ─────────────────────────

  private methodAccount(book: BookInfo, method: string, notes?: string | null) {
    const key: MethodKey = method === 'OTHER' && notes === 'Razorpay' ? 'RAZORPAY' : (method as MethodKey);
    return book.methods[key];
  }

  /**
   * Payments of a bill or order, and money marked as paid without saying how, which waits in "To sort out".
   * A payment already in the books stays in its account unless everything is being worked out again.
   */
  private payments(
    chart: Chart,
    doc: { kind: 'sale' | 'purchase'; id: string; number: string; date: string; paid: number; book: BookInfo; party: Party | null },
    rows: { id: string; amount: unknown; method: string; paidAt: Date; reference: string | null; notes: string | null }[],
    posted: Set<string>,
  ): Posting[] {
    const sign = doc.kind === 'sale' ? 1 : -1;
    const due = { bookId: doc.book.id, accountId: chart.account(doc.kind === 'sale' ? 'receivable' : 'payable'), party: doc.party };
    const label = doc.kind === 'sale' ? `Received for order ${doc.number}` : `Paid for purchase ${doc.number}`;
    const out: Posting[] = [];
    for (const p of rows) {
      if (p.method === 'NOTE' || posted.has(`payment:${p.id}`)) continue;
      const accountId = this.methodAccount(doc.book, p.method)
        ? this.methodAccount(doc.book, p.method, p.notes)
        : chart.account('suspense');
      out.push({
        key: `payment:${p.id}`,
        source: 'payment',
        sourceId: doc.id,
        date: istDay(p.paidAt),
        narration: label,
        reference: p.reference,
        lines: [
          // An account chosen in another brand's books: that brand holds the money.
          { bookId: chart.bookOfAccount.get(accountId) ?? doc.book.id, accountId, amount: sign * n(p.amount) },
          { ...due, amount: -sign * n(p.amount) },
        ],
      });
    }
    const gap = round2(doc.paid - sum(rows.map((p) => n(p.amount))));
    out.push({
      key: `${doc.kind}-paid:${doc.id}`,
      source: 'payment',
      sourceId: doc.id,
      date: doc.date,
      narration: `${label}, payment method not recorded`,
      lines: gap
        ? [
            { bookId: doc.book.id, accountId: chart.account('suspense'), amount: sign * gap },
            { ...due, amount: -sign * gap },
          ]
        : [],
    });
    return out;
  }

  private async postedPayments(tx: Tx, ids: string[], all: boolean) {
    if (all) return new Set<string>();
    const rows = await tx.journalEntry.findMany({ where: { key: { in: ids.map((id) => `payment:${id}`) } }, select: { key: true } });
    return new Set(rows.map((r) => r.key));
  }

  // ───────────────────────── Purchases ─────────────────────────

  private async purchases(tx: Tx, chart: Chart, ids: string[], all: boolean) {
    const rows = await tx.purchase.findMany({
      where: { id: { in: ids } },
      include: { payments: true, supplier: { select: { name: true } }, createdBy: { select: { name: true } } },
    });
    const stock = await this.stockValues(tx, { purchaseId: { in: ids }, noteId: null }, 'purchaseId');
    const posted = await this.postedPayments(
      tx,
      rows.flatMap((r) => r.payments.map((p) => p.id)),
      all,
    );
    const postings: Posting[] = [];
    for (const p of rows) {
      const book = chart.book(p.companyId);
      const party: Party | null = p.supplierId ? { type: 'SUPPLIER', id: p.supplierId } : null;
      const total = n(p.total);
      const tax = p.gstCompanyId ? n(p.gstAmount) : 0;
      const inStock = stock.get(p.id)?.value ?? 0;
      const date = istDay(p.purchaseDate);
      const lines: PostLine[] = [
        { bookId: book.id, accountId: chart.account('payable'), amount: -total, party },
        { bookId: chart.book(null).id, accountId: chart.account('stock'), amount: inStock },
        // Items sold without a stock count are a cost straight away, like small differences in the stock value.
        { bookId: book.id, accountId: chart.account('purchase_other'), amount: round2(total - tax - inStock) },
      ];
      if (tax) lines.push(...headLines(chart, 'gst_in', chart.book(p.gstCompanyId).id, gstHeads(tax, p.gstInterState), 1));
      postings.push({
        key: `purchase:${p.id}`,
        source: 'purchase',
        sourceId: p.id,
        date,
        narration: `Purchase ${p.number}${p.supplier ? ` from ${p.supplier.name}` : ''}`,
        reference: p.billNumber,
        createdBy: p.createdBy.name,
        lines,
      });
      postings.push(
        ...this.payments(
          chart,
          { kind: 'purchase', id: p.id, number: p.number, date, paid: n(p.amountPaid), book, party },
          p.payments,
          posted,
        ),
      );
    }
    await post(tx, chart, postings);
  }

  // ───────────────────────── Sales ─────────────────────────

  private async sales(tx: Tx, chart: Chart, ids: string[], all: boolean) {
    const rows = await tx.sale.findMany({
      where: { id: { in: ids } },
      include: {
        payments: true,
        invoice: true,
        creditNotes: { select: { id: true } },
        customer: { select: { name: true } },
        createdBy: { select: { name: true } },
        company: { select: { gstRate: true, taxConfig: true } },
        events: { where: { status: 'CANCELLED' }, orderBy: { createdAt: 'asc' }, take: 1 },
      },
    });
    const costs = await this.stockValues(tx, { saleId: { in: ids }, type: 'SALE' }, 'saleId');
    const backs = await this.stockValues(tx, { saleId: { in: ids }, type: 'SALE_CANCELLED' }, 'saleId');
    const posted = await this.postedPayments(
      tx,
      rows.flatMap((r) => r.payments.map((p) => p.id)),
      all,
    );
    const central = chart.book(null).id;
    const postings: Posting[] = [];
    const cancelNotes: string[] = [];
    for (const s of rows) {
      const book = chart.book(s.companyId);
      const b = book.id;
      const party: Party | null = s.customerId ? { type: 'CUSTOMER', id: s.customerId } : null;
      const date = istDay(s.saleDate);
      const total = n(s.total);
      const inv = s.invoice;
      const taxable = inv
        ? n(inv.taxableValue)
        : computeTax(total, readTaxConfig(s.company.taxConfig), n(s.company.gstRate), false).taxableValue;
      const tax = round2(total - taxable);
      const shipping = total > 0 ? round2((n(s.shippingTotal) * taxable) / total) : 0;
      const doc = { source: 'sale', sourceId: s.id, createdBy: s.createdBy?.name };
      const who = s.customer ? ` to ${s.customer.name}` : '';
      const saleLines: PostLine[] = [
        { bookId: b, accountId: chart.account('receivable'), amount: total, party },
        { bookId: b, accountId: chart.account('sales'), amount: -round2(taxable - shipping) },
        { bookId: b, accountId: chart.account('shipping_income'), amount: -shipping },
        { bookId: b, accountId: chart.account('gst_unbilled'), amount: -tax },
      ];
      postings.push({ ...doc, key: `sale:${s.id}`, date, narration: `Order ${s.number}${who}`, lines: saleLines });
      if (inv) {
        const heads = { cgst: n(inv.cgst), sgst: n(inv.sgst), igst: n(inv.igst) };
        postings.push({
          ...doc,
          key: `invoice:${inv.id}`,
          source: 'invoice',
          sourceId: inv.id,
          date: istDay(inv.invoiceDate),
          narration: `Tax on invoice ${inv.number}`,
          reference: inv.number,
          lines: [
            { bookId: b, accountId: chart.account('gst_unbilled'), amount: tax },
            ...headLines(chart, 'gst_out', b, heads, -1),
            { bookId: b, accountId: chart.account('tax_out_other'), amount: -round2(tax - heads.cgst - heads.sgst - heads.igst) },
          ],
        });
      }
      const cancelled = s.status === 'CANCELLED';
      const cancelledOn = istDay(s.events[0]?.createdAt ?? s.updatedAt);
      if (cancelled && !inv)
        postings.push({
          ...doc,
          key: `sale-cancel:${s.id}`,
          date: cancelledOn,
          narration: `Order ${s.number} cancelled`,
          lines: saleLines.map((l) => ({ ...l, amount: -l.amount })),
        });
      if (cancelled && inv && !s.creditNotes.length) {
        // An invoice cannot be erased, so cancelling its order raises a credit note for all of it.
        const at = new Date(cancelledOn);
        const fy = financialYear(at);
        const seq = await nextCounter(tx, `note:credit:${s.companyId}:${fy}`);
        const note = await tx.accountingNote.create({
          data: {
            bookId: b,
            kind: 'CREDIT',
            number: `CN/${fy}/${String(seq).padStart(5, '0')}`,
            date: at,
            saleId: s.id,
            reason: `Order ${s.number} cancelled`,
            isCancellation: true,
            otherAmount: total,
            taxRate: inv.taxRate,
            interState: inv.interState,
            taxableValue: taxable,
            cgst: inv.cgst,
            sgst: inv.sgst,
            igst: inv.igst,
            otherTax: round2(tax - n(inv.cgst) - n(inv.sgst) - n(inv.igst)),
            total,
          },
        });
        cancelNotes.push(note.id);
      }
      const cost = -(costs.get(s.id)?.value ?? 0);
      const moved = (amount: number): PostLine[] => [
        { bookId: b, accountId: chart.account('cogs'), amount },
        { bookId: central, accountId: chart.account('stock'), amount: -amount },
      ];
      if (cost)
        postings.push({
          ...doc,
          key: `sale-cost:${s.id}`,
          source: 'cost',
          date,
          narration: `Cost of order ${s.number}`,
          lines: moved(cost),
        });
      const back = backs.get(s.id);
      if (back?.value)
        postings.push({
          ...doc,
          key: `sale-cost-back:${s.id}`,
          source: 'cost',
          date: istDay(back.at),
          narration: `Stock of cancelled order ${s.number} returned`,
          lines: moved(-back.value),
        });
      postings.push(
        ...this.payments(chart, { kind: 'sale', id: s.id, number: s.number, date, paid: n(s.amountPaid), book, party }, s.payments, posted),
      );
    }
    await post(tx, chart, postings);
    if (cancelNotes.length) await this.notes(tx, chart, cancelNotes);
  }

  // ───────────────────────── Credit and debit notes ─────────────────────────

  private async notes(tx: Tx, chart: Chart, ids: string[]) {
    const rows = await tx.accountingNote.findMany({
      where: { id: { in: ids } },
      include: {
        sale: { select: { number: true, customerId: true } },
        purchase: { select: { number: true, supplierId: true, gstCompanyId: true } },
      },
    });
    const moved = await this.stockValues(tx, { noteId: { in: ids } }, 'noteId');
    const central = chart.book(null).id;
    const postings = rows.map((x): Posting => {
      const total = n(x.total);
      const taxable = n(x.taxableValue);
      const heads = { cgst: n(x.cgst), sgst: n(x.sgst), igst: n(x.igst) };
      const goods = moved.get(x.id)?.value ?? 0;
      const base = { key: `note:${x.id}`, source: 'note', sourceId: x.id, date: day(x.date), reference: x.number, createdBy: x.createdBy };
      if (x.kind === 'CREDIT') {
        const customer = x.sale?.customerId;
        return {
          ...base,
          narration: `Credit note ${x.number} on order ${x.sale?.number}: ${x.reason}`,
          lines: [
            { bookId: x.bookId, accountId: chart.account('sales_returns'), amount: taxable },
            ...headLines(chart, 'gst_out', x.bookId, heads, 1),
            { bookId: x.bookId, accountId: chart.account('tax_out_other'), amount: n(x.otherTax) },
            {
              bookId: x.bookId,
              accountId: chart.account('receivable'),
              amount: -total,
              party: customer ? { type: 'CUSTOMER', id: customer } : null,
            },
            { bookId: central, accountId: chart.account('stock'), amount: goods },
            { bookId: x.bookId, accountId: chart.account('cogs'), amount: -goods },
          ],
        };
      }
      const supplier = x.purchase?.supplierId;
      const gstBook = x.purchase?.gstCompanyId ? chart.book(x.purchase.gstCompanyId).id : x.bookId;
      return {
        ...base,
        narration: `Debit note ${x.number} on purchase ${x.purchase?.number}: ${x.reason}`,
        lines: [
          {
            bookId: x.bookId,
            accountId: chart.account('payable'),
            amount: total,
            party: supplier ? { type: 'SUPPLIER', id: supplier } : null,
          },
          ...headLines(chart, 'gst_in', gstBook, heads, -1),
          // Goods leave at their cost; anything the supplier allows above or below it is a cost difference.
          { bookId: central, accountId: chart.account('stock'), amount: goods },
          { bookId: x.bookId, accountId: chart.account('purchase_other'), amount: -round2(taxable + goods) },
        ],
      };
    });
    await post(tx, chart, postings);
  }

  // ───────────────────────── Payroll ─────────────────────────

  /** Salaries, payouts and staff advances. Small enough to compare in full, so a reopened month disappears too. */
  private async payroll(tx: Tx, chart: Chart, all: boolean) {
    const postings: Posting[] = [];
    const acc = chart.account;
    const staff = (id: string): Party => ({ type: 'EMPLOYEE', id });
    // Money already posted stays in its account when the accounts for payment methods change later.
    const kept = new Map(
      all
        ? []
        : (
            await tx.journalLine.findMany({
              where: { entry: { source: 'payroll' }, account: { group: 'MONEY' }, memo: { not: null } },
              select: { accountId: true, memo: true, entry: { select: { key: true } } },
            })
          ).map((l) => [`${l.entry.key}|${l.memo}`, l.accountId]),
    );
    const pay = (key: string, b: BookInfo, method: string, amount: number, against: Omit<PostLine, 'amount'>) =>
      moneyOut(chart, b, kept.get(`${key}|${method}`) ?? this.methodAccount(b, method), amount, against, method);
    const runs = await tx.payrollRun.findMany({ include: { payslips: true } });
    for (const r of runs) {
      const b = chart.book(r.companyId);
      const lines: PostLine[] = [];
      const add = (key: SharedAccount, amount: number, party?: Party) =>
        lines.push({ bookId: b.id, accountId: acc(key), amount: round2(amount), party });
      for (const p of r.payslips) {
        const d = p.detail as unknown as SlipDetail;
        const of = (list: { code: string; amount: number }[], code: string) =>
          sum(list.filter((l) => l.code === code).map((l) => l.amount));
        const own = (code: string) => of(d.deductions, code);
        const statutory = own('pf') + own('esi') + own('pt') + own('tds') + own('advance');
        // Late cuts and fixed deductions are pay that was never owed.
        add('salaries', d.gross - (d.totalDeductions - statutory));
        add('employer_contributions', d.employerCost - d.gross);
        add('pf_payable', -(own('pf') + of(d.employer, 'pf')));
        add('esi_payable', -(own('esi') + of(d.employer, 'esi')));
        add('pt_payable', -own('pt'));
        add('tds_payable', -own('tds'));
        add('staff_advances', -own('advance'), staff(p.employeeId));
        add('salaries_payable', -d.net, staff(p.employeeId));
        if (p.paidOn)
          postings.push({
            key: `payslip-paid:${p.id}`,
            source: 'payroll',
            sourceId: p.id,
            date: day(p.paidOn),
            narration: `Salary ${p.month} paid to ${(p.employee as { name: string }).name}`,
            reference: p.paymentReference,
            lines: pay(`payslip-paid:${p.id}`, b, p.paymentMethod ?? 'BANK_TRANSFER', d.net, {
              bookId: b.id,
              accountId: acc('salaries_payable'),
              party: staff(p.employeeId),
            }),
          });
      }
      add('round_off', -sum(lines.map((l) => l.amount)));
      postings.push({
        key: `payroll:${r.id}`,
        source: 'payroll',
        sourceId: r.id,
        date: monthDays(r.month).at(-1)!,
        narration: `Salaries for ${r.month}`,
        createdBy: r.finalizedBy,
        lines,
      });
    }
    const advances = await tx.salaryAdvance.findMany({
      include: { employee: { select: { companyId: true, name: true } }, recoveries: { where: { payslipId: null } } },
    });
    for (const a of advances) {
      const b = chart.book(a.employee.companyId);
      const owes = { bookId: b.id, accountId: acc('staff_advances'), party: staff(a.employeeId) };
      const base = { source: 'payroll', sourceId: a.id, createdBy: a.createdBy };
      postings.push({
        ...base,
        key: `advance:${a.id}`,
        date: day(a.date),
        narration: `${{ ADVANCE: 'Salary advance to', LOAN: 'Loan to', DUE: 'Due from' }[a.kind]} ${a.employee.name}`,
        reference: a.reference,
        lines:
          a.kind === 'DUE'
            ? [
                { ...owes, amount: n(a.amount) },
                { bookId: b.id, accountId: acc('staff_recoveries'), amount: -n(a.amount) },
              ]
            : pay(`advance:${a.id}`, b, a.method ?? 'CASH', n(a.amount), owes),
      });
      for (const r of a.recoveries)
        postings.push({
          ...base,
          key: `advance-back:${r.id}`,
          date: day(r.date),
          narration: `${a.employee.name} paid back`,
          lines: pay(`advance-back:${r.id}`, b, 'CASH', -n(r.amount), owes),
        });
    }
    const wanted = new Set(postings.map((p) => p.key));
    const gone = await tx.journalEntry.findMany({
      where: { source: 'payroll' },
      distinct: ['key'],
      select: { key: true, sourceId: true, date: true },
    });
    for (const g of gone)
      if (!wanted.has(g.key))
        postings.push({
          key: g.key,
          source: 'payroll',
          sourceId: g.sourceId,
          date: day(g.date),
          narration: 'Payroll change undone',
          lines: [],
        });
    for (let i = 0; i < postings.length; i += 1000) await post(tx, chart, postings.slice(i, i + 1000));
  }

  // ───────────────────────── Affiliates ─────────────────────────

  private async affiliates(tx: Tx, chart: Chart, since: Date) {
    const affiliate = { select: { name: true, storefront: { select: { companyId: true } } } };
    const entries = await tx.affiliateEntry.findMany({
      where: { createdAt: { gte: since }, kind: { in: ['COMMISSION', 'REVERSAL', 'ADJUSTMENT'] } },
      include: { affiliate },
    });
    const paid = await tx.affiliateWithdrawal.findMany({ where: { status: 'PAID', processedAt: { gte: since } }, include: { affiliate } });
    const postings: Posting[] = entries.map((e) => {
      const b = chart.book(e.affiliate.storefront.companyId).id;
      return {
        key: `affiliate:${e.id}`,
        source: 'affiliate',
        sourceId: e.affiliateId,
        date: istDay(e.createdAt),
        narration: `${e.affiliate.name}: ${e.note || 'wallet adjustment'}`,
        createdBy: e.createdBy,
        lines: [
          { bookId: b, accountId: chart.account('affiliate_commission'), amount: n(e.amount) },
          {
            bookId: b,
            accountId: chart.account('affiliates_payable'),
            amount: -n(e.amount),
            party: { type: 'AFFILIATE', id: e.affiliateId },
          },
        ],
      };
    });
    for (const w of paid) {
      const b = chart.book(w.affiliate.storefront.companyId);
      postings.push({
        key: `affiliate-paid:${w.id}`,
        source: 'affiliate',
        sourceId: w.affiliateId,
        date: istDay(w.processedAt!),
        narration: `Withdrawal #${w.number} paid to ${w.affiliate.name}`,
        reference: w.reference,
        createdBy: w.processedBy,
        lines: moneyOut(chart, b, this.methodAccount(b, w.method === 'UPI' ? 'UPI' : 'BANK_TRANSFER'), n(w.amount), {
          bookId: b.id,
          accountId: chart.account('affiliates_payable'),
          party: { type: 'AFFILIATE', id: w.affiliateId },
        }),
      });
    }
    for (let i = 0; i < postings.length; i += 1000) await post(tx, chart, postings.slice(i, i + 1000));
  }
}

const headLines = (
  chart: Chart,
  side: 'gst_in' | 'gst_out',
  bookId: string,
  h: { cgst: number; sgst: number; igst: number },
  sign: 1 | -1,
) =>
  (['cgst', 'sgst', 'igst'] as const)
    .filter((k) => h[k])
    .map((k): PostLine => ({ bookId, accountId: chart.account(`${side}_${k}`), amount: sign * h[k] }));

/** Money leaving an account (or, when negative, coming in) against something owed. */
const moneyOut = (
  chart: Chart,
  book: BookInfo,
  accountId: string,
  amount: number,
  against: Omit<PostLine, 'amount'>,
  memo?: string,
): PostLine[] => [
  { ...against, amount },
  { bookId: chart.bookOfAccount.get(accountId) ?? book.id, accountId, amount: -amount, memo },
];
