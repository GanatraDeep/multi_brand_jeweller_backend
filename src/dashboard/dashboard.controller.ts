import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { CompanyScope, type CompanyScopeValue, RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { DashboardService } from './dashboard.service';

const querySchema = z.object({ days: z.coerce.number().int().min(1).max(366).default(30) });

@Controller('admin/dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  /** Consolidated for all brands by default; one company with `X-Company-Id`. */
  @RequirePermission(PERMISSIONS.salesRead)
  @Get()
  summary(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(querySchema)) q: z.infer<typeof querySchema>) {
    return this.dashboard.summary(scope, q.days);
  }
}
