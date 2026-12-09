import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PlatformTag } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMBAT_ADVANTAGE_LABELS,
  COMBAT_GAME_PHYSICS_BANNER,
  COMBAT_PLAY_PHYSICS_LABEL,
  COMBAT_RESULT_COPY,
  COMBAT_SINGLE_RUN_LABEL,
  type CombatDamageEvent,
} from "../src/combat/CombatResultCard.tsx";
import {
  auditCombatScreenText,
  BLOCKED_COMBAT_EXPORT_TARGETS,
  COMBAT_EXPORT_LOCK_REFUSAL,
  COMBAT_PART_EXPORT_POLICY,
  COMBAT_PLANET_BODIES,
  CombatScreen,
  CombatScreenController,
  DEFAULT_COMBAT_DESIGN_CANDIDATES,
  DEFAULT_COMBAT_RESOURCE_BUDGET,
  DEFAULT_COMBAT_VICTORY_CONFIG,
  evaluateCombatLaunchEligibility,
  guardCombatPartExport,
  type CombatDesignCandidate,
  type CombatExportGuardResult,
  type CombatRunRequest,
  type CombatScreenProps,
} from "../src/combat/CombatScreen.tsx";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");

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
    core_build: { commit: "be14596" },
    compute: {
      integrator: "implicitfast",
      timestep_s: 0.002,
      substeps_per_tick: 2,
      solver: { iterations: 50, tolerance: 1e-8 },
    },
    threads: { physics: 1, solver: 1 },
  };
}

const SAMPLE_EVENTS: readonly CombatDamageEvent[] = [
  {
    markerId: "hit-contact-100",
    kind: "first_contact",
    tick: 100,
    simTimeS: 0.2,
    recentOpponentContact: true,
    label: "최초 충돌 접촉",
    badge: "sim",
  },
  {
    markerId: "hit-ko-640",
    kind: "critical_ko_break",
    tick: 640,
    simTimeS: 1.28,
    victim: "p2",
    attacker: "p1",
    jointId: "chassis_front",
    loadN: 2150,
    thresholdN: 1400,
    overloadRatio: 2150 / 1400,
    recentOpponentContact: true,
    label: "충돌 파단 · KO 결정: P2 'chassis_front'",
    badge: "sim",
  },
];

let container: HTMLDivElement;
let root: Root;

function renderScreen(props: CombatScreenProps): HTMLElement {
  act(() => {
    root.render(createElement(CombatScreen, props));
  });
  const el = container.querySelector<HTMLElement>('[data-combat-screen="1"]');
  if (!el) throw new Error("Expected rendered CombatScreen");
  return el;
}

function click(el: Element | null): void {
  if (!el) throw new Error("Expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function setInputValue(el: HTMLInputElement | HTMLSelectElement | null, value: string): void {
  if (!el) throw new Error("Expected input/select element");
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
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

describe("CB-08b SC-13 CombatScreen — safety banner, export lock, setup/budget, and L1 vs L2 verdict", () => {
  it("renders non-removable game-physics banner across setup and result tabs with zero dismiss controls and zero primary buttons", () => {
    const controller = new CombatScreenController();
    const el = renderScreen({ controller });

    const assertBannerLocked = (): void => {
      const banner = el.querySelector('[data-combat-screen-safety-banner="1"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain(COMBAT_GAME_PHYSICS_BANNER);
      expect(banner?.getAttribute("data-locked")).toBe("true");
      expect(banner?.getAttribute("data-disableable")).toBe("false");
      expect(banner?.querySelectorAll("button, input").length).toBe(0);
      expect(el.querySelectorAll(".kin-btn--primary, [data-variant='primary']").length).toBe(0);
      expect(auditCombatScreenText(el.textContent ?? "", controller.getState())).toEqual([]);
    };

    // Setup tab
    assertBannerLocked();

    // Switch to Result tab (pre-verdict setup card)
    click(el.querySelector('[data-combat-tab-btn="result"]'));
    expect(el.getAttribute("data-combat-tab")).toBe("result");
    assertBannerLocked();
    expect(el.querySelector('[data-combat-card="1"]')).not.toBeNull();
  });

  it("enforces combat part export_policy='game_only' lock across BOM, STEP, STL, hardware spec, and kit with zero bypass", () => {
    const parts = DEFAULT_COMBAT_DESIGN_CANDIDATES[0]!.parts;
    for (const target of BLOCKED_COMBAT_EXPORT_TARGETS) {
      const res = guardCombatPartExport(parts, target);
      expect(res.allowed).toBe(false);
      expect(res.excludedPartIds).toEqual(["launcher-ke-1", "proj-sphere-1", "armor-plate-a"]);
      expect(res.exportablePartIds).toEqual(["chassis-a"]);
      expect(res.noticeKo).toBe(COMBAT_EXPORT_LOCK_REFUSAL);
    }

    // UI export check triggers blocked callback & displays verbatim refusal
    const onExportGuardBlocked = vi.fn<(r: CombatExportGuardResult) => void>();
    const el = renderScreen({ onExportGuardBlocked });

    const lockBox = el.querySelector('[data-combat-export-lock="1"]');
    expect(lockBox?.getAttribute("data-export-policy")).toBe(COMBAT_PART_EXPORT_POLICY);
    expect(lockBox?.textContent).toContain(COMBAT_EXPORT_LOCK_REFUSAL);

    click(el.querySelector('[data-combat-ctl="export-bom-guard"]'));
    expect(onExportGuardBlocked).toHaveBeenCalledTimes(1);
    expect(onExportGuardBlocked.mock.calls[0]?.[0].allowed).toBe(false);
    expect(el.querySelector('[data-combat-export-blocked-msg="1"]')?.textContent).toContain(
      COMBAT_EXPORT_LOCK_REFUSAL,
    );

    // Candidate with non-game_only combat part must block launch under safety_policy
    const badCandidate: CombatDesignCandidate = {
      ...DEFAULT_COMBAT_DESIGN_CANDIDATES[0]!,
      designId: "illegal-exportable-launcher",
      parts: [
        { partId: "bad-launcher", name: "운동에너지 발사기", role: "launcher", exportPolicy: "exportable" },
      ],
    };
    const badCtrl = new CombatScreenController({
      candidates: [badCandidate, DEFAULT_COMBAT_DESIGN_CANDIDATES[1]!],
      p1DesignId: "illegal-exportable-launcher",
    });
    const elig = badCtrl.getEligibility();
    expect(elig.canRunSinglePreview).toBe(false);
    expect(elig.canRunVerdictSeries).toBe(false);
    expect(elig.setupIssues.some((i) => i.code === "safety_policy")).toBe(true);
  });

  it("blocks BOTH 1-run preview and multi-run verdict when budget is exceeded and unblocks once budget is adjusted", () => {
    const onRunSinglePreview = vi.fn<(req: CombatRunRequest) => void>();
    const onRunVerdictSeries = vi.fn<(req: CombatRunRequest) => void>();
    const controller = new CombatScreenController({
      p1DesignId: "kinetic-rover-a",
      p2DesignId: "heavy-bumper-c", // 280 kg > 250 kg, 24 ammo > 20 ammo
    });

    const el = renderScreen({ controller, onRunSinglePreview, onRunVerdictSeries });

    const singleBtn = el.querySelector<HTMLButtonElement>('[data-combat-ctl="run-single-preview"]');
    const verdictBtn = el.querySelector<HTMLButtonElement>('[data-combat-ctl="run-verdict-series"]');
    expect(singleBtn?.disabled).toBe(true);
    expect(verdictBtn?.disabled).toBe(true);
    expect(el.querySelector('[data-combat-launch-blocker="1"]')?.textContent).toContain(
      COMBAT_RESULT_COPY.budgetBlockedBadge,
    );

    // Clicking disabled triggers emits nothing
    click(singleBtn);
    click(verdictBtn);
    expect(onRunSinglePreview).not.toHaveBeenCalled();
    expect(onRunVerdictSeries).not.toHaveBeenCalled();

    // Open budget section and see detailed violations
    click(el.querySelector('[data-combat-setup-trigger="budget"]'));
    const vioBox = el.querySelector('[data-combat-setup-budget-violations="1"]');
    expect(vioBox).not.toBeNull();
    expect(vioBox?.textContent).toContain("280.0 kg");
    expect(vioBox?.textContent).toContain("24 개");

    // Raise mass and ammo caps above heavy-bumper-c -> both buttons unblock
    setInputValue(el.querySelector<HTMLInputElement>('[data-combat-ctl="budget-mass-input"]'), "300");
    setInputValue(el.querySelector<HTMLInputElement>('[data-combat-ctl="budget-ammo-input"]'), "30");

    expect(controller.getState().budget.badge).toBe("declared");
    expect(el.querySelector('[data-combat-launch-blocker="1"]')).toBeNull();
    expect(singleBtn?.disabled).toBe(false);
    expect(verdictBtn?.disabled).toBe(false);

    // Resetting defaults brings the block back
    click(el.querySelector('[data-combat-ctl="reset-defaults"]'));
    expect(controller.getState().budget.maxMassKg).toBe(DEFAULT_COMBAT_RESOURCE_BUDGET.maxMassKg);
    expect(controller.getState().victory.durationLimitS).toBe(DEFAULT_COMBAT_VICTORY_CONFIG.durationLimitS);
    expect(singleBtn?.disabled).toBe(true);
  });

  it("distinguishes 1-run preview (L1, no CIs) from multi-run scheduled Monte Carlo verdict (L2, Wilson + Tango CIs) and blocks L2 under manual control", () => {
    const onRunSinglePreview = vi.fn<(req: CombatRunRequest) => void>();
    const onRunVerdictSeries = vi.fn<(req: CombatRunRequest) => void>();
    const onSelectDamageEvent = vi.fn<(ev: CombatDamageEvent) => void>();
    const controller = new CombatScreenController({
      p1DesignId: "kinetic-rover-a",
      p2DesignId: "kinetic-rover-b",
      verdictRunCount: 50,
    });

    const el = renderScreen({
      controller,
      onRunSinglePreview,
      onRunVerdictSeries,
      onSelectDamageEvent,
    });

    // Switch P1 to manual control -> L2 verdict trigger disabled, L1 preview allowed
    setInputValue(el.querySelector<HTMLSelectElement>('[data-combat-ctl="p1-control-select"]'), "manual");
    const singleBtn = el.querySelector<HTMLButtonElement>('[data-combat-ctl="run-single-preview"]');
    const verdictBtn = el.querySelector<HTMLButtonElement>('[data-combat-ctl="run-verdict-series"]');
    expect(singleBtn?.disabled).toBe(false);
    expect(verdictBtn?.disabled).toBe(true);
    expect(el.querySelector('[data-combat-verdict-guard="1"]')?.textContent).toContain("수동 조종");

    // Trigger 1-run preview (L1)
    click(singleBtn);
    expect(onRunSinglePreview).toHaveBeenCalledTimes(1);
    expect(onRunSinglePreview.mock.calls[0]?.[0].kind).toBe("single_preview");
    expect(onRunSinglePreview.mock.calls[0]?.[0].requestedRuns).toBe(1);
    expect(el.getAttribute("data-combat-phase")).toBe("running");

    // Complete 1-run preview -> L1 card, zero Wilson/Tango CIs
    act(() => {
      controller.completeSinglePreview({
        singleMatch: {
          matchId: "single-01",
          outcome: "p1_win",
          terminationLabel: "결합부 파단 KO",
          durationSimulatedS: 4.12,
          p1ControlMode: "manual",
          p2ControlMode: "schedule",
          p1BrokenJoints: 0,
          p2BrokenJoints: 2,
          seed: 77,
        },
        damageEvents: SAMPLE_EVENTS,
        platform: makePlatformTag(),
      });
    });

    expect(el.getAttribute("data-combat-tab")).toBe("result");
    expect(el.getAttribute("data-combat-phase")).toBe("single_match");
    expect(el.textContent).toContain(COMBAT_SINGLE_RUN_LABEL);
    expect(el.textContent).toContain(COMBAT_PLAY_PHYSICS_LABEL);
    expect(el.textContent).not.toContain("95% Wilson CI");
    expect(el.textContent).not.toContain("95% Tango CI");
    expect(auditCombatScreenText(el.textContent ?? "", controller.getState())).toEqual([]);

    // Switch back to setup, set P1 back to schedule, configure victory & run L2 verdict
    click(el.querySelector('[data-combat-tab-btn="setup"]'));
    setInputValue(el.querySelector<HTMLSelectElement>('[data-combat-ctl="p1-control-select"]'), "schedule");

    click(el.querySelector('[data-combat-setup-trigger="victory"]'));
    setInputValue(el.querySelector<HTMLInputElement>('[data-combat-ctl="break-threshold-input"]'), "3");
    setInputValue(el.querySelector<HTMLInputElement>('[data-combat-ctl="duration-limit-input"]'), "45");
    setInputValue(el.querySelector<HTMLSelectElement>('[data-combat-ctl="timeout-policy-select"]'), "fewer_breaks");
    expect(controller.getState().victory.breakLossThreshold).toBe(3);
    expect(controller.getState().victory.durationLimitS).toBe(45);
    expect(controller.getState().victory.timeoutPolicy).toBe("fewer_breaks");

    click(el.querySelector('[data-combat-ctl="run-verdict-series"]'));
    expect(onRunVerdictSeries).toHaveBeenCalledTimes(1);
    expect(onRunVerdictSeries.mock.calls[0]?.[0].kind).toBe("verdict_series");
    expect(onRunVerdictSeries.mock.calls[0]?.[0].requestedRuns).toBe(50);

    // Complete L2 verdict -> shows Wilson 95% CI, Tango 95% diff CI, game rules, assumptions, H1 platform tag
    act(() => {
      controller.completeVerdictSeries({
        verdict: {
          p1ControlMode: "schedule",
          p2ControlMode: "schedule",
          nRuns: 50,
          p1Wins: 34,
          p2Wins: 11,
          draws: 5,
          invalidRuns: 0,
          seed: 20261209,
          elapsedS: 19.8,
        },
        damageEvents: SAMPLE_EVENTS,
        platform: makePlatformTag(),
      });
    });

    expect(el.getAttribute("data-combat-phase")).toBe("verdict");
    expect(el.textContent).toContain(COMBAT_ADVANTAGE_LABELS.p1);
    expect(el.textContent).toContain("68.0%");
    expect(el.textContent).toContain("95% Wilson CI");
    expect(el.textContent).toContain("95% Tango CI");
    expect(el.textContent).toContain("실물 검증 없음");
    expect(el.textContent).toContain("(실측 0건)");
    expect(auditCombatScreenText(el.textContent ?? "", controller.getState())).toEqual([]);

    // Expand damage timeline & click event inside integrated CombatResultCard
    click(el.querySelector('[data-combat-accordion-trigger="timeline"]'));
    click(el.querySelector('[data-combat-event-id="hit-ko-640"]'));
    expect(onSelectDamageEvent).toHaveBeenCalledWith(SAMPLE_EVENTS[1]);

    // Expand game rules & assumptions accordions
    click(el.querySelector('[data-combat-accordion-trigger="rules"]'));
    expect(el.textContent).toContain(COMBAT_RESULT_COPY.armorRuleLabel);
    expect(el.textContent).toContain(COMBAT_RESULT_COPY.detectionRuleLabel);

    click(el.querySelector('[data-combat-accordion-trigger="assumptions"]'));
    expect(el.textContent).toContain("지구 지면 마찰계수");
  });

  it("invalidates an active L2 verdict whenever planet, faction, victory rules, or budget change (V1)", () => {
    const controller = new CombatScreenController({
      activeTab: "result",
      phase: "verdict",
      planet: "earth",
      verdict: {
        p1ControlMode: "schedule",
        p2ControlMode: "schedule",
        nRuns: 40,
        p1Wins: 28,
        p2Wins: 8,
        draws: 4,
        invalidRuns: 0,
      },
      platform: makePlatformTag(),
    });

    const el = renderScreen({ controller });
    expect(el.getAttribute("data-combat-phase")).toBe("verdict");

    // Switching planet from Earth to Mars immediately invalidates prior verdict
    setInputValue(el.querySelector<HTMLSelectElement>('[data-combat-ctl="planet-select"]'), "mars");
    expect(el.getAttribute("data-combat-phase")).toBe("invalid");
    expect(el.textContent).toContain(COMBAT_RESULT_COPY.invalidHeading);
    expect(el.textContent).toContain("화성");
    expect(el.textContent).toContain("이전 판정 · 무효");

    // Switching to setup tab also shows invalidation banner
    click(el.querySelector('[data-combat-tab-btn="setup"]'));
    expect(el.querySelector('[data-combat-invalidation-banner="1"]')).not.toBeNull();

    // Swapping factions updates both slots symmetrically
    const beforeP1 = controller.getState().p1DesignId;
    const beforeP2 = controller.getState().p2DesignId;
    click(el.querySelector('[data-combat-ctl="swap-factions"]'));
    expect(controller.getState().p1DesignId).toBe(beforeP2);
    expect(controller.getState().p2DesignId).toBe(beforeP1);

    // Planet bodies are loaded from data/bodies/*.json (not hardcoded)
    expect(Object.keys(COMBAT_PLANET_BODIES).sort()).toEqual(["earth", "mars", "moon"]);
    expect(COMBAT_PLANET_BODIES.earth.gravity.value).toBeGreaterThan(COMBAT_PLANET_BODIES.mars.gravity.value);
    expect(COMBAT_PLANET_BODIES.mars.gravity.value).toBeGreaterThan(COMBAT_PLANET_BODIES.moon.gravity.value);
  });

  it("handles running cancel, error recovery, and spawn-separation validation cleanly", () => {
    const onCancelRun = vi.fn();
    const controller = new CombatScreenController();
    const el = renderScreen({ controller, onCancelRun });

    // Invalid spawn separation (< 2 m) blocks launch
    setInputValue(el.querySelector<HTMLInputElement>('[data-combat-ctl="spawn-separation-input"]'), "1");
    expect(evaluateCombatLaunchEligibility(controller.getState()).canRunSinglePreview).toBe(false);
    expect(el.querySelector('[data-combat-launch-blocker="1"]')?.textContent).toContain("이격 거리");

    // Fix separation -> launch -> cancel
    setInputValue(el.querySelector<HTMLInputElement>('[data-combat-ctl="spawn-separation-input"]'), "14");
    click(el.querySelector('[data-combat-ctl="run-verdict-series"]'));
    expect(el.getAttribute("data-combat-phase")).toBe("running");

    click(el.querySelector('[data-combat-ctl="cancel-run"]'));
    expect(onCancelRun).toHaveBeenCalledTimes(1);
    expect(el.getAttribute("data-combat-phase")).toBe("setup");

    // Error state preserves design & safety banner
    act(() => {
      controller.failRun({
        code: "PVP_WORKER_TIMEOUT",
        messageKo: "대결 시뮬레이션 워커 응답이 지연되었습니다.",
      });
    });
    expect(el.getAttribute("data-combat-phase")).toBe("error");
    expect(el.textContent).toContain("PVP_WORKER_TIMEOUT");
    expect(el.textContent).toContain(COMBAT_GAME_PHYSICS_BANNER);
  });

  it("uses token-only CSS in combat-screen.css with zero raw hex/rgb/rgba literals", () => {
    const css = readFileSync(resolve(STUDIO_DIR, "src", "combat", "combat-screen.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(stripped).not.toMatch(/\brgba?\s*\(/i);
    expect(stripped).toContain("var(--kin-color-");
  });
});
