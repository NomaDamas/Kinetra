/**
 * Public entry point for `@kinetra/studio` WebXR Selection-Context Bridge (`XR-04b`, Issue #219).
 *
 * Exports:
 * - Selection-context contracts, V5 provenance defaults, and request/proposal/publish shapes (`contract.ts`)
 * - Deictic reference resolver ("이것", "잡고 있는 부품", "this part") and non-mutating
 *   contextual `AgentProposal` + `ProposalGhostDiff` builder (`deictic.ts`)
 * - Stateful `XRSelectionContextBridge` uniting grab, ray-point, gaze dwell, Inspector payload,
 *   Agent context, Voice PTT integration, and explicit Core Hub `origin: "xr"` publishing (`bridge.ts`)
 */

export {
  DEFAULT_XR_SELECTION_CONTEXT_CONFIG,
  XR_SELECTION_DEFAULT_PROVENANCE,
  XR_SELECTION_EXPLANATION_LABEL,
  XR_SELECTION_MODALITIES,
  XR_SELECTION_PROPOSAL_DECLARED_BY,
  XR_SELECTION_PROVENANCE_REF,
  type XRAgentRequestEnvelope,
  type XRAgentSelectionContext,
  type XRContextualProposalResult,
  type XRContextualPublishResult,
  type XRDeicticIntentKind,
  type XRDeicticResolution,
  type XRGazeSample,
  type XRPointSample,
  type XRSelectedPartContext,
  type XRSelectionBridgeStatus,
  type XRSelectionContextConfig,
  type XRSelectionContextProvenance,
  type XRSelectionContextSnapshot,
  type XRSelectionDefaultProvenance,
  type XRSelectionModality,
  type XRSelectionProjectContext,
  type XRSelectionTargetHit,
} from "./contract.ts";

export {
  applyContextualPreviewEdits,
  buildXRContextualProposal,
  resolveXRDeicticReference,
  type BuildXRContextualProposalParams,
} from "./deictic.ts";

export {
  XRSelectionContextBridge,
  type XRCreateRequestOptions,
  type XRProposeOptions,
  type XRSelectionContextBridgeOptions,
  type XRSelectionStepOptions,
} from "./bridge.ts";
