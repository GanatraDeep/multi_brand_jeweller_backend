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
  Put,
} from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission, SuperAdminOnly } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BUILT_IN_TEMPLATES, type InvoiceTemplateInput, invoiceTemplateSchema, readTemplateSettings } from './invoice-template';

const assignSchema = z.object({
  /** storefrontId → templateId (null = use the default). */
  assignments: z.array(z.object({ storefrontId: z.uuid(), templateId: z.uuid().nullable() })).min(1),
});

const withSettings = <T extends { settings: unknown }>(t: T) => ({ ...t, settings: readTemplateSettings(t.settings) });

/** Invoice designs. Anyone who can see orders can list them; only the owner changes them or assigns them to brands. */
@Controller('admin/invoice-templates')
export class InvoiceTemplatesController {
  constructor(private readonly prisma: PrismaService) {}

  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  async list() {
    await ensureBuiltIns(this.prisma);
    const templates = await this.prisma.invoiceTemplate.findMany({
      include: { storefronts: { select: { id: true, name: true } } },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
    return templates.map(withSettings);
  }

  @SuperAdminOnly()
  @Post()
  create(@Body(new ZodPipe(invoiceTemplateSchema)) body: InvoiceTemplateInput) {
    return this.prisma.$transaction(async (tx) => {
      if (body.isDefault) await tx.invoiceTemplate.updateMany({ data: { isDefault: false } });
      const t = await tx.invoiceTemplate.create({
        data: {
          name: body.name,
          layout: body.layout,
          settings: body.settings as Prisma.InputJsonValue,
          isDefault: body.isDefault ?? false,
        },
        include: { storefronts: { select: { id: true, name: true } } },
      });
      return withSettings(t);
    });
  }

  @SuperAdminOnly()
  @Patch(':id')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(patchSchema(invoiceTemplateSchema))) body: Partial<InvoiceTemplateInput>,
  ) {
    const found = await this.prisma.invoiceTemplate.findUnique({ where: { id } });
    if (!found) throw new NotFoundException();
    if (body.isDefault === false && found.isDefault) throw new BadRequestException('Make another template the default instead');
    return this.prisma.$transaction(async (tx) => {
      if (body.isDefault) await tx.invoiceTemplate.updateMany({ where: { id: { not: id } }, data: { isDefault: false } });
      const t = await tx.invoiceTemplate.update({
        where: { id },
        data: {
          name: body.name,
          layout: body.layout,
          isDefault: body.isDefault,
          settings: body.settings as Prisma.InputJsonValue | undefined,
        },
        include: { storefronts: { select: { id: true, name: true } } },
      });
      return withSettings(t);
    });
  }

  /** Brands using it fall back to the default. The default itself can't be deleted. */
  @SuperAdminOnly()
  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    const found = await this.prisma.invoiceTemplate.findUnique({ where: { id } });
    if (!found) throw new NotFoundException();
    if (found.isDefault) throw new BadRequestException('Make another template the default before deleting this one');
    await this.prisma.invoiceTemplate.delete({ where: { id } });
  }

  /** Chooses the template each brand's invoices use. */
  @SuperAdminOnly()
  @Put('assignments')
  async assign(@Body(new ZodPipe(assignSchema)) body: z.infer<typeof assignSchema>) {
    await this.prisma.$transaction(
      body.assignments.map((a) =>
        this.prisma.storefront.update({ where: { id: a.storefrontId }, data: { invoiceTemplateId: a.templateId } }),
      ),
    );
    return this.list();
  }
}

/** Creates the starter designs the first time templates are needed. */
export async function ensureBuiltIns(prisma: PrismaService) {
  if ((await prisma.invoiceTemplate.count()) > 0) return;
  await prisma.invoiceTemplate.createMany({
    data: BUILT_IN_TEMPLATES.map((t) => ({
      name: t.name,
      layout: t.layout,
      settings: t.settings as Prisma.InputJsonValue,
      isDefault: t.isDefault ?? false,
    })),
  });
}
