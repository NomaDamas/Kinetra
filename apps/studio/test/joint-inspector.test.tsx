import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Actuator,
  EditCommand,
  Instance,
  Joint,
  PartDef,
  Project,
  ReplaceJoint,
} from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BREAK_THRESHOLD_DISCLAIMER,
  BREAK_THRESHOLD_MODEL_LABEL,
  FORBIDDEN_JOINT_INSPECTOR_TERMS,
  JOINT_AXIS_FRAME_PREFIX,
  JointInspector,
  buildJointViewModel,
  buildJointViewModelFromProject,
  createSetBreakThresholdCommand,
  createSetJointAxisCommand,
  createSetJointKindCommand,
  createSetJointLimitsCommand,
  degToRad,
  radToDeg,
  validateBreakThresholdInputN,
  validateJointAxisInput,
  validateJointLimitsInput,
  type JointValueEvidence,
} from "../src/inspector/joint.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const MOTOR_EXAMPLE_PATH = resolve(REPO_ROOT, "schemas/examples/PartDef.motor-37d-12v-50-1.json");
const PROJECT_EXAMPLE_PATH = resolve(REPO_ROOT, "schemas/examples/Project.four-wheel-car.json");
const FIXED_NOW = "2026-12-09T10:00:00Z";

function loadMotorPartDef(): PartDef {
  return JSON.parse(readFileSync(MOTOR_EXAMPLE_PATH, "utf8")) as PartDef;
}

function loadFourWheelCarProject(): Project {
  return JSON.parse(readFileSync(PROJECT_EXAMPLE_PATH, "utf8")) as Project;
}

function setNativeInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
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

const SAMPLE_INSTANCES: readonly Instance[] = [
  {
    id: "chassis-1",
    part: "chassis",
    pose: {
      badge: "declared",
      source: {
        ref: "test chassis pose",
        declared_by: "test-user",
        declared_at: FIXED_NOW,
      },
      position: { x: 0, y: 0, z: 0.1 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  },
  {
    id: "motor-l",
    part: "motor-37d-12v-50-1",
    pose: {
      badge: "declared",
      source: {
        ref: "test motor pose",
        declared_by: "test-user",
        declared_at: FIXED_NOW,
      },
      position: { x: -0.1, y: 0.1, z: 0.1 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  },
  {
    id: "wheel-rl",
    part: "wheel",
    pose: {
      badge: "declared",
      source: {
        ref: "test wheel pose",
        declared_by: "test-user",
        declared_at: FIXED_NOW,
      },
      position: { x: -0.1, y: 0.14, z: 0.1 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  },
];

const SAMPLE_PARTS: readonly PartDef[] = [
  {
    id: "chassis",
    name: "차체",
    snap_points: [],
    shape: {
      badge: "default",
      source: { ref: "test chassis shape" },
      components: [],
    },
  },
  loadMotorPartDef(),
  {
    id: "wheel",
    name: "바퀴 A",
    snap_points: [],
    shape: {
      badge: "default",
      source: { ref: "test wheel shape" },
      components: [],
    },
  },
];

const SAMPLE_HINGE_JOINT: Joint = {
  id: "drive-l",
  kind: "hinge",
  a: { instance: "motor-l", snap_point: "shaft" },
  b: { instance: "wheel-rl", snap_point: "hub" },
  axis: {
    badge: "declared",
    source: {
      ref: "구동축 y 방향 선언",
      declared_by: "kinetra-test",
      declared_at: FIXED_NOW,
    },
    x: 0,
    y: 1,
    z: 0,
  },
  limits: {
    lower: {
      badge: "default",
      source: { ref: "기본 조향/회전 한계 (-90°)" },
      value: -Math.PI / 2,
      unit: "rad",
    },
    upper: {
      badge: "default",
      source: { ref: "기본 조향/회전 한계 (+90°)" },
      value: Math.PI / 2,
      unit: "rad",
    },
  },
  break_threshold: {
    badge: "cite",
    source: {
      ref: "Beer et al., Mechanics of Materials 7th ed., Sec. 1.2B (M3 steel pin shear, Basis: TYPICAL)",
      locator: "Eq. (1.9)",
    },
    value: 500,
    unit: "N",
  },
};

const SAMPLE_ACTUATORS: readonly Actuator[] = [
  {
    id: "act-drive-l",
    kind: "motor",
    instance: "motor-l",
    joint: "drive-l",
    supply: "battery-1",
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

describe("B-06c JointInspector domain contract & validators", () => {
  it("builds view model from Project.four-wheel-car.json with motor actuator limits & V5 provenance", () => {
    const project = loadFourWheelCarProject();
    const vm = buildJointViewModelFromProject(project, "drive-l");
    expect(vm).not.toBeNull();
    expect(vm!.kind).toBe("hinge");
    expect(vm!.axis.applicable).toBe(true);
    expect(vm!.axis.x).toBe(0);
    expect(vm!.axis.y).toBe(1);
    expect(vm!.axis.z).toBe(0);
    expect(vm!.axis.badge).toBe("declared");
    expect(vm!.limits.enabled).toBe(false);
    expect(vm!.breakThreshold.modelLabel).toBe(BREAK_THRESHOLD_MODEL_LABEL);
    expect(vm!.actuators.length).toBeGreaterThanOrEqual(1);
  });

  it("extracts verbatim Pololu 37D datasheet stall torque & no-load speed with cite badges", () => {
    const vm = buildJointViewModel({
      joint: SAMPLE_HINGE_JOINT,
      instances: SAMPLE_INSTANCES,
      parts: SAMPLE_PARTS,
      actuators: SAMPLE_ACTUATORS,
    });
    expect(vm.actuators).toHaveLength(1);
    const motor = vm.actuators[0]!;
    expect(motor.stallTorque?.badge).toBe("cite");
    expect(motor.stallTorque?.value).toBeCloseTo(2.0593965, 5);
    expect(motor.stallTorque?.unit).toBe("N·m");
    expect(motor.noLoadSpeed?.badge).toBe("cite");
    expect(motor.noLoadSpeed?.value).toBeCloseTo(20.943951, 5);
    expect(motor.noLoadSpeed?.unit).toBe("rad/s");
    expect(motor.continuousTorqueLimit?.badge).toBe("cite");
    expect(motor.continuousTorqueLimit?.value).toBeCloseTo(0.980665, 5);
    expect(motor.ratedVoltage?.value).toBe(12);
    expect(motor.torqueSpeedCurve?.pointCount).toBe(2);
    expect(motor.isCompatibleWithJointKind).toBe(true);
  });

  it("enforces core JointLimits invariants: lower < upper and lower <= 0 <= upper", () => {
    expect(validateJointLimitsInput("-45", "45", "hinge", "deg").valid).toBe(true);
    expect(validateJointLimitsInput("-45", "45", "hinge", "deg").lowerSi).toBeCloseTo(
      degToRad(-45),
      9,
    );
    expect(validateJointLimitsInput("0", "0.25", "slider", "deg").valid).toBe(true);
    expect(validateJointLimitsInput("0", "0.25", "slider", "deg").upperSi).toBeCloseTo(0.25, 9);

    // lower >= upper rejected
    expect(validateJointLimitsInput("30", "10", "hinge", "deg").valid).toBe(false);
    expect(validateJointLimitsInput("0", "0", "hinge", "deg").valid).toBe(false);
    // saved pose (0) outside [lower, upper] rejected
    expect(validateJointLimitsInput("10", "90", "hinge", "deg").valid).toBe(false);
    expect(validateJointLimitsInput("-90", "-10", "hinge", "deg").valid).toBe(false);
    // fixed joint rejected
    expect(validateJointLimitsInput("-1", "1", "fixed", "rad").valid).toBe(false);
  });

  it("validates & normalizes joint axis vectors and rejects zero/NaN vectors", () => {
    const unit = validateJointAxisInput("0", "1", "0");
    expect(unit.valid).toBe(true);
    expect(unit.normalized).toBe(false);

    const nonUnit = validateJointAxisInput("3", "4", "0");
    expect(nonUnit.valid).toBe(true);
    expect(nonUnit.normalized).toBe(true);
    expect(nonUnit.x).toBeCloseTo(0.6, 8);
    expect(nonUnit.y).toBeCloseTo(0.8, 8);
    expect(nonUnit.z).toBe(0);

    expect(validateJointAxisInput("0", "0", "0").valid).toBe(false);
    expect(validateJointAxisInput("abc", "1", "0").valid).toBe(false);
  });

  it("validates positive finite break threshold [N]", () => {
    expect(validateBreakThresholdInputN("1250").valid).toBe(true);
    expect(validateBreakThresholdInputN("1250").valueN).toBe(1250);
    expect(validateBreakThresholdInputN("0").valid).toBe(false);
    expect(validateBreakThresholdInputN("-50").valid).toBe(false);
    expect(validateBreakThresholdInputN("Infinity").valid).toBe(false);
    expect(validateBreakThresholdInputN("").valid).toBe(false);
  });

  it("builds valid ReplaceJoint commands preserving untouched fields & structural invariants", () => {
    const limitsCmd = createSetJointLimitsCommand(
      SAMPLE_HINGE_JOINT,
      degToRad(-60),
      degToRad(60),
      "tester",
      FIXED_NOW,
    );
    expect(limitsCmd.type).toBe("replace_joint");
    expect(limitsCmd.joint.id).toBe("drive-l");
    expect(limitsCmd.joint.limits?.lower.unit).toBe("rad");
    expect(radToDeg(limitsCmd.joint.limits!.lower.value)).toBeCloseTo(-60, 6);
    expect(radToDeg(limitsCmd.joint.limits!.upper.value)).toBeCloseTo(60, 6);
    expect(limitsCmd.joint.limits?.lower.badge).toBe("declared");
    expect(limitsCmd.joint.limits?.lower.source.declared_by).toBe("tester");
    // Break threshold and axis stay untouched
    expect(limitsCmd.joint.break_threshold?.value).toBe(500);
    expect(limitsCmd.joint.axis?.y).toBe(1);

    const breakCmd = createSetBreakThresholdCommand(SAMPLE_HINGE_JOINT, 750, "tester", FIXED_NOW);
    expect(breakCmd.type).toBe("replace_joint");
    expect(breakCmd.joint.break_threshold?.unit).toBe("N");
    expect(breakCmd.joint.break_threshold?.value).toBe(750);
    expect(breakCmd.joint.break_threshold?.badge).toBe("declared");
    expect(breakCmd.joint.break_threshold?.source.ref).toContain(BREAK_THRESHOLD_MODEL_LABEL);

    const axisCmd = createSetJointAxisCommand(
      SAMPLE_HINGE_JOINT,
      { x: 0, y: 0, z: 1 },
      "tester",
      FIXED_NOW,
    );
    expect(axisCmd.joint.axis?.z).toBe(1);
    expect(axisCmd.joint.axis?.badge).toBe("declared");

    // Switching hinge -> fixed clears axis & limits; hinge -> slider clears rad limits
    const fixedCmd = createSetJointKindCommand(SAMPLE_HINGE_JOINT, "fixed");
    expect(fixedCmd.joint.kind).toBe("fixed");
    expect(fixedCmd.joint.axis).toBeNull();
    expect(fixedCmd.joint.limits).toBeNull();
    expect(fixedCmd.joint.break_threshold?.value).toBe(500);

    const sliderCmd = createSetJointKindCommand(SAMPLE_HINGE_JOINT, "slider");
    expect(sliderCmd.joint.kind).toBe("slider");
    expect(sliderCmd.joint.limits).toBeNull();
    expect(sliderCmd.joint.axis?.y).toBe(1);
  });
});

describe("B-06c JointInspector UI (SC-02 S3, V1/V5, command emission)", () => {
  it("renders SC-02 S5 empty state when no joint is selected", () => {
    act(() => {
      root.render(<JointInspector joint={null} />);
    });
    expect(container.querySelector('[data-joint-state="empty"]')).not.toBeNull();
    expect(container.textContent).toContain("선택한 관절이 없습니다");
  });

  it("renders kind, limits summary, break threshold with mandatory '단순화 모델' label, and zero primary buttons", () => {
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          actuators={SAMPLE_ACTUATORS}
          nowIso={() => FIXED_NOW}
        />,
      );
    });

    const panel = container.querySelector('[data-joint-inspector="1"]');
    expect(panel).not.toBeNull();
    expect(container.querySelector('[data-joint-value="limits-summary"]')?.textContent).toBe(
      "-90 ~ 90",
    );
    expect(container.querySelector('[data-joint-unit="limits-summary"]')?.textContent).toBe("°");
    expect(container.querySelector('[data-joint-value="break-summary"]')?.textContent).toBe("500");
    expect(container.querySelector('[data-joint-unit="break-summary"]')?.textContent).toBe("N");
    expect(container.querySelector('[data-joint-simplified-model="1"]')?.textContent).toBe(
      BREAK_THRESHOLD_MODEL_LABEL,
    );
    expect(container.querySelector('[data-joint-break-disclaimer="1"]')?.textContent).toContain(
      BREAK_THRESHOLD_DISCLAIMER,
    );

    // Zero primary buttons & zero forbidden honesty terms
    expect(container.querySelectorAll(".kin-btn--primary")).toHaveLength(0);
    const fullText = container.textContent ?? "";
    for (const forbidden of FORBIDDEN_JOINT_INSPECTOR_TERMS) {
      expect(fullText).not.toContain(forbidden);
    }
  });

  it("emits ReplaceJoint command when travel limits are edited via Enter key (B-06c DoD)", () => {
    const emitted: Array<readonly EditCommand[]> = [];
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          actuators={SAMPLE_ACTUATORS}
          declaredBy="founder"
          nowIso={() => FIXED_NOW}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    // Open limits accordion
    click(container.querySelector('[data-ctl="한계"]'));
    expect(container.querySelector('[data-joint-section="limits"]')).not.toBeNull();
    // Summary row replaced by detail section (SC-02 §0: never repeat the same value twice)
    expect(container.querySelector('[data-joint-field="limits-summary"]')).toBeNull();

    const lowerInput = container.querySelector<HTMLInputElement>('[data-ctl="최소 한계 입력"]')!;
    const upperInput = container.querySelector<HTMLInputElement>('[data-ctl="최대 한계 입력"]')!;
    act(() => {
      setNativeInputValue(lowerInput, "-45");
      setNativeInputValue(upperInput, "60");
    });
    pressKey(upperInput, "Enter");

    expect(emitted).toHaveLength(1);
    const batch = emitted[0]!;
    expect(batch).toHaveLength(1);
    const cmd = batch[0] as ReplaceJoint;
    expect(cmd.type).toBe("replace_joint");
    expect(cmd.joint.id).toBe("drive-l");
    expect(cmd.joint.limits?.lower.unit).toBe("rad");
    expect(cmd.joint.limits?.upper.unit).toBe("rad");
    expect(radToDeg(cmd.joint.limits!.lower.value)).toBeCloseTo(-45, 5);
    expect(radToDeg(cmd.joint.limits!.upper.value)).toBeCloseTo(60, 5);
    expect(cmd.joint.limits?.lower.badge).toBe("declared");
    expect(cmd.joint.limits?.upper.badge).toBe("declared");
    expect(cmd.joint.limits?.lower.source.declared_by).toBe("founder");
    expect(cmd.joint.limits?.lower.source.declared_at).toBe(FIXED_NOW);
  });

  it("rejects invalid limits (saved pose 0 outside bounds) without emitting any command", () => {
    const onEmit = vi.fn();
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          initialOpenSection="limits"
          onEmitCommands={onEmit}
        />,
      );
    });

    const lowerInput = container.querySelector<HTMLInputElement>('[data-ctl="최소 한계 입력"]')!;
    const upperInput = container.querySelector<HTMLInputElement>('[data-ctl="최대 한계 입력"]')!;
    act(() => {
      setNativeInputValue(lowerInput, "15");
      setNativeInputValue(upperInput, "90");
    });
    pressKey(upperInput, "Enter");

    expect(onEmit).not.toHaveBeenCalled();
    expect(container.querySelector('[data-joint-error="limits"]')?.textContent).toContain("0");
    expect(lowerInput.getAttribute("aria-invalid")).toBe("true");
  });

  it("emits ReplaceJoint command when break threshold is updated or cleared, keeping '단순화 모델' visible", () => {
    const emitted: Array<readonly EditCommand[]> = [];
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          declaredBy="founder"
          nowIso={() => FIXED_NOW}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    click(container.querySelector('[data-ctl="파단 임계"]'));
    expect(container.querySelector('[data-joint-section="break_threshold"]')).not.toBeNull();
    expect(container.querySelector('[data-joint-simplified-model="1"]')?.textContent).toBe(
      BREAK_THRESHOLD_MODEL_LABEL,
    );

    const breakInput = container.querySelector<HTMLInputElement>('[data-ctl="파단 임계 입력"]')!;
    act(() => {
      setNativeInputValue(breakInput, "850");
    });
    pressKey(breakInput, "Enter");

    expect(emitted).toHaveLength(1);
    const setCmd = emitted[0]![0] as ReplaceJoint;
    expect(setCmd.type).toBe("replace_joint");
    expect(setCmd.joint.break_threshold?.value).toBe(850);
    expect(setCmd.joint.break_threshold?.unit).toBe("N");
    expect(setCmd.joint.break_threshold?.badge).toBe("declared");

    // Clear break threshold
    click(container.querySelector('[data-ctl="파단 임계 해제"]'));
    expect(emitted).toHaveLength(2);
    const clearCmd = emitted[1]![0] as ReplaceJoint;
    expect(clearCmd.type).toBe("replace_joint");
    expect(clearCmd.joint.break_threshold).toBeNull();
  });

  it("edits joint axis with normalization & displays parent body reference frame label", () => {
    const emitted: Array<readonly EditCommand[]> = [];
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          declaredBy="founder"
          nowIso={() => FIXED_NOW}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    click(container.querySelector('[data-ctl="축"]'));
    expect(container.querySelector('[data-joint-frame="axis"]')?.textContent).toContain(
      JOINT_AXIS_FRAME_PREFIX,
    );

    const xInput = container.querySelector<HTMLInputElement>('[data-ctl="축 x 입력"]')!;
    const yInput = container.querySelector<HTMLInputElement>('[data-ctl="축 y 입력"]')!;
    const zInput = container.querySelector<HTMLInputElement>('[data-ctl="축 z 입력"]')!;
    act(() => {
      setNativeInputValue(xInput, "0");
      setNativeInputValue(yInput, "0");
      setNativeInputValue(zInput, "2");
    });
    pressKey(zInput, "Enter");

    expect(emitted).toHaveLength(1);
    const axisCmd = emitted[0]![0] as ReplaceJoint;
    expect(axisCmd.type).toBe("replace_joint");
    expect(axisCmd.joint.axis?.x).toBeCloseTo(0, 8);
    expect(axisCmd.joint.axis?.y).toBeCloseTo(0, 8);
    expect(axisCmd.joint.axis?.z).toBeCloseTo(1, 8);
    expect(axisCmd.joint.axis?.badge).toBe("declared");
  });

  it("blocks changing a motor-driven joint to fixed, and permits switching an unactuated hinge to slider", () => {
    const emitted: Array<readonly EditCommand[]> = [];
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          actuators={SAMPLE_ACTUATORS}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    const select = container.querySelector<HTMLSelectElement>('[data-ctl="관절 종류 선택"]')!;
    act(() => {
      setNativeInputValue(select, "fixed");
    });
    expect(emitted).toHaveLength(0);
    expect(container.querySelector('[data-joint-error="kind"]')?.textContent).toContain("모터");

    // Re-render without motor actuator and switch to slider
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          actuators={[]}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });
    const select2 = container.querySelector<HTMLSelectElement>('[data-ctl="관절 종류 선택"]')!;
    act(() => {
      setNativeInputValue(select2, "slider");
    });
    expect(emitted).toHaveLength(1);
    const kindCmd = emitted[0]![0] as ReplaceJoint;
    expect(kindCmd.type).toBe("replace_joint");
    expect(kindCmd.joint.kind).toBe("slider");
    expect(kindCmd.joint.limits).toBeNull();
  });

  it("displays bound actuator torque/speed limits and opens V5 evidence popovers even in readOnly run mode", () => {
    const inspected: JointValueEvidence[] = [];
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          actuators={SAMPLE_ACTUATORS}
          readOnly={true}
          onInspectBadge={(ev) => inspected.push(ev)}
        />,
      );
    });

    // Read-only mode locks kind select & shows banner
    expect(container.querySelector('[data-joint-banner="readonly"]')).not.toBeNull();
    expect(
      container.querySelector<HTMLSelectElement>('[data-ctl="관절 종류 선택"]')?.disabled,
    ).toBe(true);

    // Open actuators accordion (progressive disclosure: one section open at a time)
    click(container.querySelector('[data-ctl="액추에이터 1"]'));
    expect(container.querySelector('[data-joint-section="actuators"]')).not.toBeNull();
    expect(
      container.querySelector('[data-joint-value="act-drive-l:stall_torque"]')?.textContent,
    ).toBe("2.059");
    expect(
      container.querySelector('[data-joint-value="act-drive-l:no_load_speed"]')?.textContent,
    ).toBe("20.94");
    expect(
      container.querySelector('[data-joint-value="act-drive-l:continuous_torque_limit"]')
        ?.textContent,
    ).toBe("0.981");

    // Clicking V5 ValueBadge in read-only mode still opens evidence popover
    click(container.querySelector('[data-ctl="act-drive-l 정지 토크 배지"]'));
    const popover = container.querySelector('[data-joint-popover="1"]');
    expect(popover).not.toBeNull();
    expect(popover?.getAttribute("data-popover-badge")).toBe("cite");
    expect(popover?.textContent).toContain("Pololu 37D");
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.badge).toBe("cite");
  });

  it("enforces accordion mutual exclusion and emits onSelectBody from connected bodies section", () => {
    const selectedBodies: string[] = [];
    act(() => {
      root.render(
        <JointInspector
          joint={SAMPLE_HINGE_JOINT}
          instances={SAMPLE_INSTANCES}
          parts={SAMPLE_PARTS}
          actuators={SAMPLE_ACTUATORS}
          onSelectBody={(id) => selectedBodies.push(id)}
        />,
      );
    });

    click(container.querySelector('[data-ctl="축"]'));
    expect(container.querySelector('[data-joint-section="axis"]')).not.toBeNull();

    click(container.querySelector('[data-ctl="연결된 강체 2"]'));
    expect(container.querySelector('[data-joint-section="axis"]')).toBeNull();
    expect(container.querySelector('[data-joint-section="bodies"]')).not.toBeNull();

    click(container.querySelector('[data-joint-body="wheel-rl"]'));
    expect(selectedBodies).toEqual(["wheel-rl"]);
  });

  it("keeps joint-inspector.css free of raw hex/rgba literals (token-only rule)", () => {
    const css = readFileSync(
      resolve(STUDIO_DIR, "src/inspector/joint-inspector.css"),
      "utf8",
    );
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(/i);
  });
});
