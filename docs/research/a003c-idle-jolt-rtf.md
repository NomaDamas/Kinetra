# [A0-03c] 유휴 머신에서 Jolt 다물체 배속 재측정 — 환경 조사 및 기준 정리 (#431)

- 이슈: A0-03c (`#431`, 에픽 `#41` A0)
- 대목표: **G1** — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (`docs/plan/studio-plan.md` 5절)
- 핵심 가치:
  > **V1 정직한 판정** — 판정은 시뮬과 몬테카를로만 한다. 확률, 가정, 한계를 숨기지 않는다. 1회 미리보기 실행을 판정이라 부르지 않는다.
- 상태: **A0-03d(`#799`)에서 Linux x86-64 유휴 실측 완료 — 결과는 [`docs/research/a003d-idle-jolt-rtf.md`](a003d-idle-jolt-rtf.md) 참조** (본 문서는 2026-12-09 탐색 시점의 차단 기록 보존; 정착 뒤 별도 구간 및 Apple Silicon 유휴 재측정은 `[확인 필요]`). 작성일: 2026-12-10 (`2026-12-09T15:19:57Z` 탐색 기준, 2026-12-10T17:00Z A0-03d 실측 링크 갱신).
- 관련 문서: [`spikes/godot-jolt/REPORT.md`](../../spikes/godot-jolt/REPORT.md) (A0-03a `#51` / PR `#413`), [`docs/decisions/engine.md`](../decisions/engine.md) 3.2절 (가)·6.1절 T1·6.2절, [`docs/decisions/open-world-budget.md`](../decisions/open-world-budget.md) (M-05 `#243`), [`docs/decisions/godot-adapter-fit.md`](../decisions/godot-adapter-fit.md) (GD-01 `#249`), [`docs/decisions/s1-go.md`](../decisions/s1-go.md) (V-05 `#237`).
- 검증 테스트: `packages/engine/tests/test_a003c_report.py`
- 값 배지 규칙:
  - 이 문서의 모든 기존 A0-03a 속도 수치는 저장소 원본 `spikes/godot-jolt/results/a0-03a-main.json` · `a0-03a-small.json`에서 그대로 옮긴 **`추정`**(부하 36.5~81.8 / 10코어 아래 측정)이다.
  - 기존 A0-03a 결정론 해시·결합 해제 건수는 부하와 무관한 결정론 계산으로 **`시뮬`**이다.
  - 본 호스트(`tacticall-rt05`)의 OS·CPU·RAM·load average·Godot 바이너리 부재 및 `scale.py` 종료 코드 4는 실제 명령 출력에서 관측한 사실이다.
  - **새로 잰 유휴 머신 Jolt 배속은 없다.** 바이너리가 없으므로 수치를 추정하거나 채워 넣지 않고 모든 유휴 재측정 칸을 **`[확인 필요]`**로 유지한다.

---

## 1. 결론 요약

1. **원격 실행 호스트(`tacticall-rt05`)에는 Godot 바이너리가 설치되어 있지 않다.**
   - PATH(`godot`, `godot4`, `godot-4`, `godot-mono`), `dpkg`, `flatpak`, `snap`, `~/.cache/kinetra-godot/`, `/usr`, `/opt`, `/usr/local`, `/tmp` 전수 탐색 결과 Godot 실행 파일이 0건이다.
   - `kinetra_engine.compat.detect_godot_binary()`는 `available=False`, `binary_path=None`을 반환한다.
   - `uv run spikes/godot-jolt/scale.py --bodies 200 --no-break`는 기본 경로 `/home/gajet/.cache/kinetra-godot/Godot.app/Contents/MacOS/Godot` 부재로 의도된 **종료 코드 4**로 종료했다.
   - 따라서 Linux x86-64 유휴 머신에서의 Jolt 다물체 배속 재측정(초기 낙하 구간 및 정착 후 구간, 기본 스레드 및 워커 1스레드)은 본 환경에서 실행 불가하며 **`[확인 필요]`** 상태다.
2. **측정 시점의 호스트 부하 조건 기록 (실측):**
   - 탐색 시점(`2026-12-09T15:19:57Z`) `tacticall-rt05`의 1분/5분/15분 load average는 **`5.76, 7.68, 6.96`**(직전 탐색 시점 `7.70, 8.47, 7.12`, 중간 관측 `6.38, 7.92, 7.02`)으로 논리 8코어(`Intel Core i7-7700`, 4물리코어/8스레드) 미만(`load_1m < 8`)이나 타 작업이 병행 중이어서 완전 무부하(`load_1m < 1.0`) 상태는 아니었다.
   - `tools/dev/resource_guard.py --profile heavy`는 통과(`SSD 여유 18.78 GiB >= 10 GiB`, `스왑 0.0%`, `memory_pressure=normal`).
3. **`docs/decisions/engine.md` 6.1절 GD 트랙 트리거 T1 판정 유지:**
   - MuJoCo 네이티브 4.0.0은 M-05(`docs/decisions/open-world-budget.md` 2.2절)에서 같은 Linux x86-64 호스트(`load_1m = 0.28~0.61 < 8 cores`)로 실측 완료됐다(`pile-200` RTF `1.3016`, `pile-1000` RTF `0.2426 < 1.0`, `break-100 + pile-1000` RTF `0.2224`).
   - 반면 Jolt는 머지된 A0-03a 부하 머신 값(`pile-1000` RTF `0.134~0.194`, `threads-1` `0.2092`, `load 36.5~73.5 / 10 cores`, `추정`)만 존재하고 한가한 머신 실측이 없으므로 **T1은 여전히 판정 불가(`undetermined`) `[확인 필요]`**, GD 트랙은 **보류(`hold_pending_evidence`)**를 유지한다.
   - 병행 PR 충돌을 피하고 근거 없는 수치 덮어쓰기를 막기 위해 `spikes/godot-jolt/REPORT.md`와 `docs/decisions/engine.md`의 기존 표는 수정하지 않았다(Godot 바이너리 확보 및 실측 완료 시 일괄 갱신 대상).

---

## 2. 원격 호스트(`tacticall-rt05`) 환경 조사 기록

### 2.1 하드웨어·OS·부하 실측 (`2026-12-09T15:19:57Z`)

| 항목 | 실측 값 | 출처 명령 |
|---|---|---|
| 호스트 / 커널 | `Linux 7.0.0-31-generic #31~24.04.1-Ubuntu SMP PREEMPT_DYNAMIC` (`x86_64`) | `uname -a` |
| OS 배포판 | `Ubuntu 24.04.3 LTS` | `lsb_release -ds` |
| CPU | `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz` (소켓 1, 물리 4코어, 논리 8코어) | `lscpu`, `nproc` |
| 메모리 / 스왑 | RAM `31 GiB` (`33,586,384,896 B`, 가용 `20~21.5 GiB`) / Swap `8.0 GiB` (`1.6 MiB` 사용, `0.0%`) | `free -h`, `free -b` |
| 디스크 여유 (`/home/gajet`) | `/dev/sda2` `233G` 중 `19G` 여유 (`92%` 사용, 가드 실측 `18.78 GiB`) | `df -h /home/gajet` |
| load average (1m / 5m / 15m) | 탐색 1차 `7.70, 8.47, 7.12` → 2차 `6.38, 7.92, 7.02` → 3차 `5.76, 7.68, 6.96` (8코어) | `uptime`, `cat /proc/loadavg` |
| Python | `Python 3.12.3` (`uv` 가상환경 동일) | `uv run python --version` |
| 자원 가드 (`heavy`) | **통과** (`ssd_free=18.78 GiB`, `swap_used=0.0%`, `memory_pressure=normal`, 종료 코드 0) | `uv run python tools/dev/resource_guard.py --profile heavy -- echo guard-check` |

### 2.2 Godot / Jolt 바이너리 탐색 결과

| 탐색 경로 / 명령 | 관측 결과 |
|---|---|
| `command -v godot godot4 godot-4 godot-mono` | 모두 미발견 (`not found`) |
| `dpkg -l "*godot*"` | `dpkg-query: no packages found matching *godot*` |
| `flatpak list` | Godot 패키지 없음 (Touché, Slack, Freedesktop/GNOME/Mesa 런타임만 설치) |
| `snap list` | Godot 스냅 없음 (core22/24, firefox, gnome, mesa 등만 설치) |
| `ls ~/.cache/` | `kinetra-godot` 디렉터리 없음 |
| `find /usr /opt /usr/local /tmp "$HOME" -maxdepth 4 -iname "*godot*"` | `/usr/share/mime/application/x-godot-*.xml` MIME 정의와 저장소 내 `spikes/godot-jolt`·`docs/decisions/godot-adapter-fit.md`만 존재. 실행 파일 0건 |
| `kinetra_engine.compat.detect_godot_binary()` | `GodotBinaryStatus(available=False, binary_path=None, version_output=None, note='호스트 PATH에서 Godot 실행 파일(godot4, godot)을 찾지 못함 [확인 필요]')` |
| `uv run spikes/godot-jolt/scale.py --bodies 200 --no-break` | `Godot binary not found: /home/gajet/.cache/kinetra-godot/Godot.app/Contents/MacOS/Godot ...` 출력 후 **종료 코드 4** |

### 2.3 Linux 재측정 시 드라이버(`spikes/godot-jolt/scale.py`) 확인 사항

기존 `spikes/godot-jolt/scale.py`를 읽고 확인한 사실(이번 PR에서 수정하지 않음, 재측정 실행 시 주의점):
- `DEFAULT_GODOT`는 macOS 앱 번들 경로(`~/.cache/kinetra-godot/Godot.app/Contents/MacOS/Godot`)로 고정돼 있으므로, Linux에서는 `--godot /path/to/Godot_v4.7.2-stable_linux.x86_64` 또는 환경 변수 `GODOT=...`를 반드시 전달해야 한다.
- `machine_spec()`는 macOS `sysctl` 명령(`machdep.cpu.brand_string`, `hw.physicalcpu`, `hw.memsize`)을 호출하므로 Linux에서는 `cores_physical=None`, `ram_gib=0.0`으로 기록된다. Linux 실행 시에는 `lscpu`/`free -h`/`uname -a` 출력을 별도로 병기해야 한다.
- `scale.gd`는 현재 낙하 초기 구간(`--sim-seconds 2.0`, 1,000스텝)만 계측한다. 이슈 `#431` DoD의 **"쌓임이 안정된 상태(정착 뒤) 배속을 별도로 잰다"** 항목은 바이너리 확보 후 정착 구간 분리 계측(예: 예열 스텝 후 구간 벽시계 분리)을 함께 수행해야 한다 `[확인 필요]`.

---

## 3. 기존 머지된 A0-03a 측정치 (부하 아래 기준선, `추정`)

저장소에 커밋된 `spikes/godot-jolt/results/a0-03a-main.json`과 `a0-03a-small.json`에서 추출한 원본 수치다(PR `#413`, 이슈 `#51`).

- **실행 머신:** `Apple M2 Pro` (논리 10코어 / 물리 10코어, RAM `32.0 GiB`, `macOS-15.6.1-arm64-arm-64bit`, `Python 3.12.11`)
- **엔진:** `Godot 4.7.2.stable.official.ed1daf0bf` (엔진 해시 `ed1daf0bf001b61586d9930840f2f1394092c079`, 바이너리 sha256 `c7cccbf8fb143e34e02fd6521e09be2c2b974f0d5db080b19071c9c570718ccf`), 번들 `Jolt Physics 5.5.0` (MIT, 원장 `dep-godot-4.7.2`)
- **공통 조건:** `seed=0`, `ticks=500` (`timestep=0.002 s`), 목표 `2.0 s` (`1,000`스텝), `wall_cap=60.0 s`, `allow_sleep=false`, `--headless --fixed-fps 500`, 낙하 초기 구간(정착 전)

### 3.1 전체 행렬 (`spikes/godot-jolt/results/a0-03a-main.json`, 부하 1m `36.5 ~ 73.5` / 10코어)

| 장면 (`label`) | 변형 (`variant`) | 반복 | 동적 강체 | 스텝 (`steps/target`) | 시뮬(s) | 스텝 벽시계(s) | 배속 (`rtf`, `추정`) | 구성(s) | 결합 해제 | 상한 | 1분 부하(전 → 후) | 2회/스레드 해시 (`시뮬`) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---:|---|
| `pile-200` | `threads-default` | 0 | 200 | 1,000 / 1,000 | 2.000 | 7.5882 | **0.2636** | 0.002 | 0 / 0 | 완주 | 36.5 → 45.2 | 일치 (100/100, `d8878d41021da9d8`) |
| `pile-200` | `threads-default` | 1 | 200 | 1,000 / 1,000 | 2.000 | 5.4669 | **0.3658** | 0.002 | 0 / 0 | 완주 | 45.2 → 45.7 | 일치 |
| `pile-200` | `threads-1` | 0 | 200 | 1,000 / 1,000 | 2.000 | 1.6465 | **1.2147** | 0.003 | 0 / 0 | 완주 | 45.7 → 47.4 | 기본과 일치 (100/100) |
| `pile-1000` | `threads-default` | 0 | 1,000 | 1,000 / 1,000 | 2.000 | 14.9220 | **0.1340** | 0.005 | 0 / 0 | 완주 | 47.4 → 50.6 | 일치 (100/100, `88f7f968a4ab467b`) |
| `pile-1000` | `threads-default` | 1 | 1,000 | 1,000 / 1,000 | 2.000 | 10.3099 | **0.1940** | 0.005 | 0 / 0 | 완주 | 50.6 → 49.8 | 일치 |
| `pile-1000` | `threads-1` | 0 | 1,000 | 1,000 / 1,000 | 2.000 | 9.5623 | **0.2092** | 0.006 | 0 / 0 | 완주 | 49.8 → 47.0 | 기본과 일치 (100/100) |
| `pile-5000` | `threads-default` | 0 | 5,000 | 1,000 / 1,000 | 2.000 | 54.4440 | **0.0367** | 0.054 | 0 / 0 | 완주 | 47.0 → 60.7 | 일치 (공통 98, `5e7ce0f822059c3c`) |
| `pile-5000` | `threads-default` | 1 | 5,000 | 985 / 1,000 | 1.970 | 60.0552 | **0.0328** | 0.040 | 0 / 0 | 60 s 상한 | 60.7 → 73.5 | 공통 98 일치 |
| `pile-5000` | `threads-1` | 0 | 5,000 | 617 / 1,000 | 1.234 | 60.0044 | **0.0206** | 0.124 | 0 / 0 | 60 s 상한 | 73.5 → 60.1 | 기본과 공통 61 일치 |
| `break-0` | `threads-default` | 0 | 100 | 1,000 / 1,000 | 2.000 | 0.5593 | **3.5758** | 0.004 | 100 / 100 (잔존 0) | 완주 | 60.1 → 57.6 | 일치 (100/100, `f8d8bbe8db70b914`) |
| `break-0` | `threads-default` | 1 | 100 | 1,000 / 1,000 | 2.000 | 0.6302 | **3.1735** | 0.004 | 100 / 100 (잔존 0) | 완주 | 57.6 → 57.6 | 일치 |
| `break-0` | `threads-1` | 0 | 100 | 1,000 / 1,000 | 2.000 | 0.5581 | **3.5836** | 0.003 | 100 / 100 (잔존 0) | 완주 | 57.6 → 57.6 | 기본과 일치 (100/100) |
| `break-1000` | `threads-default` | 0 | 1,100 | 1,000 / 1,000 | 2.000 | 10.4581 | **0.1912** | 0.013 | 100 / 100 (잔존 0) | 완주 | 57.6 → 55.9 | 일치 (100/100, `9a0921bf2c917586`) |
| `break-1000` | `threads-default` | 1 | 1,100 | 1,000 / 1,000 | 2.000 | 11.1300 | **0.1797** | 0.012 | 100 / 100 (잔존 0) | 완주 | 55.9 → 58.0 | 일치 |
| `break-1000` | `threads-1` | 0 | 1,100 | 1,000 / 1,000 | 2.000 | 8.9260 | **0.2241** | 0.012 | 100 / 100 (잔존 0) | 완주 | 58.0 → 56.5 | 기본과 일치 (100/100) |

### 3.2 고부하 대조 실행 (`spikes/godot-jolt/results/a0-03a-small.json`, 부하 1m `62.8 ~ 81.8` / 10코어)

| 장면 (`label`) | 변형 (`variant`) | 반복 | 스텝 벽시계(s) | 배속 (`rtf`, `추정`) | 1분 부하(전 → 후) | `a0-03a-main` 대비 배속 차이 |
|---|---|---:|---:|---:|---:|---|
| `pile-200` | `threads-default` | 0 / 1 | 10.7116 / 12.3661 | **0.1867** / **0.1617** | 72.1 → 67.1 → 62.8 | `0.2636~0.3658` 대비 1.4~2.3배 변동 |
| `pile-200` | `threads-1` | 0 | 17.6832 | **0.1131** | 62.8 → 69.6 | `1.2147` 대비 **10.7배** 변동 |
| `break-0` | `threads-default` | 0 / 1 | 8.1691 / 9.1399 | **0.2448** / **0.2188** | 69.6 → 72.6 → 79.3 | `3.1735~3.5758` 대비 **약 14.6~16.3배** 변동 |
| `break-0` | `threads-1` | 0 | 1.9258 | **1.0385** | 79.3 → 81.8 | `3.5836` 대비 3.5배 변동 |

- 위 변동 폭(같은 장면·같은 바이너리·같은 시드에서 최대 약 15~16배)이 바로 A0-03a 부하 수치를 `engine.md` 6.1절 T1 판정에 쓸 수 없는 이유다.
- 같은 파일의 결정론 해시(`pile-200`: `d8878d41021da9d8`, `break-0`: `f8d8bbe8db70b914`)는 부하가 81.8까지 올라가도 `a0-03a-main.json`과 비트 단위로 완전히 일치했다.

---

## 4. A0-03c DoD 대조표 및 유휴 재측정 대기 행렬 (`[확인 필요]`)

| 장면 | 스레드 변형 | 구간 | A0-03a 부하 기준선 (`추정`, M2 Pro load 36.5~73.5/10) | M-05 Linux 유휴 MuJoCo 기준 (`시뮬`, i7-7700 load 0.28~0.61/8) | A0-03c Linux 유휴 Jolt 재측정 (`load_1m < cores`) | 상태 |
|---|---|---|---|---|---|---|
| `pile-200` | 기본 / 1스레드 | 낙하 초기 (0~2 s) | `0.2636, 0.3658` / `1.2147` | `1.3016` (단일 스레드, 1 s) | **`3.2458`** (3회 중앙값) / `2.3183` | [A0-03d 실측 완료](a003d-idle-jolt-rtf.md) |
| `pile-200` | 기본 / 1스레드 | 정착 뒤 (안정 구간) | 미측정 | 미측정 (`#332` 별도) | **`[확인 필요]`** | `scale.gd` 미분리 (범위 밖) |
| `pile-1000` (T1 기준) | 기본 / 1스레드 | 낙하 초기 (0~2 s) | `0.1340, 0.1940` / `0.2092` | `0.2426` (`< 1.0`, 단일 스레드, 0.5 s) | **`0.9752`** (3회; 합산 8회 `1.0192`) / `0.4201` | [A0-03d 실측 완료](a003d-idle-jolt-rtf.md) (`1.0x` 경계) |
| `pile-1000` (T1 기준) | 기본 / 1스레드 | 정착 뒤 (안정 구간) | 미측정 | 미측정 (`#332` 별도) | **`[확인 필요]`** | `scale.gd` 미분리 (범위 밖) |
| `pile-5000` | 기본 / 1스레드 | 낙하 초기 (0~2 s) | `0.0367, 0.0328(상한)` / `0.0206(상한)` | 미측정 (`#332` 별도) | **`0.1242`** (3회 중앙값) / `0.0489` | [A0-03d 실측 완료](a003d-idle-jolt-rtf.md) |
| `pile-5000` | 기본 / 1스레드 | 정착 뒤 (안정 구간) | 미측정 | 미측정 (`#332` 별도) | **`[확인 필요]`** | `scale.gd` 미분리 (범위 밖) |
| `break-0` (100체 + 해제 100건) | 기본 / 1스레드 | 낙하·해제 (0~2 s) | `3.5758, 3.1735` / `3.5836` | — (`break100+pile200` `1.0267`) | **`10.5335`** (3회 중앙값) / `7.8530` | [A0-03d 실측 완료](a003d-idle-jolt-rtf.md) |
| `break-1000` (1,100체 + 해제 100건) | 기본 / 1스레드 | 낙하·해제 (0~2 s) | `0.1912, 0.1797` / `0.2241` | `0.2224` (단일 스레드, 0.5 s) | **`0.9988`** (3회 중앙값) / `0.3959` | [A0-03d 실측 완료](a003d-idle-jolt-rtf.md) |

### DoD 체크리스트 정직한 현황 (`#431`)

- `[실측 완료 → A0-03d #799]` load average가 코어 수 미만인 상태에서 `spikes/godot-jolt/scale.py`로 10, 50, 100, 200, 1,000, 5,000개와 결합 해제 장면 재측정(기본 스레드 3회 이상·워커 1스레드 1회) — [`docs/research/a003d-idle-jolt-rtf.md`](a003d-idle-jolt-rtf.md)에 원시 수치·비교표 기록 완료.
- `[확인 필요]` 쌓임이 안정된 상태(정착 뒤) 배속 별도 측정 — Godot 바이너리 미설치로 실행 불가.
- `[확인 필요]` `#332`(A0-01d)와 같은 날, 같은 부하 조건에서 재고 두 실행의 load average 병기 — `#332` 오픈 상태 및 Godot 바이너리 미설치.
- `[확인 필요]` `spikes/godot-jolt/REPORT.md` 및 `docs/decisions/engine.md` 3.2절 (가)·6.1절 T1 갱신 — 실측값이 없으므로 기존 부하 측정표와 "판정 불가" 판정을 유지한다(근거 없는 편집 금지).

---

## 5. `engine.md` 6.1절 T1 · GD 트랙 영향 (변경 없음)

`kinetra_engine.open_world_budget.load_jolt_a003a_reference()`와 `kinetra_engine.compat.evaluate_repository_godot_adapter_fit()`가 확인하는 현재 판정:

- `load_jolt_a003a_reference("spikes/godot-jolt/results/a0-03a-main.json")`:
  - `scene_label="pile-1000"`, `rtf_wall_values=(0.134, 0.194)`, `rtf_wall_median=0.164`, `load_1m_range=(36.0, 74.0)`, `cores_logical=10`, `is_idle_measurement=False`, `source_badge="estimate"`.
- `evaluate_repository_godot_adapter_fit()`:
  - 전제 **P1** (`V-05` S1 Go): 미충족 (`FAIL`)
  - 전제 **P2** (`C-05c` 참조 클라이언트 15/15): 충족 (`PASS`)
  - 트리거 **T1** (유휴 머신 1,000체 `MuJoCo < 1.0` AND `Jolt >= 1.0`): **`UNVERIFIED` (`[확인 필요]`)**
  - 어댑터 **GD01_RUNTIME** (Godot 바이너리): **`UNVERIFIED` (`[확인 필요]`)**
  - 최종 판정: `track_decision = hold_pending_evidence`, `gd_track_may_open = False`.

---

## 6. 차후 Godot 바이너리 확보 후 재현 명령 (Linux x86-64 유휴 머신)

Godot `4.7.2-stable` Linux x86-64 공식 바이너리(MIT, 릴리스 `SHA512-SUMS.txt` 검증 후 저장소 밖 `~/.cache/kinetra-godot/`에 배치, `assets/LEDGER.csv` Linux 해시 병기)를 확보하고 호스트가 유휴 상태(`load_1m < cores`, 가급적 `load_1m < 1.0`)이며 `#332`(MuJoCo)와 같은 날·같은 부하 조건일 때 아래 명령으로 재측정한다.

```bash
# 1. 부하 및 하드웨어 스냅샷
date -u "+%Y-%m-%dT%H:%M:%SZ"
uptime
cat /proc/loadavg
lscpu | grep -E "Architecture|Model name|CPU\(s\)|Core\(s\)|Thread\(s\)"

# 2. Godot 바이너리 및 Jolt 확인
GODOT_BIN="$HOME/.cache/kinetra-godot/Godot_v4.7.2-stable_linux.x86_64"
"$GODOT_BIN" --version
sha256sum "$GODOT_BIN"

# 3. 자원 가드 아래 전체 행렬 재측정 (기본 스레드 2회 + 워커 1스레드 1회)
uv run python tools/dev/resource_guard.py --profile heavy -- \
  uv run spikes/godot-jolt/scale.py \
    --godot "$GODOT_BIN" \
    --threads1 \
    --json spikes/godot-jolt/results/a0-03c-idle-linux.json

# 4. 오프라인 하니스·보고서 정합성 검증
uv run spikes/godot-jolt/test_scale.py
uv run pytest packages/engine/tests/test_a003c_report.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
```
