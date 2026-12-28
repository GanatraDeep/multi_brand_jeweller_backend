/**
 * End-to-end tests for the books: automatic entries, vouchers, credit and debit notes, bank matching, GST and closing.
 * Empties the database behind TEST_DATABASE_URL; skipped when unset.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BooksSync } from '../src/accounting/sync.service';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { istDay } from '../src/payroll/dates';
import { PrismaService } from '../src/prisma/prisma.service';

const dbUrl = process.env.TEST_DATABASE_URL;
const today = istDay();
const shift = (n: number) => istDay(new Date(Date.now() + n * 86_400_000));

describe.skipIf(!dbUrl)('Accounting', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let token: string;
  let fezy: string;
  let yami: string;
  let ownerId: string;
  let category: string;
  let ring: string;
  let customerId: string;
  const http = () => request(app.getHttpServer());
  const auth = (t = token) => ({ Authorization: `Bearer ${t}` });
  const get = async (path: string, status = 200, t = token) =>
    (await http().get(`/admin/accounting/${path}`).set(auth(t)).expect(status)).body;
  const send = async (method: 'post' | 'put' | 'patch' | 'delete', path: string, body: object = {}, status?: number, t = token) => {
    const res = await http()[method](`/admin/accounting/${path}`).set(auth(t)).send(body);
    expect({ status: res.status, body: res.status >= 400 && !status ? res.body : undefined }).toEqual({
      status: status ?? (method === 'post' ? 201 : 200),
      body: undefined,
    });
    return res.body;
  };
  /** Closing balances by account key: debits positive. */
  const balances = async (book?: string) => {
    const setup = await get('setup');
    const keys = new Map(setup.accounts.map((a: { id: string; key: string }) => [a.id, a.key]));
    const tb = await get(`trial-balance?to=${today}${book ? `&book=${book}` : ''}`);
    expect(tb.totals.closingDebit).toBeCloseTo(tb.totals.closingCredit, 2);
    expect(tb.totals.debit).toBeCloseTo(tb.totals.credit, 2);
    return Object.fromEntries(tb.items.map((i: { accountId: string; closing: number }) => [keys.get(i.accountId), i.closing])) as Record<
      string,
      number
    >;
  };
  const account = async (key: string) => (await get('setup')).accounts.find((a: { key: string }) => a.key === key).id as string;
  const inBrand = (companyId: string) => ({ ...auth(), 'X-Company-Id': companyId });
  const sell = async (companyId: string, body: object) =>
    (await http().post('/admin/sales').set(inBrand(companyId)).send(body).expect(201)).body as { id: string; number: string };
  const invoice = async (companyId: string, saleId: string, extra: object = {}) =>
    (
      await http()
        .post('/admin/invoices')
        .set(inBrand(companyId))
        .send({ saleId, ...extra })
        .expect(201)
    ).body as { id: string; number: string };
  const product = async (name: string, costPrice: number, opening: number, extra: object = {}) =>
    (
      await http()
        .post('/admin/products')
        .set(auth())
        .send({ name, categoryId: category, costPrice, openingStock: opening ? [opening] : undefined, ...extra })
        .expect(201)
    ).body.sku as string;

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    process.env.JWT_SECRET = 'test-secret';
    process.env.MAIL_TRANSPORT = 'memory';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    setupApp(app);
    prisma = app.get(PrismaService);
    const tables = await prisma.$queryRaw<{ name: string }[]>`
      SELECT tablename::text AS name FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.name}"`).join(', ')} CASCADE`);
    await app.init();
    const passwordHash = await bcrypt.hash('secret123', 4);
    ownerId = (await prisma.user.create({ data: { email: 'owner@test.local', name: 'Owner', isSuperAdmin: true, passwordHash } })).id;
    const company = (name: string) =>
      prisma.company.create({ data: { name, slug: name.toLowerCase(), state: 'Gujarat', gstin: '24ABCDE1234F1Z5', gstRate: 3 } });
    fezy = (await company('Fezy')).id;
    yami = (await company('Yamiluxe')).id;
    await prisma.user.create({
      data: {
        email: 'acc@test.local',
        name: 'Accountant',
        passwordHash,
        memberships: { create: { companyId: fezy, permissions: ['accounting.read'] } },
      },
    });
    await prisma.user.create({
      data: {
        email: 'sales@test.local',
        name: 'Sales',
        passwordHash,
        memberships: { create: { companyId: fezy, permissions: ['sales.read'] } },
      },
    });
    token = await login('owner@test.local');
    category = (await http().post('/admin/categories').set(auth()).send({ name: 'Rings', slug: 'rings', skuPrefix: 'RG' }).expect(201)).body
      .id;
    customerId = (await prisma.customer.create({ data: { companyId: fezy, name: 'Asha', gstin: '27ABCDE1234F1Z5' } })).id;
    ring = await product('Ring', 100, 10);
  });
  const login = async (email: string) =>
    (await http().post('/auth/login').send({ email, password: 'secret123' }).expect(200)).body.accessToken as string;

  afterAll(async () => {
    await app?.close();
  });

  let saleId: string;
  it('posts stock, central bills, orders and payments by itself, balanced in every set of books', async () => {
    await http()
      .post('/admin/purchases')
      .set(auth())
      .send({ supplierName: 'Rajkot Casting', items: [{ sku: ring, quantity: 10, unitCost: 130 }], amountPaid: 500, paymentMethod: 'CASH' })
      .expect(201);
    saleId = (await sell(fezy, { customerId, items: [{ sku: ring, quantity: 4, unitPrice: 309 }], amountPaid: 1000, paymentMethod: 'UPI' }))
      .id;

    // 10 at 100 and 10 at 130 average 115.
    const central = await balances('central');
    expect(central).toMatchObject({ stock: 1840, opening: -1000, payable: -800, 'cash:central': -500, inter: 460 });
    const brand = await balances(fezy);
    expect(brand).toMatchObject({ receivable: 236, [`bank:${fezy}`]: 1000, sales: -1200, gst_unbilled: -36, cogs: 460, inter: -460 });
    const all = await balances();
    expect(all.inter ?? 0).toBe(0);

    const pl = await get(`profit-loss?book=${fezy}&from=${today}&to=${today}`);
    expect(pl).toMatchObject({ gross: { amount: 740 }, net: { amount: 740 } });
    for (const book of [fezy, 'central', '']) {
      const bs = await get(`balance-sheet?to=${today}&book=${book}`);
      expect(bs.difference).toBe(0);
    }
  });

  it('agrees with the dues report, and running again changes nothing', async () => {
    const dues = async (side: string) => (await http().get(`/admin/reports/dues/${side}`).set(auth()).expect(200)).body.totals.due;
    const all = await balances();
    expect(all.receivable).toBe(await dues('customers'));
    expect(-all.payable).toBe(await dues('suppliers'));
    const before = await prisma.journalEntry.findMany({ orderBy: { id: 'asc' } });
    await app.get(BooksSync).rebuild();
    expect(await prisma.journalEntry.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('moves tax to CGST and SGST, or IGST, when the invoice is raised', async () => {
    await invoice(fezy, saleId, { placeOfSupply: 'Maharashtra' });
    expect(await balances(fezy)).toMatchObject({ gst_out_igst: -36, sales: -1200 });
    expect((await balances(fezy)).gst_unbilled ?? 0).toBe(0);
  });

  it('raises a credit note: stock and cost come back, the due falls and the rest is refunded', async () => {
    const doc = await get(`notes/document/CREDIT/${saleId}`);
    expect(doc.lines).toMatchObject([{ left: 4, amount: 1236 }]);
    const itemId = doc.lines[0].id;
    const body = { kind: 'CREDIT', documentId: saleId, date: today, reason: 'Broken clasp', items: [{ itemId, quantity: 1 }] };
    await send('post', 'notes', { ...body, items: [{ itemId, quantity: 5 }] }, 409);
    await send('post', 'notes', { ...body, date: shift(1) }, 400);
    const note = await send('post', 'notes', body);
    expect(note).toMatchObject({ total: 309, taxableValue: 300, igst: 9, applied: 236, party: 'Asha' });
    expect(note.number).toMatch(/^CN\/\d\d-\d\d\/00001$/);

    expect(await balances(fezy)).toMatchObject({ sales_returns: 300, gst_out_igst: -27, receivable: -73, cogs: 345 });
    expect((await balances('central')).stock).toBe(1955);
    const sale = await prisma.sale.findUniqueOrThrow({ where: { id: saleId } });
    expect(sale).toMatchObject({ paymentStatus: 'PAID' });
    expect((await prisma.productVariant.findFirstOrThrow({ where: { sku: ring } })).stockQuantity).toBe(17);
    // The note is not money received.
    const daily = (await http().get('/admin/reports/daily').set(auth()).expect(200)).body;
    expect(daily.sales.receivedTotal).toBe(1000);
    await http().post(`/admin/sales/${saleId}/cancel`).set(inBrand(fezy)).send({}).expect(409);

    const [due] = await get(`refunds?book=${fezy}`);
    expect(due).toMatchObject({ saleId, amount: 73 });
    const bank = await account(`bank:${fezy}`);
    await send('post', 'refunds', { saleId, accountId: bank, amount: 74, date: today }, 409);
    await send('post', 'refunds', { saleId, accountId: bank, amount: 73, date: today });
    expect(await get(`refunds?book=${fezy}`)).toEqual([]);
    const b = await balances(fezy);
    expect(b.receivable ?? 0).toBe(0);
    expect(b[`bank:${fezy}`]).toBe(927);
  });

  it('reverses cancelled orders, with a credit note when they were invoiced', async () => {
    const before = await balances();
    const plain = await sell(yami, { items: [{ sku: ring, quantity: 2, unitPrice: 200 }], amountPaid: 100, paymentMethod: 'CASH' });
    const billed = await sell(yami, { items: [{ sku: ring, quantity: 1, unitPrice: 206 }] });
    await invoice(yami, billed.id);
    await get('overview');
    for (const s of [plain, billed])
      await http().post(`/admin/sales/${s.id}/cancel`).set(inBrand(yami)).send({ reason: 'Changed mind' }).expect(200);
    const after = await balances();
    expect(after.stock).toBe(before.stock);
    expect(after.cogs).toBe(before.cogs);
    // The ₹100 already received is owed back.
    expect(await balances(yami)).toMatchObject({ receivable: -100, [`cash:${yami}`]: 100 });
    const notes = await get(`notes?book=${yami}`);
    expect(notes.items).toMatchObject([{ isCancellation: true, total: 206, cgst: 3, sgst: 3 }]);
    expect(await get(`refunds?book=${yami}`)).toMatchObject([{ saleId: plain.id, cancelled: true, amount: 100 }]);
  });

  it('records expenses with GST, paid or unpaid, and settles them', async () => {
    const rent = await account('rent');
    const bank = await account(`bank:${fezy}`);
    const gst = { mode: 'ADDED', rate: 18, interState: false };
    const v = await send('post', 'vouchers', {
      type: 'MONEY_OUT',
      book: fezy,
      date: today,
      accountId: null,
      supplierName: 'Landlord',
      gst,
      lines: [{ accountId: rent, amount: 1000 }],
    });
    expect(v).toMatchObject({ amount: 1180, due: 1180, party: { name: 'Landlord' } });
    expect(await balances(fezy)).toMatchObject({ rent: 1000, gst_in_cgst: 90, gst_in_sgst: 90, expenses_payable: -1180 });
    await send('post', `vouchers/${v.id}/payments`, { accountId: bank, amount: 1181, date: today }, 409);
    const part = await send('post', `vouchers/${v.id}/payments`, { accountId: bank, amount: 180, date: today });
    expect(part.due).toBe(1000);
    await send('delete', `vouchers/${v.id}`, {}, 409);
    expect(await get(`vouchers?book=${fezy}&unpaid=true`)).toMatchObject({ total: 1, amount: 1000 });

    // Another brand's bank account, or central books claiming GST, are refused.
    const other = await account(`bank:${yami}`);
    const base = { type: 'MONEY_OUT', book: fezy, date: today, lines: [{ accountId: rent, amount: 10 }] };
    await send('post', 'vouchers', { ...base, accountId: other }, 400);
    await send('post', 'vouchers', { ...base, book: 'central', accountId: await account('cash:central'), gst }, 400);
  });

  it('edits and deletes entries, and keeps brands balanced through transfers', async () => {
    const [from, to, misc] = [await account(`bank:${fezy}`), await account('cash:central'), await account('misc')];
    const before = await balances();
    const v = await send('post', 'vouchers', {
      type: 'TRANSFER',
      book: fezy,
      date: today,
      accountId: from,
      toAccountId: to,
      amount: 300,
      fee: 5,
    });
    expect((await balances('central'))['cash:central']).toBe(-205);
    const all = await balances();
    expect(all.inter ?? 0).toBe(0);
    expect(all.gateway_charges).toBe(5);
    await send('put', `vouchers/${v.id}`, { type: 'TRANSFER', book: fezy, date: today, accountId: from, toAccountId: to, amount: 200 });
    expect((await balances('central'))['cash:central']).toBe(-300);
    await send('delete', `vouchers/${v.id}`);
    expect(await balances()).toEqual(before);

    const journal = (amount: number) => ({
      type: 'JOURNAL',
      book: fezy,
      date: today,
      lines: [
        { accountId: misc, amount },
        { accountId: from, amount: -50 },
      ],
    });
    await send('post', 'vouchers', journal(49), 400);
    const j = await send('post', 'vouchers', journal(50));
    await send('delete', `vouchers/${j.id}`);
    const open = { type: 'OPENING', book: yami, date: shift(-1), lines: [{ accountId: await account(`bank:${yami}`), amount: 5000 }] };
    await send('post', 'vouchers', open);
    await send('post', 'vouchers', open, 409);
    expect(await balances(yami)).toMatchObject({ [`bank:${yami}`]: 5000, opening: -5000 });
  });

  it('adds GST to a supplier bill, claims the credit and moves the cost of what is still in stock', async () => {
    const sku = await product('Chain', 0, 0);
    const bill = (
      await http()
        .post('/admin/purchases')
        .set(auth())
        .send({ supplierName: 'Mumbai Chains', items: [{ sku, quantity: 10, unitCost: 103 }] })
        .expect(201)
    ).body;
    await sell(fezy, { items: [{ sku, quantity: 5, unitPrice: 206 }] });
    const before = await balances();
    await send('put', `bills/${bill.id}/gst`, { mode: 'INCLUDED', rate: 3, interState: false }, 400);
    await send('put', `bills/${bill.id}/gst`, { mode: 'INCLUDED', rate: 3, interState: true, companyId: fezy, billNumber: 'MC-77' });
    const after = await balances();
    expect(after.gst_in_igst).toBe(30);
    // Half is still in stock and costs ₹15 less; the sold half is a ₹15 cost difference.
    expect(after.stock - before.stock).toBeCloseTo(-15, 2);
    expect((after.purchase_other ?? 0) - (before.purchase_other ?? 0)).toBeCloseTo(-15, 2);
    expect(after.payable).toBe(before.payable);

    // GST on top raises what is owed.
    const added = (
      await http()
        .post('/admin/purchases')
        .set(auth())
        .send({
          supplierName: 'Mumbai Chains',
          items: [{ sku, quantity: 10, unitCost: 100 }],
          gst: { mode: 'ADDED', rate: 3, companyId: fezy },
        })
        .expect(201)
    ).body;
    expect(Number(added.total)).toBe(1030);
    expect((await balances()).payable).toBe(after.payable - 1030);

    // Two pieces go back to the supplier at the billed ₹206.
    const doc = await get(`notes/document/DEBIT/${added.id}`);
    const note = await send('post', 'notes', {
      kind: 'DEBIT',
      documentId: added.id,
      date: today,
      reason: 'Faded',
      items: [{ itemId: doc.lines[0].id, quantity: 2 }],
    });
    expect(note).toMatchObject({ total: 206, cgst: 3, sgst: 3, applied: 206 });
    const done = await balances();
    expect(done.payable).toBe(after.payable - 824);
    expect(done.stock).toBeCloseTo(after.stock + 800, 2);
    const dues = (await http().get('/admin/reports/dues/suppliers').set(auth()).expect(200)).body.totals.due;
    expect(-done.payable).toBeCloseTo(dues, 2);
  });

  it('treats items without a stock count as a cost when bought', async () => {
    const sku = await product('Gift box', 20, 0, { trackStock: false });
    const before = await balances();
    await http()
      .post('/admin/purchases')
      .set(inBrand(yami))
      .send({ companyId: yami, items: [{ sku, quantity: 5, unitCost: 20 }] })
      .expect(201);
    const after = await balances();
    expect((after.purchase_other ?? 0) - (before.purchase_other ?? 0)).toBeCloseTo(100, 2);
    expect(after.stock).toBe(before.stock);
  });

  it('posts payroll, takes it back when the month is reopened, and posts advances', async () => {
    const employee = await prisma.employee.create({ data: { code: 'E1', name: 'Ravi', companyId: fezy, monthlySalary: 30000 } });
    await prisma.salaryAdvance.create({
      data: { employeeId: employee.id, date: new Date(today), amount: 2000, startMonth: today.slice(0, 7), method: 'CASH' },
    });
    const line = (code: string, amount: number) => ({ code, label: code, amount });
    const detail = {
      gross: 30000,
      totalDeductions: 4500,
      net: 25500,
      employerCost: 31800,
      roundOff: 0,
      earnings: [line('salary', 30000)],
      deductions: [line('pf', 1800), line('pt', 200), line('late', 500), line('advance', 2000)],
      employer: [line('pf', 1800)],
    };
    const data = { companyId: fezy, month: shift(-40).slice(0, 7), settings: {} };
    const slip = {
      employeeId: employee.id,
      month: data.month,
      number: 'E1/1',
      employee: { name: 'Ravi' },
      company: {},
      detail,
      gross: 30000,
      deductions: 4500,
      net: 25500,
      employerCost: 31800,
      paidOn: new Date(today),
      paymentMethod: 'BANK_TRANSFER' as const,
    };
    const before = await balances(fezy);
    const run = await prisma.payrollRun.create({ data: { ...data, payslips: { create: slip } } });
    const b = await balances(fezy);
    expect(b).toMatchObject({ salaries: 29500, employer_contributions: 1800, pf_payable: -3600, pt_payable: -200 });
    expect(b.salaries_payable ?? 0).toBe(0);
    expect(b.staff_advances ?? 0).toBe(0);
    expect(b[`bank:${fezy}`] - before[`bank:${fezy}`]).toBe(-25500);
    await prisma.payrollRun.delete({ where: { id: run.id } });
    const undone = await balances(fezy);
    expect(undone.salaries ?? 0).toBe(0);
    expect(undone.staff_advances).toBe(2000);
  });

  it('matches a bank statement, explains the rest and shows what is left', async () => {
    const bank = await account(`bank:${yami}`);
    const paid = await sell(yami, { items: [{ sku: ring, quantity: 1, unitPrice: 412 }], amountPaid: 412, paymentMethod: 'UPI' });
    await get('overview');
    const d = (s: string) => s.split('-').reverse().join('/');
    const csv = [
      'Date,Description,Ref No,Debit,Credit,Balance',
      `${d(shift(-1))},Opening deposit,,,5000,5000`,
      `${d(today)},UPI ASHA,,,412,5412`,
      `${d(today)},Bank charges,,12,,5400`,
    ].join('\n');
    const upload = async () =>
      (await http().post(`/admin/accounting/bank/${bank}/statement`).set(auth()).attach('file', Buffer.from(csv), 'st.csv').expect(201))
        .body;
    expect(await upload()).toMatchObject({ added: 3, matched: 2 });
    expect(await upload()).toMatchObject({ added: 0, already: 3 });
    const open = await get(`bank/${bank}`);
    expect(open).toMatchObject({
      total: 1,
      summary: { statementBalance: 5400, bookBalance: 5412, difference: 0, openBank: { count: 1, amount: -12 } },
    });
    const charges = await account('bank_charges');
    const entry = { type: 'MONEY_OUT', book: yami, date: today, accountId: bank, bankLineId: open.items[0].id };
    await send('post', 'vouchers', { ...entry, lines: [{ accountId: charges, amount: 11 }] }, 400);
    await send('post', 'vouchers', { ...entry, lines: [{ accountId: charges, amount: 12 }] });
    expect(await get(`bank/${bank}`)).toMatchObject({ total: 0, summary: { bookBalance: 5400, difference: 0 } });

    // Matches survive the books being worked out again, and can be undone and made by hand.
    await app.get(BooksSync).rebuild();
    const matched = await get(`bank/${bank}?show=matched`);
    expect(matched.total).toBe(3);
    const upi = matched.items.find((i: { amount: number }) => i.amount === 412);
    expect(upi.matches[0].narration).toContain(paid.number);
    await send('delete', `bank-lines/${upi.id}/match`);
    const again = (await get(`bank/${bank}`)).items[0];
    await send('post', `bank-lines/${upi.id}/match`, { lineIds: [again.suggestions[0].id] }, 200);
  });

  it('prepares GSTR-1 and 3B, and agrees with the ledger', async () => {
    const from = shift(-3);
    const r = await get(`gst?book=${fezy}&from=${from}&to=${today}`);
    expect(r.b2b).toMatchObject([{ gstin: '27ABCDE1234F1Z5', taxable: 1200, igst: 36, place: '27-Maharashtra' }]);
    expect(r.cdnr).toMatchObject([{ taxable: 300, igst: 9 }]);
    expect(r.outward).toMatchObject({ taxable: 900, igst: 27 });
    expect(r.hsn).toMatchObject([{ side: 'B2B', hsn: '7117', pieces: 3, taxable: 900 }]);
    // Rent 90 + 90, a central bill's IGST 30, a bill's 15 + 15 less 3 + 3 returned.
    expect(r.credit).toMatchObject({ igst: 30, cgst: 102, sgst: 102 });
    expect(r.standing.liability).toEqual({ cgst: 0, sgst: 0, igst: 27 });
    expect(r.standing.credit).toEqual({ cgst: 102, sgst: 102, igst: 30 });
    expect(r.standing).toMatchObject({ total: 0, carried: { igst: 3 } });
    expect(r.warnings.uninvoiced.count).toBe(1);
    await get(`gst?from=${from}&to=${today}`, 400);
    const y = await get(`gst?book=${yami}&from=${from}&to=${today}`);
    // A cancelled invoice and its credit note cancel out.
    expect(y.outward).toMatchObject({ taxable: 0, cgst: 0 });
    expect(y.b2cs).toMatchObject([{ place: '24-Gujarat', taxable: 0 }]);
    await send('post', 'gst/close', { book: fezy, from, to: today }, 400);
  });

  it('closes a GST period into what must be paid', async () => {
    const day = shift(-2);
    const old = await prisma.sale.create({
      data: {
        companyId: yami,
        number: 'OLD-1',
        source: 'ERP',
        saleDate: new Date(`${day}T06:00:00Z`),
        subtotal: 1030,
        total: 1030,
        createdById: ownerId,
      },
    });
    const inv = await invoice(yami, old.id);
    await prisma.invoice.update({ where: { id: inv.id }, data: { invoiceDate: new Date(`${day}T06:00:00Z`) } });
    const v = await send('post', 'gst/close', { book: yami, from: day, to: day });
    expect(v.notes).toContain('₹30 to pay');
    const b = await balances(yami);
    expect(b.gst_payable).toBe(-30);
    await send('post', 'gst/close', { book: yami, from: day, to: day }, 409);
    expect((await get(`gst?book=${yami}&from=${day}&to=${day}`)).closed).toMatchObject({ number: v.number });
    await send('delete', `vouchers/${v.id}`);
  });

  it('never changes a locked period: later changes are added as corrections', async () => {
    const day = shift(-2);
    const old = await prisma.sale.findFirstOrThrow({ where: { number: 'OLD-1' } });
    await send('put', 'lock', { book: 'all', date: day });
    const misc = await account('misc');
    const cash = await account(`cash:${yami}`);
    await send(
      'post',
      'vouchers',
      { type: 'MONEY_OUT', book: yami, date: day, accountId: cash, lines: [{ accountId: misc, amount: 5 }] },
      409,
    );
    const snapshot = () => get(`trial-balance?from=${day}&to=${day}`);
    const before = await snapshot();
    await prisma.sale.update({ where: { id: old.id }, data: { total: 2060, subtotal: 2060 } });
    await prisma.sale.create({
      data: {
        companyId: yami,
        number: 'OLD-2',
        source: 'ERP',
        saleDate: new Date(`${day}T06:00:00Z`),
        subtotal: 103,
        total: 103,
        createdById: ownerId,
      },
    });
    expect(await snapshot()).toEqual(before);
    const parts = await prisma.journalEntry.findMany({ where: { key: `sale:${old.id}` }, orderBy: { part: 'asc' } });
    expect(parts.map((p) => [p.part, p.date.toISOString().slice(0, 10)])).toEqual([
      [0, day],
      [1, shift(-1)],
    ]);
    const count = await prisma.journalEntry.count();
    await app.get(BooksSync).rebuild();
    expect(await prisma.journalEntry.count()).toBe(count);
    await prisma.sale.update({ where: { id: old.id }, data: { total: 1030, subtotal: 1030 } });
    await balances();
    expect(await prisma.journalEntry.count({ where: { key: `sale:${old.id}` } })).toBe(1);
    await send('put', 'lock', { book: 'all', date: null });
  });

  it('closes and reopens a finished year', async () => {
    const start = Number(today.slice(0, 4)) - (today.slice(5, 7) < '04' ? 1 : 0);
    await send('post', 'years/close', { book: 'all', year: start }, 400);
    const past = `${start}-01-10`;
    await send('post', 'vouchers', {
      type: 'MONEY_IN',
      book: fezy,
      date: past,
      accountId: await account(`cash:${fezy}`),
      lines: [{ accountId: await account('other_income'), amount: 700 }],
    });
    const bs = await get(`balance-sheet?book=${fezy}&to=${today}`);
    expect(bs.equity.rows.find((r: { name: string }) => r.name === 'Profit from earlier years').amount).toBe(700);
    const years = await send('post', 'years/close', { book: 'all', year: start - 1 }, 200);
    const closed = years.find((y: { year: number }) => y.year === start - 1);
    expect(closed.books[0]).toMatchObject({ lockedThrough: `${start}-03-31`, closed: { figures: { profit: 700 } } });
    await send('put', 'lock', { book: 'all', date: null }, 409);
    await send('post', 'years/reopen', { book: 'all', year: start - 1 }, 200);
    expect((await get('setup')).books.every((b: { lockedThrough: string | null }) => !b.lockedThrough)).toBe(true);
  });

  it('sends payments to the chosen account, from now on or for the past too', async () => {
    const card = await send('post', 'accounts', { name: 'HDFC current', group: 'MONEY', book: yami });
    const bank = await account(`bank:${yami}`);
    const before = (await balances(yami))[`bank:${yami}`];
    await send('put', `books/${yami}/methods`, { methods: { CARD: card.id } });
    await send('delete', `accounts/${card.id}`, {}, 409);
    await sell(yami, { items: [{ sku: ring, quantity: 1, unitPrice: 100 }], amountPaid: 100, paymentMethod: 'CARD' });
    const ledger = async (id: string) => (await get(`ledger?accountId=${id}&from=2020-01-01`)).closing;
    expect([await ledger(card.id), await ledger(bank)]).toEqual([100, before]);
    await send('put', `books/${yami}/methods`, { methods: { UPI: card.id }, applyToPast: true });
    expect([await ledger(card.id), await ledger(bank)]).toEqual([512, before - 412]);
  });

  it('keeps people to the books they may see', async () => {
    const acc = await login('acc@test.local');
    const setup = await get('setup', 200, acc);
    expect(setup.books.map((b: { key: string; canWrite: boolean }) => [b.key, b.canWrite])).toEqual([
      [fezy, false],
      ['central', false],
    ]);
    await get(`profit-loss?book=${yami}`, 404, acc);
    await get(`ledger?accountId=${await account(`bank:${yami}`)}&book=${yami}`, 404, acc);
    await get(`bank/${await account(`bank:${yami}`)}`, 404, acc);
    await send('post', 'vouchers', { type: 'JOURNAL', book: fezy, date: today, lines: [] }, 403, acc);
    await get('overview', 403, await login('sales@test.local'));
  });

  it('downloads every report as Excel and answers the lists', async () => {
    for (const path of [
      'profit-loss',
      'balance-sheet',
      'trial-balance',
      'day-book',
      `gst?book=${fezy}`,
      `ledger?accountId=${await account('sales')}`,
    ]) {
      const res = await http()
        .get(`/admin/accounting/${path}${path.includes('?') ? '&' : '?'}format=xlsx`)
        .set(auth())
        .buffer()
        .parse((r, done) => {
          const parts: Buffer[] = [];
          r.on('data', (c: Buffer) => parts.push(c));
          r.on('end', () => done(null, Buffer.concat(parts)));
        });
      expect([path, res.status, (res.body as Buffer).subarray(0, 2).toString()]).toEqual([path, 200, 'PK']);
    }
    const day = await get(`day-book?from=2020-01-01&search=Rajkot`);
    expect(day.items[0].lines.length).toBeGreaterThan(1);
    expect(await get(`balances?type=CUSTOMER&book=${fezy}`)).toEqual([]);
    expect((await get('parties?type=SUPPLIER&search=landlord')).length).toBe(1);
    expect((await get(`bills?from=${shift(-3)}&to=${today}`)).length).toBeGreaterThan(2);
    expect(await get('overview')).toMatchObject({ attention: { suspense: 0 } });
  });
});
