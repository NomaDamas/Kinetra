/**
 * Support polygon & Centre-of-Mass (CoM) projection viewport overlay (`X-03c`, issue #135).
 *
 * Projects X-03a `TipoverData` world-frame support polygon vertices (on `z = 0`),
 * support edges (highlighting the critical smallest-angle edge), 3D CoM marker,
 * plumb line down to `z = 0`, and CoM ground projection into screen space using
 * `WorkbenchViewport`'s right-handed +Z up camera (`projectWorldToScreen`).
 *
 * Styling uses exclusively `@kinetra/ui` tokens (zero raw hex literals).
 * Evidence tone stays in L0 / warning tokens; never renders verdict language.
 */

import type { ReactElement } from "react";
import {
  projectWorldToScreen,
  type CameraState,
  type ProjectedPoint,
  type ViewportSize,
} from "../viewport/camera.ts";
import {
  formatAngleDeg,
  formatMeters,
  PRECHECK_EVIDENCE_LABEL,
  PRECHECK_EVIDENCE_LEVEL,
  type SupportEdgeData,
  type SupportKind,
  type TipoverData,
} from "./contract.ts";

export interface ProjectedVertex {
  readonly x: number;
  readonly y: number;
  readonly instance: string;
  readonly geom: string;
}

export interface ProjectedSupportEdge {
  readonly index: number;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly distanceM: number;
  readonly angleDeg: number;
  readonly isCritical: boolean;
}

export interface ProjectedSupportOverlay {
  readonly supportKind: SupportKind;
  readonly stable: boolean;
  readonly vertices: readonly ProjectedVertex[];
  readonly polygonPointsAttr: string;
  readonly edges: readonly ProjectedSupportEdge[];
  readonly criticalEdgeIndex: number | null;
  readonly com3d: ProjectedPoint;
  readonly comProjection: ProjectedPoint;
  readonly marginM: number | null;
  readonly tipoverAngleDeg: number | null;
}

/**
 * Find the index of the edge with the smallest signed horizontal margin (critical tip-over direction).
 */
export function findCriticalEdgeIndex(edges: readonly SupportEdgeData[]): number | null {
  if (edges.length === 0) return null;
  let bestIdx = 0;
  let bestDist = edges[0]!.distanceM;
  for (let i = 1; i < edges.length; i += 1) {
    const d = edges[i]!.distanceM;
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Project an X-03a `TipoverData` snapshot onto viewport screen coordinates for SVG rendering.
 */
export function projectSupportOverlay(
  tipover: TipoverData,
  camera: CameraState,
  viewport: ViewportSize,
): ProjectedSupportOverlay {
  const vertices: ProjectedVertex[] = [];
  for (const pt of tipover.polygon) {
    const screen = projectWorldToScreen({ x: pt.x, y: pt.y, z: 0 }, camera, viewport);
    if (screen.visible) {
      vertices.push({
        x: screen.x,
        y: screen.y,
        instance: pt.instance,
        geom: pt.geom,
      });
    }
  }

  const polygonPointsAttr =
    tipover.supportKind === "polygon" && vertices.length >= 3
      ? vertices.map((v) => `${v.x.toFixed(1)},${v.y.toFixed(1)}`).join(" ")
      : "";

  const criticalEdgeIndex = findCriticalEdgeIndex(tipover.edges);
  const edges: ProjectedSupportEdge[] = [];
  for (let i = 0; i < tipover.edges.length; i += 1) {
    const e = tipover.edges[i]!;
    const pa = projectWorldToScreen({ x: e.a.x, y: e.a.y, z: 0 }, camera, viewport);
    const pb = projectWorldToScreen({ x: e.b.x, y: e.b.y, z: 0 }, camera, viewport);
    if (pa.visible && pb.visible) {
      edges.push({
        index: i,
        x1: pa.x,
        y1: pa.y,
        x2: pb.x,
        y2: pb.y,
        distanceM: e.distanceM,
        angleDeg: e.angleDeg,
        isCritical: i === criticalEdgeIndex,
      });
    }
  }

  const com3d = projectWorldToScreen(tipover.centerOfMassM, camera, viewport);
  const comProjection = projectWorldToScreen(
    { x: tipover.comProjectionM.x, y: tipover.comProjectionM.y, z: 0 },
    camera,
    viewport,
  );

  const tipoverAngleDeg =
    tipover.tipoverAngleDeg !== null
      ? tipover.tipoverAngleDeg
      : tipover.tipoverAngleRad !== null
        ? (tipover.tipoverAngleRad * 180) / Math.PI
        : null;

  return {
    supportKind: tipover.supportKind,
    stable: tipover.stable,
    vertices,
    polygonPointsAttr,
    edges,
    criticalEdgeIndex,
    com3d,
    comProjection,
    marginM: tipover.marginM,
    tipoverAngleDeg,
  };
}

export interface SupportPolygonOverlayProps {
  readonly tipover: TipoverData | null;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  /** Render inside an existing viewport `<svg>` (`asGroup: true`) or standalone overlay `<svg>`. */
  readonly asGroup?: boolean;
  /** Toggle visibility without unmounting state. Defaults to `true`. */
  readonly visible?: boolean;
  /** Show inline angle/margin annotation next to CoM projection. Defaults to `true`. */
  readonly showAnnotation?: boolean;
}

function renderOverlayContent(
  projected: ProjectedSupportOverlay,
  showAnnotation: boolean,
): ReactElement {
  const stateModifier = projected.stable ? "stable" : "unstable";
  const angleText =
    projected.tipoverAngleDeg !== null ? `${formatAngleDeg(projected.tipoverAngleDeg)}°` : "–";
  const marginText = projected.marginM !== null ? `${formatMeters(projected.marginM)} m` : "–";

  return (
    <g
      data-layer="support-polygon"
      data-support-kind={projected.supportKind}
      data-stable={projected.stable ? "true" : "false"}
      data-evidence-level={PRECHECK_EVIDENCE_LEVEL}
      className={`kin-support-overlay kin-support-overlay--${stateModifier}`}
    >
      {/* Filled support polygon on z = 0 */}
      {projected.supportKind === "polygon" && projected.polygonPointsAttr && (
        <polygon
          data-support-polygon-fill="1"
          points={projected.polygonPointsAttr}
          className="kin-support-overlay__polygon"
        />
      )}

      {/* Support polygon edges (highlight critical minimum-margin edge) */}
      {projected.edges.map((edge) => (
        <line
          key={edge.index}
          data-support-edge={edge.index}
          data-critical-edge={edge.isCritical ? "true" : "false"}
          x1={edge.x1.toFixed(1)}
          y1={edge.y1.toFixed(1)}
          x2={edge.x2.toFixed(1)}
          y2={edge.y2.toFixed(1)}
          className={
            edge.isCritical
              ? "kin-support-overlay__edge kin-support-overlay__edge--critical"
              : "kin-support-overlay__edge"
          }
        />
      ))}

      {/* Degenerate segment support */}
      {projected.supportKind === "segment" && projected.vertices.length >= 2 && (
        <line
          data-support-segment="1"
          x1={projected.vertices[0]!.x.toFixed(1)}
          y1={projected.vertices[0]!.y.toFixed(1)}
          x2={projected.vertices[1]!.x.toFixed(1)}
          y2={projected.vertices[1]!.y.toFixed(1)}
          className="kin-support-overlay__edge kin-support-overlay__edge--critical"
        />
      )}

      {/* Support contact hull vertices */}
      {projected.vertices.map((v, idx) => (
        <circle
          key={`${v.instance}-${v.geom}-${idx}`}
          data-support-vertex={idx}
          data-instance-id={v.instance}
          cx={v.x.toFixed(1)}
          cy={v.y.toFixed(1)}
          r={3.5}
          className="kin-support-overlay__vertex"
        />
      ))}

      {/* Vertical plumb line from 3D CoM to z = 0 projection */}
      {projected.com3d.visible && projected.comProjection.visible && (
        <line
          data-com-plumb="1"
          x1={projected.com3d.x.toFixed(1)}
          y1={projected.com3d.y.toFixed(1)}
          x2={projected.comProjection.x.toFixed(1)}
          y2={projected.comProjection.y.toFixed(1)}
          className="kin-support-overlay__plumb"
        />
      )}

      {/* 3D Centre-of-Mass marker */}
      {projected.com3d.visible && (
        <g
          data-com-marker="1"
          transform={`translate(${projected.com3d.x.toFixed(1)} ${projected.com3d.y.toFixed(1)})`}
          className="kin-support-overlay__com"
        >
          <circle cx="0" cy="0" r="6" className="kin-support-overlay__com-ring" />
          <path d="M-6 0h12M0 -6v12" className="kin-support-overlay__com-cross" />
        </g>
      )}

      {/* Ground CoM projection marker on z = 0 */}
      {projected.comProjection.visible && (
        <g
          data-com-projection="1"
          transform={`translate(${projected.comProjection.x.toFixed(1)} ${projected.comProjection.y.toFixed(1)})`}
          className="kin-support-overlay__projection"
        >
          <circle cx="0" cy="0" r="4.5" className="kin-support-overlay__projection-dot" />
          {showAnnotation && (
            <text x="9" y="-6" data-support-annotation="1" className="kin-support-overlay__label">
              {`${PRECHECK_EVIDENCE_LEVEL} ${PRECHECK_EVIDENCE_LABEL} · 전복각 ${angleText} · 여유 ${marginText}`}
            </text>
          )}
        </g>
      )}
    </g>
  );
}

/**
 * Viewport overlay displaying the ground support polygon, support vertices,
 * 3D CoM marker, plumb line, and ground CoM projection (`X-03c`).
 */
export function SupportPolygonOverlay({
  tipover,
  camera,
  viewport,
  asGroup = false,
  visible = true,
  showAnnotation = true,
}: SupportPolygonOverlayProps): ReactElement | null {
  if (!visible || !tipover) return null;

  const projected = projectSupportOverlay(tipover, camera, viewport);
  const content = renderOverlayContent(projected, showAnnotation);

  if (asGroup) {
    return content;
  }

  return (
    <svg
      className="kin-support-overlay__svg"
      viewBox={`0 0 ${viewport.width} ${viewport.height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`지지 다각형 오버레이 (${PRECHECK_EVIDENCE_LEVEL} ${PRECHECK_EVIDENCE_LABEL})`}
      data-support-overlay-root="1"
    >
      {content}
    </svg>
  );
}
