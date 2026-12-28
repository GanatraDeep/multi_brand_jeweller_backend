import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { type CompanyScopeValue, companyWhere } from '../common/decorators';
import { linksArePublic, whatsappNumber } from '../common/links';
import { discounted } from '../common/money';
import type { Prisma } from '../generated/prisma/client';
import { type CatalogueFile, catalogueStorefront, catalogueUrl, fileUrl } from '../integrations/context';
import { recordEvent } from '../integrations/events';
import { render } from '../integrations/template';
import { uploadDir } from '../media/media.service';
import { PrismaService } from '../prisma/prisma.service';
import { pickImages } from '../store/store-presenter';
import type { CatalogueItem } from './catalogue-pdf';
import { catalogueOptionsSchema, readCatalogueSettings } from './catalogue-settings';

export const MAX_ITEMS = 5000;

const phoneSchema = z.string().trim().max(30);
export const createCatalogueSchema = z
  .object({
    companyId: z.uuid().optional(),
    /** Make it from a saved order… */
    saleId: z.uuid().optional(),
    /** …or from the lines of an order still being taken. */
    items: z
      .array(z.object({ sku: z.string().trim().min(1), quantity: z.number().int().min(1).default(1), price: z.number().min(0).optional() }))
      .min(1)
      .max(MAX_ITEMS)
      .optional(),
    storefrontId: z.uuid().optional(),
    title: z.string().trim().min(1).max(120).optional(),
    customerName: z.string().trim().max(120).optional(),
    customerPhone: phoneSchema.optional(),
    message: z.string().trim().max(1000).optional(),
    options: catalogueOptionsSchema.partial().optional(),
  })
  .refine((b) => !!b.saleId !== !!b.items, { message: 'Choose an order or give the items', path: ['items'] });
export type CreateCatalogueInput = z.infer<typeof createCatalogueSchema>;

export const sendCatalogueSchema = z.object({
  companyId: z.uuid().optional(),
  integrationId: z.uuid(),
  phone: phoneSchema.min(1),
  message: z.string().trim().min(1).max(1000).optional(),
});

const catalogueFolder = (token: string) => join(uploadDir(), 'catalogues', token);
const productInclude = {
  category: { select: { name: true } },
  images: { orderBy: { sortOrder: 'asc' }, select: { id: true, url: true } },
  storefronts: { select: { storefrontId: true, price: true, discountPercent: true, imageIds: true } },
} satisfies Prisma.ProductInclude;

@Injectable()
export class CataloguesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Saves the items to show and queues the PDF; the builder makes it in the background. */
  async create(
    db: PrismaService | Prisma.TransactionClient,
    companyId: string,
    userId: string | null,
    input: CreateCatalogueInput,
    autoSend = false,
  ) {
    const settings = await readCatalogueSettings(db);
    const sale = input.saleId
      ? await db.sale.findFirst({ where: { id: input.saleId, companyId }, include: { customer: true, items: true } })
      : null;
    if (input.saleId && !sale) throw new NotFoundException('Order not found');
    const storefrontId = sale ? sale.storefrontId : (input.storefrontId ?? null);
    const company = await db.company.findUniqueOrThrow({ where: { id: companyId } });
    const storefront = storefrontId ? await db.storefront.findFirst({ where: { id: storefrontId, companyId } }) : null;
    if (storefrontId && !storefront) throw new BadRequestException('That brand does not belong to this company');

    const wanted = sale
      ? sale.items.map((i) => ({
          sku: i.sku,
          variantId: i.variantId,
          quantity: i.quantity,
          price: Number(i.unitPrice),
          name: i.productName,
        }))
      : input.items!.map((i) => ({ ...i, sku: i.sku.toUpperCase(), variantId: null, name: null }));
    const variants = await db.productVariant.findMany({
      where: sale ? { id: { in: sale.items.map((i) => i.variantId) } } : { sku: { in: wanted.map((w) => w.sku) } },
      include: { product: { include: productInclude } },
    });
    const byKey = new Map(variants.map((v) => [sale ? v.id : v.sku, v]));
    const unknown = wanted.filter((w) => !byKey.has(w.variantId ?? w.sku)).map((w) => w.sku);
    if (unknown.length)
      throw new NotFoundException(
        `Unknown SKU: ${unknown.slice(0, 10).join(', ')}${unknown.length > 10 ? ` and ${unknown.length - 10} more` : ''}`,
      );

    // The same SKU on several lines is shown once, with the pieces added up.
    const items = new Map<string, CatalogueItem>();
    for (const w of wanted) {
      const v = byKey.get(w.variantId ?? w.sku)!;
      const seen = items.get(v.sku);
      if (seen) {
        seen.quantity += w.quantity;
        continue;
      }
      const listing = v.product.storefronts.find((l) => l.storefrontId === storefrontId);
      items.set(v.sku, {
        sku: v.sku,
        name: w.name ?? v.product.name,
        variant: Object.values(v.attributes as Record<string, string>).join(' / '),
        category: v.product.category.name,
        imageUrl: pickImages(v.product.images, listing?.imageIds ?? [], false)[0]?.url ?? null,
        thumb: null,
        quantity: w.quantity,
        price: w.price ?? (listing ? discounted(Number(listing.price), Number(listing.discountPercent)) : null),
      });
    }

    const options = catalogueOptionsSchema.parse({ ...settings.options, ...input.options });
    const rows = [...items.values()];
    if (options.groupByCategory) rows.sort((a, b) => a.category.localeCompare(b.category));
    const brand = storefront?.name ?? company.name;
    const title = input.title ?? (sale ? `Order ${sale.number}` : 'Selected designs');
    const customerName = input.customerName || sale?.customer?.name || null;
    const message =
      input.message ||
      render(settings.message, {
        customer: { name: customerName ?? '' },
        brand: { name: brand },
        company: { name: company.name },
        catalogue: { title, itemCount: rows.length },
        order: sale ? { number: sale.number, total: Number(sale.total) } : {},
      });
    return db.catalogue.create({
      data: {
        token: randomBytes(18).toString('base64url'),
        companyId,
        storefrontId,
        saleId: sale?.id,
        title,
        customerName,
        customerPhone: whatsappNumber(input.customerPhone || sale?.customer?.phone, settings.countryCode),
        message,
        options,
        items: rows as unknown as Prisma.InputJsonValue,
        itemCount: rows.length,
        autoSend,
        expiresAt: settings.keepDays ? new Date(Date.now() + settings.keepDays * 86_400_000) : null,
        createdById: userId,
      },
      select: { id: true },
    });
  }

  private find(scope: CompanyScopeValue, id: string) {
    return this.prisma.catalogue.findFirst({ where: { id, ...companyWhere(scope) }, omit: { items: true } });
  }

  async list(scope: CompanyScopeValue, saleId?: string) {
    const rows = await this.prisma.catalogue.findMany({
      where: { ...companyWhere(scope), saleId },
      omit: { items: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map(({ files, token: _t, ...c }) => ({ ...c, fileCount: (files as unknown[]).length, expired: isExpired(c) }));
  }

  /** A catalogue with its links and what happened to the messages sent for it. */
  async get(scope: CompanyScopeValue, id: string) {
    const c = await this.find(scope, id);
    if (!c) throw new NotFoundException();
    const [sf, deliveries, photoless] = await Promise.all([
      catalogueStorefront(this.prisma, c),
      this.prisma.integrationDelivery.findMany({
        where: { refId: c.id, event: 'catalogue.send' },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          id: true,
          status: true,
          error: true,
          attempts: true,
          createdAt: true,
          finishedAt: true,
          nextAttemptAt: true,
          integration: { select: { name: true } },
          context: true,
        },
      }),
      c.status === 'READY'
        ? this.prisma.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM "Catalogue", jsonb_array_elements("items") i WHERE id = ${id}::uuid AND i->>'thumb' IS NULL`
        : [],
    ]);
    const { token, files, ...rest } = c;
    const expired = isExpired(c);
    const ready = c.status === 'READY' && !expired;
    const url = ready ? catalogueUrl(c, sf?.domains) : null;
    const text = [c.message, url].filter(Boolean).join('\n');
    return {
      ...rest,
      expired,
      url,
      files: ready ? (files as unknown as CatalogueFile[]).map(({ path, ...f }) => ({ ...f, url: fileUrl({ path }) })) : [],
      itemsWithoutPhoto: Number(photoless[0]?.n ?? 0),
      /** Opens WhatsApp with the message typed in; works without any provider. */
      whatsappLink: ready ? `https://wa.me/${c.customerPhone ?? ''}?text=${encodeURIComponent(text)}` : null,
      linksArePublic: linksArePublic(),
      deliveries: deliveries.map(({ context, ...d }) => {
        const ctx = context as { customer?: { phone?: string }; file?: { part?: number; parts?: number } };
        return { ...d, phone: ctx.customer?.phone ?? '', part: ctx.file?.part ?? 1, parts: ctx.file?.parts ?? 1 };
      }),
    };
  }

  /** Integrations staff can send a catalogue with. */
  async channels(companyIds: string[] | undefined) {
    const [rows, storefronts] = await Promise.all([
      this.prisma.integration.findMany({
        where: { isActive: true, events: { has: 'catalogue.send' } },
        select: { id: true, name: true, filters: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.storefront.findMany({ where: companyIds && { companyId: { in: companyIds } }, select: { id: true } }),
    ]);
    const mine = new Set(storefronts.map((s) => s.id));
    return rows
      .map(({ filters, ...r }) => ({ ...r, storefrontIds: (filters as { storefrontIds?: string[] }).storefrontIds ?? [] }))
      .filter((r) => !r.storefrontIds.length || r.storefrontIds.some((id) => mine.has(id)));
  }

  /** Queues the message to the customer through the chosen integration. */
  async send(companyId: string, userId: string, id: string, input: z.infer<typeof sendCatalogueSchema>) {
    const c = await this.find({ companyIds: [companyId] }, id);
    if (!c) throw new NotFoundException();
    if (isExpired(c)) throw new ConflictException('This catalogue has expired. Make a new one.');
    if (c.status !== 'READY') throw new ConflictException('The catalogue is still being prepared');
    const { countryCode } = await readCatalogueSettings(this.prisma);
    const phone = whatsappNumber(input.phone, countryCode);
    if (!phone) throw new BadRequestException('Enter a WhatsApp number with 10 digits, or with + and the country code');
    const channel = (await this.channels([companyId])).find((x) => x.id === input.integrationId);
    if (!channel || (channel.storefrontIds.length && !channel.storefrontIds.includes(c.storefrontId ?? '')))
      throw new BadRequestException('That integration is not set up to send catalogues for this brand');
    await this.prisma.$transaction(async (tx) => {
      await tx.catalogue.update({ where: { id }, data: { customerPhone: phone, message: input.message } });
      await recordEvent(tx, 'catalogue.send', { catalogueId: id, integrationId: channel.id, phone, message: input.message });
      const sale = c.saleId ? await tx.sale.findUnique({ where: { id: c.saleId }, select: { id: true, status: true } }) : null;
      if (sale)
        await tx.saleEvent.create({
          data: {
            saleId: sale.id,
            status: sale.status,
            userId,
            note: `Catalogue with ${c.itemCount} designs sent to +${phone} by ${channel.name}`,
          },
        });
    });
    return { queued: true, phone };
  }

  /** Prepares a failed catalogue again. */
  async retry(companyId: string, id: string) {
    const { count } = await this.prisma.catalogue.updateMany({
      where: { id, companyId, status: 'FAILED' },
      data: { status: 'QUEUED', error: null, progress: 0 },
    });
    if (!count) throw new ConflictException('Only a catalogue that failed can be prepared again');
    return this.get({ companyIds: [companyId] }, id);
  }

  async remove(companyId: string, id: string) {
    const c = await this.find({ companyIds: [companyId] }, id);
    if (!c) throw new NotFoundException();
    await this.prisma.catalogue.delete({ where: { id } });
    await rm(catalogueFolder(c.token), { recursive: true, force: true });
  }

  /** The customer's view, opened with the secret link. */
  async publicView(token: string, q: { search?: string; category?: string; page: number; pageSize: number }) {
    const c = await this.prisma.catalogue.findUnique({ where: { token } });
    if (c?.status !== 'READY' || isExpired(c)) throw new NotFoundException('This catalogue is no longer available');
    const options = catalogueOptionsSchema.parse(c.options);
    const all = c.items as unknown as CatalogueItem[];
    const counts = new Map<string, number>();
    for (const i of all) counts.set(i.category, (counts.get(i.category) ?? 0) + 1);
    const term = q.search?.toLowerCase();
    const found = all.filter(
      (i) => (!q.category || i.category === q.category) && (!term || `${i.sku} ${i.name} ${i.variant}`.toLowerCase().includes(term)),
    );
    if (q.page === 1 && !term && !q.category)
      await this.prisma.catalogue.update({ where: { id: c.id }, data: { views: { increment: 1 }, lastViewedAt: new Date() } });
    const start = (q.page - 1) * q.pageSize;
    return {
      title: c.title,
      customerName: c.customerName,
      createdAt: c.createdAt,
      itemCount: c.itemCount,
      pieceCount: options.showQuantity ? all.reduce((s, i) => s + i.quantity, 0) : null,
      amount: options.showTotal && options.showPrices ? all.reduce((s, i) => s + i.quantity * (i.price ?? 0), 0) : null,
      categories: [...counts].map(([name, count]) => ({ name, count })),
      files: (c.files as unknown as CatalogueFile[]).map(({ path, name, part, parts, bytes }) => ({
        name,
        part,
        parts,
        bytes,
        url: fileUrl({ path }),
      })),
      items: found.slice(start, start + q.pageSize).map((i) => ({
        sku: i.sku,
        name: i.name,
        variant: i.variant,
        category: i.category,
        imageUrl: i.thumb ? fileUrl({ path: i.thumb }) : null,
        fullImageUrl: i.thumb ? i.imageUrl : null,
        quantity: options.showQuantity ? i.quantity : null,
        price: options.showPrices ? i.price : null,
      })),
      total: found.length,
      page: q.page,
      pageSize: q.pageSize,
    };
  }

  /** Deletes the files of expired catalogues; the entry stays in the order's history. */
  async cleanUp() {
    const old = await this.prisma.catalogue.findMany({
      where: { expiresAt: { lt: new Date() }, status: 'READY', NOT: { files: { equals: [] } } },
      select: { id: true, token: true },
      take: 200,
    });
    for (const c of old) {
      await rm(catalogueFolder(c.token), { recursive: true, force: true });
      await this.prisma.catalogue.update({ where: { id: c.id }, data: { files: [], items: [] } });
    }
    return old.length;
  }
}

const isExpired = (c: { expiresAt: Date | null }) => !!c.expiresAt && c.expiresAt < new Date();
