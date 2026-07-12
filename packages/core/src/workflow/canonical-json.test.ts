import { describe, expect, it } from 'vitest';

import { canonicalJson, deepFreeze, sha256Id } from './canonical-json.js';

describe('canonicalJson', () => {
  it('sorts object keys recursively while preserving array order', () => {
    expect(canonicalJson({ z: 1, a: { y: true, b: ['second', 'first'] }, n: -0 })).toBe(
      '{"a":{"b":["second","first"],"y":true},"n":0,"z":1}',
    );
  });

  it('rejects non-finite, cyclic, and non-plain values', () => {
    expect(() => canonicalJson({ value: Number.NaN })).toThrow(/non-finite/);

    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/cyclic/);
    expect(() => canonicalJson(new Date())).toThrow(/plain or null prototype/);
  });

  it('rejects sparse arrays instead of emitting invalid JSON', () => {
    const sparse = new Array<unknown>(2);
    sparse[1] = 'value';
    expect(() => canonicalJson(sparse)).toThrow(/sparse arrays/);
  });

  it('returns a prefixed SHA-256 id', () => {
    expect(sha256Id('beaver')).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(sha256Id('beaver')).toBe(sha256Id('beaver'));
    expect(sha256Id('beaver')).not.toBe(sha256Id('otter'));
  });
});

describe('deepFreeze', () => {
  it('freezes every reachable object and array', () => {
    const value = deepFreeze({ nested: { items: [{ id: 'one' }] } });
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.nested)).toBe(true);
    expect(Object.isFrozen(value.nested.items)).toBe(true);
    expect(Object.isFrozen(value.nested.items[0])).toBe(true);
  });
});
