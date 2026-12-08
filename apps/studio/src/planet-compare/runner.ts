/**
 * Three-planet parallel comparison runner controller (`PlanetCompareRunner`, W-04b, Issue #88).
 *
 * Launches Earth, Mars, and Moon concurrently with:
 * - the exact same read-only `DesignSpec` reference (zero per-planet auto-adaptation),
 * - the exact same `seed`, `durationS`, and `ControlSchedule` / `RecordedControl[]`,
 * - synchronized simulation-time playback across all three recorded streams (F2/F4/X-12),
 * - cross-planet trajectory & verdict delta table with H1/H2/H5 platform-tag verification,
 * - strict V1 honesty separation between L1 preview comparison and L2 Monte Carlo verdict comparison.
 */

import type { Body, PlatformTag, RunRequest } from "@kinetra/schemas";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  COMPARE_PLANETS,
  DEFAULT_BASELINE_PLANET,
  MAX_COMPARE_SEED,
  PLAYBACK_SPEEDS,
  canonicalJson,
  comparePlanetPlatformTags,
  summarizePlanetBody,
  type PlanetCompareExecutionRequest,
  type PlanetCompareExecutionResult,
  type PlanetCompareExecutor,
  type PlanetCompareMode,
  type PlanetCompareRunConfig,
  type PlanetCompareState,
  type PlanetRunSlot,
  type PlaybackSpeed,
  type SynchronizedPlanetPoseView,
} from "./contract.ts";
import {
  buildPlanetDeltaTable,
  computePlanetTrajectoryMetrics,
  resolveSlotPlatformTag,
  samplePlanetPoseAtTime,
} from "./metrics.ts";

export type PlanetCompareListener = (state: PlanetCompareState) => void;

function createEmptySlot(planet: PlanetId, body?: Body): PlanetRunSlot {
  return {
    planet,
    labelKo: PLANET_LABELS[planet],
    phase: "idle",
    request: null,
    started: null,
    frames: [],
    ended: null,
    verdict: null,
    metrics: null,
    environment: body ? summarizePlanetBody(body) : null,
    modelLabels: [],
    endLabels: [],
    errorMessage: null,
  };
}

function createInitialSlots(
  bodies?: Partial<Readonly<Record<PlanetId, Body>>>,
): Readonly<Record<PlanetId, PlanetRunSlot>> {
  return {
    earth: createEmptySlot("earth", bodies?.earth),
    mars: createEmptySlot("mars", bodies?.mars),
    moon: createEmptySlot("moon", bodies?.moon),
  };
}

function deriveMaxDurationS(slots: Readonly<Record<PlanetId, PlanetRunSlot>>): number {
  let maxDur = 0;
  for (const planet of COMPARE_PLANETS) {
    const slot = slots[planet];
    const lastFrame = slot.frames[slot.frames.length - 1];
    const dur = lastFrame ? lastFrame.sim_time_s : (slot.metrics?.durationS ?? 0);
    if (Number.isFinite(dur) && dur > maxDur) {
      maxDur = dur;
    }
  }
  return maxDur;
}

function collectPlatformTags(
  slots: Readonly<Record<PlanetId, PlanetRunSlot>>,
): Readonly<Record<PlanetId, PlatformTag | null>> {
  return {
    earth: resolveSlotPlatformTag(slots.earth),
    mars: resolveSlotPlatformTag(slots.mars),
    moon: resolveSlotPlatformTag(slots.moon),
  };
}

/**
 * Verify that all three planet requests carry identical `designFingerprint`, `scheduleFingerprint`,
 * `seed`, and `durationS`.
 */
export function verifyIdenticalCompareInputs(
  slots: Readonly<Record<PlanetId, PlanetRunSlot>>,
): boolean {
  const reqs = COMPARE_PLANETS.map((p) => slots[p].request);
  const first = reqs[0];
  if (!first) return false;
  for (const req of reqs) {
    if (!req) return false;
    if (req.designFingerprint !== first.designFingerprint) return false;
    if (req.scheduleFingerprint !== first.scheduleFingerprint) return false;
    if (req.seed !== first.seed) return false;
    if (req.durationS !== first.durationS) return false;
    if (req.mode !== first.mode) return false;
    if (req.nSamples !== first.nSamples) return false;
  }
  return true;
}

/**
 * Build the three parallel `PlanetCompareExecutionRequest` payloads for Earth, Mars, and Moon
 * from one immutable `PlanetCompareRunConfig`.
 *
 * Validates seed, duration, and Monte Carlo sample count before dispatching any run.
 */
export function buildPlanetCompareRequests(
  config: PlanetCompareRunConfig,
  batchId: string,
): Readonly<Record<PlanetId, PlanetCompareExecutionRequest>> {
  if (!Number.isInteger(config.seed) || config.seed < 0 || config.seed > MAX_COMPARE_SEED) {
    throw new RangeError(
      `seed must be an integer in 0..${MAX_COMPARE_SEED}, got ${String(config.seed)}`,
    );
  }
  if (!Number.isFinite(config.durationS) || config.durationS <= 0) {
    throw new RangeError(`durationS must be finite and > 0, got ${String(config.durationS)}`);
  }
  if (config.mode === "verdict") {
    const n = config.nSamples;
    if (n === undefined || !Number.isInteger(n) || n < 1) {
      throw new RangeError(`verdict comparison requires integer nSamples >= 1, got ${String(n)}`);
    }
  }

  const designSnapshot = config.project.design ?? null;
  const schedule = designSnapshot?.schedule ?? null;
  const designFingerprint = canonicalJson(designSnapshot);
  const scheduleFingerprint = canonicalJson(schedule);
  const frozenControls = config.controls ? Object.freeze([...config.controls]) : undefined;

  const makeReq = (planet: PlanetId): PlanetCompareExecutionRequest => {
    const runRequest: RunRequest = {
      type: "run",
      id: `${batchId}-${planet}`,
      duration_s: config.durationS,
      seed: config.seed,
      speed: 0,
      ...(frozenControls ? { controls: [...frozenControls] } : {}),
    };
    return {
      batchId,
      planet,
      mode: config.mode,
      projectId: config.projectId,
      revision: config.revision,
      seed: config.seed,
      durationS: config.durationS,
      nSamples: config.mode === "verdict" ? config.nSamples : undefined,
      goalHash: config.goalHash,
      designSnapshot,
      designFingerprint,
      scheduleFingerprint,
      schedule,
      runRequest,
      controls: frozenControls,
    };
  };

  return {
    earth: makeReq("earth"),
    mars: makeReq("mars"),
    moon: makeReq("moon"),
  };
}

/**
 * Validate an execution result against its request and V1 honesty invariants.
 * Throws a descriptive error if the adapter returned a mismatched planet, seed,
 * or attempted to attach a verdict to a preview run.
 */
export function validatePlanetExecutionResult(
  request: PlanetCompareExecutionRequest,
  result: PlanetCompareExecutionResult,
): void {
  if (result.planet !== request.planet || result.started.planet !== request.planet) {
    throw new Error(
      `planet mismatch: requested "${request.planet}", got result="${result.planet}", started="${result.started.planet}"`,
    );
  }
  if (result.started.seed !== request.seed) {
    throw new Error(
      `seed mismatch on ${request.planet}: requested ${request.seed}, got ${result.started.seed}`,
    );
  }
  if (result.ended.run_id !== result.started.run_id) {
    throw new Error(
      `run_id mismatch on ${request.planet}: started="${result.started.run_id}", ended="${result.ended.run_id}"`,
    );
  }
  if (request.mode === "preview") {
    if (result.verdict !== null) {
      throw new Error(
        `V1 violation on ${request.planet}: preview comparison run must not carry a Monte Carlo verdict`,
      );
    }
    if (result.started.kind !== "preview") {
      throw new Error(
        `V1 violation on ${request.planet}: preview comparison expected run kind "preview", got "${result.started.kind}"`,
      );
    }
  } else {
    const v = result.verdict;
    if (v === null) {
      throw new Error(
        `verdict comparison on ${request.planet} requires a Monte Carlo Verdict record`,
      );
    }
    if (v.planet !== request.planet) {
      throw new Error(
        `verdict planet mismatch: expected "${request.planet}", got "${v.planet}"`,
      );
    }
    if (v.seed !== request.seed) {
      throw new Error(
        `verdict seed mismatch on ${request.planet}: expected ${request.seed}, got ${v.seed}`,
      );
    }
    if (v.badge !== "sim" || v.ci_method !== "wilson_95") {
      throw new Error(
        `invalid verdict provenance on ${request.planet}: expected badge="sim" and ci_method="wilson_95"`,
      );
    }
    if (v.n_met + v.n_failed + v.n_undetermined !== v.n_samples) {
      throw new Error(
        `inconsistent verdict sample counts on ${request.planet}: ${v.n_met}+${v.n_failed}+${v.n_undetermined} !== ${v.n_samples}`,
      );
    }
    if (request.nSamples !== undefined && v.n_samples !== request.nSamples) {
      throw new Error(
        `verdict n_samples mismatch on ${request.planet}: expected ${request.nSamples}, got ${v.n_samples}`,
      );
    }
  }
}

export interface PlanetCompareRunnerOptions {
  readonly executor: PlanetCompareExecutor;
  readonly initialMode?: PlanetCompareMode;
  readonly initialSeed?: number;
  readonly initialDurationS?: number;
  readonly baselinePlanet?: PlanetId;
  readonly bodies?: Partial<Readonly<Record<PlanetId, Body>>>;
}

/**
 * Stateful controller coordinating parallel Earth / Mars / Moon runs, synchronized playback,
 * platform-tag verification, and trajectory/verdict delta computation.
 */
export class PlanetCompareRunner {
  private readonly executor: PlanetCompareExecutor;
  private readonly listeners = new Set<PlanetCompareListener>();
  private state: PlanetCompareState;
  private batchCounter = 0;
  private activeAbortController: AbortController | null = null;
  private activeBatchId: string | null = null;

  constructor(options: PlanetCompareRunnerOptions) {
    this.executor = options.executor;
    const mode = options.initialMode ?? "preview";
    const baselinePlanet = options.baselinePlanet ?? DEFAULT_BASELINE_PLANET;
    const slots = createInitialSlots(options.bodies);
    const platformComparison = comparePlanetPlatformTags(collectPlatformTags(slots));
    const deltaTable = buildPlanetDeltaTable({ slots, mode, baselinePlanet });

    this.state = {
      batchId: null,
      mode,
      seed: options.initialSeed ?? 0,
      durationS: options.initialDurationS ?? 5,
      nSamples: mode === "verdict" ? 20 : null,
      baselinePlanet,
      trackedBodyId: null,
      designFingerprint: null,
      scheduleFingerprint: null,
      allIdenticalInputsVerified: false,
      running: false,
      slots,
      playback: {
        simTimeS: 0,
        maxDurationS: 0,
        playing: false,
        speed: 1,
        loop: false,
      },
      platformComparison,
      deltaTable,
    };
  }

  getState(): PlanetCompareState {
    return this.state;
  }

  subscribe(listener: PlanetCompareListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(nextState: PlanetCompareState): void {
    this.state = nextState;
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private recomputeDerived(
    base: Omit<
      PlanetCompareState,
      "platformComparison" | "deltaTable" | "allIdenticalInputsVerified"
    >,
  ): PlanetCompareState {
    const platformComparison = comparePlanetPlatformTags(collectPlatformTags(base.slots));
    const deltaTable = buildPlanetDeltaTable({
      slots: base.slots,
      mode: base.mode,
      baselinePlanet: base.baselinePlanet,
    });
    const allIdenticalInputsVerified = verifyIdenticalCompareInputs(base.slots);
    const maxDurationS = deriveMaxDurationS(base.slots);
    const simTimeS = Math.min(base.playback.simTimeS, maxDurationS);

    return {
      ...base,
      playback: {
        ...base.playback,
        maxDurationS,
        simTimeS,
      },
      platformComparison,
      deltaTable,
      allIdenticalInputsVerified,
    };
  }

  /**
   * Launch Earth, Mars, and Moon in parallel using the exact same design, seed, and schedule.
   * Any previous in-flight comparison batch is aborted so stale completions can never overwrite
   * the current run.
   */
  async runAll(config: PlanetCompareRunConfig): Promise<PlanetCompareState> {
    this.batchCounter += 1;
    const batchId = `compare-${this.batchCounter}`;
    const requests = buildPlanetCompareRequests(config, batchId);

    this.activeAbortController?.abort();
    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.activeBatchId = batchId;

    const baselinePlanet = config.baselinePlanet ?? this.state.baselinePlanet;
    const trackedBodyId = config.trackedBodyId ?? this.state.trackedBodyId;

    const runningSlots: Record<PlanetId, PlanetRunSlot> = {
      earth: {
        ...createEmptySlot("earth", config.bodies?.earth),
        environment:
          config.bodies?.earth !== undefined
            ? summarizePlanetBody(config.bodies.earth)
            : this.state.slots.earth.environment,
        phase: "running",
        request: requests.earth,
      },
      mars: {
        ...createEmptySlot("mars", config.bodies?.mars),
        environment:
          config.bodies?.mars !== undefined
            ? summarizePlanetBody(config.bodies.mars)
            : this.state.slots.mars.environment,
        phase: "running",
        request: requests.mars,
      },
      moon: {
        ...createEmptySlot("moon", config.bodies?.moon),
        environment:
          config.bodies?.moon !== undefined
            ? summarizePlanetBody(config.bodies.moon)
            : this.state.slots.moon.environment,
        phase: "running",
        request: requests.moon,
      },
    };

    this.emit(
      this.recomputeDerived({
        batchId,
        mode: config.mode,
        seed: config.seed,
        durationS: config.durationS,
        nSamples: config.mode === "verdict" ? (config.nSamples ?? null) : null,
        baselinePlanet,
        trackedBodyId,
        designFingerprint: requests.earth.designFingerprint,
        scheduleFingerprint: requests.earth.scheduleFingerprint,
        running: true,
        slots: runningSlots,
        playback: {
          ...this.state.playback,
          simTimeS: 0,
          maxDurationS: 0,
          playing: false,
        },
      }),
    );

    const tasks = COMPARE_PLANETS.map(async (planet) => {
      const request = requests[planet];
      try {
        const result = await this.executor(request, abortController.signal);
        if (this.activeBatchId !== batchId || abortController.signal.aborted) {
          return;
        }
        validatePlanetExecutionResult(request, result);

        const metrics = computePlanetTrajectoryMetrics({
          planet,
          started: result.started,
          frames: result.frames,
          ended: result.ended,
          trackedBodyId: this.state.trackedBodyId,
        });

        const phase =
          result.ended.end.reason === "completed"
            ? "completed"
            : result.ended.end.reason === "stopped"
              ? "stopped"
              : "failed";

        const nextSlots: Record<PlanetId, PlanetRunSlot> = {
          ...this.state.slots,
          [planet]: {
            ...this.state.slots[planet],
            phase,
            started: result.started,
            frames: result.frames,
            ended: result.ended,
            verdict: config.mode === "verdict" ? result.verdict : null,
            metrics,
            modelLabels: result.started.model_labels ? [...result.started.model_labels] : [],
            endLabels: result.ended.labels ? [...result.ended.labels] : [],
            errorMessage: null,
          },
        };

        this.emit(
          this.recomputeDerived({
            ...this.state,
            trackedBodyId: this.state.trackedBodyId ?? metrics.trackedBodyId,
            slots: nextSlots,
          }),
        );
      } catch (err: unknown) {
        if (this.activeBatchId !== batchId || abortController.signal.aborted) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const nextSlots: Record<PlanetId, PlanetRunSlot> = {
          ...this.state.slots,
          [planet]: {
            ...this.state.slots[planet],
            phase: "error",
            errorMessage: message,
          },
        };
        this.emit(
          this.recomputeDerived({
            ...this.state,
            slots: nextSlots,
          }),
        );
      }
    });

    await Promise.allSettled(tasks);

    if (this.activeBatchId === batchId && !abortController.signal.aborted) {
      this.emit(
        this.recomputeDerived({
          ...this.state,
          running: false,
        }),
      );
    }

    return this.state;
  }

  /** Abort any in-flight comparison runs and mark still-running slots as stopped. */
  cancel(): void {
    if (!this.state.running) return;
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    this.activeBatchId = null;

    const nextSlots: Record<PlanetId, PlanetRunSlot> = {
      earth:
        this.state.slots.earth.phase === "running"
          ? { ...this.state.slots.earth, phase: "stopped", errorMessage: "사용자가 취소했습니다" }
          : this.state.slots.earth,
      mars:
        this.state.slots.mars.phase === "running"
          ? { ...this.state.slots.mars, phase: "stopped", errorMessage: "사용자가 취소했습니다" }
          : this.state.slots.mars,
      moon:
        this.state.slots.moon.phase === "running"
          ? { ...this.state.slots.moon, phase: "stopped", errorMessage: "사용자가 취소했습니다" }
          : this.state.slots.moon,
    };

    this.emit(
      this.recomputeDerived({
        ...this.state,
        running: false,
        slots: nextSlots,
      }),
    );
  }

  /** Clear recorded results and return all three slots to idle. */
  reset(): void {
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    this.activeBatchId = null;

    const nextSlots: Record<PlanetId, PlanetRunSlot> = {
      earth: {
        ...createEmptySlot("earth"),
        environment: this.state.slots.earth.environment,
      },
      mars: {
        ...createEmptySlot("mars"),
        environment: this.state.slots.mars.environment,
      },
      moon: {
        ...createEmptySlot("moon"),
        environment: this.state.slots.moon.environment,
      },
    };

    this.emit(
      this.recomputeDerived({
        ...this.state,
        batchId: null,
        designFingerprint: null,
        scheduleFingerprint: null,
        running: false,
        slots: nextSlots,
        playback: {
          ...this.state.playback,
          simTimeS: 0,
          maxDurationS: 0,
          playing: false,
        },
      }),
    );
  }

  /** Change the baseline planet for trajectory and verdict delta columns. */
  setBaselinePlanet(planet: PlanetId): void {
    if (planet === this.state.baselinePlanet) return;
    this.emit(
      this.recomputeDerived({
        ...this.state,
        baselinePlanet: planet,
      }),
    );
  }

  /** Change the tracked rigid body used for trajectory comparison metrics and recompute deltas. */
  setTrackedBodyId(bodyId: string): void {
    if (bodyId === this.state.trackedBodyId) return;
    const nextSlots: Record<PlanetId, PlanetRunSlot> = { ...this.state.slots };
    for (const planet of COMPARE_PLANETS) {
      const slot = this.state.slots[planet];
      if (slot.started && slot.ended) {
        nextSlots[planet] = {
          ...slot,
          metrics: computePlanetTrajectoryMetrics({
            planet,
            started: slot.started,
            frames: slot.frames,
            ended: slot.ended,
            trackedBodyId: bodyId,
          }),
        };
      }
    }
    this.emit(
      this.recomputeDerived({
        ...this.state,
        trackedBodyId: bodyId,
        slots: nextSlots,
      }),
    );
  }

  /** Seek synchronized playback across all three planets to `simTimeS` [s]. */
  seek(simTimeS: number): void {
    const maxD = this.state.playback.maxDurationS;
    const clamped = Number.isFinite(simTimeS) ? Math.max(0, Math.min(maxD, simTimeS)) : 0;
    if (clamped === this.state.playback.simTimeS) return;
    this.emit({
      ...this.state,
      playback: {
        ...this.state.playback,
        simTimeS: clamped,
      },
    });
  }

  play(): void {
    const { maxDurationS, simTimeS } = this.state.playback;
    if (maxDurationS <= 0) return;
    const nextTime = simTimeS >= maxDurationS ? 0 : simTimeS;
    this.emit({
      ...this.state,
      playback: {
        ...this.state.playback,
        simTimeS: nextTime,
        playing: true,
      },
    });
  }

  pause(): void {
    if (!this.state.playback.playing) return;
    this.emit({
      ...this.state,
      playback: {
        ...this.state.playback,
        playing: false,
      },
    });
  }

  togglePlay(): void {
    if (this.state.playback.playing) {
      this.pause();
    } else {
      this.play();
    }
  }

  /** Set playback speed multiplier (F4/X-12: view playback rate only, never changes physics dt). */
  setSpeed(speed: PlaybackSpeed): void {
    if (!PLAYBACK_SPEEDS.includes(speed)) {
      throw new RangeError(`unsupported playback speed: ${String(speed)}`);
    }
    if (speed === this.state.playback.speed) return;
    this.emit({
      ...this.state,
      playback: {
        ...this.state.playback,
        speed,
      },
    });
  }

  setLoop(loop: boolean): void {
    if (loop === this.state.playback.loop) return;
    this.emit({
      ...this.state,
      playback: {
        ...this.state.playback,
        loop,
      },
    });
  }

  /**
   * Advance the shared simulation clock by `wallDeltaS * speed` while playing.
   * Stops at `maxDurationS` unless `loop` is enabled.
   */
  stepPlayback(wallDeltaS: number): void {
    const pb = this.state.playback;
    if (!pb.playing || pb.maxDurationS <= 0 || !Number.isFinite(wallDeltaS) || wallDeltaS <= 0) {
      return;
    }
    const rawNext = pb.simTimeS + wallDeltaS * pb.speed;
    if (rawNext >= pb.maxDurationS) {
      if (pb.loop) {
        const wrapped = rawNext % pb.maxDurationS;
        this.emit({
          ...this.state,
          playback: { ...pb, simTimeS: wrapped },
        });
      } else {
        this.emit({
          ...this.state,
          playback: { ...pb, simTimeS: pb.maxDurationS, playing: false },
        });
      }
      return;
    }
    this.emit({
      ...this.state,
      playback: { ...pb, simTimeS: rawNext },
    });
  }

  /** Sample all three planets simultaneously at the shared playback `simTimeS` (F4). */
  getSynchronizedPoses(): Readonly<Record<PlanetId, SynchronizedPlanetPoseView>> {
    const t = this.state.playback.simTimeS;
    return {
      earth: samplePlanetPoseAtTime("earth", this.state.slots.earth.frames, t),
      mars: samplePlanetPoseAtTime("mars", this.state.slots.mars.frames, t),
      moon: samplePlanetPoseAtTime("moon", this.state.slots.moon.frames, t),
    };
  }
}
