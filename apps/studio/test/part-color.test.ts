import type { Frame, Instance, MassProperties, Material, PartDef, Project } from "@kinetra/schemas";
import { tokens } from "@kinetra/ui";
import { describe, expect, it } from "vitest";
import {
  applyPartColorCommand,
  buildClearInstanceVisualColorCommand,
  buildSetInstanceVisualColorCommand,
  computePhysicalDefinitionFingerprint,
  createDeclaredPartColorSource,
  deserializePartColorState,
  findMatchingEvidenceColor,
  findPartColorSwatch,
  FORBIDDEN_PART_COLOR_TERMS,
  hexToRgbBytes,
  isReservedEvidenceColor,
  normalizeHexColor,
  PART_COLOR_DECLARED_SOURCE_REF,
  PART_COLOR_EVIDENCE_HINT,
  PART_COLOR_EVIDENCE_REJECTION_MESSAGE,
  PART_COLOR_EXTENDED_DISCLOSURE,
  PART_COLOR_PHYSICS_DISCLOSURE,
  PART_COLOR_ROW_LABEL,
  PART_COLOR_SCHEMA_VERSION,
  PART_COLOR_SWATCH_CAPTION,
  PART_COLOR_SWATCHES,
  PART_COLOR_VISUAL_ONLY_TAG,
  PartColorController,
  preserveVerdictOnPartColorChange,
  RESERVED_EVIDENCE_COLORS,
  resolveEffectivePartVisualMapping,
  serializePartColorState,
  srgbEuclideanDistance,
  validatePartColorInput,
  verifyPartColorPhysicsInvariance,
  type PartColorCommandEnvelope,
} from "../src/assembly/part-color.ts";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import { BUILTIN_S1_MATERIAL_CATALOG, srgbHexToLinearRgba } from "../src/inspector/material.ts";

const SRC = { ref: "unit test B-16 part-color fixture" } as const;

function makeBeamProject(): Project {
  const al6061 = BUILTIN_S1_MATERIAL_CATALOG.entries.find(
    (e) => e.material.id === "al6061-t6",
  )!.material;
  const steel = BUILTIN_S1_MATERIAL_CATALOG.entries.find(
    (e) => e.material.id === "steel-a36",
  )!.material;

  const beamPart: PartDef = {
    id: "beam",
    name: "빔",
    parameters: [],
    specs: [],
    snap_points: [],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: 0.6, terms: [] },
            size_y: { offset: 0.1, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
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

  const beam1: Instance = {
    id: "beam-1",
    part: "beam",
    parameters: [],
    material: al6061.id,
    pose: {
      badge: "declared",
      source: SRC,
      position: { x: 0.4, y: 0, z: 0.62 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  };

  const beam2: Instance = {
    id: "beam-2",
    part: "beam",
    parameters: [],
    material: steel.id,
    pose: {
      badge: "declared",
      source: SRC,
      position: { x: -0.4, y: 0, z: 0.62 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  };

  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [al6061, steel],
      parts: [beamPart],
      instances: [beam1, beam2],
      joints: [],
      actuators: [],
    },
    assumptions: { assumptions: [] },
  };
}

function makeSampleMassProperties(): MassProperties {
  return {
    part_id: "beam",
    volume: {
      value: 0.006,
      unit: "m^3",
      badge: "sim",
      source: { ref: "server mass calculator fixture" },
    },
    mass: {
      value: 16.2,
      unit: "kg",
      badge: "sim",
      source: { ref: "server mass calculator fixture" },
    },
    center_of_mass: {
      x: 0.4,
      y: 0,
      z: 0.62,
      unit: "m",
      badge: "sim",
      source: { ref: "server mass calculator fixture" },
    },
    inertia: {
      ixx: 0.027,
      iyy: 0.4995,
      izz: 0.4995,
      ixy: 0,
      ixz: 0,
      iyz: 0,
      unit: "kg*m^2",
      badge: "sim",
      source: { ref: "server mass calculator fixture" },
    },
    derivation: {
      method: "analytic-primitives",
      shape: {
        badge: "declared",
        source: SRC,
      },
      material_id: "al6061-t6",
      density: {
        value: 2700,
        unit: "kg/m^3",
        badge: "cite",
        source: { ref: "ASM Al 6061-T6" },
      },
      parameters: [],
      components: [],
      input_badges: ["declared", "cite"],
      assumptions: [],
    },
  };
}

function makeSampleFrames(): readonly Frame[] {
  return [
    {
      type: "frame",
      run_id: "run-b16-1",
      tick: 0,
      sim_time_s: 0,
      poses: [
        {
          body: "beam-1",
          position: { x: 0.4, y: 0, z: 0.62 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          body: "beam-2",
          position: { x: -0.4, y: 0, z: 0.62 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      events: [],
    },
    {
      type: "frame",
      run_id: "run-b16-1",
      tick: 1,
      sim_time_s: 0.01,
      poses: [
        {
          body: "beam-1",
          position: { x: 0.42, y: 0, z: 0.619 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          body: "beam-2",
          position: { x: -0.38, y: 0, z: 0.619 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      events: [],
    },
  ];
}

describe("B-16 Part Color (Visual Only) — Palette, Hex Validation & Evidence Exclusion", () => {
  it("exposes 8 SC-15 S13 swatches, none of which collides with any color.evidence.* token", () => {
    expect(PART_COLOR_SWATCHES).toHaveLength(8);
    expect(RESERVED_EVIDENCE_COLORS.length).toBeGreaterThanOrEqual(10);

    const seenHexes = new Set<string>();
    for (const swatch of PART_COLOR_SWATCHES) {
      expect(swatch.hex).toMatch(/^#[0-9A-F]{6}$/);
      expect(seenHexes.has(swatch.hex)).toBe(false);
      seenHexes.add(swatch.hex);
      expect(isReservedEvidenceColor(swatch.hex)).toBe(false);
      expect(swatch.badge).toBe("default");
      expect(swatch.source.ref.length).toBeGreaterThan(0);

      const validation = validatePartColorInput(swatch.hex);
      expect(validation.valid).toBe(true);
      expect(validation.normalizedHex).toBe(swatch.hex);
      expect(validation.matchedSwatch?.id).toBe(swatch.id);
    }

    // Swatch 6 matches SC-15 S13 color.accent.primary (#5B9DFF)
    expect(findPartColorSwatch("swatch-6")?.hex).toBe(tokens["color.accent.primary"].toUpperCase());
  });

  it("normalizes valid 6-digit and 3-digit hex codes with or without leading #", () => {
    expect(normalizeHexColor("#5b9dff")).toBe("#5B9DFF");
    expect(normalizeHexColor("  #d2c6a0  ")).toBe("#D2C6A0");
    expect(normalizeHexColor("5b9dff")).toBe("#5B9DFF");
    expect(normalizeHexColor("#f80")).toBe("#FF8800");
    expect(normalizeHexColor("abc")).toBe("#AABBCC");

    expect(hexToRgbBytes("#FF8800")).toEqual([255, 136, 0]);
    expect(srgbEuclideanDistance("#000000", "#000000")).toBe(0);
    expect(srgbEuclideanDistance("#000000", "#030400")).toBeCloseTo(5, 6);

    expect(normalizeHexColor("")).toBeNull();
    expect(normalizeHexColor("#12345")).toBeNull();
    expect(normalizeHexColor("#1234567")).toBeNull();
    expect(normalizeHexColor("#GGGGGG")).toBeNull();
    expect(normalizeHexColor("red")).toBeNull();
  });

  it("rejects every @kinetra/ui color.evidence.* hex (case-insensitive) with SC-15 S13 copy", () => {
    for (const reserved of RESERVED_EVIDENCE_COLORS) {
      // Exact uppercase, lowercase, and without '#'
      for (const variant of [reserved.hex, reserved.hex.toLowerCase(), reserved.hex.slice(1)]) {
        const res = validatePartColorInput(variant);
        expect(res.valid).toBe(false);
        expect(res.errorCode).toBe("reserved_evidence_color");
        expect(res.errorMessageKo).toBe(PART_COLOR_EVIDENCE_REJECTION_MESSAGE);
        expect(res.matchedEvidenceColor?.token).toBe(reserved.token);
      }
    }

    // Specifically verify SC-15 S13b example: #A0ACBB (color.evidence.l0)
    const s13b = validatePartColorInput("#A0ACBB");
    expect(s13b.valid).toBe(false);
    expect(s13b.errorCode).toBe("reserved_evidence_color");
    expect(s13b.matchedEvidenceColor?.token).toBe("color.evidence.l0");

    // Optional near-neighbor distance guard catches near-identical colors to evidence tokens
    const nearL0 = findMatchingEvidenceColor("#A0ACBC", 5);
    expect(nearL0?.token).toBe("color.evidence.l0");
    const nearRejected = validatePartColorInput("#A0ACBC", { evidenceMinSrgbDistance: 5 });
    expect(nearRejected.valid).toBe(false);
    expect(nearRejected.errorCode).toBe("reserved_evidence_color");
  });

  it("rejects empty and malformed hex inputs with clear Korean guidance", () => {
    const emptyRes = validatePartColorInput("   ");
    expect(emptyRes.valid).toBe(false);
    expect(emptyRes.errorCode).toBe("empty_color");
    expect(emptyRes.errorMessageKo).toContain("표시 색은 바뀌지 않았습니다");

    const badRes = validatePartColorInput("#ZZZZZZ");
    expect(badRes.valid).toBe(false);
    expect(badRes.errorCode).toBe("invalid_hex");
    expect(badRes.errorMessageKo).toContain("#RRGGBB");
  });
});

describe("B-16 Part Color — Command Emission, Undo/Redo, and SC-15 S13 View Model", () => {
  it("emits typed visual-only commands, supports undo/redo, and never invalidates an active verdict", () => {
    const project = makeBeamProject();
    const emittedCommands: PartColorCommandEnvelope[] = [];
    const emittedRequests: { type: string; id: string; action: string; origin: string }[] = [];

    const controller = new PartColorController({
      origin: "mouse",
      initialVerdict: "valid",
      provenance: {
        declaredBy: "founder",
        declaredAt: "2026-12-09T08:00:00Z",
      },
      onCommand: (env) => emittedCommands.push(env),
      onRequest: (req) => emittedRequests.push(req),
    });

    // 1. Select swatch 6 (#5B9DFF)
    controller.openPopover("beam-1");
    const commit1 = controller.selectSwatch({
      project,
      instanceId: "beam-1",
      swatchId: "swatch-6",
      baseRevision: 4,
    });
    expect(commit1.accepted).toBe(true);
    expect(commit1.changed).toBe(true);
    expect(commit1.command?.type).toBe("set_instance_visual_color");
    expect(commit1.command?.visualOnly).toBe(true);
    expect(commit1.command?.mutatesPhysics).toBe(false);
    expect(commit1.envelope?.invalidatesVerdict).toBe(false);
    expect(commit1.verdictPreservation.beforeVerdictState).toBe("valid");
    expect(commit1.verdictPreservation.afterVerdictState).toBe("valid");
    expect(commit1.verdictPreservation.verdictInvalidated).toBe(false);
    expect(controller.currentVerdictState).toBe("valid");
    expect(commit1.nextOverride?.colorHex).toBe("#5B9DFF");
    expect(commit1.nextOverride?.badge).toBe("declared");
    expect(commit1.nextOverride?.source.declared_by).toBe("founder");
    expect(commit1.changeNotice?.summaryKo).toContain("재질 기본색 → 색 6 (#5B9DFF)");

    // 2. Selecting the exact same color again is an accepted no-op (zero duplicate commands)
    const noop = controller.commitHexInput({
      project,
      instanceId: "beam-1",
      rawColor: "#5b9dff",
      baseRevision: 4,
    });
    expect(noop.accepted).toBe(true);
    expect(noop.changed).toBe(false);
    expect(emittedCommands).toHaveLength(1);

    // 3. Attempting an evidence color (#A0ACBB) is rejected without emitting a command or mutating color
    const rejected = controller.commitHexInput({
      project,
      instanceId: "beam-1",
      rawColor: "#A0ACBB",
      baseRevision: 4,
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.changed).toBe(false);
    expect(rejected.command).toBeNull();
    expect(rejected.envelope).toBeNull();
    expect(emittedCommands).toHaveLength(1);
    expect(controller.getOverride("beam-1")?.colorHex).toBe("#5B9DFF");

    // SC-15 S13b view model shows aria-invalid, rejection reason, and unchanged notice
    const vmRejected = controller.buildViewModel({ project, instanceId: "beam-1" })!;
    expect(vmRejected.inputInvalid).toBe(true);
    expect(vmRejected.errorMessageKo).toBe(PART_COLOR_EVIDENCE_REJECTION_MESSAGE);
    expect(vmRejected.unchangedNoticeKo).toBe("표시 색은 바뀌지 않았습니다(색 6 그대로)");
    expect(vmRejected.visualOnlyTag).toBe(PART_COLOR_VISUAL_ONLY_TAG);
    expect(vmRejected.physicsDisclosure).toBe(PART_COLOR_PHYSICS_DISCLOSURE);
    expect(vmRejected.primaryButtonCount).toBe(0);

    // 4. Commit a valid custom hex (#E86F3A)
    const commit2 = controller.commitHexInput({
      project,
      instanceId: "beam-1",
      rawColor: "#e86f3a",
      baseRevision: 4,
    });
    expect(commit2.accepted).toBe(true);
    expect(commit2.changed).toBe(true);
    expect(commit2.nextOverride?.colorHex).toBe("#E86F3A");
    expect(commit2.nextOverride?.swatchId).toBeNull();
    expect(emittedCommands).toHaveLength(2);
    expect(controller.currentVerdictState).toBe("valid");

    // 5. Undo restores swatch 6 (#5B9DFF) and emits wire Request { action: "undo" }
    expect(controller.canUndo).toBe(true);
    expect(controller.canRedo).toBe(false);
    const undo1 = controller.undo();
    expect(undo1.performed).toBe(true);
    expect(undo1.action).toBe("undo");
    expect(undo1.restoredOverride?.colorHex).toBe("#5B9DFF");
    expect(undo1.request?.action).toBe("undo");
    expect(undo1.verdictPreservation.afterVerdictState).toBe("valid");
    expect(controller.getOverride("beam-1")?.colorHex).toBe("#5B9DFF");
    expect(controller.canRedo).toBe(true);

    // 6. Second undo clears override back to material base color
    const undo2 = controller.undo();
    expect(undo2.performed).toBe(true);
    expect(undo2.restoredOverride).toBeNull();
    expect(undo2.inverseCommand?.type).toBe("clear_instance_visual_color");
    expect(controller.getOverride("beam-1")).toBeNull();
    expect(controller.canUndo).toBe(false);

    // 7. Redo replays swatch 6 (#5B9DFF) and then custom hex (#E86F3A)
    const redo1 = controller.redo();
    expect(redo1.performed).toBe(true);
    expect(redo1.request?.action).toBe("redo");
    expect(controller.getOverride("beam-1")?.colorHex).toBe("#5B9DFF");

    const redo2 = controller.redo();
    expect(redo2.performed).toBe(true);
    expect(controller.getOverride("beam-1")?.colorHex).toBe("#E86F3A");
    expect(emittedRequests.map((r) => r.action)).toEqual(["undo", "undo", "redo", "redo"]);

    // 8. Clear override explicitly via ClearInstanceVisualColorCommand (and undo it back)
    const cleared = controller.clearColor({ project, instanceId: "beam-1", baseRevision: 4 });
    expect(cleared.accepted).toBe(true);
    expect(cleared.changed).toBe(true);
    expect(cleared.command?.type).toBe("clear_instance_visual_color");
    expect(controller.getOverride("beam-1")).toBeNull();
    expect(controller.currentVerdictState).toBe("valid");

    const undoClear = controller.undo();
    expect(undoClear.performed).toBe(true);
    expect(controller.getOverride("beam-1")?.colorHex).toBe("#E86F3A");
  });

  it("rejects edits targeting an unknown instance without emitting commands", () => {
    const project = makeBeamProject();
    const controller = new PartColorController();

    const res = controller.commitHexInput({
      project,
      instanceId: "nonexistent-part",
      rawColor: "#5B9DFF",
      baseRevision: 1,
    });
    expect(res.accepted).toBe(false);
    expect(res.validation.errorCode).toBe("unknown_instance");
    expect(res.command).toBeNull();
    expect(controller.buildViewModel({ project, instanceId: "nonexistent-part" })).toBeNull();
  });

  it("exposes SC-15 S13 copy verbatim and contains zero forbidden V1 phrases", () => {
    const project = makeBeamProject();
    const controller = new PartColorController();
    controller.openPopover("beam-1");
    controller.selectSwatch({
      project,
      instanceId: "beam-1",
      swatchId: "swatch-6",
      baseRevision: 0,
    });
    const vm = controller.buildViewModel({ project, instanceId: "beam-1" })!;

    expect(vm.rowLabel).toBe(PART_COLOR_ROW_LABEL);
    expect(vm.visualOnlyTag).toBe("시각 전용");
    expect(vm.physicsDisclosure).toBe("질량·관성·궤적에 영향이 없습니다");
    expect(vm.extendedDisclosure).toBe(PART_COLOR_EXTENDED_DISCLOSURE);
    expect(vm.swatchCaption).toBe(PART_COLOR_SWATCH_CAPTION);
    expect(vm.evidenceRestrictionHint).toBe(PART_COLOR_EVIDENCE_HINT);
    expect(vm.activeSwatchId).toBe("swatch-6");
    expect(vm.swatches.find((s) => s.id === "swatch-6")?.selected).toBe(true);
    expect(vm.swatches.find((s) => s.id === "swatch-6")?.ariaLabel).toBe("색 6, 선택됨");

    const allCopy = [
      vm.rowLabel,
      vm.visualOnlyTag,
      vm.physicsDisclosure,
      vm.extendedDisclosure,
      vm.swatchCaption,
      vm.evidenceRestrictionHint,
      PART_COLOR_EVIDENCE_REJECTION_MESSAGE,
      PART_COLOR_DECLARED_SOURCE_REF,
    ].join(" ");

    for (const term of FORBIDDEN_PART_COLOR_TERMS) {
      expect(allCopy).not.toContain(term);
    }

    // Esc / closePopover clears draft and closes cleanly
    controller.updateHexDraft("#BAD");
    controller.closePopover();
    const vmClosed = controller.buildViewModel({ project, instanceId: "beam-1" })!;
    expect(vmClosed.popoverOpen).toBe(false);
    expect(vmClosed.inputInvalid).toBe(false);
    expect(vmClosed.hexInputText).toBe("#5B9DFF");
  });
});

describe("B-16 Part Color — PBR Mapping, V4 Trajectory/Physics Invariance & Save Round-Trip", () => {
  it("overrides only visual base color in PBR mapping while leaving material metallic/roughness/IOR and physics intact", () => {
    const project = makeBeamProject();
    const beam1 = project.design!.instances![0]!;
    const beforeMapping = resolveEffectivePartVisualMapping({ instance: beam1 });
    expect(beforeMapping.hasVisualColorOverride).toBe(false);
    expect(beforeMapping.pbr.isCatalogLook).toBe(true);

    const cmd = buildSetInstanceVisualColorCommand({
      commandId: "cmd-1",
      instanceId: "beam-1",
      colorHex: "#D2C6A0",
    });
    const mapAfter = applyPartColorCommand({}, cmd);
    const afterMapping = resolveEffectivePartVisualMapping({
      instance: beam1,
      override: mapAfter["beam-1"],
    });

    expect(afterMapping.hasVisualColorOverride).toBe(true);
    expect(afterMapping.effectiveColorHex).toBe("#D2C6A0");
    expect(afterMapping.materialBaseColorHex).toBe(beforeMapping.materialBaseColorHex);
    expect(afterMapping.pbr.threeJs.colorHex).toBe("#D2C6A0");
    expect(afterMapping.pbr.gltf.baseColorFactor).toEqual(srgbHexToLinearRgba("#D2C6A0"));

    // Physical PBR material slots (metallic, roughness, reflectance, IOR) are strictly unchanged
    expect(afterMapping.pbr.gltf.metallicFactor).toBe(beforeMapping.pbr.gltf.metallicFactor);
    expect(afterMapping.pbr.gltf.roughnessFactor).toBe(beforeMapping.pbr.gltf.roughnessFactor);
    expect(afterMapping.pbr.gltf.khrMaterialsIor).toBe(beforeMapping.pbr.gltf.khrMaterialsIor);
    expect(afterMapping.pbr.threeJs.metalness).toBe(beforeMapping.pbr.threeJs.metalness);
    expect(afterMapping.pbr.threeJs.roughness).toBe(beforeMapping.pbr.threeJs.roughness);
    expect(afterMapping.pbr.threeJs.ior).toBe(beforeMapping.pbr.threeJs.ior);
    expect(afterMapping.pbr.dielectricF0).toBe(beforeMapping.pbr.dielectricF0);

    // Clearing reverts exact mapping
    const clearCmd = buildClearInstanceVisualColorCommand({
      commandId: "cmd-2",
      instanceId: "beam-1",
    });
    const clearedMap = applyPartColorCommand(mapAfter, clearCmd);
    const restoredMapping = resolveEffectivePartVisualMapping({
      instance: beam1,
      override: clearedMap["beam-1"],
    });
    expect(restoredMapping.hasVisualColorOverride).toBe(false);
    expect(restoredMapping.effectiveColorHex).toBe(beforeMapping.effectiveColorHex);
  });

  it("guarantees identical physical definition hash, mass/inertia, trajectory hash, and verdict before/after color changes (DoD #2 & #4)", () => {
    const projectBefore = makeBeamProject();
    const projectAfter = structuredClone(projectBefore);
    const massBefore = makeSampleMassProperties();
    const massAfter = structuredClone(massBefore);
    const framesBefore = makeSampleFrames();
    const framesAfter = structuredClone(framesBefore);

    const fpBefore = computePhysicalDefinitionFingerprint(projectBefore);
    const trajHashBefore = computeTrajectoryHash(framesBefore);

    const controller = new PartColorController({ initialVerdict: "valid" });
    controller.selectSwatch({
      project: projectAfter,
      instanceId: "beam-1",
      swatchId: "swatch-6",
      baseRevision: 1,
    });
    controller.commitHexInput({
      project: projectAfter,
      instanceId: "beam-2",
      rawColor: "#D2C6A0",
      baseRevision: 1,
    });

    const fpAfter = computePhysicalDefinitionFingerprint(projectAfter);
    const trajHashAfter = computeTrajectoryHash(framesAfter);

    expect(fpAfter.physicalProjectHash).toBe(fpBefore.physicalProjectHash);
    expect(fpAfter.materialDefinitionHashes).toEqual(fpBefore.materialDefinitionHashes);
    expect(fpAfter.partDefinitionHashes).toEqual(fpBefore.partDefinitionHashes);
    expect(fpAfter.instancePhysicsHashes).toEqual(fpBefore.instancePhysicsHashes);
    expect(trajHashAfter).toBe(trajHashBefore);

    const report = verifyPartColorPhysicsInvariance({
      beforeProject: projectBefore,
      afterProject: projectAfter,
      beforeMassProperties: massBefore,
      afterMassProperties: massAfter,
      beforeFrames: framesBefore,
      afterFrames: framesAfter,
      beforeVerdictState: "valid",
      afterVerdictState: controller.currentVerdictState,
    });

    expect(report.invariant).toBe(true);
    expect(report.physicalHashUnchanged).toBe(true);
    expect(report.materialHashesUnchanged).toBe(true);
    expect(report.massPropertiesUnchanged).toBe(true);
    expect(report.trajectoryHashUnchanged).toBe(true);
    expect(report.verdictPreserved).toBe(true);
    expect(report.violations).toEqual([]);

    // Confirm invariance checker DOES catch actual physics/trajectory/verdict tampering
    const tamperedProject = structuredClone(projectAfter);
    const mat: Material = tamperedProject.design!.materials![0]!;
    mat.density.value = 3000;
    const tamperedFrames = structuredClone(framesAfter) as Frame[];
    tamperedFrames[1]!.poses[0]!.position.x = 0.99;

    const tamperedReport = verifyPartColorPhysicsInvariance({
      beforeProject: projectBefore,
      afterProject: tamperedProject,
      beforeFrames: framesBefore,
      afterFrames: tamperedFrames,
      beforeVerdictState: "valid",
      afterVerdictState: "invalid",
    });
    expect(tamperedReport.invariant).toBe(false);
    expect(tamperedReport.physicalHashUnchanged).toBe(false);
    expect(tamperedReport.materialHashesUnchanged).toBe(false);
    expect(tamperedReport.trajectoryHashUnchanged).toBe(false);
    expect(tamperedReport.verdictPreserved).toBe(false);
    expect(tamperedReport.violations.length).toBeGreaterThanOrEqual(4);

    // Verdict preservation helper works across all VerdictState values
    for (const st of ["none", "valid", "invalid"] as const) {
      const preserved = preserveVerdictOnPartColorChange(st);
      expect(preserved.beforeVerdictState).toBe(st);
      expect(preserved.afterVerdictState).toBe(st);
      expect(preserved.verdictPreserved).toBe(true);
      expect(preserved.verdictInvalidated).toBe(false);
    }
  });

  it("round-trips visual color overrides through JSON serialization and rejects tampered evidence colors on load (DoD #4)", () => {
    const project = makeBeamProject();
    const controller = new PartColorController({
      provenance: { declaredBy: "designer", declaredAt: "2026-12-09T09:15:00Z" },
    });

    controller.selectSwatch({
      project,
      instanceId: "beam-1",
      swatchId: "swatch-6",
      baseRevision: 2,
    });
    controller.commitHexInput({
      project,
      instanceId: "beam-2",
      rawColor: "#E86F3A",
      baseRevision: 2,
    });

    const json = controller.exportSerialized();
    const parsed = JSON.parse(json) as {
      schemaVersion: number;
      visualOnly: boolean;
      altersPhysics: boolean;
      overrides: unknown[];
    };
    expect(parsed.schemaVersion).toBe(PART_COLOR_SCHEMA_VERSION);
    expect(parsed.visualOnly).toBe(true);
    expect(parsed.altersPhysics).toBe(false);
    expect(parsed.overrides).toHaveLength(2);

    const restored = new PartColorController();
    const importResult = restored.importSerialized(json);
    expect(importResult.ok).toBe(true);
    expect(importResult.errors).toEqual([]);
    expect(restored.getOverride("beam-1")?.colorHex).toBe("#5B9DFF");
    expect(restored.getOverride("beam-1")?.swatchId).toBe("swatch-6");
    expect(restored.getOverride("beam-1")?.source.declared_by).toBe("designer");
    expect(restored.getOverride("beam-2")?.colorHex).toBe("#E86F3A");
    expect(restored.getOverride("beam-2")?.swatchId).toBeNull();
    expect(restored.exportSerialized()).toBe(json);

    // Tampered file smuggling an evidence color (#D2BFFF = color.evidence.l2) is rejected
    const smuggledJson = JSON.stringify({
      schemaVersion: PART_COLOR_SCHEMA_VERSION,
      visualOnly: true,
      altersPhysics: false,
      overrides: [
        {
          instanceId: "beam-1",
          colorHex: tokens["color.evidence.l2"],
          swatchId: null,
          visualOnly: true,
          altersMaterialPhysics: false,
          invalidatesVerdict: false,
          badge: "declared",
          source: createDeclaredPartColorSource(),
        },
      ],
    });
    const badLoad = deserializePartColorState(smuggledJson);
    expect(badLoad.ok).toBe(false);
    expect(badLoad.errors.some((e) => e.includes("증거 단계 색"))).toBe(true);

    // Invalid JSON fails cleanly without throwing
    const malformed = deserializePartColorState("{not-json");
    expect(malformed.ok).toBe(false);
    expect(malformed.errors.length).toBeGreaterThan(0);

    // Re-importing invalid JSON leaves controller state untouched
    const keepResult = restored.importSerialized(smuggledJson);
    expect(keepResult.ok).toBe(false);
    expect(restored.getOverride("beam-1")?.colorHex).toBe("#5B9DFF");
  });
});
