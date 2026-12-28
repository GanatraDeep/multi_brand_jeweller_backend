import { afterEach, describe, expect, it, vi } from 'vitest';
import { storefrontBase, whatsappNumber } from './links';

afterEach(() => vi.unstubAllEnvs());

describe('whatsappNumber', () => {
  it('adds the country code to local numbers only', () => {
    expect(whatsappNumber('98250 12345')).toBe('919825012345');
    expect(whatsappNumber('098250-12345')).toBe('919825012345');
    expect(whatsappNumber('+91 98250 12345')).toBe('919825012345');
    expect(whatsappNumber('919825012345')).toBe('919825012345');
    expect(whatsappNumber('+971 50 123 4567')).toBe('971501234567');
    expect(whatsappNumber('12345')).toBeNull();
    expect(whatsappNumber('')).toBeNull();
  });
});

describe('storefrontBase', () => {
  const domains = [
    { hostname: 'fezy.localhost', isPrimary: true },
    { hostname: 'fezy.example', isPrimary: false },
  ];
  it('prefers a real domain, and never gives customers a localhost link in production', () => {
    expect(storefrontBase(domains)).toBe('https://fezy.example');
    expect(storefrontBase(domains.slice(0, 1))).toBe('http://fezy.localhost:3001');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MEDIA_PUBLIC_URL', 'https://api.example.com');
    expect(storefrontBase(domains.slice(0, 1))).toBeNull();
  });
});
