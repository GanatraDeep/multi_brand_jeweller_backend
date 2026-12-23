import { createHmac, timingSafeEqual } from 'node:crypto';
import { BadGatewayException } from '@nestjs/common';

/** The small part of the Razorpay API the checkout needs. https://razorpay.com/docs/api/orders/ */
export const RAZORPAY_API = process.env.RAZORPAY_API_URL ?? 'https://api.razorpay.com/v1';

const equal = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function createRazorpayOrder(
  keys: { keyId: string; keySecret: string },
  order: { amountPaise: number; receipt: string; notes?: Record<string, string> },
): Promise<{ id: string; amount: number; currency: string }> {
  let res: Response;
  try {
    res = await fetch(`${RAZORPAY_API}/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${keys.keyId}:${keys.keySecret}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ amount: order.amountPaise, currency: 'INR', receipt: order.receipt, notes: order.notes }),
    });
  } catch (e) {
    throw new BadGatewayException(`Could not reach Razorpay: ${(e as Error).message}`);
  }
  const body = (await res.json().catch(() => ({}))) as {
    id?: string;
    amount?: number;
    currency?: string;
    error?: { description?: string };
  };
  if (!res.ok || !body.id) throw new BadGatewayException(`Razorpay refused the order: ${body.error?.description ?? res.status}`);
  return { id: body.id, amount: body.amount ?? order.amountPaise, currency: body.currency ?? 'INR' };
}

/** Checkout callback: signature = HMAC-SHA256(order_id + "|" + payment_id, key secret). */
export function verifyPaymentSignature(keySecret: string, orderId: string, paymentId: string, signature: string) {
  const expected = createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
  return equal(expected, signature);
}

/** Webhook: X-Razorpay-Signature = HMAC-SHA256(raw body, webhook secret). */
export function verifyWebhookSignature(webhookSecret: string, rawBody: Buffer, signature: string) {
  const expected = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  return equal(expected, signature);
}
