// Beaver AI library entry point.
//
// Wires together the orchestrator (P2.S3), agent adapters (P1.S2/S4),
// rate-table-aware token/cost accounting (P0.S3 + P1.S2), and the SQLite ledger
// (P0.S3) into a single `Beaver` facade. The terminal CLI and library
// drive this same surface — there is no separate code path for
// programmatic vs terminal invocation.

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import {
  ClaudeCodeAdapter,
  CostLedger,
  BEAVER_COMMON_CORE_PROMPT,
  CodexAdapter,
  DEFAULT_ROLE_PROMPTS,
  PlanSchema,
  answer as answerCheckpoint,
  closeDb,
  dispatchPrdTasks,
  getRun,
  listPlansByRun,
  insertEvent,
  insertLogLine,
  insertProject,
  insertRate,
  insertRun,
  listEventsByRun,
  listPendingCheckpoints,
  makeLlmModelRecommender,
  makeLlmPlanner,
  makeLlmRefiner,
  makeLlmReviewer,
  makePrdReviewer,
  meterProviderAdapter,
  openDb,
  prepareTaskInvocation,
  post as postCheckpoint,
  projectIdForRoot,
  resolveAndComposeModelPrompt,
  createDefaultModelRouter,
  runMigrations,
  runOrchestrator,
  roleSelectorsFromRecommendation,
  renderModelRouteRecommendation,
  seedRatesFromJson,
  taskLedgerId,
  updateRunStatus,
  validateModelRouteRecommendation,
  waitForAnswer,
  wikiQueryFor,
  type AgentEvent,
  type Db,
  type DispatchResult,
  type ModelRouteSelector,
  type ModelRouter,
  type ModelProviderId,
  type ModelRecommender,
  type ModelRouteRecommendation,
  type ParentRunContext,
  type Plan,
  type Planner,
  type PromptComponentManifestEntry,
  type PromptPresetRegistry,
  type ProviderAdapter,
  type Refiner,
  type RunState,
  type ResolvedModelRoute,
  type ResolvedModelProfile,
  type Task,
  type TaskRole,
  type WikiQueryFn,
} from '@beaver-ai/core';

const DEFAULT_BEAVER_DIR = '.beaver';

export interface BeaverOptions {
  /** Project root (a git repo). Defaults to process.cwd(). */
  rootPath?: string;
  /** Custom Claude adapter — tests/fixtures inject a mock-cli driven adapter. */
  claudeAdapter?: ProviderAdapter;
  /** Custom Codex adapter. */
  codexAdapter?: ProviderAdapter;
  /** Model catalog/router override. Defaults to Beaver's role matrix. */
  modelRouter?: ModelRouter;
  /** Stable prompt core shared by every routed model. */
  commonCorePrompt?: string;
  /** Optional role instruction overrides layered after the common core. */
  rolePrompts?: Partial<Record<TaskRole, string>>;
  /** Prompt preset registry override for project policy and controlled evals. */
  promptPresetRegistry?: PromptPresetRegistry;
  /** Override the SQLite path (default: <rootPath>/.beaver/beaver.db). */
  dbPath?: string;
  /** Auto-answer the final-review checkpoint with 'approve'. Default true
   *  for the library convenience API; CLI sets false and prompts the user. */
  autoApproveFinalReview?: boolean;
  /** Sprint A — auto-answer the plan-approval checkpoint with 'approve'.
   *  When undefined, follows `autoApproveFinalReview` so the terminal CLI
   *  default (which leaves final-review for the user) also leaves
   *  plan-approval for the user. Set explicitly to override. The env
   *  `BEAVER_AUTO_APPROVE_PLAN=1` always wins. */
  autoApprovePlan?: boolean;
  /** Explicitly approve the LLM-recommended model route set. This is kept
   *  separate from the general workflow auto-approval switches so a caller
   *  cannot opt into model selection accidentally. Default false. */
  autoApproveModelRoutes?: boolean;
  /** Override the LLM route advisor. Primarily useful for deterministic
   *  evaluation and tests; returned recommendations are still validated
   *  against the active model catalog before they can be approved. */
  modelRecommender?: ModelRecommender;
  /** Sprint C — disable wiki-hint prepending on human-decision
   *  checkpoints. When true (or env BEAVER_DISABLE_WIKI_HINTS=1), the
   *  orchestrator skips wikiQuery and posts plain prompts. */
  disableWikiHints?: boolean;
  /** v0.2 M2.6 — when true (or env `BEAVER_ALWAYS_ACCEPT=1`), the
   *  PRD dispatcher omits the reviewer and marks every task done
   *  after one coder call. Restores v0.1 always-accept behaviour for
   *  benchmarking + escape hatch when the reviewer is misbehaving. */
  alwaysAccept?: boolean;
  /** v0.2.2 — when true (or env BEAVER_AUTO_CONFIRM_REFINEMENT=1),
   *  the orchestrator skips the goal-refinement checkpoint when the
   *  refiner returns ready=true. Default: undefined → mirrors
   *  `autoApproveFinalReview` (programmatic Beaver().run() callers
   *  get hands-off; interactive terminal runs wait for explicit confirmation). */
  autoConfirmReadyRefinement?: boolean;
  /** Stream raw agent events to callers such as the CLI. */
  onAgentEvent?: (event: AgentEvent) => void;
  /** Called immediately after a durable run row is created. Terminal clients
   *  use this to start checkpoint monitoring before orchestration can pause. */
  onRunCreated?: (run: { runId: string; provider: 'claude-code' | 'codex' }) => void;
  /** W.12.4 — explicit refiner. When omitted, the env var BEAVER_REFINER
   *  decides: 'llm' wires the LlmRefiner against the project's
   *  ClaudeCodeAdapter; anything else (or absent) skips refinement
   *  entirely (backward compat with v0.0 callers). */
  refiner?: Refiner;
  /** W.12.4 — explicit planner. Same precedence as `refiner`. When
   *  omitted and BEAVER_PLANNER=llm, the LlmPlanner is wired. Without
   *  either, the legacy stubPlanFor(goal) single-task plan is used. */
  planner?: Planner;
}

export interface RunRequest {
  goal: string;
  /** Cancels provider processes and checkpoint waits. */
  signal?: AbortSignal;
  /** Optional pre-built plan; if omitted a single-task stub plan is used. */
  plan?: Plan;
  /** v0.1.1-C — when set, this run is a follow-up on a previous run.
   *  The runner loads the parent's row + plan from SQLite and threads
   *  it into the refiner/planner so they produce incremental edits
   *  rather than starting over. */
  parentRunId?: string;
  /** Optional catalog constraint or exact route. The LLM recommendation and
   *  dedicated approval boundary still run before execution. */
  route?: ModelRouteSelector;
}

export interface RunRouteRecord {
  role: TaskRole;
  taskId?: string;
  source: ResolvedModelRoute['source'];
  profileId: string;
  provider: ModelProviderId;
  model: string;
  promptPresetId: string | null;
  /** Approved route-set revision. Omitted for the bootstrap advisor call. */
  routeSetId?: string;
}

export interface RunOutcome {
  runId: string;
  finalState: RunState;
  provider: 'claude-code' | 'codex';
  /** Providers actually invoked by this run, in first-use order. */
  providers: ModelProviderId[];
  /** Providers whose invocation actually completed with failure. */
  failedProviders: ModelProviderId[];
  /** Durable routing decisions mirrored from model.route.selected events. */
  routes: RunRouteRecord[];
  /** User-approved LLM route recommendation used for this run. */
  modelRecommendation?: ModelRouteRecommendation;
  /** Durable event correlation id for the approved recommendation revision. */
  approvedRouteSetId?: string;
  /** Set when this run was a fallback retry; points to the original FAILED run id. */
  fallbackFrom?: string;
}

interface ModelRouteApprovalResult {
  recommendation: ModelRouteRecommendation;
  routeSetId: string;
}

interface RecommendAndApproveModelRoutesInput {
  db: Db;
  runId: string;
  req: RunRequest;
  candidates: readonly ResolvedModelProfile[];
  bootstrapRoute: ResolvedModelRoute;
  recommender: ModelRecommender;
}

/** Patterns indicating the CLI rejected the run for a reason that another
 *  CLI (the fallback provider) would not share — account limits, auth, quota.
 *  Errors that are likely deterministic (bad prompt, syntax) are NOT in here. */
const FALLBACK_TRIGGER_PATTERNS = [
  /usage limit/i,
  /rate[- ]?limit/i,
  /quota/i,
  /you have hit/i,
  /you've hit/i,
  /429/,
  /upgrade to pro/i,
  /credits/i,
  /ENOENT/i,
  /spawn.+not found/i,
  /executable.+not found/i,
];

function isFallbackTrigger(text: string): boolean {
  return FALLBACK_TRIGGER_PATTERNS.some((re) => re.test(text));
}

const FRONTEND_TERMS = [
  'frontend',
  'front-end',
  'ui',
  'ux',
  'web',
  'html',
  'css',
  'react',
  'vite',
  'next',
  'tailwind',
  'component',
  'page',
  'landing',
  '프론트',
  '웹',
  '화면',
  '페이지',
  '디자인',
  '컴포넌트',
  '랜딩',
] as const;

const BACKEND_TERMS = [
  'backend',
  'back-end',
  'api',
  'server',
  'database',
  'db',
  'sqlite',
  'postgres',
  'auth',
  'queue',
  'worker',
  '백엔드',
  '서버',
  '데이터베이스',
  '인증',
  '디비',
] as const;

export function providerForGoal(goal: string): 'claude-code' | 'codex' {
  // Env override always wins. Lets the launcher pin a provider when one
  // upstream (e.g. codex usage limit) is unavailable.
  const envOverride = process.env.BEAVER_PROVIDER;
  if (envOverride === 'claude-code' || envOverride === 'codex') return envOverride;

  const normalized = goal.toLowerCase();
  const containsTerm = (term: string): boolean => {
    if (/^[a-z]+$/.test(term) && term.length <= 3) {
      return new RegExp(`\\b${term}\\b`).test(normalized);
    }
    return normalized.includes(term);
  };
  const frontendScore = FRONTEND_TERMS.filter(containsTerm).length;
  const backendScore = BACKEND_TERMS.filter(containsTerm).length;
  if (frontendScore > 0 && frontendScore >= backendScore) return 'codex';
  return 'claude-code';
}

function stubPlanFor(goal: string): Plan {
  const candidate = {
    version: 1,
    goal,
    tasks: [
      {
        id: 't1',
        role: 'coder' as const,
        goal: goal.slice(0, 80),
        prompt: goal,
        dependsOn: [] as string[],
        acceptanceCriteria: ['the goal text is satisfied'],
        capabilitiesNeeded: [] as string[],
      } satisfies Task,
    ],
    createdAt: new Date().toISOString(),
  };
  return PlanSchema.parse(candidate);
}

export class Beaver {
  private readonly rootPath: string;
  private readonly dbPath: string;

  constructor(private readonly opts: BeaverOptions = {}) {
    this.rootPath = path.resolve(opts.rootPath ?? process.cwd());
    this.dbPath = opts.dbPath ?? path.join(this.rootPath, DEFAULT_BEAVER_DIR, 'beaver.db');
  }

  /** Initialize .beaver/ + sqlite + seed default rate table. Idempotent. */
  init(): void {
    const dir = path.dirname(this.dbPath);
    fs.mkdirSync(dir, { recursive: true });
    const db = openDb({ path: this.dbPath });
    runMigrations(db);
    seedRatesFromJson(db);
    try {
      insertRate(db, {
        provider: 'claude-code',
        model: 'claude-sonnet-4-6',
        tokens_in_per_usd: 333_333,
        tokens_out_per_usd: 66_666,
        effective_from: '2026-01-01T00:00:00Z',
      });
    } catch {
      // Already seeded — PK violation is fine.
    }
    try {
      insertRate(db, {
        provider: 'codex',
        model: 'codex',
        tokens_in_per_usd: 333_333,
        tokens_out_per_usd: 66_666,
        effective_from: '2026-01-01T00:00:00Z',
      });
    } catch {
      // Already seeded.
    }
    closeDb(db);
  }

  /** Run a single goal end-to-end. Returns once the run reaches a terminal state.
   *  If the first provider FAILS for a reason matching a fallback trigger
   *  (usage limit / rate limit / quota / 429), the run is retried with the
   *  other provider exactly once. Set BEAVER_NO_FALLBACK=1 to disable. */
  async run(req: RunRequest): Promise<RunOutcome> {
    this.init();

    const initialProvider = providerForGoal(req.goal);
    const first = await this.runOnce(req, initialProvider, false);

    if (first.finalState !== 'FAILED') return first;
    if (process.env.BEAVER_NO_FALLBACK === '1') return first;
    if (first.fallbackFrom !== undefined) return first; // already a fallback; do not loop

    const reason = this.detectFailureReason(first.runId);
    if (!isFallbackTrigger(reason)) return first;

    // Retry only when one provider actually failed. Dispatch order is not a
    // reliable proxy under parallel execution, and a run where both providers
    // failed has no safe opposite side to retry.
    if (first.failedProviders.length !== 1) return first;
    const failedProvider = first.failedProviders[0]!;
    const otherProvider: ModelProviderId = failedProvider === 'codex' ? 'claude-code' : 'codex';
    this.recordFallback(first.runId, otherProvider, reason);
    const second = await this.runOnce(req, otherProvider, true);
    return { ...second, fallbackFrom: first.runId };
  }

  private async runOnce(
    req: RunRequest,
    preferredProvider: ModelProviderId,
    forceProvider: boolean,
  ): Promise<RunOutcome> {
    const db = openDb({ path: this.dbPath });
    // review-pass v0.1: previously `r-${Date.now()}-${random6}` had a
    // collision window under rapid-fire test parallelism that triggers
    // a SQLite PK violation. UUID v4 has 122 bits of entropy.
    const runId = `r-${randomUUID()}`;
    try {
      const router = this.opts.modelRouter ?? createDefaultModelRouter();
      const customProviders: ModelProviderId[] = [
        ...(this.opts.claudeAdapter !== undefined ? (['claude-code'] as const) : []),
        ...(this.opts.codexAdapter !== undefined ? (['codex'] as const) : []),
      ];
      const envProvider = process.env['BEAVER_PROVIDER'];
      if (envProvider !== undefined && envProvider !== 'claude-code' && envProvider !== 'codex') {
        throw new Error(`unsupported BEAVER_PROVIDER '${envProvider}'`);
      }
      const implicitSingleProvider = customProviders.length === 1 ? customProviders[0] : undefined;
      const routeOverride: ModelRouteSelector | undefined = forceProvider
        ? { provider: preferredProvider }
        : (req.route ??
          (envProvider !== undefined
            ? { provider: envProvider }
            : implicitSingleProvider !== undefined
              ? { provider: implicitSingleProvider }
              : undefined));
      // Provider-only input constrains the advisor's catalog but does not
      // replace its approved per-role profile choices with the provider's
      // default profile. Exact profile/model selectors remain execution
      // overrides because they resolve to one catalog entry.
      const executionRouteOverride =
        routeOverride !== undefined &&
        'provider' in routeOverride &&
        routeOverride.model === undefined
          ? undefined
          : routeOverride;
      const bootstrapConstraint = routeOverride ?? { provider: preferredProvider };
      const bootstrapRoute = router.resolveOrchestrator(bootstrapConstraint);
      const recommendationCandidates = router.listCandidates(routeOverride);
      if (recommendationCandidates.length === 0) {
        throw new Error('model recommendation has no eligible catalog candidates');
      }

      this.seedProjectAndRun(db, runId, req.goal);
      this.opts.onRunCreated?.({ runId, provider: bootstrapRoute.provider });

      const rawAdapters: Record<ModelProviderId, ProviderAdapter> = {
        'claude-code':
          this.opts.claudeAdapter ?? new ClaudeCodeAdapter({ db, providerForRate: 'claude-code' }),
        codex: this.opts.codexAdapter ?? new CodexAdapter({ db, providerForRate: 'codex' }),
      };
      const commonCore = this.opts.commonCorePrompt ?? BEAVER_COMMON_CORE_PROMPT;
      const rolePrompts: Readonly<Record<TaskRole, string>> = {
        ...DEFAULT_ROLE_PROMPTS,
        ...this.opts.rolePrompts,
      };
      const providersUsed = new Set<ModelProviderId>();
      const failedProviders = new Set<ModelProviderId>();
      const routes: RunRouteRecord[] = [];

      const recordInvocationFailure = (
        route: ResolvedModelRoute,
        detail: string,
        taskId?: string,
      ): void => {
        failedProviders.add(route.provider);
        insertEvent(db, {
          run_id: runId,
          ts: new Date().toISOString(),
          source: 'model-router',
          type: 'model.invocation.failed',
          payload_json: JSON.stringify({
            provider: route.provider,
            model: route.model,
            profileId: route.profileId,
            role: route.role,
            ...(taskId !== undefined ? { taskId } : {}),
            detail: detail.slice(0, 500),
          }),
        });
      };

      const recordRoute = (
        route: ResolvedModelRoute,
        promptPresetId: string | null,
        usedCoreOverride: boolean,
        systemPrompt: string,
        componentManifest: readonly PromptComponentManifestEntry[] = [],
        taskId?: string,
        routeSetId?: string,
      ): void => {
        providersUsed.add(route.provider);
        const record: RunRouteRecord = {
          role: route.role,
          ...(taskId !== undefined ? { taskId } : {}),
          source: route.source,
          profileId: route.profileId,
          provider: route.provider,
          model: route.model,
          promptPresetId,
          ...(routeSetId !== undefined ? { routeSetId } : {}),
        };
        routes.push(record);
        const ts = new Date().toISOString();
        insertEvent(db, {
          run_id: runId,
          ts,
          source: 'model-router',
          type: 'model.route.selected',
          payload_json: JSON.stringify(record),
        });
        insertEvent(db, {
          run_id: runId,
          ts,
          source: 'prompt-registry',
          type: 'prompt.resolved',
          payload_json: JSON.stringify({
            role: route.role,
            ...(taskId !== undefined ? { taskId } : {}),
            profileId: route.profileId,
            promptPresetId,
            usedCoreOverride,
            deliveryMode: rawAdapters[route.provider].promptDeliveryMode ?? 'unknown',
            hashScope: 'beaver-composed-instruction',
            componentManifest,
            ...(routeSetId !== undefined ? { routeSetId } : {}),
            sha256: createHash('sha256').update(systemPrompt).digest('hex'),
          }),
        });
      };

      const forwardEvents = (
        local: ((event: AgentEvent) => void) | undefined,
      ): ((event: AgentEvent) => void) => {
        const global = this.opts.onAgentEvent;
        return (event) => {
          if (event.type.startsWith('agent.')) {
            insertEvent(db, {
              run_id: runId,
              ts: event.ts,
              source: event.source,
              type: event.type,
              ...(event.payload !== undefined
                ? { payload_json: JSON.stringify(event.payload) }
                : {}),
            });
            if (event.type === 'agent.message') {
              const text =
                typeof event.payload === 'object' &&
                event.payload !== null &&
                'text' in event.payload &&
                typeof event.payload.text === 'string'
                  ? event.payload.text
                  : null;
              if (text) {
                insertLogLine(db, {
                  run_id: runId,
                  ts: event.ts,
                  source: event.source,
                  stream: 'stdout',
                  text,
                });
              }
            }
          }
          local?.(event);
          if (global !== local) global?.(event);
        };
      };

      const adapterForFixedRoute = (
        route: ResolvedModelRoute,
        logicalRole: TaskRole,
        routeSetId?: string,
      ): ProviderAdapter => {
        return {
          name: route.provider,
          capabilities: rawAdapters[route.provider].capabilities,
          cost: (usage) => rawAdapters[route.provider].cost(usage),
          run: async (options) => {
            const { onEvent: localOnEvent, ...runOptions } = options;
            const prompt = resolveAndComposeModelPrompt({
              commonCore,
              profile: route.profile,
              rolePrompt: rolePrompts[logicalRole],
              ...(this.opts.promptPresetRegistry !== undefined
                ? { presetRegistry: this.opts.promptPresetRegistry }
                : {}),
              ...(runOptions.systemPrompt !== undefined
                ? { taskPrompt: runOptions.systemPrompt }
                : {}),
            });
            recordRoute(
              route,
              prompt.presetId,
              prompt.usedCoreOverride,
              prompt.prompt,
              prompt.componentManifest,
              undefined,
              routeSetId,
            );
            const onEvent = forwardEvents(localOnEvent);
            const signal = runOptions.signal ?? req.signal;
            try {
              const result = await meterProviderAdapter(
                rawAdapters[route.provider],
                new CostLedger({ db, runId, source: `${logicalRole}:${route.provider}` }),
              ).run({
                ...runOptions,
                model: route.model,
                systemPrompt: prompt.prompt,
                onEvent,
                ...(signal !== undefined ? { signal } : {}),
              });
              if (result.status !== 'ok') {
                recordInvocationFailure(route, `${result.status}: ${result.summary}`);
              }
              return result;
            } catch (error) {
              recordInvocationFailure(
                route,
                error instanceof Error ? error.message : String(error),
              );
              throw error;
            }
          },
        };
      };

      const advisorAdapter = (route: ResolvedModelRoute, workdir: string): ProviderAdapter => ({
        name: route.provider,
        capabilities: rawAdapters[route.provider].capabilities,
        cost: (usage) => rawAdapters[route.provider].cost(usage),
        run: async (options) => {
          const { onEvent: localOnEvent, ...runOptions } = options;
          const systemPrompt = runOptions.systemPrompt ?? '';
          recordRoute(route, null, false, systemPrompt);
          const signal = runOptions.signal ?? req.signal;
          try {
            const result = await meterProviderAdapter(
              rawAdapters[route.provider],
              new CostLedger({ db, runId, source: `model-advisor:${route.provider}` }),
            ).run({
              ...runOptions,
              workdir,
              model: route.model,
              systemPrompt,
              tools: [],
              readOnly: true,
              onEvent: forwardEvents(localOnEvent),
              ...(signal !== undefined ? { signal } : {}),
            });
            if (result.status !== 'ok') {
              recordInvocationFailure(route, `${result.status}: ${result.summary}`);
            }
            return result;
          } catch (error) {
            recordInvocationFailure(route, error instanceof Error ? error.message : String(error));
            throw error;
          }
        },
      });

      // Sprint A — plan-approval auto-answer follows the same
      // convenience-vs-interactive split as final-review. When the
      // caller hasn't set `autoApprovePlan` explicitly, mirror
      // `autoApproveFinalReview`: programmatic Beaver().run() callers
      // get hands-off auto-approval; interactive CLI runs (which set
      // autoApproveFinalReview=false) leave plan-approval for the user.
      const autoApprovePlan =
        this.opts.autoApprovePlan ?? this.opts.autoApproveFinalReview !== false;
      // v0.2.2 — same split for the goal-refinement auto-confirm
      // gate. Terminal runs default to interactive (false); the
      // convenience API stays hands-off (true).
      const autoConfirmReadyRefinement =
        this.opts.autoConfirmReadyRefinement ?? this.opts.autoApproveFinalReview !== false;
      const autoApproveWorkflow = this.opts.autoApproveFinalReview !== false;
      const autoApproveModelRoutes = this.opts.autoApproveModelRoutes === true;
      const autoAnswerCancel =
        autoApproveWorkflow || autoApproveModelRoutes
          ? startAutoApprover(db, runId, {
              autoApproveWorkflow,
              autoApprovePlan,
              autoApproveModelRoutes,
            })
          : null;

      try {
        let recommendation: ModelRouteRecommendation;
        let approvedRouteSetId: string;
        try {
          const advisorWorkdir =
            this.opts.modelRecommender === undefined ? this.modelAdvisorWorkdir(runId) : undefined;
          let approval: ModelRouteApprovalResult | null;
          try {
            const recommender =
              this.opts.modelRecommender ??
              makeLlmModelRecommender({
                adapter: advisorAdapter(bootstrapRoute, advisorWorkdir!),
                workdir: advisorWorkdir!,
              });
            approval = await this.recommendAndApproveModelRoutes({
              db,
              runId,
              req,
              candidates: recommendationCandidates,
              bootstrapRoute,
              recommender,
            });
          } finally {
            if (advisorWorkdir !== undefined) {
              fs.rmSync(advisorWorkdir, { recursive: true, force: true });
            }
          }
          if (approval === null) {
            updateRunStatus(db, runId, 'ABORTED');
            const providers = [...providersUsed];
            return {
              runId,
              finalState: 'ABORTED',
              provider: providers.length === 1 ? providers[0]! : bootstrapRoute.provider,
              providers,
              failedProviders: [...failedProviders],
              routes,
            };
          }
          recommendation = approval.recommendation;
          approvedRouteSetId = approval.routeSetId;
        } catch (error) {
          const aborted = req.signal?.aborted === true;
          updateRunStatus(db, runId, aborted ? 'ABORTED' : 'FAILED');
          insertEvent(db, {
            run_id: runId,
            ts: new Date().toISOString(),
            source: 'model-advisor',
            type: 'model.recommendation.failed',
            payload_json: JSON.stringify({
              message: error instanceof Error ? error.message : String(error),
            }),
          });
          const providers = [...providersUsed];
          return {
            runId,
            finalState: aborted ? 'ABORTED' : 'FAILED',
            provider: providers.length === 1 ? providers[0]! : bootstrapRoute.provider,
            providers,
            failedProviders: [...failedProviders],
            routes,
          };
        }

        const approvedRoleRoutes = roleSelectorsFromRecommendation(recommendation);
        const approvedOrchestratorRoute = router.resolveOrchestrator({
          profileId: recommendation.orchestrator.profileId,
        });
        const resolveRoleRoute = (role: TaskRole): ResolvedModelRoute =>
          router.resolve({
            role,
            ...(executionRouteOverride !== undefined ? { explicit: executionRouteOverride } : {}),
            recommendation: approvedRoleRoutes[role],
          });
        const adapterForRole = (role: TaskRole): ProviderAdapter =>
          adapterForFixedRoute(resolveRoleRoute(role), role, approvedRouteSetId);

        const orchestratorAdapter = adapterForFixedRoute(
          approvedOrchestratorRoute,
          'planner',
          approvedRouteSetId,
        );
        const plannerAdapter = adapterForRole('planner');
        const reviewerAdapter = adapterForRole('reviewer');
        const coderAdapter = adapterForRole('coder');
        const summarizerAdapter = adapterForRole('summarizer');

        // The approval above precedes every refiner, planner, reviewer,
        // task executor, wiki helper, and PRD dispatcher invocation.
        const refiner =
          this.opts.refiner ??
          (process.env['BEAVER_REFINER'] === 'llm'
            ? makeLlmRefiner({ adapter: orchestratorAdapter })
            : undefined);
        const planner =
          this.opts.planner ??
          (process.env['BEAVER_PLANNER'] === 'llm'
            ? makeLlmPlanner({ adapter: plannerAdapter })
            : undefined);
        const plan = planner ? undefined : (req.plan ?? stubPlanFor(req.goal));
        const makeReviewer =
          process.env['BEAVER_REVIEWER'] === 'llm'
            ? (resolvedPlan: Plan) => {
                const tasksById = new Map(resolvedPlan.tasks.map((task) => [task.id, task]));
                return makeLlmReviewer({ adapter: reviewerAdapter, tasksById });
              }
            : undefined;
        const parentContext = req.parentRunId
          ? await loadParentContext(db, req.parentRunId)
          : undefined;
        const maxParallelTasks = parseMaxParallelTasks(process.env['BEAVER_MAX_PARALLEL_TASKS']);
        const wikiQuery = this.resolveWikiQuery(summarizerAdapter);
        const alwaysAccept =
          this.opts.alwaysAccept === true || process.env['BEAVER_ALWAYS_ACCEPT'] === '1';
        const runPrdDispatch = async (
          prdRunId: string,
          repoRoot: string,
        ): Promise<DispatchResult> => {
          const reviewer = alwaysAccept ? undefined : makePrdReviewer({ adapter: reviewerAdapter });
          return dispatchPrdTasks({
            db,
            runId,
            prdRunId,
            repoRoot,
            adapter: coderAdapter,
            ...(reviewer !== undefined ? { reviewer } : {}),
          });
        };

        const result = await runOrchestrator({
          db,
          runId,
          goal: req.goal,
          ...(plan !== undefined ? { plan } : {}),
          ...(refiner !== undefined ? { refiner } : {}),
          ...(planner !== undefined ? { planner } : {}),
          ...(makeReviewer !== undefined ? { makeReviewer } : {}),
          ...(parentContext !== undefined ? { parentContext } : {}),
          // review-pass v0.1: previously this passed `req.goal` raw,
          // ignoring both the refiner's enrichedGoal and the planner's
          // per-task prompt. Use `task.prompt` (the agent-ready prompt
          // the planner crafted from PRD context) so refiner+planner
          // outputs actually drive execution.
          //
          // Phase 2-A: parallel mode passes a per-task `workdir` so
          // each task runs in its own worktree. Sequential mode
          // doesn't pass it; the agent runs in `this.rootPath` as
          // before.
          executor: async (task, opts) => {
            // Re-resolve on every dispatch/retry. The approved role route wins
            // over planner-authored hints; an explicit run route remains the
            // outer constraint within which the advisor selected profiles.
            const invocation = prepareTaskInvocation({
              router,
              task,
              commonCore,
              ...(executionRouteOverride !== undefined
                ? { explicitRoute: executionRouteOverride }
                : {}),
              recommendedRoute: approvedRoleRoutes[task.role],
              rolePrompts,
              ...(this.opts.promptPresetRegistry !== undefined
                ? { presetRegistry: this.opts.promptPresetRegistry }
                : {}),
            });
            recordRoute(
              invocation.route,
              invocation.promptPresetId,
              invocation.usedCoreOverride,
              invocation.systemPrompt,
              invocation.componentManifest,
              task.id,
              approvedRouteSetId,
            );
            try {
              const providerResult = await meterProviderAdapter(
                rawAdapters[invocation.route.provider],
                new CostLedger({
                  db,
                  runId,
                  taskId: taskLedgerId(runId, task.id),
                  source: `${task.role}:${task.id}:${invocation.route.provider}`,
                }),
              ).run({
                prompt: invocation.prompt,
                systemPrompt: invocation.systemPrompt,
                model: invocation.route.model,
                workdir: opts?.workdir ?? this.rootPath,
                onEvent: forwardEvents(undefined),
                ...(req.signal !== undefined ? { signal: req.signal } : {}),
              });
              if (providerResult.status !== 'ok') {
                recordInvocationFailure(
                  invocation.route,
                  `${providerResult.status}: ${providerResult.summary}`,
                  task.id,
                );
              }
              return providerResult;
            } catch (error) {
              recordInvocationFailure(
                invocation.route,
                error instanceof Error ? error.message : String(error),
                task.id,
              );
              throw error;
            }
          },
          maxParallelTasks,
          repoRoot: this.rootPath,
          runsRoot: path.join(this.rootPath, DEFAULT_BEAVER_DIR, 'runs'),
          autoApprovePlan,
          autoConfirmReadyRefinement,
          ...(wikiQuery !== undefined ? { wikiQuery } : {}),
          runPrdDispatch,
          // Sprint A — bump from 30 s to 30 min so a human reading the
          // plan-approval / final-review prompt has realistic time to
          // respond. Tests inject smaller values explicitly. The
          // refiner already had its own 30-min cap; this brings the
          // other human-decision waits in line.
          pollTimeoutMs: 30 * 60 * 1000,
          ...(req.signal !== undefined ? { signal: req.signal } : {}),
        });
        const providers = [...providersUsed];
        return {
          runId,
          finalState: result.finalState,
          provider: providers.length === 1 ? providers[0]! : approvedOrchestratorRoute.provider,
          providers,
          failedProviders: [...failedProviders],
          routes,
          modelRecommendation: recommendation,
          approvedRouteSetId,
        };
      } finally {
        autoAnswerCancel?.();
      }
    } finally {
      closeDb(db);
    }
  }

  private modelAdvisorWorkdir(runId: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), `beaver-advisor-${runId}-`));
  }

  /**
   * Ask an LLM to recommend only catalog-backed model profiles, then block on
   * a dedicated human checkpoint. No planning or repository work is started
   * until this method returns an approved route set.
   */
  private async recommendAndApproveModelRoutes(
    input: RecommendAndApproveModelRoutesInput,
  ): Promise<ModelRouteApprovalResult | null> {
    let feedback: string | undefined;
    const maxRevisions = 3;

    for (let revision = 1; revision <= maxRevisions; revision += 1) {
      const requestedAt = new Date().toISOString();
      insertEvent(input.db, {
        run_id: input.runId,
        ts: requestedAt,
        source: 'model-advisor',
        type: 'model.recommendation.requested',
        payload_json: JSON.stringify({
          revision,
          bootstrapProfileId: input.bootstrapRoute.profileId,
          candidateProfileIds: input.candidates.map((candidate) => candidate.id),
          ...(feedback !== undefined ? { feedback } : {}),
        }),
      });

      const rawRecommendation = await input.recommender({
        goal: input.req.goal,
        ...(input.req.plan !== undefined ? { plan: input.req.plan } : {}),
        candidates: input.candidates,
        bootstrapAdvisor: input.bootstrapRoute.profile,
        ...(feedback !== undefined ? { feedback } : {}),
      });
      const recommendation = validateModelRouteRecommendation(rawRecommendation, input.candidates);
      const routeSetId = `${input.runId}:model-routes:${revision}`;
      const proposedAt = new Date().toISOString();
      insertEvent(input.db, {
        run_id: input.runId,
        ts: proposedAt,
        source: 'model-advisor',
        type: 'model.recommendation.proposed',
        payload_json: JSON.stringify({ routeSetId, revision, recommendation }),
      });

      const checkpoint = postCheckpoint(input.db, {
        kind: 'model-route-approval',
        runId: input.runId,
        prompt: renderModelRouteRecommendation(recommendation, input.candidates),
      });
      insertEvent(input.db, {
        run_id: input.runId,
        ts: new Date().toISOString(),
        source: 'model-advisor',
        type: 'model.approval.requested',
        payload_json: JSON.stringify({ routeSetId, revision, checkpointId: checkpoint.id }),
      });

      const response = await waitForAnswer(input.db, checkpoint.id, {
        signal: modelApprovalSignal(input.req.signal),
      });
      insertEvent(input.db, {
        run_id: input.runId,
        ts: new Date().toISOString(),
        source: 'model-advisor',
        type: 'model.approval.decided',
        payload_json: JSON.stringify({ routeSetId, revision, response }),
      });

      if (response === 'approve') {
        insertEvent(input.db, {
          run_id: input.runId,
          ts: new Date().toISOString(),
          source: 'model-advisor',
          type: 'model.routes.approved',
          payload_json: JSON.stringify({ routeSetId, revision, recommendation }),
        });
        return { recommendation, routeSetId };
      }
      if (response === 'reject') {
        insertEvent(input.db, {
          run_id: input.runId,
          ts: new Date().toISOString(),
          source: 'model-advisor',
          type: 'model.routes.rejected',
          payload_json: JSON.stringify({ routeSetId, revision }),
        });
        return null;
      }

      feedback = response.slice('comment:'.length).trim();
      if (revision === maxRevisions) {
        throw new Error(`model route recommendation exceeded ${maxRevisions} revision rounds`);
      }
    }

    throw new Error('model route recommendation ended without an approval decision');
  }

  /** Pull recent events for the failed run and stitch their text together
   *  so isFallbackTrigger() can match against the full failure surface
   *  (transcript text, FSM-emitted FAIL reasons, lifted CLI error events). */
  private detectFailureReason(runId: string): string {
    const db = openDb({ path: this.dbPath });
    try {
      const events = listEventsByRun(db, runId);
      return events
        .map((e) => e.payload_json ?? '')
        .filter((p) => p.length > 0)
        .join('\n');
    } finally {
      closeDb(db);
    }
  }

  /** Drop a single audit row before the fallback run starts, so anyone
   *  reading the ledger can see the retry was deliberate. */
  private recordFallback(originalRunId: string, nextProvider: string, reason: string): void {
    const db = openDb({ path: this.dbPath });
    try {
      insertEvent(db, {
        run_id: originalRunId,
        ts: new Date().toISOString(),
        source: 'beaver',
        type: 'agent.provider.fallback',
        payload_json: JSON.stringify({
          nextProvider,
          reason: reason.slice(0, 500),
        }),
      });
    } catch {
      // best effort — fallback should run regardless
    } finally {
      closeDb(db);
    }
  }

  /** Sprint C — build a wiki-hint closure for the orchestrator. Returns
   *  `undefined` when wiki hints are disabled (option or env) so the
   *  orchestrator's `prependWikiHint` short-circuits without overhead.
   *  Otherwise binds `<rootPath>/.beaver/wiki` + the active adapter. */
  private resolveWikiQuery(adapter: ProviderAdapter): WikiQueryFn | undefined {
    if (this.opts.disableWikiHints === true) return undefined;
    if (process.env['BEAVER_DISABLE_WIKI_HINTS'] === '1') return undefined;
    const wikiRoot = path.join(this.rootPath, DEFAULT_BEAVER_DIR, 'wiki');
    return wikiQueryFor(wikiRoot, adapter);
  }

  private seedProjectAndRun(db: Db, runId: string, goal: string): void {
    const projectId = projectIdForRoot(this.rootPath);
    try {
      insertProject(db, {
        id: projectId,
        name: path.basename(this.rootPath),
        root_path: this.rootPath,
        created_at: new Date().toISOString(),
      });
    } catch {
      // existing — ignore
    }
    insertRun(db, {
      id: runId,
      project_id: projectId,
      goal,
      status: 'RUNNING',
      started_at: new Date().toISOString(),
    });
  }
}

interface AutoApproverOptions {
  /** General workflow gates such as final review and goal refinement. */
  autoApproveWorkflow: boolean;
  /** Sprint A — when false, leave plan-approval checkpoints for the
   *  interactive terminal to answer. */
  autoApprovePlan: boolean;
  /** Dedicated opt-in for the model selection boundary. */
  autoApproveModelRoutes: boolean;
}

function startAutoApprover(db: Db, runId: string, opts: AutoApproverOptions): () => void {
  // review-pass v0.1: previously, ANY DB error stopped the interval
  // permanently — a single SQLITE_BUSY would cause the orchestrator
  // to hang waiting for an auto-approval that would never come. Only
  // shut down on errors that mean the DB itself is unreachable.
  const interval = setInterval(() => {
    try {
      const pending = listPendingCheckpoints(db, runId);
      for (const cp of pending) {
        // Sprint A — plan-approval auto-answer is now opt-in via
        // `opts.autoApprovePlan` (which mirrors autoApproveFinalReview
        // by default). Interactive CLI runs leave it false so the orchestrator's
        // explicit plan-approval gate waits for a real human answer.
        const isAutoApprovable =
          (opts.autoApproveWorkflow &&
            (cp.kind === 'final-review' || cp.kind === 'goal-refinement')) ||
          (cp.kind === 'plan-approval' && opts.autoApprovePlan) ||
          (cp.kind === 'model-route-approval' && opts.autoApproveModelRoutes);
        if (isAutoApprovable) {
          try {
            answerCheckpoint(db, cp.id, 'approve');
          } catch (innerErr) {
            // Transient checkpoint-level error — the next tick retries.
            if (isFatalDbError(innerErr)) {
              clearInterval(interval);
              return;
            }
          }
        }
      }
    } catch (err) {
      // List failure — only stop on fatal "DB closed" errors. SQLITE_BUSY
      // and similar transient errors fall through and retry on next tick.
      if (isFatalDbError(err)) {
        clearInterval(interval);
      }
    }
  }, 100);
  return () => clearInterval(interval);
}

const MODEL_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;

function modelApprovalSignal(parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(MODEL_APPROVAL_TIMEOUT_MS);
  return parent === undefined ? timeout : AbortSignal.any([parent, timeout]);
}

/** Cap on parent-plan JSON embedded in the planner/refiner prompt.
 *  Plan files can be tens of KB; embedding verbatim into a prompt
 *  silently eats the LLM's context window and hides truncation from
 *  the user. 8 KB matches MAX_PAGE_CHARS in wiki/query.ts. */
/** Phase 2-A — parse BEAVER_MAX_PARALLEL_TASKS into a sane integer.
 *  Empty / unparseable / non-positive values fall back to 1 (sequential)
 *  so a typo'd env var degrades gracefully rather than throwing. The
 *  upper bound (16) avoids fork-bombing the host on huge plans. */
function parseMaxParallelTasks(raw: string | undefined): number {
  if (!raw) return 1;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(16, n);
}

const MAX_PARENT_PLAN_JSON_BYTES = 8 * 1024;

/** v0.1.1-C — load parent run context from SQLite for follow-up runs.
 *  Returns undefined when the parent doesn't exist (logged but
 *  non-fatal — the run continues as a normal first-time goal).
 *  v0.1.1 review-pass: async readFile + size cap. */
async function loadParentContext(
  db: Db,
  parentRunId: string,
): Promise<ParentRunContext | undefined> {
  const row = getRun(db, parentRunId);
  if (!row) return undefined;
  // listPlansByRun returns version ASC; take the last entry as the
  // most recent revision of the parent run's plan.
  const plans = listPlansByRun(db, parentRunId);
  const latest = plans[plans.length - 1];
  let planJson: string | null = null;
  if (latest) {
    try {
      const buf = await fs.promises.readFile(latest.content_path, 'utf8');
      planJson =
        buf.length > MAX_PARENT_PLAN_JSON_BYTES
          ? `${buf.slice(0, MAX_PARENT_PLAN_JSON_BYTES)}\n…[truncated; full plan was ${buf.length} bytes]`
          : buf;
    } catch {
      // missing / unreadable / disappeared — fall through to null
    }
  }
  return {
    runId: row.id,
    goal: row.goal,
    finalState: row.status,
    planJson,
  };
}

/** True when the error indicates the DB handle is unrecoverable
 *  (closed / file disappeared). Transient errors like SQLITE_BUSY,
 *  SQLITE_LOCKED return false so the auto-approver keeps polling. */
function isFatalDbError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return (
    msg.includes('database is closed') ||
    msg.includes('SQLITE_MISUSE') ||
    msg.includes('SQLITE_NOTADB') ||
    msg.includes('unable to open database')
  );
}
