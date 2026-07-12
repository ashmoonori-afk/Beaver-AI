import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COMMAND_SPEC_SCHEMA_VERSION,
  VERIFICATION_POLICY_SCHEMA_VERSION,
  deriveCommandSpecHash,
  deriveVerificationPolicySnapshotHash,
  type VerificationPolicySnapshot,
} from './evidence-bundle.js';
import {
  CommandRunnerError,
  resolveCommandPolicy,
  runCommandObligation,
  type CommandArtifactRequest,
  type CommandArtifactStore,
  type StoredCommandArtifact,
} from './runner.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

class MemoryArtifactStore implements CommandArtifactStore {
  readonly content = new Map<string, Buffer>();
  readonly requests: CommandArtifactRequest[] = [];
  private sequence = 0;

  async putBytes(
    request: CommandArtifactRequest,
    content: Uint8Array,
  ): Promise<StoredCommandArtifact> {
    return this.put(request, Buffer.from(content));
  }

  async putStream(
    request: CommandArtifactRequest,
    content: AsyncIterable<Uint8Array>,
  ): Promise<StoredCommandArtifact> {
    const chunks: Buffer[] = [];
    for await (const chunk of content) chunks.push(Buffer.from(chunk));
    return this.put(request, Buffer.concat(chunks));
  }

  protected put(request: CommandArtifactRequest, content: Buffer): StoredCommandArtifact {
    const artifactId = `command-artifact-${++this.sequence}`;
    this.requests.push(request);
    this.content.set(artifactId, content);
    return {
      artifactId,
      contentHash: digest(content),
      byteLength: content.byteLength,
    };
  }
}

class LyingArtifactStore extends MemoryArtifactStore {
  protected override put(request: CommandArtifactRequest, content: Buffer): StoredCommandArtifact {
    const stored = super.put(request, content);
    if (request.purpose !== 'full-output') return stored;
    return { ...stored, contentHash: digest('different') };
  }
}

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-command-runner-'));
  roots.push(root);
  return root;
}

function digest(content: string | Uint8Array): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

function fixture(
  options: {
    script?: string;
    timeoutMs?: number;
    outputCapBytes?: number;
    cwd?: string;
  } = {},
) {
  const manifest = {
    schemaVersion: COMMAND_SPEC_SCHEMA_VERSION,
    commandPolicyId: 'verify-command',
    argv: [process.execPath, '-e', options.script ?? "process.stdout.write('ok')"],
    cwd: options.cwd ?? '.',
    timeoutMs: options.timeoutMs ?? 2_000,
    outputCapBytes: options.outputCapBytes ?? 1_024,
  };
  const command = { manifest, resolvedSpecHash: deriveCommandSpecHash(manifest) };
  const policyManifest = {
    schemaVersion: VERIFICATION_POLICY_SCHEMA_VERSION,
    policyId: 'verification-policy',
    policyVersion: '1',
    commands: [command],
    paths: [],
  };
  const verificationPolicy: VerificationPolicySnapshot = {
    manifest: policyManifest,
    snapshotHash: deriveVerificationPolicySnapshotHash(policyManifest),
  };
  return {
    obligation: {
      kind: 'command' as const,
      obligationId: 'compile-check',
      commandPolicyId: 'verify-command',
      expectedExitCode: 0 as const,
    },
    verificationPolicy,
  };
}

describe('resolveCommandPolicy', () => {
  it('binds an exact command obligation to a recomputed immutable policy', () => {
    const value = fixture();
    const resolved = resolveCommandPolicy(value.obligation, value.verificationPolicy);
    expect(resolved.spec.manifest.argv).toEqual(
      value.verificationPolicy.manifest.commands[0]!.manifest.argv,
    );
    expect(Object.isFrozen(resolved)).toBe(true);
  });

  it('fails before spawn for missing or tampered policy material', () => {
    const value = fixture();
    const missing = {
      ...value.verificationPolicy,
      manifest: { ...value.verificationPolicy.manifest, commands: [] },
    };
    missing.snapshotHash = deriveVerificationPolicySnapshotHash(missing.manifest);
    expect(() => resolveCommandPolicy(value.obligation, missing)).toThrowError(
      expect.objectContaining({ code: 'RUNNER_POLICY_NOT_FOUND' }),
    );

    const tampered = structuredClone(value.verificationPolicy);
    tampered.manifest.commands[0]!.manifest.timeoutMs += 1;
    expect(() => resolveCommandPolicy(value.obligation, tampered)).toThrowError(
      expect.objectContaining({ code: 'RUNNER_POLICY_TAMPERED' }),
    );
  });
});

describe('runCommandObligation', () => {
  it('uses exact argv without a shell and stores bounded plus lossless evidence', async () => {
    const root = workspace();
    const store = new MemoryArtifactStore();
    const value = fixture({
      script: "process.stdout.write('stdout'); process.stderr.write('stderr')",
    });

    const evidence = await runCommandObligation({
      ...value,
      workspaceRoot: root,
      artifacts: store,
    });

    expect(evidence.argv).toEqual(value.verificationPolicy.manifest.commands[0]!.manifest.argv);
    expect(evidence.result.status).toBe('completed');
    if (evidence.result.status !== 'completed') throw new Error('unexpected result');
    expect(evidence.result.exitCode).toBe(0);
    expect(store.content.get(evidence.result.output.stdout.artifactId)?.toString()).toBe('stdout');
    expect(store.content.get(evidence.result.output.stderr.artifactId)?.toString()).toBe('stderr');
    expect(
      store.content.get(evidence.result.output.fullOutputArtifactId)?.byteLength,
    ).toBeGreaterThan('stdout'.length + 'stderr'.length);
    expect(store.requests.map((entry) => entry.purpose).sort()).toEqual([
      'full-output',
      'stderr-preview',
      'stdout-preview',
    ]);
  });

  it('caps previews while streaming the complete framed output', async () => {
    const root = workspace();
    const store = new MemoryArtifactStore();
    const value = fixture({
      script: "process.stdout.write('abcdefghij'); process.stderr.write('1234567890')",
      outputCapBytes: 4,
    });
    const evidence = await runCommandObligation({
      ...value,
      workspaceRoot: root,
      artifacts: store,
    });
    if (evidence.result.status !== 'completed') throw new Error('unexpected result');
    expect(evidence.result.output.stdout).toMatchObject({ byteLength: 4, truncated: true });
    expect(evidence.result.output.stderr).toMatchObject({ byteLength: 4, truncated: true });
    expect(store.content.get(evidence.result.output.stdout.artifactId)?.toString()).toBe('abcd');
    expect(store.content.get(evidence.result.output.stderr.artifactId)?.toString()).toBe('1234');
    expect(evidence.result.output.fullOutputByteLength).toBe(30);
  });

  it('records a non-zero exit instead of treating process output as success', async () => {
    const value = fixture({ script: "process.stderr.write('bad'); process.exit(7)" });
    const evidence = await runCommandObligation({
      ...value,
      workspaceRoot: workspace(),
      artifacts: new MemoryArtifactStore(),
    });
    expect(evidence.result).toMatchObject({ status: 'completed', exitCode: 7 });
  });

  it('terminates a timed-out process and returns finite evidence', async () => {
    const value = fixture({ script: 'setInterval(() => {}, 1000)', timeoutMs: 40 });
    const started = Date.now();
    const evidence = await runCommandObligation({
      ...value,
      workspaceRoot: workspace(),
      artifacts: new MemoryArtifactStore(),
      killGraceMs: 20,
    });
    expect(evidence.result.status).toBe('timed-out');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('honors AbortSignal without changing the pinned command', async () => {
    const value = fixture({ script: 'setInterval(() => {}, 1000)' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const evidence = await runCommandObligation({
      ...value,
      workspaceRoot: workspace(),
      artifacts: new MemoryArtifactStore(),
      signal: controller.signal,
      killGraceMs: 20,
    });
    expect(evidence.result).toMatchObject({ status: 'cancelled', reasonCode: 'abort-signal' });
  });

  it('rejects a cwd symlink escape before creating a child', async () => {
    const root = workspace();
    const outside = workspace();
    fs.symlinkSync(outside, path.join(root, 'escape'));
    const value = fixture({ cwd: 'escape' });
    const spawnProcess = vi.fn();
    await expect(
      runCommandObligation({
        ...value,
        workspaceRoot: root,
        artifacts: new MemoryArtifactStore(),
        spawnProcess: spawnProcess as never,
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<CommandRunnerError>>({ code: 'RUNNER_CWD_ESCAPE' }),
    );
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('fails closed when the artifact receipt lies about observed bytes', async () => {
    const value = fixture();
    await expect(
      runCommandObligation({
        ...value,
        workspaceRoot: workspace(),
        artifacts: new LyingArtifactStore(),
      }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<CommandRunnerError>>({ code: 'RUNNER_ARTIFACT_MISMATCH' }),
    );
  });
});
