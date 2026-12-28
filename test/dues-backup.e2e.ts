/**
 * End-to-end tests for the dues report, dashboard figures and backup / restore / wipeout.
 * Empties the database behind TEST_DATABASE_URL; skipped when unset.
 */
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import bcrypt from 'bcryptjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSheet } from 'read-excel-file/node';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { BackupService } from '../src/backup/backup.service';
import { maintenance } from '../src/backup/maintenance';
import { MailService } from '../src/mail/mail.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RemindersService } from '../src/reminders/reminders.service';

const dbUrl = process.env.TEST_DATABASE_URL;
const PASSWORD = 'secret123';

describe.skipIf(!dbUrl)('Dues, dashboard and backups', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let token: string;
  let staffToken: string;
  let companyId: string;
  let uploads: string;
  let backups: string;
  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const daysAgo = (n: number) => new Date(Date.now() - n * 86400000);

  const waitFor = async (jobId: string, phases = ['DONE', 'FAILED', 'CANCELLED']) => {
    for (let i = 0; i < 400; i++) {
      const { body } = await http().get(`/backups/progress/${jobId}`);
      if (phases.includes(body.phase) && (body.finishedAt || !['DONE', 'FAILED', 'CANCELLED'].includes(body.phase))) return body;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('The job did not finish');
  };
  const backup = async (body: object = {}) => {
    const started = await http().post('/admin/backups').set(auth()).send(body).expect(201);
    const job = await waitFor(started.body.id);
    expect(job).toMatchObject({ phase: 'DONE', error: null });
    return job.backupId as string;
  };
  const restore = (id: string, extra: object = {}) =>
    http()
      .post(`/admin/backups/${id}/restore`)
      .set(auth())
      .send({ accountPassword: PASSWORD, confirm: 'RESTORE', ...extra });
  const fileOf = (id: string) => join(backups, `${id}.rkbackup`);
  /** Every table's rows, order-independent, to compare the database before and after. */
  const snapshot = async () => {
    const tables = await prisma.$queryRaw<{ name: string }[]>`
      SELECT tablename::text AS name FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations' ORDER BY 1`;
    const out: Record<string, string[]> = {};
    for (const t of tables) {
      const rows = await prisma.$queryRawUnsafe<{ r: string }[]>(`SELECT t::text AS r FROM "${t.name}" t ORDER BY 1`);
      out[t.name] = rows.map((x) => x.r);
    }
    return out;
  };
  const foreignKeys = () =>
    prisma.$queryRaw`SELECT conname::text AS name, conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE contype = 'f' ORDER BY 1, 2`;

  beforeAll(async () => {
    process.env.DATABASE_URL = dbUrl;
    process.env.JWT_SECRET = 'test-secret';
    process.env.MAIL_TRANSPORT = 'memory';
    uploads = process.env.UPLOAD_DIR = mkdtempSync(join(tmpdir(), 'uploads-'));
    backups = process.env.BACKUP_DIR = mkdtempSync(join(tmpdir(), 'backups-'));
    BackupService.wipeDelayMs = 150;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    setupApp(app);
    await app.init();
    prisma = app.get(PrismaService);
    const tables = await prisma.$queryRaw<{ name: string }[]>`
      SELECT tablename::text AS name FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'`;
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.name}"`).join(', ')} CASCADE`);

    const owner = await prisma.user.create({
      data: { email: 'owner@test.local', name: 'Owner', isSuperAdmin: true, passwordHash: await bcrypt.hash(PASSWORD, 4) },
    });
    const company = await prisma.company.create({ data: { name: 'Fezy Fashion', slug: 'fezy' } });
    companyId = company.id;
    await prisma.user.create({
      data: {
        email: 'staff@test.local',
        name: 'Staff',
        passwordHash: await bcrypt.hash(PASSWORD, 4),
        memberships: { create: { companyId, permissions: ['sales.read'] } },
      },
    });
    const login = async (email: string) =>
      (await http().post('/auth/login').send({ email, password: PASSWORD }).expect(200)).body.accessToken;
    token = await login('owner@test.local');
    staffToken = await login('staff@test.local');

    // Awkward content on purpose: line separators, quotes, emoji, arrays, JSON, self-references.
    const asha = await prisma.customer.create({ data: { companyId, name: 'Asha "Queen"\n\u2028 शाह 💍', phone: '9800000001' } });
    const sale = (number: string, days: number, total: number, amountPaid: number, extra: object = {}) =>
      prisma.sale.create({
        data: {
          companyId,
          number,
          source: 'ERP',
          saleDate: daysAgo(days),
          subtotal: total,
          total,
          amountPaid,
          paymentStatus: amountPaid >= total ? 'PAID' : amountPaid ? 'PARTIAL' : 'PENDING',
          createdById: owner.id,
          ...extra,
        },
      });
    await sale('SO-1', 0, 1000, 400, { customerId: asha.id });
    await sale('SO-2', 45, 500.55, 0.25, { customerId: asha.id, discountCodes: ['A,B', '{x}'] });
    await sale('SO-3', 120, 300, 0);
    await sale('SO-4', 3, 700, 700, { customerId: asha.id });
    await sale('SO-5', 3, 900, 0, { status: 'CANCELLED' });
    const supplier = await prisma.supplier.create({ data: { name: 'Rajkot Casting', phone: '9811111111' } });
    await prisma.purchase.create({
      data: {
        number: 'CPUR-1',
        supplierId: supplier.id,
        purchaseDate: daysAgo(70),
        subtotal: 2000,
        total: 2000,
        amountPaid: 500,
        createdById: owner.id,
      },
    });
    const boss = await prisma.employee.create({ data: { code: 'E1', name: 'Boss', companyId } });
    await prisma.employee.create({ data: { code: 'E0', name: 'Junior', companyId, managerId: boss.id, monthlySalary: '12345.67' } });
    await prisma.appSetting.create({ data: { key: 'x', value: { a: [1, null, 'é\u2029'] } } });
    mkdirSync(join(uploads, '2026/12'), { recursive: true });
    writeFileSync(join(uploads, '2026/12/a.webp'), Buffer.alloc(2_000_000, 7));
    writeFileSync(join(uploads, '2026/12/empty.webp'), '');
  });

  afterAll(async () => {
    await app?.close();
  });

  it('reports dues by customer and supplier with ageing', async () => {
    const { body: c } = await http().get('/admin/reports/dues/customers').set(auth()).expect(200);
    expect(c.totals).toEqual({ due: 1400.3, parties: 2, bills: 3 });
    expect(c.bands.map((b: { due: number }) => b.due)).toEqual([600, 500.3, 0, 300]);
    expect(c.items[0]).toMatchObject({ phone: '9800000001', due: 1100.3, oldestDays: 45, bands: [600, 500.3, 0, 0] });
    expect(c.items[1]).toMatchObject({ id: null, name: 'Walk-in customers', due: 300, oldestDays: 120 });

    const { body: s } = await http().get('/admin/reports/dues/suppliers').set(auth()).expect(200);
    expect(s.totals).toEqual({ due: 1500, parties: 1, bills: 1 });
    expect(s.bands[2]).toEqual({ label: '61–90 days', due: 1500, bills: 1 });
    // A central bill belongs to no single brand.
    const { body: one } = await http().get('/admin/reports/dues/suppliers').set(auth()).set('X-Company-Id', companyId).expect(200);
    expect(one.items).toEqual([]);
  });

  it('filters dues, exports them to Excel and respects permissions', async () => {
    const old = await http().get('/admin/reports/dues/customers').query({ minDays: 31 }).set(auth()).expect(200);
    expect(old.body.totals).toEqual({ due: 800.3, parties: 2, bills: 2 });
    const found = await http().get('/admin/reports/dues/customers').query({ search: 'so-3' }).set(auth()).expect(200);
    expect(found.body.totals.due).toBe(300);
    const file = await http()
      .get('/admin/reports/dues/customers')
      .query({ format: 'xlsx' })
      .set(auth())
      .buffer()
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d)).on('end', () => done(null, Buffer.concat(chunks)));
      });
    const rows = await readSheet(file.body, 1);
    expect(rows.at(-1)).toEqual(['Total', null, 3, null, 600, 500.3, 0, 300, 1400.3]);
    await http().get('/admin/reports/dues/customers').set('Authorization', `Bearer ${staffToken}`).expect(200);
    await http().get('/admin/reports/dues/suppliers').set('Authorization', `Bearer ${staffToken}`).expect(403);
  });

  it('sends payment reminders by email and WhatsApp, and on a schedule', async () => {
    const asha = await prisma.customer.findFirstOrThrow({ where: { phone: '9800000001' } });
    await prisma.customer.update({ where: { id: asha.id }, data: { email: 'asha@example.com' } });
    // No mail account yet: the email fails and says why, WhatsApp is skipped without an integration.
    const failed = await http()
      .post('/admin/reminders/send')
      .set(auth())
      .send({ customerIds: [asha.id], channels: ['EMAIL', 'WHATSAPP'] })
      .expect(200);
    expect(failed.body[0]).toMatchObject({ name: asha.name, due: 1100.3 });
    expect(failed.body[0].channels.map((c: { status: string }) => c.status)).toEqual(['FAILED', 'SKIPPED']);

    await http()
      .post('/admin/mail/accounts')
      .set(auth())
      .send({
        name: 'Accounts',
        provider: 'HOSTINGER',
        username: 'accounts@fezy.in',
        password: 'pw',
        fromName: 'Fezy',
        fromEmail: 'accounts@fezy.in',
      })
      .expect(201);
    await prisma.integration.create({
      data: { name: 'WhatsApp', isActive: true, events: ['payment.reminder'], url: 'https://wa.example.com/send' },
    });
    const before = MailService.outbox.length;
    const sent = await http()
      .post('/admin/reminders/send')
      .set(auth())
      .send({ customerIds: [asha.id], channels: ['EMAIL', 'WHATSAPP'], message: 'Dear {name}, {due} is due on {count} bills:\n{bills}' })
      .expect(200);
    expect(sent.body[0].channels).toMatchObject([
      { channel: 'EMAIL', status: 'SENT', to: 'asha@example.com' },
      { channel: 'WHATSAPP', status: 'QUEUED', to: '9800000001' },
    ]);
    const mail = MailService.outbox[before];
    expect(mail).toMatchObject({ purpose: 'INVOICES', to: 'asha@example.com' });
    expect(mail.text).toContain('₹1,100.3 is due on 2 bills');
    expect(mail.text).toContain('SO-2 · ₹500.3 · 45 days');
    const event = await prisma.integrationEvent.findFirstOrThrow({ where: { type: 'payment.reminder' } });
    expect(event.payload).toMatchObject({ customerId: asha.id, reminder: { due: 1100.3, oldestDays: 45 } });

    // The dues report shows when each customer was last reminded.
    const { body: dues } = await http().get('/admin/reports/dues/customers').set(auth()).expect(200);
    expect(dues.items[0]).toMatchObject({ reminders: 2 });
    expect(dues.items[0].lastRemindedAt).toBeTruthy();
    const { body: log } = await http().get('/admin/reminders').query({ customerId: asha.id }).set(auth()).expect(200);
    expect(log.map((r: { status: string }) => r.status).sort()).toEqual(['FAILED', 'QUEUED', 'SENT']);
    // Staff with sales access but no write permission can't send.
    await http()
      .post('/admin/reminders/send')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ customerIds: [asha.id], channels: ['EMAIL'] })
      .expect(403);

    // The schedule skips anyone reminded recently, and reminds them again once enough days pass.
    const settings = { auto: { enabled: true, everyDays: 7, minDays: 30, minAmount: 100, channels: ['EMAIL'] } };
    const saved = await http().put('/admin/reminders/settings').set(auth()).send(settings).expect(200);
    expect(saved.body.message).toContain('{name}');
    const reminders = app.get(RemindersService);
    expect(await reminders.runSchedule()).toEqual([]);
    const later = await reminders.runSchedule(new Date(Date.now() + 8 * 86400000));
    expect(later.map((r) => [r.name, r.due])).toEqual([[asha.name, 500.3]]);
    expect(await prisma.paymentReminder.count({ where: { auto: true, status: 'SENT' } })).toBe(1);
    // Leave the database as the backup tests expect it.
    await prisma.integrationDelivery.deleteMany();
    await prisma.integrationEvent.deleteMany();
    await prisma.integration.deleteMany();
    await prisma.paymentReminder.deleteMany();
    await prisma.mailAccount.deleteMany();
    await prisma.appSetting.deleteMany({ where: { key: 'paymentReminders' } });
    await prisma.customer.update({ where: { id: asha.id }, data: { email: null } });
  });

  it('gives the dashboard totals that match its chart, and the previous period', async () => {
    const { body: d } = await http().get('/admin/dashboard').query({ days: 30 }).set(auth()).expect(200);
    expect(d.sales).toMatchObject({ total: 1700, orders: 2, collected: 1100 });
    expect(d.salesByDay.reduce((t: number, x: { total: number }) => t + x.total, 0)).toBe(1700);
    expect(d.previous).toMatchObject({ sales: 500.55, orders: 1 });
    expect(d.receivable).toBeCloseTo(1400.3);
    const { body: q } = await http().get('/admin/dashboard').query({ days: 90 }).set(auth()).expect(200);
    expect(q.salesByDay.reduce((t: number, x: { purchases: number }) => t + x.purchases, 0)).toBe(2000);
    const layout = { cards: ['stock', 'sales'], panels: ['trend'], days: 90 };
    const saved = await http().put('/auth/me/preferences').set(auth()).send({ dashboard: layout }).expect(200);
    expect(saved.body.dashboard).toEqual(layout);
  });

  it('only lets a super admin near backups', async () => {
    await http().get('/admin/backups').expect(401);
    for (const [method, path] of [
      ['get', ''],
      ['post', ''],
      ['post', '/upload'],
      ['post', '/wipe'],
      ['post', '/wipe/code'],
    ] as const) {
      await http()[method](`/admin/backups${path}`).set('Authorization', `Bearer ${staffToken}`).expect(403);
    }
    expect(readdirSync(backups)).toEqual([]);
  });

  it('restores everything exactly as it was, photos included', async () => {
    const before = await snapshot();
    const keys = await foreignKeys();
    const id = await backup({ note: 'first' });

    await prisma.sale.deleteMany({ where: { number: 'SO-3' } });
    await prisma.customer.updateMany({ data: { name: 'Changed' } });
    await prisma.category.create({ data: { name: 'New', slug: 'new', skuPrefix: 'NW' } });
    writeFileSync(join(uploads, '2026/12/a.webp'), 'broken');

    const started = await restore(id).expect(201);
    const job = await waitFor(started.body.id);
    expect(job).toMatchObject({ phase: 'DONE', error: null });
    expect(maintenance.active).toBe(false);
    expect(await snapshot()).toEqual(before);
    expect(await foreignKeys()).toEqual(keys);
    expect(readFileSync(join(uploads, '2026/12/a.webp')).equals(Buffer.alloc(2_000_000, 7))).toBe(true);
    expect(readFileSync(join(uploads, '2026/12/empty.webp')).length).toBe(0);

    // The copy taken just before the restore brings the changes back.
    const { body } = await http().get('/admin/backups').set(auth()).expect(200);
    expect(body.backups.find((b: { id: string }) => b.id === job.backupId)).toMatchObject({ kind: 'SAFETY', encrypted: false });
    await waitFor((await restore(job.backupId).expect(201)).body.id);
    expect(await prisma.category.count({ where: { slug: 'new' } })).toBe(1);
    await waitFor((await restore(id).expect(201)).body.id);
  });

  it('does not send messages again that were waiting when the backup was made', async () => {
    const integration = await prisma.integration.create({ data: { name: 'WhatsApp', url: 'http://127.0.0.1:9/' } });
    const send = (status: 'QUEUED' | 'SENT') =>
      prisma.integrationDelivery.create({ data: { integrationId: integration.id, event: 'order.created', status, context: {} } });
    const [waiting, sent] = [await send('QUEUED'), await send('SENT')];
    const id = await backup({ includeFiles: false });
    expect(await waitFor((await restore(id).expect(201)).body.id)).toMatchObject({ phase: 'DONE' });
    const status = async (d: { id: string }) => (await prisma.integrationDelivery.findUniqueOrThrow({ where: { id: d.id } })).status;
    expect(await status(waiting)).toBe('CANCELLED');
    expect(await status(sent)).toBe('SENT');
    await prisma.integration.delete({ where: { id: integration.id } });
  });

  it('covers tables, columns and counters that later versions add', async () => {
    const id = await backup({ includeFiles: false });
    await prisma.$executeRawUnsafe(
      `CREATE TABLE "Later" (id SERIAL PRIMARY KEY, "customerId" uuid REFERENCES "Customer"(id), big NUMERIC(20,4))`,
    );
    try {
      const customer = await prisma.customer.findFirstOrThrow();
      await prisma.$executeRawUnsafe(`INSERT INTO "Later" ("customerId", big) VALUES ('${customer.id}', 9999999999999999.1234), (NULL, 1)`);
      const newer = await backup({ includeFiles: false });
      const before = await snapshot();
      await prisma.$executeRawUnsafe(`DELETE FROM "Later"`);
      expect(await waitFor((await restore(newer).expect(201)).body.id)).toMatchObject({ phase: 'DONE' });
      expect(await snapshot()).toEqual(before);
      const [{ next }] = await prisma.$queryRawUnsafe<{ next: number }[]>(`INSERT INTO "Later" (big) VALUES (2) RETURNING id AS next`);
      expect(next).toBe(3);
      // A backup from before the table existed leaves it empty.
      expect(await waitFor((await restore(id).expect(201)).body.id)).toMatchObject({ phase: 'DONE' });
      expect(await prisma.$queryRawUnsafe(`SELECT * FROM "Later"`)).toEqual([]);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TABLE "Later"`);
    }
  });

  it('protects a backup with a password and accepts it back as an upload', async () => {
    const before = await snapshot();
    const id = await backup({ password: 'open sesame' });
    const bytes = readFileSync(fileOf(id));
    expect(bytes.includes('owner@test.local')).toBe(false);

    await http().post(`/admin/backups/${id}/download`).set(auth()).send({ accountPassword: 'nope' }).expect(403);
    const link = await http().post(`/admin/backups/${id}/download`).set(auth()).send({ accountPassword: PASSWORD }).expect(200);
    const file = await http()
      .get(link.body.path)
      .buffer()
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d)).on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(file.headers['content-disposition']).toMatch(/ratnakosh-backup-.*\.rkbackup/);
    expect(bytes.equals(file.body)).toBe(true);
    await http().get('/backups/download/guess').expect(404);

    const up = await http().post('/admin/backups/upload').set(auth()).attach('file', file.body, 'mine.rkbackup').expect(201);
    expect(up.body).toMatchObject({ kind: 'UPLOADED', encrypted: true, contents: null, note: 'mine.rkbackup' });
    const wrong = await waitFor((await restore(up.body.id, { password: 'wrong' }).expect(201)).body.id);
    expect(wrong).toMatchObject({ phase: 'FAILED', error: expect.stringContaining('Wrong backup password') });
    await prisma.appSetting.deleteMany();
    const right = await waitFor((await restore(up.body.id, { password: 'open sesame' }).expect(201)).body.id);
    expect(right).toMatchObject({ phase: 'DONE' });
    expect(await snapshot()).toEqual(before);
  });

  it('refuses damaged, cut-off and foreign files without touching the data', async () => {
    const before = await snapshot();
    const plain = readFileSync(fileOf(await backup()));
    const sealed = readFileSync(fileOf(await backup({ password: 'open sesame' })));
    const upload = (b: Buffer) => http().post('/admin/backups/upload').set(auth()).attach('file', b, 'x.rkbackup');
    expect((await upload(Buffer.from('hello, this is not a backup at all, sorry about that')).expect(400)).body.message).toContain(
      'not a Ratnakosh',
    );

    const tampered = Buffer.from(sealed);
    tampered[Math.floor(tampered.length / 2)] ^= 1;
    for (const bad of [plain.subarray(0, plain.length - 200), sealed.subarray(0, sealed.length - 200), tampered]) {
      const up = await upload(bad).expect(201);
      const job = await waitFor((await restore(up.body.id, { password: 'open sesame' }).expect(201)).body.id);
      expect(job.phase).toBe('FAILED');
    }
    expect(await snapshot()).toEqual(before);
    expect(maintenance.active).toBe(false);
    expect(readdirSync(backups).filter((f) => f.endsWith('.part'))).toEqual([]);
  });

  it('undoes a restore that fails half way', async () => {
    const id = await backup({ includeFiles: false });
    const before = await snapshot();
    const keys = await foreignKeys();
    await prisma.$executeRawUnsafe(`ALTER TABLE "Supplier" ADD COLUMN must TEXT NOT NULL DEFAULT 'x'`);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Supplier" ALTER COLUMN must DROP DEFAULT`);
    const job = await waitFor((await restore(id).expect(201)).body.id);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Supplier" DROP COLUMN must`);
    expect(job).toMatchObject({ phase: 'FAILED', error: expect.stringContaining('Supplier') });
    expect(await snapshot()).toEqual(before);
    expect(await foreignKeys()).toEqual(keys);
  });

  it('blocks other requests while data is replaced', async () => {
    maintenance.active = true;
    try {
      await http().get('/admin/products').set(auth()).expect(503);
      await http().get('/health').expect(200);
    } finally {
      maintenance.active = false;
    }
  });

  it('wipes only after password, phrase and emailed code, and can be called off', async () => {
    const before = await snapshot();
    const wipe = (body: object) => http().post('/admin/backups/wipe').set(auth()).send(body);
    await wipe({}).expect(400);
    await wipe({ accountPassword: PASSWORD, confirm: 'delete everything' }).expect(400);
    await wipe({ accountPassword: 'nope', confirm: 'DELETE EVERYTHING' }).expect(403);

    // With a mailbox set up, a code is needed as well.
    await prisma.mailAccount.create({
      data: { name: 'M', host: 'h', username: 'u', passwordEnc: 'x', fromName: 'R', fromEmail: 'r@test.local', isDefault: true },
    });
    await wipe({ accountPassword: PASSWORD, confirm: 'DELETE EVERYTHING' }).expect(403);
    await http().post('/admin/backups/wipe/code').set(auth()).send({ accountPassword: PASSWORD }).expect(200);
    const mail = MailService.outbox.at(-1)!;
    expect(mail.to).toBe('owner@test.local');
    const code = mail.subject.slice(0, 6);
    await wipe({ accountPassword: PASSWORD, confirm: 'DELETE EVERYTHING', code: code === '000000' ? '111111' : '000000' }).expect(403);
    const started = await wipe({ accountPassword: PASSWORD, confirm: 'DELETE EVERYTHING', code }).expect(201);
    expect(started.body).toMatchObject({ kind: 'WIPE', phase: 'COUNTDOWN' });
    await http().post(`/admin/backups/job/${started.body.id}/cancel`).set(auth()).expect(204);
    expect(await waitFor(started.body.id)).toMatchObject({ phase: 'CANCELLED' });
    // The code worked once only.
    await wipe({ accountPassword: PASSWORD, confirm: 'DELETE EVERYTHING', code }).expect(403);
    await prisma.mailAccount.deleteMany();
    expect(await snapshot()).toEqual(before);
    expect(existsSync(join(uploads, '2026/12/a.webp'))).toBe(true);
  });

  it('wipes everything but the owner sign-in, and the safety backup brings it all back', async () => {
    const before = await snapshot();
    const keys = await foreignKeys();
    const started = await http()
      .post('/admin/backups/wipe')
      .set(auth())
      .send({ accountPassword: PASSWORD, confirm: 'DELETE EVERYTHING' })
      .expect(201);
    const job = await waitFor(started.body.id);
    expect(job).toMatchObject({ phase: 'DONE', error: null });

    const after = await snapshot();
    for (const [table, rows] of Object.entries(after)) expect([table, rows.length]).toEqual([table, table === 'User' ? 1 : 0]);
    expect(await foreignKeys()).toEqual(keys);
    expect(readdirSync(uploads)).toEqual([]);
    const me = await http().get('/auth/me').set(auth()).expect(200);
    expect(me.body).toMatchObject({ email: 'owner@test.local', isSuperAdmin: true, companies: [] });
    await http().get('/admin/dashboard').set(auth()).expect(200);
    const { body } = await http().get('/admin/backups').set(auth()).expect(200);
    expect(body.activity[0]).toMatchObject({ action: 'WIPE', outcome: 'DONE' });

    expect(await waitFor((await restore(job.backupId).expect(201)).body.id)).toMatchObject({ phase: 'DONE' });
    expect(await snapshot()).toEqual(before);
    expect(readFileSync(join(uploads, '2026/12/a.webp')).length).toBe(2_000_000);
  });

  it('deletes a backup and locks after repeated wrong passwords', async () => {
    const id = await backup({ includeFiles: false });
    await http().post(`/admin/backups/${id}/delete`).set(auth()).send({ accountPassword: PASSWORD }).expect(204);
    expect(existsSync(fileOf(id))).toBe(false);
    for (let i = 0; i < 5; i++) await http().post('/admin/backups/wipe/code').set(auth()).send({ accountPassword: 'x' }).expect(403);
    await http().post('/admin/backups/wipe/code').set(auth()).send({ accountPassword: PASSWORD }).expect(429);
  });
});
