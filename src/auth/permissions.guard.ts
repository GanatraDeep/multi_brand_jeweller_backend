import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_CENTRAL, AuthUser, REQUIRED_PERMISSION, SUPER_ADMIN_ONLY } from '../common/decorators';
import type { Permission } from '../common/permissions';

/** Company-scoped permissions use these permission prefixes; others (catalogue) are global. */
const COMPANY_SCOPED = ['purchases.', 'sales.', 'users.', 'hr.', 'affiliates.', 'access.'];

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
    if (!companyScoped) {
      if (!hasPermission(user, permission)) throw new ForbiddenException(`Missing permission ${permission}`);
      return true;
    }

    // Company-scoped: a specific company comes from X-Company-Id (or `companyId` in a write's body).
    // Without one ("all"), reads cover every company the user holds the permission in.
    const header = req.headers['x-company-id'] as string | undefined;
    const companyId = header && header !== 'all' ? header : (req.body?.companyId as string | undefined);
    const isRead = req.method === 'GET';

    if (companyId) {
      if (!hasPermission(user, permission, companyId)) throw new ForbiddenException(`Missing permission ${permission}`);
      req.companyId = companyId;
      req.companyIds = [companyId];
      return true;
    }
    if (!isRead && !this.reflector.getAllAndOverride<boolean>(ALLOW_CENTRAL, targets)) {
      throw new BadRequestException('Choose a company: send X-Company-Id or companyId');
    }
    // A read across all companies, or a central write (allowed to anyone holding the permission in some company).
    if (user.isSuperAdmin) {
      req.companyIds = undefined; // all companies
      return true;
    }
    const allowed = user.memberships
      .filter((m) => m.isCompanyAdmin || hasPermission(user, permission, m.companyId))
      .map((m) => m.companyId);
    if (!allowed.length) throw new ForbiddenException(`Missing permission ${permission}`);
    req.companyIds = allowed;
    return true;
  }
}
