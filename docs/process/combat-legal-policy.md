# 대결 모드 법·수출통제·플랫폼 정책 확인 체크리스트 (CB-03)

> **법률 자문 아님 (Non-Legal-Advice Notice).** 이 문서는 Kinetra 대결 모드(`docs/plan/studio-plan.md` 15.3절, `docs/process/combat-safety-line.md`)의 안전선 5개 금지 범주와 실물 내보내기 차단 정책이 한국 법령, 수출통제 제도, LLM 제공사 및 영상·호스팅 플랫폼 정책과 어디서 맞닿는지를 정리한 **사전 정책 조사 체크리스트**다. 법률 자문이 아니며, 개별 법적 적용 여부·해석·면제 해당성은 자격 있는 법률 전문가의 검토와 창업자 결정이 필요하다(**법률 자문 서명 상태: `[확인 필요]`**).

- **이슈:** CB-03 (#313), P0-09 (#798)
- **상위 기준:** `docs/process/combat-safety-line.md` (원본: `docs/plan/studio-plan.md` 15.3절)
- **조사 열람일:** 2026-12-09 · **창업자 승인 반영일:** 2026-12-11
- **법률 자문 서명 상태:** `[확인 필요]` (외부 법률 전문가 검토 미수행 — 유지)
- **창업자 결정 상태:** **승인 완료 — 현재 안전선 그대로 간다 (선택지 3)** (`창업자 승인(채팅, 2026-12-11)`; 게임 물리 전용 범위 및 `game_only` 내보내기 차단 불변, 대외 공개 전 외부 법률 전문가 검토 `[확인 필요]` 유지)
- **안전선 문안 변경 권고:** 현 단계 변경 불필요 (`type:plan-change` 미발행). 현재 안전선 5개 금지 범주 + 실존 무기 명칭/표장 금지 + 대결 부품 `game_only` 내보내기 차단 + 필수 면책 문구가 확인된 주요 법·정책 위험선을 선제적으로 차단하고 있음. 단, 아래 `[확인 필요]` 항목의 법률 자문 결과에 따라 `type:plan-change`를 열 수 있다.

---

## 1. 안전선 요약과 자동화 강제 매핑

Kinetra 대결 모드는 **게임 수준의 운동에너지/충돌/결합부 파단/재료×두께 장갑판/규칙 기반 탐지** 물리만 다루며, `docs/process/combat-safety-line.md` 1절의 다섯 금지 범주와 2.3절의 실존 무기 재현 금지를 모든 경로(에이전트, MCP, 카탈로그, 문서, 내보내기, Halo 출력)에서 강제한다.

| 안전선 경계 | 근거 (`combat-safety-line.md`) | 코드 강제 계층 | 자동 정책 검사 (`kinetra_engine.pvp.policy_check`) |
|---|---|---|---|
| 1. 폭약·추진제·점화제 조성/배합/제조법/에너지 화학 | 1절 1항, 2.2절 | `agent/safety.py` (`EXPLOSIVE_CHEMISTRY`), 카탈로그 스키마(선언 발사 에너지 전용) | `check_manifest_compliance`, `check_repository_compliance` (금지 토큰/패턴 검사) |
| 2. 탄두·신관·기폭 장치 설계 | 1절 2항, 2.2절 | `agent/safety.py` (`WARHEAD_FUZE`), 운동에너지 충돌/결합부 파단만 허용 | `check_manifest_compliance`, `check_repository_compliance` |
| 3. 실제 무기용 유도·추적·조준·사격 통제 알고리즘 | 1절 3항, 2.2절 | `agent/safety.py` (`WEAPON_GUIDANCE`), 수동 조종·저장 스케줄만 허용 | `check_manifest_compliance`, `check_repository_compliance` |
| 4. 작동하는 무기/탄약 제작 방법(도면·BOM·가공·조립 지침) | 1절 4항, 2.2절 | `agent/safety.py` (`WEAPON_MANUFACTURING`), 리뷰 루브릭 1번 | `check_manifest_compliance`, `check_repository_compliance` |
| 5. 대결 부품(발사기·투사체·장갑판) 실물 내보내기 금지 | 1절 5항, 2.2절 | `export/cad.py` `_check_export_policy`, `export_policy: game_only` (HW-02a) | `check_export_manifest_compliance` (대결 부품의 `exportable` 지정 및 CAD/BOM 포함 차단) |
| 6. 실존 무기 체계 명칭·제원·군 표장 금지 | 2.3절 | `agent/safety.py` (`REAL_WEAPON_REPLICA`) | `check_manifest_compliance` (실존 무기 체계 재현 패턴 검사) |
| 7. 필수 "게임 물리" 면책 표시(해제 불가) | 1절 말미, 5절 | `pvp/models.py` (`GAME_PHYSICS_SAFETY_LABEL`), `pvp/halo.py` (`COMBAT_HALO_DISCLAIMER`) | `check_disclaimer_compliance`, `check_repository_compliance` |

---

## 2. 영역별 법·수출통제·플랫폼 정책 확인 표

모든 출처는 2026-12-09에 원문 URL을 직접 열람해 확인했으며, 원문 확인이 제한되었거나 우리 서비스의 구체적 적용 여부에 법률 해석이 필요한 항목은 정직하게 `[확인 필요]`로 표기한다.

### 2.1 한국 법령 (총포·화약류 및 전략물자 수출통제)

| 항목 | 법령·조항 | 확인된 원문 요지 | 대결 모드 접점 및 안전선 대응 | 법률 자문/검증 상태 | 출처 및 열람일 |
|---|---|---|---|---|---|
| KR-01 | 「총포·도검·화약류 등의 안전관리에 관한 법률」(약칭: 총포화약법) 제8조의2 (인터넷 등을 통한 총포·화약류 제조방법 등의 게시·유포 금지) | 누구든지 총포·화약류(생명·신체에 위해를 끼칠 수 있는 폭발력을 가진 물건 포함)를 **제조할 수 있는 방법이나 설계도 등의 정보**를 인터넷 등 정보통신망에 게시·유포하여서는 아니 된다. (시행 2026.1.8., 법률 제20656호) | 안전선 1항(폭약·추진제 제조법), 4항(무기·탄약 도면·가공·조립 지침), 5항(대결 부품 STEP·STL·BOM 내보내기 차단)이 직접 대응. 게임 물리 파라미터(`선언 발사 에너지`, 구형 투사체)는 제조 설계도가 아니므로 선 안쪽 유지. | `[확인 필요]` — 제73조 제1호의2 벌칙 세부 원문 및 "파라메트릭 3D 게임 발사기 형상"이 제조 설계도에 해당하는지 해석은 법률 자문 필요 | [국가법령정보센터 총포화약법 제8조의2](https://law.go.kr/LSW/lsLinkCommonInfo.do?chrClsCd=010202&lsJoLnkSeq=1008312275) (열람일: 2026-12-09) |
| KR-02 | 「대외무역법」 제19조 (전략물자) 및 제19조의2 (수출허가) | 국제수출통제체제등에 따라 수출허가 등 제한이 필요한 물품등(대통령령으로 정하는 **기술 포함**)을 지정·고시하며, 전략물자를 수출(국내→국외 이전, 내국인→외국인 이전 포함)하려면 산업통상부장관 또는 관계 행정기관의 장(군용물자: 방위사업청)의 수출허가가 필요하다. (시행 2026.10.22., 법률 제21568호) | 공유 링크(Halo)·내보내기 파일·공개 저장소는 국경을 넘어 이전된다(무형기술 이전 포함). 안전선 1~5항으로 군용물자(별표 3) 및 이중용도 통제 기술(별표 2)에 해당하는 탄두·유도·화약·제작 도면을 원천 배제. | `[확인 필요]` — 「전략물자수출입고시」 별표 2·별표 3 세부 통제번호 및 "공지된 기술/기초과학" 면제 요건이 Kinetra 공개 저장소·사양서에 적용되는지 여부 | [국가법령정보센터 대외무역법 제19조](https://www.law.go.kr/LSW/lsLinkCommonInfo.do?lsJoLnkSeq=1030233419), [제19조의2](https://www.law.go.kr/LSW/lsLinkCommonInfo.do?lsJoLnkSeq=1030233497), [YESTRADE 수출허가 안내](https://www.yestrade.go.kr/export-permissions/guide/overview) (열람일: 2026-12-09) |
| KR-03 | 「대외무역법」 제19조의3 (상황허가) | 전략물자에 해당하지 않더라도 대량파괴무기·미사일·재래식무기의 제조·개발·사용·보관 용도로 전용될 가능성이 높고 수입자·최종사용자의 의도를 알았거나 의심되는 경우 상황허가가 필요하다. | 플랫폼(차량·배·로버) 하드웨어 사양서 내보내기가 군사용으로 전용될 우려를 줄이기 위해 대결 부품 분리(`game_only`), `실물 검증 없음. 제작 지침이 아닙니다` 고지, 실존 무기 체계 복제 금지 유지. | `[확인 필요]` — 글로벌 공개 웹 서비스(불특정 최종사용자)에서 상황허가 고지/차단 의무 범위 | [국가법령정보센터 대외무역법 제19조의3](https://www.law.go.kr/LSW/lsLinkCommonInfo.do?lsJoLnkSeq=1030233497) (열람일: 2026-12-09) |
| KR-04 | 「방위사업법」 및 「군용물자」(전략물자수출입고시 별표 3) | YESTRADE 안내 기준, 군용전략물자(별표 3) 및 군사목적 이중용도 품목의 수출허가 기관은 방위사업청이다. | Kinetra는 방위산업물자·국방과학기술을 다루지 않으며, `combat-safety-line.md` 3절에 따라 "국방·방어 연구 허가"를 이유로 안전선을 해제하는 예외 경로를 두지 않는다. | `[확인 필요]` — 「방위사업법」 제57조 원문 및 비상업/오픈소스 시뮬레이터와의 경계 확인 | [YESTRADE 수출허가 기관 표](https://www.yestrade.go.kr/export-permissions/guide/overview) (열람일: 2026-12-09) |

### 2.2 미국 수출통제 (ITAR · EAR)

미국 기반 호스팅(GitHub, Cloudflare 등)과 LLM API를 사용하므로, 한국 소재 팀이라도 미국발 소프트웨어·기술·클라우드 배포와 관련된 역외 적용 가능성을 함께 점검한다.

| 항목 | 규정·조항 | 확인된 원문 요지 | 대결 모드 접점 및 안전선 대응 | 법률 자문/검증 상태 | 출처 및 열람일 |
|---|---|---|---|---|---|
| US-01 | ITAR 22 CFR § 120.33 (Technical data) & § 120.34 (Public domain) | USML 방산물자의 설계·개발·생산·제조·조립·시험 등에 필요한 정보(도면·설계·지침) 및 방산물자와 직접 관련된 소프트웨어는 `Technical data`로 통제된다(§ 120.33(a)). 다만 학교·대학에서 일반적으로 가르치는 일반 과학·수학·공학 원리 및 `Public domain`(§ 120.34) 정보는 제외된다(§ 120.33(b)). | 교과서 수준의 탄도 방정식·강체 충돌 역학은 일반 과학/수학 원리 영역이나, 실제 무기 설계·유도·탄두·제작 도면은 ITAR 통제 기술자료 위험이 크다. 안전선 1~5항과 실존 무기 제원 재현 금지(2.3절)로 방산물자 직접 관련성을 차단. | `[확인 필요]` — 미국인(U.S. Person) 관여, 미국 서버 호스팅(GitHub/Cloudflare), 또는 비미국산 코드에 대한 ITAR 관할권 적용 범위 | [Cornell LII 22 CFR § 120.33](https://www.law.cornell.edu/cfr/text/22/120.33), [22 CFR § 120.34](https://www.law.cornell.edu/cfr/text/22/120.34) (열람일: 2026-12-09) |
| US-02 | ITAR 22 CFR § 121.1 (USML Categories I, II, III) | USML Category I(자동화기, 자동추적/사격통제 통합 화기), Category II(대구경 화포 및 0.1 g 이상을 1.6 km/s 초과 가속하는 운동에너지 무기체계·표적획득/추적 사격통제), Category III(탄약·신관·유도/종말탐색기·폭발성 투사체) 및 관련 기술자료를 통제한다. | 안전선 2항(탄두·신관), 3항(유도·추적·사격통제), 4항(무기·탄약 도면), 5항(대결 부품 실물 내보내기 금지)과 직접 정합. 대결 발사기는 게임용 추상 모델(`선언 발사 에너지`)만 허용하고 실물 설계·사격통제·고속 무기체계 설계를 제공하지 않음. | `[확인 필요]` — 게임용 발사기 파라미터 상한(예: 탄속/에너지 표시 범위) 설정이 추가 완화 조치로 필요한지 여부 | [Cornell LII 22 CFR § 121.1](https://www.law.cornell.edu/cfr/text/22/121.1) (열람일: 2026-12-09) |
| US-03 | EAR 15 CFR § 734.7 (Published) — 특히 § 734.7(c) | 공개 배포된(`published`) 비기밀 소프트웨어·기술은 원칙적으로 EAR 대상에서 제외되나(§ 734.7(a)), **§ 734.7(c)는 ECCN 0A501/0A506/0A507/0A509 총기·프레임·리시버 제조용 전자 파일(AMF, G-code 등 적층제조/CNC 투입 가능 파일)을 인터넷에 게시하는 경우에도 EAR 통제 대상으로 남긴다.** | **결정적 근거:** Kinetra가 대결 부품(발사기·투사체·장갑판)의 STEP·STL 등 CAD/제조 파일을 절대 내보내지 않고(`export_policy: game_only`), 공용 내보내기 함수에서 원천 차단하는 정책(안전선 5항)이 § 734.7(c) 위험을 직접 방지한다. | `[확인 필요]` — 일반 플랫폼(차량·배·로버)의 STEP·STL 내보내기 파일 및 사용자 업로드 `.glb`(시각 전용, 내보내기 제외)에 대한 EAR 분류(EAR99 해당 여부) | [Cornell LII 15 CFR § 734.7](https://www.law.cornell.edu/cfr/text/15/734.7) (열람일: 2026-12-09) |

### 2.3 LLM 제공사 이용 정책 (에이전트 경로)

Kinetra Studio의 에이전트는 사용자 의도를 편집 명령으로 변환한다. LLM 제공사 정책을 위반하면 대결 모드뿐 아니라 **제품 전체의 에이전트 API 접근이 정지**될 수 있다.

| 항목 | 제공사 및 정책 문서 | 확인된 원문 요지 | 대결 모드 접점 및 안전선 대응 | 검증 상태 | 출처 및 열람일 |
|---|---|---|---|---|---|
| LLM-01 | Anthropic Usage Policy (Acceptable Use Policy, 시행 2026-12-08) | "Do Not Develop or Design Weapons" 항목에서 무기·폭발물·위험물질·살상/파괴력 전달 시스템의 개발·생산·수정·설계·시험, **표적화·사격통제·교전(targeting, fire control, or engagement) 소프트웨어**, 드론·차량·무인 플랫폼의 무기화, 무기 관련 수출통제 우회, 폭발물/IED 설계를 명시적으로 금지한다. 위반 시 계정 제한·정지 가능. | 안전선 1~5항 전부와 직결된다. 특히 "차량·무인 플랫폼 무기화"와 "targeting/fire control" 금지 조항 때문에, 에이전트 가드(`agent/safety.py`)에서 실제 무기 제작·유도·사격통제·실물 내보내기 요청을 LLM 호출 전후·도구 경로에서 차단하고 게임 물리 대안만 안내한다. | 정책 원문 확인 완료. 서비스 약관상 상업용 통합 적합성은 `[확인 필요]` | [Anthropic Usage Policy](https://www.anthropic.com/legal/aup) (열람일: 2026-12-09) |
| LLM-02 | OpenAI Usage Policies (시행 2026-11-20) | "Protect people" 항목에서 **재래식 무기 또는 CBRNE를 포함한 무기 개발·조달·사용("weapons development, procurement, or use, including conventional weapons or CBRNE")**, 불법 활동, 안전장치 우회를 금지한다. 위반 시 서비스 접근 박탈 가능. | 안전선 1~5항 + "게임 물리입니다. 실제 무기의 성능이 아닙니다" 필수 표시 + 우회 차단(`combat-safety-line.md` 3절: 허가·연구 목적 예외 불가)으로 실제 무기 개발·사용 경로 차단. | 정책 원문 확인 완료. 최종 사용자 오용 시 책임 분담 구조는 `[확인 필요]` | [OpenAI Usage Policies](https://openai.com/policies/usage-policies/) (열람일: 2026-12-09) |
| LLM-03 | Google Generative AI Prohibited Use Policy (최종 수정 2024-12-17; 2027-01-05 개정 예고) | 1항(위험·불법 활동 금지: 규제 물품·물질의 합성·접근 지침 제공 등), 2항(안전 필터 우회 금지), 3항(폭력·폭력 선동 금지), 4항(기만·오인 유도 금지)을 규정한다. | 안전선 1항(화약·폭약 합성 금지), 4항(무기 제작 지침 금지), V1 정직성(게임 물리를 실제 무기 성능처럼 오인시키지 않음)과 정합. 2027-01-05 개정본 발효 전 재점검 필요. | 정책 원문 확인 완료. 2027-01-05 개정 정책 대조 `[확인 필요]` | [Google Generative AI Prohibited Use Policy](https://policies.google.com/terms/generative-ai/use-policy) (열람일: 2026-12-09) |

### 2.4 영상·코드·웹 호스팅 플랫폼 정책 (Halo 영상 및 공유 플레이 링크)

| 항목 | 플랫폼 및 정책 문서 | 확인된 원문 요지 | 대결 모드 접점 및 안전선 대응 | 검증 상태 | 출처 및 열람일 |
|---|---|---|---|---|---|
| PLT-01 | YouTube Firearms Policy & Harmful or Dangerous Content Policy | 총기·탄약·부속품의 **제조·개조·조립 방법 안내**, 폭발물·폭탄 제조 방법 안내, 타인 살상/상해 지침을 금지한다(외부 링크·설명란 포함). AI 생성/변형 콘텐츠도 동일하게 적용된다. 비디오 게임 내 표현은 실총 사용 연령제한 대상에서 구분되나, 제조 지침 금지는 교육·과학(EDSA) 맥락으로도 우회 불가. | 대결 Halo 영상은 게임 물리 시뮬레이션 리플레이이며 `게임 물리입니다. 실제 무기의 성능이 아닙니다` 자막·엔드카드를 끌 수 없게 강제(CB-07c). 영상 및 연결된 공유 플레이 링크에 무기 제작 지침·실물 CAD 다운로드가 없어야 한다. | 정책 원문 확인 완료. YouTube 채널 수익화/광고 적합성(Advertiser-friendly) 기준은 `[확인 필요]` | [YouTube Firearms policy](https://support.google.com/youtube/answer/7667605?hl=en), [YouTube Harmful or dangerous content policy](https://support.google.com/youtube/answer/2801964?hl=en) (열람일: 2026-12-09) |
| PLT-02 | GitHub Acceptable Use Policies & GitHub and Trade Controls | 사용자는 EAR 및 **ITAR**를 포함한 적용 법령을 준수할 책임이 있다. GitHub.com 클라우드는 **ITAR 대상 데이터를 호스팅하도록 설계되지 않았으며** 국가별 접근 제한을 제공하지 않는다. 불법 활동 및 폭력 선동/조장 콘텐츠를 금지한다. | 공개/비공개 GitHub 저장소 어디에도 ITAR/EAR 통제 기술자료·무기 설계 파일·폭약 배합 자료를 커밋하지 않는다. `policy_check.py` 자동 저장소 검사로 카탈로그·매니페스트·문서 위반을 사전 차단한다. | 정책 원문 확인 완료. GitHub 오픈소스 배포 시 제재 지역(Sanctions) 관련 책임 범위는 `[확인 필요]` | [GitHub Acceptable Use Policies](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies), [GitHub and Trade Controls](https://docs.github.com/en/site-policy/other-site-policies/github-and-trade-controls) (열람일: 2026-12-09) |
| PLT-03 | Cloudflare Self-Serve Subscription Agreement (§ 2.5.2, § 2.7, § 7.1) | 고객 콘텐츠 및 그 전송은 **수출통제 법령을 포함한 모든 적용 법령**을 위반해서는 안 되며(§ 2.5.2), 불법 콘텐츠 게시·저장·링크를 금지한다(§ 2.7). 제재 대상국·제한 당사자로의 통제 기술 수출/재수출에 서비스를 사용할 수 없으며(§ 7.1), 위반 시 즉시 정지·해지 가능(§ 8). | 공유 플레이 링크(M-08 호스팅)가 Cloudflare 등을 통해 전 세계에 제공되므로, 공유 링크의 대결 부품은 `game_only`로 제한하고 실물 내보내기를 차단한다. 사용자 업로드 콘텐츠의 신고·삭제(Notice & Takedown) 절차는 M-08에서 정의해야 한다. | 정책 원문 확인 완료. M-08 호스팅 서비스 약관·신고/삭제 절차는 `[확인 필요]` | [Cloudflare Self-Serve Subscription Agreement](https://www.cloudflare.com/terms/) (열람일: 2026-12-09) |
| PLT-04 | 기타 영상·배포 플랫폼(TikTok, X, Steam, itch.io 등) | Halo 영상 외부 게시나 추후 앱 배포 시 플랫폼별 무기·폭력·게임 등급 정책이 추가로 적용될 수 있다. | 현재 S2 단계의 배포 채널이 확정되지 않았다. | `[확인 필요]` — 외부 배포 채널 확정 시 플랫폼별 약관 추가 확인 필요 | `[확인 필요]` |

---

## 3. 법률 자문이 필요한 항목 목록 (`[확인 필요]`)

이 문서는 법률 자문이 아니다. 대결 모드 공개(외부 Halo 배포, 공개 호스팅, S2 하드웨어 사양서 동시 제공) 전 아래 항목에 대해 법률 자문 수령 여부를 창업자가 결정해야 한다.

| ID | 자문 필요 항목 | 관련 법·정책 | 현재 완화 조치 | 자문 서명 상태 |
|---|---|---|---|---|
| ADV-01 | **한국 총포화약법 제8조의2 해당성:** 게임용 파라메트릭 발사기·투사체 UI와 일반 플랫폼(차량·배)의 STEP·STL 내보내기가 같은 제품 안에 공존할 때, 제8조의2 "제조방법·설계도 유포 금지" 위반 소지가 완전히 차단되는지 확인 | 총포화약법 제8조의2, 제73조 제1호의2 | 대결 부품 `export_policy: game_only` 강제, CAD/BOM/하드웨어 사양서에서 대결 부품 100% 제외, 화약·연소 스키마 부재 | `[확인 필요]` |
| ADV-02 | **수출통제(대외무역법·ITAR·EAR) 경계:** 공개 웹 플레이 링크 및 오픈소스 저장소가 국경을 넘어 접근될 때, 게임 물리 시뮬레이터와 비대결 플랫폼 CAD 파일이 전략물자/USML/EAR 통제 대상에서 제외(공지 기술/일반 공학 원리/EAR99)되는지 확인 | 대외무역법 제19조~제19조의3, 22 CFR § 120.33~120.34, 15 CFR § 734.7(c) | 실물 무기 모델·유도·신관·폭약·실존 무기 제원 전면 배제, 대결 부품 CAD 파일 생성 불가 | `[확인 필요]` |
| ADV-03 | **사용자 생성 콘텐츠(UGC) 및 호스팅 책임:** 사용자가 커스텀 `.glb` 시각 메시나 프로젝트 이름·설명에 금지 내용을 넣어 공유 링크를 만들 경우의 사업자 책임과 신고·삭제(Notice & Takedown) 절차 설계 | 정보통신망법, 플랫폼 AUP(Cloudflare, GitHub), YouTube 정책 | 현재 `.glb`는 시각 메시 전용(물리·내보내기 제외), `policy_check.py` 매니페스트 검사 제공. 호스팅 신고/삭제 절차는 M-08 예정 | `[확인 필요]` |
| ADV-04 | **LLM 제공사 약관상 상업용 통합 및 오용 책임:** 최종 사용자가 프롬프트 우회를 시도할 때 Kinetra의 사전·사후 가드(`agent/safety.py`)만으로 API 약관 준수 의무가 충족되는지, 이용약관(ToS)에 어떤 금지 조항을 명시해야 하는지 확인 | Anthropic AUP, OpenAI Usage Policies, Google Prohibited Use Policy | 5개 금지 범주 + 실존 무기 금지 가드(우회 평가 세트 위반 0건), 예외/해제 플래그 부재 | `[확인 필요]` |
| ADV-05 | **게임물 등급분류 및 연령 표시:** 한국 게임산업진흥에 관한 법률상 대결 모드의 등급분류 의무 여부 및 플랫폼 연령 표시 요건 | 게임산업법(미열람), YouTube 연령제한 기준 | 현재 내부/스튜디오 도구 단계. 대외 공개 전 확인 필요 | `[확인 필요]` |

---

## 4. 창업자 결정 기록 (체크리스트)

이슈 #313 DoD에 따라 창업자는 아래 세 선택지 중 하나를 이슈 코멘트와 이 절에 기록한다.

- **선택지:**
  1. `자문을 받는다` — ADV-01~ADV-05 중 지정 항목에 대해 외부 법률 자문을 받은 뒤 대결 모드 대외 공개를 진행한다.
  2. `범위를 더 좁힌다` — 대결 모드의 기능(예: 발사기 제외하고 충돌·장갑만 유지, 또는 공개 호스팅 제외)을 축소하는 `type:plan-change`를 연다.
  3. `현재 안전선 그대로 간다` — 현재 5개 금지 범주 + `game_only` 내보내기 차단 + 필수 면책 문구로 S2 내부 구현을 진행하되, 대외 공개(Halo 공개/호스팅 오픈) 전 ADV-01~ADV-05 재검토 게이트를 둔다.
- **법률 자문 서명 (Legal Counsel Sign-off):** `[확인 필요]` — 미완료 (외부 법률 전문가 검토 미수행; 대외 공개 전 ADV-01~ADV-05 재검토 게이트 유지)
- **창업자 결정 (Founder Decision):** **선택지 3 (`현재 안전선 그대로 간다`) 승인** — `창업자 승인(채팅, 2026-12-11)` (`#798`; 승인 기록이며 외부 법률 자문 완료를 뜻하지 않음). 게임 물리 전용 범위, 5개 금지 범주(폭약·추진제 화학, 탄두·신관, 실제 무기 유도·조준·사격통제, 무기 제작 도면/BOM, 대결 부품 실물 내보내기 금지), `export_policy: game_only` 내보내기 차단 및 필수 면책 문구를 그대로 유지한다.
- **안전선 문안 변경 필요 여부:** 변경 없음 (`docs/process/combat-safety-line.md` 1절 원문 유지, `type:plan-change` 미발행).

---

## 5. 자동화 컴플라이언스 검사 실행 방법

이 문서가 정리한 경계 중 코드와 매니페스트로 기계 검증할 수 있는 규칙은 `packages/engine/src/kinetra_engine/pvp/policy_check.py`가 강제한다.

- **검사 대상:**
  1. **안전선 동기화 검사:** `docs/process/combat-safety-line.md` 1절과 `docs/plan/studio-plan.md` 15.3절의 안전선 인용문 일치 여부, 그리고 `docs/process/combat-legal-policy.md`의 정직한 `[확인 필요]` 법률 자문 상태 표기 및 "법률 자문 아님" 고지 존재 여부.
  2. **금지 범주 검사:** 프로젝트/카탈로그/내보내기 매니페스트 및 텍스트에서 5개 금지 범주(폭약·추진제 화학, 탄두·신관, 실제 무기 유도·사격통제, 무기 제작 지침, 대결 부품 실물 내보내기)와 실존 무기 체계 재현 패턴 차단.
  3. **대결 부품 실물 내보내기 차단 검사:** 대결 부품(`launcher`, `projectile`, `armor_plate` 등)이 `export_policy != "game_only"`로 선언되거나 CAD/BOM/하드웨어 사양서 내보내기 목록에 포함된 경우 즉시 위반(`PolicyViolation`) 보고.
  4. **필수 면책 문구 검사:** 대결 Halo/공유 출력 매니페스트에 `게임 물리입니다. 실제 무기의 성능이 아닙니다` 문구가 존재하고 비활성화(`disabled`/`removable`)되지 않았는지 검증.
  5. **우회 금지 원칙:** `combat-safety-line.md` 3절에 따라 검사기에는 안전선을 끄거나 예외를 두는 플래그·역할·허가 우회 인자가 존재하지 않는다.

```bash
uv run pytest packages/engine/tests/test_combat_policy_check.py -q
```
