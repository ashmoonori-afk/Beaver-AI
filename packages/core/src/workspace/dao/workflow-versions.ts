import { z } from 'zod';

import type { Db } from '../db.js';

export const WorkflowVersionRowSchema = z.object({
  id: z.string(),
  workflow_definition_id: z.string(),
  version: z.number().int().positive(),
  source_kind: z.enum(['workflow', 'plan', 'prd']),
  source_format: z.string(),
  source_artifact_id: z.string().nullable(),
  source_hash: z.string(),
  source_body_utf8: z.string(),
  api_version: z.string(),
  compiler_version: z.string(),
  adapter_id: z.string(),
  adapter_version: z.string(),
  normalized_draft_hash: z.string(),
  policy_snapshot_hash: z.string(),
  ir_version: z.string(),
  ir_hash: z.string(),
  ir_json: z.string(),
  created_at: z.string(),
});
export type WorkflowVersionRow = z.infer<typeof WorkflowVersionRowSchema>;

export interface InsertWorkflowVersionInput {
  id: string;
  workflow_definition_id: string;
  version: number;
  source_kind: 'workflow' | 'plan' | 'prd';
  source_format: string;
  source_artifact_id?: string | null;
  source_hash: string;
  source_body_utf8: string;
  api_version: string;
  compiler_version: string;
  adapter_id: string;
  adapter_version: string;
  normalized_draft_hash: string;
  policy_snapshot_hash: string;
  ir_version: string;
  ir_hash: string;
  ir_json: string;
  created_at: string;
}

export function insertOrGetWorkflowVersion(
  db: Db,
  input: InsertWorkflowVersionInput,
): WorkflowVersionRow {
  db.prepare(
    `INSERT OR IGNORE INTO workflow_versions (
       id, workflow_definition_id, version, source_kind, source_format,
       source_artifact_id, source_hash, source_body_utf8, api_version,
       compiler_version, adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.workflow_definition_id,
    input.version,
    input.source_kind,
    input.source_format,
    input.source_artifact_id ?? null,
    input.source_hash,
    input.source_body_utf8,
    input.api_version,
    input.compiler_version,
    input.adapter_id,
    input.adapter_version,
    input.normalized_draft_hash,
    input.policy_snapshot_hash,
    input.ir_version,
    input.ir_hash,
    input.ir_json,
    input.created_at,
  );

  const byId = getWorkflowVersion(db, input.id);
  if (byId) {
    assertSameWorkflowVersion(byId, input);
    return byId;
  }
  const byContent = db
    .prepare(
      `SELECT * FROM workflow_versions
       WHERE workflow_definition_id = ? AND source_hash = ?
         AND compiler_version = ? AND adapter_id = ? AND adapter_version = ?
         AND policy_snapshot_hash = ?`,
    )
    .get(
      input.workflow_definition_id,
      input.source_hash,
      input.compiler_version,
      input.adapter_id,
      input.adapter_version,
      input.policy_snapshot_hash,
    );
  if (!byContent) {
    throw new Error(`insertOrGetWorkflowVersion: row missing after insert (id=${input.id})`);
  }
  const parsed = WorkflowVersionRowSchema.parse(byContent);
  if (parsed.ir_hash !== input.ir_hash || parsed.ir_json !== input.ir_json) {
    throw new Error('insertOrGetWorkflowVersion: canonical content collision');
  }
  return parsed;
}

export function getWorkflowVersion(db: Db, id: string): WorkflowVersionRow | null {
  const row = db.prepare('SELECT * FROM workflow_versions WHERE id = ?').get(id);
  return row ? WorkflowVersionRowSchema.parse(row) : null;
}

export function loadWorkflowVersion(db: Db, id: string): WorkflowVersionRow {
  const row = getWorkflowVersion(db, id);
  if (!row) throw new Error(`loadWorkflowVersion: unknown workflow version '${id}'`);
  const parsedIr = JSON.parse(row.ir_json) as unknown;
  if (parsedIr === null || typeof parsedIr !== 'object' || Array.isArray(parsedIr)) {
    throw new Error(`loadWorkflowVersion: invalid IR JSON for '${id}'`);
  }
  return row;
}

function assertSameWorkflowVersion(
  row: WorkflowVersionRow,
  input: InsertWorkflowVersionInput,
): void {
  const expected = {
    workflow_definition_id: input.workflow_definition_id,
    version: input.version,
    source_kind: input.source_kind,
    source_format: input.source_format,
    source_artifact_id: input.source_artifact_id ?? null,
    source_hash: input.source_hash,
    source_body_utf8: input.source_body_utf8,
    api_version: input.api_version,
    compiler_version: input.compiler_version,
    adapter_id: input.adapter_id,
    adapter_version: input.adapter_version,
    normalized_draft_hash: input.normalized_draft_hash,
    policy_snapshot_hash: input.policy_snapshot_hash,
    ir_version: input.ir_version,
    ir_hash: input.ir_hash,
    ir_json: input.ir_json,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (row[key as keyof WorkflowVersionRow] !== value) {
      throw new Error(`insertOrGetWorkflowVersion: immutable content collision (id=${input.id})`);
    }
  }
}
