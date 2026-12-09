/**
 * Public entry point for `G-07` SC-03 Agent Bar UI (issue #154).
 */

export {
  AGENT_BAR_EXPLANATION_LABEL,
  AGENT_BAR_VERDICT_NOTICE,
  AgentBarController,
  agentBarReducer,
  auditAgentBarText,
  budgetUsagePercent,
  countPendingProposals,
  createInitialAgentBarState,
  DEFAULT_AGENT_MAX_ATTEMPTS,
  DEFAULT_BUDGET_WARNING_RATIO,
  FORBIDDEN_AGENT_BAR_PHRASES,
  formatSelectionChipLabel,
  getEntryOutOfCatalogFindings,
  isBudgetExceeded,
  isBudgetNearLimit,
  pickSummaryDeltaRows,
  type AgentBarAction,
  type AgentBarControllerOptions,
  type AgentBarPhase,
  type AgentBarState,
  type AgentBudgetSnapshot,
  type AgentDeclinedReport,
  type AgentFailureReport,
  type AgentPromptSubmission,
  type AgentRequestHandler,
  type AgentRequestOutcome,
  type CreateAgentBarStateOptions,
  type DeleteConfirmationModalState,
  type ProposalCardEntry,
  type ProposalDisclosureKey,
  type ValidatorRefusalDetail,
  type VoiceDictationState,
  type VoiceDictationStatus,
} from "./controller.ts";

export { AgentBar, type AgentBarProps } from "./AgentBar.tsx";
