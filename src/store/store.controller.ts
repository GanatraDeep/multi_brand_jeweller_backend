import { Controller, Get, Headers, NotFoundException, Param, Query } from '@nestjs/common';
import { z } from 'zod';
import { readProgram } from '../affiliates/program';
import { Public } from '../common/decorators';
import { paginate } from '../common/pagination';
import { ZodPipe } from '../common/zod.pipe';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorefrontsService } from '../storefronts/storefronts.service';
import { publicCheckout } from '../storefronts/checkout-settings';
import { describe, toRule } from '../storefronts/discounts';
import { readDesign, type StoreDesign } from '../storefronts/design';
import { ensurePages, liveDesign, starterMenus } from '../storefronts/studio.controller';
import { StoreAccessService } from './access.service';
import { pickImages, presentPrice } from './store-presenter';

/** "Colour:Gold|Silver;Size:7" → [["Colour", ["Gold", "Silver"]], ["Size", ["7"]]] */
function parseAttrs(raw?: string): [string, string[]][] {
  if (!raw) return [];
  return raw
    .split(';')
    .map((part) => {
      const i = part.indexOf(':');
      return [
        part.slice(0, i).trim(),
        part
          .slice(i + 1)
          .split('|')
          .map((v) => v.trim())
          .filter(Boolean),
      ] as [string, string[]];
    })
    .filter(([name, values]) => name && values.length)
    .slice(0, 10);
}

const blogQuery = z.object({
  tag: z.string().trim().max(40).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(48).default(12),
});

const postCard = {
  slug: true,
  title: true,
  excerpt: true,
  coverUrl: true,
  tags: true,
  author: true,
  publishedAt: true,
} satisfies Prisma.BlogPostSelect;

const productsQuery = z.object({
  category: z.string().optional(),
  search: z.string().optional(),
  sort: z.enum(['newest', 'price_asc', 'price_desc', 'name_asc']).default('newest'),
  /** Attribute filters as "Colour:Gold|Silver;Size:7". */
  attrs: z.string().max(500).optional(),
  inStock: z.coerce.boolean().optional(),
  /** Comma-separated SKUs, for hand-picked product sections. */
  skus: z.string().max(3000).optional(),
  minPrice: z.coerce.number().optional(),
  maxPrice: z.coerce.number().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(24),
});

interface StoreHeaders {
  'x-storefront'?: string;
  'x-storefront-host'?: string;
  host?: string;
  authorization?: string;
  'x-store-access'?: string;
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
    private readonly access: StoreAccessService,
  ) {}

  private async storefront(h: StoreHeaders) {
    const sf = h['x-storefront']
      ? await this.storefronts.resolveBySlug(h['x-storefront'])
      : await this.storefronts.resolveByHost(h['x-storefront-host'] ?? h.host ?? '');
    if (!sf) throw new NotFoundException('Unknown storefront');
    return sf;
  }

  /** The brand, for a visitor who may see its products. Private brands refuse everyone else. */
  private async shop(h: StoreHeaders) {
    const sf = await this.storefront(h);
    await this.access.require(sf, h);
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
    const { open } = await this.access.visitor(sf, h);
    const design = open ? await liveDesign(this.prisma, sf) : closedDesign(sf.theme);
    const checkout = publicCheckout(sf.settings);
    const program = await this.prisma.affiliateProgram.findUnique({ where: { storefrontId: sf.id } });
    return {
      id: sf.id,
      name: sf.name,
      slug: sf.slug,
      businessModel: sf.businessModel,
      priceDisplay: sf.priceDisplay,
      defaultMoq: sf.defaultMoq,
      theme: design,
      settings: (settings.public ?? {}) as Record<string, unknown>,
      // A private brand's bag is sent as a request: no payment method is needed, and none is offered.
      checkout: sf.isPrivate ? { ...checkout, enabled: open, methods: [] } : checkout,
      access: { private: sf.isPrivate, open },
      /** Null when the brand has no affiliate program; `open` when anyone can apply. */
      affiliates: program?.isEnabled ? { open: readProgram(program).selfRegister } : null,
    };
  }

  /** A published page: "home" or a custom page such as "about". */
  @Get('pages/:slug')
  async page(@Headers() h: StoreHeaders, @Param('slug') slug: string) {
    const sf = await this.storefront(h);
    await ensurePages(this.prisma, sf.id);
    const page = await this.prisma.storePage.findFirst({ where: { storefrontId: sf.id, slug, isPublished: true } });
    if (!page) throw new NotFoundException();
    const sections = (Array.isArray(page.sections) ? page.sections : []) as { type: string; enabled?: boolean }[];
    const { open } = await this.access.visitor(sf, h);
    const shown = sections.filter((s) => s.enabled !== false && (open || !hiddenSections(slug).has(s.type)));
    return { slug: page.slug, title: page.title, seo: page.seo, sections: shown };
  }

  /** Live posts: published, with a publish date that has come. */
  private livePosts(storefrontId: string): Prisma.BlogPostWhereInput {
    return { storefrontId, isPublished: true, publishedAt: { lte: new Date() } };
  }

  @Get('blog')
  async blog(@Headers() h: StoreHeaders, @Query(new ZodPipe(blogQuery)) q: z.infer<typeof blogQuery>) {
    const sf = await this.storefront(h);
    const live = this.livePosts(sf.id);
    const where: Prisma.BlogPostWhereInput = { ...live, ...(q.tag && { tags: { has: q.tag } }) };
    const [items, total, tagRows] = await Promise.all([
      this.prisma.blogPost.findMany({ where, select: postCard, orderBy: { publishedAt: 'desc' }, ...paginate(q.page, q.pageSize) }),
      this.prisma.blogPost.count({ where }),
      this.prisma.blogPost.findMany({ where: live, select: { tags: true } }),
    ]);
    const counts = new Map<string, number>();
    for (const t of tagRows.flatMap((r) => r.tags)) counts.set(t, (counts.get(t) ?? 0) + 1);
    const tags = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, count]) => ({ name, count }));
    return { items, total, page: q.page, pageSize: q.pageSize, tags };
  }

  @Get('blog/:slug')
  async post(@Headers() h: StoreHeaders, @Param('slug') slug: string) {
    const sf = await this.storefront(h);
    const live = this.livePosts(sf.id);
    const post = await this.prisma.blogPost.findFirst({
      where: { ...live, slug },
      select: { ...postCard, body: true, productSkus: true, seo: true },
    });
    if (!post) throw new NotFoundException();
    const related = await this.prisma.blogPost.findMany({
      where: { ...live, slug: { not: slug }, ...(post.tags.length && { tags: { hasSome: post.tags } }) },
      select: postCard,
      orderBy: { publishedAt: 'desc' },
      take: 3,
    });
    const { open } = await this.access.visitor(sf, h);
    return { ...post, productSkus: open ? post.productSkus : [], related };
  }

  /** Offers the brand shows on its website: running sales and public coupon codes. */
  @Get('offers')
  async offers(@Headers() h: StoreHeaders) {
    const sf = await this.shop(h);
    const now = new Date();
    const rows = await this.prisma.discount.findMany({
      where: {
        storefrontId: sf.id,
        isActive: true,
        showOnSite: true,
        affiliateId: null,
        AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
      },
      orderBy: [{ kind: 'asc' }, { createdAt: 'desc' }],
    });
    const names = new Map((await this.prisma.category.findMany({ select: { slug: true, name: true } })).map((c) => [c.slug, c.name]));
    return rows
      .filter((d) => d.usageLimit === null || d.usedCount < d.usageLimit)
      .map((d) => {
        const r = toRule(d);
        return {
          id: d.id,
          name: d.name,
          kind: d.kind,
          code: d.code,
          type: d.type,
          value: r.value,
          minOrder: r.minOrder,
          scope: d.scope,
          categorySlugs: d.categorySlugs,
          productSkus: d.productSkus,
          endsAt: d.endsAt,
          firstOrderOnly: d.firstOrderOnly,
          summary: describe(r, names),
        };
      });
  }

  @Get('categories')
  async categories(@Headers() h: StoreHeaders) {
    const sf = await this.shop(h);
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
    const sf = await this.shop(h);
    const skus = q.skus
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const attrFilters: Prisma.ProductWhereInput[] = parseAttrs(q.attrs).map(([name, values]) => ({
      OR: [
        ...values.map((v) => ({ variants: { some: { isActive: true, attributes: { path: [name], equals: v } } } })),
        ...values.map((v) => ({ options: { path: [name], array_contains: [v] } })),
      ],
    }));
    const where: Prisma.StorefrontProductWhereInput = {
      storefrontId: sf.id,
      isVisible: true,
      price: { gte: q.minPrice, lte: q.maxPrice },
      product: {
        status: 'ACTIVE',
        category: q.category ? { slug: q.category } : undefined,
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
        ...(skus?.length ? { sku: { in: skus } } : {}),
        AND: [
          ...attrFilters,
          ...(q.inStock ? [{ OR: [{ trackStock: false }, { variants: { some: { isActive: true, stockQuantity: { gt: 0 } } } }] }] : []),
        ],
      },
    };
    const orderBy: Prisma.StorefrontProductOrderByWithRelationInput =
      q.sort === 'price_asc'
        ? { price: 'asc' }
        : q.sort === 'price_desc'
          ? { price: 'desc' }
          : q.sort === 'name_asc'
            ? { product: { name: 'asc' } }
            : { product: { createdAt: 'desc' } };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.storefrontProduct.findMany({ where, orderBy, include: listingInclude, ...paginate(q.page, q.pageSize) }),
      this.prisma.storefrontProduct.count({ where }),
    ]);
    return { items: rows.map((r) => present(r, sf)), total, page: q.page, pageSize: q.pageSize };
  }

  @Get('products/:sku')
  async product(@Headers() h: StoreHeaders, @Param('sku') sku: string) {
    const sf = await this.shop(h);
    const row = await this.prisma.storefrontProduct.findFirst({
      where: { storefrontId: sf.id, isVisible: true, product: { sku, status: 'ACTIVE' } },
      include: listingInclude,
    });
    if (!row) throw new NotFoundException();
    return present(row, sf);
  }
}

/** Sections that show products, their photos or prices. Visitors of a private brand get pages without them. */
const PRODUCT_SECTIONS = ['categories', 'products', 'offers', 'gallery'];
/** The home page's own pictures are usually of the products too, so only its words are left. */
const HOME_SECTIONS = [...PRODUCT_SECTIONS, 'hero', 'banner', 'imageText'];
const hiddenSections = (slug: string) => new Set(slug === 'home' ? HOME_SECTIONS : PRODUCT_SECTIONS);

/** The design for a visitor who may not see the products: no shop links, category names or price ranges. */
function closedDesign(theme: unknown): StoreDesign {
  const design = starterMenus(readDesign(theme), []);
  const visible = (l: { url: string }) => !/^\/(shop|products|offers|bag|checkout)(\/|\?|#|$)/.test(l.url);
  return {
    ...design,
    header: {
      ...design.header,
      showSearch: false,
      menu: design.header.menu.filter(visible).map((m) => ({ ...m, children: m.children.filter(visible) })),
    },
    footer: {
      ...design.footer,
      columns: design.footer.columns.map((c) => ({ ...c, links: c.links.filter(visible) })).filter((c) => c.links.length),
    },
    filters: { ...design.filters, priceRanges: [] },
  };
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
