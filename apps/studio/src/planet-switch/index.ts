/**
 * Public entry point for `@kinetra/studio` Unified Planet Switch & Comparison Orchestrator
 * (`[W-04] 행성 전환과 비교`, Issue #86).
 *
 * Exports:
 * - Single-source-of-truth orchestrator types, trigger mapping, and honesty labels (`contract.ts`)
 * - Stateful `PlanetSwitchCompareOrchestrator` unifying W-04a planet switching / verdict invalidation
 *   and W-04b 3-planet parallel comparison (`orchestrator.ts`)
 * - React hook & workspace component (`PlanetSwitchCompareWorkspace.tsx`)
 */

export {
  ORCHESTRATOR_PLANETS,
  PLANET_ORCHESTRATOR_LABELS,
  triggerSourceToOrigin,
  type ComparisonPanelBindingState,
  type DesignSnapshot,
  type OrchestratedCompareRunOptions,
  type OrchestratedSwitchResult,
  type PlanetBodyMap,
  type PlanetOrchestratorState,
  type PlanetSwitchCompareDemoEvidence,
  type PlanetSwitchHistoryEntry,
  type PlanetSwitchPhase,
  type PlanetSwitchTriggerSource,
} from "./contract.ts";

export {
  PlanetSwitchCompareOrchestrator,
  createPlanetSwitchCompareOrchestrator,
  type PlanetOrchestratorListener,
  type PlanetSwitchCompareOrchestratorOptions,
} from "./orchestrator.ts";

export {
  PlanetSwitchCompareWorkspace,
  usePlanetSwitchCompare,
  type PlanetSwitchCompareWorkspaceProps,
} from "./PlanetSwitchCompareWorkspace.tsx";
