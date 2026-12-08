import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StudioShell } from "../src/StudioShell.tsx";
import { createInitialShellState, type ShellState } from "../src/state.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let container: HTMLDivElement;
let root: Root;

function renderShell(initialState?: ShellState): HTMLDivElement {
  act(() => {
    root.render(<StudioShell initialState={initialState} />);
  });
  return container;
}

function click(el: Element | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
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

describe("StudioShell SC-01 DOM & interaction contract", () => {
  it("renders S1 with exactly the 14 persistent controls, 1 primary button, and L3 honesty line", () => {
    const dom = renderShell();

    const persistentControls = [...dom.querySelectorAll("[data-ctl]")].filter(
      (el) => !el.closest("[data-transient]"),
    );
    const names = persistentControls.map((el) => el.getAttribute("data-ctl"));
    expect(names).toEqual([
      "프로젝트 이름",
      "행성 전환기",
      "모드 전환기",
      "증거 배지",
      "실행하기",
      "공유",
      "더보기",
      "라이브러리 접기",
      "라이브러리 탭",
      "부품 목록",
      "인스펙터 펼치기",
      "마이크",
      "에이전트 입력창",
      "타임라인 펼치기",
    ]);
    expect(names.length).toBe(14);

    // Exactly one primary button
    const primaries = dom.querySelectorAll('[data-primary="1"]');
    expect(primaries.length).toBe(1);
    expect(primaries[0]?.textContent).toBe("실행하기");

    // Viewport placeholder & honesty indicators
    expect(dom.textContent).toContain("3D 뷰포트 · 코드 프로토타입으로 검증");
    expect(dom.textContent).toContain("조립 중에는 물리가 꺼져 있습니다");
    expect(dom.textContent).toContain("L3실물 검증 없음");
  });

  it("collapses and expands all three panels (library, inspector, timeline)", () => {
    const dom = renderShell();

    // Left panel: open -> collapsed rail -> open
    expect(dom.querySelector('[data-ctl="라이브러리 접기"]')).not.toBeNull();
    click(dom.querySelector('[data-ctl="라이브러리 접기"]'));
    expect(dom.querySelector('[data-ctl="라이브러리 펼치기"]')).not.toBeNull();
    expect(dom.querySelector('[data-ctl="부품 목록"]')).toBeNull();
    click(dom.querySelector('[data-ctl="라이브러리 펼치기"]'));
    expect(dom.querySelector('[data-ctl="부품 목록"]')).not.toBeNull();

    // Right panel: rail -> open -> rail
    expect(dom.querySelector('[data-ctl="인스펙터 펼치기"]')).not.toBeNull();
    click(dom.querySelector('[data-ctl="인스펙터 펼치기"]'));
    expect(dom.querySelector('[data-ctl="인스펙터 접기"]')).not.toBeNull();
    click(dom.querySelector('[data-ctl="인스펙터 접기"]'));
    expect(dom.querySelector('[data-ctl="인스펙터 펼치기"]')).not.toBeNull();

    // Bottom timeline: collapsed -> expanded -> collapsed
    expect(dom.querySelector('[data-ctl="타임라인 펼치기"]')).not.toBeNull();
    click(dom.querySelector('[data-ctl="타임라인 펼치기"]'));
    expect(dom.querySelector('[data-ctl="타임라인 접기"]')).not.toBeNull();
    click(dom.querySelector('[data-ctl="타임라인 접기"]'));
    expect(dom.querySelector('[data-ctl="타임라인 펼치기"]')).not.toBeNull();
  });

  it("switches modes and preserves single primary button + L1/L3 honesty text", () => {
    const dom = renderShell();
    const tab = (label: string): Element =>
      [...dom.querySelectorAll('[role="tablist"][aria-label="모드"] [role="tab"]')].find(
        (b) => b.textContent === label,
      )!;

    // Run mode
    click(tab("실행"));
    expect(dom.querySelectorAll('[data-primary="1"]').length).toBe(1);
    expect(dom.querySelector('[data-primary="1"]')?.textContent).toBe("1회 실행");
    expect(dom.querySelector('[data-ctl="증거 배지"]')?.textContent).toContain(
      "1회 실행. 판정이 아닙니다",
    );
    expect(dom.querySelector('[data-ctl="타임라인 접기"]')).not.toBeNull();

    // Collapsing timeline in run mode MUST keep L1 phrase and L3 line visible (brief 0절 #6)
    click(dom.querySelector('[data-ctl="타임라인 접기"]'));
    const timeline = dom.querySelector('[aria-label="타임라인"]');
    expect(timeline?.textContent).toContain("1회 실행. 판정이 아닙니다");
    expect(timeline?.textContent).toContain("L3실물 검증 없음");

    // Judge mode (no verdict -> never shows fake probability)
    click(tab("판정"));
    expect(dom.querySelectorAll('[data-primary="1"]').length).toBe(1);
    expect(dom.querySelector('[data-primary="1"]')?.textContent).toBe("판정 실행");
    expect(dom.querySelector('[data-ctl="증거 배지"]')?.textContent).toContain("판정 없음");
    expect(dom.querySelector('[aria-label="판정"]')?.textContent).toContain("판정 없음");
    expect(dom.textContent).not.toContain("p_success");

    // Halo mode
    click(tab("Halo"));
    expect(dom.querySelectorAll('[data-primary="1"]').length).toBe(1);
    expect(dom.querySelector('[data-primary="1"]')?.textContent).toBe("내보내기");
    expect(dom.querySelector("main")?.textContent).toContain("판정 없음: 1회 실행");
    expect(dom.querySelector('[data-ctl="인스펙터 펼치기"]')).not.toBeNull();
  });

  it("switches planet, invalidates evidence, and dismisses the banner", () => {
    const dom = renderShell();
    const moonBtn = [...dom.querySelectorAll('[role="radiogroup"][aria-label="행성"] [role="radio"]')].find(
      (b) => b.textContent === "달",
    )!;
    click(moonBtn);
    expect(moonBtn.getAttribute("aria-checked")).toBe("true");
    expect(dom.querySelector('[data-ctl="증거 배지"]')?.textContent).toContain(
      "무효: 다시 판정해야 합니다",
    );
    expect(dom.textContent).toContain("달로 바꿨습니다. 이전 판정은 무효입니다. 다시 판정해야 합니다");

    click(dom.querySelector('[data-ctl="안내 닫기"]'));
    expect(dom.querySelector('[data-ctl="안내 닫기"]')).toBeNull();
  });

  it("opens and closes progressive-disclosure popovers and library search via click and Escape", () => {
    const dom = renderShell();

    // Evidence popover
    click(dom.querySelector('[data-ctl="증거 배지"]'));
    expect(dom.querySelector('[role="dialog"][aria-label="증거 근거"]')).not.toBeNull();

    // Share popover replaces evidence popover
    click(dom.querySelector('[data-ctl="공유"]'));
    expect(dom.querySelector('[role="dialog"][aria-label="증거 근거"]')).toBeNull();
    expect(dom.querySelector('[role="dialog"][aria-label="공유"]')).not.toBeNull();

    // More menu replaces share popover
    click(dom.querySelector('[data-ctl="더보기"]'));
    expect(dom.querySelector('[role="menu"][aria-label="더보기"]')).not.toBeNull();

    // Escape closes transient overlays
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(dom.querySelector('[role="menu"][aria-label="더보기"]')).toBeNull();

    // '/' shortcut opens library search
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    expect(dom.querySelector('[data-ctl="부품 검색"]')).not.toBeNull();
  });

  it("keeps primary button disabled with an overlay reason tooltip when engine is offline (S9)", () => {
    const dom = renderShell(
      createInitialShellState({
        mode: "judge",
        engineOnline: false,
        rightPanelOpen: true,
        rightPanelView: "verdict",
        timelineOpen: true,
      }),
    );

    const primary = dom.querySelector('[data-primary="1"]');
    expect(primary?.getAttribute("aria-disabled")).toBe("true");
    expect(dom.querySelector("#studio-primary-why")?.textContent).toBe(
      "엔진에 연결되어야 실행할 수 있습니다",
    );
    expect(dom.textContent).toContain("엔진 연결 끊김");

    // Reconnect re-enables the primary action
    click(dom.querySelector('[data-ctl="다시 연결"]'));
    expect(dom.querySelector('[data-primary="1"]')?.getAttribute("aria-disabled")).toBeNull();
  });

  it("uses design tokens exclusively in shell.css (no colour hex literals or danger token)", () => {
    const css = readFileSync(join(STUDIO_DIR, "src", "shell.css"), "utf8");
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
    expect(css).not.toContain("color-status-danger");
  });
});
