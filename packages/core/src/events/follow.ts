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
  return listEventsSince(db, runId, afterEventId, limit)
    .filter((row) => row.spec_version === 'beaver.event/v1')
    .map((row) => workflowEventFromRow(row));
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
      if (row.spec_version === 'beaver.event/v1') yield workflowEventFromRow(row);
    }
  }
}
