import type { Badge, Source } from "@kinetra/schemas";
import type { XRRuntimeSource } from "../contract.ts";
import type { XRHeadsetModelId } from "../verification/contract.ts";

/**
 * WebXR Performance Budget & Lightweighting Contract (`XR-06`, Issue #221).
 *
 * Authority:
 * - Issue #221 `[XR-06] 성능 예산과 경량화` (Epic XR, S1-W11; depends on XR-02c #211 & XR-03a #214).
 * - `docs/decisions/headset.md` (A0-07): target headset is not yet finalized or physically in hand;
 *   headset refresh-rate targets and hardware FPS numbers MUST remain tagged with `[확인 필요]`
 *   whenever no physical headset measurement is present.
 * - `docs/plan/values.md`:
 *   - V1 정직한 판정: emulator frame pacing NEVER substitutes for real headset frame rate.
 *   - V2 상상에서 현실까지: prevent frame drops from blocking hand/controller assembly in XR.
 *   - V5 깨끗한 출처: every target refresh rate, render/shadow/LOD setting, complexity cap, and
 *     memory budget carries an explicit `Badge` (`"cite"`, `"default"`, `"estimate"`, `"sim"`)
 *     and `Source` provenance record.
 * - Scope boundary (`Issue #221 범위 밖`): engine replacement is out of scope.
 */

export const XR_PERF_UNVERIFIED_TAG = "[확인 필요]" as const;

export const XR_PERF_SCHEMA_VERSION = "1.0.0" as const;

/** Provenance metadata attached to every XR-06 default, cited spec, or estimate (V5 / DoD #7). */
export interface XRPerfProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_PERF_DEFAULT_PROVENANCE: XRPerfProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-06 performance budget & adaptive lightweighting defaults (apps/studio/src/xr/performance-budget/)",
  }),
});

export const XR_PERF_ESTIMATE_PROVENANCE: XRPerfProvenance = Object.freeze({
  badge: "estimate",
  source: Object.freeze({
    ref: "Kinetra XR-06 estimated resource caps pending physical headset profiling (docs/decisions/headset.md A0-07)",
  }),
});

/**
 * Supported headset refresh-rate budget targets derived from `docs/decisions/headset.md` (A0-07).
 *
 * `refreshRateOptionsHz` lists documented display modes; `recommendedTargetHz` is the target
 * budget used for XR-06 frame-time calculation (`1000 / targetHz` ms). Because A0-07 hardware is
 * not yet acquired, `hardwareVerified` is `false` until real headset measurements are recorded.
 */
export interface XRHeadsetRefreshTarget {
  readonly modelId: XRHeadsetModelId;
  readonly displayName: string;
  readonly supportedRefreshRatesHz: readonly number[];
  readonly recommendedTargetHz: number;
  readonly frameBudgetMs: number;
  readonly hardwareVerified: boolean;
  readonly statusTag: string;
  readonly provenance: XRPerfProvenance;
}

/** Adaptive render quality tiers ordered from highest visual fidelity to maximum lightweighting. */
export const XR_QUALITY_TIERS = ["high", "balanced", "low", "ultra_low"] as const;
export type XRQualityTier = (typeof XR_QUALITY_TIERS)[number];

/** Shadow rendering modes permitted in XR mode (lightest to heaviest). */
export const XR_SHADOW_MODES = ["off", "blob", "hard_single", "pcf_soft"] as const;
export type XRShadowMode = (typeof XR_SHADOW_MODES)[number];

/** Level-of-Detail bias modes for XR meshes & snap-ghost geometry. */
export const XR_LOD_LEVELS = ["lod0_full", "lod1_medium", "lod2_simplified", "lod3_proxy"] as const;
export type XRLodLevel = (typeof XR_LOD_LEVELS)[number];

/**
 * Concrete XR rendering, shadow, resolution, and LOD settings per quality tier (`XR-06` DoD #2).
 *
 * Renderer-agnostic specification consumable by Three.js / `@pmndrs/xr` (`WebGLRenderer` +
 * `XRWebGLLayer.framebufferScaleFactor`) without locking unit tests to a browser GPU.
 */
export interface XRRenderProfile {
  readonly tier: XRQualityTier;
  readonly labelKo: string;
  /** WebXR framebuffer scale factor (`XRWebGLLayer` / `renderer.xr.setFramebufferScaleFactor`). */
  readonly framebufferScaleFactor: number;
  /** Fixed foveated rendering intensity (`0.0` off .. `1.0` maximum; Quest `renderer.xr.setFoveation`). */
  readonly foveationLevel: number;
  /** Shadow rendering mode (`off` | `blob` | `hard_single` | `pcf_soft`). */
  readonly shadowMode: XRShadowMode;
  /** Shadow map edge resolution [px] (`0` when shadows are `off` or `blob`). */
  readonly shadowMapSizePx: number;
  /** Maximum active real-time shadow-casting directional lights (`0` or `1` in XR). */
  readonly maxShadowCastingLights: number;
  /** MSAA sample count for XR eye buffers (`0` disabled, `2`, or `4`). */
  readonly antialiasSamples: number;
  /** Base LOD tier applied to assembly meshes. */
  readonly baseLod: XRLodLevel;
  /** Distance thresholds [m] from viewer to switch from LOD0→LOD1, LOD1→LOD2, LOD2→LOD3. */
  readonly lodDistancesM: readonly [number, number, number];
  /** Maximum simultaneous rendered bodies/instances before LOD proxy fallback triggers. */
  readonly maxRenderedBodies: number;
  /** Maximum simultaneous snap-ghost / highlight overlays rendered per frame. */
  readonly maxSnapGhostOverlays: number;
  /** Maximum total trajectory trail vertices across all simulated bodies. */
  readonly maxTrailVertices: number;
  /** Maximum trail points retained per individual body. */
  readonly maxTrailPointsPerBody: number;
  /** Whether subtle non-essential particle/break debris effects remain enabled. */
  readonly secondaryEffectsEnabled: boolean;
  /** Whether hardware geometry instancing is enforced for repeated parts. */
  readonly instancingRequired: boolean;
  readonly provenance: XRPerfProvenance;
}

/**
 * Complexity limits enforced on XR scenes (parts, bodies, triangles, draw calls, trails).
 */
export interface XRComplexityLimits {
  /** Maximum recommended active physical bodies in XR scene. */
  readonly maxBodies: number;
  /** Maximum total trajectory trail vertices across all bodies. */
  readonly maxTrailVertices: number;
  /** Maximum trail vertices per single body. */
  readonly maxTrailPointsPerBody: number;
  /** Maximum estimated draw calls per eye before warning. */
  readonly maxDrawCallsPerEye: number;
  /** Maximum estimated triangles per eye before warning. */
  readonly maxTrianglesPerEye: number;
  /** Maximum concurrent spatial UI panels (palette + inspector + run-view). */
  readonly maxSpatialPanels: number;
  readonly provenance: XRPerfProvenance;
}

/**
 * Memory budget limits [MiB] for XR sessions (aligned with `docs/decisions/headset.md` resource rules).
 */
export interface XRMemoryLimits {
  /** Soft warning threshold for JS heap / total tracked XR runtime memory [MiB]. */
  readonly jsHeapWarningMib: number;
  /** Hard over-budget threshold for JS heap / tracked XR runtime memory [MiB]. */
  readonly jsHeapCriticalMib: number;
  /** Soft warning threshold for estimated GPU geometry + texture memory [MiB]. */
  readonly gpuResourceWarningMib: number;
  /** Hard over-budget threshold for estimated GPU geometry + texture memory [MiB]. */
  readonly gpuResourceCriticalMib: number;
  readonly provenance: XRPerfProvenance;
}

/** Snapshot of one memory measurement sample (all values in MiB or counts, null when unavailable). */
export interface XRMemorySample {
  readonly timestampMs: number;
  /** JS heap usage [MiB] (e.g. `performance.memory.usedJSHeapSize / 1048576`), or `null` if unavailable. */
  readonly jsHeapUsedMib: number | null;
  /** JS heap limit [MiB], or `null` if unavailable. */
  readonly jsHeapLimitMib: number | null;
  /** Estimated GPU geometry buffer memory [MiB]. */
  readonly gpuGeometryMib: number;
  /** Estimated GPU texture & shadow-map memory [MiB]. */
  readonly gpuTextureMib: number;
  /** Active GPU geometry buffer count. */
  readonly activeGeometries: number;
  /** Active GPU texture count. */
  readonly activeTextures: number;
}

/** Aggregated memory tracking state across the session. */
export interface XRMemorySnapshot {
  readonly current: XRMemorySample | null;
  readonly peakJsHeapUsedMib: number | null;
  readonly peakGpuTotalMib: number;
  readonly currentGpuTotalMib: number;
  readonly jsHeapStatus: XRBudgetStatus;
  readonly gpuMemoryStatus: XRBudgetStatus;
  /** Estimated memory growth rate [MiB/min] over recent samples, or `null` if < 2 samples / zero span. */
  readonly jsHeapGrowthMibPerMin: number | null;
  readonly sampleCount: number;
}

/** Input sample recorded for a single XR frame. */
export interface XRFrameBudgetSample {
  /** Frame-to-frame elapsed interval [ms] (e.g. `frame.timeMs - prevTimeMs`). */
  readonly frameTimeMs: number;
  /** Optional measured CPU/JS script time inside the XR frame callback [ms]. */
  readonly cpuTimeMs?: number | null;
  /** Optional measured GPU render pass time [ms] (if WebGL timer query available). */
  readonly gpuTimeMs?: number | null;
  /** Active rigid body / assembly instance count in the XR scene. */
  readonly bodyCount: number;
  /** Total trajectory trail vertices currently rendered. */
  readonly trailVertexCount: number;
  /** Optional estimated draw calls per eye. */
  readonly drawCallsPerEye?: number;
  /** Optional estimated triangles per eye. */
  readonly trianglesPerEye?: number;
  /** Optional active spatial UI panel count (palette, inspector, proposal card, run-view). */
  readonly spatialPanelCount?: number;
  /** Optional monotonic sample timestamp [ms]. */
  readonly timestampMs?: number;
}

/** Overall budget health status (neutral/warning/danger semantic scale, never traffic-light red/green). */
export type XRBudgetStatus = "unmeasured" | "within_budget" | "warning" | "over_budget";

/** Warning severities emitted by `XRPerformanceBudget`. */
export type XRPerformanceWarningSeverity = "info" | "warning" | "critical";

/** Machine-readable warning codes for frame-time, complexity, memory, quality, and honesty caveats. */
export type XRPerformanceWarningCode =
  | "frame_time_warning"
  | "frame_time_over_budget"
  | "p95_frame_time_spike"
  | "dropped_frames_high"
  | "body_count_limit_exceeded"
  | "trail_vertices_limit_exceeded"
  | "draw_calls_limit_exceeded"
  | "triangles_limit_exceeded"
  | "spatial_panels_limit_exceeded"
  | "js_heap_warning"
  | "js_heap_critical"
  | "gpu_memory_warning"
  | "gpu_memory_critical"
  | "quality_downgraded"
  | "quality_at_minimum_still_over_budget"
  | "hardware_measurement_unverified";

/** Structured performance warning with Korean operator-facing message and actionable remediation. */
export interface XRPerformanceWarning {
  readonly code: XRPerformanceWarningCode;
  readonly severity: XRPerformanceWarningSeverity;
  readonly messageKo: string;
  readonly recommendationKo: string;
  readonly observedValue: number | null;
  readonly thresholdValue: number | null;
  readonly unit: string | null;
  readonly timestampMs: number;
}

/** Record of one adaptive quality tier transition. */
export interface XRQualityTransition {
  readonly fromTier: XRQualityTier;
  readonly toTier: XRQualityTier;
  readonly direction: "downgrade" | "upgrade" | "manual";
  readonly reasonKo: string;
  readonly triggerUtilization: number | null;
  readonly frameIndex: number;
  readonly timestampMs: number;
}

/** Hysteresis & cooldown configuration for adaptive quality reduction and recovery. */
export interface XRAdaptiveQualityConfig {
  /** Whether automatic quality tier stepping is enabled. */
  readonly enabled: boolean;
  /** Starting quality tier when an XR session begins. */
  readonly initialTier: XRQualityTier;
  /** Lowest tier adaptive downgrading is allowed to reach. */
  readonly minTier: XRQualityTier;
  /** Highest tier adaptive upgrading is allowed to reach. */
  readonly maxTier: XRQualityTier;
  /** Utilization (`frameTimeMs / budgetMs`) threshold at or above which downgrade frames accumulate. */
  readonly downgradeUtilizationRatio: number;
  /** Consecutive over-threshold frames required before stepping down one tier. */
  readonly downgradeConsecutiveFrames: number;
  /** Utilization (`frameTimeMs / budgetMs`) threshold at or below which upgrade headroom accumulates. */
  readonly upgradeUtilizationRatio: number;
  /** Consecutive under-threshold frames required before stepping back up one tier. */
  readonly upgradeConsecutiveFrames: number;
  /** Minimum frames to wait between any two automatic tier transitions (prevents oscillation). */
  readonly transitionCooldownFrames: number;
  readonly provenance: XRPerfProvenance;
}

/** Full configuration for `XRPerformanceBudget`. */
export interface XRPerformanceBudgetOptions {
  /** Target headset model from `docs/decisions/headset.md` (default: `"meta-quest-3"`). */
  readonly headsetModelId?: XRHeadsetModelId;
  /** Optional explicit refresh-rate override [Hz] (e.g. from `XRSession.frameRate`). */
  readonly targetRefreshRateHz?: number | null;
  /** Runtime measurement origin (`"native"` physical headset | `"emulator"` | `"none"`). */
  readonly runtimeSource?: XRRuntimeSource;
  /** Rolling window length [frames] for frame-time statistics. */
  readonly rollingWindowFrames?: number;
  /** Utilization ratio (`avgFrameMs / budgetMs`) for `"warning"` status (default: `0.90`). */
  readonly warningUtilizationRatio?: number;
  /** Utilization ratio (`avgFrameMs / budgetMs`) for `"over_budget"` status (default: `1.05`). */
  readonly overBudgetUtilizationRatio?: number;
  /** Dropped-frame fraction (`0..1`) within rolling window that triggers `dropped_frames_high`. */
  readonly droppedFrameRateWarningThreshold?: number;
  /** Scene complexity limits override. */
  readonly complexityLimits?: Partial<XRComplexityLimits>;
  /** Memory limits override. */
  readonly memoryLimits?: Partial<XRMemoryLimits>;
  /** Adaptive quality hysteresis settings override. */
  readonly adaptiveQuality?: Partial<XRAdaptiveQualityConfig>;
  /** Optional per-tier render profile overrides. */
  readonly renderProfiles?: Partial<Readonly<Record<XRQualityTier, Partial<XRRenderProfile>>>>;
  /** Optional deterministic clock [ms] (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Optional listener notified whenever quality tier changes. */
  readonly onQualityChange?: (transition: XRQualityTransition, profile: XRRenderProfile) => void;
  /** Optional listener notified on every snapshot update. */
  readonly onSnapshot?: (snapshot: XRPerformanceBudgetReport) => void;
}

/** Per-frame statistics computed over the rolling window. */
export interface XRFrameTimingStats {
  readonly sampleCount: number;
  readonly totalFramesRecorded: number;
  readonly targetFps: number;
  readonly frameBudgetMs: number;
  readonly meanFrameTimeMs: number | null;
  readonly medianFrameTimeMs: number | null;
  readonly p95FrameTimeMs: number | null;
  readonly p99FrameTimeMs: number | null;
  readonly maxFrameTimeMs: number | null;
  readonly minFrameTimeMs: number | null;
  readonly measuredFps: number | null;
  readonly meanCpuTimeMs: number | null;
  readonly meanGpuTimeMs: number | null;
  readonly budgetUtilization: number | null;
  readonly droppedFrameCount: number;
  readonly droppedFrameRatio: number;
}

/** Scene complexity state evaluated against both base limits and active tier caps. */
export interface XRComplexitySnapshot {
  readonly bodyCount: number;
  readonly maxBodies: number;
  readonly trailVertexCount: number;
  readonly maxTrailVertices: number;
  readonly drawCallsPerEye: number | null;
  readonly maxDrawCallsPerEye: number;
  readonly trianglesPerEye: number | null;
  readonly maxTrianglesPerEye: number;
  readonly spatialPanelCount: number;
  readonly maxSpatialPanels: number;
  readonly bodiesOverLimit: boolean;
  readonly trailsOverLimit: boolean;
  readonly drawCallsOverLimit: boolean;
  readonly trianglesOverLimit: boolean;
  readonly spatialPanelsOverLimit: boolean;
  readonly anyOverLimit: boolean;
  /** Recommended trail point cap per body given active quality tier and current body count. */
  readonly effectiveTrailPointsPerBody: number;
  /** Recommended LOD level for a part at the given complexity load. */
  readonly recommendedBaseLod: XRLodLevel;
}

/** Complete immutable performance budget snapshot returned by `XRPerformanceBudget.getReport()`. */
export interface XRPerformanceBudgetReport {
  readonly schemaVersion: typeof XR_PERF_SCHEMA_VERSION;
  readonly status: XRBudgetStatus;
  readonly headsetTarget: XRHeadsetRefreshTarget;
  readonly runtimeSource: XRRuntimeSource;
  /** True whenever measurements are not from physical headset hardware (`[확인 필요]`). */
  readonly needsHardwareVerification: boolean;
  /** Explicit Korean status tag (`"[확인 필요]"` when hardware unverified, `"실기 측정"` when native). */
  readonly hardwareStatusTag: string;
  /** Honest Korean note describing measurement origin vs target refresh rate. */
  readonly honestyNoteKo: string;
  readonly timing: XRFrameTimingStats;
  readonly complexity: XRComplexitySnapshot;
  readonly memory: XRMemorySnapshot;
  readonly qualityTier: XRQualityTier;
  readonly renderProfile: XRRenderProfile;
  readonly adaptiveEnabled: boolean;
  readonly qualityTransitions: readonly XRQualityTransition[];
  readonly warnings: readonly XRPerformanceWarning[];
  readonly updatedAtMs: number;
}

/**
 * Reference assembly benchmark specification (`XR-06` DoD #1: "기준 조립체에서의 프레임률을 재고
 * 목표(기종 주사율, `docs/decisions/headset.md`)와 비교한다").
 */
export interface XRReferenceAssemblySpec {
  readonly id: string;
  readonly nameKo: string;
  readonly descriptionKo: string;
  readonly partCount: number;
  readonly bodyCount: number;
  readonly jointCount: number;
  readonly estimatedTriangles: number;
  readonly estimatedDrawCalls: number;
  readonly activeSnapPoints: number;
  readonly trailVertices: number;
  readonly spatialPanelCount: number;
  readonly provenance: XRPerfProvenance;
}

/**
 * Structured comparison between measured (or emulator baseline) frame rate on a reference assembly
 * and target headset refresh rate(s), with explicit `[확인 필요]` tagging when hardware is absent.
 */
export interface XRReferenceBenchmarkComparison {
  readonly assembly: XRReferenceAssemblySpec;
  readonly headsetTarget: XRHeadsetRefreshTarget;
  readonly runtimeSource: XRRuntimeSource;
  readonly measuredFps: number | null;
  readonly meanFrameTimeMs: number | null;
  readonly p95FrameTimeMs: number | null;
  readonly p99FrameTimeMs: number | null;
  readonly targetFps: number;
  readonly targetFrameBudgetMs: number;
  readonly fpsRatioToTarget: number | null;
  readonly frameTimeHeadroomMs: number | null;
  readonly meetsTargetInCurrentRuntime: boolean;
  readonly hardwareVerified: boolean;
  readonly statusTag: string;
  readonly recommendedTier: XRQualityTier;
  readonly recommendedProfile: XRRenderProfile;
  readonly summaryKo: string;
  readonly emulatorNoteKo: string;
}
