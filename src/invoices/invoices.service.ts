import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { type CompanyScopeValue, companyWhere } from '../common/decorators';
import { round2 } from '../common/money';
import { paginate } from '../common/pagination';
import type { Prisma } from '../generated/prisma/client';
import { recordEvent } from '../integrations/events';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { addressText } from '../sales/address';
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
  constructor(private readonly prisma: PrismaService) {}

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
    return this.get({ companyIds: [companyId] }, id);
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
