import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import writeXlsxFile, { type Row } from 'write-excel-file/node';
import { z } from 'zod';
import { AuthUser, CompanyId, CompanyScope, type CompanyScopeValue, CurrentUser, RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import {
  type CreateInvoiceInput,
  createInvoiceSchema,
  InvoicesService,
  invoiceQuerySchema,
  splitGst,
  updateInvoiceSchema,
} from './invoices.service';

const head = (cells: string[]): Row => cells.map((value) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#F3EBDD' }));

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
    const rate = Number(inv.taxRate);
    const lines: Row[] = inv.sale.items.map((i, n) => {
      const t = splitGst(Number(i.lineTotal), rate, inv.interState);
      return [
        n + 1,
        i.sku,
        i.productName,
        i.quantity,
        Number(i.unitPrice),
        Number(i.discount),
        t.taxableValue,
        t.cgst + t.sgst + t.igst,
        Number(i.lineTotal),
      ].map((value) => ({ value }));
    });
    const billTo = inv.billTo as { name: string; gstin?: string | null };
    const buf = await writeXlsxFile([
      {
        sheet: 'Invoice',
        data: [
          head(['Invoice', 'Date', 'Order', 'Bill to', 'GSTIN', 'Taxable value', 'CGST', 'SGST', 'IGST', 'Total', 'Paid', 'Due', 'Status']),
          [
            inv.number,
            inv.invoiceDate,
            inv.sale.number,
            billTo.name,
            billTo.gstin ?? '',
            Number(inv.taxableValue),
            Number(inv.cgst),
            Number(inv.sgst),
            Number(inv.igst),
            Number(inv.total),
            Number(inv.sale.amountPaid),
            inv.amountDue,
            inv.status,
          ].map((value) => ({ value })),
        ],
        dateFormat: 'dd/mm/yyyy',
        columns: Array.from({ length: 13 }, () => ({ width: 16 })),
      },
      {
        sheet: 'Items',
        data: [head(['#', 'SKU', 'Item', 'Qty', 'Rate', 'Discount', 'Taxable value', `GST ${rate}%`, 'Amount']), ...lines],
        columns: [{ width: 5 }, { width: 14 }, { width: 34 }, ...Array.from({ length: 6 }, () => ({ width: 14 }))],
        stickyRowsCount: 1,
      },
    ]).toBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${inv.number.replaceAll('/', '-')}.xlsx"`);
    res.send(buf);
  }
}
