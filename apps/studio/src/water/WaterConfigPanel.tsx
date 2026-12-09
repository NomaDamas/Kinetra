/**
 * SC-12 Water body configuration & fluid approximation label UI (`FL-04c`, issue #300).
 *
 * Implements:
 * - Reference liquid catalog imported strictly from `data/liquids/*.json` (`freshwater.json`,
 *   `seawater.json`) and planetary surface-liquid availability imported strictly from
 *   `data/bodies/*.json` (`earth.json`, `mars.json`, `moon.json`) — zero hardcoded gravity or
 *   liquid density literals.
 * - `WaterConfigController`: immutable command-driven state manager with linear undo/redo,
 *   water-body CRUD, non-overlapping footprint checks, planetary liquid availability guard
 *   (`FL-02c`), user-declared liquid override validation (forbidding fabricated citations),
 *   water level / extent / depth / current (declarative metadata, model-excluded disclosure) /
 *   visual-only wave parameter editing, and automatic V1 verdict invalidation (`verdictState`
 *   `"valid"` -> `"invalid"` on physical changes while keeping visual-only wave toggles
 *   physics-invariant so trajectory hashes & verdicts are never disturbed by display-only waves).
 * - `WaterConfigPanel`: accessible React panel for SC-12 with states:
 *   1. 수역 없음 (empty state with add CTA)
 *   2. 수역 추가·편집 (liquid selector, horizontal extent, surface elevation, depth, current
 *      metadata with out-of-model honesty notice, visual-only wave parameters)
 *   3. 사용자 선언 액체 확인 (planet non-natural liquid warning `[확인 필요]` + exact FL-02c
 *      notice `"이 행성 표면에 이 액체가 있다는 근거는 없습니다(사용자 선언)"` + explicit override
 *      confirmation + custom declared density/viscosity with V5 `ValueBadge`)
 *   4. 유체 근사 라벨 세 종 (`근사: 부력`, `근사: 수중 항력`, `근사: 부가질량`) +
 *      `시각 전용: 파도` + non-dismissible FL-04a wave honesty notice
 *   5. 판정 카드의 `"이 모델이 보지 않는 것"` 목록 (`파도 하중`, `조파 저항`, `슬로싱`, `공동`)
 *      plus undo/redo toolbar, V5 evidence popover, and verdict-invalidation banner.
 *
 * Styling uses exclusively `@kinetra/ui` tokens (zero raw hex/rgba literals).
 */

import type { Badge, Body, Liquid, Quantity, Source, VerdictState } from "@kinetra/schemas";
import { EvidenceLevel, VALUE_BADGE_LABELS, ValueBadge, type L2Verdict } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";
import earthBodyJson from "../../../../data/bodies/earth.json" with { type: "json" };
import marsBodyJson from "../../../../data/bodies/mars.json" with { type: "json" };
import moonBodyJson from "../../../../data/bodies/moon.json" with { type: "json" };
import freshwaterJson from "../../../../data/liquids/freshwater.json" with { type: "json" };
import seawaterJson from "../../../../data/liquids/seawater.json" with { type: "json" };
import type { PlanetId } from "../state.ts";
import {
  buildFluidLabelsSummary,
  buildPhysicalWaterPayload,
  formatWaterDensity,
  formatWaterMeters,
  normalizeWaterBody,
  validateWaterVerdictCardText,
  VISUAL_WAVES_HONESTY_NOTICE,
  WATER_OUT_OF_MODEL_HEADING,
  WATER_OUT_OF_MODEL_ITEMS,
  type FluidModelLabelEntry,
  type NormalizedWaterBody,
  type WaterBodySpec,
} from "./contract.ts";
import { FluidVerdictOutOfModelSection } from "./FluidLabelsPanel.tsx";
import {
  DEFAULT_WAVE_COMPONENTS,
  DEFAULT_WAVE_PHASE_SPEED_RAD_PER_SEC,
  type PhysicalWaterBodyPayload,
  type WaveSynthesisMode,
} from "./waves.ts";

// ---------------------------------------------------------------------------
// Authoritative data/liquids/*.json & data/bodies/*.json catalogs (V5)
// ---------------------------------------------------------------------------

/** Canonical reference liquids loaded verbatim from `data/liquids/*.json` (zero hardcoded densities). */
export const REFERENCE_LIQUIDS: Readonly<Record<string, Liquid>> = Object.freeze({
  freshwater: freshwaterJson as Liquid,
  seawater: seawaterJson as Liquid,
});

/** Canonical planet definitions loaded verbatim from `data/bodies/*.json` (zero hardcoded gravities). */
export const PLANET_BODIES: Readonly<Record<PlanetId, Body>> = Object.freeze({
  earth: earthBodyJson as Body,
  mars: marsBodyJson as Body,
  moon: moonBodyJson as Body,
});

export const PLANET_DISPLAY_NAMES: Readonly<Record<PlanetId, string>> = Object.freeze({
  earth: "지구",
  mars: "화성",
  moon: "달",
});

export const LIQUID_DISPLAY_NAMES_KO: Readonly<Record<string, string>> = Object.freeze({
  freshwater: "담수",
  seawater: "해수",
});

/** Exact FL-02c disclosure for non-natural surface liquids (`packages/core/src/kinetra_core/liquid_guard.py`). */
export const NO_SURFACE_LIQUID_EVIDENCE_NOTICE =
  "이 행성 표면에 이 액체가 있다는 근거는 없습니다(사용자 선언)" as const;

/** Exact FL-02c verification tag attached to planetary surface-liquid override warnings. */
export const WATER_UNVERIFIED_TAG = "[확인 필요]" as const;

/** Exact V1 verdict-invalidation banner heading when physical water configuration changes. */
export const WATER_VERDICT_INVALIDATION_LABEL = "무효: 수역 설정 변경" as const;

/** Honest model-boundary notice for current velocity settings (engine S2 assumes quiescent water). */
export const WATER_CURRENT_MODEL_BOUNDARY_NOTICE =
  "조류·유속은 현재 S2 정지 수역 모델 밖입니다(선언 기록용이며 물리 궤적에 반영되지 않음)" as const;

/** Physical plausibility bounds matching `kinetra_core.liquid_guard` (no Earth density literal). */
export const MIN_DECLARED_DENSITY_KG_PER_M3 = 50;
export const MAX_DECLARED_DENSITY_KG_PER_M3 = 25_000;
export const MIN_DECLARED_VISCOSITY_PA_S = 1e-6;
export const MAX_DECLARED_VISCOSITY_PA_S = 1e4;

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const FABRICATED_CITE_PATTERNS: readonly {
  readonly label: string;
  readonly pattern: RegExp;
}[] = Object.freeze([
  { label: "url", pattern: /https?:\/\//i },
  { label: "doi", pattern: /\bdoi\s*:/i },
  { label: "accessed_date", pattern: /\baccessed\s+\d{4}-\d{2}-\d{2}\b/i },
  { label: "ittc_standard", pattern: /\bittc\b|7\.5-02-01-03/i },
  { label: "nasa_or_usgs_factsheet", pattern: /\b(?:nssdca|nasa\s+fact\s+sheet|usgs\s+water)\b/i },
  { label: "data_file_path", pattern: /(?:^|[\s'"(])data\/(?:liquids|bodies)\//i },
  { label: "cite_badge_claim", pattern: /(?:badge\s*[:=]\s*['"]?cite\b|\(인용\)|\[인용\]|출처\s*인용)/i },
]);

// ---------------------------------------------------------------------------
// Types & domain contracts
// ---------------------------------------------------------------------------

/** User-declared liquid override (`FL-02c`, always carries `badge: "declared"`). */
export interface DeclaredLiquidInput {
  readonly id: string;
  readonly name: string;
  readonly densityKgPerM3: number;
  readonly dynamicViscosityPaS: number;
  readonly sourceRef: string;
  readonly declaredBy: string;
  readonly note?: string;
}

/**
 * Declarative water-current metadata (speed + heading).
 * Because S2 fluid physics (`FL-03`) models a quiescent water column, non-zero current is
 * explicitly tagged as `declared` + out-of-model metadata and never alters physical payload.
 */
export interface WaterCurrentConfig {
  readonly speedMps: number;
  readonly headingDeg: number;
  readonly badge: Badge;
  readonly source: Source;
}

/** Visual-only wave parameters editable in SC-12 (`affectsPhysics: false` invariant). */
export interface WaterVisualWaveConfig {
  readonly enabled: boolean;
  readonly mode: WaveSynthesisMode;
  readonly amplitudeM: number;
  readonly wavelengthM: number;
  readonly steepness: number;
  readonly phaseSpeedRadPerSec: number;
  readonly rippleCount: number;
  readonly badge: Badge;
  readonly source: Source;
}

/** Editable water body record managed by `WaterConfigController` and `WaterConfigPanel`. */
export interface WaterBodyConfigItem {
  readonly id: string;
  readonly name: string;
  readonly liquidId: string;
  readonly allowOverride: boolean;
  readonly declaredLiquid: DeclaredLiquidInput | null;
  readonly placement: {
    readonly x: number;
    readonly y: number;
    readonly yaw: number;
    readonly badge: Badge;
    readonly source: Source;
  };
  readonly lengthM: Quantity;
  readonly widthM: Quantity;
  readonly surfaceElevationM: Quantity;
  readonly depthM: Quantity;
  readonly current: WaterCurrentConfig;
}

export interface WaterVerdictContext {
  readonly state: VerdictState;
  readonly previousCode: L2Verdict | null;
  readonly invalidatedReason: "water_config_changed" | null;
}

export interface WaterConfigState {
  readonly planetId: PlanetId;
  readonly waterBodies: readonly WaterBodyConfigItem[];
  readonly selectedWaterBodyId: string | null;
  readonly addedMassEnabled: boolean;
  readonly visualWaves: WaterVisualWaveConfig;
  readonly verdict: WaterVerdictContext;
  readonly revision: number;
}

export interface WaterHistorySnapshot {
  readonly waterBodies: readonly WaterBodyConfigItem[];
  readonly selectedWaterBodyId: string | null;
  readonly addedMassEnabled: boolean;
  readonly visualWaves: WaterVisualWaveConfig;
}

export interface WaterEditActionResult {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly error: string | null;
  readonly verdictInvalidated: boolean;
  readonly state: WaterConfigState;
}

export interface WaterAvailabilityAssessment {
  readonly allowedByDefault: boolean;
  readonly isNaturalOnPlanet: boolean;
  readonly requiresOverride: boolean;
  readonly effectiveBadge: Badge;
  readonly planetSurfaceNote: string;
  readonly warningText: string | null;
  readonly verdictNotice: string | null;
}

export interface WaterEvidencePopoverPayload {
  readonly title: string;
  readonly valueText: string;
  readonly badge: Badge;
  readonly modifier?: string;
  readonly source: Source;
  readonly note?: string;
}

// ---------------------------------------------------------------------------
// Default factories & provenance helpers
// ---------------------------------------------------------------------------

function makeQuantity(
  value: number,
  unit: Quantity["unit"],
  badge: Badge,
  ref: string,
  declaredBy?: string,
): Quantity {
  const source: Source =
    badge === "declared"
      ? { ref, declared_by: declaredBy ?? "user" }
      : { ref };
  return { value, unit, badge, source };
}

export function createDefaultVisualWaveConfig(): WaterVisualWaveConfig {
  const primary = DEFAULT_WAVE_COMPONENTS[0]!;
  return {
    enabled: false,
    mode: "gerstner",
    amplitudeM: primary.amplitudeM,
    wavelengthM: primary.wavelengthM,
    steepness: primary.steepness ?? 0.35,
    phaseSpeedRadPerSec: primary.phaseSpeedRadPerSec ?? DEFAULT_WAVE_PHASE_SPEED_RAD_PER_SEC,
    rippleCount: 5,
    badge: "default",
    source: {
      ref: "SC-12 시각 전용 파도 기본값(물리 수면은 평면, 궤적 해시에 영향 없음)",
    },
  };
}

export function createDefaultWaterCurrentConfig(): WaterCurrentConfig {
  return {
    speedMps: 0,
    headingDeg: 0,
    badge: "default",
    source: {
      ref: "정지 수역 기본값(유속 0 m/s; S2 유체 모델은 정지 수역을 가정함)",
    },
  };
}

/**
 * Create a starter `WaterBodyConfigItem` without hardcoding any liquid density literal.
 * Chooses the planet's first natural reference liquid when available (e.g. `seawater` on Earth),
 * or falls back to `freshwater` with `allowOverride: false` so planetary guard UI can prompt
 * the user explicitly on Mars/Moon.
 */
export function createStarterWaterBodyConfig(options: {
  readonly id: string;
  readonly name?: string;
  readonly planetId: PlanetId;
  readonly existingCount?: number;
  readonly liquidId?: string;
  readonly liquids?: Readonly<Record<string, Liquid>>;
  readonly bodies?: Readonly<Record<PlanetId, Body>>;
  readonly declaredBy?: string;
  readonly allowOverride?: boolean;
  readonly declaredLiquid?: DeclaredLiquidInput | null;
}): WaterBodyConfigItem {
  const bodies = options.bodies ?? PLANET_BODIES;
  const liquids = options.liquids ?? REFERENCE_LIQUIDS;
  const body = bodies[options.planetId];
  const natural = body.surface_liquids.liquids ?? [];
  const defaultLiquidId =
    options.liquidId ??
    (natural[0] && liquids[natural[0]] ? natural[0] : Object.keys(liquids)[0] ?? "freshwater");
  const offsetIndex = options.existingCount ?? 0;
  const xOffset = offsetIndex * 10;

  return {
    id: options.id,
    name: options.name ?? `수역 ${offsetIndex + 1}`,
    liquidId: defaultLiquidId,
    allowOverride: options.allowOverride ?? false,
    declaredLiquid: options.declaredLiquid ?? null,
    placement: {
      x: xOffset,
      y: 0,
      yaw: 0,
      badge: "default",
      source: { ref: "SC-12 새 수역 기본 배치" },
    },
    lengthM: makeQuantity(8, "m", "default", "SC-12 새 수역 기본 길이"),
    widthM: makeQuantity(6, "m", "default", "SC-12 새 수역 기본 너비"),
    surfaceElevationM: makeQuantity(0, "m", "default", "SC-12 새 수역 기본 수면 높이"),
    depthM: makeQuantity(2, "m", "default", "SC-12 새 수역 기본 수심"),
    current: createDefaultWaterCurrentConfig(),
  };
}

// ---------------------------------------------------------------------------
// Validation & availability guard (FL-02c / FL-02b parity)
// ---------------------------------------------------------------------------

/** Validate a user-declared liquid definition against FL-02c bounds and anti-fabrication rules. */
export function validateDeclaredLiquidInput(input: DeclaredLiquidInput): string | null {
  if (!ID_PATTERN.test(input.id)) {
    return `액체 ID("${input.id}") 형식이 올바르지 않습니다(영문자로 시작, 영숫자/_/- 64자 이하).`;
  }
  if (input.name.trim().length === 0) {
    return "사용자 선언 액체 이름을 입력하세요.";
  }
  if (
    !Number.isFinite(input.densityKgPerM3) ||
    input.densityKgPerM3 < MIN_DECLARED_DENSITY_KG_PER_M3 ||
    input.densityKgPerM3 > MAX_DECLARED_DENSITY_KG_PER_M3
  ) {
    return `액체 밀도는 ${MIN_DECLARED_DENSITY_KG_PER_M3}~${MAX_DECLARED_DENSITY_KG_PER_M3} kg/m^3 범위의 유한한 값이어야 합니다.`;
  }
  if (
    !Number.isFinite(input.dynamicViscosityPaS) ||
    input.dynamicViscosityPaS < MIN_DECLARED_VISCOSITY_PA_S ||
    input.dynamicViscosityPaS > MAX_DECLARED_VISCOSITY_PA_S
  ) {
    return `점성은 ${MIN_DECLARED_VISCOSITY_PA_S}~${MAX_DECLARED_VISCOSITY_PA_S} Pa*s 범위의 유한한 값이어야 합니다.`;
  }
  if (input.sourceRef.trim().length === 0) {
    return "사용자 선언 근거 설명을 입력하세요(빈 값은 허용되지 않습니다).";
  }
  for (const rule of FABRICATED_CITE_PATTERNS) {
    if (rule.pattern.test(input.sourceRef)) {
      return `사용자 선언 근거에 인용 문헌 형식(${rule.label})을 사칭할 수 없습니다. 직접 선언한 가정으로 적으세요.`;
    }
  }
  return null;
}

/**
 * Assess whether a liquid is naturally available on `planetId` using `data/bodies/*.json`.
 */
export function assessPlanetaryLiquidAvailability(
  planetId: PlanetId,
  liquidId: string,
  bodies: Readonly<Record<PlanetId, Body>> = PLANET_BODIES,
): WaterAvailabilityAssessment {
  const body = bodies[planetId];
  const naturalLiquids = body.surface_liquids.liquids ?? [];
  const isNaturalOnPlanet = naturalLiquids.includes(liquidId);
  const planetSurfaceNote = body.surface_liquids.note;

  if (isNaturalOnPlanet) {
    return {
      allowedByDefault: true,
      isNaturalOnPlanet: true,
      requiresOverride: false,
      effectiveBadge: "cite",
      planetSurfaceNote,
      warningText: null,
      verdictNotice: null,
    };
  }

  return {
    allowedByDefault: false,
    isNaturalOnPlanet: false,
    requiresOverride: true,
    effectiveBadge: "declared",
    planetSurfaceNote,
    warningText: `${WATER_UNVERIFIED_TAG} ${NO_SURFACE_LIQUID_EVIDENCE_NOTICE} [${PLANET_DISPLAY_NAMES[planetId]}(${planetId}), ${liquidId}] — ${planetSurfaceNote}`,
    verdictNotice: NO_SURFACE_LIQUID_EVIDENCE_NOTICE,
  };
}

/**
 * Convert a `WaterBodyConfigItem` + reference catalog into a `Liquid` record suitable for
 * `normalizeWaterBody` (never falling back to hardcoded density literals).
 */
export function resolveConfigLiquid(
  item: WaterBodyConfigItem,
  liquids: Readonly<Record<string, Liquid>> = REFERENCE_LIQUIDS,
  bodies: Readonly<Record<PlanetId, Body>> = PLANET_BODIES,
  planetId: PlanetId = "earth",
): Liquid {
  const availability = assessPlanetaryLiquidAvailability(planetId, item.liquidId, bodies);

  if (item.declaredLiquid !== null) {
    const d = item.declaredLiquid;
    const declaredSource: Source = {
      ref: d.sourceRef,
      declared_by: d.declaredBy || "user",
    };
    return {
      id: d.id,
      name: d.name,
      density: {
        value: d.densityKgPerM3,
        unit: "kg/m^3",
        badge: "declared",
        source: declaredSource,
      },
      dynamic_viscosity: {
        value: d.dynamicViscosityPaS,
        unit: "Pa*s",
        badge: "declared",
        source: declaredSource,
      },
      reference_temperature: {
        value: 293.15,
        unit: "K",
        badge: "declared",
        source: declaredSource,
      },
      reference_pressure: {
        value: 101325,
        unit: "Pa",
        badge: "declared",
        source: declaredSource,
      },
      salinity_g_per_kg: 0,
    };
  }

  const refLiquid = liquids[item.liquidId];
  if (!refLiquid) {
    throw new Error(`Unknown liquid "${item.liquidId}" and no user-declared liquid provided`);
  }

  if (!availability.isNaturalOnPlanet) {
    return {
      ...refLiquid,
      density: {
        ...refLiquid.density,
        badge: "declared",
        source: {
          ref: `사용자 선언(${PLANET_DISPLAY_NAMES[planetId]}에 기준 액체 ${refLiquid.id}를 수동 적용)`,
          declared_by: "user",
        },
      },
    };
  }

  return refLiquid;
}

/** Convert a `WaterBodyConfigItem` to `WaterBodySpec` for `normalizeWaterBody` / `WaterSurfaceOverlay`. */
export function toWaterBodySpec(item: WaterBodyConfigItem): WaterBodySpec {
  return {
    id: item.id,
    name: item.name,
    liquidId: item.liquidId,
    placement: item.placement,
    lengthM: item.lengthM,
    widthM: item.widthM,
    surfaceElevationM: item.surfaceElevationM,
    depthM: item.depthM,
  };
}

/** Normalize all configured water bodies against `data/liquids/*.json` and `data/bodies/*.json`. */
export function normalizeWaterConfigBodies(
  state: Pick<WaterConfigState, "planetId" | "waterBodies">,
  liquids: Readonly<Record<string, Liquid>> = REFERENCE_LIQUIDS,
  bodies: Readonly<Record<PlanetId, Body>> = PLANET_BODIES,
): readonly NormalizedWaterBody[] {
  const planetBody = bodies[state.planetId];
  return state.waterBodies.map((item) => {
    const resolvedLiquid = resolveConfigLiquid(item, liquids, bodies, state.planetId);
    return normalizeWaterBody(toWaterBodySpec(item), resolvedLiquid, planetBody);
  });
}

/** Check axis-aligned/oriented 2D rectangle + Z-interval overlap between two water bodies (FL-02b). */
function waterItemsOverlap(a: WaterBodyConfigItem, b: WaterBodyConfigItem): boolean {
  const tol = 1e-6;
  const aTop = a.surfaceElevationM.value;
  const aBot = aTop - a.depthM.value;
  const bTop = b.surfaceElevationM.value;
  const bBot = bTop - b.depthM.value;
  if (aTop <= bBot + tol || bTop <= aBot + tol) {
    return false;
  }

  const cornersOf = (item: WaterBodyConfigItem): readonly { x: number; y: number }[] => {
    const c = Math.cos(item.placement.yaw);
    const s = Math.sin(item.placement.yaw);
    const hl = item.lengthM.value * 0.5;
    const hw = item.widthM.value * 0.5;
    const local = [
      [-hl, -hw],
      [hl, -hw],
      [hl, hw],
      [-hl, hw],
    ] as const;
    return local.map(([lx, ly]) => ({
      x: item.placement.x + c * lx - s * ly,
      y: item.placement.y + s * lx + c * ly,
    }));
  };

  const axesOf = (item: WaterBodyConfigItem): readonly { x: number; y: number }[] => {
    const c = Math.cos(item.placement.yaw);
    const s = Math.sin(item.placement.yaw);
    return [
      { x: c, y: s },
      { x: -s, y: c },
    ];
  };

  const cA = cornersOf(a);
  const cB = cornersOf(b);
  const axes = [...axesOf(a), ...axesOf(b)];

  for (const axis of axes) {
    let minA = Infinity;
    let maxA = -Infinity;
    for (const p of cA) {
      const proj = p.x * axis.x + p.y * axis.y;
      if (proj < minA) minA = proj;
      if (proj > maxA) maxA = proj;
    }
    let minB = Infinity;
    let maxB = -Infinity;
    for (const p of cB) {
      const proj = p.x * axis.x + p.y * axis.y;
      if (proj < minB) minB = proj;
      if (proj > maxB) maxB = proj;
    }
    if (maxA <= minB + tol || maxB <= minA + tol) {
      return false;
    }
  }
  return true;
}

function validateWaterItem(
  item: WaterBodyConfigItem,
  others: readonly WaterBodyConfigItem[],
  planetId: PlanetId,
  liquids: Readonly<Record<string, Liquid>>,
  bodies: Readonly<Record<PlanetId, Body>>,
): string | null {
  if (!ID_PATTERN.test(item.id)) {
    return `수역 ID("${item.id}")가 유효하지 않습니다.`;
  }
  if (!Number.isFinite(item.lengthM.value) || item.lengthM.value <= 0) {
    return "수역 길이(length)는 0보다 큰 유한한 값이어야 합니다.";
  }
  if (!Number.isFinite(item.widthM.value) || item.widthM.value <= 0) {
    return "수역 너비(width)는 0보다 큰 유한한 값이어야 합니다.";
  }
  if (!Number.isFinite(item.depthM.value) || item.depthM.value <= 0) {
    return "수심(depth)은 0보다 큰 유한한 값이어야 합니다.";
  }
  if (!Number.isFinite(item.surfaceElevationM.value)) {
    return "수면 높이(surfaceElevation)는 유한한 값이어야 합니다.";
  }
  if (
    !Number.isFinite(item.placement.x) ||
    !Number.isFinite(item.placement.y) ||
    !Number.isFinite(item.placement.yaw)
  ) {
    return "수역 위치(x, y, yaw)는 유한한 값이어야 합니다.";
  }
  if (!Number.isFinite(item.current.speedMps) || item.current.speedMps < 0) {
    return "조류 속력(speed)은 0 이상이어야 합니다.";
  }
  if (!Number.isFinite(item.current.headingDeg)) {
    return "조류 방향(heading)은 유한한 각도여야 합니다.";
  }

  const availability = assessPlanetaryLiquidAvailability(planetId, item.liquidId, bodies);
  if (item.declaredLiquid !== null) {
    if (availability.isNaturalOnPlanet) {
      return `자연 존재 액체("${item.liquidId}")에는 사용자 선언 덮어쓰기를 적용할 수 없습니다.`;
    }
    if (!item.allowOverride) {
      return "사용자 선언 액체는 명시적 허용(allowOverride)이 필요합니다.";
    }
    if (item.declaredLiquid.id !== item.liquidId) {
      return "사용자 선언 액체 ID가 수역의 liquidId와 일치해야 합니다.";
    }
    const declErr = validateDeclaredLiquidInput(item.declaredLiquid);
    if (declErr) return declErr;
  } else {
    if (!liquids[item.liquidId]) {
      return `알 수 없는 기준 액체 "${item.liquidId}"입니다. 사용자 선언 액체를 입력하세요.`;
    }
    if (!availability.isNaturalOnPlanet && !item.allowOverride) {
      return `${PLANET_DISPLAY_NAMES[planetId]} 표면에는 "${item.liquidId}"가 자연 존재하지 않습니다. 사용자 선언 확인을 거쳐야 추가·변경할 수 있습니다.`;
    }
  }

  for (const other of others) {
    if (other.id === item.id) {
      return `수역 ID "${item.id}"가 이미 존재합니다.`;
    }
    if (waterItemsOverlap(item, other)) {
      return `수역 "${item.name}"이(가) 기존 수역 "${other.name}"과 겹칩니다(FL-02b 비겹침 규칙).`;
    }
  }
  return null;
}

function validateVisualWaveConfig(config: WaterVisualWaveConfig): string | null {
  if (!Number.isFinite(config.amplitudeM) || config.amplitudeM < 0 || config.amplitudeM > 5) {
    return "시각 파도 진폭은 0~5 m 범위여야 합니다.";
  }
  if (!Number.isFinite(config.wavelengthM) || config.wavelengthM <= 0 || config.wavelengthM > 100) {
    return "시각 파도 파장은 0 초과 100 m 이하이어야 합니다.";
  }
  if (!Number.isFinite(config.steepness) || config.steepness < 0 || config.steepness > 1) {
    return "시각 파도 경사도(steepness)는 0~1 범위여야 합니다.";
  }
  if (!Number.isFinite(config.phaseSpeedRadPerSec) || config.phaseSpeedRadPerSec < 0) {
    return "시각 파도 위상 속도는 0 이상이어야 합니다.";
  }
  if (!Number.isFinite(config.rippleCount) || config.rippleCount < 2 || config.rippleCount > 12) {
    return "시각 파도 물결선 수는 2~12 범위여야 합니다.";
  }
  return null;
}

function cloneSnapshot(state: WaterConfigState): WaterHistorySnapshot {
  return {
    waterBodies: state.waterBodies.map((wb) => ({
      ...wb,
      placement: { ...wb.placement, source: { ...wb.placement.source } },
      lengthM: { ...wb.lengthM, source: { ...wb.lengthM.source } },
      widthM: { ...wb.widthM, source: { ...wb.widthM.source } },
      surfaceElevationM: { ...wb.surfaceElevationM, source: { ...wb.surfaceElevationM.source } },
      depthM: { ...wb.depthM, source: { ...wb.depthM.source } },
      current: { ...wb.current, source: { ...wb.current.source } },
      declaredLiquid: wb.declaredLiquid ? { ...wb.declaredLiquid } : null,
    })),
    selectedWaterBodyId: state.selectedWaterBodyId,
    addedMassEnabled: state.addedMassEnabled,
    visualWaves: { ...state.visualWaves, source: { ...state.visualWaves.source } },
  };
}

// ---------------------------------------------------------------------------
// WaterConfigController (undo/redo + V1 verdict invalidation + physics payload)
// ---------------------------------------------------------------------------

export interface WaterConfigControllerOptions {
  readonly planetId?: PlanetId;
  readonly initialWaterBodies?: readonly WaterBodyConfigItem[];
  readonly initialAddedMassEnabled?: boolean;
  readonly initialVisualWaves?: WaterVisualWaveConfig;
  readonly initialVerdictState?: VerdictState;
  readonly initialVerdictCode?: L2Verdict | null;
  readonly liquids?: Readonly<Record<string, Liquid>>;
  readonly bodies?: Readonly<Record<PlanetId, Body>>;
  readonly declaredBy?: string;
  readonly onVerdictInvalidated?: (reason: "water_config_changed") => void;
}

export interface WaterBodyPatch {
  readonly name?: string;
  readonly liquidId?: string;
  readonly allowOverride?: boolean;
  readonly declaredLiquid?: DeclaredLiquidInput | null;
  readonly x?: number;
  readonly y?: number;
  readonly yaw?: number;
  readonly lengthM?: number;
  readonly widthM?: number;
  readonly surfaceElevationM?: number;
  readonly depthM?: number;
  readonly currentSpeedMps?: number;
  readonly currentHeadingDeg?: number;
}

/**
 * Stateful controller backing `WaterConfigPanel`:
 * - Manages water bodies, selection, fluid model options, and visual-only wave settings.
 * - Maintains linear undo/redo stacks (every committed change is undoable/redoable).
 * - Invalidates an existing valid L2 verdict whenever physical water state changes
 *   (`waterBodies` or `addedMassEnabled`), while preserving verdict & physical payload hash
 *   when only visual-only wave display parameters change (FL-04a).
 */
export class WaterConfigController {
  private _state: WaterConfigState;
  private readonly _undoStack: { snapshot: WaterHistorySnapshot; affectsPhysics: boolean }[] = [];
  private readonly _redoStack: { snapshot: WaterHistorySnapshot; affectsPhysics: boolean }[] = [];
  private readonly _listeners = new Set<(state: WaterConfigState) => void>();
  readonly liquids: Readonly<Record<string, Liquid>>;
  readonly bodies: Readonly<Record<PlanetId, Body>>;
  readonly declaredBy: string;
  private readonly _onVerdictInvalidated?: (reason: "water_config_changed") => void;

  constructor(options: WaterConfigControllerOptions = {}) {
    this.liquids = options.liquids ?? REFERENCE_LIQUIDS;
    this.bodies = options.bodies ?? PLANET_BODIES;
    this.declaredBy = options.declaredBy ?? "user";
    this._onVerdictInvalidated = options.onVerdictInvalidated;

    const initialBodies = options.initialWaterBodies ? [...options.initialWaterBodies] : [];
    const initialVerdictState: VerdictState =
      options.initialVerdictState ?? (options.initialVerdictCode ? "valid" : "none");

    this._state = {
      planetId: options.planetId ?? "earth",
      waterBodies: initialBodies,
      selectedWaterBodyId: initialBodies[0]?.id ?? null,
      addedMassEnabled: options.initialAddedMassEnabled ?? true,
      visualWaves: options.initialVisualWaves ?? createDefaultVisualWaveConfig(),
      verdict: {
        state: initialVerdictState,
        previousCode: options.initialVerdictCode ?? null,
        invalidatedReason: initialVerdictState === "invalid" ? "water_config_changed" : null,
      },
      revision: 0,
    };
  }

  get state(): WaterConfigState {
    return this._state;
  }

  get canUndo(): boolean {
    return this._undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this._redoStack.length > 0;
  }

  get undoDepth(): number {
    return this._undoStack.length;
  }

  get redoDepth(): number {
    return this._redoStack.length;
  }

  subscribe(listener: (state: WaterConfigState) => void): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this._listeners) {
      listener(this._state);
    }
  }

  private commit(
    next: Omit<WaterConfigState, "verdict" | "revision">,
    affectsPhysics: boolean,
  ): WaterEditActionResult {
    const prevSnapshot = cloneSnapshot(this._state);
    this._undoStack.push({ snapshot: prevSnapshot, affectsPhysics });
    this._redoStack.length = 0;

    let nextVerdict = this._state.verdict;
    let verdictInvalidated = false;
    if (affectsPhysics && this._state.verdict.state === "valid") {
      nextVerdict = {
        state: "invalid",
        previousCode: this._state.verdict.previousCode,
        invalidatedReason: "water_config_changed",
      };
      verdictInvalidated = true;
    }

    this._state = {
      ...next,
      verdict: nextVerdict,
      revision: this._state.revision + 1,
    };

    if (verdictInvalidated) {
      this._onVerdictInvalidated?.("water_config_changed");
    }
    this.emit();
    return {
      ok: true,
      changed: true,
      error: null,
      verdictInvalidated,
      state: this._state,
    };
  }

  private reject(error: string): WaterEditActionResult {
    return {
      ok: false,
      changed: false,
      error,
      verdictInvalidated: false,
      state: this._state,
    };
  }

  /** Return normalized water bodies resolved against `data/liquids/*.json` and `data/bodies/*.json`. */
  getNormalizedWaterBodies(): readonly NormalizedWaterBody[] {
    return normalizeWaterConfigBodies(this._state, this.liquids, this.bodies);
  }

  /**
   * Return the canonical physical water payload (strips visual wave settings and model-excluded
   * current metadata) so toggling visual waves produces an identical payload fingerprint (FL-04a).
   */
  getPhysicalWaterPayload(): readonly PhysicalWaterBodyPayload[] {
    return buildPhysicalWaterPayload(this.getNormalizedWaterBodies(), {
      enabled: this._state.visualWaves.enabled,
      rippleCount: this._state.visualWaves.rippleCount,
    });
  }

  /** Switch active planet (does not push onto undo stack; mirrors shell planet switch). */
  setPlanet(planetId: PlanetId): WaterConfigState {
    if (planetId === this._state.planetId) return this._state;
    const nextVerdict: WaterVerdictContext =
      this._state.verdict.state === "valid"
        ? {
            state: "invalid",
            previousCode: this._state.verdict.previousCode,
            invalidatedReason: "water_config_changed",
          }
        : this._state.verdict;
    this._state = {
      ...this._state,
      planetId,
      verdict: nextVerdict,
      revision: this._state.revision + 1,
    };
    this.emit();
    return this._state;
  }

  /** Select a water body for editing (UI selection only; does not invalidate verdicts). */
  selectWaterBody(waterBodyId: string | null): WaterConfigState {
    if (waterBodyId === this._state.selectedWaterBodyId) return this._state;
    if (waterBodyId !== null && !this._state.waterBodies.some((wb) => wb.id === waterBodyId)) {
      return this._state;
    }
    this._state = {
      ...this._state,
      selectedWaterBodyId: waterBodyId,
    };
    this.emit();
    return this._state;
  }

  /** Generate a unique deterministic water-body ID (`water_1`, `water_2`, ...). */
  nextWaterBodyId(): string {
    const existing = new Set(this._state.waterBodies.map((wb) => wb.id));
    let n = this._state.waterBodies.length + 1;
    while (existing.has(`water_${n}`)) {
      n += 1;
    }
    return `water_${n}`;
  }

  /** Add a new water body with planetary guard & non-overlap validation. */
  addWaterBody(item?: WaterBodyConfigItem): WaterEditActionResult {
    const candidate =
      item ??
      createStarterWaterBodyConfig({
        id: this.nextWaterBodyId(),
        planetId: this._state.planetId,
        existingCount: this._state.waterBodies.length,
        liquids: this.liquids,
        bodies: this.bodies,
        declaredBy: this.declaredBy,
      });

    const err = validateWaterItem(
      candidate,
      this._state.waterBodies,
      this._state.planetId,
      this.liquids,
      this.bodies,
    );
    if (err) {
      return this.reject(err);
    }

    return this.commit(
      {
        ...this._state,
        waterBodies: [...this._state.waterBodies, candidate],
        selectedWaterBodyId: candidate.id,
      },
      true,
    );
  }

  /** Update an existing water body by ID. Marks edited numeric fields with V5 `declared` badge. */
  updateWaterBody(id: string, patch: WaterBodyPatch): WaterEditActionResult {
    const index = this._state.waterBodies.findIndex((wb) => wb.id === id);
    if (index < 0) {
      return this.reject(`수역 "${id}"을(를) 찾을 수 없습니다.`);
    }

    const current = this._state.waterBodies[index]!;
    const others = this._state.waterBodies.filter((wb) => wb.id !== id);

    const nextLiquidId = patch.liquidId ?? current.liquidId;
    const nextAllowOverride = patch.allowOverride ?? current.allowOverride;
    const nextDeclaredLiquid =
      patch.declaredLiquid !== undefined ? patch.declaredLiquid : current.declaredLiquid;

    const placementChanged =
      (patch.x !== undefined && patch.x !== current.placement.x) ||
      (patch.y !== undefined && patch.y !== current.placement.y) ||
      (patch.yaw !== undefined && patch.yaw !== current.placement.yaw);

    const nextPlacement = placementChanged
      ? {
          x: patch.x ?? current.placement.x,
          y: patch.y ?? current.placement.y,
          yaw: patch.yaw ?? current.placement.yaw,
          badge: "declared" as const,
          source: { ref: "SC-12 사용자가 수역 위치를 편집함", declared_by: this.declaredBy },
        }
      : current.placement;

    const nextLengthM =
      patch.lengthM !== undefined && patch.lengthM !== current.lengthM.value
        ? makeQuantity(patch.lengthM, "m", "declared", "SC-12 사용자가 수역 길이를 편집함", this.declaredBy)
        : current.lengthM;

    const nextWidthM =
      patch.widthM !== undefined && patch.widthM !== current.widthM.value
        ? makeQuantity(patch.widthM, "m", "declared", "SC-12 사용자가 수역 너비를 편집함", this.declaredBy)
        : current.widthM;

    const nextElevationM =
      patch.surfaceElevationM !== undefined &&
      patch.surfaceElevationM !== current.surfaceElevationM.value
        ? makeQuantity(
            patch.surfaceElevationM,
            "m",
            "declared",
            "SC-12 사용자가 수면 높이를 편집함",
            this.declaredBy,
          )
        : current.surfaceElevationM;

    const nextDepthM =
      patch.depthM !== undefined && patch.depthM !== current.depthM.value
        ? makeQuantity(patch.depthM, "m", "declared", "SC-12 사용자가 수심을 편집함", this.declaredBy)
        : current.depthM;

    const currentChanged =
      (patch.currentSpeedMps !== undefined && patch.currentSpeedMps !== current.current.speedMps) ||
      (patch.currentHeadingDeg !== undefined &&
        patch.currentHeadingDeg !== current.current.headingDeg);

    const nextCurrent: WaterCurrentConfig = currentChanged
      ? {
          speedMps: patch.currentSpeedMps ?? current.current.speedMps,
          headingDeg: patch.currentHeadingDeg ?? current.current.headingDeg,
          badge: "declared",
          source: {
            ref: "SC-12 사용자가 조류 설정을 선언함(S2 정지 수역 모델 밖)",
            declared_by: this.declaredBy,
          },
        }
      : current.current;

    const updated: WaterBodyConfigItem = {
      ...current,
      name: patch.name !== undefined ? patch.name : current.name,
      liquidId: nextLiquidId,
      allowOverride: nextAllowOverride,
      declaredLiquid: nextDeclaredLiquid,
      placement: nextPlacement,
      lengthM: nextLengthM,
      widthM: nextWidthM,
      surfaceElevationM: nextElevationM,
      depthM: nextDepthM,
      current: nextCurrent,
    };

    const err = validateWaterItem(updated, others, this._state.planetId, this.liquids, this.bodies);
    if (err) {
      return this.reject(err);
    }

    const physicalChanged =
      updated.liquidId !== current.liquidId ||
      updated.allowOverride !== current.allowOverride ||
      JSON.stringify(updated.declaredLiquid) !== JSON.stringify(current.declaredLiquid) ||
      placementChanged ||
      updated.lengthM.value !== current.lengthM.value ||
      updated.widthM.value !== current.widthM.value ||
      updated.surfaceElevationM.value !== current.surfaceElevationM.value ||
      updated.depthM.value !== current.depthM.value;

    const anyChanged = physicalChanged || currentChanged || updated.name !== current.name;
    if (!anyChanged) {
      return {
        ok: true,
        changed: false,
        error: null,
        verdictInvalidated: false,
        state: this._state,
      };
    }

    const nextBodies = [...this._state.waterBodies];
    nextBodies[index] = updated;

    return this.commit(
      {
        ...this._state,
        waterBodies: nextBodies,
      },
      physicalChanged,
    );
  }

  /** Remove an existing water body by ID. */
  removeWaterBody(id: string): WaterEditActionResult {
    const index = this._state.waterBodies.findIndex((wb) => wb.id === id);
    if (index < 0) {
      return this.reject(`수역 "${id}"을(를) 찾을 수 없습니다.`);
    }
    const nextBodies = this._state.waterBodies.filter((wb) => wb.id !== id);
    const nextSelected =
      this._state.selectedWaterBodyId === id
        ? (nextBodies[Math.max(0, index - 1)]?.id ?? null)
        : this._state.selectedWaterBodyId;

    return this.commit(
      {
        ...this._state,
        waterBodies: nextBodies,
        selectedWaterBodyId: nextSelected,
      },
      true,
    );
  }

  /** Toggle FL-03c added-mass approximation (affects physics -> invalidates prior verdict). */
  setAddedMassEnabled(enabled: boolean): WaterEditActionResult {
    if (enabled === this._state.addedMassEnabled) {
      return {
        ok: true,
        changed: false,
        error: null,
        verdictInvalidated: false,
        state: this._state,
      };
    }
    return this.commit(
      {
        ...this._state,
        addedMassEnabled: enabled,
      },
      true,
    );
  }

  /**
   * Update visual-only wave parameters (FL-04a).
   * Strictly display-only (`affectsPhysics: false`): never invalidates L2 verdicts or physical payloads.
   */
  updateVisualWaves(
    patch: Partial<
      Pick<
        WaterVisualWaveConfig,
        "enabled" | "mode" | "amplitudeM" | "wavelengthM" | "steepness" | "phaseSpeedRadPerSec" | "rippleCount"
      >
    >,
  ): WaterEditActionResult {
    const cur = this._state.visualWaves;
    const next: WaterVisualWaveConfig = {
      ...cur,
      ...patch,
      badge: "declared",
      source: {
        ref: "SC-12 사용자가 시각 전용 파도 표시 파라미터를 편집함(물리 수면은 평면)",
        declared_by: this.declaredBy,
      },
    };
    const err = validateVisualWaveConfig(next);
    if (err) {
      return this.reject(err);
    }

    const changed =
      next.enabled !== cur.enabled ||
      next.mode !== cur.mode ||
      next.amplitudeM !== cur.amplitudeM ||
      next.wavelengthM !== cur.wavelengthM ||
      next.steepness !== cur.steepness ||
      next.phaseSpeedRadPerSec !== cur.phaseSpeedRadPerSec ||
      next.rippleCount !== cur.rippleCount;

    if (!changed) {
      return {
        ok: true,
        changed: false,
        error: null,
        verdictInvalidated: false,
        state: this._state,
      };
    }

    return this.commit(
      {
        ...this._state,
        visualWaves: next,
      },
      false,
    );
  }

  /** Undo the most recent committed water configuration change. */
  undo(): WaterEditActionResult {
    const entry = this._undoStack.pop();
    if (!entry) {
      return {
        ok: true,
        changed: false,
        error: null,
        verdictInvalidated: false,
        state: this._state,
      };
    }

    this._redoStack.push({
      snapshot: cloneSnapshot(this._state),
      affectsPhysics: entry.affectsPhysics,
    });

    let nextVerdict = this._state.verdict;
    let verdictInvalidated = false;
    if (entry.affectsPhysics && this._state.verdict.state === "valid") {
      nextVerdict = {
        state: "invalid",
        previousCode: this._state.verdict.previousCode,
        invalidatedReason: "water_config_changed",
      };
      verdictInvalidated = true;
    }

    this._state = {
      ...this._state,
      waterBodies: entry.snapshot.waterBodies,
      selectedWaterBodyId: entry.snapshot.selectedWaterBodyId,
      addedMassEnabled: entry.snapshot.addedMassEnabled,
      visualWaves: entry.snapshot.visualWaves,
      verdict: nextVerdict,
      revision: this._state.revision + 1,
    };

    if (verdictInvalidated) {
      this._onVerdictInvalidated?.("water_config_changed");
    }
    this.emit();
    return {
      ok: true,
      changed: true,
      error: null,
      verdictInvalidated,
      state: this._state,
    };
  }

  /** Redo the most recently undone water configuration change. */
  redo(): WaterEditActionResult {
    const entry = this._redoStack.pop();
    if (!entry) {
      return {
        ok: true,
        changed: false,
        error: null,
        verdictInvalidated: false,
        state: this._state,
      };
    }

    this._undoStack.push({
      snapshot: cloneSnapshot(this._state),
      affectsPhysics: entry.affectsPhysics,
    });

    let nextVerdict = this._state.verdict;
    let verdictInvalidated = false;
    if (entry.affectsPhysics && this._state.verdict.state === "valid") {
      nextVerdict = {
        state: "invalid",
        previousCode: this._state.verdict.previousCode,
        invalidatedReason: "water_config_changed",
      };
      verdictInvalidated = true;
    }

    this._state = {
      ...this._state,
      waterBodies: entry.snapshot.waterBodies,
      selectedWaterBodyId: entry.snapshot.selectedWaterBodyId,
      addedMassEnabled: entry.snapshot.addedMassEnabled,
      visualWaves: entry.snapshot.visualWaves,
      verdict: nextVerdict,
      revision: this._state.revision + 1,
    };

    if (verdictInvalidated) {
      this._onVerdictInvalidated?.("water_config_changed");
    }
    this.emit();
    return {
      ok: true,
      changed: true,
      error: null,
      verdictInvalidated,
      state: this._state,
    };
  }
}

// ---------------------------------------------------------------------------
// React Component: WaterConfigPanel (SC-12)
// ---------------------------------------------------------------------------

export interface WaterConfigPanelProps {
  /** Controller instance managing water state, undo/redo, and verdict invalidation. */
  readonly controller: WaterConfigController;
  /** Disables mutation controls (e.g. during run/replay mode) while keeping V5 ValueBadges clickable. */
  readonly readOnly?: boolean;
  /** Optional callback fired whenever any V5 ValueBadge is clicked. */
  readonly onInspectBadge?: (evidence: WaterEvidencePopoverPayload) => void;
  /** Optional surface context tag for styling & telemetry. */
  readonly surface?: "inspector" | "assumptions" | "verdict";
}

function parseFiniteNumber(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === "") return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function formatLiquidOptionLabel(liquid: Liquid, naturalOnPlanet: boolean): string {
  const ko = LIQUID_DISPLAY_NAMES_KO[liquid.id];
  const baseName = ko ? `${ko} (${liquid.name})` : liquid.name;
  const densityText = `${formatWaterDensity(liquid.density.value)} ${liquid.density.unit}`;
  return naturalOnPlanet
    ? `${baseName} · ${densityText}`
    : `${baseName} · ${densityText} [사용자 선언 필요]`;
}

function ApproxLabelItem({ entry }: { readonly entry: FluidModelLabelEntry }): ReactElement {
  return (
    <li
      className={`kin-fluid-label-row kin-fluid-label-row--${entry.category}${entry.enabled ? "" : " kin-fluid-label-row--off"}`}
      data-water-config-label={entry.kind}
      data-fluid-label-kind={entry.kind}
      data-fluid-label-enabled={entry.enabled ? "true" : "false"}
    >
      <div className="kin-fluid-label-row__top">
        <span className="kin-fluid-label-row__text">{entry.text}</span>
        <span className="kin-fluid-label-row__state">
          {entry.category === "visual_only"
            ? entry.enabled
              ? "켜짐 · 시각 전용"
              : "꺼짐"
            : entry.enabled
              ? "적용 중"
              : "꺼짐"}
        </span>
      </div>
      <p className="kin-fluid-label-row__detail">{entry.detail}</p>
    </li>
  );
}

/**
 * SC-12 Water Body Configuration & Fluid Approximation Label Panel (`FL-04c`, issue #300).
 */
export function WaterConfigPanel({
  controller,
  readOnly = false,
  onInspectBadge,
  surface = "inspector",
}: WaterConfigPanelProps): ReactElement {
  const uid = useId();
  const [state, setState] = useState<WaterConfigState>(() => controller.state);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [evidencePopover, setEvidencePopover] = useState<WaterEvidencePopoverPayload | null>(null);
  const [pendingOverride, setPendingOverride] = useState<{
    readonly mode: "add" | "switch";
    readonly targetWaterBodyId: string | null;
    readonly liquidId: string;
    readonly customMode: boolean;
    readonly customId: string;
    readonly customName: string;
    readonly densityText: string;
    readonly viscosityText: string;
    readonly sourceRef: string;
  } | null>(null);

  useEffect(() => {
    setState(controller.state);
    return controller.subscribe((next) => {
      setState(next);
    });
  }, [controller]);

  const planetBody = controller.bodies[state.planetId];
  const naturalLiquidIds = planetBody.surface_liquids.liquids ?? [];
  const referenceLiquidList = useMemo(
    () => Object.values(controller.liquids),
    [controller.liquids],
  );

  const normalizedBodies = useMemo(
    () => normalizeWaterConfigBodies(state, controller.liquids, controller.bodies),
    [state, controller.liquids, controller.bodies],
  );

  const selectedItem = useMemo(
    () =>
      state.waterBodies.find((wb) => wb.id === state.selectedWaterBodyId) ??
      state.waterBodies[0] ??
      null,
    [state.waterBodies, state.selectedWaterBodyId],
  );

  const selectedNormalized = useMemo(
    () =>
      selectedItem
        ? normalizedBodies.find((wb) => wb.id === selectedItem.id) ?? null
        : null,
    [normalizedBodies, selectedItem],
  );

  const labelsSummary = useMemo(
    () =>
      buildFluidLabelsSummary(normalizedBodies, {
        addedMassEnabled: state.addedMassEnabled,
        visualWavesEnabled: state.visualWaves.enabled,
      }),
    [normalizedBodies, state.addedMassEnabled, state.visualWaves.enabled],
  );

  const openEvidence = (payload: WaterEvidencePopoverPayload): void => {
    setEvidencePopover(payload);
    onInspectBadge?.(payload);
  };

  const applyResult = (result: WaterEditActionResult): void => {
    if (!result.ok) {
      setErrorMessage(result.error);
    } else {
      setErrorMessage(null);
    }
  };

  const handleAddWaterBody = (): void => {
    if (readOnly) return;
    const starter = createStarterWaterBodyConfig({
      id: controller.nextWaterBodyId(),
      planetId: state.planetId,
      existingCount: state.waterBodies.length,
      liquids: controller.liquids,
      bodies: controller.bodies,
      declaredBy: controller.declaredBy,
    });
    const availability = assessPlanetaryLiquidAvailability(
      state.planetId,
      starter.liquidId,
      controller.bodies,
    );

    if (!availability.isNaturalOnPlanet) {
      const refLiquid = controller.liquids[starter.liquidId] ?? referenceLiquidList[0];
      setPendingOverride({
        mode: "add",
        targetWaterBodyId: starter.id,
        liquidId: starter.liquidId,
        customMode: false,
        customId: starter.liquidId,
        customName: refLiquid ? `${LIQUID_DISPLAY_NAMES_KO[refLiquid.id] ?? refLiquid.name} (사용자 선언)` : "사용자 선언 액체",
        densityText: refLiquid ? String(refLiquid.density.value) : "",
        viscosityText: refLiquid ? String(refLiquid.dynamic_viscosity.value) : "",
        sourceRef: `${PLANET_DISPLAY_NAMES[state.planetId]} 가상 수조 실험을 위해 사용자가 선언한 액체 물성`,
      });
      setErrorMessage(null);
      return;
    }

    applyResult(controller.addWaterBody(starter));
  };

  const handleLiquidSelect = (nextValue: string): void => {
    if (readOnly || !selectedItem) return;

    if (nextValue === "__custom__") {
      const refFallback = referenceLiquidList[0];
      setPendingOverride({
        mode: "switch",
        targetWaterBodyId: selectedItem.id,
        liquidId: "custom_liquid",
        customMode: true,
        customId: selectedItem.declaredLiquid?.id ?? "custom_liquid",
        customName: selectedItem.declaredLiquid?.name ?? "사용자 선언 액체",
        densityText:
          selectedItem.declaredLiquid !== null
            ? String(selectedItem.declaredLiquid.densityKgPerM3)
            : refFallback
              ? String(refFallback.density.value)
              : "",
        viscosityText:
          selectedItem.declaredLiquid !== null
            ? String(selectedItem.declaredLiquid.dynamicViscosityPaS)
            : refFallback
              ? String(refFallback.dynamic_viscosity.value)
              : "",
        sourceRef:
          selectedItem.declaredLiquid?.sourceRef ??
          "사용자가 직접 선언한 액체 밀도와 점성",
      });
      setErrorMessage(null);
      return;
    }

    const availability = assessPlanetaryLiquidAvailability(
      state.planetId,
      nextValue,
      controller.bodies,
    );
    if (!availability.isNaturalOnPlanet) {
      const refLiquid = controller.liquids[nextValue];
      setPendingOverride({
        mode: "switch",
        targetWaterBodyId: selectedItem.id,
        liquidId: nextValue,
        customMode: false,
        customId: nextValue,
        customName: refLiquid
          ? `${LIQUID_DISPLAY_NAMES_KO[refLiquid.id] ?? refLiquid.name} (사용자 선언)`
          : nextValue,
        densityText: refLiquid ? String(refLiquid.density.value) : "",
        viscosityText: refLiquid ? String(refLiquid.dynamic_viscosity.value) : "",
        sourceRef: `${PLANET_DISPLAY_NAMES[state.planetId]} 가상 수역 실험을 위해 사용자가 선언한 액체`,
      });
      setErrorMessage(null);
      return;
    }

    setPendingOverride(null);
    applyResult(
      controller.updateWaterBody(selectedItem.id, {
        liquidId: nextValue,
        allowOverride: false,
        declaredLiquid: null,
      }),
    );
  };

  const handleConfirmOverride = (): void => {
    if (readOnly || !pendingOverride) return;
    const densityKgPerM3 = parseFiniteNumber(pendingOverride.densityText);
    const dynamicViscosityPaS = parseFiniteNumber(pendingOverride.viscosityText);
    const liquidId = pendingOverride.customMode
      ? pendingOverride.customId.trim()
      : pendingOverride.liquidId;

    const declaredLiquid: DeclaredLiquidInput = {
      id: liquidId,
      name: pendingOverride.customName.trim(),
      densityKgPerM3,
      dynamicViscosityPaS,
      sourceRef: pendingOverride.sourceRef.trim(),
      declaredBy: controller.declaredBy,
    };

    const validationError = validateDeclaredLiquidInput(declaredLiquid);
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    if (pendingOverride.mode === "add") {
      const starter = createStarterWaterBodyConfig({
        id: pendingOverride.targetWaterBodyId ?? controller.nextWaterBodyId(),
        planetId: state.planetId,
        existingCount: state.waterBodies.length,
        liquidId,
        liquids: controller.liquids,
        bodies: controller.bodies,
        declaredBy: controller.declaredBy,
        allowOverride: true,
        declaredLiquid,
      });
      const result = controller.addWaterBody(starter);
      applyResult(result);
      if (result.ok) {
        setPendingOverride(null);
      }
      return;
    }

    if (pendingOverride.targetWaterBodyId) {
      const result = controller.updateWaterBody(pendingOverride.targetWaterBodyId, {
        liquidId,
        allowOverride: true,
        declaredLiquid,
      });
      applyResult(result);
      if (result.ok) {
        setPendingOverride(null);
      }
    }
  };

  const hasNonNaturalLiquid = normalizedBodies.some((wb) => wb.liquid.declaredOnPlanet);

  return (
    <section
      className="kin-fluid-panel kin-water-config"
      data-water-config-panel="1"
      data-fluid-panel="1"
      data-fluid-surface={surface}
      data-planet-id={state.planetId}
      data-has-water={state.waterBodies.length > 0 ? "true" : "false"}
      aria-label="SC-12 수역 설정과 유체 라벨"
    >
      {/* Header + Undo/Redo toolbar */}
      <header className="kin-fluid-panel__header">
        <div className="kin-water-config__title-group">
          <h3 className="kin-fluid-panel__title">수역 설정과 유체 라벨</h3>
          <span className="kin-fluid-panel__count" data-water-config-count={state.waterBodies.length}>
            {PLANET_DISPLAY_NAMES[state.planetId]} ·{" "}
            {state.waterBodies.length > 0 ? `수역 ${state.waterBodies.length}개` : "수역 없음"}
          </span>
        </div>
        <div className="kin-water-config__toolbar">
          <button
            type="button"
            className="kin-fluid-wave-toggle"
            data-water-ctl="undo"
            aria-label="수역 편집 되돌리기"
            disabled={readOnly || !controller.canUndo}
            onClick={() => applyResult(controller.undo())}
          >
            되돌리기
          </button>
          <button
            type="button"
            className="kin-fluid-wave-toggle"
            data-water-ctl="redo"
            aria-label="수역 편집 다시 실행"
            disabled={readOnly || !controller.canRedo}
            onClick={() => applyResult(controller.redo())}
          >
            다시 실행
          </button>
          <button
            type="button"
            className="kin-fluid-wave-toggle"
            data-water-ctl="add-water"
            disabled={readOnly}
            onClick={handleAddWaterBody}
          >
            + 수역 추가
          </button>
        </div>
      </header>

      {/* V1 Verdict Invalidation Notice */}
      {state.verdict.state === "invalid" && (
        <div
          className="kin-water-config__verdict-invalid"
          role="status"
          data-water-verdict-invalidated="1"
        >
          <EvidenceLevel level="none" reason="invalid" />
          <p className="kin-water-config__verdict-invalid-text">
            <strong>{WATER_VERDICT_INVALIDATION_LABEL}</strong> — 수역 설정이 바뀌어 이전 판정
            {state.verdict.previousCode ? `(${state.verdict.previousCode})` : ""}이 무효가 되었습니다.
            다시 판정해야 합니다.
          </p>
        </div>
      )}

      {/* Validation / Rejection Feedback */}
      {errorMessage && (
        <div
          className="kin-water-config__error"
          role="alert"
          data-water-config-error="1"
        >
          {errorMessage}
        </div>
      )}

      {/* SC-12 State 3: User-declared liquid confirmation dialog (FL-02c) */}
      {pendingOverride && (
        <div
          className="kin-water-config__override-box"
          role="region"
          aria-label="사용자 선언 액체 확인"
          data-water-override-confirm="1"
        >
          <div className="kin-fluid-section__head">
            <span className="kin-water-config__override-title">
              {WATER_UNVERIFIED_TAG} 사용자 선언 액체 확인
            </span>
            <ValueBadge
              kind="declared"
              modifier="행성 자연 액체 아님"
              aria-label="사용자 선언 액체 배지 근거"
              onClick={() =>
                openEvidence({
                  title: "행성 표면 액체 존재 여부",
                  valueText: `${PLANET_DISPLAY_NAMES[state.planetId]} 자연 액체: ${
                    naturalLiquidIds.length > 0 ? naturalLiquidIds.join(", ") : "없음"
                  }`,
                  badge: planetBody.surface_liquids.badge,
                  source: planetBody.surface_liquids.source,
                  note: planetBody.surface_liquids.note,
                })
              }
            />
          </div>
          <p className="kin-water-config__override-notice" data-water-non-natural-notice="1">
            {NO_SURFACE_LIQUID_EVIDENCE_NOTICE}
          </p>
          <p className="kin-fluid-label-row__detail">{planetBody.surface_liquids.note}</p>

          <div className="kin-water-config__grid">
            {pendingOverride.customMode && (
              <label className="kin-water-config__field">
                <span className="kin-water-config__label">액체 ID</span>
                <input
                  type="text"
                  className="kin-water-config__input kin-fluid__mono"
                  data-water-override-field="id"
                  value={pendingOverride.customId}
                  onChange={(e) =>
                    setPendingOverride({ ...pendingOverride, customId: e.target.value })
                  }
                />
              </label>
            )}
            <label className="kin-water-config__field">
              <span className="kin-water-config__label">액체 이름</span>
              <input
                type="text"
                className="kin-water-config__input"
                data-water-override-field="name"
                value={pendingOverride.customName}
                onChange={(e) =>
                  setPendingOverride({ ...pendingOverride, customName: e.target.value })
                }
              />
            </label>
            <label className="kin-water-config__field">
              <span className="kin-water-config__label">밀도 (kg/m^3)</span>
              <input
                type="number"
                step="any"
                className="kin-water-config__input kin-fluid__mono"
                data-water-override-field="density"
                value={pendingOverride.densityText}
                onChange={(e) =>
                  setPendingOverride({ ...pendingOverride, densityText: e.target.value })
                }
              />
            </label>
            <label className="kin-water-config__field">
              <span className="kin-water-config__label">동점성/점성 (Pa*s)</span>
              <input
                type="number"
                step="any"
                className="kin-water-config__input kin-fluid__mono"
                data-water-override-field="viscosity"
                value={pendingOverride.viscosityText}
                onChange={(e) =>
                  setPendingOverride({ ...pendingOverride, viscosityText: e.target.value })
                }
              />
            </label>
          </div>
          <label className="kin-water-config__field">
            <span className="kin-water-config__label">사용자 선언 근거 (인용 사칭 불가)</span>
            <input
              type="text"
              className="kin-water-config__input"
              data-water-override-field="sourceRef"
              value={pendingOverride.sourceRef}
              onChange={(e) =>
                setPendingOverride({ ...pendingOverride, sourceRef: e.target.value })
              }
            />
          </label>
          <div className="kin-water-config__actions">
            <button
              type="button"
              className="kin-fluid-wave-toggle"
              data-water-ctl="confirm-override"
              onClick={handleConfirmOverride}
            >
              사용자 선언으로 적용
            </button>
            <button
              type="button"
              className="kin-fluid-wave-toggle"
              data-water-ctl="cancel-override"
              onClick={() => {
                setPendingOverride(null);
                setErrorMessage(null);
              }}
            >
              취소
            </button>
          </div>
        </div>
      )}

      {/* SC-12 State 1: Empty state (수역 없음) */}
      {state.waterBodies.length === 0 ? (
        <div className="kin-fluid-panel__empty-text" data-water-empty-state="1">
          <p className="kin-water-config__empty-copy">
            이 장면에 수역이 없습니다. 수역을 추가하면 수면 표시와 유체 근사 라벨이 활성화됩니다.
          </p>
          <p className="kin-fluid-label-row__detail" data-water-planet-surface-note="1">
            {PLANET_DISPLAY_NAMES[state.planetId]} 표면 액체 정보: {planetBody.surface_liquids.note}
          </p>
        </div>
      ) : (
        <>
          {/* Water Body List Selector */}
          <div className="kin-fluid-section" data-water-section="body-list">
            <div className="kin-fluid-section__head">
              <span className="kin-fluid-section__title">수역 목록</span>
              <span className="kin-fluid-section__meta">클릭하여 편집</span>
            </div>
            <ul className="kin-fluid-body-list" data-water-body-list="1">
              {state.waterBodies.map((wb) => {
                const norm = normalizedBodies.find((item) => item.id === wb.id);
                const selected = selectedItem?.id === wb.id;
                return (
                  <li
                    key={wb.id}
                    className={`kin-fluid-body-card${selected ? " kin-fluid-body-card--selected" : ""}`}
                    data-water-body-item={wb.id}
                    data-liquid-id={wb.liquidId}
                    data-declared-on-planet={norm?.liquid.declaredOnPlanet ? "true" : "false"}
                  >
                    <div className="kin-fluid-body-card__head">
                      <button
                        type="button"
                        className="kin-fluid-body-card__name-btn"
                        data-water-select={wb.id}
                        aria-pressed={selected}
                        onClick={() => controller.selectWaterBody(wb.id)}
                      >
                        {wb.name}
                      </button>
                      <div className="kin-water-config__item-right">
                        <span className="kin-fluid-body-card__liquid">
                          {LIQUID_DISPLAY_NAMES_KO[wb.liquidId] ?? norm?.liquid.name ?? wb.liquidId}
                        </span>
                        <button
                          type="button"
                          className="kin-fluid-wave-toggle"
                          data-water-remove={wb.id}
                          aria-label={`${wb.name} 삭제`}
                          disabled={readOnly}
                          onClick={() => applyResult(controller.removeWaterBody(wb.id))}
                        >
                          삭제
                        </button>
                      </div>
                    </div>
                    {norm && (
                      <div className="kin-fluid-metric-row">
                        <span className="kin-fluid-metric-row__key kin-fluid__mono">
                          {formatWaterMeters(norm.lengthM)} × {formatWaterMeters(norm.widthM)} m · z ={" "}
                          {formatWaterMeters(norm.surfaceElevationM)} m · 수심{" "}
                          {formatWaterMeters(norm.depthM)} m
                        </span>
                        <ValueBadge
                          kind={norm.liquid.densityBadge}
                          modifier={norm.liquid.declaredOnPlanet ? "행성 자연 액체 아님" : undefined}
                          aria-label={`${wb.name} 액체 밀도 배지`}
                          onClick={() =>
                            openEvidence({
                              title: `${wb.name} · 액체 밀도 (${norm.liquid.name})`,
                              valueText: `${formatWaterDensity(norm.liquid.densityKgPerM3)} ${norm.liquid.densityUnit}`,
                              badge: norm.liquid.densityBadge,
                              modifier: norm.liquid.declaredOnPlanet
                                ? "행성 자연 액체 아님"
                                : undefined,
                              source: norm.liquid.densitySource,
                              note: norm.liquid.declaredOnPlanet
                                ? NO_SURFACE_LIQUID_EVIDENCE_NOTICE
                                : norm.liquid.planetAvailabilityNote,
                            })
                          }
                        />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>

          {/* SC-12 State 2: Selected Water Body Editor */}
          {selectedItem && selectedNormalized && (
            <div className="kin-fluid-section" data-water-section="editor">
              <div className="kin-fluid-section__head">
                <span className="kin-fluid-section__title">
                  수역 편집 · {selectedItem.name}
                </span>
                <span className="kin-fluid-section__meta kin-fluid__mono">
                  {selectedItem.id}
                </span>
              </div>

              {/* Liquid Selector + V5 Provenance Density Row */}
              <div className="kin-water-config__field-row">
                <label className="kin-water-config__field" htmlFor={`${uid}-liquid`}>
                  <span className="kin-water-config__label">액체 선택 (data/liquids)</span>
                  <select
                    id={`${uid}-liquid`}
                    className="kin-water-config__select"
                    data-water-field="liquid"
                    value={
                      selectedItem.declaredLiquid && !controller.liquids[selectedItem.liquidId]
                        ? "__custom__"
                        : selectedItem.liquidId
                    }
                    disabled={readOnly}
                    onChange={(e) => handleLiquidSelect(e.target.value)}
                  >
                    {referenceLiquidList.map((liq) => (
                      <option key={liq.id} value={liq.id}>
                        {formatLiquidOptionLabel(liq, naturalLiquidIds.includes(liq.id))}
                      </option>
                    ))}
                    <option value="__custom__">사용자 선언 액체 직접 입력...</option>
                  </select>
                </label>

                <div className="kin-fluid-metric-row" data-water-metric="density">
                  <span className="kin-fluid-metric-row__key">적용 밀도</span>
                  <span className="kin-fluid-metric-row__val">
                    <span className="kin-fluid__mono" data-water-density-value={selectedItem.id}>
                      {formatWaterDensity(selectedNormalized.liquid.densityKgPerM3)}{" "}
                      {selectedNormalized.liquid.densityUnit}
                    </span>
                    <ValueBadge
                      kind={selectedNormalized.liquid.densityBadge}
                      modifier={
                        selectedNormalized.liquid.declaredOnPlanet
                          ? "행성 자연 액체 아님"
                          : undefined
                      }
                      aria-label="선택 수역 액체 밀도 근거 보기"
                      onClick={() =>
                        openEvidence({
                          title: `액체 밀도 (${selectedNormalized.liquid.name})`,
                          valueText: `${formatWaterDensity(selectedNormalized.liquid.densityKgPerM3)} ${selectedNormalized.liquid.densityUnit}`,
                          badge: selectedNormalized.liquid.densityBadge,
                          modifier: selectedNormalized.liquid.declaredOnPlanet
                            ? "행성 자연 액체 아님"
                            : undefined,
                          source: selectedNormalized.liquid.densitySource,
                          note: selectedNormalized.liquid.declaredOnPlanet
                            ? `${WATER_UNVERIFIED_TAG} ${NO_SURFACE_LIQUID_EVIDENCE_NOTICE}`
                            : selectedNormalized.liquid.planetAvailabilityNote,
                        })
                      }
                    />
                  </span>
                </div>
              </div>

              {selectedNormalized.liquid.declaredOnPlanet && (
                <p
                  className="kin-fluid-body-card__planet-note"
                  data-water-declared-planet-warning={selectedItem.id}
                >
                  {WATER_UNVERIFIED_TAG} {NO_SURFACE_LIQUID_EVIDENCE_NOTICE}
                </p>
              )}

              {/* Water Level, Depth, Horizontal Extent Inputs with V5 Badges */}
              <div className="kin-water-config__grid">
                <div className="kin-water-config__field">
                  <div className="kin-water-config__label-row">
                    <label className="kin-water-config__label" htmlFor={`${uid}-elevation`}>
                      수면 높이 (m)
                    </label>
                    <ValueBadge
                      kind={selectedItem.surfaceElevationM.badge}
                      aria-label="수면 높이 값 배지"
                      onClick={() =>
                        openEvidence({
                          title: "수면 높이",
                          valueText: `${formatWaterMeters(selectedItem.surfaceElevationM.value)} m`,
                          badge: selectedItem.surfaceElevationM.badge,
                          source: selectedItem.surfaceElevationM.source,
                        })
                      }
                    />
                  </div>
                  <input
                    id={`${uid}-elevation`}
                    type="number"
                    step="0.1"
                    className="kin-water-config__input kin-fluid__mono"
                    data-water-field="surfaceElevationM"
                    disabled={readOnly}
                    value={selectedItem.surfaceElevationM.value}
                    onChange={(e) => {
                      const val = parseFiniteNumber(e.target.value);
                      if (Number.isFinite(val)) {
                        applyResult(
                          controller.updateWaterBody(selectedItem.id, {
                            surfaceElevationM: val,
                          }),
                        );
                      }
                    }}
                  />
                </div>

                <div className="kin-water-config__field">
                  <div className="kin-water-config__label-row">
                    <label className="kin-water-config__label" htmlFor={`${uid}-depth`}>
                      수심 (m)
                    </label>
                    <ValueBadge
                      kind={selectedItem.depthM.badge}
                      aria-label="수심 값 배지"
                      onClick={() =>
                        openEvidence({
                          title: "수심",
                          valueText: `${formatWaterMeters(selectedItem.depthM.value)} m`,
                          badge: selectedItem.depthM.badge,
                          source: selectedItem.depthM.source,
                        })
                      }
                    />
                  </div>
                  <input
                    id={`${uid}-depth`}
                    type="number"
                    step="0.1"
                    min="0.1"
                    className="kin-water-config__input kin-fluid__mono"
                    data-water-field="depthM"
                    disabled={readOnly}
                    value={selectedItem.depthM.value}
                    onChange={(e) => {
                      const val = parseFiniteNumber(e.target.value);
                      if (Number.isFinite(val)) {
                        applyResult(
                          controller.updateWaterBody(selectedItem.id, { depthM: val }),
                        );
                      }
                    }}
                  />
                </div>

                <div className="kin-water-config__field">
                  <div className="kin-water-config__label-row">
                    <label className="kin-water-config__label" htmlFor={`${uid}-length`}>
                      길이 (m)
                    </label>
                    <ValueBadge
                      kind={selectedItem.lengthM.badge}
                      aria-label="수역 길이 값 배지"
                      onClick={() =>
                        openEvidence({
                          title: "수역 길이",
                          valueText: `${formatWaterMeters(selectedItem.lengthM.value)} m`,
                          badge: selectedItem.lengthM.badge,
                          source: selectedItem.lengthM.source,
                        })
                      }
                    />
                  </div>
                  <input
                    id={`${uid}-length`}
                    type="number"
                    step="0.5"
                    min="0.1"
                    className="kin-water-config__input kin-fluid__mono"
                    data-water-field="lengthM"
                    disabled={readOnly}
                    value={selectedItem.lengthM.value}
                    onChange={(e) => {
                      const val = parseFiniteNumber(e.target.value);
                      if (Number.isFinite(val)) {
                        applyResult(
                          controller.updateWaterBody(selectedItem.id, { lengthM: val }),
                        );
                      }
                    }}
                  />
                </div>

                <div className="kin-water-config__field">
                  <div className="kin-water-config__label-row">
                    <label className="kin-water-config__label" htmlFor={`${uid}-width`}>
                      너비 (m)
                    </label>
                    <ValueBadge
                      kind={selectedItem.widthM.badge}
                      aria-label="수역 너비 값 배지"
                      onClick={() =>
                        openEvidence({
                          title: "수역 너비",
                          valueText: `${formatWaterMeters(selectedItem.widthM.value)} m`,
                          badge: selectedItem.widthM.badge,
                          source: selectedItem.widthM.source,
                        })
                      }
                    />
                  </div>
                  <input
                    id={`${uid}-width`}
                    type="number"
                    step="0.5"
                    min="0.1"
                    className="kin-water-config__input kin-fluid__mono"
                    data-water-field="widthM"
                    disabled={readOnly}
                    value={selectedItem.widthM.value}
                    onChange={(e) => {
                      const val = parseFiniteNumber(e.target.value);
                      if (Number.isFinite(val)) {
                        applyResult(
                          controller.updateWaterBody(selectedItem.id, { widthM: val }),
                        );
                      }
                    }}
                  />
                </div>
              </div>

              {/* Current / Flow parameters with explicit S2 model-boundary honesty notice */}
              <div className="kin-water-config__subblock" data-water-section="current">
                <div className="kin-fluid-section__head">
                  <span className="kin-fluid-section__title">조류·유속 (모델 밖 선언)</span>
                  <ValueBadge
                    kind={selectedItem.current.badge}
                    modifier="모델 밖"
                    aria-label="조류 유속 값 배지"
                    onClick={() =>
                      openEvidence({
                        title: "조류·유속 선언",
                        valueText: `${selectedItem.current.speedMps} m/s · ${selectedItem.current.headingDeg}°`,
                        badge: selectedItem.current.badge,
                        modifier: "모델 밖",
                        source: selectedItem.current.source,
                        note: WATER_CURRENT_MODEL_BOUNDARY_NOTICE,
                      })
                    }
                  />
                </div>
                <p className="kin-fluid-label-row__detail" data-water-current-notice="1">
                  {WATER_CURRENT_MODEL_BOUNDARY_NOTICE}
                </p>
                <div className="kin-water-config__grid">
                  <label className="kin-water-config__field" htmlFor={`${uid}-current-speed`}>
                    <span className="kin-water-config__label">조류 속력 (m/s)</span>
                    <input
                      id={`${uid}-current-speed`}
                      type="number"
                      step="0.1"
                      min="0"
                      className="kin-water-config__input kin-fluid__mono"
                      data-water-field="currentSpeedMps"
                      disabled={readOnly}
                      value={selectedItem.current.speedMps}
                      onChange={(e) => {
                        const val = parseFiniteNumber(e.target.value);
                        if (Number.isFinite(val)) {
                          applyResult(
                            controller.updateWaterBody(selectedItem.id, {
                              currentSpeedMps: val,
                            }),
                          );
                        }
                      }}
                    />
                  </label>
                  <label className="kin-water-config__field" htmlFor={`${uid}-current-heading`}>
                    <span className="kin-water-config__label">조류 방향 (°)</span>
                    <input
                      id={`${uid}-current-heading`}
                      type="number"
                      step="5"
                      className="kin-water-config__input kin-fluid__mono"
                      data-water-field="currentHeadingDeg"
                      disabled={readOnly}
                      value={selectedItem.current.headingDeg}
                      onChange={(e) => {
                        const val = parseFiniteNumber(e.target.value);
                        if (Number.isFinite(val)) {
                          applyResult(
                            controller.updateWaterBody(selectedItem.id, {
                              currentHeadingDeg: val,
                            }),
                          );
                        }
                      }}
                    />
                  </label>
                </div>
              </div>
            </div>
          )}

          {/* Visual-only Wave Parameters (FL-04a) */}
          <div className="kin-fluid-section" data-water-section="visual-waves">
            <div className="kin-fluid-section__head">
              <span className="kin-fluid-section__title">시각 전용 파도 표시</span>
              <div className="kin-water-config__item-right">
                <ValueBadge
                  kind={state.visualWaves.badge}
                  modifier="시각 전용"
                  aria-label="시각 전용 파도 배지"
                  onClick={() =>
                    openEvidence({
                      title: "시각 전용 파도 설정",
                      valueText: state.visualWaves.enabled
                        ? `${state.visualWaves.mode} · 진폭 ${state.visualWaves.amplitudeM} m · 파장 ${state.visualWaves.wavelengthM} m`
                        : "꺼짐",
                      badge: state.visualWaves.badge,
                      modifier: "시각 전용",
                      source: state.visualWaves.source,
                      note: VISUAL_WAVES_HONESTY_NOTICE,
                    })
                  }
                />
                <button
                  type="button"
                  className="kin-fluid-wave-toggle"
                  aria-pressed={state.visualWaves.enabled}
                  data-water-ctl="toggle-visual-waves"
                  disabled={readOnly}
                  onClick={() =>
                    applyResult(
                      controller.updateVisualWaves({ enabled: !state.visualWaves.enabled }),
                    )
                  }
                >
                  파도 표시 {state.visualWaves.enabled ? "켜짐" : "꺼짐"}
                </button>
              </div>
            </div>

            {state.visualWaves.enabled && (
              <>
                <div
                  className="kin-fluid-honesty-banner"
                  role="status"
                  data-water-wave-notice="1"
                  data-dismissible="false"
                >
                  <span>{VISUAL_WAVES_HONESTY_NOTICE}</span>
                </div>

                <div className="kin-water-config__grid">
                  <label className="kin-water-config__field" htmlFor={`${uid}-wave-amp`}>
                    <span className="kin-water-config__label">시각 진폭 (m)</span>
                    <input
                      id={`${uid}-wave-amp`}
                      type="number"
                      step="0.01"
                      min="0"
                      max="5"
                      className="kin-water-config__input kin-fluid__mono"
                      data-water-field="waveAmplitudeM"
                      disabled={readOnly}
                      value={state.visualWaves.amplitudeM}
                      onChange={(e) => {
                        const val = parseFiniteNumber(e.target.value);
                        if (Number.isFinite(val)) {
                          applyResult(controller.updateVisualWaves({ amplitudeM: val }));
                        }
                      }}
                    />
                  </label>
                  <label className="kin-water-config__field" htmlFor={`${uid}-wave-len`}>
                    <span className="kin-water-config__label">시각 파장 (m)</span>
                    <input
                      id={`${uid}-wave-len`}
                      type="number"
                      step="0.1"
                      min="0.1"
                      max="100"
                      className="kin-water-config__input kin-fluid__mono"
                      data-water-field="waveWavelengthM"
                      disabled={readOnly}
                      value={state.visualWaves.wavelengthM}
                      onChange={(e) => {
                        const val = parseFiniteNumber(e.target.value);
                        if (Number.isFinite(val)) {
                          applyResult(controller.updateVisualWaves({ wavelengthM: val }));
                        }
                      }}
                    />
                  </label>
                  <label className="kin-water-config__field" htmlFor={`${uid}-wave-steep`}>
                    <span className="kin-water-config__label">경사도 (0~1)</span>
                    <input
                      id={`${uid}-wave-steep`}
                      type="number"
                      step="0.05"
                      min="0"
                      max="1"
                      className="kin-water-config__input kin-fluid__mono"
                      data-water-field="waveSteepness"
                      disabled={readOnly}
                      value={state.visualWaves.steepness}
                      onChange={(e) => {
                        const val = parseFiniteNumber(e.target.value);
                        if (Number.isFinite(val)) {
                          applyResult(controller.updateVisualWaves({ steepness: val }));
                        }
                      }}
                    />
                  </label>
                  <label className="kin-water-config__field" htmlFor={`${uid}-wave-ripples`}>
                    <span className="kin-water-config__label">물결선 수 (2~12)</span>
                    <input
                      id={`${uid}-wave-ripples`}
                      type="number"
                      step="1"
                      min="2"
                      max="12"
                      className="kin-water-config__input kin-fluid__mono"
                      data-water-field="waveRippleCount"
                      disabled={readOnly}
                      value={state.visualWaves.rippleCount}
                      onChange={(e) => {
                        const val = parseFiniteNumber(e.target.value);
                        if (Number.isFinite(val)) {
                          applyResult(controller.updateVisualWaves({ rippleCount: val }));
                        }
                      }}
                    />
                  </label>
                </div>
              </>
            )}
          </div>

          {/* SC-12 State 4: Mandatory Fluid Approximation Labels (FL-03a/b/c + FL-04a/b) */}
          <div className="kin-fluid-section" data-water-section="approximation-labels">
            <div className="kin-fluid-section__head">
              <span className="kin-fluid-section__title">유체 모델 근사 라벨</span>
              <button
                type="button"
                className="kin-fluid-wave-toggle"
                aria-pressed={state.addedMassEnabled}
                data-water-ctl="toggle-added-mass"
                disabled={readOnly}
                onClick={() => applyResult(controller.setAddedMassEnabled(!state.addedMassEnabled))}
              >
                부가질량 {state.addedMassEnabled ? "켜짐" : "꺼짐"}
              </button>
            </div>
            <ul className="kin-fluid-label-list" data-water-label-list="1">
              {labelsSummary.labels.map((entry) => (
                <ApproxLabelItem key={entry.kind} entry={entry} />
              ))}
            </ul>
          </div>

          {/* SC-12 State 5: Non-dismissible Verdict Out-of-Model Disclosure (FL-04b + FL-02c) */}
          <FluidVerdictOutOfModelSection
            waterBodies={normalizedBodies}
            addedMassEnabled={state.addedMassEnabled}
            compact
          />

          {hasNonNaturalLiquid && (
            <div
              className="kin-fluid-body-card__planet-note"
              role="note"
              data-water-verdict-non-natural="1"
              data-dismissible="false"
            >
              판정 카드·Halo 자막 자동 표기: {NO_SURFACE_LIQUID_EVIDENCE_NOTICE}
            </div>
          )}
        </>
      )}

      {/* V5 Evidence Popover */}
      {evidencePopover && (
        <div
          className="kin-water-config__popover"
          role="dialog"
          aria-label="값 출처 근거"
          data-water-evidence-popover="1"
        >
          <div className="kin-fluid-section__head">
            <strong className="kin-water-config__popover-title">{evidencePopover.title}</strong>
            <button
              type="button"
              className="kin-fluid-wave-toggle"
              data-water-ctl="close-evidence"
              onClick={() => setEvidencePopover(null)}
            >
              닫기
            </button>
          </div>
          <div className="kin-fluid-metric-row">
            <span className="kin-fluid__mono">{evidencePopover.valueText}</span>
            <span className="kin-fluid-section__meta">
              {[evidencePopover.modifier, VALUE_BADGE_LABELS[evidencePopover.badge]]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
          <p className="kin-fluid-label-row__detail" data-water-evidence-ref="1">
            {evidencePopover.source.ref}
          </p>
          {evidencePopover.source.locator && (
            <p className="kin-fluid-label-row__detail">
              위치: {evidencePopover.source.locator}
            </p>
          )}
          {evidencePopover.note && (
            <p className="kin-fluid-label-row__detail">{evidencePopover.note}</p>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * Convenience validator re-exported for SC-12 verdict-card integration tests.
 * Verifies FL-04b approximation labels, FL-04b `"이 모델이 보지 않는 것"` items, and FL-02c
 * non-natural liquid disclosure when any water body is declared on a non-natural planet.
 */
export function validateWaterConfigVerdictDisclosure(
  renderedText: string,
  state: WaterConfigState,
  liquids: Readonly<Record<string, Liquid>> = REFERENCE_LIQUIDS,
  bodies: Readonly<Record<PlanetId, Body>> = PLANET_BODIES,
): {
  readonly valid: boolean;
  readonly missingLabels: readonly string[];
  readonly missingOutOfModelItems: readonly string[];
  readonly missingNonNaturalNotice: boolean;
  readonly headingPresent: boolean;
} {
  const normalized = normalizeWaterConfigBodies(state, liquids, bodies);
  const base = validateWaterVerdictCardText(renderedText, normalized, {
    addedMassEnabled: state.addedMassEnabled,
  });
  const requiresNonNaturalNotice = normalized.some((wb) => wb.liquid.declaredOnPlanet);
  const missingNonNaturalNotice =
    requiresNonNaturalNotice && !renderedText.includes(NO_SURFACE_LIQUID_EVIDENCE_NOTICE);
  const headingPresent =
    normalized.length === 0 || renderedText.includes(WATER_OUT_OF_MODEL_HEADING);

  return {
    valid: base.valid && !missingNonNaturalNotice && headingPresent,
    missingLabels: base.missingLabels,
    missingOutOfModelItems: base.missingOutOfModelItems,
    missingNonNaturalNotice,
    headingPresent,
  };
}

export { WATER_OUT_OF_MODEL_HEADING, WATER_OUT_OF_MODEL_ITEMS };
