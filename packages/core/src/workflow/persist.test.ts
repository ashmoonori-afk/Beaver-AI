import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listWorkflowEventsSince } from '../events/follow.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import { compileWorkflowV1 } from './compiler.js';
import { persistCompiledWorkflowRun } from './persist.js';
import { WORKFLOW_CAPABILITIES, WORKFLOW_DATA_CLASSES, WORKFLOW_NODE_KINDS } from './schema.js';

let db: Db;

const sourceDocument = {
  apiVersion: 'beaver.ai/v1',
  kind: 'Workflow',
  metadata: { name: 'single-step' },
  spec: {
    nodes: {
      plan: {
        kind: 'llm',
        role: 'planner',
        prompt: 'Plan the requested change.',
      },
    },
  },
};

function bundle() {
  return compileWorkflowV1({
    sourceDocument,
    sourceSnapshot: {
      artifactId: 'source-artifact-1',
      kind: 'workflow',
      format: 'json',
      bodyUtf8: JSON.stringify(sourceDocument),
    },
    policySnapshot: {
      snapshotId: 'policy-1',
      maxParallel: 8,
      maxAttemptsPerNode: 5,
      maxTimeoutMs: 600_000,
      maxMapItems: 100,
      maxMapConcurrency: 8,
      allowedNodeKinds: [...WORKFLOW_NODE_KINDS],
      allowedDataClasses: [...WORKFLOW_DATA_CLASSES],
    },
    capabilitySnapshot: {
      snapshotId: 'capabilities-1',
      availableCapabilities: [...WORKFLOW_CAPABILITIES],
      availableCredentialRefs: [],
    },
  });
}

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  db.exec(
    "INSERT INTO projects (id, name, root_path, created_at) VALUES ('project-1', 'p', '/', '2026-07-12')",
  );
});

afterEach(() => closeDb(db));

describe('persistCompiledWorkflowRun', () => {
  it('atomically pins the source, IR, run identity, and establishing events', () => {
    const compiled = bundle();
    const result = persistCompiledWorkflowRun(db, {
      projectId: 'project-1',
      definitionId: 'workflow-1',
      workflowVersionId: 'workflow-version-1',
      workflowVersion: 1,
      runId: 'run-1',
      executionId: 'execution-1',
      goal: 'Implement the change',
      startedAt: '2026-07-12T00:00:00.000Z',
      bundle: compiled,
    });

    expect(result.run).toMatchObject({
      workflow_version_id: result.workflowVersion.id,
      ir_hash: compiled.irHash,
      runtime_schema_version: 'beaver.runtime/v1',
      status: 'PENDING',
    });
    expect(result.workflowVersion).toMatchObject({
      source_hash: compiled.source.sourceHash,
      source_body_utf8: compiled.source.bodyUtf8,
      ir_hash: compiled.irHash,
      ir_json: compiled.canonicalIrJson,
      adapter_id: compiled.adapter.id,
      adapter_version: compiled.adapter.version,
      normalized_draft_hash: compiled.adapter.normalizedDraftHash,
    });
    expect(listWorkflowEventsSince(db, 'run-1', 0).map((event) => event.type)).toEqual([
      'workflow.compiled',
      'run.created',
    ]);
    expect(result.runCreatedEvent.correlation.causationEventId).toBe(result.compiledEvent.id);
  });

  it('rolls every establishing write back when the event ledger rejects the run', () => {
    db.exec(`
      CREATE TRIGGER reject_run_created
      BEFORE INSERT ON events
      WHEN NEW.type = 'run.created'
      BEGIN
        SELECT RAISE(ABORT, 'run event fault');
      END;
    `);
    expect(() =>
      persistCompiledWorkflowRun(db, {
        projectId: 'project-1',
        definitionId: 'workflow-1',
        workflowVersionId: 'workflow-version-1',
        workflowVersion: 1,
        runId: 'run-1',
        executionId: 'execution-1',
        goal: 'Implement the change',
        startedAt: '2026-07-12T00:00:00.000Z',
        bundle: bundle(),
      }),
    ).toThrow(/run event fault/);

    for (const table of ['workflow_definitions', 'workflow_versions', 'runs', 'events']) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
    }
  });
});
