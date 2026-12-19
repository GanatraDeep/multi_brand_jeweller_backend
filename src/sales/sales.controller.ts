import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CompanyId, CurrentUser, RequirePermission } from '../common/decorators';
import { paginationSchema } from '../common/pagination';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { SaleInput, saleSchema, SalesService } from './sales.service';

const cancelSchema = z.object({ reason: z.string().optional() });

/** Company-scoped: send the `X-Company-Id` header. */
@Controller('admin/sales')
export class SalesController {
  constructor(private readonly sales: SalesService) {}

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post()
  create(@CompanyId() companyId: string, @CurrentUser() user: AuthUser, @Body(new ZodPipe(saleSchema)) body: SaleInput) {
    return this.sales.create(companyId, user.id, body);
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(
    @CompanyId() companyId: string,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    return this.sales.cancel(companyId, user.id, id, body.reason);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  list(@CompanyId() companyId: string, @Query(new ZodPipe(paginationSchema)) q: { page: number; pageSize: number }) {
    return this.sales.list(companyId, q.page, q.pageSize);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get(':id')
  get(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.sales.get(companyId, id);
  }
}
