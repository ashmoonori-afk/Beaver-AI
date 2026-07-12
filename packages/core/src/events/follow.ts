import type { Db } from '../workspace/db.js';
import { listEventsSince } from '../workspace/dao/events.js';

import { workflowEventFromRow } from './append.js';
import type { WorkflowEventEnvelope } from './schema.js';

export interface FollowWorkflowEventsOptions {
  afterEventId?: number;
  pollMs?: number;
  batchSize?: number;
  signal?: AbortSignal;
}

export function listWorkflowEventsSince(
  db: Db,
  runId: string,
  afterEventId: number,
  limit = 5_000,
): WorkflowEventEnvelope[] {
  const events: WorkflowEventEnvelope[] = [];
  let cursor = afterEventId;
  const scanBatchSize = Math.min(5_000, Math.max(100, limit));
  while (events.length < limit) {
    const rows = listEventsSince(db, runId, cursor, scanBatchSize);
    if (rows.length === 0) break;
    for (const row of rows) {
      cursor = row.id;
      assertSupportedSpecVersion(row.spec_version, row.id);
      if (row.spec_version === 'beaver.event/v1') {
        events.push(workflowEventFromRow(row));
        if (events.length === limit) break;
      }
    }
    if (rows.length < scanBatchSize) break;
  }
  return events;
}

export async function* followWorkflowEvents(
  db: Db,
  runId: string,
  options: FollowWorkflowEventsOptions = {},
): AsyncIterable<WorkflowEventEnvelope> {
  let cursor = options.afterEventId ?? 0;
  const pollMs = options.pollMs ?? 100;
  const batchSize = options.batchSize ?? 500;

  while (!options.signal?.aborted) {
    const rows = listEventsSince(db, runId, cursor, batchSize);
    if (rows.length === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    for (const row of rows) {
      cursor = row.id;
      assertSupportedSpecVersion(row.spec_version, row.id);
      if (row.spec_version === 'beaver.event/v1') yield workflowEventFromRow(row);
    }
  }
}

function assertSupportedSpecVersion(specVersion: string, eventId: number): void {
  if (specVersion !== 'beaver.event/v1' && specVersion !== 'beaver.event/legacy-v0') {
    throw new Error(`followWorkflowEvents: unsupported event spec '${specVersion}' at ${eventId}`);
  }
}
