# FEM 연동 조사 및 결정안 (HW-09, #364)

- 상태: **[제안] (조사·결정 문서, S5 착수 전 사전 조사).** 작성일 2026-12-08.
- 대목표: **G5** — 시뮬에서 된 설계가 실물 키트로 이어지고 실측이 판정을 보정한다 (`docs/plan/studio-plan.md` 15.4절).
- 핵심 가치:
  > **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.
  > **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과 가져온 에셋은 배지로 구분한다.
  - 이 문서가 없으면: HW-03b의 수계산(`"수계산: FEA 필요"`) 다음 단계로 어떤 구조 해석기를 어떤 라이선스 경계와 파이프라인·계산 예산 안에서 연동할지 근거 없이 선택하거나, 카피레프트(GPL/AGPL) 및 상업 제한 라이선스를 무심코 코드에 링크할 위험이 있다.
- 표기 규칙: `docs/plan/studio-plan.md`·`docs/decisions/engine.md`와 같다.
  - **[추정]** 문헌·일반 경험에 기반한 계산이나 미실측 추정치(예: 벽시계 시간, 메모리, 자유도 규모).
  - **[확인 필요]** 아직 이 저장소 머신/CI에서 직접 실행·계측하지 않았거나 구현 전에 법률·실측으로 검증해야 할 사실.
  - **[제안]** 이 문서가 새로 내는 아키텍처·Go/No-Go 기준 및 하위 이슈 분할안.
  - 값 배지: `시뮬` `인용` `기본값` `사용자 선언` `추정`.
- **정직한 범위 고지 (미실측 항목):** 이 문서는 **솔버 라이선스·기능·패키징 조사, 현행 코드(`build123d`·`load_cases.py`·`hand_calc.py`·`material_catalog.json`) 정합성 분석, 파이프라인·계산 예산 설계, Go/No-Go 기준**까지를 담는다. 현재 개발/원격 머신(`tacticall-rt05`)에 `calculix-ccx`·`gmsh`·`Code_Aster`·`Elmer`·`FEniCSx`·`OpenSees`가 설치돼 있지 않으며, **HW-03b 수계산 3건(브래킷·판·볼트군)의 실제 FEM 수치 실행 대조는 수행하지 않았다 [확인 필요].** 수계산 3건의 정확한 L0 기준 수치(코드에서 검증된 값)와 FEM에서 예상되는 차이 원인·대조 프로토콜을 5절에 명시하고, 실제 솔버 실행 대조는 S5 착수 시 격리 스파이크 하위 이슈(`HW-09a`~`HW-09c`)로 넘긴다.

---

## 1. 요약 및 권고안 [제안]

1. **1차 권고 솔버(S5 기준): CalculiX (`ccx`, GPL-2.0) — 반드시 외부 프로세스 격리 실행.**
   - 근거: ① 기계 구조 부품(브래킷·판·볼트)의 3D 선형/비선형 정적 해석, 표면 접촉(`*CONTACT PAIR`, `*TIE`), 네이티브 볼트 예압(`*PRE-TENSION SECTION`)을 모두 지원한다. ② Abaqus 호환 텍스트 입력(`.inp`)과 출력(`.frd`/`.dat`)이라 파일 경계로 프로세스를 깔끔하게 분리할 수 있다(Blender를 외부 프로세스로만 쓰는 계획 5.3절의 원칙과 같다). ③ Linux(`x86_64`, `aarch64`)와 macOS `arm64`(conda-forge, Apple Accelerate 빌드) 양쪽에서 네이티브 실행이 가능하다.
   - 조건: `ccx` 바이너리는 Kinetra 저장소에 정적/동적 링크하거나 벤더링하지 않고, 별도 설치된 실행 파일(또는 격리된 컨테이너 워커)을 파일 I/O(`.inp` → `.frd`/`.dat`)로만 호출한다 [확인 필요: 상업 배포 시 GPL-2.0 경계 법률 검토].
2. **2차 보완 후보(연구·고난도 접촉): Code_Aster (GPL-3.0-only, 외부 프로세스 / Linux 컨테이너) 또는 FEniCSx (`LGPL-3.0-or-later`, 사용자 정의 PDE).**
   - Code_Aster는 비선형 다체 마찰 접촉과 산업 V&V에서 가장 강하지만 macOS `arm64` 네이티브 지원이 약하고 Linux 컨테이너(Singularity/Apptainer·Docker) 의존이 크다.
   - FEniCSx는 LGPL-3.0으로 라이선스 경계가 가장 부드럽지만, 기성 구조 접촉·볼트 예압·쉘/빔 공학 요소가 내장돼 있지 않아 공학 검증 비용이 팀 규모(1~2인)를 넘는다.
3. **비권고(현 시점 탈락):**
   - **OpenSees / OpenSeesPy:** BSD 유사 문구가 말미에 있으나 상단 UC Regents 조항이 **상업적 재배포 및 유료 SaaS를 명시적으로 금지**(별도 상업 라이선스 필요)하며, 주 영역이 토목·지진 골조(1D 프레임/섬유 요소)이지 3D 기계 부품 CAD/STEP 접촉 해석이 아니다.
   - **Elmer FEM:** 코어 `libelmersolver`는 LGPL이지만 `ElmerGrid`와 대부분 물리 모듈이 GPL-2.0+이며, 기계 체결/접촉 설정 난이도가 CalculiX 대비 높다(열-전자기-구조 다물리 연성이 필요해질 때만 재검토).
4. **메싱 도구 라이선스 경계:**
   - **Gmsh**는 `GPL-2.0-or-later`(Netgen·METIS·OCCT·ParaView 예외만 존재, 우리 앱은 예외 밖)이므로 Python `import gmsh`로 직접 링크하지 말고 **CLI 외부 프로세스**(`gmsh -3 ...`)로만 호출하거나, **Netgen (`LGPL-2.1`)** 동적 링크 경로를 대안으로 둔다.
   - **TetGen (`AGPL-3.0-or-later`)**은 네트워크 서비스(SaaS)에서도 소스 공개 의무가 발생하므로 **채택 금지**(상업 라이선스 별도 구매 없이는 배제).
5. **현재 단계(S2) 결정: No-Go(연동 보류) → S5 조건부 Go.**
   - 현재 코드베이스에는 FEM 입력에 필요한 **푸아송 비(`poisson_ratio`)**, **STEP 내보내기(HW-02b)**, **경계조건/접촉면 태깅(B-Rep 면 식별)**이 아직 없다. S2에서는 HW-03b의 `"수계산: FEA 필요"` 라벨을 유지하고, 7절의 전제 조건(P1~P5)이 모두 충족되는 S5에서 하위 이슈(`HW-09a`~`HW-09d`)로 착수한다.

---

## 2. 현행 Kinetra 구조 파이프라인과 간극

코드에서 확인한 현재 파이프라인(커밋 `7de106a` 기준)과 FEM 연동 시 채워야 할 간극이다.

| 단계 | 현재 구현 위치 | 현재 출력·계약 | FEM 연동을 위해 부족한 것 |
|---|---|---|---|
| 형상(B-Rep) | `packages/engine/src/kinetra_engine/parts/kernel.py` (`build123d==0.14.0`, `cadquery-ocp-novtk`) | `build_part_solid(part)` → OCCT `B3DShape` (SI m, `+Z` up). 현재 용도는 부피·질량·관성 적분 | ① STEP 내보내기(HW-02b, 미구현, 단위 mm 규약 예정 → FEM에서 m/mm 단위 변환 주의). ② **B-Rep 면(face) 의미 태그**(고정면·하중면·볼트 구멍면·접촉면)이 `PartDef.shape`와 `SnapPoint`에 없음 |
| 재료 물성 | `packages/core/src/kinetra_core/material.py`, `material_catalog.json` (B-07) | 5종(`al6061-t6`, `steel-a36`, `cfrp-8552-as4-pw`, `ti-6al-4v`, `pom-delrin-150`): `density`, `yield_strength`(기준 혼재: typical vs specified min; CFRP는 파단 강도), `elastic_modulus`, `friction` | ① **푸아송 비($\nu$) 필드 없음**(`Material`이 `extra="forbid"`). 선형 탄성 3D FEM의 필수 입력. ② **CFRP 이방성 탄성 행렬($E_1, E_2, G_{12}, \nu_{12}$) 및 복합재 파손 기준(Tsai-Wu, Hashin 등) 없음**. ③ 소성 경화 곡선($\sigma$-$\varepsilon$) 없음(비선형 해석 시 필요) |
| 하중 케이스 | `packages/engine/src/kinetra_engine/statics/load_cases.py` (HW-03a) | `JointLoadCaseTable`: 모든 결합(바디 트리 `cfrc_int` + 용접부 뉴턴-오일러 역산)의 `axial_force`, `shear_force`, `bending_moment`, `torsion_moment` 피크·분위수(0.50/0.90/0.95/0.99), 세계 좌표계 피크 벡터(`peak_force_world`, `peak_moment_world`), 강체 충격 경고(`RIGID_CONTACT_SHOCK_LABEL`) | ① 채널별 피크(`axial`, `shear`, `bending`, `torsion`)가 서로 다른 틱에서 발생할 수 있는 포락선(envelope) 값 — FEM에 그대로 넣으면 과보수적 조합이거나, 동시 6-DOF 렌치 스냅샷(`(F_x, F_y, F_z, M_x, M_y, M_z)` at `t_k`)을 부품 로컬 좌표계로 변환하는 경로가 필요. ② 강체 충격 스파이크(`solref="0.02 1"`)는 유연체 구조의 실제 동적 응답과 다를 수 있음(HW-03a 경고 그대로 승계) |
| 수계산 검사 | `packages/engine/src/kinetra_engine/statics/hand_calc.py` (HW-03b) | L0 공칭 응력(인장·굽힘·전단·조합 수직·von Mises) — `bracket`, `plate`, `bolt` 3종. 기본 안전계수 `2.0`(`default`), 라벨 `"수계산: FEA 필요"`, 통과 시에도 `"안전하다"` 금지 | 비틀림 모멘트(`torsion_moment_nm`) 미반영, 응력 집중($K_t$: 구멍·필릿·나사골), 볼트 예압·지압·찢어짐, 좌굴, 피로, 용접부, 열응력 모두 범위 밖. FEM이 도입돼도 **등급 표기(`L1/L2` 정적 선형/비선형 FEA)와 "실물 검증 없음" 정직 라벨은 유지**해야 함 |

**중요 발견(재료 스키마):** `packages/core/src/kinetra_core/material.py`의 `Material` 모델에는 `density`, `yield_strength`, `elastic_modulus`, `friction` 4개만 존재하며 `poisson_ratio`가 없다. 선형 등방성 탄성체라도 3D FEM 강성 행렬 $D(E, \nu)$을 구성하려면 $\nu$가 필수이므로, FEM 착수 전에 출처가 기록된 푸아송 비(V5)를 재료 카탈로그에 추가하거나 스키마를 확장해야 한다(임의 상수 `0.3` 하드코딩 금지).

---

## 3. 오픈소스 구조 해석기 5종 비교

모든 라이선스 및 저장소 정보는 2026-12-08 기준 공식 저장소·문서에서 확인했다(`인용`).

### 3.1 기능·언어·생태계 비교

| 솔버 | 개발·유지보수 | 구현 언어 / 인터페이스 | 선형 정적 / 모달 / 좌굴 | 비선형 재료·대변형 | 3D 접촉(마찰·분리) | 볼트 예압 | 비고 (기계 부품 적합성) |
|---|---|---|---|---|---|---|---|
| **CalculiX (`ccx`)** | Guido Dhondt (MTU Aero Engines 개인 프로젝트, 오픈소스) | C / Fortran; Abaqus 호환 `.inp` 텍스트 입력, `.frd`/`.dat` 출력 | **지원** (`*STATIC`, `*FREQUENCY`, `*BUCKLE`) | **지원** (`NLGEOM`, 탄소성 `*PLASTIC`) | **우수** (`*CONTACT PAIR`, surface-to-surface, mortar, penalty, `*TIE`, 쿨롱 마찰) | **네이티브 지원** (`*PRE-TENSION SECTION`) | 기계 부품·조립체 3D FEA에 가장 직접적. FreeCAD FEM·PrePoMax의 표준 백엔드 |
| **Code_Aster** | EDF (프랑스 전력청, 원자력·발전 설비 검증용) | Fortran / C++ / Python (`.comm` 명령 파일, MED 메시) | **지원** (`MECA_STATIQUE`, `CALC_MODES`, `CALC_MODES` 좌굴) | **최상** (`STAT_NON_LINE`, 광범위한 구성방정식) | **최상** (`DEFI_CONTACT`: continuous, discrete, LAC/mortar, 대미끄럼 마찰) | **스크립트 우회** (열수축 `AFFE_VARC` 또는 분할면 `LIAISON_DDL`) | 비선형 접촉 수렴성과 V&V(수천 건 검증 테스트)는 최강이나 프랑스어 키워드·학습곡선·컨테이너 의존이 큼 |
| **Elmer FEM** | CSC (핀란드 IT 과학센터) | Fortran 90 / C++; `.sif` 입력, `ElmerGrid` 변환, MPI 병렬 | **지원** (`StressSolve` / `ElasticSolve`, 고유치) | **지원** (기하·재료 비선형) | **중간** (mortar/Nitsche/penalty, 다체 마찰 설정·수렴 난이도 높음) | **수동** (열수축 또는 변위 점프) | 열·전자기·유체-구조(FSI) 다물리 연성이 강점. 순수 기계 체결 해석에는 CalculiX 대비 번거로움 |
| **FEniCSx (`dolfinx`)** | FEniCS Project (커뮤니티 / 대학 연구진) | C++20 / Python (UFL 약형식, PETSc/MPI) | **직접 약형식 작성** (내장 공학 요소 라이브러리 없음) | **직접 작성** (SNES/Newton) | **미내장** (연구용 `dolfinx_contact` 또는 직접 Nitsche/벌칙항 구현) | **수동** (고유변형률 $\varepsilon_0$ 또는 `dolfinx_mpc`) | PDE 연구·최적화·역문제에 최적. 일반 기계 부품(쉘/빔/접촉/볼트)의 기성 솔버로 쓰면 검증 비용 과다 |
| **OpenSees / OpenSeesPy** | UC Berkeley / PEER (지진공학) | C++ / Tcl / Python (`openseespy`) | **지원** (주로 1D 프레임·트러스·섬유 단면; 3D 솔리드 제한적) | **지원** (이력·콘크리트·강재 골조 비선형) | **제한적** (기계 CAD 3D 표면 접촉용이 아님) | **미지원** (접합부 스프링 모델링) | 토목·건축 내진 해석 특화. STEP 3D 기계 부품 메싱·접촉 워크플로와 맞지 않음 |

### 3.2 라이선스 호환성 및 Kinetra(V5) 경계 분석

> **주의 [확인 필요]:** 아래 표는 공식 라이선스 텍스트에 근거한 기술 검토이며 법률 자문이 아니다. S5 상업 배포 전 법률 검토가 필요하다.

| 구성요소 | 공식 라이선스 (SPDX / 원문) | OSI 오픈소스 | 상업적 내부 사용 | 상업 제품 / SaaS 배포 영향 | Kinetra 연동 시 허용 경계 | 출처 (`인용`, 2026-12-08 확인) |
|---|---|---|---|---|---|---|
| **CalculiX (`ccx`)** | **GPL-2.0-only** (`GPL-2`, 번들 LAPACK 일부 BSD-3-Clause; conda-forge 메타데이터는 `GPL-2.0-or-later`로 표기되나 Debian copyright 감사 및 업스트림은 GPL-2) | 예 | 가능 | **강한 카피레프트.** 링크·임베딩 시 결합 저작물 전체에 GPL-2.0 전파 | **외부 프로세스 격리만 허용** (CLI `ccx` 호출 + `.inp`/`.frd` 파일 교환, Blender와 동일 규칙). 동적/정적 링크 금지 | `https://github.com/dhondtguido/calculix`, `https://www.dhondt.de/`, Debian `calculix-ccx` copyright |
| **Code_Aster** | **GPL-3.0-only** (Salome-Meca 프론트엔드는 LGPL) | 예 | 가능 | **강한 카피레프트(GPLv3).** 링크 시 전체 공개 의무 | **외부 프로세스 / 별도 컨테이너 워커 격리만 허용** (Salome-Meca도 외부 호출로 분리) | `https://gitlab.com/codeaster/src/-/blob/main/LICENSE` |
| **Elmer FEM** | **혼합:** `libelmersolver`·`matc`·`fhutiter`는 **LGPL-2.1**, `ElmerGUI`·`ElmerGrid`·대부분 물리 모듈(`/fem/src/modules/*`)은 **GPL-2.0-or-later** | 예 | 가능 | 기본 구조 모듈 사용 시 사실상 **GPL-2.0+**와 동일 제약 | **외부 프로세스 격리** 권장 (모듈별 라이선스 감사 없이 링크 금지) | `https://github.com/ElmerCSC/elmerfem/blob/devel/LICENSE.md`, `.../license_texts/ElmerLicensePolicy.md` |
| **FEniCSx (`dolfinx`)** | **LGPL-3.0-or-later** | 예 | 가능 | **약한 카피레프트.** 동적 링크·재링크 가능 형태 및 수정본 공개 시 독점/상업 앱·SaaS 허용 | Python 패키지 동적 링크 가능(LGPL 고지·재링크 요건 준수). 단, PETSc·MPI·MUMPS 등 전이 의존성 개별 감사 필요 [확인 필요] | `https://github.com/FEniCS/dolfinx/blob/main/COPYING` |
| **OpenSees / OpenSeesPy** | **UC Regents 독자 라이선스** (하단에 BSD 유사 문구가 있으나 상단에서 비상업/내부 사용만 무상 허용) | **아니오** | 내부 용도만 가능 | **상업 재배포 및 유료 SaaS 금지** (UC Berkeley OTL / OSU 상업 라이선스 별도 계약 필요) | **채택 불가 (V5 부적합)** | `https://opensees.github.io/OpenSeesDocumentation/developer/license.html`, `https://github.com/zhuminjie/OpenSeesPy` |
| **Gmsh** (메셔) | **GPL-2.0-or-later** (Netgen·METIS·OCCT·ParaView 결합 예외만 존재) | 예 | 가능 | 예외는 위 4개 프로젝트에만 적용. `import gmsh`로 직접 링크 시 앱에 GPL 전파 | **외부 CLI 프로세스(`gmsh -3`) 격리만 허용.** Python in-process `import gmsh` 금지 | `https://gmsh.info/LICENSE.txt` |
| **Netgen** (메셔) | **LGPL-2.1-only** | 예 | 가능 | 동적 링크 + LGPL 고지/재링크 요건 준수 시 상업 앱·SaaS 가능 | 동적 링크 또는 외부 프로세스 가능 (STEP 읽기는 OCCT 연동) | `https://github.com/NGSolve/netgen` |
| **TetGen** (메셔) | **AGPL-3.0-or-later** (WIAS 상업 이중 라이선스) | 예 | 내부만 | **네트워크/SaaS 실행 시에도 전체 소스 공개 의무(AGPL)** | **채택 금지** (무상 오픈소스 경로 불가) | `https://wias-berlin.de/software/tetgen/FAQ-license.jsp` |
| **meshio** (변환) | **MIT** | 예 | 가능 | 저작권 고지만 유지 시 자유 | 직접 의존 가능 (`.msh`/`.vol` ↔ `.inp`/`.vtu` 변환) | `https://github.com/nschloe/meshio` |
| **build123d / cadquery-ocp** (기보유) | `build123d`: **Apache-2.0**; `cadquery-ocp`: 래퍼 Apache-2.0 + OCCT **LGPL-2.1 + OCCT Exception 1.0** | 예 | 가능 | **주의 [확인 필요]:** Linux 프리빌트 휠(`cadquery-ocp-novtk`)에 `libjbig`(GPL-2+) 등 이미지 라이브러리가 전이 번들되는 사례 보고됨 | 이미 `packages/engine/pyproject.toml`에 포함됨. S2 HW-02b·S5 배포 전 실제 설치 휠의 `.so` 전이 라이선스 감사 필요 | `https://github.com/gumyr/build123d/blob/dev/LICENSE`, `https://github.com/cadquery/ocp` |

**패키징·플랫폼 지원 (개발 머신 macOS `arm64` + 기준 플랫폼 Linux `x86_64`):**

| 솔버 | Linux `x86_64` (기준 플랫폼 / CI) | macOS `arm64` (개발 머신) | 선형 솔버 백엔드 주의점 |
|---|---|---|---|
| **CalculiX** | Ubuntu `apt` (`calculix-ccx` 2.21 확인됨), `conda-forge` (2.24, `linux-64`/`linux-aarch64`), 멀티솔버 빌드 | `conda-forge` (`osx-arm64`, 2.24) 네이티브; Apple Accelerate 멀티솔버 빌드 존재 | 기본 배포판(Ubuntu `apt`)의 SPOOLES는 대형 3D 모델에서 느림. PaStiX / MUMPS / Apple Accelerate / PARDISO 빌드 여부 확인 필요 [확인 필요] |
| **Code_Aster** | 공식 Singularity/Apptainer(Salome-Meca) · Docker 컨테이너 | **네이티브 바이너리 없음** (Linux VM/OrbStack + Rosetta 또는 ARM64 Linux 소스 빌드 필요) | MUMPS/PETSc 내장, MPI 분산 강력 |
| **Elmer FEM** | Ubuntu PPA, Spack, Docker, CMake+MPI | Homebrew / CMake 소스 빌드 | MUMPS/Hypre/OpenMPI 연동 |
| **FEniCSx** | `conda-forge`, Ubuntu PPA, 공식 멀티아치 Docker (`linux/amd64`, `linux/arm64`) | `conda-forge` (`osx-arm64`) 네이티브 | PETSc/MUMPS 기본 통합 |
| **OpenSees** | Linux 소스/PyPI `openseespy` | `openseespy` 제한적(빌드/아키텍처 의존) | 라이선스 사유로 후보 제외 |

---

## 4. `build123d` + HW-03a 하중 케이스 → STEP/메시 → FEM 파이프라인 설계 [제안]

Kinetra의 불변 결정(`docs/decisions/engine.md` 2절: Project JSON 원본, 코어 MuJoCo 판정 유지)과 GPL 프로세스 격리 원칙을 지키는 데이터 흐름이다.

```text
[Project JSON]
   ├─► (1) 형상 추출: build123d (kernel.py / HW-02b)
   │        └─ PartDef.shape → OCCT B-Rep Solid (SI m → mm 또는 m 고정 규약)
   │        └─ export_policy == "exportable" 필터 필수 (CB-07b / HW-02a; game_only·visual_only 차단)
   │        └─ STEP AP214/AP242 + 면/경계 메타데이터 JSON (snap_point 중심·법선·접촉 반경)
   │
   ├─► (2) 하중 추출: HW-03a (load_cases.py)
   │        └─ JointLoadCaseTable (또는 6-DOF 동시 스냅샷 렌치: F_local, M_local [N, N·m])
   │        └─ 강체 충격 플래그(RIGID_CONTACT_SHOCK_LABEL) 그대로 FEM 결과에 전파
   │
   ├─► (3) 외부 프로세스 1 — 메셔 (Gmsh CLI [GPL 격리] 또는 Netgen [LGPL])
   │        └─ STEP + 메시 크기 파라미터 → 2차 사면체(C3D10 / TET10) 메시(.msh/.vol)
   │        └─ 1차 사면체(C3D4 / TET4)는 굽힘 전단잠김(shear locking)으로 응력을 크게 과소평가하므로 금지
   │        └─ 스냅 포인트 좌표·법선 기반 Node Set / Surface Set 자동 태깅
   │
   ├─► (4) 전처리 어댑터 (Python, Kinetra 내부, 순수 텍스트 생성 — 솔버 미링크)
   │        └─ meshio(MIT)로 메시 읽기 + Material(E, ν, ρ, Sy) + 경계조건/하중 조합
   │        └─ 스냅 하중: *COUPLING (DISTRIBUTING) + Reference Node에 6-DOF 렌치 부여
   │           (단일 절점 집중하중은 응력 특이점 유발 → 금지)
   │        └─ CalculiX `.inp` 덱 생성 (결정론적 정렬·시드/옵션 기록)
   │
   ├─► (5) 외부 프로세스 2 — 솔버 (`ccx` CLI, resource_guard 하 실행)
   │        └─ `ccx -i job` (OMP_NUM_THREADS 고정, 타임아웃·메모리 상한 적용)
   │        └─ 출력: `.frd` (절점 변위·응력 텐서), `.dat` (반력 평형 검증), `.sta` (수렴 로그)
   │
   └─► (6) 후처리·검증·정직 라벨러 (Python, Kinetra 내부)
            └─ 반력 합계 vs 입력 하중 평형 검사 (오차 > 1%면 결과 무효 처리)
            └─ 메시 수렴 점검(2단계 격자 h, h/2 비교 또는 특이점 영역 마스킹)
            └─ 출력 JSON: 등급 L1(선형 정적 FEA) / L2(접촉·비선형 FEA) 표기
            └─ 필수 라벨: "FEA 근사(경계조건·강체 하중 가정); 실물 시험·인증 아님",
               강도 기준(typical vs min), 강체 충격 경고(해당 시)
```

### 파이프라인의 핵심 기술 리스크 5가지

1. **단위 불일치(m vs mm):** `kernel.py`와 `load_cases.py`는 SI(`m`, `N`, `Pa`, `kg/m³`)이나, HW-02b의 STEP 내보내기는 CAD 관행상 `mm`을 예정한다(`issues.yaml` HW-02b). `mm` STEP을 그대로 넘길 경우 일관 단위계(`mm`, `N`, `MPa`, `tonne/mm³`)로 통일하거나, FEM 전용 STEP은 SI `m`으로 내보내고 헤더에 단위를 명시해 자동 검증해야 한다.
2. **B-Rep 면 식별(경계조건/하중면 자동 매핑):** 현재 `SnapPoint`는 점(위치+자세)뿐이지 "어떤 B-Rep 면에 볼트/브래킷이 닿는지" 면적이 없다. 점 하중을 주면 FEM 응력이 발산(특이점)하므로, 스냅 포인트에 **체결 패드 면적/반경(또는 구멍 지름)**을 연결해 `DISTRIBUTING COUPLING`으로 하중을 분산해야 한다.
3. **강체 하중(HW-03a)과의 물리적 괴리:** `load_cases.py`는 MuJoCo 강체 모델(`solref="0.02 1"`)에서 추출한 내력이다. 강체 충격 피크는 유연체의 실제 충격보다 과대일 수 있고, 반대로 부정정(과구속) 구조의 하중 분배는 강성비에 따라 달라진다. 따라서 HW-03a의 `RIGID_CONTACT_SHOCK_LABEL`은 FEM 결과에도 삭제 없이 승계한다.
4. **CFRP 등 이방성/취성 재료:** `hand_calc.py`가 이미 CFRP에 전단 항복(`0.577 * Sy`)과 연성 von Mises를 금지하듯, FEM에서도 CFRP를 등방성 von Mises로 평가하면 안 된다. S5 초기 FEM 범위는 **등방성 금속/고분자(`al6061-t6`, `steel-a36`, `ti-6al-4v`, `pom-delrin-150`)로 제한**하고, CFRP는 명시적 거부(`FemUnsupportedMaterialError`) 처리한다 [제안].
5. **결정론과 플랫폼 태그:** `docs/decisions/engine.md` 5.4절의 H1 규칙과 같이, 솔버 버전·선형 솔버 백엔드(SPOOLES/PaStiX/MUMPS/Accelerate)·스레드 수·메셔 버전이 달라지면 메시와 절점 응력이 미세하게 변할 수 있다 [확인 필요]. FEM 결과에도 플랫폼 태그·메셔/솔버 버전·요소 수·자유도(DOF)를 기록한다.

---

## 5. HW-03b 수계산 3건 기준선 및 FEM 대조 설계

이슈 #364의 DoD는 "수계산 3건을 해석 결과와 대조해 차이를 기록한다"를 요구한다. **현재 원격 머신에 FEM 솔버가 미설치 상태이므로 실제 FEM 실행 수치는 비워 두고 `[확인 필요]`로 정직하게 표기한다.** 아래 표는 `packages/engine/tests/test_hand_calc.py`에서 코드로 검증된 3건의 L0 수계산 기준값(`시뮬`/계산)과, S5 스파이크(`HW-09a`)에서 실행할 FEM 모델 사양 및 예상 차이 요인이다.

### 5.1 수계산 3건 L0 기준선 (`hand_calc.py` / `test_hand_calc.py`, `SF = 2.0` 기본값)

| # | 사례 (재료 · 강도 기준) | 기하 치수 (`m`) | 입력 하중 (`N`, `N·m`) | L0 수계산 결과 (`hand_calc.py`) | L0 판정 (`hand_calc.py`) | FEM 모델링 핵심 및 예상 차이 요인 (`[추정]`/`[확인 필요]`) |
|---|---|---|---|---|---|---|
| **C1** | **캔틸레버 브래킷** (`al6061-t6`, $S_y=276\text{ MPa}$ typical, $E=68.95\text{ GPa}$, $\nu\approx 0.33$ [확인 필요]) | 폭 $b=0.040$, 두께 $t=0.008$, 레버암 $L=0.050$ | $F_\text{axial}=1200$, $F_\text{shear}=800$, $M_\text{bend}=15$ ($M_\text{eff}=55$) | $\sigma_t=3.75$, $\sigma_b=128.91$, $\tau=3.75$, $\sigma_\text{vm}=132.82\text{ MPa}$ ($\sigma_\text{allow}=138.0\text{ MPa}$) | `within_allowable` (이용률 96.2%) | ① 고정단(clamped root) **푸아송 구속(antielastic restraint)** 및 모서리 특이점으로 루트부 FEM 피크 응력이 공칭식보다 높게 나옴. ② 스팬 중앙~루트 $1t$ 이상 떨어진 단면(Saint-Venant 영역)에서는 공칭 굽힘식과 수 % 이내 일치 예상 [추정]. ③ 실제 브래킷에 필릿/장착 구멍 추가 시 $K_t \approx 1.5\text{--}3.0$으로 허용 응력 초과로 뒤집힐 수 있음(이용률 96.2%라 매우 민감) |
| **C2** | **평판 단면** (`steel-a36`, $S_y=248.2\text{ MPa}$ spec min, $E=199.95\text{ GPa}$, $\nu\approx 0.26\text{--}0.30$ [확인 필요]) | 폭 $b=0.100$, 두께 $t=0.005$ | $F_\text{axial}=5000$, $F_\text{shear}=4000$, $M_\text{bend}=60$ | $\sigma_t=10.00$, $\sigma_b=144.00$, $\tau=8.00$, $\sigma_\text{vm}=154.62\text{ MPa}$ ($\sigma_\text{allow}=124.1\text{ MPa}$) | `exceeds_allowable` (이용률 124.6%) | ① 판 폭/두께 비 $b/t=20$이라 **2축 판 굽힘(Kirchhoff-Love / Mindlin-Reissner)**에서 횡방향 변형 구속 효과($1/(1-\nu^2)$ 강성 증가)와 모서리 전단 분포가 발생. ② `hand_calc_plate`는 보 공식을 쓰며 평균 전단($\tau=V/A$)을 사용(포물선 피크 $1.5 V/A$ 미적용). ③ 지지 경계(1변 고정 vs 4변 단순지지 vs 볼트 점지지)에 따라 FEM 최대 응력이 크게 달라짐 — 경계조건 미지정 시 단일 숫자로 비교 불가 |
| **C3** | **볼트군 (4개, 이중전단)** (`ti-6al-4v`, $S_y=828\text{ MPa}$ spec min, $E=115.1\text{ GPa}$, $\nu\approx 0.34$ [확인 필요]) | $n=4$, $d=0.006$, $D_{bc}=0.080$, 전단면 2 | $F_\text{axial}=10000$, $F_\text{shear}=12000$, $M_\text{bend}=200$ | $\sigma_t=88.42$, $\sigma_b=88.42$, $\tau=53.05$, $\sigma_\text{vm}=199.29\text{ MPa}$ ($\sigma_\text{allow}=414.0\text{ MPa}$) | `within_allowable` (이용률 48.1%) | ① 수계산은 **강체 플랜지 회전 + 균등 하중 분배**를 가정하고 볼트 예압·플랜지 지레효과(prying)·전단면 지압(bearing)·나사골 응력집중($K_t$)을 모두 생략함. ② CalculiX 비선형 접촉 + `*PRE-TENSION SECTION` 모델에서는 플랜지 굽힘 강성에 따른 불균등 분배와 지레효과로 외측 볼트 축력이 공칭값보다 커지고, 마찰 체결 시 전단의 일부를 플랜지 마찰이 분담함. ③ C1·C2(단일체 선형) 대비 C3는 **비선형 접촉·예압이 본질**이라 선형 결합(tie) FEM만으로는 오차가 큼 |

### 5.2 S5 실측 대조 프로토콜 (`HW-09a`에서 채울 결과 표 양식)

실제 솔버 실행 시 아래 두 단계를 분리해 기록한다(특이점과 공칭 비교를 섞지 않기 위함):
1. **해석해 검증(Validation, 단순 형상 · Saint-Venant 단면):** C1(구멍/필릿 없는 순수 외팔보), C2(순수 1변 고정 평판), C3(단일 볼트 섕크 순수 인장/전단)에 대해 2차 사면체(`C3D10`) 격자 2단계($h$, $h/2$)로 수렴 확인 후, 고정단에서 $1.5t$ 떨어진 기준 단면의 응력을 `hand_calc.py`와 대조한다. 기대 오차: C1·C2 기준 단면 $\le 5\%$ [제안, 확인 필요].
2. **공학 차이 계측(Gap, 현실 형상/접촉):** C1에 필릿·볼트 구멍 추가, C2에 볼트 4점 지지 적용, C3에 4볼트 플랜지 접촉 + `*PRE-TENSION SECTION` 적용 시, 공칭 L0 수계산 대비 FEM 최대 응력 비율($\sigma_\text{FEM} / \sigma_\text{L0}$)과 판정 뒤집힘(`within_allowable` → `exceeds_allowable`) 발생 여부를 기록한다.

| 사례 | L0 $\sigma_\text{vm}$ [MPa] | FEM 기준단면(검증) [MPa] | 기준단면 오차 [%] | FEM 공학모델 피크 [MPa] | 피크/L0 비 | 판정 변화 | 요소수 / DOF / 시간 |
|---|---:|---:|---:|---:|---:|---|---|
| C1 브래킷 | 132.82 | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` |
| C2 평판 | 154.62 | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` |
| C3 볼트군 | 199.29 | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` |

---

## 6. 계산 예산 및 개발 자원 제약

`docs/process/dev-resources.md`의 자원 가드(`tools/dev/resource_guard.py --profile heavy`)와 개발/원격 머신 사양을 기준으로 한 **사전 추정 예산**이다. 모든 시간·메모리 수치는 실측 전이므로 **`[추정]`**이며, `HW-09a`에서 실제 계측으로 대체한다.

### 6.1 대상 머신 제약

| 환경 | 확인된 사양 | 제약 사항 |
|---|---|---|
| 개발 머신 (macOS) | Apple M2 Pro, 논리 10코어, 32 GiB RAM, SSD 여유 10~25 GiB, 스왑 상시 90%+ (`dev-resources.md` 인용) | SSD 여유 < 10 GiB 시 자원 가드 차단. 대형 컨테이너 이미지(Salome-Meca 수 GB) 및 대용량 `.frd` 결과 파일 누적 주의 |
| 원격/기준 Linux 서버 (`tacticall-rt05`) | Intel Core i7-7700 (4C/8T, x86_64), 31 GiB RAM, 스왑 8 GiB (실측 `lscpu`/`free -h`) | 병렬 CPU 코어 4물리/8논리. 3D 직접 솔버 메모리 대역폭 제한 |
| GitHub Actions CI (`ubuntu-latest`) | 4 vCPU, 16 GiB RAM, `timeout-minutes: 10~15` | 무거운 FEM 실행은 CI PR 기본 루프에 넣지 않고, 오프라인 스파이크·야간 실행 또는 소형 회귀(≤ 20k DOF)만 편입 [제안] |

### 6.2 작업 규모별 추정 계산 예산 `[추정]`

2차 사면체(`C3D10`, 절점당 3 DOF) 기준, CalculiX 직접 희소 솔버(PaStiX / MUMPS / Accelerate; SPOOLES는 이보다 3~10배 느릴 수 있음 `[추정]`):

| 등급 | 대상 문제 | 요소 수 (`C3D10`) `[추정]` | 자유도 (DOF) `[추정]` | 피크 RAM `[추정]` | 1회 벽시계 `[추정]` | 자원 가드 프로필 |
|---|---|---:|---:|---:|---:|---|
| **Tier A (단품 L1 선형)** | 브래킷·판 1개, 구멍/필릿 포함, 하중 케이스 1~3건 | 10k ~ 40k | 50k ~ 200k | 0.5 ~ 2.5 GiB | 5 ~ 30 s | `heavy` (`resource_guard`) |
| **Tier B (체결 L2 비선형 접촉)** | 볼트군+플랜지(예압 1스텝 + 외력 1스텝, 마찰 접촉) | 30k ~ 100k | 150k ~ 500k | 2 ~ 8 GiB | 1 ~ 10 min | `heavy` + 타임아웃 600 s |
| **Tier C (다부품 조립체 전체)** | 4륜차 섀시·현가 전체(부품 10+개, 다중 접촉) | 200k+ | 1M+ | 12 ~ 30+ GiB | 20 min ~ 수 시간 | **S5 1차 범위 밖** (클라우드/전용 워커 필요) |

**핵심 예산 원칙 [제안]:**
1. **몬테카를로(MC) 내부 루프에 FEM을 넣지 않는다.** J-01a/HW-03a의 MC 판정(n=100~500)은 강체 MuJoCo가 담당하고, FEM은 MC에서 추출된 **지배 하중 케이스 상위 K건(예: K ≤ 5)**에 대해서만 **온디맨드·단품/국부 서브어셈블리(Tier A/B)**로 1회 실행한다.
2. **모든 FEM 실행은 `resource_guard.py --profile heavy`**를 거치며, `dev-resources.md` 진입점 표에 등록한다.
3. **임시 메시·결과 파일 정리:** `.frd`/`.inp`는 수십~수백 MB에 달할 수 있으므로 작업 후 요약 JSON과 경량 표면 VTK/glTF 컨투어만 보존하고 임시 솔버 디렉터리는 자동 정리한다.

---

## 7. Go / No-Go 기준 및 S5 하위 이슈 분할안 [제안]

### 7.1 착수 전제 조건 (Go / No-Go 게이트)

아래 전제(P1~P5)가 **모두 충족**되고, 스파이크 게이트(G1~G4)를 통과할 때만 제품 코드(S5)에 FEM 연동을 편입한다. 하나라도 미충족이면 **No-Go(현행 HW-03b `"수계산: FEA 필요"` 유지 + 외부 STEP/하중표 내보내기로 사용자가 직접 FreeCAD/PrePoMax에서 해석하도록 안내)**한다.

| ID | 구분 | 기준 | 현재 상태 (2026-12-08) |
|---|---|---|---|
| **P1** | 선행 기능 | **HW-02b(부품 STEP 내보내기)** 완료 — `build123d`에서 단위·좌표 규약이 검증된 STEP 출력 가능 | **미충족** (#350 열림) |
| **P2** | 재료 데이터 | **재료 카탈로그 푸아송 비($\nu$) 추가** — 출처·배지(`cite`)가 기록된 $\nu$가 `Material` 스키마에 존재 | **미충족** (`material.py`에 필드 없음) |
| **P3** | 법무·라이선스 | **GPL 외부 프로세스 격리 + `cadquery-ocp` Linux 휠 전이 의존성 감사** 확인 (상업 배포 시 GPL 전파 없음 확인) | **미충족** `[확인 필요]` |
| **P4** | 하중 계약 | **HW-03a 동시 6-DOF 렌치 스냅샷**(피크 시점의 부품 로컬 `(F, M)` 벡터) 추출 경로 확정 | **부분 충족** (피크 세계 벡터 존재, 로컬 변환·다중 시점 스냅샷 보강 필요) |
| **P5** | 단계 우선순위 | S2~S4 완료 및 **S5(하드웨어 키트·실측 보정)** 진입 — 실물 키트 제작 전 구조 검증 수요 확인 | **미충족** (현재 S1/S2 진행 중) |
| **G1** | 스파이크 정확도 | C1(브래킷)·C2(평판) 단순 검증 모델의 기준 단면 FEM 응력이 `hand_calc.py` L0 식과 **5% 이내** 일치 + 반력 평형 오차 **≤ 1%** | **미측정** (`HW-09a`에서 수행) |
| **G2** | 스파이크 수렴·실용성 | C3(볼트군 접촉+예압)가 수동 메시 보정 없이 자동 파이프라인으로 수렴하고, 메시 2단계($h$, $h/2$) 차이가 기록됨 | **미측정** (`HW-09a`에서 수행) |
| **G3** | 자원·속도 | Tier A 단품 1건이 `resource_guard --profile heavy` 통과, 벽시계 **≤ 60 s**, 피크 RAM **≤ 4 GiB** | **미측정** (`HW-09a`에서 수행) |
| **G4** | 정직성 계약 | FEM 출력에 등급(`L1`/`L2`), 메시/솔버/플랫폼 태그, 강도 기준, 강체 충격 경고, `"실물 검증 없음"` 라벨이 빠짐없이 붙고 "안전하다" 표현 0건 | **설계됨** (`HW-09c`에서 단언) |

### 7.2 S5 착수 시 하루(M) 이하 하위 이슈 분할안

이슈 #364 DoD 2번("착수 전에 하루 이하 하위 이슈로 다시 쪼개고 이 본문을 갱신한다")에 대비한 분할 초안이다. 실제 이슈 생성은 P1~P5 충족 후 S5 착수 시점에 진행한다.

| 제안 ID | 크기 | 제목 | 핵심 DoD 및 검증 명령 (초안) | 의존 |
|---|---|---|---|---|
| **HW-09a** | M | CalculiX + Gmsh 격리 스파이크 및 HW-03b 3건 대조 측정 | `spikes/fem-calculix/`에서 C1·C2·C3 실행, 5.2절 대조표 채움, 자원 가드 기록, G1~G3 판정 | P1, P2, HW-03b |
| **HW-09b** | S | 재료 카탈로그 푸아송 비($\nu$) 및 스냅 체결 패드 메타데이터 추가 | 5종 재료 $\nu$ 출처·배지 기록(`material_catalog.json`), `test_materials.py` 통과 | B-07 |
| **HW-09c** | M | 외부 프로세스 FEM 어댑터(단품 L1 선형 정적) 및 정직 라벨 스키마 | `.inp` 생성 → `ccx` CLI 호출 → `.frd`/`.dat` 파싱 + 반력 평형 1% 검사 + L1 라벨 JSON (CFRP 거부 테스트 포함) | HW-09a, HW-09b, HW-02b |
| **HW-09d** | S | 볼트 예압·접촉 L2 파이프라인 또는 외부 FEA 번들 내보내기(No-Go 대안) | G2 통과 시 C3 접촉 어댑터 구현; G2 실패 시 `.inp`+STEP+하중표 번들 내보내기로 축소 결정 | HW-09a, HW-09c |

---

## 8. 참고 출처 및 접근 기록 (V5)

모든 외부 라이선스·패키징 출처는 2026-12-08 접근 확인(`인용`).

1. **CalculiX:** Guido Dhondt, `https://www.dhondt.de/`, `https://github.com/dhondtguido/calculix` (GPL-2.0), Debian `calculix-ccx` copyright 감사 (`https://metadata-backend.ftp-master.debian.org/changelogs/main/c/calculix-ccx/unstable_copyright`), conda-forge `calculix` 패키지(`https://anaconda.org/conda-forge/calculix/files`), Apple Silicon Accelerate 빌드(`https://github.com/PhilippSuppinger/ccx-accel-macos`, `https://github.com/carlomontec/CalculiX-CrunchiX-MultiSolver`).
2. **Code_Aster:** EDF, `https://gitlab.com/codeaster/src/-/blob/main/LICENSE` (GPL-3.0-only), Salome-Meca 라이선스 포럼 안내 (`https://code-aster.org/forum/t/license/7772/2`).
3. **Elmer FEM:** CSC, `https://www.elmerfem.org/blog/license/`, `https://github.com/ElmerCSC/elmerfem/blob/devel/LICENSE.md` (GPL-2.0+), `https://github.com/ElmerCSC/elmerfem/blob/devel/license_texts/ElmerLicensePolicy.md` (코어 `libelmersolver` LGPL).
4. **FEniCSx (`dolfinx`):** FEniCS Project, `https://github.com/FEniCS/dolfinx`, `https://github.com/FEniCS/dolfinx/blob/main/COPYING` (LGPL-3.0-or-later).
5. **OpenSees / OpenSeesPy:** UC Regents, `https://opensees.github.io/OpenSeesDocumentation/developer/license.html`, `https://opensees.ist.berkeley.edu/OpenSees/copyright.php`, `https://github.com/zhuminjie/OpenSeesPy` (비상업·내부 사용 전용, 상업 재배포/SaaS 별도 라이선스 필요).
6. **메싱 및 CAD 커널:**
   - Gmsh: `https://gmsh.info/LICENSE.txt` (GPL-2.0-or-later + Netgen/METIS/OCCT/ParaView 예외).
   - Netgen: `https://github.com/NGSolve/netgen` (LGPL-2.1).
   - TetGen: `https://wias-berlin.de/software/tetgen/FAQ-license.jsp` (AGPL-3.0-or-later / WIAS 상업 이중 라이선스).
   - meshio: `https://github.com/nschloe/meshio` (MIT).
   - build123d / cadquery-ocp: `https://github.com/gumyr/build123d/blob/dev/LICENSE` (Apache-2.0), `https://github.com/cadquery/ocp` (Apache-2.0 래퍼 + OCCT LGPL-2.1 with OCCT Exception 1.0).
7. **저장소 내부 근거:**
   - `packages/engine/src/kinetra_engine/statics/load_cases.py` (HW-03a)
   - `packages/engine/src/kinetra_engine/statics/hand_calc.py` 및 `packages/engine/tests/test_hand_calc.py` (HW-03b)
   - `packages/engine/src/kinetra_engine/parts/kernel.py` (B-01e, `build123d==0.14.0`)
   - `packages/core/src/kinetra_core/material.py`, `material_catalog.json`, `docs/architecture/materials.md` (B-07)
   - `docs/plan/studio-plan.md` 5.3·15.4절, `docs/decisions/engine.md` 5.4절, `docs/process/dev-resources.md`
