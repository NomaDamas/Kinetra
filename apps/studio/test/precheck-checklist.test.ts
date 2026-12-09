import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ActuateEntry,
  Badge,
  Instance,
  Material,
  MissingDefinition,
  OpenReport,
  PartDef,
  Project,
  Reason,
  SeparateEntry,
  Source,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPrecheckChecklist,
  CHECKLIST_ADVISORY_ONLY_MESSAGE_KO,
  CHECKLIST_EMPTY_MESSAGE_KO,
  CHECKLIST_EVIDENCE_LABEL,
  CHECKLIST_EVIDENCE_LEVEL,
  CHECKLIST_EVIDENCE_TOKEN,
  CHECKLIST_HIGHLIGHT_STATUS_KO,
  CHECKLIST_HONESTY_NOTE,
  CHECKLIST_OFFLINE_REASON_KO,
  CHECKLIST_SEVERITY_GLYPHS,
  CHECKLIST_SEVERITY_LABELS,
  COMPILE_ERROR_CODES,
  detectMissingDefinitions,
  evaluateOperationGate,
  FORBIDDEN_CHECKLIST_TERMS,
  PrecheckChecklist,
  PrecheckChecklistController,
  PrecheckGateControl,
  resolveChecklistHighlight,
  type ChecklistHighlightState,
  type ChecklistTarget,
  type CompileErrorInput,
  type SeparationOverlapInput,
  type ThrustCheckInput,
  type TwrCheckInput,
} from "../src/precheck/checklist.ts";
import type { JointLoadData, StaticLoadsData, TipoverData } from "../src/precheck/contract.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function readBodyGravity(planet: "earth" | "mars" | "moon"): number {
  const raw = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "bodies", `${planet}.json`), "utf8"),
  ) as { gravity: { value: number } };
  return raw.gravity.value;
}

const SRC: Source = { ref: "test-fixture" };
const BADGE: Badge = "declared";

function makeMaterial(id = "al6061"): Material {
  return {
    id,
    name: "Aluminum 6061",
    density: { value: 2700, unit: "kg/m^3", badge: "cite", source: SRC },
    elastic_modulus: { value: 68900000000, unit: "Pa", badge: "cite", source: SRC },
    yield_strength: { value: 276000000, unit: "Pa", badge: "cite", source: SRC },
    friction: { value: 0.45, unit: "1", badge: "default", source: SRC },
  };
}

function ax(offset: number) {
  return { offset };
}

function makeBoxPart(
  id: string,
  name: string,
  size: readonly [number, number, number],
  role: PartDef["role"] = null,
): PartDef {
  const idQ = { x: 0, y: 0, z: 0, w: 1 };
  const flipQ = { x: 1, y: 0, z: 0, w: 0 };
  return {
    id,
    name,
    role,
    snap_points: [
      {
        badge: BADGE,
        source: SRC,
        id: "top",
        kind: "mount",
        accepts: ["mount"],
        position: { x: ax(0), y: ax(0), z: ax(size[2] / 2) },
        orientation: idQ,
      },
      {
        badge: BADGE,
        source: SRC,
        id: "bottom",
        kind: "mount",
        accepts: ["mount"],
        position: { x: ax(0), y: ax(0), z: ax(-size[2] / 2) },
        orientation: flipQ,
      },
      ...(role === "separator"
        ? [
            {
              badge: BADGE,
              source: SRC,
              id: "face_a",
              kind: "mount",
              accepts: ["mount"],
              position: { x: ax(0), y: ax(0), z: ax(-size[2] / 2) },
              orientation: flipQ,
            },
            {
              badge: BADGE,
              source: SRC,
              id: "face_b",
              kind: "mount",
              accepts: ["mount"],
              position: { x: ax(0), y: ax(0), z: ax(size[2] / 2) },
              orientation: idQ,
            },
          ]
        : []),
    ],
    shape: {
      badge: BADGE,
      source: SRC,
      components: [
        {
          id: `${id}_body`,
          operation: "add",
          primitive: {
            kind: "box",
            size_x: ax(size[0]),
            size_y: ax(size[1]),
            size_z: ax(size[2]),
          },
          position: { x: ax(0), y: ax(0), z: ax(0) },
          orientation: idQ,
        },
      ],
    },
  };
}

function makeInstance(
  id: string,
  part: string,
  pos: readonly [number, number, number],
  material: string | null = "al6061",
): Instance {
  return {
    id,
    part,
    material,
    pose: {
      badge: BADGE,
      source: SRC,
      position: { x: pos[0], y: pos[1], z: pos[2] },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  };
}

function makeCleanProject(): Project {
  const chassisPart = makeBoxPart("chassis_def", "차체", [0.4, 0.2, 0.2]);
  const thrusterPart = makeBoxPart("thruster_def", "냉가스 추력기", [0.1, 0.1, 0.1], "thruster");
  const tankPart = makeBoxPart("tank_def", "추진제 탱크", [0.12, 0.12, 0.16], "tank");
  const actEntry: ActuateEntry = {
    type: "actuate",
    id: "act_1",
    actuator: "th_act_1",
    start: 0,
    end: 2.0,
    command: 1,
    badge: BADGE,
    source: SRC,
  };
  return {
    world: { planet: "earth" },
    design: {
      materials: [makeMaterial("al6061")],
      parts: [chassisPart, thrusterPart, tankPart],
      instances: [
        makeInstance("chassis_1", "chassis_def", [0, 0, 0.1]),
        makeInstance("tank_1", "tank_def", [0, 0, 0.28]),
        makeInstance("thruster_1", "thruster_def", [0, 0, 0.41]),
      ],
      joints: [
        {
          id: "j_chassis_tank",
          kind: "fixed",
          a: { instance: "chassis_1", snap_point: "top" },
          b: { instance: "tank_1", snap_point: "bottom" },
        },
        {
          id: "j_tank_thruster",
          kind: "fixed",
          a: { instance: "tank_1", snap_point: "top" },
          b: { instance: "thruster_1", snap_point: "bottom" },
        },
      ],
      actuators: [
        {
          id: "th_act_1",
          kind: "thruster",
          instance: "thruster_1",
          supply: "tank_1",
        },
      ],
      schedule: {
        entries: [actEntry],
      },
    },
  };
}

function makeUnstableTipover(): TipoverData {
  const p0 = { instance: "base", geom: "base_box", x: -0.1, y: -0.1, z: 0 };
  const p1 = { instance: "base", geom: "base_box", x: 0.1, y: -0.1, z: 0 };
  const p2 = { instance: "base", geom: "base_box", x: 0.1, y: 0.1, z: 0 };
  const p3 = { instance: "base", geom: "base_box", x: -0.1, y: 0.1, z: 0 };
  const angleRad = Math.atan2(-0.08, 0.11);
  return {
    massKg: 10,
    centerOfMassM: { x: 0.18, y: 0, z: 0.11 },
    comProjectionM: { x: 0.18, y: 0 },
    comHeightM: 0.11,
    supportKind: "polygon",
    supportPointCount: 4,
    polygon: [p0, p1, p2, p3],
    edges: [
      { a: p1, b: p2, distanceM: -0.08, angleRad, angleDeg: (angleRad * 180) / Math.PI },
    ],
    marginM: -0.08,
    tipoverAngleRad: angleRad,
    tipoverAngleDeg: (angleRad * 180) / Math.PI,
    stable: false,
    approximations: [],
    assumptions: ["가정: 모든 결합은 저장된 자세에 고정됩니다"],
    badge: "declared",
  };
}

function makeFloatingTipover(): TipoverData {
  return {
    massKg: 4,
    centerOfMassM: { x: 0, y: 0, z: 0.6 },
    comProjectionM: { x: 0, y: 0 },
    comHeightM: 0.6,
    supportKind: "none",
    supportPointCount: 0,
    polygon: [],
    edges: [],
    marginM: null,
    tipoverAngleRad: null,
    tipoverAngleDeg: null,
    stable: false,
    approximations: [],
    assumptions: ["가정: 평지 z = 0만 받침으로 셉니다"],
    badge: "sim",
  };
}

function makeExceedingStaticLoads(): StaticLoadsData {
  const gEarth = readBodyGravity("earth");
  const loadN = 2 * gEarth;
  const thresholdN = 8;
  const joint: JointLoadData = {
    joint: "arm_weld",
    kind: "fixed",
    status: "hanging",
    reason: null,
    pointM: { x: 0.4, y: 0, z: 0.25 },
    axis: null,
    freeSide: "b",
    freeInstances: ["payload_1"],
    freeMassKg: 2,
    forceN: { x: 0, y: 0, z: -loadN },
    momentNm: { x: 0, y: 0.5, z: 0 },
    loadN,
    axisLoad: null,
    thresholdN,
    marginN: thresholdN - loadN,
    utilization: loadN / thresholdN,
    exceeds: true,
    badge: "declared",
  };
  return {
    planet: "earth",
    gravityMps2: gEarth,
    joints: [joint],
    tipover: makeUnstableTipover(),
    toleranceM: 1e-6,
    caveats: ["정역학 경고는 동적 충격을 포함하지 않습니다"],
    assumptions: ["가정: 강체 정적 평형"],
  };
}

// ---------------------------------------------------------------------------
// 1. Aggregation & Deduplication (DoD 1 & 4)
// ---------------------------------------------------------------------------

describe("X-11 PrecheckChecklist aggregation & deduplication", () => {
  it("merges same root cause from X-01d compile error, C-02c validator, X-03a tipover, and Project scan into ONE row", () => {
    const floatingProject = makeCleanProject();
    // Lift all instances above ground so project scan also detects floating
    floatingProject.design!.instances = floatingProject.design!.instances!.map((inst) => ({
      ...inst,
      pose: {
        ...inst.pose,
        position: { ...inst.pose.position, z: inst.pose.position.z + 0.5 },
      },
    }));

    const compileErrors: CompileErrorInput[] = [
      {
        code: "floating",
        message: "the assembly touches neither the ground nor a terrain prop",
        instances: ["chassis_1"],
      },
    ];
    const validationReasons: Reason[] = [
      {
        code: "floating",
        message: "group is floating above z = 0",
        ids: [{ kind: "instance", id: "chassis_1" }],
      },
    ];

    const report = buildPrecheckChecklist({
      project: floatingProject,
      compileErrors,
      validationReasons,
      precheck: { tipover: makeFloatingTipover() },
    });

    const floatingRows = report.items.filter((i) => i.causeKey === "floating_assembly");
    expect(floatingRows).toHaveLength(1);
    const row = floatingRows[0]!;
    // Blocking from compile_error / validator wins over advisory from X-03a support_none
    expect(row.severity).toBe("blocking");
    expect(row.severityLabel).toBe(CHECKLIST_SEVERITY_LABELS.blocking);
    expect(row.severityGlyph).toBe(CHECKLIST_SEVERITY_GLYPHS.blocking);
    expect(row.sources).toEqual(
      expect.arrayContaining(["project_scan", "compile_error", "validator", "statics"]),
    );
    expect(row.sourceCount).toBeGreaterThanOrEqual(4);
    expect(report.deduplicatedCount).toBeGreaterThanOrEqual(3);
  });

  it("merges unmetered thrusters across X-06, X-07, and Project scan into ONE row with ×2 target summary", () => {
    const project = makeCleanProject();
    const thrusterPart = project.design!.parts!.find((p) => p.id === "thruster_def")!;
    project.design!.instances = [
      makeInstance("chassis_1", "chassis_def", [0, 0, 0.1]),
      makeInstance("thruster_left", thrusterPart.id, [-0.15, 0, 0.25]),
      makeInstance("thruster_right", thrusterPart.id, [0.15, 0, 0.25]),
    ];
    project.design!.joints = [
      {
        id: "j_left",
        kind: "fixed",
        a: { instance: "chassis_1", snap_point: "top" },
        b: { instance: "thruster_left", snap_point: "bottom" },
      },
      {
        id: "j_right",
        kind: "fixed",
        a: { instance: "chassis_1", snap_point: "top" },
        b: { instance: "thruster_right", snap_point: "bottom" },
      },
    ];
    project.design!.actuators = [
      { id: "act_left", kind: "thruster", instance: "thruster_left", supply: null },
      { id: "act_right", kind: "thruster", instance: "thruster_right", supply: null },
    ];
    project.design!.schedule = { entries: [] };

    const twr: TwrCheckInput = {
      thrusters: [
        { actuator: "act_left", instance: "thruster_left", tank: null, burnTimeS: null, noValueReason: "no_propellant" },
        { actuator: "act_right", instance: "thruster_right", tank: null, burnTimeS: null, noValueReason: "no_propellant" },
      ],
    };
    const thrust: ThrustCheckInput = {
      basis: "max_thrust",
      thrusters: [
        { actuator: "act_left", instance: "thruster_left", thrustN: 8.9, tankEmpty: true },
        { actuator: "act_right", instance: "thruster_right", thrustN: 8.9, tankEmpty: true },
      ],
      momentArmM: 0.05,
    };

    const report = buildPrecheckChecklist({
      project,
      twr,
      thrust,
      options: { treatUnmeteredThrusterAsBlocking: true },
    });

    const propRows = report.items.filter((i) => i.causeKey === "thruster_no_propellant");
    expect(propRows).toHaveLength(1);
    expect(propRows[0]!.title).toBe("추진제 없는 추력기");
    expect(propRows[0]!.targetSummary).toBe("냉가스 추력기 ×2");
    expect(propRows[0]!.highlightInstanceIds).toEqual(["thruster_left", "thruster_right"]);
    expect(propRows[0]!.severity).toBe("blocking");
    expect(propRows[0]!.sources).toEqual(
      expect.arrayContaining(["project_scan", "thrust", "twr"]),
    );

    // Off-center thrust advisory is also present and sorted after blocking items
    const thrustRow = report.items.find((i) => i.causeKey === "thrust_off_center");
    expect(thrustRow).toBeDefined();
    expect(thrustRow!.severity).toBe("advisory");
    expect(report.items.indexOf(propRows[0]!)).toBeLessThan(report.items.indexOf(thrustRow!));
  });

  it("unwraps protocol compile_reason() payloads and deduplicates them against CompileErrorInput", () => {
    const compileErrors: CompileErrorInput[] = [
      {
        code: "not_one_piece",
        message: "assembly has 2 disconnected pieces",
        instances: ["loose_beam"],
      },
    ];
    const wireReason: Reason = {
      code: "invalid_project",
      message: "not_one_piece: the design does not compile: assembly has 2 disconnected pieces",
      ids: [{ kind: "instance", id: "loose_beam" }],
    };

    const report = buildPrecheckChecklist({
      compileErrors,
      validationReasons: [wireReason],
    });

    const rows = report.items.filter((i) => i.causeKey === "unattached_parts");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sourceCount).toBe(2);
    expect(rows[0]!.severity).toBe("blocking");
    expect(rows[0]!.highlightInstanceIds).toEqual(["loose_beam"]);
  });

  it("handles all 17 X-01d CompileErrorCode values as blocking items", () => {
    for (const code of COMPILE_ERROR_CODES) {
      const report = buildPrecheckChecklist({
        compileErrors: [{ code, message: `compile error ${code}`, instances: ["inst_a"] }],
      });
      expect(report.blockingCount).toBe(1);
      expect(report.canRun).toBe(false);
      expect(report.canJudge).toBe(false);
      expect(report.items[0]!.evidenceLevel).toBe("L0");
      expect(report.items[0]!.severity).toBe("blocking");
      expect(report.items[0]!.severityLabel).toBe("실행을 막음");
    }
  });
});

// ---------------------------------------------------------------------------
// 2. C-07 Missing Definitions, Overlaps, Unattached Parts, Actuators, X-09
// ---------------------------------------------------------------------------

describe("X-11 C-07 missing definitions, placement, actuator & X-09 checks", () => {
  it("detects C-06/C-07 missing part and material definitions and blocks run, verdict, and export_halo", () => {
    const project = makeCleanProject();
    // Remove thruster_def and reference an unknown material on tank_1
    project.design!.parts = project.design!.parts!.filter((p) => p.id !== "thruster_def");
    project.design!.instances![1] = { ...project.design!.instances![1]!, material: "unobtanium" };

    const missing = detectMissingDefinitions(project);
    expect(missing).toEqual([
      { kind: "part", id: "thruster_def", instances: ["thruster_1"] },
      { kind: "material", id: "unobtanium", instances: ["tank_1"] },
    ]);

    const openReport: OpenReport = {
      missing: [{ kind: "part", id: "thruster_def", instances: ["thruster_1"] }],
      differs_from_catalog: [
        {
          kind: "material",
          id: "al6061",
          project_hash: "aaa111",
          catalog_hash: "bbb222",
        },
      ],
    };

    const report = buildPrecheckChecklist({ project, openReport });

    // Duplicate missing part from project scan + openReport collapsed into one row
    const missingPartRows = report.items.filter((i) => i.causeKey === "missing_part_definition");
    expect(missingPartRows).toHaveLength(1);
    expect(missingPartRows[0]!.blocksOperations).toEqual(["run", "verdict", "export_halo"]);

    const missingMatRows = report.items.filter((i) => i.causeKey === "missing_material_definition");
    expect(missingMatRows).toHaveLength(1);
    expect(missingMatRows[0]!.blocksOperations).toEqual(["run", "verdict", "export_halo"]);

    // Catalog difference is advisory only
    const catalogRow = report.items.find((i) => i.causeKey === "catalog_difference");
    expect(catalogRow).toBeDefined();
    expect(catalogRow!.severity).toBe("advisory");

    expect(report.canRun).toBe(false);
    expect(report.canJudge).toBe(false);
    expect(report.canExportHalo).toBe(false);
    expect(report.gates.export_halo.missingDefinitions).toHaveLength(2);
  });

  it("detects part-part overlap, ground overlap, and unattached parts directly from Project", () => {
    const project = makeCleanProject();
    // Push chassis below ground (z = 0.05 with height 0.2 -> bottom at -0.05)
    // Put tank overlapping chassis at z = 0.08
    // Leave thruster unattached (remove j_tank_thruster)
    project.design!.instances = [
      makeInstance("chassis_1", "chassis_def", [0, 0, 0.05]),
      makeInstance("tank_1", "tank_def", [0, 0, 0.08]),
      makeInstance("thruster_1", "thruster_def", [0.8, 0, 0.05]),
    ];
    project.design!.joints = [
      {
        id: "j_chassis_tank",
        kind: "fixed",
        a: { instance: "chassis_1", snap_point: "top" },
        b: { instance: "tank_1", snap_point: "bottom" },
      },
    ];

    const report = buildPrecheckChecklist({ project });
    const causes = new Set(report.items.map((i) => i.causeKey));
    expect(causes.has("ground_overlap")).toBe(true);
    expect(causes.has("part_overlap")).toBe(true);
    expect(causes.has("unattached_parts")).toBe(true);
    expect(report.canRun).toBe(false);
    // Export halo is NOT blocked when there are no missing definitions (SC-15 S16c)
    expect(report.canExportHalo).toBe(true);
  });

  it("detects unactuated drive parts, missing actuators, and X-09 simultaneous separator + thruster schedule", () => {
    const project = makeCleanProject();
    const sepPart = makeBoxPart("sep_def", "분리기", [0.1, 0.1, 0.04], "separator");
    const motorPart = makeBoxPart("motor_def", "모터", [0.08, 0.08, 0.08], "motor");
    project.design!.parts!.push(sepPart, motorPart);
    project.design!.instances!.push(
      makeInstance("sep_1", "sep_def", [0.25, 0, 0.1]),
      makeInstance("motor_1", "motor_def", [-0.25, 0, 0.1]),
    );
    project.design!.joints!.push(
      {
        id: "j_sep",
        kind: "fixed",
        a: { instance: "chassis_1", snap_point: "top" },
        b: { instance: "sep_1", snap_point: "face_b" },
      },
      {
        id: "j_motor",
        kind: "fixed",
        a: { instance: "chassis_1", snap_point: "bottom" },
        b: { instance: "motor_1", snap_point: "top" },
      },
    );
    const sepEntry: SeparateEntry = {
      type: "separate",
      id: "sep_e1",
      separator: "sep_1",
      at: 1.0, // inside thruster act_1 [0, 2.0)
      badge: BADGE,
      source: SRC,
    };
    project.design!.schedule!.entries!.push(sepEntry);

    const explicitOverlap: SeparationOverlapInput = {
      separatorId: "sep_1",
      actuatorId: "th_act_1",
      thrusterInstanceId: "thruster_1",
      atS: 1.0,
    };

    const report = buildPrecheckChecklist({
      project,
      separationOverlaps: [explicitOverlap],
    });

    const simRows = report.items.filter((i) => i.causeKey === "separation_thruster_simultaneous");
    expect(simRows).toHaveLength(1);
    expect(simRows[0]!.severity).toBe("advisory");
    expect(simRows[0]!.highlightInstanceIds).toEqual(
      expect.arrayContaining(["sep_1", "thruster_1"]),
    );

    const unactuated = report.items.find((i) => i.causeKey === "unactuated_drive_part");
    expect(unactuated).toBeDefined();
    expect(unactuated!.severity).toBe("advisory");
    expect(unactuated!.highlightInstanceIds).toEqual(["motor_1"]);
  });
});

// ---------------------------------------------------------------------------
// 3. Blocking vs Non-Blocking Gate & Honesty / SC-15 Compliance (DoD 2 & 5)
// ---------------------------------------------------------------------------

describe("X-11 blocking gate, advisory non-blocking, and V1/SC-15 invariants", () => {
  it("allows running and judging when only advisory warnings (X-03a/b, X-06) exist", () => {
    const report = buildPrecheckChecklist({
      precheck: {
        staticLoads: makeExceedingStaticLoads(),
      },
      thrust: {
        basis: "max_thrust",
        thrusters: [{ actuator: "th_1", instance: "thruster_1", thrustN: 8.9 }],
        momentArmM: 0.04,
      },
    });

    expect(report.blockingCount).toBe(0);
    expect(report.advisoryCount).toBeGreaterThanOrEqual(3);
    expect(report.canRun).toBe(true);
    expect(report.canJudge).toBe(true);
    expect(report.canExportHalo).toBe(true);
    expect(report.advisoryOnlyNotice).toBe(CHECKLIST_ADVISORY_ONLY_MESSAGE_KO);
    expect(report.gates.run.ariaDisabled).toBe(false);
    expect(report.gates.run.reasonSummary).toBeNull();
  });

  it("blocks run and verdict when engine is offline, while keeping export_halo unblocked if definitions are complete", () => {
    const report = buildPrecheckChecklist({
      project: makeCleanProject(),
      engineOnline: false,
    });

    expect(report.canRun).toBe(false);
    expect(report.canJudge).toBe(false);
    expect(report.canExportHalo).toBe(true);
    expect(report.gates.run.engineOffline).toBe(true);
    expect(report.gates.run.reasonSummary).toBe(CHECKLIST_OFFLINE_REASON_KO);
    expect(report.gates.verdict.reasonSummary).toBe(CHECKLIST_OFFLINE_REASON_KO);
  });

  it("returns SC-15 S6c empty message with zero green pass/verdict copy on a clean design", () => {
    const report = buildPrecheckChecklist({ project: makeCleanProject() });
    expect(report.totalCount).toBe(0);
    expect(report.blockingCount).toBe(0);
    expect(report.advisoryCount).toBe(0);
    expect(report.emptyMessage).toBe(CHECKLIST_EMPTY_MESSAGE_KO);
    expect(report.canRun).toBe(true);
    expect(report.canJudge).toBe(true);
    expect(report.canExportHalo).toBe(true);
  });

  it("enforces L0 evidence token, text+glyph severity, and zero forbidden terms across all rows", () => {
    const report = buildPrecheckChecklist({
      compileErrors: [
        { code: "fixed_loop", message: "fixed loop on j1", joints: ["j1"] },
      ],
      precheck: { staticLoads: makeExceedingStaticLoads() },
      thrust: {
        basis: "schedule",
        timeS: 0.5,
        thrusters: [{ actuator: "th1", instance: "th_inst", thrustN: 8.9 }],
        coupleOnly: true,
        torqueMagnitudeNm: 1.2,
      },
      missingDefinitions: [{ kind: "part", id: "def-7f3a", instances: ["ghost_1"] }],
    });

    // Blocking items strictly precede advisory items
    let seenAdvisory = false;
    for (const item of report.items) {
      expect(item.evidenceLevel).toBe(CHECKLIST_EVIDENCE_LEVEL);
      expect(item.evidenceLabel).toBe(CHECKLIST_EVIDENCE_LABEL);
      expect(item.colorToken).toBe(CHECKLIST_EVIDENCE_TOKEN);
      if (item.severity === "advisory") {
        seenAdvisory = true;
        expect(item.severityLabel).toBe("알림");
        expect(item.severityGlyph).toBe("○");
      } else {
        expect(seenAdvisory).toBe(false);
        expect(item.severityLabel).toBe("실행을 막음");
        expect(item.severityGlyph).toBe("■");
      }

      const fullText = [item.title, item.detail, item.guidance, item.targetSummary].join(" ");
      for (const term of FORBIDDEN_CHECKLIST_TERMS) {
        expect(fullText).not.toContain(term);
      }
    }

    // Also verify header & honesty messages contain no forbidden terms
    const metaText = [report.honestyNote, report.headerSummary, report.headerMeta].join(" ");
    for (const term of FORBIDDEN_CHECKLIST_TERMS) {
      expect(metaText).not.toContain(term);
    }

    // evaluateOperationGate direct check
    const runGate = evaluateOperationGate(report.items, report.missingDefinitions, "run", true);
    expect(runGate.allowed).toBe(false);
    expect(runGate.blockingCount).toBe(2);
    expect(runGate.reasonSummary).toBe("실행을 막는 이유 2건");
  });
});

// ---------------------------------------------------------------------------
// 4. Controller: Row -> Viewport Highlight, Jump-to-Part, Keyboard, Gate (DoD 3 & 4)
// ---------------------------------------------------------------------------

describe("X-11 PrecheckChecklistController highlight, jump, keyboard & gate", () => {
  it("highlights targets in viewport, jumps to primary & specific targets, and clears on Esc", () => {
    const highlights: ChecklistHighlightState[] = [];
    const jumped: Array<{ target: ChecklistTarget; itemId: string }> = [];

    const report = buildPrecheckChecklist({
      compileErrors: [
        {
          code: "not_one_piece",
          message: "detached parts",
          instances: ["wing_left", "wing_right"],
        },
      ],
      precheck: { staticLoads: makeExceedingStaticLoads() },
    });

    const ctrl = new PrecheckChecklistController(report, {
      onHighlightChange: (h) => highlights.push(h),
      onJumpToTarget: (target, item) => jumped.push({ target, itemId: item.id }),
    });

    const firstItem = report.items[0]!;
    expect(firstItem.causeKey).toBe("unattached_parts");

    // 1. Select row -> highlights both instances & jumps to primary target
    const h1 = ctrl.selectItem(firstItem.id);
    expect(h1.activeItemId).toBe(firstItem.id);
    expect(h1.highlightedInstanceIds).toEqual(["wing_left", "wing_right"]);
    expect(h1.statusText).toBe(CHECKLIST_HIGHLIGHT_STATUS_KO);
    expect(jumped).toHaveLength(1);
    expect(jumped[0]!.target.id).toBe("wing_left");

    // 2. Jump directly to second target inside detail list
    const target2 = ctrl.jumpToTarget(firstItem.id, "wing_right");
    expect(target2?.id).toBe("wing_right");
    expect(highlights[highlights.length - 1]!.highlightedInstanceIds).toEqual(["wing_right"]);
    expect(jumped).toHaveLength(2);
    expect(jumped[1]!.target.id).toBe("wing_right");

    // 3. ArrowRight opens detail, ArrowLeft closes detail, Esc clears highlight
    ctrl.handleKey("ArrowRight");
    expect(ctrl.getSnapshot().highlight.expandedItemId).toBe(firstItem.id);
    ctrl.handleKey("ArrowLeft");
    expect(ctrl.getSnapshot().highlight.expandedItemId).toBeNull();
    ctrl.handleKey("Escape");
    expect(ctrl.getSnapshot().highlight.activeItemId).toBeNull();
    expect(ctrl.getSnapshot().highlight.highlightedInstanceIds).toEqual([]);

    // 4. resolveChecklistHighlight pure helper returns empty for unknown item
    expect(resolveChecklistHighlight(report, "non-existent").activeItemId).toBeNull();
  });

  it("blocks run/verdict attempt with reason popover when blocking error exists, and allows after fix", () => {
    const executed: string[] = [];
    const blocked: string[] = [];

    const ctrl = new PrecheckChecklistController(
      {
        compileErrors: [{ code: "no_curve", message: "no role", instances: ["part_1"] }],
      },
      {
        onExecuteOperation: (op) => executed.push(op),
        onBlockedOperation: (gate) => blocked.push(`${gate.operation}:${gate.reasonSummary}`),
      },
    );

    const attempt1 = ctrl.attemptOperation("run");
    expect(attempt1.allowed).toBe(false);
    expect(attempt1.gate.ariaDisabled).toBe(true);
    expect(attempt1.gate.reasonSummary).toBe("실행을 막는 이유 1건");
    expect(ctrl.getSnapshot().openPopoverOperation).toBe("run");
    expect(executed).toEqual([]);
    expect(blocked).toEqual(["run:실행을 막는 이유 1건"]);

    // Fix the error -> checklist updates -> popover closes -> run succeeds
    ctrl.update({ project: makeCleanProject() });
    expect(ctrl.getSnapshot().openPopoverOperation).toBeNull();

    const attempt2 = ctrl.attemptOperation("run");
    expect(attempt2.allowed).toBe(true);
    expect(executed).toEqual(["run"]);
  });
});

// ---------------------------------------------------------------------------
// 5. React UI Rendering & SC-15 S1 / S6 / S16 / S17 Verification
// ---------------------------------------------------------------------------

describe("X-11 PrecheckChecklist React component (SC-15 S1/S6/S16)", () => {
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

  it("renders L0 evidence badge first, text+glyph blocking/advisory, row highlight, detail jump, and zero primary buttons inside panel", () => {
    const onHighlight = vi.fn();
    const onJump = vi.fn();
    const onExecute = vi.fn();
    const onBlocked = vi.fn();
    const onRelink = vi.fn();
    const onRemove = vi.fn();

    const missing: MissingDefinition = {
      kind: "part",
      id: "def-7f3a",
      instances: ["placeholder_1"],
    };

    act(() => {
      root.render(
        createElement(PrecheckChecklist, {
          input: {
            missingDefinitions: [missing],
            precheck: { staticLoads: makeExceedingStaticLoads() },
          },
          gateOperation: "run",
          onHighlightChange: onHighlight,
          onJumpToTarget: onJump,
          onExecuteOperation: onExecute,
          onBlockedOperation: onBlocked,
          onRelinkMissingDefinition: onRelink,
          onRemoveMissingDefinition: onRemove,
        }),
      );
    });

    // Non-dismissible L0 honesty banner
    const honesty = container.querySelector('[data-checklist-honesty="1"]');
    expect(honesty?.textContent).toBe(CHECKLIST_HONESTY_NOTE);
    expect(honesty?.getAttribute("data-dismissible")).toBe("false");

    // Zero primary buttons inside the checklist panel itself (gate control carries the sole primary)
    const checklistRegion = container.querySelector(".kin-checklist-region")!;
    expect(checklistRegion.querySelectorAll('[data-primary="1"]').length).toBe(0);

    // Rows exist: blocking first, advisory after; each starts with L0 label
    const rows = Array.from(container.querySelectorAll("[data-checklist-item]"));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0]!.getAttribute("data-checklist-severity")).toBe("blocking");
    expect(rows[0]!.getAttribute("data-evidence-level")).toBe("L0");
    expect(rows[0]!.getAttribute("data-color-token")).toBe(CHECKLIST_EVIDENCE_TOKEN);
    expect(rows[0]!.textContent).toContain("L0 해석 계산");
    expect(rows[0]!.textContent).toContain("■ 실행을 막음");

    const lastRow = rows[rows.length - 1]!;
    expect(lastRow.getAttribute("data-checklist-severity")).toBe("advisory");
    expect(lastRow.textContent).toContain("○ 알림");

    // Click first row -> highlights viewport + shows "뷰포트에서 강조 중" + reveals "자세히"
    const firstRowBtn = rows[0]!.querySelector("button")!;
    act(() => {
      firstRowBtn.click();
    });
    expect(onHighlight).toHaveBeenCalled();
    expect(onJump).toHaveBeenCalled();
    expect(container.querySelector("[data-checklist-highlighting]")?.textContent).toBe(
      CHECKLIST_HIGHLIGHT_STATUS_KO,
    );

    // Click "자세히" -> opens target list & single-line guidance, no auto-fix button
    const detailBtn = container.querySelector('[data-checklist-ctl^="detail-"]') as HTMLButtonElement;
    expect(detailBtn).not.toBeNull();
    act(() => {
      detailBtn.click();
    });
    const detailPanel = container.querySelector("[data-checklist-detail]");
    expect(detailPanel).not.toBeNull();
    expect(detailPanel!.textContent).toContain("해결 안내");
    expect(detailPanel!.textContent).toContain("자동으로 고치지 않습니다");

    // Click specific target button -> jumps directly to target
    const targetBtn = detailPanel!.querySelector("[data-jump-target-id]") as HTMLButtonElement;
    expect(targetBtn).not.toBeNull();
    act(() => {
      targetBtn.click();
    });
    expect(onJump).toHaveBeenCalledTimes(2);

    // Gated run button is aria-disabled (focusable, NOT native disabled) and opens S16 popover with reason
    const runBtn = container.querySelector('[data-checklist-ctl="gate-run"]') as HTMLButtonElement;
    expect(runBtn.getAttribute("aria-disabled")).toBe("true");
    expect(runBtn.disabled).toBe(false);
    expect(container.querySelector('[data-checklist-gate-reason="run"]')?.textContent).toBe(
      "실행을 막는 이유 1건",
    );

    act(() => {
      runBtn.click();
    });
    expect(onExecute).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledTimes(1);

    const popover = container.querySelector('[data-checklist-popover="run"]');
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain("def-7f3a");

    // Trigger missing-definition relink & remove buttons inside S16 popover
    const relinkBtn = popover!.querySelector('[data-checklist-ctl="relink-def-7f3a"]') as HTMLButtonElement;
    const removeBtn = popover!.querySelector('[data-checklist-ctl="remove-def-7f3a"]') as HTMLButtonElement;
    act(() => {
      relinkBtn.click();
      removeBtn.click();
    });
    expect(onRelink).toHaveBeenCalledWith(missing);
    expect(onRemove).toHaveBeenCalledWith(missing);
  });

  it("renders advisory-only state without disabling run button (SC-15 S6b)", () => {
    const onExecute = vi.fn();
    act(() => {
      root.render(
        createElement(PrecheckChecklist, {
          input: { precheck: { tipover: makeUnstableTipover() } },
          gateOperation: "run",
          onExecuteOperation: onExecute,
        }),
      );
    });

    expect(container.querySelector('[data-checklist-advisory-only="1"]')?.textContent).toBe(
      CHECKLIST_ADVISORY_ONLY_MESSAGE_KO,
    );
    const runBtn = container.querySelector('[data-checklist-ctl="gate-run"]') as HTMLButtonElement;
    expect(runBtn.getAttribute("aria-disabled")).toBeNull();

    act(() => {
      runBtn.click();
    });
    expect(onExecute).toHaveBeenCalledWith("run");
  });

  it("renders empty checklist message when zero issues exist (SC-15 S6c)", () => {
    act(() => {
      root.render(
        createElement(PrecheckChecklist, {
          input: { project: makeCleanProject() },
        }),
      );
    });

    const empty = container.querySelector('[data-checklist-empty="1"]');
    expect(empty?.textContent).toContain(CHECKLIST_EMPTY_MESSAGE_KO);
  });

  it("renders PrecheckGateControl standalone for export_halo blocked by missing definition (SC-15 S16c)", () => {
    const report = buildPrecheckChecklist({
      missingDefinitions: [{ kind: "part", id: "def-7f3a", instances: ["p1"] }],
    });
    const onAttempt = vi.fn();
    act(() => {
      root.render(
        createElement(PrecheckGateControl, {
          gate: report.gates.export_halo,
          popoverOpen: true,
          onAttempt,
        }),
      );
    });
    const btn = container.querySelector('[data-checklist-ctl="gate-export_halo"]') as HTMLButtonElement;
    expect(btn.textContent).toBe("내보내기");
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(container.querySelector('[data-checklist-popover="export_halo"]')?.textContent).toContain(
      "def-7f3a",
    );
  });
});
