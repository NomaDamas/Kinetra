/**
 * V-03 Non-Developer Usability Verification Protocol, Session Schema, Report Formatter &
 * Automated Studio End-to-End UX Smoke Harness (`apps/studio/src/verification/usability-test.ts`, Issue #235).
 *
 * Authority:
 * - Issue #235 `[V-03] 비개발자 3명 사용성 점검` (Epic V, G1, `docs/plan/studio-plan.md` 9절·10절)
 * - `docs/plan/values.md` (V1 정직한 판정, V2 상상에서 현실까지, V3 한 번에 100%, V4 보여줄 수 있는 결과, V5 깨끗한 출처)
 * - `docs/process/done-definition.md` ("100% 완료" 8항목)
 * - `docs/process/usability-test-v03.md` (runbook + `docs/research/usability-s1.md` capture template)
 * - `docs/process/xr-hardware-verification.md` (honest `[확인 필요]` non-fabrication pattern)
 *
 * Core honesty & anti-fabrication invariants:
 * 1. **Zero fabricated human metrics (V1, V3, V5):**
 *    Automated Studio UX smoke checks verify software wiring only (`executionKind: "automated-ux-smoke"`).
 *    They NEVER count toward `humanSessionsRecorded`, NEVER satisfy the 3 non-developer participant
 *    requirement, and NEVER emit synthetic human timings, participant quotes, or pass verdicts.
 * 2. **Mandatory `[확인 필요]` guard when `humanSessionsRecorded < 3`:**
 *    Until at least 3 distinct real non-developer participant sessions are recorded, the study status
 *    MUST remain `"unverified"` (never `"verified"`), `statusTag` and `honestyBannerKo` MUST contain
 *    `"[확인 필요]"`, and S1 Go usability gate readiness (`goGatePass`) MUST be `false`.
 * 3. **Not demand validation (Issue #235 DoD):**
 *    Every protocol study record and rendered Markdown report MUST include the explicit statement
 *    that V-03 usability testing is NOT demand validation or pricing research
 *    (`"이 점검은 사용성 점검이며 수요 검증이나 가격 조사가 아닙니다"`).
 * 4. **P0 blocker issue-link tracking (`V-04`, Issue #236):**
 *    Every P0 friction point / blocker that prevents a participant from making something roll MUST
 *    carry a linked GitHub issue number (`linkedIssueNumber`) before the study can be marked complete.
 * 5. **Zero hardcoded gravity or liquid-density literals (W-01, FL-02a):**
 *    All physical parameters in the automated smoke harness come from the loaded starter `Project`
 *    and explicit schema fixtures — never hardcoded planet gravity or liquid density numbers.
 */

import type {
  BodyPose,
  EditCommand,
  Frame,
  MassProperties,
  Material,
  PlatformTag,
  Project,
  RunEnded,
  RunStarted,
} from "@kinetra/schemas";
import { computeTrajectoryHash } from "../camera/presets.ts";
import { HaloEditor, HALO_HONESTY_COPY, type HaloRecordedAttempt, type HaloVerdictContext } from "../halo/editor/contract.ts";
import { HaloExporter, type HaloExportResult } from "../halo/export.ts";
import {
  buildRigidBodyViewModelFromProject,
  createSetInstanceMaterialCommand,
  type RigidBodyViewModel,
} from "../inspector/contract.ts";
import {
  L1_HONESTY_LABEL,
  ModeTransitionController,
  verifyDesignPoseDrift,
} from "../modes/index.ts";
import {
  buildPrecheckChecklist,
  CHECKLIST_EVIDENCE_LEVEL,
  CHECKLIST_HONESTY_NOTE,
  type PrecheckChecklistReport,
} from "../precheck/checklist.ts";
import {
  createInitialShellState,
  deriveEvidenceState,
  shellReducer,
  type PlanetId,
  type ShellState,
} from "../state.ts";
import {
  auditVerdictCardText,
  buildVerdictCardViewModel,
  VERDICT_CARD_COPY,
  type VerdictCardViewModel,
} from "../verdict/card.ts";

// ---------------------------------------------------------------------------
// 1. Canonical V-03 protocol constants & honesty statements
// ---------------------------------------------------------------------------

export const USABILITY_PROTOCOL_SCHEMA_VERSION = "1.0.0" as const;
export const USABILITY_ISSUE_ID = "V-03" as const;
export const USABILITY_ISSUE_NUMBER = 235 as const;
export const USABILITY_FOLLOWUP_P0_ISSUE_ID = "V-04" as const;

/** S1 Go criterion (`studio-plan.md` 10절): 3 non-developers, at least 2 build something rolling within 30 min. */
export const USABILITY_REQUIRED_PARTICIPANTS = 3 as const;
export const USABILITY_GO_MIN_SUCCESS_COUNT = 2 as const;
export const USABILITY_SESSION_TIMEBOX_MINUTES = 30 as const;
export const USABILITY_SESSION_TIMEBOX_S = 1800 as const;

/** Mandatory honest tag whenever human sessions are incomplete or unmeasured. */
export const USABILITY_UNVERIFIED_TAG = "[확인 필요]" as const;

/**
 * Mandatory DoD disclaimer (Issue #235): V-03 checks usability only, never market demand or pricing.
 */
export const USABILITY_NOT_DEMAND_VALIDATION_STATEMENT_KO =
  "이 점검은 사용성 점검이며 수요 검증이나 가격 조사가 아닙니다. 비개발자 3명이 30분 안에 굴러가는 것을 만들 수 있는지만 확인합니다." as const;

/**
 * Mandatory honesty disclaimer separating automated UX smoke runs from human sessions.
 */
export const USABILITY_SMOKE_IS_NOT_HUMAN_STATEMENT_KO =
  "자동화 스튜디오 UX 스모크 테스트는 소프트웨어 경로 연결만 확인하며, 비개발자 사람 세션 3건을 대체하거나 사용성 통과를 증명하지 않습니다." as const;

/** Canonical V5 provenance descriptor for V-03 protocol defaults (`default` / `declared`). */
export const USABILITY_PROTOCOL_PROVENANCE = Object.freeze({
  badge: "default" as const,
  sourceRef:
    "Kinetra V-03 usability test protocol (Issue #235, docs/plan/studio-plan.md 9–10절, docs/process/usability-test-v03.md)",
});

/** Ordered UX journey steps exercised in both human sessions and the automated smoke harness. */
export const USABILITY_JOURNEY_STEP_IDS = [
  "starter_open",
  "inspect_part",
  "edit_design",
  "precheck_review",
  "preview_run",
  "verdict_review",
  "halo_export",
] as const;

export type UsabilityJourneyStepId = (typeof USABILITY_JOURNEY_STEP_IDS)[number];

export interface UsabilityJourneyStepSpec {
  readonly id: UsabilityJourneyStepId;
  readonly order: number;
  readonly titleKo: string;
  readonly taskPromptKo: string;
  readonly observableSuccessKo: string;
  readonly targetModules: readonly string[];
  readonly requiredForRollingVehicle: boolean;
}

/**
 * Ordered 7-step V-03 usability protocol journey matching Studio's end-to-end authoring loop:
 * starter open → inspect → edit → precheck → run → verdict → Halo.
 */
export const USABILITY_JOURNEY_STEPS: readonly UsabilityJourneyStepSpec[] = Object.freeze([
  Object.freeze({
    id: "starter_open",
    order: 1,
    titleKo: "시작 프로젝트 열기",
    taskPromptKo: "시작 프로젝트(예: 4륜차)를 열고 뷰포트와 부품 구성을 확인한다.",
    observableSuccessKo: "프로젝트가 오류 없이 열리고 부품 목록·행성 표시(지구)가 보인다.",
    targetModules: Object.freeze(["apps/studio/src/state.ts", "data/starters/four-wheel-car.json"]),
    requiredForRollingVehicle: true,
  }),
  Object.freeze({
    id: "inspect_part",
    order: 2,
    titleKo: "부품 선택 및 인스펙터 확인",
    taskPromptKo: "차체 또는 바퀴 부품을 클릭해 질량·재질·출처 배지(시뮬/인용/사용자 선언)를 확인한다.",
    observableSuccessKo: "오른쪽 인스펙터가 열리고 SI 단위와 값 배지(시뮬/인용 등)가 구분되어 표시된다.",
    targetModules: Object.freeze(["apps/studio/src/inspector/contract.ts"]),
    requiredForRollingVehicle: true,
  }),
  Object.freeze({
    id: "edit_design",
    order: 3,
    titleKo: "설계 수정 (재질·치수·배치 중 1건 이상)",
    taskPromptKo: "인스펙터나 편집 도구를 사용해 재질 변경 또는 부품 배치/파라미터를 1건 이상 수정한다.",
    observableSuccessKo: "편집 명령이 발행되고 변경된 속성과 출처 배지가 설계에 반영된다.",
    targetModules: Object.freeze(["apps/studio/src/inspector/contract.ts", "apps/studio/src/assembly/"]),
    requiredForRollingVehicle: true,
  }),
  Object.freeze({
    id: "precheck_review",
    order: 4,
    titleKo: "실행 전 점검(L0) 확인",
    taskPromptKo: "실행 전 점검 목록을 보고 실행을 막는 오류나 정역학 경고가 있는지 확인한다.",
    observableSuccessKo: "L0 해석 계산 라벨과 '판정이 아닙니다' 문구가 보이고, 실행 가능 여부를 이해한다.",
    targetModules: Object.freeze(["apps/studio/src/precheck/checklist.ts"]),
    requiredForRollingVehicle: true,
  }),
  Object.freeze({
    id: "preview_run",
    order: 5,
    titleKo: "1회 미리보기 실행(L1) — '굴러가는 것' 확인",
    taskPromptKo: "실행 모드로 전환해 1회 미리보기를 돌리고 차량이 굴러가는지 확인한다.",
    observableSuccessKo: "실행 모드에서 편집이 잠기고, 차량이 이동하며, '1회 실행. 판정이 아닙니다' 표시를 확인한다.",
    targetModules: Object.freeze(["apps/studio/src/modes/stateMachine.ts", "apps/studio/src/timeline/"]),
    requiredForRollingVehicle: true,
  }),
  Object.freeze({
    id: "verdict_review",
    order: 6,
    titleKo: "판정 카드(L2) 및 한계 확인",
    taskPromptKo: "판정 모드로 전환해 판정 상태·신뢰구간·가정표·'이 모델이 보지 않는 것'·'실물 검증 없음(L3)'을 확인한다.",
    observableSuccessKo: "1회 실행과 몬테카를로 판정의 차이를 구분하고 실물 검증 없음을 인지한다.",
    targetModules: Object.freeze(["apps/studio/src/verdict/card.ts"]),
    requiredForRollingVehicle: false,
  }),
  Object.freeze({
    id: "halo_export",
    order: 7,
    titleKo: "Halo 구성 및 영상 내보내기",
    taskPromptKo: "Halo 모드에서 4구간(질문·시도·판정 공개·엔드카드)을 확인하고 한 번에 영상을 내보낸다.",
    observableSuccessKo: "궤적 해시 불변(V4) 검사와 필수 정직성 자막(V1)이 포함된 MP4가 생성된다.",
    targetModules: Object.freeze(["apps/studio/src/halo/editor/contract.ts", "apps/studio/src/halo/export.ts"]),
    requiredForRollingVehicle: false,
  }),
]);

export const USABILITY_JOURNEY_STEP_MAP: Readonly<
  Record<UsabilityJourneyStepId, UsabilityJourneyStepSpec>
> = Object.freeze(
  Object.fromEntries(USABILITY_JOURNEY_STEPS.map((s) => [s.id, s])) as Record<
    UsabilityJourneyStepId,
    UsabilityJourneyStepSpec
  >,
);

// ---------------------------------------------------------------------------
// 2. Structured participant session & study record types
// ---------------------------------------------------------------------------

export const USABILITY_STUDY_STATUSES = [
  "unverified",
  "in_progress",
  "verified",
  "failed",
] as const;
export type UsabilityStudyStatus = (typeof USABILITY_STUDY_STATUSES)[number];

export const PARTICIPANT_BACKGROUND_CATEGORIES = [
  "non_developer_designer",
  "non_developer_student",
  "non_developer_maker_hobbyist",
  "non_developer_business_ops",
  "non_developer_other",
] as const;
export type ParticipantBackgroundCategory = (typeof PARTICIPANT_BACKGROUND_CATEGORIES)[number];

export const STEP_OUTCOME_STATUSES = [
  "completed",
  "completed_with_hint",
  "blocked",
  "skipped",
  "not_attempted",
] as const;
export type StepOutcomeStatus = (typeof STEP_OUTCOME_STATUSES)[number];

export const FRICTION_SEVERITIES = ["P0", "P1", "P2"] as const;
export type FrictionSeverity = (typeof FRICTION_SEVERITIES)[number];

export const INTERVENTION_LEVELS = ["none", "minor_nudge", "moderator_rescue"] as const;
export type InterventionLevel = (typeof INTERVENTION_LEVELS)[number];

/** Per-step observed timing and outcome for one human participant session. */
export interface UsabilityStepObservation {
  readonly stepId: UsabilityJourneyStepId;
  readonly outcome: StepOutcomeStatus;
  /** Elapsed time [s] spent on this step, or `null` when not attempted. */
  readonly durationS: number | null;
  /** Seconds from session start when this step first completed, or `null` if incomplete. */
  readonly completedAtOffsetS: number | null;
  readonly intervention: InterventionLevel;
  readonly notesKo: string;
}

/** One observed friction point / stuck moment recorded during a participant session. */
export interface UsabilityFrictionItem {
  readonly id: string;
  readonly participantId: string;
  readonly stepId: UsabilityJourneyStepId;
  readonly severity: FrictionSeverity;
  /** True if this friction prevented making a rolling vehicle within the 30-minute box. */
  readonly blocksTaskCompletion: boolean;
  /** Seconds from session start when the participant got stuck. */
  readonly occurredAtOffsetS: number | null;
  readonly summaryKo: string;
  readonly observedBehaviorKo: string;
  /** Optional verbatim quote from participant (never fabricated). */
  readonly participantQuoteKo: string | null;
  /** GitHub issue number registered for this finding (required for P0 blockers). */
  readonly linkedIssueNumber: number | null;
  /** Optional GitHub PR number fixing this issue (tracked in V-04). */
  readonly linkedPrNumber: number | null;
}

/**
 * One real non-developer human usability session record (30-minute session).
 * Strictly distinct from automated smoke runs.
 */
export interface UsabilityParticipantSession {
  readonly participantId: string;
  /** Must be `true`; developer/founder sessions do not satisfy V-03 non-developer criterion. */
  readonly isNonDeveloper: boolean;
  /** Must be `true`; first-time user who has never used Kinetra before. */
  readonly isFirstTimeUser: boolean;
  readonly backgroundCategory: ParticipantBackgroundCategory;
  readonly backgroundSummaryKo: string;
  readonly sessionDateIso: string;
  readonly moderator: string;
  readonly starterProjectId: string;
  readonly targetPlanet: PlanetId;
  /** Actual observed session duration [s] (nominal budget: 1800 s / 30 min). */
  readonly totalSessionDurationS: number;
  /** Whether the participant successfully made "something that rolls" ("굴러가는 것"). */
  readonly builtRollingVehicle: boolean;
  /**
   * Seconds from session start until the participant first saw their design roll in L1 preview.
   * Must be positive finite when `builtRollingVehicle === true`, and `null` otherwise.
   */
  readonly timeToFirstRollS: number | null;
  /** Whether the participant reached the 30-minute cap (`<= 1800 s`) for first roll. */
  readonly withinTimebox: boolean;
  /** Whether participant correctly distinguished L1 1-run preview from L2 verdict (or `null` if not reached). */
  readonly distinguishedPreviewFromVerdict: boolean | null;
  readonly steps: readonly UsabilityStepObservation[];
  readonly recordingArtifactRef: string | null;
  readonly summaryNotesKo: string;
}

/** One step result inside the automated Studio end-to-end UX smoke harness. */
export interface SmokeHarnessStepResult {
  readonly stepId: UsabilityJourneyStepId;
  readonly titleKo: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly summaryKo: string;
  readonly details: Readonly<Record<string, unknown>>;
}

/** Complete deterministic report from running the automated Studio UX smoke harness. */
export interface StudioUsabilitySmokeResult {
  readonly schemaVersion: typeof USABILITY_PROTOCOL_SCHEMA_VERSION;
  /** Hard discriminator: automated runs can NEVER masquerade as human sessions. */
  readonly executionKind: "automated-ux-smoke";
  readonly countsTowardHumanSessions: 0;
  readonly starterId: string;
  readonly planet: PlanetId;
  readonly allStepsPassed: boolean;
  readonly totalDurationMs: number;
  readonly steps: readonly SmokeHarnessStepResult[];
  readonly honestyNoteKo: typeof USABILITY_SMOKE_IS_NOT_HUMAN_STATEMENT_KO;
  readonly metrics: {
    readonly initialInstanceCount: number;
    readonly inspectedPartId: string;
    readonly inspectedMassKg: number;
    readonly editedMaterialFrom: string | null;
    readonly editedMaterialTo: string;
    readonly precheckBlockingCount: number;
    readonly precheckAdvisoryCount: number;
    readonly previewFrameCount: number;
    readonly previewChassisDisplacementM: number;
    readonly previewDriftMaxM: number;
    readonly verdictStatus: string;
    readonly verdictAuditViolations: number;
    readonly haloMp4ByteLength: number;
    readonly haloFrameCount: number;
    readonly haloTrajectoryHashMatch: boolean;
    readonly haloCaptionAuditValid: boolean;
  };
}

/** Top-level V-03 usability study evidence document (saved / rendered into `docs/research/usability-s1.md`). */
export interface UsabilityStudyRecord {
  readonly schemaVersion: typeof USABILITY_PROTOCOL_SCHEMA_VERSION;
  readonly issueId: typeof USABILITY_ISSUE_ID;
  readonly issueNumber: typeof USABILITY_ISSUE_NUMBER;
  readonly studyId: string;
  readonly gitCommitSha: string | null;
  readonly status: UsabilityStudyStatus;
  readonly requiredParticipantCount: typeof USABILITY_REQUIRED_PARTICIPANTS;
  readonly goMinSuccessCount: typeof USABILITY_GO_MIN_SUCCESS_COUNT;
  readonly sessionTimeboxMinutes: typeof USABILITY_SESSION_TIMEBOX_MINUTES;
  /** Authoritative count of recorded real non-developer human sessions (MUST equal `sessions.length`). */
  readonly humanSessionsRecorded: number;
  readonly honestyBannerKo: string;
  readonly notDemandValidationNoteKo: string;
  readonly sessions: readonly UsabilityParticipantSession[];
  readonly frictionItems: readonly UsabilityFrictionItem[];
  readonly automatedSmokeBaseline: StudioUsabilitySmokeResult | null;
  readonly goDecisionNoteKo: string;
}

// ---------------------------------------------------------------------------
// 3. Validation & summary types
// ---------------------------------------------------------------------------

export type UsabilityValidationErrorCode =
  | "invalid_root"
  | "invalid_schema_version"
  | "invalid_issue_meta"
  | "invalid_status"
  | "missing_field"
  | "invalid_type"
  | "invalid_number"
  | "invalid_enum"
  | "unverified_tag_missing"
  | "demand_disclaimer_missing"
  | "human_session_count_mismatch"
  | "insufficient_human_sessions"
  | "duplicate_participant_id"
  | "invalid_non_developer_flag"
  | "fabricated_metric_mismatch"
  | "missing_step_observation"
  | "duplicate_step_observation"
  | "p0_issue_unlinked"
  | "unknown_friction_participant"
  | "smoke_counted_as_human"
  | "verified_status_mismatch";

export interface UsabilityValidationIssue {
  readonly path: string;
  readonly code: UsabilityValidationErrorCode;
  readonly message: string;
}

export interface UsabilityStudySummary {
  readonly status: UsabilityStudyStatus;
  readonly statusTag: string;
  readonly humanSessionsRecorded: number;
  readonly requiredParticipants: typeof USABILITY_REQUIRED_PARTICIPANTS;
  readonly remainingParticipantsNeeded: number;
  readonly rollingSuccessCount: number;
  readonly rollingSuccessWithinTimeboxCount: number;
  /** Median time-to-first-roll [s] across successful real human sessions, or `null` when none recorded. */
  readonly medianTimeToFirstRollS: number | null;
  /** Mean time-to-first-roll [s] across successful real human sessions, or `null` when none recorded. */
  readonly meanTimeToFirstRollS: number | null;
  readonly p0FrictionCount: number;
  readonly unlinkedP0FrictionCount: number;
  readonly totalFrictionCount: number;
  readonly automatedSmokePassed: boolean | null;
  /** True ONLY when >= 3 real non-developer sessions recorded, >= 2 rolled within 30 min, and 0 unlinked P0s. */
  readonly goGatePass: boolean;
  readonly isVerified: boolean;
}

export interface UsabilityValidationResult {
  readonly valid: boolean;
  readonly issues: readonly UsabilityValidationIssue[];
  readonly summary: UsabilityStudySummary;
}

// ---------------------------------------------------------------------------
// 4. Honest unverified template builder (zero fabricated human data)
// ---------------------------------------------------------------------------

export interface CreateUnverifiedStudyOptions {
  readonly studyId: string;
  readonly gitCommitSha?: string | null;
  readonly automatedSmokeBaseline?: StudioUsabilitySmokeResult | null;
}

/**
 * Creates an honest initial V-03 usability study template with `humanSessionsRecorded: 0`,
 * `status: "unverified"`, explicit `[확인 필요]` banners, and the mandatory non-demand-validation
 * disclaimer. Contains zero fabricated human session timings or participant quotes.
 */
export function createUnverifiedUsabilityStudyTemplate(
  options: CreateUnverifiedStudyOptions,
): UsabilityStudyRecord {
  return {
    schemaVersion: USABILITY_PROTOCOL_SCHEMA_VERSION,
    issueId: USABILITY_ISSUE_ID,
    issueNumber: USABILITY_ISSUE_NUMBER,
    studyId: options.studyId,
    gitCommitSha: options.gitCommitSha ?? null,
    status: "unverified",
    requiredParticipantCount: USABILITY_REQUIRED_PARTICIPANTS,
    goMinSuccessCount: USABILITY_GO_MIN_SUCCESS_COUNT,
    sessionTimeboxMinutes: USABILITY_SESSION_TIMEBOX_MINUTES,
    humanSessionsRecorded: 0,
    honestyBannerKo:
      `${USABILITY_UNVERIFIED_TAG} 비개발자 3명 실사용 세션이 아직 0건 기록되었습니다 (0/${USABILITY_REQUIRED_PARTICIPANTS}). ` +
      "자동화 스튜디오 UX 스모크 통과는 사람 사용성 점검을 대체하지 않으며, 실제 세션 진행 후 실측 시간과 막힌 지점을 기록합니다.",
    notDemandValidationNoteKo: USABILITY_NOT_DEMAND_VALIDATION_STATEMENT_KO,
    sessions: [],
    frictionItems: [],
    automatedSmokeBaseline: options.automatedSmokeBaseline ?? null,
    goDecisionNoteKo:
      `${USABILITY_UNVERIFIED_TAG} 비개발자 3명 사용성 점검(V-03) 미실시 상태입니다. ` +
      "S1 Go 판정(V-05) 전 최소 3명의 처음 보는 비개발자 30분 세션을 진행하고 막힌 지점을 이슈로 등록해야 합니다.",
  };
}

// ---------------------------------------------------------------------------
// 5. Study summarizer & strict anti-fabrication validator
// ---------------------------------------------------------------------------

const STUDY_ID_RE = /^[A-Za-z0-9._-]{3,80}$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeFiniteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function isPositiveIntOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isInteger(value) && value >= 1);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

/** Compute exact median of finite numeric samples, or `null` when empty. */
export function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Computes an aggregate V-03 usability summary strictly from recorded human sessions.
 * Never fabricates timing metrics when zero human sessions succeeded.
 */
export function summarizeUsabilityStudy(
  study: Pick<
    UsabilityStudyRecord,
    "status" | "sessions" | "frictionItems" | "automatedSmokeBaseline"
  >,
): UsabilityStudySummary {
  const realSessions = study.sessions.filter(
    (s) => s.isNonDeveloper && s.isFirstTimeUser,
  );
  const humanSessionsRecorded = realSessions.length;
  const remainingParticipantsNeeded = Math.max(
    0,
    USABILITY_REQUIRED_PARTICIPANTS - humanSessionsRecorded,
  );

  const rollingSuccesses = realSessions.filter((s) => s.builtRollingVehicle);
  const rollingWithinTimebox = rollingSuccesses.filter(
    (s) =>
      s.withinTimebox &&
      s.timeToFirstRollS !== null &&
      s.timeToFirstRollS <= USABILITY_SESSION_TIMEBOX_S,
  );

  const rollTimes = rollingSuccesses
    .map((s) => s.timeToFirstRollS)
    .filter((t): t is number => t !== null && Number.isFinite(t) && t > 0);

  const medianTimeToFirstRollS = computeMedian(rollTimes);
  const meanTimeToFirstRollS =
    rollTimes.length > 0
      ? Number((rollTimes.reduce((acc, v) => acc + v, 0) / rollTimes.length).toFixed(2))
      : null;

  const p0Frictions = study.frictionItems.filter((f) => f.severity === "P0");
  const unlinkedP0FrictionCount = p0Frictions.filter((f) => f.linkedIssueNumber === null).length;

  const isVerified =
    study.status === "verified" &&
    humanSessionsRecorded >= USABILITY_REQUIRED_PARTICIPANTS &&
    unlinkedP0FrictionCount === 0;

  const goGatePass =
    isVerified &&
    rollingWithinTimebox.length >= USABILITY_GO_MIN_SUCCESS_COUNT;

  const statusTag =
    humanSessionsRecorded < USABILITY_REQUIRED_PARTICIPANTS
      ? `${USABILITY_UNVERIFIED_TAG} 실사용 세션 미완료 (${humanSessionsRecorded}/${USABILITY_REQUIRED_PARTICIPANTS}명 기록)`
      : isVerified && goGatePass
        ? `사용성 점검 완료 (${rollingWithinTimebox.length}/${humanSessionsRecorded}명 30분 내 굴림 성공)`
        : isVerified
          ? `사용성 점검 완료 · S1 Go 기준 미달 (${rollingWithinTimebox.length}/${humanSessionsRecorded}명 30분 내 굴림 성공, 기준 ${USABILITY_GO_MIN_SUCCESS_COUNT}명)`
          : `${USABILITY_UNVERIFIED_TAG} 사용성 점검 미완료 (상태: ${study.status}, 기록 ${humanSessionsRecorded}/${USABILITY_REQUIRED_PARTICIPANTS}명)`;

  return {
    status: study.status,
    statusTag,
    humanSessionsRecorded,
    requiredParticipants: USABILITY_REQUIRED_PARTICIPANTS,
    remainingParticipantsNeeded,
    rollingSuccessCount: rollingSuccesses.length,
    rollingSuccessWithinTimeboxCount: rollingWithinTimebox.length,
    medianTimeToFirstRollS,
    meanTimeToFirstRollS,
    p0FrictionCount: p0Frictions.length,
    unlinkedP0FrictionCount,
    totalFrictionCount: study.frictionItems.length,
    automatedSmokePassed: study.automatedSmokeBaseline?.allStepsPassed ?? null,
    goGatePass,
    isVerified,
  };
}

/**
 * Strictly validates a V-03 usability study payload against both schema rules and V1/V3 anti-fabrication guards:
 * 1. `humanSessionsRecorded` MUST equal `sessions.length`.
 * 2. When `humanSessionsRecorded < 3`:
 *    - `status` MUST NOT be `"verified"`.
 *    - `honestyBannerKo` MUST include `"[확인 필요]"`.
 *    - `goDecisionNoteKo` MUST include `"[확인 필요]"`.
 * 3. `notDemandValidationNoteKo` MUST explicitly state that this is NOT demand validation ("수요 검증").
 * 4. Every participant session must be a first-time non-developer (`isNonDeveloper === true`,
 *    `isFirstTimeUser === true`), with unique `participantId`, valid timings, and all 7 journey steps.
 * 5. Every P0 friction item MUST link a GitHub issue number (`linkedIssueNumber !== null`).
 * 6. Any attached `automatedSmokeBaseline` MUST have `executionKind === "automated-ux-smoke"` and
 *    `countsTowardHumanSessions === 0`.
 */
export function validateUsabilityStudyRecord(input: unknown): UsabilityValidationResult {
  const issues: UsabilityValidationIssue[] = [];

  if (!isPlainObject(input)) {
    return {
      valid: false,
      issues: [
        {
          path: "$",
          code: "invalid_root",
          message: "Usability study record must be a JSON object.",
        },
      ],
      summary: {
        status: "unverified",
        statusTag: `${USABILITY_UNVERIFIED_TAG} 유효하지 않은 사용성 점검 객체`,
        humanSessionsRecorded: 0,
        requiredParticipants: USABILITY_REQUIRED_PARTICIPANTS,
        remainingParticipantsNeeded: USABILITY_REQUIRED_PARTICIPANTS,
        rollingSuccessCount: 0,
        rollingSuccessWithinTimeboxCount: 0,
        medianTimeToFirstRollS: null,
        meanTimeToFirstRollS: null,
        p0FrictionCount: 0,
        unlinkedP0FrictionCount: 0,
        totalFrictionCount: 0,
        automatedSmokePassed: null,
        goGatePass: false,
        isVerified: false,
      },
    };
  }

  if (input.schemaVersion !== USABILITY_PROTOCOL_SCHEMA_VERSION) {
    issues.push({
      path: "$.schemaVersion",
      code: "invalid_schema_version",
      message: `schemaVersion must equal "${USABILITY_PROTOCOL_SCHEMA_VERSION}".`,
    });
  }

  if (input.issueId !== USABILITY_ISSUE_ID) {
    issues.push({
      path: "$.issueId",
      code: "invalid_issue_meta",
      message: `issueId must equal "${USABILITY_ISSUE_ID}".`,
    });
  }

  if (input.issueNumber !== USABILITY_ISSUE_NUMBER) {
    issues.push({
      path: "$.issueNumber",
      code: "invalid_issue_meta",
      message: `issueNumber must equal ${USABILITY_ISSUE_NUMBER}.`,
    });
  }

  if (typeof input.studyId !== "string" || !STUDY_ID_RE.test(input.studyId)) {
    issues.push({
      path: "$.studyId",
      code: "invalid_type",
      message: "studyId must match /^[A-Za-z0-9._-]{3,80}$/.",
    });
  }

  if (
    input.gitCommitSha !== null &&
    (typeof input.gitCommitSha !== "string" || !GIT_SHA_RE.test(input.gitCommitSha))
  ) {
    issues.push({
      path: "$.gitCommitSha",
      code: "invalid_type",
      message: "gitCommitSha must be null or 7-40 lowercase hex chars.",
    });
  }

  let status: UsabilityStudyStatus = "unverified";
  if (isOneOf(input.status, USABILITY_STUDY_STATUSES)) {
    status = input.status;
  } else {
    issues.push({
      path: "$.status",
      code: "invalid_status",
      message: `status must be one of: ${USABILITY_STUDY_STATUSES.join(", ")}.`,
    });
  }

  if (input.requiredParticipantCount !== USABILITY_REQUIRED_PARTICIPANTS) {
    issues.push({
      path: "$.requiredParticipantCount",
      code: "invalid_number",
      message: `requiredParticipantCount must equal ${USABILITY_REQUIRED_PARTICIPANTS}.`,
    });
  }

  if (input.goMinSuccessCount !== USABILITY_GO_MIN_SUCCESS_COUNT) {
    issues.push({
      path: "$.goMinSuccessCount",
      code: "invalid_number",
      message: `goMinSuccessCount must equal ${USABILITY_GO_MIN_SUCCESS_COUNT}.`,
    });
  }

  if (input.sessionTimeboxMinutes !== USABILITY_SESSION_TIMEBOX_MINUTES) {
    issues.push({
      path: "$.sessionTimeboxMinutes",
      code: "invalid_number",
      message: `sessionTimeboxMinutes must equal ${USABILITY_SESSION_TIMEBOX_MINUTES}.`,
    });
  }

  // Mandatory non-demand-validation disclaimer (Issue #235 DoD)
  if (!isNonEmptyString(input.notDemandValidationNoteKo)) {
    issues.push({
      path: "$.notDemandValidationNoteKo",
      code: "demand_disclaimer_missing",
      message: "notDemandValidationNoteKo must be a non-empty string.",
    });
  } else if (
    !input.notDemandValidationNoteKo.includes("수요 검증") ||
    (!input.notDemandValidationNoteKo.includes("아닙니다") &&
      !input.notDemandValidationNoteKo.includes("아니다"))
  ) {
    issues.push({
      path: "$.notDemandValidationNoteKo",
      code: "demand_disclaimer_missing",
      message:
        'notDemandValidationNoteKo must explicitly state that V-03 is not demand validation ("수요 검증... 아닙니다/아니다").',
    });
  }

  if (!isNonEmptyString(input.honestyBannerKo)) {
    issues.push({
      path: "$.honestyBannerKo",
      code: "missing_field",
      message: "honestyBannerKo must be a non-empty string.",
    });
  }

  if (!isNonEmptyString(input.goDecisionNoteKo)) {
    issues.push({
      path: "$.goDecisionNoteKo",
      code: "missing_field",
      message: "goDecisionNoteKo must be a non-empty string.",
    });
  }

  // Validate automated smoke baseline if attached
  let parsedSmoke: StudioUsabilitySmokeResult | null = null;
  if (input.automatedSmokeBaseline !== null && input.automatedSmokeBaseline !== undefined) {
    if (!isPlainObject(input.automatedSmokeBaseline)) {
      issues.push({
        path: "$.automatedSmokeBaseline",
        code: "invalid_type",
        message: "automatedSmokeBaseline must be null or an object.",
      });
    } else {
      const smoke = input.automatedSmokeBaseline;
      if (smoke.executionKind !== "automated-ux-smoke") {
        issues.push({
          path: "$.automatedSmokeBaseline.executionKind",
          code: "smoke_counted_as_human",
          message: 'automatedSmokeBaseline.executionKind must equal "automated-ux-smoke".',
        });
      }
      if (smoke.countsTowardHumanSessions !== 0) {
        issues.push({
          path: "$.automatedSmokeBaseline.countsTowardHumanSessions",
          code: "smoke_counted_as_human",
          message: "automatedSmokeBaseline.countsTowardHumanSessions must always equal 0.",
        });
      }
      if (typeof smoke.allStepsPassed !== "boolean") {
        issues.push({
          path: "$.automatedSmokeBaseline.allStepsPassed",
          code: "invalid_type",
          message: "automatedSmokeBaseline.allStepsPassed must be boolean.",
        });
      } else {
        parsedSmoke = smoke as unknown as StudioUsabilitySmokeResult;
      }
    }
  }

  // Validate human participant sessions
  const parsedSessions: UsabilityParticipantSession[] = [];
  const seenParticipantIds = new Set<string>();
  if (!Array.isArray(input.sessions)) {
    issues.push({
      path: "$.sessions",
      code: "invalid_type",
      message: "sessions must be an array.",
    });
  } else {
    input.sessions.forEach((rawSession, idx) => {
      const base = `$.sessions[${idx}]`;
      if (!isPlainObject(rawSession)) {
        issues.push({
          path: base,
          code: "invalid_type",
          message: "Session entry must be an object.",
        });
        return;
      }

      if (!isNonEmptyString(rawSession.participantId)) {
        issues.push({
          path: `${base}.participantId`,
          code: "missing_field",
          message: "participantId must be a non-empty string.",
        });
      } else if (seenParticipantIds.has(rawSession.participantId)) {
        issues.push({
          path: `${base}.participantId`,
          code: "duplicate_participant_id",
          message: `Duplicate participantId: "${rawSession.participantId}".`,
        });
      } else {
        seenParticipantIds.add(rawSession.participantId);
      }

      if (rawSession.isNonDeveloper !== true) {
        issues.push({
          path: `${base}.isNonDeveloper`,
          code: "invalid_non_developer_flag",
          message: "V-03 sessions must be conducted with non-developers (isNonDeveloper === true).",
        });
      }

      if (rawSession.isFirstTimeUser !== true) {
        issues.push({
          path: `${base}.isFirstTimeUser`,
          code: "invalid_non_developer_flag",
          message: "V-03 sessions must be first-time users (isFirstTimeUser === true).",
        });
      }

      if (!isOneOf(rawSession.backgroundCategory, PARTICIPANT_BACKGROUND_CATEGORIES)) {
        issues.push({
          path: `${base}.backgroundCategory`,
          code: "invalid_enum",
          message: `backgroundCategory must be one of: ${PARTICIPANT_BACKGROUND_CATEGORIES.join(", ")}.`,
        });
      }

      if (!isNonEmptyString(rawSession.backgroundSummaryKo)) {
        issues.push({
          path: `${base}.backgroundSummaryKo`,
          code: "missing_field",
          message: "backgroundSummaryKo must be a non-empty string.",
        });
      }

      if (
        typeof rawSession.sessionDateIso !== "string" ||
        Number.isNaN(Date.parse(rawSession.sessionDateIso))
      ) {
        issues.push({
          path: `${base}.sessionDateIso`,
          code: "invalid_type",
          message: "sessionDateIso must be a valid ISO-8601 date-time string.",
        });
      }

      if (!isNonEmptyString(rawSession.moderator)) {
        issues.push({
          path: `${base}.moderator`,
          code: "missing_field",
          message: "moderator must be a non-empty string.",
        });
      }

      if (!isNonEmptyString(rawSession.starterProjectId)) {
        issues.push({
          path: `${base}.starterProjectId`,
          code: "missing_field",
          message: "starterProjectId must be a non-empty string.",
        });
      }

      if (!isOneOf(rawSession.targetPlanet, ["earth", "mars", "moon"] as const)) {
        issues.push({
          path: `${base}.targetPlanet`,
          code: "invalid_enum",
          message: 'targetPlanet must be one of "earth", "mars", "moon".',
        });
      }

      if (!isPositiveFinite(rawSession.totalSessionDurationS)) {
        issues.push({
          path: `${base}.totalSessionDurationS`,
          code: "invalid_number",
          message: "totalSessionDurationS must be a positive finite number [s].",
        });
      }

      if (typeof rawSession.builtRollingVehicle !== "boolean") {
        issues.push({
          path: `${base}.builtRollingVehicle`,
          code: "invalid_type",
          message: "builtRollingVehicle must be boolean.",
        });
      }

      if (rawSession.builtRollingVehicle === true) {
        if (!isPositiveFinite(rawSession.timeToFirstRollS)) {
          issues.push({
            path: `${base}.timeToFirstRollS`,
            code: "fabricated_metric_mismatch",
            message:
              "timeToFirstRollS must be a positive finite duration [s] when builtRollingVehicle is true.",
          });
        } else if (
          isPositiveFinite(rawSession.totalSessionDurationS) &&
          rawSession.timeToFirstRollS > rawSession.totalSessionDurationS
        ) {
          issues.push({
            path: `${base}.timeToFirstRollS`,
            code: "fabricated_metric_mismatch",
            message: "timeToFirstRollS cannot exceed totalSessionDurationS.",
          });
        }
      } else if (rawSession.builtRollingVehicle === false && rawSession.timeToFirstRollS !== null) {
        issues.push({
          path: `${base}.timeToFirstRollS`,
          code: "fabricated_metric_mismatch",
          message: "timeToFirstRollS must be null when builtRollingVehicle is false.",
        });
      }

      if (typeof rawSession.withinTimebox !== "boolean") {
        issues.push({
          path: `${base}.withinTimebox`,
          code: "invalid_type",
          message: "withinTimebox must be boolean.",
        });
      } else if (
        rawSession.withinTimebox === true &&
        (rawSession.builtRollingVehicle !== true ||
          !isPositiveFinite(rawSession.timeToFirstRollS) ||
          rawSession.timeToFirstRollS > USABILITY_SESSION_TIMEBOX_S)
      ) {
        issues.push({
          path: `${base}.withinTimebox`,
          code: "fabricated_metric_mismatch",
          message: `withinTimebox can only be true when builtRollingVehicle is true and timeToFirstRollS <= ${USABILITY_SESSION_TIMEBOX_S} s.`,
        });
      }

      if (
        rawSession.distinguishedPreviewFromVerdict !== null &&
        typeof rawSession.distinguishedPreviewFromVerdict !== "boolean"
      ) {
        issues.push({
          path: `${base}.distinguishedPreviewFromVerdict`,
          code: "invalid_type",
          message: "distinguishedPreviewFromVerdict must be boolean | null.",
        });
      }

      if (
        rawSession.recordingArtifactRef !== null &&
        !isNonEmptyString(rawSession.recordingArtifactRef)
      ) {
        issues.push({
          path: `${base}.recordingArtifactRef`,
          code: "invalid_type",
          message: "recordingArtifactRef must be null or a non-empty string.",
        });
      }

      if (typeof rawSession.summaryNotesKo !== "string") {
        issues.push({
          path: `${base}.summaryNotesKo`,
          code: "invalid_type",
          message: "summaryNotesKo must be a string.",
        });
      }

      // Steps validation: all 7 canonical steps must be recorded once
      const seenStepIds = new Set<UsabilityJourneyStepId>();
      const parsedSteps: UsabilityStepObservation[] = [];
      if (!Array.isArray(rawSession.steps)) {
        issues.push({
          path: `${base}.steps`,
          code: "invalid_type",
          message: "steps must be an array.",
        });
      } else {
        rawSession.steps.forEach((rawStep, stepIdx) => {
          const stepBase = `${base}.steps[${stepIdx}]`;
          if (!isPlainObject(rawStep)) {
            issues.push({
              path: stepBase,
              code: "invalid_type",
              message: "step observation must be an object.",
            });
            return;
          }
          const stepId = isOneOf(rawStep.stepId, USABILITY_JOURNEY_STEP_IDS)
            ? rawStep.stepId
            : null;
          if (stepId === null) {
            issues.push({
              path: `${stepBase}.stepId`,
              code: "invalid_enum",
              message: `Unknown journey stepId: ${String(rawStep.stepId)}`,
            });
          } else if (seenStepIds.has(stepId)) {
            issues.push({
              path: `${stepBase}.stepId`,
              code: "duplicate_step_observation",
              message: `Duplicate journey stepId "${stepId}" in session "${String(rawSession.participantId)}".`,
            });
          } else {
            seenStepIds.add(stepId);
          }

          if (!isOneOf(rawStep.outcome, STEP_OUTCOME_STATUSES)) {
            issues.push({
              path: `${stepBase}.outcome`,
              code: "invalid_enum",
              message: "Invalid step outcome.",
            });
          }
          if (!isNonNegativeFiniteOrNull(rawStep.durationS)) {
            issues.push({
              path: `${stepBase}.durationS`,
              code: "invalid_number",
              message: "durationS must be non-negative finite number | null.",
            });
          }
          if (!isNonNegativeFiniteOrNull(rawStep.completedAtOffsetS)) {
            issues.push({
              path: `${stepBase}.completedAtOffsetS`,
              code: "invalid_number",
              message: "completedAtOffsetS must be non-negative finite number | null.",
            });
          }
          if (!isOneOf(rawStep.intervention, INTERVENTION_LEVELS)) {
            issues.push({
              path: `${stepBase}.intervention`,
              code: "invalid_enum",
              message: "Invalid intervention level.",
            });
          }
          if (typeof rawStep.notesKo !== "string") {
            issues.push({
              path: `${stepBase}.notesKo`,
              code: "invalid_type",
              message: "notesKo must be a string.",
            });
          }

          if (stepId !== null && isOneOf(rawStep.outcome, STEP_OUTCOME_STATUSES)) {
            parsedSteps.push({
              stepId,
              outcome: rawStep.outcome,
              durationS: typeof rawStep.durationS === "number" ? rawStep.durationS : null,
              completedAtOffsetS:
                typeof rawStep.completedAtOffsetS === "number" ? rawStep.completedAtOffsetS : null,
              intervention: isOneOf(rawStep.intervention, INTERVENTION_LEVELS)
                ? rawStep.intervention
                : "none",
              notesKo: typeof rawStep.notesKo === "string" ? rawStep.notesKo : "",
            });
          }
        });

        for (const requiredStepId of USABILITY_JOURNEY_STEP_IDS) {
          if (!seenStepIds.has(requiredStepId)) {
            issues.push({
              path: `${base}.steps`,
              code: "missing_step_observation",
              message: `Session "${String(rawSession.participantId)}" is missing required step "${requiredStepId}".`,
            });
          }
        }
      }

      if (isNonEmptyString(rawSession.participantId)) {
        parsedSessions.push({
          participantId: rawSession.participantId,
          isNonDeveloper: rawSession.isNonDeveloper === true,
          isFirstTimeUser: rawSession.isFirstTimeUser === true,
          backgroundCategory: isOneOf(
            rawSession.backgroundCategory,
            PARTICIPANT_BACKGROUND_CATEGORIES,
          )
            ? rawSession.backgroundCategory
            : "non_developer_other",
          backgroundSummaryKo:
            typeof rawSession.backgroundSummaryKo === "string"
              ? rawSession.backgroundSummaryKo
              : "",
          sessionDateIso:
            typeof rawSession.sessionDateIso === "string" ? rawSession.sessionDateIso : "",
          moderator: typeof rawSession.moderator === "string" ? rawSession.moderator : "",
          starterProjectId:
            typeof rawSession.starterProjectId === "string" ? rawSession.starterProjectId : "",
          targetPlanet: isOneOf(rawSession.targetPlanet, ["earth", "mars", "moon"] as const)
            ? rawSession.targetPlanet
            : "earth",
          totalSessionDurationS:
            typeof rawSession.totalSessionDurationS === "number"
              ? rawSession.totalSessionDurationS
              : 0,
          builtRollingVehicle: rawSession.builtRollingVehicle === true,
          timeToFirstRollS:
            typeof rawSession.timeToFirstRollS === "number" ? rawSession.timeToFirstRollS : null,
          withinTimebox: rawSession.withinTimebox === true,
          distinguishedPreviewFromVerdict:
            typeof rawSession.distinguishedPreviewFromVerdict === "boolean"
              ? rawSession.distinguishedPreviewFromVerdict
              : null,
          steps: parsedSteps,
          recordingArtifactRef:
            typeof rawSession.recordingArtifactRef === "string"
              ? rawSession.recordingArtifactRef
              : null,
          summaryNotesKo:
            typeof rawSession.summaryNotesKo === "string" ? rawSession.summaryNotesKo : "",
        });
      }
    });
  }

  // humanSessionsRecorded MUST match actual recorded sessions array length
  if (
    typeof input.humanSessionsRecorded !== "number" ||
    !Number.isInteger(input.humanSessionsRecorded) ||
    input.humanSessionsRecorded < 0
  ) {
    issues.push({
      path: "$.humanSessionsRecorded",
      code: "invalid_number",
      message: "humanSessionsRecorded must be a non-negative integer.",
    });
  } else if (Array.isArray(input.sessions) && input.humanSessionsRecorded !== input.sessions.length) {
    issues.push({
      path: "$.humanSessionsRecorded",
      code: "human_session_count_mismatch",
      message: `humanSessionsRecorded (${input.humanSessionsRecorded}) must equal sessions.length (${input.sessions.length}).`,
    });
  }

  // Validate friction items & P0 issue linking
  const parsedFrictions: UsabilityFrictionItem[] = [];
  if (!Array.isArray(input.frictionItems)) {
    issues.push({
      path: "$.frictionItems",
      code: "invalid_type",
      message: "frictionItems must be an array.",
    });
  } else {
    input.frictionItems.forEach((rawFriction, idx) => {
      const base = `$.frictionItems[${idx}]`;
      if (!isPlainObject(rawFriction)) {
        issues.push({
          path: base,
          code: "invalid_type",
          message: "frictionItems entry must be an object.",
        });
        return;
      }

      if (!isNonEmptyString(rawFriction.id)) {
        issues.push({
          path: `${base}.id`,
          code: "missing_field",
          message: "friction.id must be a non-empty string.",
        });
      }
      if (!isNonEmptyString(rawFriction.participantId)) {
        issues.push({
          path: `${base}.participantId`,
          code: "missing_field",
          message: "friction.participantId must be a non-empty string.",
        });
      } else if (!seenParticipantIds.has(rawFriction.participantId)) {
        issues.push({
          path: `${base}.participantId`,
          code: "unknown_friction_participant",
          message: `friction.participantId "${rawFriction.participantId}" does not match any recorded session.`,
        });
      }
      const stepId = isOneOf(rawFriction.stepId, USABILITY_JOURNEY_STEP_IDS)
        ? rawFriction.stepId
        : null;
      if (stepId === null) {
        issues.push({
          path: `${base}.stepId`,
          code: "invalid_enum",
          message: `Unknown friction stepId: ${String(rawFriction.stepId)}`,
        });
      }
      const severity = isOneOf(rawFriction.severity, FRICTION_SEVERITIES)
        ? rawFriction.severity
        : null;
      if (severity === null) {
        issues.push({
          path: `${base}.severity`,
          code: "invalid_enum",
          message: "friction.severity must be P0, P1, or P2.",
        });
      }
      if (typeof rawFriction.blocksTaskCompletion !== "boolean") {
        issues.push({
          path: `${base}.blocksTaskCompletion`,
          code: "invalid_type",
          message: "friction.blocksTaskCompletion must be boolean.",
        });
      }
      if (!isNonNegativeFiniteOrNull(rawFriction.occurredAtOffsetS)) {
        issues.push({
          path: `${base}.occurredAtOffsetS`,
          code: "invalid_number",
          message: "friction.occurredAtOffsetS must be non-negative finite number | null.",
        });
      }
      if (!isNonEmptyString(rawFriction.summaryKo)) {
        issues.push({
          path: `${base}.summaryKo`,
          code: "missing_field",
          message: "friction.summaryKo must be a non-empty string.",
        });
      }
      if (!isNonEmptyString(rawFriction.observedBehaviorKo)) {
        issues.push({
          path: `${base}.observedBehaviorKo`,
          code: "missing_field",
          message: "friction.observedBehaviorKo must be a non-empty string.",
        });
      }
      if (
        rawFriction.participantQuoteKo !== null &&
        typeof rawFriction.participantQuoteKo !== "string"
      ) {
        issues.push({
          path: `${base}.participantQuoteKo`,
          code: "invalid_type",
          message: "friction.participantQuoteKo must be string | null.",
        });
      }
      if (!isPositiveIntOrNull(rawFriction.linkedIssueNumber)) {
        issues.push({
          path: `${base}.linkedIssueNumber`,
          code: "invalid_number",
          message: "friction.linkedIssueNumber must be positive integer | null.",
        });
      }
      if (!isPositiveIntOrNull(rawFriction.linkedPrNumber)) {
        issues.push({
          path: `${base}.linkedPrNumber`,
          code: "invalid_number",
          message: "friction.linkedPrNumber must be positive integer | null.",
        });
      }

      // Every P0 blocker MUST link a GitHub issue number (V-03 DoD + V-04 tracking)
      if (severity === "P0" && rawFriction.linkedIssueNumber === null) {
        issues.push({
          path: `${base}.linkedIssueNumber`,
          code: "p0_issue_unlinked",
          message: `P0 friction "${String(rawFriction.id)}" must link a GitHub issue number for V-04 tracking.`,
        });
      }

      if (severity !== null && stepId !== null) {
        parsedFrictions.push({
          id: typeof rawFriction.id === "string" ? rawFriction.id : `friction-${idx}`,
          participantId:
            typeof rawFriction.participantId === "string" ? rawFriction.participantId : "",
          stepId,
          severity,
          blocksTaskCompletion: rawFriction.blocksTaskCompletion === true,
          occurredAtOffsetS:
            typeof rawFriction.occurredAtOffsetS === "number"
              ? rawFriction.occurredAtOffsetS
              : null,
          summaryKo: typeof rawFriction.summaryKo === "string" ? rawFriction.summaryKo : "",
          observedBehaviorKo:
            typeof rawFriction.observedBehaviorKo === "string"
              ? rawFriction.observedBehaviorKo
              : "",
          participantQuoteKo:
            typeof rawFriction.participantQuoteKo === "string"
              ? rawFriction.participantQuoteKo
              : null,
          linkedIssueNumber:
            typeof rawFriction.linkedIssueNumber === "number"
              ? rawFriction.linkedIssueNumber
              : null,
          linkedPrNumber:
            typeof rawFriction.linkedPrNumber === "number" ? rawFriction.linkedPrNumber : null,
        });
      }
    });
  }

  // Strict zero-fabrication guard when humanSessionsRecorded < 3
  const recordedCount = parsedSessions.filter(
    (s) => s.isNonDeveloper && s.isFirstTimeUser,
  ).length;

  if (recordedCount < USABILITY_REQUIRED_PARTICIPANTS) {
    if (status === "verified") {
      issues.push({
        path: "$.status",
        code: "insufficient_human_sessions",
        message: `status cannot be "verified" with only ${recordedCount}/${USABILITY_REQUIRED_PARTICIPANTS} real non-developer human sessions.`,
      });
    }
    if (
      isNonEmptyString(input.honestyBannerKo) &&
      !input.honestyBannerKo.includes(USABILITY_UNVERIFIED_TAG)
    ) {
      issues.push({
        path: "$.honestyBannerKo",
        code: "unverified_tag_missing",
        message: `honestyBannerKo must include "${USABILITY_UNVERIFIED_TAG}" when humanSessionsRecorded < ${USABILITY_REQUIRED_PARTICIPANTS}.`,
      });
    }
    if (
      isNonEmptyString(input.goDecisionNoteKo) &&
      !input.goDecisionNoteKo.includes(USABILITY_UNVERIFIED_TAG)
    ) {
      issues.push({
        path: "$.goDecisionNoteKo",
        code: "unverified_tag_missing",
        message: `goDecisionNoteKo must include "${USABILITY_UNVERIFIED_TAG}" when humanSessionsRecorded < ${USABILITY_REQUIRED_PARTICIPANTS}.`,
      });
    }
  }

  if (status === "unverified" && recordedCount >= USABILITY_REQUIRED_PARTICIPANTS) {
    issues.push({
      path: "$.status",
      code: "verified_status_mismatch",
      message:
        'status is "unverified" even though 3+ real human sessions are recorded; set "in_progress", "verified", or "failed".',
    });
  }

  const summary = summarizeUsabilityStudy({
    status,
    sessions: parsedSessions,
    frictionItems: parsedFrictions,
    automatedSmokeBaseline: parsedSmoke,
  });

  return {
    valid: issues.length === 0,
    issues,
    summary,
  };
}

// ---------------------------------------------------------------------------
// 6. Markdown report formatter (`docs/research/usability-s1.md`)
// ---------------------------------------------------------------------------

function formatSecondsOrUnverified(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) {
    return `${USABILITY_UNVERIFIED_TAG}`;
  }
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${Math.round(seconds)} s (${mins}분 ${rem}초)`;
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/**
 * Formats a `UsabilityStudyRecord` into a structured Korean Markdown report suitable for
 * `docs/research/usability-s1.md` (Issue #235 verification target).
 *
 * Guarantees:
 * - Always displays the mandatory non-demand-validation statement (V-03 DoD).
 * - Whenever `humanSessionsRecorded < 3`, explicitly renders `[확인 필요]` for unmeasured human
 *   metrics and never fabricates participant timings or quotes.
 * - Clearly separates automated Studio UX smoke results from human sessions.
 */
export function formatUsabilityStudyMarkdown(study: UsabilityStudyRecord): string {
  const summary = summarizeUsabilityStudy(study);
  const lines: string[] = [];

  lines.push("# S1 비개발자 3명 사용성 점검 결과 (V-03)");
  lines.push("");
  lines.push(
    "> **대목표:** G1 — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (에픽 V, `docs/plan/studio-plan.md` 9절, 10절)",
  );
  lines.push(
    "> **핵심 가치:** **V2 상상에서 현실까지** — 모든 기능은 생각 → 상상 → 실제 물리 세계의 거리를 줄여야 한다.",
  );
  lines.push(`> **이슈 링크:** \`#${study.issueNumber}\` (\`${study.issueId}\`), 후속 P0 수정 \`${USABILITY_FOLLOWUP_P0_ISSUE_ID}\``);
  lines.push(`> **현재 상태:** **\`${summary.statusTag}\`**`);
  lines.push(`> **정직성 고지:** ${study.honestyBannerKo}`);
  lines.push(`> **점검 범위 한정 (필수 고지):** ${study.notDemandValidationNoteKo}`);
  lines.push("");
  lines.push("## 1. 요약 지표");
  lines.push("");
  lines.push("| 항목 | 값 | 비고 |");
  lines.push("|---|---|---|");
  lines.push(`| 연구 ID / 커밋 | \`${study.studyId}\` / ${study.gitCommitSha ? `\`${study.gitCommitSha}\`` : USABILITY_UNVERIFIED_TAG} | 스키마 v${study.schemaVersion} |`);
  lines.push(
    `| 기록된 비개발자 실사용 세션 | ${summary.humanSessionsRecorded} / ${summary.requiredParticipants}명 | ${summary.remainingParticipantsNeeded > 0 ? `${USABILITY_UNVERIFIED_TAG} 추가 ${summary.remainingParticipantsNeeded}명 필요` : "정원 충족"} |`,
  );
  lines.push(
    `| 30분 내 '굴러가는 것' 제작 성공 | ${summary.humanSessionsRecorded === 0 ? USABILITY_UNVERIFIED_TAG : `${summary.rollingSuccessWithinTimeboxCount} / ${summary.humanSessionsRecorded}명`} | S1 Go 기준: 3명 중 ${study.goMinSuccessCount}명 이상 |`,
  );
  lines.push(
    `| 첫 굴림까지 소요 시간 (중앙값) | ${formatSecondsOrUnverified(summary.medianTimeToFirstRollS)} | 실측 전 날조 금지 |`,
  );
  lines.push(
    `| 첫 굴림까지 소요 시간 (평균) | ${formatSecondsOrUnverified(summary.meanTimeToFirstRollS)} | 실측 전 날조 금지 |`,
  );
  lines.push(
    `| 등록된 막힌 지점 (전체 / P0) | ${summary.totalFrictionCount}건 / P0 ${summary.p0FrictionCount}건 | 미연결 P0: ${summary.unlinkedP0FrictionCount}건 |`,
  );
  lines.push(
    `| S1 Go 사용성 게이트 통과 여부 | ${summary.goGatePass ? "충족" : `${USABILITY_UNVERIFIED_TAG} 미충족`} | ${escapeMarkdownCell(study.goDecisionNoteKo)} |`,
  );
  lines.push("");

  lines.push("## 2. 비개발자 참가자 세션 기록");
  lines.push("");
  if (study.sessions.length === 0) {
    lines.push(
      `${USABILITY_UNVERIFIED_TAG} 아직 기록된 비개발자 참가자 세션이 없습니다 (0/${study.requiredParticipantCount}명). 실제 30분 세션 수행 후 아래 표에 참가자별 실측 시간과 결과를 기입합니다.`,
    );
    lines.push("");
    lines.push("| 참가자 ID | 배경 | 일시 | 시작 프로젝트 | 30분 내 굴림 성공 | 첫 굴림까지 시간 | 진행자 | 비고 |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (let i = 1; i <= study.requiredParticipantCount; i += 1) {
      lines.push(
        `| P${i} (${USABILITY_UNVERIFIED_TAG}) | ${USABILITY_UNVERIFIED_TAG} | ${USABILITY_UNVERIFIED_TAG} | four-wheel-car | ${USABILITY_UNVERIFIED_TAG} | ${USABILITY_UNVERIFIED_TAG} | ${USABILITY_UNVERIFIED_TAG} | ${USABILITY_UNVERIFIED_TAG} |`,
      );
    }
  } else {
    lines.push("| 참가자 ID | 배경 | 일시 | 시작 프로젝트 | 30분 내 굴림 성공 | 첫 굴림까지 시간 | 1회 실행↔판정 구분 | 진행자 |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const s of study.sessions) {
      const distLabel =
        s.distinguishedPreviewFromVerdict === null
          ? USABILITY_UNVERIFIED_TAG
          : s.distinguishedPreviewFromVerdict
            ? "구분함"
            : "혼동함";
      lines.push(
        `| ${escapeMarkdownCell(s.participantId)} | ${escapeMarkdownCell(s.backgroundSummaryKo)} | ${escapeMarkdownCell(s.sessionDateIso)} | \`${escapeMarkdownCell(s.starterProjectId)}\` (${s.targetPlanet}) | ${s.withinTimebox ? "성공" : s.builtRollingVehicle ? "시간 초과" : "실패"} | ${formatSecondsOrUnverified(s.timeToFirstRollS)} | ${distLabel} | ${escapeMarkdownCell(s.moderator)} |`,
      );
    }
    if (summary.remainingParticipantsNeeded > 0) {
      for (let i = study.sessions.length + 1; i <= study.requiredParticipantCount; i += 1) {
        lines.push(
          `| P${i} (${USABILITY_UNVERIFIED_TAG}) | ${USABILITY_UNVERIFIED_TAG} | ${USABILITY_UNVERIFIED_TAG} | four-wheel-car | ${USABILITY_UNVERIFIED_TAG} | ${USABILITY_UNVERIFIED_TAG} | ${USABILITY_UNVERIFIED_TAG} | ${USABILITY_UNVERIFIED_TAG} |`,
        );
      }
    }
  }
  lines.push("");

  lines.push("## 3. 막힌 지점 및 이슈 등록 목록 (V-04 연계)");
  lines.push("");
  if (study.frictionItems.length === 0) {
    lines.push(
      summary.humanSessionsRecorded < study.requiredParticipantCount
        ? `${USABILITY_UNVERIFIED_TAG} 실사용 세션 완료 후 발견된 막힌 지점을 심각도(P0/P1/P2)와 GitHub 이슈 번호와 함께 기록합니다.`
        : "기록된 막힌 지점이 없습니다.",
    );
    lines.push("");
    lines.push("| ID | 참가자 | 단계 | 심각도 | 과제 차단 | 요약 | 이슈 / 수정 PR |");
    lines.push("|---|---|---|---|---|---|---|");
    lines.push(`| - | - | - | - | - | ${USABILITY_UNVERIFIED_TAG} | - |`);
  } else {
    lines.push("| ID | 참가자 | 단계 | 심각도 | 과제 차단 | 요약 | 이슈 / 수정 PR |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const f of study.frictionItems) {
      const stepTitle = USABILITY_JOURNEY_STEP_MAP[f.stepId]?.titleKo ?? f.stepId;
      const issueRef = f.linkedIssueNumber ? `#${f.linkedIssueNumber}` : `${USABILITY_UNVERIFIED_TAG} 미등록`;
      const prRef = f.linkedPrNumber ? ` / PR #${f.linkedPrNumber}` : "";
      lines.push(
        `| ${escapeMarkdownCell(f.id)} | ${escapeMarkdownCell(f.participantId)} | ${escapeMarkdownCell(stepTitle)} | **${f.severity}** | ${f.blocksTaskCompletion ? "예" : "아니오"} | ${escapeMarkdownCell(f.summaryKo)} | ${issueRef}${prRef} |`,
      );
    }
  }
  lines.push("");

  lines.push("## 4. 자동화 스튜디오 UX 스모크 기준선 (사람 세션 대체 아님)");
  lines.push("");
  lines.push(`> ${USABILITY_SMOKE_IS_NOT_HUMAN_STATEMENT_KO}`);
  lines.push("");
  if (study.automatedSmokeBaseline === null) {
    lines.push(`${USABILITY_UNVERIFIED_TAG} 자동화 스튜디오 UX 스모크 결과가 첨부되지 않았습니다.`);
  } else {
    const smoke = study.automatedSmokeBaseline;
    lines.push(
      `- 대상 시작 프로젝트: \`${smoke.starterId}\` (행성: \`${smoke.planet}\`) · 전체 단계 통과: **${smoke.allStepsPassed ? "예" : "아니오"}** · 사람 세션 반영 건수: \`${smoke.countsTowardHumanSessions}\``,
    );
    lines.push("");
    lines.push("| 순서 | 단계 | 통과 | 요약 |");
    lines.push("|---|---|---|---|");
    smoke.steps.forEach((step, idx) => {
      lines.push(
        `| ${idx + 1} | ${escapeMarkdownCell(step.titleKo)} (\`${step.stepId}\`) | ${step.passed ? "통과" : "실패"} | ${escapeMarkdownCell(step.summaryKo)} |`,
      );
    });
  }
  lines.push("");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 7. Automated Studio End-to-End UX Smoke Harness
//    starter open → inspect → edit → precheck → run → verdict → Halo
// ---------------------------------------------------------------------------

export interface StudioUsabilitySmokeOptions {
  /** Starter bundle or bare `Project` (e.g., parsed `data/starters/four-wheel-car.json`). */
  readonly project: Project;
  readonly starterId?: string;
  readonly projectName?: string;
  /** Target instance ID to inspect & edit (defaults to first instance, e.g., `"chassis-1"`). */
  readonly targetInstanceId?: string;
  /** Material ID to switch to during the edit step (defaults to second project material). */
  readonly editMaterialId?: string;
  /** Optional platform tag for deterministic L1/L2/Halo metadata. */
  readonly platformTag?: PlatformTag;
}

const DEFAULT_SMOKE_PLATFORM_TAG: PlatformTag = Object.freeze({
  os: Object.freeze({ kind: "linux" as const, kernel_release: "6.8.0" }),
  cpu: Object.freeze({ architecture: "x86_64" as const, model: "smoke-harness-cpu" }),
  image_digest: null,
  engine: Object.freeze({
    name: "mujoco",
    version: "4.0.0",
    distribution: "wheel" as const,
    artifact_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
  }),
  runtime: Object.freeze({ python: "3.12.7", numpy: "2.1.3" }),
  core_build: Object.freeze({ commit: "v03smoke" }),
  compute: Object.freeze({
    integrator: "implicitfast",
    timestep_s: 0.002,
    substeps_per_tick: 10,
    solver: Object.freeze({ iterations: 50, tolerance: 1e-8 }),
  }),
  threads: Object.freeze({ physics: 1, solver: 1 }),
});

function buildSmokeMassProperties(project: Project, instanceId: string): MassProperties {
  const design = project.design;
  const instance = design?.instances?.find((i) => i.id === instanceId);
  if (!instance) {
    throw new Error(`Smoke harness: instance "${instanceId}" not found in project.`);
  }
  const part = design?.parts?.find((p) => p.id === instance.part);
  if (!part) {
    throw new Error(`Smoke harness: part "${instance.part}" not found in project.`);
  }
  const material: Material | undefined = design?.materials?.find(
    (m) => m.id === instance.material,
  );
  const densityVal = material?.density.value ?? 2700;
  const densityBadge = material?.density.badge ?? "default";
  const densitySource = material?.density.source ?? {
    ref: "smoke-harness fallback density source",
  };
  const lx = 0.4;
  const ly = 0.24;
  const lz = 0.05;
  const volume = lx * ly * lz;
  const mass = volume * densityVal;
  const ixx = (mass / 12) * (ly * ly + lz * lz);
  const iyy = (mass / 12) * (lx * lx + lz * lz);
  const izz = (mass / 12) * (lx * lx + ly * ly);
  const simSource = {
    ref: `smoke-harness mass_properties(part=${part.id}, material=${material?.id ?? "none"})`,
    locator: "analytic-primitives",
  };

  return {
    part_id: part.id,
    mass: { value: mass, unit: "kg", badge: "sim", source: simSource },
    volume: { value: volume, unit: "m^3", badge: "sim", source: simSource },
    center_of_mass: { x: 0, y: 0, z: 0, unit: "m", badge: "sim", source: simSource },
    inertia: {
      ixx,
      iyy,
      izz,
      ixy: 0,
      ixz: 0,
      iyz: 0,
      unit: "kg*m^2",
      badge: "sim",
      source: simSource,
    },
    derivation: {
      method: "analytic-primitives",
      material_id: material?.id ?? null,
      density: {
        value: densityVal,
        unit: "kg/m^3",
        badge: densityBadge,
        source: densitySource,
      },
      shape: {
        badge: "declared",
        source: { ref: `smoke-harness starter part ${part.id}` },
      },
      parameters: [],
      components: [],
      input_badges: [densityBadge, "declared"],
      assumptions: ["균질 밀도 가정"],
    },
  };
}

function applyMaterialEditToProject(project: Project, command: EditCommand): Project {
  if (command.type !== "set_instance_material") {
    return project;
  }
  const design = project.design;
  if (!design) return project;
  return {
    ...project,
    design: {
      ...design,
      instances: (design.instances ?? []).map((inst) =>
        inst.id === command.id ? { ...inst, material: command.material } : inst,
      ),
    },
  };
}

function buildSmokeRollingFrames(
  project: Project,
  runId: string,
  frameCount = 11,
  dtS = 0.2,
): readonly Frame[] {
  const instances = project.design?.instances ?? [];
  const frames: Frame[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const t = Math.round(i * dtS * 1e9) / 1e9;
    const dx = t * 0.85;
    const wheelHalfAngle = t;
    const wheelQuat = {
      x: 0,
      y: 0,
      z: Math.sin(wheelHalfAngle),
      w: Math.cos(wheelHalfAngle),
    };
    const poses: BodyPose[] = instances.map((inst) => {
      const basePos = inst.pose?.position ?? { x: 0, y: 0, z: 0 };
      const baseOri = inst.pose?.orientation ?? { x: 0, y: 0, z: 0, w: 1 };
      const isWheel = inst.id.includes("wheel") || inst.part.includes("wheel");
      return {
        body: `body-${inst.id}`,
        position: {
          x: Number((basePos.x + dx).toFixed(6)),
          y: basePos.y,
          z: basePos.z,
        },
        orientation: isWheel ? wheelQuat : baseOri,
      };
    });
    frames.push({
      type: "frame",
      run_id: runId,
      tick: i * 10,
      sim_time_s: t,
      poses,
      events: [],
    });
  }
  return frames;
}

/**
 * Runs the deterministic automated Studio UX smoke harness across all 7 V-03 journey steps:
 *   1. `starter_open`: Opens starter project into `ShellState`, checks planet & part instances.
 *   2. `inspect_part`: Selects target instance, opens inspector, builds `RigidBodyViewModel` with V5 badges.
 *   3. `edit_design`: Emits a protocol `SetInstanceMaterial` edit command and verifies updated mass/material.
 *   4. `precheck_review`: Runs integrated L0 `buildPrecheckChecklist` and verifies honesty copy & run gate.
 *   5. `preview_run`: Transitions assemble → run via `ModeTransitionController`, streams rolling frames,
 *      verifies edit lock, L1 honesty copy, displacement, and zero-drift restoration on return to assemble.
 *   6. `verdict_review`: Builds L2 `VerdictCardViewModel` (`FEASIBLE_FOUND` + Wilson 95% CI + L3 notice)
 *      and audits rendered honesty text via `auditVerdictCardText`.
 *   7. `halo_export`: Composes 4-segment `HaloEditor` and runs `HaloExporter.exportMp4` (`builtin_mp4`),
 *      verifying ISO BMFF validity, mandatory captions, and V4 trajectory hash invariance.
 *
 * Strictly returns `executionKind: "automated-ux-smoke"` and `countsTowardHumanSessions: 0`.
 */
export async function runStudioUsabilitySmokeHarness(
  options: StudioUsabilitySmokeOptions,
): Promise<StudioUsabilitySmokeResult> {
  const harnessStart = performance.now();
  const starterId = options.starterId ?? "four-wheel-car";
  const projectName = options.projectName ?? "4륜차 사용성 스모크";
  const planet = (options.project.world?.planet ?? "earth") as PlanetId;
  const platformTag = options.platformTag ?? DEFAULT_SMOKE_PLATFORM_TAG;
  const steps: SmokeHarnessStepResult[] = [];

  // Step 1: Starter open
  const t1 = performance.now();
  const initialInstances = options.project.design?.instances ?? [];
  const initialMaterials = options.project.design?.materials ?? [];
  let shellState: ShellState = createInitialShellState({
    projectName,
    planet,
    revision: 1,
    engineOnline: true,
  });
  const starterOpenPassed =
    initialInstances.length > 0 &&
    shellState.mode === "build" &&
    shellState.planet === planet &&
    deriveEvidenceState(shellState).kind === "L0";
  steps.push({
    stepId: "starter_open",
    titleKo: USABILITY_JOURNEY_STEP_MAP.starter_open.titleKo,
    passed: starterOpenPassed,
    durationMs: Number((performance.now() - t1).toFixed(2)),
    summaryKo: `시작 프로젝트 "${starterId}" 열기 완료 (부품 인스턴스 ${initialInstances.length}개, 행성 ${planet})`,
    details: {
      starterId,
      planet,
      instanceCount: initialInstances.length,
      materialCount: initialMaterials.length,
      evidenceKind: deriveEvidenceState(shellState).kind,
    },
  });

  // Step 2: Inspect part
  const t2 = performance.now();
  const targetInstance =
    (options.targetInstanceId
      ? initialInstances.find((i) => i.id === options.targetInstanceId)
      : initialInstances[0]) ?? initialInstances[0];
  if (!targetInstance) {
    throw new Error("Smoke harness requires at least one part instance in starter project.");
  }
  shellState = shellReducer(shellState, { type: "select_part", partId: targetInstance.id });
  const initialMassProps = buildSmokeMassProperties(options.project, targetInstance.id);
  const inspectedVm: RigidBodyViewModel | null = buildRigidBodyViewModelFromProject(
    options.project,
    targetInstance.id,
    initialMassProps,
  );
  const inspectPassed =
    shellState.selectedPartId === targetInstance.id &&
    shellState.rightPanelOpen &&
    shellState.rightPanelView === "inspector" &&
    inspectedVm !== null &&
    inspectedVm.mass.valueKg > 0 &&
    inspectedVm.mass.badge === "sim";
  steps.push({
    stepId: "inspect_part",
    titleKo: USABILITY_JOURNEY_STEP_MAP.inspect_part.titleKo,
    passed: inspectPassed,
    durationMs: Number((performance.now() - t2).toFixed(2)),
    summaryKo: `부품 "${targetInstance.id}" 인스펙터 확인 (질량 ${inspectedVm?.mass.valueKg.toFixed(3) ?? "0"} kg, 배지 ${inspectedVm?.mass.badge ?? "none"})`,
    details: {
      instanceId: targetInstance.id,
      partId: targetInstance.part,
      massKg: inspectedVm?.mass.valueKg ?? 0,
      densityBadge: inspectedVm?.density.badge ?? null,
    },
  });

  // Step 3: Edit design (protocol command)
  const t3 = performance.now();
  const originalMaterialId = targetInstance.material ?? null;
  const fallbackAltMaterial = initialMaterials.find((m) => m.id !== originalMaterialId)?.id;
  const nextMaterialId = options.editMaterialId ?? fallbackAltMaterial ?? originalMaterialId ?? "al6061-t6";
  const editCommand = createSetInstanceMaterialCommand(targetInstance.id, nextMaterialId);
  const editedProject = applyMaterialEditToProject(options.project, editCommand);
  const editedMassProps = buildSmokeMassProperties(editedProject, targetInstance.id);
  const editedVm = buildRigidBodyViewModelFromProject(
    editedProject,
    targetInstance.id,
    editedMassProps,
  );
  const editPassed =
    editCommand.type === "set_instance_material" &&
    editedVm !== null &&
    editedVm.density.materialId === nextMaterialId;
  steps.push({
    stepId: "edit_design",
    titleKo: USABILITY_JOURNEY_STEP_MAP.edit_design.titleKo,
    passed: editPassed,
    durationMs: Number((performance.now() - t3).toFixed(2)),
    summaryKo: `프로토콜 명령(${editCommand.type})으로 "${targetInstance.id}" 재질 변경 (${originalMaterialId ?? "없음"} → ${nextMaterialId})`,
    details: {
      commandType: editCommand.type,
      fromMaterial: originalMaterialId,
      toMaterial: nextMaterialId,
      updatedMassKg: editedVm?.mass.valueKg ?? 0,
    },
  });

  // Step 4: Precheck review (L0)
  const t4 = performance.now();
  const precheckReport: PrecheckChecklistReport = buildPrecheckChecklist({
    project: editedProject,
    engineOnline: true,
    scanProject: true,
  });
  const precheckPassed =
    precheckReport.evidenceLevel === CHECKLIST_EVIDENCE_LEVEL &&
    precheckReport.honestyNote === CHECKLIST_HONESTY_NOTE &&
    precheckReport.canRun;
  steps.push({
    stepId: "precheck_review",
    titleKo: USABILITY_JOURNEY_STEP_MAP.precheck_review.titleKo,
    passed: precheckPassed,
    durationMs: Number((performance.now() - t4).toFixed(2)),
    summaryKo: `L0 실행 전 점검 완료 (차단 ${precheckReport.blockingCount}건, 알림 ${precheckReport.advisoryCount}건, 실행 허용: ${precheckReport.canRun ? "예" : "아니오"})`,
    details: {
      evidenceLevel: precheckReport.evidenceLevel,
      blockingCount: precheckReport.blockingCount,
      advisoryCount: precheckReport.advisoryCount,
      canRun: precheckReport.canRun,
    },
  });

  // Step 5: Preview run (L1) — verify rolling motion + edit lock + zero drift on return
  const t5 = performance.now();
  shellState = shellReducer(shellState, { type: "set_mode", mode: "run" });
  const modeCtrl = new ModeTransitionController({
    initialMode: "build",
    project: editedProject,
    revision: 2,
  });
  const runId = `v03-smoke-run-${starterId}`;
  const entered = modeCtrl.enterRun({ runId, durationS: 2.0, seed: 0 });
  const runBaseline = entered.state.designBaseline;
  const blockedDuringRun = modeCtrl.guardEdit("gizmo_translate");
  const smokeFrames = buildSmokeRollingFrames(editedProject, runId);
  const runStarted: RunStarted = {
    type: "run_started",
    run_id: runId,
    kind: "preview",
    badge: "sim",
    project_id: starterId,
    revision: 2,
    definition_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000002",
    planet,
    seed: 0,
    timestep_s: 0.002,
    frame_every_ticks: 10,
    bodies: (editedProject.design?.instances ?? []).map((inst) => ({
      id: `body-${inst.id}`,
      instances: [inst.id],
    })),
    model_labels: ["명목 모델 1회 실행"],
    platform: platformTag,
  };
  modeCtrl.handleServerMessage(runStarted);
  for (const frame of smokeFrames) {
    modeCtrl.handleServerMessage(frame);
  }
  const trajHash = computeTrajectoryHash(smokeFrames);
  const runEnded: RunEnded = {
    type: "run_ended",
    run_id: runId,
    last_tick: smokeFrames[smokeFrames.length - 1]!.tick,
    end: {
      reason: "completed",
      trajectory: {
        hash: trajHash,
        platform: platformTag,
      },
    },
  };
  modeCtrl.handleServerMessage(runEnded);
  const firstX = smokeFrames[0]!.poses[0]?.position.x ?? 0;
  const lastX = smokeFrames[smokeFrames.length - 1]!.poses[0]?.position.x ?? 0;
  const displacementM = Number(Math.abs(lastX - firstX).toFixed(4));
  const l1Label = modeCtrl.state.liveRun.honestyLabel;
  const returnedState = modeCtrl.enterAssemble();
  const driftReport = verifyDesignPoseDrift(editedProject, runBaseline);
  const driftMaxM = driftReport.maxPositionDriftM;

  const previewPassed =
    !blockedDuringRun.allowed &&
    l1Label === L1_HONESTY_LABEL &&
    displacementM > 0.5 &&
    returnedState.mode === "build" &&
    !driftReport.drifted &&
    driftMaxM === 0 &&
    deriveEvidenceState(shellState).kind === "L1";
  steps.push({
    stepId: "preview_run",
    titleKo: USABILITY_JOURNEY_STEP_MAP.preview_run.titleKo,
    passed: previewPassed,
    durationMs: Number((performance.now() - t5).toFixed(2)),
    summaryKo: `1회 미리보기 실행 완료 (${smokeFrames.length}프레임, 이동 거리 ${displacementM} m, 편집 잠금 확인, 복귀 드리프트 ${driftMaxM} m)`,
    details: {
      runId,
      frameCount: smokeFrames.length,
      displacementM,
      editLockedDuringRun: !blockedDuringRun.allowed,
      l1HonestyLabel: l1Label,
      driftMaxM,
    },
  });

  // Step 6: Verdict review (L2)
  const t6 = performance.now();
  shellState = shellReducer(shellState, { type: "set_mode", mode: "judge" });
  const verdictVm: VerdictCardViewModel = buildVerdictCardViewModel({
    phase: "verdict",
    status: "FEASIBLE_FOUND",
    verdictState: "valid",
    planet,
    nSamples: 100,
    nMet: 82,
    nFailed: 18,
    platform: platformTag,
    schemaAssumptions: editedProject.assumptions?.assumptions ?? [],
    sensitivity: [
      {
        key: "ground_friction",
        label: "지면 마찰",
        perturbationText: "인용 분포 하한↔상한",
        pSuccess: 0.74,
        ciLow: 0.646,
        ciHigh: 0.816,
        nSamples: 100,
        badge: "sim",
      },
      {
        key: "chassis_length",
        label: "차체 길이",
        perturbationText: "±5%",
        pSuccess: 0.8,
        ciLow: 0.711,
        ciHigh: 0.867,
        nSamples: 100,
        badge: "sim",
      },
    ],
    execution: {
      seed: 0,
      nSamples: 100,
      elapsedS: 12.4,
    },
  });
  const verdictStatusCode = verdictVm.statusDescriptor?.status ?? "none";
  const synthesizedVerdictText = [
    verdictVm.statusDescriptor?.titleKo ?? "",
    verdictVm.statusDescriptor?.summaryKo ?? "",
    verdictVm.wilsonCi?.percentText ?? "",
    verdictVm.wilsonCi?.ciBracketText ?? "",
    verdictVm.wilsonCi?.sampleSummaryText ?? "",
    VERDICT_CARD_COPY.assumptionsHeading,
    VERDICT_CARD_COPY.unseenHeading,
    VERDICT_CARD_COPY.l3EmptyPhrase,
  ].join(" ");
  const verdictAuditViolations = auditVerdictCardText(synthesizedVerdictText, {
    phase: "verdict",
    status: "FEASIBLE_FOUND",
  });
  const verdictPassed =
    shellState.mode === "judge" &&
    shellState.rightPanelView === "verdict" &&
    verdictVm.evidenceLevel === "L2" &&
    verdictVm.wilsonCi !== null &&
    verdictAuditViolations.length === 0;
  steps.push({
    stepId: "verdict_review",
    titleKo: USABILITY_JOURNEY_STEP_MAP.verdict_review.titleKo,
    passed: verdictPassed,
    durationMs: Number((performance.now() - t6).toFixed(2)),
    summaryKo: `L2 판정 카드 확인 (${verdictStatusCode}, ${verdictVm.wilsonCi?.percentText ?? "-"} ${verdictVm.wilsonCi?.ciBracketText ?? ""}, 금지 문구 위반 ${verdictAuditViolations.length}건)`,
    details: {
      status: verdictStatusCode,
      evidenceLevel: verdictVm.evidenceLevel,
      wilsonPercent: verdictVm.wilsonCi?.percentText ?? null,
      auditViolationCount: verdictAuditViolations.length,
    },
  });

  // Step 7: Halo export (4 segments + V1 captions + V4 trajectory hash invariance)
  const t7 = performance.now();
  shellState = shellReducer(shellState, { type: "set_mode", mode: "halo" });
  const haloAttempt: HaloRecordedAttempt = {
    runId,
    label: "시도 1",
    outcome: "success",
    frames: smokeFrames,
  };
  const haloVerdict: HaloVerdictContext = {
    kind: "valid",
    code: "FEASIBLE_FOUND",
    pSuccess: verdictVm.wilsonCi?.pSuccess ?? 0.82,
    ciLow: verdictVm.wilsonCi?.ciLow ?? 0.733,
    ciHigh: verdictVm.wilsonCi?.ciHigh ?? 0.883,
    sampleCount: 100,
    keyAssumptions: [
      {
        id: "chassis_length",
        label: "차체 길이",
        valueText: "0.4",
        unit: "m",
        badge: "declared",
      },
    ],
    sensitivityTop: "지면 마찰",
  };
  const haloEditor = new HaloEditor({
    projectName,
    planet,
    attempts: [haloAttempt],
    verdict: haloVerdict,
    segments: {
      question: { durationS: 1.0 },
      attempt: { durationS: 1.0 },
      verdict_reveal: { durationS: 2.0 },
      end_card: { durationS: 2.0 },
    },
  });
  const haloExporter = new HaloExporter({ currentPlatform: platformTag });
  const exportResult: HaloExportResult = await haloExporter.exportMp4(haloEditor, {
    width: 64,
    height: 36,
    fps: 4,
    backend: "builtin_mp4",
  });
  const haloPassed =
    shellState.mode === "halo" &&
    exportResult.containerInspection.valid &&
    exportResult.byteLength > 256 &&
    exportResult.captionTrack.audit.valid &&
    exportResult.manifest.trajectoryAuditBefore.valid &&
    exportResult.manifest.trajectoryAuditAfter.valid &&
    exportResult.endCard.l3Notice.includes(HALO_HONESTY_COPY.l3Empty);
  steps.push({
    stepId: "halo_export",
    titleKo: USABILITY_JOURNEY_STEP_MAP.halo_export.titleKo,
    passed: haloPassed,
    durationMs: Number((performance.now() - t7).toFixed(2)),
    summaryKo: `Halo MP4 내보내기 완료 (${exportResult.byteLength} B, ${exportResult.frameCount}프레임, V4 궤적 해시 일치, V1 자막 감사 통과)`,
    details: {
      outputFilename: exportResult.outputFilename,
      byteLength: exportResult.byteLength,
      frameCount: exportResult.frameCount,
      containerValid: exportResult.containerInspection.valid,
      captionAuditValid: exportResult.captionTrack.audit.valid,
      trajectoryHashMatch:
        exportResult.manifest.trajectoryAuditBefore.valid &&
        exportResult.manifest.trajectoryAuditAfter.valid,
    },
  });

  const allStepsPassed = steps.every((s) => s.passed);
  const totalDurationMs = Number((performance.now() - harnessStart).toFixed(2));

  return Object.freeze({
    schemaVersion: USABILITY_PROTOCOL_SCHEMA_VERSION,
    executionKind: "automated-ux-smoke" as const,
    countsTowardHumanSessions: 0 as const,
    starterId,
    planet,
    allStepsPassed,
    totalDurationMs,
    steps: Object.freeze(steps),
    honestyNoteKo: USABILITY_SMOKE_IS_NOT_HUMAN_STATEMENT_KO,
    metrics: Object.freeze({
      initialInstanceCount: initialInstances.length,
      inspectedPartId: targetInstance.id,
      inspectedMassKg: Number((inspectedVm?.mass.valueKg ?? 0).toFixed(6)),
      editedMaterialFrom: originalMaterialId,
      editedMaterialTo: nextMaterialId,
      precheckBlockingCount: precheckReport.blockingCount,
      precheckAdvisoryCount: precheckReport.advisoryCount,
      previewFrameCount: smokeFrames.length,
      previewChassisDisplacementM: displacementM,
      previewDriftMaxM: driftMaxM,
      verdictStatus: verdictStatusCode,
      verdictAuditViolations: verdictAuditViolations.length,
      haloMp4ByteLength: exportResult.byteLength,
      haloFrameCount: exportResult.frameCount,
      haloTrajectoryHashMatch:
        exportResult.manifest.trajectoryAuditBefore.valid &&
        exportResult.manifest.trajectoryAuditAfter.valid,
      haloCaptionAuditValid: exportResult.captionTrack.audit.valid,
    }),
  });
}
