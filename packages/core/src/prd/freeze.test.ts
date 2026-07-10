import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { freezePrd } from './freeze.js';

let workdir: string;

beforeEach(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-freeze-'));
});

afterEach(() => {
  fs.rmSync(workdir, { recursive: true, force: true });
});

describe('freezePrd', () => {
  it('copies prd-draft.md to prd.md and writes PROMPT.md alongside it', async () => {
    const beaverDir = path.join(workdir, '.beaver');
    fs.mkdirSync(beaverDir, { recursive: true });
    const draftBody = '## Summary\nbuild a tiny todo\n\n## Acceptance\n- [ ] first item\n';
    fs.writeFileSync(path.join(beaverDir, 'prd-draft.md'), draftBody, 'utf8');

    const result = await freezePrd({ repoRoot: workdir });

    expect(result.id).toMatch(/^prd-/);
    expect(result.prdPath).toBe(path.join(beaverDir, 'prd.md'));
    expect(result.promptPath).toBe(path.join(beaverDir, 'PROMPT.md'));
    expect(new Date(result.frozenAt).toString()).not.toBe('Invalid Date');

    expect(fs.readFileSync(result.prdPath, 'utf8')).toBe(draftBody);
    const promptBody = fs.readFileSync(result.promptPath, 'utf8');
    expect(promptBody).toContain('You are Beaver.');
    expect(promptBody).toContain('Your single source of truth is ./prd.md');
  });

  it('creates .beaver/ if missing before reading the draft errors out', async () => {
    // No draft file → readFile throws. We don't pre-create .beaver
    // here, so freezePrd's mkdir runs first and the missing-draft
    // error is the second-to-fail step.
    await expect(freezePrd({ repoRoot: workdir })).rejects.toThrow();
    // .beaver should still have been created.
    expect(fs.existsSync(path.join(workdir, '.beaver'))).toBe(true);
  });

  it('overwrites an existing prd.md and PROMPT.md', async () => {
    const beaverDir = path.join(workdir, '.beaver');
    fs.mkdirSync(beaverDir, { recursive: true });
    fs.writeFileSync(path.join(beaverDir, 'prd-draft.md'), 'new body', 'utf8');
    fs.writeFileSync(path.join(beaverDir, 'prd.md'), 'OLD', 'utf8');
    fs.writeFileSync(path.join(beaverDir, 'PROMPT.md'), 'OLD', 'utf8');

    const result = await freezePrd({ repoRoot: workdir });
    expect(fs.readFileSync(result.prdPath, 'utf8')).toBe('new body');
    expect(fs.readFileSync(result.promptPath, 'utf8')).not.toBe('OLD');
  });

  it('honours an explicit draftPath', async () => {
    const customDraft = path.join(workdir, 'custom-draft.md');
    fs.writeFileSync(customDraft, '## Summary\ncustom\n', 'utf8');
    const result = await freezePrd({ repoRoot: workdir, draftPath: customDraft });
    expect(fs.readFileSync(result.prdPath, 'utf8')).toContain('custom');
  });
});
