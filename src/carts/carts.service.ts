import { randomBytes } from 'node:crypto';
import { Injectable, NotFoundException } from '@nestjs/common';
import { type CompanyScopeValue, companyWhere } from '../common/decorators';
import { paginate } from '../common/pagination';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CartService } from '../store/cart.service';

interface StoreRef {
  id: string;
  settings?: unknown;
  priceDisplay: 'ACTUAL_AND_DISCOUNTED' | 'DISCOUNTED_ONLY' | 'ACTUAL_ONLY';
  defaultMoq: number;
}
export interface SyncItem {
  sku: string;
  quantity: number;
}
export type CartState = 'active' | 'abandoned' | 'ordered';

const newToken = () => randomBytes(18).toString('base64url');
const HOUR = 3600_000;

/** Website carts: saved for the shopper, shown to the admin. */
@Injectable()
export class CartsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: CartService,
  ) {}

  // ── Website ──

  /**
   * The shopper's saved cart: a signed-in customer's own, with any guest cart from this browser merged in,
   * or the guest cart by its token. Lines come with today's details so the bag can show them.
   */
  async load(sf: StoreRef, token: string | undefined, customerId: string | undefined) {
    const guest = token
      ? await this.prisma.cart.findFirst({ where: { token, storefrontId: sf.id, status: 'OPEN' }, include: { items: true } })
      : null;
    let cart = guest && (!guest.customerId || guest.customerId === customerId) ? guest : null;
    if (customerId) {
      const own = await this.prisma.cart.findFirst({
        where: { storefrontId: sf.id, customerId, status: 'OPEN', ...(cart ? { id: { not: cart.id } } : {}) },
        orderBy: { lastActivityAt: 'desc' },
        include: { items: true },
      });
      if (own && cart) {
        // This browser's guest cart joins the customer's saved one; the larger quantity wins.
        await this.prisma.$transaction(async (tx) => {
          for (const i of cart!.items) {
            const mine = own.items.find((x) => x.variantId === i.variantId);
            if (!mine)
              await tx.cartItem.create({ data: { cartId: own.id, variantId: i.variantId, quantity: i.quantity, unitPrice: i.unitPrice } });
            else if (i.quantity > mine.quantity) await tx.cartItem.update({ where: { id: mine.id }, data: { quantity: i.quantity } });
          }
          await tx.cart.delete({ where: { id: cart!.id } });
        });
        cart = await this.prisma.cart.findUniqueOrThrow({ where: { id: own.id }, include: { items: true } });
        await this.refresh(sf, cart.id);
      } else if (own) cart = own;
      else if (cart && !cart.customerId) await this.prisma.cart.update({ where: { id: cart.id }, data: { customerId } });
    }
    if (!cart) return { token: null, code: null, items: [] };
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: cart.items.map((i) => i.variantId) } },
      select: { id: true, sku: true },
    });
    const items = cart.items
      .map((i) => ({ sku: variants.find((v) => v.id === i.variantId)?.sku, quantity: i.quantity }))
      .filter((i): i is SyncItem => !!i.sku);
    const q = items.length ? await this.pricing.quote(sf, items) : { lines: [] };
    return {
      token: cart.token,
      code: cart.code,
      items: q.lines.map((l) => ({
        sku: l.sku,
        productSku: l.productSku,
        name: l.name,
        imageUrl: l.imageUrl,
        price: l.unitPrice,
        variant: Object.values(l.attributes).join(' / '),
        quantity: l.quantity,
        moq: l.moq,
      })),
    };
  }

  /** Saves the bag as it is now in the browser. Returns the token to keep. */
  async sync(sf: StoreRef, token: string | undefined, customerId: string | undefined, items: SyncItem[], code?: string | null) {
    let cart = token ? await this.prisma.cart.findFirst({ where: { token, storefrontId: sf.id } }) : null;
    // A cart that became an order, or belongs to someone else, is not reused.
    if (cart && (cart.status !== 'OPEN' || (cart.customerId && customerId && cart.customerId !== customerId))) cart = null;
    if (!cart && !items.length) return { token: null };
    if (!cart && customerId)
      cart = await this.prisma.cart.findFirst({
        where: { storefrontId: sf.id, customerId, status: 'OPEN' },
        orderBy: { lastActivityAt: 'desc' },
      });
    if (!cart) cart = await this.prisma.cart.create({ data: { storefrontId: sf.id, token: newToken(), customerId: customerId ?? null } });

    const q = items.length ? await this.pricing.quote(sf, items) : { lines: [], subtotal: 0 };
    const variants = await this.prisma.productVariant.findMany({
      where: { sku: { in: q.lines.map((l) => l.sku) } },
      select: { id: true, sku: true },
    });
    const cartId = cart.id;
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.cartItem.findMany({ where: { cartId } });
      const keep = new Set<string>();
      for (const l of q.lines) {
        const v = variants.find((x) => x.sku === l.sku);
        if (!v) continue;
        keep.add(v.id);
        const found = existing.find((e) => e.variantId === v.id);
        if (!found) await tx.cartItem.create({ data: { cartId, variantId: v.id, quantity: l.quantity, unitPrice: l.unitPrice } });
        else if (found.quantity !== l.quantity || Number(found.unitPrice) !== l.unitPrice)
          await tx.cartItem.update({ where: { id: found.id }, data: { quantity: l.quantity, unitPrice: l.unitPrice } });
      }
      const gone = existing.filter((e) => !keep.has(e.variantId)).map((e) => e.id);
      if (gone.length) await tx.cartItem.deleteMany({ where: { id: { in: gone } } });
      await tx.cart.update({
        where: { id: cartId },
        data: {
          itemCount: q.lines.reduce((s, l) => s + l.quantity, 0),
          value: q.subtotal,
          code: code ?? null,
          lastActivityAt: new Date(),
          ...(customerId && !cart!.customerId ? { customerId } : {}),
        },
      });
    });
    return { token: cart.token };
  }

  private async refresh(sf: StoreRef, cartId: string) {
    const items = await this.prisma.cartItem.findMany({ where: { cartId }, include: { variant: { select: { sku: true } } } });
    const q = items.length
      ? await this.pricing.quote(
          sf,
          items.map((i) => ({ sku: i.variant.sku, quantity: i.quantity })),
        )
      : null;
    await this.prisma.cart.update({
      where: { id: cartId },
      data: { itemCount: items.reduce((s, i) => s + i.quantity, 0), value: q?.subtotal ?? 0, lastActivityAt: new Date() },
    });
  }

  /** The order went through: the cart is kept as history and a new one starts next time. */
  async markOrdered(tx: Prisma.TransactionClient, sf: { id: string }, token: string | undefined, saleId: string, customerId: string) {
    if (!token) return;
    await tx.cart.updateMany({
      where: { token, storefrontId: sf.id, status: 'OPEN' },
      data: { status: 'ORDERED', saleId, orderedAt: new Date(), customerId, lastActivityAt: new Date() },
    });
  }

  // ── Admin ──

  private where(scope: CompanyScopeValue, q: { storefrontId?: string }): Prisma.CartWhereInput {
    return {
      storefront: companyWhere(scope),
      ...(q.storefrontId ? { storefrontId: q.storefrontId } : {}),
    };
  }

  private stateWhere(state: CartState | undefined, cut: Date): Prisma.CartWhereInput {
    if (state === 'ordered') return { status: 'ORDERED' };
    if (state === 'active') return { status: 'OPEN', itemCount: { gt: 0 }, lastActivityAt: { gte: cut } };
    if (state === 'abandoned') return { status: 'OPEN', itemCount: { gt: 0 }, lastActivityAt: { lt: cut } };
    return { OR: [{ status: 'ORDERED' }, { itemCount: { gt: 0 } }] };
  }

  async list(
    scope: CompanyScopeValue,
    q: { storefrontId?: string; state?: CartState; hours: number; search?: string; page: number; pageSize: number },
  ) {
    const cut = new Date(Date.now() - q.hours * HOUR);
    const where: Prisma.CartWhereInput = {
      AND: [
        this.where(scope, q),
        this.stateWhere(q.state, cut),
        q.search
          ? {
              OR: [
                { customer: { name: { contains: q.search, mode: 'insensitive' } } },
                { customer: { email: { contains: q.search, mode: 'insensitive' } } },
                { customer: { phone: { contains: q.search } } },
                { items: { some: { variant: { sku: { contains: q.search, mode: 'insensitive' } } } } },
              ],
            }
          : {},
      ],
    };
    const [rows, total] = await Promise.all([
      this.prisma.cart.findMany({
        where,
        orderBy: { lastActivityAt: 'desc' },
        ...paginate(q.page, q.pageSize),
        include: {
          storefront: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true, email: true, phone: true } },
          sale: { select: { id: true, number: true } },
          items: {
            take: 4,
            orderBy: { addedAt: 'asc' },
            include: {
              variant: {
                select: {
                  sku: true,
                  product: { select: { name: true, images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } } } },
                },
              },
            },
          },
          _count: { select: { items: true } },
        },
      }),
      this.prisma.cart.count({ where }),
    ]);
    return {
      total,
      page: q.page,
      pageSize: q.pageSize,
      items: rows.map((c) => ({
        id: c.id,
        state: (c.status === 'ORDERED' ? 'ordered' : c.lastActivityAt < cut ? 'abandoned' : 'active') as CartState,
        storefront: c.storefront,
        customer: c.customer,
        sale: c.sale,
        itemCount: c.itemCount,
        lines: c._count.items,
        value: Number(c.value),
        code: c.code,
        createdAt: c.createdAt,
        lastActivityAt: c.lastActivityAt,
        orderedAt: c.orderedAt,
        preview: c.items.map((i) => ({
          sku: i.variant.sku,
          name: i.variant.product.name,
          imageUrl: i.variant.product.images[0]?.url ?? null,
        })),
      })),
    };
  }

  async get(scope: CompanyScopeValue, id: string, hours: number) {
    const c = await this.prisma.cart.findFirst({
      where: { id, ...this.where(scope, {}) },
      include: {
        storefront: { select: { id: true, name: true } },
        customer: { select: { id: true, name: true, email: true, phone: true } },
        sale: { select: { id: true, number: true, total: true, status: true } },
        items: {
          orderBy: { addedAt: 'asc' },
          include: {
            variant: {
              select: {
                sku: true,
                attributes: true,
                stockQuantity: true,
                product: {
                  select: {
                    id: true,
                    name: true,
                    trackStock: true,
                    images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!c) throw new NotFoundException('Cart not found');
    const cut = new Date(Date.now() - hours * HOUR);
    return {
      id: c.id,
      state: (c.status === 'ORDERED' ? 'ordered' : c.lastActivityAt < cut ? 'abandoned' : 'active') as CartState,
      storefront: c.storefront,
      customer: c.customer,
      sale: c.sale ? { ...c.sale, total: Number(c.sale.total) } : null,
      code: c.code,
      value: Number(c.value),
      itemCount: c.itemCount,
      createdAt: c.createdAt,
      lastActivityAt: c.lastActivityAt,
      orderedAt: c.orderedAt,
      items: c.items.map((i) => ({
        sku: i.variant.sku,
        productId: i.variant.product.id,
        name: i.variant.product.name,
        variant: Object.values((i.variant.attributes ?? {}) as Record<string, string>).join(' / '),
        imageUrl: i.variant.product.images[0]?.url ?? null,
        quantity: i.quantity,
        unitPrice: Number(i.unitPrice),
        stock: i.variant.product.trackStock ? i.variant.stockQuantity : null,
        addedAt: i.addedAt,
      })),
    };
  }

  /**
   * Totals for the period, and which products are added to carts and how often those carts become orders,
   * so strong interest with weak conversion stands out (PRD §40).
   */
  async insights(scope: CompanyScopeValue, q: { storefrontId?: string; hours: number; days: number }) {
    const cut = new Date(Date.now() - q.hours * HOUR);
    const since = new Date(Date.now() - q.days * 24 * HOUR);
    const base: Prisma.CartWhereInput = { ...this.where(scope, q), lastActivityAt: { gte: since } };
    const [active, abandoned, ordered] = await Promise.all(
      (['active', 'abandoned', 'ordered'] as const).map((s) =>
        this.prisma.cart.aggregate({ where: { AND: [base, this.stateWhere(s, cut)] }, _count: true, _sum: { value: true } }),
      ),
    );
    const items = await this.prisma.cartItem.findMany({
      where: { cart: { AND: [base, this.stateWhere(undefined, cut)] } },
      take: 50_000,
      select: {
        quantity: true,
        unitPrice: true,
        cart: { select: { id: true, status: true, lastActivityAt: true } },
        variant: {
          select: {
            product: {
              select: { id: true, sku: true, name: true, images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } } },
            },
          },
        },
      },
    });
    const byProduct = new Map<
      string,
      {
        id: string;
        sku: string;
        name: string;
        imageUrl: string | null;
        carts: Set<string>;
        ordered: Set<string>;
        abandoned: Set<string>;
        quantity: number;
        value: number;
      }
    >();
    for (const i of items) {
      const p = i.variant.product;
      let row = byProduct.get(p.id);
      if (!row) {
        row = {
          id: p.id,
          sku: p.sku,
          name: p.name,
          imageUrl: p.images[0]?.url ?? null,
          carts: new Set(),
          ordered: new Set(),
          abandoned: new Set(),
          quantity: 0,
          value: 0,
        };
        byProduct.set(p.id, row);
      }
      row.carts.add(i.cart.id);
      if (i.cart.status === 'ORDERED') row.ordered.add(i.cart.id);
      else if (i.cart.lastActivityAt < cut) row.abandoned.add(i.cart.id);
      row.quantity += i.quantity;
      row.value += i.quantity * Number(i.unitPrice);
    }
    const products = [...byProduct.values()]
      .map((r) => ({
        id: r.id,
        sku: r.sku,
        name: r.name,
        imageUrl: r.imageUrl,
        carts: r.carts.size,
        ordered: r.ordered.size,
        abandoned: r.abandoned.size,
        quantity: r.quantity,
        value: Math.round(r.value * 100) / 100,
        conversion: r.carts.size ? Math.round((r.ordered.size / r.carts.size) * 100) : 0,
      }))
      .sort((a, b) => b.abandoned - a.abandoned || b.carts - a.carts)
      .slice(0, 100);
    const n = (a: { _count: number }) => a._count;
    const v = (a: { _sum: { value: unknown } }) => Number(a._sum.value ?? 0);
    const all = n(active) + n(abandoned) + n(ordered);
    return {
      days: q.days,
      hours: q.hours,
      active: { count: n(active), value: v(active) },
      abandoned: { count: n(abandoned), value: v(abandoned) },
      ordered: { count: n(ordered), value: v(ordered) },
      conversion: all ? Math.round((n(ordered) / all) * 100) : 0,
      products,
    };
  }
}
