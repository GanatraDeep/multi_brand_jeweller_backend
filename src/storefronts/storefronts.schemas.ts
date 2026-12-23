import { z } from 'zod';

const hostname = z
  .string()
  .toLowerCase()
  .regex(/^(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+)(:\d+)?$/, 'Must be a hostname like shop.example.com');

export const storefrontSchema = z.object({
  companyId: z.uuid(),
  name: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  businessModel: z.enum(['B2B_WHOLESALE', 'B2B_SEMI_WHOLESALE', 'D2C']),
  priceDisplay: z.enum(['ACTUAL_AND_DISCOUNTED', 'DISCOUNTED_ONLY', 'ACTUAL_ONLY']).optional(),
  defaultMoq: z.number().int().min(1).optional(),
  theme: z.record(z.string(), z.unknown()).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  isActive: z.boolean().optional(),
  domains: z.array(z.object({ hostname, isPrimary: z.boolean().optional() })).optional(),
});

export type StorefrontInput = z.infer<typeof storefrontSchema>;
