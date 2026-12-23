/** Pay calculation. Pure functions: attendance and rules in, a salary slip out. */
import { round2 } from '../common/money';
import type { AttendanceStatus } from '../generated/prisma/client';
import { addMonths, financialYear, monthDays, monthsBetween, weekday } from './dates';
import type { PayProfile } from './pay-profile';
import type { PayrollSettings } from './payroll-settings';

export interface DayRecord {
  status: AttendanceStatus;
  inTime: string | null;
  outTime: string | null;
  workedMinutes?: number | null;
  overtimeMinutes?: number | null;
}

export interface PayTerms {
  monthlySalary: number;
  allowances: number;
  deductions: number;
  joinedOn: string | null;
  profile: PayProfile;
}

export interface EvaluatedDay {
  date: string;
  status: AttendanceStatus | null;
  /** Share of a day that is paid. */
  paidDays: number;
  worked: number;
  overtime: number;
  late: boolean;
  /** Present, but without both times. */
  timesMissing: boolean;
  pay: number;
  overtimePay: number;
}

const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

/** Minutes from in to out; an out before the in means the shift ran past midnight. */
export function spanMinutes(inTime: string, outTime: string) {
  const span = toMinutes(outTime) - toMinutes(inTime);
  return span < 0 ? span + 1440 : span;
}

export function workedMinutes(r: Pick<DayRecord, 'inTime' | 'outTime' | 'workedMinutes'>, breakMinutes: number): number | null {
  if (r.workedMinutes != null) return r.workedMinutes;
  if (!r.inTime || !r.outTime) return null;
  const span = spanMinutes(r.inTime, r.outTime);
  return span > 300 ? Math.max(300, span - breakMinutes) : span;
}

const isOff = (s: AttendanceStatus | null | undefined) => s === 'WEEK_OFF' || s === 'HOLIDAY';

/** Works out each day of a month: hours, overtime, lateness and what the day earns. */
export function evaluateMonth(month: string, terms: PayTerms, records: Record<string, DayRecord>, s: PayrollSettings) {
  const { profile } = terms;
  const days = monthDays(month);
  const employed = (d: string) => (!terms.joinedOn || d >= terms.joinedOn) && (!profile.leftOn || d <= profile.leftOn);
  // Days outside employment are usually unmarked, so Sundays among them are taken as offs.
  const working = days.filter((d) => (employed(d) ? !isOff(records[d]?.status) : weekday(d) !== 0)).length;
  const divisor = s.dayBasis === 'WORKING_DAYS' ? Math.max(1, working) : days.length;
  const hours = profile.hoursPerDay ?? s.hoursPerDay;
  const shift = hours * 60;
  const dayRate =
    profile.basis === 'MONTHLY'
      ? terms.monthlySalary / divisor
      : profile.basis === 'DAILY'
        ? profile.dailyRate
        : profile.hourlyRate * hours;
  const hourRate =
    profile.basis === 'MONTHLY'
      ? terms.monthlySalary / s.overtime.daysPerMonth / hours
      : profile.basis === 'DAILY'
        ? profile.dailyRate / hours
        : profile.hourlyRate;
  const overtimeOn = s.overtime.enabled && profile.overtime;

  const weight = (status: AttendanceStatus) => {
    if (status === 'PRESENT' || status === 'PAID_LEAVE') return 1;
    if (status === 'HALF_DAY') return 0.5;
    if (!isOff(status)) return 0;
    if (profile.basis === 'MONTHLY') return s.dayBasis === 'WORKING_DAYS' ? 0 : 1;
    return (status === 'HOLIDAY' ? s.paidHolidays : s.paidWeekOffs) ? 1 : 0;
  };

  const evaluated = days.map((date): EvaluatedDay => {
    const r = employed(date) ? records[date] : undefined;
    if (!r) return { date, status: null, paidDays: 0, worked: 0, overtime: 0, late: false, timesMissing: false, pay: 0, overtimePay: 0 };
    const attended = r.status === 'PRESENT' || r.status === 'HALF_DAY';
    const actual = attended || isOff(r.status) ? workedMinutes(r, s.breakMinutes) : null;
    let overtime = 0;
    if (overtimeOn && (attended || isOff(r.status))) {
      const extra = Math.max(0, (actual ?? 0) - (isOff(r.status) ? 0 : shift));
      overtime =
        r.overtimeMinutes ??
        (extra >= s.overtime.minimumMinutes ? Math.floor(extra / s.overtime.blockMinutes) * s.overtime.blockMinutes : 0);
    }
    const paidDays = weight(r.status);
    let pay = dayRate * paidDays;
    if (profile.basis === 'HOURLY' && attended && actual != null) pay = (Math.max(0, actual - overtime) / 60) * hourRate;
    // Without overtime, hourly staff still earn their normal rate for hours worked on a day off.
    if (profile.basis === 'HOURLY' && !overtimeOn && isOff(r.status) && actual) pay += (actual / 60) * hourRate;
    return {
      date,
      status: r.status,
      paidDays,
      worked: actual ?? 0,
      overtime,
      late: attended && !!r.inTime && isLate(r.inTime, profile.shiftStart ?? s.shiftStart, s.late.graceMinutes),
      timesMissing: attended && actual == null,
      pay,
      overtimePay: (overtime / 60) * hourRate * s.overtime.multiplier,
    };
  });
  return { days: evaluated, divisor, dayRate, hourRate, working, employedDays: days.filter(employed) };
}

/** Late within the first half of the day after the shift starts, so a night in-punch before midnight still works. */
function isLate(inTime: string, shiftStart: string, grace: number) {
  const after = spanMinutes(shiftStart, inTime);
  return after > grace && after < 720;
}

export interface SlipLine {
  label: string;
  amount: number;
  /** Where it came from: salary, overtime, allowance, component, adjustment, pf, esi, pt, tds, advance, late, fixed. */
  code: string;
  /** "2.5 of 31 days", "12% of ₹25,000". */
  note?: string;
}

export interface Adjustment {
  label: string;
  kind: 'EARNING' | 'DEDUCTION';
  amount: number;
}

export interface SlipInput {
  month: string;
  terms: PayTerms;
  records: Record<string, DayRecord>;
  settings: PayrollSettings;
  adjustments?: Adjustment[];
  /** Open advances, oldest first, that may be recovered this month. */
  advances?: { id: string; balance: number; instalment: number | null }[];
  /** Set by hand for this month; null or missing works it out. */
  advanceRecovery?: number | null;
  incomeTax?: number | null;
  /** From this financial year's earlier finalised slips. */
  yearToDate?: { income: number; tax: number; months: string[] };
  /** ESI was already deducted in this contribution period, so it continues above the ceiling. */
  esiCovered?: boolean;
}

export interface SlipDetail {
  days: Record<AttendanceStatus, number> & { inMonth: number; unmarked: number; payable: number; late: number };
  workedMinutes: number;
  overtimeMinutes: number;
  earnings: SlipLine[];
  deductions: SlipLine[];
  employer: SlipLine[];
  gross: number;
  totalDeductions: number;
  roundOff: number;
  net: number;
  employerCost: number;
  /** Wages PF and ESI were worked out on. */
  statutoryWages: number;
  incomeTax: { annualIncome: number; annualTax: number; paidBefore: number } | null;
  recoveries: { advanceId: string; amount: number }[];
  warnings: string[];
}

/** Income tax for a year on taxable income, with the rebate, its taper and cess. Surcharge (above ₹50 lakh) is not included. */
export function annualTax(taxable: number, t: PayrollSettings['incomeTax']) {
  const slabs = [...t.slabs].sort((a, b) => a.from - b.from);
  let tax = slabs.reduce((sum, slab, i) => {
    const top = slabs[i + 1]?.from ?? Number.POSITIVE_INFINITY;
    return sum + (Math.max(0, Math.min(taxable, top) - slab.from) * slab.rate) / 100;
  }, 0);
  if (taxable <= t.rebateLimit) tax = Math.max(0, tax - t.rebateMax);
  else tax = Math.min(tax, taxable - t.rebateLimit);
  return Math.round(tax * (1 + t.cessRate / 100));
}

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function calculateSlip(input: SlipInput): SlipDetail {
  const { month, terms, records, settings: s } = input;
  const { profile } = terms;
  const { days, dayRate, hourRate, divisor, working, employedDays } = evaluateMonth(month, terms, records, s);
  const warnings: string[] = [];

  const counts = { PRESENT: 0, ABSENT: 0, HALF_DAY: 0, PAID_LEAVE: 0, UNPAID_LEAVE: 0, HOLIDAY: 0, WEEK_OFF: 0 };
  for (const d of days) if (d.status) counts[d.status]++;
  const marked = days.filter((d) => d.status).length;
  const unmarked = employedDays.length - marked;
  const payable = days.reduce((t, d) => t + d.paidDays, 0);
  const late = days.filter((d) => d.late).length;
  const worked = days.reduce((t, d) => t + d.worked, 0);
  const overtime = days.reduce((t, d) => t + d.overtime, 0);
  const missing = days.filter((d) => d.timesMissing).length;
  if (unmarked) warnings.push(`${plural(unmarked, 'day')} not marked, counted as unpaid`);
  if (missing && profile.basis === 'HOURLY') warnings.push(`${plural(missing, 'day')} without punch times, paid as a full or half shift`);

  // ── Earnings
  const earnings: SlipLine[] = [];
  const add = (list: SlipLine[], line: SlipLine) => {
    const amount = round2(line.amount);
    if (amount) list.push({ ...line, amount });
  };
  const salary = round2(days.reduce((t, d) => t + d.pay, 0));
  const overtimePay = round2(days.reduce((t, d) => t + d.overtimePay, 0));
  const active = payable > 0 || salary > 0 || overtimePay > 0;
  const fraction = Math.min(1, payable / (profile.basis === 'MONTHLY' ? divisor : Math.max(1, working)));
  const isMonthly = profile.basis === 'MONTHLY';
  if (isMonthly ? !terms.monthlySalary : !dayRate) warnings.push('No pay rate set for this employee');

  let wages = 0;
  if (isMonthly) {
    let left = salary;
    s.salarySplit.forEach((part, i) => {
      // The last part takes the remainder, so the parts always add up.
      const amount = i === s.salarySplit.length - 1 ? round2(left) : round2((salary * part.percent) / 100);
      left -= amount;
      if (part.wages) wages += amount;
      add(earnings, { code: 'salary', label: part.name, amount, note: `${payable} of ${divisor} days` });
    });
  } else {
    wages += salary;
    const paidHours = hourRate ? round2(salary / hourRate) : 0;
    add(earnings, {
      code: 'salary',
      label: profile.basis === 'DAILY' ? 'Daily wages' : 'Hourly wages',
      amount: salary,
      note: profile.basis === 'DAILY' ? `${payable} days × ${inr(profile.dailyRate)}` : `${paidHours} hours × ${inr(profile.hourlyRate)}`,
    });
  }
  if (active) add(earnings, { code: 'allowance', label: 'Allowances', amount: terms.allowances });
  const component = (c: PayProfile['components'][number], onSalary: number, share: number) =>
    round2(c.calc === 'PERCENT' ? (onSalary * c.value) / 100 : c.value * (c.prorate ? share : 1));
  if (active)
    for (const c of profile.components.filter((c) => c.kind === 'EARNING')) {
      const amount = component(c, salary, fraction);
      if (c.wages) wages += amount;
      add(earnings, { code: 'component', label: c.name, amount, note: c.calc === 'PERCENT' ? `${c.value}% of salary` : undefined });
    }
  add(earnings, {
    code: 'overtime',
    label: 'Overtime',
    amount: overtimePay,
    note: `${round2(overtime / 60)} hours × ${inr(round2(hourRate * s.overtime.multiplier))}`,
  });
  const oneOff = (input.adjustments ?? []).filter((a) => a.kind === 'EARNING').reduce((t, a) => t + a.amount, 0);
  for (const a of input.adjustments ?? [])
    if (a.kind === 'EARNING') add(earnings, { code: 'adjustment', label: a.label, amount: a.amount });
  const gross = round2(earnings.reduce((t, l) => t + l.amount, 0));
  const statutoryWages = round2(Math.max(wages, (gross * s.wageFloorPercent) / 100));

  // Usual pay for a full month: decides ESI cover and the rest of the year's income.
  const fullComponents = profile.components
    .filter((c) => c.kind === 'EARNING')
    .map((c) => ({ amount: component(c, terms.monthlySalary, 1), wages: c.wages }));
  const fullGross = isMonthly ? terms.monthlySalary + terms.allowances + fullComponents.reduce((t, c) => t + c.amount, 0) : gross - oneOff;
  const fullWages = isMonthly
    ? Math.max(
        s.salarySplit.reduce((t, p) => t + (p.wages ? (terms.monthlySalary * p.percent) / 100 : 0), 0) +
          fullComponents.reduce((t, c) => t + (c.wages ? c.amount : 0), 0),
        (fullGross * s.wageFloorPercent) / 100,
      )
    : statutoryWages;

  // ── Deductions
  const deductions: SlipLine[] = [];
  const employer: SlipLine[] = [];
  if (s.pf.enabled && profile.pf.enabled && gross > 0) {
    const capped = Math.min(statutoryWages, s.pf.wageCeiling);
    const base = profile.pf.fullWages ? statutoryWages : capped;
    const note = (rate: number, on = base) => `${rate}% of ${inr(on)}`;
    const own = s.pf.employeeRate + profile.pf.extraPercent;
    add(deductions, { code: 'pf', label: 'Provident fund (PF)', amount: Math.round((base * own) / 100), note: note(own) });
    const share = Math.round((base * s.pf.employerRate) / 100);
    const pension = profile.pf.pension ? Math.min(share, Math.round((capped * s.pf.pensionRate) / 100)) : 0;
    add(employer, { code: 'pf', label: 'PF', amount: share - pension });
    add(employer, { code: 'pf', label: 'Pension fund (EPS)', amount: pension, note: note(s.pf.pensionRate, capped) });
    add(employer, { code: 'pf', label: 'Insurance (EDLI)', amount: Math.round((capped * s.pf.insuranceRate) / 100) });
    add(employer, { code: 'pf', label: 'PF admin charges', amount: Math.round((base * s.pf.adminRate) / 100) });
  }
  if (s.esi.enabled && profile.esi && gross > 0 && (input.esiCovered || fullWages <= s.esi.wageCeiling)) {
    const daily = statutoryWages / Math.max(1, payable);
    const up = (rate: number) => Math.ceil(round2((statutoryWages * rate) / 100));
    if (daily > s.esi.exemptDailyWage)
      add(deductions, {
        code: 'esi',
        label: 'ESI',
        amount: up(s.esi.employeeRate),
        note: `${s.esi.employeeRate}% of ${inr(statutoryWages)}`,
      });
    add(employer, { code: 'esi', label: 'ESI', amount: up(s.esi.employerRate), note: `${s.esi.employerRate}% of ${inr(statutoryWages)}` });
  }
  const pt = s.professionalTax;
  if (
    pt.enabled &&
    profile.professionalTax &&
    !(profile.gender === 'FEMALE' && pt.womenExemptUpTo != null && gross <= pt.womenExemptUpTo)
  ) {
    const slab = [...pt.slabs].sort((a, b) => b.from - a.from).find((x) => gross >= x.from);
    const special = pt.specialMonth === Number(month.slice(5)) ? slab?.specialAmount : null;
    add(deductions, { code: 'pt', label: 'Professional tax', amount: special ?? slab?.amount ?? 0 });
  }

  let incomeTax: SlipDetail['incomeTax'] = null;
  const byHand = input.incomeTax ?? (profile.incomeTax.mode === 'FIXED' ? profile.incomeTax.amount : null);
  if (byHand != null) {
    if (gross > 0) add(deductions, { code: 'tds', label: 'Income tax (TDS)', amount: Math.min(byHand, gross), note: 'Set by hand' });
  } else if (s.incomeTax.enabled && profile.incomeTax.mode === 'AUTO' && gross > 0) {
    const year = financialYear(month);
    const opening = profile.opening?.year === year ? profile.opening : null;
    const ytd = input.yearToDate ?? { income: 0, tax: 0, months: [] };
    const leaving = !!profile.leftOn && profile.leftOn.slice(0, 7) <= month;
    const monthsLeft = leaving ? 0 : monthsBetween(month, `${year + 1}-03`).length - 1;
    const annualIncome = round2((opening?.income ?? 0) + ytd.income + gross + fullGross * monthsLeft);
    const paidBefore = (opening?.tax ?? 0) + ytd.tax;
    const taxOn = (income: number) => annualTax(Math.max(0, income - s.incomeTax.standardDeduction), s.incomeTax);
    const tax = taxOn(annualIncome);
    let due = Math.max(0, Math.round((tax - paidBefore) / (monthsLeft + 1)));
    if (tax > 0 && !profile.pan) {
      due = Math.max(due, Math.round((gross * s.incomeTax.noPanRate) / 100));
      warnings.push(`No PAN on file, so income tax is at least ${s.incomeTax.noPanRate}%`);
    }
    due = Math.min(due, Math.floor(gross));
    add(deductions, { code: 'tds', label: 'Income tax (TDS)', amount: due, note: `Yearly tax ${inr(tax)}` });
    incomeTax = { annualIncome, annualTax: tax, paidBefore };
    // Earlier months of the year that nobody has told us about.
    const first = terms.joinedOn && terms.joinedOn.slice(0, 7) > `${year}-04` ? terms.joinedOn.slice(0, 7) : `${year}-04`;
    const gap = opening || first >= month ? 0 : monthsBetween(first, addMonths(month, -1)).filter((m) => !ytd.months.includes(m)).length;
    if (gap && taxOn(annualIncome + gap * fullGross) > tax)
      warnings.push(`Income tax may be too low: add pay earned earlier this year (${plural(gap, 'month')} not on record)`);
    if (annualIncome > 5_000_000) warnings.push('Income is above ₹50 lakh: surcharge is not included in the tax');
  }

  if (s.late.enabled && profile.basis !== 'HOURLY') {
    const halves = Math.floor(late / s.late.latesPerHalfDay);
    add(deductions, { code: 'late', label: 'Late arrivals', amount: Math.min(salary, halves * 0.5 * dayRate), note: `${late} late days` });
  }
  if (active) {
    add(deductions, { code: 'fixed', label: 'Fixed deductions', amount: terms.deductions });
    for (const c of profile.components.filter((c) => c.kind === 'DEDUCTION'))
      add(deductions, {
        code: 'component',
        label: c.name,
        amount: component(c, salary, fraction),
        note: c.calc === 'PERCENT' ? `${c.value}% of salary` : undefined,
      });
  }
  for (const a of input.adjustments ?? [])
    if (a.kind === 'DEDUCTION') add(deductions, { code: 'adjustment', label: a.label, amount: a.amount });

  // ── Advances, last: only what the pay can bear.
  const others = deductions.reduce((t, l) => t + l.amount, 0);
  const room = Math.max(0, Math.floor((gross * s.deductionCapPercent) / 100 - others));
  const advances = input.advances ?? [];
  const planned = advances.map((a) => Math.min(a.balance, a.instalment ?? a.balance));
  const wanted = round2(planned.reduce((t, n) => t + n, 0));
  const manual = input.advanceRecovery != null;
  let left = manual ? input.advanceRecovery! : Math.min(wanted, room);
  const recoveries: SlipDetail['recoveries'] = [];
  advances.forEach((a, i) => {
    const amount = round2(Math.min(left, manual ? a.balance : planned[i]));
    if (amount <= 0) return;
    recoveries.push({ advanceId: a.id, amount });
    left = round2(left - amount);
  });
  const recovered = round2(recoveries.reduce((t, r) => t + r.amount, 0));
  const balance = round2(advances.reduce((t, a) => t + a.balance, 0) - recovered);
  add(deductions, { code: 'advance', label: 'Advance recovery', amount: recovered, note: `${inr(balance)} still due` });
  if (!manual && recovered < wanted)
    warnings.push(
      `Advance recovery kept to ${inr(recovered)} of ${inr(wanted)} so deductions stay within ${s.deductionCapPercent}% of pay`,
    );
  if (manual && recovered > room) warnings.push(`Deductions are more than ${s.deductionCapPercent}% of pay`);

  const totalDeductions = round2(deductions.reduce((t, l) => t + l.amount, 0));
  const exact = round2(gross - totalDeductions);
  const net = s.roundNet ? Math.round(exact) : exact;
  if (net < 0) warnings.push('Deductions are more than the pay');
  return {
    days: { ...counts, inMonth: days.length, unmarked, payable, late },
    workedMinutes: worked,
    overtimeMinutes: overtime,
    earnings,
    deductions,
    employer,
    gross,
    totalDeductions,
    roundOff: round2(net - exact),
    net,
    employerCost: round2(gross + employer.reduce((t, l) => t + l.amount, 0)),
    statutoryWages,
    incomeTax,
    recoveries,
    warnings,
  };
}
