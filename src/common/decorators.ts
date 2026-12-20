import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission } from './permissions';

export const IS_PUBLIC = 'isPublic';
/** Skip authentication (login, health, storefront endpoints). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const REQUIRED_PERMISSION = 'requiredPermission';
/** Require a permission. Company-scoped routes read the company from the `X-Company-Id` header. */
export const RequirePermission = (permission: Permission) => SetMetadata(REQUIRED_PERMISSION, permission);

export const ALLOW_CENTRAL = 'allowCentral';
/** A company-scoped write that may also run without a company (central purchasing, shared by every brand). */
export const AllowCentral = () => SetMetadata(ALLOW_CENTRAL, true);

export const SUPER_ADMIN_ONLY = 'superAdminOnly';
export const SuperAdminOnly = () => SetMetadata(SUPER_ADMIN_ONLY, true);

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
  memberships: { companyId: string; isCompanyAdmin: boolean; roleId?: string | null; permissions: string[] }[];
}

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  return ctx.switchToHttp().getRequest().user;
});

/** The single company a write acts on, validated by PermissionsGuard. */
export const CompanyId = createParamDecorator((_: unknown, ctx: ExecutionContext): string | undefined => {
  return ctx.switchToHttp().getRequest().companyId;
});

/**
 * Companies a read covers. `companyIds` undefined = every company (super admin viewing "All brands").
 * Use `companyWhere(scope)` to turn it into a Prisma filter.
 */
export interface CompanyScopeValue {
  companyIds?: string[];
  /** True when no single company was chosen ("All brands"), so central records are in view too. */
  includeCentral?: boolean;
}

export const CompanyScope = createParamDecorator((_: unknown, ctx: ExecutionContext): CompanyScopeValue => {
  const req = ctx.switchToHttp().getRequest();
  return { companyIds: req.companyIds, includeCentral: !req.companyId };
});

export const companyWhere = (scope: CompanyScopeValue) => (scope.companyIds ? { companyId: { in: scope.companyIds } } : {});

/** Like `companyWhere`, but also matches central records (companyId null) when viewing all brands. */
export const companyOrCentralWhere = (scope: CompanyScopeValue) => {
  if (!scope.companyIds) return {};
  if (!scope.includeCentral) return { companyId: { in: scope.companyIds } };
  return { OR: [{ companyId: { in: scope.companyIds } }, { companyId: null }] };
};
