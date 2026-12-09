# 취성·이방성 재료의 강도 의미와 CFRP 파단 임계 (B-07 이월, #481)

- 상태: 구현됨. 코드는 `packages/core/src/kinetra_core/anisotropic_strength.py`, 테스트는 `packages/core/tests/test_anisotropic_strength.py`.
- 근거: 이슈 #481(B-07 #120 / #482 리뷰 이월), `docs/architecture/materials.md`, `docs/architecture/break-threshold.md`(X-04a), `docs/architecture/project-model.md`(C-01a), 핵심 가치 **V1 정직한 판정** · **V5 깨끗한 출처**.
- 범위 밖: 재료 DB 확장(S2), 고전 적층 이론(CLT), Tsai-Wu/Hashin/Puck 파괴 포락선, 층간 박리(delamination), 피로·크리프, FEM.

## 1. 결정: `Material.yield_strength`의 의미와 스키마 보존

이슈 #481의 세 선택지 중 **하위 호환되는 명시적 해석 계층 + 종류·기준·방향 저감 공개**를 채택한다(저장 스키마 v1 `Material.yield_strength` 필드는 깨지 않고 유지하며, 의미 해석과 보수적 임계 계산을 `kinetra_core.anisotropic_strength`가 단일 원본으로 제공한다).

| 선택지 | 판단 | 근거 |
|---|---|---|
| (a) `yield_strength`를 "항복 또는 파단 강도"로 정의하고 종류(`StrengthKind`)·기준(`StrengthBasis`)을 명시 | **채택 (방향 저감 공개와 결합)** | 기존 v1 `ProjectFile` / JSON Schema / 정의 해시를 깨지 않으면서 모든 소비자가 `yield` vs `ultimate_tensile` vs `ply_directional`과 `typical` vs `specified_minimum`을 구조화된 타입으로 읽을 수 있다. |
| (b) `Material`에 이방성 텐서/적층 필드를 직접 추가 | 보류 (S2 적층 이론 범위) | S1은 평직 1종(`cfrp-8552-as4-pw`)뿐이며 적층 시퀀스/CLT는 범위 밖이다. 대신 `DirectionalStrengthDisclosure`로 방향별 비율과 저감 계수를 투명하게 공개한다. |
| (c) 아무것도 바꾸지 않고 `source.ref` 자유 문자열에만 의존 | **기각** | 필드 이름(`yield_strength`)과 값의 뜻(CFRP 0° 인장 파단 강도)이 어긋나고, 방향별 저감과 기준 혼재를 소비자가 일관되게 판별할 수 없다(V1·V5 위반). |

## 2. 강도 종류 (`StrengthKind`)와 기준 (`StrengthBasis`)

### `StrengthKind`

`Material.yield_strength` 스칼라 [Pa]가 실제로 뜻하는 물리량을 세 값으로 구분한다.

| 값 | 뜻 | 항복점 | 연성 전단비(`0.577 Sy`) | V1 모델 라벨 |
|---|---|---|---|---|
| `yield` | 연성 재료의 0.2% 오프셋 항복 강도 | 있음 | 허용 (등방성 연성 재료) | `단순화 모델` |
| `ultimate_tensile` | 항복점이 없는 취성 등방성 재료의 극한 인장 파단 강도 | 없음 | **거부** | `단순화 모델: 이방성/취성 재료` |
| `ply_directional` | 섬유강화 이방성 적층재의 기준 축(0°) 인장 파단 강도 | 없음 | **거부** (별도 인용/공개 면내 전단비 없으면 거부) | `단순화 모델: 이방성/취성 재료` |

### `StrengthBasis`와 재료 간 비교 금지

B-07 카탈로그 5종의 강도 종류와 기준은 아래와 같다(`resolve_strength_profile`).

| 재료 ID | `StrengthKind` | `StrengthBasis` | 카탈로그 값 [Pa] | 비고 |
|---|---|---|---|---|
| `al6061-t6` | `yield` | `typical` | `2.76e8` | Kaiser Aluminum 대표값 (보증 최소 아님) |
| `steel-a36` | `yield` | `specified_minimum` | `2.482e8` | SSAB ASTM A36 규격 최소값 (하한) |
| `cfrp-8552-as4-pw` | `ply_directional` | `typical` | `8.28e8` | Hexcel HexPly 8552 평직 0° 인장 파단(항복점 없음) |
| `ti-6al-4v` | `yield` | `specified_minimum` | `8.28e8` | TIMET ASTM B265/B348 규격 최소값 |
| `pom-delrin-150` | `yield` | `typical` | `7.2e7` | DuPont Delrin 150 대표값 (not for design) |

`check_strength_comparability(profile_a, profile_b)`는 아래 셋을 모두 만족할 때만 `comparable=True`를 반환한다.
1. 두 재료의 `strength_kind`가 같다 (`yield` vs `ply_directional` 비교 불가).
2. 두 재료의 `strength_basis`가 같고 `unstated`가 아니다 (`typical` vs `specified_minimum` 비교 불가 — 예: `al6061-t6`과 `steel-a36` 비교 무효).
3. 두 재료 모두 이방성(`is_anisotropic`)이 아니다 (단일 스칼라로 순위 매김 불가).

## 3. CFRP 평직 적층판(`cfrp-8552-as4-pw`) 방향별 강도와 보수적 저감 공개

카탈로그의 CFRP 항목은 Hexcel HexPly 8552 EU Data Sheet (2023, p. 3, AGP193-PW AS4 3K 평직 프리프레그)의 0° 인장 파단 강도 **828 MPa**(대표값)를 저장한다. 같은 시트의 일방향(UD) AS4는 섬유 방향 2207 MPa, 섬유 직각 방향 81 MPa로 **27.2배** 차이가 나기 때문에 섬유 방향을 모르는 S1에서는 균형 평직을 선택했으나, 평직 역시 ±45° 축외 하중과 노치/볼트/충격 손상에서 강도가 크게 떨어진다.

`CFRP_8552_AS4_PW_DISCLOSURE`(`DirectionalStrengthDisclosure`)는 다음 비율과 저감 계수를 배지·출처와 함께 명시한다.

| 항목 | 값 | 배지 | 근거 |
|---|---|---|---|
| `warp_0_ratio` (0° 경사) | `1.0` (828 MPa) | `cite` | Hexcel HexPly 8552 p. 3 AGP193-PW 0° Tensile Strength |
| `fill_90_ratio` (90° 위사) | `793 / 828` (약 `0.9577`, 793 MPa) | `cite` | Hexcel HexPly 8552 p. 3 AGP193-PW 90° Tensile Strength |
| `off_axis_45_ratio` (±45° 축외) | `0.25` (약 207 MPa, 저감 전) | `estimate` | 시트에 ±45° 값이 없음. 평직 탄소/에폭시 ±45° 기지·전단 지배 하중의 보수적 추정비 |
| `in_plane_shear_ratio` | `None` | — | 카탈로그에 면내 전단 강도 없음 → **전단 모드 거부** |
| 저감 1: `typical_to_conservative_scatter` | `0.80` | `estimate` | 대표값(TYPICAL)만 인쇄되어 B-basis 허용치가 없으므로 복합재 산포(CV ~6–10%)를 반영한 보수적 추정 |
| 저감 2: `notched_joint_and_bvid` | `0.65` | `estimate` | 취성 복합재는 구멍·체결부·BVID(육안 식별 경계 충격 손상)에서 항복 재분배가 없으므로 CMH-17-3G 취지의 노치 저감 추정 적용 |

- 합성 저감 계수: $0.80 \times 0.65 = 0.52$.
- 하중 방향이 미지(`LoadDirection.UNKNOWN`, 이방성 재료의 기본값)이면 보수적으로 방향 비율의 최솟값(`min(1.0, 793/828, 0.25) = 0.25`)을 고른다.
  - 따라서 방향 미지 + 보수적 저감 적용 시 유효 강도는 $828\ \text{MPa} \times 0.25 \times 0.52 = 107.64\ \text{MPa}$이다.
  - 방향이 0°로 알려진 경우(`LoadDirection.WARP_0`) + 저감 적용 시 유효 강도는 $828\ \text{MPa} \times 1.0 \times 0.52 = 430.56\ \text{MPa}$이다.
  - `apply_knockdowns=False`를 명시하면 공칭 대표값 기준($828\ \text{MPa} \times \text{dir\_ratio}$)을 계산하되 `"저감 계수 미적용(공칭 대표값 기반 — 설계 보증치 아님)"` 라벨을 반드시 붙인다.

## 4. X-04a (`kinetra_engine.break_threshold`)와의 일관성

`kinetra_engine.break_threshold`의 기존 규칙과 완전히 일치하며, 이를 구조화된 API로 확장한다:

1. **전단 거부 일치**: X-04a는 `is_fracture_strength(s)`가 참인 재료(CFRP)에 `LoadMode.SHEAR`를 거부한다(`0.577 Sy` 적용 금지). `assess_brittle_anisotropic_threshold`도 `allows_von_mises_shear=False`인 모든 취성/이방성 재료(`ULTIMATE_TENSILE`, `PLY_DIRECTIONAL`)에 `0.577 Sy`를 절대 적용하지 않으며, 출처가 있는 `in_plane_shear_ratio`가 명시되지 않으면 `AnisotropicStrengthError`로 거부한다.
2. **기준 파싱 일치**: `infer_strength_basis`는 카탈로그의 `Basis: TYPICAL` / `Basis: specified MINIMUM` 표기를 동일하게 파싱하며, 미기재 시 `StrengthBasis.UNSTATED`를 반환한다.
3. **정직한 라벨 (V1)**: 취성 또는 이방성 재료에 대한 모든 보수적 파단 임계(`ConservativeBreakAssessment`)는 `model_label == "단순화 모델: 이방성/취성 재료"`를 결과 객체, `labels`, 그리고 `BreakThreshold.source.ref`에 모두 싣고 `BreakThreshold.badge`를 `Badge.ESTIMATE`로 고정한다.
4. **연성 등방성 재료 호환**: `al6061-t6`, `steel-a36`, `ti-6al-4v`, `pom-delrin-150`에 대해 `assess_brittle_anisotropic_threshold`는 X-04a와 동일한 공칭 식($P = S_y A$, $V = n \cdot 0.577\,S_y A$)과 `"단순화 모델"` 라벨을 낸다.

## 5. 검증

```bash
uv run pytest packages/core/tests/test_anisotropic_strength.py packages/core/tests/test_materials.py packages/engine/tests/test_break_threshold.py -q
```
