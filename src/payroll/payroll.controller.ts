import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import writeXlsxFile, { type Row } from 'write-excel-file/node';
import { z } from 'zod';
import {
  AuthUser,
  CompanyId,
  CompanyScope,
  type CompanyScopeValue,
  CurrentUser,
  RequirePermission,
  SuperAdminOnly,
} from '../common/decorators';
import { PERMISSIONS } from '../common/permissions';
import { ZodPipe } from '../common/zod.pipe';
import type { SlipDetail } from './pay';
import { PayrollReportService, type ReportQuery, reportQuerySchema } from './payroll-report.service';
import { PT_PRESETS } from './payroll-settings';
import {
  advanceSchema,
  draftBodySchema,
  monthSchema,
  payBodySchema,
  PayrollService,
  repaySchema,
  settingsBodySchema,
  updateAdvanceSchema,
} from './payroll.service';

const monthBody = z.object({ month: monthSchema });
type MonthBody = z.infer<typeof monthBody>;
const monthQuery = z.object({ month: monthSchema, format: z.enum(['json', 'xlsx']).default('json') });

const head = (cells: string[]): Row => cells.map((value) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#F3EBDD' }));
async function sendXlsx(res: Response, filename: string, sheets: { sheet: string; data: Row[] }[]) {
  const buf = await writeXlsxFile(
    sheets.map((s) => ({ ...s, stickyRowsCount: 1, columns: (s.data[0] ?? []).map(() => ({ width: 16 })) })),
  ).toBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buf);
}
const lines = (list: SlipDetail['deductions'], ...codes: string[]) =>
  Math.round(list.reduce((t, l) => t + (codes.includes(l.code) ? l.amount : 0), 0) * 100) / 100;
const hours = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

/**
 * Payroll: a live monthly draft from attendance, finalised into salary slips, plus advances and reports.
 * Everything needs hr.manage in the company; staff see only their own finalised slips at /me/payslips.
 */
@Controller('admin/hr')
export class PayrollController {
  constructor(
    private readonly payroll: PayrollService,
    private readonly reports: PayrollReportService,
  ) {}

  @RequirePermission(PERMISSIONS.hrManage)
  @Get('payroll/settings')
  async settings(@CompanyScope() scope: CompanyScopeValue) {
    return { companies: await this.payroll.settings(scope), professionalTaxPresets: PT_PRESETS };
  }

  @SuperAdminOnly()
  @Put('payroll/settings')
  saveSettings(@Body(new ZodPipe(settingsBodySchema)) body: z.infer<typeof settingsBodySchema>) {
    return this.payroll.saveSettings(body);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Get('payroll')
  async month(
    @CompanyScope() scope: CompanyScopeValue,
    @Query(new ZodPipe(monthQuery)) q: z.infer<typeof monthQuery>,
    @Res() res: Response,
  ) {
    const r = await this.payroll.month(scope, q.month);
    if (q.format !== 'xlsx') return res.json(r);
    return sendXlsx(res, `payroll-${q.month}.xlsx`, [
      {
        sheet: 'Salary register',
        data: [
          head([
            'Company',
            'Code',
            'Employee',
            'Department',
            'Status',
            'Payable days',
            'Hours',
            'Overtime hours',
            'Gross',
            'PF',
            'ESI',
            'Professional tax',
            'Income tax',
            'Advance',
            'Other deductions',
            'Net pay',
            'Employer PF',
            'Employer ESI',
            'Total cost',
            'UAN',
            'ESI number',
            'PAN',
            'Bank details',
            'Paid on',
            'Reference',
          ]),
          ...r.companies.flatMap((c) =>
            c.slips
              .filter((s) => !s.draft?.skip)
              .map(({ employee: e, detail: d, ...s }): Row => {
                const known = ['pf', 'esi', 'pt', 'tds', 'advance'];
                const profile = e.terms.profile;
                return [
                  c.company.name,
                  e.code,
                  e.name,
                  e.department,
                  c.finalizedAt ? (s.paidOn ? 'Paid' : 'To pay') : 'Draft',
                  d.days.payable,
                  hours(d.workedMinutes),
                  hours(d.overtimeMinutes),
                  d.gross,
                  lines(d.deductions, 'pf'),
                  lines(d.deductions, 'esi'),
                  lines(d.deductions, 'pt'),
                  lines(d.deductions, 'tds'),
                  lines(d.deductions, 'advance'),
                  Math.round((d.totalDeductions - lines(d.deductions, ...known)) * 100) / 100,
                  d.net,
                  lines(d.employer, 'pf'),
                  lines(d.employer, 'esi'),
                  d.employerCost,
                  profile.uan,
                  profile.esiNumber,
                  profile.pan,
                  e.bankDetails,
                  s.paidOn,
                  s.paymentReference,
                ];
              }),
          ),
        ],
      },
    ]);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Put('payroll/draft')
  saveDraft(@CompanyId() companyId: string, @Body(new ZodPipe(draftBodySchema)) body: z.infer<typeof draftBodySchema>) {
    return this.payroll.saveDraft(companyId, body);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Post('payroll/finalize')
  finalize(@CurrentUser() user: AuthUser, @CompanyId() companyId: string, @Body(new ZodPipe(monthBody)) body: MonthBody) {
    return this.payroll.finalize(companyId, body.month, user.name);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Post('payroll/reopen')
  @HttpCode(200)
  reopen(@CompanyId() companyId: string, @Body(new ZodPipe(monthBody)) body: MonthBody) {
    return this.payroll.reopen(companyId, body.month);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Post('payroll/pay')
  @HttpCode(200)
  pay(@CompanyId() companyId: string, @Body(new ZodPipe(payBodySchema)) body: z.infer<typeof payBodySchema>) {
    return this.payroll.pay(companyId, body);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Get('payroll/slips/:id')
  slip(@CompanyScope() scope: CompanyScopeValue, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.slip(scope, id);
  }

  /** Your own finalised salary slips. */
  @Get('me/payslips')
  mySlips(@CurrentUser() user: AuthUser) {
    return this.payroll.mySlips(user.id);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Get('advances')
  advances(@CompanyScope() scope: CompanyScopeValue) {
    return this.payroll.advances(scope);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Post('advances')
  createAdvance(
    @CurrentUser() user: AuthUser,
    @CompanyId() companyId: string,
    @Body(new ZodPipe(advanceSchema)) body: z.infer<typeof advanceSchema>,
  ) {
    return this.payroll.createAdvance(companyId, body, user.name);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Patch('advances/:id')
  updateAdvance(
    @CompanyId() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateAdvanceSchema)) body: z.infer<typeof updateAdvanceSchema>,
  ) {
    return this.payroll.updateAdvance(companyId, id, body);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Post('advances/:id/repay')
  repay(
    @CurrentUser() user: AuthUser,
    @CompanyId() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(repaySchema)) body: z.infer<typeof repaySchema>,
  ) {
    return this.payroll.repay(companyId, id, body, user.name);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Delete('advances/:id')
  removeAdvance(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.removeAdvance(companyId, id);
  }

  @RequirePermission(PERMISSIONS.hrManage)
  @Get('payroll/report')
  async report(@CompanyScope() scope: CompanyScopeValue, @Query(new ZodPipe(reportQuerySchema)) q: ReportQuery, @Res() res: Response) {
    const r = await this.reports.report(scope, q);
    // The day log is only worth sending to the screen for one person or one day; Excel always has it.
    if (q.format !== 'xlsx') return res.json({ ...r, log: q.employeeId || q.from === q.to ? r.log : [] });
    const attendanceHead = [
      'Present',
      'Half days',
      'Absent',
      'Paid leave',
      'Unpaid leave',
      'Offs',
      'Late',
      'Payable days',
      'Hours',
      'Overtime hours',
      'Earned',
    ];
    const salaryHead = [
      'Gross',
      'PF',
      'ESI',
      'Professional tax',
      'Income tax',
      'Advance',
      'Other deductions',
      'Net pay',
      'Paid',
      'Employer PF',
      'Employer ESI',
      'Total cost',
    ];
    type Totals = (typeof r)['totals'];
    const att = ({ attendance: a }: Totals) => [
      a.present,
      a.halfDays,
      a.absent,
      a.paidLeave,
      a.unpaidLeave,
      a.offs,
      a.late,
      a.payable,
      hours(a.workedMinutes),
      hours(a.overtimeMinutes),
      a.earned,
    ];
    const sal = ({ salary: s }: Totals) => [
      s.gross,
      s.pf,
      s.esi,
      s.professionalTax,
      s.incomeTax,
      s.advance,
      s.otherDeductions,
      s.net,
      s.paid,
      s.employerPf,
      s.employerEsi,
      s.employerCost,
    ];
    const withSalary = r.salaryMonths.length > 0;
    const periodSalary = withSalary && q.group === 'month';
    return sendXlsx(res, `staff-${r.from}-to-${r.to}.xlsx`, [
      {
        sheet: 'Employees',
        data: [
          head(['Code', 'Employee', 'Company', 'Department', ...attendanceHead, ...(withSalary ? salaryHead : [])]),
          ...r.employees.map((e): Row => [e.code, e.name, e.company.name, e.department, ...att(e), ...(withSalary ? sal(e) : [])]),
          ['Total', null, null, null, ...att(r.totals), ...(withSalary ? sal(r.totals) : [])],
        ],
      },
      {
        sheet: 'By period',
        data: [
          head(['From', 'To', ...attendanceHead, ...(periodSalary ? salaryHead : [])]),
          ...r.periods.map((p): Row => [p.from, p.to, ...att(p), ...(periodSalary ? sal(p) : [])]),
        ],
      },
      {
        sheet: 'Day by day',
        data: [
          head(['Date', 'Code', 'Employee', 'Status', 'In', 'Out', 'Hours', 'Overtime hours', 'Late', 'Earned', 'Note']),
          ...r.log.map(
            (l): Row => [
              l.date,
              l.code,
              l.name,
              l.status,
              l.inTime,
              l.outTime,
              hours(l.workedMinutes),
              hours(l.overtimeMinutes),
              l.late ? 'Yes' : null,
              l.earned,
              l.note,
            ],
          ),
        ],
      },
    ]);
  }
}
