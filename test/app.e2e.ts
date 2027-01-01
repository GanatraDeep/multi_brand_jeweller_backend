/**
 * End-to-end tests against a real PostgreSQL database.
 * Requires TEST_DATABASE_URL (migrations are applied by CI before this runs); skipped when unset.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSheet } from 'read-excel-file/node';
import sharp from 'sharp';
import writeXlsxFile from 'write-excel-file/node';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { MailService } from '../src/mail/mail.service';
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
    process.env.MAIL_TRANSPORT = 'memory';
    process.env.UPLOAD_DIR = mkdtempSync(join(tmpdir(), 'uploads-'));
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    setupApp(app);
    await app.init();

    const prisma = app.get(PrismaService);
    await prisma.$executeRawUnsafe(`
      TRUNCATE "Payment","SaleItem","Sale","PurchaseItem","Purchase","StockMovement","StorefrontProduct",
      "ProductImage","ProductVariant","Product","CategoryAttribute","Category","Customer","Supplier",
      "Membership","StorefrontDomain","Storefront","Company","User","Counter","LabelTemplate","Role","ApprovalRequest","ApprovalRule","Invoice","InvoiceTemplate","Attendance","AttendancePunch","SalaryAdvance","AdvanceRecovery","PayslipDraft","PayrollRun","Payslip","Employee","MailRoute","MailAccount","AppSetting","OneTimeCode","StorePage","BlogPost","Discount","DiscountRedemption","CustomerCode","ShippingTemplate" CASCADE`);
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
  it('records central purchases, listed with every brand but counted on the all-brands dashboard only', async () => {
    const res = await http()
      .post('/admin/purchases')
      .set(auth())
      .send({ supplierName: 'Central Karigar', items: [{ sku: 'RG002', quantity: 4, unitCost: 25 }] })
      .expect(201);
    expect(res.body).toMatchObject({ number: 'CPUR-00001', company: null, total: '100', paymentStatus: 'PENDING' });
    const all = await http().get('/admin/purchases').set(auth()).expect(200);
    expect(all.body.items.map((p: { number: string }) => p.number).sort()).toEqual(['CPUR-00001', 'PUR-00001']);
    const one = await http().get('/admin/purchases').set(auth()).set({ 'X-Company-Id': companyId }).expect(200);
    expect(one.body.items.map((p: { number: string }) => p.number).sort()).toEqual(['CPUR-00001', 'PUR-00001']);
    // A central bill takes no company when paying it.
    const paid = await http().post(`/admin/purchases/${res.body.id}/payments`).set(auth()).send({ amount: 40, method: 'UPI' }).expect(201);
    expect(paid.body).toMatchObject({ amountPaid: '40', paymentStatus: 'PARTIAL' });
    const dash = await http().get('/admin/dashboard').set(auth()).query({ days: 7 }).expect(200);
    expect(dash.body.payable).toBe(60);
    const brandDash = await http().get('/admin/dashboard').set(auth()).set({ 'X-Company-Id': companyId }).query({ days: 7 }).expect(200);
    expect(brandDash.body.payable).toBe(0);
  });

  it('grants permissions through roles assigned per brand', async () => {
    const roles = await http().get('/admin/roles').set(auth()).expect(200);
    expect(roles.body.map((r: { name: string }) => r.name)).toEqual(['Catalogue', 'Sales', 'Warehouse']);
    const role = await http()
      .post('/admin/roles')
      .set(auth())
      .send({ name: 'Viewer', permissions: ['products.read'] })
      .expect(201);
    await http().post('/admin/roles').set(auth()).send({ name: 'Viewer', permissions: [] }).expect(409);

    const user = await http()
      .post('/admin/users')
      .set(auth())
      .send({ email: 'staff@test.local', name: 'Staff', password: 'secret123' })
      .expect(201);
    const set = await http()
      .put(`/admin/users/${user.body.id}/memberships`)
      .set(auth())
      .send([{ companyId, roleId: role.body.id, permissions: [] }])
      .expect(200);
    expect(set.body.memberships[0].role.name).toBe('Viewer');

    const login = await http().post('/auth/login').send({ email: 'staff@test.local', password: 'secret123' }).expect(200);
    const staff = { Authorization: `Bearer ${login.body.accessToken}` };
    await http().get('/admin/products').set(staff).expect(200);
    await http().get('/admin/sales').set(staff).expect(403);
    // Editing the role updates everyone who has it.
    await http()
      .patch(`/admin/roles/${role.body.id}`)
      .set(auth())
      .send({ permissions: ['products.read', 'sales.read'] })
      .expect(200);
    await http().get('/admin/sales').set(staff).expect(200);
    await http().delete(`/admin/roles/${role.body.id}`).set(auth()).expect(204);
    await http().get('/admin/products').set(staff).expect(403);
  });
  it('builds an import template with a price column per storefront', async () => {
    const res = await http()
      .get('/admin/import/products/template')
      .set(auth())
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const rows = await readSheet(res.body as Buffer);
    expect(rows[0]).toEqual(expect.arrayContaining(['Name *', 'Category *', 'Fezy Fashion price', 'Fezy Fashion discount %']));
  });

  it('previews and imports products from Excel, skipping rows with errors', async () => {
    const file = await writeXlsxFile([
      [
        'Name *',
        'Category *',
        'Cost price',
        'Variant name',
        'Variant values',
        'Fezy Fashion price',
        'Fezy Fashion discount %',
        'Fezy Fashion MOQ',
      ],
      ['Ruby ring', 'Rings', 300, 'Size', '6, 7, 8', 900, 5, 12],
      [null, null, null, null, null, null, null, null],
      ['Pearl ring', 'RG', '₹ 1,250', null, null, null, null, null],
      ['Bad ring', 'Bangles', 'abc', null, null, 120, 150, null],
    ]).toBuffer();
    const preview = await http().post('/admin/import/products/preview').set(auth()).attach('file', file, 'products.xlsx').expect(201);
    expect(preview.body).toMatchObject({ total: 3, valid: 2, storefrontColumns: ['Fezy Fashion'], columnsMissing: [] });
    const bad = preview.body.rows.find((r: { row: number }) => r.row === 5);
    expect(bad.errors).toEqual([
      'No category called "Bangles"',
      'Cost price "abc" is not a number',
      'Fezy Fashion discount must be at most 100',
    ]);
    expect(preview.body.rows[1]).toMatchObject({
      row: 4,
      costPrice: 1250,
      warnings: ['No storefront price, so it will not show on any storefront'],
    });

    const started = await http()
      .post('/admin/import/products')
      .query({ downloadImages: 'false' })
      .set(auth())
      .attach('file', file, 'products.xlsx')
      .expect(201);
    expect(started.body).toMatchObject({ status: 'running', total: 3 });
    let job = started.body;
    for (let i = 0; i < 50 && job.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      job = (await http().get(`/admin/import/jobs/${started.body.id}`).set(auth()).expect(200)).body;
    }
    expect(job).toMatchObject({ status: 'done', processed: 3, createdCount: 2 });
    const done = { body: job.result };
    expect(done.body).toMatchObject({ skipped: 1, existing: 0, failed: [] });
    const recent = await http().get('/admin/import/jobs').set(auth()).expect(200);
    expect(recent.body[0]).toMatchObject({ id: started.body.id, status: 'done' });
    expect(recent.body[0].result).toBeUndefined();

    // Importing the same file again skips what already exists.
    const again = await http()
      .post('/admin/import/products')
      .query({ downloadImages: 'false' })
      .set(auth())
      .attach('file', file, 'products.xlsx')
      .expect(201);
    let job2 = again.body;
    for (let i = 0; i < 50 && job2.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      job2 = (await http().get(`/admin/import/jobs/${again.body.id}`).set(auth()).expect(200)).body;
    }
    expect(job2.result).toMatchObject({ created: [], skipped: 1, existing: 2 });
    expect(done.body.created.map((c: { sku: string }) => c.sku)).toEqual(['RG003', 'RG004']);
    const ruby = await http().get(`/admin/products/${done.body.created[0].id}`).set(auth()).expect(200);
    expect(ruby.body.variants.map((v: { sku: string }) => v.sku)).toEqual(['RG003-01', 'RG003-02', 'RG003-03']);
    expect(ruby.body.storefronts[0]).toMatchObject({ price: '900', discountPercent: '5', moq: 12 });
  });

  it('reads purchase lines from a CSV and checks each SKU', async () => {
    const csv = 'SKU,Quantity,Unit cost\nrg001,5,48\nRG002,2.5,\nZZ999,1,10\nRG003-02,3,\nRG003,1,1\n';
    const res = await http()
      .post('/admin/import/purchase-lines/preview')
      .set(auth())
      .attach('file', Buffer.from(csv), 'lines.csv')
      .expect(201);
    expect(res.body).toMatchObject({ total: 5, valid: 2, columnsMissing: [] });
    expect(res.body.lines[4].errors).toEqual(['RG003 has variants: use a variant SKU such as RG003-01, RG003-02, RG003-03']);
    expect(res.body.lines[0]).toMatchObject({ sku: 'RG001', name: 'Gold ring', quantity: 5, unitCost: 48, errors: [] });
    expect(res.body.lines[1].errors).toEqual(['Quantity must be a whole number']);
    expect(res.body.lines[2].errors).toEqual(['No product with SKU ZZ999']);
    expect(res.body.lines[3]).toMatchObject({
      sku: 'RG003-02',
      name: 'Ruby ring (7)',
      unitCost: 300,
      warnings: ['Unit cost taken from the product: ₹300'],
    });
  });
  it('saves a personal sidebar layout', async () => {
    const sidebar = {
      rows: [
        { t: 'h', id: 'h1', title: 'Selling' },
        { t: 'l', key: 'orders' },
        { t: 's', id: 's1', title: 'Stock' },
        { t: 'l', key: 'inventory', sub: true, label: 'Stock' },
      ],
      hidden: ['labels'],
    };
    await http().put('/auth/me/preferences').set(auth()).send({ sidebar }).expect(200);
    const me = await http().get('/auth/me').set(auth()).expect(200);
    expect(me.body.preferences.sidebar).toEqual(sidebar);
    await http()
      .put('/auth/me/preferences')
      .set(auth())
      .send({ sidebar: { rows: [{ t: 'x' }] } })
      .expect(400);
    await http().put('/auth/me/preferences').set(auth()).send({ sidebar: null }).expect(200);
    expect((await http().get('/auth/me').set(auth())).body.preferences).toEqual({});
  });

  it('builds the daily closing, stock, non-moving, category, SKU and team reports', async () => {
    const daily = await http().get('/admin/reports/daily').set(auth()).expect(200);
    expect(daily.body.sales).toMatchObject({ total: 270, orders: 2 });
    // Both orders are fully paid by UPI by now (one at sale, one later).
    expect(daily.body.sales).toMatchObject({ credit: 0, receivedTotal: 270 });
    expect(daily.body.sales.received.UPI).toBe(270);
    expect(daily.body.purchases).toMatchObject({ total: 600, bills: 2 });
    expect(daily.body.purchases.paid).toMatchObject({ CASH: 500, UPI: 40 });
    expect(daily.body.cashBank).toMatchObject({ cashIn: 0, cashOut: 500, onlineIn: 270, onlineOut: 40 });
    expect(daily.body.outstanding).toMatchObject({ receivableTillDate: 0, payableTillDate: 60, payableThisYear: 60 });
    expect(daily.body.companies).toEqual([expect.objectContaining({ name: 'Fezy Fashion', sales: 270, orders: 2 })]);

    const stock = await http().get('/admin/reports/stock').set(auth()).query({ search: 'RG001' }).expect(200);
    expect(stock.body.items[0]).toMatchObject({ sku: 'RG001', opening: 0, inward: 10, outward: 3, closing: 7, closingValue: 350 });

    const nonMoving = await http().get('/admin/reports/non-moving').set(auth()).expect(200);
    expect(nonMoving.body.items.map((i: { sku: string }) => i.sku)).toContain('RG002');
    expect(nonMoving.body.items.map((i: { sku: string }) => i.sku)).not.toContain('RG001');

    const cats = await http().get('/admin/reports/categories').set(auth()).expect(200);
    expect(cats.body.items[0]).toMatchObject({ name: 'Rings', salesQty: 3, salesValue: 270, purchaseQty: 14, purchaseValue: 600 });
    expect(cats.body.items[0].topSkus[0]).toMatchObject({ sku: 'RG001', quantity: 3 });

    const sku = await http().get('/admin/reports/sku').set(auth()).query({ sku: 'rg001' }).expect(200);
    expect(sku.body).toMatchObject({ timesSold: 2, pieces: 3, revenue: 270, inStock: 7 });
    await http().get('/admin/reports/sku').set(auth()).query({ sku: 'NOPE' }).expect(404);

    const staff = await http().get('/admin/reports/staff').set(auth()).expect(200);
    expect(staff.body.items[0]).toMatchObject({ name: 'Admin', sold: 2, soldValue: 270, steps: { CREATED: 2, PACKED: 1 } });

    const xlsx = await http()
      .get('/admin/reports/daily')
      .query({ format: 'xlsx' })
      .set(auth())
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((await readSheet(xlsx.body as Buffer))[0][0]).toBe('Daily closing');
    await http().get('/admin/reports/stock').query({ from: '2026-02-01', to: '2026-01-01' }).set(auth()).expect(400);
  });
  it('keeps stock per product or not at all when asked', async () => {
    const cat = await http()
      .post('/admin/categories')
      .set(auth())
      .send({
        name: 'Necklace sets',
        slug: 'necklace-sets',
        skuPrefix: 'ns',
        stockByVariant: false,
        attributes: [{ name: 'Finish', values: ['Antique', 'Matte'] }],
      })
      .expect(201);
    const set = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'Bridal set', categoryId: cat.body.id, variants: [{ Finish: 'Antique' }, { Finish: 'Matte' }] })
      .expect(201);
    expect(set.body.variants.map((v: { sku: string }) => v.sku)).toEqual(['NS001']);
    expect(set.body.options).toEqual({ Finish: ['Antique', 'Matte'] });

    const custom = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'Custom name ring', categoryId, trackStock: false })
      .expect(201);
    const sale = await http()
      .post('/admin/sales')
      .set(auth())
      .send({ companyId, items: [{ sku: custom.body.sku, quantity: 3, unitPrice: 500 }] })
      .expect(201);
    expect(sale.body.total).toBe('1500');
    const after = await http().get(`/admin/products/${custom.body.id}`).set(auth()).expect(200);
    expect(after.body.stockQuantity).toBe(0);
    // Turning tracking on makes stock count again.
    await http().patch(`/admin/products/${custom.body.id}`).set(auth()).send({ trackStock: true }).expect(200);
    await http()
      .post('/admin/sales')
      .set(auth())
      .send({ companyId, items: [{ sku: custom.body.sku, quantity: 1, unitPrice: 500 }] })
      .expect(409);
  });

  it('bulk deletes products, archiving those with history', async () => {
    const fresh = await http().post('/admin/products').set(auth()).send({ name: 'Unused ring', categoryId }).expect(201);
    const sold = await http().get('/admin/products').set(auth()).query({ search: 'Gold ring' }).expect(200);
    const res = await http()
      .post('/admin/products/bulk')
      .set(auth())
      .send({ action: 'delete', ids: [fresh.body.id, sold.body.items[0].id] })
      .expect(201);
    expect(res.body).toMatchObject({ deleted: 1, archived: 1 });
    await http().get(`/admin/products/${fresh.body.id}`).set(auth()).expect(404);
    expect((await http().get(`/admin/products/${sold.body.items[0].id}`).set(auth())).body.status).toBe('ARCHIVED');
    await http()
      .post('/admin/products/bulk')
      .set(auth())
      .send({ action: 'activate', ids: [sold.body.items[0].id] })
      .expect(201);
  });

  it('deletes only empty categories', async () => {
    const empty = await http()
      .post('/admin/categories')
      .set(auth())
      .send({ name: 'Anklets', slug: 'anklets', skuPrefix: 'AK' })
      .expect(201);
    const res = await http()
      .post('/admin/categories/delete')
      .set(auth())
      .send({ ids: [categoryId] })
      .expect(409);
    expect(res.body.message).toContain('Rings');
    expect(
      (
        await http()
          .post('/admin/categories/delete')
          .set(auth())
          .send({ ids: [empty.body.id] })
          .expect(201)
      ).body,
    ).toEqual({ deleted: 1 });
  });

  it('holds changes for approval and applies them once approved', async () => {
    const user = await http()
      .post('/admin/users')
      .set(auth())
      .send({ email: 'clerk@test.local', name: 'Clerk', password: 'secret123' })
      .expect(201);
    await http()
      .put(`/admin/users/${user.body.id}/memberships`)
      .set(auth())
      .send([{ companyId, permissions: ['products.read', 'products.write', 'prices.write'] }])
      .expect(200);
    const login = await http().post('/auth/login').send({ email: 'clerk@test.local', password: 'secret123' }).expect(200);
    const clerk = { Authorization: `Bearer ${login.body.accessToken}` };

    await http()
      .put('/admin/approvals/rules')
      .set(auth())
      .send([{ action: 'category.update' }, { action: 'product.prices', appliesTo: 'USERS', userIds: [user.body.id] }])
      .expect(200);
    await http().put('/admin/approvals/rules').set(clerk).send([]).expect(403);

    const held = await http().patch(`/admin/categories/${categoryId}`).set(clerk).send({ name: 'Finger rings' }).expect(202);
    expect(held.body).toMatchObject({
      approvalRequired: true,
      request: { action: 'category.update', status: 'PENDING', summary: 'Edit category Rings: name → Finger rings' },
    });
    const cats = await http().get('/admin/categories').set(auth()).expect(200);
    expect(cats.body.find((c: { id: string }) => c.id === categoryId).name).toBe('Rings');
    // The owner is never held.
    await http().patch(`/admin/categories/${categoryId}`).set(auth()).send({ isActive: true }).expect(200);

    expect((await http().get('/admin/approvals/count').set(auth())).body).toEqual({ pending: 1 });
    await http().post(`/admin/approvals/${held.body.request.id}/approve`).set(clerk).send({}).expect(403);
    const ok = await http().post(`/admin/approvals/${held.body.request.id}/approve`).set(auth()).send({ note: 'fine' }).expect(201);
    expect(ok.body.status).toBe('APPROVED');
    const after = await http().get('/admin/categories').set(auth()).expect(200);
    expect(after.body.find((c: { id: string }) => c.id === categoryId).name).toBe('Finger rings');
    await http().post(`/admin/approvals/${held.body.request.id}/approve`).set(auth()).send({}).expect(409);

    const products = await http().get('/admin/products').set(auth()).query({ search: 'Silver ring' }).expect(200);
    const price = await http()
      .put(`/admin/products/${products.body.items[0].id}/listings`)
      .set(clerk)
      .send({ storefrontId, price: 150 })
      .expect(202);
    expect(price.body.request.summary).toBe('Price of Silver ring (RG002) on Fezy Fashion: ₹100 → ₹150');
    await http().post(`/admin/approvals/${price.body.request.id}/reject`).set(auth()).send({ note: 'Too high' }).expect(201);
    const mine = await http().get('/admin/approvals').set(clerk).expect(200);
    expect(mine.body.map((r: { status: string }) => r.status).sort()).toEqual(['APPROVED', 'REJECTED']);
    await http().put('/admin/approvals/rules').set(auth()).send([]).expect(200);
  });

  it('imports categories from a sheet, updating existing prefixes', async () => {
    const csv =
      'Name,SKU prefix,Stock by variation,Variations\nToe rings,TR,No,Size: Free | Finish: Oxidised\nFinger rings,rg,yes,"Size: 5, 6, 7"\nBad,R1,maybe,\n';
    const preview = await http()
      .post('/admin/import/categories/preview')
      .set(auth())
      .attach('file', Buffer.from(csv), 'cats.csv')
      .expect(201);
    expect(preview.body).toMatchObject({ total: 3, valid: 2 });
    expect(preview.body.rows[0]).toMatchObject({
      action: 'create',
      stockByVariant: false,
      attributes: [
        { name: 'Size', values: ['Free'] },
        { name: 'Finish', values: ['Oxidised'] },
      ],
    });
    expect(preview.body.rows[1]).toMatchObject({ action: 'update', warnings: ['Updates the existing Finger rings category'] });
    expect(preview.body.rows[2].errors).toEqual(['SKU prefix must be 1 to 6 letters', 'Stock by variation must be Yes or No']);
    const done = await http().post('/admin/import/categories').set(auth()).attach('file', Buffer.from(csv), 'cats.csv').expect(201);
    expect(done.body.saved.map((c: { name: string; created: boolean }) => [c.name, c.created])).toEqual([
      ['Toe rings', true],
      ['Finger rings', false],
    ]);
    const cats = await http().get('/admin/categories').set(auth()).expect(200);
    const rings = cats.body.find((c: { id: string }) => c.id === categoryId);
    expect(rings.attributes.map((a: { values: string[] }) => a.values)).toEqual([['5', '6', '7']]);
  });

  it('remembers list view settings per person', async () => {
    await http()
      .put('/auth/me/preferences')
      .set(auth())
      .send({ views: { products: { layout: 'list', imageSize: 'lg', columns: ['sku', 'stock'], pageSize: 25 } } })
      .expect(200);
    expect((await http().get('/auth/me').set(auth())).body.preferences.views.products.imageSize).toBe('lg');
    await http()
      .put('/auth/me/preferences')
      .set(auth())
      .send({ views: { products: { imageSize: 'huge' } } })
      .expect(400);
  });

  it('creates new designs from a purchase and takes opening stock on direct adds', async () => {
    const company = { 'X-Company-Id': companyId };
    const bill = await http()
      .post('/admin/purchases')
      .set(auth())
      .set(company)
      .send({
        supplierName: 'Supplier N',
        items: [
          { sku: 'RG001', quantity: 1, unitCost: 50 },
          {
            newProduct: { name: 'Lotus ring', categoryId, variants: [{ Size: '6' }, { Size: '7' }], stockByVariant: true },
            unitCost: 120,
            quantities: [3, 0],
          },
          {
            newProduct: { name: 'Leaf ring', categoryId, variants: [{ Size: '6' }, { Size: '7' }], stockByVariant: false },
            unitCost: 80,
            quantities: [2, 5],
          },
        ],
      })
      .expect(201);
    expect(bill.body.total).toBe('970');
    const lotus = (await http().get('/admin/products').set(auth()).query({ search: 'Lotus ring' })).body.items[0];
    expect(lotus).toMatchObject({ costPrice: '120', stockQuantity: 3 });
    expect(lotus.variants.map((v: { stockQuantity: number }) => v.stockQuantity)).toEqual([3, 0]);
    const leaf = (await http().get('/admin/products').set(auth()).query({ search: 'Leaf ring' })).body.items[0];
    expect(leaf).toMatchObject({ stockQuantity: 7, options: { Size: ['6', '7'] } });
    expect(leaf.variants).toHaveLength(1);

    await http()
      .post('/admin/purchases')
      .set(auth())
      .set(company)
      .send({ items: [{ newProduct: { name: 'Empty', categoryId }, unitCost: 1, quantities: [0] }] })
      .expect(400);

    // Someone who may buy but not add products can't create a design through a purchase.
    await http().post('/admin/users').set(auth()).send({ email: 'buyer@test.local', name: 'Buyer', password: 'secret123' }).expect(201);
    const buyerId = (await http().get('/admin/users').set(auth())).body.find((u: { email: string }) => u.email === 'buyer@test.local').id;
    await http()
      .put(`/admin/users/${buyerId}/memberships`)
      .set(auth())
      .send([{ companyId, permissions: ['purchases.read', 'purchases.write'] }])
      .expect(200);
    const login = await http().post('/auth/login').send({ email: 'buyer@test.local', password: 'secret123' }).expect(200);
    await http()
      .post('/admin/purchases')
      .set({ Authorization: `Bearer ${login.body.accessToken}` })
      .set(company)
      .send({ items: [{ newProduct: { name: 'Sneaky', categoryId }, unitCost: 1, quantities: [1] }] })
      .expect(403);

    const direct = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'Opening ring', categoryId, variants: [{ Size: '5' }, { Size: '6' }], stockByVariant: true, openingStock: [4, 1] })
      .expect(201);
    expect(direct.body.stockQuantity).toBe(5);
  });

  it('reads new-product rows from the purchase sheet', async () => {
    const csv = [
      'SKU,Quantity,Unit cost,New product name,Category,Variation',
      ',4,500,Moon ring,RG,Size: 6 | Color: Gold',
      ',2,500,Moon ring,rg,Size: 7',
      ',1,,Star ring,Nope,',
      ',1,10,,,',
    ].join('\n');
    const res = await http()
      .post('/admin/import/purchase-lines/preview')
      .set(auth())
      .attach('file', Buffer.from(csv), 'lines.csv')
      .expect(201);
    expect(res.body.columnsMissing).toEqual([]);
    expect(res.body.lines[0]).toMatchObject({
      name: 'Moon ring (6 / Gold)',
      quantity: 4,
      newProduct: { name: 'Moon ring', categoryId, attributes: { Size: '6', Color: 'Gold' } },
      errors: [],
    });
    expect(res.body.lines[2].errors).toEqual(['No category called Nope', 'Unit cost is missing for the new product']);
    expect(res.body.lines[3].errors).toEqual(['Give a SKU, or a new product name and category']);
  });

  it('raises one GST invoice per order, numbered per financial year', async () => {
    await http()
      .patch(`/admin/companies/${companyId}`)
      .set(auth())
      .send({ legalName: 'Fezy Fashion LLP', gstin: '24ABCDE1234F1Z5', state: 'Gujarat', gstRate: 3 })
      .expect(200);
    const sale = await http()
      .post('/admin/sales')
      .set(auth())
      .set({ 'X-Company-Id': companyId })
      .send({
        storefrontId,
        customer: { name: 'Asha Traders' },
        items: [{ sku: 'RG001', quantity: 1 }],
        amountPaid: 50,
        paymentMethod: 'UPI',
      })
      .expect(201);
    const total = Number(sale.body.total);

    const inv = await http().post('/admin/invoices').set(auth()).send({ companyId, saleId: sale.body.id }).expect(201);
    expect(inv.body.number).toMatch(/^INV\/\d{2}-\d{2}\/00001$/);
    expect(inv.body).toMatchObject({ interState: false, status: 'PARTIAL', billTo: { name: 'Asha Traders' } });
    const taxable = Math.round(((total * 100) / 103) * 100) / 100;
    expect(Number(inv.body.taxableValue)).toBeCloseTo(taxable, 2);
    expect(Number(inv.body.cgst) + Number(inv.body.sgst)).toBeCloseTo(total - taxable, 2);
    await http().post('/admin/invoices').set(auth()).send({ companyId, saleId: sale.body.id }).expect(409);

    const sale2 = await http()
      .post('/admin/sales')
      .set(auth())
      .set({ 'X-Company-Id': companyId })
      .send({ storefrontId, items: [{ sku: 'RG001', quantity: 1 }] })
      .expect(201);
    const inv2 = await http()
      .post('/admin/invoices')
      .set(auth())
      .send({ companyId, saleId: sale2.body.id, placeOfSupply: 'Maharashtra', billTo: { name: 'Mumbai Store', gstin: '27ABCDE1234F1Z5' } })
      .expect(201);
    expect(inv2.body.number).toMatch(/00002$/);
    expect(Number(inv2.body.igst)).toBeGreaterThan(0);
    expect(Number(inv2.body.cgst)).toBe(0);

    await http().patch(`/admin/invoices/${inv2.body.id}`).set(auth()).send({ companyId, onHold: true }).expect(200);
    const held = await http().get('/admin/invoices').set(auth()).query({ status: 'ON_HOLD' }).expect(200);
    expect(held.body.items.map((i: { id: string }) => i.id)).toEqual([inv2.body.id]);
    const file = await http().get(`/admin/invoices/${inv.body.id}/xlsx`).set(auth()).expect(200);
    expect(file.headers['content-type']).toContain('spreadsheetml');
  });

  it('keeps employees and a monthly attendance register with estimated pay', async () => {
    const emp = await http()
      .post('/admin/hr/employees')
      .set(auth())
      .send({ companyId, name: 'Rahul', department: 'Sales', monthlySalary: 31000, allowances: 1000, deductions: 500 })
      .expect(201);
    expect(emp.body.code).toBe('EMP001');
    await http().post('/admin/hr/employees').set(auth()).send({ companyId, name: 'Dup', code: 'emp001' }).expect(409);

    await http()
      .put('/admin/hr/attendance')
      .set(auth())
      .send({
        companyId,
        entries: [
          { employeeId: emp.body.id, date: '2026-12-01', status: 'PRESENT', inTime: '10:02', outTime: '19:15' },
          { employeeId: emp.body.id, date: '2026-12-02', status: 'HALF_DAY' },
          { employeeId: emp.body.id, date: '2026-12-03', status: 'ABSENT' },
          { employeeId: emp.body.id, date: '2026-12-04', status: 'PAID_LEAVE' },
        ],
      })
      .expect(200);
    await http()
      .put('/admin/hr/attendance')
      .set(auth())
      .send({ companyId, entries: [{ employeeId: emp.body.id, date: '2026-12-03', status: null }] })
      .expect(200);
    const reg = await http().get('/admin/hr/attendance').set(auth()).query({ month: '2026-12' }).expect(200);
    expect(reg.body.days).toHaveLength(31);
    const row = reg.body.employees[0];
    expect(row.records['2026-12-01']).toMatchObject({ status: 'PRESENT', inTime: '10:02' });
    expect(row.records['2026-12-03']).toBeUndefined();
    // 2.5 payable days of 31 at ₹31,000 = ₹2,500, + 1,000 allowances − 500 deductions.
    expect(row.summary).toMatchObject({ PRESENT: 1, HALF_DAY: 1, PAID_LEAVE: 1, payableDays: 2.5, earned: 2500, estimatedPay: 3000 });

    // Staff without hr.manage can't see the register; a linked login sees only their own month, without pay.
    await http().post('/admin/users').set(auth()).send({ email: 'rahul@test.local', name: 'Rahul', password: 'secret123' }).expect(201);
    const users = (await http().get('/admin/users').set(auth())).body as { id: string; email: string }[];
    const rahulUser = users.find((u) => u.email === 'rahul@test.local')!;
    await http()
      .put(`/admin/users/${rahulUser.id}/memberships`)
      .set(auth())
      .send([{ companyId, permissions: ['sales.read'] }])
      .expect(200);
    const login = await http().post('/auth/login').send({ email: 'rahul@test.local', password: 'secret123' }).expect(200);
    const rahul = { Authorization: `Bearer ${login.body.accessToken}` };
    await http().get('/admin/hr/me/attendance').set(rahul).expect(404);
    await http().patch(`/admin/hr/employees/${emp.body.id}`).set(auth()).send({ companyId, userId: rahulUser.id }).expect(200);
    await http().get('/admin/hr/attendance').set(rahul).expect(403);
    const mine = await http().get('/admin/hr/me/attendance').set(rahul).query({ month: '2026-12' }).expect(200);
    expect(mine.body.employees[0].summary).toMatchObject({ PRESENT: 1, payableDays: 2.5 });
    expect(mine.body.employees[0].summary.estimatedPay).toBeUndefined();
  });

  it('runs payroll: rules, advances, finalise, pay, reopen, slips and reports', async () => {
    const other = await app.get(PrismaService).company.create({ data: { name: 'Pay Co', slug: 'pay-co' } });
    const co = { 'X-Company-Id': other.id };
    const month = '2026-11';
    const post = (path: string, body: object) => http().post(`/admin/hr/${path}`).set(auth()).set(co).send(body);

    // Rules are the owner's to change; the defaults carry the current PF ceiling.
    const before = await http().get('/admin/hr/payroll/settings').set(auth()).set(co).expect(200);
    expect(before.body.companies[0]).toMatchObject({ configured: false, settings: { pf: { enabled: false, wageCeiling: 25000 } } });
    const settings = { ...before.body.companies[0].settings, pf: { ...before.body.companies[0].settings.pf, enabled: true } };
    await http()
      .put('/admin/hr/payroll/settings')
      .set(auth())
      .send({ companyIds: [other.id], settings: { ...settings, salarySplit: [{ name: 'Basic', percent: 60 }] } })
      .expect(400);
    await http()
      .put('/admin/hr/payroll/settings')
      .set(auth())
      .send({ companyIds: [other.id], settings })
      .expect(200);

    const meena = await post('employees', { companyId: other.id, name: 'Meena', monthlySalary: 30000 }).expect(201);
    const arun = await post('employees', {
      companyId: other.id,
      name: 'Arun',
      payProfile: { basis: 'HOURLY', hourlyRate: 100, pf: { enabled: false } },
    }).expect(201);
    // A company header cannot be used to write into another company.
    await post('employees', { companyId, name: 'Sneaky' }).expect(400);

    const dates = Array.from({ length: 30 }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
    const mark = (entries: object[]) => http().put('/admin/hr/attendance').set(auth()).set(co).send({ companyId: other.id, entries });
    await mark([
      ...dates.map((date) => ({ employeeId: meena.body.id, date, status: 'PRESENT', inTime: '10:00', outTime: '19:00' })),
      { employeeId: arun.body.id, date: dates[0], status: 'PRESENT', inTime: '10:00', outTime: '21:00' },
    ]).expect(200);

    const advance = await post('advances', {
      employeeId: meena.body.id,
      date: '2026-11-05',
      amount: 5000,
      instalment: 2000,
      startMonth: month,
    }).expect(201);
    await post(`advances/${advance.body.id}/repay`, { amount: 6000, date: '2026-11-06' }).expect(400);
    await post(`advances/${advance.body.id}/repay`, { amount: 500, date: '2026-11-06' }).expect(201);
    await http()
      .put('/admin/hr/payroll/draft')
      .set(auth())
      .set(co)
      .send({ employeeId: meena.body.id, month, data: { adjustments: [{ label: 'Diwali bonus', kind: 'EARNING', amount: 1000 }] } })
      .expect(200);

    const get = async () => (await http().get('/admin/hr/payroll').query({ month }).set(auth()).set(co).expect(200)).body.companies[0];
    const slipOf = (c: { slips: { employee: { name: string } }[] }, name: string) =>
      c.slips.find((s) => s.employee.name === name) as unknown as {
        id: string;
        number: string;
        paidOn: string | null;
        detail: Record<string, unknown>;
      };
    const draft = await get();
    expect(draft.finalizedAt).toBeNull();
    // 30,000 + 1,000 − PF 3,000 − instalment 2,000.
    expect(slipOf(draft, 'Meena').detail).toMatchObject({ gross: 31000, totalDeductions: 5000, net: 26000 });
    // 8 hours × 100, and 2 overtime hours × 200.
    expect(slipOf(draft, 'Arun').detail).toMatchObject({ gross: 1200, net: 1200 });

    // Two finalises at once make one payroll and recover the advance once.
    const both = await Promise.all([post('payroll/finalize', { month }), post('payroll/finalize', { month })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const final = await get();
    const slip = slipOf(final, 'Meena');
    expect(slip.number).toBe(`${meena.body.code}/2026-11`);
    const balance = async () => (await http().get('/admin/hr/advances').set(auth()).set(co).expect(200)).body[0].balance;
    expect(await balance()).toBe(2500);

    // A finalised month is locked and keeps its figures after a raise.
    await mark([{ employeeId: meena.body.id, date: dates[0], status: 'ABSENT' }]).expect(409);
    await http()
      .patch(`/admin/hr/employees/${meena.body.id}`)
      .set(auth())
      .set(co)
      .send({ companyId: other.id, monthlySalary: 60000 })
      .expect(200);
    expect(slipOf(await get(), 'Meena').detail).toMatchObject({ gross: 31000 });

    const report = await http()
      .get('/admin/hr/payroll/report')
      .query({ from: '2026-10-01', to: '2026-12-31', group: 'month' })
      .set(auth())
      .set(co)
      .expect(200);
    expect(report.body.totals.salary).toMatchObject({
      slips: 2,
      gross: 32200,
      pf: 3000,
      advance: 2000,
      net: 27200,
      paid: 0,
      employerPf: 3250,
    });
    expect(report.body.periods.map((p: { salary: { net: number } }) => p.salary.net)).toEqual([0, 27200, 0]);
    expect(report.body.employees.find((e: { name: string }) => e.name === 'Meena').attendance).toMatchObject({
      present: 30,
      earned: 30000,
    });
    const oneDay = await http().get('/admin/hr/payroll/report').query({ from: dates[0], to: dates[0] }).set(auth()).set(co).expect(200);
    expect(oneDay.body.log).toHaveLength(2);
    expect(oneDay.body.totals.attendance).toMatchObject({ present: 2, overtimeMinutes: 120, earned: 2200 });
    for (const path of [`payroll/report?from=2026-11-01&to=2026-11-30&group=week&format=xlsx`, `payroll?month=${month}&format=xlsx`]) {
      const file = await http().get(`/admin/hr/${path}`).set(auth()).set(co).expect(200);
      expect(file.headers['content-type']).toContain('spreadsheetml');
    }

    await post('payroll/pay', { slipIds: [slip.id], payment: { paidOn: '2026-12-01', method: 'BANK_TRANSFER', reference: 'UTR1' } }).expect(
      200,
    );
    await post('payroll/reopen', { month }).expect(409);
    await post('payroll/pay', { slipIds: [slip.id], payment: null }).expect(200);
    await post('payroll/reopen', { month }).expect(200);
    expect(await balance()).toBe(4500);
    await post('payroll/finalize', { month }).expect(201);
  });

  it('lets staff punch in and out and see only their own slips', async () => {
    const login = await http().post('/auth/login').send({ email: 'rahul@test.local', password: 'secret123' }).expect(200);
    const rahul = { Authorization: `Bearer ${login.body.accessToken}` };
    const prisma = app.get(PrismaService);
    const me = await prisma.employee.findFirstOrThrow({ where: { name: 'Rahul' } });
    const start = await http().get('/admin/hr/me/punch').set(rahul).expect(200);
    expect(start.body).toMatchObject({ linked: true, punchedIn: false });
    const taps = await Promise.all([http().post('/admin/hr/me/punch').set(rahul), http().post('/admin/hr/me/punch').set(rahul)]);
    expect(taps.map((r) => r.status).sort()).toEqual([200, 409]);

    // Pretend the punch in was five hours ago, on whichever day that was.
    const inAt = new Date(Date.now() - 5 * 3_600_000);
    const date = new Date(new Date(inAt.getTime() + 330 * 60_000).toISOString().slice(0, 10));
    const inTime = new Date(inAt.getTime() + 330 * 60_000).toISOString().slice(11, 16);
    await prisma.attendance.deleteMany({ where: { employeeId: me.id, date } });
    await prisma.attendancePunch.updateMany({ where: { employeeId: me.id }, data: { at: inAt, date } });
    await prisma.attendance.create({ data: { employeeId: me.id, date, status: 'PRESENT', inTime, source: 'punch' } });
    const out = await http().post('/admin/hr/me/punch').set(rahul).expect(200);
    expect(out.body).toMatchObject({ punchedIn: false, date: date.toISOString().slice(0, 10), inTime });
    expect(out.body.punches.map((p: { kind: string }) => p.kind)).toEqual(['IN', 'OUT']);
    expect(await prisma.attendance.findFirst({ where: { employeeId: me.id, date } })).toMatchObject({ status: 'PRESENT' });

    expect((await http().get('/admin/hr/me/payslips').set(rahul).expect(200)).body).toEqual([]);
    await http().get('/admin/hr/payroll').query({ month: '2026-11' }).set(rahul).expect(403);
    await http().get('/admin/hr/advances').set(rahul).expect(403);
    const anySlip = await prisma.payslip.findFirstOrThrow();
    await http().get(`/admin/hr/payroll/slips/${anySlip.id}`).set(rahul).expect(403);
  });

  it("uses other tax schemes and the brand's invoice template", async () => {
    const company = { 'X-Company-Id': companyId };
    await http()
      .patch(`/admin/companies/${companyId}`)
      .set(auth())
      .send({ gstin: 'VAT-778899', taxConfig: { scheme: 'GST' } })
      .expect(400);
    await http()
      .patch(`/admin/companies/${companyId}`)
      .set(auth())
      .send({
        gstin: 'VAT-778899',
        taxConfig: {
          scheme: 'CUSTOM',
          registrationLabel: 'VAT No',
          documentTitle: 'VAT invoice',
          components: [
            { name: 'VAT', rate: 5 },
            { name: 'Levy', rate: 1 },
          ],
        },
      })
      .expect(200);
    const sale = await http()
      .post('/admin/sales')
      .set(auth())
      .set(company)
      .send({ storefrontId, items: [{ sku: 'RG001', quantity: 1 }] })
      .expect(201);
    const inv = await http().post('/admin/invoices').set(auth()).send({ companyId, saleId: sale.body.id }).expect(201);
    const total = Number(sale.body.total);
    expect(inv.body).toMatchObject({ title: 'VAT invoice', taxRate: '6', seller: { registrationLabel: 'VAT No', gstin: 'VAT-778899' } });
    expect(inv.body.taxes.map((t: { name: string }) => t.name)).toEqual(['VAT', 'Levy']);
    const taxSum = inv.body.taxes.reduce((s: number, t: { amount: number }) => s + t.amount, 0);
    expect(Number(inv.body.taxableValue) + taxSum).toBeCloseTo(total, 2);
    expect(inv.body.template).toMatchObject({ name: 'Classic', layout: 'CLASSIC' });

    // Templates: built-ins exist, the owner can add one, customise it and give it to a brand.
    const list = await http().get('/admin/invoice-templates').set(auth()).expect(200);
    expect(list.body.map((t: { layout: string }) => t.layout)).toEqual(['CLASSIC', 'MODERN', 'MINIMAL', 'THERMAL']);
    const mine = await http()
      .post('/admin/invoice-templates')
      .set(auth())
      .send({ name: 'Fezy wholesale', layout: 'MODERN', settings: { accentColor: '#123456', showHsn: false, footerNote: 'No returns' } })
      .expect(201);
    expect(mine.body.settings).toMatchObject({ accentColor: '#123456', showHsn: false, showSku: true, paper: 'A4' });
    await http()
      .put('/admin/invoice-templates/assignments')
      .set(auth())
      .send({ assignments: [{ storefrontId, templateId: mine.body.id }] })
      .expect(200);
    const again = await http().get(`/admin/invoices/${inv.body.id}`).set(auth()).expect(200);
    expect(again.body.template).toMatchObject({ name: 'Fezy wholesale', settings: { footerNote: 'No returns' } });
    const classic = list.body[0];
    await http().delete(`/admin/invoice-templates/${classic.id}`).set(auth()).expect(400);
    await http().delete(`/admin/invoice-templates/${mine.body.id}`).set(auth()).expect(204);
    expect((await http().get(`/admin/invoices/${inv.body.id}`).set(auth())).body.template.name).toBe('Classic');

    await http()
      .patch(`/admin/companies/${companyId}`)
      .set(auth())
      .send({ taxConfig: { scheme: 'NONE' } })
      .expect(200);
    const sale2 = await http()
      .post('/admin/sales')
      .set(auth())
      .set(company)
      .send({ storefrontId, items: [{ sku: 'RG001', quantity: 1 }] })
      .expect(201);
    const plain = await http().post('/admin/invoices').set(auth()).send({ companyId, saleId: sale2.body.id }).expect(201);
    expect(plain.body).toMatchObject({ title: 'Bill of supply', taxes: [], taxRate: '0' });
  });
  it('sends email from the mailbox picked for each purpose', async () => {
    const outbox = MailService.outbox;
    const codeIn = (i: number) => /\b(\d{6})\b/.exec(outbox[i].text)![1];
    expect((await http().get('/auth/options').expect(200)).body).toEqual({ passwordReset: false, loginCode: false });
    await http().post('/auth/forgot-password').send({ email: 'admin@test.local' }).expect(503);

    const main = await http()
      .post('/admin/mail/accounts')
      .set(auth())
      .send({
        name: 'Support',
        provider: 'HOSTINGER',
        username: 'info@fezy.in',
        password: 'pw-1',
        fromName: 'Fezy',
        fromEmail: 'info@fezy.in',
      })
      .expect(201);
    expect(main.body).toMatchObject({ isDefault: true, host: 'smtp.hostinger.com', port: 465, hasPassword: true });
    expect(main.body.passwordEnc).toBeUndefined();
    const stored = await app.get(PrismaService).mailAccount.findUniqueOrThrow({ where: { id: main.body.id } });
    expect(stored.passwordEnc).not.toContain('pw-1');
    const otp = await http()
      .post('/admin/mail/accounts')
      .set(auth())
      .send({
        name: 'Security',
        provider: 'OTHER',
        host: 'smtp.zoho.in',
        port: 587,
        username: 'otp@fezy.in',
        password: 'pw-2',
        fromName: 'Fezy security',
        fromEmail: 'otp@fezy.in',
      })
      .expect(201);
    expect(otp.body).toMatchObject({ isDefault: false, secure: false });
    await http().delete(`/admin/mail/accounts/${main.body.id}`).set(auth()).expect(400);

    const routes = await http()
      .put('/admin/mail/routes')
      .set(auth())
      .send({ routes: [{ purpose: 'LOGIN_CODE', accountId: otp.body.id }], orderUpdates: { enabled: true, stages: ['PROCESSING'] } })
      .expect(200);
    expect(routes.body.routes).toContainEqual({ purpose: 'LOGIN_CODE', accountId: otp.body.id });
    expect(
      (await http().post(`/admin/mail/accounts/${otp.body.id}/test`).set(auth()).send({ to: 'me@test.local' }).expect(200)).body,
    ).toEqual({ ok: true });

    // Password reset goes out from the default mailbox; the code works once.
    await http().post('/auth/forgot-password').send({ email: 'nobody@test.local' }).expect(200);
    await http().post('/auth/forgot-password').send({ email: 'admin@test.local' }).expect(200);
    const reset = outbox.length - 1;
    expect(outbox[reset]).toMatchObject({ purpose: 'PASSWORD_RESET', from: 'info@fezy.in', to: 'admin@test.local' });
    await http().post('/auth/forgot-password').send({ email: 'admin@test.local' }).expect(429);
    await http().post('/auth/reset-password').send({ email: 'admin@test.local', code: '000000', password: 'brand-new-pass' }).expect(400);
    await http()
      .post('/auth/reset-password')
      .send({ email: 'admin@test.local', code: codeIn(reset), password: 'brand-new-pass' })
      .expect(200);
    await http()
      .post('/auth/reset-password')
      .send({ email: 'admin@test.local', code: codeIn(reset), password: 'again-new-pass' })
      .expect(400);
    // A new password signs out every device that was signed in with the old one.
    await http().get('/auth/me').set(auth()).expect(401);
    const back = await http().post('/auth/login').send({ email: 'admin@test.local', password: 'brand-new-pass' }).expect(200);
    token = back.body.accessToken;

    // Sign-in codes go out from the mailbox picked for them.
    await http().post('/auth/login-code').send({ email: 'admin@test.local' }).expect(200);
    const login = outbox.length - 1;
    expect(outbox[login]).toMatchObject({ purpose: 'LOGIN_CODE', from: 'otp@fezy.in' });
    const viaCode = await http()
      .post('/auth/login-code/verify')
      .send({ email: 'admin@test.local', code: codeIn(login) })
      .expect(200);
    expect(viaCode.body.accessToken).toBeTruthy();

    // Profile and password
    const me = await http()
      .patch('/auth/me')
      .set(auth())
      .send({ name: 'Deep', phone: '9825000000', avatarUrl: '/uploads/me.webp' })
      .expect(200);
    expect(me.body).toMatchObject({ name: 'Deep', avatarUrl: '/uploads/me.webp' });
    expect((await http().get('/auth/me').set(auth()).expect(200)).body).toMatchObject({ name: 'Deep', phone: '9825000000' });
    await http().patch('/auth/me').set(auth()).send({ email: 'deep@test.local' }).expect(400);
    await http().put('/auth/me/password').set(auth()).send({ currentPassword: 'wrong', newPassword: 'secret123' }).expect(400);
    const changed = await http()
      .put('/auth/me/password')
      .set(auth())
      .send({ currentPassword: 'brand-new-pass', newPassword: 'secret123' })
      .expect(200);
    await http().get('/auth/me').set(auth()).expect(401);
    token = changed.body.accessToken;

    // Signed in for 30 days from the last use: a token older than a day comes back renewed.
    const fresh = await http().get('/auth/me').set(auth()).expect(200);
    expect(fresh.body.accessToken).toBeUndefined();
    const sign = (o: { v?: number; expiresIn: number }) =>
      new JwtService({ secret: 'test-secret' }).sign({ sub: fresh.body.id, v: o.v }, { expiresIn: o.expiresIn });
    const DAY = 24 * 3600;
    const old = { Authorization: `Bearer ${sign({ v: 2, expiresIn: 20 * DAY })}` };
    const renewed = (await http().get('/auth/me').set(old).expect(200)).body.accessToken as string;
    const { exp } = JSON.parse(Buffer.from(renewed.split('.')[1], 'base64url').toString()) as { exp: number };
    expect(exp - Date.now() / 1000).toBeGreaterThan(29 * DAY);
    await http()
      .get('/auth/me')
      .set({ Authorization: `Bearer ${renewed}` })
      .expect(200);
    await http()
      .get('/auth/me')
      .set({ Authorization: `Bearer ${sign({ v: 2, expiresIn: -1 })}` })
      .expect(401);

    // Invoices and order updates
    const sale = await http()
      .post('/admin/sales')
      .set(auth())
      .set({ 'X-Company-Id': companyId })
      .send({ storefrontId, customer: { name: 'Mira', email: 'mira@test.local' }, items: [{ sku: 'RG001', quantity: 1 }] })
      .expect(201);
    await http()
      .patch(`/admin/sales/${sale.body.id}/status`)
      .set(auth())
      .set({ 'X-Company-Id': companyId })
      .send({ status: 'PROCESSING' })
      .expect(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(outbox.at(-1)).toMatchObject({ purpose: 'ORDER_UPDATES', to: 'mira@test.local', from: 'info@fezy.in' });
    const inv = await http().post('/admin/invoices').set(auth()).send({ companyId, saleId: sale.body.id }).expect(201);
    const sent = await http().post(`/admin/invoices/${inv.body.id}/email`).set(auth()).send({ companyId }).expect(200);
    expect(sent.body).toEqual({ sent: true, to: 'mira@test.local' });
    expect(outbox.at(-1)).toMatchObject({ purpose: 'INVOICES', to: 'mira@test.local' });
    expect(outbox.at(-1)!.attachments?.[0].filename).toMatch(/\.xlsx$/);
  });
  it('lets the owner design each storefront: theme, menus, pages and filters', async () => {
    const store = () => ({ 'X-Storefront-Host': 'fezy.test' });
    const design = await http().get(`/admin/storefronts/${storefrontId}/design`).set(auth()).expect(200);
    expect(design.body).toMatchObject({ fonts: { heading: 'Fraunces' }, filters: { pageSize: 24 } });
    // The studio starts from the menus the website shows.
    expect(design.body.header.menu[0]).toMatchObject({ label: 'Shop all', url: '/shop' });

    const config = await http().get('/store/config').set(store()).expect(200);
    expect(config.body.theme.header.menu[0]).toMatchObject({ label: 'Shop all', url: '/shop' });
    expect(config.body.theme.footer.columns).toHaveLength(3);

    const saved = await http()
      .put(`/admin/storefronts/${storefrontId}/design`)
      .set(auth())
      .send({
        ...design.body,
        colors: { ...design.body.colors, primary: '#9f1239' },
        announcement: { enabled: true, messages: ['Festive sale: 20% off'] },
        header: { ...design.body.header, menu: [{ label: 'Rings', url: '/shop/rings' }] },
        filters: { ...design.body.filters, attributes: ['Size'], pageSize: 12 },
      })
      .expect(200);
    expect(saved.body).toMatchObject({ colors: { primary: '#9f1239' }, filters: { attributes: ['Size'], pageSize: 12 } });
    await http()
      .put(`/admin/storefronts/${storefrontId}/design`)
      .set(auth())
      .send({ colors: { primary: 'red' } })
      .expect(400);
    expect((await http().get('/store/config').set(store()).expect(200)).body.theme.header.menu).toEqual([
      { label: 'Rings', url: '/shop/rings', newTab: false, children: [] },
    ]);

    // Starter pages appear on first read; the home page can't be removed.
    const pages = await http().get(`/admin/storefronts/${storefrontId}/pages`).set(auth()).expect(200);
    expect(pages.body.map((p: { slug: string }) => p.slug)).toEqual(
      expect.arrayContaining(['home', 'about', 'contact', 'shipping-policy', 'returns', 'privacy-policy', 'terms']),
    );
    const home = pages.body.find((p: { slug: string }) => p.slug === 'home');
    expect(home.sections.map((x: { type: string }) => x.type)).toEqual(['hero', 'features', 'categories', 'products']);
    await http().delete(`/admin/storefronts/${storefrontId}/pages/${home.id}`).set(auth()).expect(400);
    const hidden = { ...home.sections[1], enabled: false };
    await http()
      .patch(`/admin/storefronts/${storefrontId}/pages/${home.id}`)
      .set(auth())
      .send({ sections: [home.sections[0], hidden, { id: 'b1', type: 'banner', heading: 'Diwali edit', link: '/shop' }] })
      .expect(200);
    const publicHome = await http().get('/store/pages/home').set(store()).expect(200);
    expect(publicHome.body.sections.map((x: { type: string }) => x.type)).toEqual(['hero', 'banner']);

    const lookbook = await http()
      .post(`/admin/storefronts/${storefrontId}/pages`)
      .set(auth())
      .send({
        title: 'Lookbook',
        slug: 'lookbook',
        isPublished: false,
        sections: [{ id: 'g1', type: 'faq', items: [{ q: 'Is it gold?', a: 'Gold plated.' }] }],
      })
      .expect(201);
    await http().get('/store/pages/lookbook').set(store()).expect(404);
    await http().patch(`/admin/storefronts/${storefrontId}/pages/${lookbook.body.id}`).set(auth()).send({ isPublished: true }).expect(200);
    await http().get('/store/pages/lookbook').set(store()).expect(200);
    await http().post(`/admin/storefronts/${storefrontId}/pages`).set(auth()).send({ title: 'Again', slug: 'lookbook' }).expect(409);

    // Filters: attribute values, stock and hand-picked SKUs
    const bySku = await http().get('/store/products').query({ skus: 'RG001' }).set(store()).expect(200);
    expect(bySku.body.items.map((i: { sku: string }) => i.sku)).toEqual(['RG001']);
    const sized = await http().get('/store/products').query({ attrs: 'Size:7' }).set(store()).expect(200);
    const nowhere = await http().get('/store/products').query({ attrs: 'Size:99' }).set(store()).expect(200);
    expect(nowhere.body.total).toBe(0);
    expect(sized.body.total).toBeGreaterThanOrEqual(0);
    await http().get('/store/products').query({ sort: 'name_asc', inStock: 'true' }).set(store()).expect(200);
  });

  it('runs a blog per storefront with drafts, scheduled posts and tags', async () => {
    const store = () => ({ 'X-Storefront-Host': 'fezy.test' });
    const posts = `/admin/storefronts/${storefrontId}/posts`;
    const guide = await http()
      .post(posts)
      .set(auth())
      .send({ title: 'Diwali gift guide', slug: 'diwali-gift-guide', tags: ['Gifting', 'Festive'], body: '## Under 999\n\nJhumkas.' })
      .expect(201);
    expect(guide.body).toMatchObject({ isPublished: false, publishedAt: null });
    await http().get('/store/blog/diwali-gift-guide').set(store()).expect(404);

    const live = await http().patch(`${posts}/${guide.body.id}`).set(auth()).send({ isPublished: true }).expect(200);
    expect(live.body.publishedAt).toBeTruthy();
    await http()
      .post(posts)
      .set(auth())
      .send({ title: 'Care tips', slug: 'care-tips', tags: ['Care'], isPublished: true, productSkus: ['RG001'] })
      .expect(201);
    // Scheduled for next week: saved as published but not shown yet.
    await http()
      .post(posts)
      .set(auth())
      .send({
        title: 'Wedding season',
        slug: 'wedding-season',
        tags: ['Festive'],
        isPublished: true,
        publishedAt: new Date(Date.now() + 7 * 864e5),
      })
      .expect(201);
    await http().post(posts).set(auth()).send({ title: 'Again', slug: 'care-tips' }).expect(409);
    await http().post(posts).set(auth()).send({ title: 'Bad', slug: 'Not ok!' }).expect(400);

    const blog = await http().get('/store/blog').set(store()).expect(200);
    expect(blog.body.total).toBe(2);
    expect(blog.body.items[0]).not.toHaveProperty('body');
    expect(blog.body.tags).toEqual(
      expect.arrayContaining([
        { name: 'Festive', count: 1 },
        { name: 'Care', count: 1 },
      ]),
    );
    const festive = await http().get('/store/blog').query({ tag: 'Festive' }).set(store()).expect(200);
    expect(festive.body.items.map((p: { slug: string }) => p.slug)).toEqual(['diwali-gift-guide']);
    // Starter menus link the blog once it has posts (this brand has its own menu by now).
    expect((await http().get('/store/config').set(store()).expect(200)).body.theme.header.menu).toHaveLength(1);
    const post = await http().get('/store/blog/care-tips').set(store()).expect(200);
    expect(post.body).toMatchObject({ title: 'Care tips', productSkus: ['RG001'], related: [] });

    const admin = await http().get(posts).query({ status: 'published' }).set(auth()).expect(200);
    expect(admin.body.total).toBe(3);
    await http().delete(`${posts}/${guide.body.id}`).set(auth()).expect(204);
    await http().get('/store/blog/diwali-gift-guide').set(store()).expect(404);
  });
  it('runs coupons and automatic sales per storefront and prices the bag with them', async () => {
    const store = () => ({ 'X-Storefront-Host': 'fezy.test' });
    const url = `/admin/storefronts/${storefrontId}/discounts`;
    const sale = await http()
      .post(url)
      .set(auth())
      .send({ name: 'Ring week', kind: 'AUTOMATIC', type: 'PERCENT', value: 10, scope: 'CATEGORIES', categorySlugs: ['finger-rings'] })
      .expect(201);
    expect(sale.body).toMatchObject({ code: null, status: 'active', summary: '10% off on Finger rings' });
    const coupon = await http()
      .post(url)
      .set(auth())
      .send({ name: 'Shine 20', kind: 'COUPON', code: 'shine20', type: 'PERCENT', value: 20, minOrder: 400 })
      .expect(201);
    expect(coupon.body.code).toBe('SHINE20');
    await http().post(url).set(auth()).send({ name: 'Dup', kind: 'COUPON', code: 'SHINE20', type: 'FIXED', value: 50 }).expect(409);
    await http().post(url).set(auth()).send({ name: 'No code', kind: 'COUPON', type: 'FIXED', value: 50 }).expect(400);
    await http().post(url).set(auth()).send({ name: 'Too much', kind: 'AUTOMATIC', type: 'PERCENT', value: 150 }).expect(400);
    await http()
      .post(url)
      .set(auth())
      .send({ name: 'Hidden', kind: 'COUPON', code: 'STAFF', type: 'FIXED', value: 10, showOnSite: false })
      .expect(201);

    const offers = await http().get('/store/offers').set(store()).expect(200);
    expect(offers.body.map((o: { name: string }) => o.name).sort()).toEqual(['Ring week', 'Shine 20']);

    // RG001 sells at 90 (100 less 10%). Five rings: 450, ring week takes 45.
    const plain = await http()
      .post('/store/cart/quote')
      .set(store())
      .send({ items: [{ sku: 'RG001', quantity: 5 }] })
      .expect(200);
    expect(plain.body).toMatchObject({ subtotal: 450, discountTotal: 45, total: 405, coupon: null });
    expect(plain.body.lines[0]).toMatchObject({ productSku: 'RG001', unitPrice: 90, quantity: 5, discount: 45 });
    const withCode = await http()
      .post('/store/cart/quote')
      .set(store())
      .send({
        items: [
          { sku: 'RG001', quantity: 5 },
          { sku: 'NOPE', quantity: 1 },
        ],
        code: 'shine20',
      })
      .expect(200);
    expect(withCode.body).toMatchObject({ discountTotal: 90, total: 360, missing: ['NOPE'], coupon: { status: 'applied' } });
    const small = await http()
      .post('/store/cart/quote')
      .set(store())
      .send({ items: [{ sku: 'RG001', quantity: 1 }], code: 'SHINE20' })
      .expect(200);
    expect(small.body.coupon).toMatchObject({ status: 'not_eligible', message: 'Add ₹310 more to use this code' });

    // Pausing the sale and editing one field keeps the rest.
    const paused = await http().patch(`${url}/${sale.body.id}`).set(auth()).send({ isActive: false }).expect(200);
    expect(paused.body).toMatchObject({ status: 'paused', categorySlugs: ['finger-rings'], value: 10 });
    await http().patch(`${url}/${coupon.body.id}`).set(auth()).send({ value: 0 }).expect(400);
    const again = await http()
      .post('/store/cart/quote')
      .set(store())
      .send({ items: [{ sku: 'RG001', quantity: 5 }] })
      .expect(200);
    expect(again.body.discountTotal).toBe(0);
    await http().delete(`${url}/${coupon.body.id}`).set(auth()).expect(204);
    expect((await http().get(url).set(auth()).expect(200)).body).toHaveLength(2);
  });
  it('takes website orders: delivery, COD, coupons, Razorpay and customer sign-in', async () => {
    const store = () => ({ 'X-Storefront-Host': 'fezy.test' });
    const hoops = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'Checkout hoops', categoryId, costPrice: 100, trackStock: false, listings: [{ storefrontId, price: 500, moq: 1 }] })
      .expect(201);
    const sku = hoops.body.sku as string;

    const settingsUrl = `/admin/storefronts/${storefrontId}/checkout`;
    expect((await http().get(settingsUrl).set(auth()).expect(200)).body).toMatchObject({ cod: { enabled: false } });
    await http()
      .put(settingsUrl)
      .set(auth())
      .send({ razorpay: { enabled: true, keyId: 'rzp_test_1' } })
      .expect(400);
    const saved = await http()
      .put(settingsUrl)
      .set(auth())
      .send({
        shipping: { flatFee: 60, freeAbove: 1000, note: '3 to 6 days' },
        cod: { enabled: true, fee: 40 },
        upi: { enabled: true, vpa: 'fezy@okhdfc', payeeName: 'Fezy' },
        razorpay: { enabled: true, keyId: 'rzp_test_1', keySecret: 'rzp-secret', webhookSecret: 'wh-secret' },
      })
      .expect(200);
    expect(saved.body.razorpay).toEqual({ enabled: true, keyId: 'rzp_test_1', keySecretSet: true, webhookSecretSet: true });
    expect(JSON.stringify(saved.body)).not.toContain('rzp-secret');
    // Saving again without the secrets keeps them.
    await http()
      .put(settingsUrl)
      .set(auth())
      .send({ ...saved.body, razorpay: { enabled: true, keyId: 'rzp_test_1' } })
      .expect(200);
    const config = await http().get('/store/config').set(store()).expect(200);
    expect(config.body.checkout).toMatchObject({ enabled: true, methods: ['RAZORPAY', 'UPI', 'COD'], shipping: { flatFee: 60 } });

    const quote = await http()
      .post('/store/cart/quote')
      .set(store())
      .send({ items: [{ sku, quantity: 1 }] })
      .expect(200);
    expect(quote.body).toMatchObject({ subtotal: 500, shipping: 60, codFee: 0, total: 560 });
    const free = await http()
      .post('/store/cart/quote')
      .set(store())
      .send({ items: [{ sku, quantity: 2 }], paymentMethod: 'COD' })
      .expect(200);
    expect(free.body).toMatchObject({ shipping: 0, codFee: 40, total: 1040 });

    await http()
      .post(`/admin/storefronts/${storefrontId}/discounts`)
      .set(auth())
      .send({ name: 'First order', kind: 'COUPON', code: 'FIRST50', type: 'FIXED', value: 50, firstOrderOnly: true })
      .expect(201);
    const order = {
      items: [{ sku, quantity: 1 }],
      contact: { name: 'Riya Shah', email: 'Riya@example.com', phone: '9825012345' },
      address: { line1: '12 MG Road', city: 'Rajkot', state: 'Gujarat', pincode: '360001' },
    };
    await http()
      .post('/store/checkout')
      .set(store())
      .send({ ...order, paymentMethod: 'BANK' })
      .expect(400);
    await http()
      .post('/store/checkout')
      .set(store())
      .send({ ...order, paymentMethod: 'COD', address: { ...order.address, pincode: '12' } })
      .expect(400);
    const cod = await http()
      .post('/store/checkout')
      .set(store())
      .send({ ...order, paymentMethod: 'COD', code: 'first50' })
      .expect(201);
    expect(cod.body.razorpay).toBeNull();
    expect(cod.body.order).toMatchObject({
      status: 'CREATED',
      paymentStatus: 'PENDING',
      paymentMethod: 'COD',
      subtotal: 500,
      discountTotal: 50,
      shippingTotal: 100,
      total: 550,
      discountCodes: ['FIRST50'],
    });
    const view = await http().get(`/store/orders/${cod.body.order.token}`).set(store()).expect(200);
    expect(view.body.items[0]).toMatchObject({ name: 'Checkout hoops', quantity: 1, discount: 50 });
    await http().get('/store/orders/not-a-token').set(store()).expect(404);
    const known = await http()
      .post('/store/cart/quote')
      .set(store())
      .send({ items: [{ sku, quantity: 1 }], code: 'FIRST50', email: 'riya@example.com' })
      .expect(200);
    expect(known.body.coupon.status).toBe('not_eligible');
    const again = await http()
      .post('/store/checkout')
      .set(store())
      .send({ ...order, paymentMethod: 'COD', code: 'FIRST50' })
      .expect(400);
    expect(again.body.message).toBe('This code is for first orders only');

    const upi = await http()
      .post('/store/checkout')
      .set(store())
      .send({ ...order, paymentMethod: 'UPI' })
      .expect(201);
    expect(upi.body.order.pay.upi.link).toContain('pa=fezy%40okhdfc');
    expect(upi.body.order.pay.upi.link).toContain('am=560.00');

    // Razorpay: the order is created with Razorpay first, then confirmed by signature or webhook.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'order_rzp_1', amount: 56000, currency: 'INR' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'order_rzp_2', amount: 56000, currency: 'INR' }), { status: 200 }));
    const online = await http()
      .post('/store/checkout')
      .set(store())
      .send({ ...order, paymentMethod: 'RAZORPAY' })
      .expect(201);
    expect(online.body.razorpay).toMatchObject({ keyId: 'rzp_test_1', orderId: 'order_rzp_1', amount: 56000 });
    const token = online.body.order.token;
    const sign = (o: string, p: string) => createHmac('sha256', 'rzp-secret').update(`${o}|${p}`).digest('hex');
    await http()
      .post(`/store/orders/${token}/razorpay`)
      .set(store())
      .send({ orderId: 'order_rzp_1', paymentId: 'pay_1', signature: 'bad' })
      .expect(401);
    const paid = await http()
      .post(`/store/orders/${token}/razorpay`)
      .set(store())
      .send({ orderId: 'order_rzp_1', paymentId: 'pay_1', signature: sign('order_rzp_1', 'pay_1') })
      .expect(200);
    expect(paid.body).toMatchObject({ paymentStatus: 'PAID', amountPaid: 560, due: 0 });
    await http()
      .post(`/store/orders/${token}/razorpay`)
      .set(store())
      .send({ orderId: 'order_rzp_1', paymentId: 'pay_1', signature: sign('order_rzp_1', 'pay_1') })
      .expect(200);

    const second = await http()
      .post('/store/checkout')
      .set(store())
      .send({ ...order, paymentMethod: 'RAZORPAY' })
      .expect(201);
    fetchSpy.mockRestore();
    const event = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_2', order_id: 'order_rzp_2', status: 'captured' } } },
    });
    const hook = (sig: string) =>
      http().post('/store/razorpay/webhook/fezy').set('Content-Type', 'application/json').set('X-Razorpay-Signature', sig).send(event);
    await hook('bad').expect(401);
    await hook(createHmac('sha256', 'wh-secret').update(event).digest('hex')).expect(200);
    expect((await http().get(`/store/orders/${second.body.order.token}`).set(store()).expect(200)).body.paymentStatus).toBe('PAID');

    // Sign in with an emailed code and see past orders; the token never opens the admin.
    const outbox = MailService.outbox;
    await http().post('/store/account/code').set(store()).send({ email: 'riya@example.com' }).expect(200);
    await http().post('/store/account/code').set(store()).send({ email: 'riya@example.com' }).expect(429);
    const code = /\b(\d{6})\b/.exec(outbox[outbox.length - 1].text)![1];
    await http()
      .post('/store/account/verify')
      .set(store())
      .send({ email: 'riya@example.com', code: code === '000000' ? '111111' : '000000' })
      .expect(401);
    const signedIn = await http().post('/store/account/verify').set(store()).send({ email: 'riya@example.com', code }).expect(200);
    const bearer = { Authorization: `Bearer ${signedIn.body.token}` };
    const account = await http().get('/store/account').set(store()).set(bearer).expect(200);
    expect(account.body.customer).toMatchObject({ name: 'Riya Shah', phone: '9825012345' });
    expect(account.body.orders).toHaveLength(4);
    await http().get('/auth/me').set(bearer).expect(401);
    await http().get('/store/account').set(store()).expect(401);

    // The shop sees the order like any other, with no staff member behind it.
    const sales = await http().get('/admin/sales').set(auth()).query({ companyId, search: cod.body.order.number }).expect(200);
    expect(sales.body.items[0]).toMatchObject({ source: 'WEBSITE', createdById: null });
  });

  it('exports products to Excel and bulk-updates them from the edited sheet', async () => {
    const exported = await http()
      .get('/admin/import/products/export')
      .set(auth())
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const sheet = await readSheet(exported.body as Buffer);
    const head = sheet[0] as string[];
    expect(head).toEqual(expect.arrayContaining(['SKU *', 'Name', 'Fezy Fashion price', 'Fezy Fashion visible']));
    const col = (h: string) => head.indexOf(h);
    const rg3 = sheet.find((r) => r[0] === 'RG003')!;
    expect(rg3[col('Fezy Fashion price')]).toBe(900);

    // Re-uploading the export unchanged changes nothing.
    const same = await http()
      .post('/admin/import/products/update/preview')
      .set(auth())
      .attach('file', exported.body, 'export.xlsx')
      .expect(201);
    expect(same.body).toMatchObject({ changed: 0, invalid: 0, columnsMissing: [] });

    const csv = [
      'SKU,Name,Status,Fezy Fashion price,Fezy Fashion discount %,Fezy Fashion MOQ,Fezy Fashion visible',
      'rg003,Ruby ring classic,DRAFT,950,10,0,No',
      'RG004,,,800,,,',
      'RG003-01,,,,,,',
      'RG004,,,,5,,',
    ].join('\n');
    const preview = await http()
      .post('/admin/import/products/update/preview')
      .set(auth())
      .attach('file', Buffer.from(csv), 'u.csv')
      .expect(201);
    expect(preview.body).toMatchObject({ total: 4, changed: 2, invalid: 2 });
    expect(preview.body.rows[0].changes).toEqual([
      'Name → Ruby ring classic',
      'Status active → draft',
      'Fezy Fashion: price ₹900 → ₹950, discount 10%, MOQ cleared, hidden',
    ]);
    expect(preview.body.rows[1].changes).toEqual(['Fezy Fashion: listed at ₹800']);
    expect(preview.body.rows[2].errors[0]).toContain('use the product SKU');
    expect(preview.body.rows[3].errors[0]).toContain('more than once');

    const started = await http().post('/admin/import/products/update').set(auth()).attach('file', Buffer.from(csv), 'u.csv').expect(201);
    expect(started.body).toMatchObject({ kind: 'update', status: 'running' });
    let job = started.body;
    for (let i = 0; i < 50 && job.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      job = (await http().get(`/admin/import/jobs/${job.id}`).set(auth()).expect(200)).body;
    }
    expect(job.result).toMatchObject({ failed: [], skipped: 2 });
    expect(job.result.updated.map((u: { sku: string }) => u.sku)).toEqual(['RG003', 'RG004']);
    const ruby = await http().get(`/admin/products/${job.result.updated[0].id}`).set(auth()).expect(200);
    expect(ruby.body).toMatchObject({ name: 'Ruby ring classic', status: 'DRAFT' });
    expect(ruby.body.storefronts[0]).toMatchObject({ price: '950', discountPercent: '10', moq: null, isVisible: false });
    const pearl = await http().get(`/admin/products/${job.result.updated[1].id}`).set(auth()).expect(200);
    expect(pearl.body.storefronts[0]).toMatchObject({ price: '800', isVisible: true });
    const off = await http()
      .post('/admin/import/products/update/preview')
      .set(auth())
      .attach('file', Buffer.from('SKU,Fezy Fashion price\nRG004,off\n'), 'off.csv')
      .expect(201);
    expect(off.body.rows[0].changes).toEqual(['Off Fezy Fashion']);
  });

  it('finds label items by SKU codes and by filters', async () => {
    const byCode = await http().get('/admin/labels/items').query({ codes: 'rg003, RG004' }).set(auth()).expect(200);
    expect(byCode.body.items.map((i: { sku: string }) => i.sku)).toEqual(['RG003-01', 'RG003-02', 'RG003-03', 'RG004']);
    expect(byCode.body.items[0]).toMatchObject({ name: 'Ruby ring classic', variant: '6', category: 'Finger rings' });
    const range = await http().get('/admin/labels/items').query({ skuFrom: 'RG001', skuTo: 'RG003' }).set(auth()).expect(200);
    expect(range.body.items.every((i: { sku: string }) => i.sku >= 'RG001' && i.sku < 'RG004')).toBe(true);
    const counted = await http()
      .get('/admin/labels/items')
      .query({ skuFrom: 'RG001', skuTo: 'RG003', countOnly: 'true' })
      .set(auth())
      .expect(200);
    expect(counted.body).toMatchObject({ count: range.body.count, items: [] });
    const inStock = await http().get('/admin/labels/items').query({ inStock: 'true' }).set(auth()).expect(200);
    expect(inStock.body.items.every((i: { stock: number }) => i.stock > 0)).toBe(true);
  });

  describe('price rules, vendors and purchase-only products', () => {
    let secondId: string;
    const keep = { bands: [{ upTo: null, steps: [] as { op: string; value: number }[] }] };
    const rule = (op: string, value: number) => ({ bands: [{ upTo: null, steps: [{ op, value }] }] });
    const settings = (over: object = {}) => ({
      pricing: {
        baseStorefrontId: storefrontId,
        rules: { cost: rule('SUBTRACT', 20), brands: { [secondId]: rule('ADD', 80) } },
      },
      piecesPerLabel: { [storefrontId]: 12 },
      ...over,
    });
    const save = (body: object, status = 200) => http().put('/admin/catalogue-settings').set(auth()).send(body).expect(status);
    const productBySearch = async (search: string) =>
      (await http().get('/admin/products').set(auth()).query({ search }).expect(200)).body.items[0];
    const priceOn = (p: { storefronts: { storefrontId: string; price: string }[] }, id: string) =>
      p.storefronts.find((l) => l.storefrontId === id)?.price;
    const signIn = async (email: string, permissions: string[]) => {
      const user = await http().post('/admin/users').set(auth()).send({ email, name: email, password: 'secret123' }).expect(201);
      await http().put(`/admin/users/${user.body.id}/memberships`).set(auth()).send([{ companyId, permissions }]).expect(200);
      const login = await http().post('/auth/login').send({ email, password: 'secret123' }).expect(200);
      return { Authorization: `Bearer ${login.body.accessToken}` };
    };

    beforeAll(async () => {
      const res = await http()
        .post('/admin/storefronts')
        .set(auth())
        .send({ companyId, name: 'Second Brand', slug: 'second-brand', businessModel: 'D2C' })
        .expect(201);
      secondId = res.body.id;
    });

    it('keeps the owner-only settings and refuses rules that make no sense', async () => {
      const first = await http().get('/admin/catalogue-settings').set(auth()).expect(200);
      expect(first.body).toMatchObject({ directProductAdd: true, piecesPerLabel: {}, pricing: { baseStorefrontId: storefrontId } });
      const saved = await save(settings());
      expect(saved.body.piecesPerLabel).toEqual({ [storefrontId]: 12 });
      await save(settings({ piecesPerLabel: { [storefrontId]: 0 } }), 400);
      await save(settings({ pricing: { rules: { cost: rule('SUBTRACT_PERCENT', 120) } } }), 400);

      const buyer = await signIn('rules-buyer@test.local', ['purchases.read', 'purchases.write']);
      await http().get('/admin/catalogue-settings').set(buyer).expect(200);
      await http().put('/admin/catalogue-settings').set(buyer).send(settings()).expect(403);
      const hr = await signIn('rules-hr@test.local', ['hr.manage']);
      await http().get('/admin/catalogue-settings').set(hr).expect(403);
    });

    it('reads vendor, weight and sale price from the purchase sheet and fills the cost', async () => {
      const csv = [
        'SKU,Quantity,Sale price,Weight (g),New product name,Category,Second Brand price,Vendor firm name,GST no.,Mobile no.,Address',
        ',12,120,4.25,Pearl drop,RG,,Shree Works,24abcde1234f1z5,9876543210,Rajkot',
        ',6,120,,Coral drop,RG,199,,,,',
        'RG001,1,,,,,,Other Works,BAD,,',
      ].join('\n');
      const res = await http()
        .post('/admin/import/purchase-lines/preview')
        .set(auth())
        .attach('file', Buffer.from(csv), 'bill.csv')
        .expect(201);
      expect(res.body.vendors).toEqual([
        { name: 'Shree Works', gstin: '24ABCDE1234F1Z5', phone: '9876543210', address: 'Rajkot' },
        { name: 'Other Works', gstin: 'BAD' },
      ]);
      expect(res.body.lines[0]).toMatchObject({
        unitCost: 100,
        costCalculated: true,
        salePrice: 120,
        weightGrams: 4.25,
        vendor: 0,
        prices: [],
      });
      expect(res.body.lines[1]).toMatchObject({ vendor: 0, prices: [{ storefrontId: secondId, price: 199 }] });
      expect(res.body.lines[2]).toMatchObject({ vendor: 1, errors: ['GST no. "BAD" must have 15 characters, like 24ABCDE1234F1Z5'] });
    });

    it('fills missing prices on a product import, unless a brand is marked off', async () => {
      const csv = 'Name,Category,Fezy Fashion price,Second Brand price\nRuled ring,RG,120,\nOff ring,RG,120,off\n';
      const res = await http().post('/admin/import/products/preview').set(auth()).attach('file', Buffer.from(csv), 'p.csv').expect(201);
      expect(res.body.rows[0]).toMatchObject({ costPrice: 100 });
      expect(res.body.rows[0].prices.map((p: { price: number }) => p.price).sort()).toEqual([120, 200]);
      expect(res.body.rows[1].prices.map((p: { storefront: string }) => p.storefront)).toEqual(['Fezy Fashion']);
    });

    it('adds products only through purchases once direct adding is off', async () => {
      await save(settings({ directProductAdd: false }));
      await http().post('/admin/products').set(auth()).send({ name: 'Direct', categoryId }).expect(403);
      await http()
        .post('/admin/import/products')
        .set(auth())
        .attach('file', Buffer.from('Name,Category\nDirect,RG\n'), 'p.csv')
        .expect(403);

      const vendor = { name: 'Shree Works', gstin: '24abcde1234f1z5', phone: '9876543210', address: 'Rajkot' };
      const bill = await http()
        .post('/admin/purchases')
        .set(auth())
        .send({
          supplier: vendor,
          items: [
            {
              newProduct: {
                name: 'Bought ring',
                categoryId,
                weightGrams: 4.25,
                listings: [
                  { storefrontId, price: 120 },
                  { storefrontId: secondId, price: 200 },
                ],
              },
              unitCost: 100,
              salePrice: 120,
              quantities: [120],
            },
          ],
        })
        .expect(201);
      expect(bill.body.supplier).toMatchObject({ name: 'Shree Works', gstin: '24ABCDE1234F1Z5', phone: '9876543210', address: 'Rajkot' });
      expect(bill.body.items[0]).toMatchObject({ salePrice: '120', weightGrams: '4.25' });
      expect(await productBySearch('Bought ring')).toMatchObject({ weightGrams: '4.25', costPrice: '100', stockQuantity: 120 });
      await save(settings());
      await http().post('/admin/products').set(auth()).send({ name: 'Direct', categoryId }).expect(201);
    });

    it('reuses a vendor by GST no. or name and keeps details left empty', async () => {
      const buy = (supplier: object, status = 201) =>
        http()
          .post('/admin/purchases')
          .set(auth())
          .send({ supplier, items: [{ sku: 'RG001', quantity: 1, unitCost: 50 }] })
          .expect(status);
      const byName = await buy({ name: 'shree works', gstin: '', phone: '9000000000' });
      expect(byName.body.supplier).toMatchObject({ gstin: '24ABCDE1234F1Z5', phone: '9000000000', address: 'Rajkot' });
      const otherFirm = await buy({ name: 'Shree Works', gstin: '27ABCDE1234F1Z5' });
      expect(otherFirm.body.supplier.id).not.toBe(byName.body.supplier.id);
      await buy({ name: 'Shree Works', gstin: '123' }, 400);
      const vendors = await http().get('/admin/purchases/vendors').set(auth()).expect(200);
      expect(vendors.body.filter((v: { name: string }) => v.name.toLowerCase() === 'shree works')).toHaveLength(2);
    });

    it('updates prices of a product bought again, with permission and approval', async () => {
      const { sku } = (await productBySearch('Bought ring')).variants[0];
      const line = (price: number) => ({
        items: [{ sku, quantity: 1, unitCost: 110, salePrice: price, weightGrams: 9, prices: [{ storefrontId: secondId, price }] }],
      });
      await http().post('/admin/purchases').set(auth()).send(line(210)).expect(201);
      const after = await productBySearch('Bought ring');
      expect(priceOn(after, secondId)).toBe('210');
      expect(priceOn(after, storefrontId)).toBe('120');
      // A weight already on the product stays.
      expect(after.weightGrams).toBe('4.25');

      const clash = { items: [...line(210).items, ...line(220).items] };
      await http().post('/admin/purchases').set(auth()).send(clash).expect(409);

      const buyer = await signIn('price-buyer@test.local', ['purchases.read', 'purchases.write']);
      const company = { 'X-Company-Id': companyId };
      await http().post('/admin/purchases').set(buyer).set(company).send(line(230)).expect(403);
      // The price it already sells at is no change, so no permission is needed.
      await http().post('/admin/purchases').set(buyer).set(company).send(line(210)).expect(201);

      const pricer = await signIn('pricer@test.local', ['purchases.read', 'purchases.write', 'prices.write']);
      await http()
        .put('/admin/approvals/rules')
        .set(auth())
        .send([{ action: 'product.prices' }])
        .expect(200);
      const held = await http().post('/admin/purchases').set(pricer).set(company).send(line(240)).expect(201);
      expect(held.body.pricesSentForApproval).toBe(1);
      expect(priceOn(await productBySearch('Bought ring'), secondId)).toBe('210');
      const pending = await http().get('/admin/approvals').query({ status: 'PENDING' }).set(auth()).expect(200);
      const request = pending.body.find((r: { action: string }) => r.action === 'product.prices');
      await http().post(`/admin/approvals/${request.id}/approve`).set(auth()).send({}).expect(201);
      expect(priceOn(await productBySearch('Bought ring'), secondId)).toBe('240');
      await http().put('/admin/approvals/rules').set(auth()).send([]).expect(200);
    });

    it('keeps an empty rule as "same as the base price"', async () => {
      const saved = await save(settings({ pricing: { baseStorefrontId: storefrontId, rules: { brands: { [secondId]: keep } } } }));
      expect(saved.body.pricing.rules).toMatchObject({ cost: null, brands: { [secondId]: { round: { to: 0, mode: 'NEAREST' } } } });
    });
  });

  it('prices staff orders with line, coupon and order discounts, and collects the rest on delivery', async () => {
    const company = { 'X-Company-Id': companyId };
    const made = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'Order studs', categoryId, costPrice: 40, listings: [{ storefrontId, price: 200 }], openingStock: [50] })
      .expect(201);
    const sku = made.body.sku as string;
    await http()
      .post(`/admin/storefronts/${storefrontId}/discounts`)
      .set(auth())
      .send({ name: 'Trade', kind: 'COUPON', code: 'TRADE10', type: 'PERCENT', value: 10, usageLimit: 1 })
      .expect(201);
    const address = { name: 'Asha', phone: '9825011111', line1: '4 Ring Road', city: 'Surat', state: 'Gujarat', pincode: '395002' };
    const draft = {
      storefrontId,
      items: [
        { sku, quantity: 5, discountPercent: 10 },
        { sku, quantity: 1 },
      ],
      couponCode: 'trade10',
      orderDiscount: { type: 'FIXED', value: 90, reason: 'Regular buyer' },
      shippingCharge: 50,
    };

    // 1000 − 100 + 200 = 1100, less 10% = 990, less 90 = 900, plus 50 delivery.
    const quote = await http().post('/admin/sales/quote').set(auth()).set(company).send(draft).expect(200);
    expect(quote.body).toMatchObject({ subtotal: 1200, discountTotal: 300, orderDiscount: 90, shipping: 50, total: 950 });
    expect(quote.body.lines[0]).toMatchObject({ name: 'Order studs', stock: 50, listPrice: 200, issue: null });
    const bad = await http()
      .post('/admin/sales/quote')
      .set(auth())
      .set(company)
      .send({ items: [{ sku: 'NOPE', quantity: 1 }] })
      .expect(200);
    expect(bad.body.lines[0].issue).toContain('Unknown SKU');

    const order = {
      ...draft,
      source: 'VIDEO_CALL',
      customer: { name: 'Asha', phone: '9825011111' },
      shippingAddress: address,
      isCod: true,
      advanceAmount: 200,
      amountPaid: 200,
      paymentMethod: 'UPI',
    };
    await http()
      .post('/admin/sales')
      .set(auth())
      .set(company)
      .send({ ...order, amountPaid: 5000 })
      .expect(400);
    const sale = await http().post('/admin/sales').set(auth()).set(company).send(order).expect(201);
    expect(sale.body).toMatchObject({
      total: '950',
      discountTotal: '300',
      orderDiscountAmount: '90',
      orderDiscountReason: 'Regular buyer',
      discountCodes: ['TRADE10'],
      isCod: true,
      paymentStatus: 'PARTIAL',
      source: 'VIDEO_CALL',
    });
    const lines = sale.body.items.reduce((n: number, i: { lineTotal: string }) => n + Number(i.lineTotal), 0);
    expect(lines + 50).toBeCloseTo(950, 2);
    const used = await http().post('/admin/sales').set(auth()).set(company).send(order).expect(400);
    expect(used.body.message).toBe('This code has been fully used');

    await http()
      .patch(`/admin/sales/${sale.body.id}`)
      .set(auth())
      .set(company)
      .send({ courier: 'Delhivery', trackingNumber: 'DL123', packageCount: 2, packageWeight: 0.75 })
      .expect(200);

    const stickers = await http().get('/admin/shipping/stickers').set(auth()).query({ search: 'DL123' }).expect(200);
    expect(stickers.body.items).toHaveLength(1);
    expect(stickers.body.items[0]).toMatchObject({
      collect: 750,
      pieces: 6,
      packageWeight: 0.75,
      to: { city: 'Surat', pincode: '395002' },
    });
    await http()
      .post('/admin/shipping/stickers/printed')
      .set(auth())
      .send({ ids: [sale.body.id] })
      .expect(200);
    expect((await http().get('/admin/shipping/stickers').set(auth()).query({ search: 'DL123' })).body.total).toBe(0);

    const step = (status: string) => http().patch(`/admin/sales/${sale.body.id}/status`).set(auth()).set(company).send({ status });
    await step('SHIPPED').expect(200);
    await step('DELIVERED').expect(200);
    await step('SHIPPED').expect(409);
    await step('COMPLETED').expect(200);

    const list = (q: object) => http().get('/admin/sales').set(auth()).set(company).query(q).expect(200);
    expect((await list({ source: 'VIDEO_CALL' })).body.total).toBe(1);
    expect((await list({ source: 'OFFLINE' })).body.items.every((x: { source: string }) => x.source === 'ERP')).toBe(true);
    const summary = await http().get('/admin/sales/summary').set(auth()).set(company).expect(200);
    expect(summary.body.sources.find((x: { source: string }) => x.source === 'VIDEO_CALL')).toMatchObject({
      orders: 1,
      pieces: 6,
      total: 950,
    });
    expect(summary.body.brands[0].bySource.VIDEO_CALL.orders).toBe(1);
  });

  it('takes a wholesale order of 2,000 SKUs and returns its stock on cancel', async () => {
    const company = { 'X-Company-Id': companyId };
    const prisma = app.get(PrismaService);
    const skus = Array.from({ length: 2000 }, (_, i) => `BULK${String(i).padStart(4, '0')}`);
    await prisma.product.createMany({ data: skus.map((sku) => ({ sku, name: `Design ${sku}`, categoryId })) });
    const products = await prisma.product.findMany({ where: { sku: { startsWith: 'BULK' } }, select: { id: true, sku: true } });
    await prisma.productVariant.createMany({ data: products.map((p) => ({ productId: p.id, sku: p.sku, stockQuantity: 5 })) });
    const items = skus.map((sku) => ({ sku, quantity: 2, unitPrice: 10.5 }));
    const sale = await http()
      .post('/admin/sales')
      .set(auth())
      .set(company)
      .send({ items, orderDiscount: { type: 'PERCENT', value: 5 } })
      .expect(201);
    expect(sale.body.items).toHaveLength(2000);
    expect(sale.body.total).toBe('39900');
    const pieces = () => prisma.productVariant.aggregate({ where: { sku: { startsWith: 'BULK' } }, _sum: { stockQuantity: true } });
    expect((await pieces())._sum.stockQuantity).toBe(6000);
    const short = await http()
      .post('/admin/sales')
      .set(auth())
      .set(company)
      .send({ items: items.map((i) => ({ ...i, quantity: 4 })) })
      .expect(409);
    expect(short.body.message).toContain('and 1995 more');
    await http().post(`/admin/sales/${sale.body.id}/cancel`).set(auth()).set(company).send({}).expect(200);
    expect((await pieces())._sum.stockQuantity).toBe(10000);
  }, 60_000);

  it('takes an advance online on website COD orders', async () => {
    const store = { 'X-Storefront-Host': 'fezy.test' };
    const made = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'COD hoops', categoryId, trackStock: false, listings: [{ storefrontId, price: 1000, moq: 1 }] })
      .expect(201);
    const items = [{ sku: made.body.sku, quantity: 1 }];
    const url = `/admin/storefronts/${storefrontId}/checkout`;
    const current = (await http().get(url).set(auth()).expect(200)).body;
    const cod = { enabled: true, fee: 0, maxOrder: null, advanceType: 'PERCENT', advanceValue: 20 };
    const body = {
      ...current,
      shipping: { flatFee: 0, freeAbove: null, note: '' },
      razorpay: { enabled: true, keyId: 'rzp_test_1' },
      cod,
    };
    await http()
      .put(url)
      .set(auth())
      .send({ ...body, cod: { ...cod, advanceValue: 0 } })
      .expect(400);
    await http().put(url).set(auth()).send(body).expect(200);
    const config = await http().get('/store/config').set(store).expect(200);
    expect(config.body.checkout.cod).toMatchObject({ advanceType: 'PERCENT', advanceMethods: ['RAZORPAY', 'UPI'] });
    const quote = await http().post('/store/cart/quote').set(store).send({ items, paymentMethod: 'COD' }).expect(200);
    expect(quote.body).toMatchObject({ total: 1000, advance: 200, codBalance: 800 });

    const order = {
      items,
      paymentMethod: 'COD',
      contact: { name: 'Mira Rao', email: 'mira@example.com', phone: '9825099999' },
      address: { line1: '9 Lake View', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
    };
    const upi = await http()
      .post('/store/checkout')
      .set(store)
      .send({ ...order, advanceMethod: 'UPI' })
      .expect(201);
    expect(upi.body.order).toMatchObject({ paymentMethod: 'COD', payNow: 200, advance: 200, due: 1000 });
    expect(upi.body.order.pay.upi.link).toContain('am=200.00');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'order_adv', amount: 20000, currency: 'INR' }), { status: 200 }));
    const online = await http()
      .post('/store/checkout')
      .set(store)
      .send({ ...order, advanceMethod: 'RAZORPAY' })
      .expect(201);
    expect(JSON.parse(String(fetchSpy.mock.calls[0]![1]!.body)).amount).toBe(20000);
    fetchSpy.mockRestore();
    const signature = createHmac('sha256', 'rzp-secret').update('order_adv|pay_adv').digest('hex');
    const paid = await http()
      .post(`/store/orders/${online.body.order.token}/razorpay`)
      .set(store)
      .send({ orderId: 'order_adv', paymentId: 'pay_adv', signature })
      .expect(200);
    expect(paid.body).toMatchObject({ paymentStatus: 'PARTIAL', amountPaid: 200, due: 800, payNow: 0, pay: { razorpay: null } });
  });

  it('saves website carts and shows active, abandoned and ordered carts to the admin', async () => {
    const store = () => ({ 'X-Storefront-Host': 'fezy.test' });
    const bangle = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'Cart bangle', categoryId, costPrice: 100, trackStock: false, listings: [{ storefrontId, price: 300, moq: 1 }] })
      .expect(201);
    const sku = bangle.body.sku as string;

    expect((await http().post('/store/cart').set(store()).send({ items: [] }).expect(200)).body).toEqual({ token: null });
    const saved = await http()
      .post('/store/cart')
      .set(store())
      .send({ items: [{ sku, quantity: 2 }] })
      .expect(200);
    const token = saved.body.token as string;
    expect(token).toMatch(/^[\w-]{20,}$/);
    const loaded = await http().get('/store/cart').query({ token }).set(store()).expect(200);
    expect(loaded.body).toMatchObject({ token, items: [{ sku, name: 'Cart bangle', price: 300, quantity: 2 }] });

    const active = await http().get('/admin/carts').query({ state: 'active' }).set(auth()).expect(200);
    expect(active.body.items[0]).toMatchObject({ state: 'active', itemCount: 2, value: 600, customer: null });

    // A day without changes makes it abandoned.
    await app.get(PrismaService).cart.update({ where: { token }, data: { lastActivityAt: new Date(Date.now() - 30 * 3600_000) } });
    const abandoned = await http().get('/admin/carts').query({ state: 'abandoned' }).set(auth()).expect(200);
    expect(abandoned.body.items.map((c: { id: string }) => c.id)).toContain(active.body.items[0].id);
    const insights = await http().get('/admin/carts/insights').set(auth()).expect(200);
    expect(insights.body.abandoned).toMatchObject({ count: 1, value: 600 });
    expect(insights.body.products[0]).toMatchObject({ sku, carts: 1, abandoned: 1, ordered: 0, conversion: 0 });

    // Changing the bag brings it back; placing the order keeps the cart as history.
    await http()
      .post('/store/cart')
      .set(store())
      .send({ token, items: [{ sku, quantity: 1 }] })
      .expect(200);
    await http()
      .post('/store/checkout')
      .set(store())
      .send({
        items: [{ sku, quantity: 1 }],
        paymentMethod: 'UPI',
        cartToken: token,
        contact: { name: 'Cart Shopper', email: 'cart@example.com', phone: '9825011111' },
        address: { line1: '1 Station Road', city: 'Rajkot', state: 'Gujarat', pincode: '360001' },
      })
      .expect(201);
    const ordered = await http().get('/admin/carts').query({ state: 'ordered' }).set(auth()).expect(200);
    const cart = ordered.body.items.find((c: { id: string }) => c.id === active.body.items[0].id);
    expect(cart).toMatchObject({ state: 'ordered', customer: { name: 'Cart Shopper' }, sale: { number: expect.any(String) } });
    const detail = await http().get(`/admin/carts/${cart.id}`).set(auth()).expect(200);
    expect(detail.body.items).toMatchObject([{ sku, name: 'Cart bangle', quantity: 1, unitPrice: 300 }]);
    // The next change starts a new cart.
    const next = await http()
      .post('/store/cart')
      .set(store())
      .send({ token, items: [{ sku, quantity: 1 }] })
      .expect(200);
    expect(next.body.token).not.toBe(token);
  });

  it('emails invoices on their own with the order Excel, photos included, and gives the order Excel', async () => {
    const outbox = MailService.outbox;
    // A product with a photo stored by us.
    const dir = join(process.env.UPLOAD_DIR as string, 'media-test');
    mkdirSync(dir, { recursive: true });
    await sharp({ create: { width: 300, height: 200, channels: 3, background: '#c9a24a' } })
      .jpeg()
      .toFile(join(dir, 'ring.jpg'));
    const ring = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'Photo ring', categoryId, costPrice: 100, trackStock: false, listings: [{ storefrontId, price: 700, moq: 1 }] })
      .expect(201);
    await app.get(PrismaService).productImage.create({ data: { productId: ring.body.id, url: '/media/media-test/ring.jpg' } });

    const order = (email = 'kavya@test.local') =>
      http()
        .post('/admin/sales')
        .set(auth())
        .set({ 'X-Company-Id': companyId })
        .send({
          storefrontId,
          customer: { name: 'Kavya Desai', email, phone: '9825099999' },
          items: [{ sku: ring.body.sku, quantity: 2 }],
        })
        .expect(201);
    const hasPhoto = (b: Buffer) => b.includes(Buffer.from('xl/media/'));

    // Off: raising an invoice sends nothing.
    const before = outbox.length;
    const first = await order();
    await http().post('/admin/invoices').set(auth()).send({ companyId, saleId: first.body.id }).expect(201);
    expect(outbox.length).toBe(before);

    await http().patch(`/admin/companies/${companyId}`).set(auth()).send({ invoiceAutoEmail: true }).expect(200);
    const second = await order();
    const inv = await http().post('/admin/invoices').set(auth()).send({ companyId, saleId: second.body.id }).expect(201);
    const mail = outbox.at(-1)!;
    expect(mail).toMatchObject({ purpose: 'INVOICES', to: 'kavya@test.local' });
    expect(mail.subject).toContain(inv.body.number);
    const attached = mail.attachments![0].content as Buffer;
    expect(hasPhoto(attached)).toBe(true);
    const items = await readSheet(attached, 'Items');
    expect(items[0]).toEqual(['#', 'Photo', 'SKU', 'Item', 'Variant', 'Category', 'Qty', 'Rate', 'Discount', 'Amount']);
    expect(items[1]).toEqual(expect.arrayContaining([ring.body.sku, 'Photo ring', 2]));
    const info = Object.fromEntries((await readSheet(attached, 'Order')).slice(1));
    expect(info).toMatchObject({ Order: second.body.number, Customer: 'Kavya Desai', Phone: '9825099999', Email: 'kavya@test.local' });
    const timeline = await http().get(`/admin/sales/${second.body.id}`).set(auth()).expect(200);
    expect(timeline.body.events.at(-1).note).toBe(`Invoice ${inv.body.number} emailed automatically to kavya@test.local`);

    // No email address: the invoice is still raised, and nothing goes out.
    const count = outbox.length;
    const third = await http()
      .post('/admin/sales')
      .set(auth())
      .set({ 'X-Company-Id': companyId })
      .send({ storefrontId, customer: { name: 'No Mail' }, items: [{ sku: ring.body.sku, quantity: 1 }] })
      .expect(201);
    await http().post('/admin/invoices').set(auth()).send({ companyId, saleId: third.body.id }).expect(201);
    expect(outbox.length).toBe(count);
    await http().patch(`/admin/companies/${companyId}`).set(auth()).send({ invoiceAutoEmail: false }).expect(200);

    const file = await http()
      .get(`/admin/sales/${second.body.id}/xlsx`)
      .set(auth())
      .buffer()
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d)).on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(file.headers['content-disposition']).toContain(`Order-${second.body.number}.xlsx`);
    expect(hasPhoto(file.body)).toBe(true);
  });

  it('lets shoppers cancel their own order before it is processed', async () => {
    const store = () => ({ 'X-Storefront-Host': 'fezy.test' });
    const earring = await http()
      .post('/admin/products')
      .set(auth())
      .send({ name: 'Cancel studs', categoryId, costPrice: 50, listings: [{ storefrontId, price: 400, moq: 1 }] })
      .expect(201);
    const sku = earring.body.sku as string;
    await app.get(PrismaService).productVariant.updateMany({ where: { sku }, data: { stockQuantity: 10 } });
    const settingsUrl = `/admin/storefronts/${storefrontId}/checkout`;
    const { body: settings } = await http().get(settingsUrl).set(auth()).expect(200);
    expect(settings.selfCancel).toEqual({ enabled: true, until: 'CREATED', paid: false });
    // Plain cash on delivery, no advance paid online.
    await http()
      .put(settingsUrl)
      .set(auth())
      .send({ ...settings, cod: { ...settings.cod, enabled: true, advanceType: 'NONE', advanceValue: 0 } })
      .expect(200);
    const place = () =>
      http()
        .post('/store/checkout')
        .set(store())
        .send({
          items: [{ sku, quantity: 2 }],
          contact: { name: 'Nisha Rao', email: 'nisha@test.local', phone: '9825077777' },
          address: { line1: '4 Ring Road', city: 'Surat', state: 'Gujarat', pincode: '395002' },
          paymentMethod: 'COD',
        })
        .expect(201);
    const stock = async () => (await app.get(PrismaService).productVariant.findFirstOrThrow({ where: { sku } })).stockQuantity;

    const a = await place();
    expect(await stock()).toBe(8);
    const token = a.body.order.token;
    expect((await http().get(`/store/orders/${token}`).set(store()).expect(200)).body.canCancel).toBe(true);
    await http().post(`/store/orders/${token}/cancel`).set(store()).send({ reason: '' }).expect(400);
    const cancelled = await http()
      .post(`/store/orders/${token}/cancel`)
      .set(store())
      .send({ reason: 'Ordered the wrong size' })
      .expect(200);
    expect(cancelled.body).toMatchObject({ status: 'CANCELLED', canCancel: false, cancelReason: 'Ordered the wrong size' });
    expect(await stock()).toBe(10);
    await http().post(`/store/orders/${token}/cancel`).set(store()).send({ reason: 'again' }).expect(409);
    const sale = await app.get(PrismaService).sale.findFirstOrThrow({ where: { accessToken: token }, include: { events: true } });
    expect(sale.events.at(-1)).toMatchObject({ status: 'CANCELLED', note: 'Cancelled by customer: Ordered the wrong size' });

    // Once the store starts on it, only the store can cancel.
    const b = await place();
    await http()
      .patch(
        `/admin/sales/${b.body.order.id ?? (await app.get(PrismaService).sale.findFirstOrThrow({ where: { accessToken: b.body.order.token } })).id}/status`,
      )
      .set(auth())
      .set({ 'X-Company-Id': companyId })
      .send({ status: 'PROCESSING' })
      .expect(200);
    expect((await http().get(`/store/orders/${b.body.order.token}`).set(store()).expect(200)).body.canCancel).toBe(false);
    await http().post(`/store/orders/${b.body.order.token}/cancel`).set(store()).send({ reason: 'Changed my mind' }).expect(409);
    // Unless the brand allows it a step longer.
    await http()
      .put(settingsUrl)
      .set(auth())
      .send({
        ...settings,
        cod: { ...settings.cod, enabled: true, advanceType: 'NONE', advanceValue: 0 },
        selfCancel: { enabled: true, until: 'PROCESSING', paid: false },
      })
      .expect(200);
    await http().post(`/store/orders/${b.body.order.token}/cancel`).set(store()).send({ reason: 'Changed my mind' }).expect(200);
    // Or switched off entirely.
    await http()
      .put(settingsUrl)
      .set(auth())
      .send({
        ...settings,
        cod: { ...settings.cod, enabled: true, advanceType: 'NONE', advanceValue: 0 },
        selfCancel: { enabled: false, until: 'CREATED', paid: false },
      })
      .expect(200);
    const c = await place();
    expect((await http().get(`/store/orders/${c.body.order.token}`).set(store()).expect(200)).body.canCancel).toBe(false);
    await http().post(`/store/orders/${c.body.order.token}/cancel`).set(store()).send({ reason: 'No' }).expect(409);
    // Orders from the brand's desktop app are counted as app orders.
    const fromApp = await http()
      .post('/store/checkout')
      .set(store())
      .set('X-Sale-Channel', 'desktop-app')
      .send({
        items: [{ sku, quantity: 1 }],
        contact: { name: 'Nisha Rao', email: 'nisha@test.local', phone: '9825077777' },
        address: { line1: '4 Ring Road', city: 'Surat', state: 'Gujarat', pincode: '395002' },
        paymentMethod: 'COD',
      })
      .expect(201);
    const appSale = await app.get(PrismaService).sale.findFirstOrThrow({ where: { accessToken: fromApp.body.order.token } });
    expect(appSale.source).toBe('DESKTOP_APP');
    expect((await app.get(PrismaService).sale.findFirstOrThrow({ where: { accessToken: c.body.order.token } })).source).toBe('WEBSITE');
    await http().put(settingsUrl).set(auth()).send(settings).expect(200);
  });
});
