import { z } from 'zod';

const rupees = z.number().min(0).max(100_000_000);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-20');

/** How one employee is paid (Employee.payProfile). An empty profile is a plain monthly salary. */
export const payProfileSchema = z.object({
  basis: z.enum(['MONTHLY', 'DAILY', 'HOURLY']).default('MONTHLY'),
  dailyRate: rupees.default(0),
  hourlyRate: rupees.default(0),
  /** Null uses the company's shift. */
  hoursPerDay: z.number().min(1).max(24).nullable().default(null),
  shiftStart: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 10:00')
    .nullable()
    .default(null),
  overtime: z.boolean().default(true),
  /** Extra lines on every slip: HRA, travel, canteen, union fee… */
  components: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(40),
        kind: z.enum(['EARNING', 'DEDUCTION']),
        /** A fixed ₹ amount, or a % of the salary earned. */
        calc: z.enum(['FIXED', 'PERCENT']),
        value: rupees,
        /** Reduce a fixed amount for unpaid days. */
        prorate: z.boolean().default(true),
        /** Counts as wages for PF and ESI. */
        wages: z.boolean().default(false),
      }),
    )
    .max(20)
    .default([]),
  pf: z
    .object({
      enabled: z.boolean().default(true),
      /** Contribute on full wages instead of stopping at the ceiling. */
      fullWages: z.boolean().default(false),
      /** Off sends the whole employer share to PF. */
      pension: z.boolean().default(true),
      /** Voluntary PF on top of the employee's rate. */
      extraPercent: z.number().min(0).max(100).default(0),
    })
    .prefault({}),
  esi: z.boolean().default(true),
  professionalTax: z.boolean().default(true),
  /** AUTO follows the new-regime slabs; FIXED is a monthly figure from your accountant (e.g. old regime). */
  incomeTax: z.object({ mode: z.enum(['AUTO', 'FIXED', 'OFF']).default('AUTO'), amount: rupees.default(0) }).prefault({}),
  /** Pay and tax earlier in the financial year, before payroll was run here. */
  opening: z
    .object({ year: z.number().int().min(2000).max(2100), income: rupees, tax: rupees })
    .nullable()
    .default(null),
  gender: z.enum(['MALE', 'FEMALE', 'OTHER']).nullable().default(null),
  pan: z.string().max(20).nullable().default(null),
  uan: z.string().max(20).nullable().default(null),
  esiNumber: z.string().max(30).nullable().default(null),
  leftOn: day.nullable().default(null),
});
export type PayProfile = z.infer<typeof payProfileSchema>;

export const readPayProfile = (value: unknown): PayProfile => {
  const parsed = payProfileSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : payProfileSchema.parse({});
};
