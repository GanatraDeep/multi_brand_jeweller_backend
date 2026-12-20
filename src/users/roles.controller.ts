import { Body, ConflictException, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { SuperAdminOnly } from '../common/decorators';
import { ALL_PERMISSIONS, Permission } from '../common/permissions';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

const roleSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200).nullable().optional(),
  permissions: z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])),
});
type RoleInput = z.infer<typeof roleSchema>;

/** Starter roles created the first time the list is opened; they can be edited or deleted like any other. */
const STARTER_ROLES: RoleInput[] = [
  {
    name: 'Sales',
    description: 'Takes orders and sees stock',
    permissions: ['products.read', 'inventory.read', 'sales.read', 'sales.write'],
  },
  {
    name: 'Warehouse',
    description: 'Receives purchases and manages stock',
    permissions: ['products.read', 'inventory.read', 'purchases.read', 'purchases.write'],
  },
  {
    name: 'Catalogue',
    description: 'Edits products and prices',
    permissions: ['products.read', 'products.write', 'prices.write', 'inventory.read'],
  },
];

const roleSelect = {
  id: true,
  name: true,
  description: true,
  permissions: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { memberships: true } },
} as const;

/** Named permission sets assigned to team members per brand. Super admin only. */
@SuperAdminOnly()
@Controller('admin/roles')
export class RolesController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list() {
    if ((await this.prisma.role.count()) === 0) {
      await this.prisma.role.createMany({ data: STARTER_ROLES, skipDuplicates: true });
    }
    return this.prisma.role.findMany({ select: roleSelect, orderBy: { name: 'asc' } });
  }

  @Post()
  create(@Body(new ZodPipe(roleSchema)) body: RoleInput) {
    return this.unique(() => this.prisma.role.create({ data: body, select: roleSelect }));
  }

  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(patchSchema(roleSchema))) body: Partial<RoleInput>) {
    return this.unique(() => this.prisma.role.update({ where: { id }, data: body, select: roleSelect }));
  }

  /** Members who had this role keep only their extra permissions. */
  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    await this.prisma.role.delete({ where: { id } });
  }

  private async unique<T>(fn: () => Promise<T>) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        throw new ConflictException('A role with this name already exists');
      throw e;
    }
  }
}
