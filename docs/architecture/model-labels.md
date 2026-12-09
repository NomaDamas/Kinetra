# 모델 근사 라벨과 근사의 범위 (W-06, W-03b, X-01)

- 상태: 구현됨 (`packages/engine/src/kinetra_engine/compiler/gravity_label.py`, `packages/engine/src/kinetra_engine/compiler/labels.py`, `apps/studio/src/verdict/model-labels.ts`).
- 근거: 이슈 #464(W-06, PC-02 창업자 결정 2026-11-11, `docs/research/benchmarks/kerbal-space-program.md` B12 / 4.2절 ②), #84(W-03b), 핵심 가치 **V1 정직한 판정**·**V5 깨끗한 출처**.
- 범위 밖: 위치에 따라 변하는 중력, 구형 행성, 궤도 역학, 게임 편의 값(행성 축소·과장된 토크).

## 1. 모델 라벨 목록

컴파일 결과와 판정 카드의 가정표에는 모델이 사용하는 근사가 라벨로 노출된다. 라벨은 **표시와 투명성 고지**일 뿐 물리 상수나 궤적 계산을 바꾸지 않는다.

| 종류 (`kind`) | 라벨 원문 | 적용 조건 | 근거 모듈 / 이슈 |
|---|---|---|---|
| `gravity` | `근사: 균일 중력(행성별 g 하나)` | **세 행성(지구·화성·달) 모두에서 항상** | `kinetra_engine.compiler.gravity_label` (W-06, #464) |
| `drag` | `근사: 집중 항력` | 행성 표면 대기 밀도 > 0 (지구·화성; 달은 대기 밀도 0이므로 제외) | `kinetra_engine.compiler.drag` / `labels.py` (W-03b, #84) |
| `contact` | `근사: 접촉 마찰은 두 면 중 작은 계수, 정지·운동 구분 없이 운동 마찰 계수 하나` 등 | 컴파일된 접촉 모델 | `kinetra_engine.compiler.contact` (X-01e) |
| `filled` / `decomposed` | `근사: 충돌 프록시가 빈 곳을 메움(+N%)` 등 | 빈 곳이 있는 충돌 프록시 | `kinetra_engine.compiler.labels` (X-01a, B-01b/f) |
| `buoyancy` | `근사: 부력(프록시의 잠긴 부피)` | 수역이 있는 장면 | `kinetra_engine.compiler.labels` (FL-03a) |

### 판정 카드 "이 모델이 보지 않는 것"

균일 중력 모델(W-06)을 사용하는 모든 판정 카드의 **"이 모델이 보지 않는 것"** 목록에는 아래 항목이 포함된다:

- **중력 구배**: `높이에 따른 중력 변화, 중력 구배`

(기본 4개 항목 `CFD`, `연소`, `FEM`, `열`과 수역이 있을 때의 유체 4개 항목에 더해진다.)

## 2. 균일 중력 근사의 범위 (W-06)

평지 작업대에서는 행성 전체에 걸쳐 하나의 균일 중력 벡터 $(0, 0, -g)$ 를 사용한다. 여기서 $g$ 는 `data/bodies/{earth,mars,moon}.json` 에서 읽은 값 그대로이며(`load_body`), 라벨은 $g$ 값을 바꾸지 않는다.

### 고도 $h$ 에서의 상대 중력 차이

반지름 $R$ 인 구형 행성 표면($r = R$)과 고도 $h$ ($r = R + h$, $h \ge 0$)의 뉴턴 중력 가속도 비는 다음과 같다:

$$
\frac{g(h)}{g(0)} = \left(\frac{R}{R + h}\right)^2 = \left(1 + \frac{h}{R}\right)^{-2}
$$

따라서 $h \ll R$ 일 때 1차 테일러 전개에 의한 상대 차이는:

$$
\frac{|g(h) - g(0)|}{g(0)} = 1 - \left(\frac{R}{R + h}\right)^2 \approx \frac{2h}{R}
$$

수평 이동 거리 $d$ 에 따른 중력 방향의 구면 기울기(평지 $-Z$ 축 대비)는:

$$
\theta \approx \frac{d}{R}\ \text{[rad]}
$$

### 행성 평균 반지름 $R$ (문서·범위 안내 전용 `인용` 값)

아래 행성 반지름 $R$ 은 **근사 범위($2h/R$, $d/R$) 문서화와 범위 경고 전용**이며, **물리 시뮬레이션(MuJoCo)에 넣지 않는다**. 중력 가속도 $g$ 는 오직 `data/bodies/*.json` 의 값만 사용한다.

| 행성 | 부피 평균 반지름 $R$ | 배지 | 출처 및 읽은 날짜 | $2h/R = 0.1\%$ 고도 ($h$) | $2h/R = 1\%$ 고도 ($h$) |
|---|---:|---|---|---:|---:|
| 지구 (`earth`) | 6,371.0 km (`6,371,000 m`) | `인용` | [NASA NSSDCA Earth Fact Sheet](https://nssdc.gsfc.nasa.gov/planetary/factsheet/earthfact.html) (updated 2024-11-15, Bulk parameters `Volumetric mean radius (km)`, accessed 2026-11-11) | 약 3.19 km (3,185.5 m) | 약 31.9 km (31,855 m) |
| 화성 (`mars`) | 3,389.5 km (`3,389,500 m`) | `인용` | [NASA NSSDCA Mars Fact Sheet](https://nssdc.gsfc.nasa.gov/planetary/factsheet/marsfact.html) (updated 2025-05-19, Bulk parameters `Volumetric mean radius (km)`, accessed 2026-11-11) | 약 1.69 km (1,694.75 m) | 약 16.9 km (16,947.5 m) |
| 달 (`moon`) | 1,737.4 km (`1,737,400 m`) | `인용` | [NASA NSSDCA Moon Fact Sheet](https://nssdc.gsfc.nasa.gov/planetary/factsheet/moonfact.html) (updated 2024-01-11, Bulk parameters `Volumetric mean radius (km)`, accessed 2026-11-11) | 약 0.87 km (868.7 m) | 약 8.69 km (8,687 m) |

### 평지 작업대에서의 의미와 한계

- 일반적인 작업대 규모($h \le 100\ \text{m}$)에서 상대 중력 차이 $2h/R$ 는 지구 약 $0.0031\%$, 화성 약 $0.0059\%$, 달 약 $0.0115\%$ 로 $0.1\%$ 미만이다.
- 반면 고고도 비행(달 수 km 이상, 화성·지구 수십 km 이상)이나 장거리 이동에서는 $2h/R$ 또는 방향 기울기 $d/R$ 가 커지므로 평지 균일 중력 가정이 깨진다.
- `assess_uniform_gravity_scope` / `assess_trajectory_gravity_scope` 는 기본 기준(주의 `0.1%` / `0.001 rad`, 모델 범위 밖 `1%` / `0.01 rad`)을 넘으면 경고와 모델 밖 고지를 함께 반환한다.
- 위도별 자전 원심력·편평도, 국지 중력 이상(mascon 등), 조석력, 중력 구배 토크는 이 문서의 $2h/R$ 1차식에도 들어가지 않으며 모델 밖이다.
