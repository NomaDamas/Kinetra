import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CommandBatch,
  Instance,
  Joint,
  Material,
  PartDef,
  Pose,
  Project,
  Publish,
  Request,
  SnapPoint,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  BLOCKED_OPERATION_LABELS_KO,
  buildMissingDefinitionInspectorViewModel,
  checkPartCandidateCompatibility,
  detectMissingDefinitions,
  evaluateActionLockGate,
  FORBIDDEN_MISSING_DEF_TERMS,
  isPlaceholderInstance,
  listPlaceholderJointReferences,
  lockStateForStudioMode,
  MISSING_DEF_ACTION_CANCEL_KO,
  MISSING_DEF_ACTION_DELETE_KO,
  MISSING_DEF_BLOCKING_GLYPH,
  MISSING_DEF_BLOCKING_TAG_KO,
  MISSING_DEF_DELETE_CONFIRM_BODY_KO,
  MISSING_DEF_DELETE_CONFIRM_TITLE_KO,
  MISSING_DEF_EMPTY_VALUE_GLYPH,
  MISSING_DEF_ENGINE_OFFLINE_REASON_KO,
  MISSING_DEF_LABEL_KO,
  MISSING_DEF_NO_SHAPE_LABEL_KO,
  MISSING_DEF_PLACEHOLDER_KIND_KO,
  MISSING_DEF_PLAY_BANNER_KO,
  MISSING_DEF_PLAY_HEADER_KO,
  MISSING_DEF_PLAY_NO_EDIT_NOTE_KO,
  MISSING_DEF_POSE_READONLY_HEADER_KO,
  MISSING_DEF_RECONNECT_SUCCESS_NOTICE_KO,
  MissingDefinitionController,
  planDeleteMissingDefinitionInstances,
  planReconnectMissingMaterial,
  planReconnectMissingPart,
  suggestReconnectCandidates,
} from "../src/assembly/missing-definition.ts";
import { POSE_VERDICT_INVALIDATED_LABEL } from "../src/assembly/pose-input.ts";
import { BUILTIN_MATERIAL_CATALOG, BUILTIN_PART_DEFS } from "../src/library/catalog.ts";
import { IDENTITY_QUAT } from "../src/viewport/math.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..", "..", "..");
const CAR_EXAMPLE_PATH = resolve(REPO_ROOT, "schemas/examples/Project.four-wheel-car.json");

const TEST_SOURCE = {
  ref: "unit test missing-definition fixture",
  locator: "apps/studio/test/missing-definition.test.ts",
} as const;

const CITED_SOURCE = {
  ref: "ASM Handbook Vol. 2 — Properties and Selection (fixture citation)",
  locator: "Table 1",
} as const;

function loadFourWheelCar(): Project {
  return JSON.parse(readFileSync(CAR_EXAMPLE_PATH, "utf-8")) as Project;
}

function makePose(x: number, y: number, z: number, badge: Pose["badge"] = "declared"): Pose {
  return {
    badge,
    source: TEST_SOURCE,
    position: { x, y, z },
    orientation: IDENTITY_QUAT,
  };
}

function makeSnap(params: {
  id: string;
  kind: string;
  accepts: string[];
  x?: number;
  y?: number;
  z?: number;
}): SnapPoint {
  return {
    badge: "declared",
    source: TEST_SOURCE,
    id: params.id,
    kind: params.kind,
    accepts: params.accepts,
    position: {
      x: { offset: params.x ?? 0, terms: [] },
      y: { offset: params.y ?? 0, terms: [] },
      z: { offset: params.z ?? 0, terms: [] },
    },
    orientation: IDENTITY_QUAT,
  };
}

function makeTestMaterial(id = "mat-al", name = "Aluminum Test", density = 2700): Material {
  return {
    id,
    name,
    density: {
      badge: "cite",
      source: CITED_SOURCE,
      value: density,
      unit: "kg/m^3",
    },
    yield_strength: {
      badge: "cite",
      source: CITED_SOURCE,
      value: 276e6,
      unit: "Pa",
    },
    elastic_modulus: {
      badge: "cite",
      source: CITED_SOURCE,
      value: 68.9e9,
      unit: "Pa",
    },
    friction: {
      badge: "default",
      source: TEST_SOURCE,
      value: 0.45,
      unit: "1",
    },
  };
}

function makeBoxPart(params: {
  id: string;
  name: string;
  snaps?: SnapPoint[];
  lengthDefault?: number;
  includeLengthParam?: boolean;
  massSpecKg?: number;
}): PartDef {
  const includeLen = params.includeLengthParam ?? false;
  return {
    id: params.id,
    name: params.name,
    parameters: includeLen
      ? [
          {
            name: "length",
            unit: "m",
            default: { badge: "cite", source: CITED_SOURCE, value: params.lengthDefault ?? 0.5, unit: "m" },
            min: { badge: "default", source: TEST_SOURCE, value: 0.1, unit: "m" },
            max: { badge: "default", source: TEST_SOURCE, value: 2.0, unit: "m" },
          },
        ]
      : [],
    specs:
      params.massSpecKg !== undefined
        ? [
            {
              name: "mass",
              unit: "kg",
              value: params.massSpecKg,
              badge: "cite",
              source: CITED_SOURCE,
            },
          ]
        : [],
    snap_points: params.snaps ?? [],
    shape: {
      badge: "cite",
      source: CITED_SOURCE,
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
            size_y: { offset: 0.2, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
        },
      ],
    },
  };
}

function makeProjectWithMissingBeam(): {
  project: Project;
  compatibleBeamA: PartDef;
  compatibleBeamB: PartDef;
  incompatiblePart: PartDef;
} {
  const chassis = makeBoxPart({
    id: "chassis",
    name: "차체",
    snaps: [
      makeSnap({
        id: "top-snap",
        kind: "face",
        accepts: ["end", "face"],
        z: 0.05,
      }),
    ],
  });

  const compatibleBeamA = makeBoxPart({
    id: "beam-def-a",
    name: "빔 정의 A",
    includeLengthParam: true,
    lengthDefault: 0.6,
    massSpecKg: 1.2,
    snaps: [
      makeSnap({
        id: "base",
        kind: "end",
        accepts: ["face"],
        z: -0.05,
      }),
    ],
  });

  const compatibleBeamB = makeBoxPart({
    id: "def-7f3a",
    name: "원본 빔 정의",
    includeLengthParam: true,
    lengthDefault: 0.5,
    massSpecKg: 0.95,
    snaps: [
      makeSnap({
        id: "base",
        kind: "end",
        accepts: ["face"],
        z: -0.05,
      }),
    ],
  });

  const incompatiblePart = makeBoxPart({
    id: "axle-hub",
    name: "호환 불가 축 허브",
    snaps: [
      makeSnap({
        id: "base",
        kind: "shaft",
        accepts: ["axle_mount"],
      }),
    ],
  });

  const chassisInst: Instance = {
    id: "chassis-1",
    part: "chassis",
    material: "mat-al",
    parameters: [],
    pose: makePose(0, 0, 0.05),
  };

  const missingInst: Instance = {
    id: "beam-missing-1",
    part: "def-7f3a",
    material: "mat-al",
    parameters: [
      {
        name: "length",
        unit: "m",
        value: 0.8,
        badge: "declared",
        source: TEST_SOURCE,
      },
    ],
    pose: makePose(0.4, 0, 0.62, "declared"),
  };

  const joint: Joint = {
    id: "j-chassis-beam",
    kind: "fixed",
    a: { instance: "chassis-1", snap_point: "top-snap" },
    b: { instance: "beam-missing-1", snap_point: "base" },
    axis: null,
    limits: null,
    break_threshold: null,
  };

  const project: Project = {
    design: {
      materials: [makeTestMaterial()],
      parts: [chassis],
      instances: [chassisInst, missingInst],
      joints: [joint],
      actuators: [],
    },
    world: {
      planet: "earth",
      terrain_props: [],
    },
  };

  return { project, compatibleBeamA, compatibleBeamB, incompatiblePart };
}

// ---------------------------------------------------------------------------
// 1. DoD 1: Missing-definition detection, viewport placeholder & inspector display
// ---------------------------------------------------------------------------

describe("C-07 missing-definition detection and placeholder display (DoD 1, SC-15 S15)", () => {
  it("detects missing parts and missing materials in C-06 canonical order without fabricating geometry or mass", () => {
    const { project } = makeProjectWithMissingBeam();
    // Also attach a missing material to chassis-1.
    project.design!.instances![0]!.material = "unobtainium";

    const report = detectMissingDefinitions(project);
    expect(report.complete).toBe(false);
    expect(report.missingCount).toBe(2);
    expect(report.placeholderInstanceCount).toBe(2);

    // Parts first, then materials (matching kinetra_core.missing.missing_definitions).
    expect(report.entries.map((e) => [e.kind, e.id, e.instanceIds])).toEqual([
      ["part", "def-7f3a", ["beam-missing-1"]],
      ["material", "unobtainium", ["chassis-1"]],
    ]);
    expect(report.reasons[0]).toMatchObject({
      code: "missing_definition",
      ids: [
        { kind: "part", id: "def-7f3a" },
        { kind: "instance", id: "beam-missing-1" },
      ],
    });
    expect(report.reasons[1]).toMatchObject({
      code: "missing_definition",
      ids: [
        { kind: "material", id: "unobtainium" },
        { kind: "instance", id: "chassis-1" },
      ],
    });

    // Missing-part marker uses neutral symbolic indicator (no fabricated geometry, no mass).
    const partMarker = report.markers.find((m) => m.instanceId === "beam-missing-1")!;
    expect(partMarker.usesSymbolicMarker).toBe(true);
    expect(partMarker.hasGeometry).toBe(false);
    expect(partMarker.hasPhysicsMass).toBe(false);
    expect(partMarker.markerShape).toBe("crosshair-diamond");
    expect(partMarker.labelKo).toBe("정의 없음: def-7f3a");
    expect(partMarker.position).toEqual({ x: 0.4, y: 0, z: 0.62 });

    // Missing-material marker keeps existing part geometry (C-06) but still has no mass.
    const matMarker = report.markers.find((m) => m.instanceId === "chassis-1")!;
    expect(matMarker.usesSymbolicMarker).toBe(false);
    expect(matMarker.hasGeometry).toBe(true);
    expect(matMarker.hasPhysicsMass).toBe(false);
    expect(matMarker.markerShape).toBe("material-badge-only");
    expect(matMarker.labelKo).toBe("정의 없음: unobtainium");
  });

  it("renders inspector view model with '정의 없음: <ID>', empty mass/inertia slots (no fabricated numbers), and read-only pose/joint refs", () => {
    const { project } = makeProjectWithMissingBeam();

    expect(isPlaceholderInstance(project, "beam-missing-1")).toBe(true);
    expect(isPlaceholderInstance(project, "chassis-1")).toBe(false);
    expect(
      buildMissingDefinitionInspectorViewModel({ project, instanceId: "chassis-1" }),
    ).toBeNull();

    const vm = buildMissingDefinitionInspectorViewModel({
      project,
      instanceId: "beam-missing-1",
    });
    expect(vm).not.toBeNull();
    expect(vm!.headingKo).toBe("정의 없음: def-7f3a");
    expect(vm!.kindLabelKo).toBe(MISSING_DEF_PLACEHOLDER_KIND_KO);
    expect(vm!.blockingTagKo).toBe(MISSING_DEF_BLOCKING_TAG_KO);
    expect(vm!.blockingGlyph).toBe(MISSING_DEF_BLOCKING_GLYPH);

    // Mass & inertia MUST be empty (null value, "–" glyph, "정의 없음" label, null badge — zero numbers!).
    expect(vm!.mass).toEqual({
      value: null,
      displayValue: MISSING_DEF_EMPTY_VALUE_GLYPH,
      unit: "kg",
      statusLabelKo: MISSING_DEF_LABEL_KO,
      badge: null,
    });
    expect(vm!.inertia).toEqual({
      value: null,
      displayValue: MISSING_DEF_EMPTY_VALUE_GLYPH,
      unit: "kg·m²",
      statusLabelKo: MISSING_DEF_LABEL_KO,
      badge: null,
    });

    expect(vm!.hasGeometry).toBe(false);
    expect(vm!.shapeLabelKo).toBe(MISSING_DEF_NO_SHAPE_LABEL_KO);

    // Pose & joint references are read-only and preserve stored values & V5 badge.
    expect(vm!.pose.readOnly).toBe(true);
    expect(vm!.pose.headerKo).toBe(MISSING_DEF_POSE_READONLY_HEADER_KO);
    expect(vm!.pose.badge).toBe("declared");
    expect(vm!.pose.badgeLabelKo).toBe("사용자 선언");
    expect(vm!.pose.positionSummaryKo).toBe("0.4 · 0 · 0.62");

    const refs = listPlaceholderJointReferences(project, "beam-missing-1");
    expect(refs).toHaveLength(1);
    expect(refs[0]!.summaryKo).toBe("차체 · top-snap");
    expect(vm!.jointReferencesSummaryKo).toBe("차체 · top-snap");

    // Studio surface allows reconnect & delete, with delete dialog default focus on "취소" (SC-15 S15d).
    expect(vm!.canReconnect).toBe(true);
    expect(vm!.canDelete).toBe(true);
    expect(vm!.deleteConfirmDialog).toEqual({
      titleKo: MISSING_DEF_DELETE_CONFIRM_TITLE_KO,
      bodyKo: MISSING_DEF_DELETE_CONFIRM_BODY_KO,
      defaultFocus: "cancel",
      cancelLabelKo: MISSING_DEF_ACTION_CANCEL_KO,
      confirmLabelKo: MISSING_DEF_ACTION_DELETE_KO,
    });
  });

  it("handles missing-material placeholder inspector with empty mass/inertia while retaining part shape note", () => {
    const { project } = makeProjectWithMissingBeam();
    project.design!.instances![0]!.material = "missing-alloy-x";

    const vm = buildMissingDefinitionInspectorViewModel({
      project,
      instanceId: "chassis-1",
    });
    expect(vm).not.toBeNull();
    expect(vm!.missingKind).toBe("material");
    expect(vm!.headingKo).toBe("정의 없음: missing-alloy-x");
    expect(vm!.mass.value).toBeNull();
    expect(vm!.mass.displayValue).toBe("–");
    expect(vm!.inertia.value).toBeNull();
    expect(vm!.inertia.displayValue).toBe("–");
    expect(vm!.hasGeometry).toBe(true);
    expect(vm!.shapeLabelKo).toContain("재질 정의 없음");
  });
});

// ---------------------------------------------------------------------------
// 2. DoD 2: Run / Verdict / Export Lock Gate (SC-15 S16)
// ---------------------------------------------------------------------------

describe("C-07 run/verdict/export lock gate (DoD 2, SC-15 S16)", () => {
  it("locks compile, run, verdict, and export_halo with aria-disabled and lists missing IDs", () => {
    const { project } = makeProjectWithMissingBeam();
    const gate = evaluateActionLockGate({
      project,
      externalBlockers: [
        {
          id: "thruster-no-propellant",
          level: "L0",
          messageKo: "추진제 없는 추력기 · 냉가스 추력기",
          targetCount: 2,
        },
      ],
    });

    expect(gate.complete).toBe(false);
    expect(gate.playbackAllowed).toBe(true);
    expect(gate.rerunAllowed).toBe(false);

    // Run & verdict have both L0 precheck blocker (first) + missing-definition blocker (second) = 2건 (SC-15 S16a/b).
    expect(gate.run.locked).toBe(true);
    expect(gate.run.ariaDisabled).toBe(true);
    expect(gate.run.focusable).toBe(true);
    expect(gate.run.reasonCount).toBe(2);
    expect(gate.run.inlineReasonKo).toBe("실행을 막는 이유 2건");
    expect(gate.run.reasons.map((r) => r.kind)).toEqual(["l0_precheck", "missing_definition"]);
    expect(gate.run.missingEntries.map((e) => e.id)).toEqual(["def-7f3a"]);

    expect(gate.verdict.locked).toBe(true);
    expect(gate.verdict.reasonCount).toBe(2);

    // Export (SC-15 S16c) is blocked by missing definitions (not propellant L0 check) = 1건.
    expect(gate.exportHalo.locked).toBe(true);
    expect(gate.exportHalo.ariaDisabled).toBe(true);
    expect(gate.exportHalo.reasonCount).toBe(1);
    expect(gate.exportHalo.inlineReasonKo).toBe("실행을 막는 이유 1건");
    expect(gate.exportHalo.reasons[0]!.kind).toBe("missing_definition");
    expect(gate.exportHalo.missingEntries[0]!.id).toBe("def-7f3a");

    // Studio mode mapping matches primary action buttons.
    expect(lockStateForStudioMode(gate, "build").operation).toBe("run");
    expect(lockStateForStudioMode(gate, "run").operation).toBe("run");
    expect(lockStateForStudioMode(gate, "judge").operation).toBe("verdict");
    expect(lockStateForStudioMode(gate, "halo").operation).toBe("export_halo");
    expect(BLOCKED_OPERATION_LABELS_KO.export_halo).toBe("내보내기");
  });

  it("reports engine offline reason cleanly alongside SC-01 S9 / SC-15 S16(d)", () => {
    const completeCar = loadFourWheelCar();
    const gate = evaluateActionLockGate({ project: completeCar, engineOnline: false });

    expect(gate.complete).toBe(true);
    expect(gate.run.locked).toBe(true);
    expect(gate.run.inlineReasonKo).toBe(MISSING_DEF_ENGINE_OFFLINE_REASON_KO);
    expect(gate.run.reasons[0]!.kind).toBe("engine_offline");
    expect(gate.playbackAllowed).toBe(true);
    expect(gate.rerunAllowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. DoD 3: Shared Play Page Read-Only Mode (SC-09 / SC-15 S15(e))
// ---------------------------------------------------------------------------

describe("C-07 shared play page read-only mode (DoD 3, SC-15 S15(e))", () => {
  it("shows identical '정의 없음' display without edit/reconnect/delete, allows recorded playback, and blocks only re-run", () => {
    const { project, compatibleBeamB } = makeProjectWithMissingBeam();
    const published: Publish[] = [];
    const requests: Request[] = [];

    const controller = new MissingDefinitionController({
      project,
      surface: "shared_play",
      onPublish: (m) => published.push(m),
      onRequest: (r) => requests.push(r),
    });

    const vm = controller.getInspectorViewModel("beam-missing-1")!;
    expect(vm.surface).toBe("shared_play");
    expect(vm.panelHeaderKo).toBe(MISSING_DEF_PLAY_HEADER_KO);
    expect(vm.headingKo).toBe("정의 없음: def-7f3a");
    expect(vm.mass.value).toBeNull();
    expect(vm.mass.displayValue).toBe("–");
    expect(vm.inertia.value).toBeNull();
    expect(vm.shapeLabelKo).toBe(MISSING_DEF_NO_SHAPE_LABEL_KO);
    expect(vm.canReconnect).toBe(false);
    expect(vm.canDelete).toBe(false);
    expect(vm.deleteConfirmDialog).toBeNull();
    expect(vm.readOnlyBannerKo).toBe(MISSING_DEF_PLAY_BANNER_KO);
    expect(vm.readOnlyNoteKo).toBe(MISSING_DEF_PLAY_NO_EDIT_NOTE_KO);

    const gate = controller.getLockGate();
    expect(gate.playbackAllowed).toBe(true);
    expect(gate.rerunAllowed).toBe(false);
    expect(gate.sharedPlayNoticeKo).toBe(MISSING_DEF_PLAY_BANNER_KO);
    expect(gate.run.canOpenChecklist).toBe(false);

    // Every mutating operation is rejected with zero wire messages emitted.
    const reconnectAttempt = controller.reconnectPart({
      missingPartId: "def-7f3a",
      targetPart: compatibleBeamB,
    });
    expect(reconnectAttempt.accepted).toBe(false);
    expect(reconnectAttempt.rejectionMessageKo).toBe(MISSING_DEF_PLAY_NO_EDIT_NOTE_KO);

    const deleteAttempt = controller.deleteMissingInstances({
      missingKind: "part",
      missingId: "def-7f3a",
    });
    expect(deleteAttempt.accepted).toBe(false);

    expect(controller.undo().performed).toBe(false);
    expect(controller.redo().performed).toBe(false);
    expect(published).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Candidate Catalog Reconnection Suggestions (SC-15 S15(b))
// ---------------------------------------------------------------------------

describe("C-07 candidate catalog reconnection suggestions (SC-15 S15(b))", () => {
  it("filters part candidates by joint snap & parameter compatibility, ranks exact ID first, and supports search", () => {
    const { project, compatibleBeamA, compatibleBeamB, incompatiblePart } =
      makeProjectWithMissingBeam();

    const compatible = suggestReconnectCandidates({
      project,
      missingKind: "part",
      missingId: "def-7f3a",
      catalog: {
        parts: [incompatiblePart, compatibleBeamA, compatibleBeamB],
      },
    });

    // Incompatible axle-hub and chassis (no "base" snap, no "length" param) are filtered out.
    expect(compatible.map((c) => c.id)).toEqual(["def-7f3a", "beam-def-a"]);
    expect(compatible[0]!.exactIdMatch).toBe(true);
    expect(compatible[0]!.primaryBadge).toBe("cite");
    expect(compatible[0]!.primaryBadgeLabelKo).toBe("인용");
    expect(compatible[0]!.previewFields.length).toBeGreaterThan(0);

    // Search narrows down to matching candidate by Korean display name or ID.
    const searched = suggestReconnectCandidates({
      project,
      missingKind: "part",
      missingId: "def-7f3a",
      catalog: {
        parts: [incompatiblePart, compatibleBeamA, compatibleBeamB],
      },
      query: "정의 A",
    });
    expect(searched.map((c) => c.id)).toEqual(["beam-def-a"]);

    // With onlyCompatible: false, incompatible candidates expose concrete Korean issues.
    const all = suggestReconnectCandidates({
      project,
      missingKind: "part",
      missingId: "def-7f3a",
      catalog: {
        parts: [incompatiblePart, compatibleBeamA],
      },
      onlyCompatible: false,
    });
    const bad = all.find((c) => c.id === "axle-hub")!;
    expect(bad.compatible).toBe(false);
    expect(bad.compatibilityIssues.map((i) => i.code)).toContain("incompatible_snap_kind");
    expect(bad.compatibilityIssues.map((i) => i.code)).toContain("unknown_parameter");
  });

  it("detects parameter range and unit mismatches during compatibility check", () => {
    const { project, compatibleBeamA } = makeProjectWithMissingBeam();
    // Set an out-of-range length parameter (5.0 m > max 2.0 m).
    project.design!.instances![1]!.parameters = [
      {
        name: "length",
        unit: "m",
        value: 5.0,
        badge: "declared",
        source: TEST_SOURCE,
      },
    ];
    const rangeIssues = checkPartCandidateCompatibility({
      project,
      candidatePart: compatibleBeamA,
      targetInstanceIds: ["beam-missing-1"],
    });
    expect(rangeIssues.map((i) => i.code)).toEqual(["parameter_out_of_range"]);

    // Set a unit mismatch (kg instead of m).
    project.design!.instances![1]!.parameters = [
      {
        name: "length",
        unit: "kg",
        value: 0.5,
        badge: "declared",
        source: TEST_SOURCE,
      },
    ];
    const unitIssues = checkPartCandidateCompatibility({
      project,
      candidatePart: compatibleBeamA,
      targetInstanceIds: ["beam-missing-1"],
    });
    expect(unitIssues.map((i) => i.code)).toEqual(["parameter_unit_mismatch"]);
  });

  it("suggests built-in cited materials for a missing material ID with exact-ID priority", () => {
    const { project } = makeProjectWithMissingBeam();
    project.design!.instances![0]!.material = "al6061-t6";

    const candidates = suggestReconnectCandidates({
      project,
      missingKind: "material",
      missingId: "al6061-t6",
    });

    expect(candidates.length).toBeGreaterThanOrEqual(BUILTIN_MATERIAL_CATALOG.length);
    expect(candidates[0]!.id).toBe("al6061-t6");
    expect(candidates[0]!.exactIdMatch).toBe(true);
    expect(candidates[0]!.primaryBadge).toBe("cite");
    expect(candidates[0]!.previewFields[0]!.labelKo).toBe("밀도");
    expect(candidates[0]!.previewFields[0]!.unit).toBe("kg/m³");
  });

  it("suggests built-in part catalog entries when a built-in part ID is missing", () => {
    const beamDef = BUILTIN_PART_DEFS.find((p) => p.id === "beam")!;
    const project: Project = {
      design: {
        materials: [BUILTIN_MATERIAL_CATALOG[0]!.material],
        parts: [],
        instances: [
          {
            id: "beam-1",
            part: "beam",
            material: BUILTIN_MATERIAL_CATALOG[0]!.id,
            parameters: [],
            pose: makePose(0, 0, 0.2),
          },
        ],
        joints: [],
        actuators: [],
      },
      world: { planet: "earth", terrain_props: [] },
    };

    const candidates = suggestReconnectCandidates({
      project,
      missingKind: "part",
      missingId: "beam",
    });
    expect(candidates[0]!.id).toBe(beamDef.id);
    expect(candidates[0]!.exactIdMatch).toBe(true);
    expect(candidates[0]!.origin).toBe("builtin_catalog");
  });
});

// ---------------------------------------------------------------------------
// 5. Atomic Reconnect, V5 Badge Update, Lock Release, and Undo/Redo (C-06 / C-07)
// ---------------------------------------------------------------------------

describe("C-07 atomic reconnect commands, V5 badge update, lock release, and undo/redo", () => {
  it("reconnects all 4 missing wheel placeholders in Project.four-wheel-car.json with one AddPartDef, unlocks gates, and reverses via undo/redo", () => {
    const completeCar = loadFourWheelCar();
    const wheelDef = (completeCar.design?.parts ?? []).find((p) => p.id === "wheel")!;

    // Remove the `wheel` definition to create 4 placeholders (exact C-06 fixture).
    const brokenCar: Project = structuredClone(completeCar);
    brokenCar.design!.parts = (brokenCar.design?.parts ?? []).filter((p) => p.id !== "wheel");

    const published: Publish[] = [];
    const requests: Request[] = [];

    const controller = new MissingDefinitionController({
      project: brokenCar,
      baseRevision: 4,
      currentVerdict: "valid",
      onPublish: (msg) => published.push(msg),
      onRequest: (req) => requests.push(req),
    });

    // Initially locked across all 4 operations with 4 placeholder wheels.
    const initialReport = controller.getReport();
    expect(initialReport.complete).toBe(false);
    expect(initialReport.entries).toHaveLength(1);
    expect(initialReport.entries[0]!.instanceIds).toEqual([
      "wheel-rl",
      "wheel-rr",
      "wheel-fl",
      "wheel-fr",
    ]);
    const initialGate = controller.getLockGate();
    expect(initialGate.compile.locked).toBe(true);
    expect(initialGate.run.locked).toBe(true);
    expect(initialGate.verdict.locked).toBe(true);
    expect(initialGate.exportHalo.locked).toBe(true);

    // Reconnect using exact-ID wheel definition -> single atomic `add_part_def`.
    const reconnect = controller.reconnectPart({
      missingPartId: "wheel",
      targetPart: wheelDef,
    });

    expect(reconnect.accepted).toBe(true);
    expect(reconnect.strategy).toBe("add_part_def");
    expect(reconnect.command).toMatchObject({ type: "add_part_def" });
    expect(reconnect.affectedInstanceIds).toEqual([
      "wheel-rl",
      "wheel-rr",
      "wheel-fl",
      "wheel-fr",
    ]);
    expect(reconnect.noticeKo).toBe(MISSING_DEF_RECONNECT_SUCCESS_NOTICE_KO);

    // V5 badge updates populated for all 4 instances + active verdict invalidated.
    expect(reconnect.badgeUpdates).toHaveLength(4);
    expect(reconnect.badgeUpdates[0]!.previousBadge).toBeNull();
    expect(reconnect.badgeUpdates[0]!.nextBadge).toBeTruthy();
    expect(reconnect.badgeUpdates[0]!.source.ref.length).toBeGreaterThan(0);
    expect(reconnect.verdict.verdictState).toBe("invalid");
    expect(reconnect.verdict.invalidationLabelKo).toBe(POSE_VERDICT_INVALIDATED_LABEL);

    // Wire Publish emitted with base_revision 4.
    expect(published).toHaveLength(1);
    expect(published[0]!.base_revision).toBe(4);
    expect(published[0]!.command.type).toBe("add_part_def");

    // Lock gate is now completely unlocked!
    const unlockedGate = controller.getLockGate();
    expect(unlockedGate.complete).toBe(true);
    expect(unlockedGate.compile.locked).toBe(false);
    expect(unlockedGate.run.locked).toBe(false);
    expect(unlockedGate.verdict.locked).toBe(false);
    expect(unlockedGate.exportHalo.locked).toBe(false);
    expect(unlockedGate.rerunAllowed).toBe(true);

    // Undo restores all 4 placeholders and re-locks compile/run/verdict/export in one step.
    const undone = controller.undo();
    expect(undone.performed).toBe(true);
    expect(undone.request).toMatchObject({ type: "request", action: "undo" });
    expect(undone.report.complete).toBe(false);
    expect(undone.report.entries[0]!.id).toBe("wheel");
    expect(undone.lockGate.run.locked).toBe(true);
    expect(undone.lockGate.exportHalo.locked).toBe(true);

    // Redo re-connects and unlocks again in one step.
    const redone = controller.redo();
    expect(redone.performed).toBe(true);
    expect(redone.request).toMatchObject({ type: "request", action: "redo" });
    expect(redone.report.complete).toBe(true);
    expect(redone.lockGate.run.locked).toBe(false);
    expect(redone.lockGate.exportHalo.locked).toBe(false);
    expect(requests.map((r) => r.action)).toEqual(["undo", "redo"]);
  });

  it("relinks to a different catalog part ID via ONE atomic CommandBatch([add_part_def, relink_instance]) and updates V5 badge to 'cite'", () => {
    const { project, compatibleBeamA } = makeProjectWithMissingBeam();
    const originalSnapshot = JSON.stringify(project);

    const result = planReconnectMissingPart({
      project,
      missingPartId: "def-7f3a",
      targetPart: compatibleBeamA,
      commandId: "cmd-relink-1",
      baseRevision: 2,
    });

    // D1: input project is never mutated.
    expect(JSON.stringify(project)).toBe(originalSnapshot);

    expect(result.accepted).toBe(true);
    expect(result.strategy).toBe("add_part_def_and_relink");
    expect(result.command?.type).toBe("batch");
    const batch = result.command as CommandBatch;
    expect(batch.commands.map((c) => c.type)).toEqual(["add_part_def", "relink_instance"]);
    expect(result.publish?.command.type).toBe("batch");
    expect(result.updatedReport.complete).toBe(true);

    // Pose & joint references are preserved verbatim (SC-15 S15c).
    const relinkedInst = (result.updatedProject!.design?.instances ?? []).find(
      (i) => i.id === "beam-missing-1",
    )!;
    expect(relinkedInst.part).toBe("beam-def-a");
    expect(relinkedInst.pose).toEqual(project.design!.instances![1]!.pose);
    expect(result.updatedProject!.design?.joints).toEqual(project.design?.joints);

    // V5 badge updated from null -> "cite" ("인용").
    expect(result.badgeUpdates).toHaveLength(1);
    expect(result.badgeUpdates[0]!.nextBadge).toBe("cite");
    expect(result.badgeUpdates[0]!.nextBadgeLabelKo).toBe("인용");
    expect(result.badgeUpdates[0]!.source).toEqual(CITED_SOURCE);
  });

  it("relinks to a part already carried in the project using only relink_instance (no duplicate add_part_def)", () => {
    const completeCar = loadFourWheelCar();
    const renamed: Project = structuredClone(completeCar);
    for (const inst of renamed.design?.instances ?? []) {
      if (inst.part === "wheel") inst.part = "wheel-v1";
    }
    const carriedWheel = (renamed.design?.parts ?? []).find((p) => p.id === "wheel")!;

    const result = planReconnectMissingPart({
      project: renamed,
      missingPartId: "wheel-v1",
      targetPart: carriedWheel,
      commandId: "cmd-carried-relink",
      baseRevision: 1,
    });

    expect(result.accepted).toBe(true);
    expect(result.strategy).toBe("relink_instance");
    expect(result.commands.every((c) => c.type === "relink_instance")).toBe(true);
    expect(result.commands).toHaveLength(4);
    expect(result.command?.type).toBe("batch");
    expect(result.updatedReport.complete).toBe(true);
  });

  it("rejects reconnecting an incompatible part without mutating state or emitting Publish", () => {
    const { project, incompatiblePart } = makeProjectWithMissingBeam();
    const published: Publish[] = [];
    const controller = new MissingDefinitionController({
      project,
      onPublish: (m) => published.push(m),
    });

    const result = controller.reconnectPart({
      missingPartId: "def-7f3a",
      targetPart: incompatiblePart,
    });

    expect(result.accepted).toBe(false);
    expect(result.strategy).toBe("rejected");
    expect(result.command).toBeNull();
    expect(result.publish).toBeNull();
    expect(result.compatibilityIssues.length).toBeGreaterThan(0);
    expect(result.rejectionMessageKo).toBeTruthy();
    expect(published).toHaveLength(0);
    expect(controller.getLockGate().run.locked).toBe(true);
  });

  it("reconnects a missing material via AddMaterialDef or batch([add_material_def, set_instance_material]) and supports undo/redo", () => {
    const { project } = makeProjectWithMissingBeam();
    // Fix the missing part first so only a missing material remains.
    project.design!.parts!.push(
      makeBoxPart({
        id: "def-7f3a",
        name: "원본 빔",
        includeLengthParam: true,
        snaps: [makeSnap({ id: "base", kind: "end", accepts: ["face"] })],
      }),
    );
    project.design!.instances![0]!.material = "legacy-al";

    const builtinAl = BUILTIN_MATERIAL_CATALOG.find((m) => m.id === "al6061-t6")!.material;
    const plan = planReconnectMissingMaterial({
      project,
      missingMaterialId: "legacy-al",
      targetMaterial: builtinAl,
      commandId: "cmd-mat-1",
      baseRevision: 3,
    });

    expect(plan.accepted).toBe(true);
    expect(plan.strategy).toBe("add_material_def_and_assign");
    expect(plan.commands.map((c) => c.type)).toEqual([
      "add_material_def",
      "set_instance_material",
    ]);
    expect(plan.updatedReport.complete).toBe(true);
    expect(plan.badgeUpdates[0]!.nextBadge).toBe("cite");
    expect(plan.badgeUpdates[0]!.nextBadgeLabelKo).toBe("인용");

    // Controller undo/redo roundtrip for missing material.
    const controller = new MissingDefinitionController({ project });
    expect(controller.getLockGate().run.locked).toBe(true);

    const applied = controller.reconnectMaterial({
      missingMaterialId: "legacy-al",
      targetMaterial: builtinAl,
    });
    expect(applied.accepted).toBe(true);
    expect(controller.getLockGate().run.locked).toBe(false);

    const undone = controller.undo();
    expect(undone.performed).toBe(true);
    expect(undone.lockGate.run.locked).toBe(true);
    expect(undone.report.missingMaterials[0]!.id).toBe("legacy-al");

    const redone = controller.redo();
    expect(redone.performed).toBe(true);
    expect(redone.lockGate.run.locked).toBe(false);
  });

  it("deletes placeholder instances with dangling joints in one atomic batch, unlocks gates, and restores placeholders on undo", () => {
    const { project } = makeProjectWithMissingBeam();
    const published: Publish[] = [];
    const controller = new MissingDefinitionController({
      project,
      onPublish: (m) => published.push(m),
    });

    expect(controller.getLockGate().run.locked).toBe(true);
    expect(controller.getProject().design?.joints ?? []).toHaveLength(1);

    const deleted = controller.deleteMissingInstances({
      missingKind: "part",
      missingId: "def-7f3a",
    });
    expect(deleted.accepted).toBe(true);
    expect(deleted.deleteResult!.deletedInstanceIds).toEqual(["beam-missing-1"]);
    expect(deleted.deleteResult!.removedJointIds).toEqual(["j-chassis-beam"]);
    expect(deleted.deleteResult!.commands.map((c) => c.type)).toEqual([
      "remove_joint",
      "remove_instance",
    ]);
    expect(published).toHaveLength(1);
    expect(published[0]!.command.type).toBe("batch");

    // Placeholder & joint gone; gates unlocked.
    expect((controller.getProject().design?.instances ?? []).map((i) => i.id)).toEqual([
      "chassis-1",
    ]);
    expect(controller.getProject().design?.joints ?? []).toHaveLength(0);
    expect(deleted.report.complete).toBe(true);
    expect(deleted.lockGate.run.locked).toBe(false);
    expect(deleted.lockGate.exportHalo.locked).toBe(false);

    // One undo restores both the placeholder instance and its joint cleanly (C-06).
    const undone = controller.undo();
    expect(undone.performed).toBe(true);
    expect((undone.project.design?.instances ?? []).map((i) => i.id)).toEqual([
      "chassis-1",
      "beam-missing-1",
    ]);
    expect(undone.project.design?.joints ?? []).toHaveLength(1);
    expect(undone.lockGate.run.locked).toBe(true);

    // Stateless planner also preserves immutability.
    const planned = planDeleteMissingDefinitionInstances({
      project,
      missingKind: "part",
      missingId: "def-7f3a",
      commandId: "del-1",
    });
    expect(planned.updatedReport.complete).toBe(true);
    expect(project.design?.instances ?? []).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 6. V1 / V5 Honesty & Forbidden Copy Audit
// ---------------------------------------------------------------------------

describe("C-07 V1/V5 honesty invariants and copy audit", () => {
  it("contains zero forbidden marketing/fabrication phrases in all generated copy", () => {
    const { project, compatibleBeamB } = makeProjectWithMissingBeam();
    const vmStudio = buildMissingDefinitionInspectorViewModel({
      project,
      instanceId: "beam-missing-1",
      surface: "studio",
    })!;
    const vmPlay = buildMissingDefinitionInspectorViewModel({
      project,
      instanceId: "beam-missing-1",
      surface: "shared_play",
    })!;
    const gate = evaluateActionLockGate({ project });
    const reconnect = planReconnectMissingPart({
      project,
      missingPartId: "def-7f3a",
      targetPart: compatibleBeamB,
      commandId: "cmd-audit",
    });

    const corpus = JSON.stringify({ vmStudio, vmPlay, gate, reconnect });
    for (const forbidden of FORBIDDEN_MISSING_DEF_TERMS) {
      expect(corpus).not.toContain(forbidden);
    }
  });
});
