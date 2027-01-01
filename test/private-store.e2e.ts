/** A private brand from "ask for access" to an accepted order, against a real database. */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { buildContext } from '../src/integrations/context';
import type { EventName, EventPayload } from '../src/integrations/events';
import { MailService } from '../src/mail/mail.service';
import { PrismaService } from '../src/prisma/prisma.service';

const dbUrl = process.env.TEST_DATABASE_URL;
const HOUR = 3600_000;
type Headers = Record<string, string>;

describe.skipIf(!dbUrl)('Private store', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let owner: string;
  let staff: string;
  let companyId: string;
  let sfId: string;
  let openId: string;
  let ring: string;
  const http = () => request(app.getHttpServer());
  const store = { 'X-Storefront-Host': 'fezy.test' };
  const open = { 'X-Storefront-Host': 'open.test' };
  const admin = (t = owner) => ({ Authorization: `Bearer ${t}` });
  const base = (id = sfId) => `/admin/storefronts/${id}/access`;
  const as = (t: string) => ({ ...store, Authorization: `Bearer ${t}` });
  const later = (ms = HOUR) => new Date(Date.now() + ms).toISOString();
  const mailTo = (to: string) => MailService.outbox.filter((m) => m.to === to);
  const settle = () => new Promise((r) => setTimeout(r, 150));

  const signIn = async (email: string) => {
    await http().post('/store/account/code').set(store).send({ email }).expect(200);
    const code = /\b\d{6}\b/.exec(mailTo(email).at(-1)!.subject)![0];
    return (await http().post('/store/account/verify').set(store).send({ email, code }).expect(200)).body.token as string;
  };
  const details = { name: 'Riya Shah', phone: '9825000001', businessName: 'Shah Jewellers', city: 'Surat', gstin: '24ABCDE1234F1Z5' };
  const bag = (quantity = 10) => ({
    items: [{ sku: ring, quantity }],
    contact: { name: 'Riya Shah', phone: '9825000001' },
    address: { line1: '12 Ring Road', city: 'Surat', state: 'Gujarat', pincode: '395002' },
  });
  const stock = async () => (await prisma.productVariant.findFirstOrThrow({ where: { sku: ring } })).stockQuantity;
  const requestId = async (token: string) => (await prisma.orderRequest.findUniqueOrThrow({ where: { token } })).id;

  /** Every way the public site can show products. */
  const doors: [string, (h: Headers) => request.Test][] = [
    ['products', (h) => http().get('/store/products').set(h)],
    ['search', (h) => http().get('/store/products?search=ring').set(h)],
    ['one product', (h) => http().get(`/store/products/${ring}`).set(h)],
    ['categories', (h) => http().get('/store/categories').set(h)],
    ['offers', (h) => http().get('/store/offers').set(h)],
    ['cart', (h) => http().get('/store/cart').set(h)],
    ['saving a cart', (h) => http().post('/store/cart').set(h).send({ items: bag().items })],
    ['pricing a cart', (h) => http().post('/store/cart/quote').set(h).send({ items: bag().items })],
  ];
  const expectOpen = async (h: Headers) => {
    for (const [name, go] of doors) expect((await go(h)).status, name).toBe(200);
  };
  const expectClosed = async (h: Headers) => {
    for (const [name, go] of doors) {
      const res = await go(h);
      expect(res.status, name).toBe(403);
      expect(res.body.code, name).toBe('PRIVATE_STORE');
      expect(JSON.stringify(res.body), name).not.toContain('Kundan');
    }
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
    MailService.outbox.length = 0;

    await prisma.mailAccount.create({
      data: {
        name: 'Shop',
        provider: 'OTHER',
        fromName: 'Shop',
        fromEmail: 'shop@test.local',
        host: 'localhost',
        port: 465,
        secure: true,
        username: 'shop',
        passwordEnc: 'x',
        isDefault: true,
      },
    });
    const passwordHash = await bcrypt.hash('secret123', 4);
    companyId = (await prisma.company.create({ data: { name: 'Fezy', slug: 'fezy' } })).id;
    await prisma.user.create({ data: { email: 'owner@test.local', name: 'Owner', isSuperAdmin: true, passwordHash } });
    await prisma.user.create({
      data: {
        email: 'staff@test.local',
        name: 'Staff',
        passwordHash,
        memberships: { create: { companyId, permissions: ['sales.read'] } },
      },
    });
    const login = async (email: string) =>
      (await http().post('/auth/login').send({ email, password: 'secret123' }).expect(200)).body.accessToken as string;
    owner = await login('owner@test.local');
    staff = await login('staff@test.local');
    const brand = async (slug: string) =>
      (
        await http()
          .post('/admin/storefronts')
          .set(admin())
          .send({
            companyId,
            name: slug,
            slug,
            businessModel: 'B2B_WHOLESALE',
            defaultMoq: 5,
            domains: [{ hostname: `${slug}.test`, isPrimary: true }],
          })
          .expect(201)
      ).body.id as string;
    sfId = await brand('fezy');
    openId = await brand('open');
    const categoryId = (await http().post('/admin/categories').set(admin()).send({ name: 'Rings', slug: 'rings', skuPrefix: 'RG' })).body
      .id;
    ring = (
      await http()
        .post('/admin/products')
        .set(admin())
        .send({
          name: 'Kundan Ring',
          categoryId,
          costPrice: 10,
          listings: [sfId, openId].map((storefrontId) => ({ storefrontId, price: 100 })),
        })
        .expect(201)
    ).body.sku;
    await prisma.productVariant.updateMany({ where: { sku: ring }, data: { stockQuantity: 50 } });
    await prisma.blogPost.create({
      data: { storefrontId: sfId, slug: 'care', title: 'Care', productSkus: [ring], isPublished: true, publishedAt: new Date() },
    });
  });
  afterAll(() => app?.close());

  it('changes nothing until the owner makes a brand private', async () => {
    await expectOpen(store);
    const config = (await http().get('/store/config').set(store).expect(200)).body;
    expect(config.access).toEqual({ private: false, open: true });
    expect(JSON.stringify(config.theme.header.menu)).toContain('Rings');
    await http().put(`${base()}/settings`).set(admin(staff)).send({ isPrivate: true }).expect(403);
    const saved = await http().put(`${base()}/settings`).set(admin()).send({ isPrivate: true, welcome: 'For shops only' }).expect(200);
    expect(saved.body).toMatchObject({ isPrivate: true, allowRequests: true, emailReady: true, siteUrl: 'https://fezy.test' });
  });

  it('withholds products, prices and category names from visitors, and leaves other brands open', async () => {
    await expectClosed(store);
    await expectClosed({ ...store, Authorization: 'Bearer nonsense', 'X-Store-Access': 'nonsense' });
    await expectOpen(open);
    const config = (await http().get('/store/config').set(store).expect(200)).body;
    expect(config).toMatchObject({ access: { private: true, open: false }, checkout: { enabled: false } });
    expect(JSON.stringify(config)).not.toMatch(/Rings|\/shop/);
    const home = (await http().get('/store/pages/home').set(store).expect(200)).body;
    expect(home.sections.map((s: { type: string }) => s.type)).toEqual(['features']);
    expect((await http().get('/store/blog/care').set(store).expect(200)).body.productSkus).toEqual([]);
    expect((await http().get('/store/access').set(store).expect(200)).body).toMatchObject({
      open: false,
      status: 'NONE',
      welcome: 'For shops only',
      customer: null,
    });
    // An affiliate account, which anyone may be able to make, is not a way in.
    await http()
      .put(`/admin/storefronts/${sfId}/affiliates/program`)
      .set(admin())
      .send({ enabled: true, selfRegister: true, autoApprove: true })
      .expect(200);
    const affiliate = await http()
      .post('/store/affiliate/register')
      .set(store)
      .send({ name: 'Peek', email: 'peek@example.com', phone: '9825000009', password: 'password-1', acceptTerms: true })
      .expect(201);
    expect((await http().get('/store/affiliate/products').set(as(affiliate.body.token)).expect(200)).body).toMatchObject({
      items: [],
      total: 0,
    });
  });

  it('asks the brand once, and opens only after approval', async () => {
    await http().post('/store/access/request').set(store).send(details).expect(401);
    const riya = await signIn('riya@example.com');
    await expectClosed(as(riya));
    await http().post('/store/access/request').set(as(riya)).send({ name: 'Riya', phone: 'x' }).expect(400);
    const asked = await http().post('/store/access/request').set(as(riya)).send(details).expect(200);
    expect(asked.body).toMatchObject({ open: false, status: 'PENDING' });
    await http()
      .post('/store/access/request')
      .set(as(riya))
      .send({ ...details, message: 'Two shops' })
      .expect(200);
    await expectClosed(as(riya));
    await settle();
    expect(mailTo('owner@test.local')).toHaveLength(1);
    expect(mailTo('owner@test.local')[0]!.text).toContain('Shah Jewellers');

    await http().get(`${base()}/customers`).set(admin(staff)).expect(403);
    const summary = (await http().get('/admin/store-access/summary').set(admin()).expect(200)).body;
    expect(summary.find((s: { storefrontId: string }) => s.storefrontId === sfId)).toMatchObject({ isPrivate: true, access: 1, orders: 0 });
    const list = (await http().get(`${base()}/customers?status=PENDING`).set(admin()).expect(200)).body;
    expect(list.items).toMatchObject([{ message: 'Two shops', customer: { name: 'Riya Shah', gstin: details.gstin } }]);
    const id = list.items[0].id;
    await http()
      .post(`${base(openId)}/customers/${id}/approve`)
      .set(admin())
      .send({})
      .expect(404);
    await http().post(`${base()}/customers/${id}/approve`).set(admin()).send({}).expect(200);
    await expectOpen(as(riya));
    // The sign-in belongs to this brand alone.
    expect(
      (
        await http()
          .get('/store/access')
          .set({ ...open, Authorization: `Bearer ${riya}` })
      ).body.customer,
    ).toBeNull();
    expect((await http().get('/store/config').set(as(riya))).body).toMatchObject({
      access: { open: true },
      checkout: { enabled: true, methods: [] },
    });
    await settle();
    expect(mailTo('riya@example.com').at(-1)!.subject).toBe('You can now shop at fezy');

    await http().post(`${base()}/customers/${id}/revoke`).set(admin()).expect(200);
    await expectClosed(as(riya));
    await http().post('/store/access/request').set(as(riya)).send(details).expect(409);
    await http().post(`${base()}/customers/${id}/approve`).set(admin()).send({ expiresAt: later() }).expect(200);
    await expectOpen(as(riya));
    await prisma.storeAccess.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectClosed(as(riya));
    expect((await http().get('/store/access').set(as(riya))).body.status).toBe('ENDED');
    expect((await http().post('/store/access/request').set(as(riya)).send(details).expect(200)).body.status).toBe('PENDING');
  });

  it('tells a rejected customer why', async () => {
    const token = await signIn('stranger@example.com');
    await http().post('/store/access/request').set(as(token)).send({ name: 'Stranger', phone: '9825000002' }).expect(200);
    const { items } = (await http().get(`${base()}/customers?search=stranger`).set(admin())).body;
    await http().post(`${base()}/customers/${items[0].id}/reject`).set(admin()).send({ note: 'Shops only' }).expect(200);
    await http().post(`${base()}/customers/${items[0].id}/reject`).set(admin()).send({}).expect(409);
    expect((await http().get('/store/access').set(as(token))).body).toMatchObject({ open: false, status: 'REJECTED', note: 'Shops only' });
  });

  it('can stop taking requests on the website', async () => {
    const token = await signIn('late@example.com');
    await http().put(`${base()}/settings`).set(admin()).send({ isPrivate: true, allowRequests: false }).expect(200);
    await http().post('/store/access/request').set(as(token)).send(details).expect(403);
    await http().put(`${base()}/settings`).set(admin()).send({ isPrivate: true }).expect(200);
  });

  it('opens with a link until it ends or is taken back', async () => {
    await http()
      .post(`${base()}/links`)
      .set(admin())
      .send({ label: 'Past', expiresAt: later(-HOUR) })
      .expect(400);
    const link = (await http().post(`${base()}/links`).set(admin()).send({ label: 'Mehul', expiresAt: later() }).expect(201)).body;
    const token = link.url.split('/').pop();
    expect(link.url).toBe(`https://fezy.test/access/${token}`);
    expect((await http().post('/store/access/link').set(store).send({ token }).expect(200)).body.expiresAt).toBe(link.expiresAt);
    await http().post('/store/access/link').set(open).send({ token }).expect(404);
    const h = { ...store, 'X-Store-Access': token };
    await expectOpen(h);
    expect((await http().get('/store/access').set(h)).body).toMatchObject({ open: true, via: 'link', expiresAt: link.expiresAt });
    await prisma.storeAccessLink.update({ where: { id: link.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectClosed(h);
    await http().post('/store/access/link').set(store).send({ token }).expect(404);
    const longer = await http().patch(`${base()}/links/${link.id}`).set(admin()).send({ expiresAt: later() }).expect(200);
    expect(longer.body.status).toBe('LIVE');
    await expectOpen(h);
    await http().post(`${base()}/links/${link.id}/revoke`).set(admin()).expect(200);
    await expectClosed(h);
  });

  it('signs a temporary account in with a login ID, and out with a new password', async () => {
    const make = await http().post(`${base()}/accounts`).set(admin()).send({ name: 'Mehul Traders', expiresAt: later() }).expect(201);
    const { loginId, password, access } = make.body;
    expect(loginId).toMatch(/^FEZY-\d{4}$/);
    expect(JSON.stringify(access)).not.toContain(password);
    const login = (pw: string, h = store) =>
      http().post('/store/access/login').set(h).send({ loginId: loginId.toLowerCase(), password: pw });
    await login(password, open).expect(401);
    const first = (await login(password).expect(200)).body.token;
    await expectOpen(as(first));
    const next = (await http().post(`${base()}/customers/${access.id}/password`).set(admin()).expect(200)).body.password;
    await expectClosed(as(first));
    await login(password).expect(401);
    const second = (await login(next).expect(200)).body.token;
    await expectOpen(as(second));
    await http().post(`${base()}/customers/${access.id}/approve`).set(admin()).send({ expiresAt: null }).expect(400);
    await prisma.storeAccess.update({ where: { id: access.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectClosed(as(second));
    await login(next).expect(403);
    for (let i = 0; i < 5; i++) await login('wrong').expect(401);
    await login(next).expect(429);
  });

  it('takes orders as requests, and makes the order only when accepted', async () => {
    const link = (await http().post(`${base()}/links`).set(admin()).send({ label: 'Riya', expiresAt: later() })).body;
    const h = { ...store, 'X-Store-Access': link.url.split('/').pop() };
    await http().post('/store/order-requests').set(store).send(bag()).expect(403);
    await http().post('/store/order-requests').set(open).send(bag()).expect(400);
    const checkout = { ...bag(), paymentMethod: 'COD', contact: { ...bag().contact, email: 'riya@example.com' } };
    await http().post('/store/checkout').set(h).send(checkout).expect(400);
    await http().post('/store/checkout').set(store).send(checkout).expect(403);
    await http().post('/store/order-requests').set(h).send(bag(2)).expect(400);
    await http().post('/store/order-requests').set(h).send(bag(51)).expect(409);

    const cartToken = (await http().post('/store/cart').set(h).send({ items: bag().items }).expect(200)).body.token;
    const sent = (
      await http()
        .post('/store/order-requests')
        .set(h)
        .send({ ...bag(), cartToken, note: 'Before Sunday' })
        .expect(201)
    ).body;
    expect(sent).toMatchObject({ number: 'REQ-00001', status: 'PENDING', pieces: 10, total: 1000, order: null });
    expect(await stock()).toBe(50);
    expect(await prisma.sale.count()).toBe(0);
    expect((await http().get(`/store/cart?token=${cartToken}`).set(h)).body.items).toEqual([]);
    await http().get(`/store/order-requests/${sent.token}`).set(open).expect(404);
    await settle();
    expect(mailTo('owner@test.local').at(-1)!.subject).toBe('Order request REQ-00001 from Riya Shah');

    // The customer keeps the price they saw.
    await prisma.storefrontProduct.updateMany({ where: { storefrontId: sfId }, data: { price: 500 } });
    const id = await requestId(sent.token);
    await http().post(`${base()}/orders/${id}/accept`).set(admin(staff)).send({}).expect(403);
    expect((await http().get(`${base()}/orders/${id}`).set(admin(staff)).expect(200)).body.lines).toMatchObject([{ sku: ring, stock: 50 }]);
    await http()
      .post(`${base()}/orders/${id}/accept`)
      .set(admin())
      .send({ items: [{ sku: 'NOPE', quantity: 1 }] })
      .expect(400);
    await http()
      .post(`${base()}/orders/${id}/accept`)
      .set(admin())
      .send({ items: [{ sku: ring, quantity: 0 }] })
      .expect(400);
    const both = await Promise.all(
      [1, 2].map(() =>
        http()
          .post(`${base()}/orders/${id}/accept`)
          .set(admin())
          .send({ items: [{ sku: ring, quantity: 8 }] }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock()).toBe(42);
    const sale = await prisma.sale.findFirstOrThrow({ include: { customer: true, cart: true } });
    expect(await prisma.sale.count()).toBe(1);
    expect(sale).toMatchObject({ source: 'WEBSITE', status: 'CREATED', customer: { name: 'Riya Shah', phone: '9825000001' } });
    expect(Number(sale.total)).toBe(800);
    expect(Number(sale.amountPaid)).toBe(0);
    expect(sale.cart?.token).toBe(cartToken);
    const after = (await http().get(`/store/order-requests/${sent.token}`).set(store).expect(200)).body;
    expect(after).toMatchObject({ status: 'ACCEPTED', order: { number: sale.number, token: sale.accessToken } });
    await http().get(`/store/orders/${sale.accessToken}`).set(store).expect(200);
    await prisma.storefrontProduct.updateMany({ where: { storefrontId: sfId }, data: { price: 100 } });
  });

  it('keeps a promised coupon, shrinks it with the order, and drops the cart of a rejected request', async () => {
    const coupon = await prisma.discount.create({
      data: { storefrontId: sfId, name: 'Ten off', kind: 'COUPON', code: 'TEN', type: 'PERCENT', value: 10, scope: 'ALL', usageLimit: 1 },
    });
    const { items } = (await http().get(`${base()}/customers?search=riya`).set(admin())).body;
    await http().post(`${base()}/customers/${items[0].id}/approve`).set(admin()).send({}).expect(200);
    await prisma.customerCode.deleteMany();
    const riya = await signIn('riya@example.com');
    const send = async () => {
      const cartToken = (await http().post('/store/cart').set(as(riya)).send({ items: bag().items })).body.token;
      return (
        await http()
          .post('/store/order-requests')
          .set(as(riya))
          .send({ ...bag(), code: 'TEN', cartToken })
          .expect(201)
      ).body;
    };
    const [one, two] = [await send(), await send()];
    expect(one).toMatchObject({ discountTotal: 100, total: 900, codes: ['TEN'] });
    expect((await http().get('/store/account').set(as(riya))).body.requests).toHaveLength(2);
    // Used up by someone else before the brand answers.
    await prisma.discount.update({ where: { id: coupon.id }, data: { usedCount: 1 } });
    const accepted = await http()
      .post(`${base()}/orders/${await requestId(one.token)}/accept`)
      .set(admin())
      .send({ items: [{ sku: ring, quantity: 5 }] })
      .expect(200);
    const sale = await prisma.sale.findUniqueOrThrow({ where: { id: accepted.body.sale.id }, include: { redemptions: true } });
    expect([Number(sale.total), Number(sale.redemptions[0]!.amount)]).toEqual([450, 50]);

    const id = await requestId(two.token);
    const before = await prisma.cart.count();
    await http().post(`${base()}/orders/${id}/reject`).set(admin()).send({ reply: 'Out of plating' }).expect(200);
    await http().post(`${base()}/orders/${id}/accept`).set(admin()).send({}).expect(409);
    expect(await prisma.cart.count()).toBe(before - 1);
    expect((await http().get(`/store/order-requests/${two.token}`).set(store)).body).toMatchObject({
      status: 'REJECTED',
      reply: 'Out of plating',
    });
    const mine = (await http().get('/store/account').set(as(riya))).body;
    expect(mine.requests).toMatchObject([{ number: two.number, status: 'REJECTED' }]);
    // With the one sent through a link earlier, known by the phone number.
    expect(mine.orders).toHaveLength(2);
  });

  it('fills in the messages integrations send', async () => {
    const of = async (type: EventName, payload: EventPayload) =>
      (await buildContext(prisma, { id: sfId, type, createdAt: new Date() }, payload))!;
    const { id: accessId } = await prisma.storeAccess.findFirstOrThrow({ where: { customer: { email: 'riya@example.com' } } });
    const { id: orderRequestId } = await prisma.orderRequest.findFirstOrThrow({ where: { number: 'REQ-00001' } });
    const access = await of('access.requested', { accessId });
    expect(access).toMatchObject({ storefrontId: sfId, summary: 'Access for Riya Shah', context: { access: { city: 'Surat' } } });
    const order = await of('order_request.created', { orderRequestId });
    expect(order.context).toMatchObject({
      customer: { phone: '919825000001' },
      request: { number: 'REQ-00001', pieceCount: 10, total: 1000 },
    });
  });

  it('opens to everyone again when the owner turns it off', async () => {
    await http().put(`${base()}/settings`).set(admin()).send({ isPrivate: false }).expect(200);
    await expectOpen(store);
  });
});
