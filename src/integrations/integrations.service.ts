import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { z } from 'zod';
import { linksArePublic } from '../common/links';
import { paginate } from '../common/pagination';
import type { Integration, Prisma } from '../generated/prisma/client';
import { seal } from '../mail/secret-box';
import { PrismaService } from '../prisma/prisma.service';
import { buildContext } from './context';
import { type EventName, type EventPayload, EVENTS, sampleContext } from './events';
import { call, CallError, urlProblem } from './http-client';
import type { deliveryQuerySchema, IntegrationInput, playgroundSchema } from './integration.schemas';
import { buildRequest, checkTemplates, type RequestConfig, type StoredAuth } from './request-builder';
import { TemplateError } from './template';

type StoredVariable = { name: string; value: string; secret: boolean };

const variablesOf = (i: Pick<Integration, 'variables'> | null | undefined) => (i?.variables ?? []) as unknown as StoredVariable[];
const sealed = (value: string | undefined, saved: string | undefined) => (value === undefined ? (saved ?? '') : value ? seal(value) : '');

/** Form input → stored row, encrypting secrets and keeping saved ones that were left out. */
function toStored(input: IntegrationInput, saved: Integration | null) {
  const { auth, variables, signingSecret, filters, headers, query, formFields, ...rest } = input;
  const old = (saved?.auth ?? { type: 'NONE' }) as unknown as StoredAuth;
  let storedAuth: StoredAuth;
  if (auth.type === 'BEARER') storedAuth = { type: 'BEARER', token: sealed(auth.token, old.type === 'BEARER' ? old.token : undefined) };
  else if (auth.type === 'BASIC')
    storedAuth = { ...auth, password: sealed(auth.password, old.type === 'BASIC' ? old.password : undefined) };
  else if (auth.type === 'API_KEY') storedAuth = { ...auth, value: sealed(auth.value, old.type === 'API_KEY' ? old.value : undefined) };
  else storedAuth = { type: 'NONE' };

  const oldVars = new Map(variablesOf(saved).map((v) => [v.name, v]));
  const storedVars = variables.map((v): StoredVariable => {
    const before = oldVars.get(v.name);
    if (v.secret) return { name: v.name, secret: true, value: sealed(v.value, before?.secret ? before.value : undefined) };
    // A saved secret made visible starts empty instead of being shown.
    return { name: v.name, secret: false, value: v.value ?? (before && !before.secret ? before.value : '') };
  });
  const json = (v: unknown) => v as Prisma.InputJsonValue;
  return {
    ...rest,
    contentType: rest.contentType ?? null,
    successText: rest.successText || null,
    ratePerMinute: rest.ratePerMinute ?? null,
    auth: json(storedAuth),
    variables: json(storedVars),
    filters: json(filters),
    headers: json(headers),
    query: json(query),
    formFields: json(formFields),
    signingSecretEnc: signingSecret === undefined ? (saved?.signingSecretEnc ?? null) : signingSecret ? seal(signingSecret) : null,
  };
}

/** Never sends a secret back, only whether one is saved. */
function view({ signingSecretEnc, auth, variables, ...i }: Integration) {
  const a = auth as unknown as StoredAuth;
  const safeAuth =
    a.type === 'BEARER'
      ? { type: a.type, hasSecret: !!a.token }
      : a.type === 'BASIC'
        ? { type: a.type, username: a.username, hasSecret: !!a.password }
        : a.type === 'API_KEY'
          ? { type: a.type, in: a.in, name: a.name, hasSecret: !!a.value }
          : { type: 'NONE' };
  return {
    ...i,
    auth: safeAuth,
    variables: (variables as unknown as StoredVariable[]).map((v) =>
      v.secret ? { name: v.name, secret: true, hasValue: !!v.value } : { ...v, hasValue: !!v.value },
    ),
    hasSigningSecret: !!signingSecretEnc,
  };
}

const asBadRequest = (e: unknown) => (e instanceof TemplateError ? new BadRequestException(e.message) : e);

function check(config: RequestConfig) {
  try {
    checkTemplates(config);
  } catch (e) {
    throw asBadRequest(e);
  }
  const problem = config.url.includes('{{') ? null : urlProblem(config.url);
  if (problem) throw new BadRequestException(`Address: ${problem}`);
}

@Injectable()
export class IntegrationsService {
  constructor(private readonly prisma: PrismaService) {}

  async list() {
    const since = new Date(Date.now() - 7 * 86_400_000);
    const [rows, counts, last] = await Promise.all([
      this.prisma.integration.findMany({ orderBy: { createdAt: 'asc' } }),
      this.prisma.integrationDelivery.groupBy({
        by: ['integrationId', 'status'],
        where: { createdAt: { gte: since } },
        _count: { _all: true },
      }),
      this.prisma.integrationDelivery.findMany({
        distinct: ['integrationId'],
        orderBy: { createdAt: 'desc' },
        select: { integrationId: true, status: true, createdAt: true, error: true },
      }),
    ]);
    const count = (id: string, statuses: string[]) =>
      counts.filter((c) => c.integrationId === id && statuses.includes(c.status)).reduce((s, c) => s + c._count._all, 0);
    return {
      items: rows.map((r) => ({
        ...view(r),
        week: { sent: count(r.id, ['SENT']), failed: count(r.id, ['FAILED']), waiting: count(r.id, ['QUEUED', 'SENDING', 'RETRYING']) },
        lastDelivery: last.find((l) => l.integrationId === r.id) ?? null,
      })),
      linksArePublic: linksArePublic(),
    };
  }

  private async find(id: string) {
    const row = await this.prisma.integration.findUnique({ where: { id } });
    if (!row) throw new NotFoundException();
    return row;
  }

  async get(id: string) {
    return view(await this.find(id));
  }

  async create(input: IntegrationInput) {
    const data = toStored(input, null);
    check(data as RequestConfig);
    return view(await this.prisma.integration.create({ data }));
  }

  async update(id: string, input: IntegrationInput) {
    const data = toStored(input, await this.find(id));
    check(data as RequestConfig);
    const row = await this.prisma.integration.update({ where: { id }, data });
    if (!row.isActive) await this.cancelWaiting(id);
    return view(row);
  }

  async setActive(id: string, isActive: boolean) {
    const row = await this.find(id);
    if (isActive) check(row);
    const saved = await this.prisma.integration.update({ where: { id }, data: { isActive } });
    if (!isActive) await this.cancelWaiting(id);
    return view(saved);
  }

  /** Turning an integration off drops what is waiting, so nothing old goes out when it is turned on again. */
  private cancelWaiting(integrationId: string) {
    return this.prisma.integrationDelivery.updateMany({
      where: { integrationId, status: { in: ['QUEUED', 'RETRYING'] } },
      data: { status: 'CANCELLED', error: 'The integration was turned off', finishedAt: new Date() },
    });
  }

  async remove(id: string) {
    await this.find(id);
    await this.prisma.integration.delete({ where: { id } });
  }

  // ───── Playground ─────

  /** Data to try an integration with. Phone and email are left empty so a test never reaches a real customer. */
  async sample(event: EventName, real: boolean) {
    const context = real ? await this.latest(event) : null;
    if (!context) return { real: false, context: sampleContext(event) };
    for (const who of ['customer', 'supplier']) {
      const p = context[who] as Record<string, unknown> | undefined;
      if (p) Object.assign(p, { phone: '', phoneLocal: '', email: '' });
    }
    return { real: true, context };
  }

  private async latest(event: EventName) {
    const newest = { orderBy: { createdAt: 'desc' }, select: { id: true } } as const;
    let payload: EventPayload | null = null;
    if (event === 'payment.reminder') {
      // Reminders carry their own dues; the playground uses the sample.
      return null;
    } else if (event.startsWith('catalogue.')) {
      const c = await this.prisma.catalogue.findFirst({ ...newest, where: { status: 'READY', NOT: { files: { equals: [] } } } });
      payload = c && { catalogueId: c.id };
    } else if (event.startsWith('access.')) {
      const a = await this.prisma.storeAccess.findFirst(newest);
      payload = a && { accessId: a.id };
    } else if (event.startsWith('order_request.')) {
      const r = await this.prisma.orderRequest.findFirst(newest);
      payload = r && { orderRequestId: r.id };
    } else if (event.startsWith('invoice.')) {
      const i = await this.prisma.invoice.findFirst(newest);
      payload = i && { invoiceId: i.id };
    } else if (event.startsWith('purchase.')) {
      const p = await this.prisma.purchase.findFirst(newest);
      payload = p && { purchaseId: p.id, ...(event === 'purchase.payment_made' && { payment: { amount: 1000, method: 'UPI' } }) };
    } else {
      const s = await this.prisma.sale.findFirst({
        ...newest,
        where: event === 'order.cancelled' ? { status: 'CANCELLED' } : { status: { not: 'CANCELLED' } },
      });
      payload = s && { saleId: s.id, ...(event === 'order.payment_received' && { payment: { amount: 1000, method: 'UPI' } }) };
    }
    if (!payload) return null;
    const built = await buildContext(this.prisma, { id: randomUUID(), type: event, createdAt: new Date() }, payload);
    return built?.context ?? null;
  }

  private async draft(body: z.infer<typeof playgroundSchema>) {
    const saved = body.integrationId ? await this.find(body.integrationId) : null;
    const config = toStored(body.integration, saved);
    const id = randomUUID();
    try {
      return { id, saved, request: buildRequest(config as RequestConfig, body.context, id) };
    } catch (e) {
      throw asBadRequest(e);
    }
  }

  /** The exact request an event would make, without sending it. */
  async preview(body: z.infer<typeof playgroundSchema>) {
    const { request } = await this.draft(body);
    return { request: request.safe, missing: request.missing };
  }

  /** Really sends the request once, with the data from the playground. */
  async test(body: z.infer<typeof playgroundSchema>) {
    const { id, saved, request } = await this.draft(body);
    const result = await attempt(request, body.integration.timeoutSeconds, body.integration.successText);
    if (saved)
      await this.prisma.integrationDelivery.create({
        data: {
          id,
          integrationId: saved.id,
          event: body.event,
          summary: 'Test from the playground',
          context: body.context as Prisma.InputJsonValue,
          status: result.ok ? 'SENT' : 'FAILED',
          attempts: 1,
          lastAttemptAt: new Date(),
          finishedAt: new Date(),
          ...logFields(request.safe, result),
        },
      });
    return { ok: result.ok, error: result.error, request: request.safe, missing: request.missing, response: result.response };
  }

  // ───── Delivery log ─────

  async deliveries(q: z.infer<typeof deliveryQuerySchema>) {
    const where: Prisma.IntegrationDeliveryWhereInput = { integrationId: q.integrationId, status: q.status, event: q.event };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.integrationDelivery.findMany({
        where,
        omit: { context: true, request: true, responseBody: true, responseHeaders: true },
        include: { integration: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'desc' },
        ...paginate(q.page, q.pageSize),
      }),
      this.prisma.integrationDelivery.count({ where }),
    ]);
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  async delivery(id: string) {
    const d = await this.prisma.integrationDelivery.findUnique({
      where: { id },
      include: { integration: { select: { id: true, name: true, isActive: true } } },
    });
    if (!d) throw new NotFoundException();
    return d;
  }

  /** Sends a finished delivery again with the integration as it is now, as a new entry in the log. */
  async resend(id: string) {
    const d = await this.delivery(id);
    if (['QUEUED', 'SENDING', 'RETRYING'].includes(d.status)) throw new ConflictException('This one is still being sent');
    if (!d.integration.isActive) throw new ConflictException('Turn the integration on first');
    const { id: newId } = await this.prisma.integrationDelivery.create({
      data: {
        integrationId: d.integrationId,
        event: d.event,
        refId: d.refId,
        summary: d.summary,
        context: d.context as Prisma.InputJsonValue,
      },
    });
    return this.delivery(newId);
  }

  async cancel(id: string) {
    const { count } = await this.prisma.integrationDelivery.updateMany({
      where: { id, status: { in: ['QUEUED', 'RETRYING'] } },
      data: { status: 'CANCELLED', error: 'Stopped by hand', finishedAt: new Date() },
    });
    if (!count) throw new ConflictException('Only a waiting delivery can be stopped');
    return this.delivery(id);
  }

  events() {
    return Object.entries(EVENTS).map(([name, e]) => ({
      name,
      label: e.label,
      description: e.description,
      sample: sampleContext(name as EventName),
    }));
  }
}

export interface AttemptResult {
  ok: boolean;
  error: string | null;
  /** Safe to send again: it surely was not acted on, or the server asked for another try. */
  retry: boolean;
  retryAfterMs: number;
  response: { status: number; headers: Record<string, string>; body: string; durationMs: number } | null;
  durationMs: number;
}

/** Makes one call and judges the answer. */
export async function attempt(
  request: ReturnType<typeof buildRequest>,
  timeoutSeconds: number,
  successText?: string | null,
): Promise<AttemptResult> {
  try {
    const raw = await call(request, timeoutSeconds * 1000);
    const response = { ...raw, body: request.mask(raw.body), headers: mapValues(raw.headers, request.mask) };
    const status = raw.status;
    const ok = status >= 200 && status < 300 && (!successText || raw.body.includes(successText));
    const after = Number(raw.headers['retry-after']);
    let error: string | null = null;
    if (!ok) {
      if (status >= 300 && status < 400) error = `Answered ${status}: moved to ${response.headers.location ?? 'another address'}`;
      else if (status < 300) error = `Answered ${status}, but without “${successText}”`;
      else error = `Answered ${status}${reasonIn(response.body)}`;
    }
    return {
      ok,
      error,
      retry: status === 408 || status === 429 || status >= 500,
      retryAfterMs: Number.isFinite(after) ? Math.min(after * 1000, 86_400_000) : 0,
      response,
      durationMs: raw.durationMs,
    };
  } catch (e) {
    if (!(e instanceof CallError)) throw e;
    const message = request.mask(e.message);
    return {
      ok: false,
      // Sending again after no answer could message a customer twice, so a person decides.
      error: e.maybeSent ? `${message}. It may still have gone through, so it was not sent again.` : message,
      retry: !e.maybeSent,
      retryAfterMs: 0,
      response: null,
      durationMs: e.durationMs,
    };
  }
}

const mapValues = (o: Record<string, string>, fn: (v: string) => string) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fn(v)]));

/** The API's own explanation, when its JSON has one in a usual place. */
function reasonIn(body: string) {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    const m = (typeof j.error === 'object' ? j.error?.message : j.error) ?? j.message;
    return typeof m === 'string' ? `: ${m.slice(0, 300)}` : '';
  } catch {
    return '';
  }
}

export const logFields = (safe: ReturnType<typeof buildRequest>['safe'], r: AttemptResult) => ({
  request: { ...safe, body: safe.body?.slice(0, 50_000) ?? null } as Prisma.InputJsonValue,
  responseStatus: r.response?.status ?? null,
  responseHeaders: (r.response?.headers ?? {}) as Prisma.InputJsonValue,
  // PostgreSQL text can't hold NUL characters.
  responseBody: r.response?.body.replaceAll('\u0000', '').slice(0, 20_000) ?? null,
  durationMs: r.durationMs,
  error: r.error,
});
