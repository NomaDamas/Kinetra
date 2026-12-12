# CREDITS

<!-- 이 파일은 `tools/assets/credits.py`가 `assets/LEDGER.csv`에서 생성한다. 직접 고치지 않는다. -->

## 에셋 (asset)

### asset-acg-NightSkyHDRI008-1k

- 표기: Night Sky HDRI 008, ambientCG.com. CC0 1.0.
- 저작자: ambientCG
- 라이선스: CC0-1.0
- 원본: https://ambientcg.com/a/NightSkyHDRI008 https://ambientcg.com/get?file=NightSkyHDRI008_1K.zip https://docs.ambientcg.com/license/
- 경로: `assets/scene/moon/NightSkyHDRI008_1K_HDR.exr`
- 용도: HDRI(하늘과 조명): 달 평지의 검은 하늘과 별. 대기가 없는 하늘의 시각 대용이며 달에서 본 실제 별자리가 아니다. W-02c 가 쓴다
- 변경 내역: 없음(ambientCG 의 NightSkyHDRI008_1K.zip(sha256:68cdee7909e0b22a8495da003190e2c6dbc63f68a6b6cbce343733be2b2818d9)에서 NightSkyHDRI008_1K_HDR.exr 한 파일만 꺼내 수정 없이 사용, 나머지 zip 내용은 저장소에 넣지 않음). ambientCG 는 에셋을 CC0 1.0 으로 배포한다(https://docs.ambientcg.com/license/)
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:6ef147a43547248fca1954e82dea8744e35477c49c7dd768a0362bc224f856e2`
- 확인자: omp

### asset-fleurs-ko-1701

- 표기: FLEURS (Google), Copyright Google LLC, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/ . 변경: 16 kHz mono FLAC 로 변환.
- 저작자: Alexis Conneau et al. (Google)
- 라이선스: CC-BY-4.0
- 원본: https://huggingface.co/datasets/google/fleurs https://arxiv.org/abs/2205.12446 https://creativecommons.org/licenses/by/4.0/
- 경로: `packages/engine/tests/fixtures/stt/fleurs-ko-1701.flac`
- 용도: 테스트 픽스처: 한국어 받아쓰기(I-01a) 고정 음성의 인식 결과 단언. packages/engine/tests/test_stt.py
- 변경 내역: 16 kHz mono 16-bit FLAC 로 변환(ffmpeg -ar 16000 -ac 1 -sample_fmt s16). 내용은 자르거나 고치지 않았다. 원본은 google/fleurs ko_kr test 의 id 1701 음성(float WAV 16 kHz)이고 원본 해시는 그 WAV 의 sha256 이라 저장소 파일과 비교하지 않는다. 창업자 승인(approved_by: founder, 2026-11-11, CC0 가 아닌 에셋): https://github.com/NomaDamas/Kinetra/pull/483 의 승인 코멘트
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:989020dedbda7fa529b0b4e876f236e79b25a2915d093e23de94c8456e72b7b4`
- 확인자: omp

### asset-fleurs-ko-1883

- 표기: FLEURS (Google), Copyright Google LLC, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/ . 변경: 16 kHz mono FLAC 로 변환.
- 저작자: Alexis Conneau et al. (Google)
- 라이선스: CC-BY-4.0
- 원본: https://huggingface.co/datasets/google/fleurs https://arxiv.org/abs/2205.12446 https://creativecommons.org/licenses/by/4.0/
- 경로: `packages/engine/tests/fixtures/stt/fleurs-ko-1883.flac`
- 용도: 테스트 픽스처: 한국어 받아쓰기(I-01a) 고정 음성의 인식 결과 단언. packages/engine/tests/test_stt.py
- 변경 내역: 16 kHz mono 16-bit FLAC 로 변환(ffmpeg -ar 16000 -ac 1 -sample_fmt s16). 내용은 자르거나 고치지 않았다. 원본은 google/fleurs ko_kr test 의 id 1883 음성(float WAV 16 kHz)이고 원본 해시는 그 WAV 의 sha256 이라 저장소 파일과 비교하지 않는다. 창업자 승인(approved_by: founder, 2026-11-11, CC0 가 아닌 에셋): https://github.com/NomaDamas/Kinetra/pull/483 의 승인 코멘트
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:e6bc095e55046de927d7c937f036f96ebb506570648ad9ae7c6576febfc4746a`
- 확인자: omp

### asset-fleurs-ko-1929

- 표기: FLEURS (Google), Copyright Google LLC, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/ . 변경: 16 kHz mono FLAC 로 변환.
- 저작자: Alexis Conneau et al. (Google)
- 라이선스: CC-BY-4.0
- 원본: https://huggingface.co/datasets/google/fleurs https://arxiv.org/abs/2205.12446 https://creativecommons.org/licenses/by/4.0/
- 경로: `packages/engine/tests/fixtures/stt/fleurs-ko-1929.flac`
- 용도: 테스트 픽스처: 한국어 받아쓰기(I-01a) 고정 음성의 인식 결과 단언. packages/engine/tests/test_stt.py
- 변경 내역: 16 kHz mono 16-bit FLAC 로 변환(ffmpeg -ar 16000 -ac 1 -sample_fmt s16). 내용은 자르거나 고치지 않았다. 원본은 google/fleurs ko_kr test 의 id 1929 음성(float WAV 16 kHz)이고 원본 해시는 그 WAV 의 sha256 이라 저장소 파일과 비교하지 않는다. 창업자 승인(approved_by: founder, 2026-11-11, CC0 가 아닌 에셋): https://github.com/NomaDamas/Kinetra/pull/483 의 승인 코멘트
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:a5a400dda19a17f0ceb0c4a2542387ae376e3f0518ba0f9769564402df55affd`
- 확인자: omp

### asset-kenney-arena_armored_rover-glb

- 표기: Space Kit (rover), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/space/rover.glb https://kenney.nl/assets/space-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_armored_rover.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): SF 장갑 로버 게임 플랫폼 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Space Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:9784549775017e540ab84e6fc0eb8a1902dbeff9ba4285cecb97c086d2937fa5`
- 확인자: omp

### asset-kenney-arena_ballista-glb

- 표기: Tower Defense Kit (weapon-ballista), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/tower-defense/weapon-ballista.glb https://kenney.nl/assets/tower-defense-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_ballista.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): 게임 발리스타 발사장치 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Tower Defense Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:bbffefb6f7a54a2680115579e903769d9ce3ca7ae893a68a6ab404c619adbf43`
- 확인자: omp

### asset-kenney-arena_cannon_classic-glb

- 표기: Tower Defense Kit (weapon-cannon), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/tower-defense/weapon-cannon.glb https://kenney.nl/assets/tower-defense-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_cannon_classic.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): 클래식 타워디펜스 게임 캐논 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Tower Defense Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:91a181b2b3ef37d281628f02b0f0cfc3b9a0477a7eb0b79222f8fa1c162fc7ff`
- 확인자: omp

### asset-kenney-arena_catapult-glb

- 표기: Tower Defense Kit (weapon-catapult), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/tower-defense/weapon-catapult.glb https://kenney.nl/assets/tower-defense-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_catapult.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): 게임 투석기 발사장치 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Tower Defense Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:bff65ffa70c5cfbf5937d69614aa9abf7f490c1a094cee2fdd4cde33e9575ade`
- 확인자: omp

### asset-kenney-arena_craft_speeder-glb

- 표기: Space Kit (craft_racer), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/space/craft_racer.glb https://kenney.nl/assets/space-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_craft_speeder.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): SF 고속 스피더 게임 기체 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Space Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:bce8cb3d037a67e151ea6b68bba5876f53f4c77dfd43892c1c72892d5ab1c5aa`
- 확인자: omp

### asset-kenney-arena_kinetic_pod-glb

- 표기: Tower Defense Kit (weapon-ammo-boulder), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/tower-defense/weapon-ammo-boulder.glb https://kenney.nl/assets/tower-defense-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_kinetic_pod.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): 운동에너지 투석 포드 게임 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Tower Defense Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:c779fb23a83b2762c0203a60e9549304d52230485b17c1748fb84ecea04e7a7a`
- 확인자: omp

### asset-kenney-arena_kinetic_slug-glb

- 표기: Tower Defense Kit (weapon-ammo-cannonball), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/tower-defense/weapon-ammo-cannonball.glb https://kenney.nl/assets/tower-defense-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_kinetic_slug.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): 운동에너지 구형 슬러그 게임 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Tower Defense Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:7d8d706818fc9936a70fb18a2e412275ae2d32df6a6adbfa83daf7bf735ab266`
- 확인자: omp

### asset-kenney-arena_turret_double-glb

- 표기: Space Kit (turret_double), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/space/turret_double.glb https://kenney.nl/assets/space-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_turret_double.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): SF 쌍발 게임 포탑 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Space Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:a707823a86f895f6418df2340f2e231d7d88be6c2069d3245433299cec1f9f9c`
- 확인자: omp

### asset-kenney-arena_turret_single-glb

- 표기: Space Kit (turret_single), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/space/turret_single.glb https://kenney.nl/assets/space-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_turret_single.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): SF 단발 게임 포탑 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Space Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:ef27f43718c846297f90a0b20446b13c6a1f092cd995ea730f27d6e003efd1e0`
- 확인자: omp

### asset-kenney-arena_turret_td-glb

- 표기: Tower Defense Kit (weapon-turret), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/tower-defense/weapon-turret.glb https://kenney.nl/assets/tower-defense-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_turret_td.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): 타워디펜스 게임 포탑 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Kenney Tower Defense Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:8f3adfc5b3d21e1d25a8d5031a6d6e1303e601a92095a75978f83c7012a33baa`
- 확인자: omp

### asset-kenney-barrier_damaged-glb

- 표기: Retro Urban Kit (detail-barrier-strong-damaged), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/retro-urban/detail-barrier-strong-damaged.glb https://kenney.nl/assets/retro-urban-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/barrier_damaged.glb`
- 용도: 시각(파괴·구조 소품 3D 모델): 파손 콘크리트 바리케이드 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Retro Urban Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:bc14280b2ac6c4df26e0bdc8ab2f25b789170bf2b030d34fc9953c1e41413487`
- 확인자: omp

### asset-kenney-brick_stack-glb

- 표기: Retro Urban Kit (detail-bricks-type-a), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/retro-urban/detail-bricks-type-a.glb https://kenney.nl/assets/retro-urban-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/brick_stack.glb`
- 용도: 시각(파괴·구조 소품 3D 모델): 적재 벽돌 더미 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Retro Urban Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:17ac348d9ef0049dc2fe3508fe7e6156ce7fb47f42e662d825731639fb221b56`
- 확인자: omp

### asset-kenney-cargo_truck-glb

- 표기: Car Kit (truck), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/car/truck.glb https://kenney.nl/assets/car-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/vehicles/cargo_truck.glb`
- 용도: 시각(산업 차량 3D 모델): 화물 트럭 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Car Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:5e1bc66c343501dd7d5734b57e672dd949bf95d7abdce680c6508cef99d374f8`
- 확인자: omp

### asset-kenney-debris_plate-glb

- 표기: Car Kit (debris-plate-a), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/car/debris-plate-a.glb https://kenney.nl/assets/car-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/debris_plate.glb`
- 용도: 시각(파편 소품 3D 모델): 충돌 파편 금속판 GLB 메시. 결합부 파단·파편 연출 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Car Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:3ecb3242d9e984dadd149fcdd0ded5f43e803b6370b6ddf2b7ab24876aa361ae`
- 확인자: omp

### asset-kenney-debris_tire-glb

- 표기: Car Kit (debris-tire), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/car/debris-tire.glb https://kenney.nl/assets/car-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/debris_tire.glb`
- 용도: 시각(파편 소품 3D 모델): 충돌 파편 타이어 GLB 메시. 결합부 파단·파편 연출 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Car Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:7c3f5968244e2c617c698820e943493b8480c7bef8535fbab04d4a501b3489e9`
- 확인자: omp

### asset-kenney-fence_fortified-glb

- 표기: Survival Kit (fence-fortified), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/survival/fence-fortified.glb https://kenney.nl/assets/survival-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/fence_fortified.glb`
- 용도: 시각(파괴·구조 소품 3D 모델): 목재 보강 울타리 바리케이드 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Survival Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:c50f420e9ebf0f1383a9f95766d47f377b19852651760b8223219cc2be850ece`
- 확인자: omp

### asset-kenney-gate_finish-glb

- 표기: Toy Car Kit (gate-finish), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/toy-car/gate-finish.glb https://kenney.nl/assets/toy-car-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/gate_finish.glb`
- 용도: 시각(미션 소품 3D 모델): 트랙 결승선 아치 게이트 GLB 메시. 미션 목표·결승선 연출 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Toy Car Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:735544560f5e9b4b49fc6d1e59ae62a5e0a2d351a50a7a145f587a0dbb96df9e`
- 확인자: omp

### asset-kenney-industrial_tank-glb

- 표기: City Kit Industrial (detail-tank), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/city-industrial/detail-tank.glb https://kenney.nl/assets/city-kit-industrial https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/industrial_tank.glb`
- 용도: 시각(파괴·산업 소품 3D 모델): 산업용 원통 저장 탱크 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney City Kit Industrial CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:b1edc2953c590c16f1d8280dfeb9073af6c710ac3d587f3dba144f69363d799b`
- 확인자: omp

### asset-kenney-race_future-glb

- 표기: Car Kit (race-future), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/car/race-future.glb https://kenney.nl/assets/car-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/vehicles/race_future.glb`
- 용도: 시각(차량 3D 모델): 미래형 경주 차량 GLB 메시. 미션·트랙 주행 장면 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Car Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:869e2a58d2c12de474e824aff137334491b8f234b97127cf23f1ea04e42deec6`
- 확인자: omp

### asset-kenney-road_bridge-glb

- 표기: City Kit Roads (road-bridge), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/city-roads/road-bridge.glb https://kenney.nl/assets/city-kit-roads https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/road_bridge.glb`
- 용도: 시각(파괴·구조 소품 3D 모델): 도시 도로 교량 모듈 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney City Kit Roads CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:def3492f02f1fbae2149d94aabb46ac4df792e03a625ebac02010a16169cff72`
- 확인자: omp

### asset-kenney-rock_large_a-glb

- 표기: Nature Kit (rock_largeA), Kenney. CC0 1.0.
- 저작자: Kenney (Kenney Vleugels)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/nature/rock_largeA.glb https://kenney.nl/assets/nature-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/rock_large_a.glb`
- 용도: 시각(지형 바위 3D 모델): 대형 지형 바위 GLB 메시. V-01/CB-09a 지상 장면 배경 소품 및 Studio 3D 에셋 카탈로그에서 사용
- 변경 내역: 없음(Kenney Nature Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:6dd15390fd96501dcd1454765a17ba61dbbd8d47705dfe5149c8dd92b353ce25`
- 확인자: omp

### asset-kenney-rocket_modular_base-glb

- 표기: Space Kit (rocket_baseA), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/space/rocket_baseA.glb https://kenney.nl/assets/space-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/space/rocket_modular_base.glb`
- 용도: 시각(조립식 로켓 3D 모델): 조립식 로켓 하단 노즐 베이스 GLB 메시. 모듈형 로켓 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Space Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:cd1e61105d70a6d8ae4d5245b7c8655e6f13c879af9e4db7195191d64f01e2bd`
- 확인자: omp

### asset-kenney-rocket_modular_fins-glb

- 표기: Space Kit (rocket_finsA), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/space/rocket_finsA.glb https://kenney.nl/assets/space-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/space/rocket_modular_fins.glb`
- 용도: 시각(조립식 로켓 3D 모델): 조립식 로켓 안정 날개(핀) GLB 메시. 모듈형 로켓 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Space Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:656c530940f3a50a1ea9107a67452252ea6b00a8a3d24bbe84faed1f9f086e01`
- 확인자: omp

### asset-kenney-rocket_modular_fuel-glb

- 표기: Space Kit (rocket_fuelA), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/space/rocket_fuelA.glb https://kenney.nl/assets/space-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/space/rocket_modular_fuel.glb`
- 용도: 시각(조립식 로켓 3D 모델): 조립식 로켓 중간 탱크 동체 GLB 메시. 모듈형 로켓 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Space Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:093c94f292a974d4765224d7704c948d4b33d8e7e891489d4c66eb4b0b263868`
- 확인자: omp

### asset-kenney-rocket_modular_top-glb

- 표기: Space Kit (rocket_topA), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/space/rocket_topA.glb https://kenney.nl/assets/space-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/space/rocket_modular_top.glb`
- 용도: 시각(조립식 로켓 3D 모델): 조립식 로켓 상단 노즈콘 GLB 메시. 모듈형 로켓 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Space Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:29cd77e5f86546e46947781cec63dcb29b56b8f4cc66262bf1b52928eecc2c19`
- 확인자: omp

### asset-kenney-ship_cargo_a-glb

- 표기: Watercraft Pack (ship-cargo-a), Kenney. CC0 1.0.
- 저작자: Kenney (Kenney Vleugels)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/watercraft/ship-cargo-a.glb https://kenney.nl/assets/watercraft-pack https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/maritime/ship_cargo_a.glb`
- 용도: 시각(해상 선박 3D 모델): 화물선 A GLB 메시. CB-09b 해상 대결 빨강 진영(p2) Halo 영상 및 Studio 3D 에셋 카탈로그에서 사용
- 변경 내역: 없음(Kenney Watercraft Pack CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:db3bbb076894cee821ec9b24951e5537ebbdc5ab5413d6c17ffb7d4e649c14fb`
- 확인자: omp

### asset-kenney-shipping_container-glb

- 표기: Train Kit (train-carriage-container-blue), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/train/train-carriage-container-blue.glb https://kenney.nl/assets/train-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/shipping_container.glb`
- 용도: 시각(파괴·구조 소품 3D 모델): 청색 화물 선적 컨테이너 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Train Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:3e76c5367080f8b82efc4ab8ecf50af15c01e5b41e96576515ede0a76a6257e2`
- 확인자: omp

### asset-kenney-tractor_shovel-glb

- 표기: Car Kit (tractor-shovel), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/car/tractor-shovel.glb https://kenney.nl/assets/car-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/vehicles/tractor_shovel.glb`
- 용도: 시각(산업 차량 3D 모델): 휠 로더 트랙터 셔블 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Car Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:1bc67bcc36dc563baf7b5060e2a790f67a5a0b42fbdf17c18ab933fcc8a4aa53`
- 확인자: omp

### asset-kenney-water_bottle_prop-glb

- 표기: Pirate Kit (bottle-large), Kenney (www.kenney.nl). CC0 1.0.
- 저작자: Kenney (www.kenney.nl)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/shorepine/kenney/main/3d/pirate/bottle-large.glb https://kenney.nl/assets/pirate-kit https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/space/water_bottle_prop.glb`
- 용도: 시각(물로켓 3D 모델): 물로켓 병 본체 시각 소품 GLB 메시. SP-06 물로켓 장면 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Kenney Pirate Kit CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:03ae246d2fe0a76c448626b5e6e12ff10313175d713489abac7cbf42f14c0b1f`
- 확인자: omp

### asset-khronos-toy_car-glb

- 표기: ToyCar glTF 2.0 Sample Model, Khronos Group (glTF-Sample-Assets). CC0 1.0.
- 저작자: Khronos Group / Eric Chadwick (glTF Sample Assets)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/ToyCar/glTF-Binary/ToyCar.glb https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/ToyCar
- 경로: `assets/models/vehicles/toy_car.glb`
- 용도: 시각(차량 3D 모델): 상표 없는 4륜 차량 GLB 메시. V-01 로켓 자동차, CB-09a 지상 대결 Halo 영상 및 Studio 3D 쇼케이스에서 사용
- 변경 내역: 없음(Khronos glTF-Sample-Assets 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:01a60862de55cd4b9f3acfab0b0def86451800f9c42467fcd61052c16cb9838c`
- 확인자: omp

### asset-nasa-apollo_lunar_module-glb

- 표기: Apollo Lunar Module 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA (National Aeronautics and Space Administration)
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Apollo%20Lunar%20Module/Apollo%20Lunar%20Module.glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/apollo_lunar_module.glb`
- 용도: 시각(달 착륙선 3D 모델): Apollo Lunar Module GLB 메시. 달 착륙 장면 및 Studio 3D 쇼케이스에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:379101dfcee399267addf771709107c35e826b0b9e5233272f123e4c8a585c4e`
- 확인자: omp

### asset-nasa-asteroid_rock-glb

- 표기: 1999 RQ36 Asteroid 3D Model, NASA/JPL-Caltech, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA/JPL-Caltech
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/1999%20RQ36%20asteroid/1999%20RQ36%20asteroid.glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/props/asteroid_rock.glb`
- 용도: 시각(지형 암석 3D 모델): 1999 RQ36(Bennu) 소행성 암석 GLB 메시. V-01/V-02/CB-09a 행성 지형 소품 및 Studio 3D 에셋 카탈로그에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:644af15678447df90c2d9e85674809c7fc70f439e0865418aa6618a8483b7958`
- 확인자: omp

### asset-nasa-crawler_transporter-glb

- 표기: Crawler-Transporter 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA (National Aeronautics and Space Administration)
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Crawler/Crawler.glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/crawler_transporter.glb`
- 용도: 시각(발사체 수송차량 3D 모델): NASA 아폴로·SLS 크롤러 트랜스포터 GLB 메시. FR-03 히어로 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:655f9adff798c18d8f6bdd467f30e055094e1fc817b2abea52310b2dc6df4ff2`
- 확인자: omp

### asset-nasa-eo1_satellite-glb

- 표기: Earth Observing-1 (EO-1) 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA (National Aeronautics and Space Administration)
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Earth%20Observing-1%20(EO-1)/Earth%20Observing-1%20(EO-1).glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/eo1_satellite.glb`
- 용도: 시각(지구 관측 위성 3D 모델): Earth Observing-1 (EO-1) 위성 GLB 메시. FR-03 히어로 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:2d26422a45147e86c93c535979b1d9ae16d34fc0171f661dec051bca61c14a74`
- 확인자: omp

### asset-nasa-explorer_rocket-glb

- 표기: Explorer Jupiter-C Rocket 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA (National Aeronautics and Space Administration)
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Explorer%20Jupiter-C%20Rocket/Explorer%20Jupiter-C%20Rocket.glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/explorer_rocket.glb`
- 용도: 시각(우주 발사체 3D 모델): Explorer Jupiter-C 로켓 GLB 메시. SP-06 모형로켓 3행성 비교 Halo 영상 및 Studio 3D 에셋 카탈로그에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:6584639c0cdb982de8bfb24682c3f541789b73a396d11e95e564a78862393460`
- 확인자: omp

### asset-nasa-ingenuity_helicopter-glb

- 표기: Ingenuity Mars Helicopter 3D Model, NASA/JPL-Caltech, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA/JPL-Caltech
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Ingenuity%20Mars%20Helicopter/Ingenuity%20Mars%20Helicopter.glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/ingenuity_helicopter.glb`
- 용도: 시각(화성 회전익 탐사기 3D 모델): NASA Ingenuity 화성 헬리콥터 GLB 메시. FR-03 히어로 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:9e5a5398ab335eae7d46335085301ce46fb7de052300b645debe8bac6d39f2b5`
- 확인자: omp

### asset-nasa-iss-glb

- 표기: International Space Station (ISS) 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA (National Aeronautics and Space Administration)
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/International%20Space%20Station%20(ISS)%20(B)/International%20Space%20Station%20(ISS)%20(B).glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/iss.glb`
- 용도: 시각(우주 정거장 3D 모델): International Space Station (ISS) GLB 메시. LEO 궤도 장면 및 Studio 3D 에셋 카탈로그에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:2ba4427413b0dd89a33d2acaf962dea8a96a3b1d8dceda05cc7aad547ffd3d16`
- 확인자: omp

### asset-nasa-mobile_launcher_pad-glb

- 표기: Mobile Launcher (Pad Only) 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA (National Aeronautics and Space Administration)
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Mobile%20Launcher/Mobile%20Launcher%20(pad%20only).glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/mobile_launcher_pad.glb`
- 용도: 시각(발사대 3D 모델): NASA 이동식 발사대 패드 GLB 메시. SP-06 물로켓·모형로켓·2단 LEO Halo 발사장면 및 Studio 3D 에셋 카탈로그에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:b1678b4a1b9c286726b5efda03e0d1803e96edda4b723d94865dbe4946d6fcc6`
- 확인자: omp

### asset-nasa-mro_orbiter-glb

- 표기: Mars Reconnaissance Orbiter (MRO) 3D Model, NASA/JPL-Caltech, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA/JPL-Caltech
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Mars%20Reconnaissance%20Orbiter%20(MRO)%20(C)/Mars%20Reconnaissance%20Orbiter%20(MRO)%20(C).glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/mro_orbiter.glb`
- 용도: 시각(화성 궤도선 3D 모델): Mars Reconnaissance Orbiter (MRO) 탐사선 GLB 메시. FR-03 히어로 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:0f92872363ebe1984738caa4a5739863b125a1bc890b3c77bff23d8daa406747`
- 확인자: omp

### asset-nasa-perseverance_rover-glb

- 표기: Mars 2020 Perseverance Rover 3D Model, NASA/JPL-Caltech, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA/JPL-Caltech
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Mars%202020%20Perseverance%20Rover/Mars%202020%20Perseverance%20Rover.glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/perseverance_rover.glb`
- 용도: 시각(행성 로버 3D 모델): Mars 2020 Perseverance 로버 GLB 메시. V-02 3행성 로버 등판 Halo 영상 및 Studio 3D 쇼케이스에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:10db7c03a5e63a5a3b3e7baa6243aa4918ba045fa8ff0a731d0217491adc727f`
- 확인자: omp

### asset-nasa-saturn_v-glb

- 표기: Saturn V 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).
- 저작자: NASA (National Aeronautics and Space Administration)
- 라이선스: LicenseRef-NASA-PublicDomain
- 원본: https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Saturn%20V/Saturn%20V.glb https://github.com/nasa/NASA-3D-Resources https://www.nasa.gov/nasa-brand-center/images-and-media/
- 경로: `assets/models/space/saturn_v.glb`
- 용도: 시각(우주 발사체 3D 모델): Saturn V 다단 발사체 GLB 메시. SP-06 LEO 궤도 Halo 영상 및 Studio 3D 쇼케이스에서 사용
- 변경 내역: 없음(NASA 3D Resources 원본 glb 를 수정 없이 사용). LicenseRef 사유: 미국 연방정부 저작물(17 U.S.C. § 105) 퍼블릭 도메인, NASA Media Usage Guidelines 준수
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:6c44497bce54ee0b09d0edb8e33a6f484762a320dab1c54b383e434f5bba06b5`
- 확인자: omp

### asset-ph-barrel_01-arm-1k

- 표기: Barrel_01 (oxide_green AO·거칠기·금속성(ARM)), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/Barrel_01/Barrel_01_oxide_green_arm_1k.jpg https://polyhaven.com/a/Barrel_01 https://api.polyhaven.com/files/Barrel_01 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_01/textures/Barrel_01_oxide_green_arm_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 풍화된 산업용 강철 드럼통 AO·거칠기·금속성(ARM) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:1f30f35e2592f8bc97d4ba4aeeea73bcc3ad86fc850f2aa4ea8ae15a389293a5`
- 확인자: omp

### asset-ph-barrel_01-bin

- 표기: Barrel_01 (geometry bin), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/8k/Barrel_01/Barrel_01.bin https://polyhaven.com/a/Barrel_01 https://api.polyhaven.com/files/Barrel_01 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_01/Barrel_01.bin`
- 용도: 시각(파괴 가능 소품 3D 모델): 풍화된 산업용 강철 드럼통 glTF 지오메트리 버퍼. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven glTF 지오메트리 바이너리 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:fe8369c1ac796059b62a091c0db7367dc420aa2cee212672e48f991f4208da98`
- 확인자: omp

### asset-ph-barrel_01-diff-1k

- 표기: Barrel_01 (oxide_green albedo(색)), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/Barrel_01/Barrel_01_oxide_green_diff_1k.jpg https://polyhaven.com/a/Barrel_01 https://api.polyhaven.com/files/Barrel_01 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_01/textures/Barrel_01_oxide_green_diff_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 풍화된 산업용 강철 드럼통 albedo(색) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:dd34c646f43eb7db0c9fccbf464a553cdba544cdfa1e5fee8d953942274bdd71`
- 확인자: omp

### asset-ph-barrel_01-gltf-1k

- 표기: Barrel_01 (glTF 1k, oxide_green variant), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/Barrel_01/Barrel_01_1k.gltf https://polyhaven.com/a/Barrel_01 https://api.polyhaven.com/files/Barrel_01 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_01/Barrel_01_1k.gltf`
- 용도: 시각(파괴 가능 소품 3D 모델): 풍화된 산업용 강철 드럼통 glTF 2.0 메시 정의. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 이미지 URI 만 같은 Poly Haven Barrel_01 공식 1K 텍스처 변형(oxide_green)으로 교체(CB-03 안전선 용어 정책 준수). 지오메트리·재질 구조 변경 없음. 원본 해시는 내려받은 Barrel_01_1k.gltf 원본의 sha256(md5 일치), 저장소 파일 sha256: sha256:94e67803e047436bf96282ca8e02c31aecba8138c17e0bc0d13e10e95d11c290
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:e084945dedd6a3379c6f3e97842cac89df7169797707e123a5e5b42c135d6888`
- 확인자: omp

### asset-ph-barrel_01-nor_gl-1k

- 표기: Barrel_01 (oxide_green 법선(OpenGL, Y+)), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/Barrel_01/Barrel_01_oxide_green_nor_gl_1k.jpg https://polyhaven.com/a/Barrel_01 https://api.polyhaven.com/files/Barrel_01 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_01/textures/Barrel_01_oxide_green_nor_gl_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 풍화된 산업용 강철 드럼통 법선(OpenGL, Y+) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:f5501da183987ba2b7c1611fc6efab72fc778916951425d1c221afd16c7c1c04`
- 확인자: omp

### asset-ph-barrel_02-arm-1k

- 표기: Barrel_02 (AO·거칠기·금속성(ARM)), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/Barrel_02/Barrel_02_arm_1k.jpg https://polyhaven.com/a/Barrel_02 https://api.polyhaven.com/files/Barrel_02 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_02/textures/Barrel_02_arm_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 청색 HDPE 산업 드럼통 AO·거칠기·금속성(ARM) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:bd69aa2c5c069482cb48a14aed1f3a1d079bd868d865247206427df5a53202e3`
- 확인자: omp

### asset-ph-barrel_02-bin

- 표기: Barrel_02 (geometry bin), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/8k/Barrel_02/Barrel_02.bin https://polyhaven.com/a/Barrel_02 https://api.polyhaven.com/files/Barrel_02 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_02/Barrel_02.bin`
- 용도: 시각(파괴 가능 소품 3D 모델): 청색 HDPE 산업 드럼통 glTF 지오메트리 버퍼. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven glTF 지오메트리 바이너리 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:a9a848743a7616710e2b3aee0b61c6fb69abc3910a150856ad21776a6089f29a`
- 확인자: omp

### asset-ph-barrel_02-diff-1k

- 표기: Barrel_02 (albedo(색)), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/Barrel_02/Barrel_02_diff_1k.jpg https://polyhaven.com/a/Barrel_02 https://api.polyhaven.com/files/Barrel_02 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_02/textures/Barrel_02_diff_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 청색 HDPE 산업 드럼통 albedo(색) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:2dd828ce25b5b6b0ffc9b7901d1778767f1897be1c8004f4ec047fc91742cf12`
- 확인자: omp

### asset-ph-barrel_02-gltf-1k

- 표기: Barrel_02 (glTF 1k), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/Barrel_02/Barrel_02_1k.gltf https://polyhaven.com/a/Barrel_02 https://api.polyhaven.com/files/Barrel_02 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_02/Barrel_02_1k.gltf`
- 용도: 시각(파괴 가능 소품 3D 모델): 청색 HDPE 산업 드럼통 glTF 2.0 메시 정의. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k glTF 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:82204368af4d7211c440e7ebcd30979f48ba349d4439f3bf0212f86d4ba5d9d8`
- 확인자: omp

### asset-ph-barrel_02-nor_gl-1k

- 표기: Barrel_02 (법선(OpenGL, Y+)), Jorge Camacho, Poly Haven. CC0 1.0.
- 저작자: Jorge Camacho
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/Barrel_02/Barrel_02_nor_gl_1k.jpg https://polyhaven.com/a/Barrel_02 https://api.polyhaven.com/files/Barrel_02 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_02/textures/Barrel_02_nor_gl_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 청색 HDPE 산업 드럼통 법선(OpenGL, Y+) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:f7029669d04979d20bbe1a80d34e689aff4b1ebe1bcc37a3ee62c8e384229a77`
- 확인자: omp

### asset-ph-barrel_03-arm-1k

- 표기: barrel_03 (AO·거칠기·금속성(ARM)), Serhii Khromov, Poly Haven. CC0 1.0.
- 저작자: Serhii Khromov
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/barrel_03/barrel_03_arm_1k.jpg https://polyhaven.com/a/barrel_03 https://api.polyhaven.com/files/barrel_03 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_03/textures/barrel_03_arm_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 풍화된 청색 강철 드럼통 AO·거칠기·금속성(ARM) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:2cec2338b36d7322bef55e6a1d0884b223c5ed383cf986a58bfa461478c64c7e`
- 확인자: omp

### asset-ph-barrel_03-bin

- 표기: barrel_03 (geometry bin), Serhii Khromov, Poly Haven. CC0 1.0.
- 저작자: Serhii Khromov
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/4k/barrel_03/barrel_03.bin https://polyhaven.com/a/barrel_03 https://api.polyhaven.com/files/barrel_03 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_03/barrel_03.bin`
- 용도: 시각(파괴 가능 소품 3D 모델): 풍화된 청색 강철 드럼통 glTF 지오메트리 버퍼. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven glTF 지오메트리 바이너리 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:10f3202e9ac9acf8dd896f1562c64db58311ffef89efb402d8433e03ad486427`
- 확인자: omp

### asset-ph-barrel_03-diff-1k

- 표기: barrel_03 (albedo(색)), Serhii Khromov, Poly Haven. CC0 1.0.
- 저작자: Serhii Khromov
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/barrel_03/barrel_03_diff_1k.jpg https://polyhaven.com/a/barrel_03 https://api.polyhaven.com/files/barrel_03 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_03/textures/barrel_03_diff_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 풍화된 청색 강철 드럼통 albedo(색) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:62feb27dfa9a0daf3f323fdc1ddc2d8e4a5996cf2c72fe50197b55c2b9cba7f3`
- 확인자: omp

### asset-ph-barrel_03-gltf-1k

- 표기: barrel_03 (glTF 1k), Serhii Khromov, Poly Haven. CC0 1.0.
- 저작자: Serhii Khromov
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/barrel_03/barrel_03_1k.gltf https://polyhaven.com/a/barrel_03 https://api.polyhaven.com/files/barrel_03 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_03/barrel_03_1k.gltf`
- 용도: 시각(파괴 가능 소품 3D 모델): 풍화된 청색 강철 드럼통 glTF 2.0 메시 정의. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k glTF 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:80e2faf48b7423bb522b573e459d99c5656a16763285ec8268e957fc7d41f9b8`
- 확인자: omp

### asset-ph-barrel_03-nor_gl-1k

- 표기: barrel_03 (법선(OpenGL, Y+)), Serhii Khromov, Poly Haven. CC0 1.0.
- 저작자: Serhii Khromov
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/barrel_03/barrel_03_nor_gl_1k.jpg https://polyhaven.com/a/barrel_03 https://api.polyhaven.com/files/barrel_03 https://polyhaven.com/license
- 경로: `assets/models/props/barrel_03/textures/barrel_03_nor_gl_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 풍화된 청색 강철 드럼통 법선(OpenGL, Y+) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:ade97c52985047858a4f38226a9b8a888e3a766ba0434700b4618fb25424c4b6`
- 확인자: omp

### asset-ph-beige_wall_001-arm-1k

- 표기: beige_wall_001 (AO·거칠기·금속성(ARM)), Dimitrios Savva (Photography); Rico Cilliers (Processing), Poly Haven. CC0 1.0.
- 저작자: Dimitrios Savva (Photography); Rico Cilliers (Processing)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/beige_wall_001/beige_wall_001_arm_1k.jpg https://polyhaven.com/a/beige_wall_001 https://api.polyhaven.com/files/beige_wall_001 https://polyhaven.com/license
- 경로: `assets/textures/materials/beige_wall_001/beige_wall_001_arm_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): POM·폴리머(Polymer) 부품 재질 AO·거칠기·금속성(ARM). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:2382c7cccde8baedb61830a3c61264c5567aca4fbf825425fcc0544d40323f3d`
- 확인자: omp

### asset-ph-beige_wall_001-diff-1k

- 표기: beige_wall_001 (albedo(색)), Dimitrios Savva (Photography); Rico Cilliers (Processing), Poly Haven. CC0 1.0.
- 저작자: Dimitrios Savva (Photography); Rico Cilliers (Processing)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/beige_wall_001/beige_wall_001_diff_1k.jpg https://polyhaven.com/a/beige_wall_001 https://api.polyhaven.com/files/beige_wall_001 https://polyhaven.com/license
- 경로: `assets/textures/materials/beige_wall_001/beige_wall_001_diff_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): POM·폴리머(Polymer) 부품 재질 albedo(색). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:72104704d0b9bd3713c5f6238971252b63eccf6e61263059c674caa8f3d0fa6d`
- 확인자: omp

### asset-ph-beige_wall_001-nor_gl-1k

- 표기: beige_wall_001 (법선(OpenGL, Y+)), Dimitrios Savva (Photography); Rico Cilliers (Processing), Poly Haven. CC0 1.0.
- 저작자: Dimitrios Savva (Photography); Rico Cilliers (Processing)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/beige_wall_001/beige_wall_001_nor_gl_1k.jpg https://polyhaven.com/a/beige_wall_001 https://api.polyhaven.com/files/beige_wall_001 https://polyhaven.com/license
- 경로: `assets/textures/materials/beige_wall_001/beige_wall_001_nor_gl_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): POM·폴리머(Polymer) 부품 재질 법선(OpenGL, Y+). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:cec747be50f91da0693986080b6f59ef868d53cb2ab7d577982165ece63ed75e`
- 확인자: omp

### asset-ph-blue_metal_plate-arm-1k

- 표기: blue_metal_plate (AO·거칠기·금속성(ARM)), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/blue_metal_plate/blue_metal_plate_arm_1k.jpg https://polyhaven.com/a/blue_metal_plate https://api.polyhaven.com/files/blue_metal_plate https://polyhaven.com/license
- 경로: `assets/textures/materials/blue_metal_plate/blue_metal_plate_arm_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 알루미늄(Aluminum) 구조 부품 재질 AO·거칠기·금속성(ARM). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:9321b539fe9cf0136ea04c3405b95ae82383f31c258b9c0e37ff8a1e577b637f`
- 확인자: omp

### asset-ph-blue_metal_plate-diff-1k

- 표기: blue_metal_plate (albedo(색)), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/blue_metal_plate/blue_metal_plate_diff_1k.jpg https://polyhaven.com/a/blue_metal_plate https://api.polyhaven.com/files/blue_metal_plate https://polyhaven.com/license
- 경로: `assets/textures/materials/blue_metal_plate/blue_metal_plate_diff_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 알루미늄(Aluminum) 구조 부품 재질 albedo(색). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:a0162bffce47d4a35613a12af22571b28c18412dc5805cbb69eac343554ef750`
- 확인자: omp

### asset-ph-blue_metal_plate-nor_gl-1k

- 표기: blue_metal_plate (법선(OpenGL, Y+)), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/blue_metal_plate/blue_metal_plate_nor_gl_1k.jpg https://polyhaven.com/a/blue_metal_plate https://api.polyhaven.com/files/blue_metal_plate https://polyhaven.com/license
- 경로: `assets/textures/materials/blue_metal_plate/blue_metal_plate_nor_gl_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 알루미늄(Aluminum) 구조 부품 재질 법선(OpenGL, Y+). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:970f0273c9e2e3b4fc8338bfd58a28c413b70ac4d1734d9dc8a136724bde56e6`
- 확인자: omp

### asset-ph-concrete_road_barrier_02-arm-1k

- 표기: concrete_road_barrier_02 (AO·거칠기·금속성(ARM)), Amal Kumar, Poly Haven. CC0 1.0.
- 저작자: Amal Kumar
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/concrete_road_barrier_02/concrete_road_barrier_02_arm_1k.jpg https://polyhaven.com/a/concrete_road_barrier_02 https://api.polyhaven.com/files/concrete_road_barrier_02 https://polyhaven.com/license
- 경로: `assets/models/props/concrete_road_barrier_02/textures/concrete_road_barrier_02_arm_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 콘크리트 도로 방호벽 AO·거칠기·금속성(ARM) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:6fb282f242ce86a3e44663678c2e0366c37de8244b08acc003d99771cb780e53`
- 확인자: omp

### asset-ph-concrete_road_barrier_02-bin

- 표기: concrete_road_barrier_02 (geometry bin), Amal Kumar, Poly Haven. CC0 1.0.
- 저작자: Amal Kumar
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/8k/concrete_road_barrier_02/concrete_road_barrier_02.bin https://polyhaven.com/a/concrete_road_barrier_02 https://api.polyhaven.com/files/concrete_road_barrier_02 https://polyhaven.com/license
- 경로: `assets/models/props/concrete_road_barrier_02/concrete_road_barrier_02.bin`
- 용도: 시각(파괴 가능 소품 3D 모델): 콘크리트 도로 방호벽 glTF 지오메트리 버퍼. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven glTF 지오메트리 바이너리 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:254ee05467733e224e127dc76e019e5b5211c0da4248fa3fc75117ec005d7c90`
- 확인자: omp

### asset-ph-concrete_road_barrier_02-diff-1k

- 표기: concrete_road_barrier_02 (albedo(색)), Amal Kumar, Poly Haven. CC0 1.0.
- 저작자: Amal Kumar
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/concrete_road_barrier_02/concrete_road_barrier_02_diff_1k.jpg https://polyhaven.com/a/concrete_road_barrier_02 https://api.polyhaven.com/files/concrete_road_barrier_02 https://polyhaven.com/license
- 경로: `assets/models/props/concrete_road_barrier_02/textures/concrete_road_barrier_02_diff_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 콘크리트 도로 방호벽 albedo(색) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:9329260ebfc8632a5d47d9b344ab6f916e26604e73ebd2c495fee544df4bdefa`
- 확인자: omp

### asset-ph-concrete_road_barrier_02-gltf-1k

- 표기: concrete_road_barrier_02 (glTF 1k), Amal Kumar, Poly Haven. CC0 1.0.
- 저작자: Amal Kumar
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/concrete_road_barrier_02/concrete_road_barrier_02_1k.gltf https://polyhaven.com/a/concrete_road_barrier_02 https://api.polyhaven.com/files/concrete_road_barrier_02 https://polyhaven.com/license
- 경로: `assets/models/props/concrete_road_barrier_02/concrete_road_barrier_02_1k.gltf`
- 용도: 시각(파괴 가능 소품 3D 모델): 콘크리트 도로 방호벽 glTF 2.0 메시 정의. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k glTF 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:52d13b5105ce861db5dd1413a1a924ad5594dee5a8eb37dbe1a9df441fcd7caf`
- 확인자: omp

### asset-ph-concrete_road_barrier_02-nor_gl-1k

- 표기: concrete_road_barrier_02 (법선(OpenGL, Y+)), Amal Kumar, Poly Haven. CC0 1.0.
- 저작자: Amal Kumar
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/concrete_road_barrier_02/concrete_road_barrier_02_nor_gl_1k.jpg https://polyhaven.com/a/concrete_road_barrier_02 https://api.polyhaven.com/files/concrete_road_barrier_02 https://polyhaven.com/license
- 경로: `assets/models/props/concrete_road_barrier_02/textures/concrete_road_barrier_02_nor_gl_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 콘크리트 도로 방호벽 법선(OpenGL, Y+) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:42ec702843df209f0aef1d247c76dfb91385f0bf3b226b752d22a4c0e3780a31`
- 확인자: omp

### asset-ph-corrugated_iron_02-arm-1k

- 표기: corrugated_iron_02 (AO·거칠기·금속성(ARM)), Sergej Majboroda (Photography); Jenelle van Heerden (Processing), Poly Haven. CC0 1.0.
- 저작자: Sergej Majboroda (Photography); Jenelle van Heerden (Processing)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/corrugated_iron_02/corrugated_iron_02_arm_1k.jpg https://polyhaven.com/a/corrugated_iron_02 https://api.polyhaven.com/files/corrugated_iron_02 https://polyhaven.com/license
- 경로: `assets/textures/materials/corrugated_iron_02/corrugated_iron_02_arm_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 티타늄·선체(Titanium/Hull) 외판 재질 AO·거칠기·금속성(ARM). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:da4197f5b3e199ef693082836ca803f9d5cad2b4998a1c1c3dc4ac384f93a890`
- 확인자: omp

### asset-ph-corrugated_iron_02-diff-1k

- 표기: corrugated_iron_02 (albedo(색)), Sergej Majboroda (Photography); Jenelle van Heerden (Processing), Poly Haven. CC0 1.0.
- 저작자: Sergej Majboroda (Photography); Jenelle van Heerden (Processing)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/corrugated_iron_02/corrugated_iron_02_diff_1k.jpg https://polyhaven.com/a/corrugated_iron_02 https://api.polyhaven.com/files/corrugated_iron_02 https://polyhaven.com/license
- 경로: `assets/textures/materials/corrugated_iron_02/corrugated_iron_02_diff_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 티타늄·선체(Titanium/Hull) 외판 재질 albedo(색). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:7a7b43099d015c1b08ebb175da5965caeae44b86de65a727b3fffa20a7c69a93`
- 확인자: omp

### asset-ph-corrugated_iron_02-nor_gl-1k

- 표기: corrugated_iron_02 (법선(OpenGL, Y+)), Sergej Majboroda (Photography); Jenelle van Heerden (Processing), Poly Haven. CC0 1.0.
- 저작자: Sergej Majboroda (Photography); Jenelle van Heerden (Processing)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/corrugated_iron_02/corrugated_iron_02_nor_gl_1k.jpg https://polyhaven.com/a/corrugated_iron_02 https://api.polyhaven.com/files/corrugated_iron_02 https://polyhaven.com/license
- 경로: `assets/textures/materials/corrugated_iron_02/corrugated_iron_02_nor_gl_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 티타늄·선체(Titanium/Hull) 외판 재질 법선(OpenGL, Y+). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:9743c93668689c36a67e9c4dc8d6a0870fe91202f82dcdaf70ddc330c12f9ecb`
- 확인자: omp

### asset-ph-dark_rock-arm-1k

- 표기: dark_rock (AO·거칠기·금속성(ARM)), Amal Kumar, Poly Haven. CC0 1.0.
- 저작자: Amal Kumar
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/dark_rock/dark_rock_arm_1k.jpg https://polyhaven.com/a/dark_rock https://api.polyhaven.com/files/dark_rock https://polyhaven.com/license
- 경로: `assets/textures/materials/dark_rock/dark_rock_arm_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 암석·지형(Rock/Terrain) 표면 재질 AO·거칠기·금속성(ARM). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:face3801e899586af4868008705fcd5fe7a587aae88a13f18aadc3b2568300ca`
- 확인자: omp

### asset-ph-dark_rock-diff-1k

- 표기: dark_rock (albedo(색)), Amal Kumar, Poly Haven. CC0 1.0.
- 저작자: Amal Kumar
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/dark_rock/dark_rock_diff_1k.jpg https://polyhaven.com/a/dark_rock https://api.polyhaven.com/files/dark_rock https://polyhaven.com/license
- 경로: `assets/textures/materials/dark_rock/dark_rock_diff_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 암석·지형(Rock/Terrain) 표면 재질 albedo(색). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:7e1148b1749b2200de463b943d4c8994bb24467c96418aa3c283bf65c30e7300`
- 확인자: omp

### asset-ph-dark_rock-nor_gl-1k

- 표기: dark_rock (법선(OpenGL, Y+)), Amal Kumar, Poly Haven. CC0 1.0.
- 저작자: Amal Kumar
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/dark_rock/dark_rock_nor_gl_1k.jpg https://polyhaven.com/a/dark_rock https://api.polyhaven.com/files/dark_rock https://polyhaven.com/license
- 경로: `assets/textures/materials/dark_rock/dark_rock_nor_gl_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 암석·지형(Rock/Terrain) 표면 재질 법선(OpenGL, Y+). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:0693d68d1a01b07389c7db22f56f9519ef572135bc2c1e59afbcdb6f52130fcc`
- 확인자: omp

### asset-ph-grass_ground-diff-1k

- 표기: grass_ground (albedo(색)), Charlotte Baglioni, Poly Haven. CC0 1.0.
- 저작자: Charlotte Baglioni
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/grass_ground/grass_ground_diff_1k.jpg https://polyhaven.com/a/grass_ground https://api.polyhaven.com/files/grass_ground https://polyhaven.com/license
- 경로: `assets/scene/earth/grass_ground_diff_1k.jpg`
- 용도: 시각(지면 재질): 지구 평지 지면 albedo(색). 풀과 흙. W-02a 가 쓴다
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:a79cc5ed65af0f80261b39a383b64a8c5272c5144d724deb43dbc29f0e4cd19b`
- 확인자: omp

### asset-ph-grass_ground-nor_gl-1k

- 표기: grass_ground (법선(OpenGL, Y+)), Charlotte Baglioni, Poly Haven. CC0 1.0.
- 저작자: Charlotte Baglioni
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/grass_ground/grass_ground_nor_gl_1k.jpg https://polyhaven.com/a/grass_ground https://api.polyhaven.com/files/grass_ground https://polyhaven.com/license
- 경로: `assets/scene/earth/grass_ground_nor_gl_1k.jpg`
- 용도: 시각(지면 재질): 지구 평지 지면 법선(OpenGL, Y+). 풀과 흙. W-02a 가 쓴다
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:7000e2ccd479bb7b66dcdf4faef7b47554324566886314ca620cbf03e274e826`
- 확인자: omp

### asset-ph-grass_ground-rough-1k

- 표기: grass_ground (거칠기), Charlotte Baglioni, Poly Haven. CC0 1.0.
- 저작자: Charlotte Baglioni
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/grass_ground/grass_ground_rough_1k.jpg https://polyhaven.com/a/grass_ground https://api.polyhaven.com/files/grass_ground https://polyhaven.com/license
- 경로: `assets/scene/earth/grass_ground_rough_1k.jpg`
- 용도: 시각(지면 재질): 지구 평지 지면 거칠기. 풀과 흙. W-02a 가 쓴다
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:111341f948b7e073edf7ac6add8777e1bf10df8959400df3863243e89bbc8c08`
- 확인자: omp

### asset-ph-kloofendal_43d_clear_puresky-1k

- 표기: kloofendal_43d_clear_puresky, Greg Zaal, Poly Haven. CC0 1.0.
- 저작자: Greg Zaal
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/kloofendal_43d_clear_puresky_1k.hdr https://polyhaven.com/a/kloofendal_43d_clear_puresky https://api.polyhaven.com/files/kloofendal_43d_clear_puresky https://polyhaven.com/license
- 경로: `assets/scene/earth/kloofendal_43d_clear_puresky_1k.hdr`
- 용도: HDRI(하늘과 조명): 지구 평지. 맑은 낮 하늘(지평선 아래 지면을 뺀 pure sky). W-02a 가 쓴다
- 변경 내역: 없음(Poly Haven 1k hdr 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:de7ba9d0b070470dbb70d0144294c8708068df353537b26ab59c394707e84377`
- 확인자: omp

### asset-ph-metal_plate_02-arm-1k

- 표기: metal_plate_02 (AO·거칠기·금속성(ARM)), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/metal_plate_02/metal_plate_02_arm_1k.jpg https://polyhaven.com/a/metal_plate_02 https://api.polyhaven.com/files/metal_plate_02 https://polyhaven.com/license
- 경로: `assets/textures/materials/metal_plate_02/metal_plate_02_arm_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 강철(Steel) 프레임·장갑 재질 AO·거칠기·금속성(ARM). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:e099a8385d53f4a515b7e0ce94f85d88657fcac49c23979474f5394b22dd550b`
- 확인자: omp

### asset-ph-metal_plate_02-diff-1k

- 표기: metal_plate_02 (albedo(색)), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/metal_plate_02/metal_plate_02_diff_1k.jpg https://polyhaven.com/a/metal_plate_02 https://api.polyhaven.com/files/metal_plate_02 https://polyhaven.com/license
- 경로: `assets/textures/materials/metal_plate_02/metal_plate_02_diff_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 강철(Steel) 프레임·장갑 재질 albedo(색). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:6e80877d0e9d5973d96298c6091df7ace906b0a6760afc4f3592e4855f3f1d4c`
- 확인자: omp

### asset-ph-metal_plate_02-nor_gl-1k

- 표기: metal_plate_02 (법선(OpenGL, Y+)), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/metal_plate_02/metal_plate_02_nor_gl_1k.jpg https://polyhaven.com/a/metal_plate_02 https://api.polyhaven.com/files/metal_plate_02 https://polyhaven.com/license
- 경로: `assets/textures/materials/metal_plate_02/metal_plate_02_nor_gl_1k.jpg`
- 용도: 시각(PBR 재료 텍스처): 강철(Steel) 프레임·장갑 재질 법선(OpenGL, Y+). Studio 재료 PBR 카탈로그 및 3D 뷰포트에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:58736fbb8aa4fc6690cf8152b174db65caf22a766375b625fb0087e1bc955bc7`
- 확인자: omp

### asset-ph-moon_01-diff-1k

- 표기: moon_01 (albedo(색)), Greg Zaal; Rico Cilliers; Jenelle van Heerden (촬영), Dario Barresi (가공), Poly Haven. CC0 1.0.
- 저작자: Greg Zaal; Rico Cilliers; Jenelle van Heerden (촬영), Dario Barresi (가공)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/moon_01/moon_01_diff_1k.jpg https://polyhaven.com/a/moon_01 https://api.polyhaven.com/files/moon_01 https://polyhaven.com/license
- 경로: `assets/scene/moon/moon_01_diff_1k.jpg`
- 용도: 시각(지면 재질): 달 평지 지면 albedo(색). 달 레골리스 모사토(simulant, Spaceport Rostock 실험실에서 지구 암석 분말을 촬영). 달 표면의 측정 사진이 아니다(시각 대용). W-02c 가 쓴다
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:ebe99635c8babc05620fb532eba8459b9168b5b09f9704e320938c231900ed62`
- 확인자: omp

### asset-ph-moon_01-nor_gl-1k

- 표기: moon_01 (법선(OpenGL, Y+)), Greg Zaal; Rico Cilliers; Jenelle van Heerden (촬영), Dario Barresi (가공), Poly Haven. CC0 1.0.
- 저작자: Greg Zaal; Rico Cilliers; Jenelle van Heerden (촬영), Dario Barresi (가공)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/moon_01/moon_01_nor_gl_1k.jpg https://polyhaven.com/a/moon_01 https://api.polyhaven.com/files/moon_01 https://polyhaven.com/license
- 경로: `assets/scene/moon/moon_01_nor_gl_1k.jpg`
- 용도: 시각(지면 재질): 달 평지 지면 법선(OpenGL, Y+). 달 레골리스 모사토(simulant, Spaceport Rostock 실험실에서 지구 암석 분말을 촬영). 달 표면의 측정 사진이 아니다(시각 대용). W-02c 가 쓴다
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:cd0f110d7a5079fa2ae3739f91cad85480b5314fd2b414998a08f1f444c6a110`
- 확인자: omp

### asset-ph-moon_01-rough-1k

- 표기: moon_01 (거칠기), Greg Zaal; Rico Cilliers; Jenelle van Heerden (촬영), Dario Barresi (가공), Poly Haven. CC0 1.0.
- 저작자: Greg Zaal; Rico Cilliers; Jenelle van Heerden (촬영), Dario Barresi (가공)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/moon_01/moon_01_rough_1k.jpg https://polyhaven.com/a/moon_01 https://api.polyhaven.com/files/moon_01 https://polyhaven.com/license
- 경로: `assets/scene/moon/moon_01_rough_1k.jpg`
- 용도: 시각(지면 재질): 달 평지 지면 거칠기. 달 레골리스 모사토(simulant, Spaceport Rostock 실험실에서 지구 암석 분말을 촬영). 달 표면의 측정 사진이 아니다(시각 대용). W-02c 가 쓴다
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:483d2254502ddfd8a2310ec623418477e8a55e4d150717aef049ab3588506ba6`
- 확인자: omp

### asset-ph-syferfontein_1d_clear_puresky-1k

- 표기: syferfontein_1d_clear_puresky, Greg Zaal (원본), Jarod Guest (하늘 편집), Poly Haven. CC0 1.0.
- 저작자: Greg Zaal (원본), Jarod Guest (하늘 편집)
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/syferfontein_1d_clear_puresky_1k.hdr https://polyhaven.com/a/syferfontein_1d_clear_puresky https://api.polyhaven.com/files/syferfontein_1d_clear_puresky https://polyhaven.com/license
- 경로: `assets/scene/mars/syferfontein_1d_clear_puresky_1k.hdr`
- 용도: HDRI(하늘과 조명): 화성 평지. 지평선 근처 낮은 해의 맑은 하늘. 화성의 하늘 색을 재현하지 않는 시각 대용이다. W-02b 가 쓴다
- 변경 내역: 없음(Poly Haven 1k hdr 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:d598873ab0acb88af990c54fd7a1634564d9ead0d5fd36f7a40da38c90632de2`
- 확인자: omp

### asset-ph-terrain_red_01-diff-1k

- 표기: terrain_red_01 (albedo(색)), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/terrain_red_01/terrain_red_01_diff_1k.jpg https://polyhaven.com/a/terrain_red_01 https://api.polyhaven.com/files/terrain_red_01 https://polyhaven.com/license
- 경로: `assets/scene/mars/terrain_red_01_diff_1k.jpg`
- 용도: 시각(지면 재질): 화성 평지 지면 albedo(색). 붉은 흙과 자갈. W-02b 가 쓴다. 화성 표면의 측정 사진이 아니라 지구의 붉은 지면 사진이다(시각 대용)
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:f3f3fa6ebcddce22ece1fc8a343b469cbf67faefafac453ba53bce1fa28fc4b0`
- 확인자: omp

### asset-ph-terrain_red_01-nor_gl-1k

- 표기: terrain_red_01 (법선(OpenGL, Y+)), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/terrain_red_01/terrain_red_01_nor_gl_1k.jpg https://polyhaven.com/a/terrain_red_01 https://api.polyhaven.com/files/terrain_red_01 https://polyhaven.com/license
- 경로: `assets/scene/mars/terrain_red_01_nor_gl_1k.jpg`
- 용도: 시각(지면 재질): 화성 평지 지면 법선(OpenGL, Y+). 붉은 흙과 자갈. W-02b 가 쓴다. 화성 표면의 측정 사진이 아니라 지구의 붉은 지면 사진이다(시각 대용)
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:97b57469b655d40c2e4c39b7c5f8deb9cbaee2af16c0ee19cd85f435f48f1da6`
- 확인자: omp

### asset-ph-terrain_red_01-rough-1k

- 표기: terrain_red_01 (거칠기), Rob Tuytel, Poly Haven. CC0 1.0.
- 저작자: Rob Tuytel
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/terrain_red_01/terrain_red_01_rough_1k.jpg https://polyhaven.com/a/terrain_red_01 https://api.polyhaven.com/files/terrain_red_01 https://polyhaven.com/license
- 경로: `assets/scene/mars/terrain_red_01_rough_1k.jpg`
- 용도: 시각(지면 재질): 화성 평지 지면 거칠기. 붉은 흙과 자갈. W-02b 가 쓴다. 화성 표면의 측정 사진이 아니라 지구의 붉은 지면 사진이다(시각 대용)
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:d28d3cb3cb1cff885eff978ebab96e2e887aad9c82294978554bc09ae00b2832`
- 확인자: omp

### asset-ph-wooden_crate_02-arm-1k

- 표기: wooden_crate_02 (AO·거칠기·금속성(ARM)), James Ray Cock; Jurita Burger, Poly Haven. CC0 1.0.
- 저작자: James Ray Cock; Jurita Burger
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/wooden_crate_02/wooden_crate_02_arm_1k.jpg https://polyhaven.com/a/wooden_crate_02 https://api.polyhaven.com/files/wooden_crate_02 https://polyhaven.com/license
- 경로: `assets/models/props/wooden_crate_02/textures/wooden_crate_02_arm_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 나무 화물 크레이트 AO·거칠기·금속성(ARM) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:a76af97005a66fe8c7cdcabf20174f06813e6a6d5cd9502157c93a57f3c89d5a`
- 확인자: omp

### asset-ph-wooden_crate_02-bin

- 표기: wooden_crate_02 (geometry bin), James Ray Cock; Jurita Burger, Poly Haven. CC0 1.0.
- 저작자: James Ray Cock; Jurita Burger
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/8k/wooden_crate_02/wooden_crate_02.bin https://polyhaven.com/a/wooden_crate_02 https://api.polyhaven.com/files/wooden_crate_02 https://polyhaven.com/license
- 경로: `assets/models/props/wooden_crate_02/wooden_crate_02.bin`
- 용도: 시각(파괴 가능 소품 3D 모델): 나무 화물 크레이트 glTF 지오메트리 버퍼. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven glTF 지오메트리 바이너리 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:e68e272641f704e5241e4108894f0b97363d511944db8b991a48787d0160ea5e`
- 확인자: omp

### asset-ph-wooden_crate_02-diff-1k

- 표기: wooden_crate_02 (albedo(색)), James Ray Cock; Jurita Burger, Poly Haven. CC0 1.0.
- 저작자: James Ray Cock; Jurita Burger
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/wooden_crate_02/wooden_crate_02_diff_1k.jpg https://polyhaven.com/a/wooden_crate_02 https://api.polyhaven.com/files/wooden_crate_02 https://polyhaven.com/license
- 경로: `assets/models/props/wooden_crate_02/textures/wooden_crate_02_diff_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 나무 화물 크레이트 albedo(색) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:a6e57123110d2899af9493c22b1918174f1c96c707e7126ac67738d98ee10c07`
- 확인자: omp

### asset-ph-wooden_crate_02-gltf-1k

- 표기: wooden_crate_02 (glTF 1k), James Ray Cock; Jurita Burger, Poly Haven. CC0 1.0.
- 저작자: James Ray Cock; Jurita Burger
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/wooden_crate_02/wooden_crate_02_1k.gltf https://polyhaven.com/a/wooden_crate_02 https://api.polyhaven.com/files/wooden_crate_02 https://polyhaven.com/license
- 경로: `assets/models/props/wooden_crate_02/wooden_crate_02_1k.gltf`
- 용도: 시각(파괴 가능 소품 3D 모델): 나무 화물 크레이트 glTF 2.0 메시 정의. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k glTF 원본을 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:e90985d317664668988cb95ce707784c94ab0ccc6d13c980ca789fa69a5cf7b6`
- 확인자: omp

### asset-ph-wooden_crate_02-nor_gl-1k

- 표기: wooden_crate_02 (법선(OpenGL, Y+)), James Ray Cock; Jurita Burger, Poly Haven. CC0 1.0.
- 저작자: James Ray Cock; Jurita Burger
- 라이선스: CC0-1.0
- 원본: https://dl.polyhaven.org/file/ph-assets/Models/jpg/1k/wooden_crate_02/wooden_crate_02_nor_gl_1k.jpg https://polyhaven.com/a/wooden_crate_02 https://api.polyhaven.com/files/wooden_crate_02 https://polyhaven.com/license
- 경로: `assets/models/props/wooden_crate_02/textures/wooden_crate_02_nor_gl_1k.jpg`
- 용도: 시각(파괴 가능 소품 텍스처): 나무 화물 크레이트 법선(OpenGL, Y+) 1K 맵. FR-03 파괴 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Poly Haven 1k jpg 를 수정 없이 사용). Poly Haven 은 모든 에셋을 CC0 로 배포한다(https://polyhaven.com/license). 받은 파일의 md5 는 Poly Haven files API 가 알려 준 값과 일치
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:59342f730c9f336950f796ef5e4c3b8c794ce5adbd54d98a2ecb679a7e4ae5e8`
- 확인자: omp

### asset-quaternius-arena_crawler_a-glb

- 표기: Stylized Tracked Game Crawler A (Tank.glb), Quaternius (Tomás Laulhé). CC0 1.0.
- 저작자: Quaternius (Tomás Laulhé)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/trebeljahr/quaternius-showcase/main/public/glb/tank_pack/Tank.glb https://quaternius.com/ https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_crawler_a.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): 비실존 스타일라이즈드 궤도 게임 크롤러 A 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Quaternius CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:1e46eaeef496c569f7b8e85aae8c49e113568d12c0f303e641b7a3d2e0b4b700`
- 확인자: omp

### asset-quaternius-arena_crawler_b-glb

- 표기: Stylized Tracked Game Crawler B (Tank2.glb), Quaternius (Tomás Laulhé). CC0 1.0.
- 저작자: Quaternius (Tomás Laulhé)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/trebeljahr/quaternius-showcase/main/public/glb/tank_pack/Tank2.glb https://quaternius.com/ https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/arena/arena_crawler_b.glb`
- 용도: 시각(대결 아레나 게임 전용 3D 모델, export_policy=game_only): 비실존 스타일라이즈드 궤도 게임 크롤러 B 시각 메시. 게임 물리입니다. 실제 무기의 성능이 아닙니다
- 변경 내역: 없음(Quaternius CC0 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:d46acaeb563f401bfb389bd7708342f97d0cd62f9b2c6dc88f8537be8c85ed80`
- 확인자: omp

### asset-quaternius-boat_wsail-glb

- 표기: BoatWSail 3D Model, Quaternius (Tomás Laulhé). CC0 1.0.
- 저작자: Quaternius (Tomás Laulhé)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/QuirkyCort/gears/master/public/models/Quaternius%20-%20Ships/BoatWSail.glb https://quaternius.com/ https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/maritime/boat_wsail.glb`
- 용도: 시각(해상 선박 3D 모델): 돛단 보트 GLB 메시. FL-05c 바다 보트 Halo 영상 및 Studio 3D 에셋 카탈로그에서 사용
- 변경 내역: 없음(Quaternius CC0 Ships 팩 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:dd0d959f66c058e2afcfc01227f80b83347b5105d324690596a0c0eb6e65fb95`
- 확인자: omp

### asset-quaternius-sail_ship-glb

- 표기: Sail Ship 3D Model, Quaternius (Tomás Laulhé). CC0 1.0.
- 저작자: Quaternius (Tomás Laulhé)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/QuirkyCort/gears/master/public/models/Quaternius%20-%20Ships/Sail%20ship.glb https://quaternius.com/ https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/maritime/sail_ship.glb`
- 용도: 시각(해상 선박 3D 모델): 대형 범선 GLB 메시. CB-09b 해상 대결 파랑 진영(p1) Halo 영상 및 Studio 3D 에셋 카탈로그에서 사용
- 변경 내역: 없음(Quaternius CC0 Ships 팩 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:797c86a5d558e543a623b7e963982f2c447941d79eeff19ee5ac77a4f02dc8ea`
- 확인자: omp

### asset-quaternius-street_bridge-glb

- 표기: Street Pack (Street_Bridge.glb), Quaternius (Tomás Laulhé). CC0 1.0.
- 저작자: Quaternius (Tomás Laulhé)
- 라이선스: CC0-1.0
- 원본: https://raw.githubusercontent.com/trebeljahr/quaternius-showcase/main/public/glb/street_pack/Street_Bridge.glb https://quaternius.com/ https://creativecommons.org/publicdomain/zero/1.0/
- 경로: `assets/models/props/street_bridge.glb`
- 용도: 시각(파괴·구조 소품 3D 모델): 스타일라이즈드 도로 교량 GLB 메시. FR-03 소품 쇼케이스 및 Studio 3D 카탈로그에서 사용
- 변경 내역: 없음(Quaternius CC0 Street Pack 원본 glb 를 수정 없이 사용)
- 받은 날짜: 2026-12-12
- 원본 해시: `sha256:072acf8c0cb3d1375887e24fc82655a87e1bb6adf47644e140471e7c5d041d20`
- 확인자: omp

### asset-sss-earth-2k

- 표기: 2k Earth Daymap Texture, Solar System Scope (INOVE), CC BY 4.0, https://creativecommons.org/licenses/by/4.0/
- 저작자: Solar System Scope (INOVE)
- 라이선스: CC-BY-4.0
- 원본: https://upload.wikimedia.org/wikipedia/commons/c/c3/Solarsystemscope_texture_2k_earth_daymap.jpg https://www.solarsystemscope.com/textures/ https://creativecommons.org/licenses/by/4.0/
- 경로: `assets/textures/planets/earth_2k.jpg`
- 용도: 시각(행성 구면 텍스처): 지구 주간 2K 정방형 도법 텍스처(2048x1024). SP-06 지구 저궤도 Halo 지구본 렌더 및 Studio 3D 쇼케이스에서 사용
- 변경 내역: 없음(Solar System Scope 2K equirectangular jpg 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:767ee1dc6eb3802699bfccf6f264880f8acd0b80de3191cd24984fe279b07b7c`
- 확인자: omp

### asset-sss-mars-2k

- 표기: 2k Mars Texture, Solar System Scope (INOVE), CC BY 4.0, https://creativecommons.org/licenses/by/4.0/
- 저작자: Solar System Scope (INOVE)
- 라이선스: CC-BY-4.0
- 원본: https://upload.wikimedia.org/wikipedia/commons/4/46/Solarsystemscope_texture_2k_mars.jpg https://www.solarsystemscope.com/textures/ https://creativecommons.org/licenses/by/4.0/
- 경로: `assets/textures/planets/mars_2k.jpg`
- 용도: 시각(행성 구면 텍스처): 화성 2K 정방형 도법 텍스처(2048x1024). 행성 구면 렌더 및 Studio 3D 쇼케이스에서 사용
- 변경 내역: 없음(Solar System Scope 2K equirectangular jpg 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:2d187f3e77a98eaa8cea5f4cc722f633c122ef170b9e94ace6b5fb6cbc3f8e01`
- 확인자: omp

### asset-sss-moon-2k

- 표기: 2k Moon Texture, Solar System Scope (INOVE), CC BY 4.0, https://creativecommons.org/licenses/by/4.0/
- 저작자: Solar System Scope (INOVE)
- 라이선스: CC-BY-4.0
- 원본: https://upload.wikimedia.org/wikipedia/commons/2/26/Solarsystemscope_texture_2k_moon.jpg https://www.solarsystemscope.com/textures/ https://creativecommons.org/licenses/by/4.0/
- 경로: `assets/textures/planets/moon_2k.jpg`
- 용도: 시각(행성 구면 텍스처): 달 2K 정방형 도법 텍스처(2048x1024). 행성 구면 렌더 및 Studio 3D 쇼케이스에서 사용
- 변경 내역: 없음(Solar System Scope 2K equirectangular jpg 를 수정 없이 사용)
- 받은 날짜: 2026-12-11
- 원본 해시: `sha256:2764ba6535ea0481a062846ee033cc7a909dae05b31a8fd13f3e98f3a7fd92bd`
- 확인자: omp

## 의존성 (dependency)

### dep-@pmndrs/handle-6.6.32

- 표기: @pmndrs/handle, Copyright 2024 Bela Bohlender; Copyright 2023 Coconut Capital. MIT License.
- 저작자: Bela Bohlender; Coconut Capital
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@pmndrs/handle/v/6.6.32 https://github.com/pmndrs/xr https://github.com/pmndrs/xr/blob/main/LICENSE
- 경로: `spikes/webxr/package.json`
- 용도: 실행 의존성: WebXR 스파이크(A0-02b)의 잡고 옮기기(HandleStore). 부품 하나를 컨트롤러로 잡아 옮긴다
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. spikes/webxr/package.json 의 dependencies 와 pnpm-lock.yaml 에서 6.6.32 로 고정. package.json 의 license 필드는 'SEE LICENSE IN LICENSE' 이고 패키지에 든 LICENSE 파일 본문은 MIT 라이선스(Copyright 2024 Bela Bohlender; Copyright 2023 Coconut Capital)다
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:30f1aef478daa0baeee96289fe22f9d75fd94d0fff3f9ad3331b4ddde79b5a0c`
- 확인자: omp

### dep-@pmndrs/pointer-events-6.6.32

- 표기: @pmndrs/pointer-events, Copyright 2024 Bela Bohlender; Copyright 2023 Coconut Capital. MIT License.
- 저작자: Bela Bohlender; Coconut Capital
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@pmndrs/pointer-events/v/6.6.32 https://github.com/pmndrs/xr https://github.com/pmndrs/xr/blob/main/LICENSE
- 경로: `spikes/webxr/package.json`
- 용도: 실행 의존성: WebXR 스파이크(A0-02b)의 오프라인 테스트가 실제 grab 포인터를 쓴다. @pmndrs/xr 과 @pmndrs/handle 의 추이 의존성이기도 하다
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. spikes/webxr/package.json 의 dependencies 와 pnpm-lock.yaml 에서 6.6.32 로 고정. package.json 의 license 필드는 'SEE LICENSE IN LICENSE' 이고 패키지에 든 LICENSE 파일 본문은 MIT 라이선스(Copyright 2024 Bela Bohlender; Copyright 2023 Coconut Capital)다
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:abe6e4e612e621647cbeda56e82394b393573724dc258286baf7e5877bb3a634`
- 확인자: omp

### dep-@pmndrs/xr-6.6.32

- 표기: @pmndrs/xr, Copyright 2024 Bela Bohlender; Copyright 2023 Coconut Capital. MIT License.
- 저작자: Bela Bohlender; Coconut Capital
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@pmndrs/xr/v/6.6.32 https://github.com/pmndrs/xr https://github.com/pmndrs/xr/blob/main/LICENSE
- 경로: `spikes/webxr/package.json`
- 용도: 실행 의존성: WebXR 스파이크(A0-02b)의 three.js XR 입력(컨트롤러 포인터 이벤트)과 세션 진입. 추이 의존성 zustand 4.5.7, meshline 3.3.1, @iwer/devui 1.1.2, @iwer/sem 0.2.5(모두 MIT)는 이 패키지의 것이다
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. spikes/webxr/package.json 의 dependencies 와 pnpm-lock.yaml 에서 6.6.32 로 고정. package.json 의 license 필드는 'SEE LICENSE IN LICENSE' 이고 패키지에 든 LICENSE 파일 본문은 MIT 라이선스(Copyright 2024 Bela Bohlender; Copyright 2023 Coconut Capital)다
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:0ba098818d9442c9fdf9852c7e3ee59585d245e53842bedc061f03806e7f9bb6`
- 확인자: omp

### dep-@types/node-26.6.6

- 표기: @types/node, DefinitelyTyped contributors. MIT License.
- 저작자: DefinitelyTyped contributors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@types/node/v/26.6.6 https://github.com/DefinitelyTyped/DefinitelyTyped https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/LICENSE
- 경로: `tools/design/package.json`
- 용도: 개발 도구: tools/design 및 packages/ui 토큰 생성 스크립트와 테스트의 node:* 타입
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. tools/design/package.json과 packages/ui/package.json 의 devDependencies와 pnpm-lock.yaml 에서 26.6.6 로 고정.
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:7ef006842f7a647868e9d53588148cb058008b107aea6a728143730bee020456`
- 확인자: omp

### dep-@types/pngjs-6.0.5

- 표기: @types/pngjs, DefinitelyTyped contributors. MIT License.
- 저작자: DefinitelyTyped contributors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@types/pngjs/v/6.0.5 https://github.com/DefinitelyTyped/DefinitelyTyped https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/LICENSE
- 경로: `tools/design/package.json`
- 용도: 개발 도구: pngjs 타입(tsc lint)
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. tools/design/package.json 의 devDependencies와 pnpm-lock.yaml 에서 6.0.5 로 고정.
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:db919544cdd5c9bd50928619fee0498341e4c0845b03d38752b510cff3994e07`
- 확인자: omp

### dep-@types/react-19.3.0

- 표기: @types/react, DefinitelyTyped contributors. MIT License.
- 저작자: DefinitelyTyped contributors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@types/react/v/19.3.0 https://github.com/DefinitelyTyped/DefinitelyTyped https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/LICENSE
- 경로: `packages/ui/package.json`
- 용도: 개발 도구: React 타입(tsc lint·빌드)
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. packages/ui/package.json 의 devDependencies와 pnpm-lock.yaml 에서 19.3.0 로 고정. 하위 의존성의 라이선스는 pnpm licenses list 로 확인(MIT, Apache-2.0, BSD-3-Clause, ISC, MPL-2.0)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:ffa77ffdbdc82e5f67a0fd74d750990375a7dfd8685ec7f10a27c0db128f7766`
- 확인자: omp

### dep-@types/react-dom-19.3.0

- 표기: @types/react-dom, DefinitelyTyped contributors. MIT License.
- 저작자: DefinitelyTyped contributors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@types/react-dom/v/19.3.0 https://github.com/DefinitelyTyped/DefinitelyTyped https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/LICENSE
- 경로: `packages/ui/package.json`
- 용도: 개발 도구: react-dom/server 타입
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. packages/ui/package.json 의 devDependencies와 pnpm-lock.yaml 에서 19.3.0 로 고정. 하위 의존성의 라이선스는 pnpm licenses list 로 확인(MIT, Apache-2.0, BSD-3-Clause, ISC, MPL-2.0)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:0782e1cd4af4a6a030843235a48e55dc690c36f9428b0b672dc53350806dcf21`
- 확인자: omp

### dep-@vitejs/plugin-react-6.3.1

- 표기: @vitejs/plugin-react, Copyright (c) 2022-present VoidZero Inc. & Vite Contributors. MIT License.
- 저작자: Vite contributors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@vitejs/plugin-react/v/6.3.1 https://github.com/vitejs/vite-plugin-react https://github.com/vitejs/vite-plugin-react/blob/main/LICENSE
- 경로: `apps/studio/package.json`
- 용도: 개발·빌드 도구: Vite React 플러그인(apps/studio, C-04)
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. apps/studio/package.json 의 devDependencies 와 pnpm-lock.yaml 에서 6.3.1 로 고정. 하위 의존성의 라이선스는 pnpm licenses list 로 확인(Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, MIT, MPL-2.0)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:669096b9f64ed779b108c98f20ef99646e24024fbff5b961638d6d9cd33f3e79`
- 확인자: omp

### dep-annotated-types-0.8.0

- 표기: annotated-types, Copyright (c) 2022 the contributors. MIT License.
- 저작자: Adrian Garcia Badaracco; Samuel Colvin; Zac Hatfield-Dodds
- 라이선스: MIT
- 원본: https://pypi.org/project/annotated-types/0.8.0/ https://github.com/annotated-types/annotated-types
- 경로: `packages/core/pyproject.toml`
- 용도: pydantic 의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). packages/core/pyproject.toml 의 pydantic>=2.14,<3 과 uv.lock 에서 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:13b2beaad985e05e2d6407ee4c4f35590b11f8d693a258a561055cac8f64cab7`
- 확인자: omp

### dep-anyio-4.16.0

- 표기: anyio, MIT.
- 저작자: Alex Grönholm
- 라이선스: MIT
- 원본: https://pypi.org/project/anyio/4.16.0/ https://github.com/agronholm/anyio
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: httpx2 이(가) 요구하며 uv.lock 에서 4.16.0 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:59bb03251907983d1603d27c3087ddb1e93299ea2163adcdba37899a4fb12ffb`
- 확인자: omp

### dep-anytree-2.13.0

- 표기: anytree, Apache License 2.0.
- 저작자: c0fec0de
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/anytree/2.13.0/ https://github.com/c0fec0de/anytree
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 2.13.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:c9d3aa6825fdd06af7ebb05b4ef291d2db63e62bb1f9b7d9b71354be9d362714`
- 확인자: omp

### dep-asttokens-3.0.2

- 표기: asttokens, Copyright Grist Labs. Apache License 2.0.
- 저작자: Dmitry Sagalovskiy, Grist Labs
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/asttokens/3.0.2/ https://github.com/gristlabs/asttokens
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: stack-data 이(가) 요구하며 uv.lock 에서 3.0.2 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:3ecdbd8f2cc195f53ccada3a613538bb5f9ef6f6869129f13e03c30a677b8fe2`
- 확인자: omp

### dep-attrs-26.1.0

- 표기: attrs, Copyright (c) 2015 Hynek Schlawack and the attrs contributors. MIT License.
- 저작자: Hynek Schlawack; attrs contributors
- 라이선스: MIT
- 원본: https://pypi.org/project/attrs/26.1.0/ https://github.com/python-attrs/attrs
- 경로: `pyproject.toml`
- 용도: jsonschema 의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 루트 pyproject.toml 의 dev 그룹(jsonschema>=4.26)과 uv.lock 에서 26.1.0 로 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:d03ceb89cb322a8fd706d4fb91940737b6642aa36998fe130a9bc96c985eff32`
- 확인자: omp

### dep-av-18.1.0

- 표기: PyAV, Copyright (c) 2008-2023 Mike Boers, Jeremy Lainé and contributors. BSD-3-Clause License. 휠에 번들된 FFmpeg, libx264, libx265 는 각각 LGPL/GPL 이다(결정 대기: I-01c).
- 저작자: PyAV contributors
- 라이선스: BSD-3-Clause AND LGPL-2.1-or-later AND GPL-2.0-or-later
- 원본: https://pypi.org/project/av/18.1.0/ https://github.com/PyAV-Org/PyAV https://github.com/PyAV-Org/PyAV/blob/main/LICENSE.txt
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 받아쓰기 입력 오디오 디코딩(wav, mp3, ogg, webm/opus, m4a)
- 변경 내역: 없음(수정 없이 사용). faster-whisper 1.2.1 의 의존성이며 packages/engine/pyproject.toml 의 `av>=11,<19` 와 uv.lock 에서 18.1.0 으로 고정(faster-whisper 1.2.1 이 av 19 가 없앤 av.open(metadata_errors=...)를 부른다). 해시는 sdist. **휠은 실제로 배포되는 묶음 기준으로 GPL-2.0-or-later 다.** 위 표현식은 그 묶음의 구성요소를 모두 적은 것이다(PyAV 코드 BSD-3-Clause, FFmpeg 계열 LGPL, libx264/libx265 GPL-2.0-or-later). libx264 와 libx265 가 같은 휠 안에서 libavcodec 에 링크되므로 휠 전체를 받는 쪽에 유효한 조건은 GPL 쪽이다. PyAV 코드는 BSD-3-Clause 이고 번들 FFmpeg 는 `--enable-version3`(LGPL-3.0-or-later 로 구성, avcodec_license() 가 `LGPL version 3 or later`, `--enable-gpl` 없음)이지만 같은 휠에 별도 공유 라이브러리로 libx264 와 libx265(둘 다 GPL-2.0-or-later 로 배포)가 들어 있고 libavcodec 이 링크한다(macOS arm64 휠 `otool -L` 과 Linux x86-64 휠 av.libs 목록에서 확인). 상류 유지보수자는 휠을 "LGPLv2.1+ OR GPLv2+"로 설명한다(PyAV-Org/PyAV#2270). `import av` 하면 GPL 라이브러리가 프로세스에 올라온다. 배포(설치 프로그램, 이미지, 호스팅 빌드) 전에 창업자 결정이 필요하다: 이슈 [I-01c] PyAV 휠의 GPL 구성요소 배포 결정. 그 전까지 개발 환경(uv sync)에서만 쓴다. LicenseRef 가 아니라 SPDX 표현식으로 적었다
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:47bfc286e1bc9de7ab4681fc2b575cd2460a66919d31ffe1bd5aa54fae531a28`
- 확인자: omp

### dep-bd-materials-0.2.6

- 표기: bd_materials, Copyright Bernhard Walter. Apache License 2.0.
- 저작자: Bernhard Walter
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/bd-materials/0.2.6/ https://github.com/bernhard-42/bd_materials
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 0.2.6 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:150eefb474b0a9a4496839a84d5548153aca998c254a1ce3da28ebe22112ef5e`
- 확인자: omp

### dep-build123d-0.14.0

- 표기: build123d, Copyright Roger Maitland and contributors. Apache License 2.0.
- 저작자: Roger Maitland and build123d contributors
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/build123d/0.14.0/ https://github.com/gumyr/build123d
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 커널로 임의 형상 질량·관성 계산(B-01e) kinetra_engine.parts.kernel
- 변경 내역: 없음(수정 없이 사용). packages/engine/pyproject.toml 의 dependencies(build123d==0.14.0)와 uv.lock 에서 고정. 해시는 PyPI sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:6bece327297389b99d176c55116fb0a1f637692fbb7a31b9674cd13a72e35332`
- 확인자: omp

### dep-cadquery-ocp-novtk-8.0.1.1.0

- 표기: cadquery-ocp-novtk (OCP), Copyright CadQuery / Bernhard Walter, Apache License 2.0; bundles Open CASCADE Technology (OCCT 8.0.1), LGPL-2.1-only with OCCT Exception 1.0.
- 저작자: Bernhard Walter; CadQuery / OCP contributors; Open Cascade SAS
- 라이선스: Apache-2.0 AND LGPL-2.1-only AND LicenseRef-OCCT-Exception-1.0
- 원본: https://pypi.org/project/cadquery-ocp-novtk/8.0.1.1.0/ https://github.com/CadQuery/OCP https://dev.opencascade.org/resources/licensing
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 8.0.1.1.0 로 고정(루트는 build123d). 해시는 PyPI 휠 cadquery_ocp_novtk-8.0.1.1.0-cp311-cp311-macosx_11_0_arm64.whl(sdist 없음). LicenseRef 사유: OCP Python 바인딩은 Apache-2.0 이고, 휠에 번들된 Open CASCADE Technology(OCCT 8.0.1)는 LGPL-2.1-only with OCCT Exception 1.0(SPDX 허용 목록 외 예외 문구; 정적·동적 링크 허용)이다
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:1068b21e450451afba778687f94e9d4c5b3d974c736e3748e31015c33d443d23`
- 확인자: omp

### dep-cadquery-ocp-proxy-8.0.1.1.0

- 표기: cadquery-ocp-proxy, Copyright Bernhard Walter. Apache License 2.0.
- 저작자: Bernhard Walter
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/cadquery-ocp-proxy/8.0.1.1.0/
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: cadquery-ocp-novtk, ocp-gordon, ocpsvg 이(가) 요구하며 uv.lock 에서 8.0.1.1.0 로 고정(루트는 build123d). 해시는 PyPI 휠 cadquery_ocp_proxy-8.0.1.1.0-py3-none-any.whl(sdist 없음)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:98c71bb60cfb651afe179b134ab88580fd75384fce0cc6d633f727002cd18abd`
- 확인자: omp

### dep-certifi-2026.11.20

- 표기: certifi, Mozilla Public License 2.0.
- 저작자: Kenneth Reitz and certifi contributors
- 라이선스: MPL-2.0
- 원본: https://pypi.org/project/certifi/2026.11.20/ https://github.com/certifi/python-certifi
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: requests 이(가) 요구하며 uv.lock 에서 2026.11.20 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:af1cb240a8133f105aa52684a3a3258339d7f2fd0bd4e2812698ff5cf5588c4e`
- 확인자: omp

### dep-charset-normalizer-3.5.3

- 표기: charset-normalizer, Copyright Ahmed R. Tahri. MIT License.
- 저작자: Ahmed R. Tahri
- 라이선스: MIT
- 원본: https://pypi.org/project/charset-normalizer/3.5.3/ https://github.com/jawah/charset_normalizer
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: requests 이(가) 요구하며 uv.lock 에서 3.5.3 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:a250888753faa289e2997962fbb17c4960cbdb58575533ca6fceee68c224bdff`
- 확인자: omp

### dep-click-8.5.1

- 표기: click, BSD-3-Clause.
- 저작자: Pallets
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/click/8.5.1/ https://github.com/pallets/click
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: huggingface-hub 이(가) 요구하며 uv.lock 에서 8.5.1 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:9bbfada76703fd1d784b83eea012e3e8c6a001a876543ef104fa56aaaeb072b4`
- 확인자: omp

### dep-colorama-0.4.6

- 표기: colorama, Copyright Jonathan Hartley. BSD 3-Clause License.
- 저작자: Jonathan Hartley
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/colorama/0.4.6/ https://github.com/tartley/colorama
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython 이(가) 요구하며 uv.lock 에서 0.4.6 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:08695f5cb7ed6e0531a20572697297273c47b8cae5a63ffc6d6ed5c201be6e44`
- 확인자: omp

### dep-ctranslate2-4.9.0

- 표기: CTranslate2, Copyright (c) 2018 OpenNMT. MIT License. Linux 휠: Intel oneMKL (Intel Simplified Software License), oneDNN (Apache-2.0), libgomp (GPL-3.0-or-later WITH GCC-exception-3.1).
- 저작자: OpenNMT / SYSTRAN
- 라이선스: MIT AND Apache-2.0 AND LicenseRef-Intel-ISSL AND GPL-3.0-or-later WITH GCC-exception-3.1
- 원본: https://pypi.org/project/ctranslate2/4.9.0/ https://github.com/OpenNMT/CTranslate2 https://github.com/OpenNMT/CTranslate2/blob/master/LICENSE
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: Whisper 모델 추론 엔진(CPU int8). 로컬 받아쓰기(I-01a)
- 변경 내역: 없음(수정 없이 사용). faster-whisper 1.2.1 의 의존성(ctranslate2<5,>=4.0)이며 uv.lock 에서 4.9.0 으로 고정. 해시는 macOS arm64 cp312 휠(sdist 없음). 다른 플랫폼의 휠 해시는 uv.lock. LicenseRef 사유: ctranslate2 자체는 MIT 이다. **Linux x86-64 휠(CI 와 배포가 설치하는 것, sha256 5d9b3edd73ba665f16a19cd3a498ce74fbfb6204bc0ac321f00f2600a41e8810)의 libctranslate2 에는 Intel oneMKL(바이너리로 정적 포함, 문자열 `Intel oneMKL …`)과 oneDNN(Apache-2.0)이 들어 있고 libgomp(GPL-3.0-or-later WITH GCC-exception-3.1, SBOM: almalinux libgomp 8.5.0)가 함께 온다.** oneMKL 은 Intel Simplified Software License(October 2022, https://www.intel.com/content/www/us/en/developer/articles/license/end-user-license-agreement.html)이다: 바이너리 재배포를 허용하되 저작권 고지와 약관을 배포물과 문서에 재현해야 하고(휠에는 그 라이선스 파일이 없다 [확인 필요]), 이름을 홍보에 쓸 수 없으며, 역공학·수정이 금지된다. 로열티와 재배포 수 제한은 없다(Intel oneMKL License FAQ 2019, `인용`). macOS arm64 휠에는 MKL 이 없다(Accelerate/Ruy 경로, libctranslate2.4.9.0.dylib 만 번들). 재배포하는 순간(S1 에는 없음) 고지문을 만들어야 한다
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:ca2cc29f5d561e231c15e9e97b13dcbd1913d6615b727fafa1eeffcb0c1f242a`
- 확인자: omp

### dep-dataclasses-json-0.6.7

- 표기: dataclasses-json, MIT License.
- 저작자: Charles Li and contributors
- 라이선스: MIT
- 원본: https://pypi.org/project/dataclasses-json/0.6.7/ https://github.com/lidatong/dataclasses-json
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: pygltflib 이(가) 요구하며 uv.lock 에서 0.6.7 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:b6b3e528266ea45b9535223bc53ca645f5208833c29229e847b3f26a1cc55fc0`
- 확인자: omp

### dep-deprecated-1.3.1

- 표기: Deprecated, Copyright Laurent Laporte. MIT License.
- 저작자: Laurent Laporte
- 라이선스: MIT
- 원본: https://pypi.org/project/deprecated/1.3.1/ https://github.com/laurent-laporte-pro/deprecated
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: pygltflib 이(가) 요구하며 uv.lock 에서 1.3.1 로 고정(루트는 build123d). 해시는 sdist (uv.lock 다중 Python 버전 해결에 포함)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:b1b50e0ff0c1fddaa5708a2c6b0a6588bb09b892825ab2b214ac9ea9d92a5223`
- 확인자: omp

### dep-deprecated-3.0.1

- 표기: Deprecated, Copyright Laurent Laporte. MIT License.
- 저작자: Laurent Laporte
- 라이선스: MIT
- 원본: https://pypi.org/project/deprecated/3.0.1/ https://github.com/laurent-laporte-pro/deprecated
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: pygltflib 이(가) 요구하며 uv.lock 에서 3.0.1 로 고정(루트는 build123d). 해시는 sdist (uv.lock 다중 Python 버전 해결에 포함)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:2f5a9fecc9961e26462846cf1e57f73a612b1d0b79c27dceeed8de647beadcee`
- 확인자: omp

### dep-esbuild-0.28.2

- 표기: esbuild, Copyright (c) 2020 Evan Wallace. MIT License.
- 저작자: Evan Wallace
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/esbuild/v/0.28.2 https://github.com/evanw/esbuild https://github.com/evanw/esbuild/blob/main/LICENSE.md
- 경로: `spikes/webxr/package.json`
- 용도: 개발 도구: WebXR 스파이크(A0-02b)의 페이지 번들(build.mjs). 번들은 dist/ 에 만들어지고 저장소에 들어오지 않는다
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. spikes/webxr/package.json 의 devDependencies 와 pnpm-lock.yaml 에서 0.28.2 로 고정. 플랫폼 바이너리 @esbuild/darwin-arm64 0.28.2(MIT)는 이 패키지의 선택 의존성
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:e045f94c235c7adc50e77ba2a579c7bec41b496b6b47c3a7845f7c1e19959a88`
- 확인자: omp

### dep-esbuild-0.28.2-web-client

- 표기: esbuild, Copyright (c) 2020 Evan Wallace. MIT License.
- 저작자: Evan Wallace
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/esbuild/v/0.28.2 https://github.com/evanw/esbuild https://github.com/evanw/esbuild/blob/main/LICENSE.md
- 경로: `spikes/web-client/package.json`
- 용도: 개발 도구: A0-02c 공유 페이지 스크립트(three.js 포함)를 하나의 번들로 묶고 줄이는 빌드. 측정용 스파이크이며 제품 코드가 아님
- 변경 내역: 없음(수정 없이 사용). 해시는 `npm pack esbuild@0.28.2` tgz 의 sha256. spikes/web-client/package.json 의 devDependencies 와 pnpm-lock.yaml 에서 0.28.2 로 고정
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:e045f94c235c7adc50e77ba2a579c7bec41b496b6b47c3a7845f7c1e19959a88`
- 확인자: omp

### dep-executing-2.3.0

- 표기: executing, Copyright Alex Hall. MIT License.
- 저작자: Alex Hall
- 라이선스: MIT
- 원본: https://pypi.org/project/executing/2.3.0/ https://github.com/alexmojaki/executing
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: stack-data 이(가) 요구하며 uv.lock 에서 2.3.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:15919cb5d667e5cb4e099511971d00d659573fff2dd5c4e6cd8b71636c7858d2`
- 확인자: omp

### dep-ezdxf-1.4.5

- 표기: ezdxf, Copyright Manfred Moitzi. MIT License.
- 저작자: Manfred Moitzi
- 라이선스: MIT
- 원본: https://pypi.org/project/ezdxf/1.4.5/ https://github.com/mozman/ezdxf
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 1.4.5 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:a6c3bbc1a65ce764d97c5beafe6ae693d8ed14c6cdae366b50e1974a79d4a00a`
- 확인자: omp

### dep-faster-whisper-1.2.1

- 표기: faster-whisper, Copyright (c) 2023 SYSTRAN. MIT License.
- 저작자: SYSTRAN
- 라이선스: MIT
- 원본: https://pypi.org/project/faster-whisper/1.2.1/ https://github.com/SYSTRAN/faster-whisper https://github.com/SYSTRAN/faster-whisper/blob/master/LICENSE
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 한국어 받아쓰기(I-01a) kinetra_engine.stt. 결정과 근거는 docs/decisions/stt.md
- 변경 내역: 없음(수정 없이 사용). packages/engine/pyproject.toml 의 dependencies(faster-whisper==1.2.1)와 uv.lock 에서 고정. 해시는 PyPI 의 py3-none-any 휠(sdist 없음). 휠에 Silero VAD v6 ONNX(MIT)가 들어 있다
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:79a66ad50688c0b794dd501dc340a736992a6342f7f95e5811be60b5224a26a7`
- 확인자: omp

### dep-filelock-4.2.10

- 표기: filelock, MIT.
- 저작자: Bernát Gábor and contributors
- 라이선스: MIT
- 원본: https://pypi.org/project/filelock/4.2.10/ https://github.com/tox-dev/filelock
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: huggingface-hub 이(가) 요구하며 uv.lock 에서 4.2.10 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:fcc3c0cb8bfe7f4b3bb0e231c04b15dbad068cb3c2515f343d8fde4dce93bd5d`
- 확인자: omp

### dep-flatbuffers-25.12.19

- 표기: flatbuffers, Apache-2.0.
- 저작자: Google (Derek Bailey)
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/flatbuffers/25.12.19/ https://github.com/google/flatbuffers
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: onnxruntime 이(가) 요구하며 uv.lock 에서 25.12.19 로 고정(루트는 faster-whisper). 해시는 PyPI 휠 flatbuffers-25.12.19-py2.py3-none-any.whl(sdist 없음)
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:7634f50c427838bb021c2d66a3d1168e9d199b0607e6329399f04846d42e20b4`
- 확인자: omp

### dep-fonttools-4.69.1

- 표기: fontTools, Copyright Just van Rossum and contributors. MIT License.
- 저작자: Just van Rossum and fontTools contributors
- 라이선스: MIT
- 원본: https://pypi.org/project/fonttools/4.69.1/ https://github.com/fonttools/fonttools
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d, ezdxf 이(가) 요구하며 uv.lock 에서 4.69.1 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:d09a2ea8ed4c71ac52e789ba9313da3e26cee3f812400d7e8a8b3a38d0f98dfe`
- 확인자: omp

### dep-fsspec-2026.9.0

- 표기: fsspec, BSD-3-Clause.
- 저작자: Martin Durant and contributors
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/fsspec/2026.9.0/ https://github.com/fsspec/filesystem_spec
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: huggingface-hub 이(가) 요구하며 uv.lock 에서 2026.9.0 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:0f08147951c8cb31d844c3547d631053b127863b60be04cf06e121333ee0e2fe`
- 확인자: omp

### dep-gltf-validator-2.0.0-dev.3.10

- 표기: glTF Validator, Copyright The Khronos Group Inc. Apache License 2.0. 컴파일된 코드에 Dart SDK(Copyright 2012 the Dart project authors, BSD-3-Clause), yaml(Kirill Simonov, MIT), node_preamble(Michael Bullington, MIT), PrismJS(Lea Verou, MIT), vector_math(Andrew Magill 외, Zlib).
- 저작자: The Khronos Group Inc.
- 라이선스: Apache-2.0 AND BSD-3-Clause AND MIT AND Zlib
- 원본: https://www.npmjs.com/package/gltf-validator/v/2.0.0-dev.3.10 https://github.com/KhronosGroup/glTF-Validator https://github.com/KhronosGroup/glTF-Validator/blob/main/LICENSE
- 경로: `tools/gltf-check/package.json`
- 용도: 테스트 도구: B-01c 부품 glTF 를 Khronos 공식 검증기로 검증(tools/gltf-check validate). 제품 코드에 들어가지 않는다
- 변경 내역: 없음(수정 없이 사용). 해시는 npm 배포 tarball 의 sha256. tools/gltf-check/package.json 의 devDependencies 와 pnpm-lock.yaml 에서 2.0.0-dev.3.10 으로 고정. 패키지 자신은 Apache-2.0, 동봉된 NOTICES 는 컴파일된 JS 에 들어 있는 Dart SDK(BSD-3-Clause, Copyright 2012 the Dart project authors), yaml(MIT, Kirill Simonov), node_preamble(MIT, Michael Bullington), PrismJS(MIT, Lea Verou), vector_math(Zlib, Andrew Magill 의 코드)를 적는다
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:4e03dbdc3bc0d1342afd5d2d7ae341a7e3474502ccb872b02dbbaddaee0fdec6`
- 확인자: omp

### dep-godot-4.7.2

- 표기: Godot Engine, Copyright (c) 2014-present Godot Engine contributors, (c) 2007-2014 Juan Linietsky, Ariel Manzur. MIT License. Jolt Physics, Copyright (c) 2021 Jorrit Rouwe. MIT License.
- 저작자: Godot Engine contributors; Juan Linietsky, Ariel Manzur (Jolt Physics: Jorrit Rouwe)
- 라이선스: MIT
- 원본: https://godotengine.org/ https://github.com/godotengine/godot/releases/tag/4.7.2-stable https://github.com/godotengine/godot/blob/4.7.2-stable/LICENSE.txt https://github.com/godotengine/godot/blob/4.7.2-stable/thirdparty/README.md
- 경로: `spikes/godot-jolt/scale.py`
- 용도: 실행 의존성: Godot + Jolt 한계 측정 스파이크(A0-03a/b)의 헤드리스 물리 실행과 웹 내보내기. 저장소에 들어오지 않고 제품 코드가 의존하지 않는다
- 변경 내역: 없음(공식 macOS universal 빌드 Godot_v4.7.2-stable_macos.universal.zip 을 수정 없이 사용. 해시는 그 zip 의 sha256; 릴리스의 SHA512-SUMS.txt 와도 일치(sha512 38aa16e5…69ca). 바이너리는 저장소 밖 ~/.cache/kinetra-godot 에 둔다. 번들 Jolt Physics 5.5.0 (MIT, Jorrit Rouwe, thirdparty/jolt_physics)은 같은 바이너리에 들어 있어 별도 행이 없다)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:c58a24e31d720be9d62f60cb5627c4e695fb72f21b0cfe1bc9ccaa9a3b3ba63e`
- 확인자: omp

### dep-h11-0.16.0

- 표기: h11, MIT.
- 저작자: Nathaniel J. Smith
- 라이선스: MIT
- 원본: https://pypi.org/project/h11/0.16.0/ https://github.com/python-hyper/h11
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: httpcore2 이(가) 요구하며 uv.lock 에서 0.16.0 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:4e35b956cf45792e4caa5885e69fba00bdbc6ffafbfa020300e549b208ee5ff1`
- 확인자: omp

### dep-happy-dom-21.0.4

- 표기: Happy DOM, Copyright (c) 2019 David Ortner. MIT License.
- 저작자: David Ortner (capricorn86)
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/happy-dom/v/21.0.4 https://github.com/capricorn86/happy-dom https://github.com/capricorn86/happy-dom/blob/master/LICENSE
- 경로: `apps/studio/package.json`
- 용도: 개발 도구: Vitest DOM 테스트 환경(apps/studio, C-04)
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. apps/studio/package.json 의 devDependencies 와 pnpm-lock.yaml 에서 21.0.4 로 고정. 하위 의존성의 라이선스는 pnpm licenses list 로 확인(Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, MIT, MPL-2.0)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:dab48a6ff5c17c6be99be1ef30ea82caa5f58172d12116413e20878246087109`
- 확인자: omp

### dep-hf-xet-1.8.0

- 표기: hf-xet, Apache-2.0.
- 저작자: Hugging Face
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/hf-xet/1.8.0/ https://github.com/huggingface/xet-core
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: huggingface-hub 이(가) 요구하며 uv.lock 에서 1.8.0 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:10ed23b51dacf7917d64f335c25048deb470efa755e9989b218fc0531386138e`
- 확인자: omp

### dep-httpcore2-2.16.0

- 표기: httpcore2, BSD-3-Clause.
- 저작자: Tom Christie
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/httpcore2/2.16.0/ https://github.com/pydantic/httpx2
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: httpx2 이(가) 요구하며 uv.lock 에서 2.16.0 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:c72cd0413563b17e1cd8354677dff887466f8ec2551679759e93126534428643`
- 확인자: omp

### dep-httpx2-2.16.0

- 표기: httpx2, BSD-3-Clause.
- 저작자: Tom Christie
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/httpx2/2.16.0/ https://github.com/pydantic/httpx2
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: huggingface-hub 이(가) 요구하며 uv.lock 에서 2.16.0 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:0d54c98128e8f2ff7fbbde0fca8c359e5f032edeaaaac443cdb7f31f685bcd7f`
- 확인자: omp

### dep-httpx2-jsfetch-1.0

- 표기: httpx2-jsfetch, BSD-3-Clause.
- 저작자: Hood Chatham
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/httpx2-jsfetch/1.0/ https://pypi.org/project/httpx2-jsfetch/1.0/
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: httpx2 이(가) 요구하며 uv.lock 에서 1.0 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:70a0e3eabfef7cce5ad9c629f7d01ca05e418f586646f4ddf14782e4c1454c60`
- 확인자: omp

### dep-huggingface-hub-2.4.0

- 표기: huggingface_hub, Copyright Hugging Face Inc. Apache License 2.0.
- 저작자: Hugging Face
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/huggingface-hub/2.4.0/ https://github.com/huggingface/huggingface_hub https://github.com/huggingface/huggingface_hub/blob/main/LICENSE
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 고정 리비전의 모델 내려받기와 로컬 캐시 조회(I-01a)
- 변경 내역: 없음(수정 없이 사용). faster-whisper 1.2.1 의 의존성(huggingface-hub>=0.21)이며 uv.lock 에서 고정. 해시는 sdist. `python -m kinetra_engine.stt fetch` 만 네트워크로 모델을 받고, Transcriber 는 local_files_only 로 읽는다
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:13a6158b9e3393d9d3f248ce99074d50c2a0a1449fb9d8e2f710751e2084c188`
- 확인자: omp

### dep-idna-3.20

- 표기: idna, BSD-3-Clause.
- 저작자: Kim Davies
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/idna/3.20/ https://github.com/kjd/idna
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: anyio, httpx2 이(가) 요구하며 uv.lock 에서 3.20 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:a7db850025b95ded1eae8a46181a1a6c56c92c96f0e2b005d9ff8dc0210cab44`
- 확인자: omp

### dep-ipython-9.19.1

- 표기: IPython, Copyright The IPython Development Team. BSD 3-Clause License.
- 저작자: The IPython Development Team
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/ipython/9.19.1/ https://github.com/ipython/ipython
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 9.19.1 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:8d717edbe293adcb1b9fdeaad7ccfb1573f62d91bc10f0ae62604dbf31e6acac`
- 확인자: omp

### dep-ipython-pygments-lexers-1.2.0

- 표기: ipython-pygments-lexers, Copyright The IPython Development Team. BSD 3-Clause License.
- 저작자: The IPython Development Team
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/ipython-pygments-lexers/1.2.0/ https://github.com/ipython/ipython-pygments-lexers
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython 이(가) 요구하며 uv.lock 에서 1.2.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:d610f5400a7a0d81db15fb96b0a066d422b574b1f1af7c93910435b5f4a34d68`
- 확인자: omp

### dep-iwer-2.8.0

- 표기: IWER (Immersive Web Emulation Runtime), Copyright (c) Meta Platforms, Inc. and affiliates. MIT License.
- 저작자: Meta Platforms, Inc. and affiliates (Felix Zhang)
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/iwer/v/2.8.0 https://github.com/meta-quest/immersive-web-emulation-runtime https://github.com/meta-quest/immersive-web-emulation-runtime/blob/main/LICENSE
- 경로: `spikes/webxr/package.json`
- 용도: 실행 의존성: WebXR 스파이크(A0-02b)의 WebXR 에뮬레이터(Meta Quest 3 프로필). 헤드셋 없이 immersive-vr 세션과 컨트롤러를 스크립트로 구동한다
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. spikes/webxr/package.json 의 dependencies 와 pnpm-lock.yaml 에서 2.8.0 으로 고정. 추이 의존성 gl-matrix 3.4.4(MIT), webxr-layers-polyfill 1.1.0(Apache-2.0)
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:dd945dce10f8e8561615214a0015918296c93732d25c1fbd917b7de262cd977a`
- 확인자: omp

### dep-jedi-0.20.1

- 표기: Jedi, Copyright David Halter. MIT License.
- 저작자: David Halter
- 라이선스: MIT
- 원본: https://pypi.org/project/jedi/0.20.1/ https://github.com/davidhalter/jedi
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython 이(가) 요구하며 uv.lock 에서 0.20.1 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:2f71208c3f9c1bca057c0e90d3f272aba44ace88fc4067d7587e9e069331b7e5`
- 확인자: omp

### dep-jsonschema-4.26.0

- 표기: jsonschema, Copyright (c) 2013 Julian Berman. MIT License.
- 저작자: Julian Berman
- 라이선스: MIT
- 원본: https://pypi.org/project/jsonschema/4.26.0/ https://github.com/python-jsonschema/jsonschema
- 경로: `pyproject.toml`
- 용도: 개발 의존성: C-01d 의 스키마 검증 테스트(packages/core/tests/test_schema_export.py). 생성한 JSON Schema 가 예시를 받고 잘못된 입력을 거부하는지 확인
- 변경 내역: 없음(수정 없이 사용). 루트 pyproject.toml 의 dev 그룹(jsonschema>=4.26)과 uv.lock 에서 4.26.0 로 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:0c26707e2efad8aa1bfc5b7ce170f3fccc2e4918ff85989ba9ffa9facb2be326`
- 확인자: omp

### dep-jsonschema-specifications-2025.9.1

- 표기: jsonschema-specifications, Copyright (c) 2022 Julian Berman. MIT License.
- 저작자: Julian Berman
- 라이선스: MIT
- 원본: https://pypi.org/project/jsonschema-specifications/2025.9.1/ https://github.com/python-jsonschema/jsonschema-specifications
- 경로: `pyproject.toml`
- 용도: jsonschema 의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 루트 pyproject.toml 의 dev 그룹(jsonschema>=4.26)과 uv.lock 에서 2025.9.1 로 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:b540987f239e745613c7a9176f3edb72b832a4ac465cf02712288397832b5e8d`
- 확인자: omp

### dep-lib3mf-2.5.0

- 표기: lib3mf, Copyright 2024 3MF Consortium. BSD 3-Clause License.
- 저작자: 3MF Consortium
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/lib3mf/2.5.0/ https://github.com/3MFConsortium/lib3mf
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 2.5.0 로 고정(루트는 build123d). 해시는 PyPI 휠 lib3mf-2.5.0-py3-none-macosx_10_9_universal2.whl(sdist 없음)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:f7dc57ea22214fa92dac728ba66e58c4b24b775d467888262a820338d7d84145`
- 확인자: omp

### dep-marshmallow-3.26.2

- 표기: marshmallow, Copyright Steven Loria and contributors. MIT License.
- 저작자: Steven Loria and contributors
- 라이선스: MIT
- 원본: https://pypi.org/project/marshmallow/3.26.2/ https://github.com/marshmallow-code/marshmallow
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: dataclasses-json 이(가) 요구하며 uv.lock 에서 3.26.2 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:bbe2adb5a03e6e3571b573f42527c6fe926e17467833660bebd11593ab8dfd57`
- 확인자: omp

### dep-matplotlib-inline-0.2.2

- 표기: matplotlib-inline, Copyright The IPython Development Team. BSD 3-Clause License.
- 저작자: The IPython Development Team
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/matplotlib-inline/0.2.2/ https://github.com/ipython/matplotlib-inline
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython 이(가) 요구하며 uv.lock 에서 0.2.2 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:72f3fe8fce36b70d4a5b612f899090cd0401deddc4ea90e1572b9f4bfb058c79`
- 확인자: omp

### dep-model-faster-whisper-small-536b0662

- 표기: Whisper small (CTranslate2 변환: Systran/faster-whisper-small), Copyright (c) 2022 OpenAI. MIT License.
- 저작자: OpenAI (원 모델), SYSTRAN (CTranslate2 변환)
- 라이선스: MIT
- 원본: https://huggingface.co/Systran/faster-whisper-small/tree/536b0662742c02347bc0e980a01041f333bce120 https://github.com/openai/whisper https://github.com/openai/whisper/blob/main/LICENSE
- 경로: `packages/engine/src/kinetra_engine/stt/transcriber.py`
- 용도: 실행 의존성: 로컬 한국어 받아쓰기 모델(I-01a). 선택 근거와 정확도 한계는 docs/decisions/stt.md
- 변경 내역: 없음(수정 없이 사용). model.bin 의 sha256(483,546,902 B, Hugging Face LFS oid 와 내려받은 파일의 shasum 이 일치). 저장소에 넣지 않고 사용자 캐시(~/.cache/huggingface 또는 KINETRA_STT_MODEL_DIR)에 `python -m kinetra_engine.stt fetch` 로 받는다. 리비전과 해시는 transcriber.py 의 MODEL_REVISION, MODEL_SHA256 이 고정하고 불일치하면 ModelMissing
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671`
- 확인자: omp

### dep-mujoco-4.0.0

- 표기: MuJoCo, Copyright Google DeepMind. Apache License 2.0.
- 저작자: Google DeepMind
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/mujoco/4.0.0/ https://github.com/google-deepmind/mujoco https://github.com/google-deepmind/mujoco/blob/main/LICENSE
- 경로: `spikes/mujoco-limits/scale.py`
- 용도: 실행 의존성: MuJoCo 한계 측정 스파이크(A0-01a)의 물리 시뮬레이션과 물 스파이크(FL-01 spikes/mujoco-water/mujoco_water.py. 같은 고정 버전)
- 변경 내역: 없음(PEP 723 헤더에서 mujoco==4.0.0 고정, 수정 없이 사용)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:c503ff7003dd7dfee19b575aed6a409fb9bc15bf9f1c4053892c793e05b5edb3`
- 확인자: omp

### dep-mujoco-core-4.0.0

- 표기: MuJoCo (mujoco-core), Copyright Google DeepMind. Apache License 2.0.
- 저작자: Google DeepMind
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/mujoco-core/4.0.0/ https://github.com/google-deepmind/mujoco https://github.com/google-deepmind/mujoco/blob/main/LICENSE
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: MuJoCo 엔진 바인딩(X-01a 가 packages/engine 의 의존성으로 추가, 결정은 docs/decisions/engine.md). kinetra_engine.compiler 가 만든 MJCF 를 실제 로더로 읽어 geom_size, 질량, mj_forward 를 시험한다
- 변경 내역: 없음(수정 없이 사용). packages/engine/pyproject.toml 의 dependencies(mujoco-core==4.0.0)와 uv.lock 에서 고정. 해시는 PyPI sdist(uv.lock 의 sdist 항목). `mujoco` 메타 패키지(dep-mujoco-4.0.0, 스파이크)와 같은 프로젝트의 엔진 바인딩 배포본이고 import 이름도 `mujoco` 다. 의존성은 numpy 뿐이다(뷰어용 mujoco-studio, glfw, pyopengl 은 `mujoco` 메타 패키지가 끌고 오므로 쓰지 않는다)
- 받은 날짜: 2026-11-12
- 원본 해시: `sha256:7300cc232f27ceb8694aa45b26c790667eebd4a06286156b49b9726e3bf1d7cf`
- 확인자: omp

### dep-mujoco-wasm-4.0.0

- 표기: MuJoCo, Copyright Google DeepMind. Apache License 2.0.
- 저작자: Google DeepMind
- 라이선스: Apache-2.0
- 원본: https://www.npmjs.com/package/@mujoco/mujoco/v/4.0.0 https://github.com/google-deepmind/mujoco/tree/4.0.0/wasm https://github.com/google-deepmind/mujoco/blob/main/LICENSE
- 경로: `spikes/mujoco-wasm/package.json`
- 용도: 실행 의존성: 브라우저 WASM 실행과 네이티브 대비 궤적 차이 측정 스파이크(A0-01b). 공식 MuJoCo JavaScript/WASM 바인딩 및 Studio 브라우저 WASM 미리보기 어댑터(X-05 #140)
- 변경 내역: 없음(npm 패키지 @mujoco/mujoco 4.0.0 을 pnpm-lock 으로 고정, 수정 없이 사용). 해시는 `npm pack @mujoco/mujoco@4.0.0` 이 만든 tgz 의 sha256. X-05(#140) 부터 추가 소비자 apps/studio/package.json 의 직접 의존성(`@mujoco/mujoco: 4.0.0`, 루트 pnpm-lock.yaml 고정, 브라우저 WASM 미리보기 어댑터 `apps/studio/src/wasm-preview/`)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:66b97038b28d323dee676cf6c696074ef57e5e6f62521a5f48045ebaebdd27a0`
- 확인자: omp

### dep-mypy-extensions-1.2.0

- 표기: mypy_extensions, Copyright The mypy developers. MIT License.
- 저작자: The mypy developers
- 라이선스: MIT
- 원본: https://pypi.org/project/mypy-extensions/1.2.0/ https://github.com/python/mypy_extensions
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: typing-inspect 이(가) 요구하며 uv.lock 에서 1.2.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:c6e275a07f1c2fc096b62940452d0eaa3f3af7de45d704787866240a7c6d5a51`
- 확인자: omp

### dep-numpy-2.4.6

- 표기: numpy, BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0.
- 저작자: NumPy Developers
- 라이선스: BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0
- 원본: https://pypi.org/project/numpy/2.4.6/ https://github.com/numpy/numpy
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성(Python 3.12 미만에서만 이 버전, 이상은 numpy 2.5.4 행): ctranslate2, onnxruntime 이(가) 요구하며 uv.lock 에서 2.4.6 로 고정(루트는 faster-whisper). 해시는 sdist. J-01a 부터 추가 소비자 packages/judge/pyproject.toml 의 직접 의존성(`numpy>=2.4`, 몬테카를로 표본 `np.random.default_rng`, `kinetra_judge/mc.py`)
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:f3a3570c4a2a16746ac2c31a7c7c7b0c186b95ce902e33db6f28094ed7387dda`
- 확인자: omp

### dep-numpy-2.5.4

- 표기: NumPy, Copyright (c) 2005-2026, NumPy Developers. BSD 3-Clause License.
- 저작자: NumPy Developers
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/numpy/2.5.4/ https://github.com/numpy/numpy https://github.com/numpy/numpy/blob/main/LICENSE.txt
- 경로: `spikes/mujoco-limits/scale.py`
- 용도: 실행 의존성: MuJoCo 한계 측정 스파이크(A0-01a)의 수치 계산과 물 스파이크(FL-01 spikes/mujoco-water/mujoco_water.py. 같은 고정 버전)
- 변경 내역: 없음(PEP 723 헤더에서 numpy==2.5.4 고정, 수정 없이 사용). NumPy 자체의 라이선스는 BSD-3-Clause(저장소 LICENSE.txt). PyPI 메타데이터 license_expression은 휠에 번들된 구성요소까지 합쳐 'BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0'이다. J-01a 부터 추가 소비자 packages/judge/pyproject.toml 의 직접 의존성(`numpy>=2.4`, Python 3.12 이상에서 uv.lock 이 2.5.4 로 고정, 몬테카를로 표본 `kinetra_judge/mc.py`)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:9a94cf751c9ad8ebaa835bcd3d40dacf8534ad086b88c38029b65123c7999d2a`
- 확인자: omp

### dep-ocp-gordon-0.3.1

- 표기: ocp_gordon, Copyright Fan Gong. Apache License 2.0.
- 저작자: Fan Gong
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/ocp-gordon/0.3.1/ https://github.com/gongfan99/ocp_gordon
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 0.3.1 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:e55e695fd421e4dc10fe91636e7f2fa376ad81572faaf74e7bbed4b78c7918b7`
- 확인자: omp

### dep-ocpsvg-0.7.0

- 표기: ocpsvg, Apache License 2.0.
- 저작자: ocpsvg contributors
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/ocpsvg/0.7.0/ https://github.com/snoyer/ocpsvg
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 0.7.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:e8a03495e873943398df61e1cd02bd0d6f0f206665a2c9f86430b75bd2ecc152`
- 확인자: omp

### dep-onnxruntime-1.31.1

- 표기: ONNX Runtime, Copyright (c) Microsoft Corporation. MIT License.
- 저작자: Microsoft
- 라이선스: MIT
- 원본: https://pypi.org/project/onnxruntime/1.31.1/ https://github.com/microsoft/onnxruntime https://github.com/microsoft/onnxruntime/blob/main/LICENSE
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 음성 구간 검출(Silero VAD) 추론. 로컬 받아쓰기(I-01a)
- 변경 내역: 없음(수정 없이 사용). faster-whisper 1.2.1 의 의존성(onnxruntime<2,>=1.14)이며 uv.lock 에서 고정. 해시는 macOS arm64 cp312 휠(sdist 없음)
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:96dd2564b10ea7153ad9c207e7cd8e5917cb3ba521e0e0a62ac03486fdc8d56c`
- 확인자: omp

### dep-packaging-26.3

- 표기: packaging, Copyright Donald Stufft and contributors. Apache-2.0 OR BSD-2-Clause.
- 저작자: Donald Stufft and individual contributors
- 라이선스: Apache-2.0 OR BSD-2-Clause
- 원본: https://pypi.org/project/packaging/26.3/ https://github.com/pypa/packaging
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: marshmallow 이(가) 요구하며 uv.lock 에서 26.3 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:94edc256424af38762eb31306eed28beb9f0efc50a8837492c9d6fd6004aed79`
- 확인자: omp

### dep-parso-0.8.7

- 표기: parso, Copyright David Halter. MIT License.
- 저작자: David Halter
- 라이선스: MIT
- 원본: https://pypi.org/project/parso/0.8.7/ https://github.com/davidhalter/parso
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: jedi 이(가) 요구하며 uv.lock 에서 0.8.7 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:eaaac4c9fdd5e9e8852dc778d2d7405897ec510f2a298071453e5e3a07914bb1`
- 확인자: omp

### dep-pexpect-4.9.0

- 표기: pexpect, ISC License.
- 저작자: Noah Spurrier; Thomas Kluyver; Jeff Quast
- 라이선스: ISC
- 원본: https://pypi.org/project/pexpect/4.9.0/ https://github.com/pexpect/pexpect
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython 이(가) 요구하며 uv.lock 에서 4.9.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:ee7d41123f3c9911050ea2c2dac107568dc43b2d3b0c7557a33212c398ead30f`
- 확인자: omp

### dep-pillow-13.0.0

- 표기: Pillow, Copyright Jeffrey Alex Clark and contributors. MIT-CMU License.
- 저작자: Jeffrey Alex Clark and contributors; Secret Labs AB; Fredrik Lundh
- 라이선스: LicenseRef-MIT-CMU
- 원본: https://pypi.org/project/pillow/13.0.0/ https://github.com/python-pillow/Pillow
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: threejs-materials 이(가) 요구하며 uv.lock 에서 13.0.0 로 고정(루트는 build123d). 해시는 sdist. LicenseRef 사유: Pillow 13.0.0 의 PyPI license_expression 은 MIT-CMU(HPND 계열, 허용적 라이선스)이며 저장소 SPDX 허용 목록에 별도 등록되지 않아 LicenseRef 로 표기한다
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:cdcd1ba258178f7356d74170c9a81ba4eab6a5d55748bc402a5a2a6fe6be3510`
- 확인자: omp

### dep-pixelmatch-8.0.0

- 표기: pixelmatch, Copyright (c) 2025, Mapbox. ISC License.
- 저작자: Mapbox
- 라이선스: ISC
- 원본: https://www.npmjs.com/package/pixelmatch/v/8.0.0 https://github.com/mapbox/pixelmatch https://github.com/mapbox/pixelmatch/blob/main/LICENSE
- 경로: `tools/design/package.json`
- 용도: 개발 도구: 디자인 대조(D0-04)의 픽셀 비교와 차이 이미지
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. tools/design/package.json 의 devDependencies와 pnpm-lock.yaml 에서 8.0.0 로 고정.
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:ab59d4c4ec73fbf456c72cbd8200b1529a76142fd9291de72a62ba6e3a845e75`
- 확인자: omp

### dep-platformdirs-4.14.9

- 표기: platformdirs, MIT License.
- 저작자: Bernát Gábor; Julian Berman; Ofek Lev; Ronny Pfannschmidt
- 라이선스: MIT
- 원본: https://pypi.org/project/platformdirs/4.14.9/ https://github.com/tox-dev/platformdirs
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: threejs-materials 이(가) 요구하며 uv.lock 에서 4.14.9 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:c6b188e03ffd4dfe1bf8c4bcb47cd94711af244a9852dbff60297bd753684d5d`
- 확인자: omp

### dep-playwright-1.65.0

- 표기: Playwright, Copyright (c) Microsoft Corporation. Apache License 2.0.
- 저작자: Microsoft Corporation
- 라이선스: Apache-2.0
- 원본: https://www.npmjs.com/package/playwright/v/1.65.0 https://github.com/microsoft/playwright https://github.com/microsoft/playwright/blob/main/LICENSE
- 경로: `spikes/mujoco-wasm/package.json`
- 용도: 개발 도구: A0-01b 측정 페이지를 헤드리스 Chromium 에서 구동해 프레임률과 궤적을 수집(measure.mjs)
- 변경 내역: 없음(devDependency, pnpm-lock 으로 고정, 수정 없이 사용). 해시는 `npm pack playwright@1.65.0` tgz 의 sha256. 추이 의존성 playwright-core 1.65.0 도 Apache-2.0. 브라우저는 `playwright install chromium-headless-shell` 로 받은 Playwright 자체 빌드(Chrome Headless Shell 158.0.8127.18)이며 저장소에 넣지 않음
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:5c535e6d0b00411c7b926f2f39aeaa80b9daa9ccfa2dd5c21db718cd8808aa42`
- 확인자: omp

### dep-playwright-core-1.65.0

- 표기: Playwright, Copyright (c) Microsoft Corporation. Apache License 2.0.
- 저작자: Microsoft Corporation
- 라이선스: Apache-2.0
- 원본: https://www.npmjs.com/package/playwright-core/v/1.65.0 https://github.com/microsoft/playwright https://github.com/microsoft/playwright/blob/main/LICENSE
- 경로: `tools/design/package.json`
- 용도: 개발 도구: 디자인 대조(D0-04)의 헤드리스 Chromium 스크린샷. 브라우저 바이너리는 Playwright 캐시(~/Library/Caches/ms-playwright 의 chromium_headless_shell-1254)이며 저장소에 들어오지 않는다
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. tools/design/package.json 의 devDependencies와 pnpm-lock.yaml 에서 1.65.0 로 고정.
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:315247c55a793ca760b2f05bdcee0e6a53fd65b1f22d1d3de8323c8c9395add3`
- 확인자: omp

### dep-pngjs-7.0.0

- 표기: pngjs, Copyright (c) 2015 Luke Page & Original Contributors, (c) 2012 Kuba Niegowski. MIT License.
- 저작자: Luke Page; Kuba Niegowski; pngjs contributors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/pngjs/v/7.0.0 https://github.com/pngjs/pngjs https://github.com/pngjs/pngjs/blob/master/LICENSE
- 경로: `tools/design/package.json`
- 용도: 개발 도구: 디자인 대조(D0-04)의 PNG 읽기·쓰기
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. tools/design/package.json 의 devDependencies와 pnpm-lock.yaml 에서 7.0.0 로 고정.
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:c4b71873d48a692dd5eeb1dcb62185c7aafe40f2180c7cc7f30ec71e89a080be`
- 확인자: omp

### dep-prompt-toolkit-3.0.53

- 표기: prompt_toolkit, Copyright Jonathan Slenders. BSD 3-Clause License.
- 저작자: Jonathan Slenders
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/prompt-toolkit/3.0.53/ https://github.com/prompt-toolkit/python-prompt-toolkit
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython 이(가) 요구하며 uv.lock 에서 3.0.53 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:9ec8a0ad96d5c56148b3f914aa79c1564c3fde5d2e6b876e7bc327e353cf8fa6`
- 확인자: omp

### dep-protobuf-7.36.2

- 표기: protobuf, BSD-3-Clause.
- 저작자: Google
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/protobuf/7.36.2/ https://github.com/protocolbuffers/protobuf
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: onnxruntime 이(가) 요구하며 uv.lock 에서 7.36.2 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:497d0463ff3316681da6c0b9e8d06cb465d61abce00b613ab42226175644d1bb`
- 확인자: omp

### dep-psutil-7.2.2

- 표기: psutil, Copyright Giampaolo Rodola. BSD 3-Clause License.
- 저작자: Giampaolo Rodola
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/psutil/7.2.2/ https://github.com/giampaolo/psutil
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython 이(가) 요구하며 uv.lock 에서 7.2.2 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:0746f5f8d406af344fd547f1c8daa5f5c33dbc293bb8d6a16d80b4bb88f59372`
- 확인자: omp

### dep-ptyprocess-0.7.0

- 표기: ptyprocess, Copyright Thomas Kluyver. ISC License.
- 저작자: Thomas Kluyver
- 라이선스: ISC
- 원본: https://pypi.org/project/ptyprocess/0.7.0/ https://github.com/pexpect/ptyprocess
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: pexpect 이(가) 요구하며 uv.lock 에서 0.7.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:5c5d0a3b48ceee0b48485e0c26037c0acd7d29765ca3fbb5cb3831d347423220`
- 확인자: omp

### dep-pure-eval-0.2.4

- 표기: pure_eval, Copyright Alex Hall. MIT License.
- 저작자: Alex Hall
- 라이선스: MIT
- 원본: https://pypi.org/project/pure-eval/0.2.4/ https://github.com/alexmojaki/pure_eval
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: stack-data 이(가) 요구하며 uv.lock 에서 0.2.4 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:260c2774686e651b79f8b8e7fc9d80b3599ea6a66334b47d5f4abb69fc2c0ea1`
- 확인자: omp

### dep-py-lib3mf-2.5.0

- 표기: py-lib3mf, Apache License 2.0; wraps lib3mf (3MF Consortium, BSD-3-Clause).
- 저작자: Jeremy Degenstein; 3MF Consortium
- 라이선스: Apache-2.0 AND BSD-3-Clause
- 원본: https://pypi.org/project/py-lib3mf/2.5.0/ https://github.com/jdegenstein/py-lib3mf https://github.com/3MFConsortium/lib3mf
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 2.5.0 로 고정(루트는 build123d). 해시는 PyPI 휠 py_lib3mf-2.5.0-cp311-cp311-manylinux_2_24_aarch64.manylinux_2_28_aarch64.whl(sdist 없음)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:b7d85abc8495107c00c0a8d8cda3f7f36d212d5661b8771780661bf3ddb10b76`
- 확인자: omp

### dep-pydantic-2.14.3

- 표기: pydantic, Copyright (c) 2017 to present Pydantic Services Inc. and individual contributors. MIT License.
- 저작자: Samuel Colvin; Eric Jolibois; Hasan Ramezani; Adrian Garcia Badaracco; pydantic contributors
- 라이선스: MIT
- 원본: https://pypi.org/project/pydantic/2.14.3/ https://github.com/pydantic/pydantic
- 경로: `packages/core/pyproject.toml`
- 용도: 실행 의존성: kinetra-core 의 Project 모델(Material, PartDef)과 JSON Schema 내보내기
- 변경 내역: 없음(수정 없이 사용). packages/core/pyproject.toml 의 pydantic>=2.14,<3 과 uv.lock 에서 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:1054f237f4d4733e5a30e1e2333bd33a2004ab9ab1510bd053a9a31bb48e232d`
- 확인자: omp

### dep-pydantic-core-2.50.4

- 표기: pydantic-core, Copyright (c) 2022 Samuel Colvin. MIT License.
- 저작자: Samuel Colvin; Adrian Garcia Badaracco; David Montague; David Hewitt; Sydney Runkle; Victorien Plot
- 라이선스: MIT
- 원본: https://pypi.org/project/pydantic-core/2.50.4/ https://github.com/pydantic/pydantic/tree/main/pydantic-core
- 경로: `packages/core/pyproject.toml`
- 용도: pydantic 의 추이 의존성(Rust 확장)
- 변경 내역: 없음(수정 없이 사용). packages/core/pyproject.toml 의 pydantic>=2.14,<3 과 uv.lock 에서 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:aead3b74b68396bf0feab5d57e050b730ded7df55853c1e048a87e00aaf033c6`
- 확인자: omp

### dep-pygltflib-1.16.5

- 표기: pygltflib, Copyright Luke Miller. MIT License.
- 저작자: Luke Miller
- 라이선스: MIT
- 원본: https://pypi.org/project/pygltflib/1.16.5/ https://gitlab.com/dodgyville/pygltflib
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: threejs-materials 이(가) 요구하며 uv.lock 에서 1.16.5 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:1f15740d5a7aaf71a5083e285af6b361184958e255659132f4ba8fe4f3d21ea9`
- 확인자: omp

### dep-pygments-2.21.0

- 표기: Pygments, Copyright Georg Brandl and contributors. BSD 2-Clause License.
- 저작자: Georg Brandl and Pygments contributors
- 라이선스: BSD-2-Clause
- 원본: https://pypi.org/project/pygments/2.21.0/ https://github.com/pygments/pygments
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython, ipython-pygments-lexers 이(가) 요구하며 uv.lock 에서 2.21.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:610ca751c9bc2492b38eb9a38a7fbc93edbbb2d7182edaf34e66ae493dee5c8c`
- 확인자: omp

### dep-pyparsing-3.3.3

- 표기: pyparsing, Copyright Paul McGuire. MIT License.
- 저작자: Paul McGuire
- 라이선스: MIT
- 원본: https://pypi.org/project/pyparsing/3.3.3/ https://github.com/pyparsing/pyparsing
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ezdxf 이(가) 요구하며 uv.lock 에서 3.3.3 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:928ae7e20211f3b6f3915a72f06a0cfd29ab9d24279dd6346b6b1a7146397d36`
- 확인자: omp

### dep-pyyaml-6.0.3

- 표기: PyYAML, Copyright (c) 2017-2021 Ingy döt Net, (c) 2006-2016 Kirill Simonov. MIT License.
- 저작자: Ingy döt Net; Kirill Simonov
- 라이선스: MIT
- 원본: https://pypi.org/project/PyYAML/6.0.3/ https://github.com/yaml/pyyaml https://github.com/yaml/pyyaml/blob/main/LICENSE
- 경로: `pyproject.toml`
- 용도: 개발 도구: issues.yaml 파싱(GitHub 라벨·마일스톤 부트스트랩, 이슈 일괄 등록)
- 변경 내역: 없음(수정 없이 사용). 루트 pyproject.toml 의 dev 그룹(pyyaml>=6)과 uv.lock 에서 6.0.3 으로 고정, `scripts/gh/bootstrap.sh`·`seed_issues.sh` 는 `uv run --with pyyaml` 로도 실행
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:d76623373421df22fb4cf8817020cbb7ef15c725b9d5e45f17e189bfc384190f`
- 확인자: omp

### dep-react-19.3.1

- 표기: React, Copyright (c) Meta Platforms, Inc. and affiliates. MIT License.
- 저작자: Meta Platforms, Inc. and affiliates
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/react/v/19.3.1 https://github.com/facebook/react https://github.com/facebook/react/blob/main/LICENSE
- 경로: `packages/ui/package.json`
- 용도: React 컴포넌트 렌더링(ValueBadge, EvidenceLevel). peerDependency ^19 와 개발용 19.3.1
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. packages/ui/package.json 의 peerDependencies(^19)와 devDependencies와 pnpm-lock.yaml 에서 19.3.1 로 고정. 하위 의존성의 라이선스는 pnpm licenses list 로 확인(MIT, Apache-2.0, BSD-3-Clause, ISC, MPL-2.0)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:56936913918dcf1f7a6fe58784e79df54b18200a88655ce809cf5e9c4ef871aa`
- 확인자: omp

### dep-react-dom-19.3.1

- 표기: React DOM, Copyright (c) Meta Platforms, Inc. and affiliates. MIT License.
- 저작자: Meta Platforms, Inc. and affiliates
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/react-dom/v/19.3.1 https://github.com/facebook/react https://github.com/facebook/react/blob/main/LICENSE
- 경로: `packages/ui/package.json`
- 용도: 스냅샷 테스트의 서버 렌더링(react-dom/server)
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. packages/ui/package.json 의 devDependencies와 pnpm-lock.yaml 에서 19.3.1 로 고정. 하위 의존성의 라이선스는 pnpm licenses list 로 확인(MIT, Apache-2.0, BSD-3-Clause, ISC, MPL-2.0)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:8b49975821eec6311e00d2b3f4b8337923253c876517388a33f9839c61ab262e`
- 확인자: omp

### dep-referencing-0.37.0

- 표기: referencing, Copyright (c) 2022 Julian Berman. MIT License.
- 저작자: Julian Berman
- 라이선스: MIT
- 원본: https://pypi.org/project/referencing/0.37.0/ https://github.com/python-jsonschema/referencing
- 경로: `pyproject.toml`
- 용도: jsonschema 의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 루트 pyproject.toml 의 dev 그룹(jsonschema>=4.26)과 uv.lock 에서 0.37.0 로 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:44aefc3142c5b842538163acb373e24cce6632bd54bdb01b21ad5863489f50d8`
- 확인자: omp

### dep-requests-2.34.2

- 표기: Requests, Copyright Kenneth Reitz. Apache License 2.0.
- 저작자: Kenneth Reitz and requests contributors
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/requests/2.34.2/ https://github.com/psf/requests
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d, threejs-materials 이(가) 요구하며 uv.lock 에서 2.34.2 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:f288924cae4e29463698d6d60bc6a4da69c89185ad1e0bcc4104f584e960b9ed`
- 확인자: omp

### dep-rpds-py-2026.9.1

- 표기: rpds-py, Copyright (c) 2023 Julian Berman. MIT License.
- 저작자: Julian Berman
- 라이선스: MIT
- 원본: https://pypi.org/project/rpds-py/2026.9.1/ https://github.com/crate-py/rpds
- 경로: `pyproject.toml`
- 용도: jsonschema 의 추이 의존성(Rust 확장)
- 변경 내역: 없음(수정 없이 사용). 루트 pyproject.toml 의 dev 그룹(jsonschema>=4.26)과 uv.lock 에서 2026.9.1 로 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:4793ef7f78268b124b73fa933440f01d258bbae01de9fa53e9080c9ab0425a12`
- 확인자: omp

### dep-scipy-1.17.1

- 표기: SciPy, Copyright SciPy Developers. BSD 3-Clause License.
- 저작자: SciPy Developers
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/scipy/1.17.1/ https://github.com/scipy/scipy
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d, ocp-gordon, svgpathtools 이(가) 요구하며 uv.lock 에서 1.17.1 로 고정(루트는 build123d). 해시는 sdist (uv.lock 다중 Python 버전 해결에 포함)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:95d8e012d8cb8816c226aef832200b1d45109ed4464303e997c5b13122b297c0`
- 확인자: omp

### dep-scipy-1.18.1

- 표기: SciPy, Copyright SciPy Developers. BSD 3-Clause License.
- 저작자: SciPy Developers
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/scipy/1.18.1/ https://github.com/scipy/scipy
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d, ocp-gordon, svgpathtools 이(가) 요구하며 uv.lock 에서 1.18.1 로 고정(루트는 build123d). 해시는 sdist (uv.lock 다중 Python 버전 해결에 포함)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:52c4b7422442aba924d03ad4019852b08a92e64ea187b933135687bfe2747307`
- 확인자: omp

### dep-stack-data-0.6.3

- 표기: stack_data, Copyright Alex Hall. MIT License.
- 저작자: Alex Hall
- 라이선스: MIT
- 원본: https://pypi.org/project/stack-data/0.6.3/ https://github.com/alexmojaki/stack_data
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython 이(가) 요구하며 uv.lock 에서 0.6.3 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:836a778de4fec4dcd1dcd89ed8abff8a221f58308462e1c4aa2a3cf30148f0b9`
- 확인자: omp

### dep-svgelements-1.9.6

- 표기: svgelements, Copyright Tatarize. MIT License.
- 저작자: Tatarize
- 라이선스: MIT
- 원본: https://pypi.org/project/svgelements/1.9.6/ https://github.com/meerk40t/svgelements
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ocpsvg 이(가) 요구하며 uv.lock 에서 1.9.6 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:7c02ad6404cd3d1771fd50e40fbfc0550b0893933466f86a6eb815f3ba3f37f7`
- 확인자: omp

### dep-svgpathtools-1.8.0

- 표기: svgpathtools, Copyright Andy Port. MIT License.
- 저작자: Andy Port
- 라이선스: MIT
- 원본: https://pypi.org/project/svgpathtools/1.8.0/ https://github.com/mathandy/svgpathtools
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 1.8.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:e5fc4a7b5aae744e4a9de698e0ff54a9d3769c578d1e420cc452eedcaf1650fb`
- 확인자: omp

### dep-svgwrite-1.4.3

- 표기: svgwrite, Copyright Manfred Moitzi. MIT License.
- 저작자: Manfred Moitzi
- 라이선스: MIT
- 원본: https://pypi.org/project/svgwrite/1.4.3/ https://github.com/mozman/svgwrite
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: svgpathtools 이(가) 요구하며 uv.lock 에서 1.4.3 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:a8fbdfd4443302a6619a7f76bc937fc683daf2628d9b737c891ec08b8ce524c3`
- 확인자: omp

### dep-three-0.187.0

- 표기: three.js, Copyright 2010-2026 three.js authors. MIT License.
- 저작자: three.js authors (mrdoob)
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/three/v/0.187.0 https://github.com/mrdoob/three.js https://github.com/mrdoob/three.js/blob/dev/LICENSE
- 경로: `spikes/webxr/package.json`
- 용도: 실행 의존성: WebXR 스파이크(A0-02b)의 3D 장면과 WebXR 렌더러
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. spikes/webxr/package.json 의 dependencies 와 pnpm-lock.yaml 에서 0.187.0 으로 고정. @iwer/devui 와 @iwer/sem 이 추이 의존성으로 three 0.165.0 을 따로 끌어온다(MIT, 번들에는 지연 로딩 조각으로만 들어가고 emulate:false 라 실행되지 않는다)
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:ff540832ded0cfe919764d24a3d88f3e2a05f23303f876423e4f893841e90728`
- 확인자: omp

### dep-three-0.187.0-gltf-check

- 표기: three.js, Copyright (c) 2010-2026 three.js authors. MIT License.
- 저작자: three.js authors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/three/v/0.187.0 https://github.com/mrdoob/three.js https://github.com/mrdoob/three.js/blob/dev/LICENSE
- 경로: `tools/gltf-check/package.json`
- 용도: 실행 의존성: B-01c 증거 페이지(tools/gltf-check/page)가 GLTFLoader 로 부품 glTF 를 읽어 그린다. 제품 코드가 아님
- 변경 내역: 없음(수정 없이 사용). 해시는 npm 배포 tarball 의 sha256. tools/gltf-check/package.json 의 dependencies 와 pnpm-lock.yaml 에서 0.187.0 으로 고정
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:ff540832ded0cfe919764d24a3d88f3e2a05f23303f876423e4f893841e90728`
- 확인자: omp

### dep-three-0.187.0-web-client

- 표기: three.js, Copyright (c) 2010-2026 three.js authors. MIT License.
- 저작자: three.js authors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/three/v/0.187.0 https://github.com/mrdoob/three.js https://github.com/mrdoob/three.js/blob/dev/LICENSE
- 경로: `spikes/web-client/package.json`
- 용도: 실행 의존성: A0-02a/A0-02c 측정 페이지의 렌더러(InstancedMesh). 측정용 스파이크이며 제품 코드가 아님
- 변경 내역: 없음(수정 없이 사용). 해시는 `npm pack three@0.187.0` tgz 의 sha256. spikes/web-client/package.json 의 dependencies 와 pnpm-lock.yaml 에서 0.187.0 으로 고정
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:ff540832ded0cfe919764d24a3d88f3e2a05f23303f876423e4f893841e90728`
- 확인자: omp

### dep-threejs-materials-1.2.5

- 표기: threejs-materials, Copyright Bernhard Walter. Apache License 2.0.
- 저작자: Bernhard Walter
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/threejs-materials/1.2.5/ https://github.com/bernhard-42/threejs-materials
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: bd-materials, build123d 이(가) 요구하며 uv.lock 에서 1.2.5 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:20c515709d26accb043a2ea28801ef7d9d7ad0cad7cbba99cb3004bd22dc5c40`
- 확인자: omp

### dep-tokenizers-0.23.3

- 표기: tokenizers, Copyright Hugging Face Inc. Apache License 2.0.
- 저작자: Hugging Face
- 라이선스: Apache-2.0
- 원본: https://pypi.org/project/tokenizers/0.23.3/ https://github.com/huggingface/tokenizers https://github.com/huggingface/tokenizers/blob/main/LICENSE
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: Whisper 토크나이저(tokenizer.json). 로컬 받아쓰기(I-01a)
- 변경 내역: 없음(수정 없이 사용). faster-whisper 1.2.1 의 의존성(tokenizers<1,>=0.13)이며 uv.lock 에서 고정. 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:cded33237c77caeef62944d32aa9a7ef42bdce2b3497e18d137e072a8c4be438`
- 확인자: omp

### dep-tqdm-4.70.1

- 표기: tqdm, MPL-2.0 AND MIT.
- 저작자: tqdm developers
- 라이선스: MPL-2.0 AND MIT
- 원본: https://pypi.org/project/tqdm/4.70.1/ https://github.com/tqdm/tqdm
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: faster-whisper, huggingface-hub 이(가) 요구하며 uv.lock 에서 4.70.1 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:cefd0eca11b2a37a3aee776544d4f4ae913f02688135b5556b8788dfa474afc4`
- 확인자: omp

### dep-traitlets-5.16.1

- 표기: traitlets, Copyright The IPython Development Team. BSD 3-Clause License.
- 저작자: The IPython Development Team
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/traitlets/5.16.1/ https://github.com/ipython/traitlets
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: ipython, matplotlib-inline 이(가) 요구하며 uv.lock 에서 5.16.1 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:ed900c2b631aa3a112811139fa97b8d2c3bad5e989656bba4b7e52c7852c18c1`
- 확인자: omp

### dep-trianglesolver-1.2

- 표기: trianglesolver, Copyright Steven Byrnes. MIT License.
- 저작자: Steven Byrnes
- 라이선스: MIT
- 원본: https://pypi.org/project/trianglesolver/1.2/
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: build123d 이(가) 요구하며 uv.lock 에서 1.2 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:4af18aade579d5c0d64389b3e65aeaf06cff26319762ccd859e3268559a76aea`
- 확인자: omp

### dep-truststore-0.10.5

- 표기: truststore, MIT.
- 저작자: Seth Michael Larson
- 라이선스: MIT
- 원본: https://pypi.org/project/truststore/0.10.5/ https://github.com/sethmlarson/truststore
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 로컬 받아쓰기(I-01a)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: httpcore2, httpx2 이(가) 요구하며 uv.lock 에서 0.10.5 로 고정(루트는 faster-whisper). 해시는 sdist
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:30d36967ccaded5cbb38d602c433f53600036c79d502f4533a49b60a03bbefcd`
- 확인자: omp

### dep-typescript-7.0.2

- 표기: TypeScript, Copyright (c) Microsoft Corporation. Apache License 2.0.
- 저작자: Microsoft Corp.
- 라이선스: Apache-2.0
- 원본: https://www.npmjs.com/package/typescript/v/7.0.2 https://github.com/microsoft/TypeScript https://github.com/microsoft/TypeScript/blob/main/LICENSE.txt
- 경로: `tools/design/package.json`
- 용도: 개발 도구: tools/design 및 packages/ui 의 타입 검사(lint)와 빌드(tsc)
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. tools/design/package.json과 packages/ui/package.json 의 devDependencies와 pnpm-lock.yaml 에서 7.0.2 로 고정.
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:da2513f4b95176d6dde8b51aab7afe8a927656c9d277369793f77f7e59371c08`
- 확인자: omp

### dep-typing-extensions-4.16.0

- 표기: typing_extensions, Copyright (c) Python Software Foundation. PSF License 2.0.
- 저작자: Guido van Rossum; Jukka Lehtosalo; Łukasz Langa; Michael Lee
- 라이선스: PSF-2.0
- 원본: https://pypi.org/project/typing-extensions/4.16.0/ https://github.com/python/typing_extensions
- 경로: `packages/core/pyproject.toml`
- 용도: pydantic 의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). packages/core/pyproject.toml 의 pydantic>=2.14,<3 과 uv.lock 에서 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:dc983d19a509c94dba722ee6abd33940f7c05a89e243c47e907eb4db6f1a43e5`
- 확인자: omp

### dep-typing-inspect-0.9.0

- 표기: typing_inspect, Copyright Ivan Levkivskyi. MIT License.
- 저작자: Ivan Levkivskyi
- 라이선스: MIT
- 원본: https://pypi.org/project/typing-inspect/0.9.0/ https://github.com/ilevkivskyi/typing_inspect
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: dataclasses-json 이(가) 요구하며 uv.lock 에서 0.9.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:b23fc42ff6f6ef6954e4852c1fb512cdd18dbea03134f91f856a95ccc9461f78`
- 확인자: omp

### dep-typing-inspection-0.4.5

- 표기: typing-inspection, Copyright (c) Pydantic Services Inc. 2025 to present. MIT License.
- 저작자: Victorien Plot
- 라이선스: MIT
- 원본: https://pypi.org/project/typing-inspection/0.4.5/ https://github.com/pydantic/typing-inspection
- 경로: `packages/core/pyproject.toml`
- 용도: pydantic 의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). packages/core/pyproject.toml 의 pydantic>=2.14,<3 과 uv.lock 에서 고정. 해시는 PyPI sdist 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:7f16c411e7930dc79596d42ab44672a3fe5f60eb34b781a1647e7872363120c7`
- 확인자: omp

### dep-urllib3-2.8.0

- 표기: urllib3, Copyright Andrey Petrov and contributors. MIT License.
- 저작자: Andrey Petrov and contributors
- 라이선스: MIT
- 원본: https://pypi.org/project/urllib3/2.8.0/ https://github.com/urllib3/urllib3
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: requests 이(가) 요구하며 uv.lock 에서 2.8.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:63bf2ead4c879426ebf22ef2a781eeb4aa3b4ae798a0435506f8687fd5bb9b63`
- 확인자: omp

### dep-vite-8.3.8

- 표기: Vite, Copyright (c) 2019-present VoidZero Inc. & Vite Contributors. MIT License.
- 저작자: Evan You and Vite contributors
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/vite/v/8.3.8 https://github.com/vitejs/vite https://github.com/vitejs/vite/blob/main/LICENSE
- 경로: `apps/studio/package.json`
- 용도: 개발·빌드 도구: apps/studio 번들링과 개발 서버, SC-01 정적 미리보기 생성(C-04)
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. apps/studio/package.json 의 devDependencies 와 pnpm-lock.yaml 에서 8.3.8 로 고정. 하위 의존성의 라이선스는 pnpm licenses list 로 확인(Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, MIT, MPL-2.0)
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:96b14ea41f889b70b1ccf74dd5861e365816fce8632c5073ce8d70c90509738b`
- 확인자: omp

### dep-vitest-5.1.0

- 표기: Vitest, Copyright (c) 2021-Present VoidZero Inc. and Vitest contributors. MIT License.
- 저작자: Vitest contributors (VoidZero Inc.)
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/vitest/v/5.1.0 https://github.com/vitest-dev/vitest https://github.com/vitest-dev/vitest/blob/main/LICENSE
- 경로: `packages/ui/package.json`
- 용도: 개발 도구: packages/ui 스냅샷 테스트
- 변경 내역: 없음(수정 없이 사용). npm 배포 tarball 의 sha256. packages/ui/package.json 의 devDependencies와 pnpm-lock.yaml 에서 5.1.0 로 고정. 하위 의존성의 라이선스는 pnpm licenses list 로 확인(MIT, Apache-2.0, BSD-3-Clause, ISC, MPL-2.0)
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:3a56217bdf139acc6514819b274de08c02350cc96e6df616a0bc5219f4c7edad`
- 확인자: omp

### dep-wcwidth-0.9.6

- 표기: wcwidth, Copyright Jeff Quast. MIT License.
- 저작자: Jeff Quast
- 라이선스: MIT
- 원본: https://pypi.org/project/wcwidth/0.9.6/ https://github.com/jquast/wcwidth
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: prompt-toolkit 이(가) 요구하며 uv.lock 에서 0.9.6 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:17ed780897b9dcc95eb71324425b2bc0500a6f4d4f2461db6ac4fd212daa3f3c`
- 확인자: omp

### dep-webcolors-24.8.0

- 표기: webcolors, Copyright James Bennett. BSD 3-Clause License.
- 저작자: James Bennett
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/webcolors/24.8.0/ https://github.com/ubernostrum/webcolors
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: bd-materials, build123d 이(가) 요구하며 uv.lock 에서 24.8.0 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:08b07af286a01bcd30d583a7acadf629583d1f79bfef27dd2c2c5c263817277d`
- 확인자: omp

### dep-websockets-17.4

- 표기: websockets, Copyright (c) Aymeric Augustin and contributors. BSD-3-Clause License.
- 저작자: Aymeric Augustin and contributors
- 라이선스: BSD-3-Clause
- 원본: https://pypi.org/project/websockets/17.4/ https://github.com/python-websockets/websockets https://github.com/python-websockets/websockets/blob/main/LICENSE
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: 문서 구독과 명령 발행 채널의 WebSocket 전송(C-05a) kinetra_engine.protocol
- 변경 내역: 없음(수정 없이 사용). packages/engine/pyproject.toml 의 dependencies(websockets==17.4)와 uv.lock 에서 고정. 해시는 PyPI sdist. 추이 의존성 없음
- 받은 날짜: 2026-11-12
- 원본 해시: `sha256:09d3939b70df0c8ad2da145ebd50978bccaee1d565e838b0e7921a34d38571eb`
- 확인자: omp

### dep-webxr-input-profiles-assets-1.0.20

- 표기: WebXR Input Profiles, Copyright (c) 2019 Amazon. MIT License.
- 저작자: Amazon (immersive-web community)
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/@webxr-input-profiles/assets/v/1.0.20 https://github.com/immersive-web/webxr-input-profiles https://github.com/immersive-web/webxr-input-profiles/blob/main/LICENSE.md
- 경로: `spikes/webxr/fixtures/profiles`
- 용도: 실행 의존성: WebXR 스파이크(A0-02b)가 컨트롤러 입력 매핑(squeeze = 버튼 1)을 읽는 입력 프로필 JSON. @pmndrs/xr 이 기본으로는 CDN 에서 받는 것을 오프라인 테스트용으로 로컬 서버가 준다
- 변경 내역: 없음(수정 없이 복사). 이 패키지 tarball 의 dist/profiles/profilesList.json (sha256 fe0442d7b206e74d1d3d597ed5a28759e9f0a26d5814dabd179acdf1560b4ad4) 과 dist/profiles/meta-quest-touch-plus/profile.json (sha256 f69041753f555fb91c36d97fd4a58885f3ceb35e2273b179f59cedd464aec688) 두 파일만 spikes/webxr/fixtures/profiles/ 에 넣었다. 컨트롤러 3D 모델(.glb)은 넣지 않았다. 원본 해시는 tarball 의 sha256
- 받은 날짜: 2026-11-11
- 원본 해시: `sha256:30df2a2268220fc0d0e034bed1550aabdd7a2500573c5216f64fc70d59c3d91e`
- 확인자: omp

### dep-wrapt-2.5.2

- 표기: wrapt, Copyright Graham Dumpleton. BSD 2-Clause License.
- 저작자: Graham Dumpleton
- 라이선스: BSD-2-Clause
- 원본: https://pypi.org/project/wrapt/2.5.2/ https://github.com/GrahamDumpleton/wrapt
- 경로: `packages/engine/pyproject.toml`
- 용도: 실행 의존성: build123d 형상 커널(B-01e)의 추이 의존성
- 변경 내역: 없음(수정 없이 사용). 추이 의존성: deprecated 이(가) 요구하며 uv.lock 에서 2.5.2 로 고정(루트는 build123d). 해시는 sdist
- 받은 날짜: 2026-12-08
- 원본 해시: `sha256:551cb49e88b3722faad780303833bc4fa70685fb1773270fb98b40d39d9fddbf`
- 확인자: omp

### dep-ws-8.22.2

- 표기: ws, Copyright (c) 2011 Einar Otto Stangvik; (c) 2013 Arnout Kazemier and contributors; (c) 2016 Luigi Pinca and contributors. MIT License.
- 저작자: Einar Otto Stangvik; Arnout Kazemier; Luigi Pinca
- 라이선스: MIT
- 원본: https://www.npmjs.com/package/ws/v/8.22.2 https://github.com/websockets/ws https://github.com/websockets/ws/blob/master/LICENSE
- 경로: `spikes/web-client/package.json`
- 용도: 실행 의존성: A0-02a 측정용 합성 포즈 스트림 서버(WebSocket). 측정용 스파이크이며 제품 코드가 아님
- 변경 내역: 없음(수정 없이 사용). 해시는 `npm pack ws@8.22.2` tgz 의 sha256. spikes/web-client/package.json 의 dependencies 와 pnpm-lock.yaml 에서 8.22.2 로 고정
- 받은 날짜: 2026-11-10
- 원본 해시: `sha256:de7148fed079cf115faacda8118276839dc9ab377d6b9075cea3424fa1d758f2`
- 확인자: omp
