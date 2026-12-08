import type {
  Applied,
  DesignSpec,
  Origin,
  Project,
  ProjectChanges,
  Publish,
  Reason,
  Rejected,
  RunRequest,
  RunStarted,
  SelectPlanet,
  Snapshot,
  VerdictState,
} from "@kinetra/schemas";
import type { L2Verdict } from "@kinetra/ui";
import type { PlanetId, VerdictInvalidationReason } from "./state.ts";

/**
 * Planet-switch protocol and recompile contract (W-04a).
 *
 * Rules from docs/architecture/client-adapter.md:
 * - C1/C4: switching a planet sends only a `select_planet` command (`{ type: "select_planet", planet }`)
 *   wrapped in a `publish` message. The client never sends planet constants and never mutates the design.
 * - D1/D3: the client applies core `changes` verbatim without re-implementing the command applier.
 * - D5: when the core applies a planet switch, `applied.verdict` transitions to `"invalid"` if there was
 *   a valid verdict, and the UI surfaces "무효: 행성 변경".
 * - X-02a: recompile happens on the core for the unchanged design under the new planet constants
 *   (via a `run` request or core recompile hook).
 */

export const PLANET_SWITCH_INVALIDATION_LABEL = "무효: 행성 변경" as const;

export interface PlanetSwitchRequest {
  readonly commandId: string;
  readonly fromPlanet: PlanetId;
  readonly toPlanet: PlanetId;
  readonly baseRevision: number;
  readonly publish: Publish & { readonly command: SelectPlanet };
  readonly recompile: RunRequest;
  readonly designSnapshot: DesignSpec | null;
}

export interface PlanetSwitchResult {
  readonly planet: PlanetId;
  readonly revision: number;
  readonly verdict: VerdictState;
  readonly designUnchanged: boolean;
  readonly recompiled: boolean;
  readonly definitionHash?: string;
}

export type PlanetSwitchOutcome =
  | { readonly ok: true; readonly result: PlanetSwitchResult }
  | { readonly ok: false; readonly reasons: readonly Reason[] };

/**
 * Adapter boundary used by StudioShell when the user switches planets in the top bar.
 * Implementations may speak the live WebSocket core protocol (`Hub`) or an in-memory harness in tests.
 */
export interface PlanetSwitchHandler {
  (request: PlanetSwitchRequest): Promise<PlanetSwitchOutcome> | PlanetSwitchOutcome;
}

export function isPlanetId(value: string): value is PlanetId {
  return value === "earth" || value === "mars" || value === "moon";
}

export function createSelectPlanetCommand(planet: PlanetId): SelectPlanet {
  return { type: "select_planet", planet };
}

export function createSelectPlanetPublish(params: {
  readonly id: string;
  readonly baseRevision: number;
  readonly planet: PlanetId;
  readonly origin?: Origin;
}): Publish & { readonly command: SelectPlanet } {
  return {
    type: "publish",
    id: params.id,
    base_revision: params.baseRevision,
    command: createSelectPlanetCommand(params.planet),
    origin: params.origin ?? "mouse",
  };
}

/**
 * Build a minimal preview run request that asks the core (`X-02a`) to recompile the subscribed
 * document under the newly selected planet without modifying the project (`C7`).
 */
export function createRecompileRunRequest(params: {
  readonly id: string;
  readonly duration_s?: number;
  readonly seed?: number;
  readonly speed?: number;
}): RunRequest {
  return {
    type: "run",
    id: params.id,
    duration_s: params.duration_s ?? 0.02,
    seed: params.seed ?? 0,
    speed: params.speed ?? 0,
  };
}

export function buildPlanetSwitchRequest(params: {
  readonly commandId: string;
  readonly recompileId?: string;
  readonly fromPlanet: PlanetId;
  readonly toPlanet: PlanetId;
  readonly baseRevision: number;
  readonly origin?: Origin;
  readonly design?: DesignSpec | null;
}): PlanetSwitchRequest {
  return {
    commandId: params.commandId,
    fromPlanet: params.fromPlanet,
    toPlanet: params.toPlanet,
    baseRevision: params.baseRevision,
    publish: createSelectPlanetPublish({
      id: params.commandId,
      baseRevision: params.baseRevision,
      planet: params.toPlanet,
      origin: params.origin,
    }),
    recompile: createRecompileRunRequest({
      id: params.recompileId ?? `${params.commandId}-recompile`,
    }),
    designSnapshot: params.design ?? null,
  };
}

/**
 * Client-side D3 helper matching `kinetra_core.protocol.apply_changes`: swaps only the
 * sections present in `changes`, preserving `project.design` by reference when untouched.
 */
export function applyProjectChanges(project: Project, changes: ProjectChanges): Project {
  const d = project.design;
  const designChanged =
    changes.materials != null ||
    changes.parts != null ||
    changes.instances != null ||
    changes.joints != null ||
    changes.actuators != null ||
    changes.schedule != null;

  const design: DesignSpec | undefined = designChanged
    ? {
        materials: changes.materials ?? d?.materials,
        parts: changes.parts ?? d?.parts,
        instances: changes.instances ?? d?.instances,
        joints: changes.joints ?? d?.joints,
        actuators: changes.actuators ?? d?.actuators,
        schedule: changes.schedule ?? d?.schedule,
      }
    : d;

  return {
    design,
    world: changes.world ?? project.world,
    assumptions: changes.assumptions ?? project.assumptions,
  };
}

/** Returns true when `applied` is a planet switch (`select_planet`) that left every design section untouched. */
export function isDesignPreservingPlanetSwitch(applied: Applied): boolean {
  const isSelect =
    applied.command.type === "select_planet" ||
    (applied.command.type === "batch" &&
      applied.command.commands.some((cmd) => cmd.type === "select_planet"));
  if (!isSelect) return false;
  const c = applied.changes;
  return (
    c.materials == null &&
    c.parts == null &&
    c.instances == null &&
    c.joints == null &&
    c.actuators == null &&
    c.schedule == null &&
    c.world != null
  );
}

/** Derive the UI invalidation reason from a core `applied` message. */
export function invalidationReasonFromApplied(applied: Applied): VerdictInvalidationReason | null {
  if (applied.verdict !== "invalid") return null;
  if (
    applied.command.type === "select_planet" ||
    (applied.command.type === "batch" &&
      applied.command.commands.some((cmd) => cmd.type === "select_planet"))
  ) {
    return "planet_changed";
  }
  return "design_changed";
}

export interface CoreDocumentSnapshot {
  readonly project: Project;
  readonly revision: number;
  readonly verdict: VerdictState;
  readonly verdictCode: L2Verdict | null;
}

export interface AppliedPlanetSwitchUpdate {
  readonly project: Project;
  readonly planet: PlanetId;
  readonly revision: number;
  readonly verdict: VerdictState;
  readonly verdictInvalidated: boolean;
  readonly invalidationReason: VerdictInvalidationReason | null;
  readonly designUnchanged: boolean;
}

/**
 * Apply a core `Applied` message for a planet switch to the client's read-only document copy.
 * Enforces D1/D3 (never mutates design) and D5 (propagates `verdict: "invalid"` as `"planet_changed"`).
 */
export function reconcileAppliedPlanetSwitch(
  current: CoreDocumentSnapshot,
  applied: Applied,
): AppliedPlanetSwitchUpdate {
  const nextProject = applyProjectChanges(current.project, applied.changes);
  const designUnchanged = nextProject.design === current.project.design;
  const currentPlanet = current.project.world?.planet ?? "earth";
  const appliedPlanet = nextProject.world?.planet ?? currentPlanet;
  const nextPlanet = isPlanetId(appliedPlanet)
    ? appliedPlanet
    : isPlanetId(currentPlanet)
      ? currentPlanet
      : "earth";

  const planetChanged = appliedPlanet !== currentPlanet;
  const hadVerdict = current.verdict === "valid" || current.verdictCode !== null;
  const invalidated =
    applied.verdict === "invalid" || (planetChanged && hadVerdict);
  const invalidationReason: VerdictInvalidationReason | null = invalidated
    ? (invalidationReasonFromApplied(applied) ?? (planetChanged ? "planet_changed" : "design_changed"))
    : null;

  return {
    project: nextProject,
    planet: nextPlanet,
    revision: applied.revision,
    verdict: invalidated ? "invalid" : applied.verdict,
    verdictInvalidated: invalidated,
    invalidationReason,
    designUnchanged,
  };
}

/**
 * Extract the verified recompile result from the core protocol responses (`applied`, `run_started`, or `rejected`).
 */
export function resolvePlanetSwitchFromMessages(params: {
  readonly before: Project;
  readonly applied?: Applied;
  readonly runStarted?: RunStarted;
  readonly rejected?: Rejected;
}): PlanetSwitchOutcome {
  if (params.rejected) {
    return { ok: false, reasons: params.rejected.reasons };
  }
  if (!params.applied) {
    return {
      ok: false,
      reasons: [{ code: "invalid_command", message: "missing applied confirmation from core" }],
    };
  }
  const after = applyProjectChanges(params.before, params.applied.changes);
  const planet = after.world?.planet ?? "";
  if (!isPlanetId(planet)) {
    return {
      ok: false,
      reasons: [{ code: "invalid_project", message: `unsupported planet ${planet}` }],
    };
  }
  const designUnchanged = after.design === params.before.design;
  const recompiled =
    params.runStarted !== undefined &&
    params.runStarted.planet === planet &&
    params.runStarted.revision === params.applied.revision;

  return {
    ok: true,
    result: {
      planet,
      revision: params.applied.revision,
      verdict: params.applied.verdict,
      designUnchanged,
      recompiled,
      definitionHash: params.runStarted?.definition_hash,
    },
  };
}

/** Extract planet + verdict state from a core `Snapshot`. */
export function stateFromCoreSnapshot(snapshot: Snapshot): {
  readonly planet: PlanetId;
  readonly revision: number;
  readonly verdictState: VerdictState;
} {
  const rawPlanet = snapshot.project.world?.planet ?? "earth";
  return {
    planet: isPlanetId(rawPlanet) ? rawPlanet : "earth",
    revision: snapshot.revision,
    verdictState: snapshot.verdict,
  };
}
