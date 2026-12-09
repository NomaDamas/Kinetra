/**
 * H-03c Privacy-Respecting Halo Conversion Funnel Instrumentation
 * (`apps/studio/src/halo/conversion-metrics.ts`, Issue #199).
 *
 * Tracks anonymous conversion funnel events across the shareable Halo play page and Studio fork flow:
 *   `play_view` -> `replay_play` -> `open_in_studio` -> `first_edit` -> `first_run`
 *
 * Authority & Privacy/Honesty Invariants:
 * - Issue #199 `[H-03c] 전환 계측` (G1, V4, V2, `docs/plan/studio-plan.md` 4.6절).
 * - Out of scope: hosted authoring environments and user accounts.
 * - **Zero PII by construction**:
 *   - Strictly allow-listed event schema containing only non-identifying categorical fields,
 *     public content-addressed bundle identifiers, UTC-bucketed timestamps (default: hour), and
 *     in-memory ephemeral visit tokens (`v-<hex>`).
 *   - Never records IP addresses, user agents, cookies, emails, phone numbers, account/device IDs,
 *     raw URLs/query strings, raw `document.referrer`, or browser fingerprints.
 *   - Built-in `auditConversionEventForPii` recursively validates events against forbidden keys,
 *     unknown fields, and PII value patterns.
 * - **Opt-out, Do-Not-Track (DNT), and Global Privacy Control (GPC)**:
 *   - Respects explicit user opt-out (with optional local preference storage), `navigator.doNotTrack`,
 *     `navigator.msDoNotTrack`, `window.doNotTrack`, and `navigator.globalPrivacyControl`.
 *   - When tracking is disallowed, recording is a complete no-op and writes nothing to any sink.
 *   - Opting out via `setOptOut(true)` clears locally buffered events by default.
 * - **Local / Offline Sinks**:
 *   - Ships with `InMemoryConversionMetricsSink`, `LocalStorageConversionMetricsSink`,
 *     `CompositeConversionMetricsSink`, and `NoopConversionMetricsSink` — zero network calls required.
 * - **Honest Statistical Reporting (V1 alignment)**:
 *   - Computes per-transition and cumulative funnel conversion rates using exact 95% Wilson score
 *     confidence intervals (`computeWilsonCi` from `../verdict/card.ts`) alongside explicit sample
 *     counts (`n`).
 *   - Never fabricates rates when `denominator === 0` (`rate: null`, `"표본 없음 (n=0)"`).
 *   - Discloses that opted-out / DNT / GPC visitors are excluded from observed counts.
 * - Zero hardcoded gravity or liquid density literals anywhere in this module.
 */

import { sha256Digest, type Sha256Digest } from "../skins/hash.ts";
import { PLANETS, type PlanetId } from "../state.ts";
import {
  WILSON_Z_95,
  computeWilsonCi,
  formatCiBracket,
  formatProbabilityPercent,
  type VerdictStatus,
} from "../verdict/card.ts";
import type {
  HaloPlayPageController,
  HaloPlayPageState,
  HaloPlayStudioForkPayload,
} from "./play-page.ts";

// ---------------------------------------------------------------------------
// 1. Canonical Constants, Funnel Vocabulary & Privacy Copy
// ---------------------------------------------------------------------------

export const CONVERSION_METRICS_FORMAT = "kinetra-conversion-metrics" as const;
export const CONVERSION_METRICS_SCHEMA_VERSION = 1 as const;

/** Ordered conversion funnel stages from Halo share link open to Studio first run. */
export const CONVERSION_FUNNEL_STAGES = [
  "play_view",
  "replay_play",
  "open_in_studio",
  "first_edit",
  "first_run",
] as const;

export type ConversionEventType = (typeof CONVERSION_FUNNEL_STAGES)[number];

/** Coarse categorical entry channel (never raw referrer URLs or query strings). */
export const CONVERSION_SOURCE_CHANNELS = [
  "direct",
  "share_link",
  "embed",
  "unknown",
] as const;

export type ConversionSourceChannel = (typeof CONVERSION_SOURCE_CHANNELS)[number];

/** How the visitor opened the shared project in Studio. */
export const CONVERSION_OPEN_METHODS = [
  "open_in_studio",
  "download_project",
] as const;

export type ConversionOpenMethod = (typeof CONVERSION_OPEN_METHODS)[number];

/** Coarse categorical playback trigger on the Halo play page. */
export const CONVERSION_PLAYBACK_TRIGGERS = [
  "play_button",
  "keyboard",
  "replay",
  "marker_jump",
] as const;

export type ConversionPlaybackTrigger = (typeof CONVERSION_PLAYBACK_TRIGGERS)[number];

/** Coarse categorical first-edit classification inside Studio. */
export const CONVERSION_EDIT_CATEGORIES = [
  "part",
  "material",
  "joint",
  "actuator",
  "control",
  "planet",
  "assumption",
  "other",
] as const;

export type ConversionEditCategory = (typeof CONVERSION_EDIT_CATEGORIES)[number];

/** Coarse categorical first-run classification inside Studio. */
export const CONVERSION_RUN_KINDS = ["preview", "judge"] as const;

export type ConversionRunKind = (typeof CONVERSION_RUN_KINDS)[number];

/** UTC timestamp bucketing granularity to prevent sub-second timing correlation. */
export const TIMESTAMP_BUCKET_GRANULARITIES = ["hour", "day", "minute"] as const;

export type TimestampBucketGranularity = (typeof TIMESTAMP_BUCKET_GRANULARITIES)[number];

/** Human-readable Korean stage labels. */
export const CONVERSION_STAGE_LABELS: Readonly<Record<ConversionEventType, string>> = Object.freeze({
  play_view: "플레이 링크 열기",
  replay_play: "리플레이 재생",
  open_in_studio: "스튜디오에서 열기",
  first_edit: "첫 편집",
  first_run: "첫 실행",
});

/** Canonical privacy & statistical honesty notices (Korean). */
export const CONVERSION_METRICS_COPY = Object.freeze({
  privacyDisclosureKo:
    "개인정보·IP·쿠키·브라우저 지문 없이 익명 전환 단계(열기·재생·스튜디오 열기·첫 편집·첫 실행)만 로컬에 기록합니다. Do-Not-Track, Global Privacy Control, 사용자 거부 설정을 따릅니다.",
  optedOutNoticeKo: "사용자가 전환 계측을 거부해 이벤트를 기록하지 않습니다.",
  doNotTrackNoticeKo: "브라우저 Do-Not-Track(DNT) 신호를 감지해 이벤트를 기록하지 않습니다.",
  gpcNoticeKo: "브라우저 Global Privacy Control(GPC) 신호를 감지해 이벤트를 기록하지 않습니다.",
  funnelHonestyNoticeKo:
    "전환율은 관찰된 익명 방문 표본의 Wilson 95% 신뢰구간이며, 표본 수가 적을수록 구간이 넓어집니다. 계측 거부·DNT·GPC 방문자는 표본에 포함되지 않습니다.",
  noSampleText: "표본 없음",
} as const);

/** Default storage keys (opt-out flag stores only `"1"`, never a user/device identifier). */
export const DEFAULT_CONVERSION_OPT_OUT_KEY = "kinetra:h03c:conversion-metrics:opt-out" as const;
export const DEFAULT_CONVERSION_EVENTS_STORAGE_KEY = "kinetra:h03c:conversion-events:v1" as const;

const DEFAULT_MAX_MEMORY_EVENTS = 5_000;
const DEFAULT_MAX_STORAGE_EVENTS = 2_000;
const MAX_BUNDLE_ID_LENGTH = 96;
const VISIT_ID_HEX_LENGTH = 16;
const CONFIDENCE_LEVEL_95 = 0.95;

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const SAFE_BUNDLE_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;

const VALID_PLANETS: Readonly<Record<string, true>> = Object.fromEntries(
  PLANETS.map((planet) => [planet, true] as const),
);
const VALID_STAGES: Readonly<Record<string, true>> = Object.fromEntries(
  CONVERSION_FUNNEL_STAGES.map((stage) => [stage, true] as const),
);
const VALID_CHANNELS: Readonly<Record<string, true>> = Object.fromEntries(
  CONVERSION_SOURCE_CHANNELS.map((channel) => [channel, true] as const),
);
const VALID_OPEN_METHODS: Readonly<Record<string, true>> = Object.fromEntries(
  CONVERSION_OPEN_METHODS.map((method) => [method, true] as const),
);
const VALID_PLAYBACK_TRIGGERS: Readonly<Record<string, true>> = Object.fromEntries(
  CONVERSION_PLAYBACK_TRIGGERS.map((trigger) => [trigger, true] as const),
);
const VALID_EDIT_CATEGORIES: Readonly<Record<string, true>> = Object.fromEntries(
  CONVERSION_EDIT_CATEGORIES.map((category) => [category, true] as const),
);
const VALID_RUN_KINDS: Readonly<Record<string, true>> = Object.fromEntries(
  CONVERSION_RUN_KINDS.map((kind) => [kind, true] as const),
);
const VALID_VERDICT_STATUSES: Readonly<Record<VerdictStatus, true>> = {
  FEASIBLE_FOUND: true,
  INFEASIBLE_NECESSARY_CONDITION: true,
  NOT_FOUND_IN_BUDGET: true,
  OUT_OF_MODEL: true,
};

/** Exact allow-list of top-level keys permitted in a `ConversionMetricEvent`. */
export const ALLOWED_CONVERSION_EVENT_KEYS: Readonly<Record<string, true>> = Object.freeze({
  schemaVersion: true,
  eventId: true,
  ephemeralVisitId: true,
  type: true,
  occurredAtBucket: true,
  bundleId: true,
  bundleContentHash: true,
  planet: true,
  verdictKind: true,
  verdictStatus: true,
  sourceChannel: true,
  openMethod: true,
  playbackTrigger: true,
  editCategory: true,
  runKind: true,
});

/** Normalized lowercase PII / tracking-identifier keys strictly forbidden in metrics payloads. */
export const FORBIDDEN_PII_KEYS: Readonly<Record<string, true>> = Object.freeze({
  email: true,
  mail: true,
  phone: true,
  phonenumber: true,
  tel: true,
  mobile: true,
  ip: true,
  ipaddress: true,
  clientip: true,
  remoteaddr: true,
  userid: true,
  accountid: true,
  account: true,
  username: true,
  name: true,
  fullname: true,
  firstname: true,
  lastname: true,
  address: true,
  street: true,
  city: true,
  postalcode: true,
  zip: true,
  geo: true,
  latitude: true,
  longitude: true,
  lat: true,
  lng: true,
  location: true,
  cookie: true,
  cookies: true,
  sessioncookie: true,
  deviceid: true,
  fingerprint: true,
  browserfingerprint: true,
  useragent: true,
  ua: true,
  referrer: true,
  referrerurl: true,
  fullurl: true,
  querystring: true,
  auth: true,
  token: true,
  authorization: true,
  password: true,
  secret: true,
  ssn: true,
  nationalid: true,
  persistentid: true,
  clientid: true,
});

// ---------------------------------------------------------------------------
// 2. Types: Events, Privacy, Sinks, Tracker & Funnel Reports
// ---------------------------------------------------------------------------

/** Minimal Web Storage subset (`localStorage` / `sessionStorage` / in-memory test double). */
export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Minimal browser `navigator` subset for DNT / GPC privacy detection. */
export interface PrivacyNavigatorLike {
  readonly doNotTrack?: string | number | null;
  readonly msDoNotTrack?: string | number | null;
  readonly globalPrivacyControl?: boolean | null;
}

/** Minimal browser `window` subset for legacy `window.doNotTrack` detection. */
export interface PrivacyWindowLike {
  readonly doNotTrack?: string | number | null;
}

/** Reason tracking is permitted or suppressed. */
export type ConversionConsentReason =
  | "allowed"
  | "opted_out"
  | "do_not_track"
  | "global_privacy_control";

/** Evaluated privacy consent state for a tracker. */
export interface ConversionPrivacyStatus {
  readonly allowed: boolean;
  readonly reason: ConversionConsentReason;
  readonly explicitOptOut: boolean;
  readonly doNotTrack: boolean;
  readonly globalPrivacyControl: boolean;
  readonly disclosureKo: string;
}

/** Strictly allow-listed, zero-PII conversion metric event. */
export interface ConversionMetricEvent {
  readonly schemaVersion: typeof CONVERSION_METRICS_SCHEMA_VERSION;
  readonly eventId: string;
  readonly ephemeralVisitId: string;
  readonly type: ConversionEventType;
  readonly occurredAtBucket: string;
  readonly bundleId: string | null;
  readonly bundleContentHash: Sha256Digest | null;
  readonly planet: PlanetId | null;
  readonly verdictKind: "valid" | "none" | null;
  readonly verdictStatus: VerdictStatus | null;
  readonly sourceChannel: ConversionSourceChannel;
  readonly openMethod: ConversionOpenMethod | null;
  readonly playbackTrigger: ConversionPlaybackTrigger | null;
  readonly editCategory: ConversionEditCategory | null;
  readonly runKind: ConversionRunKind | null;
}

/** Caller input when recording a conversion event (all fields optional and sanitized). */
export interface ConversionEventInput {
  readonly bundleId?: string | null;
  readonly bundleContentHash?: Sha256Digest | string | null;
  readonly planet?: PlanetId | string | null;
  readonly verdictKind?: "valid" | "none" | null;
  readonly verdictStatus?: VerdictStatus | string | null;
  readonly sourceChannel?: ConversionSourceChannel | string | null;
  readonly openMethod?: ConversionOpenMethod | null;
  readonly playbackTrigger?: ConversionPlaybackTrigger | null;
  readonly editCategory?: ConversionEditCategory | null;
  readonly runKind?: ConversionRunKind | null;
  readonly timestamp?: Date | number;
}

/** Result returned by `ConversionMetricsTracker.track(...)` and stage helpers. */
export interface ConversionRecordResult {
  readonly recorded: boolean;
  readonly reason:
    | "recorded"
    | "duplicate_in_visit"
    | "opted_out"
    | "do_not_track"
    | "global_privacy_control";
  readonly event: ConversionMetricEvent | null;
}

/** Pluggable local/offline event sink contract. */
export interface ConversionMetricsSink {
  readonly kind: string;
  write(event: ConversionMetricEvent): void;
  readAll(): readonly ConversionMetricEvent[];
  clear(): void;
  flush?(): Promise<void> | void;
}

/** Optional filter when reading events or computing a funnel slice. */
export interface ConversionEventFilter {
  readonly bundleId?: string | null;
  readonly planet?: PlanetId | null;
  readonly verdictKind?: "valid" | "none" | null;
  readonly sourceChannel?: ConversionSourceChannel | null;
}

/** Configuration for `ConversionMetricsTracker`. */
export interface ConversionMetricsTrackerOptions {
  /** Local/offline sink (defaults to `new InMemoryConversionMetricsSink()`). */
  readonly sink?: ConversionMetricsSink;
  /** Explicit initial opt-out state (default `false`). */
  readonly optOut?: boolean;
  /** Optional storage for persisting only the boolean opt-out preference. */
  readonly optOutStorage?: KeyValueStorageLike | null;
  /** Custom key for the opt-out preference in `optOutStorage`. */
  readonly optOutStorageKey?: string;
  /** Override `navigator` for DNT/GPC inspection (defaults to `globalThis.navigator` if present). */
  readonly navigator?: PrivacyNavigatorLike | null;
  /** Override `window` for legacy DNT inspection (defaults to `globalThis.window` if present). */
  readonly window?: PrivacyWindowLike | null;
  /** Respect Do-Not-Track signal (default `true`). */
  readonly respectDoNotTrack?: boolean;
  /** Respect Global Privacy Control signal (default `true`). */
  readonly respectGlobalPrivacyControl?: boolean;
  /** UTC bucketing granularity for timestamps (default `"hour"`). */
  readonly timestampBucket?: TimestampBucketGranularity;
  /** Deduplicate repeated funnel stages within the same visit & bundle (default `true`). */
  readonly deduplicatePerVisit?: boolean;
  /** Deterministic clock injection for testing. */
  readonly now?: () => Date | number;
  /** Deterministic ephemeral visit-ID generator for testing. */
  readonly visitIdFactory?: () => string;
}

/** Rate + Wilson 95% CI + explicit sample count for a funnel conversion metric. */
export interface FunnelRateMetric {
  readonly numerator: number;
  readonly denominator: number;
  readonly sampleCount: number;
  readonly rate: number | null;
  readonly ciLow: number | null;
  readonly ciHigh: number | null;
  readonly confidenceLevel: number;
  readonly ciMethod: "wilson_95";
  readonly rateText: string;
  readonly ciText: string;
  readonly summaryText: string;
}

/** Adjacent or end-to-end funnel transition summary. */
export interface FunnelStepMetrics extends FunnelRateMetric {
  readonly fromStage: ConversionEventType;
  readonly toStage: ConversionEventType;
  readonly fromLabelKo: string;
  readonly toLabelKo: string;
}

/** Per-stage count and cumulative conversion from `play_view`. */
export interface FunnelStageSummary {
  readonly stage: ConversionEventType;
  readonly labelKo: string;
  readonly uniqueVisits: number;
  readonly rawEvents: number;
  readonly qualifiedVisits: number;
  readonly cumulativeFromPlayView: FunnelRateMetric;
}

/** Options controlling funnel aggregation. */
export interface FunnelComputationOptions {
  readonly filter?: ConversionEventFilter;
  /**
   * When `true` (default), a visit counts toward stage `k` in cumulative & step conversion
   * only if it also recorded the prerequisite stage(s), guaranteeing `0 <= numerator <= denominator`.
   */
  readonly strictOrder?: boolean;
  /** Two-sided normal quantile (defaults to `WILSON_Z_95` for 95% CI). */
  readonly z?: number;
  /** Optional clock for `generatedAtBucket`. */
  readonly now?: () => Date | number;
  /** Bucket granularity for `generatedAtBucket` (defaults to `"hour"`). */
  readonly timestampBucket?: TimestampBucketGranularity;
}

/** Complete privacy-respecting conversion funnel report. */
export interface ConversionFunnelReport {
  readonly format: typeof CONVERSION_METRICS_FORMAT;
  readonly schemaVersion: typeof CONVERSION_METRICS_SCHEMA_VERSION;
  readonly generatedAtBucket: string;
  readonly filter: {
    readonly bundleId: string | null;
    readonly planet: PlanetId | null;
    readonly verdictKind: "valid" | "none" | null;
    readonly sourceChannel: ConversionSourceChannel | null;
  };
  readonly strictOrder: boolean;
  readonly totalEvents: number;
  readonly totalVisits: number;
  readonly outOfOrderVisitCount: number;
  readonly stages: readonly FunnelStageSummary[];
  readonly transitions: readonly FunnelStepMetrics[];
  readonly overallPlayToStudio: FunnelStepMetrics;
  readonly overallPlayToFirstRun: FunnelStepMetrics;
  readonly honestyNoticeKo: string;
}

/** Bridge returned by `attachConversionTrackerToPlayPage`. */
export interface PlayPageConversionBridge {
  /** Record `open_in_studio` from a `HaloPlayStudioForkPayload` (fork or download). */
  readonly recordForkPayload: (payload: HaloPlayStudioForkPayload) => ConversionRecordResult;
  /** Record `first_edit` after opening the shared project in Studio. */
  readonly recordFirstEdit: (
    category?: ConversionEditCategory,
    context?: { readonly planet?: PlanetId | null },
  ) => ConversionRecordResult;
  /** Record `first_run` after running a preview or verdict in Studio. */
  readonly recordFirstRun: (
    runKind?: ConversionRunKind,
    context?: { readonly planet?: PlanetId | null },
  ) => ConversionRecordResult;
  /** Unsubscribe from the `HaloPlayPageController`. */
  readonly dispose: () => void;
}

// ---------------------------------------------------------------------------
// 3. Pure Helpers: PII Audit, Sanitization, Bucketing & Privacy Signals
// ---------------------------------------------------------------------------

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/;
const IPV6_RE = /(?:^|[^0-9a-f:])(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}(?:$|[^0-9a-f:])/i;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const PHONE_RE = /(?:\+\d{1,3}[-\s]?\d{2,4}[-\s]?\d{3,4}[-\s]?\d{3,4}|\b01[016789][-\s]?\d{3,4}[-\s]?\d{4}\b)/;
const URL_CREDS_RE = /https?:\/\/[^/\s]+:[^/\s]+@/i;
const SENSITIVE_QUERY_RE = /[?&](?:email|token|auth|key|password|user|session|cookie)=/i;

function hasOwnFlag(table: Readonly<Record<string, true>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

/** Detect whether a string value contains common PII patterns (email, IP, phone, auth URL/query). */
export function detectPiiPatternInString(value: string): string | null {
  if (!value) return null;
  if (ISO_UTC_RE.test(value) || SHA256_RE.test(value)) {
    return null;
  }
  if (URL_CREDS_RE.test(value)) return "URL with embedded credentials";
  if (EMAIL_RE.test(value)) return "email address";
  if (IPV4_RE.test(value)) return "IPv4 address";
  if (IPV6_RE.test(value)) return "IPv6 address";
  if (PHONE_RE.test(value)) return "phone number";
  if (SENSITIVE_QUERY_RE.test(value)) return "sensitive query string parameter";
  return null;
}

/**
 * Recursively audit an event or arbitrary JSON-like payload for PII keys, disallowed top-level
 * fields, or PII value patterns. Returns an empty frozen array when clean.
 */
export function auditConversionEventForPii(
  payload: unknown,
  options: { readonly enforceEventAllowList?: boolean } = {},
): readonly string[] {
  const enforceAllowList = options.enforceEventAllowList ?? true;
  const violations: string[] = [];

  const walk = (node: unknown, path: string, isRoot: boolean): void => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      const hit = detectPiiPatternInString(node);
      if (hit) {
        violations.push(`${path}: value matches PII pattern (${hit})`);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${path}[${i}]`, false);
      }
      return;
    }
    if (typeof node !== "object") return;

    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      const childPath = path ? `${path}.${key}` : key;
      if (hasOwnFlag(FORBIDDEN_PII_KEYS, normalized)) {
        violations.push(`${childPath}: forbidden PII/tracking key "${key}"`);
      } else if (isRoot && enforceAllowList && !hasOwnFlag(ALLOWED_CONVERSION_EVENT_KEYS, key)) {
        violations.push(`${childPath}: unknown key "${key}" outside event allow-list`);
      }
      walk(val, childPath, false);
    }
  };

  walk(payload, "$", true);
  return Object.freeze(violations);
}

/** Bucket a UTC timestamp to `"hour"` (default), `"day"`, or `"minute"` to avoid timing correlation. */
export function bucketTimestampUtc(
  input: Date | number,
  granularity: TimestampBucketGranularity = "hour",
): string {
  const ms = input instanceof Date ? input.getTime() : input;
  if (!Number.isFinite(ms)) {
    throw new RangeError(`bucketTimestampUtc requires a finite timestamp (got ${String(input)})`);
  }
  const unitMs =
    granularity === "day"
      ? MS_PER_DAY
      : granularity === "minute"
        ? MS_PER_MINUTE
        : MS_PER_HOUR;
  const floored = Math.floor(ms / unitMs) * unitMs;
  return new Date(floored).toISOString();
}

/** Validate and sanitize a public share bundle ID, returning `null` if invalid or PII-like. */
export function sanitizeBundleId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BUNDLE_ID_LENGTH) return null;
  if (!SAFE_BUNDLE_ID_RE.test(trimmed)) return null;
  if (detectPiiPatternInString(trimmed) !== null) return null;
  return trimmed;
}

/** Validate a content-addressed `sha256:<64hex>` bundle hash, returning `null` otherwise. */
export function sanitizeBundleContentHash(raw: string | null | undefined): Sha256Digest | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return SHA256_RE.test(trimmed) ? (trimmed as Sha256Digest) : null;
}

/** Coerce any source channel hint into the closed categorical enum (never stores raw URLs). */
export function normalizeSourceChannel(
  raw: string | null | undefined,
): ConversionSourceChannel {
  if (typeof raw !== "string") return "unknown";
  const normalized = raw.trim().toLowerCase();
  if (hasOwnFlag(VALID_CHANNELS, normalized)) {
    return normalized as ConversionSourceChannel;
  }
  return "unknown";
}

function sanitizePlanet(raw: string | null | undefined): PlanetId | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return hasOwnFlag(VALID_PLANETS, normalized) ? (normalized as PlanetId) : null;
}

function sanitizeVerdictStatus(raw: string | null | undefined): VerdictStatus | null {
  if (typeof raw !== "string") return null;
  return hasOwnFlag(VALID_VERDICT_STATUSES, raw) ? (raw as VerdictStatus) : null;
}

function isDoNotTrackEnabledValue(val: string | number | null | undefined): boolean {
  if (val === 1) return true;
  if (typeof val !== "string") return false;
  const normalized = val.trim().toLowerCase();
  return normalized === "1" || normalized === "yes";
}

function readGlobalPrivacyNavigator(): PrivacyNavigatorLike | null {
  if (typeof globalThis !== "object" || globalThis === null || !("navigator" in globalThis)) {
    return null;
  }
  const candidate: unknown = globalThis.navigator;
  if (typeof candidate !== "object" || candidate === null) return null;
  const dnt = "doNotTrack" in candidate ? candidate.doNotTrack : null;
  const msDnt = "msDoNotTrack" in candidate ? candidate.msDoNotTrack : null;
  const gpc = "globalPrivacyControl" in candidate ? candidate.globalPrivacyControl : null;
  return {
    doNotTrack: typeof dnt === "string" || typeof dnt === "number" ? dnt : null,
    msDoNotTrack: typeof msDnt === "string" || typeof msDnt === "number" ? msDnt : null,
    globalPrivacyControl: typeof gpc === "boolean" ? gpc : null,
  };
}

function readGlobalPrivacyWindow(): PrivacyWindowLike | null {
  if (typeof globalThis !== "object" || globalThis === null || !("window" in globalThis)) {
    return null;
  }
  const candidate: unknown = globalThis.window;
  if (typeof candidate !== "object" || candidate === null) return null;
  const dnt = "doNotTrack" in candidate ? candidate.doNotTrack : null;
  return {
    doNotTrack: typeof dnt === "string" || typeof dnt === "number" ? dnt : null,
  };
}

/**
 * Evaluate effective privacy consent from explicit opt-out, Do-Not-Track (DNT), and
 * Global Privacy Control (GPC) signals.
 */
export function evaluatePrivacyConsent(options: {
  readonly explicitOptOut?: boolean;
  readonly navigator?: PrivacyNavigatorLike | null;
  readonly window?: PrivacyWindowLike | null;
  readonly respectDoNotTrack?: boolean;
  readonly respectGlobalPrivacyControl?: boolean;
} = {}): ConversionPrivacyStatus {
  const explicitOptOut = Boolean(options.explicitOptOut);
  const respectDnt = options.respectDoNotTrack ?? true;
  const respectGpc = options.respectGlobalPrivacyControl ?? true;
  const nav = options.navigator === undefined ? readGlobalPrivacyNavigator() : options.navigator;
  const win = options.window === undefined ? readGlobalPrivacyWindow() : options.window;

  const doNotTrack =
    isDoNotTrackEnabledValue(nav?.doNotTrack) ||
    isDoNotTrackEnabledValue(nav?.msDoNotTrack) ||
    isDoNotTrackEnabledValue(win?.doNotTrack);
  const globalPrivacyControl = nav?.globalPrivacyControl === true;

  if (explicitOptOut) {
    return Object.freeze({
      allowed: false,
      reason: "opted_out",
      explicitOptOut,
      doNotTrack,
      globalPrivacyControl,
      disclosureKo: CONVERSION_METRICS_COPY.optedOutNoticeKo,
    });
  }
  if (respectGpc && globalPrivacyControl) {
    return Object.freeze({
      allowed: false,
      reason: "global_privacy_control",
      explicitOptOut,
      doNotTrack,
      globalPrivacyControl,
      disclosureKo: CONVERSION_METRICS_COPY.gpcNoticeKo,
    });
  }
  if (respectDnt && doNotTrack) {
    return Object.freeze({
      allowed: false,
      reason: "do_not_track",
      explicitOptOut,
      doNotTrack,
      globalPrivacyControl,
      disclosureKo: CONVERSION_METRICS_COPY.doNotTrackNoticeKo,
    });
  }

  return Object.freeze({
    allowed: true,
    reason: "allowed",
    explicitOptOut,
    doNotTrack,
    globalPrivacyControl,
    disclosureKo: CONVERSION_METRICS_COPY.privacyDisclosureKo,
  });
}

// ---------------------------------------------------------------------------
// 4. Local / Offline Sinks
// ---------------------------------------------------------------------------

function isValidStoredEvent(candidate: unknown): candidate is ConversionMetricEvent {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return false;
  }
  const rec = candidate as Record<string, unknown>;
  if (rec.schemaVersion !== CONVERSION_METRICS_SCHEMA_VERSION) return false;
  if (typeof rec.eventId !== "string" || !rec.eventId) return false;
  if (typeof rec.ephemeralVisitId !== "string" || !rec.ephemeralVisitId) return false;
  if (typeof rec.type !== "string" || !hasOwnFlag(VALID_STAGES, rec.type)) return false;
  if (typeof rec.occurredAtBucket !== "string" || !ISO_UTC_RE.test(rec.occurredAtBucket)) return false;
  if (typeof rec.sourceChannel !== "string" || !hasOwnFlag(VALID_CHANNELS, rec.sourceChannel)) return false;
  if (rec.bundleId !== null && sanitizeBundleId(String(rec.bundleId)) === null) return false;
  if (
    rec.bundleContentHash !== null &&
    sanitizeBundleContentHash(String(rec.bundleContentHash)) === null
  ) {
    return false;
  }
  if (rec.planet !== null && !hasOwnFlag(VALID_PLANETS, String(rec.planet))) return false;
  if (rec.verdictKind !== null && rec.verdictKind !== "valid" && rec.verdictKind !== "none") {
    return false;
  }
  if (rec.verdictStatus !== null && !hasOwnFlag(VALID_VERDICT_STATUSES, String(rec.verdictStatus))) {
    return false;
  }
  if (rec.openMethod !== null && !hasOwnFlag(VALID_OPEN_METHODS, String(rec.openMethod))) return false;
  if (
    rec.playbackTrigger !== null &&
    !hasOwnFlag(VALID_PLAYBACK_TRIGGERS, String(rec.playbackTrigger))
  ) {
    return false;
  }
  if (rec.editCategory !== null && !hasOwnFlag(VALID_EDIT_CATEGORIES, String(rec.editCategory))) {
    return false;
  }
  if (rec.runKind !== null && !hasOwnFlag(VALID_RUN_KINDS, String(rec.runKind))) return false;

  return auditConversionEventForPii(rec, { enforceEventAllowList: true }).length === 0;
}

/** Bounded in-memory sink with offline NDJSON export/import support. */
export class InMemoryConversionMetricsSink implements ConversionMetricsSink {
  readonly kind = "memory" as const;
  private readonly maxEvents: number;
  private events: ConversionMetricEvent[] = [];

  constructor(options: { readonly maxEvents?: number } = {}) {
    const cap = options.maxEvents ?? DEFAULT_MAX_MEMORY_EVENTS;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new RangeError(`maxEvents must be a positive integer (got ${cap})`);
    }
    this.maxEvents = cap;
  }

  write(event: ConversionMetricEvent): void {
    const frozen = Object.freeze({ ...event });
    const violations = auditConversionEventForPii(frozen, { enforceEventAllowList: true });
    if (violations.length > 0) {
      throw new Error(`Refusing to store conversion event with PII/schema violations: ${violations.join("; ")}`);
    }
    this.events.push(frozen);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
  }

  readAll(): readonly ConversionMetricEvent[] {
    return Object.freeze([...this.events]);
  }

  clear(): void {
    this.events = [];
  }

  /** Serialize stored events as newline-delimited JSON for offline analysis. */
  exportNdjson(): string {
    return this.events.map((ev) => JSON.stringify(ev)).join("\n");
  }

  /** Load validated, PII-clean events from NDJSON lines. Returns count of accepted events. */
  importNdjson(ndjson: string): number {
    let accepted = 0;
    for (const rawLine of ndjson.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (isValidStoredEvent(parsed)) {
        this.write(parsed);
        accepted += 1;
      }
    }
    return accepted;
  }
}

/**
 * Local offline sink backed by Web Storage (`localStorage` or any `KeyValueStorageLike`).
 * Stores only validated, PII-free event records; tolerates unavailable or corrupt storage cleanly.
 */
export class LocalStorageConversionMetricsSink implements ConversionMetricsSink {
  readonly kind = "local_storage" as const;
  private readonly storage: KeyValueStorageLike;
  private readonly storageKey: string;
  private readonly maxEvents: number;

  constructor(
    storage: KeyValueStorageLike,
    options: { readonly storageKey?: string; readonly maxEvents?: number } = {},
  ) {
    this.storage = storage;
    this.storageKey = options.storageKey ?? DEFAULT_CONVERSION_EVENTS_STORAGE_KEY;
    const cap = options.maxEvents ?? DEFAULT_MAX_STORAGE_EVENTS;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new RangeError(`maxEvents must be a positive integer (got ${cap})`);
    }
    this.maxEvents = cap;
  }

  write(event: ConversionMetricEvent): void {
    const frozen = Object.freeze({ ...event });
    const violations = auditConversionEventForPii(frozen, { enforceEventAllowList: true });
    if (violations.length > 0) {
      throw new Error(`Refusing to persist conversion event with PII/schema violations: ${violations.join("; ")}`);
    }
    const current = [...this.readAll(), frozen];
    const bounded =
      current.length > this.maxEvents ? current.slice(current.length - this.maxEvents) : current;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(bounded));
    } catch {
      // Storage quota exceeded or blocked by browser privacy mode: degrade safely without crashing UX
    }
  }

  readAll(): readonly ConversionMetricEvent[] {
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return Object.freeze([]);
    }
    if (!raw) return Object.freeze([]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return Object.freeze([]);
    }
    if (!Array.isArray(parsed)) return Object.freeze([]);
    const valid: ConversionMetricEvent[] = [];
    for (const item of parsed) {
      if (isValidStoredEvent(item)) {
        valid.push(Object.freeze({ ...item }));
      }
    }
    return Object.freeze(valid);
  }

  clear(): void {
    try {
      this.storage.removeItem(this.storageKey);
    } catch {
      // Ignore storage access errors in restricted environments
    }
  }
}

/** Fan-out sink writing to multiple local/offline sinks; reads from the first sink. */
export class CompositeConversionMetricsSink implements ConversionMetricsSink {
  readonly kind = "composite" as const;
  private readonly sinks: readonly ConversionMetricsSink[];

  constructor(sinks: readonly ConversionMetricsSink[]) {
    if (sinks.length === 0) {
      throw new RangeError("CompositeConversionMetricsSink requires at least one sink");
    }
    this.sinks = Object.freeze([...sinks]);
  }

  write(event: ConversionMetricEvent): void {
    for (const sink of this.sinks) {
      sink.write(event);
    }
  }

  readAll(): readonly ConversionMetricEvent[] {
    return this.sinks[0]!.readAll();
  }

  clear(): void {
    for (const sink of this.sinks) {
      sink.clear();
    }
  }

  async flush(): Promise<void> {
    for (const sink of this.sinks) {
      if (sink.flush) {
        await sink.flush();
      }
    }
  }
}

/** Explicit discard sink that never stores events. */
export class NoopConversionMetricsSink implements ConversionMetricsSink {
  readonly kind = "noop" as const;
  write(_event: ConversionMetricEvent): void {
    // intentionally discard
  }
  readAll(): readonly ConversionMetricEvent[] {
    return Object.freeze([]);
  }
  clear(): void {
    // nothing to clear
  }
}

// ---------------------------------------------------------------------------
// 5. Funnel Rate Calculation (Wilson 95% CI & Sample Count)
// ---------------------------------------------------------------------------

/** Compute a `FunnelRateMetric` using Wilson score CI; returns `null` rate when `denominator === 0`. */
export function computeFunnelRateMetric(
  numerator: number,
  denominator: number,
  z: number = WILSON_Z_95,
): FunnelRateMetric {
  if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || denominator < 0 || numerator < 0) {
    throw new RangeError(
      `computeFunnelRateMetric requires non-negative integers (got numerator=${numerator}, denominator=${denominator})`,
    );
  }
  if (numerator > denominator) {
    throw new RangeError(
      `computeFunnelRateMetric requires numerator <= denominator (got numerator=${numerator}, denominator=${denominator})`,
    );
  }
  if (denominator === 0) {
    return Object.freeze({
      numerator: 0,
      denominator: 0,
      sampleCount: 0,
      rate: null,
      ciLow: null,
      ciHigh: null,
      confidenceLevel: CONFIDENCE_LEVEL_95,
      ciMethod: "wilson_95",
      rateText: CONVERSION_METRICS_COPY.noSampleText,
      ciText: CONVERSION_METRICS_COPY.noSampleText,
      summaryText: `${CONVERSION_METRICS_COPY.noSampleText} (n=0)`,
    });
  }

  const ci = computeWilsonCi(numerator, denominator, z);
  const rateText = formatProbabilityPercent(ci.p);
  const ciText = formatCiBracket(ci.low, ci.high);
  return Object.freeze({
    numerator,
    denominator,
    sampleCount: denominator,
    rate: ci.p,
    ciLow: ci.low,
    ciHigh: ci.high,
    confidenceLevel: CONFIDENCE_LEVEL_95,
    ciMethod: "wilson_95",
    rateText,
    ciText,
    summaryText: `${rateText} ${ciText} (n=${denominator})`,
  });
}

function matchesFilter(event: ConversionMetricEvent, filter?: ConversionEventFilter): boolean {
  if (!filter) return true;
  if (filter.bundleId !== undefined && filter.bundleId !== null && event.bundleId !== filter.bundleId) {
    return false;
  }
  if (filter.planet !== undefined && filter.planet !== null && event.planet !== filter.planet) {
    return false;
  }
  if (
    filter.verdictKind !== undefined &&
    filter.verdictKind !== null &&
    event.verdictKind !== filter.verdictKind
  ) {
    return false;
  }
  if (
    filter.sourceChannel !== undefined &&
    filter.sourceChannel !== null &&
    event.sourceChannel !== filter.sourceChannel
  ) {
    return false;
  }
  return true;
}

function buildStepMetrics(
  fromStage: ConversionEventType,
  toStage: ConversionEventType,
  numerator: number,
  denominator: number,
  z: number,
): FunnelStepMetrics {
  const metric = computeFunnelRateMetric(numerator, denominator, z);
  return Object.freeze({
    ...metric,
    fromStage,
    toStage,
    fromLabelKo: CONVERSION_STAGE_LABELS[fromStage],
    toLabelKo: CONVERSION_STAGE_LABELS[toStage],
  });
}

/**
 * Aggregate conversion events into a structured funnel report with Wilson 95% confidence intervals
 * and explicit sample counts for every stage and transition.
 */
export function computeConversionFunnel(
  events: readonly ConversionMetricEvent[],
  options: FunnelComputationOptions = {},
): ConversionFunnelReport {
  const filter = options.filter;
  const strictOrder = options.strictOrder ?? true;
  const z = options.z ?? WILSON_Z_95;
  const nowFn = options.now ?? (() => Date.now());
  const bucketGranularity = options.timestampBucket ?? "hour";

  const filtered = events.filter((ev) => matchesFilter(ev, filter));

  const rawCounts: Record<ConversionEventType, number> = {
    play_view: 0,
    replay_play: 0,
    open_in_studio: 0,
    first_edit: 0,
    first_run: 0,
  };

  // Track which stages each ephemeral visit reached (preserving first-seen order in the log).
  const visitStages = new Map<string, Set<ConversionEventType>>();
  const visitFirstIndex = new Map<string, Map<ConversionEventType, number>>();

  for (let i = 0; i < filtered.length; i += 1) {
    const ev = filtered[i]!;
    rawCounts[ev.type] += 1;
    let stageSet = visitStages.get(ev.ephemeralVisitId);
    if (!stageSet) {
      stageSet = new Set<ConversionEventType>();
      visitStages.set(ev.ephemeralVisitId, stageSet);
    }
    stageSet.add(ev.type);

    let idxMap = visitFirstIndex.get(ev.ephemeralVisitId);
    if (!idxMap) {
      idxMap = new Map<ConversionEventType, number>();
      visitFirstIndex.set(ev.ephemeralVisitId, idxMap);
    }
    if (!idxMap.has(ev.type)) {
      idxMap.set(ev.type, i);
    }
  }

  // Detect out-of-order visits (e.g., reached a downstream stage without an earlier prerequisite
  // or recorded a downstream stage earlier in the log than its prerequisite).
  let outOfOrderVisitCount = 0;
  for (const [visitId, stageSet] of visitStages.entries()) {
    const idxMap = visitFirstIndex.get(visitId)!;
    let highestPresent = -1;
    let visitOutOfOrder = false;
    for (let s = 0; s < CONVERSION_FUNNEL_STAGES.length; s += 1) {
      const stage = CONVERSION_FUNNEL_STAGES[s]!;
      if (stageSet.has(stage)) {
        highestPresent = s;
      }
    }
    for (let s = 0; s < highestPresent; s += 1) {
      const prevStage = CONVERSION_FUNNEL_STAGES[s]!;
      const nextStage = CONVERSION_FUNNEL_STAGES[s + 1]!;
      if (!stageSet.has(prevStage)) {
        visitOutOfOrder = true;
        break;
      }
      if (stageSet.has(nextStage) && idxMap.get(nextStage)! < idxMap.get(prevStage)!) {
        visitOutOfOrder = true;
        break;
      }
    }
    if (visitOutOfOrder) {
      outOfOrderVisitCount += 1;
    }
  }

  const uniqueVisitsByStage: Record<ConversionEventType, Set<string>> = {
    play_view: new Set(),
    replay_play: new Set(),
    open_in_studio: new Set(),
    first_edit: new Set(),
    first_run: new Set(),
  };

  // Qualified sets enforce contiguous prefix (play_view -> ... -> stage) when strictOrder is true.
  const qualifiedVisitsByStage: Record<ConversionEventType, Set<string>> = {
    play_view: new Set(),
    replay_play: new Set(),
    open_in_studio: new Set(),
    first_edit: new Set(),
    first_run: new Set(),
  };

  for (const [visitId, stageSet] of visitStages.entries()) {
    const idxMap = visitFirstIndex.get(visitId)!;
    for (const stage of CONVERSION_FUNNEL_STAGES) {
      if (stageSet.has(stage)) {
        uniqueVisitsByStage[stage].add(visitId);
      }
    }

    let prefixValid = true;
    let prevIndex = -1;
    for (const stage of CONVERSION_FUNNEL_STAGES) {
      const hasStage = stageSet.has(stage);
      if (strictOrder) {
        const curIndex = idxMap.get(stage);
        if (!prefixValid || !hasStage || curIndex === undefined || curIndex < prevIndex) {
          prefixValid = false;
        } else {
          qualifiedVisitsByStage[stage].add(visitId);
          prevIndex = curIndex;
        }
      } else if (hasStage) {
        qualifiedVisitsByStage[stage].add(visitId);
      }
    }
  }

  const playViewDenominator = qualifiedVisitsByStage.play_view.size;

  const stages: FunnelStageSummary[] = CONVERSION_FUNNEL_STAGES.map((stage) => {
    const uniqueCount = uniqueVisitsByStage[stage].size;
    const qualifiedCount = qualifiedVisitsByStage[stage].size;
    // Cumulative numerator always intersects with play_view visits so numerator <= denominator holds
    let cumulativeNumerator = 0;
    if (strictOrder) {
      cumulativeNumerator = qualifiedCount;
    } else {
      for (const vid of qualifiedVisitsByStage[stage]) {
        if (qualifiedVisitsByStage.play_view.has(vid)) {
          cumulativeNumerator += 1;
        }
      }
    }
    return Object.freeze({
      stage,
      labelKo: CONVERSION_STAGE_LABELS[stage],
      uniqueVisits: uniqueCount,
      rawEvents: rawCounts[stage],
      qualifiedVisits: qualifiedCount,
      cumulativeFromPlayView: computeFunnelRateMetric(
        cumulativeNumerator,
        playViewDenominator,
        z,
      ),
    });
  });

  const transitions: FunnelStepMetrics[] = [];
  for (let i = 0; i < CONVERSION_FUNNEL_STAGES.length - 1; i += 1) {
    const fromStage = CONVERSION_FUNNEL_STAGES[i]!;
    const toStage = CONVERSION_FUNNEL_STAGES[i + 1]!;
    const fromSet = qualifiedVisitsByStage[fromStage];
    const toSet = qualifiedVisitsByStage[toStage];
    let converted = 0;
    for (const vid of fromSet) {
      if (toSet.has(vid)) {
        converted += 1;
      }
    }
    transitions.push(buildStepMetrics(fromStage, toStage, converted, fromSet.size, z));
  }

  const countIntersection = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
    let count = 0;
    for (const vid of a) {
      if (b.has(vid)) count += 1;
    }
    return count;
  };

  const overallPlayToStudio = buildStepMetrics(
    "play_view",
    "open_in_studio",
    countIntersection(qualifiedVisitsByStage.play_view, qualifiedVisitsByStage.open_in_studio),
    playViewDenominator,
    z,
  );

  const overallPlayToFirstRun = buildStepMetrics(
    "play_view",
    "first_run",
    countIntersection(qualifiedVisitsByStage.play_view, qualifiedVisitsByStage.first_run),
    playViewDenominator,
    z,
  );

  return Object.freeze({
    format: CONVERSION_METRICS_FORMAT,
    schemaVersion: CONVERSION_METRICS_SCHEMA_VERSION,
    generatedAtBucket: bucketTimestampUtc(nowFn(), bucketGranularity),
    filter: Object.freeze({
      bundleId: filter?.bundleId ?? null,
      planet: filter?.planet ?? null,
      verdictKind: filter?.verdictKind ?? null,
      sourceChannel: filter?.sourceChannel ?? null,
    }),
    strictOrder,
    totalEvents: filtered.length,
    totalVisits: visitStages.size,
    outOfOrderVisitCount,
    stages: Object.freeze(stages),
    transitions: Object.freeze(transitions),
    overallPlayToStudio,
    overallPlayToFirstRun,
    honestyNoticeKo: CONVERSION_METRICS_COPY.funnelHonestyNoticeKo,
  });
}

// ---------------------------------------------------------------------------
// 6. Tracker (`ConversionMetricsTracker`)
// ---------------------------------------------------------------------------

/**
 * Privacy-respecting conversion funnel tracker for Halo share links and Studio forks.
 *
 * - Enforces explicit opt-out, Do-Not-Track (DNT), and Global Privacy Control (GPC).
 * - Uses in-memory ephemeral visit IDs (never cookies or cross-session user identifiers).
 * - Deduplicates repeated stage events per visit + bundle by default so funnel counts stay honest.
 * - Writes exclusively to configured local/offline sinks.
 */
export class ConversionMetricsTracker {
  private readonly sink: ConversionMetricsSink;
  private readonly optOutStorage: KeyValueStorageLike | null;
  private readonly optOutStorageKey: string;
  private readonly navOverride: PrivacyNavigatorLike | null | undefined;
  private readonly winOverride: PrivacyWindowLike | null | undefined;
  private readonly respectDoNotTrack: boolean;
  private readonly respectGlobalPrivacyControl: boolean;
  private readonly timestampBucket: TimestampBucketGranularity;
  private readonly deduplicatePerVisit: boolean;
  private readonly nowFn: () => Date | number;
  private readonly visitIdFactory: () => string;

  private explicitOptOut: boolean;
  private visitSequence = 0;
  private eventSequence = 0;
  private ephemeralVisitId: string;
  private recordedInVisit = new Set<string>();

  constructor(options: ConversionMetricsTrackerOptions = {}) {
    this.sink = options.sink ?? new InMemoryConversionMetricsSink();
    this.optOutStorage = options.optOutStorage ?? null;
    this.optOutStorageKey = options.optOutStorageKey ?? DEFAULT_CONVERSION_OPT_OUT_KEY;
    this.navOverride = options.navigator;
    this.winOverride = options.window;
    this.respectDoNotTrack = options.respectDoNotTrack ?? true;
    this.respectGlobalPrivacyControl = options.respectGlobalPrivacyControl ?? true;
    this.timestampBucket = options.timestampBucket ?? "hour";
    this.deduplicatePerVisit = options.deduplicatePerVisit ?? true;
    this.nowFn = options.now ?? (() => Date.now());
    this.visitIdFactory = options.visitIdFactory ?? (() => this.generateDefaultVisitId());

    const storedOptOut = this.readStoredOptOut();
    this.explicitOptOut = Boolean(options.optOut) || storedOptOut;
    this.ephemeralVisitId = this.createSanitizedVisitId();
  }

  private generateDefaultVisitId(): string {
    this.visitSequence += 1;
    const nowValue = this.nowFn();
    const nowMs = nowValue instanceof Date ? nowValue.getTime() : nowValue;
    const entropy =
      typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function"
        ? Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("")
        : String(Math.random());
    const digest = sha256Digest(`kinetra-visit:${this.visitSequence}:${nowMs}:${entropy}`);
    return `v-${digest.slice("sha256:".length, "sha256:".length + VISIT_ID_HEX_LENGTH)}`;
  }

  private createSanitizedVisitId(): string {
    const raw = this.visitIdFactory().trim();
    if (!raw || detectPiiPatternInString(raw) !== null || !/^[a-zA-Z0-9_-]{3,48}$/.test(raw)) {
      throw new Error(`Invalid ephemeral visit ID produced by visitIdFactory: "${raw}"`);
    }
    return raw;
  }

  private readStoredOptOut(): boolean {
    if (!this.optOutStorage) return false;
    try {
      return this.optOutStorage.getItem(this.optOutStorageKey) === "1";
    } catch {
      return false;
    }
  }

  /** Return the current ephemeral (in-memory, non-persistent) visit identifier. */
  getVisitId(): string {
    return this.ephemeralVisitId;
  }

  /** Rotate to a fresh ephemeral visit ID and reset per-visit deduplication state. */
  startNewVisit(): string {
    this.ephemeralVisitId = this.createSanitizedVisitId();
    this.recordedInVisit = new Set<string>();
    return this.ephemeralVisitId;
  }

  /** Evaluate live privacy consent status (opt-out, DNT, GPC). */
  getPrivacyStatus(): ConversionPrivacyStatus {
    return evaluatePrivacyConsent({
      explicitOptOut: this.explicitOptOut,
      navigator: this.navOverride,
      window: this.winOverride,
      respectDoNotTrack: this.respectDoNotTrack,
      respectGlobalPrivacyControl: this.respectGlobalPrivacyControl,
    });
  }

  /** Convenience check returning `true` only when no privacy signal blocks recording. */
  isTrackingAllowed(): boolean {
    return this.getPrivacyStatus().allowed;
  }

  /**
   * Update explicit user opt-out state.
   * When opting out (`optedOut === true`), clears stored local events by default (`clearStoredEvents: true`).
   */
  setOptOut(
    optedOut: boolean,
    options: { readonly clearStoredEvents?: boolean } = {},
  ): ConversionPrivacyStatus {
    this.explicitOptOut = Boolean(optedOut);
    if (this.optOutStorage) {
      try {
        if (this.explicitOptOut) {
          this.optOutStorage.setItem(this.optOutStorageKey, "1");
        } else {
          this.optOutStorage.removeItem(this.optOutStorageKey);
        }
      } catch {
        // Ignore storage write failure in restricted browser contexts
      }
    }
    if (this.explicitOptOut && (options.clearStoredEvents ?? true)) {
      this.clear();
    }
    return this.getPrivacyStatus();
  }

  /** Record a funnel event if privacy consent allows and (optionally) not already recorded in this visit. */
  track(
    type: ConversionEventType,
    input: ConversionEventInput = {},
  ): ConversionRecordResult {
    const privacy = this.getPrivacyStatus();
    if (!privacy.allowed) {
      return Object.freeze({
        recorded: false,
        reason: privacy.reason as Exclude<ConversionConsentReason, "allowed">,
        event: null,
      });
    }

    const bundleId = sanitizeBundleId(input.bundleId);
    const bundleContentHash = sanitizeBundleContentHash(input.bundleContentHash);
    const bundleKey = bundleId ?? bundleContentHash ?? "_none_";
    const dedupKey = `${this.ephemeralVisitId}|${bundleKey}|${type}`;

    if (this.deduplicatePerVisit && this.recordedInVisit.has(dedupKey)) {
      return Object.freeze({
        recorded: false,
        reason: "duplicate_in_visit",
        event: null,
      });
    }

    this.eventSequence += 1;
    const occurredAtBucket = bucketTimestampUtc(
      input.timestamp ?? this.nowFn(),
      this.timestampBucket,
    );
    const eventId = `ev-${this.ephemeralVisitId}-${this.eventSequence}`;

    const openMethod =
      type === "open_in_studio" && input.openMethod && hasOwnFlag(VALID_OPEN_METHODS, input.openMethod)
        ? input.openMethod
        : null;
    const playbackTrigger =
      type === "replay_play" &&
      input.playbackTrigger &&
      hasOwnFlag(VALID_PLAYBACK_TRIGGERS, input.playbackTrigger)
        ? input.playbackTrigger
        : null;
    const editCategory =
      type === "first_edit" &&
      input.editCategory &&
      hasOwnFlag(VALID_EDIT_CATEGORIES, input.editCategory)
        ? input.editCategory
        : null;
    const runKind =
      type === "first_run" && input.runKind && hasOwnFlag(VALID_RUN_KINDS, input.runKind)
        ? input.runKind
        : null;

    const event: ConversionMetricEvent = Object.freeze({
      schemaVersion: CONVERSION_METRICS_SCHEMA_VERSION,
      eventId,
      ephemeralVisitId: this.ephemeralVisitId,
      type,
      occurredAtBucket,
      bundleId,
      bundleContentHash,
      planet: sanitizePlanet(input.planet),
      verdictKind:
        input.verdictKind === "valid" || input.verdictKind === "none" ? input.verdictKind : null,
      verdictStatus: sanitizeVerdictStatus(input.verdictStatus),
      sourceChannel: normalizeSourceChannel(input.sourceChannel),
      openMethod,
      playbackTrigger,
      editCategory,
      runKind,
    });

    this.sink.write(event);
    if (this.deduplicatePerVisit) {
      this.recordedInVisit.add(dedupKey);
    }

    return Object.freeze({
      recorded: true,
      reason: "recorded",
      event,
    });
  }

  /** Stage 1: Visitor opened a Halo share play page (`play_view`). */
  trackPlayView(input: ConversionEventInput = {}): ConversionRecordResult {
    return this.track("play_view", input);
  }

  /** Stage 2: Visitor played the recorded trajectory replay (`replay_play`). */
  trackReplayPlay(input: ConversionEventInput = {}): ConversionRecordResult {
    return this.track("replay_play", {
      ...input,
      playbackTrigger: input.playbackTrigger ?? "play_button",
    });
  }

  /** Stage 3: Visitor opened the shared project in Studio or downloaded the project file (`open_in_studio`). */
  trackOpenInStudio(input: ConversionEventInput = {}): ConversionRecordResult {
    return this.track("open_in_studio", {
      ...input,
      openMethod: input.openMethod ?? "open_in_studio",
    });
  }

  /** Stage 4: Visitor made their first edit in Studio (`first_edit`). */
  trackFirstEdit(input: ConversionEventInput = {}): ConversionRecordResult {
    return this.track("first_edit", {
      ...input,
      editCategory: input.editCategory ?? "other",
    });
  }

  /** Stage 5: Visitor executed their first preview or verdict run in Studio (`first_run`). */
  trackFirstRun(input: ConversionEventInput = {}): ConversionRecordResult {
    return this.track("first_run", {
      ...input,
      runKind: input.runKind ?? "preview",
    });
  }

  /** Read recorded events from the configured sink (optionally filtered). */
  getEvents(filter?: ConversionEventFilter): readonly ConversionMetricEvent[] {
    const all = this.sink.readAll();
    if (!filter) return all;
    return Object.freeze(all.filter((ev) => matchesFilter(ev, filter)));
  }

  /** Compute conversion funnel metrics with Wilson 95% CIs and explicit sample counts. */
  computeFunnel(options: FunnelComputationOptions = {}): ConversionFunnelReport {
    return computeConversionFunnel(this.sink.readAll(), {
      ...options,
      now: options.now ?? this.nowFn,
      timestampBucket: options.timestampBucket ?? this.timestampBucket,
    });
  }

  /** Export the computed conversion funnel report as formatted JSON (zero PII). */
  exportReportJson(options: FunnelComputationOptions = {}): string {
    return JSON.stringify(this.computeFunnel(options), null, 2);
  }

  /** Clear all stored events from the configured sink and reset per-visit deduplication. */
  clear(): void {
    this.sink.clear();
    this.recordedInVisit = new Set<string>();
  }

  /** Flush the underlying sink if it implements asynchronous flushing. */
  async flush(): Promise<void> {
    if (this.sink.flush) {
      await this.sink.flush();
    }
  }
}

// ---------------------------------------------------------------------------
// 7. Play Page Controller Bridge (`HaloPlayPageController` -> `ConversionMetricsTracker`)
// ---------------------------------------------------------------------------

function extractPlayPageEventContext(
  state: HaloPlayPageState,
  sourceChannel: ConversionSourceChannel,
): ConversionEventInput {
  const verdictStatus =
    state.manifest?.verdict.kind === "valid" ? state.manifest.verdict.code : null;
  return {
    bundleId: state.bundleId,
    bundleContentHash: state.decoded?.contentHash ?? null,
    planet: state.planet,
    verdictKind: state.verdictKind,
    verdictStatus,
    sourceChannel,
  };
}

/**
 * Subscribe a `ConversionMetricsTracker` to an H-03b `HaloPlayPageController` without coupling
 * telemetry into the play page controller itself.
 *
 * - Records `play_view` automatically when a verified share bundle reaches `status === "ready"`.
 * - Records `replay_play` automatically when playback transitions to `transport === "playing"`.
 * - Exposes `recordForkPayload`, `recordFirstEdit`, and `recordFirstRun` carrying bundle context.
 */
export function attachConversionTrackerToPlayPage(
  controller: Pick<HaloPlayPageController, "getState" | "subscribe">,
  tracker: ConversionMetricsTracker,
  options: { readonly sourceChannel?: ConversionSourceChannel } = {},
): PlayPageConversionBridge {
  const sourceChannel = normalizeSourceChannel(options.sourceChannel ?? "share_link");
  let lastReadyContext: ConversionEventInput = { sourceChannel };
  let lastTransport: HaloPlayPageState["transport"] | null = null;

  const handleState = (state: HaloPlayPageState): void => {
    if (state.status !== "ready") {
      lastTransport = state.transport;
      return;
    }

    const ctx = extractPlayPageEventContext(state, sourceChannel);
    lastReadyContext = ctx;
    tracker.trackPlayView(ctx);

    if (state.transport === "playing" && lastTransport !== "playing") {
      const trigger: ConversionPlaybackTrigger =
        lastTransport === "ended" ? "replay" : "play_button";
      tracker.trackReplayPlay({ ...ctx, playbackTrigger: trigger });
    }
    lastTransport = state.transport;
  };

  handleState(controller.getState());
  const unsubscribe = controller.subscribe(handleState);

  return Object.freeze({
    recordForkPayload: (payload: HaloPlayStudioForkPayload): ConversionRecordResult => {
      const ctx: ConversionEventInput = {
        ...lastReadyContext,
        bundleId: payload.sourceBundleId ?? lastReadyContext.bundleId,
        bundleContentHash: payload.sourceContentHash,
        planet: payload.planet,
        openMethod: payload.action,
        sourceChannel,
      };
      lastReadyContext = ctx;
      return tracker.trackOpenInStudio(ctx);
    },
    recordFirstEdit: (
      category: ConversionEditCategory = "other",
      context?: { readonly planet?: PlanetId | null },
    ): ConversionRecordResult => {
      return tracker.trackFirstEdit({
        ...lastReadyContext,
        planet: context?.planet ?? lastReadyContext.planet,
        editCategory: category,
      });
    },
    recordFirstRun: (
      runKind: ConversionRunKind = "preview",
      context?: { readonly planet?: PlanetId | null },
    ): ConversionRecordResult => {
      return tracker.trackFirstRun({
        ...lastReadyContext,
        planet: context?.planet ?? lastReadyContext.planet,
        runKind,
      });
    },
    dispose: (): void => {
      unsubscribe();
    },
  });
}
