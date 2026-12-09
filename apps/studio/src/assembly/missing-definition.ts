/**
 * Missing-definition detection, placeholder display contract, run/verdict/export lock gate,
 * candidate catalog reconnection suggestions, atomic reconnect/delete commands with undo/redo,
 * V5 badge transition, and shared-play read-only mode (`C-07`, Issue #456; SC-15 S15 & S16).
 *
 * Design & honesty invariants (`docs/plan/values.md` V1, V3, V5; `docs/architecture/missing-definitions.md` C-06;
 * `design/briefs/sc-15.md` 4.3, S15, S16; `design/exports/sc-15/source/S15.dc.html`, `S16.dc.html`):
 * - **Never fabricates geometry, mass, or inertia**:
 *   - A missing-part placeholder renders in the viewport as a neutral, non-geometric marker
 *     (crosshair/diamond indicator at `instance.pose.position` with `"정의 없음: <ID>"`, never a
 *     fabricated box/mesh) and shows `"형상 없음"` with empty mass & inertia (`value: null`,
 *     display `"–"`, label `"정의 없음"`).
 *   - A missing-material placeholder retains its part shape/snap points (matching C-06
 *     `packages/core/src/kinetra_core/missing.py`), while leaving mass & inertia empty
 *     (`value: null`, `"–"`, `"정의 없음"`) because material density is absent.
 * - **Run / Verdict / Export lock gate (SC-15 S16, C-06 `BlockedOperation`)**:
 *   - Whenever any part or material definition is missing, `compile`, `run`, `verdict`, and
 *     `export_halo` are blocked (`ariaDisabled: true`, focusable — never inert `disabled` so the
 *     user can always open the reason popover) with the explicit list of missing definition IDs
 *     and per-item `"다시 연결"` / `"지우기"` actions.
 *   - Shared play pages (`SC-09` / `SC-15 S15(e)`) reuse the exact same `"정의 없음"` display
 *     without edit/reconnect/delete actions, keep recorded trajectory playback unlocked
 *     (`playbackAllowed: true`), and block only re-run (`rerunAllowed: false`,
 *     `"기록된 궤적은 재생됩니다. 다시 실행은 막혀 있습니다"`).
 * - **Candidate catalog reconnection (no auto-download / no marketplace — out of scope)**:
 *   - Suggests compatible definitions strictly from local/built-in catalogs
 *     (`BUILTIN_PART_DEFS` / `BUILTIN_MATERIAL_CATALOG`), definitions already carried by the
 *     project, or caller-supplied local catalogs.
 *   - Filters part candidates by joint snap-point compatibility (`snap.id`, `snap.kind`, and
 *     `accepts` against partner snaps) and parameter name/unit/range compatibility so every
 *     compatible suggestion satisfies C-06 core validation (`RelinkInstance` / `AddPartDef`).
 * - **Atomic commands & undo/redo parity (C-02b / C-06)**:
 *   - Reconnecting a missing part via same-ID catalog definition emits `AddPartDef` (one atomic
 *     command unlocking every placeholder referencing that ID).
 *   - Reconnecting to a different definition ID emits a single atomic `Command` / `CommandBatch`
 *     (`[add_part_def?, relink_instance...]`), preserving pose and joint references.
 *   - Reconnecting a missing material emits `AddMaterialDef` (for same ID) or
 *     `CommandBatch([add_material_def?, set_instance_material...])` (for another material).
 *   - Deleting placeholder instances delegates to `planDeleteInstances` (`RemoveAssumption?`,
 *     `RemoveJoint*`, `RemoveInstance*`) as one atomic command reversible by one `undo` (with
 *     confirmation dialog default focus on `"취소"`, matching SC-15 S15(d)).
 *   - Every reconnect updates V5 provenance badges directly from the connected definition's
 *     authoritative `Source` & `Badge` (e.g. `"cite"` / `"default"` / `"declared"`) and
 *     invalidates any active `"valid"` verdict (`"무효: 설계 변경"`, D5).
 * - Zero hardcoded planet gravity or liquid density literals.
 */

import type {
  AddMaterialDef,
  AddPartDef,
  BlockedOperation,
  Command,
  EditCommand,
  Instance,
  Joint,
  Material,
  MissingDefinition,
  Origin,
  ParamDef,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  Reason,
  Ref,
  RelinkInstance,
  Request,
  SetInstanceMaterial,
  SnapPoint,
  Source,
  VerdictState,
  WorldPosition,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, type ValueBadgeKind } from "@kinetra/ui";
import {
  buildAtomicCommand,
  buildPublishMessage,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../gizmo/commands.ts";
import {
  BUILTIN_MATERIAL_CATALOG,
  BUILTIN_PART_DEFS,
  buildPartLibraryEntry,
  formatLibraryNumber,
  formatUnit,
  type PartLibraryEntry,
  type PartMaterialOption,
  type PartValueRow,
} from "../library/catalog.ts";
import type { StudioMode, VerdictInvalidationReason } from "../state.ts";
import { planDeleteInstances, type DeleteInstancesResult } from "./ops.ts";
import {
  formatPoseDegrees,
  formatPoseMeters,
  POSE_VERDICT_INVALIDATED_LABEL,
  POSE_WORLD_FRAME_LABEL,
  poseToNumericPose,
  type EulerAnglesDeg,
} from "./pose-input.ts";

// ---------------------------------------------------------------------------
// 1. Canonical SC-15 S15 / S16 Copy Constants & Tokens
// ---------------------------------------------------------------------------

export const MISSING_DEF_LABEL_KO = "정의 없음" as const;
export const MISSING_DEF_EMPTY_VALUE_GLYPH = "–" as const;
export const MISSING_DEF_PLACEHOLDER_KIND_KO = "자리표시" as const;
export const MISSING_DEF_NO_SHAPE_LABEL_KO = "형상 없음" as const;
export const MISSING_DEF_BLOCKING_TAG_KO = "실행을 막음" as const;
export const MISSING_DEF_BLOCKING_GLYPH = "■" as const;
export const MISSING_DEF_ACTION_RECONNECT_KO = "다시 연결" as const;
export const MISSING_DEF_ACTION_CONNECT_KO = "연결" as const;
export const MISSING_DEF_ACTION_DELETE_KO = "지우기" as const;
export const MISSING_DEF_ACTION_CANCEL_KO = "취소" as const;
export const MISSING_DEF_ACTION_UNDO_KO = "되돌리기" as const;
export const MISSING_DEF_ACTION_VIEW_CHECKLIST_KO = "점검 보기" as const;
export const MISSING_DEF_VIEW_CHECKLIST_HINT_KO = "오른쪽 패널을 조립 보조로 바꿉니다" as const;
export const MISSING_DEF_POSE_READONLY_HEADER_KO = "자세 · 읽기 전용" as const;
export const MISSING_DEF_PLAY_HEADER_KO = "부품 정보 · 읽기 전용" as const;
export const MISSING_DEF_PLAY_BANNER_KO =
  "기록된 궤적은 재생됩니다. 다시 실행은 막혀 있습니다" as const;
export const MISSING_DEF_PLAY_NO_EDIT_NOTE_KO =
  "편집, 다시 연결, 지우기는 이 페이지에 없습니다." as const;
export const MISSING_DEF_RECONNECT_SUCCESS_NOTICE_KO =
  '정의를 연결했습니다. 실행 전 점검에서 "정의 없음" 막음 줄이 사라졌습니다' as const;
export const MISSING_DEF_DELETE_CONFIRM_TITLE_KO = "이 부품과 결합을 지웁니다" as const;
export const MISSING_DEF_DELETE_CONFIRM_BODY_KO = "한 번에 되돌릴 수 있습니다" as const;
export const MISSING_DEF_ENGINE_OFFLINE_REASON_KO =
  "엔진에 연결되어야 실행할 수 있습니다" as const;

export const MISSING_DEF_TOKENS = Object.freeze({
  evidenceChip: "--kin-color-evidence-l0",
  panelBorder: "--kin-color-border-default",
  dangerAction: "--kin-color-status-danger",
  placeholderStroke: "--kin-color-border-strong",
  placeholderAccent: "--kin-color-accent-primary",
} as const);

/** Prohibited V1 phrases that must never appear in missing-definition copy. */
export const FORBIDDEN_MISSING_DEF_TERMS = [
  "현실과 동일",
  "실제와 똑같이",
  "검증됨",
  "보장",
  "임시 질량",
  "추정 질량",
  "자동 내려받기",
  "마켓에서 다운로드",
] as const;

export const BLOCKED_OPERATION_LABELS_KO: Readonly<Record<BlockedOperation, string>> =
  Object.freeze({
    compile: "컴파일",
    run: "실행하기",
    verdict: "판정 실행",
    export_halo: "내보내기",
  });

export const MISSING_DEF_KIND_LABELS_KO: Readonly<Record<MissingDefinitionKind, string>> =
  Object.freeze({
    part: "부품",
    material: "재질",
  });

// ---------------------------------------------------------------------------
// 2. Types
// ---------------------------------------------------------------------------

export type MissingDefinitionKind = MissingDefinition["kind"];

/** Display surface mode: interactive Studio workbench vs. read-only shared Play page (SC-09 / S15e). */
export type MissingDefinitionSurface = "studio" | "shared_play";

export type MissingDefinitionCandidateOrigin =
  | "project"
  | "builtin_catalog"
  | "local_catalog";

export interface MissingDefinitionEntry {
  readonly kind: MissingDefinitionKind;
  readonly id: string;
  readonly kindLabelKo: string;
  /** Title shown in inspector header (`"정의 없음: <ID>"`). */
  readonly headingKo: string;
  /** Instance IDs in deterministic project order that reference this missing definition. */
  readonly instanceIds: readonly string[];
  readonly instanceCount: number;
  /** Canonical C-06 core `MissingDefinition` record. */
  readonly coreRecord: MissingDefinition;
  /** Core validator `Reason` shape (`code: "missing_definition"`, definition ref followed by instance refs). */
  readonly reason: Reason;
}

export interface PlaceholderJointReference {
  readonly jointId: string;
  readonly jointKind: Joint["kind"];
  readonly selfSnapPointId: string;
  readonly partnerInstanceId: string;
  readonly partnerPartId: string | null;
  readonly partnerDisplayName: string;
  readonly partnerSnapPointId: string;
  /** SC-15 S15 formatted reference (`"<partnerDisplayName> · <partnerSnapPointId>"`). */
  readonly summaryKo: string;
}

/**
 * Viewport placeholder marker descriptor (DoD 1):
 * Represents a missing-part instance strictly as a neutral symbolic indicator (never a fabricated
 * mesh/shape/collision proxy). A missing-material instance still has its part shape, so
 * `usesSymbolicMarker` is `false` while `isPlaceholder` remains `true`.
 */
export interface PlaceholderViewportMarker {
  readonly instanceId: string;
  readonly missingPartId: string | null;
  readonly missingMaterialId: string | null;
  readonly primaryMissingKind: MissingDefinitionKind;
  readonly primaryMissingId: string;
  readonly labelKo: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  /** `true` when the part definition is missing (no fabricated geometry — render neutral marker only). */
  readonly usesSymbolicMarker: boolean;
  /** Explicitly `false` whenever part definition is missing (no fabricated geometry). */
  readonly hasGeometry: boolean;
  /** Explicitly `false` for all missing definitions (no fabricated mass/inertia). */
  readonly hasPhysicsMass: boolean;
  /** Non-color symbolic marker glyph kind (never a KSP-style sphere/checkered ball). */
  readonly markerShape: "crosshair-diamond" | "material-badge-only";
  readonly glyph: typeof MISSING_DEF_BLOCKING_GLYPH;
  readonly borderToken: typeof MISSING_DEF_TOKENS.placeholderStroke;
  readonly selectable: true;
  readonly readOnly: boolean;
}

/**
 * Empty physical field slot (`value: null`, `displayValue: "–"`, `statusLabelKo: "정의 없음"`).
 * Guarantees zero fabricated numbers in mass & inertia cells (DoD 1, SC-15 S15(a)/(e)).
 */
export interface MissingNumericSlot {
  readonly value: null;
  readonly displayValue: typeof MISSING_DEF_EMPTY_VALUE_GLYPH;
  readonly unit: string;
  readonly statusLabelKo: typeof MISSING_DEF_LABEL_KO;
  readonly badge: null;
}

export interface MissingDefinitionReadOnlyPose {
  readonly headerKo: typeof MISSING_DEF_POSE_READONLY_HEADER_KO;
  readonly positionM: WorldPosition;
  readonly rotationDeg: EulerAnglesDeg;
  readonly positionSummaryKo: string;
  readonly rotationSummaryKo: string;
  readonly frameLabelKo: string;
  readonly badge: ValueBadgeKind;
  readonly badgeLabelKo: string;
  readonly source: Source;
  readonly readOnly: true;
}

/**
 * Inspector view model for a selected placeholder instance (SC-15 S15(a) & S15(e)).
 * Guarantees:
 * - Heading is `"정의 없음: <ID>"`
 * - Kind is `"자리표시"`
 * - Mass & inertia slots carry `value: null`, `"–"`, `"정의 없음"` (zero numbers)
 * - Shape is `"형상 없음"` when part is missing
 * - Pose & joint references are strictly read-only
 * - Shared play surface hides reconnect/delete actions and displays playback banner
 */
export interface MissingDefinitionInspectorViewModel {
  readonly instanceId: string;
  readonly surface: MissingDefinitionSurface;
  readonly isPlaceholder: true;
  readonly missingKind: MissingDefinitionKind;
  readonly missingId: string;
  readonly missingPartId: string | null;
  readonly missingMaterialId: string | null;
  readonly panelHeaderKo: string;
  readonly headingKo: string;
  readonly kindLabelKo: typeof MISSING_DEF_PLACEHOLDER_KIND_KO;
  readonly blockingTagKo: typeof MISSING_DEF_BLOCKING_TAG_KO;
  readonly blockingGlyph: typeof MISSING_DEF_BLOCKING_GLYPH;
  readonly blockedSummaryKo: string;
  readonly mass: MissingNumericSlot;
  readonly inertia: MissingNumericSlot;
  readonly shapeLabelKo: string;
  readonly hasGeometry: boolean;
  readonly pose: MissingDefinitionReadOnlyPose;
  readonly jointReferences: readonly PlaceholderJointReference[];
  readonly jointReferencesSummaryKo: string;
  readonly canReconnect: boolean;
  readonly canDelete: boolean;
  readonly readOnlyBannerKo: string | null;
  readonly readOnlyNoteKo: string | null;
  readonly deleteConfirmDialog: {
    readonly titleKo: typeof MISSING_DEF_DELETE_CONFIRM_TITLE_KO;
    readonly bodyKo: typeof MISSING_DEF_DELETE_CONFIRM_BODY_KO;
    readonly defaultFocus: "cancel";
    readonly cancelLabelKo: typeof MISSING_DEF_ACTION_CANCEL_KO;
    readonly confirmLabelKo: typeof MISSING_DEF_ACTION_DELETE_KO;
  } | null;
}

export interface ProjectMissingDefinitionReport {
  readonly complete: boolean;
  readonly missingCount: number;
  readonly placeholderInstanceCount: number;
  readonly entries: readonly MissingDefinitionEntry[];
  readonly missingParts: readonly MissingDefinitionEntry[];
  readonly missingMaterials: readonly MissingDefinitionEntry[];
  readonly placeholderInstanceIds: readonly string[];
  readonly markers: readonly PlaceholderViewportMarker[];
  readonly coreMissing: readonly MissingDefinition[];
  readonly reasons: readonly Reason[];
}

export interface ExternalBlockingReason {
  readonly id: string;
  readonly level: "L0";
  readonly messageKo: string;
  readonly targetCount?: number;
  /** Which operations this external check blocks (default: `["compile", "run", "verdict"]`, not `export_halo` per SC-15 S16(c)). */
  readonly blocksOperations?: readonly BlockedOperation[];
}

export interface ActionLockReasonRow {
  readonly id: string;
  readonly kind: "missing_definition" | "l0_precheck" | "engine_offline";
  readonly levelChip: "L0" | null;
  readonly blockingTagKo: typeof MISSING_DEF_BLOCKING_TAG_KO;
  readonly blockingGlyph: typeof MISSING_DEF_BLOCKING_GLYPH;
  readonly messageKo: string;
  readonly missingEntry?: MissingDefinitionEntry;
}

export interface OperationLockState {
  readonly operation: BlockedOperation;
  readonly labelKo: string;
  readonly locked: boolean;
  /** Uses `aria-disabled` rather than inert `disabled` so users can open the reason popover (SC-15 S16). */
  readonly ariaDisabled: boolean;
  readonly focusable: true;
  readonly reasonCount: number;
  /** Inline summary next to the primary action button (`"실행을 막는 이유 N건"` or `null`). */
  readonly inlineReasonKo: string | null;
  readonly popoverTitleKo: string | null;
  readonly reasons: readonly ActionLockReasonRow[];
  readonly missingEntries: readonly MissingDefinitionEntry[];
  readonly canOpenChecklist: boolean;
  readonly viewChecklistLabelKo: typeof MISSING_DEF_ACTION_VIEW_CHECKLIST_KO;
  readonly viewChecklistHintKo: typeof MISSING_DEF_VIEW_CHECKLIST_HINT_KO;
}

export interface StudioActionLockGate {
  readonly surface: MissingDefinitionSurface;
  readonly complete: boolean;
  readonly engineOnline: boolean;
  readonly missingEntries: readonly MissingDefinitionEntry[];
  readonly compile: OperationLockState;
  readonly run: OperationLockState;
  readonly verdict: OperationLockState;
  readonly exportHalo: OperationLockState;
  readonly byOperation: Readonly<Record<BlockedOperation, OperationLockState>>;
  /** Recorded trajectory playback is NEVER blocked by missing definitions (DoD 3, C-06, SC-15 S15e). */
  readonly playbackAllowed: true;
  /** Re-running simulation is blocked whenever definitions are missing (and always in shared_play). */
  readonly rerunAllowed: boolean;
  readonly sharedPlayNoticeKo: string | null;
}

export interface ReconnectPreviewField {
  readonly id: string;
  readonly labelKo: string;
  readonly value: number;
  readonly formattedValue: string;
  readonly unit: string;
  readonly badge: ValueBadgeKind;
  readonly badgeLabelKo: string;
  readonly source: Source;
}

export interface ReconnectCompatibilityIssue {
  readonly code:
    | "missing_snap_point"
    | "incompatible_snap_kind"
    | "unknown_parameter"
    | "parameter_unit_mismatch"
    | "parameter_out_of_range"
    | "missing_material_requirement";
  readonly messageKo: string;
  readonly jointId?: string;
  readonly snapPointId?: string;
  readonly parameterName?: string;
}

export interface PartReconnectCandidate {
  readonly kind: "part";
  readonly id: string;
  readonly displayName: string;
  readonly catalogName: string;
  readonly origin: MissingDefinitionCandidateOrigin;
  readonly originLabelKo: string;
  readonly partDef: PartDef;
  readonly libraryEntry: PartLibraryEntry;
  /** `true` when candidate ID equals the missing part ID (reconnection via single `AddPartDef`). */
  readonly exactIdMatch: boolean;
  /** `true` when the project already carries this `PartDef` (reconnection via `RelinkInstance` only). */
  readonly alreadyInProject: boolean;
  readonly compatible: boolean;
  readonly compatibilityIssues: readonly ReconnectCompatibilityIssue[];
  /** Relevance score (higher = stronger match: exact ID > snap/param compatibility > name/token similarity). */
  readonly score: number;
  readonly previewFields: readonly ReconnectPreviewField[];
  readonly primaryBadge: ValueBadgeKind;
  readonly primaryBadgeLabelKo: string;
  readonly primarySource: Source;
  readonly searchText: string;
}

export interface MaterialReconnectCandidate {
  readonly kind: "material";
  readonly id: string;
  readonly displayName: string;
  readonly catalogName: string;
  readonly origin: MissingDefinitionCandidateOrigin;
  readonly originLabelKo: string;
  readonly material: Material;
  readonly exactIdMatch: boolean;
  readonly alreadyInProject: boolean;
  readonly compatible: true;
  readonly compatibilityIssues: readonly [];
  readonly score: number;
  readonly previewFields: readonly ReconnectPreviewField[];
  readonly primaryBadge: ValueBadgeKind;
  readonly primaryBadgeLabelKo: string;
  readonly primarySource: Source;
  readonly searchText: string;
}

export type ReconnectCandidate = PartReconnectCandidate | MaterialReconnectCandidate;

export interface ReconnectCatalogSources {
  /** Built-in or custom part definitions eligible for local reconnection (default: `BUILTIN_PART_DEFS`). */
  readonly parts?: readonly PartDef[];
  /** Built-in or custom materials eligible for local reconnection (default: `BUILTIN_MATERIAL_CATALOG`). */
  readonly materials?: readonly Material[];
  /** Additional local/user-library part definitions (tagged `origin: "local_catalog"`). */
  readonly localParts?: readonly PartDef[];
  /** Additional local/user-library materials (tagged `origin: "local_catalog"`). */
  readonly localMaterials?: readonly Material[];
}

export interface ReconnectV5BadgeUpdate {
  readonly instanceId: string;
  readonly targetKind: MissingDefinitionKind;
  readonly definitionId: string;
  readonly definitionName: string;
  readonly previousBadge: null;
  readonly nextBadge: ValueBadgeKind;
  readonly nextBadgeLabelKo: string;
  readonly source: Source;
  readonly previewFields: readonly ReconnectPreviewField[];
  readonly summaryKo: string;
}

export interface ReconnectVerdictStatus {
  readonly verdictState: VerdictState;
  readonly verdictInvalidated: boolean;
  readonly invalidationReason: VerdictInvalidationReason | null;
  readonly invalidationLabelKo: string | null;
}

export interface PlanReconnectResult {
  readonly accepted: boolean;
  readonly kind: MissingDefinitionKind;
  readonly missingId: string;
  readonly targetDefinitionId: string;
  readonly targetDisplayName: string;
  readonly strategy:
    | "add_part_def"
    | "relink_instance"
    | "add_part_def_and_relink"
    | "add_material_def"
    | "set_instance_material"
    | "add_material_def_and_assign"
    | "rejected";
  readonly affectedInstanceIds: readonly string[];
  readonly compatibilityIssues: readonly ReconnectCompatibilityIssue[];
  readonly rejectionMessageKo: string | null;
  readonly commands: readonly EditCommand[];
  readonly command: Command | null;
  readonly publish: Publish | null;
  /** Resulting project snapshot after applying `commands` locally (never mutates input `project`). */
  readonly updatedProject: Project | null;
  /** Updated V5 badge metadata for every reconnected instance (SC-15 S15(c)). */
  readonly badgeUpdates: readonly ReconnectV5BadgeUpdate[];
  /** Updated lock gate evaluated on `updatedProject` (or original project if rejected). */
  readonly updatedReport: ProjectMissingDefinitionReport;
  readonly verdict: ReconnectVerdictStatus;
  readonly noticeKo: string | null;
}

export interface MissingDefHistoryEntry {
  readonly kind: "reconnect" | "delete";
  readonly commandId: string;
  readonly missingKind: MissingDefinitionKind;
  readonly missingId: string;
  readonly targetDefinitionId: string | null;
  readonly affectedInstanceIds: readonly string[];
  readonly command: Command;
  readonly beforeProject: Project;
  readonly afterProject: Project;
  readonly badgeUpdates: readonly ReconnectV5BadgeUpdate[];
  readonly noticeKo: string;
}

export interface MissingDefUndoRedoOutcome {
  readonly performed: boolean;
  readonly action: "undo" | "redo";
  readonly request: Request | null;
  readonly entry: MissingDefHistoryEntry | null;
  readonly project: Project;
  readonly report: ProjectMissingDefinitionReport;
  readonly lockGate: StudioActionLockGate;
  readonly verdict: ReconnectVerdictStatus;
}

// ---------------------------------------------------------------------------
// 3. Internal Pure Helpers (Clones, Snap Compatibility, Formatting)
// ---------------------------------------------------------------------------

function deepClone<T>(value: T): T {
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function buildMissingReason(entry: MissingDefinition): Reason {
  const defRef: Ref = {
    kind: entry.kind === "part" ? "part" : "material",
    id: entry.id,
  };
  const instanceRefs: Ref[] = entry.instances.map((instId) => ({
    kind: "instance",
    id: instId,
  }));
  const kindKo = MISSING_DEF_KIND_LABELS_KO[entry.kind];
  return {
    code: "missing_definition",
    message: `${MISSING_DEF_LABEL_KO}: ${kindKo} '${entry.id}' (인스턴스 ${entry.instances.length}개)`,
    ids: [defRef, ...instanceRefs],
  };
}

function snapPointsMutuallyCompatible(a: SnapPoint, b: SnapPoint): boolean {
  const aAccepts = a.accepts ?? [];
  const bAccepts = b.accepts ?? [];
  return aAccepts.includes(b.kind) && bAccepts.includes(a.kind);
}

function tokenSimilarityScore(sourceId: string, targetStrings: readonly string[]): number {
  const splitTokens = (text: string): readonly string[] =>
    text
      .toLowerCase()
      .split(/[^a-z0-9가-힣]+/u)
      .filter((t) => t.length > 0);
  const srcTokens = new Set(splitTokens(sourceId));
  if (srcTokens.size === 0) return 0;
  const tgtTokens = new Set<string>();
  for (const s of targetStrings) {
    for (const tok of splitTokens(s)) {
      tgtTokens.add(tok);
    }
  }
  let overlap = 0;
  for (const tok of srcTokens) {
    if (tgtTokens.has(tok)) {
      overlap += 1;
    } else {
      for (const cand of tgtTokens) {
        if (cand.startsWith(tok) || tok.startsWith(cand)) {
          overlap += 0.5;
          break;
        }
      }
    }
  }
  return overlap / srcTokens.size;
}

function formatPartPreviewFields(entry: PartLibraryEntry): readonly ReconnectPreviewField[] {
  const rows: PartValueRow[] = [];
  if (entry.massValue) {
    rows.push(entry.massValue);
  }
  if (entry.headlineValue && entry.headlineValue.id !== entry.massValue?.id) {
    rows.push(entry.headlineValue);
  }
  for (const row of entry.detailValues) {
    if (rows.length >= 4) break;
    if (!rows.some((r) => r.id === row.id)) {
      rows.push(row);
    }
  }
  return rows.map((row) => ({
    id: row.id,
    labelKo: row.label,
    value: row.value,
    formattedValue: row.formattedValue,
    unit: row.displayUnit,
    badge: row.badge,
    badgeLabelKo: VALUE_BADGE_LABELS[row.badge],
    source: row.source,
  }));
}

function formatMaterialPreviewFields(material: Material): readonly ReconnectPreviewField[] {
  const fields: ReconnectPreviewField[] = [
    {
      id: `material:${material.id}:density`,
      labelKo: "밀도",
      value: material.density.value,
      formattedValue: formatLibraryNumber(material.density.value),
      unit: formatUnit(material.density.unit),
      badge: material.density.badge,
      badgeLabelKo: VALUE_BADGE_LABELS[material.density.badge],
      source: material.density.source,
    },
  ];
  if (material.yield_strength) {
    fields.push({
      id: `material:${material.id}:yield_strength`,
      labelKo: "항복 강도",
      value: material.yield_strength.value,
      formattedValue: formatLibraryNumber(material.yield_strength.value),
      unit: formatUnit(material.yield_strength.unit),
      badge: material.yield_strength.badge,
      badgeLabelKo: VALUE_BADGE_LABELS[material.yield_strength.badge],
      source: material.yield_strength.source,
    });
  }
  if (material.elastic_modulus) {
    fields.push({
      id: `material:${material.id}:elastic_modulus`,
      labelKo: "탄성 계수",
      value: material.elastic_modulus.value,
      formattedValue: formatLibraryNumber(material.elastic_modulus.value),
      unit: formatUnit(material.elastic_modulus.unit),
      badge: material.elastic_modulus.badge,
      badgeLabelKo: VALUE_BADGE_LABELS[material.elastic_modulus.badge],
      source: material.elastic_modulus.source,
    });
  }
  if (material.friction) {
    fields.push({
      id: `material:${material.id}:friction`,
      labelKo: "마찰계수",
      value: material.friction.value,
      formattedValue: formatLibraryNumber(material.friction.value),
      unit: formatUnit(material.friction.unit),
      badge: material.friction.badge,
      badgeLabelKo: VALUE_BADGE_LABELS[material.friction.badge],
      source: material.friction.source,
    });
  }
  return fields;
}

function resolvePartPrimaryBadge(entry: PartLibraryEntry): {
  readonly badge: ValueBadgeKind;
  readonly source: Source;
} {
  if (entry.headlineValue) {
    return { badge: entry.headlineValue.badge, source: entry.headlineValue.source };
  }
  if (entry.massValue) {
    return { badge: entry.massValue.badge, source: entry.massValue.source };
  }
  if (entry.shapeBadge && entry.partDef.shape) {
    return { badge: entry.shapeBadge, source: entry.partDef.shape.source };
  }
  const firstSpec = entry.partDef.specs?.[0];
  if (firstSpec) {
    return { badge: firstSpec.badge, source: firstSpec.source };
  }
  const firstParam = entry.partDef.parameters?.[0];
  if (firstParam) {
    return { badge: firstParam.default.badge, source: firstParam.default.source };
  }
  return { badge: "default", source: entry.primarySource };
}

function originLabelKo(origin: MissingDefinitionCandidateOrigin): string {
  switch (origin) {
    case "project":
      return "프로젝트 내 정의";
    case "builtin_catalog":
      return "기본 카탈로그";
    case "local_catalog":
      return "로컬 라이브러리";
  }
}

function invalidateVerdictOnMutation(current: VerdictState): ReconnectVerdictStatus {
  if (current === "valid" || current === "invalid") {
    return {
      verdictState: "invalid",
      verdictInvalidated: true,
      invalidationReason: "design_changed",
      invalidationLabelKo: POSE_VERDICT_INVALIDATED_LABEL,
    };
  }
  return {
    verdictState: "none",
    verdictInvalidated: false,
    invalidationReason: null,
    invalidationLabelKo: null,
  };
}

function unchangedVerdictStatus(current: VerdictState): ReconnectVerdictStatus {
  if (current === "invalid") {
    return {
      verdictState: "invalid",
      verdictInvalidated: true,
      invalidationReason: "design_changed",
      invalidationLabelKo: POSE_VERDICT_INVALIDATED_LABEL,
    };
  }
  return {
    verdictState: current,
    verdictInvalidated: false,
    invalidationReason: null,
    invalidationLabelKo: null,
  };
}

// ---------------------------------------------------------------------------
// 4. Missing-Definition Detection & Viewport Placeholders (mirrors C-06)
// ---------------------------------------------------------------------------

/**
 * Detect every missing part and material definition referenced by instances in `project`.
 * Ordering matches C-06 (`packages/core/src/kinetra_core/missing.py`):
 * parts first, then materials, each in the order of its first referencing instance.
 */
export function detectMissingDefinitions(
  project: Project | null | undefined,
  options: { readonly surface?: MissingDefinitionSurface } = {},
): ProjectMissingDefinitionReport {
  const surface: MissingDefinitionSurface = options.surface ?? "studio";
  const partsById = new Set((project?.design?.parts ?? []).map((p) => p.id));
  const materialsById = new Set((project?.design?.materials ?? []).map((m) => m.id));
  const instances = project?.design?.instances ?? [];

  const partUsers = new Map<string, string[]>();
  const materialUsers = new Map<string, string[]>();

  for (const inst of instances) {
    if (!partsById.has(inst.part)) {
      const list = partUsers.get(inst.part) ?? [];
      list.push(inst.id);
      partUsers.set(inst.part, list);
    }
  }

  for (const inst of instances) {
    if (inst.material != null && !materialsById.has(inst.material)) {
      const list = materialUsers.get(inst.material) ?? [];
      list.push(inst.id);
      materialUsers.set(inst.material, list);
    }
  }

  const missingParts: MissingDefinitionEntry[] = [];
  for (const [id, instIds] of partUsers.entries()) {
    const coreRecord: MissingDefinition = { kind: "part", id, instances: [...instIds] };
    missingParts.push({
      kind: "part",
      id,
      kindLabelKo: MISSING_DEF_KIND_LABELS_KO.part,
      headingKo: `${MISSING_DEF_LABEL_KO}: ${id}`,
      instanceIds: [...instIds],
      instanceCount: instIds.length,
      coreRecord,
      reason: buildMissingReason(coreRecord),
    });
  }

  const missingMaterials: MissingDefinitionEntry[] = [];
  for (const [id, instIds] of materialUsers.entries()) {
    const coreRecord: MissingDefinition = { kind: "material", id, instances: [...instIds] };
    missingMaterials.push({
      kind: "material",
      id,
      kindLabelKo: MISSING_DEF_KIND_LABELS_KO.material,
      headingKo: `${MISSING_DEF_LABEL_KO}: ${id}`,
      instanceIds: [...instIds],
      instanceCount: instIds.length,
      coreRecord,
      reason: buildMissingReason(coreRecord),
    });
  }

  const entries: MissingDefinitionEntry[] = [...missingParts, ...missingMaterials];
  const placeholderInstanceIds: string[] = [];
  const markers: PlaceholderViewportMarker[] = [];

  for (const inst of instances) {
    const missingPartId = partsById.has(inst.part) ? null : inst.part;
    const missingMaterialId =
      inst.material != null && !materialsById.has(inst.material) ? inst.material : null;
    if (missingPartId === null && missingMaterialId === null) continue;

    placeholderInstanceIds.push(inst.id);
    const primaryMissingKind: MissingDefinitionKind = missingPartId !== null ? "part" : "material";
    const primaryMissingId = missingPartId ?? missingMaterialId!;
    const hasGeometry = missingPartId === null;

    markers.push({
      instanceId: inst.id,
      missingPartId,
      missingMaterialId,
      primaryMissingKind,
      primaryMissingId,
      labelKo: `${MISSING_DEF_LABEL_KO}: ${primaryMissingId}`,
      position: { ...inst.pose.position },
      orientation: { ...inst.pose.orientation },
      usesSymbolicMarker: !hasGeometry,
      hasGeometry,
      hasPhysicsMass: false,
      markerShape: hasGeometry ? "material-badge-only" : "crosshair-diamond",
      glyph: MISSING_DEF_BLOCKING_GLYPH,
      borderToken: MISSING_DEF_TOKENS.placeholderStroke,
      selectable: true,
      readOnly: surface === "shared_play",
    });
  }

  return {
    complete: entries.length === 0,
    missingCount: entries.length,
    placeholderInstanceCount: placeholderInstanceIds.length,
    entries,
    missingParts,
    missingMaterials,
    placeholderInstanceIds,
    markers,
    coreMissing: entries.map((e) => e.coreRecord),
    reasons: entries.map((e) => e.reason),
  };
}

/** Check whether one specific instance is a placeholder (missing its part or material definition). */
export function isPlaceholderInstance(
  project: Project | null | undefined,
  instanceId: string,
): boolean {
  const inst = (project?.design?.instances ?? []).find((item) => item.id === instanceId);
  if (!inst) return false;
  const hasPart = (project?.design?.parts ?? []).some((p) => p.id === inst.part);
  if (!hasPart) return true;
  if (inst.material != null) {
    const hasMat = (project?.design?.materials ?? []).some((m) => m.id === inst.material);
    if (!hasMat) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 5. Inspector View Model (SC-15 S15(a) & S15(e))
// ---------------------------------------------------------------------------

/** Collect human-readable joint references attached to `instanceId` (read-only). */
export function listPlaceholderJointReferences(
  project: Project | null | undefined,
  instanceId: string,
): readonly PlaceholderJointReference[] {
  const instancesById = new Map((project?.design?.instances ?? []).map((i) => [i.id, i]));
  const partsById = new Map((project?.design?.parts ?? []).map((p) => [p.id, p]));
  const refs: PlaceholderJointReference[] = [];

  for (const joint of project?.design?.joints ?? []) {
    const isA = joint.a.instance === instanceId;
    const isB = joint.b.instance === instanceId;
    if (!isA && !isB) continue;

    const selfEnd = isA ? joint.a : joint.b;
    const partnerEnd = isA ? joint.b : joint.a;
    const partnerInst = instancesById.get(partnerEnd.instance);
    const partnerPart = partnerInst ? partsById.get(partnerInst.part) : undefined;
    const partnerDisplayName = partnerPart?.name ?? partnerInst?.part ?? partnerEnd.instance;

    refs.push({
      jointId: joint.id,
      jointKind: joint.kind,
      selfSnapPointId: selfEnd.snap_point,
      partnerInstanceId: partnerEnd.instance,
      partnerPartId: partnerInst?.part ?? null,
      partnerDisplayName,
      partnerSnapPointId: partnerEnd.snap_point,
      summaryKo: `${partnerDisplayName} · ${partnerEnd.snap_point}`,
    });
  }

  return refs;
}

/**
 * Build the SC-15 S15 inspector view model for a placeholder instance.
 * Returns `null` if `instanceId` does not exist or has both its part and material definitions intact.
 */
export function buildMissingDefinitionInspectorViewModel(params: {
  readonly project: Project | null | undefined;
  readonly instanceId: string;
  readonly surface?: MissingDefinitionSurface;
}): MissingDefinitionInspectorViewModel | null {
  const surface: MissingDefinitionSurface = params.surface ?? "studio";
  const instance = (params.project?.design?.instances ?? []).find((i) => i.id === params.instanceId);
  if (!instance) return null;

  const partDef = (params.project?.design?.parts ?? []).find((p) => p.id === instance.part) ?? null;
  const materialDef =
    instance.material != null
      ? ((params.project?.design?.materials ?? []).find((m) => m.id === instance.material) ?? null)
      : null;

  const missingPartId = partDef === null ? instance.part : null;
  const missingMaterialId =
    instance.material != null && materialDef === null ? instance.material : null;
  if (missingPartId === null && missingMaterialId === null) {
    return null;
  }

  const missingKind: MissingDefinitionKind = missingPartId !== null ? "part" : "material";
  const missingId = missingPartId ?? missingMaterialId!;
  const numericPose = poseToNumericPose(instance.pose);

  const positionSummaryKo = [
    formatPoseMeters(numericPose.position.x, 2),
    formatPoseMeters(numericPose.position.y, 2),
    formatPoseMeters(numericPose.position.z, 2),
  ].join(" · ");

  const rotationSummaryKo = [
    formatPoseDegrees(numericPose.rotationDeg.roll, 1),
    formatPoseDegrees(numericPose.rotationDeg.pitch, 1),
    formatPoseDegrees(numericPose.rotationDeg.yaw, 1),
  ].join(" · ");

  const jointReferences = listPlaceholderJointReferences(params.project, instance.id);
  const jointReferencesSummaryKo =
    jointReferences.length > 0
      ? jointReferences.map((r) => r.summaryKo).join(", ")
      : "결합 없음";

  const isSharedPlay = surface === "shared_play";
  const hasGeometry = partDef !== null && (partDef.shape?.components?.length ?? 0) > 0;

  return {
    instanceId: instance.id,
    surface,
    isPlaceholder: true,
    missingKind,
    missingId,
    missingPartId,
    missingMaterialId,
    panelHeaderKo: isSharedPlay ? MISSING_DEF_PLAY_HEADER_KO : "인스펙터",
    headingKo: `${MISSING_DEF_LABEL_KO}: ${missingId}`,
    kindLabelKo: MISSING_DEF_PLACEHOLDER_KIND_KO,
    blockingTagKo: MISSING_DEF_BLOCKING_TAG_KO,
    blockingGlyph: MISSING_DEF_BLOCKING_GLYPH,
    blockedSummaryKo: "실행 · 판정 · 내보내기",
    mass: {
      value: null,
      displayValue: MISSING_DEF_EMPTY_VALUE_GLYPH,
      unit: "kg",
      statusLabelKo: MISSING_DEF_LABEL_KO,
      badge: null,
    },
    inertia: {
      value: null,
      displayValue: MISSING_DEF_EMPTY_VALUE_GLYPH,
      unit: "kg·m²",
      statusLabelKo: MISSING_DEF_LABEL_KO,
      badge: null,
    },
    shapeLabelKo: hasGeometry ? `${partDef.name} 형상 유지 (재질 정의 없음)` : MISSING_DEF_NO_SHAPE_LABEL_KO,
    hasGeometry,
    pose: {
      headerKo: MISSING_DEF_POSE_READONLY_HEADER_KO,
      positionM: numericPose.position,
      rotationDeg: numericPose.rotationDeg,
      positionSummaryKo,
      rotationSummaryKo,
      frameLabelKo: POSE_WORLD_FRAME_LABEL,
      badge: instance.pose.badge,
      badgeLabelKo: VALUE_BADGE_LABELS[instance.pose.badge],
      source: instance.pose.source,
      readOnly: true,
    },
    jointReferences,
    jointReferencesSummaryKo,
    canReconnect: !isSharedPlay,
    canDelete: !isSharedPlay,
    readOnlyBannerKo: isSharedPlay ? MISSING_DEF_PLAY_BANNER_KO : null,
    readOnlyNoteKo: isSharedPlay ? MISSING_DEF_PLAY_NO_EDIT_NOTE_KO : null,
    deleteConfirmDialog: isSharedPlay
      ? null
      : {
          titleKo: MISSING_DEF_DELETE_CONFIRM_TITLE_KO,
          bodyKo: MISSING_DEF_DELETE_CONFIRM_BODY_KO,
          defaultFocus: "cancel",
          cancelLabelKo: MISSING_DEF_ACTION_CANCEL_KO,
          confirmLabelKo: MISSING_DEF_ACTION_DELETE_KO,
        },
  };
}

// ---------------------------------------------------------------------------
// 6. Run / Verdict / Export Lock Gate (SC-15 S16, C-06 BlockedOperation)
// ---------------------------------------------------------------------------

/**
 * Evaluate the run/verdict/export/compile lock gate for `project` (DoD 2 & 3, SC-15 S16).
 *
 * Rules:
 * - Any missing part or material definition blocks ALL four operations:
 *   `compile`, `run`, `verdict`, `export_halo`.
 * - External L0 precheck blockers default to blocking `compile`, `run`, `verdict` (not
 *   `export_halo` unless explicitly specified, matching SC-15 S16(c)).
 * - Engine offline blocks `compile`, `run`, `verdict`, `export_halo` with SC-01 S9 copy.
 * - Blocked buttons use `ariaDisabled: true` + `focusable: true` so users can always inspect
 *   the lock reason popover and pick `"다시 연결"` or `"지우기"`.
 * - Recorded trajectory playback (`playbackAllowed`) is ALWAYS `true` (even on `shared_play`
 *   pages with missing definitions); only re-running (`rerunAllowed`) is blocked.
 */
export function evaluateActionLockGate(params: {
  readonly project: Project | null | undefined;
  readonly surface?: MissingDefinitionSurface;
  readonly engineOnline?: boolean;
  readonly externalBlockers?: readonly ExternalBlockingReason[];
}): StudioActionLockGate {
  const surface: MissingDefinitionSurface = params.surface ?? "studio";
  const engineOnline = params.engineOnline ?? true;
  const externalBlockers = params.externalBlockers ?? [];
  const report = detectMissingDefinitions(params.project, { surface });

  const buildOperationLock = (operation: BlockedOperation): OperationLockState => {
    const reasons: ActionLockReasonRow[] = [];

    if (!engineOnline) {
      reasons.push({
        id: `engine-offline:${operation}`,
        kind: "engine_offline",
        levelChip: null,
        blockingTagKo: MISSING_DEF_BLOCKING_TAG_KO,
        blockingGlyph: MISSING_DEF_BLOCKING_GLYPH,
        messageKo: MISSING_DEF_ENGINE_OFFLINE_REASON_KO,
      });
    }

    // L0 precheck blockers come first (SC-15 S16(a) ordering).
    for (const blocker of externalBlockers) {
      const targets = blocker.blocksOperations ?? (["compile", "run", "verdict"] as const);
      if (!targets.includes(operation)) continue;
      const suffix =
        blocker.targetCount !== undefined && blocker.targetCount > 0
          ? ` ×${blocker.targetCount}`
          : "";
      reasons.push({
        id: `l0:${blocker.id}`,
        kind: "l0_precheck",
        levelChip: blocker.level,
        blockingTagKo: MISSING_DEF_BLOCKING_TAG_KO,
        blockingGlyph: MISSING_DEF_BLOCKING_GLYPH,
        messageKo: `${blocker.messageKo}${suffix}`,
      });
    }

    // Missing definitions block compile, run, verdict, and export_halo uniformly (C-06).
    for (const entry of report.entries) {
      reasons.push({
        id: `missing:${entry.kind}:${entry.id}`,
        kind: "missing_definition",
        levelChip: "L0",
        blockingTagKo: MISSING_DEF_BLOCKING_TAG_KO,
        blockingGlyph: MISSING_DEF_BLOCKING_GLYPH,
        messageKo: `${MISSING_DEF_LABEL_KO} · ${entry.kindLabelKo} ${entry.id} (${entry.instanceCount}개)`,
        missingEntry: entry,
      });
    }

    const locked = reasons.length > 0;
    const inlineReasonKo = !locked
      ? null
      : !engineOnline && reasons.length === 1
        ? MISSING_DEF_ENGINE_OFFLINE_REASON_KO
        : `실행을 막는 이유 ${reasons.length}건`;

    return {
      operation,
      labelKo: BLOCKED_OPERATION_LABELS_KO[operation],
      locked,
      ariaDisabled: locked,
      focusable: true,
      reasonCount: reasons.length,
      inlineReasonKo,
      popoverTitleKo: locked ? `실행을 막는 이유 ${reasons.length}건` : null,
      reasons,
      missingEntries: report.entries,
      canOpenChecklist: surface === "studio",
      viewChecklistLabelKo: MISSING_DEF_ACTION_VIEW_CHECKLIST_KO,
      viewChecklistHintKo: MISSING_DEF_VIEW_CHECKLIST_HINT_KO,
    };
  };

  const compile = buildOperationLock("compile");
  const run = buildOperationLock("run");
  const verdict = buildOperationLock("verdict");
  const exportHalo = buildOperationLock("export_halo");

  const rerunAllowed = surface === "studio" && !run.locked;
  const sharedPlayNoticeKo =
    surface === "shared_play" && !report.complete ? MISSING_DEF_PLAY_BANNER_KO : null;

  return {
    surface,
    complete: report.complete,
    engineOnline,
    missingEntries: report.entries,
    compile,
    run,
    verdict,
    exportHalo,
    byOperation: {
      compile,
      run,
      verdict,
      export_halo: exportHalo,
    },
    playbackAllowed: true,
    rerunAllowed,
    sharedPlayNoticeKo,
  };
}

/** Map a Studio mode (`build | run | judge | halo`) to its primary gated operation lock state. */
export function lockStateForStudioMode(
  gate: StudioActionLockGate,
  mode: StudioMode,
): OperationLockState {
  switch (mode) {
    case "build":
    case "run":
      return gate.run;
    case "judge":
      return gate.verdict;
    case "halo":
      return gate.exportHalo;
  }
}

// ---------------------------------------------------------------------------
// 7. Compatibility Validation & Candidate Catalog Reconnection Suggestions
// ---------------------------------------------------------------------------

/**
 * Validate whether `candidatePart` satisfies all existing parameter values and joint snap-point
 * constraints of `targetInstances` inside `project` (mirrors C-06 `RelinkInstance` / `DesignSpec`).
 */
export function checkPartCandidateCompatibility(params: {
  readonly project: Project;
  readonly candidatePart: PartDef;
  readonly targetInstanceIds: readonly string[];
}): readonly ReconnectCompatibilityIssue[] {
  const issues: ReconnectCompatibilityIssue[] = [];
  const instances = params.project.design?.instances ?? [];
  const instancesById = new Map(instances.map((i) => [i.id, i]));
  const partsById = new Map((params.project.design?.parts ?? []).map((p) => [p.id, p]));
  const targetSet = new Set(params.targetInstanceIds);

  const candidateParams = new Map<string, ParamDef>(
    (params.candidatePart.parameters ?? []).map((p) => [p.name, p]),
  );
  const candidateSnaps = new Map<string, SnapPoint>(
    (params.candidatePart.snap_points ?? []).map((s) => [s.id, s]),
  );

  // 1. Check instance parameters against candidate PartDef's ParamDef list (name, unit, min..max).
  for (const instId of params.targetInstanceIds) {
    const inst = instancesById.get(instId);
    if (!inst) continue;

    for (const pv of inst.parameters ?? []) {
      const def = candidateParams.get(pv.name);
      if (!def) {
        issues.push({
          code: "unknown_parameter",
          parameterName: pv.name,
          messageKo: `후보 부품 '${params.candidatePart.id}'에 파라미터 '${pv.name}'이(가) 없습니다.`,
        });
        continue;
      }
      if (pv.unit !== def.unit) {
        issues.push({
          code: "parameter_unit_mismatch",
          parameterName: pv.name,
          messageKo: `파라미터 '${pv.name}'의 단위(${pv.unit})가 후보 부품의 단위(${def.unit})와 다릅니다.`,
        });
        continue;
      }
      const minVal = def.min?.value;
      const maxVal = def.max?.value;
      if (
        (minVal !== undefined && pv.value < minVal) ||
        (maxVal !== undefined && pv.value > maxVal)
      ) {
        issues.push({
          code: "parameter_out_of_range",
          parameterName: pv.name,
          messageKo: `파라미터 '${pv.name}' 값(${pv.value})이 후보 부품 허용 범위를 벗어납니다.`,
        });
      }
    }
  }

  // 2. Check all joints referencing any target instance against candidate snap points & partner accepts.
  for (const joint of params.project.design?.joints ?? []) {
    const aIsTarget = targetSet.has(joint.a.instance);
    const bIsTarget = targetSet.has(joint.b.instance);
    if (!aIsTarget && !bIsTarget) continue;

    const checkEnd = (
      selfEnd: Joint["a"],
      partnerEnd: Joint["b"],
      partnerIsTarget: boolean,
    ): void => {
      const candSnap = candidateSnaps.get(selfEnd.snap_point);
      if (!candSnap) {
        issues.push({
          code: "missing_snap_point",
          jointId: joint.id,
          snapPointId: selfEnd.snap_point,
          messageKo: `후보 부품 '${params.candidatePart.id}'에 결합 '${joint.id}'이 요구하는 스냅 포인트 '${selfEnd.snap_point}'이(가) 없습니다.`,
        });
        return;
      }

      const partnerInst = instancesById.get(partnerEnd.instance);
      const partnerPart = partnerIsTarget
        ? params.candidatePart
        : partnerInst
          ? partsById.get(partnerInst.part)
          : undefined;
      if (!partnerPart) return;

      const partnerSnap = (partnerPart.snap_points ?? []).find(
        (s) => s.id === partnerEnd.snap_point,
      );
      if (!partnerSnap) return;

      if (!snapPointsMutuallyCompatible(candSnap, partnerSnap)) {
        issues.push({
          code: "incompatible_snap_kind",
          jointId: joint.id,
          snapPointId: selfEnd.snap_point,
          messageKo: `스냅 포인트 '${selfEnd.snap_point}'(종류: ${candSnap.kind})가 상대 스냅 '${partnerEnd.snap_point}'(종류: ${partnerSnap.kind})과 호환되지 않습니다.`,
        });
      }
    };

    if (aIsTarget) {
      checkEnd(joint.a, joint.b, bIsTarget);
    }
    if (bIsTarget) {
      checkEnd(joint.b, joint.a, aIsTarget);
    }
  }

  // Deduplicate identical messages while preserving order.
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.code}:${issue.jointId ?? ""}:${issue.snapPointId ?? ""}:${issue.parameterName ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Suggest candidate catalog/project definitions to reconnect a missing part or material (SC-15 S15(b)).
 *
 * Sources (strictly local / built-in / carried — never auto-downloads or accesses external markets):
 * 1. Definitions already carried in `project.design.parts` / `project.design.materials`
 * 2. Built-in cited catalog (`BUILTIN_PART_DEFS` / `BUILTIN_MATERIAL_CATALOG`)
 * 3. Optional caller-supplied `localParts` / `localMaterials`
 *
 * Filtering & ranking:
 * - By default (`onlyCompatible: true`), part candidates that violate joint snap points or
 *   parameter bounds are filtered out, matching SC-15 S15(b) ("결합 참조가 맞는 후보만 목록에 나옵니다").
 * - Optional substring `query` filters by Korean display name, catalog name, ID, category, or source.
 * - Sorted by: `compatible` first → `exactIdMatch` first → descending `score` → Korean display name.
 */
export function suggestReconnectCandidates(params: {
  readonly project: Project;
  readonly missingKind: MissingDefinitionKind;
  readonly missingId: string;
  /** Optional subset of placeholder instance IDs (defaults to all instances using `missingId`). */
  readonly instanceIds?: readonly string[];
  readonly catalog?: ReconnectCatalogSources;
  readonly query?: string;
  /** When `true` (default), omit part candidates incompatible with existing joints/parameters. */
  readonly onlyCompatible?: boolean;
}): readonly ReconnectCandidate[] {
  const onlyCompatible = params.onlyCompatible ?? true;
  const queryNorm = (params.query ?? "").trim().toLowerCase();

  if (params.missingKind === "material") {
    return suggestMaterialCandidates({
      project: params.project,
      missingId: params.missingId,
      catalog: params.catalog,
      queryNorm,
    });
  }

  return suggestPartCandidates({
    project: params.project,
    missingId: params.missingId,
    instanceIds: params.instanceIds,
    catalog: params.catalog,
    queryNorm,
    onlyCompatible,
  });
}

function suggestPartCandidates(params: {
  readonly project: Project;
  readonly missingId: string;
  readonly instanceIds?: readonly string[];
  readonly catalog?: ReconnectCatalogSources;
  readonly queryNorm: string;
  readonly onlyCompatible: boolean;
}): readonly PartReconnectCandidate[] {
  const projectParts = params.project.design?.parts ?? [];
  const projectPartIds = new Set(projectParts.map((p) => p.id));

  const targetInstanceIds =
    params.instanceIds && params.instanceIds.length > 0
      ? params.instanceIds
      : (params.project.design?.instances ?? [])
          .filter((i) => i.part === params.missingId)
          .map((i) => i.id);

  // Deduplicate candidate PartDefs by ID: project > local_catalog > builtin_catalog.
  const collected = new Map<
    string,
    { readonly partDef: PartDef; readonly origin: MissingDefinitionCandidateOrigin }
  >();

  for (const part of projectParts) {
    collected.set(part.id, { partDef: part, origin: "project" });
  }
  for (const part of params.catalog?.localParts ?? []) {
    if (!collected.has(part.id)) {
      collected.set(part.id, { partDef: part, origin: "local_catalog" });
    }
  }
  const builtinParts = params.catalog?.parts ?? BUILTIN_PART_DEFS;
  for (const part of builtinParts) {
    if (!collected.has(part.id)) {
      collected.set(part.id, { partDef: part, origin: "builtin_catalog" });
    }
  }

  const candidates: PartReconnectCandidate[] = [];
  for (const { partDef, origin } of collected.values()) {
    const libraryEntry = buildPartLibraryEntry(partDef);
    const compatibilityIssues = checkPartCandidateCompatibility({
      project: params.project,
      candidatePart: partDef,
      targetInstanceIds,
    });
    const compatible = compatibilityIssues.length === 0;
    if (params.onlyCompatible && !compatible) continue;

    const exactIdMatch = partDef.id === params.missingId;
    const alreadyInProject = projectPartIds.has(partDef.id);
    const primary = resolvePartPrimaryBadge(libraryEntry);
    const previewFields = formatPartPreviewFields(libraryEntry);

    const searchText = [
      partDef.id,
      partDef.name,
      libraryEntry.displayName,
      libraryEntry.categoryLabel,
      originLabelKo(origin),
      primary.source.ref,
    ]
      .join(" ")
      .toLowerCase();

    if (params.queryNorm.length > 0 && !searchText.includes(params.queryNorm)) {
      continue;
    }

    const sim = tokenSimilarityScore(params.missingId, [
      partDef.id,
      partDef.name,
      libraryEntry.displayName,
      partDef.role ?? "",
    ]);
    let score = sim * 50;
    if (compatible) score += 100;
    if (exactIdMatch) score += 200;
    if (alreadyInProject) score += 20;
    if (primary.badge === "cite") score += 10;

    candidates.push({
      kind: "part",
      id: partDef.id,
      displayName: libraryEntry.displayName,
      catalogName: partDef.name,
      origin,
      originLabelKo: originLabelKo(origin),
      partDef,
      libraryEntry,
      exactIdMatch,
      alreadyInProject,
      compatible,
      compatibilityIssues,
      score,
      previewFields,
      primaryBadge: primary.badge,
      primaryBadgeLabelKo: VALUE_BADGE_LABELS[primary.badge],
      primarySource: primary.source,
      searchText,
    });
  }

  candidates.sort((a, b) => {
    if (a.compatible !== b.compatible) return a.compatible ? -1 : 1;
    if (a.exactIdMatch !== b.exactIdMatch) return a.exactIdMatch ? -1 : 1;
    if (Math.abs(a.score - b.score) > 1e-6) return b.score - a.score;
    return a.displayName.localeCompare(b.displayName, "ko");
  });

  return candidates;
}

function suggestMaterialCandidates(params: {
  readonly project: Project;
  readonly missingId: string;
  readonly catalog?: ReconnectCatalogSources;
  readonly queryNorm: string;
}): readonly MaterialReconnectCandidate[] {
  const projectMaterials = params.project.design?.materials ?? [];
  const projectMaterialIds = new Set(projectMaterials.map((m) => m.id));
  const builtinOptionsById = new Map<string, PartMaterialOption>(
    BUILTIN_MATERIAL_CATALOG.map((m) => [m.id, m]),
  );

  const collected = new Map<
    string,
    { readonly material: Material; readonly origin: MissingDefinitionCandidateOrigin }
  >();

  for (const mat of projectMaterials) {
    collected.set(mat.id, { material: mat, origin: "project" });
  }
  for (const mat of params.catalog?.localMaterials ?? []) {
    if (!collected.has(mat.id)) {
      collected.set(mat.id, { material: mat, origin: "local_catalog" });
    }
  }
  const builtinMaterials =
    params.catalog?.materials ?? BUILTIN_MATERIAL_CATALOG.map((entry) => entry.material);
  for (const mat of builtinMaterials) {
    if (!collected.has(mat.id)) {
      collected.set(mat.id, { material: mat, origin: "builtin_catalog" });
    }
  }

  const candidates: MaterialReconnectCandidate[] = [];
  for (const { material, origin } of collected.values()) {
    const option = builtinOptionsById.get(material.id);
    const displayName = option?.shortName ?? material.name;
    const exactIdMatch = material.id === params.missingId;
    const alreadyInProject = projectMaterialIds.has(material.id);
    const primaryBadge: ValueBadgeKind = material.density.badge;
    const primarySource = material.density.source;
    const previewFields = formatMaterialPreviewFields(material);

    const searchText = [
      material.id,
      material.name,
      displayName,
      originLabelKo(origin),
      primarySource.ref,
    ]
      .join(" ")
      .toLowerCase();

    if (params.queryNorm.length > 0 && !searchText.includes(params.queryNorm)) {
      continue;
    }

    const sim = tokenSimilarityScore(params.missingId, [material.id, material.name, displayName]);
    let score = 100 + sim * 50;
    if (exactIdMatch) score += 200;
    if (alreadyInProject) score += 20;
    if (primaryBadge === "cite") score += 10;

    candidates.push({
      kind: "material",
      id: material.id,
      displayName,
      catalogName: material.name,
      origin,
      originLabelKo: originLabelKo(origin),
      material,
      exactIdMatch,
      alreadyInProject,
      compatible: true,
      compatibilityIssues: [],
      score,
      previewFields,
      primaryBadge,
      primaryBadgeLabelKo: VALUE_BADGE_LABELS[primaryBadge],
      primarySource,
      searchText,
    });
  }

  candidates.sort((a, b) => {
    if (a.exactIdMatch !== b.exactIdMatch) return a.exactIdMatch ? -1 : 1;
    if (Math.abs(a.score - b.score) > 1e-6) return b.score - a.score;
    return a.displayName.localeCompare(b.displayName, "ko");
  });

  return candidates;
}

// ---------------------------------------------------------------------------
// 8. Pure Local Command Application (immutable snapshot for controller/tests)
// ---------------------------------------------------------------------------

/**
 * Purely apply the subset of C-06/C-07 `EditCommand`s emitted by reconnect/delete workflows
 * to produce a new immutable `Project` snapshot without mutating `project` (D1).
 */
export function applyMissingDefCommandsLocally(
  project: Project,
  commands: readonly EditCommand[],
): Project {
  const next = deepClone(project);
  const design = next.design ?? (next.design = {});
  const parts = design.parts ?? (design.parts = []);
  const materials = design.materials ?? (design.materials = []);
  let instances = design.instances ?? (design.instances = []);
  let joints = design.joints ?? (design.joints = []);
  let actuators = design.actuators ?? (design.actuators = []);

  for (const cmd of commands) {
    switch (cmd.type) {
      case "add_part_def": {
        const exists = parts.some((p) => p.id === cmd.part.id);
        if (!exists) {
          const clonedPart = deepClone(cmd.part);
          if (cmd.index != null && cmd.index >= 0 && cmd.index <= parts.length) {
            parts.splice(cmd.index, 0, clonedPart);
          } else {
            parts.push(clonedPart);
          }
        }
        break;
      }
      case "add_material_def": {
        const exists = materials.some((m) => m.id === cmd.material.id);
        if (!exists) {
          const clonedMat = deepClone(cmd.material);
          if (cmd.index != null && cmd.index >= 0 && cmd.index <= materials.length) {
            materials.splice(cmd.index, 0, clonedMat);
          } else {
            materials.push(clonedMat);
          }
        }
        break;
      }
      case "relink_instance": {
        const inst = instances.find((i) => i.id === cmd.id);
        if (inst) {
          inst.part = cmd.part;
        }
        break;
      }
      case "set_instance_material": {
        const inst = instances.find((i) => i.id === cmd.id);
        if (inst) {
          inst.material = cmd.material;
        }
        break;
      }
      case "remove_assumption": {
        if (next.assumptions?.assumptions) {
          next.assumptions.assumptions = next.assumptions.assumptions.filter(
            (a) => a.key !== cmd.key,
          );
        }
        break;
      }
      case "remove_joint": {
        joints = joints.filter((j) => j.id !== cmd.id);
        design.joints = joints;
        const removedActIds = new Set<string>(
          actuators.filter((a) => a.joint === cmd.id).map((a) => a.id),
        );
        if (removedActIds.size > 0) {
          actuators = actuators.filter((a) => !removedActIds.has(a.id));
          design.actuators = actuators;
          if (design.schedule?.entries) {
            design.schedule.entries = design.schedule.entries.filter(
              (entry) => !(entry.type === "actuate" && removedActIds.has(entry.actuator)),
            );
          }
        }
        break;
      }
      case "remove_instance": {
        instances = instances.filter((i) => i.id !== cmd.id);
        design.instances = instances;
        const removedJointIds = new Set<string>(
          joints
            .filter((j) => j.a.instance === cmd.id || j.b.instance === cmd.id)
            .map((j) => j.id),
        );
        joints = joints.filter((j) => !removedJointIds.has(j.id));
        design.joints = joints;
        const removedActIds = new Set<string>(
          actuators
            .filter(
              (a) =>
                a.instance === cmd.id ||
                a.supply === cmd.id ||
                (a.joint != null && removedJointIds.has(a.joint)),
            )
            .map((a) => a.id),
        );
        actuators = actuators.filter((a) => !removedActIds.has(a.id));
        design.actuators = actuators;
        if (design.schedule?.entries) {
          design.schedule.entries = design.schedule.entries.filter((entry) => {
            if (entry.type === "actuate") return !removedActIds.has(entry.actuator);
            if (entry.type === "separate") return entry.separator !== cmd.id;
            return true;
          });
        }
        break;
      }
      default:
        break;
    }
  }

  return next;
}

// ---------------------------------------------------------------------------
// 9. Atomic Reconnect Command Planners (Part & Material) with V5 Badge Update
// ---------------------------------------------------------------------------

/**
 * Plan an atomic reconnect command for a missing part definition (C-06 / C-07):
 * - If `targetPart.id === missingPartId` and the project does not yet carry it, emits a single
 *   `AddPartDef` (reconnecting every placeholder referencing `missingPartId` in one step).
 * - If `targetPart.id !== missingPartId`, emits `AddPartDef` (only if not yet in project) plus
 *   one `RelinkInstance` per targeted instance, wrapped in ONE atomic `CommandBatch` so a single
 *   `undo` restores the placeholders cleanly.
 * - Rejects without emitting any command when `targetPart` violates existing joint snap points or
 *   parameter bounds.
 * - Updates V5 badges from `targetPart`'s authoritative provenance and invalidates any `"valid"` verdict.
 */
export function planReconnectMissingPart(params: {
  readonly project: Project;
  readonly missingPartId: string;
  readonly targetPart: PartDef;
  /** Optional subset of placeholder instances; defaults to all instances using `missingPartId`. */
  readonly instanceIds?: readonly string[];
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
  readonly currentVerdict?: VerdictState;
}): PlanReconnectResult {
  const currentVerdict = params.currentVerdict ?? "none";
  const currentReport = detectMissingDefinitions(params.project);
  const existingPartIds = new Set((params.project.design?.parts ?? []).map((p) => p.id));

  const targetInstances = (params.project.design?.instances ?? []).filter((inst) => {
    if (inst.part !== params.missingPartId) return false;
    if (params.instanceIds && params.instanceIds.length > 0) {
      return params.instanceIds.includes(inst.id);
    }
    return true;
  });

  const libraryEntry = buildPartLibraryEntry(params.targetPart);
  const primary = resolvePartPrimaryBadge(libraryEntry);
  const previewFields = formatPartPreviewFields(libraryEntry);

  if (targetInstances.length === 0) {
    return {
      accepted: false,
      kind: "part",
      missingId: params.missingPartId,
      targetDefinitionId: params.targetPart.id,
      targetDisplayName: libraryEntry.displayName,
      strategy: "rejected",
      affectedInstanceIds: [],
      compatibilityIssues: [],
      rejectionMessageKo: `빠진 부품 정의 '${params.missingPartId}'를 참조하는 자리표시 인스턴스가 없습니다.`,
      commands: [],
      command: null,
      publish: null,
      updatedProject: null,
      badgeUpdates: [],
      updatedReport: currentReport,
      verdict: unchangedVerdictStatus(currentVerdict),
      noticeKo: null,
    };
  }

  const targetInstanceIds = targetInstances.map((i) => i.id);
  const compatibilityIssues = checkPartCandidateCompatibility({
    project: params.project,
    candidatePart: params.targetPart,
    targetInstanceIds,
  });

  if (compatibilityIssues.length > 0) {
    return {
      accepted: false,
      kind: "part",
      missingId: params.missingPartId,
      targetDefinitionId: params.targetPart.id,
      targetDisplayName: libraryEntry.displayName,
      strategy: "rejected",
      affectedInstanceIds: [],
      compatibilityIssues,
      rejectionMessageKo: compatibilityIssues[0]!.messageKo,
      commands: [],
      command: null,
      publish: null,
      updatedProject: null,
      badgeUpdates: [],
      updatedReport: currentReport,
      verdict: unchangedVerdictStatus(currentVerdict),
      noticeKo: null,
    };
  }

  const edits: EditCommand[] = [];
  const needAddDef = !existingPartIds.has(params.targetPart.id);
  const sameId = params.targetPart.id === params.missingPartId;

  if (needAddDef) {
    const addCmd: AddPartDef = {
      type: "add_part_def",
      part: deepClone(params.targetPart),
    };
    edits.push(addCmd);
  }

  if (!sameId) {
    for (const instId of targetInstanceIds) {
      const relinkCmd: RelinkInstance = {
        type: "relink_instance",
        id: instId,
        part: params.targetPart.id,
      };
      edits.push(relinkCmd);
    }
  }

  const strategy: PlanReconnectResult["strategy"] = sameId
    ? "add_part_def"
    : needAddDef
      ? "add_part_def_and_relink"
      : "relink_instance";

  const command = buildAtomicCommand(edits);
  const publish =
    command && params.commandId !== undefined
      ? buildPublishMessage({
          id: params.commandId,
          baseRevision: params.baseRevision ?? 0,
          command,
          origin: params.origin ?? "mouse",
        })
      : null;

  const updatedProject = applyMissingDefCommandsLocally(params.project, edits);
  const updatedReport = detectMissingDefinitions(updatedProject);

  // If same-ID AddPartDef was emitted, every instance using `missingPartId` was reconnected.
  const affectedInstanceIds = sameId
    ? (params.project.design?.instances ?? [])
        .filter((i) => i.part === params.missingPartId)
        .map((i) => i.id)
    : targetInstanceIds;

  const badgeUpdates: ReconnectV5BadgeUpdate[] = affectedInstanceIds.map((instanceId) => ({
    instanceId,
    targetKind: "part",
    definitionId: params.targetPart.id,
    definitionName: libraryEntry.displayName,
    previousBadge: null,
    nextBadge: primary.badge,
    nextBadgeLabelKo: VALUE_BADGE_LABELS[primary.badge],
    source: primary.source,
    previewFields,
    summaryKo: `값은 ${libraryEntry.displayName}에서 왔습니다 (${VALUE_BADGE_LABELS[primary.badge]})`,
  }));

  return {
    accepted: true,
    kind: "part",
    missingId: params.missingPartId,
    targetDefinitionId: params.targetPart.id,
    targetDisplayName: libraryEntry.displayName,
    strategy,
    affectedInstanceIds,
    compatibilityIssues: [],
    rejectionMessageKo: null,
    commands: edits,
    command,
    publish,
    updatedProject,
    badgeUpdates,
    updatedReport,
    verdict: invalidateVerdictOnMutation(currentVerdict),
    noticeKo: MISSING_DEF_RECONNECT_SUCCESS_NOTICE_KO,
  };
}

/**
 * Plan an atomic reconnect command for a missing material definition (C-06 / C-07):
 * - If `targetMaterial.id === missingMaterialId`, emits a single `AddMaterialDef`.
 * - If `targetMaterial.id !== missingMaterialId`, emits `AddMaterialDef` (if not yet in project)
 *   plus `SetInstanceMaterial` for each targeted instance in ONE atomic `CommandBatch`.
 * - Updates V5 badges from `targetMaterial.density.badge` & `source` and invalidates `"valid"` verdict.
 */
export function planReconnectMissingMaterial(params: {
  readonly project: Project;
  readonly missingMaterialId: string;
  readonly targetMaterial: Material;
  readonly instanceIds?: readonly string[];
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
  readonly currentVerdict?: VerdictState;
}): PlanReconnectResult {
  const currentVerdict = params.currentVerdict ?? "none";
  const currentReport = detectMissingDefinitions(params.project);
  const existingMaterialIds = new Set((params.project.design?.materials ?? []).map((m) => m.id));

  const targetInstances = (params.project.design?.instances ?? []).filter((inst) => {
    if (inst.material !== params.missingMaterialId) return false;
    if (params.instanceIds && params.instanceIds.length > 0) {
      return params.instanceIds.includes(inst.id);
    }
    return true;
  });

  const builtinOpt = BUILTIN_MATERIAL_CATALOG.find((m) => m.id === params.targetMaterial.id);
  const displayName = builtinOpt?.shortName ?? params.targetMaterial.name;
  const previewFields = formatMaterialPreviewFields(params.targetMaterial);

  if (targetInstances.length === 0) {
    return {
      accepted: false,
      kind: "material",
      missingId: params.missingMaterialId,
      targetDefinitionId: params.targetMaterial.id,
      targetDisplayName: displayName,
      strategy: "rejected",
      affectedInstanceIds: [],
      compatibilityIssues: [],
      rejectionMessageKo: `빠진 재질 정의 '${params.missingMaterialId}'를 참조하는 인스턴스가 없습니다.`,
      commands: [],
      command: null,
      publish: null,
      updatedProject: null,
      badgeUpdates: [],
      updatedReport: currentReport,
      verdict: unchangedVerdictStatus(currentVerdict),
      noticeKo: null,
    };
  }

  const targetInstanceIds = targetInstances.map((i) => i.id);
  const edits: EditCommand[] = [];
  const needAddDef = !existingMaterialIds.has(params.targetMaterial.id);
  const sameId = params.targetMaterial.id === params.missingMaterialId;

  if (needAddDef) {
    const addCmd: AddMaterialDef = {
      type: "add_material_def",
      material: deepClone(params.targetMaterial),
    };
    edits.push(addCmd);
  }

  if (!sameId) {
    for (const instId of targetInstanceIds) {
      const setMatCmd: SetInstanceMaterial = {
        type: "set_instance_material",
        id: instId,
        material: params.targetMaterial.id,
      };
      edits.push(setMatCmd);
    }
  }

  const strategy: PlanReconnectResult["strategy"] = sameId
    ? "add_material_def"
    : needAddDef
      ? "add_material_def_and_assign"
      : "set_instance_material";

  const command = buildAtomicCommand(edits);
  const publish =
    command && params.commandId !== undefined
      ? buildPublishMessage({
          id: params.commandId,
          baseRevision: params.baseRevision ?? 0,
          command,
          origin: params.origin ?? "mouse",
        })
      : null;

  const updatedProject = applyMissingDefCommandsLocally(params.project, edits);
  const updatedReport = detectMissingDefinitions(updatedProject);

  const affectedInstanceIds = sameId
    ? (params.project.design?.instances ?? [])
        .filter((i) => i.material === params.missingMaterialId)
        .map((i) => i.id)
    : targetInstanceIds;

  const primaryBadge: ValueBadgeKind = params.targetMaterial.density.badge;
  const primarySource = params.targetMaterial.density.source;

  const badgeUpdates: ReconnectV5BadgeUpdate[] = affectedInstanceIds.map((instanceId) => ({
    instanceId,
    targetKind: "material",
    definitionId: params.targetMaterial.id,
    definitionName: displayName,
    previousBadge: null,
    nextBadge: primaryBadge,
    nextBadgeLabelKo: VALUE_BADGE_LABELS[primaryBadge],
    source: primarySource,
    previewFields,
    summaryKo: `값은 ${displayName}에서 왔습니다 (${VALUE_BADGE_LABELS[primaryBadge]})`,
  }));

  return {
    accepted: true,
    kind: "material",
    missingId: params.missingMaterialId,
    targetDefinitionId: params.targetMaterial.id,
    targetDisplayName: displayName,
    strategy,
    affectedInstanceIds,
    compatibilityIssues: [],
    rejectionMessageKo: null,
    commands: edits,
    command,
    publish,
    updatedProject,
    badgeUpdates,
    updatedReport,
    verdict: invalidateVerdictOnMutation(currentVerdict),
    noticeKo: MISSING_DEF_RECONNECT_SUCCESS_NOTICE_KO,
  };
}

/**
 * Plan atomic deletion of placeholder instances (and their dangling joints / editable assumptions)
 * using the canonical `planDeleteInstances` builder from `apps/studio/src/assembly/ops.ts`.
 */
export function planDeleteMissingDefinitionInstances(params: {
  readonly project: Project;
  readonly missingKind: MissingDefinitionKind;
  readonly missingId: string;
  readonly instanceIds?: readonly string[];
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
  readonly currentVerdict?: VerdictState;
}): {
  readonly deleteResult: DeleteInstancesResult;
  readonly updatedProject: Project | null;
  readonly updatedReport: ProjectMissingDefinitionReport;
  readonly verdict: ReconnectVerdictStatus;
} {
  const currentVerdict = params.currentVerdict ?? "none";
  const allUsing = (params.project.design?.instances ?? [])
    .filter((inst) =>
      params.missingKind === "part"
        ? inst.part === params.missingId
        : inst.material === params.missingId,
    )
    .map((inst) => inst.id);

  const targetIds =
    params.instanceIds && params.instanceIds.length > 0
      ? params.instanceIds.filter((id) => allUsing.includes(id))
      : allUsing;

  const deleteResult = planDeleteInstances({
    project: params.project,
    instanceIds: targetIds,
    commandId: params.commandId,
    baseRevision: params.baseRevision,
    origin: params.origin,
  });

  if (!deleteResult.command) {
    return {
      deleteResult,
      updatedProject: null,
      updatedReport: detectMissingDefinitions(params.project),
      verdict: unchangedVerdictStatus(currentVerdict),
    };
  }

  const updatedProject = applyMissingDefCommandsLocally(params.project, deleteResult.commands);
  return {
    deleteResult,
    updatedProject,
    updatedReport: detectMissingDefinitions(updatedProject),
    verdict: invalidateVerdictOnMutation(currentVerdict),
  };
}

// ---------------------------------------------------------------------------
// 10. Stateful Transport-Agnostic Controller with Undo / Redo (mirrors PoseInputController)
// ---------------------------------------------------------------------------

export interface MissingDefinitionControllerOptions {
  readonly project: Project;
  readonly surface?: MissingDefinitionSurface;
  readonly engineOnline?: boolean;
  readonly baseRevision?: number;
  readonly currentVerdict?: VerdictState;
  readonly origin?: Origin;
  readonly catalog?: ReconnectCatalogSources;
  readonly externalBlockers?: readonly ExternalBlockingReason[];
  readonly idGenerator?: CommandIdGenerator;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
}

/**
 * Stateful, transport-agnostic controller coordinating missing-definition detection,
 * inspector/popover view models, candidate suggestions, atomic reconnect/delete publishing,
 * V5 badge updates, lock-gate evaluation, and one-step undo/redo (`C-07`, Issue #456).
 *
 * Follows `client-adapter.md` D1 (never mutates caller's input `Project`; keeps immutable
 * snapshots for local undo/redo parity alongside wire `Publish` / `Request` messages).
 */
export class MissingDefinitionController {
  private project: Project;
  private surface: MissingDefinitionSurface;
  private engineOnline: boolean;
  private baseRevision: number;
  private verdictState: VerdictState;
  private readonly origin: Origin;
  private readonly catalog?: ReconnectCatalogSources;
  private externalBlockers: readonly ExternalBlockingReason[];
  private readonly idGen: CommandIdGenerator;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;
  private readonly undoStack: MissingDefHistoryEntry[] = [];
  private readonly redoStack: MissingDefHistoryEntry[] = [];
  private lastBadgeUpdates: readonly ReconnectV5BadgeUpdate[] = [];
  private lastNoticeKo: string | null = null;

  constructor(options: MissingDefinitionControllerOptions) {
    this.project = deepClone(options.project);
    this.surface = options.surface ?? "studio";
    this.engineOnline = options.engineOnline ?? true;
    this.baseRevision = options.baseRevision ?? 0;
    this.verdictState = options.currentVerdict ?? "none";
    this.origin = options.origin ?? "mouse";
    this.catalog = options.catalog;
    this.externalBlockers = options.externalBlockers ?? [];
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("missing-def");
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
  }

  getProject(): Project {
    return this.project;
  }

  getSurface(): MissingDefinitionSurface {
    return this.surface;
  }

  getRevision(): number {
    return this.baseRevision;
  }

  getVerdictState(): VerdictState {
    return this.verdictState;
  }

  getLastBadgeUpdates(): readonly ReconnectV5BadgeUpdate[] {
    return this.lastBadgeUpdates;
  }

  getLastNoticeKo(): string | null {
    return this.lastNoticeKo;
  }

  canUndo(): boolean {
    return this.surface === "studio" && this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.surface === "studio" && this.redoStack.length > 0;
  }

  setEngineOnline(online: boolean): void {
    this.engineOnline = online;
  }

  setExternalBlockers(blockers: readonly ExternalBlockingReason[]): void {
    this.externalBlockers = [...blockers];
  }

  getReport(): ProjectMissingDefinitionReport {
    return detectMissingDefinitions(this.project, { surface: this.surface });
  }

  getLockGate(): StudioActionLockGate {
    return evaluateActionLockGate({
      project: this.project,
      surface: this.surface,
      engineOnline: this.engineOnline,
      externalBlockers: this.externalBlockers,
    });
  }

  getInspectorViewModel(instanceId: string): MissingDefinitionInspectorViewModel | null {
    return buildMissingDefinitionInspectorViewModel({
      project: this.project,
      instanceId,
      surface: this.surface,
    });
  }

  suggestCandidates(params: {
    readonly missingKind: MissingDefinitionKind;
    readonly missingId: string;
    readonly instanceIds?: readonly string[];
    readonly query?: string;
    readonly onlyCompatible?: boolean;
  }): readonly ReconnectCandidate[] {
    return suggestReconnectCandidates({
      project: this.project,
      missingKind: params.missingKind,
      missingId: params.missingId,
      instanceIds: params.instanceIds,
      catalog: this.catalog,
      query: params.query,
      onlyCompatible: params.onlyCompatible,
    });
  }

  /**
   * Commit an atomic reconnection for a missing part definition (`AddPartDef` or `RelinkInstance` batch).
   * Refused in `shared_play` mode (read-only).
   */
  reconnectPart(params: {
    readonly missingPartId: string;
    readonly targetPart: PartDef;
    readonly instanceIds?: readonly string[];
  }): PlanReconnectResult {
    if (this.surface === "shared_play") {
      return {
        accepted: false,
        kind: "part",
        missingId: params.missingPartId,
        targetDefinitionId: params.targetPart.id,
        targetDisplayName: params.targetPart.name,
        strategy: "rejected",
        affectedInstanceIds: [],
        compatibilityIssues: [],
        rejectionMessageKo: MISSING_DEF_PLAY_NO_EDIT_NOTE_KO,
        commands: [],
        command: null,
        publish: null,
        updatedProject: null,
        badgeUpdates: [],
        updatedReport: this.getReport(),
        verdict: unchangedVerdictStatus(this.verdictState),
        noticeKo: null,
      };
    }

    const commandId = this.idGen.next("reconnect-part");
    const result = planReconnectMissingPart({
      project: this.project,
      missingPartId: params.missingPartId,
      targetPart: params.targetPart,
      instanceIds: params.instanceIds,
      commandId,
      baseRevision: this.baseRevision,
      origin: this.origin,
      currentVerdict: this.verdictState,
    });

    if (result.accepted && result.command && result.updatedProject) {
      const beforeProject = this.project;
      this.project = result.updatedProject;
      this.baseRevision += 1;
      this.verdictState = result.verdict.verdictState;
      this.lastBadgeUpdates = result.badgeUpdates;
      this.lastNoticeKo = result.noticeKo;
      this.undoStack.push({
        kind: "reconnect",
        commandId,
        missingKind: "part",
        missingId: params.missingPartId,
        targetDefinitionId: params.targetPart.id,
        affectedInstanceIds: result.affectedInstanceIds,
        command: result.command,
        beforeProject,
        afterProject: result.updatedProject,
        badgeUpdates: result.badgeUpdates,
        noticeKo: result.noticeKo ?? MISSING_DEF_RECONNECT_SUCCESS_NOTICE_KO,
      });
      this.redoStack.length = 0;
      if (result.publish) {
        this.onPublish?.(result.publish);
      }
    }

    return result;
  }

  /**
   * Commit an atomic reconnection for a missing material definition (`AddMaterialDef` or `SetInstanceMaterial` batch).
   * Refused in `shared_play` mode (read-only).
   */
  reconnectMaterial(params: {
    readonly missingMaterialId: string;
    readonly targetMaterial: Material;
    readonly instanceIds?: readonly string[];
  }): PlanReconnectResult {
    if (this.surface === "shared_play") {
      return {
        accepted: false,
        kind: "material",
        missingId: params.missingMaterialId,
        targetDefinitionId: params.targetMaterial.id,
        targetDisplayName: params.targetMaterial.name,
        strategy: "rejected",
        affectedInstanceIds: [],
        compatibilityIssues: [],
        rejectionMessageKo: MISSING_DEF_PLAY_NO_EDIT_NOTE_KO,
        commands: [],
        command: null,
        publish: null,
        updatedProject: null,
        badgeUpdates: [],
        updatedReport: this.getReport(),
        verdict: unchangedVerdictStatus(this.verdictState),
        noticeKo: null,
      };
    }

    const commandId = this.idGen.next("reconnect-material");
    const result = planReconnectMissingMaterial({
      project: this.project,
      missingMaterialId: params.missingMaterialId,
      targetMaterial: params.targetMaterial,
      instanceIds: params.instanceIds,
      commandId,
      baseRevision: this.baseRevision,
      origin: this.origin,
      currentVerdict: this.verdictState,
    });

    if (result.accepted && result.command && result.updatedProject) {
      const beforeProject = this.project;
      this.project = result.updatedProject;
      this.baseRevision += 1;
      this.verdictState = result.verdict.verdictState;
      this.lastBadgeUpdates = result.badgeUpdates;
      this.lastNoticeKo = result.noticeKo;
      this.undoStack.push({
        kind: "reconnect",
        commandId,
        missingKind: "material",
        missingId: params.missingMaterialId,
        targetDefinitionId: params.targetMaterial.id,
        affectedInstanceIds: result.affectedInstanceIds,
        command: result.command,
        beforeProject,
        afterProject: result.updatedProject,
        badgeUpdates: result.badgeUpdates,
        noticeKo: result.noticeKo ?? MISSING_DEF_RECONNECT_SUCCESS_NOTICE_KO,
      });
      this.redoStack.length = 0;
      if (result.publish) {
        this.onPublish?.(result.publish);
      }
    }

    return result;
  }

  /**
   * Atomically delete placeholder instances referencing `missingId` (along with dangling joints &
   * editable bound assumptions). Refused in `shared_play` mode.
   */
  deleteMissingInstances(params: {
    readonly missingKind: MissingDefinitionKind;
    readonly missingId: string;
    readonly instanceIds?: readonly string[];
  }): {
    readonly accepted: boolean;
    readonly deleteResult: DeleteInstancesResult | null;
    readonly report: ProjectMissingDefinitionReport;
    readonly lockGate: StudioActionLockGate;
    readonly verdict: ReconnectVerdictStatus;
    readonly rejectionMessageKo: string | null;
  } {
    if (this.surface === "shared_play") {
      return {
        accepted: false,
        deleteResult: null,
        report: this.getReport(),
        lockGate: this.getLockGate(),
        verdict: unchangedVerdictStatus(this.verdictState),
        rejectionMessageKo: MISSING_DEF_PLAY_NO_EDIT_NOTE_KO,
      };
    }

    const commandId = this.idGen.next("delete-missing");
    const planned = planDeleteMissingDefinitionInstances({
      project: this.project,
      missingKind: params.missingKind,
      missingId: params.missingId,
      instanceIds: params.instanceIds,
      commandId,
      baseRevision: this.baseRevision,
      origin: this.origin,
      currentVerdict: this.verdictState,
    });

    if (!planned.deleteResult.command || !planned.updatedProject) {
      return {
        accepted: false,
        deleteResult: planned.deleteResult,
        report: this.getReport(),
        lockGate: this.getLockGate(),
        verdict: planned.verdict,
        rejectionMessageKo: `지울 자리표시 인스턴스를 찾을 수 없습니다 ('${params.missingId}').`,
      };
    }

    const beforeProject = this.project;
    this.project = planned.updatedProject;
    this.baseRevision += 1;
    this.verdictState = planned.verdict.verdictState;
    this.lastBadgeUpdates = [];
    this.lastNoticeKo = `자리표시 ${planned.deleteResult.deletedInstanceIds.length}개와 결합 ${planned.deleteResult.removedJointIds.length}개를 지웠습니다.`;
    this.undoStack.push({
      kind: "delete",
      commandId,
      missingKind: params.missingKind,
      missingId: params.missingId,
      targetDefinitionId: null,
      affectedInstanceIds: planned.deleteResult.deletedInstanceIds,
      command: planned.deleteResult.command,
      beforeProject,
      afterProject: planned.updatedProject,
      badgeUpdates: [],
      noticeKo: this.lastNoticeKo,
    });
    this.redoStack.length = 0;

    if (planned.deleteResult.publish) {
      this.onPublish?.(planned.deleteResult.publish);
    }

    return {
      accepted: true,
      deleteResult: planned.deleteResult,
      report: this.getReport(),
      lockGate: this.getLockGate(),
      verdict: planned.verdict,
      rejectionMessageKo: null,
    };
  }

  /** Undo the most recent reconnect or placeholder delete in one step, emitting wire `Request("undo")`. */
  undo(): MissingDefUndoRedoOutcome {
    if (this.surface === "shared_play" || this.undoStack.length === 0) {
      return {
        performed: false,
        action: "undo",
        request: null,
        entry: null,
        project: this.project,
        report: this.getReport(),
        lockGate: this.getLockGate(),
        verdict: unchangedVerdictStatus(this.verdictState),
      };
    }

    const entry = this.undoStack.pop()!;
    this.redoStack.push(entry);
    this.project = entry.beforeProject;
    this.baseRevision += 1;
    this.lastBadgeUpdates = [];
    this.lastNoticeKo = null;

    const request = buildUndoRedoRequest({
      id: this.idGen.next("undo"),
      action: "undo",
      origin: this.origin,
    });
    this.onRequest?.(request);

    return {
      performed: true,
      action: "undo",
      request,
      entry,
      project: this.project,
      report: this.getReport(),
      lockGate: this.getLockGate(),
      verdict: unchangedVerdictStatus(this.verdictState),
    };
  }

  /** Redo the most recently undone reconnect or delete in one step, emitting wire `Request("redo")`. */
  redo(): MissingDefUndoRedoOutcome {
    if (this.surface === "shared_play" || this.redoStack.length === 0) {
      return {
        performed: false,
        action: "redo",
        request: null,
        entry: null,
        project: this.project,
        report: this.getReport(),
        lockGate: this.getLockGate(),
        verdict: unchangedVerdictStatus(this.verdictState),
      };
    }

    const entry = this.redoStack.pop()!;
    this.undoStack.push(entry);
    this.project = entry.afterProject;
    this.baseRevision += 1;
    this.lastBadgeUpdates = entry.badgeUpdates;
    this.lastNoticeKo = entry.noticeKo;

    const request = buildUndoRedoRequest({
      id: this.idGen.next("redo"),
      action: "redo",
      origin: this.origin,
    });
    this.onRequest?.(request);

    return {
      performed: true,
      action: "redo",
      request,
      entry,
      project: this.project,
      report: this.getReport(),
      lockGate: this.getLockGate(),
      verdict: unchangedVerdictStatus(this.verdictState),
    };
  }
}

export type { ParamValue };
