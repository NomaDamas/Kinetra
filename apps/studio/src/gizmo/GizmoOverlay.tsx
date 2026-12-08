import type { ReactElement } from "react";
import { useMemo } from "react";
import {
  add3,
  projectWorldToScreen,
  scale3,
  type CameraState,
  type ViewportSize,
} from "../viewport/index.ts";
import {
  gizmoAxisVector,
  gizmoPlaneAxes,
  gizmoWorldRadiusM,
  type GizmoAxis,
  type GizmoFrame,
  type GizmoHandle,
  type GizmoMode,
  type GizmoPlane,
} from "./math.ts";

/**
 * SVG overlay layer rendering translate arrows/planes and rotate rings for the active gizmo frame
 * (`B-05b`), styled exclusively with `@kinetra/ui/tokens.css` semantic tokens.
 */

export interface GizmoOverlayProps {
  readonly frame: GizmoFrame | null;
  readonly mode: GizmoMode;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly hoveredHandle?: GizmoHandle | null;
  readonly activeHandle?: GizmoHandle | null;
  readonly radiusM?: number;
  readonly onHandlePointerDown?: (handle: GizmoHandle) => void;
}

const AXES: readonly GizmoAxis[] = ["x", "y", "z"];
const PLANES: readonly GizmoPlane[] = ["xy", "yz", "xz"];
const RING_SEGMENTS = 36;

export function GizmoOverlay({
  frame,
  mode,
  camera,
  viewport,
  hoveredHandle = null,
  activeHandle = null,
  radiusM,
  onHandlePointerDown,
}: GizmoOverlayProps): ReactElement | null {
  const effectiveRadiusM = useMemo(() => {
    if (!frame) return 0;
    return radiusM ?? gizmoWorldRadiusM(frame.origin, camera);
  }, [camera, frame, radiusM]);

  const projected = useMemo(() => {
    if (!frame) return null;
    const origin = projectWorldToScreen(frame.origin, camera, viewport);
    if (!origin.visible) return null;

    if (mode === "translate") {
      const axisLines = AXES.map((axis) => {
        const tip = projectWorldToScreen(
          add3(frame.origin, scale3(gizmoAxisVector(frame, axis), effectiveRadiusM)),
          camera,
          viewport,
        );
        return { axis, tip };
      }).filter((entry) => entry.tip.visible);

      const planeScale = effectiveRadiusM * 0.35;
      const planeQuads = PLANES.map((plane) => {
        const { u, v } = gizmoPlaneAxes(frame, plane);
        const p1 = projectWorldToScreen(add3(frame.origin, scale3(u, planeScale)), camera, viewport);
        const p2 = projectWorldToScreen(
          add3(frame.origin, add3(scale3(u, planeScale), scale3(v, planeScale))),
          camera,
          viewport,
        );
        const p3 = projectWorldToScreen(add3(frame.origin, scale3(v, planeScale)), camera, viewport);
        if (!p1.visible || !p2.visible || !p3.visible) return null;
        return {
          plane,
          points: `${origin.x.toFixed(1)},${origin.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)} ${p3.x.toFixed(1)},${p3.y.toFixed(1)}`,
        };
      }).filter((item): item is NonNullable<typeof item> => item !== null);

      return { kind: "translate" as const, origin, axisLines, planeQuads };
    }

    const planeForAxis: Readonly<Record<GizmoAxis, GizmoPlane>> = {
      x: "yz",
      y: "xz",
      z: "xy",
    };

    const rings = AXES.map((axis) => {
      const { u, v } = gizmoPlaneAxes(frame, planeForAxis[axis]);
      const pts: string[] = [];
      for (let i = 0; i <= RING_SEGMENTS; i += 1) {
        const theta = (i / RING_SEGMENTS) * 2 * Math.PI;
        const worldPt = add3(
          frame.origin,
          add3(
            scale3(u, Math.cos(theta) * effectiveRadiusM),
            scale3(v, Math.sin(theta) * effectiveRadiusM),
          ),
        );
        const proj = projectWorldToScreen(worldPt, camera, viewport);
        if (proj.visible) {
          pts.push(`${proj.x.toFixed(1)},${proj.y.toFixed(1)}`);
        }
      }
      return { axis, points: pts.join(" ") };
    }).filter((r) => r.points.length > 0);

    return { kind: "rotate" as const, origin, rings };
  }, [camera, effectiveRadiusM, frame, mode, viewport]);

  if (!projected) return null;

  return (
    <g data-layer="gizmo" data-gizmo-mode={mode}>
      {projected.kind === "translate" ? (
        <>
          {projected.planeQuads.map(({ plane, points }) => {
            const isActive = activeHandle === plane;
            const isHovered = hoveredHandle === plane;
            const cls = [
              "kin-gizmo__plane",
              `kin-gizmo__plane--${plane}`,
              isHovered ? "kin-gizmo__handle--hovered" : "",
              isActive ? "kin-gizmo__handle--active" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <polygon
                key={plane}
                data-gizmo-handle={plane}
                points={points}
                className={cls}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onHandlePointerDown?.(plane);
                }}
              />
            );
          })}
          {projected.axisLines.map(({ axis, tip }) => {
            const isActive = activeHandle === axis;
            const isHovered = hoveredHandle === axis;
            const cls = [
              "kin-gizmo__axis",
              `kin-gizmo__axis--${axis}`,
              isHovered ? "kin-gizmo__handle--hovered" : "",
              isActive ? "kin-gizmo__handle--active" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <g
                key={axis}
                data-gizmo-handle={axis}
                className={cls}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onHandlePointerDown?.(axis);
                }}
              >
                <line
                  x1={projected.origin.x.toFixed(1)}
                  y1={projected.origin.y.toFixed(1)}
                  x2={tip.x.toFixed(1)}
                  y2={tip.y.toFixed(1)}
                />
                <circle cx={tip.x.toFixed(1)} cy={tip.y.toFixed(1)} r={4.5} />
              </g>
            );
          })}
        </>
      ) : (
        projected.rings.map(({ axis, points }) => {
          const isActive = activeHandle === axis;
          const isHovered = hoveredHandle === axis;
          const cls = [
            "kin-gizmo__ring",
            `kin-gizmo__ring--${axis}`,
            isHovered ? "kin-gizmo__handle--hovered" : "",
            isActive ? "kin-gizmo__handle--active" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <polyline
              key={axis}
              data-gizmo-handle={axis}
              points={points}
              fill="none"
              className={cls}
              onPointerDown={(e) => {
                e.stopPropagation();
                onHandlePointerDown?.(axis);
              }}
            />
          );
        })
      )}
      <circle
        cx={projected.origin.x.toFixed(1)}
        cy={projected.origin.y.toFixed(1)}
        r={3.5}
        className="kin-gizmo__pivot"
      />
    </g>
  );
}
