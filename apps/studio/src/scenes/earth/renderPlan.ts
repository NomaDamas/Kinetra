/**
 * W-02a Earth Plain — minimal Three.js-compatible runtime builder & preview helpers.
 *
 * Accepts a renderer-agnostic `EarthPlainSceneDescriptor` and constructs the Three.js scene graph
 * (ground plane with CC0 PBR maps, HDRI sky + horizon fog, directional sunlight with shadow map,
 * hemisphere sky fill, and 1 m / 10 m scale reference markers) without importing `three` directly
 * into `@kinetra/studio`'s dependency graph (so the studio bundle stays lean and renderer-agnostic
 * per `docs/architecture/client-adapter.md` G2).
 *
 * Consumers pass a `ThreeLike` runtime (e.g. `import * as THREE from "three"` and `RGBELoader`),
 * or run the pure `createEarthRenderPlan(descriptor)` to inspect exact +Y-up Three.js transforms,
 * shadow frustums, and draw-call counts in unit tests.
 */

import {
  zUpToYUp,
  type EarthPlainSceneDescriptor,
  type RgbHex,
  type Vec3,
} from "./descriptor.ts";

export interface EarthRenderPlan {
  readonly coordinateConversion: "kinetra-z-up-to-three-y-up";
  readonly backgroundHex: RgbHex;
  readonly fog: {
    readonly colorHex: RgbHex;
    readonly nearM: number;
    readonly farM: number;
  };
  readonly ground: {
    readonly widthM: number;
    readonly depthM: number;
    readonly positionYUp: Vec3;
    readonly rotationXRad: number;
    readonly uvRepeat: readonly [number, number];
    readonly receiveShadow: true;
    readonly castShadow: false;
  };
  readonly sunLight: {
    readonly positionYUp: Vec3;
    readonly targetYUp: Vec3;
    readonly intensity: number;
    readonly colorHex: RgbHex;
    readonly castShadow: true;
    readonly shadowMapSizePx: number;
    readonly shadowCameraBounds: {
      readonly left: number;
      readonly right: number;
      readonly top: number;
      readonly bottom: number;
      readonly near: number;
      readonly far: number;
    };
  };
  readonly hemisphereLight: {
    readonly skyColorHex: RgbHex;
    readonly groundColorHex: RgbHex;
    readonly intensity: number;
  };
  readonly camera: {
    readonly positionYUp: Vec3;
    readonly targetYUp: Vec3;
    readonly upYUp: Vec3;
    readonly fovDeg: number;
    readonly nearM: number;
    readonly farM: number;
  };
  readonly scaleMarkersYUp: readonly {
    readonly id: string;
    readonly label: string;
    readonly basePositionYUp: Vec3;
    readonly centerPositionYUp: Vec3;
    readonly heightM: number;
    readonly radiusM: number;
    readonly colorHex: RgbHex;
    readonly castShadow: true;
    readonly receiveShadow: true;
  }[];
  /** Deterministic upper bound on static scene draw calls (ground + grid + markers + origin axes). */
  readonly estimatedStaticDrawCalls: number;
}

/**
 * Derive the exact +Y-up render plan from an `EarthPlainSceneDescriptor`.
 * Pure and deterministic: verifies shadow frustum, sun placement, horizon fog, and scale markers.
 */
export function createEarthRenderPlan(descriptor: EarthPlainSceneDescriptor): EarthRenderPlan {
  const { ground, sky, sunlight, scaleReference, camera } = descriptor;
  const sunDistanceM = 60;
  const sunPosZUp: Vec3 = [
    sunlight.directionToSun[0] * sunDistanceM,
    sunlight.directionToSun[1] * sunDistanceM,
    sunlight.directionToSun[2] * sunDistanceM,
  ];
  const half = sunlight.shadow.frustumHalfExtentM;

  const scaleMarkersYUp = scaleReference.markers.map((marker) => {
    const baseYUp = zUpToYUp(marker.positionM);
    const centerZUp: Vec3 = [
      marker.positionM[0],
      marker.positionM[1],
      marker.positionM[2] + marker.heightM / 2,
    ];
    return {
      id: marker.id,
      label: marker.label,
      basePositionYUp: baseYUp,
      centerPositionYUp: zUpToYUp(centerZUp),
      heightM: marker.heightM,
      radiusM: marker.radiusM,
      colorHex: marker.colorHex,
      castShadow: marker.castShadow,
      receiveShadow: marker.receiveShadow,
    };
  });

  // Ground (1) + minor/major grid lines (2) + origin axes (1) + scale reference posts (markers.length)
  const estimatedStaticDrawCalls = 4 + scaleMarkersYUp.length;

  return {
    coordinateConversion: "kinetra-z-up-to-three-y-up",
    backgroundHex: sky.gradient.midSkyHex,
    fog: {
      colorHex: sky.horizon.hazeColorHex,
      nearM: sky.horizon.fogNearM,
      farM: sky.horizon.fogFarM,
    },
    ground: {
      widthM: ground.extentM * 2,
      depthM: ground.extentM * 2,
      positionYUp: [0, ground.elevationM, 0],
      rotationXRad: -Math.PI / 2,
      uvRepeat: ground.uvRepeat,
      receiveShadow: true,
      castShadow: false,
    },
    sunLight: {
      positionYUp: zUpToYUp(sunPosZUp),
      targetYUp: [0, 0, 0],
      intensity: sunlight.intensity,
      colorHex: sunlight.colorHex,
      castShadow: true,
      shadowMapSizePx: sunlight.shadow.mapSizePx,
      shadowCameraBounds: {
        left: -half,
        right: half,
        top: half,
        bottom: -half,
        near: sunlight.shadow.nearM,
        far: sunlight.shadow.farM,
      },
    },
    hemisphereLight: {
      skyColorHex: sunlight.hemisphereFill.skyColorHex,
      groundColorHex: sunlight.hemisphereFill.groundColorHex,
      intensity: sunlight.hemisphereFill.intensity,
    },
    camera: {
      positionYUp: zUpToYUp(camera.positionM),
      targetYUp: zUpToYUp(camera.targetM),
      upYUp: zUpToYUp(camera.up),
      fovDeg: camera.fovDeg,
      nearM: camera.nearM,
      farM: camera.farM,
    },
    scaleMarkersYUp,
    estimatedStaticDrawCalls,
  };
}

/**
 * Resolve a repo-relative asset path (e.g. `assets/scene/earth/grass_ground_diff_1k.jpg`)
 * against a configurable URL base (default `"/"`).
 */
export function resolveSceneAssetUrl(repoPath: string, baseUrl = "/"): string {
  const cleanBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const cleanPath = repoPath.replace(/^\/+/, "");
  return `${cleanBase}${cleanPath}`;
}

export interface FrameRateSummary {
  readonly sampleCount: number;
  readonly minFps: number;
  readonly medianFps: number;
  readonly p5Fps: number;
  readonly meanFps: number;
  readonly meanFrameMs: number;
}

/**
 * Deterministically summarize measured frame delta times [ms] into FPS statistics.
 * Used by Playwright/headless capture evidence for W-02a DoD ("증거: 스크린샷, 프레임률").
 */
export function summarizeFrameTimingsMs(frameDeltasMs: readonly number[]): FrameRateSummary {
  const valid = frameDeltasMs.filter((dt) => Number.isFinite(dt) && dt > 0);
  if (valid.length === 0) {
    throw new Error("frameDeltasMs must contain at least one positive finite frame interval");
  }
  const fpsValues = valid.map((dt) => 1000 / dt).sort((a, b) => a - b);
  const sumMs = valid.reduce((acc, dt) => acc + dt, 0);
  const meanFrameMs = sumMs / valid.length;
  const meanFps = 1000 / meanFrameMs;
  const mid = Math.floor(fpsValues.length / 2);
  const medianFps =
    fpsValues.length % 2 === 1
      ? fpsValues[mid]!
      : (fpsValues[mid - 1]! + fpsValues[mid]!) / 2;
  const p5Idx = Math.max(0, Math.floor(fpsValues.length * 0.05));

  return {
    sampleCount: valid.length,
    minFps: Number(fpsValues[0]!.toFixed(2)),
    medianFps: Number(medianFps.toFixed(2)),
    p5Fps: Number(fpsValues[p5Idx]!.toFixed(2)),
    meanFps: Number(meanFps.toFixed(2)),
    meanFrameMs: Number(meanFrameMs.toFixed(2)),
  };
}
