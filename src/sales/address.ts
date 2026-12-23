import { z } from 'zod';

/** Where an order is delivered, as stored in Sale.shippingAddress for website and staff orders alike. */
export const addressSchema = z.object({
  name: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(20).optional(),
  line1: z.string().trim().min(3).max(200),
  line2: z.string().trim().max(200).optional(),
  landmark: z.string().trim().max(120).optional(),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  pincode: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter a 6-digit PIN code'),
});
export type Address = z.infer<typeof addressSchema>;

/** One-line address for customer records and invoices; null when the order has no delivery address. */
export function addressText(raw: unknown): string | null {
  const a = raw as Partial<Address> | null;
  if (!a?.line1) return null;
  return [a.line1, a.line2, a.landmark, a.city, a.state, a.pincode].filter(Boolean).join(', ');
}
