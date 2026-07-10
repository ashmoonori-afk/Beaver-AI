import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Allocate a collision-free transcript under Beaver's runtime directory. */
export function allocateTranscriptPath(workdir: string, provider: string): string {
  const directory = path.join(workdir, '.beaver', 'transcripts');
  fs.mkdirSync(directory, { recursive: true });
  return path.join(directory, `${provider}-${randomUUID()}.jsonl`);
}
