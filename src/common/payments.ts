import { z } from 'zod';
import { round2 } from './money';

export const paymentMethodSchema = z.enum(['CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'CREDIT', 'OTHER']);

/** A payment received for an order, or paid to a supplier for a bill. */
export const paymentSchema = z.object({
  amount: z.number().positive(),
  method: paymentMethodSchema.exclude(['CREDIT']),
  reference: z.string().max(100).optional(),
  notes: z.string().max(500).optional(),
});
export type PaymentInput = z.infer<typeof paymentSchema>;

export function paymentStatusFor(total: number, paid: number): 'PAID' | 'PARTIAL' | 'PENDING' {
  if (round2(paid) >= round2(total)) return 'PAID';
  return paid > 0 ? 'PARTIAL' : 'PENDING';
}
