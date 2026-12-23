import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline as pipelineCb, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';

/**
 * The backup file: one gzip stream of lines, optionally encrypted with a password.
 *
 *   MAGIC (8 bytes) | encrypted? (1) | salt (16) | iv (12) | gzip data | AES-GCM tag (16, encrypted only)
 *
 * The first character of a line says what it is:
 *   H header JSON, T table JSON, R one row as JSON, F file JSON, D base64 piece of that file, E end JSON.
 * A file without its E line was cut short and is refused.
 */
const MAGIC = Buffer.from('RKBACK01');
const HEAD_BYTES = MAGIC.length + 1 + 16 + 12;
const TAG_BYTES = 16;
const MAX_LINE_BYTES = 256 * 1024 * 1024;
const NEWLINE = 0x0a;

export type LineType = 'H' | 'T' | 'R' | 'F' | 'D' | 'E';

export class BackupFileError extends Error {}

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, length: number, options: object) => Promise<Buffer>;
const deriveKey = (password: string, salt: Buffer) => scrypt(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export async function writeBackupFile(path: string, lines: AsyncIterable<string>, password: string | undefined, signal: AbortSignal) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const out = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  out.write(Buffer.concat([MAGIC, Buffer.from([password ? 1 : 0]), salt, iv]));
  const source = Readable.from(lines, { objectMode: true, highWaterMark: 64 });
  if (!password) {
    await pipeline(source, createGzip({ level: 6 }), out, { signal });
    return;
  }
  const cipher = createCipheriv('aes-256-gcm', await deriveKey(password, salt), iv);
  const encrypt = new Transform({
    transform: (chunk, _enc, done) => done(null, cipher.update(chunk)),
    flush(done) {
      this.push(cipher.final());
      this.push(cipher.getAuthTag());
      done();
    },
  });
  await pipeline(source, createGzip({ level: 6 }), encrypt, out, { signal });
}

/** Reads the unencrypted start of a file; throws when it is not one of our backups. */
export async function readBackupHead(path: string) {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const head = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(head, 0, HEAD_BYTES, 0);
    if (bytesRead < HEAD_BYTES || !head.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new BackupFileError('That is not a Ratnakosh backup file');
    }
    const encrypted = head[MAGIC.length] === 1;
    let tag: Buffer | undefined;
    if (encrypted) {
      if (size < HEAD_BYTES + TAG_BYTES) throw new BackupFileError('The backup file is incomplete');
      tag = Buffer.alloc(TAG_BYTES);
      await fh.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
    }
    return { size, encrypted, salt: head.subarray(MAGIC.length + 1, MAGIC.length + 17), iv: head.subarray(MAGIC.length + 17), tag };
  } finally {
    await fh.close();
  }
}

/**
 * Yields every line. The password and the file's integrity are only proven once this has run to the end,
 * so callers must finish a full pass before trusting what they read.
 */
export async function* readBackupLines(path: string, password?: string): AsyncGenerator<{ type: LineType; text: string }> {
  const head = await readBackupHead(path);
  if (head.encrypted && !password) throw new BackupFileError('This backup is protected: enter its password');

  const gunzip = createGunzip();
  let settle: (e?: Error | null) => void = () => {};
  const finished = new Promise<Error | null>((resolve) => {
    settle = (e) => resolve(e ?? null);
  });
  if (head.encrypted) {
    const decipher = createDecipheriv('aes-256-gcm', await deriveKey(password as string, head.salt), head.iv);
    decipher.setAuthTag(head.tag as Buffer);
    pipelineCb(createReadStream(path, { start: HEAD_BYTES, end: head.size - TAG_BYTES - 1 }), decipher, gunzip, (e) => settle(e));
  } else {
    pipelineCb(createReadStream(path, { start: HEAD_BYTES }), gunzip, (e) => settle(e));
  }

  try {
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      let from = 0;
      for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, from)) {
        const line = pending.length ? Buffer.concat([...pending, chunk.subarray(from, at)]) : chunk.subarray(from, at);
        pending = [];
        pendingBytes = 0;
        from = at + 1;
        if (line.length) yield { type: String.fromCharCode(line[0]) as LineType, text: line.toString('utf8', 1) };
      }
      if (from < chunk.length) {
        pending.push(chunk.subarray(from));
        pendingBytes += chunk.length - from;
        if (pendingBytes > MAX_LINE_BYTES) throw new BackupFileError('The backup file is damaged');
      }
    }
    const failure = await finished;
    if (failure) throw failure;
  } catch (e) {
    if (e instanceof BackupFileError) throw e;
    throw new BackupFileError(
      head.encrypted ? 'Wrong backup password, or the file is damaged' : 'The backup file is damaged or incomplete',
    );
  } finally {
    gunzip.destroy();
  }
}
