import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { SuperAdminOnly } from '../common/decorators';
import { ALL_PERMISSIONS, Permission } from '../common/permissions';
import { patchSchema, ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';

const userSelect = {
  id: true,
  email: true,
  name: true,
  phone: true,
  isSuperAdmin: true,
  isActive: true,
  memberships: {
    select: { companyId: true, isCompanyAdmin: true, roleId: true, permissions: true, role: { select: { id: true, name: true } } },
  },
} as const;

const createUserSchema = z.object({
  email: z.email().toLowerCase(),
  name: z.string().min(1),
  phone: z.string().optional(),
  password: z.string().min(8),
  isSuperAdmin: z.boolean().optional(),
});

const updateUserSchema = patchSchema(createUserSchema).extend({ isActive: z.boolean().optional() });

const membershipsSchema = z.array(
  z.object({
    companyId: z.uuid(),
    isCompanyAdmin: z.boolean().default(false),
    /** The member's role in this company; `permissions` are extras on top of it. */
    roleId: z.uuid().nullable().optional(),
    permissions: z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])).default([]),
  }),
);

/** Staff accounts and per-company permissions. Super admin only for now. */
@SuperAdminOnly()
@Controller('admin/users')
export class UsersController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('permissions')
  permissions() {
    return ALL_PERMISSIONS;
  }

  @Get()
  list() {
    return this.prisma.user.findMany({ select: userSelect, orderBy: { name: 'asc' } });
  }

  @Post()
  async create(@Body(new ZodPipe(createUserSchema)) body: z.infer<typeof createUserSchema>) {
    const { password, ...rest } = body;
    return this.prisma.user.create({
      data: { ...rest, passwordHash: await bcrypt.hash(password, 10) },
      select: userSelect,
    });
  }

  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateUserSchema)) body: z.infer<typeof updateUserSchema>) {
    const { password, ...rest } = body;
    return this.prisma.user.update({
      where: { id },
      data: { ...rest, ...(password ? { passwordHash: await bcrypt.hash(password, 10), tokenVersion: { increment: 1 } } : {}) },
      select: userSelect,
    });
  }

  /** Replaces all company memberships of a user. */
  @Put(':id/memberships')
  async setMemberships(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(membershipsSchema)) body: z.infer<typeof membershipsSchema>,
  ) {
    await this.prisma.$transaction([
      this.prisma.membership.deleteMany({ where: { userId: id } }),
      this.prisma.membership.createMany({ data: body.map((m) => ({ ...m, userId: id })) }),
    ]);
    return this.prisma.user.findUniqueOrThrow({ where: { id }, select: userSelect });
  }
}
