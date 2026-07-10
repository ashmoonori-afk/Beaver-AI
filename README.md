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

Beaver AI는 여러 LLM 코딩 에이전트를 한 저장소 작업에 연결하는 **터미널 우선, 로컬 우선 워크플로우 엔진**입니다. 목표를 계획과 작업으로 나누고, Git 작업 공간에서 실행하며, 검토와 사람의 승인을 거쳐 결과를 통합하는 과정을 SQLite 이벤트 원장에 남깁니다.

현재 제품 표면은 터미널 CLI와 headless TypeScript API입니다. 제품 방향과 단계별 수용 조건은 [멀티 LLM 워크플로우 엔진 기획서](./docs/product/multi-llm-workflow-engine-plan.md)에 정리되어 있습니다.

## 현재 상태

이 저장소는 멀티 LLM 워크플로우 엔진으로 전환 중입니다. 아래 구분을 기준으로 기능을 해석해 주세요.

| 상태          | 의미                                                                  |
| ------------- | --------------------------------------------------------------------- |
| **사용 가능** | 현재 코드 경로와 테스트가 존재하며 터미널에서 호출할 수 있음          |
| **부분 구현** | 데이터 구조나 명령 표면은 있으나 신뢰성 또는 연결 작업이 남아 있음    |
| **계획**      | 제품 계약과 수용 조건이 정의되었으나 아직 현재 기능으로 간주하지 않음 |

| 영역                    | 상태      | 현재 범위                                                                                                     |
| ----------------------- | --------- | ------------------------------------------------------------------------------------------------------------- |
| 터미널 CLI              | 사용 가능 | 실행·목표 정제·상태·event tail·비용·model catalog·체크포인트·중단·위키 질의                                   |
| Headless API            | 사용 가능 | `Beaver` 파사드로 route, budget, abort signal을 포함한 로컬 실행 시작과 결과 조회                             |
| 실행 제어               | 사용 가능 | 결정적 상태 머신, task ledger, 작업 의존성, 제한된 재시도, 최종 승인, Ctrl-C abort                            |
| 공급자 연결             | 사용 가능 | Claude Code CLI와 Codex CLI adapter. Codex 0.144.1 실행 인수와 thread/turn/item JSONL parsing 반영            |
| 역할·작업별 모델 라우팅 | 사용 가능 | `explicit > task hint > role route > registry default` 순서의 결정적 선택과 `model.route.selected` event      |
| 모델별 프롬프트         | 사용 가능 | senpi 방식 공통 core + model-family tuning + role prompt 합성, `prompt.resolved`와 SHA-256 hash 기록          |
| Git 격리                | 부분 구현 | Plan·PRD 모두 task별 worktree, 실제 diff review, 성공 변경 auto-commit·merge 수행. 공통 scheduler 수렴은 남음 |
| 체크포인트              | 사용 가능 | TTY에서 같은 터미널 입력, SQLite 내구성 저장, 별도 `checkpoints`/`answer` 명령                                |
| 로그                    | 사용 가능 | append-only event ID cursor 기반 `logs --follow`; terminal run 종료 후 남은 event를 비우고 종료               |
| 재개                    | 부분 구현 | `resume` 명령은 상태를 `RUNNING`으로 바꾸는 표면만 제공. scheduler replay는 계획                              |
| 비용과 예산             | 사용 가능 | `MeteredProviderAdapter`와 `BudgetManager`가 run/task 비용을 기록하고 `--budget`의 남은 cap을 호출에 적용     |
| 병렬 예산 예약          | 부분 구현 | invocation 전 잔액 검사는 있으나 동시에 시작하는 호출 사이의 원자적 reservation은 남음                        |
| review evidence         | 부분 구현 | 실제 Git diff 수집과 fail-closed reviewer는 연결됨. 자동 test/build evidence bundle은 남음                    |
| 범용 워크플로우 DSL     | 계획      | 버전 고정 graph, node attempt, durable scheduler resume, 조건, bounded map                                    |

문서에서 **계획**으로 표시된 항목은 구현이 완료되었다는 의미가 아닙니다.

## 빠른 시작

### 준비물

- Node.js 22.6 이상
- pnpm 10 이상
- Git
- 다음 중 하나 이상을 설치하고 로그인
  - [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code)
  - [Codex CLI](https://github.com/openai/codex)

### 소스에서 실행

```bash
git clone https://github.com/ashmoonori-afk/Beaver-AI.git
cd Beaver-AI
pnpm install --frozen-lockfile
pnpm check
```

작업할 Git 저장소로 이동한 뒤 Beaver를 초기화하고 목표를 실행합니다.

```bash
cd /path/to/your-repository
/path/to/Beaver-AI/packages/cli/dist/beaver init
/path/to/Beaver-AI/packages/cli/dist/beaver run "health check endpoint를 추가하고 테스트해줘"
```

Windows에서는 같은 위치의 `beaver.cmd`를 사용합니다. `pnpm check` 또는 `pnpm build`가 `dist/` 실행 파일을 만들며, 이 실행 파일은 호출한 현재 디렉터리를 대상 저장소로 유지합니다.

Beaver는 대상 저장소의 `.beaver/` 아래에 SQLite 원장, PRD, 작업 공간, 위키 등 실행 상태를 저장합니다. 이 디렉터리는 프로젝트별 로컬 상태이므로 팀 정책에 맞게 Git 추적 여부를 결정하세요.

### 저장소 루트의 실행 스크립트

Beaver 소스 저장소에서는 운영체제별 스크립트로 같은 CLI를 실행할 수 있습니다.

| 운영체제               | 실행                                              |
| ---------------------- | ------------------------------------------------- |
| macOS                  | `./Start-Beaver.command` 또는 `./Start-Beaver.sh` |
| Linux                  | `./Start-Beaver.sh`                               |
| Windows PowerShell     | `.\Start-Beaver.ps1`                              |
| Windows Command Prompt | `Start-Beaver.bat`                                |

인수 없이 실행하면 목표를 한 줄로 입력받습니다. CLI 인수를 그대로 넘길 수도 있습니다.

```bash
./Start-Beaver.sh status
./Start-Beaver.sh run "실패한 결제 테스트를 진단하고 최소 수정해줘"
```

이 스크립트는 Beaver 소스 저장소 자체를 기준으로 동작합니다. 다른 저장소를 대상으로 실행할 때는 앞의 `packages/cli/dist/beaver` 절대 경로 형식을 사용하세요.

## 터미널 워크플로우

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

일반적인 흐름은 다음과 같습니다.

1. `beaver init`으로 대상 저장소의 로컬 원장을 준비합니다.
2. `beaver run "<goal>"`로 실행을 시작합니다.
3. TTY에서 실행하면 승인 checkpoint가 같은 터미널에 표시됩니다. `answer>` prompt에 허용 응답을 입력합니다.
4. 실행 중 `beaver status`, `beaver logs --follow`, `beaver costs`로 task, event, 비용을 조회할 수 있습니다.
5. 필요하면 Ctrl-C로 현재 provider와 checkpoint wait에 abort signal을 보내거나 `beaver abort <run-id>`로 중단합니다.

checkpoint는 계속 SQLite에 저장되므로 다른 터미널의 `beaver checkpoints`와 `beaver answer`도 사용할 수 있습니다. 다만 일반 실행에서는 같은 터미널의 대화형 loop가 이를 직접 처리합니다.

stdin이 TTY가 아닌 CI, pipe, background 실행은 실수로 승인을 건너뛰지 않도록 기본적으로 시작을 거부합니다. 사람의 모든 review gate를 자동 승인할 의도가 명확할 때만 `--auto-approve`를 사용하세요.

```bash
# 대화형 실행
beaver run --budget 5 "결제 모듈의 실패 테스트를 고쳐줘"

# non-TTY 자동화: reviewer 자체를 생략하지는 않지만 사람 checkpoint를 자동 승인
beaver run --auto-approve --budget 5 "문서 링크를 검증해줘" </dev/null
```

## CLI 명령

개발 체크아웃에서는 아래 예시의 `beaver`를 `pnpm beaver`로 바꿔 실행할 수 있습니다. pnpm 10에서는 인수 앞에 별도의 `--`를 넣지 않습니다.

| 명령                                              | 설명                                                                        | 상태                             |
| ------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------- |
| `beaver init`                                     | 현재 Git 저장소에 `.beaver/`와 SQLite schema를 초기화하고 provider CLI 확인 | 사용 가능                        |
| `beaver run "<goal>"`                             | 새 TTY 실행과 같은 터미널 checkpoint loop 시작. 프로젝트당 활성 실행 하나   | 사용 가능                        |
| `beaver run --replace-active "<goal>"`            | 기존 활성 실행을 중단하고 새 실행 시작                                      | 사용 가능                        |
| `beaver run --provider <provider> "<goal>"`       | 모든 invocation의 provider를 `claude-code` 또는 `codex`로 명시              | 사용 가능                        |
| `beaver run --model <model> "<goal>"`             | 정확한 model override. `--provider`와 함께 사용할 수 있음                   | 사용 가능                        |
| `beaver run --profile <profile-id> "<goal>"`      | registry profile override. `--provider`/`--model`과 함께 사용할 수 없음     | 사용 가능                        |
| `beaver run --budget <usd> "<goal>"`              | 양수 USD run budget cap 설정                                                | 사용 가능                        |
| `beaver run --auto-approve "<goal>"`              | non-TTY 실행을 허용하고 사람 checkpoint 자동 승인                           | 사용 가능, 자동화 전용           |
| `beaver run --auto-approve-final-review "<goal>"` | 기존 호출 호환 flag. 현재 실행 경로에서는 `--auto-approve`처럼 처리         | 사용 가능, 자동화 전용           |
| `beaver run --always-accept "<goal>"`             | PRD 작업 reviewer 자체를 생략                                               | 사용 가능, 진단용 탈출구         |
| `beaver refine "<goal>"`                          | 구조화된 목표 정제 결과를 JSON으로 출력                                     | 사용 가능                        |
| `beaver status`                                   | 최근 run의 실제 running/total task, 누적 비용, checkpoint 표시              | 사용 가능                        |
| `beaver logs [run-id] [--json]`                   | event 원장을 일반 텍스트 또는 NDJSON으로 출력                               | 사용 가능                        |
| `beaver logs [run-id] --follow [--json]`          | ID cursor 이후 event를 polling하고 terminal 상태의 잔여 event까지 출력      | 사용 가능                        |
| `beaver costs [run-id] [--json]`                  | provider/model별 call, token, USD와 budget 잔액 출력                        | 사용 가능                        |
| `beaver models [--json]`                          | 등록 profile, provider/model/family, default, prompt preset 출력            | 사용 가능                        |
| `beaver checkpoints [run-id]`                     | 대기 중인 checkpoint 표시                                                   | 사용 가능                        |
| `beaver answer <id> <response>`                   | checkpoint에 응답                                                           | 사용 가능                        |
| `beaver resume <run-id>`                          | 중단된 run 상태를 `RUNNING`으로 변경                                        | 부분 구현: scheduler replay 없음 |
| `beaver abort <run-id>`                           | run을 `ABORTED`로 변경                                                      | 사용 가능                        |
| `beaver wiki ask "<question>"`                    | 프로젝트 로컬 wiki를 질의하고 출처 문서를 JSON으로 출력                     | 사용 가능                        |

모든 명령에는 전역 `--no-color`를 사용할 수 있습니다.

### 실행 예시

```bash
# 따옴표를 사용하면 셸에 상관없이 목표 경계가 명확합니다.
beaver run "TypeScript 타입 오류를 고치고 관련 회귀 테스트를 추가해줘"

# 사용 가능한 profile과 prompt preset을 먼저 확인합니다.
beaver models
beaver models --json

# 명시적 route와 run budget을 적용합니다.
beaver run --provider codex --model codex --budget 4 "SQLite migration을 점검해줘"
beaver run --profile claude-code/sonnet-4.6 --budget 6 "인증 경계를 review해줘"

# LLM 기반 목표 정제와 계획을 켭니다.
BEAVER_REFINER=llm BEAVER_PLANNER=llm beaver run "인증 모듈을 정리해줘"

# 실행 event와 비용을 추적합니다.
beaver logs r-example --follow --json
beaver costs r-example
beaver costs r-example --json
```

## 체크포인트

체크포인트는 사람이 확인하기 전 실행을 진행하지 않아야 하는 지점을 SQLite에 내구성 있게 기록합니다.

| 종류                        | 용도                                         | 허용 응답                             |
| --------------------------- | -------------------------------------------- | ------------------------------------- |
| `goal-clarification`        | 목표의 모호한 부분 질문                      | 비어 있지 않은 자유 입력              |
| `goal-refinement`           | 정제된 목표 또는 PRD 확인                    | `approve`, `reject`, `comment:<text>` |
| `plan-approval`             | 실행 전 계획 확인                            | `approve`, `reject`, `comment:<text>` |
| `risky-change-confirmation` | 위험 변경 승인                               | `approve`, `reject`, `comment:<text>` |
| `merge-conflict`            | 충돌 해결 방향 요청                          | 비어 있지 않은 자유 입력              |
| `escalation`                | 재시도 한도나 역할 정책 문제를 사람에게 이관 | 비어 있지 않은 자유 입력              |
| `final-review`              | 통합 결과 최종 확인                          | `approve`, `reject`, `comment:<text>` |
| `budget-exceeded`           | 비용 한도 초과 처리                          | `stop`, `increase`, `continue-once`   |

```bash
beaver checkpoints
beaver answer cp-example approve
beaver answer cp-example "comment:공개 API는 유지하고 내부 구현만 변경해줘"
```

TTY의 같은 터미널 prompt에는 `approve`, `reject`, `comment 설명`처럼 입력할 수 있습니다. `comment 설명`은 내부에서 `comment:설명`으로 정규화되며, 잘못된 응답은 오류를 보여준 뒤 다시 묻습니다.

`--auto-approve`는 사람 checkpoint를 자동 처리하고 `--always-accept`는 PRD reviewer 호출 자체를 생략합니다. 두 flag의 위험은 다르며 반복 가능한 fixture나 격리된 자동화가 아니라면 기본값을 유지하세요.

## 모델 선택과 프롬프트

### 구현된 동작

Model router는 각 invocation과 task retry 때 route를 다시 계산합니다. 후보를 섞어서 추측하지 않고 다음 우선순위에서 처음 존재하는 selector 하나를 사용합니다.

1. `--provider`, `--model`, `--profile` 또는 headless request의 명시적 override
2. Plan task의 `providerHint` / `modelHint`
3. 역할별 route
4. registry global default

높은 우선순위 selector가 잘못되면 낮은 우선순위로 조용히 넘어가지 않고 오류로 종료합니다. 기본 역할 route는 다음과 같습니다.

| 역할                                                        | 기본 profile             |
| ----------------------------------------------------------- | ------------------------ |
| `coder`                                                     | `codex/default`          |
| `planner`, `reviewer`, `tester`, `integrator`, `summarizer` | `claude-code/sonnet-4.6` |

`beaver models`는 현재 내장된 profile과 resolve된 prompt preset을 보여줍니다. 각 선택은 source, role, task, profile, provider, model과 함께 `model.route.selected` event로 기록됩니다. 사용량 한도, rate limit, quota처럼 다른 provider로 회복 가능한 오류는 한 번만 대체 실행하며 `agent.provider.fallback`을 남깁니다.

senpi의 model preset 구조를 참고한 prompt composer도 현재 호출 경로에 연결되어 있습니다.

1. 안정적인 Beaver common execution core를 사용합니다.
2. model family에 맞는 작은 `tuningSection`을 더합니다.
3. 예외 preset만 `corePrompt`를 교체할 수 있습니다.
4. planner, coder, reviewer 등의 role prompt를 합성합니다.
5. preset은 명시적 값 → profile metadata → family/model matcher 순으로 resolve합니다.
6. 최종 system prompt의 preset, core override 여부, SHA-256 hash를 `prompt.resolved`에 기록합니다.

### 아직 남은 범위

- 현재 내장 catalog는 Claude Code와 Codex profile에 집중되어 있습니다. 원격 model family 3개와 local/OpenAI-compatible endpoint conformance는 계획입니다.
- capability, data residency, context fit, 관측 품질, 예상 비용을 이용한 eligibility filter와 score 기반 policy는 아직 범용화되지 않았습니다.
- immutable catalog/policy snapshot, 전체 prompt component manifest, 암호화 prompt snapshot, `prompt.changed` event는 계획입니다.
- 병렬 invocation 사이의 원자적 budget reservation과 provider request ID 기반 authoritative cost reconciliation은 더 보강해야 합니다.

상세 수용 조건은 [제품 기획서의 모델 레지스트리와 결정적 라우팅](./docs/product/multi-llm-workflow-engine-plan.md#7-모델-레지스트리와-결정적-라우팅)을 참고하세요.

## 비용과 예산

`--budget <usd>`는 run의 budget cap을 설정하며 생략 시 현재 기본값은 USD 20입니다. 각 provider 호출 앞에서 `BudgetManager`가 run과 task의 남은 금액 중 더 엄격한 cap을 계산해 adapter에 전달합니다. 호출 뒤에는 usage와 rate table을 이용한 비용을 `costs` 및 `cost_ticks` 원장에 기록하고 run/task 누계를 같은 transaction에서 갱신합니다.

```bash
beaver run --budget 3.50 "작은 API 회귀를 고쳐줘"
beaver status
beaver costs
beaver costs --json
```

`status`는 원장의 실제 task 수와 비용 합계를 사용합니다. `costs`는 최근 run이 기본이며 run ID를 주면 provider/model별 call 수, input/output token, USD, budget 잔액을 출력합니다.

현재 preflight는 이미 기록된 비용을 기준으로 다음 invocation을 거부합니다. 여러 invocation이 정확히 동시에 시작될 때 예산을 미리 원자적으로 예약하는 기능은 아직 없으므로, 높은 병렬도에서는 각 호출이 시작 시점의 같은 잔액을 볼 수 있습니다. 이 경우의 oversubscription 방지가 다음 신뢰성 작업입니다.

## 설정

주요 환경 변수는 다음과 같습니다.

| 변수                               | 의미                                            |
| ---------------------------------- | ----------------------------------------------- |
| `BEAVER_DB`                        | CLI가 사용할 SQLite 경로 재정의                 |
| `BEAVER_PROVIDER`                  | 실행 공급자를 `claude-code` 또는 `codex`로 고정 |
| `BEAVER_NO_FALLBACK=1`             | 공급자 대체 실행 비활성화                       |
| `BEAVER_REFINER=llm`               | LLM 목표 정제 활성화                            |
| `BEAVER_PLANNER=llm`               | LLM 계획 생성 활성화                            |
| `BEAVER_REVIEWER=llm`              | LLM reviewer 활성화                             |
| `BEAVER_MAX_PARALLEL_TASKS=<n>`    | 병렬 작업 수 제한                               |
| `BEAVER_AUTO_APPROVE_PLAN=1`       | 계획 승인 자동 처리                             |
| `BEAVER_AUTO_CONFIRM_REFINEMENT=1` | 준비된 목표 정제 결과 자동 확인                 |
| `BEAVER_ALWAYS_ACCEPT=1`           | PRD reviewer 생략                               |
| `BEAVER_DISABLE_WIKI_HINTS=1`      | 체크포인트 위키 힌트 비활성화                   |
| `BEAVER_PARENT_RUN_ID=<id>`        | 후속 실행의 부모 실행 지정                      |

CLI의 `--provider`, `--model`, `--profile`, `--budget`이 있으면 해당 run request에 직접 반영됩니다. `--profile`은 `--provider` 또는 `--model`과 함께 사용할 수 없으며 잘못된 조합이나 알 수 없는 profile은 provider를 호출하기 전에 실패합니다.

공급자별 추가 인수 환경 변수는 디버깅 목적의 탈출구입니다. 정책을 약화할 수 있으므로 자동화에서 고정하기 전에 실제 실행 인수를 감사하세요.

## 저장 구조

기본 프로젝트 상태는 `<repository>/.beaver/`에 생성됩니다.

```text
.beaver/
├── beaver.db             # 실행, 이벤트, 체크포인트, 비용 관련 SQLite 원장
├── prd.md                # 확인된 PRD가 있을 때 생성
├── PROMPT.md             # 외부 에이전트로 넘길 수 있는 실행 문맥
├── worktrees/            # 격리 작업 공간
└── wiki/                 # 프로젝트 로컬 지식 문서
```

`events`가 실행 감사의 기준 원장입니다. 다른 테이블은 조회에 최적화된 상태 또는 향후 projection으로 취급합니다.

## 아키텍처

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
    ORCH --> DB["SQLite WAL · append-only events"]
    METER --> DB
    DB --> CLI
```

워크스페이스 구성은 다음과 같습니다.

| 패키지               | 책임                                                                |
| -------------------- | ------------------------------------------------------------------- |
| `packages/core`      | 상태 머신, 계획, 작업 실행, 공급자 어댑터, 정책, 체크포인트, SQLite |
| `packages/beaver-ai` | core를 조립하는 headless `Beaver` API                               |
| `packages/cli`       | 터미널 명령, 렌더링, 배포용 번들                                    |

## 개발

```bash
pnpm install --frozen-lockfile

# 소스 CLI
pnpm beaver --help
pnpm beaver status

# 전체 품질 게이트
pnpm check
```

`pnpm check`는 다음을 순서대로 실행합니다.

1. ESLint
2. Prettier 검사
3. 모든 workspace TypeScript 검사
4. Vitest 테스트
5. 터미널 CLI 번들

필요한 개별 명령은 `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, `pnpm build`입니다.

## 빌드와 릴리스

```bash
pnpm build
```

결과는 `packages/cli/dist/`에 생성됩니다.

- `bin.mjs`: 번들된 CLI
- `node` 또는 `node.exe`: 빌드에 사용한 Node 런타임
- `beaver` 또는 `beaver.cmd`: 실행 스크립트
- migrations, rate table, agent baseline, prompt, wiki template 등 런타임 데이터

launcher는 동봉된 Node가 현재 환경에서 실행되면 이를 우선하고, 실행할 수 없으면 `PATH`의 Node로 fallback합니다.

태그 `v*`가 push되면 GitHub Actions가 Windows, Linux, macOS용 터미널 아카이브를 빌드합니다. 각 빌드는 `pnpm check`를 먼저 통과해야 하며 릴리스 초안에 첨부됩니다.

로컬 smoke test 예시:

```bash
packages/cli/dist/node packages/cli/dist/bin.mjs --help
packages/cli/dist/beaver --help
packages/cli/dist/beaver models --json
```

Windows에서는 `packages\cli\dist\beaver.cmd --help`와 `packages\cli\dist\beaver.cmd models --json`을 사용합니다. smoke는 provider 호출 없이 CLI entry, bundled data, model/prompt registry를 함께 확인합니다.

## 안전 원칙

- 실행 상태 전이는 결정적 코드가 소유합니다. LLM이 상태나 정책을 임의로 만들지 않습니다.
- 현재 model selector는 명시적 설정, task hint, role, default 순서를 결정적으로 적용하고 선택과 prompt hash를 event로 남깁니다.
- reviewer는 에이전트 요약 대신 실제 Git diff를 전달받으며 malformed output과 evidence 누락에서 fail closed합니다.
- 자동 test/build 실행 결과를 포함한 완전한 evidence bundle과 capability/data policy 기반 eligibility filter는 아직 release gate입니다.
- 재시도, 대체 실행, 병렬성, 비용은 모두 상한이 있어야 합니다.
- 사람의 승인, 모델 선택, prompt hash, 도구 실행, 비용은 감사 가능한 이벤트로 남아야 합니다.
- 사용자 소유의 `AGENTS.md`나 `CLAUDE.md`를 자동으로 덮어쓰지 않습니다.

일부 원칙은 아직 목표 계약입니다. 신뢰 경로의 남은 작업과 단계별 release gate는 [제품 기획서](./docs/product/multi-llm-workflow-engine-plan.md)를 참고하세요.

## 기여

변경 전 관련 테스트를 먼저 확인하고, 동작 변경에는 회귀 테스트를 추가해 주세요. 제출 전 `pnpm check`를 실행하고 다음을 PR 설명에 남기는 것을 권장합니다.

- 변경한 실행 계약
- 실행한 검증 명령과 결과
- 새 이벤트, 환경 변수, migration 여부
- 예산·정책·재개·provider fallback에 미치는 영향

## 라이선스

MIT
