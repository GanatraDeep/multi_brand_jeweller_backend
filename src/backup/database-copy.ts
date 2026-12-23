import { Client, escapeIdentifier } from 'pg';

/**
 * Generic whole-database copy. Tables, columns and foreign keys are read from PostgreSQL's catalogue,
 * so tables added by later migrations are covered without touching this file.
 */

/** Prisma's own bookkeeping describes the schema, not the data: never copied, never emptied. */
const MIGRATIONS_TABLE = '_prisma_migrations';
const FETCH_ROWS = 1000;
const INSERT_ROWS = 500;
const INSERT_BYTES = 4 * 1024 * 1024;

export async function withClient<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  // A dropped connection also rejects the running query; without a listener it would crash the process.
  db.on('error', () => {});
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end().catch(() => {});
  }
}

export interface TableInfo {
  name: string;
  columns: string[];
}

export async function listTables(db: Client): Promise<TableInfo[]> {
  const { rows } = await db.query<TableInfo>(
    `SELECT c.relname AS name, array_agg(a.attname::text ORDER BY a.attnum) AS columns
     FROM pg_class c
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
     WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND c.relname <> $1
     GROUP BY c.relname ORDER BY c.relname`,
    [MIGRATIONS_TABLE],
  );
  return rows;
}

export async function appliedMigrations(db: Client): Promise<string[]> {
  const { rows } = await db.query<{ migration_name: string }>(
    `SELECT migration_name FROM ${escapeIdentifier(MIGRATIONS_TABLE)} WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`,
  );
  return rows.map((r) => r.migration_name);
}

export async function countRows(db: Client, tables: TableInfo[]) {
  const counts: Record<string, number> = {};
  for (const t of tables) {
    const { rows } = await db.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${escapeIdentifier(t.name)}`);
    counts[t.name] = Number(rows[0].n);
  }
  return counts;
}

/** Every row of a table as JSON text, a batch at a time. Must run inside a transaction. */
export async function* readRows(db: Client, table: string): AsyncGenerator<string[]> {
  await db.query(`DECLARE backup_rows NO SCROLL CURSOR FOR SELECT to_jsonb(t)::text AS row FROM ${escapeIdentifier(table)} t`);
  for (;;) {
    const { rows } = await db.query<{ row: string }>(`FETCH ${FETCH_ROWS} FROM backup_rows`);
    if (!rows.length) break;
    yield rows.map((r) => r.row);
  }
  await db.query('CLOSE backup_rows');
}

/** Inserts JSON rows in batches. Columns the table no longer has are ignored; new ones get their default. */
export class RowInserter {
  private table?: TableInfo;
  private rows: string[] = [];
  private bytes = 0;

  constructor(
    private readonly db: Client,
    private readonly tables: Map<string, TableInfo>,
  ) {}

  /** Starts a table; rows of a table this version doesn't have are skipped. */
  async begin(name: string, columns: string[]) {
    await this.flush();
    const current = this.tables.get(name);
    this.table = current && { name, columns: current.columns.filter((c) => columns.includes(c)) };
  }

  async add(row: string) {
    if (!this.table) return;
    this.rows.push(row);
    this.bytes += row.length;
    if (this.rows.length >= INSERT_ROWS || this.bytes >= INSERT_BYTES) await this.flush();
  }

  async flush() {
    if (!this.table || !this.rows.length) return;
    const name = escapeIdentifier(this.table.name);
    const columns = this.table.columns.map((c) => escapeIdentifier(c)).join(', ');
    try {
      await this.db.query(
        `INSERT INTO ${name} (${columns}) OVERRIDING SYSTEM VALUE
         SELECT ${columns} FROM jsonb_populate_recordset(NULL::${name}, $1::jsonb)`,
        [`[${this.rows.join(',')}]`],
      );
    } catch (e) {
      throw new Error(`Could not load ${this.table.name}: ${(e as Error).message}`);
    }
    this.rows = [];
    this.bytes = 0;
  }
}

/**
 * Empties every table and fills them again with `load`, all in one transaction: either everything is
 * replaced or nothing changes. Foreign keys are dropped meanwhile, so load order and self-references
 * don't matter, and re-created before the commit, which makes PostgreSQL check every reference.
 */
export async function replaceAllRows(db: Client, load: (insert: RowInserter) => Promise<void>) {
  await db.query('BEGIN');
  try {
    await db.query(`SET LOCAL lock_timeout = '30s'`);
    const tables = await listTables(db);
    const names = tables.map((t) => escapeIdentifier(t.name)).join(', ');
    if (!names) throw new Error('The database has no tables');
    await db.query(`LOCK TABLE ${names} IN ACCESS EXCLUSIVE MODE`);
    const { rows: keys } = await db.query<{ table: string; name: string; definition: string }>(
      `SELECT conrelid::regclass::text AS table, conname AS name, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace`,
    );
    for (const k of keys) await db.query(`ALTER TABLE ${k.table} DROP CONSTRAINT ${escapeIdentifier(k.name)}`);
    await db.query(`TRUNCATE ${names} RESTART IDENTITY`);

    const inserter = new RowInserter(db, new Map(tables.map((t) => [t.name, t])));
    await load(inserter);
    await inserter.flush();

    for (const k of keys) await db.query(`ALTER TABLE ${k.table} ADD CONSTRAINT ${escapeIdentifier(k.name)} ${k.definition}`);
    await resetSequences(db, tables);
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  }
}

/**
 * Messages that were still waiting when a backup was made are old news once it is restored, and may have gone
 * out since. They are closed instead of sent; staff can send one again from the delivery log.
 */
export async function dropUnsentMessages(db: Client) {
  await db.query(`DELETE FROM "IntegrationEvent"`);
  await db.query(
    `UPDATE "IntegrationDelivery" SET "status" = 'CANCELLED', "finishedAt" = now(), "error" = 'Not sent: it was waiting when this backup was made.'
     WHERE "status" IN ('QUEUED', 'RETRYING', 'SENDING')`,
  );
}

/** Auto-increment columns continue after the highest loaded value. */
async function resetSequences(db: Client, tables: TableInfo[]) {
  const { rows } = await db.query<{ table: string; column: string; sequence: string }>(
    `SELECT c.relname AS table, a.attname AS column, pg_get_serial_sequence(quote_ident(c.relname), a.attname) AS sequence
     FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1)
       AND pg_get_serial_sequence(quote_ident(c.relname), a.attname) IS NOT NULL`,
    [tables.map((t) => t.name)],
  );
  for (const s of rows) {
    const column = escapeIdentifier(s.column);
    await db.query(
      `SELECT setval($1::regclass, COALESCE(MAX(${column}), 1)::bigint, MAX(${column}) IS NOT NULL) FROM ${escapeIdentifier(s.table)}`,
      [s.sequence],
    );
  }
}
