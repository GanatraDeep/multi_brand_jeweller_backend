import { z } from 'zod';
import { open, seal } from '../mail/secret-box';

/**
 * How a brand's website takes orders: delivery charges and the payment methods it accepts.
 * Stored in Storefront.settings.checkout; Razorpay secrets are sealed at rest and never sent back.
 */

const money = z.coerce.number().min(0).max(10_000_000);

export const checkoutSettingsSchema = z.object({
  /** Turns the bag and checkout on for this website (B2B brands may prefer WhatsApp enquiries). */
  enabled: z.boolean().default(true),
  minOrder: money.nullable().default(null),
  shipping: z
    .object({
      flatFee: money.default(0),
      freeAbove: money.nullable().default(null),
      /** e.g. "Delivered in 3 to 6 working days". */
      note: z.string().trim().max(200).default(''),
    })
    .default({ flatFee: 0, freeAbove: null, note: '' }),
  cod: z
    .object({
      enabled: z.boolean().default(false),
      fee: money.default(0),
      maxOrder: money.nullable().default(null),
      /** Partial COD: the part paid online before dispatch. The rest is collected at the door. */
      advanceType: z.enum(['NONE', 'PERCENT', 'FIXED']).default('NONE'),
      advanceValue: money.default(0),
    })
    .default({ enabled: false, fee: 0, maxOrder: null, advanceType: 'NONE', advanceValue: 0 })
    .superRefine((c, ctx) => {
      if (c.advanceType === 'PERCENT' && (c.advanceValue < 1 || c.advanceValue > 99))
        ctx.addIssue({ code: 'custom', path: ['advanceValue'], message: 'Use an advance from 1 to 99%' });
      if (c.advanceType === 'FIXED' && c.advanceValue < 1)
        ctx.addIssue({ code: 'custom', path: ['advanceValue'], message: 'Enter the advance amount' });
    }),
  upi: z
    .object({
      enabled: z.boolean().default(false),
      vpa: z
        .string()
        .trim()
        .max(100)
        .regex(/^$|^[\w.-]+@[\w.-]+$/, 'Use a UPI id like shop@okhdfcbank')
        .default(''),
      payeeName: z.string().trim().max(80).default(''),
    })
    .default({ enabled: false, vpa: '', payeeName: '' }),
  bank: z
    .object({ enabled: z.boolean().default(false), details: z.string().trim().max(600).default('') })
    .default({ enabled: false, details: '' }),
  razorpay: z
    .object({
      enabled: z.boolean().default(false),
      keyId: z.string().trim().max(60).default(''),
      /** Write-only: send a value to change it, leave out to keep the saved one, null to clear. */
      keySecret: z.string().trim().max(120).nullable().optional(),
      webhookSecret: z.string().trim().max(120).nullable().optional(),
    })
    .default({ enabled: false, keyId: '' }),
  /** Shown on the order page, e.g. "We confirm every order on WhatsApp before dispatch." */
  orderNote: z.string().trim().max(400).default(''),
  /** Shoppers cancel their own order from the order page while it has not moved past `until` (PRD §53). */
  selfCancel: z
    .object({
      enabled: z.boolean().default(true),
      until: z.enum(['CREATED', 'PROCESSING', 'VERIFIED']).default('CREATED'),
      /** Also when money was paid online; the store then refunds it by hand. */
      paid: z.boolean().default(false),
    })
    .default({ enabled: true, until: 'CREATED', paid: false }),
});
export type CheckoutSettingsInput = z.infer<typeof checkoutSettingsSchema>;

type Stored = Omit<CheckoutSettingsInput, 'razorpay'> & {
  razorpay: { enabled: boolean; keyId: string; keySecretEnc?: string; webhookSecretEnc?: string };
};

export type PayMethod = 'RAZORPAY' | 'UPI' | 'BANK' | 'COD';

function stored(settings: unknown): Stored {
  const raw = ((settings ?? {}) as { checkout?: Record<string, unknown> }).checkout ?? {};
  const { razorpay = {}, ...rest } = raw as { razorpay?: Record<string, unknown> };
  const parsed = checkoutSettingsSchema.safeParse({ ...rest, razorpay: { enabled: razorpay.enabled, keyId: razorpay.keyId } });
  const base = parsed.success ? parsed.data : checkoutSettingsSchema.parse({});
  return {
    ...base,
    razorpay: {
      enabled: base.razorpay.enabled,
      keyId: base.razorpay.keyId,
      keySecretEnc: typeof razorpay.keySecretEnc === 'string' ? razorpay.keySecretEnc : undefined,
      webhookSecretEnc: typeof razorpay.webhookSecretEnc === 'string' ? razorpay.webhookSecretEnc : undefined,
    },
  };
}

/** For the admin: everything except the secrets, which show only as set or not. */
export function readCheckoutSettings(settings: unknown) {
  const s = stored(settings);
  const { keySecretEnc, webhookSecretEnc, ...rzp } = s.razorpay;
  return { ...s, razorpay: { ...rzp, keySecretSet: !!keySecretEnc, webhookSecretSet: !!webhookSecretEnc } };
}

/** Merges an update into Storefront.settings, sealing new secrets and keeping saved ones. */
export function writeCheckoutSettings(settings: unknown, input: CheckoutSettingsInput) {
  const current = stored(settings);
  const secret = (next: string | null | undefined, saved?: string) =>
    next === undefined ? saved : next === null || next === '' ? undefined : seal(next);
  const razorpay = {
    enabled: input.razorpay.enabled,
    keyId: input.razorpay.keyId,
    keySecretEnc: secret(input.razorpay.keySecret, current.razorpay.keySecretEnc),
    webhookSecretEnc: secret(input.razorpay.webhookSecret, current.razorpay.webhookSecretEnc),
  };
  return { ...((settings ?? {}) as Record<string, unknown>), checkout: { ...input, razorpay } };
}

/** Razorpay keys for server-side calls, or null when Razorpay is not fully set up. */
export function razorpayKeys(settings: unknown) {
  const r = stored(settings).razorpay;
  if (!r.enabled || !r.keyId || !r.keySecretEnc) return null;
  return {
    keyId: r.keyId,
    keySecret: open(r.keySecretEnc),
    webhookSecret: r.webhookSecretEnc ? open(r.webhookSecretEnc) : null,
  };
}

/** What the website needs to show the checkout: methods on offer and delivery charges. */
export function publicCheckout(settings: unknown) {
  const s = stored(settings);
  const methods: PayMethod[] = [];
  if (s.razorpay.enabled && s.razorpay.keyId && s.razorpay.keySecretEnc) methods.push('RAZORPAY');
  if (s.upi.enabled && s.upi.vpa) methods.push('UPI');
  if (s.bank.enabled && s.bank.details) methods.push('BANK');
  const advanceMethods = [...methods];
  const advance = s.cod.advanceType !== 'NONE';
  // An advance needs a way to pay it, so partial COD is offered only beside another method.
  if (s.cod.enabled && (!advance || advanceMethods.length)) methods.push('COD');
  return {
    enabled: s.enabled && methods.length > 0,
    methods,
    minOrder: s.minOrder,
    shipping: s.shipping,
    cod: {
      fee: s.cod.fee,
      maxOrder: s.cod.maxOrder,
      advanceType: s.cod.advanceType,
      advanceValue: s.cod.advanceValue,
      advanceMethods: advance ? advanceMethods : [],
    },
  };
}

/** What a COD buyer pays before dispatch on an order worth `total`, in whole rupees. */
export function codAdvance(settings: unknown, total: number) {
  const { cod } = stored(settings);
  if (cod.advanceType === 'NONE' || total <= 0) return 0;
  const amount = cod.advanceType === 'PERCENT' ? Math.ceil((total * cod.advanceValue) / 100) : cod.advanceValue;
  return Math.min(amount, total);
}

export function checkoutDetails(settings: unknown) {
  return stored(settings);
}

/** Delivery charge for a bag worth `amount` after discounts. */
export function shippingFor(settings: unknown, amount: number) {
  const { shipping } = stored(settings);
  if (shipping.freeAbove !== null && amount >= shipping.freeAbove) return 0;
  return amount > 0 ? shipping.flatFee : 0;
}
