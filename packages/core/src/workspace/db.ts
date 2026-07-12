// Thin wrapper around node:sqlite (DatabaseSync).
// Exposes openDb() that returns a ready-to-use connection with WAL +
// foreign keys on. Callers (DAOs, migration runner) own the lifetime;
// closeDb is a tiny convenience.

import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

export interface OpenDbOptions {
  /** File path or ':memory:'. */
  path: string;
  /**
   * Set WAL journal mode. Defaults to true. WAL is a no-op on `:memory:`
   * databases (sqlite reports `memory` regardless), so callers that want a
   * durable WAL test must pass a real file path.
   */
  wal?: boolean;
  /** SQLite lock wait before returning SQLITE_BUSY. Defaults to 5 seconds. */
  busyTimeoutMs?: number;
}

export function openDb({ path, wal = true, busyTimeoutMs = 5_000 }: OpenDbOptions): Db {
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new Error('openDb: busyTimeoutMs must be a non-negative integer');
  }
  const db = new DatabaseSync(path);
  // Foreign keys must be enabled per-connection in sqlite.
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  if (wal) db.exec('PRAGMA journal_mode = WAL');
  return db;
}

export function closeDb(db: Db): void {
  db.close();
}

/** Returns the current journal_mode pragma (lower-case, e.g. 'wal'). */
export function journalMode(db: Db): string {
  const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
  return row.journal_mode;
}
