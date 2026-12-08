import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Applied, Project, RunStarted } from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyProjectChanges,
  buildPlanetSwitchRequest,
  createRecompileRunRequest,
  createSelectPlanetPublish,
  invalidationReasonFromApplied,
  isDesignPreservingPlanetSwitch,
  PLANET_SWITCH_INVALIDATION_LABEL,
  reconcileAppliedPlanetSwitch,
  resolvePlanetSwitchFromMessages,
  type PlanetSwitchHandler,
  type PlanetSwitchOutcome,
  type PlanetSwitchRequest,
} from "../src/planetSwitch.ts";
import { StudioShell } from "../src/StudioShell.tsx";
import {
  createInitialShellState,
  deriveEvidenceState,
  shellReducer,
  type ShellState,
} from "../src/state.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function loadExampleProject(): Project {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "Project.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as Project;
}

function loadExampleRunStarted(): RunStarted {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "RunStarted.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as RunStarted;
}

function makeAppliedPlanetSwitch(params: {
  readonly id: string;
  readonly revision: number;
  readonly planet: "earth" | "mars" | "moon";
  readonly verdict: "none" | "valid" | "invalid";
  readonly current: Project;
}): Applied {
  return {
    type: "applied",
    revision: params.revision,
    id: params.id,
    cause: "publish",
    origin: "mouse",
    command: { type: "select_planet", planet: params.planet },
    changes: {
      world: {
        ...params.current.world,
        planet: params.planet,
      },
    },
    verdict: params.verdict,
  };
}

function makeRunStarted(params: {
  readonly runId: string;
  readonly revision: number;
  readonly planet: "earth" | "mars" | "moon";
}): RunStarted {
  return {
    ...loadExampleRunStarted(),
    run_id: params.runId,
    revision: params.revision,
    planet: params.planet,
  };
}

describe("planet-switch protocol & state contracts (W-04a)", () => {
  it("builds a select_planet publish command without constants and preserves the design", () => {
    const project = loadExampleProject();
    const request = buildPlanetSwitchRequest({
      commandId: "cmd-planet-1",
      fromPlanet: "earth",
      toPlanet: "mars",
      baseRevision: 4,
      design: project.design,
    });

    expect(request.publish).toEqual(
      createSelectPlanetPublish({
        id: "cmd-planet-1",
        baseRevision: 4,
        planet: "mars",
        origin: "mouse",
      }),
    );
    expect(Object.keys(request.publish.command).sort()).toEqual(["planet", "type"]);
    expect(request.recompile).toEqual(
      createRecompileRunRequest({ id: "cmd-planet-1-recompile" }),
    );
    expect(request.designSnapshot).toBe(project.design);
  });

  it("applies core select_planet changes without touching Project.design and marks verdict invalid", () => {
    const project = loadExampleProject();
    const applied = makeAppliedPlanetSwitch({
      id: "cmd-planet-2",
      revision: 5,
      planet: "moon",
      verdict: "invalid",
      current: project,
    });

    expect(isDesignPreservingPlanetSwitch(applied)).toBe(true);
    expect(invalidationReasonFromApplied(applied)).toBe("planet_changed");

    const next = applyProjectChanges(project, applied.changes);
    expect(next.design).toBe(project.design);
    expect(next.world?.planet).toBe("moon");

    const reconciled = reconcileAppliedPlanetSwitch(
      {
        project,
        revision: 4,
        verdict: "valid",
        verdictCode: "FEASIBLE_FOUND",
      },
      applied,
    );
    expect(reconciled.designUnchanged).toBe(true);
    expect(reconciled.planet).toBe("moon");
    expect(reconciled.revision).toBe(5);
    expect(reconciled.verdict).toBe("invalid");
    expect(reconciled.verdictInvalidated).toBe(true);
    expect(reconciled.invalidationReason).toBe("planet_changed");
  });

  it("verifies recompile completion from core applied + run_started messages", () => {
    const project = loadExampleProject();
    const applied = makeAppliedPlanetSwitch({
      id: "cmd-planet-3",
      revision: 1,
      planet: "mars",
      verdict: "invalid",
      current: project,
    });
    const runStarted = makeRunStarted({
      runId: "cmd-planet-3-recompile",
      revision: 1,
      planet: "mars",
    });

    const resolved = resolvePlanetSwitchFromMessages({
      before: project,
      applied,
      runStarted,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.result.planet).toBe("mars");
    expect(resolved.result.revision).toBe(1);
    expect(resolved.result.verdict).toBe("invalid");
    expect(resolved.result.designUnchanged).toBe(true);
    expect(resolved.result.recompiled).toBe(true);
    expect(resolved.result.definitionHash).toBe(runStarted.definition_hash);
  });

  it("tracks reducer verdict invalidation and recompile lifecycle cleanly across planets", () => {
    let s = createInitialShellState({
      planet: "earth",
      mode: "judge",
      rightPanelOpen: true,
      rightPanelView: "verdict",
      verdictCode: "FEASIBLE_FOUND",
      verdictState: "valid",
      revision: 2,
    });
    expect(deriveEvidenceState(s)).toEqual({
      kind: "L2",
      verdict: "FEASIBLE_FOUND",
      stale: false,
    });

    // No-op switch to the same planet keeps the valid verdict intact (D5)
    expect(shellReducer(s, { type: "set_planet", planet: "earth" })).toBe(s);

    // Switching earth -> mars starts compiling and invalidates the prior verdict
    s = shellReducer(s, { type: "set_planet", planet: "mars" });
    expect(s.planet).toBe("mars");
    expect(s.previousPlanet).toBe("earth");
    expect(s.planetCompiling).toBe(true);
    expect(s.verdictState).toBe("invalid");
    expect(s.verdictInvalidated).toBe(true);
    expect(s.verdictInvalidationReason).toBe("planet_changed");
    expect(s.verdictCode).toBeNull();
    expect(s.previousVerdict).toEqual({
      code: "FEASIBLE_FOUND",
      planet: "earth",
      reason: "planet_changed",
    });
    expect(deriveEvidenceState(s)).toEqual({ kind: "none", reason: "invalid" });

    // Completing recompile clears the spinner while keeping the verdict invalid until re-judged
    s = shellReducer(s, {
      type: "planet_recompile_succeeded",
      requestId: s.planetSwitchRequestId,
      planet: "mars",
      revision: 3,
      verdictState: "invalid",
    });
    expect(s.planetCompiling).toBe(false);
    expect(s.revision).toBe(3);
    expect(s.verdictState).toBe("invalid");
    expect(s.verdictInvalidated).toBe(true);
    expect(s.verdictInvalidationReason).toBe("planet_changed");
    expect(deriveEvidenceState(s)).toEqual({ kind: "none", reason: "invalid" });
  });

  it("ignores stale recompile completions when a newer planet switch is in flight", () => {
    let s = createInitialShellState({ planet: "earth", revision: 0 });
    s = shellReducer(s, { type: "set_planet", planet: "mars" });
    const marsReqId = s.planetSwitchRequestId;
    s = shellReducer(s, { type: "set_planet", planet: "moon" });
    const moonReqId = s.planetSwitchRequestId;

    // Out-of-order completion for Mars must not overwrite Moon
    const afterStale = shellReducer(s, {
      type: "planet_recompile_succeeded",
      requestId: marsReqId,
      planet: "mars",
      revision: 1,
      verdictState: "invalid",
    });
    expect(afterStale).toBe(s);
    expect(afterStale.planet).toBe("moon");
    expect(afterStale.planetCompiling).toBe(true);

    const afterLatest = shellReducer(afterStale, {
      type: "planet_recompile_succeeded",
      requestId: moonReqId,
      planet: "moon",
      revision: 2,
      verdictState: "invalid",
    });
    expect(afterLatest.planet).toBe("moon");
    expect(afterLatest.planetCompiling).toBe(false);
    expect(afterLatest.revision).toBe(2);
  });
});

describe("planet-switch UI, recompile request, and verdict invalidation DOM (W-04a)", () => {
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

  function renderShell(props: {
    initialState?: ShellState;
    design?: Project["design"];
    onPlanetSwitch?: PlanetSwitchHandler;
  }): HTMLDivElement {
    act(() => {
      root.render(
        <StudioShell
          initialState={props.initialState}
          design={props.design}
          onPlanetSwitch={props.onPlanetSwitch}
        />,
      );
    });
    return container;
  }

  function click(el: Element | null): void {
    if (!el) throw new Error("expected clickable element");
    act(() => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("triggers select_planet + recompile with design intact and marks previous verdict '무효: 행성 변경'", async () => {
    const project = loadExampleProject();
    const designBefore = JSON.stringify(project.design);
    const seenRequests: PlanetSwitchRequest[] = [];
    const pending: Array<{
      readonly req: PlanetSwitchRequest;
      readonly resolve: (value: PlanetSwitchOutcome) => void;
    }> = [];

    const handler: PlanetSwitchHandler = (req) => {
      seenRequests.push(req);
      let resolveOutcome!: (value: PlanetSwitchOutcome) => void;
      const promise = new Promise<PlanetSwitchOutcome>((resolve) => {
        resolveOutcome = resolve;
      });
      pending.push({ req, resolve: resolveOutcome });
      return promise;
    };

    const dom = renderShell({
      initialState: createInitialShellState({
        mode: "judge",
        planet: "earth",
        revision: 3,
        rightPanelOpen: true,
        rightPanelView: "verdict",
        timelineOpen: true,
        verdictCode: "FEASIBLE_FOUND",
        verdictState: "valid",
      }),
      design: project.design,
      onPlanetSwitch: handler,
    });

    // Before switching: valid L2 verdict is displayed
    expect(dom.querySelector('[data-ctl="증거 배지"]')?.textContent).toContain("FEASIBLE_FOUND");

    const marsBtn = [
      ...dom.querySelectorAll('[role="radiogroup"][aria-label="행성"] [role="radio"]'),
    ].find((b) => b.textContent === "화성")!;

    click(marsBtn);

    // During recompile: spinner / aria-busy active, command issued with unchanged design
    expect(seenRequests).toHaveLength(1);
    const req = seenRequests[0]!;
    expect(req.publish.command).toEqual({ type: "select_planet", planet: "mars" });
    expect(req.publish.base_revision).toBe(3);
    expect(req.recompile.type).toBe("run");
    expect(req.designSnapshot).toBe(project.design);
    expect(JSON.stringify(project.design)).toBe(designBefore);

    const group = dom.querySelector('[data-ctl="행성 전환기"]');
    expect(group?.getAttribute("aria-busy")).toBe("true");
    expect(marsBtn.getAttribute("aria-checked")).toBe("true");
    expect(marsBtn.getAttribute("aria-label")).toContain("화성의 물리로 다시 컴파일하는 중입니다");

    // Verdict panel and evidence popover show explicit "무효: 행성 변경"
    const verdictPanel = dom.querySelector('[aria-label="판정"]');
    expect(verdictPanel?.textContent).toContain(PLANET_SWITCH_INVALIDATION_LABEL);
    expect(verdictPanel?.textContent).toContain("이전 판정 · 지구 · 무효: 행성 변경");
    expect(verdictPanel?.textContent).toContain("FEASIBLE_FOUND");
    expect(dom.querySelector('[data-ctl="증거 배지"]')?.textContent).toContain(
      "무효: 다시 판정해야 합니다",
    );

    // Resolve recompile from core: aria-busy clears, verdict stays invalidated
    await act(async () => {
      const item = pending[0]!;
      const applied = makeAppliedPlanetSwitch({
        id: item.req.commandId,
        revision: item.req.baseRevision + 1,
        planet: item.req.toPlanet,
        verdict: "invalid",
        current: project,
      });
      const runStarted = makeRunStarted({
        runId: item.req.recompile.id,
        revision: applied.revision,
        planet: item.req.toPlanet,
      });
      item.resolve(
        resolvePlanetSwitchFromMessages({
          before: project,
          applied,
          runStarted,
        }),
      );
      await Promise.resolve();
    });

    expect(group?.getAttribute("aria-busy")).toBeNull();
    expect(dom.querySelector('[aria-label="판정"]')?.textContent).toContain(
      PLANET_SWITCH_INVALIDATION_LABEL,
    );

    // Opening evidence popover also displays "무효: 행성 변경"
    click(dom.querySelector('[data-ctl="증거 배지"]'));
    const popover = dom.querySelector('[role="dialog"][aria-label="증거 근거"]');
    expect(popover?.textContent).toContain(PLANET_SWITCH_INVALIDATION_LABEL);
  });

  it("restores the prior planet and displays rejection reason if core recompile fails", async () => {
    const project = loadExampleProject();
    const handler: PlanetSwitchHandler = () => ({
      ok: false,
      reasons: [{ code: "invalid_project", message: "missing wheel definition" }],
    });

    const dom = renderShell({
      initialState: createInitialShellState({
        planet: "earth",
        revision: 1,
      }),
      design: project.design,
      onPlanetSwitch: handler,
    });

    const moonBtn = [
      ...dom.querySelectorAll('[role="radiogroup"][aria-label="행성"] [role="radio"]'),
    ].find((b) => b.textContent === "달")!;

    await act(async () => {
      moonBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    const earthBtn = [
      ...dom.querySelectorAll('[role="radiogroup"][aria-label="행성"] [role="radio"]'),
    ].find((b) => b.textContent === "지구")!;
    expect(earthBtn.getAttribute("aria-checked")).toBe("true");
    expect(dom.querySelector('[data-ctl="행성 전환기"]')?.getAttribute("aria-busy")).toBeNull();
    expect(dom.textContent).toContain("행성 전환 재컴파일에 실패했습니다: missing wheel definition");
  });
});
