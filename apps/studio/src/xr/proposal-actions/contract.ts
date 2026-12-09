import type {
  Badge,
  Command,
  Publish,
  Request,
  Source,
} from "@kinetra/schemas";
import type { CommandIdGenerator } from "../../gizmo/commands.ts";
import type {
  AgentProposal,
  GhostChangeKind,
  GhostInstanceDiff,
  NumericDeltaRow,
  OutOfCatalogFinding,
  ProposalGhostDiff,
} from "../../proposal/index.ts";
import type {
  ProposalAcceptPlan,
  ProposalActionGate,
  ProposalActionState,
  ProposalChangeItem,
} from "../../proposal-actions/index.ts";
import type { PickableInstance, Vec3 } from "../../viewport/index.ts";
import type { XRPoseTransform, XRVector3Tuple } from "../contract.ts";
import type { XRGrabHand, XRGrabInputKind } from "../grab/contract.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";

/**
 * WebXR Spatial Proposal Action Card Contract (`XR-03c`, Issue #216).
 *
 * Bridges the desktop proposal ghost preview (`G-03b`) and accept/partial/reject/undo engine
 * (`G-03c`) into WebXR spatial UI per approved screen brief `design/briefs/sc-11.md` (S11, S12,
 * S13, S16; §0, §2.1, §4, §6).
 *
 * Design & honesty invariants:
 * - Zero auto-accept (`autoApplyAllowed: false`): proposals start pending with `emittedPublish === null`
 *   and never mutate `baseProject` or `previewProject` (D1, D7).
 * - Spatial ghost preview: computes workbench-scale-aware `+Y-up` stage poses for every added,
 *   moved, modified, and removed instance, plus the 3D CoM shift vector. Toggling preview changes
 *   local visibility only and emits zero Core Hub wire messages.
 * - Confirmation gates: removals (selected items that delete instances) and out-of-catalog findings
 *   (`G-04`, e.g. `카탈로그 밖 · 사용자 선언`) MUST be explicitly confirmed before emitting `Publish`.
 * - Atomic `origin: "xr"` publish: accepting (all or partial) emits ONE atomic `CommandBatch`
 *   (or single `EditCommand` when `forceBatch: false`) `Publish` with `origin: "xr"`. Single-step
 *   undo emits `Request(action: "undo", origin: "xr")`.
 * - Reject: transitions cleanly to `"rejected"`, hides ghost preview, emits ZERO wire messages,
 *   and leaves the project untouched.
 * - SC-11 compliance:
 *   - World-anchored spatial panel (`headLocked: false`, §6), width 560 px (§2.1).
 *   - Minimum 48x48 px hit targets (56 px recommended), >= 8 px gap (§2.1).
 *   - ZERO `primary` buttons inside the proposal card (`primaryButtonCount === 0`; §0 #3).
 *   - Press-and-release ("뗄 때 확정") spatial button activation for both hand-pinch and
 *     controller-trigger inputs; hovering alone never triggers an action (§2, S16).
 *   - Agent explanations always carry `PROPOSAL_EXPLANATION_LABEL` (`is_verdict: false`, V1).
 */

export const XR_PROPOSAL_ANCHOR_MODES = ["spatial", "proposal-anchored", "hand-anchored"] as const;
export type XRProposalAnchorMode = (typeof XR_PROPOSAL_ANCHOR_MODES)[number];

export const XR_PROPOSAL_INTERACTION_ACTIONS = [
  "toggle_ghost",
  "accept_all",
  "open_partial",
  "accept_partial",
  "cancel_partial",
  "reject",
  "undo",
  "reopen",
  "toggle_commands",
  "confirm_removals",
  "confirm_all_ooc",
] as const;
export type XRProposalInteractionAction = (typeof XR_PROPOSAL_INTERACTION_ACTIONS)[number];

/**
 * Spatial UI provenance metadata (`V5`, matches `XR_PALETTE_UI_PROVENANCE` in `XR-03a`).
 * Uses first-party Kinetra React/CSS spatial panels backed exclusively by `@kinetra/ui` tokens.
 */
export interface XRProposalUiProvenance {
  readonly libraryName: string;
  readonly license: string;
  readonly sourceRef: string;
  readonly externalSpatialUiDependencies: readonly string[];
  readonly designSpecRef: string;
}

export const XR_PROPOSAL_UI_PROVENANCE: XRProposalUiProvenance = Object.freeze({
  libraryName: "Kinetra Native XR Spatial Panel (@kinetra/studio + @kinetra/ui)",
  license: "MIT",
  sourceRef: "apps/studio/src/xr/proposal-actions/ (design tokens: packages/ui/tokens/tokens.css)",
  externalSpatialUiDependencies: Object.freeze([]),
  designSpecRef: "design/briefs/sc-11.md (S11, S12, S13, S16; section 2.1 XR size scale)",
});

/**
 * Provenance metadata for ergonomic XR spatial proposal card defaults (`V5` / DoD #7).
 * Ergonomic UI layout defaults only — never physical constants.
 */
export interface XRProposalDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_PROPOSAL_DEFAULT_PROVENANCE: XRProposalDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-03c / SC-11 ergonomic spatial proposal card layout & hand/controller hit-target defaults (panel width 560px, hit-target floor 48px, release-to-confirm)",
  }),
});

/**
 * SC-11 §2.1 size scale for the Agent / Proposal spatial panel (width 560 px).
 */
export interface XRProposalSpatialMetrics {
  /** Agent / Proposal spatial panel width [px] per SC-11 §2.1 (560 px). */
  readonly panelWidthPx: number;
  /** Minimum interactive hit target width/height [px] per SC-11 §2.1 (48 px). */
  readonly minHitTargetPx: number;
  /** Recommended interactive hit target width/height [px] per SC-11 §2.1 (56 px). */
  readonly recommendedHitTargetPx: number;
  /** Minimum gap between adjacent interactive controls [px] per SC-11 §2.1 (8 px). */
  readonly minControlGapPx: number;
  /** ValueBadge visual pill height [px] per SC-11 §2.1 (32 px). */
  readonly valueBadgeHeightPx: number;
  /** ValueBadge interactive hit height [px] per SC-11 §2.1 (48 px). */
  readonly valueBadgeHitHeightPx: number;
  /** Body / label font size [px] per SC-11 §2.1 (18 px). */
  readonly bodyFontPx: number;
  /** Caption font size [px] per SC-11 §2.1 (16 px). */
  readonly captionFontPx: number;
  /** Monospace numeric font size [px] per SC-11 §2.1 (20 px). */
  readonly monoFontPx: number;
  /** Card title font size [px] per SC-11 §2.1 (24 px). */
  readonly titleFontPx: number;
  /** Physical width of the proposal panel in XR stage space [m] (0.56 m at 1 mm/px). */
  readonly panelWidthStageM: number;
  /** Physical height of the proposal panel in XR stage space [m] (0.48 m). */
  readonly panelHeightStageM: number;
  /** Stand-off distance in front of viewer when floating in spatial mode [m] (0.85 m). */
  readonly spatialStandOffM: number;
  /** Lateral offset to viewer's right so the card does not cover the left wrist palette [m] (0.34 m). */
  readonly spatialLateralOffsetM: number;
  /** Vertical offset relative to viewer eye height [m] (-0.10 m). */
  readonly spatialVerticalOffsetM: number;
  /** Vertical clearance above the proposal ghost bounds when anchored to the proposal [m] (0.28 m). */
  readonly proposalAnchorClearanceM: number;
  /** Physical button height on the 3D spatial action bar [m] (0.056 m = 56 mm). */
  readonly buttonHeightStageM: number;
  /** Physical button width on the 3D spatial action bar [m] (0.125 m = 125 mm). */
  readonly buttonWidthStageM: number;
  /** Physical gap between adjacent spatial buttons [m] (0.012 m = 12 mm). */
  readonly buttonGapStageM: number;
  /** Direct fingertip touch radius for spatial button hit-testing [m] (0.045 m). */
  readonly directTouchRadiusStageM: number;
  /** Maximum controller/hand target-ray distance for spatial button hit-testing [m] (4.0 m). */
  readonly maxRayDistanceStageM: number;
}

export const SC11_XR_PROPOSAL_METRICS: XRProposalSpatialMetrics = Object.freeze({
  panelWidthPx: 560,
  minHitTargetPx: 48,
  recommendedHitTargetPx: 56,
  minControlGapPx: 8,
  valueBadgeHeightPx: 32,
  valueBadgeHitHeightPx: 48,
  bodyFontPx: 18,
  captionFontPx: 16,
  monoFontPx: 20,
  titleFontPx: 24,
  panelWidthStageM: 0.56,
  panelHeightStageM: 0.48,
  spatialStandOffM: 0.85,
  spatialLateralOffsetM: 0.34,
  spatialVerticalOffsetM: -0.1,
  proposalAnchorClearanceM: 0.28,
  buttonHeightStageM: 0.056,
  buttonWidthStageM: 0.125,
  buttonGapStageM: 0.012,
  directTouchRadiusStageM: 0.045,
  maxRayDistanceStageM: 4.0,
});

/**
 * Forbidden phrases from `design/briefs/sc-11.md` §4 & `design/briefs/design-system.md` §9.
 * Checked in automated honesty tests alongside `FORBIDDEN_PROPOSAL_VERDICT_TERMS`.
 */
export const FORBIDDEN_XR_PROPOSAL_PHRASES: readonly string[] = Object.freeze([
  "현실과 동일",
  "실제와 똑같이",
  "실제처럼",
  "실감",
  "검증됨",
  "보장",
  "판정 통과",
  "자동 수락",
]);

/**
 * Optional validator retry / budget / error banner attached to a proposal card (SC-11 S13).
 */
export type XRProposalExceptionBanner =
  | {
      readonly kind: "validator_retry";
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly reason: string;
    }
  | {
      readonly kind: "validator_failed";
      readonly code: string;
      readonly reason: string;
    }
  | {
      readonly kind: "budget_exceeded";
      readonly message: string;
      readonly detail?: string;
    };

export interface XRProposalActionConfig {
  /** Structurally forbidden by G-03a/G-03b/G-03c/I6: proposals NEVER auto-apply. */
  readonly autoApplyAllowed: false;
  /** Default anchor mode for the floating spatial card (never head-locked). */
  readonly anchorMode: XRProposalAnchorMode;
  /** Whether the 3D spatial ghost preview starts visible when a proposal arrives (default `true`). */
  readonly initialGhostVisible: boolean;
  /** Wrap accepted commands into an atomic `CommandBatch` (default `true`). */
  readonly forceBatch: boolean;
  /** Spatial layout & hit-target metrics (SC-11 §2.1 defaults). */
  readonly metrics: XRProposalSpatialMetrics;
}

export const DEFAULT_XR_PROPOSAL_ACTION_CONFIG: XRProposalActionConfig = Object.freeze({
  autoApplyAllowed: false,
  anchorMode: "spatial",
  initialGhostVisible: true,
  forceBatch: true,
  metrics: SC11_XR_PROPOSAL_METRICS,
});

/**
 * One changed instance projected into XR stage `+Y-up` room coordinates for spatial ghost rendering.
 * Carries BOTH canonical Kinetra `+Z-up` poses and workbench-scaled XR stage `+Y-up` poses so
 * the 3D renderer draws translucent ghosts directly in the user's room without touching `Project`.
 */
export interface XRSpatialGhostNode {
  readonly id: string;
  readonly kind: GhostChangeKind;
  readonly partId: string;
  readonly partName: string;
  readonly beforePickable: PickableInstance | null;
  readonly afterPickable: PickableInstance | null;
  readonly beforeStagePoseYUp: XRPoseTransform | null;
  readonly afterStagePoseYUp: XRPoseTransform | null;
  /** Stage scale from `WorkbenchTransform.scale` so ghost geometry matches the workbench. */
  readonly stageScale: number;
  readonly translationDeltaM: number;
  readonly rotationDeltaRad: number;
  readonly highlighted: boolean;
  /** Whether this instance belongs to the currently selected subset in partial-accept mode. */
  readonly includedInSelection: boolean;
  readonly outOfCatalog: readonly OutOfCatalogFinding[];
  readonly diff: GhostInstanceDiff;
}

/**
 * 3D Center-of-Mass shift projected into XR stage `+Y-up` coordinates for spatial ghost overlay.
 */
export interface XRSpatialComShift {
  readonly beforeKinetraM: Vec3;
  readonly afterKinetraM: Vec3;
  readonly beforeStageYUp: XRVector3Tuple;
  readonly afterStageYUp: XRVector3Tuple;
  readonly shiftDistanceM: number;
}

/**
 * Complete workbench-scale-aware spatial ghost scene for the active proposal.
 * Pure read-only projection — `projectMutated` is structurally `false` (D1, D7).
 */
export interface XRSpatialGhostScene {
  readonly proposalId: string;
  readonly visible: boolean;
  readonly nodes: readonly XRSpatialGhostNode[];
  readonly addedCount: number;
  readonly movedCount: number;
  readonly modifiedCount: number;
  readonly removedCount: number;
  readonly comShift: XRSpatialComShift | null;
  readonly stageCenterYUp: XRVector3Tuple | null;
  readonly workbenchScale: number;
  readonly honestyNote: string;
  readonly projectMutated: false;
}

/**
 * Spatial button hit-box in panel-local & XR stage coordinates for direct hand-pinch or
 * controller-ray activation (SC-11 §2: press-and-release "뗄 때 확정").
 */
export interface XRProposalSpatialButton {
  readonly id: XRProposalInteractionAction;
  readonly label: string;
  readonly enabled: boolean;
  readonly variant: "secondary" | "ghost" | "danger";
  readonly localCenterM: XRVector3Tuple;
  readonly stageCenterYUp: XRVector3Tuple | null;
  readonly widthStageM: number;
  readonly heightStageM: number;
}

/**
 * In-progress spatial button press tracked per hand so activation only commits on release
 * while the pointer remains over the same button (SC-11 §2 / S16).
 */
export interface XRProposalActivePress {
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly buttonId: XRProposalInteractionAction;
  readonly startedAtMs: number;
  readonly insideButton: boolean;
}

/**
 * State for one proposal entry in the XR agent panel queue (SC-11 S11 supports 1..N proposal tabs).
 */
export interface XRProposalCardEntry {
  readonly id: string;
  readonly proposal: AgentProposal;
  readonly diff: ProposalGhostDiff;
  readonly actionState: ProposalActionState;
  readonly ghostVisible: boolean;
  readonly partialModeOpen: boolean;
  readonly commandsExpanded: boolean;
  readonly highlightedInstanceId: string | null;
  readonly exceptionBanner: XRProposalExceptionBanner | null;
}

/**
 * Outcome returned by accept, reject, or undo actions on the XR proposal controller.
 */
export interface XRProposalActionOutcome {
  readonly kind: "accepted_all" | "accepted_partial" | "rejected" | "undone" | "blocked" | "noop";
  readonly ok: boolean;
  readonly proposalId: string | null;
  readonly gate: ProposalActionGate | null;
  readonly plan: ProposalAcceptPlan | null;
  readonly publish: Publish | null;
  readonly undoRequest: Request | null;
  readonly command: Command | null;
  readonly origin: "xr" | null;
  readonly message: string;
}

/**
 * Complete observable state snapshot of `XRProposalActionController`.
 */
export interface XRProposalActionControllerState {
  /** All proposals currently held in the spatial agent panel (SC-11 S11 summary tabs). */
  readonly entries: readonly XRProposalCardEntry[];
  /** Currently focused proposal tab ID, or `null` when empty. */
  readonly activeProposalId: string | null;
  /** Convenience pointer to the active proposal entry. */
  readonly activeEntry: XRProposalCardEntry | null;
  /** Current spatial ghost scene projected for the active proposal. */
  readonly ghostScene: XRSpatialGhostScene | null;
  /** World-anchored spatial pose of the proposal card in XR stage `+Y-up` space. */
  readonly panelPoseStageYUp: XRPoseTransform | null;
  readonly anchorMode: XRProposalAnchorMode;
  /** Explicit SC-11 §6 invariant: the spatial proposal card is NEVER head-locked. */
  readonly headLocked: false;
  /** Explicit G-03/I6 invariant: proposals NEVER auto-apply without explicit user confirmation. */
  readonly autoApplyAllowed: false;
  /** Explicit SC-11 §0 #3 invariant: proposal card contains ZERO `primary` buttons. */
  readonly primaryButtonCount: 0;
  /** Spatial hit-testable action buttons for the active card. */
  readonly spatialButtons: readonly XRProposalSpatialButton[];
  /** Currently hovered button ID per hand (hover never triggers actions; SC-11 §2). */
  readonly hoveredButtonByHand: Readonly<Record<XRGrabHand, XRProposalInteractionAction | null>>;
  /** Currently pressed button per hand awaiting release confirmation (SC-11 §2). */
  readonly activePressByHand: Readonly<Record<XRGrabHand, XRProposalActivePress | null>>;
  /** Inspected numeric delta row provenance popover, or `null` when closed. */
  readonly inspectedDeltaRow: NumericDeltaRow | null;
  /** Last action outcome (accept / reject / undo / blocked). */
  readonly lastOutcome: XRProposalActionOutcome | null;
  /** Cumulative count of Core Hub `Publish` messages emitted with `origin: "xr"`. */
  readonly emittedPublishCount: number;
  /** Cumulative count of Core Hub `Request(undo)` messages emitted with `origin: "xr"`. */
  readonly emittedUndoCount: number;
  readonly revision: number;
}

export interface XRProposalActionControllerOptions {
  readonly proposals?: readonly AgentProposal[];
  readonly initialActiveProposalId?: string | null;
  readonly config?: Partial<XRProposalActionConfig>;
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly workbench?: XRWorkbenchController | null;
  readonly getWorkbenchTransform?: () => WorkbenchTransform;
  readonly idGenerator?: CommandIdGenerator;
  readonly onPublish?: (message: Publish, plan: ProposalAcceptPlan, proposal: AgentProposal) => void;
  readonly onReject?: (proposal: AgentProposal) => void;
  readonly onUndo?: (request: Request, proposal: AgentProposal) => void;
  readonly onGhostChange?: (ghostScene: XRSpatialGhostScene | null) => void;
  readonly onStateChange?: (state: XRProposalActionControllerState) => void;
}

export type { ProposalChangeItem };
