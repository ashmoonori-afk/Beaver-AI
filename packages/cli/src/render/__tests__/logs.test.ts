import { beforeEach, describe, expect, it } from 'vitest';

import type { EventRow } from '@beaver-ai/core';

import { setColorOverride, stripAnsi } from '../colors.js';
import { renderLogLine, renderLogs } from '../logs.js';

beforeEach(() => setColorOverride(false));

const LEGACY_EVENT_FIELDS = {
  spec_version: 'beaver.event/legacy-v0',
  execution_id: 'r1',
  workflow_version_id: null,
  ir_hash: null,
  node_run_id: null,
  attempt_id: null,
  causation_event_id: null,
} as const;

const ROWS: EventRow[] = [
  {
    ...LEGACY_EVENT_FIELDS,
    id: 1,
    run_id: 'r1',
    ts: '2026-04-27T10:11:12Z',
    source: 'orchestrator',
    type: 'state',
    payload_json: JSON.stringify({ message: 'EXECUTING' }),
  },
  {
    ...LEGACY_EVENT_FIELDS,
    id: 2,
    run_id: 'r1',
    ts: '2026-04-27T10:11:13Z',
    source: 'agent',
    type: 'tool',
    payload_json: JSON.stringify({ message: 'wrote hello.txt' }),
  },
];

describe('renderLogs', () => {
  it('pretty mode emits HH:MM:SS source type · message', () => {
    expect(stripAnsi(renderLogLine(ROWS[0]!))).toBe('10:11:12 orchestrator state · EXECUTING');
  });

  it('json mode round-trips through JSON.parse', () => {
    const out = renderLogs(ROWS, { json: true });
    const lines = out.split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const parsed: unknown = JSON.parse(line);
      expect(parsed).toMatchObject({ run_id: 'r1' });
    }
  });

  it('handles missing payload gracefully', () => {
    const row: EventRow = { ...ROWS[0]!, payload_json: null };
    expect(stripAnsi(renderLogLine(row))).toBe('10:11:12 orchestrator state · ');
  });
});
