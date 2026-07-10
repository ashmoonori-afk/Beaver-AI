import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { projectIdForRoot } from './project-id.js';

describe('projectIdForRoot', () => {
  it('returns the same id for equivalent relative and absolute paths', () => {
    const absolute = path.resolve('workspace');
    expect(projectIdForRoot('workspace')).toBe(projectIdForRoot(absolute));
  });

  it('does not collide for equal basenames under different parents', () => {
    expect(projectIdForRoot('/tmp/one/project')).not.toBe(projectIdForRoot('/tmp/two/project'));
  });

  it('uses the public project id shape', () => {
    expect(projectIdForRoot('/tmp/project')).toMatch(/^p-[0-9a-f]{12}$/);
  });

  it('canonicalizes filesystem symlinks before hashing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-project-id-'));
    const link = `${root}-link`;
    try {
      fs.symlinkSync(root, link, 'dir');
      expect(projectIdForRoot(link)).toBe(projectIdForRoot(root));
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
