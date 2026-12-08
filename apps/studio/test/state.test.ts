import { describe, expect, it } from "vitest";
import {
  createInitialShellState,
  deriveEvidenceState,
  initialStateFromSearch,
  primaryActionForMode,
  shellReducer,
} from "../src/state.ts";

describe("StudioShell state reducer", () => {
  it("starts in S1 defaults: build mode, earth, left open, right rail, timeline collapsed", () => {
    const s = createInitialShellState();
    expect(s.mode).toBe("build");
    expect(s.planet).toBe("earth");
    expect(s.leftPanelOpen).toBe(true);
    expect(s.rightPanelOpen).toBe(false);
    expect(s.timelineOpen).toBe(false);
    expect(deriveEvidenceState(s)).toEqual({ kind: "L0" });
    expect(primaryActionForMode(s.mode).label).toBe("실행하기");
  });

  it("switches modes with SC-01 panel & timeline & primary action rules", () => {
    let s = createInitialShellState();

    // build -> run: timeline opens, right panel stays collapsed without selection
    s = shellReducer(s, { type: "set_mode", mode: "run" });
    expect(s.mode).toBe("run");
    expect(s.timelineOpen).toBe(true);
    expect(s.rightPanelOpen).toBe(false);
    expect(deriveEvidenceState(s)).toEqual({ kind: "L1" });
    expect(primaryActionForMode(s.mode)).toEqual({
      label: "1회 실행",
      ctlName: "1회 실행",
      hasPlayIcon: true,
    });

    // run -> judge: timeline stays open, right panel opens to verdict view
    s = shellReducer(s, { type: "set_mode", mode: "judge" });
    expect(s.mode).toBe("judge");
    expect(s.timelineOpen).toBe(true);
    expect(s.rightPanelOpen).toBe(true);
    expect(s.rightPanelView).toBe("verdict");
    expect(deriveEvidenceState(s)).toEqual({ kind: "none", reason: "no-verdict" });
    expect(primaryActionForMode(s.mode).label).toBe("판정 실행");

    // judge -> halo: timeline stays open, right panel returns to rail
    s = shellReducer(s, { type: "set_mode", mode: "halo" });
    expect(s.mode).toBe("halo");
    expect(s.timelineOpen).toBe(true);
    expect(s.rightPanelOpen).toBe(false);
    expect(deriveEvidenceState(s)).toEqual({ kind: "none", reason: "no-verdict-single-run" });
    expect(primaryActionForMode(s.mode).label).toBe("내보내기");

    // halo -> build: timeline collapses again
    s = shellReducer(s, { type: "set_mode", mode: "build" });
    expect(s.mode).toBe("build");
    expect(s.timelineOpen).toBe(false);
    expect(s.rightPanelOpen).toBe(false);
  });

  it("toggles all three collapsible panels independently", () => {
    let s = createInitialShellState();

    s = shellReducer(s, { type: "toggle_left_panel" });
    expect(s.leftPanelOpen).toBe(false);
    s = shellReducer(s, { type: "toggle_left_panel" });
    expect(s.leftPanelOpen).toBe(true);

    s = shellReducer(s, { type: "toggle_right_panel" });
    expect(s.rightPanelOpen).toBe(true);
    expect(s.rightPanelCollapsedManually).toBe(false);
    s = shellReducer(s, { type: "toggle_right_panel" });
    expect(s.rightPanelOpen).toBe(false);
    expect(s.rightPanelCollapsedManually).toBe(true);

    s = shellReducer(s, { type: "toggle_timeline" });
    expect(s.timelineOpen).toBe(true);
    s = shellReducer(s, { type: "toggle_timeline" });
    expect(s.timelineOpen).toBe(false);
  });

  it("auto-opens inspector on part selection and respects manual collapse until next selection", () => {
    let s = createInitialShellState();
    s = shellReducer(s, { type: "select_part", partId: "chassis" });
    expect(s.rightPanelOpen).toBe(true);
    expect(s.rightPanelView).toBe("inspector");

    // Manual collapse persists across mode switch build -> run
    s = shellReducer(s, { type: "toggle_right_panel" });
    expect(s.rightPanelOpen).toBe(false);
    expect(s.rightPanelCollapsedManually).toBe(true);

    s = shellReducer(s, { type: "set_mode", mode: "run" });
    expect(s.rightPanelOpen).toBe(false);

    // Selecting another part re-opens the inspector
    s = shellReducer(s, { type: "select_part", partId: "wheel" });
    expect(s.rightPanelOpen).toBe(true);
    expect(s.rightPanelCollapsedManually).toBe(false);

    // Clearing selection collapses inspector back to rail
    s = shellReducer(s, { type: "select_part", partId: null });
    expect(s.rightPanelOpen).toBe(false);
  });

  it("invalidates verdict and shows banner on planet switch", () => {
    let s = createInitialShellState({ verdictCode: "FEASIBLE_FOUND" });
    s = shellReducer(s, { type: "set_planet", planet: "moon" });
    expect(s.planet).toBe("moon");
    expect(s.planetChangedBanner).toBe("moon");
    expect(s.verdictInvalidated).toBe(true);
    expect(s.verdictCode).toBeNull();
    expect(deriveEvidenceState(s)).toEqual({ kind: "none", reason: "invalid" });

    s = shellReducer(s, { type: "dismiss_planet_banner" });
    expect(s.planetChangedBanner).toBeNull();
  });

  it("handles transient popovers, library search, rename, and Escape close", () => {
    let s = createInitialShellState();
    s = shellReducer(s, { type: "toggle_popover", surface: "share" });
    expect(s.activePopover).toBe("share");
    s = shellReducer(s, { type: "toggle_popover", surface: "more" });
    expect(s.activePopover).toBe("more");
    s = shellReducer(s, { type: "toggle_popover", surface: "more" });
    expect(s.activePopover).toBe("none");

    s = shellReducer(s, { type: "set_library_search_open", open: true });
    s = shellReducer(s, { type: "set_library_search_query", query: "추력기" });
    expect(s.librarySearchOpen).toBe(true);
    expect(s.librarySearchQuery).toBe("추력기");

    s = shellReducer(s, { type: "close_transient" });
    expect(s.librarySearchOpen).toBe(false);
    expect(s.librarySearchQuery).toBe("");

    s = shellReducer(s, { type: "start_rename" });
    s = shellReducer(s, { type: "commit_rename", name: "  화성 로버 2  " });
    expect(s.projectName).toBe("화성 로버 2");
    expect(s.editingProjectName).toBe(false);
  });

  it("parses deterministic ?scene= query parameters", () => {
    expect(initialStateFromSearch("").mode).toBe("build");
    expect(initialStateFromSearch("?scene=s4").mode).toBe("judge");
    expect(initialStateFromSearch("?scene=s7c").leftPanelOpen).toBe(false);
    expect(initialStateFromSearch("?scene=s7c").timelineOpen).toBe(false);
    expect(initialStateFromSearch("?scene=s8").planet).toBe("moon");
  });
});
