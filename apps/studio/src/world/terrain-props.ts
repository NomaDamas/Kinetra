/**
 * Terrain prop geometry, validation, command builders, viewport projection,
 * stateful placement controller (`TerrainPropPlacementController`), and
 * agent/MCP tool descriptors (`W-05` follow-up, issue #564).
 *
 * Design rules:
 * - Single source of truth for terrain prop shapes (`kinetra_core/world.py`,
 *   `kinetra_engine/compiler/terrain.py`):
 *   - `ramp`: triangular prism (wedge) on z = 0, footprint `length` x `width`,
 *     centered on `(x, y)` rotated by `yaw` about `+Z`, rising along local `+x`
 *     from `z = 0` at `x = -length/2` to `z = length * tan(incline)` at `x = +length/2`.
 *   - `step`: axis-aligned box in local frame of size `(length, width, height)`,
 *     center `(x, y, height/2)` rotated by `yaw` about `+Z`.
 * - Every mutation emits core `Command` objects (`add_terrain_prop`,
 *   `replace_terrain_prop`, `remove_terrain_prop`) wrapped in a wire `Publish`
 *   message (`C1`), with `Request` (`undo` / `redo`) for history.
 * - V5 provenance: every user-placed/edited prop carries `badge: "declared"`
 *   with explicit non-placeholder `source.ref` on `placement` and each SI `Quantity`
 *   (`length`, `width`, `incline` / `height`), plus UI `ValueBadgeKind` descriptors.
 * - V1 honesty: every committed placement/move/resize/remove invalidates an active
 *   `"valid"` verdict to `"invalid"` (`reason: "design_changed"`, `"무효: 지형 소품 변경"`).
 * - Zero hardcoded gravity or liquid density literals anywhere in this module.
 */

import type {
  AddTerrainProp,
  Badge,
  Command,
  Incline,
  Origin,
  Placement,
  Project,
  PropSize,
  Publish,
  RampProp,
  RemoveTerrainProp,
  ReplaceTerrainProp,
  Request,
  Source,
  StepProp,
  TerrainProp,
  VerdictState,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import {
  buildPublishMessage,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../gizmo/commands.ts";
import {
  areBodiesSeparated,
  buildInstanceWorldBodies,
  type ConvexBody,
} from "../snap/geometry.ts";
import {
  aabbFromPoints,
  add3,
  cameraBasis,
  dot3,
  length3,
  normalize3,
  projectWorldToScreen,
  scale3,
  sub3,
  type Aabb3,
  type CameraState,
  type Vec3,
  type ViewportSize,
} from "../viewport/index.ts";

// ---------------------------------------------------------------------------
// Constants & Labels
// ---------------------------------------------------------------------------

export const TERRAIN_PROP_SOURCE_REF =
  "Kinetra Studio terrain prop placement (user interaction)" as const;

export const TERRAIN_PROP_VERDICT_INVALIDATED_LABEL =
  "무효: 지형 소품 변경" as const;

export const TERRAIN_PROP_PLACEMENT_TOLERANCE_M = 1e-6;

/** Strict upper bound strictly below pi/2 matching `kinetra_core.world.Incline`. */
export const MAX_RAMP_INCLINE_RAD = Math.PI / 2 - 1e-4;
export const MIN_RAMP_INCLINE_RAD = 1e-4;

/** Default ground placement bounds (finite arena extent in metres). */
export const DEFAULT_TERRAIN_BOUNDS: TerrainPlacementBounds = Object.freeze({
  minX: -500,
  maxX: 500,
  minY: -500,
  maxY: 500,
  maxDimensionM: 200,
});

export const TERRAIN_PROP_KIND_LABELS_KO: Readonly<Record<TerrainPropKind, string>> = Object.freeze({
  ramp: "경사로",
  step: "턱",
});

export const TERRAIN_PROP_CATEGORY_LABELS_KO: Readonly<Record<TerrainPropCategory, string>> = Object.freeze({
  ramp: "경사로",
  obstacle: "장애물(턱)",
  marker: "마커(턱)",
});

const VALID_PROP_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TerrainPropKind = TerrainProp["kind"];

/**
 * UI palette categories mapped cleanly onto core `TerrainProp` shapes:
 * - `"ramp"` -> `RampProp` (`kind: "ramp"`)
 * - `"obstacle"` -> `StepProp` (`kind: "step"`, full-height obstacle block)
 * - `"marker"` -> `StepProp` (`kind: "step"`, low-profile ground marker pad)
 */
export type TerrainPropCategory = "ramp" | "obstacle" | "marker";

export interface TerrainPlacementBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly maxDimensionM: number;
}

export interface TerrainPropProvenanceOptions {
  readonly badge?: Badge;
  readonly source?: Source;
  readonly ref?: string;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}

export interface TerrainPropBadgeDescriptor {
  readonly field: "placement" | "length" | "width" | "incline" | "height";
  readonly badge: ValueBadgeKind;
  readonly labelKo: string;
  readonly unit: "m" | "rad" | "m, rad";
  readonly sourceRef: string;
}

export interface RampPropInput {
  readonly kind: "ramp";
  readonly id?: string;
  readonly x: number;
  readonly y: number;
  readonly yaw?: number;
  readonly length: number;
  readonly width: number;
  readonly incline: number;
  readonly material?: string | null;
  readonly provenance?: TerrainPropProvenanceOptions;
}

export interface StepPropInput {
  readonly kind: "step";
  readonly id?: string;
  readonly x: number;
  readonly y: number;
  readonly yaw?: number;
  readonly length: number;
  readonly width: number;
  readonly height: number;
  readonly material?: string | null;
  readonly provenance?: TerrainPropProvenanceOptions;
}

export type TerrainPropInput = RampPropInput | StepPropInput;

export interface TerrainPropPatch {
  readonly x?: number;
  readonly y?: number;
  readonly yaw?: number;
  readonly length?: number;
  readonly width?: number;
  readonly incline?: number;
  readonly height?: number;
  readonly material?: string | null;
  readonly provenance?: TerrainPropProvenanceOptions;
}

export type TerrainPropValidationCode =
  | "invalid_id"
  | "duplicate_id"
  | "unknown_id"
  | "non_finite"
  | "invalid_dimension"
  | "invalid_incline"
  | "out_of_bounds"
  | "unknown_material"
  | "overlap_instance"
  | "overlap_terrain_prop";

export interface TerrainPropValidationIssue {
  readonly code: TerrainPropValidationCode;
  readonly message: string;
  readonly field?: string;
  readonly conflictingId?: string;
}

export interface TerrainPropValidationResult {
  readonly valid: boolean;
  readonly issues: readonly TerrainPropValidationIssue[];
  readonly primaryIssue: TerrainPropValidationIssue | null;
}

export interface TerrainPropValidationOptions {
  readonly bounds?: TerrainPlacementBounds;
  readonly toleranceM?: number;
  /** Whether to treat overlapping terrain props as invalid in Studio placement (default: true). */
  readonly rejectPropOverlap?: boolean;
  /** Whether to reject props overlapping existing design instances (default: true). */
  readonly rejectInstanceOverlap?: boolean;
  /** Extra material IDs allowed beyond `project.design.materials` (e.g. catalog materials). */
  readonly knownMaterialIds?: ReadonlySet<string>;
}

export interface TerrainPropVerdictStatus {
  readonly verdictState: VerdictState;
  readonly verdictInvalidated: boolean;
  readonly invalidationReason: "design_changed" | null;
  readonly invalidationLabelKo: string | null;
}

export interface TerrainPropProjectedFace {
  readonly name: string;
  readonly points: string;
  readonly depth: number;
}

export interface TerrainPropViewportMesh {
  readonly id: string;
  readonly kind: TerrainPropKind;
  readonly material: string | null;
  readonly worldVertices: readonly Vec3[];
  readonly worldAabb: Aabb3;
  readonly labelWorldPos: Vec3;
  readonly summaryKo: string;
  readonly badges: readonly TerrainPropBadgeDescriptor[];
}

export interface TerrainPropProjectedMesh {
  readonly mesh: TerrainPropViewportMesh;
  readonly depth: number;
  readonly faces: readonly TerrainPropProjectedFace[];
  readonly labelScreen: { readonly x: number; readonly y: number; readonly visible: boolean };
}

export interface TerrainPropPreset {
  readonly category: TerrainPropCategory;
  readonly labelKo: string;
  readonly kind: TerrainPropKind;
  readonly defaultLengthM: number;
  readonly defaultWidthM: number;
  readonly defaultInclineRad?: number;
  readonly defaultHeightM?: number;
}

export const TERRAIN_PROP_PRESETS: readonly TerrainPropPreset[] = Object.freeze([
  {
    category: "ramp",
    labelKo: "경사로",
    kind: "ramp",
    defaultLengthM: 2.0,
    defaultWidthM: 1.0,
    defaultInclineRad: 0.25,
  },
  {
    category: "obstacle",
    labelKo: "장애물(턱)",
    kind: "step",
    defaultLengthM: 1.0,
    defaultWidthM: 1.0,
    defaultHeightM: 0.25,
  },
  {
    category: "marker",
    labelKo: "마커(턱)",
    kind: "step",
    defaultLengthM: 0.5,
    defaultWidthM: 0.5,
    defaultHeightM: 0.02,
  },
]);

// ---------------------------------------------------------------------------
// V5 Provenance & Badge Helpers
// ---------------------------------------------------------------------------

export function createDeclaredTerrainPropSource(
  options: TerrainPropProvenanceOptions = {},
): Source {
  if (options.source) {
    return { ...options.source };
  }
  const source: Source = {
    ref: options.ref ?? TERRAIN_PROP_SOURCE_REF,
  };
  if (options.declaredBy !== undefined) {
    source.declared_by = options.declaredBy;
  }
  if (options.declaredAt !== undefined) {
    source.declared_at = options.declaredAt;
  }
  return source;
}

function makePropSize(value: number, provenance?: TerrainPropProvenanceOptions): PropSize {
  return {
    badge: provenance?.badge ?? "declared",
    source: createDeclaredTerrainPropSource(provenance),
    value,
    unit: "m",
  };
}

function makeIncline(value: number, provenance?: TerrainPropProvenanceOptions): Incline {
  return {
    badge: provenance?.badge ?? "declared",
    source: createDeclaredTerrainPropSource(provenance),
    value,
    unit: "rad",
  };
}

function makePlacement(
  x: number,
  y: number,
  yaw: number,
  provenance?: TerrainPropProvenanceOptions,
): Placement {
  return {
    badge: provenance?.badge ?? "declared",
    source: createDeclaredTerrainPropSource(provenance),
    x,
    y,
    yaw,
  };
}

/** Extract V5 value-badge descriptors for every numeric field of a `TerrainProp`. */
export function describeTerrainPropBadges(
  prop: TerrainProp,
): readonly TerrainPropBadgeDescriptor[] {
  const base: TerrainPropBadgeDescriptor[] = [
    {
      field: "placement",
      badge: prop.placement.badge,
      labelKo: "배치(x, y, yaw)",
      unit: "m, rad",
      sourceRef: prop.placement.source.ref,
    },
    {
      field: "length",
      badge: prop.length.badge,
      labelKo: "길이",
      unit: "m",
      sourceRef: prop.length.source.ref,
    },
    {
      field: "width",
      badge: prop.width.badge,
      labelKo: "너비",
      unit: "m",
      sourceRef: prop.width.source.ref,
    },
  ];
  if (prop.kind === "ramp") {
    base.push({
      field: "incline",
      badge: prop.incline.badge,
      labelKo: "경사각",
      unit: "rad",
      sourceRef: prop.incline.source.ref,
    });
  } else {
    base.push({
      field: "height",
      badge: prop.height.badge,
      labelKo: "높이",
      unit: "m",
      sourceRef: prop.height.source.ref,
    });
  }
  return base;
}

// ---------------------------------------------------------------------------
// ID Generation & Normalization
// ---------------------------------------------------------------------------

function normalizePropIdBase(raw: string): string {
  const lower = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (lower.length === 0) return "prop";
  const prefixed = /^[a-z]/.test(lower) ? lower : `p-${lower}`;
  return prefixed.slice(0, 48);
}

/** Generate the next deterministic unique prop ID matching `kinetra_core.conventions.ID_PATTERN`. */
export function nextUniqueTerrainPropId(
  prefix: string,
  props: readonly TerrainProp[],
  extraTakenIds: readonly string[] = [],
): string {
  const taken = new Set<string>(extraTakenIds);
  for (const prop of props) {
    taken.add(prop.id);
  }
  const base = normalizePropIdBase(prefix);
  for (let idx = 1; idx < 10000; idx += 1) {
    const candidate = `${base}-${idx}`;
    if (VALID_PROP_ID_RE.test(candidate) && !taken.has(candidate)) {
      return candidate;
    }
  }
  return `${base}-${taken.size + 1}`;
}

/** Normalize yaw to `(-pi, pi]` for clean numeric display and comparison. */
export function normalizeYawRad(yaw: number): number {
  if (!Number.isFinite(yaw)) return yaw;
  let wrapped = ((yaw + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  if (wrapped <= -Math.PI) wrapped += 2 * Math.PI;
  return Object.is(wrapped, -0) ? 0 : wrapped;
}

// ---------------------------------------------------------------------------
// Core Prop & Command Builders
// ---------------------------------------------------------------------------

/** Build a schema-compliant `RampProp` or `StepProp` with V5 `"declared"` provenance. */
export function buildTerrainProp(
  input: TerrainPropInput,
  existingProps: readonly TerrainProp[] = [],
): TerrainProp {
  const id = input.id ?? nextUniqueTerrainPropId(input.kind, existingProps);
  const yaw = normalizeYawRad(input.yaw ?? 0);
  const placement = makePlacement(input.x, input.y, yaw, input.provenance);
  const length = makePropSize(input.length, input.provenance);
  const width = makePropSize(input.width, input.provenance);
  const material = input.material ?? null;

  if (input.kind === "ramp") {
    return {
      id,
      kind: "ramp",
      material,
      placement,
      length,
      width,
      incline: makeIncline(input.incline, input.provenance),
    } satisfies RampProp;
  }

  return {
    id,
    kind: "step",
    material,
    placement,
    length,
    width,
    height: makePropSize(input.height, input.provenance),
  } satisfies StepProp;
}

/** Produce a new `TerrainProp` by applying partial position/size/material edits in place. */
export function patchTerrainProp(existing: TerrainProp, patch: TerrainPropPatch): TerrainProp {
  const provenance = patch.provenance;
  const placementChanged =
    patch.x !== undefined || patch.y !== undefined || patch.yaw !== undefined;

  const placement: Placement = placementChanged
    ? makePlacement(
        patch.x ?? existing.placement.x,
        patch.y ?? existing.placement.y,
        normalizeYawRad(patch.yaw ?? existing.placement.yaw),
        provenance,
      )
    : existing.placement;

  const length: PropSize =
    patch.length !== undefined ? makePropSize(patch.length, provenance) : existing.length;
  const width: PropSize =
    patch.width !== undefined ? makePropSize(patch.width, provenance) : existing.width;
  const material = patch.material !== undefined ? patch.material : (existing.material ?? null);

  if (existing.kind === "ramp") {
    const incline: Incline =
      patch.incline !== undefined ? makeIncline(patch.incline, provenance) : existing.incline;
    return {
      ...existing,
      material,
      placement,
      length,
      width,
      incline,
    };
  }

  const height: PropSize =
    patch.height !== undefined ? makePropSize(patch.height, provenance) : existing.height;
  return {
    ...existing,
    material,
    placement,
    length,
    width,
    height,
  };
}

export function buildAddTerrainPropCommand(
  prop: TerrainProp,
  index?: number | null,
): AddTerrainProp {
  const cmd: AddTerrainProp = {
    type: "add_terrain_prop",
    prop,
  };
  if (index !== undefined) {
    cmd.index = index;
  }
  return cmd;
}

export function buildReplaceTerrainPropCommand(prop: TerrainProp): ReplaceTerrainProp {
  return {
    type: "replace_terrain_prop",
    prop,
  };
}

export function buildRemoveTerrainPropCommand(id: string): RemoveTerrainProp {
  return {
    type: "remove_terrain_prop",
    id,
  };
}

// ---------------------------------------------------------------------------
// Exact 3D Geometry (Matches `kinetra_core/world.py` & `compiler/terrain.py`)
// ---------------------------------------------------------------------------

/**
 * Compute the 6 vertices of a `RampProp` in its local frame (`compiler/terrain.py:ramp_vertices`):
 * - indices 0..2 at `y = -width/2`: `(-L/2, -W/2, 0)`, `(+L/2, -W/2, 0)`, `(+L/2, -W/2, rise)`
 * - indices 3..5 at `y = +width/2`: `(-L/2, +W/2, 0)`, `(+L/2, +W/2, 0)`, `(+L/2, +W/2, rise)`
 */
export function rampLocalVertices(length: number, width: number, incline: number): readonly Vec3[] {
  const lx = length * 0.5;
  const hy = width * 0.5;
  const rise = length * Math.tan(incline);
  return [
    { x: -lx, y: -hy, z: 0 },
    { x: lx, y: -hy, z: 0 },
    { x: lx, y: -hy, z: rise },
    { x: -lx, y: hy, z: 0 },
    { x: lx, y: hy, z: 0 },
    { x: lx, y: hy, z: rise },
  ];
}

/**
 * Compute the 8 vertices of a `StepProp` in its local frame (`z in [0, height]`):
 * - bottom (`z = 0`): 0..3 CCW
 * - top (`z = height`): 4..7 CCW
 */
export function stepLocalVertices(length: number, width: number, height: number): readonly Vec3[] {
  const lx = length * 0.5;
  const hy = width * 0.5;
  return [
    { x: -lx, y: -hy, z: 0 },
    { x: lx, y: -hy, z: 0 },
    { x: lx, y: hy, z: 0 },
    { x: -lx, y: hy, z: 0 },
    { x: -lx, y: -hy, z: height },
    { x: lx, y: -hy, z: height },
    { x: lx, y: hy, z: height },
    { x: -lx, y: hy, z: height },
  ];
}

function propLocalToWorld(local: Vec3, placement: Placement): Vec3 {
  const c = Math.cos(placement.yaw);
  const s = Math.sin(placement.yaw);
  return {
    x: placement.x + local.x * c - local.y * s,
    y: placement.y + local.x * s + local.y * c,
    z: local.z,
  };
}

/** World-frame vertices of any `TerrainProp` (6 for a ramp wedge, 8 for a step box). */
export function terrainPropWorldVertices(prop: TerrainProp): readonly Vec3[] {
  const local =
    prop.kind === "ramp"
      ? rampLocalVertices(prop.length.value, prop.width.value, prop.incline.value)
      : stepLocalVertices(prop.length.value, prop.width.value, prop.height.value);
  return local.map((v) => propLocalToWorld(v, prop.placement));
}

/** World-space AABB enclosing a `TerrainProp`. */
export function terrainPropWorldAabb(prop: TerrainProp): Aabb3 {
  const verts = terrainPropWorldVertices(prop);
  const aabb = aabbFromPoints(verts);
  if (!aabb) {
    const p: Vec3 = { x: prop.placement.x, y: prop.placement.y, z: 0 };
    return { min: p, max: p };
  }
  return aabb;
}

/** Effective top height of a `TerrainProp` (`length * tan(incline)` for ramp, `height` for step). */
export function terrainPropTopHeightM(prop: TerrainProp): number {
  return prop.kind === "ramp"
    ? prop.length.value * Math.tan(prop.incline.value)
    : prop.height.value;
}

// ---------------------------------------------------------------------------
// Viewport Mesh & Screen Projection (DoD 1)
// ---------------------------------------------------------------------------

const RAMP_FACES: readonly { readonly name: string; readonly indices: readonly number[] }[] = [
  { name: "bottom", indices: [0, 1, 4, 3] },
  { name: "back", indices: [1, 2, 5, 4] },
  { name: "slope", indices: [0, 2, 5, 3] },
  { name: "side-neg-y", indices: [0, 1, 2] },
  { name: "side-pos-y", indices: [3, 4, 5] },
];

const STEP_FACES: readonly { readonly name: string; readonly indices: readonly number[] }[] = [
  { name: "bottom", indices: [0, 1, 2, 3] },
  { name: "top", indices: [4, 5, 6, 7] },
  { name: "side-neg-y", indices: [0, 1, 5, 4] },
  { name: "side-pos-y", indices: [2, 3, 7, 6] },
  { name: "side-neg-x", indices: [0, 3, 7, 4] },
  { name: "side-pos-x", indices: [1, 2, 6, 5] },
];

/** Build viewport render metadata for all `project.world.terrain_props`. */
export function buildTerrainPropViewportMeshes(
  project: Project | null | undefined,
): readonly TerrainPropViewportMesh[] {
  const props = project?.world?.terrain_props ?? [];
  return props.map((prop) => {
    const worldVertices = terrainPropWorldVertices(prop);
    const worldAabb = terrainPropWorldAabb(prop);
    const topZ = terrainPropTopHeightM(prop);
    const summaryKo =
      prop.kind === "ramp"
        ? `경사로 ${prop.length.value.toFixed(2)}×${prop.width.value.toFixed(2)} m · ${(
            (prop.incline.value * 180) /
            Math.PI
          ).toFixed(1)}°`
        : `턱 ${prop.length.value.toFixed(2)}×${prop.width.value.toFixed(2)}×${prop.height.value.toFixed(2)} m`;
    return {
      id: prop.id,
      kind: prop.kind,
      material: prop.material ?? null,
      worldVertices,
      worldAabb,
      labelWorldPos: { x: prop.placement.x, y: prop.placement.y, z: topZ },
      summaryKo,
      badges: describeTerrainPropBadges(prop),
    };
  });
}

/** Project terrain prop meshes to screen-space polygons, painter-sorted farthest-first. */
export function projectTerrainPropMeshes(
  meshes: readonly TerrainPropViewportMesh[],
  camera: CameraState,
  viewport: ViewportSize,
): readonly TerrainPropProjectedMesh[] {
  const basis = cameraBasis(camera);

  return meshes
    .map((mesh) => {
      const projected = mesh.worldVertices.map((wv) =>
        projectWorldToScreen(wv, camera, viewport),
      );
      const faceDefs = mesh.kind === "ramp" ? RAMP_FACES : STEP_FACES;
      const faces: TerrainPropProjectedFace[] = [];

      for (const def of faceDefs) {
        const pts = def.indices.map((i) => projected[i]!);
        if (pts.some((pt) => !pt.visible)) continue;
        let cx = 0;
        let cy = 0;
        let cz = 0;
        for (const i of def.indices) {
          const wv = mesh.worldVertices[i]!;
          cx += wv.x;
          cy += wv.y;
          cz += wv.z;
        }
        const inv = 1 / def.indices.length;
        const center: Vec3 = { x: cx * inv, y: cy * inv, z: cz * inv };
        const depth = dot3(sub3(center, basis.eye), basis.forward);
        faces.push({
          name: def.name,
          points: pts.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" "),
          depth,
        });
      }

      faces.sort((a, b) => b.depth - a.depth);

      const center: Vec3 = {
        x: (mesh.worldAabb.min.x + mesh.worldAabb.max.x) * 0.5,
        y: (mesh.worldAabb.min.y + mesh.worldAabb.max.y) * 0.5,
        z: (mesh.worldAabb.min.z + mesh.worldAabb.max.z) * 0.5,
      };
      const depth = dot3(sub3(center, basis.eye), basis.forward);
      const label = projectWorldToScreen(mesh.labelWorldPos, camera, viewport);

      return {
        mesh,
        depth,
        faces,
        labelScreen: { x: label.x, y: label.y, visible: label.visible },
      };
    })
    .sort((a, b) => b.depth - a.depth);
}

// ---------------------------------------------------------------------------
// Collision, Overlap & Bounds Validation
// ---------------------------------------------------------------------------

function buildStepBoxBody(prop: StepProp): ConvexBody {
  const c = Math.cos(prop.placement.yaw);
  const s = Math.sin(prop.placement.yaw);
  const axes: readonly [Vec3, Vec3, Vec3] = [
    { x: c, y: s, z: 0 },
    { x: -s, y: c, z: 0 },
    { x: 0, y: 0, z: 1 },
  ];
  const hx = prop.length.value * 0.5;
  const hy = prop.width.value * 0.5;
  const hz = prop.height.value * 0.5;
  return {
    kind: "box",
    center: { x: prop.placement.x, y: prop.placement.y, z: hz },
    axes,
    half: { x: hx, y: hy, z: hz },
    boundingRadius: Math.hypot(hx, hy, hz),
  };
}

function bodyOverlapsRamp(body: ConvexBody, prop: RampProp, tol: number): boolean {
  const c = Math.cos(prop.placement.yaw);
  const s = Math.sin(prop.placement.yaw);
  const ax: Vec3 = { x: c, y: s, z: 0 };
  const ay: Vec3 = { x: -s, y: c, z: 0 };
  const az: Vec3 = { x: 0, y: 0, z: 1 };

  const halfL = prop.length.value * 0.5;
  const halfW = prop.width.value * 0.5;
  const rise = prop.length.value * Math.tan(prop.incline.value);

  const relCenter = sub3(body.center, { x: prop.placement.x, y: prop.placement.y, z: 0 });
  const cx = dot3(relCenter, ax);
  const cy = dot3(relCenter, ay);
  const cz = dot3(relCenter, az);

  const bodyExtent = (n: Vec3): number => {
    if (body.kind === "box") {
      return (
        body.half.x * Math.abs(dot3(body.axes[0], n)) +
        body.half.y * Math.abs(dot3(body.axes[1], n)) +
        body.half.z * Math.abs(dot3(body.axes[2], n))
      );
    }
    if (body.kind === "cylinder") {
      const axis = body.axes[2];
      const axial = dot3(axis, n);
      const radial = sub3(n, scale3(axis, axial));
      return body.half.z * Math.abs(axial) + body.half.x * length3(radial);
    }
    return body.half.x;
  };

  const extY = bodyExtent(ay);
  if (cy - extY >= halfW - tol || cy + extY <= -halfW + tol) return false;

  const extX = bodyExtent(ax);
  if (cx - extX >= halfL - tol || cx + extX <= -halfL + tol) return false;

  const extZ = bodyExtent(az);
  if (cz + extZ <= tol || cz - extZ >= rise - tol) return false;

  const sinInc = Math.sin(prop.incline.value);
  const cosInc = Math.cos(prop.incline.value);
  const slopeNormalWorld = normalize3(add3(scale3(ax, -sinInc), scale3(az, cosInc)));
  const signedDistCenter = -(cx + halfL) * sinInc + cz * cosInc;
  const extSlope = bodyExtent(slopeNormalWorld);
  if (signedDistCenter - extSlope >= -tol) return false;

  return true;
}

/** 2D SAT footprint overlap test for two terrain props resting on z = 0. */
export function doTerrainPropsOverlap(
  a: TerrainProp,
  b: TerrainProp,
  tol = TERRAIN_PROP_PLACEMENT_TOLERANCE_M,
): boolean {
  const footprintCorners = (prop: TerrainProp): readonly { x: number; y: number }[] => {
    const c = Math.cos(prop.placement.yaw);
    const s = Math.sin(prop.placement.yaw);
    const hx = prop.length.value * 0.5;
    const hy = prop.width.value * 0.5;
    return [
      { x: prop.placement.x + (-hx * c - -hy * s), y: prop.placement.y + (-hx * s + -hy * c) },
      { x: prop.placement.x + (hx * c - -hy * s), y: prop.placement.y + (hx * s + -hy * c) },
      { x: prop.placement.x + (hx * c - hy * s), y: prop.placement.y + (hx * s + hy * c) },
      { x: prop.placement.x + (-hx * c - hy * s), y: prop.placement.y + (-hx * s + hy * c) },
    ];
  };

  const cornersA = footprintCorners(a);
  const cornersB = footprintCorners(b);

  const axes = [
    { x: Math.cos(a.placement.yaw), y: Math.sin(a.placement.yaw) },
    { x: -Math.sin(a.placement.yaw), y: Math.cos(a.placement.yaw) },
    { x: Math.cos(b.placement.yaw), y: Math.sin(b.placement.yaw) },
    { x: -Math.sin(b.placement.yaw), y: Math.cos(b.placement.yaw) },
  ];

  for (const axis of axes) {
    let minA = Infinity;
    let maxA = -Infinity;
    for (const pt of cornersA) {
      const p = pt.x * axis.x + pt.y * axis.y;
      if (p < minA) minA = p;
      if (p > maxA) maxA = p;
    }
    let minB = Infinity;
    let maxB = -Infinity;
    for (const pt of cornersB) {
      const p = pt.x * axis.x + pt.y * axis.y;
      if (p < minB) minB = p;
      if (p > maxB) maxB = p;
    }
    if (maxA <= minB + tol || maxB <= minA + tol) {
      return false;
    }
  }
  return true;
}

/** Check whether a candidate `TerrainProp` overlaps any shaped instance in `project`. */
export function findOverlappingInstanceId(
  project: Project,
  prop: TerrainProp,
  tol = TERRAIN_PROP_PLACEMENT_TOLERANCE_M,
): string | null {
  const partsById = new Map((project.design?.parts ?? []).map((p) => [p.id, p]));
  const stepBody = prop.kind === "step" ? buildStepBoxBody(prop) : null;

  for (const inst of project.design?.instances ?? []) {
    const part = partsById.get(inst.part);
    if (!part?.shape) continue;
    const bodies = buildInstanceWorldBodies(part, inst);
    if (bodies.length === 0) continue;

    const overlaps = stepBody
      ? bodies.some((b) => !areBodiesSeparated(b, stepBody, tol))
      : bodies.some((b) => bodyOverlapsRamp(b, prop as RampProp, tol));
    if (overlaps) {
      return inst.id;
    }
  }
  return null;
}

/**
 * Validate a candidate `TerrainProp` for placement (`mode: "add"`) or replacement (`mode: "replace"`).
 * Checks ID format/uniqueness, finite positive dimensions, incline range `(0, pi/2)`, ground bounds,
 * material existence, and optional overlap against existing instances and other terrain props.
 */
export function validateTerrainProp(params: {
  readonly project: Project;
  readonly prop: TerrainProp;
  readonly mode: "add" | "replace";
  readonly options?: TerrainPropValidationOptions;
}): TerrainPropValidationResult {
  const { project, prop, mode } = params;
  const bounds = params.options?.bounds ?? DEFAULT_TERRAIN_BOUNDS;
  const tol = params.options?.toleranceM ?? TERRAIN_PROP_PLACEMENT_TOLERANCE_M;
  const rejectPropOverlap = params.options?.rejectPropOverlap ?? true;
  const rejectInstanceOverlap = params.options?.rejectInstanceOverlap ?? true;
  const existingProps = project.world.terrain_props ?? [];
  const issues: TerrainPropValidationIssue[] = [];

  if (!VALID_PROP_ID_RE.test(prop.id)) {
    issues.push({
      code: "invalid_id",
      field: "id",
      message: `소품 ID '${prop.id}' 형식이 올바르지 않습니다 (소문자 시작, 영숫자·_-만 허용).`,
    });
  }

  const hasExisting = existingProps.some((p) => p.id === prop.id);
  if (mode === "add" && hasExisting) {
    issues.push({
      code: "duplicate_id",
      field: "id",
      conflictingId: prop.id,
      message: `소품 ID '${prop.id}'가 이미 존재합니다.`,
    });
  } else if (mode === "replace" && !hasExisting) {
    issues.push({
      code: "unknown_id",
      field: "id",
      conflictingId: prop.id,
      message: `변경할 소품 '${prop.id}'를 찾을 수 없습니다.`,
    });
  }

  const numericFields: readonly (readonly [string, number])[] =
    prop.kind === "ramp"
      ? [
          ["x", prop.placement.x],
          ["y", prop.placement.y],
          ["yaw", prop.placement.yaw],
          ["length", prop.length.value],
          ["width", prop.width.value],
          ["incline", prop.incline.value],
        ]
      : [
          ["x", prop.placement.x],
          ["y", prop.placement.y],
          ["yaw", prop.placement.yaw],
          ["length", prop.length.value],
          ["width", prop.width.value],
          ["height", prop.height.value],
        ];

  for (const [field, value] of numericFields) {
    if (!Number.isFinite(value)) {
      issues.push({
        code: "non_finite",
        field,
        message: `'${field}' 값은 유한한 숫자여야 합니다.`,
      });
    }
  }

  if (Number.isFinite(prop.length.value) && (prop.length.value <= 0 || prop.length.value > bounds.maxDimensionM)) {
    issues.push({
      code: "invalid_dimension",
      field: "length",
      message: `길이(length)는 0 m 초과 ${bounds.maxDimensionM} m 이하여야 합니다.`,
    });
  }
  if (Number.isFinite(prop.width.value) && (prop.width.value <= 0 || prop.width.value > bounds.maxDimensionM)) {
    issues.push({
      code: "invalid_dimension",
      field: "width",
      message: `너비(width)는 0 m 초과 ${bounds.maxDimensionM} m 이하여야 합니다.`,
    });
  }

  if (prop.kind === "ramp") {
    if (
      Number.isFinite(prop.incline.value) &&
      (prop.incline.value <= 0 || prop.incline.value >= Math.PI / 2)
    ) {
      issues.push({
        code: "invalid_incline",
        field: "incline",
        message: "경사각(incline)은 0 rad 초과 π/2 rad 미만이어야 합니다.",
      });
    }
  } else if (
    Number.isFinite(prop.height.value) &&
    (prop.height.value <= 0 || prop.height.value > bounds.maxDimensionM)
  ) {
    issues.push({
      code: "invalid_dimension",
      field: "height",
      message: `높이(height)는 0 m 초과 ${bounds.maxDimensionM} m 이하여야 합니다.`,
    });
  }

  if (issues.length === 0) {
    const aabb = terrainPropWorldAabb(prop);
    if (
      aabb.min.x < bounds.minX - tol ||
      aabb.max.x > bounds.maxX + tol ||
      aabb.min.y < bounds.minY - tol ||
      aabb.max.y > bounds.maxY + tol
    ) {
      issues.push({
        code: "out_of_bounds",
        field: "placement",
        message: `소품 배치 범위([${bounds.minX}, ${bounds.maxX}]×[${bounds.minY}, ${bounds.maxY}] m)를 벗어났습니다.`,
      });
    }
  }

  if (prop.material != null) {
    const inProject = (project.design?.materials ?? []).some((m) => m.id === prop.material);
    const inExtra = params.options?.knownMaterialIds?.has(prop.material) ?? false;
    if (!inProject && !inExtra) {
      issues.push({
        code: "unknown_material",
        field: "material",
        conflictingId: prop.material,
        message: `재료 '${prop.material}'가 프로젝트에 존재하지 않습니다.`,
      });
    }
  }

  if (issues.length === 0 && rejectInstanceOverlap) {
    const hitInst = findOverlappingInstanceId(project, prop, tol);
    if (hitInst !== null) {
      issues.push({
        code: "overlap_instance",
        field: "placement",
        conflictingId: hitInst,
        message: `소품이 부품 인스턴스 '${hitInst}'와 겹칩니다.`,
      });
    }
  }

  if (issues.length === 0 && rejectPropOverlap) {
    for (const other of existingProps) {
      if (other.id === prop.id) continue;
      if (doTerrainPropsOverlap(prop, other, tol)) {
        issues.push({
          code: "overlap_terrain_prop",
          field: "placement",
          conflictingId: other.id,
          message: `소품이 기존 지형 소품 '${other.id}'와 겹칩니다.`,
        });
        break;
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    primaryIssue: issues[0] ?? null,
  };
}

// ---------------------------------------------------------------------------
// V1 Verdict Invalidation Helper
// ---------------------------------------------------------------------------

export function createTerrainPropVerdictStatus(current: VerdictState): TerrainPropVerdictStatus {
  if (current === "invalid") {
    return {
      verdictState: "invalid",
      verdictInvalidated: true,
      invalidationReason: "design_changed",
      invalidationLabelKo: TERRAIN_PROP_VERDICT_INVALIDATED_LABEL,
    };
  }
  return {
    verdictState: current,
    verdictInvalidated: false,
    invalidationReason: null,
    invalidationLabelKo: null,
  };
}

export function invalidateVerdictOnTerrainPropChange(
  current: VerdictState,
): TerrainPropVerdictStatus {
  if (current === "valid" || current === "invalid") {
    return {
      verdictState: "invalid",
      verdictInvalidated: true,
      invalidationReason: "design_changed",
      invalidationLabelKo: TERRAIN_PROP_VERDICT_INVALIDATED_LABEL,
    };
  }
  return {
    verdictState: "none",
    verdictInvalidated: false,
    invalidationReason: null,
    invalidationLabelKo: null,
  };
}

// ---------------------------------------------------------------------------
// Pure Project Snapshot Helpers (for optimistic local preview & controller tests)
// ---------------------------------------------------------------------------

function withTerrainProps(project: Project, nextProps: readonly TerrainProp[]): Project {
  return {
    ...project,
    world: {
      ...project.world,
      terrain_props: [...nextProps],
    },
  };
}

function applyTerrainCommandLocally(
  project: Project,
  command: AddTerrainProp | ReplaceTerrainProp | RemoveTerrainProp,
): Project {
  const props = [...(project.world.terrain_props ?? [])];
  if (command.type === "add_terrain_prop") {
    const idx = command.index ?? props.length;
    props.splice(Math.max(0, Math.min(idx, props.length)), 0, command.prop);
    return withTerrainProps(project, props);
  }
  if (command.type === "replace_terrain_prop") {
    const idx = props.findIndex((p) => p.id === command.prop.id);
    if (idx >= 0) {
      props[idx] = command.prop;
    }
    return withTerrainProps(project, props);
  }
  return withTerrainProps(
    project,
    props.filter((p) => p.id !== command.id),
  );
}

// ---------------------------------------------------------------------------
// Stateful Controller (`TerrainPropPlacementController`)
// ---------------------------------------------------------------------------

export interface TerrainPropHistoryEntry {
  readonly forwardCommand: AddTerrainProp | ReplaceTerrainProp | RemoveTerrainProp;
  readonly inverseCommand: AddTerrainProp | ReplaceTerrainProp | RemoveTerrainProp;
  readonly propId: string;
  readonly summaryKo: string;
}

export interface TerrainPropActionOutcome {
  readonly ok: boolean;
  readonly prop: TerrainProp | null;
  readonly project: Project;
  readonly command: AddTerrainProp | ReplaceTerrainProp | RemoveTerrainProp | null;
  readonly publish: Publish | null;
  readonly validation: TerrainPropValidationResult;
  readonly badges: readonly TerrainPropBadgeDescriptor[];
  readonly verdict: TerrainPropVerdictStatus;
  readonly summaryKo: string;
}

export interface TerrainPropUndoRedoOutcome {
  readonly ok: boolean;
  readonly action: "undo" | "redo";
  readonly project: Project;
  readonly request: Request | null;
  readonly command: AddTerrainProp | ReplaceTerrainProp | RemoveTerrainProp | null;
  readonly verdict: TerrainPropVerdictStatus;
  readonly summaryKo: string;
}

export interface TerrainPropPlacementControllerOptions {
  readonly project: Project;
  readonly baseRevision?: number;
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly provenance?: TerrainPropProvenanceOptions;
  readonly initialVerdict?: VerdictState;
  readonly validationOptions?: TerrainPropValidationOptions;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
  readonly onVerdictInvalidated?: (status: TerrainPropVerdictStatus) => void;
}

/**
 * Stateful, transport-agnostic controller for placing, moving, resizing, rotating,
 * and removing terrain props (`ramp`, `step` obstacles/markers) in Studio (`#564`).
 *
 * Emits standard wire `Publish` (`add_terrain_prop`, `replace_terrain_prop`,
 * `remove_terrain_prop`) and `Request` (`undo`, `redo`) messages, maintains local
 * undo/redo history, enforces bounds/collision validation, attaches V5 badges, and
 * invalidates active `"valid"` verdicts on every committed change.
 */
export class TerrainPropPlacementController {
  private projectState: Project;
  private revision: number;
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly defaultProvenance?: TerrainPropProvenanceOptions;
  private readonly validationOptions?: TerrainPropValidationOptions;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;
  private readonly onVerdictInvalidated?: (status: TerrainPropVerdictStatus) => void;

  private selectedPropId: string | null = null;
  private verdictStatus: TerrainPropVerdictStatus;
  private undoStack: TerrainPropHistoryEntry[] = [];
  private redoStack: TerrainPropHistoryEntry[] = [];

  constructor(options: TerrainPropPlacementControllerOptions) {
    this.projectState = options.project;
    this.revision = Math.max(0, Math.trunc(options.baseRevision ?? 0));
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("terrain-prop");
    this.defaultProvenance = options.provenance;
    this.validationOptions = options.validationOptions;
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
    this.onVerdictInvalidated = options.onVerdictInvalidated;
    this.verdictStatus = createTerrainPropVerdictStatus(options.initialVerdict ?? "none");
  }

  get project(): Project {
    return this.projectState;
  }

  get props(): readonly TerrainProp[] {
    return this.projectState.world.terrain_props ?? [];
  }

  get selectedId(): string | null {
    return this.selectedPropId;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get verdict(): TerrainPropVerdictStatus {
    return this.verdictStatus;
  }

  get currentRevision(): number {
    return this.revision;
  }

  syncProject(project: Project, revision?: number, verdict?: VerdictState): void {
    this.projectState = project;
    if (revision !== undefined) {
      this.revision = Math.max(0, Math.trunc(revision));
    }
    if (verdict !== undefined) {
      this.verdictStatus = createTerrainPropVerdictStatus(verdict);
    }
    if (
      this.selectedPropId !== null &&
      !this.props.some((p) => p.id === this.selectedPropId)
    ) {
      this.selectedPropId = null;
    }
  }

  selectProp(id: string | null): void {
    if (id === null || this.props.some((p) => p.id === id)) {
      this.selectedPropId = id;
    }
  }

  setVerdictState(next: VerdictState): void {
    this.verdictStatus = createTerrainPropVerdictStatus(next);
  }

  /** Place a preset ramp, obstacle step, or low-profile marker step at `(x, y, yaw)`. */
  placePreset(
    category: TerrainPropCategory,
    placement: {
      readonly x: number;
      readonly y: number;
      readonly yaw?: number;
      readonly id?: string;
      readonly material?: string | null;
    },
  ): TerrainPropActionOutcome {
    const preset = TERRAIN_PROP_PRESETS.find((p) => p.category === category)!;
    const id = placement.id ?? nextUniqueTerrainPropId(category, this.props);
    if (preset.kind === "ramp") {
      return this.placeProp({
        kind: "ramp",
        id,
        x: placement.x,
        y: placement.y,
        yaw: placement.yaw ?? 0,
        length: preset.defaultLengthM,
        width: preset.defaultWidthM,
        incline: preset.defaultInclineRad ?? 0.25,
        material: placement.material ?? null,
      });
    }
    return this.placeProp({
      kind: "step",
      id,
      x: placement.x,
      y: placement.y,
      yaw: placement.yaw ?? 0,
      length: preset.defaultLengthM,
      width: preset.defaultWidthM,
      height: preset.defaultHeightM ?? 0.25,
      material: placement.material ?? null,
    });
  }

  /** Place a new ramp or step prop (`add_terrain_prop`). */
  placeProp(input: TerrainPropInput): TerrainPropActionOutcome {
    const mergedInput: TerrainPropInput = {
      ...input,
      provenance: input.provenance ?? this.defaultProvenance,
    };
    const prop = buildTerrainProp(mergedInput, this.props);
    const validation = validateTerrainProp({
      project: this.projectState,
      prop,
      mode: "add",
      options: this.validationOptions,
    });
    if (!validation.valid) {
      return {
        ok: false,
        prop: null,
        project: this.projectState,
        command: null,
        publish: null,
        validation,
        badges: [],
        verdict: this.verdictStatus,
        summaryKo: validation.primaryIssue?.message ?? "지형 소품을 놓을 수 없습니다.",
      };
    }

    const command = buildAddTerrainPropCommand(prop);
    const inverse = buildRemoveTerrainPropCommand(prop.id);
    const publish = this.emitPublish(command);
    this.projectState = applyTerrainCommandLocally(this.projectState, command);
    this.revision += 1;
    this.selectedPropId = prop.id;
    this.invalidateVerdict();

    const summaryKo = `${TERRAIN_PROP_KIND_LABELS_KO[prop.kind]} '${prop.id}' 놓음`;
    this.pushHistory({
      forwardCommand: command,
      inverseCommand: inverse,
      propId: prop.id,
      summaryKo,
    });

    return {
      ok: true,
      prop,
      project: this.projectState,
      command,
      publish,
      validation,
      badges: describeTerrainPropBadges(prop),
      verdict: this.verdictStatus,
      summaryKo,
    };
  }

  /** Move and/or rotate an existing prop (`replace_terrain_prop`). */
  moveProp(
    id: string,
    target: {
      readonly x?: number;
      readonly y?: number;
      readonly yaw?: number;
      readonly provenance?: TerrainPropProvenanceOptions;
    },
  ): TerrainPropActionOutcome {
    return this.updateProp(id, target, "이동");
  }

  /** Resize or change incline/height/material of an existing prop (`replace_terrain_prop`). */
  resizeProp(
    id: string,
    patch: Omit<TerrainPropPatch, "x" | "y" | "yaw">,
  ): TerrainPropActionOutcome {
    return this.updateProp(id, patch, "크기 변경");
  }

  /** Apply any partial edit to an existing prop (`replace_terrain_prop`). */
  updateProp(
    id: string,
    patch: TerrainPropPatch,
    verbKo = "수정",
  ): TerrainPropActionOutcome {
    const existing = this.props.find((p) => p.id === id);
    if (!existing) {
      const issue: TerrainPropValidationIssue = {
        code: "unknown_id",
        field: "id",
        conflictingId: id,
        message: `소품 '${id}'를 찾을 수 없습니다.`,
      };
      return {
        ok: false,
        prop: null,
        project: this.projectState,
        command: null,
        publish: null,
        validation: { valid: false, issues: [issue], primaryIssue: issue },
        badges: [],
        verdict: this.verdictStatus,
        summaryKo: issue.message,
      };
    }

    const updated = patchTerrainProp(existing, {
      ...patch,
      provenance: patch.provenance ?? this.defaultProvenance,
    });
    const validation = validateTerrainProp({
      project: this.projectState,
      prop: updated,
      mode: "replace",
      options: this.validationOptions,
    });
    if (!validation.valid) {
      return {
        ok: false,
        prop: null,
        project: this.projectState,
        command: null,
        publish: null,
        validation,
        badges: [],
        verdict: this.verdictStatus,
        summaryKo: validation.primaryIssue?.message ?? "지형 소품을 변경할 수 없습니다.",
      };
    }

    const command = buildReplaceTerrainPropCommand(updated);
    const inverse = buildReplaceTerrainPropCommand(existing);
    const publish = this.emitPublish(command);
    this.projectState = applyTerrainCommandLocally(this.projectState, command);
    this.revision += 1;
    this.invalidateVerdict();

    const summaryKo = `${TERRAIN_PROP_KIND_LABELS_KO[updated.kind]} '${updated.id}' ${verbKo}`;
    this.pushHistory({
      forwardCommand: command,
      inverseCommand: inverse,
      propId: updated.id,
      summaryKo,
    });

    return {
      ok: true,
      prop: updated,
      project: this.projectState,
      command,
      publish,
      validation,
      badges: describeTerrainPropBadges(updated),
      verdict: this.verdictStatus,
      summaryKo,
    };
  }

  /** Remove an existing prop (`remove_terrain_prop`). */
  removeProp(id: string): TerrainPropActionOutcome {
    const idx = this.props.findIndex((p) => p.id === id);
    if (idx < 0) {
      const issue: TerrainPropValidationIssue = {
        code: "unknown_id",
        field: "id",
        conflictingId: id,
        message: `삭제할 소품 '${id}'를 찾을 수 없습니다.`,
      };
      return {
        ok: false,
        prop: null,
        project: this.projectState,
        command: null,
        publish: null,
        validation: { valid: false, issues: [issue], primaryIssue: issue },
        badges: [],
        verdict: this.verdictStatus,
        summaryKo: issue.message,
      };
    }

    const existing = this.props[idx]!;
    const command = buildRemoveTerrainPropCommand(id);
    const inverse = buildAddTerrainPropCommand(existing, idx);
    const publish = this.emitPublish(command);
    this.projectState = applyTerrainCommandLocally(this.projectState, command);
    this.revision += 1;
    if (this.selectedPropId === id) {
      this.selectedPropId = null;
    }
    this.invalidateVerdict();

    const summaryKo = `${TERRAIN_PROP_KIND_LABELS_KO[existing.kind]} '${id}' 치움`;
    this.pushHistory({
      forwardCommand: command,
      inverseCommand: inverse,
      propId: id,
      summaryKo,
    });

    return {
      ok: true,
      prop: existing,
      project: this.projectState,
      command,
      publish,
      validation: { valid: true, issues: [], primaryIssue: null },
      badges: [],
      verdict: this.verdictStatus,
      summaryKo,
    };
  }

  /** Undo the last terrain prop mutation (`Request{ action: "undo" }`). */
  undo(): TerrainPropUndoRedoOutcome {
    const entry = this.undoStack.pop();
    if (!entry) {
      return {
        ok: false,
        action: "undo",
        project: this.projectState,
        request: null,
        command: null,
        verdict: this.verdictStatus,
        summaryKo: "되돌릴 지형 소품 작업이 없습니다.",
      };
    }
    const request = buildUndoRedoRequest({
      id: this.idGen.next("terrain-undo"),
      action: "undo",
      origin: this.origin,
    });
    this.onRequest?.(request);
    this.projectState = applyTerrainCommandLocally(this.projectState, entry.inverseCommand);
    this.revision += 1;
    this.redoStack.push(entry);
    this.invalidateVerdict();

    return {
      ok: true,
      action: "undo",
      project: this.projectState,
      request,
      command: entry.inverseCommand,
      verdict: this.verdictStatus,
      summaryKo: `되돌림: ${entry.summaryKo}`,
    };
  }

  /** Redo the last undone terrain prop mutation (`Request{ action: "redo" }`). */
  redo(): TerrainPropUndoRedoOutcome {
    const entry = this.redoStack.pop();
    if (!entry) {
      return {
        ok: false,
        action: "redo",
        project: this.projectState,
        request: null,
        command: null,
        verdict: this.verdictStatus,
        summaryKo: "다시 실행할 지형 소품 작업이 없습니다.",
      };
    }
    const request = buildUndoRedoRequest({
      id: this.idGen.next("terrain-redo"),
      action: "redo",
      origin: this.origin,
    });
    this.onRequest?.(request);
    this.projectState = applyTerrainCommandLocally(this.projectState, entry.forwardCommand);
    this.revision += 1;
    this.undoStack.push(entry);
    this.invalidateVerdict();

    return {
      ok: true,
      action: "redo",
      project: this.projectState,
      request,
      command: entry.forwardCommand,
      verdict: this.verdictStatus,
      summaryKo: `다시 실행: ${entry.summaryKo}`,
    };
  }

  private emitPublish(command: Command): Publish {
    const msg = buildPublishMessage({
      id: this.idGen.next(),
      baseRevision: this.revision,
      command,
      origin: this.origin,
    });
    this.onPublish?.(msg);
    return msg;
  }

  private pushHistory(entry: TerrainPropHistoryEntry): void {
    this.undoStack.push(entry);
    this.redoStack = [];
  }

  private invalidateVerdict(): void {
    const next = invalidateVerdictOnTerrainPropChange(this.verdictStatus.verdictState);
    const changed =
      next.verdictInvalidated && !this.verdictStatus.verdictInvalidated;
    this.verdictStatus = next;
    if (changed) {
      this.onVerdictInvalidated?.(next);
    }
  }
}

// ---------------------------------------------------------------------------
// Agent & MCP Tool Descriptors (Parity with `kinetra_engine.agent.edit_tools`)
// ---------------------------------------------------------------------------

export interface TerrainPropAgentToolDescriptor {
  readonly name: "add_terrain_prop" | "replace_terrain_prop" | "remove_terrain_prop";
  readonly commandType: "add_terrain_prop" | "replace_terrain_prop" | "remove_terrain_prop";
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export const TERRAIN_PROP_AGENT_TOOL_DESCRIPTORS: readonly TerrainPropAgentToolDescriptor[] =
  Object.freeze([
    {
      name: "add_terrain_prop",
      commandType: "add_terrain_prop",
      description:
        "Place a terrain prop (ramp triangular prism or step box) on the planet ground z = 0.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "length", "width"],
        properties: {
          kind: { type: "string", enum: ["ramp", "step"] },
          id: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,63}$" },
          x: { type: "number", default: 0 },
          y: { type: "number", default: 0 },
          heading_rad: { type: "number", default: 0 },
          length: { type: "number", exclusiveMinimum: 0 },
          width: { type: "number", exclusiveMinimum: 0 },
          incline: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: Math.PI / 2 },
          height: { type: "number", exclusiveMinimum: 0 },
          material: { type: ["string", "null"] },
          source: { type: ["string", "null"], maxLength: 400 },
        },
      },
    },
    {
      name: "replace_terrain_prop",
      commandType: "replace_terrain_prop",
      description:
        "Move, rotate, resize, or change surface material of an existing terrain prop in place.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,63}$" },
          x: { type: "number" },
          y: { type: "number" },
          heading_rad: { type: "number" },
          length: { type: "number", exclusiveMinimum: 0 },
          width: { type: "number", exclusiveMinimum: 0 },
          incline: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: Math.PI / 2 },
          height: { type: "number", exclusiveMinimum: 0 },
          material: { type: ["string", "null"] },
          clear_material: { type: "boolean", default: false },
          source: { type: ["string", "null"], maxLength: 400 },
        },
      },
    },
    {
      name: "remove_terrain_prop",
      commandType: "remove_terrain_prop",
      description: "Remove an existing terrain prop from the project world.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,63}$" },
        },
      },
    },
  ]);

/** Convert Studio terrain prop tool descriptors into OpenAI function-tool objects. */
export function buildTerrainPropOpenAiToolSpecs(): readonly {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}[] {
  return TERRAIN_PROP_AGENT_TOOL_DESCRIPTORS.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}
