import { randomUUID } from 'node:crypto';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import writeXlsxFile, { type Row } from 'write-excel-file/node';
import { ApprovalRequiredException, ApprovalsService } from '../approvals/approvals.service';
import { readCatalogueSettings } from '../catalog/catalogue-settings';
import { calculatePrices } from '../catalog/price-rules';
import { type CategoryWrite, writeCategories } from '../catalog/category-writes';
import type { AuthUser } from '../common/decorators';
import { MediaService } from '../media/media.service';
import { PrismaService } from '../prisma/prisma.service';
import type { ProductInput, ProductSheetEdit } from '../products/products.schemas';
import { ProductsService } from '../products/products.service';
import { GSTIN_RE } from '../purchases/purchases.service';
import { batches, headerKey, list, mapInBatches, num, readTable, type SheetRow, text, yesNo } from './sheet';

const STATUSES = ['ACTIVE', 'DRAFT', 'ARCHIVED'] as const;
const URL_RE = /^https?:\/\/\S+$/i;

export interface ProductPreviewRow {
  row: number;
  name?: string;
  category?: string;
  status: string;
  costPrice: number;
  variants: string[];
  images: string[];
  prices: { storefront: string; price: number; discountPercent: number }[];
  errors: string[];
  warnings: string[];
  /** A product with this name already exists in this category (from an earlier import, for example). */
  exists?: boolean;
  /** Ready to create when there are no errors. */
  input?: ProductInput;
}

export interface ProductImportResult {
  created: { row: number; id: string; sku: string; name: string; warnings: string[] }[];
  failed: { row: number; name?: string; error: string }[];
  skipped: number;
  /** Rows left out because the product already exists. */
  existing: number;
  /** Rows waiting for an approver instead of being created now. */
  sentForApproval?: number;
  columnsMissing: string[];
}

export interface ProductUpdateRow {
  row: number;
  sku?: string;
  productId?: string;
  name?: string;
  /** Human-readable changes, e.g. "Yamiluxe price ₹799 → ₹899". Empty means the row changes nothing. */
  changes: string[];
  errors: string[];
  warnings: string[];
  edit?: ProductSheetEdit;
}

export interface ProductUpdateResult {
  updated: { row: number; id: string; sku: string; name: string; changes: number; warnings: string[] }[];
  failed: { row: number; sku?: string; error: string }[];
  unchanged: number;
  skipped: number;
  sentForApproval?: number;
  columnsMissing: string[];
}

export interface PriceRulesOptions {
  categoryId?: string;
  /** Also list products on brands that have a rule but don't sell them yet. */
  addToBrands: boolean;
  /** Replace purchase prices too; empty ones are always filled in. */
  changeCost: boolean;
}

export interface ImportJob {
  id: string;
  kind: 'create' | 'update';
  userId: string;
  filename?: string;
  status: 'running' | 'done' | 'failed';
  total: number;
  processed: number;
  createdCount: number;
  failedCount: number;
  imagesDone: number;
  imagesTotal: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  result?: ProductImportResult | ProductUpdateResult;
}

const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? '').replace(/\r\n/g, '\n').trim() === (b ?? '').replace(/\r\n/g, '\n').trim();
/** A price cell that takes the product off that storefront. */
const isOff = (v: SheetRow['cells'][string] | undefined) => /^(off|remove|-)$/i.test(text(v) ?? '');
const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

/** Runs at most `limit` tasks at a time. */
function limiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return <T>(task: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        active++;
        task().then(resolve, reject).finally(next);
      };
      if (active < limit) start();
      else queue.push(start);
    });
}

const IMAGE_CONCURRENCY = 6;
const KEEP_JOBS_MS = 6 * 60 * 60 * 1000;

export interface PurchaseVendorPreview {
  name: string;
  gstin?: string;
  phone?: string;
  address?: string;
}

export interface PurchaseLinePreview {
  row: number;
  sku?: string;
  name?: string;
  quantity?: number;
  unitCost?: number;
  /** The unit cost came from the price rule, not the sheet. */
  costCalculated?: boolean;
  weightGrams?: number;
  /** Sale price on the base brand. */
  salePrice?: number;
  /** Other brands' sale prices typed in the sheet, used instead of the calculated ones. */
  prices?: { storefrontId: string; price: number }[];
  /** Index into the preview's `vendors`. */
  vendor?: number;
  /** Set on rows for a design bought for the first time; rows with the same name and category form one product. */
  newProduct?: { name: string; categoryId: string; categoryName: string; attributes: Record<string, string> };
  errors: string[];
  warnings: string[];
}

/** "Size: 6 | Color: Gold" → { Size: "6", Color: "Gold" }. */
function parseVariation(value: string | undefined, errors: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (value ?? '').split('|')) {
    if (!part.trim()) continue;
    const [k, ...rest] = part.split(':');
    const key = k?.trim();
    const val = rest.join(':').trim();
    if (!key || !val) errors.push(`Variation "${part.trim()}" should look like Size: 6`);
    else out[key] = val;
  }
  return out;
}

/** The "Weight (g)" cell: grams per piece, to the milligram. */
function weight(cells: SheetRow['cells'], errors: string[]) {
  const cell = cells.weightg ?? cells.weightgrams ?? cells.weight;
  const s = text(cell);
  if (s === undefined) return undefined;
  const n = Number(s.replace(/\s*(g|gm|gms|grams?)$/i, '').replace(/,/g, ''));
  if (Number.isFinite(n) && n > 0 && n <= 100_000) return Math.round(n * 1000) / 1000;
  errors.push(`Weight "${s}" must be a number of grams above 0`);
  return undefined;
}

const bold = (value: string) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#F3EBDD' });

@Injectable()
export class ImportsService {
  private readonly log = new Logger('Imports');

  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly media: MediaService,
    private readonly approvals: ApprovalsService,
  ) {}

  private async storefronts() {
    return this.prisma.storefront.findMany({ select: { id: true, name: true, slug: true, businessModel: true }, orderBy: { name: 'asc' } });
  }

  /** Product template: fixed columns, then price, discount and MOQ columns for each storefront, plus a help sheet. */
  async productTemplate() {
    const [categories, storefronts] = await Promise.all([
      this.prisma.category.findMany({ select: { name: true, skuPrefix: true }, orderBy: { name: 'asc' } }),
      this.storefronts(),
    ]);
    const head = [
      'Name *',
      'Category *',
      'Description',
      'Status',
      'Cost price',
      'Weight (g)',
      'Track stock',
      'Variant name',
      'Variant values',
      'Image links',
    ];
    const sfHead = storefronts.flatMap((s) => [`${s.name} price`, `${s.name} discount %`, `${s.name} MOQ`]);
    const example: Row = [
      'Kundan choker set',
      categories[0]?.name ?? 'Necklaces',
      'Gold plated kundan choker with matching earrings',
      'ACTIVE',
      450,
      32.5,
      'Yes',
      'Size',
      'Free size',
      'https://example.com/photos/choker-front.jpg, https://example.com/photos/choker-side.jpg',
      ...storefronts.flatMap((s, i) => [1200 + i * 100, i === 0 ? 10 : null, s.businessModel === 'B2B_WHOLESALE' ? 6 : null]),
    ];
    const help: Row[] = [
      [bold('Column'), bold('What to enter')],
      ['Name *', 'Product name as customers see it.'],
      [
        'Category *',
        `One of: ${categories.map((c) => `${c.name} (${c.skuPrefix})`).join(', ') || 'create categories first'}. The SKU is generated from it.`,
      ],
      ['Status', 'ACTIVE (default), DRAFT or ARCHIVED.'],
      ['Cost price', 'Your buying cost per piece, in rupees. Left empty, it follows your price rule when you have one.'],
      ['Weight (g)', 'Optional: weight of one piece in grams.'],
      ['Track stock', 'Yes (default) or No. No is for made-to-order items: orders never check or reduce stock.'],
      ['Variant name / values', 'Optional. For example Size and "6, 7, 8" makes three variants: RG012-01, RG012-02 and RG012-03.'],
      ['Image links', 'Public image links separated by commas. The server downloads each one and stores it as compressed WebP.'],
      [
        '<Storefront> price',
        'Selling price on that storefront. Left empty, it is calculated from the base brand price when you have a price rule for it; otherwise the product stays off that storefront. Write "off" to always keep it off.',
      ],
      ['<Storefront> discount %', 'Optional discount, 0 to 100.'],
      ['<Storefront> MOQ', 'Optional minimum order quantity (wholesale).'],
      [],
      [bold('Storefronts'), bold('Model')],
      ...storefronts.map((s) => [s.name, s.businessModel] as Row),
    ];
    return writeXlsxFile([
      {
        sheet: 'Products',
        data: [[...head, ...sfHead].map(bold), example],
        columns: [...head, ...sfHead].map((h) => ({ width: Math.max(14, h.length + 4) })),
        stickyRowsCount: 1,
      },
      { sheet: 'Help', data: help, columns: [{ width: 26 }, { width: 110 }] },
    ]).toBuffer();
  }

  /** Validates every row without writing anything. */
  async previewProducts(buffer: Buffer, filename?: string) {
    const [{ headers, rows }, categories, storefronts, existing, { pricing }] = await Promise.all([
      readTable(buffer, filename, Number.POSITIVE_INFINITY),
      this.prisma.category.findMany({ select: { id: true, name: true, skuPrefix: true } }),
      this.storefronts(),
      this.prisma.product.findMany({ select: { name: true, categoryId: true } }),
      readCatalogueSettings(this.prisma),
    ]);
    const keys = new Set(headers.map(headerKey));
    const missing = ['name', 'category'].filter((k) => !keys.has(k));
    const catBy = new Map<string, (typeof categories)[number]>();
    for (const c of categories) {
      catBy.set(c.name.toLowerCase(), c);
      catBy.set(c.skuPrefix.toLowerCase(), c);
    }
    const sfCols = storefronts.map((s) => {
      const names = [headerKey(s.name), headerKey(s.slug)];
      const find = (suffix: string) => names.map((n) => n + suffix).find((k) => keys.has(k));
      return { s, price: find('price'), discount: find('discount%') ?? find('discount'), moq: find('moq') };
    });
    const unknownPriceCols = headers.filter(
      (h) => /price$/i.test(h.trim()) && !/^cost/i.test(h.trim()) && !sfCols.some((c) => c.price === headerKey(h)),
    );
    const inDb = new Set(existing.map((p) => `${p.categoryId}:${p.name.toLowerCase()}`));
    const seen = new Set(inDb);

    const out: ProductPreviewRow[] = await mapInBatches(rows, ({ row, cells }) => {
      const errors: string[] = [];
      const warnings: string[] = [];
      const name = text(cells.name);
      const catText = text(cells.category);
      const category = catText ? catBy.get(catText.toLowerCase()) : undefined;
      if (!name) errors.push('Name is missing');
      if (!catText) errors.push('Category is missing');
      else if (!category) errors.push(`No category called "${catText}"`);
      const statusText = (text(cells.status) ?? 'ACTIVE').toUpperCase();
      const status = STATUSES.find((s) => s === statusText);
      if (!status) errors.push(`Status must be ACTIVE, DRAFT or ARCHIVED`);
      const typedCost = num(cells.costprice ?? cells.cost, 'Cost price', errors, { min: 0 });
      const weightGrams = weight(cells, errors);
      const trackStock = yesNo(cells.trackstock, 'Track stock', errors, true);
      const variantName = text(cells.variantname);
      const variantValues = list(cells.variantvalues);
      if (variantValues.length && !variantName) errors.push('Add a Variant name (for example Size) for the variant values');
      const images = list(cells.imagelinks ?? cells.images ?? cells.imageurls);
      const badLinks = images.filter((u) => !URL_RE.test(u));
      if (badLinks.length) errors.push(`Not a web link: ${badLinks[0]}`);
      if (images.length > 20) errors.push('At most 20 image links per product');

      const prices: ProductPreviewRow['prices'] = [];
      const listings: ProductInput['listings'] = [];
      const baseCol = sfCols.find((c) => c.s.id === pricing.baseStorefrontId)?.price;
      const basePrice = baseCol && !isOff(cells[baseCol]) ? num(cells[baseCol], 'Price', [], { min: 0 }) : undefined;
      const calculated = basePrice === undefined ? undefined : calculatePrices(pricing, category?.id, basePrice);
      const costPrice = typedCost ?? calculated?.cost ?? 0;
      if (typedCost === undefined && calculated?.cost !== undefined) warnings.push(`Cost price from your price rule: ${inr(costPrice)}`);
      for (const c of sfCols) {
        if (c.price && isOff(cells[c.price])) continue;
        const typed = c.price ? num(cells[c.price], `${c.s.name} price`, errors, { min: 0 }) : undefined;
        const blank = !c.price || text(cells[c.price]) === undefined;
        const price = typed ?? (blank ? calculated?.brands[c.s.id] : undefined);
        if (price === undefined) continue;
        if (blank) warnings.push(`${c.s.name} price from your price rule: ${inr(price)}`);
        const discountPercent =
          (c.discount ? num(cells[c.discount], `${c.s.name} discount`, errors, { min: 0, max: 100 }) : undefined) ?? 0;
        const moq = c.moq ? num(cells[c.moq], `${c.s.name} MOQ`, errors, { min: 1, int: true }) : undefined;
        prices.push({ storefront: c.s.name, price, discountPercent });
        listings.push({
          storefrontId: c.s.id,
          price,
          discountPercent,
          moq: moq ?? null,
          isVisible: true,
          imageUrls: [],
          randomizeImages: false,
        });
      }
      if (!prices.length && sfCols.some((c) => c.price)) warnings.push('No storefront price, so it will not show on any storefront');
      let exists = false;
      if (name && category) {
        const key = `${category.id}:${name.toLowerCase()}`;
        exists = inDb.has(key);
        if (exists) warnings.push(`A product called "${name}" already exists in ${category.name}`);
        else if (seen.has(key)) warnings.push(`"${name}" appears more than once in this file`);
        seen.add(key);
      }
      const variants = variantName ? variantValues.map((v) => ({ [variantName]: v })) : [];
      return {
        row,
        name,
        category: category?.name ?? catText,
        status: status ?? statusText,
        costPrice,
        variants: variantValues,
        images,
        prices,
        errors,
        warnings,
        exists,
        input:
          errors.length || !name || !category || !status
            ? undefined
            : {
                name,
                description: text(cells.description),
                categoryId: category.id,
                status,
                costPrice,
                weightGrams,
                trackStock,
                images: images.map((url) => ({ url, alt: name })),
                variants,
                listings,
              },
      };
    });
    return {
      columnsMissing: missing.map((k) => (k === 'name' ? 'Name' : 'Category')),
      unknownPriceColumns: unknownPriceCols,
      storefrontColumns: sfCols.filter((c) => c.price).map((c) => c.s.name),
      total: out.length,
      valid: out.filter((r) => !r.errors.length).length,
      existing: out.filter((r) => !r.errors.length && r.exists).length,
      rows: out.map(({ input: _input, ...r }) => r),
      inputs: out,
    };
  }

  private readonly jobs = new Map<string, ImportJob>();

  /** Starts a product import in the background and returns its job at once; follow it with job(). */
  async startProductImport(
    buffer: Buffer,
    filename: string | undefined,
    opts: { downloadImages: boolean; skipExisting: boolean; baseUrl: string; user: AuthUser },
  ) {
    const preview = await this.previewProducts(buffer, filename);
    return this.launch('create', preview.total, filename, opts.user, (job) => this.runProductImport(job, preview, filename, opts));
  }

  private launch(
    kind: ImportJob['kind'],
    total: number,
    filename: string | undefined,
    user: AuthUser,
    run: (job: ImportJob) => Promise<ImportJob['result']>,
  ) {
    const now = Date.now();
    for (const [id, j] of this.jobs) if (j.finishedAt && now - Date.parse(j.finishedAt) > KEEP_JOBS_MS) this.jobs.delete(id);
    const job: ImportJob = {
      id: randomUUID(),
      kind,
      userId: user.id,
      filename,
      status: 'running',
      total,
      processed: 0,
      createdCount: 0,
      failedCount: 0,
      imagesDone: 0,
      imagesTotal: 0,
      startedAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    run(job)
      .then((result) => {
        job.result = result;
        job.status = 'done';
      })
      .catch((e: Error) => {
        job.status = 'failed';
        job.error = e.message;
        this.log.error(`Product ${kind} ${job.id} failed: ${e.stack ?? e.message}`);
      })
      .finally(() => {
        job.finishedAt = new Date().toISOString();
      });
    return this.publicJob(job);
  }

  isRunning() {
    return [...this.jobs.values()].some((j) => j.status === 'running');
  }

  /** A job started by this user; the result is included once it has finished. */
  job(id: string, user: AuthUser) {
    const job = this.jobs.get(id);
    if (!job || job.userId !== user.id) throw new NotFoundException('That import is not running any more');
    return this.publicJob(job);
  }

  /** This user's imports from the last few hours, newest first, without the full results. */
  recentJobs(user: AuthUser) {
    return [...this.jobs.values()]
      .filter((j) => j.userId === user.id)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map(({ result: _r, userId: _u, ...j }) => j);
  }

  private publicJob({ userId: _u, ...job }: ImportJob) {
    return job;
  }

  /** Starts each download at once; the limiter keeps a few running at a time, and the same link is fetched once. */
  private downloader(job: ImportJob, baseUrl: string) {
    const limit = limiter(IMAGE_CONCURRENCY);
    const byUrl = new Map<string, Promise<string>>();
    return (url: string) => {
      let p = byUrl.get(url);
      if (!p) {
        job.imagesTotal++;
        p = limit(() => this.media.importUrl(url, baseUrl)).then(
          (img) => {
            job.imagesDone++;
            return img.url;
          },
          (e: Error) => {
            job.imagesDone++;
            throw e;
          },
        );
        p.catch(() => undefined);
        byUrl.set(url, p);
      }
      return p;
    };
  }

  /** Sends one batch to an approver. A large sheet makes one request per batch, so approving each stays quick. */
  private async hold(
    user: AuthUser,
    action: 'product.create' | 'product.update' | 'product.prices',
    what: string,
    payload: object,
    filename: string | undefined,
    batch: { row: number }[],
    total: number,
  ) {
    const part = batch.length < total ? ` (rows ${batch[0].row} to ${batch.at(-1)!.row})` : '';
    try {
      await this.approvals.gate(user, action, { summary: `${what} from ${filename ?? 'a sheet'}${part}`, payload }, async () => undefined);
    } catch (e) {
      if (!(e instanceof ApprovalRequiredException)) throw e;
    }
  }

  /** Creates every valid row in sheet order, a batch at a time; images download a few at a time ahead of the rows that need them. */
  private async runProductImport(
    job: ImportJob,
    preview: Awaited<ReturnType<ImportsService['previewProducts']>>,
    filename: string | undefined,
    opts: { downloadImages: boolean; skipExisting: boolean; baseUrl: string; user: AuthUser },
  ): Promise<ProductImportResult> {
    if (preview.columnsMissing.length) {
      job.processed = job.total;
      return { created: [], failed: [], skipped: preview.total, existing: 0, columnsMissing: preview.columnsMissing };
    }
    const created: ProductImportResult['created'] = [];
    const failed: ProductImportResult['failed'] = [];
    let skipped = 0;
    let existing = 0;
    const held = await this.approvals.needsApproval(opts.user, 'product.create');
    const rows = preview.inputs.map((r) => ({ ...r, skip: !r.input || (opts.skipExisting && r.exists) }));

    const download = this.downloader(job, opts.baseUrl);
    let sentForApproval = 0;
    for (const batch of batches(rows)) {
      const toHold: ProductInput[] = [];
      const images = batch.map((r) =>
        !r.skip && opts.downloadImages && r.input?.images.length
          ? r.input.images.map((img) => ({ img, url: download(img.url) }))
          : undefined,
      );

      for (const [i, r] of batch.entries()) {
        try {
          if (r.skip || !r.input) {
            if (r.input) existing++;
            else skipped++;
            continue;
          }
          const warnings: string[] = [];
          const input = r.input;
          const pending = images[i];
          if (pending) {
            input.images = await Promise.all(
              pending.map(async ({ img, url }) => {
                try {
                  return { ...img, url: await url };
                } catch (e) {
                  warnings.push(`Kept the original link for ${img.url}: ${(e as Error).message}`);
                  return img;
                }
              }),
            );
          }
          if (held) {
            toHold.push(input);
            continue;
          }
          try {
            const p = await this.products.create(input);
            created.push({ row: r.row, id: p.id, sku: p.sku, name: p.name, warnings });
            job.createdCount++;
          } catch (e) {
            failed.push({ row: r.row, name: input.name, error: (e as Error).message });
            job.failedCount++;
          }
        } finally {
          job.processed++;
        }
      }
      if (toHold.length) {
        await this.hold(opts.user, 'product.create', `Import ${toHold.length} products`, { bulk: toHold }, filename, batch, rows.length);
        sentForApproval += toHold.length;
      }
    }
    return { created, failed, skipped, existing, sentForApproval, columnsMissing: [] };
  }

  /** Every product (or one category's) as an Excel sheet to edit and upload again; rows are matched by SKU. */
  async productExport(q: { categoryId?: string; status?: 'ACTIVE' | 'DRAFT' | 'ARCHIVED' }) {
    const [products, storefronts] = await Promise.all([
      this.prisma.product.findMany({
        where: { categoryId: q.categoryId, status: q.status },
        orderBy: { sku: 'asc' },
        include: {
          category: { select: { name: true } },
          images: { orderBy: { sortOrder: 'asc' }, select: { url: true } },
          storefronts: true,
        },
      }),
      this.storefronts(),
    ]);
    const head = ['SKU *', 'Name', 'Category', 'Description', 'Status', 'Cost price', 'Weight (g)', 'Track stock', 'Image links'];
    const sfHead = storefronts.flatMap((s) => [`${s.name} price`, `${s.name} discount %`, `${s.name} MOQ`, `${s.name} visible`]);
    const rows: Row[] = products.map((p) => {
      const bySf = new Map(p.storefronts.map((l) => [l.storefrontId, l]));
      return [
        p.sku,
        p.name,
        p.category.name,
        p.description,
        p.status,
        Number(p.costPrice),
        p.weightGrams === null ? null : Number(p.weightGrams),
        p.trackStock ? 'Yes' : 'No',
        p.images.map((i) => i.url).join(', ') || null,
        ...storefronts.flatMap((s) => {
          const l = bySf.get(s.id);
          return l ? [Number(l.price), Number(l.discountPercent) || null, l.moq, l.isVisible ? 'Yes' : 'No'] : [null, null, null, null];
        }),
      ];
    });
    const help: Row[] = [
      [bold('Column'), bold('How to update')],
      ['SKU *', 'Finds the product. Do not change it. Rows are matched by the product SKU, e.g. RG012.'],
      [
        'Any column',
        'Change the cells you want. An empty cell leaves that field as it is. Delete a whole column to leave it alone for every product.',
      ],
      ['Category', 'Category name or SKU prefix. The SKU stays the same when the category changes.'],
      ['Status', 'ACTIVE, DRAFT or ARCHIVED.'],
      ['Track stock', 'Yes or No.'],
      [
        'Image links',
        'The full list of images, in order, separated by commas. Links already on the product are kept; new links are downloaded and stored as WebP; links you remove are taken off the product.',
      ],
      [
        '<Storefront> price',
        'Selling price there. A price on a storefront the product is not on yet adds it. Write "off" to take the product off that storefront.',
      ],
      ['<Storefront> discount %', '0 to 100.'],
      ['<Storefront> MOQ', 'Minimum order quantity. 0 clears it, so the storefront default applies.'],
      ['<Storefront> visible', 'Yes or No: hide it on that storefront without removing its price.'],
    ];
    return writeXlsxFile([
      {
        sheet: 'Products',
        data: [[...head, ...sfHead].map(bold), ...rows],
        columns: [...head, ...sfHead].map((h) => ({ width: h === 'Description' ? 40 : h === 'Name' ? 32 : Math.max(12, h.length + 3) })),
        stickyRowsCount: 1,
      },
      { sheet: 'Help', data: help, columns: [{ width: 24 }, { width: 110 }] },
    ]).toBuffer();
  }

  /** Compares each row with the product it names and lists what would change; nothing is saved. */
  async previewProductUpdates(buffer: Buffer, filename?: string) {
    const { headers, rows } = await readTable(buffer, filename, Number.POSITIVE_INFINITY);
    const keys = new Set(headers.map(headerKey));
    const columnsMissing = keys.has('sku') ? [] : ['SKU'];
    const skus = [...new Set(rows.map((r) => text(r.cells.sku)?.toUpperCase()).filter((s): s is string => !!s))];
    const findProducts = (some: string[]) =>
      this.prisma.product.findMany({
        where: { sku: { in: some, mode: 'insensitive' } },
        include: {
          category: { select: { id: true, name: true } },
          images: { orderBy: { sortOrder: 'asc' }, select: { url: true, alt: true } },
          storefronts: true,
        },
      });
    const products: Awaited<ReturnType<typeof findProducts>> = [];
    for (const batch of batches(skus)) for (const p of await findProducts(batch)) products.push(p);
    const [categories, storefronts] = await Promise.all([
      this.prisma.category.findMany({ select: { id: true, name: true, skuPrefix: true } }),
      this.storefronts(),
    ]);
    const bySku = new Map(products.map((p) => [p.sku.toUpperCase(), p]));
    const catBy = new Map<string, (typeof categories)[number]>();
    for (const c of categories) {
      catBy.set(c.name.toLowerCase(), c);
      catBy.set(c.skuPrefix.toLowerCase(), c);
    }
    const sfCols = storefronts.map((s) => {
      const names = [headerKey(s.name), headerKey(s.slug)];
      const find = (suffix: string) => names.map((n) => n + suffix).find((k) => keys.has(k));
      return { s, price: find('price'), discount: find('discount%') ?? find('discount'), moq: find('moq'), visible: find('visible') };
    });
    const seen = new Set<string>();

    const out: ProductUpdateRow[] = await mapInBatches(rows, ({ row, cells }) => {
      const errors: string[] = [];
      const warnings: string[] = [];
      const changes: string[] = [];
      const sku = text(cells.sku)?.toUpperCase();
      const p = sku ? bySku.get(sku) : undefined;
      if (!sku) errors.push('SKU is missing');
      else if (!p) errors.push(`No product with SKU ${sku}${sku.includes('-') ? '; use the product SKU without the -01 part' : ''}`);
      else if (seen.has(sku)) errors.push(`${sku} appears more than once in this file`);
      if (sku) seen.add(sku);
      if (!p) return { row, sku, changes, errors, warnings };

      const data: NonNullable<ProductSheetEdit['data']> = {};
      const name = text(cells.name);
      if (name && name !== p.name) {
        data.name = name;
        changes.push(`Name → ${name}`);
      }
      const desc = text(cells.description);
      if (desc && !sameText(desc, p.description)) {
        data.description = desc;
        changes.push('Description');
      }
      const catText = text(cells.category);
      if (catText) {
        const c = catBy.get(catText.toLowerCase());
        if (!c) errors.push(`No category called "${catText}"`);
        else if (c.id !== p.categoryId) {
          data.categoryId = c.id;
          changes.push(`Category ${p.category.name} → ${c.name}`);
        }
      }
      const statusText = text(cells.status)?.toUpperCase();
      if (statusText) {
        const status = STATUSES.find((st) => st === statusText);
        if (!status) errors.push('Status must be ACTIVE, DRAFT or ARCHIVED');
        else if (status !== p.status) {
          data.status = status;
          changes.push(`Status ${p.status.toLowerCase()} → ${status.toLowerCase()}`);
        }
      }
      const cost = num(cells.costprice ?? cells.cost, 'Cost price', errors, { min: 0 });
      if (cost !== undefined && cost !== Number(p.costPrice)) {
        data.costPrice = cost;
        changes.push(`Cost ${inr(Number(p.costPrice))} → ${inr(cost)}`);
      }
      const grams = weight(cells, errors);
      if (grams !== undefined && grams !== Number(p.weightGrams)) {
        data.weightGrams = grams;
        changes.push(p.weightGrams === null ? `Weight ${grams} g` : `Weight ${Number(p.weightGrams)} g → ${grams} g`);
      }
      if (text(cells.trackstock) !== undefined) {
        const track = yesNo(cells.trackstock, 'Track stock', errors, p.trackStock);
        if (track !== p.trackStock) {
          data.trackStock = track;
          changes.push(track ? 'Track stock' : 'Stop tracking stock');
        }
      }

      let images: ProductSheetEdit['images'];
      const links = list(cells.imagelinks ?? cells.images ?? cells.imageurls);
      if (links.length) {
        const bad = links.filter((u) => !URL_RE.test(u));
        if (bad.length) errors.push(`Not a web link: ${bad[0]}`);
        else if (links.length > 20) errors.push('At most 20 image links per product');
        else if (links.join('\n') !== p.images.map((i) => i.url).join('\n')) {
          images = links.map((url) => ({ url, alt: p.images.find((i) => i.url === url)?.alt ?? p.name }));
          const current = new Set(p.images.map((i) => i.url));
          const added = links.filter((u) => !current.has(u)).length;
          const removed = p.images.filter((i) => !links.includes(i.url)).length;
          changes.push(
            added || removed
              ? `Images: ${[added && `${added} new`, removed && `${removed} removed`].filter(Boolean).join(', ')}`
              : 'Images reordered',
          );
        }
      }

      const listings: NonNullable<ProductSheetEdit['listings']> = [];
      const bySf = new Map(p.storefronts.map((l) => [l.storefrontId, l]));
      for (const c of sfCols) {
        const cur = bySf.get(c.s.id);
        if (c.price && isOff(cells[c.price])) {
          if (cur) {
            listings.push({ storefrontId: c.s.id, remove: true });
            changes.push(`Off ${c.s.name}`);
          }
          continue;
        }
        const set: { price?: number; discountPercent?: number; moq?: number | null; isVisible?: boolean } = {};
        const price = c.price ? num(cells[c.price], `${c.s.name} price`, errors, { min: 0 }) : undefined;
        const discount = c.discount ? num(cells[c.discount], `${c.s.name} discount`, errors, { min: 0, max: 100 }) : undefined;
        const moq = c.moq ? num(cells[c.moq], `${c.s.name} MOQ`, errors, { min: 0, int: true }) : undefined;
        const visible =
          c.visible && text(cells[c.visible]) !== undefined ? yesNo(cells[c.visible], `${c.s.name} visible`, errors, true) : undefined;
        const label: string[] = [];
        if (price !== undefined && (!cur || price !== Number(cur.price))) {
          set.price = price;
          label.push(cur ? `price ${inr(Number(cur.price))} → ${inr(price)}` : `listed at ${inr(price)}`);
        }
        if (discount !== undefined && discount !== Number(cur?.discountPercent ?? 0)) {
          set.discountPercent = discount;
          label.push(`discount ${discount}%`);
        }
        if (moq !== undefined && (moq || null) !== (cur?.moq ?? null)) {
          set.moq = moq || null;
          label.push(moq ? `MOQ ${moq}` : 'MOQ cleared');
        }
        if (visible !== undefined && visible !== (cur?.isVisible ?? true)) {
          set.isVisible = visible;
          label.push(visible ? 'shown' : 'hidden');
        }
        if (!label.length) continue;
        if (!cur && set.price === undefined) {
          errors.push(`Give a ${c.s.name} price to put it on ${c.s.name}`);
          continue;
        }
        listings.push({ storefrontId: c.s.id, set });
        changes.push(`${c.s.name}: ${label.join(', ')}`);
      }

      const edit: ProductSheetEdit = { productId: p.id };
      if (Object.keys(data).length) edit.data = data;
      if (images) edit.images = images;
      if (listings.length) edit.listings = listings;
      return {
        row,
        sku: p.sku,
        productId: p.id,
        name: data.name ?? p.name,
        changes,
        errors,
        warnings,
        edit: errors.length ? undefined : edit,
      };
    });
    const valid = out.filter((r) => !r.errors.length);
    return {
      columnsMissing,
      storefrontColumns: sfCols.filter((c) => c.price || c.discount || c.moq || c.visible).map((c) => c.s.name),
      total: out.length,
      changed: valid.filter((r) => r.changes.length).length,
      unchanged: valid.filter((r) => !r.changes.length).length,
      invalid: out.length - valid.length,
      rows: out,
    };
  }

  /**
   * What the saved price rules would change on existing products, from each one's base brand price.
   * Products that stay the same are only counted. Archived products are left alone.
   */
  async previewPriceRules(opts: PriceRulesOptions) {
    const [{ pricing }, storefronts, products] = await Promise.all([
      readCatalogueSettings(this.prisma),
      this.storefronts(),
      this.prisma.product.findMany({
        where: { categoryId: opts.categoryId, status: { not: 'ARCHIVED' } },
        orderBy: { sku: 'asc' },
        select: {
          id: true,
          sku: true,
          name: true,
          categoryId: true,
          costPrice: true,
          storefronts: { select: { storefrontId: true, price: true } },
        },
      }),
    ]);
    const base = storefronts.find((s) => s.id === pricing.baseStorefrontId);
    const rows: ProductUpdateRow[] = [];
    let invalid = 0;
    for (const [i, p] of products.entries()) {
      const line = { row: i + 1, sku: p.sku, productId: p.id, name: p.name, warnings: [] };
      const current = new Map(p.storefronts.map((l) => [l.storefrontId, Number(l.price)]));
      const basePrice = base && current.get(base.id);
      // A zero base price was never filled in; rules would turn it into a real but wrong price.
      if (!basePrice) {
        invalid++;
        rows.push({ ...line, changes: [], errors: [`No ${base?.name ?? 'base brand'} price to calculate from`] });
        continue;
      }
      const { cost, brands } = calculatePrices(pricing, p.categoryId, basePrice);
      const changes: string[] = [];
      const edit: ProductSheetEdit = { productId: p.id };
      const oldCost = Number(p.costPrice);
      if (cost !== undefined && cost !== oldCost && (opts.changeCost || oldCost === 0)) {
        edit.data = { costPrice: cost };
        changes.push(`Purchase price ${inr(oldCost)} → ${inr(cost)}`);
      }
      const listings: NonNullable<ProductSheetEdit['listings']> = [];
      for (const s of storefronts) {
        const price = brands[s.id];
        const old = current.get(s.id);
        if (price === undefined || price === old || (old === undefined && !opts.addToBrands)) continue;
        listings.push({ storefrontId: s.id, set: { price } });
        changes.push(old === undefined ? `${s.name}: listed at ${inr(price)}` : `${s.name}: ${inr(old)} → ${inr(price)}`);
      }
      if (listings.length) edit.listings = listings;
      if (changes.length) rows.push({ ...line, changes, errors: [], edit });
    }
    return {
      columnsMissing: [] as string[],
      storefrontColumns: [] as string[],
      total: products.length,
      changed: rows.length - invalid,
      unchanged: products.length - rows.length,
      invalid,
      rows,
    };
  }

  /** Applies the saved price rules to existing products in the background; follow it with job(). */
  async startPriceRules(opts: PriceRulesOptions, user: AuthUser) {
    const preview = await this.previewPriceRules(opts);
    return this.launch('update', preview.rows.length, 'your price rules', user, (job) =>
      this.runProductUpdate(job, preview, 'your price rules', { downloadImages: false, baseUrl: '', user }),
    );
  }

  /** Applies the bulk-update sheet in the background; follow it with job(). */
  async startProductUpdate(
    buffer: Buffer,
    filename: string | undefined,
    opts: { downloadImages: boolean; baseUrl: string; user: AuthUser },
  ) {
    const preview = await this.previewProductUpdates(buffer, filename);
    return this.launch('update', preview.total, filename, opts.user, (job) => this.runProductUpdate(job, preview, filename, opts));
  }

  private async runProductUpdate(
    job: ImportJob,
    preview: Awaited<ReturnType<ImportsService['previewProductUpdates']>>,
    filename: string | undefined,
    opts: { downloadImages: boolean; baseUrl: string; user: AuthUser },
  ): Promise<ProductUpdateResult> {
    const empty = {
      updated: [],
      failed: [],
      unchanged: preview.unchanged,
      skipped: preview.invalid,
      columnsMissing: preview.columnsMissing,
    };
    if (preview.columnsMissing.length) {
      job.processed = job.total;
      return empty;
    }
    // Goes to whoever approves the rule this person falls under; a sheet can change details and prices.
    const held = (await this.approvals.needsApproval(opts.user, 'product.update'))
      ? 'product.update'
      : (await this.approvals.needsApproval(opts.user, 'product.prices'))
        ? 'product.prices'
        : null;
    const result: ProductUpdateResult = { ...empty, updated: [], failed: [] };
    const download = this.downloader(job, opts.baseUrl);
    const ours = `${opts.baseUrl.replace(/\/$/, '')}/media/`;
    let sent = 0;
    for (const batch of batches(preview.rows)) {
      const toHold: ProductSheetEdit[] = [];
      const pending = batch.map((r) =>
        opts.downloadImages && r.edit?.images && r.changes.length
          ? r.edit.images.map((img) => ({ img, url: img.url.startsWith(ours) ? Promise.resolve(img.url) : download(img.url) }))
          : undefined,
      );
      for (const [i, r] of batch.entries()) {
        try {
          const edit = r.edit;
          if (!edit || !r.changes.length) continue;
          const warnings: string[] = [];
          const imgs = pending[i];
          if (imgs && edit.images) {
            const current = new Set(
              (await this.prisma.productImage.findMany({ where: { productId: edit.productId }, select: { url: true } })).map((x) => x.url),
            );
            edit.images = await Promise.all(
              imgs.map(async ({ img, url }) => {
                // A link already on the product keeps its record instead of being downloaded again.
                if (current.has(img.url)) return img;
                try {
                  return { ...img, url: await url };
                } catch (e) {
                  warnings.push(`Kept the original link for ${img.url}: ${(e as Error).message}`);
                  return img;
                }
              }),
            );
          }
          if (held) {
            toHold.push(edit);
            continue;
          }
          try {
            await this.products.applySheetEdit(edit);
            result.updated.push({ row: r.row, id: edit.productId, sku: r.sku!, name: r.name!, changes: r.changes.length, warnings });
            job.createdCount++;
          } catch (e) {
            result.failed.push({ row: r.row, sku: r.sku, error: (e as Error).message });
            job.failedCount++;
          }
        } finally {
          job.processed++;
        }
      }
      if (toHold.length) {
        await this.hold(opts.user, held!, `Update ${toHold.length} products`, { sheetEdits: toHold }, filename, batch, preview.rows.length);
        sent += toHold.length;
      }
    }
    if (sent) result.sentForApproval = sent;
    return result;
  }

  async categoryTemplate() {
    const head = ['Name *', 'SKU prefix *', 'Slug', 'SKU digits', 'Stock by variation', 'Variations', 'Image link'];
    return writeXlsxFile([
      {
        sheet: 'Categories',
        data: [
          head.map(bold),
          ['Rings', 'RG', 'rings', 3, 'Yes', 'Size: 6, 7, 8, 9 | Color: Gold, Silver, Rose gold', 'https://example.com/photos/rings.jpg'],
          ['Necklace sets', 'NS', null, 3, 'No', 'Finish: Antique, Matte', null],
        ],
        columns: head.map((h) => ({ width: h === 'Variations' ? 50 : Math.max(14, h.length + 4) })),
        stickyRowsCount: 1,
      },
      {
        sheet: 'Help',
        data: [
          [bold('Column'), bold('What to enter')],
          ['Name *', 'Category name, e.g. Rings.'],
          ['SKU prefix *', '1 to 6 letters. Products get SKUs like RG001, RG002. A prefix that already exists updates that category.'],
          ['Slug', 'Web address part, e.g. rings. Made from the name when empty.'],
          ['SKU digits', 'How many digits after the prefix (default 3, so RG001).'],
          [
            'Stock by variation',
            'Yes: each size/color combination gets its own SKU and stock. No: one SKU and stock for the product; variations are just options.',
          ],
          [
            'Variations',
            'Name: values, separated by |. For example "Size: 6, 7, 8 | Color: Gold, Silver". Leave values empty for free text, e.g. "Engraving:".',
          ],
          ['Image link', 'Public image link; stored as compressed WebP.'],
        ],
        columns: [{ width: 22 }, { width: 110 }],
      },
    ]).toBuffer();
  }

  /** Checks category rows; a SKU prefix that already exists means "update that category". */
  async previewCategories(buffer: Buffer, filename?: string) {
    const [{ headers, rows }, existing] = await Promise.all([
      readTable(buffer, filename),
      this.prisma.category.findMany({ select: { id: true, name: true, slug: true, skuPrefix: true } }),
    ]);
    const keys = new Set(headers.map(headerKey));
    const columnsMissing = [
      ['name', 'Name'],
      ['skuprefix', 'SKU prefix'],
    ]
      .filter(([k]) => !keys.has(k))
      .map(([, l]) => l);
    const byPrefix = new Map(existing.map((c) => [c.skuPrefix, c]));
    const slugOwner = new Map(existing.map((c) => [c.slug, c.id]));
    const seenPrefix = new Set<string>();
    const seenSlug = new Set<string>();
    const out = rows.map(({ row, cells }) => {
      const errors: string[] = [];
      const warnings: string[] = [];
      const name = text(cells.name);
      const prefix = text(cells.skuprefix)?.toUpperCase();
      if (!name) errors.push('Name is missing');
      if (!prefix) errors.push('SKU prefix is missing');
      else if (!/^[A-Z]{1,6}$/.test(prefix)) errors.push('SKU prefix must be 1 to 6 letters');
      else if (seenPrefix.has(prefix)) errors.push(`SKU prefix ${prefix} is used twice in this file`);
      if (prefix) seenPrefix.add(prefix);
      const slug = (text(cells.slug) ?? name ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      const match = prefix ? byPrefix.get(prefix) : undefined;
      if (slug && slugOwner.has(slug) && slugOwner.get(slug) !== match?.id) errors.push(`Slug "${slug}" belongs to another category`);
      if (slug && seenSlug.has(slug)) errors.push(`Slug "${slug}" is used twice in this file`);
      if (slug) seenSlug.add(slug);
      const skuPadding = num(cells.skudigits, 'SKU digits', errors, { min: 1, max: 8, int: true });
      const stockByVariant = yesNo(cells.stockbyvariation, 'Stock by variation', errors, true);
      const attributes = (text(cells.variations) ?? '')
        .split(/[|\n]+/)
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part, i) => {
          const [attr, values = ''] = part.split(/:(.*)/s);
          return { name: attr.trim(), values: list(values), sortOrder: i };
        });
      if (attributes.some((a) => !a.name)) errors.push('Each variation needs a name before the colon, e.g. "Size: 6, 7"');
      const image = text(cells.imagelink ?? cells.image ?? cells.imageurl);
      if (image && !URL_RE.test(image)) errors.push(`Not a web link: ${image}`);
      if (match) warnings.push(`Updates the existing ${match.name} category`);
      return {
        row,
        name,
        skuPrefix: prefix,
        slug,
        stockByVariant,
        attributes,
        image,
        action: (match ? 'update' : 'create') as 'update' | 'create',
        errors,
        warnings,
        write:
          errors.length || !name || !prefix
            ? undefined
            : {
                id: match?.id,
                data: {
                  name,
                  skuPrefix: prefix,
                  slug,
                  stockByVariant,
                  ...(skuPadding ? { skuPadding } : {}),
                  ...(attributes.length ? { attributes } : {}),
                },
              },
      };
    });
    return { columnsMissing, total: out.length, valid: out.filter((r) => !r.errors.length).length, rows: out };
  }

  async importCategories(buffer: Buffer, filename: string | undefined, opts: { downloadImages: boolean; baseUrl: string; user: AuthUser }) {
    const preview = await this.previewCategories(buffer, filename);
    if (preview.columnsMissing.length) return { saved: [], skipped: preview.total, warnings: [] as string[] };
    const writes: CategoryWrite[] = [];
    const warnings: string[] = [];
    for (const r of preview.rows) {
      if (!r.write) continue;
      const data: CategoryWrite['data'] = { ...r.write.data };
      if (r.image) {
        try {
          data.imageUrl = opts.downloadImages ? (await this.media.importUrl(r.image, opts.baseUrl)).url : r.image;
        } catch (e) {
          data.imageUrl = r.image;
          warnings.push(`Row ${r.row}: kept the original image link (${(e as Error).message})`);
        }
      }
      writes.push({ id: r.write.id, data });
    }
    const skipped = preview.total - writes.length;
    await this.approvals.gate(
      opts.user,
      'category.create',
      { summary: `Import ${writes.length} categories from ${filename ?? 'a sheet'}`, payload: { bulk: writes } },
      async () => undefined,
    );
    const saved = await writeCategories(this.prisma, writes);
    return { saved, skipped, warnings };
  }

  /** One sheet per bill: vendor columns, then a row per item with weight, sale price and any brand price set by hand. */
  async purchaseTemplate() {
    const [sample, category, storefronts, settings] = await Promise.all([
      this.prisma.productVariant.findMany({
        take: 2,
        orderBy: { sku: 'asc' },
        select: { sku: true, product: { select: { costPrice: true } } },
      }),
      this.prisma.category.findFirst({ orderBy: { name: 'asc' }, select: { skuPrefix: true } }),
      this.storefronts(),
      readCatalogueSettings(this.prisma),
    ]);
    const base = storefronts.find((s) => s.id === settings.pricing.baseStorefrontId);
    const others = storefronts.filter((s) => s.id !== base?.id);
    const head = [
      'SKU',
      'Quantity *',
      'Sale price',
      'Unit cost',
      'Weight (g)',
      'New product name',
      'Category',
      'Variation',
      ...others.map((s) => `${s.name} price`),
      'Vendor firm name',
      'GST no.',
      'Mobile no.',
      'Address',
    ];
    const vendor = ['Rajkot Kundan Works', '24ABCDE1234F1Z5', '9876543210', '12 Soni Bazaar, Rajkot'];
    const line = (cells: (string | number | null)[], v: (string | null)[]): Row => [...cells, ...others.map(() => null), ...v];
    const noVendor = [null, null, null, null];
    const rows: Row[] = (sample.length ? sample : [{ sku: 'RG001', product: { costPrice: 450 } }]).map((v, i) =>
      line([v.sku, 10 * (i + 1), null, Number(v.product.costPrice), null, null, null, null], i === 0 ? vendor : noVendor),
    );
    const prefix = category?.skuPrefix ?? 'RG';
    rows.push(
      line([null, 4, 650, 520, 8.5, 'Lotus Pearl Ring', prefix, 'Size: 6 | Color: Gold'], noVendor),
      line([null, 6, 650, 520, 8.5, 'Lotus Pearl Ring', prefix, 'Size: 7 | Color: Gold'], noVendor),
    );
    const baseName = base?.name ?? 'the base brand';
    return writeXlsxFile([
      {
        sheet: 'Purchase lines',
        data: [head.map(bold), ...rows],
        columns: head.map((h) => ({ width: /name|variation|address/i.test(h) ? 28 : Math.max(14, h.length + 3) })),
        stickyRowsCount: 1,
      },
      {
        sheet: 'Help',
        data: [
          [bold('Column'), bold('What to enter')],
          ['SKU', 'For products you already have: the product or variant SKU from the label (for example RG012 or RG012-02).'],
          ['Quantity *', 'Pieces received.'],
          [
            'Sale price',
            `Sale price per piece on ${baseName}. The purchase price and the other brands' prices are worked out from it with your price rules. On a product you already have, leave it empty to keep its prices.`,
          ],
          [
            'Unit cost',
            "Purchase price per piece. Leave it empty to use your price rule, or the product's cost price. A new product needs a unit cost, or a sale price with a purchase price rule.",
          ],
          ['Weight (g)', 'Optional: weight of one piece in grams.'],
          [
            'New product name',
            'For a design bought for the first time: leave SKU empty and give its name. It is created with the purchase.',
          ],
          ['Category', 'New products only: the category name or SKU prefix (for example Rings or RG). The SKU is given automatically.'],
          [
            'Variation',
            'New products only, optional: one row per size or colour, like "Size: 6 | Color: Gold". Rows with the same name and category become one product.',
          ],
          ...(others.length
            ? ([['<Brand> price', "Optional: that brand's sale price, used instead of the calculated one."]] as Row[])
            : []),
          [
            'Vendor firm name, GST no., Mobile no., Address',
            'Fill them on the first row; rows below with no vendor belong to the same one. If a sheet has several vendors, you pick which bill to enter.',
          ],
        ],
        columns: [{ width: 28 }, { width: 110 }],
      },
    ]).toBuffer();
  }

  /** Reads a purchase sheet: vendors, items and prices, checked row by row. The bill itself is saved from the purchase form. */
  async previewPurchaseLines(buffer: Buffer, filename?: string) {
    const { headers, rows } = await readTable(buffer, filename);
    const keys = new Set(headers.map(headerKey));
    const columnsMissing = [
      ['sku', 'SKU'],
      ['quantity', 'Quantity'],
    ]
      .filter(([k]) => !keys.has(k) && !(k === 'quantity' && keys.has('qty')) && !(k === 'sku' && keys.has('newproductname')))
      .map(([, l]) => l);
    const skus = [...new Set(rows.map((r) => text(r.cells.sku)?.toUpperCase()).filter((s): s is string => !!s))];
    const [variants, categories, storefronts, { pricing }] = await Promise.all([
      this.prisma.productVariant.findMany({
        where: { sku: { in: skus, mode: 'insensitive' } },
        select: { sku: true, attributes: true, product: { select: { name: true, costPrice: true, categoryId: true } } },
      }),
      this.prisma.category.findMany({ select: { id: true, name: true, skuPrefix: true } }),
      this.storefronts(),
      readCatalogueSettings(this.prisma),
    ]);
    const bySku = new Map(variants.map((v) => [v.sku.toUpperCase(), v]));
    // A product SKU whose product has variants (RG012 → RG012-01…) gets a pointer to the variant SKUs.
    const parents = await this.prisma.product.findMany({
      where: { sku: { in: skus.filter((s) => !bySku.has(s)), mode: 'insensitive' } },
      select: { sku: true, variants: { select: { sku: true }, orderBy: { sku: 'asc' }, take: 3 } },
    });
    const variantHint = new Map(parents.map((p) => [p.sku.toUpperCase(), p.variants.map((v) => v.sku)]));
    const findCategory = (v: string | undefined) =>
      v ? categories.find((c) => c.skuPrefix.toUpperCase() === v.toUpperCase() || c.name.toLowerCase() === v.toLowerCase()) : undefined;
    const priceCols = storefronts.map((s) => ({
      s,
      key: [headerKey(s.name), headerKey(s.slug)].map((n) => `${n}price`).find((k) => keys.has(k)),
    }));

    /** Weight, sale price and brand prices of a row, with the calculated purchase price when the sheet gives none. */
    const readPrices = (cells: SheetRow['cells'], categoryId: string | undefined, errors: string[]) => {
      const weightGrams = weight(cells, errors);
      const byHand = new Map<string, number>();
      for (const { s, key } of priceCols) {
        const price = key ? num(cells[key], `${s.name} price`, errors, { min: 0 }) : undefined;
        if (price !== undefined) byHand.set(s.id, price);
      }
      const baseId = pricing.baseStorefrontId;
      const salePrice =
        num(cells.saleprice ?? cells.sellingprice, 'Sale price', errors, { min: 0 }) ?? (baseId ? byHand.get(baseId) : undefined);
      const calculated = salePrice === undefined ? undefined : calculatePrices(pricing, categoryId, salePrice);
      // Only prices typed in the sheet; the purchase form shows the calculated ones and lets people change them.
      const prices = [...byHand].filter(([id]) => id !== baseId).map(([storefrontId, price]) => ({ storefrontId, price }));
      return { weightGrams, salePrice, prices, cost: calculated?.cost };
    };

    const vendors: PurchaseVendorPreview[] = [];
    let vendor: number | undefined;
    /** Rows with no vendor belong to the one above. */
    const readVendor = (cells: SheetRow['cells'], errors: string[]) => {
      const name = text(cells.vendorfirmname ?? cells.vendorname ?? cells.vendor ?? cells.suppliername ?? cells.supplier);
      const gstin = text(cells.gstno ?? cells.gstin ?? cells.gst)
        ?.replace(/\s/g, '')
        .toUpperCase();
      const phone = text(cells.mobileno ?? cells.mobile ?? cells.phone);
      const address = text(cells.address ?? cells.vendoraddress);
      if (gstin && !GSTIN_RE.test(gstin)) errors.push(`GST no. "${gstin}" must have 15 characters, like 24ABCDE1234F1Z5`);
      if (!name) {
        if ((gstin || phone || address) && vendor === undefined) errors.push('Vendor firm name is missing');
        return vendor;
      }
      const at = vendors.findIndex((v) => v.name.toLowerCase() === name.toLowerCase() && (!gstin || !v.gstin || v.gstin === gstin));
      const known = vendors[at];
      if (!known) {
        vendors.push({ name, gstin, phone, address });
        vendor = vendors.length - 1;
      } else {
        known.gstin ??= gstin;
        known.phone ??= phone;
        known.address ??= address;
        vendor = at;
      }
      return vendor;
    };

    const counts = new Map<string, number>();
    const lines: PurchaseLinePreview[] = rows.map(({ row, cells }) => {
      const errors: string[] = [];
      const warnings: string[] = [];
      const skuText = text(cells.sku)?.toUpperCase();
      const newName = text(cells.newproductname ?? cells.productname ?? cells.name);
      const vendorIndex = readVendor(cells, errors);
      if (!skuText && newName) {
        const categoryText = text(cells.category);
        const category = findCategory(categoryText);
        if (!categoryText) errors.push('Category is missing for the new product');
        else if (!category) errors.push(`No category called ${categoryText}`);
        const attributes = parseVariation(text(cells.variation ?? cells.variations), errors);
        const quantity = num(cells.quantity ?? cells.qty, 'Quantity', errors, { min: 1, int: true });
        if (quantity === undefined && !errors.some((e) => e.startsWith('Quantity'))) errors.push('Quantity is missing');
        const { cost, ...prices } = readPrices(cells, category?.id, errors);
        const typedCost = num(cells.unitcost ?? cells.cost ?? cells.rate, 'Unit cost', errors, { min: 0 });
        const unitCost = typedCost ?? cost;
        if (unitCost === undefined && !errors.some((e) => e.startsWith('Unit cost')))
          errors.push('Unit cost is missing for the new product');
        else if (typedCost === undefined && cost !== undefined) warnings.push(`Unit cost from your price rule: ₹${cost}`);
        const attrs = Object.values(attributes).join(' / ');
        return {
          row,
          name: `${newName}${attrs ? ` (${attrs})` : ''}`,
          quantity,
          unitCost,
          costCalculated: typedCost === undefined && cost !== undefined,
          ...prices,
          vendor: vendorIndex,
          newProduct: category ? { name: newName, categoryId: category.id, categoryName: category.name, attributes } : undefined,
          errors,
          warnings,
        };
      }
      const v = skuText ? bySku.get(skuText) : undefined;
      if (!skuText) errors.push('Give a SKU, or a new product name and category');
      else if (!v && variantHint.get(skuText)?.length)
        errors.push(`${skuText} has variants: use a variant SKU such as ${variantHint.get(skuText)!.join(', ')}`);
      else if (!v) errors.push(`No product with SKU ${skuText}`);
      const quantity = num(cells.quantity ?? cells.qty, 'Quantity', errors, { min: 1, int: true });
      if (quantity === undefined && !errors.some((e) => e.startsWith('Quantity'))) errors.push('Quantity is missing');
      const { cost, ...prices } = readPrices(cells, v?.product.categoryId, errors);
      const typedCost = num(cells.unitcost ?? cells.cost ?? cells.rate, 'Unit cost', errors, { min: 0 });
      let unitCost = typedCost ?? cost;
      if (typedCost === undefined && cost !== undefined) warnings.push(`Unit cost from your price rule: ₹${cost}`);
      if (unitCost === undefined && v) {
        unitCost = Number(v.product.costPrice);
        warnings.push(`Unit cost taken from the product: ₹${unitCost}`);
      }
      if (skuText) counts.set(skuText, (counts.get(skuText) ?? 0) + 1);
      const attrs = v ? Object.values((v.attributes ?? {}) as Record<string, string>).join(' / ') : '';
      return {
        row,
        sku: v?.sku ?? skuText,
        name: v ? `${v.product.name}${attrs ? ` (${attrs})` : ''}` : undefined,
        quantity,
        unitCost,
        costCalculated: typedCost === undefined && cost !== undefined,
        ...prices,
        vendor: vendorIndex,
        errors,
        warnings,
      };
    });
    for (const l of lines)
      if (l.sku && (counts.get(l.sku.toUpperCase()) ?? 0) > 1) l.warnings.push('This SKU appears on more than one row');
    return { columnsMissing, vendors, total: lines.length, valid: lines.filter((l) => !l.errors.length).length, lines };
  }
}
