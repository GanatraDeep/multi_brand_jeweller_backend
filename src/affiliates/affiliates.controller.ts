import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { hasPermission } from '../auth/permissions.guard';
import { type AuthUser, CurrentUser, SuperAdminOnly } from '../common/decorators';
import { paginationSchema } from '../common/pagination';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import {
  type AssignInput,
  adjustSchema,
  assignSchema,
  type CreateAffiliateInput,
  createAffiliateSchema,
  listAffiliatesSchema,
  listReferralsSchema,
  listWithdrawalsSchema,
  paySchema,
  type RateInput,
  rateSchema,
  rejectSchema,
  type UpdateAffiliateInput,
  updateAffiliateSchema,
} from './affiliates.schemas';
import { AffiliatesService } from './affiliates.service';
import { AffiliateLedger } from './ledger.service';
import { type ProgramSettings, programSchema } from './program';

const statusSchema = z.object({ status: z.enum(['ACTIVE', 'SUSPENDED', 'REJECTED']) });
const activeSchema = z.object({ isActive: z.boolean() });

/**
 * A brand's affiliates, for the office. Needs `affiliates.manage` in the brand's company; the program's rules and
 * brand-wide rates are the owner's.
 */
@Controller('admin/storefronts/:storefrontId/affiliates')
export class AffiliatesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly affiliates: AffiliatesService,
    private readonly ledger: AffiliateLedger,
  ) {}

  private async store(user: AuthUser, id: string) {
    const sf = await this.prisma.storefront.findUnique({ where: { id }, select: { id: true, name: true, companyId: true } });
    if (!sf) throw new NotFoundException();
    if (!hasPermission(user, PERMISSIONS.affiliatesManage, sf.companyId))
      throw new ForbiddenException(`Missing permission ${PERMISSIONS.affiliatesManage}`);
    return sf;
  }

  @Get('program')
  async program(@CurrentUser() user: AuthUser, @Param('storefrontId', ParseUUIDPipe) sfId: string) {
    await this.store(user, sfId);
    return { settings: await this.affiliates.program(sfId), siteUrl: await this.affiliates.siteUrl(sfId) };
  }

  @SuperAdminOnly()
  @Put('program')
  async saveProgram(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Body(new ZodPipe(programSchema)) body: ProgramSettings,
  ) {
    await this.store(user, sfId);
    return { settings: await this.affiliates.saveProgram(sfId, body), siteUrl: await this.affiliates.siteUrl(sfId) };
  }

  @Get('overview')
  async overview(@CurrentUser() user: AuthUser, @Param('storefrontId', ParseUUIDPipe) sfId: string) {
    await this.store(user, sfId);
    return this.affiliates.overview(sfId);
  }

  @Get('orders')
  async orders(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Query(new ZodPipe(listReferralsSchema)) q: z.infer<typeof listReferralsSchema>,
  ) {
    await this.store(user, sfId);
    return this.affiliates.referrals(sfId, q);
  }

  // ───────────── Withdrawals ─────────────

  @Get('withdrawals')
  async withdrawals(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Query(new ZodPipe(listWithdrawalsSchema)) q: z.infer<typeof listWithdrawalsSchema>,
  ) {
    await this.store(user, sfId);
    return this.affiliates.withdrawals(sfId, q);
  }

  /** Records that a request was paid outside the system, with the payment reference. */
  @Post('withdrawals/:withdrawalId/pay')
  @HttpCode(200)
  async pay(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('withdrawalId', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(paySchema)) body: z.infer<typeof paySchema>,
  ) {
    return this.affiliates.pay(await this.store(user, sfId), id, body, user.name);
  }

  @Post('withdrawals/:withdrawalId/reject')
  @HttpCode(200)
  async reject(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('withdrawalId', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(rejectSchema)) body: z.infer<typeof rejectSchema>,
  ) {
    return this.affiliates.reject(await this.store(user, sfId), id, body.note, user.name);
  }

  // ───────────── Rates ─────────────

  /** Brand-wide special rates, or one affiliate's with `affiliateId`. */
  @Get('rates')
  async rates(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Query('affiliateId', new ParseUUIDPipe({ optional: true })) affiliateId?: string,
  ) {
    await this.store(user, sfId);
    return this.affiliates.rates(sfId, affiliateId ?? null);
  }

  @Post('rates')
  async setRate(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Body(new ZodPipe(rateSchema)) body: RateInput,
  ) {
    await this.store(user, sfId);
    if (!body.affiliateId && !user.isSuperAdmin) throw new ForbiddenException('Only the owner can set rates for every affiliate');
    return this.affiliates.setRate(sfId, body);
  }

  @Delete('rates/:rateId')
  @HttpCode(204)
  async removeRate(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('rateId', ParseUUIDPipe) rateId: string,
  ) {
    await this.store(user, sfId);
    await this.affiliates.removeRate(sfId, rateId, { ownOnly: !user.isSuperAdmin });
  }

  // ───────────── Affiliates ─────────────

  @Get()
  async list(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Query(new ZodPipe(listAffiliatesSchema)) q: z.infer<typeof listAffiliatesSchema>,
  ) {
    await this.store(user, sfId);
    return this.affiliates.list(sfId, q);
  }

  /** Adds an affiliate by hand; they can sign in straight away. */
  @Post()
  async create(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Body(new ZodPipe(createAffiliateSchema)) body: CreateAffiliateInput,
  ) {
    const sf = await this.store(user, sfId);
    const a = await this.affiliates.create(sf, { ...body, status: 'ACTIVE', selfRegistered: false });
    return this.affiliates.detail(sfId, a.id);
  }

  @Get(':id')
  async get(@CurrentUser() user: AuthUser, @Param('storefrontId', ParseUUIDPipe) sfId: string, @Param('id', ParseUUIDPipe) id: string) {
    await this.store(user, sfId);
    return this.affiliates.detail(sfId, id);
  }

  @Patch(':id')
  async update(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateAffiliateSchema)) body: UpdateAffiliateInput,
  ) {
    await this.store(user, sfId);
    return this.affiliates.update(sfId, id, body);
  }

  @Post(':id/status')
  @HttpCode(200)
  async setStatus(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(statusSchema)) body: z.infer<typeof statusSchema>,
  ) {
    return this.affiliates.setStatus(await this.store(user, sfId), id, body.status);
  }

  @Get(':id/assignments')
  async assignments(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.store(user, sfId);
    return this.affiliates.assignments(sfId, id);
  }

  @Post(':id/assignments')
  async assign(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(assignSchema)) body: AssignInput,
  ) {
    await this.store(user, sfId);
    return this.affiliates.assign(sfId, id, body);
  }

  @Delete(':id/assignments/:assignmentId')
  @HttpCode(204)
  async unassign(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('assignmentId', ParseUUIDPipe) assignmentId: string,
  ) {
    await this.store(user, sfId);
    await this.affiliates.unassign(sfId, id, assignmentId);
  }

  @Get(':id/wallet')
  async wallet(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(paginationSchema)) q: z.infer<typeof paginationSchema>,
  ) {
    await this.store(user, sfId);
    await this.affiliates.find(sfId, id);
    return this.affiliates.wallet(id, q.page, q.pageSize);
  }

  /** Adds money to a wallet or takes it out by hand, with a reason the affiliate sees. */
  @Post(':id/adjust')
  async adjust(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(adjustSchema)) body: z.infer<typeof adjustSchema>,
  ) {
    await this.store(user, sfId);
    await this.affiliates.find(sfId, id);
    await this.ledger.adjust(id, body.amount, body.note, user.name);
    return this.affiliates.detail(sfId, id);
  }

  @Get(':id/coupons')
  async coupons(@CurrentUser() user: AuthUser, @Param('storefrontId', ParseUUIDPipe) sfId: string, @Param('id', ParseUUIDPipe) id: string) {
    await this.store(user, sfId);
    await this.affiliates.find(sfId, id);
    return this.affiliates.coupons(id);
  }

  @Patch(':id/coupons/:couponId')
  async toggleCoupon(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('couponId', ParseUUIDPipe) couponId: string,
    @Body(new ZodPipe(activeSchema)) body: z.infer<typeof activeSchema>,
  ) {
    await this.store(user, sfId);
    await this.affiliates.find(sfId, id);
    return this.affiliates.toggleCoupon(id, couponId, body.isActive);
  }
}
