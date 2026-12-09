# [I-01f] Web Speech API의 Meta Quest 브라우저 지원과 한국어 정확도 확인

- 이슈: `#495` (`[I-01f] Web Speech API의 Quest 브라우저 지원과 한국어 정확도 확인`, 에픽 `I-01` `#157`)
- 대목표: **G1** — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (`docs/plan/studio-plan.md` 4.3절)
- 핵심 가치:
  > **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.
- 관련 문서: `docs/decisions/stt.md` (I-01a), `docs/decisions/headset.md` (A0-07), `docs/architecture/client-adapter.md` (C4, I2, I6)
- 런타임 프로브 및 폴백 구현: `apps/studio/src/xr/voice/speech-probe.ts`, 테스트: `apps/studio/test/speech-probe.test.ts`
- 표기: 값 배지 `인용` `시뮬` `기본값` `추정`, **[확인 필요]** 아직 실기에서 재지 않은 사실. **실물 Meta Quest 헤드셋 미확보 상태(`docs/decisions/headset.md`)이므로 헤드셋 실기 측정값을 지어내지 않았으며, 실기 종속 항목은 모두 `[확인 필요]`로 남겼다.**

---

## 1. 결론 요약 (`stt.md` 결론 변경 여부)

1. **`docs/decisions/stt.md`(I-01a)의 결론("로컬 `faster-whisper` 주 경로 유지")은 바꾸지 않는다.** (`type:plan-change` 불필요)
2. 1차 공식 문서 근거(MDN, MDN `browser-compat-data`, W3C/WICG Web Speech API, Chromium API Keys, Meta Horizon OS 개발자 문서)와 Linux x86-64 Headless Chrome 145.0.7632.159 실측 프로브를 종합한 결과:
   - **Meta Quest Browser(`oculus`)는 `chrome_android` 업스트림을 미러링하는 Chromium/Blink 파생 브라우저**다(`인용`: MDN BCD `browsers/oculus.json`, Meta Browser Specs).
   - MDN `browser-compat-data`(`api/SpeechRecognition.json`, `인용`)에서 `SpeechRecognition.available()`, `SpeechRecognition.install()`, `SpeechRecognition.processLocally`는 **데스크톱 Chrome 139+에서만 지원**되며 **`chrome_android`는 `false`(미지원)**이고, **`oculus`(Meta Quest Browser)는 `chrome_android`를 미러링**한다.
   - Meta Horizon OS의 네이티브 Android `SpeechRecognizer` 문서(`인용`, 2026-12-06 갱신)에서도 **온디바이스 인식은 영어(`en-US`)만 지원**하고 한국어(`ko-KR`)는 클라우드 경로 전용이며, Quest Browser 웹 컨텍스트의 Web Speech API가 이를 노출하는지 여부와 한국어 인식률은 실기 미확보로 **`[확인 필요]`**다.
   - Chromium 파생 브라우저는 Google 전용 Speech API 키 없이 기본 원격 `SpeechRecognition` 백엔드를 안정적으로 사용할 수 없고(`인용`: Chromium API Keys), 원격 경로는 오디오를 외부 웹 서비스로 전송하므로(`인용`: MDN `SpeechRecognition`) I-01a의 프라이버시·오프라인·재현성 기준을 충족하지 못한다.
3. 이에 따라 Studio 런타임에는 **User-Agent 판별을 금지하고 런타임 기능 탐지(`probeWebSpeechSupport`)만으로 검사한 뒤, Web Speech API가 없거나 차단·온디바이스 미지원·실행 오류 시 즉시 서버 `faster-whisper` 경로로 안전하게 폴백하는 프로브/리졸버(`apps/studio/src/xr/voice/speech-probe.ts`)**를 추가했다.

---

## 2. 1차 출처 조사 결과

### 2.1 Meta Quest Browser 아키텍처와 기능 탐지 규칙

| 항목 | 1차 공식 문서 내용 | 출처 (`인용`) |
|---|---|---|
| 렌더링 엔진 | Meta Quest Browser는 Chromium(Blink) 렌더링 엔진을 사용하며 버전이 수시로 변한다. | [Meta Horizon OS: Browser specifications](https://developers.meta.com/vr/documentation/web/browser-specs/) (Updated 2026-07-21) |
| 기능 탐지 원칙 | **"Do not use the user-agent string for feature detection. Check each web API or mode before you show a feature that needs it."** UA 문자열의 `OculusBrowser/... Chrome/...` 토큰은 기능 계약이 아니다. | [Meta Horizon OS: Browser specifications](https://developers.meta.com/vr/documentation/web/browser-specs/) |
| BCD 업스트림 매핑 | `browsers/oculus.json`에서 `"name": "Quest Browser"`, `"type": "xr"`, `"upstream": "chrome_android"`, 최신 릴리스 `157.0` (Blink 157, 2026-11-18). | [MDN browser-compat-data `browsers/oculus.json`](https://raw.githubusercontent.com/mdn/browser-compat-data/main/browsers/oculus.json) |
| Web Speech API 공식 안내 여부 | Meta Quest Browser 웹 문서(`browser-specs`, `browser-audio` 등)에는 `SpeechRecognition` / Web Speech API 지원 보장이 명시되어 있지 않다. | [Meta Horizon OS: Browser specs](https://developers.meta.com/vr/documentation/web/browser-specs/), [Browser Audio Support](https://developers.meta.com/vr/documentation/web/browser-audio/) |

### 2.2 Web Speech API (`SpeechRecognition`, `processLocally`, `available()`) 호환성

MDN `browser-compat-data` (`api/SpeechRecognition.json`, `인용`) 기준 핵심 API 지원 현황:

| API | Desktop Chrome | Chrome Android (`chrome_android`) | Meta Quest Browser (`oculus`, mirrors `chrome_android`) | 비고 (`인용`) |
|---|---|---|---|---|
| `SpeechRecognition` (접두사 없음) | 139+ | `chrome` 미러 | `chrome_android` 미러 (`[확인 필요: 실기 동작]`) | SecureContext 필요 (`webaudio.github.io/web-speech-api`) |
| `webkitSpeechRecognition` | 33+ | `chrome` 미러 | `chrome_android` 미러 (`[확인 필요: 실기 동작]`) | 웹 서버(HTTPS/localhost) 경유 필요 |
| `SpeechRecognition.processLocally` | 139+ | **`false` (미지원)** | **`false` 미러 (미지원 추정; 실기 `[확인 필요]`)** | 미설정(`false`) 시 브라우저가 원격 서버로 오디오 전송 가능 |
| `SpeechRecognition.available()` | 139+ | **`false` (미지원)** | **`false` 미러 (미지원 추정; 실기 `[확인 필요]`)** | `Permissions-Policy: on-device-speech-recognition` 제어 대상; 미설치 시 프라이버시 마스킹으로 `"downloadable"` 반환 |
| `SpeechRecognition.install()` | 139+ | **`false` (미지원)** | **`false` 미러 (미지원 추정; 실기 `[확인 필요]`)** | 사용자 활성(transient activation) 필요 |
| `SpeechRecognition.phrases` | 142+ | **`false` (미지원)** | **`false` 미러** | 문맥 편향(contextual biasing)용 |

### 2.3 프라이버시·오프라인·Chromium 파생 브라우저 제약

1. **서버 전송 기본값 (`인용`)**:
   - MDN `SpeechRecognition`: *"On some browsers, speech recognition uses a server-based recognition engine by default. Your audio is sent to a web service for recognition processing, so recognition won't work offline unless you require on-device recognition using `processLocally`."*
   - W3C/WICG Web Speech API 3.2.5절: `processLocally`가 `false`(기본값)이면 음성 데이터가 원격 서버로 전송될 수 있다.
2. **Chromium 파생 브라우저의 Google API 키 제한 (`인용`)**:
   - Chromium 공식 문서 [API Keys](https://www.chromium.org/developers/how-tos/api-keys/): *"Many of the Google APIs used by Chrome are specific to Google and not intended for use in derived products."*
   - 따라서 Chromium을 기반으로 하는 Meta Quest Browser가 Google Chrome의 비공개 음성 인식 서버 키를 그대로 탑재하지 않을 수 있으며, 인터페이스가 존재하더라도 `start()` 시 `network` 또는 `service-not-allowed` 오류가 발생할 수 있다(실기 동작은 `[확인 필요]`).
3. **Meta Horizon OS 네이티브 OS 음성 인식의 한국어 온디바이스 한계 (`인용`)**:
   - [Meta Horizon OS: Speech recognition](https://developers.meta.com/vr/documentation/android-apps/speech-recognition/) (Updated 2026-12-06, Horizon OS v210+ Android 앱 기준):
     - 클라우드 인식은 영어와 한국어(`ko-KR`) 포함 23개 추가 언어를 지원한다.
     - **온디바이스 인식(Quest 3 / Quest 3S)은 영어(`en-US`)만 지원한다.** (*"On-device recognition supports English. Every English regional tag uses the `en-US` model."*)
     - 지원하지 않는 언어를 온디바이스 인식기에 요청하면 `ERROR_LANGUAGE_NOT_SUPPORTED`를 반환한다.
   - 설령 향후 Quest Browser가 OS 온디바이스 인식기에 연결되더라도(WICG 3.3.3절 OS-Provided Models), Horizon OS 자체 온디바이스 모델이 `ko-KR`을 지원하지 않으므로 오프라인 한국어 음성 명령 요구를 충족하지 못한다.

---

## 3. 확인한 범위와 미확인 범위 (`[확인 필요]`)

### 3.1 헤드셋 미확보 사유

- `docs/decisions/headset.md`(A0-07) 기록대로 물리 Meta Quest 헤드셋은 아직 **미확보(구매 예정)** 상태다.
- 따라서 본 이슈는 실기 측정값을 생성할 수 없으며, (1) 1차 공식 문서 근거 정리, (2) 원격 Linux 머신의 Chrome 145 런타임 프로브 실측, (3) Quest 실기 확보 즉시 실행할 수 있는 런타임 기능 탐지 및 서버 폴백 코드/테스트 작성까지 완료한다.

### 3.2 원격 Linux Chrome 145.0.7632.159 실측 프로브 결과 (데스크톱 Chromium 기준선)

- 실행 일시: 2026-12-10
- 실행 환경: 원격 Linux x86-64(`tacticall-rt05`), `Google Chrome 145.0.7632.159`, `--headless=new` 로컬 HTTP(`http://127.0.0.1:<port>/`, `isSecureContext === true`), 마이크 장치 없음
- **주의**: 이 결과는 데스크톱 Linux Chrome의 기준선 관측이며, **Meta Quest Browser 실기 결과가 아니다.**

| 프로브 항목 | Linux Headless Chrome 145 관측값 | Meta Quest Browser 실기 |
|---|---|---|
| `isSecureContext` | `true` (`127.0.0.1`) | `[확인 필요]` (LAN HTTPS / `adb reverse` 필요) |
| `typeof window.SpeechRecognition` | `"function"` (`true`) | `[확인 필요]` |
| `typeof window.webkitSpeechRecognition` | `"function"` (`true`, 동일 생성자) | `[확인 필요]` |
| `"processLocally" in new SpeechRecognition()` | `true` | `[확인 필요]` (BCD `chrome_android`=`false`) |
| `typeof SpeechRecognition.available` | `"function"` (`true`) | `[확인 필요]` (BCD `chrome_android`=`false`) |
| `typeof SpeechRecognition.install` | `"function"` (`true`) | `[확인 필요]` (BCD `chrome_android`=`false`) |
| `available({ langs: ["ko-KR"], processLocally: false })` | `"available"` | `[확인 필요]` |
| `available({ langs: ["ko-KR"], processLocally: true })` | `"downloadable"` (언어 팩 미설치/마스킹 상태) | `[확인 필요]` |
| `available({ langs: ["en-US"], processLocally: true })` | `"downloadable"` | `[확인 필요]` |
| `start()` (`lang="ko-KR"`, `processLocally=true`, 팩 미설치) | `onerror: "language-not-supported"` | `[확인 필요]` |
| `start()` (`lang="ko-KR"`, `processLocally=false`, 마이크/권한 없음) | `onerror: "not-allowed"` | `[확인 필요]` |
| 한국어(`ko-KR`) 한 문장 인식 결과 | 마이크·오디오 입력 없음으로 미실행 (`[확인 필요]`) | `[확인 필요]` |

관측 포인트:
- 데스크톱 Chrome 145에서도 `processLocally = true`로 `ko-KR` 언어 팩이 설치되지 않은 상태(`"downloadable"`)에서 `start()`를 호출하면 즉시 `language-not-supported` 오류가 발생하며, 원격 모드에서도 권한이 없으면 `not-allowed`로 실패한다.
- 따라서 런타임 폴백 계층은 `available()`이 `"available"`이 아닌 모든 상태(`"downloadable"`, `"downloading"`, `"unavailable"`, `"unsupported"`, `"error"`)와 `onerror` 이벤트(`not-allowed`, `service-not-allowed`, `language-not-supported`, `network`, `audio-capture`)를 일관되게 서버 `faster-whisper` 폴백으로 처리해야 한다.

### 3.3 `stt-results.json` 명령 10건 한국어 정확도 비교표 (`[확인 필요]`)

물리 Meta Quest 헤드셋과 실기 브라우저 음성 인식 실행 환경이 없으므로 `docs/decisions/stt-results.json`의 명령 10건(`cmd01`~`cmd10`)에 대한 Web Speech API(`ko-KR`) 측정값은 **기록하지 않았으며 `[확인 필요]`로 남긴다.** (`docs/decisions/stt-results.json`에 가짜/추정 텍스트나 CER/WER 수치를 넣지 않는다.)

| 방식 | 명령 10건 CER | 명령 10건 WER | 완전 일치 | 내용어 오류 | 상태 |
|---|---:|---:|---:|---:|---|
| Web Speech API (Meta Quest Browser, `ko-KR`, 원격) | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | 헤드셋 미확보(`headset.md`) |
| Web Speech API (Meta Quest Browser, `ko-KR`, `processLocally=true`) | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | `[확인 필요]` | BCD `chrome_android`=`false` + Horizon OS 온디바이스 영어 전용 + 헤드셋 미확보 |

실기 확보 후 `docs/decisions/stt-results.json`의 `systems`에 추가할 키 규격(측정 전에는 파일에 미기재):
- 키 이름: `"browser:quest-web-speech-ko-kr"` (원격/온디바이스 구분 시 `-local` 접미사)
- 필수 필드: `texts` (`cmd01`~`cmd10`), `wall_s` (`cmd01`~`cmd10`), `probe` (`probeWebSpeechSupport({ lang: "ko-KR" })` JSON 출력), `headset_os_version`, `browser_version`

---

## 4. 런타임 기능 탐지 및 서버 폴백 구현

- 구현 파일: `apps/studio/src/xr/voice/speech-probe.ts`
- 테스트 파일: `apps/studio/test/speech-probe.test.ts`

핵심 동작:
1. **`probeWebSpeechSupport({ env, lang = "ko-KR" })`**:
   - UA 문자열 분기를 전혀 쓰지 않고(`Browser specifications` 준수), `isSecureContext`, `SpeechRecognition` / `webkitSpeechRecognition` 생성자 존재 여부, 인스턴스의 `"processLocally" in instance`, 정적 메서드 `available()` / `install()` 존재 여부, `available({ langs: [lang], processLocally: true/false })`, 마이크 권한 상태를 검사한다.
   - `install()`이나 `start()`를 자동 호출하지 않으므로 불필요한 권한 팝업·오디오 녹음·외부 전송이 발생하지 않는다.
   - 결과에 항상 `questKoreanAccuracyStatus: "[확인 필요]"`를 명시해 기능 탐지가 한국어 실기 정확도를 보증하지 않음을 드러낸다.
2. **`resolveSTTBackend(probe, { serverClient, allowExperimentalOnDeviceWebSpeech, webSpeechClient })`**:
   - 기본값(`allowExperimentalOnDeviceWebSpeech: false`)에서는 I-01a 결정에 따라 **항상 서버 `faster-whisper` (`local-faster-whisper`)를 선택**한다.
   - 실험적 온디바이스 Web Speech를 명시적으로 켠 경우에도 `probe.onDeviceReady === true`이고 `webSpeechClient`가 제공된 때만 사용하며, API 부재·비보안 컨텍스트·`processLocally` 미지원·`available()` 미설치/미지원·권한 거부 등 모든 조건에서 서버 `faster-whisper`로 깨끗하게 폴백한다.
3. **`createFallbackSTTClient(...)`**:
   - 실험적 Web Speech 경로가 실행 도중 `not-allowed`, `service-not-allowed`, `language-not-supported`, `network`, `audio-capture` 등 오류를 던져도 즉시 `classifyWebSpeechRuntimeError`로 분류하고 `onFallback` 콜백을 알린 뒤 `primaryServerClient.transcribe(...)`로 재시도해 음성 입력이 끊기지 않게 한다.

---

## 5. 헤드셋 확보 후 실기 확인 체크리스트 (XR-04 / XR-07a 연계)

Meta Quest 3 / 3S 실기가 확보(`docs/decisions/headset.md`)되면 Chrome DevTools 원격 디버깅(`developers.meta.com/vr/documentation/web/browser-remote-debugging/`)으로 Studio 페이지에 연결해 아래 순서로 `[확인 필요]`를 닫는다.

1. HTTPS(LAN HTTPS 또는 `adb reverse` localhost) 컨텍스트에서 `await probeWebSpeechSupport({ lang: "ko-KR" })` 실행 및 JSON 결과 저장.
2. `hasSpeechRecognition`, `hasWebkitSpeechRecognition`, `hasProcessLocallyProperty`, `localAvailability`, `remoteAvailability` 실측값을 본 문서 3.2절 표에 기입.
3. Web Speech가 실제로 동작한다면 `docs/decisions/stt-results.json`의 `cmd01`~`cmd10` 10문장을 `lang = "ko-KR"`로 실행해 텍스트·응답 시간·CER/WER(`kinetra_engine.stt.score`)을 기록하고, 동작하지 않거나 `service-not-allowed`/`network`로 실패하면 해당 에러 코드와 스크린샷을 기록.
4. 만약 Quest 온디바이스 `ko-KR`이 오프라인에서 동작하고 정확도·지연이 로컬 `faster-whisper`보다 유의미하게 우수할 때에만 `type:plan-change` 이슈를 열어 `docs/decisions/stt.md` 재검토를 제안한다.

---

## 6. 근거 목록 (`인용`)

- Meta Horizon OS Developers, *Browser specifications* (Updated 2026-07-21): <https://developers.meta.com/vr/documentation/web/browser-specs/>
- Meta Horizon OS Developers, *Speech recognition (Android apps on Meta Horizon OS)* (Updated 2026-12-06): <https://developers.meta.com/vr/documentation/android-apps/speech-recognition/>
- Meta Horizon OS Developers, *Browser Audio Support* (Updated 2025-01-14): <https://developers.meta.com/vr/documentation/web/browser-audio/>
- MDN Web Docs, *SpeechRecognition*: <https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition>
- MDN Web Docs, *SpeechRecognition: processLocally property*: <https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/processLocally>
- MDN Web Docs, *SpeechRecognition: available() static method*: <https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/available_static>
- MDN Web Docs, *SpeechRecognitionErrorEvent: error property*: <https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognitionErrorEvent/error>
- MDN `browser-compat-data`, `api/SpeechRecognition.json`: <https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/SpeechRecognition.json>
- MDN `browser-compat-data`, `browsers/oculus.json`: <https://raw.githubusercontent.com/mdn/browser-compat-data/main/browsers/oculus.json>
- W3C / WICG, *Web Speech API* (Draft Community Group Report, 2026-10-27): <https://webaudio.github.io/web-speech-api/>
- The Chromium Projects, *API Keys*: <https://www.chromium.org/developers/how-tos/api-keys/>
