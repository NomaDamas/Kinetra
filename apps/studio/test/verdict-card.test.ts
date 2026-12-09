import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Assumption, PlatformTag } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditVerdictCardText,
  buildOutOfModelExclusions,
  buildVerdictCardViewModel,
  buildWilsonConfidenceInterval,
  compareVerdictPlatforms,
  computeWilsonCi,
  CORE_MODEL_EXCLUSIONS,
  formatPreviousInvalidatedVerdict,
  GRAVITY_GRADIENT_EXCLUSION,
  MIN_VERDICT_SAMPLES,
  summarizePlatformTag,
  summarizeSchemaAssumptions,
  VERDICT_CARD_COPY,
  VERDICT_STATUSES,
  VerdictCard,
  type BadgeInspectionTarget,
  type VerdictAssumptionSummaryRow,
  type VerdictCardInput,
  type VerdictCardProps,
  type VerdictSensitivityItem,
} from "../src/verdict/card.ts";
import { WATER_OUT_OF_MODEL_ITEMS } from "../src/water/contract.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makePlatformTag(overrides: Partial<PlatformTag> = {}): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "AMD EPYC 9654" },
    image_digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    engine: {
      name: "mujoco",
      version: "3.2.7",
      distribution: "wheel",
      artifact_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    runtime: { python: "3.12.7", numpy: "2.1.3" },
    core_build: { commit: "509a854" },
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
    ...overrides,
  };
}

const SAMPLE_ASSUMPTIONS: readonly VerdictAssumptionSummaryRow[] = [
  {
    key: "nozzle_thrust",
    label: "노즐당 추력",
    valueText: "8",
    unit: "kN",
    badge: "declared",
    badgeModifier: "카탈로그 밖",
    distributionText: "고정값",
    confidence: "low",
  },
  {
    key: "chassis_mass",
    label: "차체 질량",
    valueText: "1.3",
    unit: "t",
    badge: "declared",
    distributionText: "고정값",
    confidence: "med",
  },
  {
    key: "thrust_noise",
    label: "노즐별 추력 잡음",
    valueText: "없음",
    unit: "",
    badge: "default",
    distributionText: "고정값",
    confidence: "low",
  },
  {
    key: "planet_constants",
    label: "행성 상수",
    valueText: "지구",
    unit: "",
    badge: "cite",
    distributionText: "인용 분포",
    confidence: "high",
    readOnly: true,
  },
];

const SAMPLE_SENSITIVITY_TWO: readonly VerdictSensitivityItem[] = [
  {
    key: "thrust_noise",
    label: "노즐별 추력 잡음",
    perturbationText: "없음 → ±10%",
    pSuccess: 4 / 500,
    ciLow: computeWilsonCi(4, 500).low,
    ciHigh: computeWilsonCi(4, 500).high,
    nSamples: 500,
    badge: "sim",
  },
  {
    key: "chassis_mass",
    label: "차체 질량",
    perturbationText: "+10%",
    pSuccess: 57 / 500,
    ciLow: computeWilsonCi(57, 500).low,
    ciHigh: computeWilsonCi(57, 500).high,
    nSamples: 500,
    isExample: true,
    badge: "sim",
  },
];

function makeFeasibleInput(overrides: Partial<VerdictCardInput> = {}): VerdictCardInput {
  return {
    phase: "verdict",
    status: "FEASIBLE_FOUND",
    planet: "earth",
    nSamples: 500,
    nMet: 76,
    nFailed: 424,
    nUndetermined: 0,
    platform: makePlatformTag(),
    sensitivity: SAMPLE_SENSITIVITY_TWO,
    assumptions: SAMPLE_ASSUMPTIONS,
    modelLabels: ["근사: 집중 항력", "근사: 균일 중력(행성별 g 하나)"],
    execution: {
      seed: 20261110,
      seedBadge: "default",
      nSamples: 500,
      elapsedS: 184,
      elapsedBadge: "sim",
      budgetPreset: "normal",
    },
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

function renderCard(props: VerdictCardProps): HTMLDivElement {
  act(() => {
    root.render(createElement(VerdictCard, props));
  });
  return container;
}

function click(el: Element | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function keydown(el: Element | null, key: string): void {
  if (!el) throw new Error("expected focusable element");
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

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

describe("J-04a Wilson 95% CI & PlatformTag helpers", () => {
  it("matches kinetra_judge.mc.wilson_ci on SC-04 demonstration numbers", () => {
    // 76/500 = 15.2% -> [12.32%, 18.61%] -> [12.3, 18.6]
    const ci1 = buildWilsonConfidenceInterval({ nSamples: 500, nMet: 76, nFailed: 424 });
    expect(ci1.percentText).toBe("15.2%");
    expect(ci1.ciBracketText).toBe("[12.3, 18.6]");
    expect(ci1.axisMaxPercent).toBe(25);
    expect(ci1.badge).toBe("sim");
    expect(ci1.method).toBe("wilson_95");

    // 4/500 = 0.8% -> [0.31%, 2.04%] -> [0.3, 2.0]
    const ci2 = buildWilsonConfidenceInterval({ nSamples: 500, nMet: 4, nFailed: 496 });
    expect(ci2.percentText).toBe("0.8%");
    expect(ci2.ciBracketText).toBe("[0.3, 2.0]");

    // 57/500 = 11.4% -> [8.90%, 14.48%] -> [8.9, 14.5]
    const ci3 = buildWilsonConfidenceInterval({ nSamples: 500, nMet: 57, nFailed: 443 });
    expect(ci3.percentText).toBe("11.4%");
    expect(ci3.ciBracketText).toBe("[8.9, 14.5]");
  });

  it("handles edge probabilities (0%, 100%) and excludes undetermined samples from denominator", () => {
    const zero = computeWilsonCi(0, 20);
    expect(zero.p).toBe(0);
    expect(zero.low).toBe(0);
    expect(zero.high).toBeGreaterThan(0);

    const full = computeWilsonCi(20, 20);
    expect(full.p).toBe(1);
    expect(full.high).toBe(1);
    expect(full.low).toBeLessThan(1);

    const withUndet = buildWilsonConfidenceInterval({
      nSamples: 12,
      nMet: 5,
      nFailed: 5,
      nUndetermined: 2,
    });
    expect(withUndet.pSuccess).toBeCloseTo(0.5, 6);
    expect(withUndet.axisMaxPercent).toBe(100);
    expect(withUndet.sampleSummaryText).toContain("n = 12 표본");
    expect(withUndet.sampleSummaryText).toContain("판단 불가 2");
  });

  it("rejects nSamples < 2 (V1: single preview run is never a Monte Carlo verdict)", () => {
    expect(MIN_VERDICT_SAMPLES).toBe(2);
    expect(() =>
      buildWilsonConfidenceInterval({ nSamples: 1, nMet: 1, nFailed: 0 }),
    ).toThrow(/V1 violation/);
  });

  it("summarizes PlatformTag and enforces H2/H5 platform comparability", () => {
    const tagA = makePlatformTag();
    const tagB = makePlatformTag();
    const tagMac = makePlatformTag({
      os: { kind: "darwin", kernel_release: "24.6.0" },
      cpu: { architecture: "arm64", model: "Apple M3" },
    });

    const summary = summarizePlatformTag(tagA);
    expect(summary.shortTag).toBe("linux/x86_64 · mujoco 3.2.7 · implicitfast");
    expect(summary.coreCommit).toBe("509a854");
    expect(summary.threadsSummary).toBe("physics 1 / solver 1");

    expect(compareVerdictPlatforms(tagA, tagB).comparable).toBe(true);
    expect(compareVerdictPlatforms(tagA, tagMac).comparable).toBe(false);
    expect(compareVerdictPlatforms(tagA, null).comparable).toBe(false);
  });
});

describe("J-04a SC-04 VerdictCard rendering & design comparison", () => {
  it("renders S1 FEASIBLE_FOUND with exact 8 persistent controls, 0 primary buttons, Wilson CI, and L3 notice", () => {
    const onCollapse = vi.fn();
    const dom = renderCard({
      input: makeFeasibleInput(),
      onCollapsePanel: onCollapse,
    });

    // SC-04 5.1 exact 8 persistent controls
    const controls = [...dom.querySelectorAll("[data-ctl]")].map((el) =>
      el.getAttribute("data-ctl"),
    );
    expect(controls).toEqual([
      "패널 접기",
      "증거 배지",
      "p_success 값 배지",
      "민감도 1위",
      "가정표 머리",
      "이 모델이 보지 않는 것 머리",
      "실행 정보 머리",
      "다시 판정",
    ]);
    expect(controls.length).toBe(8);

    // SC-04 0절 rule 3: zero primary buttons inside verdict card
    expect(dom.querySelectorAll('[data-primary="1"]').length).toBe(0);

    // Required content: L2 badge, verdict code, p_success, Wilson CI, sample count, V5 sim badge, L3
    const text = dom.textContent ?? "";
    expect(text).toContain("L2 판정 · 탐색 + 몬테카를로");
    expect(text).toContain("FEASIBLE_FOUND");
    expect(text).toContain("이 모델에서는 성공 사례를 찾았습니다.");
    expect(text).toContain("15.2%");
    expect(text).toContain("[12.3, 18.6]");
    expect(text).toContain("95% CI · n = 500 표본");
    expect(text).toContain("시뮬");
    expect(text).toContain("가정표");
    expect(text).toContain("가정 4개");
    expect(text).toContain("이 모델이 보지 않는 것");
    expect(text).toContain("4개");
    expect(text).toContain("L3실물 검증 없음 (실측 0건)");

    expect(auditVerdictCardText(text, { phase: "verdict", status: "FEASIBLE_FOUND" })).toEqual([]);
  });

  it("keeps identical L2 evidence tone regardless of probability (0.8% vs 15.2%, SC-04 5.2 rule 1)", () => {
    const domHigh = renderCard({
      input: makeFeasibleInput({ nSamples: 500, nMet: 76, nFailed: 424 }),
    });
    const highTone = domHigh.querySelector("article")?.getAttribute("data-evidence-tone");
    const highLevel = domHigh.querySelector("article")?.getAttribute("data-evidence-level");
    const highPillClass = domHigh.querySelector(".kin-verdict-evidence-pill")?.className;

    const domLow = renderCard({
      input: makeFeasibleInput({ nSamples: 500, nMet: 4, nFailed: 496 }),
    });
    const lowTone = domLow.querySelector("article")?.getAttribute("data-evidence-tone");
    const lowLevel = domLow.querySelector("article")?.getAttribute("data-evidence-level");
    const lowPillClass = domLow.querySelector(".kin-verdict-evidence-pill")?.className;

    expect(highTone).toBe("l2");
    expect(lowTone).toBe("l2");
    expect(highLevel).toBe("L2");
    expect(lowLevel).toBe("L2");
    expect(highPillClass).toBe(lowPillClass);
    expect(domLow.textContent).toContain("0.8%");
    expect(domLow.textContent).toContain("[0.3, 2.0]");
  });

  it("renders all 4 asymmetric verdict statuses with explicit not-computed slots for non-FEASIBLE_FOUND", () => {
    expect(VERDICT_STATUSES).toEqual([
      "FEASIBLE_FOUND",
      "INFEASIBLE_NECESSARY_CONDITION",
      "NOT_FOUND_IN_BUDGET",
      "OUT_OF_MODEL",
    ]);

    // S4: INFEASIBLE_NECESSARY_CONDITION
    const domInfeasible = renderCard({
      input: {
        phase: "verdict",
        status: "INFEASIBLE_NECESSARY_CONDITION",
        assumptions: SAMPLE_ASSUMPTIONS,
        necessaryCondition: {
          proofId: "proof-liftoff-thrust",
          summaryKo: "노즐당 추력이 이륙에 필요한 노즐당 추력보다 작습니다.",
          requiredValue: 4.8,
          requiredUnit: "kN",
          requiredBadge: "sim",
          availableValue: 8.9,
          availableUnit: "N",
          availableBadge: "cite",
          marginValue: -4791.1,
          marginUnit: "N",
          marginBadge: "sim",
        },
      },
    });
    const infText = domInfeasible.textContent ?? "";
    expect(infText).toContain("L2 판정 · 필요조건 검사");
    expect(infText).toContain("INFEASIBLE_NECESSARY_CONDITION");
    expect(infText).toContain("이 모델에서는 필요조건을 만족하지 못합니다.");
    expect(infText).toContain("확률 미산출 · 필요조건에서 막혀 몬테카를로를 돌리지 않았습니다");
    expect(infText).toContain("민감도 미산출 · 필요조건에서 막혀 몬테카를로를 돌리지 않았습니다");
    expect(infText).toContain("어긴 필요조건과 여유");
    expect(infText).toContain("4.8 kN");
    expect(infText).toContain("8.9 N");
    expect(infText).toContain("인용");
    expect(infText).toContain("-4791.1 N");
    expect(infText).toContain("실물 검증 없음");
    expect(
      auditVerdictCardText(infText, { phase: "verdict", status: "INFEASIBLE_NECESSARY_CONDITION" }),
    ).toEqual([]);

    // S5: NOT_FOUND_IN_BUDGET (weak evidence variant)
    const domBudget = renderCard({
      input: {
        phase: "verdict",
        status: "NOT_FOUND_IN_BUDGET",
        assumptions: SAMPLE_ASSUMPTIONS,
        searchBudget: {
          evaluatedCandidates: 200,
          maxCandidates: 200,
          unit: "개",
          badge: "sim",
        },
      },
    });
    const budText = domBudget.textContent ?? "";
    expect(domBudget.querySelector(".kin-verdict-evidence-pill--weak")).not.toBeNull();
    expect(domBudget.querySelector("article")?.getAttribute("data-evidence-tone")).toBe("l2");
    expect(budText).toContain("L2 판정 · 약한 증거");
    expect(budText).toContain("NOT_FOUND_IN_BUDGET");
    expect(budText).toContain("예산 안에서 찾지 못했습니다(약한 증거).");
    expect(budText).toContain("확률 미산출 · 예산 안에서 성공 사례를 찾지 못했습니다");
    expect(budText).toContain("민감도 미산출 · 예산 안에서 성공 사례를 찾지 못했습니다");
    expect(budText).toContain("200 / 200 개");
    expect(budText).not.toContain("불가능");
    expect(
      auditVerdictCardText(budText, { phase: "verdict", status: "NOT_FOUND_IN_BUDGET" }),
    ).toEqual([]);

    // S6: OUT_OF_MODEL (non-verdict, evidence.none) with "이 모델이 보지 않는 것" expanded
    const domOom = renderCard({
      input: {
        phase: "verdict",
        status: "OUT_OF_MODEL",
        assumptions: SAMPLE_ASSUMPTIONS,
        outOfModel: {
          code: "non_classical_ki",
          titleKo: "비물리 효과",
          detailKo: "이 모델은 기·빔 같은 비물리 현상을 계산하지 않습니다.",
        },
      },
      expandedSection: "unseen",
    });
    const oomText = domOom.textContent ?? "";
    expect(domOom.querySelector("article")?.getAttribute("data-evidence-level")).toBe("none");
    expect(domOom.querySelector("article")?.getAttribute("data-evidence-tone")).toBe("none");
    expect(oomText).toContain("증거 없음 · 모델 밖");
    expect(oomText).toContain("모델 밖: 판정할 수 없습니다.");
    expect(oomText).toContain("확률 미산출 · 이 모델이 다루지 않는 현상입니다");
    expect(oomText).toContain("민감도 미산출 · 이 모델이 다루지 않는 현상입니다");
    expect(oomText).toContain("CFD");
    expect(oomText).toContain("연소");
    expect(oomText).toContain("FEM");
    expect(oomText).toContain("열");
    expect(oomText).not.toContain("불가능");
    expect(auditVerdictCardText(oomText, { phase: "verdict", status: "OUT_OF_MODEL" })).toEqual([]);
  });

  it("renders L0 precheck and L1 preview cards with honest non-verdict labels and zero verdict wording", () => {
    const domL0 = renderCard({
      input: {
        phase: "l0_precheck",
        planet: "earth",
        assumptions: SAMPLE_ASSUMPTIONS,
        l0Precheck: {
          totalMassKg: 1300,
          massBadge: "declared",
          centerOfMassText: "(0.00, 0.00, 0.42) m",
          staticWarningCount: 1,
          warningSummaryKo: "경사 15°에서 전복 여유가 작습니다.",
        },
      },
    });
    const l0Text = domL0.textContent ?? "";
    expect(domL0.querySelector("article")?.getAttribute("data-evidence-level")).toBe("L0");
    expect(domL0.querySelector("article")?.getAttribute("data-evidence-tone")).toBe("l0");
    expect(l0Text).toContain("L0");
    expect(l0Text).toContain("조립");
    expect(l0Text).toContain("질량, 무게중심, 정역학 경고");
    expect(l0Text).toContain("1300 kg");
    expect(l0Text).toContain("사용자 선언");
    expect(l0Text).toContain("실물 검증 없음");
    expect(auditVerdictCardText(l0Text, { phase: "l0_precheck" })).toEqual([]);

    const domL1 = renderCard({
      input: {
        phase: "l1_preview",
        planet: "mars",
        assumptions: SAMPLE_ASSUMPTIONS,
        l1Preview: {
          runId: "preview-001",
          simTimeS: 4.5,
          platform: makePlatformTag(),
        },
      },
    });
    const l1Text = domL1.textContent ?? "";
    expect(domL1.querySelector("article")?.getAttribute("data-evidence-level")).toBe("L1");
    expect(domL1.querySelector("article")?.getAttribute("data-evidence-tone")).toBe("l1");
    expect(l1Text).toContain("L1");
    expect(l1Text).toContain(VERDICT_CARD_COPY.l1Phrase);
    expect(l1Text).toContain("실물 검증 없음");
    expect(auditVerdictCardText(l1Text, { phase: "l1_preview" })).toEqual([]);
  });

  it("renders S8 invalidated card on assumption/planet/design change with demoted previous verdict", () => {
    const onRejudge = vi.fn();
    const dom = renderCard({
      input: {
        phase: "verdict",
        verdictState: "invalid",
        status: "FEASIBLE_FOUND",
        planet: "moon",
        assumptions: SAMPLE_ASSUMPTIONS.map((row, idx) =>
          idx === 2 ? { ...row, changed: true } : row,
        ),
        invalidation: {
          reason: "planet_changed",
          detailKo: "행성을 지구에서 달(으)로 바꿨습니다.",
          previousStatus: "FEASIBLE_FOUND",
          previousPSuccess: 76 / 500,
          previousCiLow: computeWilsonCi(76, 500).low,
          previousCiHigh: computeWilsonCi(76, 500).high,
          previousPlanet: "earth",
          currentPlanet: "moon",
          changedAssumptionCount: 1,
        },
      },
      onRejudge,
    });

    const article = dom.querySelector("article");
    expect(article?.className).toContain("kin-verdict-card--invalid");
    expect(article?.getAttribute("data-evidence-level")).toBe("none");
    expect(article?.getAttribute("data-evidence-tone")).toBe("none");

    // No large display probability on invalidated card (SC-04 4절)
    expect(dom.querySelector(".kin-verdict-card__display")).toBeNull();
    expect(dom.querySelector(".kin-verdict-card__prev-strike")?.textContent).toBe(
      "FEASIBLE_FOUND · 15.2% [12.3, 18.6]",
    );

    const text = dom.textContent ?? "";
    expect(text).toContain("무효: 다시 판정해야 합니다");
    expect(text).toContain("현재 설계에는 판정이 없습니다");
    expect(text).toContain("무효: 행성 변경");
    expect(text).toContain("이전 판정 · 무효 · 지구");
    expect(text).toContain("가정 4개 · 1개 바뀜");
    expect(text).toContain("실물 검증 없음");
    expect(auditVerdictCardText(text, { phase: "invalid" })).toEqual([]);

    click(dom.querySelector('[data-ctl="다시 판정"]'));
    expect(onRejudge).toHaveBeenCalledTimes(1);

    expect(
      formatPreviousInvalidatedVerdict({
        reason: "design_changed",
        detailKo: "부품을 추가했습니다.",
        previousStatus: "NOT_FOUND_IN_BUDGET",
      }),
    ).toBe("NOT_FOUND_IN_BUDGET");
  });

  it("renders S7 running, S9a error, S9b offline/stale, and empty states honestly", () => {
    // S7 Running
    const onCancel = vi.fn();
    const domRun = renderCard({
      input: {
        phase: "running",
        assumptions: SAMPLE_ASSUMPTIONS,
        progress: {
          completedSamples: 132,
          totalSamples: 500,
          elapsedS: 42,
          etaText: "[추정] 약 117 s 남음",
        },
      },
      onCancelRun: onCancel,
    });
    expect(domRun.querySelector("article")?.getAttribute("aria-busy")).toBe("true");
    expect(domRun.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("132");
    expect(domRun.querySelector(".kin-verdict-card__display")).toBeNull();
    expect(domRun.textContent).toContain("진행 중 · 아직 판정이 아닙니다");
    expect(domRun.textContent).toContain("132 / 500 표본");
    expect(domRun.textContent).toContain("추정");
    expect(domRun.textContent).toContain("실물 검증 없음");
    expect(auditVerdictCardText(domRun.textContent ?? "", { phase: "running" })).toEqual([]);
    click(domRun.querySelector('[data-ctl="취소"]'));
    expect(onCancel).toHaveBeenCalledTimes(1);

    // S9a System error
    const onCopy = vi.fn();
    const onRetry = vi.fn();
    const domErr = renderCard({
      input: {
        phase: "error",
        assumptions: SAMPLE_ASSUMPTIONS,
        error: { messageKo: "엔진이 응답하지 않았습니다.", code: "ERR_ENGINE_TIMEOUT" },
      },
      onCopyErrorCode: onCopy,
      onRetryError: onRetry,
    });
    expect(domErr.querySelector('[role="alert"]')).not.toBeNull();
    expect(domErr.textContent).toContain("시스템 오류");
    expect(domErr.textContent).toContain("판정을 계산하지 못했습니다");
    expect(domErr.textContent).toContain("설계와 가정은 그대로입니다. 판정은 없습니다.");
    expect(domErr.textContent).toContain("ERR_ENGINE_TIMEOUT");
    expect(domErr.textContent).toContain("실물 검증 없음");
    click(domErr.querySelector('[data-ctl="오류 코드 복사"]'));
    expect(onCopy).toHaveBeenCalledWith("ERR_ENGINE_TIMEOUT");
    click(domErr.querySelector('[data-ctl="다시 시도"]'));
    expect(onRetry).toHaveBeenCalledTimes(1);

    // S9b Offline / stale
    const onRejudgeOffline = vi.fn();
    const domOff = renderCard({
      input: makeFeasibleInput({
        offline: { lastComputedAtText: "14:22:08" },
      }),
      onRejudge: onRejudgeOffline,
    });
    expect(domOff.textContent).toContain("엔진 연결 끊김");
    expect(domOff.textContent).toContain("오래됨 · 마지막 계산 시각 14:22:08");
    expect(domOff.textContent).toContain("L2 판정 · 오래됨");
    expect(domOff.textContent).toContain("시뮬 · 오래됨");
    const disabledRejudge = domOff.querySelector('[data-ctl="다시 판정"]') as HTMLButtonElement;
    expect(disabledRejudge.disabled).toBe(true);
    click(disabledRejudge);
    expect(onRejudgeOffline).not.toHaveBeenCalled();

    // Empty state
    const domEmpty = renderCard({ input: { phase: "empty" } });
    expect(domEmpty.textContent).toContain("판정 없음");
  });

  it("supports single-open accordion, keyboard navigation (Arrow/Home/End), PlatformTag in execution info, and V5 badge inspection", () => {
    const inspected: BadgeInspectionTarget[] = [];
    const onBudget = vi.fn();
    const dom = renderCard({
      input: makeFeasibleInput({
        hasWaterBodies: true,
        includeGravityGradientExclusion: true,
      }),
      onInspectBadge: (t) => inspected.push(t),
      onSelectBudgetPreset: onBudget,
    });

    // Click sensitivity -> opens sensitivity
    const sensBtn = dom.querySelector('[data-ctl="민감도 1위"]') as HTMLButtonElement;
    const assumeBtn = dom.querySelector('[data-ctl="가정표 머리"]') as HTMLButtonElement;
    const unseenBtn = dom.querySelector('[data-ctl="이 모델이 보지 않는 것 머리"]') as HTMLButtonElement;
    const execBtn = dom.querySelector('[data-ctl="실행 정보 머리"]') as HTMLButtonElement;

    click(sensBtn);
    expect(sensBtn.getAttribute("aria-expanded")).toBe("true");
    expect(dom.textContent).toContain("0.8% [0.3, 2.0]");
    expect(dom.textContent).toContain("11.4% [8.9, 14.5]");

    // Click assumptions -> closes sensitivity, opens assumptions with V5 badges & model labels
    click(assumeBtn);
    expect(sensBtn.getAttribute("aria-expanded")).toBe("false");
    expect(assumeBtn.getAttribute("aria-expanded")).toBe("true");
    expect(dom.textContent).toContain("카탈로그 밖 · 사용자 선언");
    expect(dom.textContent).toContain("근사: 집중 항력");
    expect(dom.textContent).toContain("근사: 균일 중력(행성별 g 하나)");

    // Click unseen -> closes assumptions, opens unseen with core 4 + gravity gradient + FL-04b water 4
    click(unseenBtn);
    expect(assumeBtn.getAttribute("aria-expanded")).toBe("false");
    expect(unseenBtn.getAttribute("aria-expanded")).toBe("true");
    const unseenText = dom.querySelector('[aria-label="이 모델이 보지 않는 것"]')?.textContent ?? "";
    for (const core of CORE_MODEL_EXCLUSIONS) {
      expect(unseenText).toContain(core.code);
    }
    expect(unseenText).toContain(GRAVITY_GRADIENT_EXCLUSION.description);
    for (const waterItem of WATER_OUT_OF_MODEL_ITEMS) {
      expect(unseenText).toContain(waterItem);
    }

    // Click execution -> closes unseen, shows seed, samples, elapsed, PlatformTag H1/H5, and budget radio
    click(execBtn);
    expect(unseenBtn.getAttribute("aria-expanded")).toBe("false");
    expect(execBtn.getAttribute("aria-expanded")).toBe("true");
    expect(dom.textContent).toContain("20261110");
    expect(dom.textContent).toContain("184 s");
    expect(dom.textContent).toContain("linux/x86_64 · mujoco 3.2.7 · implicitfast");
    expect(dom.textContent).toContain("commit 509a854");

    const fastBtn = [...dom.querySelectorAll('[role="radio"]')].find(
      (b) => b.textContent === "빠르게",
    )!;
    click(fastBtn);
    expect(onBudget).toHaveBeenCalledWith("fast");

    // Keyboard navigation between accordion headers (SC-04 S13)
    sensBtn.focus();
    keydown(sensBtn, "ArrowDown");
    expect(document.activeElement).toBe(assumeBtn);
    keydown(assumeBtn, "End");
    expect(document.activeElement).toBe(execBtn);
    keydown(execBtn, "Home");
    expect(document.activeElement).toBe(sensBtn);
    keydown(sensBtn, "ArrowUp");
    expect(document.activeElement).toBe(execBtn);

    // Clicking evidence badge & V5 p_success badge fires onInspectBadge with PlatformTag
    click(dom.querySelector('[data-ctl="증거 배지"]'));
    click(dom.querySelector('[data-ctl="p_success 값 배지"]'));
    expect(inspected.length).toBe(2);
    expect(inspected[0]?.kind).toBe("evidence");
    expect(inspected[0]?.platformSummary?.shortTag).toBe(
      "linux/x86_64 · mujoco 3.2.7 · implicitfast",
    );
    expect(inspected[1]?.kind).toBe("value");
    expect(inspected[1]?.badge).toBe("sim");
  });

  it("follows SC-04 revision-2 sensitivity headline rule (no rank claim when only 1 assumption compared)", () => {
    const vmOne = buildVerdictCardViewModel(
      makeFeasibleInput({ sensitivity: [SAMPLE_SENSITIVITY_TWO[0]!] }),
    );
    expect(vmOne.sensitivityHeaderLabel).not.toContain("1위");
    expect(vmOne.sensitivityHeaderLabel).toContain("비교한 가정 1개");

    const vmTwoNoFlip = buildVerdictCardViewModel(
      makeFeasibleInput({ sensitivity: SAMPLE_SENSITIVITY_TWO }),
    );
    expect(vmTwoNoFlip.sensitivityHeaderLabel).toBe("민감도 1위 · 확률을 가장 크게 바꾼 가정");

    const vmTwoFlip = buildVerdictCardViewModel(
      makeFeasibleInput({
        sensitivity: [
          { ...SAMPLE_SENSITIVITY_TWO[0]!, flipsVerdict: true },
          SAMPLE_SENSITIVITY_TWO[1]!,
        ],
      }),
    );
    expect(vmTwoFlip.sensitivityHeaderLabel).toBe("민감도 1위 · 판정을 뒤집는 가정");
  });

  it("converts schema Assumption[] with all V5 badges intact and deduplicates exclusions", () => {
    const schemaRows: Assumption[] = [
      {
        key: "ground_friction",
        label: "지면 마찰",
        value: {
          value: 0.65,
          unit: "1",
          badge: "cite",
          source: { ref: "data/bodies/earth.json" },
        },
        distribution: {
          kind: "uniform",
          low: 0.5,
          high: 0.8,
          badge: "cite",
          source: { ref: "data/bodies/earth.json" },
        },
        confidence: "med",
      },
      {
        key: "payload_mass",
        label: "적재 질량",
        value: {
          value: 12,
          unit: "kg",
          badge: "declared",
          source: { ref: "user input" },
        },
        distribution: { kind: "fixed" },
        confidence: "high",
      },
    ];
    const summarized = summarizeSchemaAssumptions(schemaRows);
    expect(summarized[0]?.label).toBe("지면 마찰");
    expect(summarized[0]?.badge).toBe("cite");
    expect(summarized[0]?.distributionText).toBe("균등 [0.5, 0.8]");
    expect(summarized[1]?.label).toBe("적재 질량");
    expect(summarized[1]?.badge).toBe("declared");
    expect(summarized[1]?.distributionText).toBe("고정값");

    const excl = buildOutOfModelExclusions({
      hasWaterBodies: true,
      includeGravityGradientExclusion: true,
      extraExclusions: [CORE_MODEL_EXCLUSIONS[0]!],
    });
    // 4 core + 1 gravity gradient + 4 fluid = 9 (duplicate CFD ignored)
    expect(excl.length).toBe(9);
  });

  it("detects forbidden copy violations via auditVerdictCardText", () => {
    expect(
      auditVerdictCardText("이 결과는 현실과 동일하며 검증됨 상태입니다.", {
        phase: "verdict",
        status: "FEASIBLE_FOUND",
      }).length,
    ).toBeGreaterThan(0);

    expect(
      auditVerdictCardText("L1 미리보기 FEASIBLE_FOUND 실물 검증 없음", {
        phase: "l1_preview",
      }).length,
    ).toBeGreaterThan(0);
  });
});

describe("J-04a CSS token & physical constant hygiene", () => {
  it("uses exclusively --kin-* design tokens in verdict-card.css with zero raw colour literals", () => {
    const css = readFileSync(join(STUDIO_DIR, "src/verdict/verdict-card.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\brgba?\(/);
    expect(stripped).not.toMatch(/\bhsla?\(/);
  });

  it("contains zero hardcoded gravity or liquid-density literals in verdict/card.ts", () => {
    const src = readFileSync(join(STUDIO_DIR, "src/verdict/card.ts"), "utf8");
    expect(src).not.toMatch(/\b(9\.81|9\.80665|3\.72|3\.71|1\.62|998\.2|1025|1026)\b/);
  });
});
