#!/usr/bin/env node
// Mock CLI for adapter integration tests. Self-contained — does NOT
// import anything from real adapters (per P1.S1 spaghetti rule).
//
// Usage:
//   node mock-cli.js <fixture.json>
//
// Behavior:
//   - reads stdin to end (lets the parent close the pipe cleanly).
//   - validates optional stdin substring, exclusion, ordering, and hash probes;
//     exits 3 with a clear stderr message when one fails.
//   - emits each event from fixture.events as one JSONL line on stdout,
//     in order, synchronously.
//   - if fixture.finalResult is set, emits one final JSONL line
//     {"kind":"final","result":...} after the events.
//   - exits with fixture.exitCode (default 0).

import fs from 'node:fs';
import { createHash } from 'node:crypto';

const fixturePath = process.argv[2];
if (!fixturePath) {
  process.stderr.write('mock-cli: fixture path required as arg 1\n');
  process.exit(2);
}

const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const stdin = Buffer.concat(chunks).toString('utf8');

  function fail(message) {
    process.stderr.write(`mock-cli: ${message}\n`);
    process.exit(3);
  }

  if (
    typeof fixture.expectStdinContains === 'string' &&
    !stdin.includes(fixture.expectStdinContains)
  ) {
    fail(`stdin missing expected substring ${JSON.stringify(fixture.expectStdinContains)}`);
  }

  for (const expected of fixture.expectStdinContainsAll ?? []) {
    if (!stdin.includes(expected)) {
      fail(`stdin missing expected substring ${JSON.stringify(expected)}`);
    }
  }

  for (const excluded of fixture.expectStdinExcludes ?? []) {
    if (stdin.includes(excluded)) {
      fail(`stdin contains excluded substring ${JSON.stringify(excluded)}`);
    }
  }

  let orderCursor = 0;
  for (const expected of fixture.expectStdinOrder ?? []) {
    const index = stdin.indexOf(expected, orderCursor);
    if (index < 0) {
      fail(`stdin is missing or misorders substring ${JSON.stringify(expected)}`);
    }
    orderCursor = index + expected.length;
  }

  if (typeof fixture.expectStdinSha256 === 'string') {
    const actual = createHash('sha256').update(stdin).digest('hex');
    if (actual !== fixture.expectStdinSha256) {
      fail(`stdin sha256 mismatch: expected ${fixture.expectStdinSha256}, got ${actual}`);
    }
  }

  const delay = Number(fixture.delayBetweenEventsMs) || 0;
  let i = 0;
  const events = fixture.events ?? [];

  function emitNext() {
    if (i < events.length) {
      process.stdout.write(JSON.stringify(events[i]) + '\n');
      i++;
      if (delay > 0) {
        setTimeout(emitNext, delay);
      } else {
        emitNext();
      }
    } else {
      if (fixture.finalResult !== undefined) {
        process.stdout.write(JSON.stringify({ kind: 'final', result: fixture.finalResult }) + '\n');
      }
      process.exit(fixture.exitCode ?? 0);
    }
  }

  emitNext();
});
