import { TIMELINE_MS_PER_SECOND } from "../../timeline/contract.ts";
import type { XRHeadsetModelId } from "../verification/contract.ts";
import {
  XR_PERF_DEFAULT_PROVENANCE,
  XR_PERF_ESTIMATE_PROVENANCE,
  XR_PERF_UNVERIFIED_TAG,
  type XRAdaptiveQualityConfig,
  type XRComplexityLimits,
  type XRHeadsetRefreshTarget,
  type XRLodLevel,
  type XRMemoryLimits,
  type XRPerfProvenance,
  type XRQualityTier,
  type XRReferenceAssemblySpec,
  type XRRenderProfile,
} from "./contract.ts";

/**
 * XR Performance Budget Presets, Headset Refresh Targets & Reference Assemblies (`XR-06`, Issue #221).
 *
 * All headset candidates mirror `docs/decisions/headset.md` (A0-07). Because physical hardware is
 * not yet acquired, every headset target carries `hardwareVerified: false` and
 * `statusTag: "[확인 필요]"` until real-device measurements are recorded in XR-07a.
 *
 * V5 Clean Provenance:
 * Every refresh rate, resolution scale, shadow size, LOD distance, complexity limit, and memory
 * threshold is explicitly attributed (`cite` / `default` / `estimate`).
 */

export const XR_PERF_MS_PER_SECOND = TIMELINE_MS_PER_SECOND;

function makeTarget(params: {
  readonly modelId: XRHeadsetModelId;
  readonly displayName: string;
  readonly supportedRefreshRatesHz: readonly number[];
  readonly recommendedTargetHz: number;
  readonly provenance: XRPerfProvenance;
}): XRHeadsetRefreshTarget {
  return Object.freeze({
    modelId: params.modelId,
    displayName: params.displayName,
    supportedRefreshRatesHz: Object.freeze([...params.supportedRefreshRatesHz]),
    recommendedTargetHz: params.recommendedTargetHz,
    frameBudgetMs: XR_PERF_MS_PER_SECOND / params.recommendedTargetHz,
    hardwareVerified: false,
    statusTag: XR_PERF_UNVERIFIED_TAG,
    provenance: params.provenance,
  });
}

/**
 * Headset refresh-rate targets aligned with `docs/decisions/headset.md` (A0-07).
 *
 * - Meta Quest 3 / 3S: 72 / 80 / 90 / 120 Hz display modes; 90 Hz default assembly target
 *   (11.11 ms budget) matching Meta Horizon OS WebXR ergonomics recommendation, with 72 Hz
 *   fallback budget when complex scenes demand headroom.
 * - Meta Quest Pro: 72 / 90 Hz display modes; 90 Hz target.
 * - Apple Vision Pro: 90 Hz standard visionOS WebXR target (96 Hz cinema).
 * - Android XR / other: 90 Hz estimated default pending device selection (`[확인 필요]`).
 */
export const XR_HEADSET_REFRESH_TARGETS: Readonly<Record<XRHeadsetModelId, XRHeadsetRefreshTarget>> =
  Object.freeze({
    "meta-quest-3": makeTarget({
      modelId: "meta-quest-3",
      displayName: "Meta Quest 3",
      supportedRefreshRatesHz: [72, 80, 90, 120],
      recommendedTargetHz: 90,
      provenance: Object.freeze({
        badge: "cite",
        source: Object.freeze({
          ref: "Meta Quest 3 Display & WebXR Refresh Rate Specification (72/80/90/120 Hz; docs/decisions/headset.md A0-07)",
          url: "https://developers.meta.com/horizon/documentation/web/webxr-hands",
        }),
      }),
    }),
    "meta-quest-3s": makeTarget({
      modelId: "meta-quest-3s",
      displayName: "Meta Quest 3S",
      supportedRefreshRatesHz: [72, 80, 90, 120],
      recommendedTargetHz: 90,
      provenance: Object.freeze({
        badge: "cite",
        source: Object.freeze({
          ref: "Meta Quest 3S Display & WebXR Refresh Rate Specification (72/80/90/120 Hz; docs/decisions/headset.md A0-07)",
          url: "https://developers.meta.com/horizon/documentation/web/webxr-hands",
        }),
      }),
    }),
    "meta-quest-pro": makeTarget({
      modelId: "meta-quest-pro",
      displayName: "Meta Quest Pro",
      supportedRefreshRatesHz: [72, 90],
      recommendedTargetHz: 90,
      provenance: Object.freeze({
        badge: "cite",
        source: Object.freeze({
          ref: "Meta Quest Pro Display Refresh Rate Specification (72/90 Hz; docs/process/xr-hardware-verification.md)",
          url: "https://developers.meta.com/horizon/documentation/web/webxr-hands",
        }),
      }),
    }),
    "apple-vision-pro": makeTarget({
      modelId: "apple-vision-pro",
      displayName: "Apple Vision Pro",
      supportedRefreshRatesHz: [90, 96],
      recommendedTargetHz: 90,
      provenance: Object.freeze({
        badge: "cite",
        source: Object.freeze({
          ref: "Apple Vision Pro visionOS WebXR Display Refresh Rate (90 Hz / 96 Hz; docs/decisions/headset.md A0-07)",
          url: "https://developer.apple.com/videos/play/wwdc2024/10066",
        }),
      }),
    }),
    "android-xr": makeTarget({
      modelId: "android-xr",
      displayName: "Android XR",
      supportedRefreshRatesHz: [72, 90],
      recommendedTargetHz: 90,
      provenance: XR_PERF_ESTIMATE_PROVENANCE,
    }),
    other: makeTarget({
      modelId: "other",
      displayName: "기타 WebXR 헤드셋",
      supportedRefreshRatesHz: [72, 90],
      recommendedTargetHz: 72,
      provenance: XR_PERF_DEFAULT_PROVENANCE,
    }),
  });

/**
 * Look up a headset refresh target, optionally overriding `recommendedTargetHz` with an active
 * `XRSession.frameRate` reading (e.g. 120 Hz reported by IWER Quest 3 profile or 72 Hz on device).
 */
export function resolveHeadsetRefreshTarget(
  modelId: XRHeadsetModelId = "meta-quest-3",
  sessionFrameRateHz?: number | null,
  hardwareVerified = false,
): XRHeadsetRefreshTarget {
  const base = XR_HEADSET_REFRESH_TARGETS[modelId] ?? XR_HEADSET_REFRESH_TARGETS["meta-quest-3"];
  const hasOverride =
    sessionFrameRateHz !== undefined &&
    sessionFrameRateHz !== null &&
    Number.isFinite(sessionFrameRateHz) &&
    sessionFrameRateHz > 0;

  const targetHz = hasOverride ? sessionFrameRateHz : base.recommendedTargetHz;
  const provenance: XRPerfProvenance = hasOverride
    ? Object.freeze({
        badge: "cite",
        source: Object.freeze({
          ref: `webxr:session.frameRate (${base.displayName})`,
          locator: "활성 WebXR 세션 공칭 주사율",
        }),
      })
    : base.provenance;

  return Object.freeze({
    ...base,
    recommendedTargetHz: targetHz,
    frameBudgetMs: XR_PERF_MS_PER_SECOND / targetHz,
    hardwareVerified,
    statusTag: hardwareVerified ? "실기 측정" : XR_PERF_UNVERIFIED_TAG,
    provenance,
  });
}

/**
 * Canonical XR render profiles for shadows, resolution scaling, foveation, and LOD (`XR-06` DoD #2).
 *
 * Designed specifically for standalone mobile XR GPUs (Snapdragon XR2 Gen 2 class on Quest 3)
 * and WebXR stereo eye buffers:
 * - `high`: native resolution (`1.0x`), single 1024 px PCF soft shadow map, 4x MSAA, LOD0 base.
 * - `balanced` (recommended default): `0.90x` framebuffer scale, medium foveation (`0.5`),
 *   single 512 px hard shadow map, 2x MSAA, LOD0 near / LOD1 mid.
 * - `low`: `0.75x` framebuffer scale, strong foveation (`0.75`), cheap contact blob shadows only
 *   (no shadow-map render pass), 2x MSAA, LOD1 base, secondary debris effects off.
 * - `ultra_low`: `0.65x` framebuffer scale, maximum foveation (`1.0`), shadows off, 0x MSAA,
 *   LOD2 simplified meshes, strict trail/body caps to keep assembly interaction responsive.
 */
export const XR_RENDER_PROFILES: Readonly<Record<XRQualityTier, XRRenderProfile>> = Object.freeze({
  high: Object.freeze({
    tier: "high",
    labelKo: "높음 (고화질 XR)",
    framebufferScaleFactor: 1.0,
    foveationLevel: 0.25,
    shadowMode: "pcf_soft",
    shadowMapSizePx: 1024,
    maxShadowCastingLights: 1,
    antialiasSamples: 4,
    baseLod: "lod0_full",
    lodDistancesM: Object.freeze([2.5, 6.0, 14.0] as const),
    maxRenderedBodies: 96,
    maxSnapGhostOverlays: 8,
    maxTrailVertices: 4000,
    maxTrailPointsPerBody: 240,
    secondaryEffectsEnabled: true,
    instancingRequired: true,
    provenance: XR_PERF_DEFAULT_PROVENANCE,
  }),
  balanced: Object.freeze({
    tier: "balanced",
    labelKo: "균형 (XR 기본 권장)",
    framebufferScaleFactor: 0.9,
    foveationLevel: 0.5,
    shadowMode: "hard_single",
    shadowMapSizePx: 512,
    maxShadowCastingLights: 1,
    antialiasSamples: 2,
    baseLod: "lod0_full",
    lodDistancesM: Object.freeze([1.8, 4.5, 10.0] as const),
    maxRenderedBodies: 64,
    maxSnapGhostOverlays: 6,
    maxTrailVertices: 2400,
    maxTrailPointsPerBody: 160,
    secondaryEffectsEnabled: true,
    instancingRequired: true,
    provenance: XR_PERF_DEFAULT_PROVENANCE,
  }),
  low: Object.freeze({
    tier: "low",
    labelKo: "경량 (프레임 보호)",
    framebufferScaleFactor: 0.75,
    foveationLevel: 0.75,
    shadowMode: "blob",
    shadowMapSizePx: 0,
    maxShadowCastingLights: 0,
    antialiasSamples: 2,
    baseLod: "lod1_medium",
    lodDistancesM: Object.freeze([1.0, 3.0, 7.0] as const),
    maxRenderedBodies: 48,
    maxSnapGhostOverlays: 4,
    maxTrailVertices: 1200,
    maxTrailPointsPerBody: 80,
    secondaryEffectsEnabled: false,
    instancingRequired: true,
    provenance: XR_PERF_DEFAULT_PROVENANCE,
  }),
  ultra_low: Object.freeze({
    tier: "ultra_low",
    labelKo: "초경량 (최소 부하)",
    framebufferScaleFactor: 0.65,
    foveationLevel: 1.0,
    shadowMode: "off",
    shadowMapSizePx: 0,
    maxShadowCastingLights: 0,
    antialiasSamples: 0,
    baseLod: "lod2_simplified",
    lodDistancesM: Object.freeze([0.6, 2.0, 5.0] as const),
    maxRenderedBodies: 32,
    maxSnapGhostOverlays: 2,
    maxTrailVertices: 600,
    maxTrailPointsPerBody: 40,
    secondaryEffectsEnabled: false,
    instancingRequired: true,
    provenance: XR_PERF_DEFAULT_PROVENANCE,
  }),
});

/** Default scene complexity caps for XR assembly & run viewing (aligned with XR-05 / Quest 3 stereo budget). */
export const DEFAULT_XR_COMPLEXITY_LIMITS: XRComplexityLimits = Object.freeze({
  maxBodies: 64,
  maxTrailVertices: 4000,
  maxTrailPointsPerBody: 240,
  maxDrawCallsPerEye: 120,
  maxTrianglesPerEye: 150_000,
  maxSpatialPanels: 3,
  provenance: XR_PERF_ESTIMATE_PROVENANCE,
});

/** Default memory limits [MiB] for standalone XR browser tabs (Quest Browser / WebXR memory envelope). */
export const DEFAULT_XR_MEMORY_LIMITS: XRMemoryLimits = Object.freeze({
  jsHeapWarningMib: 384,
  jsHeapCriticalMib: 512,
  gpuResourceWarningMib: 192,
  gpuResourceCriticalMib: 256,
  provenance: XR_PERF_ESTIMATE_PROVENANCE,
});

/** Default hysteresis parameters for adaptive quality downgrading and recovery. */
export const DEFAULT_XR_ADAPTIVE_QUALITY_CONFIG: XRAdaptiveQualityConfig = Object.freeze({
  enabled: true,
  initialTier: "balanced",
  minTier: "ultra_low",
  maxTier: "high",
  downgradeUtilizationRatio: 1.05,
  downgradeConsecutiveFrames: 6,
  upgradeUtilizationRatio: 0.72,
  upgradeConsecutiveFrames: 45,
  transitionCooldownFrames: 15,
  provenance: XR_PERF_DEFAULT_PROVENANCE,
});

/**
 * Canonical S1 reference assemblies used for XR-06 frame-rate budgeting and comparison.
 *
 * - `four-wheel-car-s1`: primary S1 XR assembly benchmark (chassis + 4 wheels + 4 axle joints +
 *   motor/battery/bumper + snap points + wrist palette + inspector summary), directly aligned
 *   with XR-07a's 4-wheel car assembly milestone.
 * - `multi-joint-crane-s1`: medium complexity articulated assembly (24 parts, 18 bodies).
 * - `heavy-workbench-stress`: stress assembly near S1 XR body cap (64 bodies + active trails).
 */
export const XR_REFERENCE_ASSEMBLIES: readonly XRReferenceAssemblySpec[] = Object.freeze([
  Object.freeze({
    id: "four-wheel-car-s1",
    nameKo: "기준 조립체 — S1 4륜차 (XR-07a 통합 시연 기준)",
    descriptionKo:
      "차체 프레임, 바퀴 4개, 축·모터·배터리·범퍼 등 12개 부품과 스냅 결합 8개, 손목 팔레트·인스펙터 요약 패널이 동시에 활성화된 S1 기준 조립체",
    partCount: 12,
    bodyCount: 8,
    jointCount: 7,
    estimatedTriangles: 18_400,
    estimatedDrawCalls: 28,
    activeSnapPoints: 16,
    trailVertices: 480,
    spatialPanelCount: 2,
    provenance: XR_PERF_ESTIMATE_PROVENANCE,
  }),
  Object.freeze({
    id: "multi-joint-crane-s1",
    nameKo: "중규모 조립체 — 다관절 크레인 (24부품)",
    descriptionKo:
      "지지대·붐·링크·윈치·추 등 24개 부품, 18개 강체, 17개 관절과 궤적 선이 활성화된 중규모 조립체",
    partCount: 24,
    bodyCount: 18,
    jointCount: 17,
    estimatedTriangles: 46_000,
    estimatedDrawCalls: 54,
    activeSnapPoints: 32,
    trailVertices: 1440,
    spatialPanelCount: 3,
    provenance: XR_PERF_ESTIMATE_PROVENANCE,
  }),
  Object.freeze({
    id: "heavy-workbench-stress",
    nameKo: "고부하 기준 — 64강체 작업대 스트레스 조립체",
    descriptionKo:
      "XR-05/06 권장 강체 상한(64개)과 궤적 정점(3,200개), 스냅 후보·패널 3개가 동시에 활성화된 스트레스 기준 장면",
    partCount: 64,
    bodyCount: 64,
    jointCount: 48,
    estimatedTriangles: 128_000,
    estimatedDrawCalls: 112,
    activeSnapPoints: 64,
    trailVertices: 3200,
    spatialPanelCount: 3,
    provenance: XR_PERF_ESTIMATE_PROVENANCE,
  }),
]);

export function getXRReferenceAssembly(id: string): XRReferenceAssemblySpec {
  const found = XR_REFERENCE_ASSEMBLIES.find((item) => item.id === id);
  if (!found) {
    throw new Error(`Unknown XR reference assembly: "${id}"`);
  }
  return found;
}

/**
 * Resolve the effective LOD level for an assembly part given its distance from the viewer [m]
 * and the active `XRRenderProfile`.
 */
export function resolvePartLodForDistance(
  distanceM: number,
  profile: XRRenderProfile,
): XRLodLevel {
  const d = Number.isFinite(distanceM) && distanceM >= 0 ? distanceM : 0;
  const [d1, d2, d3] = profile.lodDistancesM;
  const baseRank = lodRank(profile.baseLod);
  let distanceRank = 0;
  if (d >= d3) {
    distanceRank = 3;
  } else if (d >= d2) {
    distanceRank = 2;
  } else if (d >= d1) {
    distanceRank = 1;
  }
  const effectiveRank = Math.min(3, Math.max(baseRank, distanceRank));
  return rankToLod(effectiveRank);
}

function lodRank(level: XRLodLevel): number {
  switch (level) {
    case "lod0_full":
      return 0;
    case "lod1_medium":
      return 1;
    case "lod2_simplified":
      return 2;
    case "lod3_proxy":
      return 3;
  }
}

function rankToLod(rank: number): XRLodLevel {
  if (rank <= 0) return "lod0_full";
  if (rank === 1) return "lod1_medium";
  if (rank === 2) return "lod2_simplified";
  return "lod3_proxy";
}

/**
 * Recorded A0-02b headless Chromium + IWER emulator baseline (`spikes/webxr/results/a0-02b-xr.json`).
 * Explicitly NOT a physical headset measurement (`runtimeSource: "emulator"`, `[확인 필요]`).
 */
export const A0_02B_EMULATOR_BASELINE = Object.freeze({
  sourceRef: "spikes/webxr/results/a0-02b-xr.json",
  deviceProfile: "Meta Quest 3 (IWER 2.8.0)",
  browser: "Chromium Headless Shell 158.0.8127.18 (software render, 640x360 mono)",
  frames: 120,
  meanIntervalMs: 17.1,
  fps: 58.48,
  p50IntervalMs: 16.7,
  p99IntervalMs: 29.8,
  maxIntervalMs: 31.0,
  emulatedNominalFrameRateHz: 120,
  hardwareVerified: false as const,
  statusTag: XR_PERF_UNVERIFIED_TAG,
  honestyNoteKo:
    "헤드리스 Chromium 소프트웨어 렌더 + IWER 에뮬레이터 측정값(60 Hz vsync 상한). 실기 헤드셋 프레임률의 증거가 아닙니다 [확인 필요]",
  provenance: Object.freeze({
    badge: "cite" as const,
    source: Object.freeze({
      ref: "spikes/webxr/results/a0-02b-xr.json (A0-02b WebXR spike headless emulator baseline)",
      locator: "result.headless_frame_pacing",
    }),
  }),
});
