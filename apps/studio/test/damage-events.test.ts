import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Frame, Project, RunStarted } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditDamageEventsText,
  buildDamageTimelineMarkers,
  classifyHitMarkerCategory,
  countDamageEvents,
  DAMAGE_CATEGORY_GLYPHS,
  DAMAGE_CATEGORY_LABELS_KO,
  DAMAGE_EVENT_CATEGORIES,
  DAMAGE_EVENT_TOKENS,
  DAMAGE_EVENTS_COPY,
  DAMAGE_EVENTS_OUT_OF_MODEL_ITEMS,
  DAMAGE_EVENTS_RULE_LABEL,
  DAMAGE_EVENTS_SAFETY_BANNER,
  DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
  DAMAGE_OVERLAY_V4_NOTICE,
  DamageEventsTimeline,
  DamageEventsTimelineController,
  evaluateDamageViewportOverlay,
  extractBreakDamageEventsFromFrames,
  filterDamageEvents,
  formatDamageForceN,
  formatDamageLoadSummary,
  formatDamageTimeS,
  fromCombatDamageEvent,
  fromEngineDamageEvent,
  fromEngineHitMarker,
  FUNCTION_LOSS_LABELS_KO,
  normalizeDamageTimelineEvents,
  tokenForDamageCategory,
  verifyEventMarkerAlignment,
  type DamageTimelineEvent,
  type EngineCombatHitMarkerRecord,
  type EngineDamageEventRecord,
} from "../src/combat/damage-events.ts";
import {
  COMBAT_GAME_PHYSICS_BANNER,
  type CombatDamageEvent,
} from "../src/combat/CombatResultCard.tsx";
import { TimelineController } from "../src/timeline/engine.ts";
import { createDefaultCamera, type ViewportSize } from "../src/viewport/camera.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const VIEWPORT: ViewportSize = { width: 960, height: 600 };
const SOURCE = { ref: "CB-05c synthetic combat replay fixture" } as const;
const IDENT = { x: 0, y: 0, z: 0, w: 1 } as const;

function makeSampleProject(): Project {
  const ax = (v: number) => ({ offset: v, terms: [] });
  const pos = (x: number, y: number, z: number) => ({ x: ax(x), y: ax(y), z: ax(z) });
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [
        {
          id: "chassis",
          name: "차체",
          parameters: [],
          snap_points: [],
          specs: [],
          shape: {
            badge: "declared",
            source: SOURCE,
            components: [
              {
                id: "hull",
                operation: "add",
                primitive: { kind: "box", size_x: ax(0.8), size_y: ax(0.5), size_z: ax(0.3) },
                position: pos(0, 0, 0),
                orientation: IDENT,
              },
            ],
          },
        },
      ],
      instances: [
        {
          id: "p1_hull",
          part: "chassis",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SOURCE, position: { x: -2, y: 0, z: 0.25 }, orientation: IDENT },
        },
        {
          id: "p2_hull",
          part: "chassis",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SOURCE, position: { x: 2, y: 0, z: 0.25 }, orientation: IDENT },
        },
      ],
      joints: [],
      actuators: [],
    },
  };
}

function makeReplayFrames(): { readonly started: RunStarted; readonly frames: readonly Frame[] } {
  const started: RunStarted = {
    type: "run_started",
    run_id: "cb05c-run-01",
    kind: "preview",
    badge: "sim",
    project_id: "cb05c-duel-demo",
    revision: 1,
    definition_hash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    planet: "earth",
    seed: 20261209,
    timestep_s: 0.002,
    frame_every_ticks: 50,
    bodies: [
      { id: "p1_body", instances: ["p1_hull"] },
      { id: "p2_body", instances: ["p2_hull"] },
    ],
    model_labels: [DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL],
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
      runtime: { python: "3.12.3", numpy: "2.1.3" },
      core_build: { commit: "06ad41d" },
      compute: {
        integrator: "implicitfast",
        timestep_s: 0.000125,
        substeps_per_tick: 16,
        solver: { solver: "newton" },
      },
      threads: { physics: 1, solver: 1 },
    },
  };

  const ticks = [0, 100, 250, 450, 620, 810, 1000];
  const frames: Frame[] = ticks.map((tick) => ({
    type: "frame",
    run_id: "cb05c-run-01",
    tick,
    sim_time_s: Number((tick * 0.002).toFixed(4)),
    poses: [
      { body: "p1_body", position: { x: -2 + tick * 0.001, y: 0, z: 0.25 }, orientation: IDENT },
      { body: "p2_body", position: { x: 2 - tick * 0.001, y: 0, z: 0.25 }, orientation: IDENT },
    ],
    events:
      tick === 250
        ? [
            {
              kind: "separation",
              tick: 250,
              separator: "sep-0",
              joint: "stage_sep_0",
              entry: "sep-entry-0",
              reason: "intended_separation",
              impulse: { value: 12.5, unit: "N*s" },
            },
          ]
        : tick === 450
          ? [
              {
                kind: "break",
                tick: 450,
                joint: "p2_front_bumper",
                reason: "over_threshold",
                load: { value: 1850, unit: "N" },
                threshold: { value: 1200, unit: "N" },
              },
            ]
          : [],
  }));

  return { started, frames };
}

const SAMPLE_TIMELINE_EVENTS: readonly DamageTimelineEvent[] = [
  {
    id: "ev-impact-100",
    category: "impact",
    tick: 100,
    simTimeS: 0.2,
    victim: "p2",
    attacker: "p1",
    jointId: null,
    bodyId: "p2_armor_front",
    cause: "impact_contact",
    loadN: null,
    thresholdN: null,
    overloadRatio: null,
    windowS: 0.02,
    disabledSubsystems: [],
    disabledActuators: [],
    functionLosses: [],
    worldPosition: { x: 0.4, y: 0.0, z: 0.3 },
    label: "최초 충돌 접촉: P1 투사체 → P2 전면 장갑판",
    detailKo: "운동에너지 충돌 접촉 표식 · 단순화 모델",
    badge: "sim",
    simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
    safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
    sourceMarkerKind: "first_contact",
  },
  {
    id: "ev-break-450",
    category: "joint_break",
    tick: 450,
    simTimeS: 0.9,
    victim: "p2",
    attacker: "p1",
    jointId: "p2_front_bumper",
    bodyId: "p2_bumper",
    cause: "over_threshold",
    loadN: 1850,
    thresholdN: 1200,
    overloadRatio: 1850 / 1200,
    windowS: 0.02,
    disabledSubsystems: [],
    disabledActuators: [],
    functionLosses: [],
    worldPosition: { x: 0.6, y: 0.1, z: 0.35 },
    label: "충돌 파단: P2 'p2_front_bumper'",
    detailKo: "1850.0 N / 임계 1200.0 N (1.54x) · 단순화 모델",
    badge: "sim",
    simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
    safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
    sourceMarkerKind: "opponent_contact_break",
  },
  {
    id: "ev-fnloss-620",
    category: "function_loss",
    tick: 620,
    simTimeS: 1.24,
    victim: "p2",
    attacker: "p1",
    jointId: "p2_drive_mount_l",
    bodyId: "p2_wheel_l",
    cause: "subtree_detached",
    loadN: 1420,
    thresholdN: 950,
    overloadRatio: 1420 / 950,
    windowS: 0.02,
    disabledSubsystems: ["p2_drive_left"],
    disabledActuators: ["p2_motor_l"],
    functionLosses: ["mobility_loss"],
    worldPosition: { x: 0.5, y: -0.25, z: 0.2 },
    label: "기능 상실 (이동 불가): P2 좌측 구동부 분리",
    detailKo: "정지 부품 p2_drive_left · 단순화 모델",
    badge: "sim",
    simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
    safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
    sourceMarkerKind: "structural_break",
  },
  {
    id: "ev-ko-810",
    category: "ko",
    tick: 810,
    simTimeS: 1.62,
    victim: "p2",
    attacker: "p1",
    jointId: "p2_core_mount",
    bodyId: "p2_launcher_pod",
    cause: "over_threshold",
    loadN: 2400,
    thresholdN: 1500,
    overloadRatio: 1.6,
    windowS: 0.02,
    disabledSubsystems: ["p2_launcher_main"],
    disabledActuators: ["p2_launcher_act"],
    functionLosses: ["firepower_loss"],
    worldPosition: { x: 0.35, y: 0.0, z: 0.45 },
    label: "KO 결정 파단: P2 'p2_core_mount' (발사 불가)",
    detailKo: "2400.0 N / 임계 1500.0 N (1.60x) · 단순화 모델",
    badge: "sim",
    simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
    safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
    sourceMarkerKind: "critical_ko_break",
  },
];

describe("CB-05c Damage Events — normalization, engine adapters & exact alignment", () => {
  it("maps SC-13 CombatDamageEvent, CB-07c CombatHitMarker, and CB-05b EngineDamageEventRecord cleanly", () => {
    const sc13Event: CombatDamageEvent = {
      markerId: "hit-1",
      kind: "first_contact",
      tick: 100,
      simTimeS: 0.2,
      recentOpponentContact: true,
      label: "최초 충돌 접촉",
      badge: "sim",
    };
    const convertedSc13 = fromCombatDamageEvent(sc13Event, { x: 0, y: 0, z: 0.3 });
    expect(convertedSc13.category).toBe("impact");
    expect(convertedSc13.badge).toBe("sim");
    expect(convertedSc13.simplifiedModelLabel).toBe(DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL);
    expect(convertedSc13.safetyLabel).toBe(COMBAT_GAME_PHYSICS_BANNER);
    expect(convertedSc13.worldPosition).toEqual({ x: 0, y: 0, z: 0.3 });

    const haloMarker: EngineCombatHitMarkerRecord = {
      marker_id: "halo-ko-810",
      kind: "critical_ko_break",
      tick: 810,
      sim_time_s: 1.62,
      victim: "p2",
      attacker: "p1",
      joint_id: "core_mount",
      child_body: "p2_core",
      world_position_m: [0.2, 0.1, 0.4],
      load_n: 2400,
      threshold_n: 1500,
      overload_ratio: 1.6,
      label: "충돌 파단 · KO 결정",
      badge: "sim",
    };
    const convertedHalo = fromEngineHitMarker(haloMarker);
    expect(convertedHalo.category).toBe("ko");
    expect(convertedHalo.tick).toBe(810);
    expect(convertedHalo.simTimeS).toBe(1.62);
    expect(convertedHalo.worldPosition).toEqual({ x: 0.2, y: 0.1, z: 0.4 });

    const cb05bRecord: EngineDamageEventRecord = {
      sequence: 1,
      tick: 620,
      sim_time_s: 1.24,
      faction: "p2",
      attacker: "p1",
      cause: "over_threshold",
      joint_id: "p2_drive_mount_l",
      body_id: "p2_wheel_l",
      window_load: { value: 1420, unit: "N" },
      break_threshold: { value: 950, unit: "N" },
      load_ratio: 1420 / 950,
      window_s: 0.02,
      disabled_subsystems: ["p2_drive_left"],
      disabled_actuators: ["p2_motor_l"],
      triggered_kos: ["mobility_loss"],
      note_ko: "구동 결합부 파단: p2_drive_mount_l",
      world_position_m: [0.5, -0.25, 0.2],
    };
    const expanded = fromEngineDamageEvent(cb05bRecord);
    expect(expanded).toHaveLength(2);
    expect(expanded[0]!.category).toBe("joint_break");
    expect(expanded[1]!.category).toBe("ko");
    expect(expanded[0]!.tick).toBe(620);
    expect(expanded[1]!.tick).toBe(620);
    expect(expanded[0]!.simTimeS).toBe(1.24);
    expect(expanded[1]!.simTimeS).toBe(1.24);
    expect(expanded[1]!.functionLosses).toEqual(["mobility_loss"]);
    expect(expanded[1]!.label).toContain(FUNCTION_LOSS_LABELS_KO.mobility_loss);
  });

  it("extracts BreakEvent from protocol frames while strictly ignoring intended SeparationEvent", () => {
    const { frames } = makeReplayFrames();
    const extracted = extractBreakDamageEventsFromFrames(frames, {
      resolveFaction: (jointId) => (jointId.startsWith("p2_") ? "p2" : "p1"),
    });
    expect(extracted).toHaveLength(1);
    expect(extracted[0]!.jointId).toBe("p2_front_bumper");
    expect(extracted[0]!.tick).toBe(450);
    expect(extracted[0]!.simTimeS).toBe(0.9);
    expect(extracted[0]!.category).toBe("joint_break");
    expect(extracted[0]!.victim).toBe("p2");
    expect(extracted[0]!.attacker).toBe("p1");
    expect(extracted.some((ev) => ev.jointId === "stage_sep_0")).toBe(false);
  });

  it("guarantees 1:1 timestamp and tick match between event log and timeline markers (CB-05c DoD)", () => {
    // Pass events in scrambled order to verify deterministic chronological sorting.
    const scrambled = [
      SAMPLE_TIMELINE_EVENTS[3]!,
      SAMPLE_TIMELINE_EVENTS[0]!,
      SAMPLE_TIMELINE_EVENTS[2]!,
      SAMPLE_TIMELINE_EVENTS[1]!,
    ];
    const normalized = normalizeDamageTimelineEvents({ events: scrambled });
    expect(normalized.map((e) => e.tick)).toEqual([100, 450, 620, 810]);

    const markers = buildDamageTimelineMarkers({
      events: normalized,
      minTick: 0,
      maxTick: 1000,
      durationS: 2.0,
    });
    const report = verifyEventMarkerAlignment(normalized, markers);
    expect(report.aligned).toBe(true);
    expect(report.mismatches).toEqual([]);
    expect(report.eventCount).toBe(4);
    expect(report.markerCount).toBe(4);

    for (let i = 0; i < normalized.length; i += 1) {
      expect(markers[i]!.eventId).toBe(normalized[i]!.id);
      expect(markers[i]!.tick).toBe(normalized[i]!.tick);
      expect(markers[i]!.simTimeS).toBe(normalized[i]!.simTimeS);
      expect(markers[i]!.category).toBe(normalized[i]!.category);
      expect(markers[i]!.normalizedPosition).toBeCloseTo(normalized[i]!.tick / 1000, 6);
      expect(markers[i]!.badge).toBe("sim");
      expect(markers[i]!.simplifiedModelLabel).toBe(DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL);
    }

    // Tampered marker timestamp must be detected as mismatch.
    const tampered = [
      { ...markers[0]!, simTimeS: markers[0]!.simTimeS + 0.05 },
      ...markers.slice(1),
    ];
    const badReport = verifyEventMarkerAlignment(normalized, tampered);
    expect(badReport.aligned).toBe(false);
    expect(badReport.mismatches[0]).toContain("Timestamp mismatch");
  });

  it("formats SI units, classifies markers, and counts/filters categories cleanly", () => {
    expect(formatDamageTimeS(0.9)).toBe("0.900 s");
    expect(formatDamageForceN(1850)).toBe("1850.0 N");
    expect(formatDamageLoadSummary(1850, 1200, null)).toBe("1850.0 N / 임계 1200.0 N (1.54x)");
    expect(classifyHitMarkerCategory("first_contact")).toBe("impact");
    expect(classifyHitMarkerCategory("opponent_contact_break")).toBe("joint_break");
    expect(classifyHitMarkerCategory("critical_ko_break")).toBe("ko");

    const counts = countDamageEvents(SAMPLE_TIMELINE_EVENTS);
    expect(counts).toEqual({
      total: 4,
      impact: 1,
      joint_break: 1,
      function_loss: 1,
      ko: 1,
    });

    const koOnly = filterDamageEvents(SAMPLE_TIMELINE_EVENTS, {
      categories: ["ko"],
      faction: "all",
    });
    expect(koOnly).toHaveLength(1);
    expect(koOnly[0]!.id).toBe("ev-ko-810");

    const p1Only = filterDamageEvents(SAMPLE_TIMELINE_EVENTS, {
      categories: [],
      faction: "p1",
    });
    expect(p1Only).toHaveLength(0);

    // Every category maps to a semantic @kinetra/ui token (zero raw hex/rgb).
    for (const cat of DAMAGE_EVENT_CATEGORIES) {
      expect(tokenForDamageCategory(cat)).toMatch(/^--kin-color-/);
      expect(DAMAGE_CATEGORY_GLYPHS[cat].length).toBeGreaterThan(0);
      expect(DAMAGE_CATEGORY_LABELS_KO[cat].length).toBeGreaterThan(0);
    }
    expect(tokenForDamageCategory("ko", true)).toBe(DAMAGE_EVENT_TOKENS.selected);
  });
});

describe("CB-05c DamageEventsTimelineController — TimelineController jump-to-tick & V4 invariance", () => {
  it("syncs with TimelineController on jump-to-tick and never mutates Project or Frames (V4)", () => {
    const project = makeSampleProject();
    const { started, frames } = makeReplayFrames();
    const beforeProjectJson = JSON.stringify(project);
    const beforeFramesJson = JSON.stringify(frames);

    const tl = new TimelineController({ project, revision: 1 });
    tl.handleServerMessage(started, { plannedDurationS: 2.0 });
    for (const f of frames) {
      tl.handleServerMessage(f, { receivedWallMs: 1000 + f.tick });
    }

    const onJump = vi.fn();
    const ctrl = new DamageEventsTimelineController({
      events: SAMPLE_TIMELINE_EVENTS,
      timelineController: tl,
      trajectoryHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      onJumpToTick: onJump,
    });

    expect(ctrl.verifyAlignment().aligned).toBe(true);
    expect(ctrl.getState().safetyBanner).toBe(COMBAT_GAME_PHYSICS_BANNER);
    expect(ctrl.getState().bannerLocked).toBe(true);
    expect(ctrl.getState().simplifiedModelLabel).toBe(DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL);

    // Jump directly to the joint_break event at tick 450 (t = 0.900 s).
    const jumped = ctrl.selectEventAndJump("ev-break-450");
    expect(jumped?.tick).toBe(450);
    expect(tl.state.currentTick).toBe(450);
    expect(tl.state.currentSimTimeS).toBeCloseTo(0.9, 6);
    expect(ctrl.getState().currentTick).toBe(450);
    expect(ctrl.getState().selectedEventId).toBe("ev-break-450");
    expect(ctrl.getState().lastJumpedTick).toBe(450);
    expect(onJump).toHaveBeenCalledWith(450, expect.objectContaining({ id: "ev-break-450" }));

    // Step next -> function_loss at tick 620 -> KO at tick 810.
    const next1 = ctrl.jumpToNextEvent();
    expect(next1?.id).toBe("ev-fnloss-620");
    expect(tl.state.currentTick).toBe(620);

    const next2 = ctrl.jumpToNextEvent();
    expect(next2?.id).toBe("ev-ko-810");
    expect(tl.state.currentTick).toBe(810);

    // Step previous -> back to tick 620.
    const prev = ctrl.jumpToPreviousEvent();
    expect(prev?.id).toBe("ev-fnloss-620");
    expect(tl.state.currentTick).toBe(620);

    // Evaluate viewport visual overlay (read-only projection).
    const camera = createDefaultCamera({ target: { x: 0.4, y: 0, z: 0.3 }, distanceM: 3.0 });
    const overlay = ctrl.evaluateOverlay(camera, VIEWPORT);
    expect(overlay.safetyLabel).toBe(COMBAT_GAME_PHYSICS_BANNER);
    expect(overlay.simplifiedModelLabel).toBe(DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL);
    expect(overlay.v4ReadOnlyNotice).toBe(DAMAGE_OVERLAY_V4_NOTICE);
    // At t = 1.24 s (window 0.5 s), ev-break-450 (0.9 s) and ev-fnloss-620 (1.24 s) are active.
    expect(overlay.markers.map((m) => m.eventId)).toEqual(["ev-break-450", "ev-fnloss-620"]);
    expect(overlay.svg.rings.length).toBeGreaterThan(0);
    expect(overlay.svg.labels.every((l) => l.subtext.includes(DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL))).toBe(true);
    expect(overlay.svg.labels.every((l) => l.subtext.includes("시뮬"))).toBe(true);

    // Trajectory hash & original Project/Frame objects remain 100% immutable (V4).
    expect(ctrl.getState().trajectoryHash).toBe(
      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    expect(
      DamageEventsTimelineController.verifyReadOnlySnapshot(
        beforeProjectJson,
        project,
        beforeFramesJson,
        frames,
      ),
    ).toBe(true);

    ctrl.dispose();
  });

  it("pins selected event marker in viewport overlay even when playhead is outside active window", () => {
    const camera = createDefaultCamera({ target: { x: 0.4, y: 0, z: 0.3 }, distanceM: 3.0 });
    const overlay = evaluateDamageViewportOverlay({
      events: SAMPLE_TIMELINE_EVENTS,
      currentTick: 100,
      currentSimTimeS: 0.2,
      camera,
      viewport: VIEWPORT,
      selectedEventId: "ev-ko-810",
    });

    const ids = overlay.markers.map((m) => m.eventId);
    expect(ids).toContain("ev-impact-100");
    expect(ids).toContain("ev-ko-810");
    const koMarker = overlay.markers.find((m) => m.eventId === "ev-ko-810")!;
    expect(koMarker.phase).toBe("pinned");
    expect(koMarker.selected).toBe(true);
    expect(koMarker.colorToken).toBe(DAMAGE_EVENT_TOKENS.selected);
  });
});

describe("CB-05c DamageEventsTimeline React Component — SC-13 S8, safety line, badges, token-only CSS", () => {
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

  function renderTimeline(ctrl: DamageEventsTimelineController, onSelect = vi.fn()) {
    act(() => {
      root.render(
        createElement(DamageEventsTimeline, {
          controller: ctrl,
          onSelectEvent: onSelect,
        }),
      );
    });
    return container;
  }

  function click(el: Element | null) {
    expect(el).not.toBeNull();
    act(() => {
      (el as HTMLElement).click();
    });
  }

  it("renders non-removable safety banner, simplified-model label, V5 sim badge, all 4 categories, and exact DOM marker/log timestamps", () => {
    const onJump = vi.fn();
    const ctrl = new DamageEventsTimelineController({
      events: SAMPLE_TIMELINE_EVENTS,
      minTick: 0,
      maxTick: 1000,
      durationS: 2.0,
      onJumpToTick: onJump,
    });

    const el = renderTimeline(ctrl);
    const text = el.textContent ?? "";

    // 1. Mandatory non-removable safety banner (zero close/hide buttons inside banner)
    const banner = el.querySelector('[data-damage-safety-banner="locked"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain(COMBAT_GAME_PHYSICS_BANNER);
    expect(banner?.querySelector("button")).toBeNull();

    // 2. Simplified model label + V5 sim badge + V4 read-only notice + out-of-model disclosures
    expect(text).toContain(DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL);
    expect(text).toContain(DAMAGE_EVENTS_COPY.v5SimLabel);
    expect(text).toContain(DAMAGE_OVERLAY_V4_NOTICE);
    expect(text).toContain(DAMAGE_EVENTS_RULE_LABEL);
    for (const item of DAMAGE_EVENTS_OUT_OF_MODEL_ITEMS) {
      expect(text).toContain(item);
    }

    // 3. Zero primary buttons anywhere inside the component (SC-13 rule 3)
    expect(el.querySelector('[class*="primary"]')).toBeNull();

    // 4. All 4 damage event categories visible in DOM
    for (const cat of DAMAGE_EVENT_CATEGORIES) {
      expect(el.querySelector(`[data-damage-event-category="${cat}"]`)).not.toBeNull();
      expect(el.querySelector(`[data-damage-marker-category="${cat}"]`)).not.toBeNull();
    }

    // 5. Exact DOM parity between event log timestamps/ticks and timeline rail markers (CB-05c DoD)
    const logButtons = Array.from(el.querySelectorAll("[data-damage-event-id]"));
    const markerButtons = Array.from(el.querySelectorAll("[data-damage-marker-id]"));
    expect(logButtons).toHaveLength(4);
    expect(markerButtons).toHaveLength(4);

    for (let i = 0; i < logButtons.length; i += 1) {
      const logBtn = logButtons[i]!;
      const markerBtn = markerButtons[i]!;
      expect(markerBtn.getAttribute("data-damage-marker-id")).toBe(
        logBtn.getAttribute("data-damage-event-id"),
      );
      expect(markerBtn.getAttribute("data-damage-marker-tick")).toBe(
        logBtn.getAttribute("data-damage-event-tick"),
      );
      expect(markerBtn.getAttribute("data-damage-marker-time")).toBe(
        logBtn.getAttribute("data-damage-event-time"),
      );
    }

    // 6. Clicking a timeline marker jumps to that exact tick
    click(el.querySelector('[data-damage-marker-id="ev-ko-810"]'));
    expect(onJump).toHaveBeenCalledWith(810, expect.objectContaining({ id: "ev-ko-810" }));
    expect(ctrl.getState().selectedEventId).toBe("ev-ko-810");
    expect(el.querySelector('[data-damage-playhead="1"]')?.textContent).toContain("tick 810");

    // 7. Filtering by category narrows both log and timeline markers in lockstep
    click(el.querySelector('[data-damage-filter-category="function_loss"]'));
    const filteredLogs = el.querySelectorAll("[data-damage-event-id]");
    const filteredMarkers = el.querySelectorAll("[data-damage-marker-id]");
    expect(filteredLogs).toHaveLength(1);
    expect(filteredMarkers).toHaveLength(1);
    expect(filteredLogs[0]!.getAttribute("data-damage-event-tick")).toBe("620");
    expect(filteredMarkers[0]!.getAttribute("data-damage-marker-tick")).toBe("620");
    expect(ctrl.verifyAlignment().aligned).toBe(true);

    // 8. Safety-line text audit passes on rendered text
    expect(auditDamageEventsText(text)).toEqual([]);
  });

  it("audits safety-line violations accurately and uses token-only CSS with zero raw hex/rgb literals", () => {
    expect(auditDamageEventsText("아무 내용")).toHaveLength(2);
    expect(
      auditDamageEventsText(
        `${COMBAT_GAME_PHYSICS_BANNER} ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL} 실제 무기 성능`,
      ),
    ).toEqual(['Forbidden combat/V1 phrase present: "실제 무기 성능"']);

    const css = readFileSync(
      resolve(STUDIO_DIR, "src", "combat", "damage-events.css"),
      "utf8",
    );
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssWithoutComments).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(cssWithoutComments).not.toMatch(/\brgba?\s*\(/i);
    expect(cssWithoutComments).toContain("var(--kin-color-");
  });
});
