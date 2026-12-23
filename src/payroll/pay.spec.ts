import { describe, expect, it } from 'vitest';
import type { AttendanceStatus } from '../generated/prisma/client';
import { esiPeriodStart, financialYear, monthDays, weekday } from './dates';
import { annualTax, calculateSlip, type DayRecord, evaluateMonth, type PayTerms, type SlipDetail, type SlipInput } from './pay';
import { payProfileSchema } from './pay-profile';
import { DEFAULT_PAYROLL_SETTINGS, payrollSettingsSchema, PT_PRESETS } from './payroll-settings';

type SettingsInput = Parameters<typeof payrollSettingsSchema.parse>[0] & object;
type ProfileInput = Parameters<typeof payProfileSchema.parse>[0] & object;
const rules = (over: SettingsInput = {}) => payrollSettingsSchema.parse(over);
const terms = (monthlySalary: number, profile: ProfileInput = {}, rest: Partial<PayTerms> = {}): PayTerms => ({
  monthlySalary,
  allowances: 0,
  deductions: 0,
  joinedOn: null,
  ...rest,
  profile: payProfileSchema.parse(profile),
});
const rec = (status: AttendanceStatus, inTime: string | null = null, outTime: string | null = null): DayRecord => ({
  status,
  inTime,
  outTime,
});
/** Every day present, Sundays off. */
const fullMonth = (month: string, over: Record<string, DayRecord> = {}) => ({
  ...Object.fromEntries(monthDays(month).map((d) => [d, rec(weekday(d) === 0 ? 'WEEK_OFF' : 'PRESENT')])),
  ...over,
});
const slip = (input: Partial<SlipInput> & { terms: PayTerms }) =>
  calculateSlip({ month: '2026-12', records: fullMonth(input.month ?? '2026-12'), settings: rules(), ...input });
const line = (d: SlipDetail, list: 'earnings' | 'deductions' | 'employer', label: string) => d[list].find((l) => l.label === label)?.amount;

describe('salary and attendance', () => {
  it('pays a full month in full and takes off unpaid days', () => {
    expect(slip({ terms: terms(31_000) })).toMatchObject({ gross: 31_000, net: 31_000, warnings: [] });
    const d = slip({ terms: terms(31_000), records: fullMonth('2026-12', { '2026-12-01': rec('ABSENT'), '2026-12-02': rec('HALF_DAY') }) });
    expect(d.days.payable).toBe(29.5);
    expect(d.gross).toBe(29_500);
  });

  it('divides by working days when asked: December 2026 has 27 without Sundays', () => {
    const settings = rules({ dayBasis: 'WORKING_DAYS' });
    expect(slip({ terms: terms(27_000), settings }).gross).toBe(27_000);
    expect(slip({ terms: terms(27_000), settings, records: fullMonth('2026-12', { '2026-12-01': rec('ABSENT') }) }).gross).toBe(26_000);
  });

  it('pays only from the joining day and does not call earlier days unmarked', () => {
    const d = slip({ terms: terms(31_000, {}, { joinedOn: '2026-12-22' }) });
    expect(d.days).toMatchObject({ payable: 10, unmarked: 0 });
    expect(d.gross).toBe(10_000);
  });

  it('splits the salary, prorates components and always adds up', () => {
    const settings = rules({
      salarySplit: [
        { name: 'Basic', percent: 50 },
        { name: 'HRA', percent: 33.33, wages: false },
        { name: 'Special', percent: 16.67, wages: false },
      ],
    });
    const d = slip({
      settings,
      records: fullMonth('2026-12', { '2026-12-01': rec('ABSENT') }),
      terms: terms(20_001, {
        components: [
          { name: 'Travel', kind: 'EARNING', calc: 'FIXED', value: 3100 },
          { name: 'Canteen', kind: 'DEDUCTION', calc: 'FIXED', value: 500, prorate: false },
        ],
      }),
    });
    expect(line(d, 'earnings', 'Travel')).toBe(3000);
    expect(line(d, 'deductions', 'Canteen')).toBe(500);
    const salary = d.earnings.filter((l) => l.code === 'salary').reduce((t, l) => t + l.amount, 0);
    expect(salary).toBeCloseTo((20_001 / 31) * 30, 2);
    expect(d.net - d.roundOff).toBeCloseTo(d.gross - d.totalDeductions, 2);
  });

  it('pays nothing, not even allowances, for a month never worked', () => {
    expect(slip({ terms: terms(20_000, {}, { allowances: 1000, deductions: 200 }), records: {} })).toMatchObject({ gross: 0, net: 0 });
  });
});

describe('hours and overtime', () => {
  const s = rules();
  const day = (r: DayRecord, t = terms(26_000)) => evaluateMonth('2026-12', t, { '2026-12-01': r }, s).days[0];

  it('takes the break off, ignores short extras and counts blocks', () => {
    expect(day(rec('PRESENT', '10:00', '19:00'))).toMatchObject({ worked: 480, overtime: 0 });
    expect(day(rec('PRESENT', '10:00', '19:20')).overtime).toBe(0);
    expect(day(rec('PRESENT', '10:00', '20:40')).overtime).toBe(90);
  });

  it('pays overtime at twice salary ÷ 26 ÷ 8', () => {
    // 26,000 ÷ 26 ÷ 8 = 125 an hour; 2 hours × 250.
    expect(day(rec('PRESENT', '10:00', '21:00')).overtimePay).toBe(500);
  });

  it('counts all hours on a week off as overtime, and hours past midnight', () => {
    expect(day(rec('WEEK_OFF', '10:00', '14:00'))).toMatchObject({ overtime: 240, paidDays: 1 });
    expect(day(rec('PRESENT', '20:00', '05:00')).worked).toBe(480);
  });

  it('uses approved overtime over the computed figure', () => {
    expect(day({ ...rec('PRESENT', '10:00', '21:00'), overtimeMinutes: 0 }).overtime).toBe(0);
    expect(day({ ...rec('PRESENT'), overtimeMinutes: 60 }).overtimePay).toBe(250);
  });

  it('pays hourly staff for hours worked, never the same hour twice', () => {
    const t = terms(0, { basis: 'HOURLY', hourlyRate: 100 });
    expect(day(rec('PRESENT', '10:00', '16:00'), t)).toMatchObject({ worked: 300, pay: 500 });
    expect(day(rec('PRESENT', '10:00', '21:00'), t)).toMatchObject({ pay: 800, overtimePay: 400 });
    expect(day(rec('WEEK_OFF'), t).pay).toBe(0);
  });

  it('pays daily staff per day', () => {
    const t = terms(0, { basis: 'DAILY', dailyRate: 600 });
    expect(slip({ terms: t, records: { '2026-12-01': rec('PRESENT'), '2026-12-02': rec('HALF_DAY') } }).gross).toBe(900);
  });

  it('charges half a day for every three late arrivals when switched on', () => {
    const late = Object.fromEntries(['01', '02', '03', '04'].map((d) => [`2026-12-${d}`, rec('PRESENT', '10:30', '19:30')]));
    const d = slip({ terms: terms(31_000), records: fullMonth('2026-12', late), settings: rules({ late: { enabled: true } }) });
    expect(d.days.late).toBe(4);
    expect(line(d, 'deductions', 'Late arrivals')).toBe(500);
  });
});

describe('PF, ESI and professional tax', () => {
  const pf = rules({ pf: { enabled: true } });

  it('matches the published split at the ₹25,000 ceiling', () => {
    const d = slip({ terms: terms(40_000), settings: pf });
    expect(line(d, 'deductions', 'Provident fund (PF)')).toBe(3000);
    expect(d.employer.map((l) => l.amount)).toEqual([917, 2083, 125, 125]);
    expect(d.employerCost).toBe(43_250);
  });

  it('can contribute on full wages, with pension still capped', () => {
    const d = slip({ terms: terms(40_000, { pf: { fullWages: true, extraPercent: 3 } }), settings: pf });
    expect(line(d, 'deductions', 'Provident fund (PF)')).toBe(6000);
    expect(line(d, 'employer', 'Pension fund (EPS)')).toBe(2083);
    expect(line(d, 'employer', 'PF')).toBe(4800 - 2083);
  });

  it('works on at least half of total pay when basic is small', () => {
    const settings = rules({
      pf: { enabled: true },
      salarySplit: [
        { name: 'Basic', percent: 30 },
        { name: 'HRA', percent: 70, wages: false },
      ],
    });
    expect(slip({ terms: terms(20_000), settings }).statutoryWages).toBe(10_000);
  });

  it('rounds ESI up, stops above the ceiling, and continues mid-period', () => {
    const settings = rules({ esi: { enabled: true } });
    const d = slip({ terms: terms(15_010), settings });
    expect(line(d, 'deductions', 'ESI')).toBe(113);
    expect(line(d, 'employer', 'ESI')).toBe(488);
    expect(line(slip({ terms: terms(22_000), settings }), 'deductions', 'ESI')).toBeUndefined();
    expect(line(slip({ terms: terms(22_000), settings, esiCovered: true }), 'deductions', 'ESI')).toBe(165);
  });

  it('judges the ESI ceiling on the full salary, not a short month', () => {
    const settings = rules({ esi: { enabled: true } });
    expect(line(slip({ terms: terms(30_000), settings, records: { '2026-12-01': rec('PRESENT') } }), 'employer', 'ESI')).toBeUndefined();
  });

  it('charges no employee ESI at ₹176 a day or less', () => {
    const d = slip({ terms: terms(5000), settings: rules({ esi: { enabled: true } }) });
    expect(line(d, 'deductions', 'ESI')).toBeUndefined();
    expect(line(d, 'employer', 'ESI')).toBe(163);
  });

  it('applies the Maharashtra bands, February and the exemption for women', () => {
    const settings = rules({ professionalTax: { enabled: true, ...PT_PRESETS.find((p) => p.state === 'Maharashtra')! } });
    const pt = (salary: number, month = '2026-12', gender: 'MALE' | 'FEMALE' = 'MALE') =>
      line(slip({ month, terms: terms(salary, { gender }), settings }), 'deductions', 'Professional tax');
    expect(pt(7000)).toBeUndefined();
    expect(pt(9000)).toBe(175);
    expect(pt(20_000)).toBe(200);
    expect(pt(20_000, '2027-02')).toBe(300);
    expect(pt(20_000, '2026-12', 'FEMALE')).toBeUndefined();
    expect(pt(26_000, '2026-12', 'FEMALE')).toBe(200);
  });
});

describe('income tax', () => {
  const t = DEFAULT_PAYROLL_SETTINGS.incomeTax;
  it('follows the slabs, rebate and taper', () => {
    expect(annualTax(1_200_000, t)).toBe(0);
    expect(annualTax(1_210_000, t)).toBe(10_400);
    expect(annualTax(1_600_000, t)).toBe(124_800);
    expect(annualTax(2_500_000, t)).toBe(343_200);
  });

  it('spreads the yearly tax over the months left', () => {
    // 1.5 lakh × 12 = 18 lakh; taxable 17.25 lakh; tax (1,20,000 + 25,000) × 1.04 = 1,50,800.
    const d = slip({ month: '2026-04', terms: terms(150_000, { pan: 'ABCDE1234F' }) });
    expect(d.incomeTax).toMatchObject({ annualIncome: 1_800_000, annualTax: 150_800 });
    expect(line(d, 'deductions', 'Income tax (TDS)')).toBe(12_567);
  });

  it('counts earlier pay and tax, warns when earlier months are unknown and when there is no PAN', () => {
    const opening = { year: 2026, income: 1_200_000, tax: 100_000 };
    const d = slip({ terms: terms(150_000, { pan: 'X', opening }) });
    expect(line(d, 'deductions', 'Income tax (TDS)')).toBe(Math.round(50_800 / 4));
    expect(d.warnings).toEqual([]);
    expect(slip({ terms: terms(150_000, { pan: 'X' }) }).warnings.join()).toContain('Income tax may be too low');
    expect(line(slip({ terms: terms(150_000, { opening }) }), 'deductions', 'Income tax (TDS)')).toBe(30_000);
  });

  it('takes nothing from ordinary salaries', () => {
    expect(slip({ month: '2026-04', terms: terms(100_000) }).deductions).toEqual([]);
  });
});

describe('advances', () => {
  const advances = [
    { id: 'a', balance: 5000, instalment: 2000 },
    { id: 'b', balance: 20_000, instalment: null },
  ];
  it('recovers instalments, oldest first, within half the pay', () => {
    const d = slip({ terms: terms(20_000), advances });
    expect(d.recoveries).toEqual([
      { advanceId: 'a', amount: 2000 },
      { advanceId: 'b', amount: 8000 },
    ]);
    expect(d.net).toBe(10_000);
    expect(d.warnings.join()).toContain('within 50% of pay');
  });

  it('follows an amount set by hand, up to what is owed', () => {
    expect(slip({ terms: terms(20_000), advances, advanceRecovery: 0 }).recoveries).toEqual([]);
    expect(slip({ terms: terms(20_000), advances: advances.slice(0, 1), advanceRecovery: 9000 }).recoveries[0].amount).toBe(5000);
  });
});

it('knows the financial year and ESI periods', () => {
  expect([financialYear('2027-02'), financialYear('2026-04')]).toEqual([2026, 2026]);
  expect([esiPeriodStart('2027-02'), esiPeriodStart('2026-12'), esiPeriodStart('2026-09')]).toEqual(['2026-10', '2026-10', '2026-04']);
});
