import type { Instance, PartDef, Project } from "@kinetra/schemas";
import { evaluateInstanceWorldSnapFrames } from "../../snap/alignment.ts";
import type { SnapCandidate } from "../../snap/matcher.ts";
import {
  jointKindLabelKo,
  type SnapRejection,
  type SnapRejectionCode,
} from "../../snap/rules.ts";
import { evaluateSnapPreview, type SnapPreviewState } from "../../snap/session.ts";
import { add3, clamp, scale3 } from "../../viewport/math.ts";
import type { XRGrabHand } from "../grab/contract.ts";
import { IDENTITY_WORKBENCH_TRANSFORM, normalizeKinetraPose } from "../grab/math.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import { kinetraPointToStageYUp, kinetraPoseToStageYUp } from "../workbench/math.ts";
import {
  DEFAULT_XR_SNAP_FEEDBACK_CONFIG,
  DEFAULT_XR_SNAP_HAPTIC_PROFILE,
  XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE,
  type XRHapticActuatorLike,
  type XRHapticPulseDescriptor,
  type XRSnapEvaluateOptions,
  type XRSnapFeedbackConfig,
  type XRSnapFeedbackLabel,
  type XRSnapFeedbackSnapshot,
  type XRSnapGhostPreview,
  type XRSnapHapticEvent,
  type XRSnapHapticProfileConfig,
  type XRSnapIndicator,
  type XRSnapMovingInput,
} from "./contract.ts";

/**
 * Pure builders for XR snap-join ghost previews, target indicators, Korean feedback banners,
 * and ergonomic haptic pulse descriptors (`XR-02c`, Issue #211).
 *
 * Delegates all compatibility, alignment, occupancy, closed-loop, ground-clearance, and overlap
 * validation strictly to canonical desktop `evaluateSnapPreview` (`apps/studio/src/snap/`).
 */

const REJECTION_ACTION_HINT_KO: Readonly<Record<SnapRejectionCode, string>> = Object.freeze({
  kind_incompatible: "호환되는 스냅 포인트로 부품을 옮기세요.",
  joint_kind_incompatible: "이 부품 조합에 허용되는 결합 종류를 사용하세요.",
  axis_misaligned: "부품을 돌려 스냅 축 방향을 맞추세요.",
  overlap: "다른 부품과 겹치지 않는 스냅 위치로 옮기세요.",
  below_ground: "지면 위로 올라오도록 부품을 높여 스냅하세요.",
  snap_occupied: "비어 있는 다른 스냅 포인트를 선택하세요.",
  closed_loop: "이미 연결된 조립체 대신 분리된 부품에 결합하세요.",
  distance_exceeded: "부품을 대상 스냅 포인트에 더 가까이 가져가세요.",
  self_snap: "다른 부품의 스냅 포인트에 맞춰 결합하세요.",
  missing_snap_point: "유효한 스냅 포인트가 있는 부품을 선택하세요.",
});

/** Build a stable key identifying a snap candidate pair for state-transition comparison. */
export function buildSnapCandidateKey(candidate: SnapCandidate | null): string | null {
  if (!candidate) return null;
  return `${candidate.movingSnap.ref.instance}/${candidate.movingSnap.ref.snap_point}->${candidate.targetSnap.ref.instance}/${candidate.targetSnap.ref.snap_point}:${candidate.jointKind}`;
}

/** Build a stable key identifying a snap rejection for cooldown & transition deduplication. */
export function buildSnapRejectionKey(rejection: SnapRejection | null): string | null {
  if (!rejection) return null;
  return `${rejection.code}:${rejection.movingRef.instance}/${rejection.movingRef.snap_point}->${rejection.targetRef.instance}/${rejection.targetRef.snap_point}`;
}

/** Build the explicit Korean acceptance/rejection/idle feedback label (never color-only). */
export function buildXrSnapFeedbackLabel(
  snapPreview: SnapPreviewState,
): XRSnapFeedbackLabel {
  if (snapPreview.status === "snapped" && snapPreview.activeCandidate) {
    const candidate = snapPreview.activeCandidate;
    const jointLabel = jointKindLabelKo(candidate.jointKind);
    return {
      tone: "valid",
      titleKo: "스냅 결합 준비",
      messageKo: `'${candidate.targetSnap.ref.instance}/${candidate.targetSnap.snap.id}' ↔ '${candidate.movingSnap.ref.instance}/${candidate.movingSnap.snap.id}' · ${jointLabel} 결합 가능`,
      rejectionCode: null,
      actionHintKo: `놓으면 ${jointLabel} 결합`,
    };
  }

  if (snapPreview.status === "rejected" && snapPreview.rejection) {
    const rejection = snapPreview.rejection;
    return {
      tone: "rejected",
      titleKo: "스냅 결합 불가",
      messageKo: rejection.messageKo,
      rejectionCode: rejection.code,
      actionHintKo: REJECTION_ACTION_HINT_KO[rejection.code],
    };
  }

  return {
    tone: "idle",
    titleKo: "스냅 탐색 중",
    messageKo: "호환되는 스냅 포인트에 가까이 가져가면 고스트가 표시됩니다.",
    rejectionCode: null,
    actionHintKo: null,
  };
}

/**
 * Construct an ergonomic `XRHapticPulseDescriptor` for a given XR snap lifecycle event.
 * Clamps intensity into `[0, 1]` and ensures finite positive duration.
 */
export function createXrSnapHapticPulse(params: {
  readonly event: XRSnapHapticEvent;
  readonly hand: XRGrabHand;
  readonly profile?: Partial<XRSnapHapticProfileConfig>;
}): XRHapticPulseDescriptor {
  const profile: XRSnapHapticProfileConfig = {
    ...DEFAULT_XR_SNAP_HAPTIC_PROFILE,
    ...params.profile,
  };

  if (params.event === "snap_acquired") {
    return {
      event: "snap_acquired",
      hand: params.hand,
      intensity: clamp(profile.acquireIntensity, 0, 1),
      durationMs: Math.max(1, profile.acquireDurationMs),
      repeatCount: 1,
      repeatGapMs: 0,
      provenance: XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE,
    };
  }

  if (params.event === "snap_target_changed") {
    return {
      event: "snap_target_changed",
      hand: params.hand,
      intensity: clamp(profile.targetChangeIntensity, 0, 1),
      durationMs: Math.max(1, profile.targetChangeDurationMs),
      repeatCount: 1,
      repeatGapMs: 0,
      provenance: XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE,
    };
  }

  if (params.event === "snap_rejected") {
    return {
      event: "snap_rejected",
      hand: params.hand,
      intensity: clamp(profile.rejectIntensity, 0, 1),
      durationMs: Math.max(1, profile.rejectDurationMs),
      repeatCount: 2,
      repeatGapMs: Math.max(0, profile.rejectRepeatGapMs),
      provenance: XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE,
    };
  }

  return {
    event: "snap_committed",
    hand: params.hand,
    intensity: clamp(profile.commitIntensity, 0, 1),
    durationMs: Math.max(1, profile.commitDurationMs),
    repeatCount: 1,
    repeatGapMs: 0,
    provenance: XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE,
  };
}

/**
 * Dispatch a descriptor to a WebXR `GamepadHapticActuator` (`pulse(intensity, durationMs)`).
 * For multi-pulse patterns (such as the rejection warning double-tap), fires the first pulse
 * immediately and schedules subsequent taps using `scheduleDelay` (or returns immediately if single-tap).
 */
export function dispatchHapticPulseToActuator(
  actuator: XRHapticActuatorLike | null | undefined,
  descriptor: XRHapticPulseDescriptor | null | undefined,
  scheduleDelay?: (callback: () => void, delayMs: number) => void,
): boolean {
  if (!actuator || !descriptor || descriptor.intensity <= 0 || descriptor.durationMs <= 0) {
    return false;
  }

  actuator.pulse(descriptor.intensity, descriptor.durationMs);

  if (descriptor.repeatCount > 1 && scheduleDelay) {
    const strideMs = descriptor.durationMs + descriptor.repeatGapMs;
    for (let i = 1; i < descriptor.repeatCount; i += 1) {
      scheduleDelay(() => {
        actuator.pulse(descriptor.intensity, descriptor.durationMs);
      }, strideMs * i);
    }
  }

  return true;
}

function findTargetSnapFrame(
  project: Project | null | undefined,
  instanceId: string,
  snapPointId: string,
) {
  const inst: Instance | undefined = (project?.design?.instances ?? []).find(
    (entry) => entry.id === instanceId,
  );
  if (!inst) return null;
  const part: PartDef | undefined = (project?.design?.parts ?? []).find(
    (entry) => entry.id === inst.part,
  );
  if (!part) return null;
  const frames = evaluateInstanceWorldSnapFrames(part, inst);
  return frames.find((frame) => frame.snap.id === snapPointId) ?? null;
}

/**
 * Build the renderer-agnostic XR ghost preview and 3D snap-point indicator from a canonical
 * desktop `SnapPreviewState`, projected into XR stage +Y-up space under `workbenchTransform`.
 */
export function buildXrSnapVisualFeedback(params: {
  readonly moving: XRSnapMovingInput;
  readonly snapPreview: SnapPreviewState;
  readonly project: Project | null | undefined;
  readonly workbenchTransform?: WorkbenchTransform;
  readonly config?: Partial<XRSnapFeedbackConfig>;
}): {
  readonly ghost: XRSnapGhostPreview | null;
  readonly indicator: XRSnapIndicator | null;
  readonly label: XRSnapFeedbackLabel;
} {
  const transform = params.workbenchTransform ?? IDENTITY_WORKBENCH_TRANSFORM;
  const config: XRSnapFeedbackConfig = {
    ...DEFAULT_XR_SNAP_FEEDBACK_CONFIG,
    ...params.config,
    haptics: {
      ...DEFAULT_XR_SNAP_HAPTIC_PROFILE,
      ...params.config?.haptics,
    },
  };

  const label = buildXrSnapFeedbackLabel(params.snapPreview);
  const axisLenM = Math.max(1e-3, config.axisIndicatorLengthM);

  if (params.snapPreview.status === "snapped" && params.snapPreview.activeCandidate) {
    const candidate = params.snapPreview.activeCandidate;
    const alignedPoseKinetra = normalizeKinetraPose(
      candidate.alignedPose.position,
      candidate.alignedPose.orientation,
    );
    const alignedPoseStageYUp = kinetraPoseToStageYUp(
      alignedPoseKinetra.position,
      alignedPoseKinetra.orientation,
      transform,
    );

    const anchorKinetra = candidate.targetSnap.worldPosition;
    const axisDirectionKinetra = candidate.targetSnap.axisZ;
    const axisTipKinetra = add3(anchorKinetra, scale3(axisDirectionKinetra, axisLenM));

    const ghost: XRSnapGhostPreview = {
      visible: true,
      tone: "valid",
      instanceId: params.moving.instanceId,
      partId: params.moving.partDef.id,
      partName: params.moving.partDef.name,
      opacity: clamp(config.validGhostOpacity, 0, 1),
      wirePattern: "solid-translucent",
      poseKinetra: alignedPoseKinetra,
      poseStageYUp: alignedPoseStageYUp,
      stageScale: transform.scale,
    };

    const indicator: XRSnapIndicator = {
      visible: true,
      tone: "valid",
      colorToken: "--kin-color-accent-primary",
      glyph: "✓",
      movingRef: candidate.movingSnap.ref,
      targetRef: candidate.targetSnap.ref,
      jointKind: candidate.jointKind,
      facing: candidate.facing,
      distanceM: candidate.distanceM,
      axisErrorRad: candidate.axisErrorRad,
      anchorKinetra,
      anchorStageYUp: kinetraPointToStageYUp(anchorKinetra, transform),
      axisDirectionKinetra,
      axisTipKinetra,
      axisTipStageYUp: kinetraPointToStageYUp(axisTipKinetra, transform),
    };

    return { ghost, indicator, label };
  }

  if (params.snapPreview.status === "rejected" && params.snapPreview.rejection) {
    const rejection = params.snapPreview.rejection;
    const rawPoseKinetra = normalizeKinetraPose(
      params.moving.poseKinetra.position,
      params.moving.poseKinetra.orientation,
    );
    const rawPoseStageYUp = kinetraPoseToStageYUp(
      rawPoseKinetra.position,
      rawPoseKinetra.orientation,
      transform,
    );

    const targetFrame = findTargetSnapFrame(
      params.project,
      rejection.targetRef.instance,
      rejection.targetRef.snap_point,
    );
    const anchorKinetra = targetFrame ? targetFrame.worldPosition : rawPoseKinetra.position;
    const axisDirectionKinetra = targetFrame ? targetFrame.axisZ : null;
    const axisTipKinetra = axisDirectionKinetra
      ? add3(anchorKinetra, scale3(axisDirectionKinetra, axisLenM))
      : null;

    const ghost: XRSnapGhostPreview = {
      visible: true,
      tone: "rejected",
      instanceId: params.moving.instanceId,
      partId: params.moving.partDef.id,
      partName: params.moving.partDef.name,
      opacity: clamp(config.rejectedGhostOpacity, 0, 1),
      wirePattern: "dashed-warning",
      poseKinetra: rawPoseKinetra,
      poseStageYUp: rawPoseStageYUp,
      stageScale: transform.scale,
    };

    const indicator: XRSnapIndicator = {
      visible: true,
      tone: "rejected",
      colorToken: "--kin-color-status-danger",
      glyph: "✕",
      movingRef: rejection.movingRef,
      targetRef: rejection.targetRef,
      jointKind: null,
      facing: null,
      distanceM: rejection.unit === "m" && rejection.measured !== undefined ? rejection.measured : null,
      axisErrorRad:
        rejection.unit === "rad" && rejection.measured !== undefined ? rejection.measured : null,
      anchorKinetra,
      anchorStageYUp: kinetraPointToStageYUp(anchorKinetra, transform),
      axisDirectionKinetra,
      axisTipKinetra,
      axisTipStageYUp: axisTipKinetra ? kinetraPointToStageYUp(axisTipKinetra, transform) : null,
    };

    return { ghost, indicator, label };
  }

  return { ghost: null, indicator: null, label };
}

/**
 * Pure one-shot evaluation of XR snap feedback for a moving part.
 * Uses canonical desktop `evaluateSnapPreview` (`apps/studio/src/snap/session.ts`) so XR and
 * desktop obey identical compatibility, alignment, occupancy, loop, ground, and overlap rules.
 */
export function evaluateXrSnapFeedback(params: {
  readonly moving: XRSnapMovingInput;
  readonly project: Project | null | undefined;
  readonly config?: Partial<XRSnapFeedbackConfig>;
  readonly options?: XRSnapEvaluateOptions;
}): XRSnapFeedbackSnapshot {
  const transform = params.options?.workbenchTransform ?? IDENTITY_WORKBENCH_TRANSFORM;
  const mergedConfig: XRSnapFeedbackConfig = {
    ...DEFAULT_XR_SNAP_FEEDBACK_CONFIG,
    ...params.config,
    haptics: {
      ...DEFAULT_XR_SNAP_HAPTIC_PROFILE,
      ...params.config?.haptics,
    },
  };

  const mergedSnapMatchConfig =
    mergedConfig.snapConfig || params.options?.configOverride
      ? {
          ...mergedConfig.snapConfig,
          ...params.options?.configOverride,
        }
      : undefined;

  const snapPreview = evaluateSnapPreview({
    moving: {
      instanceId: params.moving.instanceId,
      partDef: params.moving.partDef,
      position: params.moving.poseKinetra.position,
      orientation: params.moving.poseKinetra.orientation,
      parameters: params.moving.parameters,
      material: params.moving.material,
    },
    isNewInstance: params.moving.isNewInstance,
    project: params.project,
    options: {
      config: mergedSnapMatchConfig,
      jointKind: params.options?.jointKind ?? mergedConfig.jointOptions?.kind,
      facingRule: params.options?.facingRule ?? mergedConfig.facingRule,
      rollRad: params.options?.rollRad ?? mergedConfig.rollRad,
      excludedInstanceIds: params.moving.excludedInstanceIds,
    },
  });

  const { ghost, indicator, label } = buildXrSnapVisualFeedback({
    moving: params.moving,
    snapPreview,
    project: params.project,
    workbenchTransform: transform,
    config: mergedConfig,
  });

  const tone =
    snapPreview.status === "snapped"
      ? "valid"
      : snapPreview.status === "rejected"
        ? "rejected"
        : "idle";

  return {
    hand: params.moving.hand,
    status: snapPreview.status,
    tone,
    isNewInstance: params.moving.isNewInstance,
    snapPreview,
    activeCandidate: snapPreview.activeCandidate,
    rejection: snapPreview.rejection,
    ghost,
    indicator,
    label,
    hapticPulse: null,
    workbenchScale: transform.scale,
    evaluatedAtMs: params.options?.timeMs ?? 0,
  };
}
