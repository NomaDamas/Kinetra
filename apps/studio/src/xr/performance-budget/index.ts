/**
 * Public entry point for `@kinetra/studio` WebXR Performance Budget & Lightweighting (`XR-06`, Issue #221).
 *
 * Exports:
 * - Contracts, headset refresh targets, render/shadow/LOD profiles, complexity & memory limits (`contract.ts`)
 * - Headset presets (A0-07 `docs/decisions/headset.md`), S1 reference assemblies, A0-02b emulator baseline (`presets.ts`)
 * - Stateful `XRPerformanceBudget` controller & reference benchmark comparison (`budget.ts`)
 * - Renderer-agnostic lightweighting helpers (`applyXRRenderProfile`, `assignPartLods`, `pruneTrailPointsToBudget`) (`lightweighting.ts`)
 */

export {
  XR_LOD_LEVELS,
  XR_PERF_DEFAULT_PROVENANCE,
  XR_PERF_ESTIMATE_PROVENANCE,
  XR_PERF_SCHEMA_VERSION,
  XR_PERF_UNVERIFIED_TAG,
  XR_QUALITY_TIERS,
  XR_SHADOW_MODES,
  type XRAdaptiveQualityConfig,
  type XRBudgetStatus,
  type XRComplexityLimits,
  type XRComplexitySnapshot,
  type XRFrameBudgetSample,
  type XRFrameTimingStats,
  type XRHeadsetRefreshTarget,
  type XRLodLevel,
  type XRMemoryLimits,
  type XRMemorySample,
  type XRMemorySnapshot,
  type XRPerformanceBudgetOptions,
  type XRPerformanceBudgetReport,
  type XRPerformanceWarning,
  type XRPerformanceWarningCode,
  type XRPerformanceWarningSeverity,
  type XRPerfProvenance,
  type XRQualityTier,
  type XRQualityTransition,
  type XRReferenceAssemblySpec,
  type XRReferenceBenchmarkComparison,
  type XRRenderProfile,
  type XRShadowMode,
} from "./contract.ts";

export {
  A0_02B_EMULATOR_BASELINE,
  DEFAULT_XR_ADAPTIVE_QUALITY_CONFIG,
  DEFAULT_XR_COMPLEXITY_LIMITS,
  DEFAULT_XR_MEMORY_LIMITS,
  getXRReferenceAssembly,
  resolveHeadsetRefreshTarget,
  resolvePartLodForDistance,
  XR_HEADSET_REFRESH_TARGETS,
  XR_PERF_MS_PER_SECOND,
  XR_REFERENCE_ASSEMBLIES,
  XR_RENDER_PROFILES,
} from "./presets.ts";

export {
  compareReferenceAssemblyToTarget,
  computeEffectiveTrailPointsPerBody,
  readRuntimeJsHeapMib,
  XRPerformanceBudget,
  type XRSessionAttachOptions,
} from "./budget.ts";

export {
  applyXRRenderProfile,
  assignPartLods,
  pruneTrailPointsToBudget,
  type XRAppliedLightweightingState,
  type XRPartDistanceInput,
  type XRPartLodAssignment,
  type XRRendererAdapterLike,
} from "./lightweighting.ts";
