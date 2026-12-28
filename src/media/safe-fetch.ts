import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { BadRequestException } from '@nestjs/common';

const MAX_REDIRECTS = 3;

/** True for loopback, private, link-local, CGNAT and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::') return true;
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

async function assertPublicHost(url: URL) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BadRequestException('Only http and https image links are supported');
  if (process.env.ALLOW_PRIVATE_MEDIA_URLS === 'true') return;
  const addresses = await lookup(url.hostname, { all: true }).catch(() => {
    throw new BadRequestException(`Could not find ${url.hostname}`);
  });
  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new BadRequestException('That link points to a private network address');
  }
}

/**
 * Downloads a public image. Refuses private-network targets (so the server can't be
 * used to reach internal services), follows at most 3 redirects, and stops at maxBytes.
 */
export async function fetchPublicImage(raw: string, maxBytes: number): Promise<Buffer> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestException('That is not a valid link');
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(url);
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; image-import/1.0)', accept: 'image/*,*/*;q=0.5' },
    }).catch((e: Error) => {
      throw new BadRequestException(`Could not download the image: ${e.message}`);
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location') as string, url);
      continue;
    }
    if (!res.ok || !res.body) throw new BadRequestException(`The link answered ${res.status}; is the image public?`);
    if (Number(res.headers.get('content-length') ?? 0) > maxBytes) throw new BadRequestException('The image is too large');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new BadRequestException('The image is too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new BadRequestException('Too many redirects');
}
