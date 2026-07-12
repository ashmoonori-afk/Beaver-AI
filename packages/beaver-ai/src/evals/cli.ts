import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { canonicalJson } from './canonical.js';
import { runDeterministicSuite } from './execute.js';

export async function runEvalCli(argv: readonly string[]): Promise<number> {
  const command = argv[0];
  if (command !== 'fast' && command !== 'recovery') {
    process.stderr.write('usage: eval-cli <fast|recovery> [--artifact-root <path>]\n');
    return 2;
  }
  const rootIndex = argv.indexOf('--artifact-root');
  const artifactRoot =
    rootIndex === -1
      ? path.resolve('.beaver/evals/artifacts')
      : path.resolve(argv[rootIndex + 1] ?? '');
  if (rootIndex !== -1 && (argv[rootIndex + 1] === undefined || argv[rootIndex + 1] === '')) {
    process.stderr.write('--artifact-root requires a non-empty path\n');
    return 2;
  }

  const { report, reportArtifact } = await runDeterministicSuite({
    lane: command === 'fast' ? 'DF-0' : 'DF-4',
    artifactRoot,
  });
  process.stdout.write(
    `${canonicalJson({
      specVersion: report.specVersion,
      reportId: report.reportId,
      lane: report.lane,
      status: report.status,
      summary: report.summary,
      reportDigest: reportArtifact.digest,
      semanticResultDigest: report.semanticResultDigest,
      artifactRoot,
      unsupportedCapabilities: report.unsupportedCapabilities,
    })}\n`,
  );
  return report.status === 'passed' ? 0 : 1;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  pathToFileURL(path.resolve(invokedPath)).href === import.meta.url
) {
  process.exitCode = await runEvalCli(process.argv.slice(2));
}
