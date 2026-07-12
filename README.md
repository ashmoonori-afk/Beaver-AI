<p align="center">
  <img src="Beaverdam.png" alt="Beaverdam — a beaver building its dam" width="320" />
</p>

```
 ▄▄▄▄▄
 █    █  ▄▄▄    ▄▄▄   ▄   ▄   ▄▄▄    ▄ ▄▄
 █▄▄▄▄▀ █▀  █  ▀   █  ▀▄ ▄▀  █▀  █   █▀  ▀
 █    █ █▀▀▀▀  ▄▀▀▀█   █▄█   █▀▀▀▀   █
 █▄▄▄▄▀ ▀█▄▄▀  ▀▄▄▀█    █    ▀█▄▄▀   █
```

# Beaver AI

<p align="center">
  <strong>English</strong> · <a href="./README.ko.md">한국어</a>
</p>

Beaver AI is a **terminal-first, local-first workflow engine** for coordinating multiple LLM coding agents in one Git repository. It asks an LLM advisor to recommend a model for the orchestrator and each role, waits for explicit approval, then turns a goal into an approved plan and isolated tasks. Changes run in Git worktrees, while checkpoints, token usage, USD cost, and execution events are recorded in SQLite.

The current interfaces are a terminal CLI and a headless TypeScript API; there is no desktop GUI. Product direction is documented in the [Multi-LLM Workflow Engine plan](./docs/product/multi-llm-workflow-engine-plan.md), while the exact capability definitions, runtime code closure points, hook-first terminal design, implementation order, and objective dogfood gates are in the [Capability and Runtime Closure Contract](./docs/product/beaver-capability-runtime-contracts.md) (both in Korean).

## Current status

This repository is transitioning into a multi-LLM workflow engine. Interpret features using the distinction below.

| Status                    | Meaning                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| **Available**             | Current code paths and tests exist and can be invoked from the terminal                            |
| **Partially implemented** | The data structures or command surface exist, but reliability or wiring work remains               |
| **Planned**               | The product contract and acceptance criteria are defined, but not yet treated as a current feature |

| Area                         | Status                | Current scope                                                                                                                                                     |
| ---------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terminal CLI                 | Available             | run · goal refinement · status · event tail · costs · model catalog · checkpoints · abort · wiki query                                                            |
| Headless API                 | Available             | Initialize and run goals through `Beaver.init()` and `Beaver.run()`; `run()` returns a `RunOutcome` and accepts route and abort-signal inputs                     |
| Execution control            | Partially implemented | Deterministic fixed state machine, task ledger, bounded retries, final approval, and Ctrl-C abort; dependency readiness is enforced only in the parallel path     |
| Provider connections         | Available             | Claude Code CLI and Codex CLI adapters, including their current item/turn JSONL output forms                                                                      |
| LLM-assisted model routing   | Available             | Catalog-bound recommendation for the orchestrator and six roles, followed by an explicit `model-route-approval`; approved routes override task hints              |
| Model-specific prompts       | Available             | Senpi-inspired execution-core/family-preset resolution plus Beaver policy/role composition, component hashes, delivery mode, and final SHA-256                    |
| Git isolation                | Partially implemented | Both Plan and PRD use per-task worktrees, collect the resulting diff, and auto-commit/merge successful changes. Convergence on a shared scheduler remains         |
| Checkpoints                  | Available             | Same-terminal input on TTY, durable SQLite storage, model-route approval, and separate `checkpoints`/`answer` commands                                            |
| Logs                         | Available             | `logs --follow` based on an append-only event ID cursor; drains remaining events and exits once a terminal run ends                                               |
| Resume                       | Partially implemented | The `resume` command only changes the state to `RUNNING`. Scheduler replay is planned                                                                             |
| Token and cost accounting    | Available             | `MeteredProviderAdapter` and `CostLedger` record per-call input/output tokens and calculated USD cost as observational accounting                                 |
| Review evidence              | Partially implemented | Plan LLM review is opt-in with `BEAVER_REVIEWER=llm`; PRD task review is enabled unless `--always-accept` is used. Automatic test/build evidence bundling remains |
| General-purpose workflow DSL | Planned               | Version-pinned graph, node attempts, durable scheduler resume, conditionals, bounded map                                                                          |

Items marked **Planned** in the docs do not mean the implementation is complete.

Prompt composition and delivery are covered by a three-trial deterministic Beaver-on-Beaver gate plus one live Claude Code trial and one live Codex trial. See the [2026-07-11 senpi-style prompt dogfood report](./docs/evals/senpi-prompt-dogfood-2026-07-11.md). This is transport-conformance evidence, not a prompt-injection security or model-quality benchmark. The matched benign/adversarial corpus, independent graders, confidence intervals, provider matrix, and release gates are specified in the [objective dogfood plan](./docs/product/beaver-capability-runtime-contracts.md#8-senpi식-프롬프트-도그푸딩-계획) (in Korean).

### Delivery path for incomplete areas

The status labels above remain unchanged until the corresponding promotion gate is met. The dependency order starts with an atomic typed event/checkpoint ledger, then compiles an immutable workflow IR, persists fenced node attempts and effect receipts, converges Plan and PRD execution, attaches verification evidence and invocation snapshots, moves the terminal onto guard/subscriber hooks, and only then enables true resume, fork, and the complete DSL.

| Order | Area                         | Concrete deliverables                                                                                            | Promotion gate to **Available**                                                                                                                 |
| ----- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Runtime ledger               | Forward-compatible v8 schema, typed events, atomic projections and checkpoints, legacy bridge                    | Fault injection cannot separate an event from its projection or checkpoint; v7 data stays readable                                              |
| 2     | General-purpose workflow DSL | Versioned compiler, typed references, capability feasibility checks, immutable workflow version and IR hash      | Invalid graphs and impossible policies fail before any worker call; Plan and PRD compile to the same IR                                         |
| 3     | Durable scheduler            | Node attempts, epoch-fenced leases, exact invocation snapshots, guard decisions, effect receipts                 | Concurrent-claim and stale-writer tests pass; uncertain effects are never retried automatically                                                 |
| 4     | Git isolation                | Shared Plan/PRD executor, one workspace/integration contract, failed-attempt artifact preservation               | Plan and PRD use the same attempt engine; deterministic merge, conflict recovery, cleanup, and post-integration checks all pass                 |
| 5     | Review evidence              | Base, head, and diff hashes, allowed-path checks, bounded lint/test/build results, artifact manifest and verdict | Every successful task carries the required evidence; missing or altered evidence cannot pass, and failed post-merge verification fails the task |
| 6     | Invocation provenance        | Catalog, route, prompt/context, harness, usage snapshots, and alias-drift handling                               | Every provider call has one complete attempt-to-usage causal chain                                                                              |
| 7     | Hook-first terminal          | Common effect guard, ledger follower, single event loop, read-only `inspect` projections                         | Every privileged path passes through the guard; renderer failure cannot mutate the run                                                          |
| 8     | Resume and fork              | Real scheduler replay, cancellation fencing, checkpoint restoration, immutable fork lineage and comparison       | Process-kill tests show no duplicate effect or lost approval; forks do not mutate the source run                                                |

The issue-sized backlog, migration plan, kill/replay matrix, hook contract, and objective dogfood gates are specified in the [Capability and Runtime Closure Contract](./docs/product/beaver-capability-runtime-contracts.md); the [engine plan](./docs/product/multi-llm-workflow-engine-plan.md#115-current-status-completion-backlog) retains the phase-level map.

## Quick start

### Prerequisites

- Node.js 22.6 or later
- pnpm 10 or later
- Git
- At least one of the following installed and logged in
  - [Claude Code CLI](https://code.claude.com/docs/en/setup)
  - [Codex CLI](https://github.com/openai/codex)

### Run from source

```bash
git clone https://github.com/ashmoonori-afk/Beaver-AI.git
cd Beaver-AI
pnpm install --frozen-lockfile
pnpm check
```

Move to the root of the Git repository you want to work on, then initialize Beaver and run a goal. The target repository must have a valid `HEAD` (at least one commit).

```bash
cd /path/to/your-repository
/path/to/Beaver-AI/packages/cli/dist/beaver init
/path/to/Beaver-AI/packages/cli/dist/beaver run "add a health check endpoint and test it"
```

On Windows, use `beaver.cmd` in the same location. `pnpm check` or `pnpm build` produces the `dist/` executable, which treats the directory from which it is invoked as the target repository.

Start from a clean, committed branch. Beaver creates commits for successful tasks and integrates them with `--no-ff` merges; conflict resolution stages from the repository root, so unrelated changes could be included. `beaver init` checks for `.git` only in the current directory and does not discover a repository from a nested path.

Beaver stores its SQLite database, PRD, worktrees, wiki, and other local state under `.beaver/` in the target repository. It does not edit the target repository's `.gitignore`; add `.beaver/` yourself unless your team intentionally versions this potentially sensitive runtime state.

`beaver refine` and `beaver wiki ask` currently call the Claude Code adapter directly, so those two commands require Claude Code even when Codex handles run tasks.

### Launch scripts at the repository root

In the Beaver source repository, you can run the same CLI via OS-specific scripts.

| OS                     | Command                                         |
| ---------------------- | ----------------------------------------------- |
| macOS                  | `./Start-Beaver.command` or `./Start-Beaver.sh` |
| Linux                  | `./Start-Beaver.sh`                             |
| Windows PowerShell     | `.\Start-Beaver.ps1`                            |
| Windows Command Prompt | `Start-Beaver.bat`                              |

Run without arguments to enter a goal as a single line. You can also pass CLI arguments through directly.

```bash
./Start-Beaver.sh status
./Start-Beaver.sh run "diagnose the failing payment test and apply a minimal fix"
```

This script operates relative to the Beaver source repository itself. When targeting a different repository, use the absolute `packages/cli/dist/beaver` path form shown above.

## Terminal workflow

```mermaid
flowchart LR
    A["goal"] --> B["LLM model recommendation"]
    B --> C["model-route-approval"]
    C --> D["refine / plan"]
    D --> E["plan approval"]
    E --> F["isolated task execution"]
    F --> G["evidence review"]
    G -->|retry| F
    G --> H["integration"]
    H --> I["final approval"]
    I --> J["completed run"]
```

The typical flow is:

1. Run `beaver init` to prepare the local ledger for the target repository.
2. Start an execution with `beaver run "<goal>"`. A bootstrap advisor first proposes the orchestrator and role-specific models from the enabled catalog.
3. Approve the proposal at `model-route-approval`. Real refinement, planning, and task work do not begin before this gate.
4. When run from a TTY, later approval checkpoints appear in the same terminal. Enter an allowed response at the `answer>` prompt.
5. During execution, use `beaver status`, `beaver logs --follow`, and `beaver costs` to inspect tasks, events, token usage, and cost.
6. If needed, press Ctrl-C in the running process to stop its active provider and checkpoint wait. `beaver abort <run-id>` only marks the durable run state as `ABORTED`; it cannot terminate a provider running in another process.

There is no cross-process execution lock. Before using `abort` or `--replace-active`, stop the original process with Ctrl-C; otherwise its provider or Git work can overlap the replacement run, and the old process can later write another terminal state to the database.

Checkpoints are always persisted to SQLite, so `beaver checkpoints` and `beaver answer` from another terminal also work. In a normal run, though, the same-terminal interactive loop handles them directly.

CI, pipe, and background runs where stdin is not a TTY are rejected at startup by default, to avoid accidentally skipping approval. `--auto-approve` allows non-TTY execution and automatically handles `goal-refinement`, `plan-approval`, and `final-review`; it deliberately does **not** approve model routes. Use the separate `--approve-model-routes` flag only when the proposed catalog routes may be accepted without an interactive response. Conflict and escalation checkpoints can still remain pending.

```bash
# interactive run
beaver run "fix the failing test in the payment module"

# non-TTY automation: the two approval scopes must be enabled separately
beaver run --auto-approve --approve-model-routes "verify the documentation links" </dev/null
```

## CLI commands

In a development checkout, you can substitute `pnpm beaver` for `beaver` in the examples below. pnpm 10 doesn't require a separate `--` before arguments.

| Command                                           | Description                                                                                                                         | Status                                     |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `beaver init`                                     | Initialize `.beaver/` and the SQLite schema in the current Git repository, and check provider CLIs                                  | Available                                  |
| `beaver run "<goal>"`                             | Start a TTY run with a same-terminal checkpoint loop; rejects a DB-marked active run but holds no cross-process lock                | Available                                  |
| `beaver run --replace-active "<goal>"`            | Mark the existing run `ABORTED`, then start a new one; does not kill another process                                                | Available                                  |
| `beaver run --provider <provider> "<goal>"`       | Select `claude-code` or `codex` as the primary provider; recoverable failures can fall back unless disabled                         | Available                                  |
| `beaver run --model <model> "<goal>"`             | Exact model override. Can be used together with `--provider`                                                                        | Available                                  |
| `beaver run --profile <profile-id> "<goal>"`      | Registry profile override. Cannot be used together with `--provider`/`--model`                                                      | Available                                  |
| `beaver run --approve-model-routes "<goal>"`      | Explicitly approve the catalog-bound model recommendation without interactive input; separate from generic auto-approval            | Available, automation only                 |
| `beaver run --auto-approve "<goal>"`              | Allow non-TTY runs and auto-approve refinement, plan, and final-review gates                                                        | Available, automation only                 |
| `beaver run --auto-approve-final-review "<goal>"` | Legacy compatibility flag. Currently handled the same as `--auto-approve` in the run path                                           | Available, automation only                 |
| `beaver run --always-accept "<goal>"`             | Skip the PRD task reviewer entirely                                                                                                 | Available, diagnostic escape hatch         |
| `beaver refine "<goal>"`                          | Output structured goal-refinement results as JSON                                                                                   | Available                                  |
| `beaver status`                                   | Show `tasks`-table counts, accumulated cost, and checkpoints for the latest run; PRD progress in `prd_tasks` is not fully reflected | Available                                  |
| `beaver logs [run-id] [--json]`                   | Output the event ledger as plain text or NDJSON                                                                                     | Available                                  |
| `beaver logs [run-id] --follow [--json]`          | Poll events past the ID cursor and print remaining events once the run reaches a terminal state                                     | Available                                  |
| `beaver costs [run-id] [--json]`                  | Output call counts, input/output tokens, and calculated USD cost by provider/model                                                  | Available                                  |
| `beaver models [--json]`                          | Output profiles, provider/model/family, quality tier, moving-alias and orchestrator flags, defaults, and prompt presets             | Available                                  |
| `beaver checkpoints [run-id]`                     | Show pending checkpoints                                                                                                            | Available                                  |
| `beaver answer <id> <response>`                   | Respond to a checkpoint                                                                                                             | Available                                  |
| `beaver resume <run-id>`                          | Change a stopped run's state to `RUNNING`                                                                                           | Partially implemented: no scheduler replay |
| `beaver abort <run-id>`                           | Change a run's durable state to `ABORTED`; does not terminate another process                                                       | Available                                  |
| `beaver wiki ask "<question>"`                    | Query the project-local wiki and output source documents as JSON                                                                    | Available                                  |

All commands accept a global `--no-color`.

### Usage examples

```bash
# Quoting keeps the goal boundary explicit regardless of shell.
beaver run "fix the TypeScript type errors and add related regression tests"

# Check the available profiles and prompt presets first.
beaver models
beaver models --json

# Constrain the recommendation to an explicit provider, model, or profile.
beaver run --provider codex --model codex "review the SQLite migration"
beaver run --profile claude-code/sonnet-4.6 "review the authentication boundary"

# Enable LLM-based goal refinement and planning.
BEAVER_REFINER=llm BEAVER_PLANNER=llm beaver run "clean up the authentication module"

# Track execution events and cost.
beaver logs r-example --follow --json
beaver costs r-example
beaver costs r-example --json
```

Without `BEAVER_REFINER=llm` and `BEAVER_PLANNER=llm`, a normal run uses a single-task stub plan. Plan review is also opt-in through `BEAVER_REVIEWER=llm`; the PRD task reviewer remains enabled by default unless `--always-accept` is set.

## Checkpoints

Checkpoints durably record, in SQLite, the points where execution must not proceed before human confirmation. The schema supports a broader vocabulary than the standard runtime currently posts.

| Type                        | Current wiring                                                                                     | Effective responses                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `model-route-approval`      | Posted after the bootstrap advisor proposes an orchestrator and role routes, before real planning  | `approve`, `reject`, `comment:<text>`                                                                   |
| `goal-refinement`           | Posted by LLM goal refinement                                                                      | `approve`, `reject`, `comment:<text>`                                                                   |
| `plan-approval`             | Posted before Plan execution                                                                       | `approve`, `reject`, `comment:<text>`                                                                   |
| `merge-conflict`            | Posted after an integration conflict                                                               | `resolve`, `resolved`, or `continue` proceeds; other non-empty text aborts                              |
| `escalation`                | Review escalation waits for an answer; failed handoff validation posts an informational checkpoint | `approve`, `approved`, or `yes` proceeds with review; a handoff checkpoint cannot resume its failed run |
| `final-review`              | Posted after integration                                                                           | `approve`, `reject`, `comment:<text>`                                                                   |
| `goal-clarification`        | Supported vocabulary; not posted by normal assembly                                                | Non-empty free text                                                                                     |
| `risky-change-confirmation` | Hook/schema support; not wired into normal assembly                                                | `approve`, `reject`, `comment:<text>`                                                                   |

```bash
beaver checkpoints
beaver answer cp-example approve
beaver answer cp-example "comment:keep the public API intact and change only the internal implementation"
```

At the same-terminal TTY prompt you can type things like `approve`, `reject`, or `comment <description>`. `comment <description>` is normalized internally to `comment:<description>`; an invalid response shows an error and asks again.

`--auto-approve` auto-handles only `goal-refinement`, `plan-approval`, and `final-review`. It never answers `model-route-approval`; that requires a person or the dedicated `--approve-model-routes` flag. `--always-accept` skips the PRD reviewer invocation itself. These flags have distinct scopes—keep the defaults unless you are working with a repeatable fixture or fully isolated automation.

## Model selection and prompts

### Implemented behavior

Before real refinement, planning, or task execution, a bootstrap advisor receives the goal and enabled model catalog. It returns a structured recommendation for the orchestrator plus `planner`, `coder`, `reviewer`, `tester`, `integrator`, and `summarizer`. The recommendation is schema-validated against the catalog and written to a durable `model-route-approval` checkpoint. An approval freezes those routes for the run; a rejection aborts it, and a comment requests a revised recommendation.

The bootstrap call uses an advisor-only prompt in an operating-system temporary directory. Built-in Claude Code and Codex transports run it with read-only workspace permissions, discard the temporary directory afterward, and do not apply the normal implementation-agent prompt before approval. The approved orchestrator profile drives control-plane refinement when enabled; the separately approved `planner` profile drives LLM plan synthesis.

The bootstrap advisor prefers an enabled frontier-tier orchestrator. The built-in first choice is the moving `claude-code/best` alias when it is available and allowed by an explicit run constraint. Anthropic documents `best` as the most capable available model alias and notes that aliases can change over time; see [Claude Code model configuration](https://code.claude.com/docs/en/model-config). Exact model names remain available for reproducible, pinned operation.

After approval, the model router recomputes a route on every invocation and task retry. It uses the first existing selector in this priority order:

1. Exact model/profile override from `--model`, `--profile`, `--provider` plus `--model`, or the equivalent headless request
2. The approved recommendation for the role
3. The Plan task's `providerHint` / `modelHint`
4. Role-based route
5. Registry global default

An approved role route therefore overrides task-authored hints. If a higher-priority selector is invalid, execution fails with an error instead of silently falling through to a lower priority. Registry fallback routes are:

A provider-only `--provider` or headless selector constrains the advisor's candidate catalog but does not erase its approved per-role model choices. On a recoverable provider failure, Beaver identifies the last invoked route, starts at most one run constrained to the other provider, and requires a fresh model-route approval for that fallback run.

| Role                                                        | Default profile          |
| ----------------------------------------------------------- | ------------------------ |
| `coder`                                                     | `codex/default`          |
| `planner`, `reviewer`, `tester`, `integrator`, `summarizer` | `claude-code/sonnet-4.6` |

`beaver models` shows the currently built-in profiles, quality tiers, orchestrator eligibility, and resolved prompt presets. Every selection is recorded as a `model.route.selected` event, along with source, role, task, profile, provider, and model. Recoverable provider fallback records `agent.provider.fallback`.

A prompt composer modeled on senpi's model preset structure is also wired into the current call path.

1. Always begins with a versioned, non-overridable Beaver policy envelope.
2. Adds the shared execution core; an exception preset may replace this core but cannot replace the policy envelope.
3. Adds a small `tuningSection` for the model family, followed by the selected role contract.
4. Resolves presets in order: explicit value → profile metadata → family/model matcher.
5. Recomputes the composition for every invocation and retry.
6. Records an ordered component manifest with per-component hashes and no raw prompt bodies.
7. Records the final Beaver-composed SHA-256 and its scope. Claude Code uses `system-append`; Codex uses `user-prefix`.

### Remaining scope

- The current built-in catalog focuses on Claude Code and Codex profiles. Three remote model families and local/OpenAI-compatible endpoint conformance are planned.
- Eligibility filtering and score-based policy using capability, data residency, context fit, and observed quality are not yet generalized.
- An immutable catalog/policy snapshot, encrypted prompt snapshots, project/organization overrides, and a `prompt.changed` event are planned.
- Provider-request-ID-based authoritative usage and cost reconciliation need further hardening.

For detailed acceptance criteria, see [Model Registry and Deterministic Routing in the product plan](./docs/product/multi-llm-workflow-engine-plan.md#7-모델-레지스트리와-결정적-라우팅) (Korean).

## Token and cost accounting

After each provider call, `MeteredProviderAdapter` validates the reported usage, calculates USD cost from the rate table, and asks `CostLedger` to append the call to `costs` and its live increment to `cost_ticks`. Run and task totals are updated from the same accounting data.

```bash
beaver status
beaver costs
beaver costs --json
```

`status` uses the ledger's actual task count and cost total. `costs` defaults to the most recent run; given a run ID, it outputs call count, input/output tokens, and calculated USD by provider/model.

## Configuration

Key environment variables:

| Variable                           | Meaning                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `BEAVER_DB`                        | Override SQLite for run/refine/status/logs/checkpoints/costs/answer/resume/abort; `init` and `wiki ask` still use `<cwd>/.beaver/beaver.db` |
| `BEAVER_PROVIDER`                  | Select the primary execution provider; fallback still applies unless disabled                                                               |
| `BEAVER_NO_FALLBACK=1`             | Disable provider fallback execution                                                                                                         |
| `BEAVER_REFINER=llm`               | Enable LLM-based goal refinement                                                                                                            |
| `BEAVER_PLANNER=llm`               | Enable LLM-based plan generation                                                                                                            |
| `BEAVER_REVIEWER=llm`              | Enable the Plan-path LLM reviewer; PRD task review is separate and enabled by default                                                       |
| `BEAVER_MAX_PARALLEL_TASKS=<n>`    | Limit parallel tasks to 1–16; invalid or non-positive values become 1                                                                       |
| `BEAVER_AUTO_APPROVE_PLAN=1`       | Auto-approve the plan                                                                                                                       |
| `BEAVER_AUTO_CONFIRM_REFINEMENT=1` | Auto-confirm a ready goal-refinement result                                                                                                 |
| `BEAVER_ALWAYS_ACCEPT=1`           | Skip the PRD reviewer                                                                                                                       |
| `BEAVER_DISABLE_WIKI_HINTS=1`      | Disable checkpoint wiki hints                                                                                                               |
| `BEAVER_PARENT_RUN_ID=<id>`        | Specify the parent run for a follow-up execution                                                                                            |

If the CLI's `--provider`, `--model`, or `--profile` is given, it constrains that run's recommendation. `--profile` cannot be used together with `--provider` or `--model`, and an invalid combination or unknown profile fails before work begins.

Additional provider-specific argument environment variables are debugging escape hatches. They can weaken policy, so audit the actual launch arguments before pinning them in automation.

## Storage layout

Default project state is created under `<repository>/.beaver/`.

```text
.beaver/
├── beaver.db             # SQLite ledger for runs, events, checkpoints, and cost
├── prd.md                # Created when a confirmed PRD exists
├── PROMPT.md             # Execution context that can be handed to an external agent
├── worktrees/            # Isolated workspaces
└── wiki/                 # Project-local knowledge documents
```

`runs`, `tasks`, and `checkpoints` hold operational state. `events` is the append-only audit history, while the append-only `costs` table is the authoritative per-call cost ledger and `cost_ticks` supplies live increments.

## Architecture

```mermaid
flowchart TB
    CLI["Terminal CLI"] --> API["beaver-ai headless API"]
    API --> ADVISOR["Frontier-preferred model advisor"]
    ADVISOR --> APPROVAL["model-route-approval"]
    APPROVAL --> ORCH["Deterministic orchestrator"]
    ORCH --> ROUTE["Role / task model router"]
    ROUTE --> PROMPT["Common core · model tuning · role prompt"]
    PROMPT --> METER["Metered provider adapter"]
    METER --> ADAPTERS["Claude Code · Codex adapters"]
    ORCH --> POLICY["Model approval · sandbox · checkpoint policy"]
    ORCH --> GIT["Git worktrees · integration"]
    ORCH --> DB["SQLite WAL · operational state · append-only audit and cost"]
    METER --> DB
    DB --> CLI
```

Workspace layout:

| Package              | Responsibility                                                                          |
| -------------------- | --------------------------------------------------------------------------------------- |
| `packages/core`      | State machine, planning, task execution, provider adapters, policy, checkpoints, SQLite |
| `packages/beaver-ai` | Headless `Beaver` API that assembles the core components                                |
| `packages/cli`       | Terminal commands, rendering, deployable bundle                                         |

## Development

```bash
pnpm install --frozen-lockfile

# Source CLI
pnpm beaver --help
pnpm beaver models

# Full quality gate
pnpm check
```

`pnpm check` runs the following in order:

1. ESLint
2. Prettier check
3. TypeScript check across all workspaces
4. Vitest tests
5. Terminal CLI bundle

Individual commands as needed: `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, `pnpm build`.

## Build and release

```bash
pnpm build
```

Output is produced in `packages/cli/dist/`.

- `bin.mjs`: bundled CLI
- `node` or `node.exe`: the Node runtime used for the build
- `beaver` or `beaver.cmd`: launch script
- Runtime data: migrations, rate table, agent baseline, prompts, wiki templates, and more

The launcher prefers the bundled Node if it can run in the current environment, and falls back to the Node on `PATH` if it can't.

When a `v*` tag is pushed, GitHub Actions builds terminal archives for Windows, Linux, and macOS. Each build must pass `pnpm check` first, and the artifacts are attached to a release draft.

Local smoke test example:

```bash
node packages/cli/dist/bin.mjs --help
packages/cli/dist/beaver --help
packages/cli/dist/beaver models --json
```

On Windows, use `packages\cli\dist\beaver.cmd --help` and `packages\cli\dist\beaver.cmd models --json`. The direct bundled runtime is intended for an official release archive; a local build can contain a platform-specific Node binary that does not run on another machine. The smoke test verifies the CLI entry point, bundled data, and model/prompt registry together, without calling any provider.

## Safety principles

- Deterministic code owns execution state transitions. LLMs do not invent state or policy on their own.
- The bootstrap advisor recommends catalog entries, and execution waits at `model-route-approval`. The current selector then applies explicit config, the approved role route, task hint, role fallback, and registry default in that order, recording the selection and prompt hash as events.
- When `BEAVER_REVIEWER=llm` enables Plan review, the reviewer receives the task contract, agent summary, actual Git diff, and any verification output or artifacts. Provider errors and malformed reviewer output become retries; the prompt tells the reviewer to retry on missing evidence, but code does not enforce that rule structurally. PRD task review is enabled by default unless `--always-accept` is used.
- A complete evidence bundle including automatic test/build execution results, and eligibility filtering based on capability/data policy, are still release gates.
- Retries, fallback execution, and parallelism remain bounded; token usage and calculated cost remain observable.
- Human approvals, model selection, prompt hash, tool execution, and cost must all remain as auditable events.
- User-owned `AGENTS.md` or `CLAUDE.md` files are never overwritten automatically.

Some of these principles are still target contracts. For the remaining trust-path work and phase-by-phase release gates, see the [product plan](./docs/product/multi-llm-workflow-engine-plan.md) (Korean).

## Contributing

Check the relevant tests before making changes, and add regression tests for any behavior change. Run `pnpm check` before submitting. Include the following in the PR description:

- The execution contract you changed
- The verification commands you ran and their results
- Whether there are new events, environment variables, or migrations
- Impact on model approval, cost accounting, policy, resume, or provider fallback

## License

Package metadata declares this project as MIT. A root `LICENSE` file has not yet been added.
