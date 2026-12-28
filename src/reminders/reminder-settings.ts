import { z } from 'zod';
import type { Prisma } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

export const REMINDER_KEY = 'paymentReminders';
export const CHANNELS = ['EMAIL', 'WHATSAPP'] as const;

export const DEFAULT_MESSAGE =
  'Hi {name}, this is a gentle reminder from {brand} that {due} is due on {count} bill(s):\n{bills}\nPlease pay at your earliest convenience. Thank you!';

export const reminderSettingsSchema = z.object({
  /** Words of every reminder; {name}, {brand}, {due}, {count} and {bills} are filled in. */
  message: z.string().trim().min(10).max(1000).default(DEFAULT_MESSAGE),
  auto: z
    .object({
      enabled: z.boolean().default(false),
      /** Remind the same customer again after this many days at the earliest. */
      everyDays: z.number().int().min(1).max(90).default(7),
      /** Only bills at least this many days old count. */
      minDays: z.number().int().min(0).max(365).default(30),
      /** Skip small amounts. */
      minAmount: z.number().min(0).max(10_000_000).default(1),
      channels: z.array(z.enum(CHANNELS)).min(1).default(['EMAIL']),
    })
    .default({ enabled: false, everyDays: 7, minDays: 30, minAmount: 1, channels: ['EMAIL'] }),
});
export type ReminderSettings = z.infer<typeof reminderSettingsSchema>;

export async function readReminderSettings(db: PrismaService | Prisma.TransactionClient): Promise<ReminderSettings> {
  const row = await db.appSetting.findUnique({ where: { key: REMINDER_KEY } });
  return reminderSettingsSchema.parse(row?.value ?? {});
}

/** Fills {name}, {brand}, {due}, {count} and {bills} into the message. */
export function renderReminder(
  template: string,
  v: { name: string; brand: string; due: number; bills: { number: string; days: number; due: number }[] },
) {
  const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const bills = v.bills.map((b) => `${b.number} · ${inr(b.due)} · ${b.days} days`).join('\n');
  return template
    .replaceAll('{name}', v.name)
    .replaceAll('{brand}', v.brand)
    .replaceAll('{due}', inr(v.due))
    .replaceAll('{count}', String(v.bills.length))
    .replaceAll('{bills}', bills);
}
