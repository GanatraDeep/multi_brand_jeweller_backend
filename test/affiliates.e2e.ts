/** The affiliate program from sign-up to payout, against a real database. */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { MailService } from '../src/mail/mail.service';
import { PrismaService } from '../src/prisma/prisma.service';

const dbUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!dbUrl)('Affiliate program', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let token: string;
  let companyId: string;
  let sfId: string;
  let otherSfId: string;
  let ringsId: string;
  let chainsId: string;
  let ring: string;
  let chain: string;
  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}`, 'X-Company-Id': companyId });
  const store = { 'X-Storefront-Host': 'shine.test' };
  const base = () => `/admin/storefronts/${sfId}/affiliates`;
  const as = (t: string) => ({ ...store, Authorization: `Bearer ${t}` });

  const saveProgram = (settings: object) => http().put(`${base()}/program`).set(auth()).send(settings);
  const program = {
    enabled: true,
    selfRegister: true,
    commissionType: 'PERCENT',
    commissionValue: 10,
    returnDays: 7,
    minWithdrawal: 100,
    coupons: { enabled: true, maxPercent: 10, fromCommission: true },
  };
  const person = (n: string) => ({
    name: `${n} Shah`,
    email: `${n}@Example.com`,
    phone: '9825000001',
    channel: '@shine',
    password: 'password-1',
    acceptTerms: true,
  });
  const checkout = async (o: {
    items?: { sku: string; quantity: number }[];
    ref?: string;
    code?: string;
    email?: string;
    phone?: string;
  }) => {
    const res = await http()
      .post('/store/checkout')
      .set({ ...store, ...(o.ref ? { 'X-Affiliate-Ref': o.ref } : {}) })
      .send({
        items: o.items ?? [{ sku: ring, quantity: 1 }],
        code: o.code,
        paymentMethod: 'COD',
        contact: { name: 'Buyer', email: o.email ?? 'buyer@example.com', phone: o.phone ?? '9898989898' },
        address: { line1: '12 MG Road', city: 'Rajkot', state: 'Gujarat', pincode: '360001' },
      })
      .expect(201);
    return prisma.sale.findUniqueOrThrow({ where: { accessToken: res.body.order.token }, include: { referral: true } });
  };
  const step = (id: string, status: string) => http().patch(`/admin/sales/${id}/status`).set(auth()).send({ status }).expect(200);
  const payFull = async (id: string) => {
    const s = await prisma.sale.findUniqueOrThrow({ where: { id } });
    await http()
      .post(`/admin/sales/${id}/payments`)
      .set(auth())
      .send({ amount: Number(s.total) - Number(s.amountPaid), method: 'CASH' })
      .expect(201);
  };
  /** As if the order had been delivered `days` ago. */
  const age = (saleId: string, days: number) =>
    prisma.affiliateReferral.update({ where: { saleId }, data: { availableAt: new Date(Date.now() - days * 86_400_000) } });
  const me = async (t: string) => (await http().get('/store/affiliate/me').set(as(t)).expect(200)).body;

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

    await prisma.user.create({
      data: { email: 'owner@test.local', name: 'Owner', isSuperAdmin: true, passwordHash: await bcrypt.hash('secret123', 4) },
    });
    token = (await http().post('/auth/login').send({ email: 'owner@test.local', password: 'secret123' }).expect(200)).body.accessToken;
    companyId = (await prisma.company.create({ data: { name: 'Shine', slug: 'shine' } })).id;
    const brand = (slug: string) =>
      http()
        .post('/admin/storefronts')
        .set(auth())
        .send({ companyId, name: slug, slug, businessModel: 'D2C', domains: [{ hostname: `${slug}.test`, isPrimary: true }] })
        .expect(201);
    sfId = (await brand('shine')).body.id;
    otherSfId = (await brand('other')).body.id;
    await http()
      .put(`/admin/storefronts/${sfId}/checkout`)
      .set(auth())
      .send({ cod: { enabled: true }, shipping: { flatFee: 50 } })
      .expect(200);
    const category = async (name: string, skuPrefix: string) =>
      (await http().post('/admin/categories').set(auth()).send({ name, slug: name.toLowerCase(), skuPrefix }).expect(201)).body.id;
    ringsId = await category('Rings', 'RG');
    chainsId = await category('Chains', 'CH');
    const product = async (name: string, categoryId: string, price: number) =>
      (
        await http()
          .post('/admin/products')
          .set(auth())
          .send({ name, categoryId, costPrice: 10, trackStock: false, listings: [{ storefrontId: sfId, price }] })
          .expect(201)
      ).body.sku;
    ring = await product('Ring', ringsId, 1000);
    chain = await product('Chain', chainsId, 2000);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('is off until the owner turns it on, and takes applications only when allowed', async () => {
    expect((await http().get('/store/affiliate/program').set(store).expect(200)).body).toEqual({ enabled: false });
    expect((await http().get('/store/config').set(store).expect(200)).body.affiliates).toBeNull();
    await http().post('/store/affiliate/register').set(store).send(person('early')).expect(403);
    await saveProgram({ ...program, commissionValue: 120 }).expect(400);
    await saveProgram({ ...program, selfRegister: false }).expect(200);
    await http().post('/store/affiliate/register').set(store).send(person('early')).expect(403);
    await saveProgram(program).expect(200);
    expect((await http().get('/store/config').set(store).expect(200)).body.affiliates).toEqual({ open: true });
    // Another brand of the same company is not touched.
    expect((await http().get('/store/config').set({ 'X-Storefront': 'other' }).expect(200)).body.affiliates).toBeNull();
  });

  it('checks applications before an affiliate can earn', async () => {
    await http()
      .post('/store/affiliate/register')
      .set(store)
      .send({ ...person('riya'), acceptTerms: false })
      .expect(400);
    const joined = await http().post('/store/affiliate/register').set(store).send(person('riya')).expect(201);
    expect(joined.body.affiliate).toEqual({ name: 'riya Shah', status: 'PENDING' });
    await http().post('/store/affiliate/register').set(store).send(person('riya')).expect(409);
    const { affiliate, link } = await me(joined.body.token);
    expect(link).toBe(`https://shine.test/?ref=${affiliate.code}`);
    expect(JSON.stringify(affiliate)).not.toMatch(/passwordHash|internalNote/);
    // Not approved yet: the link does nothing.
    expect((await http().post('/store/affiliate/click').set(store).send({ code: affiliate.code }).expect(200)).body.valid).toBe(false);
    expect((await checkout({ ref: affiliate.code })).referral).toBeNull();
    // The token opens only this brand's panel.
    await http()
      .get('/store/affiliate/me')
      .set({ 'X-Storefront': 'other', Authorization: `Bearer ${joined.body.token}` })
      .expect(401);
    await http()
      .get('/admin/products')
      .set({ Authorization: `Bearer ${joined.body.token}` })
      .expect(401);

    await http().get(`/admin/storefronts/${otherSfId}/affiliates/${affiliate.id}`).set(auth()).expect(404);
    await http().post(`${base()}/${affiliate.id}/status`).set(auth()).send({ status: 'ACTIVE' }).expect(200);
    const click = await http().post('/store/affiliate/click').set(store).send({ code: affiliate.code.toLowerCase() }).expect(200);
    expect(click.body).toEqual({ valid: true, code: affiliate.code, days: 30 });
    await http().post('/store/affiliate/click').set(store).send({ code: affiliate.code, count: false }).expect(200);
    expect((await me(joined.body.token)).balance.clicks).toBe(1);
  });

  it('locks sign-in after repeated wrong passwords and resets by email', async () => {
    const add = await http()
      .post(base())
      .set(auth())
      .send({ name: 'Lock Me', email: 'lock@example.com', password: 'password-1' })
      .expect(201);
    expect(add.body).toMatchObject({ status: 'ACTIVE', selfRegistered: false });
    const login = (password: string) => http().post('/store/affiliate/login').set(store).send({ email: 'lock@example.com', password });
    const old = (await login('password-1').expect(200)).body.token;
    for (let i = 0; i < 5; i++) await login('nope').expect(401);
    await login('password-1').expect(429);
    await http().post('/store/affiliate/forgot').set(store).send({ email: 'lock@example.com' }).expect(409);
    await prisma.mailAccount.create({
      data: { name: 'M', host: 'x', username: 'x', passwordEnc: 'x', fromName: 'Shine', fromEmail: 'hi@shine.test' },
    });
    await http().post('/store/affiliate/forgot').set(store).send({ email: 'nobody@example.com' }).expect(200);
    await http().post('/store/affiliate/forgot').set(store).send({ email: 'lock@example.com' }).expect(200);
    await expect.poll(() => MailService.outbox.find((m) => m.to === 'lock@example.com')).toBeTruthy();
    const code = MailService.outbox.find((m) => m.to === 'lock@example.com')!.subject.slice(0, 6);
    const reset = (c: string) =>
      http().post('/store/affiliate/reset').set(store).send({ email: 'lock@example.com', code: c, password: 'password-2' });
    await reset(code === '000000' ? '111111' : '000000').expect(401);
    await reset(code).expect(200);
    await reset(code).expect(401);
    await login('password-2').expect(200);
    // The new password signed out the old session.
    await http().get('/store/affiliate/me').set(as(old)).expect(401);
  });

  it('pays commission after delivery, payment and the return window, and takes it back on cancel', async () => {
    const a = (await http().get(base()).set(auth()).query({ search: 'riya' }).expect(200)).body.items[0];
    const t = (
      await http().post('/store/affiliate/login').set(store).send({ email: 'RIYA@example.com', password: 'password-1' }).expect(200)
    ).body.token;
    // Commission counts the items, not the delivery charge.
    const sale = await checkout({ ref: a.code.toLowerCase(), items: [{ sku: ring, quantity: 2 }] });
    expect(sale.referral).toMatchObject({ via: 'LINK', status: 'PENDING' });
    expect(Number(sale.total)).toBe(2050);
    expect(Number(sale.referral!.net)).toBe(200);
    // Rules that change later leave this order alone.
    await saveProgram({ ...program, commissionValue: 50 }).expect(200);
    await saveProgram(program).expect(200);

    const order = async () =>
      (await http().get('/store/affiliate/orders').set(as(t)).expect(200)).body.items.find(
        (o: { order: { number: string } }) => o.order.number === sale.number,
      );
    expect(await order()).toMatchObject({ net: 200, waitingFor: 'DELIVERY' });
    expect(JSON.stringify(await order())).not.toContain('Buyer');
    await step(sale.id, 'DELIVERED');
    expect(await order()).toMatchObject({ waitingFor: 'RETURN_WINDOW' });
    await age(sale.id, 1);
    expect(await order()).toMatchObject({ waitingFor: 'PAYMENT' });
    expect((await me(t)).balance).toMatchObject({ wallet: 0, pending: 200 });
    await payFull(sale.id);
    expect((await me(t)).balance).toMatchObject({ wallet: 200, pending: 0, orders: 1, earned: 200 });
    // Looking again pays nothing twice.
    await step(sale.id, 'COMPLETED');
    expect((await me(t)).balance.wallet).toBe(200);

    await http().post(`/admin/sales/${sale.id}/cancel`).set(auth()).send({ reason: 'Returned' }).expect(200);
    expect((await me(t)).balance).toMatchObject({ wallet: 0, pending: 0, orders: 0 });
    const wallet = await http().get('/store/affiliate/wallet').set(as(t)).expect(200);
    expect(wallet.body.items.map((e: { kind: string; amount: number }) => [e.kind, e.amount])).toEqual([
      ['REVERSAL', -200],
      ['COMMISSION', 200],
    ]);
  });

  it('does not pay affiliates for their own orders unless allowed', async () => {
    const a = (await http().get(base()).set(auth()).query({ search: 'riya' }).expect(200)).body.items[0];
    expect((await checkout({ ref: a.code, email: 'riya@example.com' })).referral).toBeNull();
    expect((await checkout({ ref: a.code, email: 'x@example.com', phone: '+91 98250 00001' })).referral).toBeNull();
    await saveProgram({ ...program, allowOwnOrders: true }).expect(200);
    expect((await checkout({ ref: a.code, email: 'riya@example.com' })).referral).not.toBeNull();
    await saveProgram(program).expect(200);
  });

  it('uses the most specific rate and only assigned products', async () => {
    const a = (
      await http()
        .post(base())
        .set(auth())
        .send({ name: 'Rate Test', email: 'rate@example.com', password: 'password-1', code: 'rate1' })
        .expect(201)
    ).body;
    expect(a.code).toBe('RATE1');
    const net = async () => Number((await checkout({ ref: 'RATE1' })).referral?.net);
    const rate = (body: object) =>
      http()
        .post(`${base()}/rates`)
        .set(auth())
        .send({ type: 'PERCENT', ...body })
        .expect(201);
    expect(await net()).toBe(100);
    await http().patch(`${base()}/${a.id}`).set(auth()).send({ commissionType: 'PERCENT', commissionValue: 11 }).expect(200);
    expect(await net()).toBe(110);
    await rate({ categoryId: ringsId, value: 12 });
    expect(await net()).toBe(120);
    await rate({ productSku: ring, value: 13 });
    expect(await net()).toBe(130);
    await rate({ affiliateId: a.id, categoryId: ringsId, value: 14 });
    expect(await net()).toBe(140);
    await rate({ affiliateId: a.id, productSku: ring, type: 'FIXED', value: 75 });
    expect(await net()).toBe(75);
    // Setting it again changes it instead of adding a second one.
    const own = await rate({ affiliateId: a.id, productSku: ring, value: 20 });
    expect(own.body).toHaveLength(2);
    expect(await net()).toBe(200);

    const t = (
      await http().post('/store/affiliate/login').set(store).send({ email: 'rate@example.com', password: 'password-1' }).expect(200)
    ).body.token;
    const products = async () => (await http().get('/store/affiliate/products').set(as(t)).expect(200)).body.items;
    expect((await products()).map((p: { sku: string; earns: number }) => [p.sku, p.earns]).sort()).toEqual([
      [chain, 220],
      [ring, 200],
    ]);
    await http()
      .post(`${base()}/${a.id}/assignments`)
      .set(auth())
      .send({ categoryIds: [chainsId] })
      .expect(201);
    expect((await products()).map((p: { sku: string }) => p.sku)).toEqual([chain]);
    expect((await checkout({ ref: 'RATE1' })).referral).toBeNull();
    const mixed = await checkout({
      ref: 'RATE1',
      items: [
        { sku: ring, quantity: 1 },
        { sku: chain, quantity: 1 },
      ],
    });
    expect(Number(mixed.referral!.eligibleValue)).toBe(2000);
    for (const r of (await http().get(`${base()}/rates`).set(auth()).expect(200)).body)
      await http().delete(`${base()}/rates/${r.id}`).set(auth()).expect(204);
  });

  it('lets affiliates make coupons within the limits, paid from their commission', async () => {
    const t = (
      await http().post('/store/affiliate/login').set(store).send({ email: 'riya@example.com', password: 'password-1' }).expect(200)
    ).body.token;
    const make = (body: object) =>
      http()
        .post('/store/affiliate/coupons')
        .set(as(t))
        .send({ code: 'riya5', type: 'PERCENT', value: 5, ...body });
    await make({ value: 25 }).expect(400);
    await make({ type: 'FIXED', value: 100 }).expect(400);
    const coupon = (await make({}).expect(201)).body;
    expect(coupon).toMatchObject({ code: 'RIYA5', status: 'active' });
    await make({}).expect(409);
    // Not advertised on the website, nor mixed into the brand's own offers.
    expect((await http().get('/store/offers').set(store).expect(200)).body).toEqual([]);
    expect((await http().get(`/admin/storefronts/${sfId}/discounts`).set(auth()).expect(200)).body).toEqual([]);

    // The coupon counts for its owner even when the shopper came through someone else's link.
    const sale = await checkout({ code: 'RIYA5', ref: 'RATE1' });
    expect(Number(sale.discountTotal)).toBe(50);
    expect(sale.referral).toMatchObject({ via: 'COUPON' });
    expect(
      [sale.referral!.eligibleValue, sale.referral!.commission, sale.referral!.couponDiscount, sale.referral!.net].map(Number),
    ).toEqual([1000, 100, 50, 50]);
    // Staff taking the order by phone can use it too.
    const staff = await http()
      .post('/admin/sales')
      .set(auth())
      .send({ storefrontId: sfId, customer: { name: 'Caller' }, couponCode: 'RIYA5', items: [{ sku: ring, quantity: 1 }] })
      .expect(201);
    expect(staff.body.referral).toMatchObject({ via: 'COUPON', affiliate: { name: 'riya Shah' } });

    const listed = (await http().get('/store/affiliate/coupons').set(as(t)).expect(200)).body[0];
    expect(listed).toMatchObject({ usedCount: 2, discountGiven: 100 });

    // A suspended affiliate's code stops working at once.
    const id = (await me(t)).affiliate.id;
    const quote = async () =>
      (
        await http()
          .post('/store/cart/quote')
          .set(store)
          .send({ items: [{ sku: ring, quantity: 1 }], code: 'RIYA5' })
          .expect(200)
      ).body.coupon.status;
    expect(await quote()).toBe('applied');
    await http().post(`${base()}/${id}/status`).set(auth()).send({ status: 'SUSPENDED' }).expect(200);
    expect(await quote()).toBe('invalid');
    await make({ code: 'RIYA6' }).expect(409);
    await http().post(`${base()}/${id}/status`).set(auth()).send({ status: 'ACTIVE' }).expect(200);
  });

  it('pays withdrawals once and never more than the wallet holds', async () => {
    const t = (
      await http().post('/store/affiliate/login').set(store).send({ email: 'riya@example.com', password: 'password-1' }).expect(200)
    ).body.token;
    const id = (await me(t)).affiliate.id;
    await http().post(`${base()}/${id}/adjust`).set(auth()).send({ amount: -10, note: 'Too much' }).expect(400);
    await http().post(`${base()}/${id}/adjust`).set(auth()).send({ amount: 1000, note: 'Joining bonus' }).expect(201);
    const ask = (amount: number, method = 'UPI') => http().post('/store/affiliate/withdrawals').set(as(t)).send({ amount, method });
    expect((await ask(600).expect(400)).body.message).toContain('UPI');
    await http().put('/store/affiliate/payout').set(as(t)).send({ upiId: 'riya@okhdfc' }).expect(200);
    await ask(50).expect(400);
    await ask(600, 'BANK').expect(400);
    // Both at once: only one fits in the wallet.
    const both = await Promise.all([ask(600), ask(600)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 400]);
    expect((await me(t)).balance).toMatchObject({ wallet: 400, inReview: 600 });

    const [w] = (await http().get(`${base()}/withdrawals`).set(auth()).query({ status: 'REQUESTED' }).expect(200)).body.items;
    expect(w).toMatchObject({ amount: 600, payout: { upiId: 'riya@okhdfc' }, affiliate: { id } });
    await http().post(`${base()}/withdrawals/${w.id}/reject`).set(auth()).send({ note: 'Wrong UPI id' }).expect(200);
    expect((await me(t)).balance).toMatchObject({ wallet: 1000, inReview: 0 });
    await http().post(`${base()}/withdrawals/${w.id}/pay`).set(auth()).send({ reference: 'UTR123' }).expect(409);

    const next = (await ask(700).expect(201)).body;
    await http().post(`${base()}/withdrawals/${next.id}/pay`).set(auth()).send({ reference: 'UTR456' }).expect(200);
    await http().post(`${base()}/withdrawals/${next.id}/reject`).set(auth()).send({ note: 'Changed my mind' }).expect(409);
    expect((await me(t)).balance).toMatchObject({ wallet: 300, inReview: 0, paidOut: 700 });
    expect((await http().get(`${base()}/overview`).set(auth()).expect(200)).body).toMatchObject({ withdrawals: { count: 0, amount: 0 } });
  });

  it('is open to staff of the brand who hold the permission, but the rules stay with the owner', async () => {
    const login = async (email: string, permissions: string[]) => {
      const u = await prisma.user.create({ data: { email, name: email, passwordHash: await bcrypt.hash('secret123', 4) } });
      await prisma.membership.create({ data: { userId: u.id, companyId, permissions } });
      const r = await http().post('/auth/login').send({ email, password: 'secret123' }).expect(200);
      return { Authorization: `Bearer ${r.body.accessToken}` };
    };
    const plain = await login('plain@test.local', ['sales.read']);
    const manager = await login('manager@test.local', ['affiliates.manage']);
    await http().get(base()).set(plain).expect(403);
    await http().get(base()).set(manager).expect(200);
    await http().put(`${base()}/program`).set(manager).send(program).expect(403);
    await http().post(`${base()}/rates`).set(manager).send({ categoryId: ringsId, type: 'PERCENT', value: 90 }).expect(403);
  });
});
