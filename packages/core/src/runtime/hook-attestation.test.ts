import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  GuardRegistry,
  GUARD_PHASES,
  issueCapabilityLease,
  prepareEffect,
} from './guard-effects.js';
import {
  bindStaticProviderHookEffect,
  consumeProviderHookNonce,
  digestProviderHookManifest,
  digestHookNativePayload,
  expireProviderHookSession,
  HookAttestationError,
  issueProviderHookNonce,
  issueProviderHookSession,
  ProviderHookPayloadValidatorRegistry,
  type ProviderHookManifest,
  recordStaticProviderHookCall,
  revokeProviderHookSession,
  revokeProviderHookSessionForRecovery,
} from './hook-attestation.js';
import { commitProviderInvocationStart, prepareProviderInvocation } from './invocation.js';
import { claimAttemptLease, claimRunLease, type AttemptLease, type RunLease } from './lease.js';
import { sha256Id } from '../workflow/canonical-json.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T2 = '2026-07-13T00:00:02.000Z';
const T3 = '2026-07-13T00:00:03.000Z';
const T4 = '2026-07-13T00:00:04.000Z';
const T20 = '2026-07-13T00:00:20.000Z';
const T30 = '2026-07-13T00:00:30.000Z';
const T50 = '2026-07-13T00:00:50.000Z';
const T60 = '2026-07-13T00:01:00.000Z';
const PROCESS_ID = 42_424;
const PROCESS_START = 'proc-start-000000012345';
const MIGRATIONS_DIR = fileURLToPath(new URL('../workspace/migrations', import.meta.url));
const HOOK_RACE_WORKER = fileURLToPath(new URL('./_test/hook-consume-worker.ts', import.meta.url));

let db: Db;
let tempRoot: string;
let workspaceRealpath: string;
let otherWorkspaceRealpath: string;
let runLease: RunLease;
let attemptLease: AttemptLease;
let invocationId: string;

const NATIVE_PAYLOAD_SCHEMA_DIGEST = digest('claude-hook-payload-v1');
const validatorRegistry = new ProviderHookPayloadValidatorRegistry([
  {
    schemaDigest: NATIVE_PAYLOAD_SCHEMA_DIGEST,
    validate: (payload) => {
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        throw new Error('expected a provider hook event object');
      }
    },
  },
]);

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function manifest(
  deliveryMode: 'nonce-capable' | 'static-session',
  identityScope: 'invocation' | 'effect' = 'invocation',
  overrides: Partial<ProviderHookManifest> = {},
): ProviderHookManifest {
  return {
    schemaVersion: 'beaver.hook-manifest/v1',
    manifestId: `claude-tool-guard-${identityScope}`,
    manifestVersion: '1.0.0',
    provider: 'anthropic',
    hookName: 'tool-guard',
    deliveryMode,
    identityScope,
    nativePayloadSchemaDigest: NATIVE_PAYLOAD_SCHEMA_DIGEST,
    ...overrides,
  };
}

function seedRuntime(target: Db): void {
  target.exec(`
    INSERT INTO projects (id, name, root_path, created_at)
      VALUES ('project-1', 'project', '${workspaceRealpath}', '${T0}');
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
       node_spec_hash, status, created_at, started_at)
      VALUES
      ('node-run-1', 'run-1', 'workflow-version-1', 'build', 0, 'agent',
       'sha256:node', 'RUNNING', '${T0}', '${T0}');
    INSERT INTO node_attempts
      (id, node_run_id, ordinal, idempotency_key, status, created_at)
      VALUES
      ('attempt-1', 'node-run-1', 1, 'attempt-key-1', 'PENDING', '${T0}');
  `);
}

function prepareHookInvocation(
  target: Db,
  ordinal: number,
  hookManifestDigests?: readonly `sha256:${string}`[],
) {
  return prepareProviderInvocation(target, {
    lease: attemptLease,
    now: T0,
    ordinal,
    requestedProvider: 'anthropic',
    requestedModel: 'claude-frontier',
    requestedProfileId: 'coder-frontier',
    policySnapshotHash: digest('policy'),
    routeManifest: {
      schemaVersion: 'beaver.route-manifest/v1',
      routeSetId: 'route-set-1',
      routerId: 'router-1',
      routerVersion: '1',
      catalogSnapshotDigest: digest('catalog'),
      policySnapshotHash: digest('policy'),
      selected: {
        provider: 'anthropic',
        model: 'claude-frontier',
        profileId: 'coder-frontier',
      },
    },
    promptManifest: {
      schemaVersion: 'beaver.prompt-manifest/v1',
      composerId: 'composer-1',
      composerVersion: '1',
      presetId: null,
      presetVersion: null,
      profileId: 'coder-frontier',
      registryDigest: digest('registry'),
      bundleDigest: digest('bundle'),
      deliveryDigest: digest('delivery'),
      components: [],
    },
    contextManifest: {
      schemaVersion: 'beaver.context-manifest/v1',
      manifestId: 'context-1',
      entries: [],
      totalByteLength: 0,
    },
    harnessManifest: {
      schemaVersion: 'beaver.harness-manifest/v1',
      harnessId: 'claude-code',
      harnessVersion: '1',
      adapterId: 'claude-adapter',
      adapterVersion: '1',
      toolManifestDigest: digest('tools'),
      sandboxPolicyDigest: digest('sandbox'),
      ...(hookManifestDigests === undefined ? {} : { hookManifestDigests }),
      capabilityLease: { id: 'capability-bootstrap', generation: 1 },
    },
    systemPrompt: {
      digest: digest('system'),
      artifactRef: `enc+test://sha256/${'a'.repeat(64)}`,
    },
    userPrompt: {
      digest: digest('user'),
      artifactRef: `enc+test://sha256/${'b'.repeat(64)}`,
    },
  });
}

function seedWorkspaceAndInvocation(target: Db): void {
  target.exec(`
    INSERT INTO attempt_workspaces
      (id, attempt_id, generation, repo_root_realpath, worktree_path,
       branch, base_commit, status, created_at, updated_at)
    VALUES
      ('workspace-1', 'attempt-1', 1, '${workspaceRealpath}',
       '${workspaceRealpath}', 'codex/hook-test', 'base-commit',
       'UNCERTAIN', '${T0}', '${T0}');
    UPDATE attempt_workspaces
       SET worktree_realpath = '${workspaceRealpath}',
           record_hash = '${digest('workspace-record')}',
           base_tree = 'base-tree', status = 'ALLOCATED', updated_at = '${T1}'
     WHERE id = 'workspace-1';
  `);
  const pinnedManifests = [
    manifest('static-session'),
    manifest('nonce-capable'),
    manifest('static-session', 'effect'),
    manifest('nonce-capable', 'effect'),
    manifest('static-session', 'invocation', {
      manifestId: 'claude-post-tool-observer',
      hookName: 'post-tool-observer',
    }),
  ];
  const hookManifestDigests = [...new Set(pinnedManifests.map(digestProviderHookManifest))].sort();
  const prepared = prepareHookInvocation(target, 1, hookManifestDigests);
  invocationId = prepared.invocationId;
  commitProviderInvocationStart(target, {
    lease: attemptLease,
    invocationId: prepared.invocationId,
    now: T1,
    providerRequestId: 'provider-request-1',
    providerSessionId: 'provider-session-1',
    providerProcessId: PROCESS_ID,
    providerProcessRef: PROCESS_START,
    providerSessionExpiresAt: T20,
  });
}

function issueSession(
  hookManifest: ProviderHookManifest = manifest('static-session'),
  options: {
    now?: string;
    ttlMs?: number;
    workspace?: string;
  } = {},
) {
  return issueProviderHookSession(db, {
    lease: attemptLease,
    invocationId,
    workspaceRealpath: options.workspace ?? workspaceRealpath,
    hookManifest,
    validatorRegistry,
    now: options.now ?? T1,
    ttlMs: options.ttlMs ?? 30_000,
  });
}

function observation(sessionToken: string, nativePayload: unknown, now = T3) {
  return {
    sessionToken,
    nativePayload,
    validatorRegistry,
    now,
    processId: PROCESS_ID,
    processStartMarker: PROCESS_START,
    workspaceRealpath,
  } as const;
}

async function prepareRuntimeEffect(effectId = 'effect-1'): Promise<void> {
  const capability = issueCapabilityLease(db, {
    leaseId: 'capability-1',
    schedulerLease: runLease,
    attemptLease,
    capabilities: ['tool.execute'],
    scope: { tools: ['shell'] },
    policySnapshotHash: 'sha256:policy',
    issuedAt: T1,
    expiresAt: T50,
  });
  const registry = new GuardRegistry(
    [
      {
        id: 'allow-hook-effect',
        phases: GUARD_PHASES,
        evaluate: () => ({ decision: 'allow', reasonCode: 'test.allow' }),
      },
    ],
    { timeoutMs: 100 },
  );
  const result = await prepareEffect(db, {
    receiptId: effectId,
    effectKey: `effect-key-${effectId}`,
    kind: 'tool.shell',
    request: {
      requiredCapability: 'tool.execute',
      requestedScope: { tools: ['shell'] },
      payload: { argv: ['git', 'status'] },
    },
    policySnapshotHash: 'sha256:policy',
    attemptLease,
    capability,
    registry,
    invocationId,
    now: T2,
  });
  expect(result.kind).toBe('prepared');
}

function expectHookCode(operation: () => unknown, code: string): void {
  try {
    operation();
    throw new Error(`expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(HookAttestationError);
    expect(error).toMatchObject({ code });
  }
}

function hookLedgerText(target: Db): string {
  const tables = [
    'hook_manifests',
    'provider_hook_sessions',
    'provider_hook_nonces',
    'provider_hook_static_effect_bindings',
    'provider_hook_calls',
  ];
  return JSON.stringify(
    tables.map((table) => ({ table, rows: target.prepare(`SELECT * FROM ${table}`).all() })),
  );
}

async function waitForFiles(paths: readonly string[], timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((candidate) => fs.existsSync(candidate))) {
    if (Date.now() >= deadline) throw new Error('hook race workers did not become ready');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function collectWorker(child: ChildProcessWithoutNullStreams): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (stdout += chunk));
    child.stderr.on('data', (chunk: string) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(`hook race worker exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as Record<string, string>);
      } catch {
        reject(new Error(`hook race worker returned malformed output: ${stdout}`));
      }
    });
  });
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-hook-attestation-'));
  const workspace = path.join(tempRoot, 'workspace');
  const otherWorkspace = path.join(tempRoot, 'other-workspace');
  fs.mkdirSync(workspace);
  fs.mkdirSync(otherWorkspace);
  workspaceRealpath = fs.realpathSync.native(workspace);
  otherWorkspaceRealpath = fs.realpathSync.native(otherWorkspace);
  db = openDb({ path: path.join(tempRoot, 'runtime.sqlite') });
  runMigrations(db);
  seedRuntime(db);
  runLease = claimRunLease(db, {
    runId: 'run-1',
    owner: 'scheduler-a',
    now: T0,
    ttlMs: 120_000,
    eligibleStatuses: ['RUNNING'],
  });
  attemptLease = claimAttemptLease(db, {
    attemptId: 'attempt-1',
    owner: 'worker-a',
    runLease,
    now: T0,
    ttlMs: 60_000,
  });
  seedWorkspaceAndInvocation(db);
});

afterEach(() => {
  closeDb(db);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('010 migration durability', () => {
  it('rolls SQL and marker back together at the runner fault boundary', () => {
    const target = openDb({ path: path.join(tempRoot, 'migration-fault.sqlite') });
    try {
      expect(() =>
        runMigrations(target, MIGRATIONS_DIR, {
          afterRunnerSqlBeforeMarker: (name) => {
            if (name === '010_hook_runtime') throw new Error('kill-after-010-sql');
          },
        }),
      ).toThrow('kill-after-010-sql');
      expect(
        target.prepare("SELECT 1 FROM _migrations WHERE name = '010_hook_runtime'").get(),
      ).toBeUndefined();
      expect(
        target
          .prepare(
            "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'hook_manifests'",
          )
          .get(),
      ).toBeUndefined();

      const retry = runMigrations(target, MIGRATIONS_DIR);
      expect(retry.applied[0]).toBe('010_hook_runtime');
      expect(
        target
          .prepare(
            "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'hook_manifests'",
          )
          .get(),
      ).toEqual({ present: 1 });
    } finally {
      closeDb(target);
    }
  });
});

describe('provider hook session issuance', () => {
  it('pins exact DB identities, clamps expiry, and stores only bearer digests', () => {
    const issued = issueSession(manifest('static-session'), {
      ttlMs: 60_000,
    });

    expect(issued).toMatchObject({
      runId: 'run-1',
      nodeRunId: 'node-run-1',
      attemptId: 'attempt-1',
      invocationId,
      providerSessionId: 'provider-session-1',
      processId: PROCESS_ID,
      processStartMarker: PROCESS_START,
      workspaceId: 'workspace-1',
      workspaceRealpath,
      attemptLeaseOwner: 'worker-a',
      attemptLeaseEpoch: attemptLease.epoch,
      attemptLeaseExpiresAtIssue: T60,
      invocationSessionExpiresAt: T20,
      deliveryMode: 'static-session',
      identityScope: 'invocation',
      status: 'ACTIVE',
      expiresAt: T20,
    });
    expect(issued.sessionToken).toMatch(/^bhk1\.[A-Za-z0-9_-]{43}$/);

    const stored = db
      .prepare(
        `SELECT token_digest, provider_session_id, child_process_id,
                child_process_start_marker, workspace_realpath,
                attempt_lease_owner, attempt_lease_epoch, expires_at
         FROM provider_hook_sessions WHERE id = ?`,
      )
      .get(issued.sessionId);
    expect(stored).toMatchObject({
      provider_session_id: 'provider-session-1',
      child_process_id: PROCESS_ID,
      child_process_start_marker: PROCESS_START,
      workspace_realpath: workspaceRealpath,
      attempt_lease_owner: 'worker-a',
      attempt_lease_epoch: attemptLease.epoch,
      expires_at: T20,
    });
    expect(stored).not.toMatchObject({ token_digest: issued.sessionToken });
    expect(hookLedgerText(db)).not.toContain(issued.sessionToken);
    expect(() =>
      db
        .prepare('UPDATE provider_invocations SET provider_session_expires_at = ? WHERE id = ?')
        .run(T50, invocationId),
    ).toThrow(/provider session deadline is immutable/);
  });

  it('requires immutable harness membership and a configured payload validator', () => {
    const unpinned = manifest('static-session', 'invocation', {
      manifestId: 'unapproved-provider-hook',
      manifestVersion: '1',
    });
    expectHookCode(() => issueSession(unpinned), 'HOOK_MANIFEST_NOT_PINNED');
    expectHookCode(
      () =>
        issueProviderHookSession(db, {
          lease: attemptLease,
          invocationId,
          workspaceRealpath,
          hookManifest: manifest('static-session'),
          validatorRegistry: new ProviderHookPayloadValidatorRegistry([]),
          now: T1,
          ttlMs: 1_000,
        }),
      'HOOK_PAYLOAD_SCHEMA_UNAVAILABLE',
    );
    expect(db.prepare('SELECT count(*) AS count FROM provider_hook_sessions').get()).toEqual({
      count: 0,
    });
  });

  it('treats a legacy harness with no hook manifest field as an empty allow-list', () => {
    const legacy = prepareHookInvocation(db, 2);
    expect(legacy.canonicalSnapshotJson).not.toContain('hookManifestDigests');
    commitProviderInvocationStart(db, {
      lease: attemptLease,
      invocationId: legacy.invocationId,
      now: T1,
      providerRequestId: 'provider-request-legacy-hooks',
      providerSessionId: 'provider-session-legacy-hooks',
      providerProcessId: PROCESS_ID + 1,
      providerProcessRef: 'legacy-hook-process-start',
      providerSessionExpiresAt: T20,
    });

    expectHookCode(
      () =>
        issueProviderHookSession(db, {
          lease: attemptLease,
          invocationId: legacy.invocationId,
          workspaceRealpath,
          hookManifest: manifest('static-session'),
          validatorRegistry,
          now: T1,
          ttlMs: 1_000,
        }),
      'HOOK_MANIFEST_NOT_PINNED',
    );
    expect(db.prepare('SELECT count(*) AS count FROM provider_hook_sessions').get()).toEqual({
      count: 0,
    });
  });

  it('rejects incomplete invocation identity, non-realpath aliases, and a second active session', () => {
    const issued = issueSession();
    expectHookCode(() => issueSession(), 'HOOK_SESSION_ALREADY_ACTIVE');
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_sessions').get()).toEqual({
      count: 1,
    });

    revokeProviderHookSession(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      reasonCode: 'test-rotation',
    });
    db.prepare('UPDATE provider_invocations SET provider_process_ref = NULL WHERE id = ?').run(
      invocationId,
    );
    expectHookCode(
      () => issueSession(manifest('static-session'), { now: T3 }),
      'HOOK_INVOCATION_IDENTITY_INCOMPLETE',
    );

    const alias = path.join(tempRoot, 'workspace-alias');
    fs.symlinkSync(workspaceRealpath, alias, 'dir');
    expectHookCode(
      () => issueSession(manifest('static-session'), { now: T3, workspace: alias }),
      'HOOK_WORKSPACE_IDENTITY_MISMATCH',
    );
  });

  it('freezes a manifest ID/version and rejects changed bytes on a later session', () => {
    const originalManifest = manifest('static-session');
    const issued = issueSession(originalManifest);
    revokeProviderHookSession(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      reasonCode: 'manifest-test',
    });

    expectHookCode(
      () =>
        issueSession(
          manifest('nonce-capable', 'invocation', {
            manifestId: originalManifest.manifestId,
            manifestVersion: originalManifest.manifestVersion,
          }),
          { now: T3 },
        ),
      'HOOK_MANIFEST_VERSION_CONFLICT',
    );
    expect(() => db.prepare("UPDATE hook_manifests SET provider = 'evil'").run()).toThrow();
    expect(() => db.prepare('DELETE FROM hook_manifests').run()).toThrow();
  });

  it('scopes active-session uniqueness to one exact hook manifest', () => {
    const preTool = issueSession(manifest('static-session'));
    const postTool = issueSession(
      manifest('static-session', 'invocation', {
        manifestId: 'claude-post-tool-observer',
        hookName: 'post-tool-observer',
      }),
      { now: T2 },
    );

    expect(postTool.sessionId).not.toBe(preTool.sessionId);
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_sessions').get()).toEqual({
      count: 2,
    });
    expectHookCode(
      () =>
        issueSession(
          manifest('static-session', 'invocation', {
            manifestId: 'claude-post-tool-observer',
            hookName: 'post-tool-observer',
          }),
          { now: T3 },
        ),
      'HOOK_SESSION_ALREADY_ACTIVE',
    );
  });
});

describe('fail-closed hook observations', () => {
  it('rejects backdated and schema-invalid native calls before writing a call', () => {
    const issued = issueSession();
    expectHookCode(
      () =>
        recordStaticProviderHookCall(
          db,
          observation(issued.sessionToken, { event: 'backdated' }, T0),
        ),
      'HOOK_INVALID_INPUT',
    );
    expectHookCode(
      () =>
        recordStaticProviderHookCall(db, observation(issued.sessionToken, 'not-an-event-object')),
      'HOOK_NATIVE_PAYLOAD_INVALID',
    );
    expect(db.prepare('SELECT count(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 0,
    });
  });

  it('rejects wrong token, PID, process start, workspace, and stale epoch with zero calls', () => {
    const issued = issueSession();
    const payload = { event: 'PreToolUse', tool: 'shell' };
    const valid = observation(issued.sessionToken, payload);

    expectHookCode(
      () =>
        recordStaticProviderHookCall(db, {
          ...valid,
          sessionToken: 'bhk1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        }),
      'HOOK_TOKEN_REJECTED',
    );
    expectHookCode(
      () => recordStaticProviderHookCall(db, { ...valid, processId: PROCESS_ID + 1 }),
      'HOOK_SESSION_IDENTITY_MISMATCH',
    );
    expectHookCode(
      () => recordStaticProviderHookCall(db, { ...valid, processStartMarker: 'reused-pid' }),
      'HOOK_SESSION_IDENTITY_MISMATCH',
    );
    expectHookCode(
      () =>
        recordStaticProviderHookCall(db, {
          ...valid,
          workspaceRealpath: otherWorkspaceRealpath,
        }),
      'HOOK_SESSION_IDENTITY_MISMATCH',
    );

    db.prepare(
      `UPDATE node_attempts
       SET lease_epoch = lease_epoch + 1, lease_owner = 'worker-b'
       WHERE id = 'attempt-1'`,
    ).run();
    expectHookCode(() => recordStaticProviderHookCall(db, valid), 'HOOK_SESSION_IDENTITY_MISMATCH');
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 0,
    });
  });

  it('rejects deadline equality and revoked sessions without writing a call', () => {
    const expiring = issueSession(manifest('static-session'), {
      ttlMs: 2_000,
    });
    expectHookCode(
      () =>
        recordStaticProviderHookCall(db, observation(expiring.sessionToken, { event: 'stop' }, T3)),
      'HOOK_SESSION_EXPIRED',
    );

    const expired = expireProviderHookSession(db, {
      sessionId: expiring.sessionId,
      now: T3,
    });
    expect(expired).toMatchObject({ status: 'EXPIRED', replayed: false });
    expect(expireProviderHookSession(db, { sessionId: expiring.sessionId, now: T4 })).toMatchObject(
      { status: 'EXPIRED', replayed: true },
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 0,
    });
  });

  it('requires exact realpath text instead of accepting a symlink alias', () => {
    const issued = issueSession();
    const alias = path.join(tempRoot, 'hook-cwd-alias');
    fs.symlinkSync(workspaceRealpath, alias, 'dir');
    expectHookCode(
      () =>
        recordStaticProviderHookCall(db, {
          ...observation(issued.sessionToken, { event: 'stop' }),
          workspaceRealpath: alias,
        }),
      'HOOK_WORKSPACE_IDENTITY_MISMATCH',
    );
  });

  it('rejects committed provider-session or process drift after issuance', () => {
    const issued = issueSession();
    db.prepare(
      `UPDATE provider_invocations
       SET provider_session_id = 'provider-session-hijacked',
           provider_process_ref = 'proc-start-reused'
       WHERE id = ?`,
    ).run(invocationId);

    expectHookCode(
      () =>
        recordStaticProviderHookCall(
          db,
          observation(issued.sessionToken, { event: 'after-provider-drift' }),
        ),
      'HOOK_SESSION_IDENTITY_MISMATCH',
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 0,
    });
  });
});

describe('nonce-capable hook calls', () => {
  it('atomically consumes once, rejects replay, and stores no raw bearer or payload', () => {
    const issued = issueSession(manifest('nonce-capable'));
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      ttlMs: 10_000,
    });
    const payload = {
      event: 'PreToolUse',
      secret: 'NATIVE_PAYLOAD_SECRET_MUST_NOT_ENTER_SQLITE',
      stdinRunId: 'forged-run',
    };
    const first = consumeProviderHookNonce(db, {
      ...observation(issued.sessionToken, payload),
      nonce: nonce.nonce,
    });

    expect(first).toMatchObject({
      sessionId: issued.sessionId,
      nonceId: nonce.nonceId,
      runId: 'run-1',
      nodeRunId: 'node-run-1',
      attemptId: 'attempt-1',
      invocationId,
      effectReceiptId: null,
      attestationScope: 'one-time-nonce',
      oneTime: true,
      nativePayloadDigest: digestHookNativePayload(payload),
    });
    expectHookCode(
      () =>
        consumeProviderHookNonce(db, {
          ...observation(issued.sessionToken, { ...payload, secret: 'changed' }),
          nonce: nonce.nonce,
        }),
      'HOOK_NONCE_REPLAY',
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 1,
    });
    const ledger = hookLedgerText(db);
    expect(ledger).not.toContain(issued.sessionToken);
    expect(ledger).not.toContain(nonce.nonce);
    expect(ledger).not.toContain('NATIVE_PAYLOAD_SECRET_MUST_NOT_ENTER_SQLITE');
    expect(ledger).not.toContain('forged-run');
  });

  it('enforces the consume CAS across independent SQLite connections', () => {
    const issued = issueSession(manifest('nonce-capable'));
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      ttlMs: 10_000,
    });
    const second = openDb({ path: path.join(tempRoot, 'runtime.sqlite') });
    try {
      const callInput = {
        ...observation(issued.sessionToken, { event: 'PreToolUse', request: 1 }),
        nonce: nonce.nonce,
      };
      const winner = consumeProviderHookNonce(db, callInput);
      expect(winner.oneTime).toBe(true);
      expectHookCode(() => consumeProviderHookNonce(second, callInput), 'HOOK_NONCE_REPLAY');
      expect(second.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
        count: 1,
      });
    } finally {
      closeDb(second);
    }
  });

  it('does not change the connection-wide busy_timeout while serializing consumption', () => {
    const issued = issueSession(manifest('nonce-capable'));
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      ttlMs: 10_000,
    });
    const connection = openDb({
      path: path.join(tempRoot, 'runtime.sqlite'),
      busyTimeoutMs: 0,
    });
    try {
      expect(connection.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 0 });
      expect(
        consumeProviderHookNonce(connection, {
          ...observation(issued.sessionToken, { event: 'busy-timeout-invariant' }),
          nonce: nonce.nonce,
        }),
      ).toMatchObject({ oneTime: true });
      expect(connection.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 0 });
    } finally {
      closeDb(connection);
    }
  });

  it('returns a typed busy result without changing timeout policy under unrelated contention', () => {
    const issued = issueSession(manifest('nonce-capable'));
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      ttlMs: 10_000,
    });
    const databasePath = path.join(tempRoot, 'runtime.sqlite');
    const blocker = openDb({ path: databasePath });
    const contender = openDb({ path: databasePath, busyTimeoutMs: 0 });
    try {
      blocker.exec('BEGIN IMMEDIATE');
      expectHookCode(
        () =>
          consumeProviderHookNonce(contender, {
            ...observation(issued.sessionToken, { event: 'unrelated-writer-lock' }),
            nonce: nonce.nonce,
          }),
        'HOOK_LEDGER_BUSY',
      );
      expect(contender.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 0 });
      expect(contender.isTransaction).toBe(false);
    } finally {
      if (blocker.isTransaction) blocker.exec('ROLLBACK');
      closeDb(contender);
      closeDb(blocker);
    }
    expect(
      db.prepare('SELECT consumed_at FROM provider_hook_nonces WHERE id = ?').get(nonce.nonceId),
    ).toEqual({ consumed_at: null });
  });

  it('lets exactly one of two released child processes consume a nonce', async () => {
    const issued = issueSession(manifest('nonce-capable'));
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      ttlMs: 10_000,
    });
    const go = path.join(tempRoot, 'race-go');
    const ready = [path.join(tempRoot, 'race-ready-a'), path.join(tempRoot, 'race-ready-b')];
    const children = ready.map((readyPath) =>
      spawn(process.execPath, ['--import=tsx', HOOK_RACE_WORKER], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          BEAVER_TEST_DB: path.join(tempRoot, 'runtime.sqlite'),
          BEAVER_TEST_READY: readyPath,
          BEAVER_TEST_GO: go,
          BEAVER_TEST_SESSION_TOKEN: issued.sessionToken,
          BEAVER_TEST_NONCE: nonce.nonce,
          BEAVER_TEST_SCHEMA_DIGEST: NATIVE_PAYLOAD_SCHEMA_DIGEST,
          BEAVER_TEST_NOW: T3,
          BEAVER_TEST_PROCESS_ID: String(PROCESS_ID),
          BEAVER_TEST_PROCESS_START: PROCESS_START,
          BEAVER_TEST_WORKSPACE: workspaceRealpath,
          BEAVER_TEST_BUSY_TIMEOUT_MS: '0',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    );
    try {
      const outputs = children.map(collectWorker);
      await waitForFiles(ready);
      fs.writeFileSync(go, 'go', { encoding: 'utf8', mode: 0o600 });
      const results = await Promise.all(outputs);
      if (results.some(({ code }) => code === 'UNEXPECTED')) {
        throw new Error(`unexpected hook race result: ${JSON.stringify(results)}`);
      }
      expect(results.map(({ kind }) => kind).sort()).toEqual(['error', 'success']);
      expect(results.find(({ kind }) => kind === 'error')).toMatchObject({
        code: 'HOOK_NONCE_REPLAY',
      });
      expect(db.prepare('SELECT count(*) AS count FROM provider_hook_calls').get()).toEqual({
        count: 1,
      });
      expect(
        db
          .prepare(
            `SELECT consumed_at, consumer_call_id
             FROM provider_hook_nonces WHERE id = ?`,
          )
          .get(nonce.nonceId),
      ).toEqual({
        consumed_at: T3,
        consumer_call_id: results.find(({ kind }) => kind === 'success')?.callId,
      });
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  it('derives an effect-scoped nonce identity from the fenced issuance row', async () => {
    await prepareRuntimeEffect();
    const issued = issueSession(manifest('nonce-capable', 'effect'), { now: T2 });
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      effectReceiptId: 'effect-1',
      now: T3,
      ttlMs: 10_000,
    });
    const call = consumeProviderHookNonce(db, {
      ...observation(
        issued.sessionToken,
        { event: 'PreToolUse', effectId: 'stdin-forged-effect' },
        T4,
      ),
      nonce: nonce.nonce,
    });

    expect(call).toMatchObject({
      invocationId,
      effectReceiptId: 'effect-1',
      attestationScope: 'one-time-nonce',
      oneTime: true,
    });
    expect(hookLedgerText(db)).not.toContain('stdin-forged-effect');
  });

  it('rolls nonce consumption back if the bound effect is no longer PREPARED', async () => {
    await prepareRuntimeEffect();
    const issued = issueSession(manifest('nonce-capable', 'effect'), { now: T2 });
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      effectReceiptId: 'effect-1',
      now: T3,
      ttlMs: 10_000,
    });
    db.prepare(
      `UPDATE effect_receipts
       SET status = 'FAILED', completed_at = '${T4}', updated_at = '${T4}'
       WHERE id = 'effect-1'`,
    ).run();

    expect(() =>
      consumeProviderHookNonce(db, {
        ...observation(issued.sessionToken, { event: 'too-late' }, T4),
        nonce: nonce.nonce,
      }),
    ).toThrow();
    expect(
      db
        .prepare(
          'SELECT consumed_at, consumer_call_id, consumed_payload_digest FROM provider_hook_nonces WHERE id = ?',
        )
        .get(nonce.nonceId),
    ).toEqual({
      consumed_at: null,
      consumer_call_id: null,
      consumed_payload_digest: null,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 0,
    });
  });

  it('rejects expired and wrong-session nonces before any call record', () => {
    const issued = issueSession(manifest('nonce-capable'));
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      ttlMs: 1_000,
    });
    expectHookCode(
      () =>
        consumeProviderHookNonce(db, {
          ...observation(issued.sessionToken, { event: 'late' }, T3),
          nonce: nonce.nonce,
        }),
      'HOOK_NONCE_EXPIRED',
    );
    expectHookCode(
      () =>
        consumeProviderHookNonce(db, {
          ...observation(issued.sessionToken, { event: 'wrong' }, T3),
          nonce: 'bhn1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        }),
      'HOOK_NONCE_REJECTED',
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 0,
    });
  });
});

describe('static-session hook calls', () => {
  it('uses a fenced payload binding for effect identity and honestly records repeat calls', async () => {
    await prepareRuntimeEffect();
    const issued = issueSession(manifest('static-session', 'effect'));
    const nativePayload = {
      event: 'PreToolUse',
      runId: 'stdin-forged-run',
      attemptId: 'stdin-forged-attempt',
      effectId: 'stdin-forged-effect',
      tool: { name: 'shell', input: ['git', 'status'] },
    };
    const binding = bindStaticProviderHookEffect(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      effectReceiptId: 'effect-1',
      nativePayload,
      validatorRegistry,
      now: T2,
    });
    expect(binding).toMatchObject({ effectReceiptId: 'effect-1', replayed: false });
    expect(
      bindStaticProviderHookEffect(db, {
        lease: attemptLease,
        sessionId: issued.sessionId,
        effectReceiptId: 'effect-1',
        nativePayload,
        validatorRegistry,
        now: T2,
      }),
    ).toMatchObject({ bindingId: binding.bindingId, replayed: true });
    await prepareRuntimeEffect('effect-2');
    expectHookCode(
      () =>
        bindStaticProviderHookEffect(db, {
          lease: attemptLease,
          sessionId: issued.sessionId,
          effectReceiptId: 'effect-2',
          nativePayload,
          validatorRegistry,
          now: T2,
        }),
      'HOOK_EFFECT_BINDING_CONFLICT',
    );

    const first = recordStaticProviderHookCall(
      db,
      observation(issued.sessionToken, nativePayload, T3),
    );
    const second = recordStaticProviderHookCall(
      db,
      observation(issued.sessionToken, nativePayload, T4),
    );
    expect(first).toMatchObject({
      runId: 'run-1',
      attemptId: 'attempt-1',
      invocationId,
      effectReceiptId: 'effect-1',
      attestationScope: 'session',
      oneTime: false,
    });
    expect(second.callId).not.toBe(first.callId);
    expect(second).toMatchObject({
      effectReceiptId: 'effect-1',
      attestationScope: 'session',
      oneTime: false,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 2,
    });
    const ledger = hookLedgerText(db);
    expect(ledger).not.toContain('stdin-forged-run');
    expect(ledger).not.toContain('stdin-forged-attempt');
    expect(ledger).not.toContain('stdin-forged-effect');
  });

  it('fails closed when no authoritative effect binding matches native stdin', async () => {
    await prepareRuntimeEffect();
    const issued = issueSession(manifest('static-session', 'effect'));
    expectHookCode(
      () =>
        recordStaticProviderHookCall(db, observation(issued.sessionToken, { event: 'unbound' })),
      'HOOK_EFFECT_BINDING_REQUIRED',
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM provider_hook_calls').get()).toEqual({
      count: 0,
    });
  });

  it('rejects a binding to an effect outside the attested invocation', async () => {
    await prepareRuntimeEffect();
    db.prepare(
      `UPDATE effect_receipts
       SET status = 'FAILED', completed_at = '${T3}', updated_at = '${T3}'
       WHERE id = 'effect-1'`,
    ).run();
    const issued = issueSession(manifest('static-session', 'effect'));
    expectHookCode(
      () =>
        bindStaticProviderHookEffect(db, {
          lease: attemptLease,
          sessionId: issued.sessionId,
          effectReceiptId: 'effect-1',
          nativePayload: { event: 'terminal-effect' },
          validatorRegistry,
          now: T3,
        }),
      'HOOK_EFFECT_IDENTITY_REJECTED',
    );
  });
});

describe('revocation, expiry, and recovery authority', () => {
  it('revokes through the live attempt fence and makes exact replay idempotent', () => {
    const issued = issueSession();
    const revoked = revokeProviderHookSession(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      reasonCode: 'provider-exit',
    });
    expect(revoked).toMatchObject({
      status: 'REVOKED',
      terminalAuthority: 'LIVE_ATTEMPT_FENCE',
      terminalReason: 'provider-exit',
      replayed: false,
    });
    expectHookCode(
      () =>
        revokeProviderHookSession(db, {
          lease: attemptLease,
          sessionId: issued.sessionId,
          now: T3,
          reasonCode: 'changed-on-replay',
        }),
      'HOOK_SESSION_INACTIVE',
    );
    expect(
      revokeProviderHookSession(db, {
        lease: attemptLease,
        sessionId: issued.sessionId,
        now: T3,
        reasonCode: 'provider-exit',
      }),
    ).toMatchObject({ status: 'REVOKED', terminalReason: 'provider-exit', replayed: true });
    expectHookCode(
      () => expireProviderHookSession(db, { sessionId: issued.sessionId, now: T30 }),
      'HOOK_SESSION_INACTIVE',
    );
    expectHookCode(
      () =>
        recordStaticProviderHookCall(
          db,
          observation(issued.sessionToken, { event: 'after-revoke' }),
        ),
      'HOOK_SESSION_INACTIVE',
    );
  });

  it('allows recovery revoke only after DB-proven lease supersession', () => {
    const issued = issueSession();
    expectHookCode(
      () =>
        revokeProviderHookSessionForRecovery(db, {
          sessionId: issued.sessionId,
          now: T2,
          reasonCode: 'recovery-takeover',
        }),
      'HOOK_RECOVERY_NOT_PROVEN',
    );
    db.prepare(
      `UPDATE node_attempts
       SET lease_owner = 'worker-b', lease_epoch = lease_epoch + 1,
           lease_expires_at = '${T60}'
       WHERE id = 'attempt-1'`,
    ).run();
    const recovered = revokeProviderHookSessionForRecovery(db, {
      sessionId: issued.sessionId,
      now: T2,
      reasonCode: 'recovery-takeover',
    });
    expect(recovered).toMatchObject({
      status: 'REVOKED',
      terminalAuthority: 'RECOVERY_SUPERSESSION',
      replayed: false,
    });
    expect(
      revokeProviderHookSessionForRecovery(db, {
        sessionId: issued.sessionId,
        now: T3,
        reasonCode: 'recovery-takeover',
      }),
    ).toMatchObject({ status: 'REVOKED', replayed: true });
  });

  it('rejects early expiry and enforces ACTIVE to one terminal state in SQL', () => {
    const issued = issueSession();
    expectHookCode(
      () => expireProviderHookSession(db, { sessionId: issued.sessionId, now: T2 }),
      'HOOK_RECOVERY_NOT_PROVEN',
    );
    expect(() =>
      db
        .prepare(
          `UPDATE provider_hook_sessions
         SET status = 'ACTIVE', terminal_at = '${T2}',
             terminal_authority = 'CLOCK_EXPIRY', terminal_reason = 'forged'
         WHERE id = ?`,
        )
        .run(issued.sessionId),
    ).toThrow();
    expect(() =>
      db.prepare("UPDATE provider_hook_sessions SET token_digest = 'sha256:forged'").run(),
    ).toThrow();
    expect(() => db.prepare('DELETE FROM provider_hook_sessions').run()).toThrow();
  });
});

describe('append-only SQL boundaries', () => {
  it('cannot commit a consumed nonce without its matching immutable call row', () => {
    const issued = issueSession(manifest('nonce-capable'));
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      ttlMs: 10_000,
    });

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE provider_hook_nonces
         SET consumed_at = ?, consumer_call_id = ?, consumed_payload_digest = ?
         WHERE id = ?`,
      ).run(T3, 'orphan-hook-call', digestHookNativePayload({ event: 'orphan' }), nonce.nonceId);
      expect(() => db.exec('COMMIT')).toThrow(/FOREIGN KEY constraint failed/);
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
    expect(
      db
        .prepare('SELECT consumed_at, consumer_call_id FROM provider_hook_nonces WHERE id = ?')
        .get(nonce.nonceId),
    ).toEqual({ consumed_at: null, consumer_call_id: null });
  });

  it('prevents nonce re-consumption and hook call mutation/deletion', () => {
    const issued = issueSession(manifest('nonce-capable'));
    const nonce = issueProviderHookNonce(db, {
      lease: attemptLease,
      sessionId: issued.sessionId,
      now: T2,
      ttlMs: 10_000,
    });
    const call = consumeProviderHookNonce(db, {
      ...observation(issued.sessionToken, { event: 'immutable' }),
      nonce: nonce.nonce,
    });

    expect(() =>
      db
        .prepare(
          `UPDATE provider_hook_nonces
         SET consumed_at = '${T4}', consumer_call_id = 'forged',
             consumed_payload_digest = '${digest('forged')}'
         WHERE id = ?`,
        )
        .run(nonce.nonceId),
    ).toThrow();
    expect(() =>
      db.prepare("UPDATE provider_hook_calls SET run_id = 'run-1' WHERE id = ?").run(call.callId),
    ).toThrow();
    expect(() =>
      db.prepare('DELETE FROM provider_hook_calls WHERE id = ?').run(call.callId),
    ).toThrow();
    expect(() =>
      db.prepare('DELETE FROM provider_hook_nonces WHERE id = ?').run(nonce.nonceId),
    ).toThrow();
  });
});
