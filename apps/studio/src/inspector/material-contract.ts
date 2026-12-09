/**
 * Material inspector domain contract, catalog loader, PBR mapping preview, and command builders
 * (`B-06b`, issue #116; approved design `SC-02`).
 *
 * Core invariants (V1, V5, `docs/architecture/materials.md`, `client-adapter.md` D4):
 * - Built-in materials & PBR slots are loaded verbatim from
 *   `packages/core/src/kinetra_core/material_catalog.json` (zero fabricated or hardcoded material
 *   numbers in code; zero MatWeb figures or URLs).
 * - Every material physical property (`density`, `yield_strength`, `elastic_modulus`, `friction`)
 *   and every PBR slot (`base_color`, `metallic`, `roughness`, `reflectance`) preserves its V5
 *   `Badge` and `Source` (`ref`, `locator`, `url`, `license`, `declared_by`, `declared_at`).
 * - Strength basis caveats (`TYPICAL` vs. `specified MINIMUM`, and CFRP having no yield point —
 *   tensile strength at fracture) are explicitly surfaced per `docs/architecture/materials.md`.
 * - Friction caveats (dry room-temperature kinetic Coulomb vs. steel; three distinct test rigs;
 *   never ranked across materials) are explicitly surfaced.
 * - Client-side PBR mapping follows `packages/core/src/kinetra_core/pbr.py` verbatim:
 *   - `base_color` sRGB hex -> linear RGB `[r, g, b, 1]` for glTF 2.0 `baseColorFactor`, and
 *     sRGB hex for three.js `MeshStandardMaterial.color.set("#rrggbb")`.
 *   - `metallic` -> glTF `metallicFactor` / three.js `metalness`.
 *   - `roughness` -> glTF `roughnessFactor` / three.js `roughness`.
 *   - `reflectance` -> dielectric F0 = `0.16 * r^2`, IOR = `(1 + 0.4*r) / (1 - 0.4*r)` (exact
 *     when `r === 0.5`: F0 = 0.04, IOR = 1.5 -> core glTF / `MeshStandardMaterial`; otherwise
 *     requires `KHR_materials_ior` / `MeshPhysicalMaterial`). Ignored when `metallic === 1`.
 *   - Non-catalog / user-declared materials never borrow another material's look; they fall back
 *     to the neutral mid-grey dielectric (`#808080`, metallic 0, roughness 0.5, reflectance 0.5).
 * - Selecting a catalog material or editing a material property emits protocol `EditCommand`s
 *   (`AddMaterialDef` / `ReplaceMaterialDef` + `SetInstanceMaterial`) so the server recalculates
 *   authoritative `MassProperties` (mass, CoM, inertia) — this module NEVER fabricates rigid-body
 *   mass or inertia client-side, while offering a pure-preview scaling ratio indicator strictly
 *   from authoritative server `MassProperties` when density changes.
 */

import type {
  Badge,
  CatalogEntry,
  EditCommand,
  Instance,
  MassProperties,
  Material,
  MaterialCatalog,
  PartDef,
  PbrSlots,
  Project,
  SetInstanceMaterial,
  Source,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import rawMaterialCatalog from "../../../../packages/core/src/kinetra_core/material_catalog.json" with { type: "json" };

/** Material property keys exposed in the material inspector. */
export type MaterialPropertyKey =
  | "density"
  | "yield_strength"
  | "elastic_modulus"
  | "friction";

/** PBR slot keys exposed in the PBR mapping preview. */
export type PbrSlotKey = "base_color" | "metallic" | "roughness" | "reflectance";

/** Display unit for yield strength (`MPa` is standard in SC-02; SI storage is `Pa`). */
export type StrengthDisplayUnit = "MPa" | "Pa";

/** Display unit for elastic modulus (`GPa` is standard; SI storage is `Pa`). */
export type ModulusDisplayUnit = "GPa" | "MPa" | "Pa";

/** Strength basis extracted from material citation metadata (`docs/architecture/materials.md`). */
export type StrengthBasisKind = "typical" | "minimum" | "fracture-typical" | "custom";

/** Prohibition guard: words that must never appear in material inspector honesty copy (V1). */
export const FORBIDDEN_MATERIAL_TERMS = [
  "현실과 동일",
  "검증됨",
  "보장",
  "에이전트가 확정",
  "matweb",
] as const;

/** Canonical Korean display labels for the five built-in S1 materials (B-07). */
export const MATERIAL_KOREAN_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "al6061-t6": "알루미늄 6061-T6",
  "steel-a36": "구조용 강 ASTM A36",
  "cfrp-8552-as4-pw": "CFRP (HexPly 8552 / AS4 평직)",
  "ti-6al-4v": "티타늄 Ti-6Al-4V (5등급, 어닐링)",
  "pom-delrin-150": "POM 아세탈 (Delrin 150)",
});

/** Honest warning shown whenever catalog materials are inspected (`docs/architecture/materials.md`). */
export const STRENGTH_BASIS_COMPARISON_WARNING =
  "강도 기준이 재료마다 다릅니다(대표값 vs 규격 최소값, CFRP는 파단 강도). 재료끼리 강도 순위를 비교하지 마세요." as const;

/** Honest note on Coulomb friction provenance (`docs/architecture/materials.md`). */
export const FRICTION_PROVENANCE_NOTE =
  "건조·상온·운동 쿨롱 마찰 계수(대 강철)이며 시험 장비가 달라 재료 간 서열을 매기지 않습니다." as const;

/** Neutral fallback PBR slots for user-declared / non-catalog materials (`pbr.py`). */
export const NEUTRAL_FALLBACK_PBR: PbrSlots = Object.freeze({
  base_color: Object.freeze({
    srgb: "#808080",
    badge: "default" as const,
    source: Object.freeze({
      ref: "카탈로그 외 재질 중립 대체 외형: 중간 회색 유전체(#808080); 다른 재질의 외형을 빌려 쓰지 않음 (pbr.py)",
      locator: "packages/core/src/kinetra_core/pbr.py",
    }),
  }),
  metallic: Object.freeze({
    value: 0,
    unit: "1" as const,
    badge: "default" as const,
    source: Object.freeze({
      ref: "카탈로그 외 재질 중립 대체 외형: 유전체 metallic 0.0 (pbr.py)",
      locator: "packages/core/src/kinetra_core/pbr.py",
    }),
  }),
  roughness: Object.freeze({
    value: 0.5,
    unit: "1" as const,
    badge: "default" as const,
    source: Object.freeze({
      ref: "카탈로그 외 재질 중립 대체 외형: 중간 거칠기 roughness 0.5 (pbr.py)",
      locator: "packages/core/src/kinetra_core/pbr.py",
    }),
  }),
  reflectance: Object.freeze({
    value: 0.5,
    unit: "1" as const,
    badge: "default" as const,
    source: Object.freeze({
      ref: "카탈로그 외 재질 중립 대체 외형: Filament 기본 반사율 0.5 (F0 = 0.04, IOR 1.5; pbr.py)",
      locator: "packages/core/src/kinetra_core/pbr.py",
    }),
  }),
});

/** Provenance metadata surfaced when clicking any ValueBadge in the material inspector (V5). */
export interface MaterialValueEvidence {
  readonly fieldKey: MaterialPropertyKey | `pbr_${PbrSlotKey}` | "material_preset" | "recalc_mass";
  readonly fieldLabel: string;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly caveat?: string | null;
  readonly canResetToCatalog?: boolean;
}

/** One physical property field in the material inspector view model. */
export interface MaterialPropertyFieldViewModel {
  readonly key: MaterialPropertyKey;
  readonly labelKo: string;
  readonly siValue: number;
  readonly siUnit: "kg/m^3" | "Pa" | "1";
  readonly displayValue: number;
  readonly formattedValue: string;
  readonly displayUnit: string;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly caveat: string | null;
  readonly strengthBasis?: StrengthBasisKind;
  readonly editable: boolean;
}

/** Computed renderer mapping derived verbatim from `PbrSlots` per `pbr.py` / `materials.md`. */
export interface PbrRendererMapping {
  /** Whether these slots come from the built-in catalog or the neutral fallback (`pbr.py`). */
  readonly isCatalogLook: boolean;
  /** Original Filament PBR slots (each with V5 badge & source). */
  readonly slots: PbrSlots;
  /** glTF 2.0 metallic-roughness mapping. */
  readonly gltf: {
    /** Linear RGB + alpha `[r, g, b, 1]` converted via IEC 61966-2-1 sRGB EOTF. */
    readonly baseColorFactor: readonly [number, number, number, 1];
    readonly metallicFactor: number;
    readonly roughnessFactor: number;
    /** `null` when `metallic === 1` or `reflectance === 0.5` (core glTF already uses IOR 1.5). */
    readonly khrMaterialsIor: number | null;
  };
  /** three.js material mapping. */
  readonly threeJs: {
    readonly materialClass: "MeshStandardMaterial" | "MeshPhysicalMaterial";
    readonly colorHex: string;
    readonly metalness: number;
    readonly roughness: number;
    readonly ior: number;
    readonly reflectivity: number;
  };
  /** Computed dielectric specular reflectance at normal incidence `F0 = 0.16 * reflectance^2` (null for conductors). */
  readonly dielectricF0: number | null;
  /** CSS preview swatch styles derived strictly from the PBR slots (presentation-only preview). */
  readonly previewSwatch: {
    readonly baseColorHex: string;
    readonly highlightOpacity: number;
    readonly highlightSpreadPct: number;
    readonly isConductor: boolean;
  };
  /** Explicit honesty note confirming zero external texture files (`pbr.py`). */
  readonly texturePolicyNote: string;
}

/** Mass & inertia recalculation status shown when selecting or editing a material on an instance. */
export interface MaterialMassImpactViewModel {
  /** Authoritative server `MassProperties` currently backing the selected instance (if provided). */
  readonly currentMassKg: number | null;
  readonly currentInertiaDiagonal: readonly [number, number, number] | null;
  readonly massBadge: ValueBadgeKind | null;
  readonly massSource: Source | null;
  /** True when the selected part uses `mass_parameter` (mass is declared, independent of material density). */
  readonly isDeclaredMassPart: boolean;
  /** True when the instance's material or density differs from `massProperties.derivation` (server recalc pending). */
  readonly recalculationPending: boolean;
  /** Explanatory Korean summary of how material change affects mass & inertia. */
  readonly impactSummary: string;
}

/** Complete normalized view model for `MaterialInspector`. */
export interface MaterialInspectorViewModel {
  readonly material: Material;
  readonly displayNameKo: string;
  readonly isCatalogMaterial: boolean;
  readonly catalogEntry: CatalogEntry | null;
  /** True when this material's ID is in the catalog OR its values were customized from a catalog base. */
  readonly hasCustomOverrides: boolean;
  readonly properties: {
    readonly density: MaterialPropertyFieldViewModel;
    readonly yield_strength: MaterialPropertyFieldViewModel;
    readonly elastic_modulus: MaterialPropertyFieldViewModel;
    readonly friction: MaterialPropertyFieldViewModel;
  };
  readonly pbr: PbrRendererMapping;
  readonly massImpact: MaterialMassImpactViewModel;
  readonly strengthWarning: string;
  readonly frictionNote: string;
}

/** Validation result for numeric material property edits. */
export interface MaterialNumericValidationResult {
  readonly valid: boolean;
  readonly siValue: number | null;
  readonly error: string | null;
}

/** Selectable preset entry combining built-in catalog materials and project materials. */
export interface MaterialPresetOption {
  readonly id: string;
  readonly name: string;
  readonly displayNameKo: string;
  readonly isCatalog: boolean;
  readonly material: Material;
  readonly pbr: PbrSlots;
  readonly densityBadge: ValueBadgeKind;
  readonly densitySource: Source;
}

/** Input bundle for `buildMaterialInspectorViewModel`. */
export interface BuildMaterialInspectorInput {
  readonly material: Material;
  readonly instance?: Instance | null;
  readonly part?: PartDef | null;
  readonly massProperties?: MassProperties | null;
  readonly strengthUnit?: StrengthDisplayUnit;
  readonly modulusUnit?: ModulusDisplayUnit;
  readonly catalog?: MaterialCatalog;
}

// ---------------------------------------------------------------------------
// 1. Canonical built-in MaterialCatalog (read verbatim from core JSON)
// ---------------------------------------------------------------------------

const PARSED_CATALOG: MaterialCatalog = rawMaterialCatalog as unknown as MaterialCatalog;

/** Built-in S1 five-material catalog loaded verbatim from `kinetra_core/material_catalog.json`. */
export const BUILTIN_S1_MATERIAL_CATALOG: MaterialCatalog = PARSED_CATALOG;

const CATALOG_ENTRY_BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(
  PARSED_CATALOG.entries.map((entry) => [entry.material.id, entry]),
);

/**
 * Look up a catalog entry by `Material.id` (mirrors `load_material_catalog().get(id)`).
 * Returns `null` when the material is user-declared / outside the catalog.
 */
export function findCatalogEntry(
  materialId: string | null | undefined,
  catalog: MaterialCatalog = BUILTIN_S1_MATERIAL_CATALOG,
): CatalogEntry | null {
  if (!materialId) return null;
  if (catalog === BUILTIN_S1_MATERIAL_CATALOG) {
    return CATALOG_ENTRY_BY_ID.get(materialId) ?? null;
  }
  return catalog.entries.find((e) => e.material.id === materialId) ?? null;
}

/**
 * List selectable material presets merging project-defined materials and built-in catalog entries.
 * Project materials with the same ID override catalog entries while keeping their catalog PBR look
 * ONLY when their ID matches a catalog entry; non-catalog custom materials receive `NEUTRAL_FALLBACK_PBR`.
 */
export function buildMaterialPresetOptions(
  projectMaterials: readonly Material[] = [],
  catalog: MaterialCatalog = BUILTIN_S1_MATERIAL_CATALOG,
): readonly MaterialPresetOption[] {
  const byId = new Map<string, MaterialPresetOption>();

  for (const entry of catalog.entries) {
    byId.set(entry.material.id, {
      id: entry.material.id,
      name: entry.material.name,
      displayNameKo: MATERIAL_KOREAN_NAMES[entry.material.id] ?? entry.material.name,
      isCatalog: true,
      material: entry.material,
      pbr: entry.pbr,
      densityBadge: entry.material.density.badge,
      densitySource: entry.material.density.source,
    });
  }

  for (const mat of projectMaterials) {
    const catalogEntry = findCatalogEntry(mat.id, catalog);
    byId.set(mat.id, {
      id: mat.id,
      name: mat.name,
      displayNameKo: MATERIAL_KOREAN_NAMES[mat.id] ?? mat.name,
      isCatalog: catalogEntry !== null,
      material: mat,
      pbr: catalogEntry?.pbr ?? NEUTRAL_FALLBACK_PBR,
      densityBadge: mat.density.badge,
      densitySource: mat.density.source,
    });
  }

  return Array.from(byId.values());
}

// ---------------------------------------------------------------------------
// 2. sRGB -> Linear RGB & PBR renderer mapping (IEC 61966-2-1 & pbr.py)
// ---------------------------------------------------------------------------

/**
 * Convert a single sRGB channel in `[0, 1]` to linear light intensity (IEC 61966-2-1).
 */
export function srgbChannelToLinear(channel: number): number {
  const clamped = Math.min(1, Math.max(0, channel));
  if (clamped <= 0.04045) {
    return clamped / 12.92;
  }
  return Math.pow((clamped + 0.055) / 1.055, 2.4);
}

/**
 * Parse a `#rrggbb` sRGB hex string into glTF 2.0 linear `baseColorFactor = [r, g, b, 1]`.
 */
export function srgbHexToLinearRgba(hex: string): readonly [number, number, number, 1] {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!match) {
    return [0.215861, 0.215861, 0.215861, 1];
  }
  const r = Number.parseInt(match[1] ?? "80", 16) / 255;
  const g = Number.parseInt(match[2] ?? "80", 16) / 255;
  const b = Number.parseInt(match[3] ?? "80", 16) / 255;
  return [
    Number(srgbChannelToLinear(r).toFixed(6)),
    Number(srgbChannelToLinear(g).toFixed(6)),
    Number(srgbChannelToLinear(b).toFixed(6)),
    1,
  ];
}

/**
 * Compute dielectric index of refraction from Filament `reflectance` in `[0, 1]` (`pbr.py`):
 * `F0 = 0.16 * r^2 = ((ior - 1) / (ior + 1))^2  ==>  ior = (1 + 0.4 * r) / (1 - 0.4 * r)`.
 */
export function filamentReflectanceToIor(reflectance: number): number {
  const r = Math.min(1, Math.max(0, reflectance));
  return Number(((1 + 0.4 * r) / (1 - 0.4 * r)).toFixed(4));
}

/**
 * Compute Filament dielectric normal-incidence specular reflectance `F0 = 0.16 * reflectance^2`.
 */
export function filamentReflectanceToF0(reflectance: number): number {
  const r = Math.min(1, Math.max(0, reflectance));
  return Number((0.16 * r * r).toFixed(4));
}

/**
 * Build the renderer-neutral PBR mapping preview for a `Material` per `pbr.py` and
 * `docs/architecture/materials.md`.
 *
 * Non-catalog materials NEVER borrow another material's PBR look; they use `NEUTRAL_FALLBACK_PBR`.
 */
export function buildPbrRendererMapping(
  materialId: string,
  catalog: MaterialCatalog = BUILTIN_S1_MATERIAL_CATALOG,
): PbrRendererMapping {
  const entry = findCatalogEntry(materialId, catalog);
  const isCatalogLook = entry !== null;
  const slots: PbrSlots = entry ? entry.pbr : NEUTRAL_FALLBACK_PBR;

  const metallic = slots.metallic.value;
  const roughness = slots.roughness.value;
  const reflectance = slots.reflectance.value;
  const isConductor = metallic >= 0.5;
  const ior = filamentReflectanceToIor(reflectance);
  const dielectricF0 = metallic >= 1 ? null : filamentReflectanceToF0(reflectance);
  const needsCustomIor = metallic < 1 && Math.abs(reflectance - 0.5) > 1e-6;

  // Presentation-only specular preview parameters (higher roughness -> softer wider highlight)
  const clampedRough = Math.min(1, Math.max(0.05, roughness));
  const highlightOpacity = Number(
    Math.min(0.85, Math.max(0.12, (isConductor ? 0.65 : 0.4) * (1.1 - clampedRough * 0.7))).toFixed(
      3,
    ),
  );
  const highlightSpreadPct = Math.round(18 + clampedRough * 46);

  return {
    isCatalogLook,
    slots,
    gltf: {
      baseColorFactor: srgbHexToLinearRgba(slots.base_color.srgb),
      metallicFactor: metallic,
      roughnessFactor: roughness,
      khrMaterialsIor: needsCustomIor ? ior : null,
    },
    threeJs: {
      materialClass: needsCustomIor ? "MeshPhysicalMaterial" : "MeshStandardMaterial",
      colorHex: slots.base_color.srgb,
      metalness: metallic,
      roughness,
      ior,
      reflectivity: reflectance,
    },
    dielectricF0,
    previewSwatch: {
      baseColorHex: slots.base_color.srgb,
      highlightOpacity,
      highlightSpreadPct,
      isConductor,
    },
    texturePolicyNote: isCatalogLook
      ? "파라메트릭 PBR 슬롯 전용 (텍스처 맵 미사용 · Filament/glTF 2.0 기준, 외형 표현 전용)"
      : "카탈로그 외 재질: 중립 회색 유전체 대체 외형 적용 (#808080 · 다른 재질 외형을 빌려 쓰지 않음)",
  };
}

// ---------------------------------------------------------------------------
// 3. Formatting, unit conversions, and validation
// ---------------------------------------------------------------------------

const PA_PER_MPA = 1e6;
const PA_PER_GPA = 1e9;

export function convertStrengthFromPa(valuePa: number, unit: StrengthDisplayUnit): number {
  return unit === "MPa" ? valuePa / PA_PER_MPA : valuePa;
}

export function convertStrengthToPa(value: number, unit: StrengthDisplayUnit): number {
  return unit === "MPa" ? value * PA_PER_MPA : value;
}

export function convertModulusFromPa(valuePa: number, unit: ModulusDisplayUnit): number {
  if (unit === "GPa") return valuePa / PA_PER_GPA;
  if (unit === "MPa") return valuePa / PA_PER_MPA;
  return valuePa;
}

export function convertModulusToPa(value: number, unit: ModulusDisplayUnit): number {
  if (unit === "GPa") return value * PA_PER_GPA;
  if (unit === "MPa") return value * PA_PER_MPA;
  return value;
}

/** Format a material physical scalar cleanly without floating-point trailing noise. */
export function formatMaterialNumber(value: number, maxFractionDigits = 3): string {
  if (!Number.isFinite(value)) return "–";
  const abs = Math.abs(value);
  if (abs === 0 || abs < 1e-15) return "0";
  if (abs < 1e-3 || abs >= 1e6) {
    return value.toExponential(3);
  }
  return value.toFixed(maxFractionDigits).replace(/\.?0+$/, "");
}

/** Detect strength basis & caveat directly from the material's `yield_strength.source.ref`. */
export function inspectStrengthBasis(material: Material): {
  readonly basis: StrengthBasisKind;
  readonly labelKo: string;
  readonly caveat: string | null;
} {
  const ref = material.yield_strength.source.ref;
  const lower = ref.toLowerCase();
  if (lower.includes("no yield point") || lower.includes("strength at fracture")) {
    return {
      basis: "fracture-typical",
      labelKo: "인장 파단 강도 (대표값 · 항복점 없음)",
      caveat:
        "CFRP는 항복점이 없어 0° 인장 파단 강도(대표값)를 저장합니다. 이방성 재료이며 방향에 따라 강도가 크게 다릅니다.",
    };
  }
  if (lower.includes("specified minimum")) {
    return {
      basis: "minimum",
      labelKo: "항복강도 (규격 최소값)",
      caveat: "규격 최소값(하한)입니다. 대표값 재료와 직접 비교할 수 없습니다.",
    };
  }
  if (lower.includes("basis: typical")) {
    return {
      basis: "typical",
      labelKo: "항복강도 (대표값)",
      caveat: "대표값(typical)이며 보증 최소값이 아닙니다. 규격 최소값 재료와 직접 비교할 수 없습니다.",
    };
  }
  return {
    basis: "custom",
    labelKo: "항복강도",
    caveat: null,
  };
}

/** Validate a user-entered value for one of the four material properties. */
export function validateMaterialPropertyInput(
  key: MaterialPropertyKey,
  rawText: string,
  units: {
    readonly strengthUnit?: StrengthDisplayUnit;
    readonly modulusUnit?: ModulusDisplayUnit;
  } = {},
): MaterialNumericValidationResult {
  const trimmed = rawText.trim();
  const labelMap: Readonly<Record<MaterialPropertyKey, string>> = {
    density: "밀도",
    yield_strength: "항복강도",
    elastic_modulus: "탄성계수",
    friction: "마찰 계수",
  };
  const label = labelMap[key];

  if (trimmed === "") {
    return { valid: false, siValue: null, error: `${label} 값을 입력하세요. 값을 저장하지 않았습니다.` };
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      valid: false,
      siValue: null,
      error: `${label}은(는) 유한한 숫자여야 합니다. 값을 저장하지 않았습니다.`,
    };
  }

  if (key === "friction") {
    if (parsed < 0) {
      return {
        valid: false,
        siValue: null,
        error: "마찰 계수는 0 이상이어야 합니다. 값을 저장하지 않았습니다.",
      };
    }
    return { valid: true, siValue: parsed, error: null };
  }

  if (parsed <= 0) {
    return {
      valid: false,
      siValue: null,
      error: `${label}은(는) 0보다 커야 합니다. 값을 저장하지 않았습니다.`,
    };
  }

  if (key === "yield_strength") {
    const unit = units.strengthUnit ?? "MPa";
    return { valid: true, siValue: convertStrengthToPa(parsed, unit), error: null };
  }

  if (key === "elastic_modulus") {
    const unit = units.modulusUnit ?? "GPa";
    return { valid: true, siValue: convertModulusToPa(parsed, unit), error: null };
  }

  return { valid: true, siValue: parsed, error: null };
}

// ---------------------------------------------------------------------------
// 4. View-model builder
// ---------------------------------------------------------------------------

function materialMatchesCatalog(material: Material, catalogMat: Material): boolean {
  return (
    Math.abs(material.density.value - catalogMat.density.value) <= 1e-9 &&
    Math.abs(material.yield_strength.value - catalogMat.yield_strength.value) <= 1e-6 &&
    Math.abs(material.elastic_modulus.value - catalogMat.elastic_modulus.value) <= 1e-6 &&
    Math.abs(material.friction.value - catalogMat.friction.value) <= 1e-9 &&
    material.density.badge === catalogMat.density.badge &&
    material.yield_strength.badge === catalogMat.yield_strength.badge &&
    material.elastic_modulus.badge === catalogMat.elastic_modulus.badge &&
    material.friction.badge === catalogMat.friction.badge
  );
}

/**
 * Build the complete `MaterialInspectorViewModel` from a `Material`, optional selected instance /
 * part / server `MassProperties`, and display units.
 */
export function buildMaterialInspectorViewModel(
  input: BuildMaterialInspectorInput,
): MaterialInspectorViewModel {
  const {
    material,
    instance = null,
    part = null,
    massProperties = null,
    strengthUnit = "MPa",
    modulusUnit = "GPa",
    catalog = BUILTIN_S1_MATERIAL_CATALOG,
  } = input;

  const catalogEntry = findCatalogEntry(material.id, catalog);
  const isCatalogMaterial = catalogEntry !== null;
  const hasCustomOverrides = catalogEntry
    ? !materialMatchesCatalog(material, catalogEntry.material)
    : true;

  const strengthInfo = inspectStrengthBasis(material);
  const yieldDisplay = convertStrengthFromPa(material.yield_strength.value, strengthUnit);
  const modulusDisplay = convertModulusFromPa(material.elastic_modulus.value, modulusUnit);

  const isDeclaredMassPart = Boolean(part?.mass_parameter);
  const derivedMatId = massProperties?.derivation.material_id ?? null;
  const derivedDensity = massProperties?.derivation.density.value ?? null;
  const recalculationPending =
    !isDeclaredMassPart &&
    massProperties !== null &&
    (derivedMatId !== material.id ||
      (derivedDensity !== null && Math.abs(derivedDensity - material.density.value) > 1e-6));

  let impactSummary: string;
  if (!instance || !part) {
    impactSummary = "재질을 선택하거나 밀도를 고치면 이 재질을 쓰는 부품의 질량·관성이 서버에서 다시 계산됩니다.";
  } else if (isDeclaredMassPart) {
    impactSummary =
      "이 부품은 선언 질량(mass_parameter)을 사용합니다. 재질을 바꿔도 질량은 유지되며 강도·탄성계수·마찰·외형에 반영됩니다.";
  } else if (recalculationPending) {
    impactSummary =
      "재질 밀도가 바뀌어 서버에서 질량·관성을 다시 계산하는 중입니다. 클라이언트는 임의의 수치를 지어내지 않습니다.";
  } else if (massProperties) {
    impactSummary =
      "재질을 선택하거나 밀도를 고치면 서버가 형상 부피 × 밀도로 질량과 관성 텐서를 다시 계산합니다.";
  } else {
    impactSummary =
      "서버 질량 정보(MassProperties)를 기다리는 중입니다. 재질 변경 명령은 즉시 발행할 수 있습니다.";
  }

  return {
    material,
    displayNameKo: MATERIAL_KOREAN_NAMES[material.id] ?? material.name,
    isCatalogMaterial,
    catalogEntry,
    hasCustomOverrides,
    properties: {
      density: {
        key: "density",
        labelKo: "밀도",
        siValue: material.density.value,
        siUnit: "kg/m^3",
        displayValue: material.density.value,
        formattedValue: formatMaterialNumber(material.density.value, 2),
        displayUnit: "kg/m³",
        badge: material.density.badge,
        source: material.density.source,
        caveat: isDeclaredMassPart
          ? "선언 질량 부품이므로 이 밀도는 질량 계산에 쓰이지 않습니다."
          : "질량·관성 계산에 직접 사용됩니다 (부피 × 밀도).",
        editable: true,
      },
      yield_strength: {
        key: "yield_strength",
        labelKo: strengthInfo.basis === "fracture-typical" ? "파단 강도" : "항복강도",
        siValue: material.yield_strength.value,
        siUnit: "Pa",
        displayValue: yieldDisplay,
        formattedValue: formatMaterialNumber(yieldDisplay, 2),
        displayUnit: strengthUnit,
        badge: material.yield_strength.badge,
        source: material.yield_strength.source,
        caveat: strengthInfo.caveat,
        strengthBasis: strengthInfo.basis,
        editable: true,
      },
      elastic_modulus: {
        key: "elastic_modulus",
        labelKo: "탄성계수",
        siValue: material.elastic_modulus.value,
        siUnit: "Pa",
        displayValue: modulusDisplay,
        formattedValue: formatMaterialNumber(modulusDisplay, 2),
        displayUnit: modulusUnit,
        badge: material.elastic_modulus.badge,
        source: material.elastic_modulus.source,
        caveat:
          material.id === "cfrp-8552-as4-pw"
            ? "직교이방성 평직의 0° 면내 계수를 등방성 스칼라로 근사합니다."
            : null,
        editable: true,
      },
      friction: {
        key: "friction",
        labelKo: "마찰 계수",
        siValue: material.friction.value,
        siUnit: "1",
        displayValue: material.friction.value,
        formattedValue: formatMaterialNumber(material.friction.value, 3),
        displayUnit: "–",
        badge: material.friction.badge,
        source: material.friction.source,
        caveat: FRICTION_PROVENANCE_NOTE,
        editable: true,
      },
    },
    pbr: buildPbrRendererMapping(material.id, catalog),
    massImpact: {
      currentMassKg: massProperties?.mass.value ?? null,
      currentInertiaDiagonal: massProperties
        ? [
            massProperties.inertia.ixx,
            massProperties.inertia.iyy,
            massProperties.inertia.izz,
          ]
        : null,
      massBadge: massProperties?.mass.badge ?? null,
      massSource: massProperties?.mass.source ?? null,
      isDeclaredMassPart,
      recalculationPending,
      impactSummary,
    },
    strengthWarning: STRENGTH_BASIS_COMPARISON_WARNING,
    frictionNote: FRICTION_PROVENANCE_NOTE,
  };
}

/**
 * Helper to look up the selected instance's material from a `Project` snapshot (or fall back
 * to the built-in catalog when the project references a catalog ID) and build the view model.
 */
export function buildMaterialInspectorViewModelFromProject(
  project: Project,
  instanceId: string,
  massProperties?: MassProperties | null,
  options?: {
    readonly strengthUnit?: StrengthDisplayUnit;
    readonly modulusUnit?: ModulusDisplayUnit;
    readonly catalog?: MaterialCatalog;
  },
): MaterialInspectorViewModel | null {
  const design = project.design;
  if (!design) return null;
  const instance = design.instances?.find((i) => i.id === instanceId) ?? null;
  if (!instance || !instance.material) return null;
  const part = design.parts?.find((p) => p.id === instance.part) ?? null;
  const catalog = options?.catalog ?? BUILTIN_S1_MATERIAL_CATALOG;
  const material =
    design.materials?.find((m) => m.id === instance.material) ??
    findCatalogEntry(instance.material, catalog)?.material ??
    null;
  if (!material) return null;

  return buildMaterialInspectorViewModel({
    material,
    instance,
    part,
    massProperties: massProperties ?? null,
    strengthUnit: options?.strengthUnit,
    modulusUnit: options?.modulusUnit,
    catalog,
  });
}

// ---------------------------------------------------------------------------
// 5. Protocol EditCommand builders (server-authoritative mass/inertia recalc)
// ---------------------------------------------------------------------------

/**
 * Build protocol commands to assign a preset or catalog `Material` to an instance.
 *
 * If the selected material is not yet present in `project.design.materials`, emits
 * `add_material_def` before `set_instance_material` so the batch applies atomically on the server
 * and triggers authoritative mass & inertia recalculation.
 */
export function createSelectMaterialPresetCommands(params: {
  readonly instanceId: string;
  readonly material: Material;
  readonly existingProjectMaterialIds: readonly string[];
}): readonly EditCommand[] {
  const { instanceId, material, existingProjectMaterialIds } = params;
  const commands: EditCommand[] = [];

  if (!existingProjectMaterialIds.includes(material.id)) {
    commands.push({
      type: "add_material_def",
      material,
    });
  }

  const assignCmd: SetInstanceMaterial = {
    type: "set_instance_material",
    id: instanceId,
    material: material.id,
  };
  commands.push(assignCmd);
  return commands;
}

/**
 * Sanitize an identifier so it conforms to `Material.schema.json` pattern `^[a-z][a-z0-9_-]{0,63}$`.
 */
export function sanitizeCustomMaterialId(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^[^a-z]+/, "");
  const trimmed = normalized.slice(0, 64);
  return trimmed.length > 0 ? trimmed : "custom-material";
}

/**
 * Build protocol commands to override one physical property (`density`, `yield_strength`,
 * `elastic_modulus`, or `friction`) with V5 `"declared"` provenance.
 *
 * When editing a built-in catalog material on an instance, creates or updates a per-instance
 * custom material (`<instanceId>-custom-mat`) and assigns it via `set_instance_material`, so
 * cited catalog materials are never silently mutated in place for other instances (V5).
 * When editing an already-custom material, replaces it in place via `replace_material_def`.
 */
export function createMaterialPropertyOverrideCommands(params: {
  readonly instanceId: string;
  readonly baseMaterial: Material;
  readonly property: MaterialPropertyKey;
  readonly siValue: number;
  readonly existingProjectMaterialIds: readonly string[];
  readonly declaredBy: string;
  readonly declaredAt: string;
  readonly catalog?: MaterialCatalog;
}): readonly EditCommand[] {
  const {
    instanceId,
    baseMaterial,
    property,
    siValue,
    existingProjectMaterialIds,
    declaredBy,
    declaredAt,
    catalog = BUILTIN_S1_MATERIAL_CATALOG,
  } = params;

  const isCatalogBase = findCatalogEntry(baseMaterial.id, catalog) !== null;
  const targetId = isCatalogBase
    ? sanitizeCustomMaterialId(`${instanceId}-custom-mat`)
    : baseMaterial.id;
  const targetName =
    isCatalogBase && targetId !== baseMaterial.id
      ? `${MATERIAL_KOREAN_NAMES[baseMaterial.id] ?? baseMaterial.name} (${instanceId} 사용자 선언)`
      : baseMaterial.name;

  const propLabelKo: Readonly<Record<MaterialPropertyKey, string>> = {
    density: "밀도",
    yield_strength: "항복강도",
    elastic_modulus: "탄성계수",
    friction: "마찰 계수",
  };
  const unitDisplay: Readonly<Record<MaterialPropertyKey, string>> = {
    density: "kg/m³",
    yield_strength: "Pa",
    elastic_modulus: "Pa",
    friction: "무차원",
  };

  const declaredSource: Source = {
    ref: `인스턴스 ${instanceId} ${propLabelKo[property]} 사용자 선언 (${formatMaterialNumber(siValue, 4)} ${unitDisplay[property]}; 기반 재질 ${baseMaterial.id})`,
    declared_by: declaredBy,
    declared_at: declaredAt,
  };

  let updatedMaterial: Material = {
    ...baseMaterial,
    id: targetId,
    name: targetName,
  };

  if (property === "density") {
    updatedMaterial = {
      ...updatedMaterial,
      density: {
        value: siValue,
        unit: "kg/m^3",
        badge: "declared",
        source: declaredSource,
      },
    };
  } else if (property === "yield_strength") {
    updatedMaterial = {
      ...updatedMaterial,
      yield_strength: {
        value: siValue,
        unit: "Pa",
        badge: "declared",
        source: declaredSource,
      },
    };
  } else if (property === "elastic_modulus") {
    updatedMaterial = {
      ...updatedMaterial,
      elastic_modulus: {
        value: siValue,
        unit: "Pa",
        badge: "declared",
        source: declaredSource,
      },
    };
  } else {
    updatedMaterial = {
      ...updatedMaterial,
      friction: {
        value: siValue,
        unit: "1",
        badge: "declared",
        source: declaredSource,
      },
    };
  }

  const exists = existingProjectMaterialIds.includes(targetId);
  const materialCmd: EditCommand = exists
    ? { type: "replace_material_def", material: updatedMaterial }
    : { type: "add_material_def", material: updatedMaterial };

  if (baseMaterial.id === targetId) {
    return [materialCmd];
  }

  const assignCmd: SetInstanceMaterial = {
    type: "set_instance_material",
    id: instanceId,
    material: targetId,
  };
  return [materialCmd, assignCmd];
}

/**
 * Build protocol commands to revert a customized material back to a canonical catalog material
 * entry (`add_material_def` if absent + `set_instance_material`).
 */
export function createResetToCatalogMaterialCommands(params: {
  readonly instanceId: string;
  readonly catalogMaterialId: string;
  readonly existingProjectMaterialIds: readonly string[];
  readonly catalog?: MaterialCatalog;
}): readonly EditCommand[] {
  const entry = findCatalogEntry(params.catalogMaterialId, params.catalog);
  if (!entry) return [];
  return createSelectMaterialPresetCommands({
    instanceId: params.instanceId,
    material: entry.material,
    existingProjectMaterialIds: params.existingProjectMaterialIds,
  });
}
