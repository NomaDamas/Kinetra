import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CommandBatch,
  MoveInstance,
  Project,
  Quaternion,
  WorldPosition,
} from "@kinetra/schemas";
import { describe, expect, it, vi } from "vitest";
import { quatAngleBetween, quatFromAxisAngle } from "../src/gizmo/math.ts";
import { distance3, IDENTITY_QUAT, normalizeQuat, rotateVec3ByQuat } from "../src/viewport/math.ts";
import {
  buildOpenXRInteractionProfileSuggestions,
  buildOpenXRStagePosePair,
  createDefaultOpenXRActionMap,
  createUnprobedOpenXRCapabilityReport,
  describeOpenXRFallbackReason,
  evaluateOpenXRProbeSnapshot,
  findOpenXRAction,
  getOpenXRProfileBindings,
  isFiniteKinetraSiPose,
  isFiniteOpenXRStagePose,
  kinetraPosToOpenXRStageYUp,
  kinetraQuatToOpenXRStageYUp,
  kinetraSiPoseToOpenXRStage,
  OPENXR_ADAPTER_DEFAULT_PROVENANCE,
  OPENXR_EXTENSION_EYE_GAZE,
  OPENXR_EXTENSION_FB_PASSTHROUGH,
  OPENXR_EXTENSION_HAND_TRACKING,
  OPENXR_HARDWARE_UNVERIFIED_NOTICE,
  OPENXR_HARDWARE_VERIFIED_NOTICE,
  OPENXR_SEMANTIC_ACTIONS,
  OpenXRRuntimeAdapter,
  openXRStagePoseToKinetraSi,
  openXRStagePoseToWebXrYUp,
  openXRStageYUpPosToKinetra,
  openXRStageYUpQuatToKinetra,
  probeOpenXRCapabilities,
  selectPreferredOpenXRReferenceSpace,
  validateOpenXRActionMap,
  webXrYUpPoseToOpenXRStage,
  type OpenXRActionMapDescriptor,
  type OpenXRFallbackReason,
  type OpenXRRuntimeBridgeLike,
  type OpenXRRuntimeProbeSnapshot,
  type OpenXRStagePose,
} from "../src/xr/openxr/index.ts";
import type { WorkbenchTransform } from "../src/xr/workbench/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function loadFourWheelCarProject(): Project {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "Project.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as Project;
}

function makeReadyProbeSnapshot(
  overrides: Partial<OpenXRRuntimeProbeSnapshot> = {},
): OpenXRRuntimeProbeSnapshot {
  return {
    runtimeAvailable: true,
    initialized: true,
    runtimeName: "Monado OpenXR",
    apiVersion: "1.1.38",
    systemName: "Meta Quest 3 via OpenXR",
    supportedReferenceSpaces: ["STAGE", "LOCAL_FLOOR", "LOCAL", "VIEW"],
    enabledExtensions: [OPENXR_EXTENSION_HAND_TRACKING, OPENXR_EXTENSION_FB_PASSTHROUGH],
    supportedRefreshRatesHz: [72, 90, 120],
    hardwareVerified: false,
    ...overrides,
  };
}

describe("OpenXR pose mapping (Kinetra +Z-up SI <-> WebXR +Y-up <-> OpenXR +Y-up stage)", () => {
  it("maps canonical Kinetra +Z-up basis vectors into OpenXR +Y-up stage basis", () => {
    const right = kinetraPosToOpenXRStageYUp({ x: 1, y: 0, z: 0 });
    const forward = kinetraPosToOpenXRStageYUp({ x: 0, y: 1, z: 0 });
    const up = kinetraPosToOpenXRStageYUp({ x: 0, y: 0, z: 1 });

    expect(right).toEqual({ x: 1, y: 0, z: 0 });
    expect(forward).toEqual({ x: 0, y: 0, z: -1 });
    expect(up).toEqual({ x: 0, y: 1, z: 0 });

    expect(openXRStageYUpPosToKinetra(right)).toEqual({ x: 1, y: 0, z: 0 });
    expect(openXRStageYUpPosToKinetra(forward)).toEqual({ x: 0, y: 1, z: 0 });
    expect(openXRStageYUpPosToKinetra(up)).toEqual({ x: 0, y: 0, z: 1 });
  });

  it("round-trips arbitrary 3D positions and quaternions and preserves physical vector rotations", () => {
    const kinetraPos: WorldPosition = { x: 1.42, y: -2.75, z: 0.93 };
    const axis = { x: 0.25, y: -0.6, z: 0.76 };
    const kinetraQuat: Quaternion = quatFromAxisAngle(axis, 1.13);

    const stagePose = kinetraSiPoseToOpenXRStage(kinetraPos, kinetraQuat, {
      referenceSpace: "STAGE",
    });
    expect(stagePose.referenceSpace).toBe("STAGE");
    expect(stagePose.positionValid).toBe(true);
    expect(stagePose.orientationValid).toBe(true);

    const roundTrip = openXRStagePoseToKinetraSi(stagePose);
    expect(roundTrip).not.toBeNull();
    expect(distance3(roundTrip!.position, kinetraPos)).toBeLessThan(1e-12);
    expect(quatAngleBetween(roundTrip!.orientation, kinetraQuat)).toBeLessThan(1e-7);

    // Rotating a test vector in Kinetra +Z-up then converting to OpenXR +Y-up must equal
    // converting the vector to OpenXR +Y-up first then rotating by the converted OpenXR quaternion.
    const sampleVec: WorldPosition = { x: 0.7, y: 1.2, z: -0.45 };
    const rotatedThenMapped = kinetraPosToOpenXRStageYUp(rotateVec3ByQuat(sampleVec, kinetraQuat));
    const mappedThenRotated = rotateVec3ByQuat(
      kinetraPosToOpenXRStageYUp(sampleVec),
      kinetraQuatToOpenXRStageYUp(kinetraQuat),
    );
    expect(distance3(rotatedThenMapped, mappedThenRotated)).toBeLessThan(1e-12);

    // Direct quaternion inverse parity
    const backQuat = openXRStageYUpQuatToKinetra(stagePose.orientation);
    expect(quatAngleBetween(backQuat, kinetraQuat)).toBeLessThan(1e-7);
  });

  it("composes and inverts WorkbenchTransform (tabletop scale, yaw, stage offset) losslessly", () => {
    const workbench: WorkbenchTransform = {
      positionYUp: { x: 0.35, y: 0.85, z: -0.75 },
      yawRad: Math.PI / 3,
      scale: 0.25,
    };

    const kinetraPos: WorldPosition = { x: -0.6, y: 1.8, z: 0.44 };
    const kinetraQuat = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, -0.72);

    const stagePose = kinetraSiPoseToOpenXRStage(kinetraPos, kinetraQuat, {
      referenceSpace: "LOCAL_FLOOR",
      workbench,
    });
    expect(stagePose.referenceSpace).toBe("LOCAL_FLOOR");

    const backKinetra = openXRStagePoseToKinetraSi(stagePose, { workbench });
    expect(backKinetra).not.toBeNull();
    expect(distance3(backKinetra!.position, kinetraPos)).toBeLessThan(1e-12);
    expect(quatAngleBetween(backKinetra!.orientation, kinetraQuat)).toBeLessThan(1e-7);

    // WebXR +Y-up <-> OpenXR stage +Y-up parity under the same workbench transform
    const pair = buildOpenXRStagePosePair(
      { position: kinetraPos, orientation: kinetraQuat },
      { referenceSpace: "LOCAL_FLOOR", workbench },
    );
    expect(distance3(pair.openxrStage.position, stagePose.position)).toBeLessThan(1e-12);
    expect(quatAngleBetween(pair.openxrStage.orientation, stagePose.orientation)).toBeLessThan(1e-7);

    const backWebXr = openXRStagePoseToWebXrYUp(pair.openxrStage, { workbench });
    expect(backWebXr).not.toBeNull();
    expect(distance3(backWebXr!.position, pair.webxrYUp.position)).toBeLessThan(1e-12);
    expect(quatAngleBetween(backWebXr!.orientation, pair.webxrYUp.orientation)).toBeLessThan(1e-7);

    const forwardFromWebXr = webXrYUpPoseToOpenXRStage(backWebXr!, {
      referenceSpace: "LOCAL_FLOOR",
      workbench,
    });
    expect(distance3(forwardFromWebXr.position, stagePose.position)).toBeLessThan(1e-12);
  });

  it("rejects untracked or non-finite OpenXR stage poses cleanly", () => {
    const invalidPositionFlag: OpenXRStagePose = {
      position: { x: 0, y: 1, z: -1 },
      orientation: IDENTITY_QUAT,
      referenceSpace: "STAGE",
      positionValid: false,
      orientationValid: true,
    };
    const invalidOrientationFlag: OpenXRStagePose = {
      position: { x: 0, y: 1, z: -1 },
      orientation: IDENTITY_QUAT,
      referenceSpace: "STAGE",
      positionValid: true,
      orientationValid: false,
    };
    const nanPose: OpenXRStagePose = {
      position: { x: Number.NaN, y: 1, z: 0 },
      orientation: IDENTITY_QUAT,
      referenceSpace: "STAGE",
      positionValid: true,
      orientationValid: true,
    };
    const zeroQuatPose: OpenXRStagePose = {
      position: { x: 0, y: 1, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 0 },
      referenceSpace: "STAGE",
      positionValid: true,
      orientationValid: true,
    };

    for (const bad of [invalidPositionFlag, invalidOrientationFlag, nanPose, zeroQuatPose]) {
      expect(isFiniteOpenXRStagePose(bad)).toBe(false);
      expect(openXRStagePoseToKinetraSi(bad)).toBeNull();
      expect(openXRStagePoseToWebXrYUp(bad)).toBeNull();
    }

    expect(isFiniteKinetraSiPose({ position: { x: 1, y: 2, z: 3 }, orientation: IDENTITY_QUAT })).toBe(true);
    expect(isFiniteKinetraSiPose({ position: { x: 1, y: 2, z: 3 }, orientation: { x: 0, y: 0, z: 0, w: 0 } })).toBe(false);
  });
});

describe("OpenXR action-map descriptor (grab / rotate / menu / voice / pose / haptic)", () => {
  it("provides a valid default OpenXR action map covering grab, rotate, menu, and voice", () => {
    const actionMap = createDefaultOpenXRActionMap();
    const validation = validateOpenXRActionMap(actionMap);

    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(actionMap.provenance).toEqual(OPENXR_ADAPTER_DEFAULT_PROVENANCE);
    expect(actionMap.provenance.badge).toBe("default");
    expect(actionMap.provenance.source.ref.length).toBeGreaterThan(0);

    for (const actionId of OPENXR_SEMANTIC_ACTIONS) {
      expect(findOpenXRAction(actionMap, actionId)).not.toBeNull();
    }

    expect(findOpenXRAction(actionMap, "grab_grip")?.coreTarget).toBe("move_instance");
    expect(findOpenXRAction(actionMap, "grab_trigger")?.coreTarget).toBe("snap_joint_batch");
    expect(findOpenXRAction(actionMap, "rotate_twist")?.coreTarget).toBe("move_instance");
    expect(findOpenXRAction(actionMap, "menu_delete")?.coreTarget).toBe("delete");
    expect(findOpenXRAction(actionMap, "menu_duplicate")?.coreTarget).toBe("duplicate");
    expect(findOpenXRAction(actionMap, "menu_undo")?.coreTarget).toBe("undo");
    expect(findOpenXRAction(actionMap, "menu_redo")?.coreTarget).toBe("redo");
    expect(findOpenXRAction(actionMap, "voice_push_to_talk")?.coreTarget).toBe("voice_transcribe");
  });

  it("builds Khronos interaction profile binding suggestions for Touch, Index, and Hand Interaction EXT", () => {
    const actionMap = createDefaultOpenXRActionMap({ referenceSpace: "LOCAL_FLOOR", priority: 2 });
    expect(actionMap.referenceSpace).toBe("LOCAL_FLOOR");
    expect(actionMap.priority).toBe(2);

    const touchBindings = getOpenXRProfileBindings(
      actionMap,
      "/interaction_profiles/oculus/touch_controller",
    );
    expect(touchBindings.some((b) => b.actionId === "grab_grip" && b.path.endsWith("/input/squeeze/value"))).toBe(true);
    expect(touchBindings.some((b) => b.actionId === "rotate_twist" && b.path.endsWith("/input/thumbstick"))).toBe(true);
    expect(touchBindings.some((b) => b.actionId === "menu_toggle" && b.path.endsWith("/input/menu/click"))).toBe(true);
    expect(touchBindings.some((b) => b.actionId === "haptic_pulse" && b.path.endsWith("/output/haptic"))).toBe(true);

    const suggestions = buildOpenXRInteractionProfileSuggestions(actionMap);
    expect(suggestions.length).toBe(actionMap.supportedProfiles.length);

    const handSuggestion = suggestions.find(
      (s) => s.interactionProfile === "/interaction_profiles/ext/hand_interaction_ext",
    );
    expect(handSuggestion).toBeDefined();
    expect(
      handSuggestion!.suggestedBindings.some(
        (b) => b.action === "kinetra_assembly/grab_trigger" && b.binding === "/user/hand/right/input/pinch_ext/value",
      ),
    ).toBe(true);
  });

  it("rejects malformed action maps during validation", () => {
    const base = createDefaultOpenXRActionMap();
    const invalid: OpenXRActionMapDescriptor = {
      ...base,
      actionSetName: "Bad-Name!",
      priority: -1,
      actions: [
        {
          id: "grab_grip",
          openxrName: "grab_grip",
          localizedName: "Grab",
          group: "grab",
          valueType: "float",
          subactionPaths: ["/user/hand/left"],
          coreTarget: "move_instance",
          bindings: [
            {
              profile: "/interaction_profiles/oculus/touch_controller",
              hand: "left",
              path: "/user/hand/left/output/haptic",
            },
          ],
        },
        {
          id: "haptic_pulse",
          openxrName: "grab_grip",
          localizedName: "Haptic",
          group: "haptic",
          valueType: "haptic",
          subactionPaths: [],
          coreTarget: "haptic_feedback",
          bindings: [
            {
              profile: "/interaction_profiles/oculus/touch_controller",
              hand: "left",
              path: "/invalid/path",
            },
          ],
        },
      ],
    };

    const result = validateOpenXRActionMap(invalid);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("actionSetName"))).toBe(true);
    expect(result.errors.some((e) => e.includes("priority"))).toBe(true);
    expect(result.errors.some((e) => e.includes("Duplicate OpenXR action name"))).toBe(true);
    expect(result.errors.some((e) => e.includes("/input/"))).toBe(true);
    expect(result.errors.some((e) => e.includes("invalid OpenXR binding path"))).toBe(true);
    expect(result.errors.some((e) => e.includes('missing required group "rotate"'))).toBe(true);
    expect(result.errors.some((e) => e.includes('missing required group "menu"'))).toBe(true);
  });
});

describe("OpenXR runtime capability probe & graceful desktop fallback", () => {
  it("starts with an honest unprobed desktop fallback report", () => {
    const unprobed = createUnprobedOpenXRCapabilityReport();
    expect(unprobed.probed).toBe(false);
    expect(unprobed.canEnterOpenXR).toBe(false);
    expect(unprobed.fallbackToDesktop).toBe(true);
    expect(unprobed.fallbackReason).toBe("runtime_absent");
    expect(unprobed.hardwareVerified).toBe(false);
    expect(unprobed.hardwareVerificationNotice).toBe(OPENXR_HARDWARE_UNVERIFIED_NOTICE);
    expect(unprobed.hardwareVerificationNotice).toContain("[확인 필요]");
  });

  it("falls back cleanly to desktop when bridge is null or throws during probing", async () => {
    const absent = await probeOpenXRCapabilities(null);
    expect(absent.probed).toBe(true);
    expect(absent.canEnterOpenXR).toBe(false);
    expect(absent.fallbackToDesktop).toBe(true);
    expect(absent.fallbackReason).toBe("runtime_absent");
    expect(absent.fallbackMessage).toBe(describeOpenXRFallbackReason("runtime_absent"));

    const crashingBridge: OpenXRRuntimeBridgeLike = {
      probeCapabilities() {
        throw new Error("OpenXRInterface.initialize() returned false");
      },
    };
    const failed = await probeOpenXRCapabilities(crashingBridge);
    expect(failed.probed).toBe(true);
    expect(failed.canEnterOpenXR).toBe(false);
    expect(failed.fallbackToDesktop).toBe(true);
    expect(failed.fallbackReason).toBe("loader_init_failed");
    expect(failed.fallbackMessage).toContain("OpenXRInterface.initialize() returned false");
  });

  it("classifies missing HMD, unsupported reference space, and closed GD conditional gate", () => {
    const noHmd = evaluateOpenXRProbeSnapshot(makeReadyProbeSnapshot({ systemName: null }));
    expect(noHmd.canEnterOpenXR).toBe(false);
    expect(noHmd.fallbackReason).toBe("hmd_not_connected");

    const viewOnly = evaluateOpenXRProbeSnapshot(
      makeReadyProbeSnapshot({ supportedReferenceSpaces: ["VIEW"] }),
    );
    expect(viewOnly.canEnterOpenXR).toBe(false);
    expect(viewOnly.fallbackReason).toBe("reference_space_unsupported");

    const gateClosed = evaluateOpenXRProbeSnapshot(makeReadyProbeSnapshot(), {
      gdTrackGateOpen: false,
    });
    expect(gateClosed.canEnterOpenXR).toBe(false);
    expect(gateClosed.fallbackToDesktop).toBe(true);
    expect(gateClosed.fallbackReason).toBe("gd_track_gate_closed");
    expect(gateClosed.hardwareVerified).toBe(false);
  });

  it("selects preferred reference space and reports extensions & honest hardware verification", () => {
    expect(selectPreferredOpenXRReferenceSpace(["LOCAL", "LOCAL_FLOOR"])).toBe("LOCAL_FLOOR");
    expect(selectPreferredOpenXRReferenceSpace(["VIEW"])).toBeNull();

    const syntheticReady = evaluateOpenXRProbeSnapshot(
      makeReadyProbeSnapshot({
        supportedReferenceSpaces: ["LOCAL_FLOOR", "LOCAL"],
        enabledExtensions: [OPENXR_EXTENSION_HAND_TRACKING, OPENXR_EXTENSION_EYE_GAZE],
        hardwareVerified: false,
      }),
    );
    expect(syntheticReady.canEnterOpenXR).toBe(true);
    expect(syntheticReady.fallbackToDesktop).toBe(false);
    expect(syntheticReady.selectedReferenceSpace).toBe("LOCAL_FLOOR");
    expect(syntheticReady.supportsHandTracking).toBe(true);
    expect(syntheticReady.supportsEyeGaze).toBe(true);
    expect(syntheticReady.supportsPassthrough).toBe(false);
    expect(syntheticReady.hardwareVerified).toBe(false);
    expect(syntheticReady.hardwareVerificationNotice).toBe(OPENXR_HARDWARE_UNVERIFIED_NOTICE);

    const physicalReady = evaluateOpenXRProbeSnapshot(
      makeReadyProbeSnapshot({ hardwareVerified: true }),
    );
    expect(physicalReady.canEnterOpenXR).toBe(true);
    expect(physicalReady.hardwareVerified).toBe(true);
    expect(physicalReady.hardwareVerificationNotice).toBe(OPENXR_HARDWARE_VERIFIED_NOTICE);
  });
});

describe("OpenXRRuntimeAdapter lifecycle, frame mapping & Core Hub command parity", () => {
  it("gracefully enters desktop fallback when runtime is absent or session init fails", async () => {
    const fallbackEvents: { reason: OpenXRFallbackReason; message: string | null }[] = [];
    const adapter = new OpenXRRuntimeAdapter({
      bridge: null,
      onDesktopFallback(reason, message) {
        fallbackEvents.push({ reason, message });
      },
    });

    const stateAfterEnter = await adapter.enter();
    expect(stateAfterEnter.status).toBe("fallback_desktop");
    expect(stateAfterEnter.fallbackActive).toBe(true);
    expect(stateAfterEnter.fallbackReason).toBe("runtime_absent");
    expect(fallbackEvents.length).toBe(1);
    expect(fallbackEvents[0]!.reason).toBe("runtime_absent");

    const lossBridge: OpenXRRuntimeBridgeLike = {
      probeCapabilities: () => makeReadyProbeSnapshot(),
      initializeSession: () => ({ sessionId: "xr-lost", state: "LOSS_PENDING" }),
    };
    const lossAdapter = new OpenXRRuntimeAdapter({ bridge: lossBridge });
    const lostState = await lossAdapter.enter();
    expect(lostState.status).toBe("fallback_desktop");
    expect(lostState.fallbackActive).toBe(true);
    expect(lostState.fallbackReason).toBe("session_lost");
  });

  it("rejects an invalid action map on enter() with action_set_binding_failed fallback", async () => {
    const brokenMap: OpenXRActionMapDescriptor = {
      ...createDefaultOpenXRActionMap(),
      actionSetName: "INVALID-SET",
    };
    const adapter = new OpenXRRuntimeAdapter({
      bridge: { probeCapabilities: () => makeReadyProbeSnapshot() },
      actionMap: brokenMap,
    });

    const state = await adapter.enter();
    expect(state.status).toBe("fallback_desktop");
    expect(state.fallbackReason).toBe("action_set_binding_failed");
  });

  it("maps live OpenXR frames into Kinetra +Z-up poses with zero commands emitted during motion (I4)", async () => {
    const endSession = vi.fn();
    const bridge: OpenXRRuntimeBridgeLike = {
      probeCapabilities: () => makeReadyProbeSnapshot({ supportedReferenceSpaces: ["LOCAL_FLOOR"] }),
      initializeSession: () => ({ sessionId: "oxr-01", state: "FOCUSED" }),
      endSession,
    };

    const workbench: WorkbenchTransform = {
      positionYUp: { x: 0, y: 0.8, z: -0.6 },
      yawRad: 0,
      scale: 0.5,
    };

    const adapter = new OpenXRRuntimeAdapter({ bridge, workbenchTransform: workbench });
    const entered = await adapter.enter();
    expect(entered.status).toBe("active");
    expect(entered.sessionId).toBe("oxr-01");
    expect(entered.activeReferenceSpace).toBe("LOCAL_FLOOR");
    expect(entered.actionMap.referenceSpace).toBe("LOCAL_FLOOR");

    const expectedGripKinetra: WorldPosition = { x: 0.4, y: 0.2, z: 0.3 };
    const expectedGripQuat = normalizeQuat(quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 4));
    const rightGripStage = kinetraSiPoseToOpenXRStage(expectedGripKinetra, expectedGripQuat, {
      referenceSpace: "LOCAL_FLOOR",
      workbench,
    });

    const resolved = adapter.mapInputFrame({
      timestampMs: 1200,
      headPoseStage: {
        position: { x: 0, y: 1.65, z: 0 },
        orientation: IDENTITY_QUAT,
        referenceSpace: "LOCAL_FLOOR",
        positionValid: true,
        orientationValid: true,
      },
      hands: {
        right: {
          gripPoseStage: rightGripStage,
          gripValue: 0.9,
          triggerValue: 0.2,
          actionsPressed: ["grab_grip"],
        },
      },
    });

    expect(resolved.headPoseKinetra).not.toBeNull();
    expect(resolved.hands.right?.gripEngaged).toBe(true);
    expect(resolved.hands.right?.triggerEngaged).toBe(false);
    expect(resolved.hands.right?.gripPoseKinetra).not.toBeNull();
    expect(distance3(resolved.hands.right!.gripPoseKinetra!.position, expectedGripKinetra)).toBeLessThan(1e-12);
    expect(quatAngleBetween(resolved.hands.right!.gripPoseKinetra!.orientation, expectedGripQuat)).toBeLessThan(1e-7);

    // Invariant I4: continuous frame sampling emits zero Core commands.
    expect(adapter.getState().emittedCommandCount).toBe(0);
    expect(adapter.getState().lastFrameTimestampMs).toBe(1200);

    const exited = await adapter.exit();
    expect(endSession).toHaveBeenCalledWith("oxr-01");
    expect(exited.status).toBe("ready");
    expect(exited.sessionId).toBeNull();
  });

  it("emits canonical origin='xr' Core Hub Publish/Request commands for grab, rotate, and menu actions (I1/I2)", () => {
    const project = loadFourWheelCarProject();
    const firstInstance = project.design!.instances![0]!;
    const workbench: WorkbenchTransform = {
      positionYUp: { x: 0.2, y: 0.85, z: -0.7 },
      yawRad: 0.4,
      scale: 0.25,
    };

    const adapter = new OpenXRRuntimeAdapter({ workbenchTransform: workbench });

    // 1. Grab release -> canonical move_instance Publish (origin: "xr")
    const targetPos: WorldPosition = { x: 1.1, y: -0.35, z: 0.65 };
    const targetQuat = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, 0.5);
    const releasedStagePose = kinetraSiPoseToOpenXRStage(targetPos, targetQuat, { workbench });

    const grabCmd = adapter.buildGrabReleaseCommand({
      commandId: "oxr-grab-1",
      baseRevision: 4,
      instanceId: firstInstance.id,
      releasedStagePose,
    });
    expect(grabCmd).not.toBeNull();
    expect(grabCmd!.kind).toBe("publish");
    expect(grabCmd!.publish?.origin).toBe("xr");
    expect(grabCmd!.publish?.base_revision).toBe(4);
    const moveCmd = grabCmd!.command as MoveInstance;
    expect(moveCmd.type).toBe("move_instance");
    expect(moveCmd.id).toBe(firstInstance.id);
    expect(distance3(moveCmd.pose.position, targetPos)).toBeLessThan(1e-12);
    expect(quatAngleBetween(moveCmd.pose.orientation, targetQuat)).toBeLessThan(1e-7);
    expect(moveCmd.pose.badge).toBe("declared");
    expect(moveCmd.pose.source.ref).toContain("OpenXR");

    // 2. Rotate -> canonical move_instance Publish (origin: "xr") with snap tag provenance
    const rotatedQuat = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2);
    const rotatedStagePose = kinetraSiPoseToOpenXRStage(targetPos, rotatedQuat, { workbench });
    const rotateCmd = adapter.buildRotateCommand({
      commandId: "oxr-rot-1",
      baseRevision: 5,
      instanceId: firstInstance.id,
      rotatedStagePose,
      mode: "two-hand",
      angleSnapped: true,
      snapStepDeg: 45,
    });
    expect(rotateCmd).not.toBeNull();
    expect(rotateCmd!.publish?.origin).toBe("xr");
    const rotMove = rotateCmd!.command as MoveInstance;
    expect(rotMove.type).toBe("move_instance");
    expect(quatAngleBetween(rotMove.pose.orientation, rotatedQuat)).toBeLessThan(1e-7);
    expect(rotMove.pose.source.ref).toContain("snap=45deg");

    // 3. Menu duplicate -> canonical atomic Publish (origin: "xr")
    const dupCmd = adapter.buildMenuCommand({
      action: "menu_duplicate",
      commandId: "oxr-dup-1",
      project,
      baseRevision: 6,
      instanceIds: [firstInstance.id],
    });
    expect(dupCmd).not.toBeNull();
    expect(dupCmd!.kind).toBe("publish");
    expect(dupCmd!.publish?.origin).toBe("xr");

    // 4. Menu delete -> canonical atomic Publish (origin: "xr") with dangling-joint cleanup
    const delCmd = adapter.buildMenuCommand({
      action: "menu_delete",
      commandId: "oxr-del-1",
      project,
      baseRevision: 7,
      instanceIds: [firstInstance.id],
    });
    expect(delCmd).not.toBeNull();
    expect(delCmd!.kind).toBe("publish");
    expect(delCmd!.publish?.origin).toBe("xr");
    const batch = delCmd!.command as CommandBatch;
    expect(batch.type).toBe("batch");
    expect(batch.commands.some((c) => c.type === "remove_instance")).toBe(true);

    // 5. Menu undo / redo -> canonical Request (origin: "xr")
    const undoReq = adapter.buildMenuCommand({
      action: "menu_undo",
      commandId: "oxr-undo-1",
    });
    expect(undoReq?.kind).toBe("request");
    expect(undoReq?.request).toEqual({
      type: "request",
      id: "oxr-undo-1",
      action: "undo",
      origin: "xr",
    });

    const redoReq = adapter.buildMenuCommand({
      action: "menu_redo",
      commandId: "oxr-redo-1",
    });
    expect(redoReq?.kind).toBe("request");
    expect(redoReq?.request).toEqual({
      type: "request",
      id: "oxr-redo-1",
      action: "redo",
      origin: "xr",
    });

    expect(adapter.getState().emittedCommandCount).toBe(6);
  });
});
