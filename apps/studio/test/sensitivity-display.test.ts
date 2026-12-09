import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Assumption, PlatformTag } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditSensitivityDisplayText,
  buildSensitivityDisplayViewModel,
  buildSensitivityFlipRange,
  classifySensitivityDirection,
  compareSensitivityRows,
  crossesHalfThreshold,
  estimateCrossingValue,
  formatSignedEffectPp,
  SENSITIVITY_DIRECTION_DESCRIPTORS,
  SENSITIVITY_DISPLAY_COPY,
  SENSITIVITY_FLIP_LABEL_KO,
  SENSITIVITY_LIMIT_LABEL_KO,
  SENSITIVITY_METHOD,
  SENSITIVITY_METHOD_LABEL_KO,
  SensitivityDisplay,
  toVerdictSensitivityItems,
  validateSensitivityReport,
  type SensitivityReportPayload,
  type SensitivityRowPayload,
  type SensitivityScenarioPayload,
} from "../src/verdict/sensitivity.ts";
import { computeWilsonCi, type BadgeInspectionTarget } from "../src/verdict/card.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makePlatformTag(): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "AMD EPYC 9654" },
    image_digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    engine: {
      name: "mujoco",
      version: "4.0.0",
      distribution: "wheel",
      artifact_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    runtime: { python: "3.12.7", numpy: "2.1.3" },
    core_build: { commit: "ffb1d91" },
    compute: {
      integrator: "implicitfast",
      timestep_s: 0.002,
      substeps_per_tick: 2,
      solver: { iterations: 50, tolerance: 1e-8 },
    },
    threads: {
      physics: 1,
      solver: 1,
    },
  };
}

function makeScenario(params: {
  quantile: number;
  value: number;
  nSamples: number;
  nMet: number;
  nUndetermined?: number;
  baselineP: number | null;
  seed?: number;
  platform?: PlatformTag;
}): SensitivityScenarioPayload {
  const nUndetermined = params.nUndetermined ?? 0;
  const nFailed = params.nSamples - params.nMet - nUndetermined;
  const determined = params.nMet + nFailed;
  const stats =
    determined > 0
      ? computeWilsonCi(params.nMet, determined)
      : { p: null, low: null, high: null };
  return {
    quantile: params.quantile,
    value: params.value,
    value_source: "original_assumption_distribution_quantile",
    assumptions_hash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    seed: params.seed ?? 42,
    platform: params.platform ?? makePlatformTag(),
    n_samples: params.nSamples,
    n_met: params.nMet,
    n_failed: nFailed,
    n_undetermined: nUndetermined,
    p_success: stats.p,
    ci_low: stats.low,
    ci_high: stats.high,
    crosses_baseline: crossesHalfThreshold(params.baselineP, stats.p),
  };
}

function makeRow(params: {
  rank: number;
  key: string;
  label: string;
  unit: string;
  lowVal: number;
  highVal: number;
  lowMet: number;
  highMet: number;
  nSamples: number;
  baselineP: number | null;
  lowUndet?: number;
  highUndet?: number;
  seed?: number;
  platform?: PlatformTag;
}): SensitivityRowPayload {
  const low = makeScenario({
    quantile: 0.05,
    value: params.lowVal,
    nSamples: params.nSamples,
    nMet: params.lowMet,
    nUndetermined: params.lowUndet,
    baselineP: params.baselineP,
    seed: params.seed,
    platform: params.platform,
  });
  const high = makeScenario({
    quantile: 0.95,
    value: params.highVal,
    nSamples: params.nSamples,
    nMet: params.highMet,
    nUndetermined: params.highUndet,
    baselineP: params.baselineP,
    seed: params.seed,
    platform: params.platform,
  });
  const effect =
    low.p_success !== null && high.p_success !== null
      ? high.p_success - low.p_success
      : null;
  const crosses = [low.crosses_baseline, high.crosses_baseline];
  const flips_verdict = crosses.some((c) => c === true)
    ? true
    : crosses.some((c) => c === null)
      ? null
      : false;
  return {
    rank: params.rank,
    assumption_key: params.key,
    label: params.label,
    unit: params.unit,
    low,
    high,
    effect,
    flips_verdict,
  };
}

function makeSampleAssumptions(): readonly Assumption[] {
  return [
    {
      key: "ground_friction",
      label: "지면 마찰",
      value: {
        value: 0.65,
        unit: "1",
        badge: "cite",
        source: {
          ref: "data/bodies/earth.json",
          locator: "ground_friction",
          license: "CC0-1.0",
        },
      },
      distribution: {
        kind: "uniform",
        low: 0.4,
        high: 0.9,
        badge: "cite",
        source: {
          ref: "data/bodies/earth.json",
          locator: "ground_friction.distribution",
          license: "CC0-1.0",
        },
      },
      confidence: "high",
      editable: false,
    },
    {
      key: "thrust_noise",
      label: "노즐별 추력 잡음",
      value: {
        value: 0.05,
        unit: "1",
        badge: "default",
        source: {
          ref: "기본 추력 편차 가정",
        },
      },
      distribution: {
        kind: "uniform",
        low: 0,
        high: 0.1,
        badge: "default",
        source: {
          ref: "기본 추력 편차 분포",
        },
      },
      confidence: "low",
      editable: true,
      binding: { kind: "part_spec", part: "cold-gas-thruster", spec: "thrust_noise" },
    },
    {
      key: "chassis_mass",
      label: "차체 질량",
      value: {
        value: 1300,
        unit: "kg",
        badge: "declared",
        source: {
          ref: "설계 시연 선언값",
          declared_by: "창업자",
          declared_at: "2026-11-10T09:00:00Z",
        },
      },
      distribution: {
        kind: "normal",
        mean: 1300,
        std: 60,
        clip_low: 1100,
        clip_high: 1500,
        badge: "declared",
        source: {
          ref: "설계 시연 질량 오차",
          declared_by: "창업자",
          declared_at: "2026-11-10T09:00:00Z",
        },
      },
      confidence: "med",
      editable: true,
      binding: { kind: "instance_parameter", instance: "chassis-1", parameter: "mass" },
    },
    {
      key: "wind_gust",
      label: "돌풍 속도",
      value: {
        value: 3,
        unit: "m/s",
        badge: "estimate",
        source: {
          ref: "초기 추정 돌풍 범위",
        },
      },
      distribution: {
        kind: "uniform",
        low: 0,
        high: 6,
        badge: "estimate",
        source: {
          ref: "초기 추정 돌풍 분포",
        },
      },
      confidence: "low",
      editable: true,
    },
    {
      key: "nozzle_thrust",
      label: "노즐당 추력",
      value: {
        value: 8000,
        unit: "N",
        badge: "declared",
        source: {
          ref: "설계 시연 선언값",
          declared_by: "창업자",
          declared_at: "2026-11-10T09:00:00Z",
        },
      },
      distribution: { kind: "fixed" },
      confidence: "low",
      editable: true,
      binding: { kind: "part_spec", part: "cold-gas-thruster", spec: "max_thrust" },
    },
  ];
}

/** Fixture with 3 ranked assumptions where `ground_friction` flips over 0.5 (positive) and `thrust_noise` lowers p (negative). */
function makeFlipReport(): SensitivityReportPayload {
  const platform = makePlatformTag();
  const n = 200;
  const baseMet = 120; // p_success = 0.60 (> 0.5)
  const baseStats = computeWilsonCi(baseMet, n);

  const rowFriction = makeRow({
    rank: 1,
    key: "ground_friction",
    label: "지면 마찰",
    unit: "1",
    lowVal: 0.425,
    highVal: 0.875,
    lowMet: 56, // 28.0% (< 0.5 => flips!)
    highMet: 168, // 84.0% (+56.0%p, positive direction)
    nSamples: n,
    baselineP: baseStats.p,
    platform,
  });

  const rowNoise = makeRow({
    rank: 2,
    key: "thrust_noise",
    label: "노즐별 추력 잡음",
    unit: "1",
    lowVal: 0.005,
    highVal: 0.095,
    lowMet: 152, // 76.0%
    highMet: 108, // 54.0% (-22.0%p, negative direction, does not cross 0.5)
    nSamples: n,
    baselineP: baseStats.p,
    platform,
  });

  const rowMass = makeRow({
    rank: 3,
    key: "chassis_mass",
    label: "차체 질량",
    unit: "kg",
    lowVal: 1201.3,
    highVal: 1398.7,
    lowMet: 120, // 60.0%
    highMet: 120, // 60.0% (0.0%p, neutral direction)
    nSamples: n,
    baselineP: baseStats.p,
    platform,
  });

  return {
    badge: "sim",
    method: SENSITIVITY_METHOD,
    baseline: {
      badge: "sim",
      planet: "earth",
      assumptions_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      seed: 42,
      n_samples: n,
      n_met: baseMet,
      n_failed: n - baseMet,
      n_undetermined: 0,
      p_success: baseStats.p,
      ci_low: baseStats.low,
      ci_high: baseStats.high,
      ci_method: "wilson_95",
      platform,
      sampled: ["ground_friction", "thrust_noise", "chassis_mass"],
      not_applied: ["wind_gust"],
    },
    assumptions: makeSampleAssumptions(),
    rows: [rowFriction, rowNoise, rowMass],
    not_applied: ["wind_gust"],
    fixed: ["nozzle_thrust"],
    dominant_flip_assumption: "ground_friction",
    labels: [
      SENSITIVITY_METHOD_LABEL_KO,
      SENSITIVITY_FLIP_LABEL_KO,
      SENSITIVITY_LIMIT_LABEL_KO,
      "미적용: 가정 'wind_gust'는 모델이 소비하지 않아 민감도를 측정하지 않았다",
    ],
  };
}

/** Fixture matching SC-04 S3 where p_success stays below 0.5 (no flip, 15.2% -> 0.8%). */
function makeNoFlipReport(): SensitivityReportPayload {
  const platform = makePlatformTag();
  const n = 500;
  const baseMet = 76; // 15.2%
  const baseStats = computeWilsonCi(baseMet, n);

  const rowNoise = makeRow({
    rank: 1,
    key: "thrust_noise",
    label: "노즐별 추력 잡음",
    unit: "1",
    lowVal: 0.005,
    highVal: 0.095,
    lowMet: 76, // 15.2%
    highMet: 4, // 0.8%
    nSamples: n,
    baselineP: baseStats.p,
    platform,
  });

  const rowMass = makeRow({
    rank: 2,
    key: "chassis_mass",
    label: "차체 질량",
    unit: "kg",
    lowVal: 1200,
    highVal: 1400,
    lowMet: 84, // 16.8%
    highMet: 57, // 11.4%
    nSamples: n,
    baselineP: baseStats.p,
    platform,
  });

  return {
    badge: "sim",
    method: SENSITIVITY_METHOD,
    baseline: {
      badge: "sim",
      planet: "earth",
      assumptions_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      seed: 42,
      n_samples: n,
      n_met: baseMet,
      n_failed: n - baseMet,
      n_undetermined: 0,
      p_success: baseStats.p,
      ci_low: baseStats.low,
      ci_high: baseStats.high,
      ci_method: "wilson_95",
      platform,
      sampled: ["thrust_noise", "chassis_mass"],
      not_applied: [],
    },
    assumptions: makeSampleAssumptions().filter(
      (a) => a.key === "thrust_noise" || a.key === "chassis_mass" || a.key === "nozzle_thrust",
    ),
    rows: [rowNoise, rowMass],
    not_applied: [],
    fixed: ["nozzle_thrust"],
    dominant_flip_assumption: null,
    labels: [
      SENSITIVITY_METHOD_LABEL_KO,
      SENSITIVITY_FLIP_LABEL_KO,
      SENSITIVITY_LIMIT_LABEL_KO,
    ],
  };
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("J-04c sensitivity pure logic & view model", () => {
  it("enforces strict 0.5 crossing and classifies positive, negative, neutral, undetermined directions", () => {
    expect(crossesHalfThreshold(0.6, 0.4)).toBe(true);
    expect(crossesHalfThreshold(0.4, 0.6)).toBe(true);
    expect(crossesHalfThreshold(0.5, 0.8)).toBe(false);
    expect(crossesHalfThreshold(0.8, 0.5)).toBe(false);
    expect(crossesHalfThreshold(0.152, 0.008)).toBe(false);
    expect(crossesHalfThreshold(null, 0.8)).toBeNull();

    expect(classifySensitivityDirection(0.42)).toBe("positive");
    expect(classifySensitivityDirection(-0.144)).toBe("negative");
    expect(classifySensitivityDirection(0)).toBe("neutral");
    expect(classifySensitivityDirection(null)).toBe("undetermined");

    expect(formatSignedEffectPp(0.56)).toBe("+56.0%p");
    expect(formatSignedEffectPp(-0.144)).toBe("-14.4%p");
    expect(formatSignedEffectPp(0)).toBe("0.0%p");
    expect(formatSignedEffectPp(null)).toBe("미결정");
  });

  it("validates clean J-03 reports and flags invariant violations", () => {
    const valid = makeFlipReport();
    expect(validateSensitivityReport(valid)).toEqual([]);

    const tampered: SensitivityReportPayload = {
      ...valid,
      not_applied: ["ground_friction"],
    };
    const errs = validateSensitivityReport(tampered);
    expect(errs.some((e) => e.includes("not_applied"))).toBe(true);
  });

  it("ranks rows by descending |effect|, puts undetermined last, and tie-breaks by assumption_key", () => {
    const report = makeFlipReport();
    const reversed: SensitivityReportPayload = {
      ...report,
      rows: [report.rows[2]!, report.rows[1]!, report.rows[0]!],
    };
    const vm = buildSensitivityDisplayViewModel(reversed);
    expect(vm.rows.map((r) => r.assumptionKey)).toEqual([
      "ground_friction",
      "thrust_noise",
      "chassis_mass",
    ]);
    expect(vm.rows.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(vm.rows[0]!.magnitudeBarPercent).toBe(100);
    expect(vm.rows[1]!.magnitudeBarPercent).toBeCloseTo((0.22 / 0.56) * 100, 1);
    expect(vm.rows[2]!.magnitudeBarPercent).toBe(0);

    // Undetermined row sorts last even when listed first
    const undetRow = makeRow({
      rank: 1,
      key: "aaa_undet",
      label: "미결정 가정",
      unit: "1",
      lowVal: 0,
      highVal: 1,
      lowMet: 0,
      highMet: 0,
      lowUndet: 200,
      highUndet: 200,
      nSamples: 200,
      baselineP: 0.6,
    });
    const sorted = [undetRow, report.rows[2]!].sort(compareSensitivityRows);
    expect(sorted.map((r) => r.assumption_key)).toEqual(["chassis_mass", "aaa_undet"]);
  });

  it("computes flip ranges and linear crossing estimates honestly", () => {
    const report = makeFlipReport();
    const frictionRow = report.rows[0]!;
    const flip = buildSensitivityFlipRange(frictionRow, report.baseline.p_success);
    expect(flip.flipsVerdict).toBe(true);
    expect(flip.flippedSide).toBe("low");
    expect(flip.flipBadgeTextKo).toBe(SENSITIVITY_DISPLAY_COPY.flipsBadgeText);
    const est = estimateCrossingValue(0.425, 0.28, 0.875, 0.84);
    expect(est).not.toBeNull();
    expect(flip.estimatedCrossingValue).toBeCloseTo(est!, 4);
    expect(flip.flipRangeTextKo).toContain("선형 추정 경계");

    const noiseRow = report.rows[1]!;
    const noFlip = buildSensitivityFlipRange(noiseRow, report.baseline.p_success);
    expect(noFlip.flipsVerdict).toBe(false);
    expect(noFlip.flippedSide).toBe("none");
    expect(noFlip.estimatedCrossingValue).toBeNull();
    expect(noFlip.flipBadgeTextKo).toBe(SENSITIVITY_DISPLAY_COPY.noFlipBadgeText);
    expect(noFlip.flipRangeTextKo).toContain("50.0% 경계를 넘지 않음");
  });

  it("enforces SC-04 revision-2 single-assumption copy (no '1위'/'가장 크게') and no-flip copy", () => {
    const noFlip = makeNoFlipReport();
    const vmTwo = buildSensitivityDisplayViewModel(noFlip);
    expect(vmTwo.canClaimRank).toBe(true);
    expect(vmTwo.anyFlipsVerdict).toBe(false);
    expect(vmTwo.headerLabelKo).toBe("민감도 1위 · 확률을 가장 크게 바꾼 가정");
    expect(vmTwo.axisMaxPercent).toBe(25);

    const singleReport: SensitivityReportPayload = {
      ...noFlip,
      baseline: { ...noFlip.baseline, sampled: ["thrust_noise"] },
      rows: [noFlip.rows[0]!],
    };
    const vmOne = buildSensitivityDisplayViewModel(singleReport);
    expect(vmOne.canClaimRank).toBe(false);
    expect(vmOne.headerLabelKo).toBe("민감도 · 이 가정을 바꾸면 확률이 달라집니다 (비교한 가정 1개)");
    expect(vmOne.headerLabelKo).not.toContain("1위");
    expect(vmOne.headerLabelKo).not.toContain("가장 크게");
    expect(vmOne.summarySentenceKo).toContain("비교한 가정 1개");
  });

  it("emits explicit '민감도 미산출 · 이유' for non-FEASIBLE_FOUND verdicts", () => {
    for (const status of [
      "INFEASIBLE_NECESSARY_CONDITION",
      "NOT_FOUND_IN_BUDGET",
      "OUT_OF_MODEL",
    ] as const) {
      const vm = buildSensitivityDisplayViewModel(makeFlipReport(), { status });
      expect(vm.isComputed).toBe(false);
      expect(vm.rows).toEqual([]);
      expect(vm.notComputedReasonText).toContain("민감도 미산출 · ");
    }
  });

  it("converts J-03 report into J-04a VerdictSensitivityItem[] for VerdictCard interoperability", () => {
    const items = toVerdictSensitivityItems(makeNoFlipReport());
    expect(items).toHaveLength(2);
    expect(items[0]!.key).toBe("thrust_noise");
    expect(items[0]!.badge).toBe("sim");
    expect(items[0]!.pSuccess).toBeCloseTo(4 / 500, 4);
    expect(items[0]!.flipsVerdict).toBe(false);
  });
});

describe("J-04c SensitivityDisplay React component (SC-04 S1 / S3)", () => {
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

  it("renders per-assumption sensitivity bars, 95% Wilson CIs, direction indicators, flip range, V5 badges, and unranked disclosures", () => {
    const report = makeFlipReport();
    const inspected: BadgeInspectionTarget[] = [];
    const onSelectAssumption = vi.fn<(key: string) => void>();

    act(() => {
      root.render(
        createElement(SensitivityDisplay, {
          report,
          status: "FEASIBLE_FOUND",
          defaultExpanded: true,
          onInspectBadge: (target) => inspected.push(target),
          onSelectAssumption,
        }),
      );
    });

    // Header reflects dominant flip & >= 2 compared assumptions
    const headerBtn = container.querySelector('[data-ctl="민감도 1위"]');
    expect(headerBtn).not.toBeNull();
    expect(headerBtn?.textContent).toContain("민감도 1위 · 판정을 뒤집는 가정");
    expect(headerBtn?.textContent).toContain("지면 마찰");

    // 3 ranked rows with sensitivity impact bars + q05/q95 Wilson CI bars
    const rows = container.querySelectorAll("[data-sens-row]");
    expect(rows.length).toBe(3);
    expect(rows[0]?.getAttribute("data-sens-row")).toBe("ground_friction");
    expect(rows[0]?.getAttribute("data-sens-direction")).toBe("positive");
    expect(rows[0]?.getAttribute("data-sens-flips")).toBe("1");
    expect(rows[1]?.getAttribute("data-sens-row")).toBe("thrust_noise");
    expect(rows[1]?.getAttribute("data-sens-direction")).toBe("negative");
    expect(rows[1]?.getAttribute("data-sens-flips")).toBe("0");
    expect(rows[2]?.getAttribute("data-sens-row")).toBe("chassis_mass");
    expect(rows[2]?.getAttribute("data-sens-direction")).toBe("neutral");

    // Direction glyphs + text (never colour-only)
    expect(rows[0]?.querySelector('[data-sens-direction-indicator="positive"]')?.textContent).toContain(
      SENSITIVITY_DIRECTION_DESCRIPTORS.positive.glyph,
    );
    expect(rows[1]?.querySelector('[data-sens-direction-indicator="negative"]')?.textContent).toContain(
      SENSITIVITY_DIRECTION_DESCRIPTORS.negative.glyph,
    );
    expect(rows[2]?.querySelector('[data-sens-direction-indicator="neutral"]')?.textContent).toContain(
      SENSITIVITY_DIRECTION_DESCRIPTORS.neutral.glyph,
    );

    // Every row has impact bar + 2 Wilson CI bars (low & high) + 50% threshold marker
    expect(container.querySelectorAll("[data-sens-impact-bar]").length).toBe(3);
    expect(container.querySelectorAll('[data-sens-ci-bar="low"]').length).toBe(3);
    expect(container.querySelectorAll('[data-sens-ci-bar="high"]').length).toBe(3);
    expect(container.querySelectorAll('[data-threshold-marker="1"]').length).toBe(6);

    // Flip range text disclosed for dominant flip row
    expect(
      container.querySelector('[data-sens-flip-range="ground_friction"]')?.textContent,
    ).toContain("뒤집는 범위:");

    // V5 badges: baseline sim + assumption cite/default/declared + scenario pin estimate + sim badges
    const allBadges = container.querySelectorAll<HTMLButtonElement>(".kin-value-badge");
    expect(allBadges.length).toBeGreaterThanOrEqual(10);
    // Every badge is enabled/focusable (V1: evidence inspection never disabled)
    for (const badge of allBadges) {
      expect(badge.disabled).toBe(false);
    }

    // Inspecting assumption cite badge & scenario sim badge passes provenance targets
    click(container.querySelector('[data-ctl="가정 값 배지: 지면 마찰"]'));
    click(container.querySelector('[data-ctl="시뮬 배지: 지면 마찰 low"]'));
    click(container.querySelector('[data-ctl="분위수 배지: 지면 마찰 low"]'));
    expect(inspected).toHaveLength(3);
    expect(inspected[0]?.badge).toBe("cite");
    expect(inspected[0]?.source?.ref).toBe("data/bodies/earth.json");
    expect(inspected[1]?.badge).toBe("sim");
    expect(inspected[2]?.badge).toBe("estimate");

    // Selecting assumption label jumps to assumption
    click(container.querySelector('[data-ctl="가정 이동: 지면 마찰"]'));
    expect(onSelectAssumption).toHaveBeenCalledWith("ground_friction");

    // Separate not_applied and fixed disclosures
    expect(container.querySelector('[data-sens-not-applied="1"]')?.textContent).toContain("돌풍 속도");
    expect(container.querySelector('[data-sens-fixed="1"]')?.textContent).toContain("노즐당 추력");

    // Method & limits accordion opens on click
    click(container.querySelector('[data-ctl="민감도 계산 방법"]'));
    const methodList = container.querySelector('[data-sens-method-labels="1"]');
    expect(methodList).not.toBeNull();
    expect(methodList?.textContent).toContain(SENSITIVITY_METHOD_LABEL_KO);
    expect(methodList?.textContent).toContain(SENSITIVITY_LIMIT_LABEL_KO);

    // Zero primary buttons anywhere (SC-04 0절 rule 3)
    expect(container.querySelectorAll("[data-primary], .kin-btn--primary").length).toBe(0);

    // Honesty text audit
    expect(
      auditSensitivityDisplayText(container.textContent ?? "", {
        status: "FEASIBLE_FOUND",
        comparedCount: 3,
        anyFlipsVerdict: true,
      }),
    ).toEqual([]);
  });

  it("opens accessible sensitivity impact tooltips on click/focus and closes on Escape", () => {
    const report = makeFlipReport();

    act(() => {
      root.render(
        createElement(SensitivityDisplay, {
          report,
          status: "FEASIBLE_FOUND",
          defaultExpanded: true,
        }),
      );
    });

    expect(container.querySelector('[role="tooltip"]')).toBeNull();

    const trigger = container.querySelector<HTMLButtonElement>('[data-ctl="민감도 설명: 지면 마찰"]');
    expect(trigger).not.toBeNull();
    click(trigger);

    const tooltip = container.querySelector('[data-sens-tooltip="ground_friction"]');
    expect(tooltip).not.toBeNull();
    expect(tooltip?.getAttribute("role")).toBe("tooltip");
    expect(trigger?.getAttribute("aria-describedby")).toBe(tooltip?.id);
    expect(tooltip?.textContent).toContain("지면 마찰 민감도 영향");
    expect(tooltip?.textContent).toContain("+56.0%p");
    expect(tooltip?.textContent).toContain("뒤집는 범위:");
    expect(tooltip?.textContent).toContain(SENSITIVITY_LIMIT_LABEL_KO);

    // Escape closes tooltip
    act(() => {
      trigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("collapses to SC-04 S1 single summary row and toggles open to S3 on click", () => {
    const report = makeNoFlipReport();

    act(() => {
      root.render(
        createElement(SensitivityDisplay, {
          report,
          status: "FEASIBLE_FOUND",
          defaultExpanded: false,
        }),
      );
    });

    expect(container.querySelector('[data-sens-expanded="1"]')).toBeNull();
    const header = container.querySelector('[data-ctl="민감도 1위"]');
    expect(header?.getAttribute("aria-expanded")).toBe("false");

    click(header);
    expect(container.querySelector('[data-sens-expanded="1"]')).not.toBeNull();
    expect(header?.getAttribute("aria-expanded")).toBe("true");

    // No-flip report passes honesty audit (must never claim "판정을 뒤집는 가정")
    expect(
      auditSensitivityDisplayText(container.textContent ?? "", {
        status: "FEASIBLE_FOUND",
        comparedCount: 2,
        anyFlipsVerdict: false,
      }),
    ).toEqual([]);
  });

  it("renders stale badges when offline and explicit '민감도 미산출' for non-FEASIBLE_FOUND verdicts", () => {
    act(() => {
      root.render(
        createElement(SensitivityDisplay, {
          report: makeNoFlipReport(),
          status: "FEASIBLE_FOUND",
          isStale: true,
          defaultExpanded: true,
        }),
      );
    });
    expect(container.querySelector('[data-sens-stale="1"]')).not.toBeNull();
    expect(container.querySelectorAll(".kin-value-badge--stale").length).toBeGreaterThanOrEqual(5);

    act(() => {
      root.render(
        createElement(SensitivityDisplay, {
          report: makeFlipReport(),
          status: "NOT_FOUND_IN_BUDGET",
        }),
      );
    });
    const notComputed = container.querySelector('[data-sens-not-computed="1"]');
    expect(notComputed).not.toBeNull();
    expect(notComputed?.textContent).toContain("민감도 미산출 · 예산 안에서 성공 사례를 찾지 못했습니다");
    expect(container.querySelector("[data-sens-row]")).toBeNull();
    expect(
      auditSensitivityDisplayText(container.textContent ?? "", {
        status: "NOT_FOUND_IN_BUDGET",
      }),
    ).toEqual([]);
  });
});

describe("J-04c physical constant & V1 hygiene", () => {
  it("contains zero hardcoded gravity or liquid-density literals in sensitivity.ts", () => {
    const src = readFileSync(join(STUDIO_DIR, "src/verdict/sensitivity.ts"), "utf8");
    expect(src).not.toMatch(/\b(9\.81|9\.80665|3\.72|3\.71|1\.62|998\.2|1025|1026)\b/);
  });

  it("detects forbidden copy, ungrounded rank claims, and false flip claims", () => {
    const forbiddenViolations = auditSensitivityDisplayText(
      "이 결과는 현실과 동일하고 인과 증명입니다.",
      {
        status: "FEASIBLE_FOUND",
        comparedCount: 2,
        anyFlipsVerdict: true,
      },
    );
    expect(forbiddenViolations).toHaveLength(2);

    expect(
      auditSensitivityDisplayText("민감도 1위 · 확률을 가장 크게 바꾼 가정", {
        status: "FEASIBLE_FOUND",
        comparedCount: 1,
        anyFlipsVerdict: false,
      }),
    ).toHaveLength(1);

    expect(
      auditSensitivityDisplayText("민감도 1위 · 판정을 뒤집는 가정", {
        status: "FEASIBLE_FOUND",
        comparedCount: 2,
        anyFlipsVerdict: false,
      }),
    ).toHaveLength(1);
  });
});
