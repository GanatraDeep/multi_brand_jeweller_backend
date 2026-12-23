/** Dates here are plain "2026-12-20" days and "2026-12" months in Indian time. */
const IST_MS = 330 * 60_000;

export const istNow = (now = new Date()) => new Date(now.getTime() + IST_MS).toISOString();
export const istDay = (now = new Date()) => istNow(now).slice(0, 10);
export const istClock = (now = new Date()) => istNow(now).slice(11, 16);

export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();

export const addMonths = (m: string, n: number) => {
  const [y, mo] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7);
};

export function monthDays(m: string) {
  const [y, mo] = m.split('-').map(Number);
  const count = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return Array.from({ length: count }, (_, i) => `${m}-${String(i + 1).padStart(2, '0')}`);
}

export function monthsBetween(from: string, to: string) {
  const months: string[] = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addMonths(m, 1)) months.push(m);
  return months;
}

/** The April the month's financial year started in: 2027-02 → 2026. */
export const financialYear = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo >= 4 ? y : y - 1;
};

/** First month of the ESI contribution period (April–September, October–March). */
export const esiPeriodStart = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  if (mo >= 4 && mo <= 9) return `${y}-04`;
  return `${mo >= 10 ? y : y - 1}-10`;
};
