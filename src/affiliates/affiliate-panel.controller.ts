import { Body, Controller, Get, Headers, HttpCode, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../common/decorators';
import { paginate, paginationSchema } from '../common/pagination';
import { ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { presentPrice } from '../store/store-presenter';
import { StorefrontsService } from '../storefronts/storefronts.service';
import { AffiliateAuthService } from './affiliate-auth.service';
import {
  type AffiliateCouponInput,
  affiliateCouponSchema,
  emailSchema,
  passwordSchema,
  profileSchema,
  type RegisterInput,
  registerSchema,
  type WithdrawInput,
  withdrawSchema,
} from './affiliates.schemas';
import { AffiliatesService, present, shareLink } from './affiliates.service';
import { commissionOn, rateFor } from './commission';
import { AffiliateLedger, indianDay } from './ledger.service';
import { type PayoutDetails, payoutSchema } from './program';

interface StoreHeaders {
  'x-storefront'?: string;
  'x-storefront-host'?: string;
  host?: string;
  authorization?: string;
}

const clickSchema = z.object({
  code: z.string().trim().toUpperCase().min(1).max(20),
  /** False when this visit was counted already and only the link needs checking. */
  count: z.boolean().default(true),
});
const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(100) });
const forgotSchema = z.object({ email: emailSchema });
const resetSchema = z.object({
  email: emailSchema,
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code'),
  password: passwordSchema,
});
const changePasswordSchema = z.object({ currentPassword: z.string().min(1).max(100), newPassword: passwordSchema });
const activeSchema = z.object({ isActive: z.boolean() });
const daysSchema = z.object({ days: z.coerce.number().int().min(7).max(90).default(30) });
const productsSchema = paginationSchema.extend({
  search: z.string().trim().max(100).optional(),
  category: z.string().trim().max(80).optional(),
});

/** Sign-up, sign-in and the affiliate's own panel, served on the website of the brand they joined. */
@Public()
@Controller('store/affiliate')
export class AffiliatePanelController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storefronts: StorefrontsService,
    private readonly auth: AffiliateAuthService,
    private readonly affiliates: AffiliatesService,
    private readonly ledger: AffiliateLedger,
  ) {}

  private async store(h: StoreHeaders) {
    const sf = h['x-storefront']
      ? await this.storefronts.resolveBySlug(h['x-storefront'])
      : await this.storefronts.resolveByHost(h['x-storefront-host'] ?? h.host ?? '');
    if (!sf) throw new NotFoundException('Unknown storefront');
    return sf;
  }

  private async signedIn(h: StoreHeaders) {
    const sf = await this.store(h);
    return { sf, me: await this.auth.require(sf, h.authorization) };
  }

  // ───────────── Public ─────────────

  /** What the website shows about the program. */
  @Get('program')
  async program(@Headers() h: StoreHeaders) {
    const p = await this.affiliates.program((await this.store(h)).id);
    if (!p.enabled) return { enabled: false as const };
    return {
      enabled: true as const,
      selfRegister: p.selfRegister,
      autoApprove: p.autoApprove,
      commission: { type: p.commissionType, value: p.commissionValue },
      cookieDays: p.cookieDays,
      returnDays: p.returnDays,
      minWithdrawal: p.minWithdrawal,
      payoutMethods: p.payoutMethods,
      coupons: p.coupons.enabled,
      page: p.page,
    };
  }

  /** A shopper arrived through an affiliate's link. Tells the website how long to remember it. */
  @Post('click')
  @HttpCode(200)
  async click(@Headers() h: StoreHeaders, @Body(new ZodPipe(clickSchema)) body: z.infer<typeof clickSchema>) {
    const sf = await this.store(h);
    const p = await this.affiliates.program(sf.id);
    const a = p.enabled && (await this.prisma.affiliate.findFirst({ where: { storefrontId: sf.id, code: body.code, status: 'ACTIVE' } }));
    if (!a) return { valid: false as const };
    if (body.count) {
      const day = { affiliateId: a.id, date: indianDay() };
      await this.prisma.affiliateClickDay.upsert({
        where: { affiliateId_date: day },
        create: { ...day, clicks: 1 },
        update: { clicks: { increment: 1 } },
      });
    }
    return { valid: true as const, code: a.code, days: p.cookieDays };
  }

  @Post('register')
  async register(@Headers() h: StoreHeaders, @Body(new ZodPipe(registerSchema)) body: RegisterInput) {
    return this.auth.register(await this.store(h), body);
  }

  @Post('login')
  @HttpCode(200)
  async login(@Headers() h: StoreHeaders, @Body(new ZodPipe(loginSchema)) body: z.infer<typeof loginSchema>) {
    return this.auth.login(await this.store(h), body.email, body.password);
  }

  @Post('forgot')
  @HttpCode(200)
  async forgot(@Headers() h: StoreHeaders, @Body(new ZodPipe(forgotSchema)) body: z.infer<typeof forgotSchema>) {
    return this.auth.forgot(await this.store(h), body.email);
  }

  @Post('reset')
  @HttpCode(200)
  async reset(@Headers() h: StoreHeaders, @Body(new ZodPipe(resetSchema)) body: z.infer<typeof resetSchema>) {
    return this.auth.reset(await this.store(h), body.email, body.code, body.password);
  }

  // ───────────── Panel ─────────────

  @Get('me')
  async me(@Headers() h: StoreHeaders) {
    const { sf, me } = await this.signedIn(h);
    await this.ledger.release({ affiliateId: me.id });
    const [program, balance, base] = await Promise.all([
      this.affiliates.program(sf.id),
      this.ledger.balance(me.id),
      this.affiliates.siteUrl(sf.id),
    ]);
    const {
      commissionType: _t,
      commissionValue: _v,
      minWithdrawal: _m,
      selfRegistered: _s,
      lastLoginAt: _l,
      ...own
    } = present(me, program);
    return {
      affiliate: own,
      balance,
      link: shareLink(base, me.code),
      program: {
        enabled: program.enabled,
        cookieDays: program.cookieDays,
        returnDays: program.returnDays,
        requirePaid: program.requirePaid,
        payoutMethods: program.payoutMethods,
        coupons: program.coupons,
        terms: program.page.terms,
        panel: program.panel,
      },
    };
  }

  @Get('activity')
  async activity(@Headers() h: StoreHeaders, @Query(new ZodPipe(daysSchema)) q: z.infer<typeof daysSchema>) {
    return this.affiliates.activity((await this.signedIn(h)).me.id, q.days);
  }

  /** The products this affiliate earns on, with their commission and link for each. */
  @Get('products')
  async products(@Headers() h: StoreHeaders, @Query(new ZodPipe(productsSchema)) q: z.infer<typeof productsSchema>) {
    const { sf, me } = await this.signedIn(h);
    // Being an affiliate does not open a private brand's catalogue; anyone may be able to sign up as one.
    if (sf.isPrivate) return { items: [], total: 0, page: q.page, pageSize: q.pageSize };
    const [rules, base] = await Promise.all([this.ledger.rules(this.prisma, me), this.affiliates.siteUrl(sf.id)]);
    const ids = (key: 'productId' | 'categoryId') => rules.assigned.flatMap((a) => a[key] ?? []);
    const has = { contains: q.search, mode: 'insensitive' as const };
    const where: Prisma.StorefrontProductWhereInput = {
      storefrontId: sf.id,
      isVisible: true,
      product: {
        status: 'ACTIVE',
        category: q.category ? { slug: q.category } : undefined,
        AND: [
          ...(q.search ? [{ OR: [{ name: has }, { sku: has }] }] : []),
          ...(rules.assigned.length ? [{ OR: [{ id: { in: ids('productId') } }, { categoryId: { in: ids('categoryId') } }] }] : []),
        ],
      },
    };
    const [rows, total] = await Promise.all([
      this.prisma.storefrontProduct.findMany({
        where,
        include: {
          product: { include: { category: { select: { name: true, slug: true } }, images: { orderBy: { sortOrder: 'asc' }, take: 1 } } },
        },
        orderBy: { product: { createdAt: 'desc' } },
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.storefrontProduct.count({ where }),
    ]);
    return {
      items: rows.map((r) => {
        const price = presentPrice(Number(r.price), Number(r.discountPercent), sf.priceDisplay).finalPrice;
        const rate = rateFor(rules, { productId: r.product.id, categoryId: r.product.categoryId });
        return {
          sku: r.product.sku,
          name: r.product.name,
          category: r.product.category,
          imageUrl: r.product.images[0]?.url ?? null,
          price,
          rate: { type: rate.type, value: rate.value },
          /** On one piece at today's price. */
          earns: commissionOn(rate, 1, price),
          link: shareLink(base, me.code, `/products/${encodeURIComponent(r.product.sku)}`),
        };
      }),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  /** Orders this affiliate brought in. Nothing about the customer is shown. */
  @Get('orders')
  async orders(@Headers() h: StoreHeaders, @Query(new ZodPipe(paginationSchema)) q: z.infer<typeof paginationSchema>) {
    const { sf, me } = await this.signedIn(h);
    const list = await this.affiliates.referrals(sf.id, { ...q, affiliateId: me.id });
    return {
      ...list,
      items: list.items.map(({ affiliate: _a, sale, ...r }) => ({
        ...r,
        order: { number: sale.number, status: sale.status },
      })),
    };
  }

  @Get('wallet')
  async wallet(@Headers() h: StoreHeaders, @Query(new ZodPipe(paginationSchema)) q: z.infer<typeof paginationSchema>) {
    const { me } = await this.signedIn(h);
    const list = await this.affiliates.wallet(me.id, q.page, q.pageSize);
    return { ...list, items: list.items.map(({ createdBy: _c, ...e }) => e) };
  }

  @Get('withdrawals')
  async withdrawals(@Headers() h: StoreHeaders, @Query(new ZodPipe(paginationSchema)) q: z.infer<typeof paginationSchema>) {
    const { sf, me } = await this.signedIn(h);
    const list = await this.affiliates.withdrawals(sf.id, { ...q, affiliateId: me.id });
    return { ...list, items: list.items.map(({ affiliate: _a, processedBy: _p, ...w }) => w) };
  }

  @Post('withdrawals')
  async withdraw(@Headers() h: StoreHeaders, @Body(new ZodPipe(withdrawSchema)) body: WithdrawInput) {
    const { processedBy: _p, ...w } = await this.affiliates.withdraw((await this.signedIn(h)).me, body);
    return w;
  }

  @Get('coupons')
  async coupons(@Headers() h: StoreHeaders) {
    return this.affiliates.coupons((await this.signedIn(h)).me.id);
  }

  @Post('coupons')
  async createCoupon(@Headers() h: StoreHeaders, @Body(new ZodPipe(affiliateCouponSchema)) body: AffiliateCouponInput) {
    return this.affiliates.createCoupon((await this.signedIn(h)).me, body);
  }

  @Patch('coupons/:id')
  async toggleCoupon(
    @Headers() h: StoreHeaders,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(activeSchema)) body: z.infer<typeof activeSchema>,
  ) {
    return this.affiliates.toggleCoupon((await this.signedIn(h)).me.id, id, body.isActive);
  }

  @Patch('me')
  async updateMe(@Headers() h: StoreHeaders, @Body(new ZodPipe(profileSchema)) body: z.infer<typeof profileSchema>) {
    const { me } = await this.signedIn(h);
    await this.prisma.affiliate.update({ where: { id: me.id }, data: body });
    return { ok: true };
  }

  @Put('payout')
  async setPayout(@Headers() h: StoreHeaders, @Body(new ZodPipe(payoutSchema)) body: PayoutDetails) {
    const { me } = await this.signedIn(h);
    await this.prisma.affiliate.update({ where: { id: me.id }, data: { payout: body } });
    return { ok: true };
  }

  @Put('password')
  async setPassword(@Headers() h: StoreHeaders, @Body(new ZodPipe(changePasswordSchema)) body: z.infer<typeof changePasswordSchema>) {
    return this.auth.changePassword((await this.signedIn(h)).me, body.currentPassword, body.newPassword);
  }
}
