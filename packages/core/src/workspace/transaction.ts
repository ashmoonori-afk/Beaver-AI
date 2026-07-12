import type { Db } from './db.js';

let savepointSequence = 0;

/**
 * Execute a synchronous unit of work atomically.
 *
 * SAVEPOINT is deliberately used instead of BEGIN so domain operations remain
 * composable when a higher-level scheduler transaction already exists. SQLite
 * releases the outermost savepoint as a commit and rolls nested savepoints back
 * without disturbing their caller's transaction.
 */
export function withTransaction<T>(db: Db, work: () => T): T {
  const savepoint = `beaver_tx_${++savepointSequence}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const result = work();
    if (result instanceof Promise) {
      throw new Error('withTransaction: asynchronous work is not supported');
    }
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    } finally {
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    }
    throw error;
  }
}
