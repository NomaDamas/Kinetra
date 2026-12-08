/**
 * Unified Planet Switch & Comparison Orchestrator Contract (`W-04`, Issue #86).
 *
 * Unifies:
 * - W-04a (`apps/studio/src/planetSwitch.ts`, `apps/studio/src/state.ts`): single-planet switch,
 *   protocol `select_planet` command + core recompile (`X-02a`), design preservation (D1/D3),
 *   verdict invalidation ("무효: 행성 변경", D5).
 * - W-04b (`apps/studio/src/planet-compare/`): three-planet parallel execution (Earth / Mars / Moon)
 *   with identical design/seed/schedule, synchronized simulation-time playback (F2/F4/X-12),
 *   H1/H2/H5 platform-tag verification, and L1/L2 honesty separation (V1).
 *
 * Non-negotiable invariants:
 * - Single source of truth for active planet, revision, design snapshot, verdict invalidation
 *   lifecycle, comparison panel open/closed state, and 3-planet comparison runner state.
 * - Zero hardcoded gravity or liquid density literals anywhere in client code (rule C4).
 *   Planet physical summaries are derived strictly from `Body` payloads (`data/bodies/*.json`).
 * - Zero per-planet design auto-adaptation (explicitly out of scope in Issue #86).
 * - Switching planets or mutating the design immediately invalidates any active L2 verdict and
 *   marks any previously completed 3-planet comparison snapshot as stale so outdated results
 *   are never mistaken for current evidence (V1).
 */

import type {
  Body,
  DesignSpec,
  Origin,
  Project,
  RecordedControl,
  VerdictState,
} from "@kinetra/schemas";
import type { L2Verdict } from "@kinetra/ui";
import type {
  PlanetCompareMode,
  PlanetCompareState,
  PlanetEnvironmentSummary,
  PlanetVerdictRecord,
  SynchronizedPlanetPoseView,
} from "../planet-compare/contract.ts";
import { PLANET_SWITCH_INVALIDATION_LABEL } from "../planetSwitch.ts";
import {
  PLANETS,
  type PlanetId,
  type PreviousVerdictRecord,
  type VerdictInvalidationReason,
} from "../state.ts";

/** Canonical planet order (Earth -> Mars -> Moon). */
export const ORCHESTRATOR_PLANETS: readonly PlanetId[] = PLANETS;

/** Supported trigger sources for initiating a planet switch (mapped to protocol `Origin`). */
export type PlanetSwitchTriggerSource =
  | "topbar_radio"
  | "topbar_keyboard"
  | "compare_panel"
  | "voice"
  | "agent"
  | "xr"
  | "mcp"
  | "external_snapshot";

/** Map a UI/interaction trigger source to the core protocol `Origin` (C-02b). */
export function triggerSourceToOrigin(source: PlanetSwitchTriggerSource): Origin {
  switch (source) {
    case "voice":
      return "voice";
    case "agent":
      return "agent";
    case "xr":
      return "xr";
    case "mcp":
      return "mcp";
    case "topbar_radio":
    case "topbar_keyboard":
    case "compare_panel":
    case "external_snapshot":
      return "mouse";
  }
}

/**
 * Canonical Korean honesty & invalidation copy for unified W-04 switch + comparison UX.
 */
export const PLANET_ORCHESTRATOR_LABELS = {
  invalidationPlanetChanged: PLANET_SWITCH_INVALIDATION_LABEL,
  invalidationDesignChanged: "무효: 설계 변경",
  compareStaleDesignChanged:
    "설계가 변경되어 이전 3행성 비교 결과가 오래되었습니다. 다시 실행해 최신 설계를 비교하세요.",
  compareStalePlanetContext:
    "활성 행성이 바뀌었습니다. 3행성 비교의 기준 행성을 현재 행성과 맞출 수 있습니다.",
  recompilingNotice: "설계는 그대로 두고 선택한 행성의 물리로 다시 컴파일하는 중입니다.",
  noAutoAdaptNotice:
    "행성별 설계 자동 조정 없음: 지구·화성·달 모두 동일한 설계와 제어 스케줄을 그대로 사용합니다.",
} as const;

/** Lifecycle phase of the active planet switch & recompile pipeline. */
export type PlanetSwitchPhase = "idle" | "switching" | "recompiled" | "failed";

/** Audit entry recording each switch request or core reconciliation event. */
export interface PlanetSwitchHistoryEntry {
  readonly requestId: number;
  readonly commandId: string;
  readonly fromPlanet: PlanetId;
  readonly toPlanet: PlanetId;
  readonly trigger: PlanetSwitchTriggerSource;
  readonly origin: Origin;
  readonly baseRevision: number;
  readonly resultingRevision: number | null;
  readonly status: "pending" | "applied" | "rejected" | "superseded";
  readonly designUnchanged: boolean;
  readonly verdictInvalidated: boolean;
  readonly definitionHash: string | null;
  readonly errorMessage: string | null;
}

/** Status of the 3-planet comparison panel bound to the orchestrator. */
export interface ComparisonPanelBindingState {
  readonly open: boolean;
  readonly followActivePlanetAsBaseline: boolean;
  readonly stale: boolean;
  readonly staleReason: "design_changed" | null;
  readonly lastRunRevision: number | null;
  readonly lastRunDesignFingerprint: string | null;
  readonly compareState: PlanetCompareState;
}

/** Single source of truth snapshot exposed by `PlanetSwitchCompareOrchestrator`. */
export interface PlanetOrchestratorState {
  readonly projectId: string;
  readonly project: Project;
  readonly revision: number;
  readonly designFingerprint: string;
  readonly activePlanet: PlanetId;
  readonly previousPlanet: PlanetId | null;
  readonly pendingPlanet: PlanetId | null;
  readonly switchPhase: PlanetSwitchPhase;
  readonly compiling: boolean;
  readonly compileError: string | null;
  readonly planetChangedBanner: PlanetId | null;
  readonly lastRequestId: number;
  readonly lastDefinitionHash: string | null;
  readonly verdictState: VerdictState;
  readonly verdictCode: L2Verdict | null;
  readonly activeVerdict: PlanetVerdictRecord | null;
  readonly verdictInvalidated: boolean;
  readonly verdictInvalidationReason: VerdictInvalidationReason | null;
  readonly previousVerdict: PreviousVerdictRecord | null;
  readonly environments: Readonly<Record<PlanetId, PlanetEnvironmentSummary | null>>;
  readonly comparison: ComparisonPanelBindingState;
  readonly switchHistory: readonly PlanetSwitchHistoryEntry[];
}

/** Result returned by `orchestrator.switchPlanet(...)`. */
export type OrchestratedSwitchResult =
  | {
      readonly ok: true;
      readonly noop: true;
      readonly planet: PlanetId;
      readonly revision: number;
    }
  | {
      readonly ok: true;
      readonly noop: false;
      readonly superseded: boolean;
      readonly requestId: number;
      readonly planet: PlanetId;
      readonly revision: number;
      readonly verdictState: VerdictState;
      readonly designUnchanged: boolean;
      readonly recompiled: boolean;
      readonly definitionHash?: string;
    }
  | {
      readonly ok: false;
      readonly superseded: boolean;
      readonly requestId: number;
      readonly restoredPlanet: PlanetId;
      readonly message: string;
    };

/** Parameters for running a 3-planet comparison through the orchestrator. */
export interface OrchestratedCompareRunOptions {
  readonly mode: PlanetCompareMode;
  readonly seed: number;
  readonly durationS: number;
  readonly nSamples?: number;
  readonly goalHash?: string;
  readonly controls?: readonly RecordedControl[];
  readonly trackedBodyId?: string;
  readonly baselinePlanet?: PlanetId;
  /** Open the comparison panel automatically when running (default `true`). */
  readonly openPanel?: boolean;
}

/** Snapshot of an integrated W-04 end-to-end demonstration across Earth, Mars, and Moon. */
export interface PlanetSwitchCompareDemoEvidence {
  readonly projectId: string;
  readonly designFingerprint: string;
  readonly designPreservedAcrossSwitches: boolean;
  readonly switchSequence: readonly PlanetId[];
  readonly verdictInvalidatedOnSwitch: boolean;
  readonly invalidationLabel: string;
  readonly previewCompareState: PlanetCompareState;
  readonly verdictCompareState: PlanetCompareState;
  readonly synchronizedPosesMidpoint: Readonly<Record<PlanetId, SynchronizedPlanetPoseView>>;
  readonly environments: Readonly<Record<PlanetId, PlanetEnvironmentSummary>>;
}

/** Re-exported helper types for consumers of `apps/studio/src/planet-switch/`. */
export type PlanetBodyMap = Partial<Readonly<Record<PlanetId, Body>>>;
export type DesignSnapshot = DesignSpec | null;
