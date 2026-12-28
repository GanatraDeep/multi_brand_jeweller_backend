import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import sharp from 'sharp';
import { maintenance } from '../backup/maintenance';
import type { Prisma } from '../generated/prisma/client';
import type { CatalogueFile } from '../integrations/context';
import { recordEvent } from '../integrations/events';
import { uploadDir } from '../media/media.service';
import { PrismaService } from '../prisma/prisma.service';
import { type CatalogueItem, writeCataloguePdf } from './catalogue-pdf';
import { catalogueOptionsSchema, readCatalogueSettings } from './catalogue-settings';
import { CataloguesService } from './catalogues.service';
import { readImage, thumbFor } from './thumbs';

const POLL_MS = 2000;
/** A build that has not reported for this long was cut off, e.g. by a restart, and starts again. */
const STALE_MS = 3 * 60_000;
const PHOTOS_AT_ONCE = 4;
/** What a card adds to the PDF besides its photo. */
const CARD_BYTES = 1500;

/** Makes catalogue PDFs one at a time in the background, so a 2,000-item one never slows the rest of the app. */
@Injectable()
export class CatalogueBuilder implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CatalogueBuilder.name);
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  private stopped = false;
  private lastCleanUp = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogues: CataloguesService,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    this.timer.unref();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
  }

  /** A restore or wipeout replaces the data and photos a build reads, so it waits and starts over afterwards. */
  private get paused() {
    return this.stopped || maintenance.active;
  }

  /** Builds everything waiting. Calls while one is running join it. */
  tick() {
    this.running ??= this.work()
      .catch((e) => this.logger.error(`Catalogue queue: ${(e as Error).message}`))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async work() {
    if (this.paused) return;
    if (Date.now() - this.lastCleanUp > 6 * 3_600_000) {
      this.lastCleanUp = Date.now();
      await this.catalogues.cleanUp();
    }
    while (!this.paused) {
      const [next] = await this.prisma.$queryRaw<{ id: string }[]>`
        UPDATE "Catalogue" SET "status" = 'BUILDING', "progress" = 0, "startedAt" = now(), "updatedAt" = now()
        WHERE "id" = (
          SELECT "id" FROM "Catalogue"
          WHERE "status" = 'QUEUED' OR ("status" = 'BUILDING' AND "updatedAt" < now() - ${STALE_MS / 1000} * interval '1 second')
          ORDER BY "createdAt" LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING "id"`;
      if (!next) return;
      try {
        await this.build(next.id);
      } catch (e) {
        if (this.paused) {
          // Shutting down for a deploy, or data being replaced: it is picked up again afterwards.
          await this.prisma.catalogue.updateMany({ where: { id: next.id, status: 'BUILDING' }, data: { status: 'QUEUED' } });
          return;
        }
        this.logger.error(`Catalogue ${next.id} failed: ${(e as Error).stack}`);
        await this.prisma.catalogue.updateMany({
          where: { id: next.id, status: 'BUILDING' },
          data: { status: 'FAILED', error: (e as Error).message.slice(0, 500) },
        });
      }
    }
  }

  private async build(id: string) {
    const c = await this.prisma.catalogue.findUniqueOrThrow({ where: { id } });
    const [company, storefront, settings] = await Promise.all([
      this.prisma.company.findUniqueOrThrow({ where: { id: c.companyId } }),
      c.storefrontId ? this.prisma.storefront.findUnique({ where: { id: c.storefrontId } }) : null,
      readCatalogueSettings(this.prisma),
    ]);
    const items = c.items as unknown as CatalogueItem[];
    const sizes = await this.preparePhotos(id, items);

    const theme = (storefront?.theme ?? {}) as { logoUrl?: string; colors?: { primary?: string } };
    const color = /^#[0-9a-f]{6}$/i.test(theme.colors?.primary ?? '') ? theme.colors!.primary! : '#8f6d31';
    const logo = theme.logoUrl
      ? await logoPng(theme.logoUrl).catch(() => null) // a missing logo never stops a catalogue
      : null;
    const brand = storefront?.name ?? company.name;
    const parts = splitBySize(items, sizes, settings.maxFileMb * 1024 * 1024);
    const folder = `catalogues/${c.token}`;
    await rm(join(uploadDir(), folder), { recursive: true, force: true });
    await mkdir(join(uploadDir(), folder), { recursive: true });
    const totals = {
      items: items.length,
      pieces: items.reduce((s, i) => s + i.quantity, 0),
      amount: items.reduce((s, i) => s + i.quantity * (i.price ?? 0), 0),
    };
    const files: CatalogueFile[] = [];
    for (const [n, part] of parts.entries()) {
      if (this.paused) throw new Error('Stopped');
      const suffix = parts.length > 1 ? `-part-${n + 1}-of-${parts.length}` : '';
      const name = `${fileSafe(brand)}-${fileSafe(c.title)}${suffix}.pdf`;
      const path = `${folder}/${name}`;
      const pages = await writeCataloguePdf(join(uploadDir(), path), {
        title: c.title,
        brand,
        color,
        logo,
        contact: [company.phone, company.email].filter(Boolean).join('   ·   '),
        customerName: c.customerName,
        date: c.createdAt,
        options: catalogueOptionsSchema.parse(c.options),
        items: part,
        part: n + 1,
        parts: parts.length,
        totals,
      });
      const { size } = await stat(join(uploadDir(), path));
      files.push({ path, name, part: n + 1, parts: parts.length, pages, items: part.length, bytes: size });
      await this.prisma.catalogue.updateMany({ where: { id }, data: { updatedAt: new Date() } });
    }

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.catalogue.updateMany({
        where: { id, status: 'BUILDING' },
        data: {
          status: 'READY',
          progress: items.length,
          items: items as unknown as Prisma.InputJsonValue,
          files: files as unknown as Prisma.InputJsonValue,
          error: null,
        },
      });
      // Deleted while it was being made.
      if (!count) return rm(join(uploadDir(), folder), { recursive: true, force: true });
      await recordEvent(tx, 'catalogue.ready', { catalogueId: id });
      if (c.autoSend && c.customerPhone) await recordEvent(tx, 'catalogue.send', { catalogueId: id, phone: c.customerPhone });
    });
  }

  /** Makes the small photos a few at a time and returns their sizes, noting progress as it goes. */
  private async preparePhotos(id: string, items: CatalogueItem[]) {
    const sizes = new Array<number>(items.length).fill(0);
    let next = 0;
    let done = 0;
    let reported = Date.now();
    const worker = async () => {
      while (next < items.length) {
        if (this.paused) throw new Error('Stopped');
        const i = next++;
        const url = items[i].imageUrl;
        const thumb = url ? await thumbFor(url) : null;
        items[i].thumb = thumb?.path ?? null;
        sizes[i] = thumb?.bytes ?? 0;
        done++;
        if (Date.now() - reported > 1000) {
          reported = Date.now();
          await this.prisma.catalogue.updateMany({ where: { id }, data: { progress: done } });
        }
      }
    };
    await Promise.all(Array.from({ length: PHOTOS_AT_ONCE }, worker));
    return sizes;
  }
}

/** Splits items so that each PDF stays under the limit. */
export function splitBySize<T>(items: T[], sizes: number[], limit: number): T[][] {
  // Fonts, cover and page furniture, plus a margin for the estimate.
  const room = limit * 0.95 - 500_000;
  const parts: T[][] = [[]];
  let size = 0;
  items.forEach((item, i) => {
    const bytes = sizes[i] + CARD_BYTES;
    if (size + bytes > room && parts.at(-1)!.length) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1)!.push(item);
    size += bytes;
  });
  return parts;
}

const fileSafe = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50) || 'Catalogue';

/** The brand's logo as PNG, keeping its transparency. */
async function logoPng(url: string) {
  const input = await readImage(url);
  return sharp(input).resize({ width: 500, height: 300, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
}
