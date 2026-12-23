/**
 * The small template language used in integration URLs, headers and payloads:
 *
 *   {{order.number}}                         a value
 *   {{order.total | money}}                  a value through a filter
 *   {{#each order.items limit=10 join=", "}}{{sku}}{{/each}}
 *   {{#if order.due}}…{{else}}…{{/if}}
 *
 * In JSON payloads values are escaped for where they stand: inside quotes they become text, outside quotes they
 * become a JSON value (number, list, null), so a customer called `O"Neil` can never break the payload.
 */
export type TemplateMode = 'text' | 'json' | 'url' | 'header';

export class TemplateError extends Error {}

interface Filter {
  name: string;
  arg?: string;
}
type Node =
  | { t: 'text'; text: string }
  | { t: 'value'; path: string; filters: Filter[] }
  | { t: 'each'; path: string; limit?: number; join?: string; body: Node[] }
  | { t: 'if'; path: string; not: boolean; body: Node[]; otherwise: Node[] };

const PATH = /^@?[\p{L}_][\p{L}\p{N}_-]*(\.[\p{L}\p{N}_-]+)*$/u;
const MAX_OUTPUT = 5_000_000;

const inr = (v: unknown) => `₹${Number(v ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const asDate = (v: unknown, opts: Intl.DateTimeFormatOptions) => {
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', ...opts });
};

/** Filters by name, each with a line of help shown in the admin. */
export const FILTERS: Record<string, { help: string; run: (v: unknown, arg?: string) => unknown }> = {
  money: { help: '₹1,250.00', run: inr },
  number: { help: 'A number instead of text', run: (v) => (Number.isFinite(Number(v)) ? Number(v) : null) },
  date: { help: '23 Dec 2026', run: (v) => asDate(v, { day: 'numeric', month: 'short', year: 'numeric' }) },
  datetime: {
    help: '23 Dec 2026, 4:30 pm',
    run: (v) => asDate(v, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }),
  },
  upper: { help: 'CAPITALS', run: (v) => String(v ?? '').toUpperCase() },
  lower: { help: 'small letters', run: (v) => String(v ?? '').toLowerCase() },
  digits: { help: 'Only the digits', run: (v) => String(v ?? '').replace(/\D/g, '') },
  truncate: { help: 'Cut to a length: truncate:60', run: (v, n) => [...String(v ?? '')].slice(0, Number(n) || 100).join('') },
  oneline: {
    help: 'Line breaks removed, needed in WhatsApp template texts',
    run: (v) =>
      String(v ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
  },
  default: { help: 'Used when empty: default:"Customer"', run: (v, d) => (v === undefined || v === null || v === '' ? (d ?? '') : v) },
  json: { help: 'The whole value as JSON', run: (v) => v },
};

const unquote = (s: string) => {
  const q = s.trim();
  if (!/^".*"$/s.test(q)) return q;
  try {
    return JSON.parse(q) as string;
  } catch {
    throw new TemplateError(`Check the quotes in ${q}`);
  }
};

/** A payload that is itself valid JSON writes a filter's quotes as `\"`: `default:\"there\"` means `default:"there"`. */
const unescapeQuotes = (tag: string) => (/(^|[^\\])"/.test(tag) ? tag : tag.replaceAll('\\"', '"'));

/** Splits on `|` outside double quotes. */
const splitPipes = (s: string) => s.match(/(?:"(?:\\.|[^"\\])*"|[^|"])+/g) ?? [];

function checkPath(path: string) {
  if (path !== 'this' && !PATH.test(path)) throw new TemplateError(`"{{${path}}}" is not a valid placeholder`);
  return path;
}

export function parseTemplate(source: string): Node[] {
  const root: Node[] = [];
  const stack: { tag: 'each' | 'if'; into: Node[]; node: Node }[] = [];
  let into = root;
  let at = 0;
  for (const m of source.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    if (m.index > at) into.push({ t: 'text', text: source.slice(at, m.index) });
    at = m.index + m[0].length;
    const tag = unescapeQuotes(m[1].trim());
    if (tag.startsWith('#each ')) {
      const [, path, rest] = /^#each\s+(\S+)([\s\S]*)$/.exec(tag)!;
      const limit = /\blimit=(\d+)/.exec(rest)?.[1];
      const join = /\bjoin=("(?:\\.|[^"\\])*")/.exec(rest)?.[1];
      const node: Node = {
        t: 'each',
        path: checkPath(path),
        limit: limit ? Number(limit) : undefined,
        join: join ? unquote(join) : undefined,
        body: [],
      };
      into.push(node);
      stack.push({ tag: 'each', into, node });
      into = node.body;
    } else if (/^#(if|unless)\s/.test(tag)) {
      const [, kind, path] = /^#(if|unless)\s+(\S+)/.exec(tag)!;
      const node: Node = { t: 'if', path: checkPath(path), not: kind === 'unless', body: [], otherwise: [] };
      into.push(node);
      stack.push({ tag: 'if', into, node });
      into = node.body;
    } else if (tag === 'else') {
      const top = stack.at(-1);
      if (top?.node.t !== 'if') throw new TemplateError('{{else}} is only used inside {{#if}}');
      into = top.node.otherwise;
    } else if (tag.startsWith('/')) {
      const top = stack.pop();
      const name = tag.slice(1).trim();
      if (!top || (name !== top.tag && !(name === 'unless' && top.tag === 'if')))
        throw new TemplateError(`{{${tag}}} has no matching start`);
      into = top.into;
    } else {
      const [path, ...pipes] = splitPipes(tag);
      const filters = pipes.map((p): Filter => {
        const [, name, arg] = /^\s*([a-z]+)\s*(?::([\s\S]*))?$/.exec(p) ?? [];
        if (!name || !Object.hasOwn(FILTERS, name)) throw new TemplateError(`Unknown filter "${p.trim()}" in {{${tag}}}`);
        return { name, arg: arg === undefined ? undefined : unquote(arg) };
      });
      into.push({ t: 'value', path: checkPath((path ?? '').trim()), filters });
    }
  }
  if (stack.length) throw new TemplateError(`{{#${stack.at(-1)!.tag}}} is never closed with {{/${stack.at(-1)!.tag}}}`);
  if (at < source.length) into.push({ t: 'text', text: source.slice(at) });
  return root;
}

const own = (o: unknown, key: string): unknown =>
  o !== null && typeof o === 'object' && Object.hasOwn(o, key) ? (o as Record<string, unknown>)[key] : undefined;

/** Looks a path up in the innermost scope that has its first part. */
function lookup(scopes: unknown[], path: string): unknown {
  if (path === 'this') return scopes.at(-1);
  const [head, ...rest] = path.split('.');
  for (let i = scopes.length - 1; i >= 0; i--) {
    const found = own(scopes[i], head);
    if (found !== undefined) return rest.reduce(own, found);
  }
  return undefined;
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || v === false || v === 0 || (Array.isArray(v) && !v.length);
const plain = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

class Writer {
  out: string[] = [];
  private size = 0;
  private inString = false;
  private escaped = false;
  constructor(private readonly mode: TemplateMode) {}

  private push(s: string) {
    this.size += s.length;
    if (this.size > MAX_OUTPUT) throw new TemplateError('The payload is too large (over 5 MB)');
    this.out.push(s);
  }

  literal(text: string) {
    if (this.mode === 'json') {
      for (const c of text) {
        if (this.escaped) this.escaped = false;
        else if (this.inString && c === '\\') this.escaped = true;
        else if (c === '"') this.inString = !this.inString;
      }
    }
    this.push(text);
  }

  value(v: unknown) {
    if (this.mode === 'json') {
      this.push(this.inString ? JSON.stringify(plain(v)).slice(1, -1) : (JSON.stringify(v ?? null) ?? 'null'));
    } else if (this.mode === 'url') {
      // A whole address may come from one placeholder, e.g. {{vars.base_url}}/messages.
      this.push(this.size === 0 ? plain(v) : encodeURIComponent(plain(v)));
    } else if (this.mode === 'header') {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters must never reach a header
      this.push(plain(v).replace(/[\u0000-\u001f\u007f]+/g, ' '));
    } else this.push(plain(v));
  }
}

function write(nodes: Node[], scopes: unknown[], w: Writer, missing: Set<string>) {
  for (const n of nodes) {
    if (n.t === 'text') w.literal(n.text);
    else if (n.t === 'value') {
      let v = lookup(scopes, n.path);
      if (v === undefined && !n.filters.some((f) => f.name === 'default')) missing.add(n.path);
      for (const f of n.filters) v = FILTERS[f.name].run(v, f.arg);
      w.value(v);
    } else if (n.t === 'if') {
      write(isEmpty(lookup(scopes, n.path)) === n.not ? n.body : n.otherwise, scopes, w, missing);
    } else {
      const list = lookup(scopes, n.path);
      if (list === undefined) missing.add(n.path);
      const rows = Array.isArray(list) ? list.slice(0, n.limit) : [];
      rows.forEach((row, i) => {
        if (i && n.join) w.literal(n.join);
        const meta = { '@index': i, '@number': i + 1, '@first': i === 0, '@last': i === rows.length - 1 };
        write(n.body, [...scopes, meta, row], w, missing);
      });
    }
  }
}

/** Fills a template. `missing` collects placeholders that had no value, to warn about in the playground. */
export function render(source: string, context: unknown, mode: TemplateMode = 'text', missing = new Set<string>()): string {
  const w = new Writer(mode);
  write(parseTemplate(source), [context], w, missing);
  return w.out.join('');
}

/** Every path a template reads, loops included. */
export function pathsIn(source: string): string[] {
  const found = new Set<string>();
  const walk = (nodes: Node[]) => {
    for (const n of nodes) {
      if (n.t === 'text') continue;
      found.add(n.path);
      if (n.t === 'each') walk(n.body);
      if (n.t === 'if') {
        walk(n.body);
        walk(n.otherwise);
      }
    }
  };
  walk(parseTemplate(source));
  return [...found];
}
