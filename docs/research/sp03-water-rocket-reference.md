# SP-03 물로켓 공개 참조 모델 대조 보고서 (이슈 #805)

- 작성일: 2026-12-11
- 대상 모듈: `packages/engine/src/kinetra_engine/space/water_rocket.py`
- 검증 테스트: `packages/engine/tests/test_water_rocket.py`
- 핵심 가치: **V1 정직한 판정** · **V5 깨끗한 출처**

## 1. 공개 참조 모델 출처 (1차 소스)

| 항목 | 출처 및 URL | 확인일 | 비고 |
|---|---|---|---|
| 추력·비행 물리 방정식 원본 | Dean Wheeler (BYU), *Dean's Benchtop: Water-Rocket Thrust Equations* (`thrust_eqns.pdf`, v0.6, 2002) — `http://www.et.byu.edu/~wheeler/benchtop/thrust.php` | 2026-12-11 | 3단계(발사관·물·공기) + 탄도 비행 지배방정식 원본 |
| 탄도 비행 해석해 | Dean Wheeler (BYU), *Water-Rocket Flight Equations* — `http://www.et.byu.edu/~wheeler/benchtop/flight.php` | 2026-12-11 | 2차 항력 닫힌 해 $h_{\text{ap}} = h_0 + \frac{v_t^2}{2g}\ln(1 + (v_0/v_t)^2)$ |
| 공식 JS 시뮬레이터 구현 | Air Command Water Rockets, *Water Rocket Simulator* (Dean Wheeler Sim Water Rocket JS 포트, George Katz v0.4, 2017–2020) — `http://www.aircommandrockets.com/sim/simulator.htm` | 2026-12-11 | 솔버 코드 `ui/compressed.js`, 기본/프리셋 입력 `ui/ui.js` 직접 공개 |
| 보조 문헌 교차 확인 | Bernardo Bahia Monteiro (2020), *Water Rocket — OpenMDAO/Dymos* — `https://openmdao.github.io/dymos/examples/water_rocket/water_rocket.html` | 2026-12-11 | 단순 베르누이 모델과 Wheeler(2002) 공기 블로다운 차이에 대한 배경 근거 |

> 참고: `http://www.aircommandrockets.com/sim/ui/ui.js` 와 `http://www.aircommandrockets.com/sim/ui/compressed.js` 는 브라우저에 그대로 배포되는 공개 클라이언트 JavaScript다. 아래 참조 정점 고도와 연소 종료 속도는 해당 공개 JS 솔버(`Engine.run(...)`)에 공개 프리셋 입력을 그대로 실행해 얻은 결정론적 수치다.

## 2. 대조 입력 세트 (SI 단위)

Air Command `ui/ui.js`의 `defaultParameters` 및 `defaultCharlieParameters`와 발사관 확장 케이스 1종(총 3개 케이스)을 사용한다.

> 단위 주석: `ui/compressed.js` 의 `Engine.run()`은 `p = 101325 * (t.gPressure + 1)` 로 절대압을 계산한다. 따라서 `gPressure = 7.0`은 게이지 압력 $7.0 \times 101{,}325 = 709{,}275\ \text{Pa}$ 에 해당한다.

| 파라미터 | Case 1: Default (2.1 L) | Case 2: Default + Launch Tube | Case 3: Charlie (7.32 L) | 출처 / 배지 |
|---|---:|---:|---:|---|
| `bottle_volume_m3` | `0.0021` m³ (2.1 L) | `0.0021` m³ | `0.00732` m³ (7.32 L) | `ui/ui.js` (`cite`) |
| `water_volume_m3` | `0.0005` m³ (0.5 L) | `0.0005` m³ | `0.0020` m³ (2.0 L) | `ui/ui.js` (`cite`) |
| `gauge_pressure_pa` | `709,275` Pa (`7.0 * 101325`) | `709,275` Pa | `6,986,358.75` Pa (`68.95 * 101325`) | `ui/ui.js` (`cite`) |
| `nozzle_diameter_m` | `0.022` m (22 mm) | `0.022` m | `0.015` m (15 mm) | `ui/ui.js` (`cite`) |
| `nozzle_cd` (`effWat`/`effGas`) | `0.97` | `0.97` | `0.97` | `ui/ui.js` (`cite`) |
| `dry_mass_kg` | `0.100` kg | `0.100` kg | `1.570` kg | `ui/ui.js` (`cite`) |
| `drag_coefficient` | `0.50` | `0.50` | `0.69` | `ui/ui.js` (`cite`) |
| `frontal_area_m2` ($\frac{\pi}{4} D_{\text{bot}}^2$) | `0.008659` m² ($D=0.105$ m) | `0.008659` m² | `0.003157` m² ($D=0.0634$ m) | `ui/ui.js` (`cite`) |
| `launch_tube_length_m` | `0.0` m | `0.25` m | `0.0` m | Case 2 검증용 (`declared`) |
| `launch_tube_diameter_m` | `0.0` m | `0.020` m | `0.0` m | Case 2 검증용 (`declared`) |
| `launcher_volume_m3` | `0.0` m³ | `0.0002` m³ (0.2 L) | `0.0` m³ | Case 2 검증용 (`declared`) |
| `ambient_temperature_k` | `298.15` K | `298.15` K | `298.15` K | `ui/ui.js` (`cite`) |
| `expansion_mode` | `adiabatic` ($\gamma = 1.4$) | `adiabatic` ($\gamma = 1.4$) | `adiabatic` ($\gamma = 1.4$) | `ui/ui.js` (`cite`) |
| `planet_id` / `liquid_id` | `earth` / `freshwater` | `earth` / `freshwater` | `earth` / `freshwater` | `data/bodies/earth.json`, `data/liquids/freshwater.json` (`cite`) |

## 3. 대조 결과 (목표 허용오차: 정점 고도 ±5%)

| 케이스 | 지표 | Air Command / Wheeler 참조값 (`sim` ref) | SP-03 (`water_rocket.py`, `sim`) | 상대 오차 | 판정 (±5%) |
|---|---|---:|---:|---:|---|
| Case 1: Default (2.1 L) | 정점 고도 $h_{\text{ap}}$ | `59.548` m | `60.194` m | `+1.09%` | PASS |
| Case 1: Default (2.1 L) | 연소 종료 속도 $v_{\text{bo}}$ | `78.052` m/s | `77.655` m/s | `-0.51%` | PASS |
| Case 1: Default (2.1 L) | 총 충격량 $I_{\text{tot}}$ | `20.009` N·s | `20.197` N·s | `+0.94%` | PASS |
| Case 2: Default + Launch Tube | 정점 고도 $h_{\text{ap}}$ | `63.874` m | `64.632` m | `+1.19%` | PASS |
| Case 2: Default + Launch Tube | 연소 종료 속도 $v_{\text{bo}}$ | `85.306` m/s | `84.840` m/s | `-0.55%` | PASS |
| Case 3: Charlie (7.32 L, 69 bar) | 정점 고도 $h_{\text{ap}}$ | `693.918` m | `718.045` m | `+3.48%` | PASS |
| Case 3: Charlie (7.32 L, 69 bar) | 연소 종료 속도 $v_{\text{bo}}$ | `137.245` m/s | `139.459` m/s | `+1.61%` | PASS |

## 4. 잔여 차이(1%–3.5%)의 물리적·데이터적 원인 (V1 정직한 분석)

1. **대기 밀도 및 고도 변화**: Air Command 시뮬레이터는 298.15 K 이상기체 고정 밀도($1.1839\ \text{kg/m}^3$)를 전 고도에 상수로 사용한다. 반면 SP-03은 SP-01 `kinetra_engine.space.dynamics`(`PlanetModel.from_body`, `atmosphere_density`, `drag_force`)를 직접 호출해 Kinetra `data/bodies/earth.json`의 NASA NSSDCA 지표 밀도($1.217\ \text{kg/m}^3$)와 지수 고도 감쇠($H = 8{,}500\ \text{m}$)를 사용한다. Case 3(고도 ~700 m)에서는 지수 대기로 인한 고고도 밀도 감소가 정점 고도를 약 +3% 높이는 주원인이다.
2. **물 밀도 출처**: Air Command는 $997.0\ \text{kg/m}^3$ (25 °C), Kinetra는 `data/liquids/freshwater.json`의 $998.2072\ \text{kg/m}^3$ (20 °C, IAPWS-95)을 사용한다.
3. **수증기 응축 잠열 및 노즐 형상 내부 관성**: Air Command(`compressed.js`)는 상대습도 100% 수증기 응축 점프(`Condensation`)와 15구간 베지어 노즐 내부 유체 관성(`funcB`)을 포함하는 반면, SP-03은 `L1-lumped-1D-bernoulli-isentropic` 근사로 응축과 노즐 테이퍼 내부 관성을 모델 밖으로 명시했다.
4. **발사관 초기 기체 보정**: Air Command `LaunchTube`는 `u = lVol + volBot - volWat - 0.4 * ltLength * A_lt` 경험 보정항을 쓰며, SP-03은 기하학적 가용 기체 부피 $V_{\text{air},0} + V_{\text{launcher}}$ 를 그대로 적분한다.

## 5. 재현 명령

```bash
# SP-03 전체 단위·참조 대조·질량/에너지 수지·3행성·무기가드 테스트
uv run pytest packages/engine/tests/test_water_rocket.py packages/engine/tests/test_space_dynamics.py -q

# 중력·액체 밀도 리터럴 하드코딩 금지 검사
uv run pytest packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q -k "no_gravity_literal or no_density_literal"
```
