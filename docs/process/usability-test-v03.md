# 비개발자 3명 사용성 점검 절차서 및 증거 기록 템플릿 (V-03)

> **대목표:** G1 — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (에픽 V, `docs/plan/studio-plan.md` 9절, 10절)
> **핵심 가치:** **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.
> **이슈 링크:** `#235` (`[V-03] 비개발자 3명 사용성 점검`), 선행 `#186` (`L-03` 시작 프로젝트 3개), `#154` (`G-07` 에이전트 바 UI), 후속 `V-04` (점검에서 나온 P0 버그 수정), `V-05` (S1 Go 집계).
> **실사용 점검 현재 상태:** **`[확인 필요]`** — 비개발자 실사용 세션이 아직 0건 기록(`humanSessionsRecorded: 0`, `status: "unverified"`)된 상태다. 자동화 스튜디오 UX 스모크 테스트(`runStudioUsabilitySmokeHarness`)는 소프트웨어 경로 연결만 확인하며, 비개발자 3명 세션을 대체하지 않는다. 실제 3명의 세션 수행 후 결과를 `docs/research/usability-s1.md`에 기록한다.
> **점검 범위 한정 (필수 고지):** **이 점검은 사용성 점검이며 수요 검증이나 가격 조사가 아닙니다.** 비개발자 3명이 30분 안에 굴러가는 것을 만들 수 있는지만 확인합니다.

---

## 1. 목적 및 정직성 원칙 (V1 · V2 · V3 · V5)

1. **수요 검증·가격 조사 금지(범위 밖):** 이 점검은 "창업자가 아닌 사람이 Studio를 써서 굴러가는 것을 만들 수 있는가"만 본다. "돈을 낼 의향이 있는가", "이 제품이 필요한가" 같은 수요·가격 질문은 하지 않으며, 결과 문서(`docs/research/usability-s1.md`)에도 **"이것은 수요 검증이 아니다"** 문장을 반드시 남긴다.
2. **자동화 스모크와 사람 세션의 엄격한 분리:** `apps/studio/src/verification/usability-test.ts`의 `runStudioUsabilitySmokeHarness()`는 `executionKind: "automated-ux-smoke"`, `countsTowardHumanSessions: 0`을 반환한다. 자동화 스모크 통과는 절대 사람 세션 수에 합산하지 않으며 `status: "verified"`로 올릴 수 없다.
3. **미측정 항목의 `[확인 필요]` 유지:** 실제 비개발자 세션이 3건 미만(`humanSessionsRecorded < 3`)이면 연구 상태는 반드시 `unverified` 또는 `in_progress`로 두고, `honestyBannerKo`와 `goDecisionNoteKo`에 **`[확인 필요]`**를 유지한다.
4. **사람 수치·발언 날조 금지:** 첫 굴림까지 걸린 시간(`timeToFirstRollS`), 중앙값/평균, 참가자 발언(`participantQuoteKo`)은 실제 세션 관찰 전까지 절대 지어내지 않으며 미측정 값은 `null`과 `[확인 필요]`로 둔다.
5. **P0 결함의 즉시 이슈 등록(`V-04` 연계):** "굴러가는 것" 제작을 막는 P0 막힌 지점은 반드시 개별 GitHub 이슈 번호(`linkedIssueNumber`)를 등록해야 검증기(`validateUsabilityStudyRecord`)를 통과한다. DoD 밖 개선 사항은 고치지 않고 P1/P2 이슈로만 남긴다(`docs/process/done-definition.md` 8항).

---

## 2. 참가자 기준 및 S1 Go 통과 기준

- **모집 인원:** 처음 Kinetra를 보는 **비개발자 3명** (`USABILITY_REQUIRED_PARTICIPANTS = 3`, `isNonDeveloper: true`, `isFirstTimeUser: true`).
  - 허용 배경 분류(`PARTICIPANT_BACKGROUND_CATEGORIES`): `non_developer_designer`, `non_developer_student`, `non_developer_maker_hobbyist`, `non_developer_business_ops`, `non_developer_other`.
  - 창업자·개발자·이미 Studio를 사용해 본 사람은 제외한다.
- **세션 시간 제한:** 참가자당 **30분** (`USABILITY_SESSION_TIMEBOX_S = 1800 s`).
- **S1 Go 기준 (`docs/plan/studio-plan.md` 10절):**
  - 비개발자 3명 중 **2명 이상**(`USABILITY_GO_MIN_SUCCESS_COUNT = 2`)이 30분 안에 "굴러가는 것"을 만들어 1회 실행으로 확인한다.
  - 발견된 모든 P0 차단 지점에 GitHub 이슈 번호가 연결되어 있다.
  - S1 Go 시점까지 3명 점검을 마치지 못하면 `humanSessionsRecorded`와 `[확인 필요]` 상태를 그대로 `docs/decisions/s1-go.md`(`V-05`)에 기록한다.

---

## 3. 사전 준비 (진행자 체크리스트)

1. 검증 커밋 SHA 확인: `git rev-parse HEAD` (증거 레코드 `gitCommitSha`에 기록).
2. 세션 전 자동화 스튜디오 검증과 UX 스모크 테스트 통과 확인:
   ```bash
   pnpm --filter @kinetra/studio lint
   pnpm --filter @kinetra/studio test
   pnpm --filter @kinetra/studio build
   ```
3. 기본 시작 프로젝트(`data/starters/four-wheel-car.json`, `L-03`)와 에이전트 바(`G-07`)가 정상 동작하는 로컬 실행 환경을 띄워 둔다.
4. 화면 녹화·타이머를 준비하고, 참가자에게 아래 안내를 읽는다:
   - "테스트 대상은 참가자분이 아니라 이 소프트웨어입니다. 막히면 막힌 그대로 말씀해 주세요."
   - "이 점검은 사용성을 보는 자리이며, 구매 의사나 가격을 묻는 조사가 아닙니다."
   - "중간에 막히면 스스로 1~2분 시도해 보시고, 그래도 못 넘어가면 진행자가 힌트 수준(`minor_nudge`) → 구조(`moderator_rescue`) 순서로 기록하고 도와드립니다."

---

## 4. 30분 세션 진행 프로토콜 (7단계 여정)

각 단계 ID는 `apps/studio/src/verification/usability-test.ts`의 `USABILITY_JOURNEY_STEP_IDS` 및 자동화 스모크 하네스와 1:1 대응한다.

| 순서 | 단계 ID | 단계명 | 참가자 과제 | 관찰 기준 (성공 신호) | 굴림 필수 |
|---|---|---|---|---|---|
| 1 | `starter_open` | 시작 프로젝트 열기 | 4륜차 시작 프로젝트를 열고 화면 구성을 살펴본다 | 오류 없이 열리고 부품 목록·행성(지구)을 찾는다 | 예 |
| 2 | `inspect_part` | 부품 선택 및 인스펙터 확인 | 차체 또는 바퀴를 선택해 질량·재질·출처 배지를 본다 | 오른쪽 인스펙터에서 SI 단위와 값 배지(`시뮬`/`인용`/`사용자 선언`)를 확인한다 | 예 |
| 3 | `edit_design` | 설계 수정 | 재질 변경·부품 배치·파라미터 중 1건 이상을 직접 바꾼다 | 편집 명령이 반영되고 변경된 속성/배지를 확인한다 | 예 |
| 4 | `precheck_review` | 실행 전 점검(L0) 확인 | 실행 전 점검 목록에서 막는 오류나 정역학 경고를 본다 | `L0 해석 계산`과 "판정이 아닙니다" 문구를 보고 실행 가능 여부를 파악한다 | 예 |
| 5 | `preview_run` | 1회 미리보기 실행(L1) | 실행 모드로 전환해 1회 실행을 돌리고 굴러가는지 본다 | 차량이 실제로 굴러가고, 실행 중 편집 잠금과 "1회 실행. 판정이 아닙니다"를 본다 | 예 |
| 6 | `verdict_review` | 판정 카드(L2) 및 한계 확인 | 판정 모드에서 판정 카드·가정표·모델 밖·L3 문구를 본다 | 1회 실행(L1)과 몬테카를로 판정(L2)을 구분하고 "실물 검증 없음"을 인지한다 | 선택(시간 내) |
| 7 | `halo_export` | Halo 구성 및 영상 내보내기 | Halo 모드에서 4구간을 보고 mp4 한 번에 내보내기를 누른다 | 궤적 해시 불변(V4)과 필수 정직성 자막(V1)이 붙은 MP4가 생성된다 | 선택(시간 내) |

---

## 5. 막힌 지점 분류 및 이슈 등록 규칙

- **P0 (과제 차단, `V-04` 수정 대상):** 참가자가 진행자 구조(`moderator_rescue`) 없이는 30분 안에 "굴러가는 것"을 만들지 못하게 막은 결함·크래시·치명적 UI 혼선. 발견 즉시 개별 GitHub 이슈를 등록하고 `linkedIssueNumber`에 기입한다.
- **P1 (마찰 높음, 비차단):** 힌트(`minor_nudge`)나 시행착오 끝에 통과했으나 이해를 크게 늦춘 문제. 별도 이슈로 등록한다.
- **P2 (사소한 개선):** 용어·배치·문구 다듬기 등. 별도 이슈로 남기고 `V-04` 범위에는 넣지 않는다.

---

## 6. 코드 계약 및 보고서 생성기 (`apps/studio/src/verification/usability-test.ts`)

- **초기 정직 템플릿 생성:** `createUnverifiedUsabilityStudyTemplate({ studyId, gitCommitSha, automatedSmokeBaseline })`
  - 기본값: `status: "unverified"`, `humanSessionsRecorded: 0`, `[확인 필요]` 배너 및 "수요 검증이 아닙니다" 문구 포함.
- **검증기 (날조 방지 가드):** `validateUsabilityStudyRecord(record)`
  - `humanSessionsRecorded === sessions.length` 검증
  - `humanSessionsRecorded < 3`일 때 `status: "verified"` 거부 및 `[확인 필요]` 누락 거부
  - `notDemandValidationNoteKo`에 수요 검증 부인 문구 누락 거부
  - 개발자/재방문자 세션(`isNonDeveloper !== true` 또는 `isFirstTimeUser !== true`) 거부
  - 자동화 스모크 결과를 사람 세션으로 합산 시도(`countsTowardHumanSessions !== 0`) 거부
  - 미연결 P0 결함(`severity === "P0" && linkedIssueNumber === null`) 거부
- **Markdown 보고서 생성:** `formatUsabilityStudyMarkdown(record)` → `docs/research/usability-s1.md` 출력 형식 생성.
- **자동화 스튜디오 UX 스모크 하네스:** `runStudioUsabilitySmokeHarness({ project })`
  - `starter_open → inspect_part → edit_design → precheck_review → preview_run → verdict_review → halo_export` 7단계 전체 소프트웨어 경로를 실측 검증한다.

---

## 7. `docs/research/usability-s1.md` 기록 템플릿 (초기 `[확인 필요]` 상태)

실제 비개발자 3명 세션 완료 시 `formatUsabilityStudyMarkdown()` 출력 또는 아래 양식을 그대로 채워 `docs/research/usability-s1.md`에 저장한다.

```markdown
# S1 비개발자 3명 사용성 점검 결과 (V-03)

> **현재 상태:** **`[확인 필요]` 실사용 세션 미완료 (0/3명 기록)**
> **점검 범위 한정 (필수 고지):** 이 점검은 사용성 점검이며 수요 검증이나 가격 조사가 아닙니다. 비개발자 3명이 30분 안에 굴러가는 것을 만들 수 있는지만 확인합니다.

## 요약 지표
- 검증 커밋: [확인 필요]
- 기록된 비개발자 실사용 세션: 0 / 3명 ([확인 필요])
- 30분 내 '굴러가는 것' 제작 성공: [확인 필요] (S1 Go 기준: 3명 중 2명 이상)
- 첫 굴림까지 소요 시간 (중앙값 / 평균): [확인 필요] / [확인 필요]
- 등록된 막힌 지점 (전체 / P0): 0건 / P0 0건 ([확인 필요])

## 참가자별 기록
| 참가자 ID | 배경 | 일시 | 시작 프로젝트 | 30분 내 굴림 성공 | 첫 굴림까지 시간 | 1회 실행↔판정 구분 | 진행자 |
|---|---|---|---|---|---|---|---|
| P1 ([확인 필요]) | [확인 필요] | [확인 필요] | four-wheel-car | [확인 필요] | [확인 필요] | [확인 필요] | [확인 필요] |
| P2 ([확인 필요]) | [확인 필요] | [확인 필요] | four-wheel-car | [확인 필요] | [확인 필요] | [확인 필요] | [확인 필요] |
| P3 ([확인 필요]) | [확인 필요] | [확인 필요] | four-wheel-car | [확인 필요] | [확인 필요] | [확인 필요] | [확인 필요] |

## 막힌 지점 및 이슈 목록 (V-04 연계)
| ID | 참가자 | 단계 | 심각도 | 과제 차단 | 요약 | 이슈 / 수정 PR |
|---|---|---|---|---|---|---|
| - | - | - | - | - | [확인 필요] | - |
```
