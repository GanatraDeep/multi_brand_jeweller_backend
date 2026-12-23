import { z } from 'zod';
import type { Prisma } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

export const CATALOGUE_KEY = 'catalogues';

export const catalogueOptionsSchema = z.object({
  showPrices: z.boolean().default(true),
  showQuantity: z.boolean().default(true),
  /** Pieces and amount on the cover. */
  showTotal: z.boolean().default(false),
  groupByCategory: z.boolean().default(true),
  /** Items on each PDF page. */
  perPage: z.union([z.literal(6), z.literal(9), z.literal(12), z.literal(20)]).default(12),
});
export type CatalogueOptions = z.infer<typeof catalogueOptionsSchema>;

export const DEFAULT_MESSAGE =
  'Hi {{customer.name | default:"there"}}, here is your {{brand.name}} catalogue with {{catalogue.itemCount}} designs.';

export const catalogueSettingsSchema = z.object({
  options: catalogueOptionsSchema.default(catalogueOptionsSchema.parse({})),
  /** Make and send a catalogue by itself when an order reaches this step; null = only by hand. */
  autoSendAt: z.enum(['CREATED', 'PROCESSING', 'VERIFIED', 'PACKED', 'SHIPPED', 'DELIVERED', 'COMPLETED']).nullable().default(null),
  /** The words sent with a catalogue; may use {{placeholders}}. */
  message: z.string().trim().min(1).max(1000).default(DEFAULT_MESSAGE),
  /** Larger catalogues are split into several PDFs. WhatsApp's own limit is 100 MB. */
  maxFileMb: z.number().int().min(5).max(95).default(60),
  /** Links stop working and files are deleted after this many days; null keeps them. */
  keepDays: z.number().int().min(1).max(3650).nullable().default(180),
  /** Added to 10-digit phone numbers. */
  countryCode: z
    .string()
    .regex(/^[1-9]\d{0,3}$/, 'Digits only, e.g. 91')
    .default('91'),
});
export type CatalogueSettings = z.infer<typeof catalogueSettingsSchema>;

export async function readCatalogueSettings(db: PrismaService | Prisma.TransactionClient): Promise<CatalogueSettings> {
  const row = await db.appSetting.findUnique({ where: { key: CATALOGUE_KEY } });
  return catalogueSettingsSchema.parse(row?.value ?? {});
}
