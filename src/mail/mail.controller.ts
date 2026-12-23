import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CurrentUser, SuperAdminOnly } from '../common/decorators';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import type { MailAccount, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { emailLayout, MailService, PURPOSES } from './mail.service';
import { seal } from './secret-box';

/** Ready-made server settings; OTHER means the owner types them. */
export const PROVIDER_PRESETS = {
  GMAIL: { host: 'smtp.gmail.com', port: 465, secure: true },
  HOSTINGER: { host: 'smtp.hostinger.com', port: 465, secure: true },
} as const;

const ORDER_STAGES = ['PROCESSING', 'VERIFIED', 'PACKED', 'SHIPPED', 'DELIVERED', 'COMPLETED', 'CANCELLED'] as const;
export const ORDER_EMAIL_KEY = 'mail.orderUpdates';
export const orderEmailSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  stages: z.array(z.enum(ORDER_STAGES)).default(['SHIPPED', 'COMPLETED', 'CANCELLED']),
});
export type OrderEmailSettings = z.infer<typeof orderEmailSettingsSchema>;

const accountSchema = z.object({
  name: z.string().trim().min(1).max(60),
  provider: z.enum(['GMAIL', 'HOSTINGER', 'OTHER']),
  host: z.string().trim().max(200).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  secure: z.boolean().optional(),
  username: z.string().trim().min(1).max(200),
  /** Required when adding; leave out when editing to keep the saved one. */
  password: z.string().min(1).max(500).optional(),
  fromName: z.string().trim().min(1).max(80),
  fromEmail: z.email(),
  replyTo: z.email().nullable().optional(),
  isDefault: z.boolean().optional(),
  isEnabled: z.boolean().optional(),
});
type AccountInput = z.infer<typeof accountSchema>;

const routesSchema = z.object({
  routes: z.array(z.object({ purpose: z.enum(PURPOSES as [string, ...string[]]), accountId: z.uuid().nullable() })),
  orderUpdates: orderEmailSettingsSchema.optional(),
});

const testSchema = z.object({ to: z.email() });

/** Never send the stored password back. */
const view = ({ passwordEnc, ...a }: MailAccount & { routes?: { purpose: string }[] }) => ({
  ...a,
  hasPassword: !!passwordEnc,
  purposes: a.routes?.map((r) => r.purpose) ?? [],
});

function serverFor(body: AccountInput) {
  if (body.provider !== 'OTHER') return PROVIDER_PRESETS[body.provider];
  if (!body.host) throw new BadRequestException('Enter the SMTP server for this mailbox');
  const port = body.port ?? 465;
  return { host: body.host, port, secure: body.secure ?? port === 465 };
}

export async function readOrderEmailSettings(prisma: PrismaService): Promise<OrderEmailSettings> {
  const row = await prisma.appSetting.findUnique({ where: { key: ORDER_EMAIL_KEY } });
  return orderEmailSettingsSchema.parse(row?.value ?? {});
}

/** Mailboxes the system sends from, and which one sends what. Owner only. */
@SuperAdminOnly()
@Controller('admin/mail')
export class MailController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  @Get()
  async overview() {
    const [accounts, routes, orderUpdates] = await Promise.all([
      this.prisma.mailAccount.findMany({ include: { routes: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }),
      this.prisma.mailRoute.findMany(),
      readOrderEmailSettings(this.prisma),
    ]);
    return {
      accounts: accounts.map(view),
      routes: PURPOSES.map((purpose) => ({ purpose, accountId: routes.find((r) => r.purpose === purpose)?.accountId ?? null })),
      orderUpdates,
      presets: PROVIDER_PRESETS,
    };
  }

  @Post('accounts')
  async create(@Body(new ZodPipe(accountSchema)) body: AccountInput) {
    if (!body.password) throw new BadRequestException('Enter the mailbox password or app password');
    return this.prisma.$transaction(async (tx) => {
      // The first mailbox is always the default.
      const isDefault = body.isDefault || (await tx.mailAccount.count()) === 0;
      if (isDefault) await tx.mailAccount.updateMany({ data: { isDefault: false } });
      const a = await tx.mailAccount.create({
        data: {
          name: body.name,
          provider: body.provider,
          ...serverFor(body),
          username: body.username,
          passwordEnc: seal(body.password!),
          fromName: body.fromName,
          fromEmail: body.fromEmail.toLowerCase(),
          replyTo: body.replyTo ?? null,
          isDefault,
          isEnabled: body.isEnabled ?? true,
        },
        include: { routes: true },
      });
      return view(a);
    });
  }

  @Patch('accounts/:id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(patchSchema(accountSchema))) body: Partial<AccountInput>) {
    const current = await this.prisma.mailAccount.findUnique({ where: { id } });
    if (!current) throw new NotFoundException();
    if (body.isDefault === false && current.isDefault) throw new BadRequestException('Make another mailbox the default instead');
    if (body.isEnabled === false && current.isDefault) throw new BadRequestException('The default mailbox cannot be turned off');
    const provider = body.provider ?? current.provider;
    const server =
      body.provider || body.host || body.port || body.secure !== undefined
        ? serverFor({
            ...body,
            provider,
            host: body.host ?? current.host,
            port: body.port ?? current.port,
            secure: body.secure ?? current.secure,
          } as AccountInput)
        : {};
    return this.prisma.$transaction(async (tx) => {
      if (body.isDefault) await tx.mailAccount.updateMany({ data: { isDefault: false } });
      const a = await tx.mailAccount.update({
        where: { id },
        data: {
          name: body.name,
          provider: body.provider,
          ...server,
          username: body.username,
          passwordEnc: body.password ? seal(body.password) : undefined,
          fromName: body.fromName,
          fromEmail: body.fromEmail?.toLowerCase(),
          replyTo: body.replyTo,
          isDefault: body.isDefault || undefined,
          isEnabled: body.isEnabled,
        },
        include: { routes: true },
      });
      return view(a);
    });
  }

  @Delete('accounts/:id')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    const a = await this.prisma.mailAccount.findUnique({ where: { id } });
    if (!a) throw new NotFoundException();
    if (a.isDefault && (await this.prisma.mailAccount.count()) > 1) {
      throw new BadRequestException('Make another mailbox the default before deleting this one');
    }
    await this.prisma.mailAccount.delete({ where: { id } });
  }

  /** Sends a test email and remembers whether it worked. */
  @Post('accounts/:id/test')
  @HttpCode(200)
  async test(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(testSchema)) body: z.infer<typeof testSchema>,
    @CurrentUser() user: AuthUser,
  ) {
    const account = await this.prisma.mailAccount.findUnique({ where: { id } });
    if (!account) throw new NotFoundException();
    const body2 = emailLayout({
      heading: 'Your mailbox works',
      lines: [
        `This test was sent from "${account.name}" (${account.fromEmail}) by ${user.name}.`,
        'Emails set to use this mailbox will now go out from here.',
      ],
    });
    try {
      await this.mail.sendWith(account, { to: body.to, subject: `Test email from ${account.fromName}`, ...body2 }, 'TEST');
      await this.prisma.mailAccount.update({ where: { id }, data: { lastTestAt: new Date(), lastTestOk: true, lastError: null } });
      return { ok: true };
    } catch (e) {
      const message = (e as Error).message.slice(0, 500);
      await this.prisma.mailAccount.update({ where: { id }, data: { lastTestAt: new Date(), lastTestOk: false, lastError: message } });
      return { ok: false, error: message };
    }
  }

  /** Which mailbox sends each purpose (null = the default), and which order stages email customers. */
  @Put('routes')
  async setRoutes(@Body(new ZodPipe(routesSchema)) body: z.infer<typeof routesSchema>) {
    await this.prisma.$transaction(async (tx) => {
      for (const r of body.routes) {
        const purpose = r.purpose as (typeof PURPOSES)[number];
        if (r.accountId) {
          await tx.mailRoute.upsert({
            where: { purpose },
            create: { purpose, accountId: r.accountId },
            update: { accountId: r.accountId },
          });
        } else {
          await tx.mailRoute.deleteMany({ where: { purpose } });
        }
      }
      if (body.orderUpdates) {
        const value = body.orderUpdates as Prisma.InputJsonValue;
        await tx.appSetting.upsert({ where: { key: ORDER_EMAIL_KEY }, create: { key: ORDER_EMAIL_KEY, value }, update: { value } });
      }
    });
    return this.overview();
  }
}
