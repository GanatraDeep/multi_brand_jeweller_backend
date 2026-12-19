import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AuthUser, CompanyId, CurrentUser, RequirePermission } from '../common/decorators';
import { paginationSchema } from '../common/pagination';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { PurchaseInput, purchaseSchema, PurchasesService } from './purchases.service';

/** Company-scoped: send the `X-Company-Id` header. */
@Controller('admin/purchases')
export class PurchasesController {
  constructor(private readonly purchases: PurchasesService) {}

  @RequirePermission(PERMISSIONS.purchasesWrite)
  @Post()
  create(@CompanyId() companyId: string, @CurrentUser() user: AuthUser, @Body(new ZodPipe(purchaseSchema)) body: PurchaseInput) {
    return this.purchases.create(companyId, user.id, body);
  }

  @RequirePermission(PERMISSIONS.purchasesRead)
  @Get()
  list(@CompanyId() companyId: string, @Query(new ZodPipe(paginationSchema)) q: { page: number; pageSize: number }) {
    return this.purchases.list(companyId, q.page, q.pageSize);
  }

  @RequirePermission(PERMISSIONS.purchasesRead)
  @Get(':id')
  get(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.purchases.get(companyId, id);
  }
}
