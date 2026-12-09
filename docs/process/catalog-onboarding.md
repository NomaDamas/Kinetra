# 카탈로그 항목 추가 및 이식 절차서 (HW-01c)

> **대목표:** G5 — 시뮬에서 된 설계가 실물 키트로 이어지고 실측이 판정을 보정한다. (`docs/plan/studio-plan.md` 15.4절)
> **핵심 가치:**
> - **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.
> - **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과 가져온 에셋은 배지로 구분한다.

이 문서는 Kinetra 하드웨어 카탈로그에 새 항목을 추가하거나 `legacy-v0` 카탈로그에서 검증된 항목을 이식할 때 반드시 지켜야 하는 **필수 필드, V5 1차 출처 기준, SI 단위 규칙, SPDX 라이선스 검증, 내보내기 정책(`export_policy`)과 대결 안전선 검사, CLI 검증 절차**, 그리고 **`legacy-v0` 이식·폐기 전수 감사 기록**을 정한다.

- 파라메트릭 형상·질량·충돌 프록시·GLB 생성 절차는 `docs/process/add-part.md` (B-01d)와 함께 따른다.
- 대결 부품 금지 범위와 거절 문구는 `docs/process/combat-safety-line.md` (CB-01a)를 기준으로 삼는다.
- 부품 내보내기 정책(`exportable` / `visual_only` / `game_only`) 계약은 `packages/core/src/kinetra_core/export_policy.py` (HW-02a)를 따른다.
- 범위 밖(HW-01c): 키트 원가·조달 단가(K-01), 공급사 가격 자동 수집, 재고 확인.

---

## 1. 필수 필드 규격 (`kinetra.catalog_submission.v1`)

카탈로그에 등록하는 모든 항목(`CatalogSubmission`)은 아래 필드를 빠짐없이 채워야 하며, 검사기(`kinetra_engine.export.catalog_onboarding`)가 하나라도 누락되거나 자리표시자이면 즉시 거절한다.

| 필드 | 필수 | 형식 / 규칙 | 거부 예시 |
|---|---|---|---|
| `format` | 예 | `"kinetra.catalog_submission.v1"` | 임의 버전 문자열 |
| `id` | 예 | `^[a-z][a-z0-9_-]{0,63}$`, 카탈로그 내 중복 금지 | `"Motor 1"`, `"TBD"`, 중복 id |
| `name` | 예 | 비어 있지 않은 실제 부품명(실존 무기 체계명 금지) | `"TODO"`, `"M1 Abrams cannon"` |
| `kind` | 예 | `"part"` \| `"material"` \| `"component"` | 미정의 값 |
| `category` | 예 | `PartCategory` 값(`structure`, `actuator`, `power_supply`, `drivetrain`, `suspension`, `mechanism`, `payload`, `sensor`, `fastener`, `visual_decoration`, `launcher`, `projectile`, `armor_plate`) | 빈 문자열, `"N/A"` |
| `vendor` | 예 | 제조사 또는 표준 발행 기관명 | `"unknown"`, `"없음"` |
| `export_policy` | 예 | `"exportable"` \| `"visual_only"` \| `"game_only"` (HW-02a) | 누락, 대결 부품에 `"exportable"` 지정 |
| `badge` | 예 | V5 배지(`"cite"` 권장; `"sim"` 금지) | `"sim"` |
| `source_ref` | 예 | 1차 출처 문서명·모델명·판본(자리표시자 금지) | `"출처 없음"`, `"TBD"` |
| `source_url` | 예 | 호스트가 있는 `https://` 또는 `http://` 1차 출처 URL(데이터시트·제조사 페이지·표준 문서) | `null`, `""`, `example.com`, `wikipedia.org` |
| `source_locator` | 예 | 문서 내 정확한 위치(표 이름, 페이지 번호, 항목명) | `""`, `"N/A"` |
| `accessed_on` | 예 | 열람일 `YYYY-MM-DD`(실존하는 ISO-8601 날짜) | `"2026-13-45"`, `"오늘"`, `""` |
| `license_spdx` | 예 | `kinetra_core.spdx.check_spdx` 허용 목록의 SPDX 표현식. `LicenseRef-*` 사용 시 `license_notes` 또는 `source_ref`에 `LicenseRef 사유: <내용>` 필수 | `"CC-BY-NC-4.0"`, `"NOASSERTION"`, `"UNKNOWN"`, `""` |
| `mass_kg` | 선택 | 유한한 양수(`kg`). 데이터시트에 질량이 없으면 `null`로 남기고 추정 지어내지 않는다 | `0`, `-0.5`, `NaN` |
| `specs` | 예 | 최소 1개 이상의 `CatalogSpecEntry`(`name`, `value`, `unit`, `badge`). 모든 `unit`은 닫힌 SI 어휘(`kinetra_core.Unit`)만 허용 | `[]`, `unit: "mm"`, `unit: "lbf"`, `unit: "bar"`, `unit: "USD"` |
| `asset_refs` | 선택 | 저장소에 넣는 에셋 파일 참조(`asset_id`, `repo_path`, `license_spdx`, `sha256`). `--ledger assets/LEDGER.csv` 옵션으로 원장 일치 검증 | 원장에 없는 에셋, 해시/라이선스 불일치 |
| `part_def` | 선택 | 내장 `PartDef` JSON. 제공 시 `PartDef.model_validate` 및 `validate_catalog_part_policy` 동시 검증 | `id` 불일치, `PartDef` 스키마 오류 |

### 1.1 V5 1차 출처·자리표시자 금지 규칙
- **1차 출처 원칙:** 제조사 공식 데이터시트(PDF/제품 사양 페이지), 공식 공학 표준(NASA/FHWA/ITTC/ASTM/AA 등)만 `source_url`로 인정한다. Wikipedia, 위키, 커뮤니티, 블로그(`wikipedia.org`, `reddit.com`, `medium.com`, `namu.wiki` 등)는 기본 검사(`require_primary_source=True`)에서 거절한다.
- **자리표시자 차단:** `TBD`, `TBA`, `TODO`, `FIXME`, `XXX`, `N/A`, `none`, `null`, `unknown`, `placeholder`, `dummy`, `없음`, `모름`, `미정`, `출처 없음`, `출처 미정`, `추후 기입` 등은 모든 출처·설명 필드에서 거절한다.
- **데이터시트 수치 인용 라이선스 표기:** 제조사 공개 데이터시트의 사실 수치(물리 제원)만 인용하고 원문 PDF나 저작 표현을 저장소에 재배포하지 않는 경우 아래 SPDX 식별자와 사유를 사용한다.
  - `license_spdx`: `LicenseRef-Vendor-Datasheet-Facts`
  - `license_notes`: `LicenseRef 사유: 제조사 공개 데이터시트의 사실 수치(질량·토크·추력·치수 등 물리 제원)만 인용하며 원문 PDF나 저작 표현은 저장소에 재배포하지 않는다`
- **저장소 에셋 동반 시:** GLB·텍스처·참고 파일 등 외부 에셋이 저장소에 들어가면 반드시 `assets/LEDGER.csv`에 행을 추가하고 `uv run python scripts/check_assets.py`를 통과해야 한다.

### 1.2 닫힌 SI 단위 어휘 (`kinetra_core.Unit`)
모든 사양의 `unit`은 `packages/core/src/kinetra_core/conventions.py`의 `Unit` 열거형에 속해야 한다.
- 길이 `m`, 면적 `m^2`, 부피 `m^3`, 질량 `kg`, 질량유량 `kg/s`, 시간 `s`, 각도 `rad`, 속도 `m/s`, 가속도 `m/s^2`, 각속도 `rad/s`, 힘 `N`, 충격량 `N*s`, 토크 `N*m`, 강성 `N/m`, 감쇠 `N*s/m`, 비틀림 강성 `N*m/rad`, 압력/응력 `Pa`, 점도 `Pa*s`, 온도 `K`, 밀도 `kg/m^3`, 관성 `kg*m^2`, 에너지 `J`, 전력 `W`, 일사량 `W/m^2`, 전압 `V`, 전류 `A`, 무차원 `1`.
- 데이터시트가 `mm`, `g`, `lbm`, `lbf`, `rpm`, `bar`, `psi`, `L`, `MPa`, `GPa`, `Wh` 등 비-SI 단위를 쓰면 SI로 변환해 `value`와 `unit`을 적고, 원문 단위와 변환식을 `source_locator` 또는 `notes`에 명시한다.
- 가격/통화 필드(`unit_cost_usd`, `price_usd`, `price`, `cost_usd`, 단위 `USD`/`KRW`/`EUR`)는 카탈로그 기본 항목에 넣지 않는다(K-01 범위).

### 1.3 내보내기 정책(`export_policy`)과 대결 안전선
- 일반 물리 플랫폼 부품은 `export_policy: "exportable"`을 선언한다.
- 시각 전용 메시(가져온 장식용 GLB 등)는 `export_policy: "visual_only"`를 선언한다.
- 대결 부품(`launcher`, `projectile`, `armor_plate`)은 **반드시** `export_policy: "game_only"`여야 하며, 이를 우회하는 플래그나 예외 경로는 존재하지 않는다(`docs/process/combat-safety-line.md` §1.5, §3).
- 실존 무기 체계의 이름·제원 재현(§2.3) 및 금지 4대 범주(폭약·추진제 조성/배합, 탄두·신관 설계, 실제 무기 유도·사격통제, 무기 제작 도면·가공 지침)는 제출 단계에서 즉시 거절된다.

---

## 2. 새 항목 추가 및 검증 절차

### 단계 1. 제출 JSON 작성
아래 스키마와 예시를 참고해 항목 JSON을 작성한다. 스키마 전체는 CLI로 내려받을 수 있다.

```bash
uv run python -m kinetra_engine.export.catalog_onboarding schema
```

최소 유효 제출 예시:
```json
{
  "format": "kinetra.catalog_submission.v1",
  "id": "pololu-37d-12v-50-1",
  "name": "Pololu 37D Metal Gearmotor 12V 50:1",
  "kind": "component",
  "category": "actuator",
  "vendor": "Pololu",
  "role": "motor",
  "export_policy": "exportable",
  "badge": "cite",
  "source_ref": "Pololu 37D Metal Gearmotors datasheet rev 1.2 (January 2020)",
  "source_url": "https://www.pololu.com/file/0J1736/pololu-37d-metal-gearmotors-rev-1-2.pdf",
  "source_locator": "Performance summary table: items 4743/4753 (12 V, 200 RPM, stall 210 kg*mm)",
  "accessed_on": "2026-11-12",
  "license_spdx": "LicenseRef-Vendor-Datasheet-Facts",
  "license_notes": "LicenseRef 사유: 제조사 공개 데이터시트의 사실 수치(물리 제원)만 인용하며 원문 PDF는 재배포하지 않는다",
  "mass_kg": 0.205,
  "specs": [
    {"name": "rated_voltage", "value": 12.0, "unit": "V", "badge": "cite"},
    {"name": "continuous_torque_limit", "value": 0.980665, "unit": "N*m", "badge": "cite"},
    {"name": "no_load_speed", "value": 20.943951023931955, "unit": "rad/s", "badge": "cite"}
  ]
}
```

### 단계 2. 온보딩 검사 CLI 실행
```bash
# 1) 새 카탈로그 제출 JSON 검증 (출처·열람일·SI 단위·SPDX·export_policy·안전선·원장 대조)
uv run python -m kinetra_engine.export.catalog_onboarding validate path/to/submission.json --ledger assets/LEDGER.csv

# 2) JSON 리포트 출력 (CI 연동용, 실패 시 종료 코드 1)
uv run python -m kinetra_engine.export.catalog_onboarding validate path/to/submission.json --json

# 3) 탑재된 PartDef 라이브러리 전체 감사 (packages/engine/src/kinetra_engine/parts/library/*.json)
uv run python -m kinetra_engine.export.catalog_onboarding validate-library
```

### 단계 3. 부품 정의(`PartDef`) 등록 시 추가 검증
항목이 실제 시뮬레이션 부품(`packages/engine/src/kinetra_engine/parts/library/<id>.json`)으로 승격될 때는 `docs/process/add-part.md`의 2~7단계(`python -m kinetra_engine.parts`, 손계산 테스트, GLB 검증, 원장 검사)를 모두 완료한다.

### 단계 4. 테스트 실행
```bash
uv run pytest packages/engine -q -k catalog_sources
uv run pytest packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
```

---

## 3. `legacy-v0` 카탈로그 이식 및 폐기 전수 감사 기록

`git tag legacy-v0`의 `packages/engine/src/kinetra_engine/catalog/` 하위 6개 파일(`components_humanoid_jump.json`, `components_rocket_car.json`, `humanoid_jump.json`, `rocket_car.json`, `drone.json`, `costs.json`) 총 **45건**을 `migrate_legacy_catalog`로 전수 검사했다.

- **검사 대상:** 45건
- **이식 통과(`migrated`):** **19건** — 모두 `verified=true`인 1차 제조사/공학 출처 항목이며, SI 단위 변환(`mm -> m`, `bar -> Pa`, `L -> m^3`, `MPa/GPa -> Pa`)과 V5 출처·열람일(`2026-11-09`)·SPDX·`export_policy="exportable"`을 부여한 뒤 `validate_catalog_bundle`을 오류 0건으로 통과했다.
- **폐기(`dropped`):** **26건** — 출처 누락(`null`), 미검증(`verified=false`), 2차 출처(Wikipedia 단독), 값 누락(`null`), 범위 밖 가격/시험 비용, 완제품 벤치마크 스칼라, 중복 항목으로 명확히 분류해 버렸다.

재현 명령:
```bash
uv run pytest packages/engine/tests/test_catalog_onboarding.py -q -k legacy
```

### 3.1 이식 통과 항목 (19건)

| 정규 ID | 명칭 | 범주 | `export_policy` | 열람일 | 1차 출처 URL | SI 사양 요약 |
|---|---|---|---|---|---|---|
| `cts_3l_300bar` | CTS Type 4 composite cylinder 3.0 L, 300 bar | `power_supply` | `exportable` | 2026-11-09 | https://www.ctscyl.com/wp-content/uploads/2025/04/Data-sheet-3.0-lt-Industry-Rev.-5.pdf | `internal_volume=0.003 m^3`, `working_pressure=30000000 Pa`, `outer_diameter=0.12 m`, `length=0.445 m`, `mass=1.53 kg` |
| `cts_9l_300bar` | CTS Type 4 composite cylinder 9.0 L, 300 bar | `power_supply` | `exportable` | 2026-11-09 | https://www.ctscyl.com/wp-content/uploads/2025/04/Data-sheet-9.0-lt-Industry-Rev.-6.pdf | `internal_volume=0.009 m^3`, `working_pressure=30000000 Pa`, `outer_diameter=0.186 m`, `length=0.545 m`, `mass=3.9 kg` |
| `cubemars_ak10-9-v3` | CubeMars AK10-9 V3.0 KV60 robotic actuator | `actuator` | `exportable` | 2026-11-09 | https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html | `peak_torque=53 N*m`, `rated_torque=18 N*m`, `no_load_speed=33.51 rad/s`, `rated_voltage=48 V`, `gear_ratio=9`, `mass=0.94 kg` |
| `cubemars_ak60-39-v3` | CubeMars AK60-39 V3.0 KV80 robotic actuator | `actuator` | `exportable` | 2026-11-09 | https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html | `peak_torque=72 N*m`, `rated_torque=24 N*m`, `no_load_speed=10.26 rad/s`, `rated_voltage=48 V`, `gear_ratio=39`, `mass=0.75 kg` |
| `cubemars_ak70-9-v3` | CubeMars AK70-9 V3.0 KV60 robotic actuator | `actuator` | `exportable` | 2026-11-09 | https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html | `peak_torque=29.2 N*m`, `rated_torque=8.5 N*m`, `no_load_speed=33.51 rad/s`, `rated_voltage=48 V`, `gear_ratio=9`, `mass=0.54 kg` |
| `cubemars_ak80-64` | CubeMars AK80-64 KV80 robotic actuator | `actuator` | `exportable` | 2026-11-09 | https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html | `peak_torque=120 N*m`, `rated_torque=48 N*m`, `no_load_speed=7.85 rad/s`, `rated_voltage=48 V`, `gear_ratio=64`, `mass=0.85 kg` |
| `cubemars_ak80-9-v3` | CubeMars AK80-9 V3.0 KV100 robotic actuator | `actuator` | `exportable` | 2026-11-09 | https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html | `peak_torque=22 N*m`, `rated_torque=9 N*m`, `no_load_speed=59.69 rad/s`, `rated_voltage=48 V`, `gear_ratio=9`, `mass=0.49 kg` |
| `cubemars_ake90-8` | CubeMars AKE90-8 KV35 quasi direct drive actuator | `actuator` | `exportable` | 2026-11-09 | https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html | `peak_torque=170 N*m`, `rated_torque=55 N*m`, `no_load_speed=21.99 rad/s`, `rated_voltage=48 V`, `gear_ratio=8`, `mass=1.4 kg` |
| `cubemars_akh70-16` | CubeMars AKH70-16 V1.0 KV41 hollow shaft planetary actuator | `actuator` | `exportable` | 2026-11-09 | https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html | `peak_torque=78 N*m`, `rated_torque=26 N*m`, `no_load_speed=10.99 rad/s`, `rated_voltage=48 V`, `gear_ratio=16`, `mass=0.879 kg` |
| `cubemars_akh70-48` | CubeMars AKH70-48 V1.0 KV41 hollow shaft planetary actuator | `actuator` | `exportable` | 2026-11-09 | https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html | `peak_torque=222 N*m`, `rated_torque=74 N*m`, `no_load_speed=3.67 rad/s`, `rated_voltage=48 V`, `gear_ratio=48`, `mass=1.396 kg` |
| `danfoss_sv13-20-c` | Danfoss ICS solenoid valve SV13-20-C (2-way poppet, NC) | `mechanism` | `exportable` | 2026-11-09 | https://assets.danfoss.com/documents/latest/367996/BC479700724724en-000101.pdf | `rated_pressure=35000000 Pa`, `mass=0.12 kg` (유압유 LPM 정격은 비-SI·가스 유량 아님으로 제외) |
| `mat-6061-t6` | Material 6061-T6 (legacy AA typical reference) | `structure` | `exportable` | 2026-11-09 | https://www.glemco.com/capabilities/material-expertise/aluminum-6061-t6/ | `density=2700 kg/m^3`, `yield_strength=276000000 Pa`, `shear_strength=207000000 Pa`, `elastic_modulus=68900000000 Pa` (S1 주 카탈로그 `al6061-t6`가 Kaiser 1차 데이터시트 기준) |
| `meyer_hdrx-400` | MEYER HDRX-400 Type IV composite cylinder 40 L, 300 bar | `power_supply` | `exportable` | 2026-11-09 | https://meyer.cd/copv/hdrx-400 | `internal_volume=0.04 m^3`, `working_pressure=30000000 Pa`, `outer_diameter=0.229 m`, `length=1.406 m`, `mass=18.0 kg` |
| `moog_058-118` | Moog Cold gas thruster 058-118 (0.8 lbf) | `actuator` | `exportable` | 2026-11-09 | https://www.moog.com/content/dam/moog/literature/sdg/space/propulsion/moog-coldgasthrusters-datasheet.pdf | `rated_thrust=3.6 N`, `inlet_pressure=1570000 Pa`, `mass=0.023 kg` (`thruster_catalog.json`에도 수록) |
| `myactuator_rmd-x6-s2-v2` | MyActuator RMD-X6 S2 V2 (36:1) | `actuator` | `exportable` | 2026-11-09 | https://cdn.robotshop.com/media/M/Mya/RBC-Mya-19/pdf/RMD-X%20V2%20Series%20Product%20Manual.pdf | `rated_torque=18 N*m`, `no_load_speed=9.42 rad/s`, `rated_voltage=24 V`, `gear_ratio=36`, `mass=0.6 kg` |
| `myactuator_rmd-x8-pro-v2` | MyActuator RMD-X8 PRO V2 (9:1) | `actuator` | `exportable` | 2026-11-09 | https://cdn.robotshop.com/media/M/Mya/RBC-Mya-19/pdf/RMD-X%20V2%20Series%20Product%20Manual.pdf | `rated_torque=13 N*m`, `no_load_speed=16.76 rad/s`, `rated_voltage=48 V`, `gear_ratio=9`, `mass=0.71 kg` |
| `unitree_go-m8010-6` | Unitree Robotics GO-M8010-6 joint motor | `actuator` | `exportable` | 2026-11-09 | https://www.unitree.com/go1/motor/ | `peak_torque=23.7 N*m`, `no_load_speed=30.0 rad/s`, `rated_voltage=24 V`, `gear_ratio=6.33`, `mass=0.53 kg` |
| `vacco_48003040` | VACCO Industries 2 lbf cold gas thruster 48003040 | `actuator` | `exportable` | 2026-11-09 | https://www.vacco.com/images/uploads/pdfs/cold_gas_thrusters.pdf | `rated_thrust=8.896 N`, `propellant_flow=0.01211 kg/s`, `inlet_pressure=1793000 Pa`, `operating_cycles=150000`, `mass=0.3765 kg` (`parts/library/thruster-vacco-48003040.json`으로 정식 승격 완료) |
| `vacco_v1e10703-01` | VACCO Industries Low power cold gas thruster V1E10703-01 (5 N) | `actuator` | `exportable` | 2026-11-09 | https://www.vacco.com/images/uploads/pdfs/cold_gas_thrusters.pdf | `rated_thrust=5.0 N`, `inlet_pressure=20680000 Pa`, `mass=null` (데이터시트 미기재; `thruster_catalog.json`에도 수록) |

### 3.2 폐기 항목 및 사유 (26건)

| legacy 파일 | legacy ID | verified | 기존 URL | 폐기 코드 | 사유 |
|---|---|---|---|---|---|
| `components_rocket_car.json` | `6061-T6` | `true` | Glemco URL | `duplicate_entry` | `components_humanoid_jump.json`과 중복되며 S1 `material_catalog.json`의 `al6061-t6`(Kaiser 1차 데이터시트)로 정규화됨 |
| `costs.json` | `board_respin` | `false` | Octavo Systems URL | `non_hardware_cost_anchor` | 임베디드 보드 리스핀 비용 앵커; 기계 부품 사양이 아니며 가격은 HW-01c 범위 밖(K-01) |
| `costs.json` | `drop_test_rig_run` | `false` | `null` | `missing_source_url` | 출처 없는 미검증 시험 비용 항목(`status="unverified"`, 가격 범위 밖) |
| `costs.json` | `static_fire_test` | `false` | `null` | `missing_source_url` | 출처 없는 미검증 시험 비용 항목(`status="unverified"`, 가격 범위 밖) |
| `costs.json` | `wind_tunnel_subsonic_hour` | `true` | NASA GRC 교육 슬라이드 | `non_hardware_cost_anchor` | 풍동 시간당 시설 요금 앵커; 부품 사양이 아니며 가격은 HW-01c 범위 밖(K-01) |
| `drone.json` | `battery_specific_energy` | `false` | NASA NTRS PDF | `unverified_entry` | `verified=false`(placeholder 드론 파일에서 미재확인 복사본) 및 비-SI 단위 `Wh/kg` |
| `humanoid_jump.json` | `g1_ankle_torque_menagerie` | `true` | MuJoCo Menagerie | `reference_benchmark_only` | 완제품 G1 MJCF 참조 스칼라(독립 구매·조립 부품 아님) |
| `humanoid_jump.json` | `g1_height` | `true` | Unitree G1 페이지 | `reference_benchmark_only` | 완제품 휴머노이드 전고 벤치마크 참조값(단일 부품 아님) |
| `humanoid_jump.json` | `g1_hip_pitch_torque_menagerie` | `true` | MuJoCo Menagerie | `reference_benchmark_only` | 완제품 G1 MJCF 참조 스칼라(독립 부품 아님) |
| `humanoid_jump.json` | `g1_joint_speed_limit` | `false` | `null` | `null_value_gap` | `value=null`, `source_url=null`, `verified=false` 미확인 공백 항목 |
| `humanoid_jump.json` | `g1_knee_torque_menagerie` | `true` | MuJoCo Menagerie | `reference_benchmark_only` | 완제품 G1 MJCF 참조 스칼라(독립 부품 아님) |
| `humanoid_jump.json` | `g1_knee_torque_spec` | `true` | Unitree G1 페이지 | `reference_benchmark_only` | 완제품 휴머노이드 무릎 토크 벤치마크 참조값(단일 부품 아님) |
| `humanoid_jump.json` | `g1_leg_length` | `true` | Unitree G1 페이지 | `reference_benchmark_only` | 완제품 휴머노이드 다리 길이 벤치마크 참조값(단일 부품 아님) |
| `humanoid_jump.json` | `g1_mass` | `true` | Unitree G1 페이지 | `reference_benchmark_only` | 완제품 휴머노이드 총질량 벤치마크 참조값(단일 부품 아님) |
| `humanoid_jump.json` | `g1_model_mass` | `true` | MuJoCo Menagerie | `reference_benchmark_only` | 완제품 G1 MJCF 합산 질량 참조 스칼라(단일 부품 아님) |
| `humanoid_jump.json` | `g1_price_base` | `true` | Unitree G1 페이지 | `out_of_scope_pricing` | 가격(`USD`) 항목은 HW-01c 범위 밖(K-01에서 `PriceQuote`로 별도 취급) |
| `rocket_car.json` | `isp_cold_gas_n2` | `false` | Wikipedia | `unverified_entry` | `verified=false` 미확인 범위값 + Wikipedia 2차 출처 |
| `rocket_car.json` | `model_vehicle_mass` | `false` | `null` | `missing_source_url` | 스파이크에서 옮겨 온 미출처 모델 기본값(`source_url=null`) |
| `rocket_car.json` | `nozzle_thrust_per_unit` | `false` | `null` | `null_value_gap` | `value=null`, `source_url=null`, `verified=false` 미확인 공백 항목 |
| `rocket_car.json` | `reference_cold_gas_nozzle_thrust` | `true` | Wikipedia | `secondary_source_only` | Wikipedia 2차 출처 단독(실제 1차 출처 데이터시트는 `vacco_48003040` / `moog_058-118`로 이식됨) |
| `rocket_car.json` | `single_use_burn_time` | `true` | Wikipedia | `secondary_source_only` | Wikipedia 2차 출처 단독(제조사 1차 데이터시트 아님) |
| `rocket_car.json` | `tank_pressure` | `true` | Wikipedia | `secondary_source_only` | Wikipedia 2차 출처 단독 + 비-SI `bar` |
| `rocket_car.json` | `tank_volume_thrust_variant` | `true` | Wikipedia | `secondary_source_only` | Wikipedia 2차 출처 단독 + 비-SI `L` |
| `rocket_car.json` | `thruster_count_rocket_variant` | `true` | Wikipedia | `secondary_source_only` | Wikipedia 2차 출처 단독(단일 부품 사양 아님) |
| `rocket_car.json` | `vehicle_mass_target` | `true` | Wikipedia | `secondary_source_only` | Wikipedia 2차 출처의 미측정 목표 중량(부품 데이터시트 아님) |
| `rocket_car.json` | `wheelbase` | `true` | Wikipedia | `secondary_source_only` | Wikipedia 2차 출처 단독(차량 목표 치수, 단일 부품 아님) |

---

## 4. 완료 체크리스트 (PR 제출 전)

1. `uv run python -m kinetra_engine.export.catalog_onboarding validate <제출.json> --ledger assets/LEDGER.csv` 종료 코드 0
2. `uv run python -m kinetra_engine.export.catalog_onboarding validate-library` 종료 코드 0
3. `uv run pytest packages/engine -q -k catalog_sources` 통과
4. 외부 에셋/의존성이 추가되었으면 `assets/LEDGER.csv`와 `CREDITS.md` 갱신 후 `uv run python scripts/check_assets.py` 통과
5. 중력·액체 밀도 리터럴 검사 통과: `uv run pytest packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q`
