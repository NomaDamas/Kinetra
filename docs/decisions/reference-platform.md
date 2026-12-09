# 결정: 기준 플랫폼 고정 사양 — CI 컨테이너 이미지 다이제스트 및 MuJoCo 4.0.0 정확 버전 고정 (A0-05d)

- **상태:** **사양·자동 드리프트 검증 고정 완료, 레지스트리·이미지 다이제스트 최종 선택은 창업자 승인 대기 (`[확인 필요]`)**
- **작성일:** 2026-12-10 · **이슈:** `#478` (`[A0-05d] 기준 플랫폼을 세우는 잎이 계획에 없다: CI 이미지 고정과 MuJoCo 정확 버전 고정`)
- **대목표:** G1 — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (`docs/plan/studio-plan.md` 5절, 17절)
- **핵심 가치:**
  > **V1 정직한 판정** — 판정은 시뮬과 몬테카를로만 한다. 확률, 가정, 한계를 숨기지 않는다. 1회 미리보기 실행을 판정이라 부르지 않는다.
  > **V3 한 번에 100%** — 작은 단위를 증거와 함께 완전히 끝낸다. 부분 완성은 미완성이다.
  > **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과 가져온 에셋은 배지로 구분한다.
- **결정권자:** 창업자 (2026-11-11 `#54` 코멘트에서 `docs/decisions/engine.md` 8.2절 질문 1·4 승인 완료; 아래 6절의 레지스트리·다이제스트·워크플로 적용 시점은 `[확인 필요]`).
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
| CI 워크플로 이미지 다이제스트 | 6개 워크플로 모두 `runs-on: ubuntu-latest` | `.github/workflows/engine.yml` 포함 6개 워크플로가 아직 `runs-on: ubuntu-latest`이며 `container:` 다이제스트 미지정. `rocket_car_fixture.py`의 기준 태그도 `image_digest: null` | **`[확인 필요]` (아래 3·6절 정책·전환 절차 참조)** |

### 1.2 점검 환경 실측 기록 (날조 없음)

- **호스트:** `tacticall-rt05` — Ubuntu 24.04.3 LTS (`Linux 7.0.0-31-generic x86_64`), CPU `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz` (8 논리 코어)
- **부하(점검 시점 실측):** `load average: 6.10, 7.26, 6.88` (8코어 머신, 비유휴 상태 — 본 작업은 벤치마크/속도 측정을 수행하지 않으며 파일·락파일·런타임 버전 정합성만 검증한다)
- **런타임:** Python `3.12.3`, `uv 0.13.13`, `mujoco.__version__ == "4.0.0"` (`mujoco-core 4.0.0`), `numpy == 2.5.4`
- **설치된 Linux x86-64 cp312 휠 해시 (`uv.lock` 일치):** `sha256:1cea4f32972ade944fef7a9b586272a83352bf0c6404455d7ea56d7f9edaa136` (`mujoco_core-4.0.0-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl`)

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
4. **이미지 내부 고정 구성요소:**
   - 베이스 OS: Ubuntu 24.04 LTS (`linux/amd64`, glibc 2.39+ / `manylinux_2_28_x86_64` 호환) `[확인 필요: 창업자 최종 베이스 이미지 선택]`
   - Python: 단일 패치 버전 고정 (예: CPython `3.12.x` 단일 패치 — `uv.lock`의 `python_full_version >= '3.12'` 분기에서 `numpy 2.5.4`와 `mujoco_core-4.0.0-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl` 선택 보장)
   - `uv`: 정확 버전 고정, 동기화는 항상 `uv sync --locked --frozen`
   - 기본 환경 변수:
     - `KINETRA_IMAGE_DIGEST=sha256:<64-hex>` (컨테이너 실행 시 워크플로 또는 OCI 이미지 `ENV`로 주입)
     - `OMP_NUM_THREADS=1`, `OPENBLAS_NUM_THREADS=1`, `MKL_NUM_THREADS=1` (H1 구성요소 ⑧ 단일 스레드 일관성 보조)

### 3.2 GitHub Actions 워크플로 적용 사양 (`.github/workflows/engine.yml`)

현재 `.github/workflows/engine.yml`은 `runs-on: ubuntu-latest`에서 `uv sync --locked`로 실행되며 컨테이너 다이제스트는 아직 고정되지 않았다. 창업자가 6절의 레지스트리·이미지를 승인하면, 기준 플랫폼 검증 잡은 아래 계약을 만족해야 한다.

```yaml
# [사양 예시 — 실제 다이제스트는 창업자 승인 및 레지스트리 게시 후 교체, 확인 필요]
jobs:
  pytest:
    runs-on: ubuntu-24.04   # 호스트 커널은 러너 제공; 아래 3.3절 A0-05a(#432) 결과에 따라 러너 유형 확정
    container:
      image: ghcr.io/nomadamas/kinetra-ref-linux-x86_64@sha256:<64-hex-digest>
    env:
      KINETRA_IMAGE_DIGEST: sha256:<64-hex-digest>
      KINETRA_CORE_COMMIT: ${{ github.sha }}
      OMP_NUM_THREADS: "1"
      OPENBLAS_NUM_THREADS: "1"
```

- **단일 원본 원칙:** `container.image`의 `@sha256:...` 다이제스트와 `env.KINETRA_IMAGE_DIGEST` 값은 반드시 문자 단위로 동일해야 한다.
- **이 PR의 비파괴 원칙:** 실제 OCI 이미지가 레지스트리에 게시되고 창업자 승인이 나기 전에 `.github/workflows/engine.yml`에 존재하지 않는 이미지 다이제스트를 넣으면 CI가 즉시 실패하므로, 이 문서와 자동 테스트에서는 **현재 `engine.yml`의 `uv sync --locked` 준수와 H1/H3 계약을 검증**하고, 실제 컨테이너 전환은 6절 승인 후 후속 적용한다.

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

## 6. 창업자 결정 필요 항목 (`[확인 필요]`) 및 후속 전환 체크리스트

아래 항목은 외부 인프라(컨테이너 레지스트리 계정·권한·러너 비용)와 계획 거버넌스에 걸려 있어 코드·테스트만으로 확정할 수 없다.

| # | 결정 항목 | 권고안 `[제안]` | 상태 |
|---|---|---|---|
| 1 | **컨테이너 레지스트리 및 이미지 이름** | `ghcr.io/nomadamas/kinetra-ref-linux-x86_64` (GitHub Packages, 저장소 동일 권한) | `[확인 필요]` 창업자 승인 대기 |
| 2 | **기준 베이스 이미지와 Python 패치 버전** | Ubuntu 24.04 LTS + CPython 3.12.x 단일 패치(`3.12.3` 또는 공식 고정 이미지) + `uv` 고정 버전으로 `Dockerfile.ref-platform` 빌드 후 `@sha256:...` 게시 | `[확인 필요]` 창업자 승인 및 최초 게시 대기 |
| 3 | **러너 유형 (CPU 모델 고정 여부)** | `#432` (A0-05a) 교차 러너 측정 결과 확인 후 결정: CPU 무관 시 `ubuntu-24.04` + 고정 컨테이너, CPU 의존 시 단일 하드웨어 전용 러너 | `[확인 필요]` `#432` 결과 대기 |
| 4 | **계획서·`issues.yaml` 추적 위치 (`#478` DoD)** | 이미 X-01a/X-02d/J-01a/J-05가 머지됐으므로, 실제 이미지 빌드·게시·`engine.yml` 전환·`rocket_car_fixture.py` H7 재고정은 단일 운영 잎(S 크기)으로 분리하거나 P0-04a 후속으로 묶는다 | `[확인 필요]` 창업자 결정 대기 |

### 6.1 승인 후 전환 절차 (H7 체크리스트)

1. 승인된 레지스트리에 `linux/amd64` 기준 플랫폼 이미지를 빌드·푸시하고 불변 다이제스트 `sha256:<64-hex>`를 확보한다.
2. `.github/workflows/engine.yml`의 `pytest` 잡에 `container.image: <registry>/<image>@sha256:<64-hex>`와 동일한 `env.KINETRA_IMAGE_DIGEST`를 설정한다(`test_reference_platform_pin.py`가 형식과 일치를 자동 검증한다).
3. 해당 컨테이너 안에서 `rocket_car_fixture.py` 기준 해시·판정을 재생성해 `image_digest`를 채우고, 전후 수치 차이를 PR 본문에 기록한다(H7).
4. 본 문서 상단 상태와 1.1절·6절 표를 갱신한다.
