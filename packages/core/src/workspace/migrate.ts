// Idempotent migration runner over numbered SQL files in ./migrations.
// Each file's basename (without extension) is recorded in `_migrations`;
// already-applied files are skipped on re-run.
//
// Migrations 001-007 predate transaction ownership metadata and retain their
// historical behaviour (including 007's self-managed transaction). Starting
// with 008, every file must declare either
//   -- beaver:migration-transaction: runner
// or
//   -- beaver:migration-transaction: self
// Runner-owned SQL and its _migrations marker commit atomically.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Db } from './db.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = path.join(HERE, 'migrations');

const MIGRATIONS_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS _migrations (
    name        TEXT PRIMARY KEY,
    applied_at  TEXT NOT NULL
  );
`;

const TRANSACTION_HEADER = /^\s*--\s*beaver:migration-transaction:\s*(runner|self)\s*$/m;
const DECLARATION_REQUIRED_FROM = 8;

type TransactionOwner = 'legacy' | 'runner' | 'self';

export interface MigrateResult {
  /** Migration filenames (without extension) that this call applied. */
  applied: string[];
  /** Migration filenames that were already in `_migrations` and skipped. */
  skipped: string[];
}

export interface RunMigrationsOptions {
  /**
   * Deterministic fault boundary used by migration durability tests. It runs
   * only for runner-owned migrations, after their SQL and before the marker.
   * Throwing must roll the entire migration back.
   */
  afterRunnerSqlBeforeMarker?: (migrationName: string) => void;
}

export function runMigrations(
  db: Db,
  dir: string = DEFAULT_MIGRATIONS_DIR,
  options: RunMigrationsOptions = {},
): MigrateResult {
  db.exec(MIGRATIONS_TABLE_DDL);

  const allFiles = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const appliedRows = db.prepare('SELECT name FROM _migrations').all() as { name: string }[];
  const alreadyApplied = new Set(appliedRows.map((r) => r.name));

  const applied: string[] = [];
  const skipped: string[] = [];

  const insert = db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');

  for (const file of allFiles) {
    const name = path.basename(file, '.sql');
    if (alreadyApplied.has(name)) {
      skipped.push(name);
      continue;
    }
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const owner = transactionOwner(name, sql);
    let didApply = true;
    if (owner === 'runner') {
      didApply = applyRunnerOwnedMigration(db, name, sql, insert, options);
    } else {
      db.exec(sql);
      insert.run(name, new Date().toISOString());
    }
    alreadyApplied.add(name);
    if (didApply) applied.push(name);
    else skipped.push(name);
  }

  return { applied, skipped };
}

function transactionOwner(name: string, sql: string): TransactionOwner {
  const declared = TRANSACTION_HEADER.exec(sql)?.[1] as 'runner' | 'self' | undefined;
  const numericPrefix = Number.parseInt(name.match(/^(\d+)/)?.[1] ?? '', 10);
  if (Number.isFinite(numericPrefix) && numericPrefix >= DECLARATION_REQUIRED_FROM) {
    if (declared !== 'runner') {
      throw new Error(
        `migration ${name} must declare '-- beaver:migration-transaction: runner'; self-owned transactions are legacy-only`,
      );
    }
    return 'runner';
  }
  return declared ?? 'legacy';
}

function applyRunnerOwnedMigration(
  db: Db,
  name: string,
  sql: string,
  marker: ReturnType<Db['prepare']>,
  options: RunMigrationsOptions,
): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    const markerExists = db.prepare('SELECT 1 FROM _migrations WHERE name = ?').get(name);
    if (markerExists) {
      db.exec('COMMIT');
      return false;
    }
    db.exec(sql);
    options.afterRunnerSqlBeforeMarker?.(name);
    marker.run(name, new Date().toISOString());
    db.exec('COMMIT');
    return true;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the original migration error. A rollback error means the
      // connection itself is already unusable and cannot improve diagnostics.
    }
    throw error;
  }
}
