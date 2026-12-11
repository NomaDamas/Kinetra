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

## SP-02: 발사체·다단 로켓 (`space/vehicle.py`)

*(SP-02 PR에서 작성 예정)*

---

## SP-03: 물로켓 시뮬레이션 (`space/water_rocket.py`)

*(SP-03 PR에서 작성 예정)*
