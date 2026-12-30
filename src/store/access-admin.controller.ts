import {
  Body,
  Controller,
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
import { PERMISSIONS, type Permission } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { MailService } from '../mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import { accessSettingsSchema, readAccessSettings, writeAccessSettings } from '../storefronts/access-settings';
import { accountSchema, approveSchema, linkSchema, listAccessSchema, rejectSchema, StoreAccessService } from './access.service';
import { acceptSchema, declineSchema, listRequestsSchema, OrderRequestsService } from './order-requests.service';

const settingsSchema = accessSettingsSchema.extend({ isPrivate: z.boolean() });
const extendSchema = z.object({ expiresAt: linkSchema.shape.expiresAt });

/**
 * A private brand for the office: who may see its products (`access.manage`), and the orders they ask for
 * (`sales.read`, `sales.write`). Only the owner makes a brand private or public.
 */
@Controller('admin/storefronts/:storefrontId/access')
export class AccessAdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: StoreAccessService,
    private readonly requests: OrderRequestsService,
    private readonly mail: MailService,
  ) {}

  private async store(user: AuthUser, id: string, ...anyOf: Permission[]) {
    const sf = await this.prisma.storefront.findUnique({ where: { id } });
    if (!sf) throw new NotFoundException();
    if (!anyOf.some((p) => hasPermission(user, p, sf.companyId))) throw new ForbiddenException(`Missing permission ${anyOf[0]}`);
    return sf;
  }

  private async settingsView(sf: { id: string; isPrivate: boolean; settings: unknown }) {
    return {
      isPrivate: sf.isPrivate,
      ...readAccessSettings(sf.settings),
      siteUrl: await this.access.siteUrl(sf.id),
      /** Customers sign in with a code sent by email, so without a mailbox only links and temporary accounts work. */
      emailReady: await this.mail.canSend('LOGIN_CODE'),
    };
  }

  @Get('settings')
  async settings(@CurrentUser() user: AuthUser, @Param('storefrontId', ParseUUIDPipe) sfId: string) {
    return this.settingsView(await this.store(user, sfId, PERMISSIONS.accessManage, PERMISSIONS.salesRead));
  }

  @SuperAdminOnly()
  @Put('settings')
  async saveSettings(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Body(new ZodPipe(settingsSchema)) body: z.infer<typeof settingsSchema>,
  ) {
    const sf = await this.store(user, sfId, PERMISSIONS.accessManage);
    const { isPrivate, ...access } = body;
    return this.settingsView(
      await this.prisma.storefront.update({
        where: { id: sfId },
        data: { isPrivate, settings: writeAccessSettings(sf.settings, access) as Prisma.InputJsonValue },
      }),
    );
  }

  // ───────────── Customers ─────────────

  @Get('customers')
  async customers(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Query(new ZodPipe(listAccessSchema)) q: z.infer<typeof listAccessSchema>,
  ) {
    await this.store(user, sfId, PERMISSIONS.accessManage);
    return this.access.list(sfId, q);
  }

  /** Lets someone in, or changes until when. */
  @Post('customers/:id/approve')
  @HttpCode(200)
  async approve(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(approveSchema)) body: z.infer<typeof approveSchema>,
  ) {
    return this.access.approve(await this.store(user, sfId, PERMISSIONS.accessManage), id, body.expiresAt, user.name);
  }

  @Post('customers/:id/reject')
  @HttpCode(200)
  async reject(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(rejectSchema)) body: z.infer<typeof rejectSchema>,
  ) {
    return this.access.reject(await this.store(user, sfId, PERMISSIONS.accessManage), id, body.note, user.name);
  }

  @Post('customers/:id/revoke')
  @HttpCode(200)
  async revoke(@CurrentUser() user: AuthUser, @Param('storefrontId', ParseUUIDPipe) sfId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.access.revoke(await this.store(user, sfId, PERMISSIONS.accessManage), id, user.name);
  }

  @Post('customers/:id/password')
  @HttpCode(200)
  async password(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.access.resetPassword(await this.store(user, sfId, PERMISSIONS.accessManage), id);
  }

  // ───────────── Temporary access ─────────────

  @Post('accounts')
  async createAccount(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Body(new ZodPipe(accountSchema)) body: z.infer<typeof accountSchema>,
  ) {
    return this.access.createAccount(await this.store(user, sfId, PERMISSIONS.accessManage), body, user.name);
  }

  @Get('links')
  async links(@CurrentUser() user: AuthUser, @Param('storefrontId', ParseUUIDPipe) sfId: string) {
    return this.access.links(await this.store(user, sfId, PERMISSIONS.accessManage));
  }

  @Post('links')
  async createLink(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Body(new ZodPipe(linkSchema)) body: z.infer<typeof linkSchema>,
  ) {
    return this.access.createLink(await this.store(user, sfId, PERMISSIONS.accessManage), body, user.name);
  }

  @Patch('links/:id')
  async extendLink(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(extendSchema)) body: z.infer<typeof extendSchema>,
  ) {
    return this.access.updateLink(await this.store(user, sfId, PERMISSIONS.accessManage), id, body);
  }

  @Post('links/:id/revoke')
  @HttpCode(200)
  async revokeLink(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.access.updateLink(await this.store(user, sfId, PERMISSIONS.accessManage), id, { revoke: true });
  }

  // ───────────── Order requests ─────────────

  @Get('orders')
  async orders(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Query(new ZodPipe(listRequestsSchema)) q: z.infer<typeof listRequestsSchema>,
  ) {
    await this.store(user, sfId, PERMISSIONS.salesRead);
    return this.requests.list(sfId, q);
  }

  @Get('orders/:id')
  async order(@CurrentUser() user: AuthUser, @Param('storefrontId', ParseUUIDPipe) sfId: string, @Param('id', ParseUUIDPipe) id: string) {
    await this.store(user, sfId, PERMISSIONS.salesRead);
    return this.requests.get(sfId, id);
  }

  @Post('orders/:id/accept')
  @HttpCode(200)
  async accept(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(acceptSchema)) body: z.infer<typeof acceptSchema>,
  ) {
    return this.requests.accept(await this.store(user, sfId, PERMISSIONS.salesWrite), id, body, user);
  }

  @Post('orders/:id/reject')
  @HttpCode(200)
  async decline(
    @CurrentUser() user: AuthUser,
    @Param('storefrontId', ParseUUIDPipe) sfId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(declineSchema)) body: z.infer<typeof declineSchema>,
  ) {
    return this.requests.reject(await this.store(user, sfId, PERMISSIONS.salesWrite), id, body.reply, user.name);
  }
}

/** What is waiting in every brand this person looks after, for the number beside the menu item. */
@Controller('admin/store-access')
export class AccessSummaryController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('summary')
  async summary(@CurrentUser() user: AuthUser) {
    const stores = await this.prisma.storefront.findMany({ select: { id: true, companyId: true, isPrivate: true } });
    const [access, orders] = await Promise.all([
      this.prisma.storeAccess.groupBy({ by: ['storefrontId'], where: { status: 'PENDING' }, _count: true }),
      this.prisma.orderRequest.groupBy({ by: ['storefrontId'], where: { status: 'PENDING' }, _count: true }),
    ]);
    const count = (rows: { storefrontId: string; _count: number }[], id: string) => rows.find((r) => r.storefrontId === id)?._count ?? 0;
    return stores
      .map((s) => ({
        storefrontId: s.id,
        isPrivate: s.isPrivate,
        access: hasPermission(user, PERMISSIONS.accessManage, s.companyId) ? count(access, s.id) : null,
        orders: hasPermission(user, PERMISSIONS.salesRead, s.companyId) ? count(orders, s.id) : null,
      }))
      .filter((s) => s.access !== null || s.orders !== null);
  }
}
