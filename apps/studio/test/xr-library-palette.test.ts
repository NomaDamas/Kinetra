import type {
  CommandBatch,
  EditCommand,
  PartDef,
  Project,
  Publish,
  SnapPoint,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_MATERIAL_CATALOG,
  BUILTIN_PART_DEFS,
  BUILTIN_PART_LIBRARY_ENTRIES,
  PART_CATEGORIES,
} from "../src/library/catalog.ts";
import { SavedAssemblies } from "../src/library/saved-assemblies.ts";
import { IDENTITY_QUAT } from "../src/viewport/math.ts";
import { SharedSceneAdapter, type XRPoseTransform } from "../src/xr/index.ts";
import {
  DEFAULT_XR_PALETTE_CONFIG,
  FORBIDDEN_XR_PALETTE_PHRASES,
  SC11_XR_PALETTE_METRICS,
  XR_PALETTE_DEFAULT_PROVENANCE,
  XR_PALETTE_UI_PROVENANCE,
  XRLibraryPalette,
  XRLibraryPaletteController,
  buildXrPalettePlacePartPublish,
  computeFloatingPalettePoseYUp,
  computePaletteGridSlots,
  computeWristPalettePoseYUp,
  hitTestPaletteGrid,
  isPointInPaletteReturnZone,
  panelLocalPointToStageYUp,
  stagePointToPanelLocalM,
} from "../src/xr/palette/index.ts";
import { XRWorkbenchController } from "../src/xr/workbench/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_SRC = { ref: "unit test xr-library-palette fixture" } as const;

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

function makeFixtureProject(): Project {
  const platePart = BUILTIN_PART_DEFS.find((p) => p.id === "plate")!;
  const al6061 = BUILTIN_MATERIAL_CATALOG.find((m) => m.id === "al6061-t6")!.material;

  const customBasePart: PartDef = {
    id: "base-mount",
    name: "베이스 마운트",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({
        id: "top-mount",
        kind: "face",
        accepts: ["mount", "face", "end"],
        x: 0,
        y: 0,
        z: 0.05,
      }),
    ],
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
            size_x: { offset: 0.4, terms: [] },
            size_y: { offset: 0.4, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
        },
      ],
    },
  };

  return {
    schema_version: 1,
    id: "proj-xr-palette",
    name: "XR Palette Test Project",
    world: {
      planet: "earth",
      ground: {
        kind: "flat",
        friction: { badge: "default", source: TEST_SRC, value: 0.7, unit: "1" },
      },
    },
    design: {
      parts: [customBasePart, platePart],
      materials: [al6061],
      instances: [
        {
          id: "base-1",
          part: "base-mount",
          parameters: [],
          material: "al6061-t6",
          pose: {
            badge: "declared",
            source: TEST_SRC,
            position: { x: 0, y: 0, z: 0.05 },
            orientation: IDENTITY_QUAT,
          },
        },
        {
          id: "plate-1",
          part: "plate",
          parameters: [],
          material: "al6061-t6",
          pose: {
            badge: "declared",
            source: TEST_SRC,
            position: { x: 1.5, y: 0, z: 0.01 },
            orientation: IDENTITY_QUAT,
          },
        },
      ],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
    assumptions: { assumptions: [] },
    goals: [],
  } as unknown as Project;
}

function click(el: Element | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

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

// ---------------------------------------------------------------------------
// 1. Spatial UI Provenance & SC-11 Metrics (DoD #2, #3, #7)
// ---------------------------------------------------------------------------

describe("XR-03a spatial UI provenance & SC-11 metric contract", () => {
  it("records explicit spatial UI library provenance and license with zero unrecorded external deps", () => {
    expect(XR_PALETTE_UI_PROVENANCE.libraryName).toContain("Kinetra");
    expect(XR_PALETTE_UI_PROVENANCE.license).toBe("MIT");
    expect(XR_PALETTE_UI_PROVENANCE.externalSpatialUiDependencies).toEqual([]);
    expect(XR_PALETTE_UI_PROVENANCE.designSpecRef).toContain("design/briefs/sc-11.md");

    expect(XR_PALETTE_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(XR_PALETTE_DEFAULT_PROVENANCE.source.ref).toContain("XR-03a");
  });

  it("enforces SC-11 section 2.1 XR hit target, spacing, and typography minimums", () => {
    expect(SC11_XR_PALETTE_METRICS.minHitTargetPx).toBeGreaterThanOrEqual(48);
    expect(SC11_XR_PALETTE_METRICS.recommendedHitTargetPx).toBeGreaterThanOrEqual(56);
    expect(SC11_XR_PALETTE_METRICS.minControlGapPx).toBeGreaterThanOrEqual(8);
    expect(SC11_XR_PALETTE_METRICS.panelWidthPx).toBe(360);
    expect(SC11_XR_PALETTE_METRICS.valueBadgeHeightPx).toBe(32);
    expect(SC11_XR_PALETTE_METRICS.valueBadgeHitHeightPx).toBeGreaterThanOrEqual(48);
    expect(SC11_XR_PALETTE_METRICS.bodyFontPx).toBeGreaterThanOrEqual(18);
    expect(SC11_XR_PALETTE_METRICS.captionFontPx).toBeGreaterThanOrEqual(16);
    expect(SC11_XR_PALETTE_METRICS.monoFontPx).toBeGreaterThanOrEqual(20);
    expect(DEFAULT_XR_PALETTE_CONFIG.metrics).toEqual(SC11_XR_PALETTE_METRICS);
  });
});

// ---------------------------------------------------------------------------
// 2. Spatial layout, non-head-locked poses, and direct/ray grid hit-testing
// ---------------------------------------------------------------------------

describe("XR-03a spatial layout & direct/ray palette hit-testing", () => {
  it("computes wrist-anchored and non-head-locked world-floating poses and round-trips panel coordinates", () => {
    const wristPose: XRPoseTransform = {
      position: { x: -0.25, y: 1.15, z: -0.4 },
      orientation: IDENTITY_QUAT,
    };
    const panelPose = computeWristPalettePoseYUp(wristPose);
    expect(panelPose.position.x).toBeCloseTo(-0.25, 6);
    expect(panelPose.position.y).toBeCloseTo(
      1.15 + SC11_XR_PALETTE_METRICS.wristOffsetNormalM,
      6,
    );
    expect(panelPose.position.z).toBeCloseTo(-0.4, 6);

    const localPt = { x: 0.08, y: -0.05, z: 0.02 };
    const stagePt = panelLocalPointToStageYUp(localPt, panelPose);
    const roundTrip = stagePointToPanelLocalM(stagePt, panelPose);
    expect(roundTrip.x).toBeCloseTo(localPt.x, 6);
    expect(roundTrip.y).toBeCloseTo(localPt.y, 6);
    expect(roundTrip.z).toBeCloseTo(localPt.z, 6);

    const viewerPose: XRPoseTransform = {
      position: { x: 0, y: 1.65, z: 0 },
      orientation: IDENTITY_QUAT,
    };
    const floatingPose = computeFloatingPalettePoseYUp({ viewerPoseYUp: viewerPose, side: "left" });
    expect(floatingPose.position.z).toBeCloseTo(-SC11_XR_PALETTE_METRICS.spatialStandOffM, 5);
    expect(floatingPose.position.x).toBeCloseTo(-SC11_XR_PALETTE_METRICS.spatialLateralOffsetM, 5);
    expect(floatingPose.position.y).toBeCloseTo(
      1.65 + SC11_XR_PALETTE_METRICS.spatialVerticalOffsetM,
      5,
    );
  });

  it("lays out grid slots in 2 columns and detects both direct touch and ray hits", () => {
    const panelPose: XRPoseTransform = {
      position: { x: 0, y: 1.3, z: -0.6 },
      orientation: IDENTITY_QUAT,
    };
    const ids = BUILTIN_PART_LIBRARY_ENTRIES.slice(0, 6).map((e) => e.id);
    const slots = computePaletteGridSlots({
      itemKind: "part",
      itemIds: ids,
      panelPoseStageYUp: panelPose,
    });
    expect(slots).toHaveLength(6);
    expect(slots[0]!.row).toBe(0);
    expect(slots[0]!.column).toBe(0);
    expect(slots[1]!.row).toBe(0);
    expect(slots[1]!.column).toBe(1);
    expect(slots[2]!.row).toBe(1);
    expect(slots[2]!.column).toBe(0);

    // Direct touch onto slot[1]
    const targetStage = slots[1]!.stageCenterYUp!;
    const directHit = hitTestPaletteGrid({
      slots,
      panelPoseStageYUp: panelPose,
      pointerStagePoseYUp: {
        position: { x: targetStage.x, y: targetStage.y, z: targetStage.z + 0.01 },
        orientation: IDENTITY_QUAT,
      },
    });
    expect(directHit?.mode).toBe("direct");
    expect(directHit?.slot.id).toBe(ids[1]);

    // Ray hit onto slot[3] from 0.5m away
    const slot3Stage = slots[3]!.stageCenterYUp!;
    const rayHit = hitTestPaletteGrid({
      slots,
      panelPoseStageYUp: panelPose,
      pointerStagePoseYUp: {
        position: { x: slot3Stage.x, y: slot3Stage.y, z: slot3Stage.z + 0.5 },
        orientation: IDENTITY_QUAT,
      },
      rayStageYUp: {
        origin: { x: slot3Stage.x, y: slot3Stage.y, z: slot3Stage.z + 0.5 },
        direction: { x: 0, y: 0, z: -1 },
      },
    });
    expect(rayHit?.mode).toBe("ray");
    expect(rayHit?.slot.id).toBe(ids[3]);
    expect(rayHit?.distanceStageM).toBeCloseTo(0.5, 5);

    // Palette return-zone detection
    expect(
      isPointInPaletteReturnZone({
        stagePointYUp: targetStage,
        panelPoseStageYUp: panelPose,
      }),
    ).toBe(true);
    expect(
      isPointInPaletteReturnZone({
        stagePointYUp: { x: targetStage.x, y: targetStage.y, z: targetStage.z + 0.4 },
        panelPoseStageYUp: panelPose,
      }),
    ).toBe(false);
  });

  it("keeps world-anchored spatial palette stationary when viewer moves (never head-locked, SC-11 §6)", () => {
    const controller = new XRLibraryPaletteController();
    const initialViewer: XRPoseTransform = {
      position: { x: 0, y: 1.6, z: 0 },
      orientation: IDENTITY_QUAT,
    };
    controller.recenterSpatialPanel(initialViewer);
    const anchoredPose = controller.currentState.panelPoseStageYUp!;
    expect(controller.currentState.headLocked).toBe(false);
    expect(controller.currentState.anchorMode).toBe("spatial");

    // Viewer moves & rotates head — spatial panel must stay fixed in world coordinates.
    controller.updateWristOrientation({
      wristPoseYUp: { position: { x: 1.0, y: 1.2, z: -0.2 }, orientation: IDENTITY_QUAT },
      viewerPoseYUp: { position: { x: 2.0, y: 1.7, z: 1.0 }, orientation: IDENTITY_QUAT },
    });
    expect(controller.currentState.panelPoseStageYUp).toEqual(anchoredPose);
    expect(controller.currentState.headLocked).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Category & V5 badge filtering + source-first ordering
// ---------------------------------------------------------------------------

describe("XR-03a category filtering, V5 badge filtering & source-first sorting", () => {
  it("loads all built-in cited parts, filters by category and V5 badge, and sorts source-first", () => {
    const controller = new XRLibraryPaletteController();
    expect(controller.currentState.visibleParts).toHaveLength(BUILTIN_PART_LIBRARY_ENTRIES.length);

    // Source-first ordering: cited parts come before default parts
    const firstBadge = controller.currentState.visibleParts[0]?.headlineValue?.badge;
    expect(firstBadge).toBe("cite");

    // Category filter: thruster
    controller.setCategory("thruster");
    expect(controller.currentState.visibleParts.length).toBeGreaterThan(0);
    expect(controller.currentState.visibleParts.every((p) => p.category === "thruster")).toBe(true);

    // Toggle same category clears it back to all
    controller.toggleCategory("thruster");
    expect(controller.currentState.selectedCategory).toBeNull();
    expect(controller.currentState.visibleParts).toHaveLength(BUILTIN_PART_LIBRARY_ENTRIES.length);

    // Badge filter: cite only
    controller.toggleBadge("cite");
    expect(controller.currentState.visibleParts.length).toBeGreaterThan(0);
    expect(
      controller.currentState.visibleParts.every((p) => p.headlineValue?.badge === "cite"),
    ).toBe(true);

    // Clear restores full catalog
    controller.clearFilters();
    expect(controller.currentState.visibleParts).toHaveLength(BUILTIN_PART_LIBRARY_ENTRIES.length);
  });
});

// ---------------------------------------------------------------------------
// 4. Grab-to-place lifecycle: Hand pinch, Controller grip, Workbench scale, Snap, Saved Assembly
// ---------------------------------------------------------------------------

describe("XR-03a grab-to-place Core Hub command lifecycle (origin: xr)", () => {
  it("pulls a cited part off the spatial palette via hand pinch, previews zero commands mid-drag, and emits one atomic origin:xr Publish on release", () => {
    const project = makeFixtureProject();
    const published: Publish[] = [];
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-xr-palette",
      initialProject: project,
      initialRevision: 7,
    });
    const workbench = new XRWorkbenchController({
      initialMode: "tabletop",
      initialTransform: {
        positionYUp: { x: 0, y: 0.85, z: -0.75 },
        yawRad: 0,
        scale: 0.5, // 1:2 tabletop view scale
      },
    });
    const controller = new XRLibraryPaletteController({
      sharedScene,
      workbench,
      config: { enableSnapOnRelease: false },
      onPublish: (msg) => published.push(msg),
    });

    // Place spatial palette in front of viewer
    controller.recenterSpatialPanel({
      position: { x: 0, y: 1.6, z: 0 },
      orientation: IDENTITY_QUAT,
    });
    controller.setCategory("thruster");
    const thrusterSlot = controller.currentState.gridSlots.find(
      (s) => s.id === "thruster-vacco-48003040",
    )!;
    expect(thrusterSlot).toBeDefined();

    // Step 1: Hover over tile (no pinch) -> focuses tile, zero commands
    controller.stepInput({
      hand: "right",
      inputKind: "hand-pinch",
      pinchPoseYUp: {
        position: { ...thrusterSlot.stageCenterYUp! },
        orientation: IDENTITY_QUAT,
      },
      pinching: false,
    });
    expect(controller.currentState.focusedItemId).toBe("thruster-vacco-48003040");
    expect(controller.currentState.activeGrabByHand.right).toBeNull();
    expect(published).toHaveLength(0);

    // Step 2: Engage pinch over tile -> starts local ghost preview, zero commands (I4)
    controller.stepInput({
      hand: "right",
      inputKind: "hand-pinch",
      pinchPoseYUp: {
        position: { ...thrusterSlot.stageCenterYUp! },
        orientation: IDENTITY_QUAT,
      },
      pinching: true,
    });
    expect(controller.currentState.activeGrabByHand.right?.partEntry?.id).toBe(
      "thruster-vacco-48003040",
    );
    expect(controller.currentState.activeGrabByHand.right?.insidePaletteReturnZone).toBe(true);
    expect(published).toHaveLength(0);

    // Step 3: Pull out to workbench stage position (scale = 0.5 -> +0.5m stage X = +1.0m Kinetra X)
    // Stage Y = 0.85 + 0.5 * 0.6 = 1.15m -> Kinetra Z = 0.6m (well above groundSnapClearanceM)
    const dropStagePose: XRPoseTransform = {
      position: { x: 0.5, y: 1.15, z: -0.75 },
      orientation: IDENTITY_QUAT,
    };
    controller.stepInput({
      hand: "right",
      inputKind: "hand-pinch",
      pinchPoseYUp: dropStagePose,
      pinching: true,
    });
    const ghost = controller.currentState.activeGrabByHand.right!;
    expect(ghost.insidePaletteReturnZone).toBe(false);
    expect(ghost.currentPoseKinetra.position.x).toBeCloseTo(1.0, 5);
    expect(ghost.currentPoseKinetra.position.y).toBeCloseTo(0.0, 5);
    expect(ghost.currentPoseKinetra.position.z).toBeCloseTo(0.6, 5);
    expect(published).toHaveLength(0);

    // Step 4: Release pinch -> commits ONE atomic Publish with origin: "xr"
    const outcome = controller.stepInput({
      hand: "right",
      inputKind: "hand-pinch",
      pinchPoseYUp: dropStagePose,
      pinching: false,
    });
    expect(outcome?.status).toBe("committed");
    expect(outcome?.placedInstanceIds).toHaveLength(1);
    expect(published).toHaveLength(1);

    const msg = published[0]!;
    expect(msg.type).toBe("publish");
    expect(msg.origin).toBe("xr");
    expect(msg.base_revision).toBe(7);
    expect(msg.command.type).toBe("batch");
    const batch = msg.command as CommandBatch;
    // Thruster is self-mass (no material) and not yet in project -> [add_part_def, add_instance]
    expect(batch.commands.map((c: EditCommand) => c.type)).toEqual([
      "add_part_def",
      "add_instance",
    ]);
    const addInst = batch.commands[1]!;
    expect(addInst.type).toBe("add_instance");
    if (addInst.type === "add_instance") {
      expect(addInst.instance.part).toBe("thruster-vacco-48003040");
      expect(addInst.instance.pose.badge).toBe("declared");
      expect(addInst.instance.pose.position.x).toBeCloseTo(1.0, 5);
      expect(addInst.instance.pose.position.z).toBeCloseTo(0.6, 5);
    }
    // Project snapshot was never mutated directly (D1)
    expect(project.design?.instances).toHaveLength(2);
  });

  it("cancels cleanly with zero commands when released inside the palette return zone or on tracking loss", () => {
    const project = makeFixtureProject();
    const published: Publish[] = [];
    const controller = new XRLibraryPaletteController({
      getProjectContext: () => ({ project, baseRevision: 3 }),
      onPublish: (msg) => published.push(msg),
    });

    controller.recenterSpatialPanel({
      position: { x: 0, y: 1.6, z: 0 },
      orientation: IDENTITY_QUAT,
    });
    const firstSlot = controller.currentState.gridSlots[0]!;

    // Grab and immediately release on the palette surface -> cancelled (returned_to_palette)
    controller.beginGrabPart({
      hand: "right",
      inputKind: "controller-grip",
      partId: firstSlot.id,
      pointerStagePoseYUp: {
        position: { ...firstSlot.stageCenterYUp! },
        orientation: IDENTITY_QUAT,
      },
    });
    const returnOutcome = controller.releaseGrab("right");
    expect(returnOutcome.status).toBe("cancelled");
    expect(returnOutcome.cancelReason).toBe("returned_to_palette");
    expect(published).toHaveLength(0);

    // Grab and lose tracking -> cancelled (tracking_lost)
    controller.beginGrabPart({
      hand: "right",
      inputKind: "hand-pinch",
      partId: firstSlot.id,
      pointerStagePoseYUp: {
        position: { x: 0.4, y: 1.2, z: -0.4 },
        orientation: IDENTITY_QUAT,
      },
    });
    const lostOutcome = controller.stepInput({
      hand: "right",
      inputKind: "hand-pinch",
      tracked: false,
    });
    expect(lostOutcome?.status).toBe("cancelled");
    expect(lostOutcome?.cancelReason).toBe("tracking_lost");
    expect(published).toHaveLength(0);
    expect(controller.currentState.cancelCount).toBe(2);
  });

  it("includes add_material_def in the atomic batch when placing a structural part with a catalog material not yet in the project", () => {
    const project = makeFixtureProject();
    const beamDef = BUILTIN_PART_DEFS.find((p) => p.id === "beam")!;
    const steel = BUILTIN_MATERIAL_CATALOG.find((m) => m.id === "steel-a36")!.material;

    const built = buildXrPalettePlacePartPublish({
      project,
      commandId: "cmd-beam-1",
      baseRevision: 4,
      instanceId: "beam-1",
      partDef: beamDef,
      position: { x: 0.5, y: 0.2, z: 0.1 },
      orientation: IDENTITY_QUAT,
      material: steel,
      inputKind: "controller-grip",
    });

    expect(built.addedMaterialDef).toBe(true);
    expect(built.addedPartDef).toBe(true);
    expect(built.publish.origin).toBe("xr");
    const batch = built.command as CommandBatch;
    expect(batch.commands.map((c: EditCommand) => c.type)).toEqual([
      "add_material_def",
      "add_part_def",
      "add_instance",
    ]);
  });

  it("snaps a grabbed palette part onto a compatible scene snap point and emits one atomic [add_part_def, add_instance, add_joint] Publish", () => {
    const project = makeFixtureProject();
    const published: Publish[] = [];
    const controller = new XRLibraryPaletteController({
      getProjectContext: () => ({ project, baseRevision: 10 }),
      config: { enableSnapOnRelease: true },
      onPublish: (msg) => published.push(msg),
    });

    // Place a thruster near base-1's top-mount snap at Kinetra (0, 0, 0.10)
    // In WebXR +Y-up at 1:1 identity workbench: Kinetra (0, 0, 0.12) -> Stage (0, 0.12, 0)
    controller.beginGrabPart({
      hand: "right",
      inputKind: "controller-grip",
      partId: "thruster-vacco-48003040",
      pointerStagePoseYUp: {
        position: { x: 0, y: 0.11, z: 0 },
        orientation: IDENTITY_QUAT,
      },
    });

    const ghost = controller.currentState.activeGrabByHand.right!;
    expect(ghost.snapPreview?.status).toBe("snapped");

    const outcome = controller.releaseGrab("right");
    expect(outcome.status).toBe("committed");
    expect(outcome.snapped).toBe(true);
    expect(outcome.snapCommit).not.toBeNull();
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");
    const batch = published[0]!.command as CommandBatch;
    expect(batch.commands.map((c: EditCommand) => c.type)).toEqual([
      "add_part_def",
      "add_instance",
      "add_joint",
    ]);
  });

  it("supports grabbing and placing a saved user assembly from the '내 것' tab with origin: xr", () => {
    const project = makeFixtureProject();
    const saved = new SavedAssemblies();
    const entry = saved.save({
      project,
      name: "테스트 플레이트 유닛",
      rootInstanceId: "plate-1",
    });

    const published: Publish[] = [];
    const controller = new XRLibraryPaletteController({
      savedAssemblies: saved,
      getProjectContext: () => ({ project, baseRevision: 12 }),
      onPublish: (msg) => published.push(msg),
    });

    controller.setTab("saved");
    expect(controller.currentState.savedAssemblies).toHaveLength(1);
    expect(controller.currentState.gridSlots[0]?.id).toBe(entry.id);

    const outcome = controller.quickPlaceSavedAssembly(entry.id, {
      stagePoseYUp: { position: { x: 0.4, y: 0.2, z: -0.3 }, orientation: IDENTITY_QUAT },
    });
    expect(outcome.status).toBe("committed");
    expect(outcome.itemKind).toBe("saved-assembly");
    expect(outcome.placedInstanceIds).toHaveLength(1);
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");
  });
});

// ---------------------------------------------------------------------------
// 5. React XRLibraryPalette UI & SC-11 conformance
// ---------------------------------------------------------------------------

describe("XR-03a XRLibraryPalette React component (SC-11 S1/S2/S3/S4/V5)", () => {
  it("renders expanded spatial grid, filters categories, inspects V5 provenance badges, and enforces SC-11 primary button & honesty rules", () => {
    const project = makeFixtureProject();
    const published: Publish[] = [];
    const onRun = vi.fn();
    const controller = new XRLibraryPaletteController({
      getProjectContext: () => ({ project, baseRevision: 1 }),
      onPublish: (msg) => published.push(msg),
    });

    act(() => {
      root.render(
        createElement(XRLibraryPalette, {
          controller,
          showShellActions: true,
          onRun,
        }),
      );
    });

    const panel = container.querySelector('[data-testid="xr-library-palette"]')!;
    expect(panel.getAttribute("data-head-locked")).toBe("false");
    expect(panel.getAttribute("data-ui-license")).toBe("MIT");
    expect(panel.getAttribute("data-min-hit-px")).toBe("48");

    // SC-11 §0 #3: exactly ONE primary button (`실행하기`), never in the grid or details
    const primaryButtons = container.querySelectorAll('[data-primary-button="true"]');
    expect(primaryButtons).toHaveLength(1);
    expect(primaryButtons[0]?.textContent).toBe("실행하기");

    // Category filter buttons exist for all 6 canonical categories
    for (const cat of PART_CATEGORIES) {
      expect(container.querySelector(`[data-testid="xr-palette-cat-${cat}"]`)).not.toBeNull();
    }

    // Filter to thruster category
    click(container.querySelector('[data-testid="xr-palette-cat-thruster"]'));
    const tiles = container.querySelectorAll('[data-part-id]');
    expect(tiles.length).toBeGreaterThan(0);
    expect(
      Array.from(tiles).every((el) => el.getAttribute("data-part-category") === "thruster"),
    ).toBe(true);

    // Open V5 provenance badge popover on VACCO thruster
    click(container.querySelector('[data-testid="xr-palette-badge-thruster-vacco-48003040"]'));
    const popover = container.querySelector('[data-testid="xr-palette-provenance-popover"]')!;
    expect(popover).not.toBeNull();
    expect(popover.getAttribute("data-badge-kind")).toBe("cite");
    expect(
      container.querySelector('[data-testid="xr-palette-provenance-ref"]')?.textContent,
    ).toContain("VACCO");
    expect(
      container.querySelector('[data-testid="xr-palette-provenance-license"]')?.textContent,
    ).toContain("CC0-1.0");

    // Focus thruster tile -> opens S3 detail card with grab steps and quick-place action
    act(() => {
      controller.setFocusedItem("thruster-vacco-48003040");
    });
    const detail = container.querySelector('[data-testid="xr-palette-part-detail"]')!;
    expect(detail).not.toBeNull();
    expect(container.querySelector('[data-testid="xr-palette-grab-steps"]')?.textContent).toContain(
      "1. 가리킴 → 2. 잡기 → 3. 놓으면 추가됨",
    );

    // Quick-place emits an atomic origin:xr Publish
    click(container.querySelector('[data-testid="xr-palette-quick-place-btn"]'));
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");

    // Honesty check: zero forbidden phrases anywhere in rendered text
    const renderedText = container.textContent ?? "";
    for (const forbidden of FORBIDDEN_XR_PALETTE_PHRASES) {
      expect(renderedText).not.toContain(forbidden);
    }
  });

  it("renders SC-11 S2 collapsed wrist strip (펼치기, 마이크, 실행하기) and S4 empty/loading/error states", () => {
    const controller = new XRLibraryPaletteController();

    act(() => {
      root.render(
        createElement(XRLibraryPalette, {
          controller,
          showShellActions: true,
        }),
      );
    });

    // S2: Collapse to 3-button wrist strip
    click(container.querySelector('[data-testid="xr-palette-collapse-btn"]'));
    expect(
      container.querySelector('[data-testid="xr-library-palette"]')?.getAttribute(
        "data-palette-expanded",
      ),
    ).toBe("false");
    expect(container.querySelector('[data-testid="xr-palette-expand-btn"]')?.textContent).toBe(
      "펼치기",
    );
    expect(container.querySelector('[data-testid="xr-palette-mic-btn"]')?.textContent).toBe(
      "마이크",
    );
    expect(container.querySelector('[data-testid="xr-palette-run-btn"]')?.textContent).toBe(
      "실행하기",
    );

    // Expand back
    click(container.querySelector('[data-testid="xr-palette-expand-btn"]'));
    expect(
      container.querySelector('[data-testid="xr-library-palette"]')?.getAttribute(
        "data-palette-expanded",
      ),
    ).toBe("true");

    // S4: Saved tab empty state
    click(container.querySelector('[data-testid="xr-palette-tab-saved"]'));
    const emptySaved = container.querySelector('[data-testid="xr-palette-saved-empty"]')!;
    expect(emptySaved.textContent).toContain("데스크톱에서 가져오거나 저장합니다");

    // S4: Loading state
    act(() => {
      controller.setLoadState("loading");
    });
    expect(container.querySelector('[data-testid="xr-palette-loading"]')).not.toBeNull();

    // S4: Error state with retry recovery
    act(() => {
      controller.setLoadState("error", {
        message: "카탈로그 연결 실패",
        reason: "로컬 카탈로그를 읽지 못했습니다",
        code: "E_PALETTE_503",
      });
    });
    expect(container.querySelector('[data-testid="xr-palette-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="xr-palette-error-code"]')?.textContent).toContain(
      "E_PALETTE_503",
    );
    click(container.querySelector('[data-testid="xr-palette-retry-btn"]'));
    expect(controller.currentState.loadState).toBe("ready");
  });
});
