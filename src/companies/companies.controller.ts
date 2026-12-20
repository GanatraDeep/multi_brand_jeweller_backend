import { Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CurrentUser, SuperAdminOnly } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';

const companySchema = z.object({
  name: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  legalName: z.string().nullable().optional(),
  gstin: z
    .string()
    .regex(/^[0-9]{2}[A-Z0-9]{13}$/, 'GSTIN is 15 characters, starting with the state code')
    .nullable()
    .optional(),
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
  isActive: z.boolean().optional(),
});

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
    return this.prisma.company.create({ data: body });
  }

  @SuperAdminOnly()
  @Patch(':id')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(companySchema.partial())) body: Partial<z.infer<typeof companySchema>>,
  ) {
    const exists = await this.prisma.company.findUnique({ where: { id } });
    if (!exists) throw new NotFoundException();
    return this.prisma.company.update({ where: { id }, data: body });
  }
}
