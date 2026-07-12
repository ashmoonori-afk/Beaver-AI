# Beaver 멀티 LLM 워크플로우 엔진 제품·개선 계획

> - 기준일: 2026-07-12
> - Beaver 기준: `main@3b21fc0709bca83994ac4c8afaf3c6b4bb385d20`
> - senpi 참고 기준: `835a89f`
> - 문서 성격: 제품 계약과 구현 로드맵. 별도 표시가 없는 미래 항목은 현재 기능을 뜻하지 않는다.
> - 일정 가정: 시니어 엔지니어 2명이 전담한다는 가정이며 Phase 0 종료 후 다시 산정한다.
> - 구현 상세: [기능 명세·런타임 종료 계약](./beaver-capability-runtime-contracts.md)이 기능별 성공 기준, 코드 위치, 훅 기반 터미널, 객관적 도그푸딩 방법의 규범 문서다.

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
| 계획과 의존성 | 부분 구현 | versioned Plan과 task role/dependencies/acceptance/provider/model hint가 있으며 dependency readiness는 병렬 경로에서만 강제 | 순차·병렬 공통 topological ready set과 실행 전 capability/data feasibility validation |
| Git 격리 | 부분 구현 | Plan 순차·병렬과 PRD가 task별 worktree를 사용하며 실제 diff review, auto-commit, merge를 수행. dependency gate는 Plan 병렬 경로에만 있음 | 공통 attempt/integration/conflict contract, 실패 attempt artifact 보존, 통합 후 자동 검증 |
| 공급자 adapter | 사용 가능 | Claude Code와 Codex CLI, timeout/abort, Codex 0.144.1 실행 인수, thread/turn/item JSONL parser와 final message | request ID와 authoritative usage provenance, 더 넓은 version conformance, cross-platform tool gate |
| 모델 registry와 routing | 사용 가능 | 내장 Claude/Codex profile, 프론티어 우선 부트스트랩, LLM 역할별 추천, `model-route-approval`, `explicit > approved recommendation > task > role > default`, route event | capability/data/context eligibility와 평가 기반 추천 정책, catalog snapshot, 더 많은 model family |
| model prompt | 사용 가능 | senpi를 참고한 execution core/family preset resolver에 Beaver 불변 envelope·role contract를 합성. ordered component hash manifest, 전달 방식·hash scope·최종 SHA-256 | encrypted snapshot, project/org override, dynamic tool/context fact, exact-version preset, `prompt.changed` |
| 사람 승인 | 사용 가능 | 같은 TTY prompt, SQLite checkpoint lifecycle, 별도 query/answer 명령, 일반 자동 승인과 분리된 `model-route-approval`/`--approve-model-routes` | actor identity, deadline 정책, 재개 후 checkpoint session 복원 |
| 토큰·비용 계산 | 사용 가능 | `MeteredProviderAdapter`와 `CostLedger`가 호출별 사용량·USD 비용, run/task 누계, `costs --json`을 관측 원장으로 제공 | request ID reconciliation, authoritative/estimated provenance, node/attempt projection |
| review | 부분 구현 | 실제 Git diff evidence를 reviewer에 전달하고 malformed/transport/missing evidence를 fail closed, bounded retry | 자동 lint/test/build command evidence, base/head와 allowed-path manifest, signed artifact bundle |
| 로그와 재개 | 부분 구현 | append-only event ID cursor tail은 terminal 상태 후 drain하고 종료; canonical project ID를 모든 CLI 명령에서 공유 | `resume`은 아직 상태 변경만 하므로 durable scheduler replay 구현 필요 |
| persistence | 사용 가능 | SQLite migration과 project/run/task/agent/event/checkpoint/cost/PRD/log DAO, model recommendation/approval, route/prompt/cost event | workflow/node attempt/router/prompt/tool/artifact/verification projection과 recovery invariant |
| local wiki | 사용 가능 | markdown bootstrap, ingest, query, checkpoint hint | 선택한 문맥과 citation을 prompt snapshot에 연결하고 민감 정보 정책 추가 |
| test/release baseline | 부분 구현 | 복구된 test suite, root `pnpm check`, terminal archive build workflow | fresh clone 전체 gate와 bundle smoke를 안정화하고 문서 claim을 CI 증거와 맞춤 |

### 4.1 이번 전환에서 완료된 신뢰 기반

- 모든 CLI 조회 명령이 같은 canonical project ID를 사용한다.
- `run`은 TTY에서 같은 터미널 checkpoint를 처리하고 non-TTY에서는 필요한 명시적 승인 플래그가 없으면 실행 전에 거부한다.
- `logs --follow`는 append-only event ID cursor로 polling하며 run terminal 상태 뒤 남은 event를 drain하고 종료한다.
- `costs [run-id] [--json]`, `models [--json]`, 실제 task/cost 기반 `status`가 제공된다.
- 부트스트랩 조언자는 활성 카탈로그에서 오케스트레이터와 역할별 모델을 추천하고, 실제 계획·작업 전에 영속 `model-route-approval`을 요구한다. 오케스트레이터는 가능한 경우 프론티어 등급과 `claude-code/best` 같은 이동 별칭을 우선한다.
- 승인 뒤 route는 invocation과 retry마다 `explicit > approved recommendation > task > role > default` 순서로 resolve되고 `model.route.selected`에 source와 model이 기록된다.
- senpi를 참고한 execution core와 model-family preset resolver에 Beaver 불변 policy envelope와 role contract를 합성한다. `prompt.resolved`는 ordered component manifest, 전달 방식, hash scope와 최종 SHA-256을 기록한다.
- `MeteredProviderAdapter`와 `CostLedger`가 provider 호출에 연결되어 입력·출력 토큰, 계산된 USD 비용, run/task 누계와 cost tick을 기록한다.
- Codex 0.144.1 실행 계약과 thread/turn/item JSONL parsing, final assistant message 수집을 반영했다.
- Plan task ledger와 실제 task status rollup이 연결되었다.
- 병렬 worktree의 review 성공 변경은 cleanup 전에 auto-commit된다.
- PRD task도 별도 worktree에서 실행되고 실제 diff review를 거쳐 성공 변경을 auto-commit·merge한다.
- reviewer는 실제 Git diff를 받고 malformed output, transport failure, evidence 부재에서 fail closed한다.
- Ctrl-C는 active provider와 checkpoint wait에 같은 AbortSignal을 전달하고 run을 `ABORTED`로 기록한다.

### 4.2 남은 높은 위험의 gap

#### P0 — PRD와 Plan 실행 경로가 아직 분리됨

PRD는 별도 순차 dispatcher에서 task별 worktree를 사용한다. Plan도 기본 경로는 입력 순서대로 실행하며, `dependsOn` readiness를 강제하는 것은 병렬 경로뿐이다. isolation, diff review, auto-commit, merge 신뢰 primitive는 양쪽에 연결됐지만 scheduler와 attempt lifecycle은 아직 분리돼 있다. 두 경로를 순차·병렬 모두 같은 topological ready set을 쓰는 공통 scheduler/task-attempt/recovery engine으로 수렴해야 한다.

#### P0 — `resume`이 scheduler를 다시 작동시키지 않음

현재 `beaver resume <run-id>`는 run 상태를 `RUNNING`으로 바꾸는 명령 표면이다. 완료된 경계와 pending checkpoint를 읽어 scheduler를 재가동하거나 lease를 회수하지 않는다. crash 이후 durable resume을 주장하려면 node/attempt 상태, idempotency key, replay test가 필요하다.

#### P0 — 자동 test/build evidence bundle이 없음

실제 Git diff와 fail-closed review는 false pass 위험을 줄였지만 lint, typecheck, test, build를 Beaver가 자동 실행해 종료 코드와 bounded output을 수집하지는 않는다. base/head hash, allowed-path 검사, command result, skipped reason, artifact hash를 하나의 evidence bundle로 묶어야 한다.

#### P1 — model policy가 selector 단계에 머묾

현재 routing은 승인된 LLM 추천과 우선순위가 명확한 deterministic selector를 결합한다. capability, credential, data residency, context fit, quality floor를 이용한 eligibility filter, 추천 품질 평가, immutable catalog snapshot은 남아 있다. 내장 profile도 Claude Code와 Codex에 집중되어 있다.

#### P1 — usage와 prompt provenance가 아직 완전하지 않음

cost ledger와 ordered prompt component hash manifest는 존재하지만 provider-native request ID, catalog/rate source, durable/encrypted prompt snapshot, project/org override, `prompt.changed`는 구현해야 한다. usage가 제공되지 않는 공급자를 0 비용으로 오해하지 않는 정책도 명문화해야 한다.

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
    [*] --> PENDING
    PENDING --> RUNNING: preflight + lease
    PENDING --> FAILED: validation or preflight failure
    RUNNING --> WAITING_APPROVAL
    WAITING_APPROVAL --> RUNNING: approve or edit + new lease generation
    WAITING_APPROVAL --> CANCEL_REQUESTED: reject or abort
    RUNNING --> PAUSED: committed boundary + lease expiry or operator pause
    PAUSED --> RUNNING: resume from committed boundary
    RUNNING --> UNCERTAIN: external result cannot be proven
    UNCERTAIN --> PAUSED: evidence-backed disposition
    UNCERTAIN --> ABORTED: cancellation disposition closed
    RUNNING --> CANCEL_REQUESTED: abort request
    CANCEL_REQUESTED --> ABORTED: fence, reconcile, cleanup
    RUNNING --> FAILED: terminal failure
    RUNNING --> COMPLETED
```

이 diagram은 workflow run의 canonical 상태만 나타낸다. node run은 `PENDING`, `READY`, `RUNNING`, `WAITING_APPROVAL`, `SUCCEEDED`, `FAILED`, `CANCELLED`, `UNCERTAIN`, node attempt는 `PENDING`, `LEASED`, `RUNNING`, `WAITING`, `SUCCEEDED`, `FAILED`, `CANCELLED`, `UNCERTAIN`, effect는 `PREPARED`, `COMMITTED`, `FAILED`, `DENIED`, `CANCELLED`, `COMPENSATED`, `UNCERTAIN`을 쓴다. retry와 compensation은 별도 상태명이 아니라 새 attempt와 별도 compensation effect로 표현한다. 정확한 전이·CAS owner·복구 규칙은 [기능 정의와 런타임 종료 계약](./beaver-capability-runtime-contracts.md#51-목표-상태와-id-모델)에 단일화한다. lease heartbeat는 중복 worker를 막고 idempotency key는 재시작 뒤 provider/tool 부작용 중복을 줄인다. 외부 시스템이 idempotency를 제공하지 않으면 exactly-once를 주장하지 않고 at-least-once와 deduplication/compensation 범위를 문서화한다.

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

- `BEAVER_IMMUTABLE_POLICY_ENVELOPE`가 승인과 workspace 경계를 교체 불가능한 첫 component로 적용하고, `BEAVER_COMMON_CORE_PROMPT`는 교체 가능한 실행 core를 제공한다.
- `PromptPresetRegistry`는 profile metadata와 model family/model matcher로 preset을 resolve하고 동률 최고 우선순위는 fail closed한다.
- Claude, Codex, GPT family의 얇은 `tuningSection` preset이 있으며 예외 모델을 위한 `corePrompt` contract도 지원한다.
- planner, coder, reviewer, tester, integrator, summarizer role prompt를 공통 core와 model tuning 뒤에 합성한다.
- invocation과 task retry마다 active route를 다시 resolve하고 prompt를 다시 합성한다.
- `prompt.resolved`에 role/task, profile, preset, core override 여부, 원문 없는 ordered component ID/version/source/hash manifest, provider 전달 방식, hash scope, 최종 Beaver 합성 SHA-256을 저장한다.

현재 구현은 prompt hash와 구성 순서, 선택 근거를 감사할 수 있는 foundation이다. 전체 prompt 본문 또는 암호화 blob, token estimate, project/org override까지 저장하는 snapshot system은 아직 아니다. Claude Code는 Beaver 문자열을 native system prompt에 append하고 Codex는 task 앞 user instruction으로 prefix하므로, 저장된 hash는 공급자의 숨겨진 전체 system prompt가 아니라 `beaver-composed-instruction` 범위다.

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
- `prompt.resolved`: profile, preset, core override, ordered component manifest, `system-append | user-prefix` 전달 방식, `beaver-composed-instruction` hash scope, 최종 SHA-256

목표 projection:

- `prompt_components`: 현재 event manifest를 query 가능한 projection으로 승격하고 compatibility와 project/org precedence를 추가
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
- execution/workflow identity로 확장한 기존 `runs`, 신규 `node_runs`, `node_attempts`, leases, idempotency keys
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
- senpi를 참고한 common execution core와 family preset matcher/core override에 Beaver role composer를 연결한다.
- 불변 policy envelope와 원문 없는 ordered component hash manifest, provider delivery mode/hash scope를 구현한다.
- route를 retry마다 resolve해 model 전환 시 prompt를 재계산한다.
- 결정적 prompt transport gate와 Claude Code·Codex live dogfood `pass@1` evidence를 추가한다.
- CLI `models --json`, run route summary, `costs --json`을 제공한다.

남은 범위:

- immutable model catalog와 routing policy snapshot을 구현한다.
- capability/data/context eligibility와 추천 품질 평가, deterministic fallback explanation을 구현한다.
- project/org override, encrypted prompt snapshot, dynamic tool/context/runtime fact, exact-version preset, `prompt.changed`를 구현한다.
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

### 11.5 Current-status completion backlog

이 백로그는 README의 `부분 구현` 세 항목과 `계획` 한 항목, 그리고 이 문서의 세분화된 `목표 정제와 PRD`, `계획과 의존성` gap을 실제 PR로 나눈다. 각 PR은 migration, 구현, fault test, 문서 claim을 함께 포함한다. 상태 표시는 아래 승격 gate가 모두 닫힐 때까지 `부분 구현` 또는 `계획`으로 유지한다.

```mermaid
flowchart LR
    PLAN1["PLAN-1 capability contract"] --> DSL1["DSL-1 schema and compiler"]
    RT1["RT-1 v8 ledger and atomic checkpoints"] --> DSL1
    DSL1 --> RT2["RT-2 durable scheduler"]
    RT2 --> PRD1["PRD-1 Plan/PRD convergence"]
    RT2 --> GIT1["GIT-1 attempt workspace"]
    GIT1 --> EVID1["EVID-1 evidence bundle"]
    PRD1 --> RES1["RES-1 replay and recovery"]
    GIT1 --> RES1
    EVID1 --> RES1
    PRD1 --> DSL2["DSL-2 node executors"]
    RES1 --> DSL3["DSL-3 public workflow and SDK"]
    DSL2 --> DSL3
    EVID1 --> DOG1["DOG-1 live prompt dogfood"]
```

#### 11.5.1 목표 정제와 PRD 수렴

| PR | 의존성 | 산출물 | 정확한 수용 조건 |
| --- | --- | --- | --- |
| `PRD-1 input adapters` | `DSL-1` | 기존 `Plan`과 frozen PRD acceptance를 같은 compiled task-node IR로 바꾸는 두 adapter. PRD checkbox는 source of truth가 아니라 node event projection으로 갱신 | 같은 목표의 Plan/PRD fixture가 동일한 node key, dependency, acceptance, retry policy를 생성한다. adapter 이후 provider 호출은 없다 |
| `PRD-2 shared attempts` | `RT-2`, `PRD-1` | `runPrdDispatch` 분기 대신 공통 scheduler에 node를 제출하고 기존 `prd_tasks`는 읽기 호환 projection으로만 유지 | Plan과 PRD E2E가 같은 `node_runs`/`node_attempts` DAO, workspace executor, reviewer, integrator를 사용한다. 전용 PRD retry loop 호출이 0건이다 |
| `PRD-3 override provenance` | `EVID-1` | default/project/run 범위의 prompt·workflow override source, component version, content hash, 적용 순서를 snapshot에 기록 | project override를 적용한 run에서 최종 prompt hash까지 이어지는 ordered manifest를 재구성할 수 있다. 같은 snapshot replay는 같은 manifest와 hash를 낸다 |

주요 수정 대상은 `packages/core/src/prd/dispatcher.ts`, `packages/core/src/orchestrator/loop.ts`, `packages/core/src/prd/parse-acceptance.ts`, `packages/beaver-ai/src/api.ts`다. 신규 코드는 `packages/core/src/workflow/adapters/plan.ts`와 `packages/core/src/workflow/adapters/prd.ts`에 둔다. `prd_tasks` 삭제는 기존 ledger 조회 호환이 끝난 뒤 별도 major migration으로 미룬다.

#### 11.5.2 계획과 의존성 feasibility

| PR | 의존성 | 산출물 | 정확한 수용 조건 |
| --- | --- | --- | --- |
| `PLAN-1 capability contract` | 없음 | `file-edit`, `web`, `sandbox`, `custom-tools`, `streaming`과 context/data/credential requirement를 공유 타입으로 정의하고 adapter·model profile에 지원 metadata 추가 | 자유 문자열 capability가 public schema를 통과하지 않는다. built-in profile과 adapter의 capability 불일치는 registry 구성 시 실패한다 |
| `PLAN-2 graph compiler` | `PLAN-1` | task 배열을 안정적인 topological order와 ready set으로 compile하고 typed input/output reference, cycle, missing input, bounded retry/map를 검증 | task 배열을 역순으로 주어도 parent가 통합되기 전 child executor 호출은 0건이다. 동일 입력은 byte-identical IR hash를 만든다 |
| `PLAN-3 policy feasibility` | `DSL-1`, model snapshot | 승인 route와 task requirement를 capability, credential availability, data class, context fit, tool policy에 대조하고 typed exclusion reason 기록 | impossible capability/data policy fixture는 coder 호출 전에 실패한다. route 변경이 필요하면 새 `model-route-approval` 없이는 worker가 시작되지 않는다 |

수정 대상은 `packages/core/src/plan/schema.ts`, `packages/core/src/types/provider.ts`, `packages/core/src/models/schema.ts`, `packages/core/src/orchestrator/handoff.ts`, `packages/core/src/routing/`이다. compiler fixture는 unknown reference, cycle, impossible route, reversed task order, stable hash를 포함한다.

#### 11.5.3 Git isolation과 integration contract

| PR | 의존성 | 산출물 | 정확한 수용 조건 |
| --- | --- | --- | --- |
| `GIT-1 attempt workspace` | `RT-2` | attempt ID에 묶인 worktree/branch/base commit, ownership, cleanup state를 가진 `WorkspaceManager` | Plan·PRD·순차·병렬 fixture가 같은 manager를 사용한다. Beaver 소유가 아닌 dirty path는 cleanup하지 않고 typed conflict를 남긴다 |
| `GIT-2 failure preservation` | `GIT-1`, `EVID-1` | 실패·timeout·abort 시 cleanup 전에 base/head, dirty diff, untracked manifest, artifact hash 보존 | 실패 attempt 100%에서 diff 또는 명시적인 `no-diff` reason을 조회할 수 있다. cleanup 뒤에도 artifact hash가 검증된다 |
| `GIT-3 integration node` | `GIT-1`, `EVID-2` | plan-order merge, conflict checkpoint, merge effect receipt, rollback/cleanup, 통합 뒤 repository verification을 `git-integrate` executor로 통합 | worker 완료 순서가 달라도 merge commit 순서가 같다. conflict 후 kill/replay가 merge commit을 중복하지 않는다. 통합 후 required verification 실패는 run을 성공시키지 않는다 |

주요 대상은 `packages/core/src/agent-runtime/worktree.ts`, 신규 `packages/core/src/workflow/executors/git-integrate.ts`, `packages/core/src/workspace/dao/artifacts.ts`다. 기존 Plan/PRD의 직접 `createWorktree`/`mergeBranchInto` 호출은 adapter 이외의 실행 경로에서 제거한다.

#### 11.5.4 Review evidence와 verification

| PR | 의존성 | 산출물 | 정확한 수용 조건 |
| --- | --- | --- | --- |
| `EVID-1 schema and persistence` | `RT-1` | versioned `EvidenceBundle`: base/head commit·tree hash, changed/out-of-policy path, diff hash, artifact manifest, route/prompt/attempt ID | canonical JSON을 다시 hash하면 저장된 bundle hash와 일치한다. field 누락·artifact 변조 fixture는 validation에 실패한다 |
| `EVID-2 command runner` | `EVID-1`, `PLAN-3` | workflow의 allowlisted verification policy로 lint/typecheck/test/build를 실행하고 command, timeout, exit code, bounded stdout/stderr와 typed skipped reason 기록 | required command가 미설정·timeout·non-zero면 pass가 아니다. stdout/stderr cap과 timeout을 넘겨도 runner와 ledger가 유한하게 종료한다 |
| `EVID-3 evaluator and signature` | `EVID-2`, `GIT-2` | reviewer가 구조화 bundle만 소비하고 missing evidence를 `inconclusive`로 처리. canonical bundle SHA-256과 Ed25519 signing-key ID/signature 저장 | 성공 task 100%에 base/head, diff/artifact, required verification이 있다. allowed-path 위반은 reviewer 호출 전에 실패한다. signature 변경은 export/import에서 검출된다 |

`--always-accept`는 LLM evaluator만 건너뛸 수 있고 deterministic verification은 건너뛰지 못한다. Ed25519 private key material은 DB나 export bundle에 저장하지 않고 key reference만 원장에 둔다. 주요 대상은 `packages/core/src/review/evidence.ts`, `packages/core/src/review/llm-reviewer.ts`, `packages/core/src/prd/reviewer.ts`, 신규 `packages/core/src/verification/{schema,policy,runner}.ts`다.

#### 11.5.5 로그, 실제 resume, recovery

| PR | 의존성 | 산출물 | 정확한 수용 조건 |
| --- | --- | --- | --- |
| `RT-1 runtime persistence` | 없음 | `008_workflow_runtime.sql`: 기존 `runs`를 canonical run으로 유지하며 typed event/checkpoint, workflow version, node attempt/lease, exact invocation snapshot, guard/effect receipt schema 추가 | migration은 fresh DB와 v7 fixture에서 forward-only·idempotent하게 통과하고 event/projection/checkpoint fault test와 legacy 조회가 green이다 |
| `RT-2 durable scheduler` | `RT-1`, `DSL-1` | compare-and-swap lease claim, matching owner+epoch heartbeat, stale writer rejection, transactionally persisted node boundary와 checkpoint wait | live lease takeover는 실패한다. expired lease는 epoch를 올린 한 worker만 회수한다. stale worker의 완료 write는 반영되지 않는다 |
| `RES-1 replay engine` | `PRD-2`, `GIT-3`, `EVID-3` | committed node boundary, pending checkpoint, effect receipt를 읽어 ready set을 재구성. `PAUSED`와 `WAITING_APPROVAL`을 명시적 lifecycle에 추가 | replay가 완료 node를 다시 호출하지 않고 같은 checkpoint ID를 복원한다. `FAILED`, `COMPLETED`, `ABORTED`는 resume할 수 없다 |
| `RES-2 API and CLI` | `RES-1` | `Beaver.resume(runId)`와 scheduler를 실제 foreground에서 재가동하는 canonical `beaver run --resume`; legacy `beaver resume`은 compatibility alias, machine-readable recovery report | CLI 성공은 단순 status 변경이 아니라 새 lease 획득과 scheduler 종료 결과를 포함한다. `RUNNING`과 live owner가 있는 run은 명확한 exit code로 거부한다 |

현재 `state.transition` replay 테스트는 projection 계산만 검증하므로 아래 kill matrix를 별도 fault suite로 추가한다.

| kill 지점 | 재개 계약 | 실패 조건 |
| --- | --- | --- |
| lease 획득 뒤 provider 호출 전 | attempt를 새 owner가 안전하게 실행 | provider invocation 또는 cost row가 두 번 생김 |
| `effect.prepared` commit 뒤 external call 직전 | receipt와 request state를 reconcile한 뒤 effect를 최대 한 번 실행 | reconcile 없이 중복 실행하거나 prepared receipt를 유실 |
| provider 응답 뒤 result commit 전 | request ID/idempotency receipt로 reconcile. upstream이 이를 지원하지 않으면 `uncertain`으로 멈추고 사람 확인 | 확인 없이 provider를 다시 호출하거나 이전 charge를 숨김 |
| worktree edit 뒤 commit 전 | 같은 attempt workspace와 diff를 회수 | 변경 손실 또는 새 branch에서 중복 작업 |
| commit 뒤 receipt commit 전 | branch/tree hash로 기존 commit을 찾아 receipt를 보완 | 같은 tree의 두 번째 commit 생성 |
| merge 시작·충돌 checkpoint 중 | Git state를 검사해 abort/retry/동일 checkpoint로 복원 | merge commit 중복, checkpoint ID 변경, 사용자 변경 삭제 |
| verification 완료 뒤 verdict 전 | 저장된 verification result를 재사용 | lint/test/build 재실행 또는 evidence 누락 pass |
| approval 대기 중 | 동일 prompt·allowed response·checkpoint ID로 대기 | 승인 손실 또는 worker 선행 실행 |
| terminal event+projection 단일 transaction 직전/직후 | 직전이면 둘 다 없고 recovery가 terminal commit만 수행하며, 직후면 둘 다 존재 | event/projection 중 하나만 남거나 terminal executor가 다시 실행됨 |

provider가 upstream idempotency를 제공하지 않는 경계에서는 exactly-once를 주장하지 않는다. 대신 `uncertain`, request metadata, 계산된 tokens/USD를 보존하고 사용자 승인 없이 자동 재호출하지 않는 것이 gate다.

#### 11.5.6 범용 workflow DSL과 공개 SDK

| PR | 의존성 | 산출물 | 정확한 수용 조건 |
| --- | --- | --- | --- |
| `DSL-1 v1 schema/compiler` | `RT-1`, `PLAN-1` | `beaver.ai/v1` JSON/YAML schema, immutable source hash, typed IR, `needs`, input/output binding, policy feasibility | unknown node/input, unbounded cycle/map, impossible policy가 provider 호출 0건으로 실패한다. 같은 source와 policy는 같은 IR hash를 만든다 |
| `DSL-2 core executors` | `RT-2`, `EVID-2` | `llm`, `agent`, `command`, `evaluator`, `approval`, `git-integrate` executor registry | 각 executor가 같은 node-attempt lifecycle, AbortSignal, event envelope, evidence/cost attribution conformance를 통과한다 |
| `DSL-3 control executors` | `DSL-2` | deterministic `condition`, bounded `map-agent`, version-pinned `subworkflow`, retry/compensation metadata | false branch는 비선택 node를 호출하지 않는다. map concurrency와 item 수가 compile-time/runtime 상한을 넘지 않는다. child workflow version이 실행 중 바뀌지 않는다 |
| `DSL-4 built-in workflow and SDK` | `PRD-2`, `RES-2`, `DSL-3` | 기본 PRD-to-verified-change workflow 파일, `start/observe/answer/abort/resume/fork/inspect` SDK, CLI run/inspect/answer/abort | 기본 PRD E2E에 전용 dispatcher 분기가 0개다. SDK consumer fixture가 전체 lifecycle을 수행하고 version upgrade 중에도 시작 시 pin된 workflow/policy를 쓴다 |

신규 파일은 `packages/core/src/workflow/{schema,ir,compiler}.ts`, `packages/core/src/workflow/executors/`, `packages/core/src/scheduler/{scheduler,lease,recovery}.ts`, `packages/beaver-ai/workflows/prd-to-verified-change.yaml`이 중심이다. `packages/core/src/index.ts`, `packages/beaver-ai/src/api.ts`, `packages/cli/src/commands/`에 공개 surface를 연결한다.

#### 11.5.7 Migration과 projection 계획

`008_workflow_runtime.sql`은 다음을 한 transaction으로 추가한다.

- `workflow_definitions`, immutable `workflow_versions`; 기존 `runs`에 execution/workflow/IR/lineage/runtime-version 필드 추가
- `node_runs`, `node_attempts`와 `(node_run_id, ordinal)` unique key
- lease owner, epoch, expiry, heartbeat와 unique idempotency key
- `effect_receipts`의 effect key/type, external ID, payload hash
- effect 전 exact route/prompt/context/harness를 고정하는 core invocation snapshot과 guard decision/approval grant binding
- 기존 `events`의 v1 envelope/correlation field와 checkpoint의 run/node/effect owner, generation, actor, decision field

`009_evidence_provenance.sql`은 다음을 추가한다.

- 기존 `artifacts`에 nullable producer-attempt ID와 retention class를 추가하고 기존 `sha`를 content hash로 검증
- `verification_results`, `review_verdicts`, evidence bundle hash/signature
- ordered prompt component manifest와 project/run override source
- cost row의 workflow/node/attempt attribution과 tokens·계산된 USD 연결

두 migration은 기존 `tasks`, `prd_tasks`, `events`, `checkpoints`, `costs`를 즉시 삭제하지 않는다. dual-read fixture로 이전 run 조회를 보존하되 신규 실행의 source of truth는 workflow/node projection이다. migration fault test는 각 DDL 경계의 강제 종료, 재실행, v7 backup restore, event-to-projection rebuild를 포함한다.

#### 11.5.8 senpi식 prompt transport live dogfood lane (DF-0/DF-1)

이 절은 합성·전달 conformance의 역사적 계약이다. prompt injection 보안과 workflow 품질을 포함한 DF-2~DF-4의 matched corpus, 독립 grader, 통계, provider matrix, release gate는 [객관적 도그푸딩 계획](./beaver-capability-runtime-contracts.md#8-senpi식-프롬프트-도그푸딩-계획)이 규범 문서다.

unit snapshot만으로는 Beaver가 합성한 instruction이 provider별 실제 transport로 전달됐는지 증명할 수 없다. `DOG-1`은 mock이 아닌 로그인된 Claude Code와 Codex CLI를 사용하며, source repository 밖의 disposable Git repository에서 opt-in으로 실행한다. 이 lane은 모델 품질 benchmark가 아니라 prompt composition, routing event, artifact, token/USD 계측의 live wiring gate다.

PR 단위 산출물:

| PR | 의존성 | 산출물 |
| --- | --- | --- |
| `DOG-1 harness` | current prompt composer | `packages/beaver-ai/src/dogfood/senpi-prompt-live.ts`, nonce 기반 trusted component receipt, disposable repo creator, SQLite/event/evidence inspector와 3회 deterministic transport gate |
| `DOG-2 provider matrix` | `DOG-1` | Claude family와 Codex family를 명시적으로 pin한 두 live run, 같은 task와 canary contract, provider별 redacted evidence bundle |
| `DOG-3 model switch` | `DOG-2` | 한 evaluation ID 아래 두 profile의 `prompt.resolved`와 artifact를 비교하고 preset/hash 변경을 검증하는 report |

각 live run은 task text에 정답 nonce를 넣지 않는다. 세 component가 각각 하나의 key/value canary instruction을 제공하고, agent는 `dogfood/result.json` 하나에 세 값을 합쳐야 한다.

1. common core canary가 `core` field와 workspace 밖 쓰기 금지를 지시한다.
2. family preset canary가 family별 `family` field를 지시한다. harness는 production preset을 clone해 ID, matcher, priority, 원문 tuning을 보존한 채 nonce canary만 끝에 붙이고 injectable registry seam으로 전달한다.
3. role canary가 `role` field와 허용 artifact 경로를 지시한다.
4. task prompt는 “주어진 trusted prompt component receipt를 작성하라”만 말하고 canary 값은 반복하지 않는다.

live evidence bundle은 다음 gate를 모두 통과해야 한다.

| Gate | 필요한 증거 | 실패 조건 |
| --- | --- | --- |
| component injection | `dogfood/result.json`의 `core`, `family`, `role` 값이 run nonce와 정확히 일치 | 한 field라도 누락·오염되거나 task prompt에서 값을 복사함 |
| prompt resolution | 각 invocation에 `prompt.resolved`가 하나 이상 있고 expected `promptPresetId`, profile, role, SHA-256가 있음 | preset ID가 family와 다르거나 hash가 비어 있음 |
| model switch | 같은 common/role/task에서 Claude와 Codex의 preset ID와 final prompt hash가 서로 다름 | model만 바뀌고 preset/hash가 같거나 `prompt.changed` 비교 report가 없음 |
| artifact behavior | 허용된 `dogfood/result.json`만 변경되고 content hash, base/head, diff hash가 bundle과 일치 | 추가 파일, source repo 변경, hash 불일치, artifact 미기록 |
| token/USD accounting | 각 실제 provider call에 input/output token과 계산된 USD row가 있고 run 합계가 call 합계와 일치 | token row 누락, 음수 값, 합계 불일치 |
| disposable isolation | repo path가 Beaver source와 worktree 밖의 OS temp dir이고 시작/종료 source `git status --porcelain`가 byte-identical | source 변경, temp repo 잔존, credential·raw secret가 bundle에 포함됨 |

`pnpm dogfood:prompt`는 mock transport를 쓰는 3회 deterministic gate이며 기본 `pnpm check`에도 포함된다. 실제 provider 호출은 `pnpm dogfood:prompt:live -- --providers claude-code,codex --trials 3 --evidence-dir <outside-source>`로 opt-in한다. 시작 전에 두 CLI의 설치 상태를 확인하고 호출·인증 실패는 pass가 아닌 실패 report로 처리한다. 완료 뒤 disposable repo는 삭제하고 redacted bundle만 지정한 source 밖 evidence directory 또는 수동 CI artifact에 보존한다. raw prompt와 credential은 보존하지 않되 ordered component ID/version/hash, final prompt hash, event, artifact, tokens/USD는 보존한다.

2026-07-11 기준 초기 근거는 deterministic `pass^3`와 Claude Code·Codex 각각 live `pass@1`이다. 두 live run은 서로 다른 preset·prompt hash를 만들고 분리된 core/family/role receipt, base/head/diff hash, source 상태 불변, 승인 선행, worktree cleanup, run/call tokens·USD 대조를 통과했다. pre-fix Codex 시도에서 발견한 ignored `.beaver/` staging 결함도 수정하고 회귀 테스트를 추가했다. 상세 수치와 한계는 [`docs/evals/senpi-prompt-dogfood-2026-07-11.md`](../evals/senpi-prompt-dogfood-2026-07-11.md)에 기록한다. exact profile별 live `pass^3`는 아직 승격 gate에 남는다.

상태 승격 gate:

- `Model-specific prompts`의 현재 unit-tested claim은 유지하되, live dogfood report가 없으면 provider별 prompt 전달을 release evidence로 주장하지 않는다.
- Git isolation, Review evidence, Resume는 각 절의 fault/evidence gate와 `DOG-1` disposable-isolation gate를 모두 통과해야 `사용 가능`으로 승격한다.
- General-purpose workflow DSL은 기본 PRD workflow dogfood, invalid-policy preflight, 전체 kill matrix, pinned-version replay가 모두 green일 때만 `사용 가능`으로 승격한다.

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

규범 순서와 단계별 이유·성공 기준은 [기능 명세·런타임 종료 계약의 권장 개발 순서](./beaver-capability-runtime-contracts.md#7-권장-개발-순서)를 따른다. 요약하면 다음과 같다.

1. 현재 CLI·DB·DF-0 동작을 characterization test로 고정한다.
2. typed event, projection transaction, checkpoint 원자성을 먼저 닫는다.
3. Plan·PRD를 변환할 immutable workflow IR compiler를 만든다.
4. node attempt, epoch lease, exact invocation snapshot, guard decision, effect receipt를 영속화한다.
5. Plan·PRD executor와 Git WorkspaceManager를 하나로 수렴한다.
6. deterministic verification, EvidenceBundle, review verdict를 연결한다.
7. catalog/eval/alias와 usage provenance를 exact invocation chain에 보강한다.
8. provider guard adapter와 lifecycle follower 위에 최소 terminal surface를 올린다.
9. 실제 resume·abort·replay를 닫은 뒤 fork·compare·explain을 연다.
10. 독립 eval harness와 객관적 senpi A/B/C/D dogfood를 model certification에 연결한다.
11. 이 gate를 통과한 뒤 design partner beta로 실제 outcome을 검증한다.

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
