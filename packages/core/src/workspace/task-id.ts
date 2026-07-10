/**
 * The plan format intentionally uses short task ids such as `implement-api`,
 * while the ledger's tasks.id is globally unique. Namespace plan ids by run
 * at the storage boundary so repeated plans never collide across runs.
 */
export function taskLedgerId(runId: string, planTaskId: string): string {
  return `${runId}:${planTaskId}`;
}
