# XR 헤드셋 접속 절차서 (XR-01c)

> **대목표:** G1 — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다.
> **핵심 가치:** **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.
> **실기 검증 상태:** **[확인 필요]** — A0-07 헤드셋이 아직 미확보 상태(`docs/decisions/headset.md`)이므로, 본 절차서는 데스크톱·에뮬레이터와 `apps/studio/src/xr/headset/` 단위 진단 기준으로 작성되었으며 실기 접속·프레임률 검증은 헤드셋 확보 후(XR-07 / XR-07a) 수행한다.

---

## 1. 왜 별도 접속 경로가 필요한가

1. **WebXR 보안 컨텍스트(Secure Context) 요구:** 브라우저는 `https://` 또는 루프백(`http://localhost`, `http://127.0.0.1`)에서만 `navigator.xr`을 노출한다. 같은 Wi-Fi라도 `http://192.168.x.x:5173`으로 열면 헤드셋 브라우저에서 WebXR이 차단된다.
2. **혼합 콘텐츠(Mixed Content) 차단:** `https://` Studio 페이지에서 평문 `ws://` Core Hub로 WebSocket을 열면 헤드셋 브라우저가 연결을 차단한다. 따라서 원격 HTTPS 페이지에서는 Core Hub도 `wss://`로 노출해야 한다.
3. **Core Hub 기본 보안 정책 (`Hub.serve`):** `packages/engine/src/kinetra_engine/protocol/server.py`의 `Hub.serve`는 인증이 없는 로컬 프로세스 보호를 위해
   - 기본 `host="127.0.0.1"`에 바인딩하며, 루프백 외 주소는 `allow_remote=True` 없이 거부한다.
   - 브라우저 클라이언트는 `allowed_origins`에 명시된 `Origin`만 허용하고 나머지는 HTTP `403`으로 거부한다.
   - `ssl` 인자로 TLS 컨텍스트를 넘겨 `wss://`를 제공할 수 있다.

---

## 2. 경로 선택 기준

| 경로 | 권장 상황 | 장점 | 주의 사항 |
|---|---|---|---|
| **A. HTTPS 터널** (Tailscale Serve / Cloudflare Tunnel) | 가장 빠른 첫 연결, Wi-Fi 방화벽 회피 | 공인 TLS 인증서 자동 발급 — 헤드셋에 CA 설치 불필요 | 외부/테일넷 경유로 LAN 직결 대비 지연이 약간 늘 수 있음 |
| **B. LAN HTTPS** (`mkcert` + 로컬 Wi-Fi) | 저지연 반복 작업, 오프라인 LAN | 동일 Wi-Fi 내 최저 지연, 외부 네트워크 불필요 | `mkcert` 루트 CA를 헤드셋에 신뢰 등록하거나 인증서 예외 허용 필요 |
| **C. USB `adb reverse`** (Meta Quest / Android XR 유선) | 인증서 설정 없이 즉시 시험 | `http://localhost:5173` + `ws://127.0.0.1:8799`가 보안 컨텍스트로 동작 | USB-C 케이블 연결 및 개발자 모드(ADB) 필요 |

---

## 3. 경로 A — HTTPS 터널 (권장 첫 연결)

### 3.1 Tailscale Serve 예시 (창업자 PC + 헤드셋 동일 Tailnet 또는 MagicDNS HTTPS)

1. 창업자 PC에서 Studio 개발 서버 실행:
   ```bash
   pnpm --filter @kinetra/studio dev --host 127.0.0.1 --port 5173
   ```
2. Core Hub 문서 채널을 터널 HTTPS 오리진 허용과 함께 실행 (예: 프로젝트 `studio`, 포트 `8799`):
   ```bash
   uv run python -m kinetra_engine.mcp \
     --project <프로젝트>.kinetra.json \
     --id studio \
     --port 8799 \
     --allowed-origin https://<머신명>.<tailnet>.ts.net
   ```
3. Tailscale Serve로 Studio(`/`)와 Core Hub WebSocket(`/ws`)을 HTTPS/WSS로 프록시:
   ```bash
   tailscale serve --bg --set-path / http://127.0.0.1:5173
   tailscale serve --bg --set-path /ws http://127.0.0.1:8799
   ```
4. Studio의 **헤드셋 접속 경로(XR-01c)** 패널(`HeadsetConnectionPanel`)에서 `HTTPS 터널`을 선택하고 아래 주소로 페어링 URL을 생성한다:
   - Studio HTTPS 주소: `https://<머신명>.<tailnet>.ts.net`
   - Core Hub WSS 주소: `wss://<머신명>.<tailnet>.ts.net/ws`
   - 프로젝트 ID: `studio`
5. 생성된 페어링 URL(`https://<머신명>.<tailnet>.ts.net/?ws=wss%3A%2F%2F...&project=studio&transport=tunnel-https&pair=KNT-XXXX`)을 헤드셋 브라우저에서 연다.

### 3.2 Cloudflare Tunnel (`cloudflared`) 임시 터널 예시

임시 테스트용으로 `cloudflared tunnel --url http://127.0.0.1:5173`을 사용할 수 있으며, Core Hub의 `--allowed-origin`에는 발급된 `https://<random>.trycloudflare.com` 오리진을 정확히 넣는다.

---

## 4. 경로 B — LAN HTTPS (`mkcert` + 동일 Wi-Fi)

1. 창업자 PC의 LAN IP를 확인한다 (예: `192.168.0.10`).
2. `mkcert`로 로컬 CA와 LAN IP 인증서를 발급한다:
   ```bash
   mkcert -install
   mkcert 192.168.0.10 localhost 127.0.0.1
   ```
3. 헤드셋에 `mkcert -CAROOT`의 `rootCA.pem`을 신뢰할 수 있는 사용자 인증서로 설치한다.
   - 설치가 어렵다면 먼저 헤드셋 브라우저에서 Core Hub HTTPS 포트(`https://192.168.0.10:8799`)와 Studio(`https://192.168.0.10:5173`)를 열어 자체 서명 예외를 허용해야 `wss://` 핸드셰이크가 끊기지 않는다.
4. Studio를 LAN HTTPS로 실행하고(`--host 0.0.0.0 --port 5173` + 발급한 cert/key), Core Hub는 `Hub.serve("0.0.0.0", 8799, allowed_origins=["https://192.168.0.10:5173", None], allow_remote=True, ssl=ssl_ctx)`로 실행한다.
   - **주의:** Core Hub 문서 채널은 인증이 없으므로 신뢰하는 개인 LAN에서만 `allow_remote=True`를 사용하고, 작업 후 즉시 종료한다.
5. Studio 패널에서 `LAN HTTPS`를 선택하고 페어링 URL을 생성해 헤드셋 브라우저에서 연다:
   - Studio HTTPS 주소: `https://192.168.0.10:5173`
   - Core Hub WSS 주소: `wss://192.168.0.10:8799`

---

## 5. 경로 C — USB `adb reverse` (유선 디버깅 · Quest / Android XR)

1. 헤드셋을 USB-C로 창업자 PC에 연결하고 개발자 모드(ADB)를 켠다.
2. 포트 포워딩을 설정한다:
   ```bash
   adb reverse tcp:5173 tcp:5173
   adb reverse tcp:8799 tcp:8799
   ```
3. 창업자 PC에서 Studio(`http://localhost:5173`)와 Core Hub(`--port 8799 --allowed-origin http://localhost:5173`)를 실행한다.
4. 헤드셋 브라우저에서 `http://localhost:5173/?ws=ws%3A%2F%2F127.0.0.1%3A8799&project=studio&transport=adb-reverse`를 연다.

---

## 6. 접속 진단 및 문제 해결 (`apps/studio/src/xr/headset/`)

Studio의 `HeadsetConnectionPanel` → **연결 진단** 버튼(또는 `runHeadsetDiagnostics`)이 아래 항목을 자동 점검한다.

| 증상 / 진단 코드 | 원인 | 해결 방법 |
|---|---|---|
| `studio_secure_context` (차단) | 비루프백 `http://`로 접속해 `window.isSecureContext === false` | LAN HTTPS, HTTPS 터널, 또는 USB `adb reverse`로 전환 |
| `core_wss_mixed_content` (차단) | `https://` Studio에서 `ws://` Core Hub 연결 시도 | Core Hub를 `wss://`로 노출(TLS 또는 HTTPS 리버스 프록시) |
| `core_remote_loopback_trap` (차단) | 원격 Studio 주소인데 `?ws=ws://127.0.0.1:8799`로 지정됨 | 헤드셋에서 도달 가능한 LAN IP 또는 터널 `wss://` 주소로 변경 |
| `tls_certificate_trust` (주의/차단) | 자체 서명 `mkcert` 인증서를 헤드셋이 신뢰하지 않음 | 헤드셋에 `rootCA.pem` 설치, 예외 허용, 또는 공인 TLS 터널 사용 |
| `core_origin_mismatch` (차단 / HTTP 403) | `Hub.serve`의 `allowed_origins`에 Studio HTTPS 오리진 누락 | 패널의 **Origin 옵션 복사** 값(`--allowed-origin https://...`)을 Core Hub 실행 인자에 추가 |
| `timeout` / `unreachable` | PC 방화벽 차단 또는 PC·헤드셋이 서로 다른 Wi-Fi(게스트 격리) | 동일 Wi-Fi 확인, 방화벽에서 5173/8799 TCP 허용, 또는 HTTPS 터널 사용 |

---

## 7. 실기 검증 체크리스트 (`[확인 필요]` — A0-07 헤드셋 확보 후)

헤드셋이 확보되면 아래 항목을 실기에서 확인하고 결과를 `docs/research/xr-headset-test.md`(XR-07a)에 기록한다.

- [ ] `[확인 필요]` 헤드셋 브라우저에서 페어링 URL 열기 후 `window.isSecureContext === true` 및 `navigator.xr` 확인
- [ ] `[확인 필요]` `HeadsetConnectionPanel` 연결 진단에서 Studio 및 Core Hub(`hello` 프로토콜 v1) 모두 `reachable` 확인
- [ ] `[확인 필요]` `XRSessionControls`의 `VR 들어가기` 버튼으로 몰입형 세션 진입 및 동일 프로젝트 개정 번호 표시 확인
- [ ] `[확인 필요]` 데스크톱에서 편집한 부품 이동이 헤드셋 공유 장면에 실시간 반영되고, 헤드셋 종료 시 데스크톱 뷰로 깔끔하게 복귀하는지 확인
