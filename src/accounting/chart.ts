import type { AccountType, Prisma } from '../generated/prisma/client';

type Db = Prisma.TransactionClient;

/** Report groups, in the order they are printed. Accounts added by hand pick one that fits their type. */
export const GROUPS = {
  MONEY: { type: 'ASSET', label: 'Cash and bank' },
  RECEIVABLE: { type: 'ASSET', label: 'Owed by customers' },
  STOCK: { type: 'ASSET', label: 'Stock' },
  TAX_CREDIT: { type: 'ASSET', label: 'GST credit' },
  FIXED_ASSET: { type: 'ASSET', label: 'Furniture and equipment' },
  OTHER_ASSET: { type: 'ASSET', label: 'Other assets' },
  PAYABLE: { type: 'LIABILITY', label: 'Owed to suppliers' },
  TAX: { type: 'LIABILITY', label: 'Tax to pay' },
  STAFF_PAYABLE: { type: 'LIABILITY', label: 'Owed to staff and affiliates' },
  LOAN: { type: 'LIABILITY', label: 'Loans' },
  OTHER_LIABILITY: { type: 'LIABILITY', label: 'Other liabilities' },
  INTER: { type: 'LIABILITY', label: 'Between brands' },
  EQUITY: { type: 'EQUITY', label: "Owner's money" },
  SALES: { type: 'INCOME', label: 'Sales' },
  OTHER_INCOME: { type: 'INCOME', label: 'Other income' },
  COGS: { type: 'EXPENSE', label: 'Cost of goods' },
  STAFF_COST: { type: 'EXPENSE', label: 'Staff' },
  OVERHEAD: { type: 'EXPENSE', label: 'Running costs' },
} as const satisfies Record<string, { type: AccountType; label: string }>;
export type AccountGroup = keyof typeof GROUPS;

/** Accounts the software posts to, and common expense heads. Shared by every set of books. */
export const SHARED_ACCOUNTS = {
  receivable: ['Customer dues', 'RECEIVABLE'],
  stock: ['Stock in hand', 'STOCK'],
  gst_in_cgst: ['GST credit: CGST', 'TAX_CREDIT'],
  gst_in_sgst: ['GST credit: SGST', 'TAX_CREDIT'],
  gst_in_igst: ['GST credit: IGST', 'TAX_CREDIT'],
  fixed_assets: ['Furniture and equipment', 'FIXED_ASSET'],
  staff_advances: ['Staff advances and loans', 'OTHER_ASSET'],
  deposits: ['Deposits and prepaid', 'OTHER_ASSET'],
  suspense: ['To sort out', 'OTHER_ASSET'],
  payable: ['Supplier dues', 'PAYABLE'],
  expenses_payable: ['Unpaid expenses', 'PAYABLE'],
  gst_out_cgst: ['GST collected: CGST', 'TAX'],
  gst_out_sgst: ['GST collected: SGST', 'TAX'],
  gst_out_igst: ['GST collected: IGST', 'TAX'],
  gst_unbilled: ['Tax on orders not invoiced yet', 'TAX'],
  gst_payable: ['GST to pay', 'TAX'],
  tax_out_other: ['Other sales tax collected', 'TAX'],
  tds_payable: ['TDS to pay', 'TAX'],
  pf_payable: ['PF to pay', 'TAX'],
  esi_payable: ['ESI to pay', 'TAX'],
  pt_payable: ['Professional tax to pay', 'TAX'],
  salaries_payable: ['Salaries to pay', 'STAFF_PAYABLE'],
  affiliates_payable: ['Affiliate wallets', 'STAFF_PAYABLE'],
  loans: ['Loans taken', 'LOAN'],
  inter: ['Balance with other brands', 'INTER'],
  capital: ["Owner's capital", 'EQUITY'],
  drawings: ["Owner's withdrawals", 'EQUITY'],
  opening: ['Opening balances', 'EQUITY'],
  sales: ['Sales', 'SALES'],
  shipping_income: ['Delivery charges collected', 'SALES'],
  sales_returns: ['Sales returns', 'SALES'],
  staff_recoveries: ['Recovered from staff', 'OTHER_INCOME'],
  interest_income: ['Interest received', 'OTHER_INCOME'],
  other_income: ['Other income', 'OTHER_INCOME'],
  cogs: ['Cost of goods sold', 'COGS'],
  purchase_other: ['Purchases outside stock and cost differences', 'COGS'],
  stock_adjusted: ['Stock corrections', 'COGS'],
  salaries: ['Salaries', 'STAFF_COST'],
  employer_contributions: ['Employer PF and ESI', 'STAFF_COST'],
  staff_welfare: ['Staff welfare', 'STAFF_COST'],
  affiliate_commission: ['Affiliate commission', 'OVERHEAD'],
  rent: ['Rent', 'OVERHEAD'],
  electricity: ['Electricity', 'OVERHEAD'],
  phone_internet: ['Phone and internet', 'OVERHEAD'],
  packing: ['Packing material', 'OVERHEAD'],
  courier: ['Courier and transport', 'OVERHEAD'],
  marketing: ['Advertising and marketing', 'OVERHEAD'],
  gateway_charges: ['Payment gateway charges', 'OVERHEAD'],
  bank_charges: ['Bank charges', 'OVERHEAD'],
  interest_paid: ['Interest paid', 'OVERHEAD'],
  office: ['Office supplies', 'OVERHEAD'],
  repairs: ['Repairs and maintenance', 'OVERHEAD'],
  travel: ['Travel', 'OVERHEAD'],
  professional: ['Professional fees', 'OVERHEAD'],
  taxes_fees: ['Licences, late fees and penalties', 'OVERHEAD'],
  depreciation: ['Depreciation', 'OVERHEAD'],
  round_off: ['Rounding', 'OVERHEAD'],
  misc: ['Other expenses', 'OVERHEAD'],
} as const satisfies Record<string, readonly [string, AccountGroup]>;
export type SharedAccount = keyof typeof SHARED_ACCOUNTS;

/** Every set of books starts with its own cash, bank and online-payment accounts. */
export const OWN_ACCOUNTS = { cash: 'Cash in hand', bank: 'Bank account', gateway: 'Online payments (Razorpay)' } as const;

/** Payment methods as recorded on orders and bills, plus Razorpay, which is stored as "Other". */
export const METHOD_KEYS = ['CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'RAZORPAY', 'OTHER'] as const;
export type MethodKey = (typeof METHOD_KEYS)[number];
const DEFAULT_METHOD: Record<MethodKey, keyof typeof OWN_ACCOUNTS> = {
  CASH: 'cash',
  UPI: 'bank',
  BANK_TRANSFER: 'bank',
  CARD: 'bank',
  RAZORPAY: 'gateway',
  OTHER: 'bank',
};

export const CENTRAL = 'central';

/**
 * Creates what is missing: books for new companies, the central books and their accounts. Done from code, not a
 * migration, so a restored or wiped database gets them back too.
 */
export async function ensureBooks(tx: Db) {
  const companies = await tx.company.findMany({ select: { id: true } });
  const have = new Set((await tx.book.findMany({ select: { key: true } })).map((b) => b.key));
  const missing = [{ key: CENTRAL, companyId: null }, ...companies.map((c) => ({ key: c.id, companyId: c.id }))].filter(
    (b) => !have.has(b.key),
  );
  if (missing.length) await tx.book.createMany({ data: missing, skipDuplicates: true });
  const books = await tx.book.findMany({ select: { id: true, key: true } });
  const keys = new Set((await tx.account.findMany({ where: { key: { not: null } }, select: { key: true } })).map((a) => a.key));
  const accounts = [
    ...Object.entries(SHARED_ACCOUNTS).map(([key, [name, group]]) => ({ key, name, group, type: GROUPS[group].type, bookId: null })),
    ...books.flatMap((b) =>
      Object.entries(OWN_ACCOUNTS).map(([k, name]) => ({
        key: `${k}:${b.key}`,
        name,
        group: 'MONEY',
        type: 'ASSET' as const,
        bookId: b.id,
      })),
    ),
  ].filter((a) => !keys.has(a.key));
  if (accounts.length) await tx.account.createMany({ data: accounts, skipDuplicates: true });
}

export interface BookInfo {
  id: string;
  key: string;
  companyId: string | null;
  lockedThrough: string | null;
  methods: Record<MethodKey, string>;
}

/** Books and account ids, read fresh for each run: a restore can replace all of them. */
export interface Chart {
  books: BookInfo[];
  /** Shared account id by key. */
  account: (key: SharedAccount) => string;
  book: (companyId: string | null) => BookInfo;
  byId: (id: string) => BookInfo;
  /** Set of books each cash or bank account belongs to. */
  bookOfAccount: Map<string, string | null>;
}

export async function readChart(tx: Db): Promise<Chart> {
  const accounts = await tx.account.findMany({ select: { id: true, key: true, bookId: true } });
  const rows = await tx.book.findMany();
  const byKey = new Map(accounts.flatMap((a) => (a.key ? [[a.key, a.id] as const] : [])));
  const books = rows.map((b): BookInfo => {
    const chosen = b.methods as Partial<Record<MethodKey, string>>;
    return {
      id: b.id,
      key: b.key,
      companyId: b.companyId,
      lockedThrough: b.lockedThrough?.toISOString().slice(0, 10) ?? null,
      methods: Object.fromEntries(METHOD_KEYS.map((m) => [m, chosen[m] ?? byKey.get(`${DEFAULT_METHOD[m]}:${b.key}`)!])) as Record<
        MethodKey,
        string
      >,
    };
  });
  const find = (test: (b: BookInfo) => boolean) => {
    const b = books.find(test);
    if (!b) throw new Error('These books do not exist');
    return b;
  };
  return {
    books,
    account: (key) => byKey.get(key)!,
    book: (companyId) => find((b) => b.key === (companyId ?? CENTRAL)),
    byId: (id) => find((b) => b.id === id),
    bookOfAccount: new Map(accounts.map((a) => [a.id, a.bookId])),
  };
}
