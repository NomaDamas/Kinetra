/**
 * FL-04 Water surface overlay & fluid approximation label contracts (`#297`, FL-04a `#298`, FL-04b `#299`).
 *
 * Authority:
 * - Issue #297 `[FL-04] 수면 표시와 유체 라벨` (G6, V1, V5)
 * - FL-02a `data/liquids/*.json` (`Liquid` schema) and `data/bodies/*.json` (`Body.surface_liquids`)
 * - FL-02b `WaterBody` horizontal region + elevation + depth + liquid reference
 * - FL-03a/b/c approximation labels from `packages/engine/src/kinetra_engine/fluid/`
 * - FL-04a visual-only wave honesty notice & trajectory-hash invariance contract
 * - FL-04b required fluid approximation labels and automatic "이 모델이 보지 않는 것" list
 *
 * Rules:
 * - Never hardcode gravity or liquid density literals anywhere in this module; density and its
 *   V5 provenance badge/source always flow from `Liquid` (`data/liquids/*.json`) or an explicit
 *   user-declared liquid definition.
 * - Visual wave animation affects only screen-space overlay rendering and never modifies physical
 *   water surface elevation or simulation trajectory hashes.
 */

import type { Badge, Body, Liquid, Placement, Quantity, Source } from "@kinetra/schemas";
import type { Vec3 } from "../viewport/math.ts";

/** Exact FL-03a buoyancy approximation label emitted by `packages/engine/src/kinetra_engine/fluid/buoyancy.py`. */
export const BUOYANCY_APPROX_LABEL = "근사: 부력(프록시의 잠긴 부피)" as const;

/** Exact FL-03b underwater drag approximation label emitted by `packages/engine/src/kinetra_engine/fluid/water_drag.py`. */
export const WATER_DRAG_APPROX_LABEL = "근사: 수중 항력(집중 계수)" as const;

/** Exact FL-03c added-mass approximation label emitted by `packages/engine/src/kinetra_engine/fluid/added_mass.py`. */
export const ADDED_MASS_APPROX_LABEL = "근사: 부가질량(형상 계수, 완전 잠김 기준)" as const;

/** Exact FL-04b compact visual-only wave model label for inspector & assumption table. */
export const VISUAL_WAVES_MODEL_LABEL = "시각 전용: 파도" as const;

/** Exact FL-04a viewport banner phrase when visual wave animation is enabled. */
export const VISUAL_WAVES_HONESTY_NOTICE = "파도: 시각 전용(물리 수면은 평면)" as const;

/** Exact FL-04b out-of-model fluid phenomena automatically appended to water verdict cards. */
export const WATER_OUT_OF_MODEL_ITEMS = [
  "파도 하중",
  "조파 저항",
  "슬로싱",
  "공동",
] as const;

export type WaterOutOfModelItem = (typeof WATER_OUT_OF_MODEL_ITEMS)[number];

/** Full exclusion heading for verdict cards containing water bodies (FL-04b). */
export const WATER_OUT_OF_MODEL_HEADING = "이 모델이 보지 않는 것" as const;

/**
 * Water body region matching FL-02b `WaterBody` and FL-03a `WaterColumn` geometry.
 *
 * Right-handed +Z up SI metres:
 * - Footprint is a `length` (local X) x `width` (local Y) rectangle centred at `(placement.x, placement.y)`
 *   rotated by `placement.yaw` [rad] counter-clockwise about +Z.
 * - Vertical water column spans `[surfaceElevationM - depthM, surfaceElevationM]`, with `depthM > 0`.
 * - Accepts either plain SI numbers or `Quantity` objects (`{ value, unit, badge, source }`) for
 *   seamless compatibility with both `WaterBody` JSON and resolved engine `WaterColumn` payloads.
 */
export interface WaterBodySpec {
  readonly id: string;
  readonly name?: string;
  readonly liquidId: string;
  readonly placement: Pick<Placement, "x" | "y" | "yaw"> & Partial<Pick<Placement, "badge" | "source">>;
  readonly lengthM: number | Quantity;
  readonly widthM: number | Quantity;
  readonly surfaceElevationM: number | Quantity;
  readonly depthM: number | Quantity;
}

/** Resolved liquid physical density + V5 provenance (always sourced from `data/liquids/*.json` or user declaration). */
export interface ResolvedLiquidInfo {
  readonly id: string;
  readonly name: string;
  readonly densityKgPerM3: number;
  readonly densityUnit: "kg/m^3";
  readonly densityBadge: Badge;
  readonly densitySource: Source;
  readonly dynamicViscosityPaS?: number;
  readonly referenceTemperatureK?: number;
  readonly referencePressurePa?: number;
  readonly salinityGPerKg?: number;
  /** True when this liquid is NOT naturally present on the current planet's `surface_liquids.liquids`. */
  readonly declaredOnPlanet: boolean;
  /** Citation note from `body.surface_liquids.note` when available. */
  readonly planetAvailabilityNote?: string;
}

/** Normalized numeric geometry of one `WaterBodySpec` in +Z up SI metres. */
export interface NormalizedWaterBody {
  readonly id: string;
  readonly label: string;
  readonly liquidId: string;
  readonly x: number;
  readonly y: number;
  readonly yaw: number;
  readonly lengthM: number;
  readonly widthM: number;
  readonly surfaceElevationM: number;
  readonly depthM: number;
  readonly bedElevationM: number;
  readonly areaM2: number;
  readonly volumeM3: number;
  readonly liquid: ResolvedLiquidInfo;
}

/** Visual-only wave rendering configuration (never affects physics or trajectory hashes). */
export interface VisualWaveOptions {
  readonly enabled: boolean;
  /** Visual ripple phase [rad] driven purely by client animation clock. */
  readonly phaseRad?: number;
  /** Number of visual ripple lines across the water footprint (clamped to [2, 12]). */
  readonly rippleCount?: number;
}

export type FluidModelLabelKind = "buoyancy" | "water_drag" | "added_mass" | "visual_waves";

export interface FluidModelLabelEntry {
  readonly kind: FluidModelLabelKind;
  readonly text: string;
  readonly category: "approximation" | "visual_only";
  readonly enabled: boolean;
  readonly detail: string;
}

export interface FluidLabelOptions {
  readonly addedMassEnabled?: boolean;
  readonly visualWavesEnabled?: boolean;
}

export interface FluidLabelsSummary {
  readonly hasWater: boolean;
  readonly labels: readonly FluidModelLabelEntry[];
  readonly outOfModelItems: readonly WaterOutOfModelItem[];
  readonly visualWaveNotice: string | null;
}

export interface FluidVerdictCardValidation {
  readonly valid: boolean;
  readonly missingLabels: readonly string[];
  readonly missingOutOfModelItems: readonly string[];
}

function unwrapMetricValue(input: number | Quantity, fieldName: string): number {
  const value = typeof input === "number" ? input : input.value;
  if (!Number.isFinite(value)) {
    throw new Error(`WaterBody.${fieldName} must be finite, got ${String(value)}`);
  }
  return value;
}

/**
 * Resolve a `Liquid` record (from `data/liquids/*.json` or a user declaration) against an optional
 * planet `Body` (`data/bodies/*.json`) to preserve exact V5 provenance badges without hardcoding
 * any liquid density literal.
 */
export function resolveLiquidInfo(
  liquid: Liquid,
  planetBody?: Pick<Body, "id" | "surface_liquids"> | null,
): ResolvedLiquidInfo {
  const densityValue = liquid.density.value;
  if (!Number.isFinite(densityValue) || densityValue <= 0) {
    throw new Error(`Liquid "${liquid.id}" density must be finite and > 0, got ${String(densityValue)}`);
  }

  const naturalLiquids = planetBody?.surface_liquids?.liquids;
  const isNaturallyPresent =
    naturalLiquids === undefined ? true : naturalLiquids.includes(liquid.id);
  const declaredOnPlanet = !isNaturallyPresent || liquid.density.badge === "declared";
  const effectiveBadge: Badge = declaredOnPlanet ? "declared" : liquid.density.badge;

  return {
    id: liquid.id,
    name: liquid.name,
    densityKgPerM3: densityValue,
    densityUnit: liquid.density.unit,
    densityBadge: effectiveBadge,
    densitySource: liquid.density.source,
    dynamicViscosityPaS: liquid.dynamic_viscosity.value,
    referenceTemperatureK: liquid.reference_temperature.value,
    referencePressurePa: liquid.reference_pressure.value,
    salinityGPerKg: liquid.salinity_g_per_kg,
    declaredOnPlanet,
    planetAvailabilityNote: planetBody?.surface_liquids?.note,
  };
}

/**
 * Validate and normalize a `WaterBodySpec` with its resolved `Liquid` definition.
 * Enforces positive finite dimensions (`lengthM > 0`, `widthM > 0`, `depthM > 0`) and finite pose.
 */
export function normalizeWaterBody(
  waterBody: WaterBodySpec,
  liquid: Liquid,
  planetBody?: Pick<Body, "id" | "surface_liquids"> | null,
): NormalizedWaterBody {
  if (!waterBody.id || waterBody.id.trim().length === 0) {
    throw new Error("WaterBody.id must be a non-empty string");
  }
  if (liquid.id !== waterBody.liquidId) {
    throw new Error(
      `WaterBody "${waterBody.id}" references liquid "${waterBody.liquidId}", got "${liquid.id}"`,
    );
  }

  const x = waterBody.placement.x;
  const y = waterBody.placement.y;
  const yaw = waterBody.placement.yaw;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(yaw)) {
    throw new Error(`WaterBody "${waterBody.id}" placement (x, y, yaw) must be finite`);
  }

  const lengthM = unwrapMetricValue(waterBody.lengthM, "lengthM");
  const widthM = unwrapMetricValue(waterBody.widthM, "widthM");
  const surfaceElevationM = unwrapMetricValue(waterBody.surfaceElevationM, "surfaceElevationM");
  const depthM = unwrapMetricValue(waterBody.depthM, "depthM");

  if (lengthM <= 0) {
    throw new Error(`WaterBody "${waterBody.id}" lengthM must be > 0, got ${String(lengthM)}`);
  }
  if (widthM <= 0) {
    throw new Error(`WaterBody "${waterBody.id}" widthM must be > 0, got ${String(widthM)}`);
  }
  if (depthM <= 0) {
    throw new Error(`WaterBody "${waterBody.id}" depthM must be > 0, got ${String(depthM)}`);
  }

  const resolvedLiquid = resolveLiquidInfo(liquid, planetBody);

  return {
    id: waterBody.id,
    label: waterBody.name ?? waterBody.id,
    liquidId: waterBody.liquidId,
    x,
    y,
    yaw,
    lengthM,
    widthM,
    surfaceElevationM,
    depthM,
    bedElevationM: surfaceElevationM - depthM,
    areaM2: lengthM * widthM,
    volumeM3: lengthM * widthM * depthM,
    liquid: resolvedLiquid,
  };
}

/**
 * Transform a water-body local point `(lx, ly, worldZ)` into world coordinates (+Z up, metres),
 * matching `WaterColumn.local_to_world_point` in `packages/engine/src/kinetra_engine/fluid/buoyancy.py`.
 */
export function waterLocalToWorld(
  water: Pick<NormalizedWaterBody, "x" | "y" | "yaw">,
  localX: number,
  localY: number,
  worldZ: number,
): Vec3 {
  const c = Math.cos(water.yaw);
  const s = Math.sin(water.yaw);
  return {
    x: water.x + c * localX - s * localY,
    y: water.y + s * localX + c * localY,
    z: worldZ,
  };
}

/**
 * Return the 4 counter-clockwise world corners of a water body's flat horizontal plane at `worldZ`.
 * Corners are ordered `(-L/2, -W/2)`, `(+L/2, -W/2)`, `(+L/2, +W/2)`, `(-L/2, +W/2)`.
 */
export function waterHorizontalCornersWorld(
  water: Pick<NormalizedWaterBody, "x" | "y" | "yaw" | "lengthM" | "widthM">,
  worldZ: number,
): readonly [Vec3, Vec3, Vec3, Vec3] {
  const hl = water.lengthM * 0.5;
  const hw = water.widthM * 0.5;
  return [
    waterLocalToWorld(water, -hl, -hw, worldZ),
    waterLocalToWorld(water, hl, -hw, worldZ),
    waterLocalToWorld(water, hl, hw, worldZ),
    waterLocalToWorld(water, -hl, hw, worldZ),
  ];
}

/**
 * Build the deterministic list of fluid approximation & visual-only labels for inspector,
 * assumption table, and verdict cards (FL-03a/b/c, FL-04a, FL-04b).
 */
export function buildFluidLabelsSummary(
  waterBodies: readonly NormalizedWaterBody[],
  options: FluidLabelOptions = {},
): FluidLabelsSummary {
  if (waterBodies.length === 0) {
    return {
      hasWater: false,
      labels: [],
      outOfModelItems: [],
      visualWaveNotice: null,
    };
  }

  const addedMassEnabled = options.addedMassEnabled ?? true;
  const visualWavesEnabled = options.visualWavesEnabled ?? false;

  const labels: FluidModelLabelEntry[] = [
    {
      kind: "buoyancy",
      text: BUOYANCY_APPROX_LABEL,
      category: "approximation",
      enabled: true,
      detail: "수역 기둥과 충돌 프록시의 교집합 부피·도심으로 부력을 계산합니다(물리 수면은 평면).",
    },
    {
      kind: "water_drag",
      text: WATER_DRAG_APPROX_LABEL,
      category: "approximation",
      enabled: true,
      detail: "잠긴 비율에 따라 액체 밀도와 대기 밀도를 가중해 집중 2차 항력을 적용합니다.",
    },
    {
      kind: "added_mass",
      text: ADDED_MASS_APPROX_LABEL,
      category: "approximation",
      enabled: addedMassEnabled,
      detail: addedMassEnabled
        ? "형상별 부가질량 계수를 완전 잠김 기준의 관성 증가 + 중력 보상으로 적용합니다."
        : "부가질량 근사가 꺼져 있습니다.",
    },
    {
      kind: "visual_waves",
      text: VISUAL_WAVES_MODEL_LABEL,
      category: "visual_only",
      enabled: visualWavesEnabled,
      detail: VISUAL_WAVES_HONESTY_NOTICE,
    },
  ];

  return {
    hasWater: true,
    labels,
    outOfModelItems: [...WATER_OUT_OF_MODEL_ITEMS],
    visualWaveNotice: visualWavesEnabled ? VISUAL_WAVES_HONESTY_NOTICE : null,
  };
}

/**
 * Verify that a rendered verdict card for a project containing water bodies includes every required
 * FL-04b fluid approximation label and every required "이 모델이 보지 않는 것" exclusion item.
 *
 * Used by render tests (FL-04b DoD: "수역이 있는데 라벨이 빠진 판정 카드는 렌더 테스트가 실패한다").
 */
export function validateWaterVerdictCardText(
  renderedText: string,
  waterBodies: readonly NormalizedWaterBody[],
  options: Pick<FluidLabelOptions, "addedMassEnabled"> = {},
): FluidVerdictCardValidation {
  if (waterBodies.length === 0) {
    return { valid: true, missingLabels: [], missingOutOfModelItems: [] };
  }

  const requiredLabels: string[] = [BUOYANCY_APPROX_LABEL, WATER_DRAG_APPROX_LABEL];
  if (options.addedMassEnabled ?? true) {
    requiredLabels.push(ADDED_MASS_APPROX_LABEL);
  }

  const missingLabels = requiredLabels.filter((label) => !renderedText.includes(label));
  const missingOutOfModelItems = WATER_OUT_OF_MODEL_ITEMS.filter(
    (item) => !renderedText.includes(item),
  );

  return {
    valid: missingLabels.length === 0 && missingOutOfModelItems.length === 0,
    missingLabels,
    missingOutOfModelItems,
  };
}

/**
 * Compute a deterministic canonical fingerprint for the physical water-column input payload.
 * Visual wave state is intentionally excluded: toggling visual waves MUST produce an identical
 * physical payload fingerprint (FL-04a trajectory-hash invariance contract).
 */
export function buildPhysicalWaterPayload(
  waterBodies: readonly NormalizedWaterBody[],
  _visualWaves?: VisualWaveOptions,
): readonly {
  readonly id: string;
  readonly liquidId: string;
  readonly densityKgPerM3: number;
  readonly x: number;
  readonly y: number;
  readonly yaw: number;
  readonly lengthM: number;
  readonly widthM: number;
  readonly surfaceElevationM: number;
  readonly depthM: number;
}[] {
  return waterBodies.map((wb) => ({
    id: wb.id,
    liquidId: wb.liquidId,
    densityKgPerM3: wb.liquid.densityKgPerM3,
    x: wb.x,
    y: wb.y,
    yaw: wb.yaw,
    lengthM: wb.lengthM,
    widthM: wb.widthM,
    surfaceElevationM: wb.surfaceElevationM,
    depthM: wb.depthM,
  }));
}

export function formatWaterMeters(value: number): string {
  if (!Number.isFinite(value)) return "–";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 10) return value.toFixed(2);
  return Number(value.toFixed(3)).toString();
}

export function formatWaterDensity(value: number): string {
  if (!Number.isFinite(value)) return "–";
  return Number(value.toFixed(4)).toString();
}
