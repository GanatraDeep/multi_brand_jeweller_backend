import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AuthUser, CompanyId, CompanyScope, type CompanyScopeValue, CurrentUser, RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import {
  type CreateInvoiceInput,
  createInvoiceSchema,
  InvoicesService,
  invoiceFileName,
  invoiceQuerySchema,
  updateInvoiceSchema,
} from './invoices.service';

const emailInvoiceSchema = z.object({ to: z.email().optional(), message: z.string().max(1000).optional() });

/** Tax invoices raised from orders (PRD §16–17, §21). Same company rules as orders. */
@Controller('admin/invoices')
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @RequirePermission(PERMISSIONS.salesWrite)
  @Post()
  create(@CompanyId() companyId: string, @CurrentUser() user: AuthUser, @Body(new ZodPipe(createInvoiceSchema)) body: CreateInvoiceInput) {
    return this.invoices.create(companyId, user.id, body);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  list(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(invoiceQuerySchema)) q: z.infer<typeof invoiceQuerySchema>) {
    return this.invoices.list(scope, q);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get(':id')
  get(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.get(scope, id);
  }

  @RequirePermission(PERMISSIONS.salesWrite)
  @Patch(':id')
  update(
    @CompanyId() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateInvoiceSchema)) body: z.infer<typeof updateInvoiceSchema>,
  ) {
    return this.invoices.update(companyId, id, body);
  }

  /** The order details as Excel, to send along with the invoice. */
  @RequirePermission(PERMISSIONS.salesRead)
  @Get(':id/xlsx')
  async xlsx(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const inv = await this.invoices.get(scope, id);
    const buf = await this.invoices.workbook(inv);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${invoiceFileName(inv.number)}"`);
    res.send(buf);
  }

  /** Emails the invoice to the customer from the invoices mailbox, with the Excel copy attached. */
  @RequirePermission(PERMISSIONS.salesWrite)
  @Post(':id/email')
  @HttpCode(200)
  async email(
    @CompanyScope() scope: CompanyScopeValue,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(emailInvoiceSchema)) body: z.infer<typeof emailInvoiceSchema>,
    @CurrentUser() user: AuthUser,
  ) {
    const inv = await this.invoices.get(scope, id);
    return this.invoices.email(inv, body, user.id);
  }
}
