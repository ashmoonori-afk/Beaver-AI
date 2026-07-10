import { describe, expect, it } from 'vitest';

import { PRD_SECTIONS, validatePrd } from './validate.js';

// Three hand-crafted samples shaped against `prompts/prd-author.md`.
// They stand in for "what the LLM should produce" so we can run the
// structural gate in CI without hitting an LLM. Real LLM-based
// validation is the user's manual check before committing the prompt.
//
// Sample goals (per PRD M1.1):
//   1. add /health and /version endpoints
//   2. port Express to Fastify
//   3. add CSV export to my todo app

const SAMPLE_HEALTH = `## Summary
Add two read-only HTTP endpoints, GET /health and GET /version, so monitoring tools can probe liveness and identify the deployed build.

## Background
The user said: "add /health and /version endpoints to my Express app". The app has no probe surface today.

## Users
- Operators wiring uptime checks.
- Release engineers confirming the live build.

## Goals
- Return HTTP 200 with \`{ "status": "ok" }\` from GET /health.
- Return HTTP 200 with \`{ "version": "x.y.z" }\` from GET /version.
- Add a smoke test that hits both endpoints over HTTP.

## Non-goals
- No authentication on either endpoint.
- No DB health checks behind /health in this iteration.

## Solution sketch
- New \`src/routes/probes.js\` exporting an Express Router.
- Mount the router from \`src/app.js\` at the root.
- Read version from \`package.json\`.

## Acceptance
- [ ] Add \`src/routes/probes.js\` exporting an Express Router with GET /health and GET /version handlers.
- [ ] Mount the probes router at \`/\` from \`src/app.js\`.
- [ ] Return JSON \`{ "status": "ok" }\` from /health.
- [ ] Add \`tests/probes.test.js\` covering both endpoints with supertest.

## Risks
- App may already mount a /health route under a different name.
`;

const SAMPLE_FASTIFY = `## Summary
Port the existing Express app to Fastify while keeping every public route, response shape, and middleware behavior intact.

## Background
The user said: "port Express to Fastify". Fastify is faster and offers a cleaner plugin model the team wants for the next phase.

## Users
- Existing API consumers (must see no behavior change).
- The team that owns the service after the port.

## Goals
- Replace the Express app instance with a Fastify instance behind the existing entry point.
- Keep every URL path, status code, and response body identical.
- Keep request logging shape compatible with the current log scraper.

## Non-goals
- No new endpoints.
- No schema validation rewrite.

## Solution sketch
- Replace \`src/app.js\` Express bootstrap with a Fastify factory.
- Port each Express router to a Fastify plugin under \`src/plugins/\`.
- Adapt body parsing and CORS via Fastify equivalents.
- Update tests to import the Fastify instance instead of the Express app.

## Acceptance
- [ ] Replace the Express app factory in \`src/app.js\` with a Fastify factory exporting the same shape.
- [ ] Port each Express router under \`src/routes/\` to a Fastify plugin under \`src/plugins/\` keeping URL paths identical.
- [ ] Add \`@fastify/cors\` and \`@fastify/formbody\` to match the current Express middleware behavior.
- [ ] Update existing route tests to import the Fastify instance via \`app.inject\`.
- [ ] Verify the existing CI smoke test passes against the Fastify build with no response shape diffs.

## Risks
- Some Express middleware has no Fastify equivalent and may need a custom plugin.
- Default error format differs; the response shape diff will need a wrapper.
`;

const SAMPLE_CSV = `## Summary
Add a CSV export action to the todo app so the user can download every visible todo as a CSV file.

## Background
The user said: "add CSV export to my todo app". Users have asked to back up their todo list outside the app.

## Users
- Anyone using the todo app who wants an offline copy.

## Goals
- Add a visible Export CSV button on the main todo screen.
- Generate a CSV with one row per todo plus a header row.
- Trigger a browser download with a sensible default filename.

## Non-goals
- No re-import from CSV.
- No server-side persistence of the export.

## Solution sketch
- New \`src/exports/toCsv.ts\` returning a CSV string for a Todo[] input.
- New \`src/components/ExportCsvButton.tsx\` wiring to the existing todos store.
- Use \`URL.createObjectURL\` + a hidden \`<a download>\` for the download.

## Acceptance
- [ ] Add \`src/exports/toCsv.ts\` exporting a pure function that maps \`Todo[]\` to a CSV string with header \`id,title,done,createdAt\`.
- [ ] Add \`src/components/ExportCsvButton.tsx\` rendering an Export CSV button that calls \`toCsv\` over the current todos.
- [ ] Trigger a browser download named \`todos-YYYY-MM-DD.csv\` from the button click.
- [ ] Render the button in the existing todo list header without disturbing keyboard navigation.

## Risks
- Date formatting may differ across browsers; pin to ISO YYYY-MM-DD.
- Quoting rules for titles containing commas or newlines must follow RFC 4180.
`;

describe('validatePrd — accepts well-formed PRDs', () => {
  it('passes the /health + /version sample', () => {
    const result = validatePrd(SAMPLE_HEALTH);
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
    expect(result.outOfOrder).toEqual([]);
    expect(result.malformedAcceptance).toEqual([]);
    expect(result.acceptance.length).toBeGreaterThanOrEqual(3);
    expect(result.acceptance.length).toBeLessThanOrEqual(7);
  });

  it('passes the Express-to-Fastify sample', () => {
    const result = validatePrd(SAMPLE_FASTIFY);
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
    expect(result.acceptance).toHaveLength(5);
  });

  it('passes the CSV-export sample', () => {
    const result = validatePrd(SAMPLE_CSV);
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
    expect(result.acceptance).toHaveLength(4);
  });
});

describe('validatePrd — rejects malformed PRDs', () => {
  it('flags missing sections', () => {
    const truncated = SAMPLE_HEALTH.split('## Risks')[0] ?? '';
    const result = validatePrd(truncated);
    expect(result.ok).toBe(false);
    expect(result.missing).toContain('Risks');
  });

  it('flags an Acceptance section with no items', () => {
    const empty = SAMPLE_HEALTH.replace(
      /## Acceptance[\s\S]*?(?=## Risks)/,
      '## Acceptance\n\n(none yet)\n\n',
    );
    const result = validatePrd(empty);
    expect(result.ok).toBe(false);
    expect(result.acceptance).toEqual([]);
  });

  it('flags malformed checklist items', () => {
    const malformed = SAMPLE_HEALTH.replace(
      '- [ ] Mount the probes router at `/` from `src/app.js`.',
      '-[ ] Mount the probes router at `/` from `src/app.js`.',
    );
    const result = validatePrd(malformed);
    expect(result.ok).toBe(false);
    expect(result.malformedAcceptance.length).toBeGreaterThan(0);
  });

  it('flags out-of-order sections', () => {
    // Swap Goals and Users.
    const swapped = SAMPLE_HEALTH.replace(/## Users[\s\S]*?(?=## Goals)/, 'PLACEHOLDER_USERS\n')
      .replace(/## Goals[\s\S]*?(?=## Non-goals)/, '## Users\n- placeholder.\n\n')
      .replace('PLACEHOLDER_USERS', '## Goals\n- placeholder goal.\n');
    const result = validatePrd(swapped);
    // Either the Goals section ends up before Users in the linear scan,
    // or one ends up missing — either way the validator should fail.
    expect(result.ok).toBe(false);
  });

  it('exports the canonical section list for downstream parsers (M2.2 reuse)', () => {
    expect(PRD_SECTIONS).toEqual([
      'Summary',
      'Background',
      'Users',
      'Goals',
      'Non-goals',
      'Solution sketch',
      'Acceptance',
      'Risks',
    ]);
  });
});
