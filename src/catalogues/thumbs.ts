import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import sharp from 'sharp';
import { MAX_UPLOAD_BYTES, uploadDir } from '../media/media.service';
import { fetchPublicImage } from '../media/safe-fetch';

/** Enough for a sharp photo on a phone and at print size in the PDF, at about 15-25 KB each. */
const SIDE = 420;
const QUALITY = 70;

/** A photo stored by us: read it from disk instead of downloading it from ourselves. */
async function readOwn(url: string): Promise<Buffer | null> {
  const path = /\/media\/([^?#]+)/.exec(url)?.[1];
  if (!path) return null;
  const root = normalize(uploadDir() + sep);
  let file: string;
  try {
    file = normalize(join(root, decodeURIComponent(path)));
  } catch {
    return null;
  }
  if (!file.startsWith(root)) return null;
  return readFile(file).catch(() => null);
}

/** A picture's bytes, from our own disk when it is ours. */
export const readImage = async (url: string) => (await readOwn(url)) ?? (await fetchPublicImage(url, MAX_UPLOAD_BYTES));

export interface Thumb {
  /** Below the upload folder, e.g. thumbs/ab/ab12….jpg */
  path: string;
  bytes: number;
}

/** Makes (once) a small JPEG of a product photo, shared by every catalogue. Null when the photo can't be read. */
export async function thumbFor(url: string): Promise<Thumb | null> {
  const hash = createHash('sha1').update(url).digest('hex');
  const path = `thumbs/${hash.slice(0, 2)}/${hash}.jpg`;
  const file = join(uploadDir(), path);
  const existing = await stat(file).catch(() => null);
  if (existing?.size) return { path, bytes: existing.size };
  try {
    const input = await readImage(url);
    const data = await sharp(input, { failOn: 'none', limitInputPixels: 268_000_000 })
      .rotate()
      .resize({ width: SIDE, height: SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: QUALITY, mozjpeg: true })
      .toBuffer();
    await mkdir(dirname(file), { recursive: true });
    // Written aside first, so two builds of the same photo never see half a file.
    const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    await writeFile(temp, data);
    await rename(temp, file);
    return { path, bytes: data.byteLength };
  } catch {
    return null;
  }
}
