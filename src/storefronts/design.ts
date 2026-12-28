import { z } from 'zod';

/**
 * Everything a brand's website looks like and says, edited from the admin "Storefront studio".
 * Stored in Storefront.theme (older keys colors.primary, logoUrl and tagline keep working).
 * Every field has a default so a brand without any design still renders a complete site.
 */

const text = (max = 200) => z.string().trim().max(max);
const url = z.string().trim().max(1000);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #8f6d31');

export const HEADING_FONTS = ['Fraunces', 'Playfair Display', 'Cormorant Garamond', 'Marcellus', 'Cinzel', 'Jost'] as const;
export const BODY_FONTS = ['Inter', 'Jost', 'DM Sans', 'Poppins', 'Lato'] as const;

const linkSchema = z.object({ label: text(60), url, newTab: z.boolean().default(false) });
const menuItemSchema = linkSchema.extend({ children: z.array(linkSchema).max(20).default([]) });

export const designSchema = z.object({
  colors: z
    .object({
      primary: color.default('#8f6d31'),
      accent: color.default('#1c1917'),
      background: color.default('#faf8f5'),
      text: color.default('#1c1917'),
    })
    .default({ primary: '#8f6d31', accent: '#1c1917', background: '#faf8f5', text: '#1c1917' }),
  fonts: z
    .object({ heading: z.enum(HEADING_FONTS).default('Fraunces'), body: z.enum(BODY_FONTS).default('Inter') })
    .default({ heading: 'Fraunces', body: 'Inter' }),
  logoUrl: url.optional(),
  faviconUrl: url.optional(),
  tagline: text(160).optional(),
  corners: z.enum(['sharp', 'soft', 'round']).default('soft'),
  buttons: z.enum(['solid', 'outline', 'pill']).default('pill'),
  productCard: z
    .object({
      imageRatio: z.enum(['1/1', '4/5', '3/4']).default('4/5'),
      showSecondImageOnHover: z.boolean().default(true),
      showCategory: z.boolean().default(true),
    })
    .default({ imageRatio: '4/5', showSecondImageOnHover: true, showCategory: true }),
  announcement: z
    .object({
      enabled: z.boolean().default(true),
      messages: z.array(text(140)).max(5).default([]),
      background: color.optional(),
      link: url.optional(),
    })
    .default({ enabled: true, messages: [] }),
  header: z
    .object({
      menu: z.array(menuItemSchema).max(12).default([]),
      sticky: z.boolean().default(true),
      showSearch: z.boolean().default(true),
      logoAlign: z.enum(['left', 'center']).default('left'),
    })
    .default({ menu: [], sticky: true, showSearch: true, logoAlign: 'left' }),
  footer: z
    .object({
      about: text(400).optional(),
      columns: z
        .array(z.object({ title: text(40), links: z.array(linkSchema).max(12).default([]) }))
        .max(4)
        .default([]),
      copyright: text(160).optional(),
      showPaymentIcons: z.boolean().default(true),
    })
    .default({ columns: [], showPaymentIcons: true }),
  social: z
    .object({
      instagram: url.optional(),
      facebook: url.optional(),
      youtube: url.optional(),
      pinterest: url.optional(),
      whatsapp: text(20).optional(),
    })
    .default({}),
  contact: z
    .object({ phone: text(30).optional(), email: text(120).optional(), address: text(300).optional(), hours: text(120).optional() })
    .default({}),
  filters: z
    .object({
      showCategory: z.boolean().default(true),
      showPrice: z.boolean().default(true),
      showInStock: z.boolean().default(true),
      /** Attribute names from categories, e.g. Colour, Size, Plating. */
      attributes: z.array(text(40)).max(10).default([]),
      priceRanges: z
        .array(z.object({ label: text(40), min: z.number().min(0).optional(), max: z.number().min(0).optional() }))
        .max(8)
        .default([]),
      sorts: z
        .array(z.enum(['newest', 'price_asc', 'price_desc', 'name_asc']))
        .min(1)
        .default(['newest', 'price_asc', 'price_desc']),
      defaultSort: z.enum(['newest', 'price_asc', 'price_desc', 'name_asc']).default('newest'),
      pageSize: z.number().int().min(8).max(60).default(24),
    })
    .default({
      showCategory: true,
      showPrice: true,
      showInStock: true,
      attributes: [],
      priceRanges: [],
      sorts: ['newest', 'price_asc', 'price_desc'],
      defaultSort: 'newest',
      pageSize: 24,
    }),
  seo: z.object({ title: text(70).optional(), description: text(170).optional(), imageUrl: url.optional() }).default({}),
  /** Extra code for analytics (Google tag id, Meta pixel id). */
  tracking: z.object({ googleTagId: text(40).optional(), metaPixelId: text(40).optional() }).default({}),
});
export type StoreDesign = z.infer<typeof designSchema>;

/** Reads a stored theme, upgrading the older {colors.primary, logoUrl, tagline} shape, and fills defaults. */
export function readDesign(theme: unknown): StoreDesign {
  const raw = (theme && typeof theme === 'object' ? theme : {}) as Record<string, unknown>;
  const parsed = designSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  // Keep what is valid: drop keys that fail, one by one.
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (designSchema.shape[k as keyof typeof designSchema.shape]?.safeParse(v).success) cleaned[k] = v;
  }
  const colors = raw.colors as { primary?: string } | undefined;
  if (!cleaned.colors && colors?.primary && /^#[0-9a-fA-F]{6}$/.test(colors.primary)) cleaned.colors = { primary: colors.primary };
  return designSchema.parse(cleaned);
}

/* ---------- Page sections ---------- */

const base = { id: z.string().min(1).max(40), enabled: z.boolean().default(true) };
const button = { buttonLabel: text(40).optional(), buttonUrl: url.optional() };

export const sectionSchema = z.discriminatedUnion('type', [
  z.object({
    ...base,
    type: z.literal('hero'),
    height: z.enum(['small', 'medium', 'large']).default('large'),
    autoplaySeconds: z.number().int().min(0).max(30).default(6),
    slides: z
      .array(
        z.object({
          imageUrl: url.optional(),
          mobileImageUrl: url.optional(),
          eyebrow: text(60).optional(),
          heading: text(120).optional(),
          text: text(300).optional(),
          align: z.enum(['left', 'center', 'right']).default('left'),
          darken: z.number().min(0).max(80).default(30),
          ...button,
        }),
      )
      .min(1)
      .max(8),
  }),
  z.object({
    ...base,
    type: z.literal('banner'),
    imageUrl: url.optional(),
    mobileImageUrl: url.optional(),
    heading: text(120).optional(),
    text: text(300).optional(),
    background: color.optional(),
    link: url.optional(),
    ...button,
  }),
  z.object({
    ...base,
    type: z.literal('categories'),
    title: text(80).optional(),
    /** Empty = every category with products. */
    slugs: z.array(text(80)).max(24).default([]),
    style: z.enum(['tiles', 'circles']).default('tiles'),
  }),
  z.object({
    ...base,
    type: z.literal('products'),
    title: text(80).optional(),
    source: z.enum(['newest', 'category', 'skus', 'price_low', 'price_high']).default('newest'),
    category: text(80).optional(),
    skus: z.array(text(60)).max(48).default([]),
    limit: z.number().int().min(2).max(48).default(8),
    layout: z.enum(['grid', 'carousel']).default('grid'),
    viewAllUrl: url.optional(),
  }),
  z.object({
    ...base,
    type: z.literal('features'),
    title: text(80).optional(),
    items: z
      .array(z.object({ title: text(60), text: text(160).optional() }))
      .min(1)
      .max(6),
  }),
  z.object({
    ...base,
    type: z.literal('imageText'),
    imageUrl: url.optional(),
    imageSide: z.enum(['left', 'right']).default('left'),
    eyebrow: text(60).optional(),
    heading: text(120).optional(),
    body: text(2000).optional(),
    ...button,
  }),
  z.object({
    ...base,
    type: z.literal('text'),
    heading: text(120).optional(),
    /** Plain paragraphs; a blank line starts a new one, **bold** and [links](url) work. */
    body: text(20000).optional(),
    align: z.enum(['left', 'center']).default('left'),
    width: z.enum(['narrow', 'wide']).default('narrow'),
  }),
  z.object({
    ...base,
    type: z.literal('gallery'),
    title: text(80).optional(),
    columns: z.number().int().min(2).max(6).default(4),
    images: z
      .array(z.object({ url, link: url.optional(), caption: text(80).optional() }))
      .min(1)
      .max(24),
  }),
  z.object({
    ...base,
    type: z.literal('testimonials'),
    title: text(80).optional(),
    items: z
      .array(z.object({ quote: text(400), name: text(60), place: text(60).optional() }))
      .min(1)
      .max(12),
  }),
  z.object({
    ...base,
    type: z.literal('faq'),
    title: text(80).optional(),
    items: z
      .array(z.object({ q: text(200), a: text(2000) }))
      .min(1)
      .max(30),
  }),
  z.object({
    ...base,
    type: z.literal('contact'),
    title: text(80).optional(),
    text: text(400).optional(),
    showMap: z.boolean().default(false),
    mapQuery: text(200).optional(),
  }),
  z.object({
    ...base,
    type: z.literal('offers'),
    title: text(80).optional(),
    text: text(300).optional(),
  }),
  z.object({
    ...base,
    type: z.literal('posts'),
    title: text(80).optional(),
    /** Only posts with this tag; empty = the latest posts. */
    tag: text(40).optional(),
    limit: z.number().int().min(1).max(12).default(3),
  }),
]);
export type StoreSection = z.infer<typeof sectionSchema>;

export const pageSchema = z.object({
  title: text(120).min(1),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and dashes'),
  sections: z.array(sectionSchema).max(40).default([]),
  seo: z.object({ title: text(70).optional(), description: text(170).optional(), imageUrl: url.optional() }).default({}),
  isPublished: z.boolean().default(true),
});
export type StorePageInput = z.infer<typeof pageSchema>;

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(120)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and dashes');

export const postSchema = z.object({
  title: text(160).min(1),
  slug: slugSchema,
  excerpt: text(400).default(''),
  coverUrl: url.nullable().optional(),
  body: z.string().max(100_000).default(''),
  tags: z.array(text(40).min(1)).max(12).default([]),
  author: text(80).default(''),
  productSkus: z.array(text(60).min(1)).max(12).default([]),
  seo: z.object({ title: text(70).optional(), description: text(170).optional(), imageUrl: url.optional() }).default({}),
  isPublished: z.boolean().default(false),
  /** Back- or forward-date a post; defaults to the moment it is first published. */
  publishedAt: z.coerce.date().nullable().optional(),
});
export type BlogPostInput = z.infer<typeof postSchema>;

/** "Diwali gift guide 2026!" → "diwali-gift-guide-2026" */
export function slugify(s: string) {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

const sid = () => Math.random().toString(36).slice(2, 10);

/** The home page a brand starts with: the same look the storefront had before the studio. */
export function defaultHomeSections(sf: { name: string; businessModel: string; defaultMoq: number; tagline?: string }): StoreSection[] {
  const b2b = sf.businessModel !== 'D2C';
  return [
    {
      id: sid(),
      enabled: true,
      type: 'hero',
      height: 'large',
      autoplaySeconds: 6,
      slides: [
        {
          eyebrow: b2b ? 'For retailers & resellers' : 'The new collection',
          heading: sf.tagline ?? (b2b ? 'Trend-led jewellery, priced for your shop' : 'Everyday jewellery, made to be noticed'),
          text: b2b
            ? 'Hundreds of ready-stock designs at wholesale prices, updated every week.'
            : 'Handpicked designs with a premium finish, at prices that let you collect them all.',
          align: 'left',
          darken: 30,
          buttonLabel: b2b ? 'Browse catalogue' : 'Shop the collection',
          buttonUrl: '/shop',
        },
      ],
    },
    {
      id: sid(),
      enabled: true,
      type: 'features',
      items: (b2b
        ? ['Factory-direct wholesale rates', `MOQ from ${sf.defaultMoq} pieces`, 'New designs every week', 'Dispatch in 48 hours']
        : ['Skin-friendly, nickel-free', 'Anti-tarnish finish', 'Free shipping on prepaid', '7-day easy returns']
      ).map((title) => ({ title })),
    },
    { id: sid(), enabled: true, type: 'categories', title: 'Shop by category', slugs: [], style: 'tiles' },
    {
      id: sid(),
      enabled: true,
      type: 'products',
      title: 'New arrivals',
      source: 'newest',
      skus: [],
      limit: 8,
      layout: 'grid',
      viewAllUrl: '/shop',
    },
  ];
}

/** Starter pages every brand gets: About, Contact and the usual policies. */
export function defaultPages(sf: { name: string }): StorePageInput[] {
  const t = (heading: string, body: string): StoreSection => ({
    id: sid(),
    enabled: true,
    type: 'text',
    heading,
    body,
    align: 'left',
    width: 'narrow',
  });
  return [
    {
      title: 'About us',
      slug: 'about',
      sections: [t('About us', `${sf.name} brings you jewellery designed to be worn every day.`)],
      seo: {},
      isPublished: true,
    },
    {
      title: 'Contact us',
      slug: 'contact',
      sections: [
        { id: sid(), enabled: true, type: 'contact', title: 'Contact us', text: 'We reply within one working day.', showMap: false },
      ],
      seo: {},
      isPublished: true,
    },
    {
      title: 'Shipping policy',
      slug: 'shipping-policy',
      sections: [t('Shipping policy', 'Orders are dispatched within 2 working days.')],
      seo: {},
      isPublished: true,
    },
    {
      title: 'Returns & refunds',
      slug: 'returns',
      sections: [t('Returns & refunds', 'Unused items can be returned within 7 days of delivery.')],
      seo: {},
      isPublished: true,
    },
    {
      title: 'Privacy policy',
      slug: 'privacy-policy',
      sections: [t('Privacy policy', 'We only use your details to process your orders.')],
      seo: {},
      isPublished: true,
    },
    {
      title: 'Terms & conditions',
      slug: 'terms',
      sections: [t('Terms & conditions', 'By ordering you agree to these terms.')],
      seo: {},
      isPublished: true,
    },
  ];
}
