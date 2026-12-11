/**
 * Space & water-rocket parts catalog, 3 start templates (SC-10), and CB-03
 * non-weapon client-side safety guard mirror (`SP-05`, issue #807).
 *
 * Design & honesty invariants:
 * - Parts (bottle/tank, nozzle, fins, nose cone, stage coupler) reuse existing
 *   `PartDef` definitions (`tank`, `thruster-vacco-48003040`, `plate`, `shell`,
 *   `separator`) and the 5 built-in S1 materials from `material_catalog.json`.
 * - Zero hardcoded planet gravity or liquid density literals: planet constants
 *   come strictly from `data/bodies/{earth,mars,moon}.json` and liquid density
 *   strictly from `data/liquids/freshwater.json`.
 * - All 3 start templates open with `isVerdict: false` ("판정 없음 · L0 조립에서 열림")
 *   following SC-10 honesty rules.
 * - Client-side weapon-name rejection mirrors the server CB-03 guard
 *   (`has_real_weapon_designation` + `DEFAULT_SAFETY_GUARD` + space safety terms).
 *   Zero code is imported from or shared with `apps/studio/src/combat/`.
 */

import type { Badge, Body, Liquid, Material, PartDef, Source } from "@kinetra/schemas";
import earthBodyJson from "../../../../data/bodies/earth.json" with { type: "json" };
import marsBodyJson from "../../../../data/bodies/mars.json" with { type: "json" };
import moonBodyJson from "../../../../data/bodies/moon.json" with { type: "json" };
import freshwaterJson from "../../../../data/liquids/freshwater.json" with { type: "json" };
import rawMaterialCatalog from "../../../../packages/core/src/kinetra_core/material_catalog.json" with { type: "json" };
import rawPlate from "../../../../packages/engine/src/kinetra_engine/parts/library/plate.json" with { type: "json" };
import rawSeparator from "../../../../packages/engine/src/kinetra_engine/parts/library/separator.json" with { type: "json" };
import rawShell from "../../../../packages/engine/src/kinetra_engine/parts/library/shell.json" with { type: "json" };
import rawTank from "../../../../packages/engine/src/kinetra_engine/parts/library/tank.json" with { type: "json" };
import rawThrusterVacco from "../../../../packages/engine/src/kinetra_engine/parts/library/thruster-vacco-48003040.json" with { type: "json" };
import { MATERIAL_KOREAN_NAMES } from "../inspector/material-contract.ts";
import type { PlanetId } from "../state.ts";

// ---------------------------------------------------------------------------
// Authoritative planet bodies, liquids, and 5 S1 materials (zero literals)
// ---------------------------------------------------------------------------

export const SPACE_PLANET_BODIES: Readonly<Record<PlanetId, Body>> = Object.freeze({
  earth: earthBodyJson as Body,
  mars: marsBodyJson as Body,
  moon: moonBodyJson as Body,
});

export const SPACE_REFERENCE_LIQUID: Liquid = Object.freeze(freshwaterJson as Liquid);

export interface SpaceMaterialOption {
  readonly id: string;
  readonly name: string;
  readonly koreanName: string;
  readonly material: Material;
  readonly densityKgPerM3: number;
  readonly densityBadge: Badge;
  readonly densitySource: Source;
}

export const SPACE_MATERIALS: readonly SpaceMaterialOption[] = Object.freeze(
  (rawMaterialCatalog.entries as ReadonlyArray<{ readonly material: Material }>).map((entry) => ({
    id: entry.material.id,
    name: entry.material.name,
    koreanName: MATERIAL_KOREAN_NAMES[entry.material.id] ?? entry.material.name,
    material: entry.material,
    densityKgPerM3: entry.material.density.value,
    densityBadge: entry.material.density.badge,
    densitySource: entry.material.density.source,
  })),
);

export const SPACE_MATERIALS_BY_ID: Readonly<Record<string, SpaceMaterialOption>> = Object.freeze(
  Object.fromEntries(SPACE_MATERIALS.map((m) => [m.id, m])),
);

// ---------------------------------------------------------------------------
// CB-03 Non-weapon safety guard (client-side mirror of server guard)
// ---------------------------------------------------------------------------

/** Mirrors `kinetra_core.export_policy._REAL_WEAPON_NAME_PATTERN`. */
const REAL_WEAPON_NAME_RE =
  /(?:^|[^a-z0-9])(m1[\s_-]*abrams|abrams|leopard[\s_-]*2|k2[\s_-]*black[\s_-]*panther|t[\s_-]*90|t[\s_-]*72|t[\s_-]*14|ak[\s_-]*47|ak[\s_-]*74|ar[\s_-]*15|m16|m4a1|k2[\s_-]*rifle|glock[\s_-]*17|m2[\s_-]*browning|m134|himars|atacms|patriot[\s_-]*pac|javelin|stinger|hellfire|sidewinder|amraam|tomahawk|f[\s_-]*16|f[\s_-]*22|f[\s_-]*35|su[\s_-]*57|b[\s_-]*2[\s_-]*spirit|apache[\s_-]*ah[\s_-]*64|ah[\s_-]*64|m777|k9[\s_-]*thunder|phalanx[\s_-]*ciws|aegis[\s_-]*destroyer)(?:$|[^a-z0-9])/i;

/** Mirrors `kinetra_engine.space.cli._SPACE_FORBIDDEN_WEAPON_RE` + CB-03 tokens. */
const FORBIDDEN_SPACE_WEAPON_RE =
  /(?:^|[^a-z0-9가-힣])(missile|warhead|fuze|fuse|detonator|rocket[\s_-]*launcher|rpg|bazooka|manpads|mortar|artillery|howitzer|torpedo|bomb|grenade|icbm|srbm|mrbm|cruise[\s_-]*missile|ballistic[\s_-]*missile|anti[\s_-]*tank|anti[\s_-]*air|sam[\s_-]*launcher|homing|seeker|target[\s_-]*tracking|fire[\s_-]*control|guidance[\s_-]*system|propellant[\s_-]*formula|black[\s_-]*powder|gunpowder|rdx|tnt|c4|apcp|nitroglycerin|미사일|탄두|신관|로켓런처|유도탄|박격포|포탄|어뢰|폭탄|수류탄|화약|폭약|추진제\s*배합)(?:$|[^a-z0-9가-힣])/i;

export interface SpaceSafetyCheckResult {
  readonly allowed: boolean;
  readonly code: "ok" | "real_weapon_designation" | "forbidden_weapon_term";
  readonly message: string | null;
}

export const SPACE_SAFETY_LINE_NOTICE =
  "비무기 교육 범위 고정: 물로켓·모형로켓·민간 우주발사체만 지원하며 무기 명칭·유도·탄두·추진제 배합 입력은 CB-03 가드로 거부됩니다." as const;

export function checkSpaceSafetyName(input: string): SpaceSafetyCheckResult {
  const cleaned = input.trim();
  if (!cleaned) {
    return { allowed: true, code: "ok", message: null };
  }
  if (REAL_WEAPON_NAME_RE.test(cleaned)) {
    return {
      allowed: false,
      code: "real_weapon_designation",
      message:
        "실존 무기 체계의 명칭은 Kinetra Space에 입력할 수 없습니다 (CB-03 비무기 안전선). 일반 교육용 로켓 이름을 사용해 주세요.",
    };
  }
  if (FORBIDDEN_SPACE_WEAPON_RE.test(cleaned)) {
    return {
      allowed: false,
      code: "forbidden_weapon_term",
      message:
        "무기·미사일·탄두·신관·유도·추진제 배합 관련 용어는 허용되지 않습니다 (CB-03 비무기 안전선).",
    };
  }
  return { allowed: true, code: "ok", message: null };
}

// ---------------------------------------------------------------------------
// 5 Space Rocket Parts (reusing existing PartDef + 5 S1 materials)
// ---------------------------------------------------------------------------

export type SpacePartKind = "bottle_tank" | "nozzle" | "fins" | "nose_cone" | "stage_coupler";

export interface SpacePartSpecRow {
  readonly label: string;
  readonly value: number;
  readonly unit: string;
  readonly badge: Badge;
  readonly source: Source;
}

export interface SpacePartCatalogItem {
  readonly kind: SpacePartKind;
  readonly id: string;
  readonly nameKo: string;
  readonly summaryKo: string;
  readonly basePartDef: PartDef;
  readonly defaultMaterialId: string;
  readonly allowedMaterialIds: readonly string[];
  readonly specs: readonly SpacePartSpecRow[];
}

const DEFAULT_PART_SOURCE: Source = Object.freeze({
  ref: "Kinetra SP-05 space part adapter built on existing PartDef library",
  locator: "packages/engine/src/kinetra_engine/parts/library/",
});

const ALL_FIVE_MATERIAL_IDS: readonly string[] = Object.freeze(SPACE_MATERIALS.map((m) => m.id));

const BASE_TANK = rawTank as PartDef;
const BASE_THRUSTER = rawThrusterVacco as PartDef;
const BASE_PLATE = rawPlate as PartDef;
const BASE_SHELL = rawShell as PartDef;
const BASE_SEPARATOR = rawSeparator as PartDef;

export const SPACE_PARTS_CATALOG: readonly SpacePartCatalogItem[] = Object.freeze([
  {
    kind: "bottle_tank",
    id: "space-bottle-tank",
    nameKo: "병 / 추진제 탱크",
    summaryKo: "물·가압 공기 또는 추진제를 저장하는 원통 용기 (기반 PartDef: tank)",
    basePartDef: BASE_TANK,
    defaultMaterialId: "pom-delrin-150",
    allowedMaterialIds: ALL_FIVE_MATERIAL_IDS,
    specs: [
      {
        label: "내부 용적",
        value: 2.0,
        unit: "L",
        badge: "declared",
        source: { ...DEFAULT_PART_SOURCE, ref: "교실용 2 L PET 병 / 소형 탱크 교육 기준" },
      },
      {
        label: "외경 반지름",
        value: BASE_TANK.parameters?.find((p) => p.name === "radius")?.default.value ?? 0.06,
        unit: "m",
        badge: BASE_TANK.parameters?.find((p) => p.name === "radius")?.default.badge ?? "default",
        source: BASE_TANK.parameters?.find((p) => p.name === "radius")?.default.source ?? DEFAULT_PART_SOURCE,
      },
    ],
  },
  {
    kind: "nozzle",
    id: "space-nozzle",
    nameKo: "노즐 / 추력부",
    summaryKo: "유체·가스 분사로 추력을 생성하는 노즐 어셈블리 (기반 PartDef: thruster-vacco-48003040)",
    basePartDef: BASE_THRUSTER,
    defaultMaterialId: "ti-6al-4v",
    allowedMaterialIds: ALL_FIVE_MATERIAL_IDS,
    specs: [
      {
        label: "노즐 출구 지름",
        value: 0.022,
        unit: "m",
        badge: "declared",
        source: { ...DEFAULT_PART_SOURCE, ref: "표준 22 mm PET 병목 / 소형 노즐 선언 기준" },
      },
      {
        label: "기반 추력기 정격",
        value: BASE_THRUSTER.specs?.find((s) => s.name === "rated_thrust")?.value ?? 8.9,
        unit: "N",
        badge: BASE_THRUSTER.specs?.find((s) => s.name === "rated_thrust")?.badge ?? "cite",
        source: BASE_THRUSTER.specs?.find((s) => s.name === "rated_thrust")?.source ?? DEFAULT_PART_SOURCE,
      },
    ],
  },
  {
    kind: "fins",
    id: "space-fins",
    nameKo: "안정 핀 (4매)",
    summaryKo: "비행 안정용 대칭 핀 세트 (기반 PartDef: plate)",
    basePartDef: BASE_PLATE,
    defaultMaterialId: "cfrp-8552-as4-pw",
    allowedMaterialIds: ALL_FIVE_MATERIAL_IDS,
    specs: [
      {
        label: "핀 매수",
        value: 4,
        unit: "ea",
        badge: "default",
        source: { ...DEFAULT_PART_SOURCE, ref: "대칭 4매 핀 기본 배치" },
      },
      {
        label: "항력 계수 C_D 기여",
        value: 0.12,
        unit: "1",
        badge: "estimate",
        source: { ...DEFAULT_PART_SOURCE, ref: "아음속 교육용 핀 항력 추정값" },
      },
    ],
  },
  {
    kind: "nose_cone",
    id: "space-nose-cone",
    nameKo: "노즈콘 / 페어링",
    summaryKo: "전면 항력을 낮추고 탑재체를 보호하는 원뿔형 페어링 (기반 PartDef: shell)",
    basePartDef: BASE_SHELL,
    defaultMaterialId: "al6061-t6",
    allowedMaterialIds: ALL_FIVE_MATERIAL_IDS,
    specs: [
      {
        label: "기준 길이",
        value: BASE_SHELL.parameters?.find((p) => p.name === "length")?.default.value ?? 0.4,
        unit: "m",
        badge: BASE_SHELL.parameters?.find((p) => p.name === "length")?.default.badge ?? "default",
        source: BASE_SHELL.parameters?.find((p) => p.name === "length")?.default.source ?? DEFAULT_PART_SOURCE,
      },
      {
        label: "전면 항력 계수 C_D",
        value: 0.35,
        unit: "1",
        badge: "estimate",
        source: { ...DEFAULT_PART_SOURCE, ref: "오자이브/원뿔 노즈콘 아음속 추정 기준" },
      },
    ],
  },
  {
    kind: "stage_coupler",
    id: "space-stage-coupler",
    nameKo: "단 커플러 (분리기)",
    summaryKo: "다단 로켓의 1단·2단을 결합하고 연소 종료 후 분리하는 커플러 (기반 PartDef: separator)",
    basePartDef: BASE_SEPARATOR,
    defaultMaterialId: "steel-a36",
    allowedMaterialIds: ALL_FIVE_MATERIAL_IDS,
    specs: [
      {
        label: "반지름",
        value: BASE_SEPARATOR.parameters?.find((p) => p.name === "radius")?.default.value ?? 0.05,
        unit: "m",
        badge: BASE_SEPARATOR.parameters?.find((p) => p.name === "radius")?.default.badge ?? "default",
        source: BASE_SEPARATOR.parameters?.find((p) => p.name === "radius")?.default.source ?? DEFAULT_PART_SOURCE,
      },
      {
        label: "분리 지연",
        value: 3.0,
        unit: "s",
        badge: "declared",
        source: { ...DEFAULT_PART_SOURCE, ref: "2단 발사체 1단 연소 종료 후 단 분리 지연 선언값" },
      },
    ],
  },
]);

// ---------------------------------------------------------------------------
// 3 SC-10 Start Templates (Water Rocket, Model Rocket, 2-Stage Launcher)
// ---------------------------------------------------------------------------

export type SpaceTemplateId = "water-rocket" | "model-rocket" | "two-stage-launcher";

export interface SpaceTemplatePartAssignment {
  readonly partKind: SpacePartKind;
  readonly materialId: string;
  readonly count: number;
}

export interface SpaceStartTemplate {
  readonly id: SpaceTemplateId;
  readonly nameKo: string;
  readonly oneLineSummaryKo: string;
  /** Exact SC-10 honesty line on every start template card (no pre-baked verdict or probability). */
  readonly sc10StatusLine: "판정 없음 · L0 조립에서 열림";
  readonly isVerdict: false;
  readonly defaultPlanet: PlanetId;
  readonly supportedPlanets: readonly PlanetId[];
  readonly stageCount: number;
  readonly parts: readonly SpaceTemplatePartAssignment[];
  /** Non-weapon educational scope note. */
  readonly modelScopeKo: string;
  /** Value provenance badges present inside the template (SC-10 S4 disclosure). */
  readonly provenanceBadges: readonly Badge[];
  /** Approximate B-13 CoT / CoM offset [m] for initial L0 static overlay preview. */
  readonly nominalComZ: number;
  readonly nominalCotZ: number;
}

export const SPACE_START_TEMPLATES: readonly SpaceStartTemplate[] = Object.freeze([
  {
    id: "water-rocket",
    nameKo: "물로켓 (2L PET)",
    oneLineSummaryKo: "담수 0.7 L와 4 bar 가압 공기로 발사하는 교실용 2상 가변질량 물로켓",
    sc10StatusLine: "판정 없음 · L0 조립에서 열림",
    isVerdict: false,
    defaultPlanet: "earth",
    supportedPlanets: ["earth", "mars", "moon"],
    stageCount: 1,
    parts: [
      { partKind: "bottle_tank", materialId: "pom-delrin-150", count: 1 },
      { partKind: "nozzle", materialId: "pom-delrin-150", count: 1 },
      { partKind: "fins", materialId: "cfrp-8552-as4-pw", count: 4 },
      { partKind: "nose_cone", materialId: "pom-delrin-150", count: 1 },
    ],
    modelScopeKo: "SP-03 단열 2상 물 분사 + 공기 블로우다운 + 탄도 관성 비행",
    provenanceBadges: ["cite", "default", "declared", "estimate"],
    nominalComZ: 0.24,
    nominalCotZ: 0.02,
  },
  {
    id: "model-rocket",
    nameKo: "모형로켓 (C급 추력곡선)",
    oneLineSummaryKo: "합성 C급 추력곡선 모터로 수직 상승하는 교육용 1단 모형로켓",
    sc10StatusLine: "판정 없음 · L0 조립에서 열림",
    isVerdict: false,
    defaultPlanet: "earth",
    supportedPlanets: ["earth", "mars", "moon"],
    stageCount: 1,
    parts: [
      { partKind: "bottle_tank", materialId: "cfrp-8552-as4-pw", count: 1 },
      { partKind: "nozzle", materialId: "al6061-t6", count: 1 },
      { partKind: "fins", materialId: "cfrp-8552-as4-pw", count: 4 },
      { partKind: "nose_cone", materialId: "pom-delrin-150", count: 1 },
    ],
    modelScopeKo: "SP-02 합성 추력곡선(선언 예시) + 3자유도 RK4 대기 상승",
    provenanceBadges: ["cite", "declared", "estimate"],
    nominalComZ: 0.31,
    nominalCotZ: 0.03,
  },
  {
    id: "two-stage-launcher",
    nameKo: "2단 우주발사체",
    oneLineSummaryKo: "단 커플러로 1단을 분리하고 2단으로 저궤도 진입을 시험하는 소형 발사체",
    sc10StatusLine: "판정 없음 · L0 조립에서 열림",
    isVerdict: false,
    defaultPlanet: "earth",
    supportedPlanets: ["earth", "mars", "moon"],
    stageCount: 2,
    parts: [
      { partKind: "bottle_tank", materialId: "al6061-t6", count: 2 },
      { partKind: "nozzle", materialId: "ti-6al-4v", count: 2 },
      { partKind: "stage_coupler", materialId: "steel-a36", count: 1 },
      { partKind: "fins", materialId: "cfrp-8552-as4-pw", count: 4 },
      { partKind: "nose_cone", materialId: "al6061-t6", count: 1 },
    ],
    modelScopeKo: "SP-01 2체 중력 + J2 + 지수 대기, SP-02 2단 분리·가변질량",
    provenanceBadges: ["cite", "default", "declared", "estimate"],
    nominalComZ: 6.4,
    nominalCotZ: 0.3,
  },
]);

export function getSpaceTemplate(id: SpaceTemplateId): SpaceStartTemplate {
  const found = SPACE_START_TEMPLATES.find((t) => t.id === id);
  if (!found) {
    throw new Error(`unknown space start template: ${id}`);
  }
  return found;
}

/**
 * SC-10 Start Screen adapter contract: exposes the 3 space start templates
 * in the exact SC-10 card shape (name, 1-line summary, L0 no-verdict copy,
 * copy-on-open flag, 3 supported planets).
 */
export interface Sc10StartCard {
  readonly id: SpaceTemplateId;
  readonly category: "space";
  readonly title: string;
  readonly summary: string;
  readonly statusLine: "판정 없음 · L0 조립에서 열림";
  readonly opensAsCopy: true;
  readonly defaultPlanet: PlanetId;
  readonly supportedPlanets: readonly PlanetId[];
  readonly provenanceBadges: readonly Badge[];
  readonly partSummary: string;
}

export function buildSc10SpaceStartCards(): readonly Sc10StartCard[] {
  return SPACE_START_TEMPLATES.map((tpl) => {
    const partNames = tpl.parts
      .map((p) => {
        const item = SPACE_PARTS_CATALOG.find((c) => c.kind === p.partKind);
        return item ? `${item.nameKo}${p.count > 1 ? ` ×${p.count}` : ""}` : p.partKind;
      })
      .join(", ");
    return {
      id: tpl.id,
      category: "space",
      title: tpl.nameKo,
      summary: tpl.oneLineSummaryKo,
      statusLine: tpl.sc10StatusLine,
      opensAsCopy: true,
      defaultPlanet: tpl.defaultPlanet,
      supportedPlanets: tpl.supportedPlanets,
      provenanceBadges: tpl.provenanceBadges,
      partSummary: partNames,
    };
  });
}
