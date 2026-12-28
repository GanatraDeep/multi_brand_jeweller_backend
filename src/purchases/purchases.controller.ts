import { Body, Controller, ForbiddenException, Get, OnModuleInit, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { billGst } from '../accounting/gst';
import { ApprovalRequiredException, ApprovalsService } from '../approvals/approvals.service';
import { z } from 'zod';
import {
  AllowCentral,
  AuthUser,
  CompanyId,
  CompanyScope,
  type CompanyScopeValue,
  CurrentUser,
  RequirePermission,
} from '../common/decorators';
import { paginationSchema } from '../common/pagination';
import { type PaymentInput, paymentSchema } from '../common/payments';
import { PERMISSIONS, type Permission } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { isNewProductLine, linePieces, PurchaseInput, purchaseSchema, PurchasesService } from './purchases.service';

const listSchema = paginationSchema.extend({ search: z.string().optional() });

/** Products are shared by every company, so catalogue permissions count from any membership. */
const holds = (user: AuthUser, permission: Permission) =>
  user.isSuperAdmin || user.memberships.some((m) => m.isCompanyAdmin || m.permissions.includes(permission));

/**
 * Reads: `X-Company-Id` or all visible companies; central bills are always listed.
 * Writes: `X-Company-Id` / `companyId` to bill a company, or neither for a central purchase.
 */
@Controller('admin/purchases')
export class PurchasesController implements OnModuleInit {
  constructor(
    private readonly purchases: PurchasesService,
    private readonly approvals: ApprovalsService,
  ) {}

  onModuleInit() {
    // The bill is recorded under the person who asked; the approver only releases it.
    this.approvals.register('purchase.create', (p) => {
      const { companyId, userId, input } = p as { companyId: string | null; userId: string; input: PurchaseInput };
      return this.purchases.create(companyId ?? undefined, userId, input);
    });
  }

  @RequirePermission(PERMISSIONS.purchasesWrite)
  @AllowCentral()
  @Post()
  async create(
    @CompanyId() companyId: string | undefined,
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(purchaseSchema)) body: PurchaseInput,
  ) {
    const newLines = body.items.filter(isNewProductLine);
    if (newLines.length && !holds(user, PERMISSIONS.productsWrite))
      throw new ForbiddenException('You need permission to add products to buy a new design');
    const priceChanges = await this.purchases.priceChanges(body);
    if (priceChanges.length && !holds(user, PERMISSIONS.pricesWrite))
      throw new ForbiddenException('You need permission to change prices to set a new sale price on a product you already sell');
    const holdPrices = priceChanges.length > 0 && (await this.approvals.needsApproval(user, 'product.prices'));
    const pieces = body.items.reduce((s, i) => s + linePieces(i), 0);
    const items = body.items.reduce((s, i) => s + linePieces(i) * i.unitCost, 0);
    const { total } = billGst(items, body.gst?.mode ?? 'NONE', body.gst?.rate ?? 0);
    const vendor = body.supplier?.name ?? body.supplierName;
    const newText = newLines.length
      ? `, new design${newLines.length === 1 ? '' : 's'}: ${newLines.map((l) => l.newProduct.name).join(', ')}`
      : '';
    const priceText = priceChanges.length ? `, new sale prices: ${priceChanges.map((c) => c.sku).join(', ')}` : '';
    const purchase = await this.approvals.gate(
      user,
      'purchase.create',
      {
        summary: `Purchase${vendor ? ` from ${vendor}` : ''}: ${pieces} pcs, ₹${total.toFixed(2)}${newText}${priceText}`,
        payload: { companyId: companyId ?? null, userId: user.id, input: body },
      },
      () => this.purchases.create(companyId, user.id, body, !holdPrices),
    );
    if (!holdPrices) return purchase;
    // The stock is in; only the price changes wait for the owner.
    for (const c of priceChanges) {
      const request = {
        targetId: c.productId,
        summary: `Sale price of ${c.name} (${c.sku}) from purchase ${purchase.number}: ${c.prices.map((p) => `₹${p.price}`).join(', ')}`,
        payload: { priceOnly: c.prices },
      };
      await this.approvals
        .gate(user, 'product.prices', request, () => this.purchases.setPrices(c.productId, c.prices))
        .catch((e: unknown) => {
          if (!(e instanceof ApprovalRequiredException)) throw e;
        });
    }
    return { ...purchase, pricesSentForApproval: priceChanges.length };
  }

  @RequirePermission(PERMISSIONS.purchasesWrite)
  @AllowCentral()
  @Post(':id/payments')
  recordPayment(
    @CompanyId() companyId: string | undefined,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(paymentSchema)) body: PaymentInput,
  ) {
    return this.purchases.recordPayment(companyId, id, body);
  }

  @RequirePermission(PERMISSIONS.purchasesRead)
  @Get()
  list(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(listSchema)) q: z.infer<typeof listSchema>) {
    return this.purchases.list(scope, q.page, q.pageSize, q.search);
  }

  /** Vendors saved from earlier bills, to pick from on a new one. */
  @RequirePermission(PERMISSIONS.purchasesRead)
  @Get('vendors')
  vendors(@CompanyScope() scope: CompanyScopeValue) {
    return this.purchases.vendors(scope);
  }

  @RequirePermission(PERMISSIONS.purchasesRead)
  @Get(':id')
  get(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string) {
    return this.purchases.get(scope, id);
  }
}
