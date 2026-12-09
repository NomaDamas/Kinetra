import type { Badge, Frame, PlatformTag } from "@kinetra/schemas";
import { computeTrajectoryHash } from "../camera/presets.ts";
import {
  auditTrajectoryIntegrity,
  FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  FRAME_CAPTURE_V4_NOTICE,
  type TrajectoryIntegrityReport,
} from "../camera/frame-capture.ts";
import { hashJson, type Sha256Digest } from "../skins/hash.ts";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  auditHaloCaptionTrack,
  HALO_CAPTION_BADGE_LABELS,
  HALO_CAPTION_FORBIDDEN_PHRASES,
  HALO_CAPTION_HONESTY_LABELS,
  HaloCaptionGenerator,
  type HaloCaptionGenerationInput,
  type HaloCaptionTrack,
  type HaloSegmentCaptionGroup,
} from "./captions.ts";
import {
  DEFAULT_SEGMENT_DURATIONS_S,
  formatPercent,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  HaloEditor,
  type HaloKeyAssumption,
  type HaloRecordedAttempt,
  type HaloSegmentId,
  type HaloTrajectoryAudit,
  type HaloVerdictCode,
  type HaloVerdictContext,
} from "./editor/contract.ts";

/**
 * H-02c Optional TTS Narration (`apps/studio/src/halo/tts.ts`, Issue #194).
 *
 * Provides optional, off-by-default (`enabled: false`) Web Speech API (`SpeechSynthesis`)
 * narration aligned to the fixed 4-segment Halo structure (`question` → `attempt` →
 * `verdict_reveal` → `end_card`) from H-02a / H-02b / SC-08 S10.
 *
 * Core invariants:
 * - **Optional & Off by Default (SC-08 S10, WCAG 2.2.2)**:
 *   - Narration starts disabled (`enabled: false`), never auto-plays, and requires explicit
 *     opt-in (`enable()` / `setEnabled(true)`) + playback action (`play()`).
 *   - Graceful fallback when `window.speechSynthesis` is absent (headless/SSR/unsupported
 *     browsers): script generation, duration alignment, license inspection, and V1/V4 audits
 *     still work deterministically; playback degrades cleanly without throwing unhandled errors.
 * - **V1 (정직한 판정)**:
 *   - Narration scripts are generated directly from `HaloCaptionTrack` (or `HaloEditor`) and
 *     preserve all mandatory V1 honesty labels:
 *     - `FEASIBLE_FOUND`: `p_success`, 95% CI, sample count `n`, key assumptions, L3 `"실물 검증 없음"`.
 *     - Non-`FEASIBLE_FOUND`: verdict summary, `"확률 미산출 · <이유>"`, `"민감도 미산출 · <이유>"`,
 *       key assumptions, L3 notice.
 *     - `none`: `"판정 없음: 1회 실행"` with ZERO fabricated percentages or `0%`.
 *     - `invalid`: `"무효: 다시 판정해야 합니다"` with ZERO promoted stale probabilities.
 *     - Successful attempt scenes always narrate `"표본 중 하나"`; failed attempts narrate
 *       J-06 failure cause + simulation timestamp; end card narrates attempt counts (E1–E3).
 *   - Mandatory honesty narration segments are marked `locked: true` (`disableable: false`);
 *     attempting to mute/strip a mandatory honesty segment throws `MandatoryNarrationError`.
 *   - Custom user script overrides are audited against `HALO_CAPTION_FORBIDDEN_PHRASES` and
 *     mandatory V1 labels.
 * - **V4 (보여줄 수 있는 결과)**:
 *   - Strictly read-only over recorded `Frame[]` trajectories; baseline SHA-256 trajectory
 *     hashes are verified before and after narration script building.
 * - **V5 (깨끗한 출처 & 라이선스 원장)**:
 *   - Records explicit license and provenance metadata for the TTS engine/model (W3C Web Speech
 *     API browser-native synthesis + explicit optional pluggable model ledger entries), with
 *     explicit rejection of copyleft/incompatible TTS licenses (e.g., AGPL such as ChatTTS).
 *   - Every numeric parameter (rate, pitch, volume, estimated duration, segment duration) has
 *     bounded SI/ratio semantics and explicit `default` vs `declared` provenance.
 *   - Zero hardcoded planet gravity or liquid density literals anywhere in this module.
 */

export const HALO_TTS_SCHEMA_VERSION = 1 as const;

/** Supported Halo TTS narration languages (BCP-47 tags). */
export const HALO_TTS_LANGUAGES = ["ko-KR", "en-US"] as const;

export type HaloTtsLanguage = (typeof HALO_TTS_LANGUAGES)[number];

/** Canonical display labels for supported TTS languages. */
export const HALO_TTS_LANGUAGE_LABELS: Readonly<Record<HaloTtsLanguage, string>> = Object.freeze({
  "ko-KR": "한국어 (ko-KR)",
  "en-US": "English (en-US)",
});

/** Playback lifecycle states for `HaloTTSNarrator`. */
export const HALO_TTS_PLAYBACK_STATES = [
  "idle",
  "playing",
  "paused",
  "stopped",
  "completed",
  "unavailable",
  "error",
] as const;

export type HaloTtsPlaybackState = (typeof HALO_TTS_PLAYBACK_STATES)[number];

/** Canonical SC-08 S10 & V1/V4/V5 copy constants for Halo TTS narration. */
export const HALO_TTS_HONESTY_COPY = Object.freeze({
  defaultDisabledNotice: "내레이션 꺼짐 (선택 기능 · 기본 끔)",
  licenseRecordedBadge: "TTS 모델 · 라이선스 기록됨",
  overrunNotice: "음성이 구간보다 깁니다 · 구간 길이를 늘리거나 말하기 속도를 높이세요",
  unsupportedNotice: "이 브라우저에서는 Web Speech API 음성 합성을 지원하지 않습니다",
  mandatoryLockedReason: "판정·한계 내레이션의 정직성 문구는 끌 수 없습니다",
  disabledPlaybackNotice: "내레이션이 꺼져 있습니다. 먼저 내레이션을 켠 뒤 재생하세요.",
  v4TrajectoryReadonly: FRAME_CAPTURE_V4_NOTICE,
  v4MismatchTitle: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  v4MismatchDetail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  enNoVerdict: "No verdict: single run preview only.",
  enInvalidVerdict: "Verdict invalidated: re-run Monte Carlo evaluation required.",
  enSampleOfMany: "One sample among many.",
  enL3Empty: "Level 3 physical hardware verification: none.",
  enOutOfModel: "Out of model: cannot produce a verdict.",
  enInfeasibleSummary: "Necessary condition not satisfied in this model.",
  enNotFoundSummary: "Not found within search budget (weak evidence).",
  enFeasibleSummary: "Feasible trajectory found in this model.",
  enProbabilityNotComputed: "Probability not computed",
  enSensitivityNotComputed: "Sensitivity not computed",
} as const);

/** Numeric configuration bounds for Web Speech API parameters (V5 `default` vs `declared`). */
export const HALO_TTS_PARAM_BOUNDS = Object.freeze({
  minRate: 0.5,
  maxRate: 2.0,
  defaultRate: 1.0,
  minPitch: 0.5,
  maxPitch: 2.0,
  defaultPitch: 1.0,
  minVolume: 0.0,
  maxVolume: 1.0,
  defaultVolume: 1.0,
  /**
   * Empirical baseline speaking rates at `rate = 1.0` used to estimate segment duration alignment
   * (`estimate` badge). Values intentionally avoid planet-gravity / liquid-density ranges.
   */
  baselineCharsPerSecondKo: 5.5,
  baselineCharsPerSecondEn: 14.0,
  minUtteranceDurationS: 0.4,
  segmentPauseS: 0.25,
} as const);

/** Policy-disallowed TTS license identifiers (per docs/plan/history/final-plan.md license policy). */
export const DISALLOWED_TTS_LICENSES: readonly string[] = Object.freeze([
  "AGPL-3.0",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "GPL-2.0",
  "GPL-3.0",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "UNLICENSED",
  "UNKNOWN",
]);

/** V5 license ledger entry for a TTS engine / model backend. */
export interface HaloTtsLicenseRecord {
  readonly modelId: string;
  readonly modelName: string;
  readonly provider: string;
  readonly spdxId: string;
  readonly licenseName: string;
  readonly sourceUrl: string;
  readonly commercialUseAllowed: boolean;
  readonly attributionRequired: boolean;
  readonly localExecution: boolean;
  readonly verified: boolean;
  readonly badge: Badge;
  readonly notes: string;
}

/** Built-in V5 TTS license ledger (default Web Speech API browser synthesis). */
export const WEB_SPEECH_API_LICENSE_RECORD: Readonly<HaloTtsLicenseRecord> = Object.freeze({
  modelId: "w3c-web-speech-api",
  modelName: "Browser Native SpeechSynthesis (Web Speech API)",
  provider: "W3C Web Speech API / Host Browser & OS Speech Engine",
  spdxId: "W3C-20150513",
  licenseName: "W3C Software and Document License (Browser Built-in API; zero bundled model weights)",
  sourceUrl: "https://webaudio.github.io/web-speech-api/",
  commercialUseAllowed: true,
  attributionRequired: false,
  localExecution: true,
  verified: true,
  badge: "cite",
  notes:
    "No external neural weights are bundled or redistributed. Speech synthesis delegates to the host browser/OS SpeechSynthesis voice selected by the user.",
});

/** Default registry of vetted TTS license records. */
export const HALO_TTS_LICENSE_LEDGER: readonly HaloTtsLicenseRecord[] = Object.freeze([
  WEB_SPEECH_API_LICENSE_RECORD,
]);

/** Minimal Web Speech API voice descriptor (structural match to DOM `SpeechSynthesisVoice`). */
export interface SpeechSynthesisVoiceLike {
  readonly voiceURI: string;
  readonly name: string;
  readonly lang: string;
  readonly localService?: boolean;
  readonly default?: boolean;
}

/** Minimal Web Speech API utterance descriptor (structural match to DOM `SpeechSynthesisUtterance`). */
export interface SpeechSynthesisUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  voice: SpeechSynthesisVoiceLike | null;
  onstart: ((event: unknown) => void) | null;
  onend: ((event: unknown) => void) | null;
  onerror: ((event: { readonly error?: string; readonly message?: string }) => void) | null;
  onpause: ((event: unknown) => void) | null;
  onresume: ((event: unknown) => void) | null;
}

/** Structural subset of browser `SpeechSynthesis` for deterministic testing and headless fallback. */
export interface SpeechSynthesisLike {
  readonly speaking: boolean;
  readonly paused: boolean;
  readonly pending: boolean;
  speak(utterance: SpeechSynthesisUtteranceLike): void;
  cancel(): void;
  pause(): void;
  resume(): void;
  getVoices(): readonly SpeechSynthesisVoiceLike[];
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

/** Factory creating a `SpeechSynthesisUtteranceLike` instance. */
export type UtteranceFactory = (text: string) => SpeechSynthesisUtteranceLike;

/** Provenance metadata for numeric TTS playback parameters (V5). */
export interface HaloTtsParamProvenance {
  readonly rate: "default" | "declared";
  readonly pitch: "default" | "declared";
  readonly volume: "default" | "declared";
  readonly language: "default" | "declared";
}

/** User-configurable Halo TTS settings. */
export interface HaloTtsConfig {
  /** Optional feature flag — defaults to `false` (SC-08 S10: 기본 끔). */
  readonly enabled: boolean;
  readonly language: HaloTtsLanguage;
  /** Optional explicit voice URI; when null, best matching voice for `language` is chosen. */
  readonly voiceURI: string | null;
  /** Speaking rate multiplier (`[0.5, 2.0]`, default `1.0`). */
  readonly rate: number;
  /** Speaking pitch multiplier (`[0.5, 2.0]`, default `1.0`). */
  readonly pitch: number;
  /** Output gain (`[0.0, 1.0]`, default `1.0`). */
  readonly volume: number;
  /** Include key assumption details in `verdict_reveal` narration (default `true`). */
  readonly narrateKeyAssumptions: boolean;
  /** Include end-card attempt count summary in `end_card` narration (default `true`). */
  readonly narrateAttemptSummary: boolean;
  /** V5 parameter provenance tracking. */
  readonly provenance: HaloTtsParamProvenance;
}

/** Per-segment narration cue aligned to one of the four fixed Halo segments. */
export interface HaloNarrationCue {
  readonly cueId: string;
  readonly index: number;
  readonly segmentId: HaloSegmentId;
  readonly segmentLabel: string;
  readonly language: HaloTtsLanguage;
  /** Spoken narration text including mandatory V1 honesty clauses. */
  readonly text: string;
  /** Mandatory honesty lines that cannot be stripped from this segment's narration. */
  readonly mandatoryClauses: readonly string[];
  /** True when the segment contains mandatory V1 honesty content (cannot be disabled when TTS is active). */
  readonly locked: boolean;
  /** Explicit lock reason when `locked === true`. */
  readonly lockReason: string | null;
  /** Segment start time in the composite Halo timeline [s] (`default`/`declared`). */
  readonly startS: number;
  /** Segment end time in the composite Halo timeline [s]. */
  readonly endS: number;
  /** Allocated segment duration [s]. */
  readonly segmentDurationS: number;
  /** Estimated spoken duration at the active `rate` [s] (V5 `estimate`). */
  readonly estimatedDurationS: number;
  /** Provenance badge for `estimatedDurationS`. */
  readonly durationEstimateBadge: "estimate";
  /** True when `estimatedDurationS > segmentDurationS` (SC-08 S10 overrun guidance). */
  readonly overrunsSegment: boolean;
  /** Overrun amount [s] (`0` when narration fits within `segmentDurationS`). */
  readonly overrunS: number;
  /** Suggested speaking rate (clamped to `[minRate, maxRate]`) that fits inside `segmentDurationS`. */
  readonly suggestedFitRate: number;
  /** Human-readable SC-08 S10 overrun warning when `overrunsSegment === true`, else null. */
  readonly overrunNotice: string | null;
  /** Character count of `text`. */
  readonly charCount: number;
  /** Whether the user customized the editable portion of this cue. */
  readonly customized: boolean;
}

/** V1 honesty, license, timing, and V4 trajectory audit report for a narration script. */
export interface HaloNarrationAuditReport {
  readonly valid: boolean;
  readonly verdictKind: HaloVerdictContext["kind"];
  readonly verdictCode: HaloVerdictCode | null;
  readonly forbiddenPhraseMatches: readonly string[];
  readonly violations: readonly string[];
  readonly hasMandatoryHonestyClauses: boolean;
  readonly licenseVerified: boolean;
  readonly licenseDisallowed: boolean;
  readonly v4TrajectoryValid: boolean;
  readonly overrunSegmentIds: readonly HaloSegmentId[];
}

/** Complete deterministic narration script aligned to a `HaloCaptionTrack`. */
export interface HaloNarrationScript {
  readonly schemaVersion: typeof HALO_TTS_SCHEMA_VERSION;
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly planetLabel: string;
  readonly language: HaloTtsLanguage;
  readonly rate: number;
  readonly totalSegmentDurationS: number;
  readonly totalEstimatedDurationS: number;
  readonly verdict: HaloVerdictContext;
  readonly evidenceLevel: "L1" | "L2" | "none";
  readonly cues: readonly HaloNarrationCue[];
  readonly license: HaloTtsLicenseRecord;
  readonly licenseBadgeLabel: string;
  readonly sourceCaptionHash: Sha256Digest;
  readonly trajectoryAudit: HaloTrajectoryAudit;
  readonly audit: HaloNarrationAuditReport;
  readonly contentHash: Sha256Digest;
}

/** Immutable snapshot of `HaloTTSNarrator` state for UI bindings and subscribers. */
export interface HaloTtsNarratorSnapshot {
  readonly enabled: boolean;
  readonly supported: boolean;
  readonly playbackState: HaloTtsPlaybackState;
  readonly config: HaloTtsConfig;
  readonly activeVoice: SpeechSynthesisVoiceLike | null;
  readonly availableVoices: readonly SpeechSynthesisVoiceLike[];
  readonly activeSegmentId: HaloSegmentId | null;
  readonly activeCueIndex: number | null;
  readonly completedSegmentIds: readonly HaloSegmentId[];
  readonly script: HaloNarrationScript | null;
  readonly license: HaloTtsLicenseRecord;
  readonly licenseBadgeLabel: string;
  readonly lastError: string | null;
  readonly statusNotice: string;
}

/** Listener invoked whenever `HaloTTSNarrator` state transitions. */
export type HaloTtsStateListener = (snapshot: HaloTtsNarratorSnapshot) => void;

/** Constructor options for `HaloTTSNarrator`. */
export interface HaloTtsNarratorOptions {
  readonly enabled?: boolean;
  readonly language?: HaloTtsLanguage;
  readonly voiceURI?: string | null;
  readonly rate?: number;
  readonly pitch?: number;
  readonly volume?: number;
  readonly narrateKeyAssumptions?: boolean;
  readonly narrateAttemptSummary?: boolean;
  /** Optional injected Web Speech API engine (defaults to `globalThis.speechSynthesis` if available). */
  readonly synthesis?: SpeechSynthesisLike | null;
  /** Optional custom utterance factory (defaults to `SpeechSynthesisUtterance` when present). */
  readonly createUtterance?: UtteranceFactory;
  /** Optional TTS license record override (validated against `DISALLOWED_TTS_LICENSES`). */
  readonly licenseRecord?: HaloTtsLicenseRecord;
  /** Optional caption generator reused when building scripts directly from `HaloEditor` or raw inputs. */
  readonly captionGenerator?: HaloCaptionGenerator;
  /** Optional platform tag for V4 trajectory integrity checks. */
  readonly currentPlatform?: PlatformTag | null;
}

/** Optional per-segment user text overrides when building a script (editable question copy only). */
export interface HaloNarrationBuildOptions {
  readonly language?: HaloTtsLanguage;
  readonly rate?: number;
  readonly narrateKeyAssumptions?: boolean;
  readonly narrateAttemptSummary?: boolean;
  /** Optional user-supplied intro override for the editable `question` segment. */
  readonly questionNarrationOverride?: string;
}

/** Typed error codes for `HaloTtsError`. */
export type HaloTtsErrorCode =
  | "TTS_DISABLED"
  | "TTS_UNSUPPORTED"
  | "NO_SCRIPT_LOADED"
  | "INVALID_SEGMENT"
  | "INVALID_CONFIG"
  | "DISALLOWED_LICENSE"
  | "UNVERIFIED_LICENSE"
  | "TRAJECTORY_HASH_MISMATCH"
  | "NARRATION_AUDIT_FAILED"
  | "SYNTHESIS_ERROR";

/** Structured error thrown by `HaloTTSNarrator` on invalid configuration or policy violations. */
export class HaloTtsError extends Error {
  readonly code: HaloTtsErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: HaloTtsErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "HaloTtsError";
    this.code = code;
    this.details = details;
  }
}

/** Error thrown when a caller attempts to strip or silence mandatory V1 honesty narration. */
export class MandatoryNarrationError extends Error {
  readonly segmentId: HaloSegmentId;
  readonly lockReason: string;

  constructor(
    segmentId: HaloSegmentId,
    lockReason: string = HALO_TTS_HONESTY_COPY.mandatoryLockedReason,
  ) {
    super(`필수 판정·한계 내레이션(${segmentId})은 끌 수 없습니다: ${lockReason}`);
    this.name = "MandatoryNarrationError";
    this.segmentId = segmentId;
    this.lockReason = lockReason;
  }
}

/**
 * Validate a TTS model license record against Kinetra's V5 clean-provenance policy.
 * Rejects unverified records, missing SPDX/URL metadata, and copyleft licenses (GPL/AGPL).
 */
export function validateTtsLicenseRecord(record: HaloTtsLicenseRecord): void {
  const spdx = record.spdxId.trim();
  const normalizedSpdx = spdx.toUpperCase();
  if (!record.modelId.trim() || !record.modelName.trim() || !spdx || !record.sourceUrl.trim()) {
    throw new HaloTtsError(
      "UNVERIFIED_LICENSE",
      "TTS 모델의 식별자, 이름, SPDX 라이선스, 출처 URL을 모두 기록해야 합니다.",
      { modelId: record.modelId, spdxId: record.spdxId },
    );
  }
  const isDisallowed = DISALLOWED_TTS_LICENSES.some(
    (bad) => normalizedSpdx === bad.toUpperCase() || normalizedSpdx.startsWith(`${bad.toUpperCase()}-`),
  );
  if (isDisallowed) {
    throw new HaloTtsError(
      "DISALLOWED_LICENSE",
      `허용되지 않는 TTS 라이선스입니다(${record.spdxId}): GPL/AGPL 계열 모델은 서비스에 포함할 수 없습니다.`,
      { modelId: record.modelId, spdxId: record.spdxId },
    );
  }
  if (!record.verified) {
    throw new HaloTtsError(
      "UNVERIFIED_LICENSE",
      `라이선스 검증이 완료되지 않은 TTS 모델입니다(${record.modelId}).`,
      { modelId: record.modelId, spdxId: record.spdxId },
    );
  }
}

/** Clamp a numeric TTS parameter into `[min, max]`, throwing `HaloTtsError` on non-finite input. */
function validateBoundedParam(
  name: "rate" | "pitch" | "volume",
  value: number,
  min: number,
  max: number,
): number {
  if (!Number.isFinite(value)) {
    throw new HaloTtsError("INVALID_CONFIG", `TTS ${name} 값은 유한한 숫자여야 합니다: ${String(value)}`);
  }
  if (value < min || value > max) {
    throw new HaloTtsError(
      "INVALID_CONFIG",
      `TTS ${name} 값(${value})은 허용 범위 [${min}, ${max}] 안이어야 합니다.`,
      { name, value, min, max },
    );
  }
  return Number(value.toFixed(3));
}

/** Validate a language tag against `HALO_TTS_LANGUAGES`. */
export function validateTtsLanguage(language: string): HaloTtsLanguage {
  if ((HALO_TTS_LANGUAGES as readonly string[]).includes(language)) {
    return language as HaloTtsLanguage;
  }
  throw new HaloTtsError(
    "INVALID_CONFIG",
    `지원하지 않는 TTS 언어입니다: ${language} (허용: ${HALO_TTS_LANGUAGES.join(", ")})`,
    { language },
  );
}

/**
 * Estimate spoken duration [s] for a narration string given `language` and `rate` (V5 `estimate`).
 * Deterministic and pure so tests and UI alignment indicators never depend on host audio hardware.
 */
export function estimateNarrationDurationS(
  text: string,
  language: HaloTtsLanguage,
  rate: number = HALO_TTS_PARAM_BOUNDS.defaultRate,
): number {
  const safeRate = validateBoundedParam(
    "rate",
    rate,
    HALO_TTS_PARAM_BOUNDS.minRate,
    HALO_TTS_PARAM_BOUNDS.maxRate,
  );
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return 0;

  const baseCps =
    language === "ko-KR"
      ? HALO_TTS_PARAM_BOUNDS.baselineCharsPerSecondKo
      : HALO_TTS_PARAM_BOUNDS.baselineCharsPerSecondEn;

  const charCount = Array.from(cleaned).length;
  // Count sentence punctuation pauses for realistic duration estimation.
  const pauseMarks = (cleaned.match(/[.!?。·,:;]/g) ?? []).length;
  const rawS = (charCount / baseCps + pauseMarks * 0.08) / safeRate;
  const bounded = Math.max(HALO_TTS_PARAM_BOUNDS.minUtteranceDurationS, rawS);
  return Math.round(bounded * 100) / 100;
}

/**
 * Compute a suggested speaking rate (clamped to `[minRate, maxRate]`) that would allow
 * `estimatedAt1xS` to fit within `segmentDurationS`.
 */
export function computeSuggestedFitRate(
  text: string,
  language: HaloTtsLanguage,
  segmentDurationS: number,
): number {
  if (!Number.isFinite(segmentDurationS) || segmentDurationS <= 0) {
    return HALO_TTS_PARAM_BOUNDS.maxRate;
  }
  const durationAt1x = estimateNarrationDurationS(text, language, 1.0);
  if (durationAt1x <= segmentDurationS) {
    return HALO_TTS_PARAM_BOUNDS.defaultRate;
  }
  const needed = durationAt1x / segmentDurationS;
  const clamped = Math.max(
    HALO_TTS_PARAM_BOUNDS.minRate,
    Math.min(HALO_TTS_PARAM_BOUNDS.maxRate, needed),
  );
  return Math.ceil(clamped * 20) / 20; // Round up to 0.05 step
}

/**
 * Select the best matching `SpeechSynthesisVoiceLike` for a target language and optional voiceURI.
 * Priority:
 * 1. Exact `voiceURI` match (if specified).
 * 2. Exact BCP-47 language match (preferring `localService`, then `default`).
 * 3. Primary language subtag match (`ko` for `ko-KR`, `en` for `en-US`).
 * 4. Null when no matching voice is available.
 */
export function selectBestTtsVoice(
  voices: readonly SpeechSynthesisVoiceLike[],
  language: HaloTtsLanguage,
  preferredVoiceURI?: string | null,
): SpeechSynthesisVoiceLike | null {
  if (voices.length === 0) return null;

  if (preferredVoiceURI) {
    const exactUri = voices.find((v) => v.voiceURI === preferredVoiceURI);
    if (exactUri) return exactUri;
  }

  const targetLower = language.toLowerCase();
  const primarySubtag = targetLower.split("-")[0] ?? targetLower;

  const exactLang = voices.filter((v) => v.lang.toLowerCase() === targetLower);
  if (exactLang.length > 0) {
    return pickPreferredVoice(exactLang);
  }

  const subtagLang = voices.filter((v) => {
    const vLang = v.lang.toLowerCase();
    return vLang === primarySubtag || vLang.startsWith(`${primarySubtag}-`) || vLang.startsWith(`${primarySubtag}_`);
  });
  if (subtagLang.length > 0) {
    return pickPreferredVoice(subtagLang);
  }

  return null;
}

function pickPreferredVoice(candidates: readonly SpeechSynthesisVoiceLike[]): SpeechSynthesisVoiceLike {
  const localDefault = candidates.find((v) => v.localService && v.default);
  if (localDefault) return localDefault;
  const localAny = candidates.find((v) => v.localService);
  if (localAny) return localAny;
  const defaultAny = candidates.find((v) => v.default);
  if (defaultAny) return defaultAny;
  return candidates[0]!;
}

/** Format an assumption for spoken narration, keeping V5 badge provenance intact. */
function formatAssumptionSpoken(assumption: HaloKeyAssumption, language: HaloTtsLanguage): string {
  const unitPart = assumption.unit ? ` ${assumption.unit}` : "";
  if (language === "ko-KR") {
    const badgeText = HALO_CAPTION_BADGE_LABELS[assumption.badge];
    const provenance = assumption.modifier ? `${assumption.modifier}, ${badgeText}` : badgeText;
    return `${assumption.label} ${assumption.valueText}${unitPart} (${provenance})`;
  }
  const enBadges: Readonly<Record<Badge, string>> = {
    sim: "simulated",
    cite: "cited",
    default: "default",
    declared: "user-declared",
    estimate: "estimate",
  };
  const provenance = assumption.modifier
    ? `${assumption.modifier}, ${enBadges[assumption.badge]}`
    : enBadges[assumption.badge];
  return `${assumption.label} ${assumption.valueText}${unitPart} (${provenance})`;
}

/** English planet labels mirroring `PLANET_LABELS`. */
const PLANET_LABELS_EN: Readonly<Record<PlanetId, string>> = Object.freeze({
  earth: "Earth",
  mars: "Mars",
  moon: "Moon",
});

/** Build spoken text and mandatory V1 honesty clauses for one Halo segment. */
function buildSegmentNarrationContent(
  track: HaloCaptionTrack,
  segment: HaloSegmentCaptionGroup,
  language: HaloTtsLanguage,
  options: {
    readonly narrateKeyAssumptions: boolean;
    readonly narrateAttemptSummary: boolean;
    readonly questionNarrationOverride?: string;
  },
): {
  readonly text: string;
  readonly mandatoryClauses: readonly string[];
  readonly locked: boolean;
  readonly lockReason: string | null;
  readonly customized: boolean;
} {
  const { verdict } = track;
  const parts: string[] = [];
  const mandatoryClauses: string[] = [];
  let customized = false;

  if (segment.segmentId === "question") {
    const defaultQuestionLine = segment.lines.find((l) => l.editable)?.text ?? segment.lines[0]?.text ?? "";
    const overrideText = options.questionNarrationOverride?.trim();
    if (overrideText) {
      parts.push(overrideText);
      customized = true;
    } else if (language === "ko-KR") {
      parts.push(defaultQuestionLine || `${track.planetLabel}에서 ${track.projectName} 검증`);
    } else {
      const planetEn = PLANET_LABELS_EN[track.planet];
      parts.push(
        defaultQuestionLine
          ? `${planetEn} simulation for ${track.projectName}. ${defaultQuestionLine}`
          : `${planetEn} simulation for ${track.projectName}.`,
      );
    }

    if (verdict.kind === "none") {
      const clause =
        language === "ko-KR"
          ? `${HALO_HONESTY_COPY.noVerdict}. ${HALO_HONESTY_COPY.l1Phrase}.`
          : HALO_TTS_HONESTY_COPY.enNoVerdict;
      parts.push(clause);
      mandatoryClauses.push(
        language === "ko-KR" ? HALO_HONESTY_COPY.noVerdict : HALO_TTS_HONESTY_COPY.enNoVerdict,
      );
    } else if (verdict.kind === "invalid") {
      const clause =
        language === "ko-KR"
          ? `${HALO_HONESTY_COPY.invalidVerdict}.`
          : HALO_TTS_HONESTY_COPY.enInvalidVerdict;
      parts.push(clause);
      mandatoryClauses.push(
        language === "ko-KR" ? HALO_HONESTY_COPY.invalidVerdict : HALO_TTS_HONESTY_COPY.enInvalidVerdict,
      );
    }

    const locked = mandatoryClauses.length > 0;
    return {
      text: joinSpokenParts(parts),
      mandatoryClauses: Object.freeze(mandatoryClauses),
      locked,
      lockReason: locked ? HALO_TTS_HONESTY_COPY.mandatoryLockedReason : null,
      customized,
    };
  }

  if (segment.segmentId === "attempt") {
    const attemptCue = segment.cues[0];
    const outcome = attemptCue?.attemptOutcome ?? null;

    if (outcome === "success") {
      if (language === "ko-KR") {
        parts.push(`성공 조건을 충족한 시도 장면입니다. ${HALO_HONESTY_COPY.sampleOfMany}.`);
        mandatoryClauses.push(HALO_HONESTY_COPY.sampleOfMany);
      } else {
        parts.push(`Recorded attempt meeting the success criterion. ${HALO_TTS_HONESTY_COPY.enSampleOfMany}`);
        mandatoryClauses.push(HALO_TTS_HONESTY_COPY.enSampleOfMany);
      }
    } else if (outcome === "failure") {
      const causeLine = segment.lines.find((l) => l.id.includes("failure"))?.text;
      if (language === "ko-KR") {
        parts.push(causeLine ? `실패 시도: ${causeLine}.` : "실패한 시도의 기록된 궤적입니다.");
        if (causeLine) {
          mandatoryClauses.push(causeLine);
        }
      } else {
        parts.push(causeLine ? `Failed attempt: ${causeLine}.` : "Recorded failed attempt trajectory.");
        if (causeLine) {
          mandatoryClauses.push(causeLine);
        }
      }
    } else {
      parts.push(
        language === "ko-KR"
          ? `${HALO_HONESTY_COPY.recordedTrajectoryReadonly}.`
          : "Playing back the recorded simulation trajectory.",
      );
    }

    if (verdict.kind === "none") {
      const noVerdictClause =
        language === "ko-KR" ? `${HALO_HONESTY_COPY.noVerdict}.` : HALO_TTS_HONESTY_COPY.enNoVerdict;
      parts.push(noVerdictClause);
      mandatoryClauses.push(
        language === "ko-KR" ? HALO_HONESTY_COPY.noVerdict : HALO_TTS_HONESTY_COPY.enNoVerdict,
      );
    } else if (verdict.kind === "invalid") {
      const invalidClause =
        language === "ko-KR"
          ? `${HALO_HONESTY_COPY.invalidVerdict}.`
          : HALO_TTS_HONESTY_COPY.enInvalidVerdict;
      parts.push(invalidClause);
      mandatoryClauses.push(
        language === "ko-KR" ? HALO_HONESTY_COPY.invalidVerdict : HALO_TTS_HONESTY_COPY.enInvalidVerdict,
      );
    }

    const locked = mandatoryClauses.length > 0;
    return {
      text: joinSpokenParts(parts),
      mandatoryClauses: Object.freeze(mandatoryClauses),
      locked,
      lockReason: locked ? HALO_TTS_HONESTY_COPY.mandatoryLockedReason : null,
      customized: false,
    };
  }

  if (segment.segmentId === "verdict_reveal") {
    if (verdict.kind === "none") {
      if (language === "ko-KR") {
        parts.push(`${HALO_HONESTY_COPY.noVerdict}. ${HALO_HONESTY_COPY.l1Phrase}.`);
        parts.push(`L3 ${HALO_HONESTY_COPY.l3Empty}.`);
        mandatoryClauses.push(HALO_HONESTY_COPY.noVerdict, HALO_HONESTY_COPY.l3Empty);
      } else {
        parts.push(HALO_TTS_HONESTY_COPY.enNoVerdict);
        parts.push(HALO_TTS_HONESTY_COPY.enL3Empty);
        mandatoryClauses.push(HALO_TTS_HONESTY_COPY.enNoVerdict, HALO_TTS_HONESTY_COPY.enL3Empty);
      }
    } else if (verdict.kind === "invalid") {
      if (language === "ko-KR") {
        parts.push(`${HALO_HONESTY_COPY.invalidVerdict}.`);
        parts.push(`L3 ${HALO_HONESTY_COPY.l3Empty}.`);
        mandatoryClauses.push(HALO_HONESTY_COPY.invalidVerdict, HALO_HONESTY_COPY.l3Empty);
      } else {
        parts.push(HALO_TTS_HONESTY_COPY.enInvalidVerdict);
        parts.push(HALO_TTS_HONESTY_COPY.enL3Empty);
        mandatoryClauses.push(HALO_TTS_HONESTY_COPY.enInvalidVerdict, HALO_TTS_HONESTY_COPY.enL3Empty);
      }
    } else if (verdict.code === "FEASIBLE_FOUND") {
      const pPct = formatPercent(verdict.pSuccess);
      const loPct = formatPercent(verdict.ciLow);
      const hiPct = formatPercent(verdict.ciHigh);
      if (language === "ko-KR") {
        const probPhrase = `성공 확률 ${pPct}%, 95% 신뢰구간 ${loPct}%에서 ${hiPct}%, 표본 수 ${verdict.sampleCount}회 시뮬레이션.`;
        parts.push(`${HALO_HONESTY_COPY.feasibleSummary}. ${probPhrase}`);
        mandatoryClauses.push(`${pPct}%`, `${verdict.sampleCount}`);
        if (verdict.sensitivityTop) {
          parts.push(`민감도 1위는 ${verdict.sensitivityTop}입니다.`);
        }
        if (options.narrateKeyAssumptions && track.selectedKeyAssumptions.length > 0) {
          const assumptionText = track.selectedKeyAssumptions
            .map((a) => formatAssumptionSpoken(a, "ko-KR"))
            .join(", ");
          parts.push(`핵심 가정: ${assumptionText}.`);
          mandatoryClauses.push(track.selectedKeyAssumptions[0]!.label);
        }
        parts.push(`L3 ${HALO_HONESTY_COPY.l3Empty}.`);
        mandatoryClauses.push(HALO_HONESTY_COPY.l3Empty);
      } else {
        const probPhrase = `Success probability ${pPct} percent, 95 percent confidence interval ${loPct} to ${hiPct} percent across ${verdict.sampleCount} simulated samples.`;
        parts.push(`${HALO_TTS_HONESTY_COPY.enFeasibleSummary} ${probPhrase}`);
        mandatoryClauses.push(`${pPct} percent`, `${verdict.sampleCount}`);
        if (verdict.sensitivityTop) {
          parts.push(`Top sensitivity factor: ${verdict.sensitivityTop}.`);
        }
        if (options.narrateKeyAssumptions && track.selectedKeyAssumptions.length > 0) {
          const assumptionText = track.selectedKeyAssumptions
            .map((a) => formatAssumptionSpoken(a, "en-US"))
            .join(", ");
          parts.push(`Key assumptions: ${assumptionText}.`);
          mandatoryClauses.push(track.selectedKeyAssumptions[0]!.label);
        }
        parts.push(HALO_TTS_HONESTY_COPY.enL3Empty);
        mandatoryClauses.push(HALO_TTS_HONESTY_COPY.enL3Empty);
      }
    } else if (verdict.code === "INFEASIBLE_NECESSARY_CONDITION") {
      if (language === "ko-KR") {
        parts.push(
          `${HALO_HONESTY_COPY.infeasibleSummary}. 어긴 필요조건: ${verdict.violatedCondition} (${verdict.marginText}).`,
        );
        parts.push(
          `${HALO_HONESTY_COPY.probabilityNotComputed}: ${verdict.probabilityReason}. ${HALO_HONESTY_COPY.sensitivityNotComputed}: ${verdict.sensitivityReason}.`,
        );
        mandatoryClauses.push(
          HALO_HONESTY_COPY.infeasibleSummary,
          HALO_HONESTY_COPY.probabilityNotComputed,
          HALO_HONESTY_COPY.l3Empty,
        );
        if (options.narrateKeyAssumptions && track.selectedKeyAssumptions.length > 0) {
          const assumptionText = track.selectedKeyAssumptions
            .map((a) => formatAssumptionSpoken(a, "ko-KR"))
            .join(", ");
          parts.push(`핵심 가정: ${assumptionText}.`);
        }
        parts.push(`L3 ${HALO_HONESTY_COPY.l3Empty}.`);
      } else {
        parts.push(
          `${HALO_TTS_HONESTY_COPY.enInfeasibleSummary} Violated condition: ${verdict.violatedCondition} (${verdict.marginText}).`,
        );
        parts.push(
          `${HALO_TTS_HONESTY_COPY.enProbabilityNotComputed}: ${verdict.probabilityReason}. ${HALO_TTS_HONESTY_COPY.enSensitivityNotComputed}: ${verdict.sensitivityReason}.`,
        );
        mandatoryClauses.push(
          HALO_TTS_HONESTY_COPY.enInfeasibleSummary,
          HALO_TTS_HONESTY_COPY.enProbabilityNotComputed,
          HALO_TTS_HONESTY_COPY.enL3Empty,
        );
        parts.push(HALO_TTS_HONESTY_COPY.enL3Empty);
      }
    } else if (verdict.code === "NOT_FOUND_IN_BUDGET") {
      if (language === "ko-KR") {
        parts.push(`${HALO_HONESTY_COPY.notFoundSummary}. 탐색 예산: ${verdict.budgetSummary}.`);
        parts.push(
          `${HALO_HONESTY_COPY.probabilityNotComputed}: ${verdict.probabilityReason}. ${HALO_HONESTY_COPY.sensitivityNotComputed}: ${verdict.sensitivityReason}.`,
        );
        mandatoryClauses.push(
          HALO_HONESTY_COPY.notFoundSummary,
          HALO_HONESTY_COPY.probabilityNotComputed,
          HALO_HONESTY_COPY.l3Empty,
        );
        if (options.narrateKeyAssumptions && track.selectedKeyAssumptions.length > 0) {
          const assumptionText = track.selectedKeyAssumptions
            .map((a) => formatAssumptionSpoken(a, "ko-KR"))
            .join(", ");
          parts.push(`핵심 가정: ${assumptionText}.`);
        }
        parts.push(`L3 ${HALO_HONESTY_COPY.l3Empty}.`);
      } else {
        parts.push(`${HALO_TTS_HONESTY_COPY.enNotFoundSummary} Search budget: ${verdict.budgetSummary}.`);
        parts.push(
          `${HALO_TTS_HONESTY_COPY.enProbabilityNotComputed}: ${verdict.probabilityReason}. ${HALO_TTS_HONESTY_COPY.enSensitivityNotComputed}: ${verdict.sensitivityReason}.`,
        );
        mandatoryClauses.push(
          HALO_TTS_HONESTY_COPY.enNotFoundSummary,
          HALO_TTS_HONESTY_COPY.enProbabilityNotComputed,
          HALO_TTS_HONESTY_COPY.enL3Empty,
        );
        parts.push(HALO_TTS_HONESTY_COPY.enL3Empty);
      }
    } else {
      // OUT_OF_MODEL
      if (language === "ko-KR") {
        parts.push(`${HALO_HONESTY_COPY.outOfModel}. 현상: ${verdict.phenomenon}.`);
        parts.push(
          `${HALO_HONESTY_COPY.probabilityNotComputed}: ${verdict.probabilityReason}. ${HALO_HONESTY_COPY.sensitivityNotComputed}: ${verdict.sensitivityReason}.`,
        );
        mandatoryClauses.push(
          HALO_HONESTY_COPY.outOfModel,
          HALO_HONESTY_COPY.probabilityNotComputed,
          HALO_HONESTY_COPY.l3Empty,
        );
        parts.push(`L3 ${HALO_HONESTY_COPY.l3Empty}.`);
      } else {
        parts.push(`${HALO_TTS_HONESTY_COPY.enOutOfModel} Phenomenon: ${verdict.phenomenon}.`);
        parts.push(
          `${HALO_TTS_HONESTY_COPY.enProbabilityNotComputed}: ${verdict.probabilityReason}. ${HALO_TTS_HONESTY_COPY.enSensitivityNotComputed}: ${verdict.sensitivityReason}.`,
        );
        mandatoryClauses.push(
          HALO_TTS_HONESTY_COPY.enOutOfModel,
          HALO_TTS_HONESTY_COPY.enProbabilityNotComputed,
          HALO_TTS_HONESTY_COPY.enL3Empty,
        );
        parts.push(HALO_TTS_HONESTY_COPY.enL3Empty);
      }
    }

    return {
      text: joinSpokenParts(parts),
      mandatoryClauses: Object.freeze(mandatoryClauses),
      locked: true,
      lockReason: HALO_TTS_HONESTY_COPY.mandatoryLockedReason,
      customized: false,
    };
  }

  // end_card
  if (verdict.kind === "none") {
    if (language === "ko-KR") {
      parts.push(`${HALO_HONESTY_COPY.noVerdict}.`);
      mandatoryClauses.push(HALO_HONESTY_COPY.noVerdict);
    } else {
      parts.push(HALO_TTS_HONESTY_COPY.enNoVerdict);
      mandatoryClauses.push(HALO_TTS_HONESTY_COPY.enNoVerdict);
    }
  } else if (verdict.kind === "invalid") {
    if (language === "ko-KR") {
      parts.push(`${HALO_HONESTY_COPY.invalidVerdict}.`);
      mandatoryClauses.push(HALO_HONESTY_COPY.invalidVerdict);
    } else {
      parts.push(HALO_TTS_HONESTY_COPY.enInvalidVerdict);
      mandatoryClauses.push(HALO_TTS_HONESTY_COPY.enInvalidVerdict);
    }
  }

  if (options.narrateAttemptSummary && track.endCardSummary) {
    const s = track.endCardSummary;
    if (language === "ko-KR") {
      parts.push(`${s.lineText}.`);
      if (s.locked) {
        mandatoryClauses.push(`${s.successCount} / 전체 ${s.totalRecorded}`);
      }
    } else {
      const enAttemptText =
        s.hasOmittedFailures
          ? `Recorded attempts: ${s.successCount} succeeded out of ${s.totalRecorded} total; only ${s.includedInVideo} shown in video.`
          : `Recorded attempts: ${s.successCount} succeeded out of ${s.totalRecorded} total; all ${s.includedInVideo} shown in video.`;
      parts.push(enAttemptText);
      if (s.locked) {
        mandatoryClauses.push(`${s.successCount} succeeded out of ${s.totalRecorded}`);
      }
    }
  }

  if (language === "ko-KR") {
    parts.push(`L3 ${HALO_HONESTY_COPY.l3Empty}. ${track.projectName}, ${track.planetLabel}.`);
    mandatoryClauses.push(HALO_HONESTY_COPY.l3Empty);
  } else {
    const planetEn = PLANET_LABELS_EN[track.planet];
    parts.push(`${HALO_TTS_HONESTY_COPY.enL3Empty} ${track.projectName}, ${planetEn}.`);
    mandatoryClauses.push(HALO_TTS_HONESTY_COPY.enL3Empty);
  }

  return {
    text: joinSpokenParts(parts),
    mandatoryClauses: Object.freeze(mandatoryClauses),
    locked: true,
    lockReason: HALO_TTS_HONESTY_COPY.mandatoryLockedReason,
    customized: false,
  };
}

function joinSpokenParts(parts: readonly string[]): string {
  return parts
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0)
    .join(" ");
}

/**
 * Audit a generated `HaloNarrationScript` for V1 honesty compliance, forbidden marketing phrases,
 * license compliance, segment timing overruns, and V4 trajectory integrity.
 */
export function auditHaloNarrationScript(
  script: Pick<
    HaloNarrationScript,
    "language" | "verdict" | "cues" | "license" | "trajectoryAudit"
  >,
): HaloNarrationAuditReport {
  const violations: string[] = [];
  const forbiddenMatches = new Set<string>();
  const overrunSegmentIds: HaloSegmentId[] = [];

  for (const cue of script.cues) {
    for (const phrase of HALO_CAPTION_FORBIDDEN_PHRASES) {
      if (cue.text.includes(phrase)) {
        forbiddenMatches.add(phrase);
      }
    }
    if (cue.overrunsSegment) {
      overrunSegmentIds.push(cue.segmentId);
    }
  }

  if (forbiddenMatches.size > 0) {
    violations.push(`금지 문구 발견: ${Array.from(forbiddenMatches).join(", ")}`);
  }

  // Check mandatory clauses are present in each cue's spoken text.
  let hasMandatoryHonestyClauses = true;
  for (const cue of script.cues) {
    for (const clause of cue.mandatoryClauses) {
      if (!cue.text.includes(clause)) {
        hasMandatoryHonestyClauses = false;
        violations.push(`${cue.segmentId} 구간에 필수 정직성 문구(${clause})가 누락되었습니다`);
      }
    }
  }

  // Verify fixed 4-segment order is preserved.
  const cueSegments = script.cues.map((c) => c.segmentId);
  if (
    cueSegments.length !== HALO_SEGMENT_IDS.length ||
    HALO_SEGMENT_IDS.some((id, idx) => cueSegments[idx] !== id)
  ) {
    violations.push("내레이션 구간은 고정 4구간(question → attempt → verdict_reveal → end_card)이어야 합니다");
  }

  // When verdict is absent (`none`), ensure no fabricated probability percentage appears in verdict_reveal.
  const verdictCue = script.cues.find((c) => c.segmentId === "verdict_reveal");
  if (script.verdict.kind === "none" && verdictCue) {
    const expectedNoVerdict =
      script.language === "ko-KR" ? HALO_HONESTY_COPY.noVerdict : HALO_TTS_HONESTY_COPY.enNoVerdict;
    if (!verdictCue.text.includes(expectedNoVerdict)) {
      hasMandatoryHonestyClauses = false;
      violations.push("판정 없음 상태에서 verdict_reveal 내레이션에 '판정 없음' 문구가 없습니다");
    }
    if (/\b\d+(?:\.\d+)?\s*(%|percent)\b/i.test(verdictCue.text)) {
      violations.push("판정 없음 상태에서 verdict_reveal 내레이션에 가짜 확률 수치가 포함되었습니다");
    }
  }

  // Check license compliance
  const normalizedSpdx = script.license.spdxId.trim().toUpperCase();
  const licenseDisallowed = DISALLOWED_TTS_LICENSES.some(
    (bad) => normalizedSpdx === bad.toUpperCase() || normalizedSpdx.startsWith(`${bad.toUpperCase()}-`),
  );
  const licenseVerified =
    script.license.verified &&
    !licenseDisallowed &&
    Boolean(script.license.modelId.trim()) &&
    Boolean(script.license.spdxId.trim()) &&
    Boolean(script.license.sourceUrl.trim());

  if (licenseDisallowed) {
    violations.push(`허용되지 않는 TTS 라이선스: ${script.license.spdxId}`);
  } else if (!licenseVerified) {
    violations.push(`TTS 모델 라이선스 미검증: ${script.license.modelId}`);
  }

  // V4 trajectory integrity
  const v4TrajectoryValid = script.trajectoryAudit.valid;
  if (!v4TrajectoryValid) {
    violations.push(HALO_TTS_HONESTY_COPY.v4MismatchTitle);
  }

  return Object.freeze({
    valid: violations.length === 0,
    verdictKind: script.verdict.kind,
    verdictCode: script.verdict.kind === "valid" ? script.verdict.code : null,
    forbiddenPhraseMatches: Object.freeze(Array.from(forbiddenMatches)),
    violations: Object.freeze(violations),
    hasMandatoryHonestyClauses,
    licenseVerified,
    licenseDisallowed,
    v4TrajectoryValid,
    overrunSegmentIds: Object.freeze(overrunSegmentIds),
  });
}

/** Resolve default browser `SpeechSynthesis` when running in a browser environment. */
function detectBrowserSpeechSynthesis(): SpeechSynthesisLike | null {
  const g = globalThis as {
    readonly speechSynthesis?: SpeechSynthesisLike;
    readonly window?: { readonly speechSynthesis?: SpeechSynthesisLike };
  };
  if (g.speechSynthesis && typeof g.speechSynthesis.speak === "function") {
    return g.speechSynthesis;
  }
  if (g.window?.speechSynthesis && typeof g.window.speechSynthesis.speak === "function") {
    return g.window.speechSynthesis;
  }
  return null;
}

/** Create a browser `SpeechSynthesisUtterance` or a deterministic plain object fallback. */
function defaultCreateUtterance(text: string): SpeechSynthesisUtteranceLike {
  const g = globalThis as {
    readonly SpeechSynthesisUtterance?: new (text: string) => SpeechSynthesisUtteranceLike;
  };
  if (typeof g.SpeechSynthesisUtterance === "function") {
    return new g.SpeechSynthesisUtterance(text);
  }
  return {
    text,
    lang: "ko-KR",
    rate: HALO_TTS_PARAM_BOUNDS.defaultRate,
    pitch: HALO_TTS_PARAM_BOUNDS.defaultPitch,
    volume: HALO_TTS_PARAM_BOUNDS.defaultVolume,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
    onpause: null,
    onresume: null,
  };
}

/**
 * Build a deterministic `HaloNarrationScript` from an H-02b `HaloCaptionTrack`.
 * Read-only over caption tracks and trajectories (V4).
 */
export function buildNarrationScriptFromCaptions(
  track: HaloCaptionTrack,
  options: HaloNarrationBuildOptions & {
    readonly licenseRecord?: HaloTtsLicenseRecord;
  } = {},
): HaloNarrationScript {
  const language = validateTtsLanguage(options.language ?? "ko-KR");
  const rate = validateBoundedParam(
    "rate",
    options.rate ?? HALO_TTS_PARAM_BOUNDS.defaultRate,
    HALO_TTS_PARAM_BOUNDS.minRate,
    HALO_TTS_PARAM_BOUNDS.maxRate,
  );
  const license = options.licenseRecord ?? WEB_SPEECH_API_LICENSE_RECORD;
  validateTtsLicenseRecord(license);

  // Re-verify caption track V4 integrity before building narration.
  if (!track.trajectoryAudit.valid) {
    throw new HaloTtsError(
      "TRAJECTORY_HASH_MISMATCH",
      `${HALO_TTS_HONESTY_COPY.v4MismatchTitle}: ${HALO_TTS_HONESTY_COPY.v4MismatchDetail}`,
      { mismatchedRunIds: track.trajectoryAudit.mismatchedRunIds },
    );
  }

  const narrateKeyAssumptions = options.narrateKeyAssumptions ?? true;
  const narrateAttemptSummary = options.narrateAttemptSummary ?? true;

  const cues: HaloNarrationCue[] = [];
  let totalEstimatedDurationS = 0;

  for (let i = 0; i < track.segments.length; i += 1) {
    const segment = track.segments[i]!;
    const content = buildSegmentNarrationContent(track, segment, language, {
      narrateKeyAssumptions,
      narrateAttemptSummary,
      questionNarrationOverride:
        segment.segmentId === "question" ? options.questionNarrationOverride : undefined,
    });
    const estimatedDurationS = estimateNarrationDurationS(content.text, language, rate);
    const overrunsSegment = estimatedDurationS > segment.durationS;
    const overrunS = overrunsSegment
      ? Math.round((estimatedDurationS - segment.durationS) * 100) / 100
      : 0;
    const suggestedFitRate = computeSuggestedFitRate(content.text, language, segment.durationS);
    totalEstimatedDurationS = Math.round((totalEstimatedDurationS + estimatedDurationS) * 100) / 100;

    cues.push(
      Object.freeze({
        cueId: `narration-${segment.segmentId}`,
        index: i,
        segmentId: segment.segmentId,
        segmentLabel: segment.segmentLabel,
        language,
        text: content.text,
        mandatoryClauses: content.mandatoryClauses,
        locked: content.locked,
        lockReason: content.lockReason,
        startS: segment.startS,
        endS: segment.endS,
        segmentDurationS: segment.durationS,
        estimatedDurationS,
        durationEstimateBadge: "estimate",
        overrunsSegment,
        overrunS,
        suggestedFitRate,
        overrunNotice: overrunsSegment
          ? `${HALO_TTS_HONESTY_COPY.overrunNotice} (예상 ${estimatedDurationS} s > 구간 ${segment.durationS} s)`
          : null,
        charCount: Array.from(content.text).length,
        customized: content.customized,
      }),
    );
  }

  const scriptCore = {
    schemaVersion: HALO_TTS_SCHEMA_VERSION,
    projectName: track.projectName,
    planet: track.planet,
    planetLabel: track.planetLabel,
    language,
    rate,
    totalSegmentDurationS: track.totalDurationS,
    totalEstimatedDurationS,
    verdict: track.verdict,
    evidenceLevel: track.evidenceLevel,
    cues: Object.freeze(cues),
    license,
    licenseBadgeLabel: `${HALO_TTS_HONESTY_COPY.licenseRecordedBadge} (${license.spdxId})`,
    sourceCaptionHash: track.contentHash,
    trajectoryAudit: track.trajectoryAudit,
  };

  const audit = auditHaloNarrationScript(scriptCore);
  const contentHash = hashJson({
    schemaVersion: scriptCore.schemaVersion,
    language: scriptCore.language,
    rate: scriptCore.rate,
    sourceCaptionHash: scriptCore.sourceCaptionHash,
    licenseModelId: scriptCore.license.modelId,
    licenseSpdxId: scriptCore.license.spdxId,
    cues: scriptCore.cues.map((c) => ({
      cueId: c.cueId,
      segmentId: c.segmentId,
      text: c.text,
      startS: c.startS,
      endS: c.endS,
      estimatedDurationS: c.estimatedDurationS,
    })),
  });

  return Object.freeze({
    ...scriptCore,
    audit,
    contentHash,
  });
}

/**
 * Optional Halo TTS Narrator (`HaloTTSNarrator`, H-02c / Issue #194).
 *
 * Wraps the browser Web Speech API (`SpeechSynthesis`) with deterministic script generation from
 * H-02b `HaloCaptionTrack` / H-02a `HaloEditor`, language & voice selection (`ko-KR` / `en-US`),
 * full playback controls (`play`, `playSegment`, `pause`, `resume`, `stop`, `seekToSegment`),
 * V1 honesty clause enforcement, V4 read-only trajectory integrity verification, and V5 TTS
 * license recording.
 */
export class HaloTTSNarrator {
  private readonly synthesis: SpeechSynthesisLike | null;
  private readonly createUtterance: UtteranceFactory;
  private readonly captionGenerator: HaloCaptionGenerator;
  private readonly licenseRecord: HaloTtsLicenseRecord;
  private readonly currentPlatform: PlatformTag | null;
  private readonly listeners = new Set<HaloTtsStateListener>();

  private config: HaloTtsConfig;
  private script: HaloNarrationScript | null = null;
  private lastCaptionTrack: HaloCaptionTrack | null = null;
  private questionNarrationOverride: string | undefined;

  private playbackState: HaloTtsPlaybackState;
  private activeCueIndex: number | null = null;
  private completedSegmentIds: HaloSegmentId[] = [];
  private lastError: string | null = null;
  private playSessionToken = 0;

  constructor(options: HaloTtsNarratorOptions = {}) {
    const license = options.licenseRecord ?? WEB_SPEECH_API_LICENSE_RECORD;
    validateTtsLicenseRecord(license);
    this.licenseRecord = license;

    this.synthesis =
      options.synthesis !== undefined ? options.synthesis : detectBrowserSpeechSynthesis();
    this.createUtterance = options.createUtterance ?? defaultCreateUtterance;
    this.captionGenerator = options.captionGenerator ?? new HaloCaptionGenerator();
    this.currentPlatform = options.currentPlatform ?? null;

    const language = validateTtsLanguage(options.language ?? "ko-KR");
    const rate = validateBoundedParam(
      "rate",
      options.rate ?? HALO_TTS_PARAM_BOUNDS.defaultRate,
      HALO_TTS_PARAM_BOUNDS.minRate,
      HALO_TTS_PARAM_BOUNDS.maxRate,
    );
    const pitch = validateBoundedParam(
      "pitch",
      options.pitch ?? HALO_TTS_PARAM_BOUNDS.defaultPitch,
      HALO_TTS_PARAM_BOUNDS.minPitch,
      HALO_TTS_PARAM_BOUNDS.maxPitch,
    );
    const volume = validateBoundedParam(
      "volume",
      options.volume ?? HALO_TTS_PARAM_BOUNDS.defaultVolume,
      HALO_TTS_PARAM_BOUNDS.minVolume,
      HALO_TTS_PARAM_BOUNDS.maxVolume,
    );

    this.config = Object.freeze({
      // SC-08 S10: off by default unless caller explicitly enables
      enabled: options.enabled ?? false,
      language,
      voiceURI: options.voiceURI ?? null,
      rate,
      pitch,
      volume,
      narrateKeyAssumptions: options.narrateKeyAssumptions ?? true,
      narrateAttemptSummary: options.narrateAttemptSummary ?? true,
      provenance: Object.freeze({
        rate: options.rate !== undefined ? "declared" : "default",
        pitch: options.pitch !== undefined ? "declared" : "default",
        volume: options.volume !== undefined ? "declared" : "default",
        language: options.language !== undefined ? "declared" : "default",
      }),
    });

    this.playbackState = this.synthesis ? "idle" : "unavailable";
  }

  /** Whether Web Speech API synthesis is available in the current environment. */
  isSupported(): boolean {
    return this.synthesis !== null;
  }

  /** Whether optional TTS narration is currently enabled (SC-08 S10: defaults to `false`). */
  isEnabled(): boolean {
    return this.config.enabled;
  }

  /** Return the V5 license record for the active TTS engine/model. */
  getLicenseRecord(): HaloTtsLicenseRecord {
    return this.licenseRecord;
  }

  /** Return the immutable configuration object. */
  getConfig(): HaloTtsConfig {
    return this.config;
  }

  /** Return the currently loaded `HaloNarrationScript`, or `null` if none is loaded. */
  getScript(): HaloNarrationScript | null {
    return this.script;
  }

  /** Return voices reported by the active `SpeechSynthesis` implementation. */
  getAvailableVoices(languageFilter?: HaloTtsLanguage): readonly SpeechSynthesisVoiceLike[] {
    if (!this.synthesis) return Object.freeze([]);
    const voices = this.synthesis.getVoices();
    if (!languageFilter) {
      return Object.freeze([...voices]);
    }
    const targetLower = languageFilter.toLowerCase();
    const primary = targetLower.split("-")[0] ?? targetLower;
    return Object.freeze(
      voices.filter((v) => {
        const l = v.lang.toLowerCase();
        return l === targetLower || l === primary || l.startsWith(`${primary}-`) || l.startsWith(`${primary}_`);
      }),
    );
  }

  /** Return the resolved voice for the current language and `voiceURI` preference. */
  getActiveVoice(): SpeechSynthesisVoiceLike | null {
    const voices = this.getAvailableVoices();
    return selectBestTtsVoice(voices, this.config.language, this.config.voiceURI);
  }

  /** Return an immutable snapshot of narrator state for UI rendering. */
  getSnapshot(): HaloTtsNarratorSnapshot {
    const availableVoices = this.getAvailableVoices();
    const activeVoice = selectBestTtsVoice(
      availableVoices,
      this.config.language,
      this.config.voiceURI,
    );
    const activeCue =
      this.script && this.activeCueIndex !== null ? this.script.cues[this.activeCueIndex] ?? null : null;

    let statusNotice: string;
    if (!this.config.enabled) {
      statusNotice = HALO_TTS_HONESTY_COPY.defaultDisabledNotice;
    } else if (!this.synthesis) {
      statusNotice = HALO_TTS_HONESTY_COPY.unsupportedNotice;
    } else if (this.playbackState === "error" && this.lastError) {
      statusNotice = this.lastError;
    } else if (this.playbackState === "playing" && activeCue) {
      statusNotice = `재생 중 · ${activeCue.segmentLabel}`;
    } else if (this.playbackState === "paused" && activeCue) {
      statusNotice = `일시정지 · ${activeCue.segmentLabel}`;
    } else if (this.playbackState === "completed") {
      statusNotice = "내레이션 재생 완료";
    } else {
      statusNotice = `내레이션 준비됨 (${HALO_TTS_LANGUAGE_LABELS[this.config.language]})`;
    }

    return Object.freeze({
      enabled: this.config.enabled,
      supported: this.synthesis !== null,
      playbackState: this.playbackState,
      config: this.config,
      activeVoice,
      availableVoices,
      activeSegmentId: activeCue?.segmentId ?? null,
      activeCueIndex: this.activeCueIndex,
      completedSegmentIds: Object.freeze([...this.completedSegmentIds]),
      script: this.script,
      license: this.licenseRecord,
      licenseBadgeLabel: `${HALO_TTS_HONESTY_COPY.licenseRecordedBadge} (${this.licenseRecord.spdxId})`,
      lastError: this.lastError,
      statusNotice,
    });
  }

  /** Subscribe to narrator state transitions. Returns an unsubscribe callback. */
  subscribe(listener: HaloTtsStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Enable or disable optional TTS narration. Disabling immediately stops active playback. */
  setEnabled(enabled: boolean): HaloTtsNarratorSnapshot {
    if (this.config.enabled === enabled) {
      return this.getSnapshot();
    }
    if (!enabled) {
      this.stopInternal(false);
    }
    this.config = Object.freeze({
      ...this.config,
      enabled,
    });
    if (enabled && this.synthesis && this.playbackState === "stopped") {
      this.playbackState = "idle";
    }
    this.lastError = null;
    return this.emit();
  }

  /** Convenience helper to opt into optional narration (`setEnabled(true)`). */
  enable(): HaloTtsNarratorSnapshot {
    return this.setEnabled(true);
  }

  /** Convenience helper to turn off optional narration (`setEnabled(false)`). */
  disable(): HaloTtsNarratorSnapshot {
    return this.setEnabled(false);
  }

  /** Change narration language (`ko-KR` or `en-US`) and rebuild loaded script if present. */
  setLanguage(language: HaloTtsLanguage): HaloTtsNarratorSnapshot {
    const validated = validateTtsLanguage(language);
    this.stopInternal(false);
    this.config = Object.freeze({
      ...this.config,
      language: validated,
      // Reset voiceURI if it does not match the new language
      voiceURI: this.isVoiceCompatibleWithLanguage(this.config.voiceURI, validated)
        ? this.config.voiceURI
        : null,
      provenance: Object.freeze({
        ...this.config.provenance,
        language: "declared",
      }),
    });
    this.rebuildLoadedScriptIfAny();
    return this.emit();
  }

  /** Select a preferred voice by URI (or `null` for automatic language selection). */
  setVoiceURI(voiceURI: string | null): HaloTtsNarratorSnapshot {
    this.config = Object.freeze({
      ...this.config,
      voiceURI: voiceURI?.trim() ? voiceURI.trim() : null,
    });
    return this.emit();
  }

  /** Update speaking rate (`[0.5, 2.0]`), recalculating segment duration estimates if a script is loaded. */
  setRate(rate: number): HaloTtsNarratorSnapshot {
    const validated = validateBoundedParam(
      "rate",
      rate,
      HALO_TTS_PARAM_BOUNDS.minRate,
      HALO_TTS_PARAM_BOUNDS.maxRate,
    );
    this.config = Object.freeze({
      ...this.config,
      rate: validated,
      provenance: Object.freeze({
        ...this.config.provenance,
        rate: "declared",
      }),
    });
    this.rebuildLoadedScriptIfAny();
    return this.emit();
  }

  /** Update speaking pitch (`[0.5, 2.0]`). */
  setPitch(pitch: number): HaloTtsNarratorSnapshot {
    const validated = validateBoundedParam(
      "pitch",
      pitch,
      HALO_TTS_PARAM_BOUNDS.minPitch,
      HALO_TTS_PARAM_BOUNDS.maxPitch,
    );
    this.config = Object.freeze({
      ...this.config,
      pitch: validated,
      provenance: Object.freeze({
        ...this.config.provenance,
        pitch: "declared",
      }),
    });
    return this.emit();
  }

  /** Update output volume (`[0.0, 1.0]`). */
  setVolume(volume: number): HaloTtsNarratorSnapshot {
    const validated = validateBoundedParam(
      "volume",
      volume,
      HALO_TTS_PARAM_BOUNDS.minVolume,
      HALO_TTS_PARAM_BOUNDS.maxVolume,
    );
    this.config = Object.freeze({
      ...this.config,
      volume: validated,
      provenance: Object.freeze({
        ...this.config.provenance,
        volume: "declared",
      }),
    });
    return this.emit();
  }

  /**
   * Build and load a narration script from an H-02b `HaloCaptionTrack`.
   * Re-audits caption track & V4 trajectory integrity without mutating input frames.
   */
  loadFromCaptions(
    track: HaloCaptionTrack,
    options: HaloNarrationBuildOptions = {},
  ): HaloNarrationScript {
    this.stopInternal(false);

    // Ensure caption track itself passes V4 integrity check before narrating.
    const captionAudit = auditHaloCaptionTrack(track);
    if (!captionAudit.v4TrajectoryValid) {
      throw new HaloTtsError(
        "TRAJECTORY_HASH_MISMATCH",
        `${HALO_TTS_HONESTY_COPY.v4MismatchTitle}: ${HALO_TTS_HONESTY_COPY.v4MismatchDetail}`,
        { mismatchedRunIds: track.trajectoryAudit.mismatchedRunIds },
      );
    }

    if (options.questionNarrationOverride !== undefined) {
      this.questionNarrationOverride = options.questionNarrationOverride;
    }

    const script = buildNarrationScriptFromCaptions(track, {
      language: options.language ?? this.config.language,
      rate: options.rate ?? this.config.rate,
      narrateKeyAssumptions: options.narrateKeyAssumptions ?? this.config.narrateKeyAssumptions,
      narrateAttemptSummary: options.narrateAttemptSummary ?? this.config.narrateAttemptSummary,
      questionNarrationOverride: this.questionNarrationOverride,
      licenseRecord: this.licenseRecord,
    });

    this.lastCaptionTrack = track;
    this.script = script;
    this.completedSegmentIds = [];
    this.activeCueIndex = null;
    this.lastError = null;
    this.playbackState = this.synthesis ? "idle" : "unavailable";
    this.emit();
    return script;
  }

  /**
   * Build and load a narration script directly from an H-02a `HaloEditor` instance.
   * Strictly read-only over editor state and recorded trajectories (V4).
   */
  loadFromEditor(
    editor: HaloEditor,
    options: HaloNarrationBuildOptions = {},
  ): HaloNarrationScript {
    const captionTrack = this.captionGenerator.generateFromEditor(editor, {
      currentPlatform: this.currentPlatform,
    });
    return this.loadFromCaptions(captionTrack, options);
  }

  /**
   * Build and load a narration script from raw `HaloCaptionGenerationInput` (convenience wrapper).
   * Audits trajectories before and after generation (V4).
   */
  loadFromInput(
    input: HaloCaptionGenerationInput,
    options: HaloNarrationBuildOptions = {},
  ): HaloNarrationScript {
    const attempts = input.attempts ?? [];
    const beforeHashes: Record<string, Sha256Digest> = { ...(input.baselineTrajectoryHashes ?? {}) };
    for (const attempt of attempts) {
      if (!beforeHashes[attempt.runId]) {
        beforeHashes[attempt.runId] = computeTrajectoryHash(attempt.frames);
      }
    }

    const captionTrack = this.captionGenerator.generate({
      ...input,
      baselineTrajectoryHashes: beforeHashes,
      currentPlatform: input.currentPlatform ?? this.currentPlatform,
    });

    // Independent V4 post-check on supplied attempts
    const postAudit = verifyAttemptsUnchanged(attempts, beforeHashes, input.currentPlatform ?? this.currentPlatform);
    if (!postAudit.valid) {
      throw new HaloTtsError(
        "TRAJECTORY_HASH_MISMATCH",
        `${HALO_TTS_HONESTY_COPY.v4MismatchTitle}: ${HALO_TTS_HONESTY_COPY.v4MismatchDetail}`,
        { mismatchedRunIds: postAudit.mismatchedRunIds },
      );
    }

    return this.loadFromCaptions(captionTrack, options);
  }

  /**
   * Edit the user-customizable `question` segment narration text.
   * Rejects forbidden V1 marketing phrases so users cannot smuggle overclaiming copy into voiceover.
   */
  setQuestionNarration(text: string): HaloNarrationScript {
    const trimmed = text.trim();
    for (const forbidden of HALO_CAPTION_FORBIDDEN_PHRASES) {
      if (trimmed.includes(forbidden)) {
        throw new HaloTtsError(
          "NARRATION_AUDIT_FAILED",
          `질문 내레이션에 금지 문구("${forbidden}")를 넣을 수 없습니다.`,
          { forbiddenPhrase: forbidden },
        );
      }
    }
    this.questionNarrationOverride = trimmed.length > 0 ? trimmed : undefined;
    if (!this.lastCaptionTrack) {
      throw new HaloTtsError("NO_SCRIPT_LOADED", "먼저 자막 또는 편집기에서 내레이션 대본을 불러오세요.");
    }
    return this.loadFromCaptions(this.lastCaptionTrack);
  }

  /**
   * V1 Honesty Guard: mandatory verdict/assumption/L3/no-verdict narration segments cannot be
   * silenced or stripped while narration is enabled. Throws `MandatoryNarrationError`.
   */
  assertCanSilenceSegment(segmentId: HaloSegmentId): void {
    if (!this.script) {
      throw new HaloTtsError("NO_SCRIPT_LOADED", "먼저 내레이션 대본을 불러오세요.");
    }
    const cue = this.script.cues.find((c) => c.segmentId === segmentId);
    if (!cue) {
      throw new HaloTtsError("INVALID_SEGMENT", `알 수 없는 Halo 구간입니다: ${segmentId}`);
    }
    if (cue.locked) {
      throw new MandatoryNarrationError(
        segmentId,
        cue.lockReason ?? HALO_TTS_HONESTY_COPY.mandatoryLockedReason,
      );
    }
  }

  /** Look up the narration cue corresponding to a composite video playhead timestamp [s]. */
  getCueAtTime(timeS: number): HaloNarrationCue | null {
    if (!this.script || this.script.cues.length === 0) return null;
    const safeT = Number.isFinite(timeS) && timeS >= 0 ? timeS : 0;
    for (let i = 0; i < this.script.cues.length; i += 1) {
      const cue = this.script.cues[i]!;
      const isLast = i === this.script.cues.length - 1;
      if (safeT < cue.endS || isLast) {
        return cue;
      }
    }
    return this.script.cues[0] ?? null;
  }

  /**
   * Start sequential playback of all 4 Halo narration segments (starting from `startSegmentId`
   * or `"question"`). Requires `enabled === true` and a loaded script.
   *
   * When `window.speechSynthesis` is absent, transitions gracefully to `"unavailable"` without
   * throwing unhandled runtime errors, returning the updated snapshot.
   */
  play(startSegmentId: HaloSegmentId = "question"): HaloTtsNarratorSnapshot {
    if (!this.config.enabled) {
      throw new HaloTtsError("TTS_DISABLED", HALO_TTS_HONESTY_COPY.disabledPlaybackNotice);
    }
    if (!this.script) {
      throw new HaloTtsError("NO_SCRIPT_LOADED", "재생할 내레이션 대본이 없습니다.");
    }
    if (!this.script.audit.valid) {
      throw new HaloTtsError(
        "NARRATION_AUDIT_FAILED",
        `정직성·라이선스 감사를 통과하지 못한 대본은 재생할 수 없습니다: ${this.script.audit.violations.join("; ")}`,
        { violations: this.script.audit.violations },
      );
    }
    const startIndex = this.script.cues.findIndex((c) => c.segmentId === startSegmentId);
    if (startIndex < 0) {
      throw new HaloTtsError("INVALID_SEGMENT", `알 수 없는 Halo 구간입니다: ${startSegmentId}`);
    }

    if (!this.synthesis) {
      this.playbackState = "unavailable";
      this.lastError = HALO_TTS_HONESTY_COPY.unsupportedNotice;
      this.activeCueIndex = null;
      return this.emit();
    }

    this.stopInternal(false);
    this.completedSegmentIds = [];
    this.lastError = null;
    this.playSessionToken += 1;
    const sessionToken = this.playSessionToken;

    this.speakCueAtIndex(startIndex, sessionToken, true);
    return this.getSnapshot();
  }

  /**
   * Speak only a single Halo segment (useful for per-segment preview in SC-08 S10).
   */
  playSegment(segmentId: HaloSegmentId): HaloTtsNarratorSnapshot {
    if (!this.config.enabled) {
      throw new HaloTtsError("TTS_DISABLED", HALO_TTS_HONESTY_COPY.disabledPlaybackNotice);
    }
    if (!this.script) {
      throw new HaloTtsError("NO_SCRIPT_LOADED", "재생할 내레이션 대본이 없습니다.");
    }
    const idx = this.script.cues.findIndex((c) => c.segmentId === segmentId);
    if (idx < 0) {
      throw new HaloTtsError("INVALID_SEGMENT", `알 수 없는 Halo 구간입니다: ${segmentId}`);
    }

    if (!this.synthesis) {
      this.playbackState = "unavailable";
      this.lastError = HALO_TTS_HONESTY_COPY.unsupportedNotice;
      this.activeCueIndex = null;
      return this.emit();
    }

    this.stopInternal(false);
    this.completedSegmentIds = [];
    this.lastError = null;
    this.playSessionToken += 1;
    const sessionToken = this.playSessionToken;

    this.speakCueAtIndex(idx, sessionToken, false);
    return this.getSnapshot();
  }

  /** Pause ongoing Web Speech API narration. No-op if not currently playing. */
  pause(): HaloTtsNarratorSnapshot {
    if (!this.synthesis || this.playbackState !== "playing") {
      return this.getSnapshot();
    }
    this.synthesis.pause();
    this.playbackState = "paused";
    return this.emit();
  }

  /** Resume paused Web Speech API narration. No-op if not currently paused. */
  resume(): HaloTtsNarratorSnapshot {
    if (!this.synthesis || this.playbackState !== "paused") {
      return this.getSnapshot();
    }
    this.synthesis.resume();
    this.playbackState = "playing";
    return this.emit();
  }

  /** Stop playback immediately and cancel queued utterances. */
  stop(): HaloTtsNarratorSnapshot {
    this.stopInternal(true);
    return this.getSnapshot();
  }

  /** Release listeners and cancel any active speech synthesis utterance. */
  dispose(): void {
    this.stopInternal(false);
    this.listeners.clear();
  }

  private speakCueAtIndex(index: number, sessionToken: number, advanceAutomatically: boolean): void {
    if (!this.synthesis || !this.script) return;
    const cue = this.script.cues[index];
    if (!cue) {
      this.playbackState = "completed";
      this.activeCueIndex = null;
      this.emit();
      return;
    }

    const utterance = this.createUtterance(cue.text);
    utterance.lang = cue.language;
    utterance.rate = this.config.rate;
    utterance.pitch = this.config.pitch;
    utterance.volume = this.config.volume;
    utterance.voice = this.getActiveVoice();

    this.activeCueIndex = index;
    this.playbackState = "playing";

    utterance.onstart = () => {
      if (this.playSessionToken !== sessionToken) return;
      this.activeCueIndex = index;
      this.playbackState = "playing";
      this.emit();
    };

    utterance.onpause = () => {
      if (this.playSessionToken !== sessionToken) return;
      this.playbackState = "paused";
      this.emit();
    };

    utterance.onresume = () => {
      if (this.playSessionToken !== sessionToken) return;
      this.playbackState = "playing";
      this.emit();
    };

    utterance.onend = () => {
      if (this.playSessionToken !== sessionToken) return;
      if (!this.completedSegmentIds.includes(cue.segmentId)) {
        this.completedSegmentIds.push(cue.segmentId);
      }
      if (advanceAutomatically && this.script && index + 1 < this.script.cues.length) {
        this.speakCueAtIndex(index + 1, sessionToken, true);
      } else {
        this.playbackState = "completed";
        this.activeCueIndex = null;
        this.emit();
      }
    };

    utterance.onerror = (event) => {
      if (this.playSessionToken !== sessionToken) return;
      const errCode = event?.error ?? "unknown";
      // Browsers emit `canceled`/`interrupted` when `cancel()` is called deliberately.
      if (errCode === "canceled" || errCode === "interrupted") {
        return;
      }
      this.playbackState = "error";
      this.lastError = `TTS 음성 합성 오류: ${errCode}`;
      this.activeCueIndex = null;
      this.emit();
    };

    this.emit();
    this.synthesis.speak(utterance);
  }

  private stopInternal(emitEvent: boolean): void {
    this.playSessionToken += 1;
    if (this.synthesis) {
      this.synthesis.cancel();
    }
    this.activeCueIndex = null;
    if (this.synthesis) {
      this.playbackState = this.playbackState === "idle" ? "idle" : "stopped";
    } else {
      this.playbackState = "unavailable";
    }
    if (emitEvent) {
      this.emit();
    }
  }

  private rebuildLoadedScriptIfAny(): void {
    if (!this.lastCaptionTrack) return;
    this.script = buildNarrationScriptFromCaptions(this.lastCaptionTrack, {
      language: this.config.language,
      rate: this.config.rate,
      narrateKeyAssumptions: this.config.narrateKeyAssumptions,
      narrateAttemptSummary: this.config.narrateAttemptSummary,
      questionNarrationOverride: this.questionNarrationOverride,
      licenseRecord: this.licenseRecord,
    });
  }

  private isVoiceCompatibleWithLanguage(voiceURI: string | null, language: HaloTtsLanguage): boolean {
    if (!voiceURI) return false;
    const voices = this.getAvailableVoices();
    const match = voices.find((v) => v.voiceURI === voiceURI);
    if (!match) return false;
    const primary = language.toLowerCase().split("-")[0] ?? language.toLowerCase();
    return match.lang.toLowerCase().startsWith(primary);
  }

  private emit(): HaloTtsNarratorSnapshot {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
    return snapshot;
  }
}

/** Internal read-only V4 post-audit helper over recorded attempts. */
function verifyAttemptsUnchanged(
  attempts: readonly HaloRecordedAttempt[],
  baselineHashes: Readonly<Record<string, Sha256Digest>>,
  currentPlatform: PlatformTag | null,
): HaloTrajectoryAudit {
  const reports: {
    readonly runId: string;
    readonly beforeHash: Sha256Digest;
    readonly afterHash: Sha256Digest;
    readonly report: TrajectoryIntegrityReport;
  }[] = [];
  const mismatchedRunIds: string[] = [];

  for (const attempt of attempts) {
    const before = baselineHashes[attempt.runId] ?? computeTrajectoryHash(attempt.frames);
    const report = auditTrajectoryIntegrity(before, attempt.frames, {
      expectedEvidence: attempt.expectedEvidence ?? null,
      currentPlatform,
    });
    reports.push(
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
  return Object.freeze({
    valid,
    checkedAtHash: hashJson(
      reports.map((r) => ({
        runId: r.runId,
        beforeHash: r.beforeHash,
        afterHash: r.afterHash,
      })),
    ),
    attempts: Object.freeze(reports),
    notice: valid ? HALO_TTS_HONESTY_COPY.v4TrajectoryReadonly : HALO_TTS_HONESTY_COPY.v4MismatchTitle,
    detail: valid ? null : HALO_TTS_HONESTY_COPY.v4MismatchDetail,
    mismatchedRunIds: Object.freeze(mismatchedRunIds),
  });
}

export {
  DEFAULT_SEGMENT_DURATIONS_S,
  HALO_CAPTION_FORBIDDEN_PHRASES,
  HALO_CAPTION_HONESTY_LABELS,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  PLANET_LABELS,
  type HaloCaptionTrack,
  type HaloKeyAssumption,
  type HaloRecordedAttempt,
  type HaloSegmentId,
  type HaloTrajectoryAudit,
  type HaloVerdictCode,
  type HaloVerdictContext,
};
