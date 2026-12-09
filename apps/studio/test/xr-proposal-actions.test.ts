import type {
  CommandBatch,
  EditCommand,
  Instance,
  Joint,
  PartDef,
  Project,
  Publish,
  Request,
  SnapPoint,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_MATERIAL_CATALOG,
  BUILTIN_PART_DEFS,
} from "../src/library/catalog.ts";
import {
  FORBIDDEN_PROPOSAL_VERDICT_TERMS,
  PROPOSAL_EXPLANATION_LABEL,
  type AgentProposal,
  type OutOfCatalogFinding,
  type ProposedCallItem,
} from "../src/proposal/index.ts";
import { IDENTITY_QUAT } from "../src/viewport/math.ts";
import { SharedSceneAdapter, type XRPoseTransform } from "../src/xr/index.ts";
import { applyCommandPreviewProjection } from "../src/xr/voice-agent/index.ts";
import { XRWorkbenchController } from "../src/xr/workbench/index.ts";
import {
  DEFAULT_XR_PROPOSAL_ACTION_CONFIG,
  FORBIDDEN_XR_PROPOSAL_PHRASES,
  SC11_XR_PROPOSAL_METRICS,
  XR_PROPOSAL_DEFAULT_PROVENANCE,
  XR_PROPOSAL_UI_PROVENANCE,
  XRProposalActionCard,
  XRProposalActionController,
  computeProposalCardPoseYUp,
  hitTestProposalButtons,
  projectProposalGhostToStageYUp,
  proposalPanelLocalToStageYUp,
  stagePointToProposalPanelLocalM,
} from "../src/xr/proposal-actions/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_SRC = { ref: "unit test xr-proposal-actions fixture (XR-03c)" } as const;

function makeSnapPoint(params: {
  id: string;
  kind: string;
  accepts: string[];
  x: number;
  y: number;
  z: number;
}): SnapPoint {
  return {
    badge: "declared",
    source: TEST_SRC,
    id: params.id,
    kind: params.kind,
    accepts: params.accepts,
    position: {
      x: { offset: params.x, terms: [] },
      y: { offset: params.y, terms: [] },
      z: { offset: params.z, terms: [] },
    },
    orientation: IDENTITY_QUAT,
  };
}

function makeFixtureBaseProject(): Project {
  const platePart = BUILTIN_PART_DEFS.find((p) => p.id === "plate")!;
  const thrusterPart = BUILTIN_PART_DEFS.find((p) => p.id === "thruster-vacco-48003040")!;
  const al6061 = BUILTIN_MATERIAL_CATALOG.find((m) => m.id === "al6061-t6")!.material;

  const chassisPart: PartDef = {
    id: "chassis-frame",
    name: "차체 프레임",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({
        id: "aft-mount",
        kind: "mount",
        accepts: ["mount", "face"],
        x: -0.3,
        y: 0,
        z: 0.1,
      }),
      makeSnapPoint({
        id: "top-mount",
        kind: "face",
        accepts: ["mount", "face"],
        x: 0,
        y: 0,
        z: 0.2,
      }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "chassis-box",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 0.6, terms: [] },
            size_y: { offset: 0.4, terms: [] },
            size_z: { offset: 0.2, terms: [] },
          },
        },
      ],
    },
  };

  const chassisInstance: Instance = {
    id: "chassis-1",
    part: "chassis-frame",
    material: "al6061-t6",
    pose: {
      badge: "declared",
      source: TEST_SRC,
      position: { x: 0, y: 0, z: 0.2 },
      orientation: IDENTITY_QUAT,
    },
    parameters: [],
  };

  const sparePlateInstance: Instance = {
    id: "ballast-1",
    part: platePart.id,
    material: "al6061-t6",
    pose: {
      badge: "declared",
      source: TEST_SRC,
      position: { x: 0.2, y: 0, z: 0.35 },
      orientation: IDENTITY_QUAT,
    },
    parameters: [],
  };

  return {
    schema_version: 1,
    id: "proj-xr-03c",
    name: "XR Proposal Action Test Project",
    world: {
      planet: "earth",
      ground: {
        kind: "flat",
        friction: { badge: "default", source: TEST_SRC, value: 0.7, unit: "1" },
      },
    },
    design: {
      parts: [chassisPart, platePart, thrusterPart],
      materials: [al6061],
      instances: [chassisInstance, sparePlateInstance],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
    assumptions: { assumptions: [] },
  } as unknown as Project;
}

/**
 * Multi-step additive + move proposal with causal dependency (`add_instance` -> `add_joint`).
 */
function makeThrusterAddProposal(baseProject: Project, id = "prop-thruster-1"): AgentProposal {
  const addThrusterCmd: EditCommand = {
    type: "add_instance",
    instance: {
      id: "thruster-1",
      part: "thruster-vacco-48003040",
      pose: {
        badge: "declared",
        source: TEST_SRC,
        position: { x: -0.35, y: 0, z: 0.3 },
        orientation: IDENTITY_QUAT,
      },
      parameters: [],
    },
  };

  const weldJoint: Joint = {
    id: "joint-chassis-thruster-1",
    kind: "fixed",
    a: { instance: "chassis-1", snap_point: "aft-mount" },
    b: { instance: "thruster-1", snap_point: "mount" },
  };
  const addJointCmd: EditCommand = {
    type: "add_joint",
    joint: weldJoint,
  };

  const moveBallastCmd: EditCommand = {
    type: "move_instance",
    id: "ballast-1",
    pose: {
      badge: "declared",
      source: TEST_SRC,
      position: { x: 0.1, y: 0, z: 0.35 },
      orientation: IDENTITY_QUAT,
    },
  };

  const batch: CommandBatch = {
    type: "batch",
    commands: [addThrusterCmd, addJointCmd, moveBallastCmd],
  };

  const previewProject = applyCommandPreviewProjection(baseProject, batch);
  const calls: ProposedCallItem[] = [
    {
      tool: "add_instance",
      summary: "냉가스 추력기(thruster-1) 추가",
      command: addThrusterCmd,
    },
    {
      tool: "add_joint",
      summary: "차체와 추력기 고정 결합 추가",
      command: addJointCmd,
    },
    {
      tool: "move_instance",
      summary: "밸러스트 판(ballast-1) 중심쪽으로 이동",
      command: moveBallastCmd,
    },
  ];

  return {
    id,
    title: "추력기 배치 및 무게중심 보정",
    request: "후방에 추력기를 붙이고 무게중심을 앞으로 맞춰 줘",
    baseRevision: 4,
    baseProject,
    previewProject,
    command: batch,
    calls,
    explanation: {
      by: "agent",
      is_verdict: false,
      label: PROPOSAL_EXPLANATION_LABEL,
      text: "후방 마운트에 냉가스 추력기를 추가하고 밸러스트 판을 0.1 m 전방으로 이동합니다.",
    },
  };
}

/**
 * Proposal including a deletion (`remove_instance`) + an independent move so we can test
 * both removal gating and partial-accept skipping the removal.
 */
function makeRemovalProposal(baseProject: Project, id = "prop-remove-1"): AgentProposal {
  const removeCmd: EditCommand = {
    type: "remove_instance",
    id: "ballast-1",
  };
  const moveChassisCmd: EditCommand = {
    type: "move_instance",
    id: "chassis-1",
    pose: {
      badge: "declared",
      source: TEST_SRC,
      position: { x: 0, y: 0, z: 0.25 },
      orientation: IDENTITY_QUAT,
    },
  };

  const batch: CommandBatch = {
    type: "batch",
    commands: [removeCmd, moveChassisCmd],
  };

  const previewProject = applyCommandPreviewProjection(baseProject, batch);
  return {
    id,
    title: "불필요한 밸러스트 제거 및 차체 높이 조정",
    request: "밸러스트 판을 삭제하고 차체를 올려 줘",
    baseRevision: 4,
    baseProject,
    previewProject,
    command: batch,
    calls: [
      {
        tool: "remove_instance",
        summary: "밸러스트 판(ballast-1) 삭제",
        command: removeCmd,
      },
      {
        tool: "move_instance",
        summary: "차체(chassis-1) 높이 0.05 m 상승",
        command: moveChassisCmd,
      },
    ],
    explanation: {
      by: "agent",
      is_verdict: false,
      label: PROPOSAL_EXPLANATION_LABEL,
      text: "불필요한 밸러스트 판을 삭제하고 차체 지상고를 높입니다.",
    },
  };
}

/**
 * Proposal carrying an out-of-catalog finding (`G-04`, SC-11 S13(a)).
 */
function makeOutOfCatalogProposal(baseProject: Project, id = "prop-ooc-1"): AgentProposal {
  const addThrusterCmd: EditCommand = {
    type: "add_instance",
    instance: {
      id: "thruster-custom-1",
      part: "thruster-vacco-48003040",
      pose: {
        badge: "declared",
        source: TEST_SRC,
        position: { x: -0.35, y: 0, z: 0.3 },
        orientation: IDENTITY_QUAT,
      },
      parameters: [
        {
          name: "max_thrust",
          value: 8000,
          unit: "N",
          badge: "declared",
          source: TEST_SRC,
        },
      ],
    },
  };

  const oocFinding: OutOfCatalogFinding = {
    id: "ooc-thrust-8kn",
    kind: "thrust",
    instance: "thruster-custom-1",
    definition: "thruster-vacco-48003040",
    definition_hash: "sha256-fixture-ooc",
    field: "max_thrust",
    label: "카탈로그 밖 · 사용자 선언",
    message: "노즐당 추력 8 kN은 기본 냉가스 추력기 카탈로그(8.9 N) 범위를 벗어납니다.",
  };

  const batch: CommandBatch = {
    type: "batch",
    commands: [addThrusterCmd],
  };

  const previewProject = applyCommandPreviewProjection(baseProject, batch);
  return {
    id,
    title: "고추력 노즐 임시 배치",
    request: "노즐당 추력 8 kN 추력기를 붙여 줘",
    baseRevision: 4,
    baseProject,
    previewProject,
    command: batch,
    calls: [
      {
        tool: "add_instance",
        summary: "사용자 선언 고추력 노즐(thruster-custom-1) 추가",
        command: addThrusterCmd,
        out_of_catalog: [oocFinding],
      },
    ],
    explanation: {
      by: "agent",
      is_verdict: false,
      label: PROPOSAL_EXPLANATION_LABEL,
      text: "요청하신 8 kN 추력 노즐을 추가합니다. 카탈로그 밖 값이므로 수락 시 사용자 선언으로 기록됩니다.",
    },
  };
}

function makeViewerPose(): XRPoseTransform {
  return {
    position: { x: 0, y: 1.65, z: 0 },
    orientation: IDENTITY_QUAT,
  };
}

describe("XR-03c Spatial Proposal Action Card — Controller, Spatial Ghost & Hand/Ray Interaction", () => {
  it("starts pending with zero auto-accept, zero Project mutation, and SC-11 provenance/invariants", () => {
    const baseProject = makeFixtureBaseProject();
    const baseBefore = JSON.stringify(baseProject);
    const proposal = makeThrusterAddProposal(baseProject);
    const previewBefore = JSON.stringify(proposal.previewProject);

    const published: Publish[] = [];
    const controller = new XRProposalActionController({
      proposals: [proposal],
      onPublish: (msg) => published.push(msg),
    });

    const state = controller.currentState;
    expect(state.autoApplyAllowed).toBe(false);
    expect(state.headLocked).toBe(false);
    expect(state.primaryButtonCount).toBe(0);
    expect(state.emittedPublishCount).toBe(0);
    expect(published).toHaveLength(0);
    expect(state.activeEntry?.actionState.status).toBe("pending");
    expect(state.ghostScene?.visible).toBe(true);
    expect(state.ghostScene?.projectMutated).toBe(false);

    // Provenance metadata (V5 / DoD #7)
    expect(XR_PROPOSAL_UI_PROVENANCE.license).toBe("MIT");
    expect(XR_PROPOSAL_UI_PROVENANCE.externalSpatialUiDependencies).toHaveLength(0);
    expect(XR_PROPOSAL_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(SC11_XR_PROPOSAL_METRICS.panelWidthPx).toBe(560);
    expect(SC11_XR_PROPOSAL_METRICS.minHitTargetPx).toBeGreaterThanOrEqual(48);
    expect(DEFAULT_XR_PROPOSAL_ACTION_CONFIG.autoApplyAllowed).toBe(false);

    // Projects completely untouched
    expect(JSON.stringify(baseProject)).toBe(baseBefore);
    expect(JSON.stringify(proposal.previewProject)).toBe(previewBefore);
  });

  it("projects spatial ghost nodes and CoM shift into workbench-scaled XR stage +Y-up space", () => {
    const baseProject = makeFixtureBaseProject();
    const proposal = makeThrusterAddProposal(baseProject);
    const workbench = new XRWorkbenchController();
    workbench.setTransform({
      positionYUp: { x: 0.5, y: 0.9, z: -1.0 },
      yawRad: 0,
      scale: 0.5,
    });

    const controller = new XRProposalActionController({
      proposals: [proposal],
      workbench,
    });

    const ghost = controller.currentState.ghostScene!;
    expect(ghost.visible).toBe(true);
    expect(ghost.workbenchScale).toBe(0.5);
    expect(ghost.addedCount).toBe(1);
    expect(ghost.movedCount).toBe(1);
    expect(ghost.removedCount).toBe(0);

    const addedNode = ghost.nodes.find((n) => n.id === "thruster-1")!;
    expect(addedNode.kind).toBe("added");
    expect(addedNode.beforeStagePoseYUp).toBeNull();
    // Kinetra (-0.35, 0, 0.3) -> Y-up (-0.35, 0.3, 0) -> *0.5 + (0.5, 0.9, -1.0) = (0.325, 1.05, -1.0)
    expect(addedNode.afterStagePoseYUp?.position.x).toBeCloseTo(0.325, 6);
    expect(addedNode.afterStagePoseYUp?.position.y).toBeCloseTo(1.05, 6);
    expect(addedNode.afterStagePoseYUp?.position.z).toBeCloseTo(-1.0, 6);
    expect(addedNode.stageScale).toBe(0.5);

    const movedNode = ghost.nodes.find((n) => n.id === "ballast-1")!;
    expect(movedNode.kind).toBe("moved");
    expect(movedNode.beforeStagePoseYUp).not.toBeNull();
    expect(movedNode.afterStagePoseYUp).not.toBeNull();
    expect(movedNode.translationDeltaM).toBeCloseTo(0.1, 6);

    // CoM shift projected into stage space
    expect(ghost.comShift).not.toBeNull();
    expect(ghost.comShift!.shiftDistanceM).toBeGreaterThan(0);

    // Toggling ghost preview changes local visibility only and emits zero commands
    controller.toggleGhostPreview(false);
    expect(controller.currentState.ghostScene?.visible).toBe(false);
    expect(controller.currentState.emittedPublishCount).toBe(0);

    // Live workbench rescale automatically updates projected ghost scale
    workbench.setTransform({
      positionYUp: { x: 0, y: 0, z: 0 },
      yawRad: 0,
      scale: 1.0,
    });
    expect(controller.currentState.ghostScene?.workbenchScale).toBe(1.0);
    controller.dispose();
  });

  it("accepts full proposal → emits ONE atomic CommandBatch Publish with origin: 'xr' and applies cleanly", () => {
    const baseProject = makeFixtureBaseProject();
    const proposal = makeThrusterAddProposal(baseProject);

    const sentFrames: string[] = [];
    const mockSocket = {
      readyState: 1,
      send: (data: string) => sentFrames.push(data),
      close: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-xr-03c",
      initialProject: baseProject,
      initialRevision: 4,
      createSocket: () => mockSocket,
    });
    sharedScene.connectCoreHub("ws://localhost:9000/ws", "proj-xr-03c");

    const published: Publish[] = [];
    const controller = new XRProposalActionController({
      proposals: [proposal],
      sharedScene,
      onPublish: (msg) => published.push(msg),
    });

    const outcome = controller.acceptAll();
    expect(outcome.ok).toBe(true);
    expect(outcome.kind).toBe("accepted_all");
    expect(outcome.origin).toBe("xr");
    expect(outcome.publish).not.toBeNull();
    expect(outcome.publish!.type).toBe("publish");
    expect(outcome.publish!.origin).toBe("xr");
    expect(outcome.publish!.base_revision).toBe(4);
    expect(outcome.publish!.command.type).toBe("batch");

    const batch = outcome.publish!.command as CommandBatch;
    expect(batch.commands).toHaveLength(3);
    expect(batch.commands.map((c) => c.type)).toEqual([
      "add_instance",
      "add_joint",
      "move_instance",
    ]);

    // Applying the emitted CommandBatch reproduces the expected assembly state
    const appliedProject = applyCommandPreviewProjection(baseProject, batch);
    expect(appliedProject.design?.instances?.some((i) => i.id === "thruster-1")).toBe(true);
    expect(appliedProject.design?.joints?.some((j) => j.id === "joint-chassis-thruster-1")).toBe(true);
    const movedBallast = appliedProject.design?.instances?.find((i) => i.id === "ballast-1")!;
    expect(movedBallast.pose.position.x).toBeCloseTo(0.1, 6);

    // Ghost automatically turns off after acceptance; SharedScene socket received exact origin:"xr" wire payload
    expect(controller.currentState.ghostScene?.visible).toBe(false);
    expect(controller.currentState.emittedPublishCount).toBe(1);
    expect(published).toHaveLength(1);
    expect(sentFrames.some((f) => f.includes('"origin":"xr"') && f.includes('"type":"batch"'))).toBe(
      true,
    );

    // Single-step undo emits Request(action: "undo", origin: "xr")
    const undoOutcome = controller.undo();
    expect(undoOutcome.ok).toBe(true);
    expect(undoOutcome.kind).toBe("undone");
    expect(undoOutcome.origin).toBe("xr");
    expect(undoOutcome.undoRequest?.type).toBe("request");
    expect(undoOutcome.undoRequest?.action).toBe("undo");
    expect(undoOutcome.undoRequest?.origin).toBe("xr");
    expect(controller.currentState.emittedUndoCount).toBe(1);
  });

  it("rejects with zero wire messages, hides ghost, and allows reopening without emitting", () => {
    const baseProject = makeFixtureBaseProject();
    const proposal = makeThrusterAddProposal(baseProject);
    const published: Publish[] = [];
    const rejected: AgentProposal[] = [];

    const controller = new XRProposalActionController({
      proposals: [proposal],
      onPublish: (msg) => published.push(msg),
      onReject: (p) => rejected.push(p),
    });

    const outcome = controller.reject();
    expect(outcome.ok).toBe(true);
    expect(outcome.kind).toBe("rejected");
    expect(outcome.publish).toBeNull();
    expect(published).toHaveLength(0);
    expect(rejected).toHaveLength(1);
    expect(controller.currentState.activeEntry?.actionState.status).toBe("rejected");
    expect(controller.currentState.ghostScene?.visible).toBe(false);

    controller.reopen();
    expect(controller.currentState.activeEntry?.actionState.status).toBe("pending");
    expect(controller.currentState.ghostScene?.visible).toBe(true);
    expect(published).toHaveLength(0);
  });

  it("enforces removal confirmation gate and out-of-catalog confirmation gate before emitting Publish", () => {
    const baseProject = makeFixtureBaseProject();

    // 1. Removal gate
    const removalProposal = makeRemovalProposal(baseProject);
    const removalCtrl = new XRProposalActionController({ proposals: [removalProposal] });

    const blockedRemoval = removalCtrl.acceptAll();
    expect(blockedRemoval.ok).toBe(false);
    expect(blockedRemoval.kind).toBe("blocked");
    expect(blockedRemoval.publish).toBeNull();
    expect(blockedRemoval.gate?.needsRemovalConfirmation).toBe(true);
    expect(removalCtrl.currentState.emittedPublishCount).toBe(0);

    removalCtrl.confirmRemovals(true);
    const allowedRemoval = removalCtrl.acceptAll();
    expect(allowedRemoval.ok).toBe(true);
    expect(allowedRemoval.publish?.origin).toBe("xr");
    expect(removalCtrl.currentState.emittedPublishCount).toBe(1);

    // 2. Out-of-catalog gate (G-04)
    const oocProposal = makeOutOfCatalogProposal(baseProject);
    const oocCtrl = new XRProposalActionController({ proposals: [oocProposal] });

    const blockedOoc = oocCtrl.acceptAll();
    expect(blockedOoc.ok).toBe(false);
    expect(blockedOoc.kind).toBe("blocked");
    expect(blockedOoc.gate?.unconfirmedOutOfCatalog).toHaveLength(1);
    expect(oocCtrl.currentState.emittedPublishCount).toBe(0);

    oocCtrl.confirmOutOfCatalog("ooc-thrust-8kn", true);
    const allowedOoc = oocCtrl.acceptAll();
    expect(allowedOoc.ok).toBe(true);
    expect(allowedOoc.publish?.origin).toBe("xr");
  });

  it("enforces causal dependencies during partial accept and skips unselected removals", () => {
    const baseProject = makeFixtureBaseProject();
    const proposal = makeThrusterAddProposal(baseProject);
    const controller = new XRProposalActionController({ proposals: [proposal] });

    const items = controller.currentState.activeEntry!.actionState.graph.items;
    expect(items).toHaveLength(3);
    const addInstanceId = items[0]!.id;
    const addJointId = items[1]!.id;
    const moveBallastId = items[2]!.id;

    // Turning off add_instance automatically turns off dependent add_joint
    controller.toggleItem(addInstanceId, false);
    expect(controller.currentState.activeEntry!.actionState.selectedItemIds).toEqual([
      moveBallastId,
    ]);

    // Ghost node reflects partial selection
    const ghostAfterToggle = controller.currentState.ghostScene!;
    expect(ghostAfterToggle.nodes.find((n) => n.id === "thruster-1")?.includedInSelection).toBe(
      false,
    );
    expect(ghostAfterToggle.nodes.find((n) => n.id === "ballast-1")?.includedInSelection).toBe(
      true,
    );

    // Turning add_joint back on automatically re-enables prerequisite add_instance
    controller.toggleItem(addJointId, true);
    expect(controller.currentState.activeEntry!.actionState.selectedItemIds).toEqual([
      addInstanceId,
      addJointId,
      moveBallastId,
    ]);

    // Partial accept of only move_instance emits a batch with just that 1 command (`origin: "xr"`)
    controller.toggleItem(addInstanceId, false);
    const partialOutcome = controller.acceptPartial();
    expect(partialOutcome.ok).toBe(true);
    expect(partialOutcome.kind).toBe("accepted_partial");
    expect(partialOutcome.publish?.origin).toBe("xr");
    const batch = partialOutcome.publish!.command as CommandBatch;
    expect(batch.commands).toHaveLength(1);
    expect(batch.commands[0]!.type).toBe("move_instance");

    // Partial accept on a removal proposal where the removal is deselected does NOT require removal gate
    const removalProposal = makeRemovalProposal(baseProject);
    const remCtrl = new XRProposalActionController({ proposals: [removalProposal] });
    const remItemId = remCtrl.currentState.activeEntry!.actionState.graph.items[0]!.id;
    remCtrl.toggleItem(remItemId, false);
    const safePartial = remCtrl.acceptPartial();
    expect(safePartial.ok).toBe(true);
    expect(safePartial.kind).toBe("accepted_partial");
    expect((safePartial.publish!.command as CommandBatch).commands.map((c) => c.type)).toEqual([
      "move_instance",
    ]);
  });

  it("supports direct hand-pinch and controller-ray press-and-release ('뗄 때 확정') without hover activation", () => {
    const baseProject = makeFixtureBaseProject();
    const proposal = makeThrusterAddProposal(baseProject);
    const controller = new XRProposalActionController({ proposals: [proposal] });

    const viewerPose = makeViewerPose();
    controller.recenterCard({ viewerPoseYUp: viewerPose, anchorMode: "spatial" });
    const panelPose = controller.currentState.panelPoseStageYUp!;
    expect(panelPose).not.toBeNull();
    expect(controller.currentState.headLocked).toBe(false);

    // Round-trip local <-> stage panel coordinate transform
    const testLocal = { x: 0.12, y: -0.05, z: 0 };
    const testStage = proposalPanelLocalToStageYUp(testLocal, panelPose);
    const roundTripped = stagePointToProposalPanelLocalM(testStage, panelPose);
    expect(roundTripped.x).toBeCloseTo(testLocal.x, 6);
    expect(roundTripped.y).toBeCloseTo(testLocal.y, 6);
    expect(roundTripped.z).toBeCloseTo(testLocal.z, 6);

    const acceptBtn = controller.currentState.spatialButtons.find((b) => b.id === "accept_all")!;
    expect(acceptBtn).toBeDefined();
    expect(acceptBtn.stageCenterYUp).not.toBeNull();

    // 1. Hovering with hand NEVER activates the button
    const hoverOutcome = controller.stepInput({
      hand: "right",
      inputKind: "hand-pinch",
      pinching: false,
      pinchPoseYUp: { position: acceptBtn.stageCenterYUp!, orientation: IDENTITY_QUAT },
    });
    expect(hoverOutcome).toBeNull();
    expect(controller.currentState.hoveredButtonByHand.right).toBe("accept_all");
    expect(controller.currentState.emittedPublishCount).toBe(0);

    // 2. Pinching down on accept, then moving off-button before releasing CANCELS safely
    controller.stepInput(
      {
        hand: "right",
        inputKind: "hand-pinch",
        pinching: true,
        pinchPoseYUp: { position: acceptBtn.stageCenterYUp!, orientation: IDENTITY_QUAT },
      },
      { timeMs: 100 },
    );
    expect(controller.currentState.activePressByHand.right?.buttonId).toBe("accept_all");

    const offPanelStage = proposalPanelLocalToStageYUp({ x: 2.0, y: 2.0, z: 0 }, panelPose);
    controller.stepInput(
      {
        hand: "right",
        inputKind: "hand-pinch",
        pinching: true,
        pinchPoseYUp: { position: offPanelStage, orientation: IDENTITY_QUAT },
      },
      { timeMs: 150 },
    );
    const cancelledOutcome = controller.stepInput(
      {
        hand: "right",
        inputKind: "hand-pinch",
        pinching: false,
        pinchPoseYUp: { position: offPanelStage, orientation: IDENTITY_QUAT },
      },
      { timeMs: 200 },
    );
    expect(cancelledOutcome).toBeNull();
    expect(controller.currentState.emittedPublishCount).toBe(0);

    // 3. Pinching down and releasing directly on accept commits atomic CommandBatch (`origin: "xr"`)
    controller.stepInput(
      {
        hand: "right",
        inputKind: "hand-pinch",
        pinching: true,
        pinchPoseYUp: { position: acceptBtn.stageCenterYUp!, orientation: IDENTITY_QUAT },
      },
      { timeMs: 300 },
    );
    const committed = controller.stepInput(
      {
        hand: "right",
        inputKind: "hand-pinch",
        pinching: false,
        pinchPoseYUp: { position: acceptBtn.stageCenterYUp!, orientation: IDENTITY_QUAT },
      },
      { timeMs: 360 },
    );
    expect(committed?.ok).toBe(true);
    expect(committed?.kind).toBe("accepted_all");
    expect(committed?.publish?.origin).toBe("xr");
    expect(controller.currentState.emittedPublishCount).toBe(1);

    // 4. Controller target-ray press-and-release on reject button works identically
    const rejectProposal = makeThrusterAddProposal(baseProject, "prop-ray-reject");
    const rayCtrl = new XRProposalActionController({ proposals: [rejectProposal] });
    rayCtrl.recenterCard({ viewerPoseYUp: viewerPose, anchorMode: "spatial" });
    const rayPanelPose = rayCtrl.currentState.panelPoseStageYUp!;
    const rejectBtn = rayCtrl.currentState.spatialButtons.find((b) => b.id === "reject")!;

    const rayOrigin = { x: viewerPose.position.x, y: viewerPose.position.y, z: viewerPose.position.z };
    const rayDir = {
      x: rejectBtn.stageCenterYUp!.x - rayOrigin.x,
      y: rejectBtn.stageCenterYUp!.y - rayOrigin.y,
      z: rejectBtn.stageCenterYUp!.z - rayOrigin.z,
    };

    const rayHit = hitTestProposalButtons({
      buttons: rayCtrl.currentState.spatialButtons,
      panelPoseStageYUp: rayPanelPose,
      rayStageYUp: { origin: rayOrigin, direction: rayDir },
    });
    expect(rayHit?.button.id).toBe("reject");
    expect(rayHit?.mode).toBe("ray");

    rayCtrl.stepInput(
      {
        hand: "left",
        inputKind: "controller-grip",
        grabbing: true,
        gripPoseYUp: { position: rayOrigin, orientation: IDENTITY_QUAT },
        targetRayYUp: { origin: rayOrigin, direction: rayDir },
      },
      { timeMs: 400 },
    );
    const rayRejected = rayCtrl.stepInput(
      {
        hand: "left",
        inputKind: "controller-grip",
        grabbing: false,
        gripPoseYUp: { position: rayOrigin, orientation: IDENTITY_QUAT },
        targetRayYUp: { origin: rayOrigin, direction: rayDir },
      },
      { timeMs: 450 },
    );
    expect(rayRejected?.ok).toBe(true);
    expect(rayRejected?.kind).toBe("rejected");
    expect(rayCtrl.currentState.emittedPublishCount).toBe(0);
  });

  it("supports proposal-anchored and hand-anchored spatial card poses without head-locking", () => {
    const baseProject = makeFixtureBaseProject();
    const proposal = makeThrusterAddProposal(baseProject);
    const ghost = projectProposalGhostToStageYUp({
      proposalId: proposal.id,
      diff: new XRProposalActionController({ proposals: [proposal] }).currentState.activeEntry!.diff,
      actionState: new XRProposalActionController({ proposals: [proposal] }).currentState.activeEntry!
        .actionState,
      visible: true,
      highlightedInstanceId: null,
      workbenchTransform: { positionYUp: { x: 0, y: 0.8, z: -0.9 }, yawRad: 0, scale: 1 },
    });

    const anchoredPose = computeProposalCardPoseYUp({
      anchorMode: "proposal-anchored",
      viewerPoseYUp: makeViewerPose(),
      ghostStageCenterYUp: ghost.stageCenterYUp,
    });
    expect(anchoredPose).not.toBeNull();
    expect(anchoredPose!.position.y).toBeGreaterThan(ghost.stageCenterYUp!.y);

    const handPose = computeProposalCardPoseYUp({
      anchorMode: "hand-anchored",
      handPoseYUp: { position: { x: 0.3, y: 1.1, z: -0.4 }, orientation: IDENTITY_QUAT },
    });
    expect(handPose).not.toBeNull();
    expect(handPose!.position.y).toBeCloseTo(1.26, 5);
  });
});

describe("XR-03c XRProposalActionCard React Component — SC-11 S11/S12/S13 Conformance", () => {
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

  it("renders S11 proposal card with ghost status, delta ValueBadges, collapsible commands, and ZERO primary buttons", () => {
    const baseProject = makeFixtureBaseProject();
    const proposalA = makeThrusterAddProposal(baseProject, "prop-a");
    const proposalB = makeRemovalProposal(baseProject, "prop-b");
    const published: Publish[] = [];
    const undone: Request[] = [];

    const controller = new XRProposalActionController({
      proposals: [proposalA, proposalB],
      onPublish: (msg) => published.push(msg),
      onUndo: (req) => undone.push(req),
    });

    act(() => {
      root.render(createElement(XRProposalActionCard, { controller }));
    });

    const card = container.querySelector('[data-testid="xr-proposal-card"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.getAttribute("data-head-locked")).toBe("false");
    expect(card.getAttribute("data-auto-apply-allowed")).toBe("false");
    expect(card.getAttribute("data-primary-button-count")).toBe("0");
    expect(card.getAttribute("data-panel-width-px")).toBe("560");
    expect(card.getAttribute("data-min-hit-px")).toBe("48");

    // SC-11 §0 #3: ZERO primary buttons inside proposal card
    expect(card.querySelectorAll('[data-primary-button="true"]')).toHaveLength(0);
    expect(card.querySelectorAll('[data-button-variant="primary"]')).toHaveLength(0);

    // Multi-proposal summary tabs present
    expect(container.querySelector('[data-testid="xr-proposal-tabs"]')).not.toBeNull();

    // Non-verdict explanation label present (V1)
    const explanationEl = container.querySelector('[data-testid="xr-proposal-explanation"]')!;
    expect(explanationEl.getAttribute("data-is-verdict")).toBe("false");
    expect(explanationEl.textContent).toContain(PROPOSAL_EXPLANATION_LABEL);

    // No forbidden honesty / verdict terms anywhere in rendered text
    const fullText = card.textContent ?? "";
    for (const phrase of [...FORBIDDEN_XR_PROPOSAL_PHRASES, ...FORBIDDEN_PROPOSAL_VERDICT_TERMS]) {
      expect(fullText).not.toContain(phrase);
    }

    // Toggle ghost preview (S12a)
    const previewBtn = container.querySelector(
      '[data-testid="xr-proposal-preview-btn"]',
    ) as HTMLButtonElement;
    expect(previewBtn.textContent).toBe("미리보기 끄기");
    act(() => {
      previewBtn.click();
    });
    expect(previewBtn.textContent).toBe("미리보기");
    expect(card.getAttribute("data-ghost-visible")).toBe("false");
    expect(published).toHaveLength(0);

    // Progressive disclosure: command accordion opens on click
    const cmdToggle = container.querySelector(
      '[data-testid="xr-proposal-commands-toggle"]',
    ) as HTMLButtonElement;
    expect(container.querySelector('[data-testid="xr-proposal-commands-list"]')).toBeNull();
    act(() => {
      cmdToggle.click();
    });
    expect(container.querySelector('[data-testid="xr-proposal-commands-list"]')).not.toBeNull();

    // Click ValueBadge to inspect V5 provenance popover
    const partCountBadge = container.querySelector(
      '[data-testid="xr-proposal-delta-badge-part_count"]',
    ) as HTMLButtonElement;
    act(() => {
      partCountBadge.click();
    });
    expect(container.querySelector('[data-testid="xr-proposal-delta-popover"]')).not.toBeNull();
    act(() => {
      (
        container.querySelector('[data-testid="xr-proposal-close-popover-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector('[data-testid="xr-proposal-delta-popover"]')).toBeNull();

    // Click 수락 -> emits atomic CommandBatch Publish (`origin: "xr"`) and shows 되돌리기 (S12c)
    const acceptBtn = container.querySelector(
      '[data-testid="xr-proposal-accept-btn"]',
    ) as HTMLButtonElement;
    act(() => {
      acceptBtn.click();
    });
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");
    expect(published[0]!.command.type).toBe("batch");
    expect(container.querySelector('[data-testid="xr-proposal-accepted-note"]')).not.toBeNull();

    // Click 되돌리기 -> emits Request(action: "undo", origin: "xr")
    const undoBtn = container.querySelector(
      '[data-testid="xr-proposal-undo-btn"]',
    ) as HTMLButtonElement;
    act(() => {
      undoBtn.click();
    });
    expect(undone).toHaveLength(1);
    expect(undone[0]!.action).toBe("undo");
    expect(undone[0]!.origin).toBe("xr");
    expect(container.querySelector('[data-testid="xr-proposal-undone-note"]')).not.toBeNull();
  });

  it("enforces removal gate, out-of-catalog gate, partial checklist, and S13 exception banners in UI", () => {
    const baseProject = makeFixtureBaseProject();
    const removalProposal = makeRemovalProposal(baseProject);
    const oocProposal = makeOutOfCatalogProposal(baseProject);
    const published: Publish[] = [];
    const onRetry = vi.fn();
    const onBudget = vi.fn();

    const controller = new XRProposalActionController({
      proposals: [removalProposal, oocProposal],
      onPublish: (msg) => published.push(msg),
    });

    act(() => {
      root.render(
        createElement(XRProposalActionCard, {
          controller,
          onRetryRequest: onRetry,
          onInspectBudget: onBudget,
        }),
      );
    });

    // Removal gate disables accept button (`danger` variant) until explicitly checked
    expect(container.querySelector('[data-testid="xr-proposal-removal-gate"]')).not.toBeNull();
    const acceptBtn = container.querySelector(
      '[data-testid="xr-proposal-accept-btn"]',
    ) as HTMLButtonElement;
    expect(acceptBtn.disabled).toBe(true);
    expect(acceptBtn.getAttribute("data-button-variant")).toBe("danger");

    const confirmRemovalCheck = container.querySelector(
      '[data-testid="xr-proposal-confirm-removals"]',
    ) as HTMLInputElement;
    act(() => {
      confirmRemovalCheck.click();
    });
    expect(acceptBtn.disabled).toBe(false);

    // Switch to out-of-catalog proposal tab (S13a)
    const oocTab = container.querySelector(
      `[data-testid="xr-proposal-tab-${oocProposal.id}"]`,
    ) as HTMLButtonElement;
    act(() => {
      oocTab.click();
    });

    const oocGate = container.querySelector('[data-testid="xr-proposal-ooc-gate"]')!;
    expect(oocGate).not.toBeNull();
    expect(oocGate.textContent).toContain("수락하면 사용자가 선언하는 값이 됩니다");
    const oocAcceptBtn = container.querySelector(
      '[data-testid="xr-proposal-accept-btn"]',
    ) as HTMLButtonElement;
    expect(oocAcceptBtn.disabled).toBe(true);

    const oocCheck = container.querySelector(
      '[data-testid="xr-proposal-ooc-check-ooc-thrust-8kn"]',
    ) as HTMLInputElement;
    act(() => {
      oocCheck.click();
    });
    expect(oocAcceptBtn.disabled).toBe(false);

    // Validator retry, failed, and budget banners (S13b / S13c)
    act(() => {
      controller.setExceptionBanner({
        kind: "validator_retry",
        attempt: 2,
        maxAttempts: 3,
        reason: "겹침이 감지되어 배치를 다시 계산합니다",
      });
    });
    expect(container.querySelector('[data-testid="xr-proposal-validator-retry"]')?.textContent).toContain(
      "검증기 재시도 2/3",
    );

    act(() => {
      controller.setExceptionBanner({
        kind: "validator_failed",
        code: "VAL_OVERLAP_MAX_RETRY",
        reason: "3회 재시도 후에도 부품 겹침을 해소하지 못했습니다",
      });
    });
    act(() => {
      (container.querySelector('[data-testid="xr-proposal-retry-btn"]') as HTMLButtonElement).click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    act(() => {
      controller.setExceptionBanner({
        kind: "budget_exceeded",
        message: "월간 에이전트 호출 한도에 도달했습니다",
      });
    });
    act(() => {
      (
        container.querySelector('[data-testid="xr-proposal-budget-detail-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(onBudget).toHaveBeenCalledTimes(1);

    // Accept confirmed out-of-catalog proposal
    act(() => {
      oocAcceptBtn.click();
    });
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");
  });

  it("supports partial accept UI flow (부분 수락 -> 항목 토글 -> N개 적용)", () => {
    const baseProject = makeFixtureBaseProject();
    const proposal = makeThrusterAddProposal(baseProject);
    const published: Publish[] = [];

    act(() => {
      root.render(
        createElement(XRProposalActionCard, {
          proposal,
          onPublish: (msg) => published.push(msg),
        }),
      );
    });

    // Open partial mode (S12b)
    act(() => {
      (container.querySelector('[data-testid="xr-proposal-partial-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="xr-proposal-partial-list"]')).not.toBeNull();

    // Uncheck first item (add_instance) -> auto-unchecks dependent add_joint, leaving 1 selected item
    const checkboxes = container.querySelectorAll<HTMLInputElement>(
      '[data-testid^="xr-proposal-item-check-"]',
    );
    expect(checkboxes).toHaveLength(3);
    act(() => {
      checkboxes[0]!.click();
    });

    const applyPartialBtn = container.querySelector(
      '[data-testid="xr-proposal-apply-partial-btn"]',
    ) as HTMLButtonElement;
    expect(applyPartialBtn.textContent).toBe("1개 적용");
    expect(applyPartialBtn.disabled).toBe(false);

    act(() => {
      applyPartialBtn.click();
    });
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");
    expect((published[0]!.command as CommandBatch).commands).toHaveLength(1);
    expect((published[0]!.command as CommandBatch).commands[0]!.type).toBe("move_instance");
  });
});
