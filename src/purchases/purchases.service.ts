import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { z } from 'zod';
import { billGst, GST_MODES } from '../accounting/gst';
import { CompanyScopeValue, companyOrCentralWhere } from '../common/decorators';
import { round2 } from '../common/money';
import type { Prisma } from '../generated/prisma/client';
import { paginate } from '../common/pagination';
import { type PaymentInput, paymentMethodSchema, paymentStatusFor } from '../common/payments';
import { recordEvent } from '../integrations/events';
import { InventoryService } from '../inventory/inventory.service';
import { nextCounter } from '../prisma/counters';
import { PrismaService } from '../prisma/prisma.service';
import { createProductInTx, setPricesInTx, variantsInOrder } from '../products/products.service';
import { productSchema, weightSchema } from '../products/products.schemas';

/** Two digits for the state, then the PAN and three more characters. */
export const GSTIN_RE = /^\d{2}[A-Z0-9]{13}$/;
const priceSchema = z.number().min(0).multipleOf(0.01);

const existingLineSchema = z.object({
  sku: z.string().min(1),
  quantity: z.number().int().min(1),
  unitCost: z.number().min(0),
  weightGrams: weightSchema.optional(),
  /** Sale price on the base brand, kept on the bill. */
  salePrice: priceSchema.optional(),
  /** New sale prices for this product, one per storefront; storefronts left out keep theirs. */
  prices: z
    .array(z.object({ storefrontId: z.uuid(), price: priceSchema }))
    .max(50)
    .optional(),
});
type ExistingLine = z.infer<typeof existingLineSchema>;

/**
 * A design bought for the first time: the product is created with the purchase. `quantities` follows the
 * order of `newProduct.variants` (one number when the product has a single SKU); its cost is the unit cost.
 */
const newProductLineSchema = z
  .object({
    newProduct: productSchema.omit({ costPrice: true, openingStock: true }),
    unitCost: z.number().min(0).multipleOf(0.01),
    salePrice: priceSchema.optional(),
    quantities: z.array(z.number().int().min(0)).min(1).max(500),
  })
  .refine((l) => l.quantities.some((q) => q > 0), { message: 'Enter a quantity for the new product', path: ['quantities'] });

export type NewProductLine = z.infer<typeof newProductLineSchema>;
export const isNewProductLine = (l: PurchaseInput['items'][number]): l is NewProductLine => 'newProduct' in l;
/** Pieces on a purchase line, for summaries. */
export const linePieces = (l: PurchaseInput['items'][number]) =>
  isNewProductLine(l) ? l.quantities.reduce((a, b) => a + b, 0) : l.quantity;

const blankToUndefined = (v: unknown) => (typeof v === 'string' && !v.trim() ? undefined : v);
const vendorText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().max(max).optional());

export const vendorSchema = z.object({
  name: z.string().trim().min(1).max(200),
  gstin: z.preprocess(
    (v) => (typeof v === 'string' ? v.replace(/\s/g, '').toUpperCase() || undefined : v),
    z.string().regex(GSTIN_RE, 'GST no. must have 15 characters, like 24ABCDE1234F1Z5').optional(),
  ),
  phone: vendorText(30),
  address: vendorText(500),
});
type VendorInput = z.infer<typeof vendorSchema>;

export const purchaseSchema = z.object({
  /** Optional: the company whose books the bill belongs in. Omitted = central purchase. */
  companyId: z.uuid().optional(),
  supplierId: z.uuid().optional(),
  /** The vendor on the bill. One with the same GST no. or name is reused and its details updated; otherwise it is added. */
  supplier: vendorSchema.optional(),
  /** Just the vendor's name, when that is all there is. */
  supplierName: z.string().min(1).optional(),
  purchaseDate: z.coerce.date().optional(),
  items: z
    .array(z.union([existingLineSchema, newProductLineSchema]))
    .min(1)
    .max(500),
  amountPaid: z.number().min(0).default(0),
  paymentMethod: paymentMethodSchema.optional(),
  notes: z.string().optional(),
  /** The vendor's own bill number. */
  billNumber: z.string().trim().max(60).optional(),
  /** GST on the bill: inside the item costs, or added on top of them. */
  gst: z
    .object({
      mode: z.enum(GST_MODES),
      rate: z.number().min(0).max(40),
      interState: z.boolean().default(false),
      /** Whose GST number is on the bill; needed on a central purchase. */
      companyId: z.uuid().optional(),
    })
    .optional(),
});
export type PurchaseInput = z.infer<typeof purchaseSchema>;

@Injectable()
export class PurchasesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
  ) {}

  /**
   * Records a purchase and adds its quantities to the shared stock, all in one transaction.
   * Without a company it is a central purchase, numbered CPUR-xxxxx. `applyPrices` false leaves the sale
   * prices of existing products alone (they are waiting for approval).
   */
  create(companyId: string | undefined, userId: string, input: PurchaseInput, applyPrices = true) {
    const central = !companyId;
    return this.prisma.$transaction(async (tx) => {
      const existing = input.items.filter((i): i is ExistingLine => !isNewProductLine(i));
      const variants = await this.inventory.variantsBySku(
        tx,
        existing.map((i) => i.sku),
      );
      const prices = pricesByProduct(existing, variants);
      const vendor = input.supplier ?? (input.supplierName ? { name: input.supplierName } : undefined);
      const supplierId = input.supplierId ?? (vendor && (await saveVendor(tx, companyId, vendor)));
      const lines: Prisma.PurchaseItemUncheckedCreateWithoutPurchaseInput[] = [];
      for (const i of input.items) {
        if (!isNewProductLine(i)) {
          const variant = variants.get(i.sku)!;
          lines.push({
            variantId: variant.id,
            quantity: i.quantity,
            unitCost: i.unitCost,
            lineTotal: round2(i.quantity * i.unitCost),
            salePrice: i.salePrice,
            weightGrams: i.weightGrams,
          });
          // The bill fills in a weight the product does not have yet; it never replaces one.
          if (i.weightGrams)
            await tx.product.updateMany({ where: { id: variant.product.id, weightGrams: null }, data: { weightGrams: i.weightGrams } });
          continue;
        }
        const product = await createProductInTx(tx, { ...i.newProduct, costPrice: i.unitCost });
        const ordered = variantsInOrder(product.variants);
        // One SKU (no variations, or one stock count for all of them) takes the total.
        const quantities = ordered.length === 1 ? [i.quantities.reduce((a, b) => a + b, 0)] : i.quantities;
        for (const [k, v] of ordered.entries()) {
          const quantity = quantities[k] ?? 0;
          if (quantity > 0)
            lines.push({
              variantId: v.id,
              quantity,
              unitCost: i.unitCost,
              lineTotal: round2(quantity * i.unitCost),
              salePrice: i.salePrice,
              weightGrams: i.newProduct.weightGrams,
            });
        }
      }
      if (applyPrices) for (const [productId, p] of prices) await setPricesInTx(tx, productId, p);
      if (!lines.length) throw new ConflictException('A purchase needs at least one piece');
      const subtotal = round2(lines.reduce((s, l) => s + Number(l.lineTotal), 0));
      const hasGst = !!input.gst && input.gst.mode !== 'NONE' && input.gst.rate > 0;
      const gstCompanyId = hasGst ? (input.gst!.companyId ?? companyId) : undefined;
      if (hasGst && !gstCompanyId) throw new BadRequestException('Choose whose GST number is on this bill');
      const { total, tax } = billGst(subtotal, hasGst ? input.gst!.mode : 'NONE', input.gst?.rate ?? 0);
      const seq = await nextCounter(tx, central ? 'purchase:central' : `purchase:${companyId}`);

      const purchase = await tx.purchase.create({
        data: {
          companyId: companyId ?? null,
          number: `${central ? 'CPUR' : 'PUR'}-${String(seq).padStart(5, '0')}`,
          supplierId,
          purchaseDate: input.purchaseDate,
          subtotal,
          total,
          billNumber: input.billNumber || undefined,
          ...(hasGst && {
            gstMode: input.gst!.mode,
            gstRate: input.gst!.rate,
            gstInterState: input.gst!.interState,
            gstAmount: tax,
            gstCompanyId,
          }),
          amountPaid: input.amountPaid,
          paymentStatus: paymentStatusFor(total, input.amountPaid),
          paymentMethod: input.paymentMethod,
          notes: input.notes,
          createdById: userId,
          items: { create: lines },
        },
      });
      if (input.amountPaid > 0 && input.paymentMethod) {
        await tx.payment.create({
          data: { companyId: companyId ?? null, purchaseId: purchase.id, amount: input.amountPaid, method: input.paymentMethod },
        });
      }
      for (const l of lines) {
        await this.inventory.stockIn(tx, {
          variantId: l.variantId,
          quantity: l.quantity,
          type: 'PURCHASE',
          unitCost: Number(l.unitCost),
          purchaseId: purchase.id,
          createdById: userId,
        });
      }
      await recordEvent(tx, 'purchase.created', { purchaseId: purchase.id });
      return tx.purchase.findUniqueOrThrow({ where: { id: purchase.id }, include: purchaseInclude });
    });
  }

  /** Sale prices on this bill that differ from what the products sell at now, per product. */
  async priceChanges(input: PurchaseInput) {
    const lines = input.items.filter((i): i is ExistingLine => !isNewProductLine(i) && !!i.prices?.length);
    if (!lines.length) return [];
    const variants = await this.inventory.variantsBySku(
      this.prisma,
      lines.map((l) => l.sku),
    );
    const wanted = pricesByProduct(lines, variants);
    const products = await this.prisma.product.findMany({
      where: { id: { in: [...wanted.keys()] } },
      select: { id: true, sku: true, name: true, storefronts: { select: { storefrontId: true, price: true } } },
    });
    return products.flatMap((p) => {
      const now = new Map(p.storefronts.map((l) => [l.storefrontId, Number(l.price)]));
      const prices = wanted.get(p.id)!.filter((w) => now.get(w.storefrontId) !== w.price);
      return prices.length ? [{ productId: p.id, sku: p.sku, name: p.name, prices }] : [];
    });
  }

  async setPrices(productId: string, prices: { storefrontId: string; price: number }[]) {
    await this.prisma.$transaction((tx) => setPricesInTx(tx, productId, prices));
  }

  /** Vendors to pick from, last used or changed first; the same firm saved more than once is listed once. */
  async vendors(scope: CompanyScopeValue) {
    const rows = await this.prisma.supplier.findMany({
      where: companyOrCentralWhere(withCentral(scope)),
      orderBy: { updatedAt: 'desc' },
      select: { id: true, name: true, gstin: true, phone: true, address: true },
      take: 1000,
    });
    const seen = new Set<string>();
    return rows.filter((r) => {
      const key = `${r.name.trim().toLowerCase()}|${r.gstin ?? ''}`;
      return !seen.has(key) && seen.add(key);
    });
  }

  async list(scope: CompanyScopeValue, page: number, pageSize: number, search?: string) {
    const where: Prisma.PurchaseWhereInput = {
      ...companyOrCentralWhere(withCentral(scope)),
      ...(search
        ? {
            AND: [
              {
                OR: [
                  { number: { contains: search, mode: 'insensitive' } },
                  { supplier: { name: { contains: search, mode: 'insensitive' } } },
                  { supplier: { gstin: { contains: search, mode: 'insensitive' } } },
                  { supplier: { phone: { contains: search } } },
                ],
              },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.purchase.findMany({
        where,
        include: {
          company: { select: { id: true, name: true } },
          supplier: { select: { name: true } },
          createdBy: { select: { name: true } },
          _count: { select: { items: true } },
        },
        orderBy: { purchaseDate: 'desc' },
        ...paginate(page, pageSize),
      }),
      this.prisma.purchase.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }

  /** Records a payment made to the supplier against this bill; refuses more than is due. Central bills take no company. */
  recordPayment(companyId: string | undefined, id: string, p: PaymentInput) {
    return this.prisma.$transaction(async (tx) => {
      const bill = await tx.purchase.findFirst({ where: { id, companyId: companyId ?? null } });
      if (!bill) throw new NotFoundException();
      const due = round2(Number(bill.total) - Number(bill.amountPaid));
      if (round2(p.amount) > due) throw new ConflictException(`Only ₹${due} is due on this bill`);
      const paid = round2(Number(bill.amountPaid) + p.amount);
      await tx.payment.create({
        data: { companyId: companyId ?? null, purchaseId: id, amount: p.amount, method: p.method, reference: p.reference, notes: p.notes },
      });
      await tx.purchase.update({ where: { id }, data: { amountPaid: paid, paymentStatus: paymentStatusFor(Number(bill.total), paid) } });
      await recordEvent(tx, 'purchase.payment_made', {
        purchaseId: id,
        payment: { amount: p.amount, method: p.method, reference: p.reference },
      });
      return tx.purchase.findUniqueOrThrow({ where: { id }, include: purchaseInclude });
    });
  }

  async get(scope: CompanyScopeValue, id: string) {
    const p = await this.prisma.purchase.findFirst({
      where: { id, ...companyOrCentralWhere(withCentral(scope)) },
      include: purchaseInclude,
    });
    if (!p) throw new NotFoundException();
    return p;
  }
}

/** The new sale prices per product. Sizes of one design share their prices, so two lines may not disagree. */
function pricesByProduct(lines: ExistingLine[], variants: Awaited<ReturnType<InventoryService['variantsBySku']>>) {
  const out = new Map<string, { storefrontId: string; price: number }[]>();
  for (const l of lines) {
    if (!l.prices?.length) continue;
    const { product } = variants.get(l.sku)!;
    const list = out.get(product.id) ?? [];
    for (const p of l.prices) {
      const same = list.find((x) => x.storefrontId === p.storefrontId);
      if (!same) list.push(p);
      else if (same.price !== p.price)
        throw new ConflictException(`${product.name} has two different sale prices on this bill: ₹${same.price} and ₹${p.price}`);
    }
    out.set(product.id, list);
  }
  return out;
}

/**
 * Finds the vendor by GST no., or by name when the GST no. doesn't say otherwise, and brings its details up to
 * date; adds it when it is new. Details left empty keep what is saved.
 */
async function saveVendor(tx: Prisma.TransactionClient, companyId: string | undefined, v: VendorInput) {
  const matches = await tx.supplier.findMany({
    where: {
      AND: [
        { OR: [{ companyId: null }, ...(companyId ? [{ companyId }] : [])] },
        { OR: [{ name: { equals: v.name, mode: 'insensitive' } }, ...(v.gstin ? [{ gstin: v.gstin }] : [])] },
      ],
    },
    orderBy: { updatedAt: 'desc' },
  });
  const found = matches.find((m) => v.gstin && m.gstin === v.gstin) ?? matches.find((m) => !m.gstin || !v.gstin || m.gstin === v.gstin);
  const data = { name: v.name, gstin: v.gstin, phone: v.phone, address: v.address };
  if (!found) return (await tx.supplier.create({ data: { ...data, companyId: companyId ?? null } })).id;
  await tx.supplier.update({ where: { id: found.id }, data });
  return found.id;
}

/** Central bills fill the shared stock every brand sells from, so they are listed in every brand's view. */
const withCentral = (scope: CompanyScopeValue): CompanyScopeValue => ({ ...scope, includeCentral: true });

const purchaseInclude = {
  company: { select: { id: true, name: true } },
  gstCompany: { select: { id: true, name: true } },
  supplier: true,
  createdBy: { select: { id: true, name: true } },
  items: { include: { variant: { select: { sku: true, product: { select: { name: true } } } } } },
  payments: { orderBy: { paidAt: 'asc' } },
} as const;
