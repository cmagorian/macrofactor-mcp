// The subset of the Cloudflare D1 API this server uses, backed by better-sqlite3.

import Database from "better-sqlite3";

export interface D1Meta {
  changes: number;
  last_row_id: number;
}

export interface D1Result<T = Record<string, unknown>> {
  success: true;
  results: T[];
  meta: D1Meta;
}

// D1 stores booleans as 1/0 and rejects undefined and objects. better-sqlite3 throws on
// booleans and reads objects and arrays as parameter containers, so both are normalised here.
function toSqlite(v: unknown, i: number): unknown {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v === null || typeof v === "number" || typeof v === "string" || typeof v === "bigint") return v;
  if (v instanceof ArrayBuffer) return Buffer.from(v);
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError(`D1_TYPE_ERROR: unsupported value of type '${typeof v}' at parameter ${i + 1}`);
}

export class D1PreparedStatement {
  constructor(
    private db: Database.Database,
    private sql: string,
    private params: unknown[] = [],
  ) {}

  // Returns a new statement, so one prepared statement can be bound many times.
  bind(...values: unknown[]): D1PreparedStatement {
    return new D1PreparedStatement(this.db, this.sql, values.map(toSqlite));
  }

  // Preparation happens here, so SQL errors reject the returned promise as they do in D1.
  execute<T>(): D1Result<T> {
    const stmt = this.db.prepare(this.sql);
    if (stmt.reader) {
      const results = stmt.all(...this.params) as T[];
      return { success: true, results, meta: { changes: 0, last_row_id: 0 } };
    }
    const info = stmt.run(...this.params);
    return {
      success: true,
      results: [],
      meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.execute<T>();
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.execute<T>();
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return this.execute<T>().results[0] ?? null;
  }
}

export class D1Database {
  private db: Database.Database;

  // WAL needs shared memory, so a database on a network filesystem must use DELETE.
  constructor(path: string, journalMode: "WAL" | "DELETE" = "WAL") {
    this.db = new Database(path);
    this.db.pragma(`journal_mode = ${journalMode}`);

    // A rollback journal is only durable with a sync on every commit.
    if (journalMode === "DELETE") this.db.pragma("synchronous = FULL");
    this.db.pragma("foreign_keys = ON");
  }

  // Runs a multi-statement script. schema.sql is idempotent, so this is safe on every start.
  applySchema(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): D1PreparedStatement {
    return new D1PreparedStatement(this.db, sql);
  }

  // All statements commit together or not at all.
  async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    return this.db.transaction(() => statements.map((s) => s.execute<T>()))();
  }

  // SQLite's online backup, which stays consistent while the server keeps writing.
  async backupTo(path: string): Promise<void> {
    await this.db.backup(path);
  }

  close(): void {
    this.db.close();
  }
}
