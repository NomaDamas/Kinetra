import type { Badge, PartRole, Source } from "@kinetra/schemas";
import type { TokenName } from "@kinetra/ui";

/**
 * M-06 Generative 3D Visual Skins — contracts, honest labels, and visual-only invariants.
 *
 * Authority:
 * - Issue #244 `[M-06] 생성 3D 시각 스킨`
 * - `docs/architecture/client-adapter.md` A1, A2, A3, A5, A6 (visual mesh/skin is strictly
 *   separate from physics collision/inertia; glTF 2.0 `.glb` only; no renderer-specific formats)
 * - `docs/plan/values.md` V1 (정직한 판정), V2 (상상에서 현실까지), V4 (연출은 궤적을 바꾸지 않는다),
 *   V5 (깨끗한 출처와 라이선스 기록)
 *
 * Guarantees:
 * - Purely visual presentation layer (`evidenceLevel: "L0"`, `visualOnly: true`, `mutatesPhysics: false`).
 * - NEVER modifies `Project` geometry, mass, inertia, collision proxies, friction, joints, or verdict state.
 * - ZERO raw hex color literals: every color is mapped strictly through `@kinetra/ui` color tokens.
 * - ZERO hardcoded gravity or liquid density literals.
 */

export const VISUAL_SKIN_SCHEMA_VERSION = 1 as const;

/** Canonical honest notice stating visual skins are L0 presentation-only overlays (V1 / V4 / A5). */
export const SKIN_VISUAL_ONLY_LABEL =
  "L0 시각 스킨(물리 불변): 색상·재질 마감·생성 시각 메시는 표현 전용이며 충돌 형상·질량·관성·마찰·판정 결과를 바꾸지 않습니다" as const;

/** Short badge label for compact Studio chrome. */
export const SKIN_VISUAL_ONLY_SHORT_LABEL = "L0 시각 스킨 · 물리 불변" as const;

/** Default V5 provenance source for deterministic visual skin parameters. */
export const SKIN_DEFAULT_PROVENANCE: Source = Object.freeze({
  ref: "Kinetra M-06 deterministic visual skin defaults (visual-only L0 presentation; @kinetra/ui token palette)",
  locator: "apps/studio/src/skins",
  url: null,
  license: null,
  declared_by: null,
  declared_at: null,
});

/** Subset of `@kinetra/ui` `TokenName` restricted strictly to color tokens. */
export type SkinColorTokenName = Extract<TokenName, `color.${string}`>;

/** CSS custom property corresponding to a `@kinetra/ui` color token. */
export type SkinCssColorVar = `--kin-color-${string}`;

/** One color slot bound strictly to a `@kinetra/ui` token (never a raw hex literal). */
export interface SkinColorSlot {
  /** Key in `@kinetra/ui` `tokens` (e.g. `"color.accent.primary"`). */
  readonly token: SkinColorTokenName;
  /** CSS custom property name from `@kinetra/ui/tokens.css` (e.g. `"--kin-color-accent-primary"`). */
  readonly cssVar: SkinCssColorVar;
  /** Runtime sRGB color resolved directly from `@kinetra/ui` `tokens[token]`. */
  readonly resolvedColor: string;
}

/** Named palette theme identifiers (all mapped solely via `@kinetra/ui` tokens). */
export const SKIN_PALETTE_IDS = [
  "orbital-cobalt",
  "telemetry-violet",
  "foundry-amber",
  "cryo-slate",
  "signal-crimson",
  "regolith-graphite",
] as const;

export type SkinPaletteId = (typeof SKIN_PALETTE_IDS)[number];

/** Complete token-only palette assigned to a generated visual skin. */
export interface SkinPalette {
  readonly id: SkinPaletteId;
  readonly labelKo: string;
  readonly badge: "default";
  readonly source: Source;
  readonly primary: SkinColorSlot;
  readonly secondary: SkinColorSlot;
  readonly accent: SkinColorSlot;
  readonly trim: SkinColorSlot;
  readonly hardware: SkinColorSlot;
  readonly caution: SkinColorSlot;
  readonly emissive: SkinColorSlot;
}

/** Visual surface finish variants (presentation-only; NEVER alters physical friction or stiffness). */
export const SKIN_FINISH_KINDS = [
  "matte",
  "satin",
  "anodized",
  "gloss",
  "ceramic",
] as const;

export type SkinFinishKind = (typeof SKIN_FINISH_KINDS)[number];

export interface SkinFinishSpec {
  readonly kind: SkinFinishKind;
  readonly labelKo: string;
  /** Roughness offset applied to material style base roughness before clamping to [0, 1]. */
  readonly roughnessDelta: number;
  /** Metalness offset applied to material style base metalness before clamping to [0, 1]. */
  readonly metallicDelta: number;
  /** Optional upper cap on metalness (used by dielectric ceramic coats). */
  readonly maxMetallic: number;
  /** Clearcoat intensity in [0, 1]. */
  readonly clearcoat: number;
  /** Clearcoat roughness in [0, 1]. */
  readonly clearcoatRoughness: number;
  readonly badge: "default";
  readonly source: Source;
}

/** Visual material appearance styles (presentation-only; distinct from physical `Material`). */
export const SKIN_MATERIAL_STYLE_KINDS = [
  "brushed-alloy",
  "composite-weave",
  "powder-coat",
  "machined-billet",
  "polymer-shell",
] as const;

export type SkinMaterialStyleKind = (typeof SKIN_MATERIAL_STYLE_KINDS)[number];

/** Procedural micro-surface texture pattern identifier for shader/renderer adapters. */
export type SurfacePatternKind =
  | "smooth"
  | "brushed"
  | "weave"
  | "micro-grain"
  | "machined-rings";

export interface SkinMaterialStyleSpec {
  readonly kind: SkinMaterialStyleKind;
  readonly labelKo: string;
  readonly baseMetallic: number;
  readonly baseRoughness: number;
  readonly baseReflectance: number;
  readonly pattern: SurfacePatternKind;
  /** Dimensionless UV tiling scale for procedural micro-grain detail. */
  readonly uvScale: number;
  readonly badge: "default";
  readonly source: Source;
}

/** Clamped visual PBR rendering parameters (dimensionless [0, 1], L0 visual-only). */
export interface VisualPbrAppearance {
  readonly baseColor: SkinColorSlot;
  readonly trimColor: SkinColorSlot;
  readonly emissiveColor: SkinColorSlot;
  readonly metallic: number;
  readonly roughness: number;
  readonly reflectance: number;
  readonly clearcoat: number;
  readonly clearcoatRoughness: number;
  readonly emissiveIntensity: number;
  readonly pattern: SurfacePatternKind;
  readonly uvScale: number;
  readonly badge: "default";
  readonly source: Source;
}

/** Verified SPDX license allowlist for external or generative 3D skin meshes (V5 / Issue #244). */
export const ALLOWED_SKIN_MESH_LICENSES = [
  "CC0-1.0",
  "MIT",
  "Apache-2.0",
  "BSD-3-Clause",
  "CC-BY-4.0",
] as const;

export type AllowedSkinMeshLicense = (typeof ALLOWED_SKIN_MESH_LICENSES)[number];

/**
 * Verified reference to a generative or open-licensed 3D mesh attached strictly as a visual skin.
 * Follows `client-adapter.md` A1/A2/A3/A5/A6 (glTF 2.0 `.glb` only, content-addressed SHA-256,
 * license & ledger recorded, zero physics/collision override).
 */
export interface GeneratedMeshSkinRef {
  /** Ledger ID in `assets/LEDGER.csv` (or project asset manifest). */
  readonly ledgerId: string;
  /** Content-addressed SHA-256 digest (`sha256:<64 hex>`). */
  readonly sha256: `sha256:${string}`;
  /** Renderer-neutral visual asset format (strictly glTF 2.0 binary `.glb` per A1/A6). */
  readonly format: "glb";
  /** Generator model or asset source identifier (e.g. `"kinetra-procedural-v1"` or verified open model). */
  readonly generatorModel: string;
  /** Verified SPDX license of the generator model / weights (must be in `ALLOWED_SKIN_MESH_LICENSES`). */
  readonly modelLicense: AllowedSkinMeshLicense;
  /** Verified SPDX license of the output mesh asset (must be in `ALLOWED_SKIN_MESH_LICENSES`). */
  readonly outputLicense: AllowedSkinMeshLicense;
  /** Author or attribution statement recorded for V5 provenance. */
  readonly attribution: string;
  /** V5 badge distinguishing user-declared uploads from catalog-cited assets (never `"sim"`). */
  readonly provenanceBadge: Exclude<Badge, "sim">;
  /** Strict visual-only marker (A5). */
  readonly meshUsage: "visual-skin-only";
  /** Explicit guarantee that this mesh never replaces or alters collision geometry (A1/A5). */
  readonly collisionOverride: false;
  /** Uniform visual scale hint relative to part local frame (strictly visual; defaults to 1). */
  readonly visualScale?: number;
}

export interface SkinMeshValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

/** Visual lighting adaptation hint derived solely from planet ID (zero physics constants). */
export type PlanetAmbientContrastHint = "daylight" | "dust-soft" | "vacuum-harsh";

/** Per-instance visual skin binding attached purely as overlay metadata. */
export interface InstanceSkinBinding {
  readonly instanceId: string;
  readonly partId: string;
  readonly partRole: PartRole | null;
  readonly physicalMaterialId: string | null;
  readonly variantHash: `sha256:${string}`;
  readonly finish: SkinFinishKind;
  readonly materialStyle: SkinMaterialStyleKind;
  readonly appearance: VisualPbrAppearance;
  /** Optional license-verified generative 3D mesh attached strictly as visual skin. */
  readonly meshSkin: GeneratedMeshSkinRef | null;
  /** Explicit non-mutation flags (A1 / A5). */
  readonly visualOnly: true;
  readonly collisionProxyUntouched: true;
}

/** Complete deterministic 3D visual skin generated for a Kinetra `Project`. */
export interface VisualSkin {
  readonly schemaVersion: typeof VISUAL_SKIN_SCHEMA_VERSION;
  readonly skinId: string;
  /** Canonical SHA-256 hash of the source `Project`. */
  readonly projectHash: `sha256:${string}`;
  /** Effective derivation seed hash (equals `projectHash` when no explicit seed override is supplied). */
  readonly derivationHash: `sha256:${string}`;
  readonly planetContext: string;
  readonly ambientContrastHint: PlanetAmbientContrastHint;
  readonly palette: SkinPalette;
  readonly primaryFinish: SkinFinishKind;
  readonly primaryMaterialStyle: SkinMaterialStyleKind;
  readonly finishSpec: SkinFinishSpec;
  readonly materialStyleSpec: SkinMaterialStyleSpec;
  readonly defaultAppearance: VisualPbrAppearance;
  readonly instanceBindings: readonly InstanceSkinBinding[];
  /** Strict visual-only & evidence honesty invariants (V1 / V4 / A1 / A5). */
  readonly evidenceLevel: "L0";
  readonly visualOnly: true;
  readonly mutatesPhysics: false;
  readonly collisionGeometryUnchanged: true;
  readonly honestyLabel: typeof SKIN_VISUAL_ONLY_LABEL;
  readonly shortLabel: typeof SKIN_VISUAL_ONLY_SHORT_LABEL;
  readonly badge: "default";
  readonly source: Source;
}

/** Optional deterministic overrides for `generateVisualSkin`. */
export interface GenerateVisualSkinOptions {
  /** Optional explicit salt mixed with `projectHash` to browse alternate deterministic skin variants. */
  readonly variantSalt?: string;
  /** Optional explicit palette override (still strictly token-only). */
  readonly paletteId?: SkinPaletteId;
  /** Optional explicit primary finish override. */
  readonly finish?: SkinFinishKind;
  /** Optional explicit primary material style override. */
  readonly materialStyle?: SkinMaterialStyleKind;
}

/** Canonical physics-only fingerprint of a `Project` used to assert zero physics mutation. */
export interface PhysicsSignature {
  readonly signatureHash: `sha256:${string}`;
  readonly planet: string;
  readonly materialCount: number;
  readonly partCount: number;
  readonly instanceCount: number;
  readonly jointCount: number;
  readonly actuatorCount: number;
  readonly shapeComponentCount: number;
  readonly instancePhysicsHashes: Readonly<Record<string, `sha256:${string}`>>;
}

/** Verification report proving that generating/binding a `VisualSkin` left physics untouched. */
export interface PhysicsInvarianceReport {
  readonly invariant: boolean;
  readonly beforeHash: `sha256:${string}`;
  readonly afterHash: `sha256:${string}`;
  readonly checkedInstanceCount: number;
  readonly verifiedMeshCount: number;
  readonly violations: readonly string[];
}

export const SKIN_FINISH_SPECS: Readonly<Record<SkinFinishKind, SkinFinishSpec>> = Object.freeze({
  matte: Object.freeze({
    kind: "matte",
    labelKo: "무광 마감",
    roughnessDelta: 0.28,
    metallicDelta: -0.15,
    maxMetallic: 0.75,
    clearcoat: 0.0,
    clearcoatRoughness: 0.85,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
  satin: Object.freeze({
    kind: "satin",
    labelKo: "새틴 반광",
    roughnessDelta: 0.04,
    metallicDelta: 0.0,
    maxMetallic: 0.9,
    clearcoat: 0.22,
    clearcoatRoughness: 0.42,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
  anodized: Object.freeze({
    kind: "anodized",
    labelKo: "아노다이즈드",
    roughnessDelta: -0.08,
    metallicDelta: 0.22,
    maxMetallic: 0.94,
    clearcoat: 0.35,
    clearcoatRoughness: 0.28,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
  gloss: Object.freeze({
    kind: "gloss",
    labelKo: "유광 코팅",
    roughnessDelta: -0.24,
    metallicDelta: 0.06,
    maxMetallic: 0.92,
    clearcoat: 0.82,
    clearcoatRoughness: 0.12,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
  ceramic: Object.freeze({
    kind: "ceramic",
    labelKo: "세라믹 코팅",
    roughnessDelta: -0.14,
    metallicDelta: -0.5,
    maxMetallic: 0.08,
    clearcoat: 0.65,
    clearcoatRoughness: 0.18,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
});

export const SKIN_MATERIAL_STYLE_SPECS: Readonly<
  Record<SkinMaterialStyleKind, SkinMaterialStyleSpec>
> = Object.freeze({
  "brushed-alloy": Object.freeze({
    kind: "brushed-alloy",
    labelKo: "브러시드 합금",
    baseMetallic: 0.72,
    baseRoughness: 0.36,
    baseReflectance: 0.62,
    pattern: "brushed",
    uvScale: 4,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
  "composite-weave": Object.freeze({
    kind: "composite-weave",
    labelKo: "복합재 직조",
    baseMetallic: 0.14,
    baseRoughness: 0.44,
    baseReflectance: 0.48,
    pattern: "weave",
    uvScale: 8,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
  "powder-coat": Object.freeze({
    kind: "powder-coat",
    labelKo: "분체 도장",
    baseMetallic: 0.08,
    baseRoughness: 0.58,
    baseReflectance: 0.42,
    pattern: "micro-grain",
    uvScale: 6,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
  "machined-billet": Object.freeze({
    kind: "machined-billet",
    labelKo: "절삭 빌릿",
    baseMetallic: 0.85,
    baseRoughness: 0.26,
    baseReflectance: 0.72,
    pattern: "machined-rings",
    uvScale: 5,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
  "polymer-shell": Object.freeze({
    kind: "polymer-shell",
    labelKo: "폴리머 쉘",
    baseMetallic: 0.04,
    baseRoughness: 0.52,
    baseReflectance: 0.38,
    pattern: "smooth",
    uvScale: 2,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  }),
});
