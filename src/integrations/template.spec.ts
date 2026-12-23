import { describe, expect, it } from 'vitest';
import { pathsIn, render, TemplateError } from './template';

const ctx = {
  customer: { name: 'O"Neil \\ Sons\nSurat', phone: '919812345678' },
  order: {
    number: 'SO-1',
    total: 125000.5,
    due: 0,
    items: [
      { sku: 'RG001', qty: 2 },
      { sku: 'RG002', qty: 5 },
      { sku: 'RG003', qty: 1 },
    ],
  },
};

describe('integration templates', () => {
  it('escapes values for where they stand in JSON', () => {
    const out = render('{"to":"{{customer.phone}}","name":"{{customer.name}}","total":{{order.total}},"none":{{order.nope}}}', ctx, 'json');
    expect(JSON.parse(out)).toEqual({ to: '919812345678', name: 'O"Neil \\ Sons\nSurat', total: 125000.5, none: null });
  });

  it('repeats lists with a limit and a separator', () => {
    const src = '[{{#each order.items limit=2 join=","}}{"sku":"{{sku}}","n":{{@number}},"order":"{{order.number}}"}{{/each}}]';
    expect(JSON.parse(render(src, ctx, 'json'))).toEqual([
      { sku: 'RG001', n: 1, order: 'SO-1' },
      { sku: 'RG002', n: 2, order: 'SO-1' },
    ]);
    expect(JSON.parse(render('{"items":{{order.items | json}}}', ctx, 'json')).items).toHaveLength(3);
  });

  it('formats with filters, conditions and defaults', () => {
    expect(render('{{order.total | money}}', ctx)).toBe('₹1,25,000.50');
    expect(render('{{#if order.due}}due{{else}}paid{{/if}}{{#unless order.due}}!{{/unless}}', ctx)).toBe('paid!');
    expect(render('{{brand.name | default:"Shop | Co"}}', ctx)).toBe('Shop | Co');
    expect(render('{{customer.name | oneline}}', ctx)).toBe('O"Neil \\ Sons Surat');
  });

  it('keeps values from changing a URL or adding headers', () => {
    expect(render('{{base}}/x?n={{q}}', { base: 'https://a.test', q: 'a&b=c/d' }, 'url')).toBe('https://a.test/x?n=a%26b%3Dc%2Fd');
    expect(render('{{v}}', { v: 'a\r\nX-Evil: 1' }, 'header')).toBe('a X-Evil: 1');
  });

  it('reports missing values and never reads inherited ones', () => {
    const missing = new Set<string>();
    expect(render('{{order.nope}}{{constructor.name}}', ctx, 'text', missing)).toBe('');
    expect([...missing]).toEqual(['order.nope', 'constructor.name']);
  });

  it('explains mistakes', () => {
    expect(() => render('{{#each order.items}}x', ctx)).toThrow(TemplateError);
    expect(() => render('{{order.total | nope}}', ctx)).toThrow('Unknown filter');
    expect(() => render('{{/if}}', ctx)).toThrow('no matching start');
  });

  it('lists the paths a template reads', () => {
    expect(pathsIn('{{#each order.items}}{{sku}}{{/each}}{{file.url}}')).toEqual(['order.items', 'sku', 'file.url']);
  });
});
