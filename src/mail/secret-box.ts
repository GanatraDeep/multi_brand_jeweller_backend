import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/** Key for secrets at rest: MAIL_SECRET if set, otherwise derived from JWT_SECRET. */
function key() {
  const source = process.env.MAIL_SECRET || process.env.JWT_SECRET;
  if (!source) throw new Error('MAIL_SECRET or JWT_SECRET must be set to store mail passwords');
  return createHash('sha256').update(`mail:${source}`).digest();
}

/** AES-256-GCM; output is iv.tag.ciphertext in base64url. */
export function seal(plain: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

export function open(sealed: string) {
  const [iv, tag, data] = sealed.split('.').map((p) => Buffer.from(p, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
