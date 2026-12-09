import type { Badge, Source } from "@kinetra/schemas";
import {
  runXRAssemblyTestProtocol,
  type XRAssemblyEmulatorBaselineReport,
  type XRAssemblyProtocolOptions,
  type XRAssemblyProtocolSnapshot,
} from "./assembly-test.ts";
import {
  XR_VERIFICATION_UNVERIFIED_TAG,
  type XRHardwareObservedIssue,
  type XRHardwareVerificationEvidence,
  type XRHeadsetModelId,
  type XRIssueSeverity,
  type XRVerificationCheckId,
  type XRVerificationValidationResult,
} from "./contract.ts";
import { validateHardwareVerificationEvidence } from "./validator.ts";

/**
 * XR-07b Real-Device P0 Triage & Regression Verification Gate (Issue #224).
 *
 * Architectural & honesty invariants (`docs/plan/values.md` V1, V2, V3, V5;
 * `docs/process/done-definition.md`; `docs/process/xr-hardware-verification.md`):
 * 1. Scope Discipline (DoD #1 & #2):
 *    - ONLY assembly-blocking P0 defects (`severity === "P0"` or `blocksAssembly === true`)
 *      are fixed in XR-07b, and every P0 defect MUST have its own individual GitHub issue
 *      and fix PR ("문제마다 이슈와 PR").
 *    - Non-blocking P1/P2 defects MUST NOT receive scope-creep fix PRs inside XR-07b;
 *      instead, each MUST be recorded as a new follow-up GitHub issue ("나머지는 새 이슈로 남긴다").
 * 2. Mandatory Physical Re-Run Verification:
 *    - Linking an issue and fix PR transitions a P0 defect to `"pr-linked"`, NEVER
 *      `"verified-fixed"`. Closing a P0 requires a subsequent physical-headset re-run
 *      (`hardwareMode === "physical-headset"`) on the same headset model that passes the
 *      affected check and validates with `overallHardwareStatus === "verified"`.
 *    - Any regression or new defect appearing in a re-run is automatically ingested and
 *      blocks S1 XR Go until triaged and resolved.
 * 3. Honest `[확인 필요]` Preservation (V1/V3/V5):
 *    - When no physical headset run has occurred yet (e.g. A0-07 headset pending), the gate
 *      remains `"pending-physical-headset"`, preserves `"[확인 필요]"` across status banners
 *      and reports, keeps `readyForS1XRGo === false`, and NEVER fabricates hardware metrics.
 *    - WebXR emulator baselines (`XR-01b` / `XR-07a` emulator runs) NEVER close physical P0s
 *      and NEVER satisfy physical hardware sign-off for S1 XR Go (`V-05`).
 */

export const XR_P0_TRIAGE_PROTOCOL_VERSION = "1.0.0" as const;
export const XR_P0_TRIAGE_ISSUE_ID = "XR-07b" as const;
export const XR_P0_TRIAGE_ISSUE_NUMBER = 224 as const;

/** Umbrella XR-07 tracking issue numbers that cannot stand in for an individual defect/follow-up issue. */
export const XR_UMBRELLA_ISSUE_NUMBERS = [222, 223, 224] as const;

const UMBRELLA_ISSUE_SET: ReadonlySet<number> = new Set(XR_UMBRELLA_ISSUE_NUMBERS);
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;

export const XR_TRIAGE_DISPOSITIONS = [
  "fix-now-p0",
  "defer-followup-issue",
] as const;
export type XRTriageDisposition = (typeof XR_TRIAGE_DISPOSITIONS)[number];

export const XR_P0_LIFECYCLE_STATUSES = [
  "open",
  "pr-linked",
  "verified-fixed",
] as const;
export type XRP0LifecycleStatus = (typeof XR_P0_LIFECYCLE_STATUSES)[number];

export const XR_DEFERRAL_STATUSES = [
  "untracked",
  "deferred-issue-opened",
] as const;
export type XRDeferralStatus = (typeof XR_DEFERRAL_STATUSES)[number];

export const XR_S1_GO_VERDICTS = [
  "go",
  "no-go-open-p0",
  "no-go-missing-rerun",
  "no-go-invalid-evidence",
  "pending-physical-headset",
] as const;
export type XRS1GoVerdict = (typeof XR_S1_GO_VERDICTS)[number];

export type XRP0TriageViolationCode =
  | "physical_headset_unverified"
  | "invalid_initial_evidence"
  | "invalid_rerun_evidence"
  | "emulator_cannot_close_p0"
  | "untracked_failed_check"
  | "p0_missing_issue"
  | "p0_umbrella_issue_used"
  | "p0_missing_pr"
  | "p0_duplicate_issue"
  | "p0_duplicate_pr"
  | "p0_not_verified_in_rerun"
  | "p0_still_failing_in_rerun"
  | "deferral_missing_followup_issue"
  | "deferral_umbrella_issue_used"
  | "deferral_scope_creep_pr"
  | "rerun_same_capture_id"
  | "rerun_headset_mismatch"
  | "rerun_older_than_initial"
  | "rerun_hardware_not_verified";

export interface XRP0TriageProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_P0_TRIAGE_PROVENANCE: XRP0TriageProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-07b physical-headset P0 triage & regression verification gate (Issue #224; downstream of XR-07a #223, upstream of V-05 S1 Go)",
  }),
});

export interface XRP0TriageViolation {
  readonly code: XRP0TriageViolationCode;
  readonly defectId: string | null;
  readonly checkId: XRVerificationCheckId | null;
  readonly messageKo: string;
}

export interface XRP0DefectRecord {
  readonly id: string;
  readonly severity: XRIssueSeverity;
  readonly checkId: XRVerificationCheckId;
  readonly summaryKo: string;
  readonly reproStepsKo: string;
  readonly blocksAssembly: boolean;
  readonly disposition: "fix-now-p0";
  readonly discoveredInCaptureId: string;
  readonly issueNumber: number | null;
  readonly fixPrNumber: number | null;
  readonly fixCommitSha: string | null;
  readonly fixSummaryKo: string | null;
  readonly status: XRP0LifecycleStatus;
  readonly verifiedInRerunCaptureId: string | null;
  readonly verifiedAtIso: string | null;
}

export interface XRDeferredIssueRecord {
  readonly id: string;
  readonly severity: XRIssueSeverity;
  readonly checkId: XRVerificationCheckId;
  readonly summaryKo: string;
  readonly reproStepsKo: string;
  readonly disposition: "defer-followup-issue";
  readonly discoveredInCaptureId: string;
  readonly followupIssueNumber: number | null;
  readonly unexpectedPrNumber: number | null;
  readonly status: XRDeferralStatus;
  readonly rationaleKo: string;
}

export interface XRP0FixLinkInput {
  readonly defectId: string;
  readonly issueNumber: number;
  readonly prNumber: number;
  readonly fixCommitSha?: string | null;
  readonly fixSummaryKo: string;
}

export interface XRDeferralLinkInput {
  readonly defectId: string;
  readonly followupIssueNumber: number;
  readonly rationaleKo?: string;
}

export interface XRP0TriageGateOptions {
  readonly initialEvidence?: XRHardwareVerificationEvidence;
  readonly emulatorBaseline?: XRAssemblyEmulatorBaselineReport | null;
  readonly targetModelId?: XRHeadsetModelId;
}

export interface XRP0TriageSummary {
  readonly totalObservedIssues: number;
  readonly totalP0Count: number;
  readonly openP0Count: number;
  readonly prLinkedP0Count: number;
  readonly verifiedFixedP0Count: number;
  readonly deferredCount: number;
  readonly deferredTrackedCount: number;
  readonly deferredUntrackedCount: number;
  readonly untrackedFailedCheckCount: number;
  readonly fixPrNumbers: readonly number[];
  readonly followupIssueNumbers: readonly number[];
}

export interface XRP0TriageEvaluation {
  readonly protocolVersion: typeof XR_P0_TRIAGE_PROTOCOL_VERSION;
  readonly issueId: typeof XR_P0_TRIAGE_ISSUE_ID;
  readonly issueNumber: typeof XR_P0_TRIAGE_ISSUE_NUMBER;
  readonly verdict: XRS1GoVerdict;
  readonly readyForS1XRGo: boolean;
  readonly physicalRunOccurred: boolean;
  readonly rerunRequired: boolean;
  readonly rerunCompleted: boolean;
  /** True only when physical headset evidence is valid and verified on hardware. */
  readonly countsAsHardwareVerification: boolean;
  readonly honestyBannerKo: string;
  readonly s1GoHandoffNoteKo: string;
  readonly summary: XRP0TriageSummary;
  readonly p0Defects: readonly XRP0DefectRecord[];
  readonly deferredIssues: readonly XRDeferredIssueRecord[];
  readonly untrackedFailedChecks: readonly XRVerificationCheckId[];
  readonly violations: readonly XRP0TriageViolation[];
  readonly initialEvidence: XRHardwareVerificationEvidence | null;
  readonly initialValidation: XRVerificationValidationResult | null;
  readonly rerunEvidence: XRHardwareVerificationEvidence | null;
  readonly rerunValidation: XRVerificationValidationResult | null;
  readonly emulatorBaseline: XRAssemblyEmulatorBaselineReport | null;
  readonly provenance: XRP0TriageProvenance;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isAssemblyBlocker(issue: XRHardwareObservedIssue): boolean {
  return issue.severity === "P0" || issue.blocksAssembly;
}

function parseIsoTimestampMs(iso: string | null): number | null {
  if (!iso) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function findUntrackedFailedChecks(
  evidence: XRHardwareVerificationEvidence,
  coveredCheckIds: ReadonlySet<XRVerificationCheckId>,
): XRVerificationCheckId[] {
  const result: XRVerificationCheckId[] = [];
  for (const check of evidence.checks) {
    if ((check.status === "fail" || check.status === "blocked") && !coveredCheckIds.has(check.id)) {
      result.push(check.id);
    }
  }
  return result;
}

/**
 * Executable triage & regression gate for XR-07b (`[XR-07b] 실기에서 나온 P0 수정`, Issue #224).
 *
 * Consumes XR-07a physical-headset evidence, partitions assembly-blocking P0 defects from
 * deferred P1/P2 items, enforces 1-issue-and-1-PR per P0 defect plus a physical headset
 * re-run before S1 XR Go (`V-05`), and preserves honest `[확인 필요]` reporting whenever
 * no physical headset measurement has occurred.
 */
export class XRP0TriageGate {
  private readonly targetModelId: XRHeadsetModelId | null;
  private initialEvidence: XRHardwareVerificationEvidence | null = null;
  private initialValidation: XRVerificationValidationResult | null = null;
  private rerunEvidence: XRHardwareVerificationEvidence | null = null;
  private rerunValidation: XRVerificationValidationResult | null = null;
  private emulatorBaseline: XRAssemblyEmulatorBaselineReport | null = null;
  private readonly p0Defects = new Map<string, XRP0DefectRecord>();
  private readonly deferredIssues = new Map<string, XRDeferredIssueRecord>();
  private emulatorRejectionAttempted = false;

  constructor(options: XRP0TriageGateOptions = {}) {
    this.targetModelId = options.targetModelId ?? null;
    if (options.emulatorBaseline !== undefined) {
      this.emulatorBaseline = options.emulatorBaseline;
    }
    if (options.initialEvidence) {
      this.ingestXR07aEvidence(options.initialEvidence, options.emulatorBaseline ?? undefined);
    }
  }

  /**
   * Ingest an XR-07a `XRAssemblyProtocolSnapshot` directly, keeping its emulator baseline
   * strictly segregated from physical-headset verification state.
   */
  ingestAssemblyProtocolSnapshot(snapshot: XRAssemblyProtocolSnapshot): XRP0TriageEvaluation {
    return this.ingestXR07aEvidence(snapshot.hardwareEvidence, snapshot.emulatorBaseline);
  }

  /**
   * Ingest initial XR-07a hardware verification evidence into the P0 triage gate.
   *
   * - Unverified physical templates (`overallHardwareStatus === "unverified"`) are accepted
   *   honestly without marking `physicalRunOccurred` and retain `[확인 필요]`.
   * - Emulator-mode evidence (`hardwareMode === "emulator-baseline"`) is rejected as physical
   *   verification and never advances S1 XR Go.
   */
  ingestXR07aEvidence(
    evidence: XRHardwareVerificationEvidence,
    emulatorBaseline?: XRAssemblyEmulatorBaselineReport | null,
  ): XRP0TriageEvaluation {
    const validation = validateHardwareVerificationEvidence(evidence);
    this.initialEvidence = evidence;
    this.initialValidation = validation;
    this.rerunEvidence = null;
    this.rerunValidation = null;
    this.p0Defects.clear();
    this.deferredIssues.clear();
    this.emulatorRejectionAttempted = evidence.hardwareMode === "emulator-baseline";

    if (emulatorBaseline !== undefined) {
      this.emulatorBaseline = emulatorBaseline;
    }

    if (evidence.hardwareMode === "physical-headset" && evidence.overallHardwareStatus !== "unverified") {
      for (const issue of evidence.observedIssues) {
        this.upsertObservedIssue(issue, evidence.captureId);
      }
    }

    return this.evaluate();
  }

  /**
   * Register an additional defect discovered during XR-07b triage or reproduction.
   * Assembly blockers enter the P0 fix queue; non-blocking P1/P2 items enter the deferral queue.
   */
  registerAdditionalDefect(issue: XRHardwareObservedIssue, captureId?: string): XRP0TriageEvaluation {
    const sourceCaptureId = captureId ?? this.initialEvidence?.captureId ?? "xr07b-manual-triage";
    this.upsertObservedIssue(issue, sourceCaptureId);
    // Any newly registered P0 invalidates an older re-run until re-verified.
    if (isAssemblyBlocker(issue) && this.rerunEvidence !== null) {
      this.invalidateVerifiedStatusOnP0(issue.id);
    }
    return this.evaluate();
  }

  /**
   * Link an individual GitHub issue and fix PR to an assembly-blocking P0 defect.
   *
   * Enforces XR-07b scope discipline:
   * - Refuses linking a fix PR to a deferred P1/P2 item ("조립을 막는 문제만 고친다").
   * - Transitions the P0 defect to `"pr-linked"` (NEVER `"verified-fixed"` before physical re-run).
   */
  linkP0Fix(input: XRP0FixLinkInput): XRP0DefectRecord {
    if (this.deferredIssues.has(input.defectId)) {
      throw new Error(
        `Defect "${input.defectId}" is a non-blocking P1/P2 deferral; XR-07b only fixes assembly-blocking P0 defects. Use recordFollowupIssue() instead.`,
      );
    }
    const existing = this.p0Defects.get(input.defectId);
    if (!existing) {
      throw new Error(`Unknown P0 defect id "${input.defectId}".`);
    }
    if (!isPositiveInteger(input.issueNumber)) {
      throw new Error(`issueNumber must be a positive integer (got ${String(input.issueNumber)}).`);
    }
    if (!isPositiveInteger(input.prNumber)) {
      throw new Error(`prNumber must be a positive integer (got ${String(input.prNumber)}).`);
    }
    if (input.fixSummaryKo.trim().length === 0) {
      throw new Error("fixSummaryKo must be a non-empty summary of the P0 fix.");
    }
    const fixCommitSha = input.fixCommitSha ?? null;
    if (fixCommitSha !== null && !GIT_SHA_RE.test(fixCommitSha)) {
      throw new Error(`fixCommitSha must be a 7-40 hex git SHA or null (got "${fixCommitSha}").`);
    }

    const updated: XRP0DefectRecord = {
      ...existing,
      issueNumber: input.issueNumber,
      fixPrNumber: input.prNumber,
      fixCommitSha,
      fixSummaryKo: input.fixSummaryKo.trim(),
      status: "pr-linked",
      verifiedInRerunCaptureId: null,
      verifiedAtIso: null,
    };
    this.p0Defects.set(input.defectId, updated);
    return updated;
  }

  /**
   * Record the newly opened follow-up GitHub issue for a deferred non-blocking P1/P2 defect
   * (DoD: "나머지는 새 이슈로 남긴다", `docs/process/done-definition.md` #8).
   */
  recordFollowupIssue(input: XRDeferralLinkInput): XRDeferredIssueRecord {
    const existing = this.deferredIssues.get(input.defectId);
    if (!existing) {
      throw new Error(`Unknown deferred P1/P2 defect id "${input.defectId}".`);
    }
    if (!isPositiveInteger(input.followupIssueNumber)) {
      throw new Error(
        `followupIssueNumber must be a positive integer (got ${String(input.followupIssueNumber)}).`,
      );
    }

    const updated: XRDeferredIssueRecord = {
      ...existing,
      followupIssueNumber: input.followupIssueNumber,
      status: "deferred-issue-opened",
      rationaleKo:
        input.rationaleKo?.trim() ||
        existing.rationaleKo ||
        "조립 비차단(P1/P2) 항목으로 새 후속 이슈에 이관됨",
    };
    this.deferredIssues.set(input.defectId, updated);
    return updated;
  }

  /**
   * Run the deterministic WebXR emulator 4-wheel-car assembly baseline as an automated
   * pre-flight regression check.
   *
   * Strictly preserves V1/V3 honesty: emulator results NEVER verify physical hardware,
   * NEVER transition P0 defects to `"verified-fixed"`, and NEVER satisfy S1 XR Go.
   */
  async runEmulatorRegressionPreflight(
    options: XRAssemblyProtocolOptions = {},
  ): Promise<{
    readonly emulatorBaseline: XRAssemblyEmulatorBaselineReport;
    readonly evaluation: XRP0TriageEvaluation;
  }> {
    const snapshot = await runXRAssemblyTestProtocol(options);
    this.emulatorBaseline = snapshot.emulatorBaseline;
    return {
      emulatorBaseline: snapshot.emulatorBaseline!,
      evaluation: this.evaluate(),
    };
  }

  /**
   * Record physical-headset re-run verification evidence after P0 fixes land.
   *
   * - Rejects emulator evidence (`hardwareMode === "emulator-baseline"`) for closing P0s.
   * - Requires a distinct physical capture on the same headset model.
   * - Transitions each P0 defect to `"verified-fixed"` ONLY when it has a valid individual
   *   issue + unique fix PR, the re-run validates cleanly, its affected check passes on
   *   hardware, and no unresolved P0 recurs for that check.
   * - Ingests any newly observed defects from the re-run so regressions cannot hide.
   */
  recordRerunEvidence(
    evidence: XRHardwareVerificationEvidence,
    options?: { readonly emulatorBaseline?: XRAssemblyEmulatorBaselineReport | null },
  ): XRP0TriageEvaluation {
    if (options?.emulatorBaseline !== undefined) {
      this.emulatorBaseline = options.emulatorBaseline;
    }

    const validation = validateHardwareVerificationEvidence(evidence);
    this.rerunEvidence = evidence;
    this.rerunValidation = validation;

    if (evidence.hardwareMode === "emulator-baseline") {
      this.emulatorRejectionAttempted = true;
      return this.evaluate();
    }

    if (evidence.overallHardwareStatus === "unverified") {
      return this.evaluate();
    }

    // Ingest any new defects discovered during the re-run (regressions or newly spotted P1/P2).
    for (const issue of evidence.observedIssues) {
      if (!this.p0Defects.has(issue.id) && !this.deferredIssues.has(issue.id)) {
        this.upsertObservedIssue(issue, evidence.captureId);
      }
    }

    const structuralRerunChecksOk = this.isRerunStructurallyEligible(evidence, validation);
    const checkById = new Map(evidence.checks.map((c) => [c.id, c] as const));
    const unresolvedRerunP0CheckIds = new Set<XRVerificationCheckId>();
    const unresolvedRerunP0Ids = new Set<string>();
    for (const issue of evidence.observedIssues) {
      if (isAssemblyBlocker(issue) && issue.linkedPrNumber === null) {
        unresolvedRerunP0CheckIds.add(issue.checkId);
        unresolvedRerunP0Ids.add(issue.id);
      }
    }

    const { duplicateIssues, duplicatePrs } = this.findDuplicateP0Links();

    for (const [id, defect] of this.p0Defects.entries()) {
      const hasValidIssue =
        defect.issueNumber !== null &&
        !UMBRELLA_ISSUE_SET.has(defect.issueNumber) &&
        !duplicateIssues.has(defect.issueNumber);
      const hasValidPr =
        defect.fixPrNumber !== null && !duplicatePrs.has(defect.fixPrNumber);
      const rerunCheck = checkById.get(defect.checkId);
      const checkPassedOnHardware =
        rerunCheck !== undefined &&
        rerunCheck.status === "pass" &&
        rerunCheck.verifiedOnHardware === true;
      const recurredInRerun =
        unresolvedRerunP0Ids.has(defect.id) || unresolvedRerunP0CheckIds.has(defect.checkId);

      if (
        structuralRerunChecksOk &&
        hasValidIssue &&
        hasValidPr &&
        checkPassedOnHardware &&
        !recurredInRerun &&
        defect.discoveredInCaptureId !== evidence.captureId
      ) {
        this.p0Defects.set(id, {
          ...defect,
          status: "verified-fixed",
          verifiedInRerunCaptureId: evidence.captureId,
          verifiedAtIso: evidence.capturedAtIso,
        });
      } else if (defect.status === "verified-fixed") {
        // Demote if a subsequent re-run failed or regressed.
        this.p0Defects.set(id, {
          ...defect,
          status: defect.issueNumber !== null && defect.fixPrNumber !== null ? "pr-linked" : "open",
          verifiedInRerunCaptureId: null,
          verifiedAtIso: null,
        });
      }
    }

    return this.evaluate();
  }

  /**
   * Evaluate the complete XR-07b triage & S1 XR Go readiness state deterministically.
   */
  evaluate(): XRP0TriageEvaluation {
    const violations: XRP0TriageViolation[] = [];
    const initial = this.initialEvidence;
    const initialVal = this.initialValidation;
    const rerun = this.rerunEvidence;
    const rerunVal = this.rerunValidation;

    const physicalRunOccurred =
      initial !== null &&
      initial.hardwareMode === "physical-headset" &&
      initial.overallHardwareStatus !== "unverified";

    if (this.emulatorRejectionAttempted || initial?.hardwareMode === "emulator-baseline") {
      violations.push({
        code: "emulator_cannot_close_p0",
        defectId: null,
        checkId: null,
        messageKo:
          "WebXR 에뮬레이터 결과(emulator-baseline)는 실기 검증이나 P0 수정 확인을 대체할 수 없습니다.",
      });
    }

    if (initial !== null && initialVal !== null && !initialVal.valid) {
      violations.push({
        code: "invalid_initial_evidence",
        defectId: null,
        checkId: null,
        messageKo: `초기 XR-07a 증거 검증 실패 (${initialVal.issues.map((i) => i.code).join(", ")}).`,
      });
    }

    if (rerun !== null) {
      if (rerun.hardwareMode === "emulator-baseline") {
        violations.push({
          code: "emulator_cannot_close_p0",
          defectId: null,
          checkId: null,
          messageKo: "재시험 증거가 emulator-baseline 모드입니다. 실기 헤드셋 재시험이 필요합니다.",
        });
      }
      if (rerunVal !== null && !rerunVal.valid) {
        violations.push({
          code: "invalid_rerun_evidence",
          defectId: null,
          checkId: null,
          messageKo: `재시험 증거 검증 실패 (${rerunVal.issues.map((i) => i.code).join(", ")}).`,
        });
      }
      if (initial !== null && rerun.captureId === initial.captureId) {
        violations.push({
          code: "rerun_same_capture_id",
          defectId: null,
          checkId: null,
          messageKo: `재시험 captureId("${rerun.captureId}")가 초기 XR-07a 캡처와 동일합니다. 새 실기 재시험 캡처가 필요합니다.`,
        });
      }
      const expectedModel = initial?.headset.modelId ?? this.targetModelId;
      if (expectedModel !== null && rerun.headset.modelId !== expectedModel) {
        violations.push({
          code: "rerun_headset_mismatch",
          defectId: null,
          checkId: null,
          messageKo: `재시험 기종("${rerun.headset.modelId}")이 초기 시험 기종("${expectedModel}")과 다릅니다.`,
        });
      }
      const initialMs = parseIsoTimestampMs(initial?.capturedAtIso ?? null);
      const rerunMs = parseIsoTimestampMs(rerun.capturedAtIso);
      if (initialMs !== null && rerunMs !== null && rerunMs < initialMs) {
        violations.push({
          code: "rerun_older_than_initial",
          defectId: null,
          checkId: null,
          messageKo: "재시험 시각(capturedAtIso)이 초기 XR-07a 시험 시각보다 이전입니다.",
        });
      }
      if (
        rerun.hardwareMode === "physical-headset" &&
        (rerun.overallHardwareStatus !== "verified" || rerunVal?.summary.hardwareVerified !== true)
      ) {
        violations.push({
          code: "rerun_hardware_not_verified",
          defectId: null,
          checkId: null,
          messageKo: `재시험 실기 상태가 verified가 아닙니다 (현재: ${rerun.overallHardwareStatus}).`,
        });
      }
    }

    const p0List = [...this.p0Defects.values()];
    const deferredList = [...this.deferredIssues.values()];

    // Check untracked failed/blocked checks in the latest physical evidence.
    const coveredCheckIds = new Set<XRVerificationCheckId>([
      ...p0List.map((d) => d.checkId),
      ...deferredList.map((d) => d.checkId),
    ]);
    const latestPhysicalEvidence =
      rerun !== null &&
      rerun.hardwareMode === "physical-headset" &&
      rerun.overallHardwareStatus !== "unverified"
        ? rerun
        : physicalRunOccurred
          ? initial
          : null;

    const untrackedFailedChecks = latestPhysicalEvidence
      ? findUntrackedFailedChecks(latestPhysicalEvidence, coveredCheckIds)
      : [];

    for (const checkId of untrackedFailedChecks) {
      violations.push({
        code: "untracked_failed_check",
        defectId: null,
        checkId,
        messageKo: `체크 "${checkId}"가 실패/차단 상태이지만 대응하는 결함(observedIssues)이 등록되지 않았습니다.`,
      });
    }

    // Validate P0 issue & PR discipline ("문제마다 이슈와 PR") and re-run verification.
    const { duplicateIssues, duplicatePrs } = this.findDuplicateP0Links();
    const rerunCheckById =
      rerun !== null && rerun.hardwareMode === "physical-headset"
        ? new Map(rerun.checks.map((c) => [c.id, c] as const))
        : null;

    for (const defect of p0List) {
      if (defect.issueNumber === null) {
        violations.push({
          code: "p0_missing_issue",
          defectId: defect.id,
          checkId: defect.checkId,
          messageKo: `P0 결함 "${defect.id}"에 개별 GitHub 이슈 번호가 연결되지 않았습니다.`,
        });
      } else if (UMBRELLA_ISSUE_SET.has(defect.issueNumber)) {
        violations.push({
          code: "p0_umbrella_issue_used",
          defectId: defect.id,
          checkId: defect.checkId,
          messageKo: `P0 결함 "${defect.id}"는 상위 이슈(#${defect.issueNumber})가 아닌 개별 결함 이슈 번호를 연결해야 합니다.`,
        });
      } else if (duplicateIssues.has(defect.issueNumber)) {
        violations.push({
          code: "p0_duplicate_issue",
          defectId: defect.id,
          checkId: defect.checkId,
          messageKo: `P0 결함 "${defect.id}"의 이슈 #${defect.issueNumber}가 다른 P0 결함과 중복됩니다 (문제마다 개별 이슈 필요).`,
        });
      }

      if (defect.fixPrNumber === null) {
        violations.push({
          code: "p0_missing_pr",
          defectId: defect.id,
          checkId: defect.checkId,
          messageKo: `P0 결함 "${defect.id}"에 수정 PR 번호가 연결되지 않았습니다.`,
        });
      } else if (duplicatePrs.has(defect.fixPrNumber)) {
        violations.push({
          code: "p0_duplicate_pr",
          defectId: defect.id,
          checkId: defect.checkId,
          messageKo: `P0 결함 "${defect.id}"의 수정 PR #${defect.fixPrNumber}가 다른 P0 결함과 중복됩니다 (문제마다 개별 PR 필요).`,
        });
      }

      if (defect.status !== "verified-fixed") {
        const rerunCheck = rerunCheckById?.get(defect.checkId);
        if (rerunCheck && (rerunCheck.status === "fail" || rerunCheck.status === "blocked")) {
          violations.push({
            code: "p0_still_failing_in_rerun",
            defectId: defect.id,
            checkId: defect.checkId,
            messageKo: `P0 결함 "${defect.id}"의 체크 "${defect.checkId}"가 재시험에서도 계속 ${rerunCheck.status} 상태입니다.`,
          });
        } else {
          violations.push({
            code: "p0_not_verified_in_rerun",
            defectId: defect.id,
            checkId: defect.checkId,
            messageKo: `P0 결함 "${defect.id}"가 실기 헤드셋 재시험에서 통과 검증되지 않았습니다.`,
          });
        }
      }
    }

    // Validate P1/P2 deferral discipline ("나머지는 새 이슈로 남긴다", no scope-creep fix PRs).
    for (const deferred of deferredList) {
      if (deferred.followupIssueNumber === null) {
        violations.push({
          code: "deferral_missing_followup_issue",
          defectId: deferred.id,
          checkId: deferred.checkId,
          messageKo: `비차단(${deferred.severity}) 항목 "${deferred.id}"을 새 후속 이슈로 등록해야 합니다.`,
        });
      } else if (UMBRELLA_ISSUE_SET.has(deferred.followupIssueNumber)) {
        violations.push({
          code: "deferral_umbrella_issue_used",
          defectId: deferred.id,
          checkId: deferred.checkId,
          messageKo: `비차단(${deferred.severity}) 항목 "${deferred.id}"는 상위 이슈(#${deferred.followupIssueNumber})가 아닌 새 후속 이슈 번호를 연결해야 합니다.`,
        });
      }
      if (deferred.unexpectedPrNumber !== null) {
        violations.push({
          code: "deferral_scope_creep_pr",
          defectId: deferred.id,
          checkId: deferred.checkId,
          messageKo: `비차단(${deferred.severity}) 항목 "${deferred.id}"에 XR-07b 범위 밖 수정 PR #${deferred.unexpectedPrNumber}가 연결되었습니다 (조립 차단 P0만 수정).`,
        });
      }
    }

    if (!physicalRunOccurred) {
      violations.push({
        code: "physical_headset_unverified",
        defectId: null,
        checkId: null,
        messageKo: `${XR_VERIFICATION_UNVERIFIED_TAG} 실기 헤드셋 시험이 아직 실행되지 않았습니다(A0-07 헤드셋 미확보).`,
      });
    }

    const rerunRequired =
      physicalRunOccurred &&
      (p0List.length > 0 ||
        initial?.overallHardwareStatus !== "verified" ||
        untrackedFailedChecks.length > 0);

    const rerunCompleted =
      rerun !== null &&
      rerun.hardwareMode === "physical-headset" &&
      rerunVal?.valid === true &&
      rerun.overallHardwareStatus === "verified" &&
      rerunVal.summary.hardwareVerified === true &&
      this.isRerunStructurallyEligible(rerun, rerunVal);

    const openP0Count = p0List.filter((d) => d.status === "open").length;
    const prLinkedP0Count = p0List.filter((d) => d.status === "pr-linked").length;
    const verifiedFixedP0Count = p0List.filter((d) => d.status === "verified-fixed").length;
    const unresolvedP0Count = openP0Count + prLinkedP0Count;
    const deferredTrackedCount = deferredList.filter(
      (d) =>
        d.followupIssueNumber !== null &&
        !UMBRELLA_ISSUE_SET.has(d.followupIssueNumber) &&
        d.unexpectedPrNumber === null,
    ).length;
    const deferredUntrackedCount = deferredList.length - deferredTrackedCount;

    const fixPrNumbers = p0List
      .map((d) => d.fixPrNumber)
      .filter((n): n is number => n !== null);
    const followupIssueNumbers = deferredList
      .map((d) => d.followupIssueNumber)
      .filter((n): n is number => n !== null && !UMBRELLA_ISSUE_SET.has(n));

    // Determine verdict in strict priority order.
    const hasInvalidEvidence = violations.some(
      (v) =>
        v.code === "invalid_initial_evidence" ||
        v.code === "invalid_rerun_evidence" ||
        v.code === "emulator_cannot_close_p0",
    );

    let verdict: XRS1GoVerdict;
    if (hasInvalidEvidence) {
      verdict = "no-go-invalid-evidence";
    } else if (!physicalRunOccurred) {
      verdict = "pending-physical-headset";
    } else if (
      openP0Count > 0 ||
      untrackedFailedChecks.length > 0 ||
      deferredUntrackedCount > 0 ||
      violations.some(
        (v) =>
          v.code === "p0_missing_issue" ||
          v.code === "p0_umbrella_issue_used" ||
          v.code === "p0_missing_pr" ||
          v.code === "p0_duplicate_issue" ||
          v.code === "p0_duplicate_pr" ||
          v.code === "p0_still_failing_in_rerun" ||
          v.code === "deferral_missing_followup_issue" ||
          v.code === "deferral_umbrella_issue_used" ||
          v.code === "deferral_scope_creep_pr",
      )
    ) {
      verdict = "no-go-open-p0";
    } else if (rerunRequired && (!rerunCompleted || unresolvedP0Count > 0)) {
      verdict = "no-go-missing-rerun";
    } else if (violations.length === 0) {
      verdict = "go";
    } else {
      verdict = "no-go-missing-rerun";
    }

    const readyForS1XRGo = verdict === "go";
    const finalHardwareEvidence = rerunRequired ? rerun : initial;
    const finalHardwareValidation = rerunRequired ? rerunVal : initialVal;
    const countsAsHardwareVerification =
      readyForS1XRGo &&
      finalHardwareEvidence !== null &&
      finalHardwareEvidence.hardwareMode === "physical-headset" &&
      finalHardwareEvidence.overallHardwareStatus === "verified" &&
      finalHardwareValidation?.summary.hardwareVerified === true;

    const honestyBannerKo = this.buildHonestyBanner(verdict, {
      p0Total: p0List.length,
      unresolvedP0Count,
      deferredUntrackedCount,
      rerunCompleted,
      modelDisplayName:
        finalHardwareEvidence?.headset.modelDisplayName ??
        initial?.headset.modelDisplayName ??
        null,
    });

    const s1GoHandoffNoteKo = this.buildS1GoHandoffNote(verdict, {
      p0Total: p0List.length,
      verifiedFixedP0Count,
      deferredCount: deferredList.length,
      fixPrNumbers,
      followupIssueNumbers,
      emulatorPassed: this.emulatorBaseline?.passed ?? null,
    });

    return {
      protocolVersion: XR_P0_TRIAGE_PROTOCOL_VERSION,
      issueId: XR_P0_TRIAGE_ISSUE_ID,
      issueNumber: XR_P0_TRIAGE_ISSUE_NUMBER,
      verdict,
      readyForS1XRGo,
      physicalRunOccurred,
      rerunRequired,
      rerunCompleted,
      countsAsHardwareVerification,
      honestyBannerKo,
      s1GoHandoffNoteKo,
      summary: {
        totalObservedIssues: p0List.length + deferredList.length,
        totalP0Count: p0List.length,
        openP0Count,
        prLinkedP0Count,
        verifiedFixedP0Count,
        deferredCount: deferredList.length,
        deferredTrackedCount,
        deferredUntrackedCount,
        untrackedFailedCheckCount: untrackedFailedChecks.length,
        fixPrNumbers,
        followupIssueNumbers,
      },
      p0Defects: p0List,
      deferredIssues: deferredList,
      untrackedFailedChecks,
      violations,
      initialEvidence: initial,
      initialValidation: initialVal,
      rerunEvidence: rerun,
      rerunValidation: rerunVal,
      emulatorBaseline: this.emulatorBaseline,
      provenance: XR_P0_TRIAGE_PROVENANCE,
    };
  }

  /**
   * Format an auditable XR-07b Korean markdown report listing all P0 fix PRs,
   * P1/P2 follow-up issues, physical re-run metrics, and V-05 S1 Go handoff status.
   *
   * Strictly preserves `[확인 필요]` wherever physical headset data has not been measured.
   */
  formatMarkdownReport(): string {
    const ev = this.evaluate();
    const tag = XR_VERIFICATION_UNVERIFIED_TAG;
    const fmtMetric = (val: number | null | undefined, unit: string): string =>
      val === null || val === undefined ? `${tag} ${unit}` : `${val} ${unit}`;

    const initialHw =
      ev.initialEvidence?.hardwareMode === "physical-headset" ? ev.initialEvidence : null;
    const rerunHw =
      ev.rerunEvidence?.hardwareMode === "physical-headset" ? ev.rerunEvidence : null;

    const lines: string[] = [
      "# XR 실기 P0 분류·수정 및 재시험 판정 보고서 (XR-07b)",
      "",
      `- 이슈: \`${ev.issueId}\` (#${ev.issueNumber})`,
      `- S1 XR Go 판정: \`${ev.verdict}\` (Go 가능: ${ev.readyForS1XRGo ? "예" : "아니오"})`,
      `- 실기 헤드셋 시험 수행 여부: ${ev.physicalRunOccurred ? "예" : tag}`,
      `- 정직성 고지: ${ev.honestyBannerKo}`,
      `- 초기 XR-07a 캡처: ${initialHw ? `\`${initialHw.captureId}\` (${initialHw.overallHardwareStatus})` : tag}`,
      `- 실기 재시험 캡처: ${rerunHw ? `\`${rerunHw.captureId}\` (${rerunHw.overallHardwareStatus})` : ev.rerunRequired ? `${tag} (재시험 미완료)` : ev.physicalRunOccurred ? "불필요 (초기 실기 시험 P0 0건 통과)" : tag}`,
      "",
      "## 1. 조립 차단 P0 결함 및 수정 PR 목록",
      "",
      "| ID | 체크 ID | 증상 | 이슈 | 수정 PR | 상태 | 재시험 검증 캡처 |",
      "|---|---|---|---|---|---|---|",
    ];

    if (ev.p0Defects.length === 0) {
      lines.push(
        `| - | - | ${ev.physicalRunOccurred ? "조립 차단 P0 결함 없음" : tag} | - | - | - | - |`,
      );
    } else {
      for (const defect of ev.p0Defects) {
        lines.push(
          `| ${defect.id} | \`${defect.checkId}\` | ${defect.summaryKo} | ${defect.issueNumber !== null ? `#${defect.issueNumber}` : tag} | ${defect.fixPrNumber !== null ? `PR #${defect.fixPrNumber}` : tag} | \`${defect.status}\` | ${defect.verifiedInRerunCaptureId ?? tag} |`,
        );
      }
    }

    lines.push(
      "",
      "## 2. 비차단(P1/P2) 후속 이슈 이관 목록",
      "",
      "| ID | 심각도 | 체크 ID | 증상 | 후속 이슈 | 상태 |",
      "|---|---|---|---|---|---|",
    );

    if (ev.deferredIssues.length === 0) {
      lines.push(
        `| - | - | - | ${ev.physicalRunOccurred ? "이관된 P1/P2 항목 없음" : tag} | - | - |`,
      );
    } else {
      for (const deferred of ev.deferredIssues) {
        lines.push(
          `| ${deferred.id} | ${deferred.severity} | \`${deferred.checkId}\` | ${deferred.summaryKo} | ${deferred.followupIssueNumber !== null ? `#${deferred.followupIssueNumber}` : tag} | \`${deferred.status}\` |`,
        );
      }
    }

    lines.push(
      "",
      "## 3. 실기 재시험 측정 요약 (실기 헤드셋 전용)",
      "",
      "| 항목 | 초기 XR-07a 실측 | 재시험 실측 |",
      "|---|---|---|",
      `| 4륜차 조립 소요 시간 | ${fmtMetric(initialHw?.metrics.assemblyDurationS, "s")} | ${fmtMetric(rerunHw?.metrics.assemblyDurationS, "s")} |`,
      `| 실기 평균 프레임률 (mean FPS) | ${fmtMetric(initialHw?.metrics.meanFps, "fps")} | ${fmtMetric(rerunHw?.metrics.meanFps, "fps")} |`,
      `| 프레임 시간 p99 | ${fmtMetric(initialHw?.metrics.p99FrameTimeMs, "ms")} | ${fmtMetric(rerunHw?.metrics.p99FrameTimeMs, "ms")} |`,
      `| Core Hub 왕복 지연 | ${fmtMetric(initialHw?.metrics.coreHubRoundTripMs, "ms")} | ${fmtMetric(rerunHw?.metrics.coreHubRoundTripMs, "ms")} |`,
      `| 영상 산출물 | ${initialHw?.artifacts.find((a) => a.kind === "video")?.pathOrUrl ?? tag} | ${rerunHw?.artifacts.find((a) => a.kind === "video")?.pathOrUrl ?? tag} |`,
      "",
      "## 4. 에뮬레이터 기준선 참고 (실기 대체 불가)",
      "",
    );

    if (!ev.emulatorBaseline) {
      lines.push(`- 상태: ${tag} (에뮬레이터 사전 점검 미첨부)`);
    } else {
      lines.push(
        `- 판정: ${ev.emulatorBaseline.passed ? "에뮬레이터 통과 (실기 검증 아님)" : "실패"}`,
        `- 정직성 고지: ${ev.emulatorBaseline.honestyNoticeKo}`,
      );
    }

    if (ev.violations.length > 0) {
      lines.push("", "## 5. 차단 위반 항목", "");
      for (const v of ev.violations) {
        lines.push(`- \`${v.code}\`: ${v.messageKo}`);
      }
    }

    lines.push("", "## S1 Go (V-05) 인계 메모", "", ev.s1GoHandoffNoteKo, "");
    return lines.join("\n");
  }

  private upsertObservedIssue(issue: XRHardwareObservedIssue, captureId: string): void {
    if (isAssemblyBlocker(issue)) {
      const existing = this.p0Defects.get(issue.id);
      const issueNumber = issue.linkedIssueNumber ?? existing?.issueNumber ?? null;
      const fixPrNumber = issue.linkedPrNumber ?? existing?.fixPrNumber ?? null;
      const status: XRP0LifecycleStatus =
        issueNumber !== null && fixPrNumber !== null ? "pr-linked" : "open";
      this.p0Defects.set(issue.id, {
        id: issue.id,
        severity: issue.severity,
        checkId: issue.checkId,
        summaryKo: issue.summaryKo,
        reproStepsKo: issue.reproStepsKo,
        blocksAssembly: true,
        disposition: "fix-now-p0",
        discoveredInCaptureId: existing?.discoveredInCaptureId ?? captureId,
        issueNumber,
        fixPrNumber,
        fixCommitSha: existing?.fixCommitSha ?? null,
        fixSummaryKo: existing?.fixSummaryKo ?? null,
        status,
        verifiedInRerunCaptureId: null,
        verifiedAtIso: null,
      });
    } else {
      const existing = this.deferredIssues.get(issue.id);
      const followupIssueNumber = issue.linkedIssueNumber ?? existing?.followupIssueNumber ?? null;
      const unexpectedPrNumber = issue.linkedPrNumber ?? existing?.unexpectedPrNumber ?? null;
      this.deferredIssues.set(issue.id, {
        id: issue.id,
        severity: issue.severity,
        checkId: issue.checkId,
        summaryKo: issue.summaryKo,
        reproStepsKo: issue.reproStepsKo,
        disposition: "defer-followup-issue",
        discoveredInCaptureId: existing?.discoveredInCaptureId ?? captureId,
        followupIssueNumber,
        unexpectedPrNumber,
        status: followupIssueNumber !== null ? "deferred-issue-opened" : "untracked",
        rationaleKo:
          existing?.rationaleKo ??
          "조립을 막지 않는 P1/P2 항목 — XR-07b에서 수정하지 않고 새 후속 이슈로 이관",
      });
    }
  }

  private invalidateVerifiedStatusOnP0(defectId: string): void {
    const existing = this.p0Defects.get(defectId);
    if (!existing) {
      return;
    }
    if (existing.status === "verified-fixed") {
      this.p0Defects.set(defectId, {
        ...existing,
        status:
          existing.issueNumber !== null && existing.fixPrNumber !== null ? "pr-linked" : "open",
        verifiedInRerunCaptureId: null,
        verifiedAtIso: null,
      });
    }
  }

  private isRerunStructurallyEligible(
    rerun: XRHardwareVerificationEvidence,
    validation: XRVerificationValidationResult,
  ): boolean {
    if (!validation.valid) {
      return false;
    }
    if (rerun.hardwareMode !== "physical-headset") {
      return false;
    }
    if (this.initialEvidence !== null && rerun.captureId === this.initialEvidence.captureId) {
      return false;
    }
    const expectedModel = this.initialEvidence?.headset.modelId ?? this.targetModelId;
    if (expectedModel !== null && rerun.headset.modelId !== expectedModel) {
      return false;
    }
    const initialMs = parseIsoTimestampMs(this.initialEvidence?.capturedAtIso ?? null);
    const rerunMs = parseIsoTimestampMs(rerun.capturedAtIso);
    if (initialMs !== null && rerunMs !== null && rerunMs < initialMs) {
      return false;
    }
    return true;
  }

  private findDuplicateP0Links(): {
    readonly duplicateIssues: ReadonlySet<number>;
    readonly duplicatePrs: ReadonlySet<number>;
  } {
    const issueCounts = new Map<number, number>();
    const prCounts = new Map<number, number>();
    for (const defect of this.p0Defects.values()) {
      if (defect.issueNumber !== null) {
        issueCounts.set(defect.issueNumber, (issueCounts.get(defect.issueNumber) ?? 0) + 1);
      }
      if (defect.fixPrNumber !== null) {
        prCounts.set(defect.fixPrNumber, (prCounts.get(defect.fixPrNumber) ?? 0) + 1);
      }
    }
    const duplicateIssues = new Set<number>();
    for (const [num, count] of issueCounts.entries()) {
      if (count > 1) {
        duplicateIssues.add(num);
      }
    }
    const duplicatePrs = new Set<number>();
    for (const [num, count] of prCounts.entries()) {
      if (count > 1) {
        duplicatePrs.add(num);
      }
    }
    return { duplicateIssues, duplicatePrs };
  }

  private buildHonestyBanner(
    verdict: XRS1GoVerdict,
    info: {
      readonly p0Total: number;
      readonly unresolvedP0Count: number;
      readonly deferredUntrackedCount: number;
      readonly rerunCompleted: boolean;
      readonly modelDisplayName: string | null;
    },
  ): string {
    const tag = XR_VERIFICATION_UNVERIFIED_TAG;
    const device = info.modelDisplayName ?? "실기 헤드셋";
    switch (verdict) {
      case "pending-physical-headset":
        return `${tag} A0-07 실기 헤드셋 시험 미수행 — 에뮬레이터 통과는 실기 P0 해소 및 S1 XR Go 근거가 될 수 없습니다.`;
      case "no-go-invalid-evidence":
        return `${tag} 제출된 XR 실기 증거가 스키마 또는 정직성 불변식(실기 전용)을 위반했습니다.`;
      case "no-go-open-p0":
        return `${tag} ${device} 실기 미해결 P0 ${info.unresolvedP0Count}건 / 미등록 후속 이슈 ${info.deferredUntrackedCount}건이 남아 있어 S1 XR Go 불가.`;
      case "no-go-missing-rerun":
        return `${tag} ${device} P0 수정 PR 연결 후 실기 헤드셋 재시험 통과 기록이 필요합니다 (재시험 완료=${info.rerunCompleted ? "예" : "아니오"}).`;
      case "go":
        return info.p0Total === 0
          ? `${device} 실기 시험에서 조립 차단 P0 0건으로 12항목 전체 통과 — S1 XR Go 조건 충족.`
          : `${device} 실기 P0 ${info.p0Total}건 개별 이슈·PR 수정 및 실기 재시험 12항목 통과 — S1 XR Go 조건 충족.`;
    }
  }

  private buildS1GoHandoffNote(
    verdict: XRS1GoVerdict,
    info: {
      readonly p0Total: number;
      readonly verifiedFixedP0Count: number;
      readonly deferredCount: number;
      readonly fixPrNumbers: readonly number[];
      readonly followupIssueNumbers: readonly number[];
      readonly emulatorPassed: boolean | null;
    },
  ): string {
    const tag = XR_VERIFICATION_UNVERIFIED_TAG;
    const emulatorNote =
      info.emulatorPassed === true
        ? " (에뮬레이터 기준선 자동 검증만 통과)"
        : info.emulatorPassed === false
          ? " (에뮬레이터 기준선 실패)"
          : "";

    if (verdict === "pending-physical-headset") {
      return `${tag} A0-07 실기 헤드셋 미확보로 XR-07a/XR-07b 실기 검증 미완료${emulatorNote}. S1 Go(V-05) 문서에 실기 미측정 한계를 명시해야 합니다.`;
    }
    if (verdict === "go") {
      const prList =
        info.fixPrNumbers.length > 0
          ? info.fixPrNumbers.map((n) => `PR #${n}`).join(", ")
          : "없음(초기 실기 통과)";
      const followupList =
        info.followupIssueNumbers.length > 0
          ? info.followupIssueNumbers.map((n) => `#${n}`).join(", ")
          : "없음";
      return `XR-07b S1 XR Go 충족 — P0 해결 ${info.verifiedFixedP0Count}/${info.p0Total}건 (수정 PR: ${prList}), 비차단 P1/P2 이관 ${info.deferredCount}건 (후속 이슈: ${followupList}).`;
    }
    return `${tag} XR-07b S1 XR Go 차단(\`${verdict}\`) — 미해결 P0 수정 PR 및 실기 재시험 완료 전까지 S1 XR Go 불가.`;
  }
}

/**
 * Convenience helper to evaluate an XR-07a evidence record (and optional physical re-run)
 * through `XRP0TriageGate` in one call.
 */
export function evaluateXRP0Triage(params: {
  readonly initialEvidence: XRHardwareVerificationEvidence;
  readonly rerunEvidence?: XRHardwareVerificationEvidence;
  readonly emulatorBaseline?: XRAssemblyEmulatorBaselineReport | null;
}): XRP0TriageEvaluation {
  const gate = new XRP0TriageGate({
    initialEvidence: params.initialEvidence,
    emulatorBaseline: params.emulatorBaseline ?? null,
  });
  if (params.rerunEvidence) {
    return gate.recordRerunEvidence(params.rerunEvidence);
  }
  return gate.evaluate();
}
