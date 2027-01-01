/** Applying saved price rules to products that already exist, against a real database. */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';

const dbUrl = process.env.TEST_DATABASE_URL;
const PATH = '/admin/import/products/price-rules';

describe.skipIf(!dbUrl)('Price rules on existing products', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: string;
  let staff: string;
  let fezy: string;
  let yami: string;
  let rings: string;
  const http = () => request(app.getHttpServer());
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  const percent = (value: number) => ({ bands: [{ upTo: null, steps: [{ op: 'ADD_PERCENT', value }] }], round: { to: 10, mode: 'UP' } });
  const preview = async (body: object) => (await http().post(`${PATH}/preview`).set(as(owner)).send(body).expect(200)).body;
  const apply = async (body: object) => {
    let job = (await http().post(PATH).set(as(owner)).send(body).expect(201)).body;
    while (job.status === 'running') {
      await new Promise((r) => setTimeout(r, 50));
      job = (await http().get(`/admin/import/jobs/${job.id}`).set(as(owner)).expect(200)).body;
    }
    return job;
  };
  const product = async (sku: string) => {
    const p = await prisma.product.findUniqueOrThrow({ where: { sku }, include: { storefronts: true } });
    const on = (id: string) => p.storefronts.find((l) => l.storefrontId === id);
    return { cost: Number(p.costPrice), fezy: on(fezy), yami: on(yami) };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    process.env.JWT_SECRET = 'test-secret';
    process.env.MAIL_TRANSPORT = 'memory';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    setupApp(app);
    prisma = app.get(PrismaService);
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(',')} CASCADE`);
    await app.init();
    const passwordHash = await bcrypt.hash('secret123', 4);
    const company = await prisma.company.create({ data: { name: 'Fezy', slug: 'fezy' } });
    const brand = async (name: string, slug: string) =>
      (await prisma.storefront.create({ data: { companyId: company.id, name, slug, businessModel: 'D2C' } })).id;
    fezy = await brand('Fezy', 'fezy');
    yami = await brand('Yami', 'yami');
    rings = (await prisma.category.create({ data: { name: 'Rings', slug: 'rings', skuPrefix: 'RG' } })).id;
    const sets = (await prisma.category.create({ data: { name: 'Sets', slug: 'sets', skuPrefix: 'NS' } })).id;
    const add = (
      sku: string,
      categoryId: string,
      costPrice: number,
      prices: Record<string, number>,
      status: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE',
    ) =>
      prisma.product.create({
        data: {
          sku,
          name: sku,
          categoryId,
          costPrice,
          status,
          storefronts: {
            create: Object.entries(prices).map(([storefrontId, price]) => ({
              storefrontId,
              price,
              discountPercent: 5,
              moq: 3,
              isVisible: false,
            })),
          },
        },
      });
    await add('BOTH', rings, 40, { [fezy]: 100, [yami]: 999 });
    await add('BASE-ONLY', rings, 0, { [fezy]: 200 });
    await add('NO-BASE', rings, 0, { [yami]: 300 });
    await add('SET', sets, 10, { [fezy]: 100, [yami]: 1 });
    await add('SAME', rings, 10, { [fezy]: 100, [yami]: 110 });
    await add('OLD', rings, 0, { [fezy]: 100, [yami]: 1 }, 'ARCHIVED');

    await prisma.user.create({ data: { email: 'owner@test.local', name: 'Owner', isSuperAdmin: true, passwordHash } });
    await prisma.user.create({
      data: {
        email: 'staff@test.local',
        name: 'Staff',
        passwordHash,
        memberships: { create: { companyId: company.id, permissions: ['products.read', 'products.write'] } },
      },
    });
    const login = async (email: string) =>
      (await http().post('/auth/login').send({ email, password: 'secret123' }).expect(200)).body.accessToken as string;
    owner = await login('owner@test.local');
    staff = await login('staff@test.local');
    await http()
      .put('/admin/catalogue-settings')
      .set(as(owner))
      .send({
        pricing: {
          baseStorefrontId: fezy,
          rules: { cost: { bands: [{ upTo: null, steps: [{ op: 'SUBTRACT_PERCENT', value: 50 }] }] }, brands: { [yami]: percent(10) } },
          categories: [{ categoryId: sets, rules: { cost: null, brands: { [yami]: percent(50) } } }],
        },
      })
      .expect(200);
  });
  afterAll(() => app?.close());

  it('is for the owner only', async () => {
    await http().post(`${PATH}/preview`).set(as(staff)).send({}).expect(403);
    await http().post(PATH).set(as(staff)).send({}).expect(403);
  });

  it('changes nothing when rules are saved or previewed', async () => {
    const p = await preview({});
    expect(p).toMatchObject({ total: 5, changed: 3, unchanged: 1, invalid: 1 });
    const changes = Object.fromEntries(p.rows.map((r: { sku: string; changes: string[] }) => [r.sku, r.changes]));
    expect(changes).toEqual({
      BOTH: ['Yami: ₹999 → ₹110'],
      'BASE-ONLY': ['Purchase price ₹0 → ₹100'],
      SET: ['Yami: ₹1 → ₹150'],
      'NO-BASE': [],
    });
    expect(Number((await product('BOTH')).yami?.price)).toBe(999);
  });

  it('can be limited to one category', async () => {
    expect(await preview({ categoryId: rings })).toMatchObject({ total: 4, changed: 2 });
  });

  it('updates prices and keeps discount, MOQ and visibility', async () => {
    expect(await apply({})).toMatchObject({ status: 'done', createdCount: 3, failedCount: 0 });
    const both = await product('BOTH');
    expect(both.cost).toBe(40);
    expect(Number(both.fezy?.price)).toBe(100);
    expect(both.yami).toMatchObject({ moq: 3, isVisible: false });
    expect([Number(both.yami?.price), Number(both.yami?.discountPercent)]).toEqual([110, 5]);
    expect(Number((await product('SET')).yami?.price)).toBe(150);
    expect(Number((await product('OLD')).yami?.price)).toBe(1);
    expect((await product('BASE-ONLY')).yami).toBeUndefined();
    expect(await preview({})).toMatchObject({ changed: 0 });
  });

  it('lists products on other brands and replaces purchase prices only when asked', async () => {
    expect(await apply({ addToBrands: true, changeCost: true })).toMatchObject({ status: 'done', createdCount: 3 });
    expect(Number((await product('BASE-ONLY')).yami?.price)).toBe(220);
    expect((await product('BOTH')).cost).toBe(50);
    expect((await product('SET')).cost).toBe(10);
  });
});
