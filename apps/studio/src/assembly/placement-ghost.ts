/**
 * Desktop placement ghost preview, break-threshold disclosure, and explicit Korean
 * snap-rejection reason reporting (`B-08`, Issue #440; SC-15 S8).
 *
 * Design & honesty invariants (`docs/plan/values.md` V1, V2, V3, V5; `design/briefs/sc-15.md` 4.3, S8;
 * `docs/research/benchmarks/kerbal-space-program.md` A3, A4, 4.1, 5):
 * - Reuses the exact same canonical snap matcher and closed-form alignment rules (`apps/studio/src/snap/`)
 *   shared with `B-04b` and `XR-02c` so desktop ghost poses match the committed joint pose bit-for-bit.
 * - Translates both client-side `SnapRejection` codes (`B-04b`) and core C-02c validator `Reason`
 *   entries (`invalid_snap`, `overlap`, `floating`, `unknown_id`, `missing_definition`, etc.) into
 *   explicit, non-color-only Korean sentences paired with the canonical rejection category
 *   (`incompatible_snap` | `overlap` | `floating` | `out_of_bounds` | `invalid_parent`).
 * - Never communicates acceptance or rejection by colour alone: always supplies icon/glyph (`+` / `⊘`),
 *   Korean status label (`붙을 위치` / `붙지 않음`), reason sentence, and next-action hint.
 * - Surfaces the candidate joint's `break_threshold` field (`B-04a` / `Joint.break_threshold`) next to
 *   the ghost snap point with value, unit (`N`), V5 provenance badge, and `"단순화 모델"` label;
 *   when unset, shows `"임계 없음"` verbatim and never fabricates a number.
 * - Zero hardcoded planet gravity or liquid density literals.
 * - Never mutates `Project` (D1) and emits zero `Publish` commands during drag/hover (I4); releasing
 *   on a valid ghost commits one atomic `CommandBatch` (`[add_part_def?, add_instance, add_joint]`
 *   or `[move_instance..., add_joint]`) whose placed pose is identical to the ghost pose.
 */

import type {
  Badge,
  BreakThreshold,
  Instance,
  JointKind,
  Origin,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  Reason,
  SnapRef,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, type ValueBadgeKind } from "@kinetra/ui";
import {
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../gizmo/commands.ts";
import {
  BREAK_THRESHOLD_DISCLAIMER,
  BREAK_THRESHOLD_MODEL_LABEL,
  formatJointNumber,
} from "../inspector/joint-contract.ts";
import {
  buildInstanceWorldBodies,
  buildPartWorldBodies,
  buildSnapMoveAndJoinCommand,
  buildSnapPlacePartCommand,
  DEFAULT_SNAP_MATCH_CONFIG,
  doBodySetsOverlap,
  evaluateInstanceWorldSnapFrames,
  evaluateSnapPreview,
  jointKindLabelKo,
  lowestWorldZ,
  type MovingPartInput,
  type SnapCandidate,
  type SnapCommitResult,
  type SnapFacing,
  type SnapJointOptions,
  type SnapMatchConfig,
  type SnapPreviewState,
  type SnapRejection,
  type SnapRejectionCode,
  type SnapSearchOptions,
} from "../snap/index.ts";
import {
  add3,
  clamp,
  distance3,
  normalizeQuat,
  scale3,
  type Vec3,
} from "../viewport/index.ts";

// ---------------------------------------------------------------------------
// 1. Canonical SC-15 S8 constants & V5 default provenance
// ---------------------------------------------------------------------------

/** SC-15 S8 Korean card title prefix when a valid placement snap ghost is active. */
export const PLACEMENT_GHOST_VALID_PREFIX_KO = "붙을 위치" as const;

/** SC-15 S8 Korean card title when placement or snapping is rejected. */
export const PLACEMENT_GHOST_REJECTED_LABEL_KO = "붙지 않음" as const;

/** SC-15 S8 non-color rejection glyph (prohibition sign ⊘). */
export const PLACEMENT_GHOST_REJECTED_GLYPH = "⊘" as const;

/** SC-15 S8 non-color valid placement glyph (neutral target reticle, never a green checkmark). */
export const PLACEMENT_GHOST_VALID_GLYPH = "⌖" as const;

/** SC-15 S8 verbatim fallback text when `break_threshold` is empty/null (never fabricates a value). */
export const PLACEMENT_BREAK_THRESHOLD_NONE_KO = "임계 없음" as const;

/** SC-15 S8 simplified-model disclosure paired with every non-empty `break_threshold`. */
export const PLACEMENT_BREAK_THRESHOLD_MODEL_NOTE_KO =
  `${BREAK_THRESHOLD_MODEL_LABEL}: 결합부 임계값` as const;

/** SC-15 S8 next-action hint shown on valid ghost cards. */
export const PLACEMENT_GHOST_VALID_HINT_KO = "놓으면 붙습니다 · Esc 끌기 취소" as const;

/** SC-15 S8 next-action hint shown on rejected cards. */
export const PLACEMENT_GHOST_REJECTED_HINT_KO =
  "다른 스냅 포인트로 옮기거나 Esc로 취소" as const;

/** Short Korean joint-kind labels matching SC-15 S8 card copy. */
export const PLACEMENT_JOINT_KIND_LABELS_KO: Readonly<Record<JointKind, string>> = Object.freeze({
  fixed: "고정 결합",
  hinge: "힌지 결합",
  slider: "슬라이더 결합",
});

/** Semantic token keys from `@kinetra/ui/tokens.css` (SC-15 4.3: neutral primary border on valid, danger border on rejected). */
export const PLACEMENT_GHOST_TOKENS = Object.freeze({
  validBorder: "--kin-color-accent-primary",
  rejectedBorder: "--kin-color-status-danger",
  idleBorder: "--kin-color-border-subtle",
} as const);

/**
 * Ergonomic UI defaults for desktop placement ghost rendering (V5 `default` provenance —
 * interaction visuals, not physical parameters).
 */
export interface PlacementGhostVisualConfig {
  /** Translucent ghost opacity `[0..1]` when aligned to a compatible snap (default `0.55`). */
  readonly validOpacity: number;
  /** Translucent ghost opacity `[0..1]` when showing a rejected drag position (default `0.35`). */
  readonly rejectedOpacity: number;
  /** Axis indicator length [m] at the target snap point (default `0.08` m). */
  readonly axisIndicatorLengthM: number;
  /** Optional symmetric workspace half-extent [m] along X/Y (`null` disables bounds check). */
  readonly workspaceHalfExtentM: number | null;
  /** Optional workspace ceiling height [m] along +Z (`null` disables ceiling check). */
  readonly workspaceMaxHeightM: number | null;
  /** Optional overrides forwarded verbatim to canonical `evaluateSnapPreview` (`B-04b` / `XR-02c`). */
  readonly snapConfig?: Partial<SnapMatchConfig>;
  /** Carry already-joined sub-assembly members when snapping an existing instance (default `true`). */
  readonly moveConnectedAssembly: boolean;
}

export const PLACEMENT_GHOST_DEFAULT_PROVENANCE: Readonly<{
  readonly badge: Badge;
  readonly source: Source;
}> = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra B-08 desktop placement ghost UI defaults (opacity, axis indicator length)",
  }),
});

export const DEFAULT_PLACEMENT_GHOST_CONFIG: PlacementGhostVisualConfig = Object.freeze({
  validOpacity: 0.55,
  rejectedOpacity: 0.35,
  axisIndicatorLengthM: 0.08,
  workspaceHalfExtentM: null,
  workspaceMaxHeightM: null,
  moveConnectedAssembly: true,
});

// ---------------------------------------------------------------------------
// 2. Rejection categories & C-02c validator reason translation
// ---------------------------------------------------------------------------

/**
 * Canonical desktop placement rejection categories covering the 3 core C-02c placement reasons
 * required by Issue #440 (`incompatible_snap`, `overlap`, `floating`) plus workspace boundary
 * and parent-target failures (`out_of_bounds`, `invalid_parent`).
 */
export const PLACEMENT_REJECTION_CATEGORIES = [
  "incompatible_snap",
  "overlap",
  "floating",
  "out_of_bounds",
  "invalid_parent",
] as const;

export type PlacementRejectionCategory = (typeof PLACEMENT_REJECTION_CATEGORIES)[number];

/** Canonical C-02c `ReasonCode` subset relevant to placement & snap feedback. */
export type ValidatorPlacementCode =
  | "invalid_snap"
  | "overlap"
  | "floating"
  | "unknown_id"
  | "missing_definition"
  | "invalid_command"
  | "invalid_project"
  | "forbidden";

export const PLACEMENT_REJECTION_CATEGORY_LABELS_KO: Readonly<
  Record<PlacementRejectionCategory, string>
> = Object.freeze({
  incompatible_snap: "호환되지 않는 스냅",
  overlap: "겹침",
  floating: "뜬 부품",
  out_of_bounds: "작업 범위 초과",
  invalid_parent: "유효하지 않은 부모 부품",
});

/**
 * Structured, non-color-only Korean rejection reason surfaced in the SC-15 S8 placement card
 * and returned on refused commit attempts.
 */
export interface PlacementRejectionReason {
  /** High-level category grouping for tests, filtering, and accessibility announcements. */
  readonly category: PlacementRejectionCategory;
  /** Short Korean category label (e.g. `"호환되지 않는 스냅"`, `"겹침"`, `"뜬 부품"`). */
  readonly categoryLabelKo: string;
  /** Underlying C-02c validator code (`invalid_snap` | `overlap` | `floating` | ...). */
  readonly validatorCode: ValidatorPlacementCode;
  /** Optional fine-grained client snap matcher code (`B-04b`). */
  readonly snapCode: SnapRejectionCode | null;
  /** Non-color prohibition glyph (`⊘`) per SC-15 4.3. */
  readonly glyph: typeof PLACEMENT_GHOST_REJECTED_GLYPH;
  /** Explicit Korean status heading (`"붙지 않음"`). */
  readonly statusLabelKo: typeof PLACEMENT_GHOST_REJECTED_LABEL_KO;
  /** Explicit Korean sentence explaining WHY the snap/placement was refused. */
  readonly messageKo: string;
  /** Actionable Korean next-step hint (`"다른 스냅 포인트로 옮기거나 Esc로 취소"`). */
  readonly actionHintKo: string;
  /** Affected moving snap reference, if applicable. */
  readonly movingRef: SnapRef | null;
  /** Affected target snap reference, if applicable. */
  readonly targetRef: SnapRef | null;
  /** Conflicting instance ID (for overlap / occupied / invalid parent), if known. */
  readonly relatedInstanceId: string | null;
  /** Raw validator message preserved for diagnostics when translated from a C-02c `Reason`. */
  readonly rawValidatorMessage?: string;
}

// ---------------------------------------------------------------------------
// 3. Break-threshold disclosure view model (B-04a + V5 + SC-15 S8)
// ---------------------------------------------------------------------------

/**
 * Break-threshold display data rendered next to the ghost snap point (`B-08` DoD #3, SC-15 S8).
 *
 * - When `present === true`: displays `valueN`, unit `"N"`, V5 `badge` + Korean `badgeLabelKo`,
 *   `source`, `"단순화 모델"` label, and non-FEM honesty disclaimer.
 * - When `present === false`: displays `"임계 없음"` verbatim with `valueN: null` (never fabricates).
 */
export interface PlacementBreakThresholdDisplay {
  readonly present: boolean;
  readonly valueN: number | null;
  readonly formattedValue: string | null;
  readonly unit: "N" | null;
  readonly badge: ValueBadgeKind | null;
  readonly badgeLabelKo: string | null;
  readonly source: Source | null;
  /** Always `"단순화 모델"` when present; `null` when empty (`"임계 없음"`). */
  readonly modelLabelKo: typeof BREAK_THRESHOLD_MODEL_LABEL | null;
  /** Full SC-15 S8 simplified-model caption (`"단순화 모델: 결합부 임계값"`). */
  readonly modelNoteKo: typeof PLACEMENT_BREAK_THRESHOLD_MODEL_NOTE_KO | null;
  /** Honesty disclaimer (`"결합부 임계값입니다. 정밀 해석(FEM)이 아닙니다."`). */
  readonly disclaimerKo: typeof BREAK_THRESHOLD_DISCLAIMER | null;
  /** Single-line summary ready for SVG/2D readout (`"1200 N · 기본값 · 단순화 모델"` or `"임계 없음"`). */
  readonly summaryKo: string;
}

/**
 * Build the break-threshold display model from a `BreakThreshold` (or `null`/`undefined`).
 *
 * Strictly enforces Issue #440 DoD #3:
 * - Never invents a numeric threshold when the field is empty/null/invalid.
 * - Always carries value + unit (`N`) + V5 badge + `"단순화 모델"` when populated.
 */
export function buildPlacementBreakThresholdDisplay(
  breakThreshold: BreakThreshold | null | undefined,
): PlacementBreakThresholdDisplay {
  if (
    !breakThreshold ||
    !Number.isFinite(breakThreshold.value) ||
    breakThreshold.value <= 0
  ) {
    return {
      present: false,
      valueN: null,
      formattedValue: null,
      unit: null,
      badge: null,
      badgeLabelKo: null,
      source: null,
      modelLabelKo: null,
      modelNoteKo: null,
      disclaimerKo: null,
      summaryKo: PLACEMENT_BREAK_THRESHOLD_NONE_KO,
    };
  }

  const formattedValue = formatJointNumber(breakThreshold.value, 3);
  const badge: ValueBadgeKind = breakThreshold.badge;
  const badgeLabelKo = VALUE_BADGE_LABELS[badge];

  return {
    present: true,
    valueN: breakThreshold.value,
    formattedValue,
    unit: breakThreshold.unit,
    badge,
    badgeLabelKo,
    source: breakThreshold.source,
    modelLabelKo: BREAK_THRESHOLD_MODEL_LABEL,
    modelNoteKo: PLACEMENT_BREAK_THRESHOLD_MODEL_NOTE_KO,
    disclaimerKo: BREAK_THRESHOLD_DISCLAIMER,
    summaryKo: `${formattedValue} ${breakThreshold.unit} · ${badgeLabelKo} · ${BREAK_THRESHOLD_MODEL_LABEL}`,
  };
}

// ---------------------------------------------------------------------------
// 4. Ghost geometry, placement guidance card, and preview state types
// ---------------------------------------------------------------------------

export type PlacementGhostStatus = "idle" | "snapped" | "rejected";

/**
 * Translucent 3D ghost pose descriptor rendered in the workbench viewport.
 * When `status === "snapped"`, `position` and `orientation` are the exact closed-form aligned pose
 * that `commitPlacementGhost` will write into the `AddInstance`/`MoveInstance` command.
 */
export interface PlacementGhostPose {
  readonly visible: boolean;
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly opacity: number;
  /** Non-color visual distinction between valid snap ghost and rejected drag outline. */
  readonly renderStyle: "solid-translucent" | "dashed-rejected";
  /** Anchor snap point in world coordinates (target snap when snapped/targeted, else ghost origin). */
  readonly snapAnchorWorld: WorldPosition;
  /** Unit +Z axis of the target snap point in world coordinates, if resolved. */
  readonly snapAxisWorld: Vec3 | null;
  /** Axis indicator tip in world coordinates, if `snapAxisWorld` is resolved. */
  readonly snapAxisTipWorld: WorldPosition | null;
}

/**
 * SC-15 S8 placement guidance card view model (2D viewport-top card, `aria-live="polite"`).
 * Never relies on colour alone: always pairs glyph + Korean title + reason/metadata + action hint.
 */
export interface PlacementGuidanceCard {
  readonly visible: boolean;
  readonly tone: "valid" | "rejected";
  readonly borderToken:
    | typeof PLACEMENT_GHOST_TOKENS.validBorder
    | typeof PLACEMENT_GHOST_TOKENS.rejectedBorder;
  readonly glyph:
    | typeof PLACEMENT_GHOST_VALID_GLYPH
    | typeof PLACEMENT_GHOST_REJECTED_GLYPH;
  readonly titleKo: string;
  readonly ariaLive: "polite";
  readonly targetPartName: string | null;
  readonly targetSnapId: string | null;
  readonly movingSnapId: string | null;
  readonly jointKind: JointKind | null;
  readonly jointKindLabelKo: string | null;
  readonly facing: SnapFacing | null;
  readonly breakThreshold: PlacementBreakThresholdDisplay | null;
  readonly rejection: PlacementRejectionReason | null;
  /** Main body sentence (empty on valid card since key-value fields carry the info). */
  readonly messageKo: string;
  readonly actionHintKo: string;
}

/**
 * Complete local preview state produced while dragging or placing a part on the desktop workbench.
 * Pure local preview (D1/I4): never mutates `Project` and never emits `Publish` commands.
 */
export interface PlacementGhostState {
  readonly status: PlacementGhostStatus;
  readonly moving: MovingPartInput | null;
  readonly isNewInstance: boolean;
  /** Canonical desktop/XR `SnapPreviewState` produced by `apps/studio/src/snap/`. */
  readonly snapPreview: SnapPreviewState | null;
  readonly activeCandidate: SnapCandidate | null;
  readonly ghost: PlacementGhostPose | null;
  readonly breakThreshold: PlacementBreakThresholdDisplay | null;
  readonly rejection: PlacementRejectionReason | null;
  /** All detected rejection reasons ordered primary-first (for diagnostics/batch reporting). */
  readonly allRejections: readonly PlacementRejectionReason[];
  readonly card: PlacementGuidanceCard | null;
}

export interface PlacementGhostEvaluateOptions {
  readonly snapOptions?: SnapSearchOptions;
  readonly visualConfig?: Partial<PlacementGhostVisualConfig>;
  /**
   * Optional `BreakThreshold` configured for the pending joint (`B-04a` / `Joint.break_threshold`).
   * May be a single value or a per-`JointKind` lookup map; omitted/null renders `"임계 없음"`.
   */
  readonly breakThreshold?:
    | BreakThreshold
    | null
    | Readonly<Partial<Record<JointKind, BreakThreshold | null>>>;
  /**
   * Optional explicit parent instance ID requested by the caller (e.g. direct snap-to-parent drop).
   * Validated for existence, non-self, and missing part definition (`invalid_parent`).
   */
  readonly preferredParentInstanceId?: string | null;
  /**
   * When `true` (default), check whether dropping at an un-snapped airborne position would be
   * refused by C-02c as `floating` (not resting on ground `z = 0`, terrain prop, or existing part)
   * or `overlap` (interpenetrating another part or dipping below ground).
   */
  readonly checkFreePlacement?: boolean;
  /**
   * Optional C-02c server `Reason[]` returned after a rejected `Publish` attempt; when supplied,
   * overrides client prediction with the authoritative validator refusal sentence.
   */
  readonly validatorReasons?: readonly Reason[];
}

export interface PlacementGhostCommitOutcome {
  readonly committed: boolean;
  /** Exact world position committed in `AddInstance` / `MoveInstance`, equal to `ghost.position`. */
  readonly committedPosition: WorldPosition | null;
  /** Exact world orientation committed in `AddInstance` / `MoveInstance`, equal to `ghost.orientation`. */
  readonly committedOrientation: Quaternion | null;
  readonly result: SnapCommitResult | null;
  readonly rejection: PlacementRejectionReason | null;
}

// ---------------------------------------------------------------------------
// 5. Korean sentence translators (client `SnapRejection` & core C-02c `Reason`)
// ---------------------------------------------------------------------------

function resolvePartDisplayName(
  project: Project | null | undefined,
  instanceId: string | null | undefined,
): string {
  if (!instanceId) return "대상 부품";
  const inst = (project?.design?.instances ?? []).find((item) => item.id === instanceId);
  if (!inst) return instanceId;
  const part = (project?.design?.parts ?? []).find((p) => p.id === inst.part);
  return part?.name ?? inst.part ?? instanceId;
}

function resolveTargetSnapFrame(
  project: Project | null | undefined,
  instanceId: string,
  snapPointId: string,
) {
  const inst: Instance | undefined = (project?.design?.instances ?? []).find(
    (entry) => entry.id === instanceId,
  );
  if (!inst) return null;
  const part: PartDef | undefined = (project?.design?.parts ?? []).find(
    (entry) => entry.id === inst.part,
  );
  if (!part) return null;
  const frames = evaluateInstanceWorldSnapFrames(part, inst);
  return frames.find((frame) => frame.snap.id === snapPointId) ?? null;
}

function buildRejectionRecord(params: {
  readonly category: PlacementRejectionCategory;
  readonly validatorCode: ValidatorPlacementCode;
  readonly snapCode: SnapRejectionCode | null;
  readonly messageKo: string;
  readonly actionHintKo?: string;
  readonly movingRef?: SnapRef | null;
  readonly targetRef?: SnapRef | null;
  readonly relatedInstanceId?: string | null;
  readonly rawValidatorMessage?: string;
}): PlacementRejectionReason {
  return {
    category: params.category,
    categoryLabelKo: PLACEMENT_REJECTION_CATEGORY_LABELS_KO[params.category],
    validatorCode: params.validatorCode,
    snapCode: params.snapCode,
    glyph: PLACEMENT_GHOST_REJECTED_GLYPH,
    statusLabelKo: PLACEMENT_GHOST_REJECTED_LABEL_KO,
    messageKo: params.messageKo,
    actionHintKo: params.actionHintKo ?? PLACEMENT_GHOST_REJECTED_HINT_KO,
    movingRef: params.movingRef ?? null,
    targetRef: params.targetRef ?? null,
    relatedInstanceId: params.relatedInstanceId ?? null,
    ...(params.rawValidatorMessage !== undefined
      ? { rawValidatorMessage: params.rawValidatorMessage }
      : {}),
  };
}

/**
 * Translate a client-side `SnapRejection` (`apps/studio/src/snap/rules.ts`) into a canonical
 * `PlacementRejectionReason` aligned with C-02c validator codes and SC-15 S8 Korean phrasing.
 */
export function translateSnapRejectionToPlacementReason(
  rejection: SnapRejection,
  project?: Project | null,
): PlacementRejectionReason {
  switch (rejection.code) {
    case "kind_incompatible":
    case "joint_kind_incompatible":
    case "axis_misaligned":
    case "snap_occupied":
    case "closed_loop":
    case "distance_exceeded":
      return buildRejectionRecord({
        category: "incompatible_snap",
        validatorCode: "invalid_snap",
        snapCode: rejection.code,
        messageKo: rejection.messageKo,
        movingRef: rejection.movingRef,
        targetRef: rejection.targetRef,
        relatedInstanceId: rejection.targetRef.instance,
      });

    case "overlap": {
      const collidingName = rejection.collidingInstanceId
        ? resolvePartDisplayName(project, rejection.collidingInstanceId)
        : null;
      const messageKo = collidingName
        ? `${collidingName}(${rejection.collidingInstanceId})과(와) 겹칩니다. ${rejection.messageKo}`
        : rejection.messageKo;
      return buildRejectionRecord({
        category: "overlap",
        validatorCode: "overlap",
        snapCode: rejection.code,
        messageKo,
        movingRef: rejection.movingRef,
        targetRef: rejection.targetRef,
        relatedInstanceId: rejection.collidingInstanceId ?? null,
      });
    }

    case "below_ground":
      return buildRejectionRecord({
        category: "overlap",
        validatorCode: "overlap",
        snapCode: rejection.code,
        messageKo: rejection.messageKo,
        movingRef: rejection.movingRef,
        targetRef: rejection.targetRef,
        relatedInstanceId: null,
      });

    case "self_snap":
      return buildRejectionRecord({
        category: "invalid_parent",
        validatorCode: "invalid_snap",
        snapCode: rejection.code,
        messageKo: rejection.messageKo,
        movingRef: rejection.movingRef,
        targetRef: rejection.targetRef,
        relatedInstanceId: rejection.targetRef.instance,
      });

    case "missing_snap_point":
      return buildRejectionRecord({
        category: "invalid_parent",
        validatorCode: "unknown_id",
        snapCode: rejection.code,
        messageKo: rejection.messageKo,
        movingRef: rejection.movingRef,
        targetRef: rejection.targetRef,
        relatedInstanceId: rejection.targetRef.instance,
      });
  }
}

/**
 * Translate a core C-02c validator `Reason` (`kinetra_core/validator.py`, `schemas/Reason.schema.json`)
 * into an explicit Korean `PlacementRejectionReason` for SC-15 S8 display.
 *
 * Covers the 3 mandatory placement rejection codes (`invalid_snap`, `overlap`, `floating`)
 * plus structural/parent failures (`unknown_id`, `missing_definition`, `invalid_command`,
 * `invalid_project`, `forbidden`).
 */
export function translateValidatorReasonToKorean(
  reason: Reason,
  project?: Project | null,
): PlacementRejectionReason {
  const refs = reason.ids ?? [];
  const instanceRefs = refs.filter((r) => r.kind === "instance").map((r) => r.id);
  const snapRefs = refs.filter((r) => r.kind === "snap_point").map((r) => r.id);
  const propRefs = refs.filter((r) => r.kind === "prop").map((r) => r.id);

  const parseSnapRef = (raw: string | undefined): SnapRef | null => {
    if (!raw) return null;
    const slash = raw.indexOf("/");
    if (slash <= 0 || slash >= raw.length - 1) return null;
    return { instance: raw.slice(0, slash), snap_point: raw.slice(slash + 1) };
  };

  const firstSnap = parseSnapRef(snapRefs[0]);
  const secondSnap = parseSnapRef(snapRefs[1]);

  if (reason.code === "invalid_snap") {
    const isGap = /apart|must meet/i.test(reason.message);
    const pairLabel =
      firstSnap && secondSnap
        ? `'${resolvePartDisplayName(project, firstSnap.instance)}(${firstSnap.snap_point})' ↔ '${resolvePartDisplayName(project, secondSnap.instance)}(${secondSnap.snap_point})'`
        : null;
    const messageKo = isGap
      ? pairLabel
        ? `호환되지 않는 스냅: ${pairLabel} 스냅 포인트 위치가 일치하지 않아 결합할 수 없습니다.`
        : "호환되지 않는 스냅: 두 스냅 포인트가 같은 위치에서 만나지 않아 결합할 수 없습니다."
      : pairLabel
        ? `호환되지 않는 스냅: ${pairLabel} 스냅 종류가 서로 허용되지 않습니다.`
        : "호환되지 않는 스냅: 선택한 스냅 포인트 종류가 서로 호환되지 않습니다.";

    return buildRejectionRecord({
      category: "incompatible_snap",
      validatorCode: "invalid_snap",
      snapCode: isGap ? "distance_exceeded" : "kind_incompatible",
      messageKo,
      movingRef: secondSnap,
      targetRef: firstSnap,
      relatedInstanceId: firstSnap?.instance ?? instanceRefs[0] ?? null,
      rawValidatorMessage: reason.message,
    });
  }

  if (reason.code === "overlap") {
    const isGround = /below the ground/i.test(reason.message);
    const isProp = propRefs.length > 0 || /terrain prop/i.test(reason.message);

    let messageKo: string;
    if (isGround) {
      const targetName = instanceRefs[0]
        ? `${resolvePartDisplayName(project, instanceRefs[0])}(${instanceRefs[0]})`
        : "부품";
      messageKo = `겹침: ${targetName}이(가) 지면(z = 0 m) 아래로 파고들어 배치할 수 없습니다.`;
    } else if (isProp) {
      const propId = propRefs[0] ?? "지형 구조물";
      const targetName = instanceRefs[0]
        ? `${resolvePartDisplayName(project, instanceRefs[0])}(${instanceRefs[0]})`
        : "부품";
      messageKo = `겹침: ${targetName}이(가) 지형 구조물 '${propId}'과(와) 겹쳐 배치할 수 없습니다.`;
    } else if (instanceRefs.length >= 2) {
      const nameA = `${resolvePartDisplayName(project, instanceRefs[0])}(${instanceRefs[0]})`;
      const nameB = `${resolvePartDisplayName(project, instanceRefs[1])}(${instanceRefs[1]})`;
      messageKo = `겹침: ${nameA}과(와) ${nameB}의 형상이 서로 겹칩니다.`;
    } else if (instanceRefs.length === 1) {
      const name = `${resolvePartDisplayName(project, instanceRefs[0])}(${instanceRefs[0]})`;
      messageKo = `겹침: ${name}이(가) 다른 부품과 겹칩니다.`;
    } else {
      messageKo = "겹침: 다른 부품 또는 지면과 형상이 겹쳐 배치할 수 없습니다.";
    }

    return buildRejectionRecord({
      category: "overlap",
      validatorCode: "overlap",
      snapCode: isGround ? "below_ground" : "overlap",
      messageKo,
      relatedInstanceId: instanceRefs[1] ?? instanceRefs[0] ?? null,
      rawValidatorMessage: reason.message,
    });
  }

  if (reason.code === "floating") {
    const names = instanceRefs.map((id) => `${resolvePartDisplayName(project, id)}(${id})`);
    const messageKo =
      names.length > 0
        ? `뜬 부품: ${names.join(", ")}은(는) 지면이나 지형 구조물에 닿아 있지 않고 어느 부품에도 결합되지 않았습니다.`
        : "뜬 부품: 이 위치에서는 지면에 닿지 않고 어느 부품에도 결합되지 않습니다.";

    return buildRejectionRecord({
      category: "floating",
      validatorCode: "floating",
      snapCode: null,
      messageKo,
      relatedInstanceId: instanceRefs[0] ?? null,
      rawValidatorMessage: reason.message,
    });
  }

  if (reason.code === "missing_definition") {
    const missingId = refs[0]?.id ?? "알 수 없는 정의";
    return buildRejectionRecord({
      category: "invalid_parent",
      validatorCode: "missing_definition",
      snapCode: "missing_snap_point",
      messageKo: `유효하지 않은 부모 부품: 부품 또는 재질 정의 '${missingId}'이(가) 없어 결합할 수 없습니다.`,
      relatedInstanceId: instanceRefs[0] ?? null,
      rawValidatorMessage: reason.message,
    });
  }

  if (reason.code === "unknown_id") {
    const unknownId = refs[0]?.id ?? "대상";
    return buildRejectionRecord({
      category: "invalid_parent",
      validatorCode: "unknown_id",
      snapCode: "missing_snap_point",
      messageKo: `유효하지 않은 부모 부품: 참조 대상 '${unknownId}'을(를) 프로젝트에서 찾을 수 없습니다.`,
      relatedInstanceId: instanceRefs[0] ?? null,
      rawValidatorMessage: reason.message,
    });
  }

  const validatorCode: ValidatorPlacementCode =
    reason.code === "forbidden" ||
    reason.code === "invalid_command" ||
    reason.code === "invalid_project"
      ? reason.code
      : "invalid_command";

  return buildRejectionRecord({
    category: "invalid_parent",
    validatorCode,
    snapCode: null,
    messageKo: `배치를 적용할 수 없습니다: ${reason.message}`,
    relatedInstanceId: instanceRefs[0] ?? null,
    rawValidatorMessage: reason.message,
  });
}

// ---------------------------------------------------------------------------
// 6. Free-placement & boundary pre-checks (overlap, floating, out_of_bounds, invalid_parent)
// ---------------------------------------------------------------------------

function checkWorkspaceBounds(
  position: WorldPosition,
  config: PlacementGhostVisualConfig,
): PlacementRejectionReason | null {
  if (
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.z)
  ) {
    return buildRejectionRecord({
      category: "out_of_bounds",
      validatorCode: "invalid_command",
      snapCode: null,
      messageKo: "작업 범위 초과: 부품 위치 좌표가 유한한 수가 아닙니다.",
    });
  }

  if (
    config.workspaceHalfExtentM !== null &&
    (Math.abs(position.x) > config.workspaceHalfExtentM ||
      Math.abs(position.y) > config.workspaceHalfExtentM)
  ) {
    return buildRejectionRecord({
      category: "out_of_bounds",
      validatorCode: "invalid_command",
      snapCode: null,
      messageKo: `작업 범위 초과: 수평 위치(x=${formatJointNumber(position.x, 3)} m, y=${formatJointNumber(position.y, 3)} m)가 작업대 허용 범위(±${formatJointNumber(config.workspaceHalfExtentM, 2)} m)를 벗어났습니다.`,
    });
  }

  if (config.workspaceMaxHeightM !== null && position.z > config.workspaceMaxHeightM) {
    return buildRejectionRecord({
      category: "out_of_bounds",
      validatorCode: "invalid_command",
      snapCode: null,
      messageKo: `작업 범위 초과: 높이(z=${formatJointNumber(position.z, 3)} m)가 작업대 최대 높이(${formatJointNumber(config.workspaceMaxHeightM, 2)} m)를 초과했습니다.`,
    });
  }

  return null;
}

function checkPreferredParent(
  moving: MovingPartInput,
  preferredParentInstanceId: string | null | undefined,
  project: Project | null | undefined,
): PlacementRejectionReason | null {
  if (!preferredParentInstanceId) return null;

  if (preferredParentInstanceId === moving.instanceId) {
    return buildRejectionRecord({
      category: "invalid_parent",
      validatorCode: "invalid_snap",
      snapCode: "self_snap",
      messageKo: `유효하지 않은 부모 부품: 부품 '${moving.instanceId}' 자신을 부모로 결합할 수 없습니다.`,
      relatedInstanceId: preferredParentInstanceId,
    });
  }

  const parentInst = (project?.design?.instances ?? []).find(
    (inst) => inst.id === preferredParentInstanceId,
  );
  if (!parentInst) {
    return buildRejectionRecord({
      category: "invalid_parent",
      validatorCode: "unknown_id",
      snapCode: "missing_snap_point",
      messageKo: `유효하지 않은 부모 부품: 부모 인스턴스 '${preferredParentInstanceId}'이(가) 프로젝트에 존재하지 않습니다.`,
      relatedInstanceId: preferredParentInstanceId,
    });
  }

  const parentPart = (project?.design?.parts ?? []).find((p) => p.id === parentInst.part);
  if (!parentPart) {
    return buildRejectionRecord({
      category: "invalid_parent",
      validatorCode: "missing_definition",
      snapCode: "missing_snap_point",
      messageKo: `유효하지 않은 부모 부품: 부모 인스턴스 '${preferredParentInstanceId}'의 부품 정의 '${parentInst.part}'이(가) 없습니다.`,
      relatedInstanceId: preferredParentInstanceId,
    });
  }

  if (!parentPart.snap_points || parentPart.snap_points.length === 0) {
    return buildRejectionRecord({
      category: "invalid_parent",
      validatorCode: "invalid_snap",
      snapCode: "missing_snap_point",
      messageKo: `유효하지 않은 부모 부품: '${parentPart.name}'(${preferredParentInstanceId})에는 결합 가능한 스냅 포인트가 없습니다.`,
      relatedInstanceId: preferredParentInstanceId,
    });
  }

  return null;
}

/**
 * Evaluate free-space placement against C-02c rules (`overlap` with ground or existing instances,
 * and `floating` when the part neither rests on `z = groundZM` nor touches another grounded part).
 */
function checkFreePlacementGeometry(params: {
  readonly moving: MovingPartInput;
  readonly project: Project | null | undefined;
  readonly snapConfig: SnapMatchConfig;
  readonly excludedInstanceIds?: readonly string[];
}): PlacementRejectionReason | null {
  const movingBodies = buildPartWorldBodies({
    partDef: params.moving.partDef,
    position: params.moving.position,
    orientation: params.moving.orientation,
    instanceParameters: params.moving.parameters,
  });

  if (movingBodies.length === 0) {
    return null;
  }

  const tol = params.snapConfig.placementToleranceM;
  const groundZ = params.snapConfig.groundZM;
  const minZ = lowestWorldZ(movingBodies);

  if (minZ !== null && minZ < groundZ - tol) {
    const depthM = groundZ - minZ;
    return buildRejectionRecord({
      category: "overlap",
      validatorCode: "overlap",
      snapCode: "below_ground",
      messageKo: `겹침: '${params.moving.partDef.name}'이(가) 지면(z = ${groundZ} m) 아래로 ${formatJointNumber(depthM, 4)} m 파고들어 배치할 수 없습니다.`,
    });
  }

  const partsById = new Map<string, PartDef>(
    (params.project?.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const excluded = new Set<string>(params.excludedInstanceIds ?? []);
  excluded.add(params.moving.instanceId);

  let touchesOtherBody = false;
  for (const other of params.project?.design?.instances ?? []) {
    if (excluded.has(other.id)) continue;
    const otherPart = partsById.get(other.part);
    if (!otherPart) continue;
    const otherBodies = buildInstanceWorldBodies(otherPart, other);
    if (otherBodies.length === 0) continue;

    if (doBodySetsOverlap(movingBodies, otherBodies, tol)) {
      return buildRejectionRecord({
        category: "overlap",
        validatorCode: "overlap",
        snapCode: "overlap",
        messageKo: `겹침: '${params.moving.partDef.name}' 형상이 '${otherPart.name}'(${other.id})과(와) 겹쳐 배치할 수 없습니다.`,
        relatedInstanceId: other.id,
      });
    }

    // Touching check matches `kinetra_core/validator.py` (`not cx.separated(a, b, -tol)`).
    if (doBodySetsOverlap(movingBodies, otherBodies, -tol)) {
      touchesOtherBody = true;
    }
  }

  const restsOnGround = minZ !== null && minZ <= groundZ + tol;
  if (!restsOnGround && !touchesOtherBody) {
    const clearanceM = minZ !== null ? minZ - groundZ : 0;
    return buildRejectionRecord({
      category: "floating",
      validatorCode: "floating",
      snapCode: null,
      messageKo: `뜬 부품: 이 위치(지면 위 ${formatJointNumber(clearanceM, 3)} m)에서는 지면에 닿지 않고 어느 부품에도 결합되지 않습니다.`,
    });
  }

  return null;
}

// ---------------------------------------------------------------------------
// 7. Main evaluator & atomic commit (ghost pose === committed pose)
// ---------------------------------------------------------------------------

function resolveBreakThresholdInput(
  input: PlacementGhostEvaluateOptions["breakThreshold"],
  jointKind: JointKind,
): BreakThreshold | null {
  if (!input) return null;
  if ("value" in input && "unit" in input && "badge" in input) {
    return input as BreakThreshold;
  }
  const map = input as Readonly<Partial<Record<JointKind, BreakThreshold | null>>>;
  return map[jointKind] ?? null;
}

export function createInitialPlacementGhostState(): PlacementGhostState {
  return {
    status: "idle",
    moving: null,
    isNewInstance: false,
    snapPreview: null,
    activeCandidate: null,
    ghost: null,
    breakThreshold: null,
    rejection: null,
    allRejections: [],
    card: null,
  };
}

/**
 * Evaluate the desktop placement ghost preview, break-threshold display, and explicit Korean
 * rejection card for a part being dragged or placed (`B-08`, Issue #440).
 *
 * Uses the exact same `evaluateSnapPreview` matcher and closed-form pose math as `B-04b` and
 * `XR-02c` so desktop and XR share one authoritative snap contract.
 */
export function evaluatePlacementGhost(params: {
  readonly moving: MovingPartInput;
  readonly isNewInstance: boolean;
  readonly project: Project | null | undefined;
  readonly options?: PlacementGhostEvaluateOptions;
}): PlacementGhostState {
  const visualConfig: PlacementGhostVisualConfig = {
    ...DEFAULT_PLACEMENT_GHOST_CONFIG,
    ...params.options?.visualConfig,
  };
  const snapConfig: SnapMatchConfig = {
    ...DEFAULT_SNAP_MATCH_CONFIG,
    ...visualConfig.snapConfig,
    ...params.options?.snapOptions?.config,
  };
  const axisLenM = Math.max(1e-3, visualConfig.axisIndicatorLengthM);

  // 0. If the caller is surfacing authoritative C-02c server rejection reasons, translate them directly.
  const serverReasons = params.options?.validatorReasons;
  if (serverReasons && serverReasons.length > 0) {
    const translated = serverReasons.map((r) =>
      translateValidatorReasonToKorean(r, params.project),
    );
    const primary = translated[0]!;
    return buildRejectedPlacementState({
      moving: params.moving,
      isNewInstance: params.isNewInstance,
      snapPreview: null,
      project: params.project,
      visualConfig,
      axisLenM,
      primary,
      allRejections: translated,
    });
  }

  // 1. Validate workspace bounds before snapping.
  const boundsRejection = checkWorkspaceBounds(params.moving.position, visualConfig);
  if (boundsRejection) {
    return buildRejectedPlacementState({
      moving: params.moving,
      isNewInstance: params.isNewInstance,
      snapPreview: null,
      project: params.project,
      visualConfig,
      axisLenM,
      primary: boundsRejection,
      allRejections: [boundsRejection],
    });
  }

  // 2. Validate explicit parent target if provided.
  const parentRejection = checkPreferredParent(
    params.moving,
    params.options?.preferredParentInstanceId,
    params.project,
  );
  if (parentRejection) {
    return buildRejectedPlacementState({
      moving: params.moving,
      isNewInstance: params.isNewInstance,
      snapPreview: null,
      project: params.project,
      visualConfig,
      axisLenM,
      primary: parentRejection,
      allRejections: [parentRejection],
    });
  }

  // 3. Delegate snap matching & closed-form alignment to canonical B-04b / XR-02c matcher.
  const snapPreview = evaluateSnapPreview({
    moving: params.moving,
    isNewInstance: params.isNewInstance,
    project: params.project,
    options: {
      ...params.options?.snapOptions,
      config: snapConfig,
    },
  });

  if (snapPreview.status === "snapped" && snapPreview.activeCandidate) {
    const candidate = snapPreview.activeCandidate;

    // Also verify the snapped ghost pose itself stays within workspace bounds if configured.
    const snappedBoundsRejection = checkWorkspaceBounds(
      candidate.alignedPose.position,
      visualConfig,
    );
    if (snappedBoundsRejection) {
      return buildRejectedPlacementState({
        moving: params.moving,
        isNewInstance: params.isNewInstance,
        snapPreview,
        project: params.project,
        visualConfig,
        axisLenM,
        primary: snappedBoundsRejection,
        allRejections: [snappedBoundsRejection],
      });
    }

    const targetPartName = resolvePartDisplayName(
      params.project,
      candidate.targetSnap.instanceId,
    );
    const targetSnapId = candidate.targetSnap.snap.id;
    const movingSnapId = candidate.movingSnap.snap.id;
    const breakThreshold = buildPlacementBreakThresholdDisplay(
      resolveBreakThresholdInput(params.options?.breakThreshold, candidate.jointKind),
    );

    const anchorWorld = candidate.targetSnap.worldPosition;
    const axisWorld = candidate.targetSnap.axisZ;
    const axisTipWorld = add3(anchorWorld, scale3(axisWorld, axisLenM));

    const ghost: PlacementGhostPose = {
      visible: true,
      instanceId: params.moving.instanceId,
      partId: params.moving.partDef.id,
      partName: params.moving.partDef.name,
      position: candidate.alignedPose.position,
      orientation: normalizeQuat(candidate.alignedPose.orientation),
      opacity: clamp(visualConfig.validOpacity, 0, 1),
      renderStyle: "solid-translucent",
      snapAnchorWorld: anchorWorld,
      snapAxisWorld: axisWorld,
      snapAxisTipWorld: axisTipWorld,
    };

    const jointKindLabel = PLACEMENT_JOINT_KIND_LABELS_KO[candidate.jointKind];
    const card: PlacementGuidanceCard = {
      visible: true,
      tone: "valid",
      borderToken: PLACEMENT_GHOST_TOKENS.validBorder,
      glyph: PLACEMENT_GHOST_VALID_GLYPH,
      titleKo: `${PLACEMENT_GHOST_VALID_PREFIX_KO}: ${targetPartName} · ${targetSnapId}`,
      ariaLive: "polite",
      targetPartName,
      targetSnapId,
      movingSnapId,
      jointKind: candidate.jointKind,
      jointKindLabelKo: jointKindLabel,
      facing: candidate.facing,
      breakThreshold,
      rejection: null,
      messageKo: `${targetPartName}(${targetSnapId}) ↔ ${params.moving.partDef.name}(${movingSnapId}) · ${jointKindLabelKo(candidate.jointKind)}`,
      actionHintKo: PLACEMENT_GHOST_VALID_HINT_KO,
    };

    return {
      status: "snapped",
      moving: params.moving,
      isNewInstance: params.isNewInstance,
      snapPreview,
      activeCandidate: candidate,
      ghost,
      breakThreshold,
      rejection: null,
      allRejections: [],
      card,
    };
  }

  if (snapPreview.status === "rejected" && snapPreview.rejection) {
    const allRejections = (snapPreview.searchResult?.rejections ?? [snapPreview.rejection]).map(
      (r) => translateSnapRejectionToPlacementReason(r, params.project),
    );
    const primary = allRejections[0]!;
    return buildRejectedPlacementState({
      moving: params.moving,
      isNewInstance: params.isNewInstance,
      snapPreview,
      project: params.project,
      visualConfig,
      axisLenM,
      primary,
      allRejections,
    });
  }

  // 4. No snap point within feedbackRadiusM: check C-02c free-placement geometry (overlap / floating).
  if (params.options?.checkFreePlacement ?? true) {
    const freeRejection = checkFreePlacementGeometry({
      moving: params.moving,
      project: params.project,
      snapConfig,
      excludedInstanceIds: params.options?.snapOptions?.excludedInstanceIds,
    });
    if (freeRejection) {
      return buildRejectedPlacementState({
        moving: params.moving,
        isNewInstance: params.isNewInstance,
        snapPreview,
        project: params.project,
        visualConfig,
        axisLenM,
        primary: freeRejection,
        allRejections: [freeRejection],
      });
    }
  }

  // 5. Idle free placement on valid ground/support without snapping.
  return {
    status: "idle",
    moving: params.moving,
    isNewInstance: params.isNewInstance,
    snapPreview,
    activeCandidate: null,
    ghost: null,
    breakThreshold: null,
    rejection: null,
    allRejections: [],
    card: null,
  };
}

function buildRejectedPlacementState(params: {
  readonly moving: MovingPartInput;
  readonly isNewInstance: boolean;
  readonly snapPreview: SnapPreviewState | null;
  readonly project: Project | null | undefined;
  readonly visualConfig: PlacementGhostVisualConfig;
  readonly axisLenM: number;
  readonly primary: PlacementRejectionReason;
  readonly allRejections: readonly PlacementRejectionReason[];
}): PlacementGhostState {
  const targetRef = params.primary.targetRef;
  const targetFrame = targetRef
    ? resolveTargetSnapFrame(params.project, targetRef.instance, targetRef.snap_point)
    : null;

  const snapAnchorWorld = targetFrame ? targetFrame.worldPosition : params.moving.position;
  const snapAxisWorld = targetFrame ? targetFrame.axisZ : null;
  const snapAxisTipWorld = snapAxisWorld
    ? add3(snapAnchorWorld, scale3(snapAxisWorld, params.axisLenM))
    : null;

  const ghost: PlacementGhostPose = {
    visible: true,
    instanceId: params.moving.instanceId,
    partId: params.moving.partDef.id,
    partName: params.moving.partDef.name,
    position: params.moving.position,
    orientation: normalizeQuat(params.moving.orientation),
    opacity: clamp(params.visualConfig.rejectedOpacity, 0, 1),
    renderStyle: "dashed-rejected",
    snapAnchorWorld,
    snapAxisWorld,
    snapAxisTipWorld,
  };

  const card: PlacementGuidanceCard = {
    visible: true,
    tone: "rejected",
    borderToken: PLACEMENT_GHOST_TOKENS.rejectedBorder,
    glyph: PLACEMENT_GHOST_REJECTED_GLYPH,
    titleKo: PLACEMENT_GHOST_REJECTED_LABEL_KO,
    ariaLive: "polite",
    targetPartName: targetRef ? resolvePartDisplayName(params.project, targetRef.instance) : null,
    targetSnapId: targetRef?.snap_point ?? null,
    movingSnapId: params.primary.movingRef?.snap_point ?? null,
    jointKind: null,
    jointKindLabelKo: null,
    facing: null,
    breakThreshold: null,
    rejection: params.primary,
    messageKo: params.primary.messageKo,
    actionHintKo: params.primary.actionHintKo,
  };

  return {
    status: "rejected",
    moving: params.moving,
    isNewInstance: params.isNewInstance,
    snapPreview: params.snapPreview,
    activeCandidate: null,
    ghost,
    breakThreshold: null,
    rejection: params.primary,
    allRejections: params.allRejections,
    card,
  };
}

/**
 * Commit a valid placement ghost into ONE atomic `Publish` (`CommandBatch`), guaranteeing that the
 * committed instance pose equals `state.ghost.position` and `state.ghost.orientation`.
 *
 * When `state.status !== "snapped"`, emits ZERO commands and preserves the Korean rejection reason.
 */
export function commitPlacementGhost(params: {
  readonly state: PlacementGhostState;
  readonly project: Project | null | undefined;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly origin?: Origin;
  readonly jointOptions?: SnapJointOptions;
  readonly poseProvenance?: PoseProvenanceOptions;
  readonly moveConnectedAssembly?: boolean;
}): {
  readonly state: PlacementGhostState;
  readonly outcome: PlacementGhostCommitOutcome;
} {
  const reset = createInitialPlacementGhostState();
  const candidate = params.state.activeCandidate;
  const moving = params.state.moving;

  if (params.state.status !== "snapped" || !candidate || !moving) {
    return {
      state: reset,
      outcome: {
        committed: false,
        committedPosition: null,
        committedOrientation: null,
        result: null,
        rejection: params.state.rejection,
      },
    };
  }

  // Forward the previewed break threshold into `AddJoint` unless explicitly overridden in `jointOptions`.
  const previewBreak = params.state.breakThreshold;
  const effectiveBreakThreshold: BreakThreshold | null | undefined =
    params.jointOptions?.breakThreshold !== undefined
      ? params.jointOptions.breakThreshold
      : previewBreak?.present &&
          previewBreak.valueN !== null &&
          previewBreak.badge !== null &&
          previewBreak.source !== null &&
          previewBreak.unit !== null
        ? {
            badge: previewBreak.badge,
            source: previewBreak.source,
            value: previewBreak.valueN,
            unit: previewBreak.unit,
          }
        : undefined;

  const jointOptions: SnapJointOptions | undefined =
    params.jointOptions || effectiveBreakThreshold !== undefined
      ? {
          ...params.jointOptions,
          breakThreshold: effectiveBreakThreshold,
        }
      : undefined;

  const result: SnapCommitResult = params.state.isNewInstance
    ? buildSnapPlacePartCommand({
        candidate,
        project: params.project,
        partDef: moving.partDef,
        commandId: params.commandId,
        baseRevision: params.baseRevision,
        material: moving.material,
        parameters: moving.parameters,
        origin: params.origin,
        jointOptions,
        poseProvenance: params.poseProvenance,
      })
    : buildSnapMoveAndJoinCommand({
        candidate,
        project: params.project,
        commandId: params.commandId,
        baseRevision: params.baseRevision,
        origin: params.origin,
        moveConnectedAssembly: params.moveConnectedAssembly,
        jointOptions,
        poseProvenance: params.poseProvenance,
      });

  return {
    state: reset,
    outcome: {
      committed: true,
      committedPosition: candidate.alignedPose.position,
      committedOrientation: candidate.alignedPose.orientation,
      result,
      rejection: null,
    },
  };
}

/**
 * Helper verifying that a ghost pose matches a committed instance pose within `toleranceM`
 * (and unit-quaternion alignment), used by B-08 parity tests and diagnostics.
 */
export function verifyGhostMatchesCommittedPose(
  ghost: Pick<PlacementGhostPose, "position" | "orientation">,
  committed: { readonly position: WorldPosition; readonly orientation: Quaternion },
  toleranceM = DEFAULT_SNAP_MATCH_CONFIG.placementToleranceM,
): {
  readonly matches: boolean;
  readonly positionDeltaM: number;
  readonly orientationDot: number;
} {
  const positionDeltaM = distance3(ghost.position, committed.position);
  const qA = normalizeQuat(ghost.orientation);
  const qB = normalizeQuat(committed.orientation);
  const orientationDot = Math.abs(qA.x * qB.x + qA.y * qB.y + qA.z * qB.z + qA.w * qB.w);
  const matches = positionDeltaM <= toleranceM && orientationDot >= 1 - 1e-9;
  return { matches, positionDeltaM, orientationDot };
}

// ---------------------------------------------------------------------------
// 8. Stateful desktop controller (mirrors SnapController & AssemblyController)
// ---------------------------------------------------------------------------

export interface PlacementGhostControllerOptions {
  readonly visualConfig?: Partial<PlacementGhostVisualConfig>;
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly onPublish?: (message: Publish) => void;
}

/**
 * Transport-agnostic desktop controller managing the drag-preview → release-commit lifecycle
 * for `B-08` placement ghosts and SC-15 S8 snap rejection cards.
 */
export class PlacementGhostController {
  private currentState: PlacementGhostState;
  private config: PlacementGhostVisualConfig;
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly onPublish?: (message: Publish) => void;

  constructor(options: PlacementGhostControllerOptions = {}) {
    this.currentState = createInitialPlacementGhostState();
    this.config = { ...DEFAULT_PLACEMENT_GHOST_CONFIG, ...options.visualConfig };
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("place-ghost");
    this.onPublish = options.onPublish;
  }

  get state(): PlacementGhostState {
    return this.currentState;
  }

  get visualConfig(): PlacementGhostVisualConfig {
    return this.config;
  }

  updateConfig(patch: Partial<PlacementGhostVisualConfig>): PlacementGhostVisualConfig {
    this.config = { ...this.config, ...patch };
    return this.config;
  }

  updateDrag(params: {
    readonly instanceId: string;
    readonly partDef: PartDef;
    readonly position: WorldPosition;
    readonly orientation: Quaternion;
    readonly isNewInstance: boolean;
    readonly project: Project | null | undefined;
    readonly parameters?: readonly ParamValue[];
    readonly material?: string | null;
    readonly options?: PlacementGhostEvaluateOptions;
  }): PlacementGhostState {
    const mergedOptions: PlacementGhostEvaluateOptions = {
      ...params.options,
      visualConfig: { ...this.config, ...params.options?.visualConfig },
    };

    this.currentState = evaluatePlacementGhost({
      moving: {
        instanceId: params.instanceId,
        partDef: params.partDef,
        position: params.position,
        orientation: params.orientation,
        parameters: params.parameters,
        material: params.material,
      },
      isNewInstance: params.isNewInstance,
      project: params.project,
      options: mergedOptions,
    });
    return this.currentState;
  }

  /**
   * Surface an authoritative server `Rejected` message (`Reason[]` from C-02c) inside the active
   * placement card without mutating `Project`.
   */
  applyValidatorRejection(params: {
    readonly reasons: readonly Reason[];
    readonly project: Project | null | undefined;
  }): PlacementGhostState {
    if (!this.currentState.moving || params.reasons.length === 0) {
      return this.currentState;
    }
    this.currentState = evaluatePlacementGhost({
      moving: this.currentState.moving,
      isNewInstance: this.currentState.isNewInstance,
      project: params.project,
      options: {
        visualConfig: this.config,
        validatorReasons: params.reasons,
      },
    });
    return this.currentState;
  }

  /**
   * Release the dragged part: commits ONE atomic `Publish` when `status === "snapped"`, or refuses
   * with zero commands emitted when `status === "rejected"` / `"idle"`.
   */
  release(params: {
    readonly project: Project | null | undefined;
    readonly baseRevision: number;
    readonly jointOptions?: SnapJointOptions;
    readonly poseProvenance?: PoseProvenanceOptions;
    readonly moveConnectedAssembly?: boolean;
  }): PlacementGhostCommitOutcome {
    const { state, outcome } = commitPlacementGhost({
      state: this.currentState,
      project: params.project,
      commandId: this.idGen.next("place"),
      baseRevision: params.baseRevision,
      origin: this.origin,
      jointOptions: params.jointOptions,
      poseProvenance: params.poseProvenance,
      moveConnectedAssembly:
        params.moveConnectedAssembly ?? this.config.moveConnectedAssembly,
    });
    this.currentState = state;
    if (outcome.committed && outcome.result) {
      this.onPublish?.(outcome.result.publish);
    }
    return outcome;
  }

  /** Dismiss the active card / cancel drag (SC-15 S8 `Esc` or close button). */
  cancel(): PlacementGhostState {
    this.currentState = createInitialPlacementGhostState();
    return this.currentState;
  }
}
