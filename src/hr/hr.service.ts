import { patchSchema } from '../common/zod.pipe';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { type AuthUser, type CompanyScopeValue, companyWhere } from '../common/decorators';
import type { Prisma } from '../generated/prisma/client';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { istClock, istDay, monthDays } from '../payroll/dates';
import { calculateSlip, spanMinutes, workedMinutes } from '../payroll/pay';
import { payProfileSchema } from '../payroll/pay-profile';
import { readPayrollSettings } from '../payroll/payroll-settings';
import { dayRecords, PayrollService, payTerms } from '../payroll/payroll.service';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-20');
const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 09:30')
  .nullable()
  .optional();
const money = z.number().min(0).multipleOf(0.01);

export const ATTENDANCE_STATUSES = ['PRESENT', 'ABSENT', 'HALF_DAY', 'PAID_LEAVE', 'UNPAID_LEAVE', 'HOLIDAY', 'WEEK_OFF'] as const;

export const employeeSchema = z.object({
  companyId: z.uuid(),
  /** Left empty, the next EMP number is used. */
  code: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,20}$/)
    .optional(),
  name: z.string().min(1).max(120),
  userId: z.uuid().nullable().optional(),
  department: z.string().max(60).nullable().optional(),
  designation: z.string().max(60).nullable().optional(),
  managerId: z.uuid().nullable().optional(),
  phone: z.string().max(30).nullable().optional(),
  email: z.email().nullable().optional(),
  joinedOn: day.nullable().optional(),
  monthlySalary: money.default(0),
  allowances: money.default(0),
  deductions: money.default(0),
  bankDetails: z.string().max(300).nullable().optional(),
  payProfile: payProfileSchema.optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).default('ACTIVE'),
});
export type EmployeeInput = z.infer<typeof employeeSchema>;
export const updateEmployeeSchema = patchSchema(employeeSchema).extend({ companyId: z.uuid() });

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12');
export const registerQuerySchema = z.object({ month: month.optional(), status: z.enum(['ACTIVE', 'INACTIVE', 'ALL']).default('ACTIVE') });

export const markSchema = z.object({
  companyId: z.uuid(),
  entries: z
    .array(
      z.object({
        employeeId: z.uuid(),
        date: day,
        /** null clears the day. */
        status: z.enum(ATTENDANCE_STATUSES).nullable(),
        inTime: time,
        outTime: time,
        note: z.string().max(200).nullable().optional(),
        /** Overtime approved by hand; null goes back to working it out, missing leaves it as it is. */
        overtimeMinutes: z.number().int().min(0).max(1440).nullable().optional(),
      }),
    )
    .min(1)
    .max(2000),
});

const employeeInclude = {
  company: { select: { id: true, name: true } },
  user: { select: { id: true, name: true, email: true } },
  manager: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeInclude;

@Injectable()
export class HrService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payroll: PayrollService,
  ) {}

  listEmployees(scope: CompanyScopeValue) {
    return this.prisma.employee.findMany({
      where: companyWhere(scope),
      include: employeeInclude,
      orderBy: [{ status: 'asc' }, { name: 'asc' }],
    });
  }

  async createEmployee(input: EmployeeInput) {
    return this.prisma.$transaction(async (tx) => {
      const code = input.code?.toUpperCase() ?? `EMP${String(await nextCounter(tx, 'employee')).padStart(3, '0')}`;
      if (await tx.employee.findUnique({ where: { code } })) throw new ConflictException(`Employee code ${code} is taken`);
      await this.checkLogin(input.userId);
      return tx.employee.create({ data: { ...this.data(input), code }, include: employeeInclude });
    });
  }

  async updateEmployee(id: string, input: z.infer<typeof updateEmployeeSchema>) {
    const found = await this.prisma.employee.findFirst({ where: { id, companyId: input.companyId } });
    if (!found) throw new NotFoundException();
    if (input.managerId === id) throw new BadRequestException('Someone cannot report to themselves');
    await this.checkLogin(input.userId, id);
    const code = input.code?.toUpperCase();
    if (code && code !== found.code && (await this.prisma.employee.findUnique({ where: { code } })))
      throw new ConflictException(`Employee code ${code} is taken`);
    return this.prisma.employee.update({ where: { id }, data: { ...this.data(input), code }, include: employeeInclude });
  }

  /** A login can belong to one employee record only. */
  private async checkLogin(userId: string | null | undefined, employeeId?: string) {
    if (!userId) return;
    if (!(await this.prisma.user.findUnique({ where: { id: userId } }))) throw new BadRequestException('That login does not exist');
    const other = await this.prisma.employee.findUnique({ where: { userId }, select: { id: true, name: true } });
    if (other && other.id !== employeeId) throw new ConflictException(`That login is already linked to ${other.name}`);
  }

  private data(input: Partial<EmployeeInput>) {
    const { code: _code, joinedOn, ...rest } = input;
    return {
      ...rest,
      ...(joinedOn !== undefined ? { joinedOn: joinedOn ? new Date(joinedOn) : null } : {}),
    } as Prisma.EmployeeUncheckedCreateInput;
  }

  /** A month's register: every employee's day-by-day status and a summary with estimated pay. */
  async register(scope: CompanyScopeValue, q: z.infer<typeof registerQuerySchema>, onlyEmployeeId?: string) {
    const m = q.month ?? istDay().slice(0, 7);
    const days = monthDays(m);
    const employees = await this.prisma.employee.findMany({
      where: {
        ...(onlyEmployeeId ? { id: onlyEmployeeId } : companyWhere(scope)),
        ...(q.status === 'ALL' || onlyEmployeeId ? {} : { status: q.status }),
      },
      select: {
        id: true,
        code: true,
        name: true,
        department: true,
        designation: true,
        status: true,
        monthlySalary: true,
        allowances: true,
        deductions: true,
        joinedOn: true,
        payProfile: true,
        companyId: true,
        company: { select: { id: true, name: true } },
        attendance: {
          where: { date: { gte: new Date(days[0]), lte: new Date(days[days.length - 1]) } },
          select: { date: true, status: true, inTime: true, outTime: true, note: true, workedMinutes: true, overtimeMinutes: true },
        },
      },
      orderBy: { name: 'asc' },
    });
    const settings = await readPayrollSettings(this.prisma, [...new Set(employees.map((e) => e.companyId))]);
    return {
      month: m,
      days,
      employees: employees.map(({ attendance, monthlySalary, allowances, deductions, joinedOn, payProfile, companyId, ...e }) => {
        const rules = settings.get(companyId)!.settings;
        // The same calculation as payroll, before advances and earlier tax are known.
        const slip = calculateSlip({
          month: m,
          terms: payTerms({ monthlySalary, allowances, deductions, joinedOn, payProfile }),
          records: dayRecords(attendance),
          settings: rules,
        });
        const records = Object.fromEntries(
          attendance.map((a) => [
            a.date.toISOString().slice(0, 10),
            {
              status: a.status,
              inTime: a.inTime,
              outTime: a.outTime,
              note: a.note,
              workedMinutes: workedMinutes(a, rules.breakMinutes),
              overtimeMinutes: a.overtimeMinutes,
            },
          ]),
        );
        const { inMonth: _i, unmarked: _u, payable, late, ...counts } = slip.days;
        return {
          ...e,
          records,
          summary: {
            ...counts,
            marked: attendance.length,
            unmarked: days.length - attendance.length,
            payableDays: payable,
            late,
            workedMinutes: slip.workedMinutes,
            overtimeMinutes: slip.overtimeMinutes,
            monthlySalary: Number(monthlySalary),
            earned: slip.earnings.reduce((t, l) => t + (l.code === 'salary' ? l.amount : 0), 0),
            allowances: Number(allowances),
            deductions: Number(deductions),
            estimatedPay: slip.net,
          },
        };
      }),
    };
  }

  /** Saves a batch of days; every employee must belong to the company the request names. */
  async mark(userId: string, body: z.infer<typeof markSchema>) {
    const ids = [...new Set(body.entries.map((e) => e.employeeId))];
    const found = await this.prisma.employee.count({ where: { id: { in: ids }, companyId: body.companyId } });
    if (found !== ids.length) throw new BadRequestException('Some employees are not in this company');
    for (const m of new Set(body.entries.map((e) => e.date.slice(0, 7)))) await this.payroll.assertOpen(body.companyId, m);
    const key = (employeeId: string, date: string) => `${employeeId}:${date}`;
    const dates = body.entries.map((e) => e.date).sort();
    const existing = await this.prisma.attendance.findMany({
      where: { employeeId: { in: ids }, date: { gte: new Date(dates[0]), lte: new Date(dates[dates.length - 1]) } },
    });
    const before = new Map(existing.map((a) => [key(a.employeeId, a.date.toISOString().slice(0, 10)), a]));
    await this.prisma.$transaction(
      body.entries.flatMap((e): Prisma.PrismaPromise<unknown>[] => {
        const day = { employeeId: e.employeeId, date: new Date(e.date) };
        if (e.status === null)
          return [this.prisma.attendance.deleteMany({ where: day }), this.prisma.attendancePunch.deleteMany({ where: day })];
        const old = before.get(key(e.employeeId, e.date));
        const inTime = e.inTime ?? null;
        const outTime = e.outTime ?? null;
        const sameTimes = old?.inTime === inTime && old?.outTime === outTime;
        const data = {
          status: e.status,
          inTime,
          outTime,
          note: e.note ?? null,
          markedById: userId,
          // Hours added up from several punches no longer hold once the times are changed by hand.
          workedMinutes: sameTimes ? (old?.workedMinutes ?? null) : null,
          ...(e.overtimeMinutes !== undefined ? { overtimeMinutes: e.overtimeMinutes } : {}),
        };
        return [this.prisma.attendance.upsert({ where: { employeeId_date: day }, create: { ...day, ...data }, update: data })];
      }),
    );
    return { saved: body.entries.length };
  }

  // ───────────────────────── Punching in and out ─────────────────────────

  /** Whether this person is punched in right now, and today's punches. */
  async punchState(employeeId: string) {
    const last = await this.openPunch(this.prisma, employeeId);
    const date = last?.date.toISOString().slice(0, 10) ?? istDay();
    const [day, punches] = await Promise.all([
      this.prisma.attendance.findUnique({ where: { employeeId_date: { employeeId, date: new Date(date) } } }),
      this.prisma.attendancePunch.findMany({ where: { employeeId, date: new Date(date) }, orderBy: { at: 'asc' } }),
    ]);
    return {
      date,
      punchedIn: !!last,
      inTime: day?.inTime ?? null,
      outTime: day?.outTime ?? null,
      punches: punches.map((p) => ({ kind: p.kind, at: p.at })),
    };
  }

  /** The IN still waiting for its OUT. After 16 hours it counts as forgotten and the next punch starts a new day. */
  private async openPunch(db: Prisma.TransactionClient | PrismaService, employeeId: string) {
    const last = await db.attendancePunch.findFirst({ where: { employeeId }, orderBy: { at: 'desc' } });
    return last?.kind === 'IN' && Date.now() - last.at.getTime() < 16 * 3_600_000 ? last : null;
  }

  /** Punches in, or out when already in. The server's clock decides the time. */
  async punch(employeeId: string, by: AuthUser, self: boolean) {
    const employee = await this.prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
    if (employee.status !== 'ACTIVE') throw new BadRequestException('This employee is not active');
    const { settings } = (await readPayrollSettings(this.prisma, [employee.companyId])).get(employee.companyId)!;
    if (self && !settings.selfPunch)
      throw new BadRequestException('Punching from your own login is turned off. Ask the office to mark you.');
    await this.prisma.$transaction(async (tx) => {
      // Two quick taps wait for each other instead of making two punches.
      await tx.$queryRaw`SELECT "id" FROM "Employee" WHERE "id" = ${employeeId}::uuid FOR UPDATE`;
      const last = await tx.attendancePunch.findFirst({ where: { employeeId }, orderBy: { at: 'desc' } });
      if (last && Date.now() - last.at.getTime() < 30_000) throw new ConflictException('Already punched just now');
      const open = await this.openPunch(tx, employeeId);
      const now = new Date();
      const date = open?.date ?? new Date(istDay(now));
      const where = { employeeId_date: { employeeId, date } };
      const day = await tx.attendance.findUnique({ where });
      await tx.attendancePunch.create({ data: { employeeId, date, at: now, kind: open ? 'OUT' : 'IN', by: by.name } });
      const clock = istClock(now);
      // Working on a week off or holiday keeps the day as an off, so the hours count as overtime.
      const keepsOff = day?.status === 'WEEK_OFF' || day?.status === 'HOLIDAY';
      if (!open) {
        const data = {
          status: keepsOff || day?.status === 'HALF_DAY' ? day.status : ('PRESENT' as const),
          inTime: day?.inTime ?? clock,
        };
        await tx.attendance.upsert({ where, create: { employeeId, date, ...data, source: 'punch' }, update: data });
        return;
      }
      const punches = await tx.attendancePunch.findMany({ where: { employeeId, date }, orderBy: { at: 'asc' } });
      const pairs = punches.flatMap((p, i) =>
        p.kind === 'IN' && punches[i + 1]?.kind === 'OUT' ? [punches[i + 1].at.getTime() - p.at.getTime()] : [],
      );
      const inTime = day?.inTime ?? istClock(open.at);
      const times = {
        inTime,
        outTime: clock,
        // One pair takes off the usual break; several pairs already show the real breaks.
        workedMinutes: pairs.length > 1 ? Math.round(pairs.reduce((t, n) => t + n, 0) / 60_000) : null,
      };
      const worked = workedMinutes(times, settings.breakMinutes) ?? spanMinutes(inTime, clock);
      const status = keepsOff ? day.status : worked < settings.halfDayBelowHours * 60 ? ('HALF_DAY' as const) : ('PRESENT' as const);
      await tx.attendance.upsert({
        where,
        create: { employeeId, date, status, ...times, source: 'punch' },
        update: { status, ...times },
      });
    });
    return this.punchState(employeeId);
  }

  async punchFor(companyId: string, employeeId: string, by: AuthUser) {
    if (!(await this.prisma.employee.findFirst({ where: { id: employeeId, companyId } })))
      throw new NotFoundException('Employee not found');
    return this.punch(employeeId, by, false);
  }

  /** The employee record linked to this login, if any. */
  me(userId: string) {
    return this.prisma.employee.findUnique({ where: { userId }, select: { id: true } });
  }
}
