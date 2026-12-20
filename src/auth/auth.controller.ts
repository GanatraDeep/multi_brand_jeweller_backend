import { Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CurrentUser, Public } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

const loginSchema = z.object({ email: z.email(), password: z.string().min(1) });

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

export const preferencesSchema = z.object({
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

  /** Current user with the companies they can access. */
  @Get('me')
  async me(@CurrentUser() user: AuthUser) {
    const companies = await this.prisma.company.findMany({
      where: user.isSuperAdmin ? {} : { id: { in: user.memberships.map((m) => m.companyId) } },
      select: { id: true, name: true, slug: true },
      orderBy: { name: 'asc' },
    });
    const { preferences } = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { preferences: true } });
    return { ...user, companies, preferences };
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
