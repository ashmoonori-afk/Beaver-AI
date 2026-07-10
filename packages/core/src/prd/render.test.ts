import { describe, expect, it } from 'vitest';

import type { RefinementResult } from '../orchestrator/refiner.js';

import { renderRefinementAsMarkdown } from './render.js';
import { validatePrd } from './validate.js';

// Fixture builder. Mirrors the shape produced by `LlmRefiner` in real
// runs so the test exercises the same field combinations.
function refinement(over: Partial<RefinementResult> = {}): RefinementResult {
  return {
    enrichedGoal: 'Add /health and /version endpoints to the Express service',
    assumptions: ['the existing Express app accepts new routers without conflict'],
    questions: [],
    prd: {
      overview:
        'Expose two read-only HTTP endpoints so monitoring tools can probe liveness and identify the deployed build.',
      goals: [
        'Return HTTP 200 with `{ "status": "ok" }` from GET /health',
        'Return HTTP 200 with `{ "version": "<semver>" }` from GET /version',
        'Add a smoke test that hits both endpoints over HTTP',
      ],
      userStories: [
        {
          id: 'US-001',
          title: 'Operator probes liveness',
          description: 'As an operator, I want a /health endpoint so I can probe liveness.',
          acceptanceCriteria: [
            'GET /health returns HTTP 200 with `{ "status": "ok" }`',
            'response is delivered in under 50 ms locally',
          ],
        },
        {
          id: 'US-002',
          title: 'Release engineer identifies build',
          description:
            'As a release engineer, I want a /version endpoint so I can confirm the deployed build.',
          acceptanceCriteria: [
            'GET /version returns HTTP 200 with `{ "version": "<semver>", "commit": "<sha>" }`',
            'commit defaults to `"unknown"` when GIT_COMMIT is unset',
          ],
        },
      ],
      nonGoals: ['no authentication on either endpoint'],
      successMetrics: ['both endpoints accessible from the public URL'],
    },
    mvp: {
      pitch: 'Two probe endpoints behind the existing Express app.',
      features: [
        'New `src/routes/probes.js` exporting an Express Router',
        'Mount the router from `src/app.js` at the root',
        'Read version from `package.json`',
      ],
      deferred: ['DB health check'],
      scope: 'half-day',
    },
    ready: true,
    ...over,
  };
}

describe('renderRefinementAsMarkdown — output passes validatePrd', () => {
  it('renders a complete refinement to a valid 8-section PRD', () => {
    const md = renderRefinementAsMarkdown(refinement(), 'add /health and /version');
    const result = validatePrd(md);
    expect(result.ok).toBe(true);
    expect(result.missing).toEqual([]);
    expect(result.outOfOrder).toEqual([]);
    expect(result.malformedAcceptance).toEqual([]);
    expect(result.acceptance.length).toBeGreaterThanOrEqual(3);
    expect(result.acceptance.length).toBeLessThanOrEqual(7);
  });

  it('cites the user goal verbatim in Background', () => {
    const md = renderRefinementAsMarkdown(refinement(), 'add /health and /version');
    expect(md).toContain('The user said: "add /health and /version"');
  });

  it('flattens userStories acceptanceCriteria into - [ ] items', () => {
    const md = renderRefinementAsMarkdown(refinement(), 'add /health and /version');
    const result = validatePrd(md);
    // 2 stories x 2 criteria = 4 items.
    expect(result.acceptance).toHaveLength(4);
    expect(result.acceptance[0]).toMatch(/GET \/health returns HTTP 200/);
    expect(result.acceptance[3]).toMatch(/commit defaults to/i);
  });

  it('extracts user roles from "As a ..." story descriptions', () => {
    const md = renderRefinementAsMarkdown(refinement(), 'add /health and /version');
    expect(md).toContain('- Operator.');
    expect(md).toContain('- Release engineer.');
  });
});

describe('renderRefinementAsMarkdown — degrades gracefully on partial refinements', () => {
  it('falls back to enrichedGoal when prd is missing', () => {
    const md = renderRefinementAsMarkdown(
      refinement({ prd: undefined, mvp: undefined }),
      'do thing',
    );
    const result = validatePrd(md);
    expect(result.ok).toBe(true);
    // Acceptance falls back to a single "satisfy goal" item.
    expect(result.acceptance).toHaveLength(1);
    expect(result.acceptance[0]).toMatch(/Satisfy the goal/);
    // Solution sketch falls back to a sentinel bullet.
    expect(md).toMatch(/Implementation details will be derived/);
  });

  it('falls back to mvp.pitch when prd is missing but mvp present', () => {
    const r = refinement({ prd: undefined });
    const md = renderRefinementAsMarkdown(r, 'do thing');
    expect(md).toContain('Two probe endpoints behind the existing Express app.');
  });

  it('synthesises a Risks bullet when refinement has no assumptions or questions', () => {
    const md = renderRefinementAsMarkdown(
      refinement({ prd: undefined, mvp: undefined, assumptions: [], questions: [] }),
      'do thing',
    );
    expect(md).toMatch(/## Risks\n- The goal text leaves implementation details/);
  });

  it('uses assumptions and one question for Risks when present', () => {
    const md = renderRefinementAsMarkdown(
      refinement({
        prd: undefined,
        mvp: undefined,
        assumptions: ['service is single-tenant'],
        questions: ['what about pagination?'],
      }),
      'do thing',
    );
    expect(md).toContain('- Assumption may be wrong: service is single-tenant.');
    expect(md).toContain('- Open question: what about pagination?.');
  });

  it('caps acceptance items at 7 even when refinement has more', () => {
    const many = refinement({
      prd: {
        overview: 'x',
        goals: ['g1'],
        nonGoals: ['n1'],
        successMetrics: ['s1'],
        userStories: [
          {
            id: 'US-001',
            title: 't',
            description: 'As a user, I want X.',
            acceptanceCriteria: Array.from({ length: 12 }, (_, i) => `criterion ${i + 1}`),
          },
        ],
      },
    });
    const md = renderRefinementAsMarkdown(many, 'g');
    const result = validatePrd(md);
    expect(result.ok).toBe(true);
    expect(result.acceptance).toHaveLength(7);
  });

  it('is idempotent — render output round-trips through validatePrd', () => {
    const md = renderRefinementAsMarkdown(refinement(), 'add /health');
    const result = validatePrd(md);
    expect(result.ok).toBe(true);
    // No malformed items even when criteria contain backticks/quotes.
    expect(result.malformedAcceptance).toEqual([]);
  });
});
