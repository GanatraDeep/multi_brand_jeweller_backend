import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthUser, REQUIRED_PERMISSION, SUPER_ADMIN_ONLY } from '../common/decorators';
import type { Permission } from '../common/permissions';

/** Company-scoped permissions use these permission prefixes; others (catalogue) are global. */
const COMPANY_SCOPED = ['purchases.', 'sales.', 'users.'];

export function hasPermission(user: AuthUser, permission: Permission, companyId?: string): boolean {
  if (user.isSuperAdmin) return true;
  const memberships = companyId ? user.memberships.filter((m) => m.companyId === companyId) : user.memberships;
  return memberships.some((m) => m.isCompanyAdmin || m.permissions.includes(permission));
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const superOnly = this.reflector.getAllAndOverride<boolean>(SUPER_ADMIN_ONLY, targets);
    const permission = this.reflector.getAllAndOverride<Permission>(REQUIRED_PERMISSION, targets);
    const req = ctx.switchToHttp().getRequest();
    const user: AuthUser | undefined = req.user;
    if (!user) return true; // public route

    if (superOnly && !user.isSuperAdmin) throw new ForbiddenException('Super admin only');
    if (!permission) return true;

    const companyScoped = COMPANY_SCOPED.some((p) => permission.startsWith(p));
    let companyId: string | undefined;
    if (companyScoped) {
      companyId = req.headers['x-company-id'];
      if (!companyId) throw new BadRequestException('X-Company-Id header is required');
      req.companyId = companyId;
    }
    if (!hasPermission(user, permission, companyId)) throw new ForbiddenException(`Missing permission ${permission}`);
    return true;
  }
}
