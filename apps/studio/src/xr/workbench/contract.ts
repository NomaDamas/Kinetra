import type { Badge, Quaternion, Source, WorldPosition } from "@kinetra/schemas";
import type { Aabb3, Mat4, Vec3 } from "../../viewport/math.ts";
import type {
  SharedSceneNode,
  XRPoseTransform,
  XRQuaternionTuple,
  XRVector3Tuple,
} from "../contract.ts";

/**
 * XR Workbench Scale & Relocation Contract (`XR-01d`, Issue #207).
 *
 * Architectural invariants (`docs/architecture/client-adapter.md` G4, I1, D1):
 * - View-only client transform: switching between tabletop scale (`tabletop`), 1:1 real-world
 *   scale (`real-world`), or magnifying small components alters ONLY the XR stage presentation
 *   transform. It NEVER mutates `Project` SI dimensions, instance poses, masses, or physics.
 * - Right-handed +Y-up XR stage space (`local-floor`, metres): the workbench root applies
 *   uniform scale `scale`, horizontal yaw `yawRad` around `+Y` (preserving vertical horizon to
 *   prevent VR motion sickness), and stage translation `positionYUp`.
 * - Exact invertibility: grabbing or raycasting parts at any workbench scale maps cleanly back
 *   to canonical Kinetra +Z-up SI metres before issuing any Core Hub `Command`.
 */

export const WORKBENCH_SCALE_MODES = ["tabletop", "real-world"] as const;
export type WorkbenchScaleMode = (typeof WORKBENCH_SCALE_MODES)[number];

export type WorkbenchInteractionKind = "idle" | "single-hand-drag" | "two-hand-grab";

/**
 * Provenance metadata for ergonomic XR workbench defaults (DoD #7 / V5).
 * These numbers are ergonomic UI defaults rather than measured hardware constants.
 */
export interface WorkbenchDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const WORKBENCH_ERGONOMIC_DEFAULT_PROVENANCE: WorkbenchDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-01d ergonomic workbench defaults (standing desk height, arm-reach tabletop span, scale bounds)",
  }),
});

/**
 * Discrete ergonomic scale stops (XR stage metres per 1.0 SI Project metre).
 * Covers large vehicles/rockets (1:20 → 0.05x), tabletop models (1:4 → 0.25x),
 * true 1:1 real-world (1.0x), and precision micro-part magnification (up to 10.0x).
 */
export const WORKBENCH_SCALE_STOPS: readonly number[] = Object.freeze([
  0.05,
  0.1,
  0.2,
  0.25,
  0.5,
  1.0,
  2.0,
  4.0,
  5.0,
  10.0,
]);

/** View-only honesty notice displayed in XR workbench controls (Issue #207 DoD #2). */
export const WORKBENCH_VIEW_ONLY_NOTICE =
  "보기 배율만 변경 · 프로젝트 SI 치수는 그대로 유지됩니다" as const;

export interface WorkbenchConstraints {
  /** Minimum allowed uniform view scale (default `0.02`, i.e., 1:50). */
  readonly minScale: number;
  /** Maximum allowed uniform view scale (default `10.0`, i.e., 10:1 magnification). */
  readonly maxScale: number;
  /** Fallback tabletop scale when the scene has no bounds yet (default `0.25`, i.e., 1:4). */
  readonly defaultTabletopScale: number;
  /** Target rendered span [m] on the tabletop when auto-fitting a scene (default `0.80` m). */
  readonly tabletopTargetSpanM: number;
  /** Upper bound for auto-fit tabletop scale so tiny parts become grabbable without filling the room (default `5.0`). */
  readonly tabletopMaxAutoScale: number;
  /** Default tabletop surface elevation above the `local-floor` plane [m] (default `0.85` m). */
  readonly tabletopHeightM: number;
  /** Default horizontal distance in front of the viewer for tabletop recentering [m] (default `0.75` m). */
  readonly tabletopDistanceM: number;
  /** Minimum horizontal standoff distance in front of the viewer in 1:1 real-world mode [m] (default `1.20` m). */
  readonly realWorldMinDistanceM: number;
  /** Additional horizontal clearance beyond the assembly radius in 1:1 mode [m] (default `0.60` m). */
  readonly realWorldClearanceM: number;
  /** Minimum stage Y elevation allowed while dragging the workbench [m] (default `0.0` m, floor plane). */
  readonly minStageY: number;
  /** Maximum stage Y elevation allowed while dragging the workbench [m] (default `3.0` m). */
  readonly maxStageY: number;
  /** Maximum horizontal reach radius from the XR origin when dragging [m] (default `12.0` m). */
  readonly maxStageRadiusM: number;
  /** Minimum two-hand separation [m] before pinch-scale updates engage (default `0.05` m). */
  readonly minTwoHandSpanM: number;
}

export const DEFAULT_WORKBENCH_CONSTRAINTS: WorkbenchConstraints = Object.freeze({
  minScale: 0.02,
  maxScale: 10.0,
  defaultTabletopScale: 0.25,
  tabletopTargetSpanM: 0.8,
  tabletopMaxAutoScale: 5.0,
  tabletopHeightM: 0.85,
  tabletopDistanceM: 0.75,
  realWorldMinDistanceM: 1.2,
  realWorldClearanceM: 0.6,
  minStageY: 0.0,
  maxStageY: 3.0,
  maxStageRadiusM: 12.0,
  minTwoHandSpanM: 0.05,
});

/**
 * Uniform similarity transform mapping Project-Y-up space into XR Stage-Y-up (`local-floor`) space:
 *   `p_stage = positionYUp + rotateY(yawRad, scale * p_projectYUp)`
 *   `q_stage = quatFromYawYUp(yawRad) * q_projectYUp`
 */
export interface WorkbenchTransform {
  /** XR stage position (`+Y` up, metres) of the Project origin `(0, 0, 0)`. */
  readonly positionYUp: XRVector3Tuple;
  /** Horizontal yaw angle [rad] around the XR `+Y` up axis. */
  readonly yawRad: number;
  /** Uniform scale factor (`XR stage metres / Project SI metre`). Always strictly positive. */
  readonly scale: number;
}

/**
 * Snapshot of an active workbench relocation / manipulation gesture.
 * Allows deterministic updates and clean rollback on cancellation.
 */
export interface WorkbenchInteractionState {
  readonly kind: WorkbenchInteractionKind;
  readonly startTransform: WorkbenchTransform | null;
  readonly primaryStartPoseYUp: XRPoseTransform | null;
  readonly secondaryStartPoseYUp: XRPoseTransform | null;
  readonly followHandYaw: boolean;
}

export interface WorkbenchStageNode {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly materialId: string | null;
  readonly bodyId: string | null;
  readonly poseSource: SharedSceneNode["poseSource"];
  /** Unmodified canonical Project / Core pose in Kinetra +Z-up SI metres. */
  readonly kinetraPosition: WorldPosition;
  readonly kinetraOrientation: Quaternion;
  /** View-transformed pose in XR stage +Y-up room metres. */
  readonly stagePositionYUp: XRVector3Tuple;
  readonly stageOrientationYUp: XRQuaternionTuple;
  /** Uniform render scale applied to the node mesh in XR stage space. */
  readonly stageScale: number;
}

export interface WorkbenchStageScene {
  readonly projectId: string | null;
  readonly revision: number | null;
  readonly mode: WorkbenchScaleMode;
  readonly transform: WorkbenchTransform;
  /** Column-major 4x4 TRS matrix (`T * R_y * S`) ready for WebGL / Three.js root group. */
  readonly rootMatrixYUp: Mat4;
  readonly rootOrientationYUp: XRQuaternionTuple;
  /** Scene bounding box in canonical Kinetra +Z-up SI metres (never scaled). */
  readonly projectBoundsZUp: Aabb3 | null;
  /** Scene bounding box projected into XR stage +Y-up metres. */
  readonly stageBoundsYUp: Aabb3 | null;
  readonly nodes: readonly WorkbenchStageNode[];
  readonly nodeById: Readonly<Record<string, WorkbenchStageNode>>;
  /** Explicit invariant: Project SI coordinates & physics are never mutated by workbench scaling. */
  readonly projectDimensionsMutated: false;
  readonly physicsDuplicated: false;
}

export interface WorkbenchState {
  readonly mode: WorkbenchScaleMode;
  readonly transform: WorkbenchTransform;
  /** Column-major 4x4 TRS matrix (`T * R_y * S`) for the workbench root in XR stage space. */
  readonly rootMatrixYUp: Mat4;
  readonly rootOrientationYUp: XRQuaternionTuple;
  /** Last tabletop transform remembered so toggling `tabletop ↔ real-world` restores user placement. */
  readonly savedTabletopTransform: WorkbenchTransform;
  /** Last known canonical Project +Z-up scene bounds (used for ergonomic tabletop fit & recentering). */
  readonly lastKnownBoundsZUp: Aabb3 | null;
  readonly interaction: WorkbenchInteractionState;
  readonly scaleLabel: string;
  readonly isRealWorldScale: boolean;
  readonly viewOnlyNotice: typeof WORKBENCH_VIEW_ONLY_NOTICE;
  readonly revision: number;
}

export interface WorkbenchRayYUp {
  readonly origin: XRVector3Tuple;
  readonly direction: XRVector3Tuple;
}

export interface WorkbenchRayZUp {
  readonly origin: Vec3;
  readonly direction: Vec3;
}
