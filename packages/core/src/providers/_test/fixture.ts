// Fixture format for the mock CLI harness.
// Pure JSON — no scripting (per P1.S1 spaghetti rule).

import fs from 'node:fs';

import { z } from 'zod';

export const FixtureSchema = z.object({
  /** Stable display name. Surfaced in test failures. */
  name: z.string().min(1),
  /** Events the mock CLI emits to stdout in order. Each is one JSONL line. */
  events: z.array(z.unknown()).default([]),
  /** Optional final RunResult-shaped object emitted as the last line. */
  finalResult: z.unknown().optional(),
  /** Exit code the mock CLI exits with. */
  exitCode: z.number().int().default(0),
  /** When set, mock CLI exits 3 if its stdin does not include this substring. */
  expectStdinContains: z.string().optional(),
  /** Every substring must occur in stdin. Useful for composed prompt probes. */
  expectStdinContainsAll: z.array(z.string().min(1)).optional(),
  /** No listed substring may occur in stdin. */
  expectStdinExcludes: z.array(z.string().min(1)).optional(),
  /** Substrings must occur in this exact relative order. */
  expectStdinOrder: z.array(z.string().min(1)).optional(),
  /** Exact SHA-256 of stdin, proving the complete transport payload. */
  expectStdinSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** Delay between successive events on stdout (ms). 0 = no delay. */
  delayBetweenEventsMs: z.number().int().nonnegative().default(0),
});
export type Fixture = z.infer<typeof FixtureSchema>;

/** Synchronously load and validate a fixture file. */
export function loadFixture(filePath: string): Fixture {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return FixtureSchema.parse(raw);
}
