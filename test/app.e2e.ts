/**
 * End-to-end tests against a real PostgreSQL database.
 * Requires TEST_DATABASE_URL (migrations are applied by CI before this runs); skipped when unset.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';

const dbUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!dbUrl)('MVP flow: product → purchase → sale → storefront', () => {
  let app: INestApplication;
  let token: string;
  let companyId: string;
  let storefrontId: string;
  let categoryId: string;
  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    process.env.JWT_SECRET = 'test-secret';
    process.env.UPLOAD_DIR = mkdtempSync(join(tmpdir(), 'uploads-'));
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();

    const prisma = app.get(PrismaService);
    await prisma.$executeRawUnsafe(`
      TRUNCATE "Payment","SaleItem","Sale","PurchaseItem","Purchase","StockMovement","StorefrontProduct",
      "ProductImage","ProductVariant","Product","CategoryAttribute","Category","Customer","Supplier",
      "Membership","StorefrontDomain","Storefront","Company","User","Counter","LabelTemplate" CASCADE`);
    await prisma.user.create({
      data: { email: 'admin@test.local', name: 'Admin', isSuperAdmin: true, passwordHash: await bcrypt.hash('secret123', 4) },
    });
    const company = await prisma.company.create({ data: { name: 'Fezy Fashion', slug: 'fezy' } });
    companyId = company.id;

    const login = await http().post('/auth/login').send({ email: 'admin@test.local', password: 'secret123' }).expect(200);
    token = login.body.accessToken;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('rejects requests without a token', async () => {
    await http().get('/admin/products').expect(401);
  });

  it('creates a storefront with a domain', async () => {
    const res = await http()
      .post('/admin/storefronts')
      .set(auth())
      .send({
        companyId,
        name: 'Fezy Fashion',
        slug: 'fezy',
        businessModel: 'B2B_WHOLESALE',
        defaultMoq: 10,
        domains: [{ hostname: 'fezy.test', isPrimary: true }],
      })
      .expect(201);
    storefrontId = res.body.id;
    await http().get('/store/domain-check').query({ domain: 'fezy.test' }).expect(200);
    await http().get('/store/domain-check').query({ domain: 'unknown.test' }).expect(404);
  });

  it('generates sequential SKUs per category', async () => {
    const cat = await http().post('/admin/categories').set(auth()).send({ name: 'Rings', slug: 'rings', skuPrefix: 'rg' }).expect(201);
    categoryId = cat.body.id;
    const product = (name: string) =>
      http()
        .post('/admin/products')
        .set(auth())
        .send({
          name,
          categoryId,
          costPrice: 50,
          images: [{ url: 'https://img.test/1.jpg' }, { url: 'https://img.test/2.jpg' }],
          listings: [{ storefrontId, price: 100, discountPercent: 10, imageUrls: ['https://img.test/2.jpg'] }],
        })
        .expect(201);
    expect((await product('Gold ring')).body.sku).toBe('RG001');
    expect((await product('Silver ring')).body.sku).toBe('RG002');
  });

  it('adds stock on purchase and removes it on sale', async () => {
    const company = { 'X-Company-Id': companyId };
    const purchase = await http()
      .post('/admin/purchases')
      .set(auth())
      .set(company)
      .send({ supplierName: 'Supplier A', items: [{ sku: 'RG001', quantity: 10, unitCost: 50 }], amountPaid: 500, paymentMethod: 'CASH' })
      .expect(201);
    expect(purchase.body).toMatchObject({ number: 'PUR-00001', paymentStatus: 'PAID' });

    const sale = await http()
      .post('/admin/sales')
      .set(auth())
      .set(company)
      .send({ storefrontId, customer: { name: 'Walk-in' }, items: [{ sku: 'RG001', quantity: 2 }] })
      .expect(201);
    // Price comes from the storefront listing: 100 less 10% = 90 each.
    expect(sale.body).toMatchObject({ number: 'SO-00001', total: '180', paymentStatus: 'PENDING' });

    const stock = await http().get('/admin/inventory/stock').set(auth()).query({ search: 'RG001' }).expect(200);
    expect(stock.body.items[0]).toMatchObject({ sku: 'RG001', quantity: 8, value: 400 });
  });

  it('refuses to sell more than is in stock', async () => {
    const res = await http()
      .post('/admin/sales')
      .set(auth())
      .set({ 'X-Company-Id': companyId })
      .send({ items: [{ sku: 'RG001', quantity: 9, unitPrice: 90 }] })
      .expect(409);
    expect(res.body.message).toContain('Not enough stock');
  });

  it('lists every company by default and needs a company to write', async () => {
    const all = await http().get('/admin/sales').set(auth()).expect(200);
    expect(all.body.total).toBe(1);
    expect(all.body.items[0].company.name).toBe('Fezy Fashion');
    await http()
      .post('/admin/sales')
      .set(auth())
      .send({ items: [{ sku: 'RG001', quantity: 1, unitPrice: 90 }] })
      .expect(400);
    // companyId in the body is accepted instead of the header
    await http()
      .post('/admin/sales')
      .set(auth())
      .send({ companyId, items: [{ sku: 'RG001', quantity: 1, unitPrice: 90 }], amountPaid: 90, paymentMethod: 'UPI' })
      .expect(201);
  });

  it('moves an order forward and records who did it', async () => {
    const list = await http().get('/admin/sales').set(auth()).query({ search: 'SO-00001' }).expect(200);
    const id = list.body.items[0].id;
    const res = await http().patch(`/admin/sales/${id}/status`).set(auth()).send({ companyId, status: 'PACKED' }).expect(200);
    expect(res.body.status).toBe('PACKED');
    expect(res.body.events.map((e: { status: string }) => e.status)).toEqual(['CREATED', 'PACKED']);
    expect(res.body.events[1].user.name).toBe('Admin');
    await http().patch(`/admin/sales/${id}/status`).set(auth()).send({ companyId, status: 'PROCESSING' }).expect(409);
  });

  it('summarises sales, stock and dues on the dashboard', async () => {
    const res = await http().get('/admin/dashboard').set(auth()).query({ days: 7 }).expect(200);
    expect(res.body.sales).toEqual({ total: 270, orders: 2, collected: 90 });
    expect(res.body.receivable).toBe(180);
    expect(res.body.salesByDay).toHaveLength(7);
    expect(res.body.salesByDay.at(-1).total).toBe(270);
    expect(res.body.stock).toMatchObject({ pieces: 7, value: 350 });
    expect(res.body.salesByStorefront.map((r: { name: string }) => r.name).sort()).toEqual(['Direct (ERP / phone)', 'Fezy Fashion']);
  });

  it('keeps one default label template and validates designs', async () => {
    const list = await http().get('/admin/label-templates').set(auth()).expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ isDefault: true });
    const config = { ...list.body[0].config, widthMm: 38, fields: [{ key: 'barcode', show: true, size: 8, bold: false }] };
    const created = await http().post('/admin/label-templates').set(auth()).send({ name: 'Small', config, isDefault: true }).expect(201);
    const after = await http().get('/admin/label-templates').set(auth()).expect(200);
    expect(after.body.map((t: { name: string; isDefault: boolean }) => [t.name, t.isDefault])).toEqual([
      ['Small', true],
      ['Standard 50 × 25 mm', false],
    ]);
    await http()
      .post('/admin/label-templates')
      .set(auth())
      .send({ name: 'Bad', config: { ...config, fields: [{ key: 'colour' }] } })
      .expect(400);
    await http().delete(`/admin/label-templates/${created.body.id}`).set(auth()).expect(200);
    const last = await http().get('/admin/label-templates').set(auth()).expect(200);
    expect(last.body).toEqual([expect.objectContaining({ name: 'Standard 50 × 25 mm', isDefault: true })]);
  });

  it('records payments against an order and refuses more than is due', async () => {
    const list = await http().get('/admin/sales').set(auth()).query({ search: 'SO-00001' }).expect(200);
    const sale = list.body.items[0];
    const due = Number(sale.total) - Number(sale.amountPaid);
    await http()
      .post(`/admin/sales/${sale.id}/payments`)
      .set(auth())
      .send({ companyId, amount: due + 1, method: 'UPI' })
      .expect(409);
    const res = await http()
      .post(`/admin/sales/${sale.id}/payments`)
      .set(auth())
      .send({ companyId, amount: due, method: 'UPI', reference: 'UTR123' })
      .expect(201);
    expect(res.body.paymentStatus).toBe('PAID');
    expect(res.body.payments.at(-1)).toMatchObject({ method: 'UPI', reference: 'UTR123' });
    const customers = await http().get('/admin/customers').set(auth()).expect(200);
    expect(customers.body.items[0]).toMatchObject({ name: 'Walk-in', orders: 1 });
  });

  it('stores uploads and imported links as compressed WebP', async () => {
    const png = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#c9a45f' } })
      .png()
      .toBuffer();
    const up = await http().post('/admin/media').set(auth()).attach('file', png, 'big.png').expect(201);
    expect(up.body).toMatchObject({ width: 2000, height: 1000 });
    expect(up.body.url).toMatch(/\/media\/\d{4}\/\d{2}\/[0-9a-f-]+\.webp$/);
    const path = new URL(up.body.url).pathname;
    const file = await http().get(path).expect(200);
    expect(file.headers['content-type']).toBe('image/webp');
    expect((await sharp(file.body).metadata()).format).toBe('webp');
    await http().post('/admin/media').set(auth()).attach('file', Buffer.from('not an image'), 'x.txt').expect(400);

    // A private address is refused unless explicitly allowed (local development).
    const server: Server = createServer((_req, res) => {
      res.setHeader('content-type', 'image/png');
      res.end(png);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    await http()
      .post('/admin/media/import')
      .set(auth())
      .send({ url: `http://127.0.0.1:${port}/a.png` })
      .expect(400);
    process.env.ALLOW_PRIVATE_MEDIA_URLS = 'true';
    const imported = await http()
      .post('/admin/media/import')
      .set(auth())
      .send({ url: `http://127.0.0.1:${port}/a.png` })
      .expect(201);
    delete process.env.ALLOW_PRIVATE_MEDIA_URLS;
    server.close();
    expect(imported.body.url).toMatch(/\.webp$/);
    expect(imported.body.bytes).toBeLessThan(imported.body.originalBytes);
  });

  it('serves the brand catalogue to the storefront', async () => {
    const res = await http().get('/store/products').set('X-Storefront-Host', 'fezy.test').expect(200);
    expect(res.body.total).toBe(2);
    const ring = res.body.items.find((p: { sku: string }) => p.sku === 'RG001');
    expect(ring).toMatchObject({ price: 90, compareAtPrice: 100, moq: 10, inStock: true });
    expect(ring.images).toEqual([{ url: 'https://img.test/2.jpg', alt: 'Gold ring' }]);
  });
});
