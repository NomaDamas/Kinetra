import type { Badge, Frame, PlatformTag, Source } from "@kinetra/schemas";
import { computeTrajectoryHash } from "../camera/presets.ts";
import {
  auditTrajectoryIntegrity,
  FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  FRAME_CAPTURE_V4_NOTICE,
} from "../camera/frame-capture.ts";
import { CONDITION_KIND_LABELS, type ConditionKind } from "../goals/contract.ts";
import { hashJson, type Sha256Digest } from "../skins/hash.ts";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  FORBIDDEN_NON_INFEASIBLE_PHRASES,
  FORBIDDEN_PREVIEW_VERDICT_TERMS,
} from "../verdict/card.ts";
import {
  clampCaptionLineText,
  HALO_CAPTION_BADGE_LABELS,
  HALO_CAPTION_FORBIDDEN_PHRASES,
} from "./captions.ts";
import {
  BUILTIN_PRESET_IDS,
  DEFAULT_SEGMENT_CAMERA_PRESETS,
  DEFAULT_SEGMENT_DURATIONS_S,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  HaloEditor,
  SEGMENT_DURATION_BOUNDS_S,
  type HaloAttemptIntegrity,
  type HaloEditorState,
  type HaloRecordedAttempt,
  type HaloSegmentId,
  type HaloTrajectoryAudit,
  type HaloVerdictContext,
} from "./editor/contract.ts";

/**
 * H-05 Optional Intent Interview (`apps/studio/src/halo/intent-interview.ts`, Issue #201).
 *
 * Provides an optional, skippable 2–3 question interview flow that helps a creator organize
 * what to showcase and which success conditions to highlight in a Halo video, producing a
 * structured composition draft for the fixed 4-segment Halo editor (`question` → `attempt` →
 * `verdict_reveal` → `end_card`).
 *
 * Core invariants:
 * - **Optional & Skippable**: Can be skipped before starting, mid-flow, or per optional question
 *   without ever blocking Halo editing or export.
 * - **V1 (정직한 판정)**:
 *   - User hypotheses, claims, and success goals entered during the interview are ALWAYS labeled
 *     as V5 `declared` (`사용자 선언`) and NEVER override, alter, upgrade, or suppress simulation
 *     verdicts (`HaloVerdictContext`) or mandatory locked V1 captions.
 *   - Forbidden V1 overclaiming phrases (`현실과 동일`, `보장`, `검증됨`, etc.) and context-specific
 *     verdict/preview forbidden terms (`FORBIDDEN_PREVIEW_VERDICT_TERMS` when verdict is absent,
 *     `FORBIDDEN_NON_INFEASIBLE_PHRASES` when verdict is `NOT_FOUND_IN_BUDGET`/`OUT_OF_MODEL`) are
 *     detected and blocked before a draft can be confirmed or applied.
 *   - Agent-synthesized composition suggestions (segment durations, camera presets, draft wording)
 *     are explicitly tagged `estimate` (`추정`) and require explicit user confirmation before
 *     applying to `HaloEditor` (no auto-apply; G-03c confirmation discipline).
 * - **V4 (보여줄 수 있는 결과)**:
 *   - Strictly read-only over recorded `Frame[]` trajectories. Captures baseline SHA-256 hashes
 *     and re-audits them via `auditTrajectoryIntegrity` on draft generation, confirmation, and
 *     editor application. Never invokes physics or mutates trajectory frames.
 * - **V5 (깨끗한 출처)**:
 *   - Every answer, question card, and draft suggestion carries structured `Source` provenance
 *     (`declared`, `estimate`, or `default`).
 *   - Zero hardcoded planet gravity or liquid density literals.
 *   - Zero customer survey or external telemetry collection (strictly out of scope).
 */

export const INTENT_INTERVIEW_SCHEMA_VERSION = 1 as const;

/** Ordered 2–3 question flow IDs: 2 required core questions + 1 optional narrative question. */
export const INTENT_INTERVIEW_QUESTION_IDS = [
  "showcase_focus",
  "success_criteria",
  "narrative_emphasis",
] as const;

export type IntentQuestionId = (typeof INTENT_INTERVIEW_QUESTION_IDS)[number];

/** Supported Halo storytelling framing options for the optional 3rd question. */
export const INTENT_INTERVIEW_NARRATIVE_MODES = [
  "failure_then_success",
  "single_highlight",
  "comparison",
  "honest_limit",
] as const;

export type IntentNarrativeMode = (typeof INTENT_INTERVIEW_NARRATIVE_MODES)[number];

export const INTENT_NARRATIVE_MODE_LABELS: Readonly<Record<IntentNarrativeMode, string>> =
  Object.freeze({
    failure_then_success: "실패 뒤 성공 흐름",
    single_highlight: "핵심 시도 집중",
    comparison: "시도 비교",
    honest_limit: "한계·실패 분석 중심",
  });

/** Lifecycle states of the optional intent interview. */
export type IntentInterviewStatus =
  | "idle"
  | "in_progress"
  | "draft_ready"
  | "confirmed"
  | "applied"
  | "skipped"
  | "rejected";

/** V5 provenance badges emitted by the intent interview. */
export type IntentProvenanceBadge = Extract<Badge, "declared" | "estimate" | "default">;

/** Canonical V1/V4/V5 honesty notices used throughout the intent interview. */
export const INTENT_INTERVIEW_HONESTY_COPY = Object.freeze({
  declaredHypothesisNotice: "사용자 선언 가설·의도이며 시뮬레이션 판정이 아닙니다",
  estimateDraftNotice: "에이전트 구성 초안(추정) · 적용 전에 확인이 필요합니다",
  verdictUntouchedNotice:
    "의도 인터뷰는 질문 카드와 연출 초안만 제안하며 판정·확률·자막 잠금을 바꾸지 않습니다",
  v4ReadonlyNotice: FRAME_CAPTURE_V4_NOTICE,
  v4MismatchTitle: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  v4MismatchDetail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  skippedNotice: "의도 인터뷰를 건너뛰고 기본 Halo 구성으로 진행합니다",
  rejectedNotice: "구성 초안을 적용하지 않고 버렸습니다",
  noSurveyNotice: "현재 Halo 구성 초안 작성에만 쓰이며 설문이나 외부 수집을 하지 않습니다",
} as const);

/** Complete V1 forbidden overclaiming phrase list shared with H-02b captions. */
export const INTENT_INTERVIEW_FORBIDDEN_PHRASES: readonly string[] =
  HALO_CAPTION_FORBIDDEN_PHRASES;

/** Deterministic text length guardrails for interview answers and question card copy. */
export const INTENT_INTERVIEW_TEXT_LIMITS = Object.freeze({
  minAnswerChars: 2,
  maxAnswerChars: 240,
  maxQuestionCardChars: 120,
} as const);

/** Structured V5 provenance record attached to answers and draft fields. */
export interface IntentProvenance {
  readonly badge: IntentProvenanceBadge;
  readonly badgeLabel: string;
  readonly source: Source;
}

/** Definition of one question in the 2–3 question intent interview. */
export interface IntentQuestionDefinition {
  readonly id: IntentQuestionId;
  readonly stepNumber: 1 | 2 | 3;
  readonly required: boolean;
  readonly skippable: true;
  readonly prompt: string;
  readonly helperText: string;
  readonly placeholder: string;
  readonly suggestedConditionKinds?: readonly ConditionKind[];
  readonly suggestedNarrativeModes?: readonly IntentNarrativeMode[];
}

/** Canonical 2–3 question flow (2 required + 1 optional = 2 or 3 questions). */
export const INTENT_INTERVIEW_QUESTIONS: readonly IntentQuestionDefinition[] = Object.freeze([
  Object.freeze({
    id: "showcase_focus" as const,
    stepNumber: 1 as const,
    required: true,
    skippable: true as const,
    prompt: "Halo에서 무엇을 보여 주고 싶나요?",
    helperText:
      "검증하려는 가설이나 보여 줄 핵심 장면을 한 문장으로 적어 주세요. 이 문장은 '사용자 선언'으로 표시되며 판정을 대신하지 않습니다.",
    placeholder: "예: 화성 중력에서 점프대를 넘어 목표 구간에 도달할 수 있을까?",
  }),
  Object.freeze({
    id: "success_criteria" as const,
    stepNumber: 2 as const,
    required: true,
    skippable: true as const,
    prompt: "어떤 조건을 만족하면 성공으로 볼까요?",
    helperText:
      "도달·회전각·착지·시간 한도·파단 없음 중 강조할 성공 조건을 적거나 고르세요. 실제 판정은 시뮬과 몬테카를로 결과만 따릅니다.",
    placeholder: "예: 파단 없이 목표 상자에 도달하고 안전하게 착지",
    suggestedConditionKinds: Object.freeze([
      "reach",
      "rotation",
      "landing",
      "time_limit",
      "no_break",
    ] as const),
  }),
  Object.freeze({
    id: "narrative_emphasis" as const,
    stepNumber: 3 as const,
    required: false,
    skippable: true as const,
    prompt: "(선택) 시도 구간에서 어떤 흐름을 강조할까요?",
    helperText:
      "건너뛰면 기록된 시도에 맞는 기본 구성을 제안합니다. 실패를 빼더라도 엔드카드 시도 횟수는 숨겨지지 않습니다.",
    placeholder: "예: 실패 시도 뒤에 성공 시도를 이어서 보여 주기",
    suggestedNarrativeModes: INTENT_INTERVIEW_NARRATIVE_MODES,
  }),
]);

/** Structured input for answering an interview question. */
export interface IntentAnswerInput {
  readonly text: string;
  readonly conditionKinds?: readonly ConditionKind[];
  readonly narrativeMode?: IntentNarrativeMode;
  readonly answeredAt?: string | null;
}

/** Recorded answer for a single question, carrying explicit V5 provenance and V1 audit. */
export interface IntentAnswer {
  readonly questionId: IntentQuestionId;
  readonly text: string;
  readonly truncated: boolean;
  readonly skipped: boolean;
  readonly conditionKinds: readonly ConditionKind[];
  readonly narrativeMode: IntentNarrativeMode | null;
  readonly provenance: IntentProvenance;
  readonly forbiddenPhraseMatches: readonly string[];
  readonly answeredAt: string | null;
}

/** Question card draft generated from user-declared intent. */
export interface HaloQuestionCardDraft {
  /** Bounded question-card caption ready for Halo's `question` segment. */
  readonly questionText: string;
  /** User's stated hypothesis / showcase focus (V5 `declared`), or `null` if not provided. */
  readonly declaredHypothesis: string | null;
  /** User's stated success criteria summary (V5 `declared`), or `null` if not provided. */
  readonly declaredSuccessGoal: string | null;
  /** Highlighted J-02b condition kinds referenced in the user's goal statement. */
  readonly conditionKinds: readonly ConditionKind[];
  /** V5 provenance (`declared` for user hypothesis/edits, `default` when skipped). */
  readonly provenance: IntentProvenance;
  /** Explicit V1 honesty label marking this card as declared intent, never a verdict. */
  readonly honestyNotice: string;
  /** V1 type-level and runtime invariant: user intent NEVER overrides a simulation verdict. */
  readonly overridesVerdict: false;
  /** Read-only summary of the active verdict state preserved alongside the question card. */
  readonly verdictStatusNotice: string;
  /** Any V1 forbidden phrases detected in the drafted question card text. */
  readonly forbiddenPhraseMatches: readonly string[];
}

/** One segment suggestion inside the agent-generated Halo composition draft. */
export interface HaloDraftSegmentSuggestion {
  readonly segmentId: HaloSegmentId;
  readonly segmentLabel: string;
  readonly durationS: number;
  readonly cameraPresetId: string;
  readonly rationale: string;
  readonly provenance: IntentProvenance;
}

/** V1 honesty & V4 trajectory audit report for a generated composition draft. */
export interface HaloIntentDraftAudit {
  readonly valid: boolean;
  readonly v1HonestyOk: boolean;
  readonly v4TrajectoryValid: boolean;
  readonly overridesVerdict: false;
  readonly forbiddenPhraseMatches: readonly string[];
  readonly warnings: readonly string[];
  readonly violations: readonly string[];
}

/** Complete Halo composition draft produced by the optional intent interview. */
export interface HaloIntentDraft {
  readonly schemaVersion: typeof INTENT_INTERVIEW_SCHEMA_VERSION;
  readonly draftId: string;
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly planetLabel: string;
  readonly narrativeMode: IntentNarrativeMode;
  readonly narrativeModeLabel: string;
  readonly answeredQuestionIds: readonly IntentQuestionId[];
  readonly skippedQuestionIds: readonly IntentQuestionId[];
  readonly questionCard: HaloQuestionCardDraft;
  readonly segments: Readonly<Record<HaloSegmentId, HaloDraftSegmentSuggestion>>;
  readonly recommendedAttemptRunIds: readonly string[];
  /** Agent interpretation carries explicit V5 `estimate` badge (or `default` when skipped). */
  readonly interpretationBadge: "estimate" | "default";
  readonly interpretationNotice: string;
  /** Draft MUST be explicitly confirmed before applying to `HaloEditor` (no auto-apply). */
  readonly requiresConfirmation: boolean;
  readonly confirmed: boolean;
  readonly confirmedBy: string | null;
  readonly confirmedAt: string | null;
  /** Read-only snapshot of the simulation verdict; never modified by user intent. */
  readonly verdictSnapshot: HaloVerdictContext;
  readonly trajectoryAudit: HaloTrajectoryAudit;
  readonly audit: HaloIntentDraftAudit;
  readonly draftHash: Sha256Digest;
}

/** Selective field acceptance options when applying a confirmed draft to `HaloEditor` (G-03c style). */
export interface IntentDraftApplySelection {
  readonly applyQuestionCard?: boolean;
  readonly applySegmentDurations?: boolean;
  readonly applyCameraPresets?: boolean;
  readonly applyAttemptSelection?: boolean;
}

export type IntentAppliedField =
  | "questionCard"
  | "segmentDurations"
  | "cameraPresets"
  | "attemptSelection";

/** Single-step undo token capturing pre-apply `HaloEditor` presentation state. */
export interface IntentInterviewUndoToken {
  readonly draftId: string;
  readonly previousQuestionText: string;
  readonly previousSegmentDurationsS: Readonly<Record<HaloSegmentId, number>>;
  readonly previousSegmentCameraPresets: Readonly<Record<HaloSegmentId, string>>;
  readonly previousSelectedAttemptRunIds: readonly string[];
  readonly baselineTrajectoryHashes: Readonly<Record<string, Sha256Digest>>;
}

/** Result returned by `IntentInterview.applyToEditor(...)`. */
export interface IntentApplyResult {
  readonly applied: boolean;
  readonly draftId: string;
  readonly appliedFields: readonly IntentAppliedField[];
  readonly editorStateBeforeHash: Sha256Digest;
  readonly editorStateAfterHash: Sha256Digest;
  /** V1 invariant verified after applying: editor's verdict is strictly identical before and after. */
  readonly verdictUnchanged: true;
  readonly trajectoryAuditBefore: HaloTrajectoryAudit;
  readonly trajectoryAuditAfter: HaloTrajectoryAudit;
  readonly undoToken: IntentInterviewUndoToken;
}

/** Progress summary for UI steppers and skip affordances. */
export interface IntentInterviewProgress {
  readonly currentStepIndex: number;
  readonly totalQuestions: number;
  readonly answeredCount: number;
  readonly skippedQuestionCount: number;
  readonly requiredAnsweredCount: number;
  readonly requiredTotal: number;
  readonly canFinishNow: boolean;
  readonly canSkip: boolean;
}

/** Audit trail entry recording state transitions inside an interview session. */
export interface IntentInterviewHistoryEntry {
  readonly status: IntentInterviewStatus;
  readonly action: string;
}

/** Complete immutable state snapshot of an `IntentInterview` session. */
export interface IntentInterviewState {
  readonly schemaVersion: typeof INTENT_INTERVIEW_SCHEMA_VERSION;
  readonly status: IntentInterviewStatus;
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly planetLabel: string;
  readonly currentStepIndex: number;
  readonly questions: readonly IntentQuestionDefinition[];
  readonly answers: Readonly<Partial<Record<IntentQuestionId, IntentAnswer>>>;
  readonly skipped: boolean;
  readonly skipReason: string | null;
  readonly draft: HaloIntentDraft | null;
  /** Read-only reference to the active verdict context (never mutated by interview). */
  readonly verdict: HaloVerdictContext;
  readonly trajectoryAudit: HaloTrajectoryAudit;
  readonly appliedCount: number;
  readonly history: readonly IntentInterviewHistoryEntry[];
}

/** Serializable snapshot (D7: presentation-only state, independent of core Project JSON). */
export interface IntentInterviewSnapshot {
  readonly schemaVersion: typeof INTENT_INTERVIEW_SCHEMA_VERSION;
  readonly status: IntentInterviewStatus;
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly skipped: boolean;
  readonly skipReason: string | null;
  readonly answers: Readonly<Partial<Record<IntentQuestionId, IntentAnswer>>>;
  readonly draftHash: Sha256Digest | null;
  readonly confirmed: boolean;
  readonly trajectoryCheckedAtHash: Sha256Digest;
}

/** Options to construct an `IntentInterview`. */
export interface IntentInterviewOptions {
  readonly projectName?: string;
  readonly planet?: PlanetId;
  readonly attempts?: readonly HaloRecordedAttempt[];
  readonly verdict?: HaloVerdictContext;
  readonly baselineTrajectoryHashes?: Readonly<Record<string, Sha256Digest>>;
  readonly currentPlatform?: PlatformTag | null;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  /** When true, immediately enters `"in_progress"` instead of `"idle"`. Defaults to `false`. */
  readonly autoStart?: boolean;
}

/** Typed error codes emitted by `IntentInterview`. */
export type IntentInterviewErrorCode =
  | "INVALID_STATE"
  | "UNKNOWN_QUESTION"
  | "EMPTY_ANSWER"
  | "FORBIDDEN_PHRASE"
  | "CONFIRMATION_REQUIRED"
  | "NO_DRAFT"
  | "TRAJECTORY_HASH_MISMATCH"
  | "VERDICT_INTEGRITY_ERROR";

/** Structured error thrown on invalid transitions or V1/V4 guard violations. */
export class IntentInterviewError extends Error {
  readonly code: IntentInterviewErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: IntentInterviewErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "IntentInterviewError";
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Pure V1/V4/V5 helpers
// ---------------------------------------------------------------------------

const DEFAULT_INTERVIEW_REF =
  "Kinetra Studio H-05 intent interview default (no user declaration)";
const ESTIMATE_DRAFT_REF =
  "Kinetra Studio H-05 agent composition draft interpretation ([추정], requires user confirmation)";

/** Build a frozen V5 `IntentProvenance` record. */
export function makeIntentProvenance(options: {
  readonly badge: IntentProvenanceBadge;
  readonly ref: string;
  readonly locator: string;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
}): IntentProvenance {
  return Object.freeze({
    badge: options.badge,
    badgeLabel: HALO_CAPTION_BADGE_LABELS[options.badge],
    source: Object.freeze({
      ref: options.ref,
      locator: options.locator,
      url: null,
      license: null,
      declared_by: options.badge === "declared" ? (options.declaredBy ?? "studio-user") : null,
      declared_at: options.badge === "declared" ? (options.declaredAt ?? null) : null,
    }),
  });
}

/**
 * Scan text for V1 forbidden overclaiming phrases (`현실과 동일`, `보장`, `검증됨`, etc.),
 * plus verdict-context-specific forbidden terms matching H-02b `auditHaloCaptionTrack`:
 * - When `verdict?.kind === "none"`: also flags `FORBIDDEN_PREVIEW_VERDICT_TERMS` (`통과`, `p_success`, etc.).
 * - When `verdict` is `NOT_FOUND_IN_BUDGET` or `OUT_OF_MODEL`: also flags `FORBIDDEN_NON_INFEASIBLE_PHRASES`.
 */
export function detectForbiddenIntentPhrases(
  text: string,
  verdict?: HaloVerdictContext,
): readonly string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return Object.freeze([]);
  const matches: string[] = [];
  const addMatch = (phrase: string): void => {
    if (!matches.includes(phrase)) matches.push(phrase);
  };

  for (const phrase of INTENT_INTERVIEW_FORBIDDEN_PHRASES) {
    if (normalized.includes(phrase)) {
      addMatch(phrase);
    }
  }

  if (verdict?.kind === "none") {
    for (const term of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
      if (normalized.includes(term)) {
        addMatch(term);
      }
    }
  }

  if (
    verdict?.kind === "valid" &&
    (verdict.code === "NOT_FOUND_IN_BUDGET" || verdict.code === "OUT_OF_MODEL")
  ) {
    for (const phrase of FORBIDDEN_NON_INFEASIBLE_PHRASES) {
      if (normalized.includes(phrase)) {
        addMatch(phrase);
      }
    }
  }

  return Object.freeze(matches);
}

/**
 * Normalize and bound user-declared interview text while auditing V1 forbidden phrases.
 */
export function sanitizeDeclaredIntentText(
  rawText: string,
  maxChars: number = INTENT_INTERVIEW_TEXT_LIMITS.maxAnswerChars,
  verdict?: HaloVerdictContext,
): {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalLength: number;
  readonly forbiddenPhraseMatches: readonly string[];
} {
  const clamped = clampCaptionLineText(rawText, Math.max(8, Math.floor(maxChars)));
  const forbiddenPhraseMatches = detectForbiddenIntentPhrases(clamped.text, verdict);
  return Object.freeze({
    text: clamped.text,
    truncated: clamped.truncated,
    originalLength: clamped.originalLength,
    forbiddenPhraseMatches,
  });
}

/**
 * Deterministically infer J-02b `ConditionKind` tags mentioned in a user's plain-language goal text.
 * Never invents numeric thresholds or modifies actual judge `Goal` definitions.
 */
export function inferConditionKindsFromText(text: string): readonly ConditionKind[] {
  const lower = text.toLowerCase();
  const kinds: ConditionKind[] = [];
  const add = (kind: ConditionKind): void => {
    if (!kinds.includes(kind)) kinds.push(kind);
  };

  if (
    /도달|목표\s*지점|목표\s*상자|거리|넘어|건너|통과|reach|target|distance|jump/.test(lower)
  ) {
    add("reach");
  }
  if (/회전|플립|뒤집|바퀴\s*돌|각도|rotation|flip|spin|angle/.test(lower)) {
    add("rotation");
  }
  if (/착지|안착|기울기|전복\s*없이|landing|upright|tilt/.test(lower)) {
    add("landing");
  }
  if (/시간|초\s*안|제한\s*시간|이내|time\s*limit|within\s+\d/.test(lower)) {
    add("time_limit");
  }
  if (/파단|부서지|깨지|망가지|버티|no[_\s-]?break|intact|survive/.test(lower)) {
    add("no_break");
  }

  return Object.freeze(kinds);
}

/**
 * Deterministically infer a Halo narrative mode from optional 3rd-question text.
 */
export function inferNarrativeModeFromText(
  text: string,
  attempts: readonly HaloRecordedAttempt[],
): IntentNarrativeMode {
  const lower = text.toLowerCase();
  if (/한계|실패\s*분석|원인|왜\s*실패|limit|failure\s*analysis/.test(lower)) {
    return "honest_limit";
  }
  if (/비교|여러\s*시도|대조|compare|comparison/.test(lower)) {
    return "comparison";
  }
  if (/한\s*번|핵심\s*시도|집중|단일|single|highlight/.test(lower)) {
    return "single_highlight";
  }
  if (/실패.*성공|시행착오|과정|retry|progression/.test(lower)) {
    return "failure_then_success";
  }

  const hasFailure = attempts.some((a) => a.outcome === "failure");
  const hasSuccess = attempts.some((a) => a.outcome === "success");
  if (hasFailure && hasSuccess) return "failure_then_success";
  if (hasFailure && !hasSuccess) return "honest_limit";
  return "single_highlight";
}

function describeVerdictStatusReadOnly(verdict: HaloVerdictContext): string {
  if (verdict.kind === "none") {
    return HALO_HONESTY_COPY.noVerdict;
  }
  if (verdict.kind === "invalid") {
    return HALO_HONESTY_COPY.invalidVerdict;
  }
  switch (verdict.code) {
    case "FEASIBLE_FOUND":
      return `기존 판정 유지: FEASIBLE_FOUND (n = ${verdict.sampleCount})`;
    case "INFEASIBLE_NECESSARY_CONDITION":
      return `기존 판정 유지: INFEASIBLE_NECESSARY_CONDITION (${verdict.violatedCondition})`;
    case "NOT_FOUND_IN_BUDGET":
      return `기존 판정 유지: NOT_FOUND_IN_BUDGET (${verdict.budgetSummary})`;
    case "OUT_OF_MODEL":
      return `기존 판정 유지: OUT_OF_MODEL (${verdict.phenomenon})`;
  }
}

function clampSegmentDuration(segmentId: HaloSegmentId, proposedS: number): number {
  const bounds = SEGMENT_DURATION_BOUNDS_S[segmentId];
  const clamped = Math.max(bounds.minS, Math.min(bounds.maxS, proposedS));
  return Math.round(clamped * 10) / 10;
}

function buildSegmentSuggestions(options: {
  readonly narrativeMode: IntentNarrativeMode;
  readonly conditionKinds: readonly ConditionKind[];
  readonly attempts: readonly HaloRecordedAttempt[];
  readonly isDefaultFallback: boolean;
}): Readonly<Record<HaloSegmentId, HaloDraftSegmentSuggestion>> {
  const { narrativeMode, conditionKinds, attempts, isDefaultFallback } = options;

  const badge: IntentProvenanceBadge = isDefaultFallback ? "default" : "estimate";
  const ref = isDefaultFallback ? DEFAULT_INTERVIEW_REF : ESTIMATE_DRAFT_REF;

  const hasLandingOrBreak =
    conditionKinds.includes("landing") || conditionKinds.includes("no_break");

  const attemptCount = attempts.length;

  let questionDurationS = DEFAULT_SEGMENT_DURATIONS_S.question;
  let attemptDurationS = DEFAULT_SEGMENT_DURATIONS_S.attempt;
  let revealDurationS = DEFAULT_SEGMENT_DURATIONS_S.verdict_reveal;
  let endCardDurationS = DEFAULT_SEGMENT_DURATIONS_S.end_card;

  let questionCam: string = DEFAULT_SEGMENT_CAMERA_PRESETS.question;
  let attemptCam: string = DEFAULT_SEGMENT_CAMERA_PRESETS.attempt;
  let revealCam: string = DEFAULT_SEGMENT_CAMERA_PRESETS.verdict_reveal;
  let endCardCam: string = DEFAULT_SEGMENT_CAMERA_PRESETS.end_card;

  let questionRationale = "기본 질문 카드 구간 구성을 유지합니다.";
  let attemptRationale = "기본 시도 구간 구성을 유지합니다.";
  let revealRationale = "판정·확률·핵심 가정·L3 자막을 읽기 좋게 고정 시점으로 유지합니다.";
  let endCardRationale = "시도 횟수 요약과 L3 실물 검증 없음 표시를 유지합니다.";

  if (!isDefaultFallback) {
    if (narrativeMode === "failure_then_success") {
      questionDurationS = 5.0;
      attemptDurationS = attemptCount >= 2 ? 14.0 : 12.0;
      revealDurationS = 6.0;
      endCardDurationS = 4.0;
      questionCam = BUILTIN_PRESET_IDS.orbit;
      attemptCam = BUILTIN_PRESET_IDS.follow;
      revealCam = BUILTIN_PRESET_IDS.fixed;
      endCardCam = BUILTIN_PRESET_IDS.fixed;
      questionRationale = "선언된 가설과 성공 조건을 먼저 제시하고 구조 전체를 둘러봅니다.";
      attemptRationale =
        "실패 시도와 성공 시도를 차례로 보여 주기 위해 추적 카메라와 넉넉한 시도 구간을 제안합니다.";
    } else if (narrativeMode === "honest_limit") {
      questionDurationS = 5.0;
      attemptDurationS = 10.0;
      revealDurationS = 8.0;
      endCardDurationS = 5.0;
      questionCam = BUILTIN_PRESET_IDS.orbit;
      attemptCam = hasLandingOrBreak ? BUILTIN_PRESET_IDS.fixed : BUILTIN_PRESET_IDS.follow;
      revealCam = BUILTIN_PRESET_IDS.fixed;
      endCardCam = BUILTIN_PRESET_IDS.fixed;
      questionRationale = "시험하려는 가설을 분명히 밝히고 실패 원인이 드러나도록 준비합니다.";
      attemptRationale = "실패 지점과 원인 자막을 또렷하게 볼 수 있도록 안정된 시점을 제안합니다.";
      revealRationale =
        "한계와 핵심 가정, 판정 이유를 충분히 읽을 수 있도록 판정 공개 구간을 늘립니다.";
    } else if (narrativeMode === "comparison") {
      questionDurationS = 5.0;
      attemptDurationS = attemptCount >= 2 ? 15.0 : 12.0;
      revealDurationS = 7.0;
      endCardDurationS = 4.0;
      questionCam = BUILTIN_PRESET_IDS.orbit;
      attemptCam = BUILTIN_PRESET_IDS.fixed;
      revealCam = BUILTIN_PRESET_IDS.fixed;
      endCardCam = BUILTIN_PRESET_IDS.fixed;
      questionRationale = "비교할 가설과 성공 기준을 질문 카드에 정리합니다.";
      attemptRationale =
        "여러 시도의 궤적 차이를 같은 시점에서 비교할 수 있도록 고정 카메라를 제안합니다.";
    } else {
      // single_highlight
      questionDurationS = 4.0;
      attemptDurationS = 10.0;
      revealDurationS = 6.0;
      endCardDurationS = 4.0;
      questionCam = BUILTIN_PRESET_IDS.orbit;
      attemptCam = BUILTIN_PRESET_IDS.follow;
      revealCam = BUILTIN_PRESET_IDS.fixed;
      endCardCam = BUILTIN_PRESET_IDS.fixed;
      questionRationale = "짧은 질문 카드로 핵심 가설을 제시하고 바로 본 시도로 들어갑니다.";
      attemptRationale = "핵심 시도의 움직임을 추적 카메라로 따라갑니다.";
    }
  }

  const map: Record<HaloSegmentId, HaloDraftSegmentSuggestion> = {
    question: Object.freeze({
      segmentId: "question",
      segmentLabel: HALO_SEGMENT_LABELS.question,
      durationS: clampSegmentDuration("question", questionDurationS),
      cameraPresetId: questionCam,
      rationale: questionRationale,
      provenance: makeIntentProvenance({
        badge,
        ref,
        locator: "intent:draft:segment:question",
      }),
    }),
    attempt: Object.freeze({
      segmentId: "attempt",
      segmentLabel: HALO_SEGMENT_LABELS.attempt,
      durationS: clampSegmentDuration("attempt", attemptDurationS),
      cameraPresetId: attemptCam,
      rationale: attemptRationale,
      provenance: makeIntentProvenance({
        badge,
        ref,
        locator: "intent:draft:segment:attempt",
      }),
    }),
    verdict_reveal: Object.freeze({
      segmentId: "verdict_reveal",
      segmentLabel: HALO_SEGMENT_LABELS.verdict_reveal,
      durationS: clampSegmentDuration("verdict_reveal", revealDurationS),
      cameraPresetId: revealCam,
      rationale: revealRationale,
      provenance: makeIntentProvenance({
        badge,
        ref,
        locator: "intent:draft:segment:verdict_reveal",
      }),
    }),
    end_card: Object.freeze({
      segmentId: "end_card",
      segmentLabel: HALO_SEGMENT_LABELS.end_card,
      durationS: clampSegmentDuration("end_card", endCardDurationS),
      cameraPresetId: endCardCam,
      rationale: endCardRationale,
      provenance: makeIntentProvenance({
        badge,
        ref,
        locator: "intent:draft:segment:end_card",
      }),
    }),
  };

  return Object.freeze(map);
}

function selectRecommendedAttempts(
  attempts: readonly HaloRecordedAttempt[],
  narrativeMode: IntentNarrativeMode,
): readonly string[] {
  if (attempts.length === 0) return Object.freeze([]);
  if (narrativeMode === "honest_limit") {
    const failures = attempts.filter((a) => a.outcome === "failure");
    if (failures.length > 0) {
      return Object.freeze(failures.map((a) => a.runId));
    }
  }
  if (narrativeMode === "single_highlight") {
    const firstSuccess = attempts.find((a) => a.outcome === "success");
    if (firstSuccess) {
      return Object.freeze([firstSuccess.runId]);
    }
    return Object.freeze([attempts[0]!.runId]);
  }
  // failure_then_success & comparison: keep all recorded attempts in recorded order
  return Object.freeze(attempts.map((a) => a.runId));
}

function computeTrajectoryAuditReadOnly(
  attempts: readonly HaloRecordedAttempt[],
  baselineHashes: Readonly<Record<string, Sha256Digest>>,
  currentPlatform: PlatformTag | null,
): HaloTrajectoryAudit {
  const attemptReports: HaloAttemptIntegrity[] = [];
  const mismatchedRunIds: string[] = [];

  for (const attempt of attempts) {
    const baseline = baselineHashes[attempt.runId] ?? computeTrajectoryHash(attempt.frames);
    const report = auditTrajectoryIntegrity(baseline, attempt.frames, {
      expectedEvidence: attempt.expectedEvidence ?? null,
      currentPlatform,
    });
    attemptReports.push(
      Object.freeze({
        runId: attempt.runId,
        beforeHash: report.beforeHash,
        afterHash: report.afterHash,
        report,
      }),
    );
    if (!report.valid) {
      mismatchedRunIds.push(attempt.runId);
    }
  }

  const valid = mismatchedRunIds.length === 0;
  const checkedAtHash = hashJson(
    attemptReports.map((a) => ({
      runId: a.runId,
      beforeHash: a.beforeHash,
      afterHash: a.afterHash,
    })),
  );

  return Object.freeze({
    valid,
    checkedAtHash,
    attempts: Object.freeze(attemptReports),
    notice: valid
      ? INTENT_INTERVIEW_HONESTY_COPY.v4ReadonlyNotice
      : INTENT_INTERVIEW_HONESTY_COPY.v4MismatchTitle,
    detail: valid ? null : INTENT_INTERVIEW_HONESTY_COPY.v4MismatchDetail,
    mismatchedRunIds: Object.freeze(mismatchedRunIds),
  });
}

/**
 * Audit a `HaloIntentDraft` against V1 honesty, V4 read-only trajectory integrity,
 * fixed 4-segment invariants, and V5 provenance labeling.
 */
export function auditHaloIntentDraft(
  draft: Omit<HaloIntentDraft, "audit" | "draftHash">,
): HaloIntentDraftAudit {
  const violations: string[] = [];
  const warnings: string[] = [];
  const forbiddenSet = new Set<string>();

  for (const m of detectForbiddenIntentPhrases(draft.questionCard.questionText, draft.verdictSnapshot)) {
    forbiddenSet.add(m);
  }
  if (draft.questionCard.declaredHypothesis) {
    for (const m of detectForbiddenIntentPhrases(
      draft.questionCard.declaredHypothesis,
      draft.verdictSnapshot,
    )) {
      forbiddenSet.add(m);
    }
  }
  if (draft.questionCard.declaredSuccessGoal) {
    for (const m of detectForbiddenIntentPhrases(
      draft.questionCard.declaredSuccessGoal,
      draft.verdictSnapshot,
    )) {
      forbiddenSet.add(m);
    }
  }

  if (forbiddenSet.size > 0) {
    violations.push(
      `V1 금지 과장 표현이 질문 카드 초안에 포함되어 있습니다: ${Array.from(forbiddenSet).join(", ")}`,
    );
  }

  if (draft.questionCard.overridesVerdict !== false) {
    violations.push("사용자 선언 가설은 시뮬레이션 판정을 덮어쓸 수 없습니다.");
  }

  if (
    draft.questionCard.declaredHypothesis !== null &&
    draft.questionCard.provenance.badge !== "declared"
  ) {
    violations.push("사용자가 입력한 가설의 질문 카드는 반드시 'declared' 배지를 가져야 합니다.");
  }

  if (
    Array.from(draft.questionCard.questionText).length >
    INTENT_INTERVIEW_TEXT_LIMITS.maxQuestionCardChars
  ) {
    violations.push(
      `질문 카드 길이가 상한(${INTENT_INTERVIEW_TEXT_LIMITS.maxQuestionCardChars}자)을 초과했습니다.`,
    );
  }

  for (const id of HALO_SEGMENT_IDS) {
    const seg = draft.segments[id];
    const bounds = SEGMENT_DURATION_BOUNDS_S[id];
    if (
      !Number.isFinite(seg.durationS) ||
      seg.durationS < bounds.minS ||
      seg.durationS > bounds.maxS
    ) {
      violations.push(
        `${seg.segmentLabel} 구간 길이(${seg.durationS} s)가 허용 범위(${bounds.minS}~${bounds.maxS} s)를 벗어났습니다.`,
      );
    }
  }

  if (!draft.trajectoryAudit.valid) {
    violations.push(
      `V4 궤적 무결성 검사 실패: ${draft.trajectoryAudit.mismatchedRunIds.join(", ")}`,
    );
  }

  if (draft.verdictSnapshot.kind === "none") {
    warnings.push(
      `현재 판정이 없어 Halo 영상에는 "${HALO_HONESTY_COPY.noVerdict}" 자막이 유지됩니다.`,
    );
  } else if (draft.verdictSnapshot.kind === "invalid") {
    warnings.push(
      `기존 판정이 무효 상태입니다("${HALO_HONESTY_COPY.invalidVerdict}"). 의도 인터뷰는 판정을 복구하지 않습니다.`,
    );
  }

  if (draft.interpretationBadge === "estimate" && !draft.confirmed) {
    warnings.push(INTENT_INTERVIEW_HONESTY_COPY.estimateDraftNotice);
  }

  const forbiddenPhraseMatches = Object.freeze(Array.from(forbiddenSet));
  const v1HonestyOk =
    forbiddenPhraseMatches.length === 0 &&
    draft.questionCard.overridesVerdict === false &&
    (draft.questionCard.declaredHypothesis === null ||
      draft.questionCard.provenance.badge === "declared");

  return Object.freeze({
    valid: violations.length === 0,
    v1HonestyOk,
    v4TrajectoryValid: draft.trajectoryAudit.valid,
    overridesVerdict: false as const,
    forbiddenPhraseMatches,
    warnings: Object.freeze(warnings),
    violations: Object.freeze(violations),
  });
}

/** Input options for pure deterministic `buildHaloIntentDraft(...)`. */
export interface BuildHaloIntentDraftOptions {
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly answers: Readonly<Partial<Record<IntentQuestionId, IntentAnswer>>>;
  readonly attempts?: readonly HaloRecordedAttempt[];
  readonly verdict?: HaloVerdictContext;
  readonly baselineTrajectoryHashes?: Readonly<Record<string, Sha256Digest>>;
  readonly currentPlatform?: PlatformTag | null;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  readonly customQuestionText?: string | null;
  readonly confirmed?: boolean;
  readonly confirmedBy?: string | null;
  readonly confirmedAt?: string | null;
}

/**
 * Deterministically build a `HaloIntentDraft` from interview answers without mutating
 * any recorded trajectories or verdict state.
 */
export function buildHaloIntentDraft(options: BuildHaloIntentDraftOptions): HaloIntentDraft {
  const projectName = options.projectName.trim() || "점프대 시험 1";
  const planet = options.planet;
  const planetLabel = PLANET_LABELS[planet];
  const attempts = options.attempts ?? [];
  const verdict: HaloVerdictContext = options.verdict ?? { kind: "none" };
  const currentPlatform = options.currentPlatform ?? null;

  const baselineHashes: Record<string, Sha256Digest> = {};
  for (const attempt of attempts) {
    baselineHashes[attempt.runId] =
      options.baselineTrajectoryHashes?.[attempt.runId] ?? computeTrajectoryHash(attempt.frames);
  }

  const focusAnswer = options.answers.showcase_focus;
  const criteriaAnswer = options.answers.success_criteria;
  const narrativeAnswer = options.answers.narrative_emphasis;

  const answeredQuestionIds: IntentQuestionId[] = [];
  const skippedQuestionIds: IntentQuestionId[] = [];
  for (const id of INTENT_INTERVIEW_QUESTION_IDS) {
    const ans = options.answers[id];
    if (ans && !ans.skipped && ans.text.trim().length > 0) {
      answeredQuestionIds.push(id);
    } else {
      skippedQuestionIds.push(id);
    }
  }

  const hasUserInput =
    answeredQuestionIds.length > 0 || Boolean(options.customQuestionText?.trim());

  const declaredHypothesis =
    focusAnswer && !focusAnswer.skipped && focusAnswer.text.trim().length > 0
      ? focusAnswer.text.trim()
      : null;

  const declaredSuccessGoal =
    criteriaAnswer && !criteriaAnswer.skipped && criteriaAnswer.text.trim().length > 0
      ? criteriaAnswer.text.trim()
      : null;

  const conditionKinds: ConditionKind[] = [];
  const pushKind = (k: ConditionKind): void => {
    if (!conditionKinds.includes(k)) conditionKinds.push(k);
  };
  for (const k of criteriaAnswer?.conditionKinds ?? []) pushKind(k);
  if (declaredSuccessGoal) {
    for (const k of inferConditionKindsFromText(declaredSuccessGoal)) pushKind(k);
  }
  if (declaredHypothesis) {
    for (const k of inferConditionKindsFromText(declaredHypothesis)) pushKind(k);
  }

  const narrativeMode: IntentNarrativeMode =
    narrativeAnswer && !narrativeAnswer.skipped && narrativeAnswer.narrativeMode
      ? narrativeAnswer.narrativeMode
      : narrativeAnswer && !narrativeAnswer.skipped && narrativeAnswer.text.trim().length > 0
        ? inferNarrativeModeFromText(narrativeAnswer.text, attempts)
        : inferNarrativeModeFromText("", attempts);

  // Compose bounded Halo question card copy
  let rawQuestionText: string;
  if (options.customQuestionText && options.customQuestionText.trim().length > 0) {
    rawQuestionText = options.customQuestionText.trim();
  } else if (declaredHypothesis && declaredSuccessGoal) {
    const goalLabels =
      conditionKinds.length > 0
        ? conditionKinds.map((k) => CONDITION_KIND_LABELS[k]).join("·")
        : declaredSuccessGoal;
    rawQuestionText = `${declaredHypothesis} (목표: ${goalLabels})`;
  } else if (declaredHypothesis) {
    rawQuestionText = declaredHypothesis;
  } else if (declaredSuccessGoal) {
    rawQuestionText = `${projectName} (${planetLabel}): ${declaredSuccessGoal}`;
  } else {
    rawQuestionText = `${projectName} (${planetLabel}): 이 설계는 목표 조건을 충족할까?`;
  }

  const boundedQuestion = clampCaptionLineText(
    rawQuestionText,
    INTENT_INTERVIEW_TEXT_LIMITS.maxQuestionCardChars,
  );

  const questionCardProvenance: IntentProvenance = hasUserInput
    ? makeIntentProvenance({
        badge: "declared",
        ref: "사용자 선언 Halo 의도 인터뷰 질문 카드",
        locator: "intent:question_card",
        declaredBy: options.declaredBy,
        declaredAt: options.declaredAt,
      })
    : makeIntentProvenance({
        badge: "default",
        ref: DEFAULT_INTERVIEW_REF,
        locator: "intent:question_card",
      });

  const questionCardForbidden = detectForbiddenIntentPhrases(boundedQuestion.text, verdict);

  const questionCard: HaloQuestionCardDraft = Object.freeze({
    questionText: boundedQuestion.text,
    declaredHypothesis,
    declaredSuccessGoal,
    conditionKinds: Object.freeze(conditionKinds),
    provenance: questionCardProvenance,
    honestyNotice: INTENT_INTERVIEW_HONESTY_COPY.declaredHypothesisNotice,
    overridesVerdict: false as const,
    verdictStatusNotice: describeVerdictStatusReadOnly(verdict),
    forbiddenPhraseMatches: questionCardForbidden,
  });

  const segments = buildSegmentSuggestions({
    narrativeMode,
    conditionKinds,
    attempts,
    isDefaultFallback: !hasUserInput,
  });

  const recommendedAttemptRunIds = selectRecommendedAttempts(attempts, narrativeMode);

  // V4: Audit trajectory integrity AFTER draft synthesis
  const trajectoryAudit = computeTrajectoryAuditReadOnly(
    attempts,
    baselineHashes,
    currentPlatform,
  );

  const interpretationBadge: "estimate" | "default" = hasUserInput ? "estimate" : "default";
  const confirmed = Boolean(options.confirmed);
  const draftCoreCore = {
    schemaVersion: INTENT_INTERVIEW_SCHEMA_VERSION,
    projectName,
    planet,
    planetLabel,
    narrativeMode,
    narrativeModeLabel: INTENT_NARRATIVE_MODE_LABELS[narrativeMode],
    answeredQuestionIds: Object.freeze(answeredQuestionIds),
    skippedQuestionIds: Object.freeze(skippedQuestionIds),
    questionCard,
    segments,
    recommendedAttemptRunIds,
    interpretationBadge,
    interpretationNotice:
      interpretationBadge === "estimate"
        ? INTENT_INTERVIEW_HONESTY_COPY.estimateDraftNotice
        : INTENT_INTERVIEW_HONESTY_COPY.skippedNotice,
    requiresConfirmation: !confirmed,
    confirmed,
    confirmedBy: confirmed ? (options.confirmedBy ?? options.declaredBy ?? "studio-user") : null,
    confirmedAt: confirmed ? (options.confirmedAt ?? options.declaredAt ?? null) : null,
    verdictSnapshot: verdict,
    trajectoryAudit,
  };

  const draftIdHash = hashJson({
    projectName: draftCoreCore.projectName,
    planet: draftCoreCore.planet,
    questionText: draftCoreCore.questionCard.questionText,
    narrativeMode: draftCoreCore.narrativeMode,
    recommendedAttemptRunIds: draftCoreCore.recommendedAttemptRunIds,
  });
  const draftId = `intent-draft-${draftIdHash.slice(7, 19)}`;

  const withId = {
    ...draftCoreCore,
    draftId,
  };

  const audit = auditHaloIntentDraft(withId);
  const draftHash = hashJson({
    draftId: withId.draftId,
    questionText: withId.questionCard.questionText,
    questionBadge: withId.questionCard.provenance.badge,
    narrativeMode: withId.narrativeMode,
    segments: HALO_SEGMENT_IDS.map((id) => ({
      id,
      durationS: withId.segments[id].durationS,
      cameraPresetId: withId.segments[id].cameraPresetId,
      badge: withId.segments[id].provenance.badge,
    })),
    recommendedAttemptRunIds: withId.recommendedAttemptRunIds,
    confirmed: withId.confirmed,
    trajectoryCheckedAtHash: withId.trajectoryAudit.checkedAtHash,
  });

  return Object.freeze({
    ...withId,
    audit,
    draftHash,
  });
}

// ---------------------------------------------------------------------------
// Stateful IntentInterview controller
// ---------------------------------------------------------------------------

/**
 * H-05 Optional Intent Interview Controller (`IntentInterview`, Issue #201).
 *
 * Manages an optional, skippable 2–3 question interview that produces a V1/V4/V5-compliant
 * Halo composition draft and applies confirmed changes selectively to a `HaloEditor` without
 * ever mutating physics trajectories or overriding simulation verdicts.
 */
export class IntentInterview {
  private readonly attempts: readonly HaloRecordedAttempt[];
  private readonly baselineTrajectoryHashes: Readonly<Record<string, Sha256Digest>>;
  private readonly currentPlatform: PlatformTag | null;
  private readonly declaredBy: string;
  private readonly declaredAt: string | null;
  private customQuestionText: string | null = null;
  private state: IntentInterviewState;

  constructor(options: IntentInterviewOptions = {}) {
    const projectName = options.projectName?.trim() || "점프대 시험 1";
    const planet: PlanetId = options.planet ?? "earth";
    const planetLabel = PLANET_LABELS[planet];
    this.attempts = Object.freeze([...(options.attempts ?? [])]);
    this.currentPlatform = options.currentPlatform ?? null;
    this.declaredBy = options.declaredBy ?? "studio-user";
    this.declaredAt = options.declaredAt ?? null;

    const baseline: Record<string, Sha256Digest> = {};
    for (const attempt of this.attempts) {
      baseline[attempt.runId] =
        options.baselineTrajectoryHashes?.[attempt.runId] ?? computeTrajectoryHash(attempt.frames);
    }
    this.baselineTrajectoryHashes = Object.freeze(baseline);

    const verdict: HaloVerdictContext = options.verdict ?? { kind: "none" };
    const initialStatus: IntentInterviewStatus = options.autoStart ? "in_progress" : "idle";
    const trajectoryAudit = computeTrajectoryAuditReadOnly(
      this.attempts,
      this.baselineTrajectoryHashes,
      this.currentPlatform,
    );

    this.state = Object.freeze({
      schemaVersion: INTENT_INTERVIEW_SCHEMA_VERSION,
      status: initialStatus,
      projectName,
      planet,
      planetLabel,
      currentStepIndex: 0,
      questions: INTENT_INTERVIEW_QUESTIONS,
      answers: Object.freeze({}),
      skipped: false,
      skipReason: null,
      draft: null,
      verdict,
      trajectoryAudit,
      appliedCount: 0,
      history: Object.freeze([
        Object.freeze({
          status: initialStatus,
          action: options.autoStart ? "auto_start" : "init",
        }),
      ]),
    });
  }

  /**
   * Construct an `IntentInterview` bound read-only to an existing `HaloEditor` instance.
   * Never mutates editor state or recorded trajectories.
   */
  static fromEditor(
    editor: HaloEditor,
    options: Omit<
      IntentInterviewOptions,
      "projectName" | "planet" | "attempts" | "verdict" | "baselineTrajectoryHashes"
    > = {},
  ): IntentInterview {
    const editorState = editor.getState();
    return new IntentInterview({
      ...options,
      projectName: editorState.projectName,
      planet: editorState.planet,
      attempts: editorState.attempts,
      verdict: editor.getEffectiveVerdict(),
      baselineTrajectoryHashes: editorState.baselineTrajectoryHashes,
    });
  }

  /** Return the current immutable interview state snapshot. */
  getState(): IntentInterviewState {
    return this.state;
  }

  /** Return the active question when in progress, or `null` otherwise. */
  getCurrentQuestion(): IntentQuestionDefinition | null {
    if (this.state.status !== "in_progress") return null;
    return this.state.questions[this.state.currentStepIndex] ?? null;
  }

  /** Return progress counters and whether the user can finish now (2+ required answered) or skip. */
  getProgress(): IntentInterviewProgress {
    let answeredCount = 0;
    let skippedQuestionCount = 0;
    let requiredAnsweredCount = 0;
    let requiredTotal = 0;

    for (const q of this.state.questions) {
      if (q.required) requiredTotal += 1;
      const ans = this.state.answers[q.id];
      if (!ans) continue;
      if (ans.skipped) {
        skippedQuestionCount += 1;
      } else if (ans.text.trim().length > 0) {
        answeredCount += 1;
        if (q.required) requiredAnsweredCount += 1;
      }
    }

    const canFinishNow =
      requiredAnsweredCount === requiredTotal &&
      (this.state.status === "in_progress" || this.state.status === "draft_ready");
    const canSkip = this.state.status !== "applied";

    return Object.freeze({
      currentStepIndex: this.state.currentStepIndex,
      totalQuestions: this.state.questions.length,
      answeredCount,
      skippedQuestionCount,
      requiredAnsweredCount,
      requiredTotal,
      canFinishNow,
      canSkip,
    });
  }

  /** Start (or restart from idle/skipped/rejected) the optional 2–3 question interview. */
  start(): IntentInterviewState {
    if (this.state.status === "in_progress") {
      return this.state;
    }
    this.customQuestionText = null;
    const trajectoryAudit = this.verifyTrajectories();
    this.state = Object.freeze({
      ...this.state,
      status: "in_progress",
      currentStepIndex: 0,
      answers: Object.freeze({}),
      skipped: false,
      skipReason: null,
      draft: null,
      trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "in_progress", action: "start" }),
      ]),
    });
    return this.state;
  }

  /**
   * Skip the entire intent interview at any time (DoD: "건너뛸 수 있다").
   * Never blocks Halo editing, never modifies trajectories or verdicts.
   */
  skip(reason?: string): IntentInterviewState {
    const trimmedReason = reason?.trim() || null;
    const trajectoryAudit = this.verifyTrajectories();
    this.state = Object.freeze({
      ...this.state,
      status: "skipped",
      skipped: true,
      skipReason: trimmedReason,
      draft: null,
      trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "skipped", action: "skip_all" }),
      ]),
    });
    return this.state;
  }

  /** Reset the session back to `"idle"` so an optional interview can be started fresh later. */
  reset(): IntentInterviewState {
    this.customQuestionText = null;
    const trajectoryAudit = this.verifyTrajectories();
    this.state = Object.freeze({
      ...this.state,
      status: "idle",
      currentStepIndex: 0,
      answers: Object.freeze({}),
      skipped: false,
      skipReason: null,
      draft: null,
      trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "idle", action: "reset" }),
      ]),
    });
    return this.state;
  }

  /**
   * Record a user answer for a specific question (`showcase_focus`, `success_criteria`, or `narrative_emphasis`).
   * Automatically labels the answer with V5 `declared` provenance and audits V1 forbidden phrases.
   */
  answer(
    questionId: IntentQuestionId,
    input: string | IntentAnswerInput,
  ): IntentInterviewState {
    const questionIndex = INTENT_INTERVIEW_QUESTION_IDS.indexOf(questionId);
    if (questionIndex < 0) {
      throw new IntentInterviewError(
        "UNKNOWN_QUESTION",
        `알 수 없는 의도 인터뷰 문항입니다: ${String(questionId)}`,
      );
    }

    if (this.state.status === "idle") {
      this.start();
    } else if (this.state.status === "skipped" || this.state.status === "rejected") {
      throw new IntentInterviewError(
        "INVALID_STATE",
        `현재 상태(${this.state.status})에서는 문항에 답할 수 없습니다. start()로 다시 시작하세요.`,
      );
    }

    const normalizedInput: IntentAnswerInput =
      typeof input === "string" ? { text: input } : input;
    const sanitized = sanitizeDeclaredIntentText(
      normalizedInput.text,
      INTENT_INTERVIEW_TEXT_LIMITS.maxAnswerChars,
      this.state.verdict,
    );

    if (Array.from(sanitized.text).length < INTENT_INTERVIEW_TEXT_LIMITS.minAnswerChars) {
      throw new IntentInterviewError(
        "EMPTY_ANSWER",
        `문항(${questionId}) 응답은 최소 ${INTENT_INTERVIEW_TEXT_LIMITS.minAnswerChars}자 이상이어야 합니다. 건너뛰려면 skipQuestion() 또는 skip()을 사용하세요.`,
      );
    }

    const inferredKinds =
      questionId === "success_criteria"
        ? Array.from(
            new Set([
              ...(normalizedInput.conditionKinds ?? []),
              ...inferConditionKindsFromText(sanitized.text),
            ]),
          )
        : [];

    const narrativeMode =
      questionId === "narrative_emphasis"
        ? (normalizedInput.narrativeMode ?? inferNarrativeModeFromText(sanitized.text, this.attempts))
        : null;

    const record: IntentAnswer = Object.freeze({
      questionId,
      text: sanitized.text,
      truncated: sanitized.truncated,
      skipped: false,
      conditionKinds: Object.freeze(inferredKinds),
      narrativeMode,
      provenance: makeIntentProvenance({
        badge: "declared",
        ref: `사용자 선언 의도 인터뷰 응답 (${questionId})`,
        locator: `intent:answer:${questionId}`,
        declaredBy: this.declaredBy,
        declaredAt: normalizedInput.answeredAt ?? this.declaredAt,
      }),
      forbiddenPhraseMatches: sanitized.forbiddenPhraseMatches,
      answeredAt: normalizedInput.answeredAt ?? this.declaredAt,
    });

    const nextAnswers: Readonly<Partial<Record<IntentQuestionId, IntentAnswer>>> = Object.freeze({
      ...this.state.answers,
      [questionId]: record,
    });

    const nextStepIndex = this.computeNextStepIndex(nextAnswers, questionIndex + 1);
    const allResolved = nextStepIndex >= this.state.questions.length;

    const trajectoryAudit = this.verifyTrajectories();

    if (allResolved) {
      const draft = this.synthesizeDraft(nextAnswers, false, null, null);
      this.state = Object.freeze({
        ...this.state,
        status: "draft_ready",
        currentStepIndex: this.state.questions.length,
        answers: nextAnswers,
        draft,
        trajectoryAudit: draft.trajectoryAudit,
        history: Object.freeze([
          ...this.state.history,
          Object.freeze({ status: "draft_ready", action: `answer:${questionId}` }),
        ]),
      });
      return this.state;
    }

    // If re-answering while already in draft_ready/confirmed, rebuild unconfirmed draft
    if (this.state.status === "draft_ready" || this.state.status === "confirmed") {
      const draft = this.synthesizeDraft(nextAnswers, false, null, null);
      this.state = Object.freeze({
        ...this.state,
        status: "draft_ready",
        answers: nextAnswers,
        draft,
        trajectoryAudit: draft.trajectoryAudit,
        history: Object.freeze([
          ...this.state.history,
          Object.freeze({ status: "draft_ready", action: `update_answer:${questionId}` }),
        ]),
      });
      return this.state;
    }

    this.state = Object.freeze({
      ...this.state,
      status: "in_progress",
      currentStepIndex: nextStepIndex,
      answers: nextAnswers,
      trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "in_progress", action: `answer:${questionId}` }),
      ]),
    });
    return this.state;
  }

  /** Convenience method to answer the currently active question in the flow. */
  answerCurrent(input: string | IntentAnswerInput): IntentInterviewState {
    const current = this.getCurrentQuestion();
    if (!current) {
      throw new IntentInterviewError(
        "INVALID_STATE",
        "현재 응답 대기 중인 문항이 없습니다. start()로 시작하거나 이미 생성된 초안을 확인하세요.",
      );
    }
    return this.answer(current.id, input);
  }

  /**
   * Skip an individual question.
   * - Skipping the optional 3rd question (`narrative_emphasis`) after answering the 2 core
   *   questions immediately builds a 2-question composition draft (`status: "draft_ready"`).
   * - Skipping all questions cleanly transitions the interview to `"skipped"`.
   */
  skipQuestion(questionId?: IntentQuestionId): IntentInterviewState {
    if (this.state.status === "idle") {
      this.start();
    }
    if (this.state.status !== "in_progress") {
      throw new IntentInterviewError(
        "INVALID_STATE",
        `현재 상태(${this.state.status})에서는 개별 문항을 건너뛸 수 없습니다.`,
      );
    }

    const targetId = questionId ?? this.getCurrentQuestion()?.id;
    if (!targetId) {
      return this.skip("all_questions_skipped");
    }

    const questionIndex = INTENT_INTERVIEW_QUESTION_IDS.indexOf(targetId);
    if (questionIndex < 0) {
      throw new IntentInterviewError(
        "UNKNOWN_QUESTION",
        `알 수 없는 의도 인터뷰 문항입니다: ${String(targetId)}`,
      );
    }

    const skippedRecord: IntentAnswer = Object.freeze({
      questionId: targetId,
      text: "",
      truncated: false,
      skipped: true,
      conditionKinds: Object.freeze([]),
      narrativeMode: null,
      provenance: makeIntentProvenance({
        badge: "default",
        ref: DEFAULT_INTERVIEW_REF,
        locator: `intent:answer:${targetId}:skipped`,
      }),
      forbiddenPhraseMatches: Object.freeze([]),
      answeredAt: null,
    });

    const nextAnswers: Readonly<Partial<Record<IntentQuestionId, IntentAnswer>>> = Object.freeze({
      ...this.state.answers,
      [targetId]: skippedRecord,
    });

    const nextStepIndex = this.computeNextStepIndex(nextAnswers, questionIndex + 1);
    const allResolved = nextStepIndex >= this.state.questions.length;

    if (allResolved) {
      const hasAnyAnswer = INTENT_INTERVIEW_QUESTION_IDS.some((id) => {
        const ans = nextAnswers[id];
        return Boolean(ans && !ans.skipped && ans.text.trim().length > 0);
      });
      if (!hasAnyAnswer) {
        return this.skip("all_questions_skipped");
      }
      const draft = this.synthesizeDraft(nextAnswers, false, null, null);
      this.state = Object.freeze({
        ...this.state,
        status: "draft_ready",
        currentStepIndex: this.state.questions.length,
        answers: nextAnswers,
        draft,
        trajectoryAudit: draft.trajectoryAudit,
        history: Object.freeze([
          ...this.state.history,
          Object.freeze({ status: "draft_ready", action: `skip_question:${targetId}` }),
        ]),
      });
      return this.state;
    }

    const trajectoryAudit = this.verifyTrajectories();
    this.state = Object.freeze({
      ...this.state,
      status: "in_progress",
      currentStepIndex: nextStepIndex,
      answers: nextAnswers,
      trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "in_progress", action: `skip_question:${targetId}` }),
      ]),
    });
    return this.state;
  }

  /**
   * Finish the interview early (e.g., after answering the 2 core questions without answering
   * the optional 3rd question) and build the `HaloIntentDraft`.
   */
  finishAndBuildDraft(): HaloIntentDraft {
    if (this.state.status === "skipped" || this.state.status === "rejected") {
      throw new IntentInterviewError(
        "INVALID_STATE",
        `현재 상태(${this.state.status})에서는 초안을 생성할 수 없습니다.`,
      );
    }

    const nextAnswers: Record<string, IntentAnswer> = { ...this.state.answers };
    for (const q of this.state.questions) {
      if (!nextAnswers[q.id]) {
        nextAnswers[q.id] = Object.freeze({
          questionId: q.id,
          text: "",
          truncated: false,
          skipped: true,
          conditionKinds: Object.freeze([]),
          narrativeMode: null,
          provenance: makeIntentProvenance({
            badge: "default",
            ref: DEFAULT_INTERVIEW_REF,
            locator: `intent:answer:${q.id}:skipped`,
          }),
          forbiddenPhraseMatches: Object.freeze([]),
          answeredAt: null,
        });
      }
    }

    const frozenAnswers = Object.freeze(
      nextAnswers as Partial<Record<IntentQuestionId, IntentAnswer>>,
    );
    const draft = this.synthesizeDraft(frozenAnswers, false, null, null);

    this.state = Object.freeze({
      ...this.state,
      status: "draft_ready",
      currentStepIndex: this.state.questions.length,
      answers: frozenAnswers,
      draft,
      trajectoryAudit: draft.trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "draft_ready", action: "finish_and_build_draft" }),
      ]),
    });
    return draft;
  }

  /**
   * Refine the drafted question card text before confirming.
   * Re-tags provenance as `declared`, resets confirmation to false, and re-runs V1/V4 audits.
   */
  editDraftQuestionText(questionText: string): HaloIntentDraft {
    if (!this.state.draft) {
      throw new IntentInterviewError("NO_DRAFT", "수정할 구성 초안이 아직 생성되지 않았습니다.");
    }
    const sanitized = sanitizeDeclaredIntentText(
      questionText,
      INTENT_INTERVIEW_TEXT_LIMITS.maxQuestionCardChars,
      this.state.verdict,
    );
    if (Array.from(sanitized.text).length < INTENT_INTERVIEW_TEXT_LIMITS.minAnswerChars) {
      throw new IntentInterviewError(
        "EMPTY_ANSWER",
        `질문 카드 문구는 최소 ${INTENT_INTERVIEW_TEXT_LIMITS.minAnswerChars}자 이상이어야 합니다.`,
      );
    }
    this.customQuestionText = sanitized.text;
    const rebuilt = this.synthesizeDraft(this.state.answers, false, null, null);
    this.state = Object.freeze({
      ...this.state,
      status: "draft_ready",
      draft: rebuilt,
      trajectoryAudit: rebuilt.trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "draft_ready", action: "edit_draft_question" }),
      ]),
    });
    return rebuilt;
  }

  /**
   * Explicitly confirm the agent-estimated composition draft prior to applying to `HaloEditor`.
   *
   * - Blocks confirmation if V1 forbidden overclaiming phrases exist in the question card.
   * - Blocks confirmation if V4 trajectory hash integrity fails.
   */
  confirmDraft(options?: {
    readonly confirmedBy?: string | null;
    readonly confirmedAt?: string | null;
  }): HaloIntentDraft {
    if (!this.state.draft) {
      throw new IntentInterviewError("NO_DRAFT", "확인할 구성 초안이 없습니다.");
    }
    if (this.state.status !== "draft_ready" && this.state.status !== "confirmed") {
      throw new IntentInterviewError(
        "INVALID_STATE",
        `현재 상태(${this.state.status})에서는 초안을 확인할 수 없습니다.`,
      );
    }

    const audited = this.synthesizeDraft(
      this.state.answers,
      true,
      options?.confirmedBy ?? this.declaredBy,
      options?.confirmedAt ?? this.declaredAt,
    );

    if (!audited.trajectoryAudit.valid) {
      throw new IntentInterviewError(
        "TRAJECTORY_HASH_MISMATCH",
        `${INTENT_INTERVIEW_HONESTY_COPY.v4MismatchTitle}: ${audited.trajectoryAudit.mismatchedRunIds.join(", ")}`,
        { mismatchedRunIds: audited.trajectoryAudit.mismatchedRunIds },
      );
    }

    if (audited.audit.forbiddenPhraseMatches.length > 0) {
      throw new IntentInterviewError(
        "FORBIDDEN_PHRASE",
        `V1 정직성 위반: 질문 카드에 금지된 과장 표현(${audited.audit.forbiddenPhraseMatches.join(", ")})이 있어 확정할 수 없습니다. 문구를 수정하세요.`,
        { forbiddenPhraseMatches: audited.audit.forbiddenPhraseMatches },
      );
    }

    if (!audited.audit.valid) {
      throw new IntentInterviewError(
        "INVALID_STATE",
        `구성 초안 검사를 통과하지 못했습니다: ${audited.audit.violations.join("; ")}`,
        { violations: audited.audit.violations },
      );
    }

    this.state = Object.freeze({
      ...this.state,
      status: "confirmed",
      draft: audited,
      trajectoryAudit: audited.trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "confirmed", action: "confirm_draft" }),
      ]),
    });
    return audited;
  }

  /**
   * Reject and discard the generated composition draft with zero mutation to `HaloEditor` (G-03c).
   */
  rejectDraft(reason?: string): IntentInterviewState {
    if (!this.state.draft) {
      throw new IntentInterviewError("NO_DRAFT", "거절할 구성 초안이 없습니다.");
    }
    const trajectoryAudit = this.verifyTrajectories();
    this.state = Object.freeze({
      ...this.state,
      status: "rejected",
      skipReason: reason?.trim() || null,
      draft: null,
      trajectoryAudit,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "rejected", action: "reject_draft" }),
      ]),
    });
    return this.state;
  }

  /**
   * Apply a confirmed `HaloIntentDraft` selectively to a `HaloEditor` instance.
   *
   * Enforces:
   * - Explicit user confirmation (`status === "confirmed"` required; no auto-apply).
   * - V1 honesty: user claim is applied ONLY to `questionText` (labeled `declared`) and
   *   NEVER alters the editor's `verdict` or mandatory locked captions.
   * - V4 separation: verifies SHA-256 trajectory hashes before AND after applying; never mutates
   *   recorded `Frame[]` trajectories.
   * - Single-step reversibility via returned `undoToken`.
   */
  applyToEditor(
    editor: HaloEditor,
    selection: IntentDraftApplySelection = {},
  ): IntentApplyResult {
    const draft = this.state.draft;
    if (!draft) {
      throw new IntentInterviewError("NO_DRAFT", "적용할 구성 초안이 없습니다.");
    }
    if (this.state.status !== "confirmed" || !draft.confirmed) {
      throw new IntentInterviewError(
        "CONFIRMATION_REQUIRED",
        "구성 초안은 [추정] 제안이므로 적용 전에 confirmDraft()로 사용자 확인을 받아야 합니다.",
      );
    }

    const trajectoryAuditBefore = editor.verifyTrajectories();
    if (!trajectoryAuditBefore.valid) {
      throw new IntentInterviewError(
        "TRAJECTORY_HASH_MISMATCH",
        `${INTENT_INTERVIEW_HONESTY_COPY.v4MismatchTitle}: ${trajectoryAuditBefore.mismatchedRunIds.join(", ")}`,
        { mismatchedRunIds: trajectoryAuditBefore.mismatchedRunIds },
      );
    }

    const editorBefore = editor.getState();
    const editorStateBeforeHash = editor.computeCompositionHash();
    const verdictHashBefore = hashJson(editor.getEffectiveVerdict());

    const undoToken: IntentInterviewUndoToken = Object.freeze({
      draftId: draft.draftId,
      previousQuestionText: editorBefore.questionText,
      previousSegmentDurationsS: Object.freeze({
        question: editorBefore.segments.question.durationS,
        attempt: editorBefore.segments.attempt.durationS,
        verdict_reveal: editorBefore.segments.verdict_reveal.durationS,
        end_card: editorBefore.segments.end_card.durationS,
      }),
      previousSegmentCameraPresets: Object.freeze({
        question: editorBefore.segments.question.cameraPresetId,
        attempt: editorBefore.segments.attempt.cameraPresetId,
        verdict_reveal: editorBefore.segments.verdict_reveal.cameraPresetId,
        end_card: editorBefore.segments.end_card.cameraPresetId,
      }),
      previousSelectedAttemptRunIds: Object.freeze([...editorBefore.selectedAttemptRunIds]),
      baselineTrajectoryHashes: editorBefore.baselineTrajectoryHashes,
    });

    const applyQuestionCard = selection.applyQuestionCard ?? true;
    const applySegmentDurations = selection.applySegmentDurations ?? true;
    const applyCameraPresets = selection.applyCameraPresets ?? true;
    const applyAttemptSelection = selection.applyAttemptSelection ?? true;

    const appliedFields: IntentAppliedField[] = [];

    if (applyQuestionCard) {
      editor.setQuestionText(draft.questionCard.questionText);
      appliedFields.push("questionCard");
    }

    if (applySegmentDurations) {
      for (const segId of HALO_SEGMENT_IDS) {
        editor.setSegmentDuration(segId, draft.segments[segId].durationS);
      }
      appliedFields.push("segmentDurations");
    }

    if (applyCameraPresets) {
      let appliedAnyPreset = false;
      for (const segId of HALO_SEGMENT_IDS) {
        const presetId = draft.segments[segId].cameraPresetId;
        if (editor.cameraPresets.getPreset(presetId)) {
          editor.setSegmentCameraPreset(segId, presetId);
          appliedAnyPreset = true;
        }
      }
      if (appliedAnyPreset) {
        appliedFields.push("cameraPresets");
      }
    }

    if (applyAttemptSelection && draft.recommendedAttemptRunIds.length > 0) {
      const editorRunIds = new Set(editor.getState().attempts.map((a) => a.runId));
      const desired = new Set(
        draft.recommendedAttemptRunIds.filter((id) => editorRunIds.has(id)),
      );
      if (desired.size > 0) {
        const currentSelected = new Set(editor.getState().selectedAttemptRunIds);
        for (const runId of editorRunIds) {
          const shouldSelect = desired.has(runId);
          if (currentSelected.has(runId) !== shouldSelect) {
            editor.toggleAttemptSelection(runId);
          }
        }
        appliedFields.push("attemptSelection");
      }
    }

    const trajectoryAuditAfter = editor.verifyTrajectories();
    if (!trajectoryAuditAfter.valid) {
      throw new IntentInterviewError(
        "TRAJECTORY_HASH_MISMATCH",
        `${INTENT_INTERVIEW_HONESTY_COPY.v4MismatchTitle}: ${trajectoryAuditAfter.mismatchedRunIds.join(", ")}`,
        { mismatchedRunIds: trajectoryAuditAfter.mismatchedRunIds },
      );
    }

    const verdictHashAfter = hashJson(editor.getEffectiveVerdict());
    if (verdictHashAfter !== verdictHashBefore) {
      throw new IntentInterviewError(
        "VERDICT_INTEGRITY_ERROR",
        "V1 위반: 의도 인터뷰 적용 전후로 시뮬레이션 판정이 변경되었습니다.",
      );
    }

    const editorStateAfterHash = editor.computeCompositionHash();
    this.state = Object.freeze({
      ...this.state,
      status: "applied",
      appliedCount: this.state.appliedCount + 1,
      trajectoryAudit: trajectoryAuditAfter,
      history: Object.freeze([
        ...this.state.history,
        Object.freeze({ status: "applied", action: "apply_to_editor" }),
      ]),
    });

    return Object.freeze({
      applied: appliedFields.length > 0,
      draftId: draft.draftId,
      appliedFields: Object.freeze(appliedFields),
      editorStateBeforeHash,
      editorStateAfterHash,
      verdictUnchanged: true as const,
      trajectoryAuditBefore,
      trajectoryAuditAfter,
      undoToken,
    });
  }

  /**
   * Revert a previously applied intent draft from `HaloEditor` in a single step,
   * while verifying V4 read-only trajectory integrity.
   */
  undoFromEditor(editor: HaloEditor, undoToken: IntentInterviewUndoToken): HaloEditorState {
    const auditBefore = editor.verifyTrajectories();
    if (!auditBefore.valid) {
      throw new IntentInterviewError(
        "TRAJECTORY_HASH_MISMATCH",
        `${INTENT_INTERVIEW_HONESTY_COPY.v4MismatchTitle}: ${auditBefore.mismatchedRunIds.join(", ")}`,
      );
    }

    editor.setQuestionText(undoToken.previousQuestionText);
    for (const segId of HALO_SEGMENT_IDS) {
      editor.setSegmentDuration(segId, undoToken.previousSegmentDurationsS[segId]);
      const prevCam = undoToken.previousSegmentCameraPresets[segId];
      if (editor.cameraPresets.getPreset(prevCam)) {
        editor.setSegmentCameraPreset(segId, prevCam);
      }
    }

    const desired = new Set(undoToken.previousSelectedAttemptRunIds);
    const currentSelected = new Set(editor.getState().selectedAttemptRunIds);
    for (const attempt of editor.getState().attempts) {
      if (currentSelected.has(attempt.runId) !== desired.has(attempt.runId)) {
        editor.toggleAttemptSelection(attempt.runId);
      }
    }

    const auditAfter = editor.verifyTrajectories();
    if (!auditAfter.valid) {
      throw new IntentInterviewError(
        "TRAJECTORY_HASH_MISMATCH",
        `${INTENT_INTERVIEW_HONESTY_COPY.v4MismatchTitle}: ${auditAfter.mismatchedRunIds.join(", ")}`,
      );
    }

    if (this.state.draft && this.state.status === "applied") {
      this.state = Object.freeze({
        ...this.state,
        status: "confirmed",
        trajectoryAudit: auditAfter,
        history: Object.freeze([
          ...this.state.history,
          Object.freeze({ status: "confirmed", action: "undo_from_editor" }),
        ]),
      });
    }

    return editor.getState();
  }

  /** Re-verify V4 read-only SHA-256 trajectory hashes against constructor baseline. */
  verifyTrajectories(): HaloTrajectoryAudit {
    return computeTrajectoryAuditReadOnly(
      this.attempts,
      this.baselineTrajectoryHashes,
      this.currentPlatform,
    );
  }

  /** Export a deterministic, serializable snapshot (D7: presentation-only, zero survey/telemetry). */
  toSnapshot(): IntentInterviewSnapshot {
    const audit = this.verifyTrajectories();
    return Object.freeze({
      schemaVersion: INTENT_INTERVIEW_SCHEMA_VERSION,
      status: this.state.status,
      projectName: this.state.projectName,
      planet: this.state.planet,
      skipped: this.state.skipped,
      skipReason: this.state.skipReason,
      answers: this.state.answers,
      draftHash: this.state.draft?.draftHash ?? null,
      confirmed: Boolean(this.state.draft?.confirmed),
      trajectoryCheckedAtHash: audit.checkedAtHash,
    });
  }

  /** Compute a deterministic SHA-256 digest of the current interview snapshot. */
  computeInterviewHash(): Sha256Digest {
    return hashJson(this.toSnapshot());
  }

  private computeNextStepIndex(
    answers: Readonly<Partial<Record<IntentQuestionId, IntentAnswer>>>,
    startIndex: number,
  ): number {
    for (let i = Math.max(0, startIndex); i < this.state.questions.length; i += 1) {
      const id = this.state.questions[i]!.id;
      if (!answers[id]) return i;
    }
    for (let i = 0; i < this.state.questions.length; i += 1) {
      const id = this.state.questions[i]!.id;
      if (!answers[id]) return i;
    }
    return this.state.questions.length;
  }

  private synthesizeDraft(
    answers: Readonly<Partial<Record<IntentQuestionId, IntentAnswer>>>,
    confirmed: boolean,
    confirmedBy: string | null,
    confirmedAt: string | null,
  ): HaloIntentDraft {
    return buildHaloIntentDraft({
      projectName: this.state.projectName,
      planet: this.state.planet,
      answers,
      attempts: this.attempts,
      verdict: this.state.verdict,
      baselineTrajectoryHashes: this.baselineTrajectoryHashes,
      currentPlatform: this.currentPlatform,
      declaredBy: this.declaredBy,
      declaredAt: this.declaredAt,
      customQuestionText: this.customQuestionText,
      confirmed,
      confirmedBy,
      confirmedAt,
    });
  }
}
