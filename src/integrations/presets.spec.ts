import { describe, expect, it } from 'vitest';
import { type EventName, sampleContext } from './events';
import { integrationSchema } from './integration.schemas';
import { PRESETS } from './presets';
import { buildRequest, checkTemplates, type RequestConfig } from './request-builder';

/** What the editor sends once the blanks are filled in. Sign-in is stored encrypted, so it is left out here. */
const filled = (preset: (typeof PRESETS)[number]) => {
  const { name, url, ...rest } = preset.config;
  return integrationSchema.parse({
    ...rest,
    name: name || preset.name,
    url: !url || url === 'https://' ? 'https://example.com' : url,
    auth: { type: 'NONE' },
    variables: rest.variables?.map((v) => ({ ...v, value: v.value || 'x', secret: false })),
  }) as unknown as RequestConfig;
};

describe('presets', () => {
  it.each(PRESETS.map((p) => [p.key, p] as const))('%s can be saved and sends a valid request', (_key, preset) => {
    const config = filled(preset);
    expect(() => checkTemplates(config)).not.toThrow();
    const context = sampleContext((preset.config.events?.[0] as EventName | undefined) ?? 'catalogue.send') as Record<string, unknown>;
    const request = buildRequest(config, context, 'delivery-1');
    if (config.bodyType === 'JSON') expect(() => JSON.parse(String(request.body))).not.toThrow();
    expect(String(request.body)).not.toContain('{{');
  });

  it('greets a customer without a name', () => {
    const config = filled(PRESETS.find((p) => p.key === 'whatsapp-template')!);
    const request = buildRequest(config, { customer: { phone: '919812345678', name: '' } }, 'delivery-1');
    expect(JSON.parse(String(request.body)).template.components[1].parameters[0].text).toBe('there');
  });
});
