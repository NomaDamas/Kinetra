import type {
  Badge,
  BodyPose,
  BodyRef,
  Frame,
  Project,
  Quaternion,
  RunEnd,
  RunKind,
  RunRequest,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import {
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  type DesignDriftReport,
  type ResolvedInstancePose,
} from "../../modes/contract.ts";
import {
  L3_HONESTY_LABEL,
  type CoreRealtimeRatioState,
  type TimelineCapabilities,
  type TimelinePlaybackStatus,
  type TimelineRunStatus,
  type TimelineState,
} from "../../timeline/contract.ts";
import type {
  XRPoseTransform,
  XRQuaternionTuple,
  XRSessionPhase,
  XRVector3Tuple,
} from "../contract.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";

/**
 * WebXR Spatial Run View & Replay Contract (`XR-05`, Issue #220).
 *
 * Authority:
 * - Issue #220 `[XR-05] XR 실행 보기` (Epic XR, S1-W11; depends on XR-01a #204 & X-02b #129).
 * - `design/briefs/sc-11.md` (S10 실행 보기 L1, §0, §2.1, §3, §4, §6).
 * - `docs/plan/values.md`:
 *   - V1 정직한 판정: single preview run is strictly L1 (`"1회 실행. 판정이 아닙니다"` /
 *     narrow `"1회 실행 · 판정 아님"`), NEVER a verdict, NEVER emits `p_success` / CI / verdict
 *     codes, and always displays the L3 `"실물 검증 없음"` honesty line.
 *   - V2 상상에서 현실까지: view assembled designs running and replaying in 3D space inside the
 *     headset, with spatial play / pause / step / scrub / reset controls.
 *   - V4 보여줄 수 있는 결과: viewing replay, trajectory trails, or workbench scale NEVER alters
 *     physics ticks, trajectories, or the read-only `Project` document (D1).
 *   - V5 깨끗한 출처: every numeric readout carries explicit SI units + clickable V5 `ValueBadge`
 *     (`시뮬`, `인용`, `기본값`, `사용자 선언`, `추정`), and every layout/budget/trail default
 *     has explicit `badge: "default"` provenance.
 * - Scope boundary (`Issue #220 범위 밖`): manual driving/control inside the headset is strictly
 *   out of scope (`manualControlInXrSupported: false`).
 * - Honesty on performance budgets (`docs/decisions/headset.md` A0-07 & `XR-06`): real headset
 *   hardware measurements are not yet recorded; performance budget indicators explicitly tag
 *   emulator/session frame pacing vs target refresh rate with `[확인 필요]` when running outside
 *   measured physical headset hardware.
 */

export {
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  L3_HONESTY_LABEL,
};

/** Canonical spatial UI provenance metadata for `XRRunView` (V5). */
export interface XRRunViewUiProvenance {
  readonly libraryName: string;
  readonly license: string;
  readonly sourceRef: string;
  readonly externalSpatialUiDependencies: readonly string[];
  readonly designSpecRef: string;
}

export const XR_RUN_VIEW_UI_PROVENANCE: XRRunViewUiProvenance = Object.freeze({
  libraryName: "Kinetra Native XR Spatial Run View (@kinetra/studio + @kinetra/ui)",
  license: "MIT",
  sourceRef: "apps/studio/src/xr/run-view/ (design tokens: packages/ui/tokens/tokens.css)",
  externalSpatialUiDependencies: Object.freeze([]),
  designSpecRef: "design/briefs/sc-11.md (S10 실행 보기 L1, S9 증거 띠, §0, §2.1, §4, §6)",
});

/** Provenance metadata for ergonomic XR run-view layout, trail, and budget defaults (DoD #7 / V5). */
export interface XRRunViewDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_RUN_VIEW_DEFAULT_PROVENANCE: XRRunViewDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-05 / SC-11 S10 ergonomic spatial run-view defaults (48px hit floor, trail capacity, frame-budget thresholds, non-head-locked stand-off)",
  }),
});

/** SC-11 §2.1 XR spatial metrics for the Run View palette bar and spatial honesty banner. */
export interface XRRunViewSpatialMetrics {
  /** Expanded run-view palette width [px] (SC-11 §2.1 / S10). */
  readonly panelWidthPx: number;
  /** Minimum interactive hit target width/height [px] per SC-11 §2.1 (48 px). */
  readonly minHitTargetPx: number;
  /** Recommended interactive hit target width/height [px] per SC-11 §2.1 (56 px). */
  readonly recommendedHitTargetPx: number;
  /** Minimum gap between adjacent interactive controls [px] per SC-11 §2.1 (8 px). */
  readonly minControlGapPx: number;
  /** ValueBadge visual pill height [px] per SC-11 §2.1 (32 px). */
  readonly valueBadgeHeightPx: number;
  /** ValueBadge interactive hit target height [px] per SC-11 §2.1 (48 px). */
  readonly valueBadgeHitHeightPx: number;
  /** Body / label font size [px] per SC-11 §2.1 (18 px). */
  readonly bodyFontPx: number;
  /** Caption font size [px] per SC-11 §2.1 (16 px). */
  readonly captionFontPx: number;
  /** Monospace numeric readout font size [px] per SC-11 §2.1 (20 px). */
  readonly monoFontPx: number;
  /** Panel title font size [px] per SC-11 §2.1 (24 px). */
  readonly titleFontPx: number;
  /** World-anchored spatial banner stand-off distance ahead of viewer [m] (0.90 m). */
  readonly bannerStandOffM: number;
  /** World-anchored spatial banner height above workbench / eye offset [m] (0.35 m). */
  readonly bannerVerticalOffsetM: number;
  /** Physical width of the world-anchored spatial L1 honesty banner [m] (0.56 m). */
  readonly bannerWidthStageM: number;
  /** Physical height of the world-anchored spatial L1 honesty banner [m] (0.14 m). */
  readonly bannerHeightStageM: number;
}

export const SC11_XR_RUN_VIEW_METRICS: XRRunViewSpatialMetrics = Object.freeze({
  panelWidthPx: 520,
  minHitTargetPx: 48,
  recommendedHitTargetPx: 56,
  minControlGapPx: 8,
  valueBadgeHeightPx: 32,
  valueBadgeHitHeightPx: 48,
  bodyFontPx: 18,
  captionFontPx: 16,
  monoFontPx: 20,
  titleFontPx: 24,
  bannerStandOffM: 0.9,
  bannerVerticalOffsetM: 0.35,
  bannerWidthStageM: 0.56,
  bannerHeightStageM: 0.14,
});

/**
 * Forbidden honesty & verdict terms audited across every rendered `XRRunView` surface
 * (combines `FORBIDDEN_SINGLE_RUN_VERDICT_TERMS` with SC-11 §4 / design-system §9).
 */
export const FORBIDDEN_XR_RUN_VIEW_PHRASES: readonly string[] = Object.freeze([
  ...FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  "실제와 똑같이",
  "실제처럼",
  "실감",
  "현실에서 불가능",
  "검증됨",
  "보장",
  "에이전트가 판정",
  "에이전트가 확정",
  "불가능 증명",
  "절대 불가",
]);

/** Default single-run preview request parameters (V5 tagged `badge: "default"`). */
export interface XRRunDefaultRequestConfig {
  /** Default single-run duration [s]. */
  readonly durationS: number;
  /** Default deterministic PRNG seed for single preview run. */
  readonly seed: number;
  /** Default core execution speed multiplier (`1` = real-time target). */
  readonly speed: number;
  /** Provenance badge and source for these configuration defaults. */
  readonly provenance: XRRunViewDefaultProvenance;
}

export const DEFAULT_XR_RUN_REQUEST_CONFIG: XRRunDefaultRequestConfig = Object.freeze({
  durationS: 10,
  seed: 0,
  speed: 1,
  provenance: XR_RUN_VIEW_DEFAULT_PROVENANCE,
});

/**
 * Default trajectory trail sampling & capacity settings (V5 tagged `badge: "default"`).
 * Purely visual replay trace derived from recorded Core Hub frames; never modifies trajectories.
 */
export interface XRTrajectoryTrailConfig {
  /** Whether spatial trajectory trails start visible. */
  readonly enabled: boolean;
  /** Maximum number of sampled points retained per body trail. */
  readonly maxPointsPerBody: number;
  /** Minimum Euclidean displacement [m] in Kinetra SI space before appending a new trail vertex. */
  readonly minSegmentLengthM: number;
  /** Provenance metadata for these configuration defaults. */
  readonly provenance: XRRunViewDefaultProvenance;
}

export const DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG: XRTrajectoryTrailConfig = Object.freeze({
  enabled: true,
  maxPointsPerBody: 240,
  minSegmentLengthM: 0.005,
  provenance: XR_RUN_VIEW_DEFAULT_PROVENANCE,
});

/**
 * Performance budget thresholds for XR frame pacing (`XR-05` / `XR-06` / `docs/decisions/headset.md`).
 *
 * Target refresh rate comes from the active WebXR session's `nominalFrameRateHz` when available
 * (e.g. 120 Hz on Meta Quest 3 IWER profile, 90 Hz on Quest 3 AR profile), falling back to
 * `defaultTargetFps` (72 Hz baseline, tagged `badge: "default"`).
 */
export interface XRPerformanceBudgetConfig {
  /** Fallback target frame rate [Hz] when the XR session reports no `frameRate`. */
  readonly defaultTargetFps: number;
  /** Rolling window of XR frame delta samples used to compute average/p95 frame time. */
  readonly rollingWindowFrames: number;
  /** Frame-interval ratio (`actualFrameMs / budgetMs`) at or above which status becomes `"warning"` (e.g. > 5% jitter/drops above nominal VSync). */
  readonly warningUtilizationRatio: number;
  /** Frame-interval ratio (`actualFrameMs / budgetMs`) above which status becomes `"over_budget"` (e.g. > 15% over nominal VSync). */
  readonly overBudgetUtilizationRatio: number;
  /** Maximum simultaneous spatial bodies recommended in XR before flagging high scene complexity. */
  readonly recommendedMaxBodies: number;
  /** Maximum total trajectory trail vertices recommended in XR before flagging trail complexity. */
  readonly recommendedMaxTrailVertices: number;
  /** Provenance metadata for these budget thresholds. */
  readonly provenance: XRRunViewDefaultProvenance;
}

export const DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG: XRPerformanceBudgetConfig = Object.freeze({
  defaultTargetFps: 72,
  rollingWindowFrames: 30,
  warningUtilizationRatio: 1.05,
  overBudgetUtilizationRatio: 1.15,
  recommendedMaxBodies: 64,
  recommendedMaxTrailVertices: 4000,
  provenance: XR_RUN_VIEW_DEFAULT_PROVENANCE,
});

/** Canonical Korean UI copy for `XRRunView` (SC-11 S10 & S9, SC-06 D6, V1/V5). */
export const XR_RUN_VIEW_COPY = {
  panelAriaLabel: "XR 실행 보기 패널",
  spatialBannerAriaLabel: "공간 실행 정직성 배너",
  returnToAssembleLabel: "조립으로",
  runOnceLabel: "▶ 1회 실행",
  playLabel: "재생",
  pauseLabel: "일시정지",
  stepBackLabel: "이전 틱",
  stepForwardLabel: "다음 틱",
  resetLabel: "리셋",
  rewindToStartLabel: "처음으로",
  micLabel: "마이크",
  collapseLabel: "접기",
  expandLabel: "펼치기",
  trailsToggleLabel: "궤적 선",
  trailsVisibleLabel: "궤적 켜짐",
  trailsHiddenLabel: "궤적 꺼짐",
  v5OverlayToggleLabel: "V5 배지",
  v5OverlayVisibleLabel: "V5 배지 켜짐",
  v5OverlayHiddenLabel: "V5 배지 꺼짐",
  perfBudgetToggleLabel: "성능 예산",
  scrubberLabel: "XR 타임라인 탐색",
  l1HonestyPhrase: L1_HONESTY_LABEL,
  l1HonestyPhraseNarrow: L1_HONESTY_LABEL_NARROW,
  l3HonestyPhrase: L3_HONESTY_LABEL,
  l3HonestyDetail: "L3 실측 · 실물 검증 없음 (실측 0건)",
  noRunRecord: "실행 기록이 없습니다. ▶ 1회 실행을 눌러 현재 조립체의 1회 미리보기를 시작하세요.",
  editLockedNotice: "실행 보기에서는 조립 편집이 잠깁니다. 조립으로 돌아가면 수정할 수 있습니다.",
  noManualControlNotice: "헤드셋 안 수동 조종은 XR-05 범위 밖입니다(실행·리플레이 관찰 전용).",
  coreSlowNotice: "코어가 실시간보다 느려 받은 프레임을 느린 배속으로 재생합니다 (예측 없음)",
  coreSpeedLabel: "실시간 대비 배속",
  invalidatedBanner: "무효: 이전 설계의 실행입니다. 다시 실행해야 이 설계의 결과가 됩니다",
  offlineBanner: "엔진 연결 끊김 · 실행할 수 없습니다",
  emulatorPerfCaveat: "에뮬레이터 측정값 · 실기 헤드셋 수치 [확인 필요]",
  waitingPerfSample: "XR 프레임 측정 대기 중 · 실기 헤드셋 수치 [확인 필요]",
  resetDoneNotice: "설계 자세로 돌아갔습니다 (변위 0 m)",
} as const;

/** Run-view operational mode: assemble shell vs active XR run/replay view (SC-11 S10). */
export type XRRunViewMode = "assemble" | "run_view";

/** All spatial actions reachable from the XR run-view controls (hand pinch or controller trigger). */
export const XR_RUN_VIEW_ACTIONS = [
  "return_to_assemble",
  "start_run",
  "play",
  "pause",
  "toggle_play_pause",
  "step_back",
  "step_forward",
  "rewind_to_start",
  "reset_to_design_pose",
  "toggle_trails",
  "toggle_v5_overlays",
  "toggle_perf_budget",
  "toggle_collapsed",
  "trigger_mic",
] as const;
export type XRRunViewAction = (typeof XR_RUN_VIEW_ACTIONS)[number];

/** One resolved 3D body/instance pose projected into BOTH Kinetra +Z-up and XR Stage +Y-up. */
export interface XRRunSpatialNodePose {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly bodyId: string | null;
  readonly poseSource: "design" | "live_frame";
  readonly tick: number | null;
  readonly simTimeS: number | null;
  /** Canonical Kinetra right-handed +Z-up SI pose [m]. */
  readonly kinetraPosition: WorldPosition;
  readonly kinetraOrientation: Quaternion;
  /** Workbench-projected XR stage right-handed +Y-up pose [m]. */
  readonly stagePositionYUp: XRVector3Tuple;
  readonly stageOrientationYUp: XRQuaternionTuple;
  /** True when the body moved away from its design baseline (> 1e-4 m). */
  readonly displacedFromDesign: boolean;
  /** Euclidean displacement from the captured design pose [m] in canonical SI units. */
  readonly displacementFromDesignM: number;
}

/** Single sampled vertex on a body's replay trajectory trail. */
export interface XRTrajectoryPoint {
  readonly tick: number;
  readonly simTimeS: number;
  readonly kinetraPosition: WorldPosition;
  readonly stagePositionYUp: XRVector3Tuple;
  /** Instantaneous speed estimate [m/s] between consecutive buffered samples (`badge: "sim"`). */
  readonly speedMps: number;
}

/** Trajectory trail polyline for one simulated body up to the current playback cursor. */
export interface XRBodyTrajectoryTrail {
  readonly bodyId: string;
  readonly label: string;
  readonly instanceIds: readonly string[];
  readonly points: readonly XRTrajectoryPoint[];
  /** Cumulative arc length along the trail up to the current cursor [m] (canonical SI). */
  readonly totalArcLengthM: number;
  /** Peak sampled speed along the visible trail [m/s]. */
  readonly peakSpeedMps: number;
  /** True when older vertices were trimmed to stay within `maxPointsPerBody`. */
  readonly truncated: boolean;
  /** V5 provenance badge (`"sim"` — derived exclusively from Core Hub frames). */
  readonly badge: "sim";
  readonly source: Source;
}

/** World-anchored spatial V5 provenance badge overlay anchored above a running body/instance. */
export interface XRSpatialV5BadgeOverlay {
  readonly id: string;
  readonly targetKind: "instance" | "run_metric";
  readonly instanceId: string | null;
  readonly bodyId: string | null;
  readonly label: string;
  readonly valueText: string;
  readonly unit: string;
  readonly badge: ValueBadgeKind;
  readonly badgeModifier?: string;
  readonly stale: boolean;
  readonly source: Source;
  /** World-anchored XR stage +Y-up position (`headLocked: false`, SC-11 §6). */
  readonly stagePositionYUp: XRVector3Tuple;
  readonly headLocked: false;
}

/**
 * World-anchored spatial L1 honesty banner (`"1회 실행. 판정이 아닙니다"`) floating in XR space.
 * Always world-anchored (`headLocked: false`), never dismissible, and never carries verdict fields.
 */
export interface XRSpatialHonestyBanner {
  readonly visible: true;
  readonly dismissible: false;
  readonly headLocked: false;
  readonly level: "L1";
  readonly strengthBars: 2;
  readonly phrase: typeof L1_HONESTY_LABEL;
  readonly narrowPhrase: typeof L1_HONESTY_LABEL_NARROW;
  readonly l3Notice: typeof L3_HONESTY_LABEL;
  readonly verdict: null;
  readonly poseStageYUp: XRPoseTransform;
  readonly widthStageM: number;
  readonly heightStageM: number;
}

/** Frame pacing budget evaluation status (never green/red traffic lights; uses neutral/warning/danger tokens). */
export type XRPerformanceBudgetStatus = "unmeasured" | "within_budget" | "warning" | "over_budget";

/** Source of the current XR frame pacing measurements (V5 honesty: distinguishes emulator vs hardware). */
export type XRPerformanceMeasurementOrigin = "none" | "emulator" | "native";

/** Performance budget telemetry & indicator snapshot for XR run viewing. */
export interface XRPerformanceBudgetSnapshot {
  readonly status: XRPerformanceBudgetStatus;
  readonly measurementOrigin: XRPerformanceMeasurementOrigin;
  /** Target refresh rate [Hz] from XR session `frameRate` or `defaultTargetFps`. */
  readonly targetFps: number;
  readonly targetFpsBadge: ValueBadgeKind;
  readonly targetFpsSource: Source;
  /** Per-frame time budget `1000 / targetFps` [ms]. */
  readonly frameBudgetMs: number;
  /** Measured rolling average XR frame interval [ms], or `null` before 2 frames. */
  readonly averageFrameTimeMs: number | null;
  /** Measured rolling 95th-percentile XR frame interval [ms], or `null` before 2 frames. */
  readonly p95FrameTimeMs: number | null;
  /** Measured rolling average FPS (`1000 / averageFrameTimeMs`), or `null` before 2 frames. */
  readonly measuredFps: number | null;
  /** `averageFrameTimeMs / frameBudgetMs`, or `null` before 2 frames. */
  readonly budgetUtilization: number | null;
  /** Count of frames in the rolling window that exceeded `frameBudgetMs`. */
  readonly droppedFrameCount: number;
  /** Total XR frame delta samples in the current rolling window. */
  readonly sampleCount: number;
  /** Active simulated body count in the spatial scene. */
  readonly bodyCount: number;
  /** Total rendered trajectory trail vertices across all bodies. */
  readonly trailVertexCount: number;
  /** True when body count or trail vertex count exceeds recommended XR scene limits. */
  readonly sceneComplexityWarning: boolean;
  /** True whenever measurements are not from a real physical headset (`[확인 필요]`). */
  readonly needsHardwareVerification: boolean;
  /** Honest Korean status caption (includes `[확인 필요]` when emulated/unmeasured). */
  readonly honestyNote: string;
}

/** Provenance inspection payload emitted when a user clicks a V5 badge or evidence strip in XR. */
export interface XRRunViewBadgeInspection {
  readonly id: string;
  readonly label: string;
  readonly valueText: string;
  readonly unit: string;
  readonly badge: ValueBadgeKind;
  readonly badgeModifier?: string;
  readonly stale: boolean;
  readonly source: Source;
}

/** Complete immutable state snapshot of `XRRunViewController`. */
export interface XRRunViewState {
  readonly mode: XRRunViewMode;
  readonly collapsed: boolean;
  readonly xrSessionPhase: XRSessionPhase;
  readonly engineOnline: boolean;
  readonly runStatus: TimelineRunStatus;
  readonly playbackStatus: TimelinePlaybackStatus;
  readonly followingLive: boolean;
  readonly invalidated: boolean;
  /** Underlying X-02b timeline state (single source of truth for buffered frames and cursor). */
  readonly timeline: TimelineState;
  /** Derived transport capability flags (play/pause/step/scrub/reset). */
  readonly capabilities: TimelineCapabilities;
  /** Active run metadata & cursor readouts. */
  readonly runId: string | null;
  readonly runKind: RunKind | null;
  readonly frameCount: number;
  readonly currentIndex: number;
  readonly currentTick: number | null;
  readonly currentSimTimeS: number;
  readonly computedDurationS: number;
  readonly plannedDurationS: number | null;
  readonly minTick: number | null;
  readonly maxTick: number | null;
  readonly ended: RunEnd | null;
  readonly coreRealtime: CoreRealtimeRatioState;
  /** Resolved spatial poses (Kinetra +Z-up and XR Stage +Y-up) for every project instance. */
  readonly spatialNodes: readonly XRRunSpatialNodePose[];
  readonly spatialNodeById: Readonly<Record<string, XRRunSpatialNodePose>>;
  /** Zero-drift report against captured Project design pose baseline. */
  readonly designDrift: DesignDriftReport | null;
  /** Spatial trajectory trails projected into XR stage +Y-up space. */
  readonly trailsEnabled: boolean;
  readonly trails: readonly XRBodyTrajectoryTrail[];
  /** World-anchored V5 provenance badge overlays in XR space (`headLocked: false`). */
  readonly v5OverlaysEnabled: boolean;
  readonly v5Overlays: readonly XRSpatialV5BadgeOverlay[];
  /** Always-present world-anchored L1 honesty banner (`"1회 실행. 판정이 아닙니다"`). */
  readonly spatialHonestyBanner: XRSpatialHonestyBanner;
  /** Performance budget indicator snapshot. */
  readonly perfBudgetExpanded: boolean;
  readonly performanceBudget: XRPerformanceBudgetSnapshot;
  /** Active workbench view-only stage transform (never mutates Project). */
  readonly workbenchTransform: WorkbenchTransform;
  /** Active V5 provenance popover target, if any. */
  readonly inspectedBadge: XRRunViewBadgeInspection | null;
  /** Last run request emitted via `startSingleRun`, if any. */
  readonly lastRunRequest: RunRequest | null;
  /** Always `true` in `run_view`: edits are locked while observing execution (B-05d / XR-05). */
  readonly editingLocked: boolean;
  /** Always `false`: headset manual control is explicitly out of scope for XR-05. */
  readonly manualControlInXrSupported: false;
  /** Always `false`: XR run view never duplicates physics (F4 / D1 / XR-01a). */
  readonly physicsDuplicated: false;
  /** Always `false`: world-anchored spatial UI, never head-locked (SC-11 §6). */
  readonly headLocked: false;
  /** Always `null`: single preview run NEVER produces an L2 verdict (V1). */
  readonly verdict: null;
  /** Non-dismissible L1 honesty label (`"1회 실행. 판정이 아닙니다"`). */
  readonly honestyLabel: typeof L1_HONESTY_LABEL;
  /** Always-visible L3 honesty phrase (`"실물 검증 없음"`). */
  readonly l3HonestyLabel: typeof L3_HONESTY_LABEL;
  /** Screen-reader / spatial status announcement. */
  readonly announcement: string;
  readonly lastError: string | null;
}

/** Optional body-pose helper re-export for downstream typed consumers. */
export type XRRunBodyPoseMap = Readonly<Record<string, BodyPose>>;
export type XRRunBodyRefList = readonly BodyRef[];
export type XRRunFrame = Frame;
export type XRRunProject = Project;
export type XRRunResolvedPose = ResolvedInstancePose;
