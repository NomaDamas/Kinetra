import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ActuateEntry,
  Actuator,
  Frame,
  Instance,
  Joint,
  PartDef,
  PlatformTag,
  Project,
  Publish,
  Request,
  RunEnded,
  RunStarted,
  SeparateEntry,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import rawSeparatorPart from "../../../packages/engine/src/kinetra_engine/parts/library/separator.json" with { type: "json" };
import { TimelineController } from "../src/timeline/engine.ts";
import {
  applySeparatorScheduleCommand,
  auditSeparatorScheduleText,
  buildSeparatorInspectorViewModel,
  buildSeparatorPrecheckReport,
  buildSeparatorScheduleRows,
  buildUnifiedScheduleRows,
  clusterLaneMarkers,
  createAddSeparateEntryCommand,
  createRemoveSeparateEntryCommand,
  createReplaceSeparateEntryCommand,
  createSetSeparationImpulseCommand,
  detectSimultaneousSeparatorThrusters,
  extractSeparationTimelineTrack,
  FORBIDDEN_SEPARATOR_SCHEDULE_TERMS,
  generateSeparateEntryId,
  isIntendedSeparationEvent,
  isOverThresholdBreakEvent,
  isSeparatorInstance,
  jumpTimelineToSeparationMarker,
  listSeparatorInstances,
  partitionSeparatorSubtrees,
  roundTripProjectJson,
  selectAdjacentSeparationMarker,
  SEPARATOR_FACE_A,
  SEPARATOR_FACE_B,
  SEPARATOR_IMPULSE_PARAM,
  SEPARATOR_SCHEDULE_COPY,
  SeparatorScheduleController,
  SeparatorScheduleInspector,
  TimelineSeparationMarkerRail,
  validateSeparationImpulseInput,
  validateSeparationTimeInput,
  type TimelineSeparationMarker,
} from "../src/timeline/separator-schedule.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Test Fixtures (Two-stage rocket with separator, booster & upper-stage thrusters)
// Zero hardcoded gravity or liquid density literals.
// ---------------------------------------------------------------------------

function makeBoxPart(id: string, name: string, sx: number, sy: number, sz: number): PartDef {
  return {
    id,
    name,
    parameters: [],
    snap_points: [
      {
        id: "top",
        kind: "face",
        position: {
          x: { offset: 0, terms: [] },
          y: { offset: 0, terms: [] },
          z: { offset: sz / 2, terms: [] },
        },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        badge: "declared",
        source: { ref: "test fixture" },
      },
      {
        id: "bottom",
        kind: "face",
        position: {
          x: { offset: 0, terms: [] },
          y: { offset: 0, terms: [] },
          z: { offset: -sz / 2, terms: [] },
        },
        orientation: { x: 1, y: 0, z: 0, w: 0 },
        badge: "declared",
        source: { ref: "test fixture" },
      },
    ],
    specs: [],
    shape: {
      badge: "declared",
      source: { ref: "test fixture box" },
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: sx, terms: [] },
            size_y: { offset: sy, terms: [] },
            size_z: { offset: sz, terms: [] },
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

function makeThrusterPart(id = "thruster-cold-gas"): PartDef {
  return {
    id,
    name: "냉가스 추력기",
    role: "thruster",
    parameters: [],
    snap_points: [
      {
        id: "mount",
        kind: "face",
        position: {
          x: { offset: 0, terms: [] },
          y: { offset: 0, terms: [] },
          z: { offset: 0.05, terms: [] },
        },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        badge: "declared",
        source: { ref: "test thruster mount" },
      },
    ],
    specs: [
      {
        name: "rated_thrust",
        value: 8.5,
        unit: "N",
        badge: "declared",
        source: { ref: "test thruster spec" },
      },
      {
        name: "propellant_flow",
        value: 0.012,
        unit: "kg/s",
        badge: "declared",
        source: { ref: "test thruster flow" },
      },
    ],
    curves: [
      {
        name: "thrust",
        curve: {
          badge: "declared",
          source: { ref: "test thrust curve" },
          x_unit: "s",
          y_unit: "N",
          points: [
            { x: 0, y: 0 },
            { x: 0.02, y: 8.5 },
          ],
        },
      },
    ],
    shape: {
      badge: "declared",
      source: { ref: "test thruster shape" },
      components: [
        {
          id: "nozzle",
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.02, terms: [] },
            length: { offset: 0.08, terms: [] },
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

function makeTestPose(z: number): Instance["pose"] {
  return {
    badge: "declared",
    source: { ref: "test fixture pose" },
    position: { x: 0, y: 0, z },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
  };
}

function makeTwoStageProject(options: {
  readonly separateEntries?: readonly SeparateEntry[];
  readonly actuateEntries?: readonly ActuateEntry[];
  readonly joinFaceB?: boolean;
  readonly secondSeparator?: boolean;
} = {}): Project {
  const joinFaceB = options.joinFaceB ?? true;
  const separatorPart = structuredClone(rawSeparatorPart) as unknown as PartDef;
  const boosterPart = makeBoxPart("stage-1-body", "1단 몸체", 0.2, 0.2, 0.4);
  const upperPart = makeBoxPart("stage-2-body", "2단 몸체", 0.16, 0.16, 0.3);
  const thrusterPart = makeThrusterPart();

  const instances: Instance[] = [
    {
      id: "stage1",
      part: "stage-1-body",
      pose: makeTestPose(0.25),
      parameters: [],
    },
    {
      id: "booster-thruster",
      part: thrusterPart.id,
      pose: makeTestPose(0.04),
      parameters: [],
    },
    {
      id: "sep-1",
      part: separatorPart.id,
      pose: makeTestPose(0.47),
      parameters: [],
    },
    {
      id: "stage2",
      part: "stage-2-body",
      pose: makeTestPose(0.64),
      parameters: [],
    },
    {
      id: "upper-thruster",
      part: thrusterPart.id,
      pose: makeTestPose(0.52),
      parameters: [],
    },
  ];

  const joints: Joint[] = [
    {
      id: "j-booster-thruster",
      kind: "fixed",
      a: { instance: "stage1", snap_point: "bottom" },
      b: { instance: "booster-thruster", snap_point: "mount" },
    },
    {
      id: "j-sep-a",
      kind: "fixed",
      a: { instance: "stage1", snap_point: "top" },
      b: { instance: "sep-1", snap_point: SEPARATOR_FACE_A },
    },
    {
      id: "j-upper-thruster",
      kind: "fixed",
      a: { instance: "stage2", snap_point: "bottom" },
      b: { instance: "upper-thruster", snap_point: "mount" },
    },
  ];

  if (joinFaceB) {
    joints.push({
      id: "j-sep-b",
      kind: "fixed",
      a: { instance: "sep-1", snap_point: SEPARATOR_FACE_B },
      b: { instance: "stage2", snap_point: "top" },
    });
  }

  if (options.secondSeparator) {
    instances.push({
      id: "sep-2",
      part: separatorPart.id,
      pose: makeTestPose(0.82),
      parameters: [],
    });
  }

  const actuators: Actuator[] = [
    {
      id: "act-booster",
      kind: "thruster",
      instance: "booster-thruster",
      joint: null,
      supply: null,
    },
    {
      id: "act-upper",
      kind: "thruster",
      instance: "upper-thruster",
      joint: null,
      supply: null,
    },
  ];

  const defaultActuateEntries: ActuateEntry[] = options.actuateEntries
    ? [...options.actuateEntries]
    : [
        {
          type: "actuate",
          id: "burn-booster",
          actuator: "act-booster",
          start: 0,
          end: 1.2,
          command: 1,
          badge: "declared",
          source: { ref: "1단 연소" },
        },
        {
          type: "actuate",
          id: "burn-upper",
          actuator: "act-upper",
          start: 1.4,
          end: 3.0,
          command: 1,
          badge: "declared",
          source: { ref: "2단 연소" },
        },
      ];

  return {
    world: { planet: "moon", terrain_props: [] },
    design: {
      parts: [boosterPart, upperPart, thrusterPart, separatorPart],
      materials: [],
      instances,
      joints,
      actuators,
      schedule: {
        entries: [...defaultActuateEntries, ...(options.separateEntries ?? [])],
      },
    },
  };
}

function makeRunMessages(frames: readonly Frame[]): {
  readonly started: RunStarted;
  readonly ended: RunEnded;
} {
  const platform: PlatformTag = {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "test-cpu" },
    image_digest: null,
    engine: {
      name: "mujoco",
      distribution: "wheel",
      version: "4.0.0",
      artifact_hash: `sha256:${"a".repeat(64)}`,
    },
    runtime: { python: "3.12.11", numpy: "2.5.4" },
    core_build: { commit: "deadbee" },
    compute: {
      integrator: "Euler",
      timestep_s: 0.01,
      substeps_per_tick: 1,
      solver: { iterations: 100, tolerance: 1e-8 },
    },
    threads: { physics: 1, solver: 1 },
  };
  const started: RunStarted = {
    type: "run_started",
    run_id: "run-x09-001",
    kind: "preview",
    badge: "sim",
    project_id: "proj-two-stage",
    revision: 1,
    definition_hash: `sha256:${"b".repeat(64)}`,
    planet: "moon",
    seed: 0,
    platform,
    timestep_s: 0.01,
    frame_every_ticks: 10,
    bodies: [
      { id: "stage1", instances: ["stage1", "sep-1"] },
      { id: "stage2", instances: ["stage2", "upper-thruster"] },
    ],
    model_labels: [
      "단순화 모델: 의도한 분리는 선언 분리 충격량을 한 순간에 분리 면 중심에서 두 쪽에 크기가 같고 방향이 반대로 준다",
    ],
  };
  const lastFrame = frames[frames.length - 1];
  const ended: RunEnded = {
    type: "run_ended",
    run_id: "run-x09-001",
    last_tick: lastFrame?.tick ?? 0,
    end: {
      reason: "completed",
      trajectory: {
        hash: `sha256:${"c".repeat(64)}`,
        platform,
      },
    },
    labels: [],
  };
  return { started, ended };
}

function makeFramesWithSeparationAndBreak(): Frame[] {
  const frames: Frame[] = [];
  const dtS = 0.01;
  for (let i = 0; i <= 40; i += 1) {
    const tick = i * 10;
    const simTimeS = Number((tick * dtS).toFixed(4));
    const events: NonNullable<Frame["events"]> = [];
    if (tick === 150) {
      events.push({
        kind: "separation",
        tick: 150,
        reason: "intended_separation",
        separator: "sep-1",
        joint: "j-sep-b",
        entry: "sep-sep-1",
        impulse: { value: 1.5, unit: "N*s" },
      });
    }
    if (tick === 310) {
      events.push({
        kind: "break",
        tick: 310,
        reason: "over_threshold",
        joint: "j-upper-thruster",
        load: { value: 1200, unit: "N" },
        threshold: { value: 1000, unit: "N" },
      });
    }
    frames.push({
      type: "frame",
      run_id: "run-x09-001",
      tick,
      sim_time_s: simTimeS,
      poses: [
        {
          body: "stage1",
          position: { x: 0, y: 0, z: 0.25 + simTimeS * 0.5 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          body: "stage2",
          position: {
            x: 0,
            y: 0,
            z: tick >= 150 ? 0.64 + simTimeS * 1.2 : 0.64 + simTimeS * 0.5,
          },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      ...(events.length > 0 ? { events } : {}),
    });
  }
  return frames;
}

// ---------------------------------------------------------------------------
// 1. Validation & Command Factories (V5 `declared` badge & X-08 constraints)
// ---------------------------------------------------------------------------

describe("X-09 separator schedule validation & command factories", () => {
  it("identifies separator instances and partitions face_a (retained) vs face_b (detached) subtrees", () => {
    const project = makeTwoStageProject();
    expect(isSeparatorInstance(project, "sep-1")).toBe(true);
    expect(isSeparatorInstance(project, "stage1")).toBe(false);
    expect(listSeparatorInstances(project).map((i) => i.id)).toEqual(["sep-1"]);

    const part = partitionSeparatorSubtrees(project, "sep-1");
    expect(part.faceBJointId).toBe("j-sep-b");
    expect([...part.detachedInstances].sort()).toEqual(["stage2", "upper-thruster"]);
    expect([...part.retainedInstances].sort()).toEqual(["booster-thruster", "sep-1", "stage1"]);
  });

  it("generates schema-valid unique SeparateEntry ids and validates trigger time inputs", () => {
    const existing = new Set<string>(["sep-sep-1"]);
    const nextId = generateSeparateEntryId("sep-1", existing);
    expect(nextId).toBe("sep-sep-1-1");
    expect(/^[a-z][a-z0-9_-]{0,63}$/.test(nextId)).toBe(true);

    const project = makeTwoStageProject();
    expect(
      validateSeparationTimeInput({ rawText: "1.5", separatorId: "sep-1", project }),
    ).toEqual({ valid: true, atS: 1.5, reasonCode: null, error: null });

    expect(
      validateSeparationTimeInput({ rawText: "0", separatorId: "sep-1", project }),
    ).toEqual({ valid: true, atS: 0, reasonCode: null, error: null });

    const neg = validateSeparationTimeInput({ rawText: "-0.2", separatorId: "sep-1", project });
    expect(neg.valid).toBe(false);
    expect(neg.reasonCode).toBe("negative");

    const empty = validateSeparationTimeInput({ rawText: "  ", separatorId: "sep-1", project });
    expect(empty.valid).toBe(false);
    expect(empty.reasonCode).toBe("empty");

    const nonSep = validateSeparationTimeInput({ rawText: "1.0", separatorId: "stage1", project });
    expect(nonSep.valid).toBe(false);
    expect(nonSep.reasonCode).toBe("not_separator");
  });

  it("rejects a second separation entry on the same separator (X-08 single-release invariant)", () => {
    const project = makeTwoStageProject({
      separateEntries: [
        {
          type: "separate",
          id: "sep-first",
          separator: "sep-1",
          at: 1.5,
          badge: "declared",
          source: { ref: "첫 분리" },
        },
      ],
    });

    const dup = validateSeparationTimeInput({ rawText: "2.5", separatorId: "sep-1", project });
    expect(dup.valid).toBe(false);
    expect(dup.reasonCode).toBe("already_scheduled");
    expect(dup.error).toContain("한 번만");

    const edit = validateSeparationTimeInput({
      rawText: "2.5",
      separatorId: "sep-1",
      project,
      editingEntryId: "sep-first",
    });
    expect(edit.valid).toBe(true);
    expect(edit.atS).toBe(2.5);
  });

  it("validates declared separation impulse (0 allowed, negative rejected) and emits V5 declared commands", () => {
    expect(validateSeparationImpulseInput({ rawText: "0", minNs: 0, maxNs: 5000 })).toEqual({
      valid: true,
      impulseNs: 0,
      reasonCode: null,
      error: null,
    });
    const neg = validateSeparationImpulseInput({ rawText: "-1", minNs: 0, maxNs: 5000 });
    expect(neg.valid).toBe(false);
    expect(neg.reasonCode).toBe("negative");

    const addCmd = createAddSeparateEntryCommand({
      id: "sep-stage1",
      separatorId: "sep-1",
      atS: 1.5,
      declaredBy: "founder",
      declaredAt: "2026-12-09T09:00:00Z",
    });
    expect(addCmd.type).toBe("add_control_entry");
    expect(addCmd.entry.type).toBe("separate");
    expect(addCmd.entry.badge).toBe("declared");
    expect(addCmd.entry.source.declared_by).toBe("founder");
    expect(addCmd.entry.source.declared_at).toBe("2026-12-09T09:00:00Z");

    const replaceCmd = createReplaceSeparateEntryCommand({
      id: "sep-stage1",
      separatorId: "sep-1",
      atS: 2.2,
      declaredBy: "founder",
      declaredAt: "2026-12-09T09:01:00Z",
    });
    expect(replaceCmd.type).toBe("replace_control_entry");
    expect(replaceCmd.entry.badge).toBe("declared");

    const removeCmd = createRemoveSeparateEntryCommand("sep-stage1");
    expect(removeCmd).toEqual({ type: "remove_control_entry", id: "sep-stage1" });

    const impCmd = createSetSeparationImpulseCommand({
      separatorId: "sep-1",
      impulseNs: 12.5,
      declaredBy: "founder",
      declaredAt: "2026-12-09T09:02:00Z",
    });
    expect(impCmd.type).toBe("set_parameter");
    expect(impCmd.parameter.name).toBe(SEPARATOR_IMPULSE_PARAM);
    expect(impCmd.parameter.unit).toBe("N*s");
    expect(impCmd.parameter.badge).toBe("declared");
  });
});

// ---------------------------------------------------------------------------
// 2. Controller CRUD, Command Emission, Undo/Redo & Save Round-Trip (DoD #1 & #4)
// ---------------------------------------------------------------------------

describe("X-09 SeparatorScheduleController: commands, undo/redo & JSON save round-trip", () => {
  it("emits Add/Replace/Remove/SetParameter commands, supports one-step undo/redo, and round-trips through JSON cleanly", () => {
    const original = makeTwoStageProject();
    const originalSnapshot = JSON.stringify(original);
    const published: Publish[] = [];
    const requests: Request[] = [];

    const controller = new SeparatorScheduleController({
      project: original,
      baseRevision: 4,
      declaredBy: "founder",
      nowIso: () => "2026-12-09T10:00:00Z",
      currentVerdict: "valid",
      onPublish: (msg) => published.push(msg),
      onRequest: (msg) => requests.push(msg),
    });

    const addRes = controller.addSeparation({ separatorId: "sep-1", rawTimeText: "1.5" });
    expect(addRes.accepted).toBe(true);
    expect(addRes.command?.type).toBe("add_control_entry");
    expect(addRes.publish?.type).toBe("publish");
    expect(addRes.publish?.base_revision).toBe(4);
    expect(addRes.verdictInvalidated).toBe(true);
    expect(addRes.verdictState).toBe("invalid");
    expect(controller.getRevision()).toBe(5);
    expect(controller.canUndo()).toBe(true);

    // Caller's input Project was NEVER mutated (D1)
    expect(JSON.stringify(original)).toBe(originalSnapshot);

    // Duplicate add on the same separator is rejected without emitting a command
    const dupRes = controller.addSeparation({ separatorId: "sep-1", rawTimeText: "2.0" });
    expect(dupRes.accepted).toBe(false);
    expect(dupRes.reasonCode).toBe("already_scheduled");
    expect(dupRes.command).toBeNull();
    expect(published).toHaveLength(1);

    const entryId = addRes.entryId!;
    const updRes = controller.updateSeparationTime({ entryId, rawTimeText: "2.25" });
    expect(updRes.accepted).toBe(true);
    expect(updRes.command?.type).toBe("replace_control_entry");
    expect(updRes.changeNotice?.summaryKo).toContain("1.5 s");
    expect(updRes.changeNotice?.summaryKo).toContain("2.3 s");

    const impRes = controller.setSeparationImpulse({
      separatorId: "sep-1",
      rawImpulseText: "4.5",
    });
    expect(impRes.accepted).toBe(true);
    expect(impRes.command?.type).toBe("set_parameter");

    // Verify JSON save/load round-trip preserves exact SeparateEntry, V5 badge, source & impulse
    const roundTripped = roundTripProjectJson(controller.getProject());
    const rtRows = buildSeparatorScheduleRows(roundTripped);
    expect(rtRows).toHaveLength(1);
    expect(rtRows[0]!.id).toBe(entryId);
    expect(rtRows[0]!.separatorId).toBe("sep-1");
    expect(rtRows[0]!.atS).toBe(2.25);
    expect(rtRows[0]!.badge).toBe("declared");
    expect(rtRows[0]!.source.declared_by).toBe("founder");

    const rtVm = buildSeparatorInspectorViewModel(roundTripped, "sep-1")!;
    expect(rtVm.separationImpulse?.value).toBe(4.5);
    expect(rtVm.separationImpulse?.badge).toBe("declared");
    expect(rtVm.separationImpulse?.isInstanceOverride).toBe(true);
    expect(rtVm.unifiedScheduleRows.some((r) => r.entryType === "separate" && r.id === entryId)).toBe(true);
    expect(rtVm.unifiedScheduleRows.some((r) => r.entryType === "actuate")).toBe(true);

    const remRes = controller.removeSeparation(entryId);
    expect(remRes.accepted).toBe(true);
    expect(remRes.command?.type).toBe("remove_control_entry");
    expect(buildSeparatorScheduleRows(controller.getProject())).toHaveLength(0);

    const undo1 = controller.undo();
    expect(undo1.applied).toBe(true);
    expect(undo1.request?.type).toBe("request");
    expect(undo1.request?.action).toBe("undo");
    expect(buildSeparatorScheduleRows(controller.getProject())[0]?.atS).toBe(2.25);

    controller.undo();
    controller.undo();
    expect(buildSeparatorScheduleRows(controller.getProject())[0]?.atS).toBe(1.5);
    controller.undo();
    expect(buildSeparatorScheduleRows(controller.getProject())).toHaveLength(0);
    expect(controller.getVerdictState()).toBe("valid");
    expect(controller.canUndo()).toBe(false);
    expect(controller.canRedo()).toBe(true);

    const redo1 = controller.redo();
    expect(redo1.applied).toBe(true);
    expect(redo1.request?.action).toBe("redo");
    expect(buildSeparatorScheduleRows(controller.getProject())[0]?.atS).toBe(1.5);
    expect(controller.getVerdictState()).toBe("invalid");

    expect(published).toHaveLength(4);
    expect(requests.filter((r) => r.action === "undo")).toHaveLength(4);
    expect(requests.filter((r) => r.action === "redo")).toHaveLength(1);
  });

  it("pure applySeparatorScheduleCommand handles batch edits immutably", () => {
    const project = makeTwoStageProject();
    const next = applySeparatorScheduleCommand(project, {
      type: "batch",
      commands: [
        createAddSeparateEntryCommand({
          id: "sep-batch",
          separatorId: "sep-1",
          atS: 1.3,
          declaredBy: "tester",
          declaredAt: "2026-12-09T10:00:00Z",
        }),
        createSetSeparationImpulseCommand({
          separatorId: "sep-1",
          impulseNs: 2.0,
          declaredBy: "tester",
          declaredAt: "2026-12-09T10:00:00Z",
        }),
      ],
    });
    expect(buildSeparatorScheduleRows(project)).toHaveLength(0);
    expect(buildSeparatorScheduleRows(next)).toHaveLength(1);
    expect(buildSeparatorInspectorViewModel(next, "sep-1")?.separationImpulse?.value).toBe(2.0);
  });
});

// ---------------------------------------------------------------------------
// 3. L0 Simultaneous Separator + Thruster Advisory & X-11 Integration (DoD #3)
// ---------------------------------------------------------------------------

describe("X-09 L0 simultaneous separator + thruster advisory & X-11 precheck integration", () => {
  it("flags an L0 advisory when a detached thruster fires simultaneously with its separator", () => {
    const project = makeTwoStageProject({
      separateEntries: [
        {
          type: "separate",
          id: "sep-stage",
          separator: "sep-1",
          at: 1.5,
          badge: "declared",
          source: { ref: "2단 분리" },
        },
      ],
    });

    const advisories = detectSimultaneousSeparatorThrusters(project);
    expect(advisories).toHaveLength(1);
    const adv = advisories[0]!;
    expect(adv.evidenceLevel).toBe("L0");
    expect(adv.severity).toBe("advisory");
    expect(adv.causeKey).toBe("separation_thruster_simultaneous");
    expect(adv.separatorId).toBe("sep-1");
    expect(adv.actuatorId).toBe("act-upper");
    expect(adv.thrusterInstanceId).toBe("upper-thruster");
    expect(adv.detachedBySeparator).toBe(true);
    expect(adv.titleKo).toBe(SEPARATOR_SCHEDULE_COPY.simultaneousThrusterTitle);
    expect(adv.honestyNoteKo).toContain("판정이 아니며");

    const checklist = buildSeparatorPrecheckReport(project);
    const simItem = checklist.items.find((i) => i.causeKey === "separation_thruster_simultaneous");
    expect(simItem).toBeDefined();
    expect(simItem!.severity).toBe("advisory");
    expect(simItem!.evidenceLevel).toBe("L0");
    expect(simItem!.blocksOperations).toEqual([]);
  });

  it("produces zero advisories when separation occurs cleanly in the coast gap between stage burns", () => {
    const project = makeTwoStageProject({
      separateEntries: [
        {
          type: "separate",
          id: "sep-coast",
          separator: "sep-1",
          at: 1.3,
          badge: "declared",
          source: { ref: "무추력 구간 분리" },
        },
      ],
    });

    expect(detectSimultaneousSeparatorThrusters(project)).toHaveLength(0);
    const vm = buildSeparatorInspectorViewModel(project, "sep-1")!;
    expect(vm.advisories).toHaveLength(0);
    expect(vm.entry?.overlappingThrusterIds).toEqual([]);
  });

  it("distinguishes detached-side vs retained-side thrusters and supports detachedOnly filtering", () => {
    const project = makeTwoStageProject({
      separateEntries: [
        {
          type: "separate",
          id: "sep-early",
          separator: "sep-1",
          at: 0.8,
          badge: "declared",
          source: { ref: "1단 연소 중 분리" },
        },
      ],
    });

    const allAdv = detectSimultaneousSeparatorThrusters(project);
    expect(allAdv).toHaveLength(1);
    expect(allAdv[0]!.actuatorId).toBe("act-booster");
    expect(allAdv[0]!.detachedBySeparator).toBe(false);
    expect(allAdv[0]!.onRetainedSide).toBe(true);

    const detachedOnly = detectSimultaneousSeparatorThrusters(project, { detachedOnly: true });
    expect(detachedOnly).toHaveLength(0);
  });

  it("surfaces unjoined face_b warning in inspector view model without fabricating a joint", () => {
    const project = makeTwoStageProject({ joinFaceB: false });
    const vm = buildSeparatorInspectorViewModel(project, "sep-1")!;
    expect(vm.faceBUnjoined).toBe(true);
    expect(vm.faceB.partnerInstanceId).toBeNull();
    expect(vm.faceBUnjoinedNote).toContain("separation_unjoined");
  });
});

// ---------------------------------------------------------------------------
// 4. Timeline Separation Markers (`◇ 분리`) vs Break/Failure Markers (DoD #2 & #4)
// ---------------------------------------------------------------------------

describe("X-09 timeline separation markers (◇ 분리) vs break/failure markers", () => {
  it("extracts ◇ 분리 on the upper lane strictly separated from ✕ 파단 and ▲ 실패 on the lower lane", () => {
    const project = makeTwoStageProject();
    const frames = makeFramesWithSeparationAndBreak();
    const track = extractSeparationTimelineTrack({
      frames,
      project,
      plannedDurationS: 4.0,
      failureMarkers: [
        {
          id: "fail-overturn-240",
          tick: 240,
          simTimeS: 2.4,
          label: "전복",
          subjectId: "stage1",
          summaryKo: "전복 · 2.4 s · 여유 0%",
        },
      ],
    });

    expect(track.strictlySeparatedFromBreaks).toBe(true);
    expect(track.separationCount).toBe(1);
    expect(track.breakCount).toBe(1);
    expect(track.failureCount).toBe(1);

    const sep = track.separationMarkers[0]!;
    expect(sep.category).toBe("separation");
    expect(sep.shape).toBe("diamond");
    expect(sep.glyph).toBe("◇");
    expect(sep.label).toBe("분리");
    expect(sep.lane).toBe("up");
    expect(sep.reason).toBe("intended_separation");
    expect(sep.isFailureCause).toBe(false);
    expect(sep.tick).toBe(150);
    expect(sep.simTimeS).toBe(1.5);
    expect(sep.impulseNs).toBe(1.5);
    expect(sep.impulseDisplayUnit).toBe("N·s");
    expect(sep.timeBadge).toBe("sim");
    expect(sep.popoverSummaryKo).toContain("실패 원인이 아닙니다");
    expect(sep.popoverSummaryKo).toContain("단순화 모델: 선언 분리 충격량");

    expect(track.runInducedMarkers).toHaveLength(2);
    for (const rm of track.runInducedMarkers) {
      expect(rm.lane).toBe("dn");
      expect(rm.shape).not.toBe("diamond");
      expect(rm.glyph).not.toBe("◇");
      expect(rm.label).not.toBe("분리");
    }
    const brk = track.runInducedMarkers.find((m) => m.category === "break")!;
    expect(brk.shape).toBe("cross");
    expect(brk.glyph).toBe("✕");
    expect(brk.label).toBe("파단");
    expect(brk.tick).toBe(310);

    const fail = track.runInducedMarkers.find((m) => m.category === "failure")!;
    expect(fail.shape).toBe("triangle");
    expect(fail.glyph).toBe("▲");
    expect(fail.isFailureCause).toBe(true);

    const sepEvent = frames[15]!.events![0]!;
    const brkEvent = frames[31]!.events![0]!;
    expect(isIntendedSeparationEvent(sepEvent)).toBe(true);
    expect(isOverThresholdBreakEvent(sepEvent)).toBe(false);
    expect(isOverThresholdBreakEvent(brkEvent)).toBe(true);
    expect(isIntendedSeparationEvent(brkEvent)).toBe(false);
  });

  it("jumps TimelineController to the exact separation tick without mutating Project (V4)", () => {
    const project = makeTwoStageProject();
    const projectBefore = JSON.stringify(project);
    const frames = makeFramesWithSeparationAndBreak();
    const { started, ended } = makeRunMessages(frames);

    const timeline = new TimelineController({ project, revision: 1 });
    timeline.handleServerMessage(started, { plannedDurationS: 4.0 });
    for (let i = 0; i < frames.length; i += 1) {
      timeline.handleServerMessage(frames[i]!, { receivedWallMs: 1000 + i * 100 });
    }
    timeline.handleServerMessage(ended);

    const track = extractSeparationTimelineTrack({
      frames: timeline.state.frames,
      project,
    });
    const sepMarker = track.separationMarkers[0]!;
    const jump = jumpTimelineToSeparationMarker(timeline, sepMarker);

    expect(jump.jumped).toBe(true);
    expect(jump.resolvedTick).toBe(150);
    expect(jump.simTimeS).toBe(1.5);
    expect(jump.playbackStatus).toBe("paused");
    expect(timeline.state.currentTick).toBe(150);
    expect(timeline.state.currentSimTimeS).toBe(1.5);
    expect(JSON.stringify(project)).toBe(projectBefore);
  });

  it("clusters closely spaced separation markers into +n badges and supports keyboard cycling", () => {
    const frames: Frame[] = [
      {
        type: "frame",
        run_id: "run-cluster",
        tick: 0,
        sim_time_s: 0,
        poses: [],
      },
      {
        type: "frame",
        run_id: "run-cluster",
        tick: 100,
        sim_time_s: 1.0,
        poses: [],
        events: [
          {
            kind: "separation",
            tick: 100,
            reason: "intended_separation",
            separator: "sep-1",
            joint: "j-sep-b",
            entry: "sep-a",
            impulse: { value: 1, unit: "N*s" },
          },
        ],
      },
      {
        type: "frame",
        run_id: "run-cluster",
        tick: 102,
        sim_time_s: 1.02,
        poses: [],
        events: [
          {
            kind: "separation",
            tick: 102,
            reason: "intended_separation",
            separator: "sep-2",
            joint: "j-sep-2b",
            entry: null,
            impulse: { value: 0.5, unit: "N*s" },
          },
        ],
      },
      {
        type: "frame",
        run_id: "run-cluster",
        tick: 500,
        sim_time_s: 5.0,
        poses: [],
      },
    ];

    const track = extractSeparationTimelineTrack({ frames, plannedDurationS: 5.0 });
    expect(track.separationMarkers).toHaveLength(2);
    expect(track.separationMarkers[1]!.originLabel).toBe(
      SEPARATOR_SCHEDULE_COPY.manualSeparationOrigin,
    );

    const clusters = clusterLaneMarkers(track.separationMarkers, 3.5);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.overflowCount).toBe(1);
    expect(clusters[0]!.badgeText).toBe("+1");

    const first = selectAdjacentSeparationMarker(track.separationMarkers, null, "next")!;
    expect(first.separatorId).toBe("sep-1");
    const second = selectAdjacentSeparationMarker(track.separationMarkers, first.id, "next")!;
    expect(second.separatorId).toBe("sep-2");
    const wrapped = selectAdjacentSeparationMarker(track.separationMarkers, second.id, "next")!;
    expect(wrapped.separatorId).toBe("sep-1");
  });
});

// ---------------------------------------------------------------------------
// 5. React Components & Honesty / Cleanliness Audit (SC-15 S14 / SC-06 S8)
// ---------------------------------------------------------------------------

describe("X-09 React UI surfaces (SeparatorScheduleInspector & TimelineSeparationMarkerRail)", () => {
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

  it("renders SC-15 S14 inspector with V5 declared badge, simultaneous L0 advisory, and undo callback", () => {
    const project = makeTwoStageProject();
    const controller = new SeparatorScheduleController({
      project,
      declaredBy: "founder",
      nowIso: () => "2026-12-09T11:00:00Z",
    });
    const onOpenPrecheck = vi.fn();

    const rerender = (): void => {
      const vm = controller.getInspectorViewModel("sep-1")!;
      act(() => {
        root.render(
          createElement(SeparatorScheduleInspector, {
            viewModel: vm,
            changeNotice: controller.getLastChangeNotice(),
            canUndo: controller.canUndo(),
            canRedo: controller.canRedo(),
            onAddSeparation: (rawTimeText) => {
              const res = controller.addSeparation({ separatorId: "sep-1", rawTimeText });
              rerender();
              return res;
            },
            onUpdateSeparationTime: (entryId, rawTimeText) => {
              const res = controller.updateSeparationTime({ entryId, rawTimeText });
              rerender();
              return res;
            },
            onRemoveSeparation: (entryId) => {
              const res = controller.removeSeparation(entryId);
              rerender();
              return res;
            },
            onSetImpulse: (rawImpulseText) => {
              const res = controller.setSeparationImpulse({ separatorId: "sep-1", rawImpulseText });
              rerender();
              return res;
            },
            onUndo: () => {
              controller.undo();
              rerender();
            },
            onRedo: () => {
              controller.redo();
              rerender();
            },
            onOpenPrecheck,
          }),
        );
      });
    };

    rerender();
    expect(container.textContent).toContain("분리 시점 · 항목 없음");
    expect(container.textContent).toContain("단순화 모델: 선언 분리 충격량");
    expect(auditSeparatorScheduleText(container.textContent ?? "")).toEqual([]);

    const addBtn = container.querySelector(
      `button[data-ctl="${SEPARATOR_SCHEDULE_COPY.addEntryButton}"]`,
    ) as HTMLButtonElement;
    expect(addBtn).not.toBeNull();
    act(() => {
      addBtn.click();
    });

    expect(container.textContent).toContain("사용자 선언");
    expect(container.querySelector('[data-separator-advisories="true"]')).not.toBeNull();
    expect(container.textContent).toContain("L0 알림");

    const viewPrecheckBtn = container.querySelector(
      `button[data-ctl="${SEPARATOR_SCHEDULE_COPY.viewPrecheckButton}"]`,
    ) as HTMLButtonElement;
    act(() => {
      viewPrecheckBtn.click();
    });
    expect(onOpenPrecheck).toHaveBeenCalledTimes(1);

    const undoBtn = container.querySelector(
      `button[data-ctl="${SEPARATOR_SCHEDULE_COPY.undoButton}"]`,
    ) as HTMLButtonElement;
    act(() => {
      undoBtn.click();
    });
    expect(buildSeparatorScheduleRows(controller.getProject())).toHaveLength(0);
    expect(auditSeparatorScheduleText(container.textContent ?? "")).toEqual([]);
  });

  it("renders two-lane TimelineSeparationMarkerRail and jumps timeline on ◇ 분리 click", () => {
    const project = makeTwoStageProject();
    const frames = makeFramesWithSeparationAndBreak();
    const { started, ended } = makeRunMessages(frames);
    const timeline = new TimelineController({ project });
    timeline.handleServerMessage(started, { plannedDurationS: 4.0 });
    for (const f of frames) timeline.handleServerMessage(f);
    timeline.handleServerMessage(ended);

    const track = extractSeparationTimelineTrack({ frames: timeline.state.frames, project });
    const selectedMarkers: TimelineSeparationMarker[] = [];

    act(() => {
      root.render(
        createElement(TimelineSeparationMarkerRail, {
          model: track,
          onSelectSeparationMarker: (marker) => {
            selectedMarkers.push(marker);
            jumpTimelineToSeparationMarker(timeline, marker);
          },
        }),
      );
    });

    const upLane = container.querySelector('[data-marker-lane="up"]')!;
    const dnLane = container.querySelector('[data-marker-lane="dn"]')!;
    expect(upLane.querySelectorAll('[data-marker-kind="separation"]')).toHaveLength(1);
    expect(upLane.querySelectorAll('[data-marker-kind="break"]')).toHaveLength(0);
    expect(dnLane.querySelectorAll('[data-marker-kind="break"]')).toHaveLength(1);
    expect(dnLane.querySelectorAll('[data-marker-kind="separation"]')).toHaveLength(0);

    const sepBtn = upLane.querySelector('[data-marker-kind="separation"]') as HTMLButtonElement;
    expect(sepBtn.getAttribute("data-marker-shape")).toBe("diamond");
    expect(sepBtn.getAttribute("data-is-failure-cause")).toBe("false");
    expect(sepBtn.textContent).toContain("◇");
    expect(sepBtn.textContent).toContain("분리");

    act(() => {
      sepBtn.click();
    });

    expect(selectedMarkers).toHaveLength(1);
    expect(timeline.state.currentTick).toBe(150);
    expect(container.querySelector('[data-marker-popover="separation"]')?.textContent).toContain(
      "실패 원인이 아닙니다",
    );
    expect(auditSeparatorScheduleText(container.textContent ?? "")).toEqual([]);
  });

  it("contains zero forbidden terms in canonical copy and zero unified schedule regressions", () => {
    const allCopy = Object.values(SEPARATOR_SCHEDULE_COPY).join(" ");
    expect(auditSeparatorScheduleText(allCopy)).toEqual([]);
    for (const term of FORBIDDEN_SEPARATOR_SCHEDULE_TERMS) {
      expect(allCopy).not.toContain(term);
    }

    const project = makeTwoStageProject({
      separateEntries: [
        {
          type: "separate",
          id: "sep-mid",
          separator: "sep-1",
          at: 1.3,
          badge: "declared",
          source: { ref: "통합 스케줄 확인" },
        },
      ],
    });
    const unified = buildUnifiedScheduleRows(project);
    expect(unified.map((r) => `${r.entryType}:${r.id}`)).toEqual([
      "actuate:burn-booster",
      "separate:sep-mid",
      "actuate:burn-upper",
    ]);

    const src = readFileSync(resolve(STUDIO_DIR, "src/timeline/separator-schedule.ts"), "utf-8");
    expect(src).not.toMatch(/#[0-9a-fA-F]{6}\b/);
  });
});
