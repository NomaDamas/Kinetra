# GD-01 Godot + Jolt 어댑터 적합성 게이트 및 착수 판정 기록 (#249)

- 상태: **[제안] (GD-01 조건부 트랙 게이트 평가 및 작업 분해 기록, 창업자 검토 대기).** 작성일: 2026-12-09.
- 관련 문서: [`docs/decisions/engine.md`](engine.md) 4.2절·5절·6.1절, [`docs/decisions/open-world-budget.md`](open-world-budget.md), [`docs/architecture/client-adapter.md`](../architecture/client-adapter.md) 3.1~3.3절·5절.
- 구현 모듈: `packages/engine/src/kinetra_engine/compat/godot_adapter.py`, 테스트: `packages/engine/tests/test_godot_adapter_fit.py`.
- 대목표·핵심 가치: **G2** — 같은 프로젝트에 목표와 규칙을 얹어 미션과 게임, 열린 세계로 넓힌다. / **V1 정직한 판정**, **V2 상상에서 현실까지**.

---

## 1. 결론 요약 (조건부 트랙 게이트 판정)

1. **`engine.md` 6.1절 GD(Godot + Jolt) 트랙 착수 판정: 보류 (`hold_pending_evidence`, GD 미착수).**
   - 이슈 `#249` 범위 밖 명시에 따라 **"조건이 충족되지 않으면 착수하지 않는다"**를 지킨다.
   - 전제 **P1** (S1 Go, `V-05` #237)이 미충족이고, 트리거 **T1·T2·T3**가 모두 미측정 또는 부하 아래 측정뿐이어서 **`[확인 필요]`** 상태다.
   - 따라서 본 단계에서는 측정 수치를 날조하거나 가짜 Godot 어댑터 스텁을 만들지 않고, **P1/P2/T1/T2/T3 + 런타임 가용성 + C-05c 15개 적합성 사례 검증을 자동 판정하는 GD-01 어댑터 적합성 게이트 평가기**와 착수 시 하위 작업 분해를 코드·테스트·문서로 고정한다.
2. **현재 확인된 근거와 `[확인 필요]` 항목의 정직한 분리:**
   - **전제 P2 (확인됨):** C-05c 헤드리스 참조 클라이언트(`ReferenceClient`)가 언어 중립 적합성 사례 15/15건을 통과함을 본 게이트 평가기(`run_conformance_gate_check`)로 재검증했다. 프로토콜 경계가 웹 구현에 묶이지 않았음이 증거로 남아 있다.
   - **미측정 / `[확인 필요]` 항목:**
     - **T1 (Jolt 한가한 머신):** MuJoCo 네이티브 4.0.0은 한가한 Linux x86-64 머신(`load_1m = 0.28~0.61 < 8 cores`)에서 `m05-pile-1000-t1` 중앙값 `RTF = 0.2426` (`< 1.0`, `시뮬`, `open-world-budget.md` 2.2절)으로 실측 완료됐다. 반면 Godot + Jolt는 저장소의 `spikes/godot-jolt/results/a0-03a-main.json` (`pile-1000` `RTF = 0.134~0.194`, `load 36~74 / 10 cores`, `추정`)만 있고 한가한 머신 재측정(`A0-03c` #431)이 없어 **`[확인 필요]`**다.
     - **T2 (종단 조종 지연):** 웹 클라이언트의 합성 포즈 구간(`p95 34~36 ms`, `engine.md` 3.2절)만 있고, 실제 MuJoCo 코어 종단 지연과 동일 장면 Jolt 클라이언트 종단 지연 실측이 없어 **`[확인 필요]`**다.
     - **T3 (헤드셋 실기 XR 주사율):** XR-06 경량화 이후 WebXR과 Godot OpenXR 양쪽 헤드셋 실기 측정이 없어 **`[확인 필요]`**다.
     - **GD-01 런타임 & 적합성 실행:** 현재 Linux 실행 호스트에 `godot`/`godot4` 바이너리가 설치되어 있지 않고 Godot 클라이언트의 C-05c 15개 사례 실행 기록이 없어 **`[확인 필요]`**다.

---

## 2. GD-01 어댑터 적합성 게이트 판정표 (`P1/P2/T1/T2/T3` + 어댑터 기준)

`evaluate_repository_godot_adapter_fit()`가 현재 저장소 증거(`docs/decisions/open-world-budget.md`, `spikes/godot-jolt/results/a0-03a-main.json`, C-05c `conformance_cases/*.json`)를 그대로 읽어 내는 판정이다.

| 코드 | 구분 | 기준 | 현재 근거 / 배지 | 판정 |
|---|---|---|---|---|
| **P1** | prerequisite | S1 Go 통과 (`V-05` #237) | 이슈 #237 오픈 | **미충족** |
| **P2** | prerequisite | 헤드리스 참조 클라이언트 적합성 통과 (`C-05c` #74) | `ReferenceClient` C-05c 15/15 사례 통과 (`시뮬`/프로토콜 실행) | **충족** |
| **T1** | trigger | 한가한 머신(`load_1m < cores`), 접촉 1,000+ 강체에서 `MuJoCo RTF < 1.0` AND `Jolt RTF >= 1.0` | MuJoCo 한가한 머신 `0.2426` (`시뮬`); Jolt는 A0-03a 부하 아래 `0.134~0.194` (`추정`, `load 36~74/10`), 한가한 머신 실측(`A0-03c` #431) 없음 | **판정 불가 `[확인 필요]`** |
| **T2** | trigger | 실제 코어 종단 조종 지연 `p95 > 100 ms` AND 같은 장면 Jolt `< 100 ms` | 실제 코어 종단·Jolt 종단 실측 부재 | **판정 불가 `[확인 필요]`** |
| **T3** | trigger | 헤드셋 실기 XR-06 경량화 후 WebXR 주사율 미달 AND Godot OpenXR 충족 | 헤드셋 실기 측정 양쪽 부재 | **판정 불가 `[확인 필요]`** |
| **GD01_RUNTIME** | adapter | Godot 4.x + Jolt 런타임 바이너리 가용성 | 호스트 PATH에 `godot`/`godot4` 없음 (`detect_godot_binary()`) | **판정 불가 `[확인 필요]`** |
| **GD01_CONFORMANCE** | adapter | Godot 클라이언트 C-05c 적합성 15개 사례 통과 | GD 트랙 미개방·Godot 클라이언트 실행 기록 없음 | **판정 불가 `[확인 필요]`** |

---

## 3. C-05c 어댑터 적합성 계약 (Godot 클라이언트 통과 기준)

`docs/architecture/client-adapter.md` "3.1~3.3 적합성"에 따라 Godot 클라이언트는 GD 트랙이 열린 뒤 아래 15개 언어 중립 JSON 사례를 `uv run python -m kinetra_engine.protocol.conformance serve <사례.json>` 서버에 대해 모두 통과해야 한다.

| 범위 | 사례 목록 | 검증 규칙 |
|---|---|---|
| 연결·구독·편집·되돌리기 (5건) | `01-open-snapshot`, `02-publish-accepted`, `03-publish-rejected`, `04-publish-unchanged`, `05-undo` | G5, D1, D2, D3, D5, C1, C2, C3 |
| 재접속·이어 받기 (4건) | `06-resume-same-epoch`, `07-resume-after-restart`, `14-reconnect-mid-replay`, `15-reconnect-mid-run` | D6, F3, F4 |
| 확장성·실행 스트림 (2건) | `08-unknown-type-ignored`, `09-run-stream` | G4, G5, F2, F3, F4 |
| 깨진 코어 거부 (4건) | `10-violation-applied-skips-a-revision`, `11-violation-accepted-before-applied`, `12-violation-resumed-other-epoch`, `13-violation-run-without-end-frame` | `revision_gap`, `accepted_before_applied`, `resume_mismatch`, `run_stream` 정확 일치 |

### 플레이 물리 화면 표시 불변 조건 (`engine.md` 5.1절 / `client-adapter.md` P1~P7)

GD 트랙이 열리더라도 공식 판정은 MuJoCo 네이티브 코어에서만 나오며, Godot 클라이언트는 `GODOT_PLAY_PHYSICS_LABELS`의 문구를 접거나 숨길 수 없이 유지해야 한다.

- 플레이 물리: `"플레이 물리. 판정이 아닙니다"`
- 플레이 물리 조건 충족: `"플레이 물리에서 조건 충족. 판정이 아닙니다"`
- 코어 1회 실행: `"1회 실행. 판정이 아닙니다"`
- 타 플랫폼 태그 비교: `"플랫폼이 다른 실행입니다. 재현 확인이 아니라 비교입니다"`

---

## 4. GD-01 하위 작업 분해 (하루 이하 잎 단위)

이슈 `#249` DoD("착수 전에 하루 이하 하위 이슈로 다시 쪼개고 이 본문을 갱신한다")에 따른 분해:

| 단위 | 내용 | 크기 | 상태 / 연결 |
|---|---|---|---|
| **GD-01a** | GD-01 어댑터 적합성 게이트 평가기(`P1/P2/T1/T2/T3` + 런타임 탐지 + C-05c 15개 사례 검증기 + `[확인 필요]` 정직성 강제) 및 결정 기록 | S (<= 0.5일) | **이 PR에서 완료** (`compat/godot_adapter.py`, 본 문서, `test_godot_adapter_fit.py`) |
| **GD-01b** | 조건부 착수 후 Godot 4.x WebSocket 클라이언트 골격(`hello`/`subscribe`/`snapshot`/`applied`/`resumed`, D1·D3·D6) 및 `01`~`08`, `10`~`12`, `14` 사례 통과 | M (<= 1일) | **GD 트랙 개방 대기** (`P1` + `T1`/`T2`/`T3` 중 하나 충족 후 착수) |
| **GD-01c** | 조건부 착수 후 Godot 실행 스트림 이진·JSON 프레임 디코더(G4 `x,y,z,w`, 끝 프레임 규칙) 및 `09`, `13`, `15` 사례 포함 15/15 CI 자동 검증 | M (<= 1일) | **GD 트랙 개방 대기** (`GD-01b` 완료 후 착수) |
| **선행 (외부 이슈)** | `V-05`(#237 S1 Go), `A0-03c`(#431 한가한 머신 Jolt 1,000체 재측정), `X-02a`/`X-02c` 실제 코어 종단 지연 실측, `XR-06`/`XR-07a` 헤드셋 실기 프레임률 | 별도 이슈 | 기존 오픈 이슈 유지 |

---

## 5. 재현 명령

```bash
uv run pytest packages/engine/tests/test_godot_adapter_fit.py -q
uv run python -c '
from pathlib import Path
from kinetra_engine.compat import evaluate_repository_godot_adapter_fit, render_markdown_summary
rep = evaluate_repository_godot_adapter_fit(Path("."))
print(rep.track_decision.value, rep.adapter_fit_status.value, rep.gd_track_may_open)
print(render_markdown_summary(rep))
'
```
