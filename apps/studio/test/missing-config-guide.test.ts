import type {
  ActuateEntry,
  Actuator,
  Badge,
  Instance,
  Joint,
  Material,
  PartDef,
  Project,
  Source,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditMissingConfigText,
  buildAgentSuggestionSubmission,
  checkGroundedNumbers,
  CORE_ESSENTIAL_KINDS,
  detectMissingMinConfig,
  FORBIDDEN_MISSING_CONFIG_TERMS,
  MISSING_CONFIG_COMPLETE_MESSAGE_KO,
  MISSING_CONFIG_DISCARDED_NOTICE,
  MISSING_CONFIG_EVIDENCE_LABEL,
  MISSING_CONFIG_EVIDENCE_LEVEL,
  MISSING_CONFIG_EXPLANATION_LABEL,
  MISSING_CONFIG_HONESTY_NOTE,
  MISSING_CONFIG_VERDICT_NOTICE,
  MissingConfigGuideController,
  MissingConfigGuidePanel,
  verifyAgentMissingConfigReply,
  type MissingConfigAction,
} from "../src/agent/missing-config-guide.ts";
import type { GoalDefinition } from "../src/goals/contract.ts";
import { buildPrecheckChecklist } from "../src/precheck/checklist.ts";
import type { TipoverData } from "../src/precheck/contract.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const SRC: Source = { ref: "g09-test-fixture" };
const BADGE: Badge = "declared";

function ax(offset: number) {
  return { offset };
}

function makeMaterial(id = "al6061-t6"): Material {
  return {
    id,
    name: "Aluminum 6061-T6",
    density: { value: 2700, unit: "kg/m^3", badge: "cite", source: SRC },
    elastic_modulus: { value: 68900000000, unit: "Pa", badge: "cite", source: SRC },
    yield_strength: { value: 276000000, unit: "Pa", badge: "cite", source: SRC },
    friction: { value: 0.45, unit: "1", badge: "default", source: SRC },
  };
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
  z: number,
  x = 0,
  y = 0,
  material = "al6061-t6",
): Instance {
  return {
    id,
    part,
    material,
    pose: {
      badge: BADGE,
      source: SRC,
      position: { x, y, z },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  };
}

function makeBaseProject(overrides: {
  parts?: PartDef[];
  instances?: Instance[];
  joints?: Joint[];
  actuators?: Actuator[];
  entries?: ActuateEntry[];
} = {}): Project {
  return {
    world: { planet: "earth" },
    design: {
      materials: [makeMaterial()],
      parts: overrides.parts ?? [
        makeBoxPart("plate", "테두리 판", [0.4, 0.4, 0.04], null),
        makeBoxPart("thruster", "냉가스 추력기", [0.08, 0.08, 0.1], "thruster"),
        makeBoxPart("tank", "추진제 탱크", [0.1, 0.1, 0.1], "tank"),
        makeBoxPart("motor", "기어모터", [0.06, 0.06, 0.08], "motor"),
        makeBoxPart("battery", "배터리 팩", [0.1, 0.06, 0.06], "battery"),
        makeBoxPart("wheel", "바퀴", [0.12, 0.04, 0.12], "wheel"),
      ],
      instances: overrides.instances ?? [],
      joints: overrides.joints ?? [],
      actuators: overrides.actuators ?? [],
      schedule: { entries: overrides.entries ?? [] },
    },
  };
}

function makeCompleteThrusterProject(): Project {
  const plate = makeInstance("plate-1", "plate", 0.02, 0, 0);
  const thruster = makeInstance("thruster-1", "thruster", 0.09, -0.1, 0);
  const tank = makeInstance("tank-1", "tank", 0.09, 0.1, 0);
  const joints: Joint[] = [
    {
      id: "j-thruster",
      kind: "fixed",
      a: { instance: "plate-1", snap_point: "top" },
      b: { instance: "thruster-1", snap_point: "bottom" },
    },
    {
      id: "j-tank",
      kind: "fixed",
      a: { instance: "plate-1", snap_point: "top" },
      b: { instance: "tank-1", snap_point: "bottom" },
    },
  ];
  const actuators: Actuator[] = [
    {
      id: "act-thruster",
      kind: "thruster",
      instance: "thruster-1",
      supply: "tank-1",
    },
  ];
  const entries: ActuateEntry[] = [
    {
      badge: BADGE,
      source: SRC,
      type: "actuate",
      id: "sch-1",
      actuator: "act-thruster",
      start: 0.5,
      end: 2.5,
      command: 1,
    },
  ];
  return makeBaseProject({
    instances: [plate, thruster, tank],
    joints,
    actuators,
    entries,
  });
}

function makeCompleteMotorProject(): Project {
  const plate = makeInstance("plate-1", "plate", 0.02, 0, 0);
  const motor = makeInstance("motor-1", "motor", 0.08, -0.1, 0);
  const battery = makeInstance("bat-1", "battery", 0.07, 0.1, 0);
  const wheel = makeInstance("wheel-1", "wheel", 0.06, -0.25, 0);
  const joints: Joint[] = [
    {
      id: "j-motor",
      kind: "fixed",
      a: { instance: "plate-1", snap_point: "top" },
      b: { instance: "motor-1", snap_point: "bottom" },
    },
    {
      id: "j-bat",
      kind: "fixed",
      a: { instance: "plate-1", snap_point: "top" },
      b: { instance: "bat-1", snap_point: "bottom" },
    },
    {
      id: "j-wheel",
      kind: "hinge",
      a: { instance: "motor-1", snap_point: "top" },
      b: { instance: "wheel-1", snap_point: "bottom" },
    },
  ];
  const actuators: Actuator[] = [
    {
      id: "act-motor",
      kind: "motor",
      instance: "motor-1",
      joint: "j-wheel",
      supply: "bat-1",
    },
  ];
  const entries: ActuateEntry[] = [
    {
      badge: BADGE,
      source: SRC,
      type: "actuate",
      id: "sch-motor",
      actuator: "act-motor",
      start: 0,
      end: 3,
      command: 0.8,
    },
  ];
  return makeBaseProject({
    instances: [plate, motor, battery, wheel],
    joints,
    actuators,
    entries,
  });
}

function makeFloatingTipover(): TipoverData {
  return {
    massKg: 2.4,
    centerOfMassM: { x: 0, y: 0, z: 0.5 },
    comProjectionM: { x: 0, y: 0 },
    comHeightM: 0.5,
    supportKind: "none",
    supportPointCount: 0,
    polygon: [],
    edges: [],
    marginM: null,
    tipoverAngleRad: null,
    tipoverAngleDeg: null,
    stable: false,
    approximations: ["강체 정역학 근사"],
    assumptions: ["평탄 지면 z = 0"],
    badge: "sim",
  };
}

describe("G-09 Missing Minimum Configuration Detection & Honest Guidance (#460)", () => {
  describe("Core 4 essentials parity with X-11 checklist", () => {
    it("flags empty workbench plus all 4 core essentials when design has zero instances", () => {
      const project = makeBaseProject({ instances: [] });
      const report = detectMissingMinConfig({ project });

      expect(report.isVerdict).toBe(false);
      expect(report.autoApply).toBe(false);
      expect(report.hasTimeLimit).toBe(false);
      expect(report.deadlineMs).toBeNull();
      expect(report.evidenceLevel).toBe(MISSING_CONFIG_EVIDENCE_LEVEL);
      expect(report.evidenceLabel).toBe(MISSING_CONFIG_EVIDENCE_LABEL);
      expect(report.explanationLabel).toBe(MISSING_CONFIG_EXPLANATION_LABEL);
      expect(report.honestyNote).toBe(MISSING_CONFIG_HONESTY_NOTE);

      expect(report.items.some((i) => i.kind === "empty_workbench")).toBe(true);
      expect(report.missingCoreKinds).toEqual([...CORE_ESSENTIAL_KINDS]);
      expect(report.evidence.instanceCount).toBe(0);
      expect(report.checklistReport.items.some((i) => i.causeKey === "no_instance")).toBe(true);
    });

    it("detects missing_drive (구동원 없음) matching X-11 no_actuators and unactuated_drive_part", () => {
      const plate = makeInstance("plate-1", "plate", 0.02);
      const thrusterPartOnly = makeInstance("thruster-1", "thruster", 0.09);
      const tank = makeInstance("tank-1", "tank", 0.09, 0.12);
      const project = makeBaseProject({
        instances: [plate, thrusterPartOnly, tank],
        joints: [
          {
            id: "j-1",
            kind: "fixed",
            a: { instance: "plate-1", snap_point: "top" },
            b: { instance: "thruster-1", snap_point: "bottom" },
          },
          {
            id: "j-2",
            kind: "fixed",
            a: { instance: "plate-1", snap_point: "top" },
            b: { instance: "tank-1", snap_point: "bottom" },
          },
        ],
        actuators: [],
      });

      const checklist = buildPrecheckChecklist({ project });
      const report = detectMissingMinConfig({ project, checklistReport: checklist });

      expect(report.missingCoreKinds).toContain("missing_drive");
      const driveItem = report.items.find((i) => i.kind === "missing_drive")!;
      expect(driveItem.title).toBe("구동원 없음");
      expect(driveItem.checklistCauseKeys).toContain("no_actuators");
      expect(driveItem.checklistCauseKeys).toContain("unactuated_drive_part");
      expect(driveItem.affectedInstanceIds).toContain("thruster-1");
      expect(driveItem.actions.some((a) => a.kind === "open_inspector")).toBe(true);
      expect(driveItem.actions.some((a) => a.kind === "open_library")).toBe(true);
      expect(driveItem.actions.some((a) => a.kind === "prompt_agent")).toBe(true);
      expect(driveItem.actions.every((a) => a.autoApply === false)).toBe(true);
    });

    it("detects missing_energy_propellant (에너지원·추진제 없음) for unmetered thruster matching X-11 thruster_no_propellant", () => {
      const base = makeCompleteThrusterProject();
      const unmeteredProject: Project = {
        ...base,
        design: {
          ...base.design,
          actuators: [
            {
              id: "act-thruster",
              kind: "thruster",
              instance: "thruster-1",
              supply: null,
            },
          ],
        },
      };

      const report = detectMissingMinConfig({ project: unmeteredProject });
      expect(report.missingCoreKinds).toEqual(["missing_energy_propellant"]);
      const item = report.items.find((i) => i.kind === "missing_energy_propellant")!;
      expect(item.title).toBe("에너지원·추진제 없음");
      expect(item.checklistCauseKeys).toContain("thruster_no_propellant");
      expect(item.affectedInstanceIds).toContain("thruster-1");
      expect(item.affectedActuatorIds).toContain("act-thruster");
      expect(item.actions.some((a) => a.kind === "open_library" && a.libraryCategory === "thruster")).toBe(true);
      expect(report.evidence.unmeteredThrusterCount).toBe(1);
    });

    it("detects missing_energy_propellant for motor without battery supply", () => {
      const base = makeCompleteMotorProject();
      const noBatteryProject: Project = {
        ...base,
        design: {
          ...base.design,
          actuators: [
            {
              id: "act-motor",
              kind: "motor",
              instance: "motor-1",
              joint: "j-wheel",
              supply: null,
            },
          ],
        },
      };

      const report = detectMissingMinConfig({ project: noBatteryProject });
      expect(report.missingCoreKinds).toEqual(["missing_energy_propellant"]);
      const item = report.items.find((i) => i.kind === "missing_energy_propellant")!;
      expect(item.affectedActuatorIds).toContain("act-motor");
      expect(item.actions.some((a) => a.kind === "open_library" && a.libraryCategory === "power")).toBe(true);
      expect(report.evidence.unmeteredMotorCount).toBe(1);
    });

    it("detects missing_control_schedule (제어 스케줄 없음) when actuators have no schedule entries", () => {
      const base = makeCompleteThrusterProject();
      const unscheduledProject: Project = {
        ...base,
        design: {
          ...base.design,
          schedule: { entries: [] },
        },
      };

      const report = detectMissingMinConfig({ project: unscheduledProject });
      expect(report.missingCoreKinds).toEqual(["missing_control_schedule"]);
      const item = report.items.find((i) => i.kind === "missing_control_schedule")!;
      expect(item.title).toBe("제어 스케줄 없음");
      expect(item.affectedActuatorIds).toContain("act-thruster");
      expect(item.actions.some((a) => a.kind === "open_schedule")).toBe(true);
      expect(item.actions.some((a) => a.kind === "prompt_agent")).toBe(true);
      expect(report.evidence.actuateScheduleCount).toBe(0);
      expect(report.evidence.unscheduledActuatorCount).toBe(1);
    });

    it("detects missing_support (지지 없음) matching X-11 floating_assembly and core tipover supportKind='none'", () => {
      const base = makeCompleteThrusterProject();
      const floatingInstances = (base.design?.instances ?? []).map((inst) => ({
        ...inst,
        pose: {
          ...inst.pose,
          position: { ...inst.pose.position, z: inst.pose.position.z + 0.5 },
        },
      }));
      const floatingProject: Project = {
        ...base,
        design: {
          ...base.design,
          instances: floatingInstances,
        },
      };

      const report = detectMissingMinConfig({
        project: floatingProject,
        checklistInput: {
          project: floatingProject,
          precheck: { tipover: makeFloatingTipover() },
        },
      });

      expect(report.missingCoreKinds).toEqual(["missing_support"]);
      const item = report.items.find((i) => i.kind === "missing_support")!;
      expect(item.title).toBe("지지 없음");
      expect(item.severity).toBe("blocking");
      expect(item.checklistCauseKeys).toContain("floating_assembly");
      expect(item.actions.some((a) => a.kind === "focus_viewport")).toBe(true);
      expect(report.evidence.supportPointCount).toBe(0);
    });

    it("detects missing_joint when parts are disconnected or motor lacks a hinge joint", () => {
      const base = makeCompleteMotorProject();
      const detachedProject: Project = {
        ...base,
        design: {
          ...base.design,
          joints: [
            {
              id: "j-motor",
              kind: "fixed",
              a: { instance: "plate-1", snap_point: "top" },
              b: { instance: "motor-1", snap_point: "bottom" },
            },
          ],
        },
      };

      const report = detectMissingMinConfig({ project: detachedProject });
      const jointItem = report.items.find((i) => i.kind === "missing_joint");
      expect(jointItem).toBeDefined();
      expect(jointItem!.severity).toBe("blocking");
      expect(jointItem!.checklistCauseKeys).toContain("unattached_parts");
      expect(jointItem!.checklistCauseKeys).toContain("motor_joint_invalid");
      expect(jointItem!.actions.some((a) => a.kind === "open_inspector" && a.inspectorSection === "joint")).toBe(
        true,
      );
    });

    it("detects missing_goal when goal evaluation is requested and goal is null or empty", () => {
      const project = makeCompleteThrusterProject();
      const reportNoGoal = detectMissingMinConfig({ project, goal: null });
      expect(reportNoGoal.missingCoreKinds).toEqual([]);
      expect(reportNoGoal.items.map((i) => i.kind)).toEqual(["missing_goal"]);
      const goalItem = reportNoGoal.items[0]!;
      expect(goalItem.actions.some((a) => a.kind === "open_goal_editor")).toBe(true);

      const validGoal: GoalDefinition = {
        conditions: [
          {
            kind: "reach",
            id: "reach-1",
            instance: "plate-1",
            region: {
              min: { x: 1.75, y: -0.25, z: 0 },
              max: { x: 2.25, y: 0.25, z: 0.5 },
            },
          },
        ],
      };
      const reportWithGoal = detectMissingMinConfig({ project, goal: validGoal });
      expect(reportWithGoal.items).toEqual([]);
      expect(reportWithGoal.hasMissingEssentials).toBe(false);
      expect(reportWithGoal.completeMessage).toBe(MISSING_CONFIG_COMPLETE_MESSAGE_KO);
    });

    it("reports zero missing essentials for a complete thruster or motor project", () => {
      const thrusterReport = detectMissingMinConfig({ project: makeCompleteThrusterProject() });
      expect(thrusterReport.missingCoreKinds).toEqual([]);
      expect(thrusterReport.items).toEqual([]);
      expect(thrusterReport.hasMissingEssentials).toBe(false);
      expect(thrusterReport.combinedAgentPrompt).toBeNull();
      expect(thrusterReport.completeMessage).toBe(MISSING_CONFIG_COMPLETE_MESSAGE_KO);

      const motorReport = detectMissingMinConfig({ project: makeCompleteMotorProject() });
      expect(motorReport.missingCoreKinds).toEqual([]);
      expect(motorReport.items).toEqual([]);
      expect(motorReport.hasMissingEssentials).toBe(false);
    });
  });

  describe("G-05 Number Grounding Guard & V1 Honesty Copy", () => {
    it("accepts an agent reply whose numbers all match evidence data (exact or half-ULP rounded)", () => {
      const base = makeCompleteThrusterProject();
      const brokenProject: Project = {
        ...base,
        design: {
          ...base.design,
          schedule: { entries: [] },
          actuators: [
            {
              id: "act-thruster",
              kind: "thruster",
              instance: "thruster-1",
              supply: null,
            },
          ],
        },
      };
      const report = detectMissingMinConfig({ project: brokenProject });
      const reply =
        "현재 부품 3개 중 추력기 액추에이터 1개(thruster-1)에 추진제 공급이 연결되지 않았고 제어 스케줄 항목이 0개입니다. 추진제 탱크 연결과 제어 스케줄 변경안을 제안할 수 있습니다.";

      const checked = verifyAgentMissingConfigReply(reply, report);
      expect(checked.status).toBe("accepted");
      expect(checked.isVerdict).toBe(false);
      expect(checked.autoApply).toBe(false);
      expect(checked.explanationLabel).toBe(MISSING_CONFIG_EXPLANATION_LABEL);
      expect(checked.ungrounded).toEqual([]);
      expect(checked.citations.map((c) => c.text)).toEqual(["3", "1", "0"]);
    });

    it("discards the entire agent reply if even one number is not in the core/checklist data", () => {
      const report = detectMissingMinConfig({ project: makeBaseProject({ instances: [] }) });
      const fabricatedReply =
        "현재 작업대에 부품이 0개입니다. 추력 12.5 N 추력기를 달면 바로 출발합니다.";

      const checked = verifyAgentMissingConfigReply(fabricatedReply, report);
      expect(checked.status).toBe("discarded");
      expect(checked.text).toBeNull();
      expect(checked.notice).toBe(MISSING_CONFIG_DISCARDED_NOTICE);
      expect(checked.ungrounded).toEqual(["12.5"]);
      expect(checked.citations).toEqual([]);
    });

    it("ignores digits inside ASCII IDs (plate-1, al6061-t6, X-11) while checking standalone numbers", () => {
      const audit = checkGroundedNumbers(
        "plate-1과 thruster-1의 al6061-t6 부품에서 X-11 점검 결과 2건이 확인되었고 지지점은 0개입니다.",
        { count: 2, supportPointCount: 0 },
      );
      expect(audit.ok).toBe(true);
      expect(audit.citations.map((c) => c.text)).toEqual(["2", "0"]);
      expect(audit.ungrounded).toEqual([]);
    });

    it("strips verdict-like sentences while keeping grounded non-verdict sentences (V1)", () => {
      const base = makeCompleteThrusterProject();
      const unscheduled: Project = {
        ...base,
        design: { ...base.design, schedule: { entries: [] } },
      };
      const report = detectMissingMinConfig({ project: unscheduled });
      const reply =
        "액추에이터 1개에 제어 스케줄이 없습니다. 스케줄을 추가하면 100% 성공합니다.";

      // "100%" contains ungrounded 100 -> must discard whole reply first (G-05 rule)
      const discarded = verifyAgentMissingConfigReply(reply, report);
      expect(discarded.status).toBe("discarded");
      expect(discarded.ungrounded).toEqual(["100"]);

      // Verdict sentence without fabricated numbers -> stripped and replaced with notice
      const verdictWithoutNumber =
        "액추에이터 1개에 제어 스케줄이 없습니다. 스케줄만 넣으면 확실히 잘 움직입니다.";
      const filtered = verifyAgentMissingConfigReply(verdictWithoutNumber, report);
      expect(filtered.status).toBe("accepted");
      expect(filtered.verdictLikeRemoved).toBe(1);
      expect(filtered.text).toBe("액추에이터 1개에 제어 스케줄이 없습니다.");
      expect(filtered.notice).toBe(MISSING_CONFIG_VERDICT_NOTICE);
    });

    it("contains zero forbidden V1/auto-apply/timer phrases across all generated Korean copy", () => {
      const emptyReport = detectMissingMinConfig({
        project: makeBaseProject({ instances: [] }),
        goal: null,
      });
      const completeReport = detectMissingMinConfig({
        project: makeCompleteThrusterProject(),
      });

      const texts: string[] = [
        emptyReport.honestyNote,
        emptyReport.explanationLabel,
        emptyReport.headerSummary,
        emptyReport.combinedAgentPrompt ?? "",
        completeReport.completeMessage ?? "",
        MISSING_CONFIG_DISCARDED_NOTICE,
        ...emptyReport.items.flatMap((i) => [
          i.title,
          i.summary,
          i.detail,
          i.agentPrompt,
          ...i.actions.map((a) => a.label),
        ]),
      ];

      for (const text of texts) {
        expect(auditMissingConfigText(text)).toEqual([]);
      }
      expect(FORBIDDEN_MISSING_CONFIG_TERMS.length).toBeGreaterThan(10);
    });
  });

  describe("Non-auto-applying suggestion submissions & controller interactions", () => {
    it("builds AgentPromptSubmission objects without mutating the project", () => {
      const project = makeBaseProject({ instances: [] });
      const snapshotBefore = JSON.stringify(project);
      const report = detectMissingMinConfig({ project });
      const submission = buildAgentSuggestionSubmission(report, "req-g09-1");

      expect(submission).not.toBeNull();
      expect(submission!.requestId).toBe("req-g09-1");
      expect(submission!.inputMode).toBe("text");
      expect(submission!.text).toContain("변경안");
      expect(submission!.text).toContain("수락 전에는 적용하지 마");
      expect(JSON.stringify(project)).toBe(snapshotBefore);
    });

    it("dispatches jump-to-library, inspector, goal-editor, viewport, and prompt callbacks via controller", () => {
      const onOpenLibrary = vi.fn();
      const onOpenInspector = vi.fn();
      const onOpenGoalEditor = vi.fn();
      const onFocusViewport = vi.fn();
      const onPromptAgent = vi.fn();

      const report = detectMissingMinConfig({
        project: makeBaseProject({ instances: [] }),
        goal: null,
      });
      const ctrl = new MissingConfigGuideController(report, {
        onOpenLibrary,
        onOpenInspector,
        onOpenGoalEditor,
        onFocusViewport,
        onPromptAgent,
      });

      const emptyItem = report.items.find((i) => i.kind === "empty_workbench")!;
      const libAction = emptyItem.actions.find((a) => a.kind === "open_library")!;
      ctrl.triggerAction(libAction, emptyItem.kind);
      expect(onOpenLibrary).toHaveBeenCalledWith("structure", ["plate", "shell", "beam"]);

      const scheduleItem = report.items.find((i) => i.kind === "missing_control_schedule")!;
      const schedAction = scheduleItem.actions.find((a) => a.kind === "open_schedule")!;
      ctrl.triggerAction(schedAction, scheduleItem.kind);
      expect(onOpenInspector).toHaveBeenCalledWith("schedule", {
        instanceIds: [],
        jointIds: [],
        actuatorIds: [],
      });

      const goalItem = report.items.find((i) => i.kind === "missing_goal")!;
      const goalAction = goalItem.actions.find((a) => a.kind === "open_goal_editor")!;
      ctrl.triggerAction(goalAction, goalItem.kind);
      expect(onOpenGoalEditor).toHaveBeenCalledTimes(1);

      const viewportAction: MissingConfigAction = {
        id: "vp-test",
        kind: "focus_viewport",
        label: "강조",
        autoApply: false,
        targetInstanceIds: ["plate-1"],
      };
      ctrl.triggerAction(viewportAction, "missing_support");
      expect(onFocusViewport).toHaveBeenCalledWith(["plate-1"]);

      expect(ctrl.requestCombinedProposal()).toBe(true);
      expect(onPromptAgent).toHaveBeenCalledWith(report.combinedAgentPrompt, "all");

      // Keyboard navigation works without timers
      ctrl.handleKey("ArrowDown");
      expect(ctrl.getSnapshot().focusedIndex).toBe(1);
      ctrl.handleKey("ArrowRight");
      expect(ctrl.getSnapshot().expandedItemId).toBe(report.items[1]!.id);
      ctrl.handleKey("Escape");
      expect(ctrl.getSnapshot().expandedItemId).toBeNull();
    });
  });

  describe("MissingConfigGuidePanel React rendering", () => {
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

    it("renders V1 non-verdict copy, zero primary buttons, no timer attributes, and working actions", () => {
      const onOpenLibrary = vi.fn();
      const onPromptAgent = vi.fn();
      const project = makeBaseProject({ instances: [] });

      act(() => {
        root.render(
          createElement(MissingConfigGuidePanel, {
            input: { project },
            onOpenLibrary,
            onPromptAgent,
          }),
        );
      });

      const panel = container.querySelector<HTMLElement>("[data-missing-config-panel='true']");
      expect(panel).not.toBeNull();
      expect(panel!.dataset.isVerdict).toBe("false");
      expect(panel!.dataset.autoApply).toBe("false");
      expect(panel!.dataset.hasTimeLimit).toBe("false");
      expect(panel!.textContent).toContain(MISSING_CONFIG_HONESTY_NOTE);
      expect(panel!.textContent).toContain(MISSING_CONFIG_EXPLANATION_LABEL);
      expect(auditMissingConfigText(panel!.textContent ?? "")).toEqual([]);

      // Zero primary buttons inside guide panel
      expect(container.querySelector(".kin-btn--primary, [data-variant='primary']")).toBeNull();

      // Expand detail drawer for missing_drive
      const expandBtn = container.querySelector<HTMLButtonElement>(
        "[data-missing-config-ctl='expand-missing_drive']",
      );
      expect(expandBtn).not.toBeNull();
      act(() => {
        expandBtn!.click();
      });
      expect(container.querySelector("[data-missing-config-detail='missing_drive']")).not.toBeNull();

      // Trigger library jump & combined proposal request
      const libBtn = container.querySelector<HTMLButtonElement>(
        "[data-missing-config-action='empty-workbench:library']",
      );
      expect(libBtn).not.toBeNull();
      expect(libBtn!.dataset.autoApply).toBe("false");
      act(() => {
        libBtn!.click();
      });
      expect(onOpenLibrary).toHaveBeenCalledTimes(1);

      const combinedBtn = container.querySelector<HTMLButtonElement>(
        "[data-missing-config-ctl='request-combined-proposal']",
      );
      expect(combinedBtn).not.toBeNull();
      act(() => {
        combinedBtn!.click();
      });
      expect(onPromptAgent).toHaveBeenCalledTimes(1);
    });

    it("renders non-verdict completion notice when all essentials are present", () => {
      act(() => {
        root.render(
          createElement(MissingConfigGuidePanel, {
            input: { project: makeCompleteThrusterProject() },
          }),
        );
      });

      const complete = container.querySelector("[data-missing-config-complete='true']");
      expect(complete).not.toBeNull();
      expect(complete!.textContent).toBe(MISSING_CONFIG_COMPLETE_MESSAGE_KO);
      expect(auditMissingConfigText(container.textContent ?? "")).toEqual([]);
    });
  });
});
