import { Controller, Get, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import writeXlsxFile, { type Row } from 'write-excel-file/node';
import { z } from 'zod';
import { CompanyScope, type CompanyScopeValue, RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { DUE_BANDS, type DuesSide, ReportsService } from './reports.service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-06-30');
const rangeSchema = z.object({ from: day.optional(), to: day.optional(), format: z.enum(['json', 'xlsx']).default('json') });
const stockSchema = rangeSchema.extend({ categoryId: z.uuid().optional(), search: z.string().optional() });
const skuSchema = rangeSchema.extend({ sku: z.string().min(1) });
const dailySchema = z.object({ date: day.optional(), format: z.enum(['json', 'xlsx']).default('json') });
const duesSchema = z.object({
  search: z.string().optional(),
  minDays: z.coerce.number().int().min(0).max(3650).optional(),
  format: z.enum(['json', 'xlsx']).default('json'),
});

const head = (cells: string[]): Row => cells.map((value) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#F3EBDD' }));
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function sendXlsx(res: Response, filename: string, sheets: { sheet: string; data: Row[] }[]) {
  const buf = await writeXlsxFile(
    sheets.map((s) => ({ ...s, stickyRowsCount: 1, dateFormat: 'dd/mm/yyyy', columns: (s.data[0] ?? []).map(() => ({ width: 18 })) })),
  ).toBuffer();
  res.setHeader('Content-Type', XLSX);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buf);
}

/** Management reports (PRD §10, §12, §24–28). Each one can be downloaded as Excel with format=xlsx. */
@Controller('admin/reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('daily')
  async daily(
    @CompanyScope() scope: CompanyScopeValue,
    @Query(new ZodPipe(dailySchema)) q: z.infer<typeof dailySchema>,
    @Res() res: Response,
  ) {
    const r = await this.reports.daily(scope, q.date);
    if (q.format !== 'xlsx') return res.json(r);
    const m = (o: Record<string, number>) => [o.CASH, o.UPI, o.BANK_TRANSFER, o.CARD, o.OTHER];
    return sendXlsx(res, `daily-closing-${r.date}.xlsx`, [
      {
        sheet: 'Summary',
        data: [
          head(['Daily closing', r.date]),
          ['Inventory pieces', r.inventory.pieces],
          ['Inventory value', r.inventory.value],
          ['Out of stock SKUs', r.inventory.outOfStock.length],
          ['Sales', r.sales.total],
          ['Orders', r.sales.orders],
          ['Sales on credit', r.sales.credit],
          ['Purchases', r.purchases.total],
          ['Purchases on credit', r.purchases.credit],
          ['Receivable this year', r.outstanding.receivableThisYear],
          ['Receivable till date', r.outstanding.receivableTillDate],
          ['Payable this year', r.outstanding.payableThisYear],
          ['Payable till date', r.outstanding.payableTillDate],
          ['Cash in', r.cashBank.cashIn],
          ['Cash out', r.cashBank.cashOut],
          ['Online / bank in', r.cashBank.onlineIn],
          ['Online / bank out', r.cashBank.onlineOut],
        ],
      },
      {
        sheet: 'Payments',
        data: [
          head(['', 'Cash', 'UPI', 'Bank transfer', 'Card', 'Other']),
          ['Received from customers', ...m(r.sales.received)],
          ['Paid to suppliers', ...m(r.purchases.paid)],
        ],
      },
      {
        sheet: 'Companies',
        data: [
          head(['Company', 'Sales', 'Orders', 'Collected', 'Receivable']),
          ...r.companies.map((c) => [c.name, c.sales, c.orders, c.collected, c.receivable]),
        ],
      },
      {
        sheet: 'Out of stock',
        data: [head(['SKU', 'Product', 'Category']), ...r.inventory.outOfStock.map((o) => [o.sku, o.name, o.category])],
      },
    ]);
  }

  @RequirePermission(PERMISSIONS.inventoryRead)
  @Get('stock')
  async stock(@Query(new ZodPipe(stockSchema)) q: z.infer<typeof stockSchema>, @Res() res: Response) {
    const r = await this.reports.stock(q);
    if (q.format !== 'xlsx') return res.json(r);
    return sendXlsx(res, `stock-${r.from}-to-${r.to}.xlsx`, [
      {
        sheet: 'Stock',
        data: [
          head(['SKU', 'Product', 'Category', 'Opening', 'In', 'Out', 'Closing', 'Closing value', 'Status']),
          ...r.items.map((i) => [i.sku, i.name, i.category, i.opening, i.inward, i.outward, i.closing, i.closingValue, i.status]),
          ['Total', null, null, r.totals.opening, r.totals.inward, r.totals.outward, r.totals.closing, r.totals.closingValue, null],
        ],
      },
    ]);
  }

  @RequirePermission(PERMISSIONS.inventoryRead)
  @Get('non-moving')
  async nonMoving(
    @CompanyScope() scope: CompanyScopeValue,
    @Query(new ZodPipe(stockSchema)) q: z.infer<typeof stockSchema>,
    @Res() res: Response,
  ) {
    const r = await this.reports.nonMoving(scope, q);
    if (q.format !== 'xlsx') return res.json(r);
    return sendXlsx(res, `non-moving-${r.from}-to-${r.to}.xlsx`, [
      {
        sheet: 'Non-moving',
        data: [
          head(['SKU', 'Product', 'Category', 'In stock', 'Value', 'Last sold', 'Added']),
          ...r.items.map((i) => [i.sku, i.name, i.category, i.quantity, i.value, i.lastSold ?? 'Never', i.addedAt]),
        ],
      },
    ]);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('categories')
  async categories(
    @CompanyScope() scope: CompanyScopeValue,
    @Query(new ZodPipe(rangeSchema)) q: z.infer<typeof rangeSchema>,
    @Res() res: Response,
  ) {
    const r = await this.reports.categories(scope, q);
    if (q.format !== 'xlsx') return res.json(r);
    return sendXlsx(res, `categories-${r.from}-to-${r.to}.xlsx`, [
      {
        sheet: 'Categories',
        data: [
          head(['Category', 'Pieces sold', 'Sales value', 'Orders', 'Pieces bought', 'Purchase value']),
          ...r.items.map((i) => [i.name, i.salesQty, i.salesValue, i.orders, i.purchaseQty, i.purchaseValue]),
        ],
      },
      {
        sheet: 'Top SKUs',
        data: [
          head(['Category', 'SKU', 'Product', 'Pieces', 'Revenue']),
          ...r.items.flatMap((i) => i.topSkus.map((t) => [i.name, t.sku, t.name, t.quantity, t.revenue] as Row)),
        ],
      },
    ]);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('sku')
  async sku(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(skuSchema)) q: z.infer<typeof skuSchema>, @Res() res: Response) {
    const r = await this.reports.sku(scope, q);
    if (q.format !== 'xlsx') return res.json(r);
    return sendXlsx(res, `sku-${r.product.sku}-${r.from}-to-${r.to}.xlsx`, [
      {
        sheet: 'Orders',
        data: [
          head(['Order', 'Date', 'Company', 'Storefront', 'SKU', 'Pieces', 'Amount']),
          ...r.orders.map((o) => [o.number, o.saleDate, o.company, o.storefront ?? 'Direct', o.sku, o.quantity, o.lineTotal]),
        ],
      },
    ]);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('staff')
  async staff(
    @CompanyScope() scope: CompanyScopeValue,
    @Query(new ZodPipe(rangeSchema)) q: z.infer<typeof rangeSchema>,
    @Res() res: Response,
  ) {
    const r = await this.reports.staff(scope, q);
    if (q.format !== 'xlsx') return res.json(r);
    const steps = ['CREATED', 'PROCESSING', 'VERIFIED', 'PACKED', 'SHIPPED', 'DELIVERED', 'COMPLETED', 'CANCELLED'];
    return sendXlsx(res, `team-${r.from}-to-${r.to}.xlsx`, [
      {
        sheet: 'Team',
        data: [
          head(['Person', 'Orders sold', 'Sales value', ...steps.map((s) => s[0] + s.slice(1).toLowerCase())]),
          ...r.items.map((p) => [p.name, p.sold, p.soldValue, ...steps.map((s) => p.steps[s] ?? 0)]),
        ],
      },
    ]);
  }

  /** What customers owe, by customer and age. */
  @RequirePermission(PERMISSIONS.salesRead)
  @Get('dues/customers')
  duesCustomers(
    @CompanyScope() scope: CompanyScopeValue,
    @Query(new ZodPipe(duesSchema)) q: z.infer<typeof duesSchema>,
    @Res() res: Response,
  ) {
    return this.dues(scope, 'customers', q, res);
  }

  /** What we owe suppliers, by supplier and age. */
  @RequirePermission(PERMISSIONS.purchasesRead)
  @Get('dues/suppliers')
  duesSuppliers(
    @CompanyScope() scope: CompanyScopeValue,
    @Query(new ZodPipe(duesSchema)) q: z.infer<typeof duesSchema>,
    @Res() res: Response,
  ) {
    return this.dues(scope, 'suppliers', q, res);
  }

  private async dues(scope: CompanyScopeValue, side: DuesSide, q: z.infer<typeof duesSchema>, res: Response) {
    const r = await this.reports.dues(scope, side, q);
    if (q.format !== 'xlsx') return res.json(r);
    const party = side === 'customers' ? 'Customer' : 'Supplier';
    return sendXlsx(res, `dues-${side}-${r.asOf}.xlsx`, [
      {
        sheet: `By ${party.toLowerCase()}`,
        data: [
          head([party, 'Phone', 'Bills', 'Oldest (days)', ...DUE_BANDS.map((b) => b.label), 'Total due']),
          ...r.items.map((i) => [i.name, i.phone, i.bills.length, i.oldestDays, ...i.bands, i.due]),
          ['Total', null, r.totals.bills, null, ...r.bands.map((b) => b.due), r.totals.due],
        ],
      },
      {
        sheet: 'Bills',
        data: [
          head([party, 'Phone', 'Bill', 'Date', 'Days', 'Company', 'Total', 'Paid', 'Due']),
          ...r.items.flatMap((i) =>
            i.bills.map((b) => [i.name, i.phone, b.number, b.date, b.days, b.company ?? 'Central', b.total, b.paid, b.due] as Row),
          ),
        ],
      },
    ]);
  }
}
