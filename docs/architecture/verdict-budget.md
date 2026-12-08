# 판정 소요 시간 예산과 표본 수 규칙 (J-04e)

- 상태: 구현됨. 코드는 `packages/judge/src/kinetra_judge/budget.py`(`VerdictTimeBudget`, `SampleBudgetPlan`, `VerdictProgress`, `BudgetedVerdict`, `BudgetPhase`, `choose_sample_count`, `estimate_monte_carlo_budget`, `estimate_verdict_budget`, `monte_carlo_with_budget`, `run_verdict_with_budget`, `worst_case_wilson_half_width`), 테스트는 `packages/judge/tests/test_budget.py`(`uv run pytest packages/judge -q -k budget`).
- 근거: 이슈 #175, `docs/plan/studio-plan.md` 4.5절과 J-04e 행, 몬테카를로 판정([`verdict-mc.md`](verdict-mc.md), J-01a), 핵심 가치 V1.
- 범위 밖: 교사용 리포트, PDF 내보내기, Studio UI 컴포넌트(J-04a~d는 웹 클라이언트에서 이 모듈이 내는 `SampleBudgetPlan`·`VerdictProgress`·`BudgetedVerdict` 데이터를 표시한다).

## 표본 수 규칙

판정 전에 실제 `verdict_sample` 표본 `probe_samples`개(기본 1개)를 돌려 현재 머신의 표본당 벽시계 시간 $t_1\,[\mathrm{s}]$를 잰 뒤, 예산 `VerdictTimeBudget`에 따라 표본 수 $n$을 정한다(`choose_sample_count`).

| 매개변수 | 기본값 | 배지 | 근거 |
|---|---|---|---|
| `target_time_s` | `15.0 s` | `기본값` | Studio 반복 작업에서 한 번 기다릴 수 있는 상호작용 예산 [제안] |
| `target_samples` | `30` | `기본값` | 최악 95% Wilson 반폭 ±16.8%p ($p=0.5$ 기준, `계산`) |
| `min_samples` | `10` | `기본값` | 최악 95% Wilson 반폭 ±26.3%p ($p=0.5$ 기준, `계산`). V1상 2 이상만 허용(1회 미리보기는 판정이 아니다) |
| `max_samples` | `100` | `기본값` | 최악 95% Wilson 반폭 ±9.6%p ($p=0.5$ 기준, `계산`). 자동 상한 |
| `probe_samples` | `1` | `기본값` | 표본 1회 실측 후 나머지를 외삽. `run_verdict_with_budget`은 탐침 표본을 표본 0으로 그대로 재사용한다 |
| `stop_on_budget` | `False` | `기본값` | `True`이면 `min_samples` 완료 이후 다음 표본 시작 시점에 경과 시간이 `target_time_s`를 넘었을 때만 조기 종료한다(표본 중간 중단 없음, `min_samples` 미만 중단 없음) |

규칙 식:

1. 예산 내 감당 가능 표본 수: $n_{\text{fit}} = \lfloor \text{target\_time\_s} / t_1 \rfloor$.
2. 계획 표본 수: $n_{\text{plan}} = \max(\text{min\_samples},\ \min(\text{target\_samples},\ \text{max\_samples},\ n_{\text{fit}}))$.
   - 예산이 넉넉하면 `target_samples`를 쓴다.
   - 예산이 모자라면 예산에 맞는 표본 수로 줄이고, `reduced_from_target=True`와 최악 95% Wilson 반폭을 라벨로 남긴다.
   - `min_samples`조차 예산을 넘기면 표본 수를 더 줄이지 않고 `min_samples`로 고정한 채 `exceeds_budget=True`와 초과 경고를 라벨로 남긴다.
3. 예상 소요 시간: $\hat{T} = n_{\text{plan}} \cdot t_1$ (`time_badge="estimate"`, `[추정]`).

### 표본 수별 최악 95% Wilson 신뢰구간 반폭 (`계산`, $p = 0.5$, $z = 1.959963984540054$)

| 표본 수 $n$ | 최악 95% Wilson 반폭 | $k = n/2$ 구간 |
|---:|---:|---|
| 10 (`min_samples`) | ±26.3%p (`0.263407`) | `[0.237, 0.763]` |
| 20 | ±20.1%p (`0.200702`) | `[0.299, 0.701]` |
| 30 (`target_samples`) | ±16.8%p (`0.168459`) | `[0.332, 0.668]` |
| 50 | ±13.4%p (`0.133555`) | `[0.366, 0.634]` |
| 100 (`max_samples`) | ±9.6%p (`0.096168`) | `[0.404, 0.596]` |

## 진행률과 탐침 표본 재사용

`run_verdict_with_budget`과 `monte_carlo_with_budget`은 다음 순서로 실행한다.

1. `sample_assumptions(rows, target_samples, seed)`로 분포 표본을 뽑는다. `mc.py`는 행별 독립 `np.random.default_rng(derive_seed(seed, "assumption", key))` 스트림을 쓰고 NumPy 표본 생성은 접두사가 일치하므로, 앞의 $k$개 표본은 `run_verdict(..., n=k, seed=seed)`와 비트 단위로 같다.
2. 탐침 `probe_samples`개(표본 `0 .. probe_samples - 1`)를 실제로 돌린 뒤 `choose_sample_count`로 `SampleBudgetPlan`을 만들고 첫 `VerdictProgress(phase="planned")`를 내보낸다. 탐침 표본은 버리지 않고 최종 판정에 그대로 포함한다.
3. 남은 표본마다 `VerdictProgress(phase="running")`를 콜백(`on_progress`)과 `BudgetedVerdict.progress_events`로 내보낸다. 각 이벤트는 `completed_samples`, `total_samples`, `progress` (`0.0 .. 1.0`), 실측 경과 시간 `elapsed_s`, 실측 평균 `mean_per_sample_s`, `[추정]` 총 예상 시간 `estimated_total_s`, `[추정]` 남은 시간 `estimated_remaining_s`, `exceeds_budget`을 담는다.
4. 완료 시 `phase="completed"`(또는 `stop_on_budget=True`로 조기 종료 시 `phase="stopped_at_budget"`), `progress=1.0`, `estimated_remaining_s=0.0`을 내보낸다.
5. 최종 `BudgetedVerdict.verdict`는 `badge="sim"`이며 `n_samples == completed_samples`로 같은 `seed`의 `run_verdict`와 비트 단위로 일치한다. 시간 추정과 진행률은 `time_badge="estimate"`(`[추정]`)로 분리되어 물리 판정 수치와 섞이지 않는다.

## 소요 시간 측정값 (`[추정]`, 실측)

아래 수치는 현재 개발 서버에서 실제 `run_verdict_with_budget`(기본 예산: `target_time_s=15.0 s`, `target_samples=30`, `min_samples=10`, `probe_samples=1`, `seed=17`, `timestep_s=0.002 s`)을 돌려 측정한 벽시계 시간이다. 벽시계 시간은 머신·CPU 부하·백그라운드 작업에 따라 변하므로 모두 `[추정]`이다.

- 측정 환경: Linux `7.0.0-31-generic` `x86_64`, `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz`, Python `3.12.3`, MuJoCo `4.0.0` (wheel), NumPy `2.5.4`, 커밋 `ae6f251` 기반 작업 트리.
- 측정 시점 부하(load average 1/5/15분): 시작 `(0.45, 0.59, 0.50)` → 종료 `(1.43, 0.87, 0.61)`.
- 재현 명령: `uv run pytest packages/judge -q -k budget` (규칙·결정론·실제 엔진 검증), 예시 프로젝트 측정은 `schemas/examples/Project.four-wheel-car.json`·`Project.rocket-car-skeleton.json`과 `packages/judge/tests/test_mc.py::block_on_ramp`에 `run_verdict_with_budget(..., seed=17)` 적용.

| 프로젝트 | 시뮬 길이 (틱 수) | 탐침 1회 실측 | 계획 표본 수 | 예상 총 시간 `[추정]` | 실제 총 시간 `[추정]` | 표본당 평균 `[추정]` | 축소 여부 | 예산 초과 |
|---|---:|---:|---:|---:|---:|---:|:---:|:---:|
| 경사로 블록 (`block_on_ramp`) | 1.0 s (500) | 159.7 ms | 30 | 4.79 s | 3.61 s | 119.9 ms | 아니오 | 아니오 |
| 경사로 블록 (`block_on_ramp`) | 2.0 s (1,000) | 211.9 ms | 30 | 6.36 s | 6.14 s | 204.0 ms | 아니오 | 아니오 |
| 경사로 블록 (`block_on_ramp`) | 5.0 s (2,500) | 531.8 ms | 28 | 14.89 s | 14.91 s | 530.7 ms | 예 | 아니오 |
| 4륜차 (`Project.four-wheel-car.json`) | 1.0 s (500) | 215.9 ms | 30 | 6.48 s | 6.71 s | 222.0 ms | 아니오 | 아니오 |
| 4륜차 (`Project.four-wheel-car.json`) | 2.0 s (1,000) | 430.6 ms | 30 | 12.92 s | 12.82 s | 423.6 ms | 아니오 | 아니오 |
| 4륜차 (`Project.four-wheel-car.json`) | 5.0 s (2,500) | 1063.2 ms | 14 | 14.89 s | 14.76 s | 1044.3 ms | 예 | 아니오 |
| 로켓 자동차 (`Project.rocket-car-skeleton.json`) | 1.0 s (500) | 277.6 ms | 30 | 8.33 s | 7.94 s | 263.5 ms | 아니오 | 아니오 |
| 로켓 자동차 (`Project.rocket-car-skeleton.json`) | 2.0 s (1,000) | 535.4 ms | 28 | 14.99 s | 14.73 s | 523.3 ms | 예 | 아니오 |
| 로켓 자동차 (`Project.rocket-car-skeleton.json`) | 5.0 s (2,500) | 1178.6 ms | 12 | 14.14 s | 14.05 s | 1163.5 ms | 예 | 아니오 |

관찰된 한계 (숨기지 않는다):

- 첫 탐침 표본에는 프로세스 워밍업·초기 컴파일 비용이 일부 섞여(`block_on_ramp` 1.0 s에서 탐침 159.7 ms vs 평균 119.9 ms) 초기 예상 시간이 보수적으로 나올 수 있다. 실행 중 진행률 이벤트는 완료된 표본의 누적 평균으로 남은 시간을 갱신한다.
- 표본 수가 고정 10개 아래로 내려가지 않으므로(`min_samples=10`), 표본 1회가 1.5 s를 넘는 무거운 모델이나 긴 시뮬레이션은 15 s 예산을 넘긴다. 이 경우 `exceeds_budget=True`와 경고 라벨로 숨기지 않고 알린다.
- 이 수치는 단일 머신의 벽시계 측정값(`[추정]`)이며, 기준 플랫폼(#478)이 선 뒤 해당 환경에서 다시 잰다.
