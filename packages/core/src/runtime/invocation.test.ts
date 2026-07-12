import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { sha256Id } from '../workflow/canonical-json.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import {
  commitProviderInvocationStart,
  deriveProviderInvocationIdentity,
  InvocationContractError,
  prepareProviderInvocation,
  type PrepareProviderInvocationInput,
  verifyInvocationSnapshot,
} from './invocation.js';
import { claimAttemptLease, claimRunLease, type AttemptLease } from './lease.js';

const T0 = '2026-07-12T00:00:00.000Z';
const T1 = '2026-07-12T00:00:01.000Z';
const T5 = '2026-07-12T00:00:05.000Z';
const T6 = '2026-07-12T00:00:06.000Z';
const T11 = '2026-07-12T00:00:11.000Z';
const RAW_SYSTEM = 'SYSTEM SECRET should never enter sqlite';
const RAW_USER = 'USER SECRET should never enter sqlite';

let db: Db;

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function encryptedRef(value: string): string {
  return `enc+local://sha256/${digest(value).slice('sha256:'.length)}`;
}

function seedRuntime(target: Db): void {
  target.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('project-1', 'project', '/tmp/project', '${T0}');
    INSERT INTO workflow_definitions (id, project_id, name, created_at)
      VALUES ('workflow-1', 'project-1', 'workflow', '${T0}');
    INSERT INTO workflow_versions
      (id, workflow_definition_id, version, source_kind, source_format,
       source_hash, source_body_utf8, api_version, compiler_version,
       adapter_id, adapter_version, normalized_draft_hash,
       policy_snapshot_hash, ir_version, ir_hash, ir_json, created_at)
      VALUES
      ('workflow-version-1', 'workflow-1', 1, 'workflow', 'json',
       'sha256:source', '{}', 'beaver.ai/v1', 'beaver.workflow-compiler/1',
       'beaver.workflow-source', 'beaver.ai/v1', 'sha256:draft',
       'sha256:policy', 'beaver.ir/v1', 'sha256:ir', '{}', '${T0}');
    INSERT INTO runs
      (id, project_id, goal, status, started_at, execution_id,
       workflow_version_id, ir_hash, runtime_schema_version)
      VALUES
      ('run-1', 'project-1', 'goal', 'RUNNING', '${T0}', 'execution-1',
       'workflow-version-1', 'sha256:ir', 'beaver.runtime/v1');
    INSERT INTO node_runs
      (id, run_id, workflow_version_id, node_key, node_index, kind,
       node_spec_hash, status, created_at)
      VALUES
      ('node-run-1', 'run-1', 'workflow-version-1', 'build', 0, 'agent',
       'sha256:node', 'RUNNING', '${T0}');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES
      ('attempt-1', 'node-run-1', 1, 'attempt-key-1', 'PENDING', '${T0}');
  `);
}

function claimAttempt(
  target = db,
  owner = 'worker-a',
  now = T0,
  attemptTtlMs = 10_000,
): AttemptLease {
  const runLease = claimRunLease(target, {
    runId: 'run-1',
    owner: 'scheduler-a',
    now: T0,
    ttlMs: 20_000,
    eligibleStatuses: ['RUNNING'],
  });
  return claimAttemptLease(target, {
    attemptId: 'attempt-1',
    owner,
    runLease,
    now,
    ttlMs: attemptTtlMs,
  });
}

function snapshotInput(
  lease: AttemptLease,
  overrides: Partial<PrepareProviderInvocationInput> = {},
): PrepareProviderInvocationInput {
  const policySnapshotHash = digest('policy-v1');
  const base: PrepareProviderInvocationInput = {
    lease,
    now: T1,
    ordinal: 1,
    requestedProvider: 'anthropic',
    requestedModel: 'claude-frontier',
    requestedProfileId: 'coder-frontier',
    policySnapshotHash,
    routeManifest: {
      schemaVersion: 'beaver.route-manifest/v1',
      routeSetId: 'route-set-1',
      routerId: 'beaver-router',
      routerVersion: '1.0.0',
      catalogSnapshotDigest: digest('catalog-v1'),
      policySnapshotHash,
      selected: {
        provider: 'anthropic',
        model: 'claude-frontier',
        profileId: 'coder-frontier',
      },
    },
    promptManifest: {
      schemaVersion: 'beaver.prompt-manifest/v1',
      composerId: 'senpi-style-composer',
      composerVersion: '1.0.0',
      presetId: 'coder-default',
      presetVersion: '1',
      profileId: 'coder-frontier',
      registryDigest: digest('prompt-registry-v1'),
      bundleDigest: digest('prompt-bundle-v1'),
      deliveryDigest: digest('prompt-delivery-v1'),
      components: [
        {
          position: 0,
          componentId: 'common-core',
          componentDigest: digest('common-core-body'),
          artifactRef: encryptedRef('common-core-body'),
        },
        {
          position: 1,
          componentId: 'coder-role',
          componentDigest: digest('coder-role-body'),
          artifactRef: encryptedRef('coder-role-body'),
        },
      ],
    },
    contextManifest: {
      schemaVersion: 'beaver.context-manifest/v1',
      manifestId: 'context-1',
      entries: [
        {
          position: 0,
          sourceKind: 'workflow-input',
          sourceId: 'goal',
          trust: 'untrusted-data',
          contentDigest: digest('goal-content'),
          artifactRef: encryptedRef('goal-content'),
          byteLength: 12,
        },
      ],
      totalByteLength: 12,
    },
    harnessManifest: {
      schemaVersion: 'beaver.harness-manifest/v1',
      harnessId: 'claude-code',
      harnessVersion: '2.1.0',
      adapterId: 'beaver-claude-code',
      adapterVersion: '1.0.0',
      toolManifestDigest: digest('tools-v1'),
      sandboxPolicyDigest: digest('sandbox-v1'),
      capabilityLease: { id: 'capability-lease-1', generation: 1 },
    },
    systemPrompt: {
      digest: digest(RAW_SYSTEM),
      artifactRef: encryptedRef(RAW_SYSTEM),
    },
    userPrompt: {
      digest: digest(RAW_USER),
      artifactRef: encryptedRef(RAW_USER),
    },
  };
  return { ...base, ...overrides };
}

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  seedRuntime(db);
});

afterEach(() => closeDb(db));

describe('exact provider invocation snapshot', () => {
  it('is deterministic, replay-convergent, strict, and stores no raw prompt body', () => {
    const lease = claimAttempt();
    const first = prepareProviderInvocation(db, snapshotInput(lease));
    const replayInput = snapshotInput(lease, {
      routeManifest: {
        selected: {
          profileId: 'coder-frontier',
          model: 'claude-frontier',
          provider: 'anthropic',
        },
        policySnapshotHash: digest('policy-v1'),
        catalogSnapshotDigest: digest('catalog-v1'),
        routerVersion: '1.0.0',
        routerId: 'beaver-router',
        routeSetId: 'route-set-1',
        schemaVersion: 'beaver.route-manifest/v1',
      },
    });
    const replay = prepareProviderInvocation(db, replayInput);

    expect(replay).toMatchObject({
      invocationId: first.invocationId,
      snapshotId: first.snapshotId,
      requestDigest: first.requestDigest,
      snapshotDigest: first.snapshotDigest,
      replayed: true,
    });
    expect(replay.canonicalSnapshotJson).toBe(first.canonicalSnapshotJson);
    expect(Object.isFrozen(first)).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_invocations').get()).toEqual({
      count: 1,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_snapshots').get()).toEqual({
      count: 1,
    });

    const persisted = JSON.stringify({
      invocation: db.prepare('SELECT * FROM provider_invocations').get(),
      snapshot: db.prepare('SELECT * FROM invocation_snapshots').get(),
    });
    expect(persisted).not.toContain(RAW_SYSTEM);
    expect(persisted).not.toContain(RAW_USER);
    expect(persisted).not.toContain('"body"');

    const invalid = snapshotInput(lease, {
      ordinal: 2,
      systemPrompt: {
        digest: digest(RAW_SYSTEM),
        artifactRef: encryptedRef(RAW_SYSTEM),
        body: RAW_SYSTEM,
      },
    });
    expect(() => prepareProviderInvocation(db, invalid)).toThrowError(
      expect.objectContaining({ code: 'INVOCATION_INVALID_INPUT' }),
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_invocations').get()).toEqual({
      count: 1,
    });
  });

  it('fails closed when the same idempotency slot changes an exact request fact', () => {
    const lease = claimAttempt();
    prepareProviderInvocation(db, snapshotInput(lease));
    const changed = snapshotInput(lease, {
      requestedModel: 'different-frontier-model',
      routeManifest: {
        schemaVersion: 'beaver.route-manifest/v1',
        routeSetId: 'route-set-1',
        routerId: 'beaver-router',
        routerVersion: '1.0.0',
        catalogSnapshotDigest: digest('catalog-v1'),
        policySnapshotHash: digest('policy-v1'),
        selected: {
          provider: 'anthropic',
          model: 'different-frontier-model',
          profileId: 'coder-frontier',
        },
      },
    });

    expect(() => prepareProviderInvocation(db, changed)).toThrowError(
      expect.objectContaining({ code: 'INVOCATION_DIGEST_COLLISION' }),
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_snapshots').get()).toEqual({
      count: 1,
    });
  });

  it('rolls both rows back at the invocation-to-snapshot fault boundary', () => {
    const lease = claimAttempt();
    expect(() =>
      prepareProviderInvocation(
        db,
        snapshotInput(lease, {
          afterInvocationInsertBeforeSnapshot: () => {
            throw new Error('simulated process death');
          },
        }),
      ),
    ).toThrowError('simulated process death');

    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_invocations').get()).toEqual({
      count: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_snapshots').get()).toEqual({
      count: 0,
    });
    expect(db.isTransaction).toBe(false);

    const retry = prepareProviderInvocation(db, snapshotInput(lease));
    expect(retry.replayed).toBe(false);
    expect(verifyInvocationSnapshot(db, retry.invocationId).snapshotDigest).toBe(
      retry.snapshotDigest,
    );
  });

  it('converges to one pair across two WAL connections', () => {
    closeDb(db);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-invocation-'));
    const databasePath = path.join(directory, 'beaver.db');
    const firstConnection = openDb({ path: databasePath });
    const secondConnection = openDb({ path: databasePath });
    try {
      runMigrations(firstConnection);
      seedRuntime(firstConnection);
      const lease = claimAttempt(firstConnection);

      const first = prepareProviderInvocation(firstConnection, snapshotInput(lease));
      const second = prepareProviderInvocation(secondConnection, snapshotInput(lease));

      expect(second).toMatchObject({
        invocationId: first.invocationId,
        snapshotId: first.snapshotId,
        requestDigest: first.requestDigest,
        replayed: true,
      });
      expect(
        secondConnection.prepare('SELECT COUNT(*) AS count FROM provider_invocations').get(),
      ).toEqual({ count: 1 });
      expect(
        secondConnection.prepare('SELECT COUNT(*) AS count FROM invocation_snapshots').get(),
      ).toEqual({ count: 1 });
    } finally {
      closeDb(secondConnection);
      closeDb(firstConnection);
      fs.rmSync(directory, { recursive: true, force: true });
      db = openDb({ path: ':memory:' });
    }
  });

  it('rejects a deterministic identity already bound to another attempt', () => {
    const lease = claimAttempt();
    db.prepare(
      `INSERT INTO node_attempts
        (id, node_run_id, ordinal, idempotency_key, status, created_at)
       VALUES ('attempt-2', 'node-run-1', 2, 'attempt-key-2', 'PENDING', ?)`,
    ).run(T0);
    const collision = deriveProviderInvocationIdentity('attempt-key-1', 1);
    db.prepare(
      `INSERT INTO provider_invocations
        (id, run_id, node_run_id, attempt_id, ordinal, status,
         requested_provider, requested_model, requested_profile_id,
         route_set_id, request_digest, prepared_at)
       VALUES (?, 'run-1', 'node-run-1', 'attempt-2', 1, 'PREPARED',
               'anthropic', 'claude-frontier', 'coder-frontier',
               'route-set-1', ?, ?)`,
    ).run(collision.invocationId, digest('unrelated-request'), T0);

    expect(() => prepareProviderInvocation(db, snapshotInput(lease))).toThrowError(
      expect.objectContaining({ code: 'INVOCATION_IDENTITY_COLLISION' }),
    );
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM provider_invocations WHERE attempt_id = 'attempt-1'",
        )
        .get(),
    ).toEqual({ count: 0 });
  });

  it('recomputes stored hashes and detects a schema-valid tamper', () => {
    const lease = claimAttempt();
    const prepared = prepareProviderInvocation(db, snapshotInput(lease));
    db.exec('DROP TRIGGER invocation_snapshots_immutable_update');
    db.prepare('UPDATE invocation_snapshots SET route_digest = ? WHERE invocation_id = ?').run(
      digest('tampered-route-digest'),
      prepared.invocationId,
    );

    expect(() => verifyInvocationSnapshot(db, prepared.invocationId)).toThrowError(
      expect.objectContaining({ code: 'INVOCATION_SNAPSHOT_TAMPERED' }),
    );
    expect(() =>
      commitProviderInvocationStart(db, {
        lease,
        invocationId: prepared.invocationId,
        now: T6,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVOCATION_SNAPSHOT_TAMPERED' }));
    expect(
      db
        .prepare('SELECT status, started_at FROM provider_invocations WHERE id = ?')
        .get(prepared.invocationId),
    ).toEqual({ status: 'PREPARED', started_at: null });
  });
});

describe('snapshot-before-provider-start contract', () => {
  it('does not allow PREPARED to become RUNNING without a committed snapshot', () => {
    const lease = claimAttempt();
    const identity = deriveProviderInvocationIdentity('attempt-key-1', 1);
    db.prepare(
      `INSERT INTO provider_invocations
        (id, run_id, node_run_id, attempt_id, ordinal, status,
         requested_provider, requested_model, requested_profile_id,
         route_set_id, request_digest, prepared_at)
       VALUES (?, 'run-1', 'node-run-1', 'attempt-1', 1, 'PREPARED',
               'anthropic', 'claude-frontier', 'coder-frontier',
               'route-set-1', ?, ?)`,
    ).run(identity.invocationId, digest('request-without-snapshot'), T0);

    expect(() =>
      commitProviderInvocationStart(db, {
        lease,
        invocationId: identity.invocationId,
        now: T1,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVOCATION_SNAPSHOT_MISSING' }));
    expect(
      db
        .prepare('SELECT status, started_at FROM provider_invocations WHERE id = ?')
        .get(identity.invocationId),
    ).toEqual({ status: 'PREPARED', started_at: null });
    expect(() =>
      db
        .prepare("UPDATE provider_invocations SET status = 'RUNNING' WHERE id = ?")
        .run(identity.invocationId),
    ).toThrow(/requires immutable snapshot/);
  });

  it('requires an autocommit boundary and commits the verified start CAS', () => {
    const lease = claimAttempt();
    const prepared = prepareProviderInvocation(db, snapshotInput(lease));

    db.exec('BEGIN');
    expect(() =>
      commitProviderInvocationStart(db, {
        lease,
        invocationId: prepared.invocationId,
        now: T1,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVOCATION_AMBIENT_TRANSACTION' }));
    expect(
      db.prepare('SELECT status FROM provider_invocations WHERE id = ?').get(prepared.invocationId),
    ).toEqual({ status: 'PREPARED' });
    db.exec('ROLLBACK');

    const running = commitProviderInvocationStart(db, {
      lease,
      invocationId: prepared.invocationId,
      now: T1,
      providerRequestId: 'provider-request-1',
      providerSessionId: 'provider-session-1',
      providerProcessId: 4242,
      providerProcessRef: 'local-process-4242',
    });
    expect(running).toMatchObject({ status: 'RUNNING', startedAt: T1, verified: true });
    expect(db.isTransaction).toBe(false);

    expect(() =>
      commitProviderInvocationStart(db, {
        lease,
        invocationId: prepared.invocationId,
        now: T1,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVOCATION_START_REJECTED' }));
  });

  it('commits one attempt-bounded provider session deadline and makes it immutable', () => {
    const lease = claimAttempt();
    const prepared = prepareProviderInvocation(db, snapshotInput(lease));

    expect(() =>
      commitProviderInvocationStart(db, {
        lease,
        invocationId: prepared.invocationId,
        now: T1,
        providerSessionExpiresAt: T6,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVOCATION_INVALID_INPUT' }));
    expect(
      db
        .prepare(
          'SELECT status, provider_session_expires_at FROM provider_invocations WHERE id = ?',
        )
        .get(prepared.invocationId),
    ).toEqual({ status: 'PREPARED', provider_session_expires_at: null });

    commitProviderInvocationStart(db, {
      lease,
      invocationId: prepared.invocationId,
      now: T1,
      providerSessionId: 'provider-session-deadline',
      providerProcessId: 4242,
      providerProcessRef: 'process-start-deadline',
      providerSessionExpiresAt: T6,
    });
    expect(
      db
        .prepare(
          `SELECT status, started_at, provider_session_id,
                  provider_process_id, provider_process_ref,
                  provider_session_expires_at
           FROM provider_invocations WHERE id = ?`,
        )
        .get(prepared.invocationId),
    ).toEqual({
      status: 'RUNNING',
      started_at: T1,
      provider_session_id: 'provider-session-deadline',
      provider_process_id: 4242,
      provider_process_ref: 'process-start-deadline',
      provider_session_expires_at: T6,
    });
    expect(() =>
      db
        .prepare('UPDATE provider_invocations SET provider_session_expires_at = ? WHERE id = ?')
        .run(T5, prepared.invocationId),
    ).toThrow(/provider session deadline is immutable/);
    expect(() =>
      db
        .prepare('UPDATE provider_invocations SET provider_session_expires_at = NULL WHERE id = ?')
        .run(prepared.invocationId),
    ).toThrow(/provider session deadline is immutable/);
  });

  it('rejects provider session deadlines outside the start and attempt lease window', () => {
    const lease = claimAttempt();
    const prepared = prepareProviderInvocation(db, snapshotInput(lease));
    const base = {
      lease,
      invocationId: prepared.invocationId,
      now: T1,
      providerSessionId: 'provider-session-window',
      providerProcessId: 4242,
      providerProcessRef: 'process-start-window',
    } as const;

    expect(() =>
      commitProviderInvocationStart(db, { ...base, providerSessionExpiresAt: T1 }),
    ).toThrowError(expect.objectContaining({ code: 'INVOCATION_INVALID_INPUT' }));
    expect(() =>
      commitProviderInvocationStart(db, { ...base, providerSessionExpiresAt: T11 }),
    ).toThrowError(expect.objectContaining({ code: 'INVOCATION_INVALID_INPUT' }));
    expect(
      db
        .prepare(
          'SELECT status, provider_session_expires_at FROM provider_invocations WHERE id = ?',
        )
        .get(prepared.invocationId),
    ).toEqual({ status: 'PREPARED', provider_session_expires_at: null });
  });

  it('preserves legacy v1 harness snapshot bytes when hookManifestDigests is absent', () => {
    const lease = claimAttempt();
    const prepared = prepareProviderInvocation(db, snapshotInput(lease));
    expect(prepared.canonicalSnapshotJson).not.toContain('hookManifestDigests');

    const verified = verifyInvocationSnapshot(db, prepared.invocationId);
    expect(verified.canonicalSnapshotJson).toBe(prepared.canonicalSnapshotJson);
    expect(verified.snapshotDigest).toBe(prepared.snapshotDigest);
  });

  it('lets a recovered owner proceed while a stale lease writes zero rows', () => {
    const runLease = claimRunLease(db, {
      runId: 'run-1',
      owner: 'scheduler-a',
      now: T0,
      ttlMs: 20_000,
      eligibleStatuses: ['RUNNING'],
    });
    const stale = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-a',
      runLease,
      now: T0,
      ttlMs: 5_000,
    });
    const recovered = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-b',
      runLease,
      now: T5,
      ttlMs: 10_000,
    });

    expect(() => prepareProviderInvocation(db, snapshotInput(stale, { now: T5 }))).toThrowError(
      expect.objectContaining({ code: 'LEASE_FENCE_REJECTED', targetKind: 'attempt' }),
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_invocations').get()).toEqual({
      count: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_snapshots').get()).toEqual({
      count: 0,
    });

    const prepared = prepareProviderInvocation(db, snapshotInput(recovered, { now: T6 }));
    expect(prepared.replayed).toBe(false);
  });
});

it('exposes stable machine-readable invocation contract errors', () => {
  const error = new InvocationContractError(
    'INVOCATION_START_REJECTED',
    'invocation:test',
    'test reason',
  );
  expect(error).toMatchObject({
    name: 'InvocationContractError',
    code: 'INVOCATION_START_REJECTED',
    invocationId: 'invocation:test',
    reason: 'test reason',
  });
});
