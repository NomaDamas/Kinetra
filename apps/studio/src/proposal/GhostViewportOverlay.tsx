/**
 * Translucent 3D ghost-preview viewport overlay (`G-03b`, issue #149).
 *
 * Projects `ProposalGhostDiff` instance geometries (`added`, `moved`, `modified`, `removed`)
 * and the before → after Centre-of-Mass (CoM) shift into screen space via
 * `WorkbenchViewport`'s right-handed +Z up camera (`projectWorldToScreen`).
 *
 * Rules:
 * - Pure read-only visualization (client-adapter D1, D7): never mutates `Project`.
 * - Every colour, dash, and font comes exclusively from `@kinetra/ui/tokens.css` (zero raw hex literals).
 * - Diff kinds are distinguished by fill/stroke pattern + label glyph, never colour alone (a11y).
 */

import type { ReactElement } from "react";
import { useMemo } from "react";
import {
  aabbCenter,
  add3,
  cameraBasis,
  dot3,
  projectWorldToScreen,
  rotateVec3ByQuat,
  sub3,
  type CameraState,
  type PickableInstance,
  type ProjectedPoint,
  type ResolvedShapeVolume,
  type Vec3,
  type ViewportSize,
} from "../viewport/index.ts";
import {
  formatCoordM,
  type GhostChangeKind,
  type GhostInstanceDiff,
  type ProposalGhostDiff,
} from "./diff.ts";

export interface ProjectedGhostQuad {
  readonly points: string;
  readonly depth: number;
}

export interface ProjectedGhostItem {
  readonly id: string;
  readonly kind: GhostChangeKind;
  readonly partName: string;
  /** Projected translucent faces of the target state (preview for added/moved/modified, base for removed). */
  readonly primaryQuads: readonly ProjectedGhostQuad[];
  /** Projected wireframe outline of the original position (only for `moved` or posed `modified`). */
  readonly originQuads: readonly ProjectedGhostQuad[];
  /** Screen-space displacement arrow from before center to after center (for `moved` / repositioned). */
  readonly displacementArrow: {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
  } | null;
  readonly labelPoint: ProjectedPoint;
  readonly depth: number;
}

export interface ProjectedComShift {
  readonly before: ProjectedPoint;
  readonly after: ProjectedPoint;
  readonly shiftM: number;
}

export interface ProjectedGhostOverlay {
  readonly items: readonly ProjectedGhostItem[];
  readonly comShift: ProjectedComShift | null;
}

const BOX_FACES: readonly (readonly [number, number, number, number])[] = [
  [0, 1, 2, 3], // -z
  [4, 5, 6, 7], // +z
  [0, 1, 5, 4], // -y
  [2, 3, 7, 6], // +y
  [0, 3, 7, 4], // -x
  [1, 2, 6, 5], // +x
];

const CHANGE_KIND_PREFIX: Readonly<Record<GhostChangeKind, string>> = {
  added: "+",
  moved: "↔",
  modified: "✎",
  removed: "−",
};

function projectVolumeQuads(
  vol: ResolvedShapeVolume,
  camera: CameraState,
  viewport: ViewportSize,
): readonly ProjectedGhostQuad[] {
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

  const quads: ProjectedGhostQuad[] = [];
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

function projectPickableQuads(
  inst: PickableInstance | null,
  camera: CameraState,
  viewport: ViewportSize,
): readonly ProjectedGhostQuad[] {
  if (!inst) return [];
  if (inst.volumes.length > 0) {
    const quads: ProjectedGhostQuad[] = [];
    for (const vol of inst.volumes) {
      quads.push(...projectVolumeQuads(vol, camera, viewport));
    }
    quads.sort((a, b) => b.depth - a.depth);
    return quads;
  }

  const size = sub3(inst.bounds.max, inst.bounds.min);
  const fallbackVol: ResolvedShapeVolume = {
    componentId: `${inst.id}-ghost-bounds`,
    primitive: {
      kind: "box",
      sizeX: Math.max(1e-3, size.x),
      sizeY: Math.max(1e-3, size.y),
      sizeZ: Math.max(1e-3, size.z),
    },
    worldCenter: aabbCenter(inst.bounds),
    worldOrientation: inst.orientation,
    worldAabb: inst.bounds,
  };
  return projectVolumeQuads(fallbackVol, camera, viewport);
}

function projectGhostEntry(
  entry: GhostInstanceDiff,
  camera: CameraState,
  viewport: ViewportSize,
): ProjectedGhostItem | null {
  const basis = cameraBasis(camera);
  const primaryPick = entry.kind === "removed" ? entry.before : entry.after;
  if (!primaryPick) return null;

  const primaryQuads = projectPickableQuads(primaryPick, camera, viewport);
  const showOrigin =
    entry.before !== null &&
    entry.after !== null &&
    (entry.kind === "moved" || entry.poseChanged);
  const originQuads = showOrigin ? projectPickableQuads(entry.before, camera, viewport) : [];

  const primaryCenter = aabbCenter(primaryPick.bounds);
  const labelPoint = projectWorldToScreen(primaryCenter, camera, viewport);
  const depth = dot3(sub3(primaryCenter, basis.eye), basis.forward);

  let displacementArrow: ProjectedGhostItem["displacementArrow"] = null;
  if (showOrigin && entry.before && entry.after) {
    const startProj = projectWorldToScreen(aabbCenter(entry.before.bounds), camera, viewport);
    const endProj = projectWorldToScreen(aabbCenter(entry.after.bounds), camera, viewport);
    if (startProj.visible && endProj.visible) {
      displacementArrow = {
        x1: startProj.x,
        y1: startProj.y,
        x2: endProj.x,
        y2: endProj.y,
      };
    }
  }

  return {
    id: entry.id,
    kind: entry.kind,
    partName: entry.partName,
    primaryQuads,
    originQuads,
    displacementArrow,
    labelPoint,
    depth,
  };
}

/**
 * Pure projection of a `ProposalGhostDiff` onto viewport screen coordinates for SVG rendering
 * and deterministic geometry verification in tests.
 */
export function projectProposalGhostOverlay(
  diff: ProposalGhostDiff,
  camera: CameraState,
  viewport: ViewportSize,
): ProjectedGhostOverlay {
  const items: ProjectedGhostItem[] = [];
  for (const entry of diff.allChanges) {
    const projected = projectGhostEntry(entry, camera, viewport);
    if (projected) {
      items.push(projected);
    }
  }
  items.sort((a, b) => b.depth - a.depth);

  let comShift: ProjectedComShift | null = null;
  if (diff.baseMass && diff.previewMass) {
    const before = projectWorldToScreen(diff.baseMass.centerOfMassM, camera, viewport);
    const after = projectWorldToScreen(diff.previewMass.centerOfMassM, camera, viewport);
    const dx = diff.previewMass.centerOfMassM.x - diff.baseMass.centerOfMassM.x;
    const dy = diff.previewMass.centerOfMassM.y - diff.baseMass.centerOfMassM.y;
    const dz = diff.previewMass.centerOfMassM.z - diff.baseMass.centerOfMassM.z;
    const shiftM = Math.hypot(dx, dy, dz);
    if (before.visible || after.visible) {
      comShift = { before, after, shiftM };
    }
  }

  return { items, comShift };
}

export interface GhostViewportOverlayProps {
  readonly diff: ProposalGhostDiff | null;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  /** Render as `<g>` inside an existing viewport `<svg>` (`asGroup: true`) or standalone `<svg>`. */
  readonly asGroup?: boolean;
  /** Toggle visibility without unmounting. Defaults to `true`. */
  readonly visible?: boolean;
  /** Currently highlighted instance ID (synced with ProposalGhostCard hover/focus). */
  readonly highlightedInstanceId?: string | null;
  /** Show CoM shift vector between base and preview projects. Defaults to `true`. */
  readonly showComShift?: boolean;
  readonly onSelectGhostInstance?: (instanceId: string) => void;
}

/**
 * Translucent 3D ghost overlay for unapplied agent proposals (`G-03b`).
 * Renders added/moved/modified/removed instance ghosts and the before→after CoM shift vector.
 */
export function GhostViewportOverlay({
  diff,
  camera,
  viewport,
  asGroup = false,
  visible = true,
  highlightedInstanceId = null,
  showComShift = true,
  onSelectGhostInstance,
}: GhostViewportOverlayProps): ReactElement | null {
  const projected = useMemo(() => {
    if (!visible || !diff) return null;
    return projectProposalGhostOverlay(diff, camera, viewport);
  }, [camera, diff, viewport, visible]);

  if (!projected || !diff) return null;

  const content = (
    <g
      data-layer="proposal-ghost"
      data-ghost-added={diff.added.length}
      data-ghost-moved={diff.moved.length}
      data-ghost-modified={diff.modified.length}
      data-ghost-removed={diff.removed.length}
      className="kin-ghost-overlay"
    >
      {projected.items.map((item) => {
        const isHighlighted = highlightedInstanceId === item.id;
        const groupClass = [
          "kin-ghost-item",
          `kin-ghost-item--${item.kind}`,
          isHighlighted ? "kin-ghost-item--highlighted" : "",
        ]
          .filter(Boolean)
          .join(" ");

        return (
          <g
            key={item.id}
            data-ghost-instance={item.id}
            data-ghost-kind={item.kind}
            data-ghost-highlighted={isHighlighted ? "true" : "false"}
            className={groupClass}
            onClick={
              onSelectGhostInstance
                ? (e) => {
                    e.stopPropagation();
                    onSelectGhostInstance(item.id);
                  }
                : undefined
            }
          >
            {/* Original pose wireframe for moved / repositioned instances */}
            {item.originQuads.map((q, idx) => (
              <polygon
                key={`origin-${idx}`}
                data-ghost-origin-face="1"
                points={q.points}
                className="kin-ghost-item__origin-face"
              />
            ))}

            {/* Translucent ghost faces */}
            {item.primaryQuads.map((q, idx) => (
              <polygon
                key={`face-${idx}`}
                data-ghost-face="1"
                points={q.points}
                className="kin-ghost-item__face"
              />
            ))}

            {/* Displacement trajectory line for moved instances */}
            {item.displacementArrow && (
              <g data-ghost-displacement="1" className="kin-ghost-item__displacement">
                <line
                  x1={item.displacementArrow.x1.toFixed(1)}
                  y1={item.displacementArrow.y1.toFixed(1)}
                  x2={item.displacementArrow.x2.toFixed(1)}
                  y2={item.displacementArrow.y2.toFixed(1)}
                  className="kin-ghost-item__displacement-line"
                />
                <circle
                  cx={item.displacementArrow.x1.toFixed(1)}
                  cy={item.displacementArrow.y1.toFixed(1)}
                  r={3}
                  className="kin-ghost-item__displacement-origin"
                />
                <circle
                  cx={item.displacementArrow.x2.toFixed(1)}
                  cy={item.displacementArrow.y2.toFixed(1)}
                  r={3.5}
                  className="kin-ghost-item__displacement-target"
                />
              </g>
            )}

            {/* Glyph + instance ID label (distinguishable without colour alone) */}
            {item.labelPoint.visible && (
              <text
                x={(item.labelPoint.x + 7).toFixed(1)}
                y={(item.labelPoint.y - 7).toFixed(1)}
                data-ghost-label={item.id}
                className="kin-ghost-item__label"
              >
                {`${CHANGE_KIND_PREFIX[item.kind]} ${item.id}`}
              </text>
            )}
          </g>
        );
      })}

      {/* Centre-of-Mass before → after shift overlay */}
      {showComShift && projected.comShift && (
        <g data-ghost-com-shift="1" className="kin-ghost-com">
          {projected.comShift.before.visible && projected.comShift.after.visible && (
            <line
              data-ghost-com-vector="1"
              x1={projected.comShift.before.x.toFixed(1)}
              y1={projected.comShift.before.y.toFixed(1)}
              x2={projected.comShift.after.x.toFixed(1)}
              y2={projected.comShift.after.y.toFixed(1)}
              className="kin-ghost-com__vector"
            />
          )}
          {projected.comShift.before.visible && (
            <g
              data-ghost-com-before="1"
              transform={`translate(${projected.comShift.before.x.toFixed(1)} ${projected.comShift.before.y.toFixed(1)})`}
            >
              <circle cx="0" cy="0" r="5" className="kin-ghost-com__before-ring" />
              <path d="M-4 0h8M0 -4v8" className="kin-ghost-com__before-cross" />
            </g>
          )}
          {projected.comShift.after.visible && (
            <g
              data-ghost-com-after="1"
              transform={`translate(${projected.comShift.after.x.toFixed(1)} ${projected.comShift.after.y.toFixed(1)})`}
            >
              <circle cx="0" cy="0" r="6" className="kin-ghost-com__after-ring" />
              <path d="M-5 0h10M0 -5v10" className="kin-ghost-com__after-cross" />
              <text x="9" y="-6" data-ghost-com-label="1" className="kin-ghost-com__label">
                {`CoM Δ ${formatCoordM(projected.comShift.shiftM)} m`}
              </text>
            </g>
          )}
        </g>
      )}
    </g>
  );

  if (asGroup) {
    return content;
  }

  return (
    <svg
      className="kin-ghost-overlay__svg"
      viewBox={`0 0 ${viewport.width} ${viewport.height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label="변경안 고스트 미리보기 오버레이"
      data-ghost-overlay-root="1"
    >
      {content}
    </svg>
  );
}
