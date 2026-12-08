/**
 * Part library data model, built-in cited PartDef catalog, material/density metadata,
 * filtering/search/sorting helpers, and drag-and-drop viewport payload contract (`L-01a`, issue #179).
 *
 * Design & honesty contract:
 * - Screen brief: `design/briefs/sc-05.md` (SC-05 S1, S2, S4, S5, S6) & `design/exports/sc-05/`.
 * - V2 (imagination to reality): Every built-in `PartDef` comes verbatim from
 *   `packages/engine/src/kinetra_engine/parts/library/*.json`, and every built-in `Material`
 *   comes verbatim from `packages/core/src/kinetra_core/material_catalog.json`.
 * - V5 (clean provenance): Zero fabricated specifications or densities; every displayed value
 *   renders as `value · unit · ValueBadge` with its original `Source` (`ref`, `locator`, `url`,
 *   `license`, `declared_by`, `declared_at`). Built-in parametric geometry & 2D schematic icons
 *   carry explicit CC0-1.0 / repository provenance records without inventing external licenses.
 * - Zero hardcoded planet gravity or liquid density literals (`test_bodies.py`, `test_liquids.py`).
 */

import type {
  Badge,
  Material,
  MaterialCatalog,
  ParamDef,
  PartDef,
  PartRole,
  Source,
  SpecDef,
  Unit,
} from "@kinetra/schemas";
import rawMaterialCatalog from "../../../../packages/core/src/kinetra_core/material_catalog.json" with { type: "json" };
import rawBallastWeight from "../../../../packages/engine/src/kinetra_engine/parts/library/ballast-weight.json" with { type: "json" };
import rawBattery18650 from "../../../../packages/engine/src/kinetra_engine/parts/library/battery-18650.json" with { type: "json" };
import rawBatteryPack4s from "../../../../packages/engine/src/kinetra_engine/parts/library/battery-pack-4s.json" with { type: "json" };
import rawBeam from "../../../../packages/engine/src/kinetra_engine/parts/library/beam.json" with { type: "json" };
import rawMotor37d from "../../../../packages/engine/src/kinetra_engine/parts/library/motor-37d-12v-50-1.json" with { type: "json" };
import rawPayloadMount from "../../../../packages/engine/src/kinetra_engine/parts/library/payload-mount.json" with { type: "json" };
import rawPayload from "../../../../packages/engine/src/kinetra_engine/parts/library/payload.json" with { type: "json" };
import rawPlate from "../../../../packages/engine/src/kinetra_engine/parts/library/plate.json" with { type: "json" };
import rawSeparator from "../../../../packages/engine/src/kinetra_engine/parts/library/separator.json" with { type: "json" };
import rawShell from "../../../../packages/engine/src/kinetra_engine/parts/library/shell.json" with { type: "json" };
import rawSpringDamper from "../../../../packages/engine/src/kinetra_engine/parts/library/spring-damper-lee-lc032b08.json" with { type: "json" };
import rawTank from "../../../../packages/engine/src/kinetra_engine/parts/library/tank.json" with { type: "json" };
import rawThrusterVacco from "../../../../packages/engine/src/kinetra_engine/parts/library/thruster-vacco-48003040.json" with { type: "json" };
import rawWheel from "../../../../packages/engine/src/kinetra_engine/parts/library/wheel.json" with { type: "json" };
import type { LibraryPartPayload } from "../gizmo/placement.ts";
import { computePartBoundsAtOrientation } from "../gizmo/placement.ts";

// ---------------------------------------------------------------------------
// 1. Categories, badges, and display dictionaries (SC-05 S1/S4)
// ---------------------------------------------------------------------------

export const PART_CATEGORIES = [
  "structure",
  "drive",
  "joint",
  "thruster",
  "power",
  "payload",
] as const;

export type PartCategory = (typeof PART_CATEGORIES)[number];

export const PART_CATEGORY_LABELS: Readonly<Record<PartCategory, string>> = {
  structure: "구조",
  drive: "구동",
  joint: "결합",
  thruster: "추력",
  power: "전원",
  payload: "탑재",
};

/** Filterable badges in SC-05 S4 (`인용`, `사용자 선언`, `기본값`, `추정`). */
export const FILTERABLE_BADGES = ["cite", "declared", "default", "estimate"] as const;
export type FilterableBadge = (typeof FILTERABLE_BADGES)[number];

/** Canonical SC-05 source-first badge ordering (`인용 → 기본값 → 사용자 선언 → 시뮬 → 추정`). */
export const SOURCE_FIRST_BADGE_ORDER: Readonly<Record<Badge, number>> = {
  cite: 0,
  default: 1,
  declared: 2,
  sim: 3,
  estimate: 4,
};

export const BADGE_GROUP_LABELS: Readonly<Record<Badge, string>> = {
  cite: "인용",
  default: "기본값",
  declared: "사용자 선언",
  sim: "시뮬",
  estimate: "추정",
};

/**
 * Forbidden phrases from `design/briefs/design-system.md` section 9 & `sc-05.md` section 4.
 * Exposed for automated honesty checks in tests.
 */
export const FORBIDDEN_LIBRARY_PHRASES: readonly string[] = [
  "현실과 동일",
  "실제와 똑같이",
  "검증됨",
  "보장",
  "정확한 질량",
];

/** MIME type used for HTML5 drag-and-drop transfer to the 3D workbench viewport. */
export const PART_LIBRARY_DRAG_MIME = "application/x-kinetra-part-payload" as const;

// ---------------------------------------------------------------------------
// 2. Provenance & CC0 asset metadata
// ---------------------------------------------------------------------------

export interface AssetProvenanceRecord {
  /** SPDX license identifier (e.g. `"CC0-1.0"` for built-in procedural 2D schematics / parts). */
  readonly license: string;
  /** Short Korean attribution / origin summary displayed in expanded part details. */
  readonly attribution: string;
  /** Repository path or upstream reference backing the visual schematic / definition. */
  readonly ledgerRef: string;
}

/**
 * Default CC0-1.0 provenance for Kinetra's built-in parametric part definitions and 2D
 * orthographic schematic previews (`packages/engine/src/kinetra_engine/parts/library/*.json`).
 */
export const BUILTIN_CC0_PROVENANCE: AssetProvenanceRecord = Object.freeze({
  license: "CC0-1.0",
  attribution: "Kinetra 기본 부품 2D 개략도 · 파라메트릭 형상",
  ledgerRef: "packages/engine/src/kinetra_engine/parts/library/",
});

// ---------------------------------------------------------------------------
// 3. Value rows & library entry model
// ---------------------------------------------------------------------------

export interface PartValueRow {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly formattedValue: string;
  readonly unit: Unit;
  readonly displayUnit: string;
  readonly badge: Badge;
  readonly source: Source;
  readonly kind: "spec" | "parameter" | "material_density" | "dimension";
}

export interface PartMaterialOption {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly densityKgM3: number;
  readonly densityBadge: Badge;
  readonly densitySource: Source;
  readonly baseColorHex: string | null;
  readonly material: Material;
}

export interface PartLibraryEntry {
  readonly id: string;
  readonly partDef: PartDef;
  /** Korean UI display name (for Korean studio UX & search). */
  readonly displayName: string;
  /** Original English/catalog `PartDef.name` (also searchable). */
  readonly catalogName: string;
  readonly category: PartCategory;
  readonly categoryLabel: string;
  readonly role: PartRole | null;
  /** Representative value displayed in the collapsed row (`value · unit · badge`), or null if undefined. */
  readonly headlineValue: PartValueRow | null;
  /** Longest bounding-box side [m] derived from `PartDef.shape` default parameters, if shape exists. */
  readonly longestSideM: number | null;
  /** Badge backing the shape geometry (`PartDef.shape.badge`). */
  readonly shapeBadge: Badge | null;
  /** Explicit mass value if declared via `mass_parameter` or `specs[name=mass]`. */
  readonly massValue: PartValueRow | null;
  /** Whether this part requires an instance material (true when mass is not self-declared). */
  readonly usesMaterial: boolean;
  /** Default suggested material option from `material_catalog.json` when `usesMaterial` is true. */
  readonly defaultMaterial: PartMaterialOption | null;
  /** Additional non-duplicate specs & parameters shown in the expanded accordion panel. */
  readonly detailValues: readonly PartValueRow[];
  /** Primary citation/source summary shown in the expanded footer. */
  readonly primarySource: Source;
  /** Visual/definition provenance (CC0-1.0 for built-in schematics, or custom asset license). */
  readonly assetProvenance: AssetProvenanceRecord;
  /** Number of snap points defined on `PartDef`. */
  readonly snapPointCount: number;
  /** Search tokens (lowercase) combining Korean label, catalog name, ID, category, specs, and material. */
  readonly searchText: string;
}

export interface PartLibraryFilterState {
  readonly query: string;
  readonly categories: readonly PartCategory[];
  readonly badges: readonly FilterableBadge[];
}

export interface PartDropPayload {
  readonly libraryPayload: LibraryPartPayload;
  readonly displayName: string;
  readonly category: PartCategory;
  readonly assetProvenance: AssetProvenanceRecord;
}

// ---------------------------------------------------------------------------
// 4. Canonical built-in Material & PartDef catalogs (read verbatim from repo JSON)
// ---------------------------------------------------------------------------

const MATERIAL_SHORT_NAMES: Readonly<Record<string, string>> = {
  "al6061-t6": "알루미늄 6061-T6",
  "steel-a36": "구조강 A36",
  "cfrp-8552-as4-pw": "탄소복합재 CFRP",
  "ti-6al-4v": "티타늄 Ti-6Al-4V",
  "pom-delrin-150": "아세탈 POM",
};

const PARSED_MATERIAL_CATALOG = rawMaterialCatalog as unknown as MaterialCatalog;

export const BUILTIN_MATERIAL_CATALOG: readonly PartMaterialOption[] =
  PARSED_MATERIAL_CATALOG.entries.map((entry) => ({
    id: entry.material.id,
    name: entry.material.name,
    shortName: MATERIAL_SHORT_NAMES[entry.material.id] ?? entry.material.name,
    densityKgM3: entry.material.density.value,
    densityBadge: entry.material.density.badge,
    densitySource: entry.material.density.source,
    baseColorHex: entry.pbr?.base_color?.srgb ?? null,
    material: entry.material,
  }));

const MATERIAL_BY_ID: ReadonlyMap<string, PartMaterialOption> = new Map(
  BUILTIN_MATERIAL_CATALOG.map((m) => [m.id, m]),
);

export const BUILTIN_PART_DEFS: readonly PartDef[] = [
  rawThrusterVacco,
  rawMotor37d,
  rawBattery18650,
  rawBatteryPack4s,
  rawSpringDamper,
  rawWheel,
  rawBeam,
  rawPlate,
  rawShell,
  rawTank,
  rawPayload,
  rawPayloadMount,
  rawBallastWeight,
  rawSeparator,
] as unknown as readonly PartDef[];

// ---------------------------------------------------------------------------
// 5. Korean display labels & category / default-material mapping
// ---------------------------------------------------------------------------

const PART_KO_NAMES: Readonly<Record<string, string>> = {
  "thruster-vacco-48003040": "냉가스 추력기 (VACCO 2 lbf)",
  "motor-37d-12v-50-1": "기어모터 37D 12 V (50:1)",
  "battery-18650": "리튬이온 셀 18650",
  "battery-pack-4s": "배터리 팩 4S1P",
  "spring-damper-lee-lc032b08": "스프링-댐퍼 (Lee LC 032B)",
  wheel: "바퀴",
  beam: "I-빔",
  plate: "테두리 판",
  shell: "차체 쉘",
  tank: "추진제 탱크",
  payload: "탑재체",
  "payload-mount": "탑재체 받침",
  "ballast-weight": "밸러스트 추",
  separator: "분리기",
};

const SPEC_KO_LABELS: Readonly<Record<string, string>> = {
  rated_thrust: "최대 추력",
  propellant_flow: "추진제 유량",
  mass: "질량",
  opening_response: "열림 응답",
  closing_response: "닫힘 응답",
  rated_voltage: "정격 전압",
  no_load_speed: "무부하 속도",
  no_load_current: "무부하 전류",
  stall_torque: "정지 토크",
  stall_current: "정지 전류",
  continuous_torque_limit: "연속 토크 한계",
  gear_ratio: "기어비",
  energy_capacity: "에너지 용량",
  nominal_voltage: "공칭 전압",
  tread_friction_static: "정지 마찰계수",
  tread_friction_kinetic: "운동 마찰계수",
  free_length: "자유 길이",
  solid_height: "밀착 높이",
  outside_diameter: "바깥 지름",
  wire_diameter: "선 지름",
  active_coils: "유효 권수",
  total_coils: "전체 권수",
  load_at_solid_height: "밀착 하중",
  stiffness: "강성",
  damping: "감쇠",
  separation_impulse: "분리 충격량",
  length: "길이",
  width: "너비",
  height: "높이",
  thickness: "두께",
  flange_width: "플랜지 너비",
  diameter: "지름",
  radius: "반지름",
  wall_height: "벽 높이",
  initial_charge: "초기 충전율",
  initial_fill: "초기 충전량",
  propellant_density: "추진제 밀도",
};

const UNIT_DISPLAY_LABELS: Readonly<Record<Unit, string>> = {
  "1": "–",
  m: "m",
  "m^2": "m²",
  "m^3": "m³",
  kg: "kg",
  "kg/s": "kg/s",
  s: "s",
  rad: "rad",
  "m/s": "m/s",
  "m/s^2": "m/s²",
  "rad/s": "rad/s",
  N: "N",
  "N*s": "N·s",
  "N*m": "N·m",
  "N/m": "N/m",
  "N*s/m": "N·s/m",
  "N*m/rad": "N·m/rad",
  Pa: "Pa",
  "Pa*s": "Pa·s",
  K: "K",
  "kg/m^3": "kg/m³",
  "kg*m^2": "kg·m²",
  J: "J",
  W: "W",
  "W/m^2": "W/m²",
  V: "V",
  A: "A",
};

/** Default material ID suggestion for parametric parts whose mass is computed from volume × density. */
const DEFAULT_MATERIAL_ID_BY_PART: Readonly<Record<string, string>> = {
  beam: "al6061-t6",
  plate: "al6061-t6",
  shell: "al6061-t6",
  "payload-mount": "al6061-t6",
  wheel: "pom-delrin-150",
  tank: "al6061-t6",
};

export function inferPartCategory(part: PartDef): PartCategory {
  switch (part.role) {
    case "thruster":
      return "thruster";
    case "motor":
    case "wheel":
      return "drive";
    case "battery":
    case "tank":
      return "power";
    case "spring_damper":
      return "joint";
    case "separator":
      return "payload";
    default:
      break;
  }
  if (
    part.id === "payload" ||
    part.id === "payload-mount" ||
    part.id === "ballast-weight" ||
    part.id.includes("payload")
  ) {
    return "payload";
  }
  return "structure";
}

export function formatUnit(unit: Unit): string {
  return UNIT_DISPLAY_LABELS[unit] ?? unit;
}

/**
 * Format a numeric value cleanly without fabricating precision or misleading rounding
 * (`design-system.md` 3.4: preserve exact significant digits, trim trailing floating noise).
 */
export function formatLibraryNumber(value: number): string {
  if (!Number.isFinite(value)) return "–";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 10000) {
    return Number(value.toPrecision(5)).toString();
  }
  if (abs >= 100) {
    return Number(value.toFixed(1)).toString();
  }
  if (abs >= 1) {
    return Number(value.toFixed(3)).toString();
  }
  if (abs >= 0.001) {
    return Number(value.toFixed(4)).toString();
  }
  return Number(value.toPrecision(3)).toString();
}

function makeSpecValueRow(spec: SpecDef): PartValueRow {
  return {
    id: `spec:${spec.name}`,
    label: SPEC_KO_LABELS[spec.name] ?? spec.name,
    value: spec.value,
    formattedValue: formatLibraryNumber(spec.value),
    unit: spec.unit,
    displayUnit: formatUnit(spec.unit),
    badge: spec.badge,
    source: spec.source,
    kind: "spec",
  };
}

function makeParamValueRow(param: ParamDef): PartValueRow {
  return {
    id: `param:${param.name}`,
    label: SPEC_KO_LABELS[param.name] ?? param.name,
    value: param.default.value,
    formattedValue: formatLibraryNumber(param.default.value),
    unit: param.unit,
    displayUnit: formatUnit(param.unit),
    badge: param.default.badge,
    source: param.default.source,
    kind: "parameter",
  };
}

function makeMaterialDensityRow(mat: PartMaterialOption): PartValueRow {
  return {
    id: `material:${mat.id}:density`,
    label: `밀도 (${mat.shortName})`,
    value: mat.densityKgM3,
    formattedValue: formatLibraryNumber(mat.densityKgM3),
    unit: "kg/m^3",
    displayUnit: formatUnit("kg/m^3"),
    badge: mat.densityBadge,
    source: mat.densitySource,
    kind: "material_density",
  };
}

function selectMassValue(part: PartDef): PartValueRow | null {
  if (part.mass_parameter) {
    const param = (part.parameters ?? []).find((p) => p.name === part.mass_parameter);
    if (param) return makeParamValueRow(param);
  }
  const massSpec = (part.specs ?? []).find((s) => s.name === "mass");
  if (massSpec) return makeSpecValueRow(massSpec);
  return null;
}

/**
 * Select the single headline value shown in a collapsed row (SC-05 S1 rule:
 * prefer the most salient cited spec such as rated_thrust / stall_torque / nominal_voltage /
 * tread_friction_kinetic / stiffness; fall back to declared mass or representative length).
 */
function selectHeadlineValue(part: PartDef, massValue: PartValueRow | null): PartValueRow | null {
  const specs = part.specs ?? [];
  const prioritySpecNames = [
    "rated_thrust",
    "stall_torque",
    "nominal_voltage",
    "energy_capacity",
    "tread_friction_static",
    "free_length",
    "mass",
  ];
  for (const name of prioritySpecNames) {
    const found = specs.find((s) => s.name === name);
    if (found) return makeSpecValueRow(found);
  }

  // Spring-damper's cited stiffness parameter is its defining spec
  const citedParam = (part.parameters ?? []).find((p) => p.default.badge === "cite");
  if (citedParam) return makeParamValueRow(citedParam);

  if (massValue) return massValue;

  if (specs.length > 0) return makeSpecValueRow(specs[0]!);

  const params = part.parameters ?? [];
  const lengthParam = params.find((p) => p.unit === "m");
  if (lengthParam) return makeParamValueRow(lengthParam);
  if (params.length > 0) return makeParamValueRow(params[0]!);

  return null;
}

function resolvePrimarySource(
  part: PartDef,
  headlineValue: PartValueRow | null,
  defaultMaterial: PartMaterialOption | null,
): Source {
  if (headlineValue) return headlineValue.source;
  if (part.shape) return part.shape.source;
  const firstSpec = part.specs?.[0];
  if (firstSpec) return firstSpec.source;
  const firstParam = part.parameters?.[0];
  if (firstParam) return firstParam.default.source;
  if (defaultMaterial) return defaultMaterial.densitySource;
  return { ref: `Kinetra PartDef: ${part.id}` };
}

export interface BuildPartLibraryEntryOptions {
  readonly materials?: readonly PartMaterialOption[];
  readonly defaultMaterialId?: string | null;
  readonly displayName?: string;
  readonly category?: PartCategory;
  readonly assetProvenance?: AssetProvenanceRecord;
}

/**
 * Build an immutable `PartLibraryEntry` from any valid `PartDef`.
 * Preserves all schema provenance verbatim and never fabricates physical numbers.
 */
export function buildPartLibraryEntry(
  partDef: PartDef,
  options: BuildPartLibraryEntryOptions = {},
): PartLibraryEntry {
  const category = options.category ?? inferPartCategory(partDef);
  const categoryLabel = PART_CATEGORY_LABELS[category];
  const displayName = options.displayName ?? PART_KO_NAMES[partDef.id] ?? partDef.name;
  const massValue = selectMassValue(partDef);
  const usesMaterial = partDef.mass_parameter == null && massValue === null;

  const matLookup = options.materials
    ? new Map(options.materials.map((m) => [m.id, m]))
    : MATERIAL_BY_ID;
  const defaultMatId =
    options.defaultMaterialId !== undefined
      ? options.defaultMaterialId
      : (DEFAULT_MATERIAL_ID_BY_PART[partDef.id] ?? (usesMaterial ? "al6061-t6" : null));
  const defaultMaterial =
    usesMaterial && defaultMatId ? (matLookup.get(defaultMatId) ?? null) : null;

  const headlineValue = selectHeadlineValue(partDef, massValue);

  // Compute longest bounding-box extent [m] from PartDef.shape default parameters (when shape exists)
  let longestSideM: number | null = null;
  if (partDef.shape && partDef.shape.components.length > 0) {
    const bounds = computePartBoundsAtOrientation(partDef);
    const sx = bounds.max.x - bounds.min.x;
    const sy = bounds.max.y - bounds.min.y;
    const sz = bounds.max.z - bounds.min.z;
    const maxDim = Math.max(sx, sy, sz);
    if (Number.isFinite(maxDim) && maxDim > 0) {
      longestSideM = maxDim;
    }
  }

  // Detail rows: show complementary specs, parameters, and material density without repeating headlineValue
  const detailValues: PartValueRow[] = [];
  const seenIds = new Set<string>(headlineValue ? [headlineValue.id] : []);

  if (massValue && !seenIds.has(massValue.id)) {
    detailValues.push(massValue);
    seenIds.add(massValue.id);
  }
  for (const spec of partDef.specs ?? []) {
    const row = makeSpecValueRow(spec);
    if (!seenIds.has(row.id)) {
      detailValues.push(row);
      seenIds.add(row.id);
    }
  }
  for (const param of partDef.parameters ?? []) {
    const row = makeParamValueRow(param);
    if (!seenIds.has(row.id)) {
      detailValues.push(row);
      seenIds.add(row.id);
    }
  }
  if (defaultMaterial) {
    const densityRow = makeMaterialDensityRow(defaultMaterial);
    if (!seenIds.has(densityRow.id)) {
      detailValues.push(densityRow);
      seenIds.add(densityRow.id);
    }
  }

  const primarySource = resolvePrimarySource(partDef, headlineValue, defaultMaterial);
  const assetProvenance = options.assetProvenance ?? BUILTIN_CC0_PROVENANCE;

  const searchParts = [
    partDef.id,
    partDef.name,
    displayName,
    category,
    categoryLabel,
    partDef.role ?? "",
    headlineValue?.label ?? "",
    defaultMaterial?.id ?? "",
    defaultMaterial?.name ?? "",
    defaultMaterial?.shortName ?? "",
    primarySource.ref,
    assetProvenance.license,
    ...detailValues.map((d) => d.label),
  ];

  return {
    id: partDef.id,
    partDef,
    displayName,
    catalogName: partDef.name,
    category,
    categoryLabel,
    role: partDef.role ?? null,
    headlineValue,
    longestSideM,
    shapeBadge: partDef.shape?.badge ?? null,
    massValue,
    usesMaterial,
    defaultMaterial,
    detailValues,
    primarySource,
    assetProvenance,
    snapPointCount: partDef.snap_points?.length ?? 0,
    searchText: searchParts.join(" ").toLowerCase(),
  };
}

/** Built-in cited/default part library entries built directly from engine library JSON files. */
export const BUILTIN_PART_LIBRARY_ENTRIES: readonly PartLibraryEntry[] = BUILTIN_PART_DEFS.map(
  (partDef) => buildPartLibraryEntry(partDef),
);

// ---------------------------------------------------------------------------
// 6. Filtering, searching, and SC-05 source-first grouping/sorting
// ---------------------------------------------------------------------------

/**
 * Check whether an entry matches a badge filter (either its headline value badge or its
 * default material density badge when filtering by `cite`).
 * SC-05 S4 rule: an entry without a headline value/badge does not match badge filters.
 */
export function entryMatchesBadgeFilter(
  entry: PartLibraryEntry,
  badges: readonly FilterableBadge[],
): boolean {
  if (badges.length === 0) return true;
  if (!entry.headlineValue) return false;
  return badges.includes(entry.headlineValue.badge as FilterableBadge);
}

/**
 * Filter and sort library entries according to SC-05 S1/S4/S6 rules:
 * - Categories: OR within categories
 * - Badges: OR within badges (entries without a headline value are excluded when a badge filter is active)
 * - Query: case-insensitive substring match against Korean name, catalog name, ID, category, specs, material, source
 * - Ordering: `인용 → 기본값 → 사용자 선언 → 시뮬 → 추정`, then category order, then Korean display name;
 *   entries with no headline value (`정의 없음`) always trail at the end.
 */
export function filterAndSortPartEntries(
  entries: readonly PartLibraryEntry[],
  filter: PartLibraryFilterState,
): readonly PartLibraryEntry[] {
  const q = filter.query.trim().toLowerCase();
  const filtered = entries.filter((entry) => {
    if (filter.categories.length > 0 && !filter.categories.includes(entry.category)) {
      return false;
    }
    if (!entryMatchesBadgeFilter(entry, filter.badges)) {
      return false;
    }
    if (q.length > 0 && !entry.searchText.includes(q)) {
      return false;
    }
    return true;
  });

  const catIndex = (c: PartCategory): number => PART_CATEGORIES.indexOf(c);

  return [...filtered].sort((a, b) => {
    const aHasVal = a.headlineValue !== null;
    const bHasVal = b.headlineValue !== null;
    if (aHasVal !== bHasVal) return aHasVal ? -1 : 1;

    if (a.headlineValue && b.headlineValue) {
      const aRank = SOURCE_FIRST_BADGE_ORDER[a.headlineValue.badge] ?? 99;
      const bRank = SOURCE_FIRST_BADGE_ORDER[b.headlineValue.badge] ?? 99;
      if (aRank !== bRank) return aRank - bRank;
    }

    const catDiff = catIndex(a.category) - catIndex(b.category);
    if (catDiff !== 0) return catDiff;

    return a.displayName.localeCompare(b.displayName, "ko");
  });
}

export interface PartEntryGroup {
  readonly key: string;
  readonly label: string;
  readonly badge: Badge | null;
  readonly entries: readonly PartLibraryEntry[];
}

/** Group sorted entries by their headline provenance badge (SC-05 S1 source-first headers). */
export function groupPartEntriesByBadge(
  entries: readonly PartLibraryEntry[],
): readonly PartEntryGroup[] {
  const groups: PartEntryGroup[] = [];
  let current: { key: string; label: string; badge: Badge | null; entries: PartLibraryEntry[] } | null =
    null;

  for (const entry of entries) {
    const badge = entry.headlineValue?.badge ?? null;
    const key = badge ?? "undefined";
    const label = badge ? BADGE_GROUP_LABELS[badge] : "정의 없음";
    if (!current || current.key !== key) {
      current = { key, label, badge, entries: [entry] };
      groups.push(current);
    } else {
      current.entries.push(entry);
    }
  }
  return groups;
}

// ---------------------------------------------------------------------------
// 7. Drag-and-drop payload construction & serialization (`B-05b` integration)
// ---------------------------------------------------------------------------

/**
 * Create a `LibraryPartPayload` ready for `beginLibraryPlacement` / `WorkbenchViewport` drop.
 * Includes the complete `PartDef` and selected/default material ID (null for self-mass parts).
 */
export function buildPartDropPayload(
  entry: PartLibraryEntry,
  selectedMaterialId?: string | null,
): PartDropPayload {
  const material = entry.usesMaterial
    ? (selectedMaterialId ?? entry.defaultMaterial?.id ?? null)
    : null;

  return {
    libraryPayload: {
      partId: entry.partDef.id,
      partName: entry.displayName,
      partDef: entry.partDef,
      material,
    },
    displayName: entry.displayName,
    category: entry.category,
    assetProvenance: entry.assetProvenance,
  };
}

export function serializePartDropPayload(payload: PartDropPayload): string {
  return JSON.stringify(payload);
}

export function parsePartDropPayload(raw: string): PartDropPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PartDropPayload>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !parsed.libraryPayload ||
      typeof parsed.libraryPayload.partId !== "string" ||
      parsed.libraryPayload.partId.length === 0
    ) {
      return null;
    }
    return parsed as PartDropPayload;
  } catch {
    return null;
  }
}

/**
 * Resolve `PartMaterialOption` by ID from the provided catalog (defaults to `BUILTIN_MATERIAL_CATALOG`).
 */
export function findMaterialOption(
  materialId: string | null | undefined,
  materials: readonly PartMaterialOption[] = BUILTIN_MATERIAL_CATALOG,
): PartMaterialOption | null {
  if (!materialId) return null;
  return materials.find((m) => m.id === materialId) ?? null;
}
