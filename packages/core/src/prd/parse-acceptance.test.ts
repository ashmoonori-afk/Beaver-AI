import { describe, expect, it } from 'vitest';

import { parseAcceptanceChecklist } from './parse-acceptance.js';

// 20 fixture PRDs covering common LLM deviations from the
// prd-author.md prompt. Per PRD M2.2 acceptance: parse accuracy ≥ 90%.

interface Fixture {
  name: string;
  body: string;
  expected: { count: number; firstText?: string; lastText?: string; mustContain?: string };
}

const FIXTURES: Fixture[] = [
  {
    name: '01_canonical_3_items',
    body: `## Acceptance
- [ ] Add /health endpoint.
- [ ] Add /version endpoint.
- [ ] Add supertest smoke test.`,
    expected: {
      count: 3,
      firstText: 'Add /health endpoint.',
      lastText: 'Add supertest smoke test.',
    },
  },
  {
    name: '02_one_item',
    body: `## Acceptance
- [ ] Just do one thing.`,
    expected: { count: 1, firstText: 'Just do one thing.' },
  },
  {
    name: '03_seven_items',
    body: `## Acceptance
- [ ] One.
- [ ] Two.
- [ ] Three.
- [ ] Four.
- [ ] Five.
- [ ] Six.
- [ ] Seven.`,
    expected: { count: 7 },
  },
  {
    name: '04_done_mixed_with_pending',
    body: `## Acceptance
- [x] Setup boilerplate.
- [ ] Add /add endpoint.
- [ ] Add CSV export.`,
    expected: { count: 3, firstText: 'Setup boilerplate.' },
  },
  {
    name: '05_capital_X_done',
    body: `## Acceptance
- [X] Already done.
- [ ] Pending.`,
    expected: { count: 2 },
  },
  {
    name: '06_indent_with_tab',
    body: `## Acceptance
\t- [ ] Tab-indented item.
\t- [ ] Another.`,
    expected: { count: 2 },
  },
  {
    name: '07_indent_with_two_spaces',
    body: `## Acceptance
  - [ ] Two-space indented.
  - [ ] Another.`,
    expected: { count: 2 },
  },
  {
    name: '08_extra_blank_lines_between',
    body: `## Acceptance

- [ ] First.

- [ ] Second.

- [ ] Third.`,
    expected: { count: 3 },
  },
  {
    name: '09_trailing_section',
    body: `## Acceptance
- [ ] One.
- [ ] Two.

## Risks
- Some risk.`,
    expected: { count: 2 },
  },
  {
    name: '10_acceptance_inside_fenced_example',
    body: `## Acceptance
- [ ] Real one.

## Background
Example below:
\`\`\`
## Acceptance
- [ ] FAKE example item.
\`\`\``,
    expected: { count: 1, firstText: 'Real one.' },
  },
  {
    name: '11_alt_heading_acceptance_criteria',
    body: `## Acceptance criteria
- [ ] Item one.
- [ ] Item two.`,
    expected: { count: 2 },
  },
  {
    name: '12_alt_heading_acceptance_checklist',
    body: `## Acceptance checklist
- [ ] Item.`,
    expected: { count: 1 },
  },
  {
    name: '13_unrelated_acceptance_subheading',
    body: `## Solution sketch
### Acceptance criteria for US-001
- describe one
- describe two
## Acceptance
- [ ] Real one.`,
    expected: { count: 1, firstText: 'Real one.' },
  },
  {
    name: '14_no_acceptance_section',
    body: `## Summary
Some PRD.`,
    expected: { count: 0 },
  },
  {
    name: '15_acceptance_but_no_items',
    body: `## Acceptance

(none yet)`,
    expected: { count: 0 },
  },
  {
    name: '16_loose_format_warned',
    body: `## Acceptance
- [] Missing inner space.
- [ ] Proper one.`,
    expected: { count: 1, firstText: 'Proper one.', mustContain: '- [ ] Proper one.' },
  },
  {
    name: '17_star_bullet_loose_only',
    body: `## Acceptance
* [ ] Star bullets are non-standard.
- [ ] Dash works.`,
    expected: { count: 1, firstText: 'Dash works.' },
  },
  {
    name: '18_inline_markdown_in_body',
    body: `## Acceptance
- [ ] Add \`src/probes.js\` with two routes.
- [ ] Mount at \`/\` from \`src/app.js\`.`,
    expected: { count: 2, firstText: 'Add `src/probes.js` with two routes.' },
  },
  {
    name: '19_long_text_unicode',
    body: `## Acceptance
- [ ] 한글로 된 acceptance 항목도 통과한다.
- [ ] Émoji-free 정책을 지킨다.`,
    expected: { count: 2 },
  },
  {
    name: '20_consecutive_acceptance_sections_first_wins',
    body: `## Acceptance
- [ ] First section.

## Other

## Acceptance
- [ ] Second section (ignored).`,
    expected: { count: 1, firstText: 'First section.' },
  },
];

describe('parseAcceptanceChecklist — 20 fixture PRDs', () => {
  let passes = 0;
  for (const f of FIXTURES) {
    it(f.name, () => {
      const r = parseAcceptanceChecklist(f.body);
      expect(r.items).toHaveLength(f.expected.count);
      if (f.expected.firstText !== undefined) {
        expect(r.items[0]?.text).toBe(f.expected.firstText);
      }
      if (f.expected.lastText !== undefined) {
        expect(r.items[r.items.length - 1]?.text).toBe(f.expected.lastText);
      }
      passes += 1;
    });
  }

  // PRD M2.2 acceptance: ≥ 90% accuracy on the 20-fixture set. With
  // 20 cases that's ≥ 18 passing. The block above already throws on
  // any failing case so this is a defence-in-depth check.
  it('overall accuracy is ≥ 90% (≥ 18 of 20 fixtures pass)', () => {
    expect(passes).toBeGreaterThanOrEqual(18);
  });
});

describe('parseAcceptanceChecklist — properties', () => {
  it('preserves checklist order via idx (0-based, monotonic)', () => {
    const r = parseAcceptanceChecklist(`## Acceptance
- [ ] alpha
- [ ] bravo
- [ ] charlie`);
    expect(r.items.map((i) => i.idx)).toEqual([0, 1, 2]);
  });

  it('flags loose checkbox forms as warnings without dropping the section', () => {
    const r = parseAcceptanceChecklist(`## Acceptance
-[ ] missing space after dash
- [ ] correct one
- [] missing inner space`);
    expect(r.items).toHaveLength(1);
    expect(r.warnings).toHaveLength(2);
  });

  it('returns done=true for [x] items', () => {
    const r = parseAcceptanceChecklist(`## Acceptance
- [x] done
- [ ] pending`);
    expect(r.items[0]?.done).toBe(true);
    expect(r.items[1]?.done).toBe(false);
  });
});
