import { Body, Controller, ForbiddenException, Get, OnModuleInit, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApprovalsService } from '../approvals/approvals.service';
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
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { isNewProductLine, linePieces, PurchaseInput, purchaseSchema, PurchasesService } from './purchases.service';

const listSchema = paginationSchema.extend({ search: z.string().optional() });

/** Products are shared by every company, so adding one needs products.write in any membership. */
const canAddProducts = (user: AuthUser) =>
  user.isSuperAdmin || user.memberships.some((m) => m.isCompanyAdmin || m.permissions.includes(PERMISSIONS.productsWrite));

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
  create(
    @CompanyId() companyId: string | undefined,
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(purchaseSchema)) body: PurchaseInput,
  ) {
    const newLines = body.items.filter(isNewProductLine);
    if (newLines.length && !canAddProducts(user)) throw new ForbiddenException('You need permission to add products to buy a new design');
    const pieces = body.items.reduce((s, i) => s + linePieces(i), 0);
    const total = body.items.reduce((s, i) => s + linePieces(i) * i.unitCost, 0);
    const newText = newLines.length
      ? `, new design${newLines.length === 1 ? '' : 's'}: ${newLines.map((l) => l.newProduct.name).join(', ')}`
      : '';
    return this.approvals.gate(
      user,
      'purchase.create',
      {
        summary: `Purchase${body.supplierName ? ` from ${body.supplierName}` : ''}: ${pieces} pcs, ₹${total.toFixed(2)}${newText}`,
        payload: { companyId: companyId ?? null, userId: user.id, input: body },
      },
      () => this.purchases.create(companyId, user.id, body),
    );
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

  @RequirePermission(PERMISSIONS.purchasesRead)
  @Get(':id')
  get(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string) {
    return this.purchases.get(scope, id);
  }
}
