# 지구 실측 검증 절차서 및 증거 기록 프로토콜 (M-09, L3)

> **대목표:** G2 — 같은 프로젝트에 목표와 규칙을 얹어 미션과 게임, 열린 세계로 넓힌다. (에픽 M, `docs/plan/studio-plan.md` 10절)
> **핵심 가치:**
> - **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.
> - **V1 정직한 판정** — 판정은 시뮬과 몬테카를로만 한다. 확률, 가정, 한계를 숨기지 않는다. 1회 미리보기 실행을 판정이라 부르지 않는다.
> **이슈 링크:** `#247` (`[M-09] 지구 실측 검증 1건`), 선행 `#237` (`V-05`), 후속 `K-01`.
> **지구 실측 현재 상태:** **`[확인 필요]` / `L3_UNVERIFIED`** — 실제 물리 차량의 실측 시험이 아직 0건이다. 본 문서와 검증 하네스(`packages/judge/src/kinetra_judge/earth_validation.py`)는 실측 데이터를 수집·대조하기 위한 사전 등록 및 정직성 규약이며, 실제 물리 수치를 임의로 채우지 않는다.

---

## 1. 목적 및 정직성 원칙 (V1 · V2 · V3 · V5)

1. **실측 0건 상태의 정직한 유지:** 실제 차량 시험 데이터(CSV/JSON)와 계측기 교정 기록, 원본 영상/로그가 제출되기 전까지 모든 L3 상태는 반드시 **`L3_UNVERIFIED`** 및 **`[확인 필요]`**(`L3 실물 검증 없음`)로 유지한다.
2. **수치 날조 금지:** 하네스 테스트용 합성 데이터(`provenance_kind: "synthetic_harness_check"`)나 시뮬레이션 출력은 절대 L3 실물 검증 통과(`L3_VERIFIED_WITHIN_GO`)로 승격되지 않는다.
3. **사전 등록(Pre-registration) 필수:** 등판 한계 예측(`EarthPhysicalValidation.run_preregistered_prediction()`)은 **실차 측정보다 먼저** Git에 커밋하여 `prediction_commit_sha`, `preregistered_at_iso`, `prediction_hash`를 고정해야 한다.
4. **보정 뒤 수치를 검증이라 부르지 않는다:** 실측 결과를 본 뒤 마찰 계수·모터 토크·질량 등을 맞춘 실행(`post_hoc_tuned=True`)이나 예측 시각이 실측 시각보다 앞선 증거가 없는 실행은 자동으로 `POST_HOC_CALIBRATION_ONLY`로 강등되며 Go 기준 통과로 인정하지 않는다.
5. **물리 상수 단일 원본 (W-01 / V5):** 지구 중력·대기 밀도·지면 마찰 분포는 코드에 리터럴로 적지 않고 `data/bodies/earth.json`(`kinetra_core.load_body("earth")`)에서만 읽는다.
6. **Go 기준 `[제안]`:** 사전 등록된 예측 등판 한계 각도와 실측 등판 한계 각도의 점 상대 오차 $| \hat{\theta}_{\text{sim}} - \theta_{\text{phys}} | / \theta_{\text{phys}} \le 15\%$ (`MAX_RELATIVE_ERROR_PROPOSED = 0.15`). 불확실성 전파 하한/상한도 함께 보고한다.

---

## 2. 하위 작업 분할 (1일 이하 단위, Issue #247 DoD)

| 단계 | 작업 | 유형 | 산출물 | 현재 상태 |
|---|---|---|---|---|
| **M-09a** | L3 지구 실측 비교 하네스 구현 (`EarthPhysicalValidation`, CSV/JSON 수집, 센서 불확실성·잔차 경계·사전 등록 감사, `[확인 필요]` 강제) 및 본 절차서 작성 | S (소프트웨어) | `packages/judge/src/kinetra_judge/earth_validation.py`, `packages/judge/tests/test_earth_validation.py`, `docs/process/earth-physical-validation.md` | 구현 완료 (실측 데이터 대기) |
| **M-09b** | 실제 키트 4륜차 선정 및 부품 실측(총질량, 차축 거리, 바퀴 반경·폭, 모터 스톨 토크·무부하 회전수, 배터리 전압, 노면 재질) | F (창업자 실물 작업) | 실측 부품표 및 교정 기록 | **`[확인 필요]`** |
| **M-09c** | 실측 부품표 반영 `Project` 고정 및 등판 한계 사전 등록 커밋 (`run_preregistered_prediction()` JSON + `prediction_hash` + 커밋 SHA) | S | 사전 등록 예측 JSON 커밋 (실측 시각 이전) | **`[확인 필요]`** |
| **M-09d** | 실차 경사로 등판 단계별 반복 시험(각 경사각당 3회 이상) 및 원자료(CSV/JSON) + 영상 수집 | F (창업자 실물 작업) | 실측 CSV/JSON, 계측기 교정 로그, 시험 영상 | **`[확인 필요]`** |
| **M-09e** | `EarthPhysicalValidation.compare()` 실행으로 사전 등록 예측 대 실측 오차(15% Go 기준) 판정 및 결과 공개 | S | `EarthPhysicalValidationReport` JSON | **`[확인 필요]`** |

---

## 3. 시험 장비 및 센서 교정 요건

실측 데이터셋이 `provenance_kind = "real_physical_lab"` (`badge = "measured"`)로 인정되려면 아래 계측기 교정 기록(`SensorCalibrationRecord`)이 반드시 포함되어야 한다.

| 수량 (`quantity`) | 필수 여부 | 권장 계측기 | 단위 (`unit`) | 교정 절차 | 현재 상태 |
|---|---|---|---|---|---|
| `incline_angle` | **필수** | 디지털 경사계(±0.1°~0.2°) + 직각자 높이/밑변 이중 확인 | `deg` | 수평 기준면(0.0°) 0점 교정 및 180° 반전 검증, 시험 당일 시각(`calibrated_at_iso`) 기록 | **`[확인 필요]`** |
| `distance` | 권장 | 스틸 줄자 또는 레이저 거리계 | `m` | 경사로 시작선(0.0 m)과 목표선 기준 마킹 확인 | **`[확인 필요]`** |
| `elevation` | 권장 | 줄자/높이 게이지 (또는 $\Delta x \sin\theta$ 오차 전파) | `m` | 경사로 상단 수직 높이 실측 | **`[확인 필요]`** |
| `mass` | 권장 | 디지털 저울(±1 g~5 g) | `kg` | 기준 분동 확인 후 배터리 포함 주행 상태 차량 총질량 계량 | **`[확인 필요]`** |
| `battery_voltage` | 권장 | 멀티미터 | `V` | 시험 시작 전(`battery_voltage_start_v`)과 종료 후(`battery_voltage_end_v`) 개방 회로 전압 기록 | **`[확인 필요]`** |

---

## 4. 사전 등록 및 실측 시험 절차

### 4.1 사전 등록 (실측 수행 전)

1. 실측한 키트 차량 치수·질량·모터 사양으로 지구 `Project`(`world.planet = "earth"`)를 구성한다.
2. 아래 명령으로 사전 등록 예측을 실행해 JSON으로 저장하고 Git에 커밋한다.
   ```python
   from pathlib import Path
   from kinetra_judge.earth_validation import EarthPhysicalValidation

   harness = EarthPhysicalValidation(
       inclines_deg=(10.0, 12.0, 14.0, 16.0, 18.0, 20.0),
       seed=202609,
       n_samples=20,
       duration_s=2.5,
   )
   prediction = harness.run_preregistered_prediction(
       prediction_id="m09-earth-kit-car-v1",
       preregistered_at_iso="<실측 전 UTC ISO-8601 시각>",
       prediction_commit_sha="<사전 등록 커밋 SHA>",
       post_hoc_tuned=False,
   )
   Path("prediction.json").write_text(prediction.model_dump_json(indent=2), encoding="utf-8")
   ```
3. `prediction.prediction_hash`와 커밋 SHA를 변경하지 않은 상태로 실측 시험으로 넘어간다.

### 4.2 실차 등판 시험 (실측 수행)

1. 경사로 노면 재질, 온도, 습도, 배터리 초기 전압을 기록한다.
2. 완만한 경사부터 시작하여 등판 성공 경사와 실패 경사가 모두 포함되도록 단계적으로 각도를 올린다.
3. 각 경사각에서 최소 **3회 이상**(`MIN_PHYSICAL_TRIALS_PER_ANGLE = 3`) 반복 주행한다.
4. 모든 시행을 원테이크 영상으로 녹화하고 파일명 또는 해시를 `raw_artifact_refs`와 각 행의 `video_ref`에 남긴다.
5. 실패한 시행을 삭제하거나 유리한 시행만 고르지 않는다(V1).

### 4.3 예측 대 실측 비교 실행

```python
from kinetra_judge.earth_validation import (
    EarthPhysicalValidation,
    load_physical_measurements_file,
)

harness = EarthPhysicalValidation()
dataset = load_physical_measurements_file(
    "trials.csv",
    metadata_path="trials_metadata.json",
)
report = harness.compare(prediction, dataset)
print(report.status, report.status_tag)
print(report.residual_bounds.note)
print(report.honesty_summary)
```

---

## 5. 실측 CSV / JSON 입력 규격

### 5.1 CSV 필수 컬럼 (`REQUIRED_CSV_COLUMNS`)

```csv
trial_id,incline_deg,incline_uncertainty_deg,climbed,max_distance_m,distance_uncertainty_m,elevation_gain_m,elevation_uncertainty_m,measured_at_iso,run_duration_s,video_ref,notes
```

- `trial_id`: 시행 고유 ID (중복·자리표시자 금지)
- `incline_deg`, `incline_uncertainty_deg`: 실측 경사각 및 경사계 불확실성 (`deg`, `0 < incline_deg < 90`, `>= 0`)
- `climbed`: 사전 정의 목표 구간 도달 여부 (`true`/`false`)
- `max_distance_m`, `distance_uncertainty_m`: 도달 거리 및 거리 불확실성 (`m`)
- `elevation_gain_m`, `elevation_uncertainty_m`: 획득 고도 및 고도 불확실성 (`m`)
- `measured_at_iso`: 타임존이 포함된 ISO-8601 측정 시각 (예: `2026-12-20T05:30:00+00:00`)

### 5.2 초기 `[확인 필요]` JSON 템플릿

`create_unverified_dataset_template()`가 생성하는 초기 상태 템플릿이다. 실제 시험 전까지 `trials`는 반드시 빈 배열 `[]`로 유지한다.

```json
{
  "schema_version": 1,
  "dataset_id": "earth-m09-pending",
  "planet": "earth",
  "provenance_kind": "uncollected",
  "badge": "declared",
  "operator": null,
  "vehicle_build_id": null,
  "preregistered_prediction_hash": null,
  "environment": null,
  "calibrations": [],
  "raw_artifact_refs": [],
  "trials": [],
  "notes": "[확인 필요] 실물 차량 실측 미수행 상태 템플릿 — 실제 시험 전까지 trials를 임의로 채우지 않는다."
}
```

---

## 6. 잔차·불확실성 계산 및 판정 기준

1. **등판 한계 구간화 (`ClimbLimitBracket`):**
   - 통과 기준 `p_success >= 0.5`인 최고 경사각 $\theta_{\text{pass}}$와 그보다 크면서 `p_success < 0.5`인 최저 경사각 $\theta_{\text{fail}}$ 사이를 구간 $[\theta_{\text{pass}}, \theta_{\text{fail}}]$로 잡는다.
   - 중간값 $\theta_{\text{mid}} = (\theta_{\text{pass}} + \theta_{\text{fail}}) / 2$, 구간 반폭 $u_{\text{bracket}} = (\theta_{\text{fail}} - \theta_{\text{pass}}) / 2$.
2. **불확실성 전파 (`ResidualBoundsSummary`):**
   - RSS 합성 불확실성: $u_{\text{rss}} = \sqrt{u_{\text{sim}}^2 + u_{\text{phys}}^2 + u_{\text{sensor}}^2}$
   - 최악 경계 불확실성: $u_{\text{worst}} = u_{\text{sim}} + u_{\text{phys}} + u_{\text{sensor}}$
   - 점 상대 오차: $|\theta_{\text{sim,mid}} - \theta_{\text{phys,mid}}| / \theta_{\text{phys,mid}}$ 및 불확실성 직사각형 전체의 상대 오차 하한/상한을 함께 보고한다.
3. **판정 상태 (`L3ValidationStatus`):**
   - `L3_UNVERIFIED`: 실측 미제출 또는 비실물 데이터 (`[확인 필요]`, `L3 실물 검증 없음`).
   - `POST_HOC_CALIBRATION_ONLY`: 사후 보정 또는 사전 등록 위반 (`보정 뒤 수치를 검증이라 부르지 않는다`).
   - `L3_INCOMPLETE_MEASUREMENT`: 실측은 제출됐으나 성공/실패 경계가 닫히지 않음 (`[확인 필요]`).
   - `L3_VERIFIED_WITHIN_GO`: 사전 등록 실측 대조 완료 및 점 상대 오차 $\le 15\%$.
   - `L3_FAILED_EXCEEDS_GO`: 사전 등록 실측 대조 완료 및 점 상대 오차 $> 15\%$.

---

## 7. 실측 결과 기록표 (현재 `[확인 필요]`)

| 항목 | 값 | 비고 |
|---|---|---|
| 실물 검증 건수 | 0건 (`[확인 필요]`) | `L3_UNVERIFIED` |
| 시험 일시 / 시험자 | `[확인 필요]` | |
| 차량 빌드 ID / 총질량 | `[확인 필요]` | |
| 사전 등록 커밋 SHA / `prediction_hash` | `[확인 필요]` | 실측 시각보다 앞서야 함 |
| 예측 등판 한계 (MuJoCo 지구) | `[확인 필요]` | `data/bodies/earth.json` 기준 |
| 실측 등판 한계 (실차) | `[확인 필요]` | 각 경사각 3회 이상 반복 |
| 점 상대 오차 / 최악 경계 오차 | `[확인 필요]` | Go 기준 `[제안]`: 15% 이하 |
| 원본 데이터 / 시험 영상 경로 | `[확인 필요]` | |
