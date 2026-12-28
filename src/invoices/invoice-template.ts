import { z } from 'zod';

export const INVOICE_LAYOUTS = ['CLASSIC', 'MODERN', 'MINIMAL', 'THERMAL'] as const;

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #8f6d31');

/** What a template controls. Everything has a default so older templates keep working as options are added. */
export const invoiceTemplateSettingsSchema = z.object({
  paper: z.enum(['A4', 'A5', 'THERMAL_80']).default('A4'),
  accentColor: hex.default('#8f6d31'),
  font: z.enum(['serif', 'sans']).default('serif'),
  /** brand: the storefront's logo; custom: logoUrl; none: name only. */
  logo: z.enum(['brand', 'custom', 'none']).default('brand'),
  logoUrl: z.url().nullable().optional(),
  /** Replaces the document title (e.g. "Retail invoice"); empty uses the tax setting's title. */
  title: z.string().max(40).nullable().optional(),
  /** Shown under the seller details, e.g. "Wholesale only · Minimum order 12 pcs". */
  headerNote: z.string().max(200).nullable().optional(),
  /** Replaces the company's terms at the bottom. */
  footerNote: z.string().max(500).nullable().optional(),
  signatureLabel: z.string().max(60).default('Authorised signatory'),
  showSku: z.boolean().default(true),
  showHsn: z.boolean().default(true),
  showTaxColumns: z.boolean().default(true),
  showDiscount: z.boolean().default(false),
  showAmountInWords: z.boolean().default(true),
  showBankDetails: z.boolean().default(true),
  showPaymentSummary: z.boolean().default(true),
  showCustomerContact: z.boolean().default(true),
  showSignature: z.boolean().default(true),
  showTerms: z.boolean().default(true),
  /** A4 and A5: SKUs on each page; long orders run over as many pages as needed. */
  itemsPerPage: z.number().int().min(5).max(60).default(20),
  /** Fixed rules such as "No return", as sections the owner writes and orders. */
  rules: z
    .array(
      z.object({ title: z.string().trim().max(60).default(''), text: z.string().max(1000).default(''), show: z.boolean().default(true) }),
    )
    .max(10)
    .default([]),
  /** Print the rules on every page, or only after the last item. */
  rulesOn: z.enum(['every', 'last']).default('every'),
});
export type InvoiceTemplateSettings = z.infer<typeof invoiceTemplateSettingsSchema>;

export const invoiceTemplateSchema = z.object({
  name: z.string().min(1).max(60),
  layout: z.enum(INVOICE_LAYOUTS),
  settings: invoiceTemplateSettingsSchema.default(invoiceTemplateSettingsSchema.parse({})),
  isDefault: z.boolean().optional(),
});
export type InvoiceTemplateInput = z.infer<typeof invoiceTemplateSchema>;

/** Starter designs created on first use. */
export const BUILT_IN_TEMPLATES: InvoiceTemplateInput[] = [
  { name: 'Classic', layout: 'CLASSIC', settings: invoiceTemplateSettingsSchema.parse({}), isDefault: true },
  {
    name: 'Modern',
    layout: 'MODERN',
    settings: invoiceTemplateSettingsSchema.parse({ accentColor: '#1c1917', font: 'sans' }),
  },
  {
    name: 'Minimal',
    layout: 'MINIMAL',
    settings: invoiceTemplateSettingsSchema.parse({ font: 'sans', showHsn: false, showSignature: false, showSku: false }),
  },
  {
    name: 'Thermal receipt (80 mm)',
    layout: 'THERMAL',
    settings: invoiceTemplateSettingsSchema.parse({
      paper: 'THERMAL_80',
      font: 'sans',
      showHsn: false,
      showTaxColumns: false,
      showBankDetails: false,
      showSignature: false,
      showAmountInWords: false,
    }),
  },
];

/** Reads stored settings, filling in anything missing. */
export const readTemplateSettings = (raw: unknown): InvoiceTemplateSettings => {
  const parsed = invoiceTemplateSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : invoiceTemplateSettingsSchema.parse({});
};
