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
import { AppModule } from '../src/app.module';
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
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    const prisma = app.get(PrismaService);
    await prisma.$executeRawUnsafe(`
      TRUNCATE "Payment","SaleItem","Sale","PurchaseItem","Purchase","StockMovement","StorefrontProduct",
      "ProductImage","ProductVariant","Product","CategoryAttribute","Category","Customer","Supplier",
      "Membership","StorefrontDomain","Storefront","Company","User","Counter" CASCADE`);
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

  it('requires the company header on company-scoped routes', async () => {
    await http().get('/admin/sales').set(auth()).expect(400);
  });

  it('serves the brand catalogue to the storefront', async () => {
    const res = await http().get('/store/products').set('X-Storefront-Host', 'fezy.test').expect(200);
    expect(res.body.total).toBe(2);
    const ring = res.body.items.find((p: { sku: string }) => p.sku === 'RG001');
    expect(ring).toMatchObject({ price: 90, compareAtPrice: 100, moq: 10, inStock: true });
    expect(ring.images).toEqual([{ url: 'https://img.test/2.jpg', alt: 'Gold ring' }]);
  });
});
