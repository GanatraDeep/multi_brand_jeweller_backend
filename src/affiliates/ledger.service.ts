import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { maintenance } from '../backup/maintenance';
import { round2 } from '../common/money';
import type { Affiliate, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { type CommissionRules, orderCommission } from './commission';
import { readProgram } from './program';

type Db = Prisma.TransactionClient;
const RELEASE_MS = 10 * 60_000;
const DAY = 24 * 3600 * 1000;

export const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

/** Today in India, as the date a click counts under. */
export const indianDay = (at = new Date()) => new Date(new Date(at.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10));

/**
 * Coupons a shopper can use: an affiliate's own code works only while they are active and the program is on.
 * Add it to every query that prices an order.
 */
export const usableCoupons: Prisma.DiscountWhereInput = {
  OR: [{ affiliateId: null }, { affiliate: { status: 'ACTIVE', storefront: { affiliateProgram: { isEnabled: true } } } }],
};

/** Commission and wallets: which orders belong to an affiliate, when they are paid for them, and every rupee in between. */
@Injectable()
export class AffiliateLedger implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AffiliateLedger.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      if (maintenance.active) return;
      void this.release().catch((e) => this.logger.error(`Releasing commission: ${(e as Error).message}`));
    }, RELEASE_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** The rules that decide what one affiliate earns. */
  async rules(db: Db, a: Pick<Affiliate, 'id' | 'storefrontId' | 'commissionType' | 'commissionValue'>): Promise<CommissionRules> {
    const program = readProgram(await db.affiliateProgram.findUnique({ where: { storefrontId: a.storefrontId } }));
    const special = await db.affiliateRate.findMany({
      where: { storefrontId: a.storefrontId, OR: [{ affiliateId: null }, { affiliateId: a.id }] },
    });
    const assigned = await db.affiliateAssignment.findMany({
      where: { affiliateId: a.id },
      select: { productId: true, categoryId: true },
    });
    return {
      special: special.map((r) => ({ ...r, value: Number(r.value) })),
      own: a.commissionType && a.commissionValue !== null ? { type: a.commissionType, value: Number(a.commissionValue) } : null,
      program: { type: program.commissionType, value: program.commissionValue },
      assigned,
    };
  }

  /**
   * Gives a new order to the affiliate who brought it in: the owner of the coupon used, otherwise the one whose
   * link the shopper came through. Runs in the order's own transaction, after its coupon uses are recorded.
   */
  async attribute(tx: Db, saleId: string, ref?: string | null) {
    const sale = await tx.sale.findUniqueOrThrow({
      where: { id: saleId },
      include: {
        customer: true,
        redemptions: { where: { discount: { affiliateId: { not: null } } }, include: { discount: true } },
      },
    });
    if (!sale.storefrontId) return;
    const used = sale.redemptions[0];
    const code = ref?.trim().toUpperCase();
    if (!used && !code) return;
    const row = await tx.affiliateProgram.findUnique({ where: { storefrontId: sale.storefrontId } });
    const program = readProgram(row);
    if (!program.enabled) return;
    const affiliate = await tx.affiliate.findFirst({
      where: { storefrontId: sale.storefrontId, status: 'ACTIVE', ...(used ? { id: used.discount.affiliateId! } : { code }) },
    });
    if (!affiliate) return;
    if (!program.allowOwnOrders && isSamePerson(affiliate, sale.customer)) return;

    const items = await tx.saleItem.findMany({
      where: { saleId },
      include: { variant: { select: { product: { select: { id: true, categoryId: true } } } } },
    });
    const earned = orderCommission(
      await this.rules(tx, affiliate),
      items.map((i) => ({
        sku: i.sku,
        name: i.productName,
        quantity: i.quantity,
        lineTotal: Number(i.lineTotal),
        productId: i.variant.product.id,
        categoryId: i.variant.product.categoryId,
      })),
      used ? { amount: Number(used.amount), fromCommission: program.coupons.fromCommission } : null,
    );
    if (!earned.lines.length) return;
    await tx.affiliateReferral.create({
      data: {
        ...earned,
        affiliateId: affiliate.id,
        saleId,
        via: used ? 'COUPON' : 'LINK',
        lines: earned.lines as unknown as Prisma.InputJsonValue,
        returnDays: program.returnDays,
        requirePaid: program.requirePaid,
      },
    });
    // An order can be saved as already paid and delivered.
    await this.syncSale(tx, saleId);
  }

  /** Brings an order's commission in line with the order. Call it whenever the order's status or payment changes. */
  async syncSale(tx: Db, saleId: string) {
    // Locked, so a commission released at this very moment is seen and taken back.
    await tx.$queryRaw`SELECT id FROM "AffiliateReferral" WHERE "saleId" = ${saleId}::uuid FOR UPDATE`;
    const ref = await tx.affiliateReferral.findUnique({ where: { saleId } });
    if (!ref || ref.status === 'REVERSED') return;
    const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId }, select: { status: true, number: true } });

    if (sale.status === 'CANCELLED') {
      await tx.affiliateReferral.update({ where: { id: ref.id }, data: { status: 'REVERSED' } });
      if (ref.status === 'APPROVED' && Number(ref.net) > 0)
        await tx.affiliateEntry.create({
          data: {
            affiliateId: ref.affiliateId,
            kind: 'REVERSAL',
            amount: -Number(ref.net),
            referralId: ref.id,
            note: `Order ${sale.number} was cancelled`,
          },
        });
      return;
    }
    if (!ref.availableAt && (sale.status === 'DELIVERED' || sale.status === 'COMPLETED')) {
      const event = await tx.saleEvent.findFirst({
        where: { saleId, status: { in: ['DELIVERED', 'COMPLETED'] } },
        orderBy: { createdAt: 'asc' },
      });
      const delivered = event?.createdAt ?? new Date();
      await tx.affiliateReferral.update({
        where: { id: ref.id },
        data: { availableAt: new Date(delivered.getTime() + ref.returnDays * DAY) },
      });
    }
    await this.releaseOne(tx, ref.id);
  }

  /** Takes back commission on goods a customer returned. `share` is the part of the order's items that came back. */
  async reduceForReturn(tx: Db, saleId: string, share: number, note: string) {
    await tx.$queryRaw`SELECT id FROM "AffiliateReferral" WHERE "saleId" = ${saleId}::uuid FOR UPDATE`;
    const ref = await tx.affiliateReferral.findUnique({ where: { saleId }, include: { sale: { select: { number: true } } } });
    if (!ref || ref.status === 'REVERSED') return;
    // Earlier returns already lowered these figures, so the share is taken from the original lines.
    const lines = ref.lines as unknown as { commission: number }[];
    const original = round2(lines.reduce((t, l) => t + l.commission, 0) - Number(ref.couponDiscount));
    const back = Math.min(Number(ref.net), round2(Math.max(0, original) * share));
    if (back <= 0) return;
    await tx.affiliateReferral.update({
      where: { id: ref.id },
      data: { net: round2(Number(ref.net) - back), commission: Math.max(0, round2(Number(ref.commission) - back)) },
    });
    if (ref.status === 'APPROVED')
      await tx.affiliateEntry.create({
        data: {
          affiliateId: ref.affiliateId,
          kind: 'REVERSAL',
          amount: -back,
          referralId: ref.id,
          note: `Return on order ${ref.sale.number} (${note})`,
        },
      });
  }

  /** Moves one referral's commission into the wallet if nothing holds it back any more. */
  private async releaseOne(tx: Db, referralId: string) {
    // The condition is part of the update, so two runs at once can never pay the same order twice.
    const { count } = await tx.affiliateReferral.updateMany({
      where: { id: referralId, ...releasable(new Date()) },
      data: { status: 'APPROVED', approvedAt: new Date() },
    });
    if (!count) return false;
    const ref = await tx.affiliateReferral.findUniqueOrThrow({
      where: { id: referralId },
      include: { sale: { select: { number: true } } },
    });
    if (Number(ref.net) > 0)
      await tx.affiliateEntry.create({
        data: {
          affiliateId: ref.affiliateId,
          kind: 'COMMISSION',
          amount: ref.net,
          referralId: ref.id,
          note: `Commission on order ${ref.sale.number}`,
        },
      });
    return true;
  }

  /** Releases every commission whose return window is over: every few minutes, and before a wallet is shown or paid. */
  async release(where: Prisma.AffiliateReferralWhereInput = {}) {
    const due = await this.prisma.affiliateReferral.findMany({
      where: { AND: [where, releasable(new Date())] },
      select: { id: true },
      take: 1000,
    });
    for (const { id } of due) await this.prisma.$transaction((tx) => this.releaseOne(tx, id));
    return due.length;
  }

  /** Wallet figures for a set of affiliates. */
  async balances(ids: string[], db: Db = this.prisma) {
    const inIds = { affiliateId: { in: ids } };
    const wallet = await db.affiliateEntry.groupBy({ by: ['affiliateId'], where: inIds, _sum: { amount: true } });
    const pending = await db.affiliateReferral.groupBy({
      by: ['affiliateId'],
      where: { ...inIds, status: 'PENDING' },
      _sum: { net: true },
    });
    const orders = await db.affiliateReferral.groupBy({
      by: ['affiliateId'],
      where: { ...inIds, status: { not: 'REVERSED' } },
      _sum: { eligibleValue: true, net: true },
      _count: { _all: true },
    });
    const withdrawals = await db.affiliateWithdrawal.groupBy({ by: ['affiliateId', 'status'], where: inIds, _sum: { amount: true } });
    const clicks = await db.affiliateClickDay.groupBy({ by: ['affiliateId'], where: inIds, _sum: { clicks: true } });
    return new Map(
      ids.map((id) => {
        const of = <T extends { affiliateId: string }>(rows: T[]) => rows.find((r) => r.affiliateId === id);
        const sent = (status: string) => Number(withdrawals.find((w) => w.affiliateId === id && w.status === status)?._sum.amount ?? 0);
        return [
          id,
          {
            wallet: round2(Number(of(wallet)?._sum.amount ?? 0)),
            pending: round2(Number(of(pending)?._sum.net ?? 0)),
            inReview: round2(sent('REQUESTED')),
            paidOut: round2(sent('PAID')),
            clicks: of(clicks)?._sum.clicks ?? 0,
            orders: of(orders)?._count._all ?? 0,
            sales: round2(Number(of(orders)?._sum.eligibleValue ?? 0)),
            earned: round2(Number(of(orders)?._sum.net ?? 0)),
          },
        ];
      }),
    );
  }

  async balance(id: string, db: Db = this.prisma) {
    return (await this.balances([id], db)).get(id)!;
  }

  /** Runs a wallet change with the affiliate locked, so two requests can't both spend the same balance. */
  locked<T>(affiliateId: string, run: (tx: Db, wallet: number) => Promise<T>) {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Affiliate" WHERE id = ${affiliateId}::uuid FOR UPDATE`;
      if (!rows.length) throw new NotFoundException();
      const sum = await tx.affiliateEntry.aggregate({ where: { affiliateId }, _sum: { amount: true } });
      return run(tx, round2(Number(sum._sum.amount ?? 0)));
    });
  }

  adjust(affiliateId: string, amount: number, note: string, by: string) {
    return this.locked(affiliateId, async (tx, wallet) => {
      if (amount < 0 && round2(wallet + amount) < 0) throw new BadRequestException(`The wallet only holds ${inr(wallet)}`);
      return tx.affiliateEntry.create({ data: { affiliateId, kind: 'ADJUSTMENT', amount, note, createdBy: by } });
    });
  }
}

/** Delivered, out of the return window and, when the program asks for it, paid. */
const releasable = (now: Date): Prisma.AffiliateReferralWhereInput => ({
  status: 'PENDING',
  availableAt: { lte: now },
  sale: { status: { not: 'CANCELLED' } },
  OR: [{ requirePaid: false }, { sale: { paymentStatus: 'PAID' } }],
});

const lastTen = (phone: string | null | undefined) => phone?.replace(/\D/g, '').slice(-10) ?? '';

function isSamePerson(a: { email: string; phone: string | null }, c: { email: string | null; phone: string | null } | null) {
  if (!c) return false;
  if (c.email && c.email.toLowerCase() === a.email) return true;
  return lastTen(a.phone).length === 10 && lastTen(a.phone) === lastTen(c.phone);
}
