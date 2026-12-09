/**
 * [B-09] 각도 스냅 (Angle Snap for Workbench Rotate Gizmo, Issue #441)
 *
 * Implements discrete angular snapping for the desktop workbench rotation gizmo (`B-05b`),
 * aligned with SC-15 S9 (`design/briefs/sc-15.md` 3절/5.2절 S9, `design/exports/sc-15/source/S9.dc.html`),
 * PC-02 (`docs/plan/studio-plan.md` 16절, `docs/research/benchmarks/kerbal-space-program.md` A6),
 * and Kinetra protocol invariants (`docs/architecture/client-adapter.md` G4, C1, C2, D1, I4).
 *
 * Key design & provenance guarantees:
 * - Single authoritative default angle step (`DEFAULT_ANGLE_SNAP_STEP_DEG = 15°`) with V5
 *   `badge: "default"` provenance and rationale documented in-code (our own Kinetra UI default:
 *   15° divides 360° into 24 steps and hits 30°, 45°, 60°, 90°, 120°, 180° cleanly; explicitly
 *   NOT copied from any third-party product).
 * - Optional preset increments (`5°`, `15°`, `45°`, `90°`) + free mode (`enabled: false`), plus
 *   custom positive finite degree steps (`(0, 180]`) and a `"free"` mode selector.
 * - Supports both `"world"` and `"local"` axis frames (right-handed +Z up) and outputs canonical
 *   normalized unit quaternions `{ x, y, z, w }` (scalar `w`, canonical hemisphere).
 * - Integrates cleanly with `GizmoInteractionState` / `GizmoController` (`B-05b`) so a snapped
 *   rotation drag emits zero commands during drag (I4), produces exactly ONE atomic `Publish`
 *   command (`move_instance` or `batch` of `move_instance`) on commit (C1/C2), and reverts cleanly
 *   with a single `undo` request.
 * - Keyboard toggle shortcut (`KeyA` without modifiers, or hold `Shift` for temporary inversion)
 *   and SC-15 S9 toolbar React view (`AngleSnapToolbar`) with zero hardcoded gravity/density
 *   literals and zero third-party terminology.
 */

import type {
  Badge,
  Command,
  Origin,
  Project,
  Publish,
  Quaternion,
  Request,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import { createElement, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import {
  buildAtomicCommand,
  buildPublishMessage,
  buildRotateInstanceCommand,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../gizmo/commands.ts";
import {
  beginGizmoDragFromRay,
  beginGizmoDragFromScreen,
  cancelGizmoInteraction,
  commitGizmoDrag,
  createInitialGizmoState,
  updateGizmoDragFromRay,
  updateGizmoDragFromScreen,
  updateSnapConfig,
  type DragCommitResult,
  type GizmoInteractionState,
  type InstancePoseSnapshot,
} from "../gizmo/lifecycle.ts";
import {
  applyRotationAroundPivot,
  buildGizmoFrame,
  cleanQuat,
  cleanVec3,
  cleanZero,
  computeAxisRotationDelta,
  gizmoAxisVector,
  quatAngleBetween,
  quatFromAxisAngle,
  snapScalar,
  type GizmoAxis,
  type GizmoFrame,
  type GizmoSpace,
  type RotateHandle,
  type SnapConfig,
} from "../gizmo/math.ts";
import {
  IDENTITY_QUAT,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  type CameraState,
  type Ray3,
  type Vec2,
  type Vec3,
  type ViewportSize,
} from "../viewport/index.ts";

// ---------------------------------------------------------------------------
// Constants, presets, and V5 provenance metadata
// ---------------------------------------------------------------------------

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;

/** Minimum and maximum configurable positive angle snap step in degrees. */
export const MIN_ANGLE_SNAP_STEP_DEG = 1;
export const MAX_ANGLE_SNAP_STEP_DEG = 180;

/**
 * Kinetra's own supported discrete angle snap presets in degrees (`5°`, `15°`, `45°`, `90°`).
 * Chosen for integer division of 360° and common mechanical alignment angles (right angles,
 * 45° bracing, 15° wheel/thruster canting, 5° fine trim).
 */
export const ANGLE_SNAP_PRESETS_DEG = [5, 15, 45, 90] as const;
export type AngleSnapPresetDeg = (typeof ANGLE_SNAP_PRESETS_DEG)[number];

/**
 * Single authoritative default angle snap increment in degrees (`15°`).
 * Carries V5 `badge: "default"` provenance via `ANGLE_SNAP_DEFAULT_PROVENANCE`.
 */
export const DEFAULT_ANGLE_SNAP_STEP_DEG: AngleSnapPresetDeg = 15;
export const DEFAULT_ANGLE_SNAP_STEP_RAD: number = DEFAULT_ANGLE_SNAP_STEP_DEG * DEG_TO_RAD;

/** Mode union allowing explicit selection of `"free"` or a discrete preset increment. */
export type AngleSnapMode = "free" | AngleSnapPresetDeg;

/** Keyboard shortcut configuration for toggling angle snap in the workbench viewport. */
export interface AngleSnapShortcutSpec {
  /** Physical `KeyboardEvent.code` that toggles angle snap on/off (default `"KeyA"`). */
  readonly toggleCode: string;
  /** Human-readable Korean/UI shortcut label displayed in SC-15 S9 tooltip (default `"A"`). */
  readonly toggleLabel: string;
  /** `aria-keyshortcuts` token for assistive tech. */
  readonly ariaKeyShortcuts: string;
  /** Whether holding Shift during a rotation drag temporarily inverts snap enabled state. */
  readonly shiftTemporaryInvert: boolean;
}

export const DEFAULT_ANGLE_SNAP_SHORTCUT: AngleSnapShortcutSpec = Object.freeze({
  toggleCode: "KeyA",
  toggleLabel: "A",
  ariaKeyShortcuts: "A",
  shiftTemporaryInvert: true,
});

/**
 * V5 provenance record for the default angle snap unit (`badge: "default"`).
 * Explicitly documents why Kinetra chose `15°` as a UI ergonomic default rather than
 * a physical constant or another product's setting.
 */
export interface AngleSnapDefaultProvenance {
  readonly badge: Badge;
  readonly badgeLabelKo: "기본값";
  readonly unit: "°";
  readonly defaultStepDeg: AngleSnapPresetDeg;
  readonly presetsDeg: readonly AngleSnapPresetDeg[];
  readonly rationaleKo: string;
  readonly source: Source;
}

export const ANGLE_SNAP_DEFAULT_PROVENANCE: AngleSnapDefaultProvenance = Object.freeze({
  badge: "default",
  badgeLabelKo: "기본값",
  unit: "°",
  defaultStepDeg: DEFAULT_ANGLE_SNAP_STEP_DEG,
  presetsDeg: ANGLE_SNAP_PRESETS_DEG,
  rationaleKo:
    "360°의 정수 약수(24등분)이면서 30°·45°·60°·90°·180°를 한 번에 맞출 수 있는 키네트라 조립 UI 기본 단위입니다. 물리 상수가 아니며 다른 제품의 값을 옮기지 않았습니다.",
  source: Object.freeze({
    ref: "Kinetra B-09 workbench angle-snap UI default (15 deg; presets 5/15/45/90 deg; SC-15 S9)",
  }),
});

/** Default provenance ref stamped onto `move_instance` poses emitted by angle-snapped rotations. */
export const DEFAULT_ANGLE_SNAP_COMMAND_SOURCE_REF =
  "Kinetra Studio workbench rotate gizmo with angle snap (user interaction)" as const;

// ---------------------------------------------------------------------------
// Configuration & State
// ---------------------------------------------------------------------------

/**
 * Complete angle-snap configuration for the desktop rotate gizmo (`B-09`).
 *
 * - `enabled`: `true` snaps rotations to integer multiples of `stepDeg`; `false` is free rotation.
 * - `stepDeg`: single positive degree increment (default `15°`, badge `"default"`).
 * - `space`: rotation frame (`"world"` or `"local"`).
 * - `stepProvenance`: `"default"` when using the Kinetra default value, `"declared"` after
 *   explicit user customization of the step value (V5).
 */
export interface AngleSnapConfig {
  readonly enabled: boolean;
  readonly stepDeg: number;
  readonly space: GizmoSpace;
  readonly stepProvenance: Badge;
  readonly shortcut: AngleSnapShortcutSpec;
}

export const DEFAULT_ANGLE_SNAP_CONFIG: AngleSnapConfig = Object.freeze({
  enabled: false,
  stepDeg: DEFAULT_ANGLE_SNAP_STEP_DEG,
  space: "world",
  stepProvenance: ANGLE_SNAP_DEFAULT_PROVENANCE.badge,
  shortcut: DEFAULT_ANGLE_SNAP_SHORTCUT,
});

/** Numeric validation result for user-configured angle snap step values. */
export interface AngleSnapStepValidation {
  readonly valid: boolean;
  readonly stepDeg: number | null;
  readonly reasonKo: string | null;
}

/** Validate a candidate angle snap step in degrees. */
export function validateAngleSnapStepDeg(candidate: number): AngleSnapStepValidation {
  if (!Number.isFinite(candidate)) {
    return {
      valid: false,
      stepDeg: null,
      reasonKo: "각도 단위는 유한한 숫자여야 합니다.",
    };
  }
  if (candidate < MIN_ANGLE_SNAP_STEP_DEG) {
    return {
      valid: false,
      stepDeg: null,
      reasonKo: `각도 단위는 ${MIN_ANGLE_SNAP_STEP_DEG}° 이상이어야 합니다.`,
    };
  }
  if (candidate > MAX_ANGLE_SNAP_STEP_DEG) {
    return {
      valid: false,
      stepDeg: null,
      reasonKo: `각도 단위는 ${MAX_ANGLE_SNAP_STEP_DEG}° 이하여야 합니다.`,
    };
  }
  return {
    valid: true,
    stepDeg: cleanZero(candidate),
    reasonKo: null,
  };
}

/** Create an `AngleSnapConfig` with defaults and validated overrides. */
export function createAngleSnapConfig(
  overrides: Partial<Omit<AngleSnapConfig, "shortcut">> & {
    readonly shortcut?: Partial<AngleSnapShortcutSpec>;
  } = {},
): AngleSnapConfig {
  let stepDeg = DEFAULT_ANGLE_SNAP_CONFIG.stepDeg;
  let stepProvenance: Badge = DEFAULT_ANGLE_SNAP_CONFIG.stepProvenance;

  if (overrides.stepDeg !== undefined) {
    const check = validateAngleSnapStepDeg(overrides.stepDeg);
    if (!check.valid || check.stepDeg === null) {
      throw new RangeError(check.reasonKo ?? "Invalid angle snap step");
    }
    stepDeg = check.stepDeg;
    stepProvenance =
      overrides.stepProvenance ??
      (Math.abs(stepDeg - DEFAULT_ANGLE_SNAP_STEP_DEG) < 1e-12 ? "default" : "declared");
  } else if (overrides.stepProvenance !== undefined) {
    stepProvenance = overrides.stepProvenance;
  }

  return {
    enabled: overrides.enabled ?? DEFAULT_ANGLE_SNAP_CONFIG.enabled,
    stepDeg,
    space: overrides.space ?? DEFAULT_ANGLE_SNAP_CONFIG.space,
    stepProvenance,
    shortcut: {
      ...DEFAULT_ANGLE_SNAP_SHORTCUT,
      ...overrides.shortcut,
    },
  };
}

/** Convert an `AngleSnapConfig` into the `GizmoInteractionState["snap"]` slice (`B-05b`). */
export function toGizmoSnapPatch(
  config: Pick<AngleSnapConfig, "enabled" | "stepDeg">,
  options: { readonly temporaryInvert?: boolean } = {},
): Pick<SnapConfig, "angleEnabled" | "angleStepRad"> {
  const effectiveEnabled = options.temporaryInvert ? !config.enabled : config.enabled;
  return {
    angleEnabled: effectiveEnabled,
    angleStepRad: degreesToRadians(config.stepDeg),
  };
}

/** Resolve the current `AngleSnapMode` (`"free"` or a preset degree value, or `null` if custom). */
export function getAngleSnapMode(config: AngleSnapConfig): AngleSnapMode | null {
  if (!config.enabled) return "free";
  for (const preset of ANGLE_SNAP_PRESETS_DEG) {
    if (Math.abs(config.stepDeg - preset) < 1e-12) return preset;
  }
  return null;
}

/** Toggle angle snap on/off while preserving the configured `stepDeg` and provenance. */
export function toggleAngleSnap(config: AngleSnapConfig): AngleSnapConfig {
  return {
    ...config,
    enabled: !config.enabled,
  };
}

/** Explicitly enable or disable angle snap while preserving `stepDeg`. */
export function setAngleSnapEnabled(config: AngleSnapConfig, enabled: boolean): AngleSnapConfig {
  if (config.enabled === enabled) return config;
  return {
    ...config,
    enabled,
  };
}

/** Update the configured angle snap increment in degrees (throws `RangeError` if invalid). */
export function setAngleSnapStepDeg(
  config: AngleSnapConfig,
  stepDeg: number,
  provenance?: Badge,
): AngleSnapConfig {
  const check = validateAngleSnapStepDeg(stepDeg);
  if (!check.valid || check.stepDeg === null) {
    throw new RangeError(check.reasonKo ?? "Invalid angle snap step");
  }
  const nextProvenance: Badge =
    provenance ??
    (Math.abs(check.stepDeg - DEFAULT_ANGLE_SNAP_STEP_DEG) < 1e-12 ? "default" : "declared");
  return {
    ...config,
    stepDeg: check.stepDeg,
    stepProvenance: nextProvenance,
  };
}

/** Switch angle snap directly to `"free"` or one of the preset increments (`5° | 15° | 45° | 90°`). */
export function setAngleSnapMode(config: AngleSnapConfig, mode: AngleSnapMode): AngleSnapConfig {
  if (mode === "free") {
    return setAngleSnapEnabled(config, false);
  }
  return {
    ...setAngleSnapStepDeg(config, mode),
    enabled: true,
  };
}

/** Switch the rotation coordinate space between `"world"` and `"local"`. */
export function setAngleSnapSpace(config: AngleSnapConfig, space: GizmoSpace): AngleSnapConfig {
  if (config.space === space) return config;
  return {
    ...config,
    space,
  };
}

/** Cycle through the preset increments (`5° -> 15° -> 45° -> 90° -> 5°`). */
export function cycleAngleSnapPreset(
  config: AngleSnapConfig,
  direction: 1 | -1 = 1,
): AngleSnapConfig {
  const idx = ANGLE_SNAP_PRESETS_DEG.findIndex((p) => Math.abs(p - config.stepDeg) < 1e-12);
  const len = ANGLE_SNAP_PRESETS_DEG.length;
  const nextIdx = idx < 0 ? 1 : (idx + direction + len) % len;
  const nextStep = ANGLE_SNAP_PRESETS_DEG[nextIdx] ?? DEFAULT_ANGLE_SNAP_STEP_DEG;
  return setAngleSnapStepDeg(config, nextStep);
}

// ---------------------------------------------------------------------------
// Angle & Quaternion Math (Right-handed +Z up, canonical `{ x, y, z, w }`)
// ---------------------------------------------------------------------------

/** Convert degrees to radians. */
export function degreesToRadians(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  return cleanZero(deg * DEG_TO_RAD);
}

/** Convert radians to degrees. */
export function radiansToDegrees(rad: number): number {
  if (!Number.isFinite(rad)) return 0;
  return cleanZero(rad * RAD_TO_DEG);
}

/**
 * Snap an angle in degrees to the nearest integer multiple of `stepDeg`.
 * When `enabled` is `false`, returns the cleaned raw degree value (free rotation).
 */
export function snapAngleDegrees(
  rawDeg: number,
  stepDeg: number = DEFAULT_ANGLE_SNAP_STEP_DEG,
  enabled = true,
): number {
  if (!Number.isFinite(rawDeg)) return 0;
  if (!enabled) return cleanZero(rawDeg);
  const check = validateAngleSnapStepDeg(stepDeg);
  if (!check.valid || check.stepDeg === null) {
    return cleanZero(rawDeg);
  }
  const steps = Math.round(rawDeg / check.stepDeg);
  return cleanZero(Math.round(steps * check.stepDeg * 1e9) / 1e9);
}

/**
 * Snap an angle in radians to the nearest integer multiple of `stepDeg` (expressed in radians).
 * Computes rounding in degree space first so `k * stepDeg` never accumulates floating-point drift
 * at boundary multiples such as `45°`, `90°`, `180°`, or `360°`.
 */
export function snapAngleRadians(
  rawRad: number,
  stepDeg: number = DEFAULT_ANGLE_SNAP_STEP_DEG,
  enabled = true,
): number {
  if (!Number.isFinite(rawRad)) return 0;
  if (!enabled) return cleanZero(rawRad);
  const snappedDeg = snapAngleDegrees(rawRad * RAD_TO_DEG, stepDeg, true);
  return degreesToRadians(snappedDeg);
}

/**
 * Check whether an angle in degrees is an integer multiple of `stepDeg` within `toleranceDeg`.
 */
export function isIntegerMultipleOfStepDeg(
  angleDeg: number,
  stepDeg: number,
  toleranceDeg = 1e-6,
): boolean {
  if (!Number.isFinite(angleDeg) || !Number.isFinite(stepDeg) || stepDeg <= 0) {
    return false;
  }
  const ratio = angleDeg / stepDeg;
  const nearest = Math.round(ratio);
  return Math.abs(angleDeg - nearest * stepDeg) <= toleranceDeg;
}

/**
 * Resolve the unit rotation axis vector in Kinetra +Z-up world coordinates for a given
 * `axis` (`"x" | "y" | "z"`), `space` (`"world" | "local"`), and reference orientation.
 */
export function resolveRotationAxisWorld(
  axis: GizmoAxis,
  space: GizmoSpace,
  referenceOrientation: Quaternion = IDENTITY_QUAT,
): Vec3 {
  const frame = buildGizmoFrame({ x: 0, y: 0, z: 0 }, referenceOrientation, space);
  return normalize3(gizmoAxisVector(frame, axis));
}

export interface SnappedAxisRotationInput {
  /** Starting orientation of the instance (unit quaternion `{ x, y, z, w }`). */
  readonly initialOrientation: Quaternion;
  /** Rotation axis handle (`"x" | "y" | "z"`). */
  readonly axis: RotateHandle;
  /** Signed raw rotation delta in degrees (positive follows right-hand rule about `axis`). */
  readonly rawAngleDeg: number;
  /** Angle snap configuration (`enabled`, `stepDeg`, `space`). */
  readonly config: Pick<AngleSnapConfig, "enabled" | "stepDeg" | "space">;
  /** Optional temporary modifier inversion (e.g. Shift held during drag). */
  readonly temporaryInvert?: boolean;
  /**
   * Optional world-space frame orientation used when `config.space === "local"` for a multi-part
   * selection (defaults to `initialOrientation`).
   */
  readonly frameOrientation?: Quaternion;
}

export interface SnappedAxisRotationResult {
  /** Whether discrete snapping was actually applied for this evaluation. */
  readonly snapped: boolean;
  /** Active snap step in degrees when `snapped` is `true`, otherwise `null`. */
  readonly stepDeg: number | null;
  /** Rotation space used (`"world"` or `"local"`). */
  readonly space: GizmoSpace;
  /** Unit axis vector in world +Z-up coordinates. */
  readonly axisWorld: Vec3;
  /** Unsnapped input angle in degrees. */
  readonly rawAngleDeg: number;
  /** Applied angle in degrees (integer multiple of `stepDeg` when `snapped === true`). */
  readonly appliedAngleDeg: number;
  /** Applied angle in radians. */
  readonly appliedAngleRad: number;
  /** Integer step index (`appliedAngleDeg / stepDeg`) when `snapped === true`, otherwise `null`. */
  readonly stepCount: number | null;
  /** Canonical unit quaternion `{ x, y, z, w }` representing the world-space delta rotation. */
  readonly deltaQuaternion: Quaternion;
  /** Canonical unit quaternion `{ x, y, z, w }` representing the resulting instance orientation. */
  readonly orientation: Quaternion;
}

/**
 * Evaluate a single-axis rotation in `"world"` or `"local"` space with optional discrete angle
 * snapping, returning both the delta quaternion and final canonical unit quaternion `{ x, y, z, w }`.
 *
 * Composition rule:
 * - `"world"` space: `q_final = q_delta_world * q_initial` (extrinsic rotation around world X/Y/Z).
 * - `"local"` space: `axis_world = R(q_frame) * e_axis`, then `q_final = q_delta_world * q_initial`.
 *   When `q_frame === q_initial`, `q_delta_world * q_initial === q_initial * q_delta_local`
 *   (intrinsic rotation around the part's own local X/Y/Z axis).
 */
export function computeSnappedAxisRotation(
  input: SnappedAxisRotationInput,
): SnappedAxisRotationResult {
  const effectiveEnabled = input.temporaryInvert ? !input.config.enabled : input.config.enabled;
  const rawAngleDeg = cleanZero(input.rawAngleDeg);
  const appliedAngleDeg = snapAngleDegrees(rawAngleDeg, input.config.stepDeg, effectiveEnabled);
  const appliedAngleRad = degreesToRadians(appliedAngleDeg);
  const initialQuat = cleanQuat(input.initialOrientation);
  const frameQuat = cleanQuat(input.frameOrientation ?? initialQuat);
  const axisWorld = resolveRotationAxisWorld(input.axis, input.config.space, frameQuat);
  const deltaQuaternion = quatFromAxisAngle(axisWorld, appliedAngleRad);
  const orientation = cleanQuat(multiplyQuat(deltaQuaternion, initialQuat));
  const stepCount = effectiveEnabled
    ? cleanZero(Math.round(appliedAngleDeg / input.config.stepDeg))
    : null;

  return {
    snapped: effectiveEnabled,
    stepDeg: effectiveEnabled ? input.config.stepDeg : null,
    space: input.config.space,
    axisWorld,
    rawAngleDeg,
    appliedAngleDeg,
    appliedAngleRad,
    stepCount,
    deltaQuaternion,
    orientation,
  };
}

/**
 * Compute a snapped or free ray-driven axis rotation delta using an `AngleSnapConfig`,
 * delegating ray-plane intersection to `B-05b` (`computeAxisRotationDelta`) and rounding in
 * degree space for exact integer-multiple outputs.
 */
export function computeSnappedRayRotationDelta(params: {
  readonly frame: GizmoFrame;
  readonly axis: RotateHandle;
  readonly startRay: Ray3;
  readonly currentRay: Ray3;
  readonly config: Pick<AngleSnapConfig, "enabled" | "stepDeg">;
  readonly temporaryInvert?: boolean;
}): {
  readonly snapped: boolean;
  readonly stepDeg: number | null;
  readonly rawAngleRad: number;
  readonly rawAngleDeg: number;
  readonly angleRad: number;
  readonly angleDeg: number;
  readonly rotation: Quaternion;
} | null {
  // Get exact unsnapped raw angle from B-05b math first, then snap cleanly in degree space.
  const raw = computeAxisRotationDelta(params.frame, params.axis, params.startRay, params.currentRay, {
    angleEnabled: false,
    angleStepRad: degreesToRadians(params.config.stepDeg),
  });
  if (!raw) return null;

  const effectiveEnabled = params.temporaryInvert ? !params.config.enabled : params.config.enabled;
  const rawAngleDeg = radiansToDegrees(raw.rawAngleRad);
  const angleDeg = snapAngleDegrees(rawAngleDeg, params.config.stepDeg, effectiveEnabled);
  const angleRad = degreesToRadians(angleDeg);
  const axisVec = gizmoAxisVector(params.frame, params.axis);
  const rotation = quatFromAxisAngle(axisVec, angleRad);

  return {
    snapped: effectiveEnabled,
    stepDeg: effectiveEnabled ? params.config.stepDeg : null,
    rawAngleRad: raw.rawAngleRad,
    rawAngleDeg,
    angleRad,
    angleDeg,
    rotation,
  };
}

// ---------------------------------------------------------------------------
// Keyboard Event Handler (Toggle & Temporary Modifier)
// ---------------------------------------------------------------------------

/** Minimal keyboard event shape accepted by `handleAngleSnapKeyDown` (DOM or synthetic test). */
export interface AngleSnapKeyEventLike {
  readonly code?: string;
  readonly key?: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly repeat?: boolean;
  readonly target?: {
    readonly tagName?: string;
    readonly isContentEditable?: boolean;
  } | null;
  preventDefault?: () => void;
}

function isEditableEventTarget(target: AngleSnapKeyEventLike["target"]): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName?.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export interface AngleSnapKeyResult {
  readonly handled: boolean;
  readonly action: "toggle" | "none";
  readonly config: AngleSnapConfig;
}

/**
 * Handle a keyboard `keydown` event for the angle-snap toggle shortcut (`A` / `KeyA` by default).
 *
 * - Ignores key repeat, modifier combos (`Ctrl`/`Meta`/`Alt`/`Shift`), and events originating
 *   inside editable form fields (`INPUT`, `TEXTAREA`, `SELECT`, `contentEditable`).
 * - Calls `event.preventDefault?.()` when handled.
 */
export function handleAngleSnapKeyDown(
  config: AngleSnapConfig,
  event: AngleSnapKeyEventLike,
): AngleSnapKeyResult {
  if (event.repeat) {
    return { handled: false, action: "none", config };
  }
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
    return { handled: false, action: "none", config };
  }
  if (isEditableEventTarget(event.target)) {
    return { handled: false, action: "none", config };
  }

  const matchesCode = event.code !== undefined && event.code === config.shortcut.toggleCode;
  const matchesKey =
    event.code === undefined &&
    event.key !== undefined &&
    event.key.toLowerCase() === config.shortcut.toggleLabel.toLowerCase();

  if (!matchesCode && !matchesKey) {
    return { handled: false, action: "none", config };
  }

  event.preventDefault?.();
  return {
    handled: true,
    action: "toggle",
    config: toggleAngleSnap(config),
  };
}

/**
 * Determine whether the active pointer/keyboard modifier temporarily inverts snapping
 * during a rotation drag (e.g. holding `Shift` while dragging).
 */
export function isTemporarySnapInvertActive(
  config: Pick<AngleSnapConfig, "shortcut">,
  modifiers: { readonly shiftKey?: boolean } = {},
): boolean {
  return Boolean(config.shortcut.shiftTemporaryInvert && modifiers.shiftKey);
}

// ---------------------------------------------------------------------------
// Atomic Command & Undo-Safe Rotation Controller (`B-09` over `B-05b`)
// ---------------------------------------------------------------------------

export interface BuildSnappedRotationCommandParams {
  readonly project: Project | null | undefined;
  readonly selectedIds: readonly string[];
  readonly primaryId?: string | null;
  readonly axis: RotateHandle;
  readonly rawAngleDeg: number;
  readonly config: Pick<AngleSnapConfig, "enabled" | "stepDeg" | "space">;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly origin?: Origin;
  readonly provenance?: PoseProvenanceOptions;
  readonly temporaryInvert?: boolean;
}

export interface SnappedRotationCommitResult {
  readonly changed: boolean;
  readonly snapped: boolean;
  readonly stepDeg: number | null;
  readonly space: GizmoSpace;
  readonly rawAngleDeg: number;
  readonly appliedAngleDeg: number;
  readonly appliedAngleRad: number;
  readonly deltaQuaternion: Quaternion;
  readonly finalPoses: readonly InstancePoseSnapshot[];
  readonly command: Command | null;
  readonly publish: Publish | null;
}

const ANGLE_COMMIT_EPSILON_RAD = 1e-9;

/**
 * Build a single atomic `Publish` command (`move_instance` for 1 part or `CommandBatch` for N
 * parts) for a direct or gizmo-driven axis rotation with angle snapping applied.
 *
 * Guarantees:
 * - Does not mutate `project` (D1).
 * - Emits `command: null, publish: null` when the snapped angle collapses to `0°` (no empty undo step).
 * - Stamps explicit V5 provenance (`badge: "declared"`, non-empty `source.ref`) on every `Pose`.
 * - Single `undo` request restores exact pre-rotation poses for both single and multi-part selections.
 */
export function buildSnappedRotationCommit(
  params: BuildSnappedRotationCommandParams,
): SnappedRotationCommitResult {
  const instances = params.project?.design?.instances ?? [];
  const byId = new Map(instances.map((inst) => [inst.id, inst] as const));

  const targets: InstancePoseSnapshot[] = [];
  const seen = new Set<string>();
  for (const id of params.selectedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const inst = byId.get(id);
    if (!inst) continue;
    targets.push({
      id: inst.id,
      position: cleanVec3(inst.pose.position),
      orientation: cleanQuat(inst.pose.orientation),
    });
  }

  const effectiveEnabled = params.temporaryInvert ? !params.config.enabled : params.config.enabled;
  const rawAngleDeg = cleanZero(params.rawAngleDeg);
  const appliedAngleDeg = snapAngleDegrees(rawAngleDeg, params.config.stepDeg, effectiveEnabled);
  const appliedAngleRad = degreesToRadians(appliedAngleDeg);

  if (targets.length === 0) {
    return {
      changed: false,
      snapped: effectiveEnabled,
      stepDeg: effectiveEnabled ? params.config.stepDeg : null,
      space: params.config.space,
      rawAngleDeg,
      appliedAngleDeg,
      appliedAngleRad,
      deltaQuaternion: IDENTITY_QUAT,
      finalPoses: [],
      command: null,
      publish: null,
    };
  }

  // Compute centroid pivot and reference orientation matching B-05b `computeSelectionGizmoFrame`.
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const t of targets) {
    sx += t.position.x;
    sy += t.position.y;
    sz += t.position.z;
  }
  const inv = 1 / targets.length;
  const pivot: Vec3 = { x: sx * inv, y: sy * inv, z: sz * inv };
  const primary =
    (params.primaryId ? targets.find((t) => t.id === params.primaryId) : undefined) ??
    targets[targets.length - 1]!;

  const axisWorld = resolveRotationAxisWorld(params.axis, params.config.space, primary.orientation);
  const deltaQuaternion = quatFromAxisAngle(axisWorld, appliedAngleRad);

  const finalPoses: InstancePoseSnapshot[] = targets.map((target) => {
    const transformed = applyRotationAroundPivot(
      target.position,
      target.orientation,
      pivot,
      deltaQuaternion,
    );
    return {
      id: target.id,
      position: transformed.position,
      orientation: transformed.orientation,
    };
  });

  const provenance: PoseProvenanceOptions = params.provenance ?? {
    badge: "declared",
    source: { ref: DEFAULT_ANGLE_SNAP_COMMAND_SOURCE_REF },
  };

  const edits = [];
  for (let i = 0; i < targets.length; i += 1) {
    const before = targets[i]!;
    const after = finalPoses[i]!;
    const posMoved =
      Math.hypot(
        after.position.x - before.position.x,
        after.position.y - before.position.y,
        after.position.z - before.position.z,
      ) > 1e-9;
    const rotChanged = quatAngleBetween(before.orientation, after.orientation) > ANGLE_COMMIT_EPSILON_RAD;
    if (!posMoved && !rotChanged) continue;

    edits.push(
      buildRotateInstanceCommand({
        id: after.id,
        position: after.position,
        orientation: normalizeQuat(after.orientation),
        provenance,
      }),
    );
  }

  const command = buildAtomicCommand(edits);
  if (!command) {
    return {
      changed: false,
      snapped: effectiveEnabled,
      stepDeg: effectiveEnabled ? params.config.stepDeg : null,
      space: params.config.space,
      rawAngleDeg,
      appliedAngleDeg,
      appliedAngleRad,
      deltaQuaternion,
      finalPoses,
      command: null,
      publish: null,
    };
  }

  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: params.origin ?? "mouse",
  });

  return {
    changed: true,
    snapped: effectiveEnabled,
    stepDeg: effectiveEnabled ? params.config.stepDeg : null,
    space: params.config.space,
    rawAngleDeg,
    appliedAngleDeg,
    appliedAngleRad,
    deltaQuaternion,
    finalPoses,
    command,
    publish,
  };
}

export interface AngleSnapControllerOptions {
  readonly initialConfig?: Partial<Omit<AngleSnapConfig, "shortcut">> & {
    readonly shortcut?: Partial<AngleSnapShortcutSpec>;
  };
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly provenance?: PoseProvenanceOptions;
  readonly onConfigChange?: (config: AngleSnapConfig) => void;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
}

/**
 * Stateful workbench controller coordinating angle-snap configuration, keyboard toggling,
 * B-05b rotate-gizmo drag lifecycle, single-command commits, and undo/redo requests.
 */
export class AngleSnapController {
  private currentConfig: AngleSnapConfig;
  private gizmoState: GizmoInteractionState;
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly provenance: PoseProvenanceOptions;
  private readonly onConfigChange?: (config: AngleSnapConfig) => void;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;

  constructor(options: AngleSnapControllerOptions = {}) {
    this.currentConfig = createAngleSnapConfig(options.initialConfig);
    this.gizmoState = createInitialGizmoState({
      mode: "rotate",
      space: this.currentConfig.space,
      snap: toGizmoSnapPatch(this.currentConfig),
    });
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("angle-snap");
    this.provenance = options.provenance ?? {
      badge: "declared",
      source: { ref: DEFAULT_ANGLE_SNAP_COMMAND_SOURCE_REF },
    };
    this.onConfigChange = options.onConfigChange;
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
  }

  get config(): AngleSnapConfig {
    return this.currentConfig;
  }

  get gizmo(): GizmoInteractionState {
    return this.gizmoState;
  }

  private applyConfig(next: AngleSnapConfig): AngleSnapConfig {
    this.currentConfig = next;
    this.gizmoState = {
      ...updateSnapConfig(this.gizmoState, toGizmoSnapPatch(next)),
      space: next.space,
    };
    this.onConfigChange?.(next);
    return next;
  }

  toggle(): AngleSnapConfig {
    return this.applyConfig(toggleAngleSnap(this.currentConfig));
  }

  setEnabled(enabled: boolean): AngleSnapConfig {
    return this.applyConfig(setAngleSnapEnabled(this.currentConfig, enabled));
  }

  setStepDeg(stepDeg: number, provenance?: Badge): AngleSnapConfig {
    return this.applyConfig(setAngleSnapStepDeg(this.currentConfig, stepDeg, provenance));
  }

  setMode(mode: AngleSnapMode): AngleSnapConfig {
    return this.applyConfig(setAngleSnapMode(this.currentConfig, mode));
  }

  setSpace(space: GizmoSpace): AngleSnapConfig {
    return this.applyConfig(setAngleSnapSpace(this.currentConfig, space));
  }

  cyclePreset(direction: 1 | -1 = 1): AngleSnapConfig {
    return this.applyConfig(cycleAngleSnapPreset(this.currentConfig, direction));
  }

  handleKeyDown(event: AngleSnapKeyEventLike): AngleSnapKeyResult {
    const result = handleAngleSnapKeyDown(this.currentConfig, event);
    if (result.handled) {
      this.applyConfig(result.config);
    }
    return result;
  }

  /** Begin a B-05b rotate gizmo drag from a world ray. Emits zero commands (I4). */
  beginRotateDragFromRay(params: {
    readonly project: Project | null | undefined;
    readonly selectedIds: readonly string[];
    readonly primaryId?: string | null;
    readonly axis: RotateHandle;
    readonly startRay: Ray3;
  }): GizmoInteractionState {
    this.gizmoState = beginGizmoDragFromRay({
      state: this.gizmoState,
      project: params.project,
      selectedIds: params.selectedIds,
      primaryId: params.primaryId,
      handle: params.axis,
      startRay: params.startRay,
      mode: "rotate",
    });
    return this.gizmoState;
  }

  /** Begin a B-05b rotate gizmo drag from viewport screen coordinates. Emits zero commands (I4). */
  beginRotateDragFromScreen(params: {
    readonly project: Project | null | undefined;
    readonly selectedIds: readonly string[];
    readonly primaryId?: string | null;
    readonly axis: RotateHandle;
    readonly screen: Vec2;
    readonly camera: CameraState;
    readonly viewport: ViewportSize;
  }): GizmoInteractionState {
    this.gizmoState = beginGizmoDragFromScreen({
      state: this.gizmoState,
      project: params.project,
      selectedIds: params.selectedIds,
      primaryId: params.primaryId,
      handle: params.axis,
      screen: params.screen,
      camera: params.camera,
      viewport: params.viewport,
      mode: "rotate",
    });
    return this.gizmoState;
  }

  /** Update an active rotate drag from a world ray with optional Shift temporary invert. */
  updateRotateDragFromRay(
    currentRay: Ray3,
    modifiers: { readonly shiftKey?: boolean } = {},
  ): GizmoInteractionState {
    const invert = isTemporarySnapInvertActive(this.currentConfig, modifiers);
    this.gizmoState = updateGizmoDragFromRay(
      this.gizmoState,
      currentRay,
      toGizmoSnapPatch(this.currentConfig, { temporaryInvert: invert }),
    );
    return this.gizmoState;
  }

  /** Update an active rotate drag from viewport screen coordinates. */
  updateRotateDragFromScreen(
    screen: Vec2,
    camera: CameraState,
    viewport: ViewportSize,
    modifiers: { readonly shiftKey?: boolean } = {},
  ): GizmoInteractionState {
    const invert = isTemporarySnapInvertActive(this.currentConfig, modifiers);
    this.gizmoState = updateGizmoDragFromScreen(
      this.gizmoState,
      screen,
      camera,
      viewport,
      toGizmoSnapPatch(this.currentConfig, { temporaryInvert: invert }),
    );
    return this.gizmoState;
  }

  /** Cancel the active rotate drag without emitting any command. */
  cancelRotateDrag(): GizmoInteractionState {
    this.gizmoState = cancelGizmoInteraction(this.gizmoState);
    return this.gizmoState;
  }

  /**
   * Commit the active rotate drag into at most ONE `Publish` message (`C1`, `C2`, `I4`).
   * Single undo reverses the entire snapped rotation.
   */
  commitRotateDrag(baseRevision: number): DragCommitResult {
    const commandId = this.idGen.next("rotate");
    const { state, result } = commitGizmoDrag({
      state: this.gizmoState,
      commandId,
      baseRevision,
      origin: this.origin,
      provenance: this.provenance,
    });
    this.gizmoState = state;
    if (result.publish) {
      this.onPublish?.(result.publish);
    }
    return result;
  }

  /**
   * Apply a direct axis rotation (e.g. step nudge or scripted rotation) using the active angle-snap
   * configuration and emit ONE atomic `Publish` command if the pose changed.
   */
  applyDirectRotation(params: {
    readonly project: Project | null | undefined;
    readonly selectedIds: readonly string[];
    readonly primaryId?: string | null;
    readonly axis: RotateHandle;
    readonly rawAngleDeg: number;
    readonly baseRevision: number;
    readonly temporaryInvert?: boolean;
  }): SnappedRotationCommitResult {
    const result = buildSnappedRotationCommit({
      project: params.project,
      selectedIds: params.selectedIds,
      primaryId: params.primaryId,
      axis: params.axis,
      rawAngleDeg: params.rawAngleDeg,
      config: this.currentConfig,
      commandId: this.idGen.next("rotate"),
      baseRevision: params.baseRevision,
      origin: this.origin,
      provenance: this.provenance,
      temporaryInvert: params.temporaryInvert,
    });
    if (result.publish) {
      this.onPublish?.(result.publish);
    }
    return result;
  }

  /** Emit a wire `undo` request (`C-05a`) that reverts the last committed snapped rotation. */
  requestUndo(): Request {
    const req = buildUndoRedoRequest({
      id: this.idGen.next("undo"),
      action: "undo",
      origin: this.origin,
    });
    this.onRequest?.(req);
    return req;
  }

  /** Emit a wire `redo` request (`C-05a`). */
  requestRedo(): Request {
    const req = buildUndoRedoRequest({
      id: this.idGen.next("redo"),
      action: "redo",
      origin: this.origin,
    });
    this.onRequest?.(req);
    return req;
  }
}

// ---------------------------------------------------------------------------
// SC-15 S9 View-Model & React Toolbar Component
// ---------------------------------------------------------------------------

export interface AngleSnapToolbarViewModel {
  readonly enabled: boolean;
  readonly toggleStateLabelKo: "켬" | "끔";
  readonly statusCaptionKo: string;
  readonly stepDeg: number;
  readonly stepValueText: string;
  readonly unitSymbol: "°";
  readonly badge: Badge;
  readonly badgeLabelKo: string;
  readonly provenanceRef: string;
  readonly provenanceRationaleKo: string;
  readonly shortcutLabel: string;
  readonly tooltipTitleKo: string;
  readonly tooltipShortcutKo: string;
  readonly space: GizmoSpace;
  readonly spaceLabelKo: "월드 축" | "로컬 축";
  readonly activeAngleReadoutKo: string | null;
}

const BADGE_LABELS_KO: Readonly<Record<Badge, string>> = {
  cite: "인용",
  sim: "시뮬",
  estimate: "추정",
  declared: "사용자 선언",
  default: "기본값",
};

/** Format a degree number cleanly for mono UI display (no `-0`, max 2 fractional digits). */
export function formatAngleDegrees(angleDeg: number): string {
  const clean = cleanZero(angleDeg);
  if (Number.isInteger(clean)) return String(clean);
  return clean.toFixed(2).replace(/\.?0+$/, "");
}

/**
 * Build the SC-15 S9 compliant view model for the angle-snap toolbar controls.
 *
 * Strictly preserves SC-15 S9 Korean copy:
 * - Toggle state text: `"켬"` / `"끔"` (never color-only).
 * - Enabled caption: `"회전이 단위의 정수배로만 움직입니다"`.
 * - Disabled caption: `"자유 회전 · 켜면 위 단위로 돌아갑니다"`.
 * - Unit badge: `"기본값"` when default, `"사용자 선언"` when customized (V5).
 */
export function buildAngleSnapToolbarViewModel(
  config: AngleSnapConfig,
  options: {
    readonly activeDragAngleDeg?: number | null;
  } = {},
): AngleSnapToolbarViewModel {
  const stepValueText = formatAngleDegrees(config.stepDeg);
  const isDefault = config.stepProvenance === "default";
  const badgeLabelKo = BADGE_LABELS_KO[config.stepProvenance];

  const activeAngleReadoutKo =
    options.activeDragAngleDeg !== undefined && options.activeDragAngleDeg !== null
      ? `${formatAngleDegrees(options.activeDragAngleDeg)} °`
      : null;

  return {
    enabled: config.enabled,
    toggleStateLabelKo: config.enabled ? "켬" : "끔",
    statusCaptionKo: config.enabled
      ? "회전이 단위의 정수배로만 움직입니다"
      : "자유 회전 · 켜면 위 단위로 돌아갑니다",
    stepDeg: config.stepDeg,
    stepValueText,
    unitSymbol: "°",
    badge: config.stepProvenance,
    badgeLabelKo,
    provenanceRef: isDefault
      ? ANGLE_SNAP_DEFAULT_PROVENANCE.source.ref
      : DEFAULT_ANGLE_SNAP_COMMAND_SOURCE_REF,
    provenanceRationaleKo: isDefault
      ? ANGLE_SNAP_DEFAULT_PROVENANCE.rationaleKo
      : "사용자가 직접 지정한 회전 각도 스냅 단위입니다.",
    shortcutLabel: config.shortcut.toggleLabel,
    tooltipTitleKo: "각도 스냅 켜기·끄기",
    tooltipShortcutKo: `단축키: ${config.shortcut.toggleLabel}`,
    space: config.space,
    spaceLabelKo: config.space === "local" ? "로컬 축" : "월드 축",
    activeAngleReadoutKo,
  };
}

export interface AngleSnapToolbarProps {
  readonly config: AngleSnapConfig;
  /** Visible only while a part is selected or being dragged (SC-15 0절 #5 / S9). */
  readonly visible?: boolean;
  /** Optional live angle delta in degrees during an active rotate drag. */
  readonly activeDragAngleDeg?: number | null;
  /** Whether the unit provenance popover is currently expanded. */
  readonly provenanceOpen?: boolean;
  readonly onToggle?: (nextEnabled: boolean) => void;
  readonly onSelectStepDeg?: (stepDeg: number) => void;
  readonly onChangeSpace?: (space: GizmoSpace) => void;
  readonly onToggleProvenance?: () => void;
}

/**
 * SC-15 S9 compliant Angle Snap toolbar control (`primary` buttons = 0, text + icon state,
 * `기본값` provenance badge, unit `°`, accessible keyboard controls).
 */
export function AngleSnapToolbar({
  config,
  visible = true,
  activeDragAngleDeg = null,
  provenanceOpen = false,
  onToggle,
  onSelectStepDeg,
  onChangeSpace,
  onToggleProvenance,
}: AngleSnapToolbarProps): ReactElement | null {
  if (!visible) return null;

  const vm = buildAngleSnapToolbarViewModel(config, { activeDragAngleDeg });

  const handleToolbarKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const res = handleAngleSnapKeyDown(config, {
      code: e.code,
      key: e.key,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      altKey: e.altKey,
      repeat: e.repeat,
      preventDefault: () => e.preventDefault(),
    });
    if (res.handled) {
      onToggle?.(res.config.enabled);
    }
  };

  return createElement(
    "div",
    {
      className: "kin-angle-snap-toolbar",
      role: "toolbar",
      "aria-label": "배치 도구",
      "data-testid": "angle-snap-toolbar",
      "data-angle-snap-enabled": vm.enabled ? "true" : "false",
      "data-angle-snap-space": vm.space,
      onKeyDown: handleToolbarKeyDown,
    },
    createElement(
      "button",
      {
        type: "button",
        className: "kin-angle-snap__toggle",
        "data-ctl": "각도 스냅",
        "data-testid": "angle-snap-toggle",
        "aria-pressed": vm.enabled,
        "aria-keyshortcuts": config.shortcut.ariaKeyShortcuts,
        title: `${vm.tooltipTitleKo} (${vm.tooltipShortcutKo})`,
        onClick: () => onToggle?.(!vm.enabled),
      },
      createElement(
        "svg",
        {
          width: 12,
          height: 12,
          viewBox: "0 0 12 12",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        createElement("path", { d: "M1.5 10.5h9M1.5 10.5L8 2.5M5 10.5a3.5 3.5 0 0 0-1-2.5" }),
      ),
      "각도 스냅",
      createElement(
        "span",
        { className: "kin-angle-snap__state", "data-testid": "angle-snap-state" },
        vm.toggleStateLabelKo,
      ),
    ),
    createElement(
      "div",
      { className: "kin-angle-snap__unit-row", "data-testid": "angle-snap-unit-row" },
      createElement("span", { className: "kin-angle-snap__caption" }, "단위"),
      createElement(
        "span",
        { className: "kin-angle-snap__value", "data-testid": "angle-snap-step-value" },
        vm.stepValueText,
      ),
      createElement("span", { className: "kin-angle-snap__unit" }, vm.unitSymbol),
      createElement(
        "button",
        {
          type: "button",
          className: "kin-badge kin-badge--default",
          "data-ctl": "각도 스냅 단위 배지",
          "data-badge": vm.badgeLabelKo,
          "data-testid": "angle-snap-badge",
          "aria-haspopup": "dialog",
          "aria-expanded": provenanceOpen,
          "aria-label": `값 배지 ${vm.badgeLabelKo}. 누르면 근거를 엽니다`,
          onClick: () => onToggleProvenance?.(),
        },
        vm.badgeLabelKo,
      ),
    ),
    createElement(
      "span",
      { className: "kin-angle-snap__status", "data-testid": "angle-snap-status" },
      vm.statusCaptionKo,
    ),
    vm.activeAngleReadoutKo !== null
      ? createElement(
          "span",
          {
            className: "kin-angle-snap__readout",
            "data-testid": "angle-snap-readout",
            "aria-live": "polite",
          },
          vm.activeAngleReadoutKo,
        )
      : null,
    provenanceOpen
      ? createElement(
          "div",
          {
            role: "dialog",
            "aria-label": "각도 스냅 단위 근거",
            className: "kin-angle-snap__popover",
            "data-testid": "angle-snap-provenance-popover",
          },
          createElement("p", { className: "kin-angle-snap__rationale" }, vm.provenanceRationaleKo),
          createElement("p", { className: "kin-angle-snap__source-ref" }, vm.provenanceRef),
          onSelectStepDeg
            ? createElement(
                "div",
                {
                  className: "kin-angle-snap__presets",
                  role: "group",
                  "aria-label": "각도 스냅 단위 선택",
                },
                ...ANGLE_SNAP_PRESETS_DEG.map((preset) =>
                  createElement(
                    "button",
                    {
                      key: preset,
                      type: "button",
                      "data-testid": `angle-snap-preset-${preset}`,
                      "aria-pressed": Math.abs(config.stepDeg - preset) < 1e-12,
                      onClick: () => onSelectStepDeg(preset),
                    },
                    `${preset} °`,
                  ),
                ),
              )
            : null,
          onChangeSpace
            ? createElement(
                "div",
                {
                  className: "kin-angle-snap__space",
                  role: "radiogroup",
                  "aria-label": "회전 기준 축",
                },
                createElement(
                  "button",
                  {
                    type: "button",
                    role: "radio",
                    "data-testid": "angle-snap-space-world",
                    "aria-checked": config.space === "world",
                    onClick: () => onChangeSpace("world"),
                  },
                  "월드 축",
                ),
                createElement(
                  "button",
                  {
                    type: "button",
                    role: "radio",
                    "data-testid": "angle-snap-space-local",
                    "aria-checked": config.space === "local",
                    onClick: () => onChangeSpace("local"),
                  },
                  "로컬 축",
                ),
              )
            : null,
        )
      : null,
  );
}

// Re-export key math primitives callers commonly need alongside angle snap.
export { IDENTITY_QUAT, cleanQuat, cleanVec3, quatAngleBetween, quatFromAxisAngle, snapScalar };
export type { GizmoAxis, GizmoFrame, GizmoSpace, RotateHandle, WorldPosition };
