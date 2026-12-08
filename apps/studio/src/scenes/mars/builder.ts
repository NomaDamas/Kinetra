/**
 * Deterministic Mars Plain Scene Builder (W-02b, Issue #79).
 *
 * Builds the Mars flat-plain scene descriptor from authoritative `data/bodies/mars.json` (W-01)
 * and CC0 assets registered in `assets/LEDGER.csv` (W-02d).
 *
 * Rules:
 * - Zero hardcoded gravity literals (verified by `test_bodies_no_gravity_literal_in_engine_or_client_code`).
 * - Insolation-driven lighting: Mars solar irradiance (`body.insolation.value`, 586.2 W/m^2 from
 *   NASA NSSDCA Mars Fact Sheet) relative to 1 AU reference irradiance (1361.0 W/m^2 from
 *   `data/bodies/earth.json`) determines directional sun and IBL intensities so Mars is visibly
 *   dimmer (~43% TOA) and dustier than Earth, yet softly lit unlike the harsh vacuum of the Moon.
 * - Flat plain only: elevation = 0 everywhere; no terrain relief (W-02b non-goal).
 */

import type { Body } from "@kinetra/schemas";
import marsBodyData from "../../../../../data/bodies/mars.json" with { type: "json" };
import { MARS_GROUND_MAPS, MARS_SCENE_ASSETS, MARS_SKY_HDRI_ASSET } from "./assets.ts";
import type {
  MarsBodyReference,
  MarsCameraSpec,
  MarsGroundSpec,
  MarsHorizonSpec,
  MarsLightingSpec,
  MarsPlainSceneDescriptor,
  MarsPlainSceneOptions,
  MarsScaleReferenceSpec,
  MarsSkySpec,
  Vec3,
} from "./types.ts";

/** Canonical Mars body data imported directly from `data/bodies/mars.json` (W-01). */
export const MARS_BODY_DATA: Body = marsBodyData as Body;

/**
 * Reference 1 AU solar irradiance [W/m^2] from NASA NSSDCA Earth Fact Sheet
 * (`data/bodies/earth.json` -> `insolation.value`). Used solely as the optical
 * normalization denominator (`mars.insolation / referenceInsolation`) for scene illuminance.
 */
export const REFERENCE_SOLAR_IRRADIANCE_W_PER_M2 = 1361.0;

/** Base directional light intensity corresponding to 1.0 relative solar irradiance (Earth clear noon). */
export const EARTH_CLEAR_SUN_BASE_INTENSITY = 3.2;

/** Base IBL environment intensity corresponding to 1.0 relative solar irradiance. */
export const EARTH_CLEAR_IBL_BASE_INTENSITY = 0.85;

/** Default Mars visual parameters (visual defaults, not radiative-transfer simulations). */
export const MARS_SCENE_DEFAULTS = {
  sunElevationDeg: 24,
  sunAzimuthDeg: 132,
  groundHalfExtentM: 500,
  tileSizeM: 8,
  /** Approximate optical transmission through clear-to-moderate Martian dust (tau ~ 0.2..0.3, visual default). */
  dustAttenuationFactor: 0.82,
  /** Palette tuned for dusty butterscotch sky and rusty iron-oxide regolith. */
  palette: {
    skyZenithHex: "#6f4a37",
    skyMidHex: "#b87a56",
    skyHorizonHex: "#d89c72",
    groundBounceHex: "#5b2d1b",
    hazeHex: "#cf9268",
    sunHex: "#ffd7b3",
    hemiSkyHex: "#d99d73",
    hemiGroundHex: "#6b3622",
    ambientHex: "#4d2b1d",
    groundTintHex: "#c96e49",
    envTintHex: "#d49065",
    gridMinorHex: "#e6b899",
    gridMajorHex: "#f3cdb0",
    axisXHex: "#f07167",
    axisZHex: "#6ca6cd",
  },
} as const;

const DEG_TO_RAD = Math.PI / 180;

function roundFixed(value: number, digits = 6): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Compute normalized Y-up direction vector pointing FROM origin TOWARD the sun.
 * `azimuthDeg = 0` points along +Z; `azimuthDeg = 90` points along +X.
 */
export function computeSunDirection(elevationDeg: number, azimuthDeg: number): Vec3 {
  const elevRad = elevationDeg * DEG_TO_RAD;
  const azimRad = azimuthDeg * DEG_TO_RAD;
  const cosElev = Math.cos(elevRad);
  const x = cosElev * Math.sin(azimRad);
  const y = Math.sin(elevRad);
  const z = cosElev * Math.cos(azimRad);
  const len = Math.hypot(x, y, z) || 1;
  return [roundFixed(x / len), roundFixed(y / len), roundFixed(z / len)];
}

/**
 * Validate and project a `Body` object into a read-only `MarsBodyReference`.
 * Rejects non-mars bodies so callers cannot accidentally pair Earth/Moon physics with Mars visuals.
 */
export function createMarsBodyReference(body: Body): MarsBodyReference {
  if (body.id !== "mars") {
    throw new Error(`Mars plain scene requires body.id === "mars", received "${body.id}"`);
  }
  const dist = body.ground_friction.distribution;
  const frictionRange: readonly [number, number] =
    dist != null && dist.kind === "uniform"
      ? [dist.low, dist.high]
      : [body.ground_friction.value.value, body.ground_friction.value.value];

  return {
    id: "mars",
    name: body.name,
    bodyDataPath: "data/bodies/mars.json",
    gravityUnit: body.gravity.unit,
    gravityBadge: body.gravity.badge,
    gravitySource: body.gravity.source,
    atmosphereDensityKgPerM3: body.atmosphere_density.value,
    atmosphereDensityBadge: body.atmosphere_density.badge,
    insolationWPerM2: body.insolation.value,
    insolationBadge: body.insolation.badge,
    groundFrictionNominal: body.ground_friction.value.value,
    groundFrictionRange: frictionRange,
    groundFrictionBadge: body.ground_friction.value.badge,
    unverifiedItems: (body.unverified ?? []).map((entry) => entry.item),
  };
}

/** Build the flat rusty-regolith ground descriptor. */
export function buildMarsGroundSpec(options: MarsPlainSceneOptions = {}): MarsGroundSpec {
  const rawHalfExtent = options.groundHalfExtentM ?? MARS_SCENE_DEFAULTS.groundHalfExtentM;
  const halfExtentM = Math.max(50, Number.isFinite(rawHalfExtent) ? rawHalfExtent : 500);
  const rawTileSize = options.tileSizeM ?? MARS_SCENE_DEFAULTS.tileSizeM;
  const tileSizeM = Math.max(0.5, Number.isFinite(rawTileSize) ? rawTileSize : 8);
  const repeat = roundFixed((2 * halfExtentM) / tileSizeM, 4);

  return {
    kind: "flat_plain",
    elevationM: 0,
    halfExtentM,
    tileSizeM,
    uvRepeat: [repeat, repeat],
    tintHex: MARS_SCENE_DEFAULTS.palette.groundTintHex,
    roughnessScale: 0.94,
    metalness: 0.0,
    normalScale: 0.85,
    receiveShadow: true,
    maps: MARS_GROUND_MAPS,
  };
}

/** Build the insolation-scaled lighting descriptor from `data/bodies/mars.json`. */
export function buildMarsLightingSpec(
  body: Body = MARS_BODY_DATA,
  options: MarsPlainSceneOptions = {},
): MarsLightingSpec {
  if (body.id !== "mars") {
    throw new Error(`buildMarsLightingSpec requires body.id === "mars", received "${body.id}"`);
  }
  const referenceInsolation =
    options.referenceInsolationWPerM2 && options.referenceInsolationWPerM2 > 0
      ? options.referenceInsolationWPerM2
      : REFERENCE_SOLAR_IRRADIANCE_W_PER_M2;

  const insolationRatio = roundFixed(body.insolation.value / referenceInsolation, 6);
  const dustAttenuationFactor = roundFixed(
    clamp(
      options.dustAttenuationFactor ?? MARS_SCENE_DEFAULTS.dustAttenuationFactor,
      0.2,
      1.0,
    ),
    4,
  );
  const effectiveRelativeIlluminance = roundFixed(insolationRatio * dustAttenuationFactor, 6);

  const elevationDeg = clamp(
    options.sunElevationDeg ?? MARS_SCENE_DEFAULTS.sunElevationDeg,
    5,
    75,
  );
  const azimuthDeg =
    options.sunAzimuthDeg !== undefined && Number.isFinite(options.sunAzimuthDeg)
      ? ((options.sunAzimuthDeg % 360) + 360) % 360
      : MARS_SCENE_DEFAULTS.sunAzimuthDeg;

  const sunIntensity = roundFixed(
    EARTH_CLEAR_SUN_BASE_INTENSITY * effectiveRelativeIlluminance,
    4,
  );
  const hemiIntensity = roundFixed(0.65 * insolationRatio + 0.22, 4);
  const ambientIntensity = roundFixed(0.14 * insolationRatio + 0.08, 4);

  return {
    insolation: body.insolation,
    referenceInsolationWPerM2: referenceInsolation,
    insolationRatio,
    dustAttenuationFactor,
    effectiveRelativeIlluminance,
    sun: {
      elevationDeg,
      azimuthDeg,
      direction: computeSunDirection(elevationDeg, azimuthDeg),
      colorHex: MARS_SCENE_DEFAULTS.palette.sunHex,
      intensity: sunIntensity,
      castShadow: true,
      shadowMapSize: 2048,
      shadowExtentM: 28,
      shadowBias: -0.0004,
    },
    hemisphere: {
      skyColorHex: MARS_SCENE_DEFAULTS.palette.hemiSkyHex,
      groundColorHex: MARS_SCENE_DEFAULTS.palette.hemiGroundHex,
      intensity: hemiIntensity,
    },
    ambient: {
      colorHex: MARS_SCENE_DEFAULTS.palette.ambientHex,
      intensity: ambientIntensity,
    },
    exposure: 1.15,
  };
}

/** Build the dusty butterscotch sky & exponential dust haze descriptor. */
export function buildMarsSkySpec(
  lighting: MarsLightingSpec,
  groundHalfExtentM: number,
): MarsSkySpec {
  const nearM = roundFixed(Math.max(30, groundHalfExtentM * 0.08), 2);
  const farM = roundFixed(groundHalfExtentM * 0.92, 2);

  return {
    zenithHex: MARS_SCENE_DEFAULTS.palette.skyZenithHex,
    midSkyHex: MARS_SCENE_DEFAULTS.palette.skyMidHex,
    horizonHex: MARS_SCENE_DEFAULTS.palette.skyHorizonHex,
    groundBounceHex: MARS_SCENE_DEFAULTS.palette.groundBounceHex,
    haze: {
      enabled: true,
      colorHex: MARS_SCENE_DEFAULTS.palette.hazeHex,
      densityPerM: 0.0045,
      nearM,
      farM,
      badge: "default",
    },
    environmentHdri: MARS_SKY_HDRI_ASSET,
    environmentIntensity: roundFixed(
      EARTH_CLEAR_IBL_BASE_INTENSITY * lighting.effectiveRelativeIlluminance,
      4,
    ),
    environmentTintHex: MARS_SCENE_DEFAULTS.palette.envTintHex,
    visualApproximationNote:
      "화성 하늘색(버터스카치·황토 먼지 산란)과 거리 안개는 시각 기본값이며, 복사전달 대기 모델이 아니다.",
  };
}

/** Build the flat horizon transition band (no terrain relief). */
export function buildMarsHorizonSpec(groundHalfExtentM: number): MarsHorizonSpec {
  return {
    fadeStartM: roundFixed(groundHalfExtentM * 0.45, 2),
    fadeEndM: roundFixed(groundHalfExtentM * 0.95, 2),
    bandColorHex: MARS_SCENE_DEFAULTS.palette.skyHorizonHex,
    dustBandHeightDeg: 9.5,
    relief: "none",
  };
}

/** Build the metric worktable scale reference on the flat Mars plain. */
export function buildMarsScaleReferenceSpec(): MarsScaleReferenceSpec {
  return {
    gridVisibleByDefault: true,
    minorSpacingM: 1,
    majorSpacingM: 5,
    gridHalfExtentM: 25,
    distanceRingsM: [5, 10, 25, 50],
    scaleBarLengthM: 1,
    minorLineHex: MARS_SCENE_DEFAULTS.palette.gridMinorHex,
    majorLineHex: MARS_SCENE_DEFAULTS.palette.gridMajorHex,
    axisXHex: MARS_SCENE_DEFAULTS.palette.axisXHex,
    axisZHex: MARS_SCENE_DEFAULTS.palette.axisZHex,
    lineOpacity: 0.34,
  };
}

/** Build the default orbit camera framing the flat plain, scale grid, and horizon. */
export function buildMarsCameraSpec(groundHalfExtentM: number): MarsCameraSpec {
  return {
    positionM: [7.5, 4.2, 10.5],
    targetM: [0, 0.75, 0],
    fovDeg: 45,
    nearM: 0.1,
    farM: Math.max(1200, groundHalfExtentM * 3),
  };
}

/**
 * Build the complete deterministic Mars Plain scene descriptor (`W-02b`).
 *
 * Calling `buildMarsPlainScene()` with identical arguments always yields deeply equal output.
 */
export function buildMarsPlainScene(
  body: Body = MARS_BODY_DATA,
  options: MarsPlainSceneOptions = {},
): MarsPlainSceneDescriptor {
  const bodyRef = createMarsBodyReference(body);
  const ground = buildMarsGroundSpec(options);
  const lighting = buildMarsLightingSpec(body, options);
  const sky = buildMarsSkySpec(lighting, ground.halfExtentM);
  const horizon = buildMarsHorizonSpec(ground.halfExtentM);
  const scaleReference = buildMarsScaleReferenceSpec();
  const camera = buildMarsCameraSpec(ground.halfExtentM);

  return {
    schemaVersion: "w02b.mars-plain.v1",
    id: "mars-plain",
    planet: "mars",
    labelKo: "화성 평지",
    labelEn: "Mars Plain",
    body: bodyRef,
    ground,
    sky,
    lighting,
    horizon,
    scaleReference,
    camera,
    assets: MARS_SCENE_ASSETS,
    honestyNotes: [
      "평지 전용(W-02b): 지형 기복, 크레이터, DEM 고도 자료는 범위 밖이다.",
      "지면 텍스처(terrain_red_01)와 하늘 HDRI(syferfontein_1d_clear_puresky)는 지구에서 촬영된 CC0 시각 대용 에셋이다.",
      "조도 비율은 NASA NSSDCA 화성 일사(586.2 W/m^2, cite) 대 지구 기준(1361.0 W/m^2, cite)을 바탕으로 하며, 먼지 감쇠와 하늘색은 시각 기본값이다.",
    ],
  };
}

/**
 * Prebuilt canonical Mars plain scene descriptor using `data/bodies/mars.json` and default options.
 */
export const DEFAULT_MARS_PLAIN_SCENE: MarsPlainSceneDescriptor = buildMarsPlainScene();
