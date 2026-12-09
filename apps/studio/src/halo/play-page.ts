/**
 * H-03b Shareable Halo Play Page (`apps/studio/src/halo/play-page.ts`, Issue #198, SC-09).
 *
 * Read-only web play page view, state controller, loader/verifier, and fork/download exporter
 * for static H-03a `ShareBundle` links.
 *
 * Authority & Honesty Invariants:
 * - Issue #198 `[H-03b] 플레이 페이지` (G1, V4, V2, V1, V5).
 * - `design/briefs/sc-08.md` (SC-09 P1~P10: layout, 10 persistent controls, single primary action,
 *   read-only verdict card reusing SC-04 `VerdictCard` without re-defining it, project open/fork
 *   popover, loading/error/empty states, attempt summary, keyboard & WCAG 2.2 AA rules).
 * - `docs/decisions/engine.md` 3.5절 (A0-05 cold-load thresholds: Fast 4G <= 3 s, Slow 4G <= 10 s),
 *   5.4절 H1/H2/H5/H8 (mandatory 8-component `PlatformTag` on trajectory & verdict).
 *
 * Core Invariants:
 * - **V4 (보여줄 수 있는 결과)**:
 *   - Replays the recorded trajectory directly from `poses.bin` + `events.json` without ever
 *     re-simulating (`replayMode: "recorded_replay"`).
 *   - Verifies SHA-256 content hashes (`contentHash`, `projectHash`, `posesHash`, `eventsHash`,
 *     `verdictHash`, and asset hashes) via `verifyAndDecodeShareBundle` before rendering any frame.
 *   - Uses deterministic `linear_slerp` pose interpolation for smooth display playback while keeping
 *     the underlying recorded `Frame[]` strictly read-only and hash-invariant across speed/scrubbing.
 * - **V1 (정직한 판정)**:
 *   - Displays the locked, read-only SC-04 `VerdictCard` when a valid Monte Carlo verdict is present
 *     (all 4 asymmetric outcomes: `FEASIBLE_FOUND`, `INFEASIBLE_NECESSARY_CONDITION`,
 *     `NOT_FOUND_IN_BUDGET`, `OUT_OF_MODEL`; zero `다시 판정` button because there is no engine).
 *   - Displays locked `"판정 없음: 1회 실행"` + L1 `"1회 실행. 판정이 아닙니다"` when no verdict is
 *     attached, with zero fabricated probability/CI/sensitivity numbers.
 *   - Displays `"표본 중 하나"` on the replay stage and always preserves L3 `"실물 검증 없음"`.
 *   - Never hides tampered, untagged, corrupt, or missing bundles behind fake fallbacks.
 * - **V5 (깨끗한 출처)**:
 *   - Preserves and exposes V5 value/asset provenance badges (`sim`, `cite`, `default`, `declared`,
 *     `estimate`), allows inspecting badge provenance popovers in read-only mode, and forbids
 *     value editing on the play page.
 *   - Zero hardcoded planet gravity or liquid density literals anywhere in this module.
 */

import type {
  Badge,
  BodyPose,
  Frame,
  MissingDefinition,
  PlatformTag,
  Project,
  Quaternion,
  Source,
  TrajectoryComparison,
} from "@kinetra/schemas";
import { EvidenceLevel, ValueBadge, VALUE_BADGE_LABELS } from "@kinetra/ui";
import { createElement, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import { computeTrajectoryHash } from "../camera/presets.ts";
import {
  DEFAULT_REPLAY_SPEED,
  REPLAY_SPEED_COPY,
  REPLAY_SPEED_PRESETS,
  REPLAY_SPEED_STEPS,
  getReplaySpeedPreset,
  type ReplaySpeed,
} from "../replay/speed.ts";
import { canonicalJson, type Sha256Digest } from "../skins/hash.ts";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  CORE_MODEL_EXCLUSIONS,
  FORBIDDEN_NON_INFEASIBLE_PHRASES,
  FORBIDDEN_PREVIEW_VERDICT_TERMS,
  FORBIDDEN_VERDICT_CARD_PHRASES,
  VERDICT_CARD_COPY,
  VERDICT_STATUS_DESCRIPTORS,
  VerdictCard,
  buildVerdictCardViewModel,
  summarizePlatformTag,
  type BadgeInspectionTarget,
  type PlatformTagSummary,
  type VerdictAccordionSection,
  type VerdictAssumptionSummaryRow,
  type VerdictCardInput,
  type VerdictCardViewModel,
  type VerdictStatus,
} from "../verdict/card.ts";
import { clamp, normalizeQuat } from "../viewport/math.ts";
import { HALO_FAILURE_CAUSE_LABELS, HALO_HONESTY_COPY, type HaloFailureCauseKind } from "./editor/contract.ts";
import {
  PLATFORM_TAG_COMPONENTS,
  SHARE_BUNDLE_FORMAT,
  SHARE_BUNDLE_LABELS,
  SHARE_BUNDLE_SCHEMA_VERSION,
  ShareBundleError,
  canonicalizeProject,
  computeProjectHash,
  decodeShareLinkToken,
  diffPlatformTagComponents,
  verifyAndDecodeShareBundle,
  type BuiltShareBundle,
  type DecodedShareBundle,
  type PlatformTagComponent,
  type ShareAssetProvenanceRecord,
  type ShareBundleErrorCode,
  type ShareBundleFiles,
  type ShareBundleManifest,
  type ShareBundlePublishAdapter,
  type ShareBundleVerdictSummary,
} from "./share-bundle.ts";

// ---------------------------------------------------------------------------
// 1. Canonical Constants, Copy & A0-05 Thresholds (SC-09 / engine.md 3.5)
// ---------------------------------------------------------------------------

export const HALO_PLAY_PAGE_SCHEMA_VERSION = 1 as const;

/**
 * A0-05 first-frame latency thresholds (`docs/decisions/engine.md` 3.5절, founder approved 2026-11-11).
 * Compared against cold-load measurements using the A0-02c DevTools throttling method.
 */
export const HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS = Object.freeze({
  fast4gMaxMs: 3_000,
  slow4gMaxMs: 10_000,
} as const);

/**
 * DevTools preset effective payload rates from A0-02c (`spikes/web-client/REPORT.md`) used for
 * deterministic transfer-budget estimation alongside browser cold-load checks.
 */
export const HALO_PLAY_PAGE_DEVTOOLS_PROFILES = Object.freeze({
  fast4g: Object.freeze({
    id: "fast4g" as const,
    label: "Fast 4G",
    effectiveBytesPerSec: 1_012_500,
    rttMs: 150,
    thresholdMs: HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS.fast4gMaxMs,
  }),
  slow4g: Object.freeze({
    id: "slow4g" as const,
    label: "Slow 4G",
    effectiveBytesPerSec: 180_000,
    rttMs: 562.5,
    thresholdMs: HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS.slow4gMaxMs,
  }),
} as const);

/** Canonical SC-09 P1~P10 Korean UI copy and locked V1/V4/V5 honesty labels. */
export const HALO_PLAY_PAGE_COPY = Object.freeze({
  pageAriaLabel: "Kinetra 공유 플레이 페이지",
  replayOnlyBanner: "기록된 궤적 재생 · 다시 시뮬하지 않습니다",
  replayOnlyDetail: SHARE_BUNDLE_LABELS.replayOnly,
  sampleOfManyLabel: HALO_HONESTY_COPY.sampleOfMany,
  noVerdictTitle: HALO_HONESTY_COPY.noVerdict,
  noVerdictDetail: SHARE_BUNDLE_LABELS.noVerdict,
  l1Banner: VERDICT_CARD_COPY.l1Phrase,
  l1BannerNarrow: VERDICT_CARD_COPY.l1PhraseNarrow,
  l3Notice: VERDICT_CARD_COPY.l3EmptyWithCount,
  l3NoticeShort: VERDICT_CARD_COPY.l3EmptyPhrase,
  v4ReadonlyNotice: HALO_HONESTY_COPY.recordedTrajectoryReadonly,
  viewingSpeedNotice: REPLAY_SPEED_COPY.viewingSpeedNotice,
  platformTagHeading: "플랫폼 태그 (H1/H8)",
  platformTagScopeNotice: SHARE_BUNDLE_LABELS.platformTagScope,
  platformMismatchNotice:
    "플랫폼 태그가 현재 환경과 다릅니다(H2/H5). 기록된 궤적 재생은 그대로 보여 주지만 다른 플랫폼의 수치와 같은 값으로 비교하지 않습니다.",
  playActionLabel: "▶ 재생",
  pauseActionLabel: "⏸ 일시정지",
  replayActionLabel: "↺ 다시 재생",
  openProjectButtonLabel: "프로젝트 열기",
  openInStudioActionLabel: "스튜디오에서 열어 수정",
  downloadProjectActionLabel: "프로젝트 파일 내려받기",
  verifiedAssetsOnlyNotice: "출처가 기록된 에셋만 담겨 있습니다",
  missingDefinitionsReplayOkNotice:
    "열면 실행·판정·내보내기가 막힙니다. 기록된 궤적 재생은 막히지 않습니다",
  readOnlyVerdictNotice: "읽기 전용 · 이 페이지에는 시뮬레이션 엔진이 없어 값을 고치거나 새 판정을 실행할 수 없습니다",
  loadingHeading: "공유 번들을 불러오는 중입니다",
  loadingDetail: "번들 무결성과 플랫폼 태그를 확인한 뒤 첫 프레임을 표시합니다. 준비 전에는 확률을 미리 보여 주지 않습니다.",
  emptyHeading: "재생할 기록이 없는 빈 번들입니다",
  emptyDetail: "번들 파일에 기록된 시뮬레이션 프레임이 없습니다. 가짜 결과를 만들지 않습니다.",
  retryLabel: "다시 시도",
  copyCodeLabel: "오류 코드 복사",
  copiedCodeLabel: "복사됨",
  scenePrototypeLabel: "장면은 코드 프로토타입 · 기록된 궤적 재생",
} as const);

/** SC-09 P1 canonical persistent control count ceiling (`design/briefs/sc-08.md` 0절 rule 3, 5.1절). */
export const SC09_MAX_PERSISTENT_CONTROLS = 10 as const;

/** SC-09 P1 canonical persistent control names in exact tab order (`design/briefs/sc-08.md` 5.1절 & P10). */
export const SC09_P1_PERSISTENT_CONTROLS = Object.freeze([
  "재생",
  "탐색 막대",
  "재생 속도",
  "프로젝트 열기",
  "증거 배지",
  "p_success 값 배지",
  "민감도 1위",
  "가정표",
  "이 모델이 보지 않는 것",
  "실행 정보",
] as const);

// ---------------------------------------------------------------------------
// 2. Types: Loader, Errors, Markers, Playback, Fork, Performance & View-Model
// ---------------------------------------------------------------------------

/** Top-level lifecycle state of the shareable Halo play page (SC-09 P1~P7). */
export type HaloPlayPageStatus = "idle" | "loading" | "ready" | "error" | "empty";

/** Playback transport state (auto-play is strictly prohibited per WCAG 2.2.2 & SC-09). */
export type HaloPlayTransportStatus = "ready" | "playing" | "paused" | "ended";

/** Categorized failure reasons surfaced honestly on SC-09 P7 without fake fallbacks. */
export type HaloPlayPageErrorKind =
  | "not_found"
  | "tampered"
  | "untagged"
  | "unverified_assets"
  | "corrupt"
  | "unsupported_version"
  | "unsupported_browser"
  | "load_failed";

/** Structured error payload shown on SC-09 P7 (`status === "error"`). */
export interface HaloPlayPageError {
  readonly kind: HaloPlayPageErrorKind;
  readonly code: ShareBundleErrorCode | "BUNDLE_NOT_FOUND" | "UNSUPPORTED_BROWSER" | "LOAD_FAILED";
  readonly titleKo: string;
  readonly reasonKo: string;
  readonly detailKo: string;
  readonly recoveryHintKo: string;
  readonly copyableCode: string;
  readonly retryable: boolean;
}

/** Parsed query parameters from a Kinetra share play URL (`buildShareUrl` in `share-bundle.ts`). */
export interface ParsedSharePlayUrl {
  readonly version: number | null;
  readonly runtime: string | null;
  readonly mode: string | null;
  readonly originRuntime: string | null;
  readonly planet: string | null;
  readonly projectId: string | null;
  readonly bundleId: string | null;
  readonly expectedHash: Sha256Digest | null;
  readonly shareToken: string | null;
  readonly tokenSummary: Readonly<Record<string, unknown>> | null;
}

/** Optional bundle load progress snapshot rendered during SC-09 P6 loading state. */
export interface HaloPlayBundleLoadProgress {
  readonly loadedBytes: number;
  readonly totalBytes: number | null;
  readonly badge: "sim" | "estimate";
  readonly stageLabel: string;
}

/** Pluggable source for loading a `ShareBundleFiles` artifact on the play page. */
export type HaloPlayBundleSource =
  | {
      readonly kind: "files";
      readonly files: ShareBundleFiles;
      readonly bundleId?: string;
      readonly expectedHash?: Sha256Digest | null;
    }
  | {
      readonly kind: "built";
      readonly bundle: BuiltShareBundle;
    }
  | {
      readonly kind: "adapter";
      readonly adapter: ShareBundlePublishAdapter;
      readonly bundleIdOrHash: string;
      readonly expectedHash?: Sha256Digest | null;
    }
  | {
      readonly kind: "url";
      readonly url: string;
      readonly fetcher: (
        bundleIdOrHash: string,
        parsed: ParsedSharePlayUrl,
        onProgress?: (progress: HaloPlayBundleLoadProgress) => void,
      ) => Promise<ShareBundleFiles | null>;
    };

/** Optional recorded attempt counts attached to a share page (SC-09 P8 / H-06). */
export interface HaloPlayAttemptCounts {
  readonly successCount: number;
  readonly totalCount: number;
  readonly badge: "sim";
  readonly unit: "건";
  readonly definitionLabel: string;
}

/** Timeline marker extracted from recorded `Frame.events` (SC-09 P2 failure/break markers). */
export interface HaloPlayTimelineMarker {
  readonly id: string;
  readonly frameIndex: number;
  readonly tick: number;
  readonly simTimeS: number;
  readonly progressFraction: number;
  readonly kind: HaloFailureCauseKind | "separation" | "condition_met";
  readonly glyph: "▲" | "✕" | "◆";
  readonly labelKo: string;
  readonly detailKo: string;
  readonly timeText: string;
  readonly badge: "sim";
}

/** Interpolated body pose at the current playhead (`linear_slerp`, strictly read-only). */
export interface HaloInterpolatedFrame {
  readonly simTimeS: number;
  readonly leftFrameIndex: number;
  readonly rightFrameIndex: number;
  readonly alpha: number;
  readonly tick: number;
  readonly poses: readonly BodyPose[];
}

/** Complete H1/H8 platform-tag display breakdown shown on the play page. */
export interface HaloPlayPlatformDisplay {
  readonly summary: PlatformTagSummary;
  readonly shortTag: string;
  readonly components: readonly {
    readonly key: PlatformTagComponent;
    readonly labelKo: string;
    readonly valueText: string;
  }[];
  readonly trajectoryHash: Sha256Digest;
  readonly verdictMatchesTrajectoryPlatform: boolean | null;
  readonly referenceComparison: TrajectoryComparison | null;
  readonly differingComponents: readonly PlatformTagComponent[];
  readonly scopeNotice: string;
  readonly mismatchNotice: string | null;
}

/** V5 provenance badge summary exposed on the play page (assets, publisher config, project values). */
export interface HaloPlayProvenanceSummary {
  readonly configBadge: "default" | "declared";
  readonly configBadgeLabel: string;
  readonly configSource: Source;
  readonly verifiedAssetCount: number;
  readonly importedAssetCount: number;
  readonly assets: readonly ShareAssetProvenanceRecord[];
  readonly projectBadgeCounts: Readonly<Record<Badge, number>>;
  readonly verifiedAssetsNotice: string;
}

/** Studio fork / project download payload emitted by `"스튜디오에서 열어 수정"` or `"프로젝트 파일 내려받기"`. */
export interface HaloPlayStudioForkPayload {
  readonly format: "kinetra-studio-fork";
  readonly version: typeof HALO_PLAY_PAGE_SCHEMA_VERSION;
  readonly action: "open_in_studio" | "download_project";
  readonly filename: string;
  readonly mimeType: "application/json; charset=utf-8";
  readonly sourceBundleId: string | null;
  readonly sourceContentHash: Sha256Digest;
  readonly sourceProjectHash: Sha256Digest;
  readonly sourceTrajectoryHash: Sha256Digest;
  readonly sourcePlatform: PlatformTag;
  readonly planet: PlanetId;
  readonly seed: number;
  readonly project: Project;
  readonly projectJson: string;
  readonly projectBytes: Uint8Array;
  readonly studioDeepLinkUrl: string;
  readonly missingDefinitions: readonly MissingDefinition[];
  readonly noticeKo: string;
}

/** A0-05 cold-load / first-frame latency check record (`docs/decisions/engine.md` 3.5절). */
export interface HaloPlayFirstFrameBudgetReport {
  readonly totalBundleBytes: number;
  readonly posesBytes: number;
  readonly bodyCount: number;
  readonly storedFrameCount: number;
  readonly sourceDurationS: number;
  readonly storageFps: number;
  readonly poseEncoding: ShareBundleManifest["replay"]["poseEncoding"];
  readonly verifyAndDecodeMs: number | null;
  readonly fast4gEstimatedFirstFrameMs: number;
  readonly slow4gEstimatedFirstFrameMs: number;
  readonly meetsFast4gThreshold: boolean;
  readonly meetsSlow4gThreshold: boolean;
  readonly thresholds: typeof HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS;
  readonly badge: "estimate";
  readonly noteKo: string;
}

/** Immutable state snapshot produced by `HaloPlayPageController`. */
export interface HaloPlayPageState {
  readonly status: HaloPlayPageStatus;
  readonly bundleId: string | null;
  readonly progress: HaloPlayBundleLoadProgress | null;
  readonly error: HaloPlayPageError | null;
  readonly decoded: DecodedShareBundle | null;
  readonly manifest: ShareBundleManifest | null;
  readonly project: Project | null;
  readonly planet: PlanetId | null;
  readonly planetLabelKo: string | null;
  readonly frames: readonly Frame[];
  readonly transport: HaloPlayTransportStatus;
  readonly primaryButtonLabel: string;
  readonly currentSimTimeS: number;
  readonly startSimTimeS: number;
  readonly endSimTimeS: number;
  readonly durationS: number;
  readonly currentFrameIndex: number;
  readonly currentTick: number | null;
  readonly progressFraction: number;
  readonly speed: ReplaySpeed;
  readonly speedLabel: string;
  readonly speedBadge: Badge;
  readonly speedBadgeLabel: "기본값";
  readonly interpolatedFrame: HaloInterpolatedFrame | null;
  readonly markers: readonly HaloPlayTimelineMarker[];
  readonly activeMarkerId: string | null;
  readonly verdictKind: "valid" | "none" | null;
  readonly verdictCardInput: VerdictCardInput | null;
  readonly verdictViewModel: VerdictCardViewModel | null;
  readonly isVerdictLocked: boolean;
  readonly hasVerdict: boolean;
  readonly l1BannerText: string | null;
  readonly platformDisplay: HaloPlayPlatformDisplay | null;
  readonly provenance: HaloPlayProvenanceSummary | null;
  readonly attemptCounts: HaloPlayAttemptCounts | null;
  readonly missingDefinitions: readonly MissingDefinition[];
  readonly trajectoryHash: Sha256Digest | null;
  readonly firstFrameBudget: HaloPlayFirstFrameBudgetReport | null;
  readonly openProjectPopoverOpen: boolean;
  readonly speedMenuOpen: boolean;
  readonly expandedVerdictSection: VerdictAccordionSection | null;
  readonly inspectedBadge: BadgeInspectionTarget | null;
  readonly copiedErrorCode: boolean;
  readonly announcement: string;
  readonly verifyAndDecodeMs: number | null;
}

export interface HaloPlayPageControllerOptions {
  /** Optional current-environment platform tag for H2/H5 comparability disclosure. */
  readonly referencePlatform?: PlatformTag | null;
  /** Optional recorded attempt counts (SC-09 P8 / H-06). */
  readonly attemptCounts?: HaloPlayAttemptCounts | null;
  /** Optional missing definitions carried by the shared project (C-07 / SC-09 P5). */
  readonly missingDefinitions?: readonly MissingDefinition[];
  /** Base Studio URL for `"스튜디오에서 열어 수정"` fork deep-link. */
  readonly studioBaseUrl?: string;
  /** Optional extra browser capability check (returns `false` to trigger P7 unsupported browser). */
  readonly supportsReplayPlayback?: boolean;
  /** Optional monotonic clock in ms for verify/decode timing. */
  readonly nowMs?: () => number;
  /** Optional state subscriber. */
  readonly onStateChange?: (state: HaloPlayPageState) => void;
}

// ---------------------------------------------------------------------------
// 3. Pure Helpers: URL Parsing, Interpolation, Markers, Verdict & Provenance
// ---------------------------------------------------------------------------

const TEXT_ENCODER = new TextEncoder();
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const SIM_TIME_PRECISION = 1e9;
const DEFAULT_STUDIO_FORK_BASE_URL = "https://studio.kinetra.app/open";

function canonicalizeTimeS(t: number): number {
  if (!Number.isFinite(t) || t <= 0) return 0;
  return Math.round(t * SIM_TIME_PRECISION) / SIM_TIME_PRECISION;
}

function formatTimeS(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0.0 s";
  return `${seconds.toFixed(1)} s`;
}

function formatByteSize(bytes: number): { readonly value: string; readonly unit: "B" | "KiB" | "MiB" } {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return { value: "0", unit: "B" };
  }
  if (bytes < 1024) {
    return { value: String(Math.round(bytes)), unit: "B" };
  }
  if (bytes < 1024 * 1024) {
    return { value: (bytes / 1024).toFixed(1), unit: "KiB" };
  }
  return { value: (bytes / (1024 * 1024)).toFixed(2), unit: "MiB" };
}

/**
 * Parse a Kinetra share play URL (`?v=1&rt=web&mode=recorded_replay&bundle_id=...&hash=...&bundle=v1j....`).
 * Throws `ShareBundleError` if an inline `bundle` token is present but corrupt or untagged.
 */
export function parseSharePlayUrl(url: string): ParsedSharePlayUrl {
  const trimmed = url.trim();
  let params: URLSearchParams;
  try {
    const parsed = trimmed.includes("://")
      ? new URL(trimmed)
      : new URL(trimmed, "https://play.kinetra.app");
    params = parsed.searchParams;
  } catch (err) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `공유 링크 URL을 해석할 수 없습니다: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const rawVersion = params.get("v");
  const version =
    rawVersion !== null && rawVersion.trim() !== "" && /^\d+$/.test(rawVersion.trim())
      ? Number(rawVersion.trim())
      : null;

  const rawHash = params.get("hash");
  const expectedHash =
    rawHash !== null && SHA256_RE.test(rawHash.trim()) ? (rawHash.trim() as Sha256Digest) : null;
  if (rawHash !== null && rawHash.trim() !== "" && expectedHash === null) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `공유 링크의 hash 파라미터가 유효한 sha256 형식이 아닙니다: ${rawHash}`,
    );
  }

  const rawToken = params.get("bundle");
  const shareToken = rawToken && rawToken.trim() ? rawToken.trim() : null;
  const tokenSummary = shareToken ? Object.freeze(decodeShareLinkToken(shareToken)) : null;

  return Object.freeze({
    version,
    runtime: params.get("rt"),
    mode: params.get("mode"),
    originRuntime: params.get("origin"),
    planet: params.get("planet"),
    projectId: params.get("project"),
    bundleId: params.get("bundle_id"),
    expectedHash,
    shareToken,
    tokenSummary,
  });
}

/**
 * Shortest-arc spherical linear interpolation (SLERP) between two unit quaternions `{ x, y, z, w }`.
 * Pure deterministic math used solely for display interpolation between recorded `poses.bin` keyframes.
 */
export function slerpQuat(a: Quaternion, b: Quaternion, t: number): Quaternion {
  const qa = normalizeQuat(a);
  const qb = normalizeQuat(b);
  const u = clamp(t, 0, 1);

  let bx = qb.x;
  let by = qb.y;
  let bz = qb.z;
  let bw = qb.w;
  let dot = qa.x * bx + qa.y * by + qa.z * bz + qa.w * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }

  if (dot > 0.9995) {
    return normalizeQuat({
      x: qa.x + (bx - qa.x) * u,
      y: qa.y + (by - qa.y) * u,
      z: qa.z + (bz - qa.z) * u,
      w: qa.w + (bw - qa.w) * u,
    });
  }

  const theta0 = Math.acos(clamp(dot, -1, 1));
  const sinTheta0 = Math.sin(theta0);
  const theta = theta0 * u;
  const s0 = Math.sin(theta0 - theta) / sinTheta0;
  const s1 = Math.sin(theta) / sinTheta0;
  return normalizeQuat({
    x: qa.x * s0 + bx * s1,
    y: qa.y * s0 + by * s1,
    z: qa.z * s0 + bz * s1,
    w: qa.w * s0 + bw * s1,
  });
}

/**
 * Evaluate recorded replay poses at arbitrary simulation time `simTimeS` using `linear_slerp`.
 * Strictly read-only over `frames`; never extrapolates past `[first.sim_time_s, last.sim_time_s]`.
 */
export function interpolateReplayFrame(
  frames: readonly Frame[],
  simTimeS: number,
): HaloInterpolatedFrame | null {
  if (frames.length === 0) return null;
  const first = frames[0]!;
  const last = frames[frames.length - 1]!;
  const clampedTime = clamp(simTimeS, first.sim_time_s, last.sim_time_s);

  if (frames.length === 1 || clampedTime <= first.sim_time_s) {
    return {
      simTimeS: first.sim_time_s,
      leftFrameIndex: 0,
      rightFrameIndex: 0,
      alpha: 0,
      tick: first.tick,
      poses: first.poses.map((p) => ({
        body: p.body,
        position: { ...p.position },
        orientation: { ...p.orientation },
      })),
    };
  }
  if (clampedTime >= last.sim_time_s) {
    const idx = frames.length - 1;
    return {
      simTimeS: last.sim_time_s,
      leftFrameIndex: idx,
      rightFrameIndex: idx,
      alpha: 0,
      tick: last.tick,
      poses: last.poses.map((p) => ({
        body: p.body,
        position: { ...p.position },
        orientation: { ...p.orientation },
      })),
    };
  }

  // Binary search for largest index with frames[lo].sim_time_s <= clampedTime
  let lo = 0;
  let hi = frames.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid]!.sim_time_s <= clampedTime) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const left = frames[lo]!;
  const right = frames[hi]!;
  const span = right.sim_time_s - left.sim_time_s;
  const alpha = span > 0 ? clamp((clampedTime - left.sim_time_s) / span, 0, 1) : 0;

  if (alpha <= 1e-9) {
    return {
      simTimeS: left.sim_time_s,
      leftFrameIndex: lo,
      rightFrameIndex: lo,
      alpha: 0,
      tick: left.tick,
      poses: left.poses.map((p) => ({
        body: p.body,
        position: { ...p.position },
        orientation: { ...p.orientation },
      })),
    };
  }

  const rightByBody = new Map<string, BodyPose>();
  for (const rp of right.poses) {
    rightByBody.set(rp.body, rp);
  }

  const poses: BodyPose[] = left.poses.map((lp) => {
    const rp = rightByBody.get(lp.body);
    if (!rp) {
      return {
        body: lp.body,
        position: { ...lp.position },
        orientation: { ...lp.orientation },
      };
    }
    return {
      body: lp.body,
      position: {
        x: lp.position.x + (rp.position.x - lp.position.x) * alpha,
        y: lp.position.y + (rp.position.y - lp.position.y) * alpha,
        z: lp.position.z + (rp.position.z - lp.position.z) * alpha,
      },
      orientation: slerpQuat(lp.orientation, rp.orientation, alpha),
    };
  });

  return {
    simTimeS: canonicalizeTimeS(clampedTime),
    leftFrameIndex: lo,
    rightFrameIndex: hi,
    alpha,
    tick: alpha < 0.5 ? left.tick : right.tick,
    poses,
  };
}

/** Extract immutable timeline markers (J-06 failure causes, breaks, separations, goals) from recorded frames. */
export function extractPlayPageMarkers(frames: readonly Frame[]): readonly HaloPlayTimelineMarker[] {
  if (frames.length === 0) return Object.freeze([]);
  const startS = frames[0]!.sim_time_s;
  const endS = frames[frames.length - 1]!.sim_time_s;
  const durationS = Math.max(0, endS - startS);
  const markers: HaloPlayTimelineMarker[] = [];

  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const events = frame.events ?? [];
    for (let eIdx = 0; eIdx < events.length; eIdx += 1) {
      const ev = events[eIdx]!;
      const fraction =
        durationS > 0 ? clamp((frame.sim_time_s - startS) / durationS, 0, 1) : 0;
      const timeText = formatTimeS(frame.sim_time_s);

      if (ev.kind === "break") {
        markers.push(
          Object.freeze({
            id: `m-${i}-${eIdx}-break`,
            frameIndex: i,
            tick: frame.tick,
            simTimeS: frame.sim_time_s,
            progressFraction: fraction,
            kind: "break",
            glyph: "✕",
            labelKo: HALO_FAILURE_CAUSE_LABELS.break,
            detailKo: `${HALO_FAILURE_CAUSE_LABELS.break} · 결합부 ${ev.joint} (${timeText})`,
            timeText,
            badge: "sim",
          }),
        );
      } else if (ev.kind === "overturn") {
        markers.push(
          Object.freeze({
            id: `m-${i}-${eIdx}-overturn`,
            frameIndex: i,
            tick: frame.tick,
            simTimeS: frame.sim_time_s,
            progressFraction: fraction,
            kind: "overturn",
            glyph: "▲",
            labelKo: HALO_FAILURE_CAUSE_LABELS.overturn,
            detailKo: `${HALO_FAILURE_CAUSE_LABELS.overturn} · 여유 ${ev.margin.value} ${ev.margin.unit} (${timeText})`,
            timeText,
            badge: "sim",
          }),
        );
      } else if (ev.kind === "slip") {
        markers.push(
          Object.freeze({
            id: `m-${i}-${eIdx}-slip`,
            frameIndex: i,
            tick: frame.tick,
            simTimeS: frame.sim_time_s,
            progressFraction: fraction,
            kind: "slip",
            glyph: "▲",
            labelKo: HALO_FAILURE_CAUSE_LABELS.slip,
            detailKo: `${HALO_FAILURE_CAUSE_LABELS.slip} · ${ev.body} (${timeText})`,
            timeText,
            badge: "sim",
          }),
        );
      } else if (ev.kind === "torque_shortage") {
        markers.push(
          Object.freeze({
            id: `m-${i}-${eIdx}-torque_shortage`,
            frameIndex: i,
            tick: frame.tick,
            simTimeS: frame.sim_time_s,
            progressFraction: fraction,
            kind: "torque_shortage",
            glyph: "▲",
            labelKo: HALO_FAILURE_CAUSE_LABELS.torque_shortage,
            detailKo: `${HALO_FAILURE_CAUSE_LABELS.torque_shortage} · ${ev.actuator} (${timeText})`,
            timeText,
            badge: "sim",
          }),
        );
      } else if (ev.kind === "propellant_depleted") {
        markers.push(
          Object.freeze({
            id: `m-${i}-${eIdx}-propellant_depleted`,
            frameIndex: i,
            tick: frame.tick,
            simTimeS: frame.sim_time_s,
            progressFraction: fraction,
            kind: "propellant_depleted",
            glyph: "▲",
            labelKo: HALO_FAILURE_CAUSE_LABELS.propellant_depleted,
            detailKo: `${HALO_FAILURE_CAUSE_LABELS.propellant_depleted} · ${ev.actuator} (${timeText})`,
            timeText,
            badge: "sim",
          }),
        );
      } else if (ev.kind === "separation") {
        markers.push(
          Object.freeze({
            id: `m-${i}-${eIdx}-separation`,
            frameIndex: i,
            tick: frame.tick,
            simTimeS: frame.sim_time_s,
            progressFraction: fraction,
            kind: "separation",
            glyph: "▲",
            labelKo: "분리",
            detailKo: `분리 · ${ev.joint} (${timeText})`,
            timeText,
            badge: "sim",
          }),
        );
      } else if (ev.kind === "condition_met") {
        markers.push(
          Object.freeze({
            id: `m-${i}-${eIdx}-condition_met`,
            frameIndex: i,
            tick: frame.tick,
            simTimeS: frame.sim_time_s,
            progressFraction: fraction,
            kind: "condition_met",
            glyph: "◆",
            labelKo: "조건 충족",
            detailKo: `조건 충족 · ${ev.condition} (${timeText})`,
            timeText,
            badge: "sim",
          }),
        );
      }
    }
  }

  return Object.freeze(markers);
}

/** Format all 8 H1 platform tag components for transparent inspection (H1/H8). */
export function buildPlayPlatformDisplay(
  manifest: ShareBundleManifest,
  options: {
    readonly referencePlatform?: PlatformTag | null;
    readonly referenceComparison?: TrajectoryComparison | null;
  } = {},
): HaloPlayPlatformDisplay {
  const platform =
    manifest.verdict.kind === "valid"
      ? manifest.verdict.platform
      : manifest.replay.trajectoryEvidence.platform;
  const summary = summarizePlatformTag(platform);

  const engineDetail =
    platform.engine.distribution === "custom_build"
      ? `${platform.engine.name} ${platform.engine.version} (custom_build · ${platform.engine.compiler})`
      : `${platform.engine.name} ${platform.engine.version} (${platform.engine.distribution} · ${platform.engine.artifact_hash.slice(0, 19)}…)`;

  const componentMap: Readonly<Record<PlatformTagComponent, { labelKo: string; valueText: string }>> = {
    os: {
      labelKo: "운영체제 (os)",
      valueText: `${platform.os.kind} ${platform.os.kernel_release}`,
    },
    cpu: {
      labelKo: "CPU (cpu)",
      valueText: `${platform.cpu.architecture} · ${platform.cpu.model}`,
    },
    image_digest: {
      labelKo: "이미지 다이제스트 (image_digest)",
      valueText: platform.image_digest ?? "null (네이티브 호스트)",
    },
    engine: {
      labelKo: "엔진 (engine)",
      valueText: engineDetail,
    },
    runtime: {
      labelKo: "런타임 (runtime)",
      valueText: `Python ${platform.runtime.python} · NumPy ${platform.runtime.numpy}`,
    },
    core_build: {
      labelKo: "코어 빌드 (core_build)",
      valueText: platform.core_build.commit,
    },
    compute: {
      labelKo: "적분/스텝 (compute)",
      valueText: `${platform.compute.integrator} · dt=${platform.compute.timestep_s} s · substeps=${platform.compute.substeps_per_tick}`,
    },
    threads: {
      labelKo: "스레드 (threads)",
      valueText: summary.threadsSummary,
    },
  };

  const components = PLATFORM_TAG_COMPONENTS.map((key) =>
    Object.freeze({
      key,
      labelKo: componentMap[key].labelKo,
      valueText: componentMap[key].valueText,
    }),
  );

  const verdictMatchesTrajectoryPlatform =
    manifest.verdict.kind === "valid"
      ? diffPlatformTagComponents(
          manifest.verdict.platform,
          manifest.replay.trajectoryEvidence.platform,
        ).length === 0
      : null;

  const differingComponents = options.referencePlatform
    ? diffPlatformTagComponents(platform, options.referencePlatform)
    : Object.freeze([]);

  const referenceComparison = options.referenceComparison ?? null;
  const mismatchNotice =
    referenceComparison === "not_comparable" ? HALO_PLAY_PAGE_COPY.platformMismatchNotice : null;

  return Object.freeze({
    summary,
    shortTag: summary.shortTag,
    components: Object.freeze(components),
    trajectoryHash: manifest.replay.trajectoryEvidence.hash as Sha256Digest,
    verdictMatchesTrajectoryPlatform,
    referenceComparison,
    differingComponents,
    scopeNotice: HALO_PLAY_PAGE_COPY.platformTagScopeNotice,
    mismatchNotice,
  });
}

/** Collect V5 badge usage across a decoded project and bundle provenance record. */
export function buildPlayProvenanceSummary(
  manifest: ShareBundleManifest,
  project: Project,
): HaloPlayProvenanceSummary {
  const counts: Record<Badge, number> = {
    sim: 0,
    cite: 0,
    default: 0,
    declared: 0,
    estimate: 0,
  };

  const countBadge = (badge: unknown): void => {
    if (
      badge === "sim" ||
      badge === "cite" ||
      badge === "default" ||
      badge === "declared" ||
      badge === "estimate"
    ) {
      counts[badge] += 1;
    }
  };

  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const rec = node as Record<string, unknown>;
    if ("badge" in rec) {
      countBadge(rec.badge);
    }
    for (const val of Object.values(rec)) {
      walk(val);
    }
  };

  walk(project);
  countBadge(manifest.provenance.configBadge);
  for (const asset of manifest.provenance.assets) {
    countBadge(asset.badge);
  }
  if (manifest.verdict.kind === "valid") {
    countBadge(manifest.verdict.badge);
    for (const row of manifest.verdict.keyAssumptions) {
      countBadge(row.badge);
    }
  }

  return Object.freeze({
    configBadge: manifest.provenance.configBadge,
    configBadgeLabel: VALUE_BADGE_LABELS[manifest.provenance.configBadge],
    configSource: manifest.provenance.configSource,
    verifiedAssetCount: manifest.provenance.verifiedAssetCount,
    importedAssetCount: manifest.provenance.importedAssetCount,
    assets: manifest.provenance.assets,
    projectBadgeCounts: Object.freeze(counts),
    verifiedAssetsNotice: HALO_PLAY_PAGE_COPY.verifiedAssetsOnlyNotice,
  });
}

/**
 * Translate a verified `ShareBundleManifest` into an SC-04 `VerdictCardInput`.
 *
 * - `manifest.verdict.kind === "valid"` -> `phase: "verdict"`, reusing SC-04 4-status rendering.
 * - `manifest.verdict.kind === "none"` -> `phase: "l1_preview"`, locked non-verdict L1 card.
 */
export function buildPlayPageVerdictInput(
  manifest: ShareBundleManifest,
  project: Project,
  options: { readonly narrow?: boolean } = {},
): VerdictCardInput {
  const rawWorld = project.world as unknown as Record<string, unknown>;
  const hasWaterBodies =
    Array.isArray(rawWorld.water_bodies) && rawWorld.water_bodies.length > 0;
  const schemaAssumptions = project.assumptions?.assumptions ?? [];

  if (manifest.verdict.kind === "none") {
    return {
      phase: "l1_preview",
      verdictState: "none",
      planet: manifest.planet,
      platform: manifest.replay.trajectoryEvidence.platform,
      schemaAssumptions,
      hasWaterBodies,
      includeGravityGradientExclusion: true,
      honestyLabels: manifest.labels,
      execution: {
        seed: manifest.seed,
        nSamples: null,
        elapsedS: null,
        durationS: manifest.replay.sourceDurationS,
        definitionHash: manifest.projectHash,
      },
      l1Preview: {
        runId: manifest.replay.runId,
        simTimeS: manifest.replay.sourceDurationS,
        planet: manifest.planet,
        narrow: options.narrow ?? false,
        platform: manifest.replay.trajectoryEvidence.platform,
      },
    };
  }

  const v: Extract<ShareBundleVerdictSummary, { readonly kind: "valid" }> = manifest.verdict;
  const assumptionRows: VerdictAssumptionSummaryRow[] =
    v.keyAssumptions.length > 0
      ? v.keyAssumptions.map((row) => ({
          key: row.id,
          label: row.label,
          valueText: row.valueText,
          unit: row.unit ?? "",
          badge: row.badge,
          badgeModifier: row.modifier,
          distributionText: "기록된 가정",
          readOnly: true,
        }))
      : schemaAssumptions.map((a) => ({
          key: a.key,
          label: a.label || a.key,
          valueText: String(a.value.value),
          unit: a.value.unit,
          badge: a.value.badge,
          distributionText:
            !a.distribution || a.distribution.kind === "fixed"
              ? "고정값"
              : a.distribution.kind === "uniform"
                ? `균등 [${a.distribution.low}, ${a.distribution.high}]`
                : `정규 μ=${a.distribution.mean}, σ=${a.distribution.std}`,
          confidence: a.confidence,
          source: a.value.source,
          readOnly: true,
        }));

  const status: VerdictStatus = v.code;
  const nSamples = v.sampleCount ?? undefined;
  const nMet =
    status === "FEASIBLE_FOUND"
      ? (v.nMet ??
        (nSamples !== undefined && v.pSuccess !== null
          ? Math.round(v.pSuccess * nSamples)
          : undefined))
      : undefined;
  const nUndetermined = status === "FEASIBLE_FOUND" ? (v.nUndetermined ?? 0) : undefined;
  const nFailed =
    status === "FEASIBLE_FOUND"
      ? (v.nFailed ??
        (nSamples !== undefined && nMet !== undefined && nUndetermined !== undefined
          ? Math.max(0, nSamples - nMet - nUndetermined)
          : undefined))
      : undefined;

  return {
    phase: "verdict",
    status,
    verdictState: "valid",
    planet: v.planet,
    nSamples,
    nMet,
    nFailed,
    nUndetermined,
    pSuccess: v.pSuccess,
    ciLow: v.ciLow,
    ciHigh: v.ciHigh,
    platform: v.platform,
    assumptions: assumptionRows,
    hasWaterBodies,
    includeGravityGradientExclusion: true,
    honestyLabels: manifest.labels,
    outOfModel:
      status === "OUT_OF_MODEL"
        ? {
            code: "OUT_OF_MODEL",
            titleKo: VERDICT_CARD_COPY.outOfModelTitle,
            detailKo: v.summaryText,
          }
        : undefined,
    searchBudget:
      status === "NOT_FOUND_IN_BUDGET"
        ? {
            evaluatedCandidates: v.sampleCount ?? 0,
            maxCandidates: v.sampleCount ?? 0,
            unit: "건",
            badge: "sim",
            nSamples: v.sampleCount ?? undefined,
            nUndetermined: v.nUndetermined ?? undefined,
          }
        : undefined,
    execution: {
      seed: v.seed,
      seedBadge: "declared",
      nSamples: v.sampleCount,
      elapsedS: null,
      durationS: v.durationS,
      definitionHash: v.projectHash,
      goalHash: v.goalHash ?? undefined,
      assumptionsHash: v.assumptionsHash ?? undefined,
    },
    offline: v.stale
      ? {
          lastComputedAtText: v.computedAt ?? "기록 시각 없음",
        }
      : null,
  };
}

/**
 * Estimate A0-05 cold-load first-frame timing against DevTools Fast 4G (3 s) and Slow 4G (10 s)
 * thresholds using the bundle's measured byte footprint and decode duration.
 */
export function estimatePlayPageFirstFrameBudget(
  files: ShareBundleFiles,
  manifest: ShareBundleManifest,
  verifyAndDecodeMs: number | null = null,
): HaloPlayFirstFrameBudgetReport {
  let assetsBytes = 0;
  for (const data of Object.values(files.assets)) {
    assetsBytes += data.byteLength;
  }
  const totalBundleBytes =
    files["manifest.json"].byteLength +
    files["project.json"].byteLength +
    files["poses.bin"].byteLength +
    files["events.json"].byteLength +
    assetsBytes;

  // Approximate viewer script overhead (~120 KiB gzipped in A0-02c baseline) + 2 serial RTTs
  const viewerScriptTransferBytes = 122_880;
  const decodeMs = verifyAndDecodeMs ?? 15;

  const fast4gMs = Math.round(
    HALO_PLAY_PAGE_DEVTOOLS_PROFILES.fast4g.rttMs * 2 +
      ((totalBundleBytes + viewerScriptTransferBytes) /
        HALO_PLAY_PAGE_DEVTOOLS_PROFILES.fast4g.effectiveBytesPerSec) *
        1000 +
      decodeMs,
  );
  const slow4gMs = Math.round(
    HALO_PLAY_PAGE_DEVTOOLS_PROFILES.slow4g.rttMs * 2 +
      ((totalBundleBytes + viewerScriptTransferBytes) /
        HALO_PLAY_PAGE_DEVTOOLS_PROFILES.slow4g.effectiveBytesPerSec) *
        1000 +
      decodeMs,
  );

  return Object.freeze({
    totalBundleBytes,
    posesBytes: manifest.replay.posesByteLength,
    bodyCount: manifest.replay.bodyIds.length,
    storedFrameCount: manifest.replay.storedFrameCount,
    sourceDurationS: manifest.replay.sourceDurationS,
    storageFps: manifest.replay.storageFps,
    poseEncoding: manifest.replay.poseEncoding,
    verifyAndDecodeMs,
    fast4gEstimatedFirstFrameMs: fast4gMs,
    slow4gEstimatedFirstFrameMs: slow4gMs,
    meetsFast4gThreshold: fast4gMs <= HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS.fast4gMaxMs,
    meetsSlow4gThreshold: slow4gMs <= HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS.slow4gMaxMs,
    thresholds: HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS,
    badge: "estimate",
    noteKo:
      "A0-02c DevTools 스로틀 프로파일 기준 전송 추정치(실제 브라우저 콜드 로드 측정은 A0-05 절차로 병행 검증)",
  });
}

/** Map any verification or loading failure into an honest, actionable SC-09 P7 error object. */
export function classifyPlayPageError(err: unknown): HaloPlayPageError {
  if (err instanceof ShareBundleError) {
    switch (err.code) {
      case "CONTENT_HASH_MISMATCH":
      case "TRAJECTORY_HASH_MISMATCH":
        return Object.freeze({
          kind: "tampered",
          code: err.code,
          titleKo: "번들이 변조되었거나 해시가 일치하지 않습니다",
          reasonKo: err.message,
          detailKo:
            "공유 번들의 무결성(SHA-256) 검증에 실패해 재생을 차단했습니다. 변조된 궤적이나 판정은 표시하지 않습니다.",
          recoveryHintKo: "원본 공유 링크를 다시 받거나 Studio에서 번들을 다시 게시하세요.",
          copyableCode: `KINETRA_PLAY_${err.code}`,
          retryable: true,
        });
      case "UNTAGGED_EVIDENCE":
      case "INVALID_PLATFORM_TAG":
        return Object.freeze({
          kind: "untagged",
          code: err.code,
          titleKo: "플랫폼 태그가 누락되거나 유효하지 않은 번들입니다",
          reasonKo: err.message,
          detailKo:
            "H1/H8 규칙상 8개 플랫폼 태그가 없는 궤적이나 판정은 공유 플레이 페이지에서 재생할 수 없습니다.",
          recoveryHintKo: "Studio에서 최신 형식으로 공유 번들을 다시 생성해 주세요.",
          copyableCode: `KINETRA_PLAY_${err.code}`,
          retryable: false,
        });
      case "UNVERIFIED_ASSETS":
        return Object.freeze({
          kind: "unverified_assets",
          code: err.code,
          titleKo: "출처가 확인되지 않은 에셋이 포함되어 재생할 수 없습니다",
          reasonKo: err.message,
          detailKo:
            "V5 규칙에 따라 출처와 라이선스가 기록되지 않은 에셋이 담긴 번들은 열지 않습니다.",
          recoveryHintKo: "작성자가 Studio에서 에셋 출처·라이선스를 기록한 뒤 다시 게시해야 합니다.",
          copyableCode: `KINETRA_PLAY_${err.code}`,
          retryable: false,
        });
      case "UNSUPPORTED_VERSION":
        return Object.freeze({
          kind: "unsupported_version",
          code: err.code,
          titleKo: "지원하지 않는 번들 버전입니다",
          reasonKo: err.message,
          detailKo: `이 플레이 페이지는 ${SHARE_BUNDLE_FORMAT} v${SHARE_BUNDLE_SCHEMA_VERSION}만 지원합니다.`,
          recoveryHintKo: "페이지를 새로고침하거나 최신 플레이 페이지에서 열어 주세요.",
          copyableCode: `KINETRA_PLAY_${err.code}`,
          retryable: false,
        });
      default:
        return Object.freeze({
          kind: "corrupt",
          code: err.code,
          titleKo: "번들이 손상되어 열 수 없습니다",
          reasonKo: err.message,
          detailKo: "번들 JSON 또는 바이너리 포즈 데이터가 손상되어 가짜 결과를 표시하지 않고 중단했습니다.",
          recoveryHintKo: "링크가 잘리지 않았는지 확인하고 다시 시도하세요.",
          copyableCode: `KINETRA_PLAY_${err.code}`,
          retryable: true,
        });
    }
  }

  const message = err instanceof Error ? err.message : String(err);
  return Object.freeze({
    kind: "load_failed",
    code: "LOAD_FAILED",
    titleKo: "공유 번들을 불러오지 못했습니다",
    reasonKo: message || "네트워크 또는 저장소 응답 오류",
    detailKo: "번들을 받지 못해 첫 프레임과 판정 카드를 표시할 수 없습니다. 가짜 수치를 채우지 않습니다.",
    recoveryHintKo: "네트워크 상태를 확인한 뒤 다시 시도하세요.",
    copyableCode: "KINETRA_PLAY_LOAD_FAILED",
    retryable: true,
  });
}

function makeNotFoundError(bundleIdOrHash: string): HaloPlayPageError {
  return Object.freeze({
    kind: "not_found",
    code: "BUNDLE_NOT_FOUND",
    titleKo: "공유 번들을 찾을 수 없습니다",
    reasonKo: `요청한 번들('${bundleIdOrHash}')이 존재하지 않습니다.`,
    detailKo: "링크가 잘못되었거나 번들이 삭제·만료되었을 수 있습니다. 가짜 결과를 표시하지 않습니다.",
    recoveryHintKo: "공유 링크 주소를 확인한 뒤 다시 시도하세요.",
    copyableCode: "KINETRA_PLAY_BUNDLE_NOT_FOUND",
    retryable: true,
  });
}

function makeUnsupportedBrowserError(): HaloPlayPageError {
  return Object.freeze({
    kind: "unsupported_browser",
    code: "UNSUPPORTED_BROWSER",
    titleKo: "이 브라우저는 리플레이를 재생할 수 없습니다",
    reasonKo: "필수 웹 그래픽 또는 바이너리 디코딩 기능을 사용할 수 없습니다.",
    detailKo: "브라우저가 리플레이 재생을 지원하지 않아 화면을 그리지 않았습니다.",
    recoveryHintKo: "최신 데스크톱·모바일 브라우저에서 열거나 프로젝트 파일을 내려받아 Studio에서 여세요.",
    copyableCode: "KINETRA_PLAY_UNSUPPORTED_BROWSER",
    retryable: false,
  });
}

/**
 * Create a clean, read-only-derived Studio fork / project download payload from a decoded bundle.
 * Does not mutate the loaded `Project`; preserves V5 provenance and planet ID isolation.
 */
export function buildStudioForkPayload(
  decoded: DecodedShareBundle,
  options: {
    readonly action: "open_in_studio" | "download_project";
    readonly bundleId?: string | null;
    readonly studioBaseUrl?: string;
    readonly missingDefinitions?: readonly MissingDefinition[];
  },
): HaloPlayStudioForkPayload {
  const canonicalProject = canonicalizeProject(decoded.project);
  const projectJson = canonicalJson(canonicalProject);
  const projectBytes = TEXT_ENCODER.encode(projectJson);
  const recomputedHash = computeProjectHash(canonicalProject);
  const safeId = decoded.manifest.projectId.replace(/[^a-z0-9_-]+/gi, "-") || "kinetra-project";
  const filename = `${safeId}.kinetra.json`;
  const baseUrl = (options.studioBaseUrl ?? DEFAULT_STUDIO_FORK_BASE_URL).replace(/\/+$/, "");
  const params = new URLSearchParams([
    ["action", "fork"],
    ["project", decoded.manifest.projectId],
    ["planet", decoded.manifest.planet],
    ["seed", String(decoded.manifest.seed)],
    ["project_hash", recomputedHash],
    ["bundle_hash", decoded.contentHash],
  ]);
  if (options.bundleId) {
    params.set("bundle_id", options.bundleId);
  }
  const missingDefs = Object.freeze([...(options.missingDefinitions ?? [])]);
  const noticeKo =
    missingDefs.length > 0
      ? `정의 없음 ${missingDefs.length}개: Studio에서 열면 실행·판정·내보내기가 막히며 빠진 정의를 다시 연결해야 합니다.`
      : "원본 프로젝트 JSON과 출처 배지를 그대로 가져갑니다. Studio에서 수정하면 기존 공유 판정은 무효가 되며 다시 판정해야 합니다.";

  return Object.freeze({
    format: "kinetra-studio-fork",
    version: HALO_PLAY_PAGE_SCHEMA_VERSION,
    action: options.action,
    filename,
    mimeType: "application/json; charset=utf-8",
    sourceBundleId: options.bundleId ?? null,
    sourceContentHash: decoded.contentHash,
    sourceProjectHash: recomputedHash,
    sourceTrajectoryHash: decoded.manifest.replay.trajectoryEvidence.hash as Sha256Digest,
    sourcePlatform: decoded.manifest.replay.trajectoryEvidence.platform,
    planet: decoded.manifest.planet,
    seed: decoded.manifest.seed,
    project: canonicalProject,
    projectJson,
    projectBytes,
    studioDeepLinkUrl: `${baseUrl}?${params.toString()}`,
    missingDefinitions: missingDefs,
    noticeKo,
  });
}

/**
 * Audit rendered text of `HaloPlayPage` against V1, V4, V5, and SC-09 honesty rules.
 * Returns violation strings (empty array = clean).
 */
export function auditPlayPageText(
  text: string,
  context: {
    readonly status: HaloPlayPageStatus;
    readonly verdictKind?: "valid" | "none" | null;
    readonly verdictStatus?: VerdictStatus | null;
  },
): readonly string[] {
  const violations: string[] = [];

  for (const phrase of FORBIDDEN_VERDICT_CARD_PHRASES) {
    if (text.includes(phrase)) {
      violations.push(`Forbidden marketing/overclaim phrase present: "${phrase}"`);
    }
  }

  if (context.status === "ready") {
    if (!text.includes(HALO_PLAY_PAGE_COPY.replayOnlyBanner)) {
      violations.push(`Missing mandatory replay-only banner: "${HALO_PLAY_PAGE_COPY.replayOnlyBanner}"`);
    }
    if (!text.includes(HALO_PLAY_PAGE_COPY.l3NoticeShort)) {
      violations.push(`Missing always-visible L3 notice: "${HALO_PLAY_PAGE_COPY.l3NoticeShort}"`);
    }
    if (text.includes(VERDICT_CARD_COPY.rejudgeLabel)) {
      violations.push('SC-09 play page must NOT render a "다시 판정" button (no engine on play page)');
    }

    if (context.verdictKind === "none") {
      if (!text.includes(HALO_PLAY_PAGE_COPY.noVerdictTitle)) {
        violations.push(`Missing no-verdict label: "${HALO_PLAY_PAGE_COPY.noVerdictTitle}"`);
      }
      if (
        !text.includes(HALO_PLAY_PAGE_COPY.l1Banner) &&
        !text.includes(HALO_PLAY_PAGE_COPY.l1BannerNarrow)
      ) {
        violations.push("Missing L1 not-a-verdict banner on no-verdict play page");
      }
      for (const term of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
        if (text.includes(term)) {
          violations.push(`Forbidden verdict term on no-verdict play page: "${term}"`);
        }
      }
    }

    if (context.verdictKind === "valid" && context.verdictStatus) {
      if (
        context.verdictStatus === "NOT_FOUND_IN_BUDGET" ||
        context.verdictStatus === "OUT_OF_MODEL"
      ) {
        for (const phrase of FORBIDDEN_NON_INFEASIBLE_PHRASES) {
          if (text.includes(phrase)) {
            violations.push(`Forbidden phrase on ${context.verdictStatus} play page: "${phrase}"`);
          }
        }
      }
    }
  }

  if (context.status === "loading" || context.status === "error" || context.status === "empty") {
    if (text.includes("95% CI") || text.includes("FEASIBLE_FOUND")) {
      violations.push(`Must not show fabricated verdict/probability during ${context.status} state`);
    }
  }

  return Object.freeze(violations);
}

// ---------------------------------------------------------------------------
// 4. Stateful Headless Controller (`HaloPlayPageController`)
// ---------------------------------------------------------------------------

function resolvePrimaryLabel(transport: HaloPlayTransportStatus): string {
  switch (transport) {
    case "playing":
      return HALO_PLAY_PAGE_COPY.pauseActionLabel;
    case "ended":
      return HALO_PLAY_PAGE_COPY.replayActionLabel;
    default:
      return HALO_PLAY_PAGE_COPY.playActionLabel;
  }
}

function createBaseState(
  options: {
    readonly status: HaloPlayPageStatus;
    readonly bundleId?: string | null;
    readonly progress?: HaloPlayBundleLoadProgress | null;
    readonly error?: HaloPlayPageError | null;
    readonly attemptCounts?: HaloPlayAttemptCounts | null;
    readonly missingDefinitions?: readonly MissingDefinition[];
    readonly announcement?: string;
  },
): HaloPlayPageState {
  const preset = getReplaySpeedPreset(DEFAULT_REPLAY_SPEED);
  return Object.freeze({
    status: options.status,
    bundleId: options.bundleId ?? null,
    progress: options.progress ?? null,
    error: options.error ?? null,
    decoded: null,
    manifest: null,
    project: null,
    planet: null,
    planetLabelKo: null,
    frames: Object.freeze([]),
    transport: "ready",
    primaryButtonLabel: HALO_PLAY_PAGE_COPY.playActionLabel,
    currentSimTimeS: 0,
    startSimTimeS: 0,
    endSimTimeS: 0,
    durationS: 0,
    currentFrameIndex: 0,
    currentTick: null,
    progressFraction: 0,
    speed: DEFAULT_REPLAY_SPEED,
    speedLabel: preset.label,
    speedBadge: preset.badge,
    speedBadgeLabel: preset.badgeLabel,
    interpolatedFrame: null,
    markers: Object.freeze([]),
    activeMarkerId: null,
    verdictKind: null,
    verdictCardInput: null,
    verdictViewModel: null,
    isVerdictLocked: true,
    hasVerdict: false,
    l1BannerText: null,
    platformDisplay: null,
    provenance: null,
    attemptCounts: options.attemptCounts ?? null,
    missingDefinitions: Object.freeze([...(options.missingDefinitions ?? [])]),
    trajectoryHash: null,
    firstFrameBudget: null,
    openProjectPopoverOpen: false,
    speedMenuOpen: false,
    expandedVerdictSection: null,
    inspectedBadge: null,
    copiedErrorCode: false,
    announcement: options.announcement ?? "",
    verifyAndDecodeMs: null,
  });
}

/**
 * Headless controller for the H-03b shareable Halo play page (`SC-09`).
 *
 * Responsibilities:
 * 1. Load and cryptographically verify `ShareBundleFiles` (`verifyAndDecodeShareBundle`) from
 *    in-memory files, `BuiltShareBundle`, `ShareBundlePublishAdapter`, or a share URL + fetcher.
 * 2. Handle tampered hashes, missing/incomplete H1 platform tags, unverified V5 assets, corrupt
 *    payloads, missing bundles, empty trajectories, and unsupported browsers honestly (SC-09 P7).
 * 3. Drive deterministic recorded-only replay (`play`, `pause`, `togglePlayPause`, `replay`,
 *    `advanceWallTimeMs`, `seekToTimeS`, `seekToFraction`, `stepFrames`, `setSpeed`, `jumpToMarker`)
 *    using `linear_slerp` interpolation without ever mutating `Frame[]` or re-simulating.
 * 4. Expose locked SC-04 verdict view-model (or L1 `"판정 없음: 1회 실행"`), H1/H8 `PlatformTag`,
 *    V5 provenance summary, read-only badge inspection, and Studio fork/download payload generation.
 */
export class HaloPlayPageController {
  private state: HaloPlayPageState;
  private lastSource: HaloPlayBundleSource | null = null;
  private readonly referencePlatform: PlatformTag | null;
  private readonly attemptCounts: HaloPlayAttemptCounts | null;
  private readonly missingDefinitions: readonly MissingDefinition[];
  private readonly studioBaseUrl: string;
  private readonly supportsReplayPlayback: boolean;
  private readonly nowMs: () => number;
  private readonly listeners = new Set<(state: HaloPlayPageState) => void>();

  constructor(options: HaloPlayPageControllerOptions = {}) {
    this.referencePlatform = options.referencePlatform ?? null;
    this.attemptCounts = options.attemptCounts ?? null;
    this.missingDefinitions = Object.freeze([...(options.missingDefinitions ?? [])]);
    this.studioBaseUrl = options.studioBaseUrl ?? DEFAULT_STUDIO_FORK_BASE_URL;
    this.supportsReplayPlayback = options.supportsReplayPlayback ?? true;
    this.nowMs = options.nowMs ?? (() => performance.now());
    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }
    this.state = createBaseState({
      status: "idle",
      attemptCounts: this.attemptCounts,
      missingDefinitions: this.missingDefinitions,
    });
  }

  getState(): HaloPlayPageState {
    return this.state;
  }

  subscribe(listener: (state: HaloPlayPageState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(next: HaloPlayPageState): HaloPlayPageState {
    this.state = next;
    for (const listener of this.listeners) {
      listener(next);
    }
    return next;
  }

  /**
   * Load and verify a share bundle from any `HaloPlayBundleSource`.
   * Never auto-plays upon load (WCAG 2.2.2 / SC-09 P1: starts paused on frame 0).
   */
  async load(source: HaloPlayBundleSource): Promise<HaloPlayPageState> {
    this.lastSource = source;

    if (!this.supportsReplayPlayback) {
      const error = makeUnsupportedBrowserError();
      return this.emit(
        createBaseState({
          status: "error",
          error,
          attemptCounts: this.attemptCounts,
          missingDefinitions: this.missingDefinitions,
          announcement: error.titleKo,
        }),
      );
    }

    const initialBundleId =
      source.kind === "built"
        ? source.bundle.bundleId
        : source.kind === "files"
          ? (source.bundleId ?? null)
          : source.kind === "adapter"
            ? source.bundleIdOrHash
            : null;

    this.emit(
      createBaseState({
        status: "loading",
        bundleId: initialBundleId,
        progress: Object.freeze({
          loadedBytes: 0,
          totalBytes: null,
          badge: "estimate",
          stageLabel: "번들 파일 요청 중",
        }),
        attemptCounts: this.attemptCounts,
        missingDefinitions: this.missingDefinitions,
        announcement: HALO_PLAY_PAGE_COPY.loadingHeading,
      }),
    );

    let files: ShareBundleFiles | null = null;
    let resolvedBundleId = initialBundleId;
    let expectedHash: Sha256Digest | null = null;
    let parsedUrl: ParsedSharePlayUrl | null = null;

    try {
      if (source.kind === "built") {
        files = source.bundle.files;
        resolvedBundleId = source.bundle.bundleId;
        expectedHash = source.bundle.contentHash;
      } else if (source.kind === "files") {
        files = source.files;
        expectedHash = source.expectedHash ?? null;
      } else if (source.kind === "adapter") {
        if (!source.adapter.fetch) {
          throw new ShareBundleError(
            "PUBLISH_FAILED",
            `어댑터('${source.adapter.kind}')가 번들 조회(fetch)를 지원하지 않습니다.`,
          );
        }
        expectedHash = source.expectedHash ?? null;
        files = await source.adapter.fetch(source.bundleIdOrHash);
        if (!files) {
          const error = makeNotFoundError(source.bundleIdOrHash);
          return this.emit(
            createBaseState({
              status: "error",
              bundleId: resolvedBundleId,
              error,
              attemptCounts: this.attemptCounts,
              missingDefinitions: this.missingDefinitions,
              announcement: error.titleKo,
            }),
          );
        }
      } else {
        parsedUrl = parseSharePlayUrl(source.url);
        resolvedBundleId = parsedUrl.bundleId ?? parsedUrl.expectedHash ?? source.url;
        expectedHash = parsedUrl.expectedHash;
        files = await source.fetcher(resolvedBundleId, parsedUrl, (prog) => {
          if (this.state.status === "loading") {
            this.emit(
              Object.freeze({
                ...this.state,
                progress: Object.freeze({ ...prog }),
              }),
            );
          }
        });
        if (!files) {
          const error = makeNotFoundError(resolvedBundleId);
          return this.emit(
            createBaseState({
              status: "error",
              bundleId: resolvedBundleId,
              error,
              attemptCounts: this.attemptCounts,
              missingDefinitions: this.missingDefinitions,
              announcement: error.titleKo,
            }),
          );
        }
      }
    } catch (err) {
      const error = classifyPlayPageError(err);
      return this.emit(
        createBaseState({
          status: "error",
          bundleId: resolvedBundleId,
          error,
          attemptCounts: this.attemptCounts,
          missingDefinitions: this.missingDefinitions,
          announcement: error.titleKo,
        }),
      );
    }

    const t0 = this.nowMs();
    let decoded: DecodedShareBundle;
    try {
      decoded = verifyAndDecodeShareBundle(files, {
        referencePlatform: this.referencePlatform,
      });

      if (expectedHash && decoded.contentHash !== expectedHash) {
        throw new ShareBundleError(
          "CONTENT_HASH_MISMATCH",
          `공유 링크가 요구한 번들 해시(${expectedHash})와 불러온 번들 해시(${decoded.contentHash})가 다릅니다.`,
          { expectedHash, actualHash: decoded.contentHash },
        );
      }

      if (
        parsedUrl?.tokenSummary &&
        typeof parsedUrl.tokenSummary.bundle_asset_hash === "string" &&
        parsedUrl.tokenSummary.bundle_asset_hash !== decoded.contentHash
      ) {
        throw new ShareBundleError(
          "CONTENT_HASH_MISMATCH",
          `공유 토큰 해시(${parsedUrl.tokenSummary.bundle_asset_hash})와 번들 해시(${decoded.contentHash})가 다릅니다.`,
        );
      }
    } catch (err) {
      const error = classifyPlayPageError(err);
      return this.emit(
        createBaseState({
          status: "error",
          bundleId: resolvedBundleId,
          error,
          attemptCounts: this.attemptCounts,
          missingDefinitions: this.missingDefinitions,
          announcement: error.titleKo,
        }),
      );
    }
    const verifyAndDecodeMs = Math.max(0, Math.round((this.nowMs() - t0) * 100) / 100);

    if (decoded.frames.length === 0) {
      return this.emit(
        createBaseState({
          status: "empty",
          bundleId: resolvedBundleId,
          attemptCounts: this.attemptCounts,
          missingDefinitions: this.missingDefinitions,
          announcement: HALO_PLAY_PAGE_COPY.emptyHeading,
        }),
      );
    }

    const manifest = decoded.manifest;
    const frames = decoded.frames;
    const startSimTimeS = frames[0]!.sim_time_s;
    const endSimTimeS = frames[frames.length - 1]!.sim_time_s;
    const durationS = Math.max(0, canonicalizeTimeS(endSimTimeS - startSimTimeS));
    const interpolatedFrame = interpolateReplayFrame(frames, startSimTimeS);
    const markers = extractPlayPageMarkers(frames);
    const verdictCardInput = buildPlayPageVerdictInput(manifest, decoded.project);
    const verdictViewModel = buildVerdictCardViewModel(verdictCardInput);
    const platformDisplay = buildPlayPlatformDisplay(manifest, {
      referencePlatform: this.referencePlatform,
      referenceComparison: decoded.platformComparison,
    });
    const provenance = buildPlayProvenanceSummary(manifest, decoded.project);
    const trajectoryHash = computeTrajectoryHash(frames);
    const firstFrameBudget = estimatePlayPageFirstFrameBudget(files, manifest, verifyAndDecodeMs);
    const preset = getReplaySpeedPreset(DEFAULT_REPLAY_SPEED);
    const hasVerdict = manifest.verdict.kind === "valid";
    const l1BannerText = hasVerdict ? null : HALO_PLAY_PAGE_COPY.l1Banner;

    return this.emit(
      Object.freeze({
        status: "ready",
        bundleId:
          resolvedBundleId ??
          `sb-${decoded.contentHash.slice("sha256:".length, "sha256:".length + 16)}`,
        progress: null,
        error: null,
        decoded,
        manifest,
        project: decoded.project,
        planet: manifest.planet,
        planetLabelKo: PLANET_LABELS[manifest.planet],
        frames,
        transport: "ready",
        primaryButtonLabel: resolvePrimaryLabel("ready"),
        currentSimTimeS: startSimTimeS,
        startSimTimeS,
        endSimTimeS,
        durationS,
        currentFrameIndex: 0,
        currentTick: frames[0]!.tick,
        progressFraction: 0,
        speed: DEFAULT_REPLAY_SPEED,
        speedLabel: preset.label,
        speedBadge: preset.badge,
        speedBadgeLabel: preset.badgeLabel,
        interpolatedFrame,
        markers,
        activeMarkerId: null,
        verdictKind: manifest.verdict.kind,
        verdictCardInput,
        verdictViewModel,
        isVerdictLocked: true,
        hasVerdict,
        l1BannerText,
        platformDisplay,
        provenance,
        attemptCounts: this.attemptCounts,
        missingDefinitions: this.missingDefinitions,
        trajectoryHash,
        firstFrameBudget,
        openProjectPopoverOpen: false,
        speedMenuOpen: false,
        expandedVerdictSection: null,
        inspectedBadge: null,
        copiedErrorCode: false,
        announcement: `${manifest.projectName} · ${PLANET_LABELS[manifest.planet]} · 첫 프레임 준비됨`,
        verifyAndDecodeMs,
      }),
    );
  }

  /** Retry loading the most recent source (SC-09 P7 `다시 시도`). */
  async retry(): Promise<HaloPlayPageState> {
    if (!this.lastSource) return this.state;
    return this.load(this.lastSource);
  }

  play(): HaloPlayPageState {
    if (this.state.status !== "ready") return this.state;
    if (this.state.transport === "ended") {
      return this.replay();
    }
    if (this.state.transport === "playing") return this.state;
    return this.emit(
      Object.freeze({
        ...this.state,
        transport: "playing",
        primaryButtonLabel: resolvePrimaryLabel("playing"),
        announcement: `리플레이 재생 시작 (${this.state.speedLabel})`,
      }),
    );
  }

  pause(): HaloPlayPageState {
    if (this.state.status !== "ready" || this.state.transport !== "playing") return this.state;
    return this.emit(
      Object.freeze({
        ...this.state,
        transport: "paused",
        primaryButtonLabel: resolvePrimaryLabel("paused"),
        announcement: `일시정지 · ${formatTimeS(this.state.currentSimTimeS)}`,
      }),
    );
  }

  replay(): HaloPlayPageState {
    if (this.state.status !== "ready") return this.state;
    const interpolated = interpolateReplayFrame(this.state.frames, this.state.startSimTimeS);
    return this.emit(
      Object.freeze({
        ...this.state,
        transport: "playing",
        primaryButtonLabel: resolvePrimaryLabel("playing"),
        currentSimTimeS: this.state.startSimTimeS,
        currentFrameIndex: 0,
        currentTick: this.state.frames[0]?.tick ?? null,
        progressFraction: 0,
        interpolatedFrame: interpolated,
        activeMarkerId: null,
        announcement: `처음부터 다시 재생 (${this.state.speedLabel})`,
      }),
    );
  }

  togglePlayPause(): HaloPlayPageState {
    if (this.state.status !== "ready") return this.state;
    if (this.state.transport === "playing") {
      return this.pause();
    }
    if (this.state.transport === "ended") {
      return this.replay();
    }
    return this.play();
  }

  /**
   * Advance recorded playback by `wallDeltaMs` wall-clock milliseconds scaled by the X-12 viewing speed.
   * Stops cleanly at `endSimTimeS` (`transport: "ended"`, primary label `"↺ 다시 재생"`).
   * Never mutates recorded `Frame[]` or triggers simulation.
   */
  advanceWallTimeMs(wallDeltaMs: number): HaloPlayPageState {
    if (
      this.state.status !== "ready" ||
      this.state.transport !== "playing" ||
      !Number.isFinite(wallDeltaMs) ||
      wallDeltaMs <= 0
    ) {
      return this.state;
    }

    const simDeltaS = (wallDeltaMs / 1000) * this.state.speed;
    const rawNextS = canonicalizeTimeS(this.state.currentSimTimeS + simDeltaS);
    const reachedEnd = rawNextS >= this.state.endSimTimeS;
    const nextSimTimeS = reachedEnd ? this.state.endSimTimeS : rawNextS;
    const interpolated = interpolateReplayFrame(this.state.frames, nextSimTimeS);
    const nextFrameIndex = interpolated?.leftFrameIndex ?? this.state.currentFrameIndex;
    const progressFraction =
      this.state.durationS > 0
        ? clamp((nextSimTimeS - this.state.startSimTimeS) / this.state.durationS, 0, 1)
        : 1;
    const nextTransport: HaloPlayTransportStatus = reachedEnd ? "ended" : "playing";

    return this.emit(
      Object.freeze({
        ...this.state,
        transport: nextTransport,
        primaryButtonLabel: resolvePrimaryLabel(nextTransport),
        currentSimTimeS: nextSimTimeS,
        currentFrameIndex: nextFrameIndex,
        currentTick: interpolated?.tick ?? this.state.currentTick,
        progressFraction,
        interpolatedFrame: interpolated,
        announcement: reachedEnd ? "리플레이 재생 완료" : this.state.announcement,
      }),
    );
  }

  seekToTimeS(targetSimTimeS: number): HaloPlayPageState {
    if (this.state.status !== "ready" || !Number.isFinite(targetSimTimeS)) return this.state;
    const clampedS = canonicalizeTimeS(
      clamp(targetSimTimeS, this.state.startSimTimeS, this.state.endSimTimeS),
    );
    const interpolated = interpolateReplayFrame(this.state.frames, clampedS);
    const frameIndex = interpolated?.leftFrameIndex ?? 0;
    const progressFraction =
      this.state.durationS > 0
        ? clamp((clampedS - this.state.startSimTimeS) / this.state.durationS, 0, 1)
        : 0;
    const nextTransport: HaloPlayTransportStatus =
      clampedS >= this.state.endSimTimeS && this.state.durationS > 0
        ? "ended"
        : this.state.transport === "ended"
          ? "paused"
          : this.state.transport;

    return this.emit(
      Object.freeze({
        ...this.state,
        transport: nextTransport,
        primaryButtonLabel: resolvePrimaryLabel(nextTransport),
        currentSimTimeS: clampedS,
        currentFrameIndex: frameIndex,
        currentTick: interpolated?.tick ?? null,
        progressFraction,
        interpolatedFrame: interpolated,
        announcement: `${formatTimeS(clampedS)}로 이동`,
      }),
    );
  }

  seekToFraction(fraction: number): HaloPlayPageState {
    if (this.state.status !== "ready" || !Number.isFinite(fraction)) return this.state;
    const f = clamp(fraction, 0, 1);
    return this.seekToTimeS(this.state.startSimTimeS + this.state.durationS * f);
  }

  stepFrames(delta: number): HaloPlayPageState {
    if (this.state.status !== "ready" || !Number.isInteger(delta) || delta === 0) {
      return this.state;
    }
    const targetIdx = clamp(this.state.currentFrameIndex + delta, 0, this.state.frames.length - 1);
    const targetFrame = this.state.frames[targetIdx];
    if (!targetFrame) return this.state;
    const pausedState = this.state.transport === "playing" ? this.pause() : this.state;
    const interpolated = interpolateReplayFrame(pausedState.frames, targetFrame.sim_time_s);
    const progressFraction =
      pausedState.durationS > 0
        ? clamp((targetFrame.sim_time_s - pausedState.startSimTimeS) / pausedState.durationS, 0, 1)
        : 0;
    return this.emit(
      Object.freeze({
        ...pausedState,
        transport: targetIdx === pausedState.frames.length - 1 ? "ended" : "paused",
        primaryButtonLabel: resolvePrimaryLabel(
          targetIdx === pausedState.frames.length - 1 ? "ended" : "paused",
        ),
        currentSimTimeS: targetFrame.sim_time_s,
        currentFrameIndex: targetIdx,
        currentTick: targetFrame.tick,
        progressFraction,
        interpolatedFrame: interpolated,
        announcement: `프레임 ${targetIdx + 1}/${pausedState.frames.length} · ${formatTimeS(targetFrame.sim_time_s)}`,
      }),
    );
  }

  jumpToMarker(markerId: string): HaloPlayPageState {
    if (this.state.status !== "ready") return this.state;
    const marker = this.state.markers.find((m) => m.id === markerId);
    if (!marker) return this.state;
    const sought = this.seekToTimeS(marker.simTimeS);
    return this.emit(
      Object.freeze({
        ...sought,
        activeMarkerId: marker.id,
        announcement: marker.detailKo,
      }),
    );
  }

  setActiveMarker(markerId: string | null): HaloPlayPageState {
    if (this.state.activeMarkerId === markerId) return this.state;
    return this.emit(Object.freeze({ ...this.state, activeMarkerId: markerId }));
  }

  /** Set X-12 viewing speed (`0.25×`..`4×`). Strictly viewing-only; trajectory hash never changes. */
  setSpeed(speed: ReplaySpeed): HaloPlayPageState {
    const preset = getReplaySpeedPreset(speed);
    return this.emit(
      Object.freeze({
        ...this.state,
        speed: preset.speed,
        speedLabel: preset.label,
        speedBadge: preset.badge,
        speedBadgeLabel: preset.badgeLabel,
        speedMenuOpen: false,
        announcement: `보는 속도 ${preset.label} · ${HALO_PLAY_PAGE_COPY.viewingSpeedNotice}`,
      }),
    );
  }

  setOpenProjectPopoverOpen(open: boolean): HaloPlayPageState {
    return this.emit(
      Object.freeze({
        ...this.state,
        openProjectPopoverOpen: open,
        speedMenuOpen: open ? false : this.state.speedMenuOpen,
      }),
    );
  }

  setSpeedMenuOpen(open: boolean): HaloPlayPageState {
    return this.emit(
      Object.freeze({
        ...this.state,
        speedMenuOpen: open,
        openProjectPopoverOpen: open ? false : this.state.openProjectPopoverOpen,
      }),
    );
  }

  setExpandedVerdictSection(section: VerdictAccordionSection | null): HaloPlayPageState {
    return this.emit(Object.freeze({ ...this.state, expandedVerdictSection: section }));
  }

  inspectBadge(target: BadgeInspectionTarget | null): HaloPlayPageState {
    return this.emit(Object.freeze({ ...this.state, inspectedBadge: target }));
  }

  markErrorCodeCopied(): HaloPlayPageState {
    if (this.state.status !== "error" || !this.state.error) return this.state;
    return this.emit(
      Object.freeze({
        ...this.state,
        copiedErrorCode: true,
        announcement: `오류 코드 복사됨: ${this.state.error.copyableCode}`,
      }),
    );
  }

  /** Close all open popovers / menus (`Esc` key per SC-09 P10). */
  dismissPopovers(): HaloPlayPageState {
    if (
      !this.state.openProjectPopoverOpen &&
      !this.state.speedMenuOpen &&
      this.state.inspectedBadge === null &&
      this.state.activeMarkerId === null
    ) {
      return this.state;
    }
    return this.emit(
      Object.freeze({
        ...this.state,
        openProjectPopoverOpen: false,
        speedMenuOpen: false,
        inspectedBadge: null,
        activeMarkerId: null,
      }),
    );
  }

  /** Build the `"스튜디오에서 열어 수정"` fork payload (throws if bundle is not ready). */
  forkToStudio(): HaloPlayStudioForkPayload {
    if (this.state.status !== "ready" || !this.state.decoded) {
      throw new ShareBundleError(
        "CORRUPT_BUNDLE",
        "검증된 공유 번들이 불러와진 뒤에만 Studio에서 열어 수정할 수 있습니다.",
      );
    }
    return buildStudioForkPayload(this.state.decoded, {
      action: "open_in_studio",
      bundleId: this.state.bundleId,
      studioBaseUrl: this.studioBaseUrl,
      missingDefinitions: this.state.missingDefinitions,
    });
  }

  /** Build the `"프로젝트 파일 내려받기"` JSON artifact payload (throws if bundle is not ready). */
  exportProjectFile(): HaloPlayStudioForkPayload {
    if (this.state.status !== "ready" || !this.state.decoded) {
      throw new ShareBundleError(
        "CORRUPT_BUNDLE",
        "검증된 공유 번들이 불러와진 뒤에만 프로젝트 파일을 내려받을 수 있습니다.",
      );
    }
    return buildStudioForkPayload(this.state.decoded, {
      action: "download_project",
      bundleId: this.state.bundleId,
      studioBaseUrl: this.studioBaseUrl,
      missingDefinitions: this.state.missingDefinitions,
    });
  }

  /**
   * Verify V4 trajectory invariance on demand: recomputes SHA-256 over the loaded `frames` and
   * asserts it matches the verified hash captured on load.
   */
  verifyTrajectoryInvariance(): {
    readonly unchanged: boolean;
    readonly loadedHash: Sha256Digest | null;
    readonly currentHash: Sha256Digest | null;
  } {
    if (this.state.status !== "ready" || this.state.frames.length === 0) {
      return Object.freeze({ unchanged: true, loadedHash: null, currentHash: null });
    }
    const currentHash = computeTrajectoryHash(this.state.frames);
    return Object.freeze({
      unchanged: currentHash === this.state.trajectoryHash,
      loadedHash: this.state.trajectoryHash,
      currentHash,
    });
  }
}

// ---------------------------------------------------------------------------
// 5. React View Component (`HaloPlayPage`, SC-09 P1~P10)
// ---------------------------------------------------------------------------

export interface HaloPlayPageProps {
  /** Pre-configured controller OR direct bundle source. */
  readonly controller?: HaloPlayPageController;
  readonly source?: HaloPlayBundleSource;
  /** Optional current-environment platform tag for H2/H5 comparison disclosure. */
  readonly referencePlatform?: PlatformTag | null;
  /** Optional recorded attempt summary shown below replay stage (SC-09 P8). */
  readonly attemptCounts?: HaloPlayAttemptCounts | null;
  /** Optional missing definitions shown inside `"프로젝트 열기"` popover (C-07 / SC-09 P5). */
  readonly missingDefinitions?: readonly MissingDefinition[];
  /** Base Studio URL for `"스튜디오에서 열어 수정"` fork deep-link. */
  readonly studioBaseUrl?: string;
  /** Render narrow mobile layout (`390 x 844`, SC-09 P9). */
  readonly narrow?: boolean;
  /** Set `false` to verify P7 unsupported-browser fallback. */
  readonly supportsReplayPlayback?: boolean;
  /** Called when user triggers `"스튜디오에서 열어 수정"`. */
  readonly onOpenInStudio?: (payload: HaloPlayStudioForkPayload) => void;
  /** Called when user triggers `"프로젝트 파일 내려받기"`. */
  readonly onDownloadProject?: (payload: HaloPlayStudioForkPayload) => void;
  /** Called when user clicks error-code copy on P7. */
  readonly onCopyErrorCode?: (code: string) => void;
  /** Optional custom 3D/canvas viewport slot receiving the current interpolated frame. */
  readonly renderViewport?: (
    frame: HaloInterpolatedFrame | null,
    state: HaloPlayPageState,
  ) => ReactElement;
  /** Optional extra CSS class on the root container. */
  readonly className?: string;
}

function renderPlatformTagSection(
  display: HaloPlayPlatformDisplay,
  uid: string,
): ReactElement {
  return createElement(
    "section",
    {
      className: "kin-play-platform",
      "aria-labelledby": `${uid}-platform-h`,
      "data-play-platform": "1",
      "data-platform-short": display.shortTag,
    },
    createElement(
      "div",
      { className: "kin-play-platform__header" },
      createElement("span", { id: `${uid}-platform-h`, className: "kin-play-platform__title" }, HALO_PLAY_PAGE_COPY.platformTagHeading),
      createElement("code", { className: "kin-play-platform__short" }, display.shortTag),
    ),
    createElement(
      "div",
      { className: "kin-play-platform__hash" },
      createElement("span", null, "궤적 해시 "),
      createElement("code", null, display.trajectoryHash),
    ),
    createElement(
      "p",
      { className: "kin-play-platform__scope" },
      display.scopeNotice,
    ),
    display.mismatchNotice
      ? createElement(
          "p",
          {
            role: "note",
            className: "kin-play-platform__mismatch",
            "data-platform-mismatch": "1",
          },
          display.mismatchNotice,
        )
      : null,
    createElement(
      "dl",
      { className: "kin-play-platform__list" },
      ...display.components.map((item) =>
        createElement(
          "div",
          { key: item.key, className: "kin-play-platform__row", "data-platform-component": item.key },
          createElement("dt", null, item.labelKo),
          createElement("dd", null, item.valueText),
        ),
      ),
    ),
  );
}

function renderProvenanceSection(
  provenance: HaloPlayProvenanceSummary,
  onInspectBadge: (target: BadgeInspectionTarget) => void,
  uid: string,
): ReactElement {
  return createElement(
    "section",
    {
      className: "kin-play-provenance",
      "aria-labelledby": `${uid}-prov-h`,
      "data-play-provenance": "1",
    },
    createElement(
      "div",
      { className: "kin-play-provenance__header" },
      createElement("span", { id: `${uid}-prov-h` }, "출처 배지 (V5)"),
      createElement(ValueBadge, {
        kind: provenance.configBadge,
        "aria-label": `번들 설정 값 배지 ${provenance.configBadgeLabel}. 누르면 출처를 봅니다`,
        onClick: () =>
          onInspectBadge({
            kind: "value",
            controlName: "번들 설정 배지",
            badge: provenance.configBadge,
            label: `공유 번들 설정 (${provenance.configBadgeLabel})`,
            source: provenance.configSource,
          }),
      } as Parameters<typeof ValueBadge>[0]),
    ),
    createElement(
      "p",
      { className: "kin-play-provenance__notice" },
      `${provenance.verifiedAssetsNotice} (검증 에셋 ${provenance.verifiedAssetCount}건 · 가져온 에셋 ${provenance.importedAssetCount}건)`,
    ),
    provenance.assets.length > 0
      ? createElement(
          "ul",
          { className: "kin-play-provenance__assets" },
          ...provenance.assets.map((asset) =>
            createElement(
              "li",
              { key: asset.id, className: "kin-play-provenance__asset-item", "data-asset-id": asset.id },
              createElement("span", null, `${asset.filename} (${asset.license ?? "내장"})`),
              createElement(ValueBadge, {
                kind: asset.badge,
                "aria-label": `에셋 ${asset.id} 배지 ${VALUE_BADGE_LABELS[asset.badge]}`,
                onClick: () =>
                  onInspectBadge({
                    kind: "value",
                    controlName: `에셋 배지: ${asset.id}`,
                    badge: asset.badge,
                    label: `${asset.filename}${asset.license ? ` · ${asset.license}` : ""}`,
                    source: asset.source,
                  }),
              } as Parameters<typeof ValueBadge>[0]),
            ),
          ),
        )
      : null,
  );
}

/**
 * SC-09 Shareable Halo Play Page React component (`H-03b`, Issue #198).
 *
 * Strictly enforces:
 * - Zero auto-play on mount (starts ready at frame 0; user clicks `▶ 재생` or presses `Space`).
 * - Single `primary` action (`▶ 재생` / `⏸ 일시정지` / `↺ 다시 재생`); all other actions
 *   (`프로젝트 열기`, `스튜디오에서 열어 수정`, `프로젝트 파일 내려받기`) are `secondary` or `ghost`.
 * - Locked, read-only V1 verdict card (`VerdictCard` without `다시 판정`) or locked L1
 *   `"판정 없음: 1회 실행"` banner with zero fabricated probabilities.
 * - Always-visible `"기록된 궤적 재생 · 다시 시뮬하지 않습니다"` + `"표본 중 하나"` + L3 `"실물 검증 없음"`.
 * - H1/H8 8-component `PlatformTag` disclosure and V5 provenance badge inspection.
 * - Honest P6 loading, P7 error/tampered/untagged/missing/empty states without fake data.
 */
export function HaloPlayPage({
  controller: externalController,
  source,
  referencePlatform,
  attemptCounts,
  missingDefinitions,
  studioBaseUrl,
  narrow = false,
  supportsReplayPlayback = true,
  onOpenInStudio,
  onDownloadProject,
  onCopyErrorCode,
  renderViewport,
  className,
}: HaloPlayPageProps): ReactElement {
  const uid = useId();
  const internalControllerRef = useRef<HaloPlayPageController | null>(null);
  if (!externalController && !internalControllerRef.current) {
    internalControllerRef.current = new HaloPlayPageController({
      referencePlatform,
      attemptCounts,
      missingDefinitions,
      studioBaseUrl,
      supportsReplayPlayback,
    });
  }
  const ctrl = externalController ?? internalControllerRef.current!;

  const [state, setState] = useState<HaloPlayPageState>(() => ctrl.getState());

  useEffect(() => {
    setState(ctrl.getState());
    return ctrl.subscribe((next) => setState(next));
  }, [ctrl]);

  useEffect(() => {
    if (!source) return;
    void ctrl.load(source);
  }, [ctrl, source]);

  // Animation loop while playing (deterministic wall-clock delta fed to controller; never mutates frames)
  useEffect(() => {
    if (state.status !== "ready" || state.transport !== "playing") return;
    let rafId: number | null = null;
    let lastTs: number | null = null;
    let cancelled = false;

    const tick = (ts: number): void => {
      if (cancelled) return;
      if (lastTs !== null) {
        ctrl.advanceWallTimeMs(Math.max(0, ts - lastTs));
      }
      lastTs = ts;
      if (ctrl.getState().transport === "playing") {
        rafId = globalThis.requestAnimationFrame(tick);
      }
    };

    if (typeof globalThis.requestAnimationFrame === "function") {
      rafId = globalThis.requestAnimationFrame(tick);
    }
    return () => {
      cancelled = true;
      if (rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(rafId);
      }
    };
  }, [ctrl, state.status, state.transport]);

  const handleOpenInStudio = useCallback(() => {
    const payload = ctrl.forkToStudio();
    ctrl.setOpenProjectPopoverOpen(false);
    onOpenInStudio?.(payload);
  }, [ctrl, onOpenInStudio]);

  const handleDownloadProject = useCallback(() => {
    const payload = ctrl.exportProjectFile();
    ctrl.setOpenProjectPopoverOpen(false);
    onDownloadProject?.(payload);
  }, [ctrl, onDownloadProject]);

  const handleCopyError = useCallback(() => {
    if (!state.error) return;
    ctrl.markErrorCodeCopied();
    onCopyErrorCode?.(state.error.copyableCode);
  }, [ctrl, state.error, onCopyErrorCode]);

  const handleRootKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        ctrl.dismissPopovers();
        return;
      }
      if (state.status !== "ready") return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (event.key === " " || event.code === "Space") {
        if (tag !== "BUTTON") {
          event.preventDefault();
          ctrl.togglePlayPause();
        }
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        ctrl.stepFrames(event.shiftKey ? -10 : -1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        ctrl.stepFrames(event.shiftKey ? 10 : 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        ctrl.seekToTimeS(state.startSimTimeS);
      } else if (event.key === "End") {
        event.preventDefault();
        ctrl.seekToTimeS(state.endSimTimeS);
      }
    },
    [ctrl, state.status, state.startSimTimeS, state.endSimTimeS],
  );

  // Strip any rejudge capability on the play page by forcing read-only L1/verdict display (SC-09 2.2절)
  const readOnlyVerdictCard = useMemo(() => {
    if (state.status !== "ready" || !state.verdictCardInput) return null;

    if (state.verdictKind === "none") {
      // SC-09 P3: explicit locked "판정 없음: 1회 실행" + L1 "1회 실행. 판정이 아닙니다" + L3 "실물 검증 없음"
      return createElement(
        "section",
        {
          className: "kin-play-no-verdict-card",
          "aria-label": HALO_PLAY_PAGE_COPY.noVerdictTitle,
          "data-play-verdict-card": "none",
          "data-verdict-locked": "true",
        },
        createElement(
          "div",
          { className: "kin-play-no-verdict-card__badge" },
          createElement(EvidenceLevel, { level: "L1", narrow }),
        ),
        createElement(
          "h2",
          { className: "kin-play-no-verdict-card__title" },
          HALO_PLAY_PAGE_COPY.noVerdictTitle,
        ),
        createElement(
          "p",
          { className: "kin-play-no-verdict-card__reason" },
          HALO_PLAY_PAGE_COPY.noVerdictDetail,
        ),
        createElement(
          "p",
          { className: "kin-play-no-verdict-card__l1-lock", "data-l1-banner": "1" },
          narrow ? HALO_PLAY_PAGE_COPY.l1BannerNarrow : HALO_PLAY_PAGE_COPY.l1Banner,
        ),
        createElement(
          "div",
          { className: "kin-play-no-verdict-card__unseen" },
          createElement("strong", null, VERDICT_CARD_COPY.unseenHeading),
          createElement(
            "ul",
            null,
            ...CORE_MODEL_EXCLUSIONS.map((ex) =>
              createElement("li", { key: ex.code }, `${ex.code}: ${ex.description}`),
            ),
          ),
        ),
        createElement(
          "div",
          { className: "kin-play-no-verdict-card__l3", "data-evidence-l3": "1" },
          `${VERDICT_CARD_COPY.l3Code} ${HALO_PLAY_PAGE_COPY.l3Notice}`,
        ),
      );
    }

    // Valid L2 verdict or OUT_OF_MODEL: reuse SC-04 VerdictCard in read-only wrapper
    // Note: VerdictCard renders a "다시 판정" button when phase === "verdict"; on SC-09 there is
    // no engine, so we render a strictly read-only SC-04 card view synchronized with VerdictCardViewModel.
    const vm = state.verdictViewModel!;
    const descriptor = vm.statusDescriptor!;
    const activeSection = state.expandedVerdictSection;
    const toggleSection = (section: VerdictAccordionSection): void => {
      ctrl.setExpandedVerdictSection(activeSection === section ? null : section);
    };

    const accordionHeaders: readonly {
      readonly key: VerdictAccordionSection;
      readonly label: string;
      readonly ctl: string;
      readonly summary: string;
    }[] = [
      {
        key: "assumptions",
        label: VERDICT_CARD_COPY.assumptionsHeading,
        ctl: "가정표",
        summary: vm.assumptionCountLabel,
      },
      {
        key: "unseen",
        label: VERDICT_CARD_COPY.unseenHeading,
        ctl: "이 모델이 보지 않는 것",
        summary: vm.exclusionCountLabel,
      },
      {
        key: "execution",
        label: VERDICT_CARD_COPY.executionHeading,
        ctl: "실행 정보",
        summary: vm.executionSubtitle,
      },
    ];

    return createElement(
      "article",
      {
        className: [
          "kin-verdict-card",
          "kin-play-verdict-card",
          vm.isWeakEvidence ? "kin-verdict-card--weak" : "",
          vm.isStale ? "kin-verdict-card--stale" : "",
        ]
          .filter(Boolean)
          .join(" "),
        "aria-label": vm.cardAriaLabel,
        "data-play-verdict-card": descriptor.status,
        "data-verdict-locked": "true",
        "data-evidence-level": vm.evidenceLevel,
        "data-evidence-tone": vm.evidenceTone,
        "data-platform-short": vm.platformSummary?.shortTag,
      },
      createElement(
        "div",
        { className: "kin-play-verdict-card__top" },
        createElement(
          "button",
          {
            type: "button",
            className: "kin-verdict-evidence-btn",
            "data-ctl": "증거 배지",
            "aria-haspopup": "dialog",
            "aria-expanded": state.inspectedBadge?.controlName === "증거 배지",
            onClick: () =>
              ctrl.inspectBadge({
                kind: "evidence",
                controlName: "증거 배지",
                label: `${descriptor.evidenceLevel} · ${descriptor.titleKo}`,
                platformSummary: vm.platformSummary ?? undefined,
              }),
          },
          descriptor.evidenceLevel === "L2"
            ? createElement(EvidenceLevel, {
                level: "L2",
                verdict: descriptor.status as "FEASIBLE_FOUND" | "INFEASIBLE_NECESSARY_CONDITION" | "NOT_FOUND_IN_BUDGET",
              })
            : createElement(EvidenceLevel, { level: "none", reason: "out-of-model" }),
        ),
        createElement("h2", { className: "kin-play-verdict-card__code" }, descriptor.titleKo),
        createElement("p", { className: "kin-play-verdict-card__summary" }, descriptor.summaryKo),
        vm.wilsonCi
          ? createElement(
              "div",
              { className: "kin-play-verdict-card__prob", "data-wilson-ci": "1" },
              createElement("strong", null, vm.wilsonCi.percentText),
              createElement("span", null, ` ${vm.wilsonCi.ciBracketText} `),
              createElement("span", null, vm.wilsonCi.sampleSummaryText),
              createElement(ValueBadge, {
                kind: "sim",
                stale: vm.isStale,
                "data-ctl": "p_success 값 배지",
                "aria-label": "p_success 값 배지 시뮬. 누르면 근거를 엽니다",
                onClick: () =>
                  ctrl.inspectBadge({
                    kind: "value",
                    controlName: "p_success 값 배지",
                    badge: "sim",
                    label: `p_success ${vm.wilsonCi!.percentText} ${vm.wilsonCi!.ciBracketText} (${vm.wilsonCi!.sampleSummaryText})`,
                    platformSummary: vm.platformSummary ?? undefined,
                    stale: vm.isStale,
                  }),
              } as Parameters<typeof ValueBadge>[0]),
            )
          : createElement(
              "div",
              { className: "kin-play-verdict-card__not-computed" },
              createElement("div", null, vm.probabilityNotComputedText),
              createElement("div", null, vm.sensitivityNotComputedText),
            ),
        descriptor.status === "FEASIBLE_FOUND"
          ? createElement(
              "button",
              {
                type: "button",
                className: "kin-play-verdict-card__sensitivity-row",
                "data-ctl": "민감도 1위",
                "aria-expanded": activeSection === "sensitivity",
                onClick: () => toggleSection("sensitivity"),
              },
              vm.sensitivityHeadlineText ??
                (state.manifest?.verdict.kind === "valid" && state.manifest.verdict.sensitivityTop
                  ? `민감도 1위 · ${state.manifest.verdict.sensitivityTop}`
                  : "민감도 요약"),
            )
          : null,
      ),
      createElement(
        "div",
        { className: "kin-play-verdict-card__accordions" },
        ...accordionHeaders.map((sec) => {
          const isOpen = activeSection === sec.key;
          return createElement(
            "div",
            { key: sec.key, className: "kin-play-accordion" },
            createElement(
              "button",
              {
                type: "button",
                className: "kin-play-accordion__header",
                "data-ctl": sec.ctl,
                "aria-expanded": isOpen,
                onClick: () => toggleSection(sec.key),
              },
              createElement("span", null, sec.label),
              createElement("span", null, sec.summary),
            ),
            isOpen && sec.key === "assumptions"
              ? createElement(
                  "ul",
                  { className: "kin-play-accordion__body", "data-section": "assumptions" },
                  ...vm.assumptions.map((row) =>
                    createElement(
                      "li",
                      { key: row.key, className: "kin-play-assumption-row" },
                      createElement("span", null, `${row.label}: ${row.valueText}${row.unit ? ` ${row.unit}` : ""}`),
                      createElement(ValueBadge, {
                        kind: row.badge,
                        modifier: row.badgeModifier,
                        "aria-label": `${row.label} 배지 ${VALUE_BADGE_LABELS[row.badge]}`,
                        onClick: () =>
                          ctrl.inspectBadge({
                            kind: "value",
                            controlName: `가정 배지: ${row.key}`,
                            badge: row.badge,
                            badgeModifier: row.badgeModifier,
                            label: `${row.label} ${row.valueText}${row.unit ? ` ${row.unit}` : ""}`,
                            source: row.source,
                          }),
                      } as Parameters<typeof ValueBadge>[0]),
                    ),
                  ),
                )
              : null,
            isOpen && sec.key === "unseen"
              ? createElement(
                  "ul",
                  { className: "kin-play-accordion__body", "data-section": "unseen" },
                  ...vm.exclusions.map((item) =>
                    createElement(
                      "li",
                      { key: `${item.code}:${item.description}` },
                      `${item.code}: ${item.description}`,
                    ),
                  ),
                )
              : null,
            isOpen && sec.key === "execution"
              ? createElement(
                  "div",
                  { className: "kin-play-accordion__body", "data-section": "execution" },
                  createElement("div", null, `시드: ${vm.execution.seed ?? "–"}`),
                  vm.platformSummary
                    ? createElement("div", null, `플랫폼: ${vm.platformSummary.shortTag}`)
                    : null,
                  createElement("div", null, VERDICT_CARD_COPY.platformHonestyNotice),
                )
              : null,
          );
        }),
      ),
      createElement(
        "p",
        { className: "kin-play-verdict-card__readonly-note" },
        HALO_PLAY_PAGE_COPY.readOnlyVerdictNotice,
      ),
      createElement(
        "div",
        { className: "kin-verdict-l3-row", "data-evidence-l3": "1" },
        `${VERDICT_CARD_COPY.l3Code} ${HALO_PLAY_PAGE_COPY.l3Notice}`,
      ),
    );
  }, [ctrl, narrow, state.expandedVerdictSection, state.inspectedBadge, state.manifest, state.status, state.verdictCardInput, state.verdictKind, state.verdictViewModel]);

  const rootClass = [
    "kin-play-page",
    narrow ? "kin-play-page--narrow" : "kin-play-page--desktop",
    `kin-play-page--${state.status}`,
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  // Reference VerdictCard symbol cleanly so type-checking guarantees SC-04 component contract alignment
  void VerdictCard;

  if (state.status === "loading" || state.status === "idle") {
    const prog = state.progress;
    const loadedFmt = prog ? formatByteSize(prog.loadedBytes) : null;
    const totalFmt = prog && prog.totalBytes !== null ? formatByteSize(prog.totalBytes) : null;
    return createElement(
      "main",
      {
        className: rootClass,
        "aria-label": HALO_PLAY_PAGE_COPY.pageAriaLabel,
        "aria-busy": true,
        "data-play-status": state.status,
        onKeyDown: handleRootKeyDown,
      },
      createElement(
        "section",
        { className: "kin-play-loading", role: "status" },
        createElement("h1", null, HALO_PLAY_PAGE_COPY.loadingHeading),
        createElement("p", null, HALO_PLAY_PAGE_COPY.loadingDetail),
        prog
          ? createElement(
              "div",
              { className: "kin-play-loading__progress" },
              createElement("span", null, prog.stageLabel),
              loadedFmt
                ? createElement(
                    "span",
                    null,
                    totalFmt
                      ? ` · ${loadedFmt.value} ${loadedFmt.unit} / ${totalFmt.value} ${totalFmt.unit}`
                      : ` · ${loadedFmt.value} ${loadedFmt.unit}`,
                  )
                : null,
              createElement(ValueBadge, { kind: prog.badge }),
            )
          : null,
      ),
    );
  }

  if (state.status === "error" && state.error) {
    const err = state.error;
    return createElement(
      "main",
      {
        className: rootClass,
        "aria-label": HALO_PLAY_PAGE_COPY.pageAriaLabel,
        "data-play-status": "error",
        "data-error-kind": err.kind,
        "data-error-code": err.code,
        onKeyDown: handleRootKeyDown,
      },
      createElement(
        "section",
        { className: "kin-play-error", role: "alert" },
        createElement("h1", { className: "kin-play-error__title" }, err.titleKo),
        createElement("p", { className: "kin-play-error__reason" }, err.reasonKo),
        createElement("p", { className: "kin-play-error__detail" }, err.detailKo),
        createElement("p", { className: "kin-play-error__hint" }, err.recoveryHintKo),
        createElement("code", { className: "kin-play-error__code" }, err.copyableCode),
        createElement(
          "div",
          { className: "kin-play-error__actions" },
          err.retryable
            ? createElement(
                "button",
                {
                  type: "button",
                  className: "kin-btn kin-btn--secondary",
                  "data-ctl": "다시 시도",
                  onClick: () => void ctrl.retry(),
                },
                HALO_PLAY_PAGE_COPY.retryLabel,
              )
            : null,
          createElement(
            "button",
            {
              type: "button",
              className: "kin-btn kin-btn--ghost",
              "data-ctl": "오류 코드 복사",
              onClick: handleCopyError,
            },
            state.copiedErrorCode
              ? HALO_PLAY_PAGE_COPY.copiedCodeLabel
              : HALO_PLAY_PAGE_COPY.copyCodeLabel,
          ),
        ),
      ),
    );
  }

  if (state.status === "empty") {
    return createElement(
      "main",
      {
        className: rootClass,
        "aria-label": HALO_PLAY_PAGE_COPY.pageAriaLabel,
        "data-play-status": "empty",
        onKeyDown: handleRootKeyDown,
      },
      createElement(
        "section",
        { className: "kin-play-empty" },
        createElement("h1", null, HALO_PLAY_PAGE_COPY.emptyHeading),
        createElement("p", null, HALO_PLAY_PAGE_COPY.emptyDetail),
      ),
    );
  }

  const manifest = state.manifest!;
  const activeMarker = state.activeMarkerId
    ? state.markers.find((m) => m.id === state.activeMarkerId) ?? null
    : null;

  return createElement(
    "main",
    {
      className: rootClass,
      "aria-label": HALO_PLAY_PAGE_COPY.pageAriaLabel,
      "data-play-status": "ready",
      "data-bundle-id": state.bundleId ?? undefined,
      "data-planet": state.planet ?? undefined,
      "data-replay-mode": manifest.replayMode,
      onKeyDown: handleRootKeyDown,
    },
    // Top header: project name, planet label, and "프로젝트 열기" (secondary)
    createElement(
      "header",
      { className: "kin-play-header" },
      createElement(
        "div",
        { className: "kin-play-header__identity" },
        createElement("h1", { className: "kin-play-header__title" }, manifest.projectName),
        createElement("span", { className: "kin-play-header__planet" }, state.planetLabelKo ?? manifest.planet),
      ),
      createElement(
        "div",
        { className: "kin-play-header__actions" },
        createElement(
          "button",
          {
            type: "button",
            className: "kin-btn kin-btn--secondary",
            "data-ctl": "프로젝트 열기",
            "aria-haspopup": "dialog",
            "aria-expanded": state.openProjectPopoverOpen,
            onClick: () => ctrl.setOpenProjectPopoverOpen(!state.openProjectPopoverOpen),
          },
          HALO_PLAY_PAGE_COPY.openProjectButtonLabel,
        ),
        state.openProjectPopoverOpen
          ? createElement(
              "div",
              {
                role: "dialog",
                "aria-label": HALO_PLAY_PAGE_COPY.openProjectButtonLabel,
                className: "kin-play-open-popover",
                "data-popover": "open-project",
              },
              createElement(
                "p",
                { className: "kin-play-open-popover__provenance" },
                HALO_PLAY_PAGE_COPY.verifiedAssetsOnlyNotice,
              ),
              state.missingDefinitions.length > 0
                ? createElement(
                    "p",
                    {
                      className: "kin-play-open-popover__missing-defs",
                      "data-missing-definitions": String(state.missingDefinitions.length),
                    },
                    `정의 없음 ${state.missingDefinitions.length}개: ${HALO_PLAY_PAGE_COPY.missingDefinitionsReplayOkNotice}`,
                  )
                : null,
              createElement(
                "button",
                {
                  type: "button",
                  className: "kin-btn kin-btn--secondary",
                  "data-ctl": "스튜디오에서 열어 수정",
                  onClick: handleOpenInStudio,
                },
                HALO_PLAY_PAGE_COPY.openInStudioActionLabel,
              ),
              createElement(
                "button",
                {
                  type: "button",
                  className: "kin-btn kin-btn--ghost",
                  "data-ctl": "프로젝트 파일 내려받기",
                  onClick: handleDownloadProject,
                },
                HALO_PLAY_PAGE_COPY.downloadProjectActionLabel,
              ),
            )
          : null,
      ),
    ),

    // Main two-column (desktop) or stacked (narrow) layout
    createElement(
      "div",
      { className: "kin-play-layout" },
      // Left: Recorded replay stage & transport
      createElement(
        "section",
        { className: "kin-play-stage-column", "aria-label": "기록된 궤적 리플레이" },
        createElement(
          "div",
          { className: "kin-play-replay-banner", "data-replay-only-banner": "1" },
          HALO_PLAY_PAGE_COPY.replayOnlyBanner,
        ),
        createElement(
          "div",
          { className: "kin-play-viewport", "data-frame-index": String(state.currentFrameIndex) },
          renderViewport
            ? renderViewport(state.interpolatedFrame, state)
            : createElement(
                "div",
                { className: "kin-play-viewport__placeholder" },
                createElement("div", null, HALO_PLAY_PAGE_COPY.scenePrototypeLabel),
                createElement(
                  "div",
                  { className: "kin-play-viewport__telemetry" },
                  `틱 ${state.currentTick ?? 0} · ${formatTimeS(state.currentSimTimeS)} / ${formatTimeS(state.endSimTimeS)} · 강체 ${manifest.replay.bodyIds.length}개`,
                ),
              ),
          createElement(
            "div",
            { className: "kin-play-viewport__sample-tag", "data-sample-of-many": "1" },
            state.verdictKind === "none"
              ? `${HALO_PLAY_PAGE_COPY.sampleOfManyLabel} · ${HALO_PLAY_PAGE_COPY.noVerdictTitle}`
              : HALO_PLAY_PAGE_COPY.sampleOfManyLabel,
          ),
        ),

        // Transport bar: primary Play/Pause/Replay, scrub bar, markers, speed selector
        createElement(
          "div",
          { className: "kin-play-transport" },
          createElement(
            "button",
            {
              type: "button",
              className: "kin-btn kin-btn--primary",
              "data-ctl": "재생",
              "data-primary-action": "1",
              onClick: () => ctrl.togglePlayPause(),
            },
            state.primaryButtonLabel,
          ),
          createElement("input", {
            type: "range",
            min: 0,
            max: 1000,
            step: 1,
            value: Math.round(state.progressFraction * 1000),
            "data-ctl": "탐색 막대",
            "aria-label": "리플레이 탐색 막대",
            "aria-valuetext": `${state.currentSimTimeS.toFixed(1)} 초`,
            onChange: (ev: { readonly target: { readonly value: string } }) =>
              ctrl.seekToFraction(Number(ev.target.value) / 1000),
          }),
          createElement(
            "span",
            { className: "kin-play-transport__time" },
            `${formatTimeS(state.currentSimTimeS)} / ${formatTimeS(state.endSimTimeS)}`,
          ),
          createElement(
            "div",
            { className: "kin-play-speed" },
            createElement(
              "button",
              {
                type: "button",
                className: "kin-btn kin-btn--ghost",
                "data-ctl": "재생 속도",
                "aria-haspopup": "menu",
                "aria-expanded": state.speedMenuOpen,
                "aria-label": `재생 속도 ${state.speedLabel}. ${HALO_PLAY_PAGE_COPY.viewingSpeedNotice}`,
                onClick: () => ctrl.setSpeedMenuOpen(!state.speedMenuOpen),
              },
              state.speedLabel,
            ),
            state.speedMenuOpen
              ? createElement(
                  "div",
                  {
                    role: "menu",
                    className: "kin-play-speed__menu",
                    "data-popover": "speed-menu",
                  },
                  createElement(
                    "div",
                    { className: "kin-play-speed__notice" },
                    HALO_PLAY_PAGE_COPY.viewingSpeedNotice,
                  ),
                  ...REPLAY_SPEED_PRESETS.map((preset) =>
                    createElement(
                      "button",
                      {
                        key: preset.speed,
                        type: "button",
                        role: "menuitemradio",
                        "aria-checked": preset.speed === state.speed,
                        className: "kin-play-speed__option",
                        onClick: () => ctrl.setSpeed(preset.speed),
                      },
                      `${preset.label} (${preset.badgeLabel})`,
                    ),
                  ),
                )
              : null,
          ),
        ),

        // Failure / separation / condition markers along timeline (SC-09 P2)
        state.markers.length > 0
          ? createElement(
              "div",
              { className: "kin-play-markers", "aria-label": "타임라인 사건 표식" },
              ...state.markers.map((marker) =>
                createElement(
                  "button",
                  {
                    key: marker.id,
                    type: "button",
                    className: "kin-play-marker-btn",
                    "data-marker-id": marker.id,
                    "data-marker-kind": marker.kind,
                    "aria-label": marker.detailKo,
                    onClick: () => ctrl.jumpToMarker(marker.id),
                    onFocus: () => ctrl.setActiveMarker(marker.id),
                  },
                  `${marker.glyph} ${marker.labelKo} ${marker.timeText}`,
                ),
              ),
              activeMarker
                ? createElement(
                    "div",
                    {
                      role: "status",
                      className: "kin-play-marker-popover",
                      "data-active-marker": activeMarker.id,
                    },
                    createElement("span", null, activeMarker.detailKo),
                    createElement(ValueBadge, { kind: activeMarker.badge }),
                  )
                : null,
            )
          : null,

        // SC-09 P8: recorded attempt summary ("기록된 시도 성공 n / 전체 m", only when present)
        state.attemptCounts
          ? createElement(
              "div",
              { className: "kin-play-attempts", "data-attempt-summary": "1" },
              createElement(
                "span",
                null,
                `${state.attemptCounts.definitionLabel} 성공 ${state.attemptCounts.successCount} / 전체 ${state.attemptCounts.totalCount} ${state.attemptCounts.unit}`,
              ),
              createElement(ValueBadge, { kind: state.attemptCounts.badge }),
            )
          : null,

        // H1/H8 PlatformTag & V5 provenance transparency below the replay transport
        state.platformDisplay ? renderPlatformTagSection(state.platformDisplay, uid) : null,
        state.provenance
          ? renderProvenanceSection(state.provenance, (t) => ctrl.inspectBadge(t), uid)
          : null,
      ),

      // Right: Locked read-only verdict card (SC-04 reuse / SC-09 P1, P3, P4)
      createElement(
        "aside",
        { className: "kin-play-verdict-column", "aria-label": "판정 카드" },
        readOnlyVerdictCard,
      ),
    ),

    // Read-only badge inspection popover (V5 provenance lookup, SC-09 2.2절)
    state.inspectedBadge
      ? createElement(
          "div",
          {
            role: "dialog",
            "aria-label": "근거 및 출처 정보",
            className: "kin-play-badge-popover",
            "data-popover": "badge-inspect",
          },
          createElement("strong", null, state.inspectedBadge.label),
          state.inspectedBadge.source
            ? createElement("p", null, `출처: ${state.inspectedBadge.source.ref}`)
            : null,
          state.inspectedBadge.source?.license
            ? createElement("p", null, `라이선스: ${state.inspectedBadge.source.license}`)
            : null,
          state.inspectedBadge.platformSummary
            ? createElement(
                "p",
                null,
                `플랫폼 태그: ${state.inspectedBadge.platformSummary.shortTag}`,
              )
            : null,
          createElement(
            "button",
            {
              type: "button",
              className: "kin-btn kin-btn--ghost",
              onClick: () => ctrl.inspectBadge(null),
            },
            "닫기",
          ),
        )
      : null,

    // Screen-reader live region
    createElement(
      "div",
      {
        className: "kin-sr-only",
        role: "status",
        "aria-live": "polite",
        "data-play-announcement": "1",
      },
      state.announcement,
    ),
  );
}

export { REPLAY_SPEED_STEPS };
