import { patchSchema } from '../common/zod.pipe';
import { z } from 'zod';

const money = z.number().min(0).multipleOf(0.01);
/** Grams per piece. */
export const weightSchema = z.number().positive().max(100_000).multipleOf(0.001);

export const listingSchema = z.object({
  storefrontId: z.uuid(),
  price: money,
  discountPercent: z.number().min(0).max(100).default(0),
  moq: z.number().int().min(1).nullable().optional(),
  isVisible: z.boolean().default(true),
  /** Image URLs (from `images`) in the order this storefront shows them; empty = all. */
  imageUrls: z.array(z.url()).default([]),
  randomizeImages: z.boolean().default(false),
});

export const productSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  categoryId: z.uuid(),
  status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).default('ACTIVE'),
  costPrice: money.default(0),
  weightGrams: weightSchema.nullable().optional(),
  images: z.array(z.object({ url: z.url(), alt: z.string().optional() })).default([]),
  /** Variant attribute sets, e.g. [{Size:"6"},{Size:"7"}]. Omit for a single-variant product. */
  variants: z.array(z.record(z.string(), z.string())).default([]),
  /** One SKU and stock count per variant (default: the category's setting), or one SKU with the variants as options. */
  stockByVariant: z.boolean().optional(),
  /** Off for made-to-order items: sales never check or reduce stock. */
  trackStock: z.boolean().default(true),
  listings: z.array(listingSchema).default([]),
  /**
   * Stock already on hand when the product is added directly: one number per variant, in the order of
   * `variants`, or a single number when the product has one SKU. Ignored when stock is not tracked.
   */
  openingStock: z.array(z.number().int().min(0)).max(500).optional(),
});

export const updateProductSchema = patchSchema(
  productSchema.pick({ name: true, description: true, status: true, costPrice: true, weightGrams: true, trackStock: true }),
);

export const bulkProductsSchema = z.object({
  ids: z.array(z.uuid()).min(1).max(500),
  action: z.enum(['delete', 'archive', 'activate', 'draft', 'trackStock', 'untrackStock']),
});
export type BulkProductsInput = z.infer<typeof bulkProductsSchema>;

export const productQuerySchema = z.object({
  search: z.string().optional(),
  categoryId: z.uuid().optional(),
  status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export type ProductInput = z.infer<typeof productSchema>;
export type ListingInput = z.infer<typeof listingSchema>;

/** One product's changes from the bulk-update sheet; fields left out stay as they are. */
export interface ProductSheetEdit {
  productId: string;
  data?: {
    name?: string;
    description?: string | null;
    categoryId?: string;
    status?: 'ACTIVE' | 'DRAFT' | 'ARCHIVED';
    costPrice?: number;
    weightGrams?: number;
    trackStock?: boolean;
  };
  /** The full image list in order, when it changed. */
  images?: { url: string; alt?: string }[];
  listings?: {
    storefrontId: string;
    remove?: boolean;
    set?: { price?: number; discountPercent?: number; moq?: number | null; isVisible?: boolean };
  }[];
}
