import { BadRequestException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { type CompanyScopeValue, companyWhere } from '../common/decorators';
import { round2 } from '../common/money';
import { PrismaService } from '../prisma/prisma.service';
import { addDays, monthDays, monthsBetween, weekday } from './dates';
import { type EvaluatedDay, evaluateMonth, type PayTerms, type SlipDetail } from './pay';
import { readPayProfile } from './pay-profile';
import { type PayrollSettings, payrollSettingsSchema, readPayrollSettings } from './payroll-settings';
import { dayRecords, type EmployeeSnapshot, payTerms } from './payroll.service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-20');
export const reportQuerySchema = z.object({
  from: day,
  to: day,
  employeeId: z.uuid().optional(),
  group: z.enum(['day', 'week', 'month']).default('day'),
  format: z.enum(['json', 'xlsx']).default('json'),
});
export type ReportQuery = z.infer<typeof reportQuerySchema>;

const emptyAttendance = () => ({
  present: 0,
  halfDays: 0,
  absent: 0,
  paidLeave: 0,
  unpaidLeave: 0,
  offs: 0,
  late: 0,
  payable: 0,
  workedMinutes: 0,
  overtimeMinutes: 0,
  /** Salary and overtime earned day by day, before allowances and deductions. */
  earned: 0,
});
type AttendanceTotals = ReturnType<typeof emptyAttendance>;

const emptySalary = () => ({
  slips: 0,
  gross: 0,
  overtime: 0,
  pf: 0,
  esi: 0,
  professionalTax: 0,
  incomeTax: 0,
  advance: 0,
  otherDeductions: 0,
  deductions: 0,
  net: 0,
  paid: 0,
  employerPf: 0,
  employerEsi: 0,
  employerCost: 0,
});
type SalaryTotals = ReturnType<typeof emptySalary>;

function addDay(t: AttendanceTotals, d: EvaluatedDay) {
  if (d.status === 'PRESENT') t.present++;
  else if (d.status === 'HALF_DAY') t.halfDays++;
  else if (d.status === 'ABSENT') t.absent++;
  else if (d.status === 'PAID_LEAVE') t.paidLeave++;
  else if (d.status === 'UNPAID_LEAVE') t.unpaidLeave++;
  else if (d.status) t.offs++;
  if (d.late) t.late++;
  t.payable += d.paidDays;
  t.workedMinutes += d.worked;
  t.overtimeMinutes += d.overtime;
  t.earned += d.pay + d.overtimePay;
}

function addSlip(t: SalaryTotals, d: SlipDetail, paid: boolean) {
  const sum = (lines: SlipDetail['deductions'], code: string) => lines.reduce((s, l) => s + (l.code === code ? l.amount : 0), 0);
  const parts = {
    pf: sum(d.deductions, 'pf'),
    esi: sum(d.deductions, 'esi'),
    professionalTax: sum(d.deductions, 'pt'),
    incomeTax: sum(d.deductions, 'tds'),
    advance: sum(d.deductions, 'advance'),
  };
  t.slips++;
  t.gross += d.gross;
  t.overtime += sum(d.earnings, 'overtime');
  for (const k of Object.keys(parts) as (keyof typeof parts)[]) t[k] += parts[k];
  t.otherDeductions += d.totalDeductions - Object.values(parts).reduce((s, n) => s + n, 0);
  t.deductions += d.totalDeductions;
  t.net += d.net;
  if (paid) t.paid += d.net;
  t.employerPf += sum(d.employer, 'pf');
  t.employerEsi += sum(d.employer, 'esi');
  t.employerCost += d.employerCost;
}

const rounded = <T extends Record<string, number>>(o: T) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round2(v)])) as T;

/** The Monday-to-Sunday week, or the month, a day falls in, cut to the report's range. */
function bucket(date: string, q: ReportQuery) {
  let from = date;
  let to = date;
  if (q.group === 'week') {
    from = addDays(date, -((weekday(date) + 6) % 7));
    to = addDays(from, 6);
  } else if (q.group === 'month') {
    const days = monthDays(date.slice(0, 7));
    from = days[0];
    to = days[days.length - 1];
  }
  // Plain "2026-12-20" strings sort as dates.
  return { from: [from, q.from].sort()[1], to: [to, q.to].sort()[0] };
}

/** Attendance, hours and salary over any range, for everyone or one person. */
@Injectable()
export class PayrollReportService {
  constructor(private readonly prisma: PrismaService) {}

  async report(scope: CompanyScopeValue, q: ReportQuery) {
    if (q.from > q.to) throw new BadRequestException('The start date is after the end date');
    if (addDays(q.from, 1100) < q.to) throw new BadRequestException('Choose a range of up to three years');
    const months = monthsBetween(q.from, q.to);
    const rangeStart = new Date(monthDays(months[0])[0]);
    const rangeEnd = new Date(monthDays(months.at(-1)!).at(-1)!);
    const employees = await this.prisma.employee.findMany({
      where: {
        ...companyWhere(scope),
        ...(q.employeeId ? { id: q.employeeId } : {}),
        OR: [{ status: 'ACTIVE' }, { attendance: { some: { date: { gte: new Date(q.from), lte: new Date(q.to) } } } }],
      },
      include: {
        company: { select: { id: true, name: true } },
        // Whole months: a day's pay depends on the month it is in.
        attendance: { where: { date: { gte: rangeStart, lte: rangeEnd } }, orderBy: { date: 'asc' } },
        payslips: { where: { month: { in: months } }, include: { run: { select: { settings: true } } } },
      },
      orderBy: { name: 'asc' },
    });
    const live = await readPayrollSettings(this.prisma, [...new Set(employees.map((e) => e.companyId))]);
    // Salary figures come from finalised slips, so only months that lie fully inside the range have them.
    const wholeMonths = months.filter((m) => monthDays(m)[0] >= q.from && monthDays(m).at(-1)! <= q.to);

    const periods = new Map<string, { from: string; to: string; attendance: AttendanceTotals; salary: SalaryTotals }>();
    for (let d = q.from; d <= q.to; d = addDays(d, 1)) {
      const b = bucket(d, q);
      if (!periods.has(b.from)) periods.set(b.from, { ...b, attendance: emptyAttendance(), salary: emptySalary() });
    }
    const totals = { attendance: emptyAttendance(), salary: emptySalary() };
    const log: {
      date: string;
      employeeId: string;
      code: string;
      name: string;
      status: EvaluatedDay['status'];
      inTime: string | null;
      outTime: string | null;
      workedMinutes: number;
      overtimeMinutes: number;
      late: boolean;
      earned: number;
      note: string | null;
    }[] = [];

    const rows = employees.map((e) => {
      const attendance = emptyAttendance();
      const salary = emptySalary();
      const byDate = new Map(e.attendance.map((a) => [a.date.toISOString().slice(0, 10), a]));
      for (const m of months) {
        const slip = e.payslips.find((p) => p.month === m);
        const { terms, settings } = this.rules(e, slip, live.get(e.companyId)!.settings);
        const records = dayRecords(e.attendance.filter((a) => a.date.toISOString().startsWith(m)));
        for (const d of evaluateMonth(m, terms, records, settings).days) {
          if (d.date < q.from || d.date > q.to) continue;
          for (const t of [attendance, totals.attendance, periods.get(bucket(d.date, q).from)!.attendance]) addDay(t, d);
          const a = byDate.get(d.date);
          if (d.status)
            log.push({
              date: d.date,
              employeeId: e.id,
              code: e.code,
              name: e.name,
              status: d.status,
              inTime: a?.inTime ?? null,
              outTime: a?.outTime ?? null,
              workedMinutes: d.worked,
              overtimeMinutes: d.overtime,
              late: d.late,
              earned: round2(d.pay + d.overtimePay),
              note: a?.note ?? null,
            });
        }
        if (slip && wholeMonths.includes(m)) {
          const targets = [salary, totals.salary];
          if (q.group === 'month') targets.push(periods.get(`${m}-01`)!.salary);
          for (const t of targets) addSlip(t, slip.detail as unknown as SlipDetail, !!slip.paidOn);
        }
      }
      return {
        id: e.id,
        code: e.code,
        name: e.name,
        department: e.department,
        designation: e.designation,
        company: e.company,
        attendance: rounded(attendance),
        salary: rounded(salary),
      };
    });
    log.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
    return {
      from: q.from,
      to: q.to,
      group: q.group,
      /** Months whose finalised salaries are included. */
      salaryMonths: wholeMonths,
      employees: rows,
      periods: [...periods.values()].map((p) => ({ ...p, attendance: rounded(p.attendance), salary: rounded(p.salary) })),
      totals: { attendance: rounded(totals.attendance), salary: rounded(totals.salary) },
      log,
    };
  }

  /** A finalised month keeps the pay and rules it was finalised with, even after a raise. */
  private rules(
    e: Parameters<typeof payTerms>[0],
    slip: { employee: unknown; run: { settings: unknown } } | undefined,
    live: PayrollSettings,
  ): { terms: PayTerms; settings: PayrollSettings } {
    if (!slip) return { terms: payTerms(e), settings: live };
    const { terms } = slip.employee as EmployeeSnapshot;
    const saved = payrollSettingsSchema.safeParse(slip.run.settings);
    return { terms: { ...terms, profile: readPayProfile(terms.profile) }, settings: saved.success ? saved.data : live };
  }
}
