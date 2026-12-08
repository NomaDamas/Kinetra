import type { VerdictState } from "@kinetra/schemas";
import type { L2Verdict } from "@kinetra/ui";

export const PLANETS = ["earth", "mars", "moon"] as const;
export type PlanetId = (typeof PLANETS)[number];

export const PLANET_LABELS: Readonly<Record<PlanetId, string>> = {
  earth: "지구",
  mars: "화성",
  moon: "달",
};

export const STUDIO_MODES = ["build", "run", "judge", "halo"] as const;
export type StudioMode = (typeof STUDIO_MODES)[number];

export const MODE_LABELS: Readonly<Record<StudioMode, string>> = {
  build: "조립",
  run: "실행",
  judge: "판정",
  halo: "Halo",
};

export const LIBRARY_TABS = ["catalog", "mine"] as const;
export type LibraryTab = (typeof LIBRARY_TABS)[number];

export type TransientSurface = "none" | "evidence" | "share" | "more";

export type VerdictInvalidationReason = "planet_changed" | "design_changed";

export interface PreviousVerdictRecord {
  readonly code: L2Verdict;
  readonly planet: PlanetId;
  readonly reason: VerdictInvalidationReason;
}

export interface CatalogPart {
  readonly id: string;
  readonly name: string;
  readonly summary?: string;
  readonly citedSpec?: {
    readonly label: string;
    readonly value: string;
    readonly unit: string;
  };
}

/** Parts shown in the SC-01 shell catalog placeholder (brief 5.1 & 7절; full catalog is SC-05). */
export const SHELL_CATALOG_PARTS: readonly CatalogPart[] = [
  { id: "chassis", name: "차체", summary: "몸체 · 다른 부품을 붙이는 바탕" },
  { id: "wheel", name: "바퀴", summary: "굴림 부품 · 모터에 잇는다" },
  {
    id: "cold-gas-thruster",
    name: "냉가스 추력기",
    citedSpec: { label: "최대 추력", value: "8.9", unit: "N" },
  },
  { id: "beam", name: "빔", summary: "구조 부품 · 부품 사이를 잇는다" },
  { id: "motor", name: "모터", summary: "구동 부품 · 바퀴를 돌린다" },
  { id: "ramp", name: "점프대", summary: "지형 부품 · 평지에 놓는다" },
];

export type ShellEvidenceState =
  | { readonly kind: "L0" }
  | { readonly kind: "L1" }
  | { readonly kind: "L2"; readonly verdict: L2Verdict; readonly stale?: boolean }
  | { readonly kind: "none"; readonly reason: "no-verdict" | "no-verdict-single-run" | "invalid" };

export interface ShellState {
  readonly projectName: string;
  readonly editingProjectName: boolean;
  readonly revision: number;
  readonly planet: PlanetId;
  readonly previousPlanet: PlanetId | null;
  readonly planetChangedBanner: PlanetId | null;
  readonly planetCompiling: boolean;
  readonly planetCompileError: string | null;
  readonly planetSwitchRequestId: number;
  readonly verdictState: VerdictState;
  readonly verdictInvalidated: boolean;
  readonly verdictInvalidationReason: VerdictInvalidationReason | null;
  readonly previousVerdict: PreviousVerdictRecord | null;
  readonly mode: StudioMode;
  readonly engineOnline: boolean;
  readonly leftPanelOpen: boolean;
  readonly rightPanelOpen: boolean;
  readonly rightPanelCollapsedManually: boolean;
  readonly rightPanelView: "inspector" | "verdict";
  readonly timelineOpen: boolean;
  readonly libraryTab: LibraryTab;
  readonly librarySearchOpen: boolean;
  readonly librarySearchQuery: string;
  readonly selectedPartId: string | null;
  readonly activePopover: TransientSurface;
  readonly proposalPlaceholderOpen: boolean;
  readonly agentInput: string;
  readonly hasRunSample: boolean;
  readonly verdictCode: L2Verdict | null;
}

export function createInitialShellState(overrides: Partial<ShellState> = {}): ShellState {
  const verdictInvalidated = overrides.verdictInvalidated ?? false;
  const verdictCode = overrides.verdictCode ?? null;
  const derivedVerdictState: VerdictState =
    overrides.verdictState ??
    (verdictInvalidated ? "invalid" : verdictCode !== null ? "valid" : "none");

  return {
    projectName: "점프대 시험 1",
    editingProjectName: false,
    revision: 0,
    planet: "earth",
    previousPlanet: null,
    planetChangedBanner: null,
    planetCompiling: false,
    planetCompileError: null,
    planetSwitchRequestId: 0,
    verdictState: derivedVerdictState,
    verdictInvalidated,
    verdictInvalidationReason: overrides.verdictInvalidationReason ?? null,
    previousVerdict: overrides.previousVerdict ?? null,
    mode: "build",
    engineOnline: true,
    leftPanelOpen: true,
    rightPanelOpen: false,
    rightPanelCollapsedManually: false,
    rightPanelView: "inspector",
    timelineOpen: false,
    libraryTab: "catalog",
    librarySearchOpen: false,
    librarySearchQuery: "",
    selectedPartId: null,
    activePopover: "none",
    proposalPlaceholderOpen: false,
    agentInput: "",
    hasRunSample: false,
    verdictCode,
    ...overrides,
  };
}

export type ShellAction =
  | { readonly type: "set_mode"; readonly mode: StudioMode }
  | { readonly type: "set_planet"; readonly planet: PlanetId; readonly compiling?: boolean }
  | {
      readonly type: "planet_recompile_succeeded";
      readonly requestId: number;
      readonly planet: PlanetId;
      readonly revision: number;
      readonly verdictState?: VerdictState;
    }
  | {
      readonly type: "planet_recompile_failed";
      readonly requestId: number;
      readonly restorePlanet: PlanetId;
      readonly message: string;
    }
  | { readonly type: "dismiss_planet_banner" }
  | { readonly type: "toggle_left_panel" }
  | { readonly type: "toggle_right_panel" }
  | { readonly type: "toggle_timeline" }
  | { readonly type: "set_library_tab"; readonly tab: LibraryTab }
  | { readonly type: "set_library_search_open"; readonly open: boolean }
  | { readonly type: "set_library_search_query"; readonly query: string }
  | { readonly type: "select_part"; readonly partId: string | null }
  | { readonly type: "toggle_popover"; readonly surface: Exclude<TransientSurface, "none"> }
  | { readonly type: "close_transient" }
  | { readonly type: "open_verdict_panel" }
  | { readonly type: "start_rename" }
  | { readonly type: "commit_rename"; readonly name: string }
  | { readonly type: "cancel_rename" }
  | { readonly type: "set_agent_input"; readonly value: string }
  | { readonly type: "set_engine_online"; readonly online: boolean }
  | { readonly type: "set_proposal_placeholder"; readonly open: boolean };

export function shellReducer(state: ShellState, action: ShellAction): ShellState {
  switch (action.type) {
    case "set_mode": {
      if (action.mode === state.mode) return state;
      const mode = action.mode;
      const timelineOpen = mode !== "build";
      let rightPanelOpen = state.rightPanelOpen;
      let rightPanelView = state.rightPanelView;

      if (mode === "build") {
        rightPanelView = "inspector";
        rightPanelOpen = state.selectedPartId !== null && !state.rightPanelCollapsedManually;
      } else if (mode === "run") {
        rightPanelView = "inspector";
        rightPanelOpen = state.selectedPartId !== null && !state.rightPanelCollapsedManually;
      } else if (mode === "judge") {
        rightPanelView = "verdict";
        rightPanelOpen = true;
      } else if (mode === "halo") {
        rightPanelView = "inspector";
        rightPanelOpen = false;
      }

      return {
        ...state,
        mode,
        timelineOpen,
        rightPanelOpen,
        rightPanelView,
        activePopover: "none",
      };
    }

    case "set_planet": {
      if (action.planet === state.planet) return state;
      const previousVerdict: PreviousVerdictRecord | null =
        state.verdictCode !== null
          ? {
              code: state.verdictCode,
              planet: state.planet,
              reason: "planet_changed",
            }
          : state.previousVerdict;

      return {
        ...state,
        planet: action.planet,
        previousPlanet: state.planet,
        planetChangedBanner: action.planet,
        planetCompiling: action.compiling ?? true,
        planetCompileError: null,
        planetSwitchRequestId: state.planetSwitchRequestId + 1,
        verdictState: "invalid",
        verdictInvalidated: true,
        verdictInvalidationReason: "planet_changed",
        previousVerdict,
        verdictCode: null,
        activePopover: "none",
      };
    }

    case "planet_recompile_succeeded": {
      if (action.requestId !== state.planetSwitchRequestId) return state;
      const nextVerdictState = action.verdictState ?? state.verdictState;
      const invalidated = nextVerdictState === "invalid" || state.verdictInvalidated;
      return {
        ...state,
        planet: action.planet,
        revision: action.revision,
        planetCompiling: false,
        planetCompileError: null,
        verdictState: invalidated ? "invalid" : nextVerdictState,
        verdictInvalidated: invalidated,
        verdictInvalidationReason: invalidated
          ? (state.verdictInvalidationReason ?? "planet_changed")
          : null,
      };
    }

    case "planet_recompile_failed": {
      if (action.requestId !== state.planetSwitchRequestId) return state;
      return {
        ...state,
        planet: action.restorePlanet,
        planetCompiling: false,
        planetCompileError: action.message,
      };
    }

    case "dismiss_planet_banner":
      return { ...state, planetChangedBanner: null, planetCompileError: null };

    case "toggle_left_panel":
      return { ...state, leftPanelOpen: !state.leftPanelOpen };

    case "toggle_right_panel": {
      const nextOpen = !state.rightPanelOpen;
      return {
        ...state,
        rightPanelOpen: nextOpen,
        rightPanelCollapsedManually: !nextOpen,
      };
    }

    case "toggle_timeline":
      return { ...state, timelineOpen: !state.timelineOpen };

    case "set_library_tab":
      return { ...state, libraryTab: action.tab };

    case "set_library_search_open":
      return {
        ...state,
        librarySearchOpen: action.open,
        librarySearchQuery: action.open ? state.librarySearchQuery : "",
      };

    case "set_library_search_query":
      return { ...state, librarySearchQuery: action.query };

    case "select_part": {
      const selectedPartId = action.partId;
      if (selectedPartId === null) {
        return {
          ...state,
          selectedPartId: null,
          rightPanelOpen: state.mode === "judge" ? state.rightPanelOpen : false,
        };
      }
      const autoOpenInspector = state.mode === "build" || state.mode === "run";
      return {
        ...state,
        selectedPartId,
        rightPanelView: autoOpenInspector ? "inspector" : state.rightPanelView,
        rightPanelOpen: autoOpenInspector ? true : state.rightPanelOpen,
        rightPanelCollapsedManually: autoOpenInspector ? false : state.rightPanelCollapsedManually,
      };
    }

    case "toggle_popover":
      return {
        ...state,
        activePopover: state.activePopover === action.surface ? "none" : action.surface,
      };

    case "close_transient":
      return {
        ...state,
        activePopover: "none",
        librarySearchOpen: false,
        librarySearchQuery: "",
        proposalPlaceholderOpen: false,
        editingProjectName: false,
      };

    case "open_verdict_panel":
      return {
        ...state,
        rightPanelView: "verdict",
        rightPanelOpen: true,
        rightPanelCollapsedManually: false,
      };

    case "start_rename":
      return { ...state, editingProjectName: true, activePopover: "none" };

    case "commit_rename": {
      const trimmed = action.name.trim();
      return {
        ...state,
        projectName: trimmed.length > 0 ? trimmed : state.projectName,
        editingProjectName: false,
      };
    }

    case "cancel_rename":
      return { ...state, editingProjectName: false };

    case "set_agent_input":
      return { ...state, agentInput: action.value };

    case "set_engine_online":
      return { ...state, engineOnline: action.online };

    case "set_proposal_placeholder":
      return { ...state, proposalPlaceholderOpen: action.open };
  }
}

export function deriveEvidenceState(state: ShellState): ShellEvidenceState {
  if (state.verdictInvalidated && state.mode === "build") {
    return { kind: "none", reason: "invalid" };
  }
  switch (state.mode) {
    case "build":
      return { kind: "L0" };
    case "run":
      return { kind: "L1" };
    case "judge":
      if (state.verdictCode && !state.verdictInvalidated) {
        return { kind: "L2", verdict: state.verdictCode, stale: !state.engineOnline };
      }
      return { kind: "none", reason: state.verdictInvalidated ? "invalid" : "no-verdict" };
    case "halo":
      if (state.verdictCode && !state.verdictInvalidated) {
        return { kind: "L2", verdict: state.verdictCode, stale: !state.engineOnline };
      }
      return { kind: "none", reason: "no-verdict-single-run" };
  }
}

export interface PrimaryActionSpec {
  readonly label: string;
  readonly ctlName: string;
  readonly hasPlayIcon: boolean;
}

export function primaryActionForMode(mode: StudioMode): PrimaryActionSpec {
  switch (mode) {
    case "build":
      return { label: "실행하기", ctlName: "실행하기", hasPlayIcon: false };
    case "run":
      return { label: "1회 실행", ctlName: "1회 실행", hasPlayIcon: true };
    case "judge":
      return { label: "판정 실행", ctlName: "판정 실행", hasPlayIcon: false };
    case "halo":
      return { label: "내보내기", ctlName: "내보내기", hasPlayIcon: false };
  }
}

/** Parse optional `?scene=` query string for deterministic visual comparison against SC-01 artboards. */
export function initialStateFromSearch(search: string): ShellState {
  const params = new URLSearchParams(search);
  const scene = params.get("scene");
  switch (scene) {
    case "s2":
      return createInitialShellState({
        selectedPartId: "chassis",
        rightPanelOpen: true,
        rightPanelView: "inspector",
      });
    case "s3":
      return createInitialShellState({
        mode: "run",
        selectedPartId: "chassis",
        rightPanelOpen: true,
        rightPanelView: "inspector",
        timelineOpen: true,
        hasRunSample: true,
      });
    case "s4":
      return createInitialShellState({
        mode: "judge",
        rightPanelOpen: true,
        rightPanelView: "verdict",
        timelineOpen: true,
      });
    case "s6":
      return createInitialShellState({
        mode: "halo",
        rightPanelOpen: false,
        timelineOpen: true,
        hasRunSample: true,
      });
    case "s7a":
      return createInitialShellState({
        mode: "run",
        leftPanelOpen: false,
        rightPanelOpen: false,
        timelineOpen: true,
        hasRunSample: true,
      });
    case "s7b":
      return createInitialShellState({
        mode: "run",
        leftPanelOpen: false,
        selectedPartId: "chassis",
        rightPanelOpen: true,
        rightPanelView: "inspector",
        timelineOpen: true,
        hasRunSample: true,
      });
    case "s7c":
      return createInitialShellState({
        mode: "run",
        leftPanelOpen: false,
        rightPanelOpen: false,
        timelineOpen: false,
        hasRunSample: true,
      });
    case "s8":
      return createInitialShellState({
        planet: "moon",
        planetChangedBanner: "moon",
        planetCompiling: true,
        verdictInvalidated: true,
      });
    case "s9":
      return createInitialShellState({
        mode: "judge",
        engineOnline: false,
        rightPanelOpen: true,
        rightPanelView: "verdict",
        timelineOpen: true,
      });
    default:
      return createInitialShellState();
  }
}
