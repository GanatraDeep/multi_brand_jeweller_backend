import { Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { AuthUser, CompanyScope, type CompanyScopeValue, CurrentUser, RequirePermission } from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import { type EmployeeInput, employeeSchema, HrService, markSchema, registerQuerySchema, updateEmployeeSchema } from './hr.service';

/**
 * Employees and attendance (PRD §14). Salary data needs hr.manage; anyone linked to an employee
 * record can see their own month at /admin/hr/me/attendance.
 */
@Controller('admin/hr')
export class HrController {
  constructor(private readonly hr: HrService) {}

  @RequirePermission(PERMISSIONS.hrManage)
  @Get('employees')
  employees(@CompanyScope() scope: CompanyScopeValue) {
    return this.hr.listEmployees(scope);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Post('employees')
  create(@Body(new ZodPipe(employeeSchema)) body: EmployeeInput) {
    return this.hr.createEmployee(body);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Patch('employees/:id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(updateEmployeeSchema)) body: z.infer<typeof updateEmployeeSchema>) {
    return this.hr.updateEmployee(id, body);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Get('attendance')
  register(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(registerQuerySchema)) q: z.infer<typeof registerQuerySchema>) {
    return this.hr.register(scope, q);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Put('attendance')
  mark(@CurrentUser() user: AuthUser, @Body(new ZodPipe(markSchema)) body: z.infer<typeof markSchema>) {
    return this.hr.mark(user.id, body);
  }

  /** Your own attendance for a month, without salary figures. */
  @Get('me/attendance')
  async mine(@CurrentUser() user: AuthUser, @Query(new ZodPipe(registerQuerySchema)) q: z.infer<typeof registerQuerySchema>) {
    const me = await this.hr.me(user.id);
    if (!me) throw new NotFoundException('Your login is not linked to an employee record');
    const r = await this.hr.register({}, q, me.id);
    return {
      ...r,
      employees: r.employees.map(({ summary, ...e }) => {
        const { monthlySalary: _s, earned: _e, allowances: _a, deductions: _d, estimatedPay: _p, ...counts } = summary;
        return { ...e, summary: counts };
      }),
    };
  }
}
