import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import type { AuthUser } from '../common/decorators';
import { round2 } from '../common/money';
import { Prisma } from '../generated/prisma/client';
import { addDays, istDay } from '../payroll/dates';
import { PrismaService } from '../prisma/prisma.service';
import { BooksAccess } from './access';
import { lockBooks } from './posting';
import { readStatement } from './statement';
import { BooksSync } from './sync.service';

type Tx = Prisma.TransactionClient;
export const bankQuerySchema = z.object({
  show: z.enum(['open', 'matched', 'all']).default('open'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export const matchSchema = z.object({ lineIds: z.array(z.uuid()).min(1).max(200) });

/** Days a payment may take to reach the statement, or the other way round. */
const NEAR_DAYS = 5;
const day = (d: Date) => d.toISOString().slice(0, 10);
const signed = (l: { debit: unknown; credit: unknown }) => round2(Number(l.debit) - Number(l.credit));
const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
const clean = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

interface Candidate {
  id: string;
  date: string;
  amount: number;
  narration: string;
  reference: string | null;
  source: string;
}

/** Uploaded bank statements, and matching them with the entries in the books. */
@Injectable()
export class BankService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BooksAccess,
    private readonly sync: BooksSync,
  ) {}

  private async account(user: AuthUser, id: string, write = false) {
    const a = await this.prisma.account.findUnique({ where: { id } });
    if (a?.group !== 'MONEY' || !a.bookId) throw new NotFoundException('Bank account not found');
    const [book] = await this.access.read(user, a.bookId);
    if (write && !book.canWrite) throw new ForbiddenException('You can view these books but not change them');
    return { ...a, book };
  }

  /** Adds a statement's transactions, leaving out the ones already uploaded, then matches what is certain. */
  async upload(user: AuthUser, accountId: string, file: { buffer: Buffer; originalname: string }) {
    await this.account(user, accountId, true);
    const { lines, skipped } = await readStatement(file.buffer, file.originalname);
    const batchId = randomUUID();
    const { count } = await this.prisma.bankLine.createMany({
      data: lines.map((l, position) => ({ ...l, date: new Date(l.date), accountId, batchId, position, createdBy: user.name })),
      skipDuplicates: true,
    });
    const matched = count ? (await this.autoMatch(user, accountId)).matched : 0;
    return {
      batchId,
      added: count,
      already: lines.length - count,
      skipped,
      matched,
      from: lines[0].date,
      to: lines[lines.length - 1].date,
    };
  }

  /** Takes an upload back out. Its matches are undone; entries stay in the books. */
  async removeBatch(user: AuthUser, accountId: string, batchId: string) {
    await this.account(user, accountId, true);
    const { count } = await this.prisma.bankLine.deleteMany({ where: { accountId, batchId } });
    if (!count) throw new NotFoundException('This upload was not found');
    return { removed: count };
  }

  private open(db: Tx, accountId: string, from?: string, to?: string) {
    return db.journalLine
      .findMany({
        where: {
          accountId,
          bankLineId: null,
          entry: { date: { gte: from ? new Date(from) : undefined, lte: to ? new Date(to) : undefined } },
        },
        include: { entry: { select: { date: true, narration: true, reference: true, source: true } } },
        orderBy: { entry: { date: 'asc' } },
        take: 20_000,
      })
      .then((rows) => rows.map((l): Candidate => ({ id: l.id, date: day(l.entry.date), amount: signed(l), ...pick(l.entry) })));
  }

  /**
   * Matches statement lines with entries of the same amount: by reference number first, then by the only entry of
   * that amount within a few days. Anything with two possible answers is left for a person.
   */
  async autoMatch(user: AuthUser, accountId: string) {
    await this.account(user, accountId, true);
    await this.sync.run();
    const matched = await this.prisma.$transaction(
      async (tx) => {
        await lockBooks(tx);
        const bank = await tx.bankLine.findMany({
          where: { accountId, matches: { none: {} } },
          orderBy: [{ date: 'asc' }, { position: 'asc' }],
        });
        if (!bank.length) return 0;
        const entries = await this.open(tx, accountId, addDays(day(bank[0].date), -60), addDays(day(bank[bank.length - 1].date), 60));
        const pool = new Map<number, Candidate[]>();
        for (const e of entries) pool.set(e.amount, [...(pool.get(e.amount) ?? []), e]);
        const pairs: [string, string][] = [];
        const taken = new Set<string>();
        const done = new Set<string>();
        const take = (b: (typeof bank)[number], e: Candidate) => {
          pairs.push([e.id, b.id]);
          taken.add(e.id);
          done.add(b.id);
        };
        const free = (amount: number) => (pool.get(amount) ?? []).filter((e) => !taken.has(e.id));
        for (const b of bank) {
          const said = clean(`${b.description} ${b.reference ?? ''}`);
          const byRef = free(Number(b.amount)).filter((e) => clean(e.reference).length >= 5 && said.includes(clean(e.reference)));
          if (byRef.length === 1) take(b, byRef[0]);
        }
        const rest = bank.filter((b) => !done.has(b.id));
        for (const b of rest) {
          const near = (amount: number, date: string) => free(amount).filter((e) => daysApart(e.date, date) <= NEAR_DAYS);
          const options = near(Number(b.amount), day(b.date));
          const rivals = rest.filter(
            (o) => !done.has(o.id) && Number(o.amount) === Number(b.amount) && daysApart(day(o.date), day(b.date)) <= NEAR_DAYS * 2,
          );
          if (options.length === 1 && rivals.length === 1) take(b, options[0]);
        }
        if (pairs.length)
          await tx.$executeRaw`
            UPDATE "JournalLine" l SET "bankLineId" = d.bank FROM unnest(${pairs.map((p) => p[0])}::uuid[], ${pairs.map((p) => p[1])}::uuid[]) AS d(id, bank)
            WHERE l.id = d.id`;
        return pairs.length;
      },
      { timeout: 60_000 },
    );
    return { matched };
  }

  async match(user: AuthUser, bankLineId: string, lineIds: string[]) {
    const found = await this.prisma.bankLine.findUnique({ where: { id: bankLineId } });
    if (!found) throw new NotFoundException('Statement line not found');
    await this.account(user, found.accountId, true);
    await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      const bank = await tx.bankLine.findUniqueOrThrow({ where: { id: bankLineId }, include: { _count: { select: { matches: true } } } });
      if (bank._count.matches) throw new ConflictException('This statement line is already matched');
      const lines = await tx.journalLine.findMany({ where: { id: { in: lineIds }, accountId: bank.accountId, bankLineId: null } });
      if (lines.length !== new Set(lineIds).size)
        throw new ConflictException('Some of these entries are already matched or have changed. Reload and try again.');
      const total = round2(lines.reduce((t, l) => t + signed(l), 0));
      if (total !== Number(bank.amount))
        throw new BadRequestException(`These entries add up to ₹${total}, but the bank line is ₹${Number(bank.amount)}`);
      await tx.journalLine.updateMany({ where: { id: { in: lineIds } }, data: { bankLineId } });
    });
    return { matched: lineIds.length };
  }

  async unmatch(user: AuthUser, bankLineId: string) {
    const bank = await this.prisma.bankLine.findUnique({ where: { id: bankLineId } });
    if (!bank) throw new NotFoundException('Statement line not found');
    await this.account(user, bank.accountId, true);
    await this.prisma.journalLine.updateMany({ where: { bankLineId }, data: { bankLineId: null } });
    return { id: bankLineId };
  }

  /** The statement side of an account, with likely entries for each open line and how far the two sides are apart. */
  async list(user: AuthUser, accountId: string, q: z.infer<typeof bankQuerySchema>) {
    const a = await this.account(user, accountId);
    await this.sync.run();
    const where: Prisma.BankLineWhereInput = {
      accountId,
      ...(q.show === 'open' ? { matches: { none: {} } } : q.show === 'matched' ? { matches: { some: {} } } : {}),
    };
    const [rows, total, openLines, last, first, batches] = await Promise.all([
      this.prisma.bankLine.findMany({
        where,
        orderBy: [{ date: 'desc' }, { position: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: { matches: { include: { entry: { select: { date: true, narration: true, reference: true, source: true } } } } },
      }),
      this.prisma.bankLine.count({ where }),
      this.prisma.bankLine.aggregate({ where: { accountId, matches: { none: {} } }, _sum: { amount: true }, _count: true }),
      this.prisma.bankLine.findFirst({ where: { accountId }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { position: 'desc' }] }),
      this.prisma.bankLine.findFirst({ where: { accountId }, orderBy: [{ date: 'asc' }, { position: 'asc' }] }),
      this.prisma.$queryRaw<{ batchId: string; lines: bigint; from: Date; to: Date; createdBy: string; createdAt: Date }[]>`
        SELECT "batchId", COUNT(*) AS lines, MIN(date) AS from, MAX(date) AS to, MIN("createdBy") AS "createdBy", MIN("createdAt") AS "createdAt"
        FROM "BankLine" WHERE "accountId" = ${accountId}::uuid GROUP BY "batchId" ORDER BY MIN("createdAt") DESC LIMIT 20`,
    ]);
    const until = last ? day(last.date) : istDay();
    const candidates = await this.open(this.prisma, accountId);
    // Entries from before the first statement cleared on statements nobody uploaded, so they are not waiting for one.
    const since = first ? day(first.date) : '';
    const upTo = candidates.filter((c) => c.date >= since && c.date <= until);
    const [book] = await this.prisma.$queryRaw<{ total: string | null }[]>`
      SELECT SUM(l.debit - l.credit) AS total FROM "JournalLine" l JOIN "JournalEntry" e ON e.id = l."entryId"
      WHERE l."accountId" = ${accountId}::uuid AND e.date <= ${until}::date`;
    const bookBalance = round2(Number(book?.total ?? 0));
    const statement = last?.balance === null || last?.balance === undefined ? null : Number(last.balance);
    const openBank = round2(Number(openLines._sum.amount ?? 0));
    const openBooks = round2(upTo.reduce((t, c) => t + c.amount, 0));
    return {
      account: { id: a.id, name: a.name, details: a.details, book: { id: a.book.id, name: a.book.name, canWrite: a.book.canWrite } },
      summary: {
        from: first ? day(first.date) : null,
        until: last ? until : null,
        bookBalance,
        statementBalance: statement,
        openBank: { count: openLines._count, amount: openBank },
        openBooks: { count: upTo.length, amount: openBooks },
        /** What stays unexplained once every open line on both sides is counted: how far apart the two were before the first statement. */
        difference: statement === null ? null : round2(statement - (bookBalance - openBooks + openBank)),
      },
      batches: batches.map((b) => ({ ...b, lines: Number(b.lines), from: day(b.from), to: day(b.to) })),
      items: rows.map(({ matches, ...b }) => {
        const date = day(b.date);
        const amount = Number(b.amount);
        return {
          id: b.id,
          date,
          description: b.description,
          reference: b.reference,
          amount,
          balance: b.balance === null ? null : Number(b.balance),
          matches: matches.map((l): Candidate => ({ id: l.id, date: day(l.entry.date), amount: signed(l), ...pick(l.entry) })),
          suggestions: matches.length
            ? []
            : candidates
                .filter((c) => c.amount === amount && daysApart(c.date, date) <= 45)
                .sort((x, y) => daysApart(x.date, date) - daysApart(y.date, date))
                .slice(0, 5),
        };
      }),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  /** Entries not on any statement yet, to pick from by hand. */
  async openEntries(user: AuthUser, accountId: string, search?: string) {
    await this.account(user, accountId);
    const wanted = search?.trim().toLowerCase();
    const rows = (await this.open(this.prisma, accountId)).reverse();
    return rows
      .filter((r) => !wanted || `${r.narration} ${r.reference ?? ''} ${Math.abs(r.amount)}`.toLowerCase().includes(wanted))
      .slice(0, 200);
  }
}

const pick = (e: { narration: string; reference: string | null; source: string }) => ({
  narration: e.narration,
  reference: e.reference,
  source: e.source,
});
