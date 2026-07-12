// DAO for the `runs` table. Owns row shape (zod), insert/get/list/status-update.
// No business logic: status transitions and cost accounting live elsewhere.
// SQL strings are inlined per repo convention.

import { z } from 'zod';

import type { Db } from '../db.js';

export const RunRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  goal: z.string(),
  status: z.string(),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  spent_usd: z.number(),
  execution_id: z.string().nullable(),
  workflow_version_id: z.string().nullable(),
  ir_hash: z.string().nullable(),
  runtime_schema_version: z.string().nullable(),
  parent_run_id: z.string().nullable(),
  fork_node_key: z.string().nullable(),
  lease_owner: z.string().nullable(),
  lease_epoch: z.number().int(),
  lease_expires_at: z.string().nullable(),
  cancellation_requested_at: z.string().nullable(),
  cancellation_requested_by: z.string().nullable(),
  cancellation_reason: z.string().nullable(),
});
export type RunRow = z.infer<typeof RunRowSchema>;

export interface InsertRunInput {
  id: string;
  project_id: string;
  goal: string;
  status: string;
  started_at: string;
}

export function insertRun(db: Db, input: InsertRunInput): RunRow {
  db.prepare(
    `INSERT INTO runs (id, project_id, goal, status, started_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.id, input.project_id, input.goal, input.status, input.started_at);
  const row = getRun(db, input.id);
  if (!row) throw new Error(`insertRun: row missing after insert (id=${input.id})`);
  return row;
}

export function getRun(db: Db, id: string): RunRow | null {
  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  if (!row) return null;
  return RunRowSchema.parse(row);
}

export interface RunRuntimeIdentity {
  executionId: string;
  workflowVersionId: string;
  irHash: string;
}

export function getRunRuntimeIdentity(db: Db, id: string): RunRuntimeIdentity | null {
  const run = getRun(db, id);
  if (
    !run ||
    run.runtime_schema_version !== 'beaver.runtime/v1' ||
    !run.execution_id ||
    !run.workflow_version_id ||
    !run.ir_hash
  ) {
    return null;
  }
  return {
    executionId: run.execution_id,
    workflowVersionId: run.workflow_version_id,
    irHash: run.ir_hash,
  };
}

export function updateRunStatus(db: Db, id: string, status: string): void {
  const terminal = status === 'COMPLETED' || status === 'FAILED' || status === 'ABORTED';
  db.prepare('UPDATE runs SET status = ?, ended_at = ? WHERE id = ?').run(
    status,
    terminal ? new Date().toISOString() : null,
    id,
  );
}

export function listRunsByProject(db: Db, projectId: string): RunRow[] {
  const rows = db
    .prepare('SELECT * FROM runs WHERE project_id = ? ORDER BY started_at')
    .all(projectId);
  return rows.map((r) => RunRowSchema.parse(r));
}
