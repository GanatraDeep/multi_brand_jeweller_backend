import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { AuthUser, IS_PUBLIC } from '../common/decorators';
import { PrismaService } from '../prisma/prisma.service';

/** Verifies the bearer token and loads the user with memberships. Applied globally. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;

    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) throw new UnauthorizedException();

    let payload: { sub: string; v?: number };
    try {
      payload = await this.jwt.verifyAsync(token);
    } catch {
      throw new UnauthorizedException();
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: {
        memberships: {
          select: { companyId: true, isCompanyAdmin: true, roleId: true, permissions: true, role: { select: { permissions: true } } },
        },
      },
    });
    // Tokens from before versions existed count as version 0.
    if (!user?.isActive || user.tokenVersion !== (payload.v ?? 0)) throw new UnauthorizedException();

    const authUser: AuthUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      isSuperAdmin: user.isSuperAdmin,
      // A member's effective permissions are their role's plus any extra ones granted directly.
      memberships: user.memberships.map((m) => ({
        companyId: m.companyId,
        isCompanyAdmin: m.isCompanyAdmin,
        roleId: m.roleId,
        permissions: [...new Set([...(m.role?.permissions ?? []), ...m.permissions])],
      })),
    };
    req.user = authUser;
    return true;
  }
}
