import { publicBase, storefrontBase, whatsappNumber } from '../common/links';
import { round2 } from '../common/money';
import { readCatalogueSettings } from '../catalogues/catalogue-settings';
import type { Prisma } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import { addressText } from '../sales/address';
import { type EventName, type EventPayload, EVENTS } from './events';

export interface CatalogueFile {
  /** Below the upload folder, e.g. catalogues/<token>/Fezy-SO-00012.pdf */
  path: string;
  name: string;
  part: number;
  parts: number;
  pages: number;
  items: number;
  bytes: number;
}

type Db = PrismaService | Prisma.TransactionClient;

const STATUS_LABEL: Record<string, string> = {
  CREATED: 'New',
  PROCESSING: 'Processing',
  VERIFIED: 'Verified',
  PACKED: 'Packed',
  SHIPPED: 'Shipped',
  DELIVERED: 'Delivered',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

export const fileUrl = (f: { path: string }) => `${publicBase()}/media/${f.path.split('/').map(encodeURIComponent).join('/')}`;

/** The customer's page for a catalogue on the brand's website, or its PDF when the brand has no domain. */
export function catalogueUrl(c: { token: string; files: unknown }, domains: { hostname: string; isPrimary: boolean }[] | undefined) {
  const base = storefrontBase(domains);
  if (base) return `${base}/catalogue/${c.token}`;
  const first = (c.files as CatalogueFile[])[0];
  return first ? fileUrl(first) : '';
}

/** The website a catalogue opens on: its own brand, or the company's first one for direct orders. */
export function catalogueStorefront(db: Db, c: { companyId: string; storefrontId: string | null }) {
  return db.storefront.findFirst({
    where: c.storefrontId ? { id: c.storefrontId } : { companyId: c.companyId, isActive: true },
    include: { domains: true },
    orderBy: { createdAt: 'asc' },
  });
}

export interface BuiltContext {
  context: Record<string, unknown>;
  /** One line for the delivery log. */
  summary: string;
  /** What the event is about, to list deliveries beside it. */
  refId: string | null;
  storefrontId: string | null;
  source: string | null;
  status: string | null;
  /** Catalogue events: one entry per PDF. */
  files: Record<string, unknown>[];
}

const party = (p: { name: string; phone?: string | null; email?: string | null }, phone: string | null | undefined, code: string) => {
  const full = whatsappNumber(phone, code) ?? '';
  return {
    name: p.name,
    /** With country code, as WhatsApp wants it. */
    phone: full,
    phoneLocal: full.startsWith(code) ? full.slice(code.length) : full,
    countryCode: code,
    email: p.email ?? '',
  };
};

/** Collects the data an event's placeholders are filled from. Null when what it was about no longer exists. */
export async function buildContext(
  db: Db,
  event: { id: string; type: EventName; createdAt: Date },
  p: EventPayload,
): Promise<BuiltContext | null> {
  const { countryCode } = await readCatalogueSettings(db);
  const catalogue = p.catalogueId ? await db.catalogue.findUnique({ where: { id: p.catalogueId }, omit: { items: true } }) : null;
  if (p.catalogueId && !catalogue) return null;
  const invoice = p.invoiceId ? await db.invoice.findUnique({ where: { id: p.invoiceId } }) : null;
  if (p.invoiceId && !invoice) return null;
  const saleId = p.saleId ?? catalogue?.saleId ?? invoice?.saleId;
  const sale = saleId
    ? await db.sale.findUnique({
        where: { id: saleId },
        include: {
          customer: true,
          items: {
            include: {
              variant: {
                select: {
                  attributes: true,
                  product: {
                    select: {
                      category: { select: { name: true } },
                      images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { url: true } },
                    },
                  },
                },
              },
            },
          },
        },
      })
    : null;
  if (p.saleId && !sale) return null;
  const purchase = p.purchaseId
    ? await db.purchase.findUnique({ where: { id: p.purchaseId }, include: { supplier: true, _count: { select: { items: true } } } })
    : null;
  if (p.purchaseId && !purchase) return null;

  const owing = p.customerId ? await db.customer.findUnique({ where: { id: p.customerId } }) : null;
  if (p.customerId && !owing) return null;

  const access = p.accessId
    ? await db.storeAccess.findUnique({
        where: { id: p.accessId },
        include: { customer: true, storefront: { select: { companyId: true } } },
      })
    : null;
  if (p.accessId && !access) return null;
  const request = p.orderRequestId
    ? await db.orderRequest.findUnique({
        where: { id: p.orderRequestId },
        include: { customer: true, storefront: { select: { companyId: true } } },
      })
    : null;
  if (p.orderRequestId && !request) return null;
  const priv = access ?? request;

  const companyId =
    sale?.companyId ?? catalogue?.companyId ?? purchase?.companyId ?? owing?.companyId ?? priv?.storefront.companyId ?? null;
  const storefrontId = sale?.storefrontId ?? catalogue?.storefrontId ?? owing?.storefrontId ?? priv?.storefrontId ?? null;
  const company = companyId ? await db.company.findUnique({ where: { id: companyId } }) : null;
  const storefront = companyId ? await catalogueStorefront(db, { companyId, storefrontId }) : null;
  const status = p.status ?? sale?.status ?? null;
  const context: Record<string, unknown> = {
    event: { id: event.id, name: event.type, label: EVENTS[event.type].label, time: event.createdAt.toISOString() },
    company: { name: company?.name ?? '', phone: company?.phone ?? '', email: company?.email ?? '', gstin: company?.gstin ?? '' },
    brand: {
      name: (storefrontId ? storefront?.name : null) ?? company?.name ?? '',
      slug: storefront?.slug ?? '',
      url: storefrontBase(storefront?.domains) ?? '',
    },
  };

  if (sale) {
    const total = Number(sale.total);
    const paid = Number(sale.amountPaid);
    context.order = {
      id: sale.id,
      number: sale.number,
      status,
      statusLabel: STATUS_LABEL[status ?? ''] ?? status,
      previousStatus: p.previousStatus ?? '',
      source: sale.source,
      date: sale.saleDate.toISOString(),
      subtotal: Number(sale.subtotal),
      discount: Number(sale.discountTotal),
      shipping: Number(sale.shippingTotal),
      total,
      paid,
      due: round2(total - paid),
      paymentStatus: sale.paymentStatus,
      notes: sale.notes ?? '',
      reason: p.reason ?? '',
      itemCount: sale.items.length,
      pieceCount: sale.items.reduce((s, i) => s + i.quantity, 0),
      items: sale.items.map((i) => ({
        sku: i.sku,
        name: i.productName,
        variant: Object.values(i.variant.attributes as Record<string, string>).join(' / '),
        category: i.variant.product.category.name,
        quantity: i.quantity,
        price: Number(i.unitPrice),
        discount: Number(i.discount),
        total: Number(i.lineTotal),
        imageUrl: i.variant.product.images[0]?.url ?? '',
      })),
    };
  }
  if (sale || catalogue) {
    const phone = p.phone ?? catalogue?.customerPhone ?? sale?.customer?.phone;
    context.customer = {
      ...party({ name: catalogue?.customerName ?? sale?.customer?.name ?? '', email: sale?.customer?.email }, phone, countryCode),
      address: sale?.customer?.address ?? '',
      gstin: sale?.customer?.gstin ?? '',
    };
  }
  if (owing && p.reminder) {
    context.customer = {
      ...party({ name: owing.name, email: owing.email }, p.phone ?? owing.phone, countryCode),
      address: owing.address ?? '',
      gstin: owing.gstin ?? '',
    };
    const inr = (v: number) => `₹${v.toLocaleString('en-IN')}`;
    context.reminder = {
      due: p.reminder.due,
      billCount: p.reminder.bills.length,
      oldestDays: p.reminder.oldestDays,
      message: p.message ?? '',
      billList: p.reminder.bills.map((b) => `${b.number} · ${inr(b.due)} · ${b.days} days`).join('\n'),
      bills: p.reminder.bills,
    };
  }
  if (access) {
    const c = access.customer;
    context.customer = { ...party(c, c.phone, countryCode), address: c.address ?? '', gstin: c.gstin ?? '' };
    context.access = {
      businessName: access.businessName ?? '',
      city: access.city ?? '',
      message: access.message ?? '',
      until: access.expiresAt?.toISOString() ?? '',
    };
  }
  if (request) {
    const c = request.contact as { name: string; phone: string; email?: string };
    const lines = request.items as { quantity: number }[];
    context.customer = {
      ...party(c, c.phone, countryCode),
      address: addressText(request.address) ?? '',
      gstin: request.customer?.gstin ?? '',
    };
    context.request = {
      number: request.number,
      total: Number(request.total),
      designCount: lines.length,
      pieceCount: lines.reduce((s, l) => s + l.quantity, 0),
      note: request.note ?? '',
    };
  }
  if (p.payment) context.payment = { reference: '', ...p.payment };
  if (invoice)
    context.invoice = {
      number: invoice.number,
      title: invoice.title,
      date: invoice.invoiceDate.toISOString(),
      total: Number(invoice.total),
    };
  if (purchase) {
    const total = Number(purchase.total);
    const paid = Number(purchase.amountPaid);
    context.purchase = {
      number: purchase.number,
      date: purchase.purchaseDate.toISOString(),
      total,
      paid,
      due: round2(total - paid),
      itemCount: purchase._count.items,
    };
    context.supplier = party(
      { name: purchase.supplier?.name ?? '', email: purchase.supplier?.email },
      purchase.supplier?.phone,
      countryCode,
    );
  }

  let files: Record<string, unknown>[] = [];
  if (catalogue) {
    const stored = catalogue.files as unknown as CatalogueFile[];
    context.catalogue = {
      id: catalogue.id,
      title: catalogue.title,
      url: catalogueUrl(catalogue, storefront?.domains),
      message: p.message ?? catalogue.message ?? '',
      itemCount: catalogue.itemCount,
      fileCount: stored.length,
    };
    files = stored.map(({ path, bytes, ...f }) => ({ ...f, url: fileUrl({ path }), sizeMb: Math.round(bytes / 104857.6) / 10 }));
    context.file = files[0] ?? {};
  }

  return {
    context,
    summary: owing
      ? `Payment reminder to ${owing.name}`
      : catalogue
        ? `Catalogue ${catalogue.title}`
        : invoice
          ? `Invoice ${invoice.number}`
          : sale
            ? `Order ${sale.number}`
            : purchase
              ? `Purchase ${purchase.number}`
              : access
                ? `Access for ${access.customer.name}`
                : request
                  ? `Order request ${request.number}`
                  : '',
    refId: p.catalogueId ?? p.invoiceId ?? p.saleId ?? p.purchaseId ?? p.customerId ?? p.accessId ?? p.orderRequestId ?? null,
    storefrontId,
    source: sale?.source ?? null,
    status,
    files,
  };
}
