import { createHmac } from 'node:crypto';
import type { Integration } from '../generated/prisma/client';
import { open } from '../mail/secret-box';
import { type OutgoingRequest, urlProblem } from './http-client';
import { pathsIn, render, TemplateError } from './template';

interface Pair {
  name: string;
  value: string;
}
interface Variable {
  name: string;
  value: string;
  secret: boolean;
}
/** Stored form: secret fields are sealed. */
export type StoredAuth =
  | { type: 'NONE' }
  | { type: 'BEARER'; token: string }
  | { type: 'BASIC'; username: string; password: string }
  | { type: 'API_KEY'; in: 'HEADER' | 'QUERY'; name: string; value: string };

/** The parts of an integration that shape a request; a draft from the playground has them too. */
export type RequestConfig = Pick<
  Integration,
  'method' | 'url' | 'auth' | 'headers' | 'query' | 'variables' | 'bodyType' | 'body' | 'formFields' | 'contentType' | 'signingSecretEnc'
>;

export interface BuiltRequest extends OutgoingRequest {
  /** The same request with every secret replaced by dots, for the log and the playground. */
  safe: { method: string; url: string; headers: Record<string, string>; body: string | null };
  missing: string[];
  mask: (text: string) => string;
}

const auth = (c: RequestConfig) => c.auth as unknown as StoredAuth;
const pairs = (v: unknown) => (v ?? []) as Pair[];

/** Every template of an integration, with where it is used for error messages. */
function templates(c: RequestConfig): [string, string][] {
  return [
    ['Address', c.url],
    ...pairs(c.headers).map((h): [string, string] => [`Header ${h.name}`, h.value]),
    ...pairs(c.query).map((h): [string, string] => [`Query ${h.name}`, h.value]),
    ...(c.bodyType === 'FORM' ? pairs(c.formFields).map((h): [string, string] => [`Field ${h.name}`, h.value]) : []),
    ...(c.bodyType === 'JSON' || c.bodyType === 'TEXT' ? [['Payload', c.body] as [string, string]] : []),
  ];
}

/** Throws when a template has a mistake. */
export function checkTemplates(c: RequestConfig) {
  for (const [where, source] of templates(c)) at(where, () => pathsIn(source));
}

/** Whether the request uses the PDF, so one call per PDF is needed. */
export const usesFile = (c: RequestConfig) => templates(c).some(([, source]) => pathsIn(source).some((p) => p.split('.')[0] === 'file'));
/** Whether the request lists the order's items; when it doesn't they are left out of the log. */
export const usesItems = (c: RequestConfig) =>
  templates(c).some(([, source]) => pathsIn(source).some((p) => p === 'order' || p === 'this' || p.startsWith('order.items')));

function at<T>(where: string, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof TemplateError) throw new TemplateError(`${where}: ${e.message}`);
    throw e;
  }
}

function jsonProblem(body: string, message: string) {
  const position = Number(/position (\d+)/.exec(message)?.[1] ?? Number.NaN);
  const near = Number.isFinite(position) ? ` near ${JSON.stringify(body.slice(Math.max(0, position - 25), position + 15))}` : '';
  return `Payload: this is not valid JSON${near}. Put quotes around text placeholders, and check commas.`;
}

/** Turns an integration and an event's data into the exact request to send. */
export function buildRequest(c: RequestConfig, context: Record<string, unknown>, deliveryId: string): BuiltRequest {
  const missing = new Set<string>();
  const secrets = new Set<string>();
  const hide = (s: string) => {
    if (s.length >= 4) secrets.add(s);
    return s;
  };
  const variables = (c.variables ?? []) as unknown as Variable[];
  const vars = Object.fromEntries(variables.map((v) => [v.name, v.secret && v.value ? hide(open(v.value)) : v.value]));
  const ctx = { ...context, vars };
  const headers: Record<string, string> = { 'user-agent': 'Ratnakosh-Integrations/1.0', 'x-ratnakosh-delivery': deliveryId };
  const event = (context.event as { name?: string } | undefined)?.name;
  if (event) headers['x-ratnakosh-event'] = event;

  let raw = at('Address', () => render(c.url, ctx, 'url', missing)).trim();
  const query = new URLSearchParams();
  for (const q of pairs(c.query))
    query.append(
      q.name,
      at(`Query ${q.name}`, () => render(q.value, ctx, 'text', missing)),
    );

  const a = auth(c);
  // Credentials may themselves be placeholders, e.g. {{vars.access_token}}.
  const credential = (sealed: string) => hide(sealed ? at('Sign-in', () => render(open(sealed), ctx, 'header', missing)) : '');
  if (a.type === 'BEARER') headers.authorization = `Bearer ${credential(a.token)}`;
  if (a.type === 'BASIC')
    headers.authorization = `Basic ${hide(Buffer.from(`${render(a.username, ctx, 'text', missing)}:${credential(a.password)}`).toString('base64'))}`;
  if (a.type === 'API_KEY') {
    if (a.in === 'HEADER') headers[a.name.toLowerCase()] = credential(a.value);
    else query.append(a.name, credential(a.value));
  }

  let body: string | undefined;
  if (c.method !== 'GET' && c.bodyType !== 'NONE') {
    if (c.bodyType === 'FORM') {
      const form = new URLSearchParams();
      for (const f of pairs(c.formFields)) {
        // Some providers take a JSON text inside a form field.
        const mode = /^\s*(\[|\{(?!\{))/.test(f.value) ? 'json' : 'text';
        form.append(
          f.name,
          at(`Field ${f.name}`, () => render(f.value, ctx, mode, missing)),
        );
      }
      body = form.toString();
      headers['content-type'] = 'application/x-www-form-urlencoded';
    } else if (c.bodyType === 'JSON') {
      body = at('Payload', () => render(c.body, ctx, 'json', missing));
      try {
        JSON.parse(body);
      } catch (e) {
        throw new TemplateError(jsonProblem(body, (e as Error).message));
      }
      headers['content-type'] = 'application/json';
    } else {
      body = at('Payload', () => render(c.body, ctx, 'text', missing));
      headers['content-type'] = c.contentType || 'text/plain; charset=utf-8';
    }
  }
  for (const h of pairs(c.headers)) headers[h.name.toLowerCase()] = at(`Header ${h.name}`, () => render(h.value, ctx, 'header', missing));
  if (c.signingSecretEnc) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', hide(open(c.signingSecretEnc)))
      .update(`${timestamp}.${body ?? ''}`)
      .digest('hex');
    headers['x-ratnakosh-timestamp'] = timestamp;
    headers['x-ratnakosh-signature'] = `sha256=${signature}`;
  }

  const extra = query.toString();
  if (extra) {
    const [base, hash] = raw.split('#');
    raw = `${base}${base.includes('?') ? '&' : '?'}${extra}${hash ? `#${hash}` : ''}`;
  }
  const problem = urlProblem(raw);

  // A secret may appear as typed, URL-encoded or escaped inside JSON.
  const forms = [...secrets]
    .flatMap((s) => [s, encodeURIComponent(s), new URLSearchParams({ s }).toString().slice(2), JSON.stringify(s).slice(1, -1)])
    .sort((x, y) => y.length - x.length);
  const mask = (t: string) => forms.reduce((out, s) => out.split(s).join('••••••'), t);
  if (problem) throw new TemplateError(`Address: ${mask(problem)}`);
  return {
    method: c.method,
    url: raw,
    headers,
    body,
    safe: {
      method: c.method,
      url: mask(raw),
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, mask(v)])),
      body: body === undefined ? null : mask(body),
    },
    missing: [...missing],
    mask,
  };
}
