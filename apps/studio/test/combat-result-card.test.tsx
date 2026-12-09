import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PlatformTag } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditCombatResultCardText,
  buildCombatResultCardViewModel,
  classifyCombatAdvantage,
  COMBAT_ADVANTAGE_LABELS,
  COMBAT_CORE_OUT_OF_MODEL_ITEMS,
  COMBAT_GAME_PHYSICS_BANNER,
  COMBAT_PLAY_PHYSICS_LABEL,
  COMBAT_RESULT_COPY,
  COMBAT_SINGLE_RUN_LABEL,
  CombatResultCard,
  computeTangoDiffCi,
  evaluateCombatBudgetViolations,
  formatSignedPercentPoints,
  type CombatAssumptionRow,
  type CombatBadgeInspectionTarget,
  type CombatDamageEvent,
  type CombatResultCardInput,
  type CombatResultCardProps,
  type CombatSideSetup,
} from "../src/combat/CombatResultCard.tsx";
import { computeWilsonCi } from "../src/verdict/card.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function makePlatformTag(overrides: Partial<PlatformTag> = {}): PlatformTag {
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
    core_build: { commit: "267775b" },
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

const SAMPLE_DAMAGE_EVENTS: readonly CombatDamageEvent[] = [
  {
    markerId: "hit-contact-120",
    kind: "first_contact",
    tick: 120,
    simTimeS: 0.24,
    recentOpponentContact: true,
    label: "최초 충돌 접촉",
    badge: "sim",
  },
  {
    markerId: "hit-break-0-450-p2-front_bumper",
    kind: "opponent_contact_break",
    tick: 450,
    simTimeS: 0.9,
    victim: "p2",
    attacker: "p1",
    jointId: "front_bumper",
    loadN: 1850,
    thresholdN: 1200,
    overloadRatio: 1850 / 1200,
    recentOpponentContact: true,
    label: "충돌 파단: P2 'front_bumper'",
    badge: "sim",
  },
  {
    markerId: "hit-break-1-810-p2-core_mount",
    kind: "critical_ko_break",
    tick: 810,
    simTimeS: 1.62,
    victim: "p2",
    attacker: "p1",
    jointId: "core_mount",
    loadN: 2400,
    thresholdN: 1500,
    overloadRatio: 1.6,
    recentOpponentContact: true,
    label: "충돌 파단 · KO 결정: P2 'core_mount'",
    badge: "sim",
  },
];

const SAMPLE_ASSUMPTIONS: readonly CombatAssumptionRow[] = [
  {
    key: "p1:launcher_energy",
    label: "진영 A 선언 발사 에너지",
    valueText: "1200",
    unit: "J",
    badge: "declared",
    distributionText: "고정값",
  },
  {
    key: "ground_friction",
    label: "지면 마찰계수",
    valueText: "0.75",
    unit: "",
    badge: "default",
    distributionText: "균일 [0.55, 0.95]",
  },
  {
    key: "p2:armor_strength",
    label: "진영 B 장갑판 재료 강도",
    valueText: "276",
    unit: "MPa",
    badge: "cite",
    distributionText: "고정값",
  },
];

function makeSideSetup(overrides: Partial<CombatSideSetup> = {}): CombatSideSetup {
  return {
    slot: "p1",
    displayName: "진영 A (p1)",
    designName: "구동 플랫폼 A",
    controlMode: "schedule",
    breakableJointCount: 3,
    combatPartCount: 2,
    totalMassKg: 180,
    massBadge: "sim",
    totalEnergyJ: 12000,
    energyBadge: "declared",
    ammoCount: 8,
    ammoBadge: "declared",
    heatLoadJ: 8000,
    heatBadge: "default",
    ...overrides,
  };
}

function makeVerdictInput(overrides: Partial<CombatResultCardInput> = {}): CombatResultCardInput {
  return {
    phase: "verdict",
    planet: "earth",
    p1Name: "진영 A (p1)",
    p2Name: "진영 B (p2)",
    verdict: {
      p1ControlMode: "schedule",
      p2ControlMode: "schedule",
      nRuns: 100,
      p1Wins: 64,
      p2Wins: 26,
      draws: 10,
      invalidRuns: 0,
      seed: 20261209,
      elapsedS: 42.5,
      dominantFlipAssumption: "ground_friction",
      sensitivity: [
        {
          key: "ground_friction",
          label: "지면 마찰계수",
          deltaSpanPct: 18.4,
          flipsAdvantage: true,
          summaryText: "변동폭 18.4%p",
          badge: "sim",
        },
      ],
    },
    damageEvents: SAMPLE_DAMAGE_EVENTS,
    assumptions: SAMPLE_ASSUMPTIONS,
    platform: makePlatformTag(),
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

function renderCard(props: CombatResultCardProps): HTMLElement {
  act(() => {
    root.render(createElement(CombatResultCard, props));
  });
  const section = container.querySelector<HTMLElement>('[data-combat-card="1"]');
  if (!section) throw new Error("Expected rendered CombatResultCard section");
  return section;
}

function click(el: Element | null): void {
  if (!el) throw new Error("Expected element to click");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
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

describe("CB-08a SC-13 Tango 95% CI & Wilson CI math parity with pvp/verdict.py", () => {
  it("satisfies exact antisymmetry, zero-draw Wilson reduction, and symmetry around 0", () => {
    // Antisymmetry under side swap
    const ab = computeTangoDiffCi(64, 26, 10);
    const ba = computeTangoDiffCi(26, 64, 10);
    expect(ab.diff).toBeCloseTo(-ba.diff, 12);
    expect(ab.low).toBeCloseTo(-ba.high, 10);
    expect(ab.high).toBeCloseTo(-ba.low, 10);
    expect(ab.low).toBeGreaterThan(0);
    expect(classifyCombatAdvantage(ab.low, ab.high)).toBe("p1");
    expect(classifyCombatAdvantage(ba.low, ba.high)).toBe("p2");

    // Zero draws reduces to 2 * wilson_ci(p1Wins, n) - 1
    const noDraw = computeTangoDiffCi(35, 15, 0);
    const w = computeWilsonCi(35, 50);
    expect(noDraw.low).toBeCloseTo(2 * w.low - 1, 8);
    expect(noDraw.high).toBeCloseTo(2 * w.high - 1, 8);

    // Equal wins (including all draws) stay strictly symmetric around 0 -> "none"
    const tied = computeTangoDiffCi(20, 20, 10);
    expect(tied.diff).toBe(0);
    expect(tied.low).toBeCloseTo(-tied.high, 10);
    expect(tied.low).toBeLessThan(0);
    expect(tied.high).toBeGreaterThan(0);
    expect(classifyCombatAdvantage(tied.low, tied.high)).toBe("none");

    const allDraws = computeTangoDiffCi(0, 0, 25);
    expect(allDraws.diff).toBe(0);
    expect(allDraws.low).toBeLessThan(0);
    expect(allDraws.high).toBeGreaterThan(0);
    expect(classifyCombatAdvantage(allDraws.low, allDraws.high)).toBe("none");

    expect(formatSignedPercentPoints(0.38)).toBe("+38.0%p");
    expect(formatSignedPercentPoints(-0.125)).toBe("-12.5%p");
  });
});

describe("CB-08a SC-13 CombatResultCard — safety banner, V1 honesty, CIs, platform tag, badges", () => {
  it("renders non-removable game-physics banner across every SC-13 phase with zero dismiss controls", () => {
    const phases: CombatResultCardInput[] = [
      {
        phase: "setup",
        planet: "earth",
        setup: {
          p1: makeSideSetup({ slot: "p1", displayName: "진영 A (p1)" }),
          p2: makeSideSetup({ slot: "p2", displayName: "진영 B (p2)" }),
          budget: {
            maxMassKg: 250,
            maxEnergyJ: 50000,
            maxAmmo: 20,
            maxHeatJ: 25000,
            heatDissipationW: 500,
            badge: "default",
          },
          victory: {
            breakLossThreshold: 2,
            durationLimitS: 30,
            timeoutPolicy: "draw",
            requireOpponentContact: true,
            spawnSeparationM: 12,
            faceEachOther: true,
            badge: "default",
          },
        },
        platform: makePlatformTag(),
      },
      {
        phase: "single_match",
        planet: "mars",
        singleMatch: {
          matchId: "m-01",
          outcome: "p1_win",
          terminationLabel: "결합부 파단 KO",
          durationSimulatedS: 4.28,
          p1ControlMode: "manual",
          p2ControlMode: "schedule",
          p1BrokenJoints: 0,
          p2BrokenJoints: 2,
          seed: 7,
          replayHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
        platform: makePlatformTag(),
      },
      makeVerdictInput(),
      {
        phase: "running",
        planet: "earth",
        running: { completedRuns: 24, totalRuns: 100, elapsedS: 11.2, seed: 42 },
      },
      {
        phase: "invalid",
        planet: "moon",
        invalidation: {
          reasonKo: "행성을 지구에서 달로 바꾸어 이전 판정이 무효가 되었습니다.",
          previousSummary: "A 64.0% vs B 26.0%",
        },
      },
      {
        phase: "error",
        planet: "earth",
        error: { code: "ENGINE_TIMEOUT", messageKo: "대결 워커가 제한 시간 안에 응답하지 않았습니다." },
      },
    ];

    for (const input of phases) {
      const el = renderCard({ input });
      const banner = el.querySelector('[data-combat-safety-banner="1"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain(COMBAT_GAME_PHYSICS_BANNER);
      expect(banner?.getAttribute("data-locked")).toBe("true");
      expect(banner?.getAttribute("data-disableable")).toBe("false");
      // Strictly NO close/dismiss/hide button inside banner
      expect(banner?.querySelectorAll("button, input").length).toBe(0);

      // Zero primary buttons inside card (SC-13 rule 3)
      expect(el.querySelectorAll(".kin-btn--primary, [data-variant='primary']").length).toBe(0);

      // Always-visible L3 honesty notice
      expect(el.textContent).toContain("실물 검증 없음");

      // Audit text against forbidden safety/V1 phrases
      const vm = buildCombatResultCardViewModel(input);
      expect(
        auditCombatResultCardText(el.textContent ?? "", {
          phase: vm.phase,
          isStatisticalVerdict: vm.isStatisticalVerdict,
          isUndetermined: vm.isUndetermined,
        }),
      ).toEqual([]);
    }
  });

  it("renders L2 statistical verdict with Wilson 95% CIs, Tango diff CI, sensitivity, and denominator exclusion of invalid runs", () => {
    const onInspectBadge = vi.fn<(t: CombatBadgeInspectionTarget) => void>();
    const input = makeVerdictInput({
      verdict: {
        p1ControlMode: "schedule",
        p2ControlMode: "schedule",
        nRuns: 105,
        p1Wins: 64,
        p2Wins: 26,
        draws: 10,
        invalidRuns: 5,
        seed: 99,
        elapsedS: 38.4,
        sensitivity: [
          {
            key: "ground_friction",
            label: "지면 마찰계수",
            deltaSpanPct: 18.4,
            flipsAdvantage: true,
            summaryText: "변동폭 18.4%p",
            badge: "sim",
          },
        ],
      },
    });
    const el = renderCard({ input, onInspectBadge });

    expect(el.getAttribute("data-combat-evidence")).toBe("L2");
    expect(el.textContent).toContain(COMBAT_ADVANTAGE_LABELS.p1);
    expect(el.textContent).toContain("64.0%");
    expect(el.textContent).toContain("26.0%");
    expect(el.textContent).toContain("10.0%");
    expect(el.textContent).toContain("64/100 판");
    expect(el.textContent).toContain("유효 100, 무효 5");
    expect(el.textContent).toContain("95% Wilson CI");
    expect(el.textContent).toContain("95% Tango CI");
    expect(el.textContent).toContain("+38.0%p");

    // Clicking V5 sim badge triggers inspection callback
    click(el.querySelector('[data-combat-ctl="verdict-wilson-badge"]'));
    expect(onInspectBadge).toHaveBeenCalledTimes(1);
    expect(onInspectBadge.mock.calls[0]?.[0].badge).toBe("sim");

    // Expanding sensitivity reveals ranked sensitivity list
    click(el.querySelector('[data-combat-ctl="sensitivity-toggle"]'));
    expect(el.textContent).toContain("변동폭 18.4%p");
  });

  it("renders '우세 없음' when Tango 95% diff CI contains 0 and '판정 불가' when validRuns === 0", () => {
    const noAdvInput = makeVerdictInput({
      verdict: {
        p1ControlMode: "schedule",
        p2ControlMode: "schedule",
        nRuns: 50,
        p1Wins: 22,
        p2Wins: 18,
        draws: 10,
        invalidRuns: 0,
      },
    });
    const noAdvEl = renderCard({ input: noAdvInput });
    expect(noAdvEl.querySelector("[data-combat-advantage]")?.getAttribute("data-combat-advantage")).toBe(
      "none",
    );
    expect(noAdvEl.textContent).toContain(COMBAT_ADVANTAGE_LABELS.none);

    const undetInput = makeVerdictInput({
      verdict: {
        p1ControlMode: "schedule",
        p2ControlMode: "schedule",
        nRuns: 10,
        p1Wins: 0,
        p2Wins: 0,
        draws: 0,
        invalidRuns: 10,
      },
    });
    const undetEl = renderCard({ input: undetInput });
    expect(undetEl.querySelector('[data-combat-undetermined="1"]')).not.toBeNull();
    expect(undetEl.textContent).toContain(COMBAT_ADVANTAGE_LABELS.undetermined);
    expect(undetEl.textContent).toContain("확률 미산출");
    expect(undetEl.querySelector('[data-combat-wilson-rates="1"]')).toBeNull();
  });

  it("enforces V1 single-run separation: n=1 or manual control demotes to L1 '1회 실행. 판정이 아닙니다' with zero CIs", () => {
    // Manual control passed with phase="verdict" must be demoted to single_match
    const manualInput = makeVerdictInput({
      verdict: {
        p1ControlMode: "manual",
        p2ControlMode: "schedule",
        nRuns: 10,
        p1Wins: 7,
        p2Wins: 3,
        draws: 0,
        invalidRuns: 0,
      },
    });
    const manualEl = renderCard({ input: manualInput });
    expect(manualEl.getAttribute("data-combat-phase")).toBe("single_match");
    expect(manualEl.getAttribute("data-combat-evidence")).toBe("L1");
    expect(manualEl.textContent).toContain(COMBAT_SINGLE_RUN_LABEL);
    expect(manualEl.textContent).toContain(COMBAT_PLAY_PHYSICS_LABEL);
    expect(manualEl.textContent).not.toContain("95% Wilson CI");
    expect(manualEl.textContent).not.toContain("95% Tango CI");

    // nRuns=1 passed with phase="verdict" must also be demoted
    const singleRunInput = makeVerdictInput({
      verdict: {
        p1ControlMode: "schedule",
        p2ControlMode: "schedule",
        nRuns: 1,
        p1Wins: 1,
        p2Wins: 0,
        draws: 0,
        invalidRuns: 0,
      },
    });
    const singleEl = renderCard({ input: singleRunInput });
    expect(singleEl.getAttribute("data-combat-phase")).toBe("single_match");
    expect(singleEl.textContent).toContain(COMBAT_SINGLE_RUN_LABEL);
    expect(singleEl.querySelector('[data-combat-wilson-rates="1"]')).toBeNull();
  });

  it("detects resource budget violations in setup phase and blocks execution with explanation", () => {
    const p1 = makeSideSetup({ slot: "p1", displayName: "진영 A (p1)", totalMassKg: 190 });
    const p2 = makeSideSetup({
      slot: "p2",
      displayName: "진영 B (p2)",
      totalMassKg: 280,
      ammoCount: 25,
      breakableJointCount: 0,
    });
    const budget = {
      maxMassKg: 250,
      maxEnergyJ: 50000,
      maxAmmo: 20,
      maxHeatJ: 25000,
      heatDissipationW: 500,
      badge: "default" as const,
    };

    const violations = evaluateCombatBudgetViolations(p1, p2, budget);
    expect(violations.map((v) => v.metric)).toEqual(["mass", "ammo", "breakable_joints"]);

    const onEditBudget = vi.fn();
    const el = renderCard({
      input: {
        phase: "setup",
        planet: "earth",
        setup: {
          p1,
          p2,
          budget,
          victory: {
            breakLossThreshold: 2,
            durationLimitS: 30,
            timeoutPolicy: "draw",
            requireOpponentContact: true,
            spawnSeparationM: 12,
            faceEachOther: true,
            badge: "default",
          },
        },
      },
      onEditBudget,
    });

    expect(el.querySelector('[data-combat-budget="1"]')?.getAttribute("data-budget-blocked")).toBe(
      "true",
    );
    expect(el.textContent).toContain(COMBAT_RESULT_COPY.budgetBlockedBadge);
    expect(el.textContent).toContain("280.0 kg");
    expect(el.textContent).toContain("game_only");

    click(el.querySelector('[data-combat-ctl="edit-budget"]'));
    expect(onEditBudget).toHaveBeenCalledTimes(1);
  });

  it("exposes damage event timeline, game rule labels, assumptions, out-of-model list, and H1 PlatformTag via accordions", () => {
    const onSelectDamageEvent = vi.fn<(ev: CombatDamageEvent) => void>();
    const el = renderCard({
      input: makeVerdictInput(),
      onSelectDamageEvent,
    });

    // 1. Damage event timeline
    click(el.querySelector('[data-combat-accordion-trigger="timeline"]'));
    expect(el.querySelector('[data-combat-section="timeline"]')).not.toBeNull();
    expect(el.textContent).toContain("최초 충돌 접촉");
    expect(el.textContent).toContain("단순화 모델");
    click(el.querySelector('[data-combat-event-id="hit-break-1-810-p2-core_mount"]'));
    expect(onSelectDamageEvent).toHaveBeenCalledWith(SAMPLE_DAMAGE_EVENTS[2]);

    // 2. Game rule labels (closes timeline, only one accordion open at a time)
    click(el.querySelector('[data-combat-accordion-trigger="rules"]'));
    expect(el.querySelector('[data-combat-section="timeline"]')).toBeNull();
    expect(el.textContent).toContain(COMBAT_RESULT_COPY.armorRuleLabel);
    expect(el.textContent).toContain(COMBAT_RESULT_COPY.detectionRuleLabel);
    expect(el.textContent).toContain(COMBAT_RESULT_COPY.ballisticsRuleLabel);

    // 3. Assumptions with V5 badges
    click(el.querySelector('[data-combat-accordion-trigger="assumptions"]'));
    expect(el.textContent).toContain("진영 A 선언 발사 에너지");
    expect(el.textContent).toContain("사용자 선언");
    expect(el.textContent).toContain("인용");
    expect(el.textContent).toContain("기본값");

    // 4. Out-of-model disclosures
    click(el.querySelector('[data-combat-accordion-trigger="unseen"]'));
    for (const item of COMBAT_CORE_OUT_OF_MODEL_ITEMS) {
      expect(el.textContent).toContain(item.code);
    }

    // 5. H1 PlatformTag summary & non-comparability notice
    click(el.querySelector('[data-combat-accordion-trigger="execution"]'));
    expect(el.querySelector('[data-combat-platform-tag="1"]')).not.toBeNull();
    expect(el.textContent).toContain("linux/x86_64 · mujoco 4.0.0 · implicitfast");
    expect(el.textContent).toContain(COMBAT_RESULT_COPY.platformDisclosure);
  });

  it("uses token-only CSS (zero raw hex/rgb/rgba literals) and ships complete SC-13 design brief", () => {
    const css = readFileSync(
      resolve(STUDIO_DIR, "src", "combat", "combat-result-card.css"),
      "utf8",
    );
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssWithoutComments).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(cssWithoutComments).not.toMatch(/\brgba?\s*\(/i);
    expect(cssWithoutComments).toContain("var(--kin-color-");

    const brief = readFileSync(resolve(REPO_ROOT, "design", "briefs", "sc-13.md"), "utf8");
    for (const required of [
      "진영 배치",
      "승리 조건",
      "예산 초과",
      "1회 대결",
      "판정된 대결",
      "게임 규칙",
      "피해 이벤트 타임라인",
      COMBAT_GAME_PHYSICS_BANNER,
    ]) {
      expect(brief).toContain(required);
    }
  });
});
