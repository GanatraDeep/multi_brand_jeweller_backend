import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { z } from 'zod';
import { CompanyScope, type CompanyScopeValue, companyWhere, RequirePermission } from '../common/decorators';
import { paginationSchema } from '../common/pagination';
import { PERMISSIONS } from '../common/permissions';
import { round2 } from '../common/money';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';

const listSchema = paginationSchema.extend({
  search: z.string().optional(),
  /** Only customers who still owe money. */
  owing: z.stringbool().optional(),
});

/** Customers with what they bought and what they still owe (cancelled orders excluded). */
@Controller('admin/customers')
export class CustomersController {
  constructor(private readonly prisma: PrismaService) {}

  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  async list(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(listSchema)) q: z.infer<typeof listSchema>) {
    const customers = await this.prisma.customer.findMany({
      where: {
        ...companyWhere(scope),
        ...(q.search
          ? {
              OR: [
                { name: { contains: q.search, mode: 'insensitive' } },
                { phone: { contains: q.search } },
                { email: { contains: q.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: { company: { select: { id: true, name: true } } },
      orderBy: { name: 'asc' },
    });
    const totals = await this.prisma.sale.groupBy({
      by: ['customerId'],
      where: { customerId: { in: customers.map((c) => c.id) }, status: { not: 'CANCELLED' } },
      _sum: { total: true, amountPaid: true },
      _count: { _all: true },
      _max: { saleDate: true },
    });
    const byId = new Map(totals.map((t) => [t.customerId, t]));
    let rows = customers.map((c) => {
      const t = byId.get(c.id);
      const spent = Number(t?._sum.total ?? 0);
      return {
        ...c,
        orders: t?._count._all ?? 0,
        spent: round2(spent),
        due: round2(spent - Number(t?._sum.amountPaid ?? 0)),
        lastOrderAt: t?._max.saleDate ?? null,
      };
    });
    if (q.owing) rows = rows.filter((r) => r.due > 0);
    rows.sort((a, b) => b.due - a.due || b.spent - a.spent);
    const start = (q.page - 1) * q.pageSize;
    return {
      items: rows.slice(start, start + q.pageSize),
      total: rows.length,
      page: q.page,
      pageSize: q.pageSize,
      summary: { customers: rows.length, due: round2(rows.reduce((s, r) => s + r.due, 0)) },
    };
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get(':id')
  async get(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string) {
    const c = await this.prisma.customer.findFirst({
      where: { id, ...companyWhere(scope) },
      include: {
        company: { select: { id: true, name: true } },
        sales: {
          orderBy: { saleDate: 'desc' },
          take: 50,
          select: {
            id: true,
            number: true,
            saleDate: true,
            status: true,
            total: true,
            amountPaid: true,
            paymentStatus: true,
            storefront: { select: { name: true } },
          },
        },
      },
    });
    if (!c) throw new NotFoundException();
    return c;
  }
}
