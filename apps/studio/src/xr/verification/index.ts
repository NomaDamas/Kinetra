/**
 * Public entry point for Physical XR Headset Verification (`XR-07`, Issue #222).
 *
 * Exports:
 * - Canonical hardware verification matrix & check IDs (`XR_VERIFICATION_CHECK_SPECS`, `XR_VERIFICATION_CHECK_IDS`)
 * - Honest `[확인 필요]` evidence template builder (`createUnverifiedHardwareEvidenceTemplate`)
 * - Schema + honesty invariant validator (`validateHardwareVerificationEvidence`, `summarizeHardwareVerification`)
 * - Matching JSON Schema at `apps/studio/src/xr/verification/evidence.schema.json`
 * - Matching runbook at `docs/process/xr-hardware-verification.md`
 */

export {
  XR_ALL_VERIFICATION_TRANSPORTS,
  XR_CHECK_CATEGORIES,
  XR_CHECK_STATUSES,
  XR_HARDWARE_RUN_MODES,
  XR_HEADSET_MODELS,
  XR_INPUT_MODES,
  XR_ISSUE_SEVERITIES,
  XR_MEASUREMENT_BADGES,
  XR_OVERALL_HARDWARE_STATUSES,
  XR_REQUIRED_HARDWARE_TARGETS,
  XR_REQUIRED_TRANSPORTS,
  XR_VERIFICATION_CHECK_IDS,
  XR_VERIFICATION_SCHEMA_PROVENANCE,
  XR_VERIFICATION_SCHEMA_VERSION,
  XR_VERIFICATION_UNVERIFIED_TAG,
  type XRCheckCategory,
  type XRCheckStatus,
  type XRHardwareMeasuredMetrics,
  type XRHardwareObservedIssue,
  type XRHardwareRunMode,
  type XRHardwareVerificationEvidence,
  type XRHeadsetHardwareProfile,
  type XRHeadsetModelId,
  type XRHostEnvironmentRecord,
  type XRIssueSeverity,
  type XRMeasurementBadge,
  type XROverallHardwareStatus,
  type XRVerificationArtifact,
  type XRVerificationCheckId,
  type XRVerificationCheckRecord,
  type XRVerificationCheckSpec,
  type XRVerificationInputMode,
  type XRVerificationSchemaProvenance,
  type XRVerificationSummary,
  type XRVerificationTransport,
  type XRVerificationValidationIssue,
  type XRVerificationValidationResult,
} from "./contract.ts";

export {
  createUnverifiedHardwareEvidenceTemplate,
  summarizeHardwareVerification,
  validateHardwareVerificationEvidence,
  XR_HEADSET_MODEL_DISPLAY_NAMES,
  XR_VERIFICATION_CHECK_SPEC_MAP,
  XR_VERIFICATION_CHECK_SPECS,
  type CreateUnverifiedEvidenceOptions,
} from "./validator.ts";
