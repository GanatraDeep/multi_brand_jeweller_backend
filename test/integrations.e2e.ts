/** Catalogues and outbound integrations against a real database and a pretend WhatsApp provider. */
import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { CatalogueBuilder } from '../src/catalogues/catalogue-builder.service';
import { Dispatcher } from '../src/integrations/dispatcher.service';
import { MediaService } from '../src/media/media.service';
import { PrismaService } from '../src/prisma/prisma.service';

const dbUrl = process.env.TEST_DATABASE_URL;
const LINES = 2000;
const SECRET = 'very-secret-token';

interface Received {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

describe.skipIf(!dbUrl)('Catalogues and integrations', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let provider: Server;
  let base: string;
  let token: string;
  let staffToken: string;
  let companyId: string;
  let storefrontId: string;
  let bigSale: { id: string; number: string };
  const received: Received[] = [];
  /** What the pretend provider answers next; 200 when empty. */
  const answers: { status: number; headers?: Record<string, string>; body?: string }[] = [];
  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}`, 'X-Company-Id': companyId });

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    process.env.JWT_SECRET = 'test-secret';
    process.env.MAIL_TRANSPORT = 'memory';
    process.env.ALLOW_PRIVATE_INTEGRATION_URLS = 'true';
    process.env.UPLOAD_DIR = mkdtempSync(join(tmpdir(), 'uploads-'));
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    setupApp(app);
    prisma = app.get(PrismaService);
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(',')} CASCADE`);
    await app.init();

    provider = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url ?? '', headers: req.headers, body });
        const a = answers.shift() ?? { status: 200, body: '{"messages":[{"id":"wamid.1"}]}' };
        res.writeHead(a.status, a.headers);
        res.end(a.body);
      });
    });
    await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;

    const passwordHash = await bcrypt.hash('secret123', 4);
    await prisma.user.create({ data: { email: 'admin@test.local', name: 'Admin', isSuperAdmin: true, passwordHash } });
    const company = await prisma.company.create({ data: { name: 'Fezy Fashion', slug: 'fezy', phone: '9825000000' } });
    companyId = company.id;
    await prisma.user.create({
      data: {
        email: 'staff@test.local',
        name: 'Staff',
        passwordHash,
        memberships: { create: { companyId, permissions: ['sales.read', 'sales.write'] } },
      },
    });
    const login = async (email: string) =>
      (await http().post('/auth/login').send({ email, password: 'secret123' }).expect(200)).body.accessToken as string;
    token = await login('admin@test.local');
    staffToken = await login('staff@test.local');

    storefrontId = (
      await prisma.storefront.create({
        data: {
          companyId,
          name: 'Fezy Fashion',
          slug: 'fezy',
          businessModel: 'B2B_WHOLESALE',
          theme: { colors: { primary: '#7a1f3d' } },
          domains: { create: [{ hostname: 'fezy.example', isPrimary: true }] },
        },
      })
    ).id;
    // A few stored photos shared by 2,000 designs in two categories.
    const media = app.get(MediaService);
    const photos = await Promise.all(
      ['#c9a45f', '#7a1f3d', '#2f6b4f'].map(async (background) => {
        const png = await sharp({ create: { width: 900, height: 1200, channels: 3, background } })
          .png()
          .toBuffer();
        return (await media.store(png, 'http://localhost:3000')).url;
      }),
    );
    const cats = await Promise.all(
      [
        ['Rings', 'RG'],
        ['Earrings', 'ER'],
      ].map(([name, skuPrefix]) => prisma.category.create({ data: { name, slug: name.toLowerCase(), skuPrefix } })),
    );
    const products = Array.from({ length: LINES }, (_, i) => {
      const cat = cats[i % 2];
      return {
        id: crypto.randomUUID(),
        sku: `${cat.skuPrefix}${String(i + 1).padStart(4, '0')}`,
        name: `Design ${i + 1}`,
        categoryId: cat.id,
      };
    });
    await prisma.product.createMany({ data: products });
    await prisma.productVariant.createMany({ data: products.map((p) => ({ productId: p.id, sku: p.sku, stockQuantity: 100 })) });
    // The first design has no photo at all.
    await prisma.productImage.createMany({ data: products.slice(1).map((p, i) => ({ productId: p.id, url: photos[i % 3] })) });
    await prisma.storefrontProduct.createMany({
      data: products.map((p) => ({ productId: p.id, storefrontId, price: 120, discountPercent: 10 })),
    });
  }, 120_000);

  afterAll(async () => {
    await prisma?.integration.deleteMany();
    await app?.close();
    provider?.close();
  });

  const draft = (over: Record<string, unknown> = {}) => ({
    name: 'WhatsApp',
    isActive: true,
    events: ['catalogue.send'],
    method: 'POST',
    url: `${base}/{{vars.phone_id}}/messages`,
    auth: { type: 'BEARER', token: '{{vars.access_token}}' },
    variables: [
      { name: 'phone_id', value: '1055', secret: false },
      { name: 'access_token', value: SECRET, secret: true },
    ],
    headers: [{ name: 'X-Brand', value: '{{brand.name}}' }],
    bodyType: 'JSON',
    body: '{"to":"{{customer.phone}}","document":{"link":"{{file.url}}","filename":"{{file.name}}","caption":"{{catalogue.message}} {{catalogue.url}}"}}',
    ...over,
  });
  const waitReady = async (id: string) => {
    await app.get(CatalogueBuilder).tick();
    return (await http().get(`/admin/catalogues/${id}`).set(auth()).expect(200)).body;
  };

  it('saves an order of 2,000 designs', async () => {
    const skus = await prisma.productVariant.findMany({ select: { sku: true }, orderBy: { sku: 'asc' } });
    const res = await http()
      .post('/admin/sales')
      .set(auth())
      .send({
        storefrontId,
        customer: { name: 'Riya "Gold" Shah', phone: '98250 12345' },
        items: skus.map(({ sku }) => ({ sku, quantity: 2, note: 'x'.repeat(60) })),
      })
      .expect(201);
    expect(res.body.items).toHaveLength(LINES);
    bigSale = res.body;
  }, 120_000);

  it('makes a catalogue of the whole order with a page for the customer', async () => {
    const made = await http().post('/admin/catalogues').set(auth()).send({ saleId: bigSale.id }).expect(201);
    expect(made.body).toMatchObject({ itemCount: LINES, customerPhone: '919825012345', url: null, whatsappLink: null });
    const c = await waitReady(made.body.id);
    expect(c).toMatchObject({ status: 'READY', progress: LINES, itemsWithoutPhoto: 1, title: `Order ${bigSale.number}` });
    expect(c.message).toBe('Hi Riya "Gold" Shah, here is your Fezy Fashion catalogue with 2000 designs.');
    expect(c.url).toMatch(/^https:\/\/fezy\.example\/catalogue\/[\w-]{24}$/);
    expect(decodeURIComponent(c.whatsappLink)).toContain(`https://wa.me/919825012345?text=Hi Riya "Gold" Shah`);
    // Cover plus two categories of 1,000 at 12 to a page.
    expect(c.files).toEqual([expect.objectContaining({ part: 1, parts: 1, items: LINES, pages: 1 + 2 * 84 })]);

    const pdf = await http().get(new URL(c.files[0].url).pathname).buffer(true).expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');

    const link = `/store/catalogues/${c.url.split('/').at(-1)}`;
    const page = await http().get(link).expect(200);
    expect(page.body).toMatchObject({ total: LINES, pieceCount: LINES * 2, amount: null });
    expect(page.body.categories).toEqual([
      { name: 'Earrings', count: 1000 },
      { name: 'Rings', count: 1000 },
    ]);
    expect(JSON.stringify(page.body)).not.toContain('9825012345');
    expect(page.body.items[0]).toMatchObject({ price: 108, quantity: 2 });
    await http().get(new URL(page.body.items[1].imageUrl).pathname).expect(200).expect('content-type', 'image/jpeg');
    const found = await http().get(link).query({ search: 'rg0003' }).expect(200);
    expect(found.body.items.map((i: { sku: string }) => i.sku)).toEqual(['RG0003']);
    await http().get('/store/catalogues/nope').expect(404);
  }, 120_000);

  it('makes a catalogue while the order is still being taken, hiding what was chosen to be hidden', async () => {
    const send = (items: unknown) =>
      http()
        .post('/admin/catalogues')
        .set(auth())
        .send({ items, storefrontId, customerName: 'Walk-in', options: { showPrices: false, perPage: 6 } });
    const missing = await send([{ sku: 'NOPE1' }]).expect(404);
    expect(missing.body.message).toBe('Unknown SKU: NOPE1');
    const made = await send([
      { sku: 'rg0001', quantity: 3 },
      { sku: 'RG0001', quantity: 2 },
      { sku: 'ER0002', price: 55 },
    ]).expect(201);
    expect(made.body.itemCount).toBe(2);
    const c = await waitReady(made.body.id);
    const page = await http()
      .get(`/store/catalogues/${c.url.split('/').at(-1)}`)
      .expect(200);
    expect(page.body.items).toMatchObject([
      { sku: 'ER0002', quantity: 1, price: null },
      { sku: 'RG0001', quantity: 5, price: null, imageUrl: null },
    ]);
    await http().delete(`/admin/catalogues/${c.id}`).set(auth()).expect(204);
    await http()
      .get(`/store/catalogues/${c.url.split('/').at(-1)}`)
      .expect(404);
    const pathname = decodeURIComponent(new URL(c.files[0].url).pathname.replace('/media/', ''));
    expect(existsSync(join(process.env.UPLOAD_DIR!, pathname))).toBe(false);
  });

  it('keeps integration setup to the owner and never returns secrets', async () => {
    const staff = { Authorization: `Bearer ${staffToken}`, 'X-Company-Id': companyId };
    await http().get('/admin/integrations').set(staff).expect(403);
    await http().post('/admin/integrations').set(staff).send(draft()).expect(403);
    const bad = await http()
      .post('/admin/integrations')
      .set(auth())
      .send(draft({ body: '{{#if a}}' }))
      .expect(400);
    expect(bad.body.message).toContain('Payload: {{#if}} is never closed');
    await http()
      .post('/admin/integrations')
      .set(auth())
      .send(draft({ headers: [{ name: 'Host', value: 'x' }] }))
      .expect(400);

    const made = await http().post('/admin/integrations').set(auth()).send(draft()).expect(201);
    expect(JSON.stringify(made.body)).not.toContain(SECRET);
    expect(made.body.variables[1]).toEqual({ name: 'access_token', secret: true, hasValue: true });
    // Saving the form again without retyping the secret keeps it.
    const { auth: _a, ...rest } = draft();
    await http()
      .put(`/admin/integrations/${made.body.id}`)
      .set(auth())
      .send({
        ...rest,
        auth: { type: 'BEARER' },
        variables: [
          { name: 'phone_id', value: '1055', secret: false },
          { name: 'access_token', secret: true },
        ],
      })
      .expect(200);
    const channels = await http().get('/admin/catalogues/channels').set(staff).expect(200);
    expect(channels.body).toEqual([{ id: made.body.id, name: 'WhatsApp', storefrontIds: [] }]);
    const meta = await http().get('/admin/integrations/meta').set(auth()).expect(200);
    for (const p of meta.body.presets)
      expect(p.config.events.every((e: string) => meta.body.events.some((x: { name: string }) => x.name === e))).toBe(true);
  });

  it('sends a catalogue to the customer and shows staff that it went', async () => {
    const [{ id: integrationId }] = (await http().get('/admin/catalogues/channels').set(auth())).body;
    const [c] = (await http().get('/admin/catalogues').query({ saleId: bigSale.id }).set(auth()).expect(200)).body;
    await http().post(`/admin/catalogues/${c.id}/send`).set(auth()).send({ integrationId, phone: '123' }).expect(400);
    received.length = 0;
    await http()
      .post(`/admin/catalogues/${c.id}/send`)
      .set({ Authorization: `Bearer ${staffToken}`, 'X-Company-Id': companyId })
      .send({ integrationId, phone: '9825099999', message: 'Line 1\n"quoted"' })
      .expect(200);
    await app.get(Dispatcher).drain();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      path: '/1055/messages',
      headers: { authorization: `Bearer ${SECRET}`, 'x-brand': 'Fezy Fashion' },
    });
    const body = JSON.parse(received[0].body);
    expect(body.to).toBe('919825099999');
    expect(body.document.filename).toBe(`Fezy-Fashion-Order-${bigSale.number}.pdf`);
    expect(body.document.caption).toMatch(/^Line 1\n"quoted" https:\/\/fezy\.example\/catalogue\//);

    const after = await http().get(`/admin/catalogues/${c.id}`).set(auth()).expect(200);
    expect(after.body.deliveries).toMatchObject([{ status: 'SENT', phone: '919825099999', integration: { name: 'WhatsApp' } }]);
    const log = await http().get('/admin/integrations/deliveries').set(auth()).expect(200);
    const detail = await http().get(`/admin/integrations/deliveries/${log.body.items[0].id}`).set(auth()).expect(200);
    expect(detail.body).toMatchObject({ responseStatus: 200, attempts: 1, request: { headers: { authorization: 'Bearer ••••••' } } });
    expect(JSON.stringify(detail.body)).not.toContain(SECRET);
    const sale = await http().get(`/admin/sales/${bigSale.id}`).set(auth()).expect(200);
    expect(sale.body.events.at(-1).note).toBe('Catalogue with 2000 designs sent to +919825099999 by WhatsApp');
  });

  it('sends one message per PDF when a catalogue is split', async () => {
    const [{ id: integrationId }] = (await http().get('/admin/catalogues/channels').set(auth())).body;
    const [c] = (await http().get('/admin/catalogues').query({ saleId: bigSale.id }).set(auth())).body;
    const { files } = await prisma.catalogue.findUniqueOrThrow({ where: { id: c.id } });
    const [f] = files as Record<string, unknown>[];
    await prisma.catalogue.update({
      where: { id: c.id },
      data: {
        files: [
          { ...f, name: 'a.pdf', part: 1, parts: 2 },
          { ...f, name: 'b.pdf', part: 2, parts: 2 },
        ] as never,
      },
    });
    received.length = 0;
    await http().post(`/admin/catalogues/${c.id}/send`).set(auth()).send({ integrationId, phone: '9825099999' }).expect(200);
    await app.get(Dispatcher).drain();
    expect(received.map((r) => JSON.parse(r.body).document.filename)).toEqual(['a.pdf', 'b.pdf']);
    await prisma.catalogue.update({ where: { id: c.id }, data: { files: files as never } });
  });

  it('retries what is safe to retry, reports refusals and lets the owner resend', async () => {
    const hook = await http()
      .post('/admin/integrations')
      .set(auth())
      .send(
        draft({
          name: 'CRM',
          events: ['order.created', 'order.status_changed', 'order.payment_received'],
          filters: { storefrontIds: [], sources: [], statuses: ['CREATED', 'PACKED'] },
          url: `${base}/hook`,
          signingSecret: 'signing-secret',
          body: '{"n":"{{order.number}}","from":"{{order.previousStatus}}","items":[{{#each order.items join=","}}"{{sku}}"{{/each}}]}',
        }),
      )
      .expect(201);
    received.length = 0;
    answers.push({ status: 503, headers: { 'retry-after': '1' } });
    const sale = await http()
      .post('/admin/sales')
      .set(auth())
      .send({
        storefrontId,
        items: [
          { sku: 'RG0001', quantity: 1 },
          { sku: 'ER0002', quantity: 1 },
        ],
      })
      .expect(201);
    await app.get(Dispatcher).drain();
    const last = async () =>
      (await http().get('/admin/integrations/deliveries').query({ integrationId: hook.body.id }).set(auth())).body.items[0];
    expect(await last()).toMatchObject({ status: 'RETRYING', attempts: 1, error: 'Answered 503' });
    await prisma.integrationDelivery.updateMany({ where: { status: 'RETRYING' }, data: { nextAttemptAt: new Date() } });
    await app.get(Dispatcher).drain();
    expect(await last()).toMatchObject({ status: 'SENT', attempts: 2, error: null });
    const hit = received.at(-1)!;
    expect(JSON.parse(hit.body)).toEqual({ n: sale.body.number, from: '', items: ['RG0001', 'ER0002'] });
    const expected = createHmac('sha256', 'signing-secret').update(`${hit.headers['x-ratnakosh-timestamp']}.${hit.body}`).digest('hex');
    expect(hit.headers['x-ratnakosh-signature']).toBe(`sha256=${expected}`);

    // Processing is filtered out; packed is refused by the API and not retried.
    const step = (status: string) => http().patch(`/admin/sales/${sale.body.id}/status`).set(auth()).send({ status }).expect(200);
    await step('PROCESSING');
    await app.get(Dispatcher).drain();
    received.length = 0;
    answers.push({ status: 400, body: `{"error":{"message":"Bad template for ${SECRET}"}}` });
    await step('PACKED');
    await app.get(Dispatcher).drain();
    expect(received).toHaveLength(1);
    const failed = await last();
    expect(failed).toMatchObject({ status: 'FAILED', attempts: 1, error: 'Answered 400: Bad template for ••••••' });
    await http().post(`/admin/integrations/deliveries/${failed.id}/resend`).set(auth()).expect(200);
    await app.get(Dispatcher).drain();
    expect(await last()).toMatchObject({ status: 'SENT' });

    // Off means off, also for what was waiting.
    await http().patch(`/admin/integrations/${hook.body.id}/active`).set(auth()).send({ isActive: false }).expect(200);
    received.length = 0;
    await step('SHIPPED');
    await app.get(Dispatcher).drain();
    expect(received).toHaveLength(0);
  });

  it('previews and tests a draft in the playground without touching customers', async () => {
    const real = await http().get('/admin/integrations/sample').query({ event: 'catalogue.send', real: 'true' }).set(auth()).expect(200);
    expect(real.body).toMatchObject({ real: true, context: { customer: { phone: '', email: '' } } });
    const [saved] = (await http().get('/admin/integrations').set(auth())).body.items;
    const body = {
      integration: {
        ...draft(),
        auth: { type: 'BEARER' },
        variables: [
          { name: 'phone_id', value: '7', secret: false },
          { name: 'access_token', secret: true },
        ],
      },
      integrationId: saved.id,
      event: 'catalogue.send',
      context: { ...real.body.context, customer: { phone: '910000000001' } },
    };
    received.length = 0;
    const preview = await http().post('/admin/integrations/preview').set(auth()).send(body).expect(200);
    expect(received).toHaveLength(0);
    expect(preview.body.request).toMatchObject({ url: `${base}/7/messages`, headers: { authorization: 'Bearer ••••••' } });
    expect(JSON.parse(preview.body.request.body).to).toBe('910000000001');

    const sent = await http().post('/admin/integrations/test').set(auth()).send(body).expect(200);
    expect(sent.body).toMatchObject({ ok: true, response: { status: 200 } });
    expect(received[0].headers.authorization).toBe(`Bearer ${SECRET}`);

    const broken = { ...body, integration: { ...body.integration, body: '{"a": {{customer.phone}} "b"}' } };
    const res = await http().post('/admin/integrations/preview').set(auth()).send(broken).expect(400);
    expect(res.body.message).toContain('not valid JSON');
    const form = {
      ...body,
      integration: {
        ...body.integration,
        bodyType: 'FORM',
        formFields: [{ name: 'message', value: '{"type":"text","to":"{{customer.phone}}"}' }],
      },
    };
    await http().post('/admin/integrations/test').set(auth()).send(form).expect(200);
    expect(JSON.parse(new URLSearchParams(received.at(-1)!.body).get('message')!)).toEqual({ type: 'text', to: '910000000001' });
  });

  it('refuses private addresses unless they are allowed', async () => {
    process.env.ALLOW_PRIVATE_INTEGRATION_URLS = '';
    try {
      for (const url of [
        'http://127.0.0.1/x',
        'http://[::ffff:127.0.0.1]/x',
        'http://169.254.169.254/latest',
        'http://localhost:3000/',
        'ftp://example.com',
      ]) {
        await http().post('/admin/integrations').set(auth()).send(draft({ url })).expect(400);
      }
      const hidden = await http()
        .post('/admin/integrations/preview')
        .set(auth())
        .send({
          integration: draft({ url: '{{vars.phone_id}}', variables: [{ name: 'phone_id', value: 'http://10.0.0.5/' }] }),
          event: 'order.created',
          context: {},
        })
        .expect(400);
      expect(hidden.body.message).toContain('private network');
    } finally {
      process.env.ALLOW_PRIVATE_INTEGRATION_URLS = 'true';
    }
  });

  it('makes and sends the catalogue by itself at the chosen step, once', async () => {
    const settings = (await http().get('/admin/catalogues/settings').set(auth()).expect(200)).body;
    await http()
      .put('/admin/catalogues/settings')
      .set({ Authorization: `Bearer ${staffToken}` })
      .send(settings)
      .expect(403);
    await http()
      .put('/admin/catalogues/settings')
      .set(auth())
      .send({ ...settings, autoSendAt: 'VERIFIED' })
      .expect(200);
    const sale = await http()
      .post('/admin/sales')
      .set(auth())
      .send({ storefrontId, customer: { name: 'Asha', phone: '9825011111' }, items: [{ sku: 'RG0003', quantity: 1 }] })
      .expect(201);
    received.length = 0;
    // Skips straight past "verified".
    for (const status of ['PACKED', 'SHIPPED']) {
      await http().patch(`/admin/sales/${sale.body.id}/status`).set(auth()).send({ status }).expect(200);
      await app.get(Dispatcher).drain();
      await app.get(CatalogueBuilder).tick();
      await app.get(Dispatcher).drain();
    }
    expect(received.map((r) => JSON.parse(r.body).to)).toEqual(['919825011111']);
  });
});
