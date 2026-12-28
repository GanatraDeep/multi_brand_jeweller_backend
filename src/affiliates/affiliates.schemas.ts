import { z } from 'zod';
import { paginationSchema } from '../common/pagination';
import { commissionTypeSchema, payoutSchema } from './program';

const money = z.number().min(0).max(10_000_000);
const name = z.string().trim().min(2, 'Enter the name').max(80);
const phone = z
  .string()
  .trim()
  .regex(/^[+\d][\d\s-]{8,15}$/, 'Enter a valid phone number');
const channel = z.string().trim().max(200);
export const passwordSchema = z.string().min(8, 'Use at least 8 characters').max(100);
export const emailSchema = z
  .email('Enter a valid email')
  .max(120)
  .transform((e) => e.toLowerCase());
const codeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_-]{3,20}$/, 'Use 3 to 20 letters, numbers, - or _');

/** What people fill in on the website to join. */
export const registerSchema = z.object({
  name,
  email: emailSchema,
  phone,
  channel: channel.default(''),
  password: passwordSchema,
  acceptTerms: z.literal(true, 'Please accept the terms'),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const createAffiliateSchema = z.object({
  name,
  email: emailSchema,
  phone: phone.nullable().optional(),
  channel: channel.nullable().optional(),
  password: passwordSchema,
  /** Made from the name when left out. */
  code: codeSchema.optional(),
});
export type CreateAffiliateInput = z.infer<typeof createAffiliateSchema>;

export const updateAffiliateSchema = z
  .object({
    name: name.optional(),
    email: emailSchema.optional(),
    phone: phone.nullable().optional(),
    channel: channel.nullable().optional(),
    code: codeSchema.optional(),
    /** Both null use the program's default. */
    commissionType: commissionTypeSchema.nullable().optional(),
    commissionValue: money.nullable().optional(),
    minWithdrawal: money.nullable().optional(),
    internalNote: z.string().trim().max(2000).nullable().optional(),
    payout: payoutSchema.optional(),
    /** Sets a new password and signs the affiliate out everywhere. */
    password: passwordSchema.optional(),
  })
  .refine((a) => (a.commissionType === undefined) === (a.commissionValue === undefined), {
    path: ['commissionValue'],
    message: 'Send the commission type and value together',
  })
  .refine((a) => (a.commissionType ?? null) === null || (a.commissionValue ?? null) !== null, {
    path: ['commissionValue'],
    message: 'Enter the commission',
  })
  .refine((a) => a.commissionType !== 'PERCENT' || (a.commissionValue ?? 0) <= 100, {
    path: ['commissionValue'],
    message: 'Use a percentage up to 100',
  });
export type UpdateAffiliateInput = z.infer<typeof updateAffiliateSchema>;

export const rateSchema = z
  .object({
    /** Left out for a rate every affiliate of the brand gets. */
    affiliateId: z.uuid().nullable().default(null),
    productSku: z.string().trim().min(1).max(60).optional(),
    categoryId: z.uuid().optional(),
    type: commissionTypeSchema,
    value: money,
  })
  .refine((r) => !!r.productSku !== !!r.categoryId, { path: ['productSku'], message: 'Choose a product or a category' })
  .refine((r) => r.type !== 'PERCENT' || r.value <= 100, { path: ['value'], message: 'Use a percentage up to 100' });
export type RateInput = z.infer<typeof rateSchema>;

export const assignSchema = z
  .object({
    productSkus: z.array(z.string().trim().min(1).max(60)).max(500).default([]),
    categoryIds: z.array(z.uuid()).max(100).default([]),
  })
  .refine((a) => a.productSkus.length + a.categoryIds.length > 0, 'Choose at least one product or category');
export type AssignInput = z.infer<typeof assignSchema>;

export const listAffiliatesSchema = paginationSchema.extend({
  status: z.enum(['PENDING', 'ACTIVE', 'SUSPENDED', 'REJECTED']).optional(),
  search: z.string().trim().max(100).optional(),
});
export const listReferralsSchema = paginationSchema.extend({
  affiliateId: z.uuid().optional(),
  status: z.enum(['PENDING', 'APPROVED', 'REVERSED']).optional(),
  search: z.string().trim().max(100).optional(),
});
export const listWithdrawalsSchema = paginationSchema.extend({
  affiliateId: z.uuid().optional(),
  status: z.enum(['REQUESTED', 'PAID', 'REJECTED']).optional(),
});

export const adjustSchema = z.object({
  /** Negative takes money out. */
  amount: z
    .number()
    .min(-10_000_000)
    .max(10_000_000)
    .refine((n) => n !== 0, 'Enter an amount'),
  note: z.string().trim().min(3, 'Say what this is for').max(200),
});
export const paySchema = z.object({
  reference: z.string().trim().min(3, 'Enter the UTR or payment reference').max(100),
  proofUrl: z.string().trim().max(500).nullable().optional(),
  note: z.string().trim().max(300).optional(),
});
export const rejectSchema = z.object({ note: z.string().trim().min(3, 'Tell the affiliate why').max(300) });

export const withdrawSchema = z.object({ amount: z.number().positive('Enter an amount').max(10_000_000), method: z.enum(['UPI', 'BANK']) });
export type WithdrawInput = z.infer<typeof withdrawSchema>;

export const affiliateCouponSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9_-]{4,30}$/, 'Use 4 to 30 letters, numbers, - or _'),
    type: z.enum(['PERCENT', 'FIXED']),
    value: z.number().positive('Enter the discount').max(100_000),
    minOrder: z.number().min(0).max(10_000_000).nullable().default(null),
    /** Last day it works, in India. */
    endsOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .default(null),
    usageLimit: z.number().int().min(1).max(1_000_000).nullable().default(null),
  })
  .refine((c) => c.type !== 'PERCENT' || c.value <= 100, { path: ['value'], message: 'Use a percentage up to 100' });
export type AffiliateCouponInput = z.infer<typeof affiliateCouponSchema>;

export const profileSchema = z.object({ name: name.optional(), phone: phone.optional(), channel: channel.optional() });
