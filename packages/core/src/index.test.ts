// Smoke test: every public symbol promised by the package surface is
// reachable from the barrel. Catches accidental drops in src/index.ts
// without requiring a sibling package to depend on @beaver-ai/core.

import { describe, it, expect } from 'vitest';

import * as core from './index.js';

describe('@beaver-ai/core barrel', () => {
  it('exposes provider types and schemas', () => {
    expect(core.UsageSchema).toBeDefined();
    expect(core.CostEstimateSchema).toBeDefined();
    expect(core.ArtifactRefSchema).toBeDefined();
    expect(core.RunResultSchema).toBeDefined();
    expect(core.CapabilitySchema).toBeDefined();
    expect(core.RunStatusSchema).toBeDefined();
    expect(core.CAPABILITIES).toBeDefined();
    expect(core.RUN_STATUSES).toBeDefined();
  });

  it('exposes plan schema and cycle helper', () => {
    expect(core.TaskSchema).toBeDefined();
    expect(core.PlanSchema).toBeDefined();
    expect(core.TaskRoleSchema).toBeDefined();
    expect(core.PlanModifierSchema).toBeDefined();
    expect(core.TASK_ROLES).toBeDefined();
    expect(core.TASK_ID_PATTERN).toBeInstanceOf(RegExp);
    expect(typeof core.findPlanCycle).toBe('function');
  });

  it('exposes model profiles, deterministic routing, and prompt composition', () => {
    expect(core.ModelProfileSchema).toBeDefined();
    expect(core.ModelQualityTierSchema).toBeDefined();
    expect(core.ModelRouteSelectorSchema).toBeDefined();
    expect(typeof core.matchModelFamily).toBe('function');
    expect(core.ModelRegistry).toBeDefined();
    expect(core.ModelRouter).toBeDefined();
    expect(typeof core.createDefaultModelRouter).toBe('function');
    expect(typeof core.prepareTaskInvocation).toBe('function');
    expect(typeof core.makeLlmModelRecommender).toBe('function');
    expect(typeof core.validateModelRouteRecommendation).toBe('function');
    expect(core.PromptPresetRegistry).toBeDefined();
    expect(typeof core.composeModelPrompt).toBe('function');
  });

  it('exposes cost accounting without execution limits', () => {
    expect(core.CostLedger).toBeDefined();
    expect(core.MeteredProviderAdapter).toBeDefined();
    expect(core.COST_EVENT_TYPES).toEqual(['cost.usage.recorded', 'cost.accounting.failed']);
  });

  it('exposes agent-ops schema and defaults', () => {
    expect(core.AgentOpsConfigSchema).toBeDefined();
    expect(core.AGENT_OPS_DEFAULTS.maxParallelAgents).toBe(5);
    expect(core.TierSchema).toBeDefined();
  });

  it('exposes workspace db wrapper, migration runner, and every DAO', () => {
    expect(typeof core.openDb).toBe('function');
    expect(typeof core.closeDb).toBe('function');
    expect(typeof core.runMigrations).toBe('function');
    // One representative function per DAO module.
    expect(typeof core.insertProject).toBe('function');
    expect(typeof core.insertRun).toBe('function');
    expect(typeof core.insertPlan).toBe('function');
    expect(typeof core.insertTask).toBe('function');
    expect(typeof core.insertAgent).toBe('function');
    expect(typeof core.insertEvent).toBe('function');
    expect(typeof core.post).toBe('function');
    expect(typeof core.insertCost).toBe('function');
    expect(typeof core.insertRate).toBe('function');
  });

  it('events DAO is append-only — no updateEvent / deleteEvent in barrel', () => {
    const c = core as Record<string, unknown>;
    expect(c.updateEvent).toBeUndefined();
    expect(c.deleteEvent).toBeUndefined();
  });

  it('does not expose a raw checkpoint status mutator that can reopen decisions', () => {
    const c = core as Record<string, unknown>;
    expect(c.updateCheckpointStatus).toBeUndefined();
    expect(c.insertCheckpoint).toBeUndefined();
    expect(c.answerCheckpoint).toBeUndefined();
    expect(c.decideCheckpoint).toBeUndefined();
    expect(c.insertWorkflowEventRow).toBeUndefined();
  });

  it('exposes both adapters, hook + shim install, and the audit', () => {
    expect(core.ClaudeCodeAdapter).toBeDefined();
    expect(core.CodexAdapter).toBeDefined();
    expect(typeof core.runHook).toBe('function');
    expect(typeof core.installHook).toBe('function');
    expect(typeof core.installShim).toBe('function');
    expect(typeof core.filesystemAudit).toBe('function');
    // Per-provider parse stays under namespaces because both export
    // parseLine / toAgentEvent.
    expect(typeof core.claudeCodeParse.parseLine).toBe('function');
    expect(typeof core.codexParse.parseLine).toBe('function');
  });

  it('exposes the pure workflow compiler and Plan/PRD adapters', () => {
    expect(typeof core.compileWorkflowV1).toBe('function');
    expect(typeof core.compilePlanWorkflowV1).toBe('function');
    expect(typeof core.compilePrdWorkflowV1).toBe('function');
    expect(typeof core.persistCompiledWorkflowRun).toBe('function');
  });

  it('exposes durable lease and fencing primitives', () => {
    expect(typeof core.claimRunLease).toBe('function');
    expect(typeof core.claimAttemptLease).toBe('function');
    expect(typeof core.commitAttemptCompletion).toBe('function');
    expect(typeof core.prepareProviderInvocation).toBe('function');
    expect(typeof core.commitProviderInvocationStart).toBe('function');
    expect(core.RuntimeLeaseError).toBeDefined();
  });

  it('exposes guarded effects, fenced workspaces, and immutable evidence bundles', () => {
    expect(core.GuardRegistry).toBeDefined();
    expect(typeof core.issueCapabilityLease).toBe('function');
    expect(typeof core.prepareEffect).toBe('function');
    expect(typeof core.dispatchPreparedEffect).toBe('function');
    expect(core.WorkspaceManager).toBeDefined();
    expect(typeof core.createNodeWorkspaceGitAdapter).toBe('function');
    expect(typeof core.createEvidenceBundle).toBe('function');
    expect(typeof core.verifyEvidenceBundle).toBe('function');
    expect(typeof core.assertEvidenceBundlePass).toBe('function');
    expect(typeof core.recordArtifactProvenance).toBe('function');
    expect(typeof core.commitAttemptEvidence).toBe('function');
    expect(typeof core.resolveCommandPolicy).toBe('function');
    expect(typeof core.runCommandObligation).toBe('function');
  });

  it('exposes the immutable prompt registry and resolver', () => {
    expect(typeof core.compilePromptRegistry).toBe('function');
    expect(typeof core.resolvePromptPreset).toBe('function');
    expect(typeof core.composePromptBundle).toBe('function');
    expect(typeof core.planPromptDelivery).toBe('function');
    expect(typeof core.createDefaultPromptRegistryV1).toBe('function');
    expect(core.PROMPT_RESOLVER_VERSION).toBe('beaver.prompt-resolver/v1');
  });

  it('exposes evidence-bound model eligibility and approval', () => {
    expect(typeof core.createModelCatalogSnapshot).toBe('function');
    expect(typeof core.evaluateModelEligibility).toBe('function');
    expect(typeof core.validateModelAdvisorRecommendation).toBe('function');
    expect(typeof core.approveModelRoute).toBe('function');
  });
});
