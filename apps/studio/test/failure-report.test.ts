import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Frame, PlatformTag, RunEnded, RunStarted } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditFailureReportText,
  buildFailureCauseKey,
  buildFailureReportViewModel,
  clusterTimelineMarkers,
  FAILURE_CAUSE_DESCRIPTORS,
  FAILURE_CAUSE_KINDS,
  FAILURE_REPORT_COPY,
  FailureReportTimeline,
  formatDisplayUnit,
  formatFailureNumber,
  formatMarginRatioPercent,
  J06_CAUSE_RULE_KO,
  J06_CRITERIA_KO,
  jumpTimelineToFailureMarker,
  resolveTimelineFrameLink,
  selectAdjacentFailureMarker,
  validateFailureCauseReport,
  type FailureCausePayload,
  type FailureCauseReportPayload,
  type FailureNavigationResult,
} from "../src/verdict/failure-report.ts";
import { TimelineController } from "../src/timeline/engine.ts";
import type { BadgeInspectionTarget } from "../src/verdict/card.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Test Fixtures (pure J-06 payloads & recorded Frame streams — zero hardcoded g / rho)
// ---------------------------------------------------------------------------

function makeFrames(params: {
  runId?: string;
  count: number;
  dtS?: number;
  frameEveryTicks?: number;
  eventsByTick?: Readonly<Record<number, NonNullable<Frame["events"]>>>;
}): Frame[] {
  const runId = params.runId ?? "run-j04d-001";
  const dtS = params.dtS ?? 0.01;
  const step = params.frameEveryTicks ?? 10;
  const frames: Frame[] = [];
  for (let i = 0; i < params.count; i += 1) {
    const tick = i * step;
    const simTimeS = Number((tick * dtS).toFixed(6));
    const events = params.eventsByTick?.[tick];
    frames.push({
      type: "frame",
      run_id: runId,
      tick,
      sim_time_s: simTimeS,
      poses: [
        {
          body: "chassis",
          position: { x: i * 0.1, y: 0, z: 0.5 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      ...(events ? { events: [...events] } : {}),
    });
  }
  return frames;
}

function makePlatformTag(dtS = 0.01): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "test-cpu" },
    image_digest: null,
    engine: {
      name: "mujoco",
      distribution: "wheel",
      version: "4.0.0",
      artifact_hash: `sha256:${"a".repeat(64)}`,
    },
    runtime: { python: "3.12.11", numpy: "2.5.4" },
    core_build: { commit: "deadbee" },
    compute: {
      integrator: "Euler",
      timestep_s: dtS,
      substeps_per_tick: 1,
      solver: { iterations: 100, tolerance: 1e-8 },
    },
    threads: { physics: 1, solver: 1 },
  };
}

function makeTimelineControllerWithFrames(frames: readonly Frame[], dtS = 0.01): TimelineController {
  const runId = frames[0]?.run_id ?? "run-j04d-001";
  const platform = makePlatformTag(dtS);
  const ctrl = new TimelineController();
  const started: RunStarted = {
    type: "run_started",
    run_id: runId,
    kind: "preview",
    badge: "sim",
    project_id: "proj-j04d-1",
    revision: 1,
    definition_hash: `sha256:${"1".repeat(64)}`,
    planet: "earth",
    seed: 458,
    timestep_s: dtS,
    frame_every_ticks: 10,
    bodies: [{ id: "chassis", instances: ["inst-1"] }],
    model_labels: [],
    platform,
  };
  ctrl.handleServerMessage(started, { plannedDurationS: 5.0 });
  for (let i = 0; i < frames.length; i += 1) {
    ctrl.handleServerMessage(frames[i]!, { receivedWallMs: 1000 + i * 100 });
  }
  const last = frames[frames.length - 1];
  const ended: RunEnded = {
    type: "run_ended",
    run_id: runId,
    last_tick: last?.tick ?? 0,
    end: {
      reason: "completed",
      trajectory: {
        hash: `sha256:${"c".repeat(64)}`,
        platform,
      },
    },
    labels: [],
  };
  ctrl.handleServerMessage(ended);
  return ctrl;
}

function makeOverturnCause(tick = 240, timeS = 2.4): FailureCausePayload {
  return {
    kind: "overturn",
    tick,
    time_s: timeS,
    subject: "assembly",
    related: null,
    measured: { value: -0.15, unit: "m", badge: "sim" },
    threshold: { value: 0.0, unit: "m", badge: "sim" },
    margin_ratio: -0.3,
    criterion: J06_CRITERIA_KO.overturn,
    details: { reference_length_m: 0.5 },
  };
}

function makeSlipCause(tick = 180, timeS = 1.8): FailureCausePayload {
  return {
    kind: "slip",
    tick,
    time_s: timeS,
    subject: "wheel_fl",
    related: "ground",
    measured: { value: 12.0, unit: "N", badge: "sim" },
    threshold: { value: 10.0, unit: "N", badge: "sim" },
    margin_ratio: (10.0 - 12.0) / 12.0,
    criterion: J06_CRITERIA_KO.slip,
    details: {},
  };
}

function makeTorqueShortageCause(tick = 380, timeS = 3.8): FailureCausePayload {
  return {
    kind: "torque_shortage",
    tick,
    time_s: timeS,
    subject: "motor_drive_1",
    related: null,
    measured: { value: 18.0, unit: "N*m", badge: "sim" },
    threshold: { value: 12.0, unit: "N*m", badge: "sim" },
    margin_ratio: (12.0 - 18.0) / 18.0,
    criterion: J06_CRITERIA_KO.torque_shortage,
    details: {},
  };
}

function makePropellantDepletedCause(tick = 290, timeS = 2.9): FailureCausePayload {
  return {
    kind: "propellant_depleted",
    tick,
    time_s: timeS,
    subject: "thruster_main",
    related: "tank_core",
    measured: { value: 250.0, unit: "N", badge: "sim" },
    threshold: { value: 0.0, unit: "N", badge: "sim" },
    margin_ratio: -1.0,
    criterion: J06_CRITERIA_KO.propellant_depleted,
    details: { remaining_kg: 0.0 },
  };
}

function makeBreakCause(tick = 310, timeS = 3.1): FailureCausePayload {
  return {
    kind: "break",
    tick,
    time_s: timeS,
    subject: "joint_beam_chassis",
    related: null,
    measured: { value: 1200.0, unit: "N", badge: "sim" },
    threshold: { value: 1000.0, unit: "N", badge: "sim" },
    margin_ratio: (1000.0 - 1200.0) / 1200.0,
    criterion: J06_CRITERIA_KO.break,
    details: {},
  };
}

function makeFailedReport(
  causes: readonly FailureCausePayload[],
  overrides: Partial<FailureCauseReportPayload> = {},
): FailureCauseReportPayload {
  const lastTick = causes.length > 0 ? causes[causes.length - 1]!.tick : 240;
  const lastTime = causes.length > 0 ? causes[causes.length - 1]!.time_s : 2.4;
  return {
    run_id: "run-j04d-001",
    badge: "sim",
    is_verdict: false,
    goal_status: "failed",
    failure_tick: lastTick,
    failure_time_s: lastTime,
    causes,
    unclassified: causes.length === 0,
    rule: J06_CAUSE_RULE_KO,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. J-06 Pass-Through & Validation (PC-02)
// ---------------------------------------------------------------------------

describe("J-04d FailureReportTimeline — J-06 pass-through & validation (PC-02)", () => {
  it("renders all five J-06 cause kinds verbatim with exact margins, units, and sim provenance", () => {
    const causes = [
      makeSlipCause(180, 1.8),
      makeOverturnCause(240, 2.4),
      makePropellantDepletedCause(290, 2.9),
      makeBreakCause(310, 3.1),
      makeTorqueShortageCause(380, 3.8),
    ];
    const report = makeFailedReport(causes, { failure_tick: 400, failure_time_s: 4.0 });
    const frames = makeFrames({ count: 51, dtS: 0.01, frameEveryTicks: 10 });

    const vm = buildFailureReportViewModel({ report, frames, durationS: 5.0 });
    expect(vm.validationIssues).toEqual([]);
    expect(vm.isVerdict).toBe(false);
    expect(vm.classifiedCauseCount).toBe(5);
    expect(vm.unclassified).toBe(false);
    expect(vm.triggerLabelKo).toBe("실패 리포트 · 원인 5건");

    expect(vm.items.map((it) => it.kind)).toEqual([
      "slip",
      "overturn",
      "propellant_depleted",
      "break",
      "torque_shortage",
    ]);
    expect(vm.items.map((it) => it.labelKo)).toEqual([
      "슬립",
      "전복",
      "추진제 고갈",
      "파단",
      "토크 부족",
    ]);
    // Exact J-06 margin_ratio preserved without recalculation
    expect(vm.items[0]!.marginRatio).toBeCloseTo(-2 / 12, 12);
    expect(vm.items[0]!.marginPercentText).toBe("-16.7%");
    expect(vm.items[1]!.marginRatio).toBe(-0.3);
    expect(vm.items[1]!.marginPercentText).toBe("-30.0%");
    expect(vm.items[2]!.marginRatio).toBe(-1.0);
    expect(vm.items[2]!.details.remaining_kg).toBe(0.0);
    expect(vm.items[3]!.isSimplifiedModel).toBe(true);
    expect(vm.items[3]!.shape).toBe("cross");
    expect(vm.items[4]!.measured!.displayUnit).toBe("N·m");

    // Exact frame linking
    for (const item of vm.items) {
      expect(item.frameLink.exactTickMatch).toBe(true);
      expect(item.frameLink.resolvedTick).toBe(item.tick);
      expect(item.timeBadge).toBe("sim");
      expect(item.measured!.badge).toBe("sim");
      expect(item.threshold!.badge).toBe("sim");
      expect(item.marginBadge).toBe("sim");
    }
  });

  it("displays '분류되지 않음' verbatim when J-06 marks a failed run unclassified and never invents a cause", () => {
    const frames = makeFrames({
      count: 41,
      dtS: 0.01,
      frameEveryTicks: 10,
      eventsByTick: {
        // Even if an ungrounded overturn observation exists in raw frames, J-04d MUST NOT recompute it!
        150: [
          {
            kind: "overturn",
            tick: 150,
            grounded: false,
            margin: { value: -0.2, unit: "m" },
            reference_length: { value: 0.4, unit: "m" },
          },
        ],
      },
    });
    const report = makeFailedReport([], {
      failure_tick: 240,
      failure_time_s: 2.4,
      unclassified: true,
    });

    const vm = buildFailureReportViewModel({
      report,
      frames,
      durationS: 4.0,
      provenance: { failedConditionLabel: "목표선 도달" },
    });

    expect(vm.validationIssues).toEqual([]);
    expect(vm.unclassified).toBe(true);
    expect(vm.classifiedCauseCount).toBe(0);
    expect(vm.items).toHaveLength(1);
    const entry = vm.items[0]!;
    expect(entry.kind).toBe("unclassified");
    expect(entry.isUnclassified).toBe(true);
    expect(entry.labelKo).toBe("분류되지 않음");
    expect(entry.tick).toBe(240);
    expect(entry.formattedTimeS).toBe("2.4 s");
    expect(entry.measured).toBeNull();
    expect(entry.threshold).toBeNull();
    expect(entry.marginRatio).toBeNull();
    expect(entry.marginSummaryText).toBe(FAILURE_REPORT_COPY.unclassifiedMarginNone);
    expect(entry.frameLink.exactTickMatch).toBe(true);
    expect(entry.frameLink.resolvedTick).toBe(240);
    // Lower lane has exactly one ▲ unclassified marker at failure_tick; raw ungrounded overturn NOT turned into a cause
    expect(vm.lowerLaneMarkers).toHaveLength(1);
    expect(vm.lowerLaneMarkers[0]!.kind).toBe("unclassified");
    expect(vm.lowerLaneMarkers[0]!.shape).toBe("triangle");
  });

  it("handles met, undetermined, and no-goal runs with 0 failure causes and explicit V1 honesty text", () => {
    const frames = makeFrames({ count: 31, dtS: 0.01, frameEveryTicks: 10 });

    const metVm = buildFailureReportViewModel({
      report: {
        run_id: "run-met",
        badge: "sim",
        is_verdict: false,
        goal_status: "met",
        causes: [],
        unclassified: false,
      },
      frames,
    });
    expect(metVm.classifiedCauseCount).toBe(0);
    expect(metVm.items).toHaveLength(0);
    expect(metVm.summaryTextKo).toBe(FAILURE_REPORT_COPY.metGoalFixed);
    expect(metVm.triggerLabelKo).toBe("실패 리포트 · 원인 0건");

    const noGoalVm = buildFailureReportViewModel({
      report: {
        run_id: "run-nogoal",
        badge: "sim",
        is_verdict: false,
        goal_status: null,
        causes: [],
        unclassified: false,
      },
      frames,
    });
    expect(noGoalVm.classifiedCauseCount).toBe(0);
    expect(noGoalVm.items).toHaveLength(0);
    expect(noGoalVm.summaryTextKo).toBe(FAILURE_REPORT_COPY.noGoalFixed);

    const undetVm = buildFailureReportViewModel({
      report: {
        run_id: "run-undet",
        badge: "sim",
        is_verdict: false,
        goal_status: "undetermined",
        causes: [],
        unclassified: false,
      },
      frames,
    });
    expect(undetVm.classifiedCauseCount).toBe(0);
    expect(undetVm.summaryTextKo).toBe(FAILURE_REPORT_COPY.undeterminedFixed);
  });

  it("validates malformed J-06 payloads and reports contract violations", () => {
    const badReport = {
      run_id: "run-bad",
      badge: "declared" as unknown as "sim",
      is_verdict: true as unknown as false,
      goal_status: "met" as const,
      failure_tick: 100,
      failure_time_s: 1.0,
      causes: [makeOverturnCause(150, 1.5)],
      unclassified: true,
    };
    const issues = validateFailureCauseReport(badReport);
    const codes = issues.map((i) => i.code);
    expect(codes).toContain("non_sim_badge");
    expect(codes).toContain("is_verdict_must_be_false");
    expect(codes).toContain("causes_on_non_failed_goal");
    expect(codes).toContain("unclassified_on_non_failed_goal");
    expect(codes).toContain("cause_after_failure_tick");
  });

  it("separates intended separation (◇ up lane) and non-cause breaks (✕ event-only) from J-06 failure causes", () => {
    const frames = makeFrames({
      count: 51,
      dtS: 0.01,
      frameEveryTicks: 10,
      eventsByTick: {
        150: [
          {
            kind: "separation",
            tick: 150,
            reason: "intended_separation",
            separator: "stage_sep_1",
            joint: "joint_stage_12",
            entry: "sched_sep_1",
            impulse: { value: 12.5, unit: "N*s" },
          },
        ],
        310: [
          {
            kind: "break",
            tick: 310,
            reason: "over_threshold",
            joint: "joint_beam_chassis",
            load: { value: 1200, unit: "N" },
            threshold: { value: 1000, unit: "N" },
          },
        ],
        420: [
          // Post-failure break not classified by J-06 as a failure cause
          {
            kind: "break",
            tick: 420,
            reason: "over_threshold",
            joint: "joint_late_debris",
            load: { value: 900, unit: "N" },
            threshold: { value: 800, unit: "N" },
          },
        ],
      },
    });
    const report = makeFailedReport([makeOverturnCause(240, 2.4), makeBreakCause(310, 3.1)], {
      failure_tick: 350,
      failure_time_s: 3.5,
    });

    const vm = buildFailureReportViewModel({ report, frames, durationS: 5.0 });

    // Only J-06 causes appear in items (never intended separation, never post-failure break)
    expect(vm.items.map((i) => i.kind)).toEqual(["overturn", "break"]);
    expect(vm.classifiedCauseCount).toBe(2);

    // Intended separation is placed exclusively in upper lane with ◇ diamond
    expect(vm.separationEvents).toHaveLength(1);
    expect(vm.separationEvents[0]!.shape).toBe("diamond");
    expect(vm.separationEvents[0]!.lane).toBe("up");
    expect(vm.upperLaneMarkers).toHaveLength(1);
    expect(vm.upperLaneMarkers[0]!.kind).toBe("separation");
    expect(vm.upperLaneMarkers[0]!.isFailureCause).toBe(false);

    // Classified break at tick 310 is NOT duplicated in nonCauseBreakEvents; post-failure break at 420 IS event-only
    expect(vm.nonCauseBreakEvents).toHaveLength(1);
    expect(vm.nonCauseBreakEvents[0]!.tick).toBe(420);
    expect(vm.nonCauseBreakEvents[0]!.honestyNoteKo).toBe(
      FAILURE_REPORT_COPY.recordedAsEventOnlyLabel,
    );

    // Lower lane contains overturn (240), classified break (310), and non-cause break (420)
    expect(vm.lowerLaneMarkers.map((m) => [m.tick, m.kind, m.isFailureCause])).toEqual([
      [240, "overturn", true],
      [310, "break", true],
      [420, "non_cause_break", false],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 2. Timeline Frame Linking, Clustering, & Imperative Navigation
// ---------------------------------------------------------------------------

describe("J-04d FailureReportTimeline — frame linking & jump navigation", () => {
  it("resolves exact ticks and falls back to nearest buffered frame without mutating frames (V4)", () => {
    const frames = makeFrames({ count: 11, dtS: 0.01, frameEveryTicks: 20 });
    const snapshotBefore = JSON.stringify(frames);
    const entries = frames.map((f, index) => ({
      index,
      tick: f.tick,
      simTimeS: f.sim_time_s,
      receivedWallMs: null,
      frame: f,
      posesByBody: {},
    }));

    const exact = resolveTimelineFrameLink({
      targetTick: 80,
      targetTimeS: 0.8,
      frames: entries,
      minSimTimeS: 0,
      maxSimTimeS: 2.0,
    });
    expect(exact.exactTickMatch).toBe(true);
    expect(exact.frameIndex).toBe(4);
    expect(exact.resolvedTick).toBe(80);
    expect(exact.normalizedPosition).toBeCloseTo(0.4, 6);

    const nearest = resolveTimelineFrameLink({
      targetTick: 92,
      targetTimeS: 0.92,
      frames: entries,
      minSimTimeS: 0,
      maxSimTimeS: 2.0,
    });
    expect(nearest.exactTickMatch).toBe(false);
    expect(nearest.resolvedTick).toBe(100);
    expect(nearest.frameIndex).toBe(5);

    expect(JSON.stringify(frames)).toBe(snapshotBefore);
  });

  it("scrubs TimelineController directly to the failure frame and pauses playback", () => {
    const frames = makeFrames({ count: 51, dtS: 0.01, frameEveryTicks: 10 });
    const controller = makeTimelineControllerWithFrames(frames, 0.01);
    controller.play();
    expect(controller.state.playbackStatus).toBe("playing");

    const report = makeFailedReport([makeOverturnCause(240, 2.4), makeBreakCause(310, 3.1)], {
      failure_tick: 350,
      failure_time_s: 3.5,
    });
    const vm = buildFailureReportViewModel({
      report,
      timelineState: controller.state,
    });
    const breakMarker = vm.markers.find((m) => m.kind === "break")!;
    const onScrub = vi.fn();

    const nav = jumpTimelineToFailureMarker({
      marker: breakMarker,
      controller,
      onScrubToTick: onScrub,
    });

    expect(nav.targetTick).toBe(310);
    expect(nav.targetTimeS).toBeCloseTo(3.1, 6);
    expect(nav.frameLink.exactTickMatch).toBe(true);
    expect(controller.state.currentTick).toBe(310);
    expect(controller.state.currentSimTimeS).toBeCloseTo(3.1, 6);
    expect(controller.state.playbackStatus).toBe("paused");
    expect(onScrub).toHaveBeenCalledWith(310, 3.1, 31);
  });

  it("clusters closely spaced markers into '+n' groups and steps cleanly across adjacent markers", () => {
    const report = makeFailedReport(
      [
        makeSlipCause(240, 2.4),
        makeOverturnCause(244, 2.44),
        makeTorqueShortageCause(400, 4.0),
      ],
      { failure_tick: 400, failure_time_s: 4.0 },
    );
    const vm = buildFailureReportViewModel({ report, durationS: 5.0, clusterThreshold: 0.025 });

    // 2.4 s (0.48) and 2.44 s (0.488) are 0.008 apart <= 0.025 -> clustered into 1 group with +1 overflow
    expect(vm.lowerClusters).toHaveLength(2);
    expect(vm.lowerClusters[0]!.overflowCount).toBe(1);
    expect(vm.lowerClusters[0]!.markers).toHaveLength(2);
    expect(vm.lowerClusters[1]!.overflowCount).toBe(0);

    // Adjacent marker stepping wraps cleanly
    const first = selectAdjacentFailureMarker({
      markers: vm.markers,
      direction: "next",
      selectedMarkerId: null,
      currentTick: 0,
    })!;
    expect(first.tick).toBe(240);
    const second = selectAdjacentFailureMarker({
      markers: vm.markers,
      direction: "next",
      selectedMarkerId: first.id,
    })!;
    expect(second.tick).toBe(244);
    const wrappedPrev = selectAdjacentFailureMarker({
      markers: vm.markers,
      direction: "prev",
      selectedMarkerId: first.id,
    })!;
    expect(wrappedPrev.tick).toBe(400);

    // Disabling clustering keeps every marker separate
    expect(clusterTimelineMarkers(vm.lowerLaneMarkers, 0)).toHaveLength(3);
  });

  it("formats units, numbers, margin percentages, and supplemental keys deterministically", () => {
    expect(formatDisplayUnit("N*m")).toBe("N·m");
    expect(formatDisplayUnit("N*s")).toBe("N·s");
    expect(formatDisplayUnit("kg/m^3")).toBe("kg/m³");
    expect(formatFailureNumber(-0)).toBe("0");
    expect(formatFailureNumber(1200)).toBe("1200");
    expect(formatFailureNumber(-0.15)).toBe("-0.15");
    expect(formatMarginRatioPercent(-0.16667)).toBe("-16.7%");
    expect(formatMarginRatioPercent(0)).toBe("0.0%");
    expect(buildFailureCauseKey(makeOverturnCause(240, 2.4))).toBe("overturn:240:assembly");
  });
});

// ---------------------------------------------------------------------------
// 3. React Component Rendering, Interaction, V5 Badges, Keyboard & Honesty
// ---------------------------------------------------------------------------

describe("J-04d FailureReportTimeline — React UI, bidirectional linking & V5 badges", () => {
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

  it("links timeline marker clicks -> report expansion -> timestamp link clicks -> timeline scrub", () => {
    const frames = makeFrames({
      count: 51,
      dtS: 0.01,
      frameEveryTicks: 10,
      eventsByTick: {
        150: [
          {
            kind: "separation",
            tick: 150,
            reason: "intended_separation",
            separator: "sep_stage",
            joint: "j_sep",
            entry: "e1",
            impulse: { value: 8.0, unit: "N*s" },
          },
        ],
      },
    });
    const controller = makeTimelineControllerWithFrames(frames, 0.01);
    const report = makeFailedReport(
      [makeOverturnCause(240, 2.4), makeBreakCause(310, 3.1), makeTorqueShortageCause(380, 3.8)],
      { failure_tick: 400, failure_time_s: 4.0 },
    );

    const jumps: FailureNavigationResult[] = [];
    const inspected: BadgeInspectionTarget[] = [];

    act(() => {
      root.render(
        createElement(FailureReportTimeline, {
          report,
          timelineState: controller.state,
          timelineController: controller,
          defaultOpen: false,
          supplementalByCauseKey: {
            "break:310:joint_beam_chassis": {
              subjectDisplayName: "빔–차체 결합",
              thresholdBadge: "default",
              thresholdSource: { ref: "joint_default_threshold" },
              timestepSensitiveBreak: true,
            },
          },
          provenance: { seed: 458, timestepS: 0.01, planet: "earth" },
          onJumpToFailure: (res) => jumps.push(res),
          onInspectBadge: (t) => inspected.push(t),
        }),
      );
    });

    // Initially closed
    expect(container.querySelector("[data-failure-report-card]")).toBeNull();

    // 1) Click the break (✕) marker on the timeline -> opens report, expands break item, scrubs to tick 310
    const breakMarkerBtn = container.querySelector(
      '[data-marker-kind="break"] button',
    ) as HTMLButtonElement;
    expect(breakMarkerBtn).not.toBeNull();
    act(() => {
      breakMarkerBtn.click();
    });

    expect(container.querySelector("[data-failure-report-card]")).not.toBeNull();
    expect(controller.state.currentTick).toBe(310);
    expect(jumps).toHaveLength(1);
    expect(jumps[0]!.kind).toBe("break");
    expect(jumps[0]!.targetTick).toBe(310);

    // Only one accordion item expanded at a time (break)
    const expandedDetails = container.querySelectorAll("[data-failure-detail]");
    expect(expandedDetails).toHaveLength(1);
    const detailText = expandedDetails[0]!.textContent ?? "";
    expect(detailText).toContain("단순화 모델");
    expect(detailText).toContain(FAILURE_REPORT_COPY.timestepSensitiveBreakNotice);
    expect(detailText).toContain("빔–차체 결합");
    expect(detailText).toContain("1200 N");
    expect(detailText).toContain("1000 N");
    expect(detailText).toContain("-16.7%");
    expect(detailText).toContain(FAILURE_REPORT_COPY.notCausationFixed);

    // V5 ValueBadges inside expanded detail: time (sim), measured (sim), threshold (default override), margin (sim)
    const badges = Array.from(
      expandedDetails[0]!.querySelectorAll("button.kin-value-badge"),
    ) as HTMLButtonElement[];
    expect(badges).toHaveLength(4);
    for (const b of badges) {
      // V1: value badges are NEVER disabled
      expect(b.disabled).toBe(false);
    }
    act(() => {
      badges[0]!.click();
      badges[2]!.click();
    });
    expect(inspected).toHaveLength(2);
    expect(inspected[0]!.badge).toBe("sim");
    expect(inspected[0]!.source?.ref).toContain("seed=458");
    expect(inspected[1]!.badge).toBe("default");
    expect(inspected[1]!.source?.ref).toBe("joint_default_threshold");

    // 2) Switch accordion to overturn item and click its timestamp jump link ("2.4 s")
    const overturnHead = container.querySelector(
      '[data-failure-kind="overturn"] .kin-fr-item__head',
    ) as HTMLButtonElement;
    act(() => {
      overturnHead.click();
    });
    expect(container.querySelectorAll("[data-failure-detail]")).toHaveLength(1);
    const jumpLink = container.querySelector(
      '[data-failure-kind="overturn"] [data-jump-to-tick="240"]',
    ) as HTMLButtonElement;
    expect(jumpLink.textContent).toBe("2.4 s");
    act(() => {
      jumpLink.click();
    });
    expect(controller.state.currentTick).toBe(240);
    expect(jumps).toHaveLength(2);
    expect(jumps[1]!.targetTick).toBe(240);

    // 3) Intended separation is NOT in the failure cause list; it sits in the collapsed non-cause section
    expect(container.querySelectorAll("[data-failure-item]")).toHaveLength(3);
    const nonCauseBtn = container.querySelector(
      "[data-non-cause-section] button",
    ) as HTMLButtonElement;
    expect(nonCauseBtn.textContent).toContain("의도한 분리 · 1건 기록 · 실패 원인이 아닙니다");
    act(() => {
      nonCauseBtn.click();
    });
    const sepJump = container.querySelector(
      '[data-non-cause-kind="separation"] .kin-fr-time-link',
    ) as HTMLButtonElement;
    expect(sepJump.textContent).toBe("1.5 s");
    act(() => {
      sepJump.click();
    });
    expect(controller.state.currentTick).toBe(150);

    // 4) Zero primary buttons inside FailureReportTimeline (SC-06 hard constraint #3)
    expect(container.querySelectorAll('[data-primary="1"], .k-prim')).toHaveLength(0);

    // 5) Audit rendered text for V1 forbidden phrases
    const allText = container.textContent ?? "";
    expect(auditFailureReportText(allText, "run")).toEqual([]);
    expect(allText).toContain(FAILURE_REPORT_COPY.l1HonestyLabel);
    expect(allText).toContain(FAILURE_REPORT_COPY.l3HonestyLabel);
    expect(allText).toContain(FAILURE_REPORT_COPY.singleRunFooterFixed);
  });

  it("renders unclassified report (S11), supports hover popover + Esc close + [ ] keyboard stepping", () => {
    const frames = makeFrames({ count: 31, dtS: 0.01, frameEveryTicks: 10 });
    const controller = makeTimelineControllerWithFrames(frames, 0.01);
    const report = makeFailedReport([], {
      failure_tick: 240,
      failure_time_s: 2.4,
      unclassified: true,
    });
    const onClose = vi.fn();

    act(() => {
      root.render(
        createElement(FailureReportTimeline, {
          report,
          timelineState: controller.state,
          timelineController: controller,
          provenance: { failedConditionLabel: "목표선 도달" },
          onClose,
        }),
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("분류되지 않음");
    expect(text).toContain("목표선 도달");
    expect(text).toContain(FAILURE_REPORT_COPY.unclassifiedMarginNone);
    expect(text).toContain(FAILURE_REPORT_COPY.unclassifiedFixed);
    expect(auditFailureReportText(text, "run")).toEqual([]);

    // Focus marker -> shows tooltip popover
    const markerBtn = container.querySelector(
      '[data-marker-kind="unclassified"] button',
    ) as HTMLButtonElement;
    act(() => {
      markerBtn.focus();
    });
    expect(container.querySelector("[data-marker-popover]")).not.toBeNull();

    // First Esc dismisses popover without closing card
    const rootEl = container.querySelector("[data-failure-report-timeline]") as HTMLElement;
    act(() => {
      rootEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector("[data-marker-popover]")).toBeNull();
    expect(container.querySelector("[data-failure-report-card]")).not.toBeNull();

    // Second Esc closes card and calls onClose
    act(() => {
      rootEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector("[data-failure-report-card]")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    // ']' shortcut jumps to unclassified marker and reopens card
    act(() => {
      rootEl.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
    });
    expect(controller.state.currentTick).toBe(240);
    expect(container.querySelector("[data-failure-report-card]")).not.toBeNull();
  });

  it("supports L2 verdict_sample mode (SC-04 S12), invalidated runs (S15), and offline stale badges (S16b)", () => {
    const frames = makeFrames({ count: 31, dtS: 0.01, frameEveryTicks: 10 });
    const report = makeFailedReport([makeOverturnCause(240, 2.4)], {
      failure_tick: 240,
      failure_time_s: 2.4,
    });

    act(() => {
      root.render(
        createElement(FailureReportTimeline, {
          report,
          frames,
          mode: "verdict_sample",
          isStale: true,
          provenance: { sampleTotalCount: 500 },
        }),
      );
    });

    expect(container.querySelector('[data-evidence-level="L2"]')).not.toBeNull();
    const l2Text = container.textContent ?? "";
    expect(l2Text).toContain("L2 · 판정 표본 중 하나");
    expect(l2Text).toContain("n = 500 표본 중 하나의 롤아웃입니다. 대표 결과가 아닙니다.");
    expect(l2Text).toContain("판정 카드로");
    expect(container.querySelector("[data-stale-banner]")).not.toBeNull();
    // All sim badges carry stale styling (`kin-value-badge--stale`) and `오래됨` label
    const staleBadges = container.querySelectorAll("button.kin-value-badge--stale");
    expect(staleBadges.length).toBeGreaterThanOrEqual(4);

    // Re-render invalidated state (SC-06 S15)
    act(() => {
      root.render(
        createElement(FailureReportTimeline, {
          report,
          frames,
          mode: "run",
          invalidated: true,
        }),
      );
    });
    expect(container.querySelector('[data-evidence-level="none"]')).not.toBeNull();
    expect(container.querySelector("[data-invalid-banner]")?.textContent).toBe(
      FAILURE_REPORT_COPY.invalidatedBanner,
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Static Source Guards (no hardcoded gravity / liquid density literals)
// ---------------------------------------------------------------------------

describe("J-04d FailureReportTimeline — static honesty & literal guards", () => {
  it("contains zero hardcoded gravity or liquid density literals in failure-report.ts", () => {
    const src = readFileSync(join(STUDIO_DIR, "src/verdict/failure-report.ts"), "utf8");
    const forbiddenLiterals = [
      /\b9\.81\b/,
      /\b9\.80665\b/,
      /\b3\.72\b/,
      /\b1\.62\b/,
      /\b998\.2\b/,
      /\b1025\b/,
      /\b1026\b/,
    ];
    for (const rx of forbiddenLiterals) {
      expect(src).not.toMatch(rx);
    }
    // Every J-06 kind has a complete descriptor
    for (const kind of FAILURE_CAUSE_KINDS) {
      expect(FAILURE_CAUSE_DESCRIPTORS[kind]).toBeDefined();
    }
  });
});
