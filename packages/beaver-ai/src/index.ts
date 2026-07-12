// beaver-ai package public surface.
//
// The library facade — `Beaver` — and supporting types are defined in
// ./api.ts. The CLI (packages/cli) imports `Beaver` from this package; the
// programmatic library API and the CLI go through the exact same code path.

export * from './api.js';
export * from './runtime.js';
export * from './evals/canonical.js';
export * from './evals/artifacts.js';
export * from './evals/execute.js';
export * from './evals/oracle.js';
export * from './evals/pairing.js';
export * from './evals/report.js';
export * from './evals/runner.js';
export * from './evals/schema.js';
export * from './evals/statistics.js';
export * from './evals/suite.js';
export * from './evals/validity.js';
