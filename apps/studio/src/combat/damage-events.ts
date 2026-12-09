/**
 * CB-05c Combat Damage Event Timeline & Visual Marker Overlay
 * (`DamageEventsTimeline` + `DamageEventsTimelineController`, issue #322, SC-13 S8).
 *
 * Authority:
 * - Issue #322 `[CB-05c] 피해 이벤트 표시` (G4, V1, V4, V5)
 * - `design/briefs/sc-13.md` (SC-13 S8 피해 이벤트 타임라인, 0절 하드 제약 1~6)
 * - `docs/plan/studio-plan.md` 15.3절 (대결 모드와 안전선)
 * - `docs/process/combat-safety-line.md` (안전선 5대 금지 범주 및 고정 문구)
 * - `packages/engine/src/kinetra_engine/pvp/damage.py` (CB-05b `DamageEvent`, `FunctionLossKind`)
 * - `packages/engine/src/kinetra_engine/pvp/halo.py` (CB-07c `CombatHitMarker`, `DuelReplayTimeline`)
 * - `apps/studio/src/combat/CombatResultCard.tsx` (CB-08a SC-13 `CombatDamageEvent`, safety banner)
 * - `apps/studio/src/viewport/breakEffects.ts` (X-04c read-only break visual overlay & V4 invariants)
 * - `apps/studio/src/timeline/engine.ts` (X-02b `TimelineController` scrub/jump-to-tick integration)
 *
 * Core invariants:
 * 1. **Safety line (strict, non-removable)**:
 *    - Displays `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` (`COMBAT_GAME_PHYSICS_BANNER`)
 *      with NO close, dismiss, or hide controls.
 *    - Displays `"단순화 모델"` (`DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL`) and explicit out-of-model
 *      disclosures (no explosives, shrapnel, fire, flexible-body deformation, or FEM).
 *    - Strictly rejects/flags any forbidden safety or V1 copy via `auditDamageEventsText`.
 * 2. **Exact timestamp & tick alignment (CB-05c DoD)**:
 *    - Every event log row, timeline rail marker, and viewport overlay marker shares the exact same
 *      recorded `(tick, simTimeS)` from the simulation log — verified by `verifyEventMarkerAlignment`.
 *    - Intended stage separations (`kind: "separation"`, `reason: "intended_separation"`) are NEVER
 *      classified or displayed as combat damage events.
 * 3. **Four combat damage event categories (impact, joint_break, function_loss, ko)**:
 *    - Distinguished by shape glyph (`○` impact, `✕` joint break, `△` function loss, `■` KO),
 *      Korean text label, and non-win/loss semantic tokens (zero green/red win-loss coding;
 *      SC-13 0절 rule 6).
 *    - Every numeric measurement (time [s], tick, load [N], threshold [N], overload ratio [x])
 *      carries explicit SI units and V5 `sim` (`시뮬`) badge.
 * 4. **V4 read-only trajectory invariance**:
 *    - Selecting, filtering, hovering, jumping to a tick, or projecting viewport markers NEVER
 *      mutates `Project`, `Frame`, event logs, or trajectory hashes.
 *    - Overlay markers are purely presentation-only L0 cues (`DAMAGE_OVERLAY_V4_NOTICE`).
 * 5. **Zero primary buttons & zero hardcoded gravity/liquid-density literals**:
 *    - All timeline controls use secondary/ghost styling (SC-13 0절 rule 3).
 *    - Zero hardcoded planet gravity or liquid density literals anywhere in this module.
 */

import type {
  Badge,
  BreakEvent,
  Frame,
  Project,
  SeparationEvent,
  WorldPosition,
} from "@kinetra/schemas";
import { ValueBadge } from "@kinetra/ui";
import {
  createElement,
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  COMBAT_GAME_PHYSICS_BANNER,
  FORBIDDEN_COMBAT_UI_PHRASES,
  type CombatDamageEvent,
  type CombatHitMarkerKind,
  type CombatPlayerSlot,
} from "./CombatResultCard.tsx";
import type { TimelineState } from "../timeline/contract.ts";
import { TimelineController } from "../timeline/engine.ts";
import {
  projectWorldToScreen,
  type CameraState,
  type ProjectedPoint,
  type ViewportSize,
} from "../viewport/camera.ts";
import "./damage-events.css";

// ---------------------------------------------------------------------------
// 1. Canonical constants, tokens, and safety-line / V1 / V4 / V5 copy
// ---------------------------------------------------------------------------

/** Mandatory non-removable combat safety disclaimer (CB-07c / combat-safety-line.md). */
export const DAMAGE_EVENTS_SAFETY_BANNER = COMBAT_GAME_PHYSICS_BANNER;

/** Mandatory CB-05b/CB-05c simplified model label. */
export const DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL = "단순화 모델" as const;

/** Detailed game-rule + simplified-model disclosure matching CB-05b `DAMAGE_RULE_LABEL_KO`. */
export const DAMAGE_EVENTS_RULE_LABEL = "게임 규칙: 단순화 모델" as const;

/** V4 read-only trajectory invariance notice for damage timeline and viewport markers. */
export const DAMAGE_OVERLAY_V4_NOTICE =
  "시뮬 리플레이 읽기 전용 표식: 연출과 타임라인 표식은 물리 궤적과 판정 해시를 바꾸지 않습니다" as const;

/** Explicit out-of-model exclusions for CB-05c (mirrors issue #322 범위 밖 & combat-safety-line.md). */
export const DAMAGE_EVENTS_OUT_OF_MODEL_ITEMS = [
  "폭발과 파편",
  "화재·연소",
  "유연체 변형",
  "FEM 응력·균열 해석",
] as const;

/** Four combat damage event categories rendered on the CB-05c timeline and replay overlay. */
export const DAMAGE_EVENT_CATEGORIES = [
  "impact",
  "joint_break",
  "function_loss",
  "ko",
] as const;

export type DamageEventCategory = (typeof DAMAGE_EVENT_CATEGORIES)[number];

/** CB-05b faction-level function-loss subtypes (`kinetra_engine.pvp.damage.FunctionLossKind`). */
export type DamageFunctionLossKind =
  | "mobility_loss"
  | "firepower_loss"
  | "overturn"
  | "no_break";

/** CB-05b physical damage cause (`kinetra_engine.pvp.damage.DamageCause`). */
export type DamageCauseKind =
  | "impact_contact"
  | "over_threshold"
  | "subtree_detached"
  | "overturned";

/**
 * Semantic `@kinetra/ui` CSS custom property tokens used by CB-05c damage markers and overlays.
 * Strictly token-only (zero raw hex/rgb/rgba literals) and zero green/red win-loss coding
 * (SC-13 0절 rule 6 / design-system.md 5.2절).
 */
export const DAMAGE_EVENT_TOKENS = Object.freeze({
  impact: "--kin-color-status-info",
  jointBreak: "--kin-color-evidence-l1",
  functionLoss: "--kin-color-status-warning",
  ko: "--kin-color-evidence-l2",
  selected: "--kin-color-focus-ring",
  playhead: "--kin-color-accent-primary",
  labelText: "--kin-color-text-primary",
  labelSubtext: "--kin-color-text-secondary",
  labelBg: "--kin-color-bg-panel",
  labelBorder: "--kin-color-border-strong",
  safetyBannerBorder: "--kin-color-border-strong",
  safetyBannerBg: "--kin-color-bg-raised",
} as const);

export type DamageEventTokenName =
  (typeof DAMAGE_EVENT_TOKENS)[keyof typeof DAMAGE_EVENT_TOKENS];

/** Shape glyphs distinguishing the 4 damage categories without relying on colour (WCAG / SC-13 S8). */
export const DAMAGE_CATEGORY_GLYPHS: Readonly<Record<DamageEventCategory, string>> = Object.freeze({
  impact: "○",
  joint_break: "✕",
  function_loss: "△",
  ko: "■",
});

/** Canonical Korean category labels displayed on filters, markers, and event log rows. */
export const DAMAGE_CATEGORY_LABELS_KO: Readonly<Record<DamageEventCategory, string>> = Object.freeze({
  impact: "명중·접촉",
  joint_break: "결합 파단",
  function_loss: "기능 상실",
  ko: "KO 결정",
});

/** Canonical Korean labels for CB-05b function-loss kinds. */
export const FUNCTION_LOSS_LABELS_KO: Readonly<Record<DamageFunctionLossKind, string>> =
  Object.freeze({
    mobility_loss: "이동 불가",
    firepower_loss: "발사 불가",
    overturn: "뒤집힘",
    no_break: "파단 없음 조건 실패",
  });

/** Canonical Korean copy for the CB-05c DamageEventsTimeline UI. */
export const DAMAGE_EVENTS_COPY = {
  title: "피해 이벤트 타임라인",
  safetyBanner: DAMAGE_EVENTS_SAFETY_BANNER,
  simplifiedModel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
  ruleLabel: DAMAGE_EVENTS_RULE_LABEL,
  v4Notice: DAMAGE_OVERLAY_V4_NOTICE,
  emptyState: "기록된 명중·파단·기능 상실·KO 이벤트가 없습니다.",
  filteredEmptyState: "선택한 필터 조건에 해당하는 피해 이벤트가 없습니다.",
  filterAll: "전체",
  filterAllFactions: "양 진영",
  prevEvent: "이전 이벤트",
  nextEvent: "다음 이벤트",
  jumpHint: "이벤트를 선택하면 리플레이가 해당 시점으로 이동합니다",
  v5SimLabel: "시뮬",
  factionLabels: {
    p1: "진영 A (p1)",
    p2: "진영 B (p2)",
  },
} as const;

/** Default presentation configuration for viewport damage overlay markers (`기본값`). */
export interface DamageOverlayConfig {
  /** Duration [s] that a transient highlight marker remains active after an event timestamp. */
  readonly activeWindowS: number;
  /** Minimum screen-space marker radius [px]. */
  readonly minRadiusPx: number;
  /** Maximum screen-space marker radius [px]. */
  readonly maxRadiusPx: number;
  /** Whether a user-selected event stays pinned in the viewport regardless of playhead time. */
  readonly pinSelectedEvent: boolean;
}

export const DEFAULT_DAMAGE_OVERLAY_CONFIG: DamageOverlayConfig = Object.freeze({
  activeWindowS: 0.5,
  minRadiusPx: 7,
  maxRadiusPx: 22,
  pinSelectedEvent: true,
});

// ---------------------------------------------------------------------------
// 2. Data contracts (aligned with CB-05b damage.py, CB-07c halo.py, CB-08a SC-13)
// ---------------------------------------------------------------------------

/**
 * CB-05b engine `DamageEvent` wire shape (snake_case JSON serialized from
 * `kinetra_engine.pvp.damage.DamageEvent`).
 */
export interface EngineDamageEventRecord {
  readonly sequence: number;
  readonly tick: number;
  readonly sim_time_s: number;
  readonly faction: CombatPlayerSlot;
  readonly attacker?: CombatPlayerSlot | null;
  readonly cause: "over_threshold" | "subtree_detached" | "overturned";
  readonly joint_id?: string | null;
  readonly body_id: string;
  readonly window_load?: { readonly value: number; readonly unit: string } | null;
  readonly break_threshold?: { readonly value: number; readonly unit: string } | null;
  readonly load_ratio?: number | null;
  readonly window_s?: number;
  readonly disabled_subsystems?: readonly string[];
  readonly disabled_actuators?: readonly string[];
  readonly triggered_kos?: readonly DamageFunctionLossKind[];
  readonly note_ko: string;
  readonly world_position_m?: readonly [number, number, number] | null;
  readonly rule_label?: string;
  readonly simplified_model_label?: string;
  readonly safety_label?: string;
}

/**
 * CB-07c engine `CombatHitMarker` wire shape (snake_case JSON serialized from
 * `kinetra_engine.pvp.halo.CombatHitMarker`).
 */
export interface EngineCombatHitMarkerRecord {
  readonly marker_id: string;
  readonly kind: CombatHitMarkerKind;
  readonly tick: number;
  readonly sim_time_s: number;
  readonly victim?: CombatPlayerSlot | null;
  readonly attacker?: CombatPlayerSlot | null;
  readonly joint_id?: string | null;
  readonly child_body?: string | null;
  readonly world_position_m?: readonly [number, number, number] | null;
  readonly load_n?: number | null;
  readonly threshold_n?: number | null;
  readonly overload_ratio?: number | null;
  readonly recent_opponent_contact?: boolean;
  readonly label: string;
  readonly badge?: "sim";
}

/**
 * Unified, normalized combat damage event record rendered in both the event log
 * and timeline/viewport markers.
 */
export interface DamageTimelineEvent {
  readonly id: string;
  readonly category: DamageEventCategory;
  readonly tick: number;
  readonly simTimeS: number;
  readonly victim: CombatPlayerSlot | null;
  readonly attacker: CombatPlayerSlot | null;
  readonly jointId: string | null;
  readonly bodyId: string | null;
  readonly cause: DamageCauseKind;
  readonly loadN: number | null;
  readonly thresholdN: number | null;
  readonly overloadRatio: number | null;
  readonly windowS: number | null;
  readonly disabledSubsystems: readonly string[];
  readonly disabledActuators: readonly string[];
  readonly functionLosses: readonly DamageFunctionLossKind[];
  readonly worldPosition: WorldPosition | null;
  readonly label: string;
  readonly detailKo: string;
  /** Always V5 `sim` (`시뮬`) for simulation-derived damage events. */
  readonly badge: "sim";
  /** Always `"단순화 모델"` (CB-05b / combat-safety-line.md). */
  readonly simplifiedModelLabel: typeof DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL;
  /** Always `"게임 물리입니다. 실제 무기의 성능이 아닙니다"`. */
  readonly safetyLabel: typeof DAMAGE_EVENTS_SAFETY_BANNER;
  /** Optional originating SC-13 `CombatHitMarkerKind` for interop with `CombatResultCard`. */
  readonly sourceMarkerKind: CombatHitMarkerKind | null;
}

/** One positioned marker pin rendered on the horizontal timeline rail. */
export interface DamageTimelineMarker {
  readonly markerId: string;
  readonly eventId: string;
  readonly category: DamageEventCategory;
  readonly glyph: string;
  readonly categoryLabelKo: string;
  readonly tick: number;
  readonly simTimeS: number;
  /** Normalized horizontal offset in `[0, 1]`. */
  readonly normalizedPosition: number;
  readonly victim: CombatPlayerSlot | null;
  readonly selected: boolean;
  readonly activeAtPlayhead: boolean;
  readonly colorToken: DamageEventTokenName;
  readonly badge: "sim";
  readonly simplifiedModelLabel: typeof DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL;
  readonly label: string;
  readonly tooltipKo: string;
  readonly ariaLabelKo: string;
}

/** One projected visual marker rendered in the replay viewport overlay (L0 / V4 read-only). */
export interface DamageViewportMarker {
  readonly markerId: string;
  readonly eventId: string;
  readonly category: DamageEventCategory;
  readonly glyph: string;
  readonly categoryLabelKo: string;
  readonly tick: number;
  readonly simTimeS: number;
  readonly ageS: number;
  /** Normalized progress in `[0, 1]` within `activeWindowS`. */
  readonly progress: number;
  /** Visual emphasis opacity/intensity in `[0, 1]`. */
  readonly intensity: number;
  readonly phase: "active" | "pinned";
  readonly selected: boolean;
  readonly worldPosition: WorldPosition;
  readonly screenPosition: ProjectedPoint;
  readonly visible: boolean;
  readonly radiusPx: number;
  readonly colorToken: DamageEventTokenName;
  readonly badge: "sim";
  readonly simplifiedModelLabel: typeof DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL;
  readonly safetyLabel: typeof DAMAGE_EVENTS_SAFETY_BANNER;
  readonly label: string;
  readonly metricSummaryKo: string;
}

/** SVG primitive shapes emitted for a read-only viewport damage overlay frame. */
export interface DamageOverlaySvgRing {
  readonly eventId: string;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly strokeToken: DamageEventTokenName;
  readonly opacity: number;
  readonly strokeDasharray?: string;
}

export interface DamageOverlaySvgLabel {
  readonly eventId: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly subtext: string;
  readonly fillToken: DamageEventTokenName;
  readonly bgToken: DamageEventTokenName;
  readonly borderToken: DamageEventTokenName;
  readonly opacity: number;
}

export interface DamageOverlaySvgPrimitives {
  readonly rings: readonly DamageOverlaySvgRing[];
  readonly labels: readonly DamageOverlaySvgLabel[];
}

/** Complete evaluated viewport overlay frame at a specific replay playhead time. */
export interface DamageOverlayFrame {
  readonly currentTick: number | null;
  readonly currentSimTimeS: number;
  readonly markers: readonly DamageViewportMarker[];
  readonly svg: DamageOverlaySvgPrimitives;
  readonly safetyLabel: typeof DAMAGE_EVENTS_SAFETY_BANNER;
  readonly simplifiedModelLabel: typeof DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL;
  readonly v4ReadOnlyNotice: typeof DAMAGE_OVERLAY_V4_NOTICE;
  readonly outOfModelItems: readonly string[];
}

/** Category & faction filter state for the damage timeline. */
export interface DamageEventsFilter {
  readonly categories: readonly DamageEventCategory[];
  readonly faction: CombatPlayerSlot | "all";
}

/** Per-category counts displayed in the timeline summary and filter chips. */
export interface DamageEventCounts {
  readonly total: number;
  readonly impact: number;
  readonly joint_break: number;
  readonly function_loss: number;
  readonly ko: number;
}

/** Result of checking exact tick & timestamp alignment between event log and timeline markers. */
export interface DamageAlignmentReport {
  readonly aligned: boolean;
  readonly eventCount: number;
  readonly markerCount: number;
  readonly mismatches: readonly string[];
}

/** Immutable state managed by `DamageEventsTimelineController`. */
export interface DamageEventsTimelineState {
  readonly events: readonly DamageTimelineEvent[];
  readonly filteredEvents: readonly DamageTimelineEvent[];
  readonly markers: readonly DamageTimelineMarker[];
  readonly counts: DamageEventCounts;
  readonly filter: DamageEventsFilter;
  readonly selectedEventId: string | null;
  readonly currentTick: number | null;
  readonly currentSimTimeS: number;
  readonly minTick: number;
  readonly maxTick: number;
  readonly durationS: number;
  readonly trajectoryHash: string | null;
  readonly replayHash: string | null;
  readonly p1Name: string;
  readonly p2Name: string;
  readonly safetyBanner: typeof DAMAGE_EVENTS_SAFETY_BANNER;
  readonly bannerLocked: true;
  readonly simplifiedModelLabel: typeof DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL;
  readonly v4ReadOnlyNotice: typeof DAMAGE_OVERLAY_V4_NOTICE;
  readonly lastJumpedTick: number | null;
  readonly announcement: string;
}

// ---------------------------------------------------------------------------
// 3. Formatting, classification, and conversion helpers (pure & read-only)
// ---------------------------------------------------------------------------

/** Format simulated timestamp in seconds with consistent SI spacing (`0.900 s`). */
export function formatDamageTimeS(simTimeS: number): string {
  const safe = Number.isFinite(simTimeS) && simTimeS >= 0 ? simTimeS : 0;
  return `${safe.toFixed(3)} s`;
}

/** Format SI force in newtons (`1850.0 N`, `45.2 N`). */
export function formatDamageForceN(valueN: number): string {
  if (!Number.isFinite(valueN) || valueN < 0) return "0.0 N";
  return `${valueN.toFixed(1)} N`;
}

/** Format load-to-threshold SI summary (`1850.0 N / 임계 1200.0 N (1.54x)`). */
export function formatDamageLoadSummary(
  loadN: number | null,
  thresholdN: number | null,
  overloadRatio: number | null,
): string | null {
  if (loadN === null || thresholdN === null) return null;
  if (!Number.isFinite(loadN) || !Number.isFinite(thresholdN) || thresholdN <= 0) {
    return null;
  }
  const ratio =
    overloadRatio !== null && Number.isFinite(overloadRatio) && overloadRatio > 0
      ? overloadRatio
      : loadN / thresholdN;
  return `${formatDamageForceN(loadN)} / 임계 ${formatDamageForceN(thresholdN)} (${ratio.toFixed(2)}x)`;
}

/** Return the semantic `@kinetra/ui` color token for a damage event category. */
export function tokenForDamageCategory(
  category: DamageEventCategory,
  selected = false,
): DamageEventTokenName {
  if (selected) return DAMAGE_EVENT_TOKENS.selected;
  switch (category) {
    case "impact":
      return DAMAGE_EVENT_TOKENS.impact;
    case "joint_break":
      return DAMAGE_EVENT_TOKENS.jointBreak;
    case "function_loss":
      return DAMAGE_EVENT_TOKENS.functionLoss;
    case "ko":
      return DAMAGE_EVENT_TOKENS.ko;
  }
}

/** Map a `CombatHitMarkerKind` (CB-07c / CB-08a) to a CB-05c `DamageEventCategory`. */
export function classifyHitMarkerCategory(kind: CombatHitMarkerKind): DamageEventCategory {
  switch (kind) {
    case "first_contact":
      return "impact";
    case "structural_break":
    case "opponent_contact_break":
      return "joint_break";
    case "critical_ko_break":
      return "ko";
  }
}

/** Format faction display label without hardcoding military/weapon designations. */
export function formatFactionSlotLabel(
  slot: CombatPlayerSlot | null,
  p1Name: string = DAMAGE_EVENTS_COPY.factionLabels.p1,
  p2Name: string = DAMAGE_EVENTS_COPY.factionLabels.p2,
): string {
  if (slot === "p1") return p1Name;
  if (slot === "p2") return p2Name;
  return "공통";
}

function toWorldPosition(
  pos: readonly [number, number, number] | WorldPosition | null | undefined,
): WorldPosition | null {
  if (!pos) return null;
  if (Array.isArray(pos)) {
    const [x, y, z] = pos;
    if (
      typeof x === "number" &&
      typeof y === "number" &&
      typeof z === "number" &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(z)
    ) {
      return { x, y, z };
    }
    return null;
  }
  const wp = pos as WorldPosition;
  if (Number.isFinite(wp.x) && Number.isFinite(wp.y) && Number.isFinite(wp.z)) {
    return { x: wp.x, y: wp.y, z: wp.z };
  }
  return null;
}

function sanitizeTick(tick: number): number {
  if (!Number.isFinite(tick) || tick < 0) return 0;
  return Math.trunc(tick);
}

function sanitizeSimTimeS(simTimeS: number): number {
  if (!Number.isFinite(simTimeS) || simTimeS < 0) return 0;
  return simTimeS;
}

function compareDamageEvents(a: DamageTimelineEvent, b: DamageTimelineEvent): number {
  if (a.tick !== b.tick) return a.tick - b.tick;
  if (a.simTimeS !== b.simTimeS) return a.simTimeS - b.simTimeS;
  const order: Readonly<Record<DamageEventCategory, number>> = {
    impact: 0,
    joint_break: 1,
    function_loss: 2,
    ko: 3,
  };
  const catDiff = order[a.category] - order[b.category];
  if (catDiff !== 0) return catDiff;
  return a.id.localeCompare(b.id);
}

/**
 * Convert a SC-13 `CombatDamageEvent` (CB-08a `CombatResultCard`) into a unified
 * `DamageTimelineEvent` without mutating the input.
 */
export function fromCombatDamageEvent(
  ev: CombatDamageEvent,
  worldPosition?: WorldPosition | null,
): DamageTimelineEvent {
  const category = classifyHitMarkerCategory(ev.kind);
  const loadN = ev.loadN !== undefined && Number.isFinite(ev.loadN) ? ev.loadN : null;
  const thresholdN =
    ev.thresholdN !== undefined && Number.isFinite(ev.thresholdN) ? ev.thresholdN : null;
  const overloadRatio =
    ev.overloadRatio !== undefined && Number.isFinite(ev.overloadRatio)
      ? ev.overloadRatio
      : loadN !== null && thresholdN !== null && thresholdN > 0
        ? loadN / thresholdN
        : null;
  const loadSummary = formatDamageLoadSummary(loadN, thresholdN, overloadRatio);
  const detailKo = loadSummary
    ? `${loadSummary} · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`
    : `운동에너지 충돌 접촉 표식 · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`;

  return {
    id: ev.markerId,
    category,
    tick: sanitizeTick(ev.tick),
    simTimeS: sanitizeSimTimeS(ev.simTimeS),
    victim: ev.victim ?? null,
    attacker: ev.attacker ?? null,
    jointId: ev.jointId ?? null,
    bodyId: null,
    cause: ev.kind === "first_contact" ? "impact_contact" : "over_threshold",
    loadN,
    thresholdN,
    overloadRatio,
    windowS: null,
    disabledSubsystems: [],
    disabledActuators: [],
    functionLosses: [],
    worldPosition: toWorldPosition(worldPosition),
    label: ev.label,
    detailKo,
    badge: "sim",
    simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
    safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
    sourceMarkerKind: ev.kind,
  };
}

/**
 * Convert a CB-07c `pvp/halo.py` `CombatHitMarker` wire record into a unified
 * `DamageTimelineEvent`.
 */
export function fromEngineHitMarker(record: EngineCombatHitMarkerRecord): DamageTimelineEvent {
  const category = classifyHitMarkerCategory(record.kind);
  const loadN =
    record.load_n !== undefined && record.load_n !== null && Number.isFinite(record.load_n)
      ? record.load_n
      : null;
  const thresholdN =
    record.threshold_n !== undefined &&
    record.threshold_n !== null &&
    Number.isFinite(record.threshold_n)
      ? record.threshold_n
      : null;
  const overloadRatio =
    record.overload_ratio !== undefined &&
    record.overload_ratio !== null &&
    Number.isFinite(record.overload_ratio)
      ? record.overload_ratio
      : loadN !== null && thresholdN !== null && thresholdN > 0
        ? loadN / thresholdN
        : null;
  const loadSummary = formatDamageLoadSummary(loadN, thresholdN, overloadRatio);

  return {
    id: record.marker_id,
    category,
    tick: sanitizeTick(record.tick),
    simTimeS: sanitizeSimTimeS(record.sim_time_s),
    victim: record.victim ?? null,
    attacker: record.attacker ?? null,
    jointId: record.joint_id ?? null,
    bodyId: record.child_body ?? null,
    cause: record.kind === "first_contact" ? "impact_contact" : "over_threshold",
    loadN,
    thresholdN,
    overloadRatio,
    windowS: null,
    disabledSubsystems: [],
    disabledActuators: [],
    functionLosses: [],
    worldPosition: toWorldPosition(record.world_position_m),
    label: record.label,
    detailKo: loadSummary
      ? `${loadSummary} · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`
      : `충돌 접촉 표식 · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`,
    badge: "sim",
    simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
    safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
    sourceMarkerKind: record.kind,
  };
}

/**
 * Convert a CB-05b `pvp/damage.py` `DamageEvent` wire record into one or more
 * `DamageTimelineEvent` entries:
 * - Primary structural break / subtree detachment / overturn event.
 * - Explicit `function_loss` / `ko` entries at the exact same `(tick, sim_time_s)`
 *   when subsystems/actuators are disabled or faction KOs are triggered.
 */
export function fromEngineDamageEvent(
  record: EngineDamageEventRecord,
): readonly DamageTimelineEvent[] {
  const tick = sanitizeTick(record.tick);
  const simTimeS = sanitizeSimTimeS(record.sim_time_s);
  const loadN =
    record.window_load && Number.isFinite(record.window_load.value)
      ? record.window_load.value
      : null;
  const thresholdN =
    record.break_threshold && Number.isFinite(record.break_threshold.value)
      ? record.break_threshold.value
      : null;
  const overloadRatio =
    record.load_ratio !== undefined &&
    record.load_ratio !== null &&
    Number.isFinite(record.load_ratio)
      ? record.load_ratio
      : loadN !== null && thresholdN !== null && thresholdN > 0
        ? loadN / thresholdN
        : null;
  const windowS =
    record.window_s !== undefined && Number.isFinite(record.window_s) && record.window_s > 0
      ? record.window_s
      : null;
  const disabledSubsystems = [...(record.disabled_subsystems ?? [])];
  const disabledActuators = [...(record.disabled_actuators ?? [])];
  const triggeredKos = [...(record.triggered_kos ?? [])];
  const worldPosition = toWorldPosition(record.world_position_m);

  const loadSummary = formatDamageLoadSummary(loadN, thresholdN, overloadRatio);
  const windowSuffix = windowS !== null ? ` · 창 ${windowS.toFixed(3)} s` : "";
  const results: DamageTimelineEvent[] = [];

  if (record.cause === "over_threshold") {
    const primaryCategory: DamageEventCategory =
      triggeredKos.length > 0 && disabledSubsystems.length === 0 ? "ko" : "joint_break";
    const jointLabel = record.joint_id ?? record.body_id;
    results.push({
      id: `dmg-${record.sequence}-break-${tick}-${record.faction}-${jointLabel}`,
      category: primaryCategory,
      tick,
      simTimeS,
      victim: record.faction,
      attacker: record.attacker ?? null,
      jointId: record.joint_id ?? null,
      bodyId: record.body_id,
      cause: "over_threshold",
      loadN,
      thresholdN,
      overloadRatio,
      windowS,
      disabledSubsystems,
      disabledActuators,
      functionLosses: primaryCategory === "ko" ? triggeredKos : [],
      worldPosition,
      label: record.note_ko,
      detailKo: loadSummary
        ? `${loadSummary}${windowSuffix} · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`
        : `${DAMAGE_EVENTS_RULE_LABEL} · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`,
      badge: "sim",
      simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
      safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
      sourceMarkerKind:
        primaryCategory === "ko" ? "critical_ko_break" : "opponent_contact_break",
    });

    if (disabledSubsystems.length > 0 || disabledActuators.length > 0) {
      const lossNames = triggeredKos.map((k) => FUNCTION_LOSS_LABELS_KO[k]).join(", ");
      const targets =
        disabledSubsystems.length > 0
          ? disabledSubsystems.join(", ")
          : disabledActuators.join(", ");
      results.push({
        id: `dmg-${record.sequence}-fnloss-${tick}-${record.faction}-${record.body_id}`,
        category: triggeredKos.length > 0 ? "ko" : "function_loss",
        tick,
        simTimeS,
        victim: record.faction,
        attacker: record.attacker ?? null,
        jointId: record.joint_id ?? null,
        bodyId: record.body_id,
        cause: "subtree_detached",
        loadN,
        thresholdN,
        overloadRatio,
        windowS,
        disabledSubsystems,
        disabledActuators,
        functionLosses: triggeredKos,
        worldPosition,
        label:
          triggeredKos.length > 0
            ? `KO · ${lossNames}: ${formatFactionSlotLabel(record.faction)} (${targets})`
            : `기능 상실: ${formatFactionSlotLabel(record.faction)} (${targets})`,
        detailKo: `정지 부품 ${targets} · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`,
        badge: "sim",
        simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
        safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
        sourceMarkerKind: triggeredKos.length > 0 ? "critical_ko_break" : "structural_break",
      });
    }
  } else if (record.cause === "subtree_detached") {
    const hasKo = triggeredKos.length > 0;
    const lossNames = triggeredKos.map((k) => FUNCTION_LOSS_LABELS_KO[k]).join(", ");
    results.push({
      id: `dmg-${record.sequence}-detach-${tick}-${record.faction}-${record.body_id}`,
      category: hasKo ? "ko" : "function_loss",
      tick,
      simTimeS,
      victim: record.faction,
      attacker: record.attacker ?? null,
      jointId: record.joint_id ?? null,
      bodyId: record.body_id,
      cause: "subtree_detached",
      loadN,
      thresholdN,
      overloadRatio,
      windowS,
      disabledSubsystems,
      disabledActuators,
      functionLosses: triggeredKos,
      worldPosition,
      label: hasKo ? `${record.note_ko} (${lossNames})` : record.note_ko,
      detailKo: `하위 부품 분리 · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`,
      badge: "sim",
      simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
      safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
      sourceMarkerKind: hasKo ? "critical_ko_break" : "structural_break",
    });
  } else {
    // overturned
    const hasKo = triggeredKos.length > 0;
    results.push({
      id: `dmg-${record.sequence}-overturn-${tick}-${record.faction}-${record.body_id}`,
      category: hasKo ? "ko" : "function_loss",
      tick,
      simTimeS,
      victim: record.faction,
      attacker: record.attacker ?? null,
      jointId: null,
      bodyId: record.body_id,
      cause: "overturned",
      loadN: null,
      thresholdN: null,
      overloadRatio: null,
      windowS,
      disabledSubsystems,
      disabledActuators,
      functionLosses: triggeredKos.length > 0 ? triggeredKos : ["overturn"],
      worldPosition,
      label: record.note_ko,
      detailKo: `차체 뒤집힘 규칙 · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`,
      badge: "sim",
      simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
      safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
      sourceMarkerKind: hasKo ? "critical_ko_break" : null,
    });
  }

  return results;
}

/**
 * Extract combat break events from raw protocol `Frame[]` stream (V4 read-only).
 * Strictly ignores intended `SeparationEvent` (`kind === "separation"` / `reason === "intended_separation"`).
 */
export function extractBreakDamageEventsFromFrames(
  frames: readonly Frame[],
  options: {
    readonly resolveFaction?: (jointId: string) => CombatPlayerSlot | null;
    readonly resolveWorldPosition?: (frame: Frame, jointId: string) => WorldPosition | null;
  } = {},
): readonly DamageTimelineEvent[] {
  const events: DamageTimelineEvent[] = [];
  const seenIds = new Set<string>();

  for (const frame of frames) {
    if (!frame.events || frame.events.length === 0) continue;
    for (const ev of frame.events) {
      // Strictly exclude intended stage separations (X-08 / X-09).
      if ((ev as SeparationEvent).kind === "separation") continue;
      if (ev.kind !== "break") continue;
      const breakEv = ev as BreakEvent;
      const id = `frame-break-${breakEv.joint}@${frame.tick}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const victim = options.resolveFaction ? options.resolveFaction(breakEv.joint) : null;
      const attacker: CombatPlayerSlot | null =
        victim === "p1" ? "p2" : victim === "p2" ? "p1" : null;
      const rawLoad = typeof breakEv.load === "number" ? breakEv.load : breakEv.load.value;
      const rawThreshold =
        typeof breakEv.threshold === "number" ? breakEv.threshold : breakEv.threshold.value;
      const loadN = Number.isFinite(rawLoad) ? rawLoad : null;
      const thresholdN = Number.isFinite(rawThreshold) ? rawThreshold : null;
      const overloadRatio =
        loadN !== null && thresholdN !== null && thresholdN > 0 ? loadN / thresholdN : null;
      const loadSummary = formatDamageLoadSummary(loadN, thresholdN, overloadRatio);
      const worldPosition = options.resolveWorldPosition
        ? options.resolveWorldPosition(frame, breakEv.joint)
        : null;

      events.push({
        id,
        category: "joint_break",
        tick: sanitizeTick(frame.tick),
        simTimeS: sanitizeSimTimeS(frame.sim_time_s),
        victim,
        attacker,
        jointId: breakEv.joint,
        bodyId: null,
        cause: "over_threshold",
        loadN,
        thresholdN,
        overloadRatio,
        windowS: null,
        disabledSubsystems: [],
        disabledActuators: [],
        functionLosses: [],
        worldPosition,
        label: `결합 파단: '${breakEv.joint}'`,
        detailKo: loadSummary
          ? `${loadSummary} · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`
          : `임계 하중 초과 · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}`,
        badge: "sim",
        simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
        safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
        sourceMarkerKind: "structural_break",
      });
    }
  }

  return events.sort(compareDamageEvents);
}

/**
 * Merge and deduplicate damage events from multiple sources (already-normalized
 * `DamageTimelineEvent`, SC-13 `CombatDamageEvent`, CB-05b `EngineDamageEventRecord`,
 * CB-07c `EngineCombatHitMarkerRecord`) in deterministic tick-ascending order.
 */
export function normalizeDamageTimelineEvents(input: {
  readonly events?: readonly DamageTimelineEvent[];
  readonly combatDamageEvents?: readonly CombatDamageEvent[];
  readonly engineDamageEvents?: readonly EngineDamageEventRecord[];
  readonly engineHitMarkers?: readonly EngineCombatHitMarkerRecord[];
}): readonly DamageTimelineEvent[] {
  const byId = new Map<string, DamageTimelineEvent>();
  const add = (ev: DamageTimelineEvent): void => {
    if (!byId.has(ev.id)) {
      byId.set(ev.id, ev);
    }
  };

  for (const ev of input.events ?? []) {
    add({
      ...ev,
      tick: sanitizeTick(ev.tick),
      simTimeS: sanitizeSimTimeS(ev.simTimeS),
      badge: "sim",
      simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
      safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
    });
  }
  for (const ev of input.combatDamageEvents ?? []) {
    add(fromCombatDamageEvent(ev));
  }
  for (const rec of input.engineHitMarkers ?? []) {
    add(fromEngineHitMarker(rec));
  }
  for (const rec of input.engineDamageEvents ?? []) {
    for (const ev of fromEngineDamageEvent(rec)) {
      add(ev);
    }
  }

  return Array.from(byId.values()).sort(compareDamageEvents);
}

/** Count damage events by category. */
export function countDamageEvents(events: readonly DamageTimelineEvent[]): DamageEventCounts {
  let impact = 0;
  let joint_break = 0;
  let function_loss = 0;
  let ko = 0;
  for (const ev of events) {
    switch (ev.category) {
      case "impact":
        impact += 1;
        break;
      case "joint_break":
        joint_break += 1;
        break;
      case "function_loss":
        function_loss += 1;
        break;
      case "ko":
        ko += 1;
        break;
    }
  }
  return {
    total: events.length,
    impact,
    joint_break,
    function_loss,
    ko,
  };
}

/** Filter damage events by category set and victim faction without mutating inputs. */
export function filterDamageEvents(
  events: readonly DamageTimelineEvent[],
  filter: DamageEventsFilter,
): readonly DamageTimelineEvent[] {
  const allowAllCategories = filter.categories.length === 0;
  const catSet = new Set(filter.categories);
  return events.filter((ev) => {
    if (!allowAllCategories && !catSet.has(ev.category)) return false;
    if (filter.faction !== "all" && ev.victim !== filter.faction) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// 4. Timeline markers, alignment verification & viewport overlay projection (V4)
// ---------------------------------------------------------------------------

/**
 * Build positioned timeline rail markers for `events`.
 * Guarantees a strict 1:1 `(eventId, tick, simTimeS)` match with the event log.
 */
export function buildDamageTimelineMarkers(params: {
  readonly events: readonly DamageTimelineEvent[];
  readonly minTick?: number;
  readonly maxTick?: number;
  readonly durationS?: number;
  readonly selectedEventId?: string | null;
  readonly currentTick?: number | null;
  readonly p1Name?: string;
  readonly p2Name?: string;
}): readonly DamageTimelineMarker[] {
  const {
    events,
    selectedEventId = null,
    currentTick = null,
    p1Name = DAMAGE_EVENTS_COPY.factionLabels.p1,
    p2Name = DAMAGE_EVENTS_COPY.factionLabels.p2,
  } = params;

  if (events.length === 0) return [];

  const derivedMinTick = params.minTick ?? 0;
  const highestEventTick = events.reduce((acc, ev) => Math.max(acc, ev.tick), derivedMinTick);
  const derivedMaxTick = Math.max(params.maxTick ?? highestEventTick, highestEventTick);
  const tickSpan = derivedMaxTick - derivedMinTick;

  const highestEventTime = events.reduce((acc, ev) => Math.max(acc, ev.simTimeS), 0);
  const derivedDurationS = Math.max(params.durationS ?? highestEventTime, highestEventTime);

  return events.map((ev) => {
    let normalizedPosition = 0;
    if (tickSpan > 0) {
      normalizedPosition = Math.max(0, Math.min(1, (ev.tick - derivedMinTick) / tickSpan));
    } else if (derivedDurationS > 0) {
      normalizedPosition = Math.max(0, Math.min(1, ev.simTimeS / derivedDurationS));
    }

    const selected = selectedEventId === ev.id;
    const activeAtPlayhead = currentTick !== null && currentTick === ev.tick;
    const glyph = DAMAGE_CATEGORY_GLYPHS[ev.category];
    const categoryLabelKo = DAMAGE_CATEGORY_LABELS_KO[ev.category];
    const factionText = formatFactionSlotLabel(ev.victim, p1Name, p2Name);
    const timeText = formatDamageTimeS(ev.simTimeS);
    const tooltipKo = `${glyph} ${categoryLabelKo} · ${ev.label} · ${timeText} (tick ${ev.tick}) · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL} [${DAMAGE_EVENTS_COPY.v5SimLabel}]`;
    const ariaLabelKo = `${categoryLabelKo} 이벤트로 이동: ${ev.label}, ${factionText}, 시뮬 시각 ${timeText}, 틱 ${ev.tick}, ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}, 시뮬`;

    return {
      markerId: `marker:${ev.id}`,
      eventId: ev.id,
      category: ev.category,
      glyph,
      categoryLabelKo,
      tick: ev.tick,
      simTimeS: ev.simTimeS,
      normalizedPosition,
      victim: ev.victim,
      selected,
      activeAtPlayhead,
      colorToken: tokenForDamageCategory(ev.category, selected),
      badge: "sim",
      simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
      label: ev.label,
      tooltipKo,
      ariaLabelKo,
    };
  });
}

/**
 * Verify CB-05c DoD invariant: every event log entry has a corresponding timeline
 * marker with the exact same `tick` and `simTimeS` (within floating-point zero delta).
 */
export function verifyEventMarkerAlignment(
  events: readonly DamageTimelineEvent[],
  markers: readonly DamageTimelineMarker[],
): DamageAlignmentReport {
  const mismatches: string[] = [];
  if (events.length !== markers.length) {
    mismatches.push(
      `Event count (${events.length}) differs from marker count (${markers.length})`,
    );
  }

  const markerByEventId = new Map<string, DamageTimelineMarker>();
  for (const m of markers) {
    if (markerByEventId.has(m.eventId)) {
      mismatches.push(`Duplicate timeline marker for eventId=${m.eventId}`);
    }
    markerByEventId.set(m.eventId, m);
  }

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const marker = markerByEventId.get(ev.id);
    if (!marker) {
      mismatches.push(`Missing timeline marker for eventId=${ev.id}`);
      continue;
    }
    if (marker.tick !== ev.tick) {
      mismatches.push(
        `Tick mismatch for eventId=${ev.id}: log=${ev.tick}, marker=${marker.tick}`,
      );
    }
    if (marker.simTimeS !== ev.simTimeS) {
      mismatches.push(
        `Timestamp mismatch for eventId=${ev.id}: log=${ev.simTimeS}, marker=${marker.simTimeS}`,
      );
    }
    if (marker.category !== ev.category) {
      mismatches.push(
        `Category mismatch for eventId=${ev.id}: log=${ev.category}, marker=${marker.category}`,
      );
    }
    const positionalMarker = markers[i];
    if (positionalMarker && positionalMarker.eventId !== ev.id) {
      mismatches.push(
        `Ordering mismatch at index ${i}: log=${ev.id}, marker=${positionalMarker.eventId}`,
      );
    }
  }

  return {
    aligned: mismatches.length === 0,
    eventCount: events.length,
    markerCount: markers.length,
    mismatches,
  };
}

/**
 * Project active or selected combat damage events into screen-space viewport overlay
 * markers + SVG primitives (read-only V4 visual presentation — NEVER alters trajectories).
 */
export function evaluateDamageViewportOverlay(params: {
  readonly events: readonly DamageTimelineEvent[];
  readonly currentTick: number | null;
  readonly currentSimTimeS: number;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly selectedEventId?: string | null;
  readonly config?: Partial<DamageOverlayConfig>;
}): DamageOverlayFrame {
  const config: DamageOverlayConfig = {
    ...DEFAULT_DAMAGE_OVERLAY_CONFIG,
    ...params.config,
  };
  const activeWindowS =
    Number.isFinite(config.activeWindowS) && config.activeWindowS > 0
      ? config.activeWindowS
      : DEFAULT_DAMAGE_OVERLAY_CONFIG.activeWindowS;

  const markers: DamageViewportMarker[] = [];
  const rings: DamageOverlaySvgRing[] = [];
  const labels: DamageOverlaySvgLabel[] = [];

  for (const ev of params.events) {
    if (!ev.worldPosition) continue;
    const selected = params.selectedEventId === ev.id;
    const ageS = params.currentSimTimeS - ev.simTimeS;
    const inActiveWindow = ageS >= 0 && ageS <= activeWindowS;
    const shouldRender = inActiveWindow || (selected && config.pinSelectedEvent);
    if (!shouldRender) continue;

    const screenPosition = projectWorldToScreen(
      ev.worldPosition,
      params.camera,
      params.viewport,
    );
    const clampedAge = Math.max(0, Math.min(activeWindowS, ageS));
    const progress = inActiveWindow ? clampedAge / activeWindowS : 0;
    const intensity = inActiveWindow ? Math.max(0.25, 1 - progress * 0.75) : 0.9;
    const radiusPx =
      config.minRadiusPx +
      (config.maxRadiusPx - config.minRadiusPx) * (inActiveWindow ? progress : 0.35);
    const colorToken = tokenForDamageCategory(ev.category, selected);
    const glyph = DAMAGE_CATEGORY_GLYPHS[ev.category];
    const categoryLabelKo = DAMAGE_CATEGORY_LABELS_KO[ev.category];
    const loadSummary = formatDamageLoadSummary(ev.loadN, ev.thresholdN, ev.overloadRatio);
    const metricSummaryKo = loadSummary
      ? `${formatDamageTimeS(ev.simTimeS)} · ${loadSummary} · ${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL} [${DAMAGE_EVENTS_COPY.v5SimLabel}]`
      : `${formatDamageTimeS(ev.simTimeS)} · ${ev.detailKo} [${DAMAGE_EVENTS_COPY.v5SimLabel}]`;

    markers.push({
      markerId: `overlay:${ev.id}`,
      eventId: ev.id,
      category: ev.category,
      glyph,
      categoryLabelKo,
      tick: ev.tick,
      simTimeS: ev.simTimeS,
      ageS,
      progress,
      intensity,
      phase: inActiveWindow ? "active" : "pinned",
      selected,
      worldPosition: { ...ev.worldPosition },
      screenPosition,
      visible: screenPosition.visible,
      radiusPx,
      colorToken,
      badge: "sim",
      simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
      safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
      label: ev.label,
      metricSummaryKo,
    });

    if (screenPosition.visible) {
      rings.push({
        eventId: ev.id,
        cx: screenPosition.x,
        cy: screenPosition.y,
        r: radiusPx,
        strokeToken: colorToken,
        opacity: intensity,
        ...(ev.category === "function_loss" ? { strokeDasharray: "4 2" } : {}),
      });
      labels.push({
        eventId: ev.id,
        x: screenPosition.x + radiusPx + 6,
        y: screenPosition.y - 4,
        text: `${glyph} ${categoryLabelKo} · ${formatDamageTimeS(ev.simTimeS)}`,
        subtext: `${ev.label} (${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL} · 시뮬)`,
        fillToken: DAMAGE_EVENT_TOKENS.labelText,
        bgToken: DAMAGE_EVENT_TOKENS.labelBg,
        borderToken: colorToken,
        opacity: intensity,
      });
    }
  }

  return {
    currentTick: params.currentTick,
    currentSimTimeS: params.currentSimTimeS,
    markers,
    svg: { rings, labels },
    safetyLabel: DAMAGE_EVENTS_SAFETY_BANNER,
    simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
    v4ReadOnlyNotice: DAMAGE_OVERLAY_V4_NOTICE,
    outOfModelItems: DAMAGE_EVENTS_OUT_OF_MODEL_ITEMS,
  };
}

// ---------------------------------------------------------------------------
// 5. Safety-line & V1 / V4 / V5 text audit helper
// ---------------------------------------------------------------------------

/**
 * Audit rendered CB-05c damage timeline text against safety-line & V1/V5 invariants.
 * Returns violation strings (empty array = clean).
 */
export function auditDamageEventsText(text: string): readonly string[] {
  const violations: string[] = [];

  if (!text.includes(DAMAGE_EVENTS_SAFETY_BANNER)) {
    violations.push(`Missing mandatory safety banner: "${DAMAGE_EVENTS_SAFETY_BANNER}"`);
  }
  if (!text.includes(DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL)) {
    violations.push(
      `Missing mandatory simplified model label: "${DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL}"`,
    );
  }
  for (const phrase of FORBIDDEN_COMBAT_UI_PHRASES) {
    if (text.toLowerCase().includes(phrase.toLowerCase())) {
      violations.push(`Forbidden combat/V1 phrase present: "${phrase}"`);
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// 6. Stateful controller (`DamageEventsTimelineController`)
// ---------------------------------------------------------------------------

export interface DamageEventsTimelineControllerInit {
  readonly events?: readonly DamageTimelineEvent[];
  readonly combatDamageEvents?: readonly CombatDamageEvent[];
  readonly engineDamageEvents?: readonly EngineDamageEventRecord[];
  readonly engineHitMarkers?: readonly EngineCombatHitMarkerRecord[];
  readonly minTick?: number;
  readonly maxTick?: number;
  readonly durationS?: number;
  readonly currentTick?: number | null;
  readonly currentSimTimeS?: number;
  readonly selectedEventId?: string | null;
  readonly filter?: Partial<DamageEventsFilter>;
  readonly trajectoryHash?: string | null;
  readonly replayHash?: string | null;
  readonly p1Name?: string;
  readonly p2Name?: string;
  /** Optional X-02b `TimelineController` bound for jump-to-tick synchronization (V4 read-only). */
  readonly timelineController?: TimelineController | null;
  /** Optional callback invoked whenever the user selects/jumps to a damage event tick. */
  readonly onJumpToTick?: (tick: number, event: DamageTimelineEvent) => void;
}

type DamageStateListener = (state: DamageEventsTimelineState) => void;

/**
 * Stateful controller for CB-05c `DamageEventsTimeline`.
 *
 * Coordinates:
 * - Normalized chronological damage event store (impact, joint_break, function_loss, ko)
 * - Category & faction filters
 * - Selection, prev/next event stepping, and jump-to-tick sync with `TimelineController`
 * - Exact alignment between event log and timeline markers
 * - Strict V4 read-only invariance (never mutates `Project`, `Frame[]`, or trajectory hashes)
 */
export class DamageEventsTimelineController {
  private state: DamageEventsTimelineState;
  private readonly listeners = new Set<DamageStateListener>();
  private readonly timelineController: TimelineController | null;
  private readonly onJumpToTickCallback:
    | ((tick: number, event: DamageTimelineEvent) => void)
    | null;
  private timelineUnsubscribe: (() => void) | null = null;

  constructor(init: DamageEventsTimelineControllerInit = {}) {
    this.timelineController = init.timelineController ?? null;
    this.onJumpToTickCallback = init.onJumpToTick ?? null;

    const events = normalizeDamageTimelineEvents({
      events: init.events,
      combatDamageEvents: init.combatDamageEvents,
      engineDamageEvents: init.engineDamageEvents,
      engineHitMarkers: init.engineHitMarkers,
    });

    const filter: DamageEventsFilter = {
      categories: init.filter?.categories ? [...init.filter.categories] : [],
      faction: init.filter?.faction ?? "all",
    };

    const tlState = this.timelineController ? this.timelineController.state : null;
    const minTick = init.minTick ?? tlState?.minTick ?? 0;
    const highestTick = events.reduce((acc, ev) => Math.max(acc, ev.tick), minTick);
    const maxTick = Math.max(init.maxTick ?? tlState?.maxTick ?? highestTick, highestTick);
    const highestTime = events.reduce((acc, ev) => Math.max(acc, ev.simTimeS), 0);
    const durationS = Math.max(
      init.durationS ?? tlState?.computedDurationS ?? highestTime,
      highestTime,
    );
    const currentTick = init.currentTick !== undefined ? init.currentTick : (tlState?.currentTick ?? null);
    const currentSimTimeS =
      init.currentSimTimeS !== undefined ? init.currentSimTimeS : (tlState?.currentSimTimeS ?? 0);
    const p1Name = init.p1Name ?? DAMAGE_EVENTS_COPY.factionLabels.p1;
    const p2Name = init.p2Name ?? DAMAGE_EVENTS_COPY.factionLabels.p2;

    this.state = this.computeState({
      events,
      filter,
      selectedEventId: init.selectedEventId ?? null,
      currentTick,
      currentSimTimeS,
      minTick,
      maxTick,
      durationS,
      trajectoryHash: init.trajectoryHash ?? null,
      replayHash: init.replayHash ?? null,
      p1Name,
      p2Name,
      lastJumpedTick: null,
      announcement: "",
    });

    if (this.timelineController) {
      this.timelineUnsubscribe = this.timelineController.subscribe((nextTlState) => {
        this.syncFromTimelineState(nextTlState);
      });
    }
  }

  dispose(): void {
    if (this.timelineUnsubscribe) {
      this.timelineUnsubscribe();
      this.timelineUnsubscribe = null;
    }
    this.listeners.clear();
  }

  getState(): DamageEventsTimelineState {
    return this.state;
  }

  subscribe(listener: DamageStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private computeState(base: {
    readonly events: readonly DamageTimelineEvent[];
    readonly filter: DamageEventsFilter;
    readonly selectedEventId: string | null;
    readonly currentTick: number | null;
    readonly currentSimTimeS: number;
    readonly minTick: number;
    readonly maxTick: number;
    readonly durationS: number;
    readonly trajectoryHash: string | null;
    readonly replayHash: string | null;
    readonly p1Name: string;
    readonly p2Name: string;
    readonly lastJumpedTick: number | null;
    readonly announcement: string;
  }): DamageEventsTimelineState {
    const filteredEvents = filterDamageEvents(base.events, base.filter);
    const selectedStillVisible =
      base.selectedEventId !== null &&
      filteredEvents.some((ev) => ev.id === base.selectedEventId);
    const selectedEventId = selectedStillVisible ? base.selectedEventId : null;
    const counts = countDamageEvents(base.events);
    const markers = buildDamageTimelineMarkers({
      events: filteredEvents,
      minTick: base.minTick,
      maxTick: base.maxTick,
      durationS: base.durationS,
      selectedEventId,
      currentTick: base.currentTick,
      p1Name: base.p1Name,
      p2Name: base.p2Name,
    });

    return {
      events: base.events,
      filteredEvents,
      markers,
      counts,
      filter: base.filter,
      selectedEventId,
      currentTick: base.currentTick,
      currentSimTimeS: base.currentSimTimeS,
      minTick: base.minTick,
      maxTick: base.maxTick,
      durationS: base.durationS,
      trajectoryHash: base.trajectoryHash,
      replayHash: base.replayHash,
      p1Name: base.p1Name,
      p2Name: base.p2Name,
      safetyBanner: DAMAGE_EVENTS_SAFETY_BANNER,
      bannerLocked: true,
      simplifiedModelLabel: DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
      v4ReadOnlyNotice: DAMAGE_OVERLAY_V4_NOTICE,
      lastJumpedTick: base.lastJumpedTick,
      announcement: base.announcement,
    };
  }

  private commit(next: DamageEventsTimelineState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  /** Replace the loaded damage event list (e.g. when switching replay runs). */
  setEvents(
    events: readonly DamageTimelineEvent[],
    bounds?: {
      readonly minTick?: number;
      readonly maxTick?: number;
      readonly durationS?: number;
      readonly trajectoryHash?: string | null;
      readonly replayHash?: string | null;
    },
  ): void {
    const normalized = normalizeDamageTimelineEvents({ events });
    const minTick = bounds?.minTick ?? this.state.minTick;
    const highestTick = normalized.reduce((acc, ev) => Math.max(acc, ev.tick), minTick);
    const maxTick = Math.max(bounds?.maxTick ?? highestTick, highestTick);
    const highestTime = normalized.reduce((acc, ev) => Math.max(acc, ev.simTimeS), 0);
    const durationS = Math.max(bounds?.durationS ?? highestTime, highestTime);

    this.commit(
      this.computeState({
        ...this.state,
        events: normalized,
        minTick,
        maxTick,
        durationS,
        trajectoryHash:
          bounds?.trajectoryHash !== undefined ? bounds.trajectoryHash : this.state.trajectoryHash,
        replayHash: bounds?.replayHash !== undefined ? bounds.replayHash : this.state.replayHash,
        announcement: `피해 이벤트 ${normalized.length}건 불러옴`,
      }),
    );
  }

  /** Synchronize playhead cursor and bounds from an X-02b `TimelineState` snapshot (read-only). */
  syncFromTimelineState(tlState: TimelineState): void {
    const minTick = tlState.minTick ?? this.state.minTick;
    const highestEventTick = this.state.events.reduce((acc, ev) => Math.max(acc, ev.tick), minTick);
    const maxTick = Math.max(tlState.maxTick ?? highestEventTick, highestEventTick);
    const highestEventTime = this.state.events.reduce((acc, ev) => Math.max(acc, ev.simTimeS), 0);
    const durationS = Math.max(tlState.computedDurationS, highestEventTime);

    if (
      tlState.currentTick === this.state.currentTick &&
      tlState.currentSimTimeS === this.state.currentSimTimeS &&
      minTick === this.state.minTick &&
      maxTick === this.state.maxTick &&
      durationS === this.state.durationS
    ) {
      return;
    }

    this.commit(
      this.computeState({
        ...this.state,
        currentTick: tlState.currentTick,
        currentSimTimeS: tlState.currentSimTimeS,
        minTick,
        maxTick,
        durationS,
      }),
    );
  }

  /** Set playhead position directly when no `TimelineController` is attached. */
  setPlayhead(tick: number | null, simTimeS: number): void {
    this.commit(
      this.computeState({
        ...this.state,
        currentTick: tick === null ? null : sanitizeTick(tick),
        currentSimTimeS: sanitizeSimTimeS(simTimeS),
      }),
    );
  }

  /** Toggle a category filter chip (empty array = all categories active). */
  toggleCategoryFilter(category: DamageEventCategory): void {
    const existing = new Set(this.state.filter.categories);
    if (existing.has(category)) {
      existing.delete(category);
    } else {
      existing.add(category);
    }
    const categories = DAMAGE_EVENT_CATEGORIES.filter((c) => existing.has(c));
    this.commit(
      this.computeState({
        ...this.state,
        filter: { ...this.state.filter, categories },
        announcement: `${DAMAGE_CATEGORY_LABELS_KO[category]} 필터 전환`,
      }),
    );
  }

  /** Set explicit category filter list (`[]` resets to all categories). */
  setCategoryFilter(categories: readonly DamageEventCategory[]): void {
    const unique = DAMAGE_EVENT_CATEGORIES.filter((c) => categories.includes(c));
    this.commit(
      this.computeState({
        ...this.state,
        filter: { ...this.state.filter, categories: unique },
        announcement:
          unique.length === 0
            ? "모든 피해 이벤트 유형 표시"
            : `필터 적용: ${unique.map((c) => DAMAGE_CATEGORY_LABELS_KO[c]).join(", ")}`,
      }),
    );
  }

  /** Filter by victim faction (`"all"` | `"p1"` | `"p2"`). */
  setFactionFilter(faction: CombatPlayerSlot | "all"): void {
    if (this.state.filter.faction === faction) return;
    this.commit(
      this.computeState({
        ...this.state,
        filter: { ...this.state.filter, faction },
        announcement:
          faction === "all"
            ? "양 진영 피해 이벤트 표시"
            : `${formatFactionSlotLabel(faction, this.state.p1Name, this.state.p2Name)} 피해 이벤트만 표시`,
      }),
    );
  }

  /** Clear all active category & faction filters. */
  resetFilters(): void {
    this.commit(
      this.computeState({
        ...this.state,
        filter: { categories: [], faction: "all" },
        announcement: "피해 이벤트 필터 초기화",
      }),
    );
  }

  /**
   * Select a damage event by ID and jump the replay timeline to its exact recorded tick.
   * Preserves V4 read-only invariance (scrubs playback cursor only; never alters trajectories).
   */
  selectEventAndJump(eventId: string): DamageTimelineEvent | null {
    const target = this.state.filteredEvents.find((ev) => ev.id === eventId)
      ?? this.state.events.find((ev) => ev.id === eventId);
    if (!target) return null;

    if (this.timelineController) {
      this.timelineController.scrubToTick(target.tick);
    }

    const tlState = this.timelineController ? this.timelineController.state : null;
    const syncedTick = tlState?.currentTick ?? target.tick;
    const syncedTime =
      tlState && tlState.currentTick !== null ? tlState.currentSimTimeS : target.simTimeS;

    this.commit(
      this.computeState({
        ...this.state,
        selectedEventId: target.id,
        currentTick: syncedTick,
        currentSimTimeS: syncedTime,
        lastJumpedTick: target.tick,
        announcement: `${DAMAGE_CATEGORY_LABELS_KO[target.category]} 이벤트로 이동: ${target.label}, ${formatDamageTimeS(target.simTimeS)}, tick ${target.tick}`,
      }),
    );

    this.onJumpToTickCallback?.(target.tick, target);
    return target;
  }

  /** Jump to the next filtered damage event after the current selection or playhead. */
  jumpToNextEvent(): DamageTimelineEvent | null {
    const list = this.state.filteredEvents;
    if (list.length === 0) return null;

    if (this.state.selectedEventId !== null) {
      const idx = list.findIndex((ev) => ev.id === this.state.selectedEventId);
      if (idx >= 0 && idx + 1 < list.length) {
        return this.selectEventAndJump(list[idx + 1]!.id);
      }
      return null;
    }

    const curTick = this.state.currentTick;
    const next =
      curTick === null ? list[0] : list.find((ev) => ev.tick > curTick) ?? null;
    return next ? this.selectEventAndJump(next.id) : null;
  }

  /** Jump to the previous filtered damage event before the current selection or playhead. */
  jumpToPreviousEvent(): DamageTimelineEvent | null {
    const list = this.state.filteredEvents;
    if (list.length === 0) return null;

    if (this.state.selectedEventId !== null) {
      const idx = list.findIndex((ev) => ev.id === this.state.selectedEventId);
      if (idx > 0) {
        return this.selectEventAndJump(list[idx - 1]!.id);
      }
      return null;
    }

    const curTick = this.state.currentTick;
    if (curTick === null) {
      return this.selectEventAndJump(list[list.length - 1]!.id);
    }
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]!.tick < curTick) {
        return this.selectEventAndJump(list[i]!.id);
      }
    }
    return null;
  }

  /** Clear event selection without altering playhead or trajectory state. */
  clearSelection(): void {
    if (this.state.selectedEventId === null) return;
    this.commit(
      this.computeState({
        ...this.state,
        selectedEventId: null,
        announcement: "피해 이벤트 선택 해제",
      }),
    );
  }

  /** Verify 1:1 timestamp/tick alignment between filtered event log and timeline markers. */
  verifyAlignment(): DamageAlignmentReport {
    return verifyEventMarkerAlignment(this.state.filteredEvents, this.state.markers);
  }

  /** Evaluate read-only viewport overlay markers for the current playhead and camera. */
  evaluateOverlay(
    camera: CameraState,
    viewport: ViewportSize,
    config?: Partial<DamageOverlayConfig>,
  ): DamageOverlayFrame {
    return evaluateDamageViewportOverlay({
      events: this.state.filteredEvents,
      currentTick: this.state.currentTick,
      currentSimTimeS: this.state.currentSimTimeS,
      camera,
      viewport,
      selectedEventId: this.state.selectedEventId,
      config,
    });
  }

  /**
   * V4 read-only guard: verify that interacting with this controller never mutated
   * a supplied `Project` or `Frame[]` reference (returns exact JSON equality check).
   */
  static verifyReadOnlySnapshot(
    beforeProjectJson: string,
    afterProject: Project,
    beforeFramesJson: string,
    afterFrames: readonly Frame[],
  ): boolean {
    return (
      beforeProjectJson === JSON.stringify(afterProject) &&
      beforeFramesJson === JSON.stringify(afterFrames)
    );
  }
}

// ---------------------------------------------------------------------------
// 7. React Component: `DamageEventsTimeline` (SC-13 S8 / CB-05c)
// ---------------------------------------------------------------------------

export interface DamageEventsTimelineProps {
  /** Controlled state snapshot (either `controller` or `state` may be supplied). */
  readonly controller?: DamageEventsTimelineController;
  readonly state?: DamageEventsTimelineState;
  readonly events?: readonly DamageTimelineEvent[];
  readonly minTick?: number;
  readonly maxTick?: number;
  readonly durationS?: number;
  readonly currentTick?: number | null;
  readonly currentSimTimeS?: number;
  readonly selectedEventId?: string | null;
  readonly p1Name?: string;
  readonly p2Name?: string;
  readonly onSelectEvent?: (event: DamageTimelineEvent) => void;
  readonly onJumpToTick?: (tick: number, event: DamageTimelineEvent) => void;
  readonly showFilters?: boolean;
  readonly className?: string;
}

function SafetyBannerIcon(): ReactElement {
  return createElement(
    "svg",
    {
      className: "kin-dmg-timeline__safety-icon",
      width: 14,
      height: 14,
      viewBox: "0 0 14 14",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
      "aria-hidden": "true",
    },
    createElement("circle", { cx: 7, cy: 7, r: 5.5 }),
    createElement("line", { x1: 3.3, y1: 10.7, x2: 10.7, y2: 3.3 }),
  );
}

/**
 * CB-05c Combat Damage Event Timeline UI component (`DamageEventsTimeline`).
 *
 * Renders:
 * 1. Mandatory, non-removable `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` safety banner (zero close/hide buttons).
 * 2. Header with `"단순화 모델"` tag and V5 `sim` (`시뮬`) badge.
 * 3. Category (`명중·접촉 ○`, `결합 파단 ✕`, `기능 상실 △`, `KO 결정 ■`) & faction filters.
 * 4. Horizontal timeline rail with playhead and clickable marker pins whose `(tick, simTimeS)` match
 *    the event log 1:1.
 * 5. Chronological event log with SI units (`s`, `N`, `x`), `단순화 모델` label, V5 `sim` badge,
 *    and click / ArrowUp / ArrowDown jump-to-tick navigation.
 * 6. Footer with V4 read-only trajectory notice and explicit CB-05c out-of-model exclusions.
 */
export function DamageEventsTimeline({
  controller,
  state: externalState,
  events: directEvents,
  minTick,
  maxTick,
  durationS,
  currentTick,
  currentSimTimeS,
  selectedEventId,
  p1Name,
  p2Name,
  onSelectEvent,
  onJumpToTick,
  showFilters = true,
  className,
}: DamageEventsTimelineProps): ReactElement {
  const [internalController] = useState<DamageEventsTimelineController | null>(() =>
    controller || externalState
      ? null
      : new DamageEventsTimelineController({
          events: directEvents ?? [],
          minTick,
          maxTick,
          durationS,
          currentTick,
          currentSimTimeS,
          selectedEventId,
          p1Name,
          p2Name,
          onJumpToTick,
        }),
  );

  const activeController = controller ?? internalController;

  const [snapshot, setSnapshot] = useState<DamageEventsTimelineState>(() => {
    if (externalState) return externalState;
    if (activeController) return activeController.getState();
    return new DamageEventsTimelineController({ events: directEvents ?? [] }).getState();
  });

  useEffect(() => {
    if (externalState) {
      setSnapshot(externalState);
      return;
    }
    if (!activeController) return;
    setSnapshot(activeController.getState());
    return activeController.subscribe((next) => {
      setSnapshot(next);
    });
  }, [activeController, externalState]);

  useEffect(() => {
    if (internalController && directEvents !== undefined) {
      internalController.setEvents(directEvents, { minTick, maxTick, durationS });
    }
  }, [internalController, directEvents, minTick, maxTick, durationS]);

  const st = externalState ?? snapshot;

  const handleSelectEvent = (ev: DamageTimelineEvent): void => {
    if (activeController) {
      activeController.selectEventAndJump(ev.id);
    } else {
      onJumpToTick?.(ev.tick, ev);
    }
    onSelectEvent?.(ev);
  };

  const handleKeyDownEventList = (
    e: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    const list = st.filteredEvents;
    if (list.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      const next = list[Math.min(list.length - 1, index + 1)];
      if (next) handleSelectEvent(next);
    } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      const prev = list[Math.max(0, index - 1)];
      if (prev) handleSelectEvent(prev);
    } else if (e.key === "Home") {
      e.preventDefault();
      handleSelectEvent(list[0]!);
    } else if (e.key === "End") {
      e.preventDefault();
      handleSelectEvent(list[list.length - 1]!);
    }
  };

  const tickSpan = st.maxTick - st.minTick;
  const playheadPercent =
    st.currentTick !== null && tickSpan > 0
      ? Math.max(0, Math.min(100, ((st.currentTick - st.minTick) / tickSpan) * 100))
      : st.durationS > 0
        ? Math.max(0, Math.min(100, (st.currentSimTimeS / st.durationS) * 100))
        : 0;

  const selectedIndex =
    st.selectedEventId !== null
      ? st.filteredEvents.findIndex((ev) => ev.id === st.selectedEventId)
      : -1;
  const canStepPrev =
    st.filteredEvents.length > 0 && (selectedIndex === -1 || selectedIndex > 0);
  const canStepNext =
    st.filteredEvents.length > 0 &&
    (selectedIndex === -1 || selectedIndex < st.filteredEvents.length - 1);

  const rootClassName = className ? `kin-dmg-timeline ${className}` : "kin-dmg-timeline";

  const filterButtons: ReactNode[] = [];
  if (showFilters && activeController) {
    filterButtons.push(
      createElement(
        "button",
        {
          key: "cat-all",
          type: "button",
          className: "kin-dmg-timeline__filter-btn",
          "aria-pressed": st.filter.categories.length === 0,
          "data-damage-filter-category": "all",
          onClick: () => activeController.setCategoryFilter([]),
        },
        `${DAMAGE_EVENTS_COPY.filterAll} (${st.counts.total})`,
      ),
    );
    for (const cat of DAMAGE_EVENT_CATEGORIES) {
      const active = st.filter.categories.includes(cat);
      filterButtons.push(
        createElement(
          "button",
          {
            key: `cat-${cat}`,
            type: "button",
            className: "kin-dmg-timeline__filter-btn",
            "aria-pressed": active,
            "data-damage-filter-category": cat,
            onClick: () => activeController.toggleCategoryFilter(cat),
          },
          `${DAMAGE_CATEGORY_GLYPHS[cat]} ${DAMAGE_CATEGORY_LABELS_KO[cat]} (${st.counts[cat]})`,
        ),
      );
    }
    const factionOptions: readonly { readonly id: CombatPlayerSlot | "all"; readonly label: string }[] = [
      { id: "all", label: DAMAGE_EVENTS_COPY.filterAllFactions },
      { id: "p1", label: st.p1Name },
      { id: "p2", label: st.p2Name },
    ];
    for (const opt of factionOptions) {
      filterButtons.push(
        createElement(
          "button",
          {
            key: `faction-${opt.id}`,
            type: "button",
            className: "kin-dmg-timeline__filter-btn",
            "aria-pressed": st.filter.faction === opt.id,
            "data-damage-filter-faction": opt.id,
            onClick: () => activeController.setFactionFilter(opt.id),
          },
          opt.label,
        ),
      );
    }
  }

  return createElement(
    "section",
    {
      className: rootClassName,
      "aria-label": DAMAGE_EVENTS_COPY.title,
      "data-damage-events-timeline": "1",
    },
    // 1. Mandatory non-removable safety banner (CB-07c / combat-safety-line.md)
    createElement(
      "div",
      {
        className: "kin-dmg-timeline__safety-banner",
        role: "note",
        "aria-label": "대결 모드 안전선 안내",
        "data-damage-safety-banner": "locked",
      },
      createElement(SafetyBannerIcon),
      createElement(
        "p",
        { className: "kin-dmg-timeline__safety-text" },
        DAMAGE_EVENTS_SAFETY_BANNER,
      ),
    ),

    // 2. Header with title, simplified model tag, and V5 sim badge
    createElement(
      "header",
      { className: "kin-dmg-timeline__header" },
      createElement(
        "div",
        { className: "kin-dmg-timeline__title-group" },
        createElement("h2", { className: "kin-dmg-timeline__title" }, DAMAGE_EVENTS_COPY.title),
        createElement(
          "span",
          {
            className: "kin-dmg-timeline__model-tag",
            "data-damage-simplified-label": "1",
          },
          DAMAGE_EVENTS_SIMPLIFIED_MODEL_LABEL,
        ),
      ),
      createElement(
        "div",
        { className: "kin-dmg-timeline__title-group" },
        createElement(ValueBadge, { kind: "sim" as Badge }),
        createElement(
          "span",
          {
            className: "kin-dmg-timeline__mono",
            "data-damage-event-count": String(st.filteredEvents.length),
          },
          `${st.filteredEvents.length}건`,
        ),
      ),
    ),

    // 3. Metadata & V4 read-only invariance strip
    createElement(
      "div",
      { className: "kin-dmg-timeline__meta-strip" },
      createElement(
        "span",
        { className: "kin-dmg-timeline__v4-notice", "data-damage-v4-notice": "1" },
        st.v4ReadOnlyNotice,
      ),
      createElement(
        "span",
        { className: "kin-dmg-timeline__mono", "data-damage-playhead": "1" },
        st.currentTick !== null
          ? `t = ${formatDamageTimeS(st.currentSimTimeS)} · tick ${st.currentTick}`
          : `t = ${formatDamageTimeS(st.currentSimTimeS)}`,
      ),
    ),

    // 4. Optional filter bar
    showFilters && activeController
      ? createElement(
          "div",
          {
            className: "kin-dmg-timeline__filters",
            role: "group",
            "aria-label": "피해 이벤트 필터",
            "data-damage-filters": "1",
          },
          ...filterButtons,
        )
      : null,

    // 5. Horizontal timeline rail with exact-timestamp marker pins + prev/next navigation
    createElement(
      "div",
      { className: "kin-dmg-timeline__rail-wrap", "data-damage-rail-wrap": "1" },
      createElement(
        "div",
        { className: "kin-dmg-timeline__rail-head" },
        createElement("span", null, DAMAGE_EVENTS_COPY.jumpHint),
        createElement(
          "span",
          { className: "kin-dmg-timeline__mono" },
          `0.000 s ~ ${formatDamageTimeS(st.durationS)}`,
        ),
      ),
      createElement(
        "div",
        {
          className: "kin-dmg-timeline__rail",
          role: "group",
          "aria-label": "피해 이벤트 타임라인 표식",
          "data-damage-rail": "1",
        },
        createElement("div", { className: "kin-dmg-timeline__track", "aria-hidden": "true" }),
        createElement("div", {
          className: "kin-dmg-timeline__playhead",
          style: { left: `${playheadPercent.toFixed(2)}%` },
          "aria-hidden": "true",
          "data-damage-playhead-bar": "1",
        }),
        ...st.markers.map((marker) => {
          const ev = st.filteredEvents.find((item) => item.id === marker.eventId);
          return createElement(
            "button",
            {
              key: marker.markerId,
              type: "button",
              className: [
                "kin-dmg-timeline__marker-pin",
                `kin-dmg-timeline__marker-pin--${marker.category}`,
                marker.selected ? "kin-dmg-timeline__marker-pin--selected" : "",
              ]
                .filter(Boolean)
                .join(" "),
              style: { left: `${(marker.normalizedPosition * 100).toFixed(2)}%` },
              title: marker.tooltipKo,
              "aria-label": marker.ariaLabelKo,
              "aria-pressed": marker.selected,
              "data-damage-marker-id": marker.eventId,
              "data-damage-marker-category": marker.category,
              "data-damage-marker-tick": String(marker.tick),
              "data-damage-marker-time": marker.simTimeS.toFixed(6),
              onClick: () => {
                if (ev) handleSelectEvent(ev);
              },
            },
            marker.glyph,
          );
        }),
      ),
      activeController
        ? createElement(
            "div",
            { className: "kin-dmg-timeline__nav" },
            createElement(
              "button",
              {
                type: "button",
                className: "kin-dmg-timeline__nav-btn",
                disabled: !canStepPrev,
                "data-damage-nav": "prev",
                onClick: () => {
                  const prev = activeController.jumpToPreviousEvent();
                  if (prev) onSelectEvent?.(prev);
                },
              },
              `← ${DAMAGE_EVENTS_COPY.prevEvent}`,
            ),
            createElement(
              "button",
              {
                type: "button",
                className: "kin-dmg-timeline__nav-btn",
                disabled: !canStepNext,
                "data-damage-nav": "next",
                onClick: () => {
                  const next = activeController.jumpToNextEvent();
                  if (next) onSelectEvent?.(next);
                },
              },
              `${DAMAGE_EVENTS_COPY.nextEvent} →`,
            ),
          )
        : null,
    ),

    // 6. Chronological event log
    st.filteredEvents.length === 0
      ? createElement(
          "p",
          { className: "kin-dmg-timeline__empty", "data-damage-empty": "1" },
          st.events.length === 0
            ? DAMAGE_EVENTS_COPY.emptyState
            : DAMAGE_EVENTS_COPY.filteredEmptyState,
        )
      : createElement(
          "ul",
          {
            className: "kin-dmg-timeline__list",
            role: "list",
            "aria-label": "피해 이벤트 로그",
            "data-damage-event-list": "1",
          },
          ...st.filteredEvents.map((ev, index) => {
            const selected = st.selectedEventId === ev.id;
            const glyph = DAMAGE_CATEGORY_GLYPHS[ev.category];
            const catLabel = DAMAGE_CATEGORY_LABELS_KO[ev.category];
            const factionText = formatFactionSlotLabel(ev.victim, st.p1Name, st.p2Name);

            return createElement(
              "li",
              { key: ev.id },
              createElement(
                "button",
                {
                  type: "button",
                  className: selected
                    ? "kin-dmg-timeline__event-btn kin-dmg-timeline__event-btn--selected"
                    : "kin-dmg-timeline__event-btn",
                  "aria-pressed": selected,
                  "data-damage-event-id": ev.id,
                  "data-damage-event-category": ev.category,
                  "data-damage-event-tick": String(ev.tick),
                  "data-damage-event-time": ev.simTimeS.toFixed(6),
                  onClick: () => handleSelectEvent(ev),
                  onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) =>
                    handleKeyDownEventList(e, index),
                },
                createElement(
                  "span",
                  { className: "kin-dmg-timeline__event-head" },
                  createElement(
                    "span",
                    { className: "kin-dmg-timeline__event-left" },
                    createElement(
                      "span",
                      { className: "kin-dmg-timeline__glyph", "aria-hidden": "true" },
                      glyph,
                    ),
                    createElement("span", null, `[${catLabel}] ${ev.label}`),
                  ),
                  createElement(
                    "span",
                    { className: "kin-dmg-timeline__mono" },
                    `t = ${formatDamageTimeS(ev.simTimeS)}`,
                  ),
                ),
                createElement(
                  "span",
                  { className: "kin-dmg-timeline__event-meta" },
                  createElement("span", null, `${factionText} · ${ev.detailKo}`),
                  createElement(
                    "span",
                    { className: "kin-dmg-timeline__mono" },
                    `tick ${ev.tick} · ${DAMAGE_EVENTS_COPY.v5SimLabel}`,
                  ),
                ),
                ev.disabledSubsystems.length > 0 || ev.functionLosses.length > 0
                  ? createElement(
                      "span",
                      { className: "kin-dmg-timeline__event-sub" },
                      ev.disabledSubsystems.length > 0
                        ? `정지 부품: ${ev.disabledSubsystems.join(", ")}`
                        : null,
                      ev.functionLosses.length > 0
                        ? `기능 상실: ${ev.functionLosses.map((k) => FUNCTION_LOSS_LABELS_KO[k]).join(", ")}`
                        : null,
                    )
                  : null,
              ),
            );
          }),
        ),

    // 7. Footer with out-of-model disclosures and live screen-reader status
    createElement(
      "footer",
      { className: "kin-dmg-timeline__footer", "data-damage-footer": "1" },
      createElement(
        "span",
        null,
        `범위 밖(미모델): ${DAMAGE_EVENTS_OUT_OF_MODEL_ITEMS.join(" · ")}`,
      ),
      createElement(
        "span",
        { role: "status", "aria-live": "polite", "data-damage-announcement": "1" },
        st.announcement || DAMAGE_EVENTS_RULE_LABEL,
      ),
    ),
  );
}
