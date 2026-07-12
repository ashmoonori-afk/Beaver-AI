import { describe, expect, it } from 'vitest';

import {
  WorkflowEventEnvelopeSchema,
  WorkflowEventInputSchema,
  WorkflowRunStateSchema,
} from './schema.js';

const validInput = {
  specVersion: 'beaver.event/v1' as const,
  type: 'run.created' as const,
  executionId: 'execution-1',
  runId: 'run-1',
  workflowVersionId: 'workflow-version-1',
  irHash: 'sha256:ir',
  correlation: {},
  source: 'scheduler',
  payload: { goalDigest: 'sha256:goal' },
};

describe('workflow event schema', () => {
  it('accepts a complete v1 input and applies no implicit identity defaults', () => {
    expect(WorkflowEventInputSchema.parse(validInput)).toMatchObject(validInput);
  });

  it('rejects unknown event types and non-JSON payload values', () => {
    expect(() => WorkflowEventInputSchema.parse({ ...validInput, type: 'run.magic' })).toThrow();
    expect(() =>
      WorkflowEventInputSchema.parse({ ...validInput, payload: { bad: Number.NaN } }),
    ).toThrow();
  });

  it('requires positive event IDs on persisted envelopes', () => {
    expect(() =>
      WorkflowEventEnvelopeSchema.parse({
        ...validInput,
        id: 0,
        occurredAt: '2026-07-12T00:00:00.000Z',
      }),
    ).toThrow();
  });

  it('pins the canonical workflow run state vocabulary', () => {
    expect(WorkflowRunStateSchema.parse('CANCEL_REQUESTED')).toBe('CANCEL_REQUESTED');
    expect(() => WorkflowRunStateSchema.parse('RETRYING')).toThrow();
  });
});
