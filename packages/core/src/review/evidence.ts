import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_REVIEW_EVIDENCE_CHARS = 100_000;
const MAX_UNTRACKED_FILES = 20;

/** Collect tracked changes plus bounded untracked file contents for review. */
export async function collectWorkspaceDiff(repoRoot: string): Promise<string> {
  try {
    const tracked = await runGitCapture(repoRoot, [
      'diff',
      '--no-ext-diff',
      '--binary',
      'HEAD',
      '--',
      '.',
    ]);
    const untrackedRaw = await runGitCapture(repoRoot, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ]);
    const sections: string[] = [];
    if (tracked.trim().length > 0) sections.push(tracked);

    const root = path.resolve(repoRoot);
    const untracked = untrackedRaw
      .split('\0')
      .filter((item) => item.length > 0)
      .filter(
        (item) =>
          item !== '.beaver-transcript.jsonl' && item !== '.beaver' && !item.startsWith('.beaver/'),
      );
    for (const relative of untracked.slice(0, MAX_UNTRACKED_FILES)) {
      const absolute = path.resolve(root, relative);
      if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) continue;
      try {
        const stat = await fs.promises.stat(absolute);
        if (!stat.isFile()) continue;
        const body = await fs.promises.readFile(absolute, 'utf8');
        sections.push(
          `diff --git a/${relative} b/${relative}\nnew file\n--- /dev/null\n+++ b/${relative}\n${body}`,
        );
      } catch {
        // A file can disappear while an agent is still flushing output.
      }
    }
    return sections.join('\n').slice(0, MAX_REVIEW_EVIDENCE_CHARS);
  } catch {
    // Missing/corrupt git state yields no evidence. Reviewers fail closed.
    return '';
  }
}

function runGitCapture(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString('utf8'));
        return;
      }
      reject(
        new Error(
          `git ${args.join(' ')} exited ${code}: ${Buffer.concat(stderr).toString('utf8').trim()}`,
        ),
      );
    });
  });
}
