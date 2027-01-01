import { randomBytes, randomInt } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { storefrontBase } from '../common/links';
import { paginate, paginationSchema } from '../common/pagination';
import type { Customer, Prisma, StoreAccess, StoreAccessLink } from '../generated/prisma/client';
import { recordEvent } from '../integrations/events';
import { emailLayout, MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { readAccessSettings } from '../storefronts/access-settings';
import { CustomerAuthService, present } from './customer-auth.service';

export interface AccessStore {
  id: string;
  name: string;
  slug: string;
  companyId: string;
  isPrivate: boolean;
  settings: unknown;
}
export interface AccessHeaders {
  authorization?: string;
  /** Token of the link the visitor came through, kept by the website. */
  'x-store-access'?: string;
}

const optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);
const phone = z
  .string()
  .trim()
  .regex(/^[+\d][\d\s-]{8,15}$/, 'Enter a valid phone number');
const until = z.coerce.date().refine((d) => d.getTime() > Date.now(), 'Choose a time that has not passed yet');

export const accessRequestSchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone,
  businessName: optional(120),
  city: optional(80),
  gstin: optional(20),
  message: optional(500),
});
export const accessLoginSchema = z.object({ loginId: z.string().trim().min(1).max(40), password: z.string().min(1).max(100) });
export const listAccessSchema = paginationSchema.extend({
  status: z.enum(['PENDING', 'APPROVED', 'ENDED', 'REJECTED', 'REVOKED']).optional(),
  /** Only temporary accounts. */
  temporary: z.stringbool().optional(),
  search: z.string().trim().max(100).optional(),
});
export const approveSchema = z.object({
  /** Null: until it is taken back. */
  expiresAt: until.nullable().default(null),
});
export const rejectSchema = z.object({ note: optional(300) });
export const accountSchema = z.object({ name: z.string().trim().min(2).max(80), phone: phone.optional(), expiresAt: until });
export const linkSchema = z.object({ label: z.string().trim().min(2).max(80), expiresAt: until });

const MAX_TRIES = 5;
const LOCK_MINUTES = 15;
/** Seen times are kept to within this, so browsing does not write on every page. */
const SEEN_MS = 5 * 60_000;
/** No letters or digits that look alike. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const isLive = (a: { status: string; expiresAt: Date | null } | null | undefined) =>
  a?.status === 'APPROVED' && (!a.expiresAt || a.expiresAt > new Date());

export const day = (d: Date) =>
  d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });

/** Who may see a private brand's products. Brands that are not private are open to everyone, as always. */
@Injectable()
export class StoreAccessService {
  private readonly logger = new Logger(StoreAccessService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomerAuthService,
    private readonly mail: MailService,
  ) {}

  // ───────────── Website ─────────────

  /** The visitor behind a request, and whether they may see products, photos and prices. */
  async visitor(sf: AccessStore, h: AccessHeaders) {
    const customer = await this.customers.fromHeader(sf, h.authorization);
    if (!sf.isPrivate) return { open: true, customer, access: null, link: null };
    const token = h['x-store-access']?.slice(0, 60);
    const [access, link] = await Promise.all([
      customer ? this.prisma.storeAccess.findUnique({ where: { customerId: customer.id } }) : null,
      token ? this.liveLink(sf, token) : null,
    ]);
    const approved = isLive(access);
    if (approved) await this.seen('storeAccess', access!.id, access!.lastSeenAt);
    else if (link) await this.seen('storeAccessLink', link.id, link.lastUsedAt);
    return { open: approved || !!link, customer, access, link: approved ? null : link };
  }

  /** Stops the request unless the visitor may see the products. */
  async require(sf: AccessStore, h: AccessHeaders) {
    const v = await this.visitor(sf, h);
    if (!v.open)
      throw new ForbiddenException({ message: `${sf.name} shows its products to approved customers only`, code: 'PRIVATE_STORE' });
    return v;
  }

  private liveLink(sf: { id: string }, token: string) {
    return this.prisma.storeAccessLink.findFirst({
      where: { token, storefrontId: sf.id, revokedAt: null, expiresAt: { gt: new Date() } },
    });
  }

  private async seen(table: 'storeAccess' | 'storeAccessLink', id: string, last: Date | null) {
    const now = new Date();
    if (last && now.getTime() - last.getTime() < SEEN_MS) return;
    // updateMany: the row may have been removed a moment ago.
    if (table === 'storeAccess') await this.prisma.storeAccess.updateMany({ where: { id }, data: { lastSeenAt: now } });
    else await this.prisma.storeAccessLink.updateMany({ where: { id }, data: { lastUsedAt: now } });
  }

  /** What the website shows a visitor about their access. */
  async state(sf: AccessStore, h: AccessHeaders) {
    const { open, customer, access, link } = await this.visitor(sf, h);
    const settings = readAccessSettings(sf.settings);
    const ended = access?.status === 'APPROVED' && !isLive(access);
    return {
      private: sf.isPrivate,
      open,
      status: (access ? (ended ? 'ENDED' : access.status) : 'NONE') as 'NONE' | 'PENDING' | 'APPROVED' | 'ENDED' | 'REJECTED' | 'REVOKED',
      via: open && sf.isPrivate ? (link ? ('link' as const) : ('account' as const)) : null,
      expiresAt: link?.expiresAt ?? access?.expiresAt ?? null,
      requestedAt: access?.requestedAt ?? null,
      note: access?.status === 'REJECTED' ? access.note : null,
      allowRequests: settings.allowRequests,
      welcome: settings.welcome,
      customer: customer && {
        ...present(customer),
        gstin: customer.gstin,
        businessName: access?.businessName ?? null,
        city: access?.city ?? null,
      },
    };
  }

  /** A signed-in visitor asks to see the products. Asking again while waiting only updates the details. */
  async request(sf: AccessStore, h: AccessHeaders, input: z.infer<typeof accessRequestSchema>) {
    if (!sf.isPrivate) throw new BadRequestException('This store is open to everyone');
    const customer = await this.customers.require(sf, h.authorization);
    if (!readAccessSettings(sf.settings).allowRequests)
      throw new ForbiddenException(`${sf.name} is not taking access requests on its website. Please contact them.`);
    const { name, phone, gstin, ...details } = input;
    const isNew = await this.prisma.$transaction(async (tx) => {
      // One at a time per customer, so two clicks don't notify twice.
      await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${customer.id}::uuid FOR UPDATE`;
      const current = await tx.storeAccess.findUnique({ where: { customerId: customer.id } });
      if (isLive(current)) return false;
      if (current?.status === 'REJECTED' || current?.status === 'REVOKED')
        throw new ConflictException(`Please contact ${sf.name} about your access`);
      await tx.customer.update({ where: { id: customer.id }, data: { name, phone, gstin } });
      const waiting = current?.status === 'PENDING';
      const data = { ...details, status: 'PENDING' as const, ...(waiting ? {} : { requestedAt: new Date(), expiresAt: null }) };
      const saved = await tx.storeAccess.upsert({
        where: { customerId: customer.id },
        create: { storefrontId: sf.id, customerId: customer.id, ...data },
        update: data,
      });
      if (!waiting) await recordEvent(tx, 'access.requested', { accessId: saved.id });
      return !waiting;
    });
    if (isNew)
      this.notifyTeam(sf, `${name} wants to see ${sf.name}`, [
        `${name} asked for access to the products of ${sf.name}.`,
        ...[
          input.businessName && `Business: ${input.businessName}`,
          input.city && `City: ${input.city}`,
          `Phone: ${phone}`,
          customer.email && `Email: ${customer.email}`,
          gstin && `GSTIN: ${gstin}`,
          input.message && `Message: ${input.message}`,
        ].filter((l): l is string => !!l),
        'Approve or reject it under Private stores in the admin.',
      ]);
    return this.state(sf, h);
  }

  /** Temporary accounts sign in with the login ID and password the brand gave them. */
  async login(sf: AccessStore, rawId: string, password: string) {
    const wrong = new UnauthorizedException('Wrong login ID or password');
    const loginId = rawId.trim().toUpperCase();
    const a = await this.prisma.storeAccess.findUnique({
      where: { storefrontId_loginId: { storefrontId: sf.id, loginId } },
      include: { customer: true },
    });
    if (!a?.passwordHash) throw wrong;
    if (a.lockedUntil && a.lockedUntil > new Date())
      throw new HttpException(`Too many tries. Wait ${LOCK_MINUTES} minutes and try again.`, HttpStatus.TOO_MANY_REQUESTS);
    // Counted before it is checked, so many guesses at once don't slip through.
    const { failedLogins } = await this.prisma.storeAccess.update({ where: { id: a.id }, data: { failedLogins: { increment: 1 } } });
    if (failedLogins > MAX_TRIES || !(await bcrypt.compare(password.trim(), a.passwordHash))) {
      if (failedLogins >= MAX_TRIES)
        await this.prisma.storeAccess.update({
          where: { id: a.id },
          data: { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) },
        });
      throw wrong;
    }
    await this.prisma.storeAccess.update({ where: { id: a.id }, data: { failedLogins: 0, lockedUntil: null } });
    if (!isLive(a)) throw new ForbiddenException(`This account has ended. Please contact ${sf.name}.`);
    return { token: await this.customers.tokenFor(a.customerId, sf.id, a.tokenVersion), customer: present(a.customer) };
  }

  /** Checks a link when it is opened, so the website can remember it until it ends. */
  async openLink(sf: AccessStore, token: string) {
    const link = await this.liveLink(sf, token);
    if (!link) throw new NotFoundException('This link has ended. Please ask for a new one.');
    return { expiresAt: link.expiresAt };
  }

  // ───────────── Admin ─────────────

  async list(storefrontId: string, q: z.infer<typeof listAccessSchema>) {
    const now = new Date();
    const states: Record<string, Prisma.StoreAccessWhereInput> = {
      APPROVED: { status: 'APPROVED', OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ENDED: { status: 'APPROVED', expiresAt: { lte: now } },
    };
    const has = { contains: q.search, mode: 'insensitive' as const };
    const where: Prisma.StoreAccessWhereInput = {
      storefrontId,
      AND: [
        q.status ? (states[q.status] ?? { status: q.status as 'PENDING' }) : {},
        q.temporary === undefined ? {} : { loginId: q.temporary ? { not: null } : null },
        q.search
          ? {
              OR: [
                { businessName: has },
                { city: has },
                { loginId: has },
                { customer: { OR: [{ name: has }, { email: has }, { phone: { contains: q.search } }] } },
              ],
            }
          : {},
      ],
    };
    const [rows, total] = await Promise.all([
      this.prisma.storeAccess.findMany({
        where,
        include: { customer: { include: { _count: { select: { sales: true, requests: true } } } } },
        orderBy: [{ requestedAt: 'desc' }, { id: 'asc' }],
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.storeAccess.count({ where }),
    ]);
    return { items: rows.map(presentAccess), total, page: q.page, pageSize: q.pageSize };
  }

  private async find(storefrontId: string, id: string) {
    const a = await this.prisma.storeAccess.findFirst({ where: { id, storefrontId }, include: { customer: true } });
    if (!a) throw new NotFoundException();
    return a;
  }

  private async view(id: string) {
    return presentAccess(
      await this.prisma.storeAccess.findUniqueOrThrow({
        where: { id },
        include: { customer: { include: { _count: { select: { sales: true, requests: true } } } } },
      }),
    );
  }

  /** Lets a customer in, or changes until when. The customer is told only when this opens the store for them. */
  async approve(sf: AccessStore, id: string, expiresAt: Date | null, by: string) {
    const a = await this.find(sf.id, id);
    if (a.loginId && !expiresAt) throw new BadRequestException('A temporary account needs an end date');
    const opens = !isLive(a);
    await this.prisma.$transaction(async (tx) => {
      await tx.storeAccess.update({
        where: { id },
        data: { status: 'APPROVED', expiresAt, note: null, ...(opens ? { decidedAt: new Date(), decidedBy: by } : {}) },
      });
      if (opens) await recordEvent(tx, 'access.approved', { accessId: id });
    });
    if (opens)
      await this.tell(sf, a.customer, `You can now shop at ${sf.name}`, [
        `Hi ${a.customer.name}, ${sf.name} has approved your account.`,
        'Sign in on the website with this email address to see the products and send your order.',
        ...(expiresAt ? [`Your access works until ${day(expiresAt)}.`] : []),
      ]);
    return this.view(id);
  }

  async reject(sf: AccessStore, id: string, note: string | undefined, by: string) {
    const a = await this.find(sf.id, id);
    if (a.status !== 'PENDING') throw new ConflictException('This request is already decided');
    await this.prisma.storeAccess.update({
      where: { id },
      data: { status: 'REJECTED', note: note ?? null, decidedAt: new Date(), decidedBy: by },
    });
    await this.tell(sf, a.customer, `Your request to ${sf.name}`, [
      `Hi ${a.customer.name}, ${sf.name} could not approve your account.`,
      ...(note ? [note] : []),
    ]);
    return this.view(id);
  }

  /** Takes access back. It works from the customer's next click. */
  async revoke(sf: AccessStore, id: string, by: string) {
    const a = await this.find(sf.id, id);
    if (a.status !== 'APPROVED') throw new ConflictException('This customer does not have access');
    await this.prisma.storeAccess.update({ where: { id }, data: { status: 'REVOKED', decidedAt: new Date(), decidedBy: by } });
    return this.view(id);
  }

  /** Makes an account that works until the given time. The password is shown once and only its hash is kept. */
  async createAccount(sf: AccessStore, input: z.infer<typeof accountSchema>, by: string) {
    const password = newPassword();
    const passwordHash = await bcrypt.hash(password, 10);
    const prefix =
      sf.slug
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 4)
        .toUpperCase() || 'SHOP';
    for (let tries = 0; ; tries++) {
      const loginId = `${prefix}-${randomInt(1000, tries < 5 ? 10_000 : 10_000_000)}`;
      if (await this.prisma.storeAccess.count({ where: { storefrontId: sf.id, loginId } })) continue;
      try {
        const { access } = await this.prisma.customer.create({
          data: {
            companyId: sf.companyId,
            storefrontId: sf.id,
            type: 'B2B',
            name: input.name,
            phone: input.phone,
            access: {
              create: {
                storefrontId: sf.id,
                status: 'APPROVED',
                expiresAt: input.expiresAt,
                decidedAt: new Date(),
                decidedBy: by,
                loginId,
                passwordHash,
              },
            },
          },
          select: { access: { select: { id: true } } },
        });
        return { access: await this.view(access!.id), loginId, password };
      } catch (e) {
        // Someone took the same login ID a moment ago.
        if ((e as { code?: string }).code !== 'P2002' || tries > 10) throw e;
      }
    }
  }

  /** A new password for a temporary account; whoever is signed in with the old one is signed out. */
  async resetPassword(sf: AccessStore, id: string) {
    const a = await this.find(sf.id, id);
    if (!a.loginId) throw new BadRequestException('This customer signs in with a code sent to their email');
    const password = newPassword();
    await this.prisma.storeAccess.update({
      where: { id },
      data: { passwordHash: await bcrypt.hash(password, 10), tokenVersion: { increment: 1 }, failedLogins: 0, lockedUntil: null },
    });
    return { access: await this.view(id), loginId: a.loginId, password };
  }

  async links(sf: AccessStore) {
    const base = await this.siteUrl(sf.id);
    const rows = await this.prisma.storeAccessLink.findMany({
      where: { storefrontId: sf.id },
      include: { _count: { select: { requests: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return rows.map((l) => presentLink(l, base));
  }

  async createLink(sf: AccessStore, input: z.infer<typeof linkSchema>, by: string) {
    const link = await this.prisma.storeAccessLink.create({
      // Hex: chat apps cut a link that ends in "-" short.
      data: { storefrontId: sf.id, token: randomBytes(18).toString('hex'), createdBy: by, ...input },
      include: { _count: { select: { requests: true } } },
    });
    return presentLink(link, await this.siteUrl(sf.id));
  }

  /** Changes when a link ends, or ends it now. */
  async updateLink(sf: AccessStore, id: string, change: { expiresAt: Date } | { revoke: true }) {
    const link = await this.prisma.storeAccessLink.findFirst({ where: { id, storefrontId: sf.id } });
    if (!link) throw new NotFoundException();
    if (link.revokedAt) throw new ConflictException('This link was ended. Make a new one.');
    const saved = await this.prisma.storeAccessLink.update({
      where: { id },
      data: 'revoke' in change ? { revokedAt: new Date() } : { expiresAt: change.expiresAt },
      include: { _count: { select: { requests: true } } },
    });
    return presentLink(saved, await this.siteUrl(sf.id));
  }

  async siteUrl(storefrontId: string) {
    return storefrontBase(await this.prisma.storefrontDomain.findMany({ where: { storefrontId }, orderBy: { createdAt: 'asc' } }));
  }

  // ───────────── Emails ─────────────

  /** Emails the people the brand chose, or its admins and the owner. Never holds up or fails the request. */
  notifyTeam(sf: AccessStore, subject: string, lines: string[]) {
    void (async () => {
      const chosen = readAccessSettings(sf.settings).notifyEmails;
      const to = chosen.length
        ? chosen
        : (
            await this.prisma.user.findMany({
              where: {
                isActive: true,
                OR: [{ isSuperAdmin: true }, { memberships: { some: { companyId: sf.companyId, isCompanyAdmin: true } } }],
              },
              select: { email: true },
            })
          ).map((u) => u.email);
      const content = emailLayout({ brand: sf.name, heading: subject, lines, footer: `Sent by the website of ${sf.name}.` });
      for (const address of to) {
        if (!(await this.mail.trySend('ORDER_UPDATES', { to: address, subject, ...content })))
          this.logger.warn(`Could not email ${sf.name}'s team: ${subject}`);
      }
    })().catch((e) => this.logger.warn(`Notifying ${sf.name}'s team failed: ${(e as Error).message}`));
  }

  /** Emails a customer in the background; people without an email hear of it from the brand. */
  async tell(sf: AccessStore, to: { email: string | null }, subject: string, lines: string[], path = '') {
    if (!to.email) return;
    const url = await this.siteUrl(sf.id);
    const content = emailLayout({
      brand: sf.name,
      heading: subject,
      lines: [...lines, ...(url ? [`${url}${path}`] : [])],
      footer: `Sent by ${sf.name}.`,
    });
    void this.mail.trySend('ORDER_UPDATES', { to: to.email, subject, ...content });
  }
}

const newPassword = () => Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

function presentAccess(a: StoreAccess & { customer: Customer & { _count: { sales: number; requests: number } } }) {
  const c = a.customer;
  return {
    id: a.id,
    status: a.status === 'APPROVED' && !isLive(a) ? ('ENDED' as const) : a.status,
    customer: { id: c.id, name: c.name, email: c.email, phone: c.phone, gstin: c.gstin },
    businessName: a.businessName,
    city: a.city,
    message: a.message,
    loginId: a.loginId,
    expiresAt: a.expiresAt,
    requestedAt: a.requestedAt,
    decidedAt: a.decidedAt,
    decidedBy: a.decidedBy,
    note: a.note,
    lastSeenAt: a.lastSeenAt,
    orders: c._count.sales,
    requests: c._count.requests,
  };
}

function presentLink(l: StoreAccessLink & { _count: { requests: number } }, base: string | null) {
  const live = !l.revokedAt && l.expiresAt > new Date();
  return {
    id: l.id,
    label: l.label,
    status: l.revokedAt ? ('REVOKED' as const) : live ? ('LIVE' as const) : ('ENDED' as const),
    url: live && base ? `${base}/access/${l.token}` : null,
    expiresAt: l.expiresAt,
    createdBy: l.createdBy,
    createdAt: l.createdAt,
    lastUsedAt: l.lastUsedAt,
    requests: l._count.requests,
  };
}
