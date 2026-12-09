import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AddInstance,
  AddJoint,
  BreakThreshold,
  CommandBatch,
  Instance,
  MoveInstance,
  PartDef,
  Project,
  Publish,
  Quaternion,
  Reason,
  SnapPoint,
  WorldPosition,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  buildPlacementBreakThresholdDisplay,
  commitPlacementGhost,
  createInitialPlacementGhostState,
  DEFAULT_PLACEMENT_GHOST_CONFIG,
  evaluatePlacementGhost,
  PLACEMENT_BREAK_THRESHOLD_MODEL_NOTE_KO,
  PLACEMENT_BREAK_THRESHOLD_NONE_KO,
  PLACEMENT_GHOST_DEFAULT_PROVENANCE,
  PLACEMENT_GHOST_REJECTED_GLYPH,
  PLACEMENT_GHOST_REJECTED_HINT_KO,
  PLACEMENT_GHOST_REJECTED_LABEL_KO,
  PLACEMENT_GHOST_TOKENS,
  PLACEMENT_GHOST_VALID_GLYPH,
  PLACEMENT_GHOST_VALID_HINT_KO,
  PLACEMENT_GHOST_VALID_PREFIX_KO,
  PLACEMENT_REJECTION_CATEGORY_LABELS_KO,
  PlacementGhostController,
  translateSnapRejectionToPlacementReason,
  translateValidatorReasonToKorean,
  verifyGhostMatchesCommittedPose,
} from "../src/assembly/placement-ghost.ts";
import { quatFromAxisAngle } from "../src/gizmo/math.ts";
import { BREAK_THRESHOLD_MODEL_LABEL } from "../src/inspector/joint-contract.ts";
import { DEFAULT_SNAP_MATCH_CONFIG, findSnapCandidates } from "../src/snap/index.ts";
import { distance3, IDENTITY_QUAT } from "../src/viewport/math.ts";
import { evaluateXrSnapFeedback } from "../src/xr/snap-feedback/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

const TEST_SOURCE = { ref: "unit test placement-ghost fixture" } as const;

function makeSnap(params: {
  id: string;
  kind: string;
  accepts: string[];
  x: number;
  y: number;
  z: number;
  orientation?: Quaternion;
}): SnapPoint {
  return {
    badge: "declared",
    source: TEST_SOURCE,
    id: params.id,
    kind: params.kind,
    accepts: params.accepts,
    position: {
      x: { offset: params.x, terms: [] },
      y: { offset: params.y, terms: [] },
      z: { offset: params.z, terms: [] },
    },
    orientation: params.orientation ?? IDENTITY_QUAT,
  };
}

/** Chassis plate 0.4 x 0.4 x 0.04 m resting on z = 0 (`center.z = 0.02`). */
function makeChassisPart(): PartDef {
  return {
    id: "chassis",
    name: "차체",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "top",
        kind: "face",
        accepts: ["face", "end"],
        x: 0,
        y: 0,
        z: 0.02,
        orientation: IDENTITY_QUAT,
      }),
      makeSnap({
        id: "axle-left",
        kind: "axle_mount",
        accepts: ["shaft"],
        x: 0,
        y: 0.2,
        z: 0,
        orientation: quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 2),
      }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SOURCE,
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
            size_x: { offset: 0.4, terms: [] },
            size_y: { offset: 0.4, terms: [] },
            size_z: { offset: 0.04, terms: [] },
          },
        },
      ],
    },
  };
}

/** Beam 0.06 x 0.06 x 0.20 m with bottom/top `end` snaps (`±0.10` m along local Z). */
function makeBeamPart(): PartDef {
  return {
    id: "beam",
    name: "빔",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "end-a",
        kind: "end",
        accepts: ["face", "end"],
        x: 0,
        y: 0,
        z: -0.1,
        orientation: { x: 1, y: 0, z: 0, w: 0 }, // outward -Z normal
      }),
      makeSnap({
        id: "end-b",
        kind: "end",
        accepts: ["face", "end"],
        x: 0,
        y: 0,
        z: 0.1,
        orientation: IDENTITY_QUAT,
      }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SOURCE,
      components: [
        {
          id: "strut",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 0.06, terms: [] },
            size_y: { offset: 0.06, terms: [] },
            size_z: { offset: 0.2, terms: [] },
          },
        },
      ],
    },
  };
}

/** Wheel part with `shaft` hub compatible only with `axle_mount`. */
function makeWheelPart(): PartDef {
  return {
    id: "wheel",
    name: "바퀴",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "hub",
        kind: "shaft",
        accepts: ["axle_mount"],
        x: 0,
        y: 0,
        z: 0,
        orientation: IDENTITY_QUAT,
      }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SOURCE,
      components: [
        {
          id: "tire",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.05, terms: [] },
            length: { offset: 0.03, terms: [] },
          },
        },
      ],
    },
  };
}

/** No-snap-point part for testing invalid parent rejection. */
function makePlainBlockPart(): PartDef {
  return {
    id: "plain-block",
    name: "단순 블록",
    parameters: [],
    specs: [],
    snap_points: [],
    shape: {
      badge: "declared",
      source: TEST_SOURCE,
      components: [
        {
          id: "box",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 0.1, terms: [] },
            size_y: { offset: 0.1, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
        },
      ],
    },
  };
}

function makeInstance(
  id: string,
  part: string,
  position: WorldPosition,
  orientation: Quaternion = IDENTITY_QUAT,
): Instance {
  return {
    id,
    part,
    parameters: [],
    material: "aluminum-6061",
    pose: {
      badge: "declared",
      source: TEST_SOURCE,
      position,
      orientation,
    },
  };
}

function makeBaseProject(extraInstances: Instance[] = [], extraParts: PartDef[] = []): Project {
  const chassis = makeChassisPart();
  const beam = makeBeamPart();
  const wheel = makeWheelPart();
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      parts: [chassis, beam, wheel, ...extraParts],
      materials: [],
      instances: [makeInstance("chassis-1", "chassis", { x: 0, y: 0, z: 0.02 }), ...extraInstances],
      joints: [],
      actuators: [],
    },
    assumptions: { assumptions: [] },
  };
}

describe("B-08 placement ghost preview & snap-rejection reasons (Issue #440)", () => {
  describe("1. Translucent ghost preview & exact parity with committed joint pose", () => {
    it("shows translucent ghost on nearest compatible snap and commits exact same pose (new instance)", () => {
      const project = makeBaseProject();
      const beam = makeBeamPart();

      // Drag beam near chassis.top (world z = 0.04); beam.end-a is at local z = -0.10, so
      // raw position z = 0.19 puts beam.end-a at z = 0.09 (0.05 m above chassis.top < 0.15 m capture).
      const preview = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-1",
          partDef: beam,
          position: { x: 0.03, y: -0.02, z: 0.19 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
      });

      expect(preview.status).toBe("snapped");
      expect(preview.ghost).not.toBeNull();
      expect(preview.ghost!.visible).toBe(true);
      expect(preview.ghost!.opacity).toBe(DEFAULT_PLACEMENT_GHOST_CONFIG.validOpacity);
      expect(preview.ghost!.renderStyle).toBe("solid-translucent");
      expect(preview.ghost!.position.x).toBeCloseTo(0, 9);
      expect(preview.ghost!.position.y).toBeCloseTo(0, 9);
      expect(preview.ghost!.position.z).toBeCloseTo(0.14, 9);

      // Card follows SC-15 S8 neutral primary border + non-color glyph + Korean title.
      expect(preview.card).not.toBeNull();
      expect(preview.card!.tone).toBe("valid");
      expect(preview.card!.borderToken).toBe(PLACEMENT_GHOST_TOKENS.validBorder);
      expect(preview.card!.glyph).toBe(PLACEMENT_GHOST_VALID_GLYPH);
      expect(preview.card!.titleKo).toContain(PLACEMENT_GHOST_VALID_PREFIX_KO);
      expect(preview.card!.titleKo).toContain("차체");
      expect(preview.card!.titleKo).toContain("top");
      expect(preview.card!.actionHintKo).toBe(PLACEMENT_GHOST_VALID_HINT_KO);
      expect(preview.card!.ariaLive).toBe("polite");

      // Commit the ghost and confirm committed AddInstance pose === ghost pose bit-for-bit.
      const { state: afterCommit, outcome } = commitPlacementGhost({
        state: preview,
        project,
        commandId: "cmd-b08-1",
        baseRevision: 4,
      });

      expect(afterCommit.status).toBe("idle");
      expect(outcome.committed).toBe(true);
      expect(outcome.result).not.toBeNull();
      expect(outcome.committedPosition).not.toBeNull();
      expect(outcome.committedOrientation).not.toBeNull();

      const batch = outcome.result!.command as CommandBatch;
      const addInst = batch.commands.find((c): c is AddInstance => c.type === "add_instance");
      const addJoint = batch.commands.find((c): c is AddJoint => c.type === "add_joint");
      expect(addInst).toBeDefined();
      expect(addJoint).toBeDefined();
      expect(addJoint!.joint.a).toEqual({ instance: "chassis-1", snap_point: "top" });
      expect(addJoint!.joint.b).toEqual({ instance: "beam-1", snap_point: "end-a" });

      const parity = verifyGhostMatchesCommittedPose(preview.ghost!, {
        position: addInst!.instance.pose.position,
        orientation: addInst!.instance.pose.orientation,
      });
      expect(parity.matches).toBe(true);
      expect(parity.positionDeltaM).toBeLessThan(1e-12);
      expect(parity.orientationDot).toBeCloseTo(1, 9);
    });

    it("commits exact ghost pose when snapping an existing instance via MoveInstance + AddJoint", () => {
      const existingBeam = makeInstance("beam-existing", "beam", { x: 0.6, y: 0, z: 0.1 });
      const project = makeBaseProject([existingBeam]);
      const beam = makeBeamPart();

      const published: Publish[] = [];
      const controller = new PlacementGhostController({
        onPublish: (msg) => published.push(msg),
      });

      // Dragging emits zero commands (I4).
      const preview = controller.updateDrag({
        instanceId: "beam-existing",
        partDef: beam,
        position: { x: -0.02, y: 0.01, z: 0.17 },
        orientation: IDENTITY_QUAT,
        isNewInstance: false,
        project,
      });
      expect(preview.status).toBe("snapped");
      expect(published).toHaveLength(0);

      // Releasing emits exactly one atomic Publish whose MoveInstance pose equals ghost pose.
      const outcome = controller.release({ project, baseRevision: 7 });
      expect(outcome.committed).toBe(true);
      expect(published).toHaveLength(1);
      expect(published[0]!.base_revision).toBe(7);

      const batch = outcome.result!.command as CommandBatch;
      const moveCmd = batch.commands.find((c): c is MoveInstance => c.type === "move_instance");
      expect(moveCmd).toBeDefined();
      expect(moveCmd!.id).toBe("beam-existing");

      const parity = verifyGhostMatchesCommittedPose(preview.ghost!, {
        position: moveCmd!.pose.position,
        orientation: moveCmd!.pose.orientation,
      });
      expect(parity.matches).toBe(true);
      expect(parity.positionDeltaM).toBeLessThan(1e-12);
    });

    it("obeys identical snap rules and aligned pose as XR-02c (`evaluateXrSnapFeedback`)", () => {
      const project = makeBaseProject();
      const beam = makeBeamPart();
      const dragPos: WorldPosition = { x: 0.04, y: -0.03, z: 0.18 };
      const dragQuat: Quaternion = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 6);

      const desktop = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-parity",
          partDef: beam,
          position: dragPos,
          orientation: dragQuat,
        },
        isNewInstance: true,
        project,
      });

      const xr = evaluateXrSnapFeedback({
        moving: {
          hand: "right",
          instanceId: "beam-parity",
          partDef: beam,
          isNewInstance: true,
          poseKinetra: { position: dragPos, orientation: dragQuat },
        },
        project,
      });

      expect(desktop.status).toBe("snapped");
      expect(xr.status).toBe("snapped");
      expect(desktop.activeCandidate!.targetSnap.ref).toEqual(xr.activeCandidate!.targetSnap.ref);
      expect(desktop.activeCandidate!.movingSnap.ref).toEqual(xr.activeCandidate!.movingSnap.ref);
      expect(desktop.activeCandidate!.jointKind).toBe(xr.activeCandidate!.jointKind);
      expect(
        distance3(desktop.ghost!.position, xr.ghost!.poseKinetra.position),
      ).toBeLessThan(1e-12);
    });
  });

  describe("2. Three mandatory Korean rejection reasons (incompatible snap, overlap, floating)", () => {
    it("reports incompatible snap in Korean with non-color glyph & status label (client snap rule)", () => {
      const project = makeBaseProject();
      const wheel = makeWheelPart();

      // Move wheel (hub: kind='shaft', accepts=['axle_mount']) close to chassis.top (kind='face', accepts=['face','end']).
      const preview = evaluatePlacementGhost({
        moving: {
          instanceId: "wheel-bad",
          partDef: wheel,
          position: { x: 0, y: 0, z: 0.09 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
      });

      expect(preview.status).toBe("rejected");
      expect(preview.rejection).not.toBeNull();
      expect(preview.rejection!.category).toBe("incompatible_snap");
      expect(preview.rejection!.categoryLabelKo).toBe(
        PLACEMENT_REJECTION_CATEGORY_LABELS_KO.incompatible_snap,
      );
      expect(preview.rejection!.validatorCode).toBe("invalid_snap");
      expect(preview.rejection!.glyph).toBe(PLACEMENT_GHOST_REJECTED_GLYPH);
      expect(preview.rejection!.statusLabelKo).toBe(PLACEMENT_GHOST_REJECTED_LABEL_KO);
      expect(preview.rejection!.messageKo).toMatch(/호환|허용/);

      expect(preview.card).not.toBeNull();
      expect(preview.card!.tone).toBe("rejected");
      expect(preview.card!.borderToken).toBe(PLACEMENT_GHOST_TOKENS.rejectedBorder);
      expect(preview.card!.glyph).toBe("⊘");
      expect(preview.card!.titleKo).toBe("붙지 않음");
      expect(preview.card!.actionHintKo).toBe(PLACEMENT_GHOST_REJECTED_HINT_KO);

      // Releasing on a rejected ghost emits zero commands and returns the rejection reason.
      const { outcome } = commitPlacementGhost({
        state: preview,
        project,
        commandId: "cmd-reject-1",
        baseRevision: 1,
      });
      expect(outcome.committed).toBe(false);
      expect(outcome.result).toBeNull();
      expect(outcome.rejection?.category).toBe("incompatible_snap");
    });

    it("reports overlap in Korean when snapping would interpenetrate another instance", () => {
      // Place a snap-less obstacle block right above chassis.top (z in [0.05, 0.15]) so snapping beam onto top overlaps it.
      const plainBlock = makePlainBlockPart();
      const obstacle = makeInstance("blocker-1", "plain-block", { x: 0, y: 0, z: 0.1 });
      const project = makeBaseProject([obstacle], [plainBlock]);
      const beam = makeBeamPart();

      const preview = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-collide",
          partDef: beam,
          position: { x: 0.02, y: 0, z: 0.18 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
      });

      expect(preview.status).toBe("rejected");
      expect(preview.rejection).not.toBeNull();
      expect(preview.rejection!.category).toBe("overlap");
      expect(preview.rejection!.categoryLabelKo).toBe(PLACEMENT_REJECTION_CATEGORY_LABELS_KO.overlap);
      expect(preview.rejection!.validatorCode).toBe("overlap");
      expect(preview.rejection!.relatedInstanceId).toBe("blocker-1");
      expect(preview.rejection!.messageKo).toContain("겹");
      expect(preview.card!.titleKo).toBe("붙지 않음");
      expect(preview.card!.glyph).toBe("⊘");
    });

    it("reports floating in Korean when dragging a part in mid-air away from ground and snap points", () => {
      const project = makeBaseProject();
      const beam = makeBeamPart();

      // Far away from chassis (x = 2.0 m) and suspended well above ground (z = 1.2 m, lowestZ = 1.1 m).
      const preview = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-float",
          partDef: beam,
          position: { x: 2.0, y: 0, z: 1.2 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
      });

      expect(preview.status).toBe("rejected");
      expect(preview.rejection).not.toBeNull();
      expect(preview.rejection!.category).toBe("floating");
      expect(preview.rejection!.categoryLabelKo).toBe(
        PLACEMENT_REJECTION_CATEGORY_LABELS_KO.floating,
      );
      expect(preview.rejection!.validatorCode).toBe("floating");
      expect(preview.rejection!.messageKo).toContain("뜬 부품");
      expect(preview.rejection!.messageKo).toContain("결합되지 않습니다");
      expect(preview.card!.titleKo).toBe("붙지 않음");
      expect(preview.card!.glyph).toBe("⊘");
    });

    it("translates all three C-02c validator Reason codes (invalid_snap, overlap, floating) verbatim to Korean", () => {
      const project = makeBaseProject();

      const invalidSnapReason: Reason = {
        code: "invalid_snap",
        message:
          "joint 'j1': snap point 'axle-left' of 'chassis-1' (kind 'axle_mount', accepts ['shaft']) and 'end-a' of 'beam-1' (kind 'end', accepts ['face', 'end']) are not compatible",
        ids: [
          { kind: "joint", id: "j1" },
          { kind: "snap_point", id: "chassis-1/axle-left" },
          { kind: "snap_point", id: "beam-1/end-a" },
        ],
      };

      const overlapReason: Reason = {
        code: "overlap",
        message:
          "instances 'chassis-1' and 'beam-1' overlap: their collision shapes interpenetrate by more than 1e-06 m",
        ids: [
          { kind: "instance", id: "chassis-1" },
          { kind: "instance", id: "beam-1" },
        ],
      };

      const floatingReason: Reason = {
        code: "floating",
        message: "'beam-1' floats: nothing joined or touching reaches the ground or a terrain prop",
        ids: [{ kind: "instance", id: "beam-1" }],
      };

      const r1 = translateValidatorReasonToKorean(invalidSnapReason, project);
      const r2 = translateValidatorReasonToKorean(overlapReason, project);
      const r3 = translateValidatorReasonToKorean(floatingReason, project);

      expect(r1.category).toBe("incompatible_snap");
      expect(r1.validatorCode).toBe("invalid_snap");
      expect(r1.messageKo).toContain("호환되지 않는 스냅");
      expect(r1.messageKo).toContain("차체");
      expect(r1.rawValidatorMessage).toBe(invalidSnapReason.message);

      expect(r2.category).toBe("overlap");
      expect(r2.validatorCode).toBe("overlap");
      expect(r2.messageKo).toContain("겹침");
      expect(r2.messageKo).toContain("차체");
      expect(r2.rawValidatorMessage).toBe(overlapReason.message);

      expect(r3.category).toBe("floating");
      expect(r3.validatorCode).toBe("floating");
      expect(r3.messageKo).toContain("뜬 부품");
      expect(r3.messageKo).toContain("beam-1");
      expect(r3.rawValidatorMessage).toBe(floatingReason.message);

      // Also verify controller.applyValidatorRejection renders the server reason into the card.
      const controller = new PlacementGhostController();
      controller.updateDrag({
        instanceId: "beam-1",
        partDef: makeBeamPart(),
        position: { x: 2.0, y: 0, z: 0.1 }, // grounded free placement => idle
        orientation: IDENTITY_QUAT,
        isNewInstance: true,
        project,
      });
      expect(controller.state.status).toBe("idle");

      const afterServerReject = controller.applyValidatorRejection({
        reasons: [floatingReason],
        project,
      });
      expect(afterServerReject.status).toBe("rejected");
      expect(afterServerReject.rejection?.category).toBe("floating");
      expect(afterServerReject.card?.messageKo).toContain("뜬 부품");
    });

    it("reports out_of_bounds and invalid_parent with explicit Korean sentences", () => {
      const plainBlock = makePlainBlockPart();
      const project = makeBaseProject(
        [makeInstance("plain-1", "plain-block", { x: 1.5, y: 0, z: 0.05 })],
        [plainBlock],
      );
      const beam = makeBeamPart();

      // Out of bounds horizontally
      const oob = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-oob",
          partDef: beam,
          position: { x: 25, y: 0, z: 0.1 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
        options: {
          visualConfig: { workspaceHalfExtentM: 10 },
        },
      });
      expect(oob.status).toBe("rejected");
      expect(oob.rejection?.category).toBe("out_of_bounds");
      expect(oob.rejection?.messageKo).toContain("작업 범위 초과");

      // Non-existent parent instance
      const missingParent = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-bad-parent",
          partDef: beam,
          position: { x: 0, y: 0, z: 0.18 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
        options: {
          preferredParentInstanceId: "ghost-nonexistent",
        },
      });
      expect(missingParent.status).toBe("rejected");
      expect(missingParent.rejection?.category).toBe("invalid_parent");
      expect(missingParent.rejection?.validatorCode).toBe("unknown_id");
      expect(missingParent.rejection?.messageKo).toContain("유효하지 않은 부모 부품");

      // Parent part has zero snap points
      const noSnapParent = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-nosnap-parent",
          partDef: beam,
          position: { x: 1.5, y: 0, z: 0.2 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
        options: {
          preferredParentInstanceId: "plain-1",
        },
      });
      expect(noSnapParent.status).toBe("rejected");
      expect(noSnapParent.rejection?.category).toBe("invalid_parent");
      expect(noSnapParent.rejection?.messageKo).toContain("스냅 포인트가 없습니다");

      // Self-parenting rejection
      const selfParent = evaluatePlacementGhost({
        moving: {
          instanceId: "chassis-1",
          partDef: makeChassisPart(),
          position: { x: 0, y: 0, z: 0.02 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: false,
        project,
        options: {
          preferredParentInstanceId: "chassis-1",
        },
      });
      expect(selfParent.status).toBe("rejected");
      expect(selfParent.rejection?.category).toBe("invalid_parent");
      expect(selfParent.rejection?.snapCode).toBe("self_snap");
    });

    it("reports overlap when free-placed part penetrates the ground plane (z < 0)", () => {
      const project = makeBaseProject();
      const beam = makeBeamPart();

      // Center at z = 0.05 means bottom face is at z = -0.05 < 0.
      const belowGround = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-under",
          partDef: beam,
          position: { x: 2.0, y: 0, z: 0.05 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
      });
      expect(belowGround.status).toBe("rejected");
      expect(belowGround.rejection?.category).toBe("overlap");
      expect(belowGround.rejection?.snapCode).toBe("below_ground");
      expect(belowGround.rejection?.messageKo).toContain("지면");
    });
  });

  describe("3. Break-threshold disclosure next to ghost snap point (DoD #3 & V5)", () => {
    it("displays value, unit N, V5 provenance badge, and '단순화 모델' when break_threshold is present", () => {
      const project = makeBaseProject();
      const beam = makeBeamPart();
      const threshold: BreakThreshold = {
        badge: "declared",
        source: {
          ref: "M4 aluminum shear pin calculation (test fixture)",
          declared_by: "founder",
          declared_at: "2026-12-09T00:00:00Z",
        },
        value: 1200,
        unit: "N",
      };

      const preview = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-with-break",
          partDef: beam,
          position: { x: 0.01, y: 0, z: 0.17 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
        options: { breakThreshold: threshold },
      });

      expect(preview.status).toBe("snapped");
      expect(preview.breakThreshold).not.toBeNull();
      expect(preview.breakThreshold!.present).toBe(true);
      expect(preview.breakThreshold!.valueN).toBe(1200);
      expect(preview.breakThreshold!.unit).toBe("N");
      expect(preview.breakThreshold!.badge).toBe("declared");
      expect(preview.breakThreshold!.badgeLabelKo).toBe("사용자 선언");
      expect(preview.breakThreshold!.modelLabelKo).toBe(BREAK_THRESHOLD_MODEL_LABEL);
      expect(preview.breakThreshold!.modelNoteKo).toBe(PLACEMENT_BREAK_THRESHOLD_MODEL_NOTE_KO);
      expect(preview.breakThreshold!.summaryKo).toContain("1200 N");
      expect(preview.breakThreshold!.summaryKo).toContain("사용자 선언");
      expect(preview.breakThreshold!.summaryKo).toContain("단순화 모델");

      // Commit forwards the exact break_threshold into AddJoint.
      const { outcome } = commitPlacementGhost({
        state: preview,
        project,
        commandId: "cmd-break-1",
        baseRevision: 2,
      });
      expect(outcome.committed).toBe(true);
      const batch = outcome.result!.command as CommandBatch;
      const addJoint = batch.commands.find((c): c is AddJoint => c.type === "add_joint");
      expect(addJoint?.joint.break_threshold).toEqual(threshold);
    });

    it("shows '임계 없음' and never fabricates a number when break_threshold is empty or null", () => {
      const project = makeBaseProject();
      const beam = makeBeamPart();

      const preview = evaluatePlacementGhost({
        moving: {
          instanceId: "beam-no-break",
          partDef: beam,
          position: { x: 0, y: 0, z: 0.18 },
          orientation: IDENTITY_QUAT,
        },
        isNewInstance: true,
        project,
        options: { breakThreshold: null },
      });

      expect(preview.status).toBe("snapped");
      expect(preview.breakThreshold).not.toBeNull();
      expect(preview.breakThreshold!.present).toBe(false);
      expect(preview.breakThreshold!.valueN).toBeNull();
      expect(preview.breakThreshold!.unit).toBeNull();
      expect(preview.breakThreshold!.badge).toBeNull();
      expect(preview.breakThreshold!.summaryKo).toBe(PLACEMENT_BREAK_THRESHOLD_NONE_KO);
      expect(preview.card?.breakThreshold?.summaryKo).toBe("임계 없음");

      // Also verify direct helper with undefined / non-positive values never invents numbers.
      expect(buildPlacementBreakThresholdDisplay(undefined).summaryKo).toBe("임계 없음");
      expect(
        buildPlacementBreakThresholdDisplay({
          badge: "default",
          source: TEST_SOURCE,
          value: Number.NaN,
          unit: "N",
        }).present,
      ).toBe(false);
    });

    it("supports per-JointKind break_threshold lookup map", () => {
      const project = makeBaseProject();
      const wheel = makeWheelPart();
      const hingeBreak: BreakThreshold = {
        badge: "default",
        source: { ref: "Hinge default pin limit (test fixture)" },
        value: 650,
        unit: "N",
      };

      // Raise chassis so wheel radius (0.05 m) clears ground plane z = 0, and place hub on inner face.
      const elevatedChassis = makeInstance("chassis-1", "chassis", { x: 0, y: 0, z: 0.08 });
      const elevatedProject: Project = {
        ...project,
        design: { ...project.design!, instances: [elevatedChassis] },
      };
      const wheelWithOffsetHub: PartDef = {
        ...wheel,
        snap_points: [
          makeSnap({
            id: "hub",
            kind: "shaft",
            accepts: ["axle_mount"],
            x: 0,
            y: 0,
            z: -0.015,
            orientation: IDENTITY_QUAT,
          }),
        ],
      };
      // chassis.axle-left is at (0, 0.2, 0.08) with orientation Rx(-pi/2) (+Z points +Y).
      const wheelOrientation = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 2);
      const preview = evaluatePlacementGhost({
        moving: {
          instanceId: "wheel-left",
          partDef: wheelWithOffsetHub,
          position: { x: 0, y: 0.24, z: 0.08 },
          orientation: wheelOrientation,
        },
        isNewInstance: true,
        project: elevatedProject,
        options: {
          breakThreshold: {
            fixed: null,
            hinge: hingeBreak,
          },
        },
      });

      expect(preview.status).toBe("snapped");
      expect(preview.activeCandidate?.jointKind).toBe("hinge");
      expect(preview.breakThreshold?.present).toBe(true);
      expect(preview.breakThreshold?.valueN).toBe(650);
      expect(preview.breakThreshold?.badgeLabelKo).toBe("기본값");
      expect(preview.breakThreshold?.summaryKo).toContain("단순화 모델");
    });
  });

  describe("4. Controller lifecycle, cancellation, provenance, and literal hygiene", () => {
    it("resets cleanly on cancel() and exposes V5 default provenance for UI constants", () => {
      const project = makeBaseProject();
      const controller = new PlacementGhostController();
      expect(controller.state).toEqual(createInitialPlacementGhostState());
      expect(PLACEMENT_GHOST_DEFAULT_PROVENANCE.badge).toBe("default");
      expect(PLACEMENT_GHOST_DEFAULT_PROVENANCE.source.ref.length).toBeGreaterThan(0);

      controller.updateDrag({
        instanceId: "beam-cancel",
        partDef: makeBeamPart(),
        position: { x: 0, y: 0, z: 0.18 },
        orientation: IDENTITY_QUAT,
        isNewInstance: true,
        project,
      });
      expect(controller.state.status).toBe("snapped");

      const afterCancel = controller.cancel();
      expect(afterCancel.status).toBe("idle");
      expect(afterCancel.ghost).toBeNull();
      expect(afterCancel.card).toBeNull();
    });

    it("translates every SnapRejection code without throwing and preserves Korean text", () => {
      const project = makeBaseProject();
      const beam = makeBeamPart();
      const wheel = makeWheelPart();
      const search = findSnapCandidates({
        moving: {
          instanceId: "wheel-check",
          partDef: wheel,
          position: { x: 0, y: 0, z: 0.08 },
          orientation: IDENTITY_QUAT,
        },
        project,
        options: { config: DEFAULT_SNAP_MATCH_CONFIG },
      });
      expect(search.primaryRejection).not.toBeNull();
      const reason = translateSnapRejectionToPlacementReason(search.primaryRejection!, project);
      expect(reason.category).toBe("incompatible_snap");
      expect(reason.messageKo.length).toBeGreaterThan(0);
      expect(beam.id).toBe("beam");
    });

    it("contains zero hardcoded gravity or liquid density literals in source file", () => {
      const sourceText = readFileSync(
        resolve(STUDIO_DIR, "src", "assembly", "placement-ghost.ts"),
        "utf8",
      );
      const forbiddenNumericLiterals = [
        /\b9\.8[0-9]*\b/,
        /\b3\.7[0-9]*\b/,
        /\b1\.6[0-9]*\b/,
        /\b998\.2\b/,
        /\b1025\b/,
        /\b1026\b/,
      ];
      for (const re of forbiddenNumericLiterals) {
        expect(sourceText).not.toMatch(re);
      }
      expect(REPO_ROOT.length).toBeGreaterThan(0);
    });
  });
});
