import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { sha256Id } from '../workflow/canonical-json.js';
import { closeDb, openDb, type Db } from '../workspace/db.js';
import { runMigrations } from '../workspace/migrate.js';

import {
  commitProviderInvocationStart,
  prepareProviderInvocation,
  type PrepareProviderInvocationInput,
} from './invocation.js';
import { claimAttemptLease, claimRunLease, type AttemptLease, type RunLease } from './lease.js';
import {
  completeProviderInvocationUsage,
  markProviderInvocationUncertain,
  planProviderCompletionRecovery,
  readProviderUsageCompletion,
  type CompleteProviderInvocationUsageInput,
} from './usage.js';

const T0 = '2026-07-13T00:00:00.000Z';
const T1 = '2026-07-13T00:00:01.000Z';
const T2 = '2026-07-13T00:00:02.000Z';
const T3 = '2026-07-13T00:00:03.000Z';
const T4 = '2026-07-13T00:00:04.000Z';
const T5 = '2026-07-13T00:00:05.000Z';
const T6 = '2026-07-13T00:00:06.000Z';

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

function snapshotInput(lease: AttemptLease): PrepareProviderInvocationInput {
  const policySnapshotHash = digest('policy-v1');
  return {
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
      composerId: 'prompt-composer',
      composerVersion: '1.0.0',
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
      harnessVersion: '2.1.0',
      adapterId: 'beaver-anthropic',
      adapterVersion: '1.0.0',
      toolManifestDigest: digest('tools'),
      sandboxPolicyDigest: digest('sandbox'),
      capabilityLease: { id: 'capability-1', generation: 1 },
    },
    systemPrompt: { digest: digest('system'), artifactRef: encryptedRef('system') },
    userPrompt: { digest: digest('user'), artifactRef: encryptedRef('user') },
  };
}

interface RunningFixture {
  readonly runLease: RunLease;
  readonly lease: AttemptLease;
  readonly invocationId: string;
}

function startInvocation(
  target = db,
  options: { providerRequestId?: string; attemptTtlMs?: number } = {},
): RunningFixture {
  const runLease = claimRunLease(target, {
    runId: 'run-1',
    owner: 'scheduler-a',
    now: T0,
    ttlMs: 60_000,
    eligibleStatuses: ['RUNNING'],
  });
  const lease = claimAttemptLease(target, {
    attemptId: 'attempt-1',
    owner: 'worker-a',
    runLease,
    now: T0,
    ttlMs: options.attemptTtlMs ?? 30_000,
  });
  const prepared = prepareProviderInvocation(target, snapshotInput(lease));
  commitProviderInvocationStart(target, {
    lease,
    invocationId: prepared.invocationId,
    now: T2,
    ...(options.providerRequestId !== undefined
      ? { providerRequestId: options.providerRequestId }
      : {}),
  });
  return { runLease, lease, invocationId: prepared.invocationId };
}

function completionInput(
  fixture: Pick<RunningFixture, 'lease' | 'invocationId'>,
  overrides: Partial<CompleteProviderInvocationUsageInput> = {},
): CompleteProviderInvocationUsageInput {
  const base: CompleteProviderInvocationUsageInput = {
    lease: fixture.lease,
    invocationId: fixture.invocationId,
    now: T4,
    providerRequestId: 'request-1',
    observedProvider: 'anthropic',
    observedModel: 'claude-frontier-20260713',
    terminalStatus: 'SUCCEEDED',
    providerResultStatus: 'success',
    resultDigest: digest('provider-result'),
    resultArtifactRef: 'transcript-1',
    collectionMethod: 'inline-response',
    usage: {
      authority: 'authoritative',
      source: { sourceId: 'anthropic-response', sourceVersion: '2026-07-01' },
      tokens: {
        inputTokens: 1_000,
        outputTokens: 200,
        cacheReadInputTokens: 100,
        cacheWriteInputTokens: 50,
      },
    },
    rate: {
      schemaVersion: 'beaver.usd-rate/v1',
      kind: 'token-rate',
      source: 'anthropic-rate-card',
      version: '2026-07-01',
      effectiveAt: T0,
      currency: 'USD',
      inputUsdPerMillion: 10,
      outputUsdPerMillion: 20,
      cacheReadUsdPerMillion: 1,
      cacheWriteUsdPerMillion: 12,
    },
    observedAt: T3,
  };
  return { ...base, ...overrides };
}

beforeEach(() => {
  db = openDb({ path: ':memory:' });
  runMigrations(db);
  seedRuntime(db);
});

afterEach(() => closeDb(db));

describe('provider completion usage provenance', () => {
  it('atomically records authoritative tokens, cache counts, rate provenance, and USD', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    const receipt = completeProviderInvocationUsage(db, completionInput(fixture));

    expect(receipt).toMatchObject({
      invocationStatus: 'SUCCEEDED',
      providerRequestId: 'request-1',
      replayed: false,
      usageObservation: {
        usage: {
          authority: 'authoritative',
          tokens: {
            inputTokens: 1_000,
            outputTokens: 200,
            cacheReadInputTokens: 100,
            cacheWriteInputTokens: 50,
          },
        },
      },
      costReceipt: {
        totalUsd: 0.0132,
        rate: {
          manifest: {
            source: 'anthropic-rate-card',
            version: '2026-07-01',
            effectiveAt: T0,
          },
        },
      },
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
      count: 1,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_cost_receipts').get()).toEqual({
      count: 1,
    });
    expect(readProviderUsageCompletion(db, fixture.invocationId)).toEqual({
      ...receipt,
      replayed: false,
    });
  });

  it('keeps unavailable usage unknown with no numeric cost row', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    const receipt = completeProviderInvocationUsage(
      db,
      completionInput(fixture, {
        usage: {
          authority: 'unavailable',
          source: { sourceId: 'provider-adapter', sourceVersion: '1.0.0' },
          tokens: null,
        },
        rate: null,
      }),
    );

    expect(receipt.usageObservation.usage).toEqual(
      expect.objectContaining({ authority: 'unavailable', tokens: null }),
    );
    expect(receipt.costReceipt).toBeNull();
    expect(db.prepare('SELECT input_tokens FROM usage_observations').get()).toEqual({
      input_tokens: null,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_cost_receipts').get()).toEqual({
      count: 0,
    });
  });

  it('keeps an actual zero-token call numeric and distinct from unavailable', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    const receipt = completeProviderInvocationUsage(
      db,
      completionInput(fixture, {
        usage: {
          authority: 'authoritative',
          source: { sourceId: 'anthropic-response', sourceVersion: '2026-07-01' },
          tokens: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
          },
        },
      }),
    );

    expect(receipt.usageObservation.usage.tokens).toEqual(
      expect.objectContaining({ inputTokens: 0, outputTokens: 0 }),
    );
    expect(receipt.costReceipt?.totalUsd).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_cost_receipts').get()).toEqual({
      count: 1,
    });
  });

  it('pins a provider-reported USD total without inventing a token rate', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    const receipt = completeProviderInvocationUsage(
      db,
      completionInput(fixture, {
        rate: {
          schemaVersion: 'beaver.usd-rate/v1',
          kind: 'provider-reported',
          source: 'anthropic-response',
          version: '2026-07-01',
          effectiveAt: T0,
          currency: 'USD',
          reportedUsd: 0.123456,
        },
      }),
    );

    expect(receipt.costReceipt).toMatchObject({
      totalUsd: 0.123456,
      rate: { manifest: { kind: 'provider-reported', reportedUsd: 0.123456 } },
    });
  });

  it('rejects provider-reported USD precision that cannot round-trip through the ledger', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    expect(() =>
      completeProviderInvocationUsage(
        db,
        completionInput(fixture, {
          rate: {
            schemaVersion: 'beaver.usd-rate/v1',
            kind: 'provider-reported',
            source: 'anthropic-response',
            version: '2026-07-01',
            effectiveAt: T0,
            currency: 'USD',
            reportedUsd: 0.1234567890123,
          },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'USAGE_INVALID_INPUT' }));
    expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
      count: 0,
    });
  });

  it('binds a request ID first reported in the provider response', () => {
    const fixture = startInvocation(db);
    const receipt = completeProviderInvocationUsage(db, completionInput(fixture));

    expect(receipt.providerRequestId).toBe('request-1');
    expect(db.prepare('SELECT provider_request_id FROM provider_invocations').get()).toEqual({
      provider_request_id: 'request-1',
    });
  });

  it.each(['provider-estimated', 'local-estimated'] as const)(
    'preserves explicit %s authority without upgrading it',
    (authority) => {
      const fixture = startInvocation(db, { providerRequestId: 'request-1' });
      const receipt = completeProviderInvocationUsage(
        db,
        completionInput(fixture, {
          usage: {
            authority,
            source: { sourceId: 'usage-estimator', sourceVersion: '1.0.0' },
            tokens: {
              inputTokens: 100,
              outputTokens: 20,
              cacheReadInputTokens: 0,
              cacheWriteInputTokens: 0,
            },
          },
        }),
      );
      expect(receipt.usageObservation.usage.authority).toBe(authority);
    },
  );

  it('rejects unavailable/numeric mixing and impossible cache counts before writes', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    expect(() =>
      completeProviderInvocationUsage(
        db,
        completionInput(fixture, {
          usage: {
            authority: 'unavailable',
            source: { sourceId: 'provider-adapter', sourceVersion: '1.0.0' },
            tokens: null,
          },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'USAGE_INVALID_INPUT' }));
    expect(() =>
      completeProviderInvocationUsage(
        db,
        completionInput(fixture, {
          usage: {
            authority: 'local-estimated',
            source: { sourceId: 'usage-estimator', sourceVersion: '1.0.0' },
            tokens: {
              inputTokens: 10,
              outputTokens: 1,
              cacheReadInputTokens: 8,
              cacheWriteInputTokens: 8,
            },
          },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'USAGE_INVALID_INPUT' }));
    expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
      count: 0,
    });
  });
});

describe('idempotency, concurrency, and fencing', () => {
  it('converges an identical replay and rejects changed observation facts', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    const facts = completionInput(fixture);
    const first = completeProviderInvocationUsage(db, facts);
    const replay = completeProviderInvocationUsage(db, { ...facts, now: T5 });

    expect(replay).toEqual({ ...first, replayed: true });
    expect(() =>
      completeProviderInvocationUsage(db, {
        ...facts,
        now: T5,
        observedModel: 'different-observed-model',
      }),
    ).toThrowError(expect.objectContaining({ code: 'USAGE_OBSERVATION_COLLISION' }));
    expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
      count: 1,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_cost_receipts').get()).toEqual({
      count: 1,
    });
  });

  it('converges the same completion across two WAL connections', () => {
    closeDb(db);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-usage-cas-'));
    const dbPath = path.join(directory, 'beaver.db');
    const firstConnection = openDb({ path: dbPath });
    const secondConnection = openDb({ path: dbPath });
    try {
      runMigrations(firstConnection);
      seedRuntime(firstConnection);
      const fixture = startInvocation(firstConnection, { providerRequestId: 'request-1' });
      const facts = completionInput(fixture);

      const first = completeProviderInvocationUsage(firstConnection, facts);
      const second = completeProviderInvocationUsage(secondConnection, facts);

      expect(first.replayed).toBe(false);
      expect(second).toEqual({ ...first, replayed: true });
      expect(
        secondConnection.prepare('SELECT COUNT(*) AS count FROM usage_observations').get(),
      ).toEqual({ count: 1 });
      expect(
        secondConnection.prepare('SELECT COUNT(*) AS count FROM invocation_cost_receipts').get(),
      ).toEqual({ count: 1 });
    } finally {
      closeDb(secondConnection);
      closeDb(firstConnection);
      fs.rmSync(directory, { recursive: true, force: true });
      db = openDb({ path: ':memory:' });
    }
  });

  it('rejects a stale owner before any usage/cost/status write', () => {
    const fixture = startInvocation(db, {
      providerRequestId: 'request-1',
      attemptTtlMs: 5_000,
    });
    const recovered = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-b',
      runLease: fixture.runLease,
      now: T5,
      ttlMs: 30_000,
    });

    expect(() =>
      completeProviderInvocationUsage(db, {
        ...completionInput(fixture),
        now: T6,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LEASE_FENCE_REJECTED' }));
    expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
      count: 0,
    });
    expect(db.prepare('SELECT status FROM provider_invocations').get()).toEqual({
      status: 'RUNNING',
    });

    const recoveredReceipt = completeProviderInvocationUsage(
      db,
      completionInput({ lease: recovered, invocationId: fixture.invocationId }, { now: T6 }),
    );
    expect(recoveredReceipt.invocationStatus).toBe('SUCCEEDED');
  });
});

describe('response-crash reconciliation', () => {
  it('permits only lookup by the committed provider request ID', () => {
    const fixture = startInvocation(db, {
      providerRequestId: 'request-1',
      attemptTtlMs: 5_000,
    });
    const recovered = claimAttemptLease(db, {
      attemptId: 'attempt-1',
      owner: 'worker-b',
      runLease: fixture.runLease,
      now: T5,
      ttlMs: 30_000,
    });
    const recoveredFixture = { lease: recovered, invocationId: fixture.invocationId };
    const directive = planProviderCompletionRecovery(db, {
      lease: recovered,
      invocationId: fixture.invocationId,
      now: T6,
    });

    expect(directive).toEqual({
      kind: 'query-by-provider-request-id',
      invocationId: fixture.invocationId,
      providerRequestId: 'request-1',
      providerRecallAllowed: false,
    });
    expect(() =>
      completeProviderInvocationUsage(db, {
        ...completionInput(recoveredFixture, {
          collectionMethod: 'provider-request-query',
          now: T6,
        }),
        providerRequestId: 'wrong-request',
      }),
    ).toThrowError(expect.objectContaining({ code: 'USAGE_PROVIDER_REQUEST_ID_MISMATCH' }));
    expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
      count: 0,
    });

    const receipt = completeProviderInvocationUsage(
      db,
      completionInput(recoveredFixture, {
        collectionMethod: 'provider-request-query',
        now: T6,
      }),
    );
    expect(receipt.usageObservation.collectionMethod).toBe('provider-request-query');
  });

  it('marks an invocation UNCERTAIN with unavailable usage when request lookup is impossible', () => {
    const fixture = startInvocation(db);
    const directive = planProviderCompletionRecovery(db, {
      lease: fixture.lease,
      invocationId: fixture.invocationId,
      now: T3,
    });
    expect(directive).toEqual(
      expect.objectContaining({
        kind: 'mark-uncertain',
        providerRequestId: null,
        providerRecallAllowed: false,
      }),
    );

    const receipt = markProviderInvocationUncertain(db, {
      lease: fixture.lease,
      invocationId: fixture.invocationId,
      observedProvider: 'anthropic',
      observedModel: 'claude-frontier-unresolved',
      observationSourceId: 'beaver-recovery',
      observationSourceVersion: '1.0.0',
      reason: 'provider-request-id-unavailable',
      observedAt: T3,
      now: T4,
    });
    expect(receipt).toMatchObject({
      invocationStatus: 'UNCERTAIN',
      providerRequestId: null,
      usageObservation: { usage: { authority: 'unavailable', tokens: null } },
      costReceipt: null,
    });
    expect(() =>
      completeProviderInvocationUsage(db, completionInput(fixture, { providerRequestId: null })),
    ).toThrowError(expect.objectContaining({ code: 'USAGE_OBSERVATION_COLLISION' }));
  });
});

describe('atomic rollback and tamper detection', () => {
  it.each(['after-usage', 'after-cost'] as const)(
    'rolls every row back when a crash occurs %s',
    (boundary) => {
      const fixture = startInvocation(db, { providerRequestId: 'request-1' });
      expect(() =>
        completeProviderInvocationUsage(
          db,
          completionInput(fixture, {
            ...(boundary === 'after-usage'
              ? {
                  afterUsageInsertBeforeCost: () => {
                    throw new Error('kill after usage');
                  },
                }
              : {
                  afterCostInsertBeforeInvocationCas: () => {
                    throw new Error('kill after cost');
                  },
                }),
          }),
        ),
      ).toThrow(/kill after/);
      expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
        count: 0,
      });
      expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_cost_receipts').get()).toEqual({
        count: 0,
      });
      expect(db.prepare('SELECT status FROM provider_invocations').get()).toEqual({
        status: 'RUNNING',
      });
    },
  );

  it('rolls usage and cost back when the terminal invocation update is rejected', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    db.exec(`
      CREATE TRIGGER test_reject_provider_completion
      BEFORE UPDATE ON provider_invocations
      WHEN NEW.status = 'SUCCEEDED'
      BEGIN SELECT RAISE(ABORT, 'injected completion CAS failure'); END;
    `);

    expect(() => completeProviderInvocationUsage(db, completionInput(fixture))).toThrow(
      /injected completion CAS failure/,
    );
    expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
      count: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM invocation_cost_receipts').get()).toEqual({
      count: 0,
    });
    expect(db.prepare('SELECT status FROM provider_invocations').get()).toEqual({
      status: 'RUNNING',
    });
  });

  it('rejects ambient transactions so a returned receipt is always durable', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    db.exec('BEGIN');
    expect(() => completeProviderInvocationUsage(db, completionInput(fixture))).toThrowError(
      expect.objectContaining({ code: 'USAGE_AMBIENT_TRANSACTION' }),
    );
    db.exec('ROLLBACK');
    expect(db.prepare('SELECT COUNT(*) AS count FROM usage_observations').get()).toEqual({
      count: 0,
    });
  });

  it('blocks raw mutation and detects a row changed after its trigger is removed', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    completeProviderInvocationUsage(db, completionInput(fixture));

    expect(() => db.prepare('UPDATE usage_observations SET input_tokens=999').run()).toThrow(
      /immutable/,
    );
    expect(() =>
      db.prepare("UPDATE provider_invocations SET result_status='tampered'").run(),
    ).toThrow(/completion is immutable/);

    db.exec('DROP TRIGGER usage_observations_immutable_update');
    db.prepare('UPDATE usage_observations SET input_tokens=999').run();
    expect(() => readProviderUsageCompletion(db, fixture.invocationId)).toThrowError(
      expect.objectContaining({ code: 'USAGE_PROVENANCE_TAMPERED' }),
    );
  });

  it('recomputes rate arithmetic and detects a schema-valid cost row tamper', () => {
    const fixture = startInvocation(db, { providerRequestId: 'request-1' });
    completeProviderInvocationUsage(db, completionInput(fixture));
    db.exec('DROP TRIGGER invocation_cost_receipts_immutable_update');
    db.prepare('UPDATE invocation_cost_receipts SET total_usd=0.5').run();

    expect(() => readProviderUsageCompletion(db, fixture.invocationId)).toThrowError(
      expect.objectContaining({ code: 'USAGE_PROVENANCE_TAMPERED' }),
    );
  });
});
