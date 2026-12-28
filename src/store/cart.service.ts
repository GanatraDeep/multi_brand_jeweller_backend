import { Injectable } from '@nestjs/common';
import { usableCoupons } from '../affiliates/ledger.service';
import { round2 } from '../common/money';
import { PrismaService } from '../prisma/prisma.service';
import { checkoutDetails, codAdvance, type PayMethod, shippingFor } from '../storefronts/checkout-settings';
import { type CartLine, type CustomerContext, priceCart, type Quote, toRule } from '../storefronts/discounts';
import { presentPrice } from './store-presenter';

export interface CartItemInput {
  /** Variant SKU, or the product SKU for a design with a single variant. */
  sku: string;
  quantity: number;
}

interface StoreRef {
  id: string;
  settings?: unknown;
  priceDisplay: 'ACTUAL_AND_DISCOUNTED' | 'DISCOUNTED_ONLY' | 'ACTUAL_ONLY';
  defaultMoq: number;
}

/** Prices a shopper's bag on one brand: today's prices, stock and the brand's live offers. */
@Injectable()
export class CartService {
  constructor(private readonly prisma: PrismaService) {}

  async quote(
    sf: StoreRef,
    items: CartItemInput[],
    opts: { code?: string | null; customer?: CustomerContext; paymentMethod?: PayMethod } = {},
  ) {
    const wanted = items.slice(0, 100);
    const skus = [...new Set(wanted.map((i) => i.sku))];
    const variants = await this.prisma.productVariant.findMany({
      where: {
        isActive: true,
        OR: [{ sku: { in: skus } }, { product: { sku: { in: skus } } }],
        product: { status: 'ACTIVE', storefronts: { some: { storefrontId: sf.id, isVisible: true } } },
      },
      include: {
        product: {
          include: {
            category: { select: { slug: true, name: true } },
            images: { orderBy: { sortOrder: 'asc' }, take: 1 },
            storefronts: { where: { storefrontId: sf.id } },
          },
        },
      },
    });

    const lines: {
      sku: string;
      productSku: string;
      name: string;
      attributes: Record<string, string>;
      imageUrl: string | null;
      category: string | null;
      unitPrice: number;
      compareAtPrice: number | null;
      quantity: number;
      moq: number;
      inStock: boolean;
      available: number | null;
    }[] = [];
    const missing: string[] = [];
    for (const item of wanted) {
      const v = variants.find((x) => x.sku === item.sku) ?? variants.find((x) => x.product.sku === item.sku);
      const listing = v?.product.storefronts[0];
      if (!v || !listing) {
        missing.push(item.sku);
        continue;
      }
      const price = presentPrice(Number(listing.price), Number(listing.discountPercent), sf.priceDisplay);
      const available = v.product.trackStock ? v.stockQuantity : null;
      const existing = lines.find((l) => l.sku === v.sku);
      if (existing) {
        existing.quantity += item.quantity;
        continue;
      }
      lines.push({
        sku: v.sku,
        productSku: v.product.sku,
        name: v.product.name,
        attributes: (v.attributes ?? {}) as Record<string, string>,
        imageUrl: v.product.images[0]?.url ?? null,
        category: v.product.category?.slug ?? null,
        unitPrice: price.finalPrice,
        compareAtPrice: price.compareAtPrice,
        quantity: item.quantity,
        moq: listing.moq ?? sf.defaultMoq,
        inStock: available === null || available > 0,
        available,
      });
    }

    const rules = (await this.prisma.discount.findMany({ where: { storefrontId: sf.id, isActive: true, ...usableCoupons } })).map(toRule);
    const cartLines: CartLine[] = lines.map((l) => ({
      productSku: l.productSku,
      categorySlug: l.category,
      unitPrice: l.unitPrice,
      quantity: l.quantity,
    }));
    // Delivery is charged on the bag after item discounts, so price once without it, then with it.
    const first = priceCart(cartLines, rules, { code: opts.code, customer: opts.customer });
    const itemsNet = round2(first.subtotal - first.lineDiscounts.reduce((a, b) => a + b, 0));
    const fee = shippingFor(sf.settings, itemsNet);
    const q: Quote = priceCart(cartLines, rules, { code: opts.code, customer: opts.customer, shipping: fee });
    const cod = checkoutDetails(sf.settings).cod;
    const codFee = opts.paymentMethod === 'COD' && lines.length ? cod.fee : 0;
    const total = round2(q.total + codFee);
    const advance = opts.paymentMethod === 'COD' && lines.length ? codAdvance(sf.settings, total) : 0;
    return {
      lines: lines.map((l, i) => ({
        ...l,
        lineTotal: round2(l.unitPrice * l.quantity),
        discount: q.lineDiscounts[i] ?? 0,
      })),
      missing,
      subtotal: q.subtotal,
      applied: q.applied,
      discountTotal: q.discountTotal,
      shipping: q.shipping,
      codFee,
      total,
      /** Partial COD: paid now, and collected on delivery. */
      advance,
      codBalance: opts.paymentMethod === 'COD' ? round2(total - advance) : 0,
      coupon: q.coupon,
      hints: q.hints,
    };
  }
}
