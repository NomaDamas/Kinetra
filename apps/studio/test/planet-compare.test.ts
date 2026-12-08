import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Body,
  Frame,
  PlatformTag,
  Project,
  RunEnded,
  RunStarted,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMPARE_HONESTY_LABELS,
  COMPARE_PLANETS,
  FORBIDDEN_PREVIEW_COMPARE_TERMS,
  PlanetCompareRunner,
  PlanetCompareView,
  buildPlanetCompareRequests,
  comparePlanetPlatformTags,
  computePlanetTrajectoryMetrics,
  diffPlatformTags,
  samplePlanetPoseAtTime,
  summarizePlanetBody,
  validatePlanetExecutionResult,
  type PlanetCompareExecutionRequest,
  type PlanetCompareExecutionResult,
  type PlanetCompareExecutor,
  type PlanetVerdictRecord,
} from "../src/planet-compare/index.ts";
import type { PlanetId } from "../src/state.ts";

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

/** Load planet Body definitions strictly from `data/bodies/*.json` (never hardcode gravity literals). */
function loadPlanetBody(planet: PlanetId): Body {
  const raw = readFileSync(
    resolve(REPO_ROOT, "data", "bodies", `${planet}.json`),
    "utf8",
  );
  return JSON.parse(raw) as Body;
}

function loadAllPlanetBodies(): Readonly<Record<PlanetId, Body>> {
  return {
    earth: loadPlanetBody("earth"),
    mars: loadPlanetBody("mars"),
    moon: loadPlanetBody("moon"),
  };
}

function makePlatformTag(overrides: Partial<PlatformTag> = {}): PlatformTag {
  const base = loadExampleRunStarted().platform;
  return {
    ...base,
    ...overrides,
  };
}

/**
 * Deterministic ballistic trajectory builder using the body's cited gravity from `data/bodies/*.json`.
 * Higher gravity lands sooner and reaches lower peak altitude; lower gravity travels farther and higher.
 */
function buildBallisticStream(params: {
  readonly request: PlanetCompareExecutionRequest;
  readonly body: Body;
  readonly platform?: PlatformTag;
  readonly addBreakAtTick?: number;
  readonly endReason?: "completed" | "stopped" | "failed";
}): {
  readonly started: RunStarted;
  readonly frames: readonly Frame[];
  readonly ended: RunEnded;
} {
  const { request, body } = params;
  const g = body.gravity.value;
  const vx0 = 6.0;
  const vz0 = 5.0;
  const z0 = 0.2;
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

  const frames: Frame[] = [];
  for (let tick = 0; tick <= steps; tick += 1) {
    const t = Number((tick * dt).toFixed(6));
    const rawZ = z0 + vz0 * t - 0.5 * g * t * t;
    const z = Math.max(0, rawZ);
    const x = vx0 * t * (z > 0 || tick === 0 ? 1 : 0.75);
    const events: NonNullable<Frame["events"]> = [];
    if (params.addBreakAtTick !== undefined && tick === params.addBreakAtTick) {
      events.push({
        kind: "break",
        tick,
        reason: "over_threshold",
        joint: "axle-rl",
        load: { value: 920, unit: "N" },
        threshold: { value: 800, unit: "N" },
      });
    }
    frames.push({
      type: "frame",
      run_id: started.run_id,
      tick,
      sim_time_s: t,
      poses: [
        {
          body: "chassis-1",
          position: { x, y: 0, z },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      events,
    });
  }

  const endReason = params.endReason ?? "completed";
  const fakeHex = request.planet === "earth" ? "1" : request.planet === "mars" ? "2" : "3";
  const hash = `sha256:${fakeHex.repeat(64)}`;
  const ended: RunEnded =
    endReason === "failed"
      ? {
          type: "run_ended",
          run_id: started.run_id,
          last_tick: steps,
          end: { reason: "failed" },
          labels: ["엔진 수렴 실패"],
        }
      : {
          type: "run_ended",
          run_id: started.run_id,
          last_tick: steps,
          end: {
            reason: endReason,
            trajectory: {
              hash,
              platform,
            },
          },
          labels: [],
        };

  return { started, frames, ended };
}

function wilson95(k: number, n: number): readonly [number, number] {
  const z = 1.959963984540054;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, Math.min(p, centre - half)), Math.min(1, Math.max(p, centre + half))];
}

function makePlanetVerdict(params: {
  readonly request: PlanetCompareExecutionRequest;
  readonly started: RunStarted;
  readonly nMet: number;
  readonly nFailed: number;
  readonly nUndetermined?: number;
  readonly verdictCode?: PlanetVerdictRecord["verdict_code"];
  readonly platform?: PlatformTag;
}): PlanetVerdictRecord {
  const nUndetermined = params.nUndetermined ?? 0;
  const nSamples = params.nMet + params.nFailed + nUndetermined;
  const determined = params.nMet + params.nFailed;
  const pSuccess = determined > 0 ? params.nMet / determined : null;
  const ci = determined > 0 ? wilson95(params.nMet, determined) : [null, null] as const;

  return {
    badge: "sim",
    planet: params.request.planet,
    verdict_code: params.verdictCode ?? "FEASIBLE_FOUND",
    definition_hash: params.started.definition_hash,
    goal_hash: params.request.goalHash ?? `sha256:${"a".repeat(64)}`,
    assumptions_hash: `sha256:${"b".repeat(64)}`,
    duration_s: params.request.durationS,
    timestep_s: params.started.timestep_s,
    seed: params.request.seed,
    n_samples: nSamples,
    n_met: params.nMet,
    n_failed: params.nFailed,
    n_undetermined: nUndetermined,
    p_success: pSuccess,
    ci_low: ci[0],
    ci_high: ci[1],
    ci_method: "wilson_95",
    platform: params.platform ?? params.started.platform,
    sampled: ["ground_friction"],
    not_applied: [],
    model_labels: params.started.model_labels ?? [],
    labels: [
      "몬테카를로 판정: 가정표의 분포에서 뽑은 표본마다 시뮬을 한 번씩 돌려 성공 조건을 평가했다",
    ],
  };
}

describe("W-04b PlanetCompareRunner — parallel execution, identity, playback & deltas", () => {
  it("dispatches Earth, Mars, and Moon in parallel with identical design, seed, and schedule without mutating design", async () => {
    const project = loadExampleProject();
    const designJsonBefore = JSON.stringify(project.design);
    const bodies = loadAllPlanetBodies();

    const startedOrder: PlanetId[] = [];
    const seenRequests = new Map<PlanetId, PlanetCompareExecutionRequest>();
    const resolvers = new Map<PlanetId, (res: PlanetCompareExecutionResult) => void>();

    const executor: PlanetCompareExecutor = (request) => {
      startedOrder.push(request.planet);
      seenRequests.set(request.planet, request);
      return new Promise<PlanetCompareExecutionResult>((resolve) => {
        resolvers.set(request.planet, resolve);
      });
    };

    const runner = new PlanetCompareRunner({ executor, bodies });
    const runPromise = runner.runAll({
      project,
      projectId: "four-wheel-car",
      revision: 7,
      seed: 42,
      durationS: 2.0,
      mode: "preview",
      bodies,
    });

    // All three planets must be invoked concurrently before any single planet resolves.
    expect(startedOrder).toEqual(["earth", "mars", "moon"]);
    expect(runner.getState().running).toBe(true);
    expect(runner.getState().allIdenticalInputsVerified).toBe(true);

    for (const planet of COMPARE_PLANETS) {
      const req = seenRequests.get(planet)!;
      expect(req.seed).toBe(42);
      expect(req.durationS).toBe(2.0);
      expect(req.designSnapshot).toBe(project.design);
      expect(req.schedule).toBe(project.design?.schedule);
      expect(req.designFingerprint).toBe(seenRequests.get("earth")!.designFingerprint);
      expect(req.scheduleFingerprint).toBe(seenRequests.get("earth")!.scheduleFingerprint);
      expect(req.runRequest.seed).toBe(42);
      expect(req.runRequest.duration_s).toBe(2.0);
    }

    // Resolve out of order (Moon -> Earth -> Mars) to confirm independent parallel completion.
    for (const planet of ["moon", "earth", "mars"] as const) {
      const req = seenRequests.get(planet)!;
      const stream = buildBallisticStream({
        request: req,
        body: bodies[planet],
        addBreakAtTick: planet === "earth" ? 12 : undefined,
      });
      resolvers.get(planet)!({
        planet,
        ...stream,
        verdict: null,
      });
    }

    const finalState = await runPromise;
    expect(finalState.running).toBe(false);
    expect(JSON.stringify(project.design)).toBe(designJsonBefore);
    expect(finalState.platformComparison.status).toBe("comparable");

    // Peak altitude must strictly increase as gravity decreases (Earth < Mars < Moon).
    const earthRow = finalState.deltaTable.find((r) => r.planet === "earth")!;
    const marsRow = finalState.deltaTable.find((r) => r.planet === "mars")!;
    const moonRow = finalState.deltaTable.find((r) => r.planet === "moon")!;

    expect(earthRow.isBaseline).toBe(true);
    expect(earthRow.maxHeightM!).toBeLessThan(marsRow.maxHeightM!);
    expect(marsRow.maxHeightM!).toBeLessThan(moonRow.maxHeightM!);
    expect(marsRow.deltaMaxHeightM!).toBeGreaterThan(0);
    expect(moonRow.deltaMaxHeightM!).toBeGreaterThan(marsRow.deltaMaxHeightM!);
    expect(earthRow.breakCount).toBe(1);
    expect(marsRow.breakCount).toBe(0);
    expect(marsRow.deltaBreakCount).toBe(-1);

    // Preview mode must never leak any L2 verdict fields (V1).
    for (const row of finalState.deltaTable) {
      expect(row.pSuccess).toBeNull();
      expect(row.ciLow).toBeNull();
      expect(row.ciHigh).toBeNull();
      expect(row.verdictCode).toBeNull();
      expect(row.deltaPSuccess).toBeNull();
      expect(row.deltaPSuccessWithheldByPlatform).toBe(false);
    }
  });

  it("rejects V1 violation if an adapter attaches a Monte Carlo verdict to a preview comparison run", async () => {
    const project = loadExampleProject();
    const bodies = loadAllPlanetBodies();

    const executor: PlanetCompareExecutor = async (request) => {
      const stream = buildBallisticStream({ request, body: bodies[request.planet] });
      return {
        planet: request.planet,
        ...stream,
        verdict:
          request.planet === "mars"
            ? makePlanetVerdict({ request, started: stream.started, nMet: 8, nFailed: 2 })
            : null,
      };
    };

    const runner = new PlanetCompareRunner({ executor, bodies });
    const state = await runner.runAll({
      project,
      projectId: "four-wheel-car",
      revision: 1,
      seed: 1,
      durationS: 1.0,
      mode: "preview",
    });

    expect(state.slots.mars.phase).toBe("error");
    expect(state.slots.mars.errorMessage).toContain("V1 violation");
    expect(state.slots.earth.phase).toBe("completed");
    expect(state.slots.moon.phase).toBe("completed");
  });

  it("computes verdict deltas when platform tags match and withholds p_success delta when platform tags differ (H1/H2/H5)", async () => {
    const project = loadExampleProject();
    const bodies = loadAllPlanetBodies();
    const linuxTag = makePlatformTag({
      os: { kind: "linux", kernel_release: "6.8.0" },
      cpu: { architecture: "x86_64", model: "AMD EPYC" },
    });
    const macTag = makePlatformTag({
      os: { kind: "macos", kernel_release: "24.6.0" },
      cpu: { architecture: "arm64", model: "Apple M2 Pro" },
    });

    // 1. All matching platform tags -> comparable, deltaPSuccess computed accurately
    const matchingRunner = new PlanetCompareRunner({
      bodies,
      executor: async (request) => {
        const stream = buildBallisticStream({
          request,
          body: bodies[request.planet],
          platform: linuxTag,
        });
        const met = request.planet === "earth" ? 6 : request.planet === "mars" ? 14 : 18;
        return {
          planet: request.planet,
          ...stream,
          verdict: makePlanetVerdict({
            request,
            started: stream.started,
            nMet: met,
            nFailed: 20 - met,
            platform: linuxTag,
          }),
        };
      },
    });

    const matched = await matchingRunner.runAll({
      project,
      projectId: "four-wheel-car",
      revision: 2,
      seed: 17,
      durationS: 1.5,
      mode: "verdict",
      nSamples: 20,
    });

    expect(matched.platformComparison.status).toBe("comparable");
    const earthMatched = matched.deltaTable.find((r) => r.planet === "earth")!;
    const marsMatched = matched.deltaTable.find((r) => r.planet === "mars")!;
    const moonMatched = matched.deltaTable.find((r) => r.planet === "moon")!;

    expect(earthMatched.pSuccess).toBeCloseTo(0.3, 6);
    expect(marsMatched.pSuccess).toBeCloseTo(0.7, 6);
    expect(moonMatched.pSuccess).toBeCloseTo(0.9, 6);
    expect(marsMatched.deltaPSuccess).toBeCloseTo(0.4, 6);
    expect(moonMatched.deltaPSuccess).toBeCloseTo(0.6, 6);
    expect(marsMatched.deltaPSuccessWithheldByPlatform).toBe(false);

    // Switching baseline planet to Mars recomputes all deltas relative to Mars
    matchingRunner.setBaselinePlanet("mars");
    const rebased = matchingRunner.getState();
    const earthAfterRebase = rebased.deltaTable.find((r) => r.planet === "earth")!;
    const moonAfterRebase = rebased.deltaTable.find((r) => r.planet === "moon")!;
    expect(earthAfterRebase.deltaPSuccess).toBeCloseTo(-0.4, 6);
    expect(moonAfterRebase.deltaPSuccess).toBeCloseTo(0.2, 6);

    // 2. Moon executed on a different PlatformTag -> not_comparable, Moon's deltaPSuccess withheld (H5)
    const mismatchedRunner = new PlanetCompareRunner({
      bodies,
      executor: async (request) => {
        const tag = request.planet === "moon" ? macTag : linuxTag;
        const stream = buildBallisticStream({
          request,
          body: bodies[request.planet],
          platform: tag,
        });
        const met = request.planet === "earth" ? 6 : request.planet === "mars" ? 14 : 18;
        return {
          planet: request.planet,
          ...stream,
          verdict: makePlanetVerdict({
            request,
            started: stream.started,
            nMet: met,
            nFailed: 20 - met,
            platform: tag,
          }),
        };
      },
    });

    const mismatched = await mismatchedRunner.runAll({
      project,
      projectId: "four-wheel-car",
      revision: 2,
      seed: 17,
      durationS: 1.5,
      mode: "verdict",
      nSamples: 20,
    });

    expect(mismatched.platformComparison.status).toBe("not_comparable");
    expect(mismatched.platformComparison.pairwiseDiffs.length).toBeGreaterThan(0);
    const marsMis = mismatched.deltaTable.find((r) => r.planet === "mars")!;
    const moonMis = mismatched.deltaTable.find((r) => r.planet === "moon")!;

    expect(marsMis.platformMatchesBaseline).toBe(true);
    expect(marsMis.deltaPSuccess).toBeCloseTo(0.4, 6);
    expect(moonMis.platformMatchesBaseline).toBe(false);
    expect(moonMis.deltaPSuccess).toBeNull();
    expect(moonMis.deltaPSuccessWithheldByPlatform).toBe(true);
  });

  it("synchronizes playback across all 3 planets with strict interpolation and zero extrapolation (F2/F4/X-12)", async () => {
    const project = loadExampleProject();
    const bodies = loadAllPlanetBodies();

    const runner = new PlanetCompareRunner({
      bodies,
      executor: async (request) => {
        // Mars ends earlier (stopped at 0.5 s) while Earth and Moon run full 1.0 s.
        const effectiveDuration = request.planet === "mars" ? 0.5 : request.durationS;
        const stream = buildBallisticStream({
          request: { ...request, durationS: effectiveDuration },
          body: bodies[request.planet],
          endReason: request.planet === "mars" ? "stopped" : "completed",
        });
        return { planet: request.planet, ...stream, verdict: null };
      },
    });

    await runner.runAll({
      project,
      projectId: "four-wheel-car",
      revision: 0,
      seed: 5,
      durationS: 1.0,
      mode: "preview",
    });

    expect(runner.getState().playback.maxDurationS).toBeCloseTo(1.0, 5);
    runner.setSpeed(2);
    runner.play();
    runner.stepPlayback(0.125); // +0.25 s sim time at 2x speed

    const midPoses = runner.getSynchronizedPoses();
    expect(runner.getState().playback.simTimeS).toBeCloseTo(0.25, 5);
    expect(midPoses.earth.clampedTimeS).toBeCloseTo(0.25, 5);
    expect(midPoses.mars.clampedTimeS).toBeCloseTo(0.25, 5);
    expect(midPoses.moon.clampedTimeS).toBeCloseTo(0.25, 5);
    expect(midPoses.mars.reachedEnd).toBe(false);

    // Advance past Mars's 0.5 s end: Mars must clamp to its last frame without extrapolating (F4).
    runner.seek(0.8);
    const latePoses = runner.getSynchronizedPoses();
    expect(latePoses.earth.clampedTimeS).toBeCloseTo(0.8, 5);
    expect(latePoses.moon.clampedTimeS).toBeCloseTo(0.8, 5);
    expect(latePoses.mars.clampedTimeS).toBeCloseTo(0.5, 5);
    expect(latePoses.mars.reachedEnd).toBe(true);
    const marsLastFrame = runner.getState().slots.mars.frames.at(-1)!;
    expect(latePoses.mars.poses[0]!.position).toEqual(marsLastFrame.poses[0]!.position);
  });

  it("validates request inputs, platform-tag diffs, and helper utilities", () => {
    const project = loadExampleProject();
    expect(() =>
      buildPlanetCompareRequests(
        {
          project,
          projectId: "p",
          revision: 0,
          seed: -1,
          durationS: 1,
          mode: "preview",
        },
        "batch-1",
      ),
    ).toThrow(RangeError);

    expect(() =>
      buildPlanetCompareRequests(
        {
          project,
          projectId: "p",
          revision: 0,
          seed: 0,
          durationS: 1,
          mode: "verdict",
        },
        "batch-1",
      ),
    ).toThrow(RangeError);

    const a = makePlatformTag();
    const b = makePlatformTag({
      threads: { physics: 4, solver: 2 },
      core_build: { commit: "deadbeef" },
    });
    expect(diffPlatformTags(a, a)).toEqual([]);
    expect(diffPlatformTags(a, b)).toEqual(["core_build", "threads"]);

    const report = comparePlanetPlatformTags({ earth: a, mars: a, moon: b });
    expect(report.status).toBe("not_comparable");
    expect(report.pairwiseDiffs).toHaveLength(2);

    const earthSummary = summarizePlanetBody(loadPlanetBody("earth"));
    expect(earthSummary.planet).toBe("earth");
    expect(earthSummary.gravityBadge).toBe("cite");
    expect(earthSummary.groundFrictionBadge).toBe("estimate");

    const emptySample = samplePlanetPoseAtTime("earth", [], 0.5);
    expect(emptySample.tick).toBeNull();
    expect(emptySample.poses).toEqual([]);

    // Sanity check metrics + result validation on a single stream
    const reqs = buildPlanetCompareRequests(
      {
        project,
        projectId: "p",
        revision: 0,
        seed: 3,
        durationS: 0.5,
        mode: "preview",
      },
      "batch-2",
    );
    const stream = buildBallisticStream({ request: reqs.earth, body: loadPlanetBody("earth") });
    validatePlanetExecutionResult(reqs.earth, { planet: "earth", ...stream, verdict: null });
    const metrics = computePlanetTrajectoryMetrics({ planet: "earth", ...stream });
    expect(metrics.frameCount).toBe(stream.frames.length);
    expect(metrics.horizontalDistanceM!).toBeGreaterThan(0);
  });
});

describe("W-04b PlanetCompareView DOM — V1 honesty labels, delta table & platform-tag banner", () => {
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

  it("renders side-by-side Earth/Mars/Moon preview comparison with L1 honesty labels and zero forbidden verdict terms", async () => {
    const project = loadExampleProject();
    const bodies = loadAllPlanetBodies();
    const runner = new PlanetCompareRunner({
      bodies,
      initialMode: "preview",
      initialSeed: 9,
      initialDurationS: 1.0,
      executor: async (request) => {
        const stream = buildBallisticStream({ request, body: bodies[request.planet] });
        return { planet: request.planet, ...stream, verdict: null };
      },
    });

    await runner.runAll({
      project,
      projectId: "four-wheel-car",
      revision: 3,
      seed: 9,
      durationS: 1.0,
      mode: "preview",
      bodies,
    });

    act(() => {
      root.render(
        createElement(PlanetCompareView, {
          runner,
          project,
          projectId: "four-wheel-car",
          revision: 3,
          bodies,
        }),
      );
    });

    expect(container.querySelectorAll("[data-planet-card]")).toHaveLength(3);
    expect(container.querySelectorAll("[data-delta-row]")).toHaveLength(3);
    expect(container.textContent).toContain(COMPARE_HONESTY_LABELS.previewMode);
    expect(container.textContent).toContain(COMPARE_HONESTY_LABELS.noAutoAdaptNotice);
    expect(container.querySelector('[data-identical-inputs="verified"]')).not.toBeNull();
    expect(container.querySelector('[data-platform-banner="comparable"]')).not.toBeNull();

    // Strict V1 check: no verdict terminology anywhere in preview comparison DOM.
    const text = container.textContent ?? "";
    for (const forbidden of FORBIDDEN_PREVIEW_COMPARE_TERMS) {
      expect(text).not.toContain(forbidden);
    }

    // Clicking "기준으로" on Mars rebases the delta table to Mars.
    const marsBaselineBtn = container.querySelector('[data-ctl="기준 행성 선택: mars"]');
    expect(marsBaselineBtn).not.toBeNull();
    act(() => {
      marsBaselineBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(runner.getState().baselinePlanet).toBe("mars");
    expect(container.querySelector('[data-compare-delta-table]')?.getAttribute("aria-label")).toContain(
      "기준: 화성",
    );
  });

  it("renders L2 Monte Carlo verdict comparison and surfaces platform mismatch warning when tags differ", async () => {
    const project = loadExampleProject();
    const bodies = loadAllPlanetBodies();
    const tagA = makePlatformTag({ os: { kind: "linux", kernel_release: "6.8.0" } });
    const tagB = makePlatformTag({ os: { kind: "macos", kernel_release: "24.6.0" } });

    const runner = new PlanetCompareRunner({
      bodies,
      initialMode: "verdict",
      initialSeed: 12,
      initialDurationS: 1.0,
      executor: async (request) => {
        const tag = request.planet === "moon" ? tagB : tagA;
        const stream = buildBallisticStream({
          request,
          body: bodies[request.planet],
          platform: tag,
        });
        const met = request.planet === "earth" ? 5 : request.planet === "mars" ? 10 : 15;
        return {
          planet: request.planet,
          ...stream,
          verdict: makePlanetVerdict({
            request,
            started: stream.started,
            nMet: met,
            nFailed: 20 - met,
            platform: tag,
          }),
        };
      },
    });

    await runner.runAll({
      project,
      projectId: "four-wheel-car",
      revision: 4,
      seed: 12,
      durationS: 1.0,
      mode: "verdict",
      nSamples: 20,
      bodies,
    });

    act(() => {
      root.render(
        createElement(PlanetCompareView, {
          runner,
          project,
          projectId: "four-wheel-car",
          revision: 4,
          bodies,
        }),
      );
    });

    expect(container.querySelector('[data-platform-banner="not_comparable"]')).not.toBeNull();
    expect(container.textContent).toContain(COMPARE_HONESTY_LABELS.platformMismatchWarning);
    expect(container.textContent).toContain(COMPARE_HONESTY_LABELS.ciNotice);

    // Mars shares Earth's tag -> numeric percentage-point delta rendered (+25.0%p)
    expect(container.querySelector('[data-delta-p="mars"]')?.textContent).toBe("+25.0%p");
    // Moon has mismatched tag -> delta withheld (H5)
    expect(container.querySelector('[data-delta-p="moon"]')?.textContent).toContain("비교 불가");
    expect(container.querySelector('[data-platform-match="moon"]')?.textContent).toContain("불일치");
  });
});
