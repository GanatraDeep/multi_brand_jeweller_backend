import { z } from 'zod';
import type { PrismaService } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma/client';

const percent = z.number().min(0).max(100);
const rupees = z.number().min(0).max(100_000_000);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 10:00');

/** A professional tax band: `amount` is due on monthly pay of `from` or more, up to the next band. */
const ptSlab = z.object({ from: rupees, amount: rupees, specialAmount: rupees.nullable().default(null) });
export type PtSlab = z.infer<typeof ptSlab>;

/**
 * A company's payroll rules. Every rate is editable by the owner.
 *
 * Defaults checked in December 2026:
 * - PF 12% + 12% (8.33% of it to pension), EDLI 0.5%, admin 0.5%; wage ceiling ₹25,000 from 17 September 2026,
 *   notification S.O. 5109(E). It was ₹15,000 before.
 * - ESI 0.75% + 3.25% up to ₹21,000 a month; no employee share at an average of ₹176 a day or less.
 * - "Wages" for PF and ESI are at least 50% of total pay (Code on Social Security).
 * - Overtime at twice the normal rate; hourly rate = monthly ÷ 26 ÷ hours (Wages (Central) Rules 2026).
 * - Income tax: new-regime slabs for 2026-27, ₹75,000 standard deduction, no tax up to ₹12 lakh, 4% cess.
 *
 * PF, ESI and professional tax start switched off: they apply only to registered employers.
 */
export const payrollSettingsSchema = z
  .object({
    /** Monthly salary ÷ all days in the month, or ÷ working days only (week offs and holidays left out). */
    dayBasis: z.enum(['CALENDAR', 'WORKING_DAYS']).default('CALENDAR'),
    hoursPerDay: z.number().min(1).max(24).default(8),
    shiftStart: clock.default('10:00'),
    /** Unpaid break taken off days longer than five hours when there is a single in and out. */
    breakMinutes: z.number().int().min(0).max(240).default(60),
    /** A punched day shorter than this becomes a half day. */
    halfDayBelowHours: z.number().min(0).max(24).default(4),
    selfPunch: z.boolean().default(true),
    /** Whether daily and hourly staff are paid for these days without working. */
    paidHolidays: z.boolean().default(true),
    paidWeekOffs: z.boolean().default(false),
    overtime: z
      .object({
        enabled: z.boolean().default(true),
        multiplier: z.number().min(0).max(10).default(2),
        /** Extra time shorter than this is ignored. */
        minimumMinutes: z.number().int().min(0).max(240).default(30),
        /** Overtime is counted in blocks of this many minutes, rounded down. */
        blockMinutes: z.number().int().min(1).max(120).default(15),
        /** Divides a monthly salary into a daily rate for overtime. */
        daysPerMonth: z.number().min(1).max(31).default(26),
      })
      .prefault({}),
    late: z
      .object({
        enabled: z.boolean().default(false),
        graceMinutes: z.number().int().min(0).max(240).default(10),
        /** This many late arrivals cost half a day's pay. */
        latesPerHalfDay: z.number().int().min(1).max(31).default(3),
      })
      .prefault({}),
    /** How the monthly salary is split on the slip. `wages` parts count for PF and ESI. */
    salarySplit: z
      .array(z.object({ name: z.string().trim().min(1).max(40), percent, wages: z.boolean().default(true) }))
      .min(1)
      .max(10)
      .default([{ name: 'Basic salary', percent: 100, wages: true }]),
    /** PF and ESI wages are never less than this share of total pay. */
    wageFloorPercent: percent.default(50),
    pf: z
      .object({
        enabled: z.boolean().default(false),
        employeeRate: percent.default(12),
        employerRate: percent.default(12),
        /** Part of the employer's share that goes to the pension fund. */
        pensionRate: percent.default(8.33),
        wageCeiling: rupees.default(25_000),
        insuranceRate: percent.default(0.5),
        adminRate: percent.default(0.5),
      })
      .prefault({}),
    esi: z
      .object({
        enabled: z.boolean().default(false),
        employeeRate: percent.default(0.75),
        employerRate: percent.default(3.25),
        wageCeiling: rupees.default(21_000),
        /** At or below this average daily wage the employee pays nothing. */
        exemptDailyWage: rupees.default(176),
      })
      .prefault({}),
    professionalTax: z
      .object({
        enabled: z.boolean().default(false),
        slabs: z
          .array(ptSlab)
          .max(12)
          .default([{ from: 12_000, amount: 200, specialAmount: null }]),
        /** The month `specialAmount` applies in, e.g. 2 for February in Maharashtra. */
        specialMonth: z.number().int().min(1).max(12).nullable().default(null),
        /** Women earning up to this pay none; null when there is no such rule. */
        womenExemptUpTo: rupees.nullable().default(null),
      })
      .prefault({}),
    incomeTax: z
      .object({
        enabled: z.boolean().default(true),
        standardDeduction: rupees.default(75_000),
        slabs: z
          .array(z.object({ from: rupees, rate: percent }))
          .max(12)
          .default([
            { from: 400_000, rate: 5 },
            { from: 800_000, rate: 10 },
            { from: 1_200_000, rate: 15 },
            { from: 1_600_000, rate: 20 },
            { from: 2_000_000, rate: 25 },
            { from: 2_400_000, rate: 30 },
          ]),
        /** No tax up to this taxable income, tapering just above it. */
        rebateLimit: rupees.default(1_200_000),
        rebateMax: rupees.default(60_000),
        cessRate: percent.default(4),
        /** Lowest rate when tax is due and the employee has given no PAN. */
        noPanRate: percent.default(20),
      })
      .prefault({}),
    /** Advances are recovered only while total deductions stay within this share of pay (Code on Wages, s.18). */
    deductionCapPercent: percent.default(50),
    roundNet: z.boolean().default(true),
    slip: z
      .object({
        showEmployerShare: z.boolean().default(true),
        footer: z.string().max(500).default('This is a computer-generated salary slip.'),
      })
      .prefault({}),
  })
  .refine((s) => Math.abs(s.salarySplit.reduce((t, p) => t + p.percent, 0) - 100) < 0.01, {
    path: ['salarySplit'],
    message: 'The salary split must add up to 100%',
  });
export type PayrollSettings = z.infer<typeof payrollSettingsSchema>;

export const DEFAULT_PAYROLL_SETTINGS: PayrollSettings = payrollSettingsSchema.parse({});

/** Starting points for professional tax. States change these, so the owner can edit every band. */
export const PT_PRESETS: { state: string; slabs: PtSlab[]; specialMonth: number | null; womenExemptUpTo: number | null }[] = [
  { state: 'Gujarat', slabs: [{ from: 12_000, amount: 200, specialAmount: null }], specialMonth: null, womenExemptUpTo: null },
  {
    state: 'Maharashtra',
    slabs: [
      { from: 7_501, amount: 175, specialAmount: null },
      { from: 10_001, amount: 200, specialAmount: 300 },
    ],
    specialMonth: 2,
    womenExemptUpTo: 25_000,
  },
  { state: 'Karnataka', slabs: [{ from: 25_000, amount: 200, specialAmount: 300 }], specialMonth: 2, womenExemptUpTo: null },
  ...['Telangana', 'Andhra Pradesh'].map((state) => ({
    state,
    slabs: [
      { from: 15_001, amount: 150, specialAmount: null },
      { from: 20_001, amount: 200, specialAmount: null },
    ],
    specialMonth: null,
    womenExemptUpTo: null,
  })),
];

export const settingsKey = (companyId: string) => `payroll:${companyId}`;

/** Each company's rules; companies that never saved any get the defaults with `configured: false`. */
export async function readPayrollSettings(db: PrismaService | Prisma.TransactionClient, companyIds: string[]) {
  const rows = await db.appSetting.findMany({ where: { key: { in: companyIds.map(settingsKey) } } });
  const saved = new Map(rows.map((r) => [r.key, r.value]));
  return new Map(
    companyIds.map((id) => {
      const parsed = payrollSettingsSchema.safeParse(saved.get(settingsKey(id)));
      return [id, { configured: parsed.success, settings: parsed.success ? parsed.data : DEFAULT_PAYROLL_SETTINGS }];
    }),
  );
}
