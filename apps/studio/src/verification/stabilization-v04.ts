/**
 * V-04 Stabilization Gate — P0-Only Freeze Enforcement & S1 Readiness Evaluator
 * (`apps/studio/src/verification/stabilization-v04.ts`, Issue #236).
 *
 * Authority:
 * - Issue #236 `[V-04] 안정화: P0 버그만` (Epic V, G1, `docs/plan/studio-plan.md` 9절·10절)
 * - Dependencies: V-03 (#235 non-developer usability verification), XR-07a (#223 physical headset assembly test),
 *   and XR-07b (#224 physical headset P0 fixes), feeding into V-05 (#237 S1 Go record).
 * - `docs/plan/values.md`:
 *   - V1 정직한 판정 — unmeasured human/hardware inputs stay explicitly tagged `[확인 필요]`
 *   - V3 한 번에 100% — every P0 defect resolved with issue + PR evidence and 8-item DoD compliance
 *   - V4 보여줄 수 있는 결과 — only Halo authoring/assembly blockers are patched during freeze
 *   - V5 깨끗한 출처 — provenance badges recorded for protocol defaults and gate evaluations
 * - `docs/process/done-definition.md` ("100% 완료" 8항목)
 *
 * Architectural & honesty invariants:
 * 1. **Strict P0-only stabilization freeze (Issue #236 DoD & Out-of-Scope):**
 *    During the V-04 stabilization window, ONLY `P0` defects that block Halo authoring or
 *    vehicle assembly (desktop or XR) may be patched. Every accepted P0 fix MUST have its
 *    own linked GitHub issue and PR (`1 bug = 1 issue + 1 PR`).
 *    Non-P0 items (`P1`, `P2`), improvements (`enhancement`, `refactor`, `chore`), and new
 *    features (`feature`, `type:feature`) are rejected from V-04 fixes and MUST be deferred
 *    to S2 follow-up issues (`disposition: "deferred-s2"` with `deferredS2IssueNumber`).
 * 2. **Zero open P0 defects across all S1 stabilization inputs:**
 *    Aggregates defect & verification signals from:
 *    - V-03 non-developer usability testing (`v03-usability`)
 *    - XR-07a physical/emulator headset assembly testing (`xr07a-assembly`)
 *    - XR-07b physical headset P0 triage & retest (`xr07b-p0-triage`)
 *    - Core / Engine / Studio regression suites (`core-regression`, `engine-regression`, `studio-regression`)
 *    Any open, in-progress, or blocked P0 defect (or failed/unrun regression suite) blocks V-04 pass.
 * 3. **Honest `[확인 필요]` preservation for unmeasured human/hardware inputs (V1/V3/V5):**
 *    Passing automated regression suites or emulator checks NEVER flips unmeasured V-03
 *    human sessions or XR-07a/b physical headset measurements into `"verified"`. Whenever
 *    a human or physical-hardware source is `"unverified"`, its `statusTag` MUST carry
 *    `"[확인 필요]"` and the overall V-04 gate cannot claim `"pass"` (it reports
 *    `"unverified"` when zero P0 bugs are open and regressions pass, or `"blocked"` if
 *    any P0/policy/regression violation exists).
 * 4. **Zero hardcoded gravity or liquid-density literals (W-01, FL-02a):**
 *    No planet gravity or liquid density literals appear anywhere in this module.
 */

import type { Badge, Source } from "@kinetra/schemas";

// ---------------------------------------------------------------------------
// 1. Canonical V-04 Constants & Provenance
// ---------------------------------------------------------------------------

export const V04_SCHEMA_VERSION = "1.0.0" as const;
export const V04_ISSUE_ID = "V-04" as const;
export const V04_ISSUE_NUMBER = 236 as const;
export const V04_NEXT_GO_ISSUE_ID = "V-05" as const;
export const V04_UNVERIFIED_TAG = "[확인 필요]" as const;

export const V04_DEPENDENCY_ISSUES = Object.freeze({
  v03: { id: "V-03", number: 235 },
  xr07a: { id: "XR-07a", number: 223 },
  xr07b: { id: "XR-07b", number: 224 },
  v05: { id: "V-05", number: 237 },
} as const);

export const V04_FREEZE_POLICY_STATEMENT_KO =
  "V-04 안정화 기간에는 Halo 제작과 조립을 막는 P0 버그만 버그마다 이슈와 PR로 고칩니다. 개선과 새 기능, P1/P2 항목은 모두 S2 이슈로 남깁니다." as const;

export const V04_HONESTY_STATEMENT_KO =
  "자동화 회귀 스위트와 에뮬레이터 통과는 비개발자 사용성 점검(V-03)이나 실기 헤드셋 검증(XR-07a/b)을 대체하지 못하며, 미측정 항목은 [확인 필요]로 유지합니다." as const;

export interface V04Provenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const V04_PROTOCOL_PROVENANCE: V04Provenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra V-04 P0-only stabilization gate (Issue #236, docs/plan/studio-plan.md 9–10절, docs/process/done-definition.md)",
  }),
});

/** Canonical 8-item "100% 완료" definition (`docs/process/done-definition.md`). */
export const V04_DONE_DEFINITION_IDS = [
  "dod_1_checkboxes_with_evidence",
  "dod_2_tests_and_green_ci",
  "dod_3_visual_or_repro_seed",
  "dod_4_docs_match_code",
  "dod_5_asset_dependency_ledger",
  "dod_6_no_stubs_or_todos",
  "dod_7_number_provenance_badge",
  "dod_8_out_of_scope_new_issue",
] as const;
export type V04DoneDefinitionId = (typeof V04_DONE_DEFINITION_IDS)[number];

export const V04_DONE_DEFINITION_LABELS_KO: Readonly<Record<V04DoneDefinitionId, string>> = Object.freeze({
  dod_1_checkboxes_with_evidence: "이슈 DoD 체크박스가 모두 증거와 함께 닫혔다",
  dod_2_tests_and_green_ci: "테스트가 있고 CI가 초록이다. 단언을 약하게 고치지 않았다",
  dod_3_visual_or_repro_seed: "화면·시각 변경은 스크린샷이나 영상, 엔진 변경은 재현 명령과 시드가 붙었다",
  dod_4_docs_match_code: "문서(README, docs/, 스키마)가 코드와 맞는다",
  dod_5_asset_dependency_ledger: "에셋·의존성은 원장과 라이선스 기록이 있다",
  dod_6_no_stubs_or_todos: "TODO, 스텁, 목, 가짜 대체 경로가 없다",
  dod_7_number_provenance_badge: "새 수치에는 출처나 값 배지가 있다",
  dod_8_out_of_scope_new_issue: "DoD 밖에서 발견한 일은 고치지 않고 새 이슈로 남겼다",
});

// ---------------------------------------------------------------------------
// 2. Domain Types: Change Freeze, Defects, Verification Sources, Regressions
// ---------------------------------------------------------------------------

export const STABILIZATION_SEVERITIES = ["P0", "P1", "P2"] as const;
export type StabilizationSeverity = (typeof STABILIZATION_SEVERITIES)[number];

export const STABILIZATION_CHANGE_KINDS = [
  "bugfix",
  "feature",
  "enhancement",
  "refactor",
  "chore",
  "docs",
] as const;
export type StabilizationChangeKind = (typeof STABILIZATION_CHANGE_KINDS)[number];

export const STABILIZATION_BLOCKER_SCOPES = [
  "halo-authoring",
  "desktop-assembly",
  "xr-assembly",
  "core-engine-regression",
  "non-blocking",
] as const;
export type StabilizationBlockerScope = (typeof STABILIZATION_BLOCKER_SCOPES)[number];

/** Scopes that qualify as Halo 제작 또는 조립(및 핵심 시뮬 회귀)을 막는 P0 결함. */
export const FREEZE_ALLOWED_P0_SCOPES: readonly StabilizationBlockerScope[] = Object.freeze([
  "halo-authoring",
  "desktop-assembly",
  "xr-assembly",
  "core-engine-regression",
]);

export const STABILIZATION_DEFECT_SOURCES = [
  "v03-usability",
  "xr07a-assembly",
  "xr07b-p0-triage",
  "core-regression",
  "engine-regression",
  "studio-regression",
] as const;
export type StabilizationDefectSource = (typeof STABILIZATION_DEFECT_SOURCES)[number];

export const STABILIZATION_DEFECT_STATUSES = [
  "open",
  "in-progress",
  "fixed-verified",
  "deferred-s2",
  "wontfix-duplicate",
] as const;
export type StabilizationDefectStatus = (typeof STABILIZATION_DEFECT_STATUSES)[number];

export const SOURCE_EVIDENCE_STATUSES = [
  "verified",
  "unverified",
  "failed",
  "blocked",
] as const;
export type SourceEvidenceStatus = (typeof SOURCE_EVIDENCE_STATUSES)[number];

export const REGRESSION_SUITE_IDS = [
  "core",
  "engine",
  "studio",
] as const;
export type RegressionSuiteId = (typeof REGRESSION_SUITE_IDS)[number];

export const REGRESSION_RUN_STATUSES = [
  "pass",
  "fail",
  "not-run",
] as const;
export type RegressionRunStatus = (typeof REGRESSION_RUN_STATUSES)[number];

export const V04_GATE_VERDICTS = [
  "pass",
  "unverified",
  "blocked",
] as const;
export type V04GateVerdict = (typeof V04_GATE_VERDICTS)[number];

/** Candidate change/PR evaluated against the V-04 P0-only stabilization freeze. */
export interface StabilizationChangeProposal {
  readonly id: string;
  readonly title: string;
  readonly kind: StabilizationChangeKind;
  readonly severity: StabilizationSeverity;
  readonly blockerScope: StabilizationBlockerScope;
  readonly issueNumber: number | null;
  readonly prNumber: number | null;
  readonly labels: readonly string[];
  readonly touchesNewFeatureSurface?: boolean;
  readonly includesUnrequestedEnhancement?: boolean;
  readonly retestVerified?: boolean;
  readonly doneDefinitionSatisfied?: Readonly<Partial<Record<V04DoneDefinitionId, boolean>>>;
}

export type FreezeRejectionCode =
  | "NON_P0_SEVERITY"
  | "DISALLOWED_CHANGE_KIND"
  | "FEATURE_CREEP_LABEL"
  | "NEW_FEATURE_SURFACE"
  | "UNREQUESTED_ENHANCEMENT"
  | "NON_BLOCKING_SCOPE"
  | "MISSING_ISSUE_LINK"
  | "MISSING_PR_LINK"
  | "INCOMPLETE_DONE_DEFINITION";

export interface FreezePolicyDecision {
  readonly proposalId: string;
  readonly allowedInV04: boolean;
  readonly recommendedDisposition: "accept-v04-p0-fix" | "defer-to-s2-issue" | "reject-until-evidence-complete";
  readonly rejectionCodes: readonly FreezeRejectionCode[];
  readonly reasonsKo: readonly string[];
}

/** Tracked defect originating from V-03 usability, XR-07a/b headset tests, or regression checks. */
export interface StabilizationDefectRecord {
  readonly id: string;
  readonly title: string;
  readonly source: StabilizationDefectSource;
  readonly severity: StabilizationSeverity;
  readonly blockerScope: StabilizationBlockerScope;
  readonly status: StabilizationDefectStatus;
  readonly issueNumber: number | null;
  readonly fixPrNumber: number | null;
  readonly deferredS2IssueNumber: number | null;
  /** True when the fix was retested on the target surface (or emulator when physical HW is unverified). */
  readonly retestPassed: boolean;
  readonly retestEvidenceRef: string | null;
  /** True when defect verification still awaits physical headset / real human retest. */
  readonly requiresPhysicalOrHumanRetest: boolean;
  readonly notesKo: string;
}

/** Evidence status of one upstream human/hardware verification source (V-03, XR-07a, XR-07b). */
export interface UpstreamVerificationSourceStatus {
  readonly sourceId: "v03-usability" | "xr07a-assembly" | "xr07b-p0-triage";
  readonly issueId: "V-03" | "XR-07a" | "XR-07b";
  readonly issueNumber: number;
  readonly status: SourceEvidenceStatus;
  /** Must include `"[확인 필요]"` whenever `status === "unverified"`. */
  readonly statusTag: string;
  readonly humanOrHardwareMeasured: boolean;
  readonly automatedBaselinePassed: boolean;
  readonly openP0CountReported: number;
  readonly evidenceRef: string | null;
  readonly honestyNoteKo: string;
}

/** Execution summary for one required automated regression suite (`core`, `engine`, `studio`). */
export interface RegressionSuiteResult {
  readonly suite: RegressionSuiteId;
  readonly status: RegressionRunStatus;
  readonly command: string;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly skippedTests: number;
  readonly commitSha: string | null;
  readonly executedAtIso: string | null;
}

/** Full input snapshot to evaluate the V-04 stabilization gate. */
export interface V04StabilizationSnapshot {
  readonly schemaVersion: typeof V04_SCHEMA_VERSION;
  readonly gateId: string;
  readonly evaluatedAtIso: string;
  readonly freezeActive: boolean;
  readonly provenance: V04Provenance;
  readonly upstreamSources: readonly UpstreamVerificationSourceStatus[];
  readonly regressionSuites: readonly RegressionSuiteResult[];
  readonly defects: readonly StabilizationDefectRecord[];
  readonly changeProposals: readonly StabilizationChangeProposal[];
}

export type V04GateFindingSeverity = "error" | "unverified" | "info";

export type V04GateFindingCode =
  | "OPEN_P0_DEFECT"
  | "P0_MISSING_ISSUE_OR_PR"
  | "P0_MISSING_RETEST_EVIDENCE"
  | "P0_DUPLICATE_PR_FOR_MULTIPLE_BUGS"
  | "NON_P0_MODIFIED_IN_V04"
  | "NON_P0_MISSING_S2_DEFERRAL"
  | "FREEZE_POLICY_VIOLATION"
  | "REGRESSION_SUITE_MISSING"
  | "REGRESSION_SUITE_NOT_PASSED"
  | "UPSTREAM_SOURCE_MISSING"
  | "UPSTREAM_SOURCE_FAILED_OR_BLOCKED"
  | "UPSTREAM_SOURCE_UNVERIFIED"
  | "UPSTREAM_UNVERIFIED_MISSING_TAG"
  | "UPSTREAM_VERIFIED_WITHOUT_MEASUREMENT"
  | "UPSTREAM_OPEN_P0_MISMATCH"
  | "P0_RETEST_PENDING_HUMAN_OR_HARDWARE";

export interface V04GateFinding {
  readonly code: V04GateFindingCode;
  readonly severity: V04GateFindingSeverity;
  readonly path: string;
  readonly messageKo: string;
}

export interface V04StabilizationCounts {
  readonly totalDefects: number;
  readonly p0Total: number;
  readonly p0Open: number;
  readonly p0FixedVerified: number;
  readonly p0AwaitingHumanOrHardwareRetest: number;
  readonly nonP0Total: number;
  readonly nonP0DeferredToS2: number;
  readonly nonP0MissingS2Issue: number;
  readonly proposalsEvaluated: number;
  readonly proposalsAccepted: number;
  readonly proposalsRejectedOrDeferred: number;
  readonly regressionSuitesPassed: number;
  readonly regressionSuitesTotal: number;
  readonly upstreamVerifiedCount: number;
  readonly upstreamUnverifiedCount: number;
  readonly upstreamFailedOrBlockedCount: number;
}

export interface V04StabilizationEvaluation {
  readonly schemaVersion: typeof V04_SCHEMA_VERSION;
  readonly issueId: typeof V04_ISSUE_ID;
  readonly issueNumber: typeof V04_ISSUE_NUMBER;
  readonly gateId: string;
  readonly verdict: V04GateVerdict;
  /** Ready for V-05 Go sign-off with zero unverified human/hardware gaps. */
  readonly readyForS1GoSignoff: boolean;
  /** True when software-side stabilization invariants hold (0 open P0, 0 freeze violations, all regressions green). */
  readonly softwareStabilizationGreen: boolean;
  readonly statusTag: string;
  readonly honestyBannerKo: string;
  readonly freezePolicyStatementKo: string;
  readonly unverifiedItems: readonly string[];
  readonly counts: V04StabilizationCounts;
  readonly proposalDecisions: readonly FreezePolicyDecision[];
  readonly findings: readonly V04GateFinding[];
  readonly fixPrList: readonly {
    readonly defectId: string;
    readonly title: string;
    readonly source: StabilizationDefectSource;
    readonly issueNumber: number;
    readonly prNumber: number;
    readonly retestEvidenceRef: string | null;
  }[];
  readonly deferredS2List: readonly {
    readonly defectId: string;
    readonly title: string;
    readonly severity: StabilizationSeverity;
    readonly source: StabilizationDefectSource;
    readonly s2IssueNumber: number;
  }[];
}

// ---------------------------------------------------------------------------
// 3. Freeze Policy Helpers
// ---------------------------------------------------------------------------

const FEATURE_CREEP_LABELS: Readonly<Record<string, true>> = Object.freeze({
  "type:feature": true,
  "type:enhancement": true,
  feature: true,
  enhancement: true,
  "stage:S2-mission": true,
  "stage:S3-comic": true,
  "stage:S4-multi": true,
  "stage:S5-hardware": true,
  "prio:P1": true,
  "prio:P2": true,
});

const REQUIRED_UPSTREAM_SOURCE_IDS: readonly UpstreamVerificationSourceStatus["sourceId"][] = Object.freeze([
  "v03-usability",
  "xr07a-assembly",
  "xr07b-p0-triage",
]);

function isPositiveInt(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * Evaluate a single proposed change/PR against the V-04 P0-only stabilization freeze.
 *
 * Rules (`Issue #236`):
 * - Must be `severity === "P0"`.
 * - Must be `kind === "bugfix"` (no features, enhancements, refactors, or chores).
 * - Must not carry feature-creep or non-P0 labels (`type:feature`, `prio:P1`, `stage:S2-*`, etc.).
 * - Must not introduce a new feature surface or unrequested enhancement.
 * - Must target a Halo authoring, assembly (desktop/XR), or core/engine regression blocker.
 * - Must link a dedicated GitHub issue AND PR (`1 bug = 1 issue + 1 PR`).
 * - If `doneDefinitionSatisfied` is provided, all 8 DoD items must be true.
 */
export function evaluateChangeProposalAgainstFreeze(
  proposal: StabilizationChangeProposal,
): FreezePolicyDecision {
  const rejectionCodes: FreezeRejectionCode[] = [];
  const reasonsKo: string[] = [];

  let scopeOrKindRejected = false;

  if (proposal.severity !== "P0") {
    scopeOrKindRejected = true;
    rejectionCodes.push("NON_P0_SEVERITY");
    reasonsKo.push(
      `심각도 ${proposal.severity} 항목은 V-04 안정화 범위 밖입니다. S2 이슈로 이관해야 합니다.`,
    );
  }

  if (proposal.kind !== "bugfix") {
    scopeOrKindRejected = true;
    rejectionCodes.push("DISALLOWED_CHANGE_KIND");
    reasonsKo.push(
      `변경 유형 '${proposal.kind}'은(는) 안정화 동결 기간에 허용되지 않습니다(P0 버그 수정만 허용).`,
    );
  }

  const forbiddenLabels = proposal.labels.filter((label) => Object.prototype.hasOwnProperty.call(FEATURE_CREEP_LABELS, label));
  if (forbiddenLabels.length > 0) {
    scopeOrKindRejected = true;
    rejectionCodes.push("FEATURE_CREEP_LABEL");
    reasonsKo.push(
      `동결 기간 금지 라벨(${forbiddenLabels.join(", ")})이 포함되어 있습니다. S2 이슈로 분리해야 합니다.`,
    );
  }

  if (proposal.touchesNewFeatureSurface === true) {
    scopeOrKindRejected = true;
    rejectionCodes.push("NEW_FEATURE_SURFACE");
    reasonsKo.push("새 기능 표면을 추가하는 변경은 V-04 범위 밖입니다.");
  }

  if (proposal.includesUnrequestedEnhancement === true) {
    scopeOrKindRejected = true;
    rejectionCodes.push("UNREQUESTED_ENHANCEMENT");
    reasonsKo.push("요청되지 않은 개선 사항이 포함되어 있습니다. 별도 S2 이슈로 분리해야 합니다.");
  }

  if (!FREEZE_ALLOWED_P0_SCOPES.includes(proposal.blockerScope)) {
    scopeOrKindRejected = true;
    rejectionCodes.push("NON_BLOCKING_SCOPE");
    reasonsKo.push(
      "Halo 제작·조립 또는 핵심 회귀를 막지 않는 항목은 V-04 수정 대상이 아닙니다(S2 이관 필요).",
    );
  }

  if (!isPositiveInt(proposal.issueNumber)) {
    rejectionCodes.push("MISSING_ISSUE_LINK");
    reasonsKo.push("버그마다 개별 GitHub 이슈 번호가 연결되어야 합니다.");
  }

  if (!isPositiveInt(proposal.prNumber)) {
    rejectionCodes.push("MISSING_PR_LINK");
    reasonsKo.push("버그마다 개별 수정 PR 번호가 연결되어야 합니다.");
  }

  if (proposal.doneDefinitionSatisfied !== undefined) {
    const missingDod = V04_DONE_DEFINITION_IDS.filter(
      (id) => proposal.doneDefinitionSatisfied?.[id] !== true,
    );
    if (missingDod.length > 0) {
      rejectionCodes.push("INCOMPLETE_DONE_DEFINITION");
      reasonsKo.push(
        `"100% 완료" 8항목 미충족: ${missingDod.map((id) => V04_DONE_DEFINITION_LABELS_KO[id]).join("; ")}`,
      );
    }
  }

  if (rejectionCodes.length === 0) {
    return Object.freeze({
      proposalId: proposal.id,
      allowedInV04: true,
      recommendedDisposition: "accept-v04-p0-fix",
      rejectionCodes: Object.freeze([]),
      reasonsKo: Object.freeze([]),
    });
  }

  return Object.freeze({
    proposalId: proposal.id,
    allowedInV04: false,
    recommendedDisposition: scopeOrKindRejected
      ? "defer-to-s2-issue"
      : "reject-until-evidence-complete",
    rejectionCodes: Object.freeze(rejectionCodes),
    reasonsKo: Object.freeze(reasonsKo),
  });
}

// ---------------------------------------------------------------------------
// 4. Honest Unverified Template Builder
// ---------------------------------------------------------------------------

export interface CreateV04SnapshotOptions {
  readonly gateId: string;
  readonly evaluatedAtIso: string;
  readonly commitSha?: string | null;
}

/**
 * Create a baseline V-04 stabilization snapshot with honest `[확인 필요]` placeholders
 * for V-03 human usability sessions and XR-07a/b physical headset measurements.
 */
export function createInitialV04Snapshot(
  options: CreateV04SnapshotOptions,
): V04StabilizationSnapshot {
  const commitSha = options.commitSha ?? null;
  const upstreamSources: readonly UpstreamVerificationSourceStatus[] = Object.freeze([
    Object.freeze({
      sourceId: "v03-usability" as const,
      issueId: "V-03" as const,
      issueNumber: V04_DEPENDENCY_ISSUES.v03.number,
      status: "unverified" as const,
      statusTag: `${V04_UNVERIFIED_TAG} 비개발자 3명 사용성 점검 미완료`,
      humanOrHardwareMeasured: false,
      automatedBaselinePassed: true,
      openP0CountReported: 0,
      evidenceRef: null,
      honestyNoteKo:
        "자동화 스튜디오 UX 스모크만 통과했으며 실제 비개발자 3명 세션은 미측정입니다 [확인 필요].",
    }),
    Object.freeze({
      sourceId: "xr07a-assembly" as const,
      issueId: "XR-07a" as const,
      issueNumber: V04_DEPENDENCY_ISSUES.xr07a.number,
      status: "unverified" as const,
      statusTag: `${V04_UNVERIFIED_TAG} 실기 XR 헤드셋 미확보(에뮬레이터 기준선만 통과)`,
      humanOrHardwareMeasured: false,
      automatedBaselinePassed: true,
      openP0CountReported: 0,
      evidenceRef: null,
      honestyNoteKo:
        "WebXR 에뮬레이터 4륜차 조립 기준선만 확인되었으며 실기 헤드셋 측정은 미완료입니다 [확인 필요].",
    }),
    Object.freeze({
      sourceId: "xr07b-p0-triage" as const,
      issueId: "XR-07b" as const,
      issueNumber: V04_DEPENDENCY_ISSUES.xr07b.number,
      status: "unverified" as const,
      statusTag: `${V04_UNVERIFIED_TAG} 실기 기반 P0 재시험 대기`,
      humanOrHardwareMeasured: false,
      automatedBaselinePassed: true,
      openP0CountReported: 0,
      evidenceRef: null,
      honestyNoteKo:
        "실기 헤드셋 조립 테스트 결과에 따른 P0 트리아지·재시험이 아직 수행되지 않았습니다 [확인 필요].",
    }),
  ]);

  const regressionSuites: readonly RegressionSuiteResult[] = Object.freeze([
    Object.freeze({
      suite: "core" as const,
      status: "not-run" as const,
      command: "uv run pytest packages/core -q",
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      commitSha,
      executedAtIso: null,
    }),
    Object.freeze({
      suite: "engine" as const,
      status: "not-run" as const,
      command: "uv run pytest packages/engine -q",
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      commitSha,
      executedAtIso: null,
    }),
    Object.freeze({
      suite: "studio" as const,
      status: "not-run" as const,
      command: "pnpm --filter @kinetra/studio lint && pnpm --filter @kinetra/studio test && pnpm --filter @kinetra/studio build",
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      commitSha,
      executedAtIso: null,
    }),
  ]);

  return Object.freeze({
    schemaVersion: V04_SCHEMA_VERSION,
    gateId: options.gateId,
    evaluatedAtIso: options.evaluatedAtIso,
    freezeActive: true,
    provenance: V04_PROTOCOL_PROVENANCE,
    upstreamSources,
    regressionSuites,
    defects: Object.freeze([]),
    changeProposals: Object.freeze([]),
  });
}

// ---------------------------------------------------------------------------
// 5. Core Gate Evaluator & Stateful Controller (`V04StabilizationGate`)
// ---------------------------------------------------------------------------

/**
 * Evaluate a complete V-04 stabilization snapshot deterministically.
 *
 * Verdict rules:
 * - `"blocked"`: Any error finding exists (open P0 defect, missing issue/PR/retest for fixed P0,
 *   shared PR across multiple P0 bugs, non-P0 modified in V-04 or missing S2 deferral issue,
 *   freeze policy violation on any proposal, missing/failed/unrun regression suite,
 *   failed/blocked upstream source, or fabricated verification claim without measurement).
 * - `"unverified"`: Zero error findings (software stabilization is green), BUT at least one
 *   upstream human/hardware source (`V-03`, `XR-07a`, `XR-07b`) or P0 human/hardware retest
 *   is still `[확인 필요]`.
 * - `"pass"`: Zero error findings AND zero unverified human/hardware items. Ready for V-05 Go.
 */
export function evaluateV04StabilizationGate(
  snapshot: V04StabilizationSnapshot,
): V04StabilizationEvaluation {
  const findings: V04GateFinding[] = [];
  const unverifiedItems: string[] = [];

  // 1. Evaluate freeze policy for all change proposals
  const proposalDecisions = snapshot.changeProposals.map((proposal) =>
    evaluateChangeProposalAgainstFreeze(proposal),
  );

  let proposalsAccepted = 0;
  let proposalsRejectedOrDeferred = 0;

  for (let i = 0; i < proposalDecisions.length; i += 1) {
    const decision = proposalDecisions[i]!;
    if (decision.allowedInV04) {
      proposalsAccepted += 1;
    } else {
      proposalsRejectedOrDeferred += 1;
      if (snapshot.freezeActive) {
        findings.push({
          code: "FREEZE_POLICY_VIOLATION",
          severity: "error",
          path: `changeProposals[${i}] (${decision.proposalId})`,
          messageKo: `V-04 동결 위반(${decision.proposalId}): ${decision.reasonsKo.join(" ")}`,
        });
      }
    }
  }

  // 2. Validate defects (P0 zero-open + 1 bug = 1 issue + 1 PR; non-P0 deferred to S2)
  let p0Total = 0;
  let p0Open = 0;
  let p0FixedVerified = 0;
  let p0AwaitingHumanOrHardwareRetest = 0;
  let nonP0Total = 0;
  let nonP0DeferredToS2 = 0;
  let nonP0MissingS2Issue = 0;

  const p0PrToDefectId = new Map<number, string>();
  const openP0BySource = new Map<StabilizationDefectSource, number>();
  const fixPrList: {
    readonly defectId: string;
    readonly title: string;
    readonly source: StabilizationDefectSource;
    readonly issueNumber: number;
    readonly prNumber: number;
    readonly retestEvidenceRef: string | null;
  }[] = [];
  const deferredS2List: {
    readonly defectId: string;
    readonly title: string;
    readonly severity: StabilizationSeverity;
    readonly source: StabilizationDefectSource;
    readonly s2IssueNumber: number;
  }[] = [];

  for (let i = 0; i < snapshot.defects.length; i += 1) {
    const defect = snapshot.defects[i]!;
    const path = `defects[${i}] (${defect.id})`;

    if (defect.severity === "P0") {
      p0Total += 1;

      if (defect.status === "open" || defect.status === "in-progress") {
        p0Open += 1;
        openP0BySource.set(defect.source, (openP0BySource.get(defect.source) ?? 0) + 1);
        findings.push({
          code: "OPEN_P0_DEFECT",
          severity: "error",
          path,
          messageKo: `미해결 P0 결함이 남아 있습니다: [${defect.id}] ${defect.title} (상태: ${defect.status}, 출처: ${defect.source}).`,
        });
      } else if (defect.status === "fixed-verified") {
        if (!isPositiveInt(defect.issueNumber) || !isPositiveInt(defect.fixPrNumber)) {
          findings.push({
            code: "P0_MISSING_ISSUE_OR_PR",
            severity: "error",
            path,
            messageKo: `수정된 P0 결함 [${defect.id}]에 개별 GitHub 이슈 번호 또는 수정 PR 번호가 없습니다(버그마다 이슈와 PR 필수).`,
          });
        } else {
          const existingDefect = p0PrToDefectId.get(defect.fixPrNumber);
          if (existingDefect !== undefined && existingDefect !== defect.id) {
            findings.push({
              code: "P0_DUPLICATE_PR_FOR_MULTIPLE_BUGS",
              severity: "error",
              path,
              messageKo: `PR #${defect.fixPrNumber}가 여러 P0 결함(${existingDefect}, ${defect.id})에 중복 연결되었습니다(버그마다 개별 PR 필수).`,
            });
          } else {
            p0PrToDefectId.set(defect.fixPrNumber, defect.id);
          }

          fixPrList.push({
            defectId: defect.id,
            title: defect.title,
            source: defect.source,
            issueNumber: defect.issueNumber,
            prNumber: defect.fixPrNumber,
            retestEvidenceRef: defect.retestEvidenceRef,
          });
        }

        if (!defect.retestPassed || !defect.retestEvidenceRef || defect.retestEvidenceRef.trim() === "") {
          findings.push({
            code: "P0_MISSING_RETEST_EVIDENCE",
            severity: "error",
            path,
            messageKo: `수정된 P0 결함 [${defect.id}]의 재시험 통과 및 증거 링크가 없습니다.`,
          });
        } else {
          p0FixedVerified += 1;
        }

        if (defect.requiresPhysicalOrHumanRetest) {
          p0AwaitingHumanOrHardwareRetest += 1;
          const label = `[${defect.id}] ${defect.title} — 실기/사람 재시험 ${V04_UNVERIFIED_TAG}`;
          unverifiedItems.push(label);
          findings.push({
            code: "P0_RETEST_PENDING_HUMAN_OR_HARDWARE",
            severity: "unverified",
            path,
            messageKo: `${label}`,
          });
        }
      } else if (defect.status === "deferred-s2") {
        // P0 blockers cannot be silently deferred to S2 during V-04
        p0Open += 1;
        openP0BySource.set(defect.source, (openP0BySource.get(defect.source) ?? 0) + 1);
        findings.push({
          code: "OPEN_P0_DEFECT",
          severity: "error",
          path,
          messageKo: `P0 막힘 결함 [${defect.id}]은(는) S2로 연기할 수 없습니다. V-04에서 수정·검증해야 합니다.`,
        });
      }
    } else {
      // Non-P0 (P1 / P2) must NOT be fixed in V-04; must be deferred to an S2 issue
      nonP0Total += 1;
      if (defect.status === "fixed-verified" || isPositiveInt(defect.fixPrNumber)) {
        findings.push({
          code: "NON_P0_MODIFIED_IN_V04",
          severity: "error",
          path,
          messageKo: `비-P0 결함(${defect.severity}) [${defect.id}]이(가) V-04에서 수정되었습니다. 개선/비-P0 항목은 S2 이슈로 남겨야 합니다.`,
        });
      } else if (defect.status === "deferred-s2") {
        if (isPositiveInt(defect.deferredS2IssueNumber)) {
          nonP0DeferredToS2 += 1;
          deferredS2List.push({
            defectId: defect.id,
            title: defect.title,
            severity: defect.severity,
            source: defect.source,
            s2IssueNumber: defect.deferredS2IssueNumber,
          });
        } else {
          nonP0MissingS2Issue += 1;
          findings.push({
            code: "NON_P0_MISSING_S2_DEFERRAL",
            severity: "error",
            path,
            messageKo: `비-P0 항목 [${defect.id}]이(가) S2 이관 상태지만 S2 이슈 번호가 비어 있습니다.`,
          });
        }
      } else if (defect.status !== "wontfix-duplicate") {
        nonP0MissingS2Issue += 1;
        findings.push({
          code: "NON_P0_MISSING_S2_DEFERRAL",
          severity: "error",
          path,
          messageKo: `비-P0 항목(${defect.severity}) [${defect.id}]이(가) 아직 S2 이슈로 이관되지 않았습니다(현재 상태: ${defect.status}).`,
        });
      }
    }
  }

  // 3. Validate required regression suites (core, engine, studio)
  const regressionById = new Map<RegressionSuiteId, RegressionSuiteResult>();
  for (const suiteResult of snapshot.regressionSuites) {
    regressionById.set(suiteResult.suite, suiteResult);
  }

  let regressionSuitesPassed = 0;
  for (const requiredSuite of REGRESSION_SUITE_IDS) {
    const result = regressionById.get(requiredSuite);
    if (!result) {
      findings.push({
        code: "REGRESSION_SUITE_MISSING",
        severity: "error",
        path: `regressionSuites.${requiredSuite}`,
        messageKo: `필수 회귀 스위트 '${requiredSuite}' 결과가 누락되었습니다.`,
      });
      continue;
    }

    if (result.status !== "pass" || result.failedTests > 0 || result.passedTests <= 0) {
      findings.push({
        code: "REGRESSION_SUITE_NOT_PASSED",
        severity: "error",
        path: `regressionSuites.${requiredSuite}`,
        messageKo: `회귀 스위트 '${requiredSuite}'가 통과하지 않았습니다(status=${result.status}, passed=${result.passedTests}, failed=${result.failedTests}).`,
      });
    } else {
      regressionSuitesPassed += 1;
    }
  }

  // 4. Validate upstream verification sources (V-03, XR-07a, XR-07b) with honest [확인 필요] preservation
  const upstreamById = new Map<
    UpstreamVerificationSourceStatus["sourceId"],
    UpstreamVerificationSourceStatus
  >();
  for (const src of snapshot.upstreamSources) {
    upstreamById.set(src.sourceId, src);
  }

  let upstreamVerifiedCount = 0;
  let upstreamUnverifiedCount = 0;
  let upstreamFailedOrBlockedCount = 0;

  for (const requiredSourceId of REQUIRED_UPSTREAM_SOURCE_IDS) {
    const src = upstreamById.get(requiredSourceId);
    if (!src) {
      findings.push({
        code: "UPSTREAM_SOURCE_MISSING",
        severity: "error",
        path: `upstreamSources.${requiredSourceId}`,
        messageKo: `선행 검증 출처 '${requiredSourceId}' 상태가 누락되었습니다.`,
      });
      continue;
    }

    const path = `upstreamSources.${src.sourceId}`;

    // Cross-check reported open P0 count against tracked defects
    const trackedOpenForSource = openP0BySource.get(src.sourceId) ?? 0;
    if (src.openP0CountReported > 0 && trackedOpenForSource === 0) {
      findings.push({
        code: "UPSTREAM_OPEN_P0_MISMATCH",
        severity: "error",
        path,
        messageKo: `${src.issueId}(#${src.issueNumber})에서 열린 P0 결함 ${src.openP0CountReported}건을 보고했으나 defects 목록에 열린 P0가 기록되지 않았습니다.`,
      });
    }

    if (src.status === "failed" || src.status === "blocked") {
      upstreamFailedOrBlockedCount += 1;
      findings.push({
        code: "UPSTREAM_SOURCE_FAILED_OR_BLOCKED",
        severity: "error",
        path,
        messageKo: `선행 검증 ${src.issueId}(#${src.issueNumber}) 상태가 '${src.status}'입니다.`,
      });
    } else if (src.status === "verified") {
      if (!src.humanOrHardwareMeasured || !src.evidenceRef || src.evidenceRef.trim() === "") {
        findings.push({
          code: "UPSTREAM_VERIFIED_WITHOUT_MEASUREMENT",
          severity: "error",
          path,
          messageKo: `${src.issueId}(#${src.issueNumber})가 'verified'로 표시되었으나 실제 사람/실기 측정 여부(humanOrHardwareMeasured) 또는 증거 링크가 없습니다. 미측정 항목은 '${V04_UNVERIFIED_TAG}'로 유지해야 합니다.`,
        });
      } else {
        upstreamVerifiedCount += 1;
      }
    } else if (src.status === "unverified") {
      upstreamUnverifiedCount += 1;
      if (!src.statusTag.includes(V04_UNVERIFIED_TAG)) {
        findings.push({
          code: "UPSTREAM_UNVERIFIED_MISSING_TAG",
          severity: "error",
          path,
          messageKo: `미측정 선행 검증 ${src.issueId}(#${src.issueNumber})의 statusTag에 '${V04_UNVERIFIED_TAG}' 표기가 빠져 있습니다.`,
        });
      }
      const itemLabel = `${src.issueId}(#${src.issueNumber}): ${src.statusTag}`;
      unverifiedItems.push(itemLabel);
      findings.push({
        code: "UPSTREAM_SOURCE_UNVERIFIED",
        severity: "unverified",
        path,
        messageKo: `${itemLabel} — ${src.honestyNoteKo}`,
      });
    }
  }

  // 5. Derive overall verdict & honesty banner
  const errorCount = findings.filter((f) => f.severity === "error").length;
  const softwareStabilizationGreen = errorCount === 0;

  let verdict: V04GateVerdict;
  let statusTag: string;
  let honestyBannerKo: string;

  if (errorCount > 0) {
    verdict = "blocked";
    statusTag = `차단됨 (오류 ${errorCount}건, 열린 P0 ${p0Open}건)`;
    honestyBannerKo =
      `V-04 안정화 게이트 차단됨: 열린 P0 결함 ${p0Open}건 또는 동결/회귀 위반 ${errorCount}건을 먼저 해소해야 합니다.`;
  } else if (unverifiedItems.length > 0) {
    verdict = "unverified";
    statusTag = `${V04_UNVERIFIED_TAG} 소프트웨어 안정화 통과, 실기/사람 입력 ${unverifiedItems.length}건 미측정`;
    honestyBannerKo =
      `${V04_UNVERIFIED_TAG} 자동화 회귀(core/engine/studio)와 P0 전용 동결 규칙은 통과했으나, 사람/실기 검증 ${unverifiedItems.length}건이 미측정 상태입니다. ${V04_HONESTY_STATEMENT_KO}`;
  } else {
    verdict = "pass";
    statusTag = "통과 (열린 P0 0건, 모든 회귀 및 실기/사람 입력 검증 완료)";
    honestyBannerKo =
      "V-04 안정화 게이트 통과: 열린 P0 결함 0건, 비-P0 항목 S2 이관 완료, 회귀 스위트 및 선행 검증 증거가 모두 확인되었습니다.";
  }

  return Object.freeze({
    schemaVersion: V04_SCHEMA_VERSION,
    issueId: V04_ISSUE_ID,
    issueNumber: V04_ISSUE_NUMBER,
    gateId: snapshot.gateId,
    verdict,
    readyForS1GoSignoff: verdict === "pass",
    softwareStabilizationGreen,
    statusTag,
    honestyBannerKo,
    freezePolicyStatementKo: V04_FREEZE_POLICY_STATEMENT_KO,
    unverifiedItems: Object.freeze(unverifiedItems),
    counts: Object.freeze({
      totalDefects: snapshot.defects.length,
      p0Total,
      p0Open,
      p0FixedVerified,
      p0AwaitingHumanOrHardwareRetest,
      nonP0Total,
      nonP0DeferredToS2,
      nonP0MissingS2Issue,
      proposalsEvaluated: proposalDecisions.length,
      proposalsAccepted,
      proposalsRejectedOrDeferred,
      regressionSuitesPassed,
      regressionSuitesTotal: REGRESSION_SUITE_IDS.length,
      upstreamVerifiedCount,
      upstreamUnverifiedCount,
      upstreamFailedOrBlockedCount,
    }),
    proposalDecisions: Object.freeze(proposalDecisions),
    findings: Object.freeze(findings),
    fixPrList: Object.freeze(fixPrList),
    deferredS2List: Object.freeze(deferredS2List),
  });
}

/**
 * Stateful V-04 Stabilization Gate controller for tracking P0-only freeze proposals,
 * defect triage/fixes, upstream verification status (V-03, XR-07a/b), and regression runs.
 */
export class V04StabilizationGate {
  private readonly gateId: string;
  private evaluatedAtIso: string;
  private freezeActive: boolean;
  private readonly upstreamSources = new Map<
    UpstreamVerificationSourceStatus["sourceId"],
    UpstreamVerificationSourceStatus
  >();
  private readonly regressionSuites = new Map<RegressionSuiteId, RegressionSuiteResult>();
  private readonly defects = new Map<string, StabilizationDefectRecord>();
  private readonly changeProposals = new Map<string, StabilizationChangeProposal>();

  constructor(options: CreateV04SnapshotOptions & { readonly initialSnapshot?: V04StabilizationSnapshot }) {
    const base = options.initialSnapshot ?? createInitialV04Snapshot(options);
    this.gateId = base.gateId;
    this.evaluatedAtIso = base.evaluatedAtIso;
    this.freezeActive = base.freezeActive;
    for (const src of base.upstreamSources) {
      this.upstreamSources.set(src.sourceId, src);
    }
    for (const suite of base.regressionSuites) {
      this.regressionSuites.set(suite.suite, suite);
    }
    for (const defect of base.defects) {
      this.defects.set(defect.id, defect);
    }
    for (const proposal of base.changeProposals) {
      this.changeProposals.set(proposal.id, proposal);
    }
  }

  /** Record or update an upstream verification source (V-03, XR-07a, XR-07b). */
  setUpstreamSourceStatus(status: UpstreamVerificationSourceStatus): void {
    this.upstreamSources.set(status.sourceId, Object.freeze({ ...status }));
  }

  /** Record or update an automated regression suite result (core, engine, studio). */
  recordRegressionResult(result: RegressionSuiteResult): void {
    this.regressionSuites.set(result.suite, Object.freeze({ ...result }));
  }

  /** Register or update a defect from V-03, XR-07a/b, or regression checks. */
  recordDefect(defect: StabilizationDefectRecord): void {
    this.defects.set(defect.id, Object.freeze({ ...defect }));
  }

  /**
   * Mark a tracked P0 defect as fixed and verified with its dedicated issue, PR, and retest ref.
   * Rejects non-P0 defects so non-P0 items cannot sneak into V-04 fixes.
   */
  resolveP0Defect(params: {
    readonly defectId: string;
    readonly issueNumber: number;
    readonly fixPrNumber: number;
    readonly retestEvidenceRef: string;
    readonly requiresPhysicalOrHumanRetest?: boolean;
  }): StabilizationDefectRecord {
    const existing = this.defects.get(params.defectId);
    if (!existing) {
      throw new Error(`알 수 없는 결함 ID입니다: ${params.defectId}`);
    }
    if (existing.severity !== "P0") {
      throw new Error(
        `비-P0 결함(${existing.severity}, ${existing.id})은 V-04에서 수정할 수 없습니다. deferNonP0ToS2()로 S2 이슈에 이관하세요.`,
      );
    }
    if (!isPositiveInt(params.issueNumber) || !isPositiveInt(params.fixPrNumber)) {
      throw new Error("P0 수정에는 유효한 양의 정수 issueNumber와 fixPrNumber가 필요합니다.");
    }
    if (!params.retestEvidenceRef.trim()) {
      throw new Error("P0 수정에는 비어 있지 않은 재시험 증거 링크(retestEvidenceRef)가 필요합니다.");
    }
    const updated: StabilizationDefectRecord = Object.freeze({
      ...existing,
      status: "fixed-verified",
      issueNumber: params.issueNumber,
      fixPrNumber: params.fixPrNumber,
      retestPassed: true,
      retestEvidenceRef: params.retestEvidenceRef.trim(),
      requiresPhysicalOrHumanRetest:
        params.requiresPhysicalOrHumanRetest ?? existing.requiresPhysicalOrHumanRetest,
    });
    this.defects.set(updated.id, updated);
    return updated;
  }

  /**
   * Defer a non-P0 (P1/P2) defect to an S2 follow-up issue.
   * Refuses to defer P0 defects so blockers are never silently hidden.
   */
  deferNonP0ToS2(defectId: string, s2IssueNumber: number): StabilizationDefectRecord {
    const existing = this.defects.get(defectId);
    if (!existing) {
      throw new Error(`알 수 없는 결함 ID입니다: ${defectId}`);
    }
    if (existing.severity === "P0") {
      throw new Error(`P0 결함(${existing.id})은 S2로 이관할 수 없습니다. V-04에서 수정해야 합니다.`);
    }
    if (!isPositiveInt(s2IssueNumber)) {
      throw new Error("S2 이관에는 유효한 양의 정수 이슈 번호가 필요합니다.");
    }
    const updated: StabilizationDefectRecord = Object.freeze({
      ...existing,
      status: "deferred-s2",
      fixPrNumber: null,
      deferredS2IssueNumber: s2IssueNumber,
    });
    this.defects.set(updated.id, updated);
    return updated;
  }

  /**
   * Evaluate a proposed change/PR against the V-04 freeze policy and record it if accepted
   * (or record all proposals when `recordRejected: true` for audit reporting).
   */
  submitChangeProposal(
    proposal: StabilizationChangeProposal,
    options?: { readonly recordRejected?: boolean },
  ): FreezePolicyDecision {
    const decision = evaluateChangeProposalAgainstFreeze(proposal);
    if (decision.allowedInV04 || options?.recordRejected === true) {
      this.changeProposals.set(proposal.id, Object.freeze({ ...proposal }));
    }
    return decision;
  }

  setEvaluatedAtIso(iso: string): void {
    this.evaluatedAtIso = iso;
  }

  getSnapshot(): V04StabilizationSnapshot {
    return Object.freeze({
      schemaVersion: V04_SCHEMA_VERSION,
      gateId: this.gateId,
      evaluatedAtIso: this.evaluatedAtIso,
      freezeActive: this.freezeActive,
      provenance: V04_PROTOCOL_PROVENANCE,
      upstreamSources: Object.freeze([...this.upstreamSources.values()]),
      regressionSuites: Object.freeze([...this.regressionSuites.values()]),
      defects: Object.freeze([...this.defects.values()]),
      changeProposals: Object.freeze([...this.changeProposals.values()]),
    });
  }

  evaluate(): V04StabilizationEvaluation {
    return evaluateV04StabilizationGate(this.getSnapshot());
  }

  formatMarkdownReport(): string {
    return formatV04StabilizationMarkdown(this.getSnapshot(), this.evaluate());
  }
}

// ---------------------------------------------------------------------------
// 6. Markdown Report Formatter (for V-04 PR evidence & V-05 S1 Go handoff)
// ---------------------------------------------------------------------------

/**
 * Format a deterministic Korean Markdown summary of the V-04 stabilization gate,
 * including the P0 fix PR list, S2 deferral list, regression matrix, and honest
 * `[확인 필요]` disclosure for unmeasured human/hardware inputs.
 */
export function formatV04StabilizationMarkdown(
  snapshot: V04StabilizationSnapshot,
  evaluation: V04StabilizationEvaluation = evaluateV04StabilizationGate(snapshot),
): string {
  const lines: string[] = [];
  lines.push(`# [V-04] 안정화 게이트 보고서 (${snapshot.gateId})`);
  lines.push("");
  lines.push(`- 스키마 버전: \`${evaluation.schemaVersion}\``);
  lines.push(`- 기준 이슈: \`${evaluation.issueId}\` (#${evaluation.issueNumber}) → 후속: \`${V04_NEXT_GO_ISSUE_ID}\` (#${V04_DEPENDENCY_ISSUES.v05.number})`);
  lines.push(`- 평가 시각: \`${snapshot.evaluatedAtIso}\``);
  lines.push(`- 판정: **${evaluation.verdict}** — ${evaluation.statusTag}`);
  lines.push(`- S1 Go 서명 준비 여부: \`${evaluation.readyForS1GoSignoff}\` (소프트웨어 안정화 초록: \`${evaluation.softwareStabilizationGreen}\`)`);
  lines.push(`- 출처 배지: \`${snapshot.provenance.badge}\` (${snapshot.provenance.source.ref})`);
  lines.push("");
  lines.push(`> ${evaluation.freezePolicyStatementKo}`);
  lines.push("");
  lines.push(`> ${evaluation.honestyBannerKo}`);
  lines.push("");

  lines.push("## 1. 선행 검증 입력 현황 (V-03, XR-07a, XR-07b)");
  lines.push("");
  lines.push("| 출처 | 이슈 | 상태 | 사람/실기 측정 | 자동화 기준선 | 비고 |");
  lines.push("|---|---|---|---|---|---|");
  for (const src of snapshot.upstreamSources) {
    lines.push(
      `| \`${src.sourceId}\` | ${src.issueId} (#${src.issueNumber}) | ${src.status} (${src.statusTag}) | ${src.humanOrHardwareMeasured ? "예" : `아니오 ${V04_UNVERIFIED_TAG}`} | ${src.automatedBaselinePassed ? "통과" : "미통과"} | ${src.honestyNoteKo} |`,
    );
  }
  lines.push("");

  lines.push("## 2. 자동화 회귀 스위트 (Core / Engine / Studio)");
  lines.push("");
  lines.push("| 스위트 | 상태 | 통과 | 실패 | 건너뜀 | 명령 |");
  lines.push("|---|---|---:|---:|---:|---|");
  for (const suite of snapshot.regressionSuites) {
    lines.push(
      `| \`${suite.suite}\` | ${suite.status} | ${suite.passedTests} | ${suite.failedTests} | ${suite.skippedTests} | \`${suite.command}\` |`,
    );
  }
  lines.push("");

  lines.push("## 3. 수정된 P0 결함 PR 목록");
  lines.push("");
  if (evaluation.fixPrList.length === 0) {
    lines.push("- 기록된 P0 수정 PR 없음");
  } else {
    lines.push("| 결함 ID | 출처 | 제목 | 이슈 | 수정 PR | 재시험 증거 |");
    lines.push("|---|---|---|---|---|---|");
    for (const item of evaluation.fixPrList) {
      lines.push(
        `| \`${item.defectId}\` | \`${item.source}\` | ${item.title} | #${item.issueNumber} | #${item.prNumber} | ${item.retestEvidenceRef ?? V04_UNVERIFIED_TAG} |`,
      );
    }
  }
  lines.push("");

  lines.push("## 4. S2로 이관된 비-P0 항목");
  lines.push("");
  if (evaluation.deferredS2List.length === 0) {
    lines.push("- 기록된 S2 이관 항목 없음");
  } else {
    lines.push("| 결함 ID | 심각도 | 출처 | 제목 | S2 이슈 |");
    lines.push("|---|---|---|---|---|");
    for (const item of evaluation.deferredS2List) {
      lines.push(
        `| \`${item.defectId}\` | ${item.severity} | \`${item.source}\` | ${item.title} | #${item.s2IssueNumber} |`,
      );
    }
  }
  lines.push("");

  lines.push("## 5. 미측정 항목 (`[확인 필요]`)");
  lines.push("");
  if (evaluation.unverifiedItems.length === 0) {
    lines.push("- 없음 (모든 선행 검증 및 재시험이 실측 완료됨)");
  } else {
    for (const item of evaluation.unverifiedItems) {
      lines.push(`- ${item}`);
    }
  }
  lines.push("");

  if (evaluation.findings.length > 0) {
    lines.push("## 6. 게이트 진단 항목");
    lines.push("");
    for (const finding of evaluation.findings) {
      lines.push(`- [${finding.severity}] \`${finding.code}\` (\`${finding.path}\`): ${finding.messageKo}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
