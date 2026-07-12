<p align="center">
  <img src="Beaverdam.png" alt="댐을 짓는 비버, Beaverdam" width="320" />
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
  <a href="./README.md">English</a> · <strong>한국어</strong>
</p>

Beaver AI는 여러 LLM 코딩 에이전트가 하나의 Git 저장소에서 협업하도록 조율하는 **터미널 중심·로컬 우선 워크플로우 엔진**입니다. LLM 조언자가 오케스트레이터와 역할별 모델을 추천하면 사용자가 이를 승인한 뒤, 목표를 승인된 계획과 격리 작업으로 나눕니다. 변경은 Git worktree에서 실행하며 체크포인트, 토큰 사용량, USD 비용, 실행 이벤트를 SQLite에 기록합니다.

현재 제공되는 인터페이스는 터미널 CLI와 헤드리스 TypeScript API이며, 데스크톱 GUI는 제공하지 않습니다. 제품 방향은 [멀티 LLM 워크플로우 엔진 기획서](./docs/product/multi-llm-workflow-engine-plan.md)에, 기능의 정확한 정의·런타임 코드 종료 지점·훅 기반 터미널·개발 순서·객관적 도그푸딩 gate는 [기능 명세·런타임 종료 계약](./docs/product/beaver-capability-runtime-contracts.md)에 정리되어 있습니다.

## 현재 상태

이 저장소는 멀티 LLM 워크플로우 엔진으로 전환 중입니다. 기능은 아래 표의 구분에 따라 해석해 주세요.

| 상태          | 의미                                                                     |
| ------------- | ------------------------------------------------------------------------ |
| **사용 가능** | 현재 코드 경로와 테스트가 존재하며 터미널에서 호출할 수 있음             |
| **부분 구현** | 데이터 구조나 명령 인터페이스는 있으나 신뢰성 또는 연결 작업이 남아 있음 |
| **계획**      | 제품 사양과 수용 조건이 정의되었으나 아직 현재 기능으로 간주하지 않음    |

| 영역                 | 상태      | 현재 범위                                                                                                                                           |
| -------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 터미널 CLI           | 사용 가능 | 실행·목표 정제·상태 확인·이벤트 추적·비용·모델 목록·체크포인트·중단·위키 질의                                                                       |
| 헤드리스 API         | 사용 가능 | `Beaver.init()`과 `Beaver.run()`으로 초기화·실행. `run()`은 `RunOutcome`을 반환하며 라우팅·중단 신호 입력 지원                                      |
| 실행 제어            | 부분 구현 | 결정적 고정 상태 머신, 작업 원장, 제한된 재시도, 최종 승인, Ctrl-C 중단. dependency readiness는 병렬 경로에서만 강제됨                              |
| 공급자 연결          | 사용 가능 | Claude Code CLI와 Codex CLI 어댑터, 현재 item/turn JSONL 출력 형식 처리                                                                             |
| LLM 보조 모델 라우팅 | 사용 가능 | 카탈로그 안에서 오케스트레이터와 6개 역할의 모델을 추천하고 명시적인 `model-route-approval`을 거침. 승인 라우트가 작업 힌트보다 우선                |
| 모델별 프롬프트      | 사용 가능 | senpi를 참고한 실행 core·계열 preset 해석에 Beaver 정책·역할 합성을 추가. 구성요소 해시, 전달 방식, 최종 SHA-256 기록                               |
| Git 격리             | 부분 구현 | Plan·PRD 모두 작업별 worktree를 사용하고 실제 diff를 수집하며, 성공 시 자동 커밋·병합. 공통 스케줄러 통합은 남음                                    |
| 체크포인트           | 사용 가능 | TTY에서 같은 터미널 입력, SQLite 영속 저장, 모델 라우트 승인, 별도 `checkpoints`/`answer` 명령                                                      |
| 로그                 | 사용 가능 | 추가 전용 이벤트 ID 커서 기반 `logs --follow`. 실행 종료 뒤 남은 이벤트까지 출력하고 종료                                                           |
| 재개                 | 부분 구현 | `resume` 명령은 상태를 `RUNNING`으로만 변경. 스케줄러 재실행은 계획                                                                                 |
| 토큰·비용 계산       | 사용 가능 | `MeteredProviderAdapter`와 `CostLedger`가 호출별 입출력 토큰과 계산된 USD 비용을 관측 원장에 기록                                                   |
| 검토 근거            | 부분 구현 | Plan LLM 검토는 `BEAVER_REVIEWER=llm`일 때 활성화. PRD 작업 검토는 `--always-accept`를 쓰지 않으면 기본 활성화. 테스트·빌드 결과를 묶은 근거는 남음 |
| 범용 워크플로우 DSL  | 계획      | 버전 고정 그래프, 노드별 시도 기록, 영속 스케줄러 재개, 조건 분기, 상한이 있는 맵 실행                                                              |

문서에서 **계획**으로 표시된 항목은 구현이 완료되었다는 의미가 아닙니다.

프롬프트 합성·전달은 Beaver-on-Beaver 결정적 평가 3회와 Claude Code·Codex 실모델 각 1회로 확인했습니다. 결과는 [2026-07-11 senpi식 프롬프트 도그푸딩 보고서](./docs/evals/senpi-prompt-dogfood-2026-07-11.md)에서 확인할 수 있습니다. 이는 전달 적합성 근거이며 prompt injection 보안이나 모델 품질 benchmark가 아닙니다. benign/adversarial matched corpus, 독립 grader, 신뢰구간, provider matrix, release gate는 [객관적 도그푸딩 계획](./docs/product/beaver-capability-runtime-contracts.md#8-senpi식-프롬프트-도그푸딩-계획)에 정의했습니다.

### 미완료 영역 구현 경로

위 상태 표시는 각 승격 기준을 충족할 때까지 바꾸지 않습니다. 구현은 원자적 typed event/checkpoint 원장, immutable workflow IR, epoch로 fencing한 node attempt·effect receipt, Plan·PRD 실행 통합, 검증 근거와 invocation snapshot, guard/subscriber 기반 터미널, 실제 resume·fork, 전체 DSL 순서로 진행합니다.

| 순서 | 영역                | 구체적 산출물                                                                                   | **사용 가능** 승격 기준                                                                     |
| ---- | ------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1    | 런타임 원장         | forward v8 schema, typed event, 원자적 projection·checkpoint, legacy bridge                     | fault injection이 event와 projection/checkpoint를 분리하지 못하고 v7 data도 조회됨          |
| 2    | 범용 워크플로우 DSL | versioned compiler, typed reference, capability feasibility, 불변 workflow version·IR hash      | 잘못된 graph와 불가능한 정책이 worker 호출 전에 실패하고 Plan·PRD가 같은 IR로 compile됨     |
| 3    | 영속 scheduler      | node attempt, epoch-fenced lease, exact invocation snapshot, guard decision, effect receipt     | 동시 claim·stale writer test를 통과하고 uncertain effect를 자동 재시도하지 않음             |
| 4    | Git 격리            | Plan·PRD 공통 executor, 단일 workspace/integration 계약, 실패 attempt artifact 보존             | 두 흐름이 같은 attempt engine을 쓰고 결정적 병합, 충돌 복구, cleanup, 통합 후 검증을 통과함 |
| 5    | 검토 근거           | base/head·diff hash, allowed-path 검사, bounded lint/test/build 결과, artifact manifest·verdict | 모든 성공 task에 필수 근거가 있고 누락·변조된 근거와 통합 후 검증 실패가 pass하지 않음      |
| 6    | 호출 provenance     | catalog, route, prompt/context, harness, usage snapshot과 alias drift 처리                      | 모든 provider call에서 attempt부터 usage까지 완전한 인과 chain을 조회할 수 있음             |
| 7    | 훅 기반 터미널      | 공통 effect guard, ledger follower, 단일 event loop, read-only `inspect` projection             | 모든 privileged path가 guard를 거치고 renderer 실패가 run을 바꾸지 않음                     |
| 8    | 재개와 fork         | 실제 scheduler replay, cancellation fencing, checkpoint 복원, 불변 fork lineage·compare         | process-kill test에서 effect 중복·승인 손실이 없고 fork가 원본 run을 바꾸지 않음            |

issue 단위 백로그, migration, kill/replay matrix, 훅 계약, 객관적 도그푸딩 gate는 [기능 명세·런타임 종료 계약](./docs/product/beaver-capability-runtime-contracts.md)에 정의했고, [엔진 기획서](./docs/product/multi-llm-workflow-engine-plan.md#115-current-status-completion-backlog)는 phase 단위 지도를 유지합니다.

## 빠른 시작

### 준비물

- Node.js 22.6 이상
- pnpm 10 이상
- Git
- 다음 중 하나 이상을 설치하고 로그인
  - [Claude Code CLI](https://code.claude.com/docs/en/setup)
  - [Codex CLI](https://github.com/openai/codex)

### 소스에서 실행

```bash
git clone https://github.com/ashmoonori-afk/Beaver-AI.git
cd Beaver-AI
pnpm install --frozen-lockfile
pnpm check
```

작업할 Git 저장소의 루트로 이동한 뒤 Beaver를 초기화하고 목표를 실행합니다. 대상 저장소에는 유효한 `HEAD`, 즉 최소 한 개의 커밋이 있어야 합니다.

```bash
cd /path/to/your-repository
/path/to/Beaver-AI/packages/cli/dist/beaver init
/path/to/Beaver-AI/packages/cli/dist/beaver run "상태 확인 엔드포인트를 추가하고 테스트해 줘"
```

Windows에서는 같은 위치의 `beaver.cmd`를 사용합니다. `pnpm check` 또는 `pnpm build`가 `dist/` 실행 파일을 만들며, 이 실행 파일을 실행하면 그 시점의 현재 디렉터리가 대상 저장소로 인식됩니다.

커밋을 마친 깨끗한 브랜치에서 시작하세요. Beaver는 성공한 작업을 커밋하고 `--no-ff`로 통합합니다. 충돌을 해결할 때 저장소 루트에서 변경을 스테이징하므로, 무관한 변경이 남아 있으면 함께 포함될 수 있습니다. `beaver init`은 현재 디렉터리의 `.git`만 확인하며 상위 저장소를 찾아 올라가지 않습니다.

Beaver는 대상 저장소의 `.beaver/` 아래에 SQLite 데이터베이스, PRD, worktree, 위키 등 로컬 실행 상태를 저장합니다. 대상 저장소의 `.gitignore`를 자동으로 수정하지는 않으므로, 민감할 수 있는 이 실행 상태를 일부러 버전 관리에 포함할 게 아니라면 `.beaver/`를 직접 추가하세요.

`beaver refine`과 `beaver wiki ask`는 현재 Claude Code 어댑터를 직접 호출합니다. 실행 작업을 Codex에 맡기더라도 이 두 명령을 쓰려면 Claude Code가 필요합니다.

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
./Start-Beaver.sh run "실패한 결제 테스트를 진단하고 최소 수정해 줘"
```

이 스크립트는 Beaver 소스 저장소 자체를 기준으로 동작합니다. 다른 저장소를 대상으로 실행할 때는 앞의 `packages/cli/dist/beaver` 절대 경로 형식을 사용하세요.

## 터미널 워크플로우

```mermaid
flowchart LR
    A["목표"] --> B["LLM 모델 추천"]
    B --> C["model-route-approval"]
    C --> D["정제 / 계획"]
    D --> E["계획 승인"]
    E --> F["격리 작업 실행"]
    F --> G["근거 검토"]
    G -->|재시도| F
    G --> H["통합"]
    H --> I["최종 승인"]
    I --> J["실행 완료"]
```

일반적인 흐름은 다음과 같습니다.

1. `beaver init`으로 대상 저장소의 로컬 원장을 준비합니다.
2. `beaver run "<goal>"`로 실행을 시작합니다. 먼저 부트스트랩 조언자가 활성 카탈로그에서 오케스트레이터와 역할별 모델을 추천합니다.
3. `model-route-approval`에서 추천안을 승인합니다. 이 단계를 통과하기 전에는 실제 목표 정제, 계획, 작업을 시작하지 않습니다.
4. TTY에서 실행하면 이후 승인 체크포인트가 같은 터미널에 표시됩니다. `answer>` 프롬프트에 허용된 응답을 입력합니다.
5. 실행 중 `beaver status`, `beaver logs --follow`, `beaver costs`로 작업, 이벤트, 토큰 사용량, 비용을 조회할 수 있습니다.
6. 실행 중인 프로세스에서 Ctrl-C를 누르면 현재 공급자와 체크포인트 대기를 중단합니다. `beaver abort <run-id>`는 데이터베이스의 실행 상태만 `ABORTED`로 바꾸며, 다른 프로세스에서 실행 중인 공급자를 종료하지는 못합니다.

프로세스 사이의 실행 잠금은 없습니다. `abort`나 `--replace-active`를 쓰기 전에 원래 프로세스를 Ctrl-C로 중단하세요. 그렇지 않으면 공급자 호출이나 Git 작업이 새 실행과 겹칠 수 있고, 이전 프로세스가 나중에 데이터베이스의 종료 상태를 다시 덮어쓸 수도 있습니다.

체크포인트는 SQLite에 계속 저장되므로 다른 터미널에서도 `beaver checkpoints`와 `beaver answer`를 사용할 수 있습니다. 일반 실행에서는 같은 터미널의 대화형 루프가 이를 직접 처리합니다.

stdin이 TTY가 아닌 CI, 파이프, 백그라운드 실행에서는 승인을 실수로 건너뛰지 않도록 기본적으로 시작 자체를 거부합니다. `--auto-approve`를 쓰면 non-TTY 실행을 허용하고 `goal-refinement`, `plan-approval`, `final-review`를 자동 처리하지만, 모델 라우트는 의도적으로 승인하지 않습니다. 추천된 카탈로그 라우트를 대화형 응답 없이 승인해도 되는 자동화에서만 별도 `--approve-model-routes`를 사용하세요. 충돌이나 에스컬레이션 체크포인트는 여전히 대기 상태로 남을 수 있습니다.

```bash
# 대화형 실행
beaver run "결제 모듈의 실패 테스트를 고쳐 줘"

# non-TTY 자동화: 두 승인 범위를 별도로 활성화
beaver run --auto-approve --approve-model-routes "문서 링크를 검증해 줘" </dev/null
```

## CLI 명령

개발 체크아웃에서는 아래 예시의 `beaver`를 `pnpm beaver`로 바꿔 실행할 수 있습니다. pnpm 10에서는 인수 앞에 별도의 `--`를 넣지 않습니다.

| 명령                                              | 설명                                                                                                         | 상태                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------- |
| `beaver init`                                     | 현재 Git 저장소에 `.beaver/`와 SQLite 스키마를 만들고 공급자 CLI 확인                                        | 사용 가능                       |
| `beaver run "<goal>"`                             | 같은 터미널 체크포인트 루프로 TTY 실행 시작. DB에 활성 실행이 있으면 거부하지만 프로세스 잠금은 없음         | 사용 가능                       |
| `beaver run --replace-active "<goal>"`            | 기존 실행을 `ABORTED`로 바꾸고 새 실행 시작. 다른 프로세스는 종료하지 않음                                   | 사용 가능                       |
| `beaver run --provider <provider> "<goal>"`       | 기본 공급자를 `claude-code` 또는 `codex`로 선택. 복구 가능한 실패에는 대체 실행 가능                         | 사용 가능                       |
| `beaver run --model <model> "<goal>"`             | 정확한 모델 재정의. `--provider`와 함께 사용 가능                                                            | 사용 가능                       |
| `beaver run --profile <profile-id> "<goal>"`      | 레지스트리 프로필 재정의. `--provider`/`--model`과 함께 사용할 수 없음                                       | 사용 가능                       |
| `beaver run --approve-model-routes "<goal>"`      | 대화형 입력 없이 카탈로그 기반 모델 추천을 명시적으로 승인. 일반 자동 승인과 별도 범위                       | 사용 가능, 자동화 전용          |
| `beaver run --auto-approve "<goal>"`              | non-TTY 실행을 허용하고 목표 정제·계획·최종 검토 승인 자동 처리                                              | 사용 가능, 자동화 전용          |
| `beaver run --auto-approve-final-review "<goal>"` | 이전 호출과의 호환용 플래그. 현재는 `--auto-approve`와 동일하게 처리                                         | 사용 가능, 자동화 전용          |
| `beaver run --always-accept "<goal>"`             | PRD 작업 검토를 생략                                                                                         | 사용 가능, 진단용 탈출구        |
| `beaver refine "<goal>"`                          | 구조화된 목표 정제 결과를 JSON으로 출력                                                                      | 사용 가능                       |
| `beaver status`                                   | 최근 실행의 `tasks` 테이블 작업 수, 누적 비용, 체크포인트 표시. `prd_tasks` 진행 상황은 완전히 반영하지 않음 | 사용 가능                       |
| `beaver logs [run-id] [--json]`                   | 이벤트 원장을 일반 텍스트 또는 NDJSON으로 출력                                                               | 사용 가능                       |
| `beaver logs [run-id] --follow [--json]`          | ID 커서 뒤의 이벤트를 폴링하고 종료 상태의 잔여 이벤트까지 출력                                              | 사용 가능                       |
| `beaver costs [run-id] [--json]`                  | 공급자·모델별 호출 수, 입출력 토큰, 계산된 USD 비용 출력                                                     | 사용 가능                       |
| `beaver models [--json]`                          | 프로필, 공급자·모델·계열, 품질 등급, 이동 별칭·오케스트레이터 표시, 기본값, 프롬프트 프리셋 출력             | 사용 가능                       |
| `beaver checkpoints [run-id]`                     | 대기 중인 체크포인트 표시                                                                                    | 사용 가능                       |
| `beaver answer <id> <response>`                   | 체크포인트에 응답                                                                                            | 사용 가능                       |
| `beaver resume <run-id>`                          | 중단된 실행 상태를 `RUNNING`으로 변경                                                                        | 부분 구현: 스케줄러 재실행 없음 |
| `beaver abort <run-id>`                           | 실행 상태를 `ABORTED`로 변경. 다른 프로세스는 종료하지 않음                                                  | 사용 가능                       |
| `beaver wiki ask "<question>"`                    | 프로젝트 로컬 위키를 질의하고 출처 문서를 JSON으로 출력                                                      | 사용 가능                       |

모든 명령에는 전역 `--no-color`를 사용할 수 있습니다.

### 실행 예시

```bash
# 따옴표를 사용하면 셸에 상관없이 목표 경계가 명확합니다.
beaver run "TypeScript 타입 오류를 고치고 관련 회귀 테스트를 추가해 줘"

# 사용 가능한 프로필과 프롬프트 프리셋을 먼저 확인합니다.
beaver models
beaver models --json

# 추천 후보를 명시적 공급자, 모델, 프로필로 제한합니다.
beaver run --provider codex --model codex "SQLite 마이그레이션을 점검해 줘"
beaver run --profile claude-code/sonnet-4.6 "인증 경계를 검토해 줘"

# LLM 기반 목표 정제와 계획을 켭니다.
BEAVER_REFINER=llm BEAVER_PLANNER=llm beaver run "인증 모듈을 정리해 줘"

# 실행 이벤트와 비용을 추적합니다.
beaver logs r-example --follow --json
beaver costs r-example
beaver costs r-example --json
```

`BEAVER_REFINER=llm`과 `BEAVER_PLANNER=llm`을 설정하지 않으면 일반 실행은 단일 작업 스텁 계획을 사용합니다. Plan 검토도 `BEAVER_REVIEWER=llm`으로 따로 켜야 합니다. PRD 작업 검토는 `--always-accept`를 지정하지 않는 한 기본으로 실행됩니다.

## 체크포인트

체크포인트는 사용자 확인 전에는 실행을 진행하면 안 되는 지점을 SQLite에 기록합니다. 스키마가 지원하는 종류가 현재 표준 실행 경로에서 실제로 생성되는 종류보다 많습니다.

| 종류                        | 현재 연결 상태                                                                   | 실제 응답 처리                                                                                         |
| --------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `model-route-approval`      | 부트스트랩 조언자가 오케스트레이터·역할별 라우트를 추천한 뒤 실제 계획 전에 생성 | `approve`, `reject`, `comment:<text>`                                                                  |
| `goal-refinement`           | LLM 목표 정제에서 생성                                                           | `approve`, `reject`, `comment:<text>`                                                                  |
| `plan-approval`             | Plan 실행 전에 생성                                                              | `approve`, `reject`, `comment:<text>`                                                                  |
| `merge-conflict`            | 통합 충돌 뒤에 생성                                                              | `resolve`, `resolved`, `continue`면 진행. 그 밖의 비어 있지 않은 입력은 중단                           |
| `escalation`                | 검토 에스컬레이션은 응답을 기다림. 인계 검증 실패 뒤에는 정보성 체크포인트 생성  | 검토에는 `approve`, `approved`, `yes`가 진행 응답. 인계 체크포인트로 이미 실패한 실행을 재개할 수 없음 |
| `final-review`              | 통합 뒤에 생성                                                                   | `approve`, `reject`, `comment:<text>`                                                                  |
| `goal-clarification`        | 지원 어휘이며 표준 조립에서는 생성하지 않음                                      | 비어 있지 않은 자유 입력                                                                               |
| `risky-change-confirmation` | 훅과 스키마만 지원. 표준 조립에는 연결 안 됨                                     | `approve`, `reject`, `comment:<text>`                                                                  |

```bash
beaver checkpoints
beaver answer cp-example approve
beaver answer cp-example "comment:공개 API는 유지하고 내부 구현만 변경해 줘"
```

TTY의 같은 터미널 프롬프트에는 `approve`, `reject`, `comment 설명`처럼 입력할 수 있습니다. `comment 설명`은 내부에서 `comment:설명`으로 정규화되며, 잘못된 응답은 오류를 보여준 뒤 다시 묻습니다.

`--auto-approve`는 `goal-refinement`, `plan-approval`, `final-review`만 자동 처리하며 `model-route-approval`에는 절대 응답하지 않습니다. 모델 라우트 승인은 사람 또는 전용 `--approve-model-routes` 플래그가 맡습니다. `--always-accept`는 PRD 검토 호출 자체를 건너뜁니다. 각 플래그의 범위가 다르므로 재현 가능한 테스트 데이터나 완전히 격리된 자동화가 아니라면 기본값을 유지하세요.

## 모델 선택과 프롬프트

### 구현된 동작

실제 목표 정제, 계획, 작업 실행에 앞서 부트스트랩 조언자가 목표와 활성 모델 카탈로그를 받습니다. 조언자는 오케스트레이터와 `planner`, `coder`, `reviewer`, `tester`, `integrator`, `summarizer`의 구조화된 추천을 반환합니다. 추천안은 카탈로그를 기준으로 스키마 검증한 뒤 영속 `model-route-approval` 체크포인트에 기록합니다. 승인하면 실행 라우트로 고정하고, 거절하면 실행을 중단하며, 의견을 남기면 추천안을 다시 요청합니다.

부트스트랩 호출은 운영체제 임시 디렉터리에서 조언자 전용 프롬프트로 실행합니다. 내장 Claude Code·Codex 전송 계층은 읽기 전용 작업 공간 권한을 적용하고 호출 뒤 임시 디렉터리를 삭제하며, 승인 전에는 일반 구현 에이전트 프롬프트를 합성하지 않습니다. 승인된 오케스트레이터 프로필은 활성화된 목표 정제 같은 제어 영역을 맡고, 별도로 승인된 `planner` 프로필은 LLM 계획 생성을 맡습니다.

부트스트랩 조언자는 활성화된 프론티어 등급 오케스트레이터를 우선합니다. 명시적인 실행 제약에서 허용되고 사용할 수 있다면 내장 1순위는 이동 별칭인 `claude-code/best`입니다. Anthropic은 `best`를 현재 사용할 수 있는 가장 강력한 모델 별칭으로 설명하며 별칭이 시간에 따라 바뀔 수 있다고 안내합니다. 자세한 내용은 [Claude Code 모델 설정](https://code.claude.com/docs/en/model-config)을 참고하세요. 재현 가능한 고정 실행에는 정확한 모델 이름을 사용할 수 있습니다.

승인 뒤 모델 라우터는 공급자를 호출하거나 작업을 재시도할 때마다 라우팅을 다시 계산합니다. 다음 우선순위에서 가장 먼저 존재하는 선택자 하나만 사용합니다.

1. `--model`, `--profile`, `--provider`와 `--model`의 조합 또는 이에 해당하는 헤드리스 요청의 정확한 모델·프로필 재정의
2. 역할에 대해 승인된 추천 라우트
3. Plan 작업의 `providerHint` / `modelHint`
4. 역할별 라우팅
5. 레지스트리 전역 기본값

따라서 승인된 역할 라우트는 작업에 적힌 힌트보다 우선합니다. 우선순위가 높은 선택자가 잘못되면 낮은 우선순위로 조용히 넘어가지 않고 오류로 종료합니다. 레지스트리의 대체 기본 라우팅은 다음과 같습니다.

공급자만 지정한 `--provider` 또는 헤드리스 선택자는 조언자가 볼 후보 카탈로그를 제한할 뿐, 승인된 역할별 모델 선택을 공급자 기본값으로 덮어쓰지 않습니다. 복구 가능한 공급자 실패가 발생하면 Beaver는 마지막으로 호출한 라우트를 기준으로 반대 공급자에 제한된 새 실행을 한 번만 시작하고, 그 대체 실행에서도 모델 라우트 승인을 새로 받습니다.

| 역할                                                        | 기본 프로필              |
| ----------------------------------------------------------- | ------------------------ |
| `coder`                                                     | `codex/default`          |
| `planner`, `reviewer`, `tester`, `integrator`, `summarizer` | `claude-code/sonnet-4.6` |

`beaver models`는 현재 내장된 프로필, 품질 등급, 오케스트레이터 적격성, 확정된 프롬프트 프리셋을 보여 줍니다. 각 선택은 `source`, `role`, `task`, `profile`, `provider`, `model`과 함께 `model.route.selected` 이벤트로 기록됩니다. 복구 가능한 공급자 대체 실행은 `agent.provider.fallback`을 남깁니다.

senpi의 모델 프리셋 구조를 참고한 프롬프트 합성기도 현재 호출 경로에 연결되어 있습니다.

1. 버전이 있는 교체 불가능 Beaver 정책 envelope를 항상 첫 컴포넌트로 사용합니다.
2. 공통 실행 core를 더하며, 예외 preset은 이 core만 교체할 수 있고 정책 envelope는 교체할 수 없습니다.
3. 모델 계열의 짧은 `tuningSection`과 선택된 역할 contract를 순서대로 더합니다.
4. preset은 명시적 값 → 프로필 metadata → 계열·모델 matcher 순으로 확정합니다.
5. 모든 invocation과 retry에서 합성을 다시 계산합니다.
6. 원문을 포함하지 않는 구성요소 순서·버전·개별 해시 manifest를 기록합니다.
7. Beaver가 합성한 최종 SHA-256과 해시 범위를 기록합니다. Claude Code는 `system-append`, Codex는 `user-prefix`로 전달합니다.

### 아직 남은 범위

- 현재 내장 카탈로그는 Claude Code와 Codex 프로필에 집중되어 있습니다. 원격 모델 계열 3개와 로컬·OpenAI 호환 엔드포인트 적합성 검증은 계획 단계입니다.
- 기능, 데이터 소재지, 문맥 적합성, 관측 품질을 이용한 적격성 필터와 점수 기반 정책은 아직 범용화되지 않았습니다.
- 변경 불가능한 카탈로그·정책 스냅샷, 암호화 프롬프트 스냅샷, 프로젝트·조직 override, `prompt.changed` 이벤트는 계획 단계입니다.
- 공급자 요청 ID를 이용한 확정 사용량·비용 대조는 더 보강해야 합니다.

상세 수용 조건은 [제품 기획서의 모델 레지스트리와 결정적 라우팅](./docs/product/multi-llm-workflow-engine-plan.md#7-모델-레지스트리와-결정적-라우팅)을 참고하세요.

## 토큰·비용 계산

각 공급자 호출이 끝나면 `MeteredProviderAdapter`가 보고된 사용량을 검증하고 요율표로 USD 비용을 계산합니다. `CostLedger`는 호출을 `costs`에, 실시간 증분을 `cost_ticks`에 추가하고 같은 계산 데이터로 실행·작업 누계를 갱신합니다.

```bash
beaver status
beaver costs
beaver costs --json
```

`status`는 원장의 실제 작업 수와 비용 합계를 사용합니다. `costs`는 최근 실행을 기본으로 조회하며, 실행 ID를 지정하면 공급자·모델별 호출 수, 입력·출력 토큰, 계산된 USD 비용을 보여 줍니다.

## 설정

주요 환경 변수는 다음과 같습니다.

| 변수                               | 의미                                                                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `BEAVER_DB`                        | run/refine/status/logs/checkpoints/costs/answer/resume/abort의 SQLite 경로 재정의. `init`과 `wiki ask`는 `<cwd>/.beaver/beaver.db` 사용 |
| `BEAVER_PROVIDER`                  | 기본 실행 공급자 선택. 비활성화하지 않으면 대체 실행 적용                                                                               |
| `BEAVER_NO_FALLBACK=1`             | 공급자 대체 실행 비활성화                                                                                                               |
| `BEAVER_REFINER=llm`               | LLM 목표 정제 활성화                                                                                                                    |
| `BEAVER_PLANNER=llm`               | LLM 계획 생성 활성화                                                                                                                    |
| `BEAVER_REVIEWER=llm`              | Plan 경로 LLM 검토 활성화. PRD 작업 검토는 별도이며 기본 활성화                                                                         |
| `BEAVER_MAX_PARALLEL_TASKS=<n>`    | 병렬 작업 수를 1~16으로 제한. 잘못된 값이나 0 이하는 1로 처리                                                                           |
| `BEAVER_AUTO_APPROVE_PLAN=1`       | 계획 승인 자동 처리                                                                                                                     |
| `BEAVER_AUTO_CONFIRM_REFINEMENT=1` | 준비된 목표 정제 결과 자동 확인                                                                                                         |
| `BEAVER_ALWAYS_ACCEPT=1`           | PRD 검토 생략                                                                                                                           |
| `BEAVER_DISABLE_WIKI_HINTS=1`      | 체크포인트 위키 힌트 비활성화                                                                                                           |
| `BEAVER_PARENT_RUN_ID=<id>`        | 후속 실행의 부모 실행 지정                                                                                                              |

CLI에 `--provider`, `--model`, `--profile`을 지정하면 해당 실행의 추천 범위를 제한합니다. `--profile`은 `--provider` 또는 `--model`과 함께 사용할 수 없습니다. 조합이 잘못되었거나 프로필을 찾을 수 없으면 실제 작업 전에 실패합니다.

공급자별 추가 인수 환경 변수는 디버깅용 탈출구입니다. 정책을 약화할 수 있으므로 자동화에 고정하기 전에 실제 실행 인수를 점검하세요.

## 저장 구조

기본 프로젝트 상태는 `<repository>/.beaver/`에 생성됩니다.

```text
.beaver/
├── beaver.db             # 실행, 이벤트, 체크포인트, 비용 관련 SQLite 원장
├── prd.md                # 확인된 PRD가 있을 때 생성
├── PROMPT.md             # 외부 에이전트로 넘길 수 있는 실행 문맥
├── worktrees/            # 격리된 작업 공간
└── wiki/                 # 프로젝트 로컬 지식 문서
```

`runs`, `tasks`, `checkpoints`는 실행 상태를 보관합니다. `events`는 추가 전용 감사 이력이며, 추가 전용 `costs`가 호출별 비용의 기준 원장입니다. `cost_ticks`는 실시간 증분을 제공합니다.

## 아키텍처

```mermaid
flowchart TB
    CLI["터미널 CLI"] --> API["beaver-ai 헤드리스 API"]
    API --> ADVISOR["프론티어 우선 모델 조언자"]
    ADVISOR --> APPROVAL["model-route-approval"]
    APPROVAL --> ORCH["결정적 오케스트레이터"]
    ORCH --> ROUTE["역할·작업별 모델 라우터"]
    ROUTE --> PROMPT["공통 코어 · 모델 튜닝 · 역할 프롬프트"]
    PROMPT --> METER["비용 계측 공급자 어댑터"]
    METER --> ADAPTERS["Claude Code · Codex 어댑터"]
    ORCH --> POLICY["모델 승인 · 샌드박스 · 체크포인트 정책"]
    ORCH --> GIT["Git worktree · 통합"]
    ORCH --> DB["SQLite WAL · 실행 상태 · 추가 전용 감사/비용"]
    METER --> DB
    DB --> CLI
```

워크스페이스 구성은 다음과 같습니다.

| 패키지               | 역할                                                                |
| -------------------- | ------------------------------------------------------------------- |
| `packages/core`      | 상태 머신, 계획, 작업 실행, 공급자 어댑터, 정책, 체크포인트, SQLite |
| `packages/beaver-ai` | 코어 구성요소를 조립하는 헤드리스 `Beaver` API                      |
| `packages/cli`       | 터미널 명령, 렌더링, 배포용 번들                                    |

## 개발

```bash
pnpm install --frozen-lockfile

# 소스 CLI
pnpm beaver --help
pnpm beaver models

# 전체 품질 게이트
pnpm check
```

`pnpm check`는 다음 검사를 순서대로 실행합니다.

1. ESLint
2. Prettier 검사
3. 모든 워크스페이스의 TypeScript 검사
4. Vitest 테스트
5. 터미널 CLI 번들

필요할 때는 `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, `pnpm build`를 개별 실행할 수 있습니다.

## 빌드와 릴리스

```bash
pnpm build
```

결과는 `packages/cli/dist/`에 생성됩니다.

- `bin.mjs`: 번들된 CLI
- `node` 또는 `node.exe`: 빌드에 사용한 Node 런타임
- `beaver` 또는 `beaver.cmd`: 실행 스크립트
- 마이그레이션, 요율표, 에이전트 기준선, 프롬프트, 위키 템플릿 등 런타임 데이터

실행 스크립트는 동봉된 Node가 현재 환경에서 실행되면 이를 우선 사용하고, 실행할 수 없으면 `PATH`의 Node로 대체 실행합니다.

`v*` 태그를 푸시하면 GitHub Actions가 Windows, Linux, macOS용 터미널 아카이브를 빌드합니다. 각 빌드는 먼저 `pnpm check`를 통과해야 하며 결과물은 릴리스 초안에 첨부됩니다.

로컬 스모크 테스트 예시:

```bash
node packages/cli/dist/bin.mjs --help
packages/cli/dist/beaver --help
packages/cli/dist/beaver models --json
```

Windows에서는 `packages\cli\dist\beaver.cmd --help`와 `packages\cli\dist\beaver.cmd models --json`을 사용합니다. 동봉된 Node 런타임을 직접 실행하는 방식은 공식 릴리스 아카이브를 기준으로 합니다. 로컬 빌드에는 다른 환경에서 실행되지 않는 플랫폼 전용 Node 바이너리가 들어 있을 수 있습니다. 스모크 테스트는 공급자를 호출하지 않고 CLI 진입점, 번들 데이터, 모델·프롬프트 레지스트리를 함께 확인합니다.

## 안전 원칙

- 실행 상태 전이는 결정적 코드만 관리합니다. LLM이 상태나 정책을 임의로 만들지 않습니다.
- 부트스트랩 조언자가 카탈로그 안에서 모델을 추천하면 실행은 `model-route-approval`에서 기다립니다. 이후 선택기는 명시적 설정, 승인된 역할 라우트, 작업 힌트, 역할 대체값, 레지스트리 기본값 순서를 결정적으로 적용하고 선택 결과와 프롬프트 해시를 이벤트로 남깁니다.
- `BEAVER_REVIEWER=llm`으로 Plan 검토를 켜면 검토 모델은 작업 계약, 에이전트 요약, 실제 Git diff, 검증 출력과 산출물을 받습니다. 공급자 오류와 형식이 잘못된 검토 출력은 재시도로 처리합니다. 근거가 없을 때 재시도하라는 규칙은 프롬프트에만 있으며 코드가 구조적으로 강제하지는 않습니다. PRD 작업 검토는 `--always-accept`를 쓰지 않는 한 기본으로 실행됩니다.
- 자동 테스트·빌드 실행 결과를 포함한 완전한 근거 묶음과 기능·데이터 정책 기반 적격성 필터는 아직 릴리스 기준으로 남아 있습니다.
- 재시도, 대체 실행, 병렬성은 제한하며 토큰 사용량과 계산된 비용은 계속 관측합니다.
- 사용자 승인, 모델 선택, 프롬프트 해시, 도구 실행, 비용은 감사 가능한 이벤트로 남아야 합니다.
- 사용자 소유의 `AGENTS.md`나 `CLAUDE.md`를 자동으로 덮어쓰지 않습니다.

일부 원칙은 아직 목표 계약입니다. 신뢰 경로의 남은 작업과 단계별 릴리스 기준은 [제품 기획서](./docs/product/multi-llm-workflow-engine-plan.md)를 참고하세요.

## 기여

변경 전 관련 테스트를 먼저 확인하고, 동작 변경에는 회귀 테스트를 추가해 주세요. 제출 전 `pnpm check`를 실행하고 다음을 PR 설명에 남기는 것을 권장합니다.

- 변경한 실행 계약
- 실행한 검증 명령과 결과
- 새 이벤트, 환경 변수, 마이그레이션 여부
- 모델 승인·비용 계산·정책·재개·공급자 대체 실행에 미치는 영향

## 라이선스

패키지 메타데이터에는 MIT로 선언되어 있습니다. 저장소 루트의 `LICENSE` 파일은 아직 추가되지 않았습니다.
