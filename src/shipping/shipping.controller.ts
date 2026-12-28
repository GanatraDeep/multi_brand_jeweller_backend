import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { AllowCentral, CompanyScope, type CompanyScopeValue, companyWhere, RequirePermission, SuperAdminOnly } from '../common/decorators';
import { round2 } from '../common/money';
import { paginate } from '../common/pagination';
import { PERMISSIONS } from '../common/permissions';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DEFAULT_STICKER_CONFIG, stickerConfigSchema } from './shipping-config';

const templateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  config: stickerConfigSchema,
  /** Brands that print with this design; the default covers the rest. */
  storefrontIds: z.array(z.uuid()).max(100).default([]),
  isDefault: z.boolean().optional(),
});
type TemplateInput = z.infer<typeof templateSchema>;

const MAX_PRINT = 200;
/** Contents listed on a sticker; bigger orders print their totals. */
const MAX_ITEMS = 12;

const stickersSchema = z.object({
  /** Exact orders, comma-separated; the other filters are then ignored. */
  ids: z
    .string()
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(z.uuid()).min(1).max(MAX_PRINT))
    .optional(),
  /** pending = not printed and not sent yet. */
  show: z.enum(['pending', 'printed', 'all']).default('pending'),
  storefrontId: z.uuid().optional(),
  search: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_PRINT).default(50),
});
const printedSchema = z.object({ companyId: z.uuid().optional(), ids: z.array(z.uuid()).min(1).max(MAX_PRINT) });

const stickerSelect = {
  id: true,
  companyId: true,
  number: true,
  saleDate: true,
  status: true,
  total: true,
  amountPaid: true,
  isCod: true,
  courier: true,
  trackingNumber: true,
  packageCount: true,
  packageWeight: true,
  stickerPrintedAt: true,
  shippingAddress: true,
  storefrontId: true,
  storefront: { select: { name: true, theme: true } },
  company: { select: { name: true, legalName: true, address: true, state: true, phone: true, gstin: true } },
  customer: { select: { name: true, phone: true } },
  items: { select: { sku: true, productName: true, quantity: true } },
} satisfies Prisma.SaleSelect;

/** Everything a sticker prints, taken from the order. */
function toSticker(s: Prisma.SaleGetPayload<{ select: typeof stickerSelect }>) {
  const a = s.shippingAddress as Record<string, string | undefined>;
  const theme = (s.storefront?.theme ?? {}) as { logoUrl?: string };
  const due = s.status === 'CANCELLED' ? 0 : round2(Number(s.total) - Number(s.amountPaid));
  return {
    id: s.id,
    companyId: s.companyId,
    number: s.number,
    date: s.saleDate,
    status: s.status,
    storefrontId: s.storefrontId,
    brand: { name: s.storefront?.name ?? s.company.name, logoUrl: theme.logoUrl ?? null },
    to: {
      name: a.name || s.customer?.name || 'Customer',
      phone: a.phone || s.customer?.phone || null,
      line1: a.line1 ?? '',
      line2: a.line2 || null,
      landmark: a.landmark || null,
      city: a.city ?? '',
      state: a.state ?? '',
      pincode: a.pincode ?? '',
    },
    from: {
      name: s.company.legalName || s.company.name,
      address: s.company.address,
      state: s.company.state,
      phone: s.company.phone,
      gstin: s.company.gstin,
    },
    isCod: s.isCod,
    total: Number(s.total),
    due,
    /** What the courier collects at the door. */
    collect: s.isCod ? due : 0,
    courier: s.courier,
    trackingNumber: s.trackingNumber,
    packageCount: s.packageCount,
    packageWeight: s.packageWeight === null ? null : Number(s.packageWeight),
    items: s.items.slice(0, MAX_ITEMS).map((i) => ({ sku: i.sku, name: i.productName, quantity: i.quantity })),
    skus: s.items.length,
    pieces: s.items.reduce((n, i) => n + i.quantity, 0),
    printedAt: s.stickerPrintedAt,
  };
}

/** Shipping stickers: their designs, and the delivery orders to print them for. */
@Controller('admin/shipping')
export class ShippingController {
  constructor(private readonly prisma: PrismaService) {}

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('stickers')
  async stickers(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(stickersSchema)) q: z.infer<typeof stickersSchema>) {
    const where: Prisma.SaleWhereInput = {
      ...companyWhere(scope),
      shippingAddress: { not: Prisma.AnyNull },
      status: { not: 'CANCELLED' },
      ...(q.ids
        ? { id: { in: q.ids } }
        : {
            storefrontId: q.storefrontId,
            ...(q.show === 'pending'
              ? { stickerPrintedAt: null, status: { in: ['CREATED', 'PROCESSING', 'VERIFIED', 'PACKED'] } }
              : q.show === 'printed'
                ? { stickerPrintedAt: { not: null } }
                : {}),
            ...(q.search
              ? {
                  OR: [
                    { number: { contains: q.search, mode: 'insensitive' } },
                    { trackingNumber: { contains: q.search, mode: 'insensitive' } },
                    { customer: { name: { contains: q.search, mode: 'insensitive' } } },
                    { customer: { phone: { contains: q.search } } },
                  ],
                }
              : {}),
          }),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.sale.findMany({
        where,
        select: stickerSelect,
        orderBy: { saleDate: q.ids || q.show === 'pending' ? 'asc' : 'desc' },
        ...(q.ids ? {} : paginate(q.page, q.pageSize)),
      }),
      this.prisma.sale.count({ where }),
    ]);
    return { items: rows.map(toSticker), total, page: q.page, pageSize: q.pageSize };
  }

  /** Marks stickers as printed so they leave the "to print" list. Works across the brands the person can sell for. */
  @AllowCentral()
  @RequirePermission(PERMISSIONS.salesWrite)
  @Post('stickers/printed')
  @HttpCode(200)
  async printed(@CompanyScope() scope: CompanyScopeValue, @Body(new ZodPipe(printedSchema)) body: z.infer<typeof printedSchema>) {
    const { count } = await this.prisma.sale.updateMany({
      where: { ...companyWhere(scope), id: { in: body.ids } },
      data: { stickerPrintedAt: new Date() },
    });
    return { printed: count };
  }

  /** Designs, default first. The standard one is created on first use so printing always works. */
  @RequirePermission(PERMISSIONS.salesRead)
  @Get('templates')
  async templates() {
    if (!(await this.prisma.shippingTemplate.count())) {
      await this.prisma.shippingTemplate.create({
        data: { name: 'Standard 100 × 150 mm', config: DEFAULT_STICKER_CONFIG as Prisma.InputJsonValue, isDefault: true },
      });
    }
    return this.prisma.shippingTemplate.findMany({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
  }

  @SuperAdminOnly()
  @Post('templates')
  create(@Body(new ZodPipe(templateSchema)) body: TemplateInput) {
    return this.prisma.$transaction(async (tx) => {
      const t = await tx.shippingTemplate.create({
        data: { ...body, config: body.config as Prisma.InputJsonValue, isDefault: body.isDefault ?? false },
      });
      await this.settle(tx, t);
      return t;
    });
  }

  @SuperAdminOnly()
  @Patch('templates/:id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(patchSchema(templateSchema))) body: Partial<TemplateInput>) {
    const found = await this.find(id);
    if (body.isDefault === false && found.isDefault) throw new BadRequestException('Make another design the default instead');
    return this.prisma.$transaction(async (tx) => {
      const t = await tx.shippingTemplate.update({
        where: { id },
        data: { ...body, config: body.config as Prisma.InputJsonValue | undefined },
      });
      await this.settle(tx, t);
      return t;
    });
  }

  @SuperAdminOnly()
  @Delete('templates/:id')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    if ((await this.find(id)).isDefault) throw new BadRequestException('Make another design the default before deleting this one');
    await this.prisma.shippingTemplate.delete({ where: { id } });
  }

  private async find(id: string) {
    const t = await this.prisma.shippingTemplate.findUnique({ where: { id } });
    if (!t) throw new NotFoundException('Sticker design not found');
    return t;
  }

  /** One default, and each brand on one design: the design just saved wins. */
  private async settle(tx: Prisma.TransactionClient, saved: { id: string; isDefault: boolean; storefrontIds: string[] }) {
    if (saved.isDefault) await tx.shippingTemplate.updateMany({ where: { id: { not: saved.id } }, data: { isDefault: false } });
    if (!saved.storefrontIds.length) return;
    const others = await tx.shippingTemplate.findMany({
      where: { id: { not: saved.id }, storefrontIds: { hasSome: saved.storefrontIds } },
    });
    for (const o of others) {
      await tx.shippingTemplate.update({
        where: { id: o.id },
        data: { storefrontIds: o.storefrontIds.filter((s) => !saved.storefrontIds.includes(s)) },
      });
    }
  }
}
