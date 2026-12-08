import type {
  BodyPose,
  BodyRef,
  BreakEvent,
  Frame,
  Joint,
  Project,
  Quaternion,
  RunEnded,
  RunStarted,
  SeparationEvent,
  WorldPosition,
} from "@kinetra/schemas";
import {
  projectWorldToScreen,
  type CameraState,
  type ProjectedPoint,
  type ViewportSize,
} from "./camera.ts";
import {
  add3,
  clamp,
  distance3,
  IDENTITY_QUAT,
  length3,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  scale3,
  sub3,
  ZERO_VEC3,
  type Vec3,
} from "./math.ts";
import { evaluateAxisExpr, resolveParameterMap } from "./picking.ts";

/**
 * X-04c Break-event visual & event overlay renderer (`[X-04c] 파단 이벤트 표시`).
 *
 * Authority & contracts:
 * - Issue #139 `[X-04c] 파단 이벤트 표시` / X-04b `packages/engine/src/kinetra_engine/compiler/breaks.py`
 * - `docs/architecture/break-threshold.md` (X-04a/b/c, X-10, X-13)
 * - `docs/research/benchmarks/kerbal-space-program.md` C3 (debris simulated to run end, never culled),
 *   C6 (visual effects are presentation-only markers — NEVER explosions and NEVER alter physics trajectories),
 *   C9 (joint-level break reports with cause, timestamp, load/threshold margin).
 * - Core values V1 (정직한 판정), V2 (상상에서 현실까지), V4 (보여줄 수 있는 결과 — 연출은 궤적을 바꾸지 않는다).
 *
 * Guarantees:
 * - Pure, deterministic, side-effect-free visual/event projection and descriptor builders.
 * - NEVER mutates `Project`, `Frame`, or `BreakEvent` inputs (D1 / V4).
 * - NEVER hardcodes gravity or liquid density literals anywhere.
 * - Uses only `@kinetra/ui` CSS custom property token names (zero raw hex/rgba literals).
 * - Strictly distinguishes `BreakEvent` (`kind: "break"`, `reason: "over_threshold"`, "임계 초과")
 *   from `SeparationEvent` (`kind: "separation"`, `reason: "intended_separation"`, "의도한 분리"):
 *   intended separations are NEVER rendered or queued as breaks (X-08).
 * - Every break marker and summary carries explicit honest labels:
 *   - Engine simplified-model label (`BREAK_MODEL_LABEL`), matching `breaks.py::BREAK_LABEL`.
 *   - Presentation-only L0 visual-effect notice (`BREAK_VISUAL_L0_LABEL`): markers/debris traces/sound cues
 *     are L0 visual cues only, not FEM/cracks/fatigue/explosions and never modify physics trajectories.
 *   - Optional timestep-sensitivity weak-evidence warning (`TIMESTEP_SENSITIVE_PREFIX`) forwarded verbatim
 *     from `RunEnded.labels` or load-overshoot checks (> 10% over threshold, `breaks.py::BREAK_LOAD_SPREAD_LIMIT`).
 */

/**
 * Exact simplified-model sentence emitted by `packages/engine/src/kinetra_engine/compiler/breaks.py::BREAK_LABEL`.
 */
export const BREAK_MODEL_LABEL =
  "단순화 모델: 결합 파단은 결합을 지나는 힘을 고정된 시간 창으로 평균한 크기 [N]만 임계와 비교한다(토크, 피로, 균열, FEM 없음)" as const;

/**
 * Exact prefix of the timestep-sensitivity warning from `breaks.py::TIMESTEP_SENSITIVE_LABEL`.
 */
export const TIMESTEP_SENSITIVE_PREFIX = "시간 간격 민감: 파단 결과가 약한 증거" as const;

/**
 * Proposed relative break-load overshoot limit from `breaks.py::BREAK_LOAD_SPREAD_LIMIT` (10 %).
 * Badge: `기본값` (acceptance limit [제안], not a measured physical constant).
 */
export const BREAK_LOAD_OVERSHOOT_LIMIT = 0.1 as const;

/**
 * Canonical honest L0 presentation-only notice for break visuals and audio cues (V1 / V4 / C6).
 * Explicitly states this is a joint-release marker (not an explosion, crack, or FEM fracture)
 * and never alters simulation trajectories.
 */
export const BREAK_VISUAL_L0_LABEL =
  "L0 시각·청각 표식(단순화 파단 모델): 결합 해제 시점·위치·하중만 표시하며 폭발·균열·FEM 모델이 아니고 물리 궤적을 바꾸지 않습니다" as const;

/** Compact badge label for break markers in tight viewport / timeline chrome. */
export const BREAK_VISUAL_L0_SHORT_LABEL = "L0 표식 · 단순화 모델(FEM 아님)" as const;

/** Canonical Korean cause label for `BreakEvent.reason === "over_threshold"`. */
export const BREAK_CAUSE_OVER_THRESHOLD_KO = "임계 초과" as const;

/** Explicit out-of-model items for break visualization (mirrors `break-threshold.md`). */
export const BREAK_OUT_OF_MODEL_ITEMS = [
  "FEM 응력 해석",
  "피로 누적",
  "균열 진전",
  "굽힘·비틀림 토크 파단",
  "폭발·연소 연출",
] as const;

export type BreakOutOfModelItem = (typeof BREAK_OUT_OF_MODEL_ITEMS)[number];

/** Semantic `@kinetra/ui` CSS custom property tokens used by break overlays (never raw hex). */
export const BREAK_EFFECT_TOKENS = Object.freeze({
  flashStroke: "--kin-color-status-danger",
  flashCoreFill: "--kin-color-status-warning",
  flashRingStroke: "--kin-color-status-danger",
  debrisStroke: "--kin-color-status-warning",
  debrisHeadFill: "--kin-color-status-danger",
  timelineMarker: "--kin-color-status-danger",
  timelineMarkerSelected: "--kin-color-focus-ring",
  labelText: "--kin-color-text-primary",
  labelSubtext: "--kin-color-text-secondary",
  labelBg: "--kin-color-bg-panel",
  labelBorder: "--kin-color-status-danger",
  weakEvidenceStroke: "--kin-color-status-warning",
  l0BadgeText: "--kin-color-evidence-l0",
  l0BadgeBg: "--kin-color-evidence-l0-bg",
} as const);

export type BreakEffectTokenName = (typeof BREAK_EFFECT_TOKENS)[keyof typeof BREAK_EFFECT_TOKENS];

/** Presentation configuration for break flash, debris trajectory trails, and sound cues. */
export interface BreakEffectsConfig {
  /** Duration [s] of the expanding ring/crosshair break flash marker after break time. */
  readonly flashDurationS: number;
  /** Minimum / maximum screen-space flash radius [px]. */
  readonly flashMinRadiusPx: number;
  readonly flashMaxRadiusPx: number;
  /** Number of radial spark ticks around the break flash marker (purely graphic, never explosion). */
  readonly flashSpikeCount: number;
  /** Length [px] of each radial flash spike at peak intensity. */
  readonly flashSpikeLengthPx: number;
  /** Maximum simulated time window [s] for debris trajectory trail history; `null` keeps full run trail (C3). */
  readonly debrisTrailWindowS: number | null;
  /** Maximum sampled polyline vertices per released debris body (downsamples oldest if exceeded). */
  readonly maxDebrisTrailPoints: number;
  /** Minimum world-space displacement [m] between consecutive debris trail samples to avoid zero-length clutter. */
  readonly minDebrisSampleStepM: number;
  /** Whether audio cues are enabled (`false` yields muted cues with `gain: 0`). */
  readonly soundEnabled: boolean;
  /** Master audio gain scalar in `[0, 1]`. */
  readonly soundMasterGain: number;
}

/**
 * Default visual/audio parameters (`기본값` presentation settings, not physical constants).
 */
export const DEFAULT_BREAK_EFFECTS_CONFIG: BreakEffectsConfig = Object.freeze({
  flashDurationS: 0.45,
  flashMinRadiusPx: 8,
  flashMaxRadiusPx: 30,
  flashSpikeCount: 6,
  flashSpikeLengthPx: 10,
  debrisTrailWindowS: null,
  maxDebrisTrailPoints: 180,
  minDebrisSampleStepM: 0.005,
  soundEnabled: true,
  soundMasterGain: 0.75,
});

/** World-space origin metadata resolved for a broken joint at its break tick. */
export interface ResolvedJointBreakLocation {
  readonly jointId: string;
  readonly jointKind: Joint["kind"] | null;
  readonly worldPosition: WorldPosition;
  readonly parentInstanceId: string | null;
  readonly childInstanceId: string | null;
  readonly parentBodyId: string | null;
  readonly childBodyId: string | null;
  /** How the world anchor was determined (`snap_midpoint` is exact; `body_pose` / `design_pose` / `origin_fallback` degrade cleanly). */
  readonly resolutionSource: "snap_midpoint" | "body_pose" | "design_pose" | "origin_fallback";
}

/**
 * Normalized record of one `BreakEvent` extracted from the run stream.
 * Preserves exact SI force values (`load`, `threshold`, N), tick, simulated time, and joint/body linkage.
 */
export interface RecordedBreakEvent {
  /** Deterministic stable ID: `break:<joint>@<tick>`. */
  readonly id: string;
  readonly kind: "break";
  readonly reason: "over_threshold";
  readonly causeLabelKo: typeof BREAK_CAUSE_OVER_THRESHOLD_KO;
  readonly jointId: string;
  readonly jointKind: Joint["kind"] | null;
  readonly tick: number;
  readonly simTimeS: number;
  readonly loadN: number;
  readonly thresholdN: number;
  /** Ratio `loadN / thresholdN` (always > 1 for a valid `BreakEvent`). */
  readonly loadRatio: number;
  /** Relative overshoot `(loadN - thresholdN) / thresholdN` (e.g. `0.15` = +15 % over threshold). */
  readonly overshootFraction: number;
  /** True when `overshootFraction > BREAK_LOAD_OVERSHOOT_LIMIT` (10 %, `breaks.py::TimestepSensitivity`). */
  readonly exceedsSpreadLimit: boolean;
  readonly location: ResolvedJointBreakLocation;
  /** Released rigid body ID(s) that became free debris after this joint broke (X-04b / X-13). */
  readonly releasedBodyIds: readonly string[];
  /** Formatted SI summary string, e.g. `"31.8 N / 19.6 N (1.62x)"`. */
  readonly formattedLoadSummary: string;
}

/** Timeline marker entry (`X-04c` DoD: "타임라인 표식과 뷰포트 강조, 하중과 임계 수치"). */
export interface BreakTimelineMarker {
  readonly id: string;
  readonly eventId: string;
  readonly jointId: string;
  readonly tick: number;
  readonly simTimeS: number;
  /** Normalized horizontal position along the run timeline in `[0, 1]`. */
  readonly normalizedPosition: number;
  readonly loadN: number;
  readonly thresholdN: number;
  readonly loadRatio: number;
  readonly exceedsSpreadLimit: boolean;
  readonly selected: boolean;
  readonly colorToken: BreakEffectTokenName;
  readonly badgeText: string;
  readonly tooltipKo: string;
  readonly ariaLabelKo: string;
}

/** One radial tick segment of the break flash reticle (pure screen-space vector graphic). */
export interface BreakFlashSpike {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

/**
 * Screen-space break flash marker rendered at the exact joint break world position.
 * Active for `0 <= (currentSimTimeS - breakSimTimeS) <= flashDurationS`, or pinned as a
 * persistent viewport highlight (`phase: "highlighted"`) when selected on the timeline.
 */
export interface BreakFlashMarker {
  readonly id: string;
  readonly eventId: string;
  readonly jointId: string;
  readonly tick: number;
  readonly simTimeS: number;
  readonly ageS: number;
  /** Normalized progress in `[0, 1]` through `flashDurationS` (`0` at break instant, `1` after expiry). */
  readonly progress: number;
  /** Visual intensity in `[0, 1]` (peaks at break instant, decays smoothly; never zero while pinned). */
  readonly intensity: number;
  readonly phase: "flash" | "highlighted";
  readonly selected: boolean;
  readonly worldPosition: WorldPosition;
  readonly screenPosition: ProjectedPoint;
  readonly visible: boolean;
  readonly coreRadiusPx: number;
  readonly ringRadiusPx: number;
  readonly spikes: readonly BreakFlashSpike[];
  readonly strokeToken: BreakEffectTokenName;
  readonly coreFillToken: BreakEffectTokenName;
  readonly loadN: number;
  readonly thresholdN: number;
  readonly loadRatio: number;
  readonly exceedsSpreadLimit: boolean;
  readonly labelPrimaryKo: string;
  readonly labelSecondaryKo: string;
  readonly honestL0BadgeKo: typeof BREAK_VISUAL_L0_SHORT_LABEL;
}

/** One world-space sample along a released debris body's simulated trajectory (X-13). */
export interface DebrisTrajectorySample {
  readonly tick: number;
  readonly simTimeS: number;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  /** Finite-difference speed [m/s] derived strictly from recorded simulation frames. */
  readonly speedMS: number;
}

/**
 * Recorded debris trajectory for one released body from break tick onward (X-13: never culled).
 * Strictly derived from actual engine `Frame.poses` — never extrapolates or alters physics.
 */
export interface DebrisTrajectoryTrack {
  readonly bodyId: string;
  readonly sourceEventId: string;
  readonly sourceJointId: string;
  readonly breakTick: number;
  readonly breakSimTimeS: number;
  readonly samples: readonly DebrisTrajectorySample[];
  /** Total path length [m] travelled by this debris body since break. */
  readonly pathLengthM: number;
  /** Peak finite-difference speed [m/s] observed in recorded samples. */
  readonly peakSpeedMS: number;
  /** Current (latest) world position [m]. */
  readonly latestPosition: WorldPosition;
  /** Current (latest) finite-difference speed [m/s]. */
  readonly latestSpeedMS: number;
}

/** Screen-space projected polyline + head marker for one released debris body. */
export interface ProjectedDebrisTrajectory {
  readonly bodyId: string;
  readonly sourceEventId: string;
  readonly sourceJointId: string;
  readonly breakTick: number;
  readonly breakSimTimeS: number;
  readonly sampleCount: number;
  /** SVG `<polyline points="...">` coordinate string for visible projected segments. */
  readonly polylinePoints: string;
  /** SVG `<path d="...">` string (handles visibility breaks cleanly with `M`/`L`). */
  readonly svgPathD: string;
  readonly projectedPoints: readonly ProjectedPoint[];
  readonly headPoint: ProjectedPoint | null;
  readonly visible: boolean;
  readonly pathLengthM: number;
  readonly latestSpeedMS: number;
  readonly peakSpeedMS: number;
  readonly strokeToken: BreakEffectTokenName;
  readonly headFillToken: BreakEffectTokenName;
  readonly selected: boolean;
  readonly labelKo: string;
}

/**
 * Renderer-agnostic, Web Audio-ready descriptor for a mechanical joint-snap sound cue.
 * Purely deterministic and proportional to `load / threshold` — never synthesizes explosions.
 */
export type BreakSoundProfile = "snap_light" | "snap_medium" | "snap_heavy";

export interface BreakSoundCueDescriptor {
  readonly id: string;
  readonly eventId: string;
  readonly jointId: string;
  readonly tick: number;
  readonly simTimeS: number;
  readonly profile: BreakSoundProfile;
  /** Deterministic waveform family for procedural mechanical click/snap synthesis. */
  readonly waveform: "triangle" | "sawtooth";
  /** Fundamental resonant snap frequency [Hz] (higher for light pins, lower for heavy loads). */
  readonly baseFrequencyHz: number;
  /** Pitch sweep end frequency [Hz] over `durationMs`. */
  readonly endFrequencyHz: number;
  /** Filtered noise burst center frequency [Hz] representing mechanical shear click. */
  readonly clickFilterHz: number;
  /** Short cue duration [ms] (mechanical snap, never a prolonged explosion rumble). */
  readonly durationMs: number;
  /** Gain in `[0, 1]` (`0` when `soundEnabled === false`). */
  readonly gain: number;
  /** Normalized stereo pan hint in `[-1, 1]` derived from viewport screen X (`0` if off-screen). */
  readonly pan: number;
  /** True when muted (`gain === 0`). */
  readonly muted: boolean;
  readonly loadN: number;
  readonly thresholdN: number;
  readonly loadRatio: number;
  readonly descriptionKo: string;
  /** Honest L0 badge stating this cue is a synthetic UI indicator, not acoustic physics simulation. */
  readonly honestCueNoticeKo: string;
}

/** Honest L0 & engine model label bundle attached to every break overlay frame. */
export interface BreakHonestLabels {
  /** Evidence tier of visual/audio break cues (always `"L0"` — presentation only, never verdict). */
  readonly evidenceLevel: "L0";
  /** Non-dismissible L0 visual/audio cue honesty banner. */
  readonly visualL0Label: typeof BREAK_VISUAL_L0_LABEL;
  /** Compact L0 badge for tight HUD space. */
  readonly visualL0ShortLabel: typeof BREAK_VISUAL_L0_SHORT_LABEL;
  /** Engine simplified-model label (`breaks.py::BREAK_LABEL`). */
  readonly modelLabel: typeof BREAK_MODEL_LABEL;
  /** True when the run stream explicitly carried `BREAK_MODEL_LABEL` in `run_started.model_labels`. */
  readonly modelLabelFromEngine: boolean;
  /** Timestep-sensitivity weak-evidence labels from `run_ended.labels` or load-overshoot checks. */
  readonly timestepSensitivityLabels: readonly string[];
  /** True when any timestep-sensitivity warning or >10 % load overshoot is present. */
  readonly isWeakEvidence: boolean;
  /** Explicit list of physical phenomena NOT modeled by Kinetra's break model. */
  readonly outOfModelItems: readonly BreakOutOfModelItem[];
  /** Always `false`: honesty labels may never be hidden or dismissed (V1). */
  readonly dismissible: false;
  /** Always `null`: break overlays NEVER emit a verdict (V1 / F6). */
  readonly verdict: null;
}

/** Complete immutable state of break events & debris trajectories accumulated over a run stream. */
export interface BreakEffectsState {
  readonly runId: string | null;
  readonly timestepS: number | null;
  readonly durationS: number;
  readonly latestTick: number | null;
  readonly latestSimTimeS: number;
  readonly bodies: readonly BodyRef[];
  readonly instanceToBody: Readonly<Record<string, string>>;
  readonly modelLabels: readonly string[];
  readonly endLabels: readonly string[];
  readonly events: readonly RecordedBreakEvent[];
  readonly eventsById: Readonly<Record<string, RecordedBreakEvent>>;
  readonly debrisTracks: Readonly<Record<string, DebrisTrajectoryTrack>>;
  /** Count of ignored `SeparationEvent` records (tracked so callers can verify X-08 exclusion). */
  readonly ignoredSeparationCount: number;
}

/** Complete projected overlay frame ready for SVG / HUD / timeline / audio dispatch. */
export interface BreakEffectsOverlayFrame {
  readonly runId: string | null;
  readonly currentSimTimeS: number;
  readonly currentTick: number | null;
  readonly totalBreakCount: number;
  readonly activeFlashMarkers: readonly BreakFlashMarker[];
  readonly projectedDebris: readonly ProjectedDebrisTrajectory[];
  readonly timelineMarkers: readonly BreakTimelineMarker[];
  readonly triggeredSoundCues: readonly BreakSoundCueDescriptor[];
  readonly selectedEventId: string | null;
  readonly highlightedJointIds: readonly string[];
  readonly highlightedBodyIds: readonly string[];
  readonly labels: BreakHonestLabels;
  /** Explicit invariant flag confirming presentation never mutates simulation trajectories (V4 / C6). */
  readonly trajectoryUnchanged: true;
}

/** Pure SVG primitive bundle emitted by `buildBreakOverlaySvgPrimitives` for direct viewport rendering. */
export interface BreakOverlaySvgLine {
  readonly id: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly strokeToken: BreakEffectTokenName;
  readonly opacity: number;
}

export interface BreakOverlaySvgCircle {
  readonly id: string;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly strokeToken: BreakEffectTokenName;
  readonly fillToken: BreakEffectTokenName | "none";
  readonly opacity: number;
  readonly dashed: boolean;
}

export interface BreakOverlaySvgPath {
  readonly id: string;
  readonly bodyId: string;
  readonly d: string;
  readonly strokeToken: BreakEffectTokenName;
  readonly opacity: number;
}

export interface BreakOverlaySvgLabel {
  readonly id: string;
  readonly eventId: string;
  readonly x: number;
  readonly y: number;
  readonly primaryText: string;
  readonly secondaryText: string;
  readonly badgeText: string;
  readonly textToken: BreakEffectTokenName;
  readonly borderToken: BreakEffectTokenName;
}

export interface BreakOverlaySvgPrimitives {
  readonly paths: readonly BreakOverlaySvgPath[];
  readonly circles: readonly BreakOverlaySvgCircle[];
  readonly lines: readonly BreakOverlaySvgLine[];
  readonly labels: readonly BreakOverlaySvgLabel[];
}

/** Minimal Web Audio-like sink interface for dispatching `BreakSoundCueDescriptor` without DOM globals. */
export interface BreakSoundSink {
  playBreakCue(cue: BreakSoundCueDescriptor): void;
}

export const BREAK_SOUND_L0_NOTICE_KO =
  "L0 합성 효과음 표식(음향 물리 시뮬레이션 아님)" as const;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/** Format a force magnitude [N] cleanly with SI unit `N`. */
export function formatForceN(valueN: number): string {
  if (!Number.isFinite(valueN) || valueN < 0) return "0 N";
  if (valueN >= 1000) return `${valueN.toFixed(0)} N`;
  if (valueN >= 100) return `${valueN.toFixed(1)} N`;
  if (valueN >= 10) return `${valueN.toFixed(1)} N`;
  return `${valueN.toFixed(2)} N`;
}

/** Format simulated time [s] cleanly with SI unit `s`. */
export function formatSimTimeS(simTimeS: number): string {
  if (!Number.isFinite(simTimeS) || simTimeS < 0) return "0.000 s";
  return `${simTimeS.toFixed(3)} s`;
}

/** Format a break load/threshold pair with overload multiplier. */
export function formatBreakLoadSummary(loadN: number, thresholdN: number): string {
  const safeThreshold = Number.isFinite(thresholdN) && thresholdN > 0 ? thresholdN : 0;
  const ratio = safeThreshold > 0 ? loadN / safeThreshold : 0;
  const ratioText = safeThreshold > 0 ? `${ratio.toFixed(2)}x` : "—";
  return `${formatForceN(loadN)} / ${formatForceN(safeThreshold)} (${ratioText})`;
}

// ---------------------------------------------------------------------------
// Joint break location & body linkage resolution
// ---------------------------------------------------------------------------

function mergeConfig(overrides?: Partial<BreakEffectsConfig>): BreakEffectsConfig {
  if (!overrides) return DEFAULT_BREAK_EFFECTS_CONFIG;
  return {
    flashDurationS:
      overrides.flashDurationS !== undefined &&
      Number.isFinite(overrides.flashDurationS) &&
      overrides.flashDurationS > 0
        ? overrides.flashDurationS
        : DEFAULT_BREAK_EFFECTS_CONFIG.flashDurationS,
    flashMinRadiusPx:
      overrides.flashMinRadiusPx !== undefined &&
      Number.isFinite(overrides.flashMinRadiusPx) &&
      overrides.flashMinRadiusPx > 0
        ? overrides.flashMinRadiusPx
        : DEFAULT_BREAK_EFFECTS_CONFIG.flashMinRadiusPx,
    flashMaxRadiusPx:
      overrides.flashMaxRadiusPx !== undefined &&
      Number.isFinite(overrides.flashMaxRadiusPx) &&
      overrides.flashMaxRadiusPx > 0
        ? overrides.flashMaxRadiusPx
        : DEFAULT_BREAK_EFFECTS_CONFIG.flashMaxRadiusPx,
    flashSpikeCount:
      overrides.flashSpikeCount !== undefined && Number.isFinite(overrides.flashSpikeCount)
        ? Math.max(0, Math.min(16, Math.round(overrides.flashSpikeCount)))
        : DEFAULT_BREAK_EFFECTS_CONFIG.flashSpikeCount,
    flashSpikeLengthPx:
      overrides.flashSpikeLengthPx !== undefined &&
      Number.isFinite(overrides.flashSpikeLengthPx) &&
      overrides.flashSpikeLengthPx >= 0
        ? overrides.flashSpikeLengthPx
        : DEFAULT_BREAK_EFFECTS_CONFIG.flashSpikeLengthPx,
    debrisTrailWindowS:
      overrides.debrisTrailWindowS === undefined
        ? DEFAULT_BREAK_EFFECTS_CONFIG.debrisTrailWindowS
        : overrides.debrisTrailWindowS === null
          ? null
          : Number.isFinite(overrides.debrisTrailWindowS) && overrides.debrisTrailWindowS > 0
            ? overrides.debrisTrailWindowS
            : null,
    maxDebrisTrailPoints:
      overrides.maxDebrisTrailPoints !== undefined &&
      Number.isFinite(overrides.maxDebrisTrailPoints)
        ? Math.max(2, Math.round(overrides.maxDebrisTrailPoints))
        : DEFAULT_BREAK_EFFECTS_CONFIG.maxDebrisTrailPoints,
    minDebrisSampleStepM:
      overrides.minDebrisSampleStepM !== undefined &&
      Number.isFinite(overrides.minDebrisSampleStepM) &&
      overrides.minDebrisSampleStepM >= 0
        ? overrides.minDebrisSampleStepM
        : DEFAULT_BREAK_EFFECTS_CONFIG.minDebrisSampleStepM,
    soundEnabled:
      overrides.soundEnabled !== undefined
        ? overrides.soundEnabled
        : DEFAULT_BREAK_EFFECTS_CONFIG.soundEnabled,
    soundMasterGain:
      overrides.soundMasterGain !== undefined && Number.isFinite(overrides.soundMasterGain)
        ? clamp(overrides.soundMasterGain, 0, 1)
        : DEFAULT_BREAK_EFFECTS_CONFIG.soundMasterGain,
  };
}

function buildInstanceToBodyMap(bodies: readonly BodyRef[]): Readonly<Record<string, string>> {
  const map: Record<string, string> = {};
  for (const body of bodies) {
    for (const instId of body.instances) {
      map[instId] = body.id;
    }
  }
  return map;
}

function resolveSnapWorldPosition(
  project: Project,
  instanceId: string,
  snapPointId: string,
  poseByBody: ReadonlyMap<string, BodyPose>,
  instanceToBody: Readonly<Record<string, string>>,
): WorldPosition | null {
  const instances = project.design?.instances ?? [];
  const parts = project.design?.parts ?? [];
  const inst = instances.find((entry) => entry.id === instanceId);
  if (!inst) return null;
  const part = parts.find((entry) => entry.id === inst.part);
  if (!part) return null;
  const snap = (part.snap_points ?? []).find((sp) => sp.id === snapPointId);
  if (!snap) return null;

  const params = resolveParameterMap(part, inst.parameters);
  const localPos: Vec3 = {
    x: evaluateAxisExpr(snap.position.x, params),
    y: evaluateAxisExpr(snap.position.y, params),
    z: evaluateAxisExpr(snap.position.z, params),
  };

  const bodyId = instanceToBody[instanceId];
  const livePose = bodyId ? poseByBody.get(bodyId) : undefined;
  const basePos = livePose ? livePose.position : inst.pose.position;
  const baseQuat = normalizeQuat(livePose ? livePose.orientation : inst.pose.orientation);

  return add3(basePos, rotateVec3ByQuat(localPos, baseQuat));
}

/**
 * Resolve the world-space anchor and parent/child bodies of a broken joint at the break frame.
 *
 * Resolution priority:
 * 1. Midpoint of the joint's `a` and `b` snap points evaluated at the live frame's body poses.
 * 2. Live pose of the child body (or parent body if child pose absent).
 * 3. Design-time midpoint of `a` and `b` instance poses from `Project`.
 * 4. World origin `(0, 0, 0)` fallback when neither project nor body poses reference the joint.
 */
export function resolveJointBreakLocation(params: {
  readonly jointId: string;
  readonly project?: Project | null;
  readonly framePoses?: readonly BodyPose[];
  readonly instanceToBody?: Readonly<Record<string, string>>;
}): ResolvedJointBreakLocation {
  const { jointId, project = null, framePoses = [], instanceToBody = {} } = params;
  const poseByBody = new Map<string, BodyPose>();
  for (const pose of framePoses) {
    poseByBody.set(pose.body, pose);
  }

  const joint = (project?.design?.joints ?? []).find((j) => j.id === jointId) ?? null;
  const parentInstanceId = joint?.a.instance ?? null;
  const childInstanceId = joint?.b.instance ?? null;
  const parentBodyId = parentInstanceId ? (instanceToBody[parentInstanceId] ?? parentInstanceId) : null;
  const childBodyId = childInstanceId ? (instanceToBody[childInstanceId] ?? childInstanceId) : null;

  if (project && joint) {
    const snapA = resolveSnapWorldPosition(
      project,
      joint.a.instance,
      joint.a.snap_point,
      poseByBody,
      instanceToBody,
    );
    const snapB = resolveSnapWorldPosition(
      project,
      joint.b.instance,
      joint.b.snap_point,
      poseByBody,
      instanceToBody,
    );
    if (snapA && snapB) {
      return {
        jointId,
        jointKind: joint.kind,
        worldPosition: scale3(add3(snapA, snapB), 0.5),
        parentInstanceId,
        childInstanceId,
        parentBodyId,
        childBodyId,
        resolutionSource: "snap_midpoint",
      };
    }
    if (snapB || snapA) {
      return {
        jointId,
        jointKind: joint.kind,
        worldPosition: snapB ?? snapA!,
        parentInstanceId,
        childInstanceId,
        parentBodyId,
        childBodyId,
        resolutionSource: "snap_midpoint",
      };
    }
  }

  const childPose = childBodyId ? poseByBody.get(childBodyId) : undefined;
  const parentPose = parentBodyId ? poseByBody.get(parentBodyId) : undefined;
  if (childPose && parentPose) {
    return {
      jointId,
      jointKind: joint?.kind ?? null,
      worldPosition: scale3(add3(parentPose.position, childPose.position), 0.5),
      parentInstanceId,
      childInstanceId,
      parentBodyId,
      childBodyId,
      resolutionSource: "body_pose",
    };
  }
  if (childPose || parentPose) {
    const pose = childPose ?? parentPose!;
    return {
      jointId,
      jointKind: joint?.kind ?? null,
      worldPosition: { ...pose.position },
      parentInstanceId,
      childInstanceId,
      parentBodyId,
      childBodyId,
      resolutionSource: "body_pose",
    };
  }

  if (project && joint) {
    const instances = project.design?.instances ?? [];
    const instA = instances.find((i) => i.id === joint.a.instance);
    const instB = instances.find((i) => i.id === joint.b.instance);
    if (instA && instB) {
      return {
        jointId,
        jointKind: joint.kind,
        worldPosition: scale3(add3(instA.pose.position, instB.pose.position), 0.5),
        parentInstanceId,
        childInstanceId,
        parentBodyId,
        childBodyId,
        resolutionSource: "design_pose",
      };
    }
    if (instB || instA) {
      const inst = instB ?? instA!;
      return {
        jointId,
        jointKind: joint.kind,
        worldPosition: { ...inst.pose.position },
        parentInstanceId,
        childInstanceId,
        parentBodyId,
        childBodyId,
        resolutionSource: "design_pose",
      };
    }
  }

  return {
    jointId,
    jointKind: joint?.kind ?? null,
    worldPosition: { ...ZERO_VEC3 },
    parentInstanceId,
    childInstanceId,
    parentBodyId,
    childBodyId,
    resolutionSource: "origin_fallback",
  };
}

/**
 * Collect the rigid body IDs released into free debris when `jointId` breaks.
 * Walks the child subtree of `jointId` in `Project.design.joints` so all downstream
 * bodies attached to the broken joint are tracked as debris (matches `breaks.py::release`).
 */
export function resolveReleasedDebrisBodyIds(params: {
  readonly jointId: string;
  readonly project?: Project | null;
  readonly instanceToBody?: Readonly<Record<string, string>>;
  readonly framePoses?: readonly BodyPose[];
}): readonly string[] {
  const { jointId, project = null, instanceToBody = {}, framePoses = [] } = params;
  const joints = project?.design?.joints ?? [];
  const broken = joints.find((j) => j.id === jointId);
  if (!broken) {
    // Fallback if project lacks the joint definition: match any pose whose body id equals jointId
    const direct = framePoses.find((p) => p.body === jointId);
    return direct ? [direct.body] : [];
  }

  const childrenByParent = new Map<string, string[]>();
  for (const j of joints) {
    if (j.id === jointId) continue;
    const list = childrenByParent.get(j.a.instance) ?? [];
    list.push(j.b.instance);
    childrenByParent.set(j.a.instance, list);
  }

  const visitedInstances = new Set<string>();
  const queue: string[] = [broken.b.instance];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (visitedInstances.has(curr)) continue;
    visitedInstances.add(curr);
    for (const child of childrenByParent.get(curr) ?? []) {
      if (!visitedInstances.has(child)) {
        queue.push(child);
      }
    }
  }

  const knownBodies = new Set(framePoses.map((p) => p.body));
  const bodyIds: string[] = [];
  const seenBodies = new Set<string>();
  for (const instId of visitedInstances) {
    const bodyId = instanceToBody[instId] ?? instId;
    if (seenBodies.has(bodyId)) continue;
    if (knownBodies.size === 0 || knownBodies.has(bodyId) || instId in instanceToBody) {
      seenBodies.add(bodyId);
      bodyIds.push(bodyId);
    }
  }
  return bodyIds;
}

// ---------------------------------------------------------------------------
// State lifecycle & stream ingestion
// ---------------------------------------------------------------------------

/** Create a clean, empty break-effects accumulator for a new or idle run. */
export function createBreakEffectsState(started?: RunStarted | null): BreakEffectsState {
  if (!started) {
    return {
      runId: null,
      timestepS: null,
      durationS: 0,
      latestTick: null,
      latestSimTimeS: 0,
      bodies: [],
      instanceToBody: {},
      modelLabels: [],
      endLabels: [],
      events: [],
      eventsById: {},
      debrisTracks: {},
      ignoredSeparationCount: 0,
    };
  }
  return {
    runId: started.run_id,
    timestepS: started.timestep_s,
    durationS: 0,
    latestTick: null,
    latestSimTimeS: 0,
    bodies: started.bodies.map((b) => ({ id: b.id, instances: [...b.instances] })),
    instanceToBody: buildInstanceToBodyMap(started.bodies),
    modelLabels: [...(started.model_labels ?? [])],
    endLabels: [],
    events: [],
    eventsById: {},
    debrisTracks: {},
    ignoredSeparationCount: 0,
  };
}

/** Type guard: strictly identifies `BreakEvent` (`kind: "break"`, `reason: "over_threshold"`). */
export function isBreakEvent(
  event: NonNullable<Frame["events"]>[number],
): event is BreakEvent {
  return event.kind === "break" && event.reason === "over_threshold";
}

/** Type guard: identifies intended `SeparationEvent` (X-08, never treated as a break). */
export function isSeparationEvent(
  event: NonNullable<Frame["events"]>[number],
): event is SeparationEvent {
  return event.kind === "separation" && event.reason === "intended_separation";
}

function appendDebrisSample(
  track: DebrisTrajectoryTrack,
  pose: BodyPose,
  tick: number,
  simTimeS: number,
  config: BreakEffectsConfig,
): DebrisTrajectoryTrack {
  const prev = track.samples[track.samples.length - 1];
  if (prev && prev.tick === tick) {
    return track;
  }

  const dist = prev ? distance3(prev.position, pose.position) : 0;
  const dt = prev ? Math.max(0, simTimeS - prev.simTimeS) : 0;
  const speedMS = dt > 1e-12 ? dist / dt : 0;

  // Keep first sample (break instant) and any sample that moved past min step or changed velocity noticeably
  if (
    prev &&
    track.samples.length > 1 &&
    dist < config.minDebrisSampleStepM &&
    Math.abs(speedMS - prev.speedMS) < 1e-3
  ) {
    return {
      ...track,
      latestPosition: { ...pose.position },
      latestSpeedMS: speedMS,
    };
  }

  const nextSample: DebrisTrajectorySample = {
    tick,
    simTimeS,
    position: { ...pose.position },
    orientation: normalizeQuat(pose.orientation),
    speedMS,
  };

  let nextSamples = [...track.samples, nextSample];
  if (nextSamples.length > config.maxDebrisTrailPoints) {
    // Preserve the initial break point (index 0) and keep the most recent tail
    const keepTail = config.maxDebrisTrailPoints - 1;
    nextSamples = [nextSamples[0]!, ...nextSamples.slice(nextSamples.length - keepTail)];
  }

  return {
    ...track,
    samples: nextSamples,
    pathLengthM: track.pathLengthM + dist,
    peakSpeedMS: Math.max(track.peakSpeedMS, speedMS),
    latestPosition: { ...pose.position },
    latestSpeedMS: speedMS,
  };
}

/**
 * Purely ingest one incoming `Frame` from the engine run stream.
 *
 * - Extracts every `BreakEvent` (`kind: "break"`, `reason: "over_threshold"`).
 * - Explicitly ignores `SeparationEvent` (`kind: "separation"`, X-08), counting it for verification.
 * - Starts tracking released debris body trajectories from the break tick forward (X-13).
 * - Deduplicates repeated deliveries of the same `(joint, tick)` idempotently.
 * - NEVER mutates `state`, `frame`, or `project`.
 */
export function ingestRunFrameForBreakEffects(
  state: BreakEffectsState,
  frame: Frame,
  project?: Project | null,
  configOverrides?: Partial<BreakEffectsConfig>,
): {
  readonly state: BreakEffectsState;
  readonly newlyRecordedEvents: readonly RecordedBreakEvent[];
} {
  const config = mergeConfig(configOverrides);
  const frameEvents = frame.events ?? [];
  const poseByBody = new Map<string, BodyPose>();
  for (const pose of frame.poses) {
    poseByBody.set(pose.body, pose);
  }

  const newlyRecordedEvents: RecordedBreakEvent[] = [];
  const nextEvents = [...state.events];
  const nextEventsById: Record<string, RecordedBreakEvent> = { ...state.eventsById };
  const nextTracks: Record<string, DebrisTrajectoryTrack> = { ...state.debrisTracks };
  let ignoredSeparationCount = state.ignoredSeparationCount;

  // Compute exact event sim time using run timestep if available, else fall back to frame.sim_time_s.
  const computeEventSimTime = (eventTick: number): number => {
    if (state.timestepS !== null && state.timestepS > 0) {
      return eventTick * state.timestepS;
    }
    return frame.sim_time_s;
  };

  for (const ev of frameEvents) {
    if (isSeparationEvent(ev)) {
      ignoredSeparationCount += 1;
      continue;
    }
    if (!isBreakEvent(ev)) continue;

    const eventId = `break:${ev.joint}@${ev.tick}`;
    if (eventId in nextEventsById) continue;

    const loadN = Math.max(0, ev.load.value);
    const thresholdN = Math.max(0, ev.threshold.value);
    const loadRatio = thresholdN > 0 ? loadN / thresholdN : 0;
    const overshootFraction = thresholdN > 0 ? Math.max(0, (loadN - thresholdN) / thresholdN) : 0;
    const exceedsSpreadLimit = overshootFraction > BREAK_LOAD_OVERSHOOT_LIMIT;
    const eventSimTimeS = computeEventSimTime(ev.tick);

    const location = resolveJointBreakLocation({
      jointId: ev.joint,
      project,
      framePoses: frame.poses,
      instanceToBody: state.instanceToBody,
    });

    const releasedBodyIds = resolveReleasedDebrisBodyIds({
      jointId: ev.joint,
      project,
      instanceToBody: state.instanceToBody,
      framePoses: frame.poses,
    });

    const record: RecordedBreakEvent = {
      id: eventId,
      kind: "break",
      reason: "over_threshold",
      causeLabelKo: BREAK_CAUSE_OVER_THRESHOLD_KO,
      jointId: ev.joint,
      jointKind: location.jointKind,
      tick: ev.tick,
      simTimeS: eventSimTimeS,
      loadN,
      thresholdN,
      loadRatio,
      overshootFraction,
      exceedsSpreadLimit,
      location,
      releasedBodyIds,
      formattedLoadSummary: formatBreakLoadSummary(loadN, thresholdN),
    };

    nextEvents.push(record);
    nextEventsById[eventId] = record;
    newlyRecordedEvents.push(record);

    for (const bodyId of releasedBodyIds) {
      if (bodyId in nextTracks) continue;
      const bodyPose = poseByBody.get(bodyId);
      const initialPos = bodyPose ? { ...bodyPose.position } : { ...location.worldPosition };
      const initialQuat = bodyPose ? normalizeQuat(bodyPose.orientation) : IDENTITY_QUAT;
      nextTracks[bodyId] = {
        bodyId,
        sourceEventId: eventId,
        sourceJointId: ev.joint,
        breakTick: ev.tick,
        breakSimTimeS: eventSimTimeS,
        samples: [
          {
            tick: frame.tick,
            simTimeS: frame.sim_time_s,
            position: initialPos,
            orientation: initialQuat,
            speedMS: 0,
          },
        ],
        pathLengthM: 0,
        peakSpeedMS: 0,
        latestPosition: initialPos,
        latestSpeedMS: 0,
      };
    }
  }

  // Update every active debris trajectory from the frame's live body poses (X-13: kept to run end)
  for (const [bodyId, track] of Object.entries(nextTracks)) {
    const pose = poseByBody.get(bodyId);
    if (!pose) continue;
    nextTracks[bodyId] = appendDebrisSample(track, pose, frame.tick, frame.sim_time_s, config);
  }

  // Keep events sorted deterministically by (tick, jointId)
  nextEvents.sort((a, b) => a.tick - b.tick || a.jointId.localeCompare(b.jointId));

  const latestSimTimeS = Math.max(state.latestSimTimeS, frame.sim_time_s);
  const durationS = Math.max(state.durationS, frame.sim_time_s);

  return {
    state: {
      ...state,
      runId: state.runId ?? frame.run_id,
      durationS,
      latestTick: state.latestTick === null ? frame.tick : Math.max(state.latestTick, frame.tick),
      latestSimTimeS,
      events: nextEvents,
      eventsById: nextEventsById,
      debrisTracks: nextTracks,
      ignoredSeparationCount,
    },
    newlyRecordedEvents,
  };
}

/** Attach `RunEnded` metadata (including `TimestepSensitivity` weak-evidence labels from `breaks.py`). */
export function applyRunEndedToBreakEffects(
  state: BreakEffectsState,
  ended: RunEnded,
): BreakEffectsState {
  return {
    ...state,
    runId: state.runId ?? ended.run_id,
    latestTick: state.latestTick === null ? ended.last_tick : Math.max(state.latestTick, ended.last_tick),
    endLabels: [...(ended.labels ?? [])],
  };
}

/** Convenience builder: process a whole recorded replay (`RunStarted` + `Frame[]` + optional `RunEnded`). */
export function buildBreakEffectsStateFromReplay(params: {
  readonly started?: RunStarted | null;
  readonly frames: readonly Frame[];
  readonly ended?: RunEnded | null;
  readonly project?: Project | null;
  readonly config?: Partial<BreakEffectsConfig>;
}): BreakEffectsState {
  let state = createBreakEffectsState(params.started);
  for (const frame of params.frames) {
    state = ingestRunFrameForBreakEffects(state, frame, params.project, params.config).state;
  }
  if (params.ended) {
    state = applyRunEndedToBreakEffects(state, params.ended);
  }
  return state;
}

// ---------------------------------------------------------------------------
// Honest L0 & engine model labels
// ---------------------------------------------------------------------------

/**
 * Build the honest L0 + simplified-model + weak-evidence label bundle for the current state.
 * Mirrors `breaks.py::BREAK_LABEL` and `breaks.py::TimestepSensitivity.label()`.
 */
export function buildBreakHonestLabels(state: BreakEffectsState): BreakHonestLabels {
  const modelLabelFromEngine = state.modelLabels.includes(BREAK_MODEL_LABEL);
  const sensitivityLabels: string[] = [];

  for (const label of state.endLabels) {
    if (label.startsWith(TIMESTEP_SENSITIVE_PREFIX) && !sensitivityLabels.includes(label)) {
      sensitivityLabels.push(label);
    }
  }

  // If the engine has not yet sent `run_ended`, still surface client-observed >10 % overshoot honestly.
  if (sensitivityLabels.length === 0) {
    const overshootReasons = state.events
      .filter((ev) => ev.exceedsSpreadLimit)
      .map(
        (ev) =>
          `파단 하중 초과 ${ev.jointId}: ${(ev.overshootFraction * 100).toFixed(1)}% > ${(BREAK_LOAD_OVERSHOOT_LIMIT * 100).toFixed(0)}%`,
      );
    if (overshootReasons.length > 0) {
      sensitivityLabels.push(
        `${TIMESTEP_SENSITIVE_PREFIX} (${overshootReasons.join("; ")}; docs/research/engine/break-timestep.md)`,
      );
    }
  }

  return {
    evidenceLevel: "L0",
    visualL0Label: BREAK_VISUAL_L0_LABEL,
    visualL0ShortLabel: BREAK_VISUAL_L0_SHORT_LABEL,
    modelLabel: BREAK_MODEL_LABEL,
    modelLabelFromEngine,
    timestepSensitivityLabels: sensitivityLabels,
    isWeakEvidence: sensitivityLabels.length > 0,
    outOfModelItems: BREAK_OUT_OF_MODEL_ITEMS,
    dismissible: false,
    verdict: null,
  };
}

// ---------------------------------------------------------------------------
// Visual marker, debris trajectory, timeline marker, and sound cue builders
// ---------------------------------------------------------------------------

/** Build a deterministic break flash marker in screen space for one recorded `BreakEvent`. */
export function buildBreakFlashMarker(params: {
  readonly event: RecordedBreakEvent;
  readonly currentSimTimeS: number;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly selected?: boolean;
  readonly config?: Partial<BreakEffectsConfig>;
}): BreakFlashMarker | null {
  const { event, currentSimTimeS, camera, viewport, selected = false } = params;
  const config = mergeConfig(params.config);
  const ageS = currentSimTimeS - event.simTimeS;

  if (ageS < -1e-9 && !selected) {
    return null;
  }

  const inFlashWindow = ageS >= -1e-9 && ageS <= config.flashDurationS;
  if (!inFlashWindow && !selected) {
    return null;
  }

  const clampedAgeS = Math.max(0, ageS);
  const progress = clamp(clampedAgeS / config.flashDurationS, 0, 1);
  // Smooth ease-out decay during flash; steady visible highlight when pinned on timeline
  const intensity = inFlashWindow ? Math.pow(1 - progress, 1.5) : 0.65;
  const phase: BreakFlashMarker["phase"] = inFlashWindow ? "flash" : "highlighted";

  const screenPosition = projectWorldToScreen(event.location.worldPosition, camera, viewport);
  const ringRadiusPx = inFlashWindow
    ? config.flashMinRadiusPx + (config.flashMaxRadiusPx - config.flashMinRadiusPx) * Math.sqrt(progress)
    : config.flashMinRadiusPx + 6;
  const coreRadiusPx = inFlashWindow
    ? Math.max(3, 6 * (1 - 0.5 * progress))
    : 5;

  const spikes: BreakFlashSpike[] = [];
  if (screenPosition.visible && config.flashSpikeCount > 0) {
    const innerR = ringRadiusPx + 2;
    const spikeLen = config.flashSpikeLengthPx * Math.max(0.35, intensity);
    const outerR = innerR + spikeLen;
    for (let i = 0; i < config.flashSpikeCount; i += 1) {
      const angle = (i / config.flashSpikeCount) * Math.PI * 2 + Math.PI / 6;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      spikes.push({
        x1: screenPosition.x + cosA * innerR,
        y1: screenPosition.y + sinA * innerR,
        x2: screenPosition.x + cosA * outerR,
        y2: screenPosition.y + sinA * outerR,
      });
    }
  }

  const strokeToken: BreakEffectTokenName = event.exceedsSpreadLimit
    ? BREAK_EFFECT_TOKENS.weakEvidenceStroke
    : BREAK_EFFECT_TOKENS.flashStroke;

  return {
    id: `flash:${event.id}`,
    eventId: event.id,
    jointId: event.jointId,
    tick: event.tick,
    simTimeS: event.simTimeS,
    ageS: clampedAgeS,
    progress,
    intensity,
    phase,
    selected,
    worldPosition: event.location.worldPosition,
    screenPosition,
    visible: screenPosition.visible,
    coreRadiusPx,
    ringRadiusPx,
    spikes,
    strokeToken,
    coreFillToken: BREAK_EFFECT_TOKENS.flashCoreFill,
    loadN: event.loadN,
    thresholdN: event.thresholdN,
    loadRatio: event.loadRatio,
    exceedsSpreadLimit: event.exceedsSpreadLimit,
    labelPrimaryKo: `파단 · ${event.jointId} (${BREAK_CAUSE_OVER_THRESHOLD_KO})`,
    labelSecondaryKo: `${event.formattedLoadSummary} · t=${formatSimTimeS(event.simTimeS)}`,
    honestL0BadgeKo: BREAK_VISUAL_L0_SHORT_LABEL,
  };
}

/** Project one debris trajectory track into screen-space polyline & SVG path up to `currentSimTimeS`. */
export function projectDebrisTrajectory(params: {
  readonly track: DebrisTrajectoryTrack;
  readonly currentSimTimeS: number;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly selected?: boolean;
  readonly config?: Partial<BreakEffectsConfig>;
}): ProjectedDebrisTrajectory | null {
  const { track, currentSimTimeS, camera, viewport, selected = false } = params;
  const config = mergeConfig(params.config);

  if (currentSimTimeS + 1e-9 < track.breakSimTimeS) {
    return null;
  }

  const minTimeS =
    config.debrisTrailWindowS !== null
      ? Math.max(track.breakSimTimeS, currentSimTimeS - config.debrisTrailWindowS)
      : track.breakSimTimeS;

  const activeSamples = track.samples.filter(
    (s) => s.simTimeS >= minTimeS - 1e-9 && s.simTimeS <= currentSimTimeS + 1e-9,
  );
  if (activeSamples.length === 0) {
    return null;
  }

  const projectedPoints = activeSamples.map((s) =>
    projectWorldToScreen(s.position, camera, viewport),
  );

  const visibleCoords: string[] = [];
  const pathSegments: string[] = [];
  let inRun = false;

  for (const pt of projectedPoints) {
    if (!pt.visible || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      inRun = false;
      continue;
    }
    const xStr = pt.x.toFixed(1);
    const yStr = pt.y.toFixed(1);
    visibleCoords.push(`${xStr},${yStr}`);
    pathSegments.push(`${inRun ? "L" : "M"}${xStr} ${yStr}`);
    inRun = true;
  }

  const lastProjected = projectedPoints[projectedPoints.length - 1] ?? null;
  const headPoint = lastProjected && lastProjected.visible ? lastProjected : null;
  const lastSample = activeSamples[activeSamples.length - 1]!;

  // Compute path length up to `currentSimTimeS`
  let pathLengthM = 0;
  let peakSpeedMS = 0;
  for (let i = 0; i < activeSamples.length; i += 1) {
    const curr = activeSamples[i]!;
    if (curr.speedMS > peakSpeedMS) peakSpeedMS = curr.speedMS;
    if (i > 0) {
      pathLengthM += distance3(activeSamples[i - 1]!.position, curr.position);
    }
  }

  return {
    bodyId: track.bodyId,
    sourceEventId: track.sourceEventId,
    sourceJointId: track.sourceJointId,
    breakTick: track.breakTick,
    breakSimTimeS: track.breakSimTimeS,
    sampleCount: activeSamples.length,
    polylinePoints: visibleCoords.join(" "),
    svgPathD: pathSegments.join(" "),
    projectedPoints,
    headPoint,
    visible: visibleCoords.length > 0,
    pathLengthM,
    latestSpeedMS: lastSample.speedMS,
    peakSpeedMS,
    strokeToken: selected ? BREAK_EFFECT_TOKENS.timelineMarkerSelected : BREAK_EFFECT_TOKENS.debrisStroke,
    headFillToken: BREAK_EFFECT_TOKENS.debrisHeadFill,
    selected,
    labelKo: `조각 ${track.bodyId} (${track.sourceJointId}) · ${lastSample.speedMS.toFixed(2)} m/s`,
  };
}

/** Build timeline markers for every recorded `BreakEvent` in the run. */
export function buildBreakTimelineMarkers(params: {
  readonly events: readonly RecordedBreakEvent[];
  readonly totalDurationS: number;
  readonly selectedEventId?: string | null;
}): readonly BreakTimelineMarker[] {
  const { events, totalDurationS, selectedEventId = null } = params;
  const safeDuration = Number.isFinite(totalDurationS) && totalDurationS > 0 ? totalDurationS : 0;

  return events.map((ev) => {
    const normalizedPosition =
      safeDuration > 0 ? clamp(ev.simTimeS / safeDuration, 0, 1) : 0;
    const selected = selectedEventId === ev.id;
    const weakSuffix = ev.exceedsSpreadLimit ? " · 시간 간격 민감" : "";

    return {
      id: `timeline:${ev.id}`,
      eventId: ev.id,
      jointId: ev.jointId,
      tick: ev.tick,
      simTimeS: ev.simTimeS,
      normalizedPosition,
      loadN: ev.loadN,
      thresholdN: ev.thresholdN,
      loadRatio: ev.loadRatio,
      exceedsSpreadLimit: ev.exceedsSpreadLimit,
      selected,
      colorToken: selected
        ? BREAK_EFFECT_TOKENS.timelineMarkerSelected
        : BREAK_EFFECT_TOKENS.timelineMarker,
      badgeText: `파단 ${ev.jointId}`,
      tooltipKo: `파단(${BREAK_CAUSE_OVER_THRESHOLD_KO}): ${ev.jointId} · t=${formatSimTimeS(ev.simTimeS)} (틱 ${ev.tick}) · ${ev.formattedLoadSummary}${weakSuffix}`,
      ariaLabelKo: `결합 ${ev.jointId} 파단, ${formatSimTimeS(ev.simTimeS)}, 하중 ${formatForceN(ev.loadN)}, 임계 ${formatForceN(ev.thresholdN)}`,
    };
  });
}

/**
 * Build a deterministic, Web Audio-ready sound cue descriptor for one `BreakEvent`.
 *
 * Acoustic mapping (presentation-only synthetic snap, NOT acoustic physics):
 * - Profile scales with `loadN` and `loadRatio`:
 *   - `snap_light` (< 50 N): crisp high-pitched click (1180 → 360 Hz, 90 ms)
 *   - `snap_medium` (50–500 N): mid mechanical snap (780 → 210 Hz, 130 ms)
 *   - `snap_heavy` (>= 500 N): heavier structural snap (460 → 120 Hz, 175 ms)
 * - Stereo pan follows the break location's horizontal screen coordinate (`[-1, 1]`).
 * - Muted (`soundEnabled: false`) produces `gain: 0, muted: true`.
 */
export function buildBreakSoundCueDescriptor(params: {
  readonly event: RecordedBreakEvent;
  readonly screenPosition?: ProjectedPoint | null;
  readonly viewport?: ViewportSize | null;
  readonly config?: Partial<BreakEffectsConfig>;
}): BreakSoundCueDescriptor {
  const { event, screenPosition = null, viewport = null } = params;
  const config = mergeConfig(params.config);

  const profile: BreakSoundProfile =
    event.loadN >= 500 ? "snap_heavy" : event.loadN >= 50 ? "snap_medium" : "snap_light";

  let baseFrequencyHz: number;
  let endFrequencyHz: number;
  let clickFilterHz: number;
  let durationMs: number;
  let waveform: "triangle" | "sawtooth";
  let baseGain: number;

  if (profile === "snap_heavy") {
    baseFrequencyHz = 460;
    endFrequencyHz = 120;
    clickFilterHz = 1400;
    durationMs = 175;
    waveform = "sawtooth";
    baseGain = 0.85;
  } else if (profile === "snap_medium") {
    baseFrequencyHz = 780;
    endFrequencyHz = 210;
    clickFilterHz = 2200;
    durationMs = 130;
    waveform = "triangle";
    baseGain = 0.65;
  } else {
    baseFrequencyHz = 1180;
    endFrequencyHz = 360;
    clickFilterHz = 3100;
    durationMs = 90;
    waveform = "triangle";
    baseGain = 0.45;
  }

  // Slight deterministic intensity boost for higher overload ratios, bounded to [0, 1]
  const overloadBoost = clamp((event.loadRatio - 1) * 0.15, 0, 0.15);
  const rawGain = config.soundEnabled
    ? clamp((baseGain + overloadBoost) * config.soundMasterGain, 0, 1)
    : 0;

  let pan = 0;
  if (screenPosition && screenPosition.visible && viewport && viewport.width > 0) {
    pan = clamp((screenPosition.x / viewport.width) * 2 - 1, -1, 1);
  }

  return {
    id: `sound:${event.id}`,
    eventId: event.id,
    jointId: event.jointId,
    tick: event.tick,
    simTimeS: event.simTimeS,
    profile,
    waveform,
    baseFrequencyHz,
    endFrequencyHz,
    clickFilterHz,
    durationMs,
    gain: rawGain,
    pan,
    muted: rawGain <= 0,
    loadN: event.loadN,
    thresholdN: event.thresholdN,
    loadRatio: event.loadRatio,
    descriptionKo: `결합 ${event.jointId} 파단 효과음 (${profile}, ${event.formattedLoadSummary})`,
    honestCueNoticeKo: BREAK_SOUND_L0_NOTICE_KO,
  };
}

/** Dispatch non-muted sound cues to an injected `BreakSoundSink`. Returns count played. */
export function dispatchBreakSoundCues(
  cues: readonly BreakSoundCueDescriptor[],
  sink: BreakSoundSink | null | undefined,
): number {
  if (!sink) return 0;
  let played = 0;
  for (const cue of cues) {
    if (cue.muted || cue.gain <= 0) continue;
    sink.playBreakCue(cue);
    played += 1;
  }
  return played;
}

// ---------------------------------------------------------------------------
// Complete overlay frame evaluation & SVG primitive projection
// ---------------------------------------------------------------------------

/**
 * Evaluate the complete break-effects visual/event overlay frame at `currentSimTimeS`.
 *
 * Pure & deterministic:
 * - Produces active flash markers, projected debris trajectories, timeline markers,
 *   sound cues triggered in `(previousSimTimeS, currentSimTimeS]`, and honest L0 labels.
 * - Never modifies simulation state or trajectories (`trajectoryUnchanged: true`).
 */
export function evaluateBreakEffectsOverlay(params: {
  readonly state: BreakEffectsState;
  readonly currentSimTimeS: number;
  readonly currentTick?: number | null;
  readonly previousSimTimeS?: number | null;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly selectedEventId?: string | null;
  readonly config?: Partial<BreakEffectsConfig>;
}): BreakEffectsOverlayFrame {
  const {
    state,
    currentSimTimeS,
    currentTick = state.latestTick,
    previousSimTimeS = null,
    camera,
    viewport,
    selectedEventId = null,
    config,
  } = params;

  const activeFlashMarkers: BreakFlashMarker[] = [];
  for (const ev of state.events) {
    const marker = buildBreakFlashMarker({
      event: ev,
      currentSimTimeS,
      camera,
      viewport,
      selected: selectedEventId === ev.id,
      config,
    });
    if (marker) {
      activeFlashMarkers.push(marker);
    }
  }

  const projectedDebris: ProjectedDebrisTrajectory[] = [];
  for (const track of Object.values(state.debrisTracks)) {
    const projected = projectDebrisTrajectory({
      track,
      currentSimTimeS,
      camera,
      viewport,
      selected: selectedEventId === track.sourceEventId,
      config,
    });
    if (projected) {
      projectedDebris.push(projected);
    }
  }
  projectedDebris.sort((a, b) => a.breakTick - b.breakTick || a.bodyId.localeCompare(b.bodyId));

  const totalDurationS = Math.max(state.durationS, currentSimTimeS);
  const timelineMarkers = buildBreakTimelineMarkers({
    events: state.events,
    totalDurationS,
    selectedEventId,
  });

  // Trigger sound cues only when stepping forward across an event's simTimeS
  const triggeredSoundCues: BreakSoundCueDescriptor[] = [];
  if (previousSimTimeS !== null && currentSimTimeS >= previousSimTimeS) {
    for (const ev of state.events) {
      const crossed =
        ev.simTimeS > previousSimTimeS + 1e-12 && ev.simTimeS <= currentSimTimeS + 1e-12;
      const atZeroStart =
        previousSimTimeS === 0 && currentSimTimeS === 0 && ev.simTimeS === 0;
      if (!crossed && !atZeroStart) continue;
      const screenPos = projectWorldToScreen(ev.location.worldPosition, camera, viewport);
      triggeredSoundCues.push(
        buildBreakSoundCueDescriptor({
          event: ev,
          screenPosition: screenPos,
          viewport,
          config,
        }),
      );
    }
  }

  const highlightedJointIds = Array.from(
    new Set(activeFlashMarkers.map((m) => m.jointId)),
  );
  const highlightedBodyIds = Array.from(
    new Set(
      activeFlashMarkers.flatMap((m) => {
        const ev = state.eventsById[m.eventId];
        return ev ? ev.releasedBodyIds : [];
      }),
    ),
  );

  return {
    runId: state.runId,
    currentSimTimeS,
    currentTick,
    totalBreakCount: state.events.length,
    activeFlashMarkers,
    projectedDebris,
    timelineMarkers,
    triggeredSoundCues,
    selectedEventId,
    highlightedJointIds,
    highlightedBodyIds,
    labels: buildBreakHonestLabels(state),
    trajectoryUnchanged: true,
  };
}

/**
 * Convert a `BreakEffectsOverlayFrame` into pure SVG overlay primitives (`paths`, `circles`,
 * `lines`, `labels`) using `@kinetra/ui` CSS custom property token names only.
 */
export function buildBreakOverlaySvgPrimitives(
  frame: BreakEffectsOverlayFrame,
): BreakOverlaySvgPrimitives {
  const paths: BreakOverlaySvgPath[] = [];
  const circles: BreakOverlaySvgCircle[] = [];
  const lines: BreakOverlaySvgLine[] = [];
  const labels: BreakOverlaySvgLabel[] = [];

  for (const debris of frame.projectedDebris) {
    if (!debris.visible) continue;
    if (debris.svgPathD.length > 0) {
      paths.push({
        id: `debris-path:${debris.bodyId}`,
        bodyId: debris.bodyId,
        d: debris.svgPathD,
        strokeToken: debris.strokeToken,
        opacity: debris.selected ? 0.95 : 0.78,
      });
    }
    if (debris.headPoint) {
      circles.push({
        id: `debris-head:${debris.bodyId}`,
        cx: debris.headPoint.x,
        cy: debris.headPoint.y,
        r: debris.selected ? 4.5 : 3.5,
        strokeToken: debris.strokeToken,
        fillToken: debris.headFillToken,
        opacity: 0.95,
        dashed: false,
      });
    }
  }

  for (const flash of frame.activeFlashMarkers) {
    if (!flash.visible) continue;
    const { x, y } = flash.screenPosition;

    // Expanding outer ring
    circles.push({
      id: `flash-ring:${flash.eventId}`,
      cx: x,
      cy: y,
      r: flash.ringRadiusPx,
      strokeToken: flash.strokeToken,
      fillToken: "none",
      opacity: clamp(flash.intensity, 0.25, 1),
      dashed: flash.phase === "highlighted",
    });

    // Core break point marker
    circles.push({
      id: `flash-core:${flash.eventId}`,
      cx: x,
      cy: y,
      r: flash.coreRadiusPx,
      strokeToken: flash.strokeToken,
      fillToken: flash.coreFillToken,
      opacity: clamp(flash.intensity + 0.15, 0.4, 1),
      dashed: false,
    });

    // Radial reticle spikes
    flash.spikes.forEach((spike, index) => {
      lines.push({
        id: `flash-spike:${flash.eventId}:${index}`,
        x1: spike.x1,
        y1: spike.y1,
        x2: spike.x2,
        y2: spike.y2,
        strokeToken: flash.strokeToken,
        opacity: clamp(flash.intensity, 0.25, 1),
      });
    });

    labels.push({
      id: `flash-label:${flash.eventId}`,
      eventId: flash.eventId,
      x: x + flash.ringRadiusPx + 8,
      y: y - 6,
      primaryText: flash.labelPrimaryKo,
      secondaryText: flash.labelSecondaryKo,
      badgeText: flash.honestL0BadgeKo,
      textToken: BREAK_EFFECT_TOKENS.labelText,
      borderToken: flash.strokeToken,
    });
  }

  return { paths, circles, lines, labels };
}

/**
 * Helper to resolve a deterministic unit separation direction vector between two world positions
 * (useful for orienting break callout offsets without overlapping connected bodies).
 */
export function breakSeparationDirection(parentPos: WorldPosition, childPos: WorldPosition): Vec3 {
  const delta = sub3(childPos, parentPos);
  if (length3(delta) <= 1e-9) {
    return { x: 0, y: 0, z: 1 };
  }
  return normalize3(delta);
}
