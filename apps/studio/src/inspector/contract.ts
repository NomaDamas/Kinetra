/**
 * Rigid-body inspector domain contract & view-model builder (`B-06a`, issue #115).
 *
 * Implements the data contract between core `MassProperties` (`kinetra_core.massprops` /
 * `kinetra_engine.parts.mass_properties`), project `Instance` / `PartDef` / `Material`,
 * and the SC-02 `RigidInspector` panel UI.
 *
 * Core invariants (V1, V5, `client-adapter.md` D4):
 * - Derived values (mass, volume, centre of mass, inertia tensor) are **authoritative from
 *   server `MassProperties`** — this module NEVER recomputes rigid-body physics client-side.
 * - Every displayed number carries an explicit SI unit and a V5 provenance badge (`sim`,
 *   `cite`, `default`, `declared`, `estimate`).
 * - Computed vs. declared values are explicitly distinguished:
 *   - Material-derived parts (`part.mass_parameter == null`): mass, volume, CoM, and inertia
 *     come from `MassProperties` with badge `sim` (read-only), alongside `derivation.input_badges`
 *     and material density provenance.
 *   - Declared-mass parts (`part.mass_parameter != null`): mass comes from the part's declared
 *     mass parameter (carrying its parameter badge — e.g. `declared` or `cite`), while the
 *     resulting volume, CoM, inertia, and effective density come from `MassProperties` (`sim`
 *     for derived tensors, parameter badge for effective density).
 * - Per-instance material density edits produce protocol `SetInstanceMaterial` or
 *   `ReplaceMaterialDef` / `AddMaterialDef` commands, and declared-mass edits produce
 *   `SetParameter` / `ClearParameter` commands.
 */

import type {
  Badge,
  ClearParameter,
  Derivation,
  EditCommand,
  Instance,
  MassProperties,
  Material,
  ParamDef,
  ParamValue,
  PartDef,
  Project,
  SetInstanceMaterial,
  SetParameter,
  Source,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";

/** Supported display units for rigid-body mass. SI base unit is `kg`; `t` is allowed for >= 1000 kg. */
export type MassDisplayUnit = "kg" | "t";

/** Whether mass is derived from shape × material density or declared via `mass_parameter`. */
export type MassOriginKind = "computed" | "declared";

/** Coordinate frame label shown under the centre-of-mass vector (SC-02 rev 2). */
export const PART_LOCAL_FRAME_LABEL = "부품 로컬 좌표계 기준 (+Z 위, 오른손)";

/** Coordinate frame label for the inertia tensor (massprops.py convention). */
export const INERTIA_FRAME_LABEL = "무게중심 기준 · 부품 축 (ixy = -∫xy dm)";

/** Prohibition guard: words that must never appear in rigid-body inspector honesty copy (V1). */
export const FORBIDDEN_INSPECTOR_TERMS = [
  "현실과 동일",
  "검증됨",
  "보장",
  "에이전트가 확정",
] as const;

/** Provenance metadata surfaced when the user clicks any ValueBadge (V5). */
export interface RigidValueEvidence {
  readonly fieldKey:
    | "mass"
    | "volume"
    | "density"
    | "material"
    | "center_of_mass"
    | "inertia"
    | "ixx"
    | "iyy"
    | "izz"
    | "ixy"
    | "ixz"
    | "iyz";
  readonly fieldLabel: string;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly stale?: boolean;
  readonly lastComputedAt?: string | null;
  readonly derivation?: Derivation | null;
  readonly canClearDeclaration?: boolean;
}

/** One scalar row inside the rigid-body inspector (value, SI unit, badge, provenance). */
export interface RigidScalarField {
  readonly value: number;
  readonly unit: string;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly readOnly: boolean;
}

/** Inertia tensor components in kg·m^2 about CoM in part axes. */
export interface RigidInertiaViewModel {
  readonly ixx: number;
  readonly iyy: number;
  readonly izz: number;
  readonly ixy: number;
  readonly ixz: number;
  readonly iyz: number;
  readonly unit: "kg·m²";
  readonly badge: "sim";
  readonly source: Source;
  readonly readOnly: true;
  readonly frameLabel: string;
}

/** Centre-of-mass vector in part local frame [m]. */
export interface RigidCenterOfMassViewModel {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly unit: "m";
  readonly badge: "sim";
  readonly source: Source;
  readonly readOnly: true;
  readonly frameLabel: string;
}

/** Per-instance material density view model (material density or effective density for declared mass). */
export interface RigidDensityViewModel {
  readonly value: number;
  readonly unit: "kg/m³";
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly materialId: string | null;
  readonly materialName: string | null;
  /** True when `mass_parameter` drives mass and density is effective (`mass / volume`). */
  readonly isEffectiveDensity: boolean;
  /** True when this density can be overridden per-instance (only material-backed bodies in build mode). */
  readonly editable: boolean;
}

/** Mass field view model distinguishing computed (`sim`) vs. declared (`mass_parameter`) values. */
export interface RigidMassViewModel {
  /** Authoritative mass value in SI kilograms [kg] from server `MassProperties`. */
  readonly valueKg: number;
  /** Whether mass is computed from shape × density or declared via `PartDef.mass_parameter`. */
  readonly originKind: MassOriginKind;
  /**
   * Primary V5 badge shown on the mass row:
   * - `"sim"` when derived from shape × material density.
   * - Parameter's badge (e.g. `"declared"`, `"cite"`, `"default"`) when `part.mass_parameter` is set.
   */
  readonly badge: ValueBadgeKind;
  /** Source shown in the evidence popover for the mass badge. */
  readonly source: Source;
  /** Server `MassProperties.mass` provenance (always `sim`), preserved for auditability. */
  readonly serverMassSource: Source;
  /** Parameter name & bounds when `part.mass_parameter` is defined. */
  readonly massParameter: {
    readonly name: string;
    readonly minKg: number;
    readonly maxKg: number;
    readonly defaultKg: number;
    readonly isInstanceOverride: boolean;
  } | null;
  /** True when the mass value cannot be directly edited on this instance. */
  readonly readOnly: boolean;
}

/** Complete normalized view model for one rigid-body instance in `RigidInspector`. */
export interface RigidBodyViewModel {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly role: PartDef["role"] | null;
  readonly mass: RigidMassViewModel;
  readonly volume: RigidScalarField;
  readonly centerOfMass: RigidCenterOfMassViewModel;
  readonly inertia: RigidInertiaViewModel;
  readonly density: RigidDensityViewModel;
  readonly derivation: Derivation;
  readonly inputBadges: readonly Badge[];
  readonly assumptions: readonly string[];
  readonly method: "analytic-primitives" | "build123d-kernel";
  readonly kernelVersion: string | null;
  readonly tolerance: number | null;
  /** True when `massProperties.part_id` matches `part.id` (sanity check). */
  readonly partMatchesMassProperties: boolean;
}

/** Available material option for the per-instance material selector. */
export interface MaterialOption {
  readonly id: string;
  readonly name: string;
  readonly densityKgPerM3: number;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
}

/** Validation result for user numeric edits (mass or per-instance density). */
export interface NumericValidationResult {
  readonly valid: boolean;
  readonly value: number | null;
  readonly error: string | null;
}

/** Input bundle for `buildRigidBodyViewModel`. */
export interface BuildRigidBodyInput {
  readonly instance: Instance;
  readonly part: PartDef;
  readonly material?: Material | null;
  /** Authoritative `MassProperties` computed by the server (`kinetra_engine.parts.mass_properties`). */
  readonly massProperties: MassProperties;
}

/**
 * Find a `ParamDef` on a `PartDef` by name.
 */
export function findParamDef(part: PartDef, name: string): ParamDef | null {
  return part.parameters?.find((p) => p.name === name) ?? null;
}

/**
 * Find an instance-level parameter override by name.
 */
export function findInstanceParamValue(instance: Instance, name: string): ParamValue | null {
  return instance.parameters?.find((p) => p.name === name) ?? null;
}

/**
 * Format an SI number cleanly without trailing noise, preserving sign and readability for
 * both small inertia tensors (e.g. `3.564e-4` or `0.000356`) and large values (`2700`, `1.21`).
 */
export function formatRigidNumber(value: number, maxFractionDigits = 4): string {
  if (!Number.isFinite(value)) return "–";
  // Avoid displaying "-0" for floating-point negative zero or ~1e-18 noise.
  const abs = Math.abs(value);
  if (abs === 0 || abs < 1e-15) return "0";
  if (abs < 1e-3 || abs >= 1e6) {
    return value.toExponential(3);
  }
  const fixed = value.toFixed(maxFractionDigits);
  return fixed.replace(/\.?0+$/, "");
}

/**
 * Format a coordinate component (centre of mass [m]) with fixed precision so x/y/z align.
 */
export function formatCoordMeters(value: number): string {
  if (!Number.isFinite(value)) return "–";
  const cleaned = Math.abs(value) < 1e-15 ? 0 : value;
  const abs = Math.abs(cleaned);
  if (abs > 0 && abs < 1e-4) {
    return cleaned.toExponential(3);
  }
  return cleaned.toFixed(4).replace(/\.?0+$/, "") || "0";
}

/**
 * Format an inertia tensor entry [kg·m²] while keeping zero exact and tiny values readable.
 */
export function formatInertiaEntry(value: number): string {
  if (!Number.isFinite(value)) return "–";
  const abs = Math.abs(value);
  if (abs === 0 || abs < 1e-15) return "0";
  if (abs < 1e-3 || abs >= 1e5) {
    return value.toExponential(3);
  }
  return value.toFixed(5).replace(/\.?0+$/, "");
}

/**
 * Convert kilograms to the selected display unit (`kg` or `t`).
 */
export function convertMassFromKg(valueKg: number, unit: MassDisplayUnit): number {
  return unit === "t" ? valueKg / 1000 : valueKg;
}

/**
 * Convert a mass value from the selected display unit back to SI kilograms.
 */
export function convertMassToKg(value: number, unit: MassDisplayUnit): number {
  return unit === "t" ? value * 1000 : value;
}

/**
 * Format density in SI `kg/m³`.
 */
export function formatDensityKgPerM3(value: number): string {
  if (!Number.isFinite(value)) return "–";
  if (Math.abs(value) < 1e-15) return "0";
  const rounded = Number(value.toFixed(2));
  return String(rounded);
}

/**
 * Format volume in SI `m³`.
 */
export function formatVolumeM3(value: number): string {
  if (!Number.isFinite(value)) return "–";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs < 1e-3 || abs >= 1e5) {
    return value.toExponential(3);
  }
  return value.toFixed(6).replace(/\.?0+$/, "");
}

/**
 * Validate a positive finite mass input [kg] against optional `ParamDef` bounds.
 */
export function validateMassInputKg(
  rawText: string,
  unit: MassDisplayUnit,
  bounds?: { readonly minKg: number; readonly maxKg: number } | null,
): NumericValidationResult {
  const trimmed = rawText.trim();
  if (trimmed === "") {
    return { valid: false, value: null, error: "질량 값을 입력하세요. 값을 저장하지 않았습니다." };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      valid: false,
      value: null,
      error: "질량은 0보다 큰 유한한 수여야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  const valueKg = convertMassToKg(parsed, unit);
  if (bounds) {
    if (valueKg < bounds.minKg || valueKg > bounds.maxKg) {
      return {
        valid: false,
        value: null,
        error: `질량은 ${formatRigidNumber(bounds.minKg)} ~ ${formatRigidNumber(bounds.maxKg)} kg 범위여야 합니다. 값을 저장하지 않았습니다.`,
      };
    }
  }
  return { valid: true, value: valueKg, error: null };
}

/**
 * Validate a positive finite density input [kg/m³].
 */
export function validateDensityInputKgPerM3(rawText: string): NumericValidationResult {
  const trimmed = rawText.trim();
  if (trimmed === "") {
    return { valid: false, value: null, error: "밀도 값을 입력하세요. 값을 저장하지 않았습니다." };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      valid: false,
      value: null,
      error: "밀도는 0보다 큰 유한한 수여야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  return { valid: true, value: parsed, error: null };
}

/**
 * Build the authoritative `RigidBodyViewModel` from project definitions and server `MassProperties`.
 *
 * Never recomputes mass, volume, CoM, or inertia locally — all physical values are read directly
 * from `massProperties` (`client-adapter.md` D4).
 */
export function buildRigidBodyViewModel(input: BuildRigidBodyInput): RigidBodyViewModel {
  const { instance, part, material = null, massProperties } = input;
  const derivation = massProperties.derivation;

  const isDeclaredMassPart = Boolean(part.mass_parameter);
  const massParamName = part.mass_parameter ?? null;
  const massParamDef = massParamName ? findParamDef(part, massParamName) : null;
  const massParamOverride = massParamName ? findInstanceParamValue(instance, massParamName) : null;
  const derivedMassParamUse = massParamName
    ? derivation.parameters.find((p) => p.name === massParamName) ?? null
    : null;

  let massOriginKind: MassOriginKind;
  let massBadge: ValueBadgeKind;
  let massSource: Source;

  if (isDeclaredMassPart) {
    massOriginKind = "declared";
    if (massParamOverride) {
      massBadge = massParamOverride.badge;
      massSource = massParamOverride.source;
    } else if (derivedMassParamUse) {
      massBadge = derivedMassParamUse.value.badge;
      massSource = derivedMassParamUse.value.source;
    } else if (massParamDef) {
      massBadge = massParamDef.default.badge;
      massSource = massParamDef.default.source;
    } else {
      massBadge = derivation.density.badge;
      massSource = derivation.density.source;
    }
  } else {
    massOriginKind = "computed";
    massBadge = massProperties.mass.badge;
    massSource = massProperties.mass.source;
  }

  const massParameter =
    massParamName && massParamDef
      ? {
          name: massParamName,
          minKg: massParamDef.min.value,
          maxKg: massParamDef.max.value,
          defaultKg: massParamDef.default.value,
          isInstanceOverride: massParamOverride !== null,
        }
      : null;

  const isEffectiveDensity = derivation.material_id === null || derivation.material_id === undefined;
  const effectiveMaterialId = derivation.material_id ?? instance.material ?? null;
  const effectiveMaterialName = isEffectiveDensity
    ? null
    : material && material.id === effectiveMaterialId
      ? material.name
      : effectiveMaterialId;

  return {
    instanceId: instance.id,
    partId: part.id,
    partName: part.name,
    role: part.role ?? null,
    mass: {
      valueKg: massProperties.mass.value,
      originKind: massOriginKind,
      badge: massBadge,
      source: massSource,
      serverMassSource: massProperties.mass.source,
      massParameter,
      readOnly: !isDeclaredMassPart,
    },
    volume: {
      value: massProperties.volume.value,
      unit: "m³",
      badge: massProperties.volume.badge,
      source: massProperties.volume.source,
      readOnly: true,
    },
    centerOfMass: {
      x: massProperties.center_of_mass.x,
      y: massProperties.center_of_mass.y,
      z: massProperties.center_of_mass.z,
      unit: "m",
      badge: massProperties.center_of_mass.badge,
      source: massProperties.center_of_mass.source,
      readOnly: true,
      frameLabel: PART_LOCAL_FRAME_LABEL,
    },
    inertia: {
      ixx: massProperties.inertia.ixx,
      iyy: massProperties.inertia.iyy,
      izz: massProperties.inertia.izz,
      ixy: massProperties.inertia.ixy,
      ixz: massProperties.inertia.ixz,
      iyz: massProperties.inertia.iyz,
      unit: "kg·m²",
      badge: massProperties.inertia.badge,
      source: massProperties.inertia.source,
      readOnly: true,
      frameLabel: INERTIA_FRAME_LABEL,
    },
    density: {
      value: derivation.density.value,
      unit: "kg/m³",
      badge: derivation.density.badge,
      source: derivation.density.source,
      materialId: effectiveMaterialId,
      materialName: effectiveMaterialName,
      isEffectiveDensity,
      editable: !isEffectiveDensity,
    },
    derivation,
    inputBadges: derivation.input_badges,
    assumptions: derivation.assumptions,
    method: derivation.method ?? "analytic-primitives",
    kernelVersion: derivation.kernel_version ?? null,
    tolerance: derivation.tolerance?.value ?? null,
    partMatchesMassProperties: massProperties.part_id === part.id,
  };
}

/**
 * Helper to look up `Instance`, `PartDef`, and `Material` from a `Project` snapshot and construct
 * a `RigidBodyViewModel` alongside the server's `MassProperties`.
 */
export function buildRigidBodyViewModelFromProject(
  project: Project,
  instanceId: string,
  massProperties: MassProperties,
): RigidBodyViewModel | null {
  const design = project.design;
  if (!design) return null;
  const instance = design.instances?.find((i) => i.id === instanceId);
  if (!instance) return null;
  const part = design.parts?.find((p) => p.id === instance.part);
  if (!part) return null;
  const material =
    instance.material != null
      ? design.materials?.find((m) => m.id === instance.material) ?? null
      : null;
  return buildRigidBodyViewModel({ instance, part, material, massProperties });
}

/**
 * Convert project `Material[]` into `MaterialOption[]` for the inspector selector.
 */
export function materialOptionsFromProject(materials: readonly Material[] | undefined): MaterialOption[] {
  if (!materials) return [];
  return materials.map((m) => ({
    id: m.id,
    name: m.name,
    densityKgPerM3: m.density.value,
    badge: m.density.badge,
    source: m.density.source,
  }));
}

/**
 * Build a protocol `SetInstanceMaterial` command to change an instance's assigned material.
 */
export function createSetInstanceMaterialCommand(
  instanceId: string,
  materialId: string | null,
): SetInstanceMaterial {
  return {
    type: "set_instance_material",
    id: instanceId,
    material: materialId,
  };
}

/**
 * Build a protocol `SetParameter` command for declaring a part's mass parameter [kg]
 * with V5 `"declared"` provenance.
 */
export function createDeclareMassCommand(
  instance: Instance,
  parameterName: string,
  valueKg: number,
  declaredBy: string,
  declaredAt: string,
): SetParameter {
  const existing = findInstanceParamValue(instance, parameterName);
  const command: SetParameter = {
    type: "set_parameter",
    instance: instance.id,
    parameter: {
      name: parameterName,
      value: valueKg,
      unit: "kg",
      badge: "declared",
      source: {
        ref: `사용자 선언 질량 (${formatRigidNumber(valueKg)} kg, 인스턴스 ${instance.id})`,
        declared_by: declaredBy,
        declared_at: declaredAt,
      },
    },
  };
  if (!existing) {
    command.index = instance.parameters?.length ?? 0;
  }
  return command;
}

/**
 * Build a protocol `ClearParameter` command to revert an instance's declared mass override
 * back to the part definition's default.
 */
export function createClearMassDeclarationCommand(
  instanceId: string,
  parameterName: string,
): ClearParameter {
  return {
    type: "clear_parameter",
    instance: instanceId,
    name: parameterName,
  };
}

/**
 * Build a per-instance material density override command batch (`add_material_def` or
 * `replace_material_def` + `set_instance_material`) so editing density on one instance
 * does NOT silently mutate other instances sharing the original cited material (V5).
 *
 * The derived custom material ID follows `ID_PATTERN` (`^[a-z0-9][a-z0-9-]{0,63}$`).
 */
export function createInstanceDensityOverrideCommands(params: {
  readonly instanceId: string;
  readonly baseMaterial: Material;
  readonly existingMaterialIds: readonly string[];
  readonly densityKgPerM3: number;
  readonly declaredBy: string;
  readonly declaredAt: string;
}): readonly EditCommand[] {
  const { instanceId, baseMaterial, existingMaterialIds, densityKgPerM3, declaredBy, declaredAt } =
    params;

  const rawOverrideId = `${instanceId}-custom-mat`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const customId = rawOverrideId.replace(/^-+/, "").slice(0, 64) || "custom-mat";

  const customMaterial: Material = {
    ...baseMaterial,
    id: customId,
    name: `${baseMaterial.name} (${instanceId} 사용자 밀도)`,
    density: {
      value: densityKgPerM3,
      unit: "kg/m^3",
      badge: "declared",
      source: {
        ref: `인스턴스 ${instanceId} 밀도 사용자 선언 (${formatDensityKgPerM3(densityKgPerM3)} kg/m³; 기반 재질 ${baseMaterial.id})`,
        declared_by: declaredBy,
        declared_at: declaredAt,
      },
    },
  };

  const exists = existingMaterialIds.includes(customId);
  const materialCmd: EditCommand = exists
    ? { type: "replace_material_def", material: customMaterial }
    : { type: "add_material_def", material: customMaterial };

  if (baseMaterial.id === customId) {
    return [materialCmd];
  }

  return [materialCmd, createSetInstanceMaterialCommand(instanceId, customId)];
}
