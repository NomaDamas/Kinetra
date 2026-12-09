/**
 * X-12 Replay Playback Speed Controller (`apps/studio/src/replay/speed.ts`, Issue #462).
 *
 * Authority:
 * - Issue #462 `[X-12] 리플레이 재생 속도` (PC-02, S1 replay).
 * - Core values:
 *   - V4 (보여줄 수 있는 결과): 결과는 시뮬 리플레이 그대로 영상과 플레이 링크가 된다.
 *     연출은 카메라·조명·편집만 바꾸고 궤적은 바꾸지 않는다.
 *   - V1 (정직한 판정): 판정은 시뮬과 몬테카를로만 한다. 확률, 가정, 한계를 숨기지 않는다.
 *     1회 미리보기 실행을 판정이라 부르지 않는다.
 * - `design/briefs/sc-06.md` & `design/exports/sc-06/` (D1-02 SC-06, S13):
 *   - Always displays current speed and `"보는 속도입니다. 물리 계산은 같습니다"`.
 *   - Always keeps L1 honesty label (`"1회 실행. 판정이 아닙니다"` / narrow `"1회 실행 · 판정 아님"`),
 *     timeline ticks, and break/separation marker timestamps invariant across all playback speeds.
 *   - Speed preset multipliers are explicitly tagged as configuration values (`badge: "default"`,
 *     Korean `"기본값"`) with documented rationale (not copied from another product's time-warp ladder).
 *   - Strictly separates X-12 user viewing speed from D6 core real-time execution ratio
 *     (`시뮬 시간 ÷ 벽시계 시간`) and forbids physics time-warp / accuracy-changing acceleration.
 * - H-01b (`apps/studio/src/camera/frame-capture.ts`):
 *   - Halo fixed-timestep frame capture is completely independent of the active viewing speed.
 */

import type {
  Badge,
  BreakEvent,
  Frame,
  RecordedControl,
  RunRequest,
  SeparationEvent,
  Source,
} from "@kinetra/schemas";
import {
  FrameCapture,
  type CaptureSequenceOptions,
  type CaptureSequenceResult,
} from "../camera/frame-capture.ts";
import { computeTrajectoryHash } from "../camera/presets.ts";

/** Canonical SHA-256 hex digest prefixed with `sha256:`. */
export type Sha256Digest = `sha256:${string}`;
import {
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
} from "../modes/contract.ts";
import { L3_HONESTY_LABEL, TIMELINE_MS_PER_SECOND } from "../timeline/contract.ts";

// ---------------------------------------------------------------------------
// 1. Speed Presets, Provenance (`기본값` Badge), & Honesty Copy (SC-06 S13)
// ---------------------------------------------------------------------------

/**
 * Supported viewing-only replay speed multipliers (X-12).
 *
 * Configuration values (`badge: "default"`, `"기본값"`): geometric powers of two
 * (`2^-2, 2^-1, 2^0, 2^1, 2^2`) chosen symmetrically around `1×` so slow inspection of
 * rapid breaks/separations (`0.25×`, `0.5×`) and quick skimming of long runs (`2×`, `4×`)
 * use exact binary floating-point fractions without copying another product's physics warp steps.
 */
export const REPLAY_SPEED_STEPS = [0.25, 0.5, 1, 2, 4] as const;
export type ReplaySpeed = (typeof REPLAY_SPEED_STEPS)[number];

/** Default viewing speed multiplier (`1×`). */
export const DEFAULT_REPLAY_SPEED: ReplaySpeed = 1;

/** Three-way SC-06 segmented control buckets (`느리게`, `1×`, `빠르게`). */
export type ReplaySpeedBucket = "slow" | "normal" | "fast";

/** Metadata & provenance for a single configured replay speed preset. */
export interface ReplaySpeedPreset {
  readonly speed: ReplaySpeed;
  readonly bucket: ReplaySpeedBucket;
  readonly label: string;
  readonly bucketLabel: string;
  readonly badge: Badge;
  readonly badgeLabel: "기본값";
  readonly source: Source;
  readonly rationale: string;
}

export const REPLAY_SPEED_SOURCE: Source = Object.freeze({
  ref: "kinetra:x12:replay-speed-presets",
  note:
    "2의 거듭제곱 대칭 배율(0.25×, 0.5×, 1×, 2×, 4×). 1× 기준 이진 부동소수점 오차 없이 파단·분리 관찰(느리게)과 긴 실행 탐색(빠르게)을 대칭으로 다루기 위한 설정 값이며 타 제품 단계를 옮기지 않음.",
});

export const REPLAY_SPEED_PRESETS: readonly ReplaySpeedPreset[] = Object.freeze([
  Object.freeze({
    speed: 0.25,
    bucket: "slow",
    label: "0.25×",
    bucketLabel: "느리게",
    badge: "default" as const,
    badgeLabel: "기본값" as const,
    source: REPLAY_SPEED_SOURCE,
    rationale: "순식간에 지나가는 파단·분리·착지 순간을 4배 천천히 관찰하기 위한 기본 설정 단계",
  }),
  Object.freeze({
    speed: 0.5,
    bucket: "slow",
    label: "0.5×",
    bucketLabel: "느리게",
    badge: "default" as const,
    badgeLabel: "기본값" as const,
    source: REPLAY_SPEED_SOURCE,
    rationale: "동작 흐름을 유지하면서 접촉·전복 전후를 2배 천천히 확인하기 위한 기본 설정 단계",
  }),
  Object.freeze({
    speed: 1,
    bucket: "normal",
    label: "1×",
    bucketLabel: "1×",
    badge: "default" as const,
    badgeLabel: "기본값" as const,
    source: REPLAY_SPEED_SOURCE,
    rationale: "기록된 시뮬레이션 시간과 1:1로 대응하는 기본 보기 속도",
  }),
  Object.freeze({
    speed: 2,
    bucket: "fast",
    label: "2×",
    bucketLabel: "빠르게",
    badge: "default" as const,
    badgeLabel: "기본값" as const,
    source: REPLAY_SPEED_SOURCE,
    rationale: "긴 실행의 평탄 구간을 2배 빠르게 훑어보기 위한 기본 설정 단계",
  }),
  Object.freeze({
    speed: 4,
    bucket: "fast",
    label: "4×",
    bucketLabel: "빠르게",
    badge: "default" as const,
    badgeLabel: "기본값" as const,
    source: REPLAY_SPEED_SOURCE,
    rationale: "장시간 리플레이를 4배 빠르게 넘겨 사건 구간을 찾기 위한 기본 설정 단계",
  }),
]);

/** Default step selected when clicking the SC-06 `느리게` / `1×` / `빠르게` segmented buckets. */
export const REPLAY_BUCKET_DEFAULT_SPEED: Readonly<Record<ReplaySpeedBucket, ReplaySpeed>> =
  Object.freeze({
    slow: 0.25,
    normal: 1,
    fast: 2,
  });

/** Canonical SC-06 S13 / X-12 Korean copy (exact required phrases). */
export const REPLAY_SPEED_COPY = Object.freeze({
  /** Required verbatim sentence from Issue #462 DoD & SC-06 S13. */
  viewingSpeedNotice: "보는 속도입니다. 물리 계산은 같습니다",
  /** Value badge text for configured speed presets (SC-06 S13). */
  presetBadgeLabel: "기본값",
  /** Non-dismissible L1 honesty label preserved at every speed (V1). */
  l1HonestyLabel: L1_HONESTY_LABEL,
  l1HonestyLabelNarrow: L1_HONESTY_LABEL_NARROW,
  /** Non-dismissible L3 honesty label preserved at every speed (SC-06). */
  l3HonestyLabel: L3_HONESTY_LABEL,
  /** Reason shown when speed selection is disabled during live manual control (SC-06 S14). */
  manualControlDisabledReason: "조종 중에는 보는 속도를 바꿀 수 없습니다",
  /** Popover explanation lines matching SC-06 S13. */
  provenancePopoverLines: Object.freeze([
    "단계는 설정 값(기본값)입니다: 0.25× · 0.5× · 1× · 2× · 4×.",
    "물리 시간 간격과 궤적 해시는 바뀌지 않습니다. 실행 요청에 속도가 실리지 않습니다.",
    "Halo 프레임 캡처는 이 설정과 무관하게 고정 시간 간격으로 뽑습니다.",
  ]),
  /** Segmented control ARIA label (SC-06 S13). */
  radioGroupAriaLabel: "재생 속도. 보는 속도입니다. 물리 계산은 같습니다",
  /** HUD chip prefix when speed !== 1× (SC-06 S13). */
  hudChipPrefix: "보는 속도",
  /** Frame step action labels. */
  stepBackLabel: "이전 프레임",
  stepForwardLabel: "다음 프레임",
});

/**
 * Terms that MUST NEVER appear in X-12 replay speed UI copy, badges, or announcements
 * (SC-06 4.2절 & design-system.md 9절: forbids physics time-warp naming and L2 verdict claims).
 */
export const FORBIDDEN_REPLAY_SPEED_TERMS = Object.freeze([
  ...FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  "가속",
  "물리 시간 가속",
  "타임워프",
  "time warp",
  "warp",
]);

/** Default multiplier for Shift+frame-step fast stepping. */
export const DEFAULT_FAST_FRAME_STEP = 10 as const;

/** Precision factor for deterministic simulation-time rounding (nanosecond resolution). */
const SIM_TIME_PRECISION = 1e9;

// ---------------------------------------------------------------------------
// 2. Types: Markers, State, HUD View, Keyboard Shortcuts, & Run Request Audit
// ---------------------------------------------------------------------------

export type ReplayPlaybackStatus = "idle" | "playing" | "paused";

/** Immutable timeline event marker extracted from recorded `Frame.events` (X-04c / X-09). */
export interface ReplayTimelineMarker {
  readonly kind: "break" | "separation";
  readonly frameIndex: number;
  readonly tick: number;
  readonly simTimeS: number;
  readonly label: "파단" | "분리";
  readonly event: BreakEvent | SeparationEvent;
}

/** Deterministic mapping between wall-clock viewing time and recorded simulation time. */
export interface ReplayTimeCorrespondence {
  readonly wallElapsedS: number;
  readonly simTimeS: number;
  readonly speed: ReplaySpeed;
  readonly frameIndex: number;
  readonly tick: number | null;
  readonly clampedToEnd: boolean;
}

/** Complete immutable state snapshot managed by `ReplaySpeedController`. */
export interface ReplaySpeedState {
  readonly speed: ReplaySpeed;
  readonly bucket: ReplaySpeedBucket;
  readonly speedLabel: string;
  readonly speedBadge: Badge;
  readonly speedBadgeLabel: "기본값";
  readonly viewingSpeedNotice: typeof REPLAY_SPEED_COPY.viewingSpeedNotice;
  readonly l1HonestyLabel: typeof L1_HONESTY_LABEL;
  readonly l3HonestyLabel: typeof L3_HONESTY_LABEL;
  /** Always `null`: single-run replay never produces an L2 verdict (V1). */
  readonly verdict: null;
  readonly playbackStatus: ReplayPlaybackStatus;
  readonly manualControlActive: boolean;
  readonly speedControlDisabled: boolean;
  readonly speedControlDisabledReason: string | null;
  readonly frameCount: number;
  readonly currentIndex: number;
  readonly currentTick: number | null;
  readonly currentSimTimeS: number;
  readonly startSimTimeS: number;
  readonly endSimTimeS: number;
  /** Cumulative wall-clock viewing seconds advanced during playback. */
  readonly wallElapsedS: number;
  /** Canonical SHA-256 hash of the loaded recorded trajectory (`Frame[]`). */
  readonly trajectoryHash: Sha256Digest;
  /** Immutable break & separation markers whose `simTimeS`/`tick` never vary with speed. */
  readonly markers: readonly ReplayTimelineMarker[];
  /** Screen-reader polite announcement (SC-06 S17). */
  readonly announcement: string;
}

/** Derived SC-06 S13 display state for HUD chip + timeline speed readouts. */
export interface ReplaySpeedDisplay {
  readonly currentSpeed: ReplaySpeed;
  readonly formattedSpeed: string;
  readonly bucket: ReplaySpeedBucket;
  readonly bucketLabel: string;
  readonly badge: Badge;
  readonly badgeLabel: "기본값";
  readonly speedLine: string;
  readonly viewingSpeedNotice: string;
  readonly l1HonestyLabel: string;
  readonly l3HonestyLabel: string;
  /** Visible only when `speed !== 1` (SC-06 S13: "1×는 없음"). */
  readonly hudSpeedChip: string | null;
  readonly showHudSpeedChip: boolean;
  readonly disabled: boolean;
  readonly disabledReason: string | null;
  readonly provenanceLines: readonly string[];
  readonly markerTimestampsS: readonly number[];
}

/** Minimal keyboard event shape compatible with DOM `KeyboardEvent` and headless tests. */
export interface ReplayKeyboardEventLike {
  readonly key: string;
  readonly code?: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly repeat?: boolean;
  readonly target?: {
    readonly tagName?: string;
    readonly isContentEditable?: boolean;
  } | null;
  preventDefault?: () => void;
}

/** Canonical keyboard shortcut action recognized by `ReplaySpeedController`. */
export type ReplayShortcutAction =
  | { readonly type: "toggle_play_pause" }
  | { readonly type: "step_back"; readonly count: number }
  | { readonly type: "step_forward"; readonly count: number }
  | { readonly type: "increase_speed" }
  | { readonly type: "decrease_speed" }
  | { readonly type: "set_speed"; readonly speed: ReplaySpeed }
  | { readonly type: "reset_speed" }
  | { readonly type: "rewind_to_start" }
  | { readonly type: "jump_to_end" };

/** Result of dispatching a keyboard event through `ReplaySpeedController.handleKeyDown`. */
export interface ReplayShortcutResult {
  readonly handled: boolean;
  readonly action: ReplayShortcutAction | null;
  readonly state: ReplaySpeedState;
}

/** Descriptor for documenting/rendering keyboard shortcuts cleanly. */
export interface ReplayKeyboardShortcutDescriptor {
  readonly id: string;
  readonly keys: readonly string[];
  readonly description: string;
}

export const REPLAY_KEYBOARD_SHORTCUTS: readonly ReplayKeyboardShortcutDescriptor[] = Object.freeze([
  Object.freeze({ id: "toggle_play_pause", keys: ["Space", "k"], description: "재생 / 일시정지" }),
  Object.freeze({
    id: "step_back",
    keys: [",", "ArrowLeft"],
    description: "이전 프레임 (Shift: 10프레임)",
  }),
  Object.freeze({
    id: "step_forward",
    keys: [".", "ArrowRight"],
    description: "다음 프레임 (Shift: 10프레임)",
  }),
  Object.freeze({ id: "decrease_speed", keys: ["-", "<", "Shift+,"], description: "보는 속도 느리게" }),
  Object.freeze({ id: "increase_speed", keys: ["=", "+", ">", "Shift+."], description: "보는 속도 빠르게" }),
  Object.freeze({ id: "reset_speed", keys: ["0"], description: "보는 속도 1×로 복귀" }),
  Object.freeze({ id: "speed_0_25", keys: ["1"], description: "보는 속도 0.25×" }),
  Object.freeze({ id: "speed_0_5", keys: ["2"], description: "보는 속도 0.5×" }),
  Object.freeze({ id: "speed_1", keys: ["3"], description: "보는 속도 1×" }),
  Object.freeze({ id: "speed_2", keys: ["4"], description: "보는 속도 2×" }),
  Object.freeze({ id: "speed_4", keys: ["5"], description: "보는 속도 4×" }),
  Object.freeze({ id: "rewind_to_start", keys: ["Home"], description: "처음 프레임으로" }),
  Object.freeze({ id: "jump_to_end", keys: ["End"], description: "마지막 프레임으로" }),
]);

/**
 * Protocol `RunRequest` payload constructed for simulation execution WITHOUT any viewing-speed
 * argument (Issue #462 DoD: "실행 요청에 속도 인자가 없다").
 *
 * Structurally assignable to `@kinetra/schemas` `RunRequest` (where `speed` is optional),
 * while statically guaranteeing the `speed` key is absent at compile time and runtime.
 */
export interface SpeedlessRunRequest extends Omit<RunRequest, "speed"> {
  readonly type: "run";
  readonly id: string;
  readonly duration_s: number;
  readonly seed?: number;
  readonly controls?: RecordedControl[];
}

/** Audit result proving a `RunRequest` carries no viewing-speed parameter. */
export interface RunRequestSpeedAudit {
  readonly clean: boolean;
  readonly hasSpeedKey: boolean;
  readonly offendingKeys: readonly string[];
  readonly notice: string;
}

/** V4 trajectory invariance audit proving speed changes & playback never alter the trajectory. */
export interface ReplayTrajectoryInvarianceReport {
  readonly unchanged: boolean;
  readonly initialHash: Sha256Digest;
  readonly currentHash: Sha256Digest;
  readonly frameCount: number;
  readonly notice: string;
}

export interface ReplaySpeedControllerOptions {
  readonly frames?: readonly Frame[];
  readonly initialSpeed?: ReplaySpeed;
  readonly manualControlActive?: boolean;
  readonly fastStepSize?: number;
  readonly onStateChange?: (state: ReplaySpeedState) => void;
}

// ---------------------------------------------------------------------------
// 3. Pure Helper Functions (Formatting, Deterministic Indexing, Invariants)
// ---------------------------------------------------------------------------

function canonicalizeTimeS(simTimeS: number): number {
  if (!Number.isFinite(simTimeS) || simTimeS <= 0) return 0;
  return Math.round(simTimeS * SIM_TIME_PRECISION) / SIM_TIME_PRECISION;
}

/** Type guard confirming a numeric value is one of the configured `REPLAY_SPEED_STEPS`. */
export function isReplaySpeed(value: number): value is ReplaySpeed {
  return (REPLAY_SPEED_STEPS as readonly number[]).includes(value);
}

/** Return the full provenance preset record for a configured `ReplaySpeed`. */
export function getReplaySpeedPreset(speed: ReplaySpeed): ReplaySpeedPreset {
  const preset = REPLAY_SPEED_PRESETS.find((item) => item.speed === speed);
  if (!preset) {
    throw new RangeError(
      `지원하지 않는 리플레이 재생 속도입니다: ${String(speed)} (허용: ${REPLAY_SPEED_STEPS.join(", ")})`,
    );
  }
  return preset;
}

/** Map a numeric `ReplaySpeed` to its SC-06 3-way bucket (`slow` / `normal` / `fast`). */
export function getReplaySpeedBucket(speed: ReplaySpeed): ReplaySpeedBucket {
  if (speed < 1) return "slow";
  if (speed > 1) return "fast";
  return "normal";
}

/** Format a replay speed multiplier canonically (`0.25×`, `0.5×`, `1×`, `2×`, `4×`). */
export function formatReplaySpeed(speed: ReplaySpeed): string {
  return `${speed}×`;
}

/**
 * Resolve the nearest configured `ReplaySpeed` step when given an arbitrary finite positive number.
 * Uses geometric (log2) distance so `0.25, 0.5, 1, 2, 4` partition symmetrically; ties prefer the
 * slower step for deterministic behavior.
 */
export function normalizeReplaySpeed(candidate: number): ReplaySpeed {
  if (isReplaySpeed(candidate)) return candidate;
  if (!Number.isFinite(candidate) || candidate <= 0) {
    return DEFAULT_REPLAY_SPEED;
  }
  const logCandidate = Math.log2(candidate);
  let best: ReplaySpeed = REPLAY_SPEED_STEPS[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const step of REPLAY_SPEED_STEPS) {
    const dist = Math.abs(Math.log2(step) - logCandidate);
    if (dist < bestDist - 1e-12) {
      bestDist = dist;
      best = step;
    }
  }
  return best;
}

/** Return the next faster configured speed step (clamped at `4×`). */
export function getNextFasterSpeed(current: ReplaySpeed): ReplaySpeed {
  const idx = REPLAY_SPEED_STEPS.indexOf(current);
  if (idx < 0) return DEFAULT_REPLAY_SPEED;
  return REPLAY_SPEED_STEPS[Math.min(REPLAY_SPEED_STEPS.length - 1, idx + 1)]!;
}

/** Return the next slower configured speed step (clamped at `0.25×`). */
export function getNextSlowerSpeed(current: ReplaySpeed): ReplaySpeed {
  const idx = REPLAY_SPEED_STEPS.indexOf(current);
  if (idx < 0) return DEFAULT_REPLAY_SPEED;
  return REPLAY_SPEED_STEPS[Math.max(0, idx - 1)]!;
}

/**
 * Validate and sort a recorded `Frame[]` sequence in deterministic ascending tick order without
 * mutating the caller's array or any `Frame` object (V4 read-only guarantee).
 */
export function orderReplayFrames(frames: readonly Frame[]): readonly Frame[] {
  if (frames.length <= 1) return frames.slice();
  let alreadySorted = true;
  for (let i = 1; i < frames.length; i += 1) {
    const prev = frames[i - 1]!;
    const curr = frames[i]!;
    if (curr.tick < prev.tick || (curr.tick === prev.tick && curr.sim_time_s < prev.sim_time_s)) {
      alreadySorted = false;
      break;
    }
  }
  if (alreadySorted) return frames.slice();
  return [...frames].sort((a, b) => a.tick - b.tick || a.sim_time_s - b.sim_time_s);
}

/**
 * Extract immutable break (`파단`, X-04c) and separation (`분리`, X-09) markers directly from
 * recorded `Frame.events`. Marker timestamps depend exclusively on recorded `sim_time_s` / `tick`
 * and never change with viewing speed.
 */
export function extractReplayMarkers(frames: readonly Frame[]): readonly ReplayTimelineMarker[] {
  const markers: ReplayTimelineMarker[] = [];
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const events = frame.events;
    if (!events || events.length === 0) continue;
    for (const event of events) {
      if (event.kind === "break") {
        markers.push(
          Object.freeze({
            kind: "break" as const,
            frameIndex: i,
            tick: event.tick,
            simTimeS: frame.sim_time_s,
            label: "파단" as const,
            event,
          }),
        );
      } else if (event.kind === "separation") {
        markers.push(
          Object.freeze({
            kind: "separation" as const,
            frameIndex: i,
            tick: event.tick,
            simTimeS: frame.sim_time_s,
            label: "분리" as const,
            event,
          }),
        );
      }
    }
  }
  return Object.freeze(markers);
}

/**
 * Deterministic floor binary search over recorded frames by `sim_time_s`.
 * Returns the highest index `i` with `frames[i].sim_time_s <= targetSimTimeS` (clamped to `[0, n-1]`,
 * or `-1` when empty). Never extrapolates beyond the recorded trajectory (F4 / V4).
 */
export function findDeterministicFrameIndexByTime(
  frames: readonly Frame[],
  targetSimTimeS: number,
): number {
  const n = frames.length;
  if (n === 0) return -1;
  if (!Number.isFinite(targetSimTimeS)) return 0;

  const target = canonicalizeTimeS(targetSimTimeS);
  const firstTime = canonicalizeTimeS(frames[0]!.sim_time_s);
  const lastTime = canonicalizeTimeS(frames[n - 1]!.sim_time_s);

  if (target <= firstTime) return 0;
  if (target >= lastTime) return n - 1;

  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midTime = canonicalizeTimeS(frames[mid]!.sim_time_s);
    if (midTime === target) {
      // If duplicate timestamps exist, deterministically return the last frame at that exact timestamp.
      let idx = mid;
      while (idx + 1 < n && canonicalizeTimeS(frames[idx + 1]!.sim_time_s) === target) {
        idx += 1;
      }
      return idx;
    }
    if (midTime < target) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, hi);
}

/**
 * Deterministic binary search by recorded `tick` (exact match, or nearest lower/higher tick with
 * lower-tick tie-breaking). Returns `-1` when `frames` is empty.
 */
export function findDeterministicFrameIndexByTick(
  frames: readonly Frame[],
  targetTick: number,
): number {
  const n = frames.length;
  if (n === 0) return -1;
  if (!Number.isFinite(targetTick)) return 0;
  if (targetTick <= frames[0]!.tick) return 0;
  if (targetTick >= frames[n - 1]!.tick) return n - 1;

  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midTick = frames[mid]!.tick;
    if (midTick === targetTick) return mid;
    if (midTick < targetTick) lo = mid + 1;
    else hi = mid - 1;
  }
  const left = frames[hi]!;
  const right = frames[lo]!;
  return targetTick - left.tick <= right.tick - targetTick ? hi : lo;
}

/**
 * Pure deterministic mapping from wall-clock viewing time (`wallElapsedS`) + viewing `speed`
 * to simulated time (`simTimeS`) and frame index inside a recorded trajectory.
 *
 * Formula:
 *   `simTimeS = min(endSimTimeS, startSimTimeS + wallElapsedS * speed)`
 *
 * Guarantees:
 * - Same `(frames, wallElapsedS, speed)` always yields the exact same `simTimeS` and `frameIndex`.
 * - At `0.25×`, advancing `4.0 s` of wall time advances `1.0 s` of simulated time.
 * - At `2×`, advancing `1.0 s` of wall time advances `2.0 s` of simulated time.
 * - Never extrapolates past `frames[frames.length - 1].sim_time_s`.
 */
export function resolveReplayTimeAtWallElapsed(
  frames: readonly Frame[],
  wallElapsedS: number,
  speed: ReplaySpeed,
): ReplayTimeCorrespondence {
  const safeWallS = Number.isFinite(wallElapsedS) && wallElapsedS > 0 ? wallElapsedS : 0;
  if (frames.length === 0) {
    return Object.freeze({
      wallElapsedS: canonicalizeTimeS(safeWallS),
      simTimeS: 0,
      speed,
      frameIndex: -1,
      tick: null,
      clampedToEnd: false,
    });
  }

  const startSimTimeS = canonicalizeTimeS(frames[0]!.sim_time_s);
  const endSimTimeS = canonicalizeTimeS(frames[frames.length - 1]!.sim_time_s);
  const rawSimTimeS = canonicalizeTimeS(startSimTimeS + safeWallS * speed);
  const clampedToEnd = rawSimTimeS >= endSimTimeS;
  const simTimeS = clampedToEnd ? endSimTimeS : rawSimTimeS;
  const frameIndex = findDeterministicFrameIndexByTime(frames, simTimeS);
  const frame = frames[frameIndex]!;

  return Object.freeze({
    wallElapsedS: canonicalizeTimeS(safeWallS),
    simTimeS,
    speed,
    frameIndex,
    tick: frame.tick,
    clampedToEnd,
  });
}

/**
 * Build a protocol `RunRequest` for executing a simulation run that explicitly OMITS any `speed`
 * parameter (Issue #462 DoD: "실행 요청에 속도 인자가 없다").
 *
 * The active `ReplaySpeedController` speed is strictly viewing-side and is never forwarded to
 * Core Hub run execution requests.
 */
export function buildSpeedlessRunRequest(params: {
  readonly id: string;
  readonly durationS: number;
  readonly seed?: number;
  readonly controls?: readonly RecordedControl[];
}): SpeedlessRunRequest {
  if (!params.id || params.id.trim().length === 0) {
    throw new Error("실행 요청 ID(id)는 비어 있을 수 없습니다.");
  }
  if (!Number.isFinite(params.durationS) || params.durationS <= 0) {
    throw new Error(`실행 시간(duration_s)은 0보다 큰 유한수여야 합니다: ${params.durationS}`);
  }
  const seed = params.seed ?? 0;
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) {
    throw new Error(`시드(seed)는 0 이상의 안전한 정수여야 합니다: ${seed}`);
  }

  const request: SpeedlessRunRequest = {
    type: "run",
    id: params.id,
    duration_s: params.durationS,
    seed,
    ...(params.controls && params.controls.length > 0
      ? { controls: params.controls.map((c) => ({ ...c })) }
      : {}),
  };

  return Object.freeze(request);
}

/**
 * Audit a serialized or in-memory `RunRequest` object to verify that no playback-speed field
 * (`speed`, `playbackSpeed`, `playback_speed`, `replaySpeed`, `replay_speed`, `timeWarp`, `time_warp`)
 * was attached to the simulation execution request.
 */
export function auditRunRequestHasNoSpeed(request: Record<string, unknown>): RunRequestSpeedAudit {
  const forbiddenKeys = [
    "speed",
    "playbackSpeed",
    "playback_speed",
    "replaySpeed",
    "replay_speed",
    "timeWarp",
    "time_warp",
  ];
  const offendingKeys = Object.keys(request).filter((key) => forbiddenKeys.includes(key));
  const hasSpeedKey = offendingKeys.length > 0;
  return Object.freeze({
    clean: !hasSpeedKey,
    hasSpeedKey,
    offendingKeys: Object.freeze(offendingKeys),
    notice: hasSpeedKey
      ? `실행 요청에 재생 속도 인자(${offendingKeys.join(", ")})가 포함되었습니다.`
      : "실행 요청에 재생 속도 인자가 없습니다. 물리 계산은 보는 속도와 무관합니다.",
  });
}

/**
 * Map a keyboard event to a `ReplayShortcutAction` (or `null` if unrelated or focused in an input).
 *
 * Supported shortcuts:
 * - `Space` / `k`: toggle play/pause
 * - `,` / `ArrowLeft`: step back 1 frame (`Shift+ArrowLeft`: fast step)
 * - `.` / `ArrowRight`: step forward 1 frame (`Shift+ArrowRight`: fast step)
 * - `-` / `<` (`Shift+,`): decrease viewing speed one step
 * - `=` / `+` / `>` (`Shift+.`): increase viewing speed one step
 * - `0`: reset viewing speed to `1×`
 * - `1`..`5`: direct preset selection (`0.25×`, `0.5×`, `1×`, `2×`, `4×`)
 * - `Home`: rewind to first frame
 * - `End`: jump to last frame
 */
export function mapReplayKeyboardShortcut(
  event: ReplayKeyboardEventLike,
  fastStepSize: number = DEFAULT_FAST_FRAME_STEP,
): ReplayShortcutAction | null {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return null;
  }

  const tag = event.target?.tagName?.toUpperCase();
  if (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    event.target?.isContentEditable
  ) {
    return null;
  }

  const safeFastStep = Math.max(1, Math.floor(fastStepSize));
  const key = event.key;

  if (key === " " || key === "Spacebar" || key === "k" || key === "K") {
    return { type: "toggle_play_pause" };
  }
  if (key === "<" || (key === "," && event.shiftKey) || key === "-" || key === "_") {
    return { type: "decrease_speed" };
  }
  if (key === ">" || (key === "." && event.shiftKey) || key === "=" || key === "+") {
    return { type: "increase_speed" };
  }
  if (key === ",") {
    return { type: "step_back", count: 1 };
  }
  if (key === ".") {
    return { type: "step_forward", count: 1 };
  }
  if (key === "ArrowLeft") {
    return { type: "step_back", count: event.shiftKey ? safeFastStep : 1 };
  }
  if (key === "ArrowRight") {
    return { type: "step_forward", count: event.shiftKey ? safeFastStep : 1 };
  }
  if (key === "0") {
    return { type: "reset_speed" };
  }
  if (key === "1") return { type: "set_speed", speed: 0.25 };
  if (key === "2") return { type: "set_speed", speed: 0.5 };
  if (key === "3") return { type: "set_speed", speed: 1 };
  if (key === "4") return { type: "set_speed", speed: 2 };
  if (key === "5") return { type: "set_speed", speed: 4 };
  if (key === "Home") return { type: "rewind_to_start" };
  if (key === "End") return { type: "jump_to_end" };

  return null;
}

/** Derive SC-06 S13 display fields (speed readout, HUD speed chip, honesty labels, markers). */
export function deriveReplaySpeedDisplay(state: ReplaySpeedState): ReplaySpeedDisplay {
  const preset = getReplaySpeedPreset(state.speed);
  const showHudSpeedChip = state.speed !== 1;
  const hudSpeedChip = showHudSpeedChip
    ? `${REPLAY_SPEED_COPY.hudChipPrefix} ${preset.bucketLabel} ${preset.label}`
    : null;

  return Object.freeze({
    currentSpeed: state.speed,
    formattedSpeed: preset.label,
    bucket: preset.bucket,
    bucketLabel: preset.bucketLabel,
    badge: preset.badge,
    badgeLabel: preset.badgeLabel,
    speedLine: `${preset.label} · ${REPLAY_SPEED_COPY.viewingSpeedNotice}`,
    viewingSpeedNotice: REPLAY_SPEED_COPY.viewingSpeedNotice,
    l1HonestyLabel: state.l1HonestyLabel,
    l3HonestyLabel: state.l3HonestyLabel,
    hudSpeedChip,
    showHudSpeedChip,
    disabled: state.speedControlDisabled,
    disabledReason: state.speedControlDisabledReason,
    provenanceLines: REPLAY_SPEED_COPY.provenancePopoverLines,
    markerTimestampsS: Object.freeze(state.markers.map((m) => m.simTimeS)),
  });
}

// ---------------------------------------------------------------------------
// 4. Stateful `ReplaySpeedController` (Viewing-Only Deterministic Playback)
// ---------------------------------------------------------------------------

/**
 * X-12 Replay Playback Speed Controller (Issue #462).
 *
 * Manages viewing-only playback speed (`0.25×`, `0.5×`, `1×`, `2×`, `4×`), deterministic
 * frame indexing, single/multi-frame stepping, keyboard shortcuts, and SC-06 S13 honesty copy
 * over a read-only recorded simulation trajectory (`Frame[]`).
 *
 * Invariants:
 * 1. **Trajectory immutability (V4)**: Changing speed, playing, scrubbing, or stepping never
 *    mutates any `Frame` or changes `computeTrajectoryHash(frames)`.
 * 2. **Speed-free execution requests**: `createRunRequest(...)` emits a `SpeedlessRunRequest`
 *    with zero `speed` key regardless of the active viewing speed.
 * 3. **Marker & honesty invariance**: `L1_HONESTY_LABEL`, `L3_HONESTY_LABEL`, and break/separation
 *    marker timestamps are identical at every speed.
 * 4. **Halo capture independence (H-01b)**: `captureHaloSequence(...)` extracts fixed-timestep
 *    frames via `FrameCapture` strictly from the recorded trajectory without passing or consulting
 *    the current viewing speed, guaranteeing bit-identical frame and sequence hashes at all speeds.
 */
export class ReplaySpeedController {
  private frames: readonly Frame[];
  private initialTrajectoryHash: Sha256Digest;
  private markers: readonly ReplayTimelineMarker[];
  private currentState: ReplaySpeedState;
  private readonly fastStepSize: number;
  private readonly listeners = new Set<(state: ReplaySpeedState) => void>();

  constructor(options: ReplaySpeedControllerOptions = {}) {
    this.fastStepSize = Math.max(1, Math.floor(options.fastStepSize ?? DEFAULT_FAST_FRAME_STEP));
    const speed = options.initialSpeed !== undefined
      ? getReplaySpeedPreset(options.initialSpeed).speed
      : DEFAULT_REPLAY_SPEED;
    const manualControlActive = options.manualControlActive ?? false;

    this.frames = orderReplayFrames(options.frames ?? []);
    this.initialTrajectoryHash = computeTrajectoryHash(this.frames);
    this.markers = extractReplayMarkers(this.frames);
    this.currentState = this.buildState({
      speed,
      playbackStatus: this.frames.length > 0 ? "paused" : "idle",
      manualControlActive,
      currentIndex: this.frames.length > 0 ? 0 : -1,
      currentSimTimeS: this.frames.length > 0 ? canonicalizeTimeS(this.frames[0]!.sim_time_s) : 0,
      wallElapsedS: 0,
      announcement: "",
    });

    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }
  }

  /** Current immutable state snapshot. */
  get state(): ReplaySpeedState {
    return this.currentState;
  }

  /** Read-only ordered recorded frames. */
  get recordedFrames(): readonly Frame[] {
    return this.frames;
  }

  /** Currently indexed recorded frame, or `null` if no frames are loaded. */
  get currentFrame(): Frame | null {
    const idx = this.currentState.currentIndex;
    if (idx < 0 || idx >= this.frames.length) return null;
    return this.frames[idx] ?? null;
  }

  /** Subscribe to state transitions. Returns an unsubscribe callback. */
  subscribe(listener: (state: ReplaySpeedState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Derive the SC-06 S13 display contract for HUD & timeline UI binding. */
  getDisplay(): ReplaySpeedDisplay {
    return deriveReplaySpeedDisplay(this.currentState);
  }

  /** Load or replace the recorded trajectory frames (resets cursor to frame 0, preserves speed). */
  loadTrajectory(frames: readonly Frame[]): ReplaySpeedState {
    this.frames = orderReplayFrames(frames);
    this.initialTrajectoryHash = computeTrajectoryHash(this.frames);
    this.markers = extractReplayMarkers(this.frames);
    const hasFrames = this.frames.length > 0;
    return this.commit({
      speed: this.currentState.speed,
      playbackStatus: hasFrames ? "paused" : "idle",
      manualControlActive: this.currentState.manualControlActive,
      currentIndex: hasFrames ? 0 : -1,
      currentSimTimeS: hasFrames ? canonicalizeTimeS(this.frames[0]!.sim_time_s) : 0,
      wallElapsedS: 0,
      announcement: hasFrames
        ? `리플레이 불러옴. ${this.frames.length}프레임, 보는 속도 ${formatReplaySpeed(this.currentState.speed)}`
        : "리플레이 기록이 비어 있습니다.",
    });
  }

  /**
   * Toggle live manual-control lock (SC-06 S14: during manual control, viewing speed is locked
   * at `1×` and changing it is refused with `"조종 중에는 보는 속도를 바꿀 수 없습니다"`).
   */
  setManualControlActive(active: boolean): ReplaySpeedState {
    if (active === this.currentState.manualControlActive) {
      return this.currentState;
    }
    const nextSpeed = active ? DEFAULT_REPLAY_SPEED : this.currentState.speed;
    return this.commit({
      speed: nextSpeed,
      playbackStatus: this.currentState.playbackStatus,
      manualControlActive: active,
      currentIndex: this.currentState.currentIndex,
      currentSimTimeS: this.currentState.currentSimTimeS,
      wallElapsedS: this.currentState.wallElapsedS,
      announcement: active
        ? REPLAY_SPEED_COPY.manualControlDisabledReason
        : `보는 속도 조절 가능 (${formatReplaySpeed(nextSpeed)})`,
    });
  }

  /** Select an exact configured replay speed (`0.25`, `0.5`, `1`, `2`, `4`). */
  setSpeed(speed: ReplaySpeed): ReplaySpeedState {
    const preset = getReplaySpeedPreset(speed);
    if (this.currentState.manualControlActive) {
      return this.commit({
        speed: this.currentState.speed,
        playbackStatus: this.currentState.playbackStatus,
        manualControlActive: true,
        currentIndex: this.currentState.currentIndex,
        currentSimTimeS: this.currentState.currentSimTimeS,
        wallElapsedS: this.currentState.wallElapsedS,
        announcement: REPLAY_SPEED_COPY.manualControlDisabledReason,
      });
    }
    if (preset.speed === this.currentState.speed) {
      return this.currentState;
    }
    return this.commit({
      speed: preset.speed,
      playbackStatus: this.currentState.playbackStatus,
      manualControlActive: false,
      currentIndex: this.currentState.currentIndex,
      currentSimTimeS: this.currentState.currentSimTimeS,
      wallElapsedS: this.currentState.wallElapsedS,
      announcement: `보는 속도 ${preset.label} (${preset.bucketLabel}). ${REPLAY_SPEED_COPY.viewingSpeedNotice}`,
    });
  }

  /**
   * Select a speed via the SC-06 3-way segmented control (`slow` -> `0.25×`, `normal` -> `1×`,
   * `fast` -> `2×`). If already inside `slow` or `fast`, optionally cycles within that bucket.
   */
  selectBucket(bucket: ReplaySpeedBucket): ReplaySpeedState {
    return this.setSpeed(REPLAY_BUCKET_DEFAULT_SPEED[bucket]);
  }

  /** Step viewing speed up by one configured tier (`0.25 -> 0.5 -> 1 -> 2 -> 4`). */
  increaseSpeed(): ReplaySpeedState {
    return this.setSpeed(getNextFasterSpeed(this.currentState.speed));
  }

  /** Step viewing speed down by one configured tier (`4 -> 2 -> 1 -> 0.5 -> 0.25`). */
  decreaseSpeed(): ReplaySpeedState {
    return this.setSpeed(getNextSlowerSpeed(this.currentState.speed));
  }

  /** Reset viewing speed to the default `1×`. */
  resetSpeed(): ReplaySpeedState {
    return this.setSpeed(DEFAULT_REPLAY_SPEED);
  }

  /** Start or resume playback. Restarts from frame 0 if already parked on the final frame. */
  play(): ReplaySpeedState {
    if (this.frames.length === 0) return this.currentState;
    const lastIndex = this.frames.length - 1;
    const restart =
      this.currentState.currentIndex < 0 || this.currentState.currentIndex >= lastIndex;
    const nextIndex = restart ? 0 : this.currentState.currentIndex;
    const nextSimTimeS = restart
      ? canonicalizeTimeS(this.frames[0]!.sim_time_s)
      : this.currentState.currentSimTimeS;
    const nextWallElapsedS = restart ? 0 : this.currentState.wallElapsedS;

    return this.commit({
      speed: this.currentState.speed,
      playbackStatus: "playing",
      manualControlActive: this.currentState.manualControlActive,
      currentIndex: nextIndex,
      currentSimTimeS: nextSimTimeS,
      wallElapsedS: nextWallElapsedS,
      announcement: `재생 (${formatReplaySpeed(this.currentState.speed)}). ${REPLAY_SPEED_COPY.viewingSpeedNotice}`,
    });
  }

  /** Pause playback at the current frame and simulated timestamp. */
  pause(): ReplaySpeedState {
    if (this.frames.length === 0 || this.currentState.playbackStatus === "paused") {
      return this.currentState;
    }
    const idx = Math.max(0, this.currentState.currentIndex);
    return this.commit({
      speed: this.currentState.speed,
      playbackStatus: "paused",
      manualControlActive: this.currentState.manualControlActive,
      currentIndex: idx,
      currentSimTimeS: this.currentState.currentSimTimeS,
      wallElapsedS: this.currentState.wallElapsedS,
      announcement: `일시정지 (${this.currentState.currentSimTimeS.toFixed(2)} s)`,
    });
  }

  /** Toggle between playing and paused states. */
  togglePlayPause(): ReplaySpeedState {
    return this.currentState.playbackStatus === "playing" ? this.pause() : this.play();
  }

  /**
   * Advance playback deterministically by `wallDeltaMs` wall-clock milliseconds at the active
   * viewing `speed`:
   *
   *   `Δsim_time_s = (wallDeltaMs / TIMELINE_MS_PER_SECOND) * speed`
   *
   * Frame indexing uses deterministic floor lookup over recorded `Frame.sim_time_s` and pauses
   * cleanly upon reaching the final recorded frame (never extrapolates beyond the recording).
   */
  advanceByWallMs(wallDeltaMs: number): ReplaySpeedState {
    if (this.currentState.playbackStatus !== "playing" || this.frames.length === 0) {
      return this.currentState;
    }
    if (!Number.isFinite(wallDeltaMs) || wallDeltaMs <= 0) {
      return this.currentState;
    }

    const wallDeltaS = wallDeltaMs / TIMELINE_MS_PER_SECOND;
    const endSimTimeS = canonicalizeTimeS(this.frames[this.frames.length - 1]!.sim_time_s);
    const nextWallElapsedS = canonicalizeTimeS(this.currentState.wallElapsedS + wallDeltaS);
    const rawTargetSimTimeS = canonicalizeTimeS(
      this.currentState.currentSimTimeS + wallDeltaS * this.currentState.speed,
    );

    if (rawTargetSimTimeS >= endSimTimeS) {
      const lastIndex = this.frames.length - 1;
      return this.commit({
        speed: this.currentState.speed,
        playbackStatus: "paused",
        manualControlActive: this.currentState.manualControlActive,
        currentIndex: lastIndex,
        currentSimTimeS: endSimTimeS,
        wallElapsedS: nextWallElapsedS,
        announcement: `재생 완료 (${endSimTimeS.toFixed(2)} s)`,
      });
    }

    const nextIndex = findDeterministicFrameIndexByTime(this.frames, rawTargetSimTimeS);
    return this.commit({
      speed: this.currentState.speed,
      playbackStatus: "playing",
      manualControlActive: this.currentState.manualControlActive,
      currentIndex: nextIndex,
      currentSimTimeS: rawTargetSimTimeS,
      wallElapsedS: nextWallElapsedS,
      announcement: this.currentState.announcement,
    });
  }

  /**
   * Step forward deterministically by `count` recorded frames (defaults to `1`), entering `paused`.
   * Stepping always operates on exact recorded frame indices regardless of viewing speed.
   */
  stepForward(count = 1): ReplaySpeedState {
    if (this.frames.length === 0) return this.currentState;
    const delta = Math.max(1, Math.floor(count));
    const baseIndex = this.currentState.currentIndex < 0 ? 0 : this.currentState.currentIndex;
    const nextIndex = Math.min(this.frames.length - 1, baseIndex + delta);
    const frame = this.frames[nextIndex]!;
    return this.commit({
      speed: this.currentState.speed,
      playbackStatus: "paused",
      manualControlActive: this.currentState.manualControlActive,
      currentIndex: nextIndex,
      currentSimTimeS: canonicalizeTimeS(frame.sim_time_s),
      wallElapsedS: this.currentState.wallElapsedS,
      announcement: `${REPLAY_SPEED_COPY.stepForwardLabel} (프레임 ${nextIndex}, ${frame.sim_time_s.toFixed(2)} s)`,
    });
  }

  /**
   * Step backward deterministically by `count` recorded frames (defaults to `1`), entering `paused`.
   * Stepping always operates on exact recorded frame indices regardless of viewing speed.
   */
  stepBack(count = 1): ReplaySpeedState {
    if (this.frames.length === 0) return this.currentState;
    const delta = Math.max(1, Math.floor(count));
    const baseIndex =
      this.currentState.currentIndex < 0 ? this.frames.length - 1 : this.currentState.currentIndex;
    const nextIndex = Math.max(0, baseIndex - delta);
    const frame = this.frames[nextIndex]!;
    return this.commit({
      speed: this.currentState.speed,
      playbackStatus: "paused",
      manualControlActive: this.currentState.manualControlActive,
      currentIndex: nextIndex,
      currentSimTimeS: canonicalizeTimeS(frame.sim_time_s),
      wallElapsedS: this.currentState.wallElapsedS,
      announcement: `${REPLAY_SPEED_COPY.stepBackLabel} (프레임 ${nextIndex}, ${frame.sim_time_s.toFixed(2)} s)`,
    });
  }

  /** Seek directly to a recorded frame index (clamped to `[0, frameCount - 1]`), pausing playback. */
  seekToFrameIndex(index: number): ReplaySpeedState {
    if (this.frames.length === 0) return this.currentState;
    const safeIdx = Number.isFinite(index)
      ? Math.max(0, Math.min(this.frames.length - 1, Math.floor(index)))
      : 0;
    const frame = this.frames[safeIdx]!;
    return this.commit({
      speed: this.currentState.speed,
      playbackStatus: "paused",
      manualControlActive: this.currentState.manualControlActive,
      currentIndex: safeIdx,
      currentSimTimeS: canonicalizeTimeS(frame.sim_time_s),
      wallElapsedS: 0,
      announcement: `프레임 ${safeIdx} 이동 (${frame.sim_time_s.toFixed(2)} s)`,
    });
  }

  /** Seek deterministically to a simulated timestamp `simTimeS`, pausing playback. */
  seekToSimTime(simTimeS: number): ReplaySpeedState {
    if (this.frames.length === 0) return this.currentState;
    const startSimTimeS = canonicalizeTimeS(this.frames[0]!.sim_time_s);
    const endSimTimeS = canonicalizeTimeS(this.frames[this.frames.length - 1]!.sim_time_s);
    const clampedSimS = Number.isFinite(simTimeS)
      ? Math.max(startSimTimeS, Math.min(endSimTimeS, canonicalizeTimeS(simTimeS)))
      : startSimTimeS;
    const idx = findDeterministicFrameIndexByTime(this.frames, clampedSimS);
    return this.commit({
      speed: this.currentState.speed,
      playbackStatus: "paused",
      manualControlActive: this.currentState.manualControlActive,
      currentIndex: idx,
      currentSimTimeS: clampedSimS,
      wallElapsedS: 0,
      announcement: `시점 이동 (${clampedSimS.toFixed(2)} s)`,
    });
  }

  /** Seek deterministically to a recorded tick, pausing playback. */
  seekToTick(tick: number): ReplaySpeedState {
    if (this.frames.length === 0) return this.currentState;
    const idx = findDeterministicFrameIndexByTick(this.frames, tick);
    if (idx < 0) return this.currentState;
    return this.seekToFrameIndex(idx);
  }

  /** Rewind to the first recorded frame (`index = 0`, `wallElapsedS = 0`) and pause. */
  rewindToStart(): ReplaySpeedState {
    return this.seekToFrameIndex(0);
  }

  /** Jump to the final recorded frame (`index = frameCount - 1`) and pause. */
  jumpToEnd(): ReplaySpeedState {
    if (this.frames.length === 0) return this.currentState;
    return this.seekToFrameIndex(this.frames.length - 1);
  }

  /** Handle a keyboard shortcut event (calls `event.preventDefault?.()` when handled). */
  handleKeyDown(event: ReplayKeyboardEventLike): ReplayShortcutResult {
    const action = mapReplayKeyboardShortcut(event, this.fastStepSize);
    if (!action) {
      return Object.freeze({ handled: false, action: null, state: this.currentState });
    }

    event.preventDefault?.();

    let nextState: ReplaySpeedState;
    switch (action.type) {
      case "toggle_play_pause":
        nextState = this.togglePlayPause();
        break;
      case "step_back":
        nextState = this.stepBack(action.count);
        break;
      case "step_forward":
        nextState = this.stepForward(action.count);
        break;
      case "increase_speed":
        nextState = this.increaseSpeed();
        break;
      case "decrease_speed":
        nextState = this.decreaseSpeed();
        break;
      case "set_speed":
        nextState = this.setSpeed(action.speed);
        break;
      case "reset_speed":
        nextState = this.resetSpeed();
        break;
      case "rewind_to_start":
        nextState = this.rewindToStart();
        break;
      case "jump_to_end":
        nextState = this.jumpToEnd();
        break;
    }

    return Object.freeze({ handled: true, action, state: nextState });
  }

  /**
   * Build a protocol `RunRequest` for starting a simulation run.
   * Deliberately ignores `this.state.speed` and omits any `speed` property (Issue #462 DoD).
   */
  createRunRequest(params: {
    readonly id: string;
    readonly durationS: number;
    readonly seed?: number;
    readonly controls?: readonly RecordedControl[];
  }): SpeedlessRunRequest {
    return buildSpeedlessRunRequest(params);
  }

  /**
   * Verify V4 trajectory invariance: confirms the recorded trajectory hash is bit-identical to
   * when it was loaded, regardless of how many speed changes, steps, or playbacks occurred.
   */
  verifyTrajectoryUnchanged(): ReplayTrajectoryInvarianceReport {
    const currentHash = computeTrajectoryHash(this.frames);
    return Object.freeze({
      unchanged: currentHash === this.initialTrajectoryHash,
      initialHash: this.initialTrajectoryHash,
      currentHash,
      frameCount: this.frames.length,
      notice: REPLAY_SPEED_COPY.viewingSpeedNotice,
    });
  }

  /**
   * Run H-01b deterministic Halo frame capture over the loaded trajectory.
   *
   * Strictly ignores `this.state.speed` so Halo exports always sample at the configured fixed
   * capture timestep (`fps`) and yield bit-identical frame and sequence hashes across every
   * replay viewing speed (Issue #462 DoD).
   */
  captureHaloSequence(
    captureEngine: FrameCapture = new FrameCapture(),
    options: CaptureSequenceOptions = {},
  ): CaptureSequenceResult {
    return captureEngine.captureSequence(this.frames, options);
  }

  private buildState(params: {
    readonly speed: ReplaySpeed;
    readonly playbackStatus: ReplayPlaybackStatus;
    readonly manualControlActive: boolean;
    readonly currentIndex: number;
    readonly currentSimTimeS: number;
    readonly wallElapsedS: number;
    readonly announcement: string;
  }): ReplaySpeedState {
    const preset = getReplaySpeedPreset(params.speed);
    const hasFrames = this.frames.length > 0;
    const validIndex =
      hasFrames && params.currentIndex >= 0 && params.currentIndex < this.frames.length
        ? params.currentIndex
        : hasFrames
          ? 0
          : -1;
    const activeFrame = validIndex >= 0 ? this.frames[validIndex]! : null;
    const startSimTimeS = hasFrames ? canonicalizeTimeS(this.frames[0]!.sim_time_s) : 0;
    const endSimTimeS = hasFrames
      ? canonicalizeTimeS(this.frames[this.frames.length - 1]!.sim_time_s)
      : 0;

    return Object.freeze({
      speed: preset.speed,
      bucket: preset.bucket,
      speedLabel: preset.label,
      speedBadge: preset.badge,
      speedBadgeLabel: preset.badgeLabel,
      viewingSpeedNotice: REPLAY_SPEED_COPY.viewingSpeedNotice,
      l1HonestyLabel: L1_HONESTY_LABEL,
      l3HonestyLabel: L3_HONESTY_LABEL,
      verdict: null,
      playbackStatus: params.playbackStatus,
      manualControlActive: params.manualControlActive,
      speedControlDisabled: params.manualControlActive,
      speedControlDisabledReason: params.manualControlActive
        ? REPLAY_SPEED_COPY.manualControlDisabledReason
        : null,
      frameCount: this.frames.length,
      currentIndex: validIndex,
      currentTick: activeFrame ? activeFrame.tick : null,
      currentSimTimeS: hasFrames ? canonicalizeTimeS(params.currentSimTimeS) : 0,
      startSimTimeS,
      endSimTimeS,
      wallElapsedS: canonicalizeTimeS(params.wallElapsedS),
      trajectoryHash: this.initialTrajectoryHash,
      markers: this.markers,
      announcement: params.announcement,
    });
  }

  private commit(params: {
    readonly speed: ReplaySpeed;
    readonly playbackStatus: ReplayPlaybackStatus;
    readonly manualControlActive: boolean;
    readonly currentIndex: number;
    readonly currentSimTimeS: number;
    readonly wallElapsedS: number;
    readonly announcement: string;
  }): ReplaySpeedState {
    const next = this.buildState(params);
    this.currentState = next;
    for (const listener of this.listeners) {
      listener(next);
    }
    return next;
  }
}
