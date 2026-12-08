/**
 * Public entry point for the W-02c Moon plain scene module (`apps/studio/src/scenes/moon`).
 */

export {
  buildMoonPlainScene,
  buildMoonScaleMarkers,
  computeLunarSunIntensity,
  computeShadowLengthM,
  computeSunDirection,
  loadMoonBodyData,
  MOON_PLAIN_DEFAULTS,
  REFERENCE_SOLAR_IRRADIANCE_W_PER_M2,
  validateMoonBody,
} from "./buildMoonPlainScene.ts";
export {
  createMoonPlainRenderer,
  makeLookAtMatrix,
  makePerspectiveMatrix,
  multiplyMat4,
  type MoonFrameMetrics,
  type MoonPlainRendererHandle,
  type MoonPlainRenderResult,
  type MoonSceneTextureImages,
} from "./renderer.ts";
export { MoonPlainCanvas, type MoonPlainCanvasProps } from "./MoonPlainCanvas.tsx";
export {
  isMoonBody,
  MOON_SCENE_ASSETS,
  type MoonAssetKey,
  type MoonAssetRef,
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
