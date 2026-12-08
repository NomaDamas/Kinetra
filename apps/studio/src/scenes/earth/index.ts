/**
 * W-02a Earth Plain Scene — public module exports.
 */

export {
  EARTH_SCENE_ASSETS,
  EARTH_SCENE_DEFAULTS,
  assertEarthBody,
  buildEarthPlainScene,
  listEarthSceneAssets,
  sunDirectionFromAngles,
  zUpToYUp,
  type EarthAssetRole,
  type EarthBodyVisualContext,
  type EarthCameraPreset,
  type EarthGroundDescriptor,
  type EarthPlainSceneDescriptor,
  type EarthPlainSceneOptions,
  type EarthScaleReferenceDescriptor,
  type EarthSkyDescriptor,
  type EarthSunlightDescriptor,
  type RgbHex,
  type ScaleGridSpec,
  type ScaleMarkerSpec,
  type SceneAssetRef,
  type Vec3,
} from "./descriptor.ts";

export {
  createEarthRenderPlan,
  resolveSceneAssetUrl,
  summarizeFrameTimingsMs,
  type EarthRenderPlan,
  type FrameRateSummary,
} from "./renderPlan.ts";
