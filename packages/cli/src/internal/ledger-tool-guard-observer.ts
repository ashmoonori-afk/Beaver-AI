import fs from 'node:fs';

import {
  closeDb,
  consumeProviderHookNonce,
  openDb,
  recordStaticProviderHookCall,
  type Db,
} from '@beaver-ai/core';

import { resolveDbPath } from '../commands/_shared.js';
import { createBundledToolGuardPayloadValidatorRegistry } from './tool-guard-schemas.js';
import type {
  ToolGuardObservation,
  ToolGuardObservationReceipt,
  ToolGuardObserver,
} from './tool-guard.js';

/** Narrow adapter: only the core attestation transaction may write a call. */
export function createLedgerToolGuardObserver(
  validatorRegistry = createBundledToolGuardPayloadValidatorRegistry(),
): ToolGuardObserver {
  return Object.freeze({
    observe: async (input: ToolGuardObservation): Promise<ToolGuardObservationReceipt> => {
      const dbPath = resolveDbPath();
      if (dbPath === ':memory:' || !fs.existsSync(dbPath)) {
        throw new Error('hook ledger is unavailable');
      }
      const db = openDb({ path: dbPath, wal: false });
      try {
        assertHookLedgerSchema(db);
        const base = {
          sessionToken: input.sessionToken,
          nativePayload: input.nativePayload,
          now: input.now,
          processId: input.processId,
          processStartMarker: input.processStartMarker,
          workspaceRealpath: input.workspaceRealpath,
          validatorRegistry,
        };
        const receipt =
          input.nonce === undefined
            ? recordStaticProviderHookCall(db, base)
            : consumeProviderHookNonce(db, { ...base, nonce: input.nonce });
        return Object.freeze({
          attestationId: receipt.attestationId,
          oneTime: receipt.oneTime,
        });
      } finally {
        closeDb(db);
      }
    },
  });
}

const REQUIRED_HOOK_TABLES = Object.freeze([
  'hook_manifests',
  'provider_hook_sessions',
  'provider_hook_nonces',
  'provider_hook_static_effect_bindings',
  'provider_hook_calls',
]);

function assertHookLedgerSchema(db: Db): void {
  const migration = db
    .prepare("SELECT 1 AS present FROM _migrations WHERE name = '010_hook_runtime'")
    .get() as { present: number } | undefined;
  if (migration?.present !== 1) throw new Error('hook ledger migration is unavailable');

  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (${REQUIRED_HOOK_TABLES.map(() => '?').join(', ')})`,
    )
    .all(...REQUIRED_HOOK_TABLES) as Array<{ name: string }>;
  const present = new Set(rows.map((row) => row.name));
  if (REQUIRED_HOOK_TABLES.some((name) => !present.has(name))) {
    throw new Error('hook ledger schema is incomplete');
  }
}
