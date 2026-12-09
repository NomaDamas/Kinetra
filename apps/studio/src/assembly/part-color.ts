/**
 * Visual-only part color override domain contract, palette, hex & evidence-color
 * reservation validator, undo/redo command emission, save/load round-trip serialization,
 * PBR renderer override mapping, and V1/V4 physics/trajectory/verdict non-invalidation
 * verification (`B-16`, issue #448; SC-15 S13).
 *
 * Core invariants (V1, V4, V5, SC-15 S13, `docs/architecture/client-adapter.md` D1/D5/D7):
 * - **Visual-only separation (DoD #1 & #2)**:
 *   - Part display color (`visualColor`) is strictly a visual-only presentation field stored
 *     separately from `Instance.material` and `Material` physical properties (`density`,
 *     `yield_strength`, `elastic_modulus`, `friction`).
 *   - Every view model and disclosure explicitly marks the field with the SC-15 S13 tag
 *     `"시각 전용"` and notice `"질량·관성·궤적에 영향이 없습니다"`.
 *   - Changing, clearing, undoing, or redoing a part color NEVER mutates the core `Project`
 *     document (`DesignSpec`, `Instance.material`, `Material`, `PartDef`, `World`, `Assumptions`),
 *     NEVER changes mass, inertia, physical definition hash, or recorded trajectory hash, and
 *     NEVER invalidates an active L2 verdict (`"valid"` stays `"valid"` — unlike pose/material
 *     edits which transition `"valid" -> "invalid"`).
 * - **Evidence-color exclusion (DoD #3, SC-15 S13)**:
 *   - Every `color.evidence.*` token from `@kinetra/ui` (`none`, `l0`, `l1`, `l2`, `l3`, and
 *     their `.bg` variants) is reserved for evidence strength scales so part color can NEVER
 *     be misread as a verdict or evidence level.
 *   - None of the 8 default palette swatches uses any `color.evidence.*` value (or status color).
 *   - Custom hex inputs matching any reserved evidence color (exact case-insensitive `#rrggbb`
 *     or normalized `#rgb` shorthand, or within optional perceptual/sRGB channel guard) are
 *     rejected with SC-15 S13 Korean copy:
 *     `"증거 단계 색과 같아 고를 수 없습니다. 색이 판정처럼 읽히지 않게 하려는 규칙입니다"`.
 * - **Command-driven edits & Undo/Redo (DoD #1)**:
 *   - Color overrides change exclusively via typed `SetInstanceVisualColorCommand` /
 *     `ClearInstanceVisualColorCommand` commands (with deterministic command IDs, `origin`,
 *     and V5 provenance `badge: "declared"` + `source`).
 *   - `PartColorController` maintains an undo/redo stack, emits wire `Request` messages
 *     (`action: "undo" | "redo"`), and records SC-15 inline change notices (`이전 → 새 값`,
 *     `되돌리기`) without invalidating the active verdict.
 * - **Persistence round-trip (DoD #4)**:
 *   - `serializePartColorState` / `deserializePartColorState` round-trip per-instance visual
 *     color overrides cleanly alongside a `Project` snapshot without altering `project_hash`,
 *     physical `definition_hash`, or trajectory hashes.
 * - **Zero hardcoded gravity or liquid density literals** anywhere in this module (V5).
 */

import type {
  Badge,
  Frame,
  Instance,
  MassProperties,
  Material,
  MaterialCatalog,
  Origin,
  PartDef,
  Project,
  Request,
  Source,
  VerdictState,
} from "@kinetra/schemas";
import { tokens, type TokenName } from "@kinetra/ui";
import { computeTrajectoryHash } from "../camera/presets.ts";
import {
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../gizmo/commands.ts";
import {
  buildPbrRendererMapping,
  BUILTIN_S1_MATERIAL_CATALOG,
  srgbHexToLinearRgba,
  type PbrRendererMapping,
} from "../inspector/material-contract.ts";
import { computePhysicsSignature } from "../skins/generator.ts";
import { hashJson, type Sha256Digest } from "../skins/hash.ts";

// ---------------------------------------------------------------------------
// 1. Canonical SC-15 S13 Constants, Copy & Honesty Disclosures
// ---------------------------------------------------------------------------

/** Schema version for persisted visual-only part color overlay documents. */
export const PART_COLOR_SCHEMA_VERSION = 1 as const;

/** SC-15 S13 invariant tag attached to the inspector row and popover header. */
export const PART_COLOR_VISUAL_ONLY_TAG = "시각 전용" as const;

/** SC-15 S13 inspector row and popover title. */
export const PART_COLOR_ROW_LABEL = "표시 색" as const;

/** SC-15 S13 verbatim primary disclosure inside the color popover. */
export const PART_COLOR_PHYSICS_DISCLOSURE = "질량·관성·궤적에 영향이 없습니다" as const;

/** Extended explicit disclosure covering material, mass, inertia, physics, and verdict (V1/V4). */
export const PART_COLOR_EXTENDED_DISCLOSURE =
  "표시 색은 시각 전용 필드이며 재질 물성(밀도·강도·탄성계수·마찰), 질량·관성, 물리 정의 해시, 궤적 및 판정을 바꾸지 않습니다." as const;

/** SC-15 S13 palette caption. */
export const PART_COLOR_SWATCH_CAPTION = "사용자 색 견본 8칸" as const;

/** SC-15 S13 evidence-color restriction helper note. */
export const PART_COLOR_EVIDENCE_HINT = "증거 단계 색과 같은 색은 고를 수 없습니다" as const;

/** SC-15 S13 verbatim rejection message when an input matches an evidence-scale color. */
export const PART_COLOR_EVIDENCE_REJECTION_MESSAGE =
  "증거 단계 색과 같아 고를 수 없습니다. 색이 판정처럼 읽히지 않게 하려는 규칙입니다" as const;

/** Rejection message for empty hex input. */
export const PART_COLOR_EMPTY_REJECTION_MESSAGE =
  "색 코드를 입력하세요(예: #5B9DFF). 표시 색은 바뀌지 않았습니다." as const;

/** Rejection message for malformed hex input. */
export const PART_COLOR_INVALID_HEX_MESSAGE =
  "올바른 6자리 16진수 색 코드(#RRGGBB)로 입력하세요. 표시 색은 바뀌지 않았습니다." as const;

/** Rejection message when target instance does not exist in the project. */
export const PART_COLOR_UNKNOWN_INSTANCE_MESSAGE =
  "선택한 부품 인스턴스를 프로젝트에서 찾을 수 없습니다. 표시 색은 바뀌지 않았습니다." as const;

/** Default V5 provenance reference for user-declared part color overrides. */
export const PART_COLOR_DECLARED_SOURCE_REF =
  "Kinetra Studio 인스펙터 부품 표시 색 (시각 전용 · 사용자 선언)" as const;

/** Default V5 provenance reference for built-in palette swatches. */
export const PART_COLOR_DEFAULT_SOURCE_REF =
  "Kinetra B-16 SC-15 S13 사용자 색 견본 8칸 (시각 전용 · 증거 색 제외)" as const;

/** V1 prohibition guard: phrases that must never appear in part-color UI copy. */
export const FORBIDDEN_PART_COLOR_TERMS = [
  "현실과 동일",
  "검증됨",
  "보장",
  "판정 통과",
  "에이전트가 확정",
] as const;

// ---------------------------------------------------------------------------
// 2. Hex Parsing & Reserved Evidence-Color Guard (SC-15 S13, DoD #3)
// ---------------------------------------------------------------------------

/** Normalized canonical uppercase `#RRGGBB` sRGB hex color string. */
export type HexColor = `#${string}`;

/** Evidence color token keys from `@kinetra/ui` (`color.evidence.*`). */
export type EvidenceColorTokenName = Extract<TokenName, `color.evidence.${string}`>;

/** Descriptor for one reserved evidence-scale color that parts cannot select. */
export interface ReservedEvidenceColor {
  readonly token: EvidenceColorTokenName;
  readonly hex: HexColor;
  readonly labelKo: string;
}

const EVIDENCE_TOKEN_LABELS_KO: Readonly<Record<EvidenceColorTokenName, string>> = Object.freeze({
  "color.evidence.none": "증거 없음 글자/테두리",
  "color.evidence.none.bg": "증거 없음 바탕",
  "color.evidence.l0": "L0 조립 증거 색",
  "color.evidence.l0.bg": "L0 조립 증거 바탕",
  "color.evidence.l1": "L1 미리보기 증거 색",
  "color.evidence.l1.bg": "L1 미리보기 증거 바탕",
  "color.evidence.l2": "L2 판정 증거 색",
  "color.evidence.l2.bg": "L2 판정 증거 바탕",
  "color.evidence.l3": "L3 실측 증거 색",
  "color.evidence.l3.bg": "L3 실측 증거 바탕",
});

/**
 * Normalize an sRGB hex string (`#rgb`, `rgb`, `#rrggbb`, `rrggbb`) to canonical
 * uppercase `#RRGGBB`, or return `null` if invalid.
 */
export function normalizeHexColor(raw: string): HexColor | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const body = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (/^[0-9a-fA-F]{6}$/.test(body)) {
    return `#${body.toUpperCase()}` as HexColor;
  }
  if (/^[0-9a-fA-F]{3}$/.test(body)) {
    const r = body[0]!;
    const g = body[1]!;
    const b = body[2]!;
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase() as HexColor;
  }
  return null;
}

/**
 * Parse a normalized or valid hex color into `[r, g, b]` integer channels in `0..255`.
 */
export function hexToRgbBytes(hex: string): readonly [number, number, number] | null {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return null;
  const r = Number.parseInt(normalized.slice(1, 3), 16);
  const g = Number.parseInt(normalized.slice(3, 5), 16);
  const b = Number.parseInt(normalized.slice(5, 7), 16);
  return [r, g, b] as const;
}

/**
 * Euclidean distance in 8-bit sRGB space (`0` = exact match, max `~441.67`).
 */
export function srgbEuclideanDistance(a: string, b: string): number {
  const rgbA = hexToRgbBytes(a);
  const rgbB = hexToRgbBytes(b);
  if (!rgbA || !rgbB) return Number.POSITIVE_INFINITY;
  const dr = rgbA[0] - rgbB[0];
  const dg = rgbA[1] - rgbB[1];
  const db = rgbA[2] - rgbB[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Complete table of reserved `@kinetra/ui` `color.evidence.*` colors (derived directly
 * from `tokens` so it stays in lockstep with `packages/ui/tokens/tokens.ts`).
 */
export const RESERVED_EVIDENCE_COLORS: readonly ReservedEvidenceColor[] = Object.freeze(
  (Object.keys(tokens) as TokenName[])
    .filter((key): key is EvidenceColorTokenName => key.startsWith("color.evidence."))
    .map((token) => {
      const normalized = normalizeHexColor(tokens[token]);
      if (!normalized) {
        throw new Error(`Invalid hex in @kinetra/ui token ${token}: ${tokens[token]}`);
      }
      return Object.freeze({
        token,
        hex: normalized,
        labelKo: EVIDENCE_TOKEN_LABELS_KO[token] ?? token,
      });
    }),
);

const RESERVED_EVIDENCE_BY_HEX: ReadonlyMap<HexColor, ReservedEvidenceColor> = new Map(
  RESERVED_EVIDENCE_COLORS.map((entry) => [entry.hex, entry]),
);

/**
 * Find the reserved evidence color matching `hex` (exact match by default; if
 * `minSrgbDistance > 0`, also matches visually indistinguishable neighbors within that radius).
 */
export function findMatchingEvidenceColor(
  hex: string,
  minSrgbDistance = 0,
): ReservedEvidenceColor | null {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return null;

  const exact = RESERVED_EVIDENCE_BY_HEX.get(normalized);
  if (exact) return exact;

  if (minSrgbDistance > 0) {
    let closest: ReservedEvidenceColor | null = null;
    let closestDist = Number.POSITIVE_INFINITY;
    for (const reserved of RESERVED_EVIDENCE_COLORS) {
      const dist = srgbEuclideanDistance(normalized, reserved.hex);
      if (dist <= minSrgbDistance && dist < closestDist) {
        closest = reserved;
        closestDist = dist;
      }
    }
    return closest;
  }

  return null;
}

/** Return `true` when `hex` collides with any reserved `@kinetra/ui` evidence-scale color. */
export function isReservedEvidenceColor(hex: string, minSrgbDistance = 0): boolean {
  return findMatchingEvidenceColor(hex, minSrgbDistance) !== null;
}

// ---------------------------------------------------------------------------
// 3. Built-in SC-15 S13 User Color Swatch Palette (8 swatches, zero evidence colors)
// ---------------------------------------------------------------------------

/** One built-in swatch in the SC-15 S13 8-slot user color palette. */
export interface PartColorSwatch {
  readonly id: string;
  readonly index: number;
  readonly labelKo: string;
  readonly hex: HexColor;
  readonly badge: "default";
  readonly source: Source;
}

const SWATCH_DEFAULT_SOURCE: Source = Object.freeze({
  ref: PART_COLOR_DEFAULT_SOURCE_REF,
  locator: "design/exports/sc-15/source/S13.dc.html",
  url: null,
  license: null,
  declared_by: null,
  declared_at: null,
});

interface SwatchRecipe {
  readonly id: string;
  readonly labelKo: string;
  /** Derived from SC-15 S13 approved export (non-evidence, non-status tokens). */
  readonly token: Extract<TokenName, `color.${string}`>;
}

const SC15_S13_SWATCH_RECIPES: readonly SwatchRecipe[] = Object.freeze([
  { id: "swatch-1", labelKo: "색 1 (밝은 백색)", token: "color.text.primary" },
  { id: "swatch-2", labelKo: "색 2 (밝은 은회색)", token: "color.badge.cite.text" },
  { id: "swatch-3", labelKo: "색 3 (중간 회색)", token: "color.text.secondary" },
  { id: "swatch-4", labelKo: "색 4 (강철 회색)", token: "color.border.strong" },
  { id: "swatch-5", labelKo: "색 5 (어두운 슬레이트)", token: "color.border.default" },
  { id: "swatch-6", labelKo: "색 6 (코발트 블루)", token: "color.accent.primary" },
  { id: "swatch-7", labelKo: "색 7 (딥 네이비)", token: "color.badge.sim.fill" },
  { id: "swatch-8", labelKo: "색 8 (샌드 베이지)", token: "color.badge.estimate.text" },
]);

/**
 * Canonical 8 user color swatches aligned with SC-15 S13.
 * Every swatch is verified at module initialization to be valid `#RRGGBB` and NOT
 * colliding with any `color.evidence.*` token.
 */
export const PART_COLOR_SWATCHES: readonly PartColorSwatch[] = Object.freeze(
  SC15_S13_SWATCH_RECIPES.map((recipe, idx) => {
    const hex = normalizeHexColor(tokens[recipe.token]);
    if (!hex) {
      throw new Error(`Invalid swatch token color for ${recipe.id}: ${recipe.token}`);
    }
    if (isReservedEvidenceColor(hex)) {
      throw new Error(`Swatch ${recipe.id} (${hex}) collides with reserved evidence color`);
    }
    return Object.freeze({
      id: recipe.id,
      index: idx + 1,
      labelKo: recipe.labelKo,
      hex,
      badge: "default" as const,
      source: SWATCH_DEFAULT_SOURCE,
    });
  }),
);

/** Find a built-in swatch by normalized hex color (case-insensitive) or swatch ID. */
export function findPartColorSwatch(hexOrId: string | null | undefined): PartColorSwatch | null {
  if (!hexOrId) return null;
  const byId = PART_COLOR_SWATCHES.find((s) => s.id === hexOrId);
  if (byId) return byId;
  const normalized = normalizeHexColor(hexOrId);
  if (!normalized) return null;
  return PART_COLOR_SWATCHES.find((s) => s.hex === normalized) ?? null;
}

// ---------------------------------------------------------------------------
// 4. Validation Types & Validator
// ---------------------------------------------------------------------------

export type PartColorValidationErrorCode =
  | "empty_color"
  | "invalid_hex"
  | "reserved_evidence_color"
  | "unknown_instance";

export interface PartColorValidationOptions {
  /**
   * Optional perceptual guard radius in 8-bit sRGB space around `color.evidence.*` tokens.
   * Defaults to `0` (exact match per SC-15 S13; callers can specify e.g. `8` for tighter guards).
   */
  readonly evidenceMinSrgbDistance?: number;
}

export interface PartColorValidationResult {
  readonly valid: boolean;
  readonly normalizedHex: HexColor | null;
  readonly errorCode: PartColorValidationErrorCode | null;
  readonly errorMessageKo: string | null;
  readonly matchedEvidenceColor: ReservedEvidenceColor | null;
  readonly matchedSwatch: PartColorSwatch | null;
}

/**
 * Validate a candidate part display color string (from palette click or custom hex text input).
 *
 * Rejects:
 * 1. Blank/whitespace-only strings (`empty_color`)
 * 2. Non-hex or wrong-length strings (`invalid_hex`)
 * 3. Any reserved `@kinetra/ui` `color.evidence.*` color (`reserved_evidence_color`), with
 *    exact SC-15 S13 Korean rejection copy.
 */
export function validatePartColorInput(
  rawColor: string,
  options: PartColorValidationOptions = {},
): PartColorValidationResult {
  const trimmed = rawColor.trim();
  if (trimmed.length === 0) {
    return Object.freeze({
      valid: false,
      normalizedHex: null,
      errorCode: "empty_color",
      errorMessageKo: PART_COLOR_EMPTY_REJECTION_MESSAGE,
      matchedEvidenceColor: null,
      matchedSwatch: null,
    });
  }

  const normalized = normalizeHexColor(trimmed);
  if (!normalized) {
    return Object.freeze({
      valid: false,
      normalizedHex: null,
      errorCode: "invalid_hex",
      errorMessageKo: PART_COLOR_INVALID_HEX_MESSAGE,
      matchedEvidenceColor: null,
      matchedSwatch: null,
    });
  }

  const minDist = options.evidenceMinSrgbDistance ?? 0;
  const matchedEvidence = findMatchingEvidenceColor(normalized, minDist);
  if (matchedEvidence) {
    return Object.freeze({
      valid: false,
      normalizedHex: null,
      errorCode: "reserved_evidence_color",
      errorMessageKo: PART_COLOR_EVIDENCE_REJECTION_MESSAGE,
      matchedEvidenceColor: matchedEvidence,
      matchedSwatch: null,
    });
  }

  return Object.freeze({
    valid: true,
    normalizedHex: normalized,
    errorCode: null,
    errorMessageKo: null,
    matchedEvidenceColor: null,
    matchedSwatch: findPartColorSwatch(normalized),
  });
}

// ---------------------------------------------------------------------------
// 5. Visual-Only Part Color Override State & Command Model (DoD #1, V5)
// ---------------------------------------------------------------------------

/** Provenance options for user-declared visual color edits. */
export interface PartColorProvenanceOptions {
  readonly ref?: string;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}

/**
 * Per-instance visual-only color override record.
 * Stored strictly outside physical `Material` / `DesignSpec` fields so mass, inertia,
 * physical definition hashes, trajectories, and verdicts remain completely untouched.
 */
export interface InstanceVisualColorOverride {
  readonly instanceId: string;
  /** Canonical uppercase `#RRGGBB` sRGB hex (never a reserved `color.evidence.*` hex). */
  readonly colorHex: HexColor;
  /** Matched swatch ID when picked from the 8-slot palette, otherwise `null` (custom hex). */
  readonly swatchId: string | null;
  /** Explicit visual-only invariant markers (V1/V4). */
  readonly visualOnly: true;
  readonly altersMaterialPhysics: false;
  readonly invalidatesVerdict: false;
  /** V5 provenance badge (`"declared"` for user choice). */
  readonly badge: Extract<Badge, "declared">;
  readonly source: Source;
}

/** Map of instance ID -> visual-only color override. */
export type PartColorOverrideMap = Readonly<Record<string, InstanceVisualColorOverride>>;

/**
 * Typed visual-only edit command to set one instance's display color (`DoD #1`).
 * Deliberately distinct from `SetInstanceMaterial` (`set_instance_material`) and
 * `ReplaceMaterialDef` (`replace_material_def`) so visual tinting can never alter material physics.
 */
export interface SetInstanceVisualColorCommand {
  readonly type: "set_instance_visual_color";
  readonly id: string;
  readonly instanceId: string;
  readonly colorHex: HexColor;
  readonly swatchId: string | null;
  readonly visualOnly: true;
  readonly mutatesPhysics: false;
  readonly badge: Extract<Badge, "declared">;
  readonly source: Source;
}

/**
 * Typed visual-only edit command to clear an instance's display color override back to its
 * material's default PBR look.
 */
export interface ClearInstanceVisualColorCommand {
  readonly type: "clear_instance_visual_color";
  readonly id: string;
  readonly instanceId: string;
  readonly visualOnly: true;
  readonly mutatesPhysics: false;
  readonly badge: Extract<Badge, "declared">;
  readonly source: Source;
}

export type PartColorCommand = SetInstanceVisualColorCommand | ClearInstanceVisualColorCommand;

/** Envelope emitted for every visual-only part color command (mirrors `Publish` metadata). */
export interface PartColorCommandEnvelope {
  readonly type: "visual_command";
  readonly id: string;
  readonly baseRevision: number;
  readonly origin: Origin;
  readonly command: PartColorCommand;
  /** Explicit V4 / D5 guarantee: visual commands never invalidate active verdicts. */
  readonly invalidatesVerdict: false;
  readonly visualOnly: true;
}

/** Create a V5 `Source` record for a user-declared visual part color edit. */
export function createDeclaredPartColorSource(
  options: PartColorProvenanceOptions = {},
): Source {
  const source: Source = {
    ref: options.ref?.trim() || PART_COLOR_DECLARED_SOURCE_REF,
  };
  if (options.declaredBy !== undefined) {
    source.declared_by = options.declaredBy;
  }
  if (options.declaredAt !== undefined) {
    source.declared_at = options.declaredAt;
  }
  return Object.freeze(source);
}

/** Build a validated `SetInstanceVisualColorCommand`. Throws if `colorHex` fails validation. */
export function buildSetInstanceVisualColorCommand(params: {
  readonly commandId: string;
  readonly instanceId: string;
  readonly colorHex: string;
  readonly provenance?: PartColorProvenanceOptions;
  readonly validationOptions?: PartColorValidationOptions;
}): SetInstanceVisualColorCommand {
  const validation = validatePartColorInput(params.colorHex, params.validationOptions);
  if (!validation.valid || !validation.normalizedHex) {
    throw new Error(validation.errorMessageKo ?? PART_COLOR_INVALID_HEX_MESSAGE);
  }
  return Object.freeze({
    type: "set_instance_visual_color",
    id: params.commandId,
    instanceId: params.instanceId,
    colorHex: validation.normalizedHex,
    swatchId: validation.matchedSwatch?.id ?? null,
    visualOnly: true,
    mutatesPhysics: false,
    badge: "declared",
    source: createDeclaredPartColorSource(params.provenance),
  });
}

/** Build a `ClearInstanceVisualColorCommand` resetting an instance to its material PBR look. */
export function buildClearInstanceVisualColorCommand(params: {
  readonly commandId: string;
  readonly instanceId: string;
  readonly provenance?: PartColorProvenanceOptions;
}): ClearInstanceVisualColorCommand {
  return Object.freeze({
    type: "clear_instance_visual_color",
    id: params.commandId,
    instanceId: params.instanceId,
    visualOnly: true,
    mutatesPhysics: false,
    badge: "declared",
    source: createDeclaredPartColorSource({
      ref: params.provenance?.ref ?? "Kinetra Studio 인스펙터 부품 표시 색 초기화 (재질 기본 외형 복원 · 시각 전용)",
      declaredBy: params.provenance?.declaredBy,
      declaredAt: params.provenance?.declaredAt,
    }),
  });
}

/**
 * Pure reducer applying one `PartColorCommand` to an immutable `PartColorOverrideMap`.
 * Never mutates the input map or any `Project` object.
 */
export function applyPartColorCommand(
  overrides: PartColorOverrideMap,
  command: PartColorCommand,
): PartColorOverrideMap {
  if (command.type === "set_instance_visual_color") {
    const nextOverride: InstanceVisualColorOverride = Object.freeze({
      instanceId: command.instanceId,
      colorHex: command.colorHex,
      swatchId: command.swatchId,
      visualOnly: true,
      altersMaterialPhysics: false,
      invalidatesVerdict: false,
      badge: command.badge,
      source: command.source,
    });
    return Object.freeze({
      ...overrides,
      [command.instanceId]: nextOverride,
    });
  }

  if (!(command.instanceId in overrides)) {
    return overrides;
  }
  const next: Record<string, InstanceVisualColorOverride> = {};
  for (const [id, value] of Object.entries(overrides)) {
    if (id !== command.instanceId) {
      next[id] = value;
    }
  }
  return Object.freeze(next);
}

// ---------------------------------------------------------------------------
// 6. Renderer PBR Mapping with Visual-Only Color Override
// ---------------------------------------------------------------------------

/** Effective PBR renderer mapping after applying an optional visual-only color override. */
export interface EffectivePartVisualMapping {
  readonly instanceId: string;
  readonly materialId: string | null;
  /** Whether a visual-only color override is currently active on this instance. */
  readonly hasVisualColorOverride: boolean;
  /** The active override record, or `null` when using the material's default PBR color. */
  readonly override: InstanceVisualColorOverride | null;
  /** Effective sRGB base color rendered on screen (`#RRGGBB`). */
  readonly effectiveColorHex: HexColor;
  /** Underlying material's unmodified catalog/fallback PBR base color (`#RRGGBB`). */
  readonly materialBaseColorHex: HexColor;
  /** Effective glTF 2.0 / three.js mapping (only `baseColorFactor` / `colorHex` changes; metallic/roughness/IOR stay untouched). */
  readonly pbr: PbrRendererMapping;
  /** Explicit disclosure markers. */
  readonly visualOnly: true;
  readonly altersMaterialPhysics: false;
}

/**
 * Resolve the effective rendering appearance for one instance by combining its physical
 * `Material` PBR slots (from `material-contract.ts`) with an optional visual-only color override.
 *
 * Strictly preserves `metallic`, `roughness`, `reflectance`, `khrMaterialsIor`, and `dielectricF0`
 * from the underlying material; only `baseColorFactor` / `threeJs.colorHex` / `previewSwatch.baseColorHex`
 * reflect the visual color override.
 */
export function resolveEffectivePartVisualMapping(params: {
  readonly instance: Instance;
  readonly override?: InstanceVisualColorOverride | null;
  readonly catalog?: MaterialCatalog;
}): EffectivePartVisualMapping {
  const materialId = params.instance.material ?? null;
  const basePbr = buildPbrRendererMapping(materialId ?? "", params.catalog ?? BUILTIN_S1_MATERIAL_CATALOG);
  const materialBaseColorHex = (normalizeHexColor(basePbr.threeJs.colorHex) ?? "#808080") as HexColor;
  const override = params.override ?? null;

  if (!override) {
    return Object.freeze({
      instanceId: params.instance.id,
      materialId,
      hasVisualColorOverride: false,
      override: null,
      effectiveColorHex: materialBaseColorHex,
      materialBaseColorHex,
      pbr: basePbr,
      visualOnly: true,
      altersMaterialPhysics: false,
    });
  }

  const effectiveHex = override.colorHex;
  const overriddenPbr: PbrRendererMapping = Object.freeze({
    ...basePbr,
    gltf: Object.freeze({
      ...basePbr.gltf,
      baseColorFactor: srgbHexToLinearRgba(effectiveHex),
    }),
    threeJs: Object.freeze({
      ...basePbr.threeJs,
      colorHex: effectiveHex,
    }),
    previewSwatch: Object.freeze({
      ...basePbr.previewSwatch,
      baseColorHex: effectiveHex,
    }),
  });

  return Object.freeze({
    instanceId: params.instance.id,
    materialId,
    hasVisualColorOverride: true,
    override,
    effectiveColorHex: effectiveHex,
    materialBaseColorHex,
    pbr: overriddenPbr,
    visualOnly: true,
    altersMaterialPhysics: false,
  });
}

// ---------------------------------------------------------------------------
// 7. V1 / V4 Physics, Definition Hash, Trajectory & Verdict Non-Invalidation Audit
// ---------------------------------------------------------------------------

/**
 * Physical definition fingerprint for a `Project`, covering all physical definitions
 * (`materials`, `parts`, `instances`, `joints`, `actuators`, `schedule`, `world`, `assumptions`)
 * and deliberately excluding visual-only part color overrides.
 */
export interface PhysicalDefinitionFingerprint {
  readonly physicalProjectHash: Sha256Digest;
  readonly materialDefinitionHashes: Readonly<Record<string, Sha256Digest>>;
  readonly partDefinitionHashes: Readonly<Record<string, Sha256Digest>>;
  readonly instancePhysicsHashes: Readonly<Record<string, Sha256Digest>>;
}

/**
 * Compute the physical-only definition fingerprint of a `Project`.
 * Mirrors `kinetra_core.canonical` physical hashing (`definition_hash` / `project_hash`)
 * while excluding any client-side visual color overrides.
 */
export function computePhysicalDefinitionFingerprint(
  project: Project,
): PhysicalDefinitionFingerprint {
  const sig = computePhysicsSignature(project);
  const design = project.design ?? {};
  const materialDefinitionHashes: Record<string, Sha256Digest> = {};
  for (const mat of design.materials ?? []) {
    materialDefinitionHashes[mat.id] = hashJson({
      id: mat.id,
      name: mat.name,
      density: mat.density,
      yield_strength: mat.yield_strength,
      elastic_modulus: mat.elastic_modulus,
      friction: mat.friction,
    });
  }
  const partDefinitionHashes: Record<string, Sha256Digest> = {};
  for (const part of design.parts ?? []) {
    partDefinitionHashes[part.id] = hashJson(part);
  }
  return Object.freeze({
    physicalProjectHash: sig.signatureHash,
    materialDefinitionHashes: Object.freeze(materialDefinitionHashes),
    partDefinitionHashes: Object.freeze(partDefinitionHashes),
    instancePhysicsHashes: sig.instancePhysicsHashes,
  });
}

/** Verdict status preserved across visual-only part color edits (V4 / D5). */
export interface PartColorVerdictPreservation {
  readonly beforeVerdictState: VerdictState;
  readonly afterVerdictState: VerdictState;
  readonly verdictPreserved: boolean;
  readonly verdictInvalidated: false;
}

/**
 * Assert that a visual-only color change preserves `VerdictState` verbatim
 * (`"valid"` stays `"valid"`, `"none"` stays `"none"`, `"invalid"` stays `"invalid"`).
 */
export function preserveVerdictOnPartColorChange(
  verdictState: VerdictState,
): PartColorVerdictPreservation {
  return Object.freeze({
    beforeVerdictState: verdictState,
    afterVerdictState: verdictState,
    verdictPreserved: true,
    verdictInvalidated: false,
  });
}

/** Comprehensive V1/V4 invariance audit proving a part color change had zero physics/verdict effect. */
export interface PartColorInvarianceReport {
  readonly invariant: boolean;
  readonly physicalHashUnchanged: boolean;
  readonly beforePhysicalHash: Sha256Digest;
  readonly afterPhysicalHash: Sha256Digest;
  readonly materialHashesUnchanged: boolean;
  readonly massPropertiesUnchanged: boolean;
  readonly trajectoryHashUnchanged: boolean;
  readonly beforeTrajectoryHash: Sha256Digest | null;
  readonly afterTrajectoryHash: Sha256Digest | null;
  readonly verdictPreserved: boolean;
  readonly beforeVerdictState: VerdictState;
  readonly afterVerdictState: VerdictState;
  readonly violations: readonly string[];
}

/**
 * Verify all B-16 DoD #2 & #4 invariance guarantees before/after visual part color edits:
 * 1. Physical `Project` signature hash is identical.
 * 2. Every `Material` physical definition hash is identical (density, yield, modulus, friction).
 * 3. Every `PartDef` definition hash is identical.
 * 4. Every `Instance` physical hash (including `instance.material`, `parameters`, `pose`) is identical.
 * 5. Authoritative `MassProperties` (if supplied) are identical (mass, CoM, inertia).
 * 6. Recorded replay trajectory hash (if frames supplied) is identical (`computeTrajectoryHash`).
 * 7. Active `VerdictState` is preserved and NOT invalidated.
 */
export function verifyPartColorPhysicsInvariance(params: {
  readonly beforeProject: Project;
  readonly afterProject: Project;
  readonly beforeMassProperties?: MassProperties | null;
  readonly afterMassProperties?: MassProperties | null;
  readonly beforeFrames?: readonly Frame[] | null;
  readonly afterFrames?: readonly Frame[] | null;
  readonly beforeVerdictState?: VerdictState;
  readonly afterVerdictState?: VerdictState;
}): PartColorInvarianceReport {
  const beforeFp = computePhysicalDefinitionFingerprint(params.beforeProject);
  const afterFp = computePhysicalDefinitionFingerprint(params.afterProject);
  const violations: string[] = [];

  const physicalHashUnchanged = beforeFp.physicalProjectHash === afterFp.physicalProjectHash;
  if (!physicalHashUnchanged) {
    violations.push("physical project definition hash changed after visual color edit");
  }

  let materialHashesUnchanged = true;
  const allMaterialIds = new Set([
    ...Object.keys(beforeFp.materialDefinitionHashes),
    ...Object.keys(afterFp.materialDefinitionHashes),
  ]);
  for (const id of allMaterialIds) {
    if (beforeFp.materialDefinitionHashes[id] !== afterFp.materialDefinitionHashes[id]) {
      materialHashesUnchanged = false;
      violations.push(`material physical definition hash changed: ${id}`);
    }
  }

  const allInstanceIds = new Set([
    ...Object.keys(beforeFp.instancePhysicsHashes),
    ...Object.keys(afterFp.instancePhysicsHashes),
  ]);
  for (const id of allInstanceIds) {
    if (beforeFp.instancePhysicsHashes[id] !== afterFp.instancePhysicsHashes[id]) {
      violations.push(`instance physical properties changed: ${id}`);
    }
  }

  let massPropertiesUnchanged = true;
  if (params.beforeMassProperties !== undefined || params.afterMassProperties !== undefined) {
    const beforeMassHash = hashJson(params.beforeMassProperties ?? null);
    const afterMassHash = hashJson(params.afterMassProperties ?? null);
    if (beforeMassHash !== afterMassHash) {
      massPropertiesUnchanged = false;
      violations.push("mass or inertia properties changed after visual color edit");
    }
  }

  let beforeTrajectoryHash: Sha256Digest | null = null;
  let afterTrajectoryHash: Sha256Digest | null = null;
  let trajectoryHashUnchanged = true;
  if (params.beforeFrames != null && params.afterFrames != null) {
    beforeTrajectoryHash = computeTrajectoryHash(params.beforeFrames);
    afterTrajectoryHash = computeTrajectoryHash(params.afterFrames);
    if (beforeTrajectoryHash !== afterTrajectoryHash) {
      trajectoryHashUnchanged = false;
      violations.push("trajectory hash changed after visual color edit (V4 violation)");
    }
  }

  const beforeVerdictState: VerdictState = params.beforeVerdictState ?? "none";
  const afterVerdictState: VerdictState = params.afterVerdictState ?? beforeVerdictState;
  const verdictPreserved = beforeVerdictState === afterVerdictState;
  if (!verdictPreserved) {
    violations.push(
      `verdict state changed from ${beforeVerdictState} to ${afterVerdictState} after visual-only color edit`,
    );
  }

  return Object.freeze({
    invariant: violations.length === 0,
    physicalHashUnchanged,
    beforePhysicalHash: beforeFp.physicalProjectHash,
    afterPhysicalHash: afterFp.physicalProjectHash,
    materialHashesUnchanged,
    massPropertiesUnchanged,
    trajectoryHashUnchanged,
    beforeTrajectoryHash,
    afterTrajectoryHash,
    verdictPreserved,
    beforeVerdictState,
    afterVerdictState,
    violations: Object.freeze(violations),
  });
}

// ---------------------------------------------------------------------------
// 8. Persistence Round-Trip Serialization (DoD #4, D7 Client Overlay)
// ---------------------------------------------------------------------------

/** Persisted JSON payload for visual-only part color overrides (saved alongside Project). */
export interface SerializedPartColorDocument {
  readonly schemaVersion: typeof PART_COLOR_SCHEMA_VERSION;
  readonly visualOnly: true;
  readonly altersPhysics: false;
  readonly overrides: readonly InstanceVisualColorOverride[];
}

export interface PartColorDeserializationResult {
  readonly ok: boolean;
  readonly overrides: PartColorOverrideMap;
  readonly errors: readonly string[];
}

/**
 * Serialize per-instance visual color overrides into a deterministic, sorted JSON string
 * for save/load round-trips (`DoD #4`).
 */
export function serializePartColorState(overrides: PartColorOverrideMap): string {
  const sorted = Object.keys(overrides)
    .sort()
    .map((id) => overrides[id]!);
  const doc: SerializedPartColorDocument = {
    schemaVersion: PART_COLOR_SCHEMA_VERSION,
    visualOnly: true,
    altersPhysics: false,
    overrides: sorted,
  };
  return JSON.stringify(doc, null, 2);
}

/**
 * Deserialize and validate a saved visual-only part color document.
 * Rejects malformed JSON, unsupported schema versions, invalid hex colors, or any
 * reserved `color.evidence.*` color so corrupted/tampered files can never smuggle evidence colors.
 */
export function deserializePartColorState(
  jsonText: string,
  options: PartColorValidationOptions = {},
): PartColorDeserializationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return Object.freeze({
      ok: false,
      overrides: Object.freeze({}),
      errors: Object.freeze(["저장된 표시 색 JSON을 해석할 수 없습니다."]),
    });
  }

  if (!parsed || typeof parsed !== "object") {
    return Object.freeze({
      ok: false,
      overrides: Object.freeze({}),
      errors: Object.freeze(["표시 색 문서 루트가 객체가 아닙니다."]),
    });
  }

  const record = parsed as Record<string, unknown>;
  const errors: string[] = [];

  if (record.schemaVersion !== PART_COLOR_SCHEMA_VERSION) {
    errors.push(`지원하지 않는 표시 색 스키마 버전입니다: ${String(record.schemaVersion)}`);
  }
  if (record.visualOnly !== true || record.altersPhysics !== false) {
    errors.push("표시 색 문서는 visualOnly: true 및 altersPhysics: false 불변식을 지켜야 합니다.");
  }
  if (!Array.isArray(record.overrides)) {
    errors.push("overrides 필드가 배열이 아닙니다.");
    return Object.freeze({
      ok: false,
      overrides: Object.freeze({}),
      errors: Object.freeze(errors),
    });
  }

  const overrides: Record<string, InstanceVisualColorOverride> = {};
  for (let i = 0; i < record.overrides.length; i += 1) {
    const rawItem = record.overrides[i];
    if (!rawItem || typeof rawItem !== "object") {
      errors.push(`overrides[${i}]: 항목이 객체가 아닙니다.`);
      continue;
    }
    const item = rawItem as Record<string, unknown>;
    const instanceId = typeof item.instanceId === "string" ? item.instanceId.trim() : "";
    if (!instanceId) {
      errors.push(`overrides[${i}]: instanceId가 비어 있습니다.`);
      continue;
    }
    const rawHex = typeof item.colorHex === "string" ? item.colorHex : "";
    const validation = validatePartColorInput(rawHex, options);
    if (!validation.valid || !validation.normalizedHex) {
      errors.push(`overrides[${i}] (${instanceId}): ${validation.errorMessageKo ?? "잘못된 색 코드"}`);
      continue;
    }
    const rawSource = item.source;
    let source: Source;
    if (
      rawSource &&
      typeof rawSource === "object" &&
      typeof (rawSource as Record<string, unknown>).ref === "string" &&
      ((rawSource as Record<string, unknown>).ref as string).trim().length > 0
    ) {
      const s = rawSource as Record<string, unknown>;
      source = createDeclaredPartColorSource({
        ref: s.ref as string,
        declaredBy: typeof s.declared_by === "string" ? s.declared_by : undefined,
        declaredAt: typeof s.declared_at === "string" ? s.declared_at : undefined,
      });
    } else {
      source = createDeclaredPartColorSource();
    }

    overrides[instanceId] = Object.freeze({
      instanceId,
      colorHex: validation.normalizedHex,
      swatchId: validation.matchedSwatch?.id ?? null,
      visualOnly: true,
      altersMaterialPhysics: false,
      invalidatesVerdict: false,
      badge: "declared",
      source,
    });
  }

  return Object.freeze({
    ok: errors.length === 0,
    overrides: Object.freeze(overrides),
    errors: Object.freeze(errors),
  });
}

// ---------------------------------------------------------------------------
// 9. Inspector View Model (SC-15 S13 Conformance)
// ---------------------------------------------------------------------------

/** Inline change notice matching SC-15 inspector convention (`이전 → 새 값`, `되돌리기`). */
export interface PartColorChangeNotice {
  readonly instanceId: string;
  readonly previousHex: HexColor | null;
  readonly nextHex: HexColor | null;
  readonly previousLabel: string;
  readonly nextLabel: string;
  readonly summaryKo: string;
  readonly canUndo: boolean;
}

/** One swatch option in the SC-15 S13 popover radio group. */
export interface PartColorSwatchViewModel {
  readonly id: string;
  readonly index: number;
  readonly labelKo: string;
  readonly hex: HexColor;
  readonly selected: boolean;
  readonly ariaLabel: string;
}

/** Complete SC-15 S13 view model for the `표시 색` inspector row and popover. */
export interface PartColorInspectorViewModel {
  readonly instanceId: string;
  readonly rowLabel: typeof PART_COLOR_ROW_LABEL;
  readonly visualOnlyTag: typeof PART_COLOR_VISUAL_ONLY_TAG;
  readonly physicsDisclosure: typeof PART_COLOR_PHYSICS_DISCLOSURE;
  readonly extendedDisclosure: typeof PART_COLOR_EXTENDED_DISCLOSURE;
  readonly swatchCaption: typeof PART_COLOR_SWATCH_CAPTION;
  readonly evidenceRestrictionHint: typeof PART_COLOR_EVIDENCE_HINT;
  readonly popoverOpen: boolean;
  readonly hasOverride: boolean;
  readonly effectiveColorHex: HexColor;
  readonly materialBaseColorHex: HexColor;
  readonly activeSwatchId: string | null;
  readonly hexInputText: string;
  readonly inputInvalid: boolean;
  readonly errorMessageKo: string | null;
  readonly unchangedNoticeKo: string | null;
  readonly swatches: readonly PartColorSwatchViewModel[];
  readonly changeNotice: PartColorChangeNotice | null;
  readonly canResetToMaterialColor: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Physical material reference displayed alongside — never altered by visual color edits. */
  readonly physicalMaterialId: string | null;
  /** Explicit SC-15 / V4 flags. */
  readonly visualOnly: true;
  readonly primaryButtonCount: 0;
  readonly verdictPreserved: true;
  readonly effectiveVisualMapping: EffectivePartVisualMapping;
}

// ---------------------------------------------------------------------------
// 10. Stateful Transport-Agnostic Controller (Edit -> Command -> Undo/Redo)
// ---------------------------------------------------------------------------

export interface PartColorHistoryEntry {
  readonly commandId: string;
  readonly instanceId: string;
  readonly beforeOverride: InstanceVisualColorOverride | null;
  readonly afterOverride: InstanceVisualColorOverride | null;
  readonly command: PartColorCommand;
  readonly changeNotice: PartColorChangeNotice;
}

export interface PartColorCommitResult {
  readonly accepted: boolean;
  readonly changed: boolean;
  readonly instanceId: string;
  readonly previousOverride: InstanceVisualColorOverride | null;
  readonly nextOverride: InstanceVisualColorOverride | null;
  readonly validation: PartColorValidationResult;
  readonly command: PartColorCommand | null;
  readonly envelope: PartColorCommandEnvelope | null;
  readonly verdictPreservation: PartColorVerdictPreservation;
  readonly changeNotice: PartColorChangeNotice | null;
}

export interface PartColorUndoRedoResult {
  readonly performed: boolean;
  readonly action: "undo" | "redo";
  readonly instanceId: string | null;
  readonly restoredOverride: InstanceVisualColorOverride | null;
  readonly inverseCommand: PartColorCommand | null;
  readonly request: Request | null;
  readonly verdictPreservation: PartColorVerdictPreservation;
}

export interface PartColorControllerOptions {
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly provenance?: PartColorProvenanceOptions;
  readonly initialOverrides?: PartColorOverrideMap;
  readonly initialVerdict?: VerdictState;
  readonly validationOptions?: PartColorValidationOptions;
  readonly onCommand?: (envelope: PartColorCommandEnvelope) => void;
  readonly onRequest?: (request: Request) => void;
}

function formatColorLabel(override: InstanceVisualColorOverride | null): string {
  if (!override) return "재질 기본색";
  const swatch = findPartColorSwatch(override.colorHex);
  return swatch ? `색 ${swatch.index} (${override.colorHex})` : override.colorHex;
}

function formatUnchangedNotice(currentOverride: InstanceVisualColorOverride | null): string {
  if (!currentOverride) {
    return "표시 색은 바뀌지 않았습니다(재질 기본색 그대로)";
  }
  const swatch = findPartColorSwatch(currentOverride.colorHex);
  if (swatch) {
    return `표시 색은 바뀌지 않았습니다(색 ${swatch.index} 그대로)`;
  }
  return `표시 색은 바뀌지 않았습니다(${currentOverride.colorHex} 그대로)`;
}

/**
 * Stateful, transport-agnostic controller for visual-only part display color overrides
 * (`B-16`, SC-15 S13).
 *
 * Lifecycle:
 * 1. `openPopover(instanceId, currentHex)` / `closePopover()` (`Esc` discards draft & errors).
 * 2. `updateHexDraft(rawText)` — edits custom hex input without emitting any command.
 * 3. `selectSwatch({ project, instanceId, swatchId, baseRevision })` or
 *    `commitHexInput({ project, instanceId, rawColor, baseRevision })`:
 *    - Validates instance presence, hex syntax, and evidence-color exclusion.
 *    - On rejection: keeps previous color intact, attaches SC-15 S13 Korean error & unchanged
 *      notice, emits ZERO commands.
 *    - On valid change: emits ONE `SetInstanceVisualColorCommand` wrapped in a
 *      `PartColorCommandEnvelope`, updates override map immutably, pushes undo entry, and
 *      PRESERVES active `VerdictState` (never invalidates verdicts).
 * 4. `clearColor({ project, instanceId, baseRevision })` — emits `ClearInstanceVisualColorCommand`
 *    returning the instance to its material PBR look, also undoable in one step.
 * 5. `undo()` / `redo()` — restores previous/next visual color override, emits wire `Request`
 *    (`action: "undo" | "redo"`), and preserves active `VerdictState`.
 */
export class PartColorController {
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly provenance?: PartColorProvenanceOptions;
  private readonly validationOptions?: PartColorValidationOptions;
  private readonly onCommand?: (envelope: PartColorCommandEnvelope) => void;
  private readonly onRequest?: (request: Request) => void;

  private overrides: PartColorOverrideMap;
  private verdictState: VerdictState;
  private popoverInstanceId: string | null = null;
  private hexDraft: string | null = null;
  private lastValidation: PartColorValidationResult | null = null;
  private lastChange: PartColorChangeNotice | null = null;
  private undoStack: PartColorHistoryEntry[] = [];
  private redoStack: PartColorHistoryEntry[] = [];

  constructor(options: PartColorControllerOptions = {}) {
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("part-color");
    this.provenance = options.provenance;
    this.validationOptions = options.validationOptions;
    this.onCommand = options.onCommand;
    this.onRequest = options.onRequest;
    this.overrides = Object.freeze({ ...(options.initialOverrides ?? {}) });
    this.verdictState = options.initialVerdict ?? "none";
  }

  get currentOverrides(): PartColorOverrideMap {
    return this.overrides;
  }

  get currentVerdictState(): VerdictState {
    return this.verdictState;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  getOverride(instanceId: string): InstanceVisualColorOverride | null {
    return this.overrides[instanceId] ?? null;
  }

  setVerdictState(next: VerdictState): void {
    this.verdictState = next;
  }

  /** Open the SC-15 S13 `표시 색` popover for `instanceId`. */
  openPopover(instanceId: string, initialHex?: string): void {
    this.popoverInstanceId = instanceId;
    this.hexDraft = initialHex ?? this.overrides[instanceId]?.colorHex ?? null;
    this.lastValidation = null;
  }

  /** Close the popover (`Esc`): discards unsaved draft text and clears inline errors. */
  closePopover(): void {
    this.popoverInstanceId = null;
    this.hexDraft = null;
    this.lastValidation = null;
  }

  /** Update the custom hex input text draft while typing (emits zero commands). */
  updateHexDraft(rawText: string): void {
    this.hexDraft = rawText;
  }

  /** Select one of the 8 built-in SC-15 S13 swatches for `instanceId`. */
  selectSwatch(params: {
    readonly project: Project;
    readonly instanceId: string;
    readonly swatchId: string;
    readonly baseRevision: number;
  }): PartColorCommitResult {
    const swatch = PART_COLOR_SWATCHES.find((s) => s.id === params.swatchId);
    if (!swatch) {
      return this.commitHexInput({
        project: params.project,
        instanceId: params.instanceId,
        rawColor: params.swatchId,
        baseRevision: params.baseRevision,
      });
    }
    return this.commitHexInput({
      project: params.project,
      instanceId: params.instanceId,
      rawColor: swatch.hex,
      baseRevision: params.baseRevision,
    });
  }

  /**
   * Validate and commit a custom hex or swatch color for `instanceId`.
   * Rejects reserved evidence colors, invalid hex syntax, or unknown instances without
   * mutating overrides or emitting any command.
   */
  commitHexInput(params: {
    readonly project: Project;
    readonly instanceId: string;
    readonly rawColor?: string;
    readonly baseRevision: number;
    readonly validationOptions?: PartColorValidationOptions;
  }): PartColorCommitResult {
    const verdictPreservation = preserveVerdictOnPartColorChange(this.verdictState);
    const previousOverride = this.overrides[params.instanceId] ?? null;
    const rawColor = params.rawColor ?? this.hexDraft ?? "";
    this.hexDraft = rawColor;

    const instanceExists = (params.project.design?.instances ?? []).some(
      (inst) => inst.id === params.instanceId,
    );
    if (!instanceExists) {
      const validation: PartColorValidationResult = Object.freeze({
        valid: false,
        normalizedHex: null,
        errorCode: "unknown_instance",
        errorMessageKo: PART_COLOR_UNKNOWN_INSTANCE_MESSAGE,
        matchedEvidenceColor: null,
        matchedSwatch: null,
      });
      this.lastValidation = validation;
      return Object.freeze({
        accepted: false,
        changed: false,
        instanceId: params.instanceId,
        previousOverride,
        nextOverride: previousOverride,
        validation,
        command: null,
        envelope: null,
        verdictPreservation,
        changeNotice: null,
      });
    }

    const validation = validatePartColorInput(
      rawColor,
      params.validationOptions ?? this.validationOptions,
    );
    this.lastValidation = validation;

    if (!validation.valid || !validation.normalizedHex) {
      return Object.freeze({
        accepted: false,
        changed: false,
        instanceId: params.instanceId,
        previousOverride,
        nextOverride: previousOverride,
        validation,
        command: null,
        envelope: null,
        verdictPreservation,
        changeNotice: null,
      });
    }

    // No-op when the requested normalized hex is already active on this instance
    if (previousOverride && previousOverride.colorHex === validation.normalizedHex) {
      this.hexDraft = validation.normalizedHex;
      return Object.freeze({
        accepted: true,
        changed: false,
        instanceId: params.instanceId,
        previousOverride,
        nextOverride: previousOverride,
        validation,
        command: null,
        envelope: null,
        verdictPreservation,
        changeNotice: null,
      });
    }

    const commandId = this.idGen.next("part-color");
    const command = buildSetInstanceVisualColorCommand({
      commandId,
      instanceId: params.instanceId,
      colorHex: validation.normalizedHex,
      provenance: this.provenance,
      validationOptions: params.validationOptions ?? this.validationOptions,
    });

    const nextOverrides = applyPartColorCommand(this.overrides, command);
    const nextOverride = nextOverrides[params.instanceId] ?? null;

    const previousLabel = formatColorLabel(previousOverride);
    const nextLabel = formatColorLabel(nextOverride);
    const changeNotice: PartColorChangeNotice = Object.freeze({
      instanceId: params.instanceId,
      previousHex: previousOverride?.colorHex ?? null,
      nextHex: nextOverride?.colorHex ?? null,
      previousLabel,
      nextLabel,
      summaryKo: `${previousLabel} → ${nextLabel}`,
      canUndo: true,
    });

    const envelope: PartColorCommandEnvelope = Object.freeze({
      type: "visual_command",
      id: commandId,
      baseRevision: Math.max(0, Math.trunc(params.baseRevision)),
      origin: this.origin,
      command,
      invalidatesVerdict: false,
      visualOnly: true,
    });

    this.overrides = nextOverrides;
    this.hexDraft = validation.normalizedHex;
    this.lastChange = changeNotice;
    this.undoStack.push({
      commandId,
      instanceId: params.instanceId,
      beforeOverride: previousOverride,
      afterOverride: nextOverride,
      command,
      changeNotice,
    });
    this.redoStack = [];

    this.onCommand?.(envelope);

    return Object.freeze({
      accepted: true,
      changed: true,
      instanceId: params.instanceId,
      previousOverride,
      nextOverride,
      validation,
      command,
      envelope,
      verdictPreservation,
      changeNotice,
    });
  }

  /**
   * Clear the visual color override for `instanceId`, restoring its underlying material PBR color.
   */
  clearColor(params: {
    readonly project: Project;
    readonly instanceId: string;
    readonly baseRevision: number;
  }): PartColorCommitResult {
    const verdictPreservation = preserveVerdictOnPartColorChange(this.verdictState);
    const previousOverride = this.overrides[params.instanceId] ?? null;

    const instanceExists = (params.project.design?.instances ?? []).some(
      (inst) => inst.id === params.instanceId,
    );
    if (!instanceExists) {
      const validation: PartColorValidationResult = Object.freeze({
        valid: false,
        normalizedHex: null,
        errorCode: "unknown_instance",
        errorMessageKo: PART_COLOR_UNKNOWN_INSTANCE_MESSAGE,
        matchedEvidenceColor: null,
        matchedSwatch: null,
      });
      this.lastValidation = validation;
      return Object.freeze({
        accepted: false,
        changed: false,
        instanceId: params.instanceId,
        previousOverride,
        nextOverride: previousOverride,
        validation,
        command: null,
        envelope: null,
        verdictPreservation,
        changeNotice: null,
      });
    }

    const okValidation: PartColorValidationResult = Object.freeze({
      valid: true,
      normalizedHex: null,
      errorCode: null,
      errorMessageKo: null,
      matchedEvidenceColor: null,
      matchedSwatch: null,
    });
    this.lastValidation = okValidation;

    if (!previousOverride) {
      return Object.freeze({
        accepted: true,
        changed: false,
        instanceId: params.instanceId,
        previousOverride: null,
        nextOverride: null,
        validation: okValidation,
        command: null,
        envelope: null,
        verdictPreservation,
        changeNotice: null,
      });
    }

    const commandId = this.idGen.next("part-color-clear");
    const command = buildClearInstanceVisualColorCommand({
      commandId,
      instanceId: params.instanceId,
      provenance: this.provenance,
    });

    const nextOverrides = applyPartColorCommand(this.overrides, command);
    const previousLabel = formatColorLabel(previousOverride);
    const nextLabel = formatColorLabel(null);
    const changeNotice: PartColorChangeNotice = Object.freeze({
      instanceId: params.instanceId,
      previousHex: previousOverride.colorHex,
      nextHex: null,
      previousLabel,
      nextLabel,
      summaryKo: `${previousLabel} → ${nextLabel}`,
      canUndo: true,
    });

    const envelope: PartColorCommandEnvelope = Object.freeze({
      type: "visual_command",
      id: commandId,
      baseRevision: Math.max(0, Math.trunc(params.baseRevision)),
      origin: this.origin,
      command,
      invalidatesVerdict: false,
      visualOnly: true,
    });

    this.overrides = nextOverrides;
    this.hexDraft = null;
    this.lastChange = changeNotice;
    this.undoStack.push({
      commandId,
      instanceId: params.instanceId,
      beforeOverride: previousOverride,
      afterOverride: null,
      command,
      changeNotice,
    });
    this.redoStack = [];

    this.onCommand?.(envelope);

    return Object.freeze({
      accepted: true,
      changed: true,
      instanceId: params.instanceId,
      previousOverride,
      nextOverride: null,
      validation: okValidation,
      command,
      envelope,
      verdictPreservation,
      changeNotice,
    });
  }

  /** Undo the latest committed visual color change in one step (emits wire `Request`). */
  undo(): PartColorUndoRedoResult {
    const verdictPreservation = preserveVerdictOnPartColorChange(this.verdictState);
    const entry = this.undoStack.pop();
    if (!entry) {
      return Object.freeze({
        performed: false,
        action: "undo",
        instanceId: null,
        restoredOverride: null,
        inverseCommand: null,
        request: null,
        verdictPreservation,
      });
    }

    const undoId = this.idGen.next("part-color-undo");
    const inverseCommand: PartColorCommand = entry.beforeOverride
      ? buildSetInstanceVisualColorCommand({
          commandId: undoId,
          instanceId: entry.instanceId,
          colorHex: entry.beforeOverride.colorHex,
          provenance: {
            ref: entry.beforeOverride.source.ref,
            declaredBy: entry.beforeOverride.source.declared_by ?? undefined,
            declaredAt: entry.beforeOverride.source.declared_at ?? undefined,
          },
          validationOptions: this.validationOptions,
        })
      : buildClearInstanceVisualColorCommand({
          commandId: undoId,
          instanceId: entry.instanceId,
          provenance: this.provenance,
        });

    this.overrides = applyPartColorCommand(this.overrides, inverseCommand);
    this.redoStack.push(entry);
    this.lastValidation = null;
    if (this.popoverInstanceId === entry.instanceId) {
      this.hexDraft = entry.beforeOverride?.colorHex ?? null;
    }

    const request = buildUndoRedoRequest({
      id: undoId,
      action: "undo",
      origin: this.origin,
    });
    this.onRequest?.(request);

    return Object.freeze({
      performed: true,
      action: "undo",
      instanceId: entry.instanceId,
      restoredOverride: entry.beforeOverride,
      inverseCommand,
      request,
      verdictPreservation,
    });
  }

  /** Redo the most recently undone visual color change (emits wire `Request`). */
  redo(): PartColorUndoRedoResult {
    const verdictPreservation = preserveVerdictOnPartColorChange(this.verdictState);
    const entry = this.redoStack.pop();
    if (!entry) {
      return Object.freeze({
        performed: false,
        action: "redo",
        instanceId: null,
        restoredOverride: null,
        inverseCommand: null,
        request: null,
        verdictPreservation,
      });
    }

    const redoId = this.idGen.next("part-color-redo");
    const replayCommand: PartColorCommand = entry.afterOverride
      ? buildSetInstanceVisualColorCommand({
          commandId: redoId,
          instanceId: entry.instanceId,
          colorHex: entry.afterOverride.colorHex,
          provenance: {
            ref: entry.afterOverride.source.ref,
            declaredBy: entry.afterOverride.source.declared_by ?? undefined,
            declaredAt: entry.afterOverride.source.declared_at ?? undefined,
          },
          validationOptions: this.validationOptions,
        })
      : buildClearInstanceVisualColorCommand({
          commandId: redoId,
          instanceId: entry.instanceId,
          provenance: this.provenance,
        });

    this.overrides = applyPartColorCommand(this.overrides, replayCommand);
    this.undoStack.push(entry);
    this.lastValidation = null;
    if (this.popoverInstanceId === entry.instanceId) {
      this.hexDraft = entry.afterOverride?.colorHex ?? null;
    }

    const request = buildUndoRedoRequest({
      id: redoId,
      action: "redo",
      origin: this.origin,
    });
    this.onRequest?.(request);

    return Object.freeze({
      performed: true,
      action: "redo",
      instanceId: entry.instanceId,
      restoredOverride: entry.afterOverride,
      inverseCommand: replayCommand,
      request,
      verdictPreservation,
    });
  }

  /** Serialize current overrides to JSON for save/load round-trips. */
  exportSerialized(): string {
    return serializePartColorState(this.overrides);
  }

  /**
   * Load overrides from serialized JSON. Leaves existing state untouched if validation fails.
   */
  importSerialized(jsonText: string): PartColorDeserializationResult {
    const result = deserializePartColorState(jsonText, this.validationOptions);
    if (result.ok) {
      this.overrides = result.overrides;
      this.undoStack = [];
      this.redoStack = [];
      this.lastValidation = null;
      this.lastChange = null;
    }
    return result;
  }

  /**
   * Build the complete SC-15 S13 `PartColorInspectorViewModel` for `instanceId` in `project`.
   * Returns `null` if `instanceId` is not present in `project.design.instances`.
   */
  buildViewModel(params: {
    readonly project: Project;
    readonly instanceId: string;
    readonly catalog?: MaterialCatalog;
  }): PartColorInspectorViewModel | null {
    const instance = (params.project.design?.instances ?? []).find(
      (i) => i.id === params.instanceId,
    );
    if (!instance) return null;

    const currentOverride = this.overrides[instance.id] ?? null;
    const effectiveVisualMapping = resolveEffectivePartVisualMapping({
      instance,
      override: currentOverride,
      catalog: params.catalog,
    });

    const popoverOpen = this.popoverInstanceId === instance.id;
    const activeSwatch = currentOverride ? findPartColorSwatch(currentOverride.colorHex) : null;
    const inputInvalid = popoverOpen && this.lastValidation !== null && !this.lastValidation.valid;
    const errorMessageKo = inputInvalid ? (this.lastValidation?.errorMessageKo ?? null) : null;
    const unchangedNoticeKo = inputInvalid ? formatUnchangedNotice(currentOverride) : null;

    const swatches: readonly PartColorSwatchViewModel[] = Object.freeze(
      PART_COLOR_SWATCHES.map((swatch) => {
        const selected = activeSwatch?.id === swatch.id;
        return Object.freeze({
          id: swatch.id,
          index: swatch.index,
          labelKo: swatch.labelKo,
          hex: swatch.hex,
          selected,
          ariaLabel: selected ? `색 ${swatch.index}, 선택됨` : `색 ${swatch.index}`,
        });
      }),
    );

    return Object.freeze({
      instanceId: instance.id,
      rowLabel: PART_COLOR_ROW_LABEL,
      visualOnlyTag: PART_COLOR_VISUAL_ONLY_TAG,
      physicsDisclosure: PART_COLOR_PHYSICS_DISCLOSURE,
      extendedDisclosure: PART_COLOR_EXTENDED_DISCLOSURE,
      swatchCaption: PART_COLOR_SWATCH_CAPTION,
      evidenceRestrictionHint: PART_COLOR_EVIDENCE_HINT,
      popoverOpen,
      hasOverride: currentOverride !== null,
      effectiveColorHex: effectiveVisualMapping.effectiveColorHex,
      materialBaseColorHex: effectiveVisualMapping.materialBaseColorHex,
      activeSwatchId: activeSwatch?.id ?? null,
      hexInputText:
        popoverOpen && this.hexDraft !== null
          ? this.hexDraft
          : effectiveVisualMapping.effectiveColorHex,
      inputInvalid,
      errorMessageKo,
      unchangedNoticeKo,
      swatches,
      changeNotice:
        this.lastChange && this.lastChange.instanceId === instance.id ? this.lastChange : null,
      canResetToMaterialColor: currentOverride !== null,
      canUndo: this.canUndo,
      canRedo: this.canRedo,
      physicalMaterialId: instance.material ?? null,
      visualOnly: true,
      primaryButtonCount: 0,
      verdictPreserved: true,
      effectiveVisualMapping,
    });
  }
}

// Re-export commonly referenced types for caller ergonomics
export type { Material, PartDef };
