# XR 헤드셋 실기 검증 절차서 및 증거 기록 템플릿 (XR-07)

> **대목표:** G1 — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (에픽 XR, `docs/plan/studio-plan.md` 4.3절)
> **핵심 가치:** **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.
> **이슈 링크:** `#222` (`[XR-07] 실기 검증`), 하위 이슈 `#223` (`XR-07a` 실기 조립 테스트), `#224` (`XR-07b` 실기 P0 수정), 선행 `#58` (`A0-07`), `#206` (`XR-01c`).
> **실기 검증 현재 상태:** **`[확인 필요]`** — A0-07 실기 헤드셋이 아직 미확보 상태(`docs/decisions/headset.md`)이다. WebXR 에뮬레이터(IWER, `XR-01b`) 통과는 실기 헤드셋에서의 사용 가능성·프레임률·손 추적 정확도를 증명하지 않는다. 헤드셋 확보 후 본 절차서대로 실기 시험을 수행하고, 결과는 `docs/research/xr-headset-test.md` 및 본 문서의 JSON 증거 스키마(`apps/studio/src/xr/verification/evidence.schema.json`)로 기록한다.

---

## 1. 목적 및 정직성 원칙 (V1 · V2 · V3 · V5)

1. **에뮬레이터와 실기의 엄격한 분리:** `XR-01b` IWER + Playwright 에뮬레이터 결과(`hardwareMode: "emulator-baseline"`)는 절대 실기 검증 통과(`overallHardwareStatus: "verified"`)로 표기하지 않는다.
2. **미확인 항목의 명시:** 실기에서 아직 실행하지 않은 모든 항목은 상태 `unverified`와 **`[확인 필요]`** 태그를 반드시 유지한다.
3. **수치 날조 금지:** 실기 프레임률(`meanFps`, `p50FrameTimeMs`, `p99FrameTimeMs`), 조립 소요 시간(`assemblyDurationS`), 왕복 지연(`coreHubRoundTripMs`, `sttEndToEndMs`)은 실제 헤드셋 측정 전까지 `null`로 둔다.
4. **S1 Go 판정 연계 (`V-05`, `#237`):** S1 Go 시점까지 실기 헤드셋을 확보하지 못하면, 본 절차서의 미확인 항목과 "에뮬레이터 기준 검증만 존재" 사실을 그대로 Go 판정 문서(`docs/decisions/s1-go.md`)에 기록한다.
5. **실기 P0 분리 (`XR-07b`, `#224`):** 실기 시험 중 조립을 막는 P0 결함만 별도 이슈와 PR로 수정하고, 비차단(P1/P2) 개선 항목은 새 이슈로만 등록한다(`docs/process/done-definition.md` 8항).

---

## 2. 필수 하드웨어·접속 매트릭스

S1 실기 검증 대상 기기와 접속 경로 조합이다. 현재 모든 셀은 A0-07 헤드셋 미확보로 **`[확인 필요]`** 상태다.

| 기종 (`modelId`) | 브라우저 | 권장 접속 경로 1 (`lan-https`) | 권장 접속 경로 2 (`adb-reverse`) | 입력 방식 | 현재 상태 |
|---|---|---|---|---|---|
| **Meta Quest 3** (`meta-quest-3`) | Meta Quest Browser | `mkcert` LAN HTTPS (`https://<LAN-IP>:5173` + `wss://<LAN-IP>:8799`) | USB-C `adb reverse` (`http://localhost:5173` + `ws://127.0.0.1:8799`) | 손 추적(WebXR Hand Input) + Touch Plus 컨트롤러 | **`[확인 필요]`** |
| **Meta Quest Pro** (`meta-quest-pro`) | Meta Quest Browser | `mkcert` LAN HTTPS (`https://<LAN-IP>:5173` + `wss://<LAN-IP>:8799`) | USB-C `adb reverse` (`http://localhost:5173` + `ws://127.0.0.1:8799`) | 손 추적(WebXR Hand Input) + Touch Pro 컨트롤러 | **`[확인 필요]`** |

> **참고 (범위 밖):** Apple Vision Pro, Android XR 등 다기종 최적화는 `#222` 범위 밖이다. 필요 시 `evidence.schema.json`의 `headset.modelId` enum으로 확장 기록만 허용한다. HTTPS 터널(`tunnel-https`, Tailscale Serve / Cloudflare Tunnel)은 LAN 방화벽 우회용 보조 경로로 `docs/process/xr-headset-setup.md` 3절을 따른다.

---

## 3. 사전 준비 (호스트 PC + 헤드셋)

### 3.1 공통 준비

1. 검증 커밋 SHA 확인: `git rev-parse HEAD` (증거 JSON의 `host.gitCommitSha`에 기록).
2. 호스트 PC에서 자동 테스트가 초록인지 사전 확인:
   ```bash
   pnpm --filter @kinetra/studio lint && pnpm --filter @kinetra/studio test
   ```
3. 로컬 STT 서버(`kinetra_engine.stt.Transcriber`, `I-01a`)가 실행 중인지 확인하고 사용 모델명을 `host.sttBackend`에 기록한다.
4. 헤드셋 화면 녹화(Quest 기본 녹화 또는 `scrcpy` / `adb shell screenrecord`)를 시작한다.

### 3.2 접속 경로 A — LAN HTTPS (`lan-https`)

상세 절차는 `docs/process/xr-headset-setup.md` 4절을 따른다.

1. 호스트 PC LAN IP 확인 후 `mkcert` 인증서 준비 (`mkcert -install && mkcert <LAN-IP> localhost 127.0.0.1`).
2. 헤드셋에 `rootCA.pem` 신뢰 등록(또는 브라우저에서 Studio HTTPS + Core Hub HTTPS 예외 허용).
3. Studio를 LAN HTTPS로, Core Hub를 `allow_remote=True`, `ssl=ssl_ctx`, `allowed_origins=["https://<LAN-IP>:5173", None]`으로 실행한다.
4. Studio의 `HeadsetConnectionPanel`에서 `LAN HTTPS` 페어링 URL을 생성해 헤드셋 브라우저에서 연다.

### 3.3 접속 경로 B — USB `adb reverse` (`adb-reverse`)

상세 절차는 `docs/process/xr-headset-setup.md` 5절을 따른다.

1. Quest 3 / Quest Pro 개발자 모드를 켜고 USB-C로 호스트 PC에 연결한 뒤 `adb devices`로 기기 인식을 확인한다.
2. 포트 포워딩 설정:
   ```bash
   adb reverse tcp:5173 tcp:5173
   adb reverse tcp:8799 tcp:8799
   ```
3. Studio(`http://localhost:5173`)와 Core Hub(`--port 8799 --allowed-origin http://localhost:5173`)를 실행한다.
4. 헤드셋 브라우저에서 `http://localhost:5173/?ws=ws%3A%2F%2F127.0.0.1%3A8799&project=studio&transport=adb-reverse`를 연다.

---

## 4. 실기 검증 체크리스트 (12개 필수 항목)

각 항목의 ID는 `apps/studio/src/xr/verification/contract.ts`의 `XR_VERIFICATION_CHECK_IDS` 및 `evidence.schema.json`과 1:1 대응한다. 헤드셋 확보 전 모든 항목의 상태는 **`[확인 필요]`**다.

### 4.1 접속 및 세션 (`connection`, `session`)

| 체크 ID | 검증 항목 | 대상 모듈 | 합격 기준 | 상태 |
|---|---|---|---|---|
| `conn_lan_https_secure_context` | LAN HTTPS 보안 컨텍스트 및 WebXR API 노출 | `apps/studio/src/xr/headset/` | `window.isSecureContext === true`, `navigator.xr` 존재, 혼합 콘텐츠(`ws://`) 차단 없음 | **`[확인 필요]`** |
| `conn_adb_reverse_loopback` | USB `adb reverse` 루프백 접속 | `apps/studio/src/xr/headset/` | `adb reverse` 5173/8799 후 `http://localhost:5173`에서 보안 컨텍스트 및 Core Hub 연결 성공 | **`[확인 필요]`** |
| `conn_core_hub_hello_sync` | Core Hub `hello` v1 및 데스크톱-헤드셋 실시간 동기화 | `apps/studio/src/xr/sharedScene.ts` | `HeadsetConnectionPanel` 진단에서 Studio·Core Hub 모두 `reachable`, 동일 개정 번호 표시 및 양방향 부품 변경 반영 | **`[확인 필요]`** |
| `session_enter_exit_recovery` | `immersive-vr` 세션 진입·종료 및 데스크톱 복귀 | `apps/studio/src/xr/sessionManager.ts` | `VR 들어가기`로 스테레오 몰입 진입, 종료·헤드셋 벗기 시 크래시 없이 데스크톱 뷰와 상태 복귀 | **`[확인 필요]`** |

### 4.2 공간 조작 — 잡기 · 이동 · 회전 · 스냅 · 삭제 (`grab`, `move`, `rotate`, `snap`, `delete`)

| 체크 ID | 검증 항목 | 대상 모듈 | 합격 기준 | 상태 |
|---|---|---|---|---|
| `interaction_grab_direct_and_ray` | 직접 잡기(근접) 및 레이 잡기(원거리) · 추적 끊김 롤백 | `apps/studio/src/xr/grab/` | 손 핀치(`hand-pinch`)와 컨트롤러 그립(`controller-grip`) 모두 직접·레이 잡기 성공, 드래그 중 커맨드 0건, 놓기 시 `origin: "xr"` 단일 `Publish` 발행, 추적 이탈 시 원위치 복구 | **`[확인 필요]`** |
| `interaction_move_workbench_scale` | 작업대 배율(테이블탑↔1:1) 이동 및 SI 좌표 정합성 | `apps/studio/src/xr/workbench/` | 테이블탑↔1:1 실물 배율 전환 및 작업대 재배치 후 부품을 이동해도 프로젝트 SI 치수·좌표(`+Z-up`)가 왜곡 없이 일치 | **`[확인 필요]`** |
| `interaction_rotate_wrist_and_two_hand` | 한 손 손목 비틀기 · 양손 회전 · 각도 스냅(15°/45°/90°) | `apps/studio/src/xr/rotate/` | 한 손/양손 회전 매끄럽게 동작, 각도 스냅 활성화 시 정확한 각도 증분으로 단일 `move_instance` 발행 | **`[확인 필요]`** |
| `interaction_snap_ghost_and_haptics` | 스냅 고스트 · 한글 거부 사유 · 햅틱 피드백 | `apps/studio/src/xr/snap-feedback/` | 호환 스냅 근접 시 반투명 고스트 + `✓` 표시, 놓기 시 원자적 `CommandBatch`(이동+관절), 비호환 시 색 외 한글 거부 사유 + 경고 펄스 및 놓기 시 0건 발행 | **`[확인 필요]`** |
| `interaction_delete_confirm_and_undo` | 손목 메뉴/버튼 삭제 확인 · 복제 · 되돌리기/다시하기 | `apps/studio/src/xr/actions/` | 손바닥 위로 들어 손목 메뉴 노출 또는 컨트롤러 버튼(Right B 삭제, Right A 복제, Left X/Y 되돌리기/다시하기), 삭제 시 확인 후 고아 관절 정리 포함 단일 `Publish`, 되돌리기 1회로 원복 | **`[확인 필요]`** |

### 4.3 음성 명령 (`voice`)

| 체크 ID | 검증 항목 | 대상 모듈 | 합격 기준 | 상태 |
|---|---|---|---|---|
| `interaction_voice_ptt_confirm_and_delete` | 누르고 말하기(PTT) → 로컬 STT → 공간 확인 → 실행 | `apps/studio/src/xr/voice/` | 상시 청취 없음, PTT 누른 동안만 녹음 → 공간 카드에 인식문 표시 → 확인 전 무실행, 확인 후 텍스트와 동일 에이전트/Core 경로 실행, 삭제 명령은 2중 확인 필수, 모호·짧은 발화는 `[확인 필요]`로 보류 | **`[확인 필요]`** |

### 4.4 통합 시연 및 실기 성능 (`assembly-e2e`, `performance`)

| 체크 ID | 검증 항목 | 대상 모듈 | 합격 기준 | 상태 |
|---|---|---|---|---|
| `e2e_four_wheel_car_assembly_and_voice_edit` | 창업자 4륜차 조립 + 음성 수정 1건 통합 시연 | `docs/plan/studio-plan.md` (`XR-07a`) | 헤드셋 안에서 차체 + 바퀴 4개(잡기·이동·회전·스냅) 조립을 끝내고 음성 PTT로 수정 1건 실행, 전체 영상 녹화 및 소요 시간 기록 | **`[확인 필요]`** |
| `perf_frame_rate_and_comfort` | 실기 스테레오 프레임률 · 지연 · 손 추적 안정성 측정 | `docs/decisions/engine.md` (3.4, 3.5절) | Quest OVR Metrics Tool / 브라우저 성능 로그로 실기 `meanFps`, `p50/p99` 프레임 시간, 드롭 프레임, 손 추적 이탈 횟수, Core Hub 왕복 지연 실측 기록 | **`[확인 필요]`** |

---

## 5. 증거 캡처 절차 및 저장 위치

1. **JSON 증거 파일 생성:**
   - 스키마: `apps/studio/src/xr/verification/evidence.schema.json` (JSON Schema Draft 2020-12)
   - 코드 템플릿 생성기: `createUnverifiedHardwareEvidenceTemplate()` (`apps/studio/src/xr/verification/validator.ts`)
   - 검증기: `validateHardwareVerificationEvidence()` (`apps/studio/src/xr/verification/validator.ts`)
2. **실기 측정 후 산출물 묶음:**
   - 통합 시연 영상(MP4/WebM)과 SHA-256 해시(`artifacts[].kind = "video"`)
   - `HeadsetConnectionPanel` 진단 JSON 스냅샷(`artifacts[].kind = "diagnostics-json"`)
   - 브라우저 콘솔 또는 `adb logcat` 발췌(`artifacts[].kind = "console-log"` / `"adb-logcat"`)
   - 요약 보고서: `docs/research/xr-headset-test.md` (XR-07a `#223`에서 실기 결과 기록)
3. **결함 분류 및 `XR-07b` 연계:**
   - 4륜차 조립 또는 음성 수정 1건을 막는 결함은 `severity: "P0"`, `blocksAssembly: true`로 기록하고 즉시 개별 GitHub 이슈 번호(`linkedIssueNumber`)를 발급한다.
   - `overallHardwareStatus: "verified"`는 다음 조건을 모두 만족할 때만 유효하다:
     - `hardwareMode === "physical-headset"`
     - 12개 체크 전부 `status: "pass"` 및 `verifiedOnHardware: true`
     - 영상 산출물 1건 이상 첨부
     - `metrics.meanFps`와 `metrics.assemblyDurationS` 실측값 기입(non-null)
     - 미해결 P0 조립 차단 결함 0건

---

## 6. 증거 기록 JSON 템플릿 (초기 `[확인 필요]` 상태)

아래 템플릿은 `apps/studio/src/xr/verification/evidence.schema.json` 및 `validateHardwareVerificationEvidence()`를 통과하는 표준 초기 상태다. 실기 시험 후 실제 기기 정보, 체크 결과, 측정값, 아티팩트 링크로 갱신한다.

```json
{
  "schemaVersion": "1.0.0",
  "issueId": "XR-07a",
  "issueNumber": 223,
  "captureId": "quest3-lan-https-pending",
  "capturedAtIso": null,
  "operator": null,
  "hardwareMode": "physical-headset",
  "overallHardwareStatus": "unverified",
  "honestyBannerKo": "[확인 필요] A0-07 실기 헤드셋 미확보 상태(docs/decisions/headset.md) — 에뮬레이터 통과는 실기 검증을 대체하지 않으며, 모든 실기 항목과 수치는 헤드셋 확보 후 실측하여 채웁니다.",
  "headset": {
    "modelId": "meta-quest-3",
    "modelDisplayName": "Meta Quest 3",
    "osVersion": null,
    "browserName": null,
    "browserVersion": null,
    "userAgent": null,
    "webXrSupported": null,
    "handTrackingSupported": null,
    "nominalRefreshRateHz": null
  },
  "host": {
    "hostOs": null,
    "gitCommitSha": null,
    "studioOrigin": null,
    "coreHubUrl": null,
    "transport": "lan-https",
    "tlsMode": "mkcert-lan-ca",
    "sttBackend": null
  },
  "checks": [
    {
      "id": "conn_lan_https_secure_context",
      "category": "connection",
      "titleKo": "LAN HTTPS 보안 컨텍스트 및 WebXR API 노출 확인",
      "status": "unverified",
      "statusTag": "[확인 필요] 실기 헤드셋 미측정 (A0-07 확보 대기)",
      "transportUsed": null,
      "inputModeUsed": null,
      "verifiedOnHardware": false,
      "observedLatencyMs": null,
      "observedFps": null,
      "notes": "[확인 필요] mkcert LAN HTTPS 접속 후 window.isSecureContext 및 navigator.xr 확인",
      "blockerIssueNumber": 58,
      "artifactRefs": []
    }
  ],
  "metrics": {
    "assemblyDurationS": null,
    "voiceEditCount": null,
    "meanFps": null,
    "p50FrameTimeMs": null,
    "p99FrameTimeMs": null,
    "droppedFrameCount": null,
    "handTrackingDropCount": null,
    "coreHubRoundTripMs": null,
    "sttEndToEndMs": null,
    "badge": "unverified",
    "honestyNoteKo": "[확인 필요] 실기 미측정 상태. 에뮬레이터 requestAnimationFrame 수치를 실기 프레임률에 기입하지 않습니다."
  },
  "artifacts": [],
  "observedIssues": [],
  "goDecisionNoteKo": "[확인 필요] 실기 헤드셋 미확보로 XR-07a/XR-07b 미완료. S1 Go(V-05) 시점까지 헤드셋 미확보 시 에뮬레이터 결과만 존재함을 한계로 명시합니다."
}
```

> 위 예시는 지면상 `checks` 배열의 첫 번째 항목만 발췌했다. 실제 저장 파일에는 4절의 12개 체크 ID가 모두 포함되어야 하며(`createUnverifiedHardwareEvidenceTemplate()`로 자동 생성 가능), 검증기가 누락된 체크를 자동으로 차단한다.

---

## 7. `docs/research/xr-headset-test.md` 기록 양식 (XR-07a용)

실기 시험 완료 시 `docs/research/xr-headset-test.md`에 아래 섹션을 그대로 채워 기록한다.

```markdown
# XR 헤드셋 실기 조립 테스트 결과 (XR-07a)

- 시험 일시: [확인 필요]
- 시험자: [확인 필요]
- 기종 / OS / 브라우저: [확인 필요]
- 접속 경로: `lan-https` / `adb-reverse` ([확인 필요])
- 검증 커밋: [확인 필요]
- 증거 JSON: [확인 필요]
- 통합 시연 영상(4륜차 조립 + 음성 수정 1건): [확인 필요]

## 측정 요약

| 항목 | 실측값 | 비고 |
|---|---|---|
| 4륜차 조립 총 소요 시간 | [확인 필요] s | 차체 + 바퀴 4개 |
| 음성 수정 완료 건수 | [확인 필요] 건 | PTT → 확인 → 실행 |
| 실기 평균 프레임률 (mean FPS) | [확인 필요] fps | OVR Metrics / 실기 측정 |
| 프레임 시간 p50 / p99 | [확인 필요] ms / [확인 필요] ms | |
| 손 추적 이탈 횟수 | [확인 필요] 회 | |
| Core Hub 왕복 지연 | [확인 필요] ms | |
| 로컬 STT 종단 지연 | [확인 필요] ms | |

## 막힌 지점 및 결함 목록 (XR-07b 연계)

| ID | 심각도 | 체크 ID | 증상 및 재현 절차 | 조립 차단 | 이슈 / 수정 PR |
|---|---|---|---|---|---|
| - | - | - | [확인 필요] | - | - |
```
