// DAO for the `checkpoints` table. Owns row shape (zod), insert/get,
// and the two write paths the orchestrator needs: status-only update and
// answer-write (sets response + flips status to 'answered' atomically).
// No business logic: status semantics live in the orchestrator.
// SQL strings are inlined per repo convention.

import { z } from 'zod';

import type { Db } from '../db.js';

export const CheckpointRowSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  kind: z.string(),
  status: z.string(),
  prompt: z.string(),
  response: z.string().nullable(),
  runtime_schema_version: z.string(),
  lifecycle_state: z.enum(['OPEN', 'DECIDED', 'EXPIRED', 'CANCELLED']),
  owner_kind: z.enum(['run', 'node', 'effect']),
  owner_id: z.string(),
  node_run_id: z.string().nullable(),
  effect_id: z.string().nullable(),
  generation: z.number().int().nonnegative(),
  payload_digest: z.string(),
  payload_artifact_id: z.string().nullable(),
  prompt_hash: z.string(),
  allowed_responses_json: z.string(),
  actor_json: z.string().nullable(),
  opened_at: z.string().nullable(),
  deadline_at: z.string().nullable(),
  decided_at: z.string().nullable(),
  decision_json: z.string().nullable(),
  approved_snapshot_hash: z.string().nullable(),
  approval_grant_id: z.string().nullable(),
});
export type CheckpointRow = z.infer<typeof CheckpointRowSchema>;

export interface InsertCheckpointInput {
  id: string;
  run_id: string;
  kind: string;
  status: string;
  prompt: string;
  runtime_schema_version?: string;
  lifecycle_state?: 'OPEN' | 'DECIDED' | 'EXPIRED' | 'CANCELLED';
  owner_kind?: 'run' | 'node' | 'effect';
  owner_id?: string;
  node_run_id?: string | null;
  effect_id?: string | null;
  generation?: number;
  payload_digest?: string;
  payload_artifact_id?: string | null;
  prompt_hash?: string;
  allowed_responses_json?: string;
  opened_at?: string;
  deadline_at?: string | null;
}

export function insertCheckpoint(db: Db, input: InsertCheckpointInput): CheckpointRow {
  const ownerKind = input.owner_kind ?? 'run';
  const ownerId = input.owner_id ?? input.run_id;
  const generation = input.generation ?? nextCheckpointGeneration(db, ownerKind, ownerId);
  db.prepare(
    `INSERT INTO checkpoints (
       id, run_id, kind, status, prompt, runtime_schema_version,
       lifecycle_state, owner_kind, owner_id, node_run_id, effect_id,
       generation, payload_digest, payload_artifact_id, prompt_hash,
       allowed_responses_json, opened_at, deadline_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.run_id,
    input.kind,
    input.status,
    input.prompt,
    input.runtime_schema_version ?? 'legacy/v7',
    input.lifecycle_state ?? (input.status === 'answered' ? 'DECIDED' : 'OPEN'),
    ownerKind,
    ownerId,
    input.node_run_id ?? null,
    input.effect_id ?? null,
    generation,
    input.payload_digest ?? `legacy:${input.id}`,
    input.payload_artifact_id ?? null,
    input.prompt_hash ?? `legacy:${input.id}`,
    input.allowed_responses_json ?? JSON.stringify({ kind: 'legacy' }),
    input.opened_at ?? new Date().toISOString(),
    input.deadline_at ?? null,
  );
  const row = getCheckpoint(db, input.id);
  if (!row) throw new Error(`insertCheckpoint: row missing after insert (id=${input.id})`);
  return row;
}

export function getCheckpoint(db: Db, id: string): CheckpointRow | null {
  const row = db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id);
  if (!row) return null;
  return CheckpointRowSchema.parse(row);
}

export function answerCheckpoint(db: Db, id: string, response: string): void {
  decideCheckpoint(db, {
    id,
    response,
    decision_json: JSON.stringify({ kind: 'selection', value: response }),
    actor_json: JSON.stringify({ principalId: 'legacy-local', authenticationMethod: 'legacy' }),
    decided_at: new Date().toISOString(),
    approved_snapshot_hash: `legacy:${id}`,
  });
}

export interface DecideCheckpointInput {
  id: string;
  response: string;
  decision_json: string;
  actor_json: string;
  decided_at: string;
  approved_snapshot_hash: string;
  approval_grant_id?: string | null;
}

export function decideCheckpoint(db: Db, input: DecideCheckpointInput): CheckpointRow {
  const result = db
    .prepare(
      `UPDATE checkpoints
       SET response = ?, status = 'answered', lifecycle_state = 'DECIDED',
           decision_json = ?, actor_json = ?, decided_at = ?, approval_grant_id = ?,
           approved_snapshot_hash = ?
       WHERE id = ? AND lifecycle_state = 'OPEN' AND status = 'pending'`,
    )
    .run(
      input.response,
      input.decision_json,
      input.actor_json,
      input.decided_at,
      input.approval_grant_id ?? null,
      input.approved_snapshot_hash,
      input.id,
    );
  if (result.changes !== 1) {
    throw new Error(`answerCheckpoint: checkpoint is missing or already decided (id=${input.id})`);
  }
  const row = getCheckpoint(db, input.id);
  if (!row) throw new Error(`decideCheckpoint: row missing after update (id=${input.id})`);
  return row;
}

export function listPendingCheckpoints(db: Db, runId: string): CheckpointRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM checkpoints WHERE run_id = ? AND lifecycle_state = 'OPEN' ORDER BY rowid",
    )
    .all(runId);
  return rows.map((r) => CheckpointRowSchema.parse(r));
}

export function getCheckpointByOwnerGeneration(
  db: Db,
  input: {
    owner_kind: 'run' | 'node' | 'effect';
    owner_id: string;
    generation: number;
    kind: string;
    payload_digest: string;
  },
): CheckpointRow | null {
  const row = db
    .prepare(
      `SELECT * FROM checkpoints
       WHERE owner_kind = ? AND owner_id = ? AND generation = ?
         AND kind = ? AND payload_digest = ?`,
    )
    .get(input.owner_kind, input.owner_id, input.generation, input.kind, input.payload_digest);
  return row ? CheckpointRowSchema.parse(row) : null;
}

export function nextCheckpointGeneration(
  db: Db,
  ownerKind: 'run' | 'node' | 'effect',
  ownerId: string,
): number {
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(generation), -1) + 1 AS generation
       FROM checkpoints WHERE owner_kind = ? AND owner_id = ?`,
    )
    .get(ownerKind, ownerId) as { generation: number };
  return row.generation;
}
