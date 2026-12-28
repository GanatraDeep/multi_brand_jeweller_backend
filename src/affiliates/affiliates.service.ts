import { randomInt } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import type { z } from 'zod';
import { storefrontBase } from '../common/links';
import { round2 } from '../common/money';
import { paginate } from '../common/pagination';
import type { Affiliate, AffiliateStatus, AffiliateWithdrawal, Discount, Prisma } from '../generated/prisma/client';
import { emailLayout, MailService } from '../mail/mail.service';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { presentDiscount } from '../storefronts/discounts.controller';
import type {
  AffiliateCouponInput,
  AssignInput,
  listAffiliatesSchema,
  listReferralsSchema,
  listWithdrawalsSchema,
  RateInput,
  UpdateAffiliateInput,
  WithdrawInput,
} from './affiliates.schemas';
import { AffiliateLedger, indianDay, inr } from './ledger.service';
import { canPay, type ProgramSettings, readPayout, readProgram } from './program';

export interface Store {
  id: string;
  name: string;
  companyId: string;
}

interface NewAffiliate {
  name: string;
  email: string;
  phone?: string | null;
  channel?: string | null;
  password: string;
  code?: string;
  status: AffiliateStatus;
  selfRegistered: boolean;
}

const targetInclude = {
  product: { select: { id: true, sku: true, name: true } },
  category: { select: { id: true, name: true } },
} as const;

/** Everything the office and the affiliate panel do with a brand's affiliates. */
@Injectable()
export class AffiliatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: AffiliateLedger,
    private readonly mail: MailService,
  ) {}

  // ───────────── Program ─────────────

  async program(storefrontId: string) {
    return readProgram(await this.prisma.affiliateProgram.findUnique({ where: { storefrontId } }));
  }

  async saveProgram(storefrontId: string, { enabled, ...settings }: ProgramSettings) {
    const data = { isEnabled: enabled, settings: settings as Prisma.InputJsonValue };
    return readProgram(
      await this.prisma.affiliateProgram.upsert({ where: { storefrontId }, create: { storefrontId, ...data }, update: data }),
    );
  }

  /** The brand's website address, for share links. */
  async siteUrl(storefrontId: string) {
    return storefrontBase(await this.prisma.storefrontDomain.findMany({ where: { storefrontId } }));
  }

  // ───────────── Affiliates ─────────────

  async overview(storefrontId: string) {
    await this.ledger.release({ affiliate: { storefrontId } });
    const [byStatus, referrals, withdrawals] = await Promise.all([
      this.prisma.affiliate.groupBy({ by: ['status'], where: { storefrontId }, _count: { _all: true } }),
      this.prisma.affiliateReferral.aggregate({
        where: { affiliate: { storefrontId }, status: { not: 'REVERSED' } },
        _sum: { eligibleValue: true, net: true },
        _count: { _all: true },
      }),
      this.prisma.affiliateWithdrawal.aggregate({
        where: { affiliate: { storefrontId }, status: 'REQUESTED' },
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);
    const count = (s: AffiliateStatus) => byStatus.find((x) => x.status === s)?._count._all ?? 0;
    return {
      active: count('ACTIVE'),
      pending: count('PENDING'),
      total: byStatus.reduce((n, x) => n + x._count._all, 0),
      referredOrders: referrals._count._all,
      referredSales: Number(referrals._sum.eligibleValue ?? 0),
      commission: Number(referrals._sum.net ?? 0),
      withdrawals: { count: withdrawals._count._all, amount: Number(withdrawals._sum.amount ?? 0) },
    };
  }

  async list(storefrontId: string, q: z.infer<typeof listAffiliatesSchema>) {
    const has = { contains: q.search, mode: 'insensitive' as const };
    const where: Prisma.AffiliateWhereInput = {
      storefrontId,
      status: q.status,
      ...(q.search ? { OR: [{ name: has }, { email: has }, { code: has }, { phone: { contains: q.search } }] } : {}),
    };
    const [rows, total, program] = await Promise.all([
      this.prisma.affiliate.findMany({
        where,
        // People waiting for an answer first.
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        include: { _count: { select: { assignments: true } } },
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.affiliate.count({ where }),
      this.program(storefrontId),
    ]);
    const balances = await this.ledger.balances(rows.map((a) => a.id));
    return {
      items: rows.map((a) => ({ ...present(a, program), assignments: a._count.assignments, balance: balances.get(a.id)! })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  async find(storefrontId: string, id: string) {
    const a = await this.prisma.affiliate.findFirst({ where: { id, storefrontId } });
    if (!a) throw new NotFoundException();
    return a;
  }

  async detail(storefrontId: string, id: string) {
    const a = await this.find(storefrontId, id);
    await this.ledger.release({ affiliateId: id });
    const [program, balance, assignments, base] = await Promise.all([
      this.program(storefrontId),
      this.ledger.balance(id),
      this.prisma.affiliateAssignment.count({ where: { affiliateId: id } }),
      this.siteUrl(storefrontId),
    ]);
    return {
      ...present(a, program),
      internalNote: a.internalNote,
      assignments,
      balance,
      link: shareLink(base, a.code),
    };
  }

  async create(sf: Store, input: NewAffiliate) {
    if (await this.prisma.affiliate.findUnique({ where: { storefrontId_email: { storefrontId: sf.id, email: input.email } } }))
      throw new ConflictException('This email already belongs to an affiliate. Sign in instead.');
    const code = input.code ?? (await this.freeCode(sf.id, input.name));
    if (input.code) await this.ensureFreeCode(sf.id, input.code);
    return this.prisma.affiliate.create({
      data: {
        storefrontId: sf.id,
        name: input.name,
        email: input.email,
        phone: input.phone || null,
        channel: input.channel || null,
        code,
        status: input.status,
        selfRegistered: input.selfRegistered,
        approvedAt: input.status === 'ACTIVE' ? new Date() : null,
        passwordHash: await bcrypt.hash(input.password, 10),
      },
    });
  }

  private async ensureFreeCode(storefrontId: string, code: string, exceptId?: string) {
    const clash = await this.prisma.affiliate.findUnique({ where: { storefrontId_code: { storefrontId, code } } });
    if (clash && clash.id !== exceptId) throw new ConflictException(`The code ${code} is already in use`);
  }

  /** "Deep Ganatra" → DEEPGA7VF3: easy to recognise, hard to guess. */
  private async freeCode(storefrontId: string, name: string) {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const start = name
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 6);
    for (;;) {
      const code = start + Array.from({ length: 10 - start.length }, () => letters[randomInt(letters.length)]).join('');
      if (!(await this.prisma.affiliate.count({ where: { storefrontId, code } }))) return code;
    }
  }

  async update(storefrontId: string, id: string, { password, payout, ...input }: UpdateAffiliateInput) {
    await this.find(storefrontId, id);
    if (input.code) await this.ensureFreeCode(storefrontId, input.code, id);
    if (input.email) {
      const clash = await this.prisma.affiliate.findUnique({ where: { storefrontId_email: { storefrontId, email: input.email } } });
      if (clash && clash.id !== id) throw new ConflictException('Another affiliate already uses this email');
    }
    await this.prisma.affiliate.update({
      where: { id },
      data: { ...input, payout, ...(password ? await passwordChange(password) : {}) },
    });
    return this.detail(storefrontId, id);
  }

  async setStatus(sf: Store, id: string, status: Exclude<AffiliateStatus, 'PENDING'>) {
    const a = await this.find(sf.id, id);
    if (status === 'REJECTED' && a.status !== 'PENDING') throw new ConflictException('Only a new application can be turned down');
    await this.prisma.affiliate.update({
      where: { id },
      data: { status, approvedAt: status === 'ACTIVE' ? (a.approvedAt ?? new Date()) : undefined },
    });
    if (status === 'ACTIVE' && a.status === 'PENDING') {
      const url = await this.siteUrl(sf.id);
      this.tell(sf, a, `Welcome to the ${sf.name} affiliate program`, [
        `Hi ${a.name}, your application is approved.`,
        `Your code is ${a.code}. Sign in to get your links and follow your earnings.`,
        ...(url ? [`${url}/affiliates/login`] : []),
      ]);
    }
    return this.detail(sf.id, id);
  }

  /** Emails an affiliate in the background; does nothing when no mailbox is set up. */
  private tell(sf: Store, a: { email: string }, subject: string, lines: string[]) {
    const content = emailLayout({ brand: sf.name, heading: subject, lines, footer: `Sent by ${sf.name}.` });
    void this.mail.trySend('ORDER_UPDATES', { to: a.email, subject, ...content });
  }

  // ───────────── Rates and assigned products ─────────────

  /** Special rates of one affiliate, or the brand-wide ones when `affiliateId` is null. */
  async rates(storefrontId: string, affiliateId: string | null) {
    const rows = await this.prisma.affiliateRate.findMany({
      where: { storefrontId, affiliateId },
      include: targetInclude,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => ({ id: r.id, type: r.type, value: Number(r.value), product: r.product, category: r.category }));
  }

  /** Adds a rate, or changes the one this product or category already has. */
  async setRate(storefrontId: string, input: RateInput) {
    if (input.affiliateId) await this.find(storefrontId, input.affiliateId);
    const target = input.productSku
      ? { productId: (await this.products([input.productSku]))[0]!, categoryId: null }
      : { productId: null, categoryId: (await this.categories([input.categoryId!]))[0]! };
    const key = { storefrontId, affiliateId: input.affiliateId, ...target };
    await this.prisma.$transaction(async (tx) => {
      await tx.affiliateRate.deleteMany({ where: key });
      await tx.affiliateRate.create({ data: { ...key, type: input.type, value: input.value } });
    });
    return this.rates(storefrontId, input.affiliateId);
  }

  async removeRate(storefrontId: string, id: string, by: { ownOnly: boolean }) {
    const { count } = await this.prisma.affiliateRate.deleteMany({
      where: { id, storefrontId, ...(by.ownOnly ? { affiliateId: { not: null } } : {}) },
    });
    if (!count) throw new NotFoundException();
  }

  private async products(skus: string[]) {
    const rows = await this.prisma.product.findMany({ where: { sku: { in: skus } }, select: { id: true, sku: true } });
    const missing = skus.filter((s) => !rows.some((r) => r.sku === s));
    if (missing.length) throw new BadRequestException(`Unknown product: ${missing.slice(0, 10).join(', ')}`);
    return rows.map((r) => r.id);
  }

  private async categories(ids: string[]) {
    const rows = await this.prisma.category.findMany({ where: { id: { in: ids } }, select: { id: true } });
    if (rows.length !== new Set(ids).size) throw new BadRequestException('Unknown category');
    return rows.map((r) => r.id);
  }

  async assignments(storefrontId: string, affiliateId: string) {
    await this.find(storefrontId, affiliateId);
    return this.prisma.affiliateAssignment.findMany({
      where: { affiliateId },
      select: { id: true, ...targetInclude },
      orderBy: { createdAt: 'desc' },
    });
  }

  async assign(storefrontId: string, affiliateId: string, input: AssignInput) {
    await this.find(storefrontId, affiliateId);
    const data = [
      ...(await this.products(input.productSkus)).map((productId) => ({ affiliateId, productId })),
      ...(await this.categories(input.categoryIds)).map((categoryId) => ({ affiliateId, categoryId })),
    ];
    await this.prisma.affiliateAssignment.createMany({ data, skipDuplicates: true });
    return this.assignments(storefrontId, affiliateId);
  }

  async unassign(storefrontId: string, affiliateId: string, id: string) {
    const { count } = await this.prisma.affiliateAssignment.deleteMany({ where: { id, affiliateId, affiliate: { storefrontId } } });
    if (!count) throw new NotFoundException();
  }

  // ───────────── Orders and wallet ─────────────

  async referrals(storefrontId: string, q: z.infer<typeof listReferralsSchema>) {
    const where: Prisma.AffiliateReferralWhereInput = {
      affiliate: { storefrontId },
      affiliateId: q.affiliateId,
      status: q.status,
      ...(q.search
        ? {
            OR: [
              { sale: { number: { contains: q.search, mode: 'insensitive' } } },
              { affiliate: { name: { contains: q.search, mode: 'insensitive' } } },
              { affiliate: { code: { contains: q.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.affiliateReferral.findMany({
        where,
        include: {
          affiliate: { select: { id: true, name: true, code: true } },
          sale: { select: { id: true, number: true, status: true, paymentStatus: true, discountCodes: true } },
        },
        orderBy: { createdAt: 'desc' },
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.affiliateReferral.count({ where }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        affiliate: r.affiliate,
        sale: r.sale,
        via: r.via,
        lines: r.lines as unknown as {
          sku: string;
          name: string;
          quantity: number;
          value: number;
          type: string;
          rate: number;
          commission: number;
        }[],
        eligibleValue: Number(r.eligibleValue),
        commission: Number(r.commission),
        couponDiscount: Number(r.couponDiscount),
        net: Number(r.net),
        status: r.status,
        /** What a pending commission is waiting for. */
        waitingFor: r.status !== 'PENDING' ? null : waitingFor(r),
        availableAt: r.availableAt,
        createdAt: r.createdAt,
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  async wallet(affiliateId: string, page: number, pageSize: number) {
    const [rows, total] = await Promise.all([
      this.prisma.affiliateEntry.findMany({ where: { affiliateId }, orderBy: { createdAt: 'desc' }, ...paginate(page, pageSize) }),
      this.prisma.affiliateEntry.count({ where: { affiliateId } }),
    ]);
    return {
      items: rows.map((e) => ({
        id: e.id,
        kind: e.kind,
        amount: Number(e.amount),
        note: e.note,
        createdBy: e.createdBy,
        createdAt: e.createdAt,
      })),
      total,
      page,
      pageSize,
    };
  }

  /** Clicks, orders and commission per day, for the last `days` Indian days. */
  async activity(affiliateId: string, days: number) {
    const today = indianDay();
    const first = new Date(today.getTime() - (days - 1) * 24 * 3600 * 1000);
    const [clicks, referrals] = await Promise.all([
      this.prisma.affiliateClickDay.findMany({ where: { affiliateId, date: { gte: first } } }),
      this.prisma.affiliateReferral.findMany({
        // Midnight in India is 5½ hours before midnight UTC.
        where: { affiliateId, status: { not: 'REVERSED' }, createdAt: { gte: new Date(first.getTime() - 5.5 * 3600 * 1000) } },
        select: { createdAt: true, net: true },
      }),
    ]);
    return Array.from({ length: days }, (_, i) => {
      const date = new Date(first.getTime() + i * 24 * 3600 * 1000);
      const own = referrals.filter((r) => indianDay(r.createdAt).getTime() === date.getTime());
      return {
        date: date.toISOString().slice(0, 10),
        clicks: clicks.find((c) => c.date.getTime() === date.getTime())?.clicks ?? 0,
        orders: own.length,
        commission: round2(own.reduce((s, r) => s + Number(r.net), 0)),
      };
    });
  }

  // ───────────── Withdrawals ─────────────

  async withdrawals(storefrontId: string, q: z.infer<typeof listWithdrawalsSchema>) {
    const where: Prisma.AffiliateWithdrawalWhereInput = { affiliate: { storefrontId }, affiliateId: q.affiliateId, status: q.status };
    const [rows, total] = await Promise.all([
      this.prisma.affiliateWithdrawal.findMany({
        where,
        include: { affiliate: { select: { id: true, name: true, code: true, email: true, phone: true } } },
        orderBy: { createdAt: 'desc' },
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.affiliateWithdrawal.count({ where }),
    ]);
    return {
      items: rows.map(({ affiliate, ...w }) => ({ ...presentWithdrawal(w), affiliate })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  /** Asks for money: it leaves the wallet at once, so it can't be asked for twice. */
  async withdraw(a: Affiliate, input: WithdrawInput) {
    if (a.status !== 'ACTIVE') throw new ConflictException('Your account is not active');
    await this.ledger.release({ affiliateId: a.id });
    const program = await this.program(a.storefrontId);
    const amount = round2(input.amount);
    const min = a.minWithdrawal === null ? program.minWithdrawal : Number(a.minWithdrawal);
    if (!program.payoutMethods.includes(input.method)) throw new BadRequestException('That way of paying is not available');
    if (amount < min) throw new BadRequestException(`The smallest withdrawal is ${inr(min)}`);
    const w = await this.ledger.locked(a.id, async (tx, wallet) => {
      if (amount > wallet) throw new BadRequestException(`You can withdraw up to ${inr(Math.max(0, wallet))}`);
      const { payout: saved } = await tx.affiliate.findUniqueOrThrow({ where: { id: a.id }, select: { payout: true } });
      const payout = readPayout(saved);
      if (!canPay(payout, input.method))
        throw new BadRequestException(input.method === 'UPI' ? 'Add your UPI id first' : 'Add your bank account details first');
      const number = await nextCounter(tx, `affiliate-withdrawal:${a.storefrontId}`);
      const row = await tx.affiliateWithdrawal.create({
        data: { affiliateId: a.id, number, amount, method: input.method, payout },
      });
      await tx.affiliateEntry.create({
        data: { affiliateId: a.id, kind: 'WITHDRAWAL', amount: -amount, withdrawalId: row.id, note: `Withdrawal #${number}` },
      });
      return row;
    });
    return presentWithdrawal(w);
  }

  /** Closes a request that is still open; the check is part of the update, so it can't be handled twice. */
  private async close(sf: Store, id: string, data: Prisma.AffiliateWithdrawalUpdateManyMutationInput, tx: Prisma.TransactionClient) {
    const w = await tx.affiliateWithdrawal.findFirst({ where: { id, affiliate: { storefrontId: sf.id } }, include: { affiliate: true } });
    if (!w) throw new NotFoundException();
    const { count } = await tx.affiliateWithdrawal.updateMany({
      where: { id, status: 'REQUESTED' },
      data: { ...data, processedAt: new Date() },
    });
    if (!count) throw new ConflictException('This withdrawal has already been handled');
    return w;
  }

  async pay(sf: Store, id: string, input: { reference: string; proofUrl?: string | null; note?: string }, by: string) {
    const w = await this.prisma.$transaction((tx) =>
      this.close(sf, id, { status: 'PAID', ...input, note: input.note || null, processedBy: by }, tx),
    );
    this.tell(sf, w.affiliate, `We have paid you ${inr(Number(w.amount))}`, [
      `Hi ${w.affiliate.name}, withdrawal #${w.number} is paid by ${w.method === 'UPI' ? 'UPI' : 'bank transfer'}.`,
      `Reference: ${input.reference}`,
    ]);
    return { ok: true };
  }

  async reject(sf: Store, id: string, note: string, by: string) {
    const w = await this.prisma.$transaction(async (tx) => {
      const row = await this.close(sf, id, { status: 'REJECTED', note, processedBy: by }, tx);
      await tx.affiliateEntry.create({
        data: {
          affiliateId: row.affiliateId,
          kind: 'WITHDRAWAL_RETURNED',
          amount: row.amount,
          withdrawalId: id,
          note: `Withdrawal #${row.number} was not paid: ${note}`,
        },
      });
      return row;
    });
    this.tell(sf, w.affiliate, `About your withdrawal of ${inr(Number(w.amount))}`, [
      `Hi ${w.affiliate.name}, we could not pay withdrawal #${w.number}. The money is back in your wallet.`,
      `Reason: ${note}`,
    ]);
    return { ok: true };
  }

  // ───────────── Coupons ─────────────

  async coupons(affiliateId: string) {
    const rows = await this.prisma.discount.findMany({
      where: { affiliateId },
      include: { redemptions: { where: { sale: { status: { not: 'CANCELLED' } } }, select: { amount: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(({ redemptions, ...d }) => ({
      ...presentCoupon(d),
      discountGiven: round2(redemptions.reduce((s, r) => s + Number(r.amount), 0)),
    }));
  }

  async createCoupon(a: Affiliate, input: AffiliateCouponInput) {
    if (a.status !== 'ACTIVE') throw new ConflictException('Your account is not active');
    const { enabled, coupons } = await this.program(a.storefrontId);
    if (!enabled || !coupons.enabled) throw new BadRequestException('This brand does not offer affiliate coupons');
    if (input.type === 'PERCENT' && input.value > coupons.maxPercent)
      throw new BadRequestException(`The biggest discount you can give is ${coupons.maxPercent}%`);
    if (input.type === 'FIXED') {
      const needed = Math.ceil((input.value * 100) / coupons.maxPercent);
      if ((input.minOrder ?? 0) < needed)
        throw new BadRequestException(`For ${inr(input.value)} off, set the minimum order to ${inr(needed)} or more`);
    }
    // Midnight at the end of that day in India.
    const endsAt = input.endsOn ? new Date(`${input.endsOn}T23:59:59.999+05:30`) : null;
    if (endsAt && endsAt < new Date()) throw new BadRequestException('Choose an end date that has not passed');
    if ((await this.prisma.discount.count({ where: { affiliateId: a.id } })) >= 50)
      throw new BadRequestException('You already have 50 coupons');
    if (await this.prisma.discount.findUnique({ where: { storefrontId_code: { storefrontId: a.storefrontId, code: input.code } } }))
      throw new ConflictException(`The code ${input.code} is taken. Try another.`);
    const d = await this.prisma.discount.create({
      data: {
        storefrontId: a.storefrontId,
        affiliateId: a.id,
        name: `${input.code} by ${a.name}`.slice(0, 80),
        kind: 'COUPON',
        code: input.code,
        type: input.type,
        value: input.value,
        minOrder: input.minOrder || null,
        usageLimit: input.usageLimit,
        endsAt,
        showOnSite: false,
      },
    });
    return { ...presentCoupon(d), discountGiven: 0 };
  }

  async toggleCoupon(affiliateId: string, id: string, isActive: boolean) {
    const { count } = await this.prisma.discount.updateMany({ where: { id, affiliateId }, data: { isActive } });
    if (!count) throw new NotFoundException();
    return this.coupons(affiliateId);
  }
}

export const passwordChange = async (password: string) => ({
  passwordHash: await bcrypt.hash(password, 10),
  tokenVersion: { increment: 1 },
  failedLogins: 0,
  lockedUntil: null,
  resetCodeHash: null,
  resetExpiresAt: null,
});

export const shareLink = (base: string | null, code: string, path = '/') =>
  base ? `${base}${path}?ref=${encodeURIComponent(code)}` : null;

/** An affiliate as the office sees them. */
export function present(a: Affiliate, program: ProgramSettings) {
  return {
    id: a.id,
    name: a.name,
    email: a.email,
    phone: a.phone,
    channel: a.channel,
    code: a.code,
    status: a.status,
    selfRegistered: a.selfRegistered,
    commissionType: a.commissionType,
    commissionValue: a.commissionValue === null ? null : Number(a.commissionValue),
    /** What applies when no product or category rate does. */
    commission:
      a.commissionType && a.commissionValue !== null
        ? { type: a.commissionType, value: Number(a.commissionValue), isDefault: false }
        : { type: program.commissionType, value: program.commissionValue, isDefault: true },
    minWithdrawal: a.minWithdrawal === null ? null : Number(a.minWithdrawal),
    effectiveMinWithdrawal: a.minWithdrawal === null ? program.minWithdrawal : Number(a.minWithdrawal),
    payout: readPayout(a.payout),
    approvedAt: a.approvedAt,
    lastLoginAt: a.lastLoginAt,
    createdAt: a.createdAt,
  };
}

function presentWithdrawal(w: AffiliateWithdrawal) {
  return {
    id: w.id,
    number: w.number,
    amount: Number(w.amount),
    method: w.method,
    payout: readPayout(w.payout),
    status: w.status,
    reference: w.reference,
    proofUrl: w.proofUrl,
    note: w.note,
    processedBy: w.processedBy,
    processedAt: w.processedAt,
    createdAt: w.createdAt,
  };
}

function presentCoupon(d: Discount) {
  const p = presentDiscount(d);
  return {
    id: d.id,
    code: d.code!,
    type: d.type,
    value: p.value,
    summary: p.summary,
    minOrder: p.minOrder,
    endsAt: d.endsAt,
    usageLimit: d.usageLimit,
    usedCount: d.usedCount,
    isActive: d.isActive,
    status: p.status,
    createdAt: d.createdAt,
  };
}

function waitingFor(r: { availableAt: Date | null; requirePaid: boolean; sale: { paymentStatus: string } }) {
  if (!r.availableAt) return 'DELIVERY' as const;
  if (r.availableAt > new Date()) return 'RETURN_WINDOW' as const;
  return 'PAYMENT' as const;
}
