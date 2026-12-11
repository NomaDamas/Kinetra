# 결정: PyAV 휠의 GPL 구성요소 배포 결정 (I-01c)

- 상태: **확정 — 서버 전용 내부 서비스 (옵션 1, GPL PyAV 휠 클라이언트 미배포).** 작성일: 2026-12-10 · **창업자 승인 반영일: 2026-12-11** (`창업자 승인(채팅, 2026-12-11)`; 승인 기록이며 공식 법률 자문 완료가 아님, 외부 법률 검토 `[확인 필요]`). 이슈 #490, #798, 부모 I-01 #157, 선행 I-01a #158 (PR #483).
- 대목표·핵심 가치: **G1** — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. / **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과 가져온 에셋은 배지로 구분한다.
- 관련 파일: [`docs/decisions/stt.md`](stt.md) 5절, `assets/LEDGER.csv`(`dep-av-18.1.0`, `dep-faster-whisper-1.2.1`, `dep-ctranslate2-4.9.0`), `packages/engine/pyproject.toml`, `packages/engine/src/kinetra_engine/stt/transcriber.py`, `packages/engine/tests/test_pyav_license_policy.py`.
- **주의 (법률 자문 아님):** 이 문서는 실제 설치된 PyAV 휠의 바이너리·빌드 플래그·링크 관계를 사실대로 조사하고 기술적 배포 선택지를 정리한 엔지니어링 기록이며 공식 법률 자문이 아니다. 상업 재배포 전 외부 법률 검토와 창업자 서명이 필요하다 **`[확인 필요]`**.

---

## 1. 요약 및 권고안

1. **관측된 사실 (실제 설치된 Linux x86-64 휠 `av-18.1.0-cp311-abi3-manylinux_2_28_x86_64.whl`):**
   - `av` 패키지 메타데이터(`METADATA`)는 `License-Expression: BSD-3-Clause`만 적고, 번들 FFmpeg 7개 공유 라이브러리(`libavutil`, `libavcodec`, `libavformat`, `libavdevice`, `libavfilter`, `libswscale`, `libswresample`)는 모두 `*_license() == "LGPL version 3 or later"`를 반환하며 `--enable-gpl` 없이 `--enable-version3`만 켜져 있다.
   - 그러나 동일한 휠의 `av.libs/`에 **`libx264-d6533a8d.so.165` (2,177,713 B)**와 **`libx265-f5385bb8.so.216` (20,591,817 B)**가 함께 들어 있고, `libavcodec_configuration()`에 **`--enable-libx264 --enable-libx265`**가 켜져 있으며, `readelf -d` / `ldd` 및 `import av` 뒤 `/proc/self/maps`에서 `libavcodec-5e6b81c2.so.62.28.102`가 두 GPL-2.0-or-later 라이브러리를 `DT_NEEDED`로 직접 동적 링크함이 확인됐다.
   - `kinetra_engine.stt`는 비디오 코덱을 전혀 쓰지 않으나(오디오 컨테이너 디코딩 전용, `AUDIO_FORMATS`), `transcriber._decode()`가 `import av`를 실행하거나 `faster_whisper`를 임포트하는 순간(`faster_whisper/__init__.py` → `audio.py` 최상위 `import av`) `libx264`/`libx265`가 프로세스 주소 공간에 매핑된다.
   - 반면 `kinetra_core`, `kinetra_engine`, `kinetra_engine.stt` 모듈 임포트만으로는 `av`가 로드되지 않는다(지연 임포트 격리 확인).
2. **확정 배포 경로 (창업자 승인(채팅, 2026-12-11)):**
   - **최종 결정 — 옵션 1(서버 전용 내부 서비스):** PyAV 휠(`av==18.1.0`, `libx264`/`libx265` GPL-2.0-or-later 포함)은 **개발 환경(`uv sync`) 및 자체 호스팅 서버 내부 서비스 전용**으로만 실행하며, **클라이언트·설치 프로그램·배포 컨테이너·오프라인 번들 등 외부 배포물에는 절대 포함·배포하지 않는다**.
   - **자동 라이선스 정책 가드 유지:** `packages/engine/tests/test_pyav_license_policy.py`가 `redistributed_artifact` 대상에 대해 GPL 구성요소(`--enable-gpl`, `--enable-libx264`, `--enable-libx265`, `libx264*`, `libx265*`)를 즉시 차단(fail-closed)하고, `av` 임포트를 `kinetra_engine/stt/transcriber.py` 내부 지연 임포트로 격리한다.
   - **향후 외부 배포물 전환 조건:** 추후 로컬 설치형·외부 배포 아티팩트를 생성할 때는 사전에 옵션 3(**클라이언트 Web Audio API → WAV/PCM 전송 + 코어 `wave`/`scipy` PCM 디코딩 + `av` 제거**)을 1순위, 옵션 2(**LGPL-only PyAV 자체 빌드**)를 2순위로 전환한다.
   - **GPL 링크 수용(옵션 4 / 이슈 #490 선택지 C)은 영구 비채택:** `docs/plan/studio-plan.md` 5.1절·15.2절("GPL 코드는 링크하지 않는다") 및 `docs/process/rea-policy.md` 원칙을 유지한다.
3. **창업자 최종 배포 서명:** **승인 완료 — `창업자 승인(채팅, 2026-12-11)`** (서버 전용 내부 서비스 확정, GPL PyAV 휠 클라이언트 미배포). 외부 상업 재배포 전 법률 검토는 여전히 **`[확인 필요]`**로 유지한다.

---

## 2. 실제 설치 휠 감사 기록 (`tacticall-rt05`)

모든 수치는 2026-12-10 원격 Linux 호스트에서 현재 워크스페이스 `.venv`(`uv sync --locked`)를 직접 실행해 관측한 값이다(`시뮬`/직접 측정; 추정 없음).

### 2.1 측정 환경 (실측)

| 항목 | 실측값 |
|---|---|
| 호스트 커널/아키텍처 | `Linux gajet-System-Product-Name 7.0.0-31-generic #31~24.04.1-Ubuntu SMP PREEMPT_DYNAMIC ... x86_64` |
| CPU / 메모리 | Intel Core i7-7700 @ 3.60GHz (8 logical CPUs), RAM 31 GiB, Swap 8.0 GiB |
| 측정 시점 부하 (`uptime`) | 1차: `load average: 7.59, 8.46, 7.11` / 2차: `5.96, 7.45, 6.92` (정적 바이너리·심볼·플래그 검사이므로 부하에 비의존) |
| Python 런타임 | CPython `3.12.3` (`[GCC 13.3.0]`, `Linux-7.0.0-31-generic-x86_64-with-glibc2.39`) |
| 설치된 PyAV 휠 | `av == 18.1.0`, wheel tag `cp311-abi3-manylinux_2_28_x86_64` (`uv.lock` 고정 휠 sha256: `8a032e8d8ebc73dec079364b9b4a6837638a2d106e8472314e685ffbf163e700`, 크기 35,786,210 B; sdist sha256: `47bfc286e1bc9de7ab4681fc2b575cd2460a66919d31ffe1bd5aa54fae531a28`) |
| `av` 의존 경로 (`uv.lock`) | `kinetra-engine` (`av>=11,<19`, `faster-whisper==1.2.1` 호환 상한), `faster-whisper 1.2.1` (`av>=11`) — 단 두 곳만 `av`에 의존 |
| 시스템 `ffmpeg` | 미설치 (`which ffmpeg` 없음) |

> 참고: macOS arm64 휠(`av-18.1.0-cp311-abi3-macosx_14_0_arm64.whl`, `uv.lock` sha256 `b30a4e8d934558e19602b68998a4d9ac9f250fa0dacef216f7e8e40153b13316`)과 Windows 휠의 런타임 검사는 이 Linux 호스트에서 재실행하지 않았다. macOS arm64 휠의 `otool -L` 확인은 선행 PR #483(`docs/decisions/stt.md` 5절, `assets/LEDGER.csv` `dep-av-18.1.0`)에 기록돼 있으며, Windows 휠의 번들 구성은 `[확인 필요]`다.

### 2.2 `av.library_versions` 및 FFmpeg 라이브러리 라이선스·빌드 플래그 (실측)

`uv run python`으로 `av.library_versions`와 각 공유 라이브러리의 `*_license()`, `*_configuration()` 심볼을 직접 호출한 결과다.

| 라이브러리 | `av.library_versions` | 실제 파일명 (`av.libs/`) | 크기 (bytes) | `*_license()` 반환값 | `--enable-gpl` | `--enable-version3` | `--enable-nonfree` |
|---|---|---|---|---|---|---|---|
| `libavutil` | `(60, 26, 102)` | `libavutil-5809ad29.so.60.26.102` | 1,107,705 | `LGPL version 3 or later` | 없음 (`False`) | **있음 (`True`)** | 없음 (`False`) |
| `libavcodec` | `(62, 28, 102)` | `libavcodec-5e6b81c2.so.62.28.102` | 18,795,033 | `LGPL version 3 or later` | 없음 (`False`) | **있음 (`True`)** | 없음 (`False`) |
| `libavformat` | `(62, 12, 102)` | `libavformat-4639def2.so.62.12.102` | 2,983,097 | `LGPL version 3 or later` | 없음 (`False`) | **있음 (`True`)** | 없음 (`False`) |
| `libavdevice` | `(62, 3, 102)` | `libavdevice-d91b4e17.so.62.3.102` | 123,897 | `LGPL version 3 or later` | 없음 (`False`) | **있음 (`True`)** | 없음 (`False`) |
| `libavfilter` | `(11, 14, 102)` | `libavfilter-b5da520e.so.11.14.102` | 5,464,473 | `LGPL version 3 or later` | 없음 (`False`) | **있음 (`True`)** | 없음 (`False`) |
| `libswscale` | `(9, 5, 102)` | `libswscale-88e9f973.so.9.5.102` | 2,017,409 | `LGPL version 3 or later` | 없음 (`False`) | **있음 (`True`)** | 없음 (`False`) |
| `libswresample` | `(6, 3, 102)` | `libswresample-f0bc92fc.so.6.3.102` | 154,433 | `LGPL version 3 or later` | 없음 (`False`) | **있음 (`True`)** | 없음 (`False`) |

`libavcodec_configuration()` 전체 출력 (원문 그대로):

```text
--disable-static --enable-shared --libdir=/tmp/vendor/lib --prefix=/tmp/vendor --disable-programs --disable-doc --disable-libxml2 --disable-lzma --disable-libtheora --disable-libfreetype --disable-libfontconfig --disable-libbluray --disable-libopenjpeg --disable-mediafoundation --enable-version3 --enable-alsa --enable-gnutls --enable-libdav1d --enable-libmp3lame --enable-libopencore-amrnb --enable-libopencore-amrwb --enable-libopus --enable-libsvtav1 --enable-libvpx --enable-libwebp --enable-libxcb --enable-zlib --enable-libx264 --enable-libx265 --enable-nvenc --enable-nvdec --enable-amf --enable-libvpl --disable-encoder='avui,dca,mlp,opus,s302m,sonic,sonic_ls,truehd' --disable-decoder=sonic --disable-libjack --disable-indev=jack --disable-filter=gfxcapture
```

### 2.3 GPL 공유 라이브러리 번들 및 동적 링크 증거 (실측)

- `av.libs/` 총 32개 `.so` 파일, 합계 **74,616,104 B (71.16 MiB)**.
- GPL-2.0-or-later 코덱 공유 라이브러리 2종이 `av.libs/`에 포함되고 `libavcodec`에 직접 링크된다(`readelf -d libavcodec-5e6b81c2.so.62.28.102`의 `DT_NEEDED`):
  - `libx264-d6533a8d.so.165`: `2,177,713 B` (2.08 MiB), `sha256:5587d2d060914e2e52694e35703a7c8f20f3143eafa956706e089049df3b580b`
  - `libx265-f5385bb8.so.216`: `20,591,817 B` (19.64 MiB), `sha256:e304e1b3b6367e902837b9a00d0bc5b90d83a70e1fbb69b27f34d8c970c4b765`
  - `libavcodec-5e6b81c2.so.62.28.102`: `18,795,033 B` (17.92 MiB), `sha256:d0f0b65dd8d194278309dce64a9661040f0f7bd77d0d20733a0d7a06bdb26a5b`
- 등록된 코덱(`av.codecs_available` 557개 중): `libx264`, `libx264rgb`, `libx265`가 모두 활성 인코더로 노출된다(`av.Codec("libx264", "w")`, `av.Codec("libx265", "w")` 성공).
- 런타임 메모리 매핑(`/proc/self/maps`):
  - `import kinetra_core; import kinetra_engine; import kinetra_engine.stt` 직후 → `av in sys.modules == False`, `av.libs` 매핑 0건.
  - `import av` 또는 `import faster_whisper` 직후 → `av.libs/` 32개 전체(`libx264-d6533a8d.so.165`, `libx265-f5385bb8.so.216` 포함)가 프로세스 주소 공간에 매핑된다.
- 메타데이터·SBOM 누락 주의:
  - `av-18.1.0.dist-info/METADATA`에는 `License-Expression: BSD-3-Clause`만 기재돼 있고 FFmpeg/libx264/libx265 라이선스 전문이나 고지가 휠에 포함돼 있지 않다.
  - `av-18.1.0.dist-info/sboms/auditwheel.cdx.json`에는 AlmaLinux 시스템 RPM(`libxcb`, `libXau`, `libdrm`) 6개만 기재되고 `/tmp/vendor/lib`에서 빌드된 FFmpeg·`libx264`·`libx265`는 SBOM에 나타나지 않는다.
  - 따라서 메타데이터나 `auditwheel` SBOM만 자동 스캔하는 도구는 이 GPL 링크를 **놓친다**. 실제 공유 라이브러리(`av.libs/`)와 `libavcodec_configuration()` 검사(`test_pyav_license_policy.py`)가 반드시 필요하다.

### 2.4 왜 `--enable-gpl`이 없는데도 GPL 문제인가?

- FFmpeg 상류 configure는 원래 `--enable-libx264`/`--enable-libx265`에 `--enable-gpl`을 요구하지만, PyAV 휠 빌더(`pyav-ffmpeg`)는 상업 라이선스 예외 전제 아래 configure 검사를 우회해 `--enable-version3`만으로 빌드하면서도 `libx264`/`libx265`를 동적 링크한다(PyAV-Org/PyAV#2270, `인용`).
- Kinetra는 VideoLAN/MulticoreWare와 별도 상업 x264/x265 라이선스 계약을 맺지 않았다. 따라서 Kinetra가 이 PyAV 휠을 외부 사용자에게 재배포(설치 프로그램, 컨테이너 이미지, 오프라인 패키지 등)하면 **GPL-2.0-or-later(및 `--enable-version3`으로 인한 LGPL-3.0-or-later + GPL-3.0 호환성 충돌 여부 포함 `[확인 필요: 법률 검토]`)** 의무가 발생한다.
- 특히 `avcodec_license()`가 `LGPL version 3 or later`를 반환하는 상태(LGPLv3)와 `libx264`/`libx265`(GPLv2-or-later → 결합 시 GPLv3로 해석 가능 여부 및 `av.libs/`의 LGPLv3/Apache-2.0/BSD 구성요소와의 결합 의무)를 포함해, **외부 재배포 시 이 PyAV 휠을 그대로 번들하지 않는 것이 가장 안전하다**.

---

## 3. 코드베이스 결합도 분석 (전환 비용의 사실 근거)

1. **Kinetra 내부의 `av` 사용처는 단 한 곳이다:**
   - `packages/engine/src/kinetra_engine/stt/transcriber.py:143` (`_decode()` 내부 지연 임포트).
   - 역할: 입력 오디오 바이트/파일을 `16 kHz mono float32` NumPy 배열로 디코딩·리샘플링하고 25 MiB / 60초 한도와 화이트리스트(`AUDIO_FORMATS`)를 강제한다.
   - `packages/engine/tests/test_stt.py` 3곳은 테스트용 컨테이너 생성·모킹에만 `av`를 쓴다.
2. **숨은 결합 — `faster-whisper==1.2.1` 자체가 `av>=11`에 강하게 묶여 있다(실측 확인):**
   - `faster_whisper` 패키지 메타데이터 `Requires-Dist`에 `av>=11`이 필수 의존성으로 선언돼 있다.
   - `faster_whisper/__init__.py` 1행이 `from faster_whisper.audio import decode_audio`를 실행하고, `faster_whisper/audio.py` 15행이 최상위 `import av`를 실행한다.
   - 따라서 `Transcriber._decode()`만 `wave`/`scipy`로 바꿔도, `WhisperModel`을 `faster_whisper`에서 그대로 임포트하면 **여전히 `av`와 `libx264`/`libx265`가 로드된다**.
   - 즉 **옵션 3(PyAV 완전 제거)을 실제 배포에서 달성하려면** 다음 중 하나가 함께 필요하다:
     - (3a) `faster-whisper` 대신 `ctranslate2.models.Whisper` + `tokenizers` + `onnxruntime`(Silero VAD)를 직접 호출해 `av` 의존성을 완전히 제거한다(`kinetra_engine/stt/transcriber.py` 내부 구현만 교체, 공개 `Transcript` 계약은 불변), 또는
     - (3b) `faster-whisper` 의존을 유지하되 설치 단계에서 `av`를 LGPL-only 휠(옵션 2)로 교체한다.
3. **기존 워크스페이스에 이미 있는 허용 라이선스 오디오/수치 도구:**
   - Python 표준 라이브러리 `wave` (PSF-2.0): 무압축 PCM WAV 디코딩(외부 의존성 0).
   - `scipy==1.18.1` (`BSD-3-Clause`, 이미 `uv.lock`과 `assets/LEDGER.csv` `dep-scipy-1.18.1`에 등록됨): `scipy.io.wavfile.read` 및 `scipy.signal.resample_poly`로 고품질 다상 리샘플링 가능.
   - `soundfile`(BSD-3-Clause, `libsndfile` LGPL-2.1-or-later)는 현재 워크스페이스에 미설치(`NOT INSTALLED`).

---

## 4. 배포 선택지 비교

이슈 #490의 선택지 A~D와 요청된 세 배포 아키텍처를 대응시켜 정리한다.

| 선택지 | 이슈 #490 대응 | 배포 모델 / 기술 내용 | GPL 구성요소 노출 | 지원 오디오 형식 | 엔지니어링·유지 비용 | V5 / 계획 5.1절 부합 |
|---|---|---|---|---|---|---|
| **옵션 1. 서버 전용 내부 서비스 (재배포 금지 + 개발 전용 유지)** | 선택지 D (현 단계 운용) | PyAV 휠은 개발(`uv sync`) 및 자체 호스팅 서버 내부 프로세스에서만 실행하고, 설치 프로그램·배포 컨테이너·클라이언트 번들로 외부 재배포하지 않음. | 외부 배포물에는 **미포함**(GPL-2.0/3.0은 내부 실행·네트워크 서비스에 소스 공개 의무를 부과하지 않음; AGPL 아님 `[확인 필요: 법률 검토]`). 단, 로컬 설치형·온프레미스 배포 시 즉시 불가. | 현재 전체(`wav, flac, mp3, ogg, webm/opus, m4a, aac`) | 낮음(즉시 적용). 단, 첫 외부 배포물 생성 시 옵션 2 또는 3으로 반드시 전환 필요. | **임시 부합** (재배포 금지 가드 + `LEDGER.csv` 명시 조건부). |
| **옵션 2. LGPL-only PyAV 자체 빌드 (`--disable-libx264 --disable-libx265`)** | 선택지 A | PyAV + FFmpeg를 `--enable-shared --disable-static --disable-gpl --disable-libx264 --disable-libx265`(및 오디오 디코딩에 불필요한 비디오 인코더 비활성화)로 자체 빌드해 사설 wheelhouse에서 공급. | **GPL 제거.** FFmpeg는 LGPL-2.1-or-later(또는 `--enable-version3` 시 LGPL-3.0-or-later)로만 남음. 동적 링크 유지 + LGPL 고지·재링크 요건 준수. | 현재 전체(`wav, flac, mp3, ogg, webm/opus, m4a, aac`) 유지. `faster-whisper` 수정 불필요. | **중~높음:** Linux x86-64 / macOS arm64 / Windows x64 교차 빌드 CI와 보안 패치 유지 필요. | **부합** (GPL 링크 없음, LGPL 동적 링크 고지 의무는 준수 필요). |
| **옵션 3. `wave` / `scipy` / `soundfile` PCM 전용 경로 (PyAV 비번들)** | 선택지 B | 브라우저 클라이언트(`apps/studio`, Web Audio API `AudioContext.decodeAudioData` / `AudioWorklet`)가 녹음을 16 kHz mono PCM WAV로 인코딩해 코어에 전송. 코어는 `wave` + `scipy.signal.resample_poly`(또는 FLAC/OGG 필요 시 `soundfile`, `libsndfile` LGPL-2.1)로 디코딩하고, `ctranslate2.models.Whisper` 직접 호출(또는 `av` 없는 경량 래퍼)로 `av` 의존 완전 제거. | **GPL 완전 제거** (`av` 미설치, `libx264`/`libx265` 부재, 휠 용량 71 MiB 절감). `wave`/`scipy`만 쓰면 BSD/PSF만 남음(`soundfile` 추가 시 `libsndfile` LGPL-2.1 동적 링크). | **WAV(PCM)** 기본 (`soundfile` 추가 시 FLAC/OGG Vorbis/Opus 가능; MP3/M4A/AAC는 클라이언트 디코딩 필요 `[확인 필요: 브라우저별 MediaRecorder/decodeAudioData 호환성]`). | **중간:** 클라이언트 PCM 변환 + 코어 `WhisperModel` 직접 래핑(Silero VAD + CTranslate2) 구현 1회 필요. 이후 네이티브 FFmpeg 빌드 유지비 0. | **최선 부합** (GPL·LGPL FFmpeg 빌드 유지 부담 모두 제거). |
| **옵션 4. GPL-2.0/3.0 수용 (비권고)** | 선택지 C | 공식 PyAV 휠을 그대로 외부 배포물에 포함하고 코어 전체를 GPL 호환 조건으로 배포. | **GPL 전파** (코어·결합 배포물 소스 공개 의무 발생). | 현재 전체 | 빌드 작업 0, 대신 제품 라이선스·사업 모델 근본 변경. | **불부합** (`studio-plan.md` 5.1절 "GPL 코드는 링크하지 않는다"와 충돌). |

> **관련 참고 (`dep-ctranslate2-4.9.0`):** `docs/decisions/stt.md`와 `assets/LEDGER.csv`에 이미 기록된 대로 `ctranslate2` Linux x86-64 휠에는 Intel oneMKL(`LicenseRef-Intel-ISSL`, 바이너리 재배포 허용 + 고지문 재현 의무)과 `libgomp`(`GPL-3.0-or-later WITH GCC-exception-3.1`)가 들어 있다. 이 항목은 이슈 #490 범위대로 원장에 기록돼 있으며 외부 배포물 생성 시 고지문(`CREDITS.md` / 제3자 고지)에 포함한다.

---

## 5. 자동 라이선스 준수 가드 (`test_pyav_license_policy.py`)

이슈 #490이 닫힌 뒤에도 다음 회귀가 CI에서 즉시 드러나도록 `packages/engine/tests/test_pyav_license_policy.py`를 추가한다.

1. **원장 정직성 가드:** `assets/LEDGER.csv`의 `dep-av-18.1.0` 행이 존재하고 SPDX 표현식에 `GPL-2.0-or-later`와 `LGPL-2.1-or-later`가 기록돼 있으며, 결정 문서 `docs/decisions/pyav-license.md`에 서버 전용 내부 서비스 확정(창업자 승인(채팅, 2026-12-11)), 법률 자문 아님 고지 및 외부 법률 검토 `[확인 필요]` 표기, 그리고 실제 휠 감사 근거가 빠지지 않았는지 검증한다.
2. **비-STT 경로 격리 가드:** `kinetra_core`, `kinetra_engine`, `kinetra_engine.stt`를 임포트하는 것만으로는 `av`가 `sys.modules`에 올라오지 않음을 검증한다(실제 디코딩 시점 외 코어 프로세스 오염 방지).
3. **`av` 사용처 봉쇄 가드:** 저장소 제품 코드(`packages/*/src/**/*.py`)에서 `av`를 임포트하는 파일이 허용 목록(`kinetra_engine/stt/transcriber.py`) 밖으로 새지 않음을 정적 AST 검사로 강제한다.
4. **실제 설치 PyAV 휠 검사기 & 배포 게이트 테스트:**
   - 설치된 `av` 휠의 `av.library_versions`, `av.libs/` 공유 라이브러리 목록, `libavcodec_configuration()` 플래그(`--enable-gpl`, `--enable-version3`, `--enable-libx264`, `--enable-libx265`), `libavcodec_license()`를 실제로 판독한다.
   - 정책 평가기 `evaluate_distribution_policy(inspection, target)`가 다음을 정확히 판정하는지 단위·실휠 테스트로 검증한다:
     - `dev_local` / `internal_hosted_service`: 개발·자체 호스팅 내부 서비스는 원장 기록 + 비재배포 조건 아래 허용(GPL 번들 경고 기록).
     - `redistributed_artifact` (설치 프로그램, 배포 컨테이너, 로컬 배포 번들): **`--enable-gpl`, `--enable-libx264`, `--enable-libx265`, `libx264*`, `libx265*` 중 하나라도 존재하면 즉시 차단(fail-closed)**.
     - LGPL-only 빌드(합성 clean 스냅샷)와 PyAV 비번들(PCM 전용) 스냅샷은 `redistributed_artifact`를 통과한다.

---

## 6. 창업자 결정 기록 및 후속 체크리스트

| 항목 | 값 |
|---|---|
| 최종 결정 | **옵션 1 — 서버 전용 내부 서비스** (GPL PyAV 휠은 클라이언트에 절대 배포하지 않음) |
| 결정자 | 창업자 |
| 결정 일자 | `2026-12-11` |
| 결정 출처 | `창업자 승인(채팅, 2026-12-11)` (`#798`) — 승인 기록이며 공식 법률 자문 대체가 아니다 |
| 자동 정책 가드 | `packages/engine/tests/test_pyav_license_policy.py` (`REDISTRIBUTED_ARTIFACT` fail-closed 차단 유지) |

- [x] **최종 배포 옵션 확정 (2026-12-11):** 옵션 1(서버 전용 내부 서비스, GPL PyAV 휠 클라이언트 미배포) — `창업자 승인(채팅, 2026-12-11)`.
- [ ] **`[확인 필요]` 외부 배포 전환 시 후속 구현 잎 등록:** 추후 외부 설치 프로그램·배포 컨테이너·로컬 패키지를 만들 때는 착수 전에 옵션 3(PCM WAV + `wave`/`scipy` + `av` 제거) 또는 옵션 2(LGPL-only 자체 빌드) 구현 이슈를 완료하고 `assets/LEDGER.csv`(`dep-av-18.1.0`)와 `docs/decisions/stt.md` 5절을 갱신한다.
- [ ] **`[확인 필요]` 외부 재배포 전 법률 검토:** 옵션 1의 내부 네트워크 서비스 경계, 향후 외부 배포 전환 시 LGPL-3.0 동적 링크·재링크 고지 요건 및 `ctranslate2` Intel oneMKL 고지문 요건 확인.

---

## 7. 근거 목록

- 실제 설치 휠 감사(`tacticall-rt05`, 2026-12-10): `av==18.1.0` (`av-18.1.0-cp311-abi3-manylinux_2_28_x86_64.whl`), `av.library_versions`, `libavcodec-5e6b81c2.so.62.28.102` `avcodec_license()` / `avcodec_configuration()`, `readelf -d`, `ldd`, `/proc/self/maps`, `av-18.1.0.dist-info/METADATA`, `av-18.1.0.dist-info/sboms/auditwheel.cdx.json`.
- `docs/decisions/stt.md` 5절(선행 PR #483의 macOS arm64 `otool -L` 확인 및 PyAV-Org/PyAV#2270 인용).
- `assets/LEDGER.csv` (`dep-av-18.1.0`, `dep-faster-whisper-1.2.1`, `dep-ctranslate2-4.9.0`, `dep-scipy-1.18.1`).
- `packages/engine/pyproject.toml`, `uv.lock`, `packages/engine/src/kinetra_engine/stt/transcriber.py`.
- `docs/plan/studio-plan.md` 5.1절, 15.2절; `docs/process/rea-policy.md`; `docs/plan/values.md`.
