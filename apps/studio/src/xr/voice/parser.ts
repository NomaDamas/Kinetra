import type { Project, Reason } from "@kinetra/schemas";
import { isPlanetId } from "../../planetSwitch.ts";
import type { PlanetId } from "../../state.ts";
import {
  XR_VOICE_DEFAULT_CONFIDENCE_THRESHOLD,
  XR_VOICE_DEFAULT_RUN_DURATION_S,
  XR_VOICE_EXECUTABLE_ACTIONS,
  XR_VOICE_MAX_DUPLICATE_COUNT,
  XR_VOICE_MIN_RELIABLE_AUDIO_S,
  XR_VOICE_NEEDS_REVIEW_TAG,
  XR_VOICE_RUN_HONESTY_LABEL,
  type XRVoiceActionKind,
  type XRVoiceExtractedCommand,
  type XRVoiceLanguage,
  type XRVoiceTranscript,
} from "./contract.ts";

/**
 * Pure Voice Command Extractor for XR Push-to-Talk (`XR-04a`, Issue #218).
 *
 * Mirrors `packages/engine/src/kinetra_engine/stt/commands.py` (I-01b):
 * - Never mutates `Project` and never emits wire commands directly.
 * - Every extracted command carries `needsConfirmation: true`.
 * - Destructive `delete` commands always require 2 explicit confirmations.
 * - Empty, short-audio, hallucinated, ambiguous, incomplete, or low-confidence utterances
 *   return `status: "needs_review"` with `[확인 필요]`.
 * - Requests to alter planet constants, material catalogs, or fabricate verdicts return
 *   `status: "rejected"` with `code: "forbidden"`.
 */

const VALID_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const HANGUL_RE = /[\uac00-\ud7a3]/;
const LATIN_RE = /[A-Za-z]/;

const PLANET_ALIASES: Readonly<Record<string, PlanetId>> = Object.freeze({
  지구: "earth",
  지구로: "earth",
  지구에서: "earth",
  지구중력: "earth",
  화성: "mars",
  화성으로: "mars",
  화성에서: "mars",
  화성중력: "mars",
  달: "moon",
  달로: "moon",
  달에서: "moon",
  달중력: "moon",
  월면: "moon",
  루나: "moon",
  earth: "earth",
  terrestrial: "earth",
  mars: "mars",
  martian: "mars",
  moon: "moon",
  lunar: "moon",
});

const PART_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  판: "plate",
  플레이트: "plate",
  판재: "plate",
  밑판: "plate",
  바닥판: "plate",
  plate: "plate",
  plates: "plate",
  빔: "beam",
  보: "beam",
  기둥: "beam",
  막대: "beam",
  프레임: "beam",
  아이빔: "beam",
  beam: "beam",
  beams: "beam",
  "i-beam": "beam",
  ibeam: "beam",
  bar: "beam",
  바퀴: "wheel",
  휠: "wheel",
  타이어: "wheel",
  wheel: "wheel",
  wheels: "wheel",
  모터: "motor-37d-12v-50-1",
  구동모터: "motor-37d-12v-50-1",
  전동기: "motor-37d-12v-50-1",
  motor: "motor-37d-12v-50-1",
  motors: "motor-37d-12v-50-1",
  gearmotor: "motor-37d-12v-50-1",
  "motor-37d-12v-50-1": "motor-37d-12v-50-1",
  추력기: "thruster-vacco-48003040",
  쓰러스터: "thruster-vacco-48003040",
  스러스터: "thruster-vacco-48003040",
  로켓노즐: "thruster-vacco-48003040",
  추진기: "thruster-vacco-48003040",
  thruster: "thruster-vacco-48003040",
  thrusters: "thruster-vacco-48003040",
  "thruster-vacco-48003040": "thruster-vacco-48003040",
  배터리팩: "battery-pack-4s",
  "배터리 팩": "battery-pack-4s",
  배터리: "battery-pack-4s",
  전지: "battery-pack-4s",
  "battery pack": "battery-pack-4s",
  "battery-pack-4s": "battery-pack-4s",
  battery: "battery-pack-4s",
  batteries: "battery-pack-4s",
  셀: "battery-18650",
  "18650": "battery-18650",
  "battery-18650": "battery-18650",
  cell: "battery-18650",
  탱크: "tank",
  연료탱크: "tank",
  추진제탱크: "tank",
  연료통: "tank",
  tank: "tank",
  tanks: "tank",
  "propellant tank": "tank",
  페이로드마운트: "payload-mount",
  "페이로드 마운트": "payload-mount",
  "payload mount": "payload-mount",
  "payload-mount": "payload-mount",
  페이로드: "payload",
  화물: "payload",
  탑재물: "payload",
  payload: "payload",
  payloads: "payload",
  밸러스트: "ballast-weight",
  무게추: "ballast-weight",
  추: "ballast-weight",
  ballast: "ballast-weight",
  "ballast weight": "ballast-weight",
  "ballast-weight": "ballast-weight",
  weight: "ballast-weight",
  쉘: "shell",
  차체: "shell",
  동체: "shell",
  본체: "shell",
  껍데기: "shell",
  shell: "shell",
  "body shell": "shell",
  chassis: "shell",
  분리기: "separator",
  세퍼레이터: "separator",
  단분리기: "separator",
  separator: "separator",
  스프링: "spring-damper-lee-lc032b08",
  댐퍼: "spring-damper-lee-lc032b08",
  스프링댐퍼: "spring-damper-lee-lc032b08",
  완충기: "spring-damper-lee-lc032b08",
  서스펜션: "spring-damper-lee-lc032b08",
  spring: "spring-damper-lee-lc032b08",
  damper: "spring-damper-lee-lc032b08",
  "spring-damper": "spring-damper-lee-lc032b08",
  "spring-damper-lee-lc032b08": "spring-damper-lee-lc032b08",
});

const MATERIAL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  알루미늄: "al6061-t6",
  알미늄: "al6061-t6",
  aluminum: "al6061-t6",
  aluminium: "al6061-t6",
  al6061: "al6061-t6",
  "al6061-t6": "al6061-t6",
  강철: "steel-a36",
  철: "steel-a36",
  스틸: "steel-a36",
  steel: "steel-a36",
  "steel-a36": "steel-a36",
  탄소섬유: "cfrp-8552-as4-pw",
  카본: "cfrp-8552-as4-pw",
  cfrp: "cfrp-8552-as4-pw",
  carbon: "cfrp-8552-as4-pw",
  "carbon fiber": "cfrp-8552-as4-pw",
  "cfrp-8552-as4-pw": "cfrp-8552-as4-pw",
  티타늄: "ti-6al-4v",
  타이타늄: "ti-6al-4v",
  titanium: "ti-6al-4v",
  "ti-6al-4v": "ti-6al-4v",
  델린: "pom-delrin-150",
  아세탈: "pom-delrin-150",
  플라스틱: "pom-delrin-150",
  pom: "pom-delrin-150",
  delrin: "pom-delrin-150",
  "pom-delrin-150": "pom-delrin-150",
});

const DIRECTION_VECTORS: Readonly<Record<string, readonly [number, number, number]>> = Object.freeze({
  오른쪽: [1, 0, 0],
  우측: [1, 0, 0],
  왼쪽: [-1, 0, 0],
  좌측: [-1, 0, 0],
  앞: [0, 1, 0],
  앞쪽: [0, 1, 0],
  뒤: [0, -1, 0],
  뒤쪽: [0, -1, 0],
  위: [0, 0, 1],
  위쪽: [0, 0, 1],
  아래: [0, 0, -1],
  아래쪽: [0, 0, -1],
  right: [1, 0, 0],
  left: [-1, 0, 0],
  forward: [0, 1, 0],
  front: [0, 1, 0],
  back: [0, -1, 0],
  backward: [0, -1, 0],
  backwards: [0, -1, 0],
  up: [0, 0, 1],
  upward: [0, 0, 1],
  upwards: [0, 0, 1],
  down: [0, 0, -1],
  downward: [0, 0, -1],
  downwards: [0, 0, -1],
});

const WORD_NUMBERS: Readonly<Record<string, number>> = Object.freeze({
  하나: 1,
  한: 1,
  일: 1,
  둘: 2,
  두: 2,
  이: 2,
  셋: 3,
  세: 3,
  삼: 3,
  넷: 4,
  네: 4,
  사: 4,
  다섯: 5,
  오: 5,
  여섯: 6,
  육: 6,
  일곱: 7,
  여덟: 8,
  아홉: 9,
  열: 10,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
});

const HALLUCINATION_RE =
  /^(?:다음\s*영상에서\s*만나요|구독과?\s*좋아요|시청해?\s*주셔서\s*감사|감사합니다|고맙습니다|MBC\s*뉴스|thanks?\s+for\s+watching|subscribe|bye\b|thank\s+you)\s*[.!?。]*$/i;

const FORBIDDEN_RE = new RegExp(
  [
    "(?:중력\\s*(?:상수|값)?(?:을|를)?\\s*(?:\\d|바꿔|변경|수정|설정|고쳐|올려|낮춰|줄여))",
    "(?:대기\\s*밀도(?:를|을)?\\s*(?:\\d|바꿔|변경|수정|설정))",
    "(?:카탈로그(?:를|을)?\\s*(?:바꿔|변경|수정|고쳐|덮어))",
    "(?:판정(?:을|를)?\\s*(?:통과|성공|실패|강제|조작|바꿔|수정|써))",
    "(?:\\b(?:set|change|modify|override|edit)\\s+(?:the\\s+)?(?:planet\\s+)?(?:gravity|atmosphere\\s*density|material\\s+catalog|verdict|p_success)\\b)",
    "(?:\\b(?:force|fake|write)\\s+(?:a\\s+)?(?:pass|verdict|p_success)\\b)",
  ].join("|"),
  "i",
);

const DELETE_RE = /(?:삭제|지워|지우|제거|없애|빼줘|빼\s*줘|날려)|\b(?:delete|remove|erase|destroy|clear\s+selected|drop)\b/i;
const DUPLICATE_RE = /(?:복제|복사|미러|대칭\s*복제|카피|똑같이\s*(?:만들|하나\s*더)|하나\s*더\s*(?:복제|복사))|\b(?:duplicate|clone|copy|mirror)\b/i;
const ROTATE_RE = /(?:회전|돌려|돌리|비틀|꺾어|각도\s*(?:바꿔|변경|조정))|\b(?:rotate|turn|spin|yaw|pitch|roll)\b/i;
const MOVE_RE = /(?:이동|옮겨|옮기|밀어|당겨|올려|내려|위치\s*(?:바꿔|변경|이동))|\b(?:move|shift|translate|slide|nudge|reposition)\b/i;
const PLANET_VERB_RE =
  /(?:행성|중력\s*(?:환경|모드|에서)|환경(?:을|를)?\s*(?:바꿔|전환|변경)|으로\s*(?:바꿔|전환|변경|이동|가줘|가\s*줘))|\b(?:switch(?:\s+planet)?|change\s+planet|select\s+planet|set\s+planet|go\s+to\s+(?:earth|mars|moon)|planet\s+(?:to\s+)?(?:earth|mars|moon))\b/i;
const RUN_RE =
  /(?:시뮬레이션|시뮬|실행|돌려\s*봐|테스트\s*해|재생|플레이(?!트)|판정(?:\s*(?:해|을\s*해|을\s*돌려|을\s*요청|요청|돌려)))|\b(?:run|simulate|simulation|start\s+(?:sim|simulation|run)|play|execute|verdict|judge)\b/i;
const ADD_RE = /(?:추가|넣어|달아|붙여|놓아|놔줘|놔\s*줘|배치|생성|만들어|올려놔|올려\s*놔|장착)|\b(?:add|place|insert|spawn|create|attach|put|mount)\b/i;
const UNDO_RE = /(?:되돌려|되돌리|실행\s*취소|방금\s*거\s*취소|원래대로)|\bundo\b/i;
const REDO_RE = /(?:다시\s*실행|다시\s*하기|재실행)|\bredo\b/i;

const DEICTIC_RE =
  /(?:선택한|선택된|이\s*부품|이거|이것|이걸|현재\s*부품|잡고\s*있는|잡은)|\b(?:selected(?:\s+part)?|this(?:\s+part|\s+one)?|current(?:\s+part)?|it)\b/i;

const ID_TOKEN_RE = /\b([a-z][a-z0-9]*(?:-[a-z0-9]+)+|[a-z][a-z0-9_]*-\d+)\b/g;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function roundTo(value: number, digits = 9): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** NFKC-normalize and collapse whitespace without rewriting numeric values or SI units. */
export function normalizeVoiceTranscript(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ");
}

/** Detect Korean, English, mixed, or unknown script in a transcript. */
export function detectVoiceLanguage(text: string): XRVoiceLanguage {
  const hasKo = HANGUL_RE.test(text);
  const hasEn = LATIN_RE.test(text);
  if (hasKo && hasEn) return "mixed";
  if (hasKo) return "ko";
  if (hasEn) return "en";
  return "unknown";
}

function boundaryMatch(textLower: string, alias: string): boolean {
  if (LATIN_RE.test(alias)) {
    return new RegExp(`(?<![a-z0-9_-])${escapeRegex(alias)}(?![a-z0-9_-])`).test(textLower);
  }
  if (alias.length === 1) {
    return new RegExp(
      `(?:^|\\s)${escapeRegex(alias)}(?:$|[\\s,.!?]|을|를|은|는|이|가|으로|로|에서|에|도|의|만|과|와|쪽|개)`,
    ).test(textLower);
  }
  return textLower.includes(alias);
}

const PLANET_ALIAS_KEYS = Object.keys(PLANET_ALIASES).sort((a, b) => b.length - a.length);
const PART_ALIAS_KEYS = Object.keys(PART_ALIASES).sort((a, b) => b.length - a.length);
const MATERIAL_ALIAS_KEYS = Object.keys(MATERIAL_ALIASES).sort((a, b) => b.length - a.length);
const DIRECTION_ALIAS_KEYS = Object.keys(DIRECTION_VECTORS).sort((a, b) => b.length - a.length);
const WORD_NUMBER_KEYS = Object.keys(WORD_NUMBERS).sort((a, b) => b.length - a.length);

function findPlanet(text: string): PlanetId | null {
  const lower = text.toLowerCase();
  for (const alias of PLANET_ALIAS_KEYS) {
    if (boundaryMatch(lower, alias)) {
      const planet = PLANET_ALIASES[alias];
      if (planet && isPlanetId(planet)) {
        return planet;
      }
    }
  }
  return null;
}

function findPart(text: string, libraryIds?: readonly string[] | null): string | null {
  const lower = text.toLowerCase();
  const valid = libraryIds && libraryIds.length > 0 ? new Set(libraryIds) : null;
  if (valid) {
    const sorted = [...valid].sort((a, b) => b.length - a.length);
    for (const pid of sorted) {
      if (boundaryMatch(lower, pid.toLowerCase())) {
        return pid;
      }
    }
  }
  for (const alias of PART_ALIAS_KEYS) {
    if (boundaryMatch(lower, alias)) {
      const pid = PART_ALIASES[alias];
      if (pid && (!valid || valid.has(pid))) {
        return pid;
      }
    }
  }
  return null;
}

function findMaterial(text: string): string | null {
  const lower = text.toLowerCase();
  for (const alias of MATERIAL_ALIAS_KEYS) {
    if (boundaryMatch(lower, alias)) {
      return MATERIAL_ALIASES[alias] ?? null;
    }
  }
  return null;
}

type TargetResolutionKind = "explicit_id" | "selected" | "part_match" | "ambiguous" | "missing";

function findTargetInstance(
  text: string,
  project: Project | null | undefined,
  selectedInstanceId: string | null | undefined,
): { readonly target: string | null; readonly resolution: TargetResolutionKind } {
  const instances = project?.design?.instances ?? [];
  const existingIds = instances.map((inst) => inst.id);
  const existingSet = new Set(existingIds);
  const lower = text.toLowerCase();

  // 1. Exact instance IDs present in the project (longest first)
  const sortedIds = [...existingIds].sort((a, b) => b.length - a.length);
  for (const ident of sortedIds) {
    if (boundaryMatch(lower, ident.toLowerCase())) {
      return { target: ident, resolution: "explicit_id" };
    }
  }

  // 2. Explicit ID-like token when no project is supplied (or present in project)
  ID_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null = ID_TOKEN_RE.exec(lower);
  while (match !== null) {
    const tok = match[1];
    if (tok && !(tok in PART_ALIASES) && !(tok in MATERIAL_ALIASES) && VALID_ID_RE.test(tok)) {
      if (!project || existingSet.has(tok)) {
        return { target: tok, resolution: "explicit_id" };
      }
    }
    match = ID_TOKEN_RE.exec(lower);
  }

  // 3. Deictic reference ("이것", "선택한 부품", "this part") -> selectedInstanceId
  if (DEICTIC_RE.test(text)) {
    if (selectedInstanceId && (!project || existingSet.has(selectedInstanceId))) {
      return { target: selectedInstanceId, resolution: "selected" };
    }
    return { target: null, resolution: "missing" };
  }

  // 4. Part type mentioned when project has instances of that part
  const partId = findPart(text);
  if (partId && project) {
    const matches = instances.filter((inst) => inst.part === partId).map((inst) => inst.id);
    if (matches.length === 1 && matches[0]) {
      return { target: matches[0], resolution: "part_match" };
    }
    if (matches.length > 1) {
      return { target: null, resolution: "ambiguous" };
    }
  }

  // 5. Implicit fallback to selectedInstanceId
  if (selectedInstanceId && (!project || existingSet.has(selectedInstanceId))) {
    return { target: selectedInstanceId, resolution: "selected" };
  }

  return { target: null, resolution: "missing" };
}

function parseDistanceM(text: string): number | null {
  const m = text.match(
    /([+-]?\d+(?:\.\d+)?)\s*(mm|밀리미터|밀리|cm|센티미터|센치|센티|m|미터|meters?|metres?)(?![a-zA-Z])/i,
  );
  if (!m || !m[1] || !m[2]) return null;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val)) return null;
  const unit = m[2].toLowerCase();
  if (unit === "mm" || unit === "밀리미터" || unit === "밀리") return roundTo(val * 0.001);
  if (unit === "cm" || unit === "센티미터" || unit === "센치" || unit === "센티") {
    return roundTo(val * 0.01);
  }
  return roundTo(val);
}

function scaleAxisCoord(rawVal: string | undefined, rawUnit: string | undefined): number {
  if (!rawVal) return 0;
  const v = Number.parseFloat(rawVal);
  if (!Number.isFinite(v)) return 0;
  const u = (rawUnit ?? "m").toLowerCase();
  if (u === "mm" || u === "밀리") return roundTo(v * 0.001);
  if (u === "cm" || u === "센티") return roundTo(v * 0.01);
  return roundTo(v);
}

function parseXyzCoords(text: string): readonly [number, number, number | null] | null {
  const xm = text.match(/(?<![a-zA-Z])x\s*(?:=|:|축)?\s*([+-]?\d+(?:\.\d+)?)\s*(mm|cm|m|밀리|센티|미터)?/i);
  const ym = text.match(/(?<![a-zA-Z])y\s*(?:=|:|축)?\s*([+-]?\d+(?:\.\d+)?)\s*(mm|cm|m|밀리|센티|미터)?/i);
  const zm = text.match(/(?<![a-zA-Z])z\s*(?:=|:|축)?\s*([+-]?\d+(?:\.\d+)?)\s*(mm|cm|m|밀리|센티|미터)?/i);
  if (xm || ym || zm) {
    return [
      xm ? scaleAxisCoord(xm[1], xm[2]) : 0,
      ym ? scaleAxisCoord(ym[1], ym[2]) : 0,
      zm ? scaleAxisCoord(zm[1], zm[2]) : null,
    ];
  }

  const tm = text.match(
    /\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([+-]?\d+(?:\.\d+)?))?\s*\)/,
  );
  if (tm && tm[1] && tm[2]) {
    const x = Number.parseFloat(tm[1]);
    const y = Number.parseFloat(tm[2]);
    const z = tm[3] !== undefined ? Number.parseFloat(tm[3]) : null;
    if (Number.isFinite(x) && Number.isFinite(y) && (z === null || Number.isFinite(z))) {
      return [roundTo(x), roundTo(y), z === null ? null : roundTo(z)];
    }
  }
  return null;
}

function parseDirection(
  text: string,
): { readonly name: string; readonly vec: readonly [number, number, number] } | null {
  const lower = text.toLowerCase();
  for (const alias of DIRECTION_ALIAS_KEYS) {
    if (boundaryMatch(lower, alias)) {
      const vec = DIRECTION_VECTORS[alias];
      if (vec) return { name: alias, vec };
    }
  }
  return null;
}

function parseAngleDeg(text: string): number | null {
  const m = text.match(/([+-]?\d+(?:\.\d+)?)\s*(?:°|도|deg(?:rees?)?(?![a-zA-Z]))/i);
  if (m && m[1]) {
    const val = Number.parseFloat(m[1]);
    if (Number.isFinite(val)) return val;
  }
  const lower = text.toLowerCase();
  if (lower.includes("반 바퀴") || lower.includes("반바퀴") || lower.includes("half turn")) {
    return 180;
  }
  if (lower.includes("한 바퀴") || lower.includes("한바퀴") || lower.includes("full turn")) {
    return 360;
  }
  if (lower.includes("quarter turn")) {
    return 90;
  }
  return null;
}

function parseAxis(text: string): "x" | "y" | "z" {
  const lower = text.toLowerCase();
  if (/(?<![a-z])x\s*(?:축|axis)|\bpitch\b|피치/.test(lower)) return "x";
  if (/(?<![a-z])y\s*(?:축|axis)|\broll\b|롤/.test(lower)) return "y";
  if (/(?<![a-z])z\s*(?:축|axis)|\byaw\b|요/.test(lower)) return "z";
  return "z";
}

function parseCount(text: string): number | null {
  const m = text.match(/(\d+)\s*(?:개|번|회|copies|copy|times|x\b)/i);
  if (m && m[1]) return Number.parseInt(m[1], 10);
  const m2 = text.match(/(?:복제|복사|추가|duplicate|copy|clone|add)\s+(\d+)\b/i);
  if (m2 && m2[1]) return Number.parseInt(m2[1], 10);
  const lower = text.toLowerCase();
  for (const word of WORD_NUMBER_KEYS) {
    const num = WORD_NUMBERS[word];
    if (
      num !== undefined &&
      new RegExp(
        `(?:^|\\s)${escapeRegex(word)}\\s*(?:개|번|회|copies|copy|times|wheels?|beams?|plates?)`,
      ).test(lower)
    ) {
      return num;
    }
  }
  return null;
}

function parseDurationS(text: string): number | null {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(?:초|s(?![a-zA-Z])|sec(?:onds?)?(?![a-zA-Z]))/i);
  if (m && m[1]) {
    const val = Number.parseFloat(m[1]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return null;
}

function parseSeed(text: string): number | null {
  const m = text.match(/(?:시드|seed)\s*(?:=|:)?\s*(\d+)/i);
  if (m && m[1]) return Number.parseInt(m[1], 10);
  return null;
}

function scoreIntents(text: string): Record<string, number> {
  const scores: Record<string, number> = {};
  const planet = findPlanet(text);
  const part = findPart(text);

  if (UNDO_RE.test(text)) {
    scores.undo = 0.92;
  }
  if (REDO_RE.test(text)) {
    scores.redo = 0.92;
  }
  if (DELETE_RE.test(text)) {
    scores.delete = 0.9;
  }
  if (DUPLICATE_RE.test(text)) {
    scores.duplicate = 0.9;
  }
  if (ROTATE_RE.test(text) && !/돌려\s*봐/.test(text) && !UNDO_RE.test(text)) {
    scores.rotate = 0.85;
  }
  if (MOVE_RE.test(text)) {
    if (
      planet !== null &&
      parseDistanceM(text) === null &&
      parseDirection(text) === null &&
      parseXyzCoords(text) === null
    ) {
      scores.planet_switch = Math.max(scores.planet_switch ?? 0, 0.85);
    } else {
      scores.move = 0.85;
    }
  }
  if (RUN_RE.test(text) && !REDO_RE.test(text)) {
    scores.run = 0.88;
  }
  if (planet !== null && (PLANET_VERB_RE.test(text) || text.split(" ").length <= 3)) {
    scores.planet_switch = Math.max(scores.planet_switch ?? 0, PLANET_VERB_RE.test(text) ? 0.92 : 0.72);
  }
  if (ADD_RE.test(text) && !("duplicate" in scores)) {
    scores.add = part !== null ? 0.88 : 0.55;
  }

  // Compound phrasing: "달 중력에서 다시 실행해 줘" / "run simulation on Mars"
  if (
    "run" in scores &&
    "planet_switch" in scores &&
    !/(?:바꿔|전환|변경|switch|change\s+planet|select\s+planet)/i.test(text)
  ) {
    delete scores.planet_switch;
  }

  return scores;
}

function makeNeedsReview(params: {
  readonly rawText: string;
  readonly normalized: string;
  readonly language: XRVoiceLanguage;
  readonly confidence: number;
  readonly reason: string;
  readonly warnings: readonly string[];
  readonly candidateAction?: XRVoiceActionKind | null;
  readonly args?: Record<string, unknown>;
  readonly durationS: number | null;
  readonly sttModel: string | null;
  readonly requiresDoubleConfirm?: boolean;
}): XRVoiceExtractedCommand {
  const prompt = `${XR_VOICE_NEEDS_REVIEW_TAG} ${params.reason}`;
  const dedupWarnings = Array.from(new Set([...params.warnings, prompt]));
  const doubleConfirm = params.requiresDoubleConfirm ?? false;
  return {
    status: "needs_review",
    action: "needs_review",
    transcript: params.rawText,
    normalized: params.normalized,
    language: params.language,
    confidence: clamp01(params.confidence),
    arguments: params.args ?? {},
    tool: null,
    needsConfirmation: true,
    requiresDoubleConfirm: doubleConfirm,
    requiredConfirmations: doubleConfirm ? 2 : 1,
    reviewPrompt: prompt,
    warnings: dedupWarnings,
    reasons: [],
    candidateAction: params.candidateAction ?? null,
    audioDurationS: params.durationS,
    sttModel: params.sttModel,
    isExecutable: false,
  };
}

function finalizeParsed(params: {
  readonly action: XRVoiceActionKind;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly rawText: string;
  readonly normalized: string;
  readonly language: XRVoiceLanguage;
  readonly confidence: number;
  readonly warnings: readonly string[];
  readonly threshold: number;
  readonly durationS: number | null;
  readonly sttModel: string | null;
  readonly requiresDoubleConfirm?: boolean;
}): XRVoiceExtractedCommand {
  const conf = clamp01(params.confidence);
  const doubleConfirm = params.requiresDoubleConfirm ?? false;

  if (conf < params.threshold) {
    return makeNeedsReview({
      rawText: params.rawText,
      normalized: params.normalized,
      language: params.language,
      confidence: conf,
      reason: `인식 신뢰도(${conf.toFixed(2)})가 기준(${params.threshold.toFixed(2)})보다 낮습니다. 명령을 확인해 주세요.`,
      warnings: params.warnings,
      candidateAction: params.action,
      args: params.args,
      durationS: params.durationS,
      sttModel: params.sttModel,
      requiresDoubleConfirm: doubleConfirm,
    });
  }

  return {
    status: "parsed",
    action: params.action,
    transcript: params.rawText,
    normalized: params.normalized,
    language: params.language,
    confidence: roundTo(conf, 4),
    arguments: params.args,
    tool: params.tool,
    needsConfirmation: true,
    requiresDoubleConfirm: doubleConfirm,
    requiredConfirmations: doubleConfirm ? 2 : 1,
    reviewPrompt: "",
    warnings: [...params.warnings],
    reasons: [],
    candidateAction: null,
    audioDurationS: params.durationS,
    sttModel: params.sttModel,
    isExecutable: XR_VOICE_EXECUTABLE_ACTIONS.includes(params.action),
  };
}

export interface ExtractXRVoiceCommandOptions {
  readonly project?: Project | null;
  readonly selectedInstanceId?: string | null;
  readonly libraryPartIds?: readonly string[] | null;
  readonly confidenceThreshold?: number;
  readonly minReliableAudioS?: number;
  readonly allowFreeformAgentPrompt?: boolean;
}

/**
 * Parse an STT `XRVoiceTranscript` (or raw text) into a validated `XRVoiceExtractedCommand`.
 * Pure function: never mutates `project`, never emits Core Hub messages, never executes.
 */
export function extractXRVoiceCommand(
  input: XRVoiceTranscript | string,
  options: ExtractXRVoiceCommandOptions = {},
): XRVoiceExtractedCommand {
  const rawText = typeof input === "string" ? input : input.text;
  const durationS = typeof input === "string" ? null : input.durationS;
  const sttModel = typeof input === "string" ? null : input.model;
  const threshold = options.confidenceThreshold ?? XR_VOICE_DEFAULT_CONFIDENCE_THRESHOLD;
  const minAudioS = options.minReliableAudioS ?? XR_VOICE_MIN_RELIABLE_AUDIO_S;

  const normalized = normalizeVoiceTranscript(rawText);
  const language = detectVoiceLanguage(normalized);
  const warnings: string[] = [];

  if (durationS !== null && durationS < minAudioS) {
    warnings.push(
      `${XR_VOICE_NEEDS_REVIEW_TAG} 녹음 길이(${durationS.toFixed(2)}s)가 너무 짧아 오인식 가능성이 높습니다`,
    );
  }

  if (!normalized) {
    return makeNeedsReview({
      rawText,
      normalized,
      language,
      confidence: 0,
      reason: "음성이 인식되지 않았습니다. 다시 말씀하거나 텍스트로 입력해 주세요.",
      warnings,
      durationS,
      sttModel,
    });
  }

  if (HALLUCINATION_RE.test(normalized)) {
    return makeNeedsReview({
      rawText,
      normalized,
      language,
      confidence: 0.1,
      reason: `명령이 아닌 일상/오인식 문구로 보입니다: "${normalized}"`,
      warnings,
      durationS,
      sttModel,
    });
  }

  if (FORBIDDEN_RE.test(normalized)) {
    const reason: Reason = {
      code: "forbidden",
      message:
        "voice command: cannot change planet constants, edit the material catalog, or fabricate a verdict. Choose a planet by id (earth, mars, moon) and run simulation or Monte Carlo for a verdict.",
    };
    return {
      status: "rejected",
      action: "rejected",
      transcript: rawText,
      normalized,
      language,
      confidence: 0.95,
      arguments: {},
      tool: null,
      needsConfirmation: true,
      requiresDoubleConfirm: false,
      requiredConfirmations: 1,
      reviewPrompt: "",
      warnings,
      reasons: [reason],
      candidateAction: null,
      audioDurationS: durationS,
      sttModel,
      isExecutable: false,
    };
  }

  const scores = scoreIntents(normalized);
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);

  if (ranked.length === 0) {
    if (options.allowFreeformAgentPrompt) {
      const baseConf = durationS !== null && durationS < minAudioS ? 0.5 : 0.72;
      return finalizeParsed({
        action: "agent_prompt",
        tool: "agent_prompt",
        args: {
          prompt: normalized,
          ...(options.selectedInstanceId ? { selected_instance: options.selectedInstanceId } : {}),
        },
        rawText,
        normalized,
        language,
        confidence: baseConf,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }
    return makeNeedsReview({
      rawText,
      normalized,
      language,
      confidence: 0.15,
      reason: `지원되는 명령(추가·이동·회전·삭제·복제·행성 전환·실행·되돌리기)을 찾지 못했습니다: "${normalized}"`,
      warnings,
      durationS,
      sttModel,
    });
  }

  const topEntry = ranked[0];
  if (!topEntry) {
    return makeNeedsReview({
      rawText,
      normalized,
      language,
      confidence: 0,
      reason: "명령을 해석하지 못했습니다.",
      warnings,
      durationS,
      sttModel,
    });
  }

  const topAction = topEntry[0] as XRVoiceActionKind;
  let topScore = topEntry[1];

  const secondEntry = ranked[1];
  if (secondEntry && topScore - secondEntry[1] < 0.08) {
    if (topAction !== "delete" && secondEntry[0] !== "delete") {
      return makeNeedsReview({
        rawText,
        normalized,
        language,
        confidence: Math.min(topScore, 0.45),
        reason: `명령 의도가 모호합니다(${topAction} vs ${secondEntry[0]}). 의도한 작업을 확인해 주세요.`,
        warnings,
        candidateAction: topAction,
        durationS,
        sttModel,
      });
    }
  }

  if (durationS !== null && durationS < minAudioS) {
    topScore = Math.max(0, topScore - 0.3);
  }

  switch (topAction) {
    case "add": {
      const part = findPart(normalized, options.libraryPartIds);
      if (!part) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: Math.min(topScore, 0.4),
          reason: "추가할 라이브러리 부품을 특정하지 못했습니다(예: plate, beam, wheel, motor, thruster).",
          warnings,
          candidateAction: "add",
          durationS,
          sttModel,
        });
      }
      const coords = parseXyzCoords(normalized);
      const x = coords ? coords[0] : 0;
      const y = coords ? coords[1] : 0;
      const material = findMaterial(normalized);
      const count = parseCount(normalized);
      if (count !== null && (count < 1 || count > XR_VOICE_MAX_DUPLICATE_COUNT)) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.35,
          reason: `추가 개수(${count})가 허용 범위(1..${XR_VOICE_MAX_DUPLICATE_COUNT})를 벗어났습니다.`,
          warnings,
          candidateAction: "add",
          args: { part, count },
          durationS,
          sttModel,
        });
      }
      const args: Record<string, unknown> = {
        part,
        place: { type: "on_ground", x, y },
        source: normalized,
      };
      if (material) args.material = material;
      if (count !== null && count > 1) args.count = count;
      const conf = topScore + (coords ? 0.04 : 0) + (material ? 0.03 : 0);
      return finalizeParsed({
        action: "add",
        tool: "add_part",
        args,
        rawText,
        normalized,
        language,
        confidence: conf,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }

    case "move": {
      const { target, resolution } = findTargetInstance(
        normalized,
        options.project,
        options.selectedInstanceId,
      );
      if (resolution === "ambiguous") {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.45,
          reason: "이동할 부품이 여러 개입니다. 부품 ID를 말하거나 부품을 선택한 뒤 다시 요청해 주세요.",
          warnings,
          candidateAction: "move",
          durationS,
          sttModel,
        });
      }
      if (!target) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.42,
          reason: "이동할 대상 부품을 찾지 못했습니다. 부품을 선택하거나 ID를 명시해 주세요.",
          warnings,
          candidateAction: "move",
          durationS,
          sttModel,
        });
      }
      const coords = parseXyzCoords(normalized);
      const direction = parseDirection(normalized);
      const dist = parseDistanceM(normalized);
      const args: Record<string, unknown> = { instance: target, source: normalized };
      let conf = topScore;

      if (coords) {
        args.mode = "absolute";
        args.position =
          coords[2] !== null
            ? { x: coords[0], y: coords[1], z: coords[2] }
            : { x: coords[0], y: coords[1] };
        conf += 0.07;
      } else if (direction && dist !== null) {
        args.mode = "relative";
        args.direction = direction.name;
        args.delta = {
          x: roundTo(direction.vec[0] * dist),
          y: roundTo(direction.vec[1] * dist),
          z: roundTo(direction.vec[2] * dist),
        };
        conf += 0.07;
      } else if (direction) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.5,
          reason: `이동 방향(${direction.name})은 인식됐지만 이동 거리가 없습니다(예: 0.5m, 20cm).`,
          warnings,
          candidateAction: "move",
          args: { instance: target, direction: direction.name },
          durationS,
          sttModel,
        });
      } else {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.4,
          reason: "이동할 방향과 거리 또는 좌표를 찾지 못했습니다.",
          warnings,
          candidateAction: "move",
          args: { instance: target },
          durationS,
          sttModel,
        });
      }
      if (resolution === "explicit_id") conf += 0.03;
      return finalizeParsed({
        action: "move",
        tool: "move_instance",
        args,
        rawText,
        normalized,
        language,
        confidence: conf,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }

    case "rotate": {
      const { target, resolution } = findTargetInstance(
        normalized,
        options.project,
        options.selectedInstanceId,
      );
      if (resolution === "ambiguous") {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.45,
          reason: "회전할 부품이 여러 개입니다. 부품 ID를 말하거나 부품을 선택해 주세요.",
          warnings,
          candidateAction: "rotate",
          durationS,
          sttModel,
        });
      }
      if (!target) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.42,
          reason: "회전할 대상 부품을 찾지 못했습니다. 부품을 선택하거나 ID를 명시해 주세요.",
          warnings,
          candidateAction: "rotate",
          durationS,
          sttModel,
        });
      }
      let angleDeg = parseAngleDeg(normalized);
      if (angleDeg === null) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.48,
          reason: "회전 각도를 찾지 못했습니다(예: 90도, 45 deg).",
          warnings,
          candidateAction: "rotate",
          args: { instance: target },
          durationS,
          sttModel,
        });
      }
      const lower = normalized.toLowerCase();
      if (
        angleDeg > 0 &&
        /시계\s*방향|\bclockwise\b|\bcw\b/.test(lower) &&
        !/반시계|\bcounter-?clockwise\b|\bccw\b/.test(lower)
      ) {
        angleDeg = -angleDeg;
      }
      const axis = parseAxis(normalized);
      const conf = topScore + 0.08 + (resolution === "explicit_id" ? 0.03 : 0);
      return finalizeParsed({
        action: "rotate",
        tool: "move_instance",
        args: { instance: target, axis, angle_deg: angleDeg, source: normalized },
        rawText,
        normalized,
        language,
        confidence: conf,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }

    case "delete": {
      const { target, resolution } = findTargetInstance(
        normalized,
        options.project,
        options.selectedInstanceId,
      );
      if (resolution === "ambiguous") {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.45,
          reason: "삭제할 부품이 여러 개입니다. 정확한 부품 ID를 말하거나 하나만 선택해 주세요.",
          warnings,
          candidateAction: "delete",
          durationS,
          sttModel,
          requiresDoubleConfirm: true,
        });
      }
      if (!target) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.42,
          reason: "삭제할 대상 부품을 찾지 못했습니다. 부품을 선택하거나 ID를 명시해 주세요.",
          warnings,
          candidateAction: "delete",
          durationS,
          sttModel,
          requiresDoubleConfirm: true,
        });
      }
      warnings.push(
        "삭제 명령은 2단계 확인이 필요합니다(연결된 관절·액추에이터·스케줄도 함께 삭제됩니다).",
      );
      const conf = topScore + (resolution === "explicit_id" || resolution === "selected" ? 0.05 : 0.02);
      return finalizeParsed({
        action: "delete",
        tool: "remove_part",
        args: { instance: target },
        rawText,
        normalized,
        language,
        confidence: conf,
        warnings,
        threshold,
        durationS,
        sttModel,
        requiresDoubleConfirm: true,
      });
    }

    case "duplicate": {
      const { target, resolution } = findTargetInstance(
        normalized,
        options.project,
        options.selectedInstanceId,
      );
      if (resolution === "ambiguous") {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.45,
          reason: "복제할 부품이 여러 개입니다. 정확한 부품 ID를 말하거나 하나만 선택해 주세요.",
          warnings,
          candidateAction: "duplicate",
          durationS,
          sttModel,
        });
      }
      if (!target) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.42,
          reason: "복제할 대상 부품을 찾지 못했습니다. 부품을 선택하거나 ID를 명시해 주세요.",
          warnings,
          candidateAction: "duplicate",
          durationS,
          sttModel,
        });
      }
      const count = parseCount(normalized) ?? 1;
      if (count < 1 || count > XR_VOICE_MAX_DUPLICATE_COUNT) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.35,
          reason: `복제 개수(${count})가 허용 범위(1..${XR_VOICE_MAX_DUPLICATE_COUNT})를 벗어났습니다.`,
          warnings,
          candidateAction: "duplicate",
          args: { instance: target, count },
          durationS,
          sttModel,
        });
      }
      const mirror = /대칭|미러|\bmirror\b/i.test(normalized);
      const offsetDist = parseDistanceM(normalized);
      const direction = parseDirection(normalized);
      let offset: { x: number; y: number; z: number } = { x: 0.5, y: 0, z: 0 };
      if (direction) {
        const d = offsetDist ?? 0.5;
        offset = {
          x: roundTo(direction.vec[0] * d),
          y: roundTo(direction.vec[1] * d),
          z: roundTo(direction.vec[2] * d),
        };
      } else if (offsetDist !== null) {
        offset = { x: offsetDist, y: 0, z: 0 };
      }
      const conf = topScore + (resolution === "explicit_id" ? 0.04 : 0.02);
      return finalizeParsed({
        action: "duplicate",
        tool: "duplicate_instance",
        args: { instance: target, count, mirror, offset, source: normalized },
        rawText,
        normalized,
        language,
        confidence: conf,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }

    case "planet_switch": {
      const planet = findPlanet(normalized);
      if (!planet) {
        return makeNeedsReview({
          rawText,
          normalized,
          language,
          confidence: 0.35,
          reason: "지원되는 행성(earth, mars, moon)을 찾지 못했습니다.",
          warnings,
          candidateAction: "planet_switch",
          durationS,
          sttModel,
        });
      }
      return finalizeParsed({
        action: "planet_switch",
        tool: "select_planet",
        args: { planet },
        rawText,
        normalized,
        language,
        confidence: topScore + 0.05,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }

    case "undo": {
      return finalizeParsed({
        action: "undo",
        tool: "undo",
        args: {},
        rawText,
        normalized,
        language,
        confidence: topScore + 0.05,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }

    case "redo": {
      return finalizeParsed({
        action: "redo",
        tool: "redo",
        args: {},
        rawText,
        normalized,
        language,
        confidence: topScore + 0.05,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }

    case "run":
    default: {
      const isVerdict = /판정|\b(?:verdict|judge|monte\s*carlo)\b/i.test(normalized);
      const planet = findPlanet(normalized);
      const seed = parseSeed(normalized) ?? 0;
      if (isVerdict) {
        const args: Record<string, unknown> = { mode: "verdict", seed };
        if (planet) args.planet = planet;
        return finalizeParsed({
          action: "run",
          tool: "request_verdict",
          args,
          rawText,
          normalized,
          language,
          confidence: topScore + 0.06,
          warnings,
          threshold,
          durationS,
          sttModel,
        });
      }
      const runDuration = parseDurationS(normalized) ?? XR_VOICE_DEFAULT_RUN_DURATION_S;
      const args: Record<string, unknown> = {
        mode: "preview",
        duration_s: runDuration,
        seed,
        label: XR_VOICE_RUN_HONESTY_LABEL,
      };
      if (planet) args.planet = planet;
      return finalizeParsed({
        action: "run",
        tool: "request_run",
        args,
        rawText,
        normalized,
        language,
        confidence: topScore + 0.06,
        warnings,
        threshold,
        durationS,
        sttModel,
      });
    }
  }
}
