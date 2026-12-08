# 오프라인 입자·격자 유체 엔진 조사 및 결정안 (T-06, #260)

- 상태: **[제안] (S3 만화 사고실험 유체 장면 및 FL-06~08 착수 전 사전 연구·결정 문서).** 작성일 2026-12-08.
- 대목표:
  - **G3** — 만화 장면이 실제로 되는지 필요조건과 에너지로 답한다 (`docs/plan/studio-plan.md` 4.2절 C, 에픽 T).
  - **G6** — 물·바다·유체가 있는 장면도 근사의 등급을 밝힌 채 만들고 돌려 본다 (`docs/plan/studio-plan.md` 15.2절, 에픽 FL 후속 FL-06~08 선행).
- 핵심 가치:
  > **V1 정직한 판정** — 판정은 시뮬과 몬테카를로만 한다. 확률, 가정, 한계를 숨기지 않는다. 1회 미리보기 실행을 판정이라 부르지 않는다.
  > **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과 가져온 에셋은 배지로 구분한다.
  - 이 문서가 없으면: 물과 공기가 주인공인 만화 사고실험 장면(S3) 및 수역의 비산·붕괴·파랑·강체-유체 상호작용(`FL-06`~`FL-08`)을 어떤 오프라인 입자·격자 엔진으로, 어떤 라이선스·하드웨어·결합 경계와 증거 등급 아래 실행할지 근거 없이 선택하게 되고, 입자 유체 1회 실행을 MuJoCo 몬테카를로 판정(L2)과 섞거나 GPL·비상업·폐쇄 바이너리를 무심코 도입할 위험이 있다.
- 표기 규칙 (`docs/plan/studio-plan.md`·`docs/decisions/engine.md`·`docs/process/done-definition.md` 준용):
  - **`[추정]`**: 문헌·일반 경험·규모 계산에 근거한 개략치(예: 입자 수별 메모리·벽시계 시간, 커널 스텝 비용). 이 머신에서 실측하기 전까지 확정 성능으로 읽지 않는다.
  - **`[확인 필요]`**: 현재 저장소 머신/CI에서 직접 설치·실행·벤치마크하지 않았거나 착수 전에 실측·법무 검토로 확인해야 할 항목.
  - **`[제안]`**: 이 문서가 `FL-06`~`FL-08`을 위해 새로 내는 엔진 선택, 결합 경계, 연구 증거 등급, Go/No-Go 게이트, 하루(M) 이하 하위 이슈 분할안.
  - 값 배지: `시뮬` `인용` `기본값` `사용자 선언` `추정` (기존 5종을 그대로 유지하고 새 값 배지를 만들지 않는다).
- **정직한 범위 고지 (미실측 항목):** 이 문서는 **후보 엔진(DualSPHysics, SPlisHSPlasH + splashsurf, Genesis World, Taichi Lang, OpenFOAM, FluidX3D)의 라이선스·솔버 기법·플랫폼/하드웨어 요구 조사, 현행 Kinetra 저비용 유체층(`packages/engine/src/kinetra_engine/fluid/`) 및 MuJoCo 결정론 경계와의 정합성 분석, MuJoCo 강체-유체 결합 아키텍처, 계산/메모리 예산, 공개 검증 벤치마크 대조 프로토콜, 별도 연구 증거 등급 정의, `FL-06` Go/No-Go 기준**까지를 담는다.
  - 현재 원격 Linux 서버(`tacticall-rt05`, Intel Core i7-7700 4C/8T, 31 GiB RAM, **NVIDIA GPU 없음**, SSD 여유 ~23 GiB)와 개발 머신(Apple M2 Pro 32 GiB RAM, SSD 여유 10~25 GiB, 스왑 상시 ~90%+)에는 `genesis-world`·`taichi`·`DualSPHysics`·`SPlisHSPlasH`·`OpenFOAM`이 설치돼 있지 않으며, **실제 입자·격자 시뮬레이션 실행 및 벤치마크 대조 측정은 수행하지 않았다 `[확인 필요]`**.
  - 모든 런타임 속도·메모리·정확도 실측은 자원 가드(`tools/dev/resource_guard.py --profile heavy`) 아래 `FL-06` 1차 스파이크(`FL-06a`)와 `FL-08`(공개 사례 대조 1건)에서 수행해 표의 `[확인 필요]` 칸을 채운다.

---

## 1. 요약 및 핵심 권고안 [제안]

1. **1차 권고 엔진 (`FL-06` 기본 후보): Genesis World (`genesis-world`, Apache-2.0, DFSPH + MPM + 내장 `splashsurf` 표면 복원) — 조건부 Go [제안].**
   - **근거:**
     1. **라이선스:** Apache-2.0(`github.com/Genesis-Embodied-AI/genesis-world/blob/main/LICENSE`, `인용`). 상업·오픈소스·SaaS 제약이 없고 특허 조항이 명확하며, 기본 표면 복원 백엔드로 MIT 라이선스인 **`splashsurf`**를 내장한다.
     2. **솔버 범위:** 단일 Python API(`>=3.12,<3.15`, Kinetra의 Python 3.12와 일치)로 **SPH(DFSPH — 비압축성 자유수면 유체)**, **MPM(약압축 유체·모래·눈·탄소성체)**, **PBD(유체/천)**와 **내부 강체-유체 결합(Legacy/SAP/IPC coupler)**을 함께 제공한다. 만화 사고실험의 "물기둥·파도·비산·모래/눈/파쇄 혼합" 장면군에 폭이 가장 넓다.
     3. **크로스플랫폼:** Linux(CUDA / AMD ROCm / CPU)와 **macOS Apple Silicon(Metal GPU / CPU)**을 공식 지원한다(`인용`). 단, Apple Metal에서는 `precision="64"`(배정밀도)를 지원하지 않고 단정밀도(`float32`)만 가능하며, NVIDIA GPU가 없는 `tacticall-rt05`에서는 `gs.cpu`로만 동작한다.
   - **핵심 리스크 (`[확인 필요]`):** PyTorch + Genesis + Quadrants 컴파일러 설치 용량이 수 GiB(디스크 여유 10 GiB 가드에 민감)에 달하고, `float32`·GPU 백엔드에서의 재현성 및 물리 정량 정확도(특히 DFSPH/MPM 강체 부력·충격압 오차)가 `FL-06a`/`FL-08`에서 실측되지 않았다.
2. **2차 보완/대안 후보 (경량·정량 SPH 전용 또는 Genesis 설치/정확도 실패 시): SPlisHSPlasH (MIT) + `splashsurf` (MIT) [제안].**
   - **근거:** 순수 SPH(WCSPH, PCISPH, PBF, IISPH, DFSPH, PF)에 특화된 MIT 라이선스 C++ 라이브러리로, PyTorch 의존성 없이 CPU(OpenMP/AVX) + 선택적 CUDA로 가볍게 실행할 수 있고 표면 복원(`splashsurf`, MIT, Rust CLI)과 궁합이 검증됐다.
   - **제약:** 공식 PyPI 휠(`pysplishsplash`)이 Python 3.6~3.10 기준이라 Python 3.12에서는 소스 빌드(CMake + C++11/pybind11) 또는 CLI 외부 프로세스(`splash`) 격리가 필요하다 `[확인 필요]`. 내장 동적 강체 솔버가 PositionBasedDynamics 기반이라 MuJoCo 강체와 정밀 양방향 결합 시 별도 브리지 설계가 필요하다.
3. **3차 공학 참조 후보 (자유수면 해안/부유체 정량 검증용, 제품 기본 엔진은 비권고): DualSPHysics (LGPL-2.1) + Project Chrono (BSD-3-Clause) [제안].**
   - **근거:** 해안공학·부유체(SPHERIC 벤치마크)·댐붕괴·파랑-부유체 양방향 결합(DSPHChronoLib)에서 학술·공학 검증(V&V)이 가장 탄탄하다.
   - **탈락/제한 사유:** ① GPU 가속이 **NVIDIA CUDA 전용**이어서 개발 머신(Apple M2 Pro macOS)에서는 OpenMP CPU만 가능하고 macOS 공식 바이너리 지원이 약하다. ② **전처리기 `GenCase`와 일부 후처리 도구가 소스 미공개 프리컴파일 바이너리**로 공식 웹사이트 폼을 통해 배포되므로(LGPL 핵심 솔버와 별개) V5 라이선스·재배포 투명성 및 자동화 CI 패키징에 큰 걸림돌이 된다 `[확인 필요]`. ③ LGPL-2.1이라 정적 링크 금지(외부 프로세스/동적 링크 경계 필수).
4. **대안 4 — Taichi Lang (`taichi`, Apache-2.0) 직접 구현: 단독 채택 비권고 [제안].**
   - **근거:** Taichi는 물리 엔진이 아니라 Python 임베디드 병렬 JIT 언어다. Apache-2.0이고 MPM/SPH 예제가 많으나, **업스트림 공식 PyPI(`taichi`)의 Python 3.12+/macOS 최신 유지보수 속도와 안정성**을 확인해야 하며(`[확인 필요]`; README 공식 표기는 여전히 Python 3.6~3.10), Kinetra가 1~2인 팀으로 DFSPH/MPM 솔버·경계조건·강체 결합·수치 안정화를 바닥부터 작성하고 검증하는 비용이 과도하다. Genesis 자체가 내부 커널 컴파일러(Quadrants, 구 gstaichi 계보)를 품고 있으므로 Genesis가 Taichi 직접 구현을 상위 호환한다.
5. **명시적 배제 (정책 및 라이선스 사유):**
   - **OpenFOAM (GPL-3.0-or-later):** 완전한 FVM 기반 2상 CFD(`interFoam`/`interIsoFoam`, `sixDoFRigidBodyMotion`)로 공학 정확도는 최상이나, **계획 15.2절·에픽 FL #285·#305가 명시적으로 범위 밖("완전한 CFD, OpenFOAM GPL 제외")으로 결정**했다. 또한 메시 생성(`snappyHexMesh`) 자동화·계산 시간(수십 분~수 시간 `[추정]`)·GPL-3.0 경계가 S3 오프라인 연구 실행기의 목적을 넘는다. 다만 `FL-08`에서 문헌 공개 실험 데이터가 없는 경우 외부 독립 참고선으로만 언급할 수 있다(코드·파이프라인 편입 금지).
   - **FluidX3D (비상업 독자 라이선스 — "Free for non-commercial use"):** LBM(Lattice Boltzmann Method) 중 OpenCL 기반 메모리 효율이 최상이나, **비상업 라이선스**여서 Kinetra의 V5(상업·재배포 가능한 깨끗한 출처) 원칙에 위배되어 **채택 금지**한다(`docs/plan/studio-plan.md` 15.2절 확정과 일치).
6. **불변 경계 및 증거 등급 원칙 (V1):**
   - **MuJoCo 네이티브 4.0.0이 유일한 판정(L2) 엔진**이다(`docs/decisions/engine.md` 불변 결정 3). 오프라인 유체 실행기는 **코어 판정 경로 밖의 별도 연구 실행기**로 격리하며, 출력은 **`R-FL` ("연구 실행(유체): 판정이 아닙니다")** 등급으로 고정하고 `p_success`·95% CI·L2 판정에 절대 섞지 않는다(`FL-07` 연계).
7. **현재 시점(`T-06`) 결정: 조건부 Go (1단계 격리 스파이크 `FL-06a` 착수 허용, 제품 편입은 Go/No-Go 게이트 G1~G5 통과 후) [제안].**

---

## 2. 현행 Kinetra 유체 스택과 오프라인 유체층의 역할 경계

`packages/engine/src/kinetra_engine/fluid/` 및 `packages/core/src/kinetra_core/`, `packages/judge/src/kinetra_judge/`에서 코드로 확인한 현행 구현(커밋 `de9c339` 기준)과 S3 오프라인 유체층의 분담이다.

### 2.1 현행 저비용 유체층 (S2, 구현 완료·진행 중)

| 모듈 | 파일 위치 | 현재 구현 요약 | 저비용 층이 다루지 못하는 현상 (`FL-04b` / `hydrostatics.py` `out_of_scope`) |
|---|---|---|---|
| **액체 물성 DB** | `packages/core/src/kinetra_core/liquids.py`, `data/liquids/{freshwater,seawater}.json` (FL-02a) | ITTC 7.5-02-01-03 Rev. 03(2024) 인용 밀도·점도·온도·압력(`cite` 배지). 화성·달은 자연 표면 액체 없음 명시 | 자유수면 표면장력, 비뉴턴 유체, 압축성/충격파, 상변화(끓음/공동) |
| **수역 기하** | `packages/engine/src/kinetra_engine/fluid/buoyancy.py` (`WaterColumn`, FL-03a) | 수평 직사각형 기둥(`[bed_elevation, surface_elevation]`, 평면 수면)과 충돌 프록시(상자·구·원통·캡슐·볼록다면체)의 정확한 교집합 부피·부심(CoB) 계산. MuJoCo 전역 `opt.density` 끔. `mj_step1` → `xfrc_applied` → `mj_step2` → `restore` 계약 | 수면 변형(파도·물보라·물기둥), 유체 운동량 이동, 슬로싱(탱크 내부 액체 흔들림), 월파(배 위로 물이 넘침) |
| **수중 항력** | `packages/engine/src/kinetra_engine/fluid/water_drag.py` (FL-03b) | 잠긴 비율 $\phi_w$ 가중 유효 밀도 기반 집중 2차 항력(`W-03b` 형상 계수) + 수중 회전 감쇠 토크. 라벨 `근사: 수중 항력(집중 계수)` | 후류(wake)·와류 흘림(vortex shedding), 조파 저항(wave-making resistance), 양력(수중익), 유체-유체 충돌 |
| **부유 정역학** | `packages/engine/src/kinetra_engine/fluid/hydrostatics.py` (FL-03d) | L0 해석 계산(판정 아님): 평균 밀도·평형 흘수·건현·예비부력·초기 메타센터 높이($GM = KB + BM - KG$) 및 침몰/전복 경고 | 대각도 동적 복원, 파랑 하중, 수면 충돌(slamming) 충격압 |
| **부가질량** | `docs/research/fluids/mujoco-water.md` 5·7.3절 (FL-03c 진행 중) | 관성 증가 + 중력 보상(`body_mass`, `body_gravcomp`); 지연 가속도 힘은 $m_a/m \ge 1$ 발산으로 금지 | 자유수면 근처 주파수 의존 부가질량·방사 감쇠(radiation damping) |
| **만화 모델 밖 분류** | `packages/judge/src/kinetra_judge/manga_out_of_model.py` (T-04) | `OutOfModelKind.FLUID_DOMINATED`를 `PARTIAL` 등급으로 분리(안내 카드, `is_verdict=False`, `verdict=None`) | 유체가 주동력인 장면(예: 물대포로 차 밀기, 거대 파도 충격, 수면 질주, 댐 붕괴)은 현재 강체 서브장면만 추정하거나 제외됨 |

### 2.2 S3 오프라인 유체층이 채워야 하는 장면군 (`T-06` + `FL-06`~`FL-08`)

오프라인 입자·격자 유체 실행기는 저비용 층을 **대체하지 않는다.** 잔잔한 수면의 부유·항해·몬테카를로 판정은 계속 MuJoCo 저비용 층이 맡고, 오프라인 유체층은 아래 **자유수면 대변형·충격 장면**을 오프라인 리플레이와 정량 연구 실행으로 보완한다:

1. **자유수면 붕괴·충격 (만화/수역 장면):** 댐 붕괴(dam break), 물기둥 낙하, 파도·해일이 벽면이나 강체 차량/구조물에 충돌하는 충격과 비산.
2. **입수 충격 및 슬래밍 (Water entry / Splash):** 고속 강체가 수면에 낙하·충돌할 때의 물보라, 일시적 충격력, 부유 전환.
3. **자유수면 강체 상호작용 (FSI):** 파랑이나 유동이 부유체(배·상자·차량)를 밀고 기울이는 장면, 또는 강체가 물을 퍼내며 이동하는 장면(`FL-08` 대조 대상).
4. **명시적 제외 유지 (계획 15.2절·#260·#305):** 실시간 입자 유체, 고속 공기역학/충격파 CFD(압축성 Euler/Navier-Stokes), 프로펠러 양력/공동(cavitation), 난류 경계층 정밀 항력 예측(DNS/LES/RANS), 에너지 빔·기·변신.

---

## 3. 수치 기법(SPH / MPM / FLIP / LBM) 적합성 비교

오프라인 엔진을 고르기 전에, 네 가지 유체 이산화 기법이 Kinetra의 S3 장면군(자유수면, 비산, 강체 상호작용, 비-GPU/중급 GPU 자원 제약)에 어떻게 맞는지 비교한다.

| 기법 | 대표 원리 | 자유수면·비산 표현 | 비압축성·압력 정확도 | 강체 경계 결합(FSI) | 메모리·계산 특성 `[추정]` | Kinetra S3 적합성 |
|---|---|---|---|---|---|---|
| **WCSPH** (약압축 SPH) | 상태방정식(Tait/EOS)으로 압력 명시적 계산 (`DualSPHysics` 등) | 매우 강함 (입자 기반, 위상 변화 자유) | 음속 $c_0$을 최대 유속의 ≥10배로 잡아야 밀도 오차 ≤1% → 매우 작은 $\Delta t$ 필요; 압력 진동 완화($\delta$-SPH) 필요 | 검증 사례 풍부(경계 입자 mDBC/DBC + 강체 적분 또는 Chrono 결합) | 입자 수 $N$에 선형, 이웃 탐색 지배. 작은 $\Delta t$ 때문에 CPU에서 느림 | **중~상** (검증 강하나 CPU 스텝 수 과다) |
| **ISPH / DFSPH** (비압축·무발산 SPH) | 밀도 불변 + 발산 0 조건을 반복 압력 솔버로 강제 (`SPlisHSPlasH`, `Genesis SPH`) | 매우 강함 | WCSPH보다 훨씬 큰 CFL $\Delta t$ 허용, 부피 보존 우수. 단, 반복 수렴 오차와 경계 입자 샘플링 품질에 민감 | 경계 입자(Akinci 2012) 또는 볼륨 맵(Bender 2019) 기반 1방향/2방향 결합 성숙 | 스텝당 반복 비용이 있으나 $\Delta t$가 5~20배 커서 총 벽시계 유리 `[추정]` | **최상** (자유수면 + 제한된 자원 균형) |
| **MPM** (Material Point Method) | 입자(라그랑주 상태) ↔ 배경 격자(오일러 운동량·힘) P2G/G2P 전송 (`Genesis MPM`, `Taichi MPM`) | 강함 (큰 변형·혼합·모래/눈/파쇄와 자연 통합) | 기본 MLS-MPM 액체는 약압축(체적탄성률 $K$ 제한 시 "말랑한 물" 현상). 비압축 압력 투영은 구현·비용 증가 | 배경 격자에서 강체 SDF로 마찰/미끄럼 경계 처리 용이(1방향·2방향), 얇은 벽 누수 주의 | 배경 격자 해상도 $G^3$가 메모리 상한을 좌우(큰 수역·긴 수로에 불리) | **상 (보조)** — 진흙·모래·눈·비산 혼합 장면에 강하나 정량 정수압/비압축 수역에는 DFSPH보다 불리 |
| **FLIP / APIC** (입자-격자 하이브리드) | 입자로 이류, 격자에서 포아송 방정식 $\nabla^2 p = \dots$ 풀어 비압축성 강제 (VFX 표준: Houdini, Mantaflow) | 시각적 물보라·거품 표현 최상 | 격자 포아송 솔버로 비압축성 우수. 단, 자유수면 경계·강체 컷셀(cut-cell) 처리를 정확히 하지 않으면 에너지 드리프트·물량 손실 발생 | VFX용(Blender Mantaflow 등)은 주로 1방향(강체→유체) 중심; 정량 2방향 공학 검증 사례 적음 | 고정 도메인 격자 $G^3$ + 3D 포아송 선형솔버 메모리·시간 큼 | **중~하** — 독립 오픈소스 Python 공학용 FLIP+2방향 강체 라이브러리가 빈약(Mantaflow는 Blender/GPL 생태계) |
| **LBM** (Lattice Boltzmann Method) | 격자 위 분포함수(D3Q19 등) 충돌·스트리밍 (`FluidX3D`, `Palabos`, `OpenLB`, `XLB`) | 자유수면(VoF-LBM) 가능하나 단상 내부유동/외부공력에 본래 특화 | 저마하수($\text{Ma} \ll 0.1$)에서 나비에-스토크스 수렴, 국소 연산이라 GPU 대역폭 효율 극대화 | 강체 이동 시 격자 재복셀화(bounce-back / IBM) 필요; 6-DOF 다관절 강체 결합은 별도 구현 부담 | 균일 3D 격자 $N_x N_y N_z$ 전체 할당 → 넓은 수역에서 VRAM/RAM 급증 | **하 (S3 1차 제외)** — 대표 고속 엔진(FluidX3D)이 비상업 라이선스; 자유수면+강체 6-DOF 결합 진입 장벽 높음 |

**요약:** S3 유체 연구 층의 핵심 수요(자유수면 비산 + 댐 붕괴 + 강체-유체 상호작용 + Kinetra의 제한된 하드웨어)에는 **비압축성 SPH(DFSPH)**가 1차 기법으로 가장 균형이 좋고, 모래·눈·파쇄 혼합 장면에 **MPM**을 보조 기법으로 두는 조합이 합리적이다 `[제안]`.

---

## 4. 오프라인 유체 엔진 6종 비교

모든 라이선스·기능·플랫폼 정보는 2026-12-08 기준 공식 저장소 및 문서에서 확인했다(`인용`).

### 4.1 라이선스 및 V5 경계 비교

> **주의 `[확인 필요]`:** 아래 표는 공식 저장소 `LICENSE` 원문과 문서에 근거한 기술 검토이며 법률 자문이 아니다. 상업 제품 배포 전 전이 의존성(PyTorch, CUDA 런타임, 컴파일러 런타임 등)을 포함한 법무 감사가 필요하다.

| 엔진 / 도구 | 기법 | 공식 라이선스 (SPDX / 원문) | 상업·SaaS 사용 | Kinetra 연동 허용 경계 | 라이선스·배포 핵심 주의점 | 출처 (`인용`, 2026-12-08 확인) |
|---|---|---|---|---|---|---|
| **Genesis World** (`genesis-world`, PyPI 1.5.0 확인) | **SPH(DFSPH)**, **MPM**, PBD, FEM, 강체 | **Apache-2.0** (표면 복원 내장 `splashsurf`는 MIT) | **가능** | Python 선택 의존성(별도 오프라인 워커/서브프로세스 격리 권장) | ① 선택 확장 `pyuipc`(IPC coupler)·`gs-nyx`·USD 등 외부 플러그인은 개별 라이선스 확인 필요 `[확인 필요]`. ② PyTorch(BSD-3) + Quadrants JIT 컴파일러 전이 의존성 큼 | `https://github.com/Genesis-Embodied-AI/genesis-world/blob/main/LICENSE`, `https://pypi.org/project/genesis-world` |
| **SPlisHSPlasH** (v2.19.0 확인) | **SPH** (WCSPH, PCISPH, PBF, IISPH, DFSPH, PF) | **MIT** | **가능** | Python 바인딩(`pySPlisHSPlasH`) 또는 CLI(`splash`) 외부 프로세스 | `extern/` 번들 의존성(Eigen MPL-2.0, PositionBasedDynamics MIT, Discregrid MIT 등) 개별 감사 필요 `[확인 필요]`. Python 3.12 프리빌트 휠 미제공(PyPI는 3.6~3.10) | `https://github.com/InteractiveComputerGraphics/SPlisHSPlasH/blob/master/LICENSE`, `.../README.md` |
| **splashsurf** (v0.14.2 확인) | SPH 입자 → 3D 표면 메시 복원 (Marching Cubes) | **MIT** | **가능** | CLI 바이너리 또는 Rust/Python 라이브러리 | 솔버가 아닌 **후처리 표면 복원기**. SPlisHSPlasH·DualSPHysics·Genesis 어느 쪽과도 결합 가능 | `https://github.com/InteractiveComputerGraphics/splashsurf/blob/main/LICENSE`, `https://crates.io/crates/splashsurf` |
| **DualSPHysics** (v5.4 / v6.0 예정) | **WCSPH** ($\delta$-SPH, mDBC) + Chrono 2방향 FSI | 핵심 솔버 **LGPL-2.1** (`DSPHChronoLib` LGPL/BSD 연동) | 조건부 가능 | **외부 프로세스 격리만 허용** (동적/정적 링크 금지) | **중요 장애물:** 케이스 전처리기 **`GenCase`** 및 일부 후처리 도구가 **소스 미공개 프리컴파일 바이너리**로 웹 폼 등록 배포됨 → 자동화·재배포·V5 출처 투명성 확인 필수 `[확인 필요]` | `https://github.com/DualSPHysics/DualSPHysics/blob/master/LICENSE`, `.../README.md`, `https://dual.sphysics.org/downloads` |
| **Taichi Lang** (`taichi`, PyPI 1.7.4 확인) | 범용 병렬 JIT 언어 (MPM/SPH/FLIP **직접 구현**) | **Apache-2.0** | **가능** | Python 패키지 직접 의존 가능 | 물리 솔버가 아님(예제 코드 수준). 공식 README가 Python 3.6~3.10 명시 → Python 3.12+/macOS Metal 실동작·장기 유지보수 상태 검증 필요 `[확인 필요]` | `https://github.com/taichi-dev/taichi/blob/master/LICENSE`, `https://pypi.org/project/taichi` |
| **OpenFOAM** (OpenCFD / Foundation) | FVM 2상 CFD (`interFoam` / `interIsoFoam` + `sixDoFRigidBodyMotion`) | **GPL-3.0-or-later** | 내부/외부 실행만 (강한 카피레프트) | **계획 15.2절·#285·#305에 의해 제품 편입 배제** | 완전 CFD는 범위 밖. GPL-3.0이라 링크 금지, 메시/솔버 자동화 비용 과다 | `https://gitlab.com/openfoam/core/openfoam/-/blob/master/LICENSE.md`, `https://openfoam.org/licence/enforcing-gpl` |
| **FluidX3D** (v3.9 확인) | **LBM** (OpenCL, VoF 자유수면) | **비상업 독자 라이선스** ("Free for non-commercial use") | **불가** (상업 별도 계약) | **채택 금지 (V5 부적합)** | 계획 15.2절·#285 명시 제외 대상. 참고용 LBM 대안(OpenLB GPL-2.0, Palabos AGPL-3.0, XLB Apache-2.0)도 자유수면+강체 6-DOF FSI 성숙도 부족 `[추정]` | `https://github.com/ProjectPhysX/FluidX3D`, `https://fluidx3d.com/` |

### 4.2 기술·플랫폼·결합 역량 비교

| 기준 | Genesis World | SPlisHSPlasH + splashsurf | DualSPHysics | Taichi Lang (자체 구현) | OpenFOAM (배제 대조군) |
|---|---|---|---|---|---|
| **지원 유체 기법** | DFSPH, MPM Liquid, PBD Liquid (단일 씬 혼합) | WCSPH, PCISPH, PBF, IISPH, DFSPH, PF | WCSPH ($\delta$-SPH, 다상/파랑 조파기) | 사용자가 직접 작성 (MPM/SPH/FLIP/LBM) | FVM VoF (`interFoam`/`interIsoFoam`) |
| **Python 3.12 통합** | **네이티브** (`>=3.12,<3.15`, PyPI `pip install genesis-world`) | 공식 PyPI 휠 3.6~3.10 한정 → **3.12 소스 빌드 또는 CLI 격리** `[확인 필요]` | CLI 실행 (`DualSPHysics5.4_linux64` + XML/BI4 파일 I/O) | PyPI 휠 Python 버전 지원 확인 필요 `[확인 필요]` | CLI 실행 (OpenFOAM 케이스 디렉터리 I/O) |
| **Linux x86_64 CPU (GPU 없음, `tacticall-rt05`)** | **지원** (`gs.cpu`, 속도 `[확인 필요]`) | **강함** (C++ OpenMP + AVX 벡터화) | **지원** (`Makefile_cpu` OpenMP) | **지원** (`ti.cpu` LLVM JIT) | **지원** (MPI 멀티코어) |
| **Linux NVIDIA CUDA GPU** | **최적** (`gs.cuda`) | 이웃 탐색 GPU(`cuNSearch`), 코어 CPU/하이브리드 | **최적** (CUDA 12.x 네이티브) | **지원** (`ti.cuda`) | CPU MPI 중심 (공식 GPU 제한적) |
| **macOS Apple Silicon (M2 Pro 개발 머신)** | **공식 지원** (`gs.metal` float32 / `gs.cpu`, `인용`) | CMake 빌드 지원(CPU OpenMP/clang, Metal GPU 없음 `[확인 필요]`) | **약함** (CUDA 불가; CPU 비공식 빌드, `GenCase` macOS 제약 `[확인 필요]`) | Metal/CPU 지원 (최신 macOS·Py3.12 안정성 `[확인 필요]`) | Docker/Linux VM 권장 (macOS 네이티브 유지보수 약함) |
| **내장 강체-유체 결합** | 내장 강체↔SPH/MPM 2방향 (`LegacyCoupler`: 임펄스 기반 `coup_softness/restitution/friction`) | 정적/동적 강체 2방향 (Akinci 2012 / Bender 2019 + PositionBasedDynamics) | **매우 강함** (단일 강체 내장 + Project Chrono 6-DOF 다물체·관절·접촉 2방향) | 직접 구현 필요 (매우 높음) | 6-DOF 강체 + 동적 메시(`overset`/`sixDoFRigidBodyMotion`), 설정 난이도 최상 |
| **표면 메시/시각화 출력** | `splashsurf` / `levelset` 내장, 헤드리스 렌더 | VTK / Partio 출력 → `splashsurf` CLI로 glTF/OBJ/PLY 변환 | VTK / IsoSurface 도구 | 수동 VTK/PLY 내보내기 + `splashsurf` | VTK / ParaView |
| **재현성 / 결정론** | `seed` + `use_deterministic_algorithms=True` (`gs.cpu`에서 비트 일치 지향; GPU는 부분 지원, `인용`) | CPU 고정 스레드에서 높은 재현성 (OpenMP 리덕션 순서 주의 `[확인 필요]`) | CPU/GPU 부동소수점 비결합성으로 비트 일치는 제한적 `[확인 필요]` | Atomic add로 GPU 비결정론 (CPU 단일 스레드만 결정론) | 병렬 분해 수 변경 시 미세 차이 |
| **설치 디스크 점유 `[추정]`** | **큼** (PyTorch + genesis-world + 컴파일 캐시: CPU 약 1~2 GiB, CUDA 약 5~8 GiB `[추정]`) | **작음** (C++ 빌드 + `splashsurf`: 약 0.3~0.8 GiB `[추정]`) | **중간** (패키지 + CUDA 툴킷 별도: 약 0.5~1.5 GiB `[추정]`) | **중간** (LLVM 포함 휠 + 캐시: 약 0.5~1.5 GiB `[추정]`) | **큼** (컨테이너/패키지 2~5 GiB `[추정]`) |
| **1~2인 팀 유지보수 비용** | 낮음~중간 (API 변동성 주의 — 1.x 급성장 중 `[확인 필요]`) | 낮음 (안정적 C++ CLI, 씬 JSON 단순) | 중간 (`GenCase` 비공개 바이너리 + XML 생성기 작성 필요) | **매우 높음** (솔버·경계·안정화 자체 개발) | **매우 높음** (CFD 전문 메시/수렴 튜닝 필수) |

---

## 5. MuJoCo 강체 — 오프라인 유체 결합 경계 설계 [제안]

Kinetra의 불변 결정(`docs/decisions/engine.md` 2절)은 **Project JSON이 유일한 원본**이고, **판정은 코어의 MuJoCo 네이티브 4.0.0만 낸다**는 것이다. 오프라인 유체 엔진을 도입할 때 가장 중요한 아키텍처 결정은 **"MuJoCo 강체와 입자 유체를 어떻게 결합하는가"**다.

### 5.1 결합 모드 3단계 비교

| 모드 | 정의 및 데이터 흐름 | 장점 | 한계·위험 | 권장 단계 `[제안]` |
|---|---|---|---|---|
| **M1. 단방향 결합 (One-way: MuJoCo → 유체)** | ① MuJoCo 4.0.0이 기존 저비용 층(부력·항력·부가질량) 또는 건조 물리로 강체 궤적 $q(t), \dot{q}(t)$를 먼저 실행·저장. ② 오프라인 유체 엔진이 해당 강체를 **운동학적 경계(kinematic body)**로 재생하며 물보라·파도·비산을 생성. | ① MuJoCo 궤적 해시와 판정 계약을 100% 보존. ② 시간 간격 불일치·수치 발산 위험이 없음. ③ 구현 단순(포즈 스트림 → 유체 엔진). | 유체가 강체를 미는 반작용(파도 충격으로 차가 밀림, 댐 붕괴수가 상자를 떠밀음)을 표현할 수 없음. "유체가 주인공인 만화 장면"의 절반만 해결. | **FL-06 1차(필수 기반)** — 수면 진입·비산·시각 검증 우선 확보 |
| **M2. 오프라인 엔진 내부 양방향 결합 (Self-contained 2-way inside Fluid Runner)** | Project JSON(부품 형상 프록시, 질량·COM·관성, 관절, 중력 `data/bodies`, 액체 밀도·점도 `data/liquids`, 수역 `WaterBody`)을 **유체 엔진의 네이티브 씬(예: Genesis Rigid + DFSPH/MPM)**으로 직접 컴파일해 단일 루프 안에서 양방향 강체-유체 결합 실행. | ① 서브스텝 동기화·안정성이 엔진 내부 coupler(`LegacyCoupler` 등)로 보장됨. ② Python IPC/강성 발산 병목 없음. ③ 댐 붕괴 충돌·파랑 부유체 응답 등 실제 2방향 FSI 가능. | ① **강체 솔버가 MuJoCo가 아니라 Genesis Rigid(또는 PBD/Chrono)**이므로, MuJoCo의 접촉·관절·파단(`X-04b`/`CB-05`)과 결과가 갈림. ② 따라서 결과는 절대 L2 판정이 될 수 없고 **`R-FL` 연구 실행으로 엄격히 격리**해야 함. | **FL-06 2차 / FL-08 주력 대상** — 양방향 FSI 대조 1건 수행 |
| **M3. 코-시뮬레이션 양방향 결합 (Co-simulation: MuJoCo ↔ 외부 SPH 매 스텝 렌치 교환)** | 매 커플링 스텝 $\Delta t_c$마다 MuJoCo가 강체 포즈·속도를 SPH로 보내고, SPH가 경계 입자 압력/점성 적분 렌치 $(F_f, \tau_f)$를 돌려주어 MuJoCo `mj_step1` → `xfrc_applied` → `mj_step2`에 주입. | MuJoCo의 관절·액추에이터·제어 스케줄·결합 파단을 그대로 유지하면서 입자 유체 힘을 받을 수 있음. | **심각한 수치 안정성 함정:** FL-01(`mujoco-water.md` 5절)에서 이미 증명했듯, **명시적 지연 유체력(explicit staggered coupling)은 가벼운 부유체($m_a/m \ge 1$, 밀도비 ≤ 0.5)에서 무조건 발산**한다(부가질량 불안정성, added-mass instability). 안정화하려면 내부 반복(sub-iteration / Aitken relaxation) 또는 암묵적 부가질량 행렬 전달이 필요해 구현·계산 비용이 폭증한다 `[추정]`. | **S3 범위 밖 (보류)** — FL-08에서 M2의 한계가 입증되고 실제 수요가 확인될 때만 별도 연구 이슈로 재검토 |

### 5.2 권고 파이프라인 경계 (`FL-06` 아키텍처 초안) [제안]

```text
[Project JSON (원본)] + [data/bodies/*.json (g)] + [data/liquids/*.json (ρ, μ)]
   │
   ├─► (경로 A: 기존 권위 판정 경로 — 변경 없음)
   │      MuJoCo 4.0.0 네이티브 + 저비용 유체층(FL-03a~d) → L0/L1/L2 판정 + 궤적 해시
   │
   └─► (경로 B: 오프라인 유체 연구 실행기 — 별도 프로세스 + resource_guard --profile heavy)
          │
          ├─ 입력 번역기 (packages/engine/src/kinetra_engine/fluid_offline/adapter.py [제안])
          │    • 행성 중력 g는 반드시 load_body(planet)에서 읽음 (리터럴 금지)
          │    • 액체 ρ, μ는 load_liquid(liquid_id) 또는 사용자 선언값에서 읽음 (리터럴 금지)
          │    • 화성·달 수역이면 "사용자 선언" 플래그 그대로 승계 (FL-02c)
          │    • 강체 충돌 프록시 + 질량/관성 + (M1 시) MuJoCo 궤적 포즈 테이블
          │
          ├─ 격리 워커 실행 (subprocess, 전용 가상환경 또는 optional extra `[fluid-offline]`)
          │    • 시작 전 resource_guard.py --profile heavy 통과 필수 (차단 시 코드 2 즉시 종료)
          │    • 1차 후보: Genesis World (DFSPH / MPM) — 실패 시 2차: SPlisHSPlasH CLI
          │    • 출력: 입자 포즈 시퀀스(또는 splashsurf 재구성 표면 메시), 강체 6-DOF 궤적,
          │            유체 경계력 시계열, 런타임·메모리·해상도·수렴 메타데이터 JSON
          │
          └─ 결과 패키저 & 정직 라벨러 (FL-07 연계)
               • 등급 고정: "연구 실행(유체): 판정이 아닙니다" (grade = "R-FL", is_verdict = False)
               • L2 Verdict / p_success 스키마에 유입 불가 (구조적 타입 분리)
               • 재생 포맷: Halo/클라이언트 리플레이용 경량 메시/입자 캐시 + 메타 카드
```

**핵심 경계 규칙:**
1. **의존성 격리:** 코어(`kinetra_core`)와 기본 엔진(`kinetra_engine`) 설치에는 PyTorch·Genesis·SPH 바이너리를 절대 포함하지 않는다. 오프라인 유체 워커는 선택 설치(별도 venv 또는 optional extra) + 서브프로세스 파일 경계(JSON/NPZ/VTK/glTF)로 호출해 기본 CI·웹 어댑터·MuJoCo 결정론을 오염시키지 않는다.
2. **상수 주입 계약(V5):** 유체 엔진 기본값(예: Genesis의 `rho=1000`, `gravity=(0, 0, -9.81)`)을 그대로 두지 않고, 반드시 `load_body(planet)`와 `load_liquid(liquid_id)`에서 읽은 값과 출처 배지를 명시적으로 주입·기록한다.

---

## 6. 별도 연구 증거 등급 정의 (`T-06` DoD 1 / `FL-07` 연계) [제안]

이슈 #260(DoD 1: "별도 증거 등급을 정의한다")과 `docs/plan/studio-plan.md` 4.5절·15.2절, 이슈 #306(`FL-07`)을 정합시켜, 기존 **L0 / L1 / L2 / L3** 판정 사다리와 **분리된 연구 트랙 `R-FL`**을 정의한다.

### 6.1 기존 증거 단계와의 관계

| 트랙 | 코드 | 화면 표시 문구 | 근거 | `p_success` / 판정 카드 편입 |
|---|---|---|---|---|
| 판정 사다리 | **L0** | 해석 계산 / 정역학·필요조건 경고 (`is_verdict=False`) | `hydrostatics.py`, `manga_necessary.py` | 불가 |
| 판정 사다리 | **L1** | `"1회 실행. 판정이 아닙니다"` | MuJoCo 네이티브 명목 1회 | 불가 |
| 판정 사다리 | **L2** | `FEASIBLE_FOUND` (+ `p_success`·95% CI) / `INFEASIBLE_NECESSARY_CONDITION` / `NOT_FOUND_IN_BUDGET` | MuJoCo 네이티브 탐색 + 몬테카를로 | **유일한 판정 등급** |
| 판정 사다리 | **L3** | `"실물 검증 없음"` (현재 0건) | 실물 계측 보정(S5) | L2 보정 |
| **유체 연구 트랙 (신규 `[제안]`)** | **`R-FL-0`** | **`"연구 실행(유체 · 미검증 해상도): 판정이 아닙니다"`** | 오프라인 입자·격자 유체 **단일 해상도 1회** 실행 (수렴 미확인) | **금지** (`is_verdict=False`, `verdict=None`) |
| **유체 연구 트랙 (신규 `[제안]`)** | **`R-FL-1`** | **`"연구 실행(유체 · 해상도 수렴 확인): 판정이 아닙니다"`** | **해상도 2단계**($\Delta x$, $\Delta x / 2$ 또는 입자 반경 $r$, $r/1.5\text{--}2$) 실행으로 관심 물리량(충격압·흘수·선단 위치 등)의 상대 변화량이 기록되고 명시 임계 이내 | **금지** (단, 연구 비교 수치 인용 가능; L2 승격 불가) |
| **유체 연구 트랙 (신규 `[제안]`)** | **`R-FL-2`** | **`"연구 실행(유체 · 공개 사례 대조 완료): 판정이 아닙니다"`** | `R-FL-1` 충족 + 동일 솔버·설정의 **출처 있는 공개 실험/해석해 벤치마크 1건 이상** 대조 오차 기록(`FL-08`) + 재현 시드·플랫폼 태그 기록 | **기본 금지** (`studio-plan.md` 15.2절: 등급 상향은 창업자 승인 및 별도 계획 변경 `type:plan-change` 없이는 L2 편입 불가) |

### 6.2 `R-FL` 결과 카드 필수 메타데이터 계약 (`FL-07` 입력 사양) [제안]

오프라인 유체 실행기의 모든 출력 JSON과 UI 카드는 아래 필드를 **누락 없이** 포함해야 한다(하나라도 빠지면 스키마 검증 실패):

1. `grade`: `"R-FL-0" | "R-FL-1" | "R-FL-2"` (L0~L3 값 불가).
2. `is_verdict`: `False` (리터럴 고정), `p_success`: 필드 자체가 없음(또는 `None` 강제).
3. `banner_ko`: `"연구 실행(유체): 판정이 아닙니다"` (계획 15.2절·#306 원문 그대로).
4. `engine`: 엔진명, 버전, 솔버 기법(`DFSPH` / `MPM` / `WCSPH`), 결합 모드(`one_way_kinematic` / `two_way_internal`).
5. `discretization`: 입자 반경/간격 $\Delta x$ [m], 총 유체 입자 수 $N_p$, 배경 격자 해상도(MPM 시), 시간 간격 $\Delta t$ [s], 서브스텝 수, 시뮬레이션 총 물리 시간 $T$ [s].
6. `convergence`: `checked: bool`, `resolutions: [...]`, 관심 지표의 해상도 간 상대 차이 [%]. 미확인 시 `"해상도 수렴 미확인"` 문구 필수.
7. `run_count`: 실행 횟수(예: `1`, 몬테카를로 아님 명시) 및 `seed`, `precision` (`float32` / `float64`), `platform_tag`(`docs/decisions/engine.md` 5.4절 H1에 GPU/백엔드·드라이버 추가).
8. `fluid_properties`: 사용된 `liquid_id`, $\rho$, $\mu$, $g$ 및 각 값의 V5 배지(`cite` / `declared` / `estimate` / `default`). 화성·달 선언 액체면 FL-02c 경고 문구 자동 포함.
9. `benchmark_reference`: 해당 솔버 구성의 최근 `FL-08` 공개 사례 대조 오차 요약 링크(없으면 `"공개 사례 대조 없음"`).
10. `out_of_scope`: `"완전 CFD 아님 · 난류 경계층/공동/조파저항/실물 검증 미포함"`.

---

## 7. 하드웨어 요구 및 계산·메모리 예산 (`[추정]` / `[확인 필요]`)

`docs/process/dev-resources.md`(P0-09) 및 현재 확인된 머신 사양 기준의 사전 예산 분석이다. **실측 전이므로 모든 실행 시간·RAM 수치는 `[추정]`**이며, `FL-06a`에서 `resource_guard.py --profile heavy -- ...` 표로 실측 대체한다.

### 7.1 대상 머신 하드웨어 현황

| 머신 | 확인된 사양 | 유체 백엔드 가용성 | 핵심 자원 병목 |
|---|---|---|---|
| **개발 머신 (macOS)** | Apple M2 Pro, 논리 10코어, 32 GiB 통합 메모리, SSD 여유 10~25 GiB, 스왑 상시 90%+ (`dev-resources.md`·`engine.md` 인용) | Genesis `gs.metal`(float32) 또는 `gs.cpu`; SPlisHSPlasH CPU; DualSPHysics GPU 불가 | **SSD 여유 10 GiB 차단 임계** — PyTorch+Genesis 설치와 입자 캐시 파일 누적 시 가드 차단 위험. Metal 통합 메모리 과다 점유 시 macOS 메모리 압력 `critical` 유발 가능 |
| **원격 Linux 서버 (`tacticall-rt05`)** | Intel Core i7-7700 (4물리/8논리, x86_64), 31 GiB RAM, 스왑 8 GiB, SSD 여유 ~23 GiB, **NVIDIA GPU 없음** (`lscpu`/`free -h`/`nvidia-smi` 실측) | CPU 전용 (`gs.cpu`, SPlisHSPlasH OpenMP/AVX, DualSPHysics CPU) | GPU 부재로 $10^5$ 입자 이상에서 벽시계 시간이 수십 분~수 시간으로 급증할 가능성 `[추정]` |
| **GitHub Actions CI (`ubuntu-latest`)** | 4 vCPU, 16 GiB RAM, GPU 없음, `timeout-minutes: 10~15` | CPU 전용 | **오프라인 유체 실행은 PR 기본 CI에서 제외**하고, 계약/스키마/라벨 단위 테스트 + 초소형 스모크($N_p \le 5{,}000$, $T \le 0.1\text{ s}$)만 선택 편입 `[제안]` |
| **전용 GPU 워커 (선택/향후)** | NVIDIA RTX급 12~24 GiB VRAM, Linux x86_64 (`[확인 필요]`, 현재 미확보) | Genesis `gs.cuda`, DualSPHysics CUDA | 로컬 머신에서 Tier B가 10분 초과하거나 SSD 가드 차단 지속 시 창업자 판단으로 클라우드/전용 GPU 워커 위임(`studio-plan.md` 15.6절) |

### 7.2 입자 규모별 추정 메모리·디스크·시간 예산 `[추정]`

DFSPH / MPM 3D 자유수면 장면(물리 시간 $T = 2.0\text{ s}$, 출력 프레임 30 fps = 60프레임, `float32` 기준):

| 작업 티어 | 대표 장면 | 입자 수 $N_p$ `[추정]` | 솔버 RAM/VRAM `[추정]` | 입자·메시 디스크(60프레임) `[추정]` | CPU(4~8C) 벽시계 `[추정]` | Apple Metal (M2 Pro) `[추정]` | NVIDIA 중급 GPU `[추정]` |
|---|---|---|---|---|---|---|---|
| **Tier 0 (스모크·유닛)** | 소형 2D/3D 수조 붕괴, 경계·어댑터 회귀 | 2k ~ 10k | 0.2 ~ 0.8 GiB | 5 ~ 30 MiB | 10 ~ 90 s | 3 ~ 20 s | 1 ~ 5 s |
| **Tier A (연구 표준 · `FL-06` 목표)** | 3D 댐 붕괴 + 장애물 1개, 또는 강체 1개 입수/부유 | 30k ~ 150k | 1 ~ 4 GiB | 80 ~ 400 MiB (표면 메시 압축 후 20~100 MiB) | 5 ~ 40 min | 1 ~ 10 min | 15 ~ 120 s |
| **Tier B (고해상도 수렴 확인 · `R-FL-1`/`FL-08`)** | Tier A의 $\Delta x / 1.5\text{--}2$ 세밀화 ($3.4\times\text{--}8\times$ 입자) | 200k ~ 800k | 4 ~ 14 GiB | 0.5 ~ 2.5 GiB | **비현실적(수 시간+)** | 10 ~ 60 min | 2 ~ 15 min |
| **Tier C (대형 해양·복합 만화 장면)** | 수십 m 수역 전체 파랑 + 다물체 | 1M+ | 16+ GiB | 3+ GiB | **범위 밖** | 메모리 압력 위험 | 전용 GPU 필요 |

### 7.3 디스크·자원 가드 운영 규칙 (`P0-09` 준수) [제안]

1. **가드 강제:** 모든 오프라인 유체 설치·실행 스크립트는 `tools/dev/resource_guard.py --profile heavy`를 통과해야 시작한다(`docs/process/dev-resources.md` 진입점 표의 `#305 (FL-06)`, `#307 (FL-08)` 항목 구현).
2. **하드 캡(기본 안전 상한 `[기본값]`):** `FL-06` 기본 실행기는 **입자 수 상한 $N_p \le 200{,}000$**, **물리 시간 상한 $T \le 5.0\text{ s}$**, **단일 실행 타임아웃 600 s(CPU) / 300 s(GPU)**, **프레임별 원시 입자 덤프 보존 금지(표면 메시 또는 경량 압축 후 임시 파일 자동 삭제)**를 기본값으로 둔다.
3. **SSD 예산:** `genesis-world` + PyTorch CPU/CUDA 설치가 개발 머신 SSD 여유 10 GiB 선을 침범하면 **설치를 중단하고 이슈에 수치를 기록해 창업자에게 보고**한다(가드 임계 하향 금지; `dev-resources.md` 규칙 3·정리 절차 말미). 이 경우 경량 대안인 **SPlisHSPlasH(C++ CLI) + `splashsurf`**로 전환하거나 원격/클라우드 GPU 머신에서 실행한다.

---

## 8. 공개 검증 벤치마크 및 대조 프로토콜 (`FL-08` 입력)

`FL-08`(#307)의 DoD는 "한 방향·양방향 결합의 지원 범위를 정하고, 해석해나 공개 실험이 있는 사례 1건(출처 필수)과 대조해 오차를 기록한다"다. 또한 `R-FL-2` 등급 진입을 위해 아래 공개 문헌 벤치마크 3종을 후보로 정리한다.

### 8.1 검증 벤치마크 후보 3종

| ID | 벤치마크 사례 | 문헌 출처 (`인용`) | 검증 대상 물리 | 계측 비교 지표 (정량) | 권장 용도 `[제안]` |
|---|---|---|---|---|---|
| **B1** | **2D/3D 직사각형 수주 댐 붕괴 (Dry-bed Dam Break)** | Martin & Moyce (1952), *Phil. Trans. R. Soc. A* 244(882):312–324 | 순수 자유수면 유동, 중력 구동 선단 전파, 수주 높이 감쇠 | 무차원 선단 위치 $Z/a$ vs 무차원 시간 $t\sqrt{g/a}$, 수주 잔여 높이 $H/a$ vs $t\sqrt{g/a}$ | **`FL-06a` 1차 스파이크 필수 검증** (단순 기하, 경계 조건 명확, 입자 수 20k~80k로 빠름) |
| **B2** | **3D 댐 붕괴 + 사각 장애물 충격 (MARIN Dam Break Impact)** | Kleefsman et al. (2005), *J. Comput. Phys.* 206(1):363–393 (SPHERIC Test Case 2) | 3D 자유수면 충돌, 강체 고정 장애물(1방향)에 작용하는 **동압력·충격력 시계열** + 수위계 4개(H1~H4) | 수위계 H1~H4 높이 오차, 압력 센서 P1~P8 피크 압력·도달 시각 오차 | **`FL-08` 1방향 충격 대조 후보** (만화 "파도/물기둥 충격" 장면과 물리 직결) |
| **B3** | **자유 부유 직육면체의 파랑/정수 응답 (Freely Floating Box)** | ① **정수 자유감쇠(해석해/FL-03 대조)**: 직육면체 평형 흘수 $d = (\rho_b/\rho_w) L_z$ + 상하 동요(heave) 감쇠 ② **파랑-부유체 2방향 실험**: Bouscasse et al. (2013), *J. Fluids Struct.* 42:112–129 (SPHERIC Test Case 12) / Ren et al. (2015), *Appl. Ocean Res.* 50:1–12 | **2방향 강체-유체 결합(부력·회전 복원·표류·히브/롤 응답)** | ① 평형 흘수 상대 오차 [%] (FL-03a MuJoCo 저비용 층과 직접 교차 비교) ② 규칙파 아래 부유체 heave/surge/pitch 진폭·위상 오차 | **`FL-08` 2방향 결합 필수 대조 후보** — 1단계로 정수 평형 흘수(해석해) 통과 후, 2단계로 Bouscasse(2013)/Ren(2015) 공개 실험 대조 |

### 8.2 `FL-08` 대조 기록 표 양식 (실측 전 `[확인 필요]`)

`FL-06a`·`FL-08` 실행 시 아래 표를 실측값으로 채우며, **성공/실패 단정이 아니라 측정된 오차 범위와 해상도 민감도를 그대로 공개**한다(V1).

| 사례 | 솔버 · 결합 모드 | 해상도 $\Delta x_1$ / $\Delta x_2$ (입자 수) | 기준값 (출처) | 측정값 ($\Delta x_1$ / $\Delta x_2$) | 상대 오차 [%] | 해상도 간 차이 [%] | 벽시계 / 피크 RAM / 머신 |
|---|---|---|---|---|---|---|---|
| B1 댐 붕괴 선단 $Z/a$ | `[확인 필요]` | `[확인 필요]` | Martin & Moyce (1952) | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` |
| B3-1 정수 부유 흘수 $d$ | `[확인 필요]` | `[확인 필요]` | 아르키메데스 해석해 & FL-03a | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` |
| B2 충격압 또는 B3-2 파랑 부유체 | `[확인 필요]` | `[확인 필요]` | Kleefsman (2005) 또는 Bouscasse (2013) | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` |

---

## 9. `FL-06` 착수 Go / No-Go 기준 및 하위 이슈 분할안 [제안]

### 9.1 Go / No-Go 게이트

**전제 조건(P1~P3)**이 충족되면 `FL-06`의 **1단계 격리 스파이크(`FL-06a`)**에 착수하고, **스파이크 게이트(G1~G5)**를 모두 통과할 때만 `FL-06` 제품 실행기(`FL-06b`~`FL-06c`)와 `FL-07`·`FL-08`로 진입한다.

| ID | 구분 | 기준 | 현재 상태 (2026-12-08) | 미충족 시 대응 (Fallback / No-Go) |
|---|---|---|---|---|
| **P1** | 선행 완료 | `T-06`(#260) 완료, `P0-09`(#284) 자원 가드 동작, `FL-02b`(#289) World `WaterBody` 스키마 머지 | `P0-09` 완료, `T-06` 본 문서, `FL-02b` 열림(#289) | `FL-02b` 머지 전까지 `WaterColumn` 호환 입력으로 스파이크만 선행 가능 |
| **P2** | 단계 우선순위 | S1 Go(`V-05`, #237) 통과 및 S3 만화/유체 연구 착수 승인 | `#237` 열림 (`stage:S1-studio`) | S1/S2 핵심 일정에 방해되지 않도록 S3 진입 시점까지 스파이크 대기 |
| **P3** | 자원 가드 | 대상 실행 머신에서 `resource_guard.py --profile heavy` 통과(SSD 여유 ≥ 10 GiB, 메모리 압력 `critical` 아님) | `tacticall-rt05` SSD 23 GiB 여유(GPU 없음); macOS 개발 머신 변동 | 가드 차단 시 정리 절차 수행; 지속 차단 시 창업자에게 GPU 워커/클라우드 여부 상신 |
| **G1** | 설치·패키징 | 1차 후보(Genesis World)가 선택 격리 환경(Python 3.12)에 설치되고, 코어 기본 의존성(`uv.lock` 기본 그룹)과 충돌 없이 서브프로세스 실행 성공. 설치 후 SSD 여유 ≥ 10 GiB 유지 | **미측정** `[확인 필요]` | Genesis 설치 실패·SSD 초과·macOS Metal 크래시 시 **2차 후보(SPlisHSPlasH CLI + `splashsurf`)로 자동 전환**해 G1~G5 재평가 |
| **G2** | 물리 기초 정확도 | **B1(댐 붕괴)** 선단 전파 곡선이 Martin & Moyce (1952) 대비 **≤ 15% RMSE** `[제안, 잠정]` AND **B3-1(정수 부유 직육면체)** 평형 흘수가 아르키메데스 해석해 대비 **≤ 5%** `[제안, 잠정]` | **미측정** `[확인 필요]` | B3-1 2방향 부유 오차 > 5% 또는 발산 시 **2방향 결합은 No-Go로 보류**하고 M1(단방향 MuJoCo→유체 비산)만 제한 채택 |
| **G3** | 해상도 수렴·재현성 | 동일 시드·동일 머신(CPU) 2회 반복에서 관심 지표 차이 **≤ 0.5%** (가능하면 비트 일치), 해상도 2단계($\Delta x_1$, $\Delta x_2$) 수렴 경향 확인 및 차이 수치 기록 | **미측정** `[확인 필요]` | 미수렴 시 `R-FL-0` 상한으로 고정하고 정량 비교 문구 금지 |
| **G4** | 성능·자원 상한 | Tier A(30k~100k 입자, 2 s 물리)가 `resource_guard --profile heavy` 하에 **벽시계 ≤ 600 s**, **피크 RAM ≤ 12 GiB**, **출력 아티팩트 ≤ 200 MiB** 이내 완료 | **미측정** `[확인 필요]` | CPU에서 600 s 초과 시 ① 입자 상한 축소($\le 30\text{k}$) 또는 ② Apple Metal/전용 CUDA 워커 전용으로 제한. 둘 다 불가면 **로컬 실행 No-Go** |
| **G5** | 정직성·라이선스(V1·V5) | 모든 출력에 `R-FL` 등급과 `"연구 실행(유체): 판정이 아닙니다"` 문구 강제, `p_success`/L2 경로와 구조적 분리, 중력/액체 밀도 리터럴 0건(`test_bodies.py`·`test_liquids.py` 통과), 전이 의존성 라이선스 원장 기록 | **설계됨** (`FL-07`에서 테스트 단언) | 미충족 시 머지 불가(`done-definition.md`) |

**최종 No-Go 시 대안:** G1~G4가 Genesis와 SPlisHSPlasH 양쪽 모두에서 현재 하드웨어 제약 안에 들어오지 못하면, S3 오프라인 유체 실행기는 **로컬 번들 실행 No-Go**로 결정하고, ① 저비용 MuJoCo 층(FL-03a~d) + `PARTIAL` 모델 밖 안내 카드(T-04)를 유지하되, ② Project JSON의 수역·강체 궤적을 표준 포맷(JSON/glTF/VTK)으로 내보내는 **외부 유체 씬 익스포터**로 범위를 축소해 창업자 승인을 받는다 `[제안]`.

### 9.2 `T-06` 후속(`FL-06`~`FL-08`) 하루(M) 이하 하위 이슈 분할안 [제안]

이슈 #260·#305·#306·#307의 DoD("착수 전에 하루 이하 하위 이슈로 다시 쪼갠다")에 대비한 분할 초안이다. 실제 이슈 등록은 P1~P2 충족 후 S3 착수 시점에 수행한다.

| 제안 ID | 상위 이슈 | 크기 | 제목 | 핵심 DoD 및 검증 방법 (초안) | 의존 |
|---|---|---|---|---|---|
| **FL-06a** | FL-06 (#305) | M | Genesis World(1차) / SPlisHSPlasH(2차) 격리 스파이크 및 G1~G4 실측 | `spikes/fluid-offline/`에서 `resource_guard --profile heavy` 하에 B1(댐 붕괴)·B3-1(정수 부유) 실행, 7·8절 `[확인 필요]` 표 실측 채움, 엔진 최종 확정 | T-06, P0-09, V-05 |
| **FL-06b** | FL-06 (#305) | M | Project JSON 수역·강체 → 오프라인 유체 워커 어댑터 (M1 단방향 + 자원 가드) | `packages/engine/src/kinetra_engine/fluid_offline/` 어댑터·서브프로세스 실행기, `load_body`/`load_liquid` 주입, 가드 미통과 시 종료 코드 2 테스트 | FL-06a, FL-02b |
| **FL-06c** | FL-06 (#305) | M | 표면 메시(`splashsurf`/levelset) 경량 리플레이 캐시 및 재생 연동 | 입자→표면 메시/포즈 캐시 출력, 임시 입자 자동 정리, 디스크 상한 테스트 | FL-06b |
| **FL-07a** | FL-07 (#306) | S | `R-FL-0/1/2` 연구 등급 스키마·카드 라벨·L2 분리 가드 구현 | 6절 메타데이터 스키마 검증, `"연구 실행(유체): 판정이 아닙니다"` 및 `p_success` 금지 단언 테스트 | FL-06b |
| **FL-08a** | FL-08 (#307) | M | 강체-유체 결합(M1/M2) 지원 범위 확정 및 공개 사례 1건(B2 또는 B3-2) 오차 보고서 | 해상도 2단계 수렴 + 문헌 원데이터 대조 오차 표·재현 명령·시드·자원 기록 제출 | FL-06a, FL-06b |

---

## 10. 참고 출처 및 접근 기록 (V5)

모든 외부 라이선스·문서·문헌 출처는 2026-12-08 기준 공식 페이지·저장소에서 확인했다(`인용`).

1. **Genesis World:**
   - 저장소 및 Apache-2.0 라이선스: `https://github.com/Genesis-Embodied-AI/genesis-world`, `https://raw.githubusercontent.com/Genesis-Embodied-AI/genesis-world/main/LICENSE` (accessed 2026-12-08).
   - PyPI 배포판(`genesis-world` 1.5.0): `https://pypi.org/project/genesis-world` (accessed 2026-12-08).
   - 공식 문서(솔버, 결합, 설치/플랫폼, 초기화/재현성):
     - `https://genesis-world.readthedocs.io/en/latest/user_guide/theory/soft_solvers.html`
     - `https://genesis-world.readthedocs.io/en/latest/user_guide/physics/coupling/index.html`
     - `https://genesis-world.readthedocs.io/en/latest/user_guide/overview/installation.html`
     - `https://genesis-world.readthedocs.io/en/latest/user_guide/configuration/initialization.html` (accessed 2026-12-08).
2. **SPlisHSPlasH & splashsurf:**
   - SPlisHSPlasH 저장소·MIT 라이선스·문서(v2.19.0): `https://github.com/InteractiveComputerGraphics/SPlisHSPlasH`, `https://raw.githubusercontent.com/InteractiveComputerGraphics/SPlisHSPlasH/master/LICENSE`, `https://splishsplash.physics-simulation.org/features` (accessed 2026-12-08).
   - `splashsurf` 저장소·MIT 라이선스·crates.io(v0.14.2): `https://github.com/InteractiveComputerGraphics/splashsurf`, `https://raw.githubusercontent.com/InteractiveComputerGraphics/splashsurf/main/LICENSE`, `https://crates.io/crates/splashsurf` (accessed 2026-12-08).
3. **DualSPHysics & Project Chrono:**
   - DualSPHysics 저장소·LGPL-2.1 라이선스·다운로드/FAQ: `https://github.com/DualSPHysics/DualSPHysics`, `https://raw.githubusercontent.com/DualSPHysics/DualSPHysics/master/LICENSE`, `https://dual.sphysics.org/downloads`, `https://dual.sphysics.org/faq` (accessed 2026-12-08).
   - DSPHChronoLib(2방향 FSI) & Project Chrono(BSD-3-Clause): `https://github.com/DualSPHysics/DSPHChronoLib`, `https://github.com/projectchrono/chrono` (accessed 2026-12-08).
4. **Taichi Lang:**
   - 저장소·Apache-2.0 라이선스·PyPI(1.7.4): `https://github.com/taichi-dev/taichi`, `https://github.com/taichi-dev/taichi/blob/master/LICENSE`, `https://pypi.org/project/taichi` (accessed 2026-12-08).
5. **OpenFOAM & FluidX3D (배제 근거 확인):**
   - OpenFOAM GPL-3.0-or-later: `https://gitlab.com/openfoam/core/openfoam/-/blob/master/LICENSE.md`, `https://openfoam.org/licence/enforcing-gpl` (accessed 2026-12-08).
   - FluidX3D 비상업 라이선스: `https://github.com/ProjectPhysX/FluidX3D`, `https://fluidx3d.com/` (accessed 2026-12-08).
6. **공개 검증 벤치마크 문헌:**
   - Martin, J. C. & Moyce, W. J. (1952), "Part IV. An experimental study of the collapse of liquid columns on a rigid horizontal plane", *Phil. Trans. R. Soc. London A* 244(882), 312–324.
   - Kleefsman, K. M. T., Fekken, G., Veldman, A. E. P., Iwanowski, B., & Buchner, B. (2005), "A Volume-of-Fluid based simulation method for wave impact problems", *Journal of Computational Physics* 206(1), 363–393.
   - Bouscasse, B., Colagrossi, A., Marrone, S., & Antuono, M. (2013), "Nonlinear water wave interaction with floating bodies in SPH", *Journal of Fluids and Structures* 42, 112–129 (SPHERIC Test Case 12: `https://www.spheric-sph.org/tests/test-12`).
   - Ren, B., He, M., Dong, P., & Wen, H. (2015), "Nonlinear simulations of wave-induced motions of a freely floating body using WCSPH method", *Applied Ocean Research* 50, 1–12.
   - Bender, J. & Koschier, D. (2015), "Divergence-Free Smoothed Particle Hydrodynamics", *ACM SIGGRAPH / Eurographics Symposium on Computer Animation (SCA)*.
7. **저장소 내부 근거:**
   - `docs/plan/studio-plan.md` (4.2절 C, 4.5절, 5.3절, 15.2절, 15.6절)
   - `docs/decisions/engine.md` (불변 결정 2절, 플랫폼 태그 5.4절)
   - `docs/research/fluids/mujoco-water.md` (FL-01: MuJoCo 4.0.0 매질·부가질량 발산·힘 경로 계약)
   - `docs/process/dev-resources.md` 및 `tools/dev/resource_guard.py` (P0-09 자원 가드)
   - `packages/engine/src/kinetra_engine/fluid/{buoyancy,water_drag,hydrostatics}.py` (FL-03a/b/d)
   - `packages/core/src/kinetra_core/liquids.py` (FL-02a), `packages/judge/src/kinetra_judge/manga_out_of_model.py` (T-04)
