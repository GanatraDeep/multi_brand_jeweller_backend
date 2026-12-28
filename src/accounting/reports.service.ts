import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../common/decorators';
import { round2 } from '../common/money';
import { type AccountType, Prisma } from '../generated/prisma/client';
import { addDays, addMonths, istDay, monthsBetween } from '../payroll/dates';
import { PrismaService } from '../prisma/prisma.service';
import { BooksAccess, type BookView } from './access';
import { type AccountGroup, GROUPS } from './chart';
import { nameParties, partyKey } from './parties';
import type { Party } from './posting';
import { BooksSync } from './sync.service';

const day = (d: Date) => d.toISOString().slice(0, 10);
const sum = (xs: number[]) => round2(xs.reduce((a, b) => a + b, 0));

/** The April a day's financial year started in. */
export const yearOf = (d: string) => Number(d.slice(0, 4)) - (d.slice(5, 7) < '04' ? 1 : 0);
export const yearRange = (y: number) => ({ from: `${y}-04-01`, to: `${y + 1}-03-31` });

interface Balance {
  accountId: string;
  bookId: string;
  /** Debits less credits. */
  amount: number;
}
export interface ReportRow {
  accountId: string | null;
  name: string;
  /** In the direction that is normal for its side of the report. */
  amount: number;
  previous: number;
  byBook: Record<string, number>;
}
export interface ReportSection {
  group: string;
  label: string;
  rows: ReportRow[];
  amount: number;
  previous: number;
  byBook: Record<string, number>;
}

@Injectable()
export class BooksReports {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BooksAccess,
    private readonly sync: BooksSync,
  ) {}

  /** Books in view, after bringing them up to date. */
  async books(user: AuthUser, book: string | undefined) {
    await this.sync.run();
    return this.access.read(user, book);
  }

  private async sums(books: BookView[], from: string | null, to: string): Promise<Balance[]> {
    const rows = await this.prisma.$queryRaw<{ accountId: string; bookId: string; amount: string }[]>`
      SELECT l."accountId", e."bookId", SUM(l.debit - l.credit) AS amount
      FROM "JournalLine" l JOIN "JournalEntry" e ON e.id = l."entryId"
      WHERE e."bookId" = ANY(${books.map((b) => b.id)}::uuid[]) AND e.date <= ${to}::date
        ${from ? Prisma.sql`AND e.date >= ${from}::date` : Prisma.empty}
      GROUP BY 1, 2`;
    return rows.map((r) => ({ ...r, amount: round2(Number(r.amount)) }));
  }

  private async names() {
    const [accounts, books] = await Promise.all([
      this.prisma.account.findMany(),
      this.prisma.book.findMany({ select: { id: true, company: { select: { name: true } } } }),
    ]);
    const owner = new Map(books.map((b) => [b.id, b.company?.name ?? 'Central']));
    return new Map(accounts.map((a) => [a.id, { ...a, owner: a.bookId ? (owner.get(a.bookId) ?? '') : null }]));
  }

  /** Groups balances into report sections. `sign` is -1 where credits are the normal side. */
  private sections(
    groups: AccountGroup[],
    now: Balance[],
    before: Balance[],
    accounts: Awaited<ReturnType<BooksReports['names']>>,
    many: boolean,
    signOf: (group: AccountGroup) => 1 | -1,
  ): ReportSection[] {
    return groups
      .map((group) => {
        const sign = signOf(group);
        const rows = new Map<string, ReportRow>();
        const row = (b: Balance) => {
          const a = accounts.get(b.accountId)!;
          if (a.group !== group) return null;
          const r = rows.get(a.id) ?? {
            accountId: a.id,
            name: many && a.owner ? `${a.name} · ${a.owner}` : a.name,
            amount: 0,
            previous: 0,
            byBook: {},
          };
          rows.set(a.id, r);
          return r;
        };
        for (const b of now) {
          const r = row(b);
          if (!r) continue;
          r.amount = round2(r.amount + sign * b.amount);
          r.byBook[b.bookId] = round2((r.byBook[b.bookId] ?? 0) + sign * b.amount);
        }
        for (const b of before) {
          const r = row(b);
          if (r) r.previous = round2(r.previous + sign * b.amount);
        }
        const list = [...rows.values()]
          .filter((r) => r.amount || r.previous || (many && Object.values(r.byBook).some(Boolean)))
          .sort((a, b) => b.amount - a.amount);
        return { group, label: GROUPS[group].label, rows: list, ...totals(list) };
      })
      .filter((s) => s.rows.length);
  }

  /** Profit and loss for a period, beside the period before it, or the same days last year for a year so far. */
  async profitAndLoss(user: AuthUser, book: string | undefined, from: string, to: string) {
    const books = await this.books(user, book);
    const length = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
    // Whole months compare with whole months, whatever their number of days.
    const months = from.endsWith('-01') && addDays(to, 1).endsWith('-01') ? monthsBetween(from, to).length : 0;
    const lastYear = (d: string) => addDays(`${Number(addDays(d, 1).slice(0, 4)) - 1}${addDays(d, 1).slice(4)}`, -1);
    const previous = from.endsWith('-04-01')
      ? { from: `${Number(from.slice(0, 4)) - 1}-04-01`, to: lastYear(to) }
      : months
        ? { from: `${addMonths(from.slice(0, 7), -months)}-01`, to: addDays(from, -1) }
        : { from: addDays(from, -length), to: addDays(from, -1) };
    const [now, before, accounts] = await Promise.all([
      this.sums(books, from, to),
      this.sums(books, previous.from, previous.to),
      this.names(),
    ]);
    const make = (groups: AccountGroup[], sign: 1 | -1) => this.sections(groups, now, before, accounts, books.length > 1, () => sign);
    const income = make(['SALES'], -1);
    const cost = make(['COGS'], 1);
    const other = make(['OTHER_INCOME'], -1);
    const expenses = make(['STAFF_COST', 'OVERHEAD'], 1);
    const gross = subtract(totals(income), totals(cost));
    const net = subtract(add(gross, totals(other)), totals(expenses));
    return { from, to, previous, books: books.map(brief), income, cost, gross, other, expenses, net };
  }

  /** Assets, liabilities and owner's money on a day. Profit is worked out from the entries, so no year-end posting is needed. */
  async balanceSheet(user: AuthUser, book: string | undefined, date: string) {
    const books = await this.books(user, book);
    const start = yearRange(yearOf(date)).from;
    const [all, year, accounts] = await Promise.all([this.sums(books, null, date), this.sums(books, start, date), this.names()]);
    const many = books.length > 1;
    const inter = [...accounts.values()].find((a) => a.key === 'inter')!.id;
    const owed = sum(all.filter((b) => b.accountId === inter).map((b) => b.amount));
    const names = Object.keys(GROUPS) as AccountGroup[];
    const side = (type: AccountType) => names.filter((g) => GROUPS[g].type === type && (g !== 'INTER' || !(owed > 0 && !many)));
    const assets = this.sections([...side('ASSET'), ...(owed > 0 && !many ? (['INTER'] as const) : [])], all, [], accounts, many, () => 1);
    const liabilities = this.sections(side('LIABILITY'), all, [], accounts, many, () => -1);
    const equity = this.sections(side('EQUITY'), all, [], accounts, many, () => -1);
    const profit = (balances: Balance[], name: string): ReportRow => {
      const r: ReportRow = { accountId: null, name, amount: 0, previous: 0, byBook: {} };
      for (const b of balances) {
        if (!['INCOME', 'EXPENSE'].includes(accounts.get(b.accountId)!.type)) continue;
        r.amount = round2(r.amount - b.amount);
        r.byBook[b.bookId] = round2((r.byBook[b.bookId] ?? 0) - b.amount);
      }
      return r;
    };
    const thisYear = profit(year, 'Profit this financial year');
    const total = profit(all, 'Profit from earlier years');
    const earlier: ReportRow = { ...total, ...subtract(total, thisYear), name: total.name };
    const own = [...equity.flatMap((s) => s.rows), ...[earlier, thisYear].filter((r) => r.amount || Object.values(r.byBook).some(Boolean))];
    const equitySection: ReportSection = { group: 'EQUITY', label: GROUPS.EQUITY.label, rows: own, ...totals(own) };
    const assetTotal = totals(assets);
    const otherSide = add(totals(liabilities), equitySection);
    return {
      date,
      books: books.map(brief),
      assets,
      liabilities,
      equity: equitySection,
      totalAssets: assetTotal,
      totalLiabilities: otherSide,
      difference: round2(assetTotal.amount - otherSide.amount),
    };
  }

  /** Every account with its opening balance, movement and closing balance. Debits and credits must agree. */
  async trialBalance(user: AuthUser, book: string | undefined, from: string, to: string) {
    const books = await this.books(user, book);
    const accounts = await this.names();
    const rows = await this.prisma.$queryRaw<{ accountId: string; opening: string; debit: string; credit: string }[]>`
      SELECT l."accountId",
        COALESCE(SUM(l.debit - l.credit) FILTER (WHERE e.date < ${from}::date), 0) AS opening,
        COALESCE(SUM(l.debit) FILTER (WHERE e.date >= ${from}::date), 0) AS debit,
        COALESCE(SUM(l.credit) FILTER (WHERE e.date >= ${from}::date), 0) AS credit
      FROM "JournalLine" l JOIN "JournalEntry" e ON e.id = l."entryId"
      WHERE e."bookId" = ANY(${books.map((b) => b.id)}::uuid[]) AND e.date <= ${to}::date GROUP BY 1`;
    const order = Object.keys(GROUPS);
    const items = rows
      .map((r) => {
        const a = accounts.get(r.accountId)!;
        const opening = round2(Number(r.opening));
        const debit = round2(Number(r.debit));
        const credit = round2(Number(r.credit));
        return {
          accountId: a.id,
          name: books.length > 1 && a.owner ? `${a.name} · ${a.owner}` : a.name,
          type: a.type,
          group: a.group,
          groupLabel: GROUPS[a.group as AccountGroup]?.label ?? a.group,
          opening,
          debit,
          credit,
          closing: round2(opening + debit - credit),
        };
      })
      .filter((r) => r.opening || r.debit || r.credit)
      .sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group) || a.name.localeCompare(b.name));
    return {
      from,
      to,
      books: books.map(brief),
      items,
      totals: {
        debit: sum(items.map((i) => i.debit)),
        credit: sum(items.map((i) => i.credit)),
        closingDebit: sum(items.map((i) => Math.max(0, i.closing))),
        closingCredit: sum(items.map((i) => Math.max(0, -i.closing))),
      },
    };
  }

  /** One account's or one person's entries with a running balance. */
  async ledger(
    user: AuthUser,
    q: {
      book?: string;
      accountId?: string;
      partyType?: Party['type'];
      partyId?: string;
      from: string;
      to: string;
      page: number;
      pageSize: number;
    },
  ) {
    const books = await this.books(user, q.book);
    if (!q.accountId && !(q.partyType && q.partyId)) throw new BadRequestException('Choose an account or a person');
    const accounts = await this.names();
    const account = q.accountId ? accounts.get(q.accountId) : undefined;
    if (q.accountId && !account) throw new NotFoundException('Account not found');
    const party: Party | null = q.partyType && q.partyId ? { type: q.partyType, id: q.partyId } : null;
    const partyName = party ? (await nameParties(this.prisma, [party])).get(partyKey(party)) : undefined;
    const where = Prisma.sql`e."bookId" = ANY(${books.map((b) => b.id)}::uuid[])
      ${q.accountId ? Prisma.sql`AND l."accountId" = ${q.accountId}::uuid` : Prisma.empty}
      ${party ? Prisma.sql`AND l."partyType" = ${party.type}::"PartyType" AND l."partyId" = ${party.id}::uuid` : Prisma.empty}`;
    const [head] = await this.prisma.$queryRaw<{ opening: string; debit: string; credit: string; count: bigint }[]>`
      SELECT COALESCE(SUM(l.debit - l.credit) FILTER (WHERE e.date < ${q.from}::date), 0) AS opening,
        COALESCE(SUM(l.debit) FILTER (WHERE e.date >= ${q.from}::date), 0) AS debit,
        COALESCE(SUM(l.credit) FILTER (WHERE e.date >= ${q.from}::date), 0) AS credit,
        COUNT(*) FILTER (WHERE e.date >= ${q.from}::date) AS count
      FROM "JournalLine" l JOIN "JournalEntry" e ON e.id = l."entryId" WHERE ${where} AND e.date <= ${q.to}::date`;
    const rows = await this.prisma.$queryRaw<LedgerRow[]>`
      SELECT * FROM (
        SELECT l.id, e.id AS "entryId", e.date, e."createdAt", e."bookId", e.narration, e.reference, e.source, e."sourceId", l."accountId",
          l."partyType", l."partyId", l.memo, l.debit, l.credit,
          SUM(l.debit - l.credit) OVER (ORDER BY e.date, e."createdAt", e.id, l.id) AS running
        FROM "JournalLine" l JOIN "JournalEntry" e ON e.id = l."entryId"
        WHERE ${where} AND e.date >= ${q.from}::date AND e.date <= ${q.to}::date
      ) x ORDER BY x.date, x."createdAt", x."entryId", x.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
    const names = await nameParties(
      this.prisma,
      rows.flatMap((r) => (r.partyType && r.partyId ? [{ type: r.partyType, id: r.partyId }] : [])),
    );
    const opening = round2(Number(head.opening));
    return {
      from: q.from,
      to: q.to,
      title: partyName ?? account?.name ?? '',
      account: account ? { id: account.id, name: account.name, type: account.type, owner: account.owner } : null,
      party: party ? { ...party, name: partyName ?? '' } : null,
      opening,
      debit: round2(Number(head.debit)),
      credit: round2(Number(head.credit)),
      closing: round2(opening + Number(head.debit) - Number(head.credit)),
      total: Number(head.count),
      page: q.page,
      pageSize: q.pageSize,
      items: rows.map((r) => ({
        id: r.id,
        entryId: r.entryId,
        date: day(r.date),
        book: books.find((b) => b.id === r.bookId)!.name,
        narration: r.narration,
        memo: r.memo,
        reference: r.reference,
        source: r.source,
        sourceId: r.sourceId,
        account: accounts.get(r.accountId)!.name,
        party: r.partyType && r.partyId ? (names.get(`${r.partyType}:${r.partyId}`) ?? null) : null,
        debit: Number(r.debit),
        credit: Number(r.credit),
        balance: round2(opening + Number(r.running)),
      })),
    };
  }

  /** Every entry of a period, newest first, with its debits and credits. */
  async dayBook(
    user: AuthUser,
    q: { book?: string; from: string; to: string; source?: string; search?: string; page: number; pageSize: number },
  ) {
    const books = await this.books(user, q.book);
    const has = { contains: q.search, mode: 'insensitive' as const };
    const where: Prisma.JournalEntryWhereInput = {
      bookId: { in: books.map((b) => b.id) },
      date: { gte: new Date(q.from), lte: new Date(q.to) },
      source: q.source || undefined,
      ...(q.search && { OR: [{ narration: has }, { reference: has }] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.journalEntry.findMany({
        where,
        include: { lines: { include: { account: { select: { name: true } } }, orderBy: { debit: 'desc' } } },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.journalEntry.count({ where }),
    ]);
    const names = await nameParties(
      this.prisma,
      rows.flatMap((e) => e.lines.flatMap((l) => (l.partyType && l.partyId ? [{ type: l.partyType, id: l.partyId }] : []))),
    );
    return {
      total,
      page: q.page,
      pageSize: q.pageSize,
      items: rows.map((e) => ({
        id: e.id,
        date: day(e.date),
        book: books.find((b) => b.id === e.bookId)!.name,
        narration: e.narration,
        reference: e.reference,
        source: e.source,
        sourceId: e.sourceId,
        createdBy: e.createdBy,
        amount: sum(e.lines.map((l) => Number(l.debit))),
        lines: e.lines.map((l) => ({
          accountId: l.accountId,
          account: l.account.name,
          party: l.partyType && l.partyId ? (names.get(`${l.partyType}:${l.partyId}`) ?? null) : null,
          memo: l.memo,
          debit: Number(l.debit),
          credit: Number(l.credit),
        })),
      })),
    };
  }

  /** The first page: money, dues, tax, twelve months of profit and what needs attention. */
  async overview(user: AuthUser, book: string | undefined) {
    const books = await this.books(user, book);
    const today = istDay();
    const accounts = await this.names();
    const all = await this.sums(books, null, today);
    const of = (test: (a: NonNullable<ReturnType<typeof accounts.get>>) => boolean) =>
      sum(all.filter((b) => test(accounts.get(b.accountId)!)).map((b) => b.amount));
    const money = [...accounts.values()]
      .filter((a) => a.group === 'MONEY' && a.isActive && books.some((b) => b.id === a.bookId))
      .map((a) => ({
        id: a.id,
        name: a.name,
        book: books.find((b) => b.id === a.bookId)!.name,
        balance: sum(all.filter((b) => b.accountId === a.id).map((b) => b.amount)),
      }));
    const ids = books.map((b) => b.id);
    const first = `${addMonths(today.slice(0, 7), -11)}-01`;
    const months = await this.prisma.$queryRaw<{ month: string; type: AccountType; amount: string }[]>`
      SELECT to_char(e.date, 'YYYY-MM') AS month, a.type::text AS type, SUM(l.credit - l.debit) AS amount
      FROM "JournalLine" l JOIN "JournalEntry" e ON e.id = l."entryId" JOIN "Account" a ON a.id = l."accountId"
      WHERE e."bookId" = ANY(${ids}::uuid[]) AND a.type IN ('INCOME', 'EXPENSE') AND e.date >= ${first}::date AND e.date <= ${today}::date
      GROUP BY 1, 2`;
    const month = (m: string, type: AccountType) => round2(Number(months.find((x) => x.month === m && x.type === type)?.amount ?? 0));
    const companyIds = books.flatMap((b) => (b.companyId ? [b.companyId] : []));
    const [openBank, uninvoiced, billsWithoutGst] = await Promise.all([
      this.prisma.bankLine.count({ where: { matches: { none: {} }, account: { bookId: { in: ids } } } }),
      this.prisma.sale.count({ where: { companyId: { in: companyIds }, status: { not: 'CANCELLED' }, invoice: null } }),
      this.prisma.purchase.count({ where: { companyId: { in: companyIds }, gstMode: 'NONE', supplier: { gstin: { not: null } } } }),
    ]);
    return {
      books: books.map(brief),
      money,
      totals: {
        money: sum(money.map((m) => m.balance)),
        receivable: of((a) => a.key === 'receivable'),
        payable: -of((a) => a.group === 'PAYABLE'),
        stock: of((a) => a.group === 'STOCK'),
        tax: -of((a) => a.group === 'TAX' || a.group === 'TAX_CREDIT'),
      },
      months: monthsBetween(first, today).map((m) => {
        const income = month(m, 'INCOME');
        const expenses = round2(-month(m, 'EXPENSE'));
        return { month: m, income, expenses, profit: round2(income - expenses) };
      }),
      attention: { suspense: of((a) => a.key === 'suspense'), openBank, uninvoiced, billsWithoutGst },
    };
  }
}

interface LedgerRow {
  id: string;
  entryId: string;
  date: Date;
  bookId: string;
  narration: string;
  reference: string | null;
  source: string;
  sourceId: string;
  accountId: string;
  partyType: Party['type'] | null;
  partyId: string | null;
  memo: string | null;
  debit: string;
  credit: string;
  running: string;
}

type Totals = Pick<ReportRow, 'amount' | 'previous' | 'byBook'>;
const brief = (b: BookView) => ({ id: b.id, name: b.name });

function add(a: Totals, b: Totals, sign = 1): Totals {
  const byBook: Record<string, number> = { ...a.byBook };
  for (const [k, v] of Object.entries(b.byBook)) byBook[k] = round2((byBook[k] ?? 0) + sign * v);
  return { amount: round2(a.amount + sign * b.amount), previous: round2(a.previous + sign * b.previous), byBook };
}
const subtract = (a: Totals, b: Totals) => add(a, b, -1);
const totals = (rows: Totals[]) => rows.reduce<Totals>((t, r) => add(t, r), { amount: 0, previous: 0, byBook: {} });
