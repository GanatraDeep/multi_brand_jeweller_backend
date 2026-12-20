import { Controller, Get, Headers, NotFoundException, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../common/decorators';
import { paginate } from '../common/pagination';
import { ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorefrontsService } from '../storefronts/storefronts.service';
import { pickImages, presentPrice } from './store-presenter';

const productsQuery = z.object({
  category: z.string().optional(),
  search: z.string().optional(),
  sort: z.enum(['newest', 'price_asc', 'price_desc']).default('newest'),
  minPrice: z.coerce.number().optional(),
  maxPrice: z.coerce.number().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(24),
});

interface StoreHeaders {
  'x-storefront'?: string;
  'x-storefront-host'?: string;
  host?: string;
}

/**
 * Public API used by every storefront. The brand is resolved per request from
 * `X-Storefront` (slug), `X-Storefront-Host` (sent by the Next.js server) or the Host header.
 */
@Public()
@Controller('store')
export class StoreController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storefronts: StorefrontsService,
  ) {}

  private async storefront(h: StoreHeaders) {
    const sf = h['x-storefront']
      ? await this.storefronts.resolveBySlug(h['x-storefront'])
      : await this.storefronts.resolveByHost(h['x-storefront-host'] ?? h.host ?? '');
    if (!sf) throw new NotFoundException('Unknown storefront');
    return sf;
  }

  /** Caddy on-demand TLS asks this before issuing a certificate for a brand domain. */
  @Get('domain-check')
  async domainCheck(@Query('domain') domain = '') {
    const sf = await this.storefronts.resolveByHost(domain);
    if (!sf) throw new NotFoundException();
    return { ok: true };
  }

  @Get('config')
  async config(@Headers() h: StoreHeaders) {
    const sf = await this.storefront(h);
    const settings = (sf.settings ?? {}) as Record<string, unknown>;
    return {
      id: sf.id,
      name: sf.name,
      slug: sf.slug,
      businessModel: sf.businessModel,
      priceDisplay: sf.priceDisplay,
      defaultMoq: sf.defaultMoq,
      theme: sf.theme,
      settings: (settings.public ?? {}) as Record<string, unknown>,
    };
  }

  @Get('categories')
  async categories(@Headers() h: StoreHeaders) {
    const sf = await this.storefront(h);
    return this.prisma.category.findMany({
      where: { isActive: true, products: { some: { status: 'ACTIVE', storefronts: { some: { storefrontId: sf.id, isVisible: true } } } } },
      select: {
        id: true,
        name: true,
        slug: true,
        imageUrl: true,
        attributes: { select: { name: true, values: true }, orderBy: { sortOrder: 'asc' } },
      },
      orderBy: { name: 'asc' },
    });
  }

  @Get('products')
  async products(@Headers() h: StoreHeaders, @Query(new ZodPipe(productsQuery)) q: z.infer<typeof productsQuery>) {
    const sf = await this.storefront(h);
    const where: Prisma.StorefrontProductWhereInput = {
      storefrontId: sf.id,
      isVisible: true,
      price: { gte: q.minPrice, lte: q.maxPrice },
      product: {
        status: 'ACTIVE',
        category: q.category ? { slug: q.category } : undefined,
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
      },
    };
    const orderBy: Prisma.StorefrontProductOrderByWithRelationInput =
      q.sort === 'price_asc' ? { price: 'asc' } : q.sort === 'price_desc' ? { price: 'desc' } : { product: { createdAt: 'desc' } };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.storefrontProduct.findMany({ where, orderBy, include: listingInclude, ...paginate(q.page, q.pageSize) }),
      this.prisma.storefrontProduct.count({ where }),
    ]);
    return { items: rows.map((r) => present(r, sf)), total, page: q.page, pageSize: q.pageSize };
  }

  @Get('products/:sku')
  async product(@Headers() h: StoreHeaders, @Param('sku') sku: string) {
    const sf = await this.storefront(h);
    const row = await this.prisma.storefrontProduct.findFirst({
      where: { storefrontId: sf.id, isVisible: true, product: { sku, status: 'ACTIVE' } },
      include: listingInclude,
    });
    if (!row) throw new NotFoundException();
    return present(row, sf);
  }
}

const listingInclude = {
  product: {
    include: {
      category: { select: { name: true, slug: true } },
      images: { orderBy: { sortOrder: 'asc' } },
      variants: { where: { isActive: true }, select: { sku: true, attributes: true, stockQuantity: true } },
    },
  },
} satisfies Prisma.StorefrontProductInclude;

type ListingRow = Prisma.StorefrontProductGetPayload<{ include: typeof listingInclude }>;

function present(r: ListingRow, sf: { priceDisplay: 'ACTUAL_AND_DISCOUNTED' | 'DISCOUNTED_ONLY' | 'ACTUAL_ONLY'; defaultMoq: number }) {
  const p = r.product;
  return {
    sku: p.sku,
    name: p.name,
    description: p.description,
    category: p.category,
    isNew: Date.now() - p.createdAt.getTime() < 30 * 24 * 3600 * 1000,
    ...presentPrice(Number(r.price), Number(r.discountPercent), sf.priceDisplay),
    moq: r.moq ?? sf.defaultMoq,
    images: pickImages(p.images, r.imageIds, r.randomizeImages).map((i) => ({ url: i.url, alt: i.alt ?? p.name })),
    variants: p.variants.map((v) => ({ sku: v.sku, attributes: v.attributes, inStock: !p.trackStock || v.stockQuantity > 0 })),
    /** Choices offered when stock is kept for the product as a whole, e.g. {"Size": ["6", "7"]}. */
    options: p.options as Record<string, string[]>,
    inStock: !p.trackStock || p.variants.some((v) => v.stockQuantity > 0),
  };
}
