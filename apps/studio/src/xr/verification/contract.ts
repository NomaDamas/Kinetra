import type { Badge, Source } from "@kinetra/schemas";
import type { HeadsetTransportMode } from "../headset/contract.ts";

/**
 * Physical XR Headset Hardware Verification Contract (`XR-07`, Issue #222).
 *
 * Architectural invariants (`docs/plan/values.md` V1, V2, V3, V5; `docs/decisions/headset.md` A0-07;
 * `docs/process/xr-hardware-verification.md`):
 * - Emulator pass (`XR-01b`, IWER) NEVER counts as physical headset verification.
 * - Unverified checks MUST carry status `"unverified"` with explicit Korean tag `"[확인 필요]"`.
 * - Frame-rate, latency, and duration metrics stay `null` until measured on an actual headset
 *   (no synthetic defaults, no fabricated hardware numbers).
 * - Only physical hardware evidence records (`hardwareMode: "physical-headset"`) may set
 *   `overallHardwareStatus: "verified"`, and only when every required check passes with
 *   explicit video/capture artifacts.
 */

export const XR_VERIFICATION_SCHEMA_VERSION = "1.0.0" as const;

export const XR_VERIFICATION_UNVERIFIED_TAG = "[확인 필요]" as const;

export const XR_HEADSET_MODELS = [
  "meta-quest-3",
  "meta-quest-pro",
  "meta-quest-3s",
  "apple-vision-pro",
  "android-xr",
  "other",
] as const;
export type XRHeadsetModelId = (typeof XR_HEADSET_MODELS)[number];

/** Primary required S1 hardware matrix targets per XR-07 runbook. */
export const XR_REQUIRED_HARDWARE_TARGETS = [
  "meta-quest-3",
  "meta-quest-pro",
] as const satisfies readonly XRHeadsetModelId[];

/** Required connection transport paths covered in XR-07 hardware verification. */
export const XR_REQUIRED_TRANSPORTS = [
  "lan-https",
  "adb-reverse",
] as const satisfies readonly HeadsetTransportMode[];

export const XR_ALL_VERIFICATION_TRANSPORTS = [
  "lan-https",
  "adb-reverse",
  "tunnel-https",
] as const satisfies readonly HeadsetTransportMode[];
export type XRVerificationTransport = (typeof XR_ALL_VERIFICATION_TRANSPORTS)[number];

export const XR_INPUT_MODES = [
  "hand-tracking",
  "tracked-controllers",
  "mixed",
] as const;
export type XRVerificationInputMode = (typeof XR_INPUT_MODES)[number];

export const XR_HARDWARE_RUN_MODES = [
  "physical-headset",
  "emulator-baseline",
] as const;
export type XRHardwareRunMode = (typeof XR_HARDWARE_RUN_MODES)[number];

export const XR_CHECK_STATUSES = [
  "pass",
  "fail",
  "blocked",
  "unverified",
] as const;
export type XRCheckStatus = (typeof XR_CHECK_STATUSES)[number];

export const XR_OVERALL_HARDWARE_STATUSES = [
  "verified",
  "failed",
  "blocked",
  "unverified",
] as const;
export type XROverallHardwareStatus = (typeof XR_OVERALL_HARDWARE_STATUSES)[number];

export const XR_CHECK_CATEGORIES = [
  "connection",
  "session",
  "grab",
  "move",
  "rotate",
  "snap",
  "delete",
  "voice",
  "assembly-e2e",
  "performance",
] as const;
export type XRCheckCategory = (typeof XR_CHECK_CATEGORIES)[number];

/**
 * Canonical ordered verification checklist IDs for XR-07 hardware sign-off.
 * Maps 1:1 to sections in `docs/process/xr-hardware-verification.md`.
 */
export const XR_VERIFICATION_CHECK_IDS = [
  "conn_lan_https_secure_context",
  "conn_adb_reverse_loopback",
  "conn_core_hub_hello_sync",
  "session_enter_exit_recovery",
  "interaction_grab_direct_and_ray",
  "interaction_move_workbench_scale",
  "interaction_rotate_wrist_and_two_hand",
  "interaction_snap_ghost_and_haptics",
  "interaction_delete_confirm_and_undo",
  "interaction_voice_ptt_confirm_and_delete",
  "e2e_four_wheel_car_assembly_and_voice_edit",
  "perf_frame_rate_and_comfort",
] as const;
export type XRVerificationCheckId = (typeof XR_VERIFICATION_CHECK_IDS)[number];

export const XR_ISSUE_SEVERITIES = ["P0", "P1", "P2"] as const;
export type XRIssueSeverity = (typeof XR_ISSUE_SEVERITIES)[number];

export const XR_MEASUREMENT_BADGES = ["measured-hardware", "unverified", "estimate"] as const;
export type XRMeasurementBadge = (typeof XR_MEASUREMENT_BADGES)[number];

/**
 * Provenance metadata for XR-07 verification template & schema defaults (V5 / DoD #7).
 */
export interface XRVerificationSchemaProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_VERIFICATION_SCHEMA_PROVENANCE: XRVerificationSchemaProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-07 physical headset verification runbook & schema (A0-07 headset pending; docs/decisions/headset.md)",
  }),
});

/** Static definition of one required check in the XR-07 hardware verification matrix. */
export interface XRVerificationCheckSpec {
  readonly id: XRVerificationCheckId;
  readonly category: XRCheckCategory;
  readonly titleKo: string;
  readonly moduleRef: string;
  readonly requiredTransports: readonly XRVerificationTransport[];
  readonly requiredInputModes: readonly XRVerificationInputMode[];
  readonly acceptanceCriteriaKo: string;
  readonly blockingForGo: boolean;
}

/** Recorded outcome for one verification check inside an evidence capture file. */
export interface XRVerificationCheckRecord {
  readonly id: XRVerificationCheckId;
  readonly category: XRCheckCategory;
  readonly titleKo: string;
  readonly status: XRCheckStatus;
  /** Must include `"[확인 필요]"` whenever `status === "unverified"`. */
  readonly statusTag: string;
  readonly transportUsed: XRVerificationTransport | null;
  readonly inputModeUsed: XRVerificationInputMode | null;
  readonly verifiedOnHardware: boolean;
  readonly observedLatencyMs: number | null;
  readonly observedFps: number | null;
  readonly notes: string;
  readonly blockerIssueNumber: number | null;
  readonly artifactRefs: readonly string[];
}

/** Hardware device metadata captured from the physical headset under test. */
export interface XRHeadsetHardwareProfile {
  readonly modelId: XRHeadsetModelId;
  readonly modelDisplayName: string;
  readonly osVersion: string | null;
  readonly browserName: string | null;
  readonly browserVersion: string | null;
  readonly userAgent: string | null;
  readonly webXrSupported: boolean | null;
  readonly handTrackingSupported: boolean | null;
  readonly nominalRefreshRateHz: number | null;
}

/** Host PC + Core Hub environment metadata for reproducibility. */
export interface XRHostEnvironmentRecord {
  readonly hostOs: string | null;
  readonly gitCommitSha: string | null;
  readonly studioOrigin: string | null;
  readonly coreHubUrl: string | null;
  readonly transport: XRVerificationTransport;
  readonly tlsMode: "mkcert-lan-ca" | "trusted-tunnel-tls" | "adb-loopback-http" | "self-signed-exception";
  readonly sttBackend: string | null;
}

/** Recorded video / screenshot / log artifact attached to an XR-07 evidence capture. */
export interface XRVerificationArtifact {
  readonly id: string;
  readonly kind: "video" | "screenshot" | "diagnostics-json" | "console-log" | "adb-logcat";
  readonly pathOrUrl: string;
  readonly sha256: string | null;
  readonly capturedAtIso: string | null;
  readonly descriptionKo: string;
}

/** Measured physical headset performance & assembly session metrics (null until measured on hardware). */
export interface XRHardwareMeasuredMetrics {
  readonly assemblyDurationS: number | null;
  readonly voiceEditCount: number | null;
  readonly meanFps: number | null;
  readonly p50FrameTimeMs: number | null;
  readonly p99FrameTimeMs: number | null;
  readonly droppedFrameCount: number | null;
  readonly handTrackingDropCount: number | null;
  readonly coreHubRoundTripMs: number | null;
  readonly sttEndToEndMs: number | null;
  readonly badge: XRMeasurementBadge;
  readonly honestyNoteKo: string;
}

/** Blocker or usability defect discovered during physical headset testing (feeds XR-07b). */
export interface XRHardwareObservedIssue {
  readonly id: string;
  readonly severity: XRIssueSeverity;
  readonly checkId: XRVerificationCheckId;
  readonly summaryKo: string;
  readonly reproStepsKo: string;
  readonly blocksAssembly: boolean;
  readonly linkedIssueNumber: number | null;
  readonly linkedPrNumber: number | null;
}

/**
 * Top-level JSON evidence capture record for XR-07 / XR-07a (`docs/research/xr-headset-test.md`).
 * Matches `apps/studio/src/xr/verification/evidence.schema.json`.
 */
export interface XRHardwareVerificationEvidence {
  readonly schemaVersion: typeof XR_VERIFICATION_SCHEMA_VERSION;
  readonly issueId: "XR-07" | "XR-07a" | "XR-07b";
  readonly issueNumber: number;
  readonly captureId: string;
  readonly capturedAtIso: string | null;
  readonly operator: string | null;
  readonly hardwareMode: XRHardwareRunMode;
  readonly overallHardwareStatus: XROverallHardwareStatus;
  /** Explicit Korean honesty banner; includes `"[확인 필요]"` whenever unverified on physical hardware. */
  readonly honestyBannerKo: string;
  readonly headset: XRHeadsetHardwareProfile;
  readonly host: XRHostEnvironmentRecord;
  readonly checks: readonly XRVerificationCheckRecord[];
  readonly metrics: XRHardwareMeasuredMetrics;
  readonly artifacts: readonly XRVerificationArtifact[];
  readonly observedIssues: readonly XRHardwareObservedIssue[];
  readonly goDecisionNoteKo: string;
}

export interface XRVerificationValidationIssue {
  readonly path: string;
  readonly code:
    | "invalid_root"
    | "invalid_schema_version"
    | "invalid_enum"
    | "missing_field"
    | "invalid_type"
    | "invalid_number"
    | "missing_required_check"
    | "duplicate_check_id"
    | "unverified_tag_missing"
    | "emulator_cannot_verify_hardware"
    | "verified_status_mismatch"
    | "missing_verified_metrics"
    | "missing_verified_artifact"
    | "p0_blocker_unlinked";
  readonly message: string;
}

export interface XRVerificationSummary {
  readonly totalChecks: number;
  readonly passed: number;
  readonly failed: number;
  readonly blocked: number;
  readonly unverified: number;
  readonly blockingFailures: number;
  readonly p0IssueCount: number;
  readonly hardwareVerified: boolean;
  readonly statusTag: string;
}

export interface XRVerificationValidationResult {
  readonly valid: boolean;
  readonly issues: readonly XRVerificationValidationIssue[];
  readonly summary: XRVerificationSummary;
}
