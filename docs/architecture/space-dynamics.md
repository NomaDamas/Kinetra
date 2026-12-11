# 우주 궤도·발사체·물로켓 역학 아키텍처 (Epic SP)

- 상태: SP-01 구현됨 (`packages/engine/src/kinetra_engine/space/{__init__,dynamics}.py`, 테스트 `packages/engine/tests/test_space_dynamics.py`). SP-02·SP-03 절은 해당 PR에서 채운다.
- 근거: 이슈 #803 (SP-01), 핵심 가치 V1(정직한 판정)·V5(깨끗한 출처), 프리플라이트 brief 2026-12-11 창업자 조건부 GO 승인.
- 안전선 (CB-03, 비협상): 교육·민간 우주 발사체·궤도 시뮬레이션 전용. 로켓런처·미사일·유도·표적·탄두·신관·추진제 화학·실물 무기 도면/BOM은 범위 밖이며 `reject_weapon_name`이 기존 CB-03 가드(`kinetra_core.export_policy.has_real_weapon_designation` 및 `kinetra_engine.agent.safety.DEFAULT_SAFETY_GUARD`)와 함께 거부한다. 대결 모듈(`CB-*`, `kinetra_engine.pvp`)과 코드를 공유하지 않는다.

---

## SP-01: 궤도·대기 역학 코어 (`space/dynamics.py`)

### 1. 개요와 공유 계약

`kinetra_engine.space.dynamics`는 지구(`earth`), 화성(`mars`), 달(`moon`) 세 행성에 대해 **동일한 단일 코드 경로**로 3자유도 점질량 궤도·대기 역학을 적분한다.

| 심볼 | 역할 | 단위 / 좌표계 |
|---|---|---|
| `PlanetModel.from_body(body_id)` | `data/bodies/{id}.json`(W-01)에서 표면 중력·표면 대기 밀도·일사를 읽고, 인용된 궤도 상수(`GM`, `R_eq`, `J2`, `H`, `omega`)와 결합 | SI; PCI 오른손 좌표계 (+Z 북극) |
| `State(r, v, m, t)` | 불변 상태 데이터클래스 (`r=(x,y,z)`, `v=(vx,vy,vz)`, `m`, `t`) | `m`, `m/s`, `kg`, `s` |
| `atmosphere_density(planet, altitude_m)` | 등온 지수 대기 밀도 `rho(h) = rho_0 * exp(-h / H)` (달은 데이터로부터 정확히 `0.0`) | `kg/m^3` |
| `drag_force(v_rel, rho, cd, area)` | 집중 이차 공력 항력 `F = -0.5 * rho * C_d * A * |v_rel| * v_rel` | `N` |
| `accel(state, planet, vehicle_forces, *, include_j2=True, drag=None, srp=None)` | 2체 중력 + J2 + 지수 대기 항력 + 선택적 태양복사압(SRP) + 외부 발사체 힘(SP-02 콜백 `force_fn(state)` 수용) | `m/s^2` |
| `rk4_step(state, dt, accel_fn, *, mass_rate_fn=None)` | 고정 스텝 4차 룽게-쿠타 적분기 (가변 질량 `dm/dt` 지원, 비트 결정론) | `State` |

### 2. 상태방정식

행성 중심 관성좌표계(PCI, +Z = 행성 자전 북극)에서 위치 $\mathbf{r}$, 속도 $\mathbf{v}$, 질량 $m$에 대한 상태방정식은 다음과 같다.

$$\dot{\mathbf{r}} = \mathbf{v}, \qquad \dot{\mathbf{v}} = \mathbf{a}_{\text{2body}} + \mathbf{a}_{J_2} + \mathbf{a}_{\text{drag}} + \mathbf{a}_{\text{SRP}} + \frac{\mathbf{F}_{\text{vehicle}}(\text{state})}{m}$$

1. **2체 중심 중력** (`two_body_accel`):
   $$\mathbf{a}_{\text{2body}} = -\frac{\mu}{\|\mathbf{r}\|^3}\mathbf{r}$$
2. **$J_2$ 편평도 섭동** (`j2_accel`, `include_j2=True`):
   $$\mathbf{a}_{J_2} = -\frac{3}{2} J_2 \mu \frac{R_{\text{eq}}^2}{r^5} \begin{pmatrix} x(1 - 5 z^2/r^2) \\ y(1 - 5 z^2/r^2) \\ z(3 - 5 z^2/r^2) \end{pmatrix}$$
3. **지수 대기 항력** (`atmosphere_density`, `drag_force`):
   - 고도 $h = \|\mathbf{r}\| - R_{\text{eq}}$ ($h < 0$은 표면 $h = 0$으로 클램프하여 지수 발산 방지).
   - $\rho(h) = \rho_0 \exp(-h / H)$ (달은 `data/bodies/moon.json`의 `atmosphere_density = 0.0`에 따라 항상 `0.0`).
   - 화성(`mars`)은 W-03d (`kinetra_core.mars_atmosphere`)와 연동된다: `PlanetModel.from_body("mars")`는 공칭값(`0.016 kg/m^3`, 배지 `cite`)과 함께 W-03d 불확실도 구간(`[0.010, 0.022] kg/m^3`)을 싣고, `mars_atmosphere_seed`를 주면 J-01a 결정론 스트림으로 표본을 추출해 배지를 `estimate`로 표시한다.
   - `DragConfig.corotate_atmosphere=True`이면 행성 자전 대기 속도 $\mathbf{v}_{\text{atm}} = \boldsymbol{\omega} \times \mathbf{r}$에 대한 상대속도 $\mathbf{v}_{\text{rel}} = \mathbf{v} - \mathbf{v}_{\text{atm}}$을 쓴다.
4. **선택적 태양복사압 (SRP)** (`SolarRadiationPressureConfig`, 기본 `enabled=False`):
   $$\mathbf{a}_{\text{SRP}} = \frac{S_0}{c} C_r \frac{A_{\text{SRP}}}{m} \hat{\mathbf{u}}_{\odot\to\text{sc}}$$
   $S_0$는 `data/bodies/*.json`의 `insolation` (`W/m^2`), $c = 299{,}792{,}458\,\text{m/s}$ (CODATA/SI 정의 상수, 배지 `cite`).

### 3. 행성 상수 출처와 배지 (V5)

- **표면 중력 $g_0$, 표면 대기 밀도 $\rho_0$, 일사 $S_0$**: 코드에 리터럴을 두지 않고 `kinetra_core.load_body`로 `data/bodies/{earth,mars,moon}.json`에서만 읽는다 (`test_bodies_no_gravity_literal_in_engine_or_client_code`로 강제).
- **궤도 보완 상수** (`_ORBITAL_EXTRAS`, `PlanetModel.parameter_badges()`로 배지·출처 노출):

| 행성 | $GM$ [$\text{m}^3/\text{s}^2$] | $R_{\text{eq}}$ [m] | $J_2$ [1] | 척도고도 $H$ [m] | 자전 각속도 $\omega$ [rad/s] | 배지 / 출처 |
|---|---|---|---|---|---|---|
| 지구 (`earth`) | $3.986004418 \times 10^{14}$ | $6{,}378{,}137$ | $1.08262668 \times 10^{-3}$ | $8{,}500$ | $7.2921150 \times 10^{-5}$ | `cite` (NASA NSSDCA Earth Fact Sheet / JPL SSD / WGS-84, accessed 2026-12-11) |
| 화성 (`mars`) | $4.2828375214 \times 10^{13}$ | $3{,}396{,}200$ | $1.95545 \times 10^{-3}$ | $11{,}100$ | $7.0882181 \times 10^{-5}$ | `cite` (NASA NSSDCA Mars Fact Sheet / JPL SSD MRO110C, accessed 2026-12-11) |
| 달 (`moon`) | $4.902800066 \times 10^{12}$ | $1{,}738{,}100$ | $2.0326 \times 10^{-4}$ | $0$ (`default`) | $2.6616995 \times 10^{-6}$ | `cite` (JPL DE440 / GRAIL GRGM1200A / NASA NSSDCA Moon Fact Sheet, accessed 2026-12-11; $H=0$은 `default`) |

- 모든 진단 출력(`specific_mechanical_energy`, `specific_angular_momentum_norm`, `circular_orbit_speed`, `circular_orbit_period`, `j2_nodal_regression_rate`)은 `BadgedValue(value, unit, badge=Badge.SIM, source=...)`로 반환한다.

### 4. 근사 등급과 모델 한계 (V1)

- **근사 등급**: `MODEL_GRADE = "L1"` (`3자유도 점질량 궤도·대기 역학 (RK4)`).
- **활성 근사 라벨** (`SPACE_DYNAMICS_APPROXIMATION_LABELS`):
  1. 점질량 2체 중력 + $J_2$ 편평도 항 (고차 조화항·제3천체 섭동 미포함)
  2. 등온 지수 대기 밀도 모델 (고도·위도·계절·태양활동 변화 미포함, 화성은 W-03d 표면 밀도 분포 연동)
  3. 상수 항력계수·단면적 집중 항력 (양력·마하수·희박기체 효과 미포함)
  4. 선택적 태양복사압 캐논볼 모델 (식/그림자·자세 의존 반사율 미포함)
- **이 모델이 보지 않는 것** (`SPACE_DYNAMICS_OUT_OF_MODEL`):
  - $J_3$ 이상 고차 중력 조화항, 비대칭 테서럴/섹터럴 항(예: 달 매스콘), 태양·달 등 제3천체 섭동.
  - 다층 비등온·계절·시각·태양활동(F10.7) 의존 대기(NRLMSISE-00, Mars-GRAM 등)와 3차원 바람.
  - 6자유도 자세 동역학, 공력 양력·모멘트, 천음속/극초음속 마하수·누센수 의존 $C_d$.
  - 행성 그림자(식)에 의한 SRP 차단 및 비구형 표면 반사.
  - 상대론적 보정 및 수천 궤도 이상 장기 적분에서의 심플렉틱 에너지 보존(RK4는 비심플렉틱 4차 명시 적분기).

### 5. 해석해 대조 및 검증 기준 (`packages/engine/tests/test_space_dynamics.py`)

| 검증 항목 | 기준 (허용 오차) | 대상 행성 / 조건 |
|---|---|---|
| 원궤도 주기 vs $2\pi\sqrt{r^3/\mu}$ | 상대 오차 $\le 10^{-6}$ | 지구(400 km), 화성(400 km), 달(100 km), 1000 step/orbit |
| 비역학적 에너지·각운동량 보존 (항력 OFF) | 상대 표류 $\le 10^{-9}$ (10 궤도) | 지구($e=0$), 화성($e=0.05$), 달($e=0.1$), 600 step/orbit; $J_2$ 켜짐 시 총 에너지($E_{2\text{body}} + U_{J_2}$) 및 $h_z$ $\le 10^{-9}$ |
| $J_2$ 승교점 회귀율 $\dot{\Omega}$ vs $-\frac{3}{2} n J_2 (R_{\text{eq}}/p)^2 \cos i$ | 상대 오차 $\le 10^{-3}$ | 지구($i=51.6^\circ$), 화성($i=45^\circ$), 달($i=45^\circ$), 5 교점 주기 평균 |
| 비트 결정론 | 64비트 IEEE-754 비트 완전 일치 | 세 행성 모두(J2 + 공전 대기 항력 + SRP + 외력 동시 활성) |
| 대기 밀도 단조감소 및 달 진공 | $\rho(h)$ 엄격 단조감소, 달 $\equiv 0.0$ | 지구·화성, 화성 W-03d 표본 추출 결정론 및 지지 구간 검사 |
| CB-03 무기 명칭 가드 회귀 | 무기/미사일/유도/탄두 입력 `WeaponNameRejectedError` 거부 | 영문·국문 무기 명칭 16종 거부, 민간 우주 명칭 10종 허용 |

---

## SP-02: 발사체·단 분리·추력 곡선 모델 (`vehicle.py`)

코드: `packages/engine/src/kinetra_engine/space/vehicle.py`
테스트: `packages/engine/tests/test_space_vehicle.py`
프리셋 데이터: `data/space/thrust_curves/synthetic_{a,b,c}_class.json`

### 1. 모델 구성

- **`Stage`**: 건조질량(`dry_mass` [kg]), 추진제 질량(`propellant_mass` [kg]), 그리고 두 가지 추진 정의 중 하나를 받는다.
  1. **상수 비추력(`isp_s`)**: `rated_thrust_n` [N] 또는 `burn_time_s` [s]와 함께 지정한다. 유효 배기속도는 $v_e = I_{\mathrm{sp}}\,g_0$이며, $g_0$은 `data/bodies/earth.json`의 CODATA 2018 표준 중력 가속도(`cite` 배지)에서 읽는다(코드 리터럴 없음).
  2. **시간별 추력 곡선(`ThrustCurveTable`)**: 조각별 선형 $(t, F(t))$ 표. 구간 밖에서는 외삽하지 않고 $0\;\mathrm{N}$을 반환한다. 총 충격량은 정확한 사다리꼴 적분 $I_{\mathrm{tot}} = \int F(t)\,dt$로 계산하며, `isp_s`가 없으면 $v_e = I_{\mathrm{tot}} / m_p$로 질량 보존을 정확히 맞춘다.
- **`Fairing`**: 페어링 질량과 분리 시각(`jettison_time_s` [s]).
- **`Vehicle`**: 직렬 다단 로켓(`stages[0]` 부스터 → `stages[-1]` 상단) + 선택적 `fairing` + 선택적 `payload_mass`.
  - `mass_at(t)`: 시점 $t$의 총 질량(페이로드 + 미분리 페어링 + 미분리 단 건조질량 + 잔여 추진제).
  - `thrust_at(t)`: 현재 연소 중인 단의 추력 크기 [N].
  - `separation_events()`: 모든 단 분리와 페어링 분리 이벤트를 `(time_s, kind, component_id)` 순으로 정렬해 반환한다.
  - `force_fn(direction=...)`: SP-01 `dynamics.accel(state, planet, vehicle_forces)`에 바로 넘길 수 있는 `force_fn(state) -> (fx, fy, fz)` [N]를 반환한다(고정 단위 벡터 또는 상태 의존 자세 함수 지원).
  - `twr_report(planet)`: `data/bodies/<planet>.json`의 행성 중력을 읽어 이륙 TWR, 단별 점화 TWR, 연소 시간을 계산한다(B-14 패턴 재사용).

### 2. 해석해 및 #577 필요조건 상한 일치성

- **치올콥스키 이상 $\Delta v$ (`delta_v_tsiolkovsky`)**: 각 단의 $\Delta v_i = v_{e,i}\ln(m_{0,i}/m_{1,i})$를 합산한다. 연소 도중 페어링이 분리되면 분리 전후 두 구간으로 정확히 나누어 적분한다. 테스트에서 해석해와 $10^{-9}$ 이내 일치를 검증한다.
- **질량 보존**: 임의 시각 $t$에서 $m(t) + m_{\mathrm{burned}}(t) + m_{\mathrm{jettisoned}}(t) = m(0)$이 부동소수점 오차 내에서 정확히 성립한다.
- **#577 `thruster_bound` 일치성 (`check_vehicle_necessary_bound`)**:
  - 요구 $\Delta v$가 치올콥스키 이상 상한을 초과하거나, 요구 수직 고도가 #577 `goddard_vertical_height_bound`(단일 단) 또는 무손실 충격 상한 $\Delta v^2/(2g)$(다단)을 초과하면 `INFEASIBLE_NECESSARY_CONDITION`을 반환한다.
  - 상한 이내 통과는 가능성 증명이 아니며 실제 궤적 시뮬레이션(V1)이 필요하다.

### 3. 추력 곡선 출처·배지 정책 (V5)

- JSON(`load_thrust_curve_json`)과 ThrustCurve RASP `.eng`(`parse_rasp_eng`) 가져오기를 지원한다.
- 모든 가져온 곡선은 비어 있지 않고 자리표시가 아닌 `badge`와 `source.ref`가 필수이며, `badge == "cite"`이면 `source.locator` 또는 `source.url`이 없으면 거부한다(`ThrustCurveValidationError`).
- 저장소에 동봉된 `data/space/thrust_curves/synthetic_{a,b,c}_class.json`은 외부 데이터시트 재배포 라이선스 불명확성을 피하기 위해 제작한 교육용 합성 예시이며, `badge: "declared"`로 정직하게 표기하고 외부 출처·제조사 측정을 주장하지 않는다.
- 모든 수치 출력(`BadgedValue`)은 단위(`Unit`), 배지(`sim|cite|declared|estimate` — 해석 계산은 입력 중 가장 약한 배지 `weakest`), 출처(`Source`), 입력 배지 분해(`inputs`)를 함께 반환한다.

### 4. 모델 한계 및 범위 밖 (Honesty / V1)

- **단일 축·강체 가변질량 근사**: 6자유도 자세 동역학, 추력중심 어긋남, 추진제 슬로싱, 연소 중 무게중심 이동을 모델링하지 않는다.
- **고도 무관 상수 $I_{\mathrm{sp}}$**: 대기압에 따른 노즐 배압 손실과 진공/해면 $I_{\mathrm{sp}}$ 전환을 포함하지 않는다.
- **순간 분리**: 단·페어링 분리는 지정 시각에 질량을 즉시 제거하며, 분리 스프링 충격량·기구 간섭은 다루지 않는다.
- **병렬 부스터 미포함**: 현재 `Vehicle`은 직렬 다단(serial staging)만 지원한다.
- **안전선 범위 밖(CB-03)**: 미사일·로켓런처·유도·표적·탄두·신관·추진제 화학·실물 제작 도면/BOM은 지원하지 않으며, 무기 명칭 입력은 `check_non_weapon_text`가 `SpaceSafetyLineError`로 거부한다(우회 플래그 없음, `kinetra_engine.pvp`와 코드 공유 없음).


---

## SP-03: 물로켓 2상 가변질량 모델 (`water_rocket.py`, 이슈 #805)

- 상태: 구현됨 (`packages/engine/src/kinetra_engine/space/water_rocket.py`, 테스트 `packages/engine/tests/test_water_rocket.py`).
- 근거: 이슈 #805(SP-03), 핵심 가치 **V1 정직한 판정** · **V5 깨끗한 출처**, 교실 반복 실험(YAC) 및 3행성 통합 물리 시뮬레이션.
- 안전선 (범위 밖): 로켓런처·미사일·유도·표적·탄두·신관·추진제 화학·실물 제작 도면/BOM 금지. 무기 명칭 입력은 기존 CB-03/CB-07a 가드 패턴(`kinetra_core.export_policy.has_real_weapon_designation` + `kinetra_engine.agent.safety.DEFAULT_SAFETY_GUARD` + 비무기 토큰 가드)으로 거부하며, 대결 모듈(`kinetra_engine.pvp`)과 코드를 전혀 공유하지 않는다.

### 1. 입력과 데이터 출처 (V5)

| 입력 | 단위 (SI) | 설명 / 검증 범위 |
|---|---|---|
| `bottle_volume_m3` | `m^3` | 병 내부 총 부피 (`> 0`) |
| `water_volume_m3` | `m^3` | 초기 물 부피 (`0 <= V_w < V_b`) |
| `gauge_pressure_pa` | `Pa` | 대기압 대비 초기 게이지 압력 (`> 0`) |
| `nozzle_diameter_m`, `nozzle_cd` | `m`, `1` | 노즐 출구 직경 (`> 0`), 유량계수 (`0 < Cd <= 1`) |
| `dry_mass_kg` | `kg` | 건조질량(병 + 핀 + 노즈콘 + 탑재체, `> 0`) |
| `drag_coefficient`, `frontal_area_m2` | `1`, `m^2` | 항력계수 (`>= 0`), 단면적 (`> 0`) |
| `launch_angle_rad` | `rad` | 수평면 기준 발사각 (`0 < theta <= pi/2`, 기본 `pi/2`) |
| `launch_tube_length_m`, `launch_tube_diameter_m`, `launcher_volume_m3` | `m`, `m`, `m^3` | 선택적 발사관 피스톤 길이·외경(`<= nozzle_diameter_m`)·발사대 플레넘 부피 |
| `expansion_mode` | `isothermal` \| `adiabatic` | 기체 팽창 지수 명시 플래그 (`k = 1.0` 또는 `k = gamma = 1.4`) |
| `planet_id`, `liquid_id` | ID | `data/bodies/{earth,mars,moon}.json` 및 `data/liquids/freshwater.json` 에서만 로드(중력·물 밀도 리터럴 하드코딩 금지) |

### 2. 순차 물리 단계 및 적분

결정론적 고정 타임스텝 RK4(`dt_boost_s = 1e-4 s`, `dt_coast_s = 1e-3 s`)로 네 단계를 순차 적분한다. 단계 경계(발사관 이탈, 물 고갈, 공기 블로다운 종료, 정점 `vz = 0`, 착지 `z = 0`)는 이분법으로 정확히 찾아 재현성과 질량 보존 오차(`< 1e-12 kg`)를 확보한다.

1. **발사관 피스톤 (`launch_tube`, 선택)**: 발사관 길이와 직경이 양수일 때 노즐을 밀봉한 피스톤으로 모델링한다. 가용 기체 부피 $V_{\text{lt},0} = V_{\text{air},0} + V_{\text{launcher}}$ 가 이동거리 $s$ 에 따라 $V(s) = V_{\text{lt},0} + A_{\text{lt}} s$ 로 팽창하며 추력 $F = \max(0, (p - p_{\text{atm}}) A_{\text{lt}})$ 를 낸다.
2. **물 배출 (`water_expulsion`)**: 비압축성 베르누이 유출 $v_e = \sqrt{2(p - p_{\text{atm}})/\rho_w}$, 유량 $\dot{m}_w = \rho_w C_d A_{\text{noz}} v_e$, 추력 $T = \dot{m}_w v_e = 2 C_d A_{\text{noz}} (p - p_{\text{atm}})$. 병 내부 기체 압력은 명시적 `expansion_mode` 플래그에 따라 등온($k = 1$) 또는 단열($k = \gamma$) 법칙 $p = p_0 (V_{\text{air},0}/V_{\text{air}})^k$ 로 갱신된다.
3. **공기 블로다운 (`air_blowdown`)**: 물 고갈 후 잔여 압축 공기의 1D 등엔트로피 노즐 방출. 임계압력비 $p^* / p = (2/(\gamma+1))^{\gamma/(\gamma-1)}$ 로 초크(음속 출구, $p_e = p^* \ge p_{\text{atm}}$)와 비초크(아음속, $p_e = p_{\text{atm}}$) 영역을 구분하고, 추력 $T = \dot{m}_g v_e + C_d A_{\text{noz}}(p_e - p_{\text{atm}})$ 를 적분한다.
4. **탄도 비행 (`ballistic_coast`)**: SP-01 `kinetra_engine.space.dynamics`의 `PlanetModel.from_body`, `atmosphere_density`, `drag_force`를 직접 호출하여 3행성 동일 코드 경로로 중력과 집중 2차 항력을 적용한다 (`disclosure.dynamics_backend == "sp01_dynamics"`).

### 3. 출력 배지 및 FL-04b 방식 근사 등급·한계 고지

모든 수치 출력(`apogee_m`, `burnout_velocity_m_s`, `total_impulse_n_s`, `energy_balance.*` 등)은 `kinetra_core.Quantity`로 `sim`/`cite`/`default`/`declared` 배지와 출처를 가진다.

- **근사 등급 (`approximation_tier`)**: `L1-lumped-1D-bernoulli-isentropic`
- **자동 부착 근사 라벨 (`approximation_labels`)**:
  - `근사: 1D 비압축 베르누이 물 배출(노즐 유량계수 Cd 집중)`
  - `근사: 이상기체 팽창(등온 또는 단열 플래그 명시, 응축·열전달 미포함)`
  - `근사: 1D 등엔트로피 공기 블로다운(초크/비초크 노즐 유동)`
  - `근사: 집중 2차 항력 및 균일 중력(SP-01 행성 모델)`
  - (발사관 사용 시) `근사: 1D 발사관 피스톤(누설·벽면 마찰 미포함)`
- **이 모델이 보지 않는 것 (`out_of_model_items`)**:
  1. **노즐 목 내부 비정상 유체 관성**: 병 테이퍼 형상에 따른 내부 물기둥 가속·수두 손실은 단순화했다.
  2. **수증기 응축·열전달**: 단열 팽창 시 병 내부 수증기 응축 잠열과 병벽 열전달은 계산하지 않는다.
  3. **슬로싱·2상 기포 혼합**: 배출 말기 공기-물 계면 불안정(테일러 불안정)과 혼합 유동은 모델 밖이다.
  4. **병 탄성 팽창·수축**: 가압 시 PET 병의 탄성 부피 팽창 및 감압 복원 에너지는 포함하지 않는다.
  5. **6자유도 공력·바람**: 핀 안정성, 받음각, 측면 바람, 피칭/요잉 자세 흔들림은 모델 밖이다.
- **행성 액체 출처 고지 (FL-02c)**: 지구 외 행성(화성·달)에서 `freshwater`를 사용하면 `disclosure.non_natural_liquid_notice`에 `"이 행성 표면에 이 액체가 있다는 근거는 없습니다(사용자 선언)"`을 자동 첨부한다.

### 4. 공개 참조 모델 대조 요약

Dean Wheeler의 Sim Water Rocket 공식 JavaScript 포트(Air Command Water Rockets Simulator, `http://www.aircommandrockets.com/sim/simulator.htm`)의 공개 프리셋 3종과 동일 입력으로 대조한 결과 정점 고도와 연소 종료 속도 모두 ±5% 이내로 일치한다(세부 입력 표·방정식 차이·재현 명령은 `docs/research/sp03-water-rocket-reference.md` 참고).


---

## SP-04: 임무 계층 — 중력 턴 상승·궤도 진입·호만 전이·몬테카를로 판정 (이슈 #806)

- 상태: 구현됨 (`packages/engine/src/kinetra_engine/space/mission.py`, `packages/judge/src/kinetra_judge/space_mission.py`, 테스트 `packages/engine/tests/test_space_mission_engine.py`, `packages/judge/tests/test_space_mission.py`).
- 근거: 이슈 #806 (SP-04), 핵심 가치 **V1 정직한 판정** · **V5 깨끗한 출처**.
- 의존성 재사용: 물리 적분·중력·대기항력은 SP-01(`space/dynamics.py`), 다단 발사체·질량·단 분리·추력은 SP-02(`space/vehicle.py`), 몬테카를로 독립 스트림 샘플링 및 95% Wilson 신뢰구간은 J-01a(`kinetra_judge/mc.py`)를 직접 호출하며 물리를 중복 구현하지 않는다.

### 1. 데이터 기반 대기 상한 (`atmosphere_ceiling_m`)

- 코드에 행성별 고정 고도나 중력/밀도 리터럴을 두지 않고, `data/bodies/{earth,mars,moon}.json`에서 읽은 표면 밀도 $\rho_0$와 SP-01 등온 지수 대기 척도고도 $H$로부터 임계 밀도 $\rho_{\text{ceil}} = 5.5\times 10^{-7}\,\text{kg/m}^3$(`RHO_ATMOSPHERE_CEILING_KG_M3`, 배지 `default`)에 해당하는 고도를 산출한다.
  $$h_{\text{ceil}} = \begin{cases} 0 & (\rho_0 \le 0 \text{ 또는 } H \le 0) \\ \max\left(0,\; H \ln(\rho_0 / \rho_{\text{ceil}})\right) & (\text{그 외}) \end{cases}$$
- 산출 값: 지구 약 124.2 km, 화성 약 114.1 km, 달 정확히 0.0 m(진공). 화성 W-03d 표본 추출 시 배지가 `estimate`로 연동된다.

### 2. 중력 턴 상승(`PitchProgram`, `simulate_ascent`)과 궤도 요소(`orbital_elements_from_state`)

- **피치 프로그램 (`PitchProgram`)**: 수직 유지 구간(`vertical_hold_s`, `turn_start_altitude_m`) → 킥각(`kick_angle_rad`) 이후 멱법칙 피치 전환(`turn_exponent`, `turn_end_altitude_m`) → 수평 가속(`final_pitch_rad`). 선택적 `target_apoapsis_altitude_m` + `circularize_at_apoapsis=True` 설정 시 상단 1차 엔진 정지(SECO-1) → 원점 관성 비행 → 잔여 추진제 범위 내 원궤도화 연소(SECO-2)를 수행한다.
- **고전 궤도 요소 (`orbital_elements_from_state`)**: 3차원 PCI 상태 $(\mathbf{r}, \mathbf{v})$에서 $(a, e, i, \Omega, \omega, \nu)$, 근점/원점 고도, 궤도 주기, 비역학적 에너지, 궤도 유형(`circular|elliptic|parabolic|hyperbolic|suborbital_radial`)을 추출한다.
- **궤도 진입 판정 및 단별 $\Delta v$ 부족 리포트 (`evaluate_orbit_insertion`)**:
  - 성공 조건: 지표 충돌 없음, 속박 궤도($e < 1$), 근점 고도 $h_p > h_{\text{ceil}}$ (및 선택적 목표 최소 근점 고도·최대 이심률 충족).
  - 실패 시 이륙 TWR 부족(`insufficient_liftoff_twr`), 탄도 충돌(`suborbital_impact`), 대기 상한 미만 근점(`periapsis_below_atmosphere_ceiling`), 목표 미달 등을 분류하고, **어느 단(`culprit_stage_id`)에서 $\Delta v$ 또는 추력이 얼마나 부족했는지** `StageDeltaVDeficit` 목록으로 보고한다.

### 3. 호만 전이 (`compute_hohmann_transfer`, `execute_hohmann_transfer`)

- 두 원궤도 반지름 $r_1, r_2$에 대해 해석해 2-충격 호만 전이량($\Delta v_1, \Delta v_2, \Delta v_{\text{tot}}, T_{\text{transfer}}$)을 계산하고, SP-01 RK4로 전이 반타원 궤적을 적분한 뒤 두 번째 연소를 적용해 도달 반지름·속도 오차 및 가용 $\Delta v$/추진제 부족량을 반환한다. 해석해 대비 상대 오차 $\le 10^{-6}$을 테스트로 검증한다.

### 4. 몬테카를로 판정(`kinetra_judge/space_mission.py`, V1)

- **1회 미리보기 vs 판정 분리 (V1)**:
  - `simulate_ascent`, `evaluate_orbit_insertion`, `execute_hohmann_transfer`, `run_space_mission_preview`의 모든 단일 실행 출력은 `run_kind = "preview"`, `is_verdict = False`, `preview_notice = "1회 실행. 판정이 아닙니다"`를 고정 부착한다.
  - `judge_space_mission`은 `n >= 2`를 강제(`n < 2`이면 `ValueError` 거부)하며, `kinetra_judge.mc.sample_assumptions`의 J-01a 행별 독립 시드 스트림(`derive_seed(seed, "assumption", key)`)으로 `thrust_scale`, `mass_scale`, `drag_scale`(및 화성의 W-03d `mars_surface_density`)을 샘플링해 `p_success`와 95% Wilson 신뢰구간(`wilson_ci`), 단별 실패 귀속 집계(`stage_failure_summaries`)를 `SpaceMissionVerdict` 스키마로 반환한다.
- **안전선 (CB-03)**: `mission_name`, `vehicle.id`, `vehicle.name`, `stage_id` 등 모든 명칭 입력에 SP-01 `reject_weapon_name`과 SP-02 `check_non_weapon_text`를 우회 없이 적용하며 `kinetra_engine.pvp`와 코드를 공유하지 않는다.

## SP-07: 대회 비행 로그 CSV 대조 리포트 및 모형로켓 추력곡선 입력 (`space_flight_log.py`, `thrust_curve_import.py`, 이슈 #809)

- 상태: 구현됨 (`packages/judge/src/kinetra_judge/space_flight_log.py`, `packages/engine/src/kinetra_engine/space/thrust_curve_import.py`, 테스트 `packages/judge/tests/test_space_flight_log.py`, `packages/engine/tests/test_thrust_curve_import.py`).
- 근거: 이슈 #809(SP-07), 핵심 가치 **V5 깨끗한 출처** · **V1 정직한 판정**, G5 실측 대조·보정 루프.

### 1. 모형로켓 추력곡선 입력 (`space/thrust_curve_import.py`)

SP-02 `vehicle.py`의 `ThrustCurveTable`, `load_thrust_curve_json`, `parse_rasp_eng`를 중복 구현하지 않고 재사용하면서 사용자 추력곡선 가져오기를 확장한다.

- **지원 형식**:
  - CSV 시간-추력 표 (`parse_thrust_curve_csv`): 단위를 헤더(`time_s`/`time_ms`, `thrust_n`/`thrust_kn`/`thrust_lbf`) 또는 명시적 인자로 선언해야 하며, 단위 미선언·충돌은 거부한다. `lbf -> N` 환산은 `data/bodies/earth.json`의 CODATA 표준 중력을 사용한다(중력 리터럴 없음).
  - RASP `.eng` (`import_rasp_eng_curve`): 주석·헤더·출처 안전선 검사 후 `vehicle.parse_rasp_eng`에 위임한다.
  - JSON (`import_thrust_curve_json`) 및 파일 확장자 자동 분기 (`load_thrust_curve_file`).
- **V5 출처·라이선스 필수 (`ThrustCurveProvenance`)**:
  - 비어 있거나 자리표시자(`TBD`, `출처 없음` 등)인 `source` 또는 `license`는 모두 거부한다.
  - `license`는 `kinetra_core.spdx.check_spdx` 허용 목록으로 검증한다(`NC`, `NOASSERTION`, `NONE`, `UNKNOWN` 거부).
  - 사용자 입력 곡선은 기본 `Badge.DECLARED`(`declared`) 배지를 부여한다.
- **안전선 (CB-03, 입력·출력 양방향 차단)**:
  - `check_non_weapon_text` + `reject_weapon_name`으로 무기·미사일·런처·유도·탄두 명칭을 거부한다.
  - `check_no_propellant_formulation_key` / `check_no_propellant_formulation_text`로 추진제 배합·화학 조성·산화제/바인더 비율·제조 절차 관련 필드와 텍스트를 **입력과 출력(`to_dict` 허용 키 목록 포함) 모두에서 거부**한다(`PropellantFormulationRejectedError`).

### 2. 대회 비행 로그 CSV 대조 리포트 (`kinetra_judge/space_flight_log.py`)

M-09(`earth_validation.py`) 하네스 방식을 따라 시뮬레이션 예측(`PredictedFlightProfile` — SP-01 `dynamics.propagate` 또는 SP-03 `simulate_water_rocket` 결과에서 직접 변환 가능)과 비행 로그 CSV를 대조한다.

- **CSV 가져오기 (`parse_flight_log_csv`)**:
  - 필수 열: 시간(`time_s`/`time_ms`), 고도(`altitude_m`/`altitude_ft`), 가속도(`accel_m_s2`/`accel_g`). 단위 미선언 입력은 거부하며 `accel_g` 환산은 `data/bodies/earth.json` 표준 중력을 읽는다.
  - 출처(`source`)와 SPDX 라이선스(`license`) 필수, 무기·추진제 배합 입력 거부.
- **예측 대비 오차 리포트 (`FlightErrorMetrics`, `FlightLogComparisonReport`)**:
  - 겹치는 시간 구간에서 고도 RMSE/MAE/최대오차/편향, 가속도 RMSE/MAE/최대오차/편향, 정점 고도 오차(`apogee_delta_m`, `apogee_rel_error`), 정점 도달 시간 오차(`time_to_apogee_delta_s`), 최대 가속도 오차를 계산하고 허용 기준 초과 시 `mismatch_detected=True`로 보고한다.
  - M-09 정직성 규율: `SYNTHETIC_HARNESS_CHECK` 로그는 항상 `SYNTHETIC_ONLY` (`l3_verified=False`, `[확인 필요]`)로 유지되며, 실측 후 보정한 예측(`post_hoc_tuned=True`)이나 사전 등록 감사 실패는 `POST_HOC_CALIBRATION_ONLY`("보정 뒤 수치를 검증이라 부르지 않는다")로 기록한다. 단일 예측은 `is_verdict=False`("1회 실행. 판정이 아닙니다")로 명시한다.
- **보정 제안 (`CalibrationSuggestion`)**:
  - 오차 패턴에 따라 항력계수(`drag_coefficient`), 건조질량(`dry_mass_kg`), 선언 추력 배율/노즐 유량계수(`thrust_scale_declared`), 센서 시각 동기화(`sensor_timing_offset_s`) 점검 항목을 생성한다.
  - 모든 제안은 `label="[제안]"`과 `auto_applied=False`가 강제되며, 시뮬레이션 입력·예측 객체에 **절대 자동 적용되지 않는다**. 추진제 배합·화학 항목은 제안 대상에서 완전히 배제된다.

## SP-06: Halo 연동 — 발사·궤도 리플레이 영상과 공유 링크 (이슈 #808)

- 상태: 구현됨 (`tools/media/space_cameras.py`, `tools/media/space_halo_builders.py`, `tools/media/render_halo_demos.py` 확장, `design/exports/halo/manifest.json` SP-06 3편 추가, `design/exports/halo/space-trajectories/*.json`, `apps/studio/src/halo/space-orbit-replay.ts`, 테스트 `tools/media/tests/test_halo_manifest.py` · `apps/studio/test/space-orbit-replay.test.ts`).
- 근거: 이슈 #808(SP-06), 핵심 가치 **V4 보여줄 수 있는 결과** · **V1 정직한 판정** · **V5 깨끗한 출처**.
- 안전선 (CB-03): 교육·민간 우주 발사체·물로켓 리플레이 전용. 카메라 프리셋·에피소드 라벨은 `kinetra_engine.space.dynamics.reject_weapon_name`으로 무기 명칭을 거부하며 `kinetra_engine.pvp`와 코드를 공유하지 않는다.

### 1. 우주 카메라 프리셋과 V4 궤적 불변 (`tools/media/space_cameras.py`)

기존 Halo 파이프라인에 우주 발사·궤도 전용 읽기 전용 카메라 프리셋 2종을 추가했다.

| 프리셋 종류 | 프리셋 ID | 좌표계 | 역할 |
|---|---|---|---|
| `tracking` (`추적 카메라`) | `space-tracking-local`, `space-tracking-orbital` | `local_xz`, `pci_3d` | 발사체·우주선과 속도/추력 접선 방향을 추적 |
| `orbit_overview` (`궤도 전경 카메라`) | `space-overview-local`, `space-orbit-overview` | `local_xz`, `pci_3d` | 행성 구체(위·경선, 대기 테두리)와 전체 궤도 타원·비행 호를 조망 |

- **V4 해시 불변 검증 (`verify_space_trajectory_unchanged`)**: 모든 데모는 시뮬레이션 직후와 추적·전경 카메라 평가 전후에 `compute_space_trajectory_hash` SHA-256 다이제스트를 비교해 카메라 연출이 물리 궤적을 1비트도 바꾸지 않음을 강제한다.
- 모든 프리셋은 V5 출처 배지(`default` 또는 `declared`)와 `source_ref`를 가진다.

### 2. 실측 데모 3편과 Release 에셋 (`halo-demos-space-v1`)

`tools/media/render_halo_demos.py --space-only`는 기존 H-07 5편(`halo-demos-v1`)을 그대로 유지한 채 SP-01/SP-02/SP-03 실제 엔진 실행에서 1280×720, 24 fps, ≤30 s, ≤8 MB H.264 MP4 3편을 생성해 GitHub Release `halo-demos-space-v1`에 올리고 `design/exports/halo/manifest.json`에 SHA-256·URL·H1 플랫폼 태그·V4 궤적 해시를 기록한다.

| 키 | 파일명 | 물리 엔진 경로 | 정직성·배지 고지 (V1/V5) |
|---|---|---|---|
| `sp06_water_rocket` | `sp06-water-rocket-earth.mp4` | SP-03 `simulate_water_rocket` (지구, 담수) | L1 `1회 실행. 판정이 아닙니다`, `data/bodies/earth.json`·`data/liquids/freshwater.json` 인용, L3 실물 검증 없음 |
| `sp06_model_rocket` | `sp06-model-rocket-3planets.mp4` | SP-02 `Vehicle` (`synthetic_c_class.json`) + SP-01 `dynamics` (지구·화성·달) | L1 `1회 실행. 판정이 아닙니다`, 합성 추력곡선 `declared`, 3행성 상수 `cite`, L3 실물 검증 없음 |
| `sp06_two_stage_leo` | `sp06-two-stage-leo-earth.mp4` | SP-02 2단·페어링 분리 + SP-01 `dynamics` (2체+J2+항력 직접 적분) | SP-04 미션 판정 전 L1 직접 적분 미리보기 명시, 근지점·원지점·이심률 `sim`, L3 실물 검증 없음 |

### 3. 공유 플레이 페이지 궤도 리플레이 (`apps/studio/src/halo/space-orbit-replay.ts`)

- 각 데모의 다운샘플링 궤적 JSON(`design/exports/halo/space-trajectories/*.json`, 스키마 `kinetra-space-replay/1`)을 저장소에 커밋한다.
- `SpaceOrbitReplayPanel`은 커밋된 궤적 JSON을 재시뮬레이션 없이 읽기 전용으로 검증(`validateSpaceReplayDocument`)·재생하며, `추적 카메라`와 `궤도 전경 카메라` 전환 및 타임라인 탐색 시 `computeSpaceReplayDigest` 해시 불변(V4)과 L1/L3 정직성 고지를 유지한다.
