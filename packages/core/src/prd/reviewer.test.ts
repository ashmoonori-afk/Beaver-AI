import { describe, expect, it } from 'vitest';

import { parseReviewerOutput } from './reviewer.js';

describe('parseReviewerOutput — strict JSON contract', () => {
  it('accepts a clean pass JSON', () => {
    const r = parseReviewerOutput('{"verdict":"pass","reason":"diff matches the item"}');
    expect(r.verdict).toBe('pass');
    expect(r.reason).toBe('diff matches the item');
    expect(r.retryHint).toBeUndefined();
  });

  it('accepts a fail with retry_hint snake_case', () => {
    const r = parseReviewerOutput(
      '{"verdict":"fail","reason":"missing test","retry_hint":"add tests/probes.test.js"}',
    );
    expect(r.verdict).toBe('fail');
    expect(r.retryHint).toBe('add tests/probes.test.js');
  });

  it('accepts retryHint camelCase as a tolerant alias', () => {
    const r = parseReviewerOutput('{"verdict":"fail","reason":"x","retryHint":"y"}');
    expect(r.retryHint).toBe('y');
  });

  it('strips a fenced code block wrapper', () => {
    const r = parseReviewerOutput('```json\n{"verdict":"pass","reason":"ok"}\n```');
    expect(r.verdict).toBe('pass');
  });

  it('falls back to fail when output is not JSON', () => {
    const r = parseReviewerOutput('Looks good to me!');
    expect(r.verdict).toBe('fail');
    expect(r.retryHint).toMatch(/strict/);
  });

  it('falls back to fail when verdict is not pass/fail', () => {
    const r = parseReviewerOutput('{"verdict":"maybe","reason":"unclear"}');
    expect(r.verdict).toBe('fail');
  });

  it('falls back to fail when reason is missing', () => {
    const r = parseReviewerOutput('{"verdict":"pass"}');
    expect(r.verdict).toBe('fail');
  });
});
