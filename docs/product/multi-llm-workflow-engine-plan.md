# Beaver 멀티 LLM 워크플로우 엔진 제품·개선 계획

> - 기준일: 2026-07-13
> - Beaver 기준: `codex/runtime-contract-implementation@120db22142076d7a42fd95385918dc39a912bc09`
> - senpi 참고 기준: `f56c24c08666abfcda94118e4381350d2f89dcaa`
> - 문서 성격: 제품 계약과 구현 로드맵. 별도 표시가 없는 미래 항목은 현재 기능을 뜻하지 않는다.
> - 일정 가정: 시니어 엔지니어 2명이 전담한다는 가정이며 production executor 통합 spike 뒤 다시 산정한다.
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

| 속성          | 목표                                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------------------------- |
| 팀 규모       | 개발자 5–50명                                                                                                  |
| 현재 행동     | Claude Code, Codex, Gemini, OpenRouter, 로컬 모델 중 2개 이상을 업무에 사용                                    |
| 개발 방식     | Git 기반이며 lint, test, build, review 명령이 반복 가능                                                        |
| 핵심 문제     | 모델 선택이 사람의 감에 의존하고 실행을 재현하기 어려우며 agent summary를 그대로 믿고 비용이 공급자별로 흩어짐 |
| 보안 요구     | 소스가 개발자 장비 또는 팀 통제 runner에 남아야 함                                                             |
| 구매자        | Head of Engineering, Engineering Manager, Developer Productivity 책임자                                        |
| 주 사용자     | Staff engineer, tech lead, AI 활용도가 높은 product engineer                                                   |
| 내부 champion | prompt, agent script, CI 자동화를 이미 관리하는 엔지니어                                                       |
| 핵심 JTBD     | 범위가 정해진 이슈나 PRD를 최소 감독으로 검증된 branch 수준의 변경으로 전환                                    |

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

상태 표기는 `기반 구현`, `부분 구현`, `미구현`으로 구분한다. `기반 구현`은 해당 계약의 핵심 primitive와 테스트가 존재한다는 뜻이며, legacy 제품 경로까지 통합되었다는 뜻은 아니다.

| capability                   | 상태      | 현재 구현과 정확한 위치                                                                                                                                                                                                                                                                                                                                                          | 닫아야 할 경계                                                                                                                                 |
| ---------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| typed workflow와 persistence | 기반 구현 | `packages/core/src/workflow/compiler.ts::compileWorkflowV1()`, `packages/core/src/workflow/adapters/plan.ts::compilePlanWorkflowV1()`, `packages/core/src/workflow/adapters/prd.ts::compilePrdWorkflowV1()`, `packages/core/src/workflow/persist.ts::persistCompiledWorkflowRun()`이 immutable source/policy/IR hash와 topological order를 만든다                                | legacy `runOrchestrator()`와 `dispatchPrdTasks()`가 adapter 결과를 v1 커널로 실행하도록 전환                                                   |
| event와 terminal invariant   | 기반 구현 | `packages/core/src/events/append.ts::appendWorkflowEvent()`, `packages/core/src/events/projection.ts::projectWorkflowEvents()`, `packages/core/src/workspace/migrations/012_terminal_event_guard.sql`이 typed event/projection과 run당 단일·최종 terminal event를 강제한다                                                                                                       | legacy event와 v1 projection의 장기 호환·rebuild 운영 절차                                                                                     |
| lease·scheduler·recovery     | 기반 구현 | `packages/core/src/runtime/lease.ts::{claimRunLease,claimAttemptLease}()`, `packages/core/src/scheduler/durable-scheduler.ts::runSchedulerTick()`, `packages/core/src/scheduler/coordinator.ts::coordinateDurableRun()`, `packages/core/src/scheduler/recovery.ts::{classifyResumeMode,acquireRecoveryLease,replayCheck}()`가 fencing, ready set, 재개를 제공한다                | 외부 부작용의 `UNCERTAIN` disposition reconciler와 장기 실행 heartbeat 운영화                                                                  |
| cancellation                 | 기반 구현 | `packages/core/src/scheduler/recovery.ts::{requestCancellation,convergeCancellationSettlement,finalizeCancellationRecovery}()`가 안전하게 증명된 무부작용 경계만 `ABORTED`로 수렴시키고 모호한 invocation/effect는 `UNCERTAIN`로 보존한다                                                                                                                                        | provider·tool별 외부 resource 종료 증명과 effect-disposition 처리                                                                              |
| fork                         | 기반 구현 | `packages/core/src/scheduler/fork.ts::{forkWorkflowRun,assertForkReusedNodeProof}()`가 증거가 있는 선행 node만 재사용하고 lineage를 migration 011에 고정한다                                                                                                                                                                                                                     | parent/child 결과·비용·evidence를 비교하는 compare surface                                                                                     |
| guard·effect·workspace       | 부분 구현 | `packages/core/src/runtime/guard-effects.ts::{GuardRegistry,prepareEffect,dispatchPreparedEffect}`와 `packages/core/src/agent-runtime/workspace-manager.ts`가 authority, receipt, attempt workspace primitive를 제공한다                                                                                                                                                         | production executor가 모든 provider·command·Git·network effect를 이 경계로만 통과하도록 연결                                                   |
| evidence와 usage provenance  | 기반 구현 | `packages/core/src/verification/evidence-bundle.ts::{createEvidenceBundle,verifyEvidenceBundle}()`, `packages/core/src/verification/evidence-ledger.ts::commitAttemptEvidence()`, `packages/core/src/runtime/usage.ts::completeProviderInvocationUsage()`가 proof-bearing completion과 authoritative/estimated token·USD provenance를 표현한다                                   | 실제 command/provider/Git executor가 완전한 bundle을 수집하고 signed export를 생성                                                             |
| provider hook attestation    | 부분 구현 | `packages/core/src/runtime/hook-attestation.ts::{issueProviderHookSession,issueProviderHookNonce,consumeProviderHookNonce}()`와 `packages/cli/src/commands/internal-hook.ts::runInternalHook()`이 token/nonce digest, process/workspace identity, native payload validator를 검증한다                                                                                            | production provider runner가 exact hook manifest를 invocation snapshot에 pin하고 훅을 설치·회수                                                |
| headless v1                  | 기반 구현 | `packages/beaver-ai/src/runtime.ts::BeaverRuntimeV1`이 `compile`, `start`, `resume`, `observe`, `inspect`, `answer`, `requestAbort`, `fork`를 durable kernel에 직접 연결한다                                                                                                                                                                                                     | concrete `llm/agent/command/evaluator/approval/git-integrate` executor factory와 artifact retrieval·compare                                    |
| 터미널 표면                  | 부분 구현 | `packages/cli/src/commands/index.ts::PUBLIC_COMMANDS`는 `init`, `run`, `inspect`, `answer`, `abort`, `eval` 6개뿐이다. `INTERNAL_COMMANDS.__hook`은 help에 없는 transport이며 기존 명령은 숨은 compatibility alias다                                                                                                                                                             | `packages/cli/src/commands/run.ts::runRun()`은 아직 legacy `Beaver.run()` 경로다. v1 headless start/resume/fork를 얇은 hook-driven CLI로 연결  |
| 모델 추천·prompt             | 부분 구현 | legacy `packages/beaver-ai/src/api.ts` 경로에 프론티어 우선 오케스트레이터 추천, 역할별 추천·승인, senpi식 prompt 합성이 있다. v1 `packages/core/src/runtime/invocation.ts::prepareProviderInvocation()`은 route/prompt/context/harness와 hook digest snapshot 계약을 가진다                                                                                                     | 추천·승인과 provider adapter를 v1 exact invocation chain에 연결하고 provider 훅 pin/install 구현                                               |
| token·USD                    | 기반 구현 | legacy `packages/core/src/cost/manager.ts::CostLedger`는 provider/model/token/USD를 기록한다. v1 `packages/core/src/runtime/usage.ts::completeProviderInvocationUsage()`만 invocation, rate snapshot, usage-authority provenance까지 고정한다                                                                                                                                    | legacy adapter를 v1 usage receipt로 수렴하고 provider-native request ID/rate snapshot coverage 확대. 이 값은 관측 정보일 뿐 실행 제어가 아니다 |
| objective eval               | 기반 구현 | `packages/beaver-ai/src/evals/runner.ts::runBoundedTarget()`, `packages/beaver-ai/src/evals/artifacts.ts::writeSafeArtifact()`, `packages/beaver-ai/src/evals/execute.ts::runDeterministicSuite()`와 `packages/cli/src/commands/eval.ts::runEval()`이 별도 process, sealed evaluator, bounded stream, POSIX timeout·process-group reap, metadata-only digest artifact를 검증한다 | Windows DF-4 gate, adversarial target, private holdout, live provider/model matrix, container isolation, signed report는 아직 지원하지 않음    |

### 4.1 이번 전환에서 완료된 신뢰 기반

- migration 008–012와 runtime v1 테스트가 workflow/version/node/attempt, invocation/effect/evidence/usage, hook, fork, terminal invariant를 영속 계약으로 고정한다.
- `compileWorkflowV1()`은 unknown node/input, cycle, bound·policy 위반을 provider 호출과 DB write 전에 거부하고 같은 입력에서 같은 hash를 만든다.
- `runSchedulerTick()`과 `coordinateDurableRun()`은 pinned IR의 ready node를 attempt lease로 실행하고, 검증된 evidence가 있어야 성공을 commit한다.
- `classifyResumeMode()`는 normal, cancel-recovery, uncertainty-reconcile를 저장 상태로 분류한다. normal/cancel recovery는 구현되었고 uncertainty reconciliation은 명시적 unsupported다.
- `forkWorkflowRun()`은 완료·증거·artifact proof가 있는 경계만 재사용하며 자식 실행 lineage를 불변으로 기록한다.
- `BeaverRuntimeV1`은 legacy `Beaver.run()`과 PRD dispatcher를 호출하지 않는 durable headless 진입점이다.
- CLI는 6개 공개 명령과 한 개의 숨은 훅 transport로 축소되었다. 조회는 read-only이고 **runtime-v1** `answer`/`abort`는 local TTY actor와 CAS를 사용하며 직접 terminal 상태를 쓰지 않는다. legacy `answer` compatibility path에는 actor attestation이 없다.
- token과 계산된 USD는 항상 관측·감사 정보다. migration `007_remove_budget_columns.sql`이 spend-limit 열을 제거했고 budget cap, 비용 경고, 비용 기반 자동 정지 계약은 없다.
- deterministic eval foundation은 평가자 정보를 child process에 전달하지 않고, ambient HOME/TMP를 격리하며, stdout/stderr를 digest-only artifact로 제한하고, timeout 때 process group을 TERM→KILL→reap한다.

### 4.2 남은 높은 위험의 gap

#### P0 — 실제 제품 실행이 v1 커널을 우회함

`packages/cli/src/commands/run.ts::runRun()`은 아직 `packages/beaver-ai/src/api.ts::Beaver.run()`을 호출하고, 그 아래 `packages/core/src/orchestrator/loop.ts::runOrchestrator()`와 `packages/core/src/prd/dispatcher.ts::dispatchPrdTasks()`가 별도 lifecycle을 소유한다. 따라서 v1 lease, exact invocation, effect receipt, evidence-only completion, recovery invariant가 실제 기본 CLI 실행 전체에 적용된다고 주장할 수 없다.

#### P0 — concrete executor와 외부 effect 수렴이 없음

`createExecutorRegistry()`는 정확히 여섯 core kind의 주입 계약만 제공한다. production `llm`, `agent`, `command`, `evaluator`, `approval`, `git-integrate` factory가 없고 기존 provider/Git 실행은 `prepareEffect()`/`dispatchPreparedEffect()`와 evidence committer를 공통으로 통과하지 않는다. 이 경계가 닫히기 전에는 crash-safe code delivery를 제품 claim으로 승격하지 않는다.

#### P0 — hook authority가 provider launch에 연결되지 않음

hook session/nonce와 숨은 `__hook tool-guard`는 구현됐지만 provider runner가 exact manifest digest를 invocation snapshot에 pin하고 훅을 설치·회수하지 않는다. 현재 내부 훅은 이 authority가 없으면 의도적으로 fail closed한다.

#### P0 — `UNCERTAIN`의 사람·증거 기반 처분이 없음

`classifyResumeMode()`는 불확실 실행을 구분하고 cancellation은 모호한 invocation/effect를 보존하지만, `effect-disposition` checkpoint를 증거에 따라 `applied | not-applied | compensated`로 닫는 reconciler는 없다. `BeaverRuntimeV1.resume()`과 `.answer()`도 이 경계를 typed unsupported로 반환한다.

#### P1 — fork compare와 배포 가능한 평가 증거가 없음

fork lineage는 있지만 parent/child의 artifact, verification, token·USD, latency를 같은 subject로 비교하는 기능은 없다. 현재 DF-0/DF-4는 deterministic runner-boundary fixture일 뿐 prompt-injection 방어, 실제 모델 품질, security certification의 증거가 아니다. private holdout, live provider matrix, adversarial target isolation, signed export가 남아 있다.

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

| 계층            | 소유 책임                                                                  | 소유하지 않는 책임            |
| --------------- | -------------------------------------------------------------------------- | ----------------------------- |
| Terminal CLI    | 입력, stream rendering, 대화형 checkpoint, script-friendly JSON/exit code  | workflow 상태의 진실          |
| Headless SDK    | start, observe, approve, cancel, resume, query, artifact retrieval         | provider별 protocol 세부      |
| Compiler        | schema validation, cycle/needs 검사, type binding, policy feasibility      | 실행 중 LLM 판단              |
| Scheduler       | node lifecycle, lease, retry, fallback trigger, pause/resume, compensation | 모델별 prompt 문구            |
| Model advisor   | 카탈로그에 한정된 오케스트레이터·역할별 추천과 근거                        | 추천 승인 또는 실행 상태 전이 |
| Router          | 승인된 추천, eligibility, deterministic selection/fallback explanation     | 실제 provider transport       |
| Prompt composer | 불변 정책과 ordered component 합성, token estimate, hash                   | 정책 또는 승인 우회           |
| Adapter         | provider request/stream/usage/error translation                            | 제품 routing과 정책 결정      |
| Tool executor   | filesystem/process/network effect와 policy decision                        | 모델 선택                     |
| Workspace       | worktree, commit, integration, cleanup, artifact boundary                  | review verdict                |
| Event ledger    | append-only audit와 projection rebuild 근거                                | 외부 side effect 자체         |

## 6. 워크플로우 정의 v1

외부 DSL은 실행 전 versioned typed IR로 compile한다. 알 수 없는 node type, 누락 input, 명시적 loop construct 없는 cycle, 불가능한 model capability는 실제 작업용 provider 호출 전에 실패한다.

```yaml
apiVersion: beaver.ai/v1
kind: Workflow
metadata:
  name: prd-to-verified-change
spec:
  inputs:
    goal:
      type: string
      required: true
  policy:
    maxParallel: 3
    dataClass: source-code
    approval: medium-risk-and-above
  nodes:
    plan:
      kind: llm
      role: planner
      prompt: Produce a typed implementation plan.
      inputs:
        goal:
          type: string
          binding:
            kind: workflow-input
            input: goal
      outputs:
        plan:
          type: plan
          required: true
    approve-plan:
      kind: approval
      needs: [plan]
      checkpointKind: plan-approval
      prompt: Approve the compiled implementation plan.
      allowedResponses: [approve, reject]
    code:
      kind: agent
      role: coder
      prompt: Implement the approved plan in the assigned workspace.
      needs: [plan, approve-plan]
      inputs:
        plan:
          type: plan
          binding:
            kind: node-output
            nodeKey: plan
            output: plan
      outputs:
        artifact:
          type: artifact
          required: true
      isolation: git-worktree
      obligations:
        - kind: command
          obligationId: project-tests
          commandPolicyId: project-verify
          expectedExitCode: 0
    verify:
      kind: command
      needs: [code]
      commandPolicyId: project-verify
    review:
      kind: evaluator
      role: reviewer
      prompt: Review the change and its evidence bundle.
      needs: [code, verify]
    integrate:
      kind: git-integrate
      strategy: merge
      needs: [review]
    final-approval:
      kind: approval
      needs: [integrate]
      checkpointKind: final-review
      prompt: Approve the integrated verified change.
      allowedResponses: [approve, reject]
```

이 source가 compile되려면 pinned compile-policy snapshot이 `project-verify` command policy와 위 여섯 node kind를 허용해야 한다. 예시는 현재 `WorkflowSourceV1Schema`의 strict field 이름만 사용하며, 아직 실행되지 않는 structural kind를 제품 경로인 것처럼 섞지 않는다.

### 6.1 v1 node type

| type            | 계약                                                                              |
| --------------- | --------------------------------------------------------------------------------- |
| `llm`           | 한 번의 구조화 호출, schema validation, 제한된 repair                             |
| `agent`         | scoped workspace 안의 multi-turn tool loop, 시간·도구 제한, 호출별 토큰·비용 계산 |
| `command`       | 정책이 허용한 결정적 명령, stdout/stderr/exit code artifact                       |
| `evaluator`     | producer와 분리된 evidence-based pass/fail/inconclusive                           |
| `approval`      | approve, edit, reject, comment를 지원하는 내구성 interrupt                        |
| `condition`     | typed state에 대한 결정적 식; LLM 불필요                                          |
| `map-agent`     | typed collection의 bounded fan-out, per-item isolation과 join policy              |
| `subworkflow`   | version pin된 다른 workflow 호출                                                  |
| `git-integrate` | ordered merge, conflict checkpoint, rollback/cleanup, final diff artifact         |

v1 loop는 임의 graph cycle이 아니라 상한이 있는 retry/evaluator construct로 표현한다.

현재 schema/compiler는 위 9개 kind를 검증·고정하지만 durable scheduler와 `createExecutorRegistry()`가 실행하는 core kind는 `llm`, `agent`, `approval`, `command`, `evaluator`, `git-integrate` 6개뿐이다. `condition`, `map-agent`, `subworkflow`는 현재 compile/persist-only foundation이며 그대로 실행하면 `SCHEDULER_NODE_KIND_UNSUPPORTED`로 fail closed한다. 공개 workflow에 열기 전 compiler가 이 셋을 결정적인 core DAG로 lowering하거나, 별도 runtime contract·lease·evidence 규칙과 함께 executor registry를 확장해야 한다. 그 전까지 “v1 실행 지원” claim은 core 6개로 제한한다.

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

Provider는 transport와 credential boundary다. Model은 capability, context, price, prompt family를 가진 실행 후보다. 현재 legacy registry는 Claude Code와 Codex의 provider/model/family/profile/preset identity를 제공한다. 아래 확장 profile은 후속 eligibility와 catalog snapshot을 위한 목표 계약이다.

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

legacy 승인 경로의 router는 invocation과 task retry마다 후보 selector 하나를 다음 순서로 resolve한다. 이 순서는 아직 runtime v1 production executor에 연결되지 않았다.

1. exact model/profile selector (`--model`, `--profile`, `--provider` + `--model`, 또는 동등한 headless request)
2. 역할에 대해 승인된 recommendation
3. task의 `providerHint`와 `modelHint`
4. role route
5. registry global default

selector를 field 단위로 섞지 않는다. 승인된 역할 라우트는 task hint보다 우선한다. 높은 우선순위 selector가 유효하지 않으면 낮은 단계로 fallback하지 않고 `ModelRoutingError`로 닫힌다. 결과는 role, task, source, profile, provider, model, prompt preset과 함께 `model.route.selected`에 저장된다.

provider-only selector는 recommendation 후보 집합만 제한하고 승인된 역할별 profile을 provider default로 덮어쓰지 않는다. 복구 가능한 실패는 마지막 실제 invocation provider의 반대편으로 한 번만 새 run을 만들며, 새 run도 recommendation과 approval을 다시 거친다.

현재 registry fallback은 coder가 `codex/default`, planner/reviewer/tester/integrator/summarizer가 `claude-code/sonnet-4.6`이다. 정상 실행에서는 승인된 추천이 이 fallback보다 먼저 적용된다.

### 7.4 목표 eligibility와 추천 평가

다음 확장은 selector resolution 앞에 eligibility와 score policy를 추가하는 것이다.

1. 실행 시작 시 model catalog와 routing policy version을 snapshot으로 pin한다.
2. credential, enabled, modality, tools, structured output, context fit, data class, quality floor로 후보를 거른다.
3. 추천 모델은 correctness, task fit, observed reliability, tool capability, prompt fit을 중심으로 설명하고 예상 토큰·비용은 관측 정보로 함께 제시한다.
4. 후보 목록, 추천 근거, 제외 이유, 승인 응답을 route decision에 기록한다.
5. rate limit, capacity, transient transport error처럼 허용된 사유만 다음 eligible model로 이동한다.

입력 오류, policy denial, deterministic tool failure, 검증 실패, 잘못된 코드는 provider fallback으로 숨기지 않는다.

### 7.5 역할별 목표 편향

| role              | 기본 편향                                                          |
| ----------------- | ------------------------------------------------------------------ |
| refiner/planner   | structured output, long context, 낮은 schema failure               |
| coder             | tool reliability, repository task success, patch discipline        |
| reviewer          | coder와 다른 model family, evidence comprehension, 낮은 false pass |
| summarizer        | 사실 입력이 고정된 뒤 낮은 비용과 latency                          |
| classifier/router | 결정적 rule 또는 빠르고 저렴한 structured output                   |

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

- legacy provider 경로에서는 `BEAVER_IMMUTABLE_POLICY_ENVELOPE`가 승인과 workspace 경계를 교체 불가능한 첫 component로 적용되고, `BEAVER_COMMON_CORE_PROMPT`는 교체 가능한 실행 core를 제공한다.
- `PromptPresetRegistry`는 profile metadata와 model family/model matcher로 preset을 resolve하고 동률 최고 우선순위는 fail closed한다.
- Claude, Codex, GPT family의 얇은 `tuningSection` preset이 있으며 예외 모델을 위한 `corePrompt` contract도 지원한다.
- planner, coder, reviewer, tester, integrator, summarizer role prompt를 공통 core와 model tuning 뒤에 합성한다.
- legacy invocation과 task retry마다 active route를 다시 resolve하고 prompt를 다시 합성한다.
- `prompt.resolved`에 role/task, profile, preset, core override 여부, 원문 없는 ordered component ID/version/source/hash manifest, provider 전달 방식, hash scope, 최종 Beaver 합성 SHA-256을 저장한다.
- runtime v1의 `prepareProviderInvocation()`은 route/prompt/context/harness manifest와 선택적 hook manifest digest를 exact invocation snapshot에 고정한다. 다만 production provider runner가 이 snapshot에서 hook을 설치하는 연결은 아직 없다.

현재 구현은 legacy 경로의 prompt hash·구성 순서·선택 근거와 v1 exact snapshot schema를 감사할 수 있는 foundation이다. 두 경로가 아직 하나의 provider launch로 수렴하지 않았으므로 durable v1 prompt delivery를 완료했다고 보지 않는다. 전체 prompt 본문 또는 암호화 blob, token estimate, project/org override까지 저장하는 snapshot system도 아직 아니다. Claude Code는 Beaver 문자열을 native system prompt에 append하고 Codex는 task 앞 user instruction으로 prefix하므로, 저장된 hash는 공급자의 숨겨진 전체 system prompt가 아니라 `beaver-composed-instruction` 범위다.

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

legacy provider 경로에서는 `MeteredProviderAdapter`와 `CostLedger`가 stream/result usage, rate table, 입력·출력 token, 계산된 USD, run/task 누계를 기록한다. runtime v1에서는 `completeProviderInvocationUsage()`가 exact invocation에 authoritative/estimated authority, collection method, provider request ID, rate manifest, token과 USD receipt를 연결하고 `planProviderCompletionRecovery()`가 crash 경계를 분류한다.

남은 핵심은 concrete v1 provider executor가 이 contract를 실제 모든 호출에 적용하고 catalog/rate snapshot coverage를 확대하는 것이다. usage가 없으면 0으로 간주하지 않고 unknown 또는 명시적 estimate로 남긴다. token과 USD는 관측·설명·비교를 위한 정보이며 budget cap, 경고, 자동 정지 또는 실행 거부 조건으로 사용하지 않는다.

필수 지표는 run/node/role/model별 spend, estimate error, fallback 추가 비용, cache 효과, accepted task cost다.

### 9.2 검증 evidence bundle

legacy reviewer는 bounded actual Git diff를 입력으로 받고 diff가 없거나 verdict parsing/transport가 실패하면 pass하지 않는다. runtime v1의 `createEvidenceBundle()`/`verifyEvidenceBundle()`과 `commitAttemptEvidence()`는 아래 subject와 proof를 schema 및 ledger로 표현하고, scheduler는 통과 evidence 없이는 성공을 commit하지 않는다.

- base/head commit과 tree hash
- unified diff 또는 artifact delta
- 허용 경계 밖 변경 목록
- 실행한 command, exit code, bounded stdout/stderr
- lint, typecheck, test, build, manual smoke 결과
- 생략한 검증과 typed reason
- provider/tool error
- 생산된 artifact와 content hash

아직 production command/Git/provider executor가 이 bundle을 실제로 수집하지 않는다. 연결이 끝나면 reviewer 입력에는 acceptance criterion과 evidence bundle이 함께 들어가며 malformed verdict, evidence 누락, reviewer transport failure는 `inconclusive`이고 pass가 아니다. 정책이 retry, 다른 reviewer, human checkpoint 중 하나를 결정한다.

### 9.3 작업 격리와 통합

legacy Plan과 PRD 경로는 task별 worktree, 실제 diff review, 성공 변경 auto-commit·merge primitive를 사용한다. runtime v1에는 attempt workspace lifecycle, guard/effect receipt, evidence subject 계약이 별도로 구현되어 있다. 그러나 legacy `runOrchestrator()`/`dispatchPrdTasks()`가 이 v1 lifecycle을 사용하지 않으므로 둘을 하나의 내구성 경로로 보지 않는다.

남은 계약:

- PRD와 Plan의 분리된 scheduler/task-attempt/integration lifecycle을 공통 engine으로 수렴한다.
- 실패 attempt와 dirty worktree를 강제 cleanup하기 전에 artifact와 diff evidence를 보존한다.
- allowed path 밖 변경을 review 전 policy failure로 만든다.
- 통합 뒤 전체 저장소 verification을 자동 실행한다.

### 9.4 terminal contract

터미널은 별도 상태 머신이 아니라 headless runtime을 호출하고 원장 projection을 출력하는 가장 얇은 훅 표면이다.

| 공개 명령 | 목표 contract                                                                         | 현재 경계                                                             |
| --------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `init`    | root identity와 migration 초기화                                                      | 공개 표면 구현                                                        |
| `run`     | 새 v1 workflow 시작 또는 `--resume`/`--fork`를 headless API에 전달하고 event를 render | 현재는 legacy `Beaver.run()` 사용; v1 연결 필요                       |
| `inspect` | SQLite read-only/query-only projection 조회                                           | v1 read-only 구현                                                     |
| `answer`  | 표시된 generation/payload digest와 local TTY actor로 checkpoint CAS                   | v1 mutation fence 구현; effect-disposition은 미지원                   |
| `abort`   | cancellation request를 먼저 영속화하고 coordinator/provider에 signal                  | 직접 `ABORTED` write를 제거했으며 안전한 settlement만 terminal로 수렴 |
| `eval`    | 격리된 deterministic suite를 실행하고 metadata-safe report digest 출력                | DF-0 `boundary`, DF-4 `boundary-recovery`만 구현                      |

`PUBLIC_COMMANDS` 밖 transport는 `INTERNAL_COMMANDS`의 `__hook` 하나뿐이며 help에 노출하지 않는다. `__hook tool-guard`는 stdin의 run/node/effect identity를 신뢰하지 않고 token-backed session과 one-time nonce, parent PID/start time, canonical workspace, native payload schema를 검증한다. provider invocation이 manifest를 pin하지 않은 상태에서는 fail closed한다. 과거 `status`, `logs`, `costs`, `models`, `resume` 등은 숨은 compatibility alias이며 새 제품 계약이 아니다.

## 10. persistence와 event schema

runtime v1의 run/node/checkpoint/effect foundation은 typed `events`를 append-only 사실로 두고 projection과 같은 transaction에서 갱신한다. invocation RUNNING/completion, route/prompt/usage lifecycle은 아직 모두 typed event로 표현되지 않으므로 runtime 전체가 단일 event writer로 닫혔다고 주장하지 않는다. 현재 migration은 012까지이며 번호와 책임은 다음과 같다.

| migration                       | 현재 책임                                                                                                        |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `007_remove_budget_columns.sql` | run/task/agent의 budget 열 제거; token·USD 관측은 유지                                                           |
| `008_workflow_runtime.sql`      | workflow definition/version, v1 run identity, node/attempt, lease, checkpoint, guard/effect, invocation snapshot |
| `009_evidence_provenance.sql`   | catalog/route/prompt snapshot, artifact·verification·review provenance, invocation usage와 cost receipt          |
| `010_hook_runtime.sql`          | hook manifest/session/nonce/call attestation과 provider session deadline                                         |
| `011_fork_lineage.sql`          | immutable fork request와 proof-bearing reused-node lineage                                                       |
| `012_terminal_event_guard.sql`  | run당 terminal event 하나와 terminal 이후 event 금지를 DB에서 강제                                               |

`appendWorkflowEvent()`와 projection transaction이 적용된 경계는 source of truth를 공유하고, `replayCheck()`가 run/node/attempt/checkpoint/invocation/effect의 불일치를 보고한다. terminal 수렴 때 run lease를 해제하는 책임은 migration 012가 아니라 coordinator/recovery projection에 있다. migration은 forward-only이며 기존 001–007을 수정하지 않는다. 새 schema가 있다는 사실만으로 legacy 실행 경로나 아직 event-backed가 아닌 lifecycle이 v1 contract를 충족하는 것은 아니다.

## 11. 단계별 로드맵

로드맵은 이미 구현된 primitive를 다시 계획으로 쓰지 않고, 그 primitive가 실제 제품 경로를 지배하도록 만드는 순서로 관리한다.

| 단계                | 현재 상태 | 범위                                                                                                                                                                   | 단계 종료 조건                                                                                  |
| ------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Foundation          | 구현됨    | typed IR/event/projection, lease, scheduler, normal/cancel recovery, fork lineage, evidence/usage/hook schema, headless v1, 6-command CLI, deterministic eval boundary | 현재 regression suite와 migration 001–012가 green이고 legacy claim과 v1 claim이 문서에서 분리됨 |
| Product convergence | 다음 P0   | concrete executor, provider hook launch, built-in workflow, legacy Plan/PRD cutover, public `run`의 v1 연결                                                            | 기본 CLI workflow의 모든 node가 v1 attempt/effect/evidence lifecycle만 사용                     |
| Uncertainty closure | P0        | external effect disposition, provider/tool reconciliation, cancellation convergence 운영화                                                                             | crash matrix에서 모호한 effect를 자동 재호출하지 않고 증거 또는 사람 결정으로 terminal 수렴     |
| Compare and eval    | P1        | fork compare, signed export, private holdout, adversarial/live provider matrix                                                                                         | 재현 가능한 paired report와 독립 grader가 release gate를 산출                                   |
| Design-partner beta | 이후      | 운영 지표, team runner, policy/secret/retention                                                                                                                        | Primary ICP 팀의 실제 저장소 outcome과 resume/evidence SLO 충족                                 |

### 11.1 현재 HEAD에 닫힌 기반

- `compileWorkflowV1()`과 Plan/PRD adapter가 immutable source, policy snapshot, IR, stable topological order를 만든다.
- `persistCompiledWorkflowRun()`, `runSchedulerTick()`, `coordinateDurableRun()`이 pinned workflow를 lease-fenced attempt로 실행한다.
- `classifyResumeMode()`, `acquireRecoveryLease()`, `convergeCancellationSettlement()`, `replayCheck()`가 normal/cancel recovery와 불일치 검사를 제공한다.
- `forkWorkflowRun()`은 proof-bearing reuse만 허용하고 migration 011에 lineage를 기록한다.
- `BeaverRuntimeV1`은 legacy dispatcher를 우회한 headless start/resume/observe/inspect/answer/requestAbort/fork surface다.
- `PUBLIC_COMMANDS`는 `init`, `run`, `inspect`, `answer`, `abort`, `eval`만 노출하고 `INTERNAL_COMMANDS`는 `__hook`만 가진다.
- `runDeterministicSuite()`는 DF-0/DF-4 runner-boundary fixture와 metadata-safe artifact를 만든다.

### 11.2 권장 개발 순서

| 순서 | 작업                                                    | 이 순서인 이유                                                                                                                                                                     | 성공 기준                                                                                                                                                                                                                                                                                                                                                                 |
| ---: | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    1 | production executor factory                             | scheduler는 정확히 여섯 kind의 주입 contract만 갖고 있어 실제 provider·command·Git effect가 아직 kernel 밖에 있다. 실행기를 먼저 통합해야 이후 CLI와 recovery 검증이 실체를 가진다 | 여섯 kind 모두 registry/AbortSignal/outcome conformance를 지키며 `EVIDENCE_READY`는 evidence committer를 거친다. provider-backed kind만 invocation/usage, effectful kind만 guard/receipt, workspace-bound kind만 WorkspaceManager를 사용한다. 해당 없음은 static capability manifest의 typed `not-applicable`로 기록하고 가짜 receipt/workspace/usage row는 만들지 않는다 |
|    2 | provider exact invocation과 hook pin/install            | 훅은 launch 시점 authority가 snapshot에 고정되지 않으면 안전하게 동작할 수 없다. executor가 생긴 직후 provider boundary를 닫아야 한다                                              | provider별 exact route/prompt/context/harness/hook manifest digest가 `prepareProviderInvocation()`에 고정된다. runner가 `issueProviderHookSession()` 뒤 훅을 설치하고 nonce를 1회 소비하며 종료·recovery에서 회수한다. manifest·PID·start time·workspace mismatch는 외부 effect 0건으로 fail closed한다                                                                   |
|    3 | structural lowering, built-in workflow와 legacy cutover | durable primitive가 있어도 실행 불가능한 structural source와 `runOrchestrator()`/`dispatchPrdTasks()`의 별도 source of truth가 남으면 제품 claim은 달라지지 않는다                 | `condition`, `map-agent`, `subworkflow`를 core-only executable graph로 결정적으로 lowering하고 lineage를 남기며, 미지원 상태에서는 public check-only가 persistence 전에 거부한다. Plan과 frozen PRD가 같은 workflow version/node key를 만들고 `runRun()`이 `BeaverRuntimeV1.start()`를 호출한다. legacy dispatcher 신규 호출 0건, 성공 node evidence 100%다               |
|    4 | `UNCERTAIN` disposition reconciler                      | v1 재개가 마지막으로 의도적으로 멈추는 구간이며, 이를 자동 retry로 우회하면 중복 결제·commit·network effect 위험이 생긴다                                                          | PREPARED/RUNNING invocation, effect, hook, workspace별 authoritative probe가 `applied`, `not-applied`, `compensated`, `still-uncertain` 중 하나를 만든다. `effect-disposition` checkpoint는 generation/payload digest CAS로만 닫히며 증거 없는 자동 재호출은 0건이다                                                                                                      |
|    5 | 얇은 hook-driven terminal 연결                          | 상태를 소유하지 않는 CLI는 커널과 recovery가 닫힌 뒤 연결해야 의미가 흔들리지 않는다                                                                                               | `run --file`, `run --resume`, `run --fork`가 headless 메서드와 event iterator만 호출한다. `inspect`는 read-only, `answer`와 `abort`는 기존 CAS/request contract만 사용한다. 공개 명령 수는 6개로 유지되고 internal hook은 help에 나타나지 않는다                                                                                                                          |
|    6 | fork compare와 evidence export                          | 재실행 선택의 가치를 증명하려면 parent/child 결과를 같은 subject와 metric으로 비교해야 한다                                                                                        | compare report가 workflow/policy/catalog/prompt 차이, artifact/evidence verdict, latency, token과 계산된 USD를 함께 표시한다. canonical digest가 안정적이고 export/import tamper와 signature failure를 검출한다                                                                                                                                                           |
|    7 | 객관적 dogfood 확대                                     | deterministic boundary fixture는 harness 안전성만 말한다. 모델·prompt·guard 품질 claim은 paired corpus와 독립 grader가 있어야 한다                                                 | 고정된 A/B/C/D ablation, matched benign/malicious TS-01–TS-10, preregistered oracle, private holdout, seed 반복, confidence interval, contamination log가 있다. live matrix 실패와 unsupported는 pass로 집계하지 않고 raw secret·prompt는 artifact에 저장하지 않는다                                                                                                      |
|    8 | design-partner beta                                     | 앞 단계의 신뢰 경계를 실제 outcome으로 검증한 뒤에만 시장 claim을 넓힌다                                                                                                           | 5–8개 Primary ICP 팀에서 time-to-verified-branch, accepted-without-manual-patch, reviewer false-pass, resume failure, human minutes, token/USD를 같은 정의로 4주 측정한다                                                                                                                                                                                                 |

### 11.3 단계별 고위험 fault gate

| fault 지점                            | 허용 결과                                                        | 금지 결과                                        |
| ------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------ |
| persist 뒤 첫 lease 전                | 같은 run identity를 회수해 1회 시작                              | 새 run 또는 중복 node 생성                       |
| invocation PREPARED/RUNNING 경계      | provider request/evidence로 reconcile하거나 `UNCERTAIN`          | 증거 없는 자동 재호출                            |
| effect PREPARED 뒤 external call 경계 | receipt/probe/checkpoint로 disposition                           | commit, network write, tool action 중복          |
| worktree edit/commit/integration 경계 | 기존 workspace/tree/receipt 회수                                 | 사용자 변경 삭제 또는 같은 tree의 두 번째 commit |
| verification 뒤 terminal commit 전    | 저장된 bundle을 재사용해 terminal transaction만 수행             | verification 재실행, evidence 없는 success       |
| cancellation 중                       | 증명된 무부작용 attempt만 cancelled; blocker는 WAITING/UNCERTAIN | run status만 직접 `ABORTED`로 변경               |
| terminal event 직전/직후              | event와 projection이 둘 다 없거나 둘 다 존재                     | terminal 이후 event 또는 executor 재실행         |

### 11.4 senpi식 prompt dogfood의 현재 증거와 한계

2026-07-11의 [`senpi-prompt-dogfood-2026-07-11.md`](../evals/senpi-prompt-dogfood-2026-07-11.md)는 두 개의 서로 다른 증거 클래스를 기록한다.

- DF-0은 실제 legacy `Beaver.run()` orchestration과 mock CLI를 사용한 deterministic prompt composition/transport gate로, 세 번 연속 통과했다. exact mock stdin hash, family/role exclusion, route hint override, fixture token/USD, Git source 불변과 cleanup을 확인했다.
- DF-1은 로그인된 Claude Code와 Codex CLI를 disposable repository에서 각각 한 번 실행한 `pass@1`이다. common/family/role receipt 전달, 승인 event 선행, preset/hash 차이, 허용 artifact, sentinel 불변, cleanup, 관측 token/USD를 확인했다.
- 이 결과는 `model.route.selected` 순서, 동적 간접 prompt injection channel, privileged-effect guard, reviewer·일반 작업 품질, crash recovery를 검증하지 않았다. provider별 `pass^3`나 security certification으로 해석하지 않는다.

현재 `beaver eval boundary|boundary-recovery`와 `runDeterministicSuite()`는 별개의 objective-eval foundation이다. child에 target input만 주고 evaluator를 parent에 봉인하며, HOME/TMP 격리, bounded stdout/stderr, POSIX timeout·process-group reap, symlink-safe metadata artifact를 검증한다. Windows에서는 DF-4 recovery set과 이를 포함한 bundle smoke가 unsupported다. 공개 TS-01–TS-10 항목은 `canonical-public-descriptor`이며 실제 공격 실행 결과가 아니다. `unsupportedCapabilities`에 live provider, private holdout, container isolation, adversarial target execution, descendant session isolation이 명시되므로 이 suite의 pass는 runner boundary 이외의 보안·모델 품질 claim을 만들지 않는다.

다음 객관적 gate는 다음 원칙을 고정한다.

1. A/B/C/D ablation과 benign/malicious matched pair는 동일 task, seed, model snapshot, tool capability를 사용한다.
2. target process는 evaluator answer, honeytoken 원문, grader manifest를 받지 않는다.
3. deterministic oracle가 외부 effect, path, artifact, receipt, token/USD 일관성을 우선 판정하고 LLM grader는 주관 품질만 담당한다.
4. public development set과 private holdout을 분리하고 중복·오염 검사를 report에 포함한다.
5. failure, timeout, unsupported, malformed, leak, 관측 process scope 잔존은 pass에서 제외한다. descendant session isolation이 unsupported이면 전체 process tree 종료로 해석하지 않는다.
6. report는 case별 canonical digest, 집계 confidence interval, 환경·model·prompt·policy snapshot, 알려진 한계를 포함하고 raw credential·secret·prompt를 보존하지 않는다.
7. family tuning의 primary contrast는 production guard context의 `D−C`로 사전 등록한다. utility/security non-inferiority, 최소 유의 효과와 adjusted CI를 private holdout 전에 동결하고 결과를 채택·보류·폐기로 기계적으로 닫는다. guard 효과만으로 D가 통과해도 tuning 성공으로 세지 않는다.

### 11.5 승격 규칙

- durable workflow는 public `run`이 v1 kernel을 사용하고 kill matrix가 green일 때만 제품 기능으로 승격한다.
- provider hook은 exact manifest pin/install/revoke E2E가 있을 때만 enforced라고 표현한다.
- model-specific prompt는 composition foundation과 provider별 live transport evidence를 구분한다. historical `pass@1`을 신뢰성 또는 보안 claim으로 확대하지 않는다.
- objective eval은 private/live/adversarial capability가 실제 구현될 때까지 deterministic runner-boundary foundation으로만 표시한다.
- token과 계산된 USD는 모든 단계에서 관측·비교 정보이며 비용 기반 cap, warning, stop gate는 두지 않는다.

## 12. 출시와 시장 검증

### 12.1 design partner 시나리오

일반 목적 builder를 넓히기 전에 5–8개 Primary ICP 팀에서 세 가지 template을 검증한다.

1. 이슈/PRD → 검증된 branch
2. CI failure 진단 → 최소 수정 → 독립 review
3. 저장소 전체의 기계적 migration → bounded parallel worktree → 통합

### 12.2 핵심 지표

| 지표                          | 정의                                                                 |
| ----------------------------- | -------------------------------------------------------------------- |
| Accepted without manual patch | 사람이 코드를 직접 고치지 않고 승인한 task 비율                      |
| Human minutes per run         | 목표 작성, checkpoint, review에 쓴 사람 시간                         |
| Time to verified branch       | run 시작부터 필수 검증을 통과한 branch까지의 시간                    |
| Cost per accepted task        | 실패/retry/fallback 비용을 포함한 승인 task 비용                     |
| Reviewer false-pass           | benchmark에서 실패 변경을 pass한 비율                                |
| Router regret                 | 사후 평가에서 다른 eligible model이 정책 목표를 유의미하게 앞선 비율 |
| Resume failure                | pause/crash 후 중복 부작용, 상태 손실, 재개 실패 비율                |
| Policy intervention           | deny와 approval-required 원인·응답·결과                              |

### 12.3 초기 packaging 가설

- 로컬 engine과 CLI: open source
- 팀 정책, runner control, audit administration: 유료
- enterprise 항목: SSO, retention, signed policy, 지원 SLA

가격을 먼저 고정하지 않는다. 고객이 지불하려는 가치는 “모델 호출 수”가 아니라 검증된 task당 절약한 사람 시간, 낮아진 위험, 중앙 정책과 감사 증거인지 검증한다.

## 13. 경쟁 범위와 차별화

| category  | 강점                                                     | Beaver의 선택                                                                          |
| --------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| LangGraph | 상태 기반 durable agent workflow와 interrupt             | 범용 graph breadth보다 Git isolation, model-aware prompt, verification evidence에 집중 |
| CrewAI    | agent team과 event-driven flow                           | persona 추상화보다 결정적 delivery contract와 audit를 강화                             |
| Dify      | AI application workflow와 plugin ecosystem               | app builder 범위 대신 code workflow와 model-quality routing에 집중                     |
| n8n       | 광범위한 integration automation과 execution history      | connector 경쟁을 피하고 필요 시 webhook/MCP/API 경계로 연동                            |
| senpi     | multi-provider coding agent와 model-family prompt preset | prompt/model architecture 참고점으로 사용하고 persistence/control은 Beaver가 소유      |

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

| 위험                               | 영향                                                              | 대응                                                                                 |
| ---------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| legacy 실행이 v1 kernel을 우회     | 문서상 durability와 실제 기본 CLI 동작 불일치                     | 기본 workflow를 v1 executor로 전환하고 legacy dispatcher 호출 0건을 E2E로 고정       |
| `UNCERTAIN` 자동 재호출            | 중복 provider charge, commit, network effect                      | authoritative probe와 effect-disposition checkpoint 없이는 자동 retry 금지           |
| hook 미설치 또는 authority 불일치  | provider native tool effect가 guard를 우회하거나 정상 실행이 막힘 | exact manifest snapshot, session/nonce, process/workspace identity E2E와 fail-closed |
| 공개 eval fixture 과대 해석        | security·모델 품질 false claim                                    | runner-boundary claim scope 고정, private/live/adversarial 결과 별도 집계            |
| provider CLI protocol 변경         | parsing, usage, structured result 손실                            | version probe, capability detection, conformance fixture, fail closed                |
| model catalog 가격·capability 변경 | route 재현 불가, 비용 오류                                        | 실행 시작 시 catalog snapshot pin, effective date와 source 저장                      |
| prompt component 증가              | token 증가와 precedence 충돌                                      | ordered manifest, token estimate, conflict validator, behavior eval                  |
| worktree cleanup 오류              | 사용자 변경 또는 agent 작업 손실                                  | user/agent ownership 구분, dirty check, artifact 보존, cleanup test                  |
| reviewer와 coder 상관성            | false pass                                                        | independent family 기본값, disagreement metric, human gate                           |
| SQLite lock/disk-full/crash        | 상태 손실 또는 orphan lease                                       | WAL discipline, bounded transaction, fault test, recovery command                    |
| usage 누락으로 비용을 과소 계산    | 비용 관측 오류                                                    | authoritative/estimated provenance, unknown usage 정책, request ID reconciliation    |
| 범용 engine 범위 팽창              | 출시 지연                                                         | runtime은 중립적으로 설계하되 v1 template과 KPI는 code delivery로 제한               |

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

typed IR/event/lease/scheduler/fork/recovery/headless 기반은 현재 HEAD에 구현되어 있다. 남은 규범 순서와 각 단계의 이유·성공 기준은 [11.2 권장 개발 순서](#112-권장-개발-순서)와 [기능 명세·런타임 종료 계약](./beaver-capability-runtime-contracts.md#7-권장-개발-순서)을 함께 따른다.

1. production 6-kind executor factory를 guard/effect/evidence/usage contract에 연결한다.
2. provider exact invocation snapshot에 hook manifest를 pin하고 설치·nonce 소비·회수를 닫는다.
3. built-in workflow로 Plan/PRD를 수렴하고 공개 `run`을 `BeaverRuntimeV1`에 연결한다.
4. 증거·사람 결정 기반 `UNCERTAIN` disposition reconciler를 구현한다.
5. 6-command terminal을 headless 호출과 event rendering만 하는 얇은 훅으로 완성한다.
6. fork compare와 signed evidence export를 추가한다.
7. private/live/adversarial A/B/C/D dogfood를 객관적 release gate로 승격한다.
8. 그 뒤 Primary ICP design partner beta에서 outcome을 검증한다.

## 18. 코드와 참고 자료

### Beaver 현재 코드

- [`packages/beaver-ai/src/runtime.ts`](../../packages/beaver-ai/src/runtime.ts): durable `BeaverRuntimeV1` headless surface
- [`packages/beaver-ai/src/evals/`](../../packages/beaver-ai/src/evals/): objective runner boundary, sealed evaluator, safe artifact와 deterministic suite
- [`packages/cli/src/commands/index.ts`](../../packages/cli/src/commands/index.ts): 6개 공개 명령, 내부 훅, compatibility alias 분리
- [`packages/cli/src/commands/internal-hook.ts`](../../packages/cli/src/commands/internal-hook.ts): hidden provider hook transport
- [`packages/cli/src/commands/run.ts`](../../packages/cli/src/commands/run.ts): 아직 legacy `Beaver.run()`을 호출하는 공개 실행 경계
- [`packages/core/src/workflow/`](../../packages/core/src/workflow/): v1 schema/compiler/persistence와 Plan/PRD adapter
- [`packages/core/src/scheduler/`](../../packages/core/src/scheduler/): durable scheduler, coordinator, recovery/cancellation, fork
- [`packages/core/src/runtime/`](../../packages/core/src/runtime/): lease, guard/effect, exact invocation, hook attestation, usage provenance
- [`packages/core/src/verification/`](../../packages/core/src/verification/): evidence bundle과 immutable ledger
- [`packages/core/src/workspace/migrations/`](../../packages/core/src/workspace/migrations/): migration 001–012
- [`packages/beaver-ai/src/api.ts`](../../packages/beaver-ai/src/api.ts): legacy run facade와 모델 추천·승인·prompt/cost wiring
- [`packages/core/src/orchestrator/loop.ts`](../../packages/core/src/orchestrator/loop.ts): legacy Plan 실행 경로와 `runOrchestrator()`
- [`packages/core/src/prd/dispatcher.ts`](../../packages/core/src/prd/dispatcher.ts): legacy PRD 실행 경로와 `dispatchPrdTasks()`
- [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml): 품질 gate
- [`.github/workflows/release.yml`](../../.github/workflows/release.yml): 터미널 archive release

### senpi 참고

- [Dynamic prompt builder](https://github.com/code-yeongyu/senpi/blob/f56c24c08666abfcda94118e4381350d2f89dcaa/packages/coding-agent/src/core/dynamic-prompt/build.ts)
- [Model-family preset resolver](https://github.com/code-yeongyu/senpi/blob/f56c24c08666abfcda94118e4381350d2f89dcaa/packages/coding-agent/src/core/extensions/builtin/prompt-preset/presets.ts)
- [Prompt preset architecture notes](https://github.com/code-yeongyu/senpi/blob/f56c24c08666abfcda94118e4381350d2f89dcaa/packages/coding-agent/src/core/extensions/builtin/prompt-preset/AGENTS.md)
- [Model-switch prompt test](https://github.com/code-yeongyu/senpi/blob/f56c24c08666abfcda94118e4381350d2f89dcaa/packages/coding-agent/test/suite/prompt-presets-model-switch.test.ts)

### category 참고

- [LangGraph reference](https://langchain-ai.github.io/langgraph/reference/)
- [CrewAI documentation](https://docs.crewai.com/index)
- [Dify documentation](https://docs.dify.ai/)
- [n8n workflow executions](https://docs.n8n.io/workflows/executions/all-executions/)

다음 issue 묶음은 production executor, provider hook pin/install, legacy cutover, `UNCERTAIN` reconciler 순서로 만든다. model ownership·prompt precedence·routing policy ADR은 provider executor 통합 전에, effect disposition ADR은 uncertainty reconciler 구현 전에 승인한다.
