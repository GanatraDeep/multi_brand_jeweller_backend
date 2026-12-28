import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import type { AuthUser } from '../common/decorators';
import { patchSchema } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { addDays, istDay } from '../payroll/dates';
import { PrismaService } from '../prisma/prisma.service';
import { BooksAccess } from './access';
import { GROUPS, METHOD_KEYS, OWN_ACCOUNTS, readChart, SHARED_ACCOUNTS } from './chart';
import { lockBooks } from './posting';
import { BooksReports, yearOf, yearRange } from './reports.service';
import { BooksSync } from './sync.service';
import { daySchema } from './vouchers.service';

/** Groups people may add accounts to; the rest are filled by the software. */
const OPEN_GROUPS = [
  'MONEY',
  'FIXED_ASSET',
  'OTHER_ASSET',
  'TAX',
  'LOAN',
  'OTHER_LIABILITY',
  'EQUITY',
  'OTHER_INCOME',
  'COGS',
  'STAFF_COST',
  'OVERHEAD',
] as const;

export const accountSchema = z.object({
  name: z.string().trim().min(1).max(80),
  group: z.enum(OPEN_GROUPS),
  /** Whose cash or bank account it is. */
  book: z.string().optional(),
  details: z.string().trim().max(300).nullable().optional(),
});
export const accountPatchSchema = patchSchema(accountSchema.pick({ name: true, details: true })).extend({
  isActive: z.boolean().optional(),
});
export const methodsSchema = z.object({
  methods: z.partialRecord(z.enum(METHOD_KEYS), z.uuid()),
  /** Also move payments already recorded. */
  applyToPast: z.boolean().default(false),
});
export const lockSchema = z.object({ book: z.string(), date: daySchema.nullable() });
export const yearSchema = z.object({ book: z.string(), year: z.number().int().min(2000).max(2100) });

/** Accounts, payment-method accounts, locks and financial years. */
@Injectable()
export class BooksSettings {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BooksAccess,
    private readonly sync: BooksSync,
    private readonly reports: BooksReports,
  ) {}

  /** Everything the accounting pages need to know first. */
  async setup(user: AuthUser) {
    if (!(await this.prisma.book.count())) await this.sync.run();
    let books = await this.access.list(user);
    // A company added since the last run has no books yet.
    const companies = await this.prisma.company.count();
    if ((await this.prisma.book.count()) <= companies) {
      await this.sync.run();
      books = await this.access.list(user);
    }
    if (!books.length) return { books: [], accounts: [], groups: [], methods: {}, today: istDay() };
    const ids = books.map((b) => b.id);
    const [accounts, chart] = await Promise.all([
      this.prisma.account.findMany({
        where: { OR: [{ bookId: null }, { bookId: { in: ids } }] },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          key: true,
          name: true,
          type: true,
          group: true,
          bookId: true,
          details: true,
          isActive: true,
          _count: { select: { lines: true } },
        },
      }),
      readChart(this.prisma),
    ]);
    const order = Object.keys(GROUPS);
    const place = new Map([...Object.keys(OWN_ACCOUNTS), ...Object.keys(SHARED_ACCOUNTS)].map((k, i) => [k, i]));
    // Report order, then book by book, then the software's own accounts before the added ones.
    const rank = (a: (typeof accounts)[number]) =>
      order.indexOf(a.group) * 1e6 + (a.bookId ? ids.indexOf(a.bookId) : 0) * 1e3 + (place.get(a.key?.split(':')[0] ?? '') ?? 999);
    return {
      books,
      accounts: accounts.sort((a, b) => rank(a) - rank(b)).map(({ _count, ...a }) => ({ ...a, inUse: _count.lines > 0 })),
      groups: Object.entries(GROUPS).map(([key, g]) => ({ key, ...g, canAdd: (OPEN_GROUPS as readonly string[]).includes(key) })),
      methods: Object.fromEntries(chart.books.filter((b) => ids.includes(b.id)).map((b) => [b.id, b.methods])),
      today: istDay(),
    };
  }

  async addAccount(user: AuthUser, input: z.infer<typeof accountSchema>) {
    const money = input.group === 'MONEY';
    const book = money ? await this.access.write(user, input.book) : null;
    if (!money && !(await this.access.list(user)).some((b) => b.canWrite)) throw new NotFoundException();
    const same = await this.prisma.account.findFirst({
      where: { name: { equals: input.name, mode: 'insensitive' }, bookId: book?.id ?? null, group: input.group },
    });
    if (same) throw new ConflictException(`There is already an account called ${same.name}`);
    return this.prisma.account.create({
      data: { name: input.name, group: input.group, type: GROUPS[input.group].type, bookId: book?.id ?? null, details: input.details },
    });
  }

  async updateAccount(user: AuthUser, id: string, input: z.infer<typeof accountPatchSchema>) {
    const a = await this.own(user, id);
    if (input.isActive === false) {
      if (a.key) throw new ConflictException('The software posts to this account itself, so it stays on. You can rename it.');
      const chart = await readChart(this.prisma);
      if (chart.books.some((b) => Object.values(b.methods).includes(id)))
        throw new ConflictException('Payments go into this account. Choose another one for them first.');
    }
    return this.prisma.account.update({ where: { id }, data: input });
  }

  async removeAccount(user: AuthUser, id: string) {
    const a = await this.own(user, id);
    if (a.key) throw new ConflictException('The software posts to this account itself, so it cannot be deleted');
    if (
      (await this.prisma.journalLine.count({ where: { accountId: id } })) ||
      (await this.prisma.bankLine.count({ where: { accountId: id } }))
    )
      throw new ConflictException('This account has entries. Switch it off instead.');
    const chart = await readChart(this.prisma);
    if (chart.books.some((b) => Object.values(b.methods).includes(id)))
      throw new ConflictException('Payments go into this account. Choose another one for them first.');
    await this.prisma.account.delete({ where: { id } });
    return { id };
  }

  private async own(user: AuthUser, id: string) {
    const a = await this.prisma.account.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('Account not found');
    if (a.bookId) await this.access.write(user, a.bookId);
    // Shared accounts appear in every brand's books, so renaming one is the owner's call.
    else if (!user.isSuperAdmin) throw new ConflictException('This account is shared by every brand. Only the owner can change it.');
    return a;
  }

  /** Chooses which cash or bank account each payment method goes into. */
  async setMethods(user: AuthUser, bookKey: string, input: z.infer<typeof methodsSchema>) {
    const book = await this.access.write(user, bookKey);
    const writable = (await this.access.list(user)).filter((b) => b.canWrite).map((b) => b.id);
    const ids = [...new Set(Object.values(input.methods))];
    const ok = await this.prisma.account.count({ where: { id: { in: ids }, group: 'MONEY', isActive: true, bookId: { in: writable } } });
    if (ok !== ids.length) throw new BadRequestException('Choose cash or bank accounts from the list');
    // Payments saved so far belong in the accounts that were chosen until now.
    await this.sync.run();
    const row = await this.prisma.book.findUniqueOrThrow({ where: { id: book.id } });
    await this.prisma.book.update({
      where: { id: book.id },
      data: { methods: { ...(row.methods as Prisma.JsonObject), ...input.methods } },
    });
    if (input.applyToPast) await this.sync.rebuild();
    return this.setup(user);
  }

  /** Locks everything up to a day, or removes the lock. Never earlier than the last closed year. */
  async lock(user: AuthUser, input: z.infer<typeof lockSchema>) {
    if (input.date && input.date > istDay()) throw new BadRequestException('The date is in the future');
    await this.sync.run();
    const books = await this.access.read(user, input.book);
    await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      for (const b of books) {
        const closed = await tx.yearClose.findFirst({ where: { bookId: b.id }, orderBy: { year: 'desc' } });
        const end = closed && yearRange(closed.year).to;
        if (end && (!input.date || input.date < end))
          throw new ConflictException(`${b.name}: the year ending ${end} is closed. Reopen the year to unlock it.`);
        await tx.book.update({ where: { id: b.id }, data: { lockedThrough: input.date ? new Date(input.date) : null } });
      }
    });
    return this.setup(user);
  }

  /** Financial years with entries, newest first, and whether each brand has closed them. */
  async years(user: AuthUser, bookKey: string | undefined) {
    const books = await this.reports.books(user, bookKey);
    const ids = books.map((b) => b.id);
    const [first, closes] = await Promise.all([
      this.prisma.journalEntry.findFirst({ where: { bookId: { in: ids } }, orderBy: { date: 'asc' }, select: { date: true } }),
      this.prisma.yearClose.findMany({ where: { bookId: { in: ids } } }),
    ]);
    const now = yearOf(istDay());
    const from = first ? Math.min(now, yearOf(first.date.toISOString().slice(0, 10))) : now;
    return Array.from({ length: now - from + 1 }, (_, i) => now - i).map((year) => ({
      year,
      ...yearRange(year),
      over: yearRange(year).to < istDay(),
      books: books.map((b) => {
        const c = closes.find((x) => x.bookId === b.id && x.year === year);
        return {
          id: b.id,
          name: b.name,
          lockedThrough: b.lockedThrough,
          closed: c ? { by: c.closedBy, at: c.closedAt, figures: c.figures as { profit: number; assets: number } } : null,
        };
      }),
    }));
  }

  /** Closes a year: keeps its figures and locks it. Earlier years are locked with it. */
  async closeYear(user: AuthUser, input: z.infer<typeof yearSchema>) {
    const { from, to } = yearRange(input.year);
    if (to >= istDay()) throw new BadRequestException(`This year ends on ${to}. It can be closed after that.`);
    const books = await this.reports.books(user, input.book);
    const figures = new Map<string, { profit: number; assets: number }>();
    for (const b of books) {
      const [pl, bs] = [await this.reports.profitAndLoss(user, b.id, from, to), await this.reports.balanceSheet(user, b.id, to)];
      figures.set(b.id, { profit: pl.net.amount, assets: bs.totalAssets.amount });
    }
    await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      for (const b of books) {
        if (await tx.yearClose.count({ where: { bookId: b.id, year: input.year } })) continue;
        await tx.yearClose.create({ data: { bookId: b.id, year: input.year, figures: figures.get(b.id)!, closedBy: user.name } });
        if (!b.lockedThrough || b.lockedThrough < to) await tx.book.update({ where: { id: b.id }, data: { lockedThrough: new Date(to) } });
      }
    });
    return this.years(user, input.book);
  }

  /** Opens a closed year again; the newest closed year first. */
  async reopenYear(user: AuthUser, input: z.infer<typeof yearSchema>) {
    const books = await this.access.read(user, input.book);
    await this.prisma.$transaction(async (tx) => {
      await lockBooks(tx);
      let reopened = 0;
      for (const b of books) {
        const closes = await tx.yearClose.findMany({ where: { bookId: b.id }, orderBy: { year: 'desc' } });
        const mine = closes.find((c) => c.year === input.year);
        if (!mine) continue;
        if (closes[0].year !== input.year) throw new ConflictException(`${b.name}: reopen the later year first`);
        await tx.yearClose.delete({ where: { id: mine.id } });
        await tx.book.update({
          where: { id: b.id },
          data: { lockedThrough: closes[1] ? new Date(addDays(yearRange(input.year).from, -1)) : null },
        });
        reopened++;
      }
      if (!reopened) throw new NotFoundException('This year is not closed');
    });
    return this.years(user, input.book);
  }
}
