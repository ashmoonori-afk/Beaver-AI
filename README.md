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

Beaver AI is a **terminal-first, local-first workflow engine** for coordinating multiple LLM coding agents in one Git repository. It turns a goal into an approved plan and isolated tasks, routes each role to a configured model, runs changes in Git worktrees, and records checkpoints, costs, and execution events in SQLite.

The current interfaces are a terminal CLI and a headless TypeScript API; there is no desktop GUI. Product direction and phase-by-phase acceptance criteria are documented in the [Multi-LLM Workflow Engine plan](./docs/product/multi-llm-workflow-engine-plan.md) (Korean).

## Current status

This repository is transitioning into a multi-LLM workflow engine. Interpret features using the distinction below.

| Status                    | Meaning                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| **Available**             | Current code paths and tests exist and can be invoked from the terminal                            |
| **Partially implemented** | The data structures or command surface exist, but reliability or wiring work remains               |
| **Planned**               | The product contract and acceptance criteria are defined, but not yet treated as a current feature |

| Area                          | Status                | Current scope                                                                                                                                                     |
| ----------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terminal CLI                  | Available             | run · goal refinement · status · event tail · costs · model catalog · checkpoints · abort · wiki query                                                            |
| Headless API                  | Available             | Initialize and run goals through `Beaver.init()` and `Beaver.run()`; `run()` returns a `RunOutcome` and accepts route, budget, and abort-signal inputs            |
| Execution control             | Available             | Deterministic state machine, task ledger, task dependencies, bounded retries, final approval, Ctrl-C abort                                                        |
| Provider connections          | Available             | Claude Code CLI and Codex CLI adapters, including their current item/turn JSONL output forms                                                                      |
| Role/task-based model routing | Available             | Deterministic selection in `explicit > task hint > role route > registry default` order, with a `model.route.selected` event                                      |
| Model-specific prompts        | Available             | senpi-style shared core + model-family tuning + role prompt composition, recording `prompt.resolved` and a SHA-256 hash                                           |
| Git isolation                 | Partially implemented | Both Plan and PRD use per-task worktrees, collect the resulting diff, and auto-commit/merge successful changes. Convergence on a shared scheduler remains         |
| Checkpoints                   | Available             | Same-terminal input on TTY, durable SQLite storage, separate `checkpoints`/`answer` commands                                                                      |
| Logs                          | Available             | `logs --follow` based on an append-only event ID cursor; drains remaining events and exits once a terminal run ends                                               |
| Resume                        | Partially implemented | The `resume` command only changes the state to `RUNNING`. Scheduler replay is planned                                                                             |
| Cost and budget               | Available             | `MeteredProviderAdapter` and `BudgetManager` record run/task cost and apply the remaining `--budget` cap to each call                                             |
| Parallel budget reservation   | Partially implemented | Balance checks exist before invocation, but atomic reservation across calls that start concurrently remains                                                       |
| Review evidence               | Partially implemented | Plan LLM review is opt-in with `BEAVER_REVIEWER=llm`; PRD task review is enabled unless `--always-accept` is used. Automatic test/build evidence bundling remains |
| General-purpose workflow DSL  | Planned               | Version-pinned graph, node attempts, durable scheduler resume, conditionals, bounded map                                                                          |

Items marked **Planned** in the docs do not mean the implementation is complete.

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
    A["goal"] --> B["refine / plan"]
    B --> C["human checkpoint"]
    C --> D["isolated task execution"]
    D --> E["evidence review"]
    E -->|retry| D
    E --> F["integration"]
    F --> G["final approval"]
    G --> H["completed run"]
```

The typical flow is:

1. Run `beaver init` to prepare the local ledger for the target repository.
2. Start an execution with `beaver run "<goal>"`.
3. When run from a TTY, approval checkpoints appear in the same terminal. Enter an allowed response at the `answer>` prompt.
4. During execution, use `beaver status`, `beaver logs --follow`, and `beaver costs` to inspect tasks, events, and cost.
5. If needed, press Ctrl-C in the running process to stop its active provider and checkpoint wait. `beaver abort <run-id>` only marks the durable run state as `ABORTED`; it cannot terminate a provider running in another process.

There is no cross-process execution lock. Before using `abort` or `--replace-active`, stop the original process with Ctrl-C; otherwise its provider or Git work can overlap the replacement run, and the old process can later write another terminal state to the database.

Checkpoints are always persisted to SQLite, so `beaver checkpoints` and `beaver answer` from another terminal also work. In a normal run, though, the same-terminal interactive loop handles them directly.

CI, pipe, and background runs where stdin is not a TTY are rejected at startup by default, to avoid accidentally skipping approval. `--auto-approve` allows non-TTY execution and automatically handles `goal-refinement`, `plan-approval`, and `final-review`; conflict and escalation checkpoints can still remain pending.

```bash
# interactive run
beaver run --budget 5 "fix the failing test in the payment module"

# non-TTY automation: does not bypass configured reviewers and handles the three standard approval gates
beaver run --auto-approve --budget 5 "verify the documentation links" </dev/null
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
| `beaver run --budget <usd> "<goal>"`              | Set a positive USD best-effort spend ceiling for the run                                                                            | Available                                  |
| `beaver run --auto-approve "<goal>"`              | Allow non-TTY runs and auto-approve refinement, plan, and final-review gates                                                        | Available, automation only                 |
| `beaver run --auto-approve-final-review "<goal>"` | Legacy compatibility flag. Currently handled the same as `--auto-approve` in the run path                                           | Available, automation only                 |
| `beaver run --always-accept "<goal>"`             | Skip the PRD task reviewer entirely                                                                                                 | Available, diagnostic escape hatch         |
| `beaver refine "<goal>"`                          | Output structured goal-refinement results as JSON                                                                                   | Available                                  |
| `beaver status`                                   | Show `tasks`-table counts, accumulated cost, and checkpoints for the latest run; PRD progress in `prd_tasks` is not fully reflected | Available                                  |
| `beaver logs [run-id] [--json]`                   | Output the event ledger as plain text or NDJSON                                                                                     | Available                                  |
| `beaver logs [run-id] --follow [--json]`          | Poll events past the ID cursor and print remaining events once the run reaches a terminal state                                     | Available                                  |
| `beaver costs [run-id] [--json]`                  | Output call counts, tokens, USD, and budget balance by provider/model                                                               | Available                                  |
| `beaver models [--json]`                          | Output registered profiles, provider/model/family, defaults, and prompt presets                                                     | Available                                  |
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

# Apply an explicit route and a run budget.
beaver run --provider codex --model codex --budget 4 "review the SQLite migration"
beaver run --profile claude-code/sonnet-4.6 --budget 6 "review the authentication boundary"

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
| `goal-refinement`           | Posted by LLM goal refinement                                                                      | `approve`, `reject`, `comment:<text>`                                                                   |
| `plan-approval`             | Posted before Plan execution                                                                       | `approve`, `reject`, `comment:<text>`                                                                   |
| `merge-conflict`            | Posted after an integration conflict                                                               | `resolve`, `resolved`, or `continue` proceeds; other non-empty text aborts                              |
| `escalation`                | Review escalation waits for an answer; failed handoff validation posts an informational checkpoint | `approve`, `approved`, or `yes` proceeds with review; a handoff checkpoint cannot resume its failed run |
| `final-review`              | Posted after integration                                                                           | `approve`, `reject`, `comment:<text>`                                                                   |
| `goal-clarification`        | Supported vocabulary; not posted by normal assembly                                                | Non-empty free text                                                                                     |
| `risky-change-confirmation` | Hook/schema support; not wired into normal assembly                                                | `approve`, `reject`, `comment:<text>`                                                                   |
| `budget-exceeded`           | Supported vocabulary; not posted by normal assembly                                                | `stop`, `increase`, `continue-once`                                                                     |

```bash
beaver checkpoints
beaver answer cp-example approve
beaver answer cp-example "comment:keep the public API intact and change only the internal implementation"
```

At the same-terminal TTY prompt you can type things like `approve`, `reject`, or `comment <description>`. `comment <description>` is normalized internally to `comment:<description>`; an invalid response shows an error and asks again.

`--auto-approve` auto-handles only `goal-refinement`, `plan-approval`, and `final-review`. `--always-accept` skips the PRD reviewer invocation itself. The two flags carry different risks—keep the defaults unless you are working with a repeatable fixture or fully isolated automation.

## Model selection and prompts

### Implemented behavior

The model router recomputes the route on every invocation and task retry. Rather than guessing by mixing candidates, it uses the first existing selector in this priority order:

1. Explicit override from `--provider`, `--model`, `--profile`, or the headless request
2. The Plan task's `providerHint` / `modelHint`
3. Role-based route
4. Registry global default

If a higher-priority selector is invalid, execution fails with an error instead of silently falling through to a lower priority. Default role routes:

| Role                                                        | Default profile          |
| ----------------------------------------------------------- | ------------------------ |
| `coder`                                                     | `codex/default`          |
| `planner`, `reviewer`, `tester`, `integrator`, `summarizer` | `claude-code/sonnet-4.6` |

`beaver models` shows the currently built-in profiles and resolved prompt presets. Every selection is recorded as a `model.route.selected` event, along with source, role, task, profile, provider, and model. If a whole run fails and its recorded reason matches a recoverable pattern—such as usage caps, rate limits, or quota—Beaver starts one new run with the other provider and records `agent.provider.fallback`.

A prompt composer modeled on senpi's model preset structure is also wired into the current call path.

1. Uses a stable Beaver common execution core.
2. Adds a small `tuningSection` for the model family.
3. Only exception presets may replace the `corePrompt`.
4. Composes role prompts for planner, coder, reviewer, and others.
5. Presets resolve in order: explicit value → profile metadata → family/model matcher.
6. Records the final system prompt's preset, whether the core was overridden, and a SHA-256 hash in `prompt.resolved`.

### Remaining scope

- The current built-in catalog focuses on Claude Code and Codex profiles. Three remote model families and local/OpenAI-compatible endpoint conformance are planned.
- Eligibility filtering and score-based policy using capability, data residency, context fit, observed quality, and expected cost are not yet generalized.
- An immutable catalog/policy snapshot, a full prompt-component manifest, encrypted prompt snapshots, and a `prompt.changed` event are planned.
- Atomic budget reservation across parallel invocations, and provider-request-ID-based authoritative cost reconciliation, need further hardening.

For detailed acceptance criteria, see [Model Registry and Deterministic Routing in the product plan](./docs/product/multi-llm-workflow-engine-plan.md#7-모델-레지스트리와-결정적-라우팅) (Korean).

## Cost and budget

`--budget <usd>` sets a best-effort run spending ceiling; the current default is USD 20. On the Plan path, a task without its own budget defaults to USD 3, and `BudgetManager` passes the stricter of the run and task balances to the adapter. The PRD dispatcher currently invokes its coder without a task ID, so only the run balance applies and its cost is not attributed to a PRD task. After each call, cost computed from usage and the rate table is recorded in the `costs` and `cost_ticks` ledgers; applicable run/task totals are updated in the same transaction.

```bash
beaver run --budget 3.50 "fix a small API regression"
beaver status
beaver costs
beaver costs --json
```

`status` uses the ledger's actual task count and cost total. `costs` defaults to the most recent run; given a run ID, it outputs call count, input/output tokens, USD, and budget balance by provider/model.

The current preflight check rejects the next invocation based on already-recorded cost. A provider can report usage only after an in-flight call completes, and parallel calls do not reserve funds atomically, so actual provider billing can exceed the configured amount. Treat `--budget` as a guardrail rather than an absolute billing cap.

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

If the CLI's `--provider`, `--model`, `--profile`, or `--budget` are given, they apply directly to that run request. `--profile` cannot be used together with `--provider` or `--model`, and an invalid combination or unknown profile fails before the provider is invoked.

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
    API --> ORCH["Deterministic orchestrator"]
    ORCH --> ROUTE["Role / task model router"]
    ROUTE --> PROMPT["Common core · model tuning · role prompt"]
    PROMPT --> METER["Metered provider adapter"]
    METER --> ADAPTERS["Claude Code · Codex adapters"]
    ORCH --> POLICY["Budget · sandbox · checkpoint policy"]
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
- The current model selector deterministically applies explicit config, task hint, role, and default in that order, and records the selection and prompt hash as events.
- When `BEAVER_REVIEWER=llm` enables Plan review, the reviewer receives the task contract, agent summary, actual Git diff, and any verification output or artifacts. Provider errors and malformed reviewer output become retries; the prompt tells the reviewer to retry on missing evidence, but code does not enforce that rule structurally. PRD task review is enabled by default unless `--always-accept` is used.
- A complete evidence bundle including automatic test/build execution results, and eligibility filtering based on capability/data policy, are still release gates.
- Retries, fallback execution, parallelism, and cost must all be bounded.
- Human approvals, model selection, prompt hash, tool execution, and cost must all remain as auditable events.
- User-owned `AGENTS.md` or `CLAUDE.md` files are never overwritten automatically.

Some of these principles are still target contracts. For the remaining trust-path work and phase-by-phase release gates, see the [product plan](./docs/product/multi-llm-workflow-engine-plan.md) (Korean).

## Contributing

Check the relevant tests before making changes, and add regression tests for any behavior change. Run `pnpm check` before submitting. Include the following in the PR description:

- The execution contract you changed
- The verification commands you ran and their results
- Whether there are new events, environment variables, or migrations
- Impact on budget, policy, resume, or provider fallback

## License

Package metadata declares this project as MIT. A root `LICENSE` file has not yet been added.
