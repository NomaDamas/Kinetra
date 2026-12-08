/**
 * W-02c Moon Plain Scene Builder.
 *
 * Constructs the deterministic `MoonPlainSceneDescriptor` from `data/bodies/moon.json` (W-01)
 * and the CC0-1.0 lunar regolith & starry black sky assets registered in `assets/LEDGER.csv`.
 *
 * Rules upheld:
 * - Zero gravity literals in client code (`test_bodies_no_gravity_literal_in_engine_or_client_code`).
 * - Strictly flat plain at z = 0 (`+Z` up, SI metres). Terrain relief is explicitly out of scope.
 * - Single harsh directional sunlight scaled from `body.insolation.value` (no atmospheric scatter,
 *   no secondary fill lights, razor-sharp vacuum shadows, near-zero ambient bounce).
 * - Pure black airless sky with subtle starry HDRI backdrop and crisp horizon cutoff.
 */

import type { Body } from "@kinetra/schemas";
import rawMoonBody from "../../../../../data/bodies/moon.json" with { type: "json" };
import {
  MOON_SCENE_ASSETS,
  type MoonCameraPreset,
  type MoonGroundConfig,
  type MoonHorizonConfig,
  type MoonPhysicsSummary,
  type MoonPlainSceneDescriptor,
  type MoonPlainSceneOptions,
  type MoonScaleMarker,
  type MoonScaleReferenceConfig,
  type MoonSkyConfig,
  type MoonSunLightConfig,
  type Vec3,
} from "./types.ts";

/**
 * Reference top-of-atmosphere solar irradiance [W/m^2] at 1 AU (NASA NSSDCA standard,
 * matching `data/bodies/earth.json` and `data/bodies/moon.json`).
 * Used only to normalize directional light intensity relative to 1 AU sunlight.
 */
export const REFERENCE_SOLAR_IRRADIANCE_W_PER_M2 = 1361.0;

/** Default Moon plain visual parameters (no gravity literals anywhere). */
export const MOON_PLAIN_DEFAULTS = {
  sunElevationDeg: 24,
  sunAzimuthDeg: 38,
  groundExtentM: 400,
  tileSizeM: 8,
  shadowMapSize: 2048,
  shadowFrustumHalfExtentM: 32,
  shadowNearM: 1,
  shadowFarM: 140,
  shadowBias: -0.0004,
  shadowNormalBias: 0.015,
  ambientFillIntensity: 0.03,
  sunDirectionalBaseIntensity: 3.2,
  groundRoughness: 0.94,
  groundNormalScale: 1.15,
  environmentIntensity: 0.04,
  starVisibility: 0.65,
  viewportHorizonFraction: 0.62,
  minorGridStepM: 1,
  majorGridStepM: 10,
  gridHalfExtentM: 40,
} as const;

const DEG_TO_RAD = Math.PI / 180;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/**
 * Convert solar elevation & azimuth angles [deg] into a right-handed unit vector (+Z up)
 * pointing FROM the world origin TOWARD the sun.
 */
export function computeSunDirection(elevationDeg: number, azimuthDeg: number): Vec3 {
  const el = clamp(elevationDeg, 5, 85) * DEG_TO_RAD;
  const az = azimuthDeg * DEG_TO_RAD;
  const cosEl = Math.cos(el);
  const x = cosEl * Math.cos(az);
  const y = cosEl * Math.sin(az);
  const z = Math.sin(el);
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

/**
 * Compute the directional light intensity from `body.insolation.value` [W/m^2]
 * with zero atmospheric attenuation when `atmosphere_density === 0`.
 */
export function computeLunarSunIntensity(body: Body): number {
  const insolation = body.insolation.value;
  if (!Number.isFinite(insolation) || insolation <= 0) {
    throw new RangeError(`moon insolation must be a positive finite number, got ${insolation}`);
  }
  const ratio = insolation / REFERENCE_SOLAR_IRRADIANCE_W_PER_M2;
  // Airless vacuum transmission = 1.0 (zero atmospheric attenuation on Moon).
  const transmittance = body.atmosphere_density.value === 0 ? 1.0 : 0.78;
  return Number((MOON_PLAIN_DEFAULTS.sunDirectionalBaseIntensity * ratio * transmittance).toFixed(4));
}

/**
 * Validate and return the canonical Moon `Body` record loaded from `data/bodies/moon.json`.
 */
export function loadMoonBodyData(): Body {
  const body = rawMoonBody as unknown as Body;
  validateMoonBody(body);
  return body;
}

/**
 * Runtime structural check ensuring the provided `Body` is indeed `"moon"` with SI quantities
 * and airless vacuum properties (`atmosphere_density === 0`).
 */
export function validateMoonBody(body: Body): void {
  if (!body || body.id !== "moon") {
    throw new Error(`Expected moon body data (id === "moon"), got ${String(body?.id)}`);
  }
  if (!Number.isFinite(body.gravity.value) || body.gravity.value <= 0) {
    throw new Error(`Invalid moon gravity value: ${String(body.gravity.value)}`);
  }
  if (!Number.isFinite(body.atmosphere_density.value) || body.atmosphere_density.value < 0) {
    throw new Error(`Invalid moon atmosphere_density value: ${String(body.atmosphere_density.value)}`);
  }
  if (!Number.isFinite(body.insolation.value) || body.insolation.value <= 0) {
    throw new Error(`Invalid moon insolation value: ${String(body.insolation.value)}`);
  }
}

function summarizeMoonPhysics(body: Body): MoonPhysicsSummary {
  const dist = body.ground_friction.distribution;
  const frictionRange: readonly [number, number] | null =
    dist && dist.kind === "uniform" ? [dist.low, dist.high] : null;

  return {
    bodyId: "moon",
    bodyName: body.name,
    gravityMPerS2: body.gravity.value,
    gravityBadge: body.gravity.badge,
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

/**
 * Scale reference posts & origin markers resting on z = 0 (+Z up) so the user immediately
 * perceives 1 m / 2 m / 5 m / 10 m scale and harsh lunar shadow projection on the flat plain.
 */
export function buildMoonScaleMarkers(): readonly MoonScaleMarker[] {
  return [
    {
      id: "scale-post-1m",
      label: "1 m 기준 기둥",
      positionM: [2, 2, 0],
      heightM: 1.0,
      widthM: 0.12,
      castsShadow: true,
    },
    {
      id: "scale-post-2m",
      label: "2 m 기준 기둥",
      positionM: [5, -3, 0],
      heightM: 2.0,
      widthM: 0.16,
      castsShadow: true,
    },
    {
      id: "scale-marker-10m",
      label: "10 m 거리 표식",
      positionM: [10, 0, 0],
      heightM: 0.6,
      widthM: 0.2,
      castsShadow: true,
    },
  ];
}

/**
 * Compute the shadow length [m] cast on the flat plain (z = 0) by a vertical pole of height `heightM`
 * given the Moon sun elevation angle [deg]. Useful for deterministic lighting/shadow verification.
 */
export function computeShadowLengthM(heightM: number, elevationDeg: number): number {
  const elRad = clamp(elevationDeg, 5, 85) * DEG_TO_RAD;
  return heightM / Math.tan(elRad);
}

/**
 * Build the complete deterministic Moon plain scene descriptor (`W-02c`).
 *
 * Accepts an optional `body` override (defaults to `data/bodies/moon.json`) and optional visual
 * parameters. Never embeds planet gravity constants in code.
 */
export function buildMoonPlainScene(
  options: MoonPlainSceneOptions = {},
  body: Body = loadMoonBodyData(),
): MoonPlainSceneDescriptor {
  validateMoonBody(body);

  const sunElevationDeg = clamp(
    options.sunElevationDeg ?? MOON_PLAIN_DEFAULTS.sunElevationDeg,
    5,
    85,
  );
  const sunAzimuthDeg = Number.isFinite(options.sunAzimuthDeg)
    ? (options.sunAzimuthDeg as number)
    : MOON_PLAIN_DEFAULTS.sunAzimuthDeg;
  const groundExtentM = Math.max(
    40,
    Number.isFinite(options.groundExtentM)
      ? (options.groundExtentM as number)
      : MOON_PLAIN_DEFAULTS.groundExtentM,
  );
  const tileSizeM = Math.max(
    1,
    Number.isFinite(options.tileSizeM)
      ? (options.tileSizeM as number)
      : MOON_PLAIN_DEFAULTS.tileSizeM,
  );
  const shadowMapSize = Math.max(
    512,
    Math.round(options.shadowMapSize ?? MOON_PLAIN_DEFAULTS.shadowMapSize),
  );
  // Keep ambient bounce strictly bounded <= 0.08 so lunar shadows remain genuinely harsh.
  const ambientFillIntensity = clamp(
    options.ambientFillIntensity ?? MOON_PLAIN_DEFAULTS.ambientFillIntensity,
    0,
    0.08,
  );

  const sunIntensity = computeLunarSunIntensity(body);
  const directionToSun = computeSunDirection(sunElevationDeg, sunAzimuthDeg);
  const contrastRatio = Number(
    ((sunIntensity + ambientFillIntensity) / Math.max(ambientFillIntensity, 0.005)).toFixed(2),
  );

  const sky: MoonSkyConfig = {
    backgroundColorLinear: [0, 0, 0],
    backgroundHex: "#000000",
    atmosphereScattering: false,
    fogEnabled: false,
    environmentIntensity: MOON_PLAIN_DEFAULTS.environmentIntensity,
    hdri: MOON_SCENE_ASSETS.skyHdri,
    starVisibility: MOON_PLAIN_DEFAULTS.starVisibility,
  };

  const sun: MoonSunLightConfig = {
    kind: "directional",
    lightCount: 1,
    elevationDeg: sunElevationDeg,
    azimuthDeg: sunAzimuthDeg,
    directionToSun,
    insolationWPerM2: body.insolation.value,
    insolationBadge: body.insolation.badge,
    intensity: sunIntensity,
    // Unscattered solar spectrum in vacuum: neutral crisp white (slightly warm solar photosphere ~5800 K).
    colorLinear: [1.0, 0.99, 0.97],
    ambientFillIntensity,
    shadows: {
      enabled: true,
      mapSize: shadowMapSize,
      frustumHalfExtentM: MOON_PLAIN_DEFAULTS.shadowFrustumHalfExtentM,
      nearM: MOON_PLAIN_DEFAULTS.shadowNearM,
      farM: MOON_PLAIN_DEFAULTS.shadowFarM,
      bias: MOON_PLAIN_DEFAULTS.shadowBias,
      normalBias: MOON_PLAIN_DEFAULTS.shadowNormalBias,
      penumbraSoftness: 0,
      contrastRatio,
    },
  };

  const ground: MoonGroundConfig = {
    kind: "flat_plain",
    elevationZM: 0,
    normal: [0, 0, 1],
    extentM: groundExtentM,
    tileSizeM,
    uvRepeat: Number((groundExtentM / tileSizeM).toFixed(4)),
    material: {
      // Neutral dark-grey silicate lunar regolith tint (low reflectance, matte).
      albedoTintLinear: [0.58, 0.58, 0.57],
      roughness: MOON_PLAIN_DEFAULTS.groundRoughness,
      metalness: 0,
      normalScale: MOON_PLAIN_DEFAULTS.groundNormalScale,
      maps: {
        albedo: MOON_SCENE_ASSETS.groundAlbedo,
        normalGl: MOON_SCENE_ASSETS.groundNormalGl,
        roughness: MOON_SCENE_ASSETS.groundRoughness,
      },
    },
  };

  const horizon: MoonHorizonConfig = {
    sharpness: "crisp_vacuum",
    distanceM: groundExtentM / 2,
    viewportHorizonFraction: MOON_PLAIN_DEFAULTS.viewportHorizonFraction,
    atmosphericHaze: false,
  };

  const scaleReference: MoonScaleReferenceConfig = {
    unit: "m",
    minorGridStepM: MOON_PLAIN_DEFAULTS.minorGridStepM,
    majorGridStepM: MOON_PLAIN_DEFAULTS.majorGridStepM,
    gridHalfExtentM: MOON_PLAIN_DEFAULTS.gridHalfExtentM,
    markers: buildMoonScaleMarkers(),
  };

  const defaultCamera: MoonCameraPreset = {
    fovDeg: 45,
    nearM: 0.1,
    farM: groundExtentM * 2.5,
    positionM: [-7.5, -8.5, 3.2],
    targetM: [1.5, 0.5, 0.6],
    up: [0, 0, 1],
  };

  const assets = [
    MOON_SCENE_ASSETS.groundAlbedo,
    MOON_SCENE_ASSETS.groundNormalGl,
    MOON_SCENE_ASSETS.groundRoughness,
    MOON_SCENE_ASSETS.skyHdri,
  ] as const;

  return {
    schemaVersion: 1,
    id: "moon-plain",
    planet: "moon",
    displayNameKo: "달 평지",
    displayNameEn: "Moon Plain",
    coordinateSystem: {
      handedness: "right",
      upAxis: "+Z",
      unit: "m",
    },
    honesty: {
      visualOnly: true,
      affectsPhysics: false,
      terrainReliefIncluded: false,
      noticeKo: "시각 장면 전용 · 지형 기복 없음 · 물리는 data/bodies/moon.json 을 따릅니다",
    },
    physics: summarizeMoonPhysics(body),
    sky,
    sun,
    ground,
    horizon,
    scaleReference,
    defaultCamera,
    assets,
  };
}
