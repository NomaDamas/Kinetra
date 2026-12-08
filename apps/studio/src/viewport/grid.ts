import type { Vec3 } from "./math.ts";

/**
 * Metric SI ground grid on the z = 0 plane (`right-handed, +Z up`).
 *
 * All spacing values are strict SI metres (`unit: "m"`).
 * Visual colours map to `@kinetra/ui/tokens.css` semantic tokens rather than raw literals.
 */

export type GridLineKind = "minor" | "major" | "axis-x" | "axis-y";

export interface GridLineSegment {
  readonly start: Vec3;
  readonly end: Vec3;
  readonly kind: GridLineKind;
  readonly coordinateM: number;
}

export interface GridConfig {
  /** Half-extent of the square grid along ±X and ±Y in metres. */
  readonly extentM: number;
  /** Spacing between minor grid lines in metres (SI). */
  readonly minorStepM: number;
  /** Spacing between major grid lines in metres (must be a positive integer multiple of minorStepM). */
  readonly majorStepM: number;
  /** Elevation of the ground plane in metres (0 for standard workbench ground). */
  readonly planeZM: number;
  /** Whether to highlight the +X and +Y world axes on z = planeZM. */
  readonly showAxes: boolean;
  /** Whether the grid is currently visible. */
  readonly visible: boolean;
  /** SI unit label (closed vocabulary: always "m"). */
  readonly unit: "m";
}

export interface GridStyleTokens {
  readonly minorColorToken: string;
  readonly majorColorToken: string;
  readonly axisXColorToken: string;
  readonly axisYColorToken: string;
  readonly axisZColorToken: string;
}

export const DEFAULT_GRID_STYLE_TOKENS: GridStyleTokens = Object.freeze({
  minorColorToken: "--kin-color-border-subtle",
  majorColorToken: "--kin-color-border-default",
  axisXColorToken: "--kin-color-status-danger",
  axisYColorToken: "--kin-color-status-warning",
  axisZColorToken: "--kin-color-accent-primary",
});

export const DEFAULT_GRID_CONFIG: GridConfig = Object.freeze({
  extentM: 10,
  minorStepM: 0.25,
  majorStepM: 1,
  planeZM: 0,
  showAxes: true,
  visible: true,
  unit: "m",
});

/** Allowed adaptive SI metric spacings (metres), ordered small -> large. */
const METRIC_STEPS_M: readonly number[] = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50];

export function createGridConfig(overrides: Partial<Omit<GridConfig, "unit">> = {}): GridConfig {
  const minorStepM =
    overrides.minorStepM !== undefined && Number.isFinite(overrides.minorStepM) && overrides.minorStepM > 0
      ? overrides.minorStepM
      : DEFAULT_GRID_CONFIG.minorStepM;
  const rawMajor =
    overrides.majorStepM !== undefined && Number.isFinite(overrides.majorStepM) && overrides.majorStepM > 0
      ? overrides.majorStepM
      : Math.max(minorStepM * 4, DEFAULT_GRID_CONFIG.majorStepM);
  const ratio = Math.max(1, Math.round(rawMajor / minorStepM));
  const majorStepM = roundMetric(minorStepM * ratio);
  const extentM =
    overrides.extentM !== undefined && Number.isFinite(overrides.extentM) && overrides.extentM > 0
      ? overrides.extentM
      : DEFAULT_GRID_CONFIG.extentM;
  const planeZM =
    overrides.planeZM !== undefined && Number.isFinite(overrides.planeZM)
      ? overrides.planeZM
      : DEFAULT_GRID_CONFIG.planeZM;

  return {
    extentM,
    minorStepM,
    majorStepM,
    planeZM,
    showAxes: overrides.showAxes ?? DEFAULT_GRID_CONFIG.showAxes,
    visible: overrides.visible ?? DEFAULT_GRID_CONFIG.visible,
    unit: "m",
  };
}

/**
 * Choose an SI metric grid spacing appropriate for the current camera distance so the
 * workbench stays legible from millimetre assemblies up to 100 m test tracks.
 */
export function adaptGridForCameraDistance(
  cameraDistanceM: number,
  base: GridConfig = DEFAULT_GRID_CONFIG,
): GridConfig {
  const dist = Number.isFinite(cameraDistanceM) && cameraDistanceM > 0 ? cameraDistanceM : 2.5;
  const targetMinor = dist / 15;
  let minor = METRIC_STEPS_M[0]!;
  for (const step of METRIC_STEPS_M) {
    if (step <= targetMinor) {
      minor = step;
    } else {
      break;
    }
  }
  const major = roundMetric(minor * 4);
  const extentM = Math.max(base.extentM, major * 10);
  return createGridConfig({
    ...base,
    minorStepM: minor,
    majorStepM: major,
    extentM,
  });
}

export interface GridGeometry {
  readonly config: GridConfig;
  readonly lines: readonly GridLineSegment[];
  readonly minorCount: number;
  readonly majorCount: number;
  readonly axisCount: number;
}

/**
 * Generate deterministic metric grid line segments on `z = config.planeZM` covering
 * `[-extentM, +extentM]` along both X and Y.
 */
export function buildGridGeometry(config: GridConfig = DEFAULT_GRID_CONFIG): GridGeometry {
  if (!config.visible) {
    return {
      config,
      lines: [],
      minorCount: 0,
      majorCount: 0,
      axisCount: 0,
    };
  }

  const lines: GridLineSegment[] = [];
  let minorCount = 0;
  let majorCount = 0;
  let axisCount = 0;

  const stepsPerHalf = Math.max(1, Math.floor(config.extentM / config.minorStepM + 1e-9));
  const clampedExtent = roundMetric(stepsPerHalf * config.minorStepM);
  const majorEvery = Math.max(1, Math.round(config.majorStepM / config.minorStepM));
  const z = config.planeZM;

  for (let i = -stepsPerHalf; i <= stepsPerHalf; i += 1) {
    const coord = roundMetric(i * config.minorStepM);
    const isOrigin = i === 0;
    const isMajor = i % majorEvery === 0;

    // Line parallel to X (constant y = coord) -> at y = 0 this is the X axis
    const xLineKind: GridLineKind =
      isOrigin && config.showAxes ? "axis-x" : isMajor ? "major" : "minor";
    lines.push({
      start: { x: -clampedExtent, y: coord, z },
      end: { x: clampedExtent, y: coord, z },
      kind: xLineKind,
      coordinateM: coord,
    });
    if (xLineKind === "axis-x") axisCount += 1;
    else if (xLineKind === "major") majorCount += 1;
    else minorCount += 1;

    // Line parallel to Y (constant x = coord) -> at x = 0 this is the Y axis
    const yLineKind: GridLineKind =
      isOrigin && config.showAxes ? "axis-y" : isMajor ? "major" : "minor";
    lines.push({
      start: { x: coord, y: -clampedExtent, z },
      end: { x: coord, y: clampedExtent, z },
      kind: yLineKind,
      coordinateM: coord,
    });
    if (yLineKind === "axis-y") axisCount += 1;
    else if (yLineKind === "major") majorCount += 1;
    else minorCount += 1;
  }

  return {
    config,
    lines,
    minorCount,
    majorCount,
    axisCount,
  };
}

/**
 * Format an SI metric grid spacing label (e.g. "0.25 m", "1 m") with explicit SI unit.
 */
export function formatMetricStep(stepM: number): string {
  const rounded = roundMetric(stepM);
  return `${rounded} m`;
}

function roundMetric(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
