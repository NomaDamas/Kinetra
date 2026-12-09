/**
 * Public entry point for `@kinetra/studio` WebXR Spatial Proposal Action Card (`XR-03c`, Issue #216).
 *
 * Exports:
 * - Spatial proposal action card contracts, SC-11 §2.1 size metrics, and spatial UI provenance (`contract.ts`)
 * - Workbench-scale-aware spatial ghost projection, world-anchored card placement (`headLocked: false`),
 *   and hand-pinch / controller-ray button hit-testing (`spatial.ts`)
 * - Stateful `XRProposalActionController` with ghost preview toggling, confirmation gates (deletions +
 *   out-of-catalog `G-04`), dependency-safe partial accept (`G-03c`), atomic `origin: "xr"` `Publish`,
 *   zero-mutation reject, and single-step `Request(undo)` (`controller.ts`)
 * - Self-contained React component (`XRProposalActionCard.tsx`) aligned with `design/briefs/sc-11.md`
 *   (S11, S12, S13, S16)
 */

export {
  DEFAULT_XR_PROPOSAL_ACTION_CONFIG,
  FORBIDDEN_XR_PROPOSAL_PHRASES,
  SC11_XR_PROPOSAL_METRICS,
  XR_PROPOSAL_ANCHOR_MODES,
  XR_PROPOSAL_DEFAULT_PROVENANCE,
  XR_PROPOSAL_INTERACTION_ACTIONS,
  XR_PROPOSAL_UI_PROVENANCE,
  type ProposalChangeItem,
  type XRProposalActionConfig,
  type XRProposalActionControllerOptions,
  type XRProposalActionControllerState,
  type XRProposalActionOutcome,
  type XRProposalActivePress,
  type XRProposalAnchorMode,
  type XRProposalCardEntry,
  type XRProposalDefaultProvenance,
  type XRProposalExceptionBanner,
  type XRProposalInteractionAction,
  type XRProposalSpatialButton,
  type XRProposalSpatialMetrics,
  type XRProposalUiProvenance,
  type XRSpatialComShift,
  type XRSpatialGhostNode,
  type XRSpatialGhostScene,
} from "./contract.ts";

export {
  collectSelectedInstanceIds,
  computeProposalCardPoseYUp,
  computeProposalSpatialButtons,
  hitTestProposalButtons,
  projectProposalGhostToStageYUp,
  proposalPanelLocalToStageYUp,
  stagePointToProposalPanelLocalM,
  type XRProposalButtonHit,
} from "./spatial.ts";

export {
  XRProposalActionController,
  type XRProposalAcceptOptions,
  type XRProposalSetProposalOptions,
  type XRProposalStepInputOptions,
} from "./controller.ts";

export {
  XRProposalActionCard,
  type XRProposalActionCardProps,
} from "./XRProposalActionCard.tsx";
