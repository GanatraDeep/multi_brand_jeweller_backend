import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AuthUser } from '../common/decorators';
import { ImportsService } from '../imports/imports.service';
import { emailLayout, MailService } from '../mail/mail.service';
import { uploadDir } from '../media/media.service';
import { PrismaService } from '../prisma/prisma.service';
import { BackupFileError, readBackupHead, readBackupLines, writeBackupFile } from './backup-file';
import { appliedMigrations, countRows, dropUnsentMessages, listTables, readRows, replaceAllRows, withClient } from './database-copy';
import { maintenance } from './maintenance';

/** Outside the uploads folder, which is served publicly. */
export const backupDir = () => process.env.BACKUP_DIR || join(process.cwd(), 'backups');

const EXT = '.rkbackup';
const FILE_PIECE_BYTES = 768 * 1024;
const CODE_MINUTES = 10;
const MAX_CODE_ATTEMPTS = 5;
const RESEND_SECONDS = 60;
const MAX_PASSWORD_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const DOWNLOAD_LINK_MINUTES = 5;

export const RESTORE_PHRASE = 'RESTORE';
export const WIPE_PHRASE = 'DELETE EVERYTHING';

export type BackupKind = 'MANUAL' | 'SAFETY' | 'UPLOADED';

interface BackupHeader {
  createdAt: string;
  appVersion: string;
  migrations: string[];
  tables: Record<string, number>;
  includesFiles: boolean;
  files: number;
}

/** Kept beside each backup file as JSON: a restore or wipeout replaces the database, so this can't live there. */
export interface BackupInfo {
  id: string;
  kind: BackupKind;
  storedAt: string;
  storedBy: string;
  note: string | null;
  size: number;
  encrypted: boolean;
  /** Null for an uploaded, password-protected file: its contents can't be read without the password. */
  contents: Omit<BackupHeader, 'migrations'> | null;
}

export type JobKind = 'BACKUP' | 'RESTORE' | 'WIPE';
export type JobPhase = 'COUNTDOWN' | 'CHECKING' | 'BACKING_UP' | 'REPLACING' | 'DONE' | 'FAILED' | 'CANCELLED';

export interface BackupJob {
  id: string;
  kind: JobKind;
  phase: JobPhase;
  /** 0–100 within the phase. */
  percent: number;
  /** COUNTDOWN: when the work starts. */
  startsAt: string | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  backupId: string | null;
}

export interface BackupActivity {
  at: string;
  action: 'BACKUP' | 'UPLOAD' | 'DOWNLOAD' | 'DELETE' | 'RESTORE' | 'WIPE';
  outcome: 'DONE' | 'FAILED' | 'CANCELLED';
  by: string;
  detail: string;
}

const finished = (j: BackupJob) => j.finishedAt !== null;
const hash = (s: string) => createHash('sha256').update(s).digest();

@Injectable()
export class BackupService implements OnModuleInit {
  /** Time to change one's mind after confirming a wipeout. */
  static wipeDelayMs = 30_000;

  private readonly log = new Logger(BackupService.name);
  private current: { job: BackupJob; abort: AbortController } | null = null;
  private readonly wipeCodes = new Map<string, { hash: Buffer; sentAt: number; attempts: number }>();
  private readonly wrongPasswords = new Map<string, { count: number; last: number }>();
  private readonly downloadLinks = new Map<string, { id: string; expires: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly imports: ImportsService,
  ) {}

  async onModuleInit() {
    const inside = relative(resolve(uploadDir()), resolve(backupDir()));
    if (inside === '' || !(inside === '..' || inside.startsWith(`..${sep}`))) {
      throw new Error('BACKUP_DIR must not be inside UPLOAD_DIR: uploads are public');
    }
    // Leftovers of a backup or upload that was cut off by a restart.
    for (const f of await readdir(backupDir()).catch(() => [])) {
      if (f.endsWith('.part')) await rm(join(backupDir(), f), { force: true });
    }
  }

  // ───────────── Stored backups ─────────────

  private filePath(id: string) {
    return join(backupDir(), `${id}${EXT}`);
  }

  private infoPath(id: string) {
    return join(backupDir(), `${id}.json`);
  }

  private async saveInfo(info: BackupInfo) {
    const part = `${this.infoPath(info.id)}.part`;
    await writeFile(part, JSON.stringify(info), { mode: 0o600 });
    await rename(part, this.infoPath(info.id));
  }

  async overview(user: AuthUser) {
    const names = await readdir(backupDir()).catch(() => [] as string[]);
    const infos = await Promise.all(names.filter((n) => n.endsWith('.json')).map((n) => this.get(n.slice(0, -5)).catch(() => null)));
    return {
      backups: infos.filter((i) => i !== null).sort((a, b) => b.storedAt.localeCompare(a.storedAt)),
      job: this.current?.job ?? null,
      activity: await this.activity(),
      wipe: {
        phrase: WIPE_PHRASE,
        delaySeconds: Math.round(BackupService.wipeDelayMs / 1000),
        /** Where the confirmation code goes, or null when no mailbox is set up. */
        codeSentTo: (await this.mail.canSend('LOGIN_CODE')) ? user.email : null,
      },
      restorePhrase: RESTORE_PHRASE,
    };
  }

  async get(id: string): Promise<BackupInfo> {
    try {
      const info = JSON.parse(await readFile(this.infoPath(id), 'utf8')) as BackupInfo;
      await stat(this.filePath(id));
      return info;
    } catch {
      throw new NotFoundException('That backup no longer exists');
    }
  }

  async remove(user: AuthUser, id: string) {
    const info = await this.get(id);
    this.assertIdle();
    await rm(this.filePath(id), { force: true });
    await rm(this.infoPath(id), { force: true });
    await this.record(user, 'DELETE', 'DONE', `Backup from ${this.when(info)}`);
  }

  static uploadPath() {
    return join(backupDir(), `${randomUUID()}.upload.part`);
  }

  /** Takes over a file the browser uploaded, so it can be restored like any other backup. */
  async addUploaded(user: AuthUser, path: string, filename: string): Promise<BackupInfo> {
    try {
      const { size, encrypted } = await readBackupHead(path);
      const header = encrypted ? null : await this.readHeader(path);
      const id = randomUUID();
      const info: BackupInfo = {
        id,
        kind: 'UPLOADED',
        storedAt: new Date().toISOString(),
        storedBy: user.name,
        note: filename.slice(0, 200),
        size,
        encrypted,
        contents: header && this.contents(header),
      };
      await rename(path, this.filePath(id));
      await this.saveInfo(info);
      await this.record(user, 'UPLOAD', 'DONE', filename.slice(0, 200));
      return info;
    } catch (e) {
      await rm(path, { force: true });
      if (e instanceof BackupFileError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  async downloadLink(user: AuthUser, id: string) {
    const info = await this.get(id);
    const now = Date.now();
    for (const [t, l] of this.downloadLinks) if (l.expires < now) this.downloadLinks.delete(t);
    const token = randomUUID() + randomUUID();
    this.downloadLinks.set(token, { id, expires: now + DOWNLOAD_LINK_MINUTES * 60_000 });
    await this.record(user, 'DOWNLOAD', 'DONE', `Backup from ${this.when(info)}`);
    return { path: `/backups/download/${token}` };
  }

  /** The file behind a download link. Links are secret, short-lived and only handed out after a password check. */
  async openDownload(token: string) {
    const link = this.downloadLinks.get(token);
    if (!link || link.expires < Date.now()) throw new NotFoundException('This download link has expired. Ask for a new one.');
    const info = await this.get(link.id);
    // Indian time as 2026-12-23-1530.
    const stamp = new Date(info.contents?.createdAt ?? info.storedAt)
      .toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata', dateStyle: 'short', timeStyle: 'short' })
      .replace(' ', '-')
      .replace(':', '');
    return { path: this.filePath(link.id), filename: `ratnakosh-backup-${stamp}${EXT}` };
  }

  // ───────────── Jobs ─────────────

  progress(jobId: string) {
    const job = this.current?.job;
    if (job?.id !== jobId) throw new NotFoundException('That job is not running any more');
    return job;
  }

  startBackup(user: AuthUser, opts: { includeFiles: boolean; password?: string; note?: string }) {
    return this.launch(user, 'BACKUP', 'BACKING_UP', async (job, signal) => {
      job.backupId = await this.create(job, signal, user, { kind: 'MANUAL', ...opts });
      return opts.includeFiles ? 'Data and photos' : 'Data only';
    });
  }

  async startRestore(user: AuthUser, id: string, password?: string) {
    const info = await this.get(id);
    this.assertNoImports();
    return this.launch(user, 'RESTORE', 'CHECKING', async (job, signal) => {
      const path = this.filePath(id);
      const total = await this.verify(job, signal, path, password);
      maintenance.active = true;
      this.setPhase(job, 'BACKING_UP');
      // A restore never deletes photos from the server, so the safety copy only needs the data.
      job.backupId = await this.create(job, signal, user, { kind: 'SAFETY', includeFiles: false, note: 'Before a restore' });
      signal.throwIfAborted();
      this.setPhase(job, 'REPLACING');
      await this.load(job, path, password, total);
      return `Backup from ${this.when(info)}`;
    });
  }

  /** Counts down (it can be called off), backs everything up, then deletes all data and photos. */
  startWipe(user: AuthUser) {
    this.assertNoImports();
    const job = this.launch(user, 'WIPE', 'COUNTDOWN', async (job, signal) => {
      await sleep(BackupService.wipeDelayMs, undefined, { signal });
      this.assertNoImports();
      job.startsAt = null;
      maintenance.active = true;
      this.setPhase(job, 'BACKING_UP');
      job.backupId = await this.create(job, signal, user, { kind: 'SAFETY', includeFiles: true, note: 'Before the complete wipeout' });
      signal.throwIfAborted();
      this.setPhase(job, 'REPLACING');
      await withClient(async (db) => {
        // Whoever wipes keeps their sign-in; otherwise nobody could get back in.
        const { rows } = await db.query<{ row: string; columns: string[] }>(
          `SELECT to_jsonb(u)::text AS row, ARRAY(SELECT jsonb_object_keys(to_jsonb(u))) AS columns FROM "User" u WHERE id = $1`,
          [user.id],
        );
        if (!rows.length) throw new Error('Your account no longer exists');
        await replaceAllRows(db, async (insert) => {
          await insert.begin('User', rows[0].columns);
          await insert.add(rows[0].row);
        });
      });
      for (const entry of await readdir(uploadDir()).catch(() => [])) await rm(join(uploadDir(), entry), { recursive: true, force: true });
      return 'All data and photos deleted';
    });
    job.startsAt = new Date(Date.now() + BackupService.wipeDelayMs).toISOString();
    return job;
  }

  cancel(jobId: string) {
    const cur = this.current;
    if (!cur || cur.job.id !== jobId || finished(cur.job)) throw new NotFoundException('That job is not running any more');
    if (cur.job.phase === 'REPLACING') throw new ConflictException('Too late to cancel: the data is already being replaced');
    cur.abort.abort();
  }

  private launch(user: AuthUser, kind: JobKind, phase: JobPhase, run: (job: BackupJob, signal: AbortSignal) => Promise<string>) {
    this.assertIdle();
    const job: BackupJob = {
      id: randomUUID(),
      kind,
      phase,
      percent: 0,
      startsAt: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      backupId: null,
    };
    const abort = new AbortController();
    this.current = { job, abort };
    void run(job, abort.signal)
      .then(async (detail) => {
        this.setPhase(job, 'DONE');
        job.percent = 100;
        await this.record(user, kind, 'DONE', detail);
      })
      .catch(async (e: Error) => {
        const cancelled = abort.signal.aborted;
        this.setPhase(job, cancelled ? 'CANCELLED' : 'FAILED');
        if (!cancelled) {
          job.error = e.message;
          this.log.error(`${kind} ${job.id} failed: ${e.stack ?? e.message}`);
        }
        await this.record(user, kind, cancelled ? 'CANCELLED' : 'FAILED', cancelled ? 'Nothing was changed' : e.message.slice(0, 300));
      })
      .catch((e: Error) => this.log.error(`Could not write the backup activity log: ${e.message}`))
      .finally(() => {
        maintenance.active = false;
        job.finishedAt = new Date().toISOString();
      });
    return job;
  }

  private setPhase(job: BackupJob, phase: JobPhase) {
    job.phase = phase;
    job.percent = 0;
  }

  private assertIdle() {
    if (this.current && !finished(this.current.job)) throw new ConflictException('A backup, restore or wipeout is already running');
  }

  private assertNoImports() {
    if (this.imports.isRunning()) throw new ConflictException('A product import is still running. Wait for it to finish.');
  }

  // ───────────── Writing a backup ─────────────

  private async create(
    job: BackupJob,
    signal: AbortSignal,
    user: AuthUser,
    opts: { kind: BackupKind; includeFiles: boolean; password?: string; note?: string },
  ): Promise<string> {
    await mkdir(backupDir(), { recursive: true });
    const id = randomUUID();
    const part = `${this.filePath(id)}.part`;
    let header: BackupHeader | undefined;
    try {
      await withClient(async (db) => {
        // One snapshot for every table: the backup is consistent even while people keep working.
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await db.query(`SET LOCAL TIME ZONE 'UTC'`);
        const tables = await listTables(db);
        const files = opts.includeFiles ? await this.uploadedFiles() : [];
        const head: BackupHeader = {
          createdAt: new Date().toISOString(),
          appVersion: process.env.APP_VERSION ?? 'dev',
          migrations: await appliedMigrations(db),
          tables: await countRows(db, tables),
          includesFiles: opts.includeFiles,
          files: files.length,
        };
        header = head;
        const total = Object.values(head.tables).reduce((a, b) => a + b, 0) + files.length;
        let done = 0;
        const step = (n: number) => {
          done += n;
          job.percent = Math.min(99, Math.floor((done / Math.max(1, total)) * 100));
        };
        const lines = async function* () {
          yield `H${JSON.stringify(head)}\n`;
          for (const t of tables) {
            yield `T${JSON.stringify(t)}\n`;
            for await (const rows of readRows(db, t.name)) {
              yield rows.map((r) => `R${r}\n`).join('');
              step(rows.length);
            }
          }
          let saved = 0;
          for (const path of files) {
            const fh = await open(join(uploadDir(), path), 'r').catch(() => null);
            if (!fh) continue; // removed since the folder was listed
            try {
              yield `F${JSON.stringify({ path: path.split(sep).join('/') })}\n`;
              const buf = Buffer.alloc(FILE_PIECE_BYTES);
              for (;;) {
                const { bytesRead } = await fh.read(buf, 0, buf.length, null);
                if (!bytesRead) break;
                yield `D${buf.toString('base64', 0, bytesRead)}\n`;
              }
            } finally {
              await fh.close();
            }
            saved++;
            step(1);
          }
          yield `E${JSON.stringify({ tables: head.tables, files: saved })}\n`;
        };
        await writeBackupFile(part, lines(), opts.password, signal);
        await db.query('COMMIT');
      });
      await rename(part, this.filePath(id));
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
    await this.saveInfo({
      id,
      kind: opts.kind,
      storedAt: new Date().toISOString(),
      storedBy: user.name,
      note: opts.note || null,
      size: (await stat(this.filePath(id))).size,
      encrypted: !!opts.password,
      contents: this.contents(header as BackupHeader),
    });
    return id;
  }

  private async uploadedFiles() {
    const entries = await readdir(uploadDir(), { recursive: true, withFileTypes: true }).catch(() => []);
    return entries
      .filter((e) => e.isFile())
      .map((e) => relative(uploadDir(), join(e.parentPath, e.name)))
      .sort();
  }

  private contents({ migrations: _m, ...rest }: BackupHeader) {
    return rest;
  }

  // ───────────── Reading a backup ─────────────

  private async readHeader(path: string, password?: string): Promise<BackupHeader> {
    for await (const line of readBackupLines(path, password)) {
      if (line.type === 'H') return JSON.parse(line.text) as BackupHeader;
      break;
    }
    throw new BackupFileError('The backup file is damaged');
  }

  /** Reads the whole file before anything is touched: password, completeness, version, and a way to sign in afterwards. */
  private async verify(job: BackupJob, signal: AbortSignal, path: string, password?: string): Promise<number> {
    const known = new Set(await withClient(appliedMigrations));
    const counts: Record<string, number> = {};
    let header: BackupHeader | undefined;
    let end: { tables: Record<string, number>; files: number } | undefined;
    let table = '';
    let files = 0;
    let done = 0;
    let total = 0;
    let owners = 0;
    for await (const line of readBackupLines(path, password)) {
      if (done % 1000 === 0) signal.throwIfAborted();
      if (!header) {
        if (line.type !== 'H') throw new BackupFileError('The backup file is damaged');
        header = JSON.parse(line.text) as BackupHeader;
        if (header.migrations.some((m) => !known.has(m))) {
          throw new BackupFileError('This backup was made by a newer version of the software. Update this server first.');
        }
        total = Object.values(header.tables).reduce((a, b) => a + b, 0) + header.files;
      } else if (line.type === 'T') {
        table = (JSON.parse(line.text) as { name: string }).name;
        counts[table] = 0;
      } else if (line.type === 'R') {
        counts[table]++;
        done++;
        if (table === 'User') {
          const u = JSON.parse(line.text) as { isSuperAdmin?: boolean; isActive?: boolean };
          if (u.isSuperAdmin && u.isActive) owners++;
        }
      } else if (line.type === 'F') {
        this.safeUploadPath((JSON.parse(line.text) as { path: string }).path);
        files++;
        done++;
      } else if (line.type === 'E') {
        end = JSON.parse(line.text) as typeof end;
      }
      job.percent = Math.min(99, Math.floor((done / Math.max(1, total)) * 100));
    }
    const complete = end && end.files === files && Object.entries(end.tables).every(([t, n]) => counts[t] === n);
    if (!complete) throw new BackupFileError('The backup file is incomplete');
    if (!owners) throw new BackupFileError('This backup has no active super admin, so nobody could sign in after restoring it');
    return total;
  }

  private async load(job: BackupJob, path: string, password: string | undefined, total: number) {
    let done = 0;
    await withClient((db) =>
      replaceAllRows(db, async (insert) => {
        let file: { target: string; pieces: Buffer[] } | null = null;
        const saveFile = async () => {
          if (!file) return;
          // Photos have unique names, so adding them before the commit can't disturb the current data.
          await mkdir(dirname(file.target), { recursive: true });
          await writeFile(file.target, Buffer.concat(file.pieces));
          file = null;
        };
        for await (const line of readBackupLines(path, password)) {
          if (line.type === 'T') {
            const t = JSON.parse(line.text) as { name: string; columns: string[] };
            await insert.begin(t.name, t.columns);
          } else if (line.type === 'R') {
            await insert.add(line.text);
            done++;
          } else if (line.type === 'F') {
            await saveFile();
            file = { target: this.safeUploadPath((JSON.parse(line.text) as { path: string }).path), pieces: [] };
            done++;
          } else if (line.type === 'D') {
            (file as { pieces: Buffer[] } | null)?.pieces.push(Buffer.from(line.text, 'base64'));
          }
          job.percent = Math.min(99, Math.floor((done / Math.max(1, total)) * 100));
        }
        await saveFile();
        await insert.flush();
        await dropUnsentMessages(db);
      }),
    );
  }

  /** A path from a backup file, refused when it would land outside the uploads folder. */
  private safeUploadPath(path: string) {
    const root = resolve(uploadDir());
    const target = resolve(root, path);
    if (!target.startsWith(root + sep)) throw new BackupFileError('The backup file is damaged');
    return target;
  }

  // ───────────── Confirmation ─────────────

  /** Asks for the account password again; after 5 wrong tries this is locked for 15 minutes. */
  async confirmPassword(user: AuthUser, password: string) {
    const tries = this.wrongPasswords.get(user.id);
    const recent = tries && Date.now() - tries.last < LOCK_MINUTES * 60_000 ? tries.count : 0;
    if (recent >= MAX_PASSWORD_ATTEMPTS) {
      throw new HttpException(`Too many wrong passwords. Try again in ${LOCK_MINUTES} minutes.`, HttpStatus.TOO_MANY_REQUESTS);
    }
    // Counted before the slow comparison, so parallel guesses can't slip past the limit.
    this.wrongPasswords.set(user.id, { count: recent + 1, last: Date.now() });
    const { passwordHash } = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { passwordHash: true } });
    if (!(await bcrypt.compare(password, passwordHash))) throw new ForbiddenException('That password is wrong');
    this.wrongPasswords.delete(user.id);
  }

  /** Emails the code a wipeout needs. Without a mailbox there is no code, and the password and phrase decide. */
  async sendWipeCode(user: AuthUser) {
    if (!(await this.mail.canSend('LOGIN_CODE'))) return { codeSentTo: null };
    const previous = this.wipeCodes.get(user.id);
    if (previous && Date.now() - previous.sentAt < RESEND_SECONDS * 1000) {
      throw new HttpException('A code was just sent. Wait a minute before asking again.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.mail.send('LOGIN_CODE', {
      to: user.email,
      subject: `${code} confirms deleting all Ratnakosh data`,
      ...emailLayout({
        heading: 'Confirm the complete wipeout',
        lines: [
          `Hi ${user.name},`,
          'Someone signed in as you asked to delete ALL data: products, stock, orders, customers, staff and photos.',
          `Enter this code only if that was you. It works for ${CODE_MINUTES} minutes. If it was not you, change your password now.`,
        ],
        code,
      }),
    });
    this.wipeCodes.set(user.id, { hash: hash(code), sentAt: Date.now(), attempts: 0 });
    return { codeSentTo: user.email };
  }

  async confirmWipeCode(user: AuthUser, code: string | undefined) {
    if (!(await this.mail.canSend('LOGIN_CODE'))) return;
    const saved = this.wipeCodes.get(user.id);
    const usable = saved && saved.attempts < MAX_CODE_ATTEMPTS && Date.now() - saved.sentAt < CODE_MINUTES * 60_000;
    if (saved) saved.attempts++;
    if (!usable || !code || !timingSafeEqual(saved.hash, hash(code))) {
      throw new ForbiddenException('That code is wrong or has expired. Ask for a new one.');
    }
    this.wipeCodes.delete(user.id);
  }

  // ───────────── Activity ─────────────

  private get activityPath() {
    return join(backupDir(), 'activity.log');
  }

  private async record(user: AuthUser, action: BackupActivity['action'], outcome: BackupActivity['outcome'], detail: string) {
    const entry: BackupActivity = { at: new Date().toISOString(), action, outcome, by: `${user.name} (${user.email})`, detail };
    await mkdir(backupDir(), { recursive: true });
    await appendFile(this.activityPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  /** The latest entries, newest first. Kept in a file, so a wipeout can't erase the trace of itself. */
  private async activity(): Promise<BackupActivity[]> {
    const text = await readFile(this.activityPath, 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter(Boolean)
      .slice(-30)
      .reverse()
      .map((l) => JSON.parse(l) as BackupActivity);
  }

  private when(info: BackupInfo) {
    return new Date(info.contents?.createdAt ?? info.storedAt).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short',
    });
  }
}
