/**
 * Public exports for the Mars Plain scene module (`W-02b`, Issue #79).
 */

export {
  MARS_GROUND_ALBEDO_ASSET,
  MARS_GROUND_MAPS,
  MARS_GROUND_NORMAL_ASSET,
  MARS_GROUND_ROUGHNESS_ASSET,
  MARS_SCENE_ASSETS,
  MARS_SKY_HDRI_ASSET,
} from "./assets.ts";

export {
  buildMarsCameraSpec,
  buildMarsGroundSpec,
  buildMarsHorizonSpec,
  buildMarsLightingSpec,
  buildMarsPlainScene,
  buildMarsScaleReferenceSpec,
  buildMarsSkySpec,
  computeSunDirection,
  createMarsBodyReference,
  DEFAULT_MARS_PLAIN_SCENE,
  EARTH_CLEAR_IBL_BASE_INTENSITY,
  EARTH_CLEAR_SUN_BASE_INTENSITY,
  MARS_BODY_DATA,
  MARS_SCENE_DEFAULTS,
  REFERENCE_SOLAR_IRRADIANCE_W_PER_M2,
} from "./builder.ts";

export {
  MarsPlainCanvas,
  type MarsPlainCanvasProps,
} from "./MarsPlainCanvas.tsx";

export {
  createMarsPlainRenderer,
  hexToLinearRgb,
  hexToSrgbRgb,
  type MarsGlCapabilities,
  type MarsLoadedTextures,
  type MarsPlainRenderer,
  type MarsRendererOptions,
  type MarsRenderStats,
} from "./renderer.ts";

export type {
  MarsAssetRef,
  MarsBodyReference,
  MarsCameraSpec,
  MarsGroundMaps,
  MarsGroundSpec,
  MarsHorizonSpec,
  MarsLightingSpec,
  MarsPlainSceneDescriptor,
  MarsPlainSceneOptions,
  MarsScaleReferenceSpec,
  MarsSkySpec,
  Vec2,
  Vec3,
} from "./types.ts";
