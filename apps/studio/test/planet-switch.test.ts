import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Applied,
  Body,
  Frame,
  PlatformTag,
  Project,
  RunEnded,
  RunStarted,
  Snapshot,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMPARE_PLANETS,
  FORBIDDEN_PREVIEW_COMPARE_TERMS,
  canonicalJson,
  type PlanetCompareExecutionRequest,
  type PlanetCompareExecutionResult,
  type PlanetCompareExecutor,
  type PlanetVerdictRecord,
} from "../src/planet-compare/index.ts";
import {
  ORCHESTRATOR_PLANETS,
  PLANET_ORCHESTRATOR_LABELS,
  PlanetSwitchCompareOrchestrator,
  PlanetSwitchCompareWorkspace,
  createPlanetSwitchCompareOrchestrator,
  triggerSourceToOrigin,
} from "../src/planet-switch/index.ts";
import {
  PLANET_SWITCH_INVALIDATION_LABEL,
  resolvePlanetSwitchFromMessages,
  type PlanetSwitchHandler,
  type PlanetSwitchOutcome,
  type PlanetSwitchRequest,
} from "../src/planetSwitch.ts";
import { createInitialShellState, type PlanetId } from "../src/state.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..", "..", "..");

function loadExampleProject(): Project {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "Project.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as Project;
}

function loadExampleRunStarted(): RunStarted {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "RunStarted.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as RunStarted;
}

/** Load planet Body definitions strictly from `data/bodies/*.json` (never hardcode gravity). */
function loadPlanetBody(planet: PlanetId): Body {
  const raw = readFileSync(
    resolve(REPO_ROOT, "data", "bodies", `${planet}.json`),
    "utf8",
  );
  return JSON.parse(raw) as Body;
}

function loadAllBodies(): Readonly<Record<PlanetId, Body>> {
  return {
    earth: loadPlanetBody("earth"),
    mars: loadPlanetBody("mars"),
    moon: loadPlanetBody("moon"),
  };
}

function makePlatformTag(overrides: Partial<PlatformTag> = {}): PlatformTag {
  return {
    ...loadExampleRunStarted().platform,
    ...overrides,
  };
}

function makeAppliedPlanetSwitch(params: {
  readonly id: string;
  readonly revision: number;
  readonly planet: PlanetId;
  readonly verdict: "none" | "valid" | "invalid";
  readonly current: Project;
}): Applied {
  return {
    type: "applied",
    revision: params.revision,
    id: params.id,
    cause: "publish",
    origin: "mouse",
    command: { type: "select_planet", planet: params.planet },
    changes: {
      world: {
        ...params.current.world,
        planet: params.planet,
      },
    },
    verdict: params.verdict,
  };
}

function makeVerdictRecord(params: {
  readonly planet: PlanetId;
  readonly seed: number;
  readonly nSamples: number;
  readonly nMet: number;
  readonly platform?: PlatformTag;
}): PlanetVerdictRecord {
  const nFailed = params.nSamples - params.nMet;
  const p = params.nSamples > 0 ? params.nMet / params.nSamples : null;
  return {
    badge: "sim",
    planet: params.planet,
    verdict_code: params.nMet > 0 ? "FEASIBLE_FOUND" : "NOT_FOUND_IN_BUDGET",
    definition_hash: `sha256:def-${params.planet}`,
    goal_hash: "sha256:goal-ramp-jump",
    assumptions_hash: `sha256:assump-${params.planet}`,
    duration_s: 2.0,
    timestep_s: 0.05,
    seed: params.seed,
    n_samples: params.nSamples,
    n_met: params.nMet,
    n_failed: nFailed,
    n_undetermined: 0,
    p_success: p,
    ci_low: p !== null ? Math.max(0, p - 0.15) : null,
    ci_high: p !== null ? Math.min(1, p + 0.15) : null,
    ci_method: "wilson_95",
    platform: params.platform ?? makePlatformTag(),
    sampled: ["ground_friction"],
    not_applied: [],
    model_labels: ["근사: 균일 중력(행성별 g 하나)"],
    labels: ["근사: 균일 중력(행성별 g 하나)"],
  };
}

function buildBallisticResult(params: {
  readonly request: PlanetCompareExecutionRequest;
  readonly body: Body;
  readonly platform?: PlatformTag;
}): PlanetCompareExecutionResult {
  const { request, body } = params;
  const g = body.gravity.value;
  const vx0 = 5.0;
  const vz0 = 4.0;
  const z0 = 0.25;
  const dt = 0.05;
  const steps = Math.max(1, Math.round(request.durationS / dt));
  const platform = params.platform ?? makePlatformTag();
  const baseStarted = loadExampleRunStarted();

  const started: RunStarted = {
    ...baseStarted,
    run_id: request.runRequest.id,
    kind: request.mode === "verdict" ? "verdict_sample" : "preview",
    project_id: request.projectId,
    revision: request.revision,
    planet: request.planet,
    seed: request.seed,
    timestep_s: dt,
    frame_every_ticks: 1,
    model_labels:
      body.atmosphere_density.value > 0
        ? ["근사: 집중 항력", "근사: 균일 중력(행성별 g 하나)"]
        : ["근사: 균일 중력(행성별 g 하나)"],
    platform,
  };

  const bodyId = started.bodies[0]?.id ?? "body-chassis";
  const frames: Frame[] = [];
  for (let tick = 0; tick <= steps; tick += 1) {
    const t = tick * dt;
    const zRaw = z0 + vz0 * t - 0.5 * g * t * t;
    const z = Math.max(0, zRaw);
    const x = vx0 * t;
    frames.push({
      type: "frame",
      run_id: started.run_id,
      tick,
      sim_time_s: Number(t.toFixed(6)),
      poses: [
        {
          body: bodyId,
          position: { x, y: 0, z },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    });
  }

  const ended: RunEnded = {
    type: "run_ended",
    run_id: started.run_id,
    last_tick: steps,
    end: {
      reason: "completed",
      trajectory: {
        hash: `sha256:${request.planet}-${request.seed}-${steps}`,
        platform,
      },
    },
    labels: started.model_labels,
  };

  const nSamples = request.nSamples ?? 20;
  const nMetByPlanet: Readonly<Record<PlanetId, number>> = {
    earth: Math.max(1, Math.round(nSamples * 0.4)),
    mars: Math.max(1, Math.round(nSamples * 0.7)),
    moon: Math.max(1, Math.round(nSamples * 0.9)),
  };

  return {
    planet: request.planet,
    started,
    frames,
    ended,
    verdict:
      request.mode === "verdict"
        ? makeVerdictRecord({
            planet: request.planet,
            seed: request.seed,
            nSamples,
            nMet: nMetByPlanet[request.planet],
            platform,
          })
        : null,
  };
}

function createCoreBackedSwitchHandler(
  projectRef: { current: Project },
  recorded: PlanetSwitchRequest[],
): PlanetSwitchHandler {
  return (req) => {
    recorded.push(req);
    const applied = makeAppliedPlanetSwitch({
      id: req.commandId,
      revision: req.baseRevision + 1,
      planet: req.toPlanet,
      verdict: "invalid",
      current: projectRef.current,
    });
    const runStarted: RunStarted = {
      ...loadExampleRunStarted(),
      run_id: req.recompile.id,
      revision: applied.revision,
      planet: req.toPlanet,
      definition_hash: `sha256:def-${req.toPlanet}-rev${applied.revision}`,
    };
    const outcome = resolvePlanetSwitchFromMessages({
      before: projectRef.current,
      applied,
      runStarted,
    });
    if (outcome.ok) {
      projectRef.current = {
        ...projectRef.current,
        world: { ...projectRef.current.world, planet: req.toPlanet },
      };
    }
    return outcome;
  };
}

describe("PlanetSwitchCompareOrchestrator (W-04, Issue #86)", () => {
  it("maps trigger sources to canonical protocol Origin values", () => {
    expect(triggerSourceToOrigin("topbar_radio")).toBe("mouse");
    expect(triggerSourceToOrigin("topbar_keyboard")).toBe("mouse");
    expect(triggerSourceToOrigin("compare_panel")).toBe("mouse");
    expect(triggerSourceToOrigin("voice")).toBe("voice");
    expect(triggerSourceToOrigin("agent")).toBe("agent");
    expect(triggerSourceToOrigin("xr")).toBe("xr");
    expect(triggerSourceToOrigin("mcp")).toBe("mcp");
  });

  it("switches Earth -> Mars -> Moon with design preserved, invalidates verdict, and syncs comparison baseline", async () => {
    const project = loadExampleProject();
    const designBefore = canonicalJson(project.design);
    const bodies = loadAllBodies();
    const projectRef = { current: project };
    const seenRequests: PlanetSwitchRequest[] = [];

    const orchestrator = createPlanetSwitchCompareOrchestrator({
      projectId: "four-wheel-car",
      project,
      revision: 3,
      initialPlanet: "earth",
      initialActiveVerdict: makeVerdictRecord({
        planet: "earth",
        seed: 7,
        nSamples: 20,
        nMet: 12,
      }),
      switchHandler: createCoreBackedSwitchHandler(projectRef, seenRequests),
      compareExecutor: async (req) =>
        buildBallisticResult({ request: req, body: bodies[req.planet] }),
      bodies,
    });

    // Initial state: Earth active with valid L2 verdict
    expect(orchestrator.getState().activePlanet).toBe("earth");
    expect(orchestrator.getState().verdictState).toBe("valid");
    expect(orchestrator.getState().verdictCode).toBe("FEASIBLE_FOUND");
    expect(orchestrator.getState().comparison.compareState.baselinePlanet).toBe("earth");
    expect(orchestrator.getState().environments.earth?.gravityMps2).toBe(bodies.earth.gravity.value);
    expect(orchestrator.getState().environments.mars?.gravityMps2).toBe(bodies.mars.gravity.value);
    expect(orchestrator.getState().environments.moon?.gravityMps2).toBe(bodies.moon.gravity.value);

    // No-op switch to Earth leaves valid verdict untouched and emits zero core requests
    const noop = await orchestrator.switchPlanet("earth", { trigger: "topbar_radio" });
    expect(noop.ok).toBe(true);
    if (noop.ok) expect(noop.noop).toBe(true);
    expect(seenRequests).toHaveLength(0);
    expect(orchestrator.getState().verdictState).toBe("valid");

    // Switch Earth -> Mars via voice trigger
    const toMars = await orchestrator.switchPlanet("mars", { trigger: "voice" });
    expect(toMars.ok).toBe(true);
    if (!toMars.ok || toMars.noop) return;
    expect(toMars.planet).toBe("mars");
    expect(toMars.revision).toBe(4);
    expect(toMars.designUnchanged).toBe(true);
    expect(toMars.recompiled).toBe(true);

    // Verify protocol C1/C4: select_planet command carries no gravity constants
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.publish.origin).toBe("voice");
    expect(Object.keys(seenRequests[0]!.publish.command).sort()).toEqual(["planet", "type"]);
    expect(seenRequests[0]!.designSnapshot).toBe(project.design);

    const afterMars = orchestrator.getState();
    expect(afterMars.activePlanet).toBe("mars");
    expect(afterMars.previousPlanet).toBe("earth");
    expect(afterMars.verdictState).toBe("invalid");
    expect(afterMars.verdictInvalidated).toBe(true);
    expect(afterMars.verdictInvalidationReason).toBe("planet_changed");
    expect(afterMars.previousVerdict).toEqual({
      code: "FEASIBLE_FOUND",
      planet: "earth",
      reason: "planet_changed",
    });
    expect(afterMars.comparison.compareState.baselinePlanet).toBe("mars");
    expect(canonicalJson(afterMars.project.design)).toBe(designBefore);

    // Step keyboard forward Mars -> Moon
    const toMoon = await orchestrator.stepPlanet(1, "topbar_keyboard");
    expect(toMoon.ok).toBe(true);
    if (!toMoon.ok || toMoon.noop) return;
    expect(toMoon.planet).toBe("moon");
    expect(toMoon.revision).toBe(5);
    expect(orchestrator.getState().activePlanet).toBe("moon");
    expect(orchestrator.getState().comparison.compareState.baselinePlanet).toBe("moon");
    expect(orchestrator.getState().switchHistory).toHaveLength(2);
    expect(orchestrator.getState().switchHistory.map((h) => h.status)).toEqual([
      "applied",
      "applied",
    ]);

    // Project onto ShellState keeps existing shell views synchronized
    const projected = orchestrator.projectToShellState(createInitialShellState({ mode: "judge" }));
    expect(projected.planet).toBe("moon");
    expect(projected.previousPlanet).toBe("mars");
    expect(projected.revision).toBe(5);
    expect(projected.verdictInvalidated).toBe(true);
    expect(projected.verdictInvalidationReason).toBe("planet_changed");

    orchestrator.dispose();
  });

  it("supersedes out-of-order in-flight planet switches without clobbering newer planet state", async () => {
    const project = loadExampleProject();
    const pending: Array<{
      readonly req: PlanetSwitchRequest;
      readonly resolve: (outcome: PlanetSwitchOutcome) => void;
    }> = [];

    const handler: PlanetSwitchHandler = (req) => {
      let resolveFn!: (outcome: PlanetSwitchOutcome) => void;
      const promise = new Promise<PlanetSwitchOutcome>((resolve) => {
        resolveFn = resolve;
      });
      pending.push({ req, resolve: resolveFn });
      return promise;
    };

    const orchestrator = new PlanetSwitchCompareOrchestrator({
      projectId: "car",
      project,
      revision: 1,
      switchHandler: handler,
    });

    const marsPromise = orchestrator.switchPlanet("mars", { trigger: "topbar_radio" });
    const moonPromise = orchestrator.switchPlanet("moon", { trigger: "topbar_radio" });

    expect(pending).toHaveLength(2);
    expect(orchestrator.getState().activePlanet).toBe("moon");
    expect(orchestrator.getState().compiling).toBe(true);

    // Resolve the newer Moon request first
    pending[1]!.resolve({
      ok: true,
      result: {
        planet: "moon",
        revision: 3,
        verdict: "invalid",
        designUnchanged: true,
        recompiled: true,
        definitionHash: "sha256:moon-rev3",
      },
    });
    const moonResult = await moonPromise;
    expect(moonResult.ok).toBe(true);
    if (moonResult.ok && !moonResult.noop) {
      expect(moonResult.superseded).toBe(false);
    }

    // Late Mars completion arrives afterward: MUST be marked superseded and NOT overwrite Moon
    pending[0]!.resolve({
      ok: true,
      result: {
        planet: "mars",
        revision: 2,
        verdict: "invalid",
        designUnchanged: true,
        recompiled: true,
        definitionHash: "sha256:mars-rev2",
      },
    });
    const marsResult = await marsPromise;
    expect(marsResult.ok).toBe(true);
    if (marsResult.ok && !marsResult.noop) {
      expect(marsResult.superseded).toBe(true);
    }

    const finalState = orchestrator.getState();
    expect(finalState.activePlanet).toBe("moon");
    expect(finalState.revision).toBe(3);
    expect(finalState.compiling).toBe(false);
    expect(finalState.switchPhase).toBe("recompiled");
    expect(finalState.switchHistory[0]!.status).toBe("superseded");
    expect(finalState.switchHistory[1]!.status).toBe("applied");

    orchestrator.dispose();
  });

  it("restores previous planet and comparison baseline when core rejects recompile", async () => {
    const project = loadExampleProject();
    const orchestrator = new PlanetSwitchCompareOrchestrator({
      projectId: "car",
      project,
      revision: 2,
      initialPlanet: "earth",
      switchHandler: () => ({
        ok: false,
        reasons: [{ code: "invalid_project", message: "wheel contact solver rejected" }],
      }),
    });

    const outcome = await orchestrator.switchPlanet("mars");
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.restoredPlanet).toBe("earth");
      expect(outcome.message).toContain("wheel contact solver rejected");
    }

    const state = orchestrator.getState();
    expect(state.activePlanet).toBe("earth");
    expect(state.switchPhase).toBe("failed");
    expect(state.compiling).toBe(false);
    expect(state.compileError).toContain("wheel contact solver rejected");
    expect(state.comparison.compareState.baselinePlanet).toBe("earth");
    expect(state.switchHistory[0]!.status).toBe("rejected");

    orchestrator.dispose();
  });

  it("runs L1 preview & L2 verdict 3-planet comparisons, syncs active verdict, and marks comparison stale on design edit", async () => {
    const project = loadExampleProject();
    const bodies = loadAllBodies();
    const seenCompareReqs: PlanetCompareExecutionRequest[] = [];

    const executor: PlanetCompareExecutor = async (req) => {
      seenCompareReqs.push(req);
      return buildBallisticResult({ request: req, body: bodies[req.planet] });
    };

    const orchestrator = new PlanetSwitchCompareOrchestrator({
      projectId: "four-wheel-car",
      project,
      revision: 1,
      initialPlanet: "earth",
      compareExecutor: executor,
      bodies,
    });

    // 1. Run L1 preview comparison (must NOT produce verdicts or populate activeVerdict)
    const previewState = await orchestrator.runComparison({
      mode: "preview",
      seed: 42,
      durationS: 1.5,
    });
    expect(previewState.allIdenticalInputsVerified).toBe(true);
    expect(previewState.platformComparison.status).toBe("comparable");
    expect(orchestrator.getState().comparison.open).toBe(true);
    expect(orchestrator.getState().comparison.stale).toBe(false);
    expect(orchestrator.getState().verdictState).toBe("none");
    expect(orchestrator.getState().activeVerdict).toBeNull();

    // Lower gravity planets reach strictly higher peak altitude on identical ballistic launch
    const earthH = previewState.slots.earth.metrics!.maxHeightM!;
    const marsH = previewState.slots.mars.metrics!.maxHeightM!;
    const moonH = previewState.slots.moon.metrics!.maxHeightM!;
    expect(moonH).toBeGreaterThan(marsH);
    expect(marsH).toBeGreaterThan(earthH);

    // Synchronized playback across all 3 planets at midpoint
    orchestrator.seekComparison(0.75);
    const poses = orchestrator.getSynchronizedComparisonPoses();
    for (const p of COMPARE_PLANETS) {
      expect(poses[p].simTimeS).toBeCloseTo(0.75, 5);
      expect(poses[p].poses.length).toBeGreaterThan(0);
    }

    // 2. Run L2 Monte Carlo verdict comparison -> active planet's verdict syncs automatically
    const verdictCompare = await orchestrator.runComparison({
      mode: "verdict",
      seed: 42,
      durationS: 1.5,
      nSamples: 20,
    });
    expect(verdictCompare.mode).toBe("verdict");
    expect(verdictCompare.platformComparison.status).toBe("comparable");
    expect(orchestrator.getState().verdictState).toBe("valid");
    expect(orchestrator.getState().verdictCode).toBe("FEASIBLE_FOUND");
    expect(orchestrator.getState().activeVerdict?.planet).toBe("earth");
    expect(orchestrator.getState().activeVerdict?.p_success).toBeCloseTo(0.4, 5);

    // Every single batch dispatched identical design fingerprints to Earth, Mars, and Moon
    expect(seenCompareReqs).toHaveLength(6);
    const verdictBatchReqs = seenCompareReqs.slice(3);
    expect(new Set(verdictBatchReqs.map((r) => r.designFingerprint)).size).toBe(1);
    expect(new Set(verdictBatchReqs.map((r) => r.scheduleFingerprint)).size).toBe(1);
    expect(new Set(verdictBatchReqs.map((r) => r.seed)).size).toBe(1);

    // 3. Reconciling a core Applied design mutation invalidates active verdict AND marks comparison stale
    const baseMat = project.design!.materials![0]!;
    const mutatedMaterials = [
      ...(project.design?.materials ?? []),
      {
        ...baseMat,
        id: "mat-test-extra",
        name: "Test Composite",
      },
    ];
    const designEditApplied: Applied = {
      type: "applied",
      revision: 2,
      id: "cmd-edit-mat",
      cause: "publish",
      origin: "agent",
      command: { type: "batch", commands: [] },
      changes: {
        materials: mutatedMaterials,
      },
      verdict: "invalid",
    };

    orchestrator.applyCoreApplied(designEditApplied);

    const afterEdit = orchestrator.getState();
    expect(afterEdit.revision).toBe(2);
    expect(afterEdit.verdictState).toBe("invalid");
    expect(afterEdit.verdictInvalidated).toBe(true);
    expect(afterEdit.verdictInvalidationReason).toBe("design_changed");
    expect(afterEdit.activeVerdict).toBeNull();
    expect(afterEdit.comparison.stale).toBe(true);
    expect(afterEdit.comparison.staleReason).toBe("design_changed");

    // 4. Reconciling a core Snapshot restores authoritative planet & revision
    const reconnectSnapshot: Snapshot = {
      type: "snapshot",
      project_id: "four-wheel-car",
      epoch: "epoch-99",
      revision: 10,
      verdict: "none",
      project: {
        ...project,
        world: { ...project.world, planet: "moon" },
      },
    };
    orchestrator.applyCoreSnapshot(reconnectSnapshot);
    expect(orchestrator.getState().activePlanet).toBe("moon");
    expect(orchestrator.getState().revision).toBe(10);
    expect(orchestrator.getState().comparison.compareState.baselinePlanet).toBe("moon");
    expect(orchestrator.getState().comparison.stale).toBe(false);

    orchestrator.dispose();
  });

  it("prevents recording a verdict for a non-active planet", () => {
    const project = loadExampleProject();
    const orchestrator = new PlanetSwitchCompareOrchestrator({
      projectId: "car",
      project,
      initialPlanet: "earth",
    });

    expect(() =>
      orchestrator.recordActivePlanetVerdict(
        makeVerdictRecord({ planet: "moon", seed: 1, nSamples: 10, nMet: 8 }),
      ),
    ).toThrow(/active planet is "earth"/);

    orchestrator.dispose();
  });
});

describe("PlanetSwitchCompareWorkspace DOM integration (W-04, Issue #86)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("switches planets, surfaces '무효: 행성 변경', toggles 3-planet compare panel, and runs L1 preview honestly", async () => {
    const project = loadExampleProject();
    const bodies = loadAllBodies();
    const projectRef = { current: project };
    const seenRequests: PlanetSwitchRequest[] = [];

    const orchestrator = new PlanetSwitchCompareOrchestrator({
      projectId: "four-wheel-car",
      project,
      revision: 1,
      initialPlanet: "earth",
      initialActiveVerdict: makeVerdictRecord({
        planet: "earth",
        seed: 0,
        nSamples: 20,
        nMet: 15,
      }),
      switchHandler: createCoreBackedSwitchHandler(projectRef, seenRequests),
      compareExecutor: async (req) =>
        buildBallisticResult({ request: req, body: bodies[req.planet] }),
      bodies,
    });

    act(() => {
      root.render(
        createElement(PlanetSwitchCompareWorkspace, {
          orchestrator,
          bodies,
        }),
      );
    });

    // Initially Earth active, comparison panel closed
    const section = container.querySelector("section.kin-planet-workspace")!;
    expect(section.getAttribute("data-active-planet")).toBe("earth");
    expect(section.getAttribute("data-compare-open")).toBe("false");
    expect(container.textContent).toContain(`${bodies.earth.gravity.value} m/s²`);

    // Click Mars in unified switcher
    const marsBtn = container.querySelector('[data-ctl="행성 선택: mars"]')!;
    await act(async () => {
      marsBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(section.getAttribute("data-active-planet")).toBe("mars");
    expect(container.textContent).toContain(PLANET_SWITCH_INVALIDATION_LABEL);
    expect(container.textContent).toContain("FEASIBLE_FOUND");
    expect(container.textContent).toContain(`${bodies.mars.gravity.value} m/s²`);

    // Open bound 3-planet comparison panel
    const toggleBtn = container.querySelector('[data-ctl="3행성 비교 토글"]')!;
    act(() => {
      toggleBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(section.getAttribute("data-compare-open")).toBe("true");
    expect(container.querySelector('[data-compare-panel="open"]')).not.toBeNull();

    // Run 3-planet L1 preview comparison directly from the bound view
    const runBtn = container.querySelector('[data-ctl="3행성 동시 실행"]')!;
    await act(async () => {
      runBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // All three planets render completed cards and Mars is baseline (matching active planet)
    for (const planet of ORCHESTRATOR_PLANETS) {
      const card = container.querySelector(`[data-planet-card="${planet}"]`);
      expect(card).not.toBeNull();
      expect(card?.querySelector('[data-planet-phase="completed"]')).not.toBeNull();
    }
    const compareText = container.querySelector('[data-compare-panel="open"]')?.textContent ?? "";
    for (const forbidden of FORBIDDEN_PREVIEW_COMPARE_TERMS) {
      expect(compareText).not.toContain(forbidden);
    }

    // Invalidating via design change displays stale banner in the open comparison panel
    act(() => {
      orchestrator.invalidateVerdict("design_changed");
    });
    expect(section.getAttribute("data-compare-stale")).toBe("true");
    expect(container.querySelector('[data-compare-stale-banner="true"]')?.textContent).toContain(
      PLANET_ORCHESTRATOR_LABELS.compareStaleDesignChanged,
    );

    orchestrator.dispose();
  });
});
