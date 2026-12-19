import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CurrentUser, Public } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

const loginSchema = z.object({ email: z.email(), password: z.string().min(1) });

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
    return { ...user, companies };
  }
}
