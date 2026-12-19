import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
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
import { PurchaseInput, purchaseSchema, PurchasesService } from './purchases.service';

const listSchema = paginationSchema.extend({ search: z.string().optional() });

/**
 * Reads: `X-Company-Id` or all visible companies; central bills are always listed.
 * Writes: `X-Company-Id` / `companyId` to bill a company, or neither for a central purchase.
 */
@Controller('admin/purchases')
export class PurchasesController {
  constructor(private readonly purchases: PurchasesService) {}

  @RequirePermission(PERMISSIONS.purchasesWrite)
  @AllowCentral()
  @Post()
  create(
    @CompanyId() companyId: string | undefined,
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(purchaseSchema)) body: PurchaseInput,
  ) {
    return this.purchases.create(companyId, user.id, body);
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
