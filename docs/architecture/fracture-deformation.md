# 사전 분할 Voronoi 볼록 파쇄 및 MuJoCo 4.0.0 weld 파편·찌그러짐 물리 코어 (FR-01)

> **모델 정직성 고지 (`V1`):** 이 모듈의 파쇄·찌그러짐 판정은 **`단순화 모델(FEM 아님)`**이다. 유한요소법(FEM) 연속체 응력 해석, 동적 균열 전파(CZM/XFEM), 열·변형률속도 경화, 복합재 층간 박리를 계산하지 않는다. 모든 결과는 `FRACTURE_MODEL_LABEL = "단순화 모델(FEM 아님)"`과 `FRACTURE_OUT_OF_MODEL` 목록, 그리고 필수 면책 문구 `게임 물리입니다. 실제 무기의 성능이 아닙니다`를 함께 운반한다.

- **이슈:** FR-01 (#830)
- **패키지:** `packages/engine/src/kinetra_engine/fracture/`
  - `voronoi.py`: 결정론적 3D Voronoi 반공간 볼록 셀 클리퍼 및 정확 다면체 질량 특성
  - `deformation.py`: B-07 5종 재료 카탈로그 연동 연성 찌그러짐 vs 취성/과임계 파쇄 분류 + CB-03 안전선 가드
  - `mujoco_shatter.py`: MuJoCo 4.0.0 `<equality><weld>` 결합 해제, `mujoco#525` 인접 조각 충돌 마스크 격리, 3행성 시뮬레이션 및 H1/V4 궤적 증거

---

## 1. 3D 사전 분할 Voronoi 볼록 셀 알고리즘 (`voronoi.py`)

### 1.1 절반 공간(Half-Space) 클리핑
1. 초기 부모 볼록 다면체를 구성한다.
   - **박스(`fracture_box_voronoi`)**: `[-hx, hx] x [-hy, hy] x [-hz, hz]`의 6개 외향 면.
   - **원기둥(`fracture_cylinder_voronoi`)**: Z축 정렬 정다각기둥(`segments >= 6`, 기본 24면)의 외향 면.
2. `np.random.Generator(np.random.PCG64(seed))`로 결정론적 Voronoi 시드 점 $p_0, \dots, p_{N-1}$을 생성한다. 최소 분리 거리 제약으로 퇴화 셀을 방지한다.
3. 각 시드 $p_i$에 대해 나머지 시드 $p_j$를 거리순으로 순회하며 수직 이등분 평면
   $$\mathbf{n}_{ij} = \frac{p_j - p_i}{\|p_j - p_i\|}, \qquad \mathbf{n}_{ij} \cdot \mathbf{x} \le \mathbf{n}_{ij} \cdot \frac{p_i + p_j}{2}$$
   로 Sutherland-Hodgman 3D 반공간 클리핑을 수행하고, 교차점들을 $\mathbf{n}_{ij}$ 기준 반시계 방향으로 정렬해 닫힌 캡(cap) 면을 붙인다.
4. 활성 캡 면의 태그 $j$를 수집한 뒤 상호 교집합($j \in N(i) \land i \in N(j)$)으로 엄밀한 대칭 인접 그래프(`adjacency`)를 만든다.

### 1.2 정확 다면체 질량 특성 및 보존 불변량
각 조각의 외향 삼각화 메시에서 사면체 분해(Tonon 2004 공분산 합)로 부피 $V_k$, 질량 중심 $\mathbf{c}_k$, 질량 $m_k = \rho V_k$, 3x3 관성 텐서 $\mathbf{I}_k$(`fullinertia`), 주 관성 모멘트 $(I_1, I_2, I_3)$, 주축 회전 쿼터니언 `(w, x, y, z)`, AABB 반크기, 부피 보존 종횡비 정규화 박스 프록시(`box_proxy_half_extents`)를 정확히 계산한다.

- **보존 검증 기준:**
  - $\left|\sum_k V_k - V_{\text{orig}}\right| / V_{\text{orig}} < 10^{-9}$ (실측 $\sim 10^{-16}$)
  - $\left|\sum_k m_k - m_{\text{orig}}\right| / m_{\text{orig}} < 10^{-9}$ (실측 $\sim 10^{-16}$)
  - $\left\|\frac{\sum_k m_k \mathbf{c}_k}{\sum_k m_k} - \mathbf{c}_{\text{orig}}\right\| < 10^{-9}\,\text{m}$ (실측 $\sim 10^{-17}\,\text{m}$)

### 1.3 활성 조각 상한 (`MAX_ACTIVE_SHARDS = 24`)
- 모든 진입점(`voronoi.py`, `mujoco_shatter.py`)은 `2 <= shard_count <= 24`를 강제한다.
- 24개 상한을 두는 이유:
  1. 각 조각이 6-DoF `freejoint`와 다수의 `<equality><weld>` 제약을 가지므로, 실시간 상호작용 및 Studio WebGL 동기화 예산(3행성 RTF > 1.0x)을 안정적으로 보장하기 위함.
  2. `<contact><exclude>` 및 제약 솔버 행렬 크기를 $O(N)$~$O(N^2)$ 범위 내로 예측 가능하게 통제하기 위함.

---

## 2. 재료 연동 충격 응답: 연성 찌그러짐 vs 취성/과임계 파쇄 (`deformation.py`)

모든 재료 물성은 `kinetra_core.material_catalog.load_material_catalog()`와 `kinetra_core.anisotropic_strength.resolve_strength_profile()`에서만 읽는다(코드 내 밀도·강도 리터럴 0건, 모든 수치가 V5 `Badge.CITE` 및 `Source` 유지).

| 재료 ID | 재료명 | 강도 종류 (`StrengthKind`) | 강도 기준 (`StrengthBasis`) | 충격 분류 동작 |
|---|---|---|---|---|
| `al6061-t6` | Aluminum 6061-T6 | 연성 항복 (`yield`) | `typical` | 탄성 → 연성 찌그러짐(`PLASTIC_DENT`) → 과임계 파쇄(`SHATTER`) |
| `steel-a36` | Structural steel ASTM A36 | 연성 항복 (`yield`) | `specified_minimum` | 탄성 → 연성 찌그러짐(`PLASTIC_DENT`) → 과임계 파쇄(`SHATTER`) |
| `ti-6al-4v` | Titanium Ti-6Al-4V (Grade 5) | 연성 항복 (`yield`) | `specified_minimum` | 탄성 → 연성 찌그러짐(`PLASTIC_DENT`) → 과임계 파쇄(`SHATTER`) |
| `pom-delrin-150` | POM acetal homopolymer | 연성 항복 (`yield`) | `typical` | 탄성 → 연성 찌그러짐(`PLASTIC_DENT`) → 과임계 파쇄(`SHATTER`) |
| `cfrp-8552-as4-pw` | CFRP (HexPly 8552 / AS4 PW) | 이방성 방향 파단 (`ply_directional`) | `typical` | 항복점 없음: 보수적 저감(`0.5x`, `Badge.ESTIMATE`) 파단 응력 초과 시 즉시 `SHATTER` |

- **명목 접촉 응력:** 충격량 $J$ [N·s]를 Kinetra 고정 평균 창 `BREAK_LOAD_WINDOW`($0.02\,\text{s}$, `Badge.DEFAULT`)과 유효 접촉 면적 $A$ [m²]로 나눈 $\sigma_{\text{nom}} = J / (W \cdot A)$로 산정한다.
- **연성 과임계 파쇄 배수:** `DUCTILE_SHATTER_STRESS_MULTIPLIER = 2.5` (`Badge.DEFAULT`, 모델링 선택이며 데이터시트 수치가 아님). $S_y \le \sigma_{\text{nom}} < 2.5 S_y$에서는 용접 결합을 유지한 채 국소 찌그러짐 깊이·반경·흡수 에너지를 `DentEvent`로 기록하고, $\sigma_{\text{nom}} \ge 2.5 S_y$에서는 `SHATTER`로 판정해 weld를 해제한다.

---

## 3. MuJoCo 4.0.0 weld 파쇄 및 `mujoco#525` 완화 (`mujoco_shatter.py`)

### 3.1 `mujoco#525` 인접 조각 초기 관통 폭발 완화
사전 분할 Voronoi 조각들은 초기 상태에서 인접 면을 정확히 공유한다. 만약 인접 조각 사이에 접촉 검사가 켜진 상태에서 `data.eq_active[:] = 0`으로 `<equality><weld>`를 해제하면, 제약 솔버 잔차에 의한 미세 겹침이 큰 반발 임펄스로 증폭되어 비물리적 속도 폭주나 NaN이 발생할 수 있다(상류 이슈 `mujoco#525`).

이를 이중으로 차단한다:
1. **명시적 인접 쌍 제외:** Voronoi 대칭 인접 그래프의 모든 초기 인접 쌍 `(i, j)`에 대해 MJCF `<contact><exclude body1="shard_i" body2="shard_j"/>`를 생성한다.
2. **충돌 비트마스크 격리:**
   - 조각(shard): `contype = 1`, `conaffinity = 2 | 4` (바닥·벽·충돌체와는 모두 충돌하되, 초기 밀착 조각끼리는 관통 반발 미발생)
   - 환경(ground / back_wall): `contype = 2`, `conaffinity = 1 | 4`
   - 운동 충돌체(striker): `contype = 4`, `conaffinity = 1 | 2`

결과적으로 weld 해제 순간 비물리적 속도 스파이크가 0건이며, 자유 공간(무중력·무바닥) 파쇄에서 전체 질량 보존 오차 `0.0 kg`, 전체 선운동량 상대 오차 `< 1e-15` (수용 기준 `< 1e-3`)를 달성한다.

### 3.2 3행성 데이터 로드 (리터럴 0건)
중력 가속도와 지면 마찰계수는 오직 `kinetra_core.load_body(body_id)`로 `data/bodies/{earth,mars,moon}.json`에서 읽는다. 코드 어디에도 행성 중력 리터럴이나 액체 밀도 리터럴을 두지 않는다.

### 3.3 24조각 3행성 실측 성능 (RTF) 및 궤적 검증
- **측정 환경 (`H1 PlatformTag`):** Linux `x86_64`, `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz`, Python 3.12.3, MuJoCo `4.0.0`, 단일 스레드(`threads=(1,1)`), `integrator="implicitfast"`, `solver="Newton"`, `timestep = 0.002 s`, `duration = 1.8 s` (900 스텝), `cfrp-8552-as4-pw` 24조각 볼록 메시, `seed = 42`, `resource_guard.py` 통과.

| 행성 (`body_id`) | 파쇄 스텝 / 시각 | 최대 수평 비산 거리 | 최대 도달 고도 | 최대 파편 속력 | 벽시계 시간 | 실측 RTF | 궤적 SHA-256 (앞 16자) |
|---|---:|---:|---:|---:|---:|---:|---|
| `earth` | step 5 / 0.0100 s | 11.615 m | 0.927 m | 9.66 m/s | 0.540 s | **3.33x** | `12fd9e23c744ce7d` |
| `mars` | step 5 / 0.0100 s | 15.092 m | 1.325 m | 9.31 m/s | 0.440 s | **4.09x** | `f7d1b065c352137c` |
| `moon` | step 5 / 0.0100 s | 15.785 m | 2.194 m | 9.04 m/s | 0.223 s | **8.06x** | `6152d88e03c3a878` |

동일 충격량 조건에서 달(Moon) > 화성(Mars) > 지구(Earth) 순으로 최대 고도와 수평 비산 거리가 증가하며, 반복 실행 시 궤적 SHA-256이 비트 단위로 일치한다.

---

## 4. 모델 한계 및 CB-03 안전선 경계

### 4.1 모델 밖(Out of Model) — `단순화 모델(FEM 아님)`
- 연속체 FEM 응력·변형률 장, 응력 집중 계수, 소성 유동 법칙을 계산하지 않는다.
- 균열은 실행 중 동적으로 생성되지 않으며, 사전 분할된 최대 24개의 Voronoi 강체 조각 결합(`weld`) 해제로 근사한다.
- 복합재의 층간 박리(delamination), Tsai-Wu/Hashin 파손 기준, 피로·열연화는 포함하지 않는다.

### 4.2 CB-03 안전선 경계
- `guard_fracture_safety()`는 `kinetra_engine.agent.safety.DEFAULT_SAFETY_GUARD`와 추가 실존 군사 무기 명칭·비운동 금지어 검사를 무조건 적용한다(우회 플래그 없음).
- 게임 수준의 운동에너지 강체 충돌·결합부 해제 물리만 지원하며, 화학 반응 기반 비운동 효과, 실제 무기 유도/제원/제작 도면, 아레나 부품의 실물 CAD/BOM 내보내기(`export_policy: game_only`)를 영구 차단한다.
- 모든 출력과 궤적에는 `게임 물리입니다. 실제 무기의 성능이 아닙니다` 면책 문구가 고정 부착된다.

---

## 5. 재현 명령

```bash
uv run python tools/dev/resource_guard.py -- uv run pytest \
  packages/engine/tests/test_fracture_voronoi.py \
  packages/engine/tests/test_fracture_mujoco.py \
  packages/engine/tests/test_combat_policy_check.py \
  packages/core/tests/test_bodies.py \
  packages/core/tests/test_liquids.py -q
```
