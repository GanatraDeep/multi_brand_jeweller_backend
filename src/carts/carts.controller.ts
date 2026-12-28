import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { z } from 'zod';
import { CompanyScope, type CompanyScopeValue, RequirePermission } from '../common/decorators';
import { paginationSchema } from '../common/pagination';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { CartsService } from './carts.service';

/** A cart counts as abandoned after this many hours without a change (default a day). */
const hours = z.coerce
  .number()
  .int()
  .min(1)
  .max(24 * 90)
  .default(24);
const listSchema = paginationSchema.extend({
  storefrontId: z.uuid().optional(),
  state: z.enum(['active', 'abandoned', 'ordered']).optional(),
  hours,
  search: z.string().trim().max(100).optional(),
});
const insightSchema = z.object({
  storefrontId: z.uuid().optional(),
  hours,
  days: z.coerce.number().int().min(1).max(365).default(30),
});

/** Website carts for the admin: open, abandoned and ordered, and what shoppers consider (PRD §38, §40). */
@Controller('admin/carts')
export class CartsController {
  constructor(private readonly carts: CartsService) {}

  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  list(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(listSchema)) q: z.infer<typeof listSchema>) {
    return this.carts.list(scope, q);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get('insights')
  insights(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(insightSchema)) q: z.infer<typeof insightSchema>) {
    return this.carts.insights(scope, q);
  }

  @RequirePermission(PERMISSIONS.salesRead)
  @Get(':id')
  get(
    @CompanyScope() scope: CompanyScopeValue,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(z.object({ hours }))) q: { hours: number },
  ) {
    return this.carts.get(scope, id, q.hours);
  }
}
