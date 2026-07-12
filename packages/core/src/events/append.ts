import type { Db } from '../workspace/db.js';
import {
  insertWorkflowEventRow,
  type EventRow,
  type WorkflowEventRow,
} from '../workspace/dao/events.js';
import { withTransaction } from '../workspace/transaction.js';

import {
  parseWorkflowEventEnvelope,
  StoredWorkflowEventPayloadSchema,
  WorkflowEventInputSchema,
  type WorkflowEventEnvelope,
  type WorkflowEventInput,
} from './schema.js';

export interface AppendWorkflowEventOptions {
  /** Projection writes execute in the same SQLite transaction as the event. */
  project: (event: WorkflowEventEnvelope, db: Db) => void;
}

export function workflowEventFromRow(row: EventRow): WorkflowEventEnvelope {
  const workflowRow = row as WorkflowEventRow;
  if (
    workflowRow.spec_version !== 'beaver.event/v1' ||
    workflowRow.execution_id === null ||
    workflowRow.workflow_version_id === null ||
    workflowRow.ir_hash === null
  ) {
    throw new Error(`workflowEventFromRow: event ${row.id} is not a complete v1 event`);
  }
  let stored: unknown;
  try {
    stored = JSON.parse(workflowRow.payload_json ?? 'null') as unknown;
  } catch {
    throw new Error(`workflowEventFromRow: malformed payload for event ${row.id}`);
  }
  const parsedStored = StoredWorkflowEventPayloadSchema.parse(stored);
  return parseWorkflowEventEnvelope({
    specVersion: workflowRow.spec_version,
    id: workflowRow.id,
    type: workflowRow.type,
    occurredAt: workflowRow.ts,
    executionId: workflowRow.execution_id,
    runId: workflowRow.run_id,
    workflowVersionId: workflowRow.workflow_version_id,
    irHash: workflowRow.ir_hash,
    node: parsedStored.node,
    correlation: parsedStored.correlation,
    source: workflowRow.source,
    payload: parsedStored.payload,
  });
}

export function appendWorkflowEvent(
  db: Db,
  input: WorkflowEventInput,
  options: AppendWorkflowEventOptions,
): WorkflowEventEnvelope {
  const parsed = WorkflowEventInputSchema.parse(input);
  const occurredAt = parsed.occurredAt ?? new Date().toISOString();

  return withTransaction(db, () => {
    const run = db
      .prepare(
        `SELECT execution_id, workflow_version_id, ir_hash, runtime_schema_version
         FROM runs WHERE id = ?`,
      )
      .get(parsed.runId) as
      | {
          execution_id: string | null;
          workflow_version_id: string | null;
          ir_hash: string | null;
          runtime_schema_version: string | null;
        }
      | undefined;
    if (
      !run ||
      run.runtime_schema_version !== 'beaver.runtime/v1' ||
      run.execution_id !== parsed.executionId ||
      run.workflow_version_id !== parsed.workflowVersionId ||
      run.ir_hash !== parsed.irHash
    ) {
      throw new Error(`appendWorkflowEvent: runtime identity mismatch for run '${parsed.runId}'`);
    }
    if (parsed.node) {
      const nodeRun = db
        .prepare(
          `SELECT run_id, workflow_version_id, node_key
           FROM node_runs WHERE id = ?`,
        )
        .get(parsed.node.nodeRunId) as
        | { run_id: string; workflow_version_id: string; node_key: string }
        | undefined;
      if (
        !nodeRun ||
        nodeRun.run_id !== parsed.runId ||
        nodeRun.workflow_version_id !== parsed.workflowVersionId ||
        nodeRun.node_key !== parsed.node.logicalKey
      ) {
        throw new Error(
          `appendWorkflowEvent: node identity mismatch for node '${parsed.node.nodeRunId}'`,
        );
      }
      if (parsed.node.attemptId) {
        const attempt = db
          .prepare('SELECT node_run_id, ordinal FROM node_attempts WHERE id = ?')
          .get(parsed.node.attemptId) as { node_run_id: string; ordinal: number } | undefined;
        if (
          !attempt ||
          attempt.node_run_id !== parsed.node.nodeRunId ||
          (parsed.node.ordinal !== undefined && attempt.ordinal !== parsed.node.ordinal)
        ) {
          throw new Error(
            `appendWorkflowEvent: attempt identity mismatch for attempt '${parsed.node.attemptId}'`,
          );
        }
      }
    }
    if (parsed.correlation.causationEventId !== undefined) {
      const cause = db
        .prepare(
          `SELECT run_id, execution_id, workflow_version_id
           FROM events WHERE id = ?`,
        )
        .get(parsed.correlation.causationEventId) as
        | { run_id: string; execution_id: string | null; workflow_version_id: string | null }
        | undefined;
      if (
        !cause ||
        cause.run_id !== parsed.runId ||
        cause.execution_id !== parsed.executionId ||
        cause.workflow_version_id !== parsed.workflowVersionId
      ) {
        throw new Error(
          `appendWorkflowEvent: causation identity mismatch for event '${parsed.correlation.causationEventId}'`,
        );
      }
    }
    const row = insertWorkflowEventRow(db, {
      spec_version: 'beaver.event/v1',
      run_id: parsed.runId,
      execution_id: parsed.executionId,
      workflow_version_id: parsed.workflowVersionId,
      ir_hash: parsed.irHash,
      node_run_id: parsed.node?.nodeRunId ?? null,
      attempt_id: parsed.node?.attemptId ?? null,
      causation_event_id: parsed.correlation.causationEventId ?? null,
      ts: occurredAt,
      source: parsed.source,
      type: parsed.type,
      payload_json: JSON.stringify({
        node: parsed.node,
        correlation: parsed.correlation,
        payload: parsed.payload,
      }),
    });

    const event = workflowEventFromRow(row);
    options.project(event, db);
    return event;
  });
}
