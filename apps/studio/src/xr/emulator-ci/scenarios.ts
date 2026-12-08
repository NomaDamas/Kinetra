import type { XRVector3Tuple } from "../contract.ts";
import type {
  XRCheckpointRecord,
  XRControllerHand,
  XRScenarioCheck,
  XRScenarioDefinition,
  XRScenarioEvidence,
} from "./contract.ts";
import {
  expectedGrabFinalPositionYUp,
  maxAxisErrorM,
  XR_POSITION_TOLERANCE_M,
  type XREmulatorCIHarness,
} from "./harness.ts";
import { META_QUEST_3_PROFILE_ID } from "./provenance.ts";

/**
 * Scripted WebXR Controller & Pose Scenarios for Dev and CI (`XR-01b`, Issue #205).
 *
 * Ports the exact A0-02b IWER grab-move-release trajectory (`spikes/webxr/driver.mjs`)
 * into deterministic, data-driven `XRScenarioDefinition` scripts alongside viewer-pose
 * head-tracking and headset-interruption recovery scenarios.
 */

/**
 * Exact 3-leg controller displacement trajectory from A0-02b (`spikes/webxr/driver.mjs`):
 *   Leg 1: (+0.30, +0.15, -0.10) m
 *   Leg 2: ( 0.00, +0.10, -0.20) m
 *   Leg 3: (-0.10, -0.05, +0.05) m
 *   Net:   (+0.20, +0.20, -0.25) m  (|d| = 0.37749 m > 0.30 m)
 */
export const DEFAULT_GRAB_MOVE_LEGS_Y_UP: readonly XRVector3Tuple[] = Object.freeze([
  Object.freeze({ x: 0.3, y: 0.15, z: -0.1 }),
  Object.freeze({ x: 0.0, y: 0.1, z: -0.2 }),
  Object.freeze({ x: -0.1, y: -0.05, z: 0.05 }),
]);

export const DEFAULT_STEPS_PER_LEG = 6;
export const DEFAULT_FRAME_PACING_SAMPLES = 60;

export interface GrabMoveScenarioOptions {
  readonly targetInstanceId: string;
  readonly targetStartPositionYUp: XRVector3Tuple;
  readonly hand?: XRControllerHand;
  readonly deviceProfileId?: string;
  readonly moveLegsYUp?: readonly XRVector3Tuple[];
  readonly stepsPerLeg?: number;
  readonly pacingFrames?: number;
  readonly frameIntervalMs?: number;
}

/**
 * Build the canonical A0-02b / XR-01b grab-and-move scenario:
 * 1. Enter `immersive-vr` session.
 * 2. Position controller at target part, verify untouched.
 * 3. Move controller WITHOUT squeezing (+0.05 m X), verify part does NOT move.
 * 4. Return to target part, squeeze = 1, move along 3 legs (`stepsPerLeg` frames each).
 * 5. Release squeeze = 0, verify `move_instance` Core command emitted (`origin: "xr"`).
 * 6. Move controller away (+0.20 m all axes) after release, verify part stays put.
 * 7. Sample `pacingFrames` steady frames and exit cleanly.
 */
export function buildGrabMoveReleaseScenario(
  options: GrabMoveScenarioOptions,
): XRScenarioDefinition {
  const hand: XRControllerHand = options.hand ?? "right";
  const start = options.targetStartPositionYUp;
  const legs = options.moveLegsYUp ?? DEFAULT_GRAB_MOVE_LEGS_Y_UP;
  const stepsPerLeg = Math.max(1, Math.floor(options.stepsPerLeg ?? DEFAULT_STEPS_PER_LEG));
  const pacingFrames = Math.max(2, Math.floor(options.pacingFrames ?? DEFAULT_FRAME_PACING_SAMPLES));

  return {
    id: "xr01b-grab-move-release",
    title: "Scripted Controller Grab, Multi-Leg Move, and Release",
    description:
      "Verifies A0-02b grab-move-release parity: no movement without squeeze, accurate 3-leg displacement within 0.1 mm, Core publish command emission with origin='xr', and immobility after release.",
    deviceProfileId: options.deviceProfileId ?? META_QUEST_3_PROFILE_ID,
    frameIntervalMs: options.frameIntervalMs,
    targetInstanceId: options.targetInstanceId,
    steps: [
      { type: "enter_session", mode: "immersive-vr", referenceSpaceType: "local-floor" },
      { type: "wait_frames", count: 2, label: "settle session" },
      {
        type: "move_controller",
        hand,
        targetPositionYUp: start,
        steps: 2,
        label: "approach target part",
      },
      { type: "wait_frames", count: 2 },
      { type: "checkpoint", id: "before_grab" },
      {
        type: "move_controller_relative",
        hand,
        deltaYUp: { x: 0.05, y: 0, z: 0 },
        steps: 2,
        label: "free move without squeeze",
      },
      { type: "checkpoint", id: "after_free_move" },
      {
        type: "move_controller",
        hand,
        targetPositionYUp: start,
        steps: 2,
        label: "return to target part",
      },
      { type: "set_button", hand, button: "squeeze", value: 1, settleFrames: 1, label: "squeeze grab" },
      { type: "checkpoint", id: "at_grab" },
      ...legs.map((leg, idx) => ({
        type: "move_controller_relative" as const,
        hand,
        deltaYUp: leg,
        steps: stepsPerLeg,
        label: `move leg ${idx + 1}`,
      })),
      { type: "wait_frames", count: 2, label: "settle held pose" },
      { type: "checkpoint", id: "before_release" },
      { type: "set_button", hand, button: "squeeze", value: 0, settleFrames: 2, label: "release squeeze" },
      { type: "checkpoint", id: "after_release" },
      {
        type: "move_controller_relative",
        hand,
        deltaYUp: { x: 0.2, y: 0.2, z: 0.2 },
        steps: 2,
        label: "retract controller after release",
      },
      { type: "checkpoint", id: "after_release_retract" },
      { type: "wait_frames", count: pacingFrames, label: "sample frame cadence" },
      { type: "exit_session", label: "clean exit" },
      { type: "checkpoint", id: "after_exit" },
    ],
  };
}

/**
 * Execute `buildGrabMoveReleaseScenario` on a harness and attach the full set of
 * A0-02b / XR-01b quantitative assertions (independent commanded displacement check,
 * grip displacement check, un-squeezed immobility, post-release immobility, and
 * `origin: "xr"` Core publish verification).
 */
export async function runGrabMoveReleaseScenario(
  harness: XREmulatorCIHarness,
  options: GrabMoveScenarioOptions,
): Promise<XRScenarioEvidence> {
  const hand: XRControllerHand = options.hand ?? "right";
  const legs = options.moveLegsYUp ?? DEFAULT_GRAB_MOVE_LEGS_Y_UP;
  const commandedDelta: XRVector3Tuple = legs.reduce(
    (acc, leg) => ({ x: acc.x + leg.x, y: acc.y + leg.y, z: acc.z + leg.z }),
    { x: 0, y: 0, z: 0 },
  );
  const scenario = buildGrabMoveReleaseScenario(options);

  return harness.runScenario(scenario, ({ checkpoints }) => {
    const id = options.targetInstanceId;
    const beforeGrab = checkpoints["before_grab"];
    const afterFreeMove = checkpoints["after_free_move"];
    const atGrab = checkpoints["at_grab"];
    const beforeRelease = checkpoints["before_release"];
    const afterRelease = checkpoints["after_release"];
    const afterRetract = checkpoints["after_release_retract"];
    const afterExit = checkpoints["after_exit"];

    const checks: XRScenarioCheck[] = [];
    const posAt = (cp: XRCheckpointRecord | undefined): XRVector3Tuple | null =>
      cp?.instancePositionsYUp[id] ?? null;

    const pStart = posAt(beforeGrab);
    const pFree = posAt(afterFreeMove);
    const pRelease = posAt(afterRelease);
    const pRetract = posAt(afterRetract);
    const gGrab = atGrab?.gripWorldYUp[hand] ?? null;
    const gBeforeRelease = beforeRelease?.gripWorldYUp[hand] ?? null;

    checks.push({
      name: "immersive-vr session active during grab",
      passed: atGrab?.sessionPhase === "active" && atGrab?.sessionMode === "immersive-vr",
      detail: `phase=${atGrab?.sessionPhase ?? "missing"}, mode=${atGrab?.sessionMode ?? "null"}`,
    });

    const freeMoveErr = pStart && pFree ? maxAxisErrorM(pFree, pStart) : Number.POSITIVE_INFINITY;
    checks.push({
      name: "part unmoved by un-squeezed controller",
      passed: freeMoveErr === 0,
      detail: `maxAxisErrorM=${freeMoveErr}`,
    });

    const grabStarts = harness.recordedGrabEvents.filter((e) => e.kind === "grab_start").length;
    const grabEnds = harness.recordedGrabEvents.filter((e) => e.kind === "grab_end").length;
    checks.push({
      name: "exactly one grab started and ended",
      passed: grabStarts === 1 && grabEnds === 1,
      detail: `starts=${grabStarts}, ends=${grabEnds}`,
    });

    const gripExpected =
      pStart && gGrab && gBeforeRelease
        ? expectedGrabFinalPositionYUp(pStart, gGrab, gBeforeRelease)
        : null;
    const errVsGrip =
      pRelease && gripExpected ? maxAxisErrorM(pRelease, gripExpected) : Number.POSITIVE_INFINITY;
    checks.push({
      name: "part final position equals start + controller grip displacement",
      passed: errVsGrip < XR_POSITION_TOLERANCE_M,
      detail: `maxAxisErrorM=${errVsGrip} (tol=${XR_POSITION_TOLERANCE_M})`,
    });

    const commandedExpected: XRVector3Tuple | null = pStart
      ? {
          x: pStart.x + commandedDelta.x,
          y: pStart.y + commandedDelta.y,
          z: pStart.z + commandedDelta.z,
        }
      : null;
    const errVsCommand =
      pRelease && commandedExpected
        ? maxAxisErrorM(pRelease, commandedExpected)
        : Number.POSITIVE_INFINITY;
    checks.push({
      name: "part final position equals start + commanded displacement",
      passed: errVsCommand < XR_POSITION_TOLERANCE_M,
      detail: `maxAxisErrorM=${errVsCommand} (tol=${XR_POSITION_TOLERANCE_M})`,
    });

    const travelled =
      pStart && pRelease
        ? Math.hypot(pRelease.x - pStart.x, pRelease.y - pStart.y, pRelease.z - pStart.z)
        : 0;
    const expectedTravel = Math.hypot(commandedDelta.x, commandedDelta.y, commandedDelta.z);
    checks.push({
      name: "part travelled commanded distance",
      passed: Math.abs(travelled - expectedTravel) < XR_POSITION_TOLERANCE_M && travelled > 0.3,
      detail: `travelledM=${travelled.toFixed(5)}, expectedM=${expectedTravel.toFixed(5)}`,
    });

    const retractErr =
      pRelease && pRetract ? maxAxisErrorM(pRetract, pRelease) : Number.POSITIVE_INFINITY;
    checks.push({
      name: "part stays put after release",
      passed: retractErr === 0,
      detail: `maxAxisErrorM=${retractErr}`,
    });

    const moveMsg = harness.publishedMessages.find(
      (m) => m.origin === "xr" && m.command.type === "move_instance" && m.command.id === id,
    );
    checks.push({
      name: "release emitted move_instance publish with origin='xr'",
      passed: Boolean(moveMsg),
      detail: moveMsg ? `id=${moveMsg.id}, baseRev=${moveMsg.base_revision}` : "missing",
    });

    checks.push({
      name: "session returned cleanly to idle after exit",
      passed: afterExit?.sessionPhase === "idle" && afterExit?.sessionMode === null,
      detail: `phase=${afterExit?.sessionPhase ?? "missing"}`,
    });

    return checks;
  });
}

/**
 * Scripted viewer-pose walk & head-turn scenario verifying deterministic +Y-up → +Z-up
 * pose synchronization through `XRSessionManager` and graceful recovery on headset-initiated
 * session interruption (e.g. Meta Quest Home button / tracking loss).
 */
export function buildViewerWalkAndInterruptionScenario(
  deviceProfileId: string = META_QUEST_3_PROFILE_ID,
): XRScenarioDefinition {
  const yaw90Half = Math.SQRT1_2;
  return {
    id: "xr01b-viewer-walk-and-interruption",
    title: "Scripted Viewer Pose Walk and External Session Interruption",
    description:
      "Moves the emulated headset pose across two waypoints in WebXR +Y-up space, verifies Kinetra +Z-up conversion, and simulates a headset-initiated session exit.",
    deviceProfileId,
    steps: [
      { type: "enter_session", mode: "immersive-vr", referenceSpaceType: "local-floor" },
      { type: "wait_frames", count: 1 },
      { type: "checkpoint", id: "initial_pose" },
      {
        type: "set_viewer_pose",
        poseYUp: {
          position: { x: 0.4, y: 1.65, z: -0.8 },
          orientation: { x: 0, y: yaw90Half, z: 0, w: yaw90Half },
        },
        label: "step forward and turn head +90deg yaw",
      },
      { type: "checkpoint", id: "walked_pose" },
      { type: "exit_session", external: true, label: "headset home button interruption" },
      { type: "checkpoint", id: "after_interruption" },
    ],
  };
}

export async function runViewerWalkAndInterruptionScenario(
  harness: XREmulatorCIHarness,
): Promise<XRScenarioEvidence> {
  const scenario = buildViewerWalkAndInterruptionScenario(harness.profile.id);
  return harness.runScenario(scenario, ({ checkpoints }) => {
    const walked = checkpoints["walked_pose"];
    const interrupted = checkpoints["after_interruption"];
    const zUpPos = walked?.viewerPoseKinetraZUp?.position;

    const posMatches =
      zUpPos !== undefined &&
      Math.abs(zUpPos.x - 0.4) < 1e-6 &&
      Math.abs(zUpPos.y - 0.8) < 1e-6 &&
      Math.abs(zUpPos.z - 1.65) < 1e-6;

    return [
      {
        name: "viewer pose converted accurately from WebXR +Y-up to Kinetra +Z-up",
        passed: posMatches,
        detail: zUpPos ? `(${zUpPos.x}, ${zUpPos.y}, ${zUpPos.z})` : "missing",
      },
      {
        name: "external interruption transitions cleanly back to idle with fallback notice",
        passed:
          interrupted?.sessionPhase === "idle" &&
          harness.manager.currentState.fallbackActive === true &&
          harness.manager.currentState.fallbackReason === "session_interrupted",
        detail: `phase=${interrupted?.sessionPhase ?? "missing"}, reason=${harness.manager.currentState.fallbackReason}`,
      },
    ];
  });
}
