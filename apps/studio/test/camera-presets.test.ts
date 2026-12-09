import type { BodyPose, Frame, Quaternion } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  applyCameraEasing,
  BUILTIN_CAMERA_PRESETS,
  BUILTIN_PRESET_IDS,
  CAMERA_COORDINATE_FRAME,
  CAMERA_EASING_KINDS,
  CAMERA_PRESET_KIND_LABELS,
  CAMERA_PRESET_KINDS,
  CAMERA_PRESETS_SCHEMA_VERSION,
  CAMERA_V4_HONESTY_NOTICE,
  CameraPresets,
  cameraStateDifference,
  computeTrajectoryHash,
  createBodyFollowPresetInput,
  createDeclaredCameraProvenance,
  DEFAULT_ORBIT_SPEED_RAD_PER_S,
  evaluateCameraPreset,
  interpolateCameraStates,
  lerpAngleRad,
  verifyTrajectoryUnchanged,
  type CameraEvaluationContext,
  type CameraPresetsSnapshot,
} from "../src/camera/index.ts";
import {
  createDefaultCamera,
  DEFAULT_CAMERA_CONSTRAINTS,
  IDENTITY_QUAT,
  type Aabb3,
  type CameraState,
} from "../src/viewport/index.ts";

function quatFromZRotation(angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

function makeRecordedTrajectory(): Frame[] {
  const frames: Frame[] = [];
  for (let tick = 0; tick <= 60; tick += 1) {
    const t = tick * 0.1; // 0.0 s to 6.0 s
    const yaw = t * 0.25;
    const chassisPose: BodyPose = {
      body: "chassis",
      position: { x: t * 1.5, y: Math.sin(t) * 0.4, z: 0.3 + Math.max(0, Math.sin(t * 0.5)) * 0.2 },
      orientation: quatFromZRotation(yaw),
    };
    const wheelPose: BodyPose = {
      body: "wheel_fl",
      position: { x: chassisPose.position.x + 0.35, y: chassisPose.position.y + 0.25, z: 0.12 },
      orientation: quatFromZRotation(yaw),
    };
    const thrusterPose: BodyPose = {
      body: "thruster_rear",
      position: { x: chassisPose.position.x - 0.45, y: chassisPose.position.y, z: 0.32 },
      orientation: quatFromZRotation(yaw),
    };
    frames.push({
      type: "frame",
      run_id: "run-h01a-replay-01",
      tick,
      sim_time_s: t,
      poses: [chassisPose, wheelPose, thrusterPose],
      events: [],
    });
  }
  return frames;
}

describe("H-01a CameraPresets: built-in presets and V5 provenance", () => {
  it("provides all four SC-08 camera preset kinds with Korean labels and V5 default provenance", () => {
    const manager = new CameraPresets();
    const presets = manager.listPresets();

    expect(presets.map((p) => p.kind)).toEqual(CAMERA_PRESET_KINDS);
    expect(presets).toHaveLength(4);
    expect(CAMERA_PRESET_KIND_LABELS).toEqual({
      follow: "추적",
      fixed: "고정",
      orbit: "궤도",
      part_closeup: "부품 근접",
    });

    for (const preset of presets) {
      expect(preset.builtIn).toBe(true);
      expect(preset.name).toBe(CAMERA_PRESET_KIND_LABELS[preset.kind]);
      expect(preset.provenance.badge).toBe("default");
      expect(preset.provenance.source.ref.length).toBeGreaterThan(0);
      expect(preset.provenance.source.locator).toBe(`preset:${preset.kind}`);
    }

    expect(manager.getActivePresetId()).toBe(BUILTIN_PRESET_IDS.follow);
    expect(CAMERA_COORDINATE_FRAME).toBe("right-handed, +Z up");
  });

  it("protects built-in presets from being overwritten or deleted", () => {
    const manager = new CameraPresets();

    expect(() =>
      manager.savePreset({
        id: BUILTIN_PRESET_IDS.fixed,
        name: "Modified Fixed",
        kind: "fixed",
        framing: { distanceM: 10 },
      }),
    ).toThrow(/built-in/i);

    expect(() => manager.deletePreset(BUILTIN_PRESET_IDS.orbit)).toThrow(/built-in/i);
    expect(manager.listPresets()).toHaveLength(BUILTIN_CAMERA_PRESETS.length);
  });

  it("attaches declared V5 provenance to saved custom viewpoints and rejects invalid provenance", () => {
    const manager = new CameraPresets();
    const custom = manager.savePreset({
      name: "발사대 측면",
      kind: "fixed",
      framing: {
        target: { x: 2, y: 0, z: 0.5 },
        distanceM: 5.5,
        azimuthRad: 0.4,
        elevationRad: 0.3,
      },
      declaredBy: "founder",
      declaredAt: "2026-12-09T09:00:00Z",
    });

    expect(custom.builtIn).toBe(false);
    expect(custom.provenance.badge).toBe("declared");
    expect(custom.provenance.source.declared_by).toBe("founder");
    expect(custom.provenance.source.declared_at).toBe("2026-12-09T09:00:00Z");
    expect(custom.provenance.source.ref).toContain("발사대 측면");

    expect(() =>
      manager.savePreset({
        name: "Bad Provenance",
        kind: "fixed",
        framing: {},
        provenance: {
          badge: "declared",
          source: { ref: "   " },
        },
      }),
    ).toThrow(/source\.ref/);

    const declaredHelper = createDeclaredCameraProvenance({
      ref: "Halo 편집기 질문 구간 시점",
      declaredBy: "operator-1",
    });
    expect(declaredHelper.badge).toBe("declared");
    expect(declaredHelper.source.declared_by).toBe("operator-1");
  });
});

describe("H-01a CameraPresets: preset evaluation (follow, fixed, orbit, part_closeup)", () => {
  it("evaluates follow preset on target body, centroid fallback, world offset, and heading alignment", () => {
    const frames = makeRecordedTrajectory();
    const frameAt2s = frames[20]!; // t = 2.0 s, yaw = 0.5 rad

    // Built-in follow tracks centroid when targetBodyId is null.
    const manager = new CameraPresets();
    const centroidView = manager.restorePreset(BUILTIN_PRESET_IDS.follow, {
      simTimeS: frameAt2s.sim_time_s,
      frame: frameAt2s,
    });
    const avgX =
      frameAt2s.poses.reduce((sum, p) => sum + p.position.x, 0) / frameAt2s.poses.length;
    expect(centroidView.state.target.x).toBeCloseTo(avgX, 6);
    expect(centroidView.resolvedTargetBodyId).toBeNull();

    // Custom body-locked follow with heading alignment.
    const chasePreset = manager.savePreset(
      createBodyFollowPresetInput("차체 후방 추적", "chassis", {
        distanceM: 4.0,
        azimuthRad: Math.PI, // behind +X heading
        elevationRad: 0.25,
        targetOffsetM: { x: 0, y: 0, z: 0.2 },
        alignToBodyHeading: true,
      }),
    );

    const evaluated = evaluateCameraPreset(chasePreset, {
      simTimeS: frameAt2s.sim_time_s,
      frame: frameAt2s,
    });
    const chassis = frameAt2s.poses[0]!;
    expect(evaluated.resolvedTargetBodyId).toBe("chassis");
    expect(evaluated.state.target.x).toBeCloseTo(chassis.position.x, 6);
    expect(evaluated.state.target.y).toBeCloseTo(chassis.position.y, 6);
    expect(evaluated.state.target.z).toBeCloseTo(chassis.position.z + 0.2, 6);
    // Azimuth = normalize(pi + 0.5) = -pi + 0.5
    expect(evaluated.state.azimuthRad).toBeCloseTo(-Math.PI + 0.5, 5);
  });

  it("evaluates fixed preset without moving when bodies translate", () => {
    const frames = makeRecordedTrajectory();
    const manager = new CameraPresets();
    const view0 = manager.restorePreset(BUILTIN_PRESET_IDS.fixed, {
      simTimeS: frames[0]!.sim_time_s,
      frame: frames[0]!,
    });
    const view50 = manager.restorePreset(BUILTIN_PRESET_IDS.fixed, {
      simTimeS: frames[50]!.sim_time_s,
      frame: frames[50]!,
    });

    expect(view0.state).toEqual(view50.state);
    expect(view50.resolvedTargetBodyId).toBeNull();
  });

  it("evaluates orbit preset with deterministic angular progression over simTimeS", () => {
    const frames = makeRecordedTrajectory();
    const manager = new CameraPresets();
    const orbitPreset = manager.getPreset(BUILTIN_PRESET_IDS.orbit)!;

    const at0 = evaluateCameraPreset(orbitPreset, {
      simTimeS: 0,
      frame: frames[0]!,
    });
    const at5 = evaluateCameraPreset(orbitPreset, {
      simTimeS: 5,
      frame: frames[0]!,
    });
    const at20 = evaluateCameraPreset(orbitPreset, {
      simTimeS: 20,
      frame: frames[0]!,
    });

    // At 5s with default 20s period -> +90 degrees (+pi/2 rad).
    expect(at5.state.azimuthRad - at0.state.azimuthRad).toBeCloseTo(
      DEFAULT_ORBIT_SPEED_RAD_PER_S * 5,
      6,
    );
    // Full revolution after 20s wraps back to starting azimuth.
    expect(at20.state.azimuthRad).toBeCloseTo(at0.state.azimuthRad, 6);
    expect(at20.state.elevationRad).toBeCloseTo(at0.state.elevationRad, 6);
  });

  it("evaluates part_closeup preset with bounding-box auto-fit and body-local offset", () => {
    const frames = makeRecordedTrajectory();
    const frame = frames[10]!;
    const manager = new CameraPresets();

    const closeup = manager.savePreset({
      id: "preset-thruster-close",
      name: "추력기 근접",
      kind: "part_closeup",
      targetBodyId: "thruster_rear",
      framing: {
        distanceM: 0.8,
        fovYRad: (36 * Math.PI) / 180,
        elevationRad: 0.2,
      },
      framingPadding: 1.5,
      alignToBodyHeading: true,
    });

    const thrusterPos = frame.poses.find((p) => p.body === "thruster_rear")!.position;
    const thrusterBounds: Aabb3 = {
      min: { x: thrusterPos.x - 0.1, y: thrusterPos.y - 0.1, z: thrusterPos.z - 0.1 },
      max: { x: thrusterPos.x + 0.1, y: thrusterPos.y + 0.1, z: thrusterPos.z + 0.1 },
    };

    const withBounds = evaluateCameraPreset(closeup, {
      simTimeS: frame.sim_time_s,
      frame,
      bodyBounds: { thruster_rear: thrusterBounds },
      viewportAspect: 16 / 9,
    });

    expect(withBounds.resolvedTargetBodyId).toBe("thruster_rear");
    expect(withBounds.state.target.x).toBeCloseTo(thrusterPos.x, 6);
    expect(withBounds.state.target.y).toBeCloseTo(thrusterPos.y, 6);
    expect(withBounds.state.target.z).toBeCloseTo(thrusterPos.z, 6);
    // Distance fitted from bounding sphere radius sqrt(3)*0.1 * 1.5 / sin(18 deg)
    const expectedDist = (Math.sqrt(3) * 0.1 * 1.5) / Math.sin((18 * Math.PI) / 180);
    expect(withBounds.state.distanceM).toBeCloseTo(expectedDist, 5);

    // Without bounds, falls back to pose + rotated local offset + framing.distanceM.
    const offsetCloseup = manager.savePreset({
      name: "바퀴 축 근접",
      kind: "part_closeup",
      targetBodyId: "wheel_fl",
      localOffsetM: { x: 0.1, y: 0, z: 0 },
      framing: { distanceM: 0.65 },
    });
    const poseAtZero: BodyPose = {
      body: "wheel_fl",
      position: { x: 1, y: 2, z: 0.2 },
      orientation: quatFromZRotation(Math.PI / 2), // +X rotates to +Y
    };
    const withoutBounds = evaluateCameraPreset(offsetCloseup, {
      simTimeS: 0,
      posesByBody: { wheel_fl: poseAtZero },
    });
    expect(withoutBounds.state.target.x).toBeCloseTo(1, 6);
    expect(withoutBounds.state.target.y).toBeCloseTo(2.1, 6);
    expect(withoutBounds.state.target.z).toBeCloseTo(0.2, 6);
    expect(withoutBounds.state.distanceM).toBeCloseTo(0.65, 6);
  });
});

describe("H-01a CameraPresets: save/restore named viewpoints and smooth transitions", () => {
  it("saves a live CameraState as a named viewpoint and restores it accurately", () => {
    const manager = new CameraPresets();
    const liveCamera: CameraState = createDefaultCamera({
      target: { x: 3.2, y: -1.4, z: 0.85 },
      distanceM: 6.4,
      azimuthRad: 1.15,
      elevationRad: 0.42,
      fovYRad: (52 * Math.PI) / 180,
    });

    const saved = manager.saveViewpointFromState("언덕 정상 시점", liveCamera, {
      declaredBy: "tester",
    });

    expect(manager.findPresetByName("언덕 정상 시점")?.id).toBe(saved.id);
    expect(manager.listPresetsByKind("fixed").some((p) => p.id === saved.id)).toBe(true);

    const restored = manager.restorePreset(saved.id);
    expect(cameraStateDifference(restored.state, liveCamera)).toEqual({
      targetDistanceM: 0,
      distanceDiffM: 0,
      azimuthDiffRad: 0,
      elevationDiffRad: 0,
      fovDiffRad: 0,
    });
  });

  it("interpolates smoothly across ±π azimuth wrap-around and respects easing curves", () => {
    // Shortest arc from +170 deg to -170 deg goes through ±180 deg (+20 deg), NOT 0 deg (-340 deg).
    const fromRad = (170 * Math.PI) / 180;
    const toRad = (-170 * Math.PI) / 180;
    const mid = lerpAngleRad(fromRad, toRad, 0.5);
    expect(Math.abs(mid)).toBeCloseTo(Math.PI, 6);

    for (const easing of CAMERA_EASING_KINDS) {
      expect(applyCameraEasing(0, easing)).toBe(0);
      expect(applyCameraEasing(1, easing)).toBe(1);
    }
    expect(applyCameraEasing(0.5, "linear")).toBeCloseTo(0.5, 6);
    expect(applyCameraEasing(0.5, "ease_in_out_cubic")).toBeCloseTo(0.5, 6);
    expect(applyCameraEasing(0.5, "smoothstep")).toBeCloseTo(0.5, 6);
    expect(applyCameraEasing(0.5, "smootherstep")).toBeCloseTo(0.5, 6);
    expect(applyCameraEasing(0.5, "step")).toBe(0);

    const from = createDefaultCamera({
      target: { x: 0, y: 0, z: 0 },
      distanceM: 1.0,
      azimuthRad: fromRad,
      elevationRad: 0.1,
    });
    const to = createDefaultCamera({
      target: { x: 10, y: 0, z: 2 },
      distanceM: 9.0,
      azimuthRad: toRad,
      elevationRad: 0.5,
    });

    const halfLinear = interpolateCameraStates(from, to, 0.5, "linear");
    expect(halfLinear.target.x).toBeCloseTo(5, 6);
    expect(halfLinear.target.z).toBeCloseTo(1, 6);
    // Logarithmic midpoint between 1 m and 9 m is geometric mean = 3 m.
    expect(halfLinear.distanceM).toBeCloseTo(3, 6);
    expect(Math.abs(halfLinear.azimuthRad)).toBeCloseTo(Math.PI, 6);
    expect(halfLinear.elevationRad).toBeCloseTo(0.3, 6);
  });

  it("supports interactive smooth transitions via selectPreset and settles at end of duration", () => {
    const manager = new CameraPresets();
    const startState = manager.restorePreset(BUILTIN_PRESET_IDS.fixed).state;
    const targetPreset = manager.savePreset({
      id: "preset-wide",
      name: "광각 조감",
      kind: "fixed",
      framing: {
        target: { x: 6, y: 2, z: 1 },
        distanceM: 12,
        azimuthRad: 0.75,
        elevationRad: 0.65,
      },
    });

    manager.selectPreset(targetPreset.id, {
      fromState: startState,
      startTimeS: 1.0,
      transitionDurationS: 1.0,
      easing: "ease_in_out_cubic",
    });

    const atStart = manager.evaluateActive({ simTimeS: 1.0 });
    expect(atStart.transitioning).toBe(true);
    expect(atStart.transitionProgress).toBeCloseTo(0, 6);
    expect(cameraStateDifference(atStart.state, startState).targetDistanceM).toBeCloseTo(0, 6);

    const atHalf = manager.evaluateActive({ simTimeS: 1.5 });
    expect(atHalf.transitioning).toBe(true);
    expect(atHalf.transitionProgress).toBeCloseTo(0.5, 6);
    expect(atHalf.fromPresetId).toBe(BUILTIN_PRESET_IDS.fixed);
    expect(atHalf.state.target.x).toBeCloseTo((startState.target.x + 6) * 0.5, 5);

    const atEnd = manager.evaluateActive({ simTimeS: 2.0 });
    expect(atEnd.transitioning).toBe(false);
    expect(atEnd.transitionProgress).toBe(1);
    expect(atEnd.state.target.x).toBeCloseTo(6, 6);
    expect(manager.getActiveTransition()).toBeNull();
  });

  it("cancels an active transition cleanly and snaps to target preset", () => {
    const manager = new CameraPresets();
    const fromState = manager.restorePreset(BUILTIN_PRESET_IDS.follow).state;
    manager.selectPreset(BUILTIN_PRESET_IDS.fixed, {
      fromState,
      startTimeS: 0,
      transitionDurationS: 2.0,
    });
    expect(manager.getActiveTransition()).not.toBeNull();

    manager.cancelTransition();
    expect(manager.getActiveTransition()).toBeNull();
    const evaluated = manager.evaluateActive({ simTimeS: 0.25 });
    expect(evaluated.transitioning).toBe(false);
    expect(evaluated.activePresetId).toBe(BUILTIN_PRESET_IDS.fixed);
  });
});

describe("H-01a CameraPresets: viewpoint transition keyframes and snapshot persistence", () => {
  it("evaluates multi-keyframe timeline deterministically across forward and backward scrubbing", () => {
    const frames = makeRecordedTrajectory();
    const manager = new CameraPresets();

    const kf0 = manager.addKeyframe({
      id: "kf-intro",
      simTimeS: 0.0,
      presetId: BUILTIN_PRESET_IDS.fixed,
      transitionDurationS: 0,
    });
    const kf1 = manager.addKeyframe({
      id: "kf-follow",
      simTimeS: 2.0,
      presetId: BUILTIN_PRESET_IDS.follow,
      transitionDurationS: 1.0,
      easing: "smoothstep",
    });
    const kf2 = manager.addKeyframe({
      id: "kf-orbit",
      simTimeS: 4.5,
      presetId: BUILTIN_PRESET_IDS.orbit,
      transitionDurationS: 0.5,
      easing: "linear",
    });
    const kf3 = manager.addKeyframe({
      id: "kf-closeup",
      simTimeS: 5.5,
      presetId: BUILTIN_PRESET_IDS.partCloseup,
      transitionDurationS: 0, // hard cut
    });

    expect(manager.listKeyframes().map((k) => k.id)).toEqual([kf0.id, kf1.id, kf2.id, kf3.id]);
    expect(kf1.provenance.badge).toBe("declared");

    // t = 0.5 s -> holding kf0 (fixed), since transition to kf1 starts at 2.0 - 1.0 = 1.0 s.
    const at05 = manager.evaluateAtTime({ simTimeS: 0.5, frame: frames[5]! });
    expect(at05.transitioning).toBe(false);
    expect(at05.activePresetId).toBe(BUILTIN_PRESET_IDS.fixed);

    // t = 1.5 s -> halfway between fixed (kf0) and follow (kf1).
    const at15 = manager.evaluateAtTime({ simTimeS: 1.5, frame: frames[15]! });
    expect(at15.transitioning).toBe(true);
    expect(at15.fromPresetId).toBe(BUILTIN_PRESET_IDS.fixed);
    expect(at15.activePresetId).toBe(BUILTIN_PRESET_IDS.follow);
    expect(at15.transitionProgress).toBeCloseTo(0.5, 6);

    // t = 3.0 s -> settled on follow (kf1).
    const at30 = manager.evaluateAtTime({ simTimeS: 3.0, frame: frames[30]! });
    expect(at30.transitioning).toBe(false);
    expect(at30.activePresetId).toBe(BUILTIN_PRESET_IDS.follow);

    // t = 4.25 s -> halfway through linear transition to orbit (kf2, window [4.0, 4.5]).
    const at425 = manager.evaluateAtTime({ simTimeS: 4.25, frame: frames[42]! });
    expect(at425.transitioning).toBe(true);
    expect(at425.fromPresetId).toBe(BUILTIN_PRESET_IDS.follow);
    expect(at425.activePresetId).toBe(BUILTIN_PRESET_IDS.orbit);
    expect(at425.transitionProgress).toBeCloseTo(0.5, 6);

    // t = 5.4 s -> still on orbit right before hard cut at 5.5 s.
    const at54 = manager.evaluateAtTime({ simTimeS: 5.4, frame: frames[54]! });
    expect(at54.transitioning).toBe(false);
    expect(at54.activePresetId).toBe(BUILTIN_PRESET_IDS.orbit);

    // t = 5.5 s -> hard cut to part_closeup.
    const at55 = manager.evaluateAtTime({ simTimeS: 5.5, frame: frames[55]! });
    expect(at55.transitioning).toBe(false);
    expect(at55.activePresetId).toBe(BUILTIN_PRESET_IDS.partCloseup);

    // Scrubbing backward to t = 1.5 s returns exact bit-for-bit identical camera state.
    const at15Again = manager.evaluateAtTime({ simTimeS: 1.5, frame: frames[15]! });
    expect(at15Again.state).toEqual(at15.state);
  });

  it("validates keyframe invariants and guards deleting referenced presets", () => {
    const manager = new CameraPresets();
    const custom = manager.savePreset({
      id: "preset-custom-cam",
      name: "커스텀 시점",
      kind: "fixed",
      framing: { distanceM: 4.2 },
    });

    manager.addKeyframe({
      id: "kf-custom",
      simTimeS: 1.5,
      presetId: custom.id,
    });

    // Reject negative time, unknown preset, and duplicate timestamp.
    expect(() =>
      manager.addKeyframe({ simTimeS: -0.1, presetId: custom.id }),
    ).toThrow(/simTimeS/);
    expect(() =>
      manager.addKeyframe({ simTimeS: 2.0, presetId: "nonexistent" }),
    ).toThrow(/unknown camera preset/i);
    expect(() =>
      manager.addKeyframe({ simTimeS: 1.5, presetId: BUILTIN_PRESET_IDS.fixed }),
    ).toThrow(/Duplicate camera keyframe/);

    // Cannot delete referenced preset without cascadeKeyframes.
    expect(() => manager.deletePreset(custom.id)).toThrow(/referenced by 1 keyframe/);
    expect(manager.deletePreset(custom.id, { cascadeKeyframes: true })).toBe(true);
    expect(manager.getPreset(custom.id)).toBeUndefined();
    expect(manager.listKeyframes()).toHaveLength(0);
  });

  it("serializes and restores complete state via JSON snapshot round-trip", () => {
    const original = new CameraPresets();
    const custom = original.savePreset({
      name: "착륙 지점 근접",
      kind: "part_closeup",
      targetBodyId: "chassis",
      framing: { distanceM: 1.1, elevationRad: 0.35 },
      declaredBy: "alice",
    });
    original.selectPreset(custom.id);
    original.addKeyframe({ simTimeS: 0, presetId: BUILTIN_PRESET_IDS.fixed, transitionDurationS: 0 });
    original.addKeyframe({ simTimeS: 3.0, presetId: custom.id, transitionDurationS: 0.8, easing: "smootherstep" });

    const serialized = JSON.stringify(original.toSnapshot());
    const parsed = JSON.parse(serialized) as CameraPresetsSnapshot;
    const restored = CameraPresets.fromSnapshot(parsed);

    expect(restored.toSnapshot()).toEqual(original.toSnapshot());
    expect(restored.getActivePresetId()).toBe(custom.id);
    expect(restored.listKeyframes()).toHaveLength(2);

    const frame: Frame = {
      type: "frame",
      run_id: "run-roundtrip",
      tick: 26,
      sim_time_s: 2.6,
      poses: [{ body: "chassis", position: { x: 4, y: 0, z: 0.4 }, orientation: IDENTITY_QUAT }],
      events: [],
    };
    expect(restored.evaluateAtTime({ simTimeS: 2.6, frame }).state).toEqual(
      original.evaluateAtTime({ simTimeS: 2.6, frame }).state,
    );

    expect(() =>
      CameraPresets.fromSnapshot({
        ...parsed,
        version: 99 as typeof CAMERA_PRESETS_SCHEMA_VERSION,
      }),
    ).toThrow(/version/i);

    expect(() =>
      CameraPresets.fromSnapshot({
        ...parsed,
        coordinateFrame: "left-handed, +Y up" as typeof CAMERA_COORDINATE_FRAME,
      }),
    ).toThrow(/coordinate frame/i);
  });
});

describe("H-01a V4 trajectory invariance (카메라는 궤적을 바꾸지 않는다)", () => {
  it("never mutates recorded frames, body poses, or trajectory hash across all camera operations", () => {
    const frames = makeRecordedTrajectory();
    const beforeHash = computeTrajectoryHash(frames);

    const manager = new CameraPresets();
    const customFollow = manager.savePreset(
      createBodyFollowPresetInput("측면 추적", "chassis", {
        distanceM: 2.8,
        alignToBodyHeading: true,
        targetOffsetM: { x: 0, y: 0, z: 0.1 },
      }),
    );
    const customCloseup = manager.savePreset({
      name: "앞바퀴 클로즈업",
      kind: "part_closeup",
      targetBodyId: "wheel_fl",
      framing: { distanceM: 0.6 },
    });

    manager.addKeyframe({ simTimeS: 0.0, presetId: BUILTIN_PRESET_IDS.fixed, transitionDurationS: 0 });
    manager.addKeyframe({ simTimeS: 1.5, presetId: customFollow.id, transitionDurationS: 0.75, easing: "ease_in_out_cubic" });
    manager.addKeyframe({ simTimeS: 3.5, presetId: BUILTIN_PRESET_IDS.orbit, transitionDurationS: 0.8, easing: "smoothstep" });
    manager.addKeyframe({ simTimeS: 5.0, presetId: customCloseup.id, transitionDurationS: 0.6, easing: "smootherstep" });

    // Evaluate every recorded frame with all modes, interactive transitions, and keyframes.
    for (const frame of frames) {
      const ctx: CameraEvaluationContext = { simTimeS: frame.sim_time_s, frame };
      const keyframed = manager.evaluateAtTime(ctx);
      expect(keyframed.state.distanceM).toBeGreaterThanOrEqual(DEFAULT_CAMERA_CONSTRAINTS.minDistanceM);
      expect(keyframed.state.distanceM).toBeLessThanOrEqual(DEFAULT_CAMERA_CONSTRAINTS.maxDistanceM);

      for (const preset of manager.listPresets()) {
        evaluateCameraPreset(preset, ctx);
      }
    }

    // Verify interactive transition also never touches frames.
    const startCam = manager.restorePreset(BUILTIN_PRESET_IDS.fixed, {
      simTimeS: frames[0]!.sim_time_s,
      frame: frames[0]!,
    }).state;
    manager.selectPreset(customFollow.id, {
      fromState: startCam,
      startTimeS: 0,
      transitionDurationS: 1.0,
    });
    for (let i = 0; i <= 15; i += 1) {
      manager.evaluateActive({ simTimeS: frames[i]!.sim_time_s, frame: frames[i]! });
    }

    const audit = verifyTrajectoryUnchanged(beforeHash, frames);
    expect(audit.unchanged).toBe(true);
    expect(audit.beforeHash).toBe(beforeHash);
    expect(audit.afterHash).toBe(beforeHash);
    expect(audit.frameCount).toBe(frames.length);
    expect(audit.notice).toBe(CAMERA_V4_HONESTY_NOTICE);
  });
});
