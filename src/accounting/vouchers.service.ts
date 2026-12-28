import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import type { AuthUser } from '../common/decorators';
import { round2 } from '../common/money';
import { paginate } from '../common/pagination';
import type { Prisma, Voucher } from '../generated/prisma/client';
import { financialYear } from '../invoices/invoices.service';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { assertOpen, BooksAccess, type BookView } from './access';
import { type Chart, readChart } from './chart';
import { billGst, GST_MODES, gstHeads } from './gst';
import { nameParties, partyKey } from './parties';
import { lockBooks, type Party, type PostLine, post } from './posting';

type Tx = Prisma.TransactionClient;
export const daySchema = z.iso.date('Use a date like 2026-12-31');
const money = z.number().positive().max(100_000_000_000).multipleOf(0.01);
const party = z.object({ type: z.enum(['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'AFFILIATE']), id: z.uuid() });
const memo = z.string().trim().max(200).optional();
const common = {
  book: z.string().min(1),
  date: daySchema,
  reference: z.string().trim().max(100).optional(),
  notes: z.string().trim().max(1000).optional(),
  /** Statement line this explains; it is matched straight away. */
  bankLineId: z.uuid().optional(),
};
const amountLine = z.object({ accountId: z.uuid(), amount: money, memo });
const journalLine = z.object({
  accountId: z.uuid(),
  /** Positive is a debit, negative a credit. */
  amount: z.number().min(-100_000_000_000).max(100_000_000_000).multipleOf(0.01),
  party: party.nullable().optional(),
  memo,
});

export const voucherSchema = z.discriminatedUnion('type', [
  z.object({
    ...common,
    type: z.literal('MONEY_OUT'),
    /** Null: not paid yet. */
    accountId: z.uuid().nullable(),
    lines: z.array(amountLine).min(1).max(50),
    party: party.nullable().optional(),
    /** A supplier typed in for the first time. */
    supplierName: z.string().trim().max(200).optional(),
    gst: z
      .object({ mode: z.enum(GST_MODES), rate: z.number().min(0).max(40), interState: z.boolean() })
      .default({ mode: 'NONE', rate: 0, interState: false }),
  }),
  z.object({
    ...common,
    type: z.literal('MONEY_IN'),
    accountId: z.uuid(),
    lines: z.array(amountLine).min(1).max(50),
    party: party.nullable().optional(),
  }),
  z.object({
    ...common,
    type: z.literal('TRANSFER'),
    accountId: z.uuid(),
    toAccountId: z.uuid(),
    /** What left the first account. */
    amount: money,
    /** Kept on the way, e.g. by a payment gateway. */
    fee: z.number().min(0).multipleOf(0.01).default(0),
  }),
  z.object({ ...common, type: z.literal('JOURNAL'), lines: z.array(journalLine).min(2).max(200) }),
  z.object({ ...common, type: z.literal('OPENING'), lines: z.array(journalLine).max(500) }),
]);
export type VoucherInput = z.infer<typeof voucherSchema>;

export const settleSchema = z.object({
  accountId: z.uuid(),
  amount: money,
  date: daySchema,
  reference: z.string().trim().max(100).optional(),
  bankLineId: z.uuid().optional(),
});

export const voucherQuerySchema = z.object({
  book: z.string().optional(),
  type: z.string().optional(),
  from: daySchema.optional(),
  to: daySchema.optional(),
  search: z.string().trim().max(100).optional(),
  accountId: z.uuid().optional(),
  unpaid: z.stringbool().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const PREFIX = { MONEY_OUT: 'EXP', MONEY_IN: 'INC', TRANSFER: 'TRF', JOURNAL: 'JV', OPENING: 'OPN' } as const;
const sum = (xs: number[]) => round2(xs.reduce((a, b) => a + b, 0));
const day = (d: Date) => d.toISOString().slice(0, 10);

/** Extra facts kept with a voucher that people do not type. */
interface Links {
  settlesId?: string;
  saleId?: string;
  /** Set on the entry that closes a GST period, e.g. "2026-11-01:2026-11-30". */
  gstPeriod?: string;
}

@Injectable()
export class VouchersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BooksAccess,
  ) {}

  async create(user: AuthUser, input: VoucherInput) {
    const book = await this.access.write(user, input.book);
    const id = await this.prisma.$transaction((tx) => this.save(tx, user, book, input));
    return this.get(user, id);
  }

  async update(user: AuthUser, id: string, input: VoucherInput) {
    const old = await this.owned(user, id);
    if (old.settlesId || old.saleId || (old.data as unknown as Links).gstPeriod)
      throw new ConflictException('This entry belongs to another record. Delete it and record it again.');
    const book = await this.access.write(user, input.book);
    if (book.id !== old.bookId) throw new BadRequestException('An entry cannot move to other books. Delete it and add it there.');
    if (input.type !== old.type) throw new BadRequestException('The kind of entry cannot change');
    await this.prisma.$transaction((tx) => this.save(tx, user, book, input, {}, old));
    return this.get(user, id);
  }

  /** Saves a voucher and its entry. Runs in the caller's transaction, so nothing is half recorded. */
  async save(tx: Tx, user: AuthUser, book: BookView, input: VoucherInput, links: Links = {}, old?: Voucher) {
    await lockBooks(tx);
    const chart = await readChart(tx);
    const used = 'lines' in input ? input.lines.map((l) => l.accountId) : [];
    const own = 'accountId' in input && input.accountId ? [input.accountId] : [];
    const to = input.type === 'TRANSFER' ? [input.toAccountId] : [];
    const accounts = new Map((await tx.account.findMany({ where: { id: { in: [...used, ...own, ...to] } } })).map((a) => [a.id, a]));
    const need = (id: string) => {
      const a = accounts.get(id);
      if (!a) throw new BadRequestException('Choose an account from the list');
      if (!a.isActive && !old) throw new BadRequestException(`${a.name} is switched off`);
      return a;
    };
    for (const id of used) {
      const a = need(id);
      if (a.bookId && a.bookId !== book.id) throw new BadRequestException(`${a.name} belongs to another brand. Use a transfer instead.`);
      if (a.key === 'inter') throw new BadRequestException(`${a.name} is kept by the software. Use a transfer between brands instead.`);
    }
    for (const id of [...own, ...to]) if (need(id).group !== 'MONEY') throw new BadRequestException('Choose a cash or bank account');
    if (own[0] && need(own[0]).bookId !== book.id) throw new BadRequestException('This cash or bank account belongs to another brand');
    const toBook = to[0] ? need(to[0]).bookId! : book.id;
    if (toBook !== book.id) {
      const target = (await this.access.list(user)).find((b) => b.id === toBook);
      if (!target?.canWrite) throw new BadRequestException('You cannot add entries to the other brand');
    }
    await assertOpen(tx, [book.id, toBook], input.date, ...(old ? [day(old.date)] : []));

    let who: Party | null = 'party' in input ? (input.party ?? null) : null;
    if (input.type === 'MONEY_OUT' && !who && input.supplierName)
      who = { type: 'SUPPLIER', id: await supplierByName(tx, book, input.supplierName) };
    const parties = [who, ...('lines' in input ? input.lines.map((l) => ('party' in l ? (l.party ?? null) : null)) : [])].filter(
      (p) => p !== null,
    );
    const names = await nameParties(tx, parties);
    for (const p of parties) if (!names.has(partyKey(p))) throw new BadRequestException('This person or firm was not found');

    if (input.type === 'OPENING') {
      const other = await tx.voucher.findFirst({ where: { bookId: book.id, type: 'OPENING', voidedAt: null, id: { not: old?.id } } });
      if (other) throw new ConflictException('These books already have opening balances. Change those instead.');
    }
    const { lines, amount } = build(chart, book.id, input, who);

    if (old) {
      const paid = await tx.voucher.findMany({ where: { settlesId: old.id, voidedAt: null } });
      if (paid.length && ('accountId' in input ? input.accountId : null))
        throw new ConflictException('This expense already has payments recorded');
      const done = sum(paid.map((p) => Number(p.amount)));
      if (done > amount) throw new ConflictException(`₹${done} is already paid on this expense, so it cannot be less`);
      if (paid.length && partyKey(who) !== partyKey(old.partyType ? { type: old.partyType, id: old.partyId! } : null))
        throw new ConflictException('This expense already has payments, so the supplier cannot change');
    }
    const { book: _b, date, reference, notes, bankLineId, ...data } = input;
    const fields = {
      date: new Date(date),
      amount,
      accountId: own[0] ?? null,
      partyType: who?.type ?? null,
      partyId: who?.id ?? null,
      reference: reference || null,
      notes: notes || null,
      data: { ...data, ...(links.gstPeriod && { gstPeriod: links.gstPeriod }) } as unknown as Prisma.InputJsonObject,
    };
    let saved: Voucher;
    if (old) saved = await tx.voucher.update({ where: { id: old.id }, data: fields });
    else {
      const fy = financialYear(new Date(`${date}T00:00:00+05:30`));
      const seq = await nextCounter(tx, `voucher:${input.type}:${book.key}:${fy}`);
      saved = await tx.voucher.create({
        data: {
          ...fields,
          bookId: book.id,
          type: input.type,
          number: `${PREFIX[input.type]}/${fy}/${String(seq).padStart(4, '0')}`,
          settlesId: links.settlesId,
          saleId: links.saleId,
          createdBy: user.name,
        },
      });
    }
    const what = 'lines' in input ? [...new Set(input.lines.map((l) => need(l.accountId).name))].slice(0, 3).join(', ') : '';
    const narration =
      notes ||
      {
        MONEY_OUT: `${what}${who ? `: ${names.get(partyKey(who))}` : ''}`,
        MONEY_IN: `${what}${who ? `: ${names.get(partyKey(who))}` : ''}`,
        TRANSFER: `Transfer from ${own[0] ? need(own[0]).name : ''} to ${to[0] ? need(to[0]).name : ''}`,
        JOURNAL: `Journal entry: ${what}`,
        OPENING: 'Opening balances',
      }[input.type];
    await post(tx, chart, [
      {
        key: `voucher:${saved.id}`,
        source: 'voucher',
        sourceId: saved.id,
        date,
        narration: `${saved.number} ${narration}`,
        reference: reference || null,
        createdBy: saved.createdBy,
        lines,
      },
    ]);
    if (bankLineId) await matchVoucher(tx, saved.id, bankLineId);
    return saved.id;
  }

  /** Pays all or part of an expense that was entered as unpaid. */
  async settle(user: AuthUser, id: string, input: z.infer<typeof settleSchema>) {
    const v = await this.owned(user, id);
    const book = await this.access.write(user, v.bookId);
    if (v.type !== 'MONEY_OUT' || v.accountId) throw new ConflictException('This expense is already paid');
    await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      const paid = await tx.voucher.aggregate({ where: { settlesId: id, voidedAt: null }, _sum: { amount: true } });
      const due = round2(Number(v.amount) - Number(paid._sum.amount ?? 0));
      if (input.amount > due) throw new ConflictException(`Only ₹${due} is still unpaid`);
      const unpaid = await tx.account.findUniqueOrThrow({ where: { key: 'expenses_payable' } });
      await this.save(
        tx,
        user,
        book,
        {
          type: 'MONEY_OUT',
          book: book.id,
          date: input.date,
          reference: input.reference,
          notes: `Payment of ${v.number}`,
          accountId: input.accountId,
          bankLineId: input.bankLineId,
          lines: [{ accountId: unpaid.id, amount: input.amount }],
          party: v.partyType ? { type: v.partyType, id: v.partyId! } : null,
          gst: { mode: 'NONE', rate: 0, interState: false },
        },
        { settlesId: id },
      );
    });
    return this.get(user, id);
  }

  /** Takes an entry out of the books. The record stays, marked with who removed it. */
  async void(user: AuthUser, id: string) {
    const v = await this.owned(user, id);
    if (v.voidedAt) throw new ConflictException('This entry is already deleted');
    await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      const chart = await readChart(tx);
      const entries = await tx.journalEntry.findMany({ where: { key: `voucher:${id}` }, select: { bookId: true } });
      await assertOpen(tx, [v.bookId, ...entries.map((e) => e.bookId)], day(v.date));
      if (await tx.voucher.count({ where: { settlesId: id, voidedAt: null } }))
        throw new ConflictException('Delete the payments of this expense first');
      await tx.voucher.update({ where: { id }, data: { voidedAt: new Date(), voidedBy: user.name } });
      await post(tx, chart, [{ key: `voucher:${id}`, source: 'voucher', sourceId: id, date: day(v.date), narration: '', lines: [] }]);
    });
    return { id };
  }

  private async owned(user: AuthUser, id: string) {
    const v = await this.prisma.voucher.findUnique({ where: { id } });
    if (!v) throw new NotFoundException('Entry not found');
    await this.access.write(user, v.bookId);
    if (v.voidedAt) throw new ConflictException('This entry was deleted');
    return v;
  }

  async get(user: AuthUser, id: string) {
    const books = await this.access.read(user, 'all');
    const v = await this.prisma.voucher.findFirst({ where: { id, bookId: { in: books.map((b) => b.id) } }, include });
    if (!v) throw new NotFoundException('Entry not found');
    return (await this.view(books, [v]))[0];
  }

  async list(user: AuthUser, q: z.infer<typeof voucherQuerySchema>) {
    const books = await this.access.read(user, q.book);
    const types = q.type?.split(',').filter((t): t is Voucher['type'] => t in PREFIX);
    const where: Prisma.VoucherWhereInput = {
      bookId: { in: books.map((b) => b.id) },
      voidedAt: null,
      ...(types?.length && { type: { in: types } }),
      ...((q.from || q.to) && { date: { gte: q.from ? new Date(q.from) : undefined, lte: q.to ? new Date(q.to) : undefined } }),
      ...(q.unpaid && { type: 'MONEY_OUT' as const, accountId: null }),
      ...(q.accountId && { data: { path: ['lines'], array_contains: [{ accountId: q.accountId }] } }),
      ...(q.search && {
        OR: [
          { number: { contains: q.search, mode: 'insensitive' } },
          { reference: { contains: q.search, mode: 'insensitive' } },
          { notes: { contains: q.search, mode: 'insensitive' } },
          {
            partyId: {
              in: (
                await this.prisma.supplier.findMany({ where: { name: { contains: q.search, mode: 'insensitive' } }, select: { id: true } })
              ).map((s) => s.id),
            },
          },
        ],
      }),
    };
    const order = [{ date: 'desc' as const }, { createdAt: 'desc' as const }];
    if (q.unpaid) {
      // What is left on each decides whether it is unpaid, so the filter runs after adding up its payments.
      const all = await this.view(books, await this.prisma.voucher.findMany({ where, include, orderBy: order }));
      const open = all.filter((v) => v.due > 0);
      const start = (q.page - 1) * q.pageSize;
      return {
        items: open.slice(start, start + q.pageSize),
        total: open.length,
        page: q.page,
        pageSize: q.pageSize,
        amount: sum(open.map((v) => v.due)),
      };
    }
    const [items, total, amount] = await Promise.all([
      this.prisma.voucher.findMany({ where, include, orderBy: order, ...paginate(q.page, q.pageSize) }),
      this.prisma.voucher.count({ where }),
      this.prisma.voucher.aggregate({ where, _sum: { amount: true } }),
    ]);
    return { items: await this.view(books, items), total, page: q.page, pageSize: q.pageSize, amount: Number(amount._sum.amount ?? 0) };
  }

  private async view(books: BookView[], rows: Prisma.VoucherGetPayload<{ include: typeof include }>[]) {
    const names = await nameParties(
      this.prisma,
      rows.flatMap((v) => [
        ...(v.partyType && v.partyId ? [{ type: v.partyType, id: v.partyId }] : []),
        ...linesOf(v).flatMap((l) => (l.party ? [l.party] : [])),
      ]),
    );
    return rows.map(({ payments, partyType, partyId, ...v }) => {
      const paid = sum(payments.map((p) => Number(p.amount)));
      const who = partyType && partyId ? { type: partyType, id: partyId } : null;
      return {
        ...v,
        data: {
          ...(v.data as Prisma.JsonObject),
          lines: linesOf(v).map((l) => ({ ...l, party: l.party && { ...l.party, name: names.get(partyKey(l.party)) ?? '' } })),
        },
        date: day(v.date),
        amount: Number(v.amount),
        book: { id: v.bookId, name: books.find((b) => b.id === v.bookId)?.name ?? '' },
        party: who && { ...who, name: names.get(partyKey(who)) ?? '' },
        payments: payments.map((p) => ({ ...p, amount: Number(p.amount), date: day(p.date) })),
        due: v.type === 'MONEY_OUT' && !v.accountId ? round2(Number(v.amount) - paid) : 0,
      };
    });
  }
}

const linesOf = (v: { data: Prisma.JsonValue }) =>
  (v.data as unknown as { lines?: { accountId: string; amount: number; memo?: string; party?: Party | null }[] }).lines ?? [];

const include = {
  payments: { where: { voidedAt: null }, select: { id: true, number: true, date: true, amount: true, reference: true } },
} satisfies Prisma.VoucherInclude;

/** The debits and credits of a voucher, positive for debits. */
function build(chart: Chart, bookId: string, input: VoucherInput, who: Party | null): { lines: PostLine[]; amount: number } {
  const acc = chart.account;
  /** Dues are kept per person, so a payment against them carries the name. */
  const withParty = (accountId: string) =>
    (['receivable', 'payable', 'expenses_payable', 'salaries_payable', 'affiliates_payable', 'staff_advances'] as const).some(
      (k) => acc(k) === accountId,
    )
      ? who
      : null;
  if (input.type === 'MONEY_OUT') {
    const { mode, rate, interState } = input.gst;
    const typed = sum(input.lines.map((l) => l.amount));
    const g = billGst(typed, mode, rate);
    if (g.tax && !chart.byId(bookId).companyId)
      throw new BadRequestException('The central books have no GST number. Choose the brand that claims the GST.');
    let left = g.net;
    const lines = input.lines.map((l, i): PostLine => {
      const amount = i === input.lines.length - 1 ? left : round2((l.amount * g.net) / typed);
      left = round2(left - amount);
      return { bookId, accountId: l.accountId, amount, memo: l.memo, party: withParty(l.accountId) };
    });
    const heads = gstHeads(g.tax, interState);
    for (const k of ['cgst', 'sgst', 'igst'] as const)
      if (heads[k]) lines.push({ bookId, accountId: acc(`gst_in_${k}`), amount: heads[k] });
    lines.push(
      input.accountId
        ? { bookId, accountId: input.accountId, amount: -g.total }
        : { bookId, accountId: acc('expenses_payable'), amount: -g.total, party: who },
    );
    return { lines, amount: g.total };
  }
  if (input.type === 'MONEY_IN') {
    const amount = sum(input.lines.map((l) => l.amount));
    return {
      amount,
      lines: [
        { bookId, accountId: input.accountId, amount },
        ...input.lines.map(
          (l): PostLine => ({ bookId, accountId: l.accountId, amount: -l.amount, memo: l.memo, party: withParty(l.accountId) }),
        ),
      ],
    };
  }
  if (input.type === 'TRANSFER') {
    if (input.accountId === input.toAccountId) throw new BadRequestException('Choose two different accounts');
    if (input.fee >= input.amount) throw new BadRequestException('The charge must be less than the amount');
    return {
      amount: input.amount,
      lines: [
        { bookId, accountId: input.accountId, amount: -input.amount },
        { bookId: chart.bookOfAccount.get(input.toAccountId)!, accountId: input.toAccountId, amount: round2(input.amount - input.fee) },
        { bookId, accountId: acc('gateway_charges'), amount: input.fee },
      ],
    };
  }
  const lines = input.lines.map((l): PostLine => ({ bookId, accountId: l.accountId, amount: l.amount, party: l.party, memo: l.memo }));
  const off = sum(lines.map((l) => l.amount));
  if (input.type === 'OPENING') lines.push({ bookId, accountId: acc('opening'), amount: -off });
  else if (off) throw new BadRequestException(`Debits and credits differ by ₹${Math.abs(off)}. They must be equal.`);
  if (input.type === 'JOURNAL' && !lines.some((l) => l.amount)) throw new BadRequestException('Enter an amount');
  return { lines, amount: sum(lines.filter((l) => l.amount > 0).map((l) => l.amount)) };
}

async function supplierByName(tx: Tx, book: BookView, name: string) {
  const found = await tx.supplier.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, OR: [{ companyId: null }, { companyId: book.companyId }] },
    orderBy: { updatedAt: 'desc' },
  });
  return (found ?? (await tx.supplier.create({ data: { name, companyId: book.companyId } }))).id;
}

/** Ties the voucher's movement on the statement's account to the statement line it was made from. */
async function matchVoucher(tx: Tx, voucherId: string, bankLineId: string) {
  const bank = await tx.bankLine.findUnique({ where: { id: bankLineId }, include: { _count: { select: { matches: true } } } });
  if (!bank) throw new NotFoundException('Statement line not found');
  if (bank._count.matches) throw new ConflictException('This statement line is already matched');
  const lines = await tx.journalLine.findMany({ where: { entry: { key: `voucher:${voucherId}` }, accountId: bank.accountId } });
  const line = lines.find((l) => round2(Number(l.debit) - Number(l.credit)) === Number(bank.amount));
  if (!line) throw new BadRequestException(`The entry must move exactly ₹${Math.abs(Number(bank.amount))} on this bank account`);
  await tx.journalLine.update({ where: { id: line.id }, data: { bankLineId } });
}
