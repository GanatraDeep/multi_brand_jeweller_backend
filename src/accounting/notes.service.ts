import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { AffiliateLedger } from '../affiliates/ledger.service';
import type { AuthUser } from '../common/decorators';
import { round2 } from '../common/money';
import { paginate } from '../common/pagination';
import { paymentStatusFor } from '../common/payments';
import type { Prisma } from '../generated/prisma/client';
import { InventoryService } from '../inventory/inventory.service';
import { financialYear } from '../invoices/invoices.service';
import { istDay } from '../payroll/dates';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { assertOpen, BooksAccess, type BookView } from './access';
import { CENTRAL } from './chart';
import { billGst, GST_MODES, gstHeads } from './gst';
import { nameParties, partyKey } from './parties';
import { lockBooks } from './posting';
import { BooksSync } from './sync.service';
import { daySchema, VouchersService } from './vouchers.service';

type Tx = Prisma.TransactionClient;
const amount = z.number().min(0).max(1_000_000_000).multipleOf(0.01);

export const noteSchema = z.object({
  kind: z.enum(['CREDIT', 'DEBIT']),
  /** The order (credit note) or purchase (debit note). */
  documentId: z.uuid(),
  date: daySchema,
  reason: z.string().trim().min(1).max(300),
  /** Pieces going back. `restock` false leaves the stock alone, e.g. for damaged pieces. */
  items: z
    .array(z.object({ itemId: z.uuid(), quantity: z.number().int().min(1), restock: z.boolean().default(true) }))
    .max(5000)
    .default([]),
  /** Money off without goods: a price correction or the delivery charge. Includes tax. */
  otherAmount: amount.default(0),
});
export type NoteInput = z.infer<typeof noteSchema>;

export const noteQuerySchema = z.object({
  book: z.string().optional(),
  kind: z.enum(['CREDIT', 'DEBIT']).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export const refundSchema = z.object({
  saleId: z.uuid(),
  accountId: z.uuid(),
  amount: amount.positive(),
  date: daySchema,
  reference: z.string().trim().max(100).optional(),
});

export const billGstSchema = z.object({
  billNumber: z.string().trim().max(60).nullable().optional(),
  mode: z.enum(GST_MODES),
  rate: z.number().min(0).max(40),
  interState: z.boolean(),
  /** Whose GST number is on the bill. */
  companyId: z.uuid().nullable().optional(),
});

interface NoteItem {
  itemId: string;
  sku: string;
  name: string;
  quantity: number;
  amount: number;
  restock: boolean;
}

const sum = (xs: number[]) => round2(xs.reduce((a, b) => a + b, 0));
const day = (d: Date) => d.toISOString().slice(0, 10);

/** Credit notes to customers, debit notes to suppliers, refunds, and GST on supplier bills. */
@Injectable()
export class NotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BooksAccess,
    private readonly inventory: InventoryService,
    private readonly affiliates: AffiliateLedger,
    private readonly vouchers: VouchersService,
    private readonly sync: BooksSync,
  ) {}

  /** The bill or order with what can still go back. */
  async document(user: AuthUser, kind: 'CREDIT' | 'DEBIT', id: string) {
    const d = await this.load(this.prisma, kind, id);
    await this.access.read(user, d.companyId ?? CENTRAL);
    const { lines, ...rest } = d;
    return { ...rest, lines: lines.map(({ variantId: _v, ...l }) => l) };
  }

  private async load(db: Tx, kind: 'CREDIT' | 'DEBIT', id: string) {
    if (kind === 'CREDIT') {
      const s = await db.sale.findUnique({
        where: { id },
        include: { items: true, invoice: true, customer: { select: { name: true } }, creditNotes: true },
      });
      if (!s) throw new NotFoundException('Order not found');
      return {
        id,
        kind,
        companyId: s.companyId as string | null,
        number: s.number,
        date: istDay(s.invoice?.invoiceDate ?? s.saleDate),
        party: s.customer?.name ?? 'Walk-in customer',
        cancelled: s.status === 'CANCELLED',
        invoice: s.invoice && { id: s.invoice.id, number: s.invoice.number },
        total: Number(s.total),
        paid: Number(s.amountPaid),
        noted: sum(s.creditNotes.map((x) => Number(x.total))),
        taxRate: Number(s.invoice?.taxRate ?? 0),
        ...remaining(
          s.items.map((i) => ({ ...i, name: i.productName, amount: Number(i.lineTotal) })),
          s.creditNotes,
        ),
      };
    }
    const p = await db.purchase.findUnique({
      where: { id },
      include: {
        items: { include: { variant: { select: { sku: true, product: { select: { name: true } } } } } },
        supplier: { select: { name: true } },
        notesRaised: true,
      },
    });
    if (!p) throw new NotFoundException('Purchase not found');
    const added = p.gstMode === 'ADDED' ? 1 + Number(p.gstRate) / 100 : 1;
    return {
      id,
      kind,
      companyId: p.companyId,
      number: p.number,
      date: istDay(p.purchaseDate),
      party: p.supplier?.name ?? 'No vendor',
      cancelled: false,
      invoice: null,
      total: Number(p.total),
      paid: Number(p.amountPaid),
      noted: sum(p.notesRaised.map((x) => Number(x.total))),
      taxRate: p.gstCompanyId ? Number(p.gstRate) : 0,
      ...remaining(
        p.items.map((i) => ({
          id: i.id,
          variantId: i.variantId,
          sku: i.variant.sku,
          name: i.variant.product.name,
          quantity: i.quantity,
          amount: round2(Number(i.lineTotal) * added),
        })),
        p.notesRaised,
      ),
    };
  }

  /**
   * Raises a credit or debit note. It first lowers what is still due on the order or bill; anything beyond that was
   * already paid and is owed back.
   */
  async create(user: AuthUser, input: NoteInput) {
    const { companyId } = await this.load(this.prisma, input.kind, input.documentId);
    const book = await this.access.write(user, companyId ?? CENTRAL);
    // The books must know what these goods cost before some of them leave again.
    await this.sync.run();
    const id = await this.prisma.$transaction((tx) => this.save(tx, user, book, input), { timeout: 120_000 });
    await this.sync.run();
    return this.get(user, id);
  }

  private async save(tx: Tx, user: AuthUser, book: BookView, input: NoteInput) {
    const credit = input.kind === 'CREDIT';
    await lockBooks(tx);
    if (credit) await tx.$queryRaw`SELECT id FROM "Sale" WHERE id = ${input.documentId}::uuid FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM "Purchase" WHERE id = ${input.documentId}::uuid FOR UPDATE`;
    const d = await this.load(tx, input.kind, input.documentId);
    await assertOpen(tx, [book.id], input.date);
    if (d.cancelled) throw new ConflictException('This order is cancelled');
    if (credit && !d.invoice) throw new ConflictException('A credit note corrects an invoice. Create the invoice for this order first.');
    if (input.date < d.date) throw new BadRequestException(`The date is before the ${credit ? 'invoice' : 'purchase'} (${d.date})`);

    const items: NoteItem[] = [];
    const moves: { variantId: string; quantity: number }[] = [];
    if (new Set(input.items.map((i) => i.itemId)).size !== input.items.length) throw new BadRequestException('An item is listed twice');
    for (const i of input.items) {
      const line = d.lines.find((l) => l.id === i.itemId);
      if (!line) throw new BadRequestException('An item is not on this document');
      if (i.quantity > line.left) throw new ConflictException(`Only ${line.left} of ${line.sku} can still go back`);
      // The last pieces take what is left of the line, so parts always add up to the whole.
      const value = i.quantity === line.left ? line.amountLeft : round2((line.amount * i.quantity) / line.quantity);
      items.push({ itemId: line.id, sku: line.sku, name: line.name, quantity: i.quantity, amount: value, restock: i.restock });
      if (i.restock) moves.push({ variantId: line.variantId, quantity: i.quantity });
    }
    const total = sum([...items.map((i) => i.amount), input.otherAmount]);
    if (total <= 0) throw new BadRequestException('Choose the items going back, or enter an amount');
    if (total > round2(d.total - d.noted)) throw new ConflictException(`Only ₹${round2(d.total - d.noted)} is left on ${d.number}`);

    const tax = credit ? await this.saleTax(tx, input.documentId, total) : await this.purchaseTax(tx, input.documentId, total);
    const fy = financialYear(new Date(`${input.date}T00:00:00+05:30`));
    const seq = await nextCounter(tx, `note:${credit ? 'credit' : 'debit'}:${book.key}:${fy}`);
    const number = `${credit ? 'CN' : 'DN'}/${fy}/${String(seq).padStart(5, '0')}`;
    const applied = round2(Math.min(total, Math.max(0, d.total - d.paid)));
    const note = await tx.accountingNote.create({
      data: {
        bookId: book.id,
        kind: input.kind,
        number,
        date: new Date(input.date),
        ...(credit ? { saleId: d.id } : { purchaseId: d.id }),
        reason: input.reason,
        items: items as unknown as Prisma.InputJsonArray,
        otherAmount: input.otherAmount,
        ...tax,
        total,
        applied,
        createdBy: user.name,
      },
    });
    if (moves.length)
      await this.inventory.moveMany(tx, credit ? 'in' : 'out', moves, {
        type: 'RETURN',
        noteId: note.id,
        ...(credit ? { saleId: d.id } : { purchaseId: d.id }),
        note: `${credit ? 'Credit' : 'Debit'} note ${number}`,
        createdById: user.id,
      });
    const paid = round2(d.paid + applied);
    if (applied > 0) {
      await tx.payment.create({
        data: {
          companyId: d.companyId,
          ...(credit ? { saleId: d.id } : { purchaseId: d.id }),
          amount: applied,
          method: 'NOTE',
          reference: number,
          notes: input.reason,
        },
      });
      const data = { amountPaid: paid, paymentStatus: paymentStatusFor(d.total, paid) };
      if (credit) await tx.sale.update({ where: { id: d.id }, data });
      else await tx.purchase.update({ where: { id: d.id }, data });
    }
    if (credit) {
      const sale = await tx.sale.findUniqueOrThrow({ where: { id: d.id }, select: { status: true } });
      await tx.saleEvent.create({
        data: { saleId: d.id, status: sale.status, userId: user.id, note: `Credit note ${number} for ₹${total}: ${input.reason}` },
      });
      const goods = sum(items.map((i) => i.amount));
      const itemsTotal = sum(d.lines.map((l) => l.amount));
      if (goods && itemsTotal) await this.affiliates.reduceForReturn(tx, d.id, goods / itemsTotal, number);
      await this.affiliates.syncSale(tx, d.id);
    }
    return note.id;
  }

  /** A part of the invoice's tax, at the invoice's own rate. */
  private async saleTax(tx: Tx, saleId: string, total: number) {
    const inv = await tx.invoice.findUniqueOrThrow({ where: { saleId } });
    const rate = Number(inv.taxRate);
    const taxableValue = rate > 0 ? round2((total * 100) / (100 + rate)) : total;
    const tax = round2(total - taxableValue);
    const isGst = Number(inv.cgst) + Number(inv.sgst) + Number(inv.igst) > 0;
    return {
      taxRate: rate,
      interState: inv.interState,
      taxableValue,
      ...(isGst ? gstHeads(tax, inv.interState) : { cgst: 0, sgst: 0, igst: 0 }),
      otherTax: isGst ? 0 : tax,
    };
  }

  private async purchaseTax(tx: Tx, purchaseId: string, total: number) {
    const p = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId } });
    const g = p.gstCompanyId ? billGst(total, p.gstMode === 'NONE' ? 'NONE' : 'INCLUDED', Number(p.gstRate)) : { net: total, tax: 0 };
    return { taxRate: g.tax ? p.gstRate : 0, interState: p.gstInterState, taxableValue: g.net, ...gstHeads(g.tax, p.gstInterState) };
  }

  async get(user: AuthUser, id: string) {
    const books = await this.access.read(user, 'all');
    const x = await this.prisma.accountingNote.findFirst({ where: { id, bookId: { in: books.map((b) => b.id) } }, include });
    if (!x) throw new NotFoundException('Note not found');
    const company = await this.prisma.company.findFirst({
      where: { book: { id: x.bookId } },
      select: { name: true, legalName: true, gstin: true, address: true, state: true, phone: true, email: true },
    });
    return { ...(await this.view(books, [x]))[0], company, billTo: x.sale?.invoice?.billTo ?? null };
  }

  async list(user: AuthUser, q: z.infer<typeof noteQuerySchema>) {
    const books = await this.access.read(user, q.book);
    const has = { contains: q.search, mode: 'insensitive' as const };
    const where: Prisma.AccountingNoteWhereInput = {
      bookId: { in: books.map((b) => b.id) },
      kind: q.kind,
      ...(q.search && {
        OR: [
          { number: has },
          { reason: has },
          { sale: { OR: [{ number: has }, { customer: { name: has } }] } },
          { purchase: { OR: [{ number: has }, { supplier: { name: has } }] } },
        ],
      }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.accountingNote.findMany({
        where,
        include,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.accountingNote.count({ where }),
    ]);
    return { items: await this.view(books, rows), total, page: q.page, pageSize: q.pageSize };
  }

  private async view(books: BookView[], rows: Prisma.AccountingNoteGetPayload<{ include: typeof include }>[]) {
    return rows.map(({ sale, purchase, ...x }) => ({
      ...x,
      items: x.items as unknown as NoteItem[],
      date: day(x.date),
      total: Number(x.total),
      applied: Number(x.applied),
      taxableValue: Number(x.taxableValue),
      otherAmount: Number(x.otherAmount),
      taxRate: Number(x.taxRate),
      cgst: Number(x.cgst),
      sgst: Number(x.sgst),
      igst: Number(x.igst),
      otherTax: Number(x.otherTax),
      book: { id: x.bookId, name: books.find((b) => b.id === x.bookId)?.name ?? '' },
      party: sale?.customer?.name ?? purchase?.supplier?.name ?? (sale ? 'Walk-in customer' : 'No vendor'),
      document: {
        id: (sale ?? purchase)!.id,
        number: (sale ?? purchase)!.number,
        invoice: sale?.invoice?.number ?? purchase?.billNumber ?? null,
      },
    }));
  }

  // ───────────────────────── Refunds ─────────────────────────

  /** Orders where the customer has paid more than the order is now worth, less what was already refunded. */
  async refunds(user: AuthUser, bookId?: string) {
    const books = await this.access.read(user, bookId);
    const companyIds = books.flatMap((b) => (b.companyId ? [b.companyId] : []));
    const rows = await this.prisma.sale.findMany({
      where: {
        companyId: { in: companyIds },
        OR: [{ status: 'CANCELLED', amountPaid: { gt: 0 } }, { creditNotes: { some: { isCancellation: false } } }],
      },
      select: refundSelect,
      orderBy: { updatedAt: 'desc' },
    });
    return rows
      .map((s) => ({
        saleId: s.id,
        number: s.number,
        customer: s.customer?.name ?? 'Walk-in customer',
        phone: s.customer?.phone ?? null,
        cancelled: s.status === 'CANCELLED',
        bookId: books.find((b) => b.companyId === s.companyId)!.id,
        amount: refundable(s),
      }))
      .filter((s) => s.amount > 0);
  }

  async refund(user: AuthUser, input: z.infer<typeof refundSchema>) {
    const sale = await this.prisma.sale.findUnique({
      where: { id: input.saleId },
      select: { companyId: true, number: true, customerId: true },
    });
    if (!sale) throw new NotFoundException('Order not found');
    const book = await this.access.write(user, sale.companyId);
    const id = await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      const s = await tx.sale.findUniqueOrThrow({ where: { id: input.saleId }, select: refundSelect });
      const due = refundable(s);
      if (input.amount > due) throw new ConflictException(`Only ₹${due} is owed back on this order`);
      const receivable = await tx.account.findUniqueOrThrow({ where: { key: 'receivable' } });
      return this.vouchers.save(
        tx,
        user,
        book,
        {
          type: 'MONEY_OUT',
          book: book.id,
          date: input.date,
          reference: input.reference,
          notes: `Refund for order ${sale.number}`,
          accountId: input.accountId,
          lines: [{ accountId: receivable.id, amount: input.amount }],
          party: sale.customerId ? { type: 'CUSTOMER', id: sale.customerId } : null,
          gst: { mode: 'NONE', rate: 0, interState: false },
        },
        { saleId: input.saleId },
      );
    });
    return this.vouchers.get(user, id);
  }

  // ───────────────────────── GST on supplier bills ─────────────────────────

  /** Adds or changes the GST on a purchase. GST on top of the item costs raises what is owed on the bill. */
  async setBillGst(user: AuthUser, purchaseId: string, input: z.infer<typeof billGstSchema>) {
    const found = await this.prisma.purchase.findUnique({ where: { id: purchaseId }, select: { companyId: true } });
    if (!found) throw new NotFoundException('Purchase not found');
    const claimant = input.mode === 'NONE' ? null : (input.companyId ?? found.companyId);
    if (input.mode !== 'NONE' && (!claimant || input.rate <= 0))
      throw new BadRequestException(claimant ? 'Enter the GST rate' : 'Choose whose GST number is on this bill');
    const book = await this.access.write(user, found.companyId ?? CENTRAL);
    if (claimant) await this.access.write(user, claimant);
    await this.sync.run();
    await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      await tx.$queryRaw`SELECT id FROM "Purchase" WHERE id = ${purchaseId}::uuid FOR UPDATE`;
      const p = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { notesRaised: true } });
      // The claiming brand gets the credit, and the central books hold the stock whose cost changes.
      const claims = await tx.book.findMany({
        where: {
          OR: [
            { key: CENTRAL },
            ...(claimant ? [{ companyId: claimant }] : []),
            ...(p.gstCompanyId ? [{ companyId: p.gstCompanyId }] : []),
          ],
        },
        select: { id: true },
      });
      const g = billGst(Number(p.subtotal), input.mode, input.rate);
      const taxSame =
        p.gstMode === input.mode && p.gstCompanyId === claimant && p.gstInterState === input.interState && Number(p.gstAmount) === g.tax;
      if (!taxSame) {
        await assertOpen(tx, [book.id, ...claims.map((c) => c.id)], istDay(p.purchaseDate));
        if (p.notesRaised.length) throw new ConflictException('This bill has a debit note, so its GST can no longer change');
      }
      if (g.total < Number(p.amountPaid))
        throw new ConflictException(`₹${Number(p.amountPaid)} is already paid on this bill, more than its new total of ₹${g.total}`);
      const factor = (mode: string, rate: number) => (mode === 'INCLUDED' ? 100 / (100 + rate) : 1);
      await this.revalue(tx, purchaseId, factor(input.mode, input.rate));
      await tx.purchase.update({
        where: { id: purchaseId },
        data: {
          ...(input.billNumber !== undefined && { billNumber: input.billNumber || null }),
          gstMode: input.mode,
          gstRate: input.mode === 'NONE' ? 0 : input.rate,
          gstInterState: input.mode !== 'NONE' && input.interState,
          gstAmount: g.tax,
          gstCompanyId: claimant,
          total: g.total,
          paymentStatus: paymentStatusFor(g.total, Number(p.amountPaid)),
        },
      });
    });
    await this.sync.run();
    return this.prisma.purchase.findUniqueOrThrow({ where: { id: purchaseId } });
  }

  /**
   * GST that can be claimed is not part of what the goods cost. Pieces still in stock take the new cost; for pieces
   * already sold the difference shows as a cost difference on the bill.
   */
  private async revalue(tx: Tx, purchaseId: string, factor: number) {
    const moves = await tx.stockMovement.findMany({
      where: { purchaseId, type: 'PURCHASE', valuation: { isNot: null } },
      include: { valuation: true },
    });
    for (const m of moves) {
      const full = round2(m.quantity * Number(m.unitCost ?? 0) * factor);
      const now = Number(m.valuation!.value);
      if (full === now) continue;
      const s = await tx.stockCost.findUniqueOrThrow({ where: { variantId: m.variantId } });
      const share = Math.min(1, Math.max(0, s.quantity) / m.quantity);
      const change = round2((full - now) * share);
      await tx.stockValuation.update({ where: { movementId: m.id }, data: { value: round2(now + change) } });
      await tx.stockCost.update({ where: { variantId: m.variantId }, data: { value: round2(Number(s.value) + change) } });
    }
  }

  /** Supplier bills with their GST, so the ones without it are easy to find. */
  async bills(user: AuthUser, q: { book?: string; from: string; to: string }) {
    const books = await this.access.read(user, q.book);
    const companyIds = books.flatMap((b) => (b.companyId ? [b.companyId] : []));
    const central = books.some((b) => b.key === CENTRAL);
    const rows = await this.prisma.purchase.findMany({
      where: {
        OR: [
          { companyId: { in: companyIds } },
          { gstCompanyId: { in: companyIds } },
          // A central bill without GST could still be claimed by the brand being looked at.
          { companyId: null, ...(central ? {} : { gstMode: 'NONE' }) },
        ],
        purchaseDate: {
          gte: new Date(`${q.from}T00:00:00+05:30`),
          lt: new Date(new Date(`${q.to}T00:00:00+05:30`).getTime() + 86_400_000),
        },
      },
      include: {
        supplier: { select: { name: true, gstin: true } },
        company: { select: { name: true } },
        gstCompany: { select: { id: true, name: true } },
      },
      orderBy: { purchaseDate: 'desc' },
      take: 1000,
    });
    return rows.map((p) => ({
      id: p.id,
      number: p.number,
      date: istDay(p.purchaseDate),
      company: p.company?.name ?? null,
      companyId: p.companyId,
      supplier: p.supplier,
      billNumber: p.billNumber,
      subtotal: Number(p.subtotal),
      total: Number(p.total),
      gst: {
        mode: p.gstMode,
        rate: Number(p.gstRate),
        interState: p.gstInterState,
        amount: Number(p.gstAmount),
        company: p.gstCompany,
      },
    }));
  }

  /** People and firms to pick from in an entry. */
  async parties(user: AuthUser, type: 'CUSTOMER' | 'SUPPLIER' | 'EMPLOYEE' | 'AFFILIATE', bookId: string | undefined, search?: string) {
    const books = await this.access.read(user, bookId);
    const ids = books.flatMap((b) => (b.companyId ? [b.companyId] : []));
    const name = search ? { contains: search, mode: 'insensitive' as const } : undefined;
    const args = { orderBy: { name: 'asc' as const }, take: 50, select: { id: true, name: true, phone: true } };
    if (type === 'CUSTOMER') return this.prisma.customer.findMany({ where: { companyId: { in: ids }, name }, ...args });
    if (type === 'SUPPLIER')
      return this.prisma.supplier.findMany({ where: { OR: [{ companyId: null }, { companyId: { in: ids } }], name }, ...args });
    if (type === 'EMPLOYEE') return this.prisma.employee.findMany({ where: { companyId: { in: ids }, name }, ...args });
    return this.prisma.affiliate.findMany({ where: { storefront: { companyId: { in: ids } }, name }, ...args });
  }

  /** What each customer, supplier, employee or affiliate owes or is owed, from the books. */
  async balances(user: AuthUser, bookId: string | undefined, type: 'CUSTOMER' | 'SUPPLIER' | 'EMPLOYEE' | 'AFFILIATE') {
    const books = await this.access.read(user, bookId);
    const rows = await this.prisma.journalLine.groupBy({
      by: ['partyId'],
      where: { partyType: type, entry: { bookId: { in: books.map((b) => b.id) } } },
      _sum: { debit: true, credit: true },
    });
    const list = rows
      .map((r) => ({ id: r.partyId!, balance: round2(Number(r._sum.debit ?? 0) - Number(r._sum.credit ?? 0)) }))
      .filter((r) => r.balance);
    const names = await nameParties(
      this.prisma,
      list.map((r) => ({ type, id: r.id })),
    );
    return list
      .map((r) => ({ ...r, name: names.get(partyKey({ type, id: r.id })) ?? 'Removed' }))
      .sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
  }
}

const refundSelect = {
  id: true,
  number: true,
  status: true,
  companyId: true,
  amountPaid: true,
  customer: { select: { name: true, phone: true } },
  payments: { where: { method: 'NOTE' }, select: { amount: true } },
  creditNotes: { where: { isCancellation: false }, select: { total: true, applied: true } },
  refunds: { where: { voidedAt: null }, select: { amount: true } },
} satisfies Prisma.SaleSelect;

function refundable(s: Prisma.SaleGetPayload<{ select: typeof refundSelect }>) {
  const owed =
    s.status === 'CANCELLED'
      ? Number(s.amountPaid) - sum(s.payments.map((p) => Number(p.amount)))
      : sum(s.creditNotes.map((x) => Number(x.total) - Number(x.applied)));
  return round2(owed - sum(s.refunds.map((r) => Number(r.amount))));
}

const include = {
  sale: { select: { id: true, number: true, customer: { select: { name: true } }, invoice: { select: { number: true, billTo: true } } } },
  purchase: { select: { id: true, number: true, billNumber: true, supplier: { select: { name: true } } } },
} satisfies Prisma.AccountingNoteInclude;

/** Lines with what earlier notes have left of them. */
function remaining<T extends { id: string; variantId: string; sku: string; name: string; quantity: number; amount: number }>(
  lines: T[],
  notes: { items: unknown }[],
) {
  const back = new Map<string, { quantity: number; amount: number }>();
  for (const i of notes.flatMap((x) => x.items as NoteItem[])) {
    const cur = back.get(i.itemId) ?? { quantity: 0, amount: 0 };
    back.set(i.itemId, { quantity: cur.quantity + i.quantity, amount: round2(cur.amount + i.amount) });
  }
  return {
    lines: lines.map((l) => ({
      id: l.id,
      variantId: l.variantId,
      sku: l.sku,
      name: l.name,
      quantity: l.quantity,
      amount: l.amount,
      left: l.quantity - (back.get(l.id)?.quantity ?? 0),
      amountLeft: round2(l.amount - (back.get(l.id)?.amount ?? 0)),
    })),
  };
}
