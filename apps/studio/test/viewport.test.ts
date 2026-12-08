import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Applied, Project, Snapshot } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adaptGridForCameraDistance,
  boundsForInstanceIds,
  buildAgentSelectionContext,
  buildGridGeometry,
  buildInspectorSelection,
  buildPickableInstances,
  buildSelectionContextSnapshot,
  CAMERA_COORDINATE_FRAME,
  cameraBasis,
  cameraEyePosition,
  computeSceneBounds,
  createDefaultCamera,
  createGridConfig,
  createHelloMessage,
  createInitialDocumentState,
  createInitialSelectionState,
  DEFAULT_CAMERA_CONSTRAINTS,
  DEFAULT_GRID_CONFIG,
  DocumentChannelClient,
  dot3,
  focusCameraOnBounds,
  formatMetricStep,
  intersectRayCylinder,
  intersectRayOrientedBox,
  intersectRaySphere,
  length3,
  orbitCamera,
  panCamera,
  pickInstanceAtScreenPoint,
  pickInstancesInScreenBox,
  projectWorldToScreen,
  raycastInstances,
  reduceDocumentServerMessage,
  resetCamera,
  screenPointToRay,
  selectionReducer,
  WorkbenchViewport,
  WORLD_UP,
  zoomCamera,
  type AgentSelectionContext,
  type DocumentSocketLike,
  type InspectorSelectionPayload,
  type ViewportSize,
} from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

const VIEWPORT_960x600: ViewportSize = { width: 960, height: 600 };

function loadExampleProject(): Project {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "Project.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as Project;
}

function makeThreePartProject(): Project {
  const source = { ref: "unit test synthetic geometry" };
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [
        {
          id: "block",
          name: "블록",
          parameters: [],
          snap_points: [],
          specs: [],
          shape: {
            badge: "declared",
            source,
            components: [
              {
                id: "body",
                primitive: {
                  kind: "box",
                  size_x: { offset: 0.4, terms: [] },
                  size_y: { offset: 0.4, terms: [] },
                  size_z: { offset: 0.4, terms: [] },
                },
                operation: "add",
                position: {
                  x: { offset: 0, terms: [] },
                  y: { offset: 0, terms: [] },
                  z: { offset: 0, terms: [] },
                },
                orientation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        },
        {
          id: "wheel",
          name: "바퀴",
          role: "wheel",
          parameters: [],
          snap_points: [],
          specs: [],
          shape: {
            badge: "declared",
            source,
            components: [
              {
                id: "rim",
                primitive: {
                  kind: "cylinder",
                  radius: { offset: 0.15, terms: [] },
                  length: { offset: 0.08, terms: [] },
                },
                operation: "add",
                position: {
                  x: { offset: 0, terms: [] },
                  y: { offset: 0, terms: [] },
                  z: { offset: 0, terms: [] },
                },
                orientation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        },
        {
          id: "ball",
          name: "구체",
          parameters: [],
          snap_points: [],
          specs: [],
          shape: {
            badge: "declared",
            source,
            components: [
              {
                id: "core",
                primitive: {
                  kind: "sphere",
                  radius: { offset: 0.2, terms: [] },
                },
                operation: "add",
                position: {
                  x: { offset: 0, terms: [] },
                  y: { offset: 0, terms: [] },
                  z: { offset: 0, terms: [] },
                },
                orientation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        },
      ],
      instances: [
        {
          id: "block-left",
          part: "block",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: -0.9, y: 0, z: 0.2 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
        {
          id: "wheel-center",
          part: "wheel",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0, y: 0, z: 0.15 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
        {
          id: "ball-right",
          part: "ball",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0.9, y: 0, z: 0.2 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
      ],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
  };
}

describe("B-05a workbench viewport camera (+Z up, right-handed SI)", () => {
  it("constructs an orthonormal right-handed +Z up camera basis", () => {
    expect(CAMERA_COORDINATE_FRAME).toBe("right-handed, +Z up");
    const cam = createDefaultCamera();
    const basis = cameraBasis(cam);

    expect(length3(basis.forward)).toBeCloseTo(1, 6);
    expect(length3(basis.right)).toBeCloseTo(1, 6);
    expect(length3(basis.up)).toBeCloseTo(1, 6);
    expect(dot3(basis.forward, basis.right)).toBeCloseTo(0, 6);
    expect(dot3(basis.forward, basis.up)).toBeCloseTo(0, 6);
    expect(dot3(basis.right, basis.up)).toBeCloseTo(0, 6);
    // +Z up invariant: camera up has positive projection onto world +Z
    expect(dot3(basis.up, WORLD_UP)).toBeGreaterThan(0);

    // Distance from eye to target matches state.distanceM
    const eye = cameraEyePosition(cam);
    const dist = Math.hypot(
      eye.x - cam.target.x,
      eye.y - cam.target.y,
      eye.z - cam.target.z,
    );
    expect(dist).toBeCloseTo(cam.distanceM, 6);
  });

  it("supports orbit, pan, zoom, focus, and reset with deterministic clamping", () => {
    const initial = createDefaultCamera();

    // Orbit updates azimuth & elevation, preserves distance and target, and clamps near poles
    const orbited = orbitCamera(initial, 100, 50);
    expect(orbited.distanceM).toBeCloseTo(initial.distanceM, 6);
    expect(orbited.target).toEqual(initial.target);
    expect(orbited.azimuthRad).not.toBeCloseTo(initial.azimuthRad, 4);
    expect(orbited.elevationRad).toBeGreaterThan(initial.elevationRad);

    const poleClamped = orbitCamera(initial, 0, 50000);
    expect(poleClamped.elevationRad).toBeLessThanOrEqual(
      DEFAULT_CAMERA_CONSTRAINTS.maxElevationRad,
    );
    expect(dot3(cameraBasis(poleClamped).up, WORLD_UP)).toBeGreaterThan(0);

    // Pan translates target in the camera view plane (perpendicular to forward)
    const basisBeforePan = cameraBasis(initial);
    const panned = panCamera(initial, 80, -40, VIEWPORT_960x600);
    const delta = {
      x: panned.target.x - initial.target.x,
      y: panned.target.y - initial.target.y,
      z: panned.target.z - initial.target.z,
    };
    expect(length3(delta)).toBeGreaterThan(0.05);
    expect(dot3(delta, basisBeforePan.forward)).toBeCloseTo(0, 5);

    // Zoom decreases distance on negative wheel notch and clamps to [minDistanceM, maxDistanceM]
    const zoomedIn = zoomCamera(initial, -3);
    expect(zoomedIn.distanceM).toBeLessThan(initial.distanceM);
    const zoomedOut = zoomCamera(initial, 3);
    expect(zoomedOut.distanceM).toBeGreaterThan(initial.distanceM);

    expect(zoomCamera(initial, -1000).distanceM).toBe(
      DEFAULT_CAMERA_CONSTRAINTS.minDistanceM,
    );
    expect(zoomCamera(initial, 1000).distanceM).toBe(
      DEFAULT_CAMERA_CONSTRAINTS.maxDistanceM,
    );

    // Focus frames a bounding box cleanly inside the viewport
    const box = {
      min: { x: 2.0, y: 1.0, z: 0.0 },
      max: { x: 3.0, y: 2.0, z: 1.0 },
    };
    const focused = focusCameraOnBounds(orbited, box, VIEWPORT_960x600);
    expect(focused.target).toEqual({ x: 2.5, y: 1.5, z: 0.5 });
    const projectedTarget = projectWorldToScreen(focused.target, focused, VIEWPORT_960x600);
    expect(projectedTarget.visible).toBe(true);
    expect(projectedTarget.x).toBeCloseTo(VIEWPORT_960x600.width * 0.5, 2);
    expect(projectedTarget.y).toBeCloseTo(VIEWPORT_960x600.height * 0.5, 2);

    // Reset restores canonical default view
    const reset = resetCamera();
    expect(reset).toEqual(createDefaultCamera());
  });

  it("produces consistent projection and unprojection rays through the camera target", () => {
    const cam = createDefaultCamera({
      target: { x: 0.4, y: -0.2, z: 0.5 },
      distanceM: 4,
      azimuthRad: 0.6,
      elevationRad: 0.4,
    });
    const projected = projectWorldToScreen(cam.target, cam, VIEWPORT_960x600);
    expect(projected.x).toBeCloseTo(VIEWPORT_960x600.width / 2, 3);
    expect(projected.y).toBeCloseTo(VIEWPORT_960x600.height / 2, 3);

    const ray = screenPointToRay({ x: projected.x, y: projected.y }, cam, VIEWPORT_960x600);
    const basis = cameraBasis(cam);
    expect(dot3(ray.direction, basis.forward)).toBeCloseTo(1, 6);
  });
});

describe("B-05a metric ground grid config and geometry", () => {
  it("builds deterministic SI metre grid segments on z = 0 with X/Y axes and major/minor lines", () => {
    const cfg = createGridConfig({ extentM: 2, minorStepM: 0.5, majorStepM: 1 });
    expect(cfg.unit).toBe("m");
    expect(cfg.planeZM).toBe(0);

    const geo = buildGridGeometry(cfg);
    // Steps: -2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2 -> 9 lines per axis = 18 total
    expect(geo.lines).toHaveLength(18);
    expect(geo.axisCount).toBe(2);
    expect(geo.majorCount).toBe(8);
    expect(geo.minorCount).toBe(8);

    for (const seg of geo.lines) {
      expect(seg.start.z).toBe(0);
      expect(seg.end.z).toBe(0);
    }

    const xAxis = geo.lines.find((l) => l.kind === "axis-x");
    const yAxis = geo.lines.find((l) => l.kind === "axis-y");
    expect(xAxis).toEqual({
      start: { x: -2, y: 0, z: 0 },
      end: { x: 2, y: 0, z: 0 },
      kind: "axis-x",
      coordinateM: 0,
    });
    expect(yAxis).toEqual({
      start: { x: 0, y: -2, z: 0 },
      end: { x: 0, y: 2, z: 0 },
      kind: "axis-y",
      coordinateM: 0,
    });

    // Hidden grid emits zero lines
    const hidden = buildGridGeometry({ ...cfg, visible: false });
    expect(hidden.lines).toHaveLength(0);
  });

  it("adapts metric spacing monotonically as camera distance grows", () => {
    const close = adaptGridForCameraDistance(0.5, DEFAULT_GRID_CONFIG);
    const medium = adaptGridForCameraDistance(6, DEFAULT_GRID_CONFIG);
    const far = adaptGridForCameraDistance(120, DEFAULT_GRID_CONFIG);

    expect(close.minorStepM).toBeLessThan(medium.minorStepM);
    expect(medium.minorStepM).toBeLessThan(far.minorStepM);
    expect(formatMetricStep(0.25)).toBe("0.25 m");
    expect(formatMetricStep(1)).toBe("1 m");
  });
});

describe("B-05a raycast picking, marquee box selection, and Inspector/Agent selection context", () => {
  it("intersects primitive shapes accurately and picks nearest instance by screen ray", () => {
    const ray = { origin: { x: 0, y: -5, z: 0 }, direction: { x: 0, y: 1, z: 0 } };
    expect(
      intersectRayOrientedBox(
        ray,
        { x: 0, y: 0, z: 0 },
        { x: 0.5, y: 0.5, z: 0.5 },
        { x: 0, y: 0, z: 0, w: 1 },
      ),
    ).toBeCloseTo(4.5, 5);
    expect(intersectRaySphere(ray, { x: 0, y: 0, z: 0 }, 0.4)).toBeCloseTo(4.6, 5);
    expect(
      intersectRayCylinder(
        ray,
        { x: 0, y: 0, z: 0 },
        0.3,
        1.0,
        { x: 0, y: 0, z: 0, w: 1 },
      ),
    ).toBeCloseTo(4.7, 5);

    const project = makeThreePartProject();
    const pickables = buildPickableInstances(project);
    expect(pickables).toHaveLength(3);

    // Camera looking straight along +Y from (0, -3.5, 0.2)
    const cam = createDefaultCamera({
      target: { x: 0, y: 0, z: 0.2 },
      distanceM: 3.5,
      azimuthRad: -Math.PI / 2,
      elevationRad: 0,
    });

    for (const item of pickables) {
      const projected = projectWorldToScreen(item.position, cam, VIEWPORT_960x600);
      const hit = pickInstanceAtScreenPoint(
        { x: projected.x, y: projected.y },
        cam,
        VIEWPORT_960x600,
        pickables,
      );
      expect(hit?.instanceId).toBe(item.id);
    }

    // Ray aimed at empty sky misses all instances
    expect(
      pickInstanceAtScreenPoint({ x: 10, y: 10 }, cam, VIEWPORT_960x600, pickables),
    ).toBeNull();

    // Raycast along +X hits block-left, wheel-center, ball-right in ascending distance
    const xRay = { origin: { x: -3, y: 0, z: 0.15 }, direction: { x: 1, y: 0, z: 0 } };
    const hits = raycastInstances(xRay, pickables);
    expect(hits.map((h) => h.instanceId)).toEqual([
      "block-left",
      "wheel-center",
      "ball-right",
    ]);
  });

  it("extracts pickables from the real Project.four-wheel-car.json schema example and supports box selection", () => {
    const car = loadExampleProject();
    const pickables = buildPickableInstances(car);
    expect(pickables.length).toBeGreaterThanOrEqual(5);

    const bounds = computeSceneBounds(pickables);
    expect(bounds).not.toBeNull();
    const cam = focusCameraOnBounds(createDefaultCamera(), bounds!, VIEWPORT_960x600);

    // Full-viewport marquee selects every instance in the car
    const allInBox = pickInstancesInScreenBox(
      { x0: 0, y0: 0, x1: VIEWPORT_960x600.width, y1: VIEWPORT_960x600.height },
      cam,
      VIEWPORT_960x600,
      pickables,
      "contained",
    );
    expect(allInBox).toEqual(pickables.map((p) => p.id));

    // Tiny marquee in an empty corner selects nothing
    const emptyBox = pickInstancesInScreenBox(
      { x0: 0, y0: 0, x1: 5, y1: 5 },
      cam,
      VIEWPORT_960x600,
      pickables,
      "crossing",
    );
    expect(emptyBox).toEqual([]);

    // Subset bounds helper matches selected ids
    const subBounds = boundsForInstanceIds([pickables[0]!.id], pickables);
    expect(subBounds).toEqual(pickables[0]!.bounds);
  });

  it("manages single/multi selection state and forwards structured payloads to Inspector and Agent context", () => {
    const project = makeThreePartProject();
    let sel = createInitialSelectionState();
    expect(sel.selectedIds).toEqual([]);
    expect(sel.primaryId).toBeNull();

    // Single select
    sel = selectionReducer(sel, { type: "select_single", instanceId: "block-left" });
    const singleSnap = buildSelectionContextSnapshot(sel, project);
    expect(singleSnap.inspector.kind).toBe("single");
    expect(singleSnap.inspector.primaryId).toBe("block-left");
    expect(singleSnap.inspector.shellSelectedPartId).toBe("block");
    expect(singleSnap.inspector.heading).toBe("블록 (block-left)");
    expect(singleSnap.agent.selected_instance_ids).toEqual(["block-left"]);
    expect(singleSnap.agent.primary_instance_id).toBe("block-left");
    expect(singleSnap.agent.selected_parts[0]).toEqual({
      instance_id: "block-left",
      part_id: "block",
      part_name: "블록",
      role: null,
      material_id: null,
      position_m: { x: -0.9, y: 0, z: 0.2 },
    });

    // Multi select via toggle_select
    sel = selectionReducer(sel, { type: "toggle_select", instanceId: "wheel-center" });
    const multiInspector = buildInspectorSelection(sel, project);
    const multiAgent = buildAgentSelectionContext(sel, project);
    expect(multiInspector.kind).toBe("multi");
    expect(multiInspector.count).toBe(2);
    expect(multiInspector.selectedIds).toEqual(["block-left", "wheel-center"]);
    expect(multiInspector.primaryId).toBe("wheel-center");
    expect(multiInspector.heading).toContain("2개 선택됨");
    expect(multiAgent.selected_instance_ids).toEqual(["block-left", "wheel-center"]);
    expect(multiAgent.primary_instance_id).toBe("wheel-center");
    expect(multiAgent.selected_parts[1]?.role).toBe("wheel");

    // Marquee direction sets contained (L->R) vs crossing (R->L)
    sel = selectionReducer(sel, { type: "start_marquee", x: 100, y: 100 });
    sel = selectionReducer(sel, { type: "update_marquee", x: 220, y: 180 });
    expect(sel.marquee?.mode).toBe("contained");
    sel = selectionReducer(sel, { type: "update_marquee", x: 40, y: 180 });
    expect(sel.marquee?.mode).toBe("crossing");

    // Reconcile drops removed instances cleanly (e.g., when MCP removes a part)
    sel = selectionReducer(sel, {
      type: "set_selection",
      instanceIds: ["block-left", "wheel-center", "ball-right"],
      mode: "replace",
    });
    sel = selectionReducer(sel, {
      type: "reconcile_instances",
      validInstanceIds: ["block-left"],
    });
    expect(sel.selectedIds).toEqual(["block-left"]);
    expect(sel.primaryId).toBe("block-left");

    // Clear resets selection
    sel = selectionReducer(sel, { type: "clear_selection" });
    expect(buildInspectorSelection(sel, project).kind).toBe("empty");
    expect(buildAgentSelectionContext(sel, project).selected_instance_ids).toEqual([]);
  });
});

describe("B-05a Hub document channel sync (G-08 MCP applied origin)", () => {
  it("applies snapshot and MCP applied edits in revision order without re-implementing commands", () => {
    const initialProject = makeThreePartProject();
    let doc = createInitialDocumentState();

    // Handshake: hello -> subscribe
    const helloRes = reduceDocumentServerMessage(doc, createHelloMessage(), "desk");
    expect(helloRes.outbound).toEqual([{ type: "subscribe", project: "desk" }]);
    doc = helloRes.state;

    // Snapshot populates read-only copy
    const snap: Snapshot = {
      type: "snapshot",
      project_id: "desk",
      epoch: "ep-1",
      revision: 0,
      verdict: "none",
      project: initialProject,
    };
    doc = reduceDocumentServerMessage(doc, snap).state;
    expect(doc.status).toBe("subscribed");
    expect(doc.revision).toBe(0);
    expect(doc.project?.design?.instances).toHaveLength(3);

    // Incoming MCP applied edit adds a fourth instance
    const addedInstance = {
      id: "mcp-block-1",
      part: "block",
      parameters: [],
      material: null,
      pose: {
        badge: "declared" as const,
        source: { ref: "mcp add_part" },
        position: { x: 0, y: 0.8, z: 0.2 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    };
    const mcpApplied: Applied = {
      type: "applied",
      revision: 1,
      id: "mcp-cmd-1",
      cause: "publish",
      origin: "mcp",
      command: { type: "add_instance", instance: addedInstance },
      changes: {
        instances: [...(initialProject.design?.instances ?? []), addedInstance],
      },
      verdict: "none",
    };

    doc = reduceDocumentServerMessage(doc, mcpApplied).state;
    expect(doc.revision).toBe(1);
    expect(doc.project?.design?.instances).toHaveLength(4);
    expect(doc.lastApplied).toEqual({
      revision: 1,
      id: "mcp-cmd-1",
      cause: "publish",
      origin: "mcp",
      commandType: "add_instance",
    });

    // Unknown server message types are ignored (rule G5)
    const unknownRes = reduceDocumentServerMessage(doc, { type: "future_telemetry" });
    expect(unknownRes.ignoredType).toBe("future_telemetry");
    expect(unknownRes.state).toBe(doc);

    // Revision gap surfaces protocol error (rule D2)
    const gapRes = reduceDocumentServerMessage(doc, { ...mcpApplied, revision: 3 });
    expect(gapRes.state.status).toBe("error");
    expect(gapRes.state.lastError).toContain("개정 번호 누락");
  });

  it("drives DocumentChannelClient over a WebSocket interface", () => {
    const sent: string[] = [];
    const listeners: Record<string, Array<(ev: { readonly data: unknown }) => void>> = {};
    const fakeSocket: DocumentSocketLike = {
      readyState: 1,
      send(data) {
        sent.push(data);
      },
      close() {},
      addEventListener(type: string, fn: (ev: { readonly data: unknown }) => void) {
        listeners[type] = listeners[type] ?? [];
        listeners[type]!.push(fn);
      },
    };

    const states: string[] = [];
    const client = new DocumentChannelClient({
      url: "ws://127.0.0.1:8799",
      projectId: "desk",
      createSocket: () => fakeSocket,
      onStateChange: (s) => states.push(s.status),
    });

    client.connect();
    listeners.open?.[0]?.({ data: null });
    expect(JSON.parse(sent[0]!)).toEqual({ type: "hello", protocol: 2 });

    listeners.message?.[0]?.({ data: JSON.stringify({ type: "hello", protocol: 2 }) });
    expect(JSON.parse(sent[1]!)).toEqual({ type: "subscribe", project: "desk" });

    listeners.message?.[0]?.({
      data: JSON.stringify({
        type: "snapshot",
        project_id: "desk",
        epoch: "ep-live",
        revision: 0,
        verdict: "none",
        project: makeThreePartProject(),
      }),
    });
    expect(client.state.status).toBe("subscribed");
    expect(states).toContain("subscribed");
    client.disconnect();
  });
});

describe("B-05a WorkbenchViewport DOM interaction and token compliance", () => {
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

  it("renders grid and instances, handles click/shift-click selection, camera shortcuts, and delivers context callbacks", () => {
    const project = makeThreePartProject();
    const cam = createDefaultCamera({
      target: { x: 0, y: 0, z: 0.2 },
      distanceM: 3.5,
      azimuthRad: -Math.PI / 2,
      elevationRad: 0,
    });
    const inspectorHistory: InspectorSelectionPayload[] = [];
    const agentHistory: AgentSelectionContext[] = [];

    act(() => {
      root.render(
        createElement(WorkbenchViewport, {
          project,
          width: VIEWPORT_960x600.width,
          height: VIEWPORT_960x600.height,
          initialCamera: cam,
          onInspectorSelection: (p) => inspectorHistory.push(p),
          onAgentSelectionContext: (c) => agentHistory.push(c),
        }),
      );
    });

    const region = container.querySelector('[role="region"][aria-label="작업대 3D 뷰포트"]');
    expect(region?.getAttribute("data-instance-count")).toBe("3");
    expect(container.querySelectorAll('[data-layer="grid"] line').length).toBeGreaterThan(0);

    const svg = container.querySelector("svg")!;
    // Mock bounding box to match 960x600 viewBox
    svg.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: VIEWPORT_960x600.width,
        height: VIEWPORT_960x600.height,
        right: VIEWPORT_960x600.width,
        bottom: VIEWPORT_960x600.height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    const pickables = buildPickableInstances(project);
    const leftScreen = projectWorldToScreen(pickables[0]!.position, cam, VIEWPORT_960x600);
    const rightScreen = projectWorldToScreen(pickables[2]!.position, cam, VIEWPORT_960x600);

    // Click block-left -> single selection delivered to Inspector & Agent context
    act(() => {
      svg.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: leftScreen.x,
          clientY: leftScreen.y,
        }),
      );
      svg.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          clientX: leftScreen.x,
          clientY: leftScreen.y,
        }),
      );
    });

    expect(inspectorHistory[inspectorHistory.length - 1]?.selectedIds).toEqual(["block-left"]);
    expect(agentHistory[agentHistory.length - 1]?.selected_instance_ids).toEqual(["block-left"]);
    expect(container.querySelector('[data-hud="selection"]')?.textContent).toBe(
      "블록 (block-left)",
    );

    // Shift+click ball-right -> multi-selection delivered to both callbacks
    act(() => {
      svg.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          shiftKey: true,
          clientX: rightScreen.x,
          clientY: rightScreen.y,
        }),
      );
      svg.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          shiftKey: true,
          clientX: rightScreen.x,
          clientY: rightScreen.y,
        }),
      );
    });

    expect(inspectorHistory[inspectorHistory.length - 1]?.selectedIds).toEqual([
      "block-left",
      "ball-right",
    ]);
    expect(agentHistory[agentHistory.length - 1]?.selected_instance_ids).toEqual([
      "block-left",
      "ball-right",
    ]);

    // Grid toggle button hides and restores grid lines
    const gridBtn = container.querySelector('[data-viewport-ctl="grid"]')!;
    act(() => {
      gridBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelectorAll('[data-layer="grid"] line')).toHaveLength(0);
    act(() => {
      gridBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelectorAll('[data-layer="grid"] line').length).toBeGreaterThan(0);

    // Escape clears selection
    act(() => {
      region!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(inspectorHistory[inspectorHistory.length - 1]?.kind).toBe("empty");
    expect(agentHistory[agentHistory.length - 1]?.selected_instance_ids).toEqual([]);
  });

  it("uses @kinetra/ui semantic tokens exclusively in viewport.css (no raw hex colour literals)", () => {
    const css = readFileSync(join(STUDIO_DIR, "src", "viewport", "viewport.css"), "utf8");
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
  });
});
