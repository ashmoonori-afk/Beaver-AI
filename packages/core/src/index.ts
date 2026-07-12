// @beaver-ai/core public surface.
//
// Single barrel. No alias renames (P0.S2 spaghetti rule) so the source
// module of each name remains visible at the import site.

// types/
export * from './types/usage.js';
export * from './types/artifact.js';
export * from './types/event.js';
export * from './types/tool.js';
export * from './types/provider.js';

// events/ (typed durable workflow ledger)
export * from './events/schema.js';
export * from './events/append.js';
export * from './events/follow.js';
export * from './events/legacy.js';
export * from './events/projection.js';

// plan/
export * from './plan/schema.js';
export * from './plan/cycle.js';

// models/ (profiles + family inference + immutable registry)
export * from './models/schema.js';
export * from './models/family.js';
export * from './models/registry.js';
export * from './models/defaults.js';
export * from './models/certification.js';

// routing/ (explicit > task > role > default)
export * from './routing/router.js';
export * from './routing/defaults.js';
export * from './routing/invocation.js';
export * from './routing/recommendation.js';

// prompts/ (common core + model tuning presets)
export * from './prompts/presets.js';
export * from './prompts/composer.js';
export * from './prompts/defaults.js';

// cost accounting/
export * from './cost/manager.js';
export * from './cost/metered-adapter.js';

// agent-runtime/
export * from './agent-runtime/schema.js';
export * from './agent-runtime/lifecycle.js';
export * from './agent-runtime/worktree.js';
export * from './agent-runtime/workspace-manager.js';

// agent-baseline/
export * from './agent-baseline/render.js';
export * from './agent-baseline/write-to-worktree.js';

// orchestrator/
export * from './orchestrator/fsm.js';
export * from './orchestrator/loop.js';
export * from './orchestrator/refiner.js';
export * from './orchestrator/handoff.js';
export * as decisions from './orchestrator/decisions/index.js';

// refinement/ (W.12.1 — real LLM-backed PRD/MVP)
export * from './refinement/llm-refiner.js';
export * from './refinement/parse.js';
export * from './refinement/prompt.js';

// planning/ (W.12.3 — PRD-driven Plan generation)
export * from './planning/llm-planner.js';
export * from './planning/prompt.js';

// review/ (Phase 1-A — real reviewer, no more always-accept)
export * from './review/llm-reviewer.js';
export * from './review/prompt.js';
export * from './review/evidence.js';

// sandbox/
export * from './sandbox/patterns.js';
export * from './sandbox/classify.js';

// cost (rate_table -> USD helper)
export * from './cost/cost.js';
export * from './cost/seed.js';

// providers/_shared/
export * from './providers/_shared/spawn.js';
export * from './providers/_shared/kill.js';

// providers/claude-code/
// Per-provider parse + protocol live under namespaces to disambiguate
// `parseLine` / `toAgentEvent` (each provider exports its own).
export * as claudeCodeProtocol from './providers/claude-code/protocol.js';
export * as claudeCodeParse from './providers/claude-code/parse.js';
export * from './providers/claude-code/adapter.js';
export * from './providers/claude-code/hook-core.js';
export * from './providers/claude-code/hook-install.js';

// providers/codex/
export * as codexProtocol from './providers/codex/protocol.js';
export * as codexParse from './providers/codex/parse.js';
export * from './providers/codex/adapter.js';
export * from './providers/codex/shim-install.js';
export * from './providers/codex/audit.js';

// feedback/ (checkpoint primitive)
export * from './feedback/checkpoint.js';

// wiki/
export * from './wiki/bootstrap.js';
export * from './wiki/ingest.js';
export * from './wiki/query.js';
export * from './wiki/checkpoint-hook.js';

// workspace/ (SQLite ledger)
export * from './workspace/db.js';
export * from './workspace/migrate.js';
export * from './workspace/transaction.js';
export * from './workspace/project-id.js';
export * from './workspace/task-id.js';
export * from './workspace/dao/projects.js';
export * from './workspace/dao/runs.js';
export * from './workspace/dao/plans.js';
export * from './workspace/dao/tasks.js';
export * from './workspace/dao/agents.js';
export {
  EventRowSchema,
  insertEvent,
  getEvent,
  listEventsByRun,
  listEventsSince,
  listEventsByType,
} from './workspace/dao/events.js';
export type { EventRow, InsertEventInput } from './workspace/dao/events.js';
export {
  CheckpointRowSchema,
  getCheckpoint,
  listPendingCheckpoints,
  getCheckpointByOwnerGeneration,
  nextCheckpointGeneration,
} from './workspace/dao/checkpoints.js';
export type { CheckpointRow } from './workspace/dao/checkpoints.js';
export * from './workspace/dao/costs.js';
export * from './workspace/dao/rate_table.js';
export * from './workspace/dao/prd_runs.js';
export * from './workspace/dao/prd_tasks.js';
export * from './workspace/dao/log_lines.js';
export * from './workspace/dao/cost_ticks.js';
export * from './workspace/dao/workflow-definitions.js';
export * from './workspace/dao/workflow-versions.js';

// workflow/ — pure v1 compiler, immutable persistence, and legacy source adapters
export * from './workflow/schema.js';
export * from './workflow/canonical-json.js';
export * from './workflow/errors.js';
export * from './workflow/compiler.js';
export * from './workflow/persist.js';
export * from './workflow/adapters/common.js';
export * from './workflow/adapters/plan.js';
export * from './workflow/adapters/prd.js';

// runtime/ — durable scheduler ownership and stale-writer fencing
export * from './runtime/errors.js';
export * from './runtime/lease.js';
export * from './runtime/invocation.js';
export * from './runtime/guard-effects.js';
export * from './runtime/usage.js';
export * from './runtime/hook-attestation.js';

// scheduler/ — pinned graph execution, recovery, coordination, and fork lineage
export * from './scheduler/durable-scheduler.js';
export * from './scheduler/coordinator.js';
export * from './scheduler/recovery.js';
export * from './scheduler/fork.js';
export * from './workflow/executors/registry.js';

// inspection/ — canonical, redacted read-only projection
export * from './inspection/projection.js';

// verification/ — immutable proof bundles and durable success gates
export * from './verification/evidence-bundle.js';
export * from './verification/evidence-ledger.js';
export * from './verification/runner.js';

// prompts/v1 — serializable Senpi-inspired registry and fail-closed resolver
export * from './prompts/v1/registry.js';
export * from './prompts/v1/composer.js';
export * from './prompts/v1/defaults.js';

// prd/ (v0.2 — author + render + freeze + parse + dispatcher + reviewer)
export * from './prd/render.js';
export * from './prd/validate.js';
export * from './prd/freeze.js';
export * from './prd/parse-acceptance.js';
export * from './prd/dispatcher.js';
export * from './prd/reviewer.js';

// metrics — v0.2 M4.2 KR1/KR2/KR5 logger.
export * from './metrics.js';
