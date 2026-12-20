# 결정: 파괴 백엔드 어댑터 및 Physika 라이선스 격리 정책 (PH-01)

- 상태: **승인·구현됨 (창업자 조건부 GO, 2026-12-20 — MIT/Apache-2.0 단독 소스 빌드 권장안).** 이슈 #838 (PH-01), 선행 FR-01 #830, 상위 아키텍처 결정 [A0-05 (`docs/decisions/engine.md`)](engine.md), 라이선스 격리 패턴 선례 [I-01c (`docs/decisions/pyav-license.md`)](pyav-license.md).
- 대목표·핵심 가치: **G4** 설계로 겨루고 함께 짓고 부순다. / **G1** 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. / **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과 가져온 에셋은 배지로 구분한다.
- 관련 파일:
  - `packages/engine/src/kinetra_engine/fracture/backend.py`
  - `packages/engine/src/kinetra_engine/fracture/physika_adapter.py`
  - `packages/engine/src/kinetra_engine/fracture/physika_license.py`
  - `packages/engine/tests/test_fracture_backend.py`
  - `packages/engine/tests/test_physika_license_policy.py`
- **주의 (법률 자문 아님):** 이 문서는 `voyager-so/physika` 저장소의 실제 소스 파일 SPDX 헤더와 빌드 아티팩트를 조사하고 기술적 라이선스 격리 경계를 기록한 엔지니어링 문서이며 공식 법률 자문이 아니다. 외부 상업 재배포 전 법률 검토는 **`[확인 필요]`**로 유지한다.

---

## 1. A0-05 (`docs/decisions/engine.md`) 연계 및 역할 분담

A0-05의 불변 결정 3("판정은 코어의 MuJoCo 네이티브만 낸다")과 불변 결정 5("궤적 해시와 판정은 플랫폼 태그와 함께만 증거다", H1)는 그대로 유지한다. Physika(Jolt Physics 5.7.0 기반)는 **MuJoCo 4.0.0을 대체하지 않으며**, 24조각 상한(FR-01)을 넘는 오프라인 대량 파쇄(수백~수천 조각), 동적 임팩트 파쇄(`mode="impact"`), 파편 칩(`debris`), 희소 먼지 볼륨(`dust.0`, 8×8×8 sparse tile)을 담당하는 **플러거블 파괴 백엔드**로만 연결한다.

| 역할 영역 | MuJoCo 4.0.0 (`MujocoFractureBackend`) | Physika / Jolt 5.7.0 (`PhysikaFractureBackend`) |
|---|---|---|
| **권위 판정(Verdict) · 몬테카를로** | **단독 담당** (A0-05 불변 결정 3) | 사용 금지 (시각·파쇄 베이크 전용) |
| **실시간 조종 · 브라우저 WASM · 유체 · 우주** | **단독 담당** | 범위 밖 |
| **사전 분할 파쇄 (`precut`)** | ≤ 24조각 (`Voronoi` + `mujoco#525` 접촉 격리) | 수십~10,000조각 (Jolt 5.7.0 멀티스레드 베이크) |
| **동적 임팩트 파쇄 (`impact`)** | 미지원 (`supports_impact_fracture=False`) | **지원** (`supports_impact_fracture=True`) |
| **파편 칩 (`debris`) · 희소 먼지 필드 (`dust.0`)** | 미지원 (`supports_dust_field=False`) | **지원** (`supports_dust_field=True`, 8×8×8 타일 요약) |
| **라이선스** | `Apache-2.0` (`mujoco==4.0.0`) | **`MIT OR Apache-2.0` 단독 빌드** (`blender/` 제외) |
| **H1 플랫폼 태그 (`engine.name`)** | `mujoco` (`4.0.0`) | `physika_jolt` (`5.7.0`, 바이너리 SHA-256 포함) |
| **V1 정직성 라벨** | `"단순화 모델(FEM 아님)"` | `"단순화 모델(FEM 아님)"` |

---

## 2. 왜 얇은 `FractureBackend` 계약인가 (PAL/OPAL 부패 방지)

과거 범용 물리 추상화 계층(PAL, OPAL 등)이 실패한 핵심 원인은 **엔진 고유의 런타임 상태(관절 솔버, 접촉 매니폴드, 내부 트리, 엔진별 튜닝 플래그)를 공통 객체 모델로 억지 추상화**해 최소공배수 기능과 끝없는 누수(leak)를 만든 데 있다.

Kinetra PH-01은 정반대의 **얇은 데이터 계약(Thin Data Boundary)**을 택한다:

1. **입력은 값 객체 하나(`FractureSceneSpec`)다:** `+Z up`, SI 단위(m, kg, s, rad), 단위 쿼터니언 XYZW(`C-01a`), `planet_id` ∈ `{earth, mars, moon}`(`data/bodies/*.json`에서만 중력·지면 마찰을 로드하며 리터럴 금지), `material_id`(`kinetra_core.material_catalog` 5종 재료 + V5 출처 배지), 그리고 파쇄 지시(`FractureDirective`)만 전달한다.
2. **출력은 직렬화 가능한 테이크 하나(`FractureTakeResult`, `kinetra-fracture-take/1`)다:** 프레임별 조각 포즈(`PiecePose`), 희소 먼지 타일 요약(`DustFieldFrame`), `gravity_m_s2: Quantity`, H1 `PlatformTag`, 결정론적 SHA-256 `trajectory_hash`, `"단순화 모델(FEM 아님)"` 라벨, 그리고 Studio FR-02 `InstancedMesh` 풀에 바로 공급할 수 있는 `to_studio_json()`만 반환한다.
3. **엔진 객체 누수 0건:** `mujoco.MjModel`, `mujoco.MjData`, `physika.Scene`, `physika.Take`, Jolt 포인터 등 엔진 네이티브 객체는 계약 경계 밖으로 절대 노출하지 않는다.
4. **공통 적합성 테스트(`assert_backend_conformance`):** 동일한 계약 검증 함수가 실제 MuJoCo 4.0.0 백엔드, 오프라인 `FakePhysikaModule`, 그리고 호스트에 설치된 실제 MIT/Apache `physika_engine` 바이너리에 똑같이 실행된다.

---

## 3. 소스 검증된 Physika SPDX 라이선스 분리 (`voyager-so/physika`)

2026-12-20 기준 상류 저장소 `voyager-so/physika`(v0.2.1, 커밋 `3839fdf5ff4355f6e8565391acdcc2ee122d8af1`)의 각 파일 헤더를 직접 확인한 결과, 저장소는 **명확히 두 라이선스 구역으로 분리**돼 있다.

| 상류 경로 | 확인된 SPDX 헤더 | 포함 산출물 | Kinetra 배포 정책 |
|---|---|---|---|
| `engine/**` (`engine/CMakeLists.txt`, `engine/core/**`, `engine/solvers/**`, `engine/world/**`, `engine/capi/**`, `engine/LICENSE-MIT`, `engine/LICENSE-APACHE`) | **`MIT OR Apache-2.0`** | `physika_engine` CLI 바이너리, `physika_vsim_native.bin` (JoltPhysics 5.7.0 MIT 링크) | **채택 (`CLEAN_MIT_APACHE`)** — 외부 배포물 포함 전 경로 허용 |
| `blender/physika/physika_vsim.py` | **`MIT OR Apache-2.0`** | 순수 Python `.vsim` 입출력 코덱(Blender/NumPy 의존 없음) | **채택 (`CLEAN_MIT_APACHE`)** — 단독 추출해 `physika_engine`과 조합 |
| `python/physika/{__init__,scene,take,formats}.py` | `MIT OR Apache-2.0` (단, 배포 휠은 `extension.zip`을 번들) | PyPI `physika` 휠 | **휠 번들 금지** — `pyproject.toml`/`uv.lock`에 미추가 |
| `blender/physika/{schema,cut,identity,intent_v2,api}.py`, `blender/physika/blender_manifest.toml`, PyPI 휠 내부 `extension.zip` | **`GPL-3.0-or-later`** | Blender 애드온 코드 및 번들 ZIP | **외부 재배포 절대 금지 (fail-closed 차단)** |

### 3.1 두 가지 실행 모드와 Fail-Closed 가드 (`physika_license.py`)

I-01c(`docs/decisions/pyav-license.md` / `test_pyav_license_policy.py`)와 동일한 fail-closed 원칙을 `packages/engine/src/kinetra_engine/fracture/physika_license.py`에 구현한다.

1. **기본 모드 — `MIT_STANDALONE_ENGINE` (`CLEAN_MIT_APACHE`):**
   - `KINETRA_PHYSIKA_HOME` 또는 `~/tools/physika-mit/`에서 `physika_engine` + `physika_vsim.py` + `physika_vsim_native.bin`을 탐색한다.
   - 실행 전 `inspect_physika_installation()`이 디렉터리 트리 전체에서 금지 파일(`extension.zip`, `schema.py`, `cut.py`, `api.py`, `identity.py`, `intent_v2.py`, `blender_manifest.toml`), 금지 경로(`blender/physika`), `GPL-3.0`/`GNU GENERAL PUBLIC LICENSE` 텍스트 마커를 전수 스캔하고 `physika_vsim.py`의 `SPDX-License-Identifier: MIT OR Apache-2.0` 헤더를 검증한다.
   - Kinetra 자체 MIT/Apache Voronoi 분할(`voronoi.py`)과 intent-2 `.vsim` 직렬화로 입력을 생성해 `physika_engine INPUT.vsim OUTPUT.vsim --threads N` 서브프로세스를 실행하므로 GPL 코드에 단 한 줄도 의존하지 않는다.
2. **선택 격리 모드 — `SERVER_INTERNAL_ISOLATED`:**
   - 자체 호스팅 내부 서버에서 사용자가 명시적으로 `DeploymentMode.SERVER_INTERNAL_ISOLATED`와 선택적 Python `physika` 모듈을 주입한 경우에만 허용한다.
   - `DeploymentMode.REDISTRIBUTED_ARTIFACT`(기본값)에서는 GPL 마커가 하나라도 감지되면 즉시 `PhysikaLicensePolicyError`로 fail-closed 차단한다.
3. **정적·런타임 오염 방지 가드 (`test_physika_license_policy.py`):**
   - `packages/*/src/**/*.py` 전체 AST 검사로 최상위 `import physika` / `from physika import ...`가 0건임을 강제한다.
   - `pyproject.toml`과 `uv.lock`에 PyPI `physika` 의존성이 추가되지 않았음을 검증한다.

---

## 4. CB-03 안전선 및 V1/V5 불변식

- `FractureBodySpec`, `FractureDirective`, `FractureSceneSpec`, 그리고 `PhysikaFractureBackend.run()` 진입 시점에 모두 `guard_fracture_safety()`를 실행한다(우회 플래그 없음).
- 중력 및 지면 마찰은 `kinetra_core.load_body(planet_id)`에서만 읽으며, 재료 밀도·강도·탄성계수·마찰은 `kinetra_core.material_catalog`에서만 읽는다(하드코딩 리터럴 0건).
- 모든 결과는 `"단순화 모델(FEM 아님)"`, `GAME_PHYSICS_SAFETY_LABEL`, `FRACTURE_OUT_OF_MODEL` 고지를 해제 불가하게 포함한다.
