import type { XRFrameSample, XRRuntimeSource } from "../contract.ts";
import type { XRSessionManager } from "../sessionManager.ts";
import type { XRHeadsetModelId } from "../verification/contract.ts";
import {
  XR_PERF_SCHEMA_VERSION,
  XR_PERF_UNVERIFIED_TAG,
  XR_QUALITY_TIERS,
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
  type XRQualityTier,
  type XRQualityTransition,
  type XRReferenceAssemblySpec,
  type XRReferenceBenchmarkComparison,
  type XRRenderProfile,
} from "./contract.ts";
import {
  DEFAULT_XR_ADAPTIVE_QUALITY_CONFIG,
  DEFAULT_XR_COMPLEXITY_LIMITS,
  DEFAULT_XR_MEMORY_LIMITS,
  resolveHeadsetRefreshTarget,
  XR_PERF_MS_PER_SECOND,
  XR_RENDER_PROFILES,
} from "./presets.ts";

/**
 * XR Performance Budget & Adaptive Lightweighting Controller (`XR-06`, Issue #221).
 *
 * Manages:
 * - Frame-time budget tracking against headset refresh rate (`docs/decisions/headset.md`)
 *   with rolling mean, median, p95, p99, min/max, dropped-frame ratio, and CPU/GPU split.
 * - Scene complexity limits (bodies, trajectory trail vertices, draw calls, triangles,
 *   spatial panels) plus effective per-body trail caps and LOD downgrade recommendations.
 * - Hysteresis-guarded adaptive quality tier stepping (`high` → `balanced` → `low` → `ultra_low`)
 *   with cooldowns to prevent oscillation, plus manual override & reset.
 * - Memory usage tracking (JS heap + estimated GPU geometry/texture MiB, peak tracking,
 *   growth-rate estimation, and warning/critical thresholds).
 * - Honest Korean performance warnings and `[확인 필요]` hardware verification tagging
 *   whenever running outside a real physical headset (`runtimeSource !== "native"`).
 */

const DEFAULT_ROLLING_WINDOW_FRAMES = 60;
const DEFAULT_WARNING_UTILIZATION_RATIO = 0.9;
const DEFAULT_OVER_BUDGET_UTILIZATION_RATIO = 1.05;
const DEFAULT_DROPPED_FRAME_WARNING_RATIO = 0.05;
const DROP_SLACK_MULTIPLIER = 1.01;
const MAX_MEMORY_SAMPLES = 60;
const MAX_TRANSITION_HISTORY = 64;
const SECONDS_PER_MINUTE = 60;
const BYTES_PER_MIB = 1024 * 1024;

interface MemoryHistoryEntry {
  readonly sample: XRMemorySample;
}

export interface XRSessionAttachOptions {
  /** Provider for current active body count and trail vertices on each XR frame. */
  readonly getSceneMetrics?: () => {
    readonly bodyCount: number;
    readonly trailVertexCount: number;
    readonly drawCallsPerEye?: number;
    readonly trianglesPerEye?: number;
    readonly spatialPanelCount?: number;
  };
}

function tierIndex(tier: XRQualityTier): number {
  return XR_QUALITY_TIERS.indexOf(tier);
}

function clampTier(tier: XRQualityTier, minTier: XRQualityTier, maxTier: XRQualityTier): XRQualityTier {
  // Note: XR_QUALITY_TIERS is ordered highest-to-lowest: 0=high, 1=balanced, 2=low, 3=ultra_low.
  const maxIdx = tierIndex(maxTier);
  const minIdx = tierIndex(minTier);
  const lo = Math.min(maxIdx, minIdx);
  const hi = Math.max(maxIdx, minIdx);
  const idx = Math.max(lo, Math.min(hi, tierIndex(tier)));
  return XR_QUALITY_TIERS[idx]!;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const clamped = Math.max(0, Math.min(1, p));
  const rank = clamped * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return sorted[lower]!;
  const weight = rank - lower;
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight;
}

function resolveStatusRank(status: XRBudgetStatus): number {
  switch (status) {
    case "unmeasured":
      return 0;
    case "within_budget":
      return 1;
    case "warning":
      return 2;
    case "over_budget":
      return 3;
  }
}

function combineBudgetStatuses(...statuses: readonly XRBudgetStatus[]): XRBudgetStatus {
  let worst: XRBudgetStatus = "unmeasured";
  for (const s of statuses) {
    if (resolveStatusRank(s) > resolveStatusRank(worst)) {
      worst = s;
    }
  }
  return worst;
}

function mergeRenderProfiles(
  overrides?: Partial<Readonly<Record<XRQualityTier, Partial<XRRenderProfile>>>>,
): Readonly<Record<XRQualityTier, XRRenderProfile>> {
  const result: Record<XRQualityTier, XRRenderProfile> = {
    high: XR_RENDER_PROFILES.high,
    balanced: XR_RENDER_PROFILES.balanced,
    low: XR_RENDER_PROFILES.low,
    ultra_low: XR_RENDER_PROFILES.ultra_low,
  };
  if (overrides) {
    for (const tier of XR_QUALITY_TIERS) {
      const ov = overrides[tier];
      if (ov) {
        result[tier] = Object.freeze({
          ...result[tier],
          ...ov,
          tier,
        });
      }
    }
  }
  return Object.freeze(result);
}

/**
 * Compute recommended per-body trail point cap so total trail vertices remain bounded under the
 * active quality profile and scene body count.
 */
export function computeEffectiveTrailPointsPerBody(params: {
  readonly bodyCount: number;
  readonly profile: XRRenderProfile;
  readonly complexityLimits: XRComplexityLimits;
}): number {
  const effectiveVertexBudget = Math.min(
    params.profile.maxTrailVertices,
    params.complexityLimits.maxTrailVertices,
  );
  const perBodyCap = Math.min(
    params.profile.maxTrailPointsPerBody,
    params.complexityLimits.maxTrailPointsPerBody,
  );
  if (params.bodyCount <= 0) {
    return perBodyCap;
  }
  const evenShare = Math.floor(effectiveVertexBudget / params.bodyCount);
  return Math.max(8, Math.min(perBodyCap, evenShare));
}

/**
 * Determine recommended base LOD considering both active quality profile and body count pressure.
 */
function computeRecommendedBaseLod(
  bodyCount: number,
  profile: XRRenderProfile,
  complexityLimits: XRComplexityLimits,
): XRLodLevel {
  const effectiveMaxBodies = Math.min(profile.maxRenderedBodies, complexityLimits.maxBodies);
  if (bodyCount > effectiveMaxBodies) {
    // Under body-count pressure, step at least one LOD level coarser than profile base.
    if (profile.baseLod === "lod0_full") return "lod1_medium";
    if (profile.baseLod === "lod1_medium") return "lod2_simplified";
    return "lod3_proxy";
  }
  return profile.baseLod;
}

/**
 * Probe browser JS heap memory (`performance.memory`) if exposed by Chromium / Quest Browser.
 * Returns `null` cleanly in environments without non-standard `performance.memory`.
 */
export function readRuntimeJsHeapMib(): {
  readonly jsHeapUsedMib: number | null;
  readonly jsHeapLimitMib: number | null;
} {
  const perf = globalThis.performance as
    | (Performance & {
        readonly memory?: {
          readonly usedJSHeapSize?: number;
          readonly jsHeapSizeLimit?: number;
        };
      })
    | undefined;
  const mem = perf?.memory;
  if (!mem || typeof mem.usedJSHeapSize !== "number" || !Number.isFinite(mem.usedJSHeapSize)) {
    return { jsHeapUsedMib: null, jsHeapLimitMib: null };
  }
  const used = mem.usedJSHeapSize / BYTES_PER_MIB;
  const limit =
    typeof mem.jsHeapSizeLimit === "number" && Number.isFinite(mem.jsHeapSizeLimit)
      ? mem.jsHeapSizeLimit / BYTES_PER_MIB
      : null;
  return { jsHeapUsedMib: used, jsHeapLimitMib: limit };
}

/**
 * Compare measured (or emulator baseline) frame-time samples on a reference assembly against a
 * headset refresh-rate target (`XR-06` DoD #1 & #3).
 */
export function compareReferenceAssemblyToTarget(params: {
  readonly assembly: XRReferenceAssemblySpec;
  readonly frameTimesMs: readonly number[];
  readonly headsetModelId?: XRHeadsetModelId;
  readonly targetRefreshRateHz?: number | null;
  readonly runtimeSource: XRRuntimeSource;
}): XRReferenceBenchmarkComparison {
  const hardwareVerified = params.runtimeSource === "native";
  const headsetTarget = resolveHeadsetRefreshTarget(
    params.headsetModelId ?? "meta-quest-3",
    params.targetRefreshRateHz,
    hardwareVerified,
  );
  const valid = params.frameTimesMs.filter((t) => Number.isFinite(t) && t > 0);
  const targetFps = headsetTarget.recommendedTargetHz;
  const targetFrameBudgetMs = headsetTarget.frameBudgetMs;
  const statusTag = hardwareVerified ? "실기 측정" : XR_PERF_UNVERIFIED_TAG;

  if (valid.length === 0) {
    const recommendedTier = chooseRecommendedTierForAssembly(params.assembly, null, targetFrameBudgetMs);
    const recommendedProfile = XR_RENDER_PROFILES[recommendedTier];
    return {
      assembly: params.assembly,
      headsetTarget,
      runtimeSource: params.runtimeSource,
      measuredFps: null,
      meanFrameTimeMs: null,
      p95FrameTimeMs: null,
      p99FrameTimeMs: null,
      targetFps,
      targetFrameBudgetMs,
      fpsRatioToTarget: null,
      frameTimeHeadroomMs: null,
      meetsTargetInCurrentRuntime: false,
      hardwareVerified,
      statusTag,
      recommendedTier,
      recommendedProfile,
      summaryKo: `${params.assembly.nameKo}: 프레임 샘플 없음 (목표 ${targetFps} Hz / ${targetFrameBudgetMs.toFixed(2)} ms) ${statusTag}`,
      emulatorNoteKo: hardwareVerified
        ? "실기 헤드셋 측정 데이터 대기 중"
        : `실기 헤드셋 수치 없음 — 에뮬레이터 측정 대기 중 ${XR_PERF_UNVERIFIED_TAG}`,
    };
  }

  const sum = valid.reduce((a, b) => a + b, 0);
  const meanFrameTimeMs = sum / valid.length;
  const sorted = [...valid].sort((a, b) => a - b);
  const p95FrameTimeMs = percentile(sorted, 0.95);
  const p99FrameTimeMs = percentile(sorted, 0.99);
  const measuredFps = XR_PERF_MS_PER_SECOND / meanFrameTimeMs;
  const fpsRatioToTarget = measuredFps / targetFps;
  const frameTimeHeadroomMs = targetFrameBudgetMs - meanFrameTimeMs;
  const meetsTargetInCurrentRuntime = meanFrameTimeMs <= targetFrameBudgetMs * DROP_SLACK_MULTIPLIER;

  const recommendedTier = chooseRecommendedTierForAssembly(
    params.assembly,
    meanFrameTimeMs / targetFrameBudgetMs,
    targetFrameBudgetMs,
  );
  const recommendedProfile = XR_RENDER_PROFILES[recommendedTier];

  const comparisonLabel = meetsTargetInCurrentRuntime ? "목표 이내" : "목표 미달";
  const summaryKo = hardwareVerified
    ? `${params.assembly.nameKo}: 실기 ${measuredFps.toFixed(1)} fps (평균 ${meanFrameTimeMs.toFixed(2)} ms, p95 ${p95FrameTimeMs.toFixed(2)} ms) 대 ${headsetTarget.displayName} 목표 ${targetFps} Hz (${targetFrameBudgetMs.toFixed(2)} ms) — ${comparisonLabel}`
    : `${params.assembly.nameKo}: 에뮬레이터 ${measuredFps.toFixed(1)} fps (평균 ${meanFrameTimeMs.toFixed(2)} ms, p95 ${p95FrameTimeMs.toFixed(2)} ms) 대 ${headsetTarget.displayName} 목표 ${targetFps} Hz (${targetFrameBudgetMs.toFixed(2)} ms) — ${comparisonLabel} · 실기 수치 ${XR_PERF_UNVERIFIED_TAG}`;

  const emulatorNoteKo = hardwareVerified
    ? `${headsetTarget.displayName} 실기 측정 완료 (${valid.length} 프레임)`
    : `에뮬레이터/소프트웨어 렌더 기준 수치(${valid.length} 프레임). 실기 헤드셋 프레임률의 증거가 아니며 실기 측정은 ${XR_PERF_UNVERIFIED_TAG} 상태입니다`;

  return {
    assembly: params.assembly,
    headsetTarget,
    runtimeSource: params.runtimeSource,
    measuredFps,
    meanFrameTimeMs,
    p95FrameTimeMs,
    p99FrameTimeMs,
    targetFps,
    targetFrameBudgetMs,
    fpsRatioToTarget,
    frameTimeHeadroomMs,
    meetsTargetInCurrentRuntime,
    hardwareVerified,
    statusTag,
    recommendedTier,
    recommendedProfile,
    summaryKo,
    emulatorNoteKo,
  };
}

function chooseRecommendedTierForAssembly(
  assembly: XRReferenceAssemblySpec,
  utilization: number | null,
  _budgetMs: number,
): XRQualityTier {
  if (utilization !== null) {
    if (utilization > 1.35) return "ultra_low";
    if (utilization > 1.05) return "low";
    if (utilization > 0.8) return "balanced";
    if (assembly.bodyCount <= 24 && assembly.estimatedDrawCalls <= 60) return "balanced";
  }
  if (assembly.bodyCount >= 48 || assembly.estimatedTriangles >= 100_000) {
    return "low";
  }
  return "balanced";
}

/**
 * Stateful XR Performance Budget & Adaptive Lightweighting Manager (`XR-06`, Issue #221).
 */
export class XRPerformanceBudget {
  private readonly headsetModelId: XRHeadsetModelId;
  private targetRefreshRateHz: number | null;
  private runtimeSource: XRRuntimeSource;
  private readonly rollingWindowFrames: number;
  private readonly warningUtilizationRatio: number;
  private readonly overBudgetUtilizationRatio: number;
  private readonly droppedFrameRateWarningThreshold: number;
  private readonly complexityLimits: XRComplexityLimits;
  private readonly memoryLimits: XRMemoryLimits;
  private adaptiveConfig: XRAdaptiveQualityConfig;
  private readonly renderProfiles: Readonly<Record<XRQualityTier, XRRenderProfile>>;
  private readonly now: () => number;
  private readonly onQualityChange?: (
    transition: XRQualityTransition,
    profile: XRRenderProfile,
  ) => void;
  private readonly onSnapshot?: (snapshot: XRPerformanceBudgetReport) => void;

  private readonly frameWindow: XRFrameBudgetSample[] = [];
  private readonly memoryHistory: MemoryHistoryEntry[] = [];
  private readonly transitions: XRQualityTransition[] = [];
  private readonly listeners = new Set<(report: XRPerformanceBudgetReport) => void>();

  private totalFramesRecorded = 0;
  private qualityTier: XRQualityTier;
  private consecutiveOverFrames = 0;
  private consecutiveUnderFrames = 0;
  private framesSinceLastTransition = Number.POSITIVE_INFINITY;
  private peakJsHeapUsedMib: number | null = null;
  private peakGpuTotalMib = 0;
  private latestComplexity: {
    bodyCount: number;
    trailVertexCount: number;
    drawCallsPerEye: number | null;
    trianglesPerEye: number | null;
    spatialPanelCount: number;
  } = {
    bodyCount: 0,
    trailVertexCount: 0,
    drawCallsPerEye: null,
    trianglesPerEye: null,
    spatialPanelCount: 0,
  };
  private lastUpdatedAtMs: number;
  private cachedReport: XRPerformanceBudgetReport;

  constructor(options: XRPerformanceBudgetOptions = {}) {
    this.headsetModelId = options.headsetModelId ?? "meta-quest-3";
    this.targetRefreshRateHz =
      options.targetRefreshRateHz !== undefined ? options.targetRefreshRateHz : null;
    this.runtimeSource = options.runtimeSource ?? "none";
    this.rollingWindowFrames = Math.max(
      2,
      Math.floor(options.rollingWindowFrames ?? DEFAULT_ROLLING_WINDOW_FRAMES),
    );
    this.warningUtilizationRatio =
      options.warningUtilizationRatio ?? DEFAULT_WARNING_UTILIZATION_RATIO;
    this.overBudgetUtilizationRatio =
      options.overBudgetUtilizationRatio ?? DEFAULT_OVER_BUDGET_UTILIZATION_RATIO;
    this.droppedFrameRateWarningThreshold =
      options.droppedFrameRateWarningThreshold ?? DEFAULT_DROPPED_FRAME_WARNING_RATIO;

    this.complexityLimits = Object.freeze({
      ...DEFAULT_XR_COMPLEXITY_LIMITS,
      ...options.complexityLimits,
    });
    this.memoryLimits = Object.freeze({
      ...DEFAULT_XR_MEMORY_LIMITS,
      ...options.memoryLimits,
    });
    this.adaptiveConfig = Object.freeze({
      ...DEFAULT_XR_ADAPTIVE_QUALITY_CONFIG,
      ...options.adaptiveQuality,
    });
    this.renderProfiles = mergeRenderProfiles(options.renderProfiles);
    this.now = options.now ?? (() => Date.now());
    this.onQualityChange = options.onQualityChange;
    this.onSnapshot = options.onSnapshot;

    this.qualityTier = clampTier(
      this.adaptiveConfig.initialTier,
      this.adaptiveConfig.minTier,
      this.adaptiveConfig.maxTier,
    );
    this.lastUpdatedAtMs = this.now();
    this.cachedReport = this.buildReport(this.lastUpdatedAtMs);
  }

  /** Latest immutable performance budget report. */
  get report(): XRPerformanceBudgetReport {
    return this.cachedReport;
  }

  /** Convenience getter matching `getReport()`. */
  getReport(): XRPerformanceBudgetReport {
    return this.cachedReport;
  }

  /** Active adaptive quality tier. */
  get currentTier(): XRQualityTier {
    return this.qualityTier;
  }

  /** Active XR render profile (shadow, resolution scale, foveation, LOD, complexity caps). */
  get currentRenderProfile(): XRRenderProfile {
    return this.renderProfiles[this.qualityTier];
  }

  /** Subscribe to performance report updates. Returns an unsubscribe function. */
  subscribe(listener: (report: XRPerformanceBudgetReport) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Update runtime measurement source (`"native"` | `"emulator"` | `"none"`) and optional session
   * refresh rate [Hz] (e.g. when entering or exiting an `XRSession`).
   */
  setRuntimeContext(params: {
    readonly runtimeSource?: XRRuntimeSource;
    readonly targetRefreshRateHz?: number | null;
  }): XRPerformanceBudgetReport {
    if (params.runtimeSource !== undefined) {
      this.runtimeSource = params.runtimeSource;
    }
    if (params.targetRefreshRateHz !== undefined) {
      this.targetRefreshRateHz = params.targetRefreshRateHz;
    }
    return this.refreshAndEmit(this.now());
  }

  /** Enable or disable automatic adaptive quality stepping. */
  setAdaptiveEnabled(enabled: boolean): XRPerformanceBudgetReport {
    this.adaptiveConfig = Object.freeze({
      ...this.adaptiveConfig,
      enabled,
    });
    if (!enabled) {
      this.consecutiveOverFrames = 0;
      this.consecutiveUnderFrames = 0;
    }
    return this.refreshAndEmit(this.now());
  }

  /** Manually select a quality tier (clamped within configured `[maxTier..minTier]`). */
  setQualityTier(tier: XRQualityTier, reasonKo = "사용자 수동 품질 전환"): XRPerformanceBudgetReport {
    const clamped = clampTier(tier, this.adaptiveConfig.minTier, this.adaptiveConfig.maxTier);
    const ts = this.now();
    if (clamped !== this.qualityTier) {
      const transition: XRQualityTransition = {
        fromTier: this.qualityTier,
        toTier: clamped,
        direction: "manual",
        reasonKo,
        triggerUtilization: this.cachedReport.timing.budgetUtilization,
        frameIndex: this.totalFramesRecorded,
        timestampMs: ts,
      };
      this.qualityTier = clamped;
      this.consecutiveOverFrames = 0;
      this.consecutiveUnderFrames = 0;
      this.framesSinceLastTransition = 0;
      this.pushTransition(transition);
      this.onQualityChange?.(transition, this.renderProfiles[clamped]);
    }
    return this.refreshAndEmit(ts);
  }

  /**
   * Record one XR frame sample, evaluate frame-time budget & scene complexity, and step adaptive
   * quality if hysteresis thresholds are met.
   */
  recordFrame(sample: XRFrameBudgetSample): XRPerformanceBudgetReport {
    const ts = sample.timestampMs ?? this.now();
    const validFrameTime = Number.isFinite(sample.frameTimeMs) && sample.frameTimeMs > 0;

    this.latestComplexity = {
      bodyCount: Math.max(0, Math.floor(sample.bodyCount)),
      trailVertexCount: Math.max(0, Math.floor(sample.trailVertexCount)),
      drawCallsPerEye:
        sample.drawCallsPerEye !== undefined && Number.isFinite(sample.drawCallsPerEye)
          ? Math.max(0, Math.floor(sample.drawCallsPerEye))
          : this.latestComplexity.drawCallsPerEye,
      trianglesPerEye:
        sample.trianglesPerEye !== undefined && Number.isFinite(sample.trianglesPerEye)
          ? Math.max(0, Math.floor(sample.trianglesPerEye))
          : this.latestComplexity.trianglesPerEye,
      spatialPanelCount:
        sample.spatialPanelCount !== undefined && Number.isFinite(sample.spatialPanelCount)
          ? Math.max(0, Math.floor(sample.spatialPanelCount))
          : this.latestComplexity.spatialPanelCount,
    };

    if (validFrameTime) {
      this.totalFramesRecorded += 1;
      this.framesSinceLastTransition += 1;
      this.frameWindow.push({
        ...sample,
        timestampMs: ts,
      });
      while (this.frameWindow.length > this.rollingWindowFrames) {
        this.frameWindow.shift();
      }
      this.evaluateAdaptiveQuality(sample.frameTimeMs, ts);
    }

    return this.refreshAndEmit(ts);
  }

  /** Record one memory measurement sample (JS heap + estimated GPU geometry/texture MiB). */
  recordMemorySample(input: {
    readonly jsHeapUsedMib?: number | null;
    readonly jsHeapLimitMib?: number | null;
    readonly gpuGeometryMib: number;
    readonly gpuTextureMib: number;
    readonly activeGeometries?: number;
    readonly activeTextures?: number;
    readonly timestampMs?: number;
  }): XRPerformanceBudgetReport {
    const ts = input.timestampMs ?? this.now();
    const probed =
      input.jsHeapUsedMib === undefined ? readRuntimeJsHeapMib() : null;
    const jsHeapUsedMib =
      input.jsHeapUsedMib !== undefined
        ? input.jsHeapUsedMib !== null && Number.isFinite(input.jsHeapUsedMib)
          ? Math.max(0, input.jsHeapUsedMib)
          : null
        : probed!.jsHeapUsedMib;
    const jsHeapLimitMib =
      input.jsHeapLimitMib !== undefined
        ? input.jsHeapLimitMib !== null && Number.isFinite(input.jsHeapLimitMib)
          ? Math.max(0, input.jsHeapLimitMib)
          : null
        : probed
          ? probed.jsHeapLimitMib
          : null;

    const gpuGeometryMib = Number.isFinite(input.gpuGeometryMib)
      ? Math.max(0, input.gpuGeometryMib)
      : 0;
    const gpuTextureMib = Number.isFinite(input.gpuTextureMib)
      ? Math.max(0, input.gpuTextureMib)
      : 0;

    const sample: XRMemorySample = Object.freeze({
      timestampMs: ts,
      jsHeapUsedMib,
      jsHeapLimitMib,
      gpuGeometryMib,
      gpuTextureMib,
      activeGeometries: Math.max(0, Math.floor(input.activeGeometries ?? 0)),
      activeTextures: Math.max(0, Math.floor(input.activeTextures ?? 0)),
    });

    this.memoryHistory.push({ sample });
    while (this.memoryHistory.length > MAX_MEMORY_SAMPLES) {
      this.memoryHistory.shift();
    }

    if (jsHeapUsedMib !== null) {
      this.peakJsHeapUsedMib =
        this.peakJsHeapUsedMib === null
          ? jsHeapUsedMib
          : Math.max(this.peakJsHeapUsedMib, jsHeapUsedMib);
    }
    const gpuTotal = gpuGeometryMib + gpuTextureMib;
    this.peakGpuTotalMib = Math.max(this.peakGpuTotalMib, gpuTotal);

    return this.refreshAndEmit(ts);
  }

  /**
   * Attach directly to an `XRSessionManager` (`XR-01a`) so session frame callbacks automatically
   * drive frame-time budget tracking and runtime source detection.
   * Returns a detach/unsubscribe function.
   */
  attachSessionManager(
    sessionManager: XRSessionManager,
    options: XRSessionAttachOptions = {},
  ): () => void {
    let prevFrameTimeMs: number | null = null;

    const syncState = (): void => {
      const s = sessionManager.currentState;
      this.runtimeSource = s.capabilities.runtimeSource;
      this.targetRefreshRateHz = s.metrics.nominalFrameRateHz;
      if (s.phase !== "active") {
        prevFrameTimeMs = null;
      }
      this.refreshAndEmit(this.now());
    };

    const unsubState = sessionManager.subscribe(() => {
      syncState();
    });

    const unsubFrame = sessionManager.onFrame((frame: XRFrameSample) => {
      const s = sessionManager.currentState;
      this.runtimeSource = s.capabilities.runtimeSource;
      this.targetRefreshRateHz = s.metrics.nominalFrameRateHz;
      if (prevFrameTimeMs !== null) {
        const deltaMs = frame.timeMs - prevFrameTimeMs;
        if (Number.isFinite(deltaMs) && deltaMs > 0) {
          const metrics = options.getSceneMetrics?.() ?? {
            bodyCount: this.latestComplexity.bodyCount,
            trailVertexCount: this.latestComplexity.trailVertexCount,
          };
          this.recordFrame({
            frameTimeMs: deltaMs,
            bodyCount: metrics.bodyCount,
            trailVertexCount: metrics.trailVertexCount,
            drawCallsPerEye: metrics.drawCallsPerEye,
            trianglesPerEye: metrics.trianglesPerEye,
            spatialPanelCount: metrics.spatialPanelCount,
            timestampMs: frame.timeMs,
          });
        }
      }
      prevFrameTimeMs = frame.timeMs;
    });

    syncState();

    return () => {
      unsubFrame();
      unsubState();
    };
  }

  /** Reset recorded samples, memory peaks, and optionally restore the initial quality tier. */
  reset(options?: { readonly resetQualityTier?: boolean }): XRPerformanceBudgetReport {
    this.frameWindow.length = 0;
    this.memoryHistory.length = 0;
    this.transitions.length = 0;
    this.totalFramesRecorded = 0;
    this.consecutiveOverFrames = 0;
    this.consecutiveUnderFrames = 0;
    this.framesSinceLastTransition = Number.POSITIVE_INFINITY;
    this.peakJsHeapUsedMib = null;
    this.peakGpuTotalMib = 0;
    this.latestComplexity = {
      bodyCount: 0,
      trailVertexCount: 0,
      drawCallsPerEye: null,
      trianglesPerEye: null,
      spatialPanelCount: 0,
    };
    if (options?.resetQualityTier !== false) {
      this.qualityTier = clampTier(
        this.adaptiveConfig.initialTier,
        this.adaptiveConfig.minTier,
        this.adaptiveConfig.maxTier,
      );
    }
    return this.refreshAndEmit(this.now());
  }

  private evaluateAdaptiveQuality(frameTimeMs: number, timestampMs: number): void {
    if (!this.adaptiveConfig.enabled) {
      return;
    }
    const target = resolveHeadsetRefreshTarget(
      this.headsetModelId,
      this.targetRefreshRateHz,
      this.runtimeSource === "native",
    );
    const utilization = frameTimeMs / target.frameBudgetMs;

    if (utilization >= this.adaptiveConfig.downgradeUtilizationRatio) {
      this.consecutiveOverFrames += 1;
      this.consecutiveUnderFrames = 0;
    } else if (utilization <= this.adaptiveConfig.upgradeUtilizationRatio) {
      this.consecutiveUnderFrames += 1;
      this.consecutiveOverFrames = 0;
    } else {
      this.consecutiveOverFrames = 0;
      this.consecutiveUnderFrames = 0;
    }

    if (this.framesSinceLastTransition < this.adaptiveConfig.transitionCooldownFrames) {
      return;
    }

    const curIdx = tierIndex(this.qualityTier);
    const minIdx = tierIndex(this.adaptiveConfig.minTier);
    const maxIdx = tierIndex(this.adaptiveConfig.maxTier);
    const highestTierIdx = Math.min(minIdx, maxIdx);
    const lowestTierIdx = Math.max(minIdx, maxIdx);

    if (
      this.consecutiveOverFrames >= this.adaptiveConfig.downgradeConsecutiveFrames &&
      curIdx < lowestTierIdx
    ) {
      const nextTier = XR_QUALITY_TIERS[curIdx + 1]!;
      const transition: XRQualityTransition = {
        fromTier: this.qualityTier,
        toTier: nextTier,
        direction: "downgrade",
        reasonKo: `연속 ${this.consecutiveOverFrames}프레임 예산 초과 (이용률 ${(utilization * 100).toFixed(0)}%) — ${this.renderProfiles[nextTier].labelKo} 단계로 자동 경량화`,
        triggerUtilization: utilization,
        frameIndex: this.totalFramesRecorded,
        timestampMs,
      };
      this.qualityTier = nextTier;
      this.consecutiveOverFrames = 0;
      this.consecutiveUnderFrames = 0;
      this.framesSinceLastTransition = 0;
      this.pushTransition(transition);
      this.onQualityChange?.(transition, this.renderProfiles[nextTier]);
      return;
    }

    if (
      this.consecutiveUnderFrames >= this.adaptiveConfig.upgradeConsecutiveFrames &&
      curIdx > highestTierIdx
    ) {
      const nextTier = XR_QUALITY_TIERS[curIdx - 1]!;
      const transition: XRQualityTransition = {
        fromTier: this.qualityTier,
        toTier: nextTier,
        direction: "upgrade",
        reasonKo: `연속 ${this.consecutiveUnderFrames}프레임 여유 확보 (이용률 ${(utilization * 100).toFixed(0)}%) — ${this.renderProfiles[nextTier].labelKo} 단계로 품질 복원`,
        triggerUtilization: utilization,
        frameIndex: this.totalFramesRecorded,
        timestampMs,
      };
      this.qualityTier = nextTier;
      this.consecutiveOverFrames = 0;
      this.consecutiveUnderFrames = 0;
      this.framesSinceLastTransition = 0;
      this.pushTransition(transition);
      this.onQualityChange?.(transition, this.renderProfiles[nextTier]);
    }
  }

  private pushTransition(transition: XRQualityTransition): void {
    this.transitions.push(transition);
    while (this.transitions.length > MAX_TRANSITION_HISTORY) {
      this.transitions.shift();
    }
  }

  private refreshAndEmit(timestampMs: number): XRPerformanceBudgetReport {
    this.lastUpdatedAtMs = timestampMs;
    this.cachedReport = this.buildReport(timestampMs);
    this.onSnapshot?.(this.cachedReport);
    for (const listener of this.listeners) {
      listener(this.cachedReport);
    }
    return this.cachedReport;
  }

  private buildReport(timestampMs: number): XRPerformanceBudgetReport {
    const hardwareVerified = this.runtimeSource === "native";
    const headsetTarget = resolveHeadsetRefreshTarget(
      this.headsetModelId,
      this.targetRefreshRateHz,
      hardwareVerified,
    );
    const profile = this.renderProfiles[this.qualityTier];
    const timing = this.buildTimingStats(headsetTarget);
    const complexity = this.buildComplexitySnapshot(profile);
    const memory = this.buildMemorySnapshot();

    const frameStatus = this.evaluateFrameStatus(timing);
    const complexityStatus: XRBudgetStatus =
      this.totalFramesRecorded === 0 && complexity.bodyCount === 0 && complexity.trailVertexCount === 0
        ? "unmeasured"
        : complexity.anyOverLimit
          ? "warning"
          : "within_budget";

    const overallStatus = combineBudgetStatuses(
      frameStatus,
      complexityStatus,
      memory.jsHeapStatus,
      memory.gpuMemoryStatus,
    );

    const warnings = this.buildWarnings({
      timing,
      complexity,
      memory,
      profile,
      headsetTarget,
      hardwareVerified,
      timestampMs,
    });

    const hardwareStatusTag = hardwareVerified ? "실기 측정" : XR_PERF_UNVERIFIED_TAG;
    const honestyNoteKo = hardwareVerified
      ? `${headsetTarget.displayName} 실기 WebXR 세션 측정값 (목표 ${Math.round(headsetTarget.recommendedTargetHz)} Hz · 예산 ${headsetTarget.frameBudgetMs.toFixed(2)} ms)`
      : this.runtimeSource === "emulator"
        ? `에뮬레이터 측정값 (목표 ${Math.round(headsetTarget.recommendedTargetHz)} Hz · 예산 ${headsetTarget.frameBudgetMs.toFixed(2)} ms) · 실기 헤드셋 수치 ${XR_PERF_UNVERIFIED_TAG}`
        : `실기 헤드셋 측정 대기 중 (목표 ${Math.round(headsetTarget.recommendedTargetHz)} Hz · 예산 ${headsetTarget.frameBudgetMs.toFixed(2)} ms) ${XR_PERF_UNVERIFIED_TAG}`;

    return Object.freeze({
      schemaVersion: XR_PERF_SCHEMA_VERSION,
      status: overallStatus,
      headsetTarget,
      runtimeSource: this.runtimeSource,
      needsHardwareVerification: !hardwareVerified,
      hardwareStatusTag,
      honestyNoteKo,
      timing,
      complexity,
      memory,
      qualityTier: this.qualityTier,
      renderProfile: profile,
      adaptiveEnabled: this.adaptiveConfig.enabled,
      qualityTransitions: Object.freeze([...this.transitions]),
      warnings: Object.freeze(warnings),
      updatedAtMs: timestampMs,
    });
  }

  private buildTimingStats(headsetTarget: XRHeadsetRefreshTarget): XRFrameTimingStats {
    const sampleCount = this.frameWindow.length;
    const targetFps = headsetTarget.recommendedTargetHz;
    const frameBudgetMs = headsetTarget.frameBudgetMs;

    if (sampleCount === 0) {
      return Object.freeze({
        sampleCount: 0,
        totalFramesRecorded: this.totalFramesRecorded,
        targetFps,
        frameBudgetMs,
        meanFrameTimeMs: null,
        medianFrameTimeMs: null,
        p95FrameTimeMs: null,
        p99FrameTimeMs: null,
        maxFrameTimeMs: null,
        minFrameTimeMs: null,
        measuredFps: null,
        meanCpuTimeMs: null,
        meanGpuTimeMs: null,
        budgetUtilization: null,
        droppedFrameCount: 0,
        droppedFrameRatio: 0,
      });
    }

    const times = this.frameWindow.map((s) => s.frameTimeMs);
    const sum = times.reduce((a, b) => a + b, 0);
    const meanFrameTimeMs = sum / sampleCount;
    const sorted = [...times].sort((a, b) => a - b);
    const medianFrameTimeMs = percentile(sorted, 0.5);
    const p95FrameTimeMs = percentile(sorted, 0.95);
    const p99FrameTimeMs = percentile(sorted, 0.99);
    const minFrameTimeMs = sorted[0]!;
    const maxFrameTimeMs = sorted[sorted.length - 1]!;
    const measuredFps = XR_PERF_MS_PER_SECOND / meanFrameTimeMs;
    const budgetUtilization = meanFrameTimeMs / frameBudgetMs;
    const dropCutoffMs = frameBudgetMs * DROP_SLACK_MULTIPLIER;
    const droppedFrameCount = times.filter((t) => t > dropCutoffMs).length;
    const droppedFrameRatio = droppedFrameCount / sampleCount;

    const cpuValues = this.frameWindow
      .map((s) => s.cpuTimeMs)
      .filter((v): v is number => v !== undefined && v !== null && Number.isFinite(v) && v >= 0);
    const gpuValues = this.frameWindow
      .map((s) => s.gpuTimeMs)
      .filter((v): v is number => v !== undefined && v !== null && Number.isFinite(v) && v >= 0);

    const meanCpuTimeMs =
      cpuValues.length > 0 ? cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length : null;
    const meanGpuTimeMs =
      gpuValues.length > 0 ? gpuValues.reduce((a, b) => a + b, 0) / gpuValues.length : null;

    return Object.freeze({
      sampleCount,
      totalFramesRecorded: this.totalFramesRecorded,
      targetFps,
      frameBudgetMs,
      meanFrameTimeMs,
      medianFrameTimeMs,
      p95FrameTimeMs,
      p99FrameTimeMs,
      maxFrameTimeMs,
      minFrameTimeMs,
      measuredFps,
      meanCpuTimeMs,
      meanGpuTimeMs,
      budgetUtilization,
      droppedFrameCount,
      droppedFrameRatio,
    });
  }

  private evaluateFrameStatus(timing: XRFrameTimingStats): XRBudgetStatus {
    if (timing.sampleCount === 0 || timing.budgetUtilization === null) {
      return "unmeasured";
    }
    if (timing.budgetUtilization > this.overBudgetUtilizationRatio) {
      return "over_budget";
    }
    if (
      timing.budgetUtilization >= this.warningUtilizationRatio ||
      timing.droppedFrameRatio >= this.droppedFrameRateWarningThreshold ||
      (timing.p95FrameTimeMs !== null && timing.p95FrameTimeMs > timing.frameBudgetMs * 1.25)
    ) {
      return "warning";
    }
    return "within_budget";
  }

  private buildComplexitySnapshot(profile: XRRenderProfile): XRComplexitySnapshot {
    const maxBodies = Math.min(this.complexityLimits.maxBodies, profile.maxRenderedBodies);
    const maxTrailVertices = Math.min(
      this.complexityLimits.maxTrailVertices,
      profile.maxTrailVertices,
    );
    const maxDrawCallsPerEye = this.complexityLimits.maxDrawCallsPerEye;
    const maxTrianglesPerEye = this.complexityLimits.maxTrianglesPerEye;
    const maxSpatialPanels = this.complexityLimits.maxSpatialPanels;

    const bodiesOverLimit = this.latestComplexity.bodyCount > maxBodies;
    const trailsOverLimit = this.latestComplexity.trailVertexCount > maxTrailVertices;
    const drawCallsOverLimit =
      this.latestComplexity.drawCallsPerEye !== null &&
      this.latestComplexity.drawCallsPerEye > maxDrawCallsPerEye;
    const trianglesOverLimit =
      this.latestComplexity.trianglesPerEye !== null &&
      this.latestComplexity.trianglesPerEye > maxTrianglesPerEye;
    const spatialPanelsOverLimit = this.latestComplexity.spatialPanelCount > maxSpatialPanels;

    const anyOverLimit =
      bodiesOverLimit ||
      trailsOverLimit ||
      drawCallsOverLimit ||
      trianglesOverLimit ||
      spatialPanelsOverLimit;

    return Object.freeze({
      bodyCount: this.latestComplexity.bodyCount,
      maxBodies,
      trailVertexCount: this.latestComplexity.trailVertexCount,
      maxTrailVertices,
      drawCallsPerEye: this.latestComplexity.drawCallsPerEye,
      maxDrawCallsPerEye,
      trianglesPerEye: this.latestComplexity.trianglesPerEye,
      maxTrianglesPerEye,
      spatialPanelCount: this.latestComplexity.spatialPanelCount,
      maxSpatialPanels,
      bodiesOverLimit,
      trailsOverLimit,
      drawCallsOverLimit,
      trianglesOverLimit,
      spatialPanelsOverLimit,
      anyOverLimit,
      effectiveTrailPointsPerBody: computeEffectiveTrailPointsPerBody({
        bodyCount: this.latestComplexity.bodyCount,
        profile,
        complexityLimits: this.complexityLimits,
      }),
      recommendedBaseLod: computeRecommendedBaseLod(
        this.latestComplexity.bodyCount,
        profile,
        this.complexityLimits,
      ),
    });
  }

  private buildMemorySnapshot(): XRMemorySnapshot {
    const sampleCount = this.memoryHistory.length;
    if (sampleCount === 0) {
      return Object.freeze({
        current: null,
        peakJsHeapUsedMib: null,
        peakGpuTotalMib: 0,
        currentGpuTotalMib: 0,
        jsHeapStatus: "unmeasured",
        gpuMemoryStatus: "unmeasured",
        jsHeapGrowthMibPerMin: null,
        sampleCount: 0,
      });
    }

    const current = this.memoryHistory[sampleCount - 1]!.sample;
    const currentGpuTotalMib = current.gpuGeometryMib + current.gpuTextureMib;

    let jsHeapStatus: XRBudgetStatus = "unmeasured";
    if (current.jsHeapUsedMib !== null) {
      if (current.jsHeapUsedMib >= this.memoryLimits.jsHeapCriticalMib) {
        jsHeapStatus = "over_budget";
      } else if (current.jsHeapUsedMib >= this.memoryLimits.jsHeapWarningMib) {
        jsHeapStatus = "warning";
      } else {
        jsHeapStatus = "within_budget";
      }
    }

    let gpuMemoryStatus: XRBudgetStatus = "within_budget";
    if (currentGpuTotalMib >= this.memoryLimits.gpuResourceCriticalMib) {
      gpuMemoryStatus = "over_budget";
    } else if (currentGpuTotalMib >= this.memoryLimits.gpuResourceWarningMib) {
      gpuMemoryStatus = "warning";
    }

    let jsHeapGrowthMibPerMin: number | null = null;
    const heapSamples = this.memoryHistory
      .map((entry) => entry.sample)
      .filter((s) => s.jsHeapUsedMib !== null);
    if (heapSamples.length >= 2) {
      const first = heapSamples[0]!;
      const last = heapSamples[heapSamples.length - 1]!;
      const elapsedMs = last.timestampMs - first.timestampMs;
      if (elapsedMs > 0) {
        const deltaMib = last.jsHeapUsedMib! - first.jsHeapUsedMib!;
        jsHeapGrowthMibPerMin = (deltaMib / elapsedMs) * XR_PERF_MS_PER_SECOND * SECONDS_PER_MINUTE;
      }
    }

    return Object.freeze({
      current,
      peakJsHeapUsedMib: this.peakJsHeapUsedMib,
      peakGpuTotalMib: this.peakGpuTotalMib,
      currentGpuTotalMib,
      jsHeapStatus,
      gpuMemoryStatus,
      jsHeapGrowthMibPerMin,
      sampleCount,
    });
  }

  private buildWarnings(params: {
    readonly timing: XRFrameTimingStats;
    readonly complexity: XRComplexitySnapshot;
    readonly memory: XRMemorySnapshot;
    readonly profile: XRRenderProfile;
    readonly headsetTarget: XRHeadsetRefreshTarget;
    readonly hardwareVerified: boolean;
    readonly timestampMs: number;
  }): XRPerformanceWarning[] {
    const warnings: XRPerformanceWarning[] = [];
    const { timing, complexity, memory, profile, headsetTarget, hardwareVerified, timestampMs } =
      params;

    if (!hardwareVerified) {
      warnings.push({
        code: "hardware_measurement_unverified",
        severity: "info",
        messageKo: `실기 헤드셋 측정값이 없습니다 (${XR_PERF_UNVERIFIED_TAG})`,
        recommendationKo:
          "헤드셋 확보 후 XR-07a 절차서대로 실기 프레임률과 지연을 측정해 기록하세요.",
        observedValue: timing.measuredFps,
        thresholdValue: headsetTarget.recommendedTargetHz,
        unit: "Hz",
        timestampMs,
      });
    }

    if (timing.sampleCount > 0 && timing.budgetUtilization !== null && timing.meanFrameTimeMs !== null) {
      if (timing.budgetUtilization > this.overBudgetUtilizationRatio) {
        warnings.push({
          code: "frame_time_over_budget",
          severity: "critical",
          messageKo: `XR 평균 프레임 시간(${timing.meanFrameTimeMs.toFixed(1)} ms)이 목표 예산(${timing.frameBudgetMs.toFixed(1)} ms)을 초과했습니다`,
          recommendationKo:
            "그림자·해상도 스케일을 낮추거나 궤적 정점 및 활성 강체 수를 줄이세요.",
          observedValue: timing.meanFrameTimeMs,
          thresholdValue: timing.frameBudgetMs * this.overBudgetUtilizationRatio,
          unit: "ms",
          timestampMs,
        });
      } else if (timing.budgetUtilization >= this.warningUtilizationRatio) {
        warnings.push({
          code: "frame_time_warning",
          severity: "warning",
          messageKo: `XR 평균 프레임 시간(${timing.meanFrameTimeMs.toFixed(1)} ms)이 목표 예산(${timing.frameBudgetMs.toFixed(1)} ms)의 ${(timing.budgetUtilization * 100).toFixed(0)}%에 도달했습니다`,
          recommendationKo:
            "부품 추가 전에 LOD 경량화 또는 그림자 축소를 준비하세요.",
          observedValue: timing.meanFrameTimeMs,
          thresholdValue: timing.frameBudgetMs * this.warningUtilizationRatio,
          unit: "ms",
          timestampMs,
        });
      }

      if (timing.p95FrameTimeMs !== null && timing.p95FrameTimeMs > timing.frameBudgetMs * 1.25) {
        warnings.push({
          code: "p95_frame_time_spike",
          severity: "warning",
          messageKo: `XR 상위 5% 프레임 시간(p95 ${timing.p95FrameTimeMs.toFixed(1)} ms)에 프레임 스파이크가 감지되었습니다`,
          recommendationKo:
            "스냅 고스트·UI 패널 갱신 시 불필요한 지오메트리 재할당이 없는지 확인하세요.",
          observedValue: timing.p95FrameTimeMs,
          thresholdValue: timing.frameBudgetMs * 1.25,
          unit: "ms",
          timestampMs,
        });
      }

      if (timing.droppedFrameRatio >= this.droppedFrameRateWarningThreshold) {
        warnings.push({
          code: "dropped_frames_high",
          severity: "warning",
          messageKo: `최근 ${timing.sampleCount}프레임 중 ${timing.droppedFrameCount}프레임(${(timing.droppedFrameRatio * 100).toFixed(1)}%)이 예산을 초과했습니다`,
          recommendationKo:
            "적응형 경량화가 작동 중인지 확인하고 포비에이션 및 프레임버퍼 스케일을 조정하세요.",
          observedValue: timing.droppedFrameRatio * 100,
          thresholdValue: this.droppedFrameRateWarningThreshold * 100,
          unit: "%",
          timestampMs,
        });
      }

      const lowestTierIdx = Math.max(
        tierIndex(this.adaptiveConfig.minTier),
        tierIndex(this.adaptiveConfig.maxTier),
      );
      if (
        tierIndex(this.qualityTier) >= lowestTierIdx &&
        timing.budgetUtilization > this.overBudgetUtilizationRatio
      ) {
        warnings.push({
          code: "quality_at_minimum_still_over_budget",
          severity: "critical",
          messageKo: `최저 품질 단계(${profile.labelKo})에서도 XR 프레임 예산을 초과하고 있습니다`,
          recommendationKo:
            "조립체 부품·강체 수를 줄이거나 궤적 선과 보조 패널을 닫아 장면 복잡도를 낮추세요.",
          observedValue: timing.meanFrameTimeMs,
          thresholdValue: timing.frameBudgetMs,
          unit: "ms",
          timestampMs,
        });
      }
    }

    const lastTransition =
      this.transitions.length > 0 ? this.transitions[this.transitions.length - 1]! : null;
    if (lastTransition && lastTransition.direction === "downgrade") {
      warnings.push({
        code: "quality_downgraded",
        severity: "info",
        messageKo: `적응형 경량화 적용: ${lastTransition.fromTier} → ${lastTransition.toTier} (${profile.labelKo})`,
        recommendationKo:
          "프레임 여유가 회복되면 자동으로 품질 단계가 복원됩니다.",
        observedValue: profile.framebufferScaleFactor,
        thresholdValue: XR_RENDER_PROFILES.balanced.framebufferScaleFactor,
        unit: "x",
        timestampMs: lastTransition.timestampMs,
      });
    }

    if (complexity.bodiesOverLimit) {
      warnings.push({
        code: "body_count_limit_exceeded",
        severity: "warning",
        messageKo: `활성 강체 수(${complexity.bodyCount}개)가 현재 단계 상한(${complexity.maxBodies}개)을 초과했습니다`,
        recommendationKo:
          `인스턴싱과 원거리 ${complexity.recommendedBaseLod} 단순화를 적용하거나 비활성 부품을 숨기세요.`,
        observedValue: complexity.bodyCount,
        thresholdValue: complexity.maxBodies,
        unit: "bodies",
        timestampMs,
      });
    }

    if (complexity.trailsOverLimit) {
      warnings.push({
        code: "trail_vertices_limit_exceeded",
        severity: "warning",
        messageKo: `궤적 정점 수(${complexity.trailVertexCount}개)가 상한(${complexity.maxTrailVertices}개)을 초과했습니다`,
        recommendationKo:
          `강체당 궤적 정점을 ${complexity.effectiveTrailPointsPerBody}개 이하로 줄이거나 궤적 선을 끄세요.`,
        observedValue: complexity.trailVertexCount,
        thresholdValue: complexity.maxTrailVertices,
        unit: "vertices",
        timestampMs,
      });
    }

    if (complexity.drawCallsOverLimit && complexity.drawCallsPerEye !== null) {
      warnings.push({
        code: "draw_calls_limit_exceeded",
        severity: "warning",
        messageKo: `안구당 드로우 콜(${complexity.drawCallsPerEye})이 권장 상한(${complexity.maxDrawCallsPerEye})을 초과했습니다`,
        recommendationKo: "동일 부품 메시를 InstancedMesh로 합치고 그림자 캐스터 수를 줄이세요.",
        observedValue: complexity.drawCallsPerEye,
        thresholdValue: complexity.maxDrawCallsPerEye,
        unit: "calls",
        timestampMs,
      });
    }

    if (complexity.trianglesOverLimit && complexity.trianglesPerEye !== null) {
      warnings.push({
        code: "triangles_limit_exceeded",
        severity: "warning",
        messageKo: `안구당 삼각형 수(${complexity.trianglesPerEye})가 권장 상한(${complexity.maxTrianglesPerEye})을 초과했습니다`,
        recommendationKo: "원거리 부품에 LOD1/LOD2 단순 메시를 강제 적용하세요.",
        observedValue: complexity.trianglesPerEye,
        thresholdValue: complexity.maxTrianglesPerEye,
        unit: "triangles",
        timestampMs,
      });
    }

    if (complexity.spatialPanelsOverLimit) {
      warnings.push({
        code: "spatial_panels_limit_exceeded",
        severity: "warning",
        messageKo: `동시 활성 공간 UI 패널(${complexity.spatialPanelCount}개)이 상한(${complexity.maxSpatialPanels}개)을 초과했습니다`,
        recommendationKo: "사용하지 않는 공간 패널(팔레트/인스펙터/실행 바)을 접으세요.",
        observedValue: complexity.spatialPanelCount,
        thresholdValue: complexity.maxSpatialPanels,
        unit: "panels",
        timestampMs,
      });
    }

    if (memory.current) {
      if (memory.jsHeapStatus === "over_budget" && memory.current.jsHeapUsedMib !== null) {
        warnings.push({
          code: "js_heap_critical",
          severity: "critical",
          messageKo: `JS 힙 사용량(${memory.current.jsHeapUsedMib.toFixed(1)} MiB)이 위험 임계치(${this.memoryLimits.jsHeapCriticalMib} MiB)를 초과했습니다`,
          recommendationKo: "리플레이 프레임 버퍼와 미사용 궤적 데이터를 즉시 정리하세요.",
          observedValue: memory.current.jsHeapUsedMib,
          thresholdValue: this.memoryLimits.jsHeapCriticalMib,
          unit: "MiB",
          timestampMs,
        });
      } else if (memory.jsHeapStatus === "warning" && memory.current.jsHeapUsedMib !== null) {
        warnings.push({
          code: "js_heap_warning",
          severity: "warning",
          messageKo: `JS 힙 사용량(${memory.current.jsHeapUsedMib.toFixed(1)} MiB)이 경고 임계치(${this.memoryLimits.jsHeapWarningMib} MiB)에 도달했습니다`,
          recommendationKo: "오래된 실행 히스토리와 궤적 버퍼 상한을 줄이세요.",
          observedValue: memory.current.jsHeapUsedMib,
          thresholdValue: this.memoryLimits.jsHeapWarningMib,
          unit: "MiB",
          timestampMs,
        });
      }

      if (memory.gpuMemoryStatus === "over_budget") {
        warnings.push({
          code: "gpu_memory_critical",
          severity: "critical",
          messageKo: `추정 GPU 자원 메모리(${memory.currentGpuTotalMib.toFixed(1)} MiB)가 위험 임계치(${this.memoryLimits.gpuResourceCriticalMib} MiB)를 초과했습니다`,
          recommendationKo: "그림자 맵을 끄고 미사용 지오메트리·텍스처를 즉시 dispose하세요.",
          observedValue: memory.currentGpuTotalMib,
          thresholdValue: this.memoryLimits.gpuResourceCriticalMib,
          unit: "MiB",
          timestampMs,
        });
      } else if (memory.gpuMemoryStatus === "warning") {
        warnings.push({
          code: "gpu_memory_warning",
          severity: "warning",
          messageKo: `추정 GPU 자원 메모리(${memory.currentGpuTotalMib.toFixed(1)} MiB)가 경고 임계치(${this.memoryLimits.gpuResourceWarningMib} MiB)에 도달했습니다`,
          recommendationKo: "텍스처 해상도와 그림자 맵 크기를 축소하세요.",
          observedValue: memory.currentGpuTotalMib,
          thresholdValue: this.memoryLimits.gpuResourceWarningMib,
          unit: "MiB",
          timestampMs,
        });
      }
    }

    return warnings;
  }
}
