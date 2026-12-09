import type {
  Badge,
  MassProperties,
  PartDef,
  Project,
  Source,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import type {
  MassDisplayUnit,
  RigidBodyViewModel,
} from "../../inspector/contract.ts";
import type { PlanetId } from "../../state.ts";
import type {
  EvidenceLevelCode,
  PlatformTagSummary,
  VerdictCardInput,
  VerdictCardViewModel,
  VerdictOfflineNotice,
  VerdictStatus,
} from "../../verdict/card.ts";
import type { XRPoseTransform } from "../contract.ts";

/**
 * WebXR Spatial Inspector Summary & Evidence Badge Contract (`XR-03b`, Issue #215).
 *
 * Implements the information panel (`정보 패널`) in `design/briefs/sc-11.md` (S1, S6, S7, S8, S9,
 * S16; §0, §2.1, §3, §4, §6) by reusing the authoritative desktop domain models from:
 * - `B-06a` (`apps/studio/src/inspector/contract.ts`: `RigidBodyViewModel`, `MassProperties`)
 * - `J-04a` (`apps/studio/src/verdict/card.ts`: `VerdictCardInput`, `VerdictCardViewModel`,
 *   canonical Korean verdict copy & 4 asymmetric outcomes)
 *
 * Honesty & design invariants (`docs/plan/values.md` V1, V5; `client-adapter.md` D4):
 * - Always-visible Evidence Strip (`증거 띠`): strength bars (4 slots) + level code (`L0`~`L3` /
 *   `none`) + name + fixed honesty phrase, clickable for evidence provenance inspection.
 * - Always-visible L3 line (`L3 실측 · 실물 검증 없음 (실측 0건)`) with `color.evidence.none` while
 *   0 real-world measurements exist. Never collapsed or hidden.
 * - L1 single-run preview ALWAYS displays `"1회 실행. 판정이 아닙니다"` (or narrow `"1회 실행 · 판정 아님"`),
 *   never emits `p_success` or verdict codes.
 * - Selected part summary (SC-11 S6): displays authoritative server-derived selected part mass,
 *   material/density, centre of mass (local frame), and assembly total mass + CoM, each with
 *   SI units and clickable V5 `ValueBadge` (`시뮬`, `인용`, `기본값`, `사용자 선언`, `추정`).
 *   Never recomputes rigid-body physics locally when server `MassProperties` is missing.
 * - Read-only in XR: precision editing stays on desktop (`"더 보기 · … (데스크톱에서 편집)"`),
 *   zero `primary` buttons inside the info panel (`SC-11 §0 #3`).
 * - Verdict line uses the EXACT desktop copy from `J-04a` (`VERDICT_CARD_COPY`,
 *   `VERDICT_STATUS_DESCRIPTORS`):
 *   - `FEASIBLE_FOUND`: `p_success` + 95% Wilson CI + sample count + sensitivity rank #1
 *   - `INFEASIBLE_NECESSARY_CONDITION`: `확률 미산출 · …`, `민감도 미산출 · …`, violated condition & margin
 *   - `NOT_FOUND_IN_BUDGET`: weak-evidence variant (dashed border, empty fill), search budget usage
 *   - `OUT_OF_MODEL`: `color.evidence.none`, out-of-model phenomenon explanation
 *   - All 4 verdicts include collapsible `"가정표"` (with count) and `"이 모델이 보지 않는 것"` (with count).
 * - Progressive disclosure: at most ONE expandable section open at a time (`SC-11 §0 #5`).
 * - World-anchored spatial panel (`headLocked: false`, `SC-11 §6`), width 480 px (`SC-11 §2.1`),
 *   all interactive hit targets >= 48 × 48 px (`>= 8 px` gap), zero new colour tokens.
 */

export const XR_INSPECTOR_ANCHOR_MODES = ["spatial", "part-anchored"] as const;
export type XRInspectorAnchorMode = (typeof XR_INSPECTOR_ANCHOR_MODES)[number];

/** Expandable accordion sections in the XR information panel (at most 1 open at a time, SC-11 §0 #5). */
export const XR_INSPECTOR_EXPANDABLE_SECTIONS = [
  "more_details",
  "sensitivity",
  "assumptions",
  "unseen",
  "execution",
] as const;
export type XRInspectorExpandableSection = (typeof XR_INSPECTOR_EXPANDABLE_SECTIONS)[number];

/** Spatial UI provenance metadata (V5; matches `XR-03a` and `XR-03c`). */
export interface XRInspectorUiProvenance {
  readonly libraryName: string;
  readonly license: string;
  readonly sourceRef: string;
  readonly externalSpatialUiDependencies: readonly string[];
  readonly designSpecRef: string;
}

export const XR_INSPECTOR_UI_PROVENANCE: XRInspectorUiProvenance = Object.freeze({
  libraryName: "Kinetra Native XR Spatial Panel (@kinetra/studio + @kinetra/ui)",
  license: "MIT",
  sourceRef: "apps/studio/src/xr/inspector-summary/ (design tokens: packages/ui/tokens/tokens.css)",
  externalSpatialUiDependencies: Object.freeze([]),
  designSpecRef: "design/briefs/sc-11.md (S1, S6, S7, S8, S9, S16; section 2.1 XR size scale)",
});

/** Provenance metadata for ergonomic XR inspector summary layout defaults (DoD #7 / V5). */
export interface XRInspectorDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_INSPECTOR_DEFAULT_PROVENANCE: XRInspectorDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-03b / SC-11 ergonomic spatial info panel layout defaults (panel width 480px, hit-target floor 48px, world-anchored non-head-locked stand-off)",
  }),
});

/**
 * SC-11 §2.1 XR size scale for the Information Panel (`정보 패널`, width 480 px).
 * Exposed so both spatial layout math and conformance tests can verify minimums.
 */
export interface XRInspectorSpatialMetrics {
  /** Information panel width [px] per SC-11 §2.1 (480 px). */
  readonly panelWidthPx: number;
  /** Minimum interactive hit target width/height [px] per SC-11 §2.1 (48 px). */
  readonly minHitTargetPx: number;
  /** Recommended interactive hit target width/height [px] per SC-11 §2.1 (56 px). */
  readonly recommendedHitTargetPx: number;
  /** Minimum spacing between adjacent interactive elements [px] per SC-11 §2.1 (8 px). */
  readonly minControlGapPx: number;
  /** ValueBadge visual pill height [px] per SC-11 §2.1 (32 px). */
  readonly valueBadgeHeightPx: number;
  /** ValueBadge interactive hit height [px] per SC-11 §2.1 (48 px). */
  readonly valueBadgeHitHeightPx: number;
  /** Body / label font size [px] per SC-11 §2.1 (18 px). */
  readonly bodyFontPx: number;
  /** Caption font size [px] per SC-11 §2.1 (16 px). */
  readonly captionFontPx: number;
  /** Monospace numeric font size [px] per SC-11 §2.1 (20 px). */
  readonly monoFontPx: number;
  /** Panel title font size [px] per SC-11 §2.1 (24 px). */
  readonly titleFontPx: number;
  /** `p_success` display font size [px] per SC-11 §2.1 (40 px). */
  readonly probabilityFontPx: number;
  /** Physical width of the info panel in XR stage space [m] (0.48 m at 1 mm/px). */
  readonly panelWidthStageM: number;
  /** Physical height of the info panel in XR stage space [m] (0.52 m). */
  readonly panelHeightStageM: number;
  /** Stand-off distance in front of viewer when floating in spatial mode [m] (0.85 m). */
  readonly spatialStandOffM: number;
  /** Lateral offset (viewer's right, clear of left wrist palette) [m] (0.30 m). */
  readonly spatialLateralOffsetM: number;
  /** Vertical offset relative to viewer eye height [m] (-0.08 m). */
  readonly spatialVerticalOffsetM: number;
  /** Lateral offset beside a selected part when anchored to the part [m] (0.28 m). */
  readonly partAnchorLateralOffsetM: number;
  /** Vertical offset above a selected part when anchored to the part [m] (0.16 m). */
  readonly partAnchorVerticalOffsetM: number;
}

export const SC11_XR_INSPECTOR_METRICS: XRInspectorSpatialMetrics = Object.freeze({
  panelWidthPx: 480,
  minHitTargetPx: 48,
  recommendedHitTargetPx: 56,
  minControlGapPx: 8,
  valueBadgeHeightPx: 32,
  valueBadgeHitHeightPx: 48,
  bodyFontPx: 18,
  captionFontPx: 16,
  monoFontPx: 20,
  titleFontPx: 24,
  probabilityFontPx: 40,
  panelWidthStageM: 0.48,
  panelHeightStageM: 0.52,
  spatialStandOffM: 0.85,
  spatialLateralOffsetM: 0.3,
  spatialVerticalOffsetM: -0.08,
  partAnchorLateralOffsetM: 0.28,
  partAnchorVerticalOffsetM: 0.16,
});

/**
 * Spatial placement state for the XR information panel.
 * Always world-anchored (`headLocked: false`) per SC-11 §6 to prevent headset discomfort.
 */
export interface XRInspectorSpatialPlacement {
  readonly anchorMode: XRInspectorAnchorMode;
  readonly headLocked: false;
  readonly poseStageYUp: XRPoseTransform;
  readonly widthStageM: number;
  readonly heightStageM: number;
}

/**
 * Forbidden honesty phrases (`design/briefs/sc-11.md` §4 & `design/briefs/design-system.md` §9).
 * Audited in automated tests across every rendered XR inspector state.
 */
export const FORBIDDEN_XR_INSPECTOR_PHRASES: readonly string[] = Object.freeze([
  "현실과 동일",
  "실제와 똑같이",
  "실제처럼",
  "실감",
  "현실에서 불가능",
  "검증됨",
  "보장",
  "에이전트가 판정",
  "에이전트가 가능하다고",
  "에이전트가 확정",
  "불가능 증명",
  "절대 불가",
]);

/** Canonical Korean copy shared across XR inspector summary states (SC-11 S1, S6, S7, S8, S9). */
export const XR_INSPECTOR_COPY = {
  panelAriaLabel: "XR 정보 패널",
  readOnlyNotice: "XR에서는 읽기 전용입니다. 정밀 수치 편집은 데스크톱이나 음성 변경안으로 합니다.",
  desktopEditHint: "데스크톱에서 편집",
  moreDetailsPrefix: "더 보기",
  closeLabel: "선택 닫기",
  reconnectLabel: "다시 연결",
  copyCodeLabel: "오류 코드 복사",
  copiedCodeLabel: "복사됨",
  missingMassPropsNotice:
    "서버에서 계산된 질량 정보(MassProperties)가 아직 없습니다. 클라이언트는 임의의 수치를 계산해 채우지 않습니다.",
  totalMassMissingNotice:
    "전체 질량 정보가 아직 없습니다. 서버에서 계산된 값만 표시합니다.",
  noSelectionHint: "부품을 잡거나 가리켜 선택하면 질량·재질 요약이 여기에 표시됩니다.",
  rigidRoleLabel: "강체",
  effectiveDensityLabel: "유효 밀도 (선언 질량 기준)",
  declaredMassOriginLabel: "사용자 선언 질량",
  computedMassOriginLabel: "형상 × 재질 계산값",
  assemblyComFrameLabel: "조립체 월드 좌표계 기준 (+Z 위, 오른손)",
  partComFrameLabel: "부품 로컬 좌표계 기준 (+Z 위, 오른손)",
} as const;

/** Role labels in Korean for `PartDef.role` (falls back to `"강체"` when unset). */
export const PART_ROLE_LABELS_KO: Readonly<Record<NonNullable<PartDef["role"]>, string>> =
  Object.freeze({
    motor: "모터",
    thruster: "추력기",
    wheel: "바퀴",
    battery: "배터리",
    tank: "탱크",
    spring_damper: "스프링·댐퍼",
    separator: "분리 장치",
  });

/**
 * Authoritative assembly-level total mass & centre-of-mass summary provided by the server
 * (e.g., from `kinetra_engine.statics` / `MassProperties` aggregation).
 *
 * When `assemblyMass` is omitted but `massPropertiesByInstance` covers every instance in
 * `project.design.instances`, `buildXRInspectorSummaryViewModel` aggregates the authoritative
 * per-instance server `MassProperties` values (summing server masses and weighted world CoMs)
 * without ever fabricating missing part physics.
 */
export interface XRAssemblyMassSummaryInput {
  readonly totalMassKg: number;
  readonly badge?: ValueBadgeKind;
  readonly source?: Source;
  /** Optional assembly centre of mass in Kinetra +Z-up world coordinates [m]. */
  readonly centerOfMassWorldM?: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly centerOfMassBadge?: ValueBadgeKind;
  readonly centerOfMassSource?: Source;
  /** Total number of instances included in the mass calculation. */
  readonly instanceCount?: number;
  /** True when one or more instances in the design lacked server `MassProperties`. */
  readonly isPartial?: boolean;
  /** Weakest / contributing input badges across instances. */
  readonly inputBadges?: readonly Badge[];
}

/** Normalized assembly mass & centre-of-mass view model for XR display. */
export interface XRAssemblyMassViewModel {
  readonly totalMassKg: number;
  readonly formattedMass: string;
  readonly unit: MassDisplayUnit;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly centerOfMassWorldM: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly centerOfMassBadge: ValueBadgeKind;
  readonly centerOfMassSource: Source;
  readonly instanceCount: number;
  readonly coveredInstanceCount: number;
  readonly isPartial: boolean;
  readonly inputBadges: readonly Badge[];
}

/** Normalized selected-part summary view model (SC-11 S6). */
export interface XRSelectedPartSummaryViewModel {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly roleLabelKo: string;
  readonly headerLabel: string;
  /** Full desktop rigid-body view model when server `MassProperties` is present. */
  readonly rigid: RigidBodyViewModel | null;
  readonly massDisplay: {
    readonly formattedValue: string;
    readonly unit: MassDisplayUnit;
    readonly valueKg: number;
    readonly badge: ValueBadgeKind;
    readonly source: Source;
    readonly originLabel: string;
  } | null;
  readonly materialDisplay: {
    readonly materialId: string | null;
    readonly materialName: string;
    readonly densityFormatted: string | null;
    readonly densityUnit: "kg/m³";
    readonly isEffectiveDensity: boolean;
    readonly badge: ValueBadgeKind;
    readonly source: Source;
  } | null;
  readonly centerOfMassDisplay: {
    readonly xText: string;
    readonly yText: string;
    readonly zText: string;
    readonly unit: "m";
    readonly badge: "sim";
    readonly source: Source;
    readonly frameLabel: string;
  } | null;
  /** Number of joints referencing this selected instance (`a.instance` or `b.instance`). */
  readonly attachedJointCount: number;
  /** Number of actuators referencing this selected instance or its attached joints. */
  readonly attachedActuatorCount: number;
  /** Progressive-disclosure summary header (`"더 보기 · 관성, 관절 N, 액추에이터 M (데스크톱에서 편집)"`). */
  readonly moreDetailsHeaderLabel: string;
  /** Names/IDs of attached joints for the expanded read-only detail drawer. */
  readonly attachedJointSummaries: readonly {
    readonly id: string;
    readonly kindLabel: string;
    readonly peerInstanceId: string;
  }[];
  /** Names/IDs of attached actuators for the expanded read-only detail drawer. */
  readonly attachedActuatorSummaries: readonly {
    readonly id: string;
    readonly kindLabel: string;
  }[];
}

/** Normalized top-level evidence strip view model (SC-11 S1, S9). */
export interface XREvidenceStripViewModel {
  readonly level: EvidenceLevelCode;
  readonly tone: "l0" | "l1" | "l2" | "none";
  readonly strengthBars: 0 | 1 | 2 | 3;
  readonly codeLabel: string;
  readonly nameLabel: string;
  readonly phrase: string;
  readonly narrowPhrase: string;
  readonly verdictStatus: VerdictStatus | null;
  readonly isWeakEvidence: boolean;
  readonly isInvalid: boolean;
  readonly isRunning: boolean;
  readonly isError: boolean;
  readonly isStale: boolean;
  /** Provenance / basis text shown inside the evidence strip popover (SC-11 S9). */
  readonly basisDescription: string;
  /** Always-visible L3 row text (`"실물 검증 없음 (실측 0건)"`). */
  readonly l3Notice: string;
  /** Optional planet label for context. */
  readonly planetLabelKo: string | null;
}

/** Payload emitted when the user clicks the evidence strip or any V5 `ValueBadge` in XR. */
export interface XRInspectorBadgeInspection {
  readonly kind: "evidence" | "value";
  readonly controlKey: string;
  readonly label: string;
  readonly badge?: ValueBadgeKind;
  readonly badgeModifier?: string;
  readonly source?: Source;
  readonly stale?: boolean;
  readonly lastComputedAt?: string | null;
  readonly evidenceStrip?: XREvidenceStripViewModel;
  readonly platformSummary?: PlatformTagSummary | null;
  readonly assumptions?: readonly string[];
  readonly inputBadges?: readonly Badge[];
}

/** Complete input bundle for `buildXRInspectorSummaryViewModel` and `XRInspectorSummary`. */
export interface XRInspectorSummaryInput {
  /** Current read-only `Project` snapshot (D1). */
  readonly project?: Project | null;
  /** Currently selected instance ID in XR (`null` renders SC-11 S1 evidence-only panel). */
  readonly selectedInstanceId?: string | null;
  /** Authoritative server `MassProperties` keyed by `instance.id`. */
  readonly massPropertiesByInstance?: Readonly<Record<string, MassProperties>> | null;
  /** Optional direct server `MassProperties` for the selected instance (overrides map entry). */
  readonly selectedMassProperties?: MassProperties | null;
  /** Optional authoritative assembly-level mass & CoM summary from the server. */
  readonly assemblyMass?: XRAssemblyMassSummaryInput | null;
  /**
   * Current evidence & verdict input (reuses desktop `VerdictCardInput` from `J-04a`).
   * If omitted, defaults to `{ phase: "l0_precheck" }` (L0 assembly stage, SC-11 S1).
   */
  readonly verdict?: VerdictCardInput | null;
  /** Display unit for mass values (`"kg"` or `"t"`, or `"auto"` to use `t` for `>= 1000 kg`). */
  readonly massUnit?: MassDisplayUnit | "auto";
  /** Engine link status (`false` activates SC-11 S8 offline/stale strip and `시뮬 · 오래됨`). */
  readonly engineOnline?: boolean;
  /** Formatted timestamp of the last server calculation (shown when offline/stale). */
  readonly lastComputedAt?: string | null;
  /** Optional planet override (defaults to `project.world.planet` or `verdict.planet`). */
  readonly planet?: PlanetId | null;
  /** Use narrow L1 phrase (`"1회 실행 · 판정 아님"`) when space is constrained (never hides L1). */
  readonly narrowEvidence?: boolean;
}

/** Complete normalized view model for `XRInspectorSummary`. */
export interface XRInspectorSummaryViewModel {
  readonly hasSelection: boolean;
  readonly evidenceStrip: XREvidenceStripViewModel;
  readonly verdictVm: VerdictCardViewModel;
  readonly selectedPart: XRSelectedPartSummaryViewModel | null;
  readonly assemblyMass: XRAssemblyMassViewModel | null;
  readonly engineOnline: boolean;
  readonly isStale: boolean;
  readonly offlineNotice: VerdictOfflineNotice | null;
  readonly lastComputedAt: string | null;
  readonly planet: PlanetId | null;
  readonly planetLabelKo: string | null;
  /** Always `0`: SC-11 §0 #3 forbids `primary` buttons inside the info panel. */
  readonly primaryButtonCount: 0;
  /** Always `true`: XR inspector summary never mutates `Project` or edits values directly. */
  readonly readOnly: true;
  /** Always `false`: world-anchored spatial panel, never head-locked (SC-11 §6). */
  readonly headLocked: false;
}
