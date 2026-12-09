/**
 * W-06 Uniform gravity model label, validity scope disclosure, and verdict/assumption-table wiring.
 *
 * Keeps W-06 (`#464`) strictly aligned with:
 * - Python engine (`packages/engine/src/kinetra_engine/compiler/gravity_label.py`)
 * - J-04a VerdictCard (`apps/studio/src/verdict/card.ts`)
 * - J-04b AssumptionEditor (`apps/studio/src/verdict/assumption-editor.ts`)
 * - Architecture spec (`docs/architecture/model-labels.md`)
 *
 * Rules enforced (V1 / V5 / C4):
 * - Zero hardcoded gravity or liquid-density literals anywhere in this module.
 * - Planetary mean radii `R` are cited (`cite`, NASA NSSDCA fact sheets accessed 2026-11-11)
 *   and used ONLY for approximation-scope disclosure (`2h/R`, `d/R`), never for physics.
 * - Model labels are purely informational and never alter `g` from `data/bodies/*.json`.
 */

import {
  buildVerdictCardViewModel,
  GRAVITY_GRADIENT_EXCLUSION,
  type OutOfModelExclusionItem,
  type VerdictCardInput,
  type VerdictCardViewModel,
} from "./card.ts";
import {
  createAssumptionEditorState,
  type AssumptionEditorState,
  type CreateAssumptionEditorStateOptions,
} from "./assumption-editor.ts";

export type S1PlanetId = "earth" | "mars" | "moon";

/** Canonical W-06 model label shown on compile results and assumption tables for all 3 planets. */
export const UNIFORM_GRAVITY_MODEL_LABEL = "근사: 균일 중력(행성별 g 하나)" as const;

/** Canonical W-03b lumped-drag model label (shown on Earth & Mars where atmosphere density > 0). */
export const LUMPED_DRAG_MODEL_LABEL = "근사: 집중 항력" as const;

/** Canonical W-06 out-of-model phrase for verdict cards ("이 모델이 보지 않는 것"). */
export const GRAVITY_OUT_OF_MODEL_PHRASE = "높이에 따른 중력 변화, 중력 구배" as const;

/** Default relative gravity error (2h/R) caution threshold (0.1%). */
export const DEFAULT_GRAVITY_WARN_RELATIVE_ERROR = 0.001;

/** Default relative gravity error (2h/R) out-of-model threshold (1%). */
export const DEFAULT_GRAVITY_OUT_OF_MODEL_RELATIVE_ERROR = 0.01;

/** Default horizontal direction tilt (d/R) caution threshold (0.001 rad). */
export const DEFAULT_GRAVITY_WARN_TILT_RAD = 0.001;

/** Default horizontal direction tilt (d/R) out-of-model threshold (0.01 rad). */
export const DEFAULT_GRAVITY_OUT_OF_MODEL_TILT_RAD = 0.01;

export interface CitedPlanetRadius {
  readonly planet: S1PlanetId;
  readonly radiusM: number;
  readonly badge: "cite";
  readonly sourceRef: string;
  readonly sourceUrl: string;
  readonly accessedDate: string;
}

/**
 * Cited volumetric mean radii [m] for documentation and W-06 validity-scope disclosure ONLY.
 * Never used in simulation physics or to compute/override `g`.
 */
export const CITED_PLANET_MEAN_RADIUS_M: Readonly<Record<S1PlanetId, CitedPlanetRadius>> = {
  earth: {
    planet: "earth",
    radiusM: 6_371_000,
    badge: "cite",
    sourceRef: "NASA NSSDCA Earth Fact Sheet (updated 2024-11-15), Volumetric mean radius (km)",
    sourceUrl: "https://nssdc.gsfc.nasa.gov/planetary/factsheet/earthfact.html",
    accessedDate: "2026-11-11",
  },
  mars: {
    planet: "mars",
    radiusM: 3_389_500,
    badge: "cite",
    sourceRef: "NASA NSSDCA Mars Fact Sheet (updated 2025-05-19), Volumetric mean radius (km)",
    sourceUrl: "https://nssdc.gsfc.nasa.gov/planetary/factsheet/marsfact.html",
    accessedDate: "2026-11-11",
  },
  moon: {
    planet: "moon",
    radiusM: 1_737_400,
    badge: "cite",
    sourceRef: "NASA NSSDCA Moon Fact Sheet (updated 2024-01-11), Volumetric mean radius (km)",
    sourceUrl: "https://nssdc.gsfc.nasa.gov/planetary/factsheet/moonfact.html",
    accessedDate: "2026-11-11",
  },
} as const;

export type GravityValidityStatus = "within_model" | "caution" | "out_of_model";

export interface GravityValidityDisclosure {
  readonly planet: S1PlanetId;
  readonly radius: CitedPlanetRadius;
  readonly maxAltitudeM: number;
  readonly maxHorizontalRangeM: number;
  readonly approxRelativeError: number;
  readonly exactRelativeError: number;
  readonly horizontalTiltRad: number;
  readonly status: GravityValidityStatus;
  readonly withinValidityScope: boolean;
  readonly modelLabel: typeof UNIFORM_GRAVITY_MODEL_LABEL;
  readonly outOfModelItem: OutOfModelExclusionItem;
  readonly warnings: readonly string[];
}

/** Deduplicate and ensure W-06 `UNIFORM_GRAVITY_MODEL_LABEL` is present on all three planets. */
export function ensureUniformGravityModelLabel(
  labels: readonly string[] = [],
): readonly string[] {
  const out: string[] = [];
  for (const lbl of labels) {
    if (lbl && !out.includes(lbl)) {
      out.push(lbl);
    }
  }
  if (!out.includes(UNIFORM_GRAVITY_MODEL_LABEL)) {
    out.push(UNIFORM_GRAVITY_MODEL_LABEL);
  }
  return out;
}

/**
 * Default model labels for an S1 planet:
 * - Earth & Mars: lumped drag (W-03b) + uniform gravity (W-06)
 * - Moon: uniform gravity (W-06) (no drag because Moon atmosphere density is 0)
 */
export function planetDefaultModelLabels(
  planet: S1PlanetId,
  extraLabels: readonly string[] = [],
): readonly string[] {
  const base: string[] =
    planet === "moon"
      ? [UNIFORM_GRAVITY_MODEL_LABEL]
      : [LUMPED_DRAG_MODEL_LABEL, UNIFORM_GRAVITY_MODEL_LABEL];
  const out = [...base];
  for (const lbl of extraLabels) {
    if (lbl && !out.includes(lbl)) {
      out.push(lbl);
    }
  }
  return out;
}

/** First-order uniform-gravity relative error `2 * |h| / R` (`docs/architecture/model-labels.md`). */
export function computeApproxGravityRelativeError(
  altitudeM: number,
  planet: S1PlanetId,
): number {
  if (!Number.isFinite(altitudeM)) {
    throw new RangeError(`altitudeM must be finite, got ${String(altitudeM)}`);
  }
  const r = CITED_PLANET_MEAN_RADIUS_M[planet].radiusM;
  return (2 * Math.abs(altitudeM)) / r;
}

/** Exact inverse-square relative gravity difference `|1 - (R / (R + h))^2|`. */
export function computeExactGravityRelativeError(
  altitudeM: number,
  planet: S1PlanetId,
): number {
  if (!Number.isFinite(altitudeM)) {
    throw new RangeError(`altitudeM must be finite, got ${String(altitudeM)}`);
  }
  const r = CITED_PLANET_MEAN_RADIUS_M[planet].radiusM;
  const rEff = r + altitudeM;
  if (rEff <= 0) {
    throw new RangeError(`altitudeM ${altitudeM} cannot reach planet centre (R=${r} m)`);
  }
  const ratio = r / rEff;
  return Math.abs(1 - ratio * ratio);
}

/** Assess uniform-gravity validity scope at altitude `maxAltitudeM` and horizontal range `maxHorizontalRangeM`. */
export function assessGravityValidityScope(options: {
  readonly planet: S1PlanetId;
  readonly maxAltitudeM: number;
  readonly maxHorizontalRangeM?: number;
  readonly warnRelativeError?: number;
  readonly outOfModelRelativeError?: number;
  readonly warnTiltRad?: number;
  readonly outOfModelTiltRad?: number;
}): GravityValidityDisclosure {
  const {
    planet,
    maxAltitudeM,
    maxHorizontalRangeM = 0,
    warnRelativeError = DEFAULT_GRAVITY_WARN_RELATIVE_ERROR,
    outOfModelRelativeError = DEFAULT_GRAVITY_OUT_OF_MODEL_RELATIVE_ERROR,
    warnTiltRad = DEFAULT_GRAVITY_WARN_TILT_RAD,
    outOfModelTiltRad = DEFAULT_GRAVITY_OUT_OF_MODEL_TILT_RAD,
  } = options;

  if (!Number.isFinite(maxAltitudeM)) {
    throw new RangeError(`maxAltitudeM must be finite, got ${String(maxAltitudeM)}`);
  }
  if (!Number.isFinite(maxHorizontalRangeM) || maxHorizontalRangeM < 0) {
    throw new RangeError(`maxHorizontalRangeM must be finite and >= 0, got ${String(maxHorizontalRangeM)}`);
  }

  const radius = CITED_PLANET_MEAN_RADIUS_M[planet];
  const approxRelativeError = computeApproxGravityRelativeError(maxAltitudeM, planet);
  const exactRelativeError = computeExactGravityRelativeError(maxAltitudeM, planet);
  const horizontalTiltRad = maxHorizontalRangeM / radius.radiusM;

  const warnings: string[] = [];
  const altOom = approxRelativeError >= outOfModelRelativeError;
  const altWarn = !altOom && approxRelativeError >= warnRelativeError;
  const rangeOom = horizontalTiltRad >= outOfModelTiltRad;
  const rangeWarn = !rangeOom && horizontalTiltRad >= warnTiltRad;

  if (altOom) {
    warnings.push(
      `모델 범위 밖(균일 중력): ${planet} 고도 ${maxAltitudeM} m에서 상대 중력 차이 2h/R ≈ ${(approxRelativeError * 100).toFixed(2)}% (${GRAVITY_OUT_OF_MODEL_PHRASE})`,
    );
  } else if (altWarn) {
    warnings.push(
      `주의(균일 중력 근사): ${planet} 고도 ${maxAltitudeM} m에서 상대 중력 차이 2h/R ≈ ${(approxRelativeError * 100).toFixed(3)}%`,
    );
  }

  if (rangeOom) {
    warnings.push(
      `모델 범위 밖(평지 균일 중력): ${planet} 수평 거리 ${maxHorizontalRangeM} m에서 중력 방향 기울기 d/R ≈ ${horizontalTiltRad.toFixed(4)} rad`,
    );
  } else if (rangeWarn) {
    warnings.push(
      `주의(평지 근사): ${planet} 수평 거리 ${maxHorizontalRangeM} m에서 중력 방향 기울기 d/R ≈ ${horizontalTiltRad.toFixed(4)} rad`,
    );
  }

  const status: GravityValidityStatus =
    altOom || rangeOom ? "out_of_model" : altWarn || rangeWarn ? "caution" : "within_model";

  return {
    planet,
    radius,
    maxAltitudeM,
    maxHorizontalRangeM,
    approxRelativeError,
    exactRelativeError,
    horizontalTiltRad,
    status,
    withinValidityScope: status !== "out_of_model",
    modelLabel: UNIFORM_GRAVITY_MODEL_LABEL,
    outOfModelItem: GRAVITY_GRADIENT_EXCLUSION,
    warnings,
  };
}

/**
 * Audit that a rendered/view-model verdict card carries W-06 disclosures:
 * - `"근사: 균일 중력(행성별 g 하나)"` in model labels
 * - `"높이에 따른 중력 변화, 중력 구배"` in `"이 모델이 보지 않는 것"`
 * Returns violation messages (empty array = pass).
 */
export function auditUniformGravityDisclosures(input: {
  readonly modelLabels: readonly string[];
  readonly exclusions: readonly OutOfModelExclusionItem[];
}): readonly string[] {
  const violations: string[] = [];
  if (!input.modelLabels.includes(UNIFORM_GRAVITY_MODEL_LABEL)) {
    violations.push(`Missing W-06 model label: "${UNIFORM_GRAVITY_MODEL_LABEL}"`);
  }
  const hasGravityExclusion = input.exclusions.some((item) =>
    item.description.includes(GRAVITY_OUT_OF_MODEL_PHRASE),
  );
  if (!hasGravityExclusion) {
    violations.push(`Missing W-06 out-of-model exclusion: "${GRAVITY_OUT_OF_MODEL_PHRASE}"`);
  }
  return violations;
}

/** Build a `VerdictCardViewModel` with W-06 uniform-gravity model label and exclusion automatically enforced. */
export function buildVerdictCardWithUniformGravity(
  input: VerdictCardInput,
): VerdictCardViewModel {
  return buildVerdictCardViewModel({
    ...input,
    modelLabels: ensureUniformGravityModelLabel(input.modelLabels),
    includeGravityGradientExclusion: true,
  });
}

/** Create an `AssumptionEditorState` with W-06 uniform-gravity model label automatically ensured. */
export function createAssumptionEditorStateWithUniformGravity(
  options: CreateAssumptionEditorStateOptions,
): AssumptionEditorState {
  return createAssumptionEditorState({
    ...options,
    modelLabels: ensureUniformGravityModelLabel(options.modelLabels),
  });
}
