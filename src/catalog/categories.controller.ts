import {
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  OnModuleInit,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuthUser, CurrentUser, RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { type CategoryWrite, writeCategories } from './category-writes';

const attributeSchema = z.object({
  name: z.string().min(1),
  values: z.array(z.string()).default([]),
  sortOrder: z.number().int().default(0),
});

export const categorySchema = z.object({
  name: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  skuPrefix: z
    .string()
    .regex(/^[A-Za-z]{1,6}$/)
    .transform((s) => s.toUpperCase()),
  skuPadding: z.number().int().min(1).max(8).optional(),
  isActive: z.boolean().optional(),
  imageUrl: z.url().nullable().optional(),
  /** New products get one SKU and stock count per variation (true) or one SKU with the variations as options (false). */
  stockByVariant: z.boolean().optional(),
  attributes: z.array(attributeSchema).optional(),
});
export type CategoryInput = z.infer<typeof categorySchema>;
const updateSchema = patchSchema(categorySchema);
const deleteSchema = z.object({ ids: z.array(z.uuid()).min(1).max(200) });

@Controller('admin/categories')
export class CategoriesController implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalsService,
  ) {}

  onModuleInit() {
    this.approvals.register('category.create', (p) => {
      // Excel imports hold all their rows in one request.
      const bulk = (p as { bulk?: CategoryWrite[] }).bulk;
      return bulk ? writeCategories(this.prisma, bulk) : this.doCreate(p as CategoryInput);
    });
    this.approvals.register('category.update', (p, id) => this.doUpdate(id!, p as Partial<CategoryInput>));
    this.approvals.register('category.delete', (p) => this.doDelete((p as { ids: string[] }).ids));
  }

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
  create(@CurrentUser() user: AuthUser, @Body(new ZodPipe(categorySchema)) body: CategoryInput) {
    return this.approvals.gate(user, 'category.create', { summary: `New category ${body.name} (${body.skuPrefix})`, payload: body }, () =>
      this.doCreate(body),
    );
  }

  /** Updates a category; `attributes`, when sent, replaces the full list. The SKU counter is never reset. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Patch(':id')
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateSchema)) body: Partial<CategoryInput>,
  ) {
    const current = await this.prisma.category.findUnique({
      where: { id },
      include: { attributes: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!current) throw new NotFoundException();
    const changes: string[] = [];
    if (body.name !== undefined && body.name !== current.name) changes.push(`name → ${body.name}`);
    if (body.skuPrefix !== undefined && body.skuPrefix !== current.skuPrefix) changes.push(`SKU prefix → ${body.skuPrefix}`);
    if (body.stockByVariant !== undefined && body.stockByVariant !== current.stockByVariant)
      changes.push(body.stockByVariant ? 'stock per variation' : 'one stock count');
    if (body.imageUrl !== undefined && body.imageUrl !== current.imageUrl) changes.push('image');
    if (
      body.attributes !== undefined &&
      JSON.stringify(body.attributes.map((a) => [a.name, a.values])) !== JSON.stringify(current.attributes.map((a) => [a.name, a.values]))
    )
      changes.push('variations');
    const summary = `Edit category ${current.name}${changes.length ? `: ${changes.join(', ')}` : ''}`;
    return this.approvals.gate(user, 'category.update', { targetId: id, summary, payload: body }, () => this.doUpdate(id, body));
  }

  /** Deletes categories that have no products. */
  @RequirePermission(PERMISSIONS.productsWrite)
  @Post('delete')
  async remove(@CurrentUser() user: AuthUser, @Body(new ZodPipe(deleteSchema)) body: z.infer<typeof deleteSchema>) {
    const cats = await this.prisma.category.findMany({
      where: { id: { in: body.ids } },
      select: { name: true, _count: { select: { products: true } } },
    });
    const busy = cats.filter((c) => c._count.products > 0);
    if (busy.length)
      throw new ConflictException(`Move or delete the products first: ${busy.map((c) => `${c.name} (${c._count.products})`).join(', ')}`);
    return this.approvals.gate(user, 'category.delete', { summary: `Delete ${cats.map((c) => c.name).join(', ')}`, payload: body }, () =>
      this.doDelete(body.ids),
    );
  }

  private doCreate(body: CategoryInput) {
    const { attributes, ...rest } = body;
    return this.prisma.category.create({
      data: { ...rest, attributes: attributes ? { create: attributes } : undefined },
      include: { attributes: true },
    });
  }

  private doUpdate(id: string, body: Partial<CategoryInput>) {
    const { attributes, ...rest } = body;
    return this.prisma.$transaction(async (tx) => {
      if (attributes) {
        await tx.categoryAttribute.deleteMany({ where: { categoryId: id } });
        await tx.categoryAttribute.createMany({ data: attributes.map((a) => ({ ...a, categoryId: id })) });
      }
      return tx.category.update({ where: { id }, data: rest, include: { attributes: true } });
    });
  }

  private async doDelete(ids: string[]) {
    const r = await this.prisma.category.deleteMany({ where: { id: { in: ids }, products: { none: {} } } });
    return { deleted: r.count };
  }
}
