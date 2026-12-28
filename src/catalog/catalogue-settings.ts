import { ForbiddenException } from '@nestjs/common';
import { z } from 'zod';
import type { PrismaService } from '../prisma/prisma.service';
import { pricingSchema } from './price-rules';

export const CATALOGUE_SETTINGS_KEY = 'catalogue';
/** The agreed base brand, used until the owner picks another. */
const DEFAULT_BASE_SLUG = 'fezy-fashion';

export const catalogueSettingsSchema = z.object({
  /** Off = new products come in only through purchases. */
  directProductAdd: z.boolean().default(true),
  pricing: pricingSchema.default({ baseStorefrontId: null, rules: { cost: null, brands: {} }, categories: [] }),
  /** Pieces covered by one barcode label, per storefront id. A storefront left out prints one label per piece. */
  piecesPerLabel: z.record(z.uuid(), z.number().int().min(1).max(10_000)).default({}),
});
export type CatalogueSettings = z.infer<typeof catalogueSettingsSchema>;

/** The owner's catalogue settings with defaults filled in; the base brand is always one that exists. */
export async function readCatalogueSettings(prisma: PrismaService): Promise<CatalogueSettings> {
  const [row, storefronts] = await Promise.all([
    prisma.appSetting.findUnique({ where: { key: CATALOGUE_SETTINGS_KEY } }),
    prisma.storefront.findMany({ select: { id: true, slug: true }, orderBy: { createdAt: 'asc' } }),
  ]);
  const settings = catalogueSettingsSchema.parse(row?.value ?? {});
  const base =
    storefronts.find((s) => s.id === settings.pricing.baseStorefrontId) ??
    storefronts.find((s) => s.slug === DEFAULT_BASE_SLUG) ??
    storefronts[0];
  return { ...settings, pricing: { ...settings.pricing, baseStorefrontId: base?.id ?? null } };
}

/** Throws when the owner has turned off adding products outside a purchase. */
export async function assertDirectAddAllowed(prisma: PrismaService) {
  const { directProductAdd } = await readCatalogueSettings(prisma);
  if (!directProductAdd) throw new ForbiddenException('Adding products directly is turned off. Add new designs from a purchase.');
}
