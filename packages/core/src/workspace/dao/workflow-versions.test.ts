import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, openDb, type Db } from '../db.js';
import { runMigrations } from '../migrate.js';

import { insertOrGetWorkflowDefinition } from './workflow-definitions.js';
import {
  getWorkflowVersion,
  insertOrGetWorkflowVersion,
  loadWorkflowVersion,
  type InsertWorkflowVersionInput,
} from './workflow-versions.js';

let db: Db;

const version: InsertWorkflowVersionInput = {
  id: 'workflow-version-1',
  workflow_definition_id: 'workflow-1',
  version: 1,
  source_kind: 'workflow',
  source_format: 'json',
  source_artifact_id: 'artifact-1',
  source_hash: 'sha256:source',
  source_body_utf8: '{"apiVersion":"beaver.ai/v1"}',
  api_version: 'beaver.ai/v1',
  compiler_version: 'beaver.workflow-compiler/1',
  adapter_id: 'beaver.workflow-source',
  adapter_version: 'beaver.ai/v1',
  normalized_draft_hash: 'sha256:draft',
  policy_snapshot_hash: 'sha256:policy',
  ir_version: 'beaver.ir/v1',
  ir_hash: 'sha256:ir',
  ir_json: '{"irVersion":"beaver.ir/v1"}',
  created_at: '2026-07-12T00:00:00.000Z',
};

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  db.exec(
    "INSERT INTO projects (id, name, root_path, created_at) VALUES ('project-1', 'p', '/', '2026-07-12')",
  );
  insertOrGetWorkflowDefinition(db, {
    id: 'workflow-1',
    project_id: 'project-1',
    name: 'workflow',
    created_at: '2026-07-12T00:00:00.000Z',
  });
});

afterEach(() => closeDb(db));

describe('workflow version DAO', () => {
  it('inserts and idempotently reads the same immutable version', () => {
    const inserted = insertOrGetWorkflowVersion(db, version);
    expect(insertOrGetWorkflowVersion(db, version)).toEqual(inserted);
    expect(getWorkflowVersion(db, version.id)).toEqual(inserted);
  });

  it('returns the canonical row for an identical content insert with a different id', () => {
    const first = insertOrGetWorkflowVersion(db, version);
    const duplicate = insertOrGetWorkflowVersion(db, {
      ...version,
      id: 'workflow-version-duplicate',
      version: 2,
    });
    expect(duplicate.id).toBe(first.id);
  });

  it('rejects reusing an id with different immutable content', () => {
    insertOrGetWorkflowVersion(db, version);
    expect(() =>
      insertOrGetWorkflowVersion(db, { ...version, ir_hash: 'sha256:different' }),
    ).toThrow(/immutable content collision/);
  });

  it('rejects malformed persisted IR before returning it to a runtime', () => {
    db.exec('DROP TRIGGER workflow_versions_immutable_update');
    insertOrGetWorkflowVersion(db, version);
    db.prepare('UPDATE workflow_versions SET ir_json = ? WHERE id = ?').run('null', version.id);
    expect(() => loadWorkflowVersion(db, version.id)).toThrow(/invalid IR JSON/);
  });
});
