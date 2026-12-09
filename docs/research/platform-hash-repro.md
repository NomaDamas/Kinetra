# [A0-05a] 기준 플랫폼의 해시 재현 범위와 판정 수치의 플랫폼 간 차이

- 이슈: A0-05a (`#432`, 에픽 `#41` A0)
- 대목표: **G1** — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (`docs/plan/studio-plan.md` 5절)
- 핵심 가치:
  > **V1 정직한 판정** — 판정은 시뮬과 몬테카를로만 한다. 확률, 가정, 한계를 숨기지 않는다. 1회 미리보기 실행을 판정이라 부르지 않는다.
- 값 배지 및 출처 규칙:
  - 이 보고서의 궤적 해시, `max |Δqpos|`, 스레드·시간 간격 민감도, `p_success` 및 95% Wilson CI는 모두 `시뮬`이며 아래 명시된 실행 환경·명령·시드에서 실제로 측정한 값이다.
  - 기존 macOS arm64 기준 궤적(`spikes/mujoco-wasm/reference/native_qpos.f64`, `manifest.json`)과 GitHub `ubuntu-latest` CI 로그는 저장소 커밋 및 GitHub Actions 실행 기록의 `인용` 값이다.
  - 아직 측정하지 못한 제3의 OS(Windows x86-64, Linux aarch64), 서로 다른 x86-64 CPU 모델 간 동일 컨테이너 해시 직접 비교, 및 macOS arm64에서의 J-05 `RocketCarFixture` 전체 몬테카를로 재실행은 `[확인 필요]`로 명시한다.
- 관련 문서: `docs/decisions/engine.md` 3.2절 (마)·5.4절, `spikes/mujoco-wasm/REPORT.md` 5.5절, `packages/engine/src/kinetra_engine/run/platform_tag.py`, `packages/judge/src/kinetra_judge/rocket_car_fixture.py`.

---

## 1. 결론 요약

1. **동일 Linux x86-64 머신 및 다이제스트 고정 컨테이너에서 MuJoCo 4.0.0 궤적 해시는 100% 비트 일치한다 (`시뮬`).**
   - 호스트(`Linux 7.0.0-31-generic x86_64`, `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz`, Python 3.12.3, NumPy 2.5.4, `mujoco-core==4.0.0` `sha256:1cea4f32972ade944fef7a9b586272a83352bf0c6404455d7ea56d7f9edaa136`)에서 별도 서브프로세스 5회 실행의 23개 시나리오 전체 `native_qpos.f64` SHA-256이 `d7925822982ba8bb46100c7581819e08885d8bd7dcad5dff00a04f1d3a83c97c`로 5/5 비트 일치했다.
   - 다이제스트 고정 Linux x86-64 컨테이너 이미지 `ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca` (Debian Bookworm, `glibc 2.36`, Python 3.13.11, `mujoco==4.0.0`, `numpy==2.5.4`)에서 3회 독립 컨테이너 실행을 수행한 결과도 **3/3 비트 일치**했으며, 호스트(`Ubuntu 24.04`, `glibc 2.39`, Python 3.12.3)와도 **완전 동일한 23개 시나리오 전체 해시(`d7925822982ba8bb...`)와 `nominal` 해시(`48a791a9ac4e6717...`)** 를 산출했다.
2. **Linux x86-64 대 macOS arm64 23개 시나리오 재측정 결과는 기존 CI 관찰(`7.69e-4`)과 소수 4자리까지 일치한다 (`시뮬`).**
   - `tacticall-rt05` 호스트(`glibc 2.39`), 다이제스트 고정 컨테이너(`glibc 2.36`), 그리고 GitHub `ubuntu-26.04` CI 러너 3회(`#48331690323`, `#48331638929`, `#48330749457`, `Linux-7.0.0-1020-azure-x86_64-with-glibc2.43`) 모두 커밋된 macOS arm64 기준(`macOS-15.6.1-arm64`) 대비 `nominal` `3.928e-04`, 최악(`native-perturbed-1e-12`) `7.692e-04`, 첫 접촉 전 최악(`var6`) `1.734e-12`를 기록했다.
   - **원인 조사(`시뮬` + 바이너리 분석)**: `libmujoco.so.4.0.0` x86-64 PyPI 휠에는 `vfmadd*` FMA 명령어가 **0건**(`ymm` AVX 레지스터 24,820건, `xmm` 150,464건)으로 컴파일되어 있다. 반면 `macOS arm64`에서는 ARM64 기본 FMA 계약 및 `libm` 구현 차이로 첫 스텝(`step=1`)부터 `2.151e-20` 차이가 발생하고(초기 상태 `qpos0`/`qvel0`는 비트 일치), 5개 시드 변형(`var5/7/14/16/20`)의 창 값에서도 마지막 비트(`1.11e-16`~`2.22e-16`) 차이가 관찰된다.
   - **다른 x86-64 CPU 모델 간 동일 컨테이너 비트 일치 여부**: GitHub 호스팅 러너(Azure x86-64)와 로컬 `i7-7700`의 23개 시나리오 `max |Δqpos|` 요약이 유효숫자 4자리까지 일치했으나, GitHub CI가 전체 `blob_sha256`과 `/proc/cpuinfo`를 함께 출력해 3회 이상 다른 물리 CPU 모델에서 비트 일치를 직접 확인하는 절차는 아직 미실행이다(`[확인 필요]`). 따라서 `engine.md` 5.4절 H3의 ② CPU 모델 필드는 비교 키에 유지한다.
3. **스레드 수 민감도(`시뮬`): 단일 스레드 `mj_step`은 환경변수 스레드 수와 무관하며, `mujoco.rollout` 역시 스레드 수 1/2/4/8에서 비트 일치한다.**
   - `OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS`를 `1, 2, 4, 8`로 바꾼 4회 별도 프로세스 모두 `blob_sha256 = d7925822982ba8bb...`로 100% 비트 일치했다.
   - `mujoco.rollout.Rollout(nthread=1, 2, 4, 8)`(각 스레드에 독립 `MjData` 할당, 시나리오 단위 병렬)에서도 8개 시나리오 배치 SHA-256이 단일 스레드 `mj_step`과 100% 비트 일치(`max |Δqpos| = 0.000e+00`)했다. 단, `PreviewRun`의 공개 계약(`platform_tag.py` ⑧)은 단일 스레드(`physics=1, solver=1`)를 고정하며, 단일 `MjData` 내부 솔버 멀티스레딩은 사용하지 않는다.
4. **시간 간격(`dt`) 민감도(`시뮬`): `dt` 변경은 궤적 해시를 즉시 바꾸며(H1/H7), 접촉이 있는 궤적에서는 큰 위치 차이를 만든다.**
   - `spikes/mujoco-wasm/model/rocket_car.xml` (`nominal`, 4.5 s)에서 `dt = 0.004 / 0.002 / 0.001 s` 모두 자기 자신과 반복 실행 시 비트 일치하나, `0.004 s` 대 `0.002 s`의 공통 시각 격자 위치 차는 최대 `3.701 m`(`max |Δqpos| = 28.65`, 접촉 전 `0.161`), `0.002 s` 대 `0.001 s`는 최대 `3.829 m`다.
   - J-05 `RocketCarFixture` (`PreviewRun`, 3.6 s)에서는 `dt = 0.002 / 0.001 / 0.0005 s` 모두 명목 궤적 해시는 서로 다르지만 각각 반복 비트 일치하며 명목 목표 상태(`MET`)가 유지되고, `n=12, seed=20260001` 몬테카를로 판정은 `dt=0.002 s`와 `dt=0.001 s` 모두 `10/12 (p_success = 0.833333, 95% Wilson CI [0.551969, 0.953035])`로 일치했다.
5. **판정 수치(`p_success`)의 플랫폼 간 차이 및 CI 안정성(`시뮬`)**:
   - **커밋된 23개 시나리오(macOS arm64 vs Linux x86-64 직접 비교, J-02a/J-05 기준 `pitch >= 340°`, `roll >= 340°`, `end_tilt <= 30°`)**: 23개 시나리오 모두 성패 일치(**0/23건 불일치**, 두 플랫폼 모두 `7/23 = 0.3043`, `Δp_success = 0.0000`, 최대 회전각 차 `3.12e-5°`, 최대 최종 기울기 차 `3.37e-6°`). 이것은 플랫폼 간 비교이며 정식 몬테카를로 판정이 아니다.
   - **J-05 `RocketCarFixture` (`n=12, 24`, 동일 Linux x86-64 반복)**: `n=12, seed=20260001`에서 `10/12` (`p=0.833333`, CI `[0.551969, 0.953035]`, 폭 `0.4011`), `n=24, seed=20260001`에서 `17/24` (`p=0.708333`, CI `[0.508323, 0.850854]`, 폭 `0.3425`) 모두 동일 시드 반복에서 `VerdictComparison.MATCH`로 비트 일치했다.
   - **시드 변화에 따른 표본 분산(`n=12`, 시드 5종 `20260001`~`20260005`)**: `p_success`가 `5/12 (0.4167)` ~ `10/12 (0.8333)` 범위로 변동한다. 즉 소표본(`n=12`)에서는 플랫폼 간 수치 차이보다 몬테카를로 표본 오차(CI 폭 `0.40~0.49`)가 지배적이다.
   - **미측정 항목(`[확인 필요]`)**: macOS arm64에서의 J-05 `RocketCarFixture` 실제 실행 `p_success` 비교, Windows x86-64 및 Linux aarch64에서의 궤적 해시·판정 차이는 해당 물리 머신이 없어 `[확인 필요]`로 남긴다.

---

## 2. 측정 환경 및 플랫폼 태그

| 구분 | 항목 | 실측 값 |
|---|---|---|
| 로컬 기준 호스트 (`tacticall-rt05`) | OS / 커널 / glibc | `Linux 7.0.0-31-generic` (Ubuntu 24.04 x86_64, `glibc 2.39`) |
| | CPU | `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz` (8 논리 코어, 플래그: `sse2`, `avx`, `avx2`, `fma`) |
| | 엔진·런타임 | `mujoco-core==4.0.0` (`sha256:1cea4f32972ade944fef7a9b586272a83352bf0c6404455d7ea56d7f9edaa136`), Python `3.12.3`, NumPy `2.5.4` |
| | 코어 커밋 / 이미지 | `96f2070d998f11d9865bd9d028770bfb17e43b1a` / `image_digest = null` |
| 다이제스트 고정 컨테이너 | 이미지 다이제스트 | `ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca` (`linux/amd64`) |
| | 내부 유저랜드·런타임 | Debian Bookworm (`glibc 2.36`), Python `3.13.11`, `mujoco==4.0.0`, `numpy==2.5.4` |
| | 호스트 커널·CPU | `Linux 7.0.0-31-generic`, `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz` |
| GitHub Actions CI 러너 (기존 로그 `인용`) | 러너 이미지 | `ubuntu-26.04` (Version `20261129.15.1`), `Linux-7.0.0-1020-azure-x86_64-with-glibc2.43` |
| | 실행 링크 (3회) | [48331690323](https://github.com/NomaDamas/Kinetra/actions/runs/48331690323), [48331638929](https://github.com/NomaDamas/Kinetra/actions/runs/48331638929), [48330749457](https://github.com/NomaDamas/Kinetra/actions/runs/48330749457) |
| | CPU 모델 | `[확인 필요]` (`test_gen_reference.py` 로그의 `"cpu"` 필드가 빈 문자열로 기록됨) |
| macOS arm64 기준 (저장소 커밋 `인용`) | 플랫폼 | `macOS-15.6.1-arm64-arm-64bit` (Apple M2 Pro), Python `3.12.11`, NumPy `2.5.4`, `mujoco==4.0.0` |
| 제3의 OS (Windows x86-64 / Linux aarch64) | 상태 | `[확인 필요]` (실측 머신·러너 미확보) |

---

## 3. 기준 플랫폼 해시 재현 범위 측정 (`시뮬`)

### 3.1 동일 머신 다중 프로세스 및 다이제스트 고정 컨테이너 반복

- 재현 명령(호스트): `uv run spikes/mujoco-wasm/tests/test_gen_reference.py -v` 및 5회 별도 Python 서브프로세스에서 `gen_reference.build()` 실행 (`seed=0`, 23개 시나리오, `dt=0.004 s`, 1,125스텝).
- 재현 명령(고정 컨테이너 3회):
  ```bash
  IMG="ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca"
  for i in 1 2 3; do
    docker run --rm -e RUN_IDX="$i" -v "$PWD/spikes/mujoco-wasm:/work:ro" "$IMG" \
      uv run --no-project --with mujoco==4.0.0 --with numpy==2.5.4 python -c "..."
  done
  ```

| 실행 환경 | 반복 수 | CPU 모델 (`/proc/cpuinfo`) | Python / glibc | 23개 시나리오 전체 `blob_sha256` | `nominal` `qpos_sha256` | 비트 일치 |
|---|---:|---|---|---|---|---|
| `tacticall-rt05` 호스트 (별도 서브프로세스) | 5회 | `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz` | 3.12.3 / glibc 2.39 | `d7925822982ba8bb46100c7581819e08885d8bd7dcad5dff00a04f1d3a83c97c` | `48a791a9ac4e6717d323f9a4d41988cfc883bb48c1a072d35bb7d0baff7411d0` | **5/5 일치** |
| 고정 컨테이너 (`uv@sha256:531f855b...`) | 3회 | `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz` | 3.13.11 / glibc 2.36 | `d7925822982ba8bb46100c7581819e08885d8bd7dcad5dff00a04f1d3a83c97c` | `48a791a9ac4e6717d323f9a4d41988cfc883bb48c1a072d35bb7d0baff7411d0` | **3/3 일치 (호스트와도 일치)** |
| GitHub CI `ubuntu-26.04` (기존 로그 `인용`) | 3회 | `[확인 필요]` (로그 미출력) | 3.12.x / glibc 2.43 | `[확인 필요]` (테스트가 러너 내 2회 일치 단언, 해시 미출력) | `[확인 필요]` (macOS 대비 `max\|Δqpos\| = 3.928e-04` 3회 동일) | 러너 내 2회 일치 통과 |
| macOS arm64 커밋 기준 (`인용`) | 기준 1회(내부 2회 검증) | Apple M2 Pro | 3.12.11 / libSystem | `567f6678dbabb7cb3e1d67923c489991bf801eedb9be3c40bad1c22a38da74c8` | `69fba6b754f4e3b6...` | Linux와 불일치 |

**해석**: 같은 `x86_64` CPU 위에서는 컨테이너 유저랜드(`glibc 2.36` vs `2.39`)와 Python 마이너 버전(`3.12.3` vs `3.13.11`, 각각의 `manylinux_2_27_x86_64` 휠)이 달라도 `mujoco==4.0.0` + `numpy==2.5.4`가 **완전히 비트 동일한 23개 궤적 해시**를 생성했다. 그러나 **서로 다른 x86-64 CPU 모델** 간 동일 이미지 해시 일치는 이 머신이 단일 물리 CPU(`i7-7700`)이고 GitHub CI 로그가 CPU 모델과 전체 해시를 출력하지 않아 아직 증명되지 않았다(`[확인 필요]`). 따라서 `engine.md` 5.4절 H3의 ② CPU 모델 필드는 비교 키에서 제거하지 않는다.

### 3.2 스레드 수 민감도 (`시뮬`)

| 시험 경로 | 스레드 설정 | 측정 범위 | 결과 SHA-256 | 단일 스레드 기준 대비 `max \|Δqpos\|` | 비트 일치 |
|---|---|---|---|---:|---|
| 단일 스레드 `mj_step` + BLAS/OMP 환경변수 (`OMP/OPENBLAS/MKL/NUMEXPR_NUM_THREADS`) | 1, 2, 4, 8 (별도 프로세스 4회) | `gen_reference` 23개 시나리오 전체 | `d7925822982ba8bb46100c7581819e08885d8bd7dcad5dff00a04f1d3a83c97c` | `0.000e+00` | **4/4 일치** |
| `mujoco.rollout.Rollout(nthread=N)` (스레드별 독립 `MjData`, 시나리오 병렬) | `nthread` = 1, 2, 4, 8 | 8개 시나리오 배치(`nominal` + `var1`~`var7`, 1,125스텝) | `542047df169532ff8d6cce2b41eddb58500ac9c0a14ddc963cb9bf73e9b2087e` | `0.000e+00` | **4/4 일치 (단일 `mj_step`과도 일치)** |

- `platform_tag.py`의 ⑧ `threads`는 `PreviewRun`이 단일 스레드 `mj_step` (`physics=1, solver=1`)을 쓰도록 고정하며, 테스트(`test_platform_hash_repro.py`)가 환경변수 및 `Rollout` 스레드 수 변화에 대한 비트 불변성을 검증한다.

### 3.3 시간 간격(`dt`) 민감도 (`시뮬`)

#### (가) 직접 MuJoCo `rocket_car.xml` (`nominal`, 4.5 s, `implicitfast`, 공통 0.004 s 시각 격자 비교)

| `dt` [s] | 스텝 수 | `qpos` SHA-256 (앞 16자) | 동일 `dt` 반복 일치 | `dt=0.004 s` 대비 `max \|Δqpos\|` (전체 / 접촉 전) | `dt=0.004 s` 대비 최대 위치 차 [m] |
|---:|---:|---|---|---|---:|
| `0.004` | 1,125 | `48a791a9ac4e6717` | 비트 일치 | `0.000e+00` / `0.000e+00` | `0.000` |
| `0.002` | 2,250 | `653de21305b0bd9a` | 비트 일치 | `2.865e+01` / `1.610e-01` | `3.701` |
| `0.001` | 4,500 | `94c0836a71196fe3` | 비트 일치 | `3.834e+01` / `2.393e-01` | `3.444` |

- `dt=0.002 s` 대 `dt=0.001 s` 역시 전체 `max |Δqpos| = 3.574e+01`, 최대 위치 차 `3.829 m`, 접촉 전 `7.830e-02`로 크게 달라진다.

#### (나) J-05 `RocketCarFixture` (`PreviewRun`, 3.6 s, `euler`)

| `dt` [s] | 공개 틱 수 | 명목 궤적 SHA-256 (앞 16자) | 동일 `dt` 반복 일치 | 명목 목표 판정 | 몬테카를로 판정 (`n=12, seed=20260001`) |
|---:|---:|---|---|---|---|
| `0.0020` | 1,800 | `sha256:98e17387a90ba021` | **일치** | `MET` (4/4 조건 충족) | `10/12` (`p=0.833333`, CI `[0.551969, 0.953035]`) |
| `0.0010` | 3,600 | `sha256:4c59ab1f7f6277f9` | **일치** | `MET` (4/4 조건 충족) | `10/12` (`p=0.833333`, CI `[0.551969, 0.953035]`) |
| `0.0005` | 7,200 | `sha256:0b3e92d19f61316b` | **일치** | `MET` (4/4 조건 충족) | 미측정 (`[확인 필요]`) |

- `dt`가 바뀌면 궤적 해시와 ⑦ `compute.timestep_s`가 함께 바뀌므로(H1/H7), `compare_trajectories`와 `compare_verdicts`는 `NOT_COMPARABLE`을 반환한다.

---

## 4. Linux x86-64 대 macOS arm64 23개 시나리오 재측정 및 원인 조사 (`시뮬`)

커밋된 macOS arm64 기준(`spikes/mujoco-wasm/reference/native_qpos.f64`) 대비 `tacticall-rt05` Linux x86-64 재측정값과 기존 CI(`PR #406`, `ubuntu-latest`) 값을 나란히 비교한다.

| 지표 | 기존 기록 (`PR #406`, `ubuntu-latest` 1회) | 최근 CI 3회 (`ubuntu-26.04`, `glibc 2.43`) | 이번 재측정 (`tacticall-rt05`, `glibc 2.39` & 고정 컨테이너 `glibc 2.36`) |
|---|---:|---:|---:|
| 최악 전체 `max \|Δqpos\|` (`native-perturbed-1e-12`) | `7.69e-4` | `7.692e-04` (3회 동일) | **`7.691818e-04`** |
| `nominal` 전체 `max \|Δqpos\|` | `3.93e-4` | `3.928e-04` (3회 동일) | **`3.927530e-04`** (최대 스텝 1085) |
| `native-perturbed-1e-9` 전체 `max \|Δqpos\|` | — | `1.235e-04` (3회 동일) | **`1.234567e-04`** |
| 첫 접촉 전 최악 `max \|Δqpos\|` (`var6`) | `1.73e-12` | `1.734e-12` (3회 동일) | **`1.733724e-12`** |
| 변형 20개(`var1`~`var20`) 전체 `max \|Δqpos\|` 범위 | `2.6e-12` ~ `6.4e-7` | `2.615e-12` ~ `6.354e-07` | **`2.614797e-12`** (`var18`) ~ **`6.353869e-07`** (`var3`, 다음 `var16` `2.118840e-07`) |
| 첫 접촉 스텝 일치 여부 | 23/23 일치 (`nominal` 551/551) | 23/23 일치 | **23/23 일치** |

**차이의 기술적 원인 조사 (`시뮬` + 바이너리 역어셈블리)**:
1. **초기 상태는 비트 일치**: `nominal`의 `qpos0`·`qvel0`는 macOS arm64와 Linux x86-64 사이에 `max diff = 0.0`으로 비트 일치하며 `ctrl_sha256`도 동일하다.
2. **스텝 1에서 즉각 미세 차이 발생**: `nominal`에서 `step = 0` 차이는 `0.0`이지만 `step = 1`에서 `2.151152e-20` 차이가 생긴다. 이후 접촉 전(`step 550`)까지 `9.379e-13` 수준을 유지하다 착지 접촉(`step 551`) 뒤 비선형 증폭되어 `step 1085`에서 `3.928e-04`에 도달한다.
3. **바이너리 명령어 차이(`objdump -d`)**: x86-64 `libmujoco.so.4.0.0` PyPI 휠에는 `vfmadd*`/`vfmsub*` FMA 명령어가 **0건**(`ymm` 24,820건, `xmm` 150,464건)이고, `libm.so.6`(glibc)에 링크된다. 반면 macOS arm64(Clang/Apple Silicon)는 ARM64 기본 FMA 수축(`fmadd`)과 Apple `libSystem` 수학 함수를 쓰므로 첫 스텝부터 1 ULP 수준의 반올림 차이가 발생한다.
4. **시드 변형 제어 입력의 1 ULP 차이**: `var5`, `var7`, `var14`, `var16`, `var20` 5개 시나리오에서는 `decode()`의 `s / T_START_MAX * T_START_MAX` 및 `m * rng.uniform(...)` 계산에서 1~2 ULP(`1.73e-18`~`2.22e-16`) 차이가 발생해 `ctrl_sha256`이 다르다.

---

## 5. 판정 수치(`p_success`) 및 95% Wilson CI 안정성 (`시뮬`)

### 5.1 플랫폼 간 성패 비교: 커밋된 23개 로켓 자동차 시나리오 (macOS arm64 vs Linux x86-64)

- **성공 조건 출처**: J-02a / J-05 (`packages/judge/src/kinetra_judge/rocket_car_fixture.py` `build_goal()` 및 `legacy-v0` `TURN_MIN = 340°`, `TOL_TD = 30°`):
  - 누적 피치 회전 `|Δθ_y| >= 340°` AND 누적 롤 회전 `|Δθ_x| >= 340°` AND 최종 자세 기울기 `tilt_end <= 30°`.
- **성격**: 이것은 고정 시드 23개 시나리오(`nominal` + `var1`~`var20` + 대조 2개)에 대한 **플랫폼 간 비교**이며 정식 몬테카를로 판정이 아니다.

| 플랫폼 | 조건 충족 건수 | 비율 (`met / 23`) | 충족 시나리오 | macOS 대비 성패 불일치 건수 | 최대 각도 차 (피치 / 롤 / 최종 기울기) |
|---|---:|---:|---|---:|---|
| macOS arm64 (커밋 기준 `인용`) | `7 / 23` | `0.3043` | `nominal`, `var2`, `var3`, `var16`, `var20`, `native-perturbed-1e-12`, `native-perturbed-1e-9` | 기준 | 기준 |
| Linux x86-64 (`tacticall-rt05` `시뮬`) | `7 / 23` | `0.3043` | 위와 동일 (7건 전부 일치) | **0 / 23 (`Δ = 0.0000`)** | `3.120e-05°` / `7.066e-06°` / `3.373e-06°` |

### 5.2 J-05 `RocketCarFixture` 몬테카를로 판정 반복 재현성 및 CI 안정성 (Linux x86-64 `시뮬`)

- **성공 조건 출처**: J-02a / J-05 `RocketCarFixture.build_goal()` (`pitch-flip >= 340°`, `roll-flip >= 340°`, `upright-landing: tilt <= 30° & speed <= 12 m/s`, `no_break`).

| 실험 구분 | `n` | 시드 | `dt` [s] | `n_met / n` | `p_success` | 95% Wilson CI | CI 폭 | 동일 시드 2회 반복 결과 |
|---|---:|---:|---:|---:|---:|---|---:|---|
| 기준 고정물 반복 | 12 | `20260001` | `0.002` | `10 / 12` | `0.833333` | `[0.551969, 0.953035]` | `0.401066` | **`VerdictComparison.MATCH`** (비트 일치) |
| 표본 확대 반복 | 24 | `20260001` | `0.002` | `17 / 24` | `0.708333` | `[0.508323, 0.850854]` | `0.342530` | **`VerdictComparison.MATCH`** (비트 일치) |
| `dt` 절반 비교 | 12 | `20260001` | `0.001` | `10 / 12` | `0.833333` | `[0.551969, 0.953035]` | `0.401066` | `dt=0.002`와 동일 `p_success` (태그 달라 `NOT_COMPARABLE`) |
| 시드 변동 대조 1 | 12 | `20260002` | `0.002` | `5 / 12` | `0.416667` | `[0.193260, 0.680489]` | `0.487229` | — |
| 시드 변동 대조 2 | 12 | `20260003` | `0.002` | `10 / 12` | `0.833333` | `[0.551969, 0.953035]` | `0.401066` | — |
| 시드 변동 대조 3 | 12 | `20260004` | `0.002` | `6 / 12` | `0.500000` | `[0.253782, 0.746218]` | `0.492436` | — |
| 시드 변동 대조 4 | 12 | `20260005` | `0.002` | `6 / 12` | `0.500000` | `[0.253782, 0.746218]` | `0.492436` | — |

- **플랫폼 간 `p_success` 차이 해석 (H5)**:
  - 커밋된 23개 시나리오에서는 macOS arm64와 Linux x86-64의 성패가 0/23건 불일치였다.
  - 그러나 접촉 뒤 위치 차이가 `7.69e-4`까지 자라므로, 경계 조건에 아주 가까운 표본(`tilt ≈ 30.000°` 또는 `pitch ≈ 340.000°`)이 포함될 때 성패가 뒤집힐 가능성은 여전히 배제할 수 없다.
  - 따라서 `engine.md` 5.4절 H5의 원칙("태그가 다른 실행의 `p_success`를 같은 값이라고 말하지 않는다")과 J-05의 교차 플랫폼 허용 한계(`CROSS_PLATFORM_P_TOL = 0.17`, `±2/12`) 정책은 유지한다.
  - macOS arm64 및 Windows x86-64에서의 J-05 `RocketCarFixture` 실측 `p_success`는 아직 측정하지 못했으므로 `[확인 필요]`로 남긴다.

---

## 6. `platform_tag.py` 정책 메모 (dirty working tree 여부)

`packages/engine/src/kinetra_engine/run/platform_tag.py` 20행의 `[확인 필요: #432 decides whether the tag must also say "dirty"]`에 대한 권고:
- `core_build.commit`은 공식 CI 기준 해시(깨끗한 커밋 체크아웃)에서는 커밋 SHA만으로 충분하며, 워킹 트리 `dirty` 플래그를 `PlatformTag` 스키마에 추가하는 작업은 C-05b(`#73`) 스키마 변경 범위다(이슈 `#432` 범위 밖: "플랫폼 태그 필드의 구현(C-05b #73, X-02d #131)").
- 따라서 본 PR에서는 `PlatformTag` 스키마를 바꾸지 않고, 기준 해시 커밋 및 CI 단언은 반드시 clean checkout에서만 수행한다는 운영 규칙을 기록한다.

---

## 7. 정직한 한계 및 남은 `[확인 필요]` 항목

1. **서로 다른 x86-64 CPU 모델 간 동일 컨테이너 비트 일치 (`[확인 필요]`)**: 본 측정의 고정 컨테이너 3회 실행은 동일 호스트 CPU(`i7-7700`) 위에서 수행되었다. 서로 다른 물리 CPU(예: AMD EPYC vs Intel Xeon Azure 러너)에서 동일 컨테이너 이미지가 비트 동일한 `blob_sha256`을 내는지는 후속 CI 잡에서 `/proc/cpuinfo`와 `blob_sha256`을 출력해 검증해야 한다.
2. **제3의 OS (`[확인 필요]`)**: Windows x86-64, Linux aarch64, 그리고 macOS arm64에서의 J-05 `RocketCarFixture` 전체 몬테카를로 실행은 물리 기기가 없어 미측정이다.
3. **자동화된 회귀 검증**: 본 보고서의 Linux x86-64 반복 재현성, 환경변수/롤아웃 스레드 불변성, `dt` 민감도, 커밋된 macOS arm64 기준과의 교차 플랫폼 차이·성패 비교, 및 J-05 판정 CI 반복 재현성은 `packages/judge/tests/test_platform_hash_repro.py`에서 실제 MuJoCo 4.0.0 실행으로 검증한다.
