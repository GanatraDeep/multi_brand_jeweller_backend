import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { hasPermission } from '../auth/permissions.guard';
import type { AuthUser } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import type { Prisma } from '../generated/prisma/client';
import { istDay } from '../payroll/dates';
import { PrismaService } from '../prisma/prisma.service';
import { CENTRAL } from './chart';

export interface BookView {
  id: string;
  key: string;
  companyId: string | null;
  name: string;
  lockedThrough: string | null;
  canWrite: boolean;
}

/**
 * Who sees which books. A brand's books need the permission in that brand. The central books, which hold the shared
 * stock and central bills, are open to anyone with the permission in some brand, like central bills are elsewhere.
 */
@Injectable()
export class BooksAccess {
  constructor(private readonly prisma: PrismaService) {}

  async list(user: AuthUser): Promise<BookView[]> {
    const rows = await this.prisma.book.findMany({ include: { company: { select: { name: true, createdAt: true } } } });
    const can = (permission: 'accounting.read' | 'accounting.write', companyId: string | null) =>
      hasPermission(user, permission, companyId ?? undefined);
    return rows
      .sort(
        (a, b) =>
          (a.company?.createdAt.getTime() ?? Number.POSITIVE_INFINITY) - (b.company?.createdAt.getTime() ?? Number.POSITIVE_INFINITY),
      )
      .map((b) => ({
        id: b.id,
        key: b.key,
        companyId: b.companyId,
        name: b.company?.name ?? 'Central (shared stock)',
        lockedThrough: b.lockedThrough?.toISOString().slice(0, 10) ?? null,
        canWrite: can(PERMISSIONS.accountingWrite, b.companyId),
        canRead: can(PERMISSIONS.accountingRead, b.companyId) || can(PERMISSIONS.accountingWrite, b.companyId),
      }))
      .filter((b) => b.canRead)
      .map(({ canRead: _r, ...b }) => b);
  }

  /** The chosen book, or all this person may see. `book` is a book id, a company id, "central" or "all". */
  async read(user: AuthUser, book: string | undefined): Promise<BookView[]> {
    const all = await this.list(user);
    if (!all.length) throw new ForbiddenException('You cannot see the accounts');
    if (!book || book === 'all') return all;
    const one = all.filter((b) => b.id === book || b.key === book);
    if (!one.length) throw new NotFoundException('These books were not found');
    return one;
  }

  async write(user: AuthUser, book: string | undefined): Promise<BookView> {
    if (!book || book === 'all') throw new BadRequestException('Choose whose books this belongs in');
    const [one] = await this.read(user, book);
    if (!one.canWrite) throw new ForbiddenException('You can view these books but not change them');
    return one;
  }
}

/** Refuses a date in a locked period or in the future. Call it inside the transaction that writes. */
export async function assertOpen(tx: Prisma.TransactionClient, bookIds: string[], ...dates: string[]) {
  const books = await tx.book.findMany({ where: { id: { in: bookIds } }, include: { company: { select: { name: true } } } });
  for (const d of dates) {
    if (d > istDay()) throw new BadRequestException('The date is in the future');
    for (const b of books) {
      const locked = b.lockedThrough?.toISOString().slice(0, 10);
      if (locked && d <= locked)
        throw new ConflictException(
          `The books of ${b.company?.name ?? (b.key === CENTRAL ? 'Central' : 'this brand')} are locked up to ${locked}. Use a later date, or ask the owner to unlock them.`,
        );
    }
  }
}
