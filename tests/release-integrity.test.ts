import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'vitest';

interface PackageManifest {
  bin?: string | Record<string, string>;
}

const ROOT = path.resolve(import.meta.dirname, '..');

function packageManifestPaths(): string[] {
  return fs
    .readdirSync(path.join(ROOT, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(ROOT, 'packages', entry.name, 'package.json'))
    .filter((manifestPath) => fs.existsSync(manifestPath));
}

function binTargets(manifest: PackageManifest): string[] {
  if (typeof manifest.bin === 'string') return [manifest.bin];
  return Object.values(manifest.bin ?? {});
}

describe('workspace package manifests', () => {
  test.each(packageManifestPaths())('%s only publishes existing bin targets', (manifestPath) => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PackageManifest;
    const packageRoot = path.dirname(manifestPath);

    for (const target of binTargets(manifest)) {
      expect(fs.existsSync(path.resolve(packageRoot, target)), `${target} must exist`).toBe(true);
    }
  });
});
