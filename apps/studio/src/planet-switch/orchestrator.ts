/**
 * Unified Planet Switch & Comparison Orchestrator (`PlanetSwitchCompareOrchestrator`, W-04, Issue #86).
 *
 * Single source of truth coordinating:
 * 1. Active planet state, revision tracking, and read-only `Project` copy (D1/D2/D3).
 * 2. Planet switching triggers from top bar, keyboard, comparison panel, voice, XR, agent, or MCP
 *    — always issuing only `select_planet` + recompile (`X-02a`) without mutating `Project.design`
 *    or sending planet constants (C1/C4).
 * 3. Out-of-order / concurrent switch superseding: if a newer switch starts while an earlier switch
 *    is still recompiling, the earlier completion is safely marked `"superseded"` and never overwrites
 *    newer planet state.
 * 4. Verdict invalidation lifecycle (D5 / V1): switching planets or mutating the design immediately
 *    invalidates any valid L2 verdict (preserving `previousVerdict` for audit display) with exact
 *    reason (`"planet_changed"` -> `"무효: 행성 변경"`, `"design_changed"` -> `"무효: 설계 변경"`).
 * 5. Bound `PlanetCompareRunner` (W-04b): synchronizes baseline planet (when enabled), tracks
 *    design fingerprint staleness whenever `Project.design` changes, exposes synchronized playback
 *    controls, and guarantees identical design/seed/schedule across Earth, Mars, and Moon.
 */

import type {
  Applied,
  Body,
  Origin,
  Project,
  Snapshot,
  VerdictState,
} from "@kinetra/schemas";
import type { L2Verdict } from "@kinetra/ui";
import {
  COMPARE_PLANETS,
  canonicalJson,
  summarizePlanetBody,
  type PlanetCompareExecutor,
  type PlanetCompareMode,
  type PlanetCompareState,
  type PlanetEnvironmentSummary,
  type PlanetVerdictRecord,
  type PlaybackSpeed,
  type SynchronizedPlanetPoseView,
} from "../planet-compare/contract.ts";
import { PlanetCompareRunner } from "../planet-compare/runner.ts";
import {
  buildPlanetSwitchRequest,
  invalidationReasonFromApplied,
  isPlanetId,
  reconcileAppliedPlanetSwitch,
  stateFromCoreSnapshot,
  type PlanetSwitchHandler,
} from "../planetSwitch.ts";
import type {
  PlanetId,
  PreviousVerdictRecord,
  ShellAction,
  ShellState,
  VerdictInvalidationReason,
} from "../state.ts";
import {
  ORCHESTRATOR_PLANETS,
  triggerSourceToOrigin,
  type OrchestratedCompareRunOptions,
  type OrchestratedSwitchResult,
  type PlanetBodyMap,
  type PlanetOrchestratorState,
  type PlanetSwitchHistoryEntry,
  type PlanetSwitchTriggerSource,
} from "./contract.ts";

export type PlanetOrchestratorListener = (state: PlanetOrchestratorState) => void;

export interface PlanetSwitchCompareOrchestratorOptions {
  readonly projectId: string;
  readonly project: Project;
  readonly revision?: number;
  readonly initialPlanet?: PlanetId;
  readonly initialVerdictState?: VerdictState;
  readonly initialVerdictCode?: L2Verdict | null;
  readonly initialActiveVerdict?: PlanetVerdictRecord | null;
  readonly switchHandler?: PlanetSwitchHandler;
  readonly compareExecutor?: PlanetCompareExecutor;
  /** Optional existing `PlanetCompareRunner` instance to bind instead of creating a fresh one. */
  readonly compareRunner?: PlanetCompareRunner;
  readonly initialCompareMode?: PlanetCompareMode;
  readonly initialCompareOpen?: boolean;
  /** When true (default), switching the active planet also updates the comparison baseline planet. */
  readonly followActivePlanetAsBaseline?: boolean;
  /** Physical `Body` definitions loaded from `data/bodies/*.json` (never hardcoded). */
  readonly bodies?: PlanetBodyMap;
}

const DEFAULT_NO_COMPARE_EXECUTOR: PlanetCompareExecutor = async (request) => {
  throw new Error(
    `PlanetCompareExecutor is not configured for 3-planet comparison (${request.planet})`,
  );
};

function summarizeBodies(
  bodies?: PlanetBodyMap,
): Readonly<Record<PlanetId, PlanetEnvironmentSummary | null>> {
  return {
    earth: bodies?.earth ? summarizePlanetBody(bodies.earth) : null,
    mars: bodies?.mars ? summarizePlanetBody(bodies.mars) : null,
    moon: bodies?.moon ? summarizePlanetBody(bodies.moon) : null,
  };
}

function resolveInitialPlanet(project: Project, explicit?: PlanetId): PlanetId {
  if (explicit && isPlanetId(explicit)) return explicit;
  const fromProject = project.world?.planet;
  if (fromProject && isPlanetId(fromProject)) return fromProject;
  return "earth";
}

function updateProjectPlanetCopy(project: Project, planet: PlanetId): Project {
  const currentPlanet = project.world?.planet;
  if (currentPlanet === planet) return project;
  return {
    ...project,
    world: {
      ...(project.world ?? { planet }),
      planet,
    },
  };
}

/**
 * Unified W-04 orchestrator managing single-planet switching, verdict invalidation,
 * and bound 3-planet comparison execution from one authoritative state snapshot.
 */
export class PlanetSwitchCompareOrchestrator {
  private readonly switchHandler: PlanetSwitchHandler | null;
  private readonly runner: PlanetCompareRunner;
  private readonly bodies: PlanetBodyMap;
  private readonly listeners = new Set<PlanetOrchestratorListener>();
  private readonly unsubscribeRunner: () => void;
  private state: PlanetOrchestratorState;
  private requestCounter = 0;

  constructor(options: PlanetSwitchCompareOrchestratorOptions) {
    this.switchHandler = options.switchHandler ?? null;
    this.bodies = options.bodies ?? {};

    const activePlanet = resolveInitialPlanet(options.project, options.initialPlanet);
    const alignedProject = updateProjectPlanetCopy(options.project, activePlanet);
    const designFingerprint = canonicalJson(alignedProject.design ?? null);
    const followBaseline = options.followActivePlanetAsBaseline ?? true;

    this.runner =
      options.compareRunner ??
      new PlanetCompareRunner({
        executor: options.compareExecutor ?? DEFAULT_NO_COMPARE_EXECUTOR,
        initialMode: options.initialCompareMode ?? "preview",
        baselinePlanet: activePlanet,
        bodies: options.bodies,
      });

    if (followBaseline && this.runner.getState().baselinePlanet !== activePlanet) {
      this.runner.setBaselinePlanet(activePlanet);
    }

    const activeVerdict = options.initialActiveVerdict ?? null;
    const verdictCode =
      options.initialVerdictCode !== undefined
        ? options.initialVerdictCode
        : (activeVerdict?.verdict_code ?? null);
    const verdictState: VerdictState =
      options.initialVerdictState ??
      (activeVerdict !== null || verdictCode !== null ? "valid" : "none");
    const verdictInvalidated = verdictState === "invalid";

    const compareState = this.runner.getState();

    this.state = {
      projectId: options.projectId,
      project: alignedProject,
      revision: options.revision ?? 0,
      designFingerprint,
      activePlanet,
      previousPlanet: null,
      pendingPlanet: null,
      switchPhase: "idle",
      compiling: false,
      compileError: null,
      planetChangedBanner: null,
      lastRequestId: 0,
      lastDefinitionHash: null,
      verdictState,
      verdictCode: verdictInvalidated ? null : verdictCode,
      activeVerdict: verdictInvalidated ? null : activeVerdict,
      verdictInvalidated,
      verdictInvalidationReason: null,
      previousVerdict: null,
      environments: summarizeBodies(options.bodies),
      comparison: {
        open: options.initialCompareOpen ?? false,
        followActivePlanetAsBaseline: followBaseline,
        stale: false,
        staleReason: null,
        lastRunRevision: compareState.batchId ? (options.revision ?? 0) : null,
        lastRunDesignFingerprint: compareState.designFingerprint,
        compareState,
      },
      switchHistory: [],
    };

    this.unsubscribeRunner = this.runner.subscribe((nextCompareState) => {
      this.handleRunnerUpdate(nextCompareState);
    });
  }

  /** Return the current immutable single-source-of-truth snapshot. */
  getState(): PlanetOrchestratorState {
    return this.state;
  }

  /** Access the bound `PlanetCompareRunner` (for `PlanetCompareView` or direct playback calls). */
  getCompareRunner(): PlanetCompareRunner {
    return this.runner;
  }

  /** Subscribe to every state transition (planet switches, verdicts, and bound comparison updates). */
  subscribe(listener: PlanetOrchestratorListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Detach internal subscriptions and abort any in-flight comparison runs. */
  dispose(): void {
    this.unsubscribeRunner();
    this.runner.cancel();
    this.listeners.clear();
  }

  private emit(nextState: PlanetOrchestratorState): void {
    this.state = nextState;
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private handleRunnerUpdate(nextCompareState: PlanetCompareState): void {
    const hasCompletedBatch = nextCompareState.batchId !== null;
    const lastRunDesignFingerprint = hasCompletedBatch
      ? nextCompareState.designFingerprint
      : null;
    const stale =
      hasCompletedBatch &&
      lastRunDesignFingerprint !== null &&
      lastRunDesignFingerprint !== this.state.designFingerprint;

    this.emit({
      ...this.state,
      comparison: {
        ...this.state.comparison,
        stale,
        staleReason: stale ? "design_changed" : null,
        lastRunRevision: hasCompletedBatch
          ? (this.state.comparison.lastRunRevision ?? this.state.revision)
          : null,
        lastRunDesignFingerprint,
        compareState: nextCompareState,
      },
    });
  }

  private updateHistoryEntry(
    history: readonly PlanetSwitchHistoryEntry[],
    requestId: number,
    patch: Partial<PlanetSwitchHistoryEntry>,
  ): readonly PlanetSwitchHistoryEntry[] {
    return history.map((entry) =>
      entry.requestId === requestId ? { ...entry, ...patch } : entry,
    );
  }

  private computePreviousVerdict(
    reason: VerdictInvalidationReason,
    fromPlanet: PlanetId,
  ): PreviousVerdictRecord | null {
    const code = this.state.verdictCode ?? this.state.activeVerdict?.verdict_code ?? null;
    if (code !== null) {
      return {
        code,
        planet: fromPlanet,
        reason,
      };
    }
    return this.state.previousVerdict;
  }

  /**
   * Switch the active planet from any trigger (top bar, keyboard, comparison panel, voice, XR, etc.).
   *
   * Rules enforced:
   * - No-op when `targetPlanet === activePlanet` and no switch is in flight (preserves valid verdict).
   * - Sends ONLY `{ type: "select_planet", planet }` + recompile request (C1/C4/X-02a), keeping
   *   `Project.design` untouched by reference (D1/D3).
   * - Immediately invalidates any active verdict with reason `"planet_changed"` (D5).
   * - Updates comparison baseline planet automatically when `followActivePlanetAsBaseline` is true.
   * - Supersedes earlier in-flight requests cleanly so out-of-order responses never clobber state.
   */
  async switchPlanet(
    targetPlanet: PlanetId,
    options: {
      readonly trigger?: PlanetSwitchTriggerSource;
      readonly origin?: Origin;
      readonly commandId?: string;
    } = {},
  ): Promise<OrchestratedSwitchResult> {
    if (!isPlanetId(targetPlanet)) {
      throw new RangeError(`unsupported planet "${String(targetPlanet)}"`);
    }

    if (targetPlanet === this.state.activePlanet && !this.state.compiling) {
      return {
        ok: true,
        noop: true,
        planet: this.state.activePlanet,
        revision: this.state.revision,
      };
    }

    const fromPlanet = this.state.activePlanet;
    const baseRevision = this.state.revision;
    const trigger = options.trigger ?? "topbar_radio";
    const origin = options.origin ?? triggerSourceToOrigin(trigger);

    const prevRequestId = this.state.compiling ? this.state.lastRequestId : null;
    this.requestCounter += 1;
    const requestId = this.requestCounter;
    const commandId = options.commandId ?? `planet-switch-${requestId}-${targetPlanet}`;

    const hadValidVerdict =
      this.state.verdictState === "valid" ||
      this.state.verdictCode !== null ||
      this.state.activeVerdict !== null;
    const verdictInvalidated =
      hadValidVerdict || this.state.verdictInvalidated || this.state.verdictState === "invalid";
    const nextVerdictState: VerdictState = "invalid";
    const previousVerdict = this.computePreviousVerdict("planet_changed", fromPlanet);

    const request = buildPlanetSwitchRequest({
      commandId,
      fromPlanet,
      toPlanet: targetPlanet,
      baseRevision,
      origin,
      design: this.state.project.design ?? null,
    });

    let nextHistory = this.state.switchHistory;
    if (prevRequestId !== null) {
      nextHistory = this.updateHistoryEntry(nextHistory, prevRequestId, {
        status: "superseded",
      });
    }

    const hasHandler = this.switchHandler !== null;
    const historyEntry: PlanetSwitchHistoryEntry = {
      requestId,
      commandId,
      fromPlanet,
      toPlanet: targetPlanet,
      trigger,
      origin,
      baseRevision,
      resultingRevision: hasHandler ? null : baseRevision,
      status: hasHandler ? "pending" : "applied",
      designUnchanged: true,
      verdictInvalidated: true,
      definitionHash: null,
      errorMessage: null,
    };
    nextHistory = [...nextHistory, historyEntry];

    const optimisticProject = updateProjectPlanetCopy(this.state.project, targetPlanet);

    this.emit({
      ...this.state,
      project: optimisticProject,
      activePlanet: targetPlanet,
      previousPlanet: fromPlanet,
      pendingPlanet: hasHandler ? targetPlanet : null,
      switchPhase: hasHandler ? "switching" : "recompiled",
      compiling: hasHandler,
      compileError: null,
      planetChangedBanner: targetPlanet,
      lastRequestId: requestId,
      verdictState: nextVerdictState,
      verdictCode: null,
      activeVerdict: null,
      verdictInvalidated: true,
      verdictInvalidationReason: "planet_changed",
      previousVerdict,
      switchHistory: nextHistory,
    });

    if (
      this.state.comparison.followActivePlanetAsBaseline &&
      this.runner.getState().baselinePlanet !== targetPlanet
    ) {
      this.runner.setBaselinePlanet(targetPlanet);
    }

    if (!this.switchHandler) {
      return {
        ok: true,
        noop: false,
        superseded: false,
        requestId,
        planet: targetPlanet,
        revision: baseRevision,
        verdictState: nextVerdictState,
        designUnchanged: true,
        recompiled: false,
      };
    }

    try {
      const outcome = await Promise.resolve(this.switchHandler(request));
      const superseded = this.state.lastRequestId !== requestId;
      if (superseded) {
        this.emit({
          ...this.state,
          switchHistory: this.updateHistoryEntry(this.state.switchHistory, requestId, {
            status: "superseded",
          }),
        });
        return outcome.ok
          ? {
              ok: true,
              noop: false,
              superseded: true,
              requestId,
              planet: outcome.result.planet,
              revision: outcome.result.revision,
              verdictState: outcome.result.verdict,
              designUnchanged: outcome.result.designUnchanged,
              recompiled: outcome.result.recompiled,
              definitionHash: outcome.result.definitionHash,
            }
          : {
              ok: false,
              superseded: true,
              requestId,
              restoredPlanet: fromPlanet,
              message: outcome.reasons[0]?.message ?? "재컴파일 요청이 거부되었습니다",
            };
      }

      if (outcome.ok) {
        const res = outcome.result;
        const settledVerdictInvalidated = res.verdict === "invalid" || verdictInvalidated;
        const settledVerdictState: VerdictState = settledVerdictInvalidated
          ? "invalid"
          : res.verdict;
        const settledProject = updateProjectPlanetCopy(this.state.project, res.planet);

        this.emit({
          ...this.state,
          project: settledProject,
          revision: res.revision,
          activePlanet: res.planet,
          pendingPlanet: null,
          switchPhase: "recompiled",
          compiling: false,
          compileError: null,
          lastDefinitionHash: res.definitionHash ?? this.state.lastDefinitionHash,
          verdictState: settledVerdictState,
          verdictInvalidated: settledVerdictInvalidated,
          verdictInvalidationReason: settledVerdictInvalidated
            ? (this.state.verdictInvalidationReason ?? "planet_changed")
            : null,
          switchHistory: this.updateHistoryEntry(this.state.switchHistory, requestId, {
            status: "applied",
            resultingRevision: res.revision,
            designUnchanged: res.designUnchanged,
            verdictInvalidated: settledVerdictInvalidated,
            definitionHash: res.definitionHash ?? null,
          }),
        });

        if (
          this.state.comparison.followActivePlanetAsBaseline &&
          this.runner.getState().baselinePlanet !== res.planet
        ) {
          this.runner.setBaselinePlanet(res.planet);
        }

        return {
          ok: true,
          noop: false,
          superseded: false,
          requestId,
          planet: res.planet,
          revision: res.revision,
          verdictState: settledVerdictState,
          designUnchanged: res.designUnchanged,
          recompiled: res.recompiled,
          definitionHash: res.definitionHash,
        };
      }

      const message = outcome.reasons[0]?.message ?? "재컴파일 요청이 거부되었습니다";
      const restoredProject = updateProjectPlanetCopy(this.state.project, fromPlanet);

      this.emit({
        ...this.state,
        project: restoredProject,
        activePlanet: fromPlanet,
        pendingPlanet: null,
        switchPhase: "failed",
        compiling: false,
        compileError: message,
        planetChangedBanner: null,
        switchHistory: this.updateHistoryEntry(this.state.switchHistory, requestId, {
          status: "rejected",
          errorMessage: message,
        }),
      });

      if (
        this.state.comparison.followActivePlanetAsBaseline &&
        this.runner.getState().baselinePlanet !== fromPlanet
      ) {
        this.runner.setBaselinePlanet(fromPlanet);
      }

      return {
        ok: false,
        superseded: false,
        requestId,
        restoredPlanet: fromPlanet,
        message,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "엔진 응답이 없습니다";
      const superseded = this.state.lastRequestId !== requestId;
      if (superseded) {
        this.emit({
          ...this.state,
          switchHistory: this.updateHistoryEntry(this.state.switchHistory, requestId, {
            status: "superseded",
            errorMessage: message,
          }),
        });
        return {
          ok: false,
          superseded: true,
          requestId,
          restoredPlanet: fromPlanet,
          message,
        };
      }

      const restoredProject = updateProjectPlanetCopy(this.state.project, fromPlanet);
      this.emit({
        ...this.state,
        project: restoredProject,
        activePlanet: fromPlanet,
        pendingPlanet: null,
        switchPhase: "failed",
        compiling: false,
        compileError: message,
        planetChangedBanner: null,
        switchHistory: this.updateHistoryEntry(this.state.switchHistory, requestId, {
          status: "rejected",
          errorMessage: message,
        }),
      });

      if (
        this.state.comparison.followActivePlanetAsBaseline &&
        this.runner.getState().baselinePlanet !== fromPlanet
      ) {
        this.runner.setBaselinePlanet(fromPlanet);
      }

      return {
        ok: false,
        superseded: false,
        requestId,
        restoredPlanet: fromPlanet,
        message,
      };
    }
  }

  /** Cycle to the next or previous planet in canonical order (`earth -> mars -> moon`). */
  async stepPlanet(
    direction: 1 | -1,
    trigger: PlanetSwitchTriggerSource = "topbar_keyboard",
  ): Promise<OrchestratedSwitchResult> {
    const idx = ORCHESTRATOR_PLANETS.indexOf(this.state.activePlanet);
    const nextIdx =
      (idx + direction + ORCHESTRATOR_PLANETS.length) % ORCHESTRATOR_PLANETS.length;
    const nextPlanet = ORCHESTRATOR_PLANETS[nextIdx]!;
    return this.switchPlanet(nextPlanet, { trigger });
  }

  /**
   * Reconcile an authoritative core `Snapshot` message (initial subscribe or reconnect, D1/D6).
   * Updates active planet, revision, design fingerprint, and comparison staleness cleanly.
   */
  applyCoreSnapshot(snapshot: Snapshot): void {
    const extracted = stateFromCoreSnapshot(snapshot);
    const nextDesignFingerprint = canonicalJson(snapshot.project.design ?? null);
    const designChanged = nextDesignFingerprint !== this.state.designFingerprint;
    const planetChanged = extracted.planet !== this.state.activePlanet;

    const invalidated = snapshot.verdict === "invalid";
    const invalidationReason: VerdictInvalidationReason | null = invalidated
      ? designChanged
        ? "design_changed"
        : planetChanged
          ? "planet_changed"
          : this.state.verdictInvalidationReason
      : null;

    const lastCompareFp = this.state.comparison.lastRunDesignFingerprint;
    const compareStale =
      this.state.comparison.compareState.batchId !== null &&
      lastCompareFp !== null &&
      lastCompareFp !== nextDesignFingerprint;

    this.emit({
      ...this.state,
      projectId: snapshot.project_id,
      project: snapshot.project,
      revision: extracted.revision,
      designFingerprint: nextDesignFingerprint,
      activePlanet: extracted.planet,
      previousPlanet: planetChanged ? this.state.activePlanet : this.state.previousPlanet,
      pendingPlanet: null,
      switchPhase: "idle",
      compiling: false,
      compileError: null,
      verdictState: extracted.verdictState,
      verdictCode: extracted.verdictState === "valid" ? this.state.verdictCode : null,
      activeVerdict: extracted.verdictState === "valid" ? this.state.activeVerdict : null,
      verdictInvalidated: invalidated,
      verdictInvalidationReason: invalidationReason,
      comparison: {
        ...this.state.comparison,
        stale: compareStale,
        staleReason: compareStale ? "design_changed" : null,
      },
    });

    if (
      this.state.comparison.followActivePlanetAsBaseline &&
      this.runner.getState().baselinePlanet !== extracted.planet
    ) {
      this.runner.setBaselinePlanet(extracted.planet);
    }
  }

  /**
   * Reconcile an authoritative core `Applied` broadcast (from this client, agent, voice, XR, or MCP).
   * Preserves D1/D3 (verbatim section swap) and D5 (propagates verdict invalidation and marks
   * 3-planet comparison results stale whenever the design changes).
   */
  applyCoreApplied(applied: Applied): void {
    const update = reconcileAppliedPlanetSwitch(
      {
        project: this.state.project,
        revision: this.state.revision,
        verdict: this.state.verdictState,
        verdictCode: this.state.verdictCode,
      },
      applied,
    );

    const nextDesignFingerprint = canonicalJson(update.project.design ?? null);
    const designChanged = !update.designUnchanged || nextDesignFingerprint !== this.state.designFingerprint;
    const planetChanged = update.planet !== this.state.activePlanet;

    const reason: VerdictInvalidationReason | null = update.verdictInvalidated
      ? (update.invalidationReason ??
          invalidationReasonFromApplied(applied) ??
          (designChanged ? "design_changed" : "planet_changed"))
      : null;

    const previousVerdict =
      update.verdictInvalidated && reason
        ? this.computePreviousVerdict(reason, this.state.activePlanet)
        : this.state.previousVerdict;

    const lastCompareFp = this.state.comparison.lastRunDesignFingerprint;
    const compareStale =
      this.state.comparison.compareState.batchId !== null &&
      lastCompareFp !== null &&
      lastCompareFp !== nextDesignFingerprint;

    this.emit({
      ...this.state,
      project: update.project,
      revision: update.revision,
      designFingerprint: nextDesignFingerprint,
      activePlanet: update.planet,
      previousPlanet: planetChanged ? this.state.activePlanet : this.state.previousPlanet,
      pendingPlanet: null,
      switchPhase: planetChanged ? "recompiled" : this.state.switchPhase,
      compiling: false,
      compileError: null,
      planetChangedBanner: planetChanged ? update.planet : this.state.planetChangedBanner,
      verdictState: update.verdict,
      verdictCode: update.verdictInvalidated ? null : this.state.verdictCode,
      activeVerdict: update.verdictInvalidated ? null : this.state.activeVerdict,
      verdictInvalidated: update.verdictInvalidated,
      verdictInvalidationReason: reason,
      previousVerdict,
      comparison: {
        ...this.state.comparison,
        stale: compareStale,
        staleReason: compareStale ? "design_changed" : null,
      },
    });

    if (
      planetChanged &&
      this.state.comparison.followActivePlanetAsBaseline &&
      this.runner.getState().baselinePlanet !== update.planet
    ) {
      this.runner.setBaselinePlanet(update.planet);
    }
  }

  /**
   * Record a fresh L2 Monte Carlo verdict returned by the core judge for the active planet (V1).
   * Rejects verdicts whose planet does not match the current active planet to prevent cross-planet
   * evidence mix-ups.
   */
  recordActivePlanetVerdict(verdict: PlanetVerdictRecord): void {
    if (verdict.planet !== this.state.activePlanet) {
      throw new Error(
        `cannot record verdict for "${verdict.planet}" while active planet is "${this.state.activePlanet}"`,
      );
    }
    this.emit({
      ...this.state,
      verdictState: "valid",
      verdictCode: verdict.verdict_code ?? null,
      activeVerdict: verdict,
      verdictInvalidated: false,
      verdictInvalidationReason: null,
      planetChangedBanner: null,
    });
  }

  /**
   * Explicitly invalidate the active verdict (e.g., when a design mutation occurs before core sync).
   * Also marks any existing comparison snapshot stale when `reason === "design_changed"`.
   */
  invalidateVerdict(reason: VerdictInvalidationReason): void {
    const previousVerdict = this.computePreviousVerdict(reason, this.state.activePlanet);
    const hasCompareBatch = this.state.comparison.compareState.batchId !== null;
    const markCompareStale = reason === "design_changed" && hasCompareBatch;

    this.emit({
      ...this.state,
      verdictState: "invalid",
      verdictCode: null,
      activeVerdict: null,
      verdictInvalidated: true,
      verdictInvalidationReason: reason,
      previousVerdict,
      comparison: markCompareStale
        ? {
            ...this.state.comparison,
            stale: true,
            staleReason: "design_changed",
          }
        : this.state.comparison,
    });
  }

  /** Dismiss the planet-changed / compile-error banner without clearing verdict invalidation. */
  dismissBanner(): void {
    if (this.state.planetChangedBanner === null && this.state.compileError === null) return;
    this.emit({
      ...this.state,
      planetChangedBanner: null,
      compileError: null,
    });
  }

  // --- Comparison panel binding & 3-planet execution controls (W-04b) ---

  openComparisonPanel(): void {
    if (this.state.comparison.open) return;
    this.emit({
      ...this.state,
      comparison: {
        ...this.state.comparison,
        open: true,
      },
    });
  }

  closeComparisonPanel(): void {
    if (!this.state.comparison.open) return;
    this.emit({
      ...this.state,
      comparison: {
        ...this.state.comparison,
        open: false,
      },
    });
  }

  toggleComparisonPanel(): void {
    if (this.state.comparison.open) {
      this.closeComparisonPanel();
    } else {
      this.openComparisonPanel();
    }
  }

  setFollowActivePlanetAsBaseline(follow: boolean): void {
    if (follow === this.state.comparison.followActivePlanetAsBaseline) return;
    this.emit({
      ...this.state,
      comparison: {
        ...this.state.comparison,
        followActivePlanetAsBaseline: follow,
      },
    });
    if (follow && this.runner.getState().baselinePlanet !== this.state.activePlanet) {
      this.runner.setBaselinePlanet(this.state.activePlanet);
    }
  }

  setComparisonBaselinePlanet(planet: PlanetId): void {
    if (!isPlanetId(planet)) {
      throw new RangeError(`unsupported baseline planet "${String(planet)}"`);
    }
    this.runner.setBaselinePlanet(planet);
  }

  /**
   * Launch a parallel 3-planet comparison (Earth, Mars, Moon) using the orchestrator's
   * authoritative `project`, `revision`, and `bodies` without mutating or auto-adapting the design.
   *
   * When `mode === "verdict"` completes and the active planet has a valid `PlanetVerdictRecord`,
   * the active planet's verdict is automatically promoted into the orchestrator's active verdict
   * slot (if the design and active planet have not changed while the run was in flight).
   */
  async runComparison(options: OrchestratedCompareRunOptions): Promise<PlanetCompareState> {
    if (options.openPanel !== false && !this.state.comparison.open) {
      this.openComparisonPanel();
    }

    const launchRevision = this.state.revision;
    const launchDesignFingerprint = this.state.designFingerprint;
    const baselinePlanet =
      options.baselinePlanet ??
      (this.state.comparison.followActivePlanetAsBaseline
        ? this.state.activePlanet
        : this.runner.getState().baselinePlanet);

    const compareState = await this.runner.runAll({
      project: this.state.project,
      projectId: this.state.projectId,
      revision: launchRevision,
      seed: options.seed,
      durationS: options.durationS,
      mode: options.mode,
      nSamples: options.nSamples,
      goalHash: options.goalHash,
      controls: options.controls,
      trackedBodyId: options.trackedBodyId,
      baselinePlanet,
      bodies: this.bodies,
    });

    const staleNow = this.state.designFingerprint !== launchDesignFingerprint;

    this.emit({
      ...this.state,
      comparison: {
        ...this.state.comparison,
        stale: staleNow,
        staleReason: staleNow ? "design_changed" : null,
        lastRunRevision: launchRevision,
        lastRunDesignFingerprint: compareState.designFingerprint,
        compareState,
      },
    });

    // If this was an L2 Monte Carlo verdict comparison on the unchanged design, sync the active
    // planet's authoritative verdict record into the main workspace state.
    if (options.mode === "verdict" && !staleNow) {
      const activeSlot = compareState.slots[this.state.activePlanet];
      if (activeSlot.verdict && activeSlot.phase !== "error") {
        this.recordActivePlanetVerdict(activeSlot.verdict);
      }
    }

    return compareState;
  }

  cancelComparison(): void {
    this.runner.cancel();
  }

  resetComparison(): void {
    this.runner.reset();
  }

  // Synchronized playback delegation (F2/F4/X-12)
  playComparison(): void {
    this.runner.play();
  }

  pauseComparison(): void {
    this.runner.pause();
  }

  toggleComparisonPlay(): void {
    this.runner.togglePlay();
  }

  seekComparison(simTimeS: number): void {
    this.runner.seek(simTimeS);
  }

  setComparisonSpeed(speed: PlaybackSpeed): void {
    this.runner.setSpeed(speed);
  }

  setComparisonLoop(loop: boolean): void {
    this.runner.setLoop(loop);
  }

  stepComparisonPlayback(wallDeltaS: number): void {
    this.runner.stepPlayback(wallDeltaS);
  }

  getSynchronizedComparisonPoses(): Readonly<Record<PlanetId, SynchronizedPlanetPoseView>> {
    return this.runner.getSynchronizedPoses();
  }

  /**
   * Project the orchestrator's planet + verdict fields onto a `ShellState` slice so existing
   * shell components (`TopBar`, `RightPanel`, `Popovers`) stay synchronized without duplicating state.
   */
  projectToShellState(base: ShellState): ShellState {
    return {
      ...base,
      revision: this.state.revision,
      planet: this.state.activePlanet,
      previousPlanet: this.state.previousPlanet,
      planetChangedBanner: this.state.planetChangedBanner,
      planetCompiling: this.state.compiling,
      planetCompileError: this.state.compileError,
      planetSwitchRequestId: this.state.lastRequestId,
      verdictState: this.state.verdictState,
      verdictInvalidated: this.state.verdictInvalidated,
      verdictInvalidationReason: this.state.verdictInvalidationReason,
      previousVerdict: this.state.previousVerdict,
      verdictCode: this.state.verdictCode,
    };
  }

  /**
   * Build the `ShellAction` sequence equivalent for syncing a `useReducer(shellReducer, ...)`
   * consumer when switching to a target planet.
   */
  createShellSwitchAction(planet: PlanetId): ShellAction {
    return {
      type: "set_planet",
      planet,
      compiling: this.switchHandler !== null,
    };
  }

  /** Return all three planet IDs in canonical order with their current environment summaries. */
  listPlanetSummaries(): ReadonlyArray<{
    readonly planet: PlanetId;
    readonly active: boolean;
    readonly environment: PlanetEnvironmentSummary | null;
  }> {
    return COMPARE_PLANETS.map((planet) => ({
      planet,
      active: planet === this.state.activePlanet,
      environment: this.state.environments[planet],
    }));
  }
}

export function createPlanetSwitchCompareOrchestrator(
  options: PlanetSwitchCompareOrchestratorOptions,
): PlanetSwitchCompareOrchestrator {
  return new PlanetSwitchCompareOrchestrator(options);
}
