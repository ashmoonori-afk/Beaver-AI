# Beaver AI

**근거 기반 소프트웨어 변경을 위한 터미널 중심 로컬 멀티 LLM 워크플로우 제어 평면입니다.**

[English README](./README.md) · [제품 계획](./docs/product/multi-llm-workflow-engine-plan.md) · [런타임 종료 계약](./docs/product/beaver-capability-runtime-contracts.md)

Beaver는 모델 선택, 모델별 프롬프트, 내구성 워크플로우 상태, Git 격리, 검증 evidence, 사람 승인, 토큰·USD 계산을 하나의 SQLite 원장으로 연결합니다. 제품 표면은 작은 CLI와 headless TypeScript API입니다. Tauri 앱이나 데스크톱 GUI는 없습니다.

현재 활발히 개발 중입니다. 내구성 v1 커널은 실제 코드와 테스트로 구현됐지만 기본 `beaver run` 명령은 아직 기존 자연어 목표 실행 경로를 사용합니다. 중요한 저장소에 적용하기 전에 아래 상태와 한계를 확인하세요.

## 목표 사용자

첫 고객은 이미 둘 이상의 코딩 모델 공급자를 사용하고, Git과 반복 가능한 lint/test/build 명령을 갖춘 약 5–50명 규모의 AI-native 소프트웨어 팀입니다. Beaver는 다음 질문에 답해야 할 때 유용합니다.

- 이 역할과 attempt에 왜 이 모델이 선택됐는가?
- invocation 경계에 어떤 정책, 프롬프트 구성요소, 문맥, harness identity가 전달됐는가?
- 어떤 파일이 바뀌고 어떤 명령이 실행됐으며, 무엇이 성공을 증명하는가?
- 중단된 실행을 외부 effect 중복 없이 재개할 수 있는가?
- 입력·출력 토큰은 얼마였고 계산된 USD는 얼마인가?

규제 산업의 플랫폼 팀은 후속 고객입니다. 서명된 export, 비공개 회전형 eval, RBAC/SSO, 보존 정책, 강한 sandbox는 아직 완성되지 않았습니다.

## 현재 상태

| 영역                   | 상태                      | 현재 정확히 구현된 범위                                                                                                                                                                                                                          |
| ---------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 터미널 표면            | 기반 구현                 | 공개 명령은 `init`, `run`, `inspect`, `answer`, `abort`, `eval` 여섯 개입니다. 숨은 v1 hook entry와 attestation 계약은 구현됐지만 production provider launcher는 아직 이를 설치하지 않습니다. 예전 명령은 비공개 호환 alias로만 남습니다.        |
| 기본 `beaver run`      | 호환 경로                 | 모델 추천·라우트 승인·프롬프트 합성·worktree·review·비용 계산이 있는 기존 goal/Plan/PRD 경로를 실행합니다. 아직 `BeaverRuntimeV1`을 구동하지 않습니다.                                                                                           |
| 내구성 워크플로우 커널 | 기반 구현                 | 불변 typed IR, Plan/PRD adapter, typed event/projection, attempt/run lease, 여섯 executor kind, checkpoint, effect receipt, workspace/evidence 계약, recovery, fork lineage, terminal-event guard가 구현됐습니다.                                |
| Headless API           | 기반 구현                 | `BeaverRuntimeV1`은 initialize, check-only compile, start, resume, observe, inspect, answer, cancellation request, fork를 제공합니다. 임베딩 host가 여섯 executor와 신뢰할 수 있는 evidence committer를 모두 공급해야 합니다.                    |
| 취소 recovery          | 안전한 부분집합 구현      | 외부 경계가 없는 만료 attempt는 `CANCELLED`/`ABORTED`로 수렴합니다. PREPARED/RUNNING/UNCERTAIN provider·effect, 활성 hook, 미해결 workspace는 자동 재실행하지 않고 `UNCERTAIN`으로 닫습니다.                                                     |
| 모델 라우팅과 프롬프트 | 부분 구현                 | 기존 경로에는 역할별 LLM 추천, 사용자 승인, 프론티어 우선 orchestrator 추천, 결정적 선택, Senpi식 family preset, ordered prompt manifest가 있습니다. v1 provider executor 연결과 certification 기반 eligibility는 남아 있습니다.                 |
| 훅 guard               | 계약 구현, 통합 부분 구현 | versioned manifest digest, host/session attestation, one-time nonce CAS, deadline, terminal blocker가 구현됐습니다. 모든 v1 invocation에 숨은 훅을 설치·고정하는 production launcher 연결은 아직 없습니다.                                       |
| 객관적 평가            | 기반 구현                 | 결정적 DF-0/DF-4 runner fixture, 엄격한 metadata-only CAS artifact, 안정적인 semantic digest, fault case, 번들 CLI smoke가 있습니다. live provider, adversarial target, private holdout, container/resource isolation은 명시적으로 미지원입니다. |
| 토큰·USD 계산          | 기반 구현                 | invocation usage authority와 요율 provenance를 기록·집계할 수 있습니다. 토큰과 계산된 USD는 관측값일 뿐입니다. 예산 상한, 비용 경고, 비용 기반 중지 정책은 없습니다.                                                                             |

스키마가 있다는 이유만으로 production-ready 상태로 올리지 않습니다. 기능 정의, 정확한 코드 위치, 성공 기준, 남은 종료 작업은 [런타임 종료 계약](./docs/product/beaver-capability-runtime-contracts.md)에 기록합니다.

## 빠른 시작

### 요구 사항

- Node.js 22.6 이상
- pnpm 10.15 이상
- Git
- 기존 provider 경로에서 사용할 Claude Code 또는 Codex CLI
- 현재 전체 `pnpm check`/bundle gate를 실행할 macOS 또는 Linux. DF-4 process-group recovery는 아직 Windows에서 지원되지 않습니다.

### 소스에서 실행

```bash
git clone https://github.com/ashmoonori-afk/Beaver-AI.git
cd Beaver-AI
corepack enable
pnpm install --frozen-lockfile
pnpm check

# 빌드된 launcher를 PATH에 넣고 Beaver가 작업할 Git 저장소로 이동합니다.
export PATH="$PWD/packages/cli/dist:$PATH"
cd /path/to/target-repository
beaver init
beaver run "실패하는 테스트를 고치고 회귀 테스트를 추가해"
```

`beaver init`은 현재 저장소의 `.beaver/beaver.db`를 초기화하고 Claude/Codex CLI가 `PATH`에 있는지 알려줍니다. 호환 경로가 worktree와 Git commit을 만들기 때문에 깨끗하게 commit된 branch에서 시작하세요.

non-TTY 자동화에서는 일반 review 승인과 모델 라우트 승인을 따로 허용해야 합니다.

```bash
beaver run \
  --auto-approve \
  --approve-model-routes \
  "문서 링크를 검증해" </dev/null
```

## 터미널 계약

```text
usage: beaver <init | run | inspect | answer | abort | eval> [options]
```

| 명령                                               | 계약                                                                                                                                                                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beaver init`                                      | 현재 Git 저장소에 로컬 원장과 migration을 초기화합니다.                                                                                                                       |
| `beaver run "<goal>"`                              | 기존 자연어 목표 호환 경로를 시작합니다. non-TTY에서는 두 승인 flag가 모두 필요합니다. `--replace-active`는 의도적으로 비활성화돼 있습니다.                                   |
| `beaver inspect <run-id> [--section ...] [--json]` | 내구성 v1 run projection을 변경 없이 읽으며 legacy run row는 거부합니다. 최신 run이 v1일 때만 `--latest`를 사용합니다. `--models`는 run과 무관하게 내장 catalog를 읽습니다.   |
| `beaver answer <checkpoint-id> <response>`         | checkpoint에 답합니다. 내구성 v1 응답은 로컬 인증된 TTY actor와 저장된 generation/payload binding이 필요합니다.                                                               |
| `beaver abort <run-id>`                            | 인증된 로컬 TTY에서 v1 run에 내구성 취소를 요청합니다. recovery 대기 중에는 exit `3`을 반환합니다. legacy run을 바로 terminal로 바꾸거나 다른 process를 직접 죽이지 않습니다. |
| `beaver eval boundary [--json]`                    | 신뢰된 DF-0 runner-boundary fixture만 실행합니다.                                                                                                                             |
| `beaver eval boundary-recovery [--json]`           | 신뢰된 DF-4 runner-boundary suite, 즉 정상 대조군 1개와 fault/recovery case 5개를 실행합니다.                                                                                 |

예전 `status`, `logs`, `checkpoints`, `costs`, `models`, `refine`, `resume`, `wiki`는 호환 alias이며 의도적으로 public help에 나오지 않습니다. `resume` alias는 v1 CLI 연결이 끝날 때까지 아무 상태도 바꾸지 않습니다.

내구성 v1 run 조회 예시입니다(`--models`만 catalog 전용 예외입니다).

```bash
beaver inspect --latest --section summary
beaver inspect --latest --section cost --json
beaver inspect --models --json
beaver inspect <run-id> --section events
```

호환 `run`에서 Ctrl-C를 누르면 로컬 provider에 abort를 요청하고 checkpoint wait를 닫습니다. CLI는 의도적으로 signal handler에서 terminal 상태를 쓰지 않습니다. cross-process 취소 요청은 내구성 v1 run에서만 접수됩니다. 자동으로 수렴하지는 않으며 embedding v1 host가 원장의 cancellation recovery를 구동해야 합니다. public `run --resume`도 아직 없습니다.

### 종료 코드

| 코드  | 의미                                                         |
| ----- | ------------------------------------------------------------ |
| `0`   | 요청한 명령이 성공했습니다.                                  |
| `1`   | 실행 또는 검증에 실패했습니다.                               |
| `2`   | 사용법·정책·미지원 mode·신뢰 경계 검증에 걸렸습니다.         |
| `3`   | 내구성 취소 요청은 접수됐지만 recovery가 아직 대기 중입니다. |
| `130` | foreground 호환 run이 Ctrl-C를 관측했습니다.                 |

## 모델 선택과 프롬프트 정책

호환 경로에서 LLM advisor가 활성 catalog를 바탕으로 orchestrator와 역할별 모델을 추천합니다. 계획이나 worker 실행 전에 사용자가 route set을 승인해야 합니다. orchestrator는 정적 catalog에서 활성화된 frontier-tier profile을 우선 추천합니다. live credential, provider capacity, 완전한 capability/data eligibility는 조회하지 않습니다.

승인 이후 선택 순서는 결정적입니다.

```text
명시적 override
  > 승인된 recommendation
  > task hint
  > role default
  > global default
```

프롬프트 구조는 Senpi의 model-family preset 방식을 참고하지만 문구 전체를 복제하지 않습니다.

```text
Beaver policy envelope
  → common execution core
  → model-family tuning
  → role contract
  → task instruction과 context manifest
```

resolved prompt마다 ordered component manifest와 digest를 기록합니다. 결정적 테스트는 합성 순서와 route ordering을 증명합니다. 선택적 live wrapper는 현재 **legacy compatibility transport path**만 실행합니다. pre-dispatch composed manifest와 nonce의 의미적 재현은 확인하지만 upstream exact byte, 보안 저항성, durable v1 hook 통합을 증명하지 않습니다.

## 토큰과 비용 계산

공급자가 제공하거나 계산을 허용하는 경우 Beaver는 토큰과 계산된 비용 관측값을 기록합니다. v1은 authoritative, provider-estimated, local-estimated, unavailable usage를 구분합니다. unavailable을 0으로 표시하지 않습니다.

예산 한도, 지출 경고, 비용 기반 중지 전이는 의도적으로 없습니다. retry·병렬성·process timeout·lease deadline에는 런타임 정확성을 위한 상한이 있지만 재무 통제가 아닙니다.

## 객관적 도그푸딩 gate

```bash
# 프롬프트 합성 테스트 + DF-0 boundary runner
pnpm eval:fast

# scheduler/recovery/hook/migration 테스트 + 정상 대조군 1개와 DF-4 fault 5개
pnpm eval:recovery

# 터미널에 공개한 더 작은 boundary 부분집합
beaver eval boundary --json
beaver eval boundary-recovery --json
```

evaluator는 정상 대조군 1개와 DF-4 fault/recovery case 5개를 실행합니다. strict target input만 별도의 신뢰된 fixture process로 보내고 evaluator label은 부모 process에 둡니다. stdin/stdout/stderr와 wall time을 제한하며 파생된 typed metadata만 저장합니다. POSIX에서는 원래 process group을 종료할 수 있습니다. 하지만 descendant가 새 session을 만들지 않았다는 사실은 증명하지 못하며 CPU, memory, disk, PID, network, filesystem, container, namespace 격리도 없습니다. recovery gate와 번들 smoke test에는 POSIX process-group 지원이 필요하므로 Windows는 미지원입니다. adversarial target 실행, DF-3 보안 성과, live-provider certification, private holdout도 미지원입니다.

report는 digest 두 개를 제공합니다.

- `reportDigest`: 이번 evidence instance의 CAS identity
- `semanticResultDigest`: timestamp, UUID, elapsed time을 제외한 안정적 비교 identity

## Headless durable runtime

`BeaverRuntimeV1`은 legacy가 아닌 통합 표면입니다. 다음 여섯 executor kind의 정확한 registry가 필요합니다.

```text
llm · agent · approval · command · evaluator · git-integrate
```

host는 신뢰할 수 있는 `commitPassingEvidence`도 제공해야 합니다. executor는 임의의 성공을 반환할 수 없습니다. evidence candidate를 반환하고 committer가 통과 bundle을 원자적으로 결합한 뒤에만 scheduler가 attempt 성공을 기록합니다.

현재 API 범위는 다음과 같습니다.

- `initialize()`와 순수 `compile({ mode: "check-only", ... })`
- `start()`와 fencing된 `resume()`
- read-only `observe()`와 `inspect()`
- generation-bound `answer()`
- 내구성 `requestAbort()`와 안전한 취소 recovery
- 증명된 workflow 경계의 `fork()`

production executor factory, `UNCERTAIN` disposition reconciler, fork compare, 공개 durable-workflow CLI는 남아 있습니다. 정확한 TypeScript 계약은 [packages/beaver-ai/src/runtime.ts](./packages/beaver-ai/src/runtime.ts)를 확인하세요.

## 저장과 안전 계약

런타임 상태는 `.beaver/` 아래에 저장되며 forward-only SQLite migration을 사용합니다. 현재 v1 migration은 workflow runtime, evidence provenance, hook runtime, fork lineage, terminal event guard를 포함해 `012`까지 있습니다.

v1 커널이 이미 강제하는 항목은 다음과 같습니다.

- 불변 workflow/compiler/source-adapter identity
- typed event + projection transaction
- stale writer를 막는 run/attempt lease epoch
- prepare/commit effect receipt와 fail-closed uncertainty
- first-answer-wins CAS가 있는 generation-bound checkpoint
- evidence-required success와 전역적으로 유일한 마지막 terminal event
- hook manifest/session/nonce attestation
- PREPARED provider 호출이 실행되지 않았다고 추정하지 않는 취소 수렴

중요한 한계:

- public `run`과 legacy Plan/PRD dispatcher는 아직 v1 커널을 공유하지 않습니다.
- `abort`는 legacy run을 취소하지 못합니다. foreground 호환 process에서는 Ctrl-C를 사용해야 합니다.
- PREPARED/RUNNING/UNCERTAIN 외부 경계를 닫는 operator disposition workflow는 아직 없습니다.
- production provider launcher가 숨은 v1 guard hook을 모든 호출에 고정하지는 않습니다.
- workspace 격리는 Git 기반이며 보안 sandbox가 아닙니다.
- 객관적 eval fixture는 보안 인증이 아닙니다.

## 개발

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build

# 또는 전체 gate
pnpm check
```

`pnpm build`는 `packages/cli/dist/`에 터미널 bundle을 만들고 runtime data와 결정적 eval target, Node 실행 파일을 복사한 뒤 두 public eval boundary suite를 black-box로 검증합니다.

주요 경로:

| 경로                                | 역할                                                               |
| ----------------------------------- | ------------------------------------------------------------------ |
| `packages/core/src/workflow/`       | workflow schema, compiler, adapter, persistence, executor registry |
| `packages/core/src/scheduler/`      | durable scheduler, coordinator, recovery, fork 계약                |
| `packages/core/src/runtime/`        | lease, effect, checkpoint, hook attestation                        |
| `packages/core/src/verification/`   | command verification과 evidence bundle                             |
| `packages/beaver-ai/src/runtime.ts` | durable headless v1 facade                                         |
| `packages/beaver-ai/src/evals/`     | 객관적 evaluator, runner, artifact 계약, report                    |
| `packages/cli/src/`                 | 여섯 명령 터미널 표면과 숨은 hook entry                            |
| `docs/product/`                     | 제품 계획과 규범 런타임 종료 계약                                  |

## 기여

변경은 런타임 계약 단위로 review할 수 있게 유지하세요. migration/schema, domain transition, terminal projection, fault test가 서로 일치해야 합니다. 성공 기준을 테스트하지 않았다면 README 상태를 올리지 마세요. pull request 전 `pnpm check`와 관련 dogfood gate를 실행하세요.

## 라이선스

package metadata는 프로젝트 라이선스를 MIT로 선언합니다. 저장소 최상위의 라이선스 원문 파일은 현재 없습니다.
