import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BreakEvent,
  Frame,
  Project,
  RunEnded,
  RunStarted,
  SeparationEvent,
} from "@kinetra/schemas";
import { describe, expect, it, vi } from "vitest";
import {
  applyRunEndedToBreakEffects,
  BREAK_CAUSE_OVER_THRESHOLD_KO,
  BREAK_EFFECT_TOKENS,
  BREAK_LOAD_OVERSHOOT_LIMIT,
  BREAK_MODEL_LABEL,
  BREAK_OUT_OF_MODEL_ITEMS,
  BREAK_SOUND_L0_NOTICE_KO,
  BREAK_VISUAL_L0_LABEL,
  BREAK_VISUAL_L0_SHORT_LABEL,
  breakSeparationDirection,
  buildBreakEffectsStateFromReplay,
  buildBreakFlashMarker,
  buildBreakHonestLabels,
  buildBreakOverlaySvgPrimitives,
  buildBreakSoundCueDescriptor,
  buildBreakTimelineMarkers,
  createBreakEffectsState,
  DEFAULT_BREAK_EFFECTS_CONFIG,
  dispatchBreakSoundCues,
  evaluateBreakEffectsOverlay,
  formatBreakLoadSummary,
  formatForceN,
  formatSimTimeS,
  ingestRunFrameForBreakEffects,
  isBreakEvent,
  isSeparationEvent,
  projectDebrisTrajectory,
  resolveJointBreakLocation,
  resolveReleasedDebrisBodyIds,
  TIMESTEP_SENSITIVE_PREFIX,
  type BreakSoundCueDescriptor,
  type BreakSoundSink,
} from "../src/viewport/breakEffects.ts";
import { createDefaultCamera, type ViewportSize } from "../src/viewport/camera.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const VIEWPORT: ViewportSize = { width: 960, height: 600 };

const SOURCE = { ref: "X-04c unit test synthetic fixture" } as const;
const IDENT = { x: 0, y: 0, z: 0, w: 1 } as const;

function makeSwingArmProject(): Project {
  const ax = (v: number) => ({ offset: v, terms: [] });
  const pos = (x: number, y: number, z: number) => ({ x: ax(x), y: ax(y), z: ax(z) });

  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [
        {
          id: "base",
          name: "받침",
          parameters: [],
          snap_points: [
            {
              id: "hinge-a",
              kind: "pin",
              accepts: ["pin"],
              badge: "declared",
              source: SOURCE,
              position: pos(0.1, 0, 0.4),
              orientation: IDENT,
            },
          ],
          specs: [],
          shape: {
            badge: "declared",
            source: SOURCE,
            components: [
              {
                id: "b",
                operation: "add",
                primitive: { kind: "box", size_x: ax(0.4), size_y: ax(0.4), size_z: ax(0.8) },
                position: pos(0, 0, 0),
                orientation: IDENT,
              },
            ],
          },
        },
        {
          id: "arm",
          name: "팔",
          parameters: [],
          snap_points: [
            {
              id: "hinge-b",
              kind: "pin",
              accepts: ["pin"],
              badge: "declared",
              source: SOURCE,
              position: pos(-0.2, 0, 0),
              orientation: IDENT,
            },
            {
              id: "tip",
              kind: "pin",
              accepts: ["pin"],
              badge: "declared",
              source: SOURCE,
              position: pos(0.2, 0, 0),
              orientation: IDENT,
            },
          ],
          specs: [],
          shape: {
            badge: "declared",
            source: SOURCE,
            components: [
              {
                id: "b",
                operation: "add",
                primitive: { kind: "box", size_x: ax(0.4), size_y: ax(0.05), size_z: ax(0.05) },
                position: pos(0, 0, 0),
                orientation: IDENT,
              },
            ],
          },
        },
        {
          id: "bob",
          name: "추",
          parameters: [],
          snap_points: [
            {
              id: "mount",
              kind: "pin",
              accepts: ["pin"],
              badge: "declared",
              source: SOURCE,
              position: pos(0, 0, 0.05),
              orientation: IDENT,
            },
          ],
          specs: [],
          shape: {
            badge: "declared",
            source: SOURCE,
            components: [
              {
                id: "b",
                operation: "add",
                primitive: { kind: "box", size_x: ax(0.1), size_y: ax(0.1), size_z: ax(0.1) },
                position: pos(0, 0, 0),
                orientation: IDENT,
              },
            ],
          },
        },
      ],
      instances: [
        {
          id: "base-1",
          part: "base",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SOURCE, position: { x: 0, y: 0, z: 0.4 }, orientation: IDENT },
        },
        {
          id: "arm-1",
          part: "arm",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SOURCE, position: { x: 0.3, y: 0, z: 0.8 }, orientation: IDENT },
        },
        {
          id: "bob-tip",
          part: "bob",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SOURCE, position: { x: 0.5, y: 0, z: 0.75 }, orientation: IDENT },
        },
      ],
      joints: [
        {
          id: "pin",
          kind: "hinge",
          a: { instance: "base-1", snap_point: "hinge-a" },
          b: { instance: "arm-1", snap_point: "hinge-b" },
          break_threshold: { badge: "declared", source: SOURCE, value: 250, unit: "N" },
        },
        {
          id: "weld-tip",
          kind: "fixed",
          a: { instance: "arm-1", snap_point: "tip" },
          b: { instance: "bob-tip", snap_point: "mount" },
          break_threshold: { badge: "declared", source: SOURCE, value: 20, unit: "N" },
        },
      ],
      actuators: [],
      schedule: { entries: [] },
    },
  };
}

function makeRunStarted(modelLabels: string[] = [BREAK_MODEL_LABEL]): RunStarted {
  return {
    type: "run_started",
    run_id: "run-x04c-1",
    kind: "preview",
    badge: "sim",
    project_id: "swing-demo",
    revision: 1,
    definition_hash: "sha256:test",
    planet: "earth",
    seed: 0,
    timestep_s: 0.002,
    frame_every_ticks: 10,
    bodies: [
      { id: "base-1", instances: ["base-1"] },
      { id: "arm-1", instances: ["arm-1"] },
      { id: "bob-tip", instances: ["bob-tip"] },
    ],
    model_labels: modelLabels,
    platform: {
      os: { kind: "linux", kernel_release: "6.8" },
      cpu: { architecture: "x86_64", model: "test-cpu" },
      image_digest: null,
      engine: {
        name: "mujoco",
        version: "4.0.0",
        distribution: "wheel",
        artifact_hash: "sha256:test",
      },
      runtime: { python: "3.12.0", numpy: "2.0.0" },
      core_build: { commit: "0000000" },
      compute: {
        integrator: "implicitfast",
        timestep_s: 0.000125,
        substeps_per_tick: 16,
        solver: { solver: "newton" },
      },
      threads: { physics: 1, solver: 1 },
    },
  };
}

function makeBreakEvent(overrides?: Partial<BreakEvent>): BreakEvent {
  return {
    kind: "break",
    tick: 100,
    reason: "over_threshold",
    joint: "weld-tip",
    load: { value: 31.8, unit: "N" },
    threshold: { value: 20.0, unit: "N" },
    ...overrides,
  };
}

function makeSeparationEvent(overrides?: Partial<SeparationEvent>): SeparationEvent {
  return {
    kind: "separation",
    tick: 120,
    reason: "intended_separation",
    separator: "sep-1",
    joint: "stage-joint",
    entry: "sep-entry-1",
    impulse: { value: 12, unit: "N*s" },
    ...overrides,
  };
}

function makeReplayFrames(breakEvent: BreakEvent = makeBreakEvent()): Frame[] {
  return [
    {
      type: "frame",
      run_id: "run-x04c-1",
      tick: 50,
      sim_time_s: 0.1,
      poses: [
        { body: "base-1", position: { x: 0, y: 0, z: 0.4 }, orientation: IDENT },
        { body: "arm-1", position: { x: 0.3, y: 0, z: 0.78 }, orientation: IDENT },
        { body: "bob-tip", position: { x: 0.5, y: 0, z: 0.73 }, orientation: IDENT },
      ],
      events: [],
    },
    {
      type: "frame",
      run_id: "run-x04c-1",
      tick: 100,
      sim_time_s: 0.2,
      poses: [
        { body: "base-1", position: { x: 0, y: 0, z: 0.4 }, orientation: IDENT },
        { body: "arm-1", position: { x: 0.3, y: 0, z: 0.7 }, orientation: IDENT },
        { body: "bob-tip", position: { x: 0.5, y: 0, z: 0.65 }, orientation: IDENT },
      ],
      events: [breakEvent],
    },
    {
      type: "frame",
      run_id: "run-x04c-1",
      tick: 150,
      sim_time_s: 0.3,
      poses: [
        { body: "base-1", position: { x: 0, y: 0, z: 0.4 }, orientation: IDENT },
        { body: "arm-1", position: { x: 0.3, y: 0, z: 0.68 }, orientation: IDENT },
        { body: "bob-tip", position: { x: 0.62, y: 0.02, z: 0.48 }, orientation: IDENT },
      ],
      events: [],
    },
    {
      type: "frame",
      run_id: "run-x04c-1",
      tick: 200,
      sim_time_s: 0.4,
      poses: [
        { body: "base-1", position: { x: 0, y: 0, z: 0.4 }, orientation: IDENT },
        { body: "arm-1", position: { x: 0.3, y: 0, z: 0.67 }, orientation: IDENT },
        { body: "bob-tip", position: { x: 0.74, y: 0.04, z: 0.22 }, orientation: IDENT },
      ],
      events: [],
    },
    {
      type: "frame",
      run_id: "run-x04c-1",
      tick: 250,
      sim_time_s: 0.5,
      poses: [
        { body: "base-1", position: { x: 0, y: 0, z: 0.4 }, orientation: IDENT },
        { body: "arm-1", position: { x: 0.3, y: 0, z: 0.67 }, orientation: IDENT },
        { body: "bob-tip", position: { x: 0.85, y: 0.05, z: 0.05 }, orientation: IDENT },
      ],
      events: [],
    },
  ];
}

describe("X-04c break-event visual & event overlay (breakEffects.ts)", () => {
  it("ingests BreakEvent deterministically, resolves exact snap midpoint, and ignores SeparationEvent (X-08)", () => {
    const project = makeSwingArmProject();
    const projectBefore = JSON.stringify(project);
    const started = makeRunStarted();
    const frames = makeReplayFrames();
    const sepFrame: Frame = {
      ...frames[1]!,
      events: [makeBreakEvent(), makeSeparationEvent()],
    };

    const initial = createBreakEffectsState(started);
    const step1 = ingestRunFrameForBreakEffects(initial, sepFrame, project);
    expect(step1.newlyRecordedEvents).toHaveLength(1);
    expect(step1.state.events).toHaveLength(1);
    expect(step1.state.ignoredSeparationCount).toBe(1);

    const ev = step1.newlyRecordedEvents[0]!;
    expect(ev.id).toBe("break:weld-tip@100");
    expect(ev.jointId).toBe("weld-tip");
    expect(ev.jointKind).toBe("fixed");
    expect(ev.causeLabelKo).toBe(BREAK_CAUSE_OVER_THRESHOLD_KO);
    expect(ev.tick).toBe(100);
    expect(ev.simTimeS).toBeCloseTo(0.2, 6);
    expect(ev.loadN).toBeCloseTo(31.8, 6);
    expect(ev.thresholdN).toBeCloseTo(20.0, 6);
    expect(ev.loadRatio).toBeCloseTo(1.59, 6);
    expect(ev.overshootFraction).toBeCloseTo(0.59, 6);
    expect(ev.exceedsSpreadLimit).toBe(true);
    expect(ev.formattedLoadSummary).toBe("31.8 N / 20.0 N (1.59x)");

    // Snap midpoint between arm-1 tip (0.3+0.2, 0, 0.7) and bob-tip mount (0.5, 0, 0.65+0.05) = (0.5, 0, 0.7)
    expect(ev.location.resolutionSource).toBe("snap_midpoint");
    expect(ev.location.worldPosition.x).toBeCloseTo(0.5, 6);
    expect(ev.location.worldPosition.y).toBeCloseTo(0, 6);
    expect(ev.location.worldPosition.z).toBeCloseTo(0.7, 6);
    expect(ev.releasedBodyIds).toEqual(["bob-tip"]);

    // Idempotent deduplication if the same break event arrives again
    const dup = ingestRunFrameForBreakEffects(step1.state, sepFrame, project);
    expect(dup.newlyRecordedEvents).toHaveLength(0);
    expect(dup.state.events).toHaveLength(1);

    // Project was never mutated (D1)
    expect(JSON.stringify(project)).toBe(projectBefore);
  });

  it("walks full child subtree when an upstream joint breaks (matches breaks.py::release)", () => {
    const project = makeSwingArmProject();
    const bodies = resolveReleasedDebrisBodyIds({
      jointId: "pin",
      project,
      instanceToBody: { "base-1": "base-1", "arm-1": "arm-1", "bob-tip": "bob-tip" },
      framePoses: makeReplayFrames()[1]!.poses,
    });
    expect(bodies).toEqual(["arm-1", "bob-tip"]);

    const loc = resolveJointBreakLocation({
      jointId: "unknown-joint",
      project,
      framePoses: [],
    });
    expect(loc.resolutionSource).toBe("origin_fallback");
    expect(loc.worldPosition).toEqual({ x: 0, y: 0, z: 0 });
  });

  it("renders break flash marker lifecycle: absent before break, expanding/fading during flash, persistent when selected", () => {
    const project = makeSwingArmProject();
    const state = buildBreakEffectsStateFromReplay({
      started: makeRunStarted(),
      frames: makeReplayFrames(),
      project,
    });
    const ev = state.events[0]!;
    const camera = createDefaultCamera({ target: { x: 0.5, y: 0, z: 0.5 }, distanceM: 2.2 });

    // Before break time (not selected) -> null
    expect(
      buildBreakFlashMarker({ event: ev, currentSimTimeS: 0.15, camera, viewport: VIEWPORT }),
    ).toBeNull();

    // Exact break instant -> peak intensity 1, min radius, visible spikes
    const atBreak = buildBreakFlashMarker({
      event: ev,
      currentSimTimeS: 0.2,
      camera,
      viewport: VIEWPORT,
    });
    expect(atBreak).not.toBeNull();
    expect(atBreak!.phase).toBe("flash");
    expect(atBreak!.intensity).toBeCloseTo(1, 5);
    expect(atBreak!.ringRadiusPx).toBeCloseTo(DEFAULT_BREAK_EFFECTS_CONFIG.flashMinRadiusPx, 5);
    expect(atBreak!.spikes).toHaveLength(DEFAULT_BREAK_EFFECTS_CONFIG.flashSpikeCount);
    expect(atBreak!.visible).toBe(true);
    expect(atBreak!.honestL0BadgeKo).toBe(BREAK_VISUAL_L0_SHORT_LABEL);
    expect(atBreak!.labelPrimaryKo).toContain("weld-tip");
    expect(atBreak!.labelSecondaryKo).toContain("31.8 N / 20.0 N");

    // Mid-flash -> expanding radius, decaying intensity
    const midFlash = buildBreakFlashMarker({
      event: ev,
      currentSimTimeS: 0.4,
      camera,
      viewport: VIEWPORT,
    });
    expect(midFlash).not.toBeNull();
    expect(midFlash!.ringRadiusPx).toBeGreaterThan(atBreak!.ringRadiusPx);
    expect(midFlash!.intensity).toBeLessThan(atBreak!.intensity);
    expect(midFlash!.intensity).toBeGreaterThan(0);

    // After flash window expires (0.2 + 0.45 = 0.65 s): hidden unless selected
    expect(
      buildBreakFlashMarker({
        event: ev,
        currentSimTimeS: 0.9,
        camera,
        viewport: VIEWPORT,
        selected: false,
      }),
    ).toBeNull();

    const pinned = buildBreakFlashMarker({
      event: ev,
      currentSimTimeS: 0.9,
      camera,
      viewport: VIEWPORT,
      selected: true,
    });
    expect(pinned).not.toBeNull();
    expect(pinned!.phase).toBe("highlighted");
    expect(pinned!.selected).toBe(true);
    expect(pinned!.intensity).toBeGreaterThan(0.5);
  });

  it("tracks debris trajectory from break tick to run end (X-13) and projects SVG polyline/path accurately", () => {
    const project = makeSwingArmProject();
    const state = buildBreakEffectsStateFromReplay({
      started: makeRunStarted(),
      frames: makeReplayFrames(),
      project,
    });
    const camera = createDefaultCamera({ target: { x: 0.5, y: 0, z: 0.4 }, distanceM: 2.5 });

    const track = state.debrisTracks["bob-tip"];
    expect(track).toBeDefined();
    // 4 frames from tick 100..250
    expect(track!.samples).toHaveLength(4);
    expect(track!.breakTick).toBe(100);
    expect(track!.pathLengthM).toBeGreaterThan(0.5);
    expect(track!.peakSpeedMS).toBeGreaterThan(1.0);
    expect(track!.latestPosition).toEqual({ x: 0.85, y: 0.05, z: 0.05 });

    // Before break: debris trajectory is not shown yet
    expect(
      projectDebrisTrajectory({
        track: track!,
        currentSimTimeS: 0.15,
        camera,
        viewport: VIEWPORT,
      }),
    ).toBeNull();

    // At t = 0.4 s: includes ticks 100, 150, 200 (3 samples)
    const mid = projectDebrisTrajectory({
      track: track!,
      currentSimTimeS: 0.4,
      camera,
      viewport: VIEWPORT,
    });
    expect(mid).not.toBeNull();
    expect(mid!.sampleCount).toBe(3);
    expect(mid!.visible).toBe(true);
    expect(mid!.headPoint).not.toBeNull();
    expect(mid!.svgPathD.startsWith("M")).toBe(true);
    expect(mid!.svgPathD).toContain("L");
    expect(mid!.polylinePoints.split(" ")).toHaveLength(3);
    expect(mid!.labelKo).toContain("bob-tip");
    expect(mid!.labelKo).toContain("m/s");

    // Optional rolling trail window trims older samples without culling the stored track
    const windowed = projectDebrisTrajectory({
      track: track!,
      currentSimTimeS: 0.5,
      camera,
      viewport: VIEWPORT,
      config: { debrisTrailWindowS: 0.12 },
    });
    expect(windowed!.sampleCount).toBe(2);
    expect(track!.samples).toHaveLength(4);
  });

  it("builds deterministic break sound cue descriptors scaled by load and stereo pan, and respects mute", () => {
    const project = makeSwingArmProject();
    const state = buildBreakEffectsStateFromReplay({
      started: makeRunStarted(),
      frames: makeReplayFrames(),
      project,
    });
    const lightEvent = state.events[0]!; // 31.8 N -> snap_light

    const mediumState = buildBreakEffectsStateFromReplay({
      started: makeRunStarted(),
      frames: makeReplayFrames(
        makeBreakEvent({ load: { value: 180, unit: "N" }, threshold: { value: 150, unit: "N" } }),
      ),
      project,
    });
    const heavyState = buildBreakEffectsStateFromReplay({
      started: makeRunStarted(),
      frames: makeReplayFrames(
        makeBreakEvent({ load: { value: 920, unit: "N" }, threshold: { value: 800, unit: "N" } }),
      ),
      project,
    });

    const lightCue = buildBreakSoundCueDescriptor({
      event: lightEvent,
      screenPosition: { x: 240, y: 300, ndcX: -0.5, ndcY: 0, ndcZ: 0, visible: true },
      viewport: VIEWPORT,
    });
    const medCue = buildBreakSoundCueDescriptor({ event: mediumState.events[0]! });
    const heavyCue = buildBreakSoundCueDescriptor({ event: heavyState.events[0]! });

    expect(lightCue.profile).toBe("snap_light");
    expect(medCue.profile).toBe("snap_medium");
    expect(heavyCue.profile).toBe("snap_heavy");
    expect(lightCue.baseFrequencyHz).toBeGreaterThan(medCue.baseFrequencyHz);
    expect(medCue.baseFrequencyHz).toBeGreaterThan(heavyCue.baseFrequencyHz);
    expect(heavyCue.gain).toBeGreaterThan(lightCue.gain);
    expect(lightCue.pan).toBeCloseTo(-0.5, 5);
    expect(lightCue.muted).toBe(false);
    expect(lightCue.honestCueNoticeKo).toBe(BREAK_SOUND_L0_NOTICE_KO);

    // Muted configuration sets gain = 0 and dispatch skips it
    const mutedCue = buildBreakSoundCueDescriptor({
      event: lightEvent,
      config: { soundEnabled: false },
    });
    expect(mutedCue.muted).toBe(true);
    expect(mutedCue.gain).toBe(0);

    const played: BreakSoundCueDescriptor[] = [];
    const sink: BreakSoundSink = {
      playBreakCue: vi.fn((cue) => played.push(cue)),
    };
    const count = dispatchBreakSoundCues([lightCue, mutedCue, heavyCue], sink);
    expect(count).toBe(2);
    expect(played.map((c) => c.profile)).toEqual(["snap_light", "snap_heavy"]);
  });

  it("emits honest L0 labels, simplified-model notice, and timestep-sensitivity weak-evidence warnings", () => {
    const project = makeSwingArmProject();
    // Case 1: within 10% overshoot and no run_ended sensitivity label -> not weak evidence
    const cleanState = buildBreakEffectsStateFromReplay({
      started: makeRunStarted([BREAK_MODEL_LABEL]),
      frames: makeReplayFrames(
        makeBreakEvent({ load: { value: 21.0, unit: "N" }, threshold: { value: 20.0, unit: "N" } }),
      ),
      project,
    });
    const cleanLabels = buildBreakHonestLabels(cleanState);
    expect(cleanLabels.evidenceLevel).toBe("L0");
    expect(cleanLabels.dismissible).toBe(false);
    expect(cleanLabels.verdict).toBeNull();
    expect(cleanLabels.visualL0Label).toBe(BREAK_VISUAL_L0_LABEL);
    expect(cleanLabels.modelLabel).toBe(BREAK_MODEL_LABEL);
    expect(cleanLabels.modelLabelFromEngine).toBe(true);
    expect(cleanLabels.isWeakEvidence).toBe(false);
    expect(cleanLabels.timestepSensitivityLabels).toEqual([]);
    expect(cleanLabels.outOfModelItems).toEqual(BREAK_OUT_OF_MODEL_ITEMS);

    // Case 2: > 10% overshoot surfaces weak-evidence warning even before run_ended
    const overshootState = buildBreakEffectsStateFromReplay({
      started: makeRunStarted([BREAK_MODEL_LABEL]),
      frames: makeReplayFrames(
        makeBreakEvent({ load: { value: 31.8, unit: "N" }, threshold: { value: 20.0, unit: "N" } }),
      ),
      project,
    });
    const overshootLabels = buildBreakHonestLabels(overshootState);
    expect(overshootLabels.isWeakEvidence).toBe(true);
    expect(overshootLabels.timestepSensitivityLabels[0]).toContain(TIMESTEP_SENSITIVE_PREFIX);
    expect(overshootLabels.timestepSensitivityLabels[0]).toContain("weld-tip");
    expect(BREAK_LOAD_OVERSHOOT_LIMIT).toBe(0.1);

    // Case 3: engine run_ended sensitivity label takes precedence verbatim
    const engineWarn = `${TIMESTEP_SENSITIVE_PREFIX} (질량비 5000 > 4096; docs/research/engine/break-timestep.md)`;
    const ended: RunEnded = {
      type: "run_ended",
      run_id: "run-x04c-1",
      last_tick: 250,
      end: {
        reason: "completed",
        trajectory: {
          hash: "sha256:abc",
          platform: makeRunStarted().platform,
        },
      },
      labels: [engineWarn],
    };
    const endedState = applyRunEndedToBreakEffects(cleanState, ended);
    const endedLabels = buildBreakHonestLabels(endedState);
    expect(endedLabels.isWeakEvidence).toBe(true);
    expect(endedLabels.timestepSensitivityLabels).toEqual([engineWarn]);
  });

  it("evaluates full overlay frame, timeline markers, triggered sound cues, and token-only SVG primitives", () => {
    const project = makeSwingArmProject();
    const state = buildBreakEffectsStateFromReplay({
      started: makeRunStarted(),
      frames: makeReplayFrames(),
      project,
    });
    const camera = createDefaultCamera({ target: { x: 0.5, y: 0, z: 0.45 }, distanceM: 2.6 });

    // Stepping across t = 0.2 s triggers sound cue exactly once
    const crossing = evaluateBreakEffectsOverlay({
      state,
      previousSimTimeS: 0.15,
      currentSimTimeS: 0.25,
      currentTick: 125,
      camera,
      viewport: VIEWPORT,
      selectedEventId: "break:weld-tip@100",
    });

    expect(crossing.trajectoryUnchanged).toBe(true);
    expect(crossing.totalBreakCount).toBe(1);
    expect(crossing.activeFlashMarkers).toHaveLength(1);
    expect(crossing.projectedDebris).toHaveLength(1);
    expect(crossing.timelineMarkers).toHaveLength(1);
    expect(crossing.triggeredSoundCues).toHaveLength(1);
    expect(crossing.highlightedJointIds).toEqual(["weld-tip"]);
    expect(crossing.highlightedBodyIds).toEqual(["bob-tip"]);

    // Timeline marker reports exact normalized position (0.2 / 0.5 = 0.4) and load/threshold text
    const tm = crossing.timelineMarkers[0]!;
    expect(tm.normalizedPosition).toBeCloseTo(0.4, 5);
    expect(tm.selected).toBe(true);
    expect(tm.tooltipKo).toContain("weld-tip");
    expect(tm.tooltipKo).toContain("31.8 N / 20.0 N");
    expect(tm.ariaLabelKo).toContain("weld-tip");

    // Subsequent step without crossing a break triggers 0 sound cues
    const after = evaluateBreakEffectsOverlay({
      state,
      previousSimTimeS: 0.25,
      currentSimTimeS: 0.35,
      currentTick: 175,
      camera,
      viewport: VIEWPORT,
    });
    expect(after.triggeredSoundCues).toHaveLength(0);

    // SVG primitives are emitted with semantic CSS token names only
    const svg = buildBreakOverlaySvgPrimitives(crossing);
    expect(svg.paths.length).toBeGreaterThanOrEqual(1);
    expect(svg.circles.length).toBeGreaterThanOrEqual(3); // debris head + flash ring + flash core
    expect(svg.lines).toHaveLength(DEFAULT_BREAK_EFFECTS_CONFIG.flashSpikeCount);
    expect(svg.labels).toHaveLength(1);
    expect(svg.labels[0]!.badgeText).toBe(BREAK_VISUAL_L0_SHORT_LABEL);

    // Every token in BREAK_EFFECT_TOKENS starts with --kin- (zero raw hex colours)
    for (const token of Object.values(BREAK_EFFECT_TOKENS)) {
      expect(token.startsWith("--kin-")).toBe(true);
    }

    // Source file itself contains zero raw hex color literals or hardcoded gravity/density constants
    const sourceText = readFileSync(
      resolve(STUDIO_DIR, "src", "viewport", "breakEffects.ts"),
      "utf8",
    );
    expect(sourceText).not.toMatch(/#[0-9A-Fa-f]{6,8}\b/);
    expect(sourceText).not.toMatch(/\b(9\.81|3\.72|1\.62|998\.2|1025|1026)\b/);
  });

  it("handles helper formatting, type guards, timeline edge cases, and separation direction", () => {
    expect(formatForceN(4.25)).toBe("4.25 N");
    expect(formatForceN(31.84)).toBe("31.8 N");
    expect(formatForceN(1250)).toBe("1250 N");
    expect(formatForceN(-5)).toBe("0 N");
    expect(formatSimTimeS(0.2)).toBe("0.200 s");
    expect(formatBreakLoadSummary(30, 0)).toBe("30.0 N / 0.00 N (—)");

    expect(isBreakEvent(makeBreakEvent())).toBe(true);
    expect(isBreakEvent(makeSeparationEvent())).toBe(false);
    expect(isSeparationEvent(makeSeparationEvent())).toBe(true);
    expect(isSeparationEvent(makeBreakEvent())).toBe(false);

    const markersZeroDuration = buildBreakTimelineMarkers({
      events: [],
      totalDurationS: 0,
    });
    expect(markersZeroDuration).toEqual([]);

    const dir = breakSeparationDirection({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 0 });
    expect(dir.x).toBeCloseTo(0.6, 6);
    expect(dir.y).toBeCloseTo(0.8, 6);
    expect(dir.z).toBeCloseTo(0, 6);

    const fallbackDir = breakSeparationDirection({ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 });
    expect(fallbackDir).toEqual({ x: 0, y: 0, z: 1 });
  });
});
