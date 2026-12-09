import type {
  Badge,
  Command,
  Project,
  Publish,
  Source,
} from "@kinetra/schemas";
import type { CommandIdGenerator } from "../../gizmo/commands.ts";
import type {
  AssetProvenanceRecord,
  FilterableBadge,
  PartCategory,
  PartLibraryEntry,
  PartMaterialOption,
  PartValueRow,
} from "../../library/catalog.ts";
import type {
  InsertAssemblyResult,
  SavedAssemblies,
  SavedAssembly,
} from "../../library/saved-assemblies.ts";
import type { SnapCommitResult, SnapJointOptions } from "../../snap/commands.ts";
import type { SnapMatchConfig, SnapRejection } from "../../snap/rules.ts";
import type { SnapPreviewState } from "../../snap/session.ts";
import type { XRPoseTransform, XRVector3Tuple } from "../contract.ts";
import type {
  XRGrabHand,
  XRGrabInputKind,
  XRGrabPoseKinetra,
} from "../grab/contract.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";

/**
 * WebXR Spatial Library Palette Contract (`XR-03a`, Issue #214).
 *
 * Design & honesty invariants (`design/briefs/sc-11.md`, `docs/architecture/client-adapter.md`):
 * - Spatial UI library provenance (DoD #2, V5): `XRLibraryPalette` renders pure Kinetra React/DOM
 *   spatial panel primitives styled exclusively with `@kinetra/ui` tokens and `ValueBadge`
 *   (zero external spatial UI runtime dependency; provenance recorded in `XR_PALETTE_UI_PROVENANCE`).
 * - SC-11 compliance (DoD #3):
 *   - Wrist or floating spatial panel (`anchorMode: "wrist" | "spatial"`), NEVER head-locked
 *     (`headLocked: false`, SC-11 §6).
 *   - Collapsed wrist strip shows `펼치기`, `마이크`, `실행하기` (3 controls, SC-11 S2).
 *   - Expanded palette shows source segmented tabs (`기본 부품` | `내 것`), collapse button,
 *     category filter chips, spatial part grid, expanded spec + V5 `ValueBadge` provenance card,
 *     and grab-to-place interaction (SC-11 S1, S3, S4, §2.1 XR sizes >= 48x48 px).
 *   - Zero `primary` buttons inside the part grid / spec detail / provenance popover; at most one
 *     optional `실행하기` primary button on the wrist palette shell (SC-11 §0 #3).
 * - V2 / V5 / C1 / D1 / I4:
 *   - Every built-in part and material comes verbatim from `src/library/catalog.ts` (zero
 *     fabricated specs, gravity literals, or density literals).
 *   - Every displayed number carries `value · unit · ValueBadge` (`인용`, `기본값`, `사용자 선언`,
 *     `시뮬`, `추정`) and clickable provenance inspection.
 *   - Grabbing a part off the palette creates a local ghost preview (zero commands emitted during
 *     motion, zero direct `Project` mutation). Releasing emits ONE atomic Core Hub `Publish`
 *     (`origin: "xr"`) placing the part (plus `add_part_def` / `add_material_def` / `add_joint`
 *     when missing or snapped) or inserting a saved assembly ("내 것").
 *   - Releasing back over the palette surface or cancelling rolls back cleanly with zero commands.
 */

export const XR_PALETTE_TABS = ["builtin", "saved"] as const;
export type XRPaletteTab = (typeof XR_PALETTE_TABS)[number];

export const XR_PALETTE_ANCHOR_MODES = ["wrist", "spatial"] as const;
export type XRPaletteAnchorMode = (typeof XR_PALETTE_ANCHOR_MODES)[number];

export const XR_PALETTE_LOAD_STATES = ["ready", "loading", "error"] as const;
export type XRPaletteLoadState = (typeof XR_PALETTE_LOAD_STATES)[number];

export type XRPaletteCancelReason =
  | "user_cancel"
  | "returned_to_palette"
  | "tracking_lost"
  | "session_ended"
  | "drop_rejected"
  | "invalid_pose"
  | "definition_conflict";

export type XRPalettePlaceStatus =
  | "idle"
  | "committed"
  | "cancelled"
  | "rejected";

/**
 * Provenance metadata for the spatial UI implementation itself (Issue #214 DoD #2, V5).
 * Records that `XRLibraryPalette` uses first-party Kinetra React/SVG spatial panels backed by
 * `@kinetra/ui` tokens rather than an unrecorded third-party spatial UI kit.
 */
export interface XRPaletteUiProvenance {
  readonly libraryName: string;
  readonly license: string;
  readonly sourceRef: string;
  readonly externalSpatialUiDependencies: readonly string[];
  readonly designSpecRef: string;
}

export const XR_PALETTE_UI_PROVENANCE: XRPaletteUiProvenance = Object.freeze({
  libraryName: "Kinetra Native XR Spatial Panel (@kinetra/studio + @kinetra/ui)",
  license: "MIT",
  sourceRef: "apps/studio/src/xr/palette/ (design tokens: packages/ui/tokens/tokens.css)",
  externalSpatialUiDependencies: Object.freeze([]),
  designSpecRef: "design/briefs/sc-11.md (S1, S2, S3, S4, S16; section 2.1 XR size scale)",
});

/**
 * Provenance metadata for ergonomic XR spatial palette defaults (DoD #7 / V5).
 * These numbers are ergonomic XR UI layout & interaction defaults, not physical constants.
 */
export interface XRPaletteDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_PALETTE_DEFAULT_PROVENANCE: XRPaletteDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-03a / SC-11 ergonomic spatial palette layout & grab-to-place defaults (panel size, wrist offset, hit-target floor 48px, drop clearance)",
  }),
});

/**
 * SC-11 section 2.1 XR size scale metadata (2D mockup px & spatial metre conversion).
 * Exposed so both runtime layout math and SC-11 conformance tests can verify minimums.
 */
export interface XRPaletteSpatialMetrics {
  /** Minimum interactive hit target width/height [px] per SC-11 §2.1 (48 px). */
  readonly minHitTargetPx: number;
  /** Recommended interactive hit target width/height [px] per SC-11 §2.1 (56 px). */
  readonly recommendedHitTargetPx: number;
  /** Minimum spacing between adjacent interactive elements [px] per SC-11 §2.1 (8 px). */
  readonly minControlGapPx: number;
  /** Expanded wrist/spatial palette panel width [px] per SC-11 §2.1 (360 px). */
  readonly panelWidthPx: number;
  /** ValueBadge visual pill height [px] per SC-11 §2.1 (32 px, with 48 px hit area). */
  readonly valueBadgeHeightPx: number;
  /** ValueBadge interactive hit area height [px] per SC-11 §2.1 (48 px). */
  readonly valueBadgeHitHeightPx: number;
  /** Body/label font size [px] per SC-11 §2.1 (18 px). */
  readonly bodyFontPx: number;
  /** Caption font size [px] per SC-11 §2.1 (16 px). */
  readonly captionFontPx: number;
  /** Monospace numeric font size [px] per SC-11 §2.1 (20 px). */
  readonly monoFontPx: number;
  /** Spatial panel physical width in XR stage space [m] (default 0.36 m at 1 mm/px). */
  readonly panelWidthStageM: number;
  /** Spatial panel physical height in XR stage space [m] (default 0.44 m). */
  readonly panelHeightStageM: number;
  /** Spatial grid column count in the palette (default 2 columns for large XR hit targets). */
  readonly gridColumns: number;
  /** Physical width of one grid tile in XR stage space [m] (default 0.155 m). */
  readonly tileWidthStageM: number;
  /** Physical height of one grid tile in XR stage space [m] (default 0.088 m). */
  readonly tileHeightStageM: number;
  /** Gap between adjacent grid tiles in XR stage space [m] (default 0.012 m). */
  readonly tileGapStageM: number;
  /** Distance from wrist anchor along palm normal [m] (default 0.06 m). */
  readonly wristOffsetNormalM: number;
  /** Distance in front of viewer when floating in spatial mode [m] (default 0.65 m). */
  readonly spatialStandOffM: number;
  /** Lateral offset (left/right) from viewer centerline when floating [m] (default 0.28 m). */
  readonly spatialLateralOffsetM: number;
  /** Vertical offset below viewer eye height when floating [m] (default -0.18 m). */
  readonly spatialVerticalOffsetM: number;
  /** Minimum distance a grabbed part must move away from the palette surface [m] to commit (default 0.08 m). */
  readonly paletteReturnZoneRadiusM: number;
}

export const SC11_XR_PALETTE_METRICS: XRPaletteSpatialMetrics = Object.freeze({
  minHitTargetPx: 48,
  recommendedHitTargetPx: 56,
  minControlGapPx: 8,
  panelWidthPx: 360,
  valueBadgeHeightPx: 32,
  valueBadgeHitHeightPx: 48,
  bodyFontPx: 18,
  captionFontPx: 16,
  monoFontPx: 20,
  panelWidthStageM: 0.36,
  panelHeightStageM: 0.44,
  gridColumns: 2,
  tileWidthStageM: 0.155,
  tileHeightStageM: 0.088,
  tileGapStageM: 0.012,
  wristOffsetNormalM: 0.06,
  spatialStandOffM: 0.65,
  spatialLateralOffsetM: 0.28,
  spatialVerticalOffsetM: -0.18,
  paletteReturnZoneRadiusM: 0.08,
});

/**
 * Forbidden phrases from `design/briefs/sc-11.md` §4 & `design-system.md` §9.
 * Checked in automated honesty tests.
 */
export const FORBIDDEN_XR_PALETTE_PHRASES: readonly string[] = Object.freeze([
  "현실과 동일",
  "실제와 똑같이",
  "실제처럼",
  "실감",
  "검증됨",
  "보장",
  "정확한 질량",
]);

export interface XRPaletteConfig {
  /** Dominant hand hosting the wrist palette (default `"left"` so right hand picks parts). */
  readonly wristHand: XRGrabHand;
  /** Initial anchor mode: `"wrist"` (attached to wrist) or `"spatial"` (world-anchored floating panel). */
  readonly anchorMode: XRPaletteAnchorMode;
  /** Whether the palette starts expanded (`true` matches SC-11 S1) or collapsed (`false` matches S2). */
  readonly initialExpanded: boolean;
  /** Minimum palm-to-viewer alignment cosine required for auto wrist-reveal (default `0.55`). */
  readonly wristVisibilityCosThreshold: number;
  /** Keep the wrist palette visible even when the wrist is rotated away (default `true` so UI stays reachable). */
  readonly pinnedOpen: boolean;
  /** Evaluate snap alignment against existing scene parts during palette grab-to-place (default `true`). */
  readonly enableSnapOnRelease: boolean;
  /** Seat released free-space parts onto `groundZM` when near the ground plane (default `true`). */
  readonly seatNearGroundPlane: boolean;
  /** Maximum height above `groundZM` in Kinetra SI metres within which free drops seat flush on ground (default `0.15` m). */
  readonly groundSnapClearanceM: number;
  /** Ground plane elevation in canonical Kinetra +Z-up SI metres (default `0`). */
  readonly groundZM: number;
  /** Optional overrides forwarded to snap matching when `enableSnapOnRelease` is true. */
  readonly snapConfig?: Partial<SnapMatchConfig>;
  /** Optional joint options forwarded when committing a snapped part placement. */
  readonly snapJointOptions?: SnapJointOptions;
  /** Spatial layout metrics (SC-11 §2.1 defaults). */
  readonly metrics: XRPaletteSpatialMetrics;
}

export const DEFAULT_XR_PALETTE_CONFIG: XRPaletteConfig = Object.freeze({
  wristHand: "left",
  anchorMode: "wrist",
  initialExpanded: true,
  wristVisibilityCosThreshold: 0.55,
  pinnedOpen: true,
  enableSnapOnRelease: true,
  seatNearGroundPlane: true,
  groundSnapClearanceM: 0.15,
  groundZM: 0,
  metrics: SC11_XR_PALETTE_METRICS,
});

/**
 * Spatial cell descriptor for one item rendered in the 3D/spatial palette grid.
 * Local coordinates are in panel-space metres (`+X` right, `+Y` up, `+Z` out of panel toward user).
 */
export interface XRPaletteGridSlot {
  readonly itemKind: "part" | "saved-assembly";
  readonly id: string;
  readonly row: number;
  readonly column: number;
  /** Center position of the tile in panel-local +Y-up metres. */
  readonly localCenterM: XRVector3Tuple;
  /** Center position projected into XR stage +Y-up metres when panel pose is known. */
  readonly stageCenterYUp: XRVector3Tuple | null;
  readonly widthStageM: number;
  readonly heightStageM: number;
}

export interface XRPaletteErrorInfo {
  readonly message: string;
  readonly reason: string;
  readonly code: string;
}

export interface XRPaletteProvenanceInspection {
  readonly partId: string;
  readonly partName: string;
  readonly label: string;
  readonly formattedValue: string;
  readonly displayUnit: string;
  readonly badge: Badge;
  readonly source: Source;
  readonly assetProvenance: AssetProvenanceRecord;
}

export interface XRPaletteProjectContext {
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
}

/**
 * Active grab-to-place ghost session while the user holds a part or saved assembly pulled off
 * the XR library palette (zero commands emitted until release; rule I4).
 */
export interface XRPaletteGrabSession {
  readonly itemKind: "part" | "saved-assembly";
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly partEntry: PartLibraryEntry | null;
  readonly savedAssembly: SavedAssembly | null;
  /** Selected material ID for parts where `usesMaterial === true`; null for self-mass parts or saved assemblies. */
  readonly materialId: string | null;
  /** Selected material option resolved from catalog, if applicable. */
  readonly materialOption: PartMaterialOption | null;
  /** Deterministic pre-allocated instance ID shown in the ghost preview (for single parts). */
  readonly previewInstanceId: string;
  /** Current ghost pose in canonical Kinetra +Z-up SI metres. */
  readonly currentPoseKinetra: XRGrabPoseKinetra;
  /** Current ghost pose in XR stage +Y-up room metres (workbench-scale aware). */
  readonly currentPoseStageYUp: XRPoseTransform;
  /** Whether the held ghost is currently still inside the palette cancel/return zone. */
  readonly insidePaletteReturnZone: boolean;
  /** Whether releasing right now would seat flush on the workbench ground plane. */
  readonly seatedOnGround: boolean;
  /** Latest snap preview against existing scene parts (null for saved assemblies or when disabled). */
  readonly snapPreview: SnapPreviewState | null;
  readonly startedAtMs: number;
  readonly lastUpdatedAtMs: number;
}

export interface XRPalettePlaceOutcome {
  readonly status: XRPalettePlaceStatus;
  readonly itemKind: "part" | "saved-assembly" | null;
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind | null;
  readonly itemId: string | null;
  readonly itemName: string | null;
  readonly placedInstanceIds: readonly string[];
  readonly snapped: boolean;
  readonly seatedOnGround: boolean;
  readonly finalPoseKinetra: XRGrabPoseKinetra | null;
  readonly finalPoseStageYUp: XRPoseTransform | null;
  readonly command: Command | null;
  readonly publish: Publish | null;
  readonly snapCommit: SnapCommitResult | null;
  readonly savedInsertResult: InsertAssemblyResult | null;
  readonly snapRejection: SnapRejection | null;
  readonly cancelReason: XRPaletteCancelReason | null;
  readonly message: string;
}

export interface XRPaletteState {
  readonly activeTab: XRPaletteTab;
  readonly expanded: boolean;
  readonly anchorMode: XRPaletteAnchorMode;
  readonly wristHand: XRGrabHand;
  /** Explicit SC-11 §6 invariant: the palette is NEVER head-locked. */
  readonly headLocked: false;
  readonly visible: boolean;
  readonly pinnedOpen: boolean;
  readonly palmAlignmentCos: number | null;
  /** Resolved spatial panel pose in XR stage +Y-up metres (null until a wrist or viewer pose is supplied). */
  readonly panelPoseStageYUp: XRPoseTransform | null;
  /** Active category filter (`null` means "전체" / all categories). */
  readonly selectedCategory: PartCategory | null;
  /** Active value-badge filters (empty means all badges). */
  readonly selectedBadges: readonly FilterableBadge[];
  /** Optional quick text filter (voice/desktop search bridge). */
  readonly query: string;
  /** Currently hovered or focused part/assembly ID (SC-11 S3 expanded detail). */
  readonly focusedItemId: string | null;
  /** Per-part material selection overrides (only for parts where `usesMaterial === true`). */
  readonly materialOverrides: Readonly<Record<string, string>>;
  /** Filtered & source-first sorted built-in part entries (`인용 → 기본값 → 사용자 선언 → 시뮬 → 추정`). */
  readonly visibleParts: readonly PartLibraryEntry[];
  /** Total built-in parts before category/badge filtering. */
  readonly totalPartCount: number;
  /** Saved user assemblies ("내 것", L-01b). */
  readonly savedAssemblies: readonly SavedAssembly[];
  /** Spatial grid slot positions in panel-local & XR stage space for the active tab. */
  readonly gridSlots: readonly XRPaletteGridSlot[];
  /** Currently open V5 provenance inspection popover (null when closed). */
  readonly activeProvenance: XRPaletteProvenanceInspection | null;
  /** Active grab-to-place ghost session per hand (zero commands during motion). */
  readonly activeGrabByHand: Readonly<Record<XRGrabHand, XRPaletteGrabSession | null>>;
  /** Loading / error state for SC-11 S4 coverage. */
  readonly loadState: XRPaletteLoadState;
  readonly loadError: XRPaletteErrorInfo | null;
  /** Latest placement commit or cancellation outcome. */
  readonly lastOutcome: XRPalettePlaceOutcome | null;
  readonly placementCount: number;
  readonly cancelCount: number;
  readonly revision: number;
}

export interface XRPaletteControllerOptions {
  readonly config?: Partial<XRPaletteConfig>;
  readonly parts?: readonly PartLibraryEntry[];
  readonly materials?: readonly PartMaterialOption[];
  readonly savedAssemblies?: SavedAssemblies | readonly SavedAssembly[] | null;
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly workbench?: XRWorkbenchController | null;
  readonly getWorkbenchTransform?: () => WorkbenchTransform;
  readonly getProjectContext?: () => XRPaletteProjectContext;
  readonly idGenerator?: CommandIdGenerator;
  readonly onPublish?: (message: Publish) => void;
  readonly onStateChange?: (state: XRPaletteState) => void;
  readonly onPlacement?: (outcome: XRPalettePlaceOutcome) => void;
  readonly onInspectProvenance?: (inspection: XRPaletteProvenanceInspection | null) => void;
  readonly onRetryLoad?: () => void;
}

export interface XRPaletteDetailSpec {
  readonly row: PartValueRow;
  readonly entry: PartLibraryEntry;
}
