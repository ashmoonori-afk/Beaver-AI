import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect } from 'vitest';

import { closeDb, openDb, type Db } from './db.js';
import { runMigrations } from './migrate.js';

const EXPECTED_TABLES = [
  'agents',
  'approval_grants',
  'artifacts',
  'artifact_provenance',
  'attempt_workspaces',
  'capability_leases',
  'checkpoints',
  'context_manifests',
  'cost_ticks',
  'costs',
  'effect_receipts',
  'evidence_bundles',
  'events',
  'fork_reused_nodes',
  'guard_decisions',
  'hook_manifests',
  'invocation_snapshots',
  'invocation_cost_receipts',
  'log_lines',
  'model_catalog_snapshots',
  'node_attempts',
  'node_runs',
  'plans',
  'prd_runs',
  'prd_tasks',
  'projects',
  'provider_invocations',
  'provider_hook_calls',
  'provider_hook_nonces',
  'provider_hook_sessions',
  'provider_hook_static_effect_bindings',
  'prompt_snapshot_components',
  'prompt_snapshots',
  'rate_table',
  'review_verdicts',
  'route_sets',
  'runs',
  'tasks',
  'usage_observations',
  'verification_results',
  'workflow_definitions',
  'workflow_forks',
  'workflow_versions',
];

const EXPECTED_MIGRATIONS = [
  '001_initial',
  '002_prd_runs',
  '003_prd_tasks',
  '004_log_lines',
  '005_cost_ticks',
  '006_cost_task_attribution',
  '007_remove_budget_columns',
  '008_workflow_runtime',
  '009_evidence_provenance',
  '010_hook_runtime',
  '011_fork_lineage',
  '012_terminal_event_guard',
];

const LEGACY_MIGRATIONS = EXPECTED_MIGRATIONS.slice(0, 7);

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

function listUserTables(db: Db): string[] {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

function columnNames(db: Db, table: string): string[] {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.map((column) => column.name);
}

function seedV1Attempt(db: Db): void {
  db.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('runtime-project', 'runtime', '/', '2026-07-13T00:00:00.000Z');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('runtime-workflow', 'runtime-project', 'workflow', '2026-07-13T00:00:00.000Z');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('runtime-version', 'runtime-workflow', 1, 'workflow', 'json',
       'sha256:source', '{}', 'beaver.ai/v1', 'beaver.workflow-compiler/1',
       'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft',
       'sha256:policy', 'beaver.ir/v1', 'sha256:ir', '{}',
       '2026-07-13T00:00:00.000Z');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version,
       lease_owner, lease_epoch, lease_expires_at)
      VALUES
      ('runtime-run', 'runtime-project', 'goal', 'RUNNING',
       '2026-07-13T00:00:00.000Z', 'runtime-execution', 'runtime-version',
       'sha256:ir', 'beaver.runtime/v1', 'scheduler', 1,
       '2026-07-13T01:00:00.000Z');
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('runtime-node', 'runtime-run', 'runtime-version', 'build', 0, 'agent',
       'sha256:node', 'RUNNING', '2026-07-13T00:00:00.000Z');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, lease_owner,
       lease_epoch, lease_expires_at, heartbeat_at, created_at)
      VALUES
      ('runtime-attempt', 'runtime-node', 1, 'runtime-attempt-key', 'RUNNING',
       'worker', 1, '2026-07-13T00:30:00.000Z',
       '2026-07-13T00:00:00.000Z', '2026-07-13T00:00:00.000Z');
  `);
}

describe('runMigrations', () => {
  it('applies all migrations on an empty :memory: db', () => {
    const db = openDb({ path: ':memory:' });
    const r = runMigrations(db);
    expect(r.applied).toEqual(EXPECTED_MIGRATIONS);
    expect(r.skipped).toEqual([]);

    const tables = listUserTables(db);
    for (const name of EXPECTED_TABLES) expect(tables).toContain(name);
    expect(tables).toContain('_migrations');
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    closeDb(db);
  });

  it('creates the v1 runtime columns and constrained runtime tables', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);

    expect(columnNames(db, 'runs')).toEqual(
      expect.arrayContaining([
        'execution_id',
        'workflow_version_id',
        'ir_hash',
        'runtime_schema_version',
        'parent_run_id',
        'fork_node_key',
        'lease_owner',
        'lease_epoch',
        'lease_expires_at',
        'cancellation_requested_at',
        'cancellation_requested_by',
        'cancellation_reason',
      ]),
    );
    expect(columnNames(db, 'events')).toEqual(
      expect.arrayContaining([
        'spec_version',
        'execution_id',
        'workflow_version_id',
        'ir_hash',
        'node_run_id',
        'attempt_id',
        'causation_event_id',
      ]),
    );
    expect(columnNames(db, 'workflow_versions')).toEqual(
      expect.arrayContaining(['adapter_id', 'adapter_version', 'normalized_draft_hash']),
    );
    expect(columnNames(db, 'attempt_workspaces')).toEqual(
      expect.arrayContaining(['generation', 'record_hash', 'base_tree']),
    );
    expect(columnNames(db, 'checkpoints')).toEqual(
      expect.arrayContaining([
        'runtime_schema_version',
        'lifecycle_state',
        'owner_kind',
        'owner_id',
        'node_run_id',
        'effect_id',
        'generation',
        'payload_digest',
        'payload_artifact_id',
        'prompt_hash',
        'allowed_responses_json',
        'actor_json',
        'opened_at',
        'deadline_at',
        'decided_at',
        'decision_json',
        'approved_snapshot_hash',
        'approval_grant_id',
      ]),
    );
    expect(columnNames(db, 'usage_observations')).toEqual(
      expect.arrayContaining([
        'invocation_id',
        'attempt_id',
        'provider_request_id',
        'authority',
        'collection_method',
        'input_tokens',
        'cache_read_input_tokens',
        'canonical_json',
        'observation_digest',
      ]),
    );
    expect(columnNames(db, 'invocation_cost_receipts')).toEqual(
      expect.arrayContaining([
        'usage_observation_id',
        'invocation_id',
        'attempt_id',
        'rate_source',
        'rate_version',
        'rate_effective_at',
        'rate_snapshot_hash',
        'total_usd',
        'receipt_digest',
      ]),
    );

    expect(() =>
      db.exec(`
        INSERT INTO projects (id, name, root_path, created_at)
          VALUES ('p1', 'p', '/', '2026-07-12');
        INSERT INTO runs (id, project_id, goal, status, started_at)
          VALUES ('r1', 'p1', 'g', 'RUNNING', '2026-07-12');
        INSERT INTO workflow_definitions (id, project_id, name, created_at)
          VALUES ('wf1', 'p1', 'workflow', '2026-07-12');
        INSERT INTO workflow_versions
          (id, workflow_definition_id, version, source_kind, source_format,
           source_hash, source_body_utf8, api_version, compiler_version,
           adapter_id, adapter_version, normalized_draft_hash,
           policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
          VALUES
          ('wfv1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
           'beaver.ai/v1', 'beaver.workflow-compiler/1',
           'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft', 'sha256:policy',
           'beaver.ir/v1', 'sha256:ir', '{}', '2026-07-12');
        INSERT INTO node_runs
          (id, run_id, workflow_version_id, node_key, node_index, kind,
           node_spec_hash, status, created_at)
          VALUES ('nr1', 'r1', 'wfv1', 'node', 0, 'agent', 'sha256:node',
                  'NOT_A_STATE', '2026-07-12');
      `),
    ).toThrow();
    closeDb(db);
  });

  it('rejects terminal provider rows without exact usage and conditional cost provenance', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);
    seedV1Attempt(db);
    expect(() =>
      db.exec(`
        INSERT INTO provider_invocations
          (id, run_id, node_run_id, attempt_id, ordinal, status,
           requested_provider, requested_model, requested_profile_id,
           request_digest, prepared_at, observed_provider, observed_model,
           result_status, result_digest, completed_at)
        VALUES
          ('terminal-insert', 'runtime-run', 'runtime-node', 'runtime-attempt', 1,
           'SUCCEEDED', 'anthropic', 'claude', 'coder', 'sha256:request',
           '2026-07-13T00:00:01.000Z', 'anthropic', 'claude', 'success',
           'sha256:result', '2026-07-13T00:00:03.000Z');
      `),
    ).toThrow(/invalid provider invocation prepare contract/);
    db.exec(`
      INSERT INTO provider_invocations
        (id, run_id, node_run_id, attempt_id, ordinal, status,
         requested_provider, requested_model, requested_profile_id,
         request_digest, prepared_at)
      VALUES
        ('invocation-1', 'runtime-run', 'runtime-node', 'runtime-attempt', 1,
         'PREPARED', 'anthropic', 'claude', 'coder', 'sha256:request',
         '2026-07-13T00:00:01.000Z');
      INSERT INTO invocation_snapshots
        (id, invocation_id, schema_version, route_manifest_json, route_digest,
         prompt_manifest_json, prompt_digest, context_manifest_json, context_digest,
         harness_manifest_json, harness_digest, policy_snapshot_hash,
         system_prompt_digest, user_prompt_digest, system_body_ref, user_body_ref,
         canonical_snapshot_json, snapshot_digest, created_at)
      VALUES
        ('snapshot-1', 'invocation-1', 'beaver.invocation-snapshot/v1', '{}',
         'sha256:route', '{}', 'sha256:prompt', '{}', 'sha256:context', '{}',
         'sha256:harness', 'sha256:policy', 'sha256:system', 'sha256:user',
         'enc+local://sha256/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
         'enc+local://sha256/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
         '{}', 'sha256:snapshot', '2026-07-13T00:00:01.000Z');
      UPDATE provider_invocations
      SET status='RUNNING', started_at='2026-07-13T00:00:02.000Z',
          provider_request_id='request-1'
      WHERE id='invocation-1';
    `);

    expect(() =>
      db
        .prepare(
          `UPDATE provider_invocations
         SET status='SUCCEEDED', observed_provider='anthropic', observed_model='claude',
             result_status='success', result_digest='sha256:result',
             completed_at='2026-07-13T00:00:03.000Z'
         WHERE id='invocation-1'`,
        )
        .run(),
    ).toThrow(/usage\/cost provenance/);

    expect(() =>
      db
        .prepare(
          `INSERT INTO usage_observations
          (id, invocation_id, run_id, node_run_id, attempt_id, provider_request_id,
           observed_provider, observed_model, invocation_status, provider_result_status,
           result_digest, authority, collection_method, source_id, source_version,
           canonical_json, observation_digest, observed_at)
         VALUES
          ('usage-1', 'invocation-1', 'runtime-run', 'runtime-node', 'runtime-attempt',
           'request-1', 'anthropic', 'claude', 'SUCCEEDED', 'success', 'sha256:result',
           'unavailable', 'inline-response', 'provider', '1', '{}',
           'sha256:observation', '2026-07-13T00:00:03.000Z')`,
        )
        .run(),
    ).toThrow(/invalid usage observation contract/);
    closeDb(db);
  });

  it('enforces the capability, guard, and effect authority chain against raw SQL', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);
    seedV1Attempt(db);
    db.exec(`
      INSERT INTO capability_leases
        (id, run_id, node_run_id, attempt_id, generation, epoch, status,
         capabilities_json, scope_json, policy_snapshot_hash, issuer,
         issued_at, expires_at)
      VALUES
        ('capability-1', 'runtime-run', 'runtime-node', 'runtime-attempt', 1, 1,
         'ACTIVE', '["git.push"]', '{"remotes":["origin"]}', 'sha256:policy',
         'scheduler:scheduler', '2026-07-13T00:00:01.000Z',
         '2026-07-13T00:10:00.000Z');
    `);
    expect(() =>
      db.exec(`
        INSERT INTO capability_leases
          (id, run_id, node_run_id, attempt_id, generation, epoch, status,
           capabilities_json, scope_json, policy_snapshot_hash, issuer,
           issued_at, expires_at)
        VALUES
          ('capability-2', 'runtime-run', 'runtime-node', 'runtime-attempt', 2, 1,
           'ACTIVE', '["git.push"]', '{}', 'sha256:policy', 'scheduler:scheduler',
           '2026-07-13T00:00:02.000Z', '2026-07-13T00:10:00.000Z');
      `),
    ).toThrow();
    expect(() =>
      db.prepare("UPDATE capability_leases SET scope_json = '{}' WHERE id = ?").run('capability-1'),
    ).toThrow(/identity is immutable/);

    db.exec(`
      INSERT INTO guard_decisions
        (id, run_id, node_run_id, attempt_id, phase, decision,
         idempotency_key, payload_digest, policy_snapshot_hash,
         capability_lease_id, capability_lease_generation, reason_code,
         detail_json, created_at)
      VALUES
        ('guard-1', 'runtime-run', 'runtime-node', 'runtime-attempt',
         'effect.before-execute', 'allow', 'guard-key-1', 'sha256:request',
         'sha256:policy', 'capability-1', 1, 'policy.allow', '{}',
         '2026-07-13T00:00:03.000Z');
      INSERT INTO effect_receipts
        (id, run_id, node_run_id, attempt_id, effect_key, kind, status,
         request_digest, policy_snapshot_hash, lease_owner, lease_epoch,
         capability_lease_id, capability_lease_generation, guard_decision_id,
         prepared_at, updated_at)
      VALUES
        ('effect-1', 'runtime-run', 'runtime-node', 'runtime-attempt',
         'effect-key-1', 'git.push', 'PREPARED', 'sha256:request',
         'sha256:policy', 'worker', 1, 'capability-1', 1, 'guard-1',
         '2026-07-13T00:00:04.000Z', '2026-07-13T00:00:04.000Z');
    `);
    expect(() =>
      db.prepare("UPDATE guard_decisions SET reason_code = 'tampered' WHERE id = ?").run('guard-1'),
    ).toThrow(/immutable/);
    expect(() =>
      db
        .prepare("UPDATE effect_receipts SET request_digest = 'tampered' WHERE id = ?")
        .run('effect-1'),
    ).toThrow(/identity is immutable/);
    expect(() =>
      db
        .prepare("UPDATE effect_receipts SET status = 'COMMITTED', completed_at = ? WHERE id = ?")
        .run('2026-07-13T00:00:05.000Z', 'effect-1'),
    ).toThrow(/status metadata/);
    db.prepare(
      `UPDATE effect_receipts
       SET status = 'COMMITTED', result_digest = ?, completed_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run('sha256:result', '2026-07-13T00:00:05.000Z', '2026-07-13T00:00:05.000Z', 'effect-1');
    expect(() => db.prepare('DELETE FROM effect_receipts WHERE id = ?').run('effect-1')).toThrow(
      /append-only/,
    );
    closeDb(db);
  });

  it('rejects incomplete or internally inconsistent v1 checkpoints at the database boundary', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);
    db.exec(`
      INSERT INTO projects (id, name, root_path, created_at)
        VALUES ('p1', 'p', '/', '2026-07-12');
      INSERT INTO workflow_definitions (id, project_id, name, created_at)
        VALUES ('wf1', 'p1', 'workflow', '2026-07-12');
      INSERT INTO workflow_versions
        (id, workflow_definition_id, version, source_kind, source_format,
         source_hash, source_body_utf8, api_version, compiler_version,
         adapter_id, adapter_version, normalized_draft_hash,
         policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
        VALUES
        ('wfv1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
         'beaver.ai/v1', 'beaver.workflow-compiler/1',
         'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft', 'sha256:policy',
         'beaver.ir/v1', 'sha256:ir', '{}', '2026-07-12');
      INSERT INTO runs
        (id, project_id, goal, status, started_at, execution_id,
         workflow_version_id, ir_hash, runtime_schema_version)
        VALUES
        ('r1', 'p1', 'g', 'RUNNING', '2026-07-12', 'exec1',
         'wfv1', 'sha256:ir', 'beaver.runtime/v1');
    `);

    expect(() =>
      db.exec(`
        INSERT INTO checkpoints
          (id, run_id, kind, status, prompt, runtime_schema_version,
           lifecycle_state, owner_kind, owner_id, generation, payload_digest,
           prompt_hash, opened_at)
          VALUES
          ('bad', 'r1', 'plan-approval', 'pending', 'approve?',
           'beaver.runtime/v1', 'OPEN', 'run', 'r1', 0, 'sha256:payload',
           'sha256:prompt', '2026-07-12');
      `),
    ).toThrow(/invalid beaver\.runtime\/v1 checkpoint contract/);

    db.exec(`
      INSERT INTO checkpoints
        (id, run_id, kind, status, prompt, runtime_schema_version,
         lifecycle_state, owner_kind, owner_id, generation, payload_digest,
         prompt_hash, allowed_responses_json, opened_at)
        VALUES
        ('good', 'r1', 'plan-approval', 'pending', 'approve?',
         'beaver.runtime/v1', 'OPEN', 'run', 'r1', 0, 'sha256:payload',
         'sha256:prompt', '{"kind":"selection"}', '2026-07-12');
    `);
    expect(() =>
      db.exec(`
        UPDATE checkpoints
        SET lifecycle_state = 'DECIDED', status = 'answered', response = 'approve',
            decided_at = '2026-07-12', decision_json = '{"kind":"selection"}',
            approved_snapshot_hash = 'sha256:payload'
        WHERE id = 'good';
      `),
    ).toThrow(/invalid beaver\.runtime\/v1 checkpoint contract/);
    closeDb(db);
  });

  it('is idempotent on re-run', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);
    const second = runMigrations(db);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(EXPECTED_MIGRATIONS);
    closeDb(db);
  });

  it('records each applied migration in _migrations', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);
    const rows = db.prepare('SELECT name FROM _migrations ORDER BY name').all() as {
      name: string;
    }[];
    expect(rows.map((r) => r.name)).toEqual(EXPECTED_MIGRATIONS);
    closeDb(db);
  });

  it('removes spend-limit columns while preserving spent rollups', () => {
    const db = openDb({ path: ':memory:' });
    runMigrations(db);

    for (const table of ['runs', 'tasks', 'agents']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).not.toContain('budget_usd');
      expect(columns.map((column) => column.name)).toContain('spent_usd');
    }
    closeDb(db);
  });

  it('upgrades an existing 006 database without losing rows or cost attribution', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-migrations-006-'));
    const db = openDb({ path: ':memory:' });
    try {
      for (const name of LEGACY_MIGRATIONS.slice(0, -1)) {
        fs.copyFileSync(
          path.join(MIGRATIONS_DIR, `${name}.sql`),
          path.join(legacyDir, `${name}.sql`),
        );
      }
      runMigrations(db, legacyDir);
      db.exec(`
        INSERT INTO projects (id, name, root_path, created_at)
          VALUES ('p1', 'p', '/', '2026-07-11');
        INSERT INTO runs
          (id, project_id, goal, status, started_at, budget_usd, spent_usd)
          VALUES ('r1', 'p1', 'g', 'RUNNING', '2026-07-11', 20, 1.25);
        INSERT INTO tasks
          (id, run_id, role, status, budget_usd, spent_usd)
          VALUES ('t1', 'r1', 'coder', 'RUNNING', 5, 0.75);
        INSERT INTO agents
          (id, task_id, provider, worktree_path, branch, status, budget_usd, spent_usd)
          VALUES ('a1', 't1', 'codex', '/wt', 'beaver/a1', 'RUNNING', 2, 0.5);
        INSERT INTO costs
          (run_id, task_id, agent_id, provider, tokens_in, tokens_out, usd, model, ts)
          VALUES ('r1', 't1', 'a1', 'codex', 10, 5, 0.5, 'codex', '2026-07-11');
      `);

      const upgraded = runMigrations(db, MIGRATIONS_DIR);
      expect(upgraded.applied).toEqual([
        '007_remove_budget_columns',
        '008_workflow_runtime',
        '009_evidence_provenance',
        '010_hook_runtime',
        '011_fork_lineage',
        '012_terminal_event_guard',
      ]);
      expect(upgraded.skipped).toEqual(LEGACY_MIGRATIONS.slice(0, -1));

      expect(db.prepare("SELECT spent_usd FROM runs WHERE id = 'r1'").get()).toEqual({
        spent_usd: 1.25,
      });
      expect(db.prepare("SELECT spent_usd FROM tasks WHERE id = 't1'").get()).toEqual({
        spent_usd: 0.75,
      });
      expect(db.prepare("SELECT spent_usd FROM agents WHERE id = 'a1'").get()).toEqual({
        spent_usd: 0.5,
      });
      expect(db.prepare('SELECT task_id, agent_id, usd FROM costs').get()).toEqual({
        task_id: 't1',
        agent_id: 'a1',
        usd: 0.5,
      });

      const second = runMigrations(db, MIGRATIONS_DIR);
      expect(second.applied).toEqual([]);
      expect(second.skipped).toEqual(EXPECTED_MIGRATIONS);
    } finally {
      closeDb(db);
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('upgrades a persisted v7 shape and backfills legacy runtime identities', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-migrations-007-'));
    const databaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-v7-database-'));
    const databasePath = path.join(databaseDir, 'beaver.db');
    let db: Db | null = openDb({ path: databasePath });
    try {
      for (const name of LEGACY_MIGRATIONS) {
        fs.copyFileSync(
          path.join(MIGRATIONS_DIR, `${name}.sql`),
          path.join(legacyDir, `${name}.sql`),
        );
      }
      runMigrations(db, legacyDir);
      db.exec(`
        INSERT INTO projects (id, name, root_path, created_at)
          VALUES ('p1', 'legacy', '/legacy', '2026-07-11T00:00:00Z');
        INSERT INTO runs (id, project_id, goal, status, started_at, spent_usd)
          VALUES ('r1', 'p1', 'legacy goal', 'RUNNING', '2026-07-11T00:00:00Z', 1.25);
        INSERT INTO plans (id, run_id, version, content_path)
          VALUES ('plan1', 'r1', 1, '/legacy/plan-v1.json');
        INSERT INTO tasks (id, run_id, role, status, spent_usd)
          VALUES ('t1', 'r1', 'coder', 'RUNNING', 0.75);
        INSERT INTO agents
          (id, task_id, provider, worktree_path, branch, status, spent_usd)
          VALUES ('a1', 't1', 'codex', '/legacy/wt', 'beaver/r1/t1', 'RUNNING', 0.5);
        INSERT INTO costs
          (run_id, task_id, agent_id, provider, tokens_in, tokens_out, usd, model, ts)
          VALUES ('r1', 't1', 'a1', 'codex', 10, 5, 0.5, 'codex', '2026-07-11');
        INSERT INTO prd_runs (id, run_id, frozen_at, prd_path, prompt_path)
          VALUES ('prd1', 'r1', '2026-07-11', '/legacy/prd.md', '/legacy/PROMPT.md');
        INSERT INTO prd_tasks (id, run_id, prd_run_id, idx, text, status)
          VALUES ('pt1', 'r1', 'prd1', 0, 'legacy item', 'pending');
        INSERT INTO events (run_id, ts, source, type, payload_json)
          VALUES ('r1', '2026-07-11', 'legacy', 'state.transition', '{}');
        INSERT INTO checkpoints (id, run_id, kind, status, prompt, response)
          VALUES
          ('cp-open', 'r1', 'plan-approval', 'pending', 'approve?', NULL),
          ('cp-decided', 'r1', 'final-review', 'answered', 'done?', 'approve');
      `);

      closeDb(db);
      db = null;
      db = openDb({ path: databasePath });

      const upgraded = runMigrations(db, MIGRATIONS_DIR);
      expect(upgraded.applied).toEqual([
        '008_workflow_runtime',
        '009_evidence_provenance',
        '010_hook_runtime',
        '011_fork_lineage',
        '012_terminal_event_guard',
      ]);
      expect(upgraded.skipped).toEqual(LEGACY_MIGRATIONS);

      expect(
        db
          .prepare(
            `SELECT execution_id, workflow_version_id, ir_hash, runtime_schema_version,
                    lease_epoch, cancellation_requested_at
             FROM runs WHERE id = 'r1'`,
          )
          .get(),
      ).toEqual({
        execution_id: 'r1',
        workflow_version_id: null,
        ir_hash: null,
        runtime_schema_version: 'legacy/v7',
        lease_epoch: 0,
        cancellation_requested_at: null,
      });
      expect(
        db
          .prepare(
            `SELECT spec_version, execution_id, workflow_version_id, ir_hash,
                    node_run_id, attempt_id, causation_event_id
             FROM events WHERE run_id = 'r1'`,
          )
          .get(),
      ).toEqual({
        spec_version: 'beaver.event/legacy-v0',
        execution_id: 'r1',
        workflow_version_id: null,
        ir_hash: null,
        node_run_id: null,
        attempt_id: null,
        causation_event_id: null,
      });

      const checkpoints = db
        .prepare(
          `SELECT id, status, response, runtime_schema_version, lifecycle_state,
                  owner_kind, owner_id, generation, payload_digest, prompt_hash
           FROM checkpoints ORDER BY id`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(checkpoints).toEqual([
        expect.objectContaining({
          id: 'cp-decided',
          status: 'answered',
          response: 'approve',
          runtime_schema_version: 'legacy/v7',
          lifecycle_state: 'DECIDED',
          owner_kind: 'run',
          owner_id: 'r1',
          payload_digest: 'legacy:cp-decided',
          prompt_hash: 'legacy:cp-decided',
        }),
        expect.objectContaining({
          id: 'cp-open',
          status: 'pending',
          response: null,
          runtime_schema_version: 'legacy/v7',
          lifecycle_state: 'OPEN',
          owner_kind: 'run',
          owner_id: 'r1',
          payload_digest: 'legacy:cp-open',
          prompt_hash: 'legacy:cp-open',
        }),
      ]);
      expect(new Set(checkpoints.map((checkpoint) => checkpoint['generation'])).size).toBe(2);

      expect(db.prepare('SELECT spent_usd FROM runs WHERE id = ?').get('r1')).toEqual({
        spent_usd: 1.25,
      });
      expect(db.prepare('SELECT task_id, agent_id, usd FROM costs').get()).toEqual({
        task_id: 't1',
        agent_id: 'a1',
        usd: 0.5,
      });
      expect(db.prepare('SELECT text, status FROM prd_tasks WHERE id = ?').get('pt1')).toEqual({
        text: 'legacy item',
        status: 'pending',
      });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      db.exec(`
        INSERT INTO runs (id, project_id, goal, status, started_at)
          VALUES ('r2', 'p1', 'legacy caller after v8', 'RUNNING', '2026-07-12');
      `);
      expect(
        db.prepare('SELECT execution_id, runtime_schema_version FROM runs WHERE id = ?').get('r2'),
      ).toEqual({ execution_id: 'r2', runtime_schema_version: 'legacy/v7' });

      const second = runMigrations(db, MIGRATIONS_DIR);
      expect(second.applied).toEqual([]);
      expect(second.skipped).toEqual(EXPECTED_MIGRATIONS);
    } finally {
      if (db !== null) closeDb(db);
      fs.rmSync(legacyDir, { recursive: true, force: true });
      fs.rmSync(databaseDir, { recursive: true, force: true });
    }
  });

  it('rolls back runner-owned SQL when the process faults before its marker', () => {
    const db = openDb({ path: ':memory:' });
    try {
      expect(() =>
        runMigrations(db, MIGRATIONS_DIR, {
          afterRunnerSqlBeforeMarker: (name) => {
            if (name === '008_workflow_runtime') throw new Error('injected migration fault');
          },
        }),
      ).toThrow(/injected migration fault/);

      expect(listUserTables(db)).not.toContain('workflow_definitions');
      expect(columnNames(db, 'runs')).not.toContain('execution_id');
      expect(
        db.prepare("SELECT name FROM _migrations WHERE name = '008_workflow_runtime'").get(),
      ).toBeUndefined();
      expect(
        db
          .prepare('SELECT name FROM _migrations ORDER BY name')
          .all()
          .map((row) => (row as { name: string }).name),
      ).toEqual(LEGACY_MIGRATIONS);

      const retried = runMigrations(db, MIGRATIONS_DIR);
      expect(retried.applied).toEqual([
        '008_workflow_runtime',
        '009_evidence_provenance',
        '010_hook_runtime',
        '011_fork_lineage',
        '012_terminal_event_guard',
      ]);
      expect(retried.skipped).toEqual(LEGACY_MIGRATIONS);
      expect(listUserTables(db)).toContain('workflow_definitions');
    } finally {
      closeDb(db);
    }
  });

  it('requires transaction ownership metadata from migration 008 onward', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-migration-header-'));
    const db = openDb({ path: ':memory:' });
    try {
      fs.writeFileSync(path.join(dir, '008_missing_header.sql'), 'CREATE TABLE leaked (id TEXT);');
      expect(() => runMigrations(db, dir)).toThrow(/must declare.*runner/);
      expect(listUserTables(db)).not.toContain('leaked');
    } finally {
      closeDb(db);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects self-owned transaction declarations from migration 008 onward', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-migration-self-header-'));
    const db = openDb({ path: ':memory:' });
    try {
      fs.writeFileSync(
        path.join(dir, '008_self.sql'),
        '-- beaver:migration-transaction: self\nCREATE TABLE leaked (id TEXT);',
      );
      expect(() => runMigrations(db, dir)).toThrow(/self-owned transactions are legacy-only/);
      expect(listUserTables(db)).not.toContain('leaked');
    } finally {
      closeDb(db);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps compiled workflow versions immutable', () => {
    const db = openDb({ path: ':memory:' });
    try {
      runMigrations(db);
      db.exec(`
        INSERT INTO projects (id, name, root_path, created_at)
          VALUES ('p1', 'p', '/', '2026-07-12');
        INSERT INTO workflow_definitions (id, project_id, name, created_at)
          VALUES ('wf1', 'p1', 'workflow', '2026-07-12');
        INSERT INTO workflow_versions
          (id, workflow_definition_id, version, source_kind, source_format,
           source_hash, source_body_utf8, api_version, compiler_version,
           adapter_id, adapter_version, normalized_draft_hash,
           policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
          VALUES
          ('wfv1', 'wf1', 1, 'workflow', 'json', 'sha256:source', '{}',
           'beaver.ai/v1', 'beaver.workflow-compiler/1',
           'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft', 'sha256:policy',
           'beaver.ir/v1', 'sha256:ir', '{}', '2026-07-12');
      `);

      expect(() =>
        db.prepare('UPDATE workflow_versions SET ir_json = ? WHERE id = ?').run('{"x":1}', 'wfv1'),
      ).toThrow(/immutable/);
      expect(() => db.prepare('DELETE FROM workflow_versions WHERE id = ?').run('wfv1')).toThrow(
        /immutable/,
      );
      expect(db.prepare('SELECT ir_json FROM workflow_versions WHERE id = ?').get('wfv1')).toEqual({
        ir_json: '{}',
      });
    } finally {
      closeDb(db);
    }
  });
});
