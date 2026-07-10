# Beaver 멀티 LLM 워크플로우 엔진 제품·개선 계획

> - 기준일: 2026-07-11
> - Beaver 기준: 공개 기준선 `223143e`에서 터미널 전용 전환을 진행 중인 작업 트리
> - senpi 참고 기준: `835a89f`
> - 문서 성격: 제품 계약과 구현 로드맵. 별도 표시가 없는 미래 항목은 현재 기능을 뜻하지 않는다.
> - 일정 가정: 시니어 엔지니어 2명이 전담한다는 가정이며 Phase 0 종료 후 다시 산정한다.

## 1. 결정 요약

Beaver의 제품 표면은 **터미널 CLI와 headless TypeScript API**로 통일한다. 핵심 제품은 목표를 입력받아 여러 LLM과 도구를 결정적으로 조율하고, Git 격리 작업, 증거 기반 검토, 사람 승인, 토큰·비용 계산, 중단 후 재개를 수행하는 로컬 우선 워크플로우 엔진이다.

첫 시장은 범용 자동화가 아니라 소프트웨어 저장소 작업이다.

> Beaver는 PRD나 이슈를 검증된 코드 변경으로 바꾸는 로컬 멀티 LLM 제어면이다. 모델 선택, 모델별 프롬프트, 비용, 실제 diff와 검증 증거, 사람의 승인을 한 실행 원장에 남긴다.

이 방향에서 가장 먼저 해결해야 할 문제는 모델 수가 아니다. LLM이 역할별 최적 모델을 추천하되 사용자가 실제 계획·작업 전에 그 라우트를 승인하고, 시스템은 실제 변경을 검토하며, 중단 후 같은 부작용을 반복하지 않고, 실행한 모델·프롬프트·토큰·비용을 설명할 수 있어야 한다. 신뢰 경로가 닫힌 뒤 모델 카탈로그와 범용 워크플로우 정의를 확장한다.

## 2. 제품 원칙

### 2.1 사용자가 실행 후 답할 수 있어야 하는 질문

- 이 node와 attempt에 왜 이 모델이 선택되었는가?
- 모델은 어떤 공통 정책, 역할 지침, 저장소 문맥, 모델별 tuning을 받았는가?
- 어떤 파일과 artifact가 바뀌었고 base/head hash는 무엇인가?
- 어떤 명령과 테스트가 어떤 종료 코드로 실행되었는가?
- reviewer는 요약이 아니라 어떤 증거를 보고 통과시켰는가?
- node별 입력·출력 토큰과 계산된 USD 비용은 얼마였는가?
- retry나 fallback이 일어난 원인은 무엇이며 정책상 허용된 전환인가?
- 프로세스가 종료되어도 마지막 완료 경계부터 부작용 중복 없이 재개할 수 있는가?

### 2.2 고정 정책

- 로컬 우선이 기본이다. 소스와 비밀은 사용자가 명시적으로 선택한 공급자를 통해서만 외부로 나간다.
- 최상위 실행 상태와 정책은 결정적 코드가 소유한다. LLM은 모델 라우트를 추천할 수 있지만 상태와 승인 규칙을 만들거나 건너뛰지 못한다.
- 모델은 실행 전체가 아니라 node 또는 attempt마다 선택할 수 있어야 한다.
- 실제 계획·작업 전 `model-route-approval`이 필수다. 일반 `--auto-approve`는 이 체크포인트를 우회하지 않으며, 전용 `--approve-model-routes`만 별도로 모델 라우트를 승인한다.
- 오케스트레이터와 부트스트랩 조언자는 사용할 수 있는 프론티어 등급을 우선한다. 이동 별칭을 사용하면 관측된 실제 모델과 카탈로그 버전을 함께 기록한다.
- 자격 필터가 점수 기반 라우팅보다 먼저다. 기능, 데이터 정책, 컨텍스트, 도구 권한, 품질 하한을 만족하지 못한 모델은 후보가 아니다.
- review는 실제 diff, command result, test result, artifact hash를 근거로 한다. 에이전트 summary는 보조 문맥일 뿐 증거가 아니다.
- retry, fallback, 병렬성, 시간에는 명시적인 상한이 있다. 토큰과 비용은 호출별로 계산해 기록한다.
- 모든 상태 전이, 모델 선택, prompt snapshot, 도구 실행, artifact, 검증, 승인, 비용 tick은 감사 가능한 이벤트다.
- 재개 가능한 node는 멱등성이 있거나 명시적 보상 전략을 가져야 한다.
- 필요한 검증과 최종 승인을 통과하지 않은 실행은 성공이 아니다.

### 2.3 구현 선호

- v1까지 TypeScript/Node 런타임과 SQLite WAL 원장을 유지한다.
- 외부 워크플로우는 YAML/JSON으로 정의하고 실행 전에 typed IR로 compile한다.
- CLI 기반 코딩 에이전트와 direct provider API를 동일 adapter contract 아래에서 지원한다.
- CLI 출력과 headless event protocol은 같은 실행 커널을 관찰한다.
- senpi의 구조를 참고하되 prompt 문구를 통째로 복제하지 않는다. 공통 코어, 얇은 모델 계열 tuning, 예외적 core override, matcher와 fallback, 모델 전환 회귀 테스트라는 구조를 채택한다.
- senpi의 실질 코드나 prompt 문구를 재사용하면 MIT 고지와 출처를 재배포 파일에 보존한다.

## 3. 목표 고객

### 3.1 Primary ICP: AI-native 소프트웨어 팀

| 속성 | 목표 |
| --- | --- |
| 팀 규모 | 개발자 5–50명 |
| 현재 행동 | Claude Code, Codex, Gemini, OpenRouter, 로컬 모델 중 2개 이상을 업무에 사용 |
| 개발 방식 | Git 기반이며 lint, test, build, review 명령이 반복 가능 |
| 핵심 문제 | 모델 선택이 사람의 감에 의존하고 실행을 재현하기 어려우며 agent summary를 그대로 믿고 비용이 공급자별로 흩어짐 |
| 보안 요구 | 소스가 개발자 장비 또는 팀 통제 runner에 남아야 함 |
| 구매자 | Head of Engineering, Engineering Manager, Developer Productivity 책임자 |
| 주 사용자 | Staff engineer, tech lead, AI 활용도가 높은 product engineer |
| 내부 champion | prompt, agent script, CI 자동화를 이미 관리하는 엔지니어 |
| 핵심 JTBD | 범위가 정해진 이슈나 PRD를 최소 감독으로 검증된 branch 수준의 변경으로 전환 |

좋은 design partner는 월 20건 이상 agent-assisted 작업을 실행하고, 검증 명령이 있는 저장소를 보유하며, 현재의 수동 멀티 에이전트 절차와 Beaver를 비교할 수 있는 팀이다.

### 3.2 Secondary ICP: 규제 산업의 내부 개발 플랫폼 팀

금융, 헬스케어, 공공, 엔터프라이즈 SaaS의 50–500명 개발 조직은 다음 조건이 갖춰진 뒤 대상으로 삼는다.

- 팀 통제 runner와 격리된 workspace
- 암호화된 secret reference
- RBAC와 SSO/OIDC
- 보존·삭제 정책
- 서명된 감사 bundle
- 모델·지역별 data policy

초기 use case는 낮은 위험도의 내부 저장소 pilot이다. 구매자는 platform 또는 security 조직이며, 개인 개발 편의보다 통제 가능성과 증거 완전성이 우선이다.

### 3.3 Tertiary ICP: agent platform builder

내부 도구 팀과 framework 팀은 workflow schema, event protocol, model registry, SDK가 안정된 뒤 headless engine을 내장할 수 있다. 이 고객은 CLI 명령보다 versioned API, event stream, approval, cancel/resume, artifact retrieval contract를 구매한다.

### 3.4 첫 시장에서 제외

- CRM, 이메일, 스프레드시트 중심의 비개발 업무 자동화
- 단일 채팅형 코딩 에이전트만 필요하고 routing, audit, resume이 필요 없는 개인 사용자
- tenancy, secret, 조직 정책이 준비되기 전의 전사 도입
- Git isolation, diff, deterministic verification의 장점을 쓰지 않는 임의 업무 프로세스
- 공급자 발표 당일 모든 새 모델을 증거 없이 지원하는 사용 사례

## 4. 현재 개발된 내용과 개선점

상태 표기는 `사용 가능`, `부분 구현`, `계획`으로 구분한다.

| capability | 상태 | 현재 구현 | 필요한 개선 |
| --- | --- | --- | --- |
| 터미널 제품 표면 | 사용 가능 | 동일 터미널 TTY checkpoint loop, non-TTY `--auto-approve`, cursor 기반 `logs --follow`, `costs`, `models`, 실제 task/cost `status`, Ctrl-C abort | 안정된 machine-readable exit code 범위와 실제 scheduler resume |
| Headless library | 사용 가능 | `Beaver` 파사드가 route, AbortSignal, SQLite, adapter, planner/refiner/reviewer, orchestrator를 조립 | workflow definition을 받는 공개 SDK와 versioned typed event stream |
| 목표 정제와 PRD | 부분 구현 | 선택적 LLM refiner, 구조화 결과, 확인 checkpoint, `prd.md`와 `PROMPT.md` freeze, acceptance parsing, task별 worktree·실제 diff review·auto-commit·merge | Plan과 공통 scheduler/task-attempt engine으로 수렴하고 project override provenance 저장 |
| 상태 머신과 task ledger | 사용 가능 | refinement부터 final review까지 전이하며 Plan task를 ledger에 materialize하고 `status`에서 실제 task를 집계 | 고정 흐름을 node runtime으로 일반화하고 lease/idempotency와 crash replay 추가 |
| 계획과 의존성 | 부분 구현 | versioned Plan, task role/dependencies/acceptance/provider/model hint를 실행 경로에서 사용 | 실행 전 capability/data feasibility validation 확대 |
| Git 격리 | 부분 구현 | Plan은 dependency-aware 순차·병렬 worktree, PRD는 별도 dispatcher의 task별 worktree를 사용하며 양쪽 모두 실제 diff review, auto-commit, merge 수행 | 공통 attempt/integration/conflict contract, 실패 attempt artifact 보존, 통합 후 자동 검증 |
| 공급자 adapter | 사용 가능 | Claude Code와 Codex CLI, timeout/abort, Codex 0.144.1 실행 인수, thread/turn/item JSONL parser와 final message | request ID와 authoritative usage provenance, 더 넓은 version conformance, cross-platform tool gate |
| 모델 registry와 routing | 사용 가능 | 내장 Claude/Codex profile, 프론티어 우선 부트스트랩, LLM 역할별 추천, `model-route-approval`, `explicit > approved recommendation > task > role > default`, route event | capability/data/context eligibility와 평가 기반 추천 정책, catalog snapshot, 더 많은 model family |
| model prompt | 사용 가능 | senpi식 common core + family tuning/core override + role prompt composer, preset resolve, `prompt.resolved` SHA-256 event | ordered component manifest, encrypted snapshot, project/org override, `prompt.changed` |
| 사람 승인 | 사용 가능 | 같은 TTY prompt, SQLite checkpoint lifecycle, 별도 query/answer 명령, 일반 자동 승인과 분리된 `model-route-approval`/`--approve-model-routes` | actor identity, deadline 정책, 재개 후 checkpoint session 복원 |
| 토큰·비용 계산 | 사용 가능 | `MeteredProviderAdapter`와 `CostLedger`가 호출별 사용량·USD 비용, run/task 누계, `costs --json`을 제공. Beaver 자체 지출 상한·경고·자동 정지는 없음 | request ID reconciliation, authoritative/estimated provenance, node/attempt projection |
| review | 부분 구현 | 실제 Git diff evidence를 reviewer에 전달하고 malformed/transport/missing evidence를 fail closed, bounded retry | 자동 lint/test/build command evidence, base/head와 allowed-path manifest, signed artifact bundle |
| 로그와 재개 | 부분 구현 | append-only event ID cursor tail은 terminal 상태 후 drain하고 종료; canonical project ID를 모든 CLI 명령에서 공유 | `resume`은 아직 상태 변경만 하므로 durable scheduler replay 구현 필요 |
| persistence | 사용 가능 | SQLite migration과 project/run/task/agent/event/checkpoint/cost/PRD/log DAO, model recommendation/approval, route/prompt/cost event | workflow/node attempt/router/prompt/tool/artifact/verification projection과 recovery invariant |
| local wiki | 사용 가능 | markdown bootstrap, ingest, query, checkpoint hint | 선택한 문맥과 citation을 prompt snapshot에 연결하고 민감 정보 정책 추가 |
| test/release baseline | 전환 중 | 복구된 test suite, root `pnpm check`, terminal archive build workflow | fresh clone 전체 gate와 bundle smoke를 안정화하고 문서 claim을 CI 증거와 맞춤 |

### 4.1 이번 전환에서 완료된 신뢰 기반

- 모든 CLI 조회 명령이 같은 canonical project ID를 사용한다.
- `run`은 TTY에서 같은 터미널 checkpoint를 처리하고 non-TTY에서는 필요한 명시적 승인 플래그가 없으면 실행 전에 거부한다.
- `logs --follow`는 append-only event ID cursor로 polling하며 run terminal 상태 뒤 남은 event를 drain하고 종료한다.
- `costs [run-id] [--json]`, `models [--json]`, 실제 task/cost 기반 `status`가 제공된다.
- 부트스트랩 조언자는 활성 카탈로그에서 오케스트레이터와 역할별 모델을 추천하고, 실제 계획·작업 전에 영속 `model-route-approval`을 요구한다. 오케스트레이터는 가능한 경우 프론티어 등급과 `claude-code/best` 같은 이동 별칭을 우선한다.
- 승인 뒤 route는 invocation과 retry마다 `explicit > approved recommendation > task > role > default` 순서로 resolve되고 `model.route.selected`에 source와 model이 기록된다.
- senpi식 common core, model-family tuning 또는 core override, role prompt composer가 실행 경로에 연결되고 최종 SHA-256이 `prompt.resolved`에 기록된다.
- `MeteredProviderAdapter`와 `CostLedger`가 provider 호출에 연결되어 입력·출력 토큰, 계산된 USD 비용, run/task 누계와 cost tick을 기록한다.
- Codex 0.144.1 실행 계약과 thread/turn/item JSONL parsing, final assistant message 수집을 반영했다.
- Plan task ledger와 실제 task status rollup이 연결되었다.
- 병렬 worktree의 review 성공 변경은 cleanup 전에 auto-commit된다.
- PRD task도 별도 worktree에서 실행되고 실제 diff review를 거쳐 성공 변경을 auto-commit·merge한다.
- reviewer는 실제 Git diff를 받고 malformed output, transport failure, evidence 부재에서 fail closed한다.
- Ctrl-C는 active provider와 checkpoint wait에 같은 AbortSignal을 전달하고 run을 `ABORTED`로 기록한다.

### 4.2 남은 높은 위험의 gap

#### P0 — PRD와 Plan 실행 경로가 아직 분리됨

PRD는 별도 순차 dispatcher에서 task별 worktree를 사용하고, Plan은 dependency-aware scheduler를 사용한다. isolation, diff review, auto-commit, merge 신뢰 primitive는 양쪽에 연결됐지만 scheduler와 attempt lifecycle은 아직 분리돼 있다. 두 경로를 공통 scheduler/task-attempt/recovery engine으로 수렴해야 한다.

#### P0 — `resume`이 scheduler를 다시 작동시키지 않음

현재 `beaver resume <run-id>`는 run 상태를 `RUNNING`으로 바꾸는 명령 표면이다. 완료된 경계와 pending checkpoint를 읽어 scheduler를 재가동하거나 lease를 회수하지 않는다. crash 이후 durable resume을 주장하려면 node/attempt 상태, idempotency key, replay test가 필요하다.

#### P0 — 자동 test/build evidence bundle이 없음

실제 Git diff와 fail-closed review는 false pass 위험을 줄였지만 lint, typecheck, test, build를 Beaver가 자동 실행해 종료 코드와 bounded output을 수집하지는 않는다. base/head hash, allowed-path 검사, command result, skipped reason, artifact hash를 하나의 evidence bundle로 묶어야 한다.

#### P1 — model policy가 selector 단계에 머묾

현재 routing은 승인된 LLM 추천과 우선순위가 명확한 deterministic selector를 결합한다. capability, credential, data residency, context fit, quality floor를 이용한 eligibility filter, 추천 품질 평가, immutable catalog snapshot은 남아 있다. 내장 profile도 Claude Code와 Codex에 집중되어 있다.

#### P1 — usage와 prompt provenance가 아직 완전하지 않음

cost ledger와 prompt hash는 존재하지만 provider-native request ID, catalog/rate source, ordered prompt component manifest, encrypted snapshot, project/org override, `prompt.changed`는 구현해야 한다. usage가 제공되지 않는 공급자를 0 비용으로 오해하지 않는 정책도 명문화해야 한다.

## 5. 목표 아키텍처

```mermaid
flowchart TB
    TERM["Terminal CLI"] --> SDK["Headless SDK"]
    SDK --> COMPILER["Workflow validator / compiler"]
    COMPILER --> ADVISOR["Frontier-preferred model advisor"]
    ADVISOR --> ROUTE_APPROVAL["model-route-approval"]
    ROUTE_APPROVAL --> SCHED["Durable scheduler"]
    SCHED --> ROUTER["Model registry / router"]
    ROUTER --> PROMPT["Prompt registry / composer"]
    PROMPT --> ADAPTER["Provider adapters"]
    SCHED --> TOOL["Policy-gated tool executor"]
    SCHED --> HUMAN["Durable checkpoints"]
    TOOL --> WORKSPACE["Git worktrees / integration"]
    ADAPTER --> LEDGER["SQLite event ledger"]
    TOOL --> LEDGER
    HUMAN --> LEDGER
    SCHED --> LEDGER
    LEDGER --> TERM
    LEDGER --> SDK
```

### 5.1 책임 경계

| 계층 | 소유 책임 | 소유하지 않는 책임 |
| --- | --- | --- |
| Terminal CLI | 입력, stream rendering, 대화형 checkpoint, script-friendly JSON/exit code | workflow 상태의 진실 |
| Headless SDK | start, observe, approve, cancel, resume, query, artifact retrieval | provider별 protocol 세부 |
| Compiler | schema validation, cycle/needs 검사, type binding, policy feasibility | 실행 중 LLM 판단 |
| Scheduler | node lifecycle, lease, retry, fallback trigger, pause/resume, compensation | 모델별 prompt 문구 |
| Model advisor | 카탈로그에 한정된 오케스트레이터·역할별 추천과 근거 | 추천 승인 또는 실행 상태 전이 |
| Router | 승인된 추천, eligibility, deterministic selection/fallback explanation | 실제 provider transport |
| Prompt composer | 불변 정책과 ordered component 합성, token estimate, hash | 정책 또는 승인 우회 |
| Adapter | provider request/stream/usage/error translation | 제품 routing과 정책 결정 |
| Tool executor | filesystem/process/network effect와 policy decision | 모델 선택 |
| Workspace | worktree, commit, integration, cleanup, artifact boundary | review verdict |
| Event ledger | append-only audit와 projection rebuild 근거 | 외부 side effect 자체 |

## 6. 워크플로우 정의 v1

외부 DSL은 실행 전 versioned typed IR로 compile한다. 알 수 없는 node type, 누락 input, 명시적 loop construct 없는 cycle, 불가능한 model capability는 실제 작업용 provider 호출 전에 실패한다.

```yaml
apiVersion: beaver.ai/v1
kind: Workflow
metadata:
  name: prd-to-verified-change
spec:
  inputs:
    goal: string
    repo: workspace
  policy:
    maxParallel: 3
    dataClass: source-code
    approval: medium-risk-and-above
  nodes:
    refine:
      type: llm
      role: product-planner
      modelPolicy: planning-balanced
      outputSchema: Prd
    approve-prd:
      type: approval
      needs: [refine]
    plan:
      type: llm
      role: planner
      needs: [approve-prd]
      modelPolicy: planning-high-quality
      outputSchema: Plan
    code:
      type: map-agent
      needs: [plan]
      over: $plan.readyTasks
      isolation: git-worktree
      modelPolicy: coding-balanced
    verify:
      type: command
      needs: [code]
      commandPolicy: project-verify
    review:
      type: evaluator
      needs: [code, verify]
      modelPolicy: reviewer-independent
    integrate:
      type: git-integrate
      needs: [review]
    final-approval:
      type: approval
      needs: [integrate]
```

### 6.1 v1 node type

| type | 계약 |
| --- | --- |
| `llm` | 한 번의 구조화 호출, schema validation, 제한된 repair |
| `agent` | scoped workspace 안의 multi-turn tool loop, 시간·도구 제한, 호출별 토큰·비용 계산 |
| `command` | 정책이 허용한 결정적 명령, stdout/stderr/exit code artifact |
| `evaluator` | producer와 분리된 evidence-based pass/fail/inconclusive |
| `approval` | approve, edit, reject, comment를 지원하는 내구성 interrupt |
| `condition` | typed state에 대한 결정적 식; LLM 불필요 |
| `map-agent` | typed collection의 bounded fan-out, per-item isolation과 join policy |
| `subworkflow` | version pin된 다른 workflow 호출 |
| `git-integrate` | ordered merge, conflict checkpoint, rollback/cleanup, final diff artifact |

v1 loop는 임의 graph cycle이 아니라 상한이 있는 retry/evaluator construct로 표현한다.

### 6.2 내구성 lifecycle

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> VALIDATING
    VALIDATING --> READY
    VALIDATING --> REJECTED
    READY --> RUNNING
    RUNNING --> WAITING_APPROVAL
    WAITING_APPROVAL --> RUNNING: approve or edit
    WAITING_APPROVAL --> CANCELLED: reject
    RUNNING --> RETRYING: retryable failure
    RETRYING --> RUNNING: next bounded attempt
    RUNNING --> PAUSED: process exit or operator pause
    PAUSED --> RUNNING: resume from committed boundary
    RUNNING --> COMPENSATING: partial irreversible effect
    COMPENSATING --> FAILED
    RUNNING --> FAILED: terminal failure
    RUNNING --> COMPLETED
```

각 node attempt는 `pending`, `leased`, `running`, `waiting`, `succeeded`, `failed`, `cancelled`, `compensated` 상태를 가진다. lease heartbeat는 중복 worker를 막고 idempotency key는 재시작 뒤 provider/tool 부작용 중복을 줄인다. 외부 시스템이 idempotency를 제공하지 않으면 exactly-once를 주장하지 않고 at-least-once와 deduplication/compensation 범위를 문서화한다.

## 7. 모델 레지스트리와 결정적 라우팅

### 7.1 provider와 model 분리

Provider는 transport와 credential boundary다. Model은 capability, context, price, prompt family를 가진 실행 후보다. 현재 registry는 Claude Code와 Codex의 provider/model/family/profile/preset identity를 제공한다. 아래 확장 profile은 Phase 1의 eligibility와 catalog snapshot을 위한 목표 계약이다.

```ts
interface ModelProfile {
  providerId: string;
  modelId: string;
  family: string;
  promptPreset: string;
  inputModalities: readonly string[];
  supportsTools: boolean;
  supportsStructuredOutput: boolean;
  supportsReasoningLevels: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  cost: { inputPerMillion: number; outputPerMillion: number };
  latencyClass: 'fast' | 'balanced' | 'slow';
  qualityTier: 'frontier' | 'balanced' | 'fast';
  movingAlias: boolean;
  orchestratorEligible: boolean;
  orchestratorPriority: number;
  allowedRoles: readonly string[];
  strengths: readonly string[];
  dataResidency: readonly string[];
  enabled: boolean;
}
```

adapter contract는 streaming text, structured result, tool call/result, usage, stop reason, retry classification, provider request ID를 노출한다. CLI adapter가 값을 합성하면 provenance와 confidence를 함께 표시한다.

### 7.2 LLM 추천과 승인 경계

실행 초기에 부트스트랩 조언자만 제한적으로 호출한다. 조언자는 목표와 활성 카탈로그를 받고 오케스트레이터, planner, coder, reviewer, tester, integrator, summarizer의 `profileId`, 추천 근거, 신뢰도를 구조화 JSON으로 반환한다. 카탈로그에 없거나 비활성화된 프로필, 역할에 허용되지 않은 프로필은 스키마 검증에서 거부한다.

오케스트레이터와 부트스트랩 조언자는 가능한 경우 프론티어 등급을 우선한다. 기본 후보인 `claude-code/best`는 이동 별칭이므로 승인 화면과 실행 이벤트에는 프로필 ID뿐 아니라 공급자가 보고한 실제 모델도 함께 남겨야 한다. Anthropic의 별칭 동작은 [Claude Code 모델 설정](https://code.claude.com/docs/en/model-config)을 기준으로 한다.

검증된 추천은 영속 `model-route-approval` 체크포인트에 게시한다. `approve` 전에는 목표 정제, planning, task execution, review 같은 실제 작업을 시작하지 않는다. `reject`는 실행을 중단하고 `comment:<text>`는 제한된 횟수만 추천 수정을 요청한다. 일반 `--auto-approve`는 이 체크포인트를 처리하지 않으며, 자동화는 별도 `--approve-model-routes`로 의도를 드러내야 한다.

승인 전 bootstrap 호출은 저장소 밖 OS 임시 디렉터리, advisor 전용 prompt, provider read-only mode를 사용하고 종료 뒤 임시 디렉터리를 삭제한다. 승인된 orchestrator profile은 제어 영역과 refinement에, 승인된 planner role profile은 실제 Plan 합성에 사용한다. recommendation의 설명과 note는 단일 행 printable text로 검증해 terminal control sequence와 승인 화면 위조를 차단한다.

### 7.3 현재 구현된 라우팅 순서

승인 뒤 router는 invocation과 task retry마다 후보 selector 하나를 다음 순서로 resolve한다.

1. exact model/profile selector (`--model`, `--profile`, `--provider` + `--model`, 또는 동등한 headless request)
2. 역할에 대해 승인된 recommendation
3. task의 `providerHint`와 `modelHint`
4. role route
5. registry global default

selector를 field 단위로 섞지 않는다. 승인된 역할 라우트는 task hint보다 우선한다. 높은 우선순위 selector가 유효하지 않으면 낮은 단계로 fallback하지 않고 `ModelRoutingError`로 닫힌다. 결과는 role, task, source, profile, provider, model, prompt preset과 함께 `model.route.selected`에 저장된다.

provider-only selector는 recommendation 후보 집합만 제한하고 승인된 역할별 profile을 provider default로 덮어쓰지 않는다. 복구 가능한 실패는 마지막 실제 invocation provider의 반대편으로 한 번만 새 run을 만들며, 새 run도 recommendation과 approval을 다시 거친다.

현재 registry fallback은 coder가 `codex/default`, planner/reviewer/tester/integrator/summarizer가 `claude-code/sonnet-4.6`이다. 정상 실행에서는 승인된 추천이 이 fallback보다 먼저 적용된다.

### 7.4 목표 eligibility와 추천 평가

Phase 1의 다음 확장은 selector resolution 앞에 eligibility와 score policy를 추가하는 것이다.

1. 실행 시작 시 model catalog와 routing policy version을 snapshot으로 pin한다.
2. credential, enabled, modality, tools, structured output, context fit, data class, quality floor로 후보를 거른다.
3. 추천 모델은 correctness, task fit, observed reliability, tool capability, prompt fit을 중심으로 설명하고 예상 토큰·비용은 관측 정보로 함께 제시한다.
4. 후보 목록, 추천 근거, 제외 이유, 승인 응답을 route decision에 기록한다.
5. rate limit, capacity, transient transport error처럼 허용된 사유만 다음 eligible model로 이동한다.

입력 오류, policy denial, deterministic tool failure, 검증 실패, 잘못된 코드는 provider fallback으로 숨기지 않는다.

### 7.5 역할별 목표 편향

| role | 기본 편향 |
| --- | --- |
| refiner/planner | structured output, long context, 낮은 schema failure |
| coder | tool reliability, repository task success, patch discipline |
| reviewer | coder와 다른 model family, evidence comprehension, 낮은 false pass |
| summarizer | 사실 입력이 고정된 뒤 낮은 비용과 latency |
| classifier/router | 결정적 rule 또는 빠르고 저렴한 structured output |

### 7.6 초기 conformance gate

출시 시점의 “지원 모델”은 다음 계약을 같은 fixture로 통과한 모델만 뜻한다.

- stream 순서와 final message 보존
- abort와 timeout
- tool call/result round-trip
- structured output과 malformed result 처리
- context overflow 분류
- authoritative 또는 명시적 estimated usage
- request ID와 cost linkage
- retryable/terminal error 분류
- fallback 시 중복 side effect 방지

목표는 서로 다른 원격 model family 3개 이상과 local/OpenAI-compatible endpoint 1개다. 숫자는 마케팅 목표가 아니라 conformance 목표다.

## 8. senpi 참고 모델별 프롬프트 시스템

senpi에서 채택한 핵심은 prompt 문구 자체보다 **공통 dynamic builder와 model-family preset resolver의 분리**다.

### 8.1 현재 구현

- `BEAVER_COMMON_CORE_PROMPT`가 workspace 범위, 기존 코드 확인, acceptance, evidence, 정직한 실패 보고를 모든 모델에 공통 적용한다.
- `PromptPresetRegistry`는 profile metadata와 model family/model matcher로 preset을 resolve하고 동률 최고 우선순위는 fail closed한다.
- Claude, Codex, GPT family의 얇은 `tuningSection` preset이 있으며 예외 모델을 위한 `corePrompt` contract도 지원한다.
- planner, coder, reviewer, tester, integrator, summarizer role prompt를 공통 core와 model tuning 뒤에 합성한다.
- invocation과 task retry마다 active route를 다시 resolve하고 prompt를 다시 합성한다.
- `prompt.resolved`에 role/task, profile, preset, core override 여부, 최종 system prompt SHA-256을 저장한다.

현재 구현은 prompt hash와 선택 근거를 감사할 수 있는 foundation이다. 전체 prompt 본문, ordered component version, token estimate, project/org override까지 저장하는 snapshot system은 아직 아니다.

### 8.2 목표 합성 순서

최종 prompt는 다음 immutable order로 만든다.

1. 조직 안전·데이터·승인 policy envelope
2. 공통 Beaver execution core
3. model family의 `corePrompt` override 또는 얇은 `tuningSection`
4. planner, coder, reviewer, summarizer 등의 role contract
5. workflow와 node instruction
6. 저장소 convention과 선택된 context file
7. 허용 tool schema와 node별 tool policy
8. attempt, prior verdict, date, workspace, upstream artifact 같은 runtime fact

모델 tuning은 reasoning effort, verbosity, tool heuristic, output shape guidance를 바꿀 수 있다. 안전, 범위, 필수 검증, 사람 승인은 약화할 수 없다. `corePrompt` 전체 교체가 필요한 경우에도 불변 envelope와 runtime contract는 override 바깥에서 다시 주입한다.

### 8.3 preset resolution

현재 우선순위는 다음과 같다.

1. invocation의 명시적 preset
2. model profile metadata의 preset
3. model ID와 family matcher

일치 preset이 없으면 common core와 role prompt만 사용한다. model이 바뀌면 prompt는 다시 계산되며 새 `prompt.resolved` hash가 남는다. 향후에는 이전/이후 hash를 직접 연결하는 `prompt.changed`를 추가한다. 같은 workflow version, input, model catalog snapshot, routing policy, prompt component version에서는 같은 route와 prompt hash가 나와야 한다.

### 8.4 저장 범위

현재 저장:

- `model.route.selected`: route source, role/task, profile, provider, model
- `prompt.resolved`: profile, preset, core override, SHA-256

목표 projection:

- `prompt_components`: 이름, 종류, semantic version, source, content hash, compatibility
- `prompt_presets`: family matcher, tuning/core reference, 기본 reasoning level, behavior fixture
- `prompt_snapshots`: ordered component, 최종 content 또는 암호화 blob, token estimate, hash
- `prompt.resolved`: model, preset, 선택 이유, component version
- `prompt.changed`: 이전/이후 hash, model 전환, 변경 원인

프로젝트와 조직 override는 실행 전 precedence preview가 가능해야 한다. 사용자 소유 지침 파일은 읽기 입력이며 자동으로 덮어쓰지 않는다.

### 8.5 평가 기준

정확한 문자열 snapshot은 보조 수단이다. release gate는 다음 behavior fixture다.

- schema success rate
- 올바른 tool 선택
- 작업 범위 준수
- 필수 검증 완료율
- reviewer false-pass와 disagreement
- token, latency, cost
- model switch 후 역할·정책 보존

## 9. 신뢰 경로 구현 계약

### 9.1 토큰·비용 계산

현재 provider invocation은 다음 단계를 거친다.

1. `MeteredProviderAdapter`가 stream/result usage를 검증한다.
2. rate table과 입력·출력 토큰으로 호출별 USD 비용을 계산한다.
3. `CostLedger`가 usage, cost row, cost tick, run/task 누계를 SQLite 트랜잭션 안에서 기록한다.
4. `status`와 `costs [run-id] [--json]`가 같은 원장에서 실제 합계를 읽는다.

Beaver 자체는 지출 상한, 임계값 경고, 비용 기준 자동 정지를 제공하지 않는다. 계산된 비용은 관측과 감사용이며, 강제 가능한 한도는 공급자 계정의 결제 제어를 사용한다. 공급자의 rate limit, quota, account limit 오류는 비용 원장과 별개로 bounded fallback 분류에 들어갈 수 있다.

남은 핵심은 provider request ID, authoritative usage 여부, rate source와 effective date를 cost row에 연결하고 usage가 없는 호출을 `unknown` 또는 명시적 estimate로 처리하는 것이다.

필수 지표는 run/node/role/model별 spend, estimate error, fallback 추가 비용, cache 효과, accepted task cost다.

### 9.2 검증 evidence bundle

현재 reviewer는 bounded actual Git diff를 입력으로 받고 diff가 없거나 verdict parsing/transport가 실패하면 pass하지 않는다. 다음 단계의 완전한 evidence bundle은 성공 후보 attempt마다 최소한 아래를 남겨야 한다.

- base/head commit과 tree hash
- unified diff 또는 artifact delta
- 허용 경계 밖 변경 목록
- 실행한 command, exit code, bounded stdout/stderr
- lint, typecheck, test, build, manual smoke 결과
- 생략한 검증과 typed reason
- provider/tool error
- 생산된 artifact와 content hash

reviewer 입력에는 acceptance criterion과 evidence bundle이 함께 들어간다. malformed verdict, evidence 누락, reviewer transport failure는 `inconclusive`이며 pass가 아니다. 정책이 retry, 다른 reviewer, human checkpoint 중 하나를 결정한다.

### 9.3 작업 격리와 통합

현재 Plan은 Git 저장소의 순차·병렬 경로 모두 task별 worktree와 branch를 사용한다. 병렬 경로는 parent가 통합된 뒤 dependent task를 시작하며, review 성공 변경을 cleanup 전에 auto-commit하고 결정적 순서로 통합한다. PRD도 별도 dispatcher에서 task별 worktree, 실제 diff review, auto-commit, merge를 수행한다. merge conflict는 내구성 checkpoint를 만든다.

남은 계약:

- PRD와 Plan의 분리된 scheduler/task-attempt/integration lifecycle을 공통 engine으로 수렴한다.
- 실패 attempt와 dirty worktree를 강제 cleanup하기 전에 artifact와 diff evidence를 보존한다.
- allowed path 밖 변경을 review 전 policy failure로 만든다.
- 통합 뒤 전체 저장소 verification을 자동 실행한다.

### 9.4 terminal contract

대화형 TTY와 자동화용 non-TTY를 명확히 나눈다.

| 상황 | TTY 현재 동작 | non-TTY 현재 동작 | 남은 계약 |
| --- | --- | --- | --- |
| checkpoint | 같은 터미널에 kind, prompt, run/checkpoint ID를 표시하고 유효한 응답까지 재질문 | 일반 gate에는 `--auto-approve`, 모델 라우트에는 별도 `--approve-model-routes`가 필요 | actor identity, deadline, resume session 복원 |
| event | agent message를 stream하고 `logs --follow`로 전체 ledger tail 가능 | `logs --json --follow`로 NDJSON tail 가능 | stable versioned event envelope |
| Ctrl-C | provider와 checkpoint loop를 abort하고 run을 `ABORTED`, exit 130 | 동일 | partial side-effect recovery report |
| 상태 | 실제 running/total task, cost, elapsed, open checkpoint | 같은 출력 | 전체 command `--json` 일관성 |
| 비용 | `costs`로 provider/model/token/계산된 USD 조회 | `costs --json` | node/attempt와 request ID attribution |
| 재개 | `resume`이 상태를 `RUNNING`으로 변경 | 동일 | scheduler replay, lease recovery, idempotency |

terminal rendering은 원장의 projection이며 별도 상태를 만들지 않는다. 성공, validation, active-run conflict, abort는 이미 구분되지만 approval-required, policy denial, provider failure, internal failure 전체에 대한 stable exit code catalog는 추가로 고정해야 한다.

## 10. persistence와 event schema

기존 `events`를 append-only source of truth로 유지한다. 현재 project/run/task/agent/checkpoint/plan/PRD와 usage/cost/cost tick projection이 있으며 model route와 prompt hash는 event로 기록된다. 다음 projection을 추가하거나 정규화한다.

- `workflow_definitions`, immutable `workflow_versions`
- `workflow_runs`, `node_runs`, `node_attempts`, leases, idempotency keys
- `model_profiles`, `model_catalog_snapshots`, `routing_policies`, `router_decisions`
- `prompt_components`, `prompt_presets`, `prompt_snapshots`
- `tool_calls`, `tool_results`, policy decision과 redaction metadata
- `artifacts`, producer attempt, content hash, retention class
- `verification_results`, `review_verdicts`, `approvals`
- provider request ID에 연결된 authoritative usage와 기존 cost tick의 node/attempt attribution

모든 projection은 event와 대조하거나 다시 만들 수 있어야 한다. migration은 forward-only, idempotent, crash-safe여야 하며 restore fixture를 가져야 한다.

## 11. 단계별 로드맵

### Phase 0 — 터미널 전용 기준선 복구

- 예상: 1–2주
- 상태: 기능 전환 완료, 전체 gate 검증 중

완료된 범위:

- 제품 workspace를 core, headless library, CLI로 정리한다.
- 중복 launcher와 사용하지 않는 dependency, script, lockfile importer를 제거한다.
- broken package bin, TypeScript exact-optional error, build order 문제를 고친다.
- 공개 test suite를 복구하고 CI에 lint, format, typecheck, test, CLI build를 연결한다.
- 모든 CLI 명령이 canonical project ID와 같은 SQLite 원장을 사용하게 한다.
- README와 release claim을 CI가 검증할 수 있는 사실로 한정한다.
- 같은 터미널 checkpoint, non-TTY guard, event tail, model/cost command를 제공한다.

남은 검증:

- fresh clone 전체 `pnpm check` 결과를 release evidence로 고정한다.
- 각 운영체제 archive에서 launcher와 `models --json` provider-free smoke를 실행한다.
- source/lockfile/release artifact에 제거 대상 dependency가 없는지 자동 검사한다.

수용 조건:

- fresh clone에서 `pnpm install --frozen-lockfile`이 broken bin warning 없이 끝난다.
- `pnpm check` 하나로 lint, format, typecheck, test, CLI build가 순서 독립적으로 통과한다.
- Windows, Linux, macOS archive가 각 운영체제에서 `beaver --help`를 실행한다.
- 유지 중인 소스와 문서에 폐기한 제품 경로의 runtime dependency나 실행 안내가 남지 않는다.
- 현재와 계획 기능이 README에서 명시적으로 구분된다.

### Phase 0.5 — 현재 자동화의 신뢰 경로 완성

- 예상: 2–3주
- 상태: 진행 중

완료된 범위:

- usage/cost writer와 run/task ledger를 연결한다.
- 프론티어 우선 부트스트랩 조언자, 역할별 구조화 모델 추천, 실제 작업 전 `model-route-approval`을 연결한다.
- Codex 0.144.1 실행 인수와 thread/turn/item event parsing을 반영한다.
- common core, model tuning, role prompt composer를 agent 호출에 연결한다.
- 실제 Git diff를 reviewer evidence로 수집한다.
- 모든 reviewer error를 fail-closed `inconclusive`로 통일한다.
- Plan task ledger, worktree review 성공 뒤 auto-commit, 실제 status rollup을 연결한다.
- PRD task별 worktree, 실제 diff review, 성공 변경 auto-commit·merge를 연결한다.
- 한 터미널 checkpoint, real event follow, Ctrl-C AbortSignal을 구현한다.

남은 범위:

- PRD와 Plan dispatch를 공통 scheduler/task-attempt/recovery engine에 합친다.
- 자동 lint/test/build, base/head, allowed-path, artifact hash evidence bundle을 구현한다.
- 상태 변경 stub을 durable scheduler resume으로 교체한다.
- provider request ID와 authoritative/estimated usage provenance를 cost ledger에 연결한다.

수용 조건:

- mock provider end-to-end fixture가 모델 추천·승인, retry, review, process kill, resume, integration을 증명한다.
- 성공 task 100%가 base/head hash, diff/artifact, required verification을 가진다.
- 승인 전 실제 planner·worker 호출이 발생하는 사례가 0건이다.
- provider가 malformed result를 주거나 reviewer가 실패해도 task가 pass되지 않는다.
- 어느 node 경계에서 process를 종료해도 이미 완료된 commit과 provider charge를 가능한 범위에서 중복하지 않고 재개한다.
- PRD와 Plan 흐름이 같은 task attempt engine을 사용한다.

### Phase 1 — 멀티 LLM과 모델별 prompt foundation

- 예상: 3–5주
- 상태: foundation 구현, catalog/policy 확대 전

완료된 범위:

- Claude Code/Codex provider/model registry와 provider default를 구현한다.
- invocation별 `explicit > approved recommendation > task > role > default` router와 route source event를 구현한다.
- 역할별 LLM 추천을 카탈로그로 검증하고 `model-route-approval`로 확정한다.
- recoverable provider error의 bounded fallback event를 유지한다.
- senpi 방식 common core, family tuning/core override, role composer와 matcher를 구현한다.
- route를 retry마다 resolve해 model 전환 시 prompt를 재계산한다.
- CLI `models --json`, run route summary, `costs --json`을 제공한다.

남은 범위:

- immutable model catalog와 routing policy snapshot을 구현한다.
- capability/data/context eligibility와 추천 품질 평가, deterministic fallback explanation을 구현한다.
- ordered prompt component version, project/org override, encrypted snapshot, `prompt.changed`를 구현한다.
- reasoning level과 route score/제외 이유를 CLI에서 조회한다.
- 원격 model family 3개와 local/OpenAI-compatible endpoint까지 conformance를 확대한다.

수용 조건:

- 서로 다른 원격 model family 3개와 local/OpenAI-compatible endpoint 1개가 동일 conformance suite를 통과한다.
- 한 실행에서 planner, coder, reviewer, summarizer가 서로 다른 model을 선택할 수 있다.
- 중간 이상 위험 task에서 coder와 reviewer가 독립 model family를 쓰거나 예외 이유를 event에 기록한다.
- 같은 workflow/input/catalog/policy/component version 재생은 같은 route와 prompt hash를 만든다.
- model fallback마다 typed reason, 이전/다음 model, 추가 비용이 기록된다.

### Phase 2 — 재사용 가능한 durable workflow engine

예상: 4–6주

범위:

- versioned workflow DSL, validator, compiler, node executor를 구현한다.
- condition, bounded map, subworkflow, approval, git integration type을 제공한다.
- node lease, idempotency, pause/resume, cancellation, compensation metadata를 추가한다.
- 기본 PRD-to-code 흐름을 특수 함수가 아닌 공개 workflow definition으로 옮긴다.
- headless SDK와 versioned event schema를 공개한다.

수용 조건:

- 기본 PRD 흐름이 일반 workflow definition이며 전용 실행 분기가 없다.
- invalid graph와 impossible policy는 provider 호출 전에 실패한다.
- SDK consumer가 run start, observe, approve, cancel, resume, artifact retrieval을 수행한다.
- 모든 node boundary kill test가 duplicate commit/tool action을 만들지 않는다.
- version upgrade 중인 run은 시작 시 pin된 workflow와 policy로 계속 실행된다.

### Phase 3 — eval, observability, beta 품질

예상: 3–5주

범위:

- terminal trace timeline, router explanation, prompt diff, artifact lineage, verification evidence, node별 cost를 제공한다.
- offline behavior fixture와 opt-in live eval을 구축한다.
- model/prompt/policy version 비교와 production 밖 controlled evaluation을 제공한다.
- code review와 incident 분석에 쓸 signed run bundle을 export한다.

수용 조건:

- beta run 100%가 model, prompt, tool, artifact, verification, approval, cost lineage를 가진다.
- maintained benchmark에서 reviewer false-pass가 5% 미만이며 `inconclusive`는 별도로 집계한다.
- scoped benchmark task의 70% 이상이 사람의 직접 코드 수정 없이 reviewable branch에 도달한다.
- accepted task의 비용과 time-to-verified-branch를 팀별로 비교할 수 있다.
- fault injection에서 lost model approval, 다른 approval 손실, orphan lease가 0건이다.

### Phase 4 — 팀 beta와 규제 대응

예상: 4–8주

범위:

- team-controlled runner, encrypted secret reference, RBAC, SSO/OIDC, retention을 제공한다.
- signed policy bundle, organization model/prompt policy, audit export를 제공한다.
- GitHub pull-request handoff와 reusable workflow template을 추가한다.
- queue, failure, spend, model reliability, policy intervention을 운영 지표로 제공한다.

수용 조건:

- Primary ICP design partner 5곳이 실제 저장소에서 4주 연속 사용한다.
- 최소 3곳이 주간 사용을 유지하고 수동 orchestration 또는 review 시간이 줄었다고 측정한다.
- 보안 검토가 workspace 격리, secret handling, audit completeness, runner update/rollback을 통과한다.
- 규제 pilot마다 data flow와 retention policy가 모델·workspace 수준으로 재현된다.

## 12. 출시와 시장 검증

### 12.1 design partner 시나리오

일반 목적 builder를 넓히기 전에 5–8개 Primary ICP 팀에서 세 가지 template을 검증한다.

1. 이슈/PRD → 검증된 branch
2. CI failure 진단 → 최소 수정 → 독립 review
3. 저장소 전체의 기계적 migration → bounded parallel worktree → 통합

### 12.2 핵심 지표

| 지표 | 정의 |
| --- | --- |
| Accepted without manual patch | 사람이 코드를 직접 고치지 않고 승인한 task 비율 |
| Human minutes per run | 목표 작성, checkpoint, review에 쓴 사람 시간 |
| Time to verified branch | run 시작부터 필수 검증을 통과한 branch까지의 시간 |
| Cost per accepted task | 실패/retry/fallback 비용을 포함한 승인 task 비용 |
| Reviewer false-pass | benchmark에서 실패 변경을 pass한 비율 |
| Router regret | 사후 평가에서 다른 eligible model이 정책 목표를 유의미하게 앞선 비율 |
| Resume failure | pause/crash 후 중복 부작용, 상태 손실, 재개 실패 비율 |
| Policy intervention | deny와 approval-required 원인·응답·결과 |

### 12.3 초기 packaging 가설

- 로컬 engine과 CLI: open source
- 팀 정책, runner control, audit administration: 유료
- enterprise 항목: SSO, retention, signed policy, 지원 SLA

가격을 먼저 고정하지 않는다. 고객이 지불하려는 가치는 “모델 호출 수”가 아니라 검증된 task당 절약한 사람 시간, 낮아진 위험, 중앙 정책과 감사 증거인지 검증한다.

## 13. 경쟁 범위와 차별화

| category | 강점 | Beaver의 선택 |
| --- | --- | --- |
| LangGraph | 상태 기반 durable agent workflow와 interrupt | 범용 graph breadth보다 Git isolation, model-aware prompt, verification evidence에 집중 |
| CrewAI | agent team과 event-driven flow | persona 추상화보다 결정적 delivery contract와 audit를 강화 |
| Dify | AI application workflow와 plugin ecosystem | app builder 범위 대신 code workflow와 model-quality routing에 집중 |
| n8n | 광범위한 integration automation과 execution history | connector 경쟁을 피하고 필요 시 webhook/MCP/API 경계로 연동 |
| senpi | multi-provider coding agent와 model-family prompt preset | prompt/model architecture 참고점으로 사용하고 persistence/control은 Beaver가 소유 |

## 14. NON-GOALS

- 또 하나의 일반 채팅 제품 만들기
- code-delivery 신뢰성이 확보되기 전 수백 개 SaaS connector 제공
- 실행 중 LLM이 workflow topology나 policy를 동적으로 다시 쓰게 허용
- prompt tuning으로 capability check, evidence, sandbox, deterministic validation을 대체
- 외부 provider/tool이 멱등성을 제공하지 않는데 exactly-once라고 주장
- 로컬/headless runtime과 event protocol이 안정되기 전 multi-tenant control 확대
- conformance와 behavior evidence 없이 모든 모델 지원 주장
- senpi prompt를 출처·license·독립 회귀 테스트 없이 복제
- terminal에서 설명할 수 없는 숨은 routing, hidden retry, 계측되지 않은 모델 호출

## 15. 주요 위험과 대응

| 위험 | 영향 | 대응 |
| --- | --- | --- |
| provider CLI protocol 변경 | parsing, usage, structured result 손실 | version probe, capability detection, conformance fixture, fail closed |
| model catalog 가격·capability 변경 | route 재현 불가, 비용 오류 | 실행 시작 시 catalog snapshot pin, effective date와 source 저장 |
| prompt component 증가 | token 증가와 precedence 충돌 | ordered manifest, token estimate, conflict validator, behavior eval |
| worktree cleanup 오류 | 사용자 변경 또는 agent 작업 손실 | user/agent ownership 구분, dirty check, artifact 보존, cleanup test |
| reviewer와 coder 상관성 | false pass | independent family 기본값, disagreement metric, human gate |
| SQLite lock/disk-full/crash | 상태 손실 또는 orphan lease | WAL discipline, bounded transaction, fault test, recovery command |
| usage 누락으로 비용을 과소 계산 | 비용 관측 오류 | authoritative/estimated provenance, unknown usage 정책, request ID reconciliation |
| 범용 engine 범위 팽창 | 출시 지연 | runtime은 중립적으로 설계하되 v1 template과 KPI는 code delivery로 제한 |

## 16. 열린 질문

1. 공개 DSL은 장기적으로 domain-neutral을 약속할 것인가? 권고: runtime은 중립적으로 두되 v1 제품과 template은 software delivery에 한정한다.
2. direct API를 기본 transport로 전환하고 Claude Code/Codex CLI를 agent harness adapter로 유지할 것인가? 구조화 결과, request ID, usage, tool gate 통제 면에서 direct API가 유리하지만 design partner 사용 흐름으로 결정한다.
3. 첫 design partner에 필수인 model family는 무엇인가? 인기도가 아니라 실제 계정, data policy, repository task 성능으로 선정한다.
4. team mode는 self-hosted, managed, hybrid 중 무엇인가? tenancy, secret, update, support 구조가 달라진다.
5. 로컬 밖으로 나갈 수 있는 workflow/prompt telemetry의 범위는 무엇인가? 기본은 없음이며 opt-in data dictionary와 retention이 필요하다.
6. dependency 설치, migration, network write, branch integration, pull request publication 중 어떤 작업을 기본 승인 대상으로 할 것인가?
7. `AGENTS.md`, `CLAUDE.md`, workflow policy, model tuning이 충돌할 때 precedence와 사용자 표시 방식은 무엇인가?
8. senpi는 설계 참고만 할지 일부 code/prompt를 adapt할지 결정해야 한다. 후자는 update와 attribution 의무가 생긴다.

## 17. 권장 구현 순서

1. `terminal-baseline-green`을 fresh clone과 세 운영체제 archive smoke로 닫는다.
2. provider request ID provenance와 자동 test/build evidence bundle을 구현한다.
3. PRD와 Plan의 분리된 scheduler/task-attempt/recovery lifecycle을 공통 engine으로 수렴한다.
4. 상태 변경 `resume`을 lease/idempotency 기반 scheduler replay로 교체한다.
5. 현재 model/prompt foundation 위에 catalog snapshot, eligibility/scoring, project/org override를 추가한다.
6. provider/model, prompt precedence, routing, event-sourced node attempt ADR을 현재 구현과 일치하게 확정한다.
7. 현재 제품 흐름을 node IR로 compile한 뒤 public DSL과 SDK를 연다.
8. benchmark와 design partner evidence를 충족한 뒤 team policy layer를 확장한다.

## 18. 코드와 참고 자료

### Beaver 현재 코드

- [`packages/beaver-ai/src/api.ts`](../../packages/beaver-ai/src/api.ts): run facade, 모델 추천·승인, role/task route, prompt, cost accounting, abort, fallback wiring
- [`packages/cli/src/commands/`](../../packages/cli/src/commands/): 터미널 명령 계약
- [`packages/cli/src/terminal/checkpoint-loop.ts`](../../packages/cli/src/terminal/checkpoint-loop.ts): 같은 터미널 checkpoint transport
- [`packages/core/src/orchestrator/loop.ts`](../../packages/core/src/orchestrator/loop.ts): 상태 머신과 Plan/PRD 실행 경로
- [`packages/core/src/prd/dispatcher.ts`](../../packages/core/src/prd/dispatcher.ts): PRD task와 reviewer 흐름
- [`packages/core/src/providers/`](../../packages/core/src/providers/): Claude Code와 Codex adapter
- [`packages/core/src/models/`](../../packages/core/src/models/): model profile과 registry
- [`packages/core/src/routing/`](../../packages/core/src/routing/): deterministic route와 invocation preparation
- [`packages/core/src/prompts/`](../../packages/core/src/prompts/): common core, role prompt, model preset composer
- [`packages/core/src/cost/`](../../packages/core/src/cost/): token usage와 호출별 USD 비용 계산·원장 기록
- [`packages/core/src/review/evidence.ts`](../../packages/core/src/review/evidence.ts): bounded actual Git diff 수집
- [`packages/core/src/agent-baseline/`](../../packages/core/src/agent-baseline/): 공통/역할 prompt 자산
- [`packages/core/src/feedback/checkpoint.ts`](../../packages/core/src/feedback/checkpoint.ts): checkpoint kind와 응답 계약
- [`packages/core/src/workspace/`](../../packages/core/src/workspace/): SQLite, migration, DAO
- [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml): 품질 gate
- [`.github/workflows/release.yml`](../../.github/workflows/release.yml): 터미널 archive release

### senpi 참고

- [Dynamic prompt builder](https://github.com/code-yeongyu/senpi/blob/835a89f53e0439782f5beba4b89544e404915b18/packages/coding-agent/src/core/dynamic-prompt/build.ts)
- [Model-family preset resolver](https://github.com/code-yeongyu/senpi/blob/835a89f53e0439782f5beba4b89544e404915b18/packages/coding-agent/src/core/extensions/builtin/prompt-preset/presets.ts)
- [Prompt preset architecture notes](https://github.com/code-yeongyu/senpi/blob/835a89f53e0439782f5beba4b89544e404915b18/packages/coding-agent/src/core/extensions/builtin/prompt-preset/AGENTS.md)
- [Model-switch prompt test](https://github.com/code-yeongyu/senpi/blob/835a89f53e0439782f5beba4b89544e404915b18/packages/coding-agent/test/suite/prompt-presets-model-switch.test.ts)

### category 참고

- [LangGraph reference](https://langchain-ai.github.io/langgraph/reference/)
- [CrewAI documentation](https://docs.crewai.com/index)
- [Dify documentation](https://docs.dify.ai/)
- [n8n workflow executions](https://docs.n8n.io/workflows/executions/all-executions/)

이 계획은 Phase 0과 Phase 0.5를 바로 issue로 전환할 수 있는 수준이다. Phase 1은 model ownership, prompt precedence, routing policy ADR 승인이 필요하고, Phase 2는 workflow schema와 durability semantics 승인이 선행되어야 한다.
