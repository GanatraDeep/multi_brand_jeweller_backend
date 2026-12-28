import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';

/** Addresses that are not on the public internet; integrations must never reach the server's own network. */
const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  blocked.addSubnet(net, bits, 'ipv6');

export const isBlockedAddress = (ip: string) => blocked.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
const privateAllowed = () => process.env.ALLOW_PRIVATE_INTEGRATION_URLS === 'true';

export interface OutgoingRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface HttpAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
  durationMs: number;
}

/** `maybeSent`: the request may have reached the other side, so sending it again could do the thing twice. */
export class CallError extends Error {
  constructor(
    message: string,
    readonly maybeSent: boolean,
    readonly durationMs = 0,
  ) {
    super(message);
  }
}

const MAX_ANSWER = 100_000;
const CONNECT_ERRORS: Record<string, string> = {
  ECONNREFUSED: 'The server refused the connection',
  ENOTFOUND: 'That address does not exist',
  EAI_AGAIN: 'The address could not be looked up',
  EHOSTUNREACH: 'The server cannot be reached',
  ENETUNREACH: 'The server cannot be reached',
};

/** Checks an address before it is saved or called. Returns a message, or null when it is fine. */
export function urlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `"${raw.slice(0, 200)}" is not a full address. Start with https://`;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'Only http and https addresses can be called';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!privateAllowed() && ((isIP(host) && isBlockedAddress(host)) || /(^|\.)localhost$/i.test(host)))
    return 'That address is on a private network';
  return null;
}

/** Makes one call. Redirects are not followed; the resolved address is checked at connect time. */
export function call(req: OutgoingRequest, timeoutMs: number): Promise<HttpAnswer> {
  const problem = urlProblem(req.url);
  if (problem) return Promise.reject(new CallError(problem, false));
  const url = new URL(req.url);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let connected = false;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const fail = (message: string, maybeSent: boolean) => finish(() => reject(new CallError(message, maybeSent, Date.now() - started)));

    let r: http.ClientRequest;
    const timer = setTimeout(() => {
      fail(`No answer within ${Math.round(timeoutMs / 1000)} seconds`, connected);
      r?.destroy();
    }, timeoutMs);
    try {
      r = (url.protocol === 'https:' ? https : http).request(url, {
        method: req.method,
        headers: { ...req.headers, ...(req.body !== undefined && { 'content-length': String(Buffer.byteLength(req.body)) }) },
        agent: false,
        lookup: (host, opts, cb) =>
          dnsLookup(host, { ...opts, all: true }, (err, found) => {
            if (err) return cb(err, '', 0);
            const bad = !privateAllowed() && found.some((a) => isBlockedAddress(a.address));
            if (bad) return cb(new Error('That address is on a private network'), '', 0);
            if (opts.all) return (cb as unknown as (e: null, a: typeof found) => void)(null, found);
            cb(null, found[0].address, found[0].family);
          }),
      });
    } catch (e) {
      fail((e as Error).message, false);
      return;
    }
    r.on('socket', (s) => s.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => (connected = true)));
    r.on('error', (e: NodeJS.ErrnoException) => fail(CONNECT_ERRORS[e.code ?? ''] ?? e.message, connected));
    r.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const done = () =>
        finish(() =>
          resolve({
            status: res.statusCode ?? 0,
            headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : (v ?? '')])),
            body: Buffer.concat(chunks).subarray(0, MAX_ANSWER).toString('utf8'),
            durationMs: Date.now() - started,
          }),
        );
      res.on('data', (c: Buffer) => {
        chunks.push(c);
        size += c.length;
        if (size > MAX_ANSWER) {
          done();
          r.destroy();
        }
      });
      res.on('end', done);
      res.on('error', (e) => fail(e.message, true));
    });
    r.end(req.body);
  });
}
