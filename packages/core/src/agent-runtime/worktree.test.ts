// Integration tests for createWorktree / removeWorktree.
// Uses a real git binary against a freshly-initialized repo per test.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  abortMerge,
  branchName,
  commitWorktreeChanges,
  createWorktree,
  mergeBranchInto,
  removeWorktree,
} from './worktree.js';

let repoRoot: string;
let scratch: string;

function runGit(cwd: string, args: string[]): void {
  const res = spawnSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
  }
}

function readGit(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-worktree-'));
  repoRoot = path.join(scratch, 'repo');
  fs.mkdirSync(repoRoot);
  // Bootstrap a real git repo with one commit (worktree add -b needs a base).
  runGit(repoRoot, ['init', '--quiet', '--initial-branch=main']);
  runGit(repoRoot, ['config', 'user.email', 'beaver-test@example.com']);
  runGit(repoRoot, ['config', 'user.name', 'Beaver Test']);
  runGit(repoRoot, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# test\n');
  runGit(repoRoot, ['add', '.']);
  runGit(repoRoot, ['commit', '--quiet', '-m', 'init']);
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('branchName', () => {
  it('formats `beaver/<runId>/<agentId>`', () => {
    expect(branchName('r1', 'a1')).toBe('beaver/r1/a1');
  });
});

describe('createWorktree', () => {
  it('creates the worktree directory with the configured branch', async () => {
    const wtPath = path.join(scratch, 'wt');
    const handle = await createWorktree({
      repoRoot,
      runId: 'r1',
      agentId: 'a1',
      path: wtPath,
    });

    expect(handle.path).toBe(wtPath);
    expect(handle.branch).toBe('beaver/r1/a1');
    expect(fs.existsSync(wtPath)).toBe(true);
    // Worktree gets a copy of the seeded README.md.
    expect(fs.existsSync(path.join(wtPath, 'README.md'))).toBe(true);

    // Branch is registered with git.
    const res = spawnSync('git', ['branch', '--list', 'beaver/r1/a1'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(res.stdout).toContain('beaver/r1/a1');
  });

  it('rejects if the repo is not a git directory', async () => {
    const notARepo = path.join(scratch, 'plain');
    fs.mkdirSync(notARepo);
    await expect(
      createWorktree({
        repoRoot: notARepo,
        runId: 'r1',
        agentId: 'a1',
        path: path.join(scratch, 'wt2'),
      }),
    ).rejects.toThrow();
  });
});

describe('removeWorktree', () => {
  it('removes the worktree directory and deletes the branch', async () => {
    const wtPath = path.join(scratch, 'wt');
    const handle = await createWorktree({
      repoRoot,
      runId: 'r1',
      agentId: 'a1',
      path: wtPath,
    });

    await removeWorktree({ repoRoot, path: handle.path, branch: handle.branch });

    expect(fs.existsSync(wtPath)).toBe(false);

    const res = spawnSync('git', ['branch', '--list', 'beaver/r1/a1'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(res.stdout).toBe('');
  });

  it('survives a dirty worktree (uncommitted edits) thanks to --force', async () => {
    const wtPath = path.join(scratch, 'wt');
    const handle = await createWorktree({
      repoRoot,
      runId: 'r1',
      agentId: 'a1',
      path: wtPath,
    });
    fs.writeFileSync(path.join(wtPath, 'dirty.txt'), 'uncommitted\n');

    await expect(
      removeWorktree({ repoRoot, path: handle.path, branch: handle.branch }),
    ).resolves.toBeUndefined();
    expect(fs.existsSync(wtPath)).toBe(false);
  });
});

describe('mergeBranchInto (Phase 2-A INTEGRATING)', () => {
  it('commits previously uncommitted agent edits before integration', async () => {
    const wtPath = path.join(scratch, 'wt-uncommitted');
    const handle = await createWorktree({
      repoRoot,
      runId: 'r1',
      agentId: 'uncommitted',
      path: wtPath,
    });
    fs.writeFileSync(path.join(wtPath, 'agent-edit.ts'), 'export const edited = true;\n');

    await expect(
      commitWorktreeChanges({ workdir: wtPath, message: 'beaver: task uncommitted' }),
    ).resolves.toEqual({ committed: true });
    await expect(mergeBranchInto({ repoRoot, branch: handle.branch })).resolves.toMatchObject({
      ok: true,
    });
    expect(fs.readFileSync(path.join(repoRoot, 'agent-edit.ts'), 'utf8')).toContain('edited');
  });

  it.each([
    ['ignored', true],
    ['unignored', false],
  ] as const)(
    'commits user output while excluding %s Beaver runtime state',
    async (_label, ignoreRuntime) => {
      if (ignoreRuntime) {
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), '.beaver/\n', 'utf8');
        runGit(repoRoot, ['add', '.gitignore']);
        runGit(repoRoot, ['commit', '--quiet', '-m', 'ignore Beaver runtime']);
      }
      const wtPath = path.join(scratch, `wt-runtime-${ignoreRuntime ? 'ignored' : 'visible'}`);
      const handle = await createWorktree({
        repoRoot,
        runId: 'r1',
        agentId: `runtime-${ignoreRuntime ? 'ignored' : 'visible'}`,
        path: wtPath,
      });
      fs.mkdirSync(path.join(wtPath, '.beaver'), { recursive: true });
      fs.writeFileSync(path.join(wtPath, '.beaver', 'runtime.db'), 'runtime only\n');
      fs.mkdirSync(path.join(wtPath, '.beaver-dogfood'), { recursive: true });
      fs.writeFileSync(path.join(wtPath, '.beaver-dogfood', 'result.json'), '{}\n');

      await expect(
        commitWorktreeChanges({ workdir: wtPath, message: 'beaver: runtime exclusion' }),
      ).resolves.toEqual({ committed: true });

      const committedPaths = readGit(wtPath, ['show', '--pretty=format:', '--name-only', 'HEAD'])
        .split(/\r?\n/)
        .filter(Boolean);
      expect(committedPaths).toEqual(['.beaver-dogfood/result.json']);
      expect(readGit(wtPath, ['status', '--short', '--untracked-files=all'])).toBe(
        ignoreRuntime ? '' : '?? .beaver/runtime.db',
      );
      await removeWorktree({ repoRoot, path: handle.path, branch: handle.branch });
    },
  );

  it('fast-forwards a clean per-task branch into HEAD', async () => {
    const wtPath = path.join(scratch, 'wt-clean');
    const handle = await createWorktree({
      repoRoot,
      runId: 'r1',
      agentId: 'a1',
      path: wtPath,
    });
    // Worker commits a non-conflicting file to its branch.
    fs.writeFileSync(path.join(wtPath, 'feature.ts'), 'export const x = 1;\n');
    runGit(wtPath, ['add', '.']);
    runGit(wtPath, ['commit', '--quiet', '-m', 'task a1 work']);

    const result = await mergeBranchInto({ repoRoot, branch: handle.branch });
    expect(result.ok).toBe(true);
    // The merged file landed on the user's HEAD.
    expect(fs.existsSync(path.join(repoRoot, 'feature.ts'))).toBe(true);
  });

  it('reports conflicted files instead of throwing', async () => {
    // Both HEAD and the branch edit the same file with diverging content.
    fs.writeFileSync(path.join(repoRoot, 'shared.ts'), 'main version\n');
    runGit(repoRoot, ['add', '.']);
    runGit(repoRoot, ['commit', '--quiet', '-m', 'main edits shared']);

    const wtPath = path.join(scratch, 'wt-conflict');
    const handle = await createWorktree({
      repoRoot,
      runId: 'r1',
      agentId: 'a2',
      path: wtPath,
      // Fork from BEFORE the main commit so the branch has its own
      // edit to the same line, guaranteeing a real conflict.
      branch: 'main~1',
    });
    fs.writeFileSync(path.join(wtPath, 'shared.ts'), 'task version\n');
    runGit(wtPath, ['add', '.']);
    runGit(wtPath, ['commit', '--quiet', '-m', 'task a2 edits shared']);

    const result = await mergeBranchInto({ repoRoot, branch: handle.branch });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.conflictedFiles).toContain('shared.ts');
    }
    // Caller is expected to abort the merge before retrying.
    await expect(abortMerge(repoRoot)).resolves.toBeUndefined();
  });
});
