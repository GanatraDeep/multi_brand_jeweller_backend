/** Product sheets longer than one batch: created, changed and sent for approval, against a real database. */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { MAX_IMPORT_ROWS } from '../src/imports/sheet';
import { PrismaService } from '../src/prisma/prisma.service';

const dbUrl = process.env.TEST_DATABASE_URL;
const ROWS = MAX_IMPORT_ROWS + 300;

describe.skipIf(!dbUrl)('Large product sheets', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: string;
  let staff: string;
  const http = () => request(app.getHttpServer());
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  const csv = (head: string, line: (n: number) => string) =>
    Buffer.from([head, ...Array.from({ length: ROWS }, (_, i) => line(i + 1))].join('\n'));

  const upload = async (path: string, token: string, file: Buffer) => {
    let job = (await http().post(`/admin/import/${path}`).set(as(token)).attach('file', file, 'big.csv').expect(201)).body;
    while (job.status === 'running') {
      await new Promise((r) => setTimeout(r, 200));
      job = (await http().get(`/admin/import/jobs/${job.id}`).set(as(token)).expect(200)).body;
    }
    return job;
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
    await prisma.category.create({ data: { name: 'Rings', slug: 'rings', skuPrefix: 'RG' } });
    await prisma.storefront.create({ data: { companyId: company.id, name: 'Fezy', slug: 'fezy', businessModel: 'D2C' } });
    await prisma.user.create({ data: { email: 'owner@test.local', name: 'Owner', isSuperAdmin: true, passwordHash } });
    const clerk = await prisma.user.create({
      data: {
        email: 'staff@test.local',
        name: 'Staff',
        passwordHash,
        memberships: { create: { companyId: company.id, permissions: ['products.read', 'products.write'] } },
      },
    });
    for (const action of ['product.create', 'product.prices'])
      await prisma.approvalRule.create({ data: { action, appliesTo: 'USERS', userIds: [clerk.id] } });
    const login = async (email: string) =>
      (await http().post('/auth/login').send({ email, password: 'secret123' }).expect(200)).body.accessToken as string;
    owner = await login('owner@test.local');
    staff = await login('staff@test.local');
  });
  afterAll(() => app?.close());

  it('creates and then updates every product of a sheet past 2,000 rows', async () => {
    const created = await upload(
      'products',
      owner,
      csv('Name,Category,Fezy price', (n) => `Ring ${n},Rings,${n}`),
    );
    expect(created).toMatchObject({ status: 'done', total: ROWS, processed: ROWS, createdCount: ROWS, failedCount: 0 });
    expect(await prisma.product.count()).toBe(ROWS);

    const last = created.result.created.at(-1).sku;
    expect(last).toBe(`RG${ROWS}`);
    const sheet = csv('SKU,Fezy price', (n) => `RG${String(n).padStart(3, '0')},${n + 1}`);
    const preview = await http().post('/admin/import/products/update/preview').set(as(owner)).attach('file', sheet, 'u.csv').expect(201);
    expect(preview.body).toMatchObject({ total: ROWS, changed: ROWS, invalid: 0 });
    const updated = await upload('products/update', owner, sheet);
    expect(updated).toMatchObject({ status: 'done', createdCount: ROWS, failedCount: 0 });
    const listing = await prisma.storefrontProduct.findFirstOrThrow({ where: { product: { sku: last } } });
    expect(Number(listing.price)).toBe(ROWS + 1);
  }, 120_000);

  it('sends one approval request per batch', async () => {
    const job = await upload(
      'products',
      staff,
      csv('Name,Category', (n) => `Band ${n},Rings`),
    );
    expect(job.result).toMatchObject({ created: [], sentForApproval: ROWS });
    const asked = await prisma.approvalRequest.findMany({ where: { action: 'product.create' }, orderBy: { createdAt: 'asc' } });
    expect(asked.map((r) => r.summary)).toEqual([
      'Import 2000 products from big.csv (rows 2 to 2001)',
      `Import 300 products from big.csv (rows 2002 to ${ROWS + 1})`,
    ]);
    await http().post(`/admin/approvals/${asked[1].id}/approve`).set(as(owner)).send({}).expect(201);
    expect(await prisma.product.count({ where: { name: { startsWith: 'Band' } } })).toBe(300);
  }, 120_000);

  it('asks the approver of prices when only prices need approval', async () => {
    const job = await upload('products/update', staff, Buffer.from('SKU,Fezy price\nRG001,999\n'));
    expect(job.result).toMatchObject({ updated: [], sentForApproval: 1 });
    const price = async () => Number((await prisma.storefrontProduct.findFirstOrThrow({ where: { product: { sku: 'RG001' } } })).price);
    expect(await price()).toBe(2);
    const [asked] = await prisma.approvalRequest.findMany({ where: { action: 'product.prices' } });
    await http().post(`/admin/approvals/${asked.id}/approve`).set(as(owner)).send({}).expect(201);
    expect(await price()).toBe(999);
  });

  it('still limits category sheets', async () => {
    const file = csv('Name,SKU prefix', (n) => `C${n},C`);
    const res = await http().post('/admin/import/categories/preview').set(as(owner)).attach('file', file, 'c.csv').expect(400);
    expect(res.body.message).toContain('At most 2000 rows');
  });
});
