import type { Prisma } from '../generated/prisma/client';

/** Everything an integration can listen to. `about` lists the parts of the data each event fills in. */
export const EVENTS = {
  'catalogue.send': {
    label: 'Send a catalogue',
    description: 'Someone pressed “Send on WhatsApp” on a catalogue, or it was sent by itself for a new order.',
    about: ['catalogue', 'file', 'customer', 'order'],
  },
  'catalogue.ready': {
    label: 'Catalogue ready',
    description: 'A catalogue finished preparing, whether or not it is sent.',
    about: ['catalogue', 'file', 'customer', 'order'],
  },
  'order.created': { label: 'Order placed', description: 'From the ERP, phone or a website.', about: ['order', 'customer'] },
  'order.status_changed': {
    label: 'Order moved to a new step',
    description: 'Processing, verified, packed, shipped, delivered or completed.',
    about: ['order', 'customer'],
  },
  'order.cancelled': {
    label: 'Order cancelled',
    description: 'The order was cancelled and its stock returned.',
    about: ['order', 'customer'],
  },
  'order.payment_received': {
    label: 'Payment received',
    description: 'Money was recorded against an order, by staff or online.',
    about: ['payment', 'order', 'customer'],
  },
  'invoice.created': {
    label: 'Invoice raised',
    description: 'A tax invoice was made for an order.',
    about: ['invoice', 'order', 'customer'],
  },
  'purchase.created': { label: 'Purchase saved', description: 'Stock was bought from a supplier.', about: ['purchase', 'supplier'] },
  'purchase.payment_made': {
    label: 'Supplier paid',
    description: 'A payment was recorded against a purchase bill.',
    about: ['payment', 'purchase', 'supplier'],
  },
  'payment.reminder': {
    label: 'Payment reminder',
    description: 'Someone sent a payment reminder to a customer who owes money, or the reminder schedule did.',
    about: ['customer', 'reminder'],
  },
  'access.requested': {
    label: 'Private store: access asked for',
    description: 'A customer asked to see the products of a private brand. Send it to your own number.',
    about: ['access', 'customer'],
  },
  'access.approved': {
    label: 'Private store: access given',
    description: 'You approved a customer who asked to see the products.',
    about: ['access', 'customer'],
  },
  'order_request.created': {
    label: 'Private store: order request',
    description: 'A customer of a private brand sent their bag for approval. Send it to your own number.',
    about: ['request', 'customer'],
  },
} as const;

export type EventName = keyof typeof EVENTS;
export const EVENT_NAMES = Object.keys(EVENTS) as [EventName, ...EventName[]];

/** Ids of what an event is about, plus details that are gone by the time it is handled. */
export interface EventPayload {
  saleId?: string;
  purchaseId?: string;
  invoiceId?: string;
  catalogueId?: string;
  previousStatus?: string;
  status?: string;
  reason?: string;
  payment?: { amount: number; method: string; reference?: string };
  /** catalogue.send: which integration, to which number, with what words. */
  integrationId?: string;
  phone?: string;
  message?: string;
  /** payment.reminder: who owes, how much and for which bills. */
  customerId?: string;
  /** access.*: whose access it is about. */
  accessId?: string;
  orderRequestId?: string;
  reminder?: { due: number; oldestDays: number; bills: { number: string; date: string; days: number; due: number }[] };
}

/**
 * Notes that something happened, in the same transaction as the change, so an event is never lost and never
 * sent for a change that was rolled back. The dispatcher picks it up within seconds.
 */
export async function recordEvent(tx: Prisma.TransactionClient, type: EventName, payload: EventPayload) {
  await tx.integrationEvent.create({ data: { type, payload: payload as Prisma.InputJsonValue } });
}

const ITEMS = [
  { sku: 'RG001-01', name: 'Kundan bridal ring', variant: '7', category: 'Rings', quantity: 12, price: 120, discount: 0, total: 1440 },
  { sku: 'ER014', name: 'Pearl drop earrings', variant: '', category: 'Earrings', quantity: 6, price: 95, discount: 0, total: 570 },
];

/** Made-up data for the playground and the list of placeholders. The shape matches buildContext(). */
export function sampleContext(event: EventName) {
  const order = {
    id: '00000000-0000-4000-8000-000000000001',
    number: 'SO-00042',
    status: 'PACKED',
    statusLabel: 'Packed',
    previousStatus: 'VERIFIED',
    source: 'ERP',
    date: '2026-12-23T10:30:00.000Z',
    subtotal: 2010,
    discount: 0,
    shipping: 0,
    total: 2010,
    paid: 1000,
    due: 1010,
    paymentStatus: 'PARTIAL',
    notes: '',
    reason: '',
    itemCount: ITEMS.length,
    pieceCount: 18,
    items: ITEMS.map((i) => ({ ...i, imageUrl: 'https://example.com/media/sample.webp' })),
  };
  const all = {
    order,
    customer: {
      name: 'Riya Shah',
      phone: '',
      phoneLocal: '',
      countryCode: '91',
      email: 'riya@example.com',
      address: '12 Ring Road, Surat',
      gstin: '',
    },
    payment: { amount: 1000, method: 'UPI', reference: 'UPI-123456' },
    reminder: {
      due: 28500,
      billCount: 2,
      oldestDays: 45,
      message: 'Hi Riya Shah, ₹28,500 is due on 2 bills. Please pay at your earliest. Thank you!',
      billList: 'SO-00031 · ₹18,500 · 45 days\nSO-00042 · ₹10,000 · 12 days',
      bills: [
        { number: 'SO-00031', date: '2026-11-08', days: 45, due: 18500 },
        { number: 'SO-00042', date: '2026-12-11', days: 12, due: 10000 },
      ],
    },
    access: { businessName: 'Shah Jewellers', city: 'Surat', message: 'We run two shops in Surat.', until: '' },
    request: { number: 'REQ-00012', total: 28500, designCount: 14, pieceCount: 180, note: 'Need it before Sunday' },
    invoice: { number: 'INV/26-27/00042', title: 'Tax invoice', date: '2026-12-23T10:30:00.000Z', total: 2010 },
    purchase: { number: 'PUR-00007', date: '2026-12-23T10:30:00.000Z', total: 48000, paid: 20000, due: 28000, itemCount: 40 },
    supplier: { name: 'Rajkot Casting Works', phone: '', phoneLocal: '', countryCode: '91', email: '' },
    catalogue: {
      id: '00000000-0000-4000-8000-000000000002',
      title: 'Order SO-00042',
      url: 'https://shop.example.com/catalogue/sample',
      message: 'Hi Riya Shah, here is your Fezy Fashion catalogue with 850 designs.',
      itemCount: 850,
      fileCount: 1,
    },
    file: {
      url: 'https://api.example.com/media/catalogues/sample/Fezy-Fashion-SO-00042.pdf',
      name: 'Fezy-Fashion-SO-00042.pdf',
      part: 1,
      parts: 1,
      pages: 73,
      items: 850,
      sizeMb: 18.4,
    },
  };
  const about = EVENTS[event].about as readonly string[];
  return {
    event: { id: '00000000-0000-4000-8000-000000000000', name: event, label: EVENTS[event].label, time: '2026-12-23T10:30:00.000Z' },
    company: { name: 'Fezy Fashion', phone: '', email: '', gstin: '' },
    brand: { name: 'Fezy Fashion', slug: 'fezy-fashion', url: 'https://shop.example.com' },
    ...Object.fromEntries(Object.entries(all).filter(([k]) => about.includes(k))),
  } as Record<string, unknown>;
}
