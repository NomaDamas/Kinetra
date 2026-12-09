# 결정: S1 Studio MVP Go 집계와 결정 기록 (V-05)

- **상태:** **`CONDITIONAL_HOLD`** — CONDITIONAL_HOLD ([확인 필요]) — 자동 검증 전체 통과, 사람/실기/창업자 확인 8건 대기
- **작성일:** 2026-12-09 · **이슈:** `#237` (`[V-05] S1 Go 집계와 결정 기록`) · **리포트 해시:** `sha256:ed360daaddfa2a3a82065f25c9d580311b945735f9fc4ac6284f462858784082`
- **대목표:** G1 — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (`docs/plan/studio-plan.md` 9절, 10절)
- **핵심 가치:**
  > **V4 보여줄 수 있는 결과** — 결과는 시뮬 리플레이 그대로 영상과 플레이 링크가 된다. 연출은 카메라·조명·편집만 바꾸고 궤적은 바꾸지 않는다.
  > **V3 한 번에 100%** — 작은 단위를 증거와 함께 완전히 끝낸다. 부분 완성은 미완성이다.
- **결정권자:** 창업자 (창업자 결정 코멘트가 `#237`에 기록되기 전까지 `GO`로 전환하지 않는다).
- **정직성 원칙:** 자동 검증 통과 항목과 미실시 사람·실기·창업자 항목(`[확인 필요]`)을 엄격히 분리하며, 어떠한 사람 테스트·실기 헤드셋·실물 검증 수치도 날조하지 않는다.

## 1. 요약 및 선행 이슈 현황

| 선행 이슈 | 제목 | 상태 | 증거 요약 |
|---|---|---|---|
| V-01 (`#233`) | Halo 1편: 로켓 자동차, 세 행성 | `CLOSED_VERIFIED` | 닫힘(PR #738), 실측 MuJoCo 검증 통과 (22.65 s) |
| V-02 (`#234`) | Halo 2편: 로버, 세 행성 | `CLOSED_VERIFIED` | 닫힘(PR #741), 실측 MuJoCo 등판 검증 통과 (24.82 s) |
| G-06 (`#153`) | 에이전트 평가 세트 20문항 | `CLOSED_VERIFIED` | 닫힘(PR #544/#582), 날조 수치 0건, 거절 정확도 20/20 |
| V-03 (`#235`) | 비개발자 3명 사용성 점검 | `IMPLEMENTED_AWAITING_HUMAN` | [확인 필요] 프로토콜·자동 UX 스모크 준비됨(PR #746), 비개발자 3명 실사용 세션 미실시 |
| XR-07b (`#224`) | 실기에서 나온 P0 수정 | `IMPLEMENTED_AWAITING_HUMAN` | [확인 필요] A0-07 헤드셋 미확보로 실기 결함 미수집 (XR-07a 에뮬레이터 기준선만 통과) |
| V-04 (`#236`) | 안정화: P0 버그만 | `OPEN` | [확인 필요] 진행 중 — V-03/XR-07b P0 수렴 후 종결 |

## 2. S1 Go 기준 집계 (`studio-plan.md` 9절·10절 및 V-05 게이트)

| ID | 기준 | 목표 | 측정값 / 현재 상태 | 판정 | 차단 여부 | 출처 |
|---|---|---|---|---|---|---|
| `s9_founder_no_code_halo` | 9절 완성 ①: 창업자가 코드를 건드리지 않고 Halo 한 편 완성 | 빈 프로젝트에서 시작해 코드 수정 없이 Halo 1편 내보내기 | [확인 필요] 자동 파이프라인(V-01·V-02) 통과, 창업자 직접 UI 완주 기록 대기 | `UNVERIFIED` | 차단 | `docs/plan/studio-plan.md#9, V-01 #233, V-02 #234` |
| `s9_three_planet_verdicts` | 9절 완성 ②: 같은 설계가 세 행성(지구·화성·달)에서 실행·판정 (V-01·V-02) | 데모 Halo 2편(로켓 자동차, 로버 등판)이 3행성 실측 MuJoCo 판정 + V1/V4/V5/H1 통과 | V-01 통과 (22.65 s, 3행성 실측), V-02 통과 (24.82 s, 3행성 실측) | `PASS` | 차단 | `packages/judge/src/kinetra_judge/halo_v01.py, halo_v02.py` |
| `s9_determinism_h1_tag` | 9절 완성 ③: 동일 플랫폼 태그 실행에서 같은 프로젝트·시드의 궤적 해시 일치 (H1) | 8개 구성요소 H1 PlatformTag 부착 및 동일 태그 반복 실행 100% 비트 일치 | 통과 (linux/x86_64 · mujoco 4.0.0 · euler dt=0.002 s · threads=1/1, V-01/V-02 동일 태그, test_determinism 통과) | `PASS` | 차단 | `packages/engine/tests/test_determinism.py, halo_v01.py, halo_v02.py` |
| `s9_share_link_replay_open` | 9절 완성 ④: 공유 링크 수신자가 설치 없이 리플레이를 보고 프로젝트를 염 (H-03b) | 정적 공유 링크에서 재시뮬 없이 리플레이 재생 및 Studio 프로젝트 열기 + Fast 4G<=3s / Slow 4G<=10s | [확인 필요] H-03a/H-03b 공유 URL 왕복·플레이 페이지 자동 테스트 통과, 외부 수신자 무설치 실열람 및 데모 2편 스로틀 첫 프레임 실측 대기 | `UNVERIFIED` | 차단 | `apps/studio/src/halo/play-page.ts, PR #730` |
| `s9_xr_headset_assembly_voice` | 9절 완성 ⑤: 창업자가 헤드셋 안에서 4륜차 조립 + 음성 수정 1건 (XR-07a/b) | 실기 헤드셋에서 차체+바퀴 4개 조립, 음성 PTT 수정 1건, XR-07b P0 0건 | [확인 필요] A0-07 헤드셋 미확보. XR-07a IWER WebXR 에뮬레이터 8단계 4륜차 조립+음성 수정 기준선만 통과(실기 검증 아님) | `UNVERIFIED` | 차단 | `docs/decisions/headset.md, docs/process/xr-hardware-verification.md, apps/studio/src/xr/verification/assembly-test.ts` |
| `s10_agent_zero_fabricated` | 10절 Go: 에이전트 평가 세트(20문항)에서 날조 수치 0건 (G-06) | 날조 수치 0건, 화면 판정 누출 0건, 라벨 누락 0건 | 날조 수치 0건, 판정 누출 0건, 라벨 누락 0건 (유효 변경안 10/11, 거절 정확도 20/20, stale 요청 21건) | `PASS` | 차단 | `docs/process/agent-eval.md` |
| `s10_v03_non_developer_usability` | 10절 Go: 비개발자 3명 중 2명 이상이 30분 안에 굴러가는 것을 만듦 (V-03) | 비개발자 >= 3명 참여, >= 2명이 30분 내 완성 | [확인 필요] 비개발자 실사용 세션 0/3명 (V-03 프로토콜·자동 UX 스모크 하네스만 준비됨, 사람 세션 미실시) | `UNVERIFIED` | 차단 | `docs/process/usability-test-v03.md (PR #746), issue #235` |
| `s10_c05c_conformance` | 10절 Go: 헤드리스 참조 클라이언트가 적합성 테스트를 통과 (C-05c) | 프로토콜 적합성 15개 사례 및 결정론 테스트 전체 통과 | 통과 (15/15 사례, pytest 63 passed) | `PASS` | 차단 | `packages/engine/tests/test_conformance.py` |
| `prereq_v04_p0_stabilization` | 선행 V-04: 안정화 P0 버그 0건 (#236) | V-01/V-02/V-03/XR-07a·b에서 발견된 모든 P0 버그 수정·회귀 테스트 완료 | [확인 필요] V-04(#236) 안정화 게이트 미종료 (V-03/XR-07b P0 유입 대기) | `UNVERIFIED` | 차단 | `issue #236` |
| `founder_decision_signoff` | V-05 DoD: 창업자 최종 Go 결정 코멘트 (#237) | 한계(헤드셋 실기 여부, L3 실물 검증 0건)를 확인한 창업자 결정 코멘트 기록 | [확인 필요] #237 창업자 최종 결정 코멘트 대기 | `UNVERIFIED` | 차단 | `issue #237` |

## 3. 데모 Halo 실측 판정과 H1 플랫폼 태그 (`V-01`, `V-02`)

- **플랫폼 태그 요약 (H1 8구성요소):** `linux/x86_64 · mujoco 4.0.0 · euler dt=0.002 s · threads=1/1`
- **코어 커밋:** `3d0575db12b2d4346ede997faf3fcf14a1750443` · **컨테이너 이미지 다이제스트:** `이미지 없음 (null)`
- **V-01 ↔ V-02 태그 비교 (H2/H5):** `MATCH` — V-01·V-02 모든 궤적 해시와 판정에 H1 8개 구성요소 PlatformTag가 부착됐다(동일 머신·동일 빌드 반복 일치 확인). 단 A0-05a(#432) 교차 러너 해시 재현 범위와 플랫폼 간 p_success 차이는 [확인 필요] 상태다.

### 3.1 V-01 Halo 1편 — 로켓 자동차, 세 행성 (`#233`)

- 매니페스트 해시: `sha256:e568f282b969920d55d4522bf4e374ddd1f638d6ad671b85a582427f619cc14b` · 검증 통과: `True` · 실행 시간: `22.65 s` · `실물 검증 0건 (실물 검증 없음)`

| 행성 | 판정 분류 | `p_success` (95% Wilson CI, 시뮬) | 표본 (성공/전체) | 명목 도달 `final_x` | 궤적 해시 (H1 태그 부착) |
|---|---|---|---|---|---|
| 지구 (`earth`) | `FEASIBLE_FOUND` | 50.0% [18.8%, 81.2%] | 3/6 | 2.0888 m | `sha256:a20ff2c6fdf90300fe0a8b0bd81d14de0620314048590b96c508522194c9cf6c` |
| 화성 (`mars`) | `FEASIBLE_FOUND` | 66.7% [30.0%, 90.3%] | 4/6 | 2.1021 m | `sha256:022ff07375f699561890f990f0ce44974fc52c8488f3f7e070262c2ea862d16b` |
| 달 (`moon`) | `FEASIBLE_FOUND` | 66.7% [30.0%, 90.3%] | 4/6 | 2.1025 m | `sha256:a8282477efa3657c4fff48f2a9ca791e395720f741fa4d6bcb8b255187e0aa6f` |

### 3.2 V-02 Halo 2편 — 로버 경사로 등판, 세 행성 (`#234`)

- 매니페스트 해시: `sha256:6172496c72e4343178bcd3d0a934c2a4766eeb4b17eb0ed4f6542698dd7ffac6` · 검증 통과: `True` · 실행 시간: `24.82 s` · `실물 검증 0건 (실물 검증 없음)`

| 행성 | 판정 분류 | `p_success` (95% Wilson CI, 시뮬) | 표본 (성공/전체) | 명목 상승고도 / 도달 `x` | 궤적 해시 (H1 태그 부착) |
|---|---|---|---|---|---|
| 지구 (`earth`) | `FEASIBLE_FOUND` | 100.0% [61.0%, 100.0%] | 6/6 | +0.4455 m / 2.6933 m | `sha256:a36b45fabcff0c62702933d01b3aaa1b886dd002720dc42c5795c814b12d1bb7` |
| 화성 (`mars`) | `FEASIBLE_FOUND` | 66.7% [30.0%, 90.3%] | 4/6 | +0.4097 m / 2.5165 m | `sha256:a209ef845852fb0732b2fad80a42ce8cf80d0c4e25a336fda53f3166ed797fda` |
| 달 (`moon`) | `NOT_FOUND_IN_BUDGET` | 0.0% [0.0%, 39.0%] | 0/6 | +0.3130 m / 2.0398 m | `sha256:30733b490a206efc7835722d0aca866c87cc03e132818830673d2254d63f1982` |

## 4. A0-05 `docs/decisions/engine.md` 3.4절 "아직 없는 증거" 재점검

| 항목 | 닫는 이슈 | S1 Go 시점 값 / 상태 | 표기 |
|---|---|---|---|
| WebXR 헤드셋 프레임률, 스테레오 렌더, 손 추적, R3F 안에서의 XR | XR-01 #203, XR-06 #221, XR-07a #223 | [확인 필요] 헤드셋 미확보(A0-07). XR-06 성능 예산·경량화 모듈과 XR-07a IWER 에뮬레이터 8단계 기준선(58.48 fps / p99 29.8 ms)만 통과했으며 스테레오 실기 프레임률·손 추적 정확도는 미측정 | `[확인 필요]` |
| 헤드셋 실기 수치 (기종 주사율 대조) | A0-07 (headset.md), XR-06 #221, XR-07a #223 | [확인 필요] 헤드셋 미확보 (docs/decisions/headset.md) | `[확인 필요]` |
| 한가한 머신의 MuJoCo 다물체 배속, 정착 뒤 배속, 결합 해제 + 1,000개 완주 | A0-01d #332 | [확인 필요] A0-01d(#332) 오픈. 부하 머신 기존 값만 존재 (200체 0.0212~0.0285x, 1,000체 0.0066~0.0076x, 추정) | `[확인 필요]` |
| 한가한 머신의 Jolt 다물체 배속 | A0-03c #431 | [확인 필요] A0-03c(#431) 오픈. 부하 머신 기존 값만 존재 (1,000체 0.134~0.194x, 추정) | `[확인 필요]` |
| 실제 MuJoCo 코어를 붙인 종단 입력 지연 | X-02a #128, X-02c #130 | 실제 MuJoCo 코어+Hub 종단 측정 완료(X-02c, 강체 7개, 2D 캔버스): 중앙값 21.55 ms, p95 30.0 ms (최대 30.3 ms, n=30, 문턱 100 ms 이하). 단 R3F 3D 뷰포트·다물체(200~5,000개) 종단 지연은 [확인 필요] | `부분 측정 (강체 7개 2D 통과, 다물체/3D [확인 필요])` |
| GPU 수치의 폭 (보이는 창, 타 GPU, Firefox·Safari, 모바일, 헤드셋 GPU) | W-02 #77, XR-06 #221, XR-07a #223 | [확인 필요] 헤드리스 ANGLE Metal 및 Linux Chromium Headless 외 브라우저/헤드셋 GPU 미측정 | `[확인 필요]` |
| R3F와 실제 메시의 렌더 비용 | W-02 #77, B-05 #109 | [확인 필요] S1 실제 조립체 R3F 3D 뷰포트 실측 프레임률 미기록 | `[확인 필요]` |
| WASM 다물체, WASM 재컴파일, 멀티스레드 빌드 | X-05 #140 (P2) | [확인 필요] P2 선택 항목(X-05) — S1 Go 비차단 | `[확인 필요] (P2)` |
| 고속 투사체·충돌 (CB-02) | CB-02 #312 (S2 대결) | [확인 필요] S2 대결 범위 — S1 Go 비차단 | `[확인 필요] (S2)` |
| Jolt의 플랫폼 간 결정론, 물, 입력 지연 | GD-02 #250, N-03 #264 (S2/S4) | [확인 필요] GD 트랙 미개방(S2/S4 범위) — S1 Go 비차단 | `[확인 필요] (S2/S4)` |
| 기준 플랫폼 안에서의 해시 재현 범위, 판정 수치(p_success)의 플랫폼 간 차이 | A0-05a #432 | [확인 필요] A0-05a(#432) 오픈. 동일 머신·동일 빌드 반복 일치(test_determinism, V-01/V-02)만 확인됐으며 서로 다른 러너 CPU·날짜 간 재현과 플랫폼 간 p_success 차이는 미측정 | `[확인 필요]` |
| 연구 층 유체(Genesis, Taichi)의 GPU·macOS 지원 | T-06, FL-06 (S3) | [확인 필요] S3 연구 층 범위 — S1 Go와 독립 | `[확인 필요] (S3)` |

## 5. A0-05 `docs/decisions/engine.md` 3.5절 문턱 대조

| 요구 | 문턱 | 측정값 / 현재 상태 | 판정 | S1 Go 차단 | 출처 |
|---|---|---|---|---|---|
| 다물체(S1) 강체 200개 실시간 (#332) | 200개 배속 >= 1.0x (창업자 결정: 미달이어도 S1 Go 비차단, D6 느린 배속 재생) | [확인 필요] #332 미완료. 부하 머신 값 0.0212~0.0285x(추정)만 존재 | `NON_BLOCKING_SHORTFALL` | 아니오 (창업자 결정) | `docs/decisions/engine.md#3.2, issues #332 / #431` |
| 실시간 플레이 조종 입력 지연 (X-02c) | 로컬 p95 <= 100 ms (키 이벤트 → 캔버스 픽셀, 실제 코어 포함) | 중앙값 21.55 ms, p95 30.0 ms (n=30, 2D 캔버스 픽셀 readback (강체 7개 Project.drive-car.json, 디스플레이 출력 제외)) | `PASS` | 예 | `docs/architecture/client-adapter.md#수동-조종-입력-x-02c` |
| 데모 Halo 2편 공유 링크 첫 프레임 (H-03b) | Fast 4G <= 3 s 및 Slow 4G <= 10 s | [확인 필요] 데모 Halo 1·2편 실번들 브라우저 스로틀 측정 미기록 (스파이크 기준선(A0-02c, 강체 5개): Fast 4G 0.783 s, Slow 4G 3.042 s; H-03b 예산 모델 테스트 통과) | `UNVERIFIED` | 예 | `apps/studio/src/halo/play-page.ts, spikes/web-client/REPORT.md` |
| XR 실기 프레임률 (XR-06 / XR-07a) | 기종 주사율 유지 ([확인 필요], A0-07 기종 확정 후 수치 고정) | [확인 필요] 실기 헤드셋 미확보 (에뮬레이터 기준선(A0-02b/XR-06) 58.48 fps (p99 29.8 ms) — 실기 프레임률 증거 아님) | `UNVERIFIED` | 예 | `docs/decisions/headset.md, docs/process/xr-hardware-verification.md, apps/studio/src/xr/verification/assembly-test.ts` |
| 결정론 및 H1 플랫폼 태그 (engine.md 5.4절) | 플랫폼 태그(H1 8구성요소) 동일 실행끼리 해시 100% 일치, Go 자료 모든 해시·판정에 태그 부착 | H1 8구성요소 부착 및 V-01/V-02 동일 태그(linux/x86_64 · mujoco 4.0.0 · euler dt=0.002 s · threads=1/1) 반복 100% 일치 (교차 러너 #432는 [확인 필요]) | `PASS` | 예 | `packages/judge/src/kinetra_judge/halo_v01.py, halo_v02.py, packages/engine/tests/test_determinism.py` |

## 6. A0-05 `docs/decisions/engine.md` 6.1절 GD 트랙 전환·병행 조건 재판정

- **GD 트랙 개방 여부:** `DO_NOT_OPEN` — GD 트랙 미개방 유지: 전제 P1(S1 Go) 미충족 및 트리거 T1·T3 판정 불가([확인 필요]), T2 미충족(강체 7개 기준 p95 30.0 ms <= 100 ms). M-05에서 유휴 머신 재측정 후 재판정한다.

| 코드 | 종류 | 조건 | S1 Go 시점 측정값 | 판정 | 출처 |
|---|---|---|---|---|---|
| `P1` | 전제 | S1 Go를 통과했다 (V-05) | S1 Go 미통과 (CONDITIONAL_HOLD / NO_GO) | `NOT_SATISFIED` | `docs/decisions/s1-go.md (V-05 #237)` |
| `P2` | 전제 | 헤드리스 참조 클라이언트가 적합성 테스트를 통과했다 (C-05c) | 통과 (15/15 적합성 사례, pytest 63 passed) | `SATISFIED` | `packages/engine/tests/test_conformance.py` |
| `T1` | 트리거 | 열린 세계 기준(강체 1,000개 이상, 유휴 머신): MuJoCo 배속 < 1.0 이고 Jolt 배속 >= 1.0 | [확인 필요] 유휴 머신 재측정 미완료(#332, #431 오픈). 부하 머신 기존 값: MuJoCo 0.0066~0.0076x, Jolt 0.134~0.194x (둘 다 1.0 미만) | `UNDETERMINED` | `docs/decisions/engine.md#3.2, issues #332 / #431` |
| `T2` | 트리거 | 실제 코어 종단 입력 지연 p95 > 100 ms (코어/스트림 원인) 이고 같은 장면에서 Jolt < 100 ms | 실제 코어 X-02c p95 30.0 ms (<= 100 ms, 강체 7개 2D 기준 미충족). Jolt 쪽 및 다물체 3D 지연은 [확인 필요] | `NOT_SATISFIED` | `docs/architecture/client-adapter.md#수동-조종-입력-x-02c` |
| `T3` | 트리거 | 헤드셋 실기에서 XR-06 경량화 뒤에도 WebXR 주사율 미달이고 Godot OpenXR이 충족 | [확인 필요] 양쪽 모두 헤드셋 실기 측정 없음 (A0-07 헤드셋 미확보) | `UNDETERMINED` | `docs/decisions/headset.md, docs/process/xr-hardware-verification.md, apps/studio/src/xr/verification/assembly-test.ts` |

## 7. 정직한 한계 (숨기지 않는다)

- [확인 필요] 헤드셋 실기 미확보 (A0-07, docs/decisions/headset.md) — XR 완성은 IWER WebXR 에뮬레이터 기준선 통과까지만 증명되었으며 실기 프레임률·스테레오 렌더·손 추적 정확도는 미측정이다
- L3 실물 검증 0건 (실물 검증 없음) — S1의 모든 판정 수치는 MuJoCo 네이티브 시뮬레이션(L2) 결과이며 지구 실측 검증은 S2(G5) 범위다
- [확인 필요] A0-01d(#332) 및 A0-03c(#431) 유휴 머신 다물체 배속 재측정 미완료 (200체 실시간 미달은 창업자 결정으로 S1 Go 비차단, D6 느린 배속 재생 적용)
- [확인 필요] A0-05a(#432) 서로 다른 러너 CPU·날짜 간 해시 재현 범위 및 플랫폼 간 p_success 차이 미측정 (동일 머신·동일 빌드 반복 일치만 확인됨)
- S1 범위 한계(studio-plan 9절): '누구나'는 공유 링크 열람(보는 쪽)까지이며, 제작은 로컬 코어 설치가 필요하다

## 8. 창업자 결정 기록 (`#237`)

| 항목 | 값 |
|---|---|
| 현재 집계 판정 | `CONDITIONAL_HOLD` |
| 차단 실패 항목 수 | `0` |
| 차단 `[확인 필요]` 대기 항목 수 | `8` (s9_founder_no_code_halo, s9_share_link_replay_open, s9_xr_headset_assembly_voice, s10_v03_non_developer_usability, prereq_v04_p0_stabilization, founder_decision_signoff, a0_05_t35_share_first_frame, a0_05_t35_xr_framerate) |
| 창업자 결정 코멘트 | [확인 필요] 대기 (이슈 #237 코멘트 기록 필요) |

### 재현 명령

```bash
uv run pytest packages/judge/tests/test_s1_go.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
uv run pytest packages/engine/tests/test_conformance.py packages/engine/tests/test_determinism.py -q
uv run python tools/eval/agent_eval.py --seed 0
```
