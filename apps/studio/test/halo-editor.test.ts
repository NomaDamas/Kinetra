import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BodyPose, Frame, MissingDefinition, Quaternion } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_PRESET_IDS, CameraPresets, computeTrajectoryHash } from "../src/camera/presets.ts";
import {
  buildEndCardAttemptSummary,
  DEFAULT_SEGMENT_CAMERA_PRESETS,
  DEFAULT_SEGMENT_DURATIONS_S,
  FORBIDDEN_HALO_HONESTY_PHRASES,
  HALO_EDITOR_SCHEMA_VERSION,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  HaloEditor,
  HaloEditorView,
  SEGMENT_DURATION_BOUNDS_S,
  validateSegmentDuration,
  type HaloKeyAssumption,
  type HaloRecordedAttempt,
  type HaloVerdictContext,
} from "../src/halo/editor/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");

function quatFromZ(angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

function makeTrajectory(runId: string, frameCount = 11, dtS = 0.2): Frame[] {
  const frames: Frame[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const t = Math.round(i * dtS * 1e9) / 1e9;
    const pose: BodyPose = {
      body: "chassis",
      position: { x: t * 1.5, y: 0, z: 0.4 + Math.max(0, Math.sin(t)) * 0.2 },
      orientation: quatFromZ(t * 0.25),
    };
    frames.push({
      type: "frame",
      run_id: runId,
      tick: i * 10,
      sim_time_s: t,
      poses: [pose],
      events: [],
    });
  }
  return frames;
}

function makeSampleAttempts(): HaloRecordedAttempt[] {
  return [
    {
      runId: "run-attempt-fail-1",
      label: "시도 1",
      outcome: "failure",
      failureCause: "propellant_depleted",
      failureTimeS: 2.4,
      frames: makeTrajectory("run-attempt-fail-1"),
    },
    {
      runId: "run-attempt-fail-2",
      label: "시도 2",
      outcome: "failure",
      failureCause: "overturn",
      failureTimeS: 3.1,
      frames: makeTrajectory("run-attempt-fail-2"),
    },
    {
      runId: "run-attempt-ok-3",
      label: "시도 3",
      outcome: "success",
      frames: makeTrajectory("run-attempt-ok-3"),
    },
  ];
}

// Values from design-system.md §10 canonical gallery example data (no invented physics constants).
const SAMPLE_KEY_ASSUMPTIONS: readonly HaloKeyAssumption[] = [
  {
    id: "nozzle-thrust",
    label: "노즐당 추력",
    valueText: "8",
    unit: "kN",
    badge: "declared",
    modifier: "카탈로그 밖",
  },
  {
    id: "thrust-noise",
    label: "추력 잡음",
    valueText: "없음",
    badge: "default",
  },
];

const FEASIBLE_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "FEASIBLE_FOUND",
  pSuccess: 0.152,
  ciLow: 0.123,
  ciHigh: 0.186,
  sampleCount: 500,
  keyAssumptions: SAMPLE_KEY_ASSUMPTIONS,
  sensitivityTop: "노즐별 추력 잡음 ±10%",
};

describe("HaloEditor composition state machine & V4/V1 invariants (H-02a)", () => {
  it("initializes the fixed 4-segment flow (question -> attempt -> verdict_reveal -> end_card) with default durations & cameras", () => {
    const attempts = makeSampleAttempts();
    const editor = new HaloEditor({
      projectName: "점프대 시험 1",
      planet: "mars",
      attempts,
      verdict: FEASIBLE_VERDICT,
    });

    const state = editor.getState();
    expect(HALO_SEGMENT_IDS).toEqual(["question", "attempt", "verdict_reveal", "end_card"]);
    expect(state.selectedSegmentId).toBe("question");
    expect(state.playing).toBe(false); // WCAG 2.2.2: never auto-plays
    expect(state.openAccordion).toBe("none");
    expect(state.trajectoryAudit.valid).toBe(true);
    expect(state.trajectoryAudit.notice).toBe(HALO_HONESTY_COPY.trajectoryHashMatch);

    const timings = editor.getSegmentTimings();
    expect(timings.map((t) => t.id)).toEqual(["question", "attempt", "verdict_reveal", "end_card"]);
    expect(timings.map((t) => t.label)).toEqual(["질문", "시도", "판정 공개", "엔드카드"]);
    expect(timings.map((t) => t.durationS)).toEqual([
      DEFAULT_SEGMENT_DURATIONS_S.question,
      DEFAULT_SEGMENT_DURATIONS_S.attempt,
      DEFAULT_SEGMENT_DURATIONS_S.verdict_reveal,
      DEFAULT_SEGMENT_DURATIONS_S.end_card,
    ]);
    expect(editor.getTotalDurationS()).toBe(27.0);

    // Proportional widths sum to 100%
    const totalPct = timings.reduce((acc, t) => acc + t.widthPercent, 0);
    expect(totalPct).toBeCloseTo(100, 6);

    // Default V5 provenance is `default`
    for (const segId of HALO_SEGMENT_IDS) {
      expect(state.segments[segId].durationProvenance.badge).toBe("default");
      expect(state.segments[segId].cameraProvenance.badge).toBe("default");
      expect(state.segments[segId].cameraPresetId).toBe(DEFAULT_SEGMENT_CAMERA_PRESETS[segId]);
    }
  });

  it("edits segment duration and camera preset, updating V5 badge (default -> declared) and validating bounds", () => {
    const attempts = makeSampleAttempts();
    const hashesBefore = attempts.map((a) => computeTrajectoryHash(a.frames));
    const editor = new HaloEditor({ attempts, verdict: FEASIBLE_VERDICT });

    // Invalid duration (<= 0 or out of bounds) rejected cleanly without mutating stored duration
    const zeroResult = editor.setSegmentDuration("question", 0);
    expect(zeroResult.error).not.toBeNull();
    expect(zeroResult.error?.code).toBe("DURATION_OUT_OF_RANGE");
    expect(editor.getState().segments.question.durationS).toBe(DEFAULT_SEGMENT_DURATIONS_S.question);

    const nanIssue = validateSegmentDuration("attempt", Number.NaN);
    expect(nanIssue?.code).toBe("DURATION_NON_FINITE");

    // Valid duration update transitions badge default -> declared and records previousValue
    const okResult = editor.setSegmentDuration("question", 8.5);
    expect(okResult.error).toBeNull();
    expect(okResult.state.segments.question.durationS).toBe(8.5);
    expect(okResult.state.segments.question.durationProvenance.badge).toBe("declared");
    expect(okResult.state.segments.question.durationProvenance.previousValue).toBe(5.0);

    // Camera preset change transitions camera badge default -> declared
    const afterCam = editor.setSegmentCameraPreset("question", BUILTIN_PRESET_IDS.partCloseup);
    expect(afterCam.segments.question.cameraPresetId).toBe(BUILTIN_PRESET_IDS.partCloseup);
    expect(afterCam.segments.question.cameraProvenance.badge).toBe("declared");

    // Reject unknown camera preset
    expect(() => editor.setSegmentCameraPreset("attempt", "preset-does-not-exist")).toThrow();

    // V4: recorded trajectory hashes are bit-identical before & after all edits
    const hashesAfter = attempts.map((a) => computeTrajectoryHash(a.frames));
    expect(hashesAfter).toEqual(hashesBefore);
    expect(editor.verifyTrajectories().valid).toBe(true);
  });

  it("detects post-load trajectory mutation and blocks export with SC-08 S14 hash mismatch (V4)", () => {
    const attempts = makeSampleAttempts();
    const editor = new HaloEditor({ attempts, verdict: FEASIBLE_VERDICT });
    expect(editor.getExportLocks()).toEqual([]);

    // Tamper with a recorded trajectory pose in-place to simulate V4 violation
    const mutablePos = attempts[0]!.frames[0]!.poses[0]!.position as { x: number; y: number; z: number };
    mutablePos.x += 0.5;

    const audit = editor.verifyTrajectories();
    expect(audit.valid).toBe(false);
    expect(audit.mismatchedRunIds).toEqual(["run-attempt-fail-1"]);
    expect(audit.notice).toBe(HALO_HONESTY_COPY.hashMismatchTitle);
    expect(audit.detail).toBe(HALO_HONESTY_COPY.hashMismatchDetail);

    const locks = editor.getExportLocks();
    expect(locks.some((l) => l.code === "TRAJECTORY_HASH_MISMATCH")).toBe(true);
  });

  it("enforces V1 honesty captions for all 4 verdict kinds, no-verdict, and invalid-verdict states", () => {
    const attempts = makeSampleAttempts();

    // 1. FEASIBLE_FOUND
    const feasibleEditor = new HaloEditor({ attempts, verdict: FEASIBLE_VERDICT });
    const feasibleCaptions = feasibleEditor.getCaptionsForSegment("verdict_reveal");
    expect(feasibleCaptions.every((c) => c.locked)).toBe(true);
    expect(feasibleCaptions.some((c) => c.text.includes("15.2% [12.3, 18.6] n = 500"))).toBe(true);
    expect(feasibleCaptions.some((c) => c.text.includes("노즐당 추력: 8 kN"))).toBe(true);
    expect(feasibleCaptions.some((c) => c.text.includes(HALO_HONESTY_COPY.l3Empty))).toBe(true);

    // End card does NOT repeat probability (SC-08 0절 6항 / 7절)
    const endCardCaptions = feasibleEditor.getCaptionsForSegment("end_card");
    expect(endCardCaptions.some((c) => c.text.includes("15.2%"))).toBe(false);
    expect(endCardCaptions.some((c) => c.text.includes("FEASIBLE_FOUND"))).toBe(true);
    expect(endCardCaptions.some((c) => c.text.includes("기록된 시도 성공 1 / 전체 3"))).toBe(true);

    // 2. INFEASIBLE_NECESSARY_CONDITION
    const infeasibleEditor = new HaloEditor({
      attempts,
      verdict: {
        kind: "valid",
        code: "INFEASIBLE_NECESSARY_CONDITION",
        violatedCondition: "추력 대 중량비",
        marginText: "-0.34",
        probabilityReason: "필요조건 미충족으로 몬테카를로 생략",
        sensitivityReason: "확률 미산출",
        keyAssumptions: SAMPLE_KEY_ASSUMPTIONS,
      },
    });
    const infCaptions = infeasibleEditor.getCaptionsForSegment("verdict_reveal");
    expect(infCaptions.some((c) => c.text.includes(HALO_HONESTY_COPY.infeasibleSummary))).toBe(true);
    expect(infCaptions.some((c) => c.text.includes(HALO_HONESTY_COPY.probabilityNotComputed))).toBe(true);
    expect(infCaptions.some((c) => c.text.includes(HALO_HONESTY_COPY.sensitivityNotComputed))).toBe(true);

    // 3. NOT_FOUND_IN_BUDGET (weak evidence, never says "불가능")
    const notFoundEditor = new HaloEditor({
      attempts,
      verdict: {
        kind: "valid",
        code: "NOT_FOUND_IN_BUDGET",
        budgetSummary: "200회 롤아웃 · 30 s",
        probabilityReason: "성공 궤적 미발견",
        sensitivityReason: "성공 궤적 미발견",
        keyAssumptions: SAMPLE_KEY_ASSUMPTIONS,
      },
    });
    const nfCaptions = notFoundEditor.getCaptionsForSegment("verdict_reveal");
    expect(nfCaptions.some((c) => c.text.includes(HALO_HONESTY_COPY.notFoundSummary))).toBe(true);
    expect(nfCaptions.every((c) => !c.text.includes("불가능"))).toBe(true);

    // 4. OUT_OF_MODEL
    const oomEditor = new HaloEditor({
      attempts,
      verdict: {
        kind: "valid",
        code: "OUT_OF_MODEL",
        phenomenon: "연소·폭발",
        probabilityReason: "모델 범위 밖",
        sensitivityReason: "모델 범위 밖",
        keyAssumptions: [],
      },
    });
    const oomCaptions = oomEditor.getCaptionsForSegment("verdict_reveal");
    expect(oomCaptions.some((c) => c.text.includes(HALO_HONESTY_COPY.outOfModel))).toBe(true);
    expect(oomCaptions.every((c) => !c.text.includes("불가능"))).toBe(true);

    // 5. No verdict (single run only -> "판정 없음: 1회 실행", no fabricated numbers)
    const noVerdictEditor = new HaloEditor({ attempts, verdict: { kind: "none" } });
    const nvVerdictCaptions = noVerdictEditor.getCaptionsForSegment("verdict_reveal");
    expect(nvVerdictCaptions.some((c) => c.text === HALO_HONESTY_COPY.noVerdict)).toBe(true);
    expect(nvVerdictCaptions.every((c) => !c.text.includes("%"))).toBe(true);

    const nvSuccessAttemptCaptions = noVerdictEditor.getCaptionsForSegment(
      "attempt",
      "지구",
      attempts[2],
    );
    expect(nvSuccessAttemptCaptions.some((c) => c.text === HALO_HONESTY_COPY.sampleOfMany)).toBe(true);
    expect(nvSuccessAttemptCaptions.some((c) => c.text === HALO_HONESTY_COPY.noVerdict)).toBe(true);

    // 6. Invalidated verdict blocks export until explicit "판정 없이 내보내기" opt-in
    const invalidEditor = new HaloEditor({ attempts, verdict: { kind: "invalid" } });
    expect(invalidEditor.getExportLocks().some((l) => l.code === "INVALID_VERDICT")).toBe(true);
    const invCaptions = invalidEditor.getCaptionsForSegment("verdict_reveal");
    expect(invCaptions.some((c) => c.text === HALO_HONESTY_COPY.invalidVerdict)).toBe(true);

    invalidEditor.setAllowExportWithoutVerdict(true);
    expect(invalidEditor.getExportLocks().some((l) => l.code === "INVALID_VERDICT")).toBe(false);
    expect(
      invalidEditor
        .getCaptionsForSegment("verdict_reveal")
        .some((c) => c.text === HALO_HONESTY_COPY.noVerdict),
    ).toBe(true);

    // Zero forbidden V1 phrases across all generated captions
    const allTexts = [
      ...feasibleCaptions,
      ...endCardCaptions,
      ...infCaptions,
      ...nfCaptions,
      ...oomCaptions,
      ...nvVerdictCaptions,
      ...invCaptions,
    ].map((c) => c.text);
    for (const text of allTexts) {
      for (const forbidden of FORBIDDEN_HALO_HONESTY_PHRASES) {
        expect(text).not.toContain(forbidden);
      }
    }
  });

  it("computes SC-08 §7 end-card attempt counts accurately for E1, E2, and E3", () => {
    const attempts = makeSampleAttempts();

    // E1: all 3 attempts (including 2 failures) included
    const e1 = buildEndCardAttemptSummary(
      attempts,
      attempts.map((a) => a.runId),
      FEASIBLE_VERDICT,
    );
    expect(e1?.variant).toBe("E1");
    expect(e1?.hasOmittedFailures).toBe(false);
    expect(e1?.lineText).toBe("기록된 시도 성공 1 / 전체 3 · 영상에 3건 모두 있음");
    expect(e1?.badge).toBe("sim");
    expect(e1?.unit).toBe("건");
    expect(e1?.locked).toBe(true);

    // E2: failed attempts exist but omitted -> mandatory locked disclosure
    const e2 = buildEndCardAttemptSummary(attempts, ["run-attempt-ok-3"], FEASIBLE_VERDICT);
    expect(e2?.variant).toBe("E2");
    expect(e2?.hasOmittedFailures).toBe(true);
    expect(e2?.lineText).toBe("기록된 시도 성공 1 / 전체 3 · 영상에는 1건만 있음");
    expect(e2?.lockReason).toBe(HALO_HONESTY_COPY.attemptCountLockedReason);

    // E3: no verdict
    const e3 = buildEndCardAttemptSummary(attempts, ["run-attempt-ok-3"], { kind: "none" });
    expect(e3?.variant).toBe("E3");
    expect(e3?.lineText).toBe("기록된 시도 성공 1 / 전체 3 · 영상에는 1건만 있음");
  });

  it("integrates with H-01a CameraPresets keyframes and evaluates deterministic previews across all 4 segments", () => {
    const attempts = makeSampleAttempts();
    const cameraPresets = new CameraPresets();
    const editor = new HaloEditor({
      attempts,
      cameraPresets,
      verdict: FEASIBLE_VERDICT,
    });

    const kf = editor.addCameraKeyframe({
      simTimeS: 1.0,
      presetId: BUILTIN_PRESET_IDS.partCloseup,
      transitionDurationS: 0.4,
    });
    expect(editor.listCameraKeyframes().map((k) => k.id)).toEqual([kf.id]);

    // Question segment at t = 2.0 s
    const qEval = editor.evaluatePreviewAt(2.0);
    expect(qEval.segmentId).toBe("question");
    expect(qEval.camera?.activePresetId).toBe(BUILTIN_PRESET_IDS.orbit);
    expect(qEval.trajectoryAudit.valid).toBe(true);

    // Attempt segment at t = 6.0 s (within [5.0, 17.0]) uses keyframe track
    const aEval = editor.evaluatePreviewAt(6.0);
    expect(aEval.segmentId).toBe("attempt");
    expect(aEval.activeAttempt?.runId).toBe("run-attempt-fail-1");
    expect(aEval.captions.some((c) => c.text.includes(HALO_FAILURE_CAUSE_LABELS.propellant_depleted))).toBe(true);
    expect(aEval.camera?.activePresetId).toBe(BUILTIN_PRESET_IDS.partCloseup);

    // Verdict reveal segment at t = 18.0 s (within [17.0, 23.0])
    const vEval = editor.evaluatePreviewAt(18.0);
    expect(vEval.segmentId).toBe("verdict_reveal");
    expect(vEval.captions.some((c) => c.role === "verdict_probability")).toBe(true);

    // End card segment at t = 24.0 s (within [23.0, 27.0])
    const eEval = editor.evaluatePreviewAt(24.0);
    expect(eEval.segmentId).toBe("end_card");
    expect(eEval.endCardSummary?.variant).toBe("E1");

    // Serializable snapshot is deterministic and independent of Project JSON
    const snapA = editor.toSnapshot();
    const snapB = editor.toSnapshot();
    expect(snapA.schemaVersion).toBe(HALO_EDITOR_SCHEMA_VERSION);
    expect(editor.computeCompositionHash()).toBe(editor.computeCompositionHash());
    expect(snapA).toEqual(snapB);

    // Removing keyframe works cleanly
    expect(editor.removeCameraKeyframe(kf.id)).toBe(true);
    expect(editor.listCameraKeyframes()).toHaveLength(0);
  });

  it("blocks export for C-07 missing definitions, unverified assets, and engine offline while preserving offline editing", () => {
    const attempts = makeSampleAttempts();
    const missingDef: MissingDefinition = {
      kind: "part",
      id: "part-missing-thruster",
      instances: ["inst-1"],
    };
    const editor = new HaloEditor({
      attempts,
      verdict: FEASIBLE_VERDICT,
      missingDefinitions: [missingDef],
      unverifiedAssetIds: ["asset-unlicensed-01"],
      engineOnline: false,
    });

    const lockCodes = editor.getExportLocks().map((l) => l.code);
    expect(lockCodes).toContain("MISSING_DEFINITIONS");
    expect(lockCodes).toContain("UNVERIFIED_ASSETS");
    expect(lockCodes).toContain("ENGINE_OFFLINE");

    // SC-08 S17: recorded trajectory composition editing still works while offline
    const res = editor.setSegmentDuration("end_card", 6.0);
    expect(res.error).toBeNull();
    expect(editor.getState().segments.end_card.durationS).toBe(6.0);
  });
});

describe("HaloEditorView SC-08 DOM & accessibility contract", () => {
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

  function renderEditor(
    editor: HaloEditor,
    extraProps: Partial<Parameters<typeof HaloEditorView>[0]> = {},
  ): HTMLDivElement {
    act(() => {
      root.render(createElement(HaloEditorView, { editor, ...extraProps }));
    });
    return container;
  }

  function click(el: Element | null): void {
    if (!el) throw new Error("expected clickable element");
    act(() => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("renders SC-08 S1 with exactly 10 persistent controls, 1 primary export button, and 4 fixed segment cards", () => {
    const editor = new HaloEditor({
      projectName: "점프대 시험 1",
      planet: "earth",
      attempts: makeSampleAttempts(),
      verdict: FEASIBLE_VERDICT,
    });
    const dom = renderEditor(editor, { showExportButton: true });

    const controls = [...dom.querySelectorAll("[data-ctl]")].map((el) =>
      el.getAttribute("data-ctl"),
    );
    // SC-08 5.1절 S1 persistent controls (10 items):
    // 내보내기, 미리보기 재생, 길이, 카메라, 자막, 더 보기, 질문, 시도, 판정 공개, 엔드카드
    expect(controls).toHaveLength(10);
    expect(new Set(controls)).toEqual(
      new Set([
        "내보내기",
        "미리보기 재생",
        "길이",
        "카메라",
        "자막",
        "더 보기",
        "질문",
        "시도",
        "판정 공개",
        "엔드카드",
      ]),
    );

    // Exactly 1 primary button when standalone; 0 when embedded inside StudioShell
    expect(dom.querySelectorAll('[data-primary="1"]')).toHaveLength(1);
    expect(dom.querySelector('[data-v4-valid="1"]')?.textContent).toContain(
      HALO_HONESTY_COPY.trajectoryHashMatch,
    );

    // Embedded mode renders 0 primary buttons so SC-01 top bar keeps sole primary ownership
    renderEditor(editor, { showExportButton: false });
    expect(dom.querySelectorAll('[data-primary="1"]')).toHaveLength(0);
  });

  it("navigates segments via clicks & arrow keys, enforces single-open accordion, and locks verdict captions without disable switches", () => {
    const editor = new HaloEditor({
      attempts: makeSampleAttempts(),
      verdict: FEASIBLE_VERDICT,
    });
    const dom = renderEditor(editor);

    // Switch to `시도` via keyboard ArrowRight from `질문` (SC-08 S18)
    const questionTab = dom.querySelector('[data-segment-id="question"]') as HTMLButtonElement;
    act(() => {
      questionTab.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(editor.getState().selectedSegmentId).toBe("attempt");

    // `시도` accordion appears progressively only on `attempt` segment
    const attemptsAccordionBtn = dom.querySelector('[data-ctl="시도 선택"]');
    expect(attemptsAccordionBtn).not.toBeNull();
    click(attemptsAccordionBtn);
    expect(dom.querySelector('[data-accordion-panel="attempts"]')).not.toBeNull();
    expect(dom.textContent).toContain(HALO_HONESTY_COPY.recordedTrajectoryReadonly);

    // Opening `자막` accordion closes `시도` accordion (SC-08 0절 4항: max 1 open)
    click(dom.querySelector('[data-ctl="자막"]'));
    expect(dom.querySelector('[data-accordion-panel="captions"]')).not.toBeNull();
    expect(dom.querySelector('[data-accordion-panel="attempts"]')).toBeNull();

    // Esc closes open accordion
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(dom.querySelector('[data-accordion-panel="captions"]')).toBeNull();

    // Switch to `판정 공개` and open `자막` accordion: every line is locked with zero toggle checkboxes
    click(dom.querySelector('[data-segment-id="verdict_reveal"]'));
    click(dom.querySelector('[data-ctl="자막"]'));
    const captionsPanel = dom.querySelector('[data-accordion-panel="captions"]')!;
    expect(captionsPanel.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(captionsPanel.querySelectorAll('[data-caption-lock-notice="1"]').length).toBeGreaterThan(0);
    expect(captionsPanel.textContent).toContain(HALO_HONESTY_COPY.captionLockedReason);
    expect(captionsPanel.textContent).toContain("15.2% [12.3, 18.6] n = 500");
  });

  it("renders SC-08 S15 empty state with zero fabricated numbers and invokes onGoToRunMode", () => {
    const onGoToRunMode = vi.fn();
    const editor = new HaloEditor({ attempts: [], verdict: { kind: "none" } });
    const dom = renderEditor(editor, { onGoToRunMode });

    expect(dom.querySelector('[data-halo-editor="empty"]')).not.toBeNull();
    expect(dom.textContent).toContain(HALO_HONESTY_COPY.emptyHeading);
    expect(dom.textContent).not.toContain("%");

    click(dom.querySelector("button"));
    expect(onGoToRunMode).toHaveBeenCalledTimes(1);
  });

  it("uses only design-system CSS tokens in halo-editor.css (zero raw hex/rgb colours)", () => {
    const css = readFileSync(
      join(STUDIO_DIR, "src/halo/editor/halo-editor.css"),
      "utf-8",
    );
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).toContain("--kin-color-bg-panel");
    expect(css).toContain("--kin-color-focus-ring");
    expect(css).toContain("prefers-reduced-motion");
  });

  it("validates duration input bounds and displays SC-08 S2 error feedback", () => {
    const editor = new HaloEditor({
      attempts: makeSampleAttempts(),
      verdict: FEASIBLE_VERDICT,
    });
    const dom = renderEditor(editor);

    const input = dom.querySelector('[data-ctl="길이"]') as HTMLInputElement;
    expect(input.min).toBe(String(SEGMENT_DURATION_BOUNDS_S.question.minS));
    expect(input.max).toBe(String(SEGMENT_DURATION_BOUNDS_S.question.maxS));

    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    act(() => {
      nativeSetter?.call(input, "-1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(dom.querySelector(".kin-halo-field__error")?.textContent).toContain("길이");
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });
});
