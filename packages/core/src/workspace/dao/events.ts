// DAO for the `events` table.
//
// APPEND-ONLY at the API level. Per T4 of docs/phase-0-foundations.md
// (Sprint 0.3): the events table is immutable from the DAO's perspective —
// we expose insert + read methods only. There is intentionally NO
// updateEvent and NO deleteEvent. The TypeScript module surface enforces
// this at typecheck time; a runtime guard test in events.test.ts pins the
// contract.

import { z } from 'zod';

import type { Db } from '../db.js';

export const EventRowSchema = z.object({
  id: z.number().int(),
  run_id: z.string(),
  ts: z.string(),
  source: z.string(),
  type: z.string(),
  payload_json: z.string().nullable(),
  spec_version: z.string(),
  execution_id: z.string().nullable(),
  workflow_version_id: z.string().nullable(),
  ir_hash: z.string().nullable(),
  node_run_id: z.string().nullable(),
  attempt_id: z.string().nullable(),
  causation_event_id: z.number().int().nullable(),
});
export type EventRow = z.infer<typeof EventRowSchema>;

const WorkflowEventRowSchema = EventRowSchema.extend({
  spec_version: z.literal('beaver.event/v1'),
  execution_id: z.string(),
  workflow_version_id: z.string(),
  ir_hash: z.string(),
});
export type WorkflowEventRow = z.infer<typeof WorkflowEventRowSchema>;

export interface InsertEventInput {
  run_id: string;
  ts: string;
  source: string;
  type: string;
  payload_json?: string | null;
}

export function insertEvent(db: Db, input: InsertEventInput): EventRow {
  const run = db
    .prepare('SELECT execution_id, workflow_version_id, ir_hash FROM runs WHERE id = ?')
    .get(input.run_id) as
    | {
        execution_id: string | null;
        workflow_version_id: string | null;
        ir_hash: string | null;
      }
    | undefined;
  if (!run) throw new Error(`insertEvent: unknown run (id=${input.run_id})`);
  const result = db
    .prepare(
      `INSERT INTO events (
         run_id, ts, source, type, payload_json, spec_version,
         execution_id, workflow_version_id, ir_hash
       ) VALUES (?, ?, ?, ?, ?, 'beaver.event/legacy-v0', ?, ?, ?)`,
    )
    .run(
      input.run_id,
      input.ts,
      input.source,
      input.type,
      input.payload_json ?? null,
      run.execution_id ?? input.run_id,
      run.workflow_version_id,
      run.ir_hash,
    );
  const id = Number(result.lastInsertRowid);
  const row = getEvent(db, id);
  if (!row) throw new Error(`insertEvent: row missing after insert (id=${id})`);
  return row;
}

export interface InsertWorkflowEventRowInput {
  spec_version: 'beaver.event/v1';
  run_id: string;
  execution_id: string;
  workflow_version_id: string;
  ir_hash: string;
  node_run_id: string | null;
  attempt_id: string | null;
  causation_event_id: number | null;
  ts: string;
  source: string;
  type: string;
  payload_json: string;
}

export function insertWorkflowEventRow(
  db: Db,
  input: InsertWorkflowEventRowInput,
): WorkflowEventRow {
  const result = db
    .prepare(
      `INSERT INTO events (
         run_id, ts, source, type, payload_json, spec_version,
         execution_id, workflow_version_id, ir_hash, node_run_id,
         attempt_id, causation_event_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.run_id,
      input.ts,
      input.source,
      input.type,
      input.payload_json,
      input.spec_version,
      input.execution_id,
      input.workflow_version_id,
      input.ir_hash,
      input.node_run_id,
      input.attempt_id,
      input.causation_event_id,
    );
  const row = getEvent(db, Number(result.lastInsertRowid));
  if (!row) throw new Error('insertWorkflowEventRow: row missing after insert');
  return WorkflowEventRowSchema.parse(row);
}

export function getEvent(db: Db, id: number): EventRow | null {
  const row = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!row) return null;
  return EventRowSchema.parse(row);
}

export function listEventsByRun(db: Db, runId: string): EventRow[] {
  const rows = db.prepare('SELECT * FROM events WHERE run_id = ? ORDER BY id').all(runId);
  return rows.map((r) => EventRowSchema.parse(r));
}

/** Return events after an append-only id cursor. This is the canonical
 *  primitive for terminal `logs --follow`; callers never need to reload the
 *  full transcript or risk duplicate output between polls. */
export function listEventsSince(db: Db, runId: string, sinceId: number, limit = 5_000): EventRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE run_id = ? AND id > ?
       ORDER BY id
       LIMIT ?`,
    )
    .all(runId, sinceId, limit);
  return rows.map((row) => EventRowSchema.parse(row));
}

export function listEventsByType(db: Db, runId: string, type: string): EventRow[] {
  const rows = db
    .prepare('SELECT * FROM events WHERE run_id = ? AND type = ? ORDER BY id')
    .all(runId, type);
  return rows.map((r) => EventRowSchema.parse(r));
}
