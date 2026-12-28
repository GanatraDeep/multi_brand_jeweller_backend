import { Body, Controller, Delete, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client';
import { z } from 'zod';
import { RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { DEFAULT_LABEL_CONFIG, labelConfigSchema } from './label-config';

const templateSchema = z.object({
  name: z.string().min(1).max(60),
  config: labelConfigSchema,
  isDefault: z.boolean().optional(),
});
type TemplateInput = z.infer<typeof templateSchema>;

/** Barcode label templates, shared by every brand (stock and SKUs are shared too). */
@Controller('admin/label-templates')
export class LabelsController {
  constructor(private readonly prisma: PrismaService) {}

  /** Lists templates, default first. Creates the standard one on first use so printing always works. */
  @RequirePermission(PERMISSIONS.productsRead)
  @Get()
  async list() {
    const count = await this.prisma.labelTemplate.count();
    if (count === 0) {
      await this.prisma.labelTemplate.create({
        data: { name: 'Standard 50 × 25 mm', config: DEFAULT_LABEL_CONFIG as Prisma.InputJsonValue, isDefault: true },
      });
    }
    return this.prisma.labelTemplate.findMany({ orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] });
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Post()
  create(@Body(new ZodPipe(templateSchema)) body: TemplateInput) {
    return this.prisma.$transaction(async (tx) => {
      if (body.isDefault) await tx.labelTemplate.updateMany({ data: { isDefault: false } });
      return tx.labelTemplate.create({
        data: { name: body.name, config: body.config as Prisma.InputJsonValue, isDefault: body.isDefault ?? false },
      });
    });
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(patchSchema(templateSchema))) body: Partial<TemplateInput>) {
    await this.find(id);
    return this.prisma.$transaction(async (tx) => {
      if (body.isDefault) await tx.labelTemplate.updateMany({ where: { id: { not: id } }, data: { isDefault: false } });
      return tx.labelTemplate.update({
        where: { id },
        data: { name: body.name, isDefault: body.isDefault, config: body.config as Prisma.InputJsonValue | undefined },
      });
    });
  }

  /** Deletes a template; if it was the default, the oldest remaining one becomes the default. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Delete(':id')
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    const t = await this.find(id);
    await this.prisma.labelTemplate.delete({ where: { id } });
    if (t.isDefault) {
      const next = await this.prisma.labelTemplate.findFirst({ orderBy: { createdAt: 'asc' } });
      if (next) await this.prisma.labelTemplate.update({ where: { id: next.id }, data: { isDefault: true } });
    }
    return { ok: true };
  }

  private async find(id: string) {
    const t = await this.prisma.labelTemplate.findUnique({ where: { id } });
    if (!t) throw new NotFoundException('Label template not found');
    return t;
  }
}
