import { describe, expect, it } from 'vitest';

import type { Plan, Task } from '../plan/schema.js';

import { validateHandoff, ROLE_DEFAULT_PROVIDER, ROLE_ALLOWED_PROVIDERS } from './handoff.js';

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: overrides.id ?? 't1',
    role: overrides.role ?? 'coder',
    goal: overrides.goal ?? 'g',
    prompt: overrides.prompt ?? 'p',
    dependsOn: overrides.dependsOn ?? [],
    acceptanceCriteria: overrides.acceptanceCriteria ?? [],
    capabilitiesNeeded: overrides.capabilitiesNeeded ?? [],
    ...(overrides.providerHint !== undefined && { providerHint: overrides.providerHint }),
  };
}

function plan(tasks: Task[]): Plan {
  return {
    version: 1,
    goal: 'g',
    createdAt: '2026-04-28T00:00:00.000Z',
    tasks,
  };
}

describe('validateHandoff', () => {
  it('returns ok=true for a valid single-task plan', () => {
    const result = validateHandoff(plan([task({ id: 't1' })]));
    expect(result.ok).toBe(true);
  });

  it('flags an empty plan via non-empty-tasks validator', () => {
    const result = validateHandoff(plan([]));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.validator === 'non-empty-tasks')).toBe(true);
    }
  });

  it('flags a dependency cycle', () => {
    const result = validateHandoff(
      plan([task({ id: 'a', dependsOn: ['b'] }), task({ id: 'b', dependsOn: ['a'] })]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const cycleErr = result.errors.find((e) => e.validator === 'no-dependency-cycle');
      expect(cycleErr).toBeDefined();
      expect(cycleErr?.message).toMatch(/cycle/);
    }
  });

  it('flags an unknown provider', () => {
    const result = validateHandoff(
      plan([task({ id: 't1', role: 'planner', providerHint: 'unknown-provider' })]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const err = result.errors.find((e) => e.validator === 'role-provider-match');
      expect(err).toBeDefined();
      expect(err?.scope).toBe('t1');
    }
  });

  it('accepts a coder task on either claude-code or codex', () => {
    const a = validateHandoff(plan([task({ id: 't1', role: 'coder', providerHint: 'codex' })]));
    const b = validateHandoff(
      plan([task({ id: 't1', role: 'coder', providerHint: 'claude-code' })]),
    );
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
  });

  it('skips role-provider check when providerHint is omitted', () => {
    const result = validateHandoff(plan([task({ id: 't1', role: 'planner' })]));
    expect(result.ok).toBe(true);
  });

  it('aggregates multiple violations into one result', () => {
    const result = validateHandoff(
      plan([
        task({
          id: 't1',
          role: 'planner',
          providerHint: 'unknown-provider',
          dependsOn: ['t2'],
        }),
        task({ id: 't2', dependsOn: ['t1'] }),
      ]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const validators = new Set(result.errors.map((e) => e.validator));
      expect(validators.has('role-provider-match')).toBe(true);
      expect(validators.has('no-dependency-cycle')).toBe(true);
    }
  });
});

describe('ROLE_DEFAULT_PROVIDER + ROLE_ALLOWED_PROVIDERS (D10 matrix)', () => {
  it('every default is in the allowed list for that role', () => {
    for (const role of Object.keys(ROLE_DEFAULT_PROVIDER) as Array<
      keyof typeof ROLE_DEFAULT_PROVIDER
    >) {
      const def = ROLE_DEFAULT_PROVIDER[role];
      expect(ROLE_ALLOWED_PROVIDERS[role]).toContain(def);
    }
  });

  it('every role allows both built-in providers', () => {
    for (const allowed of Object.values(ROLE_ALLOWED_PROVIDERS)) {
      expect(allowed).toEqual(['claude-code', 'codex']);
    }
  });
});
