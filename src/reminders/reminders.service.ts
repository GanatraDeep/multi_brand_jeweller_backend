import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { CompanyScopeValue } from '../common/decorators';
import type { Prisma } from '../generated/prisma/client';
import { recordEvent } from '../integrations/events';
import { emailLayout, MailService } from '../mail/mail.service';
import { maintenance } from '../backup/maintenance';
import { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';
import { CHANNELS, type ReminderSettings, readReminderSettings, REMINDER_KEY, renderReminder } from './reminder-settings';

type Channel = (typeof CHANNELS)[number];
export interface ReminderResult {
  customerId: string;
  name: string;
  due: number;
  channels: { channel: Channel; status: 'SENT' | 'QUEUED' | 'FAILED' | 'SKIPPED'; note?: string; to?: string }[];
}

const TICK_MS = 30 * 60_000;
const DAY = 86_400_000;

/** Payment reminders to customers who owe money, by email and WhatsApp, by hand or on a schedule (PRD §20). */
@Injectable()
export class RemindersService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RemindersService.name);
  private timer?: NodeJS.Timeout;
  private running: Promise<unknown> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
    private readonly mail: MailService,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.running;
  }

  settings() {
    return readReminderSettings(this.prisma);
  }

  async saveSettings(s: ReminderSettings) {
    await this.prisma.appSetting.upsert({
      where: { key: REMINDER_KEY },
      create: { key: REMINDER_KEY, value: s as unknown as Prisma.InputJsonValue },
      update: { value: s as unknown as Prisma.InputJsonValue },
    });
    return s;
  }

  /** Whether a WhatsApp (or other) integration will pass reminders on. */
  private async whatsappReady() {
    return (await this.prisma.integration.count({ where: { isActive: true, events: { has: 'payment.reminder' } } })) > 0;
  }

  /**
   * Reminds the given customers (or, for the schedule, everyone it picks) about what they owe today.
   * Customers who owe nothing are left out.
   */
  async send(
    scope: CompanyScopeValue,
    opts: { customerIds?: string[]; channels: Channel[]; message?: string; userId?: string; auto?: boolean; minDays?: number },
  ): Promise<ReminderResult[]> {
    const settings = await this.settings();
    const dues = await this.reports.dues(scope, 'customers', { minDays: opts.minDays ?? 0 });
    const wanted = opts.customerIds ? new Set(opts.customerIds) : null;
    const parties = dues.items.filter((p): p is typeof p & { id: string } => !!p.id && (!wanted || wanted.has(p.id)));
    if (!parties.length) return [];
    const customers = await this.prisma.customer.findMany({
      where: { id: { in: parties.map((p) => p.id) } },
      include: { company: { select: { name: true } }, storefront: { select: { name: true } } },
    });
    const whatsapp = opts.channels.includes('WHATSAPP') && (await this.whatsappReady());
    const template = opts.message?.trim() || settings.message;
    const results: ReminderResult[] = [];

    for (const party of parties) {
      const c = customers.find((x) => x.id === party.id);
      if (!c) continue;
      const brand = c.storefront?.name ?? c.company.name;
      const bills = party.bills.map((b) => ({
        number: b.number,
        date: new Date(b.date).toISOString().slice(0, 10),
        days: b.days,
        due: b.due,
      }));
      const text = renderReminder(template, { name: c.name, brand, due: party.due, bills });
      const result: ReminderResult = { customerId: c.id, name: c.name, due: party.due, channels: [] };
      const log = (channel: Channel, status: string, extra: { error?: string; sentTo?: string } = {}) =>
        this.prisma.paymentReminder.create({
          data: {
            customerId: c.id,
            channel,
            amount: party.due,
            billCount: bills.length,
            auto: !!opts.auto,
            status,
            sentById: opts.userId ?? null,
            ...extra,
          },
        });

      for (const channel of opts.channels) {
        if (channel === 'EMAIL') {
          if (!c.email) {
            result.channels.push({ channel, status: 'SKIPPED', note: 'No email address' });
            continue;
          }
          try {
            const content = emailLayout({
              brand,
              heading: `Payment reminder: ${new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(party.due)} due`,
              lines: text.split('\n').filter(Boolean),
              footer: `Sent by ${brand}. If you have already paid, please ignore this email.`,
            });
            await this.mail.send('INVOICES', { to: c.email, subject: `Payment reminder from ${brand}`, ...content });
            await log(channel, 'SENT', { sentTo: c.email });
            result.channels.push({ channel, status: 'SENT', to: c.email });
          } catch (e) {
            const error = (e as Error).message;
            await log(channel, 'FAILED', { error, sentTo: c.email });
            result.channels.push({ channel, status: 'FAILED', note: error, to: c.email });
          }
        } else {
          if (!whatsapp) {
            result.channels.push({ channel, status: 'SKIPPED', note: 'No WhatsApp integration is set up for payment reminders' });
            continue;
          }
          if (!c.phone) {
            result.channels.push({ channel, status: 'SKIPPED', note: 'No phone number' });
            continue;
          }
          await this.prisma.$transaction(async (tx) => {
            await recordEvent(tx, 'payment.reminder', {
              customerId: c.id,
              phone: c.phone ?? undefined,
              message: text,
              reminder: { due: party.due, oldestDays: party.oldestDays, bills },
            });
            await tx.paymentReminder.create({
              data: {
                customerId: c.id,
                channel,
                amount: party.due,
                billCount: bills.length,
                auto: !!opts.auto,
                status: 'QUEUED',
                sentTo: c.phone,
                sentById: opts.userId ?? null,
              },
            });
          });
          result.channels.push({ channel, status: 'QUEUED', to: c.phone });
        }
      }
      results.push(result);
    }
    return results;
  }

  /** Recent reminders, newest first, for one customer or all. */
  async log(scope: CompanyScopeValue, customerId?: string) {
    const rows = await this.prisma.paymentReminder.findMany({
      where: {
        ...(customerId ? { customerId } : {}),
        ...(scope.companyIds ? { customer: { companyId: { in: scope.companyIds } } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { customer: { select: { id: true, name: true } } },
    });
    return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
  }

  /** When each customer was last reminded. */
  async lastReminded(customerIds: string[]) {
    if (!customerIds.length) return new Map<string, Date>();
    const rows = await this.prisma.paymentReminder.groupBy({
      by: ['customerId'],
      where: { customerId: { in: customerIds }, status: { in: ['SENT', 'QUEUED'] } },
      _max: { createdAt: true },
    });
    return new Map(rows.map((r) => [r.customerId, r._max.createdAt as Date]));
  }

  /** The schedule: everyone owing enough, for long enough, not reminded in the last few days. */
  tick() {
    this.running ??= this.runSchedule()
      .catch((e) => this.logger.error(`Payment reminders: ${(e as Error).message}`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  async runSchedule(now = new Date()) {
    if (maintenance.active) return [];
    const { auto } = await this.settings();
    if (!auto.enabled) return [];
    const dues = await this.reports.dues({}, 'customers', { minDays: auto.minDays });
    const owing = dues.items.filter((p) => p.id && p.due >= auto.minAmount).map((p) => p.id as string);
    const last = await this.lastReminded(owing);
    const due = owing.filter((id) => !last.has(id) || now.getTime() - (last.get(id) as Date).getTime() >= auto.everyDays * DAY);
    if (!due.length) return [];
    const results = await this.send({}, { customerIds: due, channels: auto.channels, auto: true, minDays: auto.minDays });
    this.logger.log(`Sent ${results.length} scheduled payment reminder(s)`);
    return results;
  }
}
