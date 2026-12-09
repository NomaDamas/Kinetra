/**
 * J-04b Assumption Table Editor (`AssumptionEditor`, issue #172, SC-04 S2 / S8 / S10).
 *
 * Authority:
 * - Issue #172 `[J-04b] 가정표 편집` (G1, V1, V5; precedes: #171 J-04a, #85 W-03c)
 * - `docs/plan/studio-plan.md` 4.5절 (물리 판정 표시: 가정표 값, 분포, 출처, 신뢰도, 모델 라벨)
 * - `design/briefs/design-system.md` 4절 (값 배지 5종), 5절 (증거 4단계·무효 표시), 9절 (금지 문구)
 * - `design/briefs/sc-04.md` & `design/exports/sc-04/source/{S2,S10}.dc.html`
 * - `packages/core/src/kinetra_core/assumption.py` (C-01c Assumption / Distribution / Confidence invariants)
 * - `packages/core/src/kinetra_core/commands.py` (`AddAssumption`, `SetAssumption`, `RemoveAssumption`)
 * - `packages/core/src/kinetra_core/provenance.py` (V5 `Source` & `Provenance` validation)
 * - `packages/core/src/kinetra_core/world.py` (`PLANET_CONSTANT_NAMES`)
 * - `packages/core/src/kinetra_core/bodies.py` (`VerdictAssumptionTable`: planet_rows + engine_rows + project)
 *
 * Honesty & design invariants (V1, V5, SC-04):
 * 1. Displays value, unit, distribution (`fixed` / `uniform` / `normal`), source & V5 badge
 *    (`sim`, `cite`, `default`, `declared`, `estimate`), and confidence (`low` / `med` / `high`).
 * 2. Editing an editable assumption's value, distribution, confidence, or label:
 *    - Validates strictly against core rules (finite numbers, nominal inside distribution support,
 *      `low <= high`, `std >= 0`, `clip_low <= clip_high`, non-blank label, non-placeholder source).
 *    - Validation rejection uses `status.danger` styling, explains why, leaves the stored value
 *      untouched, and NEVER invalidates the verdict (SC-04 S10 rule).
 *    - Valid override transitions the value/distribution badge to `declared` (`사용자 선언`) with
 *      a fresh `Source` (`declared_by`, `declared_at`), emits an explicit override warning when
 *      overriding `cite` / `default` / `estimate` / `sim` or catalog bounds, records previous -> new
 *      diff, emits a typed core Command (`set_assumption` / `add_assumption` / `remove_assumption`),
 *      and invalidates any existing verdict (`verdictState: "invalid"`, `reason: "assumption_changed"`,
 *      `"무효: 다시 판정해야 합니다"`, demoted struck-through previous probability).
 * 3. Adding an assumption rejects duplicate keys, `PLANET_CONSTANT_NAMES` (C4), and
 *    `ENGINE_CONSTANT_NAMES`, requires `editable: true`, and invalidates an existing verdict.
 * 4. Removing an editable assumption emits `remove_assumption` and invalidates an existing verdict.
 *    Read-only rows (`editable === false`, planet rows, engine rows) can never be edited or removed
 *    (mirrors core `ReasonCode.NOT_EDITABLE`), while their V5 `ValueBadge` remains focusable and
 *    inspectable (V1: reading evidence is never blocked).
 * 5. Zero `primary` buttons inside the editor (SC-04 0절 rule 3).
 * 6. Zero hardcoded gravity or liquid-density literals anywhere in this module.
 */

import type {
  AddAssumption,
  Assumption,
  AssumptionBinding,
  Badge,
  Confidence,
  Distribution,
  FixedDistribution,
  NormalDistribution,
  PlatformTag,
  RemoveAssumption,
  SetAssumption,
  Source,
  UniformDistribution,
  Unit,
  VerdictAssumptionTable,
  VerdictState,
} from "@kinetra/schemas";
import { ValueBadge, VALUE_BADGE_LABELS } from "@kinetra/ui";
import { createElement, useId, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";
import {
  formatPreviousInvalidatedVerdict,
  VERDICT_CARD_COPY,
  type BadgeInspectionTarget,
  type InvalidatedVerdictInfo,
  type VerdictAssumptionSummaryRow,
  type VerdictStatus,
} from "./card.ts";
import type { PlanetId } from "../state.ts";

// ---------------------------------------------------------------------------
// 1. Canonical constants & core-aligned validation vocabularies
// ---------------------------------------------------------------------------

/** Mirrors `kinetra_core.conventions.NAME_PATTERN`. */
export const ASSUMPTION_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** Mirrors `kinetra_core.world.PLANET_CONSTANT_NAMES` (rule C4). */
export const PLANET_CONSTANT_KEYS: Readonly<Record<string, true>> = Object.freeze({
  gravity: true,
  gravitational_acceleration: true,
  g: true,
  atmosphere_density: true,
  air_density: true,
  ground_friction: true,
  solar_irradiance: true,
  insolation: true,
});

/** Mirrors `kinetra_core.assumption.ENGINE_CONSTANT_NAMES` (X-10). */
export const ENGINE_CONSTANT_KEYS: Readonly<Record<string, true>> = Object.freeze({
  break_load_window: true,
});

/** Closed SI unit vocabulary matching `schemas/Unit.schema.json`. */
export const ASSUMPTION_UNITS: readonly Unit[] = [
  "1",
  "m",
  "m^2",
  "m^3",
  "kg",
  "kg/s",
  "s",
  "rad",
  "m/s",
  "m/s^2",
  "rad/s",
  "N",
  "N*s",
  "N*m",
  "N/m",
  "N*s/m",
  "N*m/rad",
  "Pa",
  "Pa*s",
  "K",
  "kg/m^3",
  "kg*m^2",
  "J",
  "W",
  "W/m^2",
  "V",
  "A",
] as const;

export const ASSUMPTION_UNIT_MAP: Readonly<Record<string, true>> = Object.freeze(
  Object.fromEntries(ASSUMPTION_UNITS.map((u) => [u, true])) as Record<string, true>,
);

export const CONFIDENCE_LEVELS = ["low", "med", "high"] as const satisfies readonly Confidence[];

export const CONFIDENCE_LABELS_KO: Readonly<Record<Confidence, string>> = Object.freeze({
  low: "낮음",
  med: "보통",
  high: "높음",
});

export const DISTRIBUTION_KINDS = ["fixed", "uniform", "normal"] as const;
export type DistributionKind = (typeof DISTRIBUTION_KINDS)[number];

export const DISTRIBUTION_KIND_LABELS_KO: Readonly<Record<DistributionKind, string>> = Object.freeze({
  fixed: "고정값",
  uniform: "균등 분포",
  normal: "정규 분포",
});

export const ASSUMPTION_ORIGIN_LABELS_KO: Readonly<Record<AssumptionRowOrigin, string>> =
  Object.freeze({
    planet: "행성 상수 · 읽기 전용",
    engine: "엔진 고정 · 읽기 전용",
    project: "프로젝트 가정",
  });

/** Mirrors `kinetra_core.provenance._PLACEHOLDER_PHRASES` & `_PLACEHOLDER_LEADING`. */
const PLACEHOLDER_SOURCE_PHRASES: Readonly<Record<string, true>> = Object.freeze({
  "n a": true,
  na: true,
  none: true,
  null: true,
  nil: true,
  unknown: true,
  "not available": true,
  "no source": true,
  "source missing": true,
  missing: true,
  없음: true,
  모름: true,
  미정: true,
  "출처 없음": true,
  "출처 미정": true,
  "해당 없음": true,
});

const PLACEHOLDER_LEADING_TOKENS: Readonly<Record<string, true>> = Object.freeze({
  tbd: true,
  tba: true,
  todo: true,
  fixme: true,
  xxx: true,
  미정: true,
});

export const ASSUMPTION_EDITOR_COPY = {
  heading: "가정표",
  columnHint: "값 · 단위 · 출처 / 분포 · 신뢰도",
  editInvalidationHint: "값을 고치면 지금 판정은 무효가 되고 다시 판정해야 합니다.",
  addButtonLabel: "가정 추가",
  addFormTitle: "새 가정 추가",
  saveLabel: "적용",
  cancelLabel: "취소",
  removeLabel: "삭제",
  editLabel: "편집",
  revertLabel: "원래 값으로",
  readOnlyPlanetHint: "상단바 행성 전환기에서 바꿉니다",
  readOnlyEngineHint: "엔진이 고정한 모델 가정입니다",
  readOnlySystemHint: "읽기 전용 가정입니다",
  emptyListText: "표시할 가정이 없습니다.",
  invalidatedBannerTitle: VERDICT_CARD_COPY.invalidPhrase,
  invalidatedBannerReason: VERDICT_CARD_COPY.invalidAssumptionReason,
  previousVerdictLabel: VERDICT_CARD_COPY.invalidPreviousMeta,
  rejudgeLabel: VERDICT_CARD_COPY.rejudgeLabel,
  defaultDeclaredBy: "사용자",
  defaultUserDeclaredRef: "사용자 가정표 편집에서 직접 선언",
  defaultAddRef: "사용자 가정표에서 새 가정 선언",
} as const;

/** Forbidden copy that MUST NEVER appear in rendered `AssumptionEditor` text (V1 / design-system 9절). */
export const FORBIDDEN_ASSUMPTION_EDITOR_PHRASES = [
  "현실과 동일",
  "실제와 똑같이",
  "검증됨",
  "보장",
  "에이전트가 판정",
] as const;

// ---------------------------------------------------------------------------
// 2. Data contracts
// ---------------------------------------------------------------------------

/** Row ownership matching `VerdictAssumptionTable` (`planet_rows`, `engine_rows`, `project`). */
export type AssumptionRowOrigin = "planet" | "engine" | "project";

/** Typed core commands emitted by the assumption editor. */
export type AssumptionEditCommand = AddAssumption | SetAssumption | RemoveAssumption;

/** Optional semantic bounds & metadata for an editable assumption row (e.g., positive mass, catalog bounds). */
export interface AssumptionFieldConstraint {
  readonly minExclusive?: number;
  readonly minInclusive?: number;
  readonly maxInclusive?: number;
  readonly maxExclusive?: number;
  /** Optional catalog nominal range `[min, max]` — exceeding it triggers an override warning + `카탈로그 밖` badge modifier. */
  readonly catalogMin?: number;
  readonly catalogMax?: number;
  /** Optional custom Korean error message when `value <= 0` or out of bounds. */
  readonly outOfRangeMessageKo?: string;
}

/** Override warning emitted when an edit replaces a cited/default/estimate value or exceeds catalog range. */
export interface AssumptionOverrideWarning {
  readonly code:
    | "override_cited_value"
    | "override_default_value"
    | "override_estimate_value"
    | "override_sim_value"
    | "outside_catalog_range"
    | "unbound_assumption";
  readonly severity: "warning" | "info";
  readonly messageKo: string;
  readonly badgeModifier?: string;
}

/** Recorded diff from a committed edit on one assumption row (SC-04 S10 ②). */
export interface AssumptionChangeRecord {
  readonly key: string;
  readonly label: string;
  readonly action: "added" | "edited" | "removed";
  readonly previousValue: number | null;
  readonly nextValue: number | null;
  readonly unit: Unit;
  readonly previousBadge: Badge | null;
  readonly nextBadge: Badge | null;
  readonly previousDistributionText: string | null;
  readonly nextDistributionText: string | null;
  readonly previousConfidence: Confidence | null;
  readonly nextConfidence: Confidence | null;
  readonly warnings: readonly AssumptionOverrideWarning[];
  readonly changedAt: string;
}

/** Snapshot of the verdict before assumption editing, used to construct SC-04 S8 / S10 ③ invalidation state. */
export interface AssumptionVerdictContext {
  readonly state: VerdictState;
  readonly status?: VerdictStatus;
  readonly pSuccess?: number | null;
  readonly ciLow?: number | null;
  readonly ciHigh?: number | null;
  readonly planet?: PlanetId;
  readonly platform?: PlatformTag;
}

/** Normalized editable/read-only row inside `AssumptionEditorState`. */
export interface AssumptionEditorRow {
  readonly assumption: Assumption;
  readonly origin: AssumptionRowOrigin;
  readonly editable: boolean;
  readonly badgeModifier?: string;
  readonly distributionText: string;
  readonly confidenceLabelKo: string;
  readonly sourceSummaryText: string;
  readonly constraint?: AssumptionFieldConstraint;
  readonly warnings: readonly AssumptionOverrideWarning[];
  readonly changeRecord: AssumptionChangeRecord | null;
}

/** Complete immutable state managed by the assumption editor reducer / helpers. */
export interface AssumptionEditorState {
  readonly planetRows: readonly Assumption[];
  readonly engineRows: readonly Assumption[];
  readonly projectAssumptions: readonly Assumption[];
  /** Baseline project assumptions prior to edits (for diff & revert). */
  readonly baselineByKey: Readonly<Record<string, Assumption>>;
  readonly changesByKey: Readonly<Record<string, AssumptionChangeRecord>>;
  readonly constraintsByKey: Readonly<Record<string, AssumptionFieldConstraint>>;
  readonly modelLabels: readonly string[];
  readonly verdictState: VerdictState;
  readonly invalidation: InvalidatedVerdictInfo | null;
  readonly initialVerdict: AssumptionVerdictContext;
  readonly commandLog: readonly AssumptionEditCommand[];
}

/** Input patch for editing an existing editable assumption. */
export interface AssumptionEditPatch {
  readonly label?: string;
  readonly value?: number;
  readonly distributionKind?: DistributionKind;
  readonly uniformLow?: number;
  readonly uniformHigh?: number;
  readonly normalMean?: number;
  readonly normalStd?: number;
  readonly normalClipLow?: number | null;
  readonly normalClipHigh?: number | null;
  readonly confidence?: Confidence;
  readonly sourceRef?: string;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}

/** Input draft for adding a new editable project assumption. */
export interface NewAssumptionDraft {
  readonly key: string;
  readonly label: string;
  readonly value: number;
  readonly unit: Unit;
  readonly badge?: Badge;
  readonly sourceRef: string;
  readonly sourceLocator?: string | null;
  readonly sourceUrl?: string | null;
  readonly sourceLicense?: string | null;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  readonly distributionKind?: DistributionKind;
  readonly uniformLow?: number;
  readonly uniformHigh?: number;
  readonly normalMean?: number;
  readonly normalStd?: number;
  readonly normalClipLow?: number | null;
  readonly normalClipHigh?: number | null;
  readonly confidence: Confidence;
  readonly binding?: AssumptionBinding | null;
}

/** Validation issue returned when an edit/add/remove is rejected (never mutates state or verdict). */
export interface AssumptionValidationError {
  readonly field:
    | "key"
    | "label"
    | "value"
    | "unit"
    | "distribution"
    | "source"
    | "editable"
    | "general";
  readonly code:
    | "invalid_key"
    | "duplicate_key"
    | "forbidden_planet_key"
    | "forbidden_engine_key"
    | "not_editable"
    | "unknown_key"
    | "blank_label"
    | "label_too_long"
    | "invalid_number"
    | "out_of_range"
    | "invalid_unit"
    | "invalid_distribution"
    | "nominal_outside_support"
    | "invalid_source"
    | "invalid_provenance";
  readonly messageKo: string;
}

export type AssumptionMutationResult =
  | {
      readonly ok: true;
      readonly state: AssumptionEditorState;
      readonly command: AssumptionEditCommand;
      readonly change: AssumptionChangeRecord;
      readonly warnings: readonly AssumptionOverrideWarning[];
      readonly invalidatedVerdict: boolean;
      readonly invalidation: InvalidatedVerdictInfo | null;
    }
  | {
      readonly ok: false;
      readonly state: AssumptionEditorState;
      readonly errors: readonly AssumptionValidationError[];
      readonly invalidatedVerdict: false;
    };

/** Source evidence popover payload when clicking a row's V5 `ValueBadge`. */
export interface AssumptionBadgeInspectEvent extends BadgeInspectionTarget {
  readonly assumptionKey: string;
  readonly origin: AssumptionRowOrigin;
  readonly sourceSummary: string;
}

// ---------------------------------------------------------------------------
// 3. Pure formatting & provenance helpers
// ---------------------------------------------------------------------------

/** Format a schema `Distribution` concisely in Korean for table display. */
export function formatAssumptionDistribution(distribution?: Distribution): string {
  if (!distribution || distribution.kind === "fixed") {
    return "고정값";
  }
  if (distribution.kind === "uniform") {
    return `균등 [${formatNumericDisplay(distribution.low)}, ${formatNumericDisplay(distribution.high)}]`;
  }
  const clipParts: string[] = [];
  if (distribution.clip_low != null) clipParts.push(`≥${formatNumericDisplay(distribution.clip_low)}`);
  if (distribution.clip_high != null) clipParts.push(`≤${formatNumericDisplay(distribution.clip_high)}`);
  const clipSuffix = clipParts.length > 0 ? ` (${clipParts.join(", ")})` : "";
  return `정규 μ=${formatNumericDisplay(distribution.mean)}, σ=${formatNumericDisplay(distribution.std)}${clipSuffix}`;
}

/** Format a numeric value cleanly without rounding away meaningful digits (design-system 3.4절). */
export function formatNumericDisplay(value: number): string {
  if (!Number.isFinite(value)) return "NaN";
  if (Object.is(value, -0)) return "0";
  return String(value);
}

/** Format unit for display: dimensionless `"1"` renders as `"–"` per design-system 2절. */
export function formatAssumptionUnit(unit: Unit): string {
  return unit === "1" ? "–" : unit;
}

/** Format a concise source description suitable for row metadata and popover summaries. */
export function formatAssumptionSourceSummary(badge: Badge, source: Source): string {
  const parts: string[] = [source.ref];
  if (badge === "cite") {
    if (source.locator) parts.push(source.locator);
    if (source.license) parts.push(`라이선스 ${source.license}`);
  } else if (badge === "declared") {
    if (source.declared_by) parts.push(`선언: ${source.declared_by}`);
  }
  return parts.join(" · ");
}

/** Validate `source.ref` / optional text fields against core placeholder rules (`provenance.py`). */
export function validateSourceText(value: string, fieldName: string): string | null {
  const trimmed = value.trim();
  const norm = trimmed
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!norm) {
    return `${fieldName}에는 문자나 숫자가 포함되어야 합니다.`;
  }
  const firstToken = norm.split(" ", 1)[0] ?? "";
  if (
    Object.prototype.hasOwnProperty.call(PLACEHOLDER_SOURCE_PHRASES, norm) ||
    Object.prototype.hasOwnProperty.call(PLACEHOLDER_LEADING_TOKENS, firstToken)
  ) {
    return `${fieldName}에 자리표시("${trimmed}")를 넣을 수 없습니다. 실제 출처나 선언 이유를 적으세요.`;
  }
  return null;
}

/** Validate a `(badge, source)` pair against `kinetra_core.provenance.Provenance` rules. */
export function validateBadgeAndSource(
  badge: Badge,
  source: Source,
): readonly AssumptionValidationError[] {
  const errors: AssumptionValidationError[] = [];
  const refErr = validateSourceText(source.ref ?? "", "출처(source.ref)");
  if (refErr) {
    errors.push({ field: "source", code: "invalid_source", messageKo: refErr });
  }

  if (source.url != null && source.url.length > 0) {
    if (/\s/.test(source.url) || !/^https?:\/\/[^/\s]+/i.test(source.url)) {
      errors.push({
        field: "source",
        code: "invalid_source",
        messageKo: "출처 URL은 공백 없는 http:// 또는 https:// 주소여야 합니다.",
      });
    }
  }

  if (badge === "cite" && !source.locator?.trim() && !source.url?.trim()) {
    errors.push({
      field: "source",
      code: "invalid_provenance",
      messageKo: "인용(cite) 배지에는 출처 위치(locator) 또는 URL이 필요합니다.",
    });
  }

  if (source.license != null && source.license.trim().length > 0 && badge !== "cite") {
    errors.push({
      field: "source",
      code: "invalid_provenance",
      messageKo: "라이선스(license)는 인용(cite) 배지에만 기록할 수 있습니다.",
    });
  }

  if (
    (source.declared_by != null || source.declared_at != null) &&
    badge !== "declared"
  ) {
    errors.push({
      field: "source",
      code: "invalid_provenance",
      messageKo: "선언자(declared_by)와 시각(declared_at)은 사용자 선언(declared) 배지에만 기록할 수 있습니다.",
    });
  }

  return errors;
}

/** Build a core-valid `declared` `Source` for user assumption edits (V5). */
export function buildUserDeclaredSource(options: {
  readonly ref?: string;
  readonly previousSource?: Source;
  readonly previousBadge?: Badge;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}): Source {
  const timestamp = options.declaredAt ?? new Date().toISOString();
  const declaredBy = (options.declaredBy ?? ASSUMPTION_EDITOR_COPY.defaultDeclaredBy).trim() ||
    ASSUMPTION_EDITOR_COPY.defaultDeclaredBy;
  let ref = options.ref?.trim() ?? "";
  if (!ref) {
    if (options.previousSource && options.previousBadge && options.previousBadge !== "declared") {
      ref = `사용자 편집(${VALUE_BADGE_LABELS[options.previousBadge]} '${options.previousSource.ref}'에서 덮어씀)`;
    } else {
      ref = ASSUMPTION_EDITOR_COPY.defaultUserDeclaredRef;
    }
  }
  return {
    ref,
    declared_by: declaredBy,
    declared_at: timestamp,
  };
}

// ---------------------------------------------------------------------------
// 4. Override warning detection & validation
// ---------------------------------------------------------------------------

/** Compute override warnings & badge modifiers when an assumption is edited or outside catalog range. */
export function computeOverrideWarnings(options: {
  readonly assumption: Assumption;
  readonly baseline?: Assumption;
  readonly constraint?: AssumptionFieldConstraint;
}): readonly AssumptionOverrideWarning[] {
  const warnings: AssumptionOverrideWarning[] = [];
  const { assumption, baseline, constraint } = options;

  if (baseline) {
    const valueChanged = baseline.value.value !== assumption.value.value;
    const distChanged =
      JSON.stringify(baseline.distribution ?? { kind: "fixed" }) !==
      JSON.stringify(assumption.distribution ?? { kind: "fixed" });

    if (valueChanged || distChanged) {
      const prevBadge = baseline.value.badge;
      if (prevBadge === "cite") {
        warnings.push({
          code: "override_cited_value",
          severity: "warning",
          messageKo: `인용 값(${baseline.value.source.ref})을 사용자 선언 값으로 덮어썼습니다. 판정은 선언만큼만 맞습니다.`,
        });
      } else if (prevBadge === "default") {
        warnings.push({
          code: "override_default_value",
          severity: "info",
          messageKo: "기본값을 사용자 선언 값으로 바꿨습니다(배지: 기본값 → 사용자 선언).",
        });
      } else if (prevBadge === "estimate") {
        warnings.push({
          code: "override_estimate_value",
          severity: "info",
          messageKo: "추정값을 사용자 선언 값으로 바꿨습니다(배지: 추정 → 사용자 선언).",
        });
      } else if (prevBadge === "sim") {
        warnings.push({
          code: "override_sim_value",
          severity: "warning",
          messageKo: "시뮬 계산값을 사용자 선언 값으로 덮어썼습니다.",
        });
      }
    }
  }

  if (constraint) {
    const val = assumption.value.value;
    const belowCatalog = constraint.catalogMin !== undefined && val < constraint.catalogMin;
    const aboveCatalog = constraint.catalogMax !== undefined && val > constraint.catalogMax;
    if (belowCatalog || aboveCatalog) {
      const unitText = formatAssumptionUnit(assumption.value.unit);
      const rangeText =
        constraint.catalogMin !== undefined && constraint.catalogMax !== undefined
          ? `${constraint.catalogMin}–${constraint.catalogMax} ${unitText}`
          : constraint.catalogMax !== undefined
            ? `≤ ${constraint.catalogMax} ${unitText}`
            : `≥ ${constraint.catalogMin} ${unitText}`;
      warnings.push({
        code: "outside_catalog_range",
        severity: "warning",
        messageKo: `카탈로그 범위(${rangeText}) 밖의 값입니다. 카탈로그 밖 · 사용자 선언으로 표시됩니다.`,
        badgeModifier: "카탈로그 밖",
      });
    }
  }

  if (assumption.binding == null && assumption.editable !== false) {
    warnings.push({
      code: "unbound_assumption",
      severity: "info",
      messageKo: "설계 변수에 바인딩되지 않아 판정 탐색에서는 참고 가정으로만 기록됩니다.",
    });
  }

  return warnings;
}

/** Validate a nominal value against finite-number and optional field constraints (SC-04 S10). */
export function validateNominalValue(
  label: string,
  value: number,
  unit: Unit,
  constraint?: AssumptionFieldConstraint,
): readonly AssumptionValidationError[] {
  const errors: AssumptionValidationError[] = [];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    errors.push({
      field: "value",
      code: "invalid_number",
      messageKo: `${label}에는 유한한 숫자를 입력해야 합니다.`,
    });
    return errors;
  }

  if (constraint) {
    const unitDisplay = unit === "1" ? "" : ` ${unit}`;
    if (constraint.minExclusive !== undefined && !(value > constraint.minExclusive)) {
      errors.push({
        field: "value",
        code: "out_of_range",
        messageKo:
          constraint.outOfRangeMessageKo ??
          `${label}은(는) ${constraint.minExclusive}${unitDisplay}보다 커야 합니다.`,
      });
    }
    if (constraint.minInclusive !== undefined && value < constraint.minInclusive) {
      errors.push({
        field: "value",
        code: "out_of_range",
        messageKo:
          constraint.outOfRangeMessageKo ??
          `${label}은(는) ${constraint.minInclusive}${unitDisplay} 이상이어야 합니다.`,
      });
    }
    if (constraint.maxInclusive !== undefined && value > constraint.maxInclusive) {
      errors.push({
        field: "value",
        code: "out_of_range",
        messageKo:
          constraint.outOfRangeMessageKo ??
          `${label}은(는) ${constraint.maxInclusive}${unitDisplay} 이하여야 합니다.`,
      });
    }
    if (constraint.maxExclusive !== undefined && !(value < constraint.maxExclusive)) {
      errors.push({
        field: "value",
        code: "out_of_range",
        messageKo:
          constraint.outOfRangeMessageKo ??
          `${label}은(는) ${constraint.maxExclusive}${unitDisplay}보다 작아야 합니다.`,
      });
    }
  }

  return errors;
}

/** Validate distribution invariants and nominal containment (`assumption.py` `_nominal_inside_support`). */
export function validateDistributionAndNominal(
  nominal: number,
  distribution: Distribution,
): readonly AssumptionValidationError[] {
  const errors: AssumptionValidationError[] = [];

  if (distribution.kind === "fixed") {
    return errors;
  }

  errors.push(...validateBadgeAndSource(distribution.badge, distribution.source));

  if (distribution.kind === "uniform") {
    if (!Number.isFinite(distribution.low) || !Number.isFinite(distribution.high)) {
      errors.push({
        field: "distribution",
        code: "invalid_distribution",
        messageKo: "균등 분포의 하한(low)과 상한(high)은 유한한 숫자여야 합니다.",
      });
      return errors;
    }
    if (!(distribution.low <= distribution.high)) {
      errors.push({
        field: "distribution",
        code: "invalid_distribution",
        messageKo: `균등 분포 하한(${distribution.low})은 상한(${distribution.high})보다 작거나 같아야 합니다.`,
      });
      return errors;
    }
    if (nominal < distribution.low || nominal > distribution.high) {
      errors.push({
        field: "distribution",
        code: "nominal_outside_support",
        messageKo: `명목값(${nominal})은 균등 분포 구간 [${distribution.low}, ${distribution.high}] 안에 있어야 합니다.`,
      });
    }
    return errors;
  }

  // NormalDistribution
  if (!Number.isFinite(distribution.mean) || !Number.isFinite(distribution.std)) {
    errors.push({
      field: "distribution",
      code: "invalid_distribution",
      messageKo: "정규 분포의 평균(mean)과 표준편차(std)는 유한한 숫자여야 합니다.",
    });
    return errors;
  }
  if (distribution.std < 0) {
    errors.push({
      field: "distribution",
      code: "invalid_distribution",
      messageKo: "정규 분포의 표준편차(std)는 0 이상이어야 합니다.",
    });
  }
  if (distribution.clip_low != null && !Number.isFinite(distribution.clip_low)) {
    errors.push({
      field: "distribution",
      code: "invalid_distribution",
      messageKo: "정규 분포 하한 절단(clip_low)은 유한한 숫자여야 합니다.",
    });
  }
  if (distribution.clip_high != null && !Number.isFinite(distribution.clip_high)) {
    errors.push({
      field: "distribution",
      code: "invalid_distribution",
      messageKo: "정규 분포 상한 절단(clip_high)은 유한한 숫자여야 합니다.",
    });
  }
  if (
    distribution.clip_low != null &&
    distribution.clip_high != null &&
    !(distribution.clip_low <= distribution.clip_high)
  ) {
    errors.push({
      field: "distribution",
      code: "invalid_distribution",
      messageKo: `정규 분포 하한 절단(${distribution.clip_low})은 상한 절단(${distribution.clip_high})보다 작거나 같아야 합니다.`,
    });
  }
  if (distribution.clip_low != null && nominal < distribution.clip_low) {
    errors.push({
      field: "distribution",
      code: "nominal_outside_support",
      messageKo: `명목값(${nominal})이 정규 분포 하한 절단(${distribution.clip_low})보다 작습니다.`,
    });
  }
  if (distribution.clip_high != null && nominal > distribution.clip_high) {
    errors.push({
      field: "distribution",
      code: "nominal_outside_support",
      messageKo: `명목값(${nominal})이 정규 분포 상한 절단(${distribution.clip_high})보다 큽니다.`,
    });
  }

  return errors;
}

/** Validate a new assumption key against pattern, duplicates, planet constants, and engine constants. */
export function validateNewAssumptionKey(
  key: string,
  existingKeys: ReadonlySet<string>,
): readonly AssumptionValidationError[] {
  const errors: AssumptionValidationError[] = [];
  if (!ASSUMPTION_KEY_PATTERN.test(key)) {
    errors.push({
      field: "key",
      code: "invalid_key",
      messageKo: "가정 키는 소문자 영문자로 시작하고 소문자·숫자·밑줄(_)만 최대 64자까지 쓸 수 있습니다.",
    });
    return errors;
  }
  if (Object.prototype.hasOwnProperty.call(PLANET_CONSTANT_KEYS, key)) {
    errors.push({
      field: "key",
      code: "forbidden_planet_key",
      messageKo: `'${key}'은(는) 행성 상수 키이므로 프로젝트 가정으로 추가할 수 없습니다. 엔진이 data/bodies에서 읽습니다.`,
    });
  }
  if (Object.prototype.hasOwnProperty.call(ENGINE_CONSTANT_KEYS, key)) {
    errors.push({
      field: "key",
      code: "forbidden_engine_key",
      messageKo: `'${key}'은(는) 엔진이 고정하는 키이므로 프로젝트 가정으로 추가할 수 없습니다.`,
    });
  }
  if (existingKeys.has(key)) {
    errors.push({
      field: "key",
      code: "duplicate_key",
      messageKo: `이미 존재하는 가정 키 '${key}'입니다.`,
    });
  }
  return errors;
}

/** Validate an assumption label (1..100 chars, non-blank; mirrors `assumption.py`). */
export function validateAssumptionLabel(label: string): readonly AssumptionValidationError[] {
  if (!label.trim()) {
    return [
      {
        field: "label",
        code: "blank_label",
        messageKo: "가정 이름은 비워 둘 수 없습니다.",
      },
    ];
  }
  if (label.length > 100) {
    return [
      {
        field: "label",
        code: "label_too_long",
        messageKo: "가정 이름은 100자를 넘길 수 없습니다.",
      },
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------
// 5. State creation, pure mutation transitions & invalidation flow
// ---------------------------------------------------------------------------

export interface CreateAssumptionEditorStateOptions {
  /** Authoritative `VerdictAssumptionTable` (planet + engine + project rows). */
  readonly table?: VerdictAssumptionTable;
  /** Direct project assumptions when `table` is not provided. */
  readonly projectAssumptions?: readonly Assumption[];
  readonly planetRows?: readonly Assumption[];
  readonly engineRows?: readonly Assumption[];
  readonly modelLabels?: readonly string[];
  readonly constraintsByKey?: Readonly<Record<string, AssumptionFieldConstraint>>;
  readonly verdict?: AssumptionVerdictContext;
}

/** Create initial immutable state for `AssumptionEditor`. */
export function createAssumptionEditorState(
  options: CreateAssumptionEditorStateOptions,
): AssumptionEditorState {
  const planetRows = options.table
    ? options.table.planet_rows.map((row) => ({ ...row, editable: false }))
    : (options.planetRows ?? []).map((row) => ({ ...row, editable: false }));
  const engineRows = options.table
    ? options.table.engine_rows.map((row) => ({ ...row, editable: false }))
    : (options.engineRows ?? []).map((row) => ({ ...row, editable: false }));
  const projectAssumptions = options.table
    ? [...(options.table.project.assumptions ?? [])]
    : [...(options.projectAssumptions ?? [])];

  const baselineByKey: Record<string, Assumption> = {};
  for (const row of projectAssumptions) {
    baselineByKey[row.key] = row;
  }

  const initialVerdict: AssumptionVerdictContext = options.verdict ?? { state: "none" };
  const invalidation: InvalidatedVerdictInfo | null =
    initialVerdict.state === "invalid"
      ? buildAssumptionInvalidationInfo(initialVerdict, 0)
      : null;

  return {
    planetRows,
    engineRows,
    projectAssumptions,
    baselineByKey,
    changesByKey: {},
    constraintsByKey: { ...(options.constraintsByKey ?? {}) },
    modelLabels: [...(options.modelLabels ?? [])],
    verdictState: initialVerdict.state,
    invalidation,
    initialVerdict,
    commandLog: [],
  };
}

function buildAssumptionInvalidationInfo(
  verdict: AssumptionVerdictContext,
  changedCount: number,
  lastChangedLabel?: string,
): InvalidatedVerdictInfo {
  const detailKo = lastChangedLabel
    ? `가정 '${lastChangedLabel}'을(를) 수정해 이전 판정이 무효가 되었습니다. 다시 판정해야 합니다.`
    : changedCount > 0
      ? `가정 ${changedCount}건을 수정해 이전 판정이 무효가 되었습니다. 다시 판정해야 합니다.`
      : "가정이 변경되어 이전 판정이 무효가 되었습니다. 다시 판정해야 합니다.";

  return {
    reason: "assumption_changed",
    detailKo,
    previousStatus: verdict.status,
    previousPSuccess: verdict.pSuccess ?? null,
    previousCiLow: verdict.ciLow ?? null,
    previousCiHigh: verdict.ciHigh ?? null,
    previousPlanet: verdict.planet,
    currentPlanet: verdict.planet,
    changedAssumptionCount: changedCount,
    previousPlatform: verdict.platform,
  };
}

function allKeysInState(state: AssumptionEditorState): Set<string> {
  const keys = new Set<string>();
  for (const r of state.planetRows) keys.add(r.key);
  for (const r of state.engineRows) keys.add(r.key);
  for (const r of state.projectAssumptions) keys.add(r.key);
  return keys;
}

function resolveDistributionFromPatch(
  existing: Distribution | undefined,
  nominal: number,
  patch: AssumptionEditPatch,
  declaredSource: Source,
): Distribution {
  const targetKind: DistributionKind = patch.distributionKind ?? existing?.kind ?? "fixed";

  if (targetKind === "fixed") {
    const fixed: FixedDistribution = { kind: "fixed" };
    return fixed;
  }

  if (targetKind === "uniform") {
    const prevUniform = existing?.kind === "uniform" ? existing : null;
    const defaultSpan = Math.abs(nominal) > 0 ? Math.abs(nominal) * 0.1 : 1;
    const low = patch.uniformLow ?? prevUniform?.low ?? nominal - defaultSpan;
    const high = patch.uniformHigh ?? prevUniform?.high ?? nominal + defaultSpan;
    const uniformChanged =
      !prevUniform || prevUniform.low !== low || prevUniform.high !== high || patch.distributionKind === "uniform";
    const dist: UniformDistribution = {
      kind: "uniform",
      low,
      high,
      badge: uniformChanged ? "declared" : prevUniform.badge,
      source: uniformChanged ? declaredSource : prevUniform.source,
    };
    return dist;
  }

  // Normal distribution
  const prevNormal = existing?.kind === "normal" ? existing : null;
  const mean = patch.normalMean ?? prevNormal?.mean ?? nominal;
  const std =
    patch.normalStd ??
    prevNormal?.std ??
    (Math.abs(nominal) > 0 ? Math.abs(nominal) * 0.05 : 0.1);
  const clipLow =
    patch.normalClipLow !== undefined ? patch.normalClipLow : (prevNormal?.clip_low ?? null);
  const clipHigh =
    patch.normalClipHigh !== undefined ? patch.normalClipHigh : (prevNormal?.clip_high ?? null);
  const normalChanged =
    !prevNormal ||
    prevNormal.mean !== mean ||
    prevNormal.std !== std ||
    (prevNormal.clip_low ?? null) !== clipLow ||
    (prevNormal.clip_high ?? null) !== clipHigh ||
    patch.distributionKind === "normal";
  const dist: NormalDistribution = {
    kind: "normal",
    mean,
    std,
    clip_low: clipLow,
    clip_high: clipHigh,
    badge: normalChanged ? "declared" : prevNormal.badge,
    source: normalChanged ? declaredSource : prevNormal.source,
  };
  return dist;
}

/**
 * Edit an existing editable assumption in `state`.
 *
 * Guarantees:
 * - Read-only rows (planet, engine, or `editable === false`) return `{ ok: false }` with `not_editable`.
 * - Validation failures return `{ ok: false }` and NEVER mutate values or invalidate the verdict (SC-04 S10).
 * - Valid edits transition value/distribution badge to `"declared"` (`사용자 선언`) when numeric/spread
 *   fields change, emit a typed `SetAssumption` command, record previous -> new diff & override warnings,
 *   and mark any existing verdict as `"invalid"` (`reason: "assumption_changed"`).
 */
export function applyAssumptionEdit(
  state: AssumptionEditorState,
  key: string,
  patch: AssumptionEditPatch,
): AssumptionMutationResult {
  const readOnlyMatch =
    state.planetRows.find((r) => r.key === key) ?? state.engineRows.find((r) => r.key === key);
  if (readOnlyMatch) {
    return {
      ok: false,
      state,
      errors: [
        {
          field: "editable",
          code: "not_editable",
          messageKo: `'${readOnlyMatch.label}'은(는) 읽기 전용 가정이라 편집할 수 없습니다.`,
        },
      ],
      invalidatedVerdict: false,
    };
  }

  const idx = state.projectAssumptions.findIndex((a) => a.key === key);
  if (idx === -1) {
    return {
      ok: false,
      state,
      errors: [
        {
          field: "key",
          code: "unknown_key",
          messageKo: `가정 '${key}'을(를) 찾을 수 없습니다.`,
        },
      ],
      invalidatedVerdict: false,
    };
  }

  const current = state.projectAssumptions[idx]!;
  if (current.editable === false) {
    return {
      ok: false,
      state,
      errors: [
        {
          field: "editable",
          code: "not_editable",
          messageKo: `'${current.label}'은(는) 읽기 전용 가정이라 편집할 수 없습니다.`,
        },
      ],
      invalidatedVerdict: false,
    };
  }

  const nextLabel = patch.label !== undefined ? patch.label.trim() : current.label;
  const nextValueNum = patch.value !== undefined ? patch.value : current.value.value;
  const nextConfidence = patch.confidence ?? current.confidence;
  const constraint = state.constraintsByKey[key];

  const errors: AssumptionValidationError[] = [];
  errors.push(...validateAssumptionLabel(nextLabel));
  errors.push(...validateNominalValue(nextLabel || current.label, nextValueNum, current.value.unit, constraint));

  const valueChanged = nextValueNum !== current.value.value;
  const declaredSource = buildUserDeclaredSource({
    ref: patch.sourceRef,
    previousSource: current.value.source,
    previousBadge: current.value.badge,
    declaredBy: patch.declaredBy,
    declaredAt: patch.declaredAt,
  });

  if (patch.sourceRef !== undefined) {
    const refErr = validateSourceText(patch.sourceRef, "출처(source.ref)");
    if (refErr) {
      errors.push({ field: "source", code: "invalid_source", messageKo: refErr });
    }
  }

  const nextDistribution = resolveDistributionFromPatch(
    current.distribution,
    nextValueNum,
    patch,
    declaredSource,
  );

  if (errors.length === 0) {
    errors.push(...validateDistributionAndNominal(nextValueNum, nextDistribution));
  }

  if (errors.length > 0) {
    return {
      ok: false,
      state,
      errors,
      invalidatedVerdict: false,
    };
  }

  const distChanged =
    JSON.stringify(current.distribution ?? { kind: "fixed" }) !== JSON.stringify(nextDistribution);
  const labelChanged = nextLabel !== current.label;
  const confidenceChanged = nextConfidence !== current.confidence;
  const sourceChanged = patch.sourceRef !== undefined && patch.sourceRef.trim() !== current.value.source.ref;

  const nextBadge: Badge =
    valueChanged || sourceChanged ? "declared" : current.value.badge;
  const nextSource: Source =
    valueChanged || sourceChanged ? declaredSource : current.value.source;

  const updated: Assumption = {
    ...current,
    label: nextLabel,
    value: {
      ...current.value,
      value: nextValueNum,
      badge: nextBadge,
      source: nextSource,
    },
    distribution: nextDistribution,
    confidence: nextConfidence,
    editable: true,
  };

  const provenanceErrors = validateBadgeAndSource(updated.value.badge, updated.value.source);
  if (provenanceErrors.length > 0) {
    return {
      ok: false,
      state,
      errors: provenanceErrors,
      invalidatedVerdict: false,
    };
  }

  const hasActualChange = valueChanged || distChanged || labelChanged || confidenceChanged || sourceChanged;
  const baseline = state.baselineByKey[key] ?? current;
  const warnings = computeOverrideWarnings({
    assumption: updated,
    baseline,
    constraint,
  });

  const nextProjectAssumptions = state.projectAssumptions.map((row, i) =>
    i === idx ? updated : row,
  );
  const command: SetAssumption = {
    type: "set_assumption",
    assumption: updated,
  };

  const change: AssumptionChangeRecord = {
    key,
    label: updated.label,
    action: "edited",
    previousValue: baseline.value.value,
    nextValue: updated.value.value,
    unit: updated.value.unit,
    previousBadge: baseline.value.badge,
    nextBadge: updated.value.badge,
    previousDistributionText: formatAssumptionDistribution(baseline.distribution),
    nextDistributionText: formatAssumptionDistribution(updated.distribution),
    previousConfidence: baseline.confidence,
    nextConfidence: updated.confidence,
    warnings,
    changedAt: declaredSource.declared_at ?? new Date().toISOString(),
  };

  const nextChangesByKey = hasActualChange
    ? { ...state.changesByKey, [key]: change }
    : state.changesByKey;

  const shouldInvalidate =
    hasActualChange && (state.verdictState === "valid" || state.verdictState === "invalid");
  const nextVerdictState: VerdictState = shouldInvalidate ? "invalid" : state.verdictState;
  const nextInvalidation: InvalidatedVerdictInfo | null = shouldInvalidate
    ? buildAssumptionInvalidationInfo(
        state.initialVerdict,
        Object.keys(nextChangesByKey).length,
        updated.label,
      )
    : state.invalidation;

  const nextState: AssumptionEditorState = {
    ...state,
    projectAssumptions: nextProjectAssumptions,
    changesByKey: nextChangesByKey,
    verdictState: nextVerdictState,
    invalidation: nextInvalidation,
    commandLog: hasActualChange ? [...state.commandLog, command] : state.commandLog,
  };

  return {
    ok: true,
    state: nextState,
    command,
    change,
    warnings,
    invalidatedVerdict: shouldInvalidate,
    invalidation: nextInvalidation,
  };
}

/**
 * Add a new editable assumption to `state`.
 *
 * Emits a typed `AddAssumption` command (`editable: true`), validates key/label/value/unit/distribution/
 * source against core invariants, and invalidates an existing verdict.
 */
export function applyAssumptionAdd(
  state: AssumptionEditorState,
  draft: NewAssumptionDraft,
): AssumptionMutationResult {
  const errors: AssumptionValidationError[] = [];
  const existingKeys = allKeysInState(state);

  errors.push(...validateNewAssumptionKey(draft.key, existingKeys));
  errors.push(...validateAssumptionLabel(draft.label));

  if (!Object.prototype.hasOwnProperty.call(ASSUMPTION_UNIT_MAP, draft.unit)) {
    errors.push({
      field: "unit",
      code: "invalid_unit",
      messageKo: `허용되지 않는 SI 단위 '${String(draft.unit)}'입니다.`,
    });
  }

  const constraint = state.constraintsByKey[draft.key];
  errors.push(...validateNominalValue(draft.label.trim() || draft.key, draft.value, draft.unit, constraint));

  const badge: Badge = draft.badge ?? "declared";
  const timestamp = draft.declaredAt ?? new Date().toISOString();
  const source: Source =
    badge === "declared"
      ? {
          ref: draft.sourceRef.trim(),
          declared_by:
            (draft.declaredBy ?? ASSUMPTION_EDITOR_COPY.defaultDeclaredBy).trim() ||
            ASSUMPTION_EDITOR_COPY.defaultDeclaredBy,
          declared_at: timestamp,
        }
      : {
          ref: draft.sourceRef.trim(),
          ...(draft.sourceLocator?.trim() ? { locator: draft.sourceLocator.trim() } : {}),
          ...(draft.sourceUrl?.trim() ? { url: draft.sourceUrl.trim() } : {}),
          ...(draft.sourceLicense?.trim() ? { license: draft.sourceLicense.trim() } : {}),
        };

  errors.push(...validateBadgeAndSource(badge, source));

  const distKind: DistributionKind = draft.distributionKind ?? "fixed";
  let distribution: Distribution;
  if (distKind === "fixed") {
    distribution = { kind: "fixed" };
  } else if (distKind === "uniform") {
    distribution = {
      kind: "uniform",
      low: draft.uniformLow ?? draft.value,
      high: draft.uniformHigh ?? draft.value,
      badge,
      source,
    };
  } else {
    distribution = {
      kind: "normal",
      mean: draft.normalMean ?? draft.value,
      std: draft.normalStd ?? 0,
      clip_low: draft.normalClipLow ?? null,
      clip_high: draft.normalClipHigh ?? null,
      badge,
      source,
    };
  }

  if (errors.length === 0) {
    errors.push(...validateDistributionAndNominal(draft.value, distribution));
  }

  if (errors.length > 0) {
    return {
      ok: false,
      state,
      errors,
      invalidatedVerdict: false,
    };
  }

  const assumption: Assumption = {
    key: draft.key,
    label: draft.label.trim(),
    value: {
      value: draft.value,
      unit: draft.unit,
      badge,
      source,
    },
    distribution,
    confidence: draft.confidence,
    editable: true,
    binding: draft.binding ?? null,
  };

  const warnings = computeOverrideWarnings({ assumption, constraint });
  const command: AddAssumption = {
    type: "add_assumption",
    assumption,
  };

  const change: AssumptionChangeRecord = {
    key: assumption.key,
    label: assumption.label,
    action: "added",
    previousValue: null,
    nextValue: assumption.value.value,
    unit: assumption.value.unit,
    previousBadge: null,
    nextBadge: assumption.value.badge,
    previousDistributionText: null,
    nextDistributionText: formatAssumptionDistribution(assumption.distribution),
    previousConfidence: null,
    nextConfidence: assumption.confidence,
    warnings,
    changedAt: timestamp,
  };

  const nextChangesByKey = { ...state.changesByKey, [assumption.key]: change };
  const shouldInvalidate = state.verdictState === "valid" || state.verdictState === "invalid";
  const nextVerdictState: VerdictState = shouldInvalidate ? "invalid" : state.verdictState;
  const nextInvalidation = shouldInvalidate
    ? buildAssumptionInvalidationInfo(
        state.initialVerdict,
        Object.keys(nextChangesByKey).length,
        assumption.label,
      )
    : state.invalidation;

  const nextState: AssumptionEditorState = {
    ...state,
    projectAssumptions: [...state.projectAssumptions, assumption],
    changesByKey: nextChangesByKey,
    verdictState: nextVerdictState,
    invalidation: nextInvalidation,
    commandLog: [...state.commandLog, command],
  };

  return {
    ok: true,
    state: nextState,
    command,
    change,
    warnings,
    invalidatedVerdict: shouldInvalidate,
    invalidation: nextInvalidation,
  };
}

/**
 * Remove an editable project assumption from `state`.
 *
 * Refuses read-only rows (planet, engine, or `editable === false`) with `not_editable`.
 * Emits a typed `RemoveAssumption` command and invalidates an existing verdict.
 */
export function applyAssumptionRemove(
  state: AssumptionEditorState,
  key: string,
): AssumptionMutationResult {
  const readOnlyMatch =
    state.planetRows.find((r) => r.key === key) ?? state.engineRows.find((r) => r.key === key);
  if (readOnlyMatch) {
    return {
      ok: false,
      state,
      errors: [
        {
          field: "editable",
          code: "not_editable",
          messageKo: `'${readOnlyMatch.label}'은(는) 읽기 전용 가정이라 삭제할 수 없습니다.`,
        },
      ],
      invalidatedVerdict: false,
    };
  }

  const idx = state.projectAssumptions.findIndex((a) => a.key === key);
  if (idx === -1) {
    return {
      ok: false,
      state,
      errors: [
        {
          field: "key",
          code: "unknown_key",
          messageKo: `가정 '${key}'을(를) 찾을 수 없습니다.`,
        },
      ],
      invalidatedVerdict: false,
    };
  }

  const current = state.projectAssumptions[idx]!;
  if (current.editable === false) {
    return {
      ok: false,
      state,
      errors: [
        {
          field: "editable",
          code: "not_editable",
          messageKo: `'${current.label}'은(는) 읽기 전용 가정이라 삭제할 수 없습니다.`,
        },
      ],
      invalidatedVerdict: false,
    };
  }

  const command: RemoveAssumption = {
    type: "remove_assumption",
    key,
  };

  const change: AssumptionChangeRecord = {
    key,
    label: current.label,
    action: "removed",
    previousValue: current.value.value,
    nextValue: null,
    unit: current.value.unit,
    previousBadge: current.value.badge,
    nextBadge: null,
    previousDistributionText: formatAssumptionDistribution(current.distribution),
    nextDistributionText: null,
    previousConfidence: current.confidence,
    nextConfidence: null,
    warnings: [],
    changedAt: new Date().toISOString(),
  };

  const nextChangesByKey = { ...state.changesByKey, [key]: change };
  const shouldInvalidate = state.verdictState === "valid" || state.verdictState === "invalid";
  const nextVerdictState: VerdictState = shouldInvalidate ? "invalid" : state.verdictState;
  const nextInvalidation = shouldInvalidate
    ? buildAssumptionInvalidationInfo(
        state.initialVerdict,
        Object.keys(nextChangesByKey).length,
        current.label,
      )
    : state.invalidation;

  const nextState: AssumptionEditorState = {
    ...state,
    projectAssumptions: state.projectAssumptions.filter((row) => row.key !== key),
    changesByKey: nextChangesByKey,
    verdictState: nextVerdictState,
    invalidation: nextInvalidation,
    commandLog: [...state.commandLog, command],
  };

  return {
    ok: true,
    state: nextState,
    command,
    change,
    warnings: [],
    invalidatedVerdict: shouldInvalidate,
    invalidation: nextInvalidation,
  };
}

/**
 * Build ordered display rows (`planetRows -> engineRows -> projectAssumptions`) with V5 badge
 * metadata, override warnings, and change diffs.
 */
export function buildAssumptionEditorRows(
  state: AssumptionEditorState,
): readonly AssumptionEditorRow[] {
  const rows: AssumptionEditorRow[] = [];

  const pushRow = (assumption: Assumption, origin: AssumptionRowOrigin) => {
    const editable = origin === "project" && assumption.editable !== false;
    const baseline = origin === "project" ? state.baselineByKey[assumption.key] : undefined;
    const constraint = state.constraintsByKey[assumption.key];
    const warnings =
      origin === "project"
        ? computeOverrideWarnings({ assumption, baseline, constraint })
        : [];
    const catalogWarn = warnings.find((w) => w.badgeModifier);
    rows.push({
      assumption,
      origin,
      editable,
      badgeModifier: catalogWarn?.badgeModifier,
      distributionText: formatAssumptionDistribution(assumption.distribution),
      confidenceLabelKo: CONFIDENCE_LABELS_KO[assumption.confidence],
      sourceSummaryText: formatAssumptionSourceSummary(
        assumption.value.badge,
        assumption.value.source,
      ),
      constraint,
      warnings,
      changeRecord: state.changesByKey[assumption.key] ?? null,
    });
  };

  for (const r of state.planetRows) pushRow(r, "planet");
  for (const r of state.engineRows) pushRow(r, "engine");
  for (const r of state.projectAssumptions) pushRow(r, "project");

  return rows;
}

/**
 * Convert `AssumptionEditorState` into `VerdictAssumptionSummaryRow[]` for seamless handoff to
 * `VerdictCard` (`apps/studio/src/verdict/card.ts`).
 */
export function toVerdictAssumptionSummaryRows(
  state: AssumptionEditorState,
): readonly VerdictAssumptionSummaryRow[] {
  return buildAssumptionEditorRows(state).map((row) => ({
    key: row.assumption.key,
    label: row.assumption.label,
    valueText: formatNumericDisplay(row.assumption.value.value),
    unit: row.assumption.value.unit === "1" ? "" : row.assumption.value.unit,
    badge: row.assumption.value.badge,
    badgeModifier: row.badgeModifier,
    distributionText: row.distributionText,
    confidence: row.assumption.confidence,
    source: row.assumption.value.source,
    changed: row.changeRecord !== null,
    readOnly: !row.editable,
  }));
}

/**
 * Audit rendered `AssumptionEditor` text against V1/V5 forbidden phrases and invalidation copy.
 */
export function auditAssumptionEditorText(
  text: string,
  options: { readonly expectInvalidated?: boolean } = {},
): readonly string[] {
  const violations: string[] = [];
  for (const phrase of FORBIDDEN_ASSUMPTION_EDITOR_PHRASES) {
    if (text.includes(phrase)) {
      violations.push(`Forbidden phrase present: "${phrase}"`);
    }
  }
  if (options.expectInvalidated && !text.includes(VERDICT_CARD_COPY.invalidPhrase)) {
    violations.push(`Invalidated editor must display "${VERDICT_CARD_COPY.invalidPhrase}"`);
  }
  return violations;
}

// ---------------------------------------------------------------------------
// 6. React component: `AssumptionEditor` (SC-04 S2 / S8 / S10)
// ---------------------------------------------------------------------------

export interface AssumptionEditorProps {
  /** Controlled state, or omit to let `AssumptionEditor` manage internal state from `initialState`. */
  readonly state?: AssumptionEditorState;
  readonly initialState?: AssumptionEditorState;
  /** Called on every valid mutation (add/edit/remove) with the next state and core Command. */
  readonly onChange?: (nextState: AssumptionEditorState, command: AssumptionEditCommand) => void;
  /** Called whenever a valid edit invalidates an existing verdict (`verdictState -> "invalid"`). */
  readonly onVerdictInvalidated?: (invalidation: InvalidatedVerdictInfo) => void;
  /** Called when the user clicks `"다시 판정"` inside the invalidation banner. */
  readonly onRejudge?: () => void;
  /** Called when the user clicks any V5 `ValueBadge` (never disabled, V1). */
  readonly onInspectBadge?: (target: AssumptionBadgeInspectEvent) => void;
  /** Disable adding/removing assumptions while keeping existing editable values editable (or read-only mode). */
  readonly readOnly?: boolean;
  /** Optional author label recorded in `source.declared_by` on user edits. */
  readonly declaredBy?: string;
}

interface RowDraft {
  readonly valueText: string;
  readonly distributionKind: DistributionKind;
  readonly uniformLowText: string;
  readonly uniformHighText: string;
  readonly normalMeanText: string;
  readonly normalStdText: string;
  readonly normalClipLowText: string;
  readonly normalClipHighText: string;
  readonly confidence: Confidence;
  readonly sourceRef: string;
}

function createRowDraft(assumption: Assumption): RowDraft {
  const dist = assumption.distribution;
  const val = assumption.value.value;
  const spread = Math.abs(val) > 0 ? Math.abs(val) * 0.1 : 1;
  return {
    valueText: formatNumericDisplay(val),
    distributionKind: dist?.kind ?? "fixed",
    uniformLowText:
      dist?.kind === "uniform"
        ? formatNumericDisplay(dist.low)
        : formatNumericDisplay(val - spread),
    uniformHighText:
      dist?.kind === "uniform"
        ? formatNumericDisplay(dist.high)
        : formatNumericDisplay(val + spread),
    normalMeanText:
      dist?.kind === "normal" ? formatNumericDisplay(dist.mean) : formatNumericDisplay(val),
    normalStdText:
      dist?.kind === "normal"
        ? formatNumericDisplay(dist.std)
        : formatNumericDisplay(Math.abs(val) > 0 ? Math.abs(val) * 0.05 : 0.1),
    normalClipLowText:
      dist?.kind === "normal" && dist.clip_low != null ? formatNumericDisplay(dist.clip_low) : "",
    normalClipHighText:
      dist?.kind === "normal" && dist.clip_high != null ? formatNumericDisplay(dist.clip_high) : "",
    confidence: assumption.confidence,
    sourceRef: "",
  };
}

interface AddFormDraft {
  readonly key: string;
  readonly label: string;
  readonly valueText: string;
  readonly unit: Unit;
  readonly distributionKind: DistributionKind;
  readonly uniformLowText: string;
  readonly uniformHighText: string;
  readonly normalMeanText: string;
  readonly normalStdText: string;
  readonly confidence: Confidence;
  readonly sourceRef: string;
}

const EMPTY_ADD_FORM: AddFormDraft = {
  key: "",
  label: "",
  valueText: "",
  unit: "kg",
  distributionKind: "fixed",
  uniformLowText: "",
  uniformHighText: "",
  normalMeanText: "",
  normalStdText: "",
  confidence: "low",
  sourceRef: ASSUMPTION_EDITOR_COPY.defaultAddRef,
};

function parseStrictNumber(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function parseOptionalNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function renderValueBadgeElement(
  badge: Badge,
  opts: {
    readonly controlName: string;
    readonly ariaLabel: string;
    readonly modifier?: string;
    readonly onClick?: () => void;
  },
): ReactElement {
  return createElement(ValueBadge, {
    kind: badge,
    modifier: opts.modifier,
    "data-ctl": opts.controlName,
    "aria-label": opts.ariaLabel,
    onClick: opts.onClick,
  } as Parameters<typeof ValueBadge>[0]);
}

/**
 * Interactive Assumption Table Editor (`AssumptionEditor`, issue #172, SC-04 S2/S8/S10).
 *
 * Uses `React.createElement` (no JSX required in `.ts`), exclusively `--kin-*` tokens via CSS
 * classes, zero `primary` buttons, and strict V1/V5 invariants.
 */
export function AssumptionEditor(props: AssumptionEditorProps): ReactElement {
  const uid = useId();
  const [internalState, setInternalState] = useState<AssumptionEditorState>(
    () =>
      props.state ??
      props.initialState ??
      createAssumptionEditorState({ projectAssumptions: [] }),
  );
  const state = props.state ?? internalState;
  const rows = buildAssumptionEditorRows(state);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [rowDraft, setRowDraft] = useState<RowDraft | null>(null);
  const [rowErrors, setRowErrors] = useState<readonly AssumptionValidationError[]>([]);
  const [addOpen, setAddOpen] = useState(false);
  const [addDraft, setAddDraft] = useState<AddFormDraft>(EMPTY_ADD_FORM);
  const [addErrors, setAddErrors] = useState<readonly AssumptionValidationError[]>([]);
  const [statusAnnouncement, setStatusAnnouncement] = useState<string>("");

  const commitState = (result: Extract<AssumptionMutationResult, { readonly ok: true }>) => {
    if (!props.state) {
      setInternalState(result.state);
    }
    props.onChange?.(result.state, result.command);
    if (result.invalidatedVerdict && result.invalidation) {
      props.onVerdictInvalidated?.(result.invalidation);
      setStatusAnnouncement(VERDICT_CARD_COPY.invalidPhrase);
    }
  };

  const startEditingRow = (row: AssumptionEditorRow) => {
    if (props.readOnly || !row.editable) return;
    setEditingKey(row.assumption.key);
    setRowDraft(createRowDraft(row.assumption));
    setRowErrors([]);
  };

  const cancelEditingRow = () => {
    setEditingKey(null);
    setRowDraft(null);
    setRowErrors([]);
  };

  const submitRowEdit = (row: AssumptionEditorRow) => {
    if (!rowDraft) return;
    const nominal = parseStrictNumber(rowDraft.valueText);
    const patch: AssumptionEditPatch = {
      value: nominal,
      distributionKind: rowDraft.distributionKind,
      ...(rowDraft.distributionKind === "uniform"
        ? {
            uniformLow: parseStrictNumber(rowDraft.uniformLowText),
            uniformHigh: parseStrictNumber(rowDraft.uniformHighText),
          }
        : {}),
      ...(rowDraft.distributionKind === "normal"
        ? {
            normalMean: parseStrictNumber(rowDraft.normalMeanText),
            normalStd: parseStrictNumber(rowDraft.normalStdText),
            normalClipLow: parseOptionalNumber(rowDraft.normalClipLowText),
            normalClipHigh: parseOptionalNumber(rowDraft.normalClipHighText),
          }
        : {}),
      confidence: rowDraft.confidence,
      ...(rowDraft.sourceRef.trim() ? { sourceRef: rowDraft.sourceRef.trim() } : {}),
      declaredBy: props.declaredBy,
    };

    const result = applyAssumptionEdit(state, row.assumption.key, patch);
    if (!result.ok) {
      setRowErrors(result.errors);
      return;
    }

    setEditingKey(null);
    setRowDraft(null);
    setRowErrors([]);
    commitState(result);
  };

  const handleRemoveRow = (row: AssumptionEditorRow) => {
    if (props.readOnly || !row.editable) return;
    const result = applyAssumptionRemove(state, row.assumption.key);
    if (!result.ok) {
      setRowErrors(result.errors);
      return;
    }
    if (editingKey === row.assumption.key) {
      cancelEditingRow();
    }
    commitState(result);
  };

  const submitAddForm = () => {
    const nominal = parseStrictNumber(addDraft.valueText);
    const draft: NewAssumptionDraft = {
      key: addDraft.key.trim(),
      label: addDraft.label,
      value: nominal,
      unit: addDraft.unit,
      badge: "declared",
      sourceRef: addDraft.sourceRef,
      declaredBy: props.declaredBy,
      distributionKind: addDraft.distributionKind,
      ...(addDraft.distributionKind === "uniform"
        ? {
            uniformLow: parseStrictNumber(addDraft.uniformLowText),
            uniformHigh: parseStrictNumber(addDraft.uniformHighText),
          }
        : {}),
      ...(addDraft.distributionKind === "normal"
        ? {
            normalMean: parseStrictNumber(addDraft.normalMeanText),
            normalStd: parseStrictNumber(addDraft.normalStdText),
          }
        : {}),
      confidence: addDraft.confidence,
    };

    const result = applyAssumptionAdd(state, draft);
    if (!result.ok) {
      setAddErrors(result.errors);
      return;
    }

    setAddOpen(false);
    setAddDraft(EMPTY_ADD_FORM);
    setAddErrors([]);
    commitState(result);
  };

  const handleRowInputKeyDown = (row: AssumptionEditorRow, e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      cancelEditingRow();
    } else if (e.key === "Enter") {
      e.preventDefault();
      submitRowEdit(row);
    }
  };

  const renderInvalidationBanner = (): ReactElement | null => {
    if (state.verdictState !== "invalid" || !state.invalidation) return null;
    const prevSummary = formatPreviousInvalidatedVerdict(state.invalidation);
    return createElement(
      "div",
      {
        role: "status",
        "aria-live": "polite",
        "data-assumption-verdict-invalidated": "1",
        className: "kin-assume-editor__invalid-banner",
      },
      createElement(
        "div",
        { className: "kin-assume-editor__invalid-pill" },
        ASSUMPTION_EDITOR_COPY.invalidatedBannerTitle,
      ),
      createElement(
        "div",
        { className: "kin-assume-editor__invalid-detail" },
        state.invalidation.detailKo,
      ),
      prevSummary
        ? createElement(
            "div",
            { className: "kin-assume-editor__prev-verdict" },
            createElement(
              "span",
              { className: "kin-assume-editor__caption" },
              ASSUMPTION_EDITOR_COPY.previousVerdictLabel,
            ),
            createElement(
              "span",
              {
                className: "kin-assume-editor__prev-strike",
                "data-previous-verdict": "1",
              },
              prevSummary,
            ),
          )
        : null,
      props.onRejudge
        ? createElement(
            "button",
            {
              type: "button",
              "data-ctl": "다시 판정",
              className: "kin-assume-editor__btn kin-assume-editor__btn--secondary",
              onClick: props.onRejudge,
            },
            ASSUMPTION_EDITOR_COPY.rejudgeLabel,
          )
        : null,
    );
  };

  const renderBadgeButton = (row: AssumptionEditorRow): ReactElement => {
    const badge = row.assumption.value.badge;
    const labelWithModifier = [row.badgeModifier, VALUE_BADGE_LABELS[badge]]
      .filter(Boolean)
      .join(" · ");
    return renderValueBadgeElement(badge, {
      modifier: row.badgeModifier,
      controlName: `값 배지: ${row.assumption.label}`,
      ariaLabel: `값 배지 ${labelWithModifier}. 누르면 근거를 엽니다`,
      onClick: () =>
        props.onInspectBadge?.({
          kind: "value",
          assumptionKey: row.assumption.key,
          origin: row.origin,
          controlName: `값 배지: ${row.assumption.label}`,
          badge,
          badgeModifier: row.badgeModifier,
          label: `${row.assumption.label}: ${formatNumericDisplay(row.assumption.value.value)} ${formatAssumptionUnit(row.assumption.value.unit)}`,
          source: row.assumption.value.source,
          sourceSummary: row.sourceSummaryText,
        }),
    });
  };

  const renderRow = (row: AssumptionEditorRow): ReactElement => {
    const a = row.assumption;
    const isEditing = editingKey === a.key && rowDraft !== null;
    const unitDisplay = formatAssumptionUnit(a.value.unit);
    const inputId = `${uid}-val-${a.key}`;
    const errId = `${uid}-err-${a.key}`;
    const hasError = isEditing && rowErrors.length > 0;
    const change = row.changeRecord;
    const showDiff =
      change !== null &&
      change.action === "edited" &&
      change.previousValue !== null &&
      change.nextValue !== null &&
      change.previousValue !== change.nextValue;

    const readOnlyNote =
      row.origin === "planet"
        ? ASSUMPTION_EDITOR_COPY.readOnlyPlanetHint
        : row.origin === "engine"
          ? ASSUMPTION_EDITOR_COPY.readOnlyEngineHint
          : ASSUMPTION_EDITOR_COPY.readOnlySystemHint;

    return createElement(
      "li",
      {
        key: a.key,
        "data-assumption-key": a.key,
        "data-assumption-origin": row.origin,
        "data-assumption-editable": row.editable ? "true" : "false",
        "data-assumption-changed": change ? "true" : "false",
        className: [
          "kin-assume-editor__row",
          change ? "kin-assume-editor__row--changed" : "",
          hasError ? "kin-assume-editor__row--error" : "",
        ]
          .filter(Boolean)
          .join(" "),
      },
      createElement(
        "div",
        { className: "kin-assume-editor__row-top" },
        createElement(
          "label",
          {
            htmlFor: isEditing ? inputId : undefined,
            className: "kin-assume-editor__row-label",
          },
          a.label,
        ),
        !isEditing
          ? createElement(
              "div",
              { className: "kin-assume-editor__row-value-wrap" },
              showDiff
                ? createElement(
                    "span",
                    {
                      className: "kin-assume-editor__mono kin-assume-editor__diff",
                      "data-assumption-diff": a.key,
                    },
                    createElement(
                      "span",
                      { className: "kin-assume-editor__prev-val" },
                      formatNumericDisplay(change.previousValue),
                    ),
                    " → ",
                    formatNumericDisplay(change.nextValue),
                    " ",
                    createElement("span", { className: "kin-assume-editor__unit" }, unitDisplay),
                  )
                : createElement(
                    "span",
                    { className: "kin-assume-editor__mono", "data-assumption-value": a.key },
                    `${formatNumericDisplay(a.value.value)} `,
                    createElement("span", { className: "kin-assume-editor__unit" }, unitDisplay),
                  ),
              row.editable && !props.readOnly
                ? createElement(
                    "button",
                    {
                      type: "button",
                      "data-ctl": `편집: ${a.label}`,
                      "aria-label": `${a.label} 편집`,
                      className: "kin-assume-editor__btn kin-assume-editor__btn--ghost",
                      onClick: () => startEditingRow(row),
                    },
                    ASSUMPTION_EDITOR_COPY.editLabel,
                  )
                : null,
              row.editable && !props.readOnly
                ? createElement(
                    "button",
                    {
                      type: "button",
                      "data-ctl": `삭제: ${a.label}`,
                      "aria-label": `${a.label} 삭제`,
                      className: "kin-assume-editor__btn kin-assume-editor__btn--ghost",
                      onClick: () => handleRemoveRow(row),
                    },
                    ASSUMPTION_EDITOR_COPY.removeLabel,
                  )
                : null,
            )
          : null,
      ),
      isEditing && rowDraft
        ? createElement(
            "div",
            {
              className: "kin-assume-editor__edit-form",
              "data-editing-row": a.key,
            },
            createElement(
              "div",
              { className: "kin-assume-editor__field-row" },
              createElement("label", { htmlFor: inputId, className: "kin-assume-editor__caption" }, "값"),
              createElement("input", {
                id: inputId,
                type: "text",
                inputMode: "decimal",
                "data-ctl": `값 칸: ${a.label}`,
                "aria-invalid": hasError ? "true" : "false",
                "aria-describedby": hasError ? errId : undefined,
                className: hasError
                  ? "kin-assume-editor__input kin-assume-editor__input--invalid"
                  : "kin-assume-editor__input",
                value: rowDraft.valueText,
                onChange: (e: { target: { value: string } }) =>
                  setRowDraft({ ...rowDraft, valueText: e.target.value }),
                onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => handleRowInputKeyDown(row, e),
              }),
              createElement("span", { className: "kin-assume-editor__unit" }, unitDisplay),
            ),
            createElement(
              "div",
              { className: "kin-assume-editor__field-row" },
              createElement(
                "label",
                { htmlFor: `${uid}-dist-${a.key}`, className: "kin-assume-editor__caption" },
                "분포",
              ),
              createElement(
                "select",
                {
                  id: `${uid}-dist-${a.key}`,
                  "data-ctl": `분포 선택: ${a.label}`,
                  className: "kin-assume-editor__select",
                  value: rowDraft.distributionKind,
                  onChange: (e: { target: { value: string } }) =>
                    setRowDraft({
                      ...rowDraft,
                      distributionKind: e.target.value as DistributionKind,
                    }),
                },
                ...DISTRIBUTION_KINDS.map((kind) =>
                  createElement(
                    "option",
                    { key: kind, value: kind },
                    DISTRIBUTION_KIND_LABELS_KO[kind],
                  ),
                ),
              ),
            ),
            rowDraft.distributionKind === "uniform"
              ? createElement(
                  "div",
                  { className: "kin-assume-editor__dist-params" },
                  createElement(
                    "label",
                    { className: "kin-assume-editor__caption" },
                    "하한",
                    createElement("input", {
                      type: "text",
                      inputMode: "decimal",
                      "data-ctl": `균등 하한: ${a.label}`,
                      className: "kin-assume-editor__input",
                      value: rowDraft.uniformLowText,
                      onChange: (e: { target: { value: string } }) =>
                        setRowDraft({ ...rowDraft, uniformLowText: e.target.value }),
                      onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => handleRowInputKeyDown(row, e),
                    }),
                  ),
                  createElement(
                    "label",
                    { className: "kin-assume-editor__caption" },
                    "상한",
                    createElement("input", {
                      type: "text",
                      inputMode: "decimal",
                      "data-ctl": `균등 상한: ${a.label}`,
                      className: "kin-assume-editor__input",
                      value: rowDraft.uniformHighText,
                      onChange: (e: { target: { value: string } }) =>
                        setRowDraft({ ...rowDraft, uniformHighText: e.target.value }),
                      onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => handleRowInputKeyDown(row, e),
                    }),
                  ),
                )
              : null,
            rowDraft.distributionKind === "normal"
              ? createElement(
                  "div",
                  { className: "kin-assume-editor__dist-params" },
                  createElement(
                    "label",
                    { className: "kin-assume-editor__caption" },
                    "평균 μ",
                    createElement("input", {
                      type: "text",
                      inputMode: "decimal",
                      "data-ctl": `정규 평균: ${a.label}`,
                      className: "kin-assume-editor__input",
                      value: rowDraft.normalMeanText,
                      onChange: (e: { target: { value: string } }) =>
                        setRowDraft({ ...rowDraft, normalMeanText: e.target.value }),
                      onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => handleRowInputKeyDown(row, e),
                    }),
                  ),
                  createElement(
                    "label",
                    { className: "kin-assume-editor__caption" },
                    "표준편차 σ",
                    createElement("input", {
                      type: "text",
                      inputMode: "decimal",
                      "data-ctl": `정규 표준편차: ${a.label}`,
                      className: "kin-assume-editor__input",
                      value: rowDraft.normalStdText,
                      onChange: (e: { target: { value: string } }) =>
                        setRowDraft({ ...rowDraft, normalStdText: e.target.value }),
                      onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => handleRowInputKeyDown(row, e),
                    }),
                  ),
                )
              : null,
            createElement(
              "div",
              { className: "kin-assume-editor__field-row" },
              createElement(
                "label",
                { htmlFor: `${uid}-conf-${a.key}`, className: "kin-assume-editor__caption" },
                "신뢰도",
              ),
              createElement(
                "select",
                {
                  id: `${uid}-conf-${a.key}`,
                  "data-ctl": `신뢰도 선택: ${a.label}`,
                  className: "kin-assume-editor__select",
                  value: rowDraft.confidence,
                  onChange: (e: { target: { value: string } }) =>
                    setRowDraft({ ...rowDraft, confidence: e.target.value as Confidence }),
                },
                ...CONFIDENCE_LEVELS.map((lvl) =>
                  createElement("option", { key: lvl, value: lvl }, CONFIDENCE_LABELS_KO[lvl]),
                ),
              ),
            ),
            createElement(
              "div",
              { className: "kin-assume-editor__field-row" },
              createElement(
                "label",
                { htmlFor: `${uid}-src-${a.key}`, className: "kin-assume-editor__caption" },
                "선언 근거",
              ),
              createElement("input", {
                id: `${uid}-src-${a.key}`,
                type: "text",
                "data-ctl": `출처 입력: ${a.label}`,
                placeholder: ASSUMPTION_EDITOR_COPY.defaultUserDeclaredRef,
                className: "kin-assume-editor__input kin-assume-editor__input--wide",
                value: rowDraft.sourceRef,
                onChange: (e: { target: { value: string } }) =>
                  setRowDraft({ ...rowDraft, sourceRef: e.target.value }),
                onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => handleRowInputKeyDown(row, e),
              }),
            ),
            hasError
              ? createElement(
                  "div",
                  {
                    id: errId,
                    role: "alert",
                    "data-validation-error": a.key,
                    className: "kin-assume-editor__error",
                  },
                  ...rowErrors.map((err, idx) =>
                    createElement(
                      "div",
                      { key: `${err.code}-${idx}` },
                      `${err.messageKo} 값을 바꾸지 않았고 ${formatNumericDisplay(a.value.value)} ${unitDisplay} 그대로입니다. 판정도 그대로입니다.`,
                    ),
                  ),
                )
              : null,
            createElement(
              "div",
              { className: "kin-assume-editor__actions" },
              createElement(
                "button",
                {
                  type: "button",
                  "data-ctl": `적용: ${a.label}`,
                  className: "kin-assume-editor__btn kin-assume-editor__btn--secondary",
                  onClick: () => submitRowEdit(row),
                },
                ASSUMPTION_EDITOR_COPY.saveLabel,
              ),
              createElement(
                "button",
                {
                  type: "button",
                  "data-ctl": `취소: ${a.label}`,
                  className: "kin-assume-editor__btn kin-assume-editor__btn--ghost",
                  onClick: cancelEditingRow,
                },
                ASSUMPTION_EDITOR_COPY.cancelLabel,
              ),
            ),
          )
        : null,
      createElement(
        "div",
        { className: "kin-assume-editor__row-meta" },
        renderBadgeButton(row),
        createElement(
          "span",
          { className: "kin-assume-editor__caption", "data-assumption-distribution": a.key },
          row.distributionText,
        ),
        createElement(
          "span",
          { className: "kin-assume-editor__caption", "data-assumption-confidence": a.key },
          `신뢰도 ${row.confidenceLabelKo}`,
        ),
        !row.editable
          ? createElement("span", { className: "kin-assume-editor__caption" }, readOnlyNote)
          : null,
      ),
      createElement(
        "div",
        { className: "kin-assume-editor__source-line", "data-assumption-source": a.key },
        `출처: ${row.sourceSummaryText}`,
      ),
      change && change.previousBadge && change.nextBadge && change.previousBadge !== change.nextBadge
        ? createElement(
            "div",
            {
              className: "kin-assume-editor__badge-transition",
              "data-badge-transition": a.key,
            },
            `배지: ${VALUE_BADGE_LABELS[change.previousBadge]} → ${VALUE_BADGE_LABELS[change.nextBadge]}`,
          )
        : null,
      row.warnings.length > 0
        ? createElement(
            "ul",
            {
              className: "kin-assume-editor__warnings",
              "aria-label": `${a.label} 덮어쓰기 경고`,
            },
            ...row.warnings.map((w) =>
              createElement(
                "li",
                {
                  key: w.code,
                  "data-override-warning": w.code,
                  className:
                    w.severity === "warning"
                      ? "kin-assume-editor__warning kin-assume-editor__warning--warn"
                      : "kin-assume-editor__warning kin-assume-editor__warning--info",
                },
                w.messageKo,
              ),
            ),
          )
        : null,
    );
  };

  const renderAddForm = (): ReactElement | null => {
    if (!addOpen || props.readOnly) return null;
    return createElement(
      "div",
      {
        className: "kin-assume-editor__add-form",
        role: "form",
        "aria-label": ASSUMPTION_EDITOR_COPY.addFormTitle,
        "data-add-assumption-form": "1",
      },
      createElement(
        "div",
        { className: "kin-assume-editor__add-title" },
        ASSUMPTION_EDITOR_COPY.addFormTitle,
      ),
      createElement(
        "div",
        { className: "kin-assume-editor__field-row" },
        createElement("label", { htmlFor: `${uid}-add-key`, className: "kin-assume-editor__caption" }, "키"),
        createElement("input", {
          id: `${uid}-add-key`,
          type: "text",
          "data-ctl": "새 가정 키",
          placeholder: "payload_mass",
          className: "kin-assume-editor__input kin-assume-editor__input--wide",
          value: addDraft.key,
          onChange: (e: { target: { value: string } }) =>
            setAddDraft({ ...addDraft, key: e.target.value }),
        }),
      ),
      createElement(
        "div",
        { className: "kin-assume-editor__field-row" },
        createElement("label", { htmlFor: `${uid}-add-label`, className: "kin-assume-editor__caption" }, "이름"),
        createElement("input", {
          id: `${uid}-add-label`,
          type: "text",
          "data-ctl": "새 가정 이름",
          placeholder: "적재 질량",
          className: "kin-assume-editor__input kin-assume-editor__input--wide",
          value: addDraft.label,
          onChange: (e: { target: { value: string } }) =>
            setAddDraft({ ...addDraft, label: e.target.value }),
        }),
      ),
      createElement(
        "div",
        { className: "kin-assume-editor__field-row" },
        createElement("label", { htmlFor: `${uid}-add-val`, className: "kin-assume-editor__caption" }, "값"),
        createElement("input", {
          id: `${uid}-add-val`,
          type: "text",
          inputMode: "decimal",
          "data-ctl": "새 가정 값",
          className: "kin-assume-editor__input",
          value: addDraft.valueText,
          onChange: (e: { target: { value: string } }) =>
            setAddDraft({ ...addDraft, valueText: e.target.value }),
        }),
        createElement(
          "select",
          {
            "aria-label": "단위",
            "data-ctl": "새 가정 단위",
            className: "kin-assume-editor__select",
            value: addDraft.unit,
            onChange: (e: { target: { value: string } }) =>
              setAddDraft({ ...addDraft, unit: e.target.value as Unit }),
          },
          ...ASSUMPTION_UNITS.map((u) =>
            createElement("option", { key: u, value: u }, formatAssumptionUnit(u)),
          ),
        ),
      ),
      createElement(
        "div",
        { className: "kin-assume-editor__field-row" },
        createElement("label", { htmlFor: `${uid}-add-conf`, className: "kin-assume-editor__caption" }, "신뢰도"),
        createElement(
          "select",
          {
            id: `${uid}-add-conf`,
            "data-ctl": "새 가정 신뢰도",
            className: "kin-assume-editor__select",
            value: addDraft.confidence,
            onChange: (e: { target: { value: string } }) =>
              setAddDraft({ ...addDraft, confidence: e.target.value as Confidence }),
          },
          ...CONFIDENCE_LEVELS.map((lvl) =>
            createElement("option", { key: lvl, value: lvl }, CONFIDENCE_LABELS_KO[lvl]),
          ),
        ),
      ),
      createElement(
        "div",
        { className: "kin-assume-editor__field-row" },
        createElement("label", { htmlFor: `${uid}-add-src`, className: "kin-assume-editor__caption" }, "출처"),
        createElement("input", {
          id: `${uid}-add-src`,
          type: "text",
          "data-ctl": "새 가정 출처",
          className: "kin-assume-editor__input kin-assume-editor__input--wide",
          value: addDraft.sourceRef,
          onChange: (e: { target: { value: string } }) =>
            setAddDraft({ ...addDraft, sourceRef: e.target.value }),
        }),
      ),
      addErrors.length > 0
        ? createElement(
            "div",
            {
              role: "alert",
              "data-add-validation-error": "1",
              className: "kin-assume-editor__error",
            },
            ...addErrors.map((err, idx) =>
              createElement("div", { key: `${err.code}-${idx}` }, err.messageKo),
            ),
          )
        : null,
      createElement(
        "div",
        { className: "kin-assume-editor__actions" },
        createElement(
          "button",
          {
            type: "button",
            "data-ctl": "새 가정 저장",
            className: "kin-assume-editor__btn kin-assume-editor__btn--secondary",
            onClick: submitAddForm,
          },
          ASSUMPTION_EDITOR_COPY.saveLabel,
        ),
        createElement(
          "button",
          {
            type: "button",
            "data-ctl": "새 가정 취소",
            className: "kin-assume-editor__btn kin-assume-editor__btn--ghost",
            onClick: () => {
              setAddOpen(false);
              setAddDraft(EMPTY_ADD_FORM);
              setAddErrors([]);
            },
          },
          ASSUMPTION_EDITOR_COPY.cancelLabel,
        ),
      ),
    );
  };

  return createElement(
    "section",
    {
      "aria-label": ASSUMPTION_EDITOR_COPY.heading,
      "data-assumption-editor": "1",
      "data-verdict-state": state.verdictState,
      className: "kin-assume-editor",
    },
    renderInvalidationBanner(),
    createElement(
      "div",
      { className: "kin-assume-editor__header" },
      createElement(
        "div",
        { className: "kin-assume-editor__header-text" },
        createElement(
          "span",
          { className: "kin-assume-editor__title" },
          `${ASSUMPTION_EDITOR_COPY.heading} · 가정 ${rows.length}개`,
        ),
        createElement(
          "span",
          { className: "kin-assume-editor__caption" },
          ASSUMPTION_EDITOR_COPY.columnHint,
        ),
      ),
      !props.readOnly
        ? createElement(
            "button",
            {
              type: "button",
              "data-ctl": "가정 추가",
              className: "kin-assume-editor__btn kin-assume-editor__btn--secondary",
              onClick: () => {
                setAddOpen((prev) => !prev);
                setAddErrors([]);
              },
            },
            ASSUMPTION_EDITOR_COPY.addButtonLabel,
          )
        : null,
    ),
    state.modelLabels.length > 0
      ? createElement(
          "ul",
          { className: "kin-assume-editor__model-labels", "aria-label": "모델 근사 라벨" },
          ...state.modelLabels.map((lbl) =>
            createElement("li", { key: lbl, className: "kin-assume-editor__model-label" }, lbl),
          ),
        )
      : null,
    renderAddForm(),
    rows.length > 0
      ? createElement(
          "ul",
          { className: "kin-assume-editor__list" },
          ...rows.map((row) => renderRow(row)),
        )
      : createElement(
          "div",
          { className: "kin-assume-editor__empty" },
          ASSUMPTION_EDITOR_COPY.emptyListText,
        ),
    createElement(
      "div",
      { className: "kin-assume-editor__footer-hint" },
      ASSUMPTION_EDITOR_COPY.editInvalidationHint,
    ),
    statusAnnouncement
      ? createElement(
          "div",
          {
            className: "kin-assume-editor__sr-only",
            role: "status",
            "aria-live": "polite",
          },
          statusAnnouncement,
        )
      : null,
  );
}
