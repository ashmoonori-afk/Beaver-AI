import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Stable ledger identifier for a workspace.
 *
 * Every surface that reads or writes runs must derive the id through this
 * function. Hashing the normalized absolute path avoids collisions between
 * repositories with the same directory name while keeping the id portable
 * across the library and terminal CLI.
 */
export function projectIdForRoot(rootPath: string): string {
  const absolute = path.resolve(rootPath);
  // macOS commonly exposes /var as a symlink to /private/var. `cwd()`
  // resolves that symlink while temp/workspace paths supplied by callers may
  // not, so path.resolve alone can split one project into two ledger ids.
  let normalized = absolute;
  try {
    normalized = fs.realpathSync.native(absolute);
  } catch {
    // `init` may be called before the target directory exists. The absolute
    // path is still deterministic and will be canonical once it is created.
  }
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return `p-${digest}`;
}
