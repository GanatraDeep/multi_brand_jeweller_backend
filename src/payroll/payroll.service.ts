import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { type CompanyScopeValue, companyWhere } from '../common/decorators';
import { round2 } from '../common/money';
import { paymentMethodSchema } from '../common/payments';
import type { Attendance, Employee, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { esiPeriodStart, financialYear, istDay, monthDays } from './dates';
import { calculateSlip, type DayRecord, type PayTerms, type SlipDetail } from './pay';
import { readPayProfile } from './pay-profile';
import { type PayrollSettings, payrollSettingsSchema, readPayrollSettings, settingsKey } from './payroll-settings';

type Db = PrismaService | Prisma.TransactionClient;

export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-20');
const amount = z.number().positive().max(100_000_000).multipleOf(0.01);
const method = paymentMethodSchema.exclude(['CREDIT']);
const text = (max: number) => z.string().trim().max(max).nullable().optional();

export const settingsBodySchema = z.object({ companyIds: z.array(z.uuid()).min(1), settings: payrollSettingsSchema });

export const draftDataSchema = z.object({
  /** Leave this person out of the month. */
  skip: z.boolean().default(false),
  adjustments: z
    .array(z.object({ label: z.string().trim().min(1).max(60), kind: z.enum(['EARNING', 'DEDUCTION']), amount }))
    .max(30)
    .default([]),
  /** Null works it out from the instalments. */
  advanceRecovery: z.number().min(0).multipleOf(0.01).nullable().default(null),
  incomeTax: z.number().min(0).multipleOf(0.01).nullable().default(null),
  note: z.string().max(300).nullable().default(null),
});
export type DraftData = z.infer<typeof draftDataSchema>;
export const draftBodySchema = z.object({ employeeId: z.uuid(), month: monthSchema, data: draftDataSchema });

export const payBodySchema = z.object({
  slipIds: z.array(z.uuid()).min(1).max(1000),
  /** Null marks them unpaid again. */
  payment: z.object({ paidOn: day, method, reference: text(100) }).nullable(),
});

export const advanceSchema = z.object({
  employeeId: z.uuid(),
  kind: z.enum(['ADVANCE', 'LOAN', 'DUE']).default('ADVANCE'),
  date: day,
  amount,
  instalment: amount.nullable().default(null),
  startMonth: monthSchema,
  method: method.nullable().optional(),
  reference: text(100),
  note: text(300),
});
export const updateAdvanceSchema = z.object({
  instalment: amount.nullable().optional(),
  startMonth: monthSchema.optional(),
  note: text(300),
});
export const repaySchema = z.object({ amount, date: day, note: text(300) });

const employeeInclude = { company: { select: { id: true, name: true } } } satisfies Prisma.EmployeeInclude;
type EmployeeRow = Employee & { company: { id: string; name: string } };

const isoDay = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;

export const payTerms = (e: Pick<Employee, 'monthlySalary' | 'allowances' | 'deductions' | 'joinedOn' | 'payProfile'>): PayTerms => ({
  monthlySalary: Number(e.monthlySalary),
  allowances: Number(e.allowances),
  deductions: Number(e.deductions),
  joinedOn: isoDay(e.joinedOn),
  profile: readPayProfile(e.payProfile),
});

export const dayRecords = (rows: Pick<Attendance, 'date' | 'status' | 'inTime' | 'outTime' | 'workedMinutes' | 'overtimeMinutes'>[]) =>
  Object.fromEntries(rows.map((a) => [isoDay(a.date)!, a satisfies DayRecord as DayRecord]));

/** The frozen copy of a person kept with their slip. */
const employeeSnapshot = (e: EmployeeRow) => ({
  code: e.code,
  name: e.name,
  department: e.department,
  designation: e.designation,
  phone: e.phone,
  email: e.email,
  bankDetails: e.bankDetails,
  terms: payTerms(e),
});
export type EmployeeSnapshot = ReturnType<typeof employeeSnapshot>;

const slipView = (p: Prisma.PayslipGetPayload<object>) => ({
  id: p.id,
  number: p.number,
  month: p.month,
  employeeId: p.employeeId,
  employee: p.employee as unknown as EmployeeSnapshot,
  company: p.company as { id: string; name: string; address: string | null },
  detail: p.detail as unknown as SlipDetail,
  paidOn: isoDay(p.paidOn),
  paymentMethod: p.paymentMethod,
  paymentReference: p.paymentReference,
});

@Injectable()
export class PayrollService {
  constructor(private readonly prisma: PrismaService) {}

  // ───────────────────────── Rules ─────────────────────────

  async settings(scope: CompanyScopeValue) {
    const companies = await this.companies(scope);
    const all = await readPayrollSettings(
      this.prisma,
      companies.map((c) => c.id),
    );
    return companies.map((c) => ({ company: { id: c.id, name: c.name }, ...all.get(c.id)! }));
  }

  async saveSettings(body: z.infer<typeof settingsBodySchema>) {
    const ids = [...new Set(body.companyIds)];
    if ((await this.prisma.company.count({ where: { id: { in: ids } } })) !== ids.length) throw new NotFoundException('Company not found');
    await this.prisma.$transaction(
      ids.map((id) =>
        this.prisma.appSetting.upsert({
          where: { key: settingsKey(id) },
          create: { key: settingsKey(id), value: body.settings },
          update: { value: body.settings },
        }),
      ),
    );
    return this.settings({ companyIds: ids });
  }

  private companies(scope: CompanyScopeValue) {
    return this.prisma.company.findMany({
      where: { isActive: true, ...(scope.companyIds ? { id: { in: scope.companyIds } } : {}) },
      orderBy: { createdAt: 'asc' },
    });
  }

  // ───────────────────────── A month ─────────────────────────

  /** Each company's payroll for a month: finalised slips, or a live draft from today's attendance. */
  async month(scope: CompanyScopeValue, month: string) {
    const companies = await this.companies(scope);
    const ids = companies.map((c) => c.id);
    const [runs, settings] = await Promise.all([
      this.prisma.payrollRun.findMany({
        where: { companyId: { in: ids }, month },
        include: { payslips: { orderBy: { number: 'asc' } } },
      }),
      readPayrollSettings(this.prisma, ids),
    ]);
    const result = [];
    for (const c of companies) {
      const run = runs.find((r) => r.companyId === c.id);
      const { configured, settings: rules } = settings.get(c.id)!;
      const slips = run
        ? run.payslips.map((p) => ({ ...slipView(p), draft: null }))
        : (await this.draft(this.prisma, c.id, month, rules)).map(({ employee, detail, draft }) => ({
            id: null,
            number: null,
            month,
            employeeId: employee.id,
            employee: employeeSnapshot(employee),
            company: { id: c.id, name: c.name, address: c.address },
            detail,
            paidOn: null,
            paymentMethod: null,
            paymentReference: null,
            draft,
          }));
      result.push({
        company: { id: c.id, name: c.name },
        configured,
        finalizedAt: run?.finalizedAt ?? null,
        finalizedBy: run?.finalizedBy ?? null,
        slips,
      });
    }
    return { month, companies: result };
  }

  /** Works out every slip of a month that is not finalised. */
  private async draft(db: Db, companyId: string, month: string, settings: PayrollSettings) {
    const days = monthDays(month);
    const [first, last] = [new Date(days[0]), new Date(days[days.length - 1])];
    const employees = await db.employee.findMany({
      where: {
        companyId,
        AND: [
          { OR: [{ joinedOn: null }, { joinedOn: { lte: last } }] },
          // People who left still get a slip for the days they worked.
          { OR: [{ status: 'ACTIVE' }, { attendance: { some: { date: { gte: first, lte: last } } } }] },
        ],
        // Already on a slip for this month from another company they were moved from.
        payslips: { none: { month } },
      },
      include: {
        ...employeeInclude,
        attendance: { where: { date: { gte: first, lte: last } } },
        drafts: { where: { month } },
        advances: {
          where: { startMonth: { lte: month }, date: { lte: last } },
          include: { recoveries: true },
          orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
        },
        payslips: { where: { month: { gte: `${financialYear(month)}-04`, lt: month } }, select: { month: true, detail: true } },
      },
      orderBy: { name: 'asc' },
    });
    const esiFrom = esiPeriodStart(month);
    return employees
      .map(({ attendance, drafts, advances, payslips, ...employee }) => {
        const draft = draftDataSchema.parse(drafts[0]?.data ?? {});
        const terms = payTerms(employee);
        if (terms.profile.leftOn && terms.profile.leftOn < days[0]) return null;
        const earlier = payslips.map((p) => ({ month: p.month, detail: p.detail as unknown as SlipDetail }));
        const lineTotal = (d: SlipDetail, code: string) => d.deductions.reduce((t, l) => t + (l.code === code ? l.amount : 0), 0);
        const detail = calculateSlip({
          month,
          terms,
          records: dayRecords(attendance),
          settings,
          adjustments: draft.adjustments,
          advanceRecovery: draft.advanceRecovery,
          incomeTax: draft.incomeTax,
          advances: advances
            .map((a) => ({
              id: a.id,
              balance: round2(Number(a.amount) - a.recoveries.reduce((t, r) => t + Number(r.amount), 0)),
              instalment: a.instalment ? Number(a.instalment) : null,
            }))
            .filter((a) => a.balance > 0),
          yearToDate: {
            income: round2(earlier.reduce((t, p) => t + p.detail.gross, 0)),
            tax: earlier.reduce((t, p) => t + lineTotal(p.detail, 'tds'), 0),
            months: earlier.map((p) => p.month),
          },
          esiCovered: earlier.some((p) => p.month >= esiFrom && p.detail.employer.some((l) => l.code === 'esi')),
        });
        return { employee: employee as EmployeeRow, detail, draft };
      })
      .filter((s) => s !== null);
  }

  async saveDraft(companyId: string, body: z.infer<typeof draftBodySchema>) {
    await this.employee(companyId, body.employeeId);
    await this.assertOpen(companyId, body.month);
    await this.prisma.payslipDraft.upsert({
      where: { employeeId_month: { employeeId: body.employeeId, month: body.month } },
      create: { employeeId: body.employeeId, month: body.month, data: body.data },
      update: { data: body.data },
    });
    return { saved: true };
  }

  async finalize(companyId: string, month: string, by: string) {
    if (month > istDay().slice(0, 7)) throw new BadRequestException('This month has not started yet');
    await this.prisma.$transaction(
      async (tx) => {
        // One finalise at a time per company; advances are locked so nothing is recovered twice.
        await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${companyId}::uuid FOR UPDATE`;
        await tx.$queryRaw`SELECT a."id" FROM "SalaryAdvance" a JOIN "Employee" e ON e."id" = a."employeeId"
          WHERE e."companyId" = ${companyId}::uuid FOR UPDATE OF a`;
        const company = await tx.company.findUniqueOrThrow({ where: { id: companyId } });
        if (await tx.payrollRun.findUnique({ where: { companyId_month: { companyId, month } } }))
          throw new ConflictException('This month is already finalised');
        const { settings } = (await readPayrollSettings(tx, [companyId])).get(companyId)!;
        const slips = (await this.draft(tx, companyId, month, settings)).filter((s) => !s.draft.skip && s.detail.gross > 0);
        if (!slips.length) throw new BadRequestException('Nobody has pay for this month yet. Mark attendance and set salaries first.');
        const negative = slips.filter((s) => s.detail.net < 0).map((s) => s.employee.name);
        if (negative.length)
          throw new BadRequestException(`Deductions are more than the pay for ${negative.join(', ')}. Change those first.`);
        const run = await tx.payrollRun.create({ data: { companyId, month, settings, finalizedBy: by } });
        const lastDay = new Date(monthDays(month).at(-1)!);
        for (const { employee, detail } of slips) {
          const slip = await tx.payslip.create({
            data: {
              runId: run.id,
              employeeId: employee.id,
              month,
              number: `${employee.code}/${month}`,
              employee: employeeSnapshot(employee) as unknown as Prisma.InputJsonObject,
              company: {
                id: company.id,
                name: company.legalName || company.name,
                address: company.address,
                phone: company.phone,
                email: company.email,
                showEmployerShare: settings.slip.showEmployerShare,
                footer: settings.slip.footer,
              },
              detail: detail as unknown as Prisma.InputJsonObject,
              gross: detail.gross,
              deductions: detail.totalDeductions,
              net: detail.net,
              employerCost: detail.employerCost,
            },
          });
          if (detail.recoveries.length)
            await tx.advanceRecovery.createMany({
              data: detail.recoveries.map((r) => ({
                advanceId: r.advanceId,
                payslipId: slip.id,
                amount: r.amount,
                date: lastDay,
                note: `Salary ${month}`,
                createdBy: by,
              })),
            });
        }
      },
      { timeout: 60_000 },
    );
    return this.month({ companyIds: [companyId] }, month);
  }

  /** Turns a finalised month back into a draft. Its advance recoveries are undone with it. */
  async reopen(companyId: string, month: string) {
    const run = await this.prisma.payrollRun.findUnique({
      where: { companyId_month: { companyId, month } },
      include: { payslips: { select: { paidOn: true } } },
    });
    if (!run) throw new NotFoundException('This month is not finalised');
    if (run.payslips.some((p) => p.paidOn))
      throw new ConflictException('Some of these salaries are marked paid. Mark them unpaid before reopening the month.');
    const later = await this.prisma.payrollRun.findFirst({ where: { companyId, month: { gt: month } }, orderBy: { month: 'desc' } });
    if (later) throw new ConflictException(`Reopen ${later.month} first: its tax and advances build on this month.`);
    await this.prisma.payrollRun.delete({ where: { id: run.id } });
    return this.month({ companyIds: [companyId] }, month);
  }

  async pay(companyId: string, body: z.infer<typeof payBodySchema>) {
    const ids = [...new Set(body.slipIds)];
    const found = await this.prisma.payslip.count({ where: { id: { in: ids }, run: { companyId } } });
    if (found !== ids.length) throw new NotFoundException('Some salary slips were not found');
    await this.prisma.payslip.updateMany({
      where: { id: { in: ids } },
      data: body.payment
        ? {
            paidOn: new Date(body.payment.paidOn),
            paymentMethod: body.payment.method,
            paymentReference: body.payment.reference ?? null,
          }
        : { paidOn: null, paymentMethod: null, paymentReference: null },
    });
    return { updated: ids.length };
  }

  /** Attendance, drafts and pay of a finalised month are locked until it is reopened. */
  async assertOpen(companyId: string, month: string) {
    if (await this.prisma.payrollRun.findUnique({ where: { companyId_month: { companyId, month } }, select: { id: true } }))
      throw new ConflictException(`Payroll for ${month} is finalised. Reopen it to make changes.`);
  }

  private async employee(companyId: string, id: string) {
    const e = await this.prisma.employee.findFirst({ where: { id, companyId } });
    if (!e) throw new NotFoundException('Employee not found');
    return e;
  }

  // ───────────────────────── Slips ─────────────────────────

  async slip(scope: CompanyScopeValue, id: string) {
    const p = await this.prisma.payslip.findFirst({
      where: { id, ...(scope.companyIds ? { run: { companyId: { in: scope.companyIds } } } : {}) },
    });
    if (!p) throw new NotFoundException('Salary slip not found');
    return slipView(p);
  }

  async mySlips(userId: string) {
    const slips = await this.prisma.payslip.findMany({ where: { employeeRef: { userId } }, orderBy: { month: 'desc' } });
    return slips.map(slipView);
  }

  // ───────────────────────── Advances and dues ─────────────────────────

  async advances(scope: CompanyScopeValue) {
    const rows = await this.prisma.salaryAdvance.findMany({
      where: { employee: companyWhere(scope) },
      include: {
        employee: { select: { id: true, name: true, code: true, company: { select: { id: true, name: true } } } },
        recoveries: { orderBy: { date: 'asc' } },
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });
    return rows.map(({ recoveries, ...a }) => {
      const recovered = round2(recoveries.reduce((t, r) => t + Number(r.amount), 0));
      return {
        ...a,
        date: isoDay(a.date),
        amount: Number(a.amount),
        instalment: a.instalment ? Number(a.instalment) : null,
        recovered,
        balance: round2(Number(a.amount) - recovered),
        recoveries: recoveries.map((r) => ({
          id: r.id,
          date: isoDay(r.date),
          amount: Number(r.amount),
          note: r.note,
          throughSalary: !!r.payslipId,
        })),
      };
    });
  }

  async createAdvance(companyId: string, body: z.infer<typeof advanceSchema>, by: string) {
    await this.employee(companyId, body.employeeId);
    const { date, ...rest } = body;
    const a = await this.prisma.salaryAdvance.create({ data: { ...rest, date: new Date(date), createdBy: by } });
    return { id: a.id };
  }

  async updateAdvance(companyId: string, id: string, body: z.infer<typeof updateAdvanceSchema>) {
    await this.advance(companyId, id);
    await this.prisma.salaryAdvance.update({ where: { id }, data: body });
    return { id };
  }

  /** Money paid back directly instead of through salary. */
  async repay(companyId: string, id: string, body: z.infer<typeof repaySchema>, by: string) {
    await this.advance(companyId, id);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "SalaryAdvance" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const a = await tx.salaryAdvance.findUniqueOrThrow({ where: { id }, include: { recoveries: true } });
      const balance = round2(Number(a.amount) - a.recoveries.reduce((t, r) => t + Number(r.amount), 0));
      if (body.amount > balance) throw new BadRequestException(`Only ₹${balance} is still due`);
      await tx.advanceRecovery.create({
        data: { advanceId: id, amount: body.amount, date: new Date(body.date), note: body.note, createdBy: by },
      });
    });
    return { id };
  }

  async removeAdvance(companyId: string, id: string) {
    const a = await this.advance(companyId, id);
    if (a._count.recoveries) throw new ConflictException('Part of this is already recovered, so it cannot be deleted');
    await this.prisma.salaryAdvance.delete({ where: { id } });
    return { id };
  }

  private async advance(companyId: string, id: string) {
    const a = await this.prisma.salaryAdvance.findFirst({
      where: { id, employee: { companyId } },
      include: { _count: { select: { recoveries: true } } },
    });
    if (!a) throw new NotFoundException('Advance not found');
    return a;
  }
}
