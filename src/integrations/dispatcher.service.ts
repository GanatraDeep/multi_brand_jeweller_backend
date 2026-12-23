import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { maintenance } from '../backup/maintenance';
import { readCatalogueSettings } from '../catalogues/catalogue-settings';
import { CataloguesService } from '../catalogues/catalogues.service';
import type { Integration, IntegrationEvent, Prisma, SaleSource } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ORDER_FLOW } from '../sales/sales.service';
import { sourceGroup } from '../sales/sources';
import { buildContext } from './context';
import type { EventName, EventPayload } from './events';
import { attempt, logFields } from './integrations.service';
import { type BuiltRequest, buildRequest, usesFile, usesItems } from './request-builder';
import { TemplateError } from './template';

const POLL_MS = 2000;
const MAX_EVENT_ATTEMPTS = 5;
const KEEP_LOG_DAYS = 60;
/** Longer than any allowed timeout: such a delivery was cut off by a restart. */
const STUCK_MS = 3 * 60_000;
/** Wait before the 2nd, 3rd… try. */
const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000, 86_400_000];

interface Filters {
  storefrontIds?: string[];
  /** Source groups, as shown on orders: OFFLINE also covers ERP and MANUAL. */
  sources?: string[];
  statuses?: string[];
}

/** Turns recorded events into deliveries and sends them, one at a time per integration so messages keep their order. */
@Injectable()
export class Dispatcher implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(Dispatcher.name);
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  private readonly lanes = new Map<string, Promise<void>>();
  private stopped = false;
  private lastCleanUp = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogues: CataloguesService,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    this.timer.unref();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
    await Promise.all(this.lanes.values());
  }

  /** Nothing may be sent or written while a restore or wipeout replaces the data. */
  private get paused() {
    return this.stopped || maintenance.active;
  }

  /** Handles new events and starts whatever is due. A slow API only holds up its own deliveries. */
  tick() {
    this.running ??= this.work()
      .catch((e) => this.logger.error(`Integration queue: ${(e as Error).message}`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** Runs until nothing is due right now; for tests. */
  async drain() {
    await this.running;
    await this.tick();
    while (this.lanes.size) await Promise.all(this.lanes.values());
  }

  private async work() {
    if (this.paused) return;
    if (Date.now() - this.lastCleanUp > 6 * 3_600_000) {
      this.lastCleanUp = Date.now();
      await this.prisma.integrationDelivery.deleteMany({
        where: { finishedAt: { lt: new Date(Date.now() - KEEP_LOG_DAYS * 86_400_000) } },
      });
    }
    await this.prisma.integrationDelivery.updateMany({
      where: { status: 'SENDING', lastAttemptAt: { lt: new Date(Date.now() - STUCK_MS) } },
      data: {
        status: 'FAILED',
        error: 'Interrupted by a restart while sending. It may have gone through; send it again only if it did not arrive.',
        finishedAt: new Date(),
      },
    });
    while (!this.paused && (await this.takeEvent()));
    if (this.paused) return;
    const due = await this.prisma.integrationDelivery.findMany({
      where: { status: { in: ['QUEUED', 'RETRYING'] }, nextAttemptAt: { lte: new Date() }, integration: { isActive: true } },
      distinct: ['integrationId'],
      select: { integrationId: true },
    });
    for (const { integrationId } of due) {
      if (this.lanes.has(integrationId)) continue;
      const lane = this.runLane(integrationId)
        .catch((e) => this.logger.error(`Integration ${integrationId}: ${(e as Error).message}`))
        .finally(() => this.lanes.delete(integrationId));
      this.lanes.set(integrationId, lane);
    }
  }

  // ───── Events → deliveries ─────

  /** Handles one event; false when none is left. An event leaves the table in the transaction that makes its deliveries. */
  private async takeEvent(): Promise<boolean> {
    let taken: IntegrationEvent | undefined;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          [taken] = await tx.$queryRaw<IntegrationEvent[]>`
            SELECT * FROM "IntegrationEvent" WHERE "attempts" = 0 OR "createdAt" < now() - "attempts" * interval '1 minute'
            ORDER BY "createdAt" LIMIT 1 FOR UPDATE SKIP LOCKED`;
          if (!taken) return false;
          await this.expand(tx, taken);
          await tx.integrationEvent.delete({ where: { id: taken.id } });
          return true;
        },
        { timeout: 60_000 },
      );
    } catch (e) {
      if (!taken) throw e;
      this.logger.error(`Event ${taken.type} ${JSON.stringify(taken.payload)}: ${(e as Error).message}`);
      if (taken.attempts + 1 >= MAX_EVENT_ATTEMPTS) await this.prisma.integrationEvent.deleteMany({ where: { id: taken.id } });
      else await this.prisma.integrationEvent.updateMany({ where: { id: taken.id }, data: { attempts: { increment: 1 } } });
      return true;
    }
  }

  private async expand(tx: Prisma.TransactionClient, e: IntegrationEvent) {
    const type = e.type as EventName;
    const payload = e.payload as EventPayload;
    await this.autoCatalogue(tx, type, payload);
    const integrations = await tx.integration.findMany({ where: { isActive: true, events: { has: type }, id: payload.integrationId } });
    if (!integrations.length) return;
    const built = await buildContext(tx, { id: e.id, type, createdAt: e.createdAt }, payload);
    if (!built) return;
    const rows: Prisma.IntegrationDeliveryCreateManyInput[] = [];
    // Spaced by a millisecond so the parts of a catalogue go out in order.
    const started = Date.now();
    for (const i of integrations) {
      if (!matches(i.filters as Filters, built)) continue;
      const order = built.context.order as Record<string, unknown> | undefined;
      const context = order && !usesItems(i) ? { ...built.context, order: { ...order, items: [] } } : built.context;
      const variants = built.files.length > 1 && usesFile(i) ? built.files.map((file) => ({ ...context, file })) : [context];
      for (const c of variants)
        rows.push({
          integrationId: i.id,
          event: type,
          refId: built.refId,
          summary: built.summary,
          context: c as Prisma.InputJsonValue,
          createdAt: new Date(started + rows.length),
        });
    }
    if (rows.length) await tx.integrationDelivery.createMany({ data: rows });
  }

  /** Makes the catalogue when an order reaches the step chosen in the settings; it is sent once it is ready. */
  private async autoCatalogue(tx: Prisma.TransactionClient, type: EventName, p: EventPayload) {
    if (!p.saleId || (type !== 'order.created' && type !== 'order.status_changed')) return;
    const { autoSendAt } = await readCatalogueSettings(tx);
    if (!autoSendAt) return;
    const step = (s: string | undefined) => ORDER_FLOW.indexOf(s as (typeof ORDER_FLOW)[number]);
    const target = step(autoSendAt);
    const reached = type === 'order.created' ? target === 0 : step(p.previousStatus) < target && step(p.status) >= target;
    if (!reached) return;
    const sale = await tx.sale.findUnique({ where: { id: p.saleId }, include: { customer: true } });
    if (!sale?.customer?.phone || sale.status === 'CANCELLED') return;
    if (await tx.catalogue.findFirst({ where: { saleId: sale.id, autoSend: true }, select: { id: true } })) return;
    await this.catalogues.create(tx, sale.companyId, null, { saleId: sale.id }, true);
  }

  // ───── Sending ─────

  private async runLane(integrationId: string) {
    while (!this.paused) {
      const integration = await this.prisma.integration.findUnique({ where: { id: integrationId } });
      if (!integration?.isActive) return;
      if (integration.ratePerMinute) {
        const recent = await this.prisma.integrationDelivery.count({
          where: { integrationId, lastAttemptAt: { gt: new Date(Date.now() - 60_000) } },
        });
        if (recent >= integration.ratePerMinute) return; // the next poll carries on
      }
      const [claimed] = await this.prisma.$queryRaw<{ id: string }[]>`
        UPDATE "IntegrationDelivery" SET "status" = 'SENDING', "attempts" = "attempts" + 1, "lastAttemptAt" = now()
        WHERE "id" = (
          SELECT "id" FROM "IntegrationDelivery"
          WHERE "integrationId" = ${integrationId}::uuid AND "status" IN ('QUEUED', 'RETRYING') AND "nextAttemptAt" <= now()
          ORDER BY "createdAt" LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING "id"`;
      if (!claimed) return;
      await this.deliver(claimed.id, integration);
    }
  }

  private async deliver(id: string, integration: Integration) {
    const d = await this.prisma.integrationDelivery.findUniqueOrThrow({ where: { id } });
    let request: BuiltRequest;
    try {
      request = buildRequest(integration, d.context as Record<string, unknown>, d.id);
    } catch (e) {
      const error = e instanceof TemplateError ? e.message : `Could not prepare the request: ${(e as Error).message}`;
      await this.prisma.integrationDelivery.update({ where: { id }, data: { status: 'FAILED', error, finishedAt: new Date() } });
      return;
    }
    const result = await attempt(request, integration.timeoutSeconds, integration.successText);
    const again = !result.ok && result.retry && d.attempts <= integration.maxRetries;
    await this.prisma.integrationDelivery.update({
      where: { id },
      data: {
        ...logFields(request.safe, result),
        status: result.ok ? 'SENT' : again ? 'RETRYING' : 'FAILED',
        nextAttemptAt: again
          ? new Date(Date.now() + Math.max(BACKOFF_MS[Math.min(d.attempts, BACKOFF_MS.length) - 1], result.retryAfterMs))
          : undefined,
        finishedAt: again ? null : new Date(),
      },
    });
  }
}

function matches(f: Filters, b: { storefrontId: string | null; source: string | null; status: string | null }) {
  const allowed = (list: string[] | undefined, value: string | null) => !list?.length || (value !== null && list.includes(value));
  return (
    allowed(f.storefrontIds, b.storefrontId) &&
    allowed(f.sources, b.source && sourceGroup(b.source as SaleSource)) &&
    allowed(f.statuses, b.status)
  );
}
