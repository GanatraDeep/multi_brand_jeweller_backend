import { patchSchema } from '../common/zod.pipe';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { type CompanyScopeValue, companyWhere } from '../common/decorators';
import { round2 } from '../common/money';
import type { AttendanceStatus, Prisma } from '../generated/prisma/client';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';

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
      }),
    )
    .min(1)
    .max(2000),
});

/** Days that count for pay: half days count half; holidays, week-offs and paid leave count in full. */
const PAY_WEIGHT: Record<AttendanceStatus, number> = {
  PRESENT: 1,
  HALF_DAY: 0.5,
  PAID_LEAVE: 1,
  HOLIDAY: 1,
  WEEK_OFF: 1,
  ABSENT: 0,
  UNPAID_LEAVE: 0,
};

const thisMonth = () => {
  const ist = new Date(Date.now() + 330 * 60_000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
};

function monthDays(m: string) {
  const [y, mo] = m.split('-').map(Number);
  const count = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return Array.from({ length: count }, (_, i) => `${m}-${String(i + 1).padStart(2, '0')}`);
}

const employeeInclude = {
  company: { select: { id: true, name: true } },
  user: { select: { id: true, name: true, email: true } },
  manager: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeInclude;

@Injectable()
export class HrService {
  constructor(private readonly prisma: PrismaService) {}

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
    const m = q.month ?? thisMonth();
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
        company: { select: { id: true, name: true } },
        attendance: {
          where: { date: { gte: new Date(days[0]), lte: new Date(days[days.length - 1]) } },
          select: { date: true, status: true, inTime: true, outTime: true, note: true },
        },
      },
      orderBy: { name: 'asc' },
    });
    return {
      month: m,
      days,
      employees: employees.map(({ attendance, monthlySalary, allowances, deductions, ...e }) => {
        const records = Object.fromEntries(
          attendance.map((a) => [
            a.date.toISOString().slice(0, 10),
            { status: a.status, inTime: a.inTime, outTime: a.outTime, note: a.note },
          ]),
        );
        const counts = Object.fromEntries(ATTENDANCE_STATUSES.map((s) => [s, 0])) as Record<AttendanceStatus, number>;
        for (const a of attendance) counts[a.status]++;
        const payableDays = attendance.reduce((s, a) => s + PAY_WEIGHT[a.status], 0);
        const salary = Number(monthlySalary);
        const earned = round2((salary / days.length) * payableDays);
        return {
          ...e,
          records,
          summary: {
            ...counts,
            marked: attendance.length,
            unmarked: days.length - attendance.length,
            payableDays,
            monthlySalary: salary,
            earned,
            allowances: Number(allowances),
            deductions: Number(deductions),
            estimatedPay: round2(earned + Number(allowances) - Number(deductions)),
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
    await this.prisma.$transaction(
      body.entries.map((e) => {
        const where = { employeeId_date: { employeeId: e.employeeId, date: new Date(e.date) } };
        if (e.status === null) return this.prisma.attendance.deleteMany({ where: { employeeId: e.employeeId, date: new Date(e.date) } });
        const data = { status: e.status, inTime: e.inTime ?? null, outTime: e.outTime ?? null, note: e.note ?? null, markedById: userId };
        return this.prisma.attendance.upsert({
          where,
          create: { employeeId: e.employeeId, date: new Date(e.date), ...data },
          update: data,
        });
      }),
    );
    return { saved: body.entries.length };
  }

  /** The employee record linked to this login, if any. */
  me(userId: string) {
    return this.prisma.employee.findUnique({ where: { userId }, select: { id: true } });
  }
}
