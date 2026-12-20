import { randomUUID } from 'node:crypto';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import writeXlsxFile, { type Row } from 'write-excel-file/node';
import { ApprovalRequiredException, ApprovalsService } from '../approvals/approvals.service';
import { type CategoryWrite, writeCategories } from '../catalog/category-writes';
import type { AuthUser } from '../common/decorators';
import { MediaService } from '../media/media.service';
import { PrismaService } from '../prisma/prisma.service';
import type { ProductInput } from '../products/products.schemas';
import { ProductsService } from '../products/products.service';
import { headerKey, list, num, readTable, text, yesNo } from './sheet';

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

export interface ImportJob {
  id: string;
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
  result?: ProductImportResult;
}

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

export interface PurchaseLinePreview {
  row: number;
  sku?: string;
  name?: string;
  quantity?: number;
  unitCost?: number;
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
      ['Cost price', 'Your buying cost per piece, in rupees.'],
      ['Track stock', 'Yes (default) or No. No is for made-to-order items: orders never check or reduce stock.'],
      ['Variant name / values', 'Optional. For example Size and "6, 7, 8" makes three variants: RG012-01, RG012-02 and RG012-03.'],
      ['Image links', 'Public image links separated by commas. The server downloads each one and stores it as compressed WebP.'],
      ['<Storefront> price', 'Selling price on that storefront. Leave it empty to keep the product off that storefront.'],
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
    const [{ headers, rows }, categories, storefronts, existing] = await Promise.all([
      readTable(buffer, filename),
      this.prisma.category.findMany({ select: { id: true, name: true, skuPrefix: true } }),
      this.storefronts(),
      this.prisma.product.findMany({ select: { name: true, categoryId: true } }),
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

    const out: ProductPreviewRow[] = rows.map(({ row, cells }) => {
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
      const costPrice = num(cells.costprice ?? cells.cost, 'Cost price', errors, { min: 0 }) ?? 0;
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
      for (const c of sfCols) {
        const price = c.price ? num(cells[c.price], `${c.s.name} price`, errors, { min: 0 }) : undefined;
        if (price === undefined) continue;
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
    const now = Date.now();
    for (const [id, j] of this.jobs) if (j.finishedAt && now - Date.parse(j.finishedAt) > KEEP_JOBS_MS) this.jobs.delete(id);
    const job: ImportJob = {
      id: randomUUID(),
      userId: opts.user.id,
      filename,
      status: 'running',
      total: preview.total,
      processed: 0,
      createdCount: 0,
      failedCount: 0,
      imagesDone: 0,
      imagesTotal: 0,
      startedAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.runProductImport(job, preview, filename, opts)
      .then((result) => {
        job.result = result;
        job.status = 'done';
      })
      .catch((e: Error) => {
        job.status = 'failed';
        job.error = e.message;
        this.log.error(`Product import ${job.id} failed: ${e.stack ?? e.message}`);
      })
      .finally(() => {
        job.finishedAt = new Date().toISOString();
      });
    return this.publicJob(job);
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

  /** Creates every valid row in sheet order; images download a few at a time ahead of the rows that need them. */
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
    const toHold: ProductInput[] = [];
    const rows = preview.inputs.map((r) => ({ ...r, skip: !r.input || (opts.skipExisting && r.exists) }));

    // Start every download now; the limiter keeps a few running at a time, and the same link is fetched once.
    const limit = limiter(IMAGE_CONCURRENCY);
    const byUrl = new Map<string, Promise<string>>();
    const download = (url: string) => {
      let p = byUrl.get(url);
      if (!p) {
        job.imagesTotal++;
        p = limit(() => this.media.importUrl(url, opts.baseUrl)).then(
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
    const images = rows.map((r) =>
      !r.skip && opts.downloadImages && r.input?.images.length ? r.input.images.map((img) => ({ img, url: download(img.url) })) : undefined,
    );

    for (const [i, r] of rows.entries()) {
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
    let sentForApproval = 0;
    if (held && toHold.length) {
      try {
        await this.approvals.gate(
          opts.user,
          'product.create',
          { summary: `Import ${toHold.length} products from ${filename ?? 'a sheet'}`, payload: { bulk: toHold } },
          async () => undefined,
        );
      } catch (e) {
        if (!(e instanceof ApprovalRequiredException)) throw e;
        sentForApproval = toHold.length;
      }
    }
    return { created, failed, skipped, existing, sentForApproval, columnsMissing: [] };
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

  async purchaseTemplate() {
    const sample = await this.prisma.productVariant.findMany({
      take: 2,
      orderBy: { sku: 'asc' },
      select: { sku: true, product: { select: { costPrice: true } } },
    });
    const category = await this.prisma.category.findFirst({ orderBy: { name: 'asc' }, select: { skuPrefix: true } });
    const rows: Row[] = (sample.length ? sample : [{ sku: 'RG001', product: { costPrice: 450 } }]).map((v, i) => [
      v.sku,
      10 * (i + 1),
      Number(v.product.costPrice),
      null,
      null,
      null,
    ]);
    const prefix = category?.skuPrefix ?? 'RG';
    rows.push(
      [null, 4, 520, 'Lotus Pearl Ring', prefix, 'Size: 6 | Color: Gold'],
      [null, 6, 520, 'Lotus Pearl Ring', prefix, 'Size: 7 | Color: Gold'],
    );
    return writeXlsxFile([
      {
        sheet: 'Purchase lines',
        data: [['SKU', 'Quantity *', 'Unit cost', 'New product name', 'Category', 'Variation'].map(bold), ...rows],
        columns: [{ width: 18 }, { width: 14 }, { width: 14 }, { width: 26 }, { width: 16 }, { width: 30 }],
        stickyRowsCount: 1,
      },
      {
        sheet: 'Help',
        data: [
          [bold('Column'), bold('What to enter')],
          ['SKU', 'For products you already have: the product or variant SKU from the label (for example RG012 or RG012-02).'],
          ['Quantity *', 'Pieces received.'],
          ['Unit cost', "Cost per piece. Leave empty to use the product's cost price. Required for new products."],
          [
            'New product name',
            'For a design bought for the first time: leave SKU empty and give its name. It is created with the purchase.',
          ],
          ['Category', 'New products only: the category name or SKU prefix (for example Rings or RG). The SKU is given automatically.'],
          [
            'Variation',
            'New products only, optional: one row per size or colour, like "Size: 6 | Color: Gold". Rows with the same name and category become one product.',
          ],
        ],
        columns: [{ width: 16 }, { width: 100 }],
      },
    ]).toBuffer();
  }

  /** Reads purchase lines (SKU, quantity, unit cost) and checks each SKU; the bill itself is saved from the purchase form. */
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
    const variants = await this.prisma.productVariant.findMany({
      where: { sku: { in: skus, mode: 'insensitive' } },
      select: { sku: true, attributes: true, product: { select: { name: true, costPrice: true } } },
    });
    const bySku = new Map(variants.map((v) => [v.sku.toUpperCase(), v]));
    // A product SKU whose product has variants (RG012 → RG012-01…) gets a pointer to the variant SKUs.
    const parents = await this.prisma.product.findMany({
      where: { sku: { in: skus.filter((s) => !bySku.has(s)), mode: 'insensitive' } },
      select: { sku: true, variants: { select: { sku: true }, orderBy: { sku: 'asc' }, take: 3 } },
    });
    const variantHint = new Map(parents.map((p) => [p.sku.toUpperCase(), p.variants.map((v) => v.sku)]));
    const categories = await this.prisma.category.findMany({ select: { id: true, name: true, skuPrefix: true } });
    const findCategory = (v: string | undefined) =>
      v ? categories.find((c) => c.skuPrefix.toUpperCase() === v.toUpperCase() || c.name.toLowerCase() === v.toLowerCase()) : undefined;
    const counts = new Map<string, number>();
    const lines: PurchaseLinePreview[] = rows.map(({ row, cells }) => {
      const errors: string[] = [];
      const warnings: string[] = [];
      const skuText = text(cells.sku)?.toUpperCase();
      const newName = text(cells.newproductname ?? cells.productname ?? cells.name);
      if (!skuText && newName) {
        const categoryText = text(cells.category);
        const category = findCategory(categoryText);
        if (!categoryText) errors.push('Category is missing for the new product');
        else if (!category) errors.push(`No category called ${categoryText}`);
        const attributes = parseVariation(text(cells.variation ?? cells.variations), errors);
        const quantity = num(cells.quantity ?? cells.qty, 'Quantity', errors, { min: 1, int: true });
        if (quantity === undefined && !errors.some((e) => e.startsWith('Quantity'))) errors.push('Quantity is missing');
        const unitCost = num(cells.unitcost ?? cells.cost ?? cells.rate, 'Unit cost', errors, { min: 0 });
        if (unitCost === undefined && !errors.some((e) => e.startsWith('Unit cost')))
          errors.push('Unit cost is missing for the new product');
        const attrs = Object.values(attributes).join(' / ');
        return {
          row,
          name: `${newName}${attrs ? ` (${attrs})` : ''}`,
          quantity,
          unitCost,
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
      let unitCost = num(cells.unitcost ?? cells.cost ?? cells.rate, 'Unit cost', errors, { min: 0 });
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
        errors,
        warnings,
      };
    });
    for (const l of lines)
      if (l.sku && (counts.get(l.sku.toUpperCase()) ?? 0) > 1) l.warnings.push('This SKU appears on more than one row');
    return { columnsMissing, total: lines.length, valid: lines.filter((l) => !l.errors.length).length, lines };
  }
}
