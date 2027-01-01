import { BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, Patch, Post, Put } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { AuthUser, CurrentUser, Public } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

const loginSchema = z.object({ email: z.email(), password: z.string().min(1) });
const emailSchema = z.object({ email: z.email() });
const code = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code');
const newPassword = z.string().min(8, 'Use at least 8 characters').max(100);
const resetSchema = z.object({ email: z.email(), code, password: newPassword });
const codeLoginSchema = z.object({ email: z.email(), code });
const profileSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  phone: z.string().trim().max(20).nullable().optional(),
  avatarUrl: z.string().max(500).nullable().optional(),
  email: z.email().optional(),
  /** Needed to change the email. */
  currentPassword: z.string().optional(),
});
const passwordSchema = z.object({ currentPassword: z.string().min(1), newPassword });

const id = z.string().min(1).max(40);
const title = z.string().trim().max(60);
/**
 * Sidebar layout as an ordered list: a heading starts a section, a sub-heading starts a group inside it,
 * and links with `sub: true` sit in the group above them. Links not listed (new pages) are shown at the end.
 */
const sidebarRowSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('h'), id, title }),
  z.object({ t: z.literal('s'), id, title }),
  z.object({ t: z.literal('l'), key: id, label: title.optional(), sub: z.boolean().optional() }),
]);
/** How a person likes a list page: layout, image size, visible columns, page size. */
const viewSchema = z.object({
  layout: z.enum(['grid', 'list']).optional(),
  imageSize: z.enum(['none', 'sm', 'md', 'lg']).optional(),
  columns: z.array(id).max(30).optional(),
  pageSize: z.number().int().min(5).max(200).optional(),
});

/** Which dashboard cards and panels a person sees, in order. Unknown keys are ignored by the admin. */
const dashboardSchema = z.object({
  cards: z.array(id).max(30),
  panels: z.array(id).max(30),
  days: z.number().int().min(1).max(366).optional(),
});

export const preferencesSchema = z.object({
  dashboard: dashboardSchema.nullable().optional(),
  views: z.record(id, viewSchema).nullable().optional(),
  sidebar: z
    .object({ rows: z.array(sidebarRowSchema).max(200), hidden: z.array(id).max(100).default([]) })
    .nullable()
    .optional(),
});

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly prisma: PrismaService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body(new ZodPipe(loginSchema)) body: z.infer<typeof loginSchema>) {
    return this.auth.login(body.email, body.password);
  }

  /** What the login page can offer: password reset and sign-in codes need a mailbox. */
  @Public()
  @Get('options')
  options() {
    return this.auth.options();
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(200)
  forgot(@Body(new ZodPipe(emailSchema)) body: z.infer<typeof emailSchema>) {
    return this.auth.sendCode(body.email, 'PASSWORD_RESET');
  }

  @Public()
  @Post('reset-password')
  @HttpCode(200)
  reset(@Body(new ZodPipe(resetSchema)) body: z.infer<typeof resetSchema>) {
    return this.auth.resetPassword(body.email, body.code, body.password);
  }

  @Public()
  @Post('login-code')
  @HttpCode(200)
  sendLoginCode(@Body(new ZodPipe(emailSchema)) body: z.infer<typeof emailSchema>) {
    return this.auth.sendCode(body.email, 'LOGIN');
  }

  @Public()
  @Post('login-code/verify')
  @HttpCode(200)
  loginWithCode(@Body(new ZodPipe(codeLoginSchema)) body: z.infer<typeof codeLoginSchema>) {
    return this.auth.loginWithCode(body.email, body.code);
  }

  /** Updates the signed-in user's own name, phone, photo or email. */
  @Patch('me')
  async updateMe(@CurrentUser() user: AuthUser, @Body(new ZodPipe(profileSchema)) body: z.infer<typeof profileSchema>) {
    const email = body.email?.toLowerCase();
    if (email && email !== user.email) {
      const me = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      if (!body.currentPassword || !(await bcrypt.compare(body.currentPassword, me.passwordHash))) {
        throw new BadRequestException('Enter your current password to change your email');
      }
      if (await this.prisma.user.findUnique({ where: { email } })) throw new ConflictException('Another user already has this email');
    }
    return this.prisma.user.update({
      where: { id: user.id },
      data: { name: body.name, phone: body.phone, avatarUrl: body.avatarUrl, email },
      select: { id: true, name: true, email: true, phone: true, avatarUrl: true },
    });
  }

  /** Signs out the user's other devices; this one goes on with the returned token. */
  @Put('me/password')
  async changePassword(@CurrentUser() user: AuthUser, @Body(new ZodPipe(passwordSchema)) body: z.infer<typeof passwordSchema>) {
    return this.auth.changePassword(user.id, body.currentPassword, body.newPassword);
  }

  /** Current user with the companies they can access. `accessToken` is set when it is time to renew the sign-in. */
  @Get('me')
  async me(@CurrentUser() user: AuthUser, @Headers('authorization') authorization: string) {
    const companies = await this.prisma.company.findMany({
      where: user.isSuperAdmin ? {} : { id: { in: user.memberships.map((m) => m.companyId) } },
      select: { id: true, name: true, slug: true },
      orderBy: { name: 'asc' },
    });
    const { preferences, phone, avatarUrl } = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { preferences: true, phone: true, avatarUrl: true },
    });
    return { ...user, phone, avatarUrl, companies, preferences, accessToken: await this.auth.renew(user.id, authorization) };
  }

  /** Saves the signed-in user's own settings; keys left out are kept, null clears one. */
  @Put('me/preferences')
  async setPreferences(@CurrentUser() user: AuthUser, @Body(new ZodPipe(preferencesSchema)) body: z.infer<typeof preferencesSchema>) {
    const current = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { preferences: true } });
    const merged: Record<string, unknown> = { ...((current.preferences ?? {}) as Record<string, unknown>) };
    for (const [k, v] of Object.entries(body)) {
      if (v === null) delete merged[k];
      else if (v !== undefined) merged[k] = v;
    }
    const saved = await this.prisma.user.update({
      where: { id: user.id },
      data: { preferences: merged as object },
      select: { preferences: true },
    });
    return saved.preferences;
  }
}
