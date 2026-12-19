import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';

const attributeSchema = z.object({
  name: z.string().min(1),
  values: z.array(z.string()).default([]),
  sortOrder: z.number().int().default(0),
});

const categorySchema = z.object({
  name: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  skuPrefix: z
    .string()
    .regex(/^[A-Za-z]{1,6}$/)
    .transform((s) => s.toUpperCase()),
  skuPadding: z.number().int().min(1).max(8).optional(),
  isActive: z.boolean().optional(),
  imageUrl: z.url().nullable().optional(),
  attributes: z.array(attributeSchema).optional(),
});

@Controller('admin/categories')
export class CategoriesController {
  constructor(private readonly prisma: PrismaService) {}

  @RequirePermission(PERMISSIONS.productsRead)
  @Get()
  list() {
    return this.prisma.category.findMany({
      include: { attributes: { orderBy: { sortOrder: 'asc' } }, _count: { select: { products: true } } },
      orderBy: { name: 'asc' },
    });
  }

  @RequirePermission(PERMISSIONS.productsWrite)
  @Post()
  create(@Body(new ZodPipe(categorySchema)) body: z.infer<typeof categorySchema>) {
    const { attributes, ...rest } = body;
    return this.prisma.category.create({
      data: { ...rest, attributes: attributes ? { create: attributes } : undefined },
      include: { attributes: true },
    });
  }

  /** Updates a category; `attributes`, when sent, replaces the full list. The SKU counter is never reset. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(categorySchema.partial())) body: Partial<z.infer<typeof categorySchema>>,
  ) {
    const { attributes, ...rest } = body;
    return this.prisma.$transaction(async (tx) => {
      if (attributes) {
        await tx.categoryAttribute.deleteMany({ where: { categoryId: id } });
        await tx.categoryAttribute.createMany({ data: attributes.map((a) => ({ ...a, categoryId: id })) });
      }
      return tx.category.update({ where: { id }, data: rest, include: { attributes: true } });
    });
  }
}
