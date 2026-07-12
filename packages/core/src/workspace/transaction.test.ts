import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb, type Db } from './db.js';
import { withTransaction } from './transaction.js';

let db: Db;

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  db.exec('CREATE TABLE values_for_test (value TEXT NOT NULL)');
});

afterEach(() => closeDb(db));

function values(): string[] {
  return (
    db.prepare('SELECT value FROM values_for_test ORDER BY rowid').all() as Array<{
      value: string;
    }>
  ).map((row) => row.value);
}

describe('withTransaction', () => {
  it('commits a successful unit of work', () => {
    withTransaction(db, () => {
      db.prepare('INSERT INTO values_for_test (value) VALUES (?)').run('committed');
    });
    expect(values()).toEqual(['committed']);
  });

  it('rolls every write back when work throws', () => {
    expect(() =>
      withTransaction(db, () => {
        db.prepare('INSERT INTO values_for_test (value) VALUES (?)').run('rolled-back');
        throw new Error('fault');
      }),
    ).toThrow('fault');
    expect(values()).toEqual([]);
  });

  it('composes with an outer transaction', () => {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO values_for_test (value) VALUES (?)').run('outer');
    withTransaction(db, () => {
      db.prepare('INSERT INTO values_for_test (value) VALUES (?)').run('inner');
    });
    expect(values()).toEqual(['outer', 'inner']);
    db.exec('ROLLBACK');
    expect(values()).toEqual([]);
  });

  it('rejects asynchronous callbacks and rolls their synchronous writes back', () => {
    expect(() =>
      withTransaction(db, () => {
        db.prepare('INSERT INTO values_for_test (value) VALUES (?)').run('async');
        return Promise.resolve('not-supported');
      }),
    ).toThrow(/asynchronous work/);
    expect(values()).toEqual([]);
  });
});
