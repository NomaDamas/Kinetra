import {
  dot3,
  length3,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  sub3,
  type Vec3,
} from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import { isFinitePose, isFiniteVec3 } from "../grab/math.ts";
import type { XRGrabHand } from "../grab/contract.ts";
import {
  DEFAULT_XR_ACTIONS_CONFIG,
  type XRActionKind,
  type XRActionsConfig,
  type XRControllerActionSample,
  type XRControllerButtonName,
  type XRHandActionGesture,
  type XRHandActionSample,
} from "./contract.ts";

/**
 * Pure gesture, wrist-menu orientation, and button rising-edge evaluation for XR actions (`XR-02d`).
 */

const EPS = 1e-9;

export type XRResolvedBindingAction = XRActionKind | "confirm" | "cancel";

export interface XRTriggeredControllerBinding {
  readonly hand: XRGrabHand;
  readonly button: XRControllerButtonName;
  readonly requireSqueeze: boolean;
  readonly action: XRResolvedBindingAction;
}

export interface XRTriggeredHandGesture {
  readonly hand: XRGrabHand;
  readonly gesture: XRHandActionGesture;
  readonly action: XRResolvedBindingAction;
}

export interface XRWristMenuVisibilityEvaluation {
  readonly visible: boolean;
  readonly palmAlignmentCos: number | null;
}

/**
 * Evaluate whether the virtual wrist menu should be visible based on palm-up orientation
 * toward the viewer's head pose in XR stage (`local-floor` +Y-up) coordinates.
 *
 * When `viewerPoseYUp` is omitted, falls back to checking alignment against stage world `+Y`
 * (palm facing upward).
 */
export function evaluateWristMenuVisibility(params: {
  readonly wristPoseYUp?: XRPoseTransform | null;
  readonly palmNormalStageYUp?: Vec3 | null;
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly cosThreshold?: number;
  readonly pinnedOpen?: boolean;
}): XRWristMenuVisibilityEvaluation {
  const threshold = params.cosThreshold ?? DEFAULT_XR_ACTIONS_CONFIG.wristMenuVisibilityCosThreshold;

  let palmNormal: Vec3 | null = null;
  if (params.palmNormalStageYUp && isFiniteVec3(params.palmNormalStageYUp)) {
    const len = length3(params.palmNormalStageYUp);
    if (len > EPS) {
      palmNormal = normalize3(params.palmNormalStageYUp);
    }
  } else if (isFinitePose(params.wristPoseYUp)) {
    const q = normalizeQuat(params.wristPoseYUp.orientation);
    const rotated = rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, q);
    if (length3(rotated) > EPS) {
      palmNormal = normalize3(rotated);
    }
  }

  if (!palmNormal) {
    return {
      visible: Boolean(params.pinnedOpen),
      palmAlignmentCos: null,
    };
  }

  let referenceDir: Vec3 = { x: 0, y: 1, z: 0 };
  if (isFinitePose(params.wristPoseYUp) && isFinitePose(params.viewerPoseYUp)) {
    const toViewer = sub3(params.viewerPoseYUp.position, params.wristPoseYUp.position);
    if (length3(toViewer) > EPS) {
      referenceDir = normalize3(toViewer);
    }
  }

  const cos = dot3(palmNormal, referenceDir);
  return {
    visible: Boolean(params.pinnedOpen) || cos >= threshold,
    palmAlignmentCos: cos,
  };
}

/**
 * Detect rising-edge controller button presses (`!prevPressed && nowPressed`) and resolve
 * matching action bindings. Chorded bindings (`requireSqueeze: true`) take priority over
 * unchorded bindings for the same `(hand, button)` so e.g. `Grip + X` triggers `redo`
 * without also firing `undo`.
 */
export function resolveControllerButtonRisingEdges(params: {
  readonly sample: XRControllerActionSample;
  readonly previousPressed: ReadonlySet<XRControllerButtonName>;
  readonly config?: XRActionsConfig;
}): {
  readonly nextPressed: ReadonlySet<XRControllerButtonName>;
  readonly triggered: readonly XRTriggeredControllerBinding[];
} {
  const config = params.config ?? DEFAULT_XR_ACTIONS_CONFIG;
  if (params.sample.tracked === false) {
    return {
      nextPressed: new Set<XRControllerButtonName>(),
      triggered: [],
    };
  }

  const nextPressed = new Set<XRControllerButtonName>();
  const risingButtons: XRControllerButtonName[] = [];

  for (const [key, pressed] of Object.entries(params.sample.buttons) as Array<
    [XRControllerButtonName, boolean | undefined]
  >) {
    if (pressed) {
      nextPressed.add(key);
      if (!params.previousPressed.has(key)) {
        risingButtons.push(key);
      }
    }
  }

  if (risingButtons.length === 0) {
    return { nextPressed, triggered: [] };
  }

  const squeezePressed = Boolean(params.sample.squeezePressed);
  const triggered: XRTriggeredControllerBinding[] = [];

  for (const button of risingButtons) {
    const candidates = config.controllerBindings.filter(
      (b) => b.hand === params.sample.hand && b.button === button,
    );
    if (candidates.length === 0) continue;

    // Prefer chorded binding when squeeze is pressed; otherwise fall back to unchorded binding.
    const chordMatch = squeezePressed
      ? candidates.find((b) => b.requireSqueeze === true)
      : undefined;
    const plainMatch = candidates.find((b) => !b.requireSqueeze);
    const chosen = chordMatch ?? plainMatch;

    if (chosen) {
      triggered.push({
        hand: chosen.hand,
        button: chosen.button,
        requireSqueeze: Boolean(chosen.requireSqueeze),
        action: chosen.action,
      });
    }
  }

  return { nextPressed, triggered };
}

/**
 * Detect rising-edge hand-tracking action gestures (`!prevActive && nowActive`) and resolve
 * matching action bindings.
 */
export function resolveHandGestureRisingEdges(params: {
  readonly sample: XRHandActionSample;
  readonly previousGestures: ReadonlySet<XRHandActionGesture>;
  readonly config?: XRActionsConfig;
}): {
  readonly nextGestures: ReadonlySet<XRHandActionGesture>;
  readonly triggered: readonly XRTriggeredHandGesture[];
} {
  const config = params.config ?? DEFAULT_XR_ACTIONS_CONFIG;
  if (params.sample.tracked === false) {
    return {
      nextGestures: new Set<XRHandActionGesture>(),
      triggered: [],
    };
  }

  const nextGestures = new Set<XRHandActionGesture>();
  const risingGestures: XRHandActionGesture[] = [];

  for (const gesture of params.sample.activeGestures ?? []) {
    nextGestures.add(gesture);
    if (!params.previousGestures.has(gesture)) {
      risingGestures.push(gesture);
    }
  }

  if (risingGestures.length === 0) {
    return { nextGestures, triggered: [] };
  }

  const triggered: XRTriggeredHandGesture[] = [];
  for (const gesture of risingGestures) {
    const binding = config.handGestureBindings.find(
      (b) => b.hand === params.sample.hand && b.gesture === gesture,
    );
    if (binding) {
      triggered.push({
        hand: binding.hand,
        gesture: binding.gesture,
        action: binding.action,
      });
    }
  }

  return { nextGestures, triggered };
}

/**
 * Normalize and deduplicate a list of target instance IDs while preserving deterministic order.
 */
export function normalizeTargetInstanceIds(instanceIds: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of instanceIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}
