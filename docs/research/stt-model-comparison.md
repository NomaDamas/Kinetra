# [I-01d] 로컬 받아쓰기 모델 크기와 속도 비교 보고서

- 이슈: I-01d (`#493`, 로컬 받아쓰기 모델 크기와 속도 비교)
- 선행 결정: [`docs/decisions/stt.md`](../decisions/stt.md) (I-01a, `#158`, PR `#483`), 원본 측정 JSON: [`docs/decisions/stt-results.json`](../decisions/stt-results.json)
- 대목표: **G1** — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (에픽 I `#157`, `docs/plan/studio-plan.md` 4.3절)
- 핵심 가치:
  - **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.
  - **V1 정직한 판정** — 판정은 시뮬과 몬테카를로만 한다. 확률, 가정, 한계를 숨기지 않는다. 1회 미리보기 실행을 판정이라 부르지 않는다.
  - **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과 가져온 에셋은 배지로 구분한다.
- 작성일: 2026-12-10
- 검증 테스트: `packages/engine/tests/test_stt_model_compare.py`
- 표기:
  - `시뮬` — 같은 입력 오디오와 고정된 CTranslate2/faster-whisper 설정으로 직접 실행해 계산한 정확도·해시·파일 크기
  - `추정` — 공유 부하 아래에서 측정한 벽시계 처리 시간(RTF, 중앙값, 최대값)
  - `인용` — 외부 논문·Hugging Face 모델 카드·선행 I-01a 기록(`docs/decisions/stt-results.json`)에서 그대로 옮긴 값
  - `[확인 필요]` — 이 머신에서 측정하지 못한 항목(합성 명령 10건의 medium/large-v3-turbo/large-v3 인식, 무부하 머신 속도, Apple Silicon MPS 경로, 사람 목소리 짧은 명령)

---

## 1. 결론 요약 (모델 유지 결정)

1. **현재 고정 모델 `Systran/faster-whisper-small@536b0662742c02347bc0e980a01041f333bce120` (463.7 MiB, MIT)을 유지한다.** `MODEL_REPO`, `MODEL_REVISION`, `MODEL_HASHES`, `packages/engine/tests/fixtures/stt/expected.json`은 바꾸지 않는다.
2. **근거 1 — 저장소 내 고정 FLEURS 3건(32.22초, 127자, 40어절)에서 `medium`·`large-v3-turbo`는 `small`과 micro-CER이 같다 (`4.72%`, `시뮬`).**
   - `medium`(1,459.7 MiB, 3.1배 크기)과 `large-v3-turbo`(1,546.5 MiB, 3.3배 크기)는 띄어쓰기 개선으로 WER만 줄였고(`45.0%` → `37.5%` / `32.5%`), 내용어 오류(`fleurs1883`: "다리 밑" → "다리 및", `fleurs1929`: "어드밴티지" → "어드벤티즈")는 고치지 못했다.
   - `large-v3`(2,947.7 MiB, 6.4배 크기)만 "어드밴티지" 1글자를 고쳐 CER을 `4.72%` → `3.94%` (-0.78 %p)로 줄였으나, CPU int8 처리 시간이 클립당 중앙값 `76.915 s` (RTF `5.930`, `추정`)으로 누르고 말하기(push-to-talk) 상호작용에 쓸 수 없다.
3. **근거 2 — `small`은 플랫폼 간 완전 결정론을 보였고, 공유 부하가 낮은 창(3회 반복)에서 10초대 오디오를 중앙값 `3.250 s` (RTF `0.324`, `추정`)로 처리했다.**
   - `Darwin-arm64`(M2 Pro, `docs/decisions/stt-results.json`)와 `Linux-x86_64`(Intel i7-7700, `ctranslate2 4.9.0`, `faster-whisper 1.2.1`)에서 `small`은 FLEURS 3건 모두 **글자 단위로 완전히 같은 문장**을 냈다 (`시뮬`).
   - `large-v3-turbo`는 크기(1,546.5 MiB)와 CPU 지연(중앙값 `27.562 s`, RTF `2.286`, `추정`)이 모두 `small`보다 크게 나쁘면서 CER 이득이 없었다.
4. **근거 3 — 명령 10건의 내용어 오류("질량"→"진량" 등)는 이 Linux 머신에서 재측정하지 못했다 `[확인 필요]`.**
   - I-01a의 명령 10건 오디오(`cmd01`~`cmd10`)는 macOS `say -v Yuna`로 생성되었고 Apple macOS Sequoia SLA 1.F에 따라 저장소에 포함되지 않았다(`docs/decisions/stt.md` 4.1절).
   - Linux 서버(`tacticall-rt05`)에는 `say`가 없으므로 명령 10건의 `medium`/`large-v3-turbo`/`large-v3` 정확도는 `[확인 필요]`로 남긴다. 추후 사람 목소리 명령 10건(부모 I-01 통합 시연) 또는 macOS 로컬 환경에서 같은 `tools/stt/compare.py`로 재측정해 `medium`/`large-v3-turbo`가 "질량" 오인식을 실제로 줄이는지 확인한 뒤에야 모델 승격을 다시 검토한다.

---

## 2. 실행 환경 및 자원 가드 기록

### 2.1 신규 실측 환경 (`tacticall-rt05`, 2026-12-10)

| 항목 | 값 | 배지 |
|---|---|---|
| 호스트 OS / 아키텍처 | `Linux 7.0.0-31-generic x86_64`, Python `3.12.3` | `시뮬` |
| CPU / RAM | `Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz` (4코어 8스레드), RAM 31 GiB, GPU 없음 | `시뮬` |
| 라이브러리 | `faster-whisper 1.2.1`, `ctranslate2 4.9.0`, `av 18.1.0` | `시뮬` |
| 디코딩 설정 | `device="cpu"`, `compute_type="int8"`, `beam_size=5`, `temperature=0.0`, `vad_filter=True`, `condition_on_previous_text=False`, `language="ko"` | `시뮬` |
| 입력 오디오 | 저장소 고정 FLEURS ko_kr test 3건 (`fleurs-ko-1701.flac` 8.94 s, `fleurs-ko-1929.flac` 10.80 s, `fleurs-ko-1883.flac` 12.48 s; 합계 32.22 s, 127자, 40어절, CC-BY-4.0) | `인용` |
| 시스템 부하 (`loadavg 1m`) | 4티어 1회 실행 중 `4.47 → 10.67` (8스레드 초과 구간 존재), `small` 3회 반복 중 `7.67 → 8.14` → **속도 수치는 `추정` 유지** | `추정` |

### 2.2 자원 가드 측정 기록 (`tools/dev/resource_guard.py --profile heavy`)

4개 모델(`small`, `medium`, `large-v3-turbo`, `large-v3`)은 저장소 밖 임시 디렉터리에 순차적으로 내려받아 측정한 뒤 즉시 삭제했다.

| 항목 | 전 | 후 | 변화 | 실행 중 최악 | 임계 (`기본값`) |
|---|---:|---:|---:|---:|---|
| SSD 여유 GiB | 19.11 | 19.07 | -0.04 | 16.19 | 10 GiB 미만이면 차단 (`통과`) |
| 스왑 사용 GiB | 0.00 | 0.01 | +0.01 | 0.06 | 90% 이상이면 경고 (`통과`) |
| 스왑 사용률 % | 0.0 | 0.2 | +0.2 | — | 90% 미만 (`통과`) |
| 메모리 압력 (PSI full avg10) | `normal` (`0.0`) | `normal` (`0.0`) | — | — | `critical` 차단 (`통과`) |

---

## 3. 모델 크기·리비전·라이선스 비교 (로컬 4티어)

모든 가중치와 변환 리비전은 2026-12-10 Hugging Face Hub에서 직접 조회·다운로드 후 SHA-256을 계산해 확인했다 (`시뮬` / `인용`).

| 티어 | Hugging Face 저장소 | 리비전 (커밋 해시) | 라이선스 (`인용`) | 파일 수 | 총 크기 (bytes) | 총 크기 (MiB) | `small` 대비 배수 | `model.bin` SHA-256 (앞 16자) |
|---|---|---|---|---:|---:|---:|---:|---|
| `small` (현재 고정) | `Systran/faster-whisper-small` | `536b0662742c02347bc0e980a01041f333bce120` | `mit` | 4 | 486,212,372 | 463.7 | 1.0x | `3e305921506d8872` |
| `medium` | `Systran/faster-whisper-medium` | `08e178d48790749d25932bbc082711ddcfdfbc4f` | `mit` | 4 | 1,530,571,735 | 1,459.7 | 3.1x | `9b45e1009dcc4ab6` |
| `large-v3-turbo` | `mobiuslabsgmbh/faster-whisper-large-v3-turbo` | `0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf` | `mit` | 5 | 1,621,665,983 | 1,546.5 | 3.3x | `e76620f83d5f5b69` |
| `large-v3` | `Systran/faster-whisper-large-v3` | `edaa852ec7e145841d8ffdb056a99866b5f0a478` | `mit` | 5 | 3,090,835,702 | 2,947.7 | 6.4x | `69f74147e3334731` |

- `small`·`medium`은 4파일(`config.json`, `model.bin`, `tokenizer.json`, `vocabulary.txt`) 구성이고, `large-v3-turbo`·`large-v3`는 5파일(`config.json`, `model.bin`, `preprocessor_config.json`, `tokenizer.json`, `vocabulary.json`) 구성이다.
- 따라서 향후 `large-v3` 계열로 전환할 경우 `transcriber.py`의 `MODEL_HASHES`는 기존 4파일이 아닌 5파일(`vocabulary.json` + `preprocessor_config.json`)을 검증하도록 맞춰야 한다.
- 디스크 여유가 10 GiB 임계 근처인 개발 머신에서는 `large-v3`(2.95 GiB) 단독으로도 여유 공간의 약 30%를 차지한다.

---

## 4. 정확도와 속도 실측 결과

### 4.1 저장소 고정 FLEURS ko_kr 3건 (32.22초, 127자, 40어절) — 로컬 4티어 직접 비교

| 모델 티어 | 모델 크기 (MiB) | micro-CER (`시뮬`) | micro-WER (`시뮬`) | 완전 일치 (띄어쓰기 구분 · 무시) | 로드 시간 (`추정`) | 클립 처리 중앙값 (`추정`) | 클립 처리 최대 (`추정`) | 총 처리 시간 (`추정`) | RTF (`추정`) | 실행 중 `loadavg 1m` |
|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---|
| **로컬 `small`** (4티어 순차 1회) | 463.7 | **4.72%** | 45.00% | 0/3 · 0/3 | 2.048 s | 8.675 s | 32.734 s | 49.811 s | 1.546 | `6.35 → 10.67` |
| **로컬 `small`** (단독 3회 반복 중앙값) | 463.7 | **4.72%** | 45.00% | 0/3 · 0/3 | — | **3.250 s** | 7.541 s | 10.427 s (중앙) | **0.324** | `7.67 → 8.14` |
| 로컬 `medium` | 1,459.7 | 4.72% | 37.50% | 0/3 · 0/3 | 2.333 s | 12.704 s | 16.143 s | 37.279 s | 1.157 | `8.62 → 8.79` |
| 로컬 `large-v3-turbo` | 1,546.5 | 4.72% | 32.50% | 0/3 · 0/3 | 6.504 s | 27.562 s | 28.253 s | 73.652 s | 2.286 | `8.31 → 9.16` |
| 로컬 `large-v3` | 2,947.7 | **3.94%** | **27.50%** | 0/3 · 0/3 | 9.839 s | 76.915 s | 81.341 s | 191.065 s | 5.930 | `9.08 → 10.46` |

- **속도 해석 주의 (`추정`):** `tacticall-rt05`는 공유 개발 서버로 실행 당시 `loadavg 1m`이 4.47~10.67(논리 8스레드 기준 포화 근접~초과)을 오갔다. 특히 4티어 1회 실행의 `small` `fleurs1883`(`32.734 s`)은 동시 부하 스파이크(`loadavg 10.67`) 영향을 받았고, 이어서 수행한 `small` 단독 3회 반복에서는 같은 3클립이 `[2.565~3.736 s, 2.894~7.541 s, 3.210~3.804 s]`(전체 9회 중앙값 `3.250 s`, 총합 중앙값 `10.427 s`, RTF `0.324`)로 내려왔다. 완전 무부하(`loadavg < 1.0`) 머신 속도는 `[확인 필요]`다.
- **크기 대비 속도:** CPU int8(CTranslate2)에서 `large-v3-turbo`(중앙 `27.562 s`, RTF `2.286`)는 `medium`(중앙 `12.704 s`, RTF `1.157`)보다 약 2.2배 느렸고, `large-v3`(중앙 `76.915 s`, RTF `5.930`)는 10초 발화에 1분 이상 걸려 대화형 받아쓰기로 부적합하다.

### 4.2 클립별 인식문과 내용어 오류 분석 (`시뮬`)

| 클립 | 참조 문장 | `small` | `medium` | `large-v3-turbo` | `large-v3` |
|---|---|---|---|---|---|
| `fleurs1701` (8.94 s) | 염소 사육은 대략 일만 년 전에 이란의 자그로스산맥에서 시작한 것으로 보입니다 | 염소사육은 대략 1만 년 전에 이란의 자그로스 산맥에서 시작한 것으로 보입니다. (CER 3.0%) | `small`과 동일 (CER 3.0%) | `small`과 동일 (CER 3.0%) | 염소 사육은 대략 1만 년 전에 이란의 자그로스 산맥에서 시작한 것으로 보입니다. (CER 3.0%) |
| `fleurs1929` (10.80 s) | 델 포트로가 2세트에서 먼저 어드밴티지를 얻었지만 6 대 6이 된 후 다시 타이 브레이크가 필요했다 | 델포트로가 2세트에서 먼저 어드벤티즈를 얻었지만 6대6이 된 후 다시 타이브레이크가 필요했다. (CER 4.9%) | `small`과 동일 (CER 4.9%) | 델포트로가 2세트에서 먼저 어드벤티즈를 얻었지만 6대6이 된 후 다시 타이 브레이크가 필요했다. (CER 4.9%) | 델포트로가 2세트에서 먼저 어드밴티즈를 얻었지만 6대6이 된 후 다시 타이 브레이크가 필요했다. (CER 2.4%) |
| `fleurs1883` (12.48 s) | 다리 밑 수직 간격은 15미터이며 공사는 2011년 8월에 마무리되었으며 해당 다리의 통행금지는 2017년 3월까지이다 | 다리미 수직 간격은 15m이며 공사는 2011년 8월에 마무리되었으며 해당 다리의 통행 금지는 2017년 3월까지이다. (CER 5.7%) | 다리 및 수직 간격은 15m이며 공사는 2011년 8월에 마무리되었으며 해당 다리의 통행금지는 2017년 3월까지이다. (CER 5.7%) | `medium`과 동일 (CER 5.7%) | `medium`과 동일 (CER 5.7%) |

관찰:
- **내용어 오인식 비교:** `fleurs1883`의 "다리 밑"을 `small`은 "다리미"로, `medium`/`large-v3-turbo`/`large-v3`는 모두 "다리 및"으로 틀렸다(네 모델 모두 1글자 오인식). `fleurs1929`의 "어드밴티지"는 `small`/`medium`/`large-v3-turbo`가 "어드벤티즈"(2글자 오인식), `large-v3`가 "어드밴티즈"(1글자 오인식)였다.
- **표기 차이:** `fleurs1701`의 "일만"→"1만", `fleurs1883`의 "15미터"→"15m"는 네 모델이 똑같이 숫자·기호 표기를 냈으며, 이 차이는 내용어 오류가 아니라 단위 정규화 영역이다(I-01e `#494`, PR `#784`에서 텍스트 경로 동등성 검증 완료).
- **크로스 플랫폼 일치 (`small`):** `Darwin-arm64`(`docs/decisions/stt-results.json` 및 `expected.json`)와 `Linux-x86_64`(본 측정)의 `small` 인식 문장이 FLEURS 3건 모두 **문자 단위로 100% 일치**했다 (`시뮬`).

### 4.3 선행 I-01a 결과(`docs/decisions/stt-results.json`, M2 Pro, 2026-11-11, `인용`)와 교차 대조

| 방식 | 명령 10건 CER / WER / 내용어 오류 (`인용`) | FLEURS 5건 CER / WER (`인용`) | FLEURS 3건 부분집합 CER / WER (`시뮬`) | FLEURS 3건 중앙값 / 최대 (`추정`) |
|---|---|---|---|---|
| 로컬 `small` (M2 Pro, 2026-11-11) | 10.3% / 46.6% / 5/10 | 3.9% / 35.2% | 4.72% / 45.00% | 3.999 s / 5.290 s |
| API `openai/whisper-large-v3` | 6.9% / 41.4% / 1/10 | 1.7% / 15.5% | 3.15% / 17.50% | 3.399 s / 4.014 s |
| API `openai/gpt-4o-transcribe` | 6.9% / 17.2% / 1/10 | 3.5% / 16.9% | 3.94% / 27.50% | 1.472 s / 1.631 s |
| API `elevenlabs/scribe-v2` | 13.8% / 39.7% / 1/10 | 1.3% / 14.1% | 2.36% / 15.00% | 1.346 s / 1.445 s |
| 로컬 `medium` (명령 10건) | `[확인 필요]` | `[확인 필요]` (3건만 실측: 4.72% / 37.50%) | 4.72% / 37.50% | 12.704 s / 16.143 s (Linux i7-7700) |
| 로컬 `large-v3-turbo` (명령 10건) | `[확인 필요]` | `[확인 필요]` (3건만 실측: 4.72% / 32.50%) | 4.72% / 32.50% | 27.562 s / 28.253 s (Linux i7-7700) |
| 로컬 `large-v3` (명령 10건) | `[확인 필요]` | `[확인 필요]` (3건만 실측: 3.94% / 27.50%) | 3.94% / 27.50% | 76.915 s / 81.341 s (Linux i7-7700) |

- 참고: 같은 `large-v3` 가중치임에도 API `openai/whisper-large-v3`는 FLEURS 3건 CER `3.15%`(로컬 int8은 `3.94%`)를 냈다. 차이는 `fleurs1929`에서 API가 "어드밴티지를"을 맞혔고 로컬 int8은 "어드밴티즈를"로 1글자 틀린 것이다(양자화 `int8` 대 fp16/서버 디코딩 옵션 차이).

---

## 5. 미측정 항목 (`[확인 필요]`)과 한계

이슈 `#493` DoD와 `docs/decisions/stt.md` 6절 대비 아직 채우지 못한 항목을 숨기지 않고 분리한다:

1. **합성 명령 10건(`cmd01`~`cmd10`)의 `medium` / `large-v3-turbo` / `large-v3` 정확도 `[확인 필요]`:**
   - I-01a 명령 10건의 오디오 파일은 macOS `say -v Yuna` 저작권(SLA 1.F) 때문에 저장소에 없으며, 측정 호스트(`tacticall-rt05`)는 Linux라 `say`로 재생성할 수 없었다.
   - 특히 `small`에서 5/10 발생한 내용어 오류("질량"→"진량" 2건, "바퀴"→"밖으로", "판정"→"한정", "복제해서"→"복제에서")를 `medium`이나 `large-v3-turbo`가 실제로 몇 건 줄이는지는 macOS `say` 또는 사람 목소리 녹음(I-01 통합 시연)에서 추가 측정해야 한다.
2. **FLEURS 나머지 2건(`fleurs2000`, `fleurs1801`)의 로컬 4티어 측정 `[확인 필요]`:**
   - 저장소 테스트 픽스처에는 CC-BY-4.0 승인된 3건(`fleurs1701`, `fleurs1929`, `fleurs1883`)만 들어 있다.
3. **완전 무부하 머신 속도 (`loadavg < 1.0`) `[확인 필요]`:**
   - 본 측정은 공유 서버(`loadavg 4.47~10.67`)에서 수행했으므로 모든 처리 시간·RTF는 **`추정`** 배지를 유지한다. 다만 `small` 단독 3회 반복에서 `3.250 s` (RTF `0.324`)까지 확인되어, 2~3초 짧은 명령은 부하가 낮은 x86_64 CPU에서도 약 1~2초대 반응이 가능할 것으로 보이나 실측은 `[확인 필요]`다.
4. **Apple Silicon GPU/MPS 경로 시험 `[확인 필요]`:**
   - `tacticall-rt05`는 Linux x86_64 CPU 전용 서버이므로 CTranslate2 실험적 MPS 경로는 시험할 수 없었다(이슈 범위상 도입이 아닌 시험 기록 대상).

---

## 6. 재현 방법 및 자동 검증

### 6.1 저장소 고정 FLEURS 3건 기준 4티어 재현 명령

```bash
uv run python tools/dev/resource_guard.py --profile heavy -- \
  uv run pytest packages/engine/tests/test_stt_model_compare.py -q
```

### 6.2 전체 15건(macOS 합성 명령 10건 + FLEURS 5건) 재현 명령 (macOS 로컬 환경용)

```bash
uv run python tools/dev/resource_guard.py --profile heavy -- \
  uv run python tools/stt/compare.py \
  --cases /tmp/stt-eval/cases.json \
  --out docs/decisions/stt-results.json
```

### 6.3 테스트가 강제하는 무결성 규칙 (`packages/engine/tests/test_stt_model_compare.py`)

- `docs/decisions/stt-results.json`에서 `kinetra_engine.stt.score`로 직접 재계산한 CER/WER이 `docs/decisions/stt.md` 및 본 보고서 표와 일치한다.
- `packages/engine/tests/fixtures/stt/expected.json`의 FLEURS 3건 SHA-256과 `small` 기준 CER/WER(`4.72%` / `45.00%`)이 본 보고서와 일치한다.
- `transcriber.py`의 고정 모델(`MODEL_REPO`, `MODEL_REVISION`, `MODEL_HASHES`)이 유지 결정을 반영해 보고서 기록과 일치한다.
- 본 보고서에 4개 티어(`small`, `medium`, `large-v3-turbo`, `large-v3`), 값 배지(`시뮬`, `추정`, `인용`), 미측정 항목의 `[확인 필요]` 표기가 누락 없이 들어 있다.
