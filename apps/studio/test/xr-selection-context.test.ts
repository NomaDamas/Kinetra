import type {
  Instance,
  Material,
  ParamDef,
  PartDef,
  Project,
  Publish,
  Quaternion,
  SnapPoint,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { PROPOSAL_EXPLANATION_LABEL } from "../src/proposal/index.ts";
import { IDENTITY_QUAT } from "../src/viewport/index.ts";
import { XRGrabController } from "../src/xr/grab/index.ts";
import { kinetraPosToXrYUp, SharedSceneAdapter, type XRPoseTransform } from "../src/xr/index.ts";
import {
  buildXRContextualProposal,
  DEFAULT_XR_SELECTION_CONTEXT_CONFIG,
  resolveXRDeicticReference,
  XR_SELECTION_DEFAULT_PROVENANCE,
  XR_SELECTION_EXPLANATION_LABEL,
  XRSelectionContextBridge,
  type XRAgentRequestEnvelope,
  type XRAgentSelectionContext,
  type XRSelectionContextSnapshot,
} from "../src/xr/selection-context/index.ts";
import { XRVoicePTTController, type XRVoiceAgentEnvelope } from "../src/xr/voice/index.ts";
import type { WorkbenchTransform } from "../src/xr/workbench/contract.ts";
import { kinetraPointToStageYUp } from "../src/xr/workbench/math.ts";

const TEST_SRC = { ref: "unit test xr-selection-context fixture (XR-04b)" } as const;

/**
 * Verified reference materials matching `packages/core/src/kinetra_core/material_catalog.json`
 * (cited datasheets, zero fabricated or hardcoded planet/liquid values).
 */
const STEEL_A36: Material = {
  id: "steel-a36",
  name: "Structural steel ASTM A36",
  density: { badge: "cite", source: { ref: "FHWA NHI-15047 Table 3.2.1.2-1" }, value: 7849, unit: "kg/m^3" },
  yield_strength: { badge: "cite", source: { ref: "SSAB ASTM A36 datasheet" }, value: 248_200_000, unit: "Pa" },
  elastic_modulus: { badge: "cite", source: { ref: "FHWA-HIF-16-002 sec. 4.1" }, value: 199_950_000_000, unit: "Pa" },
  friction: { badge: "estimate", source: { ref: "ASM Handbook Vol. 18 Table 1" }, value: 0.23, unit: "1" },
};

const AL6061_T6: Material = {
  id: "al6061-t6",
  name: "Aluminum 6061-T6",
  density: { badge: "cite", source: { ref: "Kaiser Aluminum 6061 Technical Data" }, value: 2700, unit: "kg/m^3" },
  yield_strength: { badge: "cite", source: { ref: "Kaiser Aluminum 6061 Technical Data" }, value: 276_000_000, unit: "Pa" },
  elastic_modulus: { badge: "cite", source: { ref: "Kaiser Aluminum 6061 Technical Data" }, value: 68_950_000_000, unit: "Pa" },
  friction: { badge: "cite", source: { ref: "ASM Handbook Vol. 18 Table 1" }, value: 0.38, unit: "1" },
};

const CFRP_PW: Material = {
  id: "cfrp-8552-as4-pw",
  name: "CFRP (HexPly 8552 / AS4 plain-weave laminate)",
  density: { badge: "cite", source: { ref: "Hexcel HexPly 8552 EU datasheet p.3" }, value: 1570, unit: "kg/m^3" },
  yield_strength: { badge: "cite", source: { ref: "Hexcel HexPly 8552 EU datasheet p.3" }, value: 828_000_000, unit: "Pa" },
  elastic_modulus: { badge: "cite", source: { ref: "Hexcel HexPly 8552 EU datasheet p.3" }, value: 68_000_000_000, unit: "Pa" },
  friction: { badge: "estimate", source: { ref: "Trzepieciński et al. 2026" }, value: 0.44, unit: "1" },
};

const POM_DELRIN: Material = {
  id: "pom-delrin-150",
  name: "POM acetal homopolymer (Delrin 150)",
  density: { badge: "cite", source: { ref: "DuPont Delrin 150 NC010 sheet p.3" }, value: 1420, unit: "kg/m^3" },
  yield_strength: { badge: "cite", source: { ref: "DuPont Delrin 150 NC010 sheet p.1" }, value: 72_000_000, unit: "Pa" },
  elastic_modulus: { badge: "cite", source: { ref: "DuPont Delrin 150 NC010 sheet p.1" }, value: 3_100_000_000, unit: "Pa" },
  friction: { badge: "cite", source: { ref: "ASM Handbook Vol. 18 Table 3" }, value: 0.21, unit: "1" },
};

function makeSnapPoint(id: string, x: number, y: number, z: number): SnapPoint {
  return {
    badge: "declared",
    source: TEST_SRC,
    id,
    kind: "mount",
    accepts: ["mount"],
    position: {
      x: { offset: x, terms: [] },
      y: { offset: y, terms: [] },
      z: { offset: z, terms: [] },
    },
    orientation: IDENTITY_QUAT,
  };
}

function makePlatePart(): PartDef {
  const thicknessParam: ParamDef = {
    name: "thickness",
    unit: "m",
    min: { badge: "default", source: TEST_SRC, value: 0.01, unit: "m" },
    max: { badge: "default", source: TEST_SRC, value: 0.2, unit: "m" },
    default: { badge: "default", source: TEST_SRC, value: 0.08, unit: "m" },
  };
  return {
    id: "plate",
    name: "차체 판",
    parameters: [thicknessParam],
    specs: [],
    snap_points: [makeSnapPoint("center", 0, 0, 0)],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "body",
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
            size_z: { offset: 0, terms: [{ param: "thickness", factor: 1 }] },
          },
        },
      ],
    },
  };
}

function makeWheelPart(): PartDef {
  return {
    id: "wheel",
    name: "바퀴",
    role: "wheel",
    parameters: [],
    specs: [],
    snap_points: [makeSnapPoint("hub", 0, 0, 0)],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "rim",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.15, terms: [] },
            length: { offset: 0.1, terms: [] },
          },
        },
      ],
    },
  };
}

function makeBallastPart(): PartDef {
  const massParam: ParamDef = {
    name: "mass",
    unit: "kg",
    min: { badge: "declared", source: TEST_SRC, value: 0.5, unit: "kg" },
    max: { badge: "declared", source: TEST_SRC, value: 50, unit: "kg" },
    default: { badge: "declared", source: TEST_SRC, value: 10, unit: "kg" },
  };
  return {
    id: "ballast-weight",
    name: "무게추",
    mass_parameter: "mass",
    parameters: [massParam],
    specs: [],
    snap_points: [makeSnapPoint("base", 0, 0, 0)],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "block",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 0.2, terms: [] },
            size_y: { offset: 0.2, terms: [] },
            size_z: { offset: 0.2, terms: [] },
          },
        },
      ],
    },
  };
}

function makeInstance(
  id: string,
  part: string,
  x: number,
  y: number,
  z: number,
  material: string | null,
  orientation: Quaternion = IDENTITY_QUAT,
): Instance {
  return {
    id,
    part,
    parameters: [],
    material,
    pose: {
      badge: "declared",
      source: TEST_SRC,
      position: { x, y, z },
      orientation,
    },
  };
}

function makeTestProject(): Project {
  return {
    design: {
      materials: [STEEL_A36, AL6061_T6, CFRP_PW],
      parts: [makePlatePart(), makeWheelPart(), makeBallastPart()],
      instances: [
        makeInstance("plate-1", "plate", 0, 0, 0.4, "steel-a36"),
        makeInstance("wheel-1", "wheel", 0.9, 0, 0.4, "al6061-t6"),
        makeInstance("ballast-1", "ballast-weight", -0.9, 0, 0.4, null),
      ],
      joints: [
        {
          id: "joint-plate-wheel-1",
          kind: "hinge",
          a: { instance: "plate-1", snap_point: "center" },
          b: { instance: "wheel-1", snap_point: "hub" },
          axis: { badge: "declared", source: TEST_SRC, x: 0, y: 1, z: 0 },
          limits: null,
          break_threshold: null,
        },
      ],
      actuators: [],
      schedule: { entries: [] },
    },
    world: {
      planet: "earth",
      terrain_props: [],
    },
    assumptions: { assumptions: [] },
  };
}

function makePoseYUp(x: number, y: number, z: number): XRPoseTransform {
  return {
    position: { x, y, z },
    orientation: IDENTITY_QUAT,
  };
}

describe("XRSelectionContextBridge (XR-04b, Issue #219)", () => {
  it("exports V5 provenance defaults and structurally forbids always-on listening", () => {
    expect(DEFAULT_XR_SELECTION_CONTEXT_CONFIG.alwaysListeningAllowed).toBe(false);
    expect(XR_SELECTION_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(XR_SELECTION_DEFAULT_PROVENANCE.source.ref).toContain("XR-04b");
    expect(XR_SELECTION_EXPLANATION_LABEL).toBe(PROPOSAL_EXPLANATION_LABEL);
  });

  it("delivers grabbed part context to Inspector, Agent context, and request envelope (DoD #1)", () => {
    const project = makeTestProject();
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-rover",
      initialProject: project,
      initialRevision: 4,
    });
    const grabController = new XRGrabController({ sharedScene });
    const inspectorUpdates: string[] = [];
    const agentUpdates: XRAgentSelectionContext[] = [];

    const bridge = new XRSelectionContextBridge({
      sharedScene,
      grabController,
      declaredBy: "xr-tester",
      onInspectorChange: (payload) => inspectorUpdates.push(payload.heading),
      onAgentContextChange: (ctx) => agentUpdates.push(ctx),
    });

    // Grab `plate-1` with right hand in XR stage space.
    const plateStagePos = kinetraPosToXrYUp({ x: 0, y: 0, z: 0.4 });
    const session = grabController.beginGrab({
      hand: "right",
      inputKind: "hand-pinch",
      pointerStagePoseYUp: makePoseYUp(plateStagePos.x, plateStagePos.y, plateStagePos.z),
      instanceId: "plate-1",
      mode: "direct",
      timeMs: 1000,
    });
    expect(session).not.toBeNull();

    const snap = bridge.currentSnapshot;
    expect(snap.activeModality).toBe("grab");
    expect(snap.activeHand).toBe("right");
    expect(snap.selection.selectedIds).toEqual(["plate-1"]);
    expect(snap.selection.primaryId).toBe("plate-1");
    expect(snap.inspector.kind).toBe("single");
    expect(snap.inspector.primary?.instanceId).toBe("plate-1");
    expect(snap.inspector.heading).toContain("plate-1");
    expect(snap.agent.origin).toBe("xr");
    expect(snap.agent.modality).toBe("grab");
    expect(snap.agent.grabbed_instance_ids).toEqual(["plate-1"]);
    expect(snap.agent.xr_selected_parts).toHaveLength(1);
    expect(snap.agent.xr_selected_parts[0]?.material_id).toBe("steel-a36");
    expect(snap.agent.xr_selected_parts[0]?.material_density_kg_m3).toBe(7849);
    expect(snap.agent.xr_selected_parts[0]?.material_density_badge).toBe("cite");
    expect(snap.agent.xr_selected_parts[0]?.connected_joint_ids).toEqual(["joint-plate-wheel-1"]);
    expect(snap.provenance.badge).toBe("declared");
    expect(snap.provenance.localClientStateOnly).toBe(true);
    expect(inspectorUpdates.length).toBeGreaterThan(0);
    expect(agentUpdates.length).toBeGreaterThan(0);

    const req = bridge.createAgentRequest("이것을 더 가볍게", { timeMs: 1100 });
    expect(req.origin).toBe("xr");
    expect(req.deictic.containsDeictic).toBe(true);
    expect(req.deictic.targetInstanceIds).toEqual(["plate-1"]);
    expect(req.deictic.primaryInstanceId).toBe("plate-1");
    expect(req.deictic.resolutionModality).toBe("grab");
    expect(req.resolvedPrompt).toContain("plate-1");
    expect(req.selectionContext.selected_instance_ids).toEqual(["plate-1"]);

    bridge.dispose();
    grabController.dispose();
  });

  it("supports point-to-select (raycast) with workbench scale/relocation and lock-on-trigger (DoD #1)", () => {
    const project = makeTestProject();
    const workbenchTransform: WorkbenchTransform = {
      positionYUp: { x: 0.2, y: 0.85, z: -1.0 },
      yawRad: 0,
      scale: 0.5,
    };
    const bridge = new XRSelectionContextBridge({
      getProjectContext: () => ({ project, projectId: "proj-wb", baseRevision: 2 }),
      getWorkbenchTransform: () => workbenchTransform,
    });

    // Compute exact stage position of `wheel-1` at (0.9, 0, 0.4) Kinetra +Z-up under scaled workbench.
    const wheelStage = kinetraPointToStageYUp({ x: 0.9, y: 0, z: 0.4 }, workbenchTransform);
    const snap = bridge.stepPoint(
      {
        hand: "right",
        rayStageYUp: {
          origin: { x: wheelStage.x, y: wheelStage.y, z: wheelStage.z + 1.0 },
          direction: { x: 0, y: 0, z: -1 },
        },
      },
      { timeMs: 2000 },
    );

    expect(snap.activeModality).toBe("point");
    expect(snap.activeHand).toBe("right");
    expect(snap.selection.selectedIds).toEqual(["wheel-1"]);
    expect(snap.agent.pointed_instance_id).toBe("wheel-1");
    expect(snap.primaryHit?.distanceStageM).toBeGreaterThan(0);

    // Press select to lock `wheel-1`, then move ray into empty space -> retained as explicit selection.
    bridge.stepPoint(
      {
        hand: "right",
        rayStageYUp: {
          origin: { x: wheelStage.x, y: wheelStage.y, z: wheelStage.z + 1.0 },
          direction: { x: 0, y: 0, z: -1 },
        },
        selectPressed: true,
      },
      { timeMs: 2050 },
    );

    const afterAway = bridge.stepPoint(
      {
        hand: "right",
        rayStageYUp: {
          origin: { x: 0, y: 2.0, z: 0 },
          direction: { x: 0, y: 1, z: 0 },
        },
        selectPressed: false,
      },
      { timeMs: 2100 },
    );
    expect(afterAway.activeModality).toBe("explicit");
    expect(afterAway.selection.selectedIds).toEqual(["wheel-1"]);
  });

  it("supports gaze-to-select dwell promotion before locking target focus", () => {
    const project = makeTestProject();
    const bridge = new XRSelectionContextBridge({
      config: { gazeDwellMs: 250 },
      getProjectContext: () => ({ project, projectId: "proj-gaze", baseRevision: 1 }),
    });

    const ballastStage = kinetraPosToXrYUp({ x: -0.9, y: 0, z: 0.4 });
    const viewerPose = makePoseYUp(ballastStage.x, ballastStage.y, ballastStage.z + 1.5);

    // First sample at t=0: hovered via gaze, not yet locked.
    const t0 = bridge.stepGaze({ viewerPoseYUp: viewerPose }, { timeMs: 1000 });
    expect(t0.gazed?.instanceId).toBe("ballast-1");
    expect(t0.gazed?.locked).toBe(false);
    expect(t0.selection.hoveredId).toBe("ballast-1");
    expect(t0.selection.selectedIds).toEqual([]);

    // Sustained gaze at t=300ms (>= 250ms dwell): promoted to locked gaze selection.
    const t1 = bridge.stepGaze({ viewerPoseYUp: viewerPose }, { timeMs: 1300 });
    expect(t1.gazed?.locked).toBe(true);
    expect(t1.gazed?.dwellMs).toBe(300);
    expect(t1.activeModality).toBe("gaze");
    expect(t1.selection.selectedIds).toEqual(["ballast-1"]);
    expect(t1.agent.gazed_instance_id).toBe("ballast-1");
  });

  it('turns "이것을 더 가볍게" into a validated, non-mutating proposal for the grabbed/pointed part (DoD #2)', () => {
    const project = makeTestProject();
    const originalProjectJson = JSON.stringify(project);

    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-lighter",
      initialProject: project,
      initialRevision: 7,
    });
    const grabController = new XRGrabController({ sharedScene });
    const publishedMessages: Publish[] = [];

    const bridge = new XRSelectionContextBridge({
      sharedScene,
      grabController,
      catalogMaterials: [POM_DELRIN],
      onPublish: (msg) => publishedMessages.push(msg),
    });

    // Grab `plate-1` (steel-a36, density 7849 kg/m^3).
    const plateStage = kinetraPosToXrYUp({ x: 0, y: 0, z: 0.4 });
    grabController.beginGrab({
      hand: "right",
      inputKind: "controller-grip",
      pointerStagePoseYUp: makePoseYUp(plateStage.x, plateStage.y, plateStage.z),
      instanceId: "plate-1",
      timeMs: 3000,
    });

    const proposalResult = bridge.proposeFromRequest("이것을 더 가볍게", { timeMs: 3100 });
    expect(proposalResult.status).toBe("proposed");
    expect(proposalResult.targetInstanceIds).toEqual(["plate-1"]);
    expect(proposalResult.proposal).not.toBeNull();
    expect(proposalResult.ghostDiff).not.toBeNull();

    // Proposal selects lighter material `al6061-t6` (2700 kg/m^3 < 7849 kg/m^3) for `plate-1` ONLY.
    const proposal = proposalResult.proposal!;
    expect(proposal.command).toEqual({
      type: "set_instance_material",
      id: "plate-1",
      material: "al6061-t6",
    });
    expect(proposal.explanation?.is_verdict).toBe(false);
    expect(proposal.explanation?.label).toBe(PROPOSAL_EXPLANATION_LABEL);

    // Ghost diff proves strict mass reduction on `plate-1` without mutating `baseProject` (D1).
    const diff = proposalResult.ghostDiff!;
    expect(diff.modified).toHaveLength(1);
    expect(diff.modified[0]?.id).toBe("plate-1");
    expect(diff.modified[0]?.materialChange).toEqual({
      beforeMaterialId: "steel-a36",
      afterMaterialId: "al6061-t6",
    });
    expect(diff.baseMass).not.toBeNull();
    expect(diff.previewMass).not.toBeNull();
    expect(diff.previewMass!.massKg).toBeLessThan(diff.baseMass!.massKg);

    // Zero Project mutation and zero Core Hub Publish emitted before explicit user accept.
    expect(JSON.stringify(project)).toBe(originalProjectJson);
    expect(publishedMessages).toHaveLength(0);

    // Explicit accept publishes ONE Core Hub `Publish` message with `origin: "xr"`.
    const pub = bridge.publishAcceptedProposal(proposalResult);
    expect(pub.ok).toBe(true);
    expect(pub.publish).not.toBeNull();
    expect(pub.publish?.type).toBe("publish");
    expect(pub.publish?.origin).toBe("xr");
    expect(pub.publish?.base_revision).toBe(7);
    expect(pub.publish?.command).toEqual({
      type: "set_instance_material",
      id: "plate-1",
      material: "al6061-t6",
    });
    expect(publishedMessages).toHaveLength(1);
    expect(bridge.status.publishedCount).toBe(1);

    bridge.dispose();
    grabController.dispose();
  });

  it('adds catalog material atomically in a CommandBatch when making an al6061-t6 or cfrp part lighter', () => {
    const project = makeTestProject();
    // Make `plate-1` already cfrp-8552-as4-pw (lightest in project.design.materials); catalog offers POM_DELRIN.
    const cfrpProject: Project = {
      ...project,
      design: {
        ...project.design,
        instances: (project.design?.instances ?? []).map((i) =>
          i.id === "plate-1" ? { ...i, material: "cfrp-8552-as4-pw" } : i,
        ),
      },
    };

    const bridge = new XRSelectionContextBridge({
      getProjectContext: () => ({ project: cfrpProject, projectId: "proj-cat", baseRevision: 3 }),
      catalogMaterials: [POM_DELRIN],
    });

    bridge.selectInstance("plate-1", { timeMs: 4000 });
    const res = bridge.proposeFromRequest("이것을 더 가볍게", { timeMs: 4050 });
    expect(res.status).toBe("proposed");
    expect(res.proposal?.command.type).toBe("batch");
    if (res.proposal?.command.type === "batch") {
      expect(res.proposal.command.commands[0]?.type).toBe("add_material_def");
      expect(res.proposal.command.commands[1]).toEqual({
        type: "set_instance_material",
        id: "plate-1",
        material: "pom-delrin-150",
      });
    }
    expect(res.ghostDiff!.previewMass!.massKg).toBeLessThan(res.ghostDiff!.baseMass!.massKg);
  });

  it('reduces mass_parameter with V5 declared provenance when making a mass-parameterized part lighter', () => {
    const project = makeTestProject();
    const bridge = new XRSelectionContextBridge({
      getProjectContext: () => ({ project, projectId: "proj-mass", baseRevision: 2 }),
      declaredBy: "xr-operator",
    });

    // Point at `ballast-1` (mass_parameter: "mass", default 10 kg).
    const ballastStage = kinetraPosToXrYUp({ x: -0.9, y: 0, z: 0.4 });
    bridge.stepPoint(
      {
        hand: "left",
        rayStageYUp: {
          origin: { x: ballastStage.x, y: ballastStage.y, z: ballastStage.z + 1.0 },
          direction: { x: 0, y: 0, z: -1 },
        },
      },
      { timeMs: 5000 },
    );

    const res = bridge.proposeFromRequest("이것을 20% 더 가볍게", {
      timeMs: 5100,
      declaredAt: "2026-12-09T00:00:00Z",
    });
    expect(res.status).toBe("proposed");
    expect(res.targetInstanceIds).toEqual(["ballast-1"]);
    expect(res.proposal?.command.type).toBe("set_parameter");
    if (res.proposal?.command.type === "set_parameter") {
      expect(res.proposal.command.instance).toBe("ballast-1");
      expect(res.proposal.command.parameter.name).toBe("mass");
      expect(res.proposal.command.parameter.value).toBe(8);
      expect(res.proposal.command.parameter.unit).toBe("kg");
      expect(res.proposal.command.parameter.badge).toBe("declared");
      expect(res.proposal.command.parameter.source.declared_by).toBe("xr-operator");
      expect(res.proposal.command.parameter.source.declared_at).toBe("2026-12-09T00:00:00Z");
    }
    expect(res.ghostDiff!.previewMass!.massKg).toBeLessThan(res.ghostDiff!.baseMass!.massKg);
  });

  it("integrates end-to-end with XRVoicePTTController (XR-04a -> XR-04b): PTT transcript confirmation feeds contextual proposal", async () => {
    const project = makeTestProject();
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-voice-ctx",
      initialProject: project,
      initialRevision: 9,
    });
    const grabController = new XRGrabController({ sharedScene });
    const proposalsReceived: string[] = [];

    const voiceController = new XRVoicePTTController({
      config: { allowFreeformAgentPrompt: true },
      sharedScene,
      grabController,
      onAgentDispatch: (envelope: XRVoiceAgentEnvelope) => {
        const prop = bridge.proposeFromVoiceEnvelope(envelope, { timeMs: 6200 });
        if (prop.status === "proposed" && prop.proposal) {
          proposalsReceived.push(prop.proposal.id);
        }
      },
    });

    const bridge = new XRSelectionContextBridge({
      sharedScene,
      grabController,
      voiceController,
    });

    // Point at `wheel-1` (al6061-t6) — bridge pushes selectedInstanceId to `voiceController`.
    const wheelStage = kinetraPosToXrYUp({ x: 0.9, y: 0, z: 0.4 });
    bridge.stepPoint(
      {
        hand: "right",
        rayStageYUp: {
          origin: { x: wheelStage.x, y: wheelStage.y, z: wheelStage.z + 1.0 },
          direction: { x: 0, y: 0, z: -1 },
        },
      },
      { timeMs: 6000 },
    );

    // Ingest STT transcript `"이것을 더 가볍게"` into XR-04a PTT confirmation pipeline.
    const staged = voiceController.ingestTranscript(
      { text: "이것을 더 가볍게", language: "ko", durationS: 1.5, model: "local-whisper-small" },
      { timeMs: 6100 },
    );
    expect(staged.phase).toBe("awaiting_confirmation");
    expect(staged.confirmation?.selectedInstanceId).toBe("wheel-1");

    // Nothing proposed or published before explicit user confirmation in XR space.
    expect(proposalsReceived).toHaveLength(0);

    // User confirms recognized transcript -> XR-04b builds contextual proposal for `wheel-1` (al6061-t6 -> cfrp-8552-as4-pw).
    const dispatch = await voiceController.confirm({ timeMs: 6200 });
    expect(dispatch?.ok).toBe(true);
    expect(proposalsReceived).toHaveLength(1);
    expect(bridge.status.lastProposal?.status).toBe("proposed");
    expect(bridge.status.lastProposal?.targetInstanceIds).toEqual(["wheel-1"]);
    expect(bridge.status.lastProposal?.proposal?.command).toEqual({
      type: "set_instance_material",
      id: "wheel-1",
      material: "cfrp-8552-as4-pw",
    });

    bridge.dispose();
    grabController.dispose();
  });

  it("enforces grab > point > gaze priority, two-hand multi-select, missing selection, and forbidden guards", () => {
    const project = makeTestProject();
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-prio",
      initialProject: project,
      initialRevision: 1,
    });
    const grabController = new XRGrabController({ sharedScene });
    const bridge = new XRSelectionContextBridge({ sharedScene, grabController });

    // No selection -> "이것을 더 가볍게" asks user to grab/point a part first.
    const noSel = bridge.proposeFromRequest("이것을 더 가볍게", { timeMs: 7000 });
    expect(noSel.status).toBe("needs_selection");
    expect(noSel.proposal).toBeNull();
    expect(noSel.reasons[0]?.code).toBe("unknown_id");

    // Two-hand grab: right grabs `plate-1`, left grabs `wheel-1` -> both included in selection & proposal.
    const plateStage = kinetraPosToXrYUp({ x: 0, y: 0, z: 0.4 });
    const wheelStage = kinetraPosToXrYUp({ x: 0.9, y: 0, z: 0.4 });
    grabController.beginGrab({
      hand: "right",
      inputKind: "hand-pinch",
      pointerStagePoseYUp: makePoseYUp(plateStage.x, plateStage.y, plateStage.z),
      instanceId: "plate-1",
      timeMs: 7100,
    });
    grabController.beginGrab({
      hand: "left",
      inputKind: "hand-pinch",
      pointerStagePoseYUp: makePoseYUp(wheelStage.x, wheelStage.y, wheelStage.z),
      instanceId: "wheel-1",
      timeMs: 7120,
    });

    // Pointing at `ballast-1` while grabbing does NOT override grab priority.
    const ballastStage = kinetraPosToXrYUp({ x: -0.9, y: 0, z: 0.4 });
    const snap = bridge.stepPoint(
      {
        hand: "right",
        rayStageYUp: {
          origin: { x: ballastStage.x, y: ballastStage.y, z: ballastStage.z + 1.0 },
          direction: { x: 0, y: 0, z: -1 },
        },
      },
      { timeMs: 7150 },
    );
    expect(snap.activeModality).toBe("grab");
    expect(snap.selection.selectedIds).toEqual(["plate-1", "wheel-1"]);
    expect(snap.inspector.kind).toBe("multi");
    expect(snap.inspector.count).toBe(2);

    // Forbidden tampering request is rejected even with valid selection.
    const forbidden = bridge.proposeFromRequest("중력 값을 바꿔 줘", { timeMs: 7200 });
    expect(forbidden.status).toBe("rejected");
    expect(forbidden.reasons[0]?.code).toBe("forbidden");
    expect(forbidden.proposal).toBeNull();

    // Standalone helper check: resolveXRDeicticReference & buildXRContextualProposal handle explicit IDs.
    const deictic = resolveXRDeicticReference({
      text: "wheel-1 탄소섬유로 바꿔 줘",
      snapshot: snap,
      project,
    });
    expect(deictic.targetInstanceIds).toEqual(["wheel-1"]);
    expect(deictic.intent).toBe("set_material");
    expect(deictic.requestedMaterialId).toBe("cfrp-8552-as4-pw");

    const env: XRAgentRequestEnvelope = bridge.createAgentRequest("wheel-1 탄소섬유로 바꿔 줘", {
      timeMs: 7250,
    });
    const built = buildXRContextualProposal({
      requestEnvelope: env,
      baseProject: project,
      proposalId: "xr-prop-manual",
    });
    expect(built.status).toBe("proposed");
    expect(built.proposal?.command).toEqual({
      type: "set_instance_material",
      id: "wheel-1",
      material: "cfrp-8552-as4-pw",
    });

    // Reconcile drops removed instances cleanly.
    const shrunkProject: Project = {
      ...project,
      design: {
        ...project.design,
        instances: (project.design?.instances ?? []).filter((i) => i.id !== "wheel-1"),
      },
    };
    const reconciled: XRSelectionContextSnapshot = bridge.reconcileProject({
      project: shrunkProject,
      timeMs: 7300,
    });
    expect(reconciled.selection.selectedIds).toEqual(["plate-1"]);

    bridge.dispose();
    grabController.dispose();
  });
});
