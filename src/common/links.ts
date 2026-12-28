/** Where outsiders reach this API: MEDIA_PUBLIC_URL in production, this computer while developing. */
export const publicBase = () => (process.env.MEDIA_PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');

/** False on a developer's computer, where WhatsApp's servers can't open our links. */
export const linksArePublic = () => {
  const { protocol, hostname } = new URL(publicBase());
  return protocol === 'https:' && !/(^|\.)localhost$/.test(hostname) && hostname !== '127.0.0.1';
};

/**
 * A brand website's address: its main real domain, or name.localhost while developing.
 * Null when the brand has no domain customers could open.
 */
export function storefrontBase(domains: { hostname: string; isPrimary: boolean }[] | undefined): string | null {
  const ordered = [...(domains ?? [])].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
  const isLocal = (h: string) => /(^|\.)localhost(:|$)/.test(h);
  const real = ordered.find((d) => !isLocal(d.hostname));
  if (real) return `https://${real.hostname}`;
  if (process.env.NODE_ENV === 'production' && linksArePublic()) return null;
  const local = ordered.find((d) => isLocal(d.hostname));
  if (!local) return null;
  return `http://${local.hostname}${local.hostname.includes(':') ? '' : ':3001'}`;
}

/**
 * A phone number as WhatsApp wants it: digits with the country code and no plus.
 * Ten-digit numbers (with or without a leading 0) get the default country code. Null when it can't be one.
 */
export function whatsappNumber(raw: string | null | undefined, countryCode = '91'): string | null {
  if (!raw) return null;
  const international = raw.trim().startsWith('+') || raw.trim().startsWith('00');
  let digits = raw.replace(/\D/g, '').replace(international ? /^00/ : /^0+/, '');
  if (!international && digits.length === 10) digits = countryCode + digits;
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}
