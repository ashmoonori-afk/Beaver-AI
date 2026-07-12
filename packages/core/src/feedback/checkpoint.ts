// Checkpoint primitive: full lifecycle on top of the checkpoints DAO.
//
// This module owns the public API the orchestrator, sandbox hook, CLI, and
// (Phase 4) web UI use to post a question, list pending questions, write an
// answer, and block-poll for one. Validation of `kind` and per-kind response
// shape lives here (zod). Lifecycle writes are composed transactionally with
// the typed/legacy event ledger; row-level SQL remains in the DAOs.
//
// The polling helper is intentionally a single function (not a class) per the
// Sprint 3.1 spaghetti test.

import { createHash } from 'node:crypto';

import { z } from 'zod';

import { appendWorkflowEvent } from '../events/append.js';

import {
  decideCheckpoint as daoDecideCheckpoint,
  getCheckpoint,
  getCheckpointByOwnerGeneration,
  insertCheckpoint as daoInsertCheckpoint,
  listPendingCheckpoints,
  nextCheckpointGeneration,
  type CheckpointRow,
} from '../workspace/dao/checkpoints.js';
import { insertEvent } from '../workspace/dao/events.js';
import { getRunRuntimeIdentity } from '../workspace/dao/runs.js';
import type { Db } from '../workspace/db.js';
import { withTransaction } from '../workspace/transaction.js';

export const CHECKPOINT_KINDS = [
  'goal-clarification',
  'goal-refinement',
  'model-route-approval',
  'plan-approval',
  'risky-change-confirmation',
  'merge-conflict',
  'escalation',
  'final-review',
  'effect-disposition',
] as const;

export const CheckpointKindSchema = z.enum(CHECKPOINT_KINDS);
export type CheckpointKind = z.infer<typeof CheckpointKindSchema>;

// Per-kind response shapes. Free-form `comment:<text>` is supported on
// approve-style checkpoints (model-route, plan, risky-change, final-review) per
// docs/models/ux-flow.md.
const ApproveRejectComment = z
  .string()
  .refine(
    (s) =>
      s === 'approve' ||
      s === 'reject' ||
      (s.startsWith('comment:') && s.slice('comment:'.length).trim().length > 0),
    "expected 'approve' | 'reject' | 'comment:<text>'",
  );

const FreeFormResponse = z.string().min(1, 'response must be non-empty');

const RESPONSE_SCHEMAS: Record<CheckpointKind, z.ZodType<string>> = {
  'goal-clarification': FreeFormResponse,
  // Phase 7: refinement-pass checkpoint. User approves the enriched
  // goal, rejects to restart, or comments to thread an amendment.
  'goal-refinement': ApproveRejectComment,
  'model-route-approval': ApproveRejectComment,
  'plan-approval': ApproveRejectComment,
  'risky-change-confirmation': ApproveRejectComment,
  'merge-conflict': FreeFormResponse,
  escalation: FreeFormResponse,
  'final-review': ApproveRejectComment,
  'effect-disposition': z.enum(['mark-committed', 'mark-failed', 'compensate', 'abort']),
};

export type CheckpointOwner =
  | { kind: 'run'; runId: string }
  | { kind: 'node'; runId: string; nodeRunId: string }
  | { kind: 'effect'; runId: string; nodeRunId: string; effectId: string };

export interface CheckpointRuntimeContext {
  executionId: string;
  workflowVersionId: string;
  irHash: string;
}

export interface PostCheckpointInput {
  kind: string;
  runId: string;
  prompt: string;
  owner?: CheckpointOwner;
  generation?: number;
  payloadDigest?: string;
  deadlineAt?: string | null;
  runtime?: CheckpointRuntimeContext;
}

export interface PostCheckpointResult {
  id: string;
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function ownerIdentity(owner: CheckpointOwner): {
  ownerKind: 'run' | 'node' | 'effect';
  ownerId: string;
  nodeRunId: string | null;
  effectId: string | null;
} {
  if (owner.kind === 'run') {
    return { ownerKind: 'run', ownerId: owner.runId, nodeRunId: null, effectId: null };
  }
  if (owner.kind === 'node') {
    return {
      ownerKind: 'node',
      ownerId: owner.nodeRunId,
      nodeRunId: owner.nodeRunId,
      effectId: null,
    };
  }
  return {
    ownerKind: 'effect',
    ownerId: owner.effectId,
    nodeRunId: owner.nodeRunId,
    effectId: owner.effectId,
  };
}

function runtimeForRun(db: Db, runId: string): CheckpointRuntimeContext | null {
  return getRunRuntimeIdentity(db, runId);
}

function appendCheckpointEvent(
  db: Db,
  input: {
    row: CheckpointRow;
    type: 'checkpoint.opened' | 'checkpoint.decided';
    runtime?: CheckpointRuntimeContext;
    actorId?: string;
    decisionDigest?: string;
  },
): void {
  const payload = {
    checkpointId: input.row.id,
    kind: input.row.kind,
    ownerKind: input.row.owner_kind,
    ownerId: input.row.owner_id,
    generation: input.row.generation,
    payloadDigest: input.row.payload_digest,
    ...(input.actorId ? { actorId: input.actorId } : {}),
    ...(input.decisionDigest ? { decisionDigest: input.decisionDigest } : {}),
  };
  const runtime = input.runtime ?? runtimeForRun(db, input.row.run_id);
  if (runtime) {
    const nodeKey = input.row.node_run_id
      ? (
          db.prepare('SELECT node_key FROM node_runs WHERE id = ?').get(input.row.node_run_id) as
            | { node_key: string }
            | undefined
        )?.node_key
      : undefined;
    if (input.row.node_run_id && !nodeKey) {
      throw new Error(`appendCheckpointEvent: unknown node run '${input.row.node_run_id}'`);
    }
    appendWorkflowEvent(db, {
      specVersion: 'beaver.event/v1',
      type: input.type,
      executionId: runtime.executionId,
      runId: input.row.run_id,
      workflowVersionId: runtime.workflowVersionId,
      irHash: runtime.irHash,
      ...(input.row.node_run_id
        ? {
            node: {
              logicalKey: nodeKey!,
              nodeRunId: input.row.node_run_id,
            },
          }
        : {}),
      correlation: { checkpointId: input.row.id },
      source: 'checkpoint',
      payload,
    });
    return;
  }
  insertEvent(db, {
    run_id: input.row.run_id,
    ts: new Date().toISOString(),
    source: 'checkpoint',
    type: input.type,
    payload_json: JSON.stringify(payload),
  });
}

/** Insert-or-read an OPEN checkpoint and its lifecycle event atomically. */
export function post(db: Db, input: PostCheckpointInput): PostCheckpointResult {
  const kind = CheckpointKindSchema.parse(input.kind);
  const owner = input.owner ?? { kind: 'run', runId: input.runId };
  if (owner.runId !== input.runId) {
    throw new Error('post: checkpoint owner runId does not match input runId');
  }
  const identity = ownerIdentity(owner);
  const payloadDigest = input.payloadDigest ?? sha256(input.prompt);

  return withTransaction(db, () => {
    const runtime = input.runtime ?? runtimeForRun(db, input.runId) ?? undefined;
    const generation =
      input.generation ?? nextCheckpointGeneration(db, identity.ownerKind, identity.ownerId);
    const existing = getCheckpointByOwnerGeneration(db, {
      owner_kind: identity.ownerKind,
      owner_id: identity.ownerId,
      generation,
      kind,
      payload_digest: payloadDigest,
    });
    if (existing) return { id: existing.id };

    const id = `cp-v1-${sha256(
      JSON.stringify([identity.ownerKind, identity.ownerId, generation, kind, payloadDigest]),
    ).slice('sha256:'.length, 'sha256:'.length + 32)}`;
    const row = daoInsertCheckpoint(db, {
      id,
      run_id: input.runId,
      kind,
      status: 'pending',
      prompt: input.prompt,
      runtime_schema_version: runtime ? 'beaver.runtime/v1' : 'legacy/v7',
      lifecycle_state: 'OPEN',
      owner_kind: identity.ownerKind,
      owner_id: identity.ownerId,
      node_run_id: identity.nodeRunId,
      effect_id: identity.effectId,
      generation,
      payload_digest: payloadDigest,
      prompt_hash: sha256(input.prompt),
      ...(input.deadlineAt !== undefined ? { deadline_at: input.deadlineAt } : {}),
    });
    appendCheckpointEvent(db, {
      row,
      type: 'checkpoint.opened',
      ...(runtime ? { runtime } : {}),
    });
    return { id };
  });
}

/** List currently-pending checkpoints for a run. */
export function pendingFor(db: Db, runId: string): CheckpointRow[] {
  return listPendingCheckpoints(db, runId);
}

/** Write an answer + flip status to 'answered'. Validates response shape. */
export interface TrustedCheckpointActor {
  principalId: string;
  authenticationMethod: string;
  sessionId?: string;
}

export function answer(db: Db, id: string, response: string, actor?: TrustedCheckpointActor): void {
  const row = getCheckpoint(db, id);
  if (!row) throw new Error(`answer: no such checkpoint id='${id}'`);
  if (!actor && row.runtime_schema_version === 'beaver.runtime/v1') {
    throw new Error('answer: runtime v1 checkpoints require an authenticated actor context');
  }
  const resolvedActor = actor ?? {
    principalId: 'legacy-local',
    authenticationMethod: 'legacy',
  };
  const kind = CheckpointKindSchema.parse(row.kind);
  const schema = RESPONSE_SCHEMAS[kind];
  schema.parse(response);
  const decision = { kind: 'selection', value: response };
  const decisionJson = JSON.stringify(decision);
  withTransaction(db, () => {
    const decided = daoDecideCheckpoint(db, {
      id,
      response,
      decision_json: decisionJson,
      actor_json: JSON.stringify(resolvedActor),
      decided_at: new Date().toISOString(),
    });
    appendCheckpointEvent(db, {
      row: decided,
      type: 'checkpoint.decided',
      actorId: resolvedActor.principalId,
      decisionDigest: sha256(decisionJson),
    });
  });
}

export interface WaitForAnswerOptions {
  signal?: AbortSignal;
  pollMs?: number;
}

/**
 * Block until the named checkpoint is answered or the signal aborts.
 *
 * Polling, not LISTEN/NOTIFY: sqlite has no in-process notify and the cost is
 * trivial at the cadence we need (default 50 ms, well under the 500 ms SLA in
 * the Sprint 3.1 bug test).
 */
export function waitForAnswer(
  db: Db,
  id: string,
  opts: WaitForAnswerOptions = {},
): Promise<string> {
  const pollMs = opts.pollMs ?? 50;
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      clearInterval(timer);
      reject(new Error(`waitForAnswer: aborted (id=${id})`));
    };
    const signal = opts.signal;
    if (signal?.aborted) {
      reject(new Error(`waitForAnswer: aborted (id=${id})`));
      return;
    }
    const timer = setInterval(() => {
      try {
        const row = getCheckpoint(db, id);
        if (!row) {
          clearInterval(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(new Error(`waitForAnswer: no such checkpoint id='${id}'`));
          return;
        }
        if (row.status === 'answered' && row.response !== null) {
          clearInterval(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(row.response);
        }
      } catch (err) {
        clearInterval(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }, pollMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}
