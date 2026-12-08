export {
  buildProposalDependencyGraph,
  closeSelectionWithPrerequisites,
  flattenCommand,
  getTransitiveDependents,
  getTransitivePrerequisites,
  toggleItemWithDependencies,
  validateSelectionDependencies,
  type DependencyReason,
  type EntityKey,
  type ProposalChangeCategory,
  type ProposalChangeItem,
  type ProposalDependencyGraph,
  type ProposalEntityKind,
  type SelectionToggleResult,
  type SelectionValidationResult,
} from "./dependencyGraph.ts";

export {
  buildProposalAcceptPlan,
  collectSelectedOutOfCatalog,
  collectSelectedRemovedInstances,
  createProposalActionState,
  evaluateAcceptGate,
  ProposalActionController,
  proposalActionReducer,
  type BuildAcceptPlanOptions,
  type CreateProposalActionStateOptions,
  type ProposalAcceptMode,
  type ProposalAcceptPlan,
  type ProposalAcceptResult,
  type ProposalActionControllerOptions,
  type ProposalActionEvent,
  type ProposalActionGate,
  type ProposalActionState,
  type ProposalActionStatus,
  type ProposalUndoResult,
} from "./actions.ts";

export {
  ProposalActionsPanel,
  type ProposalActionsPanelProps,
} from "./ProposalActionsPanel.tsx";
