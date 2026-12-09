import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { EmulatedXRSystem, SharedSceneAdapter, XRSessionManager } from "../src/xr/index.ts";
import {
  A0_02B_EMULATOR_BASELINE,
  applyXRRenderProfile,
  assignPartLods,
  compareReferenceAssemblyToTarget,
  computeEffectiveTrailPointsPerBody,
  DEFAULT_XR_ADAPTIVE_QUALITY_CONFIG,
  DEFAULT_XR_COMPLEXITY_LIMITS,
  DEFAULT_XR_MEMORY_LIMITS,
  getXRReferenceAssembly,
  pruneTrailPointsToBudget,
  readRuntimeJsHeapMib,
  resolveHeadsetRefreshTarget,
  resolvePartLodForDistance,
  XR_HEADSET_REFRESH_TARGETS,
  XR_PERF_DEFAULT_PROVENANCE,
  XR_PERF_ESTIMATE_PROVENANCE,
  XR_PERF_SCHEMA_VERSION,
  XR_PERF_UNVERIFIED_TAG,
  XR_QUALITY_TIERS,
  XR_REFERENCE_ASSEMBLIES,
  XR_RENDER_PROFILES,
  XRPerformanceBudget,
  type XRPerformanceBudgetReport,
  type XRQualityTransition,
  type XRRendererAdapterLike,
} from "../src/xr/performance-budget/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const SRC_DIR = resolve(STUDIO_DIR, "src", "xr", "performance-budget");

describe("XR-06 performance budget presets, headset targets & render profiles", () => {
  it("defines headset refresh targets aligned with docs/decisions/headset.md and [확인 필요] honesty tags", () => {
    const quest3 = XR_HEADSET_REFRESH_TARGETS["meta-quest-3"];
    expect(quest3.supportedRefreshRatesHz).toEqual([72, 80, 90, 120]);
    expect(quest3.recommendedTargetHz).toBe(90);
    expect(quest3.frameBudgetMs).toBeCloseTo(1000 / 90, 5);
    expect(quest3.hardwareVerified).toBe(false);
    expect(quest3.statusTag).toBe(XR_PERF_UNVERIFIED_TAG);
    expect(quest3.provenance.badge).toBe("cite");
    expect(quest3.provenance.source.ref).toContain("headset.md");

    const visionPro = XR_HEADSET_REFRESH_TARGETS["apple-vision-pro"];
    expect(visionPro.recommendedTargetHz).toBe(90);
    expect(visionPro.hardwareVerified).toBe(false);
    expect(visionPro.statusTag).toBe(XR_PERF_UNVERIFIED_TAG);

    // Active XRSession frameRate overrides nominal target while keeping unverified tag for emulator
    const overridden = resolveHeadsetRefreshTarget("meta-quest-3", 120, false);
    expect(overridden.recommendedTargetHz).toBe(120);
    expect(overridden.frameBudgetMs).toBeCloseTo(1000 / 120, 5);
    expect(overridden.hardwareVerified).toBe(false);
    expect(overridden.statusTag).toBe(XR_PERF_UNVERIFIED_TAG);
    expect(overridden.provenance.source.ref).toContain("webxr:session.frameRate");

    // Native physical hardware clears [확인 필요]
    const verified = resolveHeadsetRefreshTarget("meta-quest-3", 90, true);
    expect(verified.hardwareVerified).toBe(true);
    expect(verified.statusTag).toBe("실기 측정");
  });

  it("orders XR render profiles monotonically from high to ultra_low across shadows, resolution, foveation, and LOD", () => {
    const profiles = XR_QUALITY_TIERS.map((tier) => XR_RENDER_PROFILES[tier]);
    expect(profiles.map((p) => p.tier)).toEqual(["high", "balanced", "low", "ultra_low"]);

    for (let i = 1; i < profiles.length; i += 1) {
      const prev = profiles[i - 1]!;
      const curr = profiles[i]!;
      expect(curr.framebufferScaleFactor).toBeLessThan(prev.framebufferScaleFactor);
      expect(curr.foveationLevel).toBeGreaterThan(prev.foveationLevel);
      expect(curr.shadowMapSizePx).toBeLessThanOrEqual(prev.shadowMapSizePx);
      expect(curr.antialiasSamples).toBeLessThanOrEqual(prev.antialiasSamples);
      expect(curr.maxRenderedBodies).toBeLessThan(prev.maxRenderedBodies);
      expect(curr.maxTrailVertices).toBeLessThan(prev.maxTrailVertices);
      expect(curr.lodDistancesM[0]).toBeLessThan(prev.lodDistancesM[0]);
      expect(curr.instancingRequired).toBe(true);
      expect(curr.provenance.badge).toBe("default");
    }

    expect(XR_RENDER_PROFILES.high.shadowMode).toBe("pcf_soft");
    expect(XR_RENDER_PROFILES.balanced.shadowMode).toBe("hard_single");
    expect(XR_RENDER_PROFILES.low.shadowMode).toBe("blob");
    expect(XR_RENDER_PROFILES.low.secondaryEffectsEnabled).toBe(false);
    expect(XR_RENDER_PROFILES.ultra_low.shadowMode).toBe("off");
    expect(XR_RENDER_PROFILES.ultra_low.antialiasSamples).toBe(0);

    // Provenance metadata present on complexity, memory, and adaptive defaults
    expect(DEFAULT_XR_COMPLEXITY_LIMITS.provenance).toBe(XR_PERF_ESTIMATE_PROVENANCE);
    expect(DEFAULT_XR_MEMORY_LIMITS.provenance).toBe(XR_PERF_ESTIMATE_PROVENANCE);
    expect(DEFAULT_XR_ADAPTIVE_QUALITY_CONFIG.provenance).toBe(XR_PERF_DEFAULT_PROVENANCE);
  });

  it("provides S1 reference assemblies including 4-wheel car and resolves distance LOD cleanly", () => {
    const car = getXRReferenceAssembly("four-wheel-car-s1");
    expect(car.bodyCount).toBe(8);
    expect(car.partCount).toBe(12);
    expect(XR_REFERENCE_ASSEMBLIES.length).toBeGreaterThanOrEqual(3);
    expect(() => getXRReferenceAssembly("does-not-exist")).toThrow();

    const balanced = XR_RENDER_PROFILES.balanced;
    expect(resolvePartLodForDistance(0.5, balanced)).toBe("lod0_full");
    expect(resolvePartLodForDistance(2.0, balanced)).toBe("lod1_medium");
    expect(resolvePartLodForDistance(5.0, balanced)).toBe("lod2_simplified");
    expect(resolvePartLodForDistance(12.0, balanced)).toBe("lod3_proxy");

    // ultra_low clamps minimum LOD to lod2_simplified even at 0 m
    const ultraLow = XR_RENDER_PROFILES.ultra_low;
    expect(resolvePartLodForDistance(0.1, ultraLow)).toBe("lod2_simplified");
    expect(resolvePartLodForDistance(6.0, ultraLow)).toBe("lod3_proxy");
  });
});

describe("XRPerformanceBudget frame-time, complexity, adaptive quality, and memory tracking", () => {
  it("tracks rolling frame-time statistics, CPU/GPU breakdown, and budget statuses", () => {
    let clock = 1000;
    const budget = new XRPerformanceBudget({
      headsetModelId: "meta-quest-3",
      targetRefreshRateHz: 90, // 11.111 ms budget
      runtimeSource: "native",
      rollingWindowFrames: 10,
      adaptiveQuality: { enabled: false },
      now: () => clock,
    });

    expect(budget.report.schemaVersion).toBe(XR_PERF_SCHEMA_VERSION);
    expect(budget.report.status).toBe("unmeasured");
    expect(budget.report.needsHardwareVerification).toBe(false);
    expect(budget.report.timing.meanFrameTimeMs).toBeNull();

    // Record healthy frames (~8.5 ms vs 11.11 ms budget)
    for (let i = 0; i < 6; i += 1) {
      clock += 9;
      budget.recordFrame({
        frameTimeMs: 8.5,
        cpuTimeMs: 2.1,
        gpuTimeMs: 5.4,
        bodyCount: 8,
        trailVertexCount: 320,
        drawCallsPerEye: 28,
        trianglesPerEye: 18_400,
        spatialPanelCount: 2,
      });
    }

    let report = budget.getReport();
    expect(report.status).toBe("within_budget");
    expect(report.timing.sampleCount).toBe(6);
    expect(report.timing.meanFrameTimeMs).toBeCloseTo(8.5, 4);
    expect(report.timing.medianFrameTimeMs).toBeCloseTo(8.5, 4);
    expect(report.timing.measuredFps).toBeCloseTo(1000 / 8.5, 3);
    expect(report.timing.meanCpuTimeMs).toBeCloseTo(2.1, 4);
    expect(report.timing.meanGpuTimeMs).toBeCloseTo(5.4, 4);
    expect(report.timing.droppedFrameCount).toBe(0);
    expect(report.warnings).toHaveLength(0);

    // Non-positive or NaN frame times are ignored for timing stats
    budget.recordFrame({
      frameTimeMs: Number.NaN,
      bodyCount: 8,
      trailVertexCount: 320,
    });
    expect(budget.report.timing.sampleCount).toBe(6);

    // Push rolling window into warning territory (~10.4 ms ≈ 93.6% of 11.11 ms)
    for (let i = 0; i < 10; i += 1) {
      clock += 10;
      budget.recordFrame({
        frameTimeMs: 10.4,
        bodyCount: 8,
        trailVertexCount: 320,
      });
    }
    report = budget.getReport();
    expect(report.status).toBe("warning");
    expect(report.warnings.some((w) => w.code === "frame_time_warning")).toBe(true);

    // Push rolling window over budget (~15.5 ms > 11.11 ms * 1.05) with p95 spike
    for (let i = 0; i < 10; i += 1) {
      clock += 16;
      budget.recordFrame({
        frameTimeMs: i === 9 ? 22.0 : 15.0,
        bodyCount: 8,
        trailVertexCount: 320,
      });
    }
    report = budget.getReport();
    expect(report.status).toBe("over_budget");
    expect(report.timing.droppedFrameCount).toBe(10);
    expect(report.timing.droppedFrameRatio).toBe(1);
    expect(report.timing.p95FrameTimeMs).toBeGreaterThan(15.0);
    expect(report.warnings.some((w) => w.code === "frame_time_over_budget")).toBe(true);
    expect(report.warnings.some((w) => w.code === "p95_frame_time_spike")).toBe(true);
    expect(report.warnings.some((w) => w.code === "dropped_frames_high")).toBe(true);
  });

  it("enforces body, trail, draw call, triangle, and spatial panel complexity limits with warnings", () => {
    const budget = new XRPerformanceBudget({
      headsetModelId: "meta-quest-3",
      targetRefreshRateHz: 90,
      runtimeSource: "native",
      adaptiveQuality: { enabled: false, initialTier: "balanced" },
    });

    const report = budget.recordFrame({
      frameTimeMs: 8.0,
      bodyCount: 80, // > 64 balanced limit
      trailVertexCount: 3600, // > 2400 balanced profile cap
      drawCallsPerEye: 145, // > 120 limit
      trianglesPerEye: 195_000, // > 150_000 limit
      spatialPanelCount: 4, // > 3 limit
    });

    expect(report.status).toBe("warning");
    expect(report.complexity.bodiesOverLimit).toBe(true);
    expect(report.complexity.trailsOverLimit).toBe(true);
    expect(report.complexity.drawCallsOverLimit).toBe(true);
    expect(report.complexity.trianglesOverLimit).toBe(true);
    expect(report.complexity.spatialPanelsOverLimit).toBe(true);
    expect(report.complexity.anyOverLimit).toBe(true);
    expect(report.complexity.recommendedBaseLod).toBe("lod1_medium");

    const codes = new Set(report.warnings.map((w) => w.code));
    expect(codes.has("body_count_limit_exceeded")).toBe(true);
    expect(codes.has("trail_vertices_limit_exceeded")).toBe(true);
    expect(codes.has("draw_calls_limit_exceeded")).toBe(true);
    expect(codes.has("triangles_limit_exceeded")).toBe(true);
    expect(codes.has("spatial_panels_limit_exceeded")).toBe(true);

    // Effective per-body trail points shrinks fairly under high body counts
    const perBody = computeEffectiveTrailPointsPerBody({
      bodyCount: 80,
      profile: XR_RENDER_PROFILES.balanced,
      complexityLimits: DEFAULT_XR_COMPLEXITY_LIMITS,
    });
    expect(perBody).toBe(30); // floor(2400 / 80) = 30
    expect(report.complexity.effectiveTrailPointsPerBody).toBe(30);
  });

  it("steps quality down and recovers via adaptive hysteresis with cooldown and minimum-tier warning", () => {
    const transitions: XRQualityTransition[] = [];
    let clock = 0;

    const budget = new XRPerformanceBudget({
      headsetModelId: "meta-quest-3",
      targetRefreshRateHz: 90, // 11.111 ms
      runtimeSource: "native",
      rollingWindowFrames: 10,
      adaptiveQuality: {
        enabled: true,
        initialTier: "high",
        minTier: "ultra_low",
        maxTier: "high",
        downgradeUtilizationRatio: 1.05,
        downgradeConsecutiveFrames: 3,
        upgradeUtilizationRatio: 0.72,
        upgradeConsecutiveFrames: 5,
        transitionCooldownFrames: 4,
      },
      now: () => clock,
      onQualityChange: (t) => transitions.push(t),
    });

    expect(budget.currentTier).toBe("high");

    // 3 consecutive over-budget frames -> high -> balanced
    for (let i = 0; i < 3; i += 1) {
      clock += 14;
      budget.recordFrame({ frameTimeMs: 14.0, bodyCount: 16, trailVertexCount: 400 });
    }
    expect(budget.currentTier).toBe("balanced");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.direction).toBe("downgrade");
    expect(budget.report.warnings.some((w) => w.code === "quality_downgraded")).toBe(true);

    // During cooldown (next 3 over-budget frames), tier MUST NOT step again yet
    for (let i = 0; i < 3; i += 1) {
      clock += 14;
      budget.recordFrame({ frameTimeMs: 14.0, bodyCount: 16, trailVertexCount: 400 });
    }
    expect(budget.currentTier).toBe("balanced");

    // 4th frame after transition exits cooldown -> balanced -> low
    clock += 14;
    budget.recordFrame({ frameTimeMs: 14.0, bodyCount: 16, trailVertexCount: 400 });
    expect(budget.currentTier).toBe("low");

    // Sustained over-budget steps low -> ultra_low
    for (let i = 0; i < 5; i += 1) {
      clock += 15;
      budget.recordFrame({ frameTimeMs: 15.0, bodyCount: 16, trailVertexCount: 400 });
    }
    expect(budget.currentTier).toBe("ultra_low");
    expect(budget.currentRenderProfile.shadowMode).toBe("off");
    expect(budget.currentRenderProfile.framebufferScaleFactor).toBe(0.65);

    // Still over budget at minimum tier emits critical warning
    expect(
      budget.report.warnings.some((w) => w.code === "quality_at_minimum_still_over_budget"),
    ).toBe(true);

    // Sustained headroom (~6.5 ms <= 72% of 11.11 ms) steps back up ultra_low -> low
    for (let i = 0; i < 6; i += 1) {
      clock += 7;
      budget.recordFrame({ frameTimeMs: 6.5, bodyCount: 8, trailVertexCount: 100 });
    }
    expect(budget.currentTier).toBe("low");
    expect(transitions[transitions.length - 1]!.direction).toBe("upgrade");

    // Manual override & disabling adaptive mode
    budget.setAdaptiveEnabled(false);
    budget.setQualityTier("balanced", "운영자 고정");
    expect(budget.currentTier).toBe("balanced");
    expect(transitions[transitions.length - 1]!.direction).toBe("manual");

    for (let i = 0; i < 10; i += 1) {
      clock += 20;
      budget.recordFrame({ frameTimeMs: 20.0, bodyCount: 16, trailVertexCount: 400 });
    }
    // Stays balanced because adaptive is disabled
    expect(budget.currentTier).toBe("balanced");

    // Reset clears samples and restores initial tier
    const resetReport = budget.reset();
    expect(resetReport.status).toBe("unmeasured");
    expect(resetReport.qualityTier).toBe("high");
    expect(resetReport.qualityTransitions).toHaveLength(0);
  });

  it("tracks JS heap and GPU memory usage, peaks, growth rate, and memory warnings", () => {
    const budget = new XRPerformanceBudget({
      runtimeSource: "native",
      memoryLimits: {
        jsHeapWarningMib: 300,
        jsHeapCriticalMib: 400,
        gpuResourceWarningMib: 150,
        gpuResourceCriticalMib: 220,
      },
    });

    // Healthy baseline at t = 0
    budget.recordMemorySample({
      jsHeapUsedMib: 180,
      jsHeapLimitMib: 1024,
      gpuGeometryMib: 45,
      gpuTextureMib: 55,
      activeGeometries: 42,
      activeTextures: 12,
      timestampMs: 0,
    });
    expect(budget.report.memory.jsHeapStatus).toBe("within_budget");
    expect(budget.report.memory.gpuMemoryStatus).toBe("within_budget");
    expect(budget.report.memory.currentGpuTotalMib).toBe(100);
    expect(budget.report.memory.jsHeapGrowthMibPerMin).toBeNull();

    // Warning level at t = 30 s (+130 MiB in 0.5 min = +260 MiB/min)
    budget.recordMemorySample({
      jsHeapUsedMib: 310,
      jsHeapLimitMib: 1024,
      gpuGeometryMib: 70,
      gpuTextureMib: 95,
      activeGeometries: 68,
      activeTextures: 20,
      timestampMs: 30_000,
    });
    let report = budget.getReport();
    expect(report.memory.jsHeapStatus).toBe("warning");
    expect(report.memory.gpuMemoryStatus).toBe("warning");
    expect(report.memory.jsHeapGrowthMibPerMin).toBeCloseTo(260, 4);
    expect(report.warnings.some((w) => w.code === "js_heap_warning")).toBe(true);
    expect(report.warnings.some((w) => w.code === "gpu_memory_warning")).toBe(true);

    // Critical spike at t = 60 s
    budget.recordMemorySample({
      jsHeapUsedMib: 430,
      jsHeapLimitMib: 1024,
      gpuGeometryMib: 110,
      gpuTextureMib: 130,
      activeGeometries: 90,
      activeTextures: 28,
      timestampMs: 60_000,
    });
    report = budget.getReport();
    expect(report.status).toBe("over_budget");
    expect(report.memory.jsHeapStatus).toBe("over_budget");
    expect(report.memory.gpuMemoryStatus).toBe("over_budget");
    expect(report.memory.peakJsHeapUsedMib).toBe(430);
    expect(report.memory.peakGpuTotalMib).toBe(240);
    expect(report.warnings.some((w) => w.code === "js_heap_critical")).toBe(true);
    expect(report.warnings.some((w) => w.code === "gpu_memory_critical")).toBe(true);

    // Memory drops back down, peaks remain recorded
    budget.recordMemorySample({
      jsHeapUsedMib: 210,
      jsHeapLimitMib: 1024,
      gpuGeometryMib: 40,
      gpuTextureMib: 50,
      timestampMs: 90_000,
    });
    expect(budget.report.memory.peakJsHeapUsedMib).toBe(430);
    expect(budget.report.memory.peakGpuTotalMib).toBe(240);
    expect(budget.report.memory.jsHeapStatus).toBe("within_budget");

    // readRuntimeJsHeapMib handles Node/happy-dom cleanly without throwing
    const probed = readRuntimeJsHeapMib();
    expect(probed.jsHeapUsedMib === null || typeof probed.jsHeapUsedMib === "number").toBe(true);
  });
});

describe("XR-06 integration with XRSessionManager & reference assembly comparison", () => {
  it("attaches to XRSessionManager with EmulatedXRSystem and labels emulator runs [확인 필요]", async () => {
    const emulatedXr = new EmulatedXRSystem({
      deviceName: "Meta Quest 3 (IWER)",
      nominalFrameRateHz: 90,
    });
    const sharedScene = new SharedSceneAdapter({ projectId: "xr06-bench-car", initialRevision: 1 });
    const sessionManager = new XRSessionManager({
      sharedScene,
      environment: {
        isSecureContext: true,
        xr: emulatedXr,
        userAgent: "Quest 3 IWER Emulator",
      },
    });
    await sessionManager.checkSupport();

    const car = getXRReferenceAssembly("four-wheel-car-s1");
    const observedReports: XRPerformanceBudgetReport[] = [];
    const budget = new XRPerformanceBudget({
      headsetModelId: "meta-quest-3",
      adaptiveQuality: { enabled: true, initialTier: "balanced" },
    });
    const unsubReport = budget.subscribe((r) => observedReports.push(r));
    const detach = budget.attachSessionManager(sessionManager, {
      getSceneMetrics: () => ({
        bodyCount: car.bodyCount,
        trailVertexCount: car.trailVertices,
        drawCallsPerEye: car.estimatedDrawCalls,
        trianglesPerEye: car.estimatedTriangles,
        spatialPanelCount: car.spatialPanelCount,
      }),
    });

    await sessionManager.enter({ mode: "immersive-vr" });
    const session = emulatedXr.lastSession!;
    // Step 15 deterministic frames at ~10.8 ms interval (within 90 Hz = 11.11 ms budget)
    for (let i = 0; i < 15; i += 1) {
      session.stepFrame(1000 + i * 10.8);
    }

    const report = budget.getReport();
    expect(report.runtimeSource).toBe("emulator");
    expect(report.needsHardwareVerification).toBe(true);
    expect(report.hardwareStatusTag).toBe(XR_PERF_UNVERIFIED_TAG);
    expect(report.honestyNoteKo).toContain(XR_PERF_UNVERIFIED_TAG);
    expect(report.timing.sampleCount).toBe(14);
    expect(report.timing.meanFrameTimeMs).toBeCloseTo(10.8, 3);
    expect(report.timing.targetFps).toBe(90);
    expect(report.complexity.bodyCount).toBe(car.bodyCount);
    expect(report.warnings.some((w) => w.code === "hardware_measurement_unverified")).toBe(true);
    expect(observedReports.length).toBeGreaterThan(10);

    await sessionManager.exit();
    await sessionManager.dispose();
    detach();
    unsubReport();
  });

  it("compares S1 4-wheel car reference assembly against headset targets with honest emulator caveat", () => {
    const car = getXRReferenceAssembly("four-wheel-car-s1");

    // Replicate A0-02b emulator baseline (mean ~17.1 ms / 58.5 fps) against Quest 3 90 Hz target
    const emulatorComparison = compareReferenceAssemblyToTarget({
      assembly: car,
      frameTimesMs: Array.from({ length: 120 }, (_, i) =>
        i === 119 ? A0_02B_EMULATOR_BASELINE.p99IntervalMs : A0_02B_EMULATOR_BASELINE.meanIntervalMs,
      ),
      headsetModelId: "meta-quest-3",
      runtimeSource: "emulator",
    });

    expect(emulatorComparison.hardwareVerified).toBe(false);
    expect(emulatorComparison.statusTag).toBe(XR_PERF_UNVERIFIED_TAG);
    expect(emulatorComparison.targetFps).toBe(90);
    expect(emulatorComparison.meetsTargetInCurrentRuntime).toBe(false);
    expect(emulatorComparison.summaryKo).toContain(XR_PERF_UNVERIFIED_TAG);
    expect(emulatorComparison.emulatorNoteKo).toContain(XR_PERF_UNVERIFIED_TAG);
    expect(emulatorComparison.recommendedTier).toBe("ultra_low");

    // Physical headset measurement meeting 90 Hz target (mean 9.4 ms)
    const nativeComparison = compareReferenceAssemblyToTarget({
      assembly: car,
      frameTimesMs: Array.from({ length: 60 }, () => 9.4),
      headsetModelId: "meta-quest-3",
      runtimeSource: "native",
    });
    expect(nativeComparison.hardwareVerified).toBe(true);
    expect(nativeComparison.statusTag).toBe("실기 측정");
    expect(nativeComparison.meetsTargetInCurrentRuntime).toBe(true);
    expect(nativeComparison.frameTimeHeadroomMs).toBeGreaterThan(1.5);
    expect(nativeComparison.summaryKo).not.toContain(XR_PERF_UNVERIFIED_TAG);

    // Unmeasured comparison returns nulls with [확인 필요]
    const emptyComparison = compareReferenceAssemblyToTarget({
      assembly: car,
      frameTimesMs: [],
      headsetModelId: "apple-vision-pro",
      runtimeSource: "none",
    });
    expect(emptyComparison.measuredFps).toBeNull();
    expect(emptyComparison.meetsTargetInCurrentRuntime).toBe(false);
    expect(emptyComparison.statusTag).toBe(XR_PERF_UNVERIFIED_TAG);
  });
});

describe("XR-06 renderer lightweighting helpers (profile apply, LOD assignment, trail pruning)", () => {
  it("applies XRRenderProfile to structural Three.js WebGLRenderer / WebXRManager adapter", () => {
    const setFramebufferScaleFactor = vi.fn();
    const setFoveation = vi.fn();
    const shadowMap = { enabled: true, needsUpdate: false };
    const renderer: XRRendererAdapterLike = {
      xr: { setFramebufferScaleFactor, setFoveation },
      shadowMap,
    };

    const appliedLow = applyXRRenderProfile(XR_RENDER_PROFILES.low, renderer);
    expect(setFramebufferScaleFactor).toHaveBeenCalledWith(0.75);
    expect(setFoveation).toHaveBeenCalledWith(0.75);
    expect(shadowMap.enabled).toBe(false);
    expect(shadowMap.needsUpdate).toBe(true);
    expect(appliedLow.shadowMapEnabled).toBe(false);
    expect(appliedLow.appliedToRenderer).toEqual({
      framebufferScale: true,
      foveation: true,
      shadowMap: true,
    });

    const appliedBalanced = applyXRRenderProfile(XR_RENDER_PROFILES.balanced, renderer);
    expect(setFramebufferScaleFactor).toHaveBeenCalledWith(0.9);
    expect(shadowMap.enabled).toBe(true);
    expect(appliedBalanced.shadowMapEnabled).toBe(true);

    // Null renderer still returns deterministic descriptor without throwing
    const appliedHeadless = applyXRRenderProfile(XR_RENDER_PROFILES.ultra_low, null);
    expect(appliedHeadless.appliedToRenderer).toEqual({
      framebufferScale: false,
      foveation: false,
      shadowMap: false,
    });
  });

  it("assigns per-part LODs, promotes grabbed focus parts, and caps overflow bodies to lod3_proxy", () => {
    const lowProfile = {
      ...XR_RENDER_PROFILES.low,
      maxRenderedBodies: 3,
    };
    const parts = [
      { id: "far-prop", distanceToViewerM: 8.5 },
      { id: "grabbed-wheel", distanceToViewerM: 0.6, interactiveFocus: true },
      { id: "chassis", distanceToViewerM: 1.5 },
      { id: "distant-debris", distanceToViewerM: 12.0 },
    ];

    const assigned = assignPartLods(parts, lowProfile);
    const byId = Object.fromEntries(assigned.map((a) => [a.id, a]));

    // Grabbed part promoted from low baseLod (lod1_medium) -> lod0_full for crisp snap alignment
    expect(byId["grabbed-wheel"]!.lod).toBe("lod0_full");
    expect(byId["chassis"]!.lod).toBe("lod1_medium");
    expect(byId["far-prop"]!.lod).toBe("lod3_proxy");
    // 4th part exceeds maxRenderedBodies = 3 -> forced proxy with shadows off
    expect(byId["distant-debris"]!.lod).toBe("lod3_proxy");
    expect(byId["distant-debris"]!.castShadow).toBe(false);
    expect(byId["distant-debris"]!.receiveShadow).toBe(false);

    // Under balanced profile (hard_single shadows), near parts cast & receive shadows
    const balancedAssigned = assignPartLods(
      [
        { id: "near-part", distanceToViewerM: 0.8 },
        { id: "far-part", distanceToViewerM: 12.0 },
      ],
      XR_RENDER_PROFILES.balanced,
    );
    expect(balancedAssigned[0]!.castShadow).toBe(true);
    expect(balancedAssigned[0]!.receiveShadow).toBe(true);
    expect(balancedAssigned[1]!.lod).toBe("lod3_proxy");
    expect(balancedAssigned[1]!.castShadow).toBe(false);
  });

  it("prunes trajectory trail points uniformly to budget while preserving endpoints and immutability", () => {
    const raw = Array.from({ length: 100 }, (_, i) => ({ tick: i, x: i * 0.1 }));
    const pruned = pruneTrailPointsToBudget(raw, 10);
    expect(pruned).toHaveLength(10);
    expect(pruned[0]).toBe(raw[0]);
    expect(pruned[pruned.length - 1]).toBe(raw[raw.length - 1]);
    expect(raw).toHaveLength(100);

    expect(pruneTrailPointsToBudget(raw, 200)).toBe(raw);
    expect(pruneTrailPointsToBudget(raw, 1)).toEqual([raw[99]]);
    expect(pruneTrailPointsToBudget(raw, 0)).toEqual([]);
  });
});

describe("XR-06 source hygiene (no hardcoded gravity/density literals, no TODO/stub markers)", () => {
  it("contains zero hardcoded gravity or liquid density literals and zero TODO/FIXME stubs", () => {
    const files = ["contract.ts", "presets.ts", "budget.ts", "lightweighting.ts", "index.ts"];
    for (const file of files) {
      const source = readFileSync(resolve(SRC_DIR, file), "utf-8");
      expect(source).not.toMatch(/\b(9\.81|9\.80665|3\.72|3\.71|1\.62|998\.2|1025|1026)\b/);
      expect(source).not.toMatch(/\b(TODO|FIXME|HACK)\b/);
    }
  });
});
