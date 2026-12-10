// Dated, verified copies of the database.

import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

import type { D1Database } from "./d1";

const BACKUP_NAME = /^macrofactor-\d{8}T\d{6}Z\.db$/;

// Returns the new file's name. Old copies are pruned only after the new one passes its check.
export async function backupDatabase(db: D1Database, dir: string, keep: number): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const name = `macrofactor-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}.db`;
  const partial = join(dir, `${name}.partial`);

  try {
    await db.backupTo(partial);
    const copy = new Database(partial);
    try {
      // A single self-contained file, with no WAL beside it.
      copy.pragma("journal_mode = DELETE");
      if (copy.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("backup failed its integrity check");
    } finally {
      copy.close();
    }
    renameSync(partial, join(dir, name));
  } finally {
    rmSync(partial, { force: true });
  }

  const copies = readdirSync(dir).filter((f) => BACKUP_NAME.test(f)).sort();
  for (const old of copies.slice(0, -keep)) rmSync(join(dir, old));
  return name;
}
