/**
 * Pure trajectory metric extraction, synchronized playback interpolation (F4),
 * and cross-planet trajectory & verdict delta computation for W-04b.
 *
 * Rules enforced:
 * - F2: Time is strictly simulation time (`sim_time_s`, ticks), never wall-clock time.
 * - F4: Client never alters or extrapolates trajectories — interpolation occurs strictly
 *   between two received consecutive frames, clamping to the final frame when `simTimeS`
 *   exceeds a planet's recorded end time.
 * - V1: Preview runs NEVER surface `p_success`, confidence intervals, or L2 verdict codes.
 * - H1/H2/H5: Verdict `p_success` deltas are withheld (`null`, `deltaPSuccessWithheldByPlatform: true`)
 *   whenever a planet's recorded `PlatformTag` differs from the baseline planet's `PlatformTag`.
 */

import type {
  BodyPose,
  Frame,
  FrameEvent,
  PlatformTag,
  Quaternion,
  RunEnded,
  RunStarted,
} from "@kinetra/schemas";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import { platformTagsEqual } from "../wasm-preview/compare.ts";
import {
  COMPARE_PLANETS,
  formatPlatformFingerprint,
  type PlanetCompareMode,
  type PlanetDeltaRow,
  type PlanetRunSlot,
  type PlanetTrajectoryMetrics,
  type SynchronizedPlanetPoseView,
} from "./contract.ts";

/** Linear interpolation between two scalars. */
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Shortest-arc normalized linear interpolation (nlerp) between two `{x, y, z, w}` quaternions.
 * Used strictly between two consecutive received frames (F4).
 */
function slerpQuat(a: Quaternion, b: Quaternion, t: number): Quaternion {
  let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  let bx = b.x;
  let by = b.y;
  let bz = b.z;
  let bw = b.w;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }

  let x: number;
  let y: number;
  let z: number;
  let w: number;

  if (dot > 0.9995) {
    x = lerp(a.x, bx, t);
    y = lerp(a.y, by, t);
    z = lerp(a.z, bz, t);
    w = lerp(a.w, bw, t);
  } else {
    const theta0 = Math.acos(Math.min(1, Math.max(-1, dot)));
    const sinTheta0 = Math.sin(theta0);
    const theta = theta0 * t;
    const s0 = Math.sin(theta0 - theta) / sinTheta0;
    const s1 = Math.sin(theta) / sinTheta0;
    x = s0 * a.x + s1 * bx;
    y = s0 * a.y + s1 * by;
    z = s0 * a.z + s1 * bz;
    w = s0 * a.w + s1 * bw;
  }

  const len = Math.hypot(x, y, z, w);
  if (!Number.isFinite(len) || len <= 1e-12) {
    return { x: a.x, y: a.y, z: a.z, w: a.w };
  }
  return { x: x / len, y: y / len, z: z / len, w: w / len };
}

function findBodyPose(frame: Frame, bodyId: string): BodyPose | undefined {
  for (const p of frame.poses) {
    if (p.body === bodyId) return p;
  }
  return undefined;
}

/**
 * Extract kinematic & event summary metrics from one planet's completed/stopped/failed frame stream.
 */
export function computePlanetTrajectoryMetrics(params: {
  readonly planet: PlanetId;
  readonly started: RunStarted;
  readonly frames: readonly Frame[];
  readonly ended: RunEnded;
  readonly trackedBodyId?: string | null;
}): PlanetTrajectoryMetrics {
  const { planet, started, frames, ended } = params;
  const resolvedBodyId =
    params.trackedBodyId && started.bodies.some((b) => b.id === params.trackedBodyId)
      ? params.trackedBodyId
      : (started.bodies[0]?.id ?? frames[0]?.poses[0]?.body ?? null);

  let contactCount = 0;
  let breakCount = 0;
  let separationCount = 0;
  let conditionMetCount = 0;
  let firstBreakTick: number | null = null;

  let startPos: { readonly x: number; readonly y: number; readonly z: number } | null = null;
  let prevPos: { readonly x: number; readonly y: number; readonly z: number } | null = null;
  let prevTime: number | null = null;
  let finalPos: { readonly x: number; readonly y: number; readonly z: number } | null = null;
  let maxHeightM: number | null = null;
  let pathLengthM = 0;
  let peakSpeedMps = 0;
  let hasPoseSamples = false;
  let hasSpeedSamples = false;

  for (const frame of frames) {
    for (const ev of frame.events ?? []) {
      switch (ev.kind) {
        case "contact":
          if (ev.phase === "begin") contactCount += 1;
          break;
        case "break":
          breakCount += 1;
          if (firstBreakTick === null || ev.tick < firstBreakTick) {
            firstBreakTick = ev.tick;
          }
          break;
        case "separation":
          separationCount += 1;
          break;
        case "condition_met":
          conditionMetCount += 1;
          break;
        default:
          break;
      }
    }

    if (resolvedBodyId) {
      const pose = findBodyPose(frame, resolvedBodyId);
      if (pose) {
        const pos = pose.position;
        if (
          Number.isFinite(pos.x) &&
          Number.isFinite(pos.y) &&
          Number.isFinite(pos.z)
        ) {
          hasPoseSamples = true;
          if (startPos === null) {
            startPos = { x: pos.x, y: pos.y, z: pos.z };
          }
          if (maxHeightM === null || pos.z > maxHeightM) {
            maxHeightM = pos.z;
          }
          if (prevPos !== null) {
            const stepDist = Math.hypot(
              pos.x - prevPos.x,
              pos.y - prevPos.y,
              pos.z - prevPos.z,
            );
            pathLengthM += stepDist;
            if (prevTime !== null && frame.sim_time_s > prevTime) {
              const dt = frame.sim_time_s - prevTime;
              const speed = stepDist / dt;
              if (Number.isFinite(speed) && speed >= peakSpeedMps) {
                peakSpeedMps = speed;
                hasSpeedSamples = true;
              }
            }
          }
          prevPos = { x: pos.x, y: pos.y, z: pos.z };
          prevTime = frame.sim_time_s;
          finalPos = prevPos;
        }
      }
    }
  }

  const lastFrame = frames[frames.length - 1];
  const durationS =
    lastFrame !== undefined
      ? lastFrame.sim_time_s
      : ended.last_tick * started.timestep_s;

  const horizontalDistanceM =
    startPos !== null && finalPos !== null
      ? Math.hypot(finalPos.x - startPos.x, finalPos.y - startPos.y)
      : null;

  const totalDisplacementM =
    startPos !== null && finalPos !== null
      ? Math.hypot(
          finalPos.x - startPos.x,
          finalPos.y - startPos.y,
          finalPos.z - startPos.z,
        )
      : null;

  const heightGainM =
    startPos !== null && maxHeightM !== null ? maxHeightM - startPos.z : null;

  const trajectoryEvidence =
    ended.end.reason === "failed" ? null : ended.end.trajectory;

  return {
    planet,
    trackedBodyId: resolvedBodyId,
    frameCount: frames.length,
    lastTick: ended.last_tick,
    durationS,
    timestepS: started.timestep_s,
    endReason: ended.end.reason,
    trajectoryEvidence,
    startPositionM: startPos,
    finalPositionM: finalPos,
    horizontalDistanceM,
    totalDisplacementM,
    maxHeightM,
    heightGainM,
    pathLengthM: hasPoseSamples ? pathLengthM : null,
    peakSpeedMps: hasSpeedSamples ? peakSpeedMps : hasPoseSamples ? 0 : null,
    contactCount,
    breakCount,
    separationCount,
    conditionMetCount,
    firstBreakTick,
  };
}

/**
 * Resolve one planet's interpolated body poses at shared simulation time `simTimeS`.
 *
 * Enforces F4: interpolation occurs strictly between consecutive received frames;
 * timestamps before the first frame clamp to frame 0 and timestamps past the last
 * frame clamp to the final frame without extrapolating.
 */
export function samplePlanetPoseAtTime(
  planet: PlanetId,
  frames: readonly Frame[],
  simTimeS: number,
): SynchronizedPlanetPoseView {
  if (frames.length === 0) {
    return {
      planet,
      simTimeS,
      clampedTimeS: 0,
      tick: null,
      poses: [],
      activeEvents: [],
      reachedEnd: false,
    };
  }

  const first = frames[0]!;
  const last = frames[frames.length - 1]!;
  const safeTime = Number.isFinite(simTimeS) ? simTimeS : 0;

  if (safeTime <= first.sim_time_s || frames.length === 1) {
    return {
      planet,
      simTimeS: safeTime,
      clampedTimeS: first.sim_time_s,
      tick: first.tick,
      poses: first.poses,
      activeEvents: first.events ?? [],
      reachedEnd: safeTime >= last.sim_time_s,
    };
  }

  if (safeTime >= last.sim_time_s) {
    return {
      planet,
      simTimeS: safeTime,
      clampedTimeS: last.sim_time_s,
      tick: last.tick,
      poses: last.poses,
      activeEvents: last.events ?? [],
      reachedEnd: true,
    };
  }

  // Binary search for the bracketing interval `[frames[lo], frames[lo + 1]]`.
  let lo = 0;
  let hi = frames.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid]!.sim_time_s <= safeTime) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const f0 = frames[lo]!;
  const f1 = frames[lo + 1]!;
  const span = f1.sim_time_s - f0.sim_time_s;
  const alpha = span > 1e-12 ? Math.max(0, Math.min(1, (safeTime - f0.sim_time_s) / span)) : 0;

  const f1ByBody = new Map<string, BodyPose>();
  for (const pose of f1.poses) {
    f1ByBody.set(pose.body, pose);
  }

  const poses: BodyPose[] = f0.poses.map((p0) => {
    const p1 = f1ByBody.get(p0.body);
    if (!p1) return p0;
    return {
      body: p0.body,
      position: {
        x: lerp(p0.position.x, p1.position.x, alpha),
        y: lerp(p0.position.y, p1.position.y, alpha),
        z: lerp(p0.position.z, p1.position.z, alpha),
      },
      orientation: slerpQuat(p0.orientation, p1.orientation, alpha),
    };
  });

  const nearestFrame = alpha < 0.5 ? f0 : f1;
  const activeEvents: readonly FrameEvent[] = nearestFrame.events ?? [];

  return {
    planet,
    simTimeS: safeTime,
    clampedTimeS: safeTime,
    tick: nearestFrame.tick,
    poses,
    activeEvents,
    reachedEnd: false,
  };
}

/** Extract the authoritative `PlatformTag` recorded for a planet slot (verdict tag or run_started tag). */
export function resolveSlotPlatformTag(slot: PlanetRunSlot): PlatformTag | null {
  if (slot.verdict) return slot.verdict.platform;
  if (slot.ended && slot.ended.end.reason !== "failed") {
    return slot.ended.end.trajectory.platform;
  }
  return slot.started?.platform ?? null;
}

function safeDelta(target: number | null, baseline: number | null): number | null {
  if (target === null || baseline === null) return null;
  if (!Number.isFinite(target) || !Number.isFinite(baseline)) return null;
  return target - baseline;
}

/**
 * Compute side-by-side trajectory and verdict delta rows across Earth, Mars, and Moon relative to
 * `baselinePlanet`.
 *
 * Enforces:
 * - V1: In `"preview"` mode, all verdict fields (`verdictCode`, `pSuccess`, `ciLow`, `ciHigh`,
 *   `deltaPSuccess`) are strictly `null`.
 * - H1/H2/H5: In `"verdict"` mode, `deltaPSuccess` is computed ONLY when the planet's recorded
 *   `PlatformTag` equals the baseline planet's `PlatformTag`. If tags differ, `deltaPSuccess` is
 *   `null` and `deltaPSuccessWithheldByPlatform` is `true`.
 */
export function buildPlanetDeltaTable(params: {
  readonly slots: Readonly<Record<PlanetId, PlanetRunSlot>>;
  readonly mode: PlanetCompareMode;
  readonly baselinePlanet: PlanetId;
}): readonly PlanetDeltaRow[] {
  const { slots, mode, baselinePlanet } = params;
  const baseSlot = slots[baselinePlanet];
  const baseMetrics = baseSlot.metrics;
  const baseTag = resolveSlotPlatformTag(baseSlot);
  const baseVerdict = mode === "verdict" ? baseSlot.verdict : null;

  return COMPARE_PLANETS.map((planet) => {
    const slot = slots[planet];
    const isBaseline = planet === baselinePlanet;
    const metrics = slot.metrics;
    const tag = resolveSlotPlatformTag(slot);
    const verdict = mode === "verdict" ? slot.verdict : null;

    const platformMatchesBaseline =
      isBaseline
        ? tag !== null
          ? true
          : null
        : tag !== null && baseTag !== null
          ? platformTagsEqual(tag, baseTag)
          : null;

    const deltaHorizontalDistanceM = isBaseline
      ? metrics?.horizontalDistanceM !== null && metrics?.horizontalDistanceM !== undefined
        ? 0
        : null
      : safeDelta(metrics?.horizontalDistanceM ?? null, baseMetrics?.horizontalDistanceM ?? null);

    const deltaMaxHeightM = isBaseline
      ? metrics?.maxHeightM !== null && metrics?.maxHeightM !== undefined
        ? 0
        : null
      : safeDelta(metrics?.maxHeightM ?? null, baseMetrics?.maxHeightM ?? null);

    const deltaPeakSpeedMps = isBaseline
      ? metrics?.peakSpeedMps !== null && metrics?.peakSpeedMps !== undefined
        ? 0
        : null
      : safeDelta(metrics?.peakSpeedMps ?? null, baseMetrics?.peakSpeedMps ?? null);

    const deltaBreakCount = isBaseline
      ? metrics !== null
        ? 0
        : null
      : safeDelta(metrics?.breakCount ?? null, baseMetrics?.breakCount ?? null);

    let deltaPSuccess: number | null = null;
    let deltaPSuccessWithheldByPlatform = false;

    if (mode === "verdict" && verdict !== null) {
      if (isBaseline) {
        deltaPSuccess = verdict.p_success !== null ? 0 : null;
      } else if (platformMatchesBaseline === false) {
        // H2 / H5: never compute or present a p_success delta across differing platform tags.
        deltaPSuccess = null;
        deltaPSuccessWithheldByPlatform = true;
      } else if (platformMatchesBaseline === true && baseVerdict !== null) {
        deltaPSuccess = safeDelta(verdict.p_success, baseVerdict.p_success);
      }
    }

    const labelSet = new Set<string>();
    for (const l of slot.modelLabels) labelSet.add(l);
    for (const l of slot.endLabels) labelSet.add(l);
    if (verdict) {
      for (const l of verdict.model_labels) labelSet.add(l);
      for (const l of verdict.labels) labelSet.add(l);
    }

    return {
      planet,
      labelKo: PLANET_LABELS[planet],
      isBaseline,
      phase: slot.phase,
      runKind: slot.started?.kind ?? null,
      seed: slot.started?.seed ?? slot.request?.seed ?? null,
      endReason: metrics?.endReason ?? null,
      trajectoryHash: metrics?.trajectoryEvidence?.hash ?? null,
      platformFingerprint: tag ? formatPlatformFingerprint(tag) : null,
      platformMatchesBaseline,
      horizontalDistanceM: metrics?.horizontalDistanceM ?? null,
      maxHeightM: metrics?.maxHeightM ?? null,
      peakSpeedMps: metrics?.peakSpeedMps ?? null,
      breakCount: metrics?.breakCount ?? null,
      deltaHorizontalDistanceM,
      deltaMaxHeightM,
      deltaPeakSpeedMps,
      deltaBreakCount,
      verdictCode: verdict?.verdict_code ?? null,
      pSuccess: verdict?.p_success ?? null,
      ciLow: verdict?.ci_low ?? null,
      ciHigh: verdict?.ci_high ?? null,
      nMet: verdict?.n_met ?? null,
      nFailed: verdict?.n_failed ?? null,
      nUndetermined: verdict?.n_undetermined ?? null,
      nSamples: verdict?.n_samples ?? null,
      deltaPSuccess,
      deltaPSuccessWithheldByPlatform,
      labels: Array.from(labelSet),
    };
  });
}

/** Format a finite metric value with fixed decimals, or em-dash when unavailable. */
export function formatMetricValue(value: number | null, unit: string, decimals = 2): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const cleaned = Math.abs(value) < 1e-9 ? 0 : value;
  return `${cleaned.toFixed(decimals)} ${unit}`;
}

/** Format a signed delta relative to baseline (e.g., `+1.24 m`, `-0.35 m`, `기준`). */
export function formatMetricDelta(
  delta: number | null,
  unit: string,
  isBaseline: boolean,
  decimals = 2,
): string {
  if (isBaseline) return "기준";
  if (delta === null || !Number.isFinite(delta)) return "—";
  const cleaned = Math.abs(delta) < 1e-9 ? 0 : delta;
  const sign = cleaned > 0 ? "+" : "";
  return `${sign}${cleaned.toFixed(decimals)} ${unit}`;
}

/** Format probability [0, 1] as percentage with 1 decimal place (e.g. `75.0%`). */
export function formatProbabilityPct(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return "—";
  return `${(p * 100).toFixed(1)}%`;
}

/** Format percentage-point delta (`+12.5%p`, `-4.0%p`, `기준`, or `비교 불가`). */
export function formatProbabilityDeltaPp(
  delta: number | null,
  isBaseline: boolean,
  withheldByPlatform: boolean,
): string {
  if (withheldByPlatform) return "비교 불가 (플랫폼 불일치)";
  if (isBaseline) return "기준";
  if (delta === null || !Number.isFinite(delta)) return "—";
  const pp = delta * 100;
  const cleaned = Math.abs(pp) < 1e-9 ? 0 : pp;
  const sign = cleaned > 0 ? "+" : "";
  return `${sign}${cleaned.toFixed(1)}%p`;
}

/** Format Wilson 95% CI as `[low%, high%]`. */
export function formatConfidenceIntervalPct(low: number | null, high: number | null): string {
  if (low === null || high === null || !Number.isFinite(low) || !Number.isFinite(high)) {
    return "—";
  }
  return `[${(low * 100).toFixed(1)}%, ${(high * 100).toFixed(1)}%]`;
}
