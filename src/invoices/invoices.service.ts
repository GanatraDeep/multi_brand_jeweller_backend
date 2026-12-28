import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import writeXlsxFile, { type Row } from 'write-excel-file/node';
import { z } from 'zod';
import { type CompanyScopeValue, companyWhere } from '../common/decorators';
import { round2 } from '../common/money';
import { paginate } from '../common/pagination';
import type { Prisma } from '../generated/prisma/client';
import { recordEvent } from '../integrations/events';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { emailLayout, MailService } from '../mail/mail.service';
import { addressText } from '../sales/address';
import { orderSheets } from '../sales/order-workbook';
import type { TaxLine } from './tax';
import { ensureBuiltIns } from './invoice-templates.controller';
import { readTemplateSettings } from './invoice-template';
import { computeTax, readTaxConfig } from './tax';

const party = z.object({
  name: z.string().min(1).max(200),
  phone: z.string().max(30).nullable().optional(),
  email: z.email().nullable().optional(),
  gstin: z
    .string()
    .regex(/^[0-9]{2}[A-Z0-9]{13}$/, 'GSTIN is 15 characters, starting with the state code')
    .nullable()
    .optional(),
  address: z.string().max(500).nullable().optional(),
});

export const createInvoiceSchema = z.object({
  companyId: z.uuid().optional(),
  saleId: z.uuid(),
  /** Customer's state; a different state from the company's means IGST instead of CGST + SGST. */
  placeOfSupply: z.string().max(60).optional(),
  /** Overrides the order's customer details on this invoice, e.g. to add a GSTIN. */
  billTo: party.optional(),
  notes: z.string().max(1000).optional(),
});
export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;

export const updateInvoiceSchema = z.object({
  companyId: z.uuid().optional(),
  onHold: z.boolean().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

export const invoiceQuerySchema = z.object({
  search: z.string().optional(),
  status: z.enum(['PAID', 'PARTIAL', 'PENDING', 'ON_HOLD']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

/** Indian financial year label for a date in IST, e.g. 26-27 for 1 Apr 2026 – 31 Mar 2027. */
export function financialYear(date: Date) {
  const ist = new Date(date.getTime() + 330 * 60_000);
  const start = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  const yy = (n: number) => String(n % 100).padStart(2, '0');
  return `${yy(start)}-${yy(start + 1)}`;
}

/** Taxable value and total tax inside a tax-inclusive amount at a combined rate (for item lines). */
export function splitInclusive(total: number, rate: number) {
  const taxableValue = rate > 0 ? round2((total * 100) / (100 + rate)) : round2(total);
  return { taxableValue, tax: round2(total - taxableValue) };
}

const listInclude = {
  company: { select: { id: true, name: true } },
  sale: { select: { id: true, number: true, total: true, amountPaid: true, paymentStatus: true, status: true } },
} satisfies Prisma.InvoiceInclude;

const detailInclude = {
  company: { select: { id: true, name: true } },
  createdBy: { select: { name: true } },
  sale: {
    select: {
      id: true,
      number: true,
      saleDate: true,
      status: true,
      total: true,
      subtotal: true,
      discountTotal: true,
      shippingTotal: true,
      isCod: true,
      orderDiscountAmount: true,
      amountPaid: true,
      paymentStatus: true,
      paymentMethod: true,
      storefront: { select: { name: true, theme: true, invoiceTemplate: true } },
      items: true,
      payments: { orderBy: { paidAt: 'asc' } },
    },
  },
} satisfies Prisma.InvoiceInclude;

/** What the person sees as the invoice's state: on hold, or the order's payment state. */
const withStatus = <T extends { onHold: boolean; sale: { paymentStatus: string; total: unknown; amountPaid: unknown } }>(i: T) => ({
  ...i,
  status: i.onHold ? 'ON_HOLD' : i.sale.paymentStatus,
  amountDue: round2(Number(i.sale.total) - Number(i.sale.amountPaid)),
});

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  /** Raises the tax invoice for an order, numbered per company per financial year (INV/26-27/00001). */
  async create(companyId: string, userId: string, input: CreateInvoiceInput) {
    const id = await this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findFirst({
        where: { id: input.saleId, companyId },
        include: { customer: true, invoice: { select: { number: true } }, company: true },
      });
      if (!sale) throw new NotFoundException('Order not found');
      if (sale.invoice) throw new ConflictException(`This order already has invoice ${sale.invoice.number}`);
      if (sale.status === 'CANCELLED') throw new BadRequestException('A cancelled order cannot be invoiced');

      const c = sale.company;
      const placeOfSupply = input.placeOfSupply?.trim() || c.state || null;
      const interState = !!(c.state && placeOfSupply && c.state.toLowerCase() !== placeOfSupply.toLowerCase());
      const taxConfig = readTaxConfig(c.taxConfig);
      const total = Number(sale.total);
      const tax = computeTax(total, taxConfig, Number(c.gstRate), interState);
      const fy = financialYear(new Date());
      const seq = await nextCounter(tx, `invoice:${companyId}:${fy}`);
      const cust = sale.customer;
      const billTo = input.billTo ?? {
        name: cust?.name ?? 'Walk-in customer',
        phone: cust?.phone ?? null,
        email: cust?.email ?? null,
        gstin: cust?.gstin ?? null,
        address: cust?.address ?? addressText(sale.shippingAddress),
      };
      const invoice = await tx.invoice.create({
        data: {
          companyId,
          saleId: sale.id,
          number: `${c.invoicePrefix}/${fy}/${String(seq).padStart(5, '0')}`,
          seller: {
            name: c.legalName || c.name,
            brand: c.name,
            gstin: c.gstin,
            registrationLabel: taxConfig.registrationLabel || (taxConfig.scheme === 'GST' ? 'GSTIN' : 'Tax No'),
            taxScheme: taxConfig.scheme,
            address: c.address,
            state: c.state,
            phone: c.phone,
            email: c.email,
            hsnCode: c.hsnCode,
            bankDetails: c.bankDetails,
            terms: c.invoiceTerms,
          },
          billTo,
          placeOfSupply,
          interState: taxConfig.scheme === 'GST' && interState,
          taxRate: tax.rate,
          total,
          taxableValue: tax.taxableValue,
          cgst: tax.cgst,
          sgst: tax.sgst,
          igst: tax.igst,
          taxes: tax.taxes as unknown as Prisma.InputJsonValue,
          title: tax.title,
          notes: input.notes,
          createdById: userId,
        },
      });
      await tx.saleEvent.create({
        data: { saleId: sale.id, status: sale.status, note: `Invoice ${invoice.number} raised`, userId },
      });
      await recordEvent(tx, 'invoice.created', { invoiceId: invoice.id, saleId: sale.id });
      return invoice.id;
    });
    const invoice = await this.get({ companyIds: [companyId] }, id);
    await this.autoEmail(invoice, userId);
    return invoice;
  }

  /** Brands that ask for it email every new invoice to the customer straight away (PRD §21). */
  private async autoEmail(inv: Invoice, userId: string) {
    const company = await this.prisma.company.findUnique({ where: { id: inv.companyId }, select: { invoiceAutoEmail: true } });
    const to = (inv.billTo as { email?: string | null }).email;
    if (!company?.invoiceAutoEmail || !to) return;
    try {
      await this.email(inv, {}, userId, true);
    } catch (e) {
      const why = (e as Error).message;
      this.logger.warn(`Invoice ${inv.number} was not emailed: ${why}`);
      await this.logEmail(inv.sale.id, userId, `Invoice ${inv.number} could not be emailed to ${to}: ${why}`);
    }
  }

  /** Emails the invoice from the invoices mailbox, with the invoice and order Excel attached. */
  async email(inv: Invoice, body: { to?: string; message?: string }, userId: string, auto = false) {
    const billTo = inv.billTo as { name: string; email?: string | null };
    const to = body.to ?? billTo.email;
    if (!to) throw new BadRequestException('This customer has no email. Enter one to send the invoice.');
    const seller = inv.seller as { brand?: string; name: string };
    const brand = inv.brand?.name ?? seller.brand ?? seller.name;
    const inr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const lines = [
      `Hi ${billTo.name},`,
      body.message?.trim() || `Thank you for your order ${inv.sale.number}. Your invoice ${inv.number} is attached.`,
      `Invoice total: ${inr(Number(inv.total))}. Paid: ${inr(Number(inv.sale.amountPaid))}. Balance due: ${inr(inv.amountDue)}.`,
      ...inv.sale.items.map((i) => `• ${i.productName} × ${i.quantity}: ${inr(Number(i.lineTotal))}`),
      'The attached Excel has the invoice, your details and every item with its photo.',
    ];
    const content = emailLayout({ brand, heading: `${inv.title} ${inv.number}`, lines, footer: `Sent by ${brand}.` });
    await this.mail.send('INVOICES', {
      to,
      subject: `${inv.title} ${inv.number} from ${brand}`,
      ...content,
      attachments: [{ filename: invoiceFileName(inv.number), content: await this.workbook(inv) }],
    });
    await this.logEmail(inv.sale.id, userId, `Invoice ${inv.number} ${auto ? 'emailed automatically' : 'emailed'} to ${to}`);
    return { sent: true, to };
  }

  /** The invoice with its tax per item, then the order sheets: customer details and every item with its photo. */
  async workbook(inv: Invoice) {
    const rate = Number(inv.taxRate);
    const lines: Row[] = inv.sale.items.map((i, n) => {
      const t = splitInclusive(Number(i.lineTotal), rate);
      return [
        n + 1,
        i.sku,
        i.productName,
        i.quantity,
        Number(i.unitPrice),
        Number(i.discount),
        t.taxableValue,
        t.tax,
        Number(i.lineTotal),
      ].map((value) => ({ value }));
    });
    const billTo = inv.billTo as { name: string; gstin?: string | null };
    const taxes = inv.taxes as unknown as TaxLine[];
    const head = (cells: string[]): Row => cells.map((value) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#F3EBDD' }));
    const [order, items] = await orderSheets(this.prisma, inv.sale.id);
    return writeXlsxFile([
      {
        sheet: 'Invoice',
        data: [
          head([
            'Invoice',
            'Date',
            'Order',
            'Bill to',
            'Tax number',
            'Taxable value',
            ...taxes.map((t) => `${t.name} ${t.rate}%`),
            'Total',
            'Paid',
            'Due',
            'Status',
          ]),
          [
            inv.number,
            inv.invoiceDate,
            inv.sale.number,
            billTo.name,
            billTo.gstin ?? '',
            Number(inv.taxableValue),
            ...taxes.map((t) => t.amount),
            Number(inv.total),
            Number(inv.sale.amountPaid),
            inv.amountDue,
            inv.status,
          ].map((value) => ({ value })),
        ],
        dateFormat: 'dd/mm/yyyy',
        columns: Array.from({ length: 10 + taxes.length }, () => ({ width: 16 })),
      },
      order,
      items,
      {
        sheet: 'Tax by item',
        data: [head(['#', 'SKU', 'Item', 'Qty', 'Rate', 'Discount', 'Taxable value', `Tax ${rate}%`, 'Amount']), ...lines],
        columns: [{ width: 5 }, { width: 14 }, { width: 34 }, ...Array.from({ length: 6 }, () => ({ width: 14 }))],
        stickyRowsCount: 1,
      },
    ]).toBuffer();
  }

  async list(scope: CompanyScopeValue, q: z.infer<typeof invoiceQuerySchema>) {
    const statusWhere: Prisma.InvoiceWhereInput =
      q.status === 'ON_HOLD' ? { onHold: true } : q.status ? { onHold: false, sale: { paymentStatus: q.status } } : {};
    const where: Prisma.InvoiceWhereInput = {
      ...companyWhere(scope),
      ...statusWhere,
      ...(q.search
        ? {
            OR: [
              { number: { contains: q.search, mode: 'insensitive' } },
              { sale: { number: { contains: q.search, mode: 'insensitive' } } },
              { billTo: { path: ['name'], string_contains: q.search } },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.invoice.findMany({ where, include: listInclude, orderBy: { invoiceDate: 'desc' }, ...paginate(q.page, q.pageSize) }),
      this.prisma.invoice.count({ where }),
    ]);
    return { items: items.map(withStatus), total, page: q.page, pageSize: q.pageSize };
  }

  /** The invoice with the design to print it in: its brand's template, or the default. */
  async get(scope: CompanyScopeValue, id: string) {
    const i = await this.prisma.invoice.findFirst({ where: { id, ...companyWhere(scope) }, include: detailInclude });
    if (!i) throw new NotFoundException();
    await ensureBuiltIns(this.prisma);
    const { storefront, ...sale } = i.sale;
    const chosen = storefront?.invoiceTemplate ?? (await this.prisma.invoiceTemplate.findFirst({ where: { isDefault: true } }));
    const theme = (storefront?.theme ?? {}) as { logoUrl?: string; colors?: { primary?: string } };
    return {
      ...withStatus({ ...i, sale: { ...sale, storefront: storefront ? { name: storefront.name } : null } }),
      brand: storefront ? { name: storefront.name, logoUrl: theme.logoUrl ?? null, color: theme.colors?.primary ?? null } : null,
      template: chosen
        ? { id: chosen.id, name: chosen.name, layout: chosen.layout, settings: readTemplateSettings(chosen.settings) }
        : null,
    };
  }

  /** Notes on the order's timeline that the invoice was emailed. */
  async logEmail(saleId: string, userId: string, note: string) {
    const sale = await this.prisma.sale.findUniqueOrThrow({ where: { id: saleId }, select: { status: true } });
    await this.prisma.saleEvent.create({ data: { saleId, status: sale.status, userId, note } });
  }

  async update(companyId: string, id: string, body: z.infer<typeof updateInvoiceSchema>) {
    const found = await this.prisma.invoice.findFirst({ where: { id, companyId } });
    if (!found) throw new NotFoundException();
    await this.prisma.invoice.update({ where: { id }, data: { onHold: body.onHold, notes: body.notes } });
    return this.get({ companyIds: [companyId] }, id);
  }
}

type Invoice = Awaited<ReturnType<InvoicesService['get']>>;

export const invoiceFileName = (number: string) => `${number.replaceAll('/', '-')}.xlsx`;
