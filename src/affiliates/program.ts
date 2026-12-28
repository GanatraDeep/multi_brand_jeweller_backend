import { z } from 'zod';

/** The rules of a brand's affiliate program, its sign-up page and what affiliates see in their panel. */

const money = z.coerce.number().min(0).max(10_000_000);
const link = z
  .string()
  .trim()
  .max(500)
  .regex(/^(https?:\/\/|\/)/, 'Use a full link or a path like /shop');

export const commissionTypeSchema = z.enum(['PERCENT', 'FIXED']);
export type CommissionType = z.infer<typeof commissionTypeSchema>;

const materialSchema = z.object({
  title: z.string().trim().min(1, 'Give each material a title').max(80),
  imageUrl: z.string().trim().max(500).nullable().default(null),
  /** Ready-made text to post with it. */
  caption: z.string().trim().max(1000).default(''),
  /** Page of the website the affiliate's link opens. */
  path: z
    .string()
    .trim()
    .max(200)
    .regex(/^\/(?!\/)/, 'Use a page of this website, like /shop/rings')
    .default('/'),
});

export const programSchema = z
  .object({
    /** Turns the program on for this brand. */
    enabled: z.boolean().default(false),
    /** Anyone can apply on the website; off means only the office adds affiliates. */
    selfRegister: z.boolean().default(false),
    /** People who apply can start at once, without being checked first. */
    autoApprove: z.boolean().default(false),
    commissionType: commissionTypeSchema.default('PERCENT'),
    commissionValue: money.default(10),
    /** How long after a click an order still counts. */
    cookieDays: z.coerce.number().int().min(1).max(365).default(30),
    /** Commission is withdrawable this many days after delivery. */
    returnDays: z.coerce.number().int().min(0).max(180).default(7),
    /** Hold commission until the order is fully paid. */
    requirePaid: z.boolean().default(true),
    minWithdrawal: money.default(500),
    payoutMethods: z
      .array(z.enum(['UPI', 'BANK']))
      .min(1, 'Choose at least one way to pay affiliates')
      .default(['UPI', 'BANK']),
    /** Pays commission on orders the affiliate places for themselves. */
    allowOwnOrders: z.boolean().default(false),
    coupons: z
      .object({
        /** Affiliates can make their own discount codes. */
        enabled: z.boolean().default(false),
        maxPercent: z.coerce.number().min(1).max(100).default(10),
        /** The discount comes out of the affiliate's commission, not the brand's margin. */
        fromCommission: z.boolean().default(true),
      })
      .default({ enabled: false, maxPercent: 10, fromCommission: true }),
    /** The page on the website that explains the program. */
    page: z
      .object({
        title: z.string().trim().max(120).default(''),
        intro: z.string().trim().max(1000).default(''),
        benefits: z.array(z.string().trim().min(1).max(160)).max(8).default([]),
        terms: z.string().trim().max(10_000).default(''),
        imageUrl: z.string().trim().max(500).nullable().default(null),
      })
      .default({ title: '', intro: '', benefits: [], terms: '', imageUrl: null }),
    panel: z
      .object({
        /** Notice at the top of every affiliate's panel. */
        notice: z.string().trim().max(500).default(''),
        showProducts: z.boolean().default(true),
        helpText: z.string().trim().max(500).default(''),
        helpLink: link.or(z.literal('')).default(''),
        materials: z.array(materialSchema).max(40).default([]),
      })
      .default({ notice: '', showProducts: true, helpText: '', helpLink: '', materials: [] }),
  })
  .superRefine((p, ctx) => {
    if (p.commissionType === 'PERCENT' && p.commissionValue > 100)
      ctx.addIssue({ code: 'custom', path: ['commissionValue'], message: 'Use a percentage up to 100' });
  });
export type ProgramSettings = z.infer<typeof programSchema>;

/** A saved program with every setting filled in. No row means the program was never turned on. */
export function readProgram(row: { isEnabled: boolean; settings: unknown } | null | undefined): ProgramSettings {
  const parsed = programSchema.safeParse(row?.settings ?? {});
  return { ...(parsed.success ? parsed.data : programSchema.parse({})), enabled: row?.isEnabled ?? false };
}

export const payoutSchema = z.object({
  upiId: z
    .string()
    .trim()
    .max(100)
    .regex(/^$|^[\w.-]+@[\w.-]+$/, 'Use a UPI id like name@okhdfcbank')
    .default(''),
  accountName: z.string().trim().max(100).default(''),
  accountNumber: z
    .string()
    .trim()
    .regex(/^$|^\d{6,20}$/, 'An account number has 6 to 20 digits')
    .default(''),
  ifsc: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^$|^[A-Z]{4}0[A-Z0-9]{6}$/, 'An IFSC looks like HDFC0001234')
    .default(''),
  bankName: z.string().trim().max(100).default(''),
});
export type PayoutDetails = z.infer<typeof payoutSchema>;

export function readPayout(value: unknown): PayoutDetails {
  const parsed = payoutSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : payoutSchema.parse({});
}

/** Whether the details are complete enough to pay with this method. */
export const canPay = (p: PayoutDetails, method: 'UPI' | 'BANK') =>
  method === 'UPI' ? !!p.upiId : !!(p.accountName && p.accountNumber && p.ifsc);
