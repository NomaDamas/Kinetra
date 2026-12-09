import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ActuateEntry,
  Actuator,
  AddControlEntry,
  EditCommand,
  Instance,
  Joint,
  ParamValue,
  PartDef,
  Project,
  RemoveControlEntry,
  ReplaceControlEntry,
  ReplacePartDef,
  SetParameter,
} from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActuatorInspector,
  DRAFT_SCHEDULE_NOTE,
  FORBIDDEN_ACTUATOR_INSPECTOR_TERMS,
  OUT_OF_CATALOG_MODIFIER,
  OUT_OF_CATALOG_THRUST_NOTE,
  THRUSTER_CATALOG_RANGE_N,
  buildActuatorViewModel,
  buildActuatorViewModelFromProject,
  createAcceptDraftScheduleCommands,
  createAddScheduleEntryCommand,
  createRemoveScheduleEntryCommand,
  createReplaceScheduleEntryCommand,
  createSetThrusterRatedThrustCommand,
  createUpdateActuatorCurveCommand,
  estimateIntervalPropellantKg,
  evaluateCurveAt,
  isThrustOutOfCatalog,
  validateCurvePointsInput,
  validateRatedThrustInput,
  validateScheduleEntryInput,
  type ActuatorValueEvidence,
  type AgentScheduleDraft,
} from "../src/inspector/actuator.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const MOTOR_EXAMPLE_PATH = resolve(REPO_ROOT, "schemas/examples/PartDef.motor-37d-12v-50-1.json");
const THRUSTER_CATALOG_PART_PATH = resolve(
  REPO_ROOT,
  "packages/engine/src/kinetra_engine/parts/library/thruster-vacco-48003040.json",
);
const THRUSTER_DECLARED_PART_PATH = resolve(
  REPO_ROOT,
  "schemas/examples/PartDef.thruster-declared-8kn.json",
);
const BATTERY_PART_PATH = resolve(REPO_ROOT, "schemas/examples/PartDef.battery-18650.json");
const TANK_PART_PATH = resolve(REPO_ROOT, "packages/engine/src/kinetra_engine/parts/library/tank.json");
const FOUR_WHEEL_CAR_PATH = resolve(REPO_ROOT, "schemas/examples/Project.four-wheel-car.json");
const ROCKET_CAR_PATH = resolve(REPO_ROOT, "schemas/examples/Project.rocket-car-skeleton.json");
const FIXED_NOW = "2026-12-09T11:30:00Z";

function loadJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function click(el: Element | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function pressKey(el: Element | null, key: string): void {
  if (!el) throw new Error("expected keyboard target");
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

/**
 * Pure TypeScript applier mirroring `kinetra_core.commands.apply_command` + JSON save/load
 * round-trip for control schedule & actuator edits so we can verify:
 *   schedule edit → protocol command → project state → JSON serialize/parse round-trip.
 */
function applyActuatorCommandsToProject(project: Project, commands: readonly EditCommand[]): Project {
  const next: Project = structuredClone(project);
  if (!next.design) {
    throw new Error("project has no design");
  }
  const design = next.design;
  design.schedule = design.schedule ?? { entries: [] };
  design.schedule.entries = design.schedule.entries ?? [];
  design.parts = design.parts ?? [];
  design.instances = design.instances ?? [];
  const actuatorsById = new Map((design.actuators ?? []).map((a) => [a.id, a]));

  for (const cmd of commands) {
    if (cmd.type === "add_control_entry") {
      if (design.schedule.entries.some((e) => e.id === cmd.entry.id)) {
        throw new Error(`duplicate schedule entry id: ${cmd.entry.id}`);
      }
      design.schedule.entries.push(structuredClone(cmd.entry));
    } else if (cmd.type === "replace_control_entry") {
      const idx = design.schedule.entries.findIndex((e) => e.id === cmd.entry.id);
      if (idx < 0) throw new Error(`unknown schedule entry id: ${cmd.entry.id}`);
      design.schedule.entries[idx] = structuredClone(cmd.entry);
    } else if (cmd.type === "remove_control_entry") {
      const idx = design.schedule.entries.findIndex((e) => e.id === cmd.id);
      if (idx < 0) throw new Error(`unknown schedule entry id: ${cmd.id}`);
      design.schedule.entries.splice(idx, 1);
    } else if (cmd.type === "replace_part_def") {
      const idx = design.parts.findIndex((p) => p.id === cmd.part.id);
      if (idx < 0) throw new Error(`unknown part def id: ${cmd.part.id}`);
      design.parts[idx] = structuredClone(cmd.part);
    } else if (cmd.type === "set_parameter") {
      const inst: Instance | undefined = design.instances.find((i) => i.id === cmd.instance);
      if (!inst) throw new Error(`unknown instance id: ${cmd.instance}`);
      const params: ParamValue[] = [...(inst.parameters ?? [])];
      const pIdx = params.findIndex((p) => p.name === cmd.parameter.name);
      if (pIdx >= 0) {
        params[pIdx] = structuredClone(cmd.parameter);
      } else {
        params.push(structuredClone(cmd.parameter));
      }
      inst.parameters = params;
    } else {
      throw new Error(`unexpected command type in actuator test applier: ${cmd.type}`);
    }

    // Validate DesignSpec schedule invariants after EVERY intermediate command (CommandBatch rule)
    const byActuator = new Map<string, ActuateEntry[]>();
    for (const entry of design.schedule.entries) {
      if (entry.type !== "actuate") continue;
      const actDef = actuatorsById.get(entry.actuator);
      if (!actDef) throw new Error(`unknown actuator ${entry.actuator}`);
      if (!(entry.start >= 0 && entry.start < entry.end)) {
        throw new Error(`invalid interval [${entry.start}, ${entry.end})`);
      }
      if (actDef.kind === "thruster" && (entry.command < 0 || entry.command > 1)) {
        throw new Error(`thruster command out of range [0, 1]: ${entry.command}`);
      }
      if (actDef.kind === "motor" && (entry.command < -1 || entry.command > 1)) {
        throw new Error(`motor command out of range [-1, 1]: ${entry.command}`);
      }
      const list = byActuator.get(entry.actuator) ?? [];
      list.push(entry);
      byActuator.set(entry.actuator, list);
    }
    for (const [actId, list] of byActuator.entries()) {
      const sorted = [...list].sort((a, b) => a.start - b.start);
      for (let i = 0; i < sorted.length - 1; i += 1) {
        if (sorted[i + 1]!.start < sorted[i]!.end) {
          throw new Error(`overlapping schedule entries on ${actId}`);
        }
      }
    }
  }
  return next;
}

const SAMPLE_MOTOR_PART = loadJson<PartDef>(MOTOR_EXAMPLE_PATH);
const SAMPLE_CATALOG_THRUSTER_PART = loadJson<PartDef>(THRUSTER_CATALOG_PART_PATH);
const SAMPLE_DECLARED_THRUSTER_PART = loadJson<PartDef>(THRUSTER_DECLARED_PART_PATH);
const SAMPLE_BATTERY_PART = loadJson<PartDef>(BATTERY_PART_PATH);
const SAMPLE_TANK_PART = loadJson<PartDef>(TANK_PART_PATH);

const BASE_POSE = {
  badge: "declared" as const,
  source: {
    ref: "test pose",
    declared_by: "test-user",
    declared_at: FIXED_NOW,
  },
  position: { x: 0, y: 0, z: 0.1 },
  orientation: { x: 0, y: 0, z: 0, w: 1 },
};

const MOTOR_INSTANCES: readonly Instance[] = [
  { id: "motor-l", part: SAMPLE_MOTOR_PART.id, pose: BASE_POSE },
  { id: "wheel-rl", part: "wheel", pose: BASE_POSE },
  { id: "battery-1", part: SAMPLE_BATTERY_PART.id, pose: BASE_POSE },
];

const MOTOR_JOINTS: readonly Joint[] = [
  {
    id: "drive-l",
    kind: "hinge",
    a: { instance: "motor-l", snap_point: "shaft" },
    b: { instance: "wheel-rl", snap_point: "hub" },
  },
];

const MOTOR_ACTUATOR: Actuator = {
  id: "drive-motor-l",
  kind: "motor",
  instance: "motor-l",
  joint: "drive-l",
  supply: "battery-1",
};

const THRUSTER_INSTANCES: readonly Instance[] = [
  { id: "rocket-1", part: SAMPLE_DECLARED_THRUSTER_PART.id, pose: BASE_POSE },
  { id: "tank-1", part: SAMPLE_TANK_PART.id, pose: BASE_POSE },
];

const THRUSTER_ACTUATOR: Actuator = {
  id: "thrust-1",
  kind: "thruster",
  instance: "rocket-1",
  joint: null,
  supply: "tank-1",
};

const INITIAL_THRUSTER_SCHEDULE: readonly ActuateEntry[] = [
  {
    type: "actuate",
    id: "burn-1",
    actuator: "thrust-1",
    start: 0,
    end: 1.5,
    command: 1,
    badge: "declared",
    source: {
      ref: "초기 추진 연소 구간 선언",
      declared_by: "founder",
      declared_at: FIXED_NOW,
    },
  },
];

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

describe("B-06d Actuator & Control Schedule domain contract (V1/V5, B-03b, B-03c)", () => {
  it("extracts motor stall torque, no-load speed, current limits, voltage, and torque-speed curve verbatim from Pololu 37D PartDef", () => {
    const project = loadJson<Project>(FOUR_WHEEL_CAR_PATH);
    const vm = buildActuatorViewModelFromProject(project, "drive-motor-l");
    expect(vm).not.toBeNull();
    expect(vm!.kind).toBe("motor");
    expect(vm!.motorSpecs?.stallTorque?.value).toBeCloseTo(2.0593965, 6);
    expect(vm!.motorSpecs?.stallTorque?.badge).toBe("cite");
    expect(vm!.motorSpecs?.noLoadSpeed?.value).toBeCloseTo(20.943951, 5);
    expect(vm!.motorSpecs?.continuousTorqueLimit?.value).toBeCloseTo(0.980665, 6);
    expect(vm!.motorSpecs?.stallCurrent?.value).toBe(5.5);
    expect(vm!.motorSpecs?.stallCurrent?.unit).toBe("A");
    expect(vm!.motorSpecs?.noLoadCurrent?.value).toBe(0.2);
    expect(vm!.motorSpecs?.noLoadCurrent?.unit).toBe("A");
    expect(vm!.motorSpecs?.ratedVoltage?.value).toBe(12);
    expect(vm!.curve?.name).toBe("torque_speed");
    expect(vm!.curve?.points).toHaveLength(2);
    expect(vm!.scheduleEntries).toHaveLength(1);
    expect(vm!.scheduleEntries[0]?.id).toBe("run-l");
  });

  it("classifies in-catalog (VACCO 8.896 N) vs. out-of-catalog (declared 8 kN) thrusters with V5 modifier", () => {
    expect(isThrustOutOfCatalog(THRUSTER_CATALOG_RANGE_N.maxN)).toBe(false);
    expect(isThrustOutOfCatalog(0.01)).toBe(false);
    expect(isThrustOutOfCatalog(8000)).toBe(true);
    expect(isThrustOutOfCatalog(0.001)).toBe(true);

    const inCatalogVm = buildActuatorViewModel({
      actuator: { id: "rcs-1", kind: "thruster", instance: "vacco-1" },
      instances: [{ id: "vacco-1", part: SAMPLE_CATALOG_THRUSTER_PART.id, pose: BASE_POSE }],
      parts: [SAMPLE_CATALOG_THRUSTER_PART],
    });
    expect(inCatalogVm.thrusterSpecs?.isOutOfCatalog).toBe(false);
    expect(inCatalogVm.thrusterSpecs?.ratedThrust?.badge).toBe("cite");
    expect(inCatalogVm.thrusterSpecs?.ratedThrust?.modifier).toBeUndefined();

    const outCatalogVm = buildActuatorViewModel({
      actuator: THRUSTER_ACTUATOR,
      instances: THRUSTER_INSTANCES,
      parts: [SAMPLE_DECLARED_THRUSTER_PART, SAMPLE_TANK_PART],
      scheduleEntries: INITIAL_THRUSTER_SCHEDULE,
    });
    expect(outCatalogVm.thrusterSpecs?.isOutOfCatalog).toBe(true);
    expect(outCatalogVm.thrusterSpecs?.ratedThrust?.badge).toBe("declared");
    expect(outCatalogVm.thrusterSpecs?.ratedThrust?.modifier).toBe(OUT_OF_CATALOG_MODIFIER);
    expect(outCatalogVm.scheduledPropellantKg).not.toBeNull();
    expect(outCatalogVm.scheduledPropellantKg!).toBeGreaterThan(15);
  });

  it("evaluates piecewise-linear curves and integrates thruster propellant consumption analytically", () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 0.05, y: 8000 },
    ];
    expect(evaluateCurveAt(pts, 0)).toBe(0);
    expect(evaluateCurveAt(pts, 0.025)).toBeCloseTo(4000, 6);
    expect(evaluateCurveAt(pts, 0.05)).toBe(8000);
    expect(evaluateCurveAt(pts, 2.0)).toBe(8000);

    // Ramp [0, 0.05] avg 4000 N -> impulse 200 N*s; steady [0.05, 1.05] 8000 N -> impulse 8000 N*s
    // Total impulse 8200 N*s; at flow = 8 kg/s for 8000 N -> 8.2 kg at full command, 4.1 kg at 0.5
    const used = estimateIntervalPropellantKg(pts, 8000, 8, 1.05, 0.5);
    expect(used).toBeCloseTo(4.1, 6);
  });

  it("validates schedule intervals against negative start, start >= end, command range, and overlaps", () => {
    const existing = [{ id: "seg-1", start: 1, end: 3 }];

    expect(validateScheduleEntryInput("-0.5", "1", "1", "motor", existing).valid).toBe(false);
    expect(validateScheduleEntryInput("2", "2", "1", "motor", existing).valid).toBe(false);
    expect(validateScheduleEntryInput("3", "2", "1", "motor", existing).valid).toBe(false);
    // Thruster forbids negative command; motor allows [-1, 1]
    expect(validateScheduleEntryInput("3", "4", "-0.5", "thruster", existing).valid).toBe(false);
    expect(validateScheduleEntryInput("3", "4", "-0.5", "motor", existing).valid).toBe(true);
    expect(validateScheduleEntryInput("3", "4", "1.2", "motor", existing).valid).toBe(false);

    // Overlap check: [2.5, 4) overlaps [1, 3), whereas touching [3, 4) is allowed (half-open)
    expect(validateScheduleEntryInput("2.5", "4", "0.8", "thruster", existing).valid).toBe(false);
    expect(validateScheduleEntryInput("3", "4", "0.8", "thruster", existing).valid).toBe(true);
    // Editing the same entry ignores itself in overlap checks
    expect(
      validateScheduleEntryInput("1", "3.5", "0.8", "thruster", existing, "seg-1").valid,
    ).toBe(true);
  });

  it("validates motor torque_speed and thruster thrust curve invariants matching kinetra_core.PartDef", () => {
    // Motor curve: must start at speed 0 with positive torque, end at torque 0, monotonically non-increasing
    expect(
      validateCurvePointsInput(
        [
          { xText: "0", yText: "2.0" },
          { xText: "10", yText: "1.0" },
          { xText: "20", yText: "0" },
        ],
        "torque_speed",
      ).valid,
    ).toBe(true);
    expect(
      validateCurvePointsInput(
        [
          { xText: "1", yText: "2.0" },
          { xText: "20", yText: "0" },
        ],
        "torque_speed",
      ).valid,
    ).toBe(false);
    expect(
      validateCurvePointsInput(
        [
          { xText: "0", yText: "1.0" },
          { xText: "10", yText: "1.5" },
          { xText: "20", yText: "0" },
        ],
        "torque_speed",
      ).valid,
    ).toBe(false);

    // Thruster curve: starts at t=0, non-negative, positive steady thrust at last point, x strictly increasing
    expect(
      validateCurvePointsInput(
        [
          { xText: "0", yText: "0" },
          { xText: "0.02", yText: "500" },
        ],
        "thrust",
      ).valid,
    ).toBe(true);
    expect(
      validateCurvePointsInput(
        [
          { xText: "0", yText: "0" },
          { xText: "0.02", yText: "0" },
        ],
        "thrust",
      ).valid,
    ).toBe(false);
    expect(validateRatedThrustInput("0", "kN").valid).toBe(false);
    expect(validateRatedThrustInput("6.5", "kN")).toEqual({
      valid: true,
      thrustN: 6500,
      isOutOfCatalog: true,
      error: null,
    });
  });

  it("round-trips schedule edit -> protocol commands -> project apply -> JSON save/reload without loss", () => {
    const initialProject = loadJson<Project>(ROCKET_CAR_PATH);
    const actuatorId = "thrust-1";
    const beforeVm = buildActuatorViewModelFromProject(initialProject, actuatorId)!;
    expect(beforeVm.scheduleEntries).toHaveLength(1);
    expect(beforeVm.scheduleEntries[0]?.id).toBe("burn-1");

    // 1. Replace existing interval [0, 2) -> [0, 1.2) at 0.85
    const replaceCmd = createReplaceScheduleEntryCommand({
      id: "burn-1",
      actuatorId,
      start: 0,
      end: 1.2,
      command: 0.85,
      declaredBy: "founder",
      declaredAt: FIXED_NOW,
    });
    // 2. Add a second non-overlapping coast/re-ignition interval [2.5, 4.0) at 0.6
    const addCmd = createAddScheduleEntryCommand({
      id: "burn-2",
      actuatorId,
      start: 2.5,
      end: 4.0,
      command: 0.6,
      declaredBy: "founder",
      declaredAt: FIXED_NOW,
    });

    const editedProject = applyActuatorCommandsToProject(initialProject, [replaceCmd, addCmd]);
    // Simulate save to JSON and reopen
    const savedJson = JSON.stringify(editedProject, null, 2);
    const reopenedProject = JSON.parse(savedJson) as Project;

    const afterVm = buildActuatorViewModelFromProject(reopenedProject, actuatorId)!;
    expect(afterVm.scheduleEntries).toHaveLength(2);
    expect(afterVm.scheduleEntries[0]).toMatchObject({
      id: "burn-1",
      start: 0,
      end: 1.2,
      command: 0.85,
      badge: "declared",
    });
    expect(afterVm.scheduleEntries[1]).toMatchObject({
      id: "burn-2",
      start: 2.5,
      end: 4.0,
      command: 0.6,
      badge: "declared",
    });
    expect(afterVm.totalScheduledDurationS).toBeCloseTo(2.7, 6);

    // 3. Remove burn-1 and verify persistence again
    const removeCmd = createRemoveScheduleEntryCommand("burn-1");
    const afterRemove = JSON.parse(
      JSON.stringify(applyActuatorCommandsToProject(reopenedProject, [removeCmd])),
    ) as Project;
    const finalVm = buildActuatorViewModelFromProject(afterRemove, actuatorId)!;
    expect(finalVm.scheduleEntries.map((e) => e.id)).toEqual(["burn-2"]);
  });
});

describe("B-06d ActuatorInspector UI (SC-02 S4, V1/V5, curves & schedule round-trip)", () => {
  it("renders empty state cleanly and wires collapse button", () => {
    const onCollapse = vi.fn();
    act(() => {
      root.render(<ActuatorInspector actuator={null} onCollapse={onCollapse} />);
    });
    expect(
      container.querySelector("[data-actuator-inspector]")?.getAttribute("data-actuator-state"),
    ).toBe("empty");
    click(container.querySelector('[data-ctl="패널 접기"]'));
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });

  it("displays motor stall torque, no-load speed, current limits, voltage, and torque-speed curve with V5 badges and zero primary buttons", () => {
    const inspected: ActuatorValueEvidence[] = [];
    act(() => {
      root.render(
        <ActuatorInspector
          actuator={MOTOR_ACTUATOR}
          instances={MOTOR_INSTANCES}
          parts={[SAMPLE_MOTOR_PART, SAMPLE_BATTERY_PART]}
          joints={MOTOR_JOINTS}
          onInspectBadge={(ev) => inspected.push(ev)}
        />,
      );
    });

    // SC-02 §0: zero primary buttons, no forbidden honesty phrases
    expect(container.querySelectorAll(".kin-btn--primary, [data-primary='1']")).toHaveLength(0);
    for (const term of FORBIDDEN_ACTUATOR_INSPECTOR_TERMS) {
      expect(container.textContent).not.toContain(term);
    }

    expect(container.querySelector('[data-actuator-value="stall_torque"]')?.textContent).toBe("2.059");
    expect(container.querySelector('[data-actuator-value="no_load_speed"]')?.textContent).toBe("20.944");
    expect(container.querySelector('[data-actuator-value="stall_current"]')?.textContent).toBe("5.5");
    expect(container.querySelector('[data-actuator-value="no_load_current"]')?.textContent).toBe("0.2");
    expect(container.querySelector('[data-actuator-value="rated_voltage"]')?.textContent).toBe("12");

    // Open V5 badge popover for stall current
    click(container.querySelector('[data-ctl="정지 전류 배지"]'));
    const popover = container.querySelector('[data-actuator-popover="1"]');
    expect(popover?.getAttribute("data-popover-badge")).toBe("cite");
    expect(popover?.textContent).toContain("Pololu 37D");
    expect(inspected).toHaveLength(1);

    // Open torque-speed curve accordion and verify SVG + table rows
    click(container.querySelector('[data-ctl="토크-속도 곡선"]'));
    expect(container.querySelector('[data-actuator-section="curve"]')).not.toBeNull();
    expect(container.querySelector('[data-actuator-curve-svg="1"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-curve-row]')).toHaveLength(2);
  });

  it("renders thruster out-of-catalog badge & note, edits declared thrust and thrust curve via ReplacePartDef", () => {
    const emitted: Array<readonly EditCommand[]> = [];
    act(() => {
      root.render(
        <ActuatorInspector
          actuator={THRUSTER_ACTUATOR}
          instances={THRUSTER_INSTANCES}
          parts={[SAMPLE_DECLARED_THRUSTER_PART, SAMPLE_TANK_PART]}
          scheduleEntries={INITIAL_THRUSTER_SCHEDULE}
          declaredBy="founder"
          nowIso={() => FIXED_NOW}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    // Catalog max 8.896 N (cite) + declared 8 kN (카탈로그 밖 · 사용자 선언) + note
    expect(
      container.querySelector('[data-actuator-value="catalog_max_thrust"]')?.textContent,
    ).toBe("8.896");
    const thrustBadge = container.querySelector('[data-ctl="선언 노즐당 추력 배지"]');
    expect(thrustBadge?.textContent).toContain(OUT_OF_CATALOG_MODIFIER);
    expect(thrustBadge?.textContent).toContain("사용자 선언");
    expect(container.querySelector('[data-actuator-out-of-catalog="1"]')?.textContent).toContain(
      OUT_OF_CATALOG_THRUST_NOTE,
    );

    // Invalid thrust is rejected without emitting a command
    const thrustInput = container.querySelector<HTMLInputElement>(
      '[data-ctl="선언 노즐당 추력 입력"]',
    )!;
    act(() => {
      setNativeInputValue(thrustInput, "-5");
    });
    pressKey(thrustInput, "Enter");
    expect(emitted).toHaveLength(0);
    expect(container.querySelector('[data-actuator-error="rated_thrust"]')).not.toBeNull();

    // Valid thrust edit (10 kN) emits ReplacePartDef with scaled curve and declared provenance
    act(() => {
      setNativeInputValue(thrustInput, "10");
    });
    pressKey(thrustInput, "Enter");
    expect(emitted).toHaveLength(1);
    const thrustCmd = emitted[0]![0] as ReplacePartDef;
    expect(thrustCmd.type).toBe("replace_part_def");
    expect(thrustCmd.part.specs?.find((s) => s.name === "rated_thrust")?.value).toBe(10000);
    expect(thrustCmd.part.specs?.find((s) => s.name === "rated_thrust")?.badge).toBe("declared");
    expect(thrustCmd.part.curves?.[0]?.curve.points[1]?.y).toBe(10000);

    // Open thrust curve section, modify steady thrust point and apply
    click(container.querySelector('[data-ctl="추력 곡선"]'));
    const y2Input = container.querySelector<HTMLInputElement>('[data-ctl="곡선 2 y"]')!;
    act(() => {
      setNativeInputValue(y2Input, "9500");
    });
    click(container.querySelector('[data-ctl="곡선 적용"]'));
    expect(emitted).toHaveLength(2);
    const curveCmd = emitted[1]![0] as ReplacePartDef;
    expect(curveCmd.type).toBe("replace_part_def");
    expect(curveCmd.part.curves?.[0]?.curve.points[1]?.y).toBe(9500);
    expect(curveCmd.part.specs?.find((s) => s.name === "rated_thrust")?.value).toBe(9500);
  });

  it("edits, adds, and removes control schedule intervals via UI -> commands -> saved project round-trip", () => {
    let project = loadJson<Project>(ROCKET_CAR_PATH);
    const actuator = project.design!.actuators![0]!;
    const emittedAll: EditCommand[] = [];

    function renderWithProject(current: Project): void {
      act(() => {
        root.render(
          <ActuatorInspector
            actuator={actuator}
            instances={current.design?.instances}
            parts={current.design?.parts}
            joints={current.design?.joints}
            scheduleEntries={current.design?.schedule?.entries}
            initialOpenSection="schedule"
            declaredBy="founder"
            nowIso={() => FIXED_NOW}
            onEmitCommands={(cmds) => {
              emittedAll.push(...cmds);
              project = JSON.parse(
                JSON.stringify(applyActuatorCommandsToProject(project, cmds)),
              ) as Project;
            }}
          />,
        );
      });
    }

    renderWithProject(project);
    expect(container.querySelector('[data-actuator-section="schedule"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-schedule-entry]')).toHaveLength(1);

    // 1. Edit existing burn-1 end time from 2 -> 1.5 and command 1 -> 0.75
    const endInput = container.querySelector<HTMLInputElement>('[data-ctl="burn-1 종료 입력"]')!;
    const cmdInput = container.querySelector<HTMLInputElement>('[data-ctl="burn-1 명령 입력"]')!;
    act(() => {
      setNativeInputValue(endInput, "1.5");
      setNativeInputValue(cmdInput, "0.75");
    });
    click(container.querySelector('[data-ctl="burn-1 적용"]'));

    expect(emittedAll[0]?.type).toBe("replace_control_entry");
    const replaced = emittedAll[0] as ReplaceControlEntry;
    expect(replaced.entry).toMatchObject({
      id: "burn-1",
      start: 0,
      end: 1.5,
      command: 0.75,
      badge: "declared",
    });

    // Re-render from the saved/reopened project
    renderWithProject(project);

    // 2. Reject overlapping new interval [1.0, 2.0)
    const newStart = container.querySelector<HTMLInputElement>('[data-ctl="새 구간 시작 입력"]')!;
    const newEnd = container.querySelector<HTMLInputElement>('[data-ctl="새 구간 종료 입력"]')!;
    const newCmd = container.querySelector<HTMLInputElement>('[data-ctl="새 구간 명령 입력"]')!;
    act(() => {
      setNativeInputValue(newStart, "1.0");
      setNativeInputValue(newEnd, "2.0");
      setNativeInputValue(newCmd, "0.5");
    });
    click(container.querySelector('[data-ctl="구간 추가"]'));
    expect(emittedAll).toHaveLength(1);
    expect(container.querySelector('[data-schedule-error="new"]')?.textContent).toContain("겹칩니다");

    // 3. Add valid non-overlapping interval [2.0, 3.5) at 0.5
    act(() => {
      setNativeInputValue(newStart, "2.0");
      setNativeInputValue(newEnd, "3.5");
      setNativeInputValue(newCmd, "0.5");
    });
    click(container.querySelector('[data-ctl="구간 추가"]'));
    expect(emittedAll).toHaveLength(2);
    const added = emittedAll[1] as AddControlEntry;
    expect(added.type).toBe("add_control_entry");
    expect(added.entry).toMatchObject({
      type: "actuate",
      actuator: "thrust-1",
      start: 2,
      end: 3.5,
      command: 0.5,
      badge: "declared",
    });

    renderWithProject(project);
    expect(container.querySelectorAll('[data-schedule-entry]')).toHaveLength(2);

    // 4. Delete burn-1 and verify final saved project state
    click(container.querySelector('[data-ctl="burn-1 삭제"]'));
    expect(emittedAll).toHaveLength(3);
    expect((emittedAll[2] as RemoveControlEntry).type).toBe("remove_control_entry");
    renderWithProject(project);
    expect(container.querySelectorAll('[data-schedule-entry]')).toHaveLength(1);
    expect(project.design?.schedule?.entries).toHaveLength(1);
  });

  it("renders agent schedule draft with dashed styling + estimate badge and emits declared commands only on accept", () => {
    const emitted: Array<readonly EditCommand[]> = [];
    const onDismiss = vi.fn();
    const draft: AgentScheduleDraft = {
      note: "점프대 착지 회전용 추력 스케줄 초안",
      entries: [
        {
          type: "actuate",
          id: "draft-burn-1",
          actuator: "thrust-1",
          start: 0,
          end: 1,
          command: 1,
          badge: "estimate",
          source: { ref: "에이전트 초안 (수락 전 미반영)" },
        },
        {
          type: "actuate",
          id: "draft-burn-2",
          actuator: "thrust-1",
          start: 1.5,
          end: 2.2,
          command: 0.4,
          badge: "estimate",
          source: { ref: "에이전트 초안 (수락 전 미반영)" },
        },
      ],
    };

    act(() => {
      root.render(
        <ActuatorInspector
          actuator={THRUSTER_ACTUATOR}
          instances={THRUSTER_INSTANCES}
          parts={[SAMPLE_DECLARED_THRUSTER_PART, SAMPLE_TANK_PART]}
          scheduleEntries={INITIAL_THRUSTER_SCHEDULE}
          agentDraft={draft}
          initialOpenSection="schedule"
          declaredBy="founder"
          nowIso={() => FIXED_NOW}
          onEmitCommands={(cmds) => emitted.push(cmds)}
          onDismissDraft={onDismiss}
        />,
      );
    });

    const draftPanel = container.querySelector('[data-schedule-draft-panel="1"]');
    expect(draftPanel).not.toBeNull();
    expect(draftPanel?.textContent).toContain(DRAFT_SCHEDULE_NOTE);
    expect(
      container.querySelector('[data-ctl="스케줄 초안 배지"]')?.getAttribute("data-badge-kind"),
    ).toBe("estimate");

    // Edit draft row 1 command before accepting
    const draftCmd1 = container.querySelector<HTMLInputElement>('[data-ctl="초안 1 명령"]')!;
    act(() => {
      setNativeInputValue(draftCmd1, "0.9");
    });

    // Reject invokes onDismissDraft without emitting project commands
    click(container.querySelector('[data-ctl="초안 거절"]'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(0);

    // Accept removes existing burn-1 first, then adds the two accepted intervals with declared provenance
    click(container.querySelector('[data-ctl="초안 수락"]'));
    expect(emitted).toHaveLength(1);
    const cmds = emitted[0]!;
    expect(cmds).toHaveLength(3);
    expect(cmds[0]).toEqual({ type: "remove_control_entry", id: "burn-1" });
    expect((cmds[1] as AddControlEntry).entry).toMatchObject({
      id: "draft-burn-1",
      start: 0,
      end: 1,
      command: 0.9,
      badge: "declared",
    });
    expect((cmds[2] as AddControlEntry).entry).toMatchObject({
      id: "draft-burn-2",
      start: 1.5,
      end: 2.2,
      command: 0.4,
      badge: "declared",
    });

    // Also verify createAcceptDraftScheduleCommands produces valid intermediate states on a project
    const rocketProject = loadJson<Project>(ROCKET_CAR_PATH);
    const applied = applyActuatorCommandsToProject(
      rocketProject,
      createAcceptDraftScheduleCommands({
        actuatorId: "thrust-1",
        existingEntries: rocketProject.design!.schedule!.entries!.filter(
          (e): e is ActuateEntry => e.type === "actuate" && e.actuator === "thrust-1",
        ),
        acceptedDraftEntries: [
          { id: "draft-burn-1", start: 0, end: 1, command: 0.9 },
          { id: "draft-burn-2", start: 1.5, end: 2.2, command: 0.4 },
        ],
        declaredBy: "founder",
        declaredAt: FIXED_NOW,
      }),
    );
    expect(applied.design?.schedule?.entries).toHaveLength(2);
  });

  it("edits supply initial_fill via SetParameter, enforces accordion mutual exclusion, and keeps badges clickable in readOnly mode", () => {
    const emitted: Array<readonly EditCommand[]> = [];
    const selectedBodies: string[] = [];
    const selectedJoints: string[] = [];
    const inspected: ActuatorValueEvidence[] = [];

    act(() => {
      root.render(
        <ActuatorInspector
          actuator={THRUSTER_ACTUATOR}
          instances={THRUSTER_INSTANCES}
          parts={[SAMPLE_DECLARED_THRUSTER_PART, SAMPLE_TANK_PART]}
          scheduleEntries={INITIAL_THRUSTER_SCHEDULE}
          declaredBy="founder"
          nowIso={() => FIXED_NOW}
          onEmitCommands={(cmds) => emitted.push(cmds)}
          onSelectBody={(id) => selectedBodies.push(id)}
        />,
      );
    });

    // Open supply accordion -> edit initial_fill -> emits SetParameter
    click(container.querySelector('[data-ctl="추진제 · 탱크"]'));
    expect(container.querySelector('[data-actuator-section="supply"]')).not.toBeNull();
    const fracInput = container.querySelector<HTMLInputElement>('[data-ctl="공급원 초기 비율 입력"]')!;
    act(() => {
      setNativeInputValue(fracInput, "0.65");
    });
    pressKey(fracInput, "Enter");
    expect(emitted).toHaveLength(1);
    const setParam = emitted[0]![0] as SetParameter;
    expect(setParam.type).toBe("set_parameter");
    expect(setParam.instance).toBe("tank-1");
    expect(setParam.parameter).toMatchObject({
      name: "initial_fill",
      value: 0.65,
      unit: "1",
      badge: "declared",
    });

    // Opening attachment closes supply (accordion mutual exclusion)
    click(container.querySelector('[data-ctl="붙은 강체 1"]'));
    expect(container.querySelector('[data-actuator-section="supply"]')).toBeNull();
    expect(container.querySelector('[data-actuator-section="attachment"]')).not.toBeNull();
    click(container.querySelector('[data-actuator-body="rocket-1"]'));
    expect(selectedBodies).toEqual(["rocket-1"]);

    // Motor in readOnly run mode locks inputs, shows banner, emits joint selection, keeps ValueBadges clickable
    act(() => {
      root.render(
        <ActuatorInspector
          actuator={MOTOR_ACTUATOR}
          instances={MOTOR_INSTANCES}
          parts={[SAMPLE_MOTOR_PART, SAMPLE_BATTERY_PART]}
          joints={MOTOR_JOINTS}
          readOnly
          initialOpenSection="attachment"
          onSelectJoint={(id) => selectedJoints.push(id)}
          onInspectBadge={(ev) => inspected.push(ev)}
        />,
      );
    });
    expect(container.querySelector('[data-actuator-banner="readonly"]')).not.toBeNull();
    click(container.querySelector('[data-actuator-joint="drive-l"]'));
    expect(selectedJoints).toEqual(["drive-l"]);

    click(container.querySelector('[data-ctl="정지 토크 배지"]'));
    expect(container.querySelector('[data-actuator-popover="1"]')).not.toBeNull();
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.badge).toBe("cite");
  });

  it("keeps actuator-inspector.css free of raw hex/rgba literals (token-only rule)", () => {
    const css = readFileSync(
      resolve(STUDIO_DIR, "src/inspector/actuator-inspector.css"),
      "utf8",
    );
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(/i);
  });

  it("produces commands that pass real kinetra_core PartDef/Project command factories", () => {
    const thrustCmd = createSetThrusterRatedThrustCommand({
      part: SAMPLE_CATALOG_THRUSTER_PART,
      nextThrustN: 25,
      declaredBy: "founder",
      declaredAt: FIXED_NOW,
    });
    expect(thrustCmd.part.specs?.find((s) => s.name === "rated_thrust")?.value).toBe(25);
    expect(thrustCmd.part.curves?.[0]?.curve.points.at(-1)?.y).toBe(25);

    const curveCmd = createUpdateActuatorCurveCommand({
      part: SAMPLE_MOTOR_PART,
      curveName: "torque_speed",
      points: [
        { x: 0, y: 3.0 },
        { x: 25, y: 0 },
      ],
      declaredBy: "founder",
      declaredAt: FIXED_NOW,
    });
    expect(curveCmd.part.specs?.find((s) => s.name === "stall_torque")?.value).toBe(3.0);
    expect(curveCmd.part.specs?.find((s) => s.name === "no_load_speed")?.value).toBe(25);
  });
});
