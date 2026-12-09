import type { CommandBatch, MoveInstance, PartDef, Project, Publish, Request } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANGLE_SNAP_DEFAULT_PROVENANCE,
  ANGLE_SNAP_PRESETS_DEG,
  AngleSnapController,
  AngleSnapToolbar,
  buildAngleSnapToolbarViewModel,
  buildSnappedRotationCommit,
  computeSnappedAxisRotation,
  computeSnappedRayRotationDelta,
  createAngleSnapConfig,
  cycleAngleSnapPreset,
  DEFAULT_ANGLE_SNAP_COMMAND_SOURCE_REF,
  DEFAULT_ANGLE_SNAP_CONFIG,
  DEFAULT_ANGLE_SNAP_SHORTCUT,
  DEFAULT_ANGLE_SNAP_STEP_DEG,
  degreesToRadians,
  formatAngleDegrees,
  getAngleSnapMode,
  handleAngleSnapKeyDown,
  IDENTITY_QUAT,
  isIntegerMultipleOfStepDeg,
  isTemporarySnapInvertActive,
  MAX_ANGLE_SNAP_STEP_DEG,
  MIN_ANGLE_SNAP_STEP_DEG,
  quatAngleBetween,
  quatFromAxisAngle,
  radiansToDegrees,
  resolveRotationAxisWorld,
  setAngleSnapEnabled,
  setAngleSnapMode,
  setAngleSnapSpace,
  setAngleSnapStepDeg,
  snapAngleDegrees,
  snapAngleRadians,
  toggleAngleSnap,
  toGizmoSnapPatch,
  validateAngleSnapStepDeg,
} from "../src/assembly/angle-snap.ts";
import { buildGizmoFrame } from "../src/gizmo/math.ts";
import { rotateVec3ByQuat, type Ray3 } from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const QUAT_NORM_TOL = 1e-6;
const ANGLE_TOL_DEG = 1e-6;

function makeBoxPart(id: string, name: string): PartDef {
  return {
    id,
    name,
    parameters: [],
    snap_points: [],
    specs: [],
    shape: {
      badge: "declared",
      source: { ref: "unit test box geometry" },
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: 0.4, terms: [] },
            size_y: { offset: 0.2, terms: [] },
            size_z: { offset: 0.2, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    },
  };
}

function makeProject(): Project {
  const source = { ref: "unit test angle-snap fixture" };
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [makeBoxPart("thruster", "냉가스 추력기")],
      instances: [
        {
          id: "thruster-1",
          part: "thruster",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0, y: 0, z: 0.5 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
        {
          id: "thruster-2",
          part: "thruster",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 1, y: 0, z: 0.5 },
            orientation: quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degreesToRadians(30)),
          },
        },
      ],
      joints: [],
      actuators: [],
    },
  };
}

/** Build a downward vertical ray from `(x, y, zStart)` onto a horizontal rotation plane at `zPlane`. */
function makeDownwardRayOnXY(angleDeg: number, radius = 1, zStart = 5): Ray3 {
  const rad = degreesToRadians(angleDeg);
  return {
    origin: { x: Math.cos(rad) * radius, y: Math.sin(rad) * radius, z: zStart },
    direction: { x: 0, y: 0, z: -1 },
  };
}

function quatNorm(q: { x: number; y: number; z: number; w: number }): number {
  return Math.hypot(q.x, q.y, q.z, q.w);
}

describe("B-09 Angle Snap: Provenance, Config & Presets", () => {
  it("documents a single authoritative default angle unit with V5 `default` badge and rationale", () => {
    expect(DEFAULT_ANGLE_SNAP_STEP_DEG).toBe(15);
    expect(ANGLE_SNAP_PRESETS_DEG).toEqual([5, 15, 45, 90]);
    expect(ANGLE_SNAP_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(ANGLE_SNAP_DEFAULT_PROVENANCE.badgeLabelKo).toBe("기본값");
    expect(ANGLE_SNAP_DEFAULT_PROVENANCE.unit).toBe("°");
    expect(ANGLE_SNAP_DEFAULT_PROVENANCE.defaultStepDeg).toBe(DEFAULT_ANGLE_SNAP_STEP_DEG);
    expect(ANGLE_SNAP_DEFAULT_PROVENANCE.source.ref.length).toBeGreaterThan(10);
    expect(ANGLE_SNAP_DEFAULT_PROVENANCE.rationaleKo).toContain("기본");

    // Must not carry third-party benchmark product value (22.5°) as a default or preset.
    expect((ANGLE_SNAP_PRESETS_DEG as readonly number[]).includes(22.5)).toBe(false);
    expect(DEFAULT_ANGLE_SNAP_CONFIG.enabled).toBe(false);
    expect(DEFAULT_ANGLE_SNAP_CONFIG.stepDeg).toBe(15);
    expect(DEFAULT_ANGLE_SNAP_CONFIG.stepProvenance).toBe("default");
    expect(DEFAULT_ANGLE_SNAP_CONFIG.space).toBe("world");
  });

  it("validates step bounds and marks custom steps as V5 `declared` provenance", () => {
    expect(validateAngleSnapStepDeg(15)).toEqual({ valid: true, stepDeg: 15, reasonKo: null });
    expect(validateAngleSnapStepDeg(MIN_ANGLE_SNAP_STEP_DEG).valid).toBe(true);
    expect(validateAngleSnapStepDeg(MAX_ANGLE_SNAP_STEP_DEG).valid).toBe(true);
    expect(validateAngleSnapStepDeg(0).valid).toBe(false);
    expect(validateAngleSnapStepDeg(-15).valid).toBe(false);
    expect(validateAngleSnapStepDeg(181).valid).toBe(false);
    expect(validateAngleSnapStepDeg(Number.NaN).valid).toBe(false);
    expect(validateAngleSnapStepDeg(Number.POSITIVE_INFINITY).valid).toBe(false);

    const custom = createAngleSnapConfig({ enabled: true, stepDeg: 30 });
    expect(custom.stepDeg).toBe(30);
    expect(custom.stepProvenance).toBe("declared");

    const backToDefault = setAngleSnapStepDeg(custom, DEFAULT_ANGLE_SNAP_STEP_DEG);
    expect(backToDefault.stepProvenance).toBe("default");

    expect(() => createAngleSnapConfig({ stepDeg: 0 })).toThrow(RangeError);
    expect(() => setAngleSnapStepDeg(DEFAULT_ANGLE_SNAP_CONFIG, 200)).toThrow(RangeError);
  });

  it("switches cleanly between free mode, 5°/15°/45°/90° presets, cycling, and world/local spaces", () => {
    let cfg = createAngleSnapConfig();
    expect(getAngleSnapMode(cfg)).toBe("free");

    for (const preset of ANGLE_SNAP_PRESETS_DEG) {
      cfg = setAngleSnapMode(cfg, preset);
      expect(cfg.enabled).toBe(true);
      expect(cfg.stepDeg).toBe(preset);
      expect(getAngleSnapMode(cfg)).toBe(preset);
    }

    cfg = setAngleSnapMode(cfg, "free");
    expect(cfg.enabled).toBe(false);
    expect(getAngleSnapMode(cfg)).toBe("free");
    // Step is preserved when toggled off so re-enabling returns to the same unit.
    expect(cfg.stepDeg).toBe(90);

    cfg = toggleAngleSnap(cfg);
    expect(cfg.enabled).toBe(true);
    expect(cfg.stepDeg).toBe(90);

    // Cycle forward wraps 90 -> 5 -> 15 -> 45 -> 90.
    cfg = cycleAngleSnapPreset(cfg, 1);
    expect(cfg.stepDeg).toBe(5);
    cfg = cycleAngleSnapPreset(cfg, 1);
    expect(cfg.stepDeg).toBe(15);
    cfg = cycleAngleSnapPreset(cfg, -1);
    expect(cfg.stepDeg).toBe(5);

    cfg = setAngleSnapSpace(cfg, "local");
    expect(cfg.space).toBe("local");
    cfg = setAngleSnapEnabled(cfg, false);
    expect(cfg.enabled).toBe(false);

    const patch = toGizmoSnapPatch(setAngleSnapMode(cfg, 45));
    expect(patch.angleEnabled).toBe(true);
    expect(patch.angleStepRad).toBeCloseTo(Math.PI / 4, 12);

    const invertedPatch = toGizmoSnapPatch(setAngleSnapMode(cfg, 45), { temporaryInvert: true });
    expect(invertedPatch.angleEnabled).toBe(false);
  });
});

describe("B-09 Angle Snap: Snapping Math, Local vs World Axis, Quaternion Output", () => {
  it("snaps angles to exact integer multiples of every preset (5°, 15°, 45°, 90°) when enabled", () => {
    const rawSamples = [-173.4, -88.1, -37.6, -7.4, -2.1, 0, 2.4, 7.6, 22.9, 44.2, 67.8, 123.4, 179.9];
    for (const stepDeg of ANGLE_SNAP_PRESETS_DEG) {
      for (const raw of rawSamples) {
        const snapped = snapAngleDegrees(raw, stepDeg, true);
        expect(isIntegerMultipleOfStepDeg(snapped, stepDeg, ANGLE_TOL_DEG)).toBe(true);
        // Nearest multiple error never exceeds half a step.
        expect(Math.abs(snapped - raw)).toBeLessThanOrEqual(stepDeg / 2 + 1e-9);
      }
    }

    // Radians wrapper stays exact at integer multiples too.
    const snappedRad = snapAngleRadians(degreesToRadians(37.2), 15, true);
    expect(radiansToDegrees(snappedRad)).toBeCloseTo(30, 9);
  });

  it("preserves exact free rotation when angle snap is disabled", () => {
    const arbitraryAngles = [-113.275, -19.83, -0.42, 4.17, 23.68, 71.333, 142.91];
    for (const raw of arbitraryAngles) {
      expect(snapAngleDegrees(raw, 15, false)).toBeCloseTo(raw, 9);
      expect(radiansToDegrees(snapAngleRadians(degreesToRadians(raw), 15, false))).toBeCloseTo(raw, 9);
    }
  });

  it("outputs canonical unit quaternions `{x,y,z,w}` with integer-multiple angles when snapped vs free", () => {
    const snappedCfg = createAngleSnapConfig({ enabled: true, stepDeg: 15, space: "world" });
    const resSnapped = computeSnappedAxisRotation({
      initialOrientation: IDENTITY_QUAT,
      axis: "z",
      rawAngleDeg: 37.4,
      config: snappedCfg,
    });

    expect(resSnapped.snapped).toBe(true);
    expect(resSnapped.stepDeg).toBe(15);
    expect(resSnapped.appliedAngleDeg).toBe(30);
    expect(resSnapped.stepCount).toBe(2);
    expect(isIntegerMultipleOfStepDeg(resSnapped.appliedAngleDeg, 15)).toBe(true);
    expect(quatNorm(resSnapped.deltaQuaternion)).toBeCloseTo(1, 6);
    expect(quatNorm(resSnapped.orientation)).toBeCloseTo(1, 6);
    expect(resSnapped.orientation.w).toBeGreaterThanOrEqual(0);
    expect(radiansToDegrees(quatAngleBetween(IDENTITY_QUAT, resSnapped.orientation))).toBeCloseTo(30, 6);

    // Same raw input with snap disabled rotates freely by 37.4°.
    const freeCfg = createAngleSnapConfig({ enabled: false, stepDeg: 15, space: "world" });
    const resFree = computeSnappedAxisRotation({
      initialOrientation: IDENTITY_QUAT,
      axis: "z",
      rawAngleDeg: 37.4,
      config: freeCfg,
    });

    expect(resFree.snapped).toBe(false);
    expect(resFree.stepDeg).toBeNull();
    expect(resFree.stepCount).toBeNull();
    expect(resFree.appliedAngleDeg).toBeCloseTo(37.4, 9);
    expect(isIntegerMultipleOfStepDeg(resFree.appliedAngleDeg, 15)).toBe(false);
    expect(radiansToDegrees(quatAngleBetween(IDENTITY_QUAT, resFree.orientation))).toBeCloseTo(37.4, 6);
  });

  it("distinguishes world axis vs local axis rotations accurately in +Z-up coordinates", () => {
    // Part starts yawed +90° around world +Z:
    // its local +X points along world +Y, and its local +Y points along world -X.
    const yaw90 = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degreesToRadians(90));

    const worldAxisX = resolveRotationAxisWorld("x", "world", yaw90);
    const localAxisX = resolveRotationAxisWorld("x", "local", yaw90);
    expect(worldAxisX.x).toBeCloseTo(1, 6);
    expect(worldAxisX.y).toBeCloseTo(0, 6);
    expect(localAxisX.x).toBeCloseTo(0, 6);
    expect(localAxisX.y).toBeCloseTo(1, 6);

    // Rotate 45° around X in world vs local space.
    const worldRot = computeSnappedAxisRotation({
      initialOrientation: yaw90,
      axis: "x",
      rawAngleDeg: 47,
      config: { enabled: true, stepDeg: 45, space: "world" },
    });
    const localRot = computeSnappedAxisRotation({
      initialOrientation: yaw90,
      axis: "x",
      rawAngleDeg: 47,
      config: { enabled: true, stepDeg: 45, space: "local" },
    });

    expect(worldRot.appliedAngleDeg).toBe(45);
    expect(localRot.appliedAngleDeg).toBe(45);
    expect(quatNorm(worldRot.orientation)).toBeCloseTo(1, 6);
    expect(quatNorm(localRot.orientation)).toBeCloseTo(1, 6);

    // World X rotation tilts local +Z toward world -Y; local X (= world +Y) rotation tilts local +Z toward world +X.
    const worldZAfter = rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, worldRot.orientation);
    const localZAfter = rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, localRot.orientation);
    expect(worldZAfter.x).toBeCloseTo(0, 5);
    expect(worldZAfter.y).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(localZAfter.x).toBeCloseTo(Math.SQRT1_2, 5);
    expect(localZAfter.y).toBeCloseTo(0, 5);
    expect(quatAngleBetween(worldRot.orientation, localRot.orientation)).toBeGreaterThan(0.5);
  });

  it("supports ray-driven gizmo delta evaluation with snapping and Shift temporary invert", () => {
    const frame = buildGizmoFrame({ x: 0, y: 0, z: 0.5 }, IDENTITY_QUAT, "world");
    const startRay = makeDownwardRayOnXY(0);
    const dragRay = makeDownwardRayOnXY(38.5);

    const snapped = computeSnappedRayRotationDelta({
      frame,
      axis: "z",
      startRay,
      currentRay: dragRay,
      config: { enabled: true, stepDeg: 15 },
    });
    expect(snapped).not.toBeNull();
    expect(snapped!.snapped).toBe(true);
    expect(snapped!.angleDeg).toBe(45);
    expect(isIntegerMultipleOfStepDeg(snapped!.angleDeg, 15)).toBe(true);

    // Holding Shift temporarily inverts enabled=true -> free rotation.
    const inverted = computeSnappedRayRotationDelta({
      frame,
      axis: "z",
      startRay,
      currentRay: dragRay,
      config: { enabled: true, stepDeg: 15 },
      temporaryInvert: true,
    });
    expect(inverted!.snapped).toBe(false);
    expect(inverted!.angleDeg).toBeCloseTo(38.5, 5);
  });
});

describe("B-09 Angle Snap: Keyboard Toggle & Modifier", () => {
  it("toggles angle snap on KeyA without modifiers and ignores inputs, repeats, and modifier combos", () => {
    let cfg = createAngleSnapConfig({ enabled: false, stepDeg: 15 });
    const preventDefault = vi.fn();

    const r1 = handleAngleSnapKeyDown(cfg, { code: DEFAULT_ANGLE_SNAP_SHORTCUT.toggleCode, preventDefault });
    expect(r1.handled).toBe(true);
    expect(r1.action).toBe("toggle");
    expect(r1.config.enabled).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    cfg = r1.config;

    // Key fallback when `code` is omitted.
    const r2 = handleAngleSnapKeyDown(cfg, { key: "a" });
    expect(r2.handled).toBe(true);
    expect(r2.config.enabled).toBe(false);
    cfg = r2.config;

    // Ignored cases: repeat, Ctrl+A, input target, unrelated key.
    expect(handleAngleSnapKeyDown(cfg, { code: "KeyA", repeat: true }).handled).toBe(false);
    expect(handleAngleSnapKeyDown(cfg, { code: "KeyA", ctrlKey: true }).handled).toBe(false);
    expect(handleAngleSnapKeyDown(cfg, { code: "KeyA", metaKey: true }).handled).toBe(false);
    expect(handleAngleSnapKeyDown(cfg, { code: "KeyA", shiftKey: true }).handled).toBe(false);
    expect(handleAngleSnapKeyDown(cfg, { code: "KeyA", target: { tagName: "INPUT" } }).handled).toBe(false);
    expect(
      handleAngleSnapKeyDown(cfg, { code: "KeyA", target: { isContentEditable: true } }).handled,
    ).toBe(false);
    expect(handleAngleSnapKeyDown(cfg, { code: "KeyR" }).handled).toBe(false);

    // Shift temporary invert helper.
    expect(isTemporarySnapInvertActive(cfg, { shiftKey: true })).toBe(true);
    expect(isTemporarySnapInvertActive(cfg, { shiftKey: false })).toBe(false);
  });
});

describe("B-09 Angle Snap: Single-Command Commit & Undo Lifecycle", () => {
  it("emits zero commands during gizmo drag, ONE MoveInstance on commit with snapped multiple, and supports undo", () => {
    const project = makeProject();
    const published: Publish[] = [];
    const requests: Request[] = [];
    const ctrl = new AngleSnapController({
      initialConfig: { enabled: true, stepDeg: 15, space: "world" },
      onPublish: (msg) => published.push(msg),
      onRequest: (req) => requests.push(req),
    });

    const startRay = makeDownwardRayOnXY(0);
    ctrl.beginRotateDragFromRay({
      project,
      selectedIds: ["thruster-1"],
      axis: "z",
      startRay,
    });
    expect(published).toHaveLength(0);

    // Multiple intermediate drag updates emit zero commands (I4).
    ctrl.updateRotateDragFromRay(makeDownwardRayOnXY(19));
    expect(radiansToDegrees(ctrl.gizmo.activeDrag!.deltaAngleRad)).toBeCloseTo(15, 6);
    ctrl.updateRotateDragFromRay(makeDownwardRayOnXY(52));
    expect(radiansToDegrees(ctrl.gizmo.activeDrag!.deltaAngleRad)).toBeCloseTo(45, 6);
    expect(published).toHaveLength(0);

    // Project must remain unmutated (D1).
    expect(project.design?.instances?.[0]?.pose.orientation).toEqual(IDENTITY_QUAT);

    // Commit emits exactly ONE `Publish` carrying a single `move_instance` command.
    const commit = ctrl.commitRotateDrag(7);
    expect(commit.changed).toBe(true);
    expect(published).toHaveLength(1);
    const pub = published[0]!;
    expect(pub.type).toBe("publish");
    expect(pub.base_revision).toBe(7);
    expect(pub.command.type).toBe("move_instance");

    const moveCmd = pub.command as MoveInstance;
    expect(moveCmd.id).toBe("thruster-1");
    expect(moveCmd.pose.badge).toBe("declared");
    expect(moveCmd.pose.source.ref).toBe(DEFAULT_ANGLE_SNAP_COMMAND_SOURCE_REF);
    expect(quatNorm(moveCmd.pose.orientation)).toBeCloseTo(1, QUAT_NORM_TOL);

    const committedAngleDeg = radiansToDegrees(quatAngleBetween(IDENTITY_QUAT, moveCmd.pose.orientation));
    expect(committedAngleDeg).toBeCloseTo(45, 5);
    expect(isIntegerMultipleOfStepDeg(committedAngleDeg, 15, ANGLE_TOL_DEG)).toBe(true);

    // Undo request is a single atomic wire request.
    const undoReq = ctrl.requestUndo();
    expect(undoReq.type).toBe("request");
    expect(undoReq.action).toBe("undo");
    expect(requests).toHaveLength(1);
  });

  it("emits free non-multiple angle when angle snap is toggled off via keyboard", () => {
    const project = makeProject();
    const published: Publish[] = [];
    const ctrl = new AngleSnapController({
      initialConfig: { enabled: true, stepDeg: 15, space: "world" },
      onPublish: (msg) => published.push(msg),
    });

    // Toggle off via KeyA.
    const keyRes = ctrl.handleKeyDown({ code: "KeyA" });
    expect(keyRes.handled).toBe(true);
    expect(ctrl.config.enabled).toBe(false);

    ctrl.beginRotateDragFromRay({
      project,
      selectedIds: ["thruster-1"],
      axis: "z",
      startRay: makeDownwardRayOnXY(0),
    });
    ctrl.updateRotateDragFromRay(makeDownwardRayOnXY(23.7));
    const commit = ctrl.commitRotateDrag(1);

    expect(commit.changed).toBe(true);
    expect(published).toHaveLength(1);
    const moveCmd = published[0]!.command as MoveInstance;
    const angleDeg = radiansToDegrees(quatAngleBetween(IDENTITY_QUAT, moveCmd.pose.orientation));
    expect(angleDeg).toBeCloseTo(23.7, 5);
    expect(isIntegerMultipleOfStepDeg(angleDeg, 15, 0.1)).toBe(false);
  });

  it("emits no command when a small drag snaps back to 0° (no empty undo step) and cancels cleanly", () => {
    const project = makeProject();
    const published: Publish[] = [];
    const ctrl = new AngleSnapController({
      initialConfig: { enabled: true, stepDeg: 45, space: "world" },
      onPublish: (msg) => published.push(msg),
    });

    ctrl.beginRotateDragFromRay({
      project,
      selectedIds: ["thruster-1"],
      axis: "z",
      startRay: makeDownwardRayOnXY(0),
    });
    // 10° rounds to 0° under 45° snap.
    ctrl.updateRotateDragFromRay(makeDownwardRayOnXY(10));
    const noopCommit = ctrl.commitRotateDrag(2);
    expect(noopCommit.changed).toBe(false);
    expect(noopCommit.command).toBeNull();
    expect(published).toHaveLength(0);

    // Cancel discards preview and emits nothing.
    ctrl.beginRotateDragFromRay({
      project,
      selectedIds: ["thruster-1"],
      axis: "z",
      startRay: makeDownwardRayOnXY(0),
    });
    ctrl.updateRotateDragFromRay(makeDownwardRayOnXY(90));
    ctrl.cancelRotateDrag();
    expect(ctrl.gizmo.activeDrag).toBeNull();
    expect(published).toHaveLength(0);
  });

  it("batches multi-instance snapped rotation into ONE CommandBatch for single-step undo", () => {
    const project = makeProject();
    const commit = buildSnappedRotationCommit({
      project,
      selectedIds: ["thruster-1", "thruster-2"],
      axis: "z",
      rawAngleDeg: 86,
      config: { enabled: true, stepDeg: 90, space: "world" },
      commandId: "rot-batch-1",
      baseRevision: 4,
    });

    expect(commit.changed).toBe(true);
    expect(commit.appliedAngleDeg).toBe(90);
    expect(commit.publish).not.toBeNull();
    expect(commit.command?.type).toBe("batch");

    const batch = commit.command as CommandBatch;
    expect(batch.commands).toHaveLength(2);
    expect(batch.commands[0]!.type).toBe("move_instance");
    expect(batch.commands[1]!.type).toBe("move_instance");
  });
});

describe("B-09 Angle Snap: SC-15 S9 View-Model & Toolbar Component", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("produces SC-15 S9 compliant Korean copy, `기본값` badge, and unit `°`", () => {
    const onVm = buildAngleSnapToolbarViewModel(
      createAngleSnapConfig({ enabled: true, stepDeg: 15 }),
      { activeDragAngleDeg: 45 },
    );
    expect(onVm.toggleStateLabelKo).toBe("켬");
    expect(onVm.statusCaptionKo).toBe("회전이 단위의 정수배로만 움직입니다");
    expect(onVm.stepValueText).toBe("15");
    expect(onVm.unitSymbol).toBe("°");
    expect(onVm.badge).toBe("default");
    expect(onVm.badgeLabelKo).toBe("기본값");
    expect(onVm.tooltipShortcutKo).toBe("단축키: A");
    expect(onVm.activeAngleReadoutKo).toBe("45 °");

    const offVm = buildAngleSnapToolbarViewModel(createAngleSnapConfig({ enabled: false, stepDeg: 15 }));
    expect(offVm.toggleStateLabelKo).toBe("끔");
    expect(offVm.statusCaptionKo).toBe("자유 회전 · 켜면 위 단위로 돌아갑니다");

    expect(formatAngleDegrees(-0)).toBe("0");
    expect(formatAngleDegrees(15.5)).toBe("15.5");
  });

  it("renders SC-15 S9 toolbar states, hides when no part is selected, and wires toggle/presets/space", () => {
    const onToggle = vi.fn();
    const onSelectStepDeg = vi.fn();
    const onChangeSpace = vi.fn();
    const onToggleProvenance = vi.fn();

    // Hidden when no selection (`visible={false}`).
    act(() => {
      root.render(
        createElement(AngleSnapToolbar, {
          config: createAngleSnapConfig({ enabled: true }),
          visible: false,
        }),
      );
    });
    expect(container.querySelector('[data-testid="angle-snap-toolbar"]')).toBeNull();

    // Visible with provenance popover open.
    act(() => {
      root.render(
        createElement(AngleSnapToolbar, {
          config: createAngleSnapConfig({ enabled: true, stepDeg: 15, space: "world" }),
          visible: true,
          activeDragAngleDeg: 30,
          provenanceOpen: true,
          onToggle,
          onSelectStepDeg,
          onChangeSpace,
          onToggleProvenance,
        }),
      );
    });

    const toolbar = container.querySelector('[data-testid="angle-snap-toolbar"]')!;
    expect(toolbar.getAttribute("role")).toBe("toolbar");
    expect(toolbar.getAttribute("data-angle-snap-enabled")).toBe("true");
    // SC-15 hard constraint: zero `primary` buttons inside toolbar.
    expect(toolbar.querySelector("[data-primary]")).toBeNull();

    const toggleBtn = container.querySelector('[data-testid="angle-snap-toggle"]') as HTMLButtonElement;
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(toggleBtn.textContent).toContain("각도 스냅");
    expect(toggleBtn.textContent).toContain("켬");

    const badgeBtn = container.querySelector('[data-testid="angle-snap-badge"]') as HTMLButtonElement;
    expect(badgeBtn.getAttribute("data-badge")).toBe("기본값");
    expect(badgeBtn.textContent).toBe("기본값");

    expect(container.querySelector('[data-testid="angle-snap-status"]')?.textContent).toBe(
      "회전이 단위의 정수배로만 움직입니다",
    );
    expect(container.querySelector('[data-testid="angle-snap-readout"]')?.textContent).toBe("30 °");

    act(() => {
      toggleBtn.click();
      badgeBtn.click();
      (container.querySelector('[data-testid="angle-snap-preset-45"]') as HTMLButtonElement).click();
      (container.querySelector('[data-testid="angle-snap-space-local"]') as HTMLButtonElement).click();
    });

    expect(onToggle).toHaveBeenCalledWith(false);
    expect(onToggleProvenance).toHaveBeenCalledTimes(1);
    expect(onSelectStepDeg).toHaveBeenCalledWith(45);
    expect(onChangeSpace).toHaveBeenCalledWith("local");
  });
});
