import { describe, expect, it, vi } from 'vitest';

import { EVAL_RUNTIME_UNAVAILABLE, runEval } from '../eval.js';

describe('runEval', () => {
  it('returns a typed nonzero result until the headless eval starter exists', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(runEval(['df-0', '--json'])).resolves.toBe(2);
    const payload = JSON.parse(String(error.mock.calls[0]?.[0])) as {
      code: string;
      suiteId: string;
      message: string;
    };
    expect(payload).toMatchObject({ code: EVAL_RUNTIME_UNAVAILABLE, suiteId: 'df-0' });
    expect(payload.message).toContain('no evaluation was started');
    error.mockRestore();
  });

  it('rejects malformed suite ids before reporting runtime support', async () => {
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(runEval(['../private suite'])).resolves.toBe(2);
    expect(error.mock.calls.map((call) => String(call[0])).join('')).toContain(
      'machine-readable id',
    );
    error.mockRestore();
  });
});
