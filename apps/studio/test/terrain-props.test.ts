import type {
  AddTerrainProp,
  Instance,
  PartDef,
  Project,
  Publish,
  RampProp,
  RemoveTerrainProp,
  ReplaceTerrainProp,
  Request,
  StepProp,
  TerrainProp,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDefaultCamera, WorkbenchViewport } from "../src/viewport/index.ts";
import {
  buildAddTerrainPropCommand,
  buildRemoveTerrainPropCommand,
  buildReplaceTerrainPropCommand,
  buildTerrainProp,
  buildTerrainPropOpenAiToolSpecs,
  buildTerrainPropViewportMeshes,
  DEFAULT_TERRAIN_BOUNDS,
  describeTerrainPropBadges,
  doTerrainPropsOverlap,
  findOverlappingInstanceId,
  invalidateVerdictOnTerrainPropChange,
  nextUniqueTerrainPropId,
  normalizeYawRad,
  patchTerrainProp,
  projectTerrainPropMeshes,
  rampLocalVertices,
  stepLocalVertices,
  TERRAIN_PROP_AGENT_TOOL_DESCRIPTORS,
  TERRAIN_PROP_PRESETS,
  TERRAIN_PROP_SOURCE_REF,
  TERRAIN_PROP_VERDICT_INVALIDATED_LABEL,
  TerrainPropPlacementController,
  terrainPropTopHeightM,
  terrainPropWorldAabb,
  terrainPropWorldVertices,
  validateTerrainProp,
} from "../src/world/terrain-props.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const SRC = { ref: "unit test terrain-props fixture" } as const;

function makeBoxPart(id: string, sx: number, sy: number, sz: number): PartDef {
  return {
    id,
    name: id,
    parameters: [],
    snap_points: [],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "body",
          operation: "add",
          primitive: {
            kind: "box",
            size_x: { offset: sx, terms: [] },
            size_y: { offset: sy, terms: [] },
            size_z: { offset: sz, terms: [] },
          },
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
        },
      ],
    },
  };
}

function makeProject(options: {
  readonly props?: TerrainProp[];
  readonly instances?: Instance[];
  readonly parts?: PartDef[];
  readonly materialIds?: string[];
} = {}): Project {
  const materials = (options.materialIds ?? ["steel-a36"]).map((id) => ({
    id,
    name: id,
    density: { badge: "declared" as const, source: SRC, value: 7850, unit: "kg/m^3" as const },
    yield_strength: { badge: "declared" as const, source: SRC, value: 2.5e8, unit: "Pa" as const },
    elastic_modulus: { badge: "declared" as const, source: SRC, value: 2.0e11, unit: "Pa" as const },
    friction: { badge: "declared" as const, source: SRC, value: 0.23, unit: "1" as const },
  }));
  return {
    design: {
      materials,
      parts: options.parts ?? [],
      instances: options.instances ?? [],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
    world: {
      planet: "earth",
      terrain_props: options.props ?? [],
    },
  };
}

describe("terrain prop geometry & viewport projection", () => {
  it("computes exact ramp wedge (6 vertices) and step box (8 vertices) matching compiler/terrain.py", () => {
    const incline = Math.atan(0.5);
    const rampVerts = rampLocalVertices(2.0, 1.0, incline);
    expect(rampVerts).toHaveLength(6);
    expect(rampVerts[0]).toEqual({ x: -1, y: -0.5, z: 0 });
    expect(rampVerts[1]).toEqual({ x: 1, y: -0.5, z: 0 });
    expect(rampVerts[2]?.x).toBeCloseTo(1, 10);
    expect(rampVerts[2]?.y).toBeCloseTo(-0.5, 10);
    expect(rampVerts[2]?.z).toBeCloseTo(1.0, 10);
    expect(rampVerts[5]?.y).toBeCloseTo(0.5, 10);
    expect(rampVerts[5]?.z).toBeCloseTo(1.0, 10);

    const stepVerts = stepLocalVertices(1.0, 0.5, 0.25);
    expect(stepVerts).toHaveLength(8);
    expect(stepVerts[0]).toEqual({ x: -0.5, y: -0.25, z: 0 });
    expect(stepVerts[6]).toEqual({ x: 0.5, y: 0.25, z: 0.25 });
  });

  it("rotates prop vertices by yaw about +Z and builds world AABB", () => {
    const prop = buildTerrainProp({
      kind: "ramp",
      id: "ramp-yaw",
      x: 3.0,
      y: 1.0,
      yaw: Math.PI / 2,
      length: 2.0,
      width: 1.0,
      incline: Math.atan(0.25),
    });
    const verts = terrainPropWorldVertices(prop);
    expect(verts).toHaveLength(6);
    // local +x (+1, 0) rotated +90 deg -> world (0, +1) => (3, 2)
    const aabb = terrainPropWorldAabb(prop);
    expect(aabb.min.x).toBeCloseTo(2.5, 6);
    expect(aabb.max.x).toBeCloseTo(3.5, 6);
    expect(aabb.min.y).toBeCloseTo(0.0, 6);
    expect(aabb.max.y).toBeCloseTo(2.0, 6);
    expect(aabb.min.z).toBeCloseTo(0.0, 6);
    expect(aabb.max.z).toBeCloseTo(0.5, 6);
    expect(terrainPropTopHeightM(prop)).toBeCloseTo(0.5, 6);
  });

  it("projects ramp (5 faces) and step (6 faces) meshes for WorkbenchViewport", () => {
    const ramp = buildTerrainProp({
      kind: "ramp",
      id: "ramp-1",
      x: 1.5,
      y: 0.0,
      length: 2.0,
      width: 1.0,
      incline: 0.3,
    });
    const step = buildTerrainProp({
      kind: "step",
      id: "step-1",
      x: -1.5,
      y: 0.0,
      length: 1.0,
      width: 0.8,
      height: 0.25,
    });
    const project = makeProject({ props: [ramp, step] });
    const meshes = buildTerrainPropViewportMeshes(project);
    expect(meshes).toHaveLength(2);

    const cam = createDefaultCamera({ distanceM: 8.0 });
    const projected = projectTerrainPropMeshes(meshes, cam, { width: 960, height: 600 });
    expect(projected).toHaveLength(2);
    const rampProj = projected.find((p) => p.mesh.id === "ramp-1")!;
    const stepProj = projected.find((p) => p.mesh.id === "step-1")!;
    expect(rampProj.faces).toHaveLength(5);
    expect(stepProj.faces).toHaveLength(6);
    expect(rampProj.faces.some((f) => f.name === "slope")).toBe(true);
    expect(stepProj.faces.some((f) => f.name === "top")).toBe(true);
  });
});

describe("WorkbenchViewport terrain prop rendering", () => {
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

  it("renders world.terrain_props as triangular prism ramp and box step SVG groups", () => {
    const ramp = buildTerrainProp({
      kind: "ramp",
      id: "launch-ramp",
      x: 1.0,
      y: 0.0,
      length: 2.0,
      width: 1.0,
      incline: 0.25,
    });
    const step = buildTerrainProp({
      kind: "step",
      id: "curb-step",
      x: -1.5,
      y: 0.5,
      length: 1.0,
      width: 0.6,
      height: 0.2,
    });
    const project = makeProject({ props: [ramp, step] });
    const selected: string[] = [];

    act(() => {
      root.render(
        createElement(WorkbenchViewport, {
          project,
          selectedTerrainPropId: "launch-ramp",
          onSelectTerrainProp: (id) => selected.push(id),
        }),
      );
    });

    const region = container.querySelector('[role="region"]');
    expect(region?.getAttribute("data-terrain-prop-count")).toBe("2");

    const rampGroup = container.querySelector('[data-terrain-prop-id="launch-ramp"]');
    const stepGroup = container.querySelector('[data-terrain-prop-id="curb-step"]');
    expect(rampGroup?.getAttribute("data-terrain-prop-kind")).toBe("ramp");
    expect(rampGroup?.getAttribute("data-selected")).toBe("true");
    expect(rampGroup?.querySelectorAll("polygon")).toHaveLength(5);
    expect(stepGroup?.getAttribute("data-terrain-prop-kind")).toBe("step");
    expect(stepGroup?.querySelectorAll("polygon")).toHaveLength(6);

    act(() => {
      stepGroup?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(selected).toEqual(["curb-step"]);
  });
});

describe("terrain prop validation (bounds, dimensions, material, collision)", () => {
  it("validates bounds, positive dimensions, incline range, and material references", () => {
    const project = makeProject({ materialIds: ["steel-a36"] });

    const outOfBounds = buildTerrainProp({
      kind: "step",
      id: "far-step",
      x: DEFAULT_TERRAIN_BOUNDS.maxX + 5,
      y: 0,
      length: 1,
      width: 1,
      height: 0.5,
    });
    expect(
      validateTerrainProp({ project, prop: outOfBounds, mode: "add" }).primaryIssue?.code,
    ).toBe("out_of_bounds");

    const badIncline = buildTerrainProp({
      kind: "ramp",
      id: "steep-ramp",
      x: 0,
      y: 0,
      length: 2,
      width: 1,
      incline: Math.PI / 2,
    });
    expect(
      validateTerrainProp({ project, prop: badIncline, mode: "add" }).primaryIssue?.code,
    ).toBe("invalid_incline");

    const zeroDim = buildTerrainProp({
      kind: "step",
      id: "flat-step",
      x: 0,
      y: 0,
      length: 0,
      width: 1,
      height: 0.2,
    });
    expect(
      validateTerrainProp({ project, prop: zeroDim, mode: "add" }).primaryIssue?.code,
    ).toBe("invalid_dimension");

    const badMaterial = buildTerrainProp({
      kind: "step",
      id: "ghost-mat",
      x: 0,
      y: 0,
      length: 1,
      width: 1,
      height: 0.2,
      material: "unobtanium",
    });
    expect(
      validateTerrainProp({ project, prop: badMaterial, mode: "add" }).primaryIssue?.code,
    ).toBe("unknown_material");
  });

  it("detects terrain-prop vs terrain-prop and terrain-prop vs instance overlaps", () => {
    const part = makeBoxPart("chassis", 0.5, 0.5, 0.2);
    const inst: Instance = {
      id: "car-1",
      part: "chassis",
      pose: {
        badge: "declared",
        source: SRC,
        position: { x: 0, y: 0, z: 0.1 },
        orientation: { w: 1, x: 0, y: 0, z: 0 },
      },
    };
    const existingStep = buildTerrainProp({
      kind: "step",
      id: "step-1",
      x: 3.0,
      y: 0.0,
      length: 1.0,
      width: 1.0,
      height: 0.3,
    });
    const project = makeProject({
      parts: [part],
      instances: [inst],
      props: [existingStep],
    });

    const overlappingCar = buildTerrainProp({
      kind: "ramp",
      id: "ramp-on-car",
      x: 0.0,
      y: 0.0,
      length: 1.0,
      width: 1.0,
      incline: 0.3,
    });
    expect(findOverlappingInstanceId(project, overlappingCar)).toBe("car-1");
    expect(
      validateTerrainProp({ project, prop: overlappingCar, mode: "add" }).primaryIssue?.code,
    ).toBe("overlap_instance");

    const overlappingStep = buildTerrainProp({
      kind: "step",
      id: "step-2",
      x: 3.4,
      y: 0.0,
      length: 1.0,
      width: 1.0,
      height: 0.2,
    });
    expect(doTerrainPropsOverlap(existingStep, overlappingStep)).toBe(true);
    expect(
      validateTerrainProp({ project, prop: overlappingStep, mode: "add" }).primaryIssue?.code,
    ).toBe("overlap_terrain_prop");

    // Touching edge-to-edge is separated (not overlapping)
    const adjacentStep = buildTerrainProp({
      kind: "step",
      id: "step-adjacent",
      x: 4.0,
      y: 0.0,
      length: 1.0,
      width: 1.0,
      height: 0.2,
    });
    expect(doTerrainPropsOverlap(existingStep, adjacentStep)).toBe(false);
    expect(validateTerrainProp({ project, prop: adjacentStep, mode: "add" }).valid).toBe(true);
  });
});

describe("TerrainPropPlacementController lifecycle (place/move/resize/remove, undo/redo, V5, V1)", () => {
  it("places ramps, obstacles, and markers via presets and emits standard wire commands", () => {
    const published: Publish[] = [];
    const requests: Request[] = [];
    const invalidations: string[] = [];

    const controller = new TerrainPropPlacementController({
      project: makeProject(),
      initialVerdict: "valid",
      onPublish: (msg) => published.push(msg),
      onRequest: (req) => requests.push(req),
      onVerdictInvalidated: (v) => invalidations.push(v.invalidationLabelKo ?? ""),
    });

    expect(TERRAIN_PROP_PRESETS.map((p) => p.category)).toEqual(["ramp", "obstacle", "marker"]);

    // 1. Place ramp preset -> add_terrain_prop & verdict invalidation
    const r1 = controller.placePreset("ramp", { x: 2.0, y: 0.0 });
    expect(r1.ok).toBe(true);
    expect(r1.command?.type).toBe("add_terrain_prop");
    expect(r1.prop?.kind).toBe("ramp");
    expect(r1.verdict.verdictState).toBe("invalid");
    expect(r1.verdict.verdictInvalidated).toBe(true);
    expect(r1.verdict.invalidationLabelKo).toBe(TERRAIN_PROP_VERDICT_INVALIDATED_LABEL);
    expect(invalidations).toEqual([TERRAIN_PROP_VERDICT_INVALIDATED_LABEL]);
    expect(r1.badges.map((b) => b.field)).toEqual(["placement", "length", "width", "incline"]);
    expect(r1.badges.every((b) => b.badge === "declared" && b.sourceRef === TERRAIN_PROP_SOURCE_REF)).toBe(true);

    // 2. Place obstacle & marker presets
    const r2 = controller.placePreset("obstacle", { x: -3.0, y: 0.0 });
    const r3 = controller.placePreset("marker", { x: 0.0, y: 3.0 });
    expect(r2.ok && r3.ok).toBe(true);
    expect(r2.prop?.kind).toBe("step");
    expect(r3.prop?.kind).toBe("step");
    expect(controller.props.map((p) => p.id)).toEqual(["ramp-1", "obstacle-1", "marker-1"]);

    // 3. Move & resize ramp -> replace_terrain_prop
    const moved = controller.moveProp("ramp-1", { x: 5.0, y: 1.0, yaw: Math.PI / 4 });
    expect(moved.ok).toBe(true);
    expect(moved.command?.type).toBe("replace_terrain_prop");
    expect((moved.prop as RampProp).placement.x).toBe(5.0);
    expect((moved.prop as RampProp).placement.yaw).toBeCloseTo(Math.PI / 4, 8);

    const resized = controller.resizeProp("ramp-1", { length: 3.5, incline: 0.35, material: "steel-a36" });
    expect(resized.ok).toBe(true);
    expect(resized.command?.type).toBe("replace_terrain_prop");
    expect((resized.prop as RampProp).length.value).toBe(3.5);
    expect((resized.prop as RampProp).incline.value).toBe(0.35);
    expect((resized.prop as RampProp).material).toBe("steel-a36");

    // 4. Reject invalid move (overlap with obstacle-1) without publishing or mutating
    const countBefore = published.length;
    const badMove = controller.moveProp("marker-1", { x: -3.0, y: 0.0 });
    expect(badMove.ok).toBe(false);
    expect(badMove.validation.primaryIssue?.code).toBe("overlap_terrain_prop");
    expect(published).toHaveLength(countBefore);

    // 5. Remove marker -> remove_terrain_prop
    const removed = controller.removeProp("marker-1");
    expect(removed.ok).toBe(true);
    expect(removed.command?.type).toBe("remove_terrain_prop");
    expect((removed.command as RemoveTerrainProp).id).toBe("marker-1");
    expect(controller.props.map((p) => p.id)).toEqual(["ramp-1", "obstacle-1"]);

    // 6. Undo/redo restores exact prop list and emits wire Request messages
    expect(controller.canUndo).toBe(true);
    expect(controller.canRedo).toBe(false);

    const u1 = controller.undo(); // restores marker-1
    expect(u1.ok).toBe(true);
    expect(u1.request?.action).toBe("undo");
    expect(controller.props.map((p) => p.id)).toEqual(["ramp-1", "obstacle-1", "marker-1"]);
    expect(controller.canRedo).toBe(true);

    const u2 = controller.undo(); // undoes resize of ramp-1
    expect(u2.ok).toBe(true);
    expect((controller.props[0] as RampProp).length.value).toBe(2.0);
    expect((controller.props[0] as RampProp).material).toBeNull();

    const redo1 = controller.redo(); // reapplies resize of ramp-1
    expect(redo1.ok).toBe(true);
    expect(redo1.request?.action).toBe("redo");
    expect((controller.props[0] as RampProp).length.value).toBe(3.5);

    expect(requests.map((r) => r.action)).toEqual(["undo", "undo", "redo"]);
    expect(published.map((p) => p.command.type)).toEqual([
      "add_terrain_prop",
      "add_terrain_prop",
      "add_terrain_prop",
      "replace_terrain_prop",
      "replace_terrain_prop",
      "remove_terrain_prop",
    ]);
  });

  it("keeps verdict state 'none' when no prior verdict existed and handles empty undo/redo", () => {
    const controller = new TerrainPropPlacementController({
      project: makeProject(),
      initialVerdict: "none",
    });
    expect(controller.undo().ok).toBe(false);
    expect(controller.redo().ok).toBe(false);

    const placed = controller.placeProp({
      kind: "step",
      x: 1,
      y: 1,
      length: 1,
      width: 1,
      height: 0.2,
    });
    expect(placed.ok).toBe(true);
    expect(placed.verdict.verdictState).toBe("none");
    expect(placed.verdict.verdictInvalidated).toBe(false);
    expect(invalidateVerdictOnTerrainPropChange("valid").verdictState).toBe("invalid");
  });

  it("provides pure command/patch/id/yaw helpers and V5 badges", () => {
    const step = buildTerrainProp({
      kind: "step",
      id: "curb-1",
      x: 0,
      y: 0,
      yaw: 3 * Math.PI,
      length: 1.0,
      width: 0.5,
      height: 0.15,
    }) as StepProp;
    expect(step.placement.yaw).toBeCloseTo(Math.PI, 8);
    expect(normalizeYawRad(-Math.PI)).toBeCloseTo(Math.PI, 8);

    const addCmd: AddTerrainProp = buildAddTerrainPropCommand(step, 0);
    const patched = patchTerrainProp(step, { height: 0.3, x: 2.0 });
    const replaceCmd: ReplaceTerrainProp = buildReplaceTerrainPropCommand(patched);
    const removeCmd: RemoveTerrainProp = buildRemoveTerrainPropCommand(step.id);

    expect(addCmd).toMatchObject({ type: "add_terrain_prop", index: 0 });
    expect(replaceCmd.type).toBe("replace_terrain_prop");
    expect((replaceCmd.prop as StepProp).height.value).toBe(0.3);
    expect(removeCmd).toEqual({ type: "remove_terrain_prop", id: "curb-1" });
    expect(nextUniqueTerrainPropId("curb", [step])).toBe("curb-2");
    expect(describeTerrainPropBadges(patched).map((b) => b.field)).toEqual([
      "placement",
      "length",
      "width",
      "height",
    ]);
  });
});

describe("agent & MCP terrain prop tool descriptors", () => {
  it("exposes add/replace/remove terrain prop tool descriptors with strict schemas and no forbidden fields", () => {
    expect(TERRAIN_PROP_AGENT_TOOL_DESCRIPTORS.map((t) => t.name)).toEqual([
      "add_terrain_prop",
      "replace_terrain_prop",
      "remove_terrain_prop",
    ]);

    const openAiSpecs = buildTerrainPropOpenAiToolSpecs();
    expect(openAiSpecs).toHaveLength(3);

    const forbidden: Record<string, true> = {
      gravity: true,
      g: true,
      air_density: true,
      ground_friction: true,
      verdict: true,
      p_success: true,
      pose: true,
      orientation: true,
      quaternion: true,
      yaw: true,
    };

    for (const spec of openAiSpecs) {
      expect(spec.type).toBe("function");
      expect(spec.function.description.length).toBeGreaterThan(0);
      const params = spec.function.parameters as {
        type: string;
        additionalProperties: boolean;
        properties: Record<string, unknown>;
      };
      expect(params.type).toBe("object");
      expect(params.additionalProperties).toBe(false);
      for (const key of Object.keys(params.properties)) {
        expect(forbidden[key]).toBeUndefined();
      }
    }
  });
});
