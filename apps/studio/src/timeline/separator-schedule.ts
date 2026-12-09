/**
 * Separator schedule editing, simultaneous thruster advisory, and timeline separation markers
 * (`X-09`, issue #452; SC-15 S14, SC-06 S8/S10).
 *
 * Implements the complete Studio domain, command/undo controller, L0 simultaneous-firing detector,
 * two-lane timeline separation marker model, and accessible React UI surfaces for intended stage
 * separation (`SeparateEntry`, `SeparationEvent`, `docs/architecture/separation.md` X-08).
 *
 * Core invariants (V1, V4, V5, SC-15 §4.3 / S14, SC-06 §4.1 / S8 / S10):
 * - **Single unified time-axis schedule (no staging list)**:
 *   - Separation entries (`SeparateEntry`, `type: "separate"`) live inside `ControlSchedule.entries`
 *     alongside `ActuateEntry` (`type: "actuate"`), never in a separate stage-number list or action-group
 *     editor.
 *   - At most ONE separation entry per separator instance is permitted; adding a second separation on
 *     the same separator is rejected with an explicit reason (`already_scheduled`, mirroring
 *     `separation_conflict` / `separation_twice` from `kinetra_engine.compiler.separation`).
 * - **Separator spec honesty (B-15 / SC-15 S14)**:
 *   - Displays only mass [kg], dimensions [m], and declared separation impulse (`separation_impulse` [N·s],
 *     >= 0, `declared` or `default` badge) accompanied by `"단순화 모델: 선언 분리 충격량"`.
 *   - Zero energy-source fields or terms (no pyrotechnic/gas/spring mechanisms).
 * - **Command emission, save round-trip & one-step undo/redo (C-02b / C-05a)**:
 *   - Adding, updating time, or removing a separation entry emits protocol `AddControlEntry`,
 *     `ReplaceControlEntry`, or `RemoveControlEntry` with V5 `declared` provenance (`badge: "declared"`,
 *     `source: { ref, declared_by, declared_at }`).
 *   - Updating declared separation impulse emits protocol `SetParameter` (`separation_impulse`, unit `"N*s"`,
 *     `badge: "declared"`).
 *   - `SeparatorScheduleController` wraps edits in wire `Publish` envelopes, emits wire `Request`
 *     (`action: "undo" | "redo"`), preserves exact JSON save/load round-trip fidelity, and invalidates
 *     any prior valid verdict when the design changes (never mutating caller's `Project`).
 * - **L0 simultaneous separator + thruster advisory (X-09 / X-11 / SC-15 S14)**:
 *   - Graph-traverses `DesignSpec.joints` across the separator's `face_b` cut to identify thrusters
 *     physically detached by the separator (as well as any thruster on either side of the separator)
 *     whose active `ActuateEntry` (`command > 0`) overlaps the separation trigger timestamp `at`.
 *   - Emits L0 advisory records compatible with `X-11` `SeparationOverlapInput` and `buildPrecheckChecklist`
 *     (`severity: "advisory"`, never auto-fixes, never claims pass/fail).
 * - **Strict separation vs. break/failure markers on the timeline (SC-06 §4.1 / S8 / S10)**:
 *   - Three-fold visual and structural separation using the same neutral L1 evidence color (never
 *     green-pass / red-fail):
 *     1. Shape: `◇` (`diamond`, outline-only) for intended separation vs. `✕` (`cross`) for break and
 *        `▲` (`triangle`) for J-06 failure causes.
 *     2. Always-visible text label: `분리` vs. `파단` / failure cause label (distinguishable even in
 *        monochrome / without hover).
 *     3. Two-lane rail: upper lane (`up`) exclusively for intended separation (`◇ 분리`), lower lane
 *        (`dn`) exclusively for run-induced events (`✕ 파단`, `▲ 실패`).
 *   - Intended separations (`kind === "separation"` and `reason === "intended_separation"`) are NEVER
 *     classified as breaks or failure causes (`isFailureCause: false`, `"의도한 분리 · 실패 원인이 아닙니다"`).
 *   - Clicking/activating any separation marker jumps `TimelineController` directly to the recorded tick
 *     without mutating `Project` or altering physics/trajectory hashes (V4).
 * - **Zero hardcoded gravity or liquid density literals** (W-01 / FL-02a).
 */

import {
  createElement,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import type {
  ActuateEntry,
  Actuator,
  AddControlEntry,
  Badge,
  BreakEvent,
  Command,
  EditCommand,
  Frame,
  Instance,
  Joint,
  Origin,
  ParamDef,
  ParamValue,
  PartDef,
  Project,
  Publish,
  RemoveControlEntry,
  ReplaceControlEntry,
  Request,
  ScheduleEntry,
  SeparateEntry,
  SeparationEvent,
  SetParameter,
  Source,
  VerdictState,
} from "@kinetra/schemas";
import { ValueBadge, type ValueBadgeKind } from "@kinetra/ui";
import {
  buildPublishMessage,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../gizmo/commands.ts";
import {
  formatActuatorNumber,
  SCHEDULE_ID_PATTERN,
} from "../inspector/actuator-contract.ts";
import {
  buildPrecheckChecklist,
  type PrecheckChecklistReport,
  type SeparationOverlapInput,
} from "../precheck/checklist.ts";
import type { TimelineFrameEntry, TimelineState } from "./contract.ts";
import {
  findNearestFrameIndexByTick,
  findNearestFrameIndexByTime,
  formatSimTimeAria,
  formatSimTimeS,
  TimelineController,
} from "./engine.ts";

// ---------------------------------------------------------------------------
// 1. Canonical Copy, Constants & Honesty Guards (SC-15 S14 / SC-06 S8 & S10)
// ---------------------------------------------------------------------------

/** Parameter name for declared separation impulse on a `separator` part (`kinetra_core.partdef`). */
export const SEPARATOR_IMPULSE_PARAM = "separation_impulse" as const;

/** Snap point ids of a `separator` part (`kinetra_core.partdef`). */
export const SEPARATOR_FACE_A = "face_a" as const;
export const SEPARATOR_FACE_B = "face_b" as const;

/** Default timestamp tolerance [s] for simultaneous separator + thruster advisory checks (X-09 / X-11). */
export const DEFAULT_SEPARATION_OVERLAP_TOLERANCE_S = 1e-6;

/** Default clustering window (as percentage of timeline span) for nearby `◇` markers (SC-06 S8 `+n`). */
export const DEFAULT_SEPARATION_CLUSTER_GAP_PCT = 3.5;

/** Canonical Korean UI copy matching SC-15 S14, SC-06 S8/S10, and `docs/architecture/separation.md`. */
export const SEPARATOR_SCHEDULE_COPY = {
  sectionTitle: "분리 시점",
  emptySectionHeader: "분리 시점 · 항목 없음",
  addEntryButton: "분리 항목 추가",
  removeEntryButton: "분리 항목 지우기",
  saveTimeButton: "시점 적용",
  cancelButton: "취소",
  viewPrecheckButton: "점검 보기",
  undoButton: "되돌리기",
  redoButton: "다시 하기",
  scheduleKindLabel: "분리",
  actuateKindLabel: "구동",
  timeFieldLabel: "분리 시점",
  impulseFieldLabel: "선언 분리 충격량",
  massFieldLabel: "질량",
  attachedPartsLabel: "연결된 두 부품",
  faceALabel: "face_a (분리기 유지 쪽)",
  faceBLabel: "face_b (분리되는 쪽)",
  unjoinedLabel: "연결 없음",
  simplifiedImpulseNote: "단순화 모델: 선언 분리 충격량",
  l0AdvisoryBadge: "L0 알림",
  l0AdvisoryHonestyNote:
    "L0 해석 점검 알림입니다. 판정이 아니며 스케줄을 자동으로 고치지 않습니다.",
  simultaneousThrusterTitle: "추력기와 그 추력기를 떼어 내는 분리기가 같은 시점에 작동합니다",
  simultaneousThrusterAnyTitle: "분리기와 추력기가 같은 시점에 작동합니다",
  simultaneousThrusterGuidance:
    "분리 시점과 추력기 점화 구간이 겹치지 않도록 제어 스케줄을 확인하세요. 자동으로 고치지 않습니다.",
  markerGlyph: "◇",
  markerLabel: "분리",
  breakMarkerGlyph: "✕",
  breakMarkerLabel: "파단",
  failureMarkerGlyph: "▲",
  failureMarkerLabel: "실패",
  separationNotCauseNote: "의도한 분리 · 실패 원인이 아닙니다",
  breakSimplifiedNote: "임계 초과 · 단순화 모델",
  legendText: "위 줄 ◇ 분리(의도한 분리 · 실패 원인 아님) · 아래 줄 ✕ 파단 / ▲ 실패",
  noSeparationMarkersNote: "기록된 의도한 분리 표식이 없습니다.",
  manualSeparationOrigin: "수동 분리 요청",
  scheduledSeparationOrigin: "제어 스케줄",
  duplicateRejectionNote:
    "이미 분리 항목이 있습니다. 분리는 되돌릴 수 없어 한 번만 둘 수 있습니다.",
  negativeImpulseRejectionNote: "선언 분리 충격량은 0 이상이어야 합니다. 값을 저장하지 않았습니다.",
  negativeTimeRejectionNote: "분리 시점은 0 s 이상이어야 합니다. 값을 저장하지 않았습니다.",
  invalidNumberNote: "유한한 숫자를 입력해야 합니다. 값을 저장하지 않았습니다.",
  emptyInputNote: "값을 입력해야 합니다. 값을 저장하지 않았습니다.",
  notSeparatorRejectionNote: "선택한 인스턴스는 분리기 부품이 아닙니다.",
  unknownEntryRejectionNote: "수정하거나 지울 분리 항목을 찾을 수 없습니다.",
  unjoinedFaceBWarning:
    "face_b에 결합된 부품이 없어 실행 시 분리할 결합이 없습니다 (컴파일 오류: separation_unjoined).",
  noStagingScopeNote: "분리 항목은 제어 스케줄의 한 줄입니다 (별도 단 번호 목록 없음).",
} as const;

/** Forbidden honesty / competitor / energy-source terms never emitted by X-09 UI or copy. */
export const FORBIDDEN_SEPARATOR_SCHEDULE_TERMS = [
  "현실과 동일",
  "검증됨",
  "보장",
  "통과",
  "성공 확인",
  "화약",
  "폭약",
  "점화제",
  "Staging",
  "Action Groups",
  "Engineer's Report",
  "Time warp",
] as const;

// ---------------------------------------------------------------------------
// 2. Domain & View-Model Types
// ---------------------------------------------------------------------------

/** Normalized scalar parameter with V5 provenance for separator spec display (B-15 / SC-15 S14). */
export interface SeparatorParamMetric {
  readonly name: string;
  readonly label: string;
  readonly value: number;
  readonly unit: string;
  readonly displayUnit: string;
  readonly min: number;
  readonly max: number;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly isInstanceOverride: boolean;
}

/** One side (`face_a` or `face_b`) of a separator's fixed-joint connection. */
export interface SeparatorSideConnection {
  readonly face: typeof SEPARATOR_FACE_A | typeof SEPARATOR_FACE_B;
  readonly jointId: string | null;
  readonly jointKind: Joint["kind"] | null;
  readonly partnerInstanceId: string | null;
  readonly partnerPartId: string | null;
  readonly partnerPartName: string | null;
  readonly partnerSnapPoint: string | null;
  /** True when the separator keeps this side (`face_a`) vs. releases it (`face_b`). */
  readonly staysWithSeparator: boolean;
}

/** Partition of design instances across a separator's `face_b` joint cut. */
export interface SeparatorSubtreePartition {
  readonly faceBJointId: string | null;
  readonly detachedInstances: ReadonlySet<string>;
  readonly retainedInstances: ReadonlySet<string>;
}

/** Committed `SeparateEntry` row projected for the inspector and unified control schedule table. */
export interface SeparatorScheduleRow {
  readonly id: string;
  readonly type: "separate";
  readonly kindLabel: typeof SEPARATOR_SCHEDULE_COPY.scheduleKindLabel;
  readonly separatorId: string;
  readonly separatorPartId: string | null;
  readonly separatorPartName: string | null;
  readonly atS: number;
  readonly formattedAtS: string;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  /** Linked `face_b` detached partner instance id, or `null` when unjoined. */
  readonly releasedInstanceId: string | null;
  readonly releasedJointId: string | null;
  /** True when `face_b` has no joint (mirrors `separation_unjoined` compile check). */
  readonly faceBUnjoined: boolean;
  /** Simultaneous active thruster advisories overlapping this entry's timestamp `atS`. */
  readonly overlappingThrusterIds: readonly string[];
}

/** Unified row projection for displaying `actuate` and `separate` entries on one time axis. */
export interface UnifiedScheduleRow {
  readonly id: string;
  readonly entryType: "actuate" | "separate";
  readonly kindLabel: string;
  readonly targetId: string;
  readonly startS: number;
  readonly endS: number | null;
  readonly command: number | null;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
}

/**
 * L0 simultaneous separator + thruster advisory (`X-09` DoD #3, `X-11`, SC-15 S14).
 *
 * Distinguishes whether the thruster lies on the detached (`face_b`) subtree that the separator
 * actually releases (`detachedBySeparator === true`) vs. the retained (`face_a`) side, while
 * exposing `precheckOverlap` compatible with `X-11` `SeparationOverlapInput`.
 */
export interface SimultaneousThrusterAdvisory {
  readonly id: string;
  readonly evidenceLevel: "L0";
  readonly severity: "advisory";
  readonly causeKey: "separation_thruster_simultaneous";
  readonly separatorId: string;
  readonly separateEntryId: string;
  readonly actuatorId: string;
  readonly actuateEntryId: string;
  readonly thrusterInstanceId: string;
  readonly atS: number;
  readonly actuateStartS: number;
  readonly actuateEndS: number;
  readonly actuateCommand: number;
  /** True when `thrusterInstanceId` sits on the `face_b` side detached by `separatorId`. */
  readonly detachedBySeparator: boolean;
  /** True when `thrusterInstanceId` sits on the `face_a` side kept by `separatorId`. */
  readonly onRetainedSide: boolean;
  readonly titleKo: string;
  readonly detailKo: string;
  readonly guidanceKo: string;
  readonly pointerBannerKo: string;
  readonly honestyNoteKo: string;
  /** Directly consumable by `apps/studio/src/precheck/checklist.ts` `buildPrecheckChecklist`. */
  readonly precheckOverlap: SeparationOverlapInput;
}

/** Complete inspector view model for a selected separator instance (`SC-15 S14`). */
export interface SeparatorInspectorViewModel {
  readonly separatorId: string;
  readonly partId: string;
  readonly partName: string;
  readonly isValidSeparator: boolean;
  readonly mass: SeparatorParamMetric | null;
  readonly separationImpulse: SeparatorParamMetric | null;
  readonly dimensions: readonly SeparatorParamMetric[];
  readonly simplifiedModelNote: typeof SEPARATOR_SCHEDULE_COPY.simplifiedImpulseNote;
  readonly faceA: SeparatorSideConnection;
  readonly faceB: SeparatorSideConnection;
  /** Existing committed separation entry for this separator (`null` when unscheduled). */
  readonly entry: SeparatorScheduleRow | null;
  /** Additional conflicting entries if loaded from an invalid file (for honest disclosure). */
  readonly duplicateEntries: readonly SeparatorScheduleRow[];
  readonly hasEntry: boolean;
  readonly canAddEntry: boolean;
  readonly faceBUnjoined: boolean;
  readonly faceBUnjoinedNote: string | null;
  readonly advisories: readonly SimultaneousThrusterAdvisory[];
  /** Unified schedule table rows across the whole design, sorted by time ascending. */
  readonly unifiedScheduleRows: readonly UnifiedScheduleRow[];
}

/** Validation outcome for editing a separation trigger time [s]. */
export interface SeparationTimeValidationResult {
  readonly valid: boolean;
  readonly atS: number | null;
  readonly reasonCode:
    | null
    | "empty"
    | "not_finite"
    | "negative"
    | "not_separator"
    | "already_scheduled"
    | "entry_not_found";
  readonly error: string | null;
}

/** Validation outcome for editing a separator's declared `separation_impulse` [N·s]. */
export interface SeparationImpulseValidationResult {
  readonly valid: boolean;
  readonly impulseNs: number | null;
  readonly reasonCode: null | "empty" | "not_finite" | "negative" | "out_of_range";
  readonly error: string | null;
}

/** Inline change notice shown after an edit (`이전 → 새 값` + undo pointer, SC-15 §2). */
export interface SeparatorEditChangeNotice {
  readonly summaryKo: string;
  readonly previousDisplay: string | null;
  readonly nextDisplay: string | null;
  readonly canUndo: boolean;
}

/** Result of executing one schedule or impulse mutation through `SeparatorScheduleController`. */
export interface SeparatorScheduleEditResult {
  readonly accepted: boolean;
  readonly action:
    | "add_separation"
    | "update_separation_time"
    | "remove_separation"
    | "set_separation_impulse";
  readonly separatorId: string;
  readonly entryId: string | null;
  readonly reasonCode: string | null;
  readonly error: string | null;
  readonly command: EditCommand | null;
  readonly publish: Publish | null;
  readonly updatedProject: Project | null;
  readonly revision: number;
  readonly verdictInvalidated: boolean;
  readonly verdictState: VerdictState;
  readonly advisories: readonly SimultaneousThrusterAdvisory[];
  readonly changeNotice: SeparatorEditChangeNotice | null;
}

/** Result of executing one `undo()` or `redo()` step through `SeparatorScheduleController`. */
export interface SeparatorScheduleUndoRedoResult {
  readonly applied: boolean;
  readonly action: "undo" | "redo";
  readonly request: Request | null;
  readonly project: Project;
  readonly revision: number;
  readonly verdictState: VerdictState;
  readonly advisories: readonly SimultaneousThrusterAdvisory[];
  readonly noticeKo: string | null;
}

// ---------------------------------------------------------------------------
// 3. Timeline Separation Marker Types (SC-06 §4.1 / S8 / S10)
// ---------------------------------------------------------------------------

/**
 * Marker kind on the two-lane timeline track.
 * - `"separation"` lives exclusively on lane `"up"` with outline diamond `◇` (`분리`).
 * - `"break"` and `"failure"` live exclusively on lane `"dn"` (`✕ 파단`, `▲ 실패`).
 */
export type TimelineMarkerCategory = "separation" | "break" | "failure";

/** Timeline marker visual shape (strictly distinguishes intended separation from breaks/failures). */
export type TimelineMarkerShape = "diamond" | "cross" | "triangle";

/** Timeline marker rail lane (`up` = intended action `◇`, `dn` = run-induced break/failure `✕`/`▲`). */
export type TimelineMarkerLane = "up" | "dn";

/** Resolved jump target linking a timeline marker to a recorded frame in `TimelineState.frames`. */
export interface SeparationMarkerFrameLink {
  readonly targetTick: number;
  readonly resolvedTick: number | null;
  readonly frameIndex: number;
  readonly simTimeS: number;
  readonly positionPct: number;
  readonly exactTickMatch: boolean;
}

/**
 * One intended-separation marker (`◇ 분리`) extracted from recorded simulation `Frame[]`.
 *
 * Guarantees:
 * - `category === "separation"`
 * - `shape === "diamond"`, `glyph === "◇"`, `label === "분리"`, `lane === "up"`
 * - `reason === "intended_separation"`
 * - `isFailureCause === false` (NEVER mixed into J-06 failure causes or break lists)
 */
export interface TimelineSeparationMarker {
  readonly id: string;
  readonly category: "separation";
  readonly shape: "diamond";
  readonly glyph: typeof SEPARATOR_SCHEDULE_COPY.markerGlyph;
  readonly label: typeof SEPARATOR_SCHEDULE_COPY.markerLabel;
  readonly lane: "up";
  readonly reason: "intended_separation";
  readonly isFailureCause: false;
  readonly tick: number;
  readonly simTimeS: number;
  readonly formattedTimeS: string;
  readonly separatorId: string;
  readonly jointId: string;
  readonly entryId: string | null;
  readonly originLabel: string;
  readonly impulseNs: number;
  readonly impulseUnit: "N*s";
  readonly impulseDisplayUnit: "N·s";
  /** V5 provenance badge of the declared separation impulse (`declared` or `default`). */
  readonly impulseBadge: ValueBadgeKind;
  readonly impulseSource: Source | null;
  readonly timeBadge: "sim";
  readonly simplifiedModelNote: typeof SEPARATOR_SCHEDULE_COPY.simplifiedImpulseNote;
  readonly notFailureCauseNote: typeof SEPARATOR_SCHEDULE_COPY.separationNotCauseNote;
  readonly popoverSummaryKo: string;
  readonly ariaLabelKo: string;
  readonly frameLink: SeparationMarkerFrameLink;
}

/**
 * Companion lower-lane marker (`✕ 파단` or `▲ 실패`) projected alongside separation markers so
 * callers and components can verify & render strict two-lane segregation without ever merging them.
 */
export interface TimelineRunInducedMarker {
  readonly id: string;
  readonly category: "break" | "failure";
  readonly shape: "cross" | "triangle";
  readonly glyph:
    | typeof SEPARATOR_SCHEDULE_COPY.breakMarkerGlyph
    | typeof SEPARATOR_SCHEDULE_COPY.failureMarkerGlyph;
  readonly label: string;
  readonly lane: "dn";
  readonly isFailureCause: boolean;
  readonly tick: number;
  readonly simTimeS: number;
  readonly formattedTimeS: string;
  readonly subjectId: string;
  readonly loadN: number | null;
  readonly thresholdN: number | null;
  readonly popoverSummaryKo: string;
  readonly ariaLabelKo: string;
  readonly frameLink: SeparationMarkerFrameLink;
}

/** Clustered marker chip for closely spaced timestamps on one lane (`+n` popover, SC-06 S8). */
export interface TimelineMarkerCluster<
  TMarker extends { readonly id: string; readonly frameLink: SeparationMarkerFrameLink },
> {
  readonly id: string;
  readonly lane: TimelineMarkerLane;
  readonly positionPct: number;
  readonly primary: TMarker;
  readonly members: readonly TMarker[];
  readonly overflowCount: number;
  readonly badgeText: string | null;
}

/** Complete two-lane marker model separated strictly into `up` (`◇ 분리`) and `dn` (`✕ 파단` / `▲ 실패`). */
export interface SeparationTimelineTrackModel {
  /** Upper-lane intended separation markers (`◇ 분리`, strictly `lane === "up"`). */
  readonly separationMarkers: readonly TimelineSeparationMarker[];
  /** Lower-lane break & failure markers (`✕ 파단` / `▲ 실패`, strictly `lane === "dn"`). */
  readonly runInducedMarkers: readonly TimelineRunInducedMarker[];
  readonly upperClusters: readonly TimelineMarkerCluster<TimelineSeparationMarker>[];
  readonly lowerClusters: readonly TimelineMarkerCluster<TimelineRunInducedMarker>[];
  readonly minSimTimeS: number;
  readonly maxSimTimeS: number;
  readonly totalDurationS: number;
  readonly separationCount: number;
  readonly breakCount: number;
  readonly failureCount: number;
  /** Always `true` when separation markers exist — confirms zero overlap between lanes. */
  readonly strictlySeparatedFromBreaks: boolean;
  readonly legendKo: typeof SEPARATOR_SCHEDULE_COPY.legendText;
  readonly collapsedNonCauseSummaryKo: string | null;
}

/** Result of clicking/activating a separation marker to jump a `TimelineController`. */
export interface SeparationMarkerJumpResult {
  readonly jumped: boolean;
  readonly markerId: string;
  readonly targetTick: number;
  readonly resolvedTick: number | null;
  readonly simTimeS: number;
  readonly playbackStatus: TimelineState["playbackStatus"];
  readonly announcementKo: string;
}

// ---------------------------------------------------------------------------
// 4. Internal Helpers
// ---------------------------------------------------------------------------

function getPartsById(project: Project | null | undefined): ReadonlyMap<string, PartDef> {
  const map = new Map<string, PartDef>();
  for (const part of project?.design?.parts ?? []) {
    map.set(part.id, part);
  }
  return map;
}

function getInstancesById(project: Project | null | undefined): ReadonlyMap<string, Instance> {
  const map = new Map<string, Instance>();
  for (const inst of project?.design?.instances ?? []) {
    map.set(inst.id, inst);
  }
  return map;
}

const PARAM_UNIT_DISPLAY: Readonly<Record<string, string>> = {
  "N*s": "N·s",
  "N*m": "N·m",
  "1": "–",
};

const PARAM_LABEL_DISPLAY: Readonly<Record<string, string>> = {
  mass: SEPARATOR_SCHEDULE_COPY.massFieldLabel,
  [SEPARATOR_IMPULSE_PARAM]: SEPARATOR_SCHEDULE_COPY.impulseFieldLabel,
  radius: "반지름",
  length: "길이",
};

/** Check whether an instance belongs to a `separator` part (`role === "separator"`). */
export function isSeparatorInstance(
  project: Project | null | undefined,
  instanceId: string,
): boolean {
  const inst = project?.design?.instances?.find((i) => i.id === instanceId);
  if (!inst) return false;
  const part = project?.design?.parts?.find((p) => p.id === inst.part);
  return part?.role === "separator";
}

/** List all separator instances in `project` in design instance order. */
export function listSeparatorInstances(project: Project | null | undefined): readonly Instance[] {
  const partsById = getPartsById(project);
  const out: Instance[] = [];
  for (const inst of project?.design?.instances ?? []) {
    const part = partsById.get(inst.part);
    if (part?.role === "separator") {
      out.push(inst);
    }
  }
  return out;
}

/** Resolve the effective parameter value & V5 provenance (`declared` override or part `default`). */
function resolveSeparatorParam(
  instance: Instance,
  paramDef: ParamDef,
): SeparatorParamMetric {
  const override = instance.parameters?.find((p) => p.name === paramDef.name) ?? null;
  const value = override ? override.value : paramDef.default.value;
  const badge: ValueBadgeKind = override ? override.badge : paramDef.default.badge;
  const source: Source = override ? override.source : paramDef.default.source;
  return {
    name: paramDef.name,
    label: PARAM_LABEL_DISPLAY[paramDef.name] ?? paramDef.name,
    value,
    unit: paramDef.unit,
    displayUnit: PARAM_UNIT_DISPLAY[paramDef.unit] ?? paramDef.unit,
    min: paramDef.min.value,
    max: paramDef.max.value,
    badge,
    source,
    isInstanceOverride: override !== null,
  };
}

/** Resolve both `face_a` and `face_b` joint connections for a separator instance. */
export function resolveSeparatorConnections(
  project: Project | null | undefined,
  separatorId: string,
): {
  readonly faceA: SeparatorSideConnection;
  readonly faceB: SeparatorSideConnection;
} {
  const joints = project?.design?.joints ?? [];
  const instancesById = getInstancesById(project);
  const partsById = getPartsById(project);

  const buildSide = (
    face: typeof SEPARATOR_FACE_A | typeof SEPARATOR_FACE_B,
  ): SeparatorSideConnection => {
    for (const j of joints) {
      let partnerRef = null as { readonly instance: string; readonly snap_point: string } | null;
      if (j.a.instance === separatorId && j.a.snap_point === face) {
        partnerRef = j.b;
      } else if (j.b.instance === separatorId && j.b.snap_point === face) {
        partnerRef = j.a;
      }
      if (partnerRef) {
        const partnerInst = instancesById.get(partnerRef.instance);
        const partnerPart = partnerInst ? partsById.get(partnerInst.part) : undefined;
        return {
          face,
          jointId: j.id,
          jointKind: j.kind,
          partnerInstanceId: partnerRef.instance,
          partnerPartId: partnerInst?.part ?? null,
          partnerPartName: partnerPart?.name ?? partnerInst?.part ?? null,
          partnerSnapPoint: partnerRef.snap_point,
          staysWithSeparator: face === SEPARATOR_FACE_A,
        };
      }
    }
    return {
      face,
      jointId: null,
      jointKind: null,
      partnerInstanceId: null,
      partnerPartId: null,
      partnerPartName: null,
      partnerSnapPoint: null,
      staysWithSeparator: face === SEPARATOR_FACE_A,
    };
  };

  return {
    faceA: buildSide(SEPARATOR_FACE_A),
    faceB: buildSide(SEPARATOR_FACE_B),
  };
}

/**
 * Compute the set of instance IDs physically connected to the detached `face_b` side vs.
 * the retained `face_a` side when `separatorId` releases its `face_b` joint.
 *
 * Uses BFS over `design.joints` with the separator's `face_b` joint removed, mirroring the
 * body-tree release topology in `kinetra_engine.compiler.separation`.
 */
export function partitionSeparatorSubtrees(
  project: Project | null | undefined,
  separatorId: string,
): SeparatorSubtreePartition {
  const joints = project?.design?.joints ?? [];
  const { faceB } = resolveSeparatorConnections(project, separatorId);
  const faceBJointId = faceB.jointId;
  const detachedSeed = faceB.partnerInstanceId;

  const adj = new Map<string, string[]>();
  const addEdge = (u: string, v: string): void => {
    const list = adj.get(u) ?? [];
    list.push(v);
    adj.set(u, list);
  };
  for (const j of joints) {
    if (faceBJointId !== null && j.id === faceBJointId) continue;
    addEdge(j.a.instance, j.b.instance);
    addEdge(j.b.instance, j.a.instance);
  }

  const bfs = (seed: string | null): Set<string> => {
    const visited = new Set<string>();
    if (!seed) return visited;
    const queue: string[] = [seed];
    visited.add(seed);
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      for (const next of adj.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return visited;
  };

  const retained = bfs(separatorId);
  const detached = bfs(detachedSeed);
  for (const id of retained) {
    if (id !== detachedSeed) {
      detached.delete(id);
    }
  }

  return {
    faceBJointId,
    detachedInstances: detached,
    retainedInstances: retained,
  };
}

// ---------------------------------------------------------------------------
// 5. Validation & Command Factories (`AddControlEntry`, `ReplaceControlEntry`,
//    `RemoveControlEntry`, `SetParameter`) with V5 `declared` Provenance
// ---------------------------------------------------------------------------

/** Generate a stable, schema-valid separation entry id matching `^[a-z][a-z0-9_-]{0,63}$`. */
export function generateSeparateEntryId(
  separatorId: string,
  existingIds: ReadonlySet<string>,
): string {
  const cleaned = `sep-${separatorId}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "sep-");
  const prefix = (cleaned.length > 0 ? cleaned : "sep").slice(0, 52);
  if (SCHEDULE_ID_PATTERN.test(prefix) && /^[a-z]/.test(prefix) && !existingIds.has(prefix)) {
    return prefix;
  }
  let seq = 1;
  while (existingIds.has(`${prefix}-${seq}`)) {
    seq += 1;
  }
  return `${prefix}-${seq}`;
}

/**
 * Validate a separation trigger time [s] input against `kinetra_core.designspec.SeparateEntry`
 * and X-08 single-separation-per-separator rules.
 */
export function validateSeparationTimeInput(params: {
  readonly rawText: string;
  readonly separatorId: string;
  readonly project?: Project | null;
  readonly existingEntries?: readonly ScheduleEntry[];
  readonly editingEntryId?: string | null;
}): SeparationTimeValidationResult {
  if (params.project && !isSeparatorInstance(params.project, params.separatorId)) {
    return {
      valid: false,
      atS: null,
      reasonCode: "not_separator",
      error: SEPARATOR_SCHEDULE_COPY.notSeparatorRejectionNote,
    };
  }

  const trimmed = params.rawText.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      atS: null,
      reasonCode: "empty",
      error: SEPARATOR_SCHEDULE_COPY.emptyInputNote,
    };
  }

  const atS = Number(trimmed);
  if (!Number.isFinite(atS)) {
    return {
      valid: false,
      atS: null,
      reasonCode: "not_finite",
      error: SEPARATOR_SCHEDULE_COPY.invalidNumberNote,
    };
  }

  if (atS < 0) {
    return {
      valid: false,
      atS: null,
      reasonCode: "negative",
      error: SEPARATOR_SCHEDULE_COPY.negativeTimeRejectionNote,
    };
  }

  const entries = params.existingEntries ?? params.project?.design?.schedule?.entries ?? [];
  const otherForSameSeparator = entries.find(
    (e): e is SeparateEntry =>
      e.type === "separate" &&
      e.separator === params.separatorId &&
      (params.editingEntryId == null || e.id !== params.editingEntryId),
  );
  if (otherForSameSeparator) {
    return {
      valid: false,
      atS: null,
      reasonCode: "already_scheduled",
      error: SEPARATOR_SCHEDULE_COPY.duplicateRejectionNote,
    };
  }

  if (params.editingEntryId != null) {
    const existingTarget = entries.find(
      (e): e is SeparateEntry => e.type === "separate" && e.id === params.editingEntryId,
    );
    if (!existingTarget) {
      return {
        valid: false,
        atS: null,
        reasonCode: "entry_not_found",
        error: SEPARATOR_SCHEDULE_COPY.unknownEntryRejectionNote,
      };
    }
  }

  return {
    valid: true,
    atS,
    reasonCode: null,
    error: null,
  };
}

/**
 * Validate a declared separation impulse [N·s] input (`>= 0`, within part min/max bounds).
 */
export function validateSeparationImpulseInput(params: {
  readonly rawText: string;
  readonly minNs?: number;
  readonly maxNs?: number;
}): SeparationImpulseValidationResult {
  const trimmed = params.rawText.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      impulseNs: null,
      reasonCode: "empty",
      error: SEPARATOR_SCHEDULE_COPY.emptyInputNote,
    };
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      valid: false,
      impulseNs: null,
      reasonCode: "not_finite",
      error: SEPARATOR_SCHEDULE_COPY.invalidNumberNote,
    };
  }

  if (parsed < 0) {
    return {
      valid: false,
      impulseNs: null,
      reasonCode: "negative",
      error: SEPARATOR_SCHEDULE_COPY.negativeImpulseRejectionNote,
    };
  }

  const minNs = params.minNs ?? 0;
  const maxNs = params.maxNs ?? Number.POSITIVE_INFINITY;
  if (parsed < minNs - 1e-12 || parsed > maxNs + 1e-12) {
    return {
      valid: false,
      impulseNs: null,
      reasonCode: "out_of_range",
      error: `선언 분리 충격량은 ${formatActuatorNumber(minNs, 3)} ~ ${formatActuatorNumber(maxNs, 3)} N·s 범위여야 합니다. 값을 저장하지 않았습니다.`,
    };
  }

  return {
    valid: true,
    impulseNs: parsed,
    reasonCode: null,
    error: null,
  };
}

/** Build a protocol `AddControlEntry` command adding a `SeparateEntry` with V5 `declared` badge. */
export function createAddSeparateEntryCommand(params: {
  readonly id: string;
  readonly separatorId: string;
  readonly atS: number;
  readonly declaredBy: string;
  readonly declaredAt: string;
  readonly sourceRef?: string;
  readonly index?: number | null;
}): AddControlEntry {
  const entry: SeparateEntry = {
    type: "separate",
    id: params.id,
    separator: params.separatorId,
    at: params.atS,
    badge: "declared" satisfies Badge,
    source: {
      ref:
        params.sourceRef ??
        `분리 항목 ${params.id} 사용자 선언 (${params.separatorId}: t = ${formatActuatorNumber(params.atS, 3)} s)`,
      declared_by: params.declaredBy,
      declared_at: params.declaredAt,
    },
  };
  const cmd: AddControlEntry = {
    type: "add_control_entry",
    entry,
  };
  if (params.index !== undefined) {
    cmd.index = params.index;
  }
  return cmd;
}

/** Build a protocol `ReplaceControlEntry` command updating a `SeparateEntry`'s trigger time in place. */
export function createReplaceSeparateEntryCommand(params: {
  readonly id: string;
  readonly separatorId: string;
  readonly atS: number;
  readonly declaredBy: string;
  readonly declaredAt: string;
  readonly sourceRef?: string;
}): ReplaceControlEntry {
  const entry: SeparateEntry = {
    type: "separate",
    id: params.id,
    separator: params.separatorId,
    at: params.atS,
    badge: "declared" satisfies Badge,
    source: {
      ref:
        params.sourceRef ??
        `분리 항목 ${params.id} 시점 수정 사용자 선언 (${params.separatorId}: t = ${formatActuatorNumber(params.atS, 3)} s)`,
      declared_by: params.declaredBy,
      declared_at: params.declaredAt,
    },
  };
  return {
    type: "replace_control_entry",
    entry,
  };
}

/** Build a protocol `RemoveControlEntry` command deleting a `SeparateEntry` by id. */
export function createRemoveSeparateEntryCommand(entryId: string): RemoveControlEntry {
  return {
    type: "remove_control_entry",
    id: entryId,
  };
}

/** Build a protocol `SetParameter` command declaring a separator's `separation_impulse` [N·s]. */
export function createSetSeparationImpulseCommand(params: {
  readonly separatorId: string;
  readonly impulseNs: number;
  readonly declaredBy: string;
  readonly declaredAt: string;
  readonly sourceRef?: string;
}): SetParameter {
  const parameter: ParamValue = {
    name: SEPARATOR_IMPULSE_PARAM,
    value: params.impulseNs,
    unit: "N*s",
    badge: "declared" satisfies Badge,
    source: {
      ref:
        params.sourceRef ??
        `분리기 ${params.separatorId} 선언 분리 충격량 사용자 선언 (${formatActuatorNumber(params.impulseNs, 3)} N·s)`,
      declared_by: params.declaredBy,
      declared_at: params.declaredAt,
    },
  };
  return {
    type: "set_parameter",
    instance: params.separatorId,
    parameter,
  };
}

// ---------------------------------------------------------------------------
// 6. Pure Project Command Application & Save/Load Round-Trip Verification
// ---------------------------------------------------------------------------

/**
 * Purely apply separator schedule / impulse `EditCommand`s to a cloned `Project`
 * (`add_control_entry`, `replace_control_entry`, `remove_control_entry`, `set_parameter`).
 *
 * NEVER mutates the caller's `Project` (D1).
 */
export function applySeparatorScheduleCommand(
  project: Project,
  command: Command,
): Project {
  const next: Project = structuredClone(project);
  const commands: readonly EditCommand[] =
    command.type === "batch" ? command.commands : [command];

  const design = next.design ?? (next.design = {});
  const schedule = design.schedule ?? (design.schedule = { entries: [] });
  let scheduleEntries: ScheduleEntry[] = schedule.entries ?? (schedule.entries = []);

  for (const edit of commands) {
    switch (edit.type) {
      case "add_control_entry": {
        const clonedEntry: ScheduleEntry = structuredClone(edit.entry);
        if (
          edit.index !== undefined &&
          edit.index !== null &&
          edit.index >= 0 &&
          edit.index <= scheduleEntries.length
        ) {
          scheduleEntries.splice(edit.index, 0, clonedEntry);
        } else {
          scheduleEntries.push(clonedEntry);
        }
        break;
      }
      case "replace_control_entry": {
        const idx = scheduleEntries.findIndex((e) => e.id === edit.entry.id);
        if (idx >= 0) {
          scheduleEntries[idx] = structuredClone(edit.entry);
        }
        break;
      }
      case "remove_control_entry": {
        scheduleEntries = scheduleEntries.filter((e) => e.id !== edit.id);
        schedule.entries = scheduleEntries;
        break;
      }
      case "set_parameter": {
        const instances: Instance[] = design.instances ?? [];
        const inst = instances.find((i) => i.id === edit.instance);
        if (inst) {
          const instParams: ParamValue[] = inst.parameters ?? (inst.parameters = []);
          const idx = instParams.findIndex((p) => p.name === edit.parameter.name);
          const clonedParam: ParamValue = structuredClone(edit.parameter);
          if (idx >= 0) {
            instParams[idx] = clonedParam;
          } else if (
            edit.index !== undefined &&
            edit.index !== null &&
            edit.index >= 0 &&
            edit.index <= instParams.length
          ) {
            instParams.splice(edit.index, 0, clonedParam);
          } else {
            instParams.push(clonedParam);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  return next;
}

/**
 * Serialize and parse a `Project` through JSON to support/verify deterministic save round-trip
 * of `SeparateEntry` items and `separation_impulse` overrides (`X-09` DoD #1 & #4).
 */
export function roundTripProjectJson(project: Project): Project {
  const serialized = JSON.stringify(project);
  return JSON.parse(serialized) as Project;
}

// ---------------------------------------------------------------------------
// 7. L0 Simultaneous Separator + Thruster Advisory Detector (X-09 / X-11)
// ---------------------------------------------------------------------------

/**
 * Detect every L0 simultaneous-firing overlap where a thruster actuator is actively firing
 * (`command > 0` during `[start, end)`) at the same timestamp `at` as a scheduled `SeparateEntry`.
 *
 * For each overlap, determines via joint-graph topology (`partitionSeparatorSubtrees`) whether the
 * thruster sits on the `face_b` subtree detached by that separator (`detachedBySeparator === true`)
 * so both the inspector pointer banner (SC-15 S14) and `X-11` `buildPrecheckChecklist` surface the
 * exact L0 advisory without auto-fixing.
 */
export function detectSimultaneousSeparatorThrusters(
  project: Project | null | undefined,
  options: {
    readonly toleranceS?: number;
    /** When `true`, restrict exclusively to thrusters on the detached `face_b` subtree. Default `false` (reports all active thrusters, flagging `detachedBySeparator`). */
    readonly detachedOnly?: boolean;
  } = {},
): readonly SimultaneousThrusterAdvisory[] {
  if (!project?.design) return [];
  const tol = options.toleranceS ?? DEFAULT_SEPARATION_OVERLAP_TOLERANCE_S;
  const detachedOnly = options.detachedOnly ?? false;
  const entries = project.design.schedule?.entries ?? [];
  const actuators = project.design.actuators ?? [];
  if (entries.length === 0 || actuators.length === 0) return [];

  const actuatorsById = new Map<string, Actuator>();
  for (const act of actuators) {
    actuatorsById.set(act.id, act);
  }

  const separateEntries: SeparateEntry[] = [];
  const actuateEntries: ActuateEntry[] = [];
  for (const entry of entries) {
    if (entry.type === "separate") separateEntries.push(entry);
    else if (entry.type === "actuate") actuateEntries.push(entry);
  }

  if (separateEntries.length === 0 || actuateEntries.length === 0) return [];

  const subtreeCache = new Map<string, SeparatorSubtreePartition>();
  const getSubtrees = (sepId: string): SeparatorSubtreePartition => {
    let cached = subtreeCache.get(sepId);
    if (!cached) {
      cached = partitionSeparatorSubtrees(project, sepId);
      subtreeCache.set(sepId, cached);
    }
    return cached;
  };

  const advisories: SimultaneousThrusterAdvisory[] = [];

  for (const sep of separateEntries) {
    const subtrees = getSubtrees(sep.separator);
    for (const actEntry of actuateEntries) {
      if (actEntry.command <= 0) continue;
      const act = actuatorsById.get(actEntry.actuator);
      if (!act || act.kind !== "thruster") continue;

      const overlaps =
        sep.at >= actEntry.start - tol && sep.at < actEntry.end + tol;
      if (!overlaps) continue;

      const detachedBySeparator = subtrees.detachedInstances.has(act.instance);
      const onRetainedSide = subtrees.retainedInstances.has(act.instance);
      if (detachedOnly && !detachedBySeparator) continue;

      const atText = formatActuatorNumber(sep.at, 3);
      const startText = formatActuatorNumber(actEntry.start, 3);
      const endText = formatActuatorNumber(actEntry.end, 3);
      const titleKo = detachedBySeparator
        ? SEPARATOR_SCHEDULE_COPY.simultaneousThrusterTitle
        : SEPARATOR_SCHEDULE_COPY.simultaneousThrusterAnyTitle;
      const relationNote = detachedBySeparator
        ? "이 분리기가 떼어 내는 쪽(face_b)에 붙은 추력기입니다."
        : onRetainedSide
          ? "분리기가 유지하는 쪽(face_a)에 붙은 추력기입니다."
          : "같은 시점에 점화 중인 추력기입니다.";
      const detailKo = `시점 t = ${atText} s에 분리기(${sep.separator})와 추력기(${act.id}, 구간 [${startText}, ${endText}) s)가 동시에 작동합니다. ${relationNote}`;
      const pointerBannerKo = `같은 시점(${atText} s)에 추력기 ${act.id}이 작동합니다 · L0 점검 알림 · ${SEPARATOR_SCHEDULE_COPY.viewPrecheckButton}`;

      advisories.push({
        id: `sep-thruster:${sep.id}:${actEntry.id}`,
        evidenceLevel: "L0",
        severity: "advisory",
        causeKey: "separation_thruster_simultaneous",
        separatorId: sep.separator,
        separateEntryId: sep.id,
        actuatorId: act.id,
        actuateEntryId: actEntry.id,
        thrusterInstanceId: act.instance,
        atS: sep.at,
        actuateStartS: actEntry.start,
        actuateEndS: actEntry.end,
        actuateCommand: actEntry.command,
        detachedBySeparator,
        onRetainedSide,
        titleKo,
        detailKo,
        guidanceKo: SEPARATOR_SCHEDULE_COPY.simultaneousThrusterGuidance,
        pointerBannerKo,
        honestyNoteKo: SEPARATOR_SCHEDULE_COPY.l0AdvisoryHonestyNote,
        precheckOverlap: {
          separatorId: sep.separator,
          actuatorId: act.id,
          thrusterInstanceId: act.instance,
          separateEntryId: sep.id,
          actuateEntryId: actEntry.id,
          atS: sep.at,
        },
      });
    }
  }

  advisories.sort(
    (a, b) =>
      (a.detachedBySeparator === b.detachedBySeparator ? 0 : a.detachedBySeparator ? -1 : 1) ||
      a.atS - b.atS ||
      a.separatorId.localeCompare(b.separatorId) ||
      a.actuatorId.localeCompare(b.actuatorId),
  );

  return advisories;
}

/**
 * Build an integrated `X-11` L0 precheck checklist incorporating X-09 simultaneous separator+thruster
 * advisories cleanly (deduplicated into one `separation_thruster_simultaneous` L0 advisory row).
 */
export function buildSeparatorPrecheckReport(
  project: Project,
  options: {
    readonly toleranceS?: number;
    readonly engineOnline?: boolean;
  } = {},
): PrecheckChecklistReport {
  const advisories = detectSimultaneousSeparatorThrusters(project, {
    toleranceS: options.toleranceS,
  });
  return buildPrecheckChecklist({
    project,
    engineOnline: options.engineOnline ?? true,
    separationOverlaps: advisories.map((a) => a.precheckOverlap),
    options: {
      separationTimeToleranceS: options.toleranceS ?? DEFAULT_SEPARATION_OVERLAP_TOLERANCE_S,
    },
  });
}

// ---------------------------------------------------------------------------
// 8. Inspector & Unified Schedule View-Model Builders (SC-15 S14)
// ---------------------------------------------------------------------------

/** Build unified time-sorted schedule rows mixing `actuate` and `separate` entries on one time axis. */
export function buildUnifiedScheduleRows(
  project: Project | null | undefined,
): readonly UnifiedScheduleRow[] {
  const entries = project?.design?.schedule?.entries ?? [];
  const rows: UnifiedScheduleRow[] = entries.map((entry) => {
    if (entry.type === "separate") {
      return {
        id: entry.id,
        entryType: "separate",
        kindLabel: SEPARATOR_SCHEDULE_COPY.scheduleKindLabel,
        targetId: entry.separator,
        startS: entry.at,
        endS: null,
        command: null,
        badge: entry.badge,
        source: entry.source,
      };
    }
    return {
      id: entry.id,
      entryType: "actuate",
      kindLabel: SEPARATOR_SCHEDULE_COPY.actuateKindLabel,
      targetId: entry.actuator,
      startS: entry.start,
      endS: entry.end,
      command: entry.command,
      badge: entry.badge,
      source: entry.source,
    };
  });

  rows.sort(
    (a, b) =>
      a.startS - b.startS ||
      (a.entryType === b.entryType ? 0 : a.entryType === "separate" ? -1 : 1) ||
      a.id.localeCompare(b.id),
  );
  return rows;
}

/** Build all `SeparatorScheduleRow` entries in `project` sorted by `at` ascending. */
export function buildSeparatorScheduleRows(
  project: Project | null | undefined,
  options: { readonly toleranceS?: number } = {},
): readonly SeparatorScheduleRow[] {
  const entries = project?.design?.schedule?.entries ?? [];
  const instancesById = getInstancesById(project);
  const partsById = getPartsById(project);
  const advisories = detectSimultaneousSeparatorThrusters(project, {
    toleranceS: options.toleranceS,
  });

  const overlapsByEntryId = new Map<string, string[]>();
  for (const adv of advisories) {
    const list = overlapsByEntryId.get(adv.separateEntryId) ?? [];
    if (!list.includes(adv.actuatorId)) {
      list.push(adv.actuatorId);
    }
    overlapsByEntryId.set(adv.separateEntryId, list);
  }

  const rows: SeparatorScheduleRow[] = [];
  for (const entry of entries) {
    if (entry.type !== "separate") continue;
    const inst = instancesById.get(entry.separator);
    const part = inst ? partsById.get(inst.part) : undefined;
    const { faceB } = resolveSeparatorConnections(project, entry.separator);
    rows.push({
      id: entry.id,
      type: "separate",
      kindLabel: SEPARATOR_SCHEDULE_COPY.scheduleKindLabel,
      separatorId: entry.separator,
      separatorPartId: inst?.part ?? null,
      separatorPartName: part?.name ?? null,
      atS: entry.at,
      formattedAtS: formatSimTimeS(entry.at),
      badge: entry.badge,
      source: entry.source,
      releasedInstanceId: faceB.partnerInstanceId,
      releasedJointId: faceB.jointId,
      faceBUnjoined: faceB.jointId === null,
      overlappingThrusterIds: overlapsByEntryId.get(entry.id) ?? [],
    });
  }

  rows.sort(
    (a, b) =>
      a.atS - b.atS ||
      a.separatorId.localeCompare(b.separatorId) ||
      a.id.localeCompare(b.id),
  );
  return rows;
}

/**
 * Build the complete SC-15 S14 `SeparatorInspectorViewModel` for one separator instance in `project`.
 * Returns `null` if `separatorId` does not exist or is not a separator part.
 */
export function buildSeparatorInspectorViewModel(
  project: Project | null | undefined,
  separatorId: string,
  options: { readonly toleranceS?: number } = {},
): SeparatorInspectorViewModel | null {
  if (!project?.design) return null;
  const instance = project.design.instances?.find((i) => i.id === separatorId);
  if (!instance) return null;
  const part = project.design.parts?.find((p) => p.id === instance.part);
  if (!part || part.role !== "separator") return null;

  let mass: SeparatorParamMetric | null = null;
  let separationImpulse: SeparatorParamMetric | null = null;
  const dimensions: SeparatorParamMetric[] = [];

  for (const pDef of part.parameters ?? []) {
    const metric = resolveSeparatorParam(instance, pDef);
    if (pDef.name === (part.mass_parameter ?? "mass")) {
      mass = metric;
    } else if (pDef.name === SEPARATOR_IMPULSE_PARAM) {
      separationImpulse = metric;
    } else if (pDef.unit === "m") {
      dimensions.push(metric);
    }
  }

  const { faceA, faceB } = resolveSeparatorConnections(project, separatorId);
  const allSepRows = buildSeparatorScheduleRows(project, options).filter(
    (r) => r.separatorId === separatorId,
  );
  const primaryEntry = allSepRows[0] ?? null;
  const duplicateEntries = allSepRows.slice(1);
  const advisories = detectSimultaneousSeparatorThrusters(project, {
    toleranceS: options.toleranceS,
  }).filter((a) => a.separatorId === separatorId);

  const faceBUnjoined = faceB.jointId === null;

  return {
    separatorId,
    partId: part.id,
    partName: part.name,
    isValidSeparator: true,
    mass,
    separationImpulse,
    dimensions,
    simplifiedModelNote: SEPARATOR_SCHEDULE_COPY.simplifiedImpulseNote,
    faceA,
    faceB,
    entry: primaryEntry,
    duplicateEntries,
    hasEntry: primaryEntry !== null,
    canAddEntry: primaryEntry === null,
    faceBUnjoined,
    faceBUnjoinedNote: faceBUnjoined ? SEPARATOR_SCHEDULE_COPY.unjoinedFaceBWarning : null,
    advisories,
    unifiedScheduleRows: buildUnifiedScheduleRows(project),
  };
}

// ---------------------------------------------------------------------------
// 9. Stateful Separator Schedule Controller (Commands, Undo/Redo, Round-Trip)
// ---------------------------------------------------------------------------

interface SeparatorHistoryRecord {
  readonly action: SeparatorScheduleEditResult["action"];
  readonly separatorId: string;
  readonly commandId: string;
  readonly command: EditCommand;
  readonly beforeProject: Project;
  readonly afterProject: Project;
  readonly beforeVerdictState: VerdictState;
  readonly afterVerdictState: VerdictState;
  readonly noticeKo: string;
}

export interface SeparatorScheduleControllerOptions {
  readonly project: Project;
  readonly baseRevision?: number;
  readonly origin?: Origin;
  readonly declaredBy?: string;
  readonly nowIso?: () => string;
  readonly currentVerdict?: VerdictState;
  readonly overlapToleranceS?: number;
  readonly idGenerator?: CommandIdGenerator;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
}

/**
 * Stateful, transport-agnostic controller managing separator schedule CRUD (`add_control_entry`,
 * `replace_control_entry`, `remove_control_entry`), declared separation impulse edits
 * (`set_parameter`), L0 simultaneous-thruster advisories, wire `Publish`/`Request` emission,
 * verdict invalidation, and one-step undo/redo (`X-09`, SC-15 S14).
 *
 * Follows `client-adapter.md` D1: never mutates the caller's input `Project`.
 */
export class SeparatorScheduleController {
  private project: Project;
  private baseRevision: number;
  private verdictState: VerdictState;
  private readonly origin: Origin;
  private readonly declaredBy: string;
  private readonly nowIso: () => string;
  private readonly overlapToleranceS: number;
  private readonly idGen: CommandIdGenerator;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;
  private readonly undoStack: SeparatorHistoryRecord[] = [];
  private readonly redoStack: SeparatorHistoryRecord[] = [];
  private lastChangeNotice: SeparatorEditChangeNotice | null = null;

  constructor(options: SeparatorScheduleControllerOptions) {
    this.project = structuredClone(options.project);
    this.baseRevision = Math.max(0, Math.trunc(options.baseRevision ?? 0));
    this.verdictState = options.currentVerdict ?? "none";
    this.origin = options.origin ?? "mouse";
    this.declaredBy = options.declaredBy ?? "studio-user";
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.overlapToleranceS = options.overlapToleranceS ?? DEFAULT_SEPARATION_OVERLAP_TOLERANCE_S;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("sep-sched");
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
  }

  getProject(): Project {
    return this.project;
  }

  getRevision(): number {
    return this.baseRevision;
  }

  getVerdictState(): VerdictState {
    return this.verdictState;
  }

  getLastChangeNotice(): SeparatorEditChangeNotice | null {
    return this.lastChangeNotice;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  getInspectorViewModel(separatorId: string): SeparatorInspectorViewModel | null {
    return buildSeparatorInspectorViewModel(this.project, separatorId, {
      toleranceS: this.overlapToleranceS,
    });
  }

  getAdvisories(): readonly SimultaneousThrusterAdvisory[] {
    return detectSimultaneousSeparatorThrusters(this.project, {
      toleranceS: this.overlapToleranceS,
    });
  }

  getPrecheckReport(engineOnline = true): PrecheckChecklistReport {
    return buildSeparatorPrecheckReport(this.project, {
      toleranceS: this.overlapToleranceS,
      engineOnline,
    });
  }

  /** Export JSON string of the current project for persistence/round-trip verification. */
  exportProjectJson(): string {
    return JSON.stringify(this.project);
  }

  /** Add a new `SeparateEntry` for `separatorId` at `rawTimeText` [s] (V5 `declared`). */
  addSeparation(params: {
    readonly separatorId: string;
    readonly rawTimeText: string;
    readonly entryId?: string;
    readonly declaredBy?: string;
    readonly declaredAt?: string;
  }): SeparatorScheduleEditResult {
    const validation = validateSeparationTimeInput({
      rawText: params.rawTimeText,
      separatorId: params.separatorId,
      project: this.project,
    });
    if (!validation.valid || validation.atS === null) {
      return this.rejectedResult("add_separation", params.separatorId, null, validation.reasonCode, validation.error);
    }

    const existingIds = new Set(
      (this.project.design?.schedule?.entries ?? []).map((e) => e.id),
    );
    const id =
      params.entryId && SCHEDULE_ID_PATTERN.test(params.entryId) && !existingIds.has(params.entryId)
        ? params.entryId
        : generateSeparateEntryId(params.separatorId, existingIds);

    const cmd = createAddSeparateEntryCommand({
      id,
      separatorId: params.separatorId,
      atS: validation.atS,
      declaredBy: params.declaredBy ?? this.declaredBy,
      declaredAt: params.declaredAt ?? this.nowIso(),
    });

    const nextDisplay = formatSimTimeS(validation.atS);
    return this.commitEdit({
      action: "add_separation",
      separatorId: params.separatorId,
      entryId: id,
      command: cmd,
      previousDisplay: null,
      nextDisplay,
      summaryKo: `분리 항목 추가 (${params.separatorId}: ${nextDisplay})`,
    });
  }

  /** Update an existing `SeparateEntry`'s trigger timestamp [s] in place (V5 `declared`). */
  updateSeparationTime(params: {
    readonly entryId: string;
    readonly rawTimeText: string;
    readonly declaredBy?: string;
    readonly declaredAt?: string;
  }): SeparatorScheduleEditResult {
    const existing = (this.project.design?.schedule?.entries ?? []).find(
      (e): e is SeparateEntry => e.type === "separate" && e.id === params.entryId,
    );
    if (!existing) {
      return this.rejectedResult(
        "update_separation_time",
        "",
        params.entryId,
        "entry_not_found",
        SEPARATOR_SCHEDULE_COPY.unknownEntryRejectionNote,
      );
    }

    const validation = validateSeparationTimeInput({
      rawText: params.rawTimeText,
      separatorId: existing.separator,
      project: this.project,
      editingEntryId: existing.id,
    });
    if (!validation.valid || validation.atS === null) {
      return this.rejectedResult(
        "update_separation_time",
        existing.separator,
        existing.id,
        validation.reasonCode,
        validation.error,
      );
    }

    const cmd = createReplaceSeparateEntryCommand({
      id: existing.id,
      separatorId: existing.separator,
      atS: validation.atS,
      declaredBy: params.declaredBy ?? this.declaredBy,
      declaredAt: params.declaredAt ?? this.nowIso(),
    });

    const prevDisplay = formatSimTimeS(existing.at);
    const nextDisplay = formatSimTimeS(validation.atS);
    return this.commitEdit({
      action: "update_separation_time",
      separatorId: existing.separator,
      entryId: existing.id,
      command: cmd,
      previousDisplay: prevDisplay,
      nextDisplay,
      summaryKo: `분리 시점 변경 (${prevDisplay} → ${nextDisplay})`,
    });
  }

  /** Remove an existing `SeparateEntry` by id. */
  removeSeparation(entryId: string): SeparatorScheduleEditResult {
    const existing = (this.project.design?.schedule?.entries ?? []).find(
      (e): e is SeparateEntry => e.type === "separate" && e.id === entryId,
    );
    if (!existing) {
      return this.rejectedResult(
        "remove_separation",
        "",
        entryId,
        "entry_not_found",
        SEPARATOR_SCHEDULE_COPY.unknownEntryRejectionNote,
      );
    }

    const cmd = createRemoveSeparateEntryCommand(existing.id);
    const prevDisplay = formatSimTimeS(existing.at);
    return this.commitEdit({
      action: "remove_separation",
      separatorId: existing.separator,
      entryId: existing.id,
      command: cmd,
      previousDisplay: prevDisplay,
      nextDisplay: "없음",
      summaryKo: `분리 항목 삭제 (${existing.separator}: ${prevDisplay} → 없음)`,
    });
  }

  /** Update a separator instance's declared `separation_impulse` [N·s] (0 allowed, V5 `declared`). */
  setSeparationImpulse(params: {
    readonly separatorId: string;
    readonly rawImpulseText: string;
    readonly declaredBy?: string;
    readonly declaredAt?: string;
  }): SeparatorScheduleEditResult {
    const vm = this.getInspectorViewModel(params.separatorId);
    if (!vm || !vm.separationImpulse) {
      return this.rejectedResult(
        "set_separation_impulse",
        params.separatorId,
        null,
        "not_separator",
        SEPARATOR_SCHEDULE_COPY.notSeparatorRejectionNote,
      );
    }

    const validation = validateSeparationImpulseInput({
      rawText: params.rawImpulseText,
      minNs: vm.separationImpulse.min,
      maxNs: vm.separationImpulse.max,
    });
    if (!validation.valid || validation.impulseNs === null) {
      return this.rejectedResult(
        "set_separation_impulse",
        params.separatorId,
        null,
        validation.reasonCode,
        validation.error,
      );
    }

    const cmd = createSetSeparationImpulseCommand({
      separatorId: params.separatorId,
      impulseNs: validation.impulseNs,
      declaredBy: params.declaredBy ?? this.declaredBy,
      declaredAt: params.declaredAt ?? this.nowIso(),
    });

    const prevDisplay = `${formatActuatorNumber(vm.separationImpulse.value, 3)} N·s`;
    const nextDisplay = `${formatActuatorNumber(validation.impulseNs, 3)} N·s`;
    return this.commitEdit({
      action: "set_separation_impulse",
      separatorId: params.separatorId,
      entryId: null,
      command: cmd,
      previousDisplay: prevDisplay,
      nextDisplay,
      summaryKo: `선언 분리 충격량 변경 (${prevDisplay} → ${nextDisplay})`,
    });
  }

  /** Undo the most recent separator edit in one step, emitting wire `Request("undo")`. */
  undo(): SeparatorScheduleUndoRedoResult {
    const record = this.undoStack.pop();
    if (!record) {
      return {
        applied: false,
        action: "undo",
        request: null,
        project: this.project,
        revision: this.baseRevision,
        verdictState: this.verdictState,
        advisories: this.getAdvisories(),
        noticeKo: null,
      };
    }

    this.redoStack.push(record);
    this.project = record.beforeProject;
    this.baseRevision = Math.max(0, this.baseRevision - 1);
    this.verdictState = record.beforeVerdictState;
    this.lastChangeNotice = {
      summaryKo: `되돌림: ${record.noticeKo}`,
      previousDisplay: null,
      nextDisplay: null,
      canUndo: this.undoStack.length > 0,
    };

    const request = buildUndoRedoRequest({
      id: this.idGen.next("undo"),
      action: "undo",
      origin: this.origin,
    });
    this.onRequest?.(request);

    return {
      applied: true,
      action: "undo",
      request,
      project: this.project,
      revision: this.baseRevision,
      verdictState: this.verdictState,
      advisories: this.getAdvisories(),
      noticeKo: this.lastChangeNotice.summaryKo,
    };
  }

  /** Redo the most recently undone separator edit in one step, emitting wire `Request("redo")`. */
  redo(): SeparatorScheduleUndoRedoResult {
    const record = this.redoStack.pop();
    if (!record) {
      return {
        applied: false,
        action: "redo",
        request: null,
        project: this.project,
        revision: this.baseRevision,
        verdictState: this.verdictState,
        advisories: this.getAdvisories(),
        noticeKo: null,
      };
    }

    this.undoStack.push(record);
    this.project = record.afterProject;
    this.baseRevision += 1;
    this.verdictState = record.afterVerdictState;
    this.lastChangeNotice = {
      summaryKo: `다시 적용: ${record.noticeKo}`,
      previousDisplay: null,
      nextDisplay: null,
      canUndo: this.undoStack.length > 0,
    };

    const request = buildUndoRedoRequest({
      id: this.idGen.next("redo"),
      action: "redo",
      origin: this.origin,
    });
    this.onRequest?.(request);

    return {
      applied: true,
      action: "redo",
      request,
      project: this.project,
      revision: this.baseRevision,
      verdictState: this.verdictState,
      advisories: this.getAdvisories(),
      noticeKo: this.lastChangeNotice.summaryKo,
    };
  }

  private commitEdit(params: {
    readonly action: SeparatorScheduleEditResult["action"];
    readonly separatorId: string;
    readonly entryId: string | null;
    readonly command: EditCommand;
    readonly previousDisplay: string | null;
    readonly nextDisplay: string | null;
    readonly summaryKo: string;
  }): SeparatorScheduleEditResult {
    const beforeProject = this.project;
    const beforeVerdictState = this.verdictState;
    const afterProject = applySeparatorScheduleCommand(beforeProject, params.command);
    const commandId = this.idGen.next(params.action);
    const publish = buildPublishMessage({
      id: commandId,
      baseRevision: this.baseRevision,
      command: params.command,
      origin: this.origin,
    });

    const verdictInvalidated = beforeVerdictState === "valid";
    const afterVerdictState: VerdictState = verdictInvalidated ? "invalid" : beforeVerdictState;

    this.project = afterProject;
    this.baseRevision += 1;
    this.verdictState = afterVerdictState;
    this.undoStack.push({
      action: params.action,
      separatorId: params.separatorId,
      commandId,
      command: params.command,
      beforeProject,
      afterProject,
      beforeVerdictState,
      afterVerdictState,
      noticeKo: params.summaryKo,
    });
    this.redoStack.length = 0;

    const changeNotice: SeparatorEditChangeNotice = {
      summaryKo: params.summaryKo,
      previousDisplay: params.previousDisplay,
      nextDisplay: params.nextDisplay,
      canUndo: true,
    };
    this.lastChangeNotice = changeNotice;
    this.onPublish?.(publish);

    return {
      accepted: true,
      action: params.action,
      separatorId: params.separatorId,
      entryId: params.entryId,
      reasonCode: null,
      error: null,
      command: params.command,
      publish,
      updatedProject: afterProject,
      revision: this.baseRevision,
      verdictInvalidated,
      verdictState: afterVerdictState,
      advisories: this.getAdvisories(),
      changeNotice,
    };
  }

  private rejectedResult(
    action: SeparatorScheduleEditResult["action"],
    separatorId: string,
    entryId: string | null,
    reasonCode: string | null,
    error: string | null,
  ): SeparatorScheduleEditResult {
    return {
      accepted: false,
      action,
      separatorId,
      entryId,
      reasonCode,
      error,
      command: null,
      publish: null,
      updatedProject: null,
      revision: this.baseRevision,
      verdictInvalidated: false,
      verdictState: this.verdictState,
      advisories: this.getAdvisories(),
      changeNotice: null,
    };
  }
}

// ---------------------------------------------------------------------------
// 10. Timeline Separation Markers (`◇ 분리`) Extraction, Clustering & Jump
// ---------------------------------------------------------------------------

/** Type guard: strictly identifies an intended separation event (`kind === "separation"` & `reason === "intended_separation"`). */
export function isIntendedSeparationEvent(
  event: NonNullable<Frame["events"]>[number],
): event is SeparationEvent {
  return event.kind === "separation" && event.reason === "intended_separation";
}

/** Type guard: strictly identifies a joint break event (`kind === "break"` & `reason === "over_threshold"`). */
export function isOverThresholdBreakEvent(
  event: NonNullable<Frame["events"]>[number],
): event is BreakEvent {
  return event.kind === "break" && event.reason === "over_threshold";
}

function normalizeFrameSlots(
  frames: readonly (Frame | TimelineFrameEntry)[],
): {
  readonly timelineEntries: readonly TimelineFrameEntry[];
  readonly rawFrames: readonly Frame[];
  readonly minSimTimeS: number;
  readonly maxSimTimeS: number;
} {
  const rawFrames: Frame[] = [];
  const timelineEntries: TimelineFrameEntry[] = [];

  for (let i = 0; i < frames.length; i += 1) {
    const item = frames[i]!;
    if ("frame" in item && item.frame) {
      timelineEntries.push(item);
      rawFrames.push(item.frame);
    } else {
      const f = item as Frame;
      rawFrames.push(f);
      timelineEntries.push({
        index: i,
        tick: f.tick,
        simTimeS: f.sim_time_s,
        receivedWallMs: null,
        frame: f,
        posesByBody: {},
      });
    }
  }

  const minSimTimeS = timelineEntries.length > 0 ? timelineEntries[0]!.simTimeS : 0;
  const maxSimTimeS =
    timelineEntries.length > 0 ? timelineEntries[timelineEntries.length - 1]!.simTimeS : 0;

  return { timelineEntries, rawFrames, minSimTimeS, maxSimTimeS };
}

function resolveMarkerFrameLink(params: {
  readonly targetTick: number;
  readonly targetTimeS: number;
  readonly entries: readonly TimelineFrameEntry[];
  readonly minSimTimeS: number;
  readonly maxSimTimeS: number;
  readonly totalDurationS: number;
}): SeparationMarkerFrameLink {
  const { targetTick, targetTimeS, entries, minSimTimeS, totalDurationS } = params;
  const clampedPct =
    totalDurationS > 0
      ? Math.max(0, Math.min(100, ((targetTimeS - minSimTimeS) / totalDurationS) * 100))
      : 0;

  if (entries.length === 0) {
    return {
      targetTick,
      resolvedTick: null,
      frameIndex: -1,
      simTimeS: targetTimeS,
      positionPct: clampedPct,
      exactTickMatch: false,
    };
  }

  const idxByTick = findNearestFrameIndexByTick(entries, targetTick);
  const entry =
    idxByTick >= 0 ? entries[idxByTick]! : entries[findNearestFrameIndexByTime(entries, targetTimeS)]!;
  return {
    targetTick,
    resolvedTick: entry.tick,
    frameIndex: entry.index,
    simTimeS: entry.simTimeS,
    positionPct: clampedPct,
    exactTickMatch: entry.tick === targetTick,
  };
}

function resolveSeparatorImpulseProvenance(
  project: Project | null | undefined,
  separatorId: string,
): { readonly badge: ValueBadgeKind; readonly source: Source | null } {
  if (!project?.design) return { badge: "declared", source: null };
  const inst = project.design.instances?.find((i) => i.id === separatorId);
  if (!inst) return { badge: "declared", source: null };
  const override = inst.parameters?.find((p) => p.name === SEPARATOR_IMPULSE_PARAM);
  if (override) {
    return { badge: override.badge, source: override.source };
  }
  const part = project.design.parts?.find((p) => p.id === inst.part);
  const pDef = part?.parameters?.find((p) => p.name === SEPARATOR_IMPULSE_PARAM);
  if (pDef) {
    return { badge: pDef.default.badge, source: pDef.default.source };
  }
  return { badge: "declared", source: null };
}

/** Cluster markers on one lane whose horizontal positions lie within `gapPct` (SC-06 S8 `+n`). */
export function clusterLaneMarkers<
  TMarker extends {
    readonly id: string;
    readonly lane: TimelineMarkerLane;
    readonly frameLink: SeparationMarkerFrameLink;
  },
>(
  markers: readonly TMarker[],
  gapPct = DEFAULT_SEPARATION_CLUSTER_GAP_PCT,
): readonly TimelineMarkerCluster<TMarker>[] {
  if (markers.length === 0) return [];
  const sorted = [...markers].sort(
    (a, b) => a.frameLink.positionPct - b.frameLink.positionPct || a.id.localeCompare(b.id),
  );
  const clusters: TimelineMarkerCluster<TMarker>[] = [];
  let group: TMarker[] = [sorted[0]!];

  const flush = (): void => {
    const primary = group[0]!;
    const overflow = group.length - 1;
    clusters.push({
      id: `cluster:${primary.lane}:${primary.id}`,
      lane: primary.lane,
      positionPct: primary.frameLink.positionPct,
      primary,
      members: group,
      overflowCount: overflow,
      badgeText: overflow > 0 ? `+${overflow}` : null,
    });
  };

  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i]!;
    const anchor = group[0]!;
    if (curr.frameLink.positionPct - anchor.frameLink.positionPct <= gapPct) {
      group.push(curr);
    } else {
      flush();
      group = [curr];
    }
  }
  flush();

  return clusters;
}

/**
 * Extract timeline separation markers (`◇ 분리`, upper lane `"up"`) and companion break/failure
 * markers (`✕ 파단` / `▲ 실패`, lower lane `"dn"`) from recorded simulation frames.
 *
 * Strictly enforces SC-06 §4.1 / S8 / S10:
 * - Intended separations (`kind === "separation"`, `reason === "intended_separation"`) NEVER appear
 *   in `runInducedMarkers` and ALWAYS have `shape: "diamond"`, `glyph: "◇"`, `label: "분리"`,
 *   `lane: "up"`, `isFailureCause: false`.
 * - Joint breaks (`kind === "break"`, `reason === "over_threshold"`) NEVER appear in
 *   `separationMarkers` and ALWAYS have `shape: "cross"`, `glyph: "✕"`, `label: "파단"`, `lane: "dn"`.
 */
export function extractSeparationTimelineTrack(params: {
  readonly frames: readonly (Frame | TimelineFrameEntry)[];
  readonly project?: Project | null;
  readonly plannedDurationS?: number | null;
  readonly failureMarkers?: readonly {
    readonly id: string;
    readonly tick: number;
    readonly simTimeS: number;
    readonly label: string;
    readonly subjectId: string;
    readonly summaryKo: string;
  }[];
  readonly clusterGapPct?: number;
}): SeparationTimelineTrackModel {
  const { timelineEntries, rawFrames, minSimTimeS, maxSimTimeS } = normalizeFrameSlots(
    params.frames,
  );
  const spanFromFrames = Math.max(0, maxSimTimeS - minSimTimeS);
  const plannedSpan =
    params.plannedDurationS != null && Number.isFinite(params.plannedDurationS)
      ? Math.max(0, params.plannedDurationS - minSimTimeS)
      : 0;
  const totalDurationS = Math.max(spanFromFrames, plannedSpan);

  const separationMarkers: TimelineSeparationMarker[] = [];
  const runInducedMarkers: TimelineRunInducedMarker[] = [];
  let breakCount = 0;
  let failureCount = 0;

  for (let fi = 0; fi < rawFrames.length; fi += 1) {
    const frame = rawFrames[fi]!;
    const events = frame.events;
    if (!events || events.length === 0) continue;

    for (let ei = 0; ei < events.length; ei += 1) {
      const ev = events[ei]!;
      if (isIntendedSeparationEvent(ev)) {
        const frameLink = resolveMarkerFrameLink({
          targetTick: ev.tick,
          targetTimeS: frame.sim_time_s,
          entries: timelineEntries,
          minSimTimeS,
          maxSimTimeS,
          totalDurationS,
        });
        const prov = resolveSeparatorImpulseProvenance(params.project, ev.separator);
        const formattedTimeS = formatSimTimeS(frame.sim_time_s);
        const impulseText = `${formatActuatorNumber(ev.impulse.value, 3)} N·s`;
        const originLabel =
          ev.entry !== null
            ? `${SEPARATOR_SCHEDULE_COPY.scheduledSeparationOrigin} (${ev.entry})`
            : SEPARATOR_SCHEDULE_COPY.manualSeparationOrigin;
        const popoverSummaryKo = `분리 · ${ev.separator} · ${formattedTimeS} · ${impulseText} · ${SEPARATOR_SCHEDULE_COPY.separationNotCauseNote} · ${SEPARATOR_SCHEDULE_COPY.simplifiedImpulseNote}`;

        separationMarkers.push({
          id: `sep:${ev.tick}:${ev.separator}:${ev.joint}:${ei}`,
          category: "separation",
          shape: "diamond",
          glyph: SEPARATOR_SCHEDULE_COPY.markerGlyph,
          label: SEPARATOR_SCHEDULE_COPY.markerLabel,
          lane: "up",
          reason: "intended_separation",
          isFailureCause: false,
          tick: ev.tick,
          simTimeS: frame.sim_time_s,
          formattedTimeS,
          separatorId: ev.separator,
          jointId: ev.joint,
          entryId: ev.entry,
          originLabel,
          impulseNs: ev.impulse.value,
          impulseUnit: "N*s",
          impulseDisplayUnit: "N·s",
          impulseBadge: prov.badge,
          impulseSource: prov.source,
          timeBadge: "sim",
          simplifiedModelNote: SEPARATOR_SCHEDULE_COPY.simplifiedImpulseNote,
          notFailureCauseNote: SEPARATOR_SCHEDULE_COPY.separationNotCauseNote,
          popoverSummaryKo,
          ariaLabelKo: `의도한 분리 표식 ${ev.separator}, ${formatSimTimeAria(frame.sim_time_s)}, ${impulseText}, 실패 원인이 아닙니다`,
          frameLink,
        });
      } else if (isOverThresholdBreakEvent(ev)) {
        breakCount += 1;
        const frameLink = resolveMarkerFrameLink({
          targetTick: ev.tick,
          targetTimeS: frame.sim_time_s,
          entries: timelineEntries,
          minSimTimeS,
          maxSimTimeS,
          totalDurationS,
        });
        const formattedTimeS = formatSimTimeS(frame.sim_time_s);
        const loadText = `${formatActuatorNumber(ev.load.value, 3)} N`;
        const thresholdText = `${formatActuatorNumber(ev.threshold.value, 3)} N`;
        runInducedMarkers.push({
          id: `brk:${ev.tick}:${ev.joint}:${ei}`,
          category: "break",
          shape: "cross",
          glyph: SEPARATOR_SCHEDULE_COPY.breakMarkerGlyph,
          label: SEPARATOR_SCHEDULE_COPY.breakMarkerLabel,
          lane: "dn",
          isFailureCause: false,
          tick: ev.tick,
          simTimeS: frame.sim_time_s,
          formattedTimeS,
          subjectId: ev.joint,
          loadN: ev.load.value,
          thresholdN: ev.threshold.value,
          popoverSummaryKo: `파단 · ${ev.joint} · 하중 ${loadText} / 임계 ${thresholdText} · ${formattedTimeS} · ${SEPARATOR_SCHEDULE_COPY.breakSimplifiedNote}`,
          ariaLabelKo: `파단 표식 ${ev.joint}, ${formatSimTimeAria(frame.sim_time_s)}, 하중 ${loadText}, 임계 ${thresholdText}`,
          frameLink,
        });
      }
    }
  }

  for (const fm of params.failureMarkers ?? []) {
    failureCount += 1;
    const frameLink = resolveMarkerFrameLink({
      targetTick: fm.tick,
      targetTimeS: fm.simTimeS,
      entries: timelineEntries,
      minSimTimeS,
      maxSimTimeS,
      totalDurationS,
    });
    runInducedMarkers.push({
      id: fm.id,
      category: "failure",
      shape: "triangle",
      glyph: SEPARATOR_SCHEDULE_COPY.failureMarkerGlyph,
      label: fm.label,
      lane: "dn",
      isFailureCause: true,
      tick: fm.tick,
      simTimeS: fm.simTimeS,
      formattedTimeS: formatSimTimeS(fm.simTimeS),
      subjectId: fm.subjectId,
      loadN: null,
      thresholdN: null,
      popoverSummaryKo: fm.summaryKo,
      ariaLabelKo: `실패 표식 ${fm.label}, ${formatSimTimeAria(fm.simTimeS)}`,
      frameLink,
    });
  }

  separationMarkers.sort(
    (a, b) => a.tick - b.tick || a.simTimeS - b.simTimeS || a.separatorId.localeCompare(b.separatorId),
  );
  runInducedMarkers.sort(
    (a, b) => a.tick - b.tick || a.simTimeS - b.simTimeS || a.id.localeCompare(b.id),
  );

  const gapPct = params.clusterGapPct ?? DEFAULT_SEPARATION_CLUSTER_GAP_PCT;
  const upperClusters = clusterLaneMarkers(separationMarkers, gapPct);
  const lowerClusters = clusterLaneMarkers(runInducedMarkers, gapPct);

  const strictlySeparatedFromBreaks =
    separationMarkers.every(
      (m) => m.lane === "up" && m.shape === "diamond" && m.glyph === "◇" && !m.isFailureCause,
    ) &&
    runInducedMarkers.every(
      (m) =>
        m.lane === "dn" &&
        (m.shape === "cross" || m.shape === "triangle") &&
        (m.glyph === "✕" || m.glyph === "▲"),
    );

  const collapsedNonCauseSummaryKo =
    separationMarkers.length > 0
      ? `의도한 분리 · ${separationMarkers.length}건 기록 · 실패 원인이 아닙니다`
      : null;

  return {
    separationMarkers,
    runInducedMarkers,
    upperClusters,
    lowerClusters,
    minSimTimeS,
    maxSimTimeS,
    totalDurationS,
    separationCount: separationMarkers.length,
    breakCount,
    failureCount,
    strictlySeparatedFromBreaks,
    legendKo: SEPARATOR_SCHEDULE_COPY.legendText,
    collapsedNonCauseSummaryKo,
  };
}

/**
 * Jump a `TimelineController` directly to the tick of a clicked/activated separation marker (`◇ 분리`).
 * Never mutates the read-only `Project` or alters recorded trajectory frames (V4).
 */
export function jumpTimelineToSeparationMarker(
  controller: TimelineController,
  marker: TimelineSeparationMarker,
): SeparationMarkerJumpResult {
  if (controller.state.frames.length === 0) {
    return {
      jumped: false,
      markerId: marker.id,
      targetTick: marker.tick,
      resolvedTick: null,
      simTimeS: marker.simTimeS,
      playbackStatus: controller.state.playbackStatus,
      announcementKo: "실행 프레임이 없어 분리 시점으로 이동할 수 없습니다.",
    };
  }

  const nextState = controller.scrubToTick(marker.tick);
  const resolvedTick = nextState.currentTick;
  const resolvedTimeS = nextState.currentSimTimeS;

  return {
    jumped: resolvedTick !== null,
    markerId: marker.id,
    targetTick: marker.tick,
    resolvedTick,
    simTimeS: resolvedTimeS,
    playbackStatus: nextState.playbackStatus,
    announcementKo: `분리 표식 ${marker.separatorId} 시점(${formatSimTimeAria(resolvedTimeS)}, 틱 ${resolvedTick ?? marker.tick})으로 이동했습니다.`,
  };
}

/** Keyboard navigation helper across upper-lane separation markers (`←` / `→` / `Home` / `End`). */
export function selectAdjacentSeparationMarker(
  markers: readonly TimelineSeparationMarker[],
  activeMarkerId: string | null,
  direction: "prev" | "next" | "first" | "last",
): TimelineSeparationMarker | null {
  if (markers.length === 0) return null;
  if (direction === "first") return markers[0]!;
  if (direction === "last") return markers[markers.length - 1]!;
  const currentIdx = activeMarkerId
    ? markers.findIndex((m) => m.id === activeMarkerId)
    : -1;
  if (currentIdx < 0) {
    return direction === "next" ? markers[0]! : markers[markers.length - 1]!;
  }
  const nextIdx =
    direction === "next"
      ? (currentIdx + 1) % markers.length
      : (currentIdx - 1 + markers.length) % markers.length;
  return markers[nextIdx]!;
}

/** Audit any user-visible string against forbidden honesty / competitor / energy-source terms. */
export function auditSeparatorScheduleText(text: string): readonly string[] {
  const hits: string[] = [];
  for (const term of FORBIDDEN_SEPARATOR_SCHEDULE_TERMS) {
    if (text.includes(term)) {
      hits.push(term);
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// 11. Accessible SVG Glyphs & React Components (SC-15 S14 / SC-06 S8)
// ---------------------------------------------------------------------------

/** Outline-only diamond glyph `◇` for intended separations. */
function SeparationDiamondSvg(): ReactElement {
  return createElement(
    "svg",
    {
      width: 14,
      height: 14,
      viewBox: "0 0 14 14",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinejoin: "round",
      "aria-hidden": true,
      "data-marker-glyph": "diamond",
    },
    createElement("path", { d: "M7 1.5L12.5 7 7 12.5 1.5 7z" }),
  );
}

/** Cross `✕` or triangle `▲` glyph for lower-lane run-induced break/failure markers. */
function RunInducedMarkerSvg({
  shape,
}: {
  readonly shape: "cross" | "triangle";
}): ReactElement {
  if (shape === "triangle") {
    return createElement(
      "svg",
      {
        width: 14,
        height: 14,
        viewBox: "0 0 14 14",
        "aria-hidden": true,
        "data-marker-glyph": "triangle",
      },
      createElement("path", { d: "M7 1.5l6 11H1z", fill: "currentColor" }),
    );
  }
  return createElement(
    "svg",
    {
      width: 14,
      height: 14,
      viewBox: "0 0 14 14",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      "aria-hidden": true,
      "data-marker-glyph": "cross",
    },
    createElement("path", { d: "M2.5 2.5l9 9M11.5 2.5l-9 9" }),
  );
}

export interface SeparatorScheduleInspectorProps {
  readonly viewModel: SeparatorInspectorViewModel;
  readonly changeNotice?: SeparatorEditChangeNotice | null;
  readonly canUndo?: boolean;
  readonly canRedo?: boolean;
  readonly onAddSeparation: (rawTimeText: string) => SeparatorScheduleEditResult | void;
  readonly onUpdateSeparationTime: (
    entryId: string,
    rawTimeText: string,
  ) => SeparatorScheduleEditResult | void;
  readonly onRemoveSeparation: (entryId: string) => SeparatorScheduleEditResult | void;
  readonly onSetImpulse?: (rawImpulseText: string) => SeparatorScheduleEditResult | void;
  readonly onUndo?: () => void;
  readonly onRedo?: () => void;
  readonly onOpenPrecheck?: () => void;
}

/**
 * SC-15 S14 Separator Schedule Inspector Panel (`SeparatorScheduleInspector`).
 *
 * - Displays mass, declared separation impulse (0 allowed, `사용자 선언`/`기본값` badge +
 *   `"단순화 모델: 선언 분리 충격량"`), zero energy-source fields, and read-only `face_a`/`face_b` links.
 * - Edits the single `SeparateEntry` trigger time [s] (`분리 시점`), emitting commands with V5
 *   `declared` badge; rejects a second separation on the same separator or negative values cleanly.
 * - Surfaces L0 simultaneous thruster advisory pointers (`점검 보기`) without auto-fixing.
 * - Zero `primary` buttons inside the inspector (SC-15 hard constraint).
 */
export function SeparatorScheduleInspector(
  props: SeparatorScheduleInspectorProps,
): ReactElement {
  const {
    viewModel,
    changeNotice = null,
    canUndo = false,
    canRedo = false,
    onAddSeparation,
    onUpdateSeparationTime,
    onRemoveSeparation,
    onSetImpulse,
    onUndo,
    onRedo,
    onOpenPrecheck,
  } = props;

  const [sectionOpen, setSectionOpen] = useState(true);
  const [timeDraft, setTimeDraft] = useState(
    viewModel.entry ? String(viewModel.entry.atS) : "1.5",
  );
  const [impulseDraft, setImpulseDraft] = useState(
    viewModel.separationImpulse ? String(viewModel.separationImpulse.value) : "0",
  );
  const [timeError, setTimeError] = useState<string | null>(null);
  const [impulseError, setImpulseError] = useState<string | null>(null);

  const commitTime = (): void => {
    const res = viewModel.entry
      ? onUpdateSeparationTime(viewModel.entry.id, timeDraft)
      : onAddSeparation(timeDraft);
    if (res && !res.accepted) {
      setTimeError(res.error);
    } else {
      setTimeError(null);
    }
  };

  const commitImpulse = (): void => {
    if (!onSetImpulse) return;
    const res = onSetImpulse(impulseDraft);
    if (res && !res.accepted) {
      setImpulseError(res.error);
    } else {
      setImpulseError(null);
    }
  };

  const handleTimeKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitTime();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setTimeDraft(viewModel.entry ? String(viewModel.entry.atS) : "1.5");
      setTimeError(null);
    }
  };

  const handleImpulseKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitImpulse();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setImpulseDraft(
        viewModel.separationImpulse ? String(viewModel.separationImpulse.value) : "0",
      );
      setImpulseError(null);
    }
  };

  const sectionHeaderText = viewModel.hasEntry
    ? `${SEPARATOR_SCHEDULE_COPY.sectionTitle} · ${viewModel.entry!.formattedAtS}`
    : SEPARATOR_SCHEDULE_COPY.emptySectionHeader;

  return createElement(
    "section",
    {
      className: "kin-separator-inspector",
      "data-separator-inspector": "x09",
      "data-separator-id": viewModel.separatorId,
      "aria-label": `분리기 인스펙터 ${viewModel.separatorId}`,
    },
    createElement(
      "div",
      { className: "kin-separator-inspector__header" },
      createElement("strong", null, viewModel.partName),
      createElement("span", { "data-separator-instance-id": "true" }, viewModel.separatorId),
    ),
    viewModel.mass
      ? createElement(
          "div",
          { className: "kin-separator-inspector__row", "data-separator-field": "mass" },
          createElement("span", null, viewModel.mass.label),
          createElement(
            "span",
            { className: "kin-mono" },
            `${formatActuatorNumber(viewModel.mass.value, 3)} ${viewModel.mass.displayUnit}`,
          ),
          createElement(ValueBadge, { kind: viewModel.mass.badge }),
        )
      : null,
    viewModel.separationImpulse
      ? createElement(
          "div",
          {
            className: "kin-separator-inspector__row",
            "data-separator-field": SEPARATOR_IMPULSE_PARAM,
            "data-invalid": impulseError ? "true" : undefined,
          },
          createElement(
            "label",
            { htmlFor: `sep-impulse-${viewModel.separatorId}` },
            SEPARATOR_SCHEDULE_COPY.impulseFieldLabel,
          ),
          createElement("input", {
            id: `sep-impulse-${viewModel.separatorId}`,
            type: "text",
            inputMode: "decimal",
            value: impulseDraft,
            "aria-invalid": impulseError ? "true" : undefined,
            "data-separator-impulse-input": "true",
            onChange: (e) => setImpulseDraft(e.currentTarget.value),
            onKeyDown: handleImpulseKeyDown,
          }),
          createElement("span", null, viewModel.separationImpulse.displayUnit),
          createElement(ValueBadge, { kind: viewModel.separationImpulse.badge }),
          onSetImpulse
            ? createElement(
                "button",
                {
                  type: "button",
                  "data-ctl": "충격량 적용",
                  onClick: commitImpulse,
                },
                "적용",
              )
            : null,
          createElement(
            "p",
            { "data-separator-simplified-note": "true" },
            viewModel.simplifiedModelNote,
          ),
          impulseError
            ? createElement(
                "p",
                { role: "alert", "data-separator-impulse-error": "true" },
                impulseError,
              )
            : null,
        )
      : null,

    createElement(
      "div",
      { className: "kin-separator-inspector__schedule" },
      createElement(
        "button",
        {
          type: "button",
          "aria-expanded": sectionOpen,
          "data-ctl": "분리 시점 머리",
          onClick: () => setSectionOpen((prev) => !prev),
        },
        sectionHeaderText,
      ),
      sectionOpen
        ? createElement(
            "div",
            { className: "kin-separator-inspector__schedule-body" },
            createElement(
              "div",
              { "data-separator-connections": "true" },
              createElement("span", null, SEPARATOR_SCHEDULE_COPY.attachedPartsLabel),
              createElement(
                "div",
                { "data-separator-face": SEPARATOR_FACE_A },
                `${SEPARATOR_SCHEDULE_COPY.faceALabel}: ${viewModel.faceA.partnerInstanceId ?? SEPARATOR_SCHEDULE_COPY.unjoinedLabel}`,
              ),
              createElement(
                "div",
                { "data-separator-face": SEPARATOR_FACE_B },
                `${SEPARATOR_SCHEDULE_COPY.faceBLabel}: ${viewModel.faceB.partnerInstanceId ?? SEPARATOR_SCHEDULE_COPY.unjoinedLabel}`,
              ),
            ),
            viewModel.faceBUnjoinedNote
              ? createElement(
                  "p",
                  { "data-separator-unjoined-note": "true" },
                  viewModel.faceBUnjoinedNote,
                )
              : null,

            createElement(
              "div",
              {
                className: "kin-separator-inspector__time-field",
                "data-invalid": timeError ? "true" : undefined,
              },
              createElement(
                "label",
                { htmlFor: `sep-time-${viewModel.separatorId}` },
                SEPARATOR_SCHEDULE_COPY.timeFieldLabel,
              ),
              createElement("input", {
                id: `sep-time-${viewModel.separatorId}`,
                type: "text",
                inputMode: "decimal",
                value: timeDraft,
                "aria-invalid": timeError ? "true" : undefined,
                "data-separator-time-input": "true",
                onChange: (e) => setTimeDraft(e.currentTarget.value),
                onKeyDown: handleTimeKeyDown,
              }),
              createElement("span", null, "s"),
              createElement(ValueBadge, {
                kind: viewModel.entry ? viewModel.entry.badge : "declared",
              }),
              createElement(
                "button",
                {
                  type: "button",
                  "data-ctl": viewModel.hasEntry
                    ? SEPARATOR_SCHEDULE_COPY.saveTimeButton
                    : SEPARATOR_SCHEDULE_COPY.addEntryButton,
                  onClick: commitTime,
                },
                viewModel.hasEntry
                  ? SEPARATOR_SCHEDULE_COPY.saveTimeButton
                  : SEPARATOR_SCHEDULE_COPY.addEntryButton,
              ),
              viewModel.hasEntry
                ? createElement(
                    "button",
                    {
                      type: "button",
                      "data-ctl": SEPARATOR_SCHEDULE_COPY.removeEntryButton,
                      onClick: () => {
                        setTimeError(null);
                        onRemoveSeparation(viewModel.entry!.id);
                      },
                    },
                    SEPARATOR_SCHEDULE_COPY.removeEntryButton,
                  )
                : null,
            ),
            timeError
              ? createElement(
                  "p",
                  { role: "alert", "data-separator-time-error": "true" },
                  timeError,
                )
              : null,

            viewModel.advisories.length > 0
              ? createElement(
                  "div",
                  {
                    role: "status",
                    "data-separator-advisories": "true",
                    "data-evidence-level": "L0",
                  },
                  ...viewModel.advisories.map((adv) =>
                    createElement(
                      "div",
                      {
                        key: adv.id,
                        "data-separator-advisory-id": adv.id,
                        "data-detached-thruster": adv.detachedBySeparator ? "true" : "false",
                      },
                      createElement("span", null, `${SEPARATOR_SCHEDULE_COPY.l0AdvisoryBadge} · `),
                      createElement("span", null, adv.detailKo),
                      onOpenPrecheck
                        ? createElement(
                            "button",
                            {
                              type: "button",
                              "data-ctl": SEPARATOR_SCHEDULE_COPY.viewPrecheckButton,
                              onClick: onOpenPrecheck,
                            },
                            SEPARATOR_SCHEDULE_COPY.viewPrecheckButton,
                          )
                        : null,
                    ),
                  ),
                )
              : null,

            changeNotice
              ? createElement(
                  "div",
                  { "data-separator-change-notice": "true" },
                  createElement("span", null, changeNotice.summaryKo),
                  onUndo && canUndo
                    ? createElement(
                        "button",
                        {
                          type: "button",
                          "data-ctl": SEPARATOR_SCHEDULE_COPY.undoButton,
                          onClick: onUndo,
                        },
                        SEPARATOR_SCHEDULE_COPY.undoButton,
                      )
                    : null,
                  onRedo && canRedo
                    ? createElement(
                        "button",
                        {
                          type: "button",
                          "data-ctl": SEPARATOR_SCHEDULE_COPY.redoButton,
                          onClick: onRedo,
                        },
                        SEPARATOR_SCHEDULE_COPY.redoButton,
                      )
                    : null,
                )
              : null,

            createElement(
              "p",
              { "data-separator-scope-note": "true" },
              SEPARATOR_SCHEDULE_COPY.noStagingScopeNote,
            ),
          )
        : null,
    ),
  );
}

export interface TimelineSeparationMarkerRailProps {
  readonly model: SeparationTimelineTrackModel;
  readonly activeMarkerId?: string | null;
  readonly invalidated?: boolean;
  readonly onSelectSeparationMarker: (marker: TimelineSeparationMarker) => void;
  readonly onSelectRunInducedMarker?: (marker: TimelineRunInducedMarker) => void;
}

/**
 * SC-06 S8 Two-Lane Timeline Separation Marker Rail (`TimelineSeparationMarkerRail`).
 *
 * - Upper lane (`data-marker-lane="up"`): `◇ 분리` intended separation markers ONLY.
 * - Lower lane (`data-marker-lane="dn"`): `✕ 파단` / `▲ 실패` run-induced markers ONLY.
 * - Every marker carries an outline/shape SVG, an always-visible Korean label (`분리` vs. `파단`),
 *   keyboard navigation (`←`/`→`/`Home`/`End`/`Escape`), and a one-line honest popover.
 * - Zero raw color literals; zero `primary` buttons.
 */
export function TimelineSeparationMarkerRail(
  props: TimelineSeparationMarkerRailProps,
): ReactElement {
  const {
    model,
    activeMarkerId = null,
    invalidated = false,
    onSelectSeparationMarker,
    onSelectRunInducedMarker,
  } = props;

  const [openPopoverId, setOpenPopoverId] = useState<string | null>(activeMarkerId);

  const activeSepMarker =
    model.separationMarkers.find((m) => m.id === (openPopoverId ?? activeMarkerId)) ?? null;
  const activeRunMarker =
    model.runInducedMarkers.find((m) => m.id === (openPopoverId ?? activeMarkerId)) ?? null;

  const handleSeparationRailKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpenPopoverId(null);
      return;
    }
    if (model.separationMarkers.length === 0) return;
    let next: TimelineSeparationMarker | null = null;
    if (e.key === "ArrowRight") {
      next = selectAdjacentSeparationMarker(model.separationMarkers, activeMarkerId, "next");
    } else if (e.key === "ArrowLeft") {
      next = selectAdjacentSeparationMarker(model.separationMarkers, activeMarkerId, "prev");
    } else if (e.key === "Home") {
      next = selectAdjacentSeparationMarker(model.separationMarkers, activeMarkerId, "first");
    } else if (e.key === "End") {
      next = selectAdjacentSeparationMarker(model.separationMarkers, activeMarkerId, "last");
    }
    if (next) {
      e.preventDefault();
      setOpenPopoverId(next.id);
      onSelectSeparationMarker(next);
    }
  };

  return createElement(
    "div",
    {
      className: "kin-sep-timeline-rail",
      "data-separation-marker-rail": "x09",
      "data-invalidated": invalidated ? "true" : "false",
      "data-strictly-separated": model.strictlySeparatedFromBreaks ? "true" : "false",
      role: "group",
      "aria-label": "타임라인 분리 및 파단 표식 줄",
    },
    createElement(
      "div",
      { className: "kin-sep-timeline-rail__legend", "data-marker-legend": "true" },
      model.legendKo,
    ),

    createElement(
      "div",
      {
        className: "kin-sep-timeline-rail__lane kin-sep-timeline-rail__lane--up",
        "data-marker-lane": "up",
        role: "toolbar",
        "aria-label": "의도한 분리 표식 줄",
        onKeyDown: handleSeparationRailKeyDown,
      },
      ...model.upperClusters.map((cluster) => {
        const marker = cluster.primary;
        const isSelected = activeMarkerId === marker.id || openPopoverId === marker.id;
        return createElement(
          "button",
          {
            key: cluster.id,
            type: "button",
            className: "kin-sep-timeline-rail__marker",
            style: { left: `${cluster.positionPct.toFixed(2)}%` },
            "data-marker-kind": "separation",
            "data-marker-shape": "diamond",
            "data-marker-lane": "up",
            "data-marker-id": marker.id,
            "data-marker-tick": String(marker.tick),
            "data-is-failure-cause": "false",
            "aria-pressed": isSelected,
            "aria-label": marker.ariaLabelKo,
            onClick: () => {
              setOpenPopoverId(marker.id);
              onSelectSeparationMarker(marker);
            },
          },
          createElement(SeparationDiamondSvg),
          createElement("span", { "data-marker-glyph-text": "true" }, marker.glyph),
          createElement("span", { "data-marker-label": "true" }, marker.label),
          cluster.badgeText
            ? createElement("span", { "data-marker-overflow": "true" }, cluster.badgeText)
            : null,
        );
      }),
    ),

    createElement(
      "div",
      {
        className: "kin-sep-timeline-rail__lane kin-sep-timeline-rail__lane--dn",
        "data-marker-lane": "dn",
        role: "toolbar",
        "aria-label": "파단 및 실패 표식 줄",
      },
      ...model.lowerClusters.map((cluster) => {
        const marker = cluster.primary;
        const isSelected = activeMarkerId === marker.id || openPopoverId === marker.id;
        return createElement(
          "button",
          {
            key: cluster.id,
            type: "button",
            className: "kin-sep-timeline-rail__marker",
            style: { left: `${cluster.positionPct.toFixed(2)}%` },
            "data-marker-kind": marker.category,
            "data-marker-shape": marker.shape,
            "data-marker-lane": "dn",
            "data-marker-id": marker.id,
            "data-marker-tick": String(marker.tick),
            "data-is-failure-cause": marker.isFailureCause ? "true" : "false",
            "aria-pressed": isSelected,
            "aria-label": marker.ariaLabelKo,
            onClick: () => {
              setOpenPopoverId(marker.id);
              onSelectRunInducedMarker?.(marker);
            },
          },
          createElement(RunInducedMarkerSvg, { shape: marker.shape }),
          createElement("span", { "data-marker-glyph-text": "true" }, marker.glyph),
          createElement("span", { "data-marker-label": "true" }, marker.label),
          cluster.badgeText
            ? createElement("span", { "data-marker-overflow": "true" }, cluster.badgeText)
            : null,
        );
      }),
    ),

    activeSepMarker
      ? createElement(
          "div",
          {
            role: "dialog",
            "aria-label": "분리 표식 요약",
            "data-marker-popover": "separation",
          },
          createElement("span", null, activeSepMarker.popoverSummaryKo),
          createElement(ValueBadge, { kind: activeSepMarker.timeBadge }),
          createElement(ValueBadge, { kind: activeSepMarker.impulseBadge }),
        )
      : activeRunMarker
        ? createElement(
            "div",
            {
              role: "dialog",
              "aria-label": "파단 또는 실패 표식 요약",
              "data-marker-popover": activeRunMarker.category,
            },
            createElement("span", null, activeRunMarker.popoverSummaryKo),
            createElement(ValueBadge, { kind: "sim" }),
          )
        : null,

    model.collapsedNonCauseSummaryKo
      ? createElement(
          "p",
          { "data-non-cause-separation-summary": "true" },
          model.collapsedNonCauseSummaryKo,
        )
      : null,
  );
}
