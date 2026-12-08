import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  blocksFromGoalDefinition,
  buildGoalTimelineTrack,
  createConditionBlock,
  FORBIDDEN_GOAL_EVAL_VERDICT_TERMS,
  GOAL_SINGLE_RUN_HONESTY_LABEL,
  GOAL_VERDICT_INVALIDATION_LABEL,
  GoalEditorPanel,
  GoalTimelineTrack,
  serializeGoalDefinition,
  validateGoalConditions,
  type GoalConditionBlock,
  type GoalDefinition,
  type GoalEvalResult,
  type VerdictStatusContext,
} from "../src/goals/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");

function makeSampleSuccessEvalResult(): GoalEvalResult {
  return {
    run_id: "run-jump-ok",
    badge: "sim",
    status: "met",
    tick: 750,
    time_s: 1.5,
    sample_interval_s: 0.008,
    conditions: [
      {
        id: "over-the-line",
        kind: "reach",
        status: "met",
        tick: 336,
        time_s: 0.672,
        measured: { x_m: 1.008, y_m: 0, z_m: 0.73 },
        reason: "목표 영역에 도달했다",
      },
      {
        id: "one-turn",
        kind: "rotation",
        status: "met",
        tick: 388,
        time_s: 0.776,
        measured: { rotation_deg: 342.4 },
        reason: "몸 y축으로 목표 각도만큼 돌았다",
      },
      {
        id: "lands-upright",
        kind: "landing",
        status: "met",
        tick: 408,
        time_s: 0.816,
        measured: { tilt_deg: 0.0, speed_m_s: 4.274, vertical_speed_m_s: 4.002 },
        reason: "첫 착지의 기울기와 속도가 한도 안이다",
      },
      {
        id: "within-1s",
        kind: "time_limit",
        status: "met",
        tick: 408,
        time_s: 0.816,
        measured: { limit_s: 1.0, last_met_s: 0.816 },
        reason: "한도 안에 모든 목표를 충족했다",
      },
      {
        id: "mount-holds",
        kind: "no_break",
        status: "met",
        tick: 750,
        time_s: 1.5,
        measured: {},
        reason: "파단 없이 실행이 끝났다",
      },
    ],
    labels: [
      GOAL_SINGLE_RUN_HONESTY_LABEL,
      "근사: 조건은 프레임 간격(sample_interval_s)마다 표본화한 자세로 평가한다. 프레임 사이에 잠깐 일어난 일은 보지 못한다",
      "도달·착지 속도는 인스턴스가 속한 몸의 기준점(가장 작은 id 인스턴스의 원점) 위치로 본다",
      "근사: 착지 속도는 착지 시점까지의 프레임 위치(공중 구간의 마지막 세 프레임, 둘뿐이면 두 프레임)의 차분으로 추정한다",
    ],
  };
}

function makeSampleFailureEvalResult(): GoalEvalResult {
  return {
    run_id: "run-jump-fail",
    badge: "sim",
    status: "failed",
    tick: 200,
    time_s: 0.4,
    sample_interval_s: 0.008,
    conditions: [
      {
        id: "one-turn",
        kind: "rotation",
        status: "failed",
        tick: 750,
        time_s: 1.5,
        measured: { rotation_deg: 270.0 },
        reason: "몸 y축 회전이 목표 각도에 못 미쳤다",
      },
      {
        id: "lands-upright",
        kind: "landing",
        status: "undetermined",
        tick: null,
        time_s: null,
        measured: {},
        reason: "궤적에 접촉 이벤트가 하나도 없어 착지를 가릴 수 없다",
      },
      {
        id: "mount-holds",
        kind: "no_break",
        status: "failed",
        tick: 200,
        time_s: 0.4,
        measured: { load_n: 2.0, threshold_n: 1.0 },
        reason: "결합 mount이 파단됐다",
      },
    ],
    labels: [GOAL_SINGLE_RUN_HONESTY_LABEL],
  };
}

function setNativeInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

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

describe("J-02b goal contract validation and J-02a wire serialization", () => {
  it("validates all five condition kinds and rejects invalid box ordering, non-positive limits, duplicate IDs, and orphan time_limit", () => {
    const validGoal: GoalDefinition = {
      conditions: [
        {
          kind: "reach",
          id: "over-the-line",
          instance: "car",
          region: { min: { x: 1.0, y: -0.5, z: 0.0 }, max: { x: 1.5, y: 0.5, z: 1.0 } },
        },
        { kind: "rotation", id: "one-turn", instance: "car", axis: "y", angle_deg: 340 },
        {
          kind: "landing",
          id: "lands-upright",
          instance: "car",
          max_tilt_deg: 10,
          max_speed_m_s: 5,
          touch: ["wheel-1"],
        },
        { kind: "time_limit", id: "within-1s", seconds: 1.0 },
        { kind: "no_break", id: "mount-holds", joints: ["mount"] },
      ],
    };
    expect(validateGoalConditions(validGoal.conditions).valid).toBe(true);

    // Serialization strips UI-only provenance fields so Pydantic `extra="forbid"` accepts it
    const blocks = blocksFromGoalDefinition(validGoal, "declared");
    const serialized = serializeGoalDefinition(blocks);
    expect(serialized).toEqual(validGoal);
    expect("provenance" in (serialized.conditions[0] as unknown as Record<string, unknown>)).toBe(
      false,
    );

    // Empty conditions rejected
    expect(validateGoalConditions([]).valid).toBe(false);

    // Orphan time_limit without reach/rotation/landing rejected
    const orphanTime = validateGoalConditions([
      { kind: "time_limit", id: "t1", seconds: 2 },
      { kind: "no_break", id: "nb1", joints: [] },
    ]);
    expect(orphanTime.valid).toBe(false);
    expect(orphanTime.issues.some((i) => i.field === "time_limit")).toBe(true);

    // Reversed box bounds, duplicate IDs, non-positive angle, negative landing speed
    const broken = validateGoalConditions([
      {
        kind: "reach",
        id: "dup-id",
        instance: "car",
        region: { min: { x: 2.0, y: 0, z: 0 }, max: { x: 1.0, y: 0, z: 0 } },
      },
      { kind: "rotation", id: "dup-id", instance: "car", axis: "y", angle_deg: 0 },
      {
        kind: "landing",
        id: "bad-land",
        instance: "car",
        max_tilt_deg: -5,
        max_speed_m_s: -1,
        touch: ["BAD ID"],
      },
    ]);
    expect(broken.valid).toBe(false);
    expect(broken.issues.some((i) => i.field === "region.x")).toBe(true);
    expect(broken.issues.some((i) => i.field === "id")).toBe(true);
    expect(broken.issues.some((i) => i.field === "angle_deg")).toBe(true);
    expect(broken.issues.some((i) => i.field === "max_tilt_deg")).toBe(true);
    expect(broken.issues.some((i) => i.field === "max_speed_m_s")).toBe(true);
    expect(broken.issues.some((i) => i.field === "touch")).toBe(true);
  });

  it("derives timeline track positions without fabricating times for undetermined conditions", () => {
    const okTrack = buildGoalTimelineTrack(makeSampleSuccessEvalResult(), 1.5);
    expect(okTrack.overallStatus).toBe("met");
    expect(okTrack.badge).toBe("sim");
    expect(okTrack.honestyLabel).toBe(GOAL_SINGLE_RUN_HONESTY_LABEL);
    expect(okTrack.markers).toHaveLength(5);
    expect(okTrack.markers[0]?.normalizedPosition).toBeCloseTo(0.672 / 1.5, 5);

    const failTrack = buildGoalTimelineTrack(makeSampleFailureEvalResult(), 1.5);
    expect(failTrack.overallStatus).toBe("failed");
    const und = failTrack.markers.find((m) => m.conditionId === "lands-upright");
    expect(und?.normalizedPosition).toBeNull();
    const earliest = failTrack.markers.find((m) => m.conditionId === "mount-holds");
    expect(earliest?.isEarliestFailure).toBe(true);
  });
});

describe("J-02b GoalEditorPanel interactive editing, units, V5 badges, and verdict invalidation", () => {
  function Harness({
    initialBlocks,
    verdictStatus,
    onInvalidateVerdict,
    onSerialized,
    evalResult,
    onInspectBadge,
  }: {
    readonly initialBlocks: readonly GoalConditionBlock[];
    readonly verdictStatus?: VerdictStatusContext;
    readonly onInvalidateVerdict?: (reason: "goal_changed") => void;
    readonly onSerialized?: (goal: GoalDefinition) => void;
    readonly evalResult?: GoalEvalResult | null;
    readonly onInspectBadge?: (
      conditionId: string,
      fieldLabel: string,
      badgeKind: "declared" | "default" | "sim",
    ) => void;
  }) {
    const [blocks, setBlocks] = useState<readonly GoalConditionBlock[]>(initialBlocks);
    return (
      <GoalEditorPanel
        blocks={blocks}
        availableInstances={["car", "wheel-1", "thruster-1"]}
        availableJoints={["mount", "axle"]}
        verdictStatus={verdictStatus}
        onInvalidateVerdict={onInvalidateVerdict}
        evalResult={evalResult}
        onInspectBadge={onInspectBadge}
        onChange={(next, serialized) => {
          setBlocks(next);
          onSerialized?.(serialized);
        }}
      />
    );
  }

  it("adds all five condition types, enforces time_limit prerequisite, edits per-condition numeric fields with units, and transitions V5 badge from default to declared", () => {
    let latestGoal: GoalDefinition | null = null;
    const onInspectBadge = vi.fn();

    act(() => {
      root.render(
        <Harness
          initialBlocks={[]}
          onSerialized={(g) => {
            latestGoal = g;
          }}
          onInspectBadge={onInspectBadge}
        />,
      );
    });

    // Empty state: time_limit add button is disabled until an achievement condition exists
    const timeLimitBtn = container.querySelector<HTMLButtonElement>('[data-goal-add="time_limit"]');
    expect(timeLimitBtn?.disabled).toBe(true);

    // Add reach, rotation, landing, then time_limit (now enabled), then no_break
    for (const kind of ["reach", "rotation", "landing", "time_limit", "no_break"] as const) {
      const btn = container.querySelector<HTMLButtonElement>(`[data-goal-add="${kind}"]`);
      expect(btn?.disabled).toBe(false);
      act(() => {
        btn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    }

    expect(container.querySelectorAll("[data-goal-block]").length).toBe(5);

    // Newly created blocks start with V5 `default` provenance badge ("기본값")
    const rotationCard = container.querySelector('[data-goal-kind="rotation"]')!;
    expect(rotationCard.getAttribute("data-goal-provenance")).toBe("default");
    expect(rotationCard.querySelector(".kin-value-badge")?.textContent).toContain("기본값");

    // Verify explicit units on every condition type
    expect(
      container.querySelector('[data-goal-kind="reach"] [data-goal-field="region-max-x"]')?.getAttribute("data-goal-unit"),
    ).toBe("m");
    expect(
      container.querySelector('[data-goal-kind="rotation"] [data-goal-field="angle_deg"]')?.getAttribute("data-goal-unit"),
    ).toBe("°");
    expect(
      container.querySelector('[data-goal-kind="landing"] [data-goal-field="max_tilt_deg"]')?.getAttribute("data-goal-unit"),
    ).toBe("°");
    expect(
      container.querySelector('[data-goal-kind="landing"] [data-goal-field="max_speed_m_s"]')?.getAttribute("data-goal-unit"),
    ).toBe("m/s");
    expect(
      container.querySelector('[data-goal-kind="time_limit"] [data-goal-field="seconds"]')?.getAttribute("data-goal-unit"),
    ).toBe("s");

    // Edit rotation angle -> promotes block provenance to V5 `declared` ("사용자 선언")
    const angleInput = rotationCard.querySelector<HTMLInputElement>('[data-goal-field="angle_deg"]')!;
    act(() => {
      setNativeInputValue(angleInput, "340");
    });

    const updatedRotationCard = container.querySelector('[data-goal-kind="rotation"]')!;
    expect(updatedRotationCard.getAttribute("data-goal-provenance")).toBe("declared");
    expect(updatedRotationCard.querySelector(".kin-value-badge")?.textContent).toContain("사용자 선언");

    // Edit landing max_tilt_deg & max_speed_m_s and toggle touch instance chip
    const landingCard = container.querySelector('[data-goal-kind="landing"]')!;
    act(() => {
      setNativeInputValue(
        landingCard.querySelector<HTMLInputElement>('[data-goal-field="max_tilt_deg"]')!,
        "12",
      );
      setNativeInputValue(
        landingCard.querySelector<HTMLInputElement>('[data-goal-field="max_speed_m_s"]')!,
        "4.5",
      );
      landingCard
        .querySelector<HTMLButtonElement>('[data-touch-option="wheel-1"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Toggle joint chip on no_break
    const noBreakCard = container.querySelector('[data-goal-kind="no_break"]')!;
    act(() => {
      noBreakCard
        .querySelector<HTMLButtonElement>('[data-joint-option="mount"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Click ValueBadge to inspect provenance
    const badgeBtn = updatedRotationCard.querySelector<HTMLButtonElement>(".kin-value-badge");
    act(() => {
      badgeBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onInspectBadge).toHaveBeenCalled();

    // Serialized goal matches J-02a schema cleanly
    expect(latestGoal).not.toBeNull();
    const rot = latestGoal!.conditions.find((c) => c.kind === "rotation");
    expect(rot?.kind === "rotation" && rot.angle_deg).toBe(340);
    const land = latestGoal!.conditions.find((c) => c.kind === "landing");
    expect(land?.kind === "landing" && land.max_tilt_deg).toBe(12);
    expect(land?.kind === "landing" && land.max_speed_m_s).toBe(4.5);
    expect(land?.kind === "landing" && land.touch).toEqual(["wheel-1"]);
    const nb = latestGoal!.conditions.find((c) => c.kind === "no_break");
    expect(nb?.kind === "no_break" && nb.joints).toEqual(["mount"]);
    expect(validateGoalConditions(latestGoal!.conditions).valid).toBe(true);
  });

  it("shows non-dismissible verdict invalidation notice and fires onInvalidateVerdict when editing a goal with an existing valid verdict", () => {
    const onInvalidateVerdict = vi.fn();
    const initial = [createConditionBlock("rotation", { defaultInstance: "car", provenance: "declared" })];

    act(() => {
      root.render(
        <Harness
          initialBlocks={initial}
          verdictStatus={{ state: "valid", code: "FEASIBLE_FOUND" }}
          onInvalidateVerdict={onInvalidateVerdict}
        />,
      );
    });

    // Before edit, invalidation banner is not shown
    expect(container.querySelector('[data-goal-verdict-invalidated="1"]')).toBeNull();

    // Edit angle -> invalidates verdict
    const angleInput = container.querySelector<HTMLInputElement>('[data-goal-field="angle_deg"]')!;
    act(() => {
      setNativeInputValue(angleInput, "180");
    });

    expect(onInvalidateVerdict).toHaveBeenCalledWith("goal_changed");
    const banner = container.querySelector('[data-goal-verdict-invalidated="1"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("data-dismissible")).toBe("false");
    expect(banner?.textContent).toContain(GOAL_VERDICT_INVALIDATION_LABEL);
    expect(banner?.textContent).toContain("무효: 다시 판정해야 합니다");
    expect(banner?.textContent).toContain("FEASIBLE_FOUND");
  });

  it("supports removing a condition block and flags inline errors when invalid limits are entered", () => {
    const initial = [
      createConditionBlock("reach", { defaultInstance: "car", provenance: "declared" }),
      createConditionBlock("time_limit", { provenance: "declared" }),
    ];

    act(() => {
      root.render(<Harness initialBlocks={initial} />);
    });

    // Enter reversed min.x > max.x -> inline validation error shown
    const minX = container.querySelector<HTMLInputElement>('[data-goal-field="region-min-x"]')!;
    act(() => {
      setNativeInputValue(minX, "5");
    });
    expect(container.querySelector('[data-goal-editor="1"]')?.getAttribute("data-goal-valid")).toBe(
      "false",
    );
    expect(container.querySelector("[data-block-errors]")?.textContent).toContain("최소값");

    // Removing reach leaves orphan time_limit -> goal-level validation alert
    const removeReach = container.querySelector<HTMLButtonElement>('[data-goal-ctl="remove-reach-1"]')!;
    act(() => {
      removeReach.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelectorAll("[data-goal-block]").length).toBe(1);
    expect(container.querySelector('[data-goal-validation-summary="1"]')?.textContent).toContain(
      "시간 한도 조건은",
    );
  });
});

describe("J-02b GoalTimelineTrack satisfaction display and L1 honesty contract", () => {
  it("renders per-condition timeline markers, L1 honesty banner, sim ValueBadge, seek callback, and zero forbidden verdict terms", () => {
    const onSeekTick = vi.fn();
    const evalResult = makeSampleSuccessEvalResult();

    act(() => {
      root.render(
        <GoalTimelineTrack
          evalResult={evalResult}
          runDurationS={1.5}
          onSeekTick={onSeekTick}
        />,
      );
    });

    const timeline = container.querySelector('[data-goal-timeline="1"]');
    expect(timeline).not.toBeNull();
    expect(timeline?.getAttribute("data-goal-status")).toBe("met");
    expect(timeline?.getAttribute("data-evidence-level")).toBe("L1");

    // Honesty banner is non-dismissible and states single-run evaluation is not a verdict
    const honesty = container.querySelector('[data-goal-timeline-honesty="1"]');
    expect(honesty?.getAttribute("data-dismissible")).toBe("false");
    expect(honesty?.textContent).toContain(GOAL_SINGLE_RUN_HONESTY_LABEL);

    // Sim ValueBadge present
    expect(container.querySelector(".kin-value-badge--sim")?.textContent).toContain("시뮬");

    // All 5 markers rendered on axis; clicking seeks to tick
    const markers = container.querySelectorAll("[data-goal-timeline-marker]");
    expect(markers.length).toBe(5);
    const landingMarker = container.querySelector<HTMLButtonElement>(
      '[data-goal-timeline-marker="lands-upright"]',
    );
    act(() => {
      landingMarker?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onSeekTick).toHaveBeenCalledWith(408, "lands-upright");

    // Zero forbidden L2 verdict terms inside single-run timeline output
    const text = timeline?.textContent ?? "";
    for (const forbidden of FORBIDDEN_GOAL_EVAL_VERDICT_TERMS) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("marks earliest failure and keeps undetermined conditions off the axis without guessing a tick", () => {
    const failEval = makeSampleFailureEvalResult();
    act(() => {
      root.render(<GoalTimelineTrack evalResult={failEval} runDurationS={1.5} />);
    });

    // Only 2 decided conditions appear as markers on the axis (undetermined landing has no axis marker)
    expect(container.querySelectorAll("[data-goal-timeline-marker]").length).toBe(2);
    expect(
      container
        .querySelector('[data-goal-timeline-marker="mount-holds"]')
        ?.getAttribute("data-earliest-failure"),
    ).toBe("true");
    expect(
      container.querySelector('[data-goal-timeline-row="lands-upright"]')?.textContent,
    ).toContain("판단 불가");
    expect(
      container.querySelector('[data-goal-timeline-row="lands-upright"]')?.textContent,
    ).toContain("시점 미정");
  });

  it("uses @kinetra/ui tokens exclusively in goal-editor.css (zero raw hex or rgba literals)", () => {
    const css = readFileSync(join(STUDIO_DIR, "src", "goals", "goal-editor.css"), "utf8");
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
  });
});
