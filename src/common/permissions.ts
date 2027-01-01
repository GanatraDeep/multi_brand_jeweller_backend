/**
 * Permission keys assigned per user per company (Membership.permissions).
 * Super admins and company admins pass every check for their scope.
 */
export const PERMISSIONS = {
  productsRead: 'products.read',
  productsWrite: 'products.write',
  pricesWrite: 'prices.write',
  inventoryRead: 'inventory.read',
  purchasesRead: 'purchases.read',
  purchasesWrite: 'purchases.write',
  salesRead: 'sales.read',
  salesWrite: 'sales.write',
  usersManage: 'users.manage',
  /** Employees, attendance and pay. */
  hrManage: 'hr.manage',
  /** Affiliates of a brand: approving, commission terms and paying withdrawals. */
  affiliatesManage: 'affiliates.manage',
  /** Private stores: who may see the products, links and temporary accounts. */
  accessManage: 'access.manage',
  /** The books of a brand: reports, expenses, bank matching and GST. */
  accountingRead: 'accounting.read',
  accountingWrite: 'accounting.write',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);
