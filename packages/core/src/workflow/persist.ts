import { appendWorkflowEvent } from '../events/append.js';
import type { WorkflowEventEnvelope } from '../events/schema.js';
import { insertRuntimeRun, type RunRow } from '../workspace/dao/runs.js';
import {
  insertOrGetWorkflowDefinition,
  type WorkflowDefinitionRow,
} from '../workspace/dao/workflow-definitions.js';
import {
  insertOrGetWorkflowVersion,
  type WorkflowVersionRow,
} from '../workspace/dao/workflow-versions.js';
import type { Db } from '../workspace/db.js';
import { withTransaction } from '../workspace/transaction.js';

import { sha256Id } from './canonical-json.js';
import type { CompiledWorkflowBundleV1 } from './compiler.js';
import { WORKFLOW_API_VERSION, WORKFLOW_IR_VERSION } from './schema.js';

export interface PersistCompiledWorkflowRunInput {
  projectId: string;
  definitionId: string;
  workflowVersionId: string;
  workflowVersion: number;
  runId: string;
  executionId: string;
  goal: string;
  startedAt: string;
  bundle: CompiledWorkflowBundleV1;
}

export interface PersistCompiledWorkflowRunResult {
  definition: WorkflowDefinitionRow;
  workflowVersion: WorkflowVersionRow;
  run: RunRow;
  compiledEvent: WorkflowEventEnvelope<'workflow.compiled'>;
  runCreatedEvent: WorkflowEventEnvelope<'run.created'>;
}

/**
 * Pins a pure compiler result to an immutable workflow version and canonical
 * runtime run. The version, run projection, and two establishing facts either
 * all commit or all roll back.
 */
export function persistCompiledWorkflowRun(
  db: Db,
  input: PersistCompiledWorkflowRunInput,
): PersistCompiledWorkflowRunResult {
  if (!Number.isInteger(input.workflowVersion) || input.workflowVersion < 1) {
    throw new Error('persistCompiledWorkflowRun: workflowVersion must be a positive integer');
  }
  return withTransaction(db, () => {
    const definition = insertOrGetWorkflowDefinition(db, {
      id: input.definitionId,
      project_id: input.projectId,
      name: input.bundle.ir.definitionName,
      created_at: input.startedAt,
    });
    const workflowVersion = insertOrGetWorkflowVersion(db, {
      id: input.workflowVersionId,
      workflow_definition_id: definition.id,
      version: input.workflowVersion,
      source_kind: input.bundle.source.kind,
      source_format: input.bundle.source.format,
      source_artifact_id: input.bundle.source.artifactId,
      source_hash: input.bundle.source.sourceHash,
      source_body_utf8: input.bundle.source.bodyUtf8,
      api_version: WORKFLOW_API_VERSION,
      compiler_version: input.bundle.compilerVersion,
      adapter_id: input.bundle.adapter.id,
      adapter_version: input.bundle.adapter.version,
      normalized_draft_hash: input.bundle.adapter.normalizedDraftHash,
      policy_snapshot_hash: input.bundle.policySnapshotHash,
      ir_version: WORKFLOW_IR_VERSION,
      ir_hash: input.bundle.irHash,
      ir_json: input.bundle.canonicalIrJson,
      created_at: input.startedAt,
    });
    const run = insertRuntimeRun(db, {
      id: input.runId,
      project_id: input.projectId,
      goal: input.goal,
      status: 'PENDING',
      started_at: input.startedAt,
      execution_id: input.executionId,
      workflow_version_id: workflowVersion.id,
      ir_hash: input.bundle.irHash,
    });

    const identity = {
      specVersion: 'beaver.event/v1' as const,
      executionId: input.executionId,
      runId: input.runId,
      workflowVersionId: workflowVersion.id,
      irHash: input.bundle.irHash,
      occurredAt: input.startedAt,
    };
    const compiledEvent = appendWorkflowEvent(
      db,
      {
        ...identity,
        type: 'workflow.compiled',
        correlation: {},
        source: 'workflow-compiler',
        payload: {
          sourceHash: input.bundle.source.sourceHash,
          irHash: input.bundle.irHash,
          compilerVersion: input.bundle.compilerVersion,
        },
      },
      // The immutable version and run projection were written earlier in this
      // enclosing transaction; the callback makes that transaction boundary
      // explicit to the typed ledger primitive.
      { project: () => undefined },
    ) as WorkflowEventEnvelope<'workflow.compiled'>;
    const runCreatedEvent = appendWorkflowEvent(
      db,
      {
        ...identity,
        type: 'run.created',
        correlation: { causationEventId: compiledEvent.id },
        source: 'scheduler',
        payload: { goalDigest: sha256Id(input.goal) },
      },
      { project: () => undefined },
    ) as WorkflowEventEnvelope<'run.created'>;

    return { definition, workflowVersion, run, compiledEvent, runCreatedEvent };
  });
}
