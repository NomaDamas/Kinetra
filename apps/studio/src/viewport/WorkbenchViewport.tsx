import type { Project } from "@kinetra/schemas";
import type { KeyboardEvent, PointerEvent, ReactElement, WheelEvent } from "react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  CAMERA_COORDINATE_FRAME,
  cameraBasis,
  createDefaultCamera,
  focusCameraOnBounds,
  orbitCamera,
  panCamera,
  projectWorldToScreen,
  resetCamera,
  zoomCamera,
  type CameraState,
  type ViewportSize,
} from "./camera.ts";
import {
  DocumentChannelClient,
  type AppliedUpdateMeta,
  type DocumentChannelState,
} from "./documentSync.ts";
import {
  adaptGridForCameraDistance,
  buildGridGeometry,
  createGridConfig,
  DEFAULT_GRID_CONFIG,
  formatMetricStep,
  type GridConfig,
} from "./grid.ts";
import {
  aabbCenter,
  add3,
  dot3,
  rotateVec3ByQuat,
  sub3,
  type Vec3,
} from "./math.ts";
import {
  boundsForInstanceIds,
  buildPickableInstances,
  computeSceneBounds,
  pickInstanceAtScreenPoint,
  pickInstancesInScreenBox,
  type PickableInstance,
  type ResolvedShapeVolume,
} from "./picking.ts";
import {
  buildSelectionContextSnapshot,
  createInitialSelectionState,
  selectionReducer,
  type AgentSelectionContext,
  type InspectorSelectionPayload,
  type SelectionContextSnapshot,
  type SelectionState,
} from "./selection.ts";
import {
  buildTerrainPropViewportMeshes,
  projectTerrainPropMeshes,
} from "../world/terrain-props.ts";

/**
 * Interactive 3D workbench viewport component (`B-05a`).
 *
 * Features:
 * - Orbit (right-drag or Alt+left-drag), Pan (middle-drag or Shift+right-drag), Zoom (wheel).
 * - Focus (`F` key or button on selection/scene) and Reset (`R` key or button).
 * - Metric SI ground grid on z = 0 (+Z up, right-handed) with adaptive minor/major spacing and axis triad.
 * - Single click, Shift/Ctrl/Meta multi-select toggle, and screen-space box/marquee drag selection.
 * - Propagates selection synchronously to Inspector and Agent context callbacks.
 * - Optional Hub WebSocket subscription (`documentChannel`) reflecting external MCP edits (`origin: "mcp"`) live.
 */

export interface WorkbenchViewportProps {
  /** Read-only Project snapshot (D1). Overridden live when `documentChannel` receives updates. */
  readonly project?: Project | null;
  readonly width?: number;
  readonly height?: number;
  readonly initialCamera?: Partial<CameraState>;
  readonly initialGrid?: Partial<Omit<GridConfig, "unit">>;
  readonly initialSelectedIds?: readonly string[];
  /** Optional Hub document channel to subscribe live (e.g., `ws://127.0.0.1:8799`, project `desk`). */
  readonly documentChannel?: {
    readonly url: string;
    readonly projectId: string;
  };
  /** Optional metadata of the most recent Hub applied edit (for controlled/offline callers). */
  readonly lastApplied?: AppliedUpdateMeta | null;
  readonly onSelectionChange?: (snapshot: SelectionContextSnapshot) => void;
  readonly onInspectorSelection?: (payload: InspectorSelectionPayload) => void;
  readonly onAgentSelectionContext?: (context: AgentSelectionContext) => void;
  readonly selectedTerrainPropId?: string | null;
  readonly onSelectTerrainProp?: (propId: string) => void;
  readonly onCameraChange?: (camera: CameraState) => void;
  readonly onDocumentStateChange?: (state: DocumentChannelState) => void;
}

type DragInteraction =
  | { readonly kind: "orbit"; readonly lastX: number; readonly lastY: number }
  | { readonly kind: "pan"; readonly lastX: number; readonly lastY: number }
  | {
      readonly kind: "marquee";
      readonly startX: number;
      readonly startY: number;
      readonly additive: boolean;
      readonly moved: boolean;
    };

interface ProjectedQuad {
  readonly points: string;
  readonly depth: number;
}

const BOX_FACES: readonly (readonly [number, number, number, number])[] = [
  [0, 1, 2, 3], // -z
  [4, 5, 6, 7], // +z
  [0, 1, 5, 4], // -y
  [2, 3, 7, 6], // +y
  [0, 3, 7, 4], // -x
  [1, 2, 6, 5], // +x
];

function volumeFaces(
  vol: ResolvedShapeVolume,
  camera: CameraState,
  viewport: ViewportSize,
): readonly ProjectedQuad[] {
  const basis = cameraBasis(camera);
  const p = vol.primitive;

  let hx: number;
  let hy: number;
  let hz: number;
  if (p.kind === "box") {
    hx = p.sizeX * 0.5;
    hy = p.sizeY * 0.5;
    hz = p.sizeZ * 0.5;
  } else if (p.kind === "cylinder") {
    hx = p.radius;
    hy = p.radius;
    hz = p.length * 0.5;
  } else {
    hx = p.radius;
    hy = p.radius;
    hz = p.radius;
  }

  const localVerts: readonly Vec3[] = [
    { x: -hx, y: -hy, z: -hz },
    { x: hx, y: -hy, z: -hz },
    { x: hx, y: hy, z: -hz },
    { x: -hx, y: hy, z: -hz },
    { x: -hx, y: -hy, z: hz },
    { x: hx, y: -hy, z: hz },
    { x: hx, y: hy, z: hz },
    { x: -hx, y: hy, z: hz },
  ];

  const worldVerts = localVerts.map((lv) =>
    add3(rotateVec3ByQuat(lv, vol.worldOrientation), vol.worldCenter),
  );
  const projVerts = worldVerts.map((wv) => projectWorldToScreen(wv, camera, viewport));

  const quads: ProjectedQuad[] = [];
  for (const [i0, i1, i2, i3] of BOX_FACES) {
    const p0 = projVerts[i0]!;
    const p1 = projVerts[i1]!;
    const p2 = projVerts[i2]!;
    const p3 = projVerts[i3]!;
    if (!p0.visible || !p1.visible || !p2.visible || !p3.visible) continue;
    const w0 = worldVerts[i0]!;
    const w1 = worldVerts[i1]!;
    const w2 = worldVerts[i2]!;
    const w3 = worldVerts[i3]!;
    const center: Vec3 = {
      x: (w0.x + w1.x + w2.x + w3.x) * 0.25,
      y: (w0.y + w1.y + w2.y + w3.y) * 0.25,
      z: (w0.z + w1.z + w2.z + w3.z) * 0.25,
    };
    const depth = dot3(sub3(center, basis.eye), basis.forward);
    quads.push({
      points: `${p0.x.toFixed(1)},${p0.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)} ${p3.x.toFixed(1)},${p3.y.toFixed(1)}`,
      depth,
    });
  }
  return quads;
}

function instanceQuads(
  inst: PickableInstance,
  camera: CameraState,
  viewport: ViewportSize,
): readonly ProjectedQuad[] {
  if (inst.volumes.length > 0) {
    const quads: ProjectedQuad[] = [];
    for (const vol of inst.volumes) {
      quads.push(...volumeFaces(vol, camera, viewport));
    }
    quads.sort((a, b) => b.depth - a.depth);
    return quads;
  }

  const size = sub3(inst.bounds.max, inst.bounds.min);
  const fallbackVol: ResolvedShapeVolume = {
    componentId: `${inst.id}-bounds`,
    primitive: { kind: "box", sizeX: size.x, sizeY: size.y, sizeZ: size.z },
    worldCenter: aabbCenter(inst.bounds),
    worldOrientation: inst.orientation,
    worldAabb: inst.bounds,
  };
  return volumeFaces(fallbackVol, camera, viewport);
}

export function WorkbenchViewport({
  project = null,
  width = 960,
  height = 600,
  initialCamera,
  initialGrid,
  initialSelectedIds,
  documentChannel,
  lastApplied = null,
  onSelectionChange,
  onInspectorSelection,
  onAgentSelectionContext,
  selectedTerrainPropId = null,
  onSelectTerrainProp,
  onCameraChange,
  onDocumentStateChange,
}: WorkbenchViewportProps): ReactElement {
  const viewport: ViewportSize = useMemo(
    () => ({ width: Math.max(1, width), height: Math.max(1, height) }),
    [width, height],
  );

  const [camera, setCamera] = useState<CameraState>(() => createDefaultCamera(initialCamera));
  const [gridBase, setGridBase] = useState<GridConfig>(() =>
    createGridConfig(initialGrid ?? DEFAULT_GRID_CONFIG),
  );
  const [selection, dispatchSelection] = useReducer(
    selectionReducer,
    initialSelectedIds ?? [],
    createInitialSelectionState,
  );
  const [channelState, setChannelState] = useState<DocumentChannelState | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const dragRef = useRef<DragInteraction | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const activeProject = channelState?.project ?? project;
  const activeLastApplied = channelState?.lastApplied ?? lastApplied;
  const activeRevision = channelState?.revision ?? null;

  // Live Hub document channel subscription when configured.
  useEffect(() => {
    if (!documentChannel) {
      setChannelState(null);
      return;
    }
    const client = new DocumentChannelClient({
      url: documentChannel.url,
      projectId: documentChannel.projectId,
      onStateChange: (next) => {
        setChannelState(next);
        onDocumentStateChange?.(next);
      },
    });
    client.connect();
    return () => {
      client.disconnect();
    };
  }, [documentChannel?.url, documentChannel?.projectId, onDocumentStateChange]);

  const pickables = useMemo(() => buildPickableInstances(activeProject), [activeProject]);

  // Keep selection consistent when instances are added/removed by UI, agent, or MCP.
  useEffect(() => {
    dispatchSelection({
      type: "reconcile_instances",
      validInstanceIds: pickables.map((p) => p.id),
    });
  }, [pickables]);

  const selectionSnapshot = useMemo(
    () => buildSelectionContextSnapshot(selection, activeProject),
    [selection, activeProject],
  );

  useEffect(() => {
    onSelectionChange?.(selectionSnapshot);
    onInspectorSelection?.(selectionSnapshot.inspector);
    onAgentSelectionContext?.(selectionSnapshot.agent);
  }, [selectionSnapshot, onSelectionChange, onInspectorSelection, onAgentSelectionContext]);

  useEffect(() => {
    onCameraChange?.(camera);
  }, [camera, onCameraChange]);

  const activeGridConfig = useMemo(
    () => adaptGridForCameraDistance(camera.distanceM, gridBase),
    [camera.distanceM, gridBase],
  );
  const gridGeometry = useMemo(() => buildGridGeometry(activeGridConfig), [activeGridConfig]);

  const localCoords = useCallback(
    (clientX: number, clientY: number): { readonly x: number; readonly y: number } => {
      const rect = svgRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        return { x: clientX, y: clientY };
      }
      return {
        x: ((clientX - rect.left) / rect.width) * viewport.width,
        y: ((clientY - rect.top) / rect.height) * viewport.height,
      };
    },
    [viewport.height, viewport.width],
  );

  const handleFocus = useCallback((): void => {
    const targetBounds =
      boundsForInstanceIds(selection.selectedIds, pickables) ?? computeSceneBounds(pickables);
    if (!targetBounds) {
      setCamera((prev) => resetCamera());
      return;
    }
    setCamera((prev) => focusCameraOnBounds(prev, targetBounds, viewport));
  }, [pickables, selection.selectedIds, viewport]);

  const handleReset = useCallback((): void => {
    setCamera(resetCamera());
  }, []);

  const handlePointerDown = useCallback(
    (e: PointerEvent<SVGSVGElement>): void => {
      const pt = localCoords(e.clientX, e.clientY);
      // Right button or Alt+left -> orbit; middle button or Shift+right -> pan; plain left -> select/marquee.
      if (e.button === 1 || (e.button === 2 && e.shiftKey)) {
        e.preventDefault();
        dragRef.current = { kind: "pan", lastX: pt.x, lastY: pt.y };
        setIsDragging(true);
        return;
      }
      if (e.button === 2 || (e.button === 0 && e.altKey)) {
        e.preventDefault();
        dragRef.current = { kind: "orbit", lastX: pt.x, lastY: pt.y };
        setIsDragging(true);
        return;
      }
      if (e.button === 0) {
        dragRef.current = {
          kind: "marquee",
          startX: pt.x,
          startY: pt.y,
          additive: e.shiftKey || e.metaKey || e.ctrlKey,
          moved: false,
        };
      }
    },
    [localCoords],
  );

  const handlePointerMove = useCallback(
    (e: PointerEvent<SVGSVGElement>): void => {
      const pt = localCoords(e.clientX, e.clientY);
      const drag = dragRef.current;

      if (!drag) {
        const hit = pickInstanceAtScreenPoint(pt, camera, viewport, pickables);
        dispatchSelection({ type: "set_hovered", instanceId: hit?.instanceId ?? null });
        return;
      }

      if (drag.kind === "orbit") {
        const dx = pt.x - drag.lastX;
        const dy = pt.y - drag.lastY;
        dragRef.current = { kind: "orbit", lastX: pt.x, lastY: pt.y };
        setCamera((prev) => orbitCamera(prev, dx, dy));
        return;
      }

      if (drag.kind === "pan") {
        const dx = pt.x - drag.lastX;
        const dy = pt.y - drag.lastY;
        dragRef.current = { kind: "pan", lastX: pt.x, lastY: pt.y };
        setCamera((prev) => panCamera(prev, dx, dy, viewport));
        return;
      }

      const dist = Math.hypot(pt.x - drag.startX, pt.y - drag.startY);
      if (!drag.moved && dist >= 4) {
        dragRef.current = { ...drag, moved: true };
        setIsDragging(true);
        dispatchSelection({ type: "start_marquee", x: drag.startX, y: drag.startY });
        dispatchSelection({ type: "update_marquee", x: pt.x, y: pt.y });
      } else if (drag.moved) {
        dispatchSelection({ type: "update_marquee", x: pt.x, y: pt.y });
      }
    },
    [camera, localCoords, pickables, viewport],
  );

  const handlePointerUp = useCallback(
    (e: PointerEvent<SVGSVGElement>): void => {
      const drag = dragRef.current;
      dragRef.current = null;
      setIsDragging(false);
      if (!drag || drag.kind !== "marquee") return;

      const pt = localCoords(e.clientX, e.clientY);
      if (drag.moved) {
        const mode = pt.x >= drag.startX ? "contained" : "crossing";
        const ids = pickInstancesInScreenBox(
          { x0: drag.startX, y0: drag.startY, x1: pt.x, y1: pt.y },
          camera,
          viewport,
          pickables,
          mode,
        );
        dispatchSelection({
          type: "set_selection",
          instanceIds: ids,
          mode: drag.additive ? "add" : "replace",
        });
        return;
      }

      const hit = pickInstanceAtScreenPoint(pt, camera, viewport, pickables);
      if (hit) {
        if (drag.additive) {
          dispatchSelection({ type: "toggle_select", instanceId: hit.instanceId });
        } else {
          dispatchSelection({ type: "select_single", instanceId: hit.instanceId });
        }
      } else if (!drag.additive) {
        dispatchSelection({ type: "clear_selection" });
      }
    },
    [camera, localCoords, pickables, viewport],
  );

  const handleWheel = useCallback((e: WheelEvent<SVGSVGElement>): void => {
    e.preventDefault();
    const notches = e.deltaY / 100;
    setCamera((prev) => zoomCamera(prev, notches));
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>): void => {
      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        handleFocus();
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        handleReset();
      } else if (e.key === "Escape") {
        e.preventDefault();
        dispatchSelection({ type: "clear_selection" });
      } else if ((e.key === "a" || e.key === "A") && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        dispatchSelection({
          type: "select_all",
          instanceIds: pickables.map((p) => p.id),
        });
      }
    },
    [handleFocus, handleReset, pickables],
  );

  const projectedGridLines = useMemo(() => {
    return gridGeometry.lines
      .map((seg, idx) => {
        const a = projectWorldToScreen(seg.start, camera, viewport);
        const b = projectWorldToScreen(seg.end, camera, viewport);
        if (!a.visible && !b.visible) return null;
        if (!Number.isFinite(a.x) || !Number.isFinite(b.x)) return null;
        return { idx, kind: seg.kind, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [camera, gridGeometry.lines, viewport]);

  // +Z vertical reference axis at origin
  const zAxis = useMemo(() => {
    if (!activeGridConfig.visible || !activeGridConfig.showAxes) return null;
    const base = projectWorldToScreen({ x: 0, y: 0, z: activeGridConfig.planeZM }, camera, viewport);
    const tip = projectWorldToScreen(
      { x: 0, y: 0, z: activeGridConfig.planeZM + activeGridConfig.majorStepM },
      camera,
      viewport,
    );
    if (!base.visible || !tip.visible) return null;
    return { x1: base.x, y1: base.y, x2: tip.x, y2: tip.y };
  }, [activeGridConfig.majorStepM, activeGridConfig.planeZM, activeGridConfig.showAxes, activeGridConfig.visible, camera, viewport]);

  // Painter-sorted instances (farthest first)
  const renderedInstances = useMemo(() => {
    const basis = cameraBasis(camera);
    return pickables
      .map((inst) => {
        const center = aabbCenter(inst.bounds);
        const depth = dot3(sub3(center, basis.eye), basis.forward);
        const label = projectWorldToScreen(center, camera, viewport);
        const quads = instanceQuads(inst, camera, viewport);
        return { inst, depth, label, quads };
      })
      .sort((a, b) => b.depth - a.depth);
  }, [camera, pickables, viewport]);

  const terrainPropMeshes = useMemo(
    () => buildTerrainPropViewportMeshes(activeProject),
    [activeProject],
  );

  const renderedTerrainProps = useMemo(
    () => projectTerrainPropMeshes(terrainPropMeshes, camera, viewport),
    [camera, terrainPropMeshes, viewport],
  );

  const selectedSet = useMemo(() => new Set(selection.selectedIds), [selection.selectedIds]);

  return (
    <div
      role="region"
      aria-label="작업대 3D 뷰포트"
      tabIndex={0}
      data-viewport-frame={CAMERA_COORDINATE_FRAME}
      data-instance-count={pickables.length}
      data-terrain-prop-count={terrainPropMeshes.length}
      data-selected-count={selection.selectedIds.length}
      data-revision={activeRevision ?? undefined}
      className={isDragging ? "kin-viewport kin-viewport--dragging" : "kin-viewport"}
      onKeyDown={handleKeyDown}
    >
      <svg
        ref={svgRef}
        className="kin-viewport__svg"
        viewBox={`0 0 ${viewport.width} ${viewport.height}`}
        preserveAspectRatio="none"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onWheel={handleWheel}
        onContextMenu={(e) => e.preventDefault()}
      >
        {/* Metric ground grid (z = 0, +Z up) */}
        <g data-layer="grid" aria-hidden="true">
          {projectedGridLines.map((line) => (
            <line
              key={line.idx}
              x1={line.x1.toFixed(1)}
              y1={line.y1.toFixed(1)}
              x2={line.x2.toFixed(1)}
              y2={line.y2.toFixed(1)}
              className={
                line.kind === "axis-x"
                  ? "kin-viewport__axis-x"
                  : line.kind === "axis-y"
                    ? "kin-viewport__axis-y"
                    : line.kind === "major"
                      ? "kin-viewport__grid-major"
                      : "kin-viewport__grid-minor"
              }
            />
          ))}
          {zAxis && (
            <line
              x1={zAxis.x1.toFixed(1)}
              y1={zAxis.y1.toFixed(1)}
              x2={zAxis.x2.toFixed(1)}
              y2={zAxis.y2.toFixed(1)}
              className="kin-viewport__axis-z"
            />
          )}
        </g>

        {/* Terrain props (`world.terrain_props`: ramp triangular prism, step box) */}
        <g data-layer="terrain-props">
          {renderedTerrainProps.map(({ mesh, faces, labelScreen }) => {
            const isSelected = selectedTerrainPropId === mesh.id;
            const classes = [
              "kin-viewport__terrain-prop",
              `kin-viewport__terrain-prop--${mesh.kind}`,
              isSelected ? "kin-viewport__terrain-prop--selected" : "",
            ]
              .filter(Boolean)
              .join(" ");

            return (
              <g
                key={mesh.id}
                data-terrain-prop-id={mesh.id}
                data-terrain-prop-kind={mesh.kind}
                data-selected={isSelected ? "true" : "false"}
                className={classes}
                onClick={onSelectTerrainProp ? () => onSelectTerrainProp(mesh.id) : undefined}
              >
                {faces.map((face, i) => (
                  <polygon
                    key={`${face.name}-${i}`}
                    data-face={face.name}
                    points={face.points}
                    className="kin-viewport__terrain-face"
                  />
                ))}
                {labelScreen.visible && (
                  <text
                    x={(labelScreen.x + 6).toFixed(1)}
                    y={(labelScreen.y - 6).toFixed(1)}
                    className="kin-viewport__instance-label"
                  >
                    {mesh.id}
                  </text>
                )}
              </g>
            );
          })}
        </g>

        {/* Scene instances */}
        <g data-layer="instances">
          {renderedInstances.map(({ inst, label, quads }) => {
            const isSelected = selectedSet.has(inst.id);
            const isPrimary = selection.primaryId === inst.id;
            const isHovered = selection.hoveredId === inst.id;
            const classes = [
              "kin-viewport__instance",
              isSelected ? "kin-viewport__instance--selected" : "",
              isPrimary ? "kin-viewport__instance--primary" : "",
              isHovered ? "kin-viewport__instance--hovered" : "",
              inst.hasMissingDefinition ? "kin-viewport__instance--missing" : "",
            ]
              .filter(Boolean)
              .join(" ");

            return (
              <g
                key={inst.id}
                data-instance-id={inst.id}
                data-part-id={inst.partId}
                data-selected={isSelected ? "true" : "false"}
                data-primary={isPrimary ? "true" : "false"}
                data-hovered={isHovered ? "true" : "false"}
                className={classes}
              >
                {quads.map((q, i) => (
                  <polygon key={i} points={q.points} className="kin-viewport__face" />
                ))}
                {label.visible && (
                  <text
                    x={(label.x + 6).toFixed(1)}
                    y={(label.y - 6).toFixed(1)}
                    className="kin-viewport__instance-label"
                  >
                    {inst.id}
                  </text>
                )}
              </g>
            );
          })}
        </g>

        {/* Active screen-space selection marquee */}
        {selection.marquee && (
          <rect
            data-layer="marquee"
            x={Math.min(selection.marquee.x0, selection.marquee.x1).toFixed(1)}
            y={Math.min(selection.marquee.y0, selection.marquee.y1).toFixed(1)}
            width={Math.abs(selection.marquee.x1 - selection.marquee.x0).toFixed(1)}
            height={Math.abs(selection.marquee.y1 - selection.marquee.y0).toFixed(1)}
            className={
              selection.marquee.mode === "crossing"
                ? "kin-viewport__marquee kin-viewport__marquee--crossing"
                : "kin-viewport__marquee"
            }
          />
        )}
      </svg>

      {/* Top-left status chips: coordinate frame, selection, and MCP live-edit origin */}
      <div className="kin-viewport__hud-top-left">
        <span className="kin-viewport__chip kin-viewport__mono" data-hud="frame">
          +Z 위 · SI m
        </span>
        <span
          className={
            selection.selectedIds.length > 0
              ? "kin-viewport__chip kin-viewport__chip--accent"
              : "kin-viewport__chip"
          }
          data-hud="selection"
        >
          {selectionSnapshot.inspector.heading}
        </span>
        {activeLastApplied && (
          <span
            className={
              activeLastApplied.origin === "mcp"
                ? "kin-viewport__chip kin-viewport__chip--mcp"
                : "kin-viewport__chip"
            }
            data-hud="applied-origin"
            data-origin={activeLastApplied.origin}
          >
            개정 {activeLastApplied.revision} · 출처 {activeLastApplied.origin} ·{" "}
            {activeLastApplied.commandType}
          </span>
        )}
      </div>

      {/* Top-right camera & grid action buttons */}
      <div className="kin-viewport__hud-top-right">
        <button
          type="button"
          className="kin-viewport__btn"
          data-viewport-ctl="focus"
          aria-label="선택에 카메라 맞추기 (F)"
          onClick={handleFocus}
        >
          맞추기
        </button>
        <button
          type="button"
          className="kin-viewport__btn"
          data-viewport-ctl="reset"
          aria-label="카메라 초기화 (R)"
          onClick={handleReset}
        >
          초기화
        </button>
        <button
          type="button"
          className="kin-viewport__btn"
          data-viewport-ctl="grid"
          aria-pressed={gridBase.visible}
          onClick={() => setGridBase((prev) => ({ ...prev, visible: !prev.visible }))}
        >
          그리드
        </button>
      </div>

      {/* Bottom-left metric scale & agent selection context indicator */}
      <div className="kin-viewport__hud-bottom-left">
        <span className="kin-viewport__chip kin-viewport__mono" data-hud="grid-scale">
          그리드 {formatMetricStep(activeGridConfig.minorStepM)} /{" "}
          {formatMetricStep(activeGridConfig.majorStepM)}
        </span>
        <span className="kin-viewport__chip kin-viewport__mono" data-hud="camera-distance">
          거리 {camera.distanceM.toFixed(2)} m
        </span>
        <span className="kin-viewport__chip" data-hud="agent-context">
          에이전트 문맥 · {selectionSnapshot.agent.summary}
        </span>
      </div>
    </div>
  );
}

export type { SelectionState };
