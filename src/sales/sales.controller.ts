import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import writeXlsxFile from 'write-excel-file/node';
import { PrismaService } from '../prisma/prisma.service';
import { orderSheets } from './order-workbook';
import { z } from 'zod';
import { AuthUser, CompanyId, CompanyScope, type CompanyScopeValue, CurrentUser, RequirePermission } from '../common/decorators';
import { type PaymentInput, paymentSchema } from '../common/payments';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { OrderMailer } from '../mail/order-mailer';
import {
  ORDER_FLOW,
  type SaleInput,
  type SaleQuery,
  type SaleQuoteInput,
  type SaleSummaryQuery,
  type SaleUpdateInput,
  saleQuerySchema,
  saleQuoteSchema,
  saleSchema,
  saleSummarySchema,
  saleUpdateSchema,
  SalesService,
} from './sales.service';

const cancelSchema = z.object({ reason: z.string().optional() });
const statusSchema = z.object({ status: z.enum(ORDER_FLOW), note: z.string().optional() });

/**
 * Reads cover the company in `X-Company-Id`, or every company the user can see when it is absent or "all".
 * Writes need a company: `X-Company-Id` or `companyId` in the body.
 */
@Controller('admin/sales')
export class SalesController {
  constructor(
    private readonly sales: SalesService,
    private readonly orderMailer: OrderMailer,
    private readonly prisma: PrismaService,
  ) {}

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post()
  create(@CompanyId() companyId: string, @CurrentUser() user: AuthUser, @Body(new ZodPipe(saleSchema)) body: SaleInput) {
    return this.sales.create(companyId, user.id, body);
  }

  /** Running totals, stock and problems for an order being typed; saves nothing. */
  @RequirePermission(PERMISSIONS.salesWrite)
  @Post('quote')
  @HttpCode(200)
  quote(@CompanyId() companyId: string, @Body(new ZodPipe(saleQuoteSchema)) body: SaleQuoteInput) {
    return this.sales.quote(companyId, body);
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Patch(':id')
  update(
    @CompanyId() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(saleUpdateSchema)) body: SaleUpdateInput,
  ) {
    return this.sales.update(companyId, id, body);
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(
    @CompanyId() companyId: string,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(cancelSchema)) body: z.infer<typeof cancelSchema>,
  ) {
    const sale = await this.sales.cancel(companyId, user.id, id, body.reason);
    this.orderMailer.notify(id, body.reason);
    return sale;
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Patch(':id/status')
  async advance(
    @CompanyId() companyId: string,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(statusSchema)) body: z.infer<typeof statusSchema>,
  ) {
    const sale = await this.sales.advance(companyId, user.id, id, body.status, body.note);
    this.orderMailer.notify(id, body.note);
    return sale;
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post(':id/payments')
  recordPayment(
    @CompanyId() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(paymentSchema)) body: PaymentInput,
  ) {
    return this.sales.recordPayment(companyId, id, body);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  list(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(saleQuerySchema)) q: SaleQuery) {
    return this.sales.list(scope, q);
  }

  /** Sales by source and brand. */
  @RequirePermission(PERMISSIONS.salesRead)
  @Get('summary')
  summary(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(saleSummarySchema)) q: SaleSummaryQuery) {
    return this.sales.summary(scope, q);
  }

  /** The order as Excel: customer and order details, and every item with its photo (PRD §22). */
  @RequirePermission(PERMISSIONS.salesRead)
  @Get(':id/xlsx')
  async xlsx(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const sale = await this.sales.get(scope, id);
    const buf = await writeXlsxFile(await orderSheets(this.prisma, sale.id)).toBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Order-${sale.number}.xlsx"`);
    res.send(buf);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get(':id')
  get(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string) {
    return this.sales.get(scope, id);
  }
}
