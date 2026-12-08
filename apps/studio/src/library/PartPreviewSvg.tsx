/**
 * 2D orthographic schematic preview & thumbnail icons for `PartDef` (`L-01a`, SC-05 S1/S2).
 *
 * Renders deterministic 2D side-elevation outlines directly from `PartDef.shape` components
 * (boxes, cylinders, spheres) using pure SVG strokes (`currentColor` / `@kinetra/ui` tokens).
 * No 3D meshes, no external requests, no raw hex colours.
 */

import type { PartDef } from "@kinetra/schemas";
import type { ReactElement } from "react";
import { evaluateAxisExpr, resolveParameterMap } from "../viewport/picking.ts";
import type { PartCategory } from "./catalog.ts";

interface ProjectedRect {
  readonly id: string;
  readonly xMin: number;
  readonly xMax: number;
  readonly zMin: number;
  readonly zMax: number;
  readonly kind: "box" | "cylinder" | "sphere";
  readonly operation: "add" | "subtract";
}

function projectPartDefSideView(part: PartDef): readonly ProjectedRect[] {
  const components = part.shape?.components;
  if (!components || components.length === 0) return [];

  const params = resolveParameterMap(part, undefined);
  const rects: ProjectedRect[] = [];

  for (const comp of components) {
    const cx = evaluateAxisExpr(comp.position.x, params);
    const cz = evaluateAxisExpr(comp.position.z, params);
    const prim = comp.primitive;

    let hx: number;
    let hz: number;
    if (prim.kind === "box") {
      hx = Math.max(1e-4, evaluateAxisExpr(prim.size_x, params)) * 0.5;
      hz = Math.max(1e-4, evaluateAxisExpr(prim.size_z, params)) * 0.5;
    } else if (prim.kind === "cylinder") {
      hx = Math.max(1e-4, evaluateAxisExpr(prim.radius, params));
      hz = Math.max(1e-4, evaluateAxisExpr(prim.length, params)) * 0.5;
    } else {
      const r = Math.max(1e-4, evaluateAxisExpr(prim.radius, params));
      hx = r;
      hz = r;
    }

    rects.push({
      id: comp.id,
      xMin: cx - hx,
      xMax: cx + hx,
      zMin: cz - hz,
      zMax: cz + hz,
      kind: prim.kind,
      operation: comp.operation ?? "add",
    });
  }

  return rects;
}

function renderProjectedSvgElements(
  rects: readonly ProjectedRect[],
  viewW: number,
  viewH: number,
  padX: number,
  padTop: number,
  padBottom: number,
): {
  readonly elements: readonly ReactElement[];
  readonly spanX0: number;
  readonly spanX1: number;
} | null {
  if (rects.length === 0) return null;

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (const r of rects) {
    if (r.xMin < minX) minX = r.xMin;
    if (r.xMax > maxX) maxX = r.xMax;
    if (r.zMin < minZ) minZ = r.zMin;
    if (r.zMax > maxZ) maxZ = r.zMax;
  }

  const spanX = Math.max(1e-4, maxX - minX);
  const spanZ = Math.max(1e-4, maxZ - minZ);
  const drawW = Math.max(4, viewW - padX * 2);
  const drawH = Math.max(4, viewH - padTop - padBottom);
  const scale = Math.min(drawW / spanX, drawH / spanZ);

  const offsetX = padX + (drawW - spanX * scale) * 0.5;
  const offsetY = padTop + (drawH - spanZ * scale) * 0.5;

  const toX = (x: number): number => offsetX + (x - minX) * scale;
  const toY = (z: number): number => offsetY + (maxZ - z) * scale;

  const elements: ReactElement[] = rects.map((r) => {
    const x = toX(r.xMin);
    const y = toY(r.zMax);
    const w = Math.max(1.5, (r.xMax - r.xMin) * scale);
    const h = Math.max(1.5, (r.zMax - r.zMin) * scale);
    const dashed = r.operation === "subtract" ? "2 2" : undefined;

    if (r.kind === "sphere") {
      return (
        <ellipse
          key={r.id}
          cx={(x + w * 0.5).toFixed(1)}
          cy={(y + h * 0.5).toFixed(1)}
          rx={(w * 0.5).toFixed(1)}
          ry={(h * 0.5).toFixed(1)}
          strokeDasharray={dashed}
        />
      );
    }

    return (
      <rect
        key={r.id}
        x={x.toFixed(1)}
        y={y.toFixed(1)}
        width={w.toFixed(1)}
        height={h.toFixed(1)}
        rx={r.kind === "cylinder" ? "1.5" : undefined}
        strokeDasharray={dashed}
      />
    );
  });

  return {
    elements,
    spanX0: toX(minX),
    spanX1: toX(maxX),
  };
}

function renderCategoryGlyph(category: PartCategory): ReactElement {
  switch (category) {
    case "thruster":
      return <path d="M5 9h6v6H5zM11 10l7-3v10l-7-3" />;
    case "drive":
      return <path d="M15 12a5 5 0 1 1-10 0a5 5 0 1 1 10 0M15 12h5M10 12h.01" />;
    case "power":
      return <path d="M4 8h14v8H4zM18 10.5h2v3h-2M8 8v8" />;
    case "joint":
      return <path d="M12 3v3l4 1.5-8 3 8 3-8 3 4 1.5v4" />;
    case "payload":
      return <path d="M6 7h12v11H6zM6 7l12 11M18 7L6 18" />;
    case "structure":
    default:
      return <path d="M3 10h18v4H3z" />;
  }
}

export interface PartThumbnailSvgProps {
  readonly partDef: PartDef;
  readonly category: PartCategory;
  readonly className?: string;
}

/** 24×24 px row thumbnail matching SC-05 S1 `.l-th`. */
export function PartThumbnailSvg({
  partDef,
  category,
  className = "kin-lib__thumb",
}: PartThumbnailSvgProps): ReactElement {
  const projected = renderProjectedSvgElements(projectPartDefSideView(partDef), 24, 24, 3, 3, 3);
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      {projected ? projected.elements : renderCategoryGlyph(category)}
    </svg>
  );
}

export interface PartSchematicPreviewProps {
  readonly partDef: PartDef;
  readonly category: PartCategory;
  readonly displayName: string;
}

/** Expanded 2D orthographic schematic with dimension line matching SC-05 S2 `.l-fig`. */
export function PartSchematicPreview({
  partDef,
  category,
  displayName,
}: PartSchematicPreviewProps): ReactElement {
  const projected = renderProjectedSvgElements(projectPartDefSideView(partDef), 216, 84, 20, 22, 26);

  return (
    <svg
      viewBox="0 0 216 84"
      className="kin-lib__schematic-svg"
      role="img"
      aria-label={`${displayName} 2D 개략도`}
    >
      {projected ? (
        <>
          <g className="kin-lib__schematic-dim" aria-hidden="true">
            <line
              x1={projected.spanX0.toFixed(1)}
              y1="12"
              x2={projected.spanX1.toFixed(1)}
              y2="12"
            />
            <line
              x1={projected.spanX0.toFixed(1)}
              y1="8"
              x2={projected.spanX0.toFixed(1)}
              y2="16"
            />
            <line
              x1={projected.spanX1.toFixed(1)}
              y1="8"
              x2={projected.spanX1.toFixed(1)}
              y2="16"
            />
          </g>
          <g className="kin-lib__schematic-outline">{projected.elements}</g>
        </>
      ) : (
        <g transform="translate(84 18) scale(2)">{renderCategoryGlyph(category)}</g>
      )}
    </svg>
  );
}
