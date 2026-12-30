import { z } from 'zod';

/** How a private brand takes in customers. Stored in Storefront.settings.access; the switch itself is Storefront.isPrivate. */
export const accessSettingsSchema = z.object({
  /** Visitors can ask for access on the website. Off: only links and accounts made by the brand let people in. */
  allowRequests: z.boolean().default(true),
  /** Shown to visitors who may not see the products yet. */
  welcome: z.string().trim().max(400).default(''),
  /** Who is emailed about new access and order requests. Empty: the owner and the brand's admins. */
  notifyEmails: z.array(z.email().max(120)).max(10).default([]),
});
export type AccessSettings = z.infer<typeof accessSettingsSchema>;

export function readAccessSettings(settings: unknown): AccessSettings {
  const parsed = accessSettingsSchema.safeParse(((settings ?? {}) as { access?: unknown }).access ?? {});
  return parsed.success ? parsed.data : accessSettingsSchema.parse({});
}

export function writeAccessSettings(settings: unknown, input: AccessSettings) {
  return { ...((settings ?? {}) as Record<string, unknown>), access: input };
}
