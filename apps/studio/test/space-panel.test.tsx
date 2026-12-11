import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SPACE_COMPARE_FIXTURES,
  FORBIDDEN_SPACE_COPY_TERMS,
  formatSpecValue,
  SpacePanel,
} from "../src/space/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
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

describe("SpacePanel React component (SP-05)", () => {
  it("renders 3 SC-10 templates, 5 parts, launch HUD, orbit view, 3-planet compare table, model limits, and L1/L3 badges", () => {
    act(() => {
      root.render(createElement(SpacePanel, { initialTemplateId: "water-rocket", initialPlanet: "earth" }));
    });

    expect(container.querySelector('[data-testid="space-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="space-template-water-rocket"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="space-template-model-rocket"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="space-template-two-stage-launcher"]')).not.toBeNull();

    for (const kind of ["bottle_tank", "nozzle", "fins", "nose_cone", "stage_coupler"]) {
      expect(container.querySelector(`[data-testid="space-part-${kind}"]`)).not.toBeNull();
    }

    for (const metric of ["altitude", "speed", "mass", "twr", "thrust", "drag"]) {
      expect(container.querySelector(`[data-testid="hud-metric-${metric}"]`)).not.toBeNull();
    }

    expect(container.querySelector('[data-testid="space-b13-b14-overlay"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="space-orbit-svg"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="compare-row-earth"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="compare-row-mars"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="compare-row-moon"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="space-model-limits"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="space-l3-footer"]')).not.toBeNull();

    const text = container.textContent ?? "";
    expect(text).toContain("1회 실행. 판정이 아닙니다");
    expect(text).toContain("L3 실물 검증 없음");
    for (const forbidden of FORBIDDEN_SPACE_COPY_TERMS) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("switches templates and planets, updates 2-stage HUD and orbit regime, and opens evidence popover on ValueBadge click", () => {
    const onSelectTemplate = vi.fn();
    act(() => {
      root.render(
        createElement(SpacePanel, {
          initialTemplateId: "water-rocket",
          onSelectStartTemplate: onSelectTemplate,
        }),
      );
    });

    const twoStageBtn = container.querySelector(
      '[data-testid="space-template-two-stage-launcher"]',
    ) as HTMLButtonElement;
    act(() => {
      twoStageBtn.click();
    });

    expect(onSelectTemplate).toHaveBeenCalledWith("two-stage-launcher", "earth");
    expect(container.querySelector('[data-testid="stage-row-stage-1-booster"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="stage-row-stage-2-upper"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="space-orbit-regime"]')?.textContent).toContain(
      "안정 폐궤도",
    );

    const marsBtn = container.querySelector('[data-testid="space-planet-mars"]') as HTMLButtonElement;
    act(() => {
      marsBtn.click();
    });
    expect(container.querySelector('[data-testid="space-orbit-regime"]')?.textContent).toContain(
      "탈출 궤적",
    );

    // Clicking any ValueBadge opens the V5 provenance evidence popover
    const firstBadge = container.querySelector(".kin-value-badge") as HTMLButtonElement;
    expect(firstBadge).not.toBeNull();
    act(() => {
      firstBadge.click();
    });
    expect(container.querySelector('[data-testid="space-evidence-popover"]')).not.toBeNull();
    const closeBtn = container.querySelector('[data-testid="space-evidence-close"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });
    expect(container.querySelector('[data-testid="space-evidence-popover"]')).toBeNull();
  });

  it("rejects weapon-named input via client CB-03 guard and surfaces server guard errors", async () => {
    const onServerLaunch = vi
      .fn()
      .mockRejectedValueOnce(new Error("CB-03 서버 가드 거부: 허용되지 않는 입력"))
      .mockResolvedValueOnce(DEFAULT_SPACE_COMPARE_FIXTURES["model-rocket"].planets.earth);

    act(() => {
      root.render(
        createElement(SpacePanel, {
          initialTemplateId: "model-rocket",
          onServerLaunch,
        }),
      );
    });

    const nameInput = container.querySelector(
      '[data-testid="space-vehicle-name-input"]',
    ) as HTMLInputElement;
    const launchBtn = container.querySelector(
      '[data-testid="space-launch-toggle"]',
    ) as HTMLButtonElement;

    act(() => {
      setInputValue(nameInput, "HIMARS-Test");
    });
    expect(container.querySelector('[data-testid="space-safety-error"]')).not.toBeNull();
    expect(launchBtn.disabled).toBe(true);
    expect(onServerLaunch).not.toHaveBeenCalled();

    // Korean missile name also rejected
    act(() => {
      setInputValue(nameInput, "미사일 로켓런처");
    });
    expect(container.querySelector('[data-testid="space-safety-error"]')).not.toBeNull();
    expect(launchBtn.disabled).toBe(true);

    // Valid educational name re-enables launch and invokes server callback
    act(() => {
      setInputValue(nameInput, "교육용 C급 로켓");
    });
    expect(container.querySelector('[data-testid="space-safety-error"]')).toBeNull();
    expect(launchBtn.disabled).toBe(false);

    await act(async () => {
      launchBtn.click();
      await Promise.resolve();
    });
    expect(onServerLaunch).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="space-server-error"]')?.textContent).toContain(
      "CB-03 서버 가드 거부",
    );
  });

  it("supports scrubbing time and switching warp rates", () => {
    act(() => {
      root.render(createElement(SpacePanel, { initialTemplateId: "two-stage-launcher" }));
    });

    const scrubber = container.querySelector(
      '[data-testid="space-time-scrubber"]',
    ) as HTMLInputElement;
    act(() => {
      setInputValue(scrubber, "200");
    });
    expect(container.querySelector('[data-testid="space-time-readout"]')?.textContent).toContain(
      "T+200.00 s",
    );

    const warp10 = container.querySelector('[data-testid="space-warp-10"]') as HTMLButtonElement;
    act(() => {
      warp10.click();
    });
    expect(warp10.getAttribute("aria-pressed")).toBe("true");
  });

  it("formats part spec values cleanly without raw floating-point noise (SP-05a)", () => {
    expect(formatSpecValue(2)).toBe("2");
    expect(formatSpecValue(4)).toBe("4");
    expect(formatSpecValue(3.0)).toBe("3");
    expect(formatSpecValue(8.896443230521)).toBe("8.90");
    expect(formatSpecValue(0.022)).toBe("0.022");
    expect(formatSpecValue(0.06)).toBe("0.06");
    expect(formatSpecValue(0.12)).toBe("0.12");
    expect(formatSpecValue(0.012110916279000001)).toBe("0.01211");

    act(() => {
      root.render(createElement(SpacePanel, { initialTemplateId: "water-rocket" }));
    });
    const nozzleSpecText =
      container.querySelector('[data-testid="space-part-nozzle"]')?.textContent ?? "";
    expect(nozzleSpecText).toContain("8.90 N");
    expect(nozzleSpecText).not.toContain("8.896443230521");
    expect(nozzleSpecText).toContain("0.022 m");
  });
});
