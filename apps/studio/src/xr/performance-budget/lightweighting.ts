import type {
  XRLodLevel,
  XRRenderProfile,
  XRShadowMode,
} from "./contract.ts";
import { resolvePartLodForDistance } from "./presets.ts";

/**
 * Renderer-Agnostic XR Lightweighting Helpers (`XR-06`, Issue #221).
 *
 * Bridges `XRRenderProfile` (`high` | `balanced` | `low` | `ultra_low`) to:
 * - Three.js / WebGLRenderer / `@pmndrs/xr` via a structural `XRRendererAdapterLike` interface
 *   (no direct browser GPU coupling so headless Node/Vitest runs deterministically).
 * - Per-part distance-based LOD assignment (`assignPartLods`).
 * - Trajectory trail vertex pruning (`pruneTrailPointsToBudget`) so trails never exceed active
 *   tier caps while always preserving start and latest endpoint vertices.
 */

/** Minimal structural subset of Three.js `WebGLRenderer` + `WebXRManager` for XR lightweighting. */
export interface XRRendererAdapterLike {
  readonly xr?: {
    setFramebufferScaleFactor?(factor: number): void;
    setFoveation?(level: number): void;
  };
  readonly shadowMap?: {
    enabled: boolean;
    needsUpdate?: boolean;
  };
  setPixelRatio?(ratio: number): void;
}

/** Applied renderer lightweighting result returned by `applyXRRenderProfile`. */
export interface XRAppliedLightweightingState {
  readonly tier: XRRenderProfile["tier"];
  readonly framebufferScaleFactor: number;
  readonly foveationLevel: number;
  readonly shadowMode: XRShadowMode;
  readonly shadowMapEnabled: boolean;
  readonly shadowMapSizePx: number;
  readonly maxShadowCastingLights: number;
  readonly antialiasSamples: number;
  readonly baseLod: XRLodLevel;
  readonly secondaryEffectsEnabled: boolean;
  readonly instancingRequired: boolean;
  readonly appliedToRenderer: {
    readonly framebufferScale: boolean;
    readonly foveation: boolean;
    readonly shadowMap: boolean;
  };
}

/**
 * Apply an `XRRenderProfile` (shadows, framebuffer resolution scale, fixed foveated rendering,
 * LOD baseline) onto a structural renderer adapter without requiring Three.js imports.
 */
export function applyXRRenderProfile(
  profile: XRRenderProfile,
  renderer?: XRRendererAdapterLike | null,
): XRAppliedLightweightingState {
  const shadowMapEnabled =
    profile.shadowMode === "hard_single" || profile.shadowMode === "pcf_soft";

  let framebufferScale = false;
  let foveation = false;
  let shadowMap = false;

  if (renderer?.xr?.setFramebufferScaleFactor) {
    renderer.xr.setFramebufferScaleFactor(profile.framebufferScaleFactor);
    framebufferScale = true;
  }
  if (renderer?.xr?.setFoveation) {
    renderer.xr.setFoveation(profile.foveationLevel);
    foveation = true;
  }
  if (renderer?.shadowMap) {
    renderer.shadowMap.enabled = shadowMapEnabled;
    if ("needsUpdate" in renderer.shadowMap) {
      renderer.shadowMap.needsUpdate = true;
    }
    shadowMap = true;
  }

  return Object.freeze({
    tier: profile.tier,
    framebufferScaleFactor: profile.framebufferScaleFactor,
    foveationLevel: profile.foveationLevel,
    shadowMode: profile.shadowMode,
    shadowMapEnabled,
    shadowMapSizePx: profile.shadowMapSizePx,
    maxShadowCastingLights: profile.maxShadowCastingLights,
    antialiasSamples: profile.antialiasSamples,
    baseLod: profile.baseLod,
    secondaryEffectsEnabled: profile.secondaryEffectsEnabled,
    instancingRequired: profile.instancingRequired,
    appliedToRenderer: Object.freeze({
      framebufferScale,
      foveation,
      shadowMap,
    }),
  });
}

export interface XRPartDistanceInput {
  readonly id: string;
  readonly distanceToViewerM: number;
  /** Optional priority flag (e.g. currently grabbed/selected part keeps finer LOD). */
  readonly interactiveFocus?: boolean;
}

export interface XRPartLodAssignment {
  readonly id: string;
  readonly distanceToViewerM: number;
  readonly lod: XRLodLevel;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
}

/**
 * Assign per-part LOD and shadow flags for an XR assembly based on viewer distance and active
 * `XRRenderProfile`.
 *
 * Interactive focus parts (currently grabbed or selected by hand/controller) are promoted by up to
 * one LOD step when within arm's reach so snapping and alignment stay visually sharp even under
 * aggressive lightweighting. Parts beyond the active tier's `maxRenderedBodies` closest bodies are
 * forced to `lod3_proxy` with shadows disabled.
 */
export function assignPartLods(
  parts: readonly XRPartDistanceInput[],
  profile: XRRenderProfile,
): readonly XRPartLodAssignment[] {
  const indexed = parts.map((part, order) => ({
    part,
    order,
    distance:
      Number.isFinite(part.distanceToViewerM) && part.distanceToViewerM >= 0
        ? part.distanceToViewerM
        : 0,
  }));

  const sortedByPriority = [...indexed].sort((a, b) => {
    if (Boolean(a.part.interactiveFocus) !== Boolean(b.part.interactiveFocus)) {
      return a.part.interactiveFocus ? -1 : 1;
    }
    return a.distance - b.distance;
  });

  const withinBodyCap = new Set<number>();
  for (let i = 0; i < Math.min(sortedByPriority.length, profile.maxRenderedBodies); i += 1) {
    withinBodyCap.add(sortedByPriority[i]!.order);
  }

  const shadowMapActive =
    profile.shadowMode === "hard_single" || profile.shadowMode === "pcf_soft";

  return indexed.map(({ part, order, distance }) => {
    if (!withinBodyCap.has(order)) {
      return Object.freeze({
        id: part.id,
        distanceToViewerM: distance,
        lod: "lod3_proxy" as const,
        castShadow: false,
        receiveShadow: false,
      });
    }

    let lod = resolvePartLodForDistance(distance, profile);
    if (part.interactiveFocus && distance <= profile.lodDistancesM[0]) {
      lod = promoteLodOneStep(lod);
    }

    const castShadow = shadowMapActive && (lod === "lod0_full" || lod === "lod1_medium");
    const receiveShadow = shadowMapActive && lod !== "lod3_proxy";

    return Object.freeze({
      id: part.id,
      distanceToViewerM: distance,
      lod,
      castShadow,
      receiveShadow,
    });
  });
}

function promoteLodOneStep(lod: XRLodLevel): XRLodLevel {
  switch (lod) {
    case "lod3_proxy":
      return "lod2_simplified";
    case "lod2_simplified":
      return "lod1_medium";
    case "lod1_medium":
    case "lod0_full":
      return "lod0_full";
  }
}

/**
 * Uniformly decimate a trajectory trail point array so it stays within `maxPoints` while strictly
 * preserving both the first and last points (visual replay lightweighting only; never mutates
 * underlying physics trajectories — V4).
 */
export function pruneTrailPointsToBudget<T>(
  points: readonly T[],
  maxPoints: number,
): readonly T[] {
  const limit = Math.max(0, Math.floor(maxPoints));
  if (limit === 0) return [];
  if (points.length <= limit) return points;
  if (limit === 1) return [points[points.length - 1]!];

  const result: T[] = [];
  const lastIndex = points.length - 1;
  for (let i = 0; i < limit; i += 1) {
    const srcIndex = Math.round((i * lastIndex) / (limit - 1));
    result.push(points[srcIndex]!);
  }
  return result;
}
