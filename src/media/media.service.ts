import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRequestException, Injectable } from '@nestjs/common';
import sharp from 'sharp';
import { fetchPublicImage } from './safe-fetch';

export const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
/** Longest side after resizing; plenty for zoomable product photos. */
const MAX_SIDE = 2000;
const WEBP_QUALITY = 80;

export const uploadDir = () => process.env.UPLOAD_DIR ?? join(process.cwd(), 'uploads');

export interface StoredImage {
  url: string;
  width: number;
  height: number;
  bytes: number;
  originalBytes: number;
}

@Injectable()
export class MediaService {
  /** Converts any common image (JPEG, PNG, HEIC, AVIF, GIF, TIFF, SVG, WebP) to a compressed WebP and stores it. */
  async store(input: Buffer, baseUrl: string): Promise<StoredImage> {
    let out: { data: Buffer; info: sharp.OutputInfo };
    try {
      out = await sharp(input, { failOn: 'none', limitInputPixels: 268_000_000 })
        .rotate() // apply the phone's EXIF orientation
        .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: WEBP_QUALITY, effort: 4, smartSubsample: true })
        .toBuffer({ resolveWithObject: true });
    } catch {
      throw new BadRequestException('That file is not an image we can read');
    }
    const now = new Date();
    const folder = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const name = `${randomUUID()}.webp`;
    await mkdir(join(uploadDir(), folder), { recursive: true });
    await writeFile(join(uploadDir(), folder, name), out.data);
    return {
      url: `${baseUrl.replace(/\/$/, '')}/media/${folder}/${name}`,
      width: out.info.width,
      height: out.info.height,
      bytes: out.data.byteLength,
      originalBytes: input.byteLength,
    };
  }

  async importUrl(url: string, baseUrl: string) {
    return this.store(await fetchPublicImage(url, MAX_UPLOAD_BYTES), baseUrl);
  }
}
