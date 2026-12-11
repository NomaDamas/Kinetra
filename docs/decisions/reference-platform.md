# 결정: 기준 플랫폼 고정 사양 — CI 컨테이너 이미지 다이제스트 및 MuJoCo 4.0.0 정확 버전 고정 (A0-05d)

- **상태:** **확정 — 기준 플랫폼 고정 컨테이너 다이제스트(`ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca`) 및 `mujoco-core==4.0.0` 권위 플랫폼 승인 완료** (`창업자 승인(채팅, 2026-12-11)`)
- **작성일:** 2026-12-10 · **승인 반영일:** 2026-12-11 · **이슈:** `#478` (`[A0-05d]`), `#798` (`[P0-09] 창업자 승인 기록 반영`)
- **대목표:** G1 — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (`docs/plan/studio-plan.md` 5절, 17절)
- **핵심 가치:**
  > **V1 정직한 판정** — 판정은 시뮬과 몬테카를로만 한다. 확률, 가정, 한계를 숨기지 않는다. 1회 미리보기 실행을 판정이라 부르지 않는다.
  > **V3 한 번에 100%** — 작은 단위를 증거와 함께 완전히 끝낸다. 부분 완성은 미완성이다.
  > **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과 가져온 에셋은 배지로 구분한다.
- **결정권자 및 승인 기록:** 창업자 (2026-11-11 `#54` 코멘트에서 `docs/decisions/engine.md` 8.2절 질문 1·4 승인 완료; **2026-12-11 채팅에서 고정 `uv` 컨테이너 다이제스트 + `mujoco-core==4.0.0` 권위 플랫폼 확정 — `창업자 승인(채팅, 2026-12-11)`**; 승인 기록이며 미측정 교차 CPU 모델 재현 완료를 뜻하지 않음).
- **선행·연관:** `#54` (A0-05), `#433` (A0-05b), `#432` (A0-05a 교차 러너 해시 재현 검증), `#131` (X-02d), `#162` (J-01a), `#176` (J-05), `#237` (V-05), `#261` (N-01), `#338` (CB-11), `#246` (M-08).

---

## 1. 목적과 현재 저장소 실측 상태

이 문서는 `docs/decisions/engine.md` 5.4절(H1~H8)과 8.2절(질문 1·4, 2026-11-11 창업자 승인)에서 확정된 두 가지 불변 규칙을 **저장소 수준 사양과 자동 드리프트 검사(`packages/engine/tests/test_reference_platform_pin.py`)**로 고정한다.

1. **MuJoCo 4.0.0 정확 버전 고정 (`mujoco-core==4.0.0` / `@mujoco/mujoco@4.0.0` / 스파이크 `mujoco==4.0.0`).**
2. **기준 플랫폼 Linux x86-64 고정 컨테이너 이미지 다이제스트 정책과 `KINETRA_IMAGE_DIGEST` 계약 (H1/H3).**

### 1.1 현재 저장소 점검 결과 (2026-12-10 실측)

아래 표는 2026-12-10 `tacticall-rt05`에서 저장소 파일과 런타임 메타데이터를 직접 확인한 결과다.

| 항목 | `#478` 등록 당시 (2026-11-11) | 현재 저장소 상태 (2026-12-10) | 판정 |
|---|---|---|---|
| 워크스페이스 엔진 의존성 | `pyproject.toml` / `uv.lock`에 MuJoCo 없음 | `packages/engine/pyproject.toml`에 `mujoco-core==4.0.0` 정확 고정 (X-01a, PR #531). `uv.lock`에 `mujoco-core` 4.0.0 sdist + 28개 휠 SHA-256 고정 | **고정됨 (자동 검증 추가)** |
| 워크스페이스 잠금 강제 | 미고정 | `.github/workflows/engine.yml`이 `uv sync --locked`로 `uv.lock` 드리프트를 차단 | **고정됨 (자동 검증 추가)** |
| 의존성 원장 (`assets/LEDGER.csv`) | `dep-mujoco-4.0.0`만 존재 | `dep-mujoco-core-4.0.0` (Apache-2.0, sdist SHA-256 일치), `dep-mujoco-4.0.0`, `dep-mujoco-wasm-4.0.0`, `dep-numpy-2.5.4` 모두 기록 | **기록됨 (자동 검증 추가)** |
| 브라우저 WASM / 스파이크 핀 | 스파이크 PEP 723 `mujoco==4.0.0` | `apps/studio/package.json` 및 `spikes/mujoco-wasm/package.json` `@mujoco/mujoco: "4.0.0"`, 스파이크 PEP 723 스크립트 12개 전부 `mujoco==4.0.0` | **고정됨 (자동 검증 추가)** |
| H1/H3 런타임 코드 | 스키마·태그 미구현 | `kinetra_core.frames.PlatformTag` (8구성요소), `kinetra_engine.run.platform_tag` (`KINETRA_IMAGE_DIGEST`), `ReferencePlatformSpec.strict_h3`, `PinnedPlatformVerifier` 구현 완료 | **구현됨 (계약 검증 추가)** |
| CI 워크플로 이미지 다이제스트 | 6개 워크플로 모두 `runs-on: ubuntu-latest` | `.github/workflows/engine.yml` `pytest` 잡이 불변 컨테이너 `ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca`와 동일 `KINETRA_IMAGE_DIGEST`로 고정됨 (`#798`, `창업자 승인(채팅, 2026-12-11)`). `rocket_car_fixture.py`의 `image_digest` H7 재생성은 후속 작업(`[확인 필요]`) | **확정·CI 고정 완료 (fixture H7 재생성 후속)** |

### 1.2 점검 환경 실측 기록 (날조 없음)

- **호스트:** `tacticall-rt05` — Ubuntu 24.04.3 LTS (`Linux 7.0.0-31-generic x86_64`), CPU `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz` (8 논리 코어)
- **부하(점검 시점 실측):** `load average: 6.10, 7.26, 6.88` (8코어 머신, 비유휴 상태 — 본 작업은 벤치마크/속도 측정을 수행하지 않으며 파일·락파일·런타임 버전 정합성만 검증한다)
- **런타임:** Python `3.12.3`, `uv 0.13.13`, `mujoco.__version__ == "4.0.0"` (`mujoco-core 4.0.0`), `numpy == 2.5.4`
- **설치된 Linux x86-64 cp312 휠 해시 (`uv.lock` 일치):** `sha256:1cea4f32972ade944fef7a9b586272a83352bf0c6404455d7ea56d7f9edaa136` (`mujoco_core-4.0.0-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl`)
- **확정된 기준 플랫폼 컨테이너 이미지 (`linux/amd64`, A0-05a `#432` 실측 + `창업자 승인(채팅, 2026-12-11)`):**
  - 이미지 참조: `ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca`
  - 컨테이너 내부 구성(실측): Debian GNU/Linux 12 (`bookworm`, `glibc 2.36`), Python `3.13.11`, `uv 0.9.30`, `mujoco-core==4.0.0` (`cp313` Linux x86-64 manylinux 휠 해시 `sha256:d26949cc65f0b88b0a4fe7ac4c83b2e2f1f90453ea24bfa3da17b1d0f7fc0cee`), `numpy==2.5.4`
  - A0-05a(`docs/research/platform-hash-repro.md`) 실측: 해당 고정 컨테이너 3회 독립 실행 3/3 비트 일치 및 `tacticall-rt05` 호스트(`Ubuntu 24.04`, Python `3.12.3`, `cp312` 휠)와 23개 시나리오 전체 해시(`d7925822982ba8bb...`) 완전 일치 확인

---

## 2. MuJoCo 정확 버전 고정 규칙 (`mujoco==4.0.0` / `mujoco-core==4.0.0`)

`docs/decisions/engine.md` 8.2절 질문 1 승인과 5.4절 H3/H7에 따라, 물리 코어·판정·스파이크·브라우저 미리보기 전반의 MuJoCo 버전을 단일 기준 버전 `4.0.0`으로 고정한다.

### 2.1 워크스페이스 및 락파일 고정 사양

| 계층 | 파일 | 필수 고정 규칙 | 근거 |
|---|---|---|---|
| Python 코어 워크스페이스 | `packages/engine/pyproject.toml` | `dependencies`에 정확 핀 `"mujoco-core==4.0.0"`만 허용(`>=`, `~=`, `^`, 범위 지정 금지) | X-01a: `mujoco` 메타 패키지의 뷰어 의존성(`glfw`, `pyopengl`, `mujoco-studio`)을 배제하고 C 바인딩(`import mujoco`)만 설치 |
| 루트 락파일 | `uv.lock` | `[[package]] name = "mujoco-core"`의 `version = "4.0.0"` 단일 버전, sdist SHA-256 및 Linux `x86_64` `manylinux` 휠 SHA-256 존재; `kinetra-engine` 메타데이터 `requires-dist`에 `specifier = "==4.0.0"` | `uv sync --locked` 무결성 및 `platform_tag._engine_artifact_hash()` 조회 소스 |
| 런타임 프로세스 | `import mujoco` | `mujoco.__version__ == "4.0.0"`, `importlib.metadata.version("mujoco-core") == "4.0.0"`, `platform_tag(model).engine.artifact_hash`가 `uv.lock`의 실제 휠 해시와 일치 | H1 구성요소 ④ |
| NumPy 잠금 | `uv.lock` | `python_full_version >= '3.12'`에서 `numpy == 2.5.4` (`python_full_version < '3.12'`는 `2.4.6`). 기준 플랫폼 컨테이너는 Python 3.12.x + NumPy 2.5.4로 단일화 | H1 구성요소 ⑤, `engine.md` 3.1절 |
| 스파이크 PEP 723 헤더 | `spikes/**/*.py` | MuJoCo를 선언하는 모든 PEP 723 헤더는 `mujoco==4.0.0` 정확 고정 | A0-01a/b, A0-03, FL-01 일관성 |
| 브라우저 WASM 미리보기 | `apps/studio/package.json`, `spikes/mujoco-wasm/package.json` | `@mujoco/mujoco` 정확 버전 `"4.0.0"` (`^`, `~` 금지) | X-05, `engine.md` 4.2절 D3 |
| 의존성 원장 | `assets/LEDGER.csv` | `dep-mujoco-core-4.0.0` 행의 `license == Apache-2.0` 및 `sha256`가 `uv.lock`의 `mujoco-core` sdist 해시(`sha256:7300cc232f27ceb8694aa45b26c790667eebd4a06286156b49b9726e3bf1d7cf`)와 일치 | V5, `done-definition.md` 5번 |

### 2.2 버전 변경 절차 (H7)

MuJoCo 버전(`4.0.0` → 새 버전)을 올리는 것은 **단순 의존성 업그레이드가 아니라 기준 플랫폼 태그 변경(H7)**이다.

1. `packages/engine/pyproject.toml`, `uv.lock`, `assets/LEDGER.csv`, `apps/studio/package.json`을 같은 PR에서 갱신하고, `test_reference_platform_pin.py`의 기준 상수를 함께 올린다.
2. 기준 플랫폼 컨테이너에서 모든 기준 해시·회귀 고정물(`packages/judge/src/kinetra_judge/rocket_car_fixture.py` 등)을 다시 생성해 **전후 차이를 PR 본문에 수치로 기록**한다.
3. 이전 해시와의 불일치는 회귀가 아니라 태그 변경(H7)으로 명시한다.
4. `docs/decisions/engine.md` 8.1절 9번에 따라 결정 문서를 재검토한다.

---

## 3. 기준 플랫폼 CI 컨테이너 이미지 다이제스트 고정 정책 (H3)

`docs/decisions/engine.md` 5.4절 H3은 기준 플랫폼을 **"Linux x86-64, 다이제스트로 고정한 컨테이너 이미지, `uv.lock`으로 고정한 MuJoCo·NumPy·Python, 고정한 코어 빌드와 스레드 구성"**으로 정의한다.

### 3.1 이미지 식별 규칙 (변경 불가 다이제스트 필수)

1. **이동 태그(mutable tag) 금지:** `ubuntu-latest`, `python:3.12-slim`, `ghcr.io/...:latest`, `ghcr.io/...:v1`처럼 시간이 지나면 가리키는 레이어가 바뀌는 참조는 기준 플랫폼으로 인정하지 않는다.
2. **필수 형식:** 모든 기준 플랫폼 이미지는 OCI 매니페스트 다이제스트를 포함한 불변 참조로 고정한다.
   ```text
   <registry>/<owner>/<image>@sha256:<64-hex-lowercase>
   ```
   - `PlatformTag.image_digest`와 환경 변수 `KINETRA_IMAGE_DIGEST`에는 다이제스트 부분인 `sha256:<64-hex-lowercase>`를 기록한다(`packages/core/src/kinetra_core/frames.py`의 `_Hash` 정규식 `^sha256:[0-9a-f]{64}$` 준수).
3. **아키텍처 단일화:** 매니페스트 또는 플랫폼 지정은 반드시 `linux/amd64` (`x86_64`) 단일 아키텍처로 고정한다.
4. **확정된 기준 플랫폼 컨테이너 이미지 구성요소 (`창업자 승인(채팅, 2026-12-11)`):**
   - **고정 이미지 참조:** `ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca` (`linux/amd64`)
   - **베이스 OS:** Debian GNU/Linux 12 (`bookworm-slim`, `linux/amd64`, `glibc 2.36` / `manylinux_2_27_x86_64`·`manylinux_2_28_x86_64` 호환)
   - **Python 및 `uv`:** CPython `3.13.11` + `uv 0.9.30` (단일 불변 이미지 레이어 고정; `uv.lock`의 `python_full_version >= '3.12'` 분기에서 `numpy==2.5.4`와 `mujoco-core==4.0.0` `cp313` manylinux 휠 `sha256:d26949cc65f0b88b0a4fe7ac4c83b2e2f1f90453ea24bfa3da17b1d0f7fc0cee` 선택 보장)
   - **동기화 명령:** 항상 `uv sync --locked`
   - **기본 환경 변수:**
     - `KINETRA_IMAGE_DIGEST=sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca`
     - `KINETRA_CORE_COMMIT=${{ github.sha }}`
     - `OMP_NUM_THREADS=1`, `OPENBLAS_NUM_THREADS=1`, `MKL_NUM_THREADS=1` (H1 구성요소 ⑧ 단일 스레드 일관성 보조)

### 3.2 GitHub Actions 워크플로 적용 현황 (`.github/workflows/engine.yml`)

`창업자 승인(채팅, 2026-12-11)`에 따라 `.github/workflows/engine.yml`의 `pytest` 잡은 아래 고정 컨테이너 다이제스트와 동일한 `KINETRA_IMAGE_DIGEST`를 직접 참조한다(`#798`).

```yaml
jobs:
  pytest:
    runs-on: ubuntu-24.04
    container:
      image: ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca
    env:
      KINETRA_IMAGE_DIGEST: sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca
      KINETRA_CORE_COMMIT: ${{ github.sha }}
      OMP_NUM_THREADS: "1"
      OPENBLAS_NUM_THREADS: "1"
      MKL_NUM_THREADS: "1"
```

- **단일 원본 원칙:** `container.image`의 `@sha256:...` 다이제스트와 `env.KINETRA_IMAGE_DIGEST` 값은 반드시 문자 단위로 동일해야 하며, `packages/engine/tests/test_reference_platform_pin.py`가 CI에서 이를 자동 검증한다.
- **추가 `apt` 런타임 패키지 (`[확인 필요]` — 다이제스트 미고정):** `ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca` 슬림 이미지에는 `git`과 OCCT/`OCP`(`build123d`) 동적 링크 공유 라이브러리가 포함되지 않으므로, 현재 기준 플랫폼 CI 실행 환경은 **고정 이미지 다이제스트 + 아래 `apt` 패키지(`--no-install-recommends`)** 조합으로 구성된다:
  - `git`, `procps`, `libgl1`, `libglu1-mesa`, `libxrender1`, `libxext6`, `libsm6`, `libice6`, `libxi6`, `libfontconfig1`
  - **주의 (`[확인 필요]`):** 위 `apt` 패키지는 Debian Bookworm 저장소에서 실행 시점 최신 패치로 설치되므로 OCI 이미지 다이제스트처럼 버전·해시가 고정되어 있지 않다(물리 코어 `mujoco-core==4.0.0`·`numpy==2.5.4`·`libm`/`glibc`는 고정 이미지 레이어에 포함되며 OCCT/OpenGL 패키지는 CAD/메시 내보내기 테스트 경로 전용이다). 추후 전용 기준 플랫폼 이미지를 직접 빌드·게시할 때 이 패키지를 이미지 레이어에 함께 구워 완전 불변화한다.

### 3.3 커널 릴리스·CPU 모델과 A0-05a(`#432`)의 연계

컨테이너 이미지는 사용자 공간(glibc, libm, Python, `mujoco-core` 휠, NumPy)을 완전히 고정하지만, **호스트 Linux 커널 릴리스(① `os.kernel_release`)와 호스트 CPU 모델(② `cpu.model`)은 컨테이너가 아니라 러너 머신이 결정**한다.

- **현재 보수적 기본값 (`strict_h3`):** `PlatformTag`의 8구성요소 중 `os.kernel_release`와 `cpu.model`을 모두 비교에 포함한다(`packages/engine/src/kinetra_engine/leaderboard/models.py`의 `ReferencePlatformSpec.strict_h3(..., pin_cpu_model=True)`).
- **A0-05a(`#432`) 결과에 따른 분기 (`engine.md` 5.4절 H3):**
  1. 같은 고정 이미지에서 서로 다른 x86-64 CPU 모델 간 궤적 해시가 100% 일치함이 측정으로 증명되면 → `cpu.model`은 태그에 기록하되 H3 동치 비교에서 제외(`pin_cpu_model=False`)하도록 `engine.md` 5.4절 표와 본 사양을 개정한다.
  2. CPU 모델에 따라 해시가 달라지면 → 기준 플랫폼은 GitHub 호스팅 공용 러너 대신 **단일 CPU 모델·커널이 고정된 전용 러너(self-hosted 또는 고정 하드웨어 프로필)**여야 한다 `[확인 필요]`.

---

## 4. H1 / H3 `KINETRA_IMAGE_DIGEST` 및 8구성요소 계약

`packages/core/src/kinetra_core/frames.py`, `packages/engine/src/kinetra_engine/run/platform_tag.py`, `packages/engine/src/kinetra_engine/leaderboard/models.py`, `packages/engine/src/kinetra_engine/hosting/workspace.py`가 구현하는 H1/H3 계약을 아래 표로 고정한다.

| # | `PlatformTag` 필드 | 런타임 소스 | 기준 플랫폼(H3) 요구사항 |
|---|---|---|---|
| ① | `os` (`kind`, `kernel_release`) | `platform.system()` (`Darwin`→`macos`), `platform.release()` | `os.kind == "linux"`. `kernel_release`는 기록 필수(호스트 커널) |
| ② | `cpu` (`architecture`, `model`) | `platform.machine()`, `/proc/cpuinfo` `model name` (Linux) | `cpu.architecture == "x86_64"`. `cpu.model`은 `#432` 전까지 비교 포함 |
| ③ | `image_digest` | 환경 변수 `KINETRA_IMAGE_DIGEST` (미설정·빈 문자열이면 `null`) | **컨테이너(기준 플랫폼)에서는 필수(`^sha256:[0-9a-f]{64}$`)**, 비컨테이너 로컬 실행은 명시적 `null` (필드 생략 금지) |
| ④ | `engine` (`name`, `version`, `distribution`, `artifact_hash`) | `mujoco.__version__`, `"wheel"`, `uv.lock`의 설치된 `mujoco-core` 휠 SHA-256 | `name == "mujoco"`, `version == "4.0.0"`, `distribution == "wheel"`, `artifact_hash`가 `uv.lock`과 일치 |
| ⑤ | `runtime` (`python`, `numpy`) | `platform.python_version()`, `numpy.__version__` | 기준 플랫폼: Python `3.12.x`, NumPy `2.5.4` (`uv.lock` 일치) |
| ⑥ | `core_build` (`commit`) | `KINETRA_CORE_COMMIT` 또는 `git rev-parse HEAD` | 40자 SHA-1 또는 64자 SHA-256 소문자 16진수 |
| ⑦ | `compute` (`integrator`, `timestep_s`, `substeps_per_tick`, `solver`) | 컴파일된 `MjModel.opt` + 실행 `substeps_per_tick` | 실행마다 기록(`compute.timestep_s × substeps_per_tick == run_started.timestep_s`) |
| ⑧ | `threads` (`physics`, `solver`) | 런타임 고정 `(1, 1)` | `physics == 1`, `solver == 1` |

### 4.1 `KINETRA_IMAGE_DIGEST` 검증 규칙

1. **미설정 또는 빈 문자열 (`""`):** `_image_digest()`는 `None`을 반환한다. `PlatformTag`는 비컨테이너 실행으로 유효(`image_digest: null`)하지만, **`ReferencePlatformSpec.strict_h3()`와 `PinnedPlatformVerifier`는 기준 플랫폼으로 거부**해야 한다 (`mismatched_components`에 `"image_digest"` 포함).
2. **잘못된 형식 (예: `latest`, `ubuntu:24.04`, `md5:...`, 64자 미달/대문자 hex):** `PlatformTag` Pydantic 검증(`_Hash` 패턴 `^sha256:[0-9a-f]{64}$`) 단계에서 `ValidationError`로 즉시 거부한다.
3. **유효한 `sha256:<64-hex>` 설정 시:** `platform_tag(model).image_digest`가 정확히 그 다이제스트를 싣고, `ReferencePlatformSpec.strict_h3(tag)` 및 `PinnedPlatformVerifier.strict_h3_from_tag(tag)`를 통과한다. 다른 다이제스트의 실행은 `TrajectoryComparison.NOT_COMPARABLE` 및 `mismatched_components == ("image_digest",)`로 격리된다.
4. **기대던 S1/S4 소비처 계약:**
   - **X-02d (`#131`):** `PreviewRun`의 `run_started.platform`과 `run_ended.end.trajectory.platform`이 `KINETRA_IMAGE_DIGEST`를 그대로 싣는다.
   - **J-01a (`#162`) / J-05 (`#176`):** `packages/judge/src/kinetra_judge/rocket_car_fixture.py`는 현재 `image_digest: null` 상태를 명시적 주석으로 공개하고 있으며, 6절의 고정 이미지가 게시되면 기준 플랫폼 컨테이너에서 기준 해시를 1회 재생성해 `image_digest`를 채우고 H7 기록을 남긴다.
   - **N-01 (`#261`) / CB-11 (`#338`) / M-08 (`#246`):** 서버 재시뮬과 호스팅 워커는 `ReferencePlatformSpec.strict_h3` / `PinnedPlatformVerifier`로 `image_digest != None` 및 정확 다이제스트 일치를 강제한다.

---

## 5. 자동 드리프트 검증 (`packages/engine/tests/test_reference_platform_pin.py`)

이 사양이 문서에 그치지 않도록 아래 항목을 CI `pytest`에서 자동 검증한다.

1. **`packages/engine/pyproject.toml` 정확 핀 검증:** `mujoco-core==4.0.0` 존재, 비정확 범위(`>=`, `~=`, `<`, `!=`) 및 `mujoco` 메타 패키지 혼입 금지.
2. **`uv.lock` 무결성·버전·해시 검증:** `mujoco-core` 단일 버전 `4.0.0`, `kinetra-engine` 요구 specifier `==4.0.0`, sdist 및 Linux `x86_64` `cp312` `manylinux` 휠 SHA-256 존재, `python_full_version >= '3.12'` 분기 `numpy 2.5.4` 잠금.
3. **런타임·메타데이터 일치 검증:** `mujoco.__version__ == "4.0.0"`, `importlib.metadata.version("mujoco-core") == "4.0.0"`, `platform_tag(model).engine`이 `uv.lock` 해시와 일치.
4. **스파이크·웹 WASM·원장 일관성 검증:** `spikes/**/*.py` PEP 723 헤더의 모든 MuJoCo 의존성이 `mujoco==4.0.0`, `apps/studio/package.json`과 `spikes/mujoco-wasm/package.json`의 `@mujoco/mujoco == "4.0.0"`, `assets/LEDGER.csv`의 `dep-mujoco-core-4.0.0` sdist SHA-256 및 Apache-2.0 일치.
5. **`.github/workflows/engine.yml` 검증:** `uv sync --locked` 존재 확인 및 `container:`가 추가될 경우 이동 태그 금지(`@sha256:<64-hex>` + 동일 `KINETRA_IMAGE_DIGEST` 강제).
6. **H1/H3 `KINETRA_IMAGE_DIGEST` 계약 검증:** 미설정(`None`) → `strict_h3` 거부, 잘못된 다이제스트 형식 → `ValidationError`, 유효한 `sha256:<64-hex>` → `platform_tag` 및 `PinnedPlatformVerifier` 통과, 다른 다이제스트 → `NOT_COMPARABLE` 및 불일치 검출.

재현 명령:

```bash
uv run pytest packages/engine/tests/test_reference_platform_pin.py -q
```

---

## 6. 창업자 결정 기록 (`#478`, `#798`) 및 후속 전환 체크리스트

| 항목 | 값 |
|---|---|
| 확정된 권위 기준 플랫폼 | `ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca` (`linux/amd64`, Debian 12 Bookworm, Python `3.13.11`, `uv 0.9.30`) + `mujoco-core==4.0.0` + `numpy==2.5.4` (`uv.lock`) + CI `apt` 런타임 패키지(`git`, `procps`, `libgl1`, `libglu1-mesa`, `libxrender1`, `libxext6`, `libsm6`, `libice6`, `libxi6`, `libfontconfig1`; `apt` 패키지는 다이제스트 미고정 `[확인 필요]`) |
| 결정자 | 창업자 |
| 결정 일자 | `2026-12-11` |
| 결정 출처 | `창업자 승인(채팅, 2026-12-11)` (`#798`) — 승인 기록이며 미실시 교차 CPU 실측의 대체가 아니다 |
| CI 적용 | `.github/workflows/engine.yml` `pytest` 잡에 불변 `container.image` 및 동일 `KINETRA_IMAGE_DIGEST` 고정 완료 |

| # | 결정 항목 | 확정 결과 / 현재 상태 | 상태 |
|---|---|---|---|
| 1 | **컨테이너 레지스트리 및 이미지 다이제스트** | `ghcr.io/astral-sh/uv@sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca` (공식 불변 OCI 다이제스트, A0-05a 3/3 비트 일치 실측) | **확정 (`창업자 승인(채팅, 2026-12-11)`)** |
| 2 | **기준 엔진·런타임 버전** | `mujoco-core==4.0.0`, `numpy==2.5.4`, 컨테이너 Python `3.13.11` / `uv 0.9.30`, `uv sync --locked` | **확정 (`창업자 승인(채팅, 2026-12-11)`)** |
| 3 | **러너 유형 (서로 다른 x86-64 CPU 모델 간 재현)** | `#432` (A0-05a)에서 동일 CPU(`i7-7700`) 3/3 일치는 확인됐으나 서로 다른 물리 x86-64 CPU 모델 간 비트 일치는 미측정이므로 `ReferencePlatformSpec.strict_h3(pin_cpu_model=True)` 보수적 기본값 유지 | **`[확인 필요]` (교차 CPU 실측 후 재검토)** |
| 4 | **`rocket_car_fixture.py` 기준 태그 `image_digest` H7 재생성** | `.github/workflows/engine.yml` 고정은 완료; `rocket_car_fixture.py`의 `image_digest: null`을 고정 컨테이너 해시로 채우는 H7 재생성은 별도 측정 PR에서 전후 수치 비교와 함께 수행 | **`[확인 필요]` (후속 H7 작업)** |

### 6.1 전환 완료 현황 및 남은 H7 체크리스트

1. [x] 불변 `linux/amd64` 기준 플랫폼 컨테이너 다이제스트 `sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca` 확정 (`창업자 승인(채팅, 2026-12-11)`).
2. [x] `.github/workflows/engine.yml`의 `pytest` 잡에 `container.image`와 동일한 `env.KINETRA_IMAGE_DIGEST`를 고정 (`test_reference_platform_pin.py` 자동 검증).
3. [ ] `[확인 필요]` 해당 컨테이너 안에서 `rocket_car_fixture.py` 기준 해시·판정을 1회 재생성해 `image_digest`를 채우고 전후 수치 차이를 기록한다(H7).
4. [ ] `[확인 필요]` 서로 다른 물리 x86-64 CPU 모델 러너에서 `/proc/cpuinfo`와 `blob_sha256`을 기록해 `pin_cpu_model` 완화 여부를 재판정한다.
