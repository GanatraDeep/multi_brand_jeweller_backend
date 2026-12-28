import { z } from 'zod';
import { EVENT_NAMES } from './events';

/** A secret in a form: a new value, or left out to keep the saved one. */
const secret = z.string().max(5000).optional();

export const authSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('NONE') }),
  z.object({ type: z.literal('BEARER'), token: secret }),
  z.object({ type: z.literal('BASIC'), username: z.string().max(500), password: secret }),
  z.object({ type: z.literal('API_KEY'), in: z.enum(['HEADER', 'QUERY']), name: z.string().trim().min(1).max(100), value: secret }),
]);

const pair = z.object({ name: z.string().trim().min(1).max(200), value: z.string().max(20_000) });
/** Set by the HTTP client itself, or able to change what the request is. */
const FORBIDDEN = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'keep-alive',
]);
const header = pair.extend({
  name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, 'Header names use letters, digits and dashes')
    .refine((n) => !FORBIDDEN.has(n.toLowerCase()), 'This header is set automatically'),
});

export const integrationSchema = z.object({
  name: z.string().trim().min(1).max(80),
  preset: z.string().max(40).default('custom'),
  isActive: z.boolean().default(false),
  events: z.array(z.enum(EVENT_NAMES)).max(EVENT_NAMES.length).default([]),
  filters: z
    .object({
      storefrontIds: z.array(z.uuid()).max(100).default([]),
      sources: z.array(z.string().max(40)).max(20).default([]),
      statuses: z.array(z.string().max(40)).max(20).default([]),
    })
    .default({ storefrontIds: [], sources: [], statuses: [] }),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
  url: z.string().trim().min(1).max(4000),
  auth: authSchema.default({ type: 'NONE' }),
  headers: z.array(header).max(50).default([]),
  query: z.array(pair).max(50).default([]),
  variables: z
    .array(
      z.object({
        name: z
          .string()
          .trim()
          .regex(/^[A-Za-z_][A-Za-z0-9_]{0,59}$/, 'Use letters, digits and _'),
        value: z.string().max(5000).optional(),
        secret: z.boolean().default(false),
      }),
    )
    .max(50)
    .refine((v) => new Set(v.map((x) => x.name)).size === v.length, 'Two variables have the same name')
    .default([]),
  bodyType: z.enum(['JSON', 'FORM', 'TEXT', 'NONE']).default('JSON'),
  body: z.string().max(100_000).default(''),
  formFields: z.array(pair).max(100).default([]),
  /** For TEXT bodies, e.g. application/xml. */
  contentType: z
    .string()
    .trim()
    .max(100)
    .regex(/^[\w.+-]+\/[\w.+-]+(\s*;\s*[\w-]+=[\w.-]+)*$/, 'e.g. application/xml')
    .nullable()
    .optional(),
  /** Signs each request (HMAC-SHA256). null removes it, left out keeps it. */
  signingSecret: z.string().min(8).max(500).nullable().optional(),
  successText: z.string().trim().max(200).nullable().optional(),
  timeoutSeconds: z.number().int().min(1).max(60).default(20),
  maxRetries: z.number().int().min(0).max(8).default(4),
  ratePerMinute: z.number().int().min(1).max(6000).nullable().optional(),
});
export type IntegrationInput = z.infer<typeof integrationSchema>;

export const playgroundSchema = z.object({
  integration: integrationSchema,
  /** The saved integration being edited, so unchanged secrets can be used. */
  integrationId: z.uuid().optional(),
  event: z.enum(EVENT_NAMES),
  context: z.record(z.string(), z.unknown()),
});

export const deliveryQuerySchema = z.object({
  integrationId: z.uuid().optional(),
  status: z.enum(['QUEUED', 'SENDING', 'RETRYING', 'SENT', 'FAILED', 'CANCELLED']).optional(),
  event: z.enum(EVENT_NAMES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const sampleQuerySchema = z.object({
  event: z.enum(EVENT_NAMES),
  /** Fill with the latest real order, purchase… instead of made-up data. */
  real: z.stringbool().optional(),
});
