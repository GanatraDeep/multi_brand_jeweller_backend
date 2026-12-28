import { randomUUID } from 'node:crypto';
import { round2 } from '../common/money';
import type { PartyType, Prisma } from '../generated/prisma/client';
import { addDays } from '../payroll/dates';
import type { Chart } from './chart';

type Db = Prisma.TransactionClient;

export interface Party {
  type: PartyType;
  id: string;
}

export interface PostLine {
  bookId: string;
  accountId: string;
  /** Positive is a debit, negative a credit. */
  amount: number;
  party?: Party | null;
  memo?: string;
}

/**
 * One business event. Its lines may touch several sets of books (a brand sells stock the central books hold);
 * each book gets its own entry, balanced through "Balance with other brands".
 */
export interface Posting {
  key: string;
  source: string;
  sourceId: string;
  date: string;
  narration: string;
  reference?: string | null;
  createdBy?: string | null;
  /** Empty takes back whatever this source posted before. */
  lines: PostLine[];
}

const day = (d: Date) => d.toISOString().slice(0, 10);
/** Only one writer at a time, across every copy of the API. Held until the transaction ends. */
export const lockBooks = (tx: Db) => tx.$executeRaw`SELECT pg_advisory_xact_lock(724001)`;

type Net = Map<string, { accountId: string; party: Party | null; memo?: string; amount: number }>;
const netKey = (accountId: string, party: Party | null) => `${accountId}|${party ? `${party.type}:${party.id}` : ''}`;

function net(lines: { accountId: string; party?: Party | null; memo?: string; amount: number }[]): Net {
  const out: Net = new Map();
  for (const l of lines) {
    const k = netKey(l.accountId, l.party ?? null);
    const cur = out.get(k);
    if (cur) cur.amount = round2(cur.amount + l.amount);
    else out.set(k, { accountId: l.accountId, party: l.party ?? null, memo: l.memo, amount: round2(l.amount) });
  }
  for (const [k, v] of out) if (!v.amount) out.delete(k);
  return out;
}

const minus = (a: Net, b: Net): Net =>
  net([...a.values(), ...[...b.values()].map((l) => ({ ...l, amount: -l.amount }))].map((l) => ({ ...l })));

/**
 * Makes the books say exactly what these postings say. Posting the same thing twice changes nothing; a changed
 * source replaces its entry, or, when that entry's period is locked, adds a correction on the first open day.
 */
export async function post(tx: Db, chart: Chart, postings: Posting[]) {
  if (!postings.length) return 0;
  const inter = chart.account('inter');
  const found = await tx.journalEntry.findMany({
    where: { key: { in: postings.map((p) => p.key) } },
    include: { lines: true },
    orderBy: { part: 'asc' },
  });
  const existing = new Map<string, typeof found>();
  for (const e of found) existing.set(e.key, [...(existing.get(e.key) ?? []), e]);

  const entries: Prisma.JournalEntryCreateManyInput[] = [];
  const lines: Prisma.JournalLineCreateManyInput[] = [];
  const remove: string[] = [];
  const touch: { id: string; data: Prisma.JournalEntryUpdateInput }[] = [];

  for (const p of postings) {
    const wanted = new Map<string, PostLine[]>();
    for (const l of p.lines) wanted.set(l.bookId, [...(wanted.get(l.bookId) ?? []), l]);
    const old = existing.get(p.key) ?? [];
    for (const e of old) if (!wanted.has(e.bookId)) wanted.set(e.bookId, []);
    let overall = 0;
    const plugs = new Map<string, number>();
    for (const [bookId, ls] of wanted) {
      const sum = round2(ls.reduce((t, l) => t + l.amount, 0));
      overall = round2(overall + sum);
      plugs.set(bookId, sum);
    }
    if (overall) throw new Error(`${p.key} does not balance: ${overall}`);

    for (const [bookId, ls] of wanted) {
      const { lockedThrough } = chart.byId(bookId);
      const open = (d: string) => !lockedThrough || d > lockedThrough;
      const date = open(p.date) ? p.date : addDays(lockedThrough!, 1);
      const target = net([...ls, { accountId: inter, amount: -plugs.get(bookId)! }]);
      const parts = old.filter((e) => e.bookId === bookId);
      const signed = (es: typeof parts) =>
        net(
          es.flatMap((e) =>
            e.lines.map((l) => ({
              accountId: l.accountId,
              party: l.partyType && l.partyId ? { type: l.partyType, id: l.partyId } : null,
              amount: Number(l.debit) - Number(l.credit),
            })),
          ),
        );
      if (!minus(target, signed(parts)).size) {
        const e = parts[0];
        if (parts.length !== 1 || !open(day(e.date))) continue;
        const data: Prisma.JournalEntryUpdateInput = {};
        if (day(e.date) !== date) data.date = new Date(date);
        if (date === p.date && e.narration !== p.narration) data.narration = p.narration;
        if (e.reference !== (p.reference ?? null)) data.reference = p.reference ?? null;
        if (Object.keys(data).length) touch.push({ id: e.id, data });
        continue;
      }
      const fixed = parts.filter((e) => !open(day(e.date)));
      const replaced = parts.filter((e) => open(day(e.date)));
      remove.push(...replaced.map((e) => e.id));
      const rest = minus(target, signed(fixed));
      if (!rest.size) continue;
      const id = randomUUID();
      entries.push({
        id,
        bookId,
        key: p.key,
        part: fixed.length ? Math.max(...fixed.map((e) => e.part)) + 1 : 0,
        source: p.source,
        sourceId: p.sourceId,
        date: new Date(date),
        narration: fixed.length
          ? `Correction: ${p.narration}`
          : date === p.date
            ? p.narration
            : `${p.narration} (dated ${p.date}, which is locked)`,
        reference: p.reference,
        createdBy: p.createdBy,
      });
      // A bank match survives when the same money still goes through the same account.
      const matched = replaced.flatMap((e) => e.lines).filter((l) => l.bankLineId);
      for (const l of rest.values()) {
        const i = matched.findIndex((m) => m.accountId === l.accountId && round2(Number(m.debit) - Number(m.credit)) === l.amount);
        const match = i >= 0 ? matched.splice(i, 1)[0].bankLineId : null;
        lines.push({
          id: randomUUID(),
          entryId: id,
          accountId: l.accountId,
          debit: Math.max(l.amount, 0),
          credit: Math.max(-l.amount, 0),
          partyType: l.party?.type,
          partyId: l.party?.id,
          memo: l.memo,
          bankLineId: match,
        });
      }
    }
  }
  if (remove.length) await tx.journalEntry.deleteMany({ where: { id: { in: remove } } });
  for (const t of touch) await tx.journalEntry.update({ where: { id: t.id }, data: t.data });
  if (entries.length) await tx.journalEntry.createMany({ data: entries });
  if (lines.length) await tx.journalLine.createMany({ data: lines });
  return entries.length + remove.length + touch.length;
}
