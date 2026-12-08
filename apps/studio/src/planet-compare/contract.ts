/**
 * W-04b Three-Planet Comparison Execution (`[W-04b] 3행성 비교 실행`, Issue #88).
 *
 * Authority:
 * - `docs/plan/studio-plan.md` 3절, 4.5절, 4.6절 (행성 전환, 3행성 비교)
 * - `docs/plan/values.md` V1(정직한 판정), V4(보여줄 수 있는 결과), V5(깨끗한 출처)
 * - `docs/decisions/engine.md` 5.4절 H1/H2/H5 (플랫폼 태그와 비교 가능성)
 * - `packages/judge/src/kinetra_judge/mc.py` (`Verdict`, `REQUEST_FIELDS`, `compare_verdicts`)
 * - `apps/studio/src/planetSwitch.ts` (W-04a design preservation invariant)
 *
 * Non-negotiable honesty invariants:
 * 1. Identical design, identical seed, and identical control schedule across Earth, Mars, and Moon
 *    (`out-of-scope`: automatic per-planet design adaptation is explicitly forbidden).
 * 2. Preview comparison runs (`mode: "preview"`) are strictly L1 ("1회 실행. 판정이 아닙니다"):
 *    they NEVER display L2 verdict codes, `p_success`, or confidence intervals.
 * 3. Monte Carlo verdict comparison (`mode: "verdict"`) surfaces each planet's `p_success`,
 *    95% Wilson CI, `n_met / n_failed / n_undetermined`, `not_applied` rows, and model labels.
 * 4. Every planet result carries its H1 `PlatformTag`. Cross-planet delta comparison checks
 *    platform tag equality across all three runs (H1/H2/H5): when tags differ, verdict deltas are
 *    explicitly flagged `not_comparable` ("플랫폼 태그 불일치 — 비교 불가") and never reported as
 *    an apples-to-apples `p_success` delta.
 * 5. No gravity or liquid density literals are hardcoded anywhere in client code (rule C4).
 *    Planet constants (gravity, atmosphere density, ground friction, badges, sources) are read
 *    exclusively from `Body` payloads (`data/bodies/*.json`) supplied by the caller/core.
 */

import type {
  Badge,
  Body,
  BodyPose,
  ControlSchedule,
  DesignSpec,
  Frame,
  FrameEvent,
  PlatformTag,
  Project,
  RecordedControl,
  RunEnded,
  RunKind,
  RunRequest,
  RunStarted,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import type { L2Verdict } from "@kinetra/ui";
import { PLANETS, PLANET_LABELS, type PlanetId } from "../state.ts";
import { platformTagsEqual } from "../wasm-preview/compare.ts";

/** Canonical planet order for 3-planet side-by-side comparison. */
export const COMPARE_PLANETS: readonly PlanetId[] = PLANETS;

/** Baseline planet used when computing trajectory & verdict deltas (`target - baseline`). */
export const DEFAULT_BASELINE_PLANET: PlanetId = "earth";

/** Supported playback speed multipliers (F4 / X-12: playback speed only, never changes physics dt). */
export const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 2] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

/** Maximum seed allowed by `kinetra_core.frames.MAX_SEED` (uint32 max). */
export const MAX_COMPARE_SEED = 0xffffffff;

/**
 * Canonical V1 honesty & approximation notices for 3-planet comparison.
 */
export const COMPARE_HONESTY_LABELS = {
  previewMode: "1회 실행. 판정이 아닙니다",
  previewModeShort: "1회 실행 · 판정 아님",
  previewComparisonNote:
    "동일한 설계·시드·제어 스케줄의 1회 미리보기 비교입니다. 판정이나 성공 확률이 아닙니다.",
  verdictMode:
    "몬테카를로 판정 비교: 각 행성의 가정표 분포에서 표본을 뽑아 시뮬한 결과입니다.",
  ciNotice:
    "95% 신뢰구간은 Wilson 점수 구간입니다. 표본 수에서 오는 불확실성만 담고 모델의 근사에서 오는 오차는 담지 않습니다.",
  platformNotice:
    "각 행성 결과는 실행 플랫폼 태그와 함께 기록됩니다. 플랫폼 태그가 다른 실행끼리는 p_success 차이를 같은 기준의 값으로 보지 않습니다.",
  platformMismatchWarning:
    "플랫폼 태그 불일치 — 비교 불가: 서로 다른 플랫폼 태그에서 실행된 판정의 p_success 차이는 산출하지 않습니다.",
  noAutoAdaptNotice:
    "행성별 설계 자동 조정 없음: 지구·화성·달 모두 동일한 설계와 제어 스케줄을 그대로 컴파일해 실행합니다.",
  playbackSpeedNotice:
    "재생 배속은 기록된 궤적의 재생 속도만 바꾸며 물리 시간 간격과 궤적 해시를 바꾸지 않습니다.",
} as const;

/**
 * Verdict terms that MUST NEVER appear in preview-only (`L1`) 3-planet comparison views (V1).
 */
export const FORBIDDEN_PREVIEW_COMPARE_TERMS = [
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
  "신뢰구간",
  "현실과 동일",
] as const;

export type PlanetCompareMode = "preview" | "verdict";

export type PlanetRunPhase = "idle" | "running" | "completed" | "stopped" | "failed" | "error";

/**
 * TypeScript mirror of `kinetra_judge.mc.Verdict` (J-01a, `packages/judge/src/kinetra_judge/mc.py`).
 * Includes optional L2 verdict classification code when produced alongside search/judge.
 */
export interface PlanetVerdictRecord {
  readonly badge: "sim";
  readonly planet: PlanetId;
  readonly verdict_code?: L2Verdict | null;
  readonly definition_hash: string;
  readonly goal_hash: string;
  readonly assumptions_hash: string;
  readonly duration_s: number;
  readonly timestep_s: number;
  readonly seed: number;
  readonly n_samples: number;
  readonly n_met: number;
  readonly n_failed: number;
  readonly n_undetermined: number;
  readonly p_success: number | null;
  readonly ci_low: number | null;
  readonly ci_high: number | null;
  readonly ci_method: "wilson_95";
  readonly platform: PlatformTag;
  readonly sampled: readonly string[];
  readonly not_applied: readonly string[];
  readonly model_labels: readonly string[];
  readonly labels: readonly string[];
}

/**
 * Per-planet physical summary derived solely from a `Body` payload (`data/bodies/*.json`, rule C4).
 * Carries value badges and sources (V5) without ever embedding gravity literals in client code.
 */
export interface PlanetEnvironmentSummary {
  readonly planet: PlanetId;
  readonly labelKo: string;
  readonly name: string;
  readonly gravityMps2: number;
  readonly gravityBadge: Badge;
  readonly atmosphereDensityKgPerM3: number;
  readonly atmosphereDensityBadge: Badge;
  readonly groundFrictionNominal: number;
  readonly groundFrictionBadge: Badge;
}

/** Extract a displayable physical summary from a `Body` JSON object loaded from `data/bodies/*.json`. */
export function summarizePlanetBody(body: Body): PlanetEnvironmentSummary {
  const id = body.id;
  if (id !== "earth" && id !== "mars" && id !== "moon") {
    throw new Error(`Unsupported planet body id "${id}" (expected earth | mars | moon)`);
  }
  return {
    planet: id,
    labelKo: PLANET_LABELS[id],
    name: body.name,
    gravityMps2: body.gravity.value,
    gravityBadge: body.gravity.badge,
    atmosphereDensityKgPerM3: body.atmosphere_density.value,
    atmosphereDensityBadge: body.atmosphere_density.badge,
    groundFrictionNominal: body.ground_friction.value.value,
    groundFrictionBadge: body.ground_friction.value.badge,
  };
}

/**
 * Request issued to the execution adapter for a single planet inside a 3-planet comparison batch.
 * Every planet in a batch receives the exact same `designSnapshot`, `designFingerprint`, `schedule`,
 * `seed`, `durationS`, and `recordedControls` — only `planet` and `runId` differ.
 */
export interface PlanetCompareExecutionRequest {
  readonly batchId: string;
  readonly planet: PlanetId;
  readonly mode: PlanetCompareMode;
  readonly projectId: string;
  readonly revision: number;
  readonly seed: number;
  readonly durationS: number;
  readonly nSamples?: number;
  readonly goalHash?: string;
  /** Read-only reference to the base project's `DesignSpec` (never mutated or auto-adapted). */
  readonly designSnapshot: DesignSpec | null;
  /** Canonical serialized fingerprint of `designSnapshot` proving identity across all 3 planets. */
  readonly designFingerprint: string;
  /** Canonical serialized fingerprint of `schedule` proving identical control schedule across all 3 planets. */
  readonly scheduleFingerprint: string;
  /** Shared control schedule from the unchanged project (read-only). */
  readonly schedule: ControlSchedule | null;
  /** Protocol `run` request for this planet (`kind` is controlled by core for preview vs verdict). */
  readonly runRequest: RunRequest;
  /** Optional recorded manual controls replayed identically on all three planets. */
  readonly controls?: readonly RecordedControl[];
}

/**
 * Output returned by the execution adapter for one planet.
 *
 * Preview runs (`kind: "preview"`) MUST keep `verdict: null` (V1).
 * Verdict runs (`mode: "verdict"`) carry a `PlanetVerdictRecord` alongside representative replay frames.
 */
export interface PlanetCompareExecutionResult {
  readonly planet: PlanetId;
  readonly started: RunStarted;
  readonly frames: readonly Frame[];
  readonly ended: RunEnded;
  /** Strictly `null` for preview runs (V1); populated only when `mode === "verdict"`. */
  readonly verdict: PlanetVerdictRecord | null;
}

/**
 * Adapter boundary invoked concurrently for Earth, Mars, and Moon by `PlanetCompareRunner`.
 * Implementations may speak to three core sessions/documents (each switched via `select_planet`
 * without altering `Project.design`), or an in-memory harness in tests.
 */
export interface PlanetCompareExecutor {
  (
    request: PlanetCompareExecutionRequest,
    signal: AbortSignal,
  ): Promise<PlanetCompareExecutionResult>;
}

/** Configuration for starting a 3-planet parallel comparison run. */
export interface PlanetCompareRunConfig {
  readonly project: Project;
  readonly projectId: string;
  readonly revision: number;
  readonly seed: number;
  readonly durationS: number;
  readonly mode: PlanetCompareMode;
  /** Number of Monte Carlo samples per planet (required when `mode === "verdict"`). */
  readonly nSamples?: number;
  /** Optional goal hash for verdict request consistency checks. */
  readonly goalHash?: string;
  /** Optional recorded manual controls replayed identically across all 3 planets. */
  readonly controls?: readonly RecordedControl[];
  /** Optional reference body ID for trajectory metrics (defaults to first body in `RunStarted.bodies`). */
  readonly trackedBodyId?: string;
  /** Optional baseline planet for delta columns (defaults to `"earth"`). */
  readonly baselinePlanet?: PlanetId;
  /** Optional `Body` definitions loaded from `data/bodies/*.json` for displaying physical context. */
  readonly bodies?: Partial<Readonly<Record<PlanetId, Body>>>;
}

/** Aggregated kinematic and event metrics computed from one planet's recorded `Frame[]` stream. */
export interface PlanetTrajectoryMetrics {
  readonly planet: PlanetId;
  readonly trackedBodyId: string | null;
  readonly frameCount: number;
  readonly lastTick: number;
  readonly durationS: number;
  readonly timestepS: number;
  readonly endReason: "completed" | "stopped" | "failed";
  /** Trajectory evidence from `RunEnded`, or `null` when `endReason === "failed"`. */
  readonly trajectoryEvidence: TrajectoryEvidence | null;
  /** Initial position of the tracked body at tick 0 [m]. */
  readonly startPositionM: { readonly x: number; readonly y: number; readonly z: number } | null;
  /** Final position of the tracked body at the last frame [m]. */
  readonly finalPositionM: { readonly x: number; readonly y: number; readonly z: number } | null;
  /** Euclidean horizontal displacement `hypot(dx, dy)` [m]. */
  readonly horizontalDistanceM: number | null;
  /** Euclidean 3D displacement `hypot(dx, dy, dz)` [m]. */
  readonly totalDisplacementM: number | null;
  /** Maximum height `z` reached by the tracked body [m]. */
  readonly maxHeightM: number | null;
  /** Height gain `maxHeightM - startPositionM.z` [m]. */
  readonly heightGainM: number | null;
  /** Total path length integrated across recorded frames [m]. */
  readonly pathLengthM: number | null;
  /** Peak finite-difference speed between consecutive recorded frames [m/s]. */
  readonly peakSpeedMps: number | null;
  /** Count of contact-begin events observed across frames. */
  readonly contactCount: number;
  /** Count of `break` (`over_threshold`) events observed across frames. */
  readonly breakCount: number;
  /** Count of `separation` (`intended_separation`) events observed across frames. */
  readonly separationCount: number;
  /** Count of `condition_met` events observed across frames. */
  readonly conditionMetCount: number;
  /** First tick with a `break` event, or `null` if none occurred. */
  readonly firstBreakTick: number | null;
}

/** Per-planet runtime slot managed by `PlanetCompareRunner`. */
export interface PlanetRunSlot {
  readonly planet: PlanetId;
  readonly labelKo: string;
  readonly phase: PlanetRunPhase;
  readonly request: PlanetCompareExecutionRequest | null;
  readonly started: RunStarted | null;
  readonly frames: readonly Frame[];
  readonly ended: RunEnded | null;
  readonly verdict: PlanetVerdictRecord | null;
  readonly metrics: PlanetTrajectoryMetrics | null;
  readonly environment: PlanetEnvironmentSummary | null;
  readonly modelLabels: readonly string[];
  readonly endLabels: readonly string[];
  readonly errorMessage: string | null;
}

/** Platform-tag comparability status across the three planet runs (H1/H2/H5). */
export type CrossPlanetPlatformStatus =
  | "pending"
  | "comparable"
  | "not_comparable";

export interface PlatformTagDiffEntry {
  readonly planetA: PlanetId;
  readonly planetB: PlanetId;
  readonly differs: readonly string[];
}

export interface PlatformTagComparisonReport {
  readonly status: CrossPlanetPlatformStatus;
  /** Number of planets with a recorded `PlatformTag`. */
  readonly recordedCount: number;
  /** Per-planet platform tag (from verdict if present, else from `run_started`). */
  readonly tagsByPlanet: Readonly<Record<PlanetId, PlatformTag | null>>;
  /** Pairwise platform tag differences (empty when `status === "comparable"`). */
  readonly pairwiseDiffs: readonly PlatformTagDiffEntry[];
  /** Human-readable Korean summary for UI banners and tables. */
  readonly summary: string;
}

/** Trajectory + verdict delta row comparing one planet against the baseline planet. */
export interface PlanetDeltaRow {
  readonly planet: PlanetId;
  readonly labelKo: string;
  readonly isBaseline: boolean;
  readonly phase: PlanetRunPhase;
  readonly runKind: RunKind | null;
  readonly seed: number | null;
  readonly endReason: "completed" | "stopped" | "failed" | null;
  readonly trajectoryHash: string | null;
  readonly platformFingerprint: string | null;
  readonly platformMatchesBaseline: boolean | null;
  /** Absolute trajectory metrics [m], [m/s]. */
  readonly horizontalDistanceM: number | null;
  readonly maxHeightM: number | null;
  readonly peakSpeedMps: number | null;
  readonly breakCount: number | null;
  /** Deltas relative to baseline (`planet - baseline`), `0` for baseline, `null` if unavailable. */
  readonly deltaHorizontalDistanceM: number | null;
  readonly deltaMaxHeightM: number | null;
  readonly deltaPeakSpeedMps: number | null;
  readonly deltaBreakCount: number | null;
  /** Verdict metrics (strictly `null` in preview mode, V1). */
  readonly verdictCode: L2Verdict | null;
  readonly pSuccess: number | null;
  readonly ciLow: number | null;
  readonly ciHigh: number | null;
  readonly nMet: number | null;
  readonly nFailed: number | null;
  readonly nUndetermined: number | null;
  readonly nSamples: number | null;
  /**
   * `p_success` delta relative to baseline (`planet.p_success - baseline.p_success`).
   * Strictly `null` when:
   * - `mode === "preview"` (V1), or
   * - either planet lacks a determined `p_success`, or
   * - `platformMatchesBaseline === false` (H2/H5: never compare `p_success` across mismatched platform tags).
   */
  readonly deltaPSuccess: number | null;
  /** True when `deltaPSuccess` was withheld specifically because platform tags differ (H5). */
  readonly deltaPSuccessWithheldByPlatform: boolean;
  /** Non-empty honesty/model labels attached to this planet's run or verdict. */
  readonly labels: readonly string[];
}

/** Synchronized playback state shared across all three planet viewports. */
export interface SynchronizedPlaybackState {
  /** Shared simulation clock [s] across all three planets (F2: sim time, not wall clock). */
  readonly simTimeS: number;
  /** Common maximum simulation time [s] across completed planet streams. */
  readonly maxDurationS: number;
  readonly playing: boolean;
  readonly speed: PlaybackSpeed;
  readonly loop: boolean;
}

/** Interpolated or nearest-frame pose snapshot for one planet at the shared `simTimeS`. */
export interface SynchronizedPlanetPoseView {
  readonly planet: PlanetId;
  readonly simTimeS: number;
  readonly clampedTimeS: number;
  readonly tick: number | null;
  readonly poses: readonly BodyPose[];
  readonly activeEvents: readonly FrameEvent[];
  /** True when `simTimeS` exceeds this planet's final frame (stays on final frame, F4: never extrapolates). */
  readonly reachedEnd: boolean;
}

/** Immutable snapshot of the complete 3-planet comparison runner state. */
export interface PlanetCompareState {
  readonly batchId: string | null;
  readonly mode: PlanetCompareMode;
  readonly seed: number;
  readonly durationS: number;
  readonly nSamples: number | null;
  readonly baselinePlanet: PlanetId;
  readonly trackedBodyId: string | null;
  /** Canonical fingerprints confirming identical design & schedule were dispatched to all 3 planets. */
  readonly designFingerprint: string | null;
  readonly scheduleFingerprint: string | null;
  readonly allIdenticalInputsVerified: boolean;
  readonly running: boolean;
  readonly slots: Readonly<Record<PlanetId, PlanetRunSlot>>;
  readonly playback: SynchronizedPlaybackState;
  readonly platformComparison: PlatformTagComparisonReport;
  readonly deltaTable: readonly PlanetDeltaRow[];
}

/**
 * Deterministic canonical JSON serializer (sorted object keys) for verifying design/schedule
 * identity across Earth, Mars, and Moon without mutating inputs.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${entries.join(",")}}`;
}

/**
 * Produce a short human-readable identifier for an H1 `PlatformTag` (for table cells & tooltips).
 */
export function formatPlatformFingerprint(tag: PlatformTag): string {
  const enginePart =
    tag.engine.distribution === "custom_build"
      ? `${tag.engine.name}@${tag.engine.version}(${tag.engine.distribution})`
      : `${tag.engine.name}@${tag.engine.version}(${tag.engine.distribution}:${tag.engine.artifact_hash.slice(0, 15)})`;
  return `${tag.os.kind}/${tag.cpu.architecture} · ${enginePart} · dt=${tag.compute.timestep_s}s · thr=${tag.threads.physics}/${tag.threads.solver}`;
}

function solverRecordEqual(
  a: Readonly<Record<string, number | boolean | string>>,
  b: Readonly<Record<string, number | boolean | string>>,
): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Return the list of H1 `PlatformTag` component paths that differ between `a` and `b`.
 * Empty array iff `platformTagsEqual(a, b)` is `true`.
 */
export function diffPlatformTags(a: PlatformTag, b: PlatformTag): readonly string[] {
  if (platformTagsEqual(a, b)) return [];
  const diffs: string[] = [];
  if (a.os.kind !== b.os.kind || a.os.kernel_release !== b.os.kernel_release) {
    diffs.push("os");
  }
  if (a.cpu.architecture !== b.cpu.architecture || a.cpu.model !== b.cpu.model) {
    diffs.push("cpu");
  }
  if (a.image_digest !== b.image_digest) {
    diffs.push("image_digest");
  }
  if (
    a.engine.distribution !== b.engine.distribution ||
    a.engine.name !== b.engine.name ||
    a.engine.version !== b.engine.version ||
    (a.engine.distribution === "custom_build" &&
      b.engine.distribution === "custom_build" &&
      (a.engine.compiler !== b.engine.compiler || a.engine.build_flags !== b.engine.build_flags)) ||
    (((a.engine.distribution === "wheel" && b.engine.distribution === "wheel") ||
      (a.engine.distribution === "wasm_package" && b.engine.distribution === "wasm_package")) &&
      a.engine.artifact_hash !== b.engine.artifact_hash)
  ) {
    diffs.push("engine");
  }
  if (a.runtime.python !== b.runtime.python || a.runtime.numpy !== b.runtime.numpy) {
    diffs.push("runtime");
  }
  if (a.core_build.commit !== b.core_build.commit) {
    diffs.push("core_build");
  }
  if (
    a.compute.integrator !== b.compute.integrator ||
    a.compute.timestep_s !== b.compute.timestep_s ||
    a.compute.substeps_per_tick !== b.compute.substeps_per_tick ||
    !solverRecordEqual(a.compute.solver, b.compute.solver)
  ) {
    diffs.push("compute");
  }
  if (a.threads.physics !== b.threads.physics || a.threads.solver !== b.threads.solver) {
    diffs.push("threads");
  }
  return diffs;
}

/**
 * Compare H1 `PlatformTag` values across Earth, Mars, and Moon (H1/H2/H5).
 */
export function comparePlanetPlatformTags(
  tagsByPlanet: Readonly<Record<PlanetId, PlatformTag | null>>,
): PlatformTagComparisonReport {
  const present = COMPARE_PLANETS.filter((p) => tagsByPlanet[p] !== null);
  const recordedCount = present.length;

  if (recordedCount < 2) {
    return {
      status: "pending",
      recordedCount,
      tagsByPlanet,
      pairwiseDiffs: [],
      summary:
        recordedCount === 0
          ? "플랫폼 태그 대기 중 (실행 전)"
          : "플랫폼 태그 수집 중 (나머지 행성 실행 대기)",
    };
  }

  const pairwiseDiffs: PlatformTagDiffEntry[] = [];
  for (let i = 0; i < present.length; i += 1) {
    for (let j = i + 1; j < present.length; j += 1) {
      const pA = present[i]!;
      const pB = present[j]!;
      const tagA = tagsByPlanet[pA]!;
      const tagB = tagsByPlanet[pB]!;
      const differs = diffPlatformTags(tagA, tagB);
      if (differs.length > 0) {
        pairwiseDiffs.push({ planetA: pA, planetB: pB, differs });
      }
    }
  }

  if (pairwiseDiffs.length > 0) {
    const first = pairwiseDiffs[0]!;
    return {
      status: "not_comparable",
      recordedCount,
      tagsByPlanet,
      pairwiseDiffs,
      summary: `플랫폼 태그 불일치 (${PLANET_LABELS[first.planetA]} vs ${PLANET_LABELS[first.planetB]}: ${first.differs.join(", ")}) — p_success 직접 비교 불가`,
    };
  }

  if (recordedCount < COMPARE_PLANETS.length) {
    return {
      status: "pending",
      recordedCount,
      tagsByPlanet,
      pairwiseDiffs: [],
      summary: `${recordedCount}/3 행성 플랫폼 태그 일치 · 나머지 실행 대기`,
    };
  }

  const refTag = tagsByPlanet.earth!;
  return {
    status: "comparable",
    recordedCount,
    tagsByPlanet,
    pairwiseDiffs: [],
    summary: `3행성 플랫폼 태그 일치 · ${formatPlatformFingerprint(refTag)}`,
  };
}
