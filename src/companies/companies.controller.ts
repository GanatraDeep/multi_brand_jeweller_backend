import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CurrentUser, SuperAdminOnly } from '../common/decorators';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import { readTaxConfig, type TaxConfig, taxConfigSchema } from '../invoices/tax';
import { PrismaService } from '../prisma/prisma.service';

const companySchema = z.object({
  name: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  legalName: z.string().nullable().optional(),
  /** GSTIN under GST, or the VAT / tax registration number under another scheme. */
  gstin: z.string().trim().max(30).nullable().optional(),
  taxConfig: taxConfigSchema.optional(),
  email: z.email().nullable().optional(),
  phone: z.string().nullable().optional(),
  address: z.string().max(500).nullable().optional(),
  invoicePrefix: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,6}$/, 'Use up to 6 letters or digits')
    .optional(),
  state: z.string().max(60).nullable().optional(),
  gstRate: z.number().min(0).max(28).optional(),
  hsnCode: z.string().max(10).optional(),
  bankDetails: z.string().max(500).nullable().optional(),
  invoiceTerms: z.string().max(1000).nullable().optional(),
  invoiceAutoEmail: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

/** A GSTIN has a fixed shape; other tax numbers are free text. */
function checkGstin(value: string | null | undefined, tax: TaxConfig) {
  if (value && tax.scheme === 'GST' && !/^[0-9]{2}[A-Z0-9]{13}$/.test(value))
    throw new BadRequestException('GSTIN is 15 characters, starting with the state code');
}

@Controller('admin/companies')
export class CompaniesController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.prisma.company.findMany({
      where: user.isSuperAdmin ? {} : { id: { in: user.memberships.map((m) => m.companyId) } },
      include: { storefronts: { select: { id: true, name: true, slug: true } } },
      orderBy: { name: 'asc' },
    });
  }

  @SuperAdminOnly()
  @Post()
  create(@Body(new ZodPipe(companySchema)) body: z.infer<typeof companySchema>) {
    checkGstin(body.gstin, body.taxConfig ?? readTaxConfig({}));
    return this.prisma.company.create({ data: body });
  }

  @SuperAdminOnly()
  @Patch(':id')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(patchSchema(companySchema))) body: Partial<z.infer<typeof companySchema>>,
  ) {
    const exists = await this.prisma.company.findUnique({ where: { id } });
    if (!exists) throw new NotFoundException();
    checkGstin(body.gstin ?? exists.gstin, body.taxConfig ?? readTaxConfig(exists.taxConfig));
    return this.prisma.company.update({ where: { id }, data: body });
  }
}
