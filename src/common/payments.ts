import { z } from 'zod';
import { round2 } from './money';

export const paymentMethodSchema = z.enum(['CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'CREDIT', 'OTHER']);

export function paymentStatusFor(total: number, paid: number): 'PAID' | 'PARTIAL' | 'PENDING' {
  if (round2(paid) >= round2(total)) return 'PAID';
  return paid > 0 ? 'PARTIAL' : 'PENDING';
}
