# M-03 점수 규칙과 지식 게이트 재검토 결정 기록 (#241)

- 상태: **[제안] (M-03 재검토 결정 기록, 창업자 검토 대기).** 작성일: 2026-12-09.
- 관련 문서: [`docs/plan/studio-plan.md`](../plan/studio-plan.md) 1절·2절·9절·10절, [`docs/plan/history/final-plan.md`](../plan/history/final-plan.md) 5절, [`docs/research/benchmarks/kerbal-space-program.md`](../research/benchmarks/kerbal-space-program.md) D4~D6, [`docs/decisions/engine.md`](engine.md) 5.4절(H1/H2/H5).
- 구현 모듈: `packages/judge/src/kinetra_judge/mission_score_gates.py`, 테스트: `packages/judge/tests/test_mission_score_gates.py`.
- 대목표·핵심 가치: **G2** — 같은 프로젝트에 목표와 규칙을 얹어 미션과 게임, 열린 세계로 넓힌다. / **V1 정직한 판정**, **V2 상상에서 현실까지**, **V5 깨끗한 출처**.

---

## 1. 결론 요약

1. **점수 규칙 (M-03 DoD 1):** 공식 미션 점수는 **잡음(랜덤 가정 분포)을 적용한 N회 시드 몬테카를로 시뮬레이션의 `p_success`**(및 선택적 보수 지표 `ci_low`, 95% Wilson 신뢰구간 동반 공개)로만 산출한다.
   - 1회 미리보기 실행(`n = 1`), 잡음이 0개인 실행(`verdict.sampled == ()`), 또는 표본 수 미달(`n < min_samples`)은 점수 산출을 거부하고 `score_total = None`(`invalid_verdict`)을 반환한다. 날조 점수나 추정 대체값은 절대 내지 않는다.
   - 다중 시드 점수(`score_mission_seeds` / `aggregate_seed_verdicts`)는 서로 다른 시드의 결과를 **동일 요청 + 동일 `PlatformTag` (H1/H2/H5)** 조건에서만 통합하며, 시드별 비율을 평균하지 않고 전체 확정 표본 `(sum(n_met), sum(n_met + n_failed))`에서 통합 `p_success`와 95% Wilson 신뢰구간을 계산한다.
   - 자원 효율 보너스(`mass_kg`, `energy_j`, `power_w`, `cost_usd`, `parts`)는 실제 측정된 예산 활용률(`[0, 1]`)이 확인된 항목에만 부여하며(미측정·초과 항목은 `0.0`), 기본 설정(`scale_bonuses_by_reliability=True`)에서 신뢰도(`p_success` 또는 `ci_low`)를 곱해 운 좋은 저신뢰 경량 설계가 고신뢰 설계를 역전하지 못하게 한다.
2. **지식 게이트 재검토 결정 (M-03 DoD 2): 필수 진행 차단형 지식 게이트는 도입하지 않는다 (`optional_bet_search_budget_only`).**
   - S2 미션·게임 모드에서 "문제를 맞혀야 다음으로 넘어가는" 필수 지식 게이트는 **채택하지 않는다**.
   - 대신 사용자가 원할 때만 참여하는 **선택형 예측 내기(`PredictionBet`)** 규격을 제공하되, 영향 범위를 **탐색 예산 배율(optimizer evaluation budget multiplier)**로만 제한한다.
   - 예측 내기의 적중/실패는 물리 판정(`p_success`, `ci_low`, `ci_high`)이나 공식 미션 통과·점수(`alters_physical_verdict = False`, `bypasses_monte_carlo = False`)를 절대 바꾸지 않는다.

---

## 2. 왜 잡음 포함 N회 시드 `p_success` 점수 규칙인가

### 2.1 해결하려는 문제

- 1회 명목 실행이나 단일 운 좋은 시드에서 성공한 설계와, 지면 마찰·질량·구동 오차 같은 물리 불확실성 아래에서도 반복 성공하는 설계가 구분되지 않으면 미션·게임·리더보드(N-01)가 운 게임으로 변질된다.
- 반대로 효율 보너스(가벼운 질량, 적은 부품)가 신뢰도 점수보다 크거나 신뢰도와 무관하게 더해지면, 간신히 통과한 취약한 설계가 안정적인 설계보다 높은 점수를 받는 역전이 생긴다.

### 2.2 규칙의 불변 조건 (V1 / V5 / H1~H5)

| 항목 | 규칙 | 위반 시 동작 |
|---|---|---|
| 최소 표본 수 (V1) | `min_samples >= 2` (기본 `10`, J-04e `DEFAULT_MIN_SAMPLES`와 동일) | 스키마 생성 단계에서 거부 / 평가 시 `INVALID_VERDICT` (`score_total = None`) |
| 잡음 적용 필수 (M-03) | `require_applied_noise = True` 기본 — `len(verdict.sampled) >= 1` | 잡음 미적용 판정은 `INVALID_VERDICT` (`score_total = None`), 감사 경고·오류 출력 |
| 판단 불가 표본 (V1) | `n_undetermined / n_samples > max_undetermined_fraction` 또는 확정 표본 0개 | `UNDETERMINED` (`score_total = None`), 분모·사유 숨기지 않음 |
| 다중 시드 통합 | 중복 시드 금지, 동일 `PlatformTag`·`planet`·`definition_hash`·`goal_hash`·`assumptions_hash`·`duration_s`·`timestep_s`만 통합 | 위반 시 `ValueError` |
| 신뢰도 지표 | 기본 `p_success` (보수 모드 `ci_low` 선택 가능), 항상 95% Wilson CI 함께 기록 | — |
| 효율 보너스 (V5) | `weight * clamp(1 - utilization, 0, 1) * reliability` (`scale_bonuses_by_reliability=True`) | 미측정(`None`)·예산 초과(`> 1.0`) 항목은 무조건 `0.0` |
| 플랫폼 비교 (H2/H5, N-01 대비) | `compare_score_evaluations`는 동일 요청·동일 `PlatformTag`일 때만 `match`/`mismatch` 판정 | 다르면 `not_comparable` + 차이 필드 명시 |

### 2.3 감사기 (`audit_score_rule`)

미션 저작자가 점수 규칙을 설계할 때 아래 위험을 사전에 한국어 진단으로 경고·차단한다(`is_verdict = False`):
- `PREVIEW_RUN_REJECTED` / `INSUFFICIENT_SAMPLES`: 1회 미리보기 또는 `min_samples` 미달 판정
- `ZERO_NOISE_NOT_OFFICIAL`: `require_applied_noise=False` 또는 적용된 랜덤 가정 0건
- `BONUS_DOMINATES_RELIABILITY`: 효율 보너스 합계 > `base_points`
- `BONUS_WITHOUT_BUDGET_LIMIT`: 보너스 가중치는 있으나 대응 예산 한도가 없음
- `FAIL_MULTIPLIER_HIGH`: `fail_multiplier > 0.25`
- `RELIABILITY_THRESHOLD_LOW`: `min_reliability_for_clear < 0.5`

---

## 3. 지식 게이트 재검토 결정 (`KnowledgeGateDecisionRecord`)

### 3.1 배경

- 구 계획(`docs/plan/history/final-plan.md` 5절)은 교육용 "예측 내기(지식 게이트)"를 제안했다: 학생이 탐색 범위를 예측하면 그 범위 안에서 최적화가 돌고, 좁고 정확할수록 탐색 예산이 적게 드는 구조.
- 현 계획(`docs/plan/studio-plan.md` 2절·9절)은 MVP(S1)에서 필수 지식 게이트·수업안·교사 대시보드를 폐기했고, KSP 벤치마크(`docs/research/benchmarks/kerbal-space-program.md` D4~D6)에서도 진행 잠금 구조를 피하기로 결정했다.
- 이에 따라 M-03에서 S2 미션·게임 계층에 예측 내기 형식의 지식 게이트를 넣을지 재검토해 결정을 기록해야 한다.

### 3.2 대안 비교

| 대안 | 장점 | 위험 / 핵심 가치 충돌 | 판정 |
|---|---|---|---|
| **A. 필수 차단형 지식 게이트** (예측 통과 전 실행·판정 차단) | 교육 과정에서 개념 확인 강제 가능 | **G1/G2 충돌:** 작업대에서 자유롭게 만들어 돌려 보는 흐름을 막고 "숙제" 느낌을 준다(`final-plan.md` 위험 4, `studio-plan.md` 2절 폐기 사유). | **기각** |
| **B. 예측 내기 점수를 미션 공식 점수에 합산** | 예측 참여 동기 부여 | **V1 충돌:** 물리적으로 같은 설계인데 예측 운에 따라 미션 점수·리더보드 순위가 갈리면 "점수는 N회 시드 `p_success`" 원칙이 흐려진다. | **기각** |
| **C. 선택형(opt-in) 예측 내기 + 탐색 예산 배율 전용** | ① 기본 미션 흐름을 전혀 막지 않음 ② 원하면 "좁고 정확한 `p_success` 예측 → 탐색 예산 보너스(최대 1.5x), 빗나가도 차단 없이 0.75x 유지"로 직관을 게임 자원으로 활용 ③ 물리 판정(`p_success`, CI) 불변 | 탐색기(CMA-ES) UI 연동 시 선택 토글 설명 필요 | **채택 (`optional_bet_search_budget_only`)** |

### 3.3 선택형 예측 내기 규칙 (`PredictionBetSpec` / `evaluate_prediction_bet`)

- 참여는 완전 선택이다(`mandatory_gate_enabled = False`).
- 플레이어가 잡음 포함 몬테카를로 판정 전에 예측 구간 `[predicted_p_low, predicted_p_high]`를 제출한다.
- 채점은 반드시 V1 요건(`n_samples >= min_samples >= 2`, 잡음 적용, 확정 표본 존재)을 충족한 실제 `Verdict`로만 한다. 미충족 시 `UNDETERMINED`와 중립 배율 `1.0x`를 반환한다.
- 구간 폭이 좁을수록 정밀도 `sharpness_score ∈ [0, 1]`가 선형 증가하며(`min_interval_width` 이하 `1.0`, `max_interval_width` 이상 `0.0`), 관측 `p_success`가 구간에 적중하면 탐색 예산 배율 `1.0 + sharpness * (max_hit_budget_multiplier - 1.0)`을 얻는다.
- 빗나가더라도 `miss_budget_multiplier > 0`(기본 `0.75x`)을 유지해 재도전을 막지 않으며, `alters_physical_verdict = False`로 물리 판정·공식 점수는 전혀 변하지 않는다.

### 3.4 재검토 조건

1. S4 비동기 리더보드(`N-01`) 이후 교육·학교 대회 트랙에서 실제 플레이테스트로 선택형 예측 내기의 참여율·학습 효과를 측정했을 때.
2. 리더보드에 공식 물리 점수와 분리된 별도 "예측 챌린지" 분과·배지를 추가할 수요가 확인됐을 때.

---

## 4. M-03 하위 작업 분해 (하루 이하 잎 단위)

`#241` DoD("착수 전에 하루 이하 하위 이슈로 다시 쪼개고 이 본문을 갱신한다")에 따른 단위 분해:

| 단위 | 내용 | 크기 | 상태 / 산출물 |
|---|---|---|---|
| **M-03a** | 잡음 기반 N회 시드 `p_success` 점수 규칙 모델(`MissionScoreRule`), V1/V5 규칙 감사기(`audit_score_rule`), 단일·다중 시드 결정론 점수 평가기(`evaluate_mission_score`, `aggregate_seed_verdicts`, `score_mission_seeds`), 플랫폼 태그 비교기(`compare_score_evaluations`) | S (<= 0.5일) | **이 PR에서 완료** (`mission_score_gates.py`) |
| **M-03b** | 지식 게이트 재검토 결정 기록(`docs/decisions/score-and-knowledge-gate.md`, `knowledge_gate_decision`) 및 선택형 예측 내기 탐색 예산 평가기(`PredictionBetSpec`, `evaluate_prediction_bet`) | S (<= 0.5일) | **이 PR에서 완료** (`mission_score_gates.py`, 본 문서) |
| **M-03c** | 실제 MuJoCo 잡음 시뮬레이션(`run_verdict`) 연계 통합 테스트 및 단위 테스트(`packages/judge/tests/test_mission_score_gates.py`) | XS (<= 0.25일) | **이 PR에서 완료** (`test_mission_score_gates.py`) |
| **후속 (범위 밖)** | 서버 재시뮬 비동기 리더보드(`N-01` #254)에 `MultiSeedScoreEvaluation` / `compare_score_evaluations` 연결 | 별도 이슈 | 기존 오픈 이슈 `N-01` 유지 |
