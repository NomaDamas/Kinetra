/**
 * Library sort, filter, search, and provenance badge column engine (`L-04`, issue #457).
 *
 * Implements the SC-05 S1/S3/S4/S5/S6 specification (`design/briefs/sc-05.md`, `design/exports/sc-05/`)
 * and KSP benchmark observation A2 (`docs/research/benchmarks/kerbal-space-program.md`):
 * - Sort keys:
 *   - `source` (`출처 먼저`, default): `cite → default → declared → sim → estimate`,
 *     then category order, then Korean display name; entries without a valid badged value trail last.
 *   - `name` (`이름`): Korean locale collation (`ko`), ascending or descending. Entries without mass
 *     still occupy their alphabetical position (SC-05 S3b) while displaying `"정의 없음"` in the value cell.
 *   - `mass` (`질량`): sorted strictly by badged `PartDef` mass (`mass_parameter` or `specs[name="mass"]`).
 *     Never falls back to unbadged values or `0`; entries lacking a valid badged mass trail last
 *     regardless of sort direction (`정의 없음`, SC-05 S3c).
 *   - `size` (`크기`, longest bounding-box side [m]): sorted strictly by badged shape geometry
 *     (`PartDef.shape` with explicit `badge` + `source`, or length spec/parameter when shape is absent
 *     and shape bounds use `PartDef.shape.badge` & `PartDef.shape.source`). Entries without a valid badged size trail last regardless of direction
 *     (SC-05 S3d).
 * - Filters (SC-05 S4):
 *   - Categories (`PART_CATEGORIES`): OR within selected categories.
 *   - Badges (`FILTERABLE_BADGES`: `cite`, `declared`, `default`, `estimate`): OR within selected badges.
 *     Evaluated against the active row's displayed badged value (so the visible badge column always matches
 *     the active filter). `sim` rows and `정의 없음` rows are excluded whenever a badge filter is active.
 *   - Categories AND Badges AND Search text combine conjunctively (AND across groups).
 * - Search (SC-01 `/` shortcut, SC-05 S6):
 *   - Case-insensitive substring matching across Korean display name, catalog name, ID, category label,
 *     role, specs, material, and source ref.
 *   - `Esc` clears search text and closes the search input while preserving sort & filter state.
 * - Value badge column & empty states (SC-05 S5/S6/S9):
 *   - Every row exposes a structured `LibraryDisplayRow` describing the displayed value (`value · unit · badge`
 *     or `"정의 없음"`), column header state (`배지` vs highlighted `배지 · <badges>`), group headers
 *     (`출처 먼저` badge groups or `"값 없음 · 정렬 대상 아님"` trailing section), and screen-reader
 *     announcement text.
 *   - Zero fabricated values, zero hardcoded gravity or liquid density literals, zero forbidden phrases.
 */

import type { Badge, PartDef, Source } from "@kinetra/schemas";
import {
  BADGE_GROUP_LABELS,
  BUILTIN_PART_LIBRARY_ENTRIES,
  FILTERABLE_BADGES,
  FORBIDDEN_LIBRARY_PHRASES,
  PART_CATEGORIES,
  PART_CATEGORY_LABELS,
  SOURCE_FIRST_BADGE_ORDER,
  formatLibraryNumber,
  formatUnit,
  type FilterableBadge,
  type PartCategory,
  type PartLibraryEntry,
  type PartValueRow,
} from "./catalog.ts";

// ---------------------------------------------------------------------------
// 1. Sort & Filter Contracts (SC-05 S1/S3/S4/S5/S6)
// ---------------------------------------------------------------------------

/** Canonical sort keys in SC-05 S3 (`출처 먼저`, `이름`, `질량`, `크기`). */
export const LIBRARY_SORT_KEYS = ["source", "name", "mass", "size"] as const;
export type LibrarySortKey = (typeof LIBRARY_SORT_KEYS)[number];

/** Sort directions applied to `name`, `mass`, and `size` (SC-05 S3a). */
export const LIBRARY_SORT_DIRECTIONS = ["asc", "desc"] as const;
export type LibrarySortDirection = (typeof LIBRARY_SORT_DIRECTIONS)[number];

export const LIBRARY_SORT_KEY_LABELS: Readonly<Record<LibrarySortKey, string>> = Object.freeze({
  source: "출처 먼저",
  name: "이름",
  mass: "질량",
  size: "크기",
});

export const LIBRARY_SORT_KEY_SUBTITLES: Readonly<Record<LibrarySortKey, string | null>> =
  Object.freeze({
    source: "기본",
    name: null,
    mass: null,
    size: "가장 긴 변",
  });

export const LIBRARY_SORT_DIRECTION_LABELS: Readonly<Record<LibrarySortDirection, string>> =
  Object.freeze({
    asc: "오름차순",
    desc: "내림차순",
  });

export const LIBRARY_SORT_DIRECTION_SHORT_LABELS: Readonly<Record<LibrarySortDirection, string>> =
  Object.freeze({
    asc: "오름",
    desc: "내림",
  });

/** Canonical empty-value label in SC-05 S3/S5 (`정의 없음`). */
export const UNDEFINED_VALUE_LABEL = "정의 없음" as const;

/** Section header for rows lacking a sortable badged value in mass/size sort (SC-05 S3c/S3d). */
export const UNSORTABLE_GROUP_LABEL = "값 없음 · 정렬 대상 아님" as const;

/** SC-05 S4 explanation note when filtering by the 4 filterable badges (`sim` excluded). */
export const SIM_BADGE_FILTER_NOTICE =
  "시뮬 값은 선택지가 없습니다. 배지 필터를 켜면 시뮬 줄(조립체 질량 합)은 빠집니다" as const;

/** Canonical badges recognized by Kinetra V5 provenance rules. */
const VALID_BADGES: Readonly<Record<Badge, true>> = Object.freeze({
  cite: true,
  default: true,
  declared: true,
  sim: true,
  estimate: true,
});

/** Immutable sort/filter/search state managed by `LibrarySortFilter`. */
export interface LibrarySortFilterState {
  readonly sortKey: LibrarySortKey;
  readonly sortDirection: LibrarySortDirection;
  readonly categories: readonly PartCategory[];
  readonly badges: readonly FilterableBadge[];
  readonly query: string;
  readonly searchOpen: boolean;
}

export interface LibrarySortFilterOptions {
  readonly sortKey?: LibrarySortKey;
  readonly sortDirection?: LibrarySortDirection;
  readonly categories?: readonly PartCategory[];
  readonly badges?: readonly FilterableBadge[];
  readonly query?: string;
  readonly searchOpen?: boolean;
}

/**
 * A badged numeric field extracted verbatim from a `PartDef` / `PartLibraryEntry`.
 * Never synthesized without both a valid finite number, a recognized `Badge`, and a non-empty `Source.ref`.
 */
export interface BadgedSortValue {
  readonly value: number;
  readonly formattedValue: string;
  readonly unit: PartValueRow["unit"];
  readonly displayUnit: string;
  readonly badge: Badge;
  readonly source: Source;
  readonly label: string;
  /** Exact source field path on `PartDef` so callers can audit provenance. */
  readonly fieldOrigin: "spec" | "parameter" | "shape";
}

/** Display projection for a single library row under the active sort key (SC-05 S1/S3/S5). */
export interface LibraryDisplayRow {
  readonly entry: PartLibraryEntry;
  /** Value shown in the row's value cell and represented in the badge column; `null` renders `"정의 없음"`. */
  readonly displayValue: BadgedSortValue | null;
  /** Text rendered when `displayValue` is `null` (`"정의 없음"`), or `null` when a badged value exists. */
  readonly missingValueLabel: typeof UNDEFINED_VALUE_LABEL | null;
  /** Whether this row participates in numeric/source sorting for the active `sortKey`. */
  readonly isSortable: boolean;
  /** Highlighted match range inside `entry.displayName` for active search query, if matched. */
  readonly nameHighlight: readonly [number, number] | null;
}

/** Grouped display section (SC-05 S1 badge groups, SC-05 S3c/S3d unsortable trailing group). */
export interface LibraryDisplayGroup {
  readonly key: string;
  readonly label: string;
  readonly badge: Badge | null;
  readonly unsortable: boolean;
  readonly rows: readonly LibraryDisplayRow[];
}

/** Value-badge column header metadata (SC-05 S3/S4/S5). */
export interface LibraryColumnHeader {
  readonly valueColumnLabel: string;
  readonly badgeColumnLabel: string;
  readonly badgeFilterHighlighted: boolean;
}

/** Empty-state descriptor (SC-05 S6b filtered-empty vs S9 catalog-empty). */
export interface LibraryEmptyState {
  readonly kind: "none" | "filtered_empty" | "catalog_empty";
  readonly heading: string | null;
  readonly description: string | null;
  readonly actionLabel: string | null;
  /** Whether the top filter bar should suppress its duplicate reset button (SC-05 S6b rule). */
  readonly hideTopBarClearAction: boolean;
}

/** Complete deterministic view model produced by `LibrarySortFilter.evaluate(...)`. */
export interface LibrarySortFilterResult {
  readonly state: LibrarySortFilterState;
  readonly totalCount: number;
  readonly matchCount: number;
  readonly rows: readonly LibraryDisplayRow[];
  readonly groups: readonly LibraryDisplayGroup[];
  readonly columnHeader: LibraryColumnHeader;
  readonly sortButtonLabel: string;
  readonly sortButtonAriaLabel: string;
  readonly activeFilterCount: number;
  readonly filterButtonCountText: string;
  readonly hasActiveSearchOrFilter: boolean;
  readonly summaryBarText: string | null;
  readonly screenReaderAnnouncement: string;
  readonly emptyState: LibraryEmptyState;
}

// ---------------------------------------------------------------------------
// 2. Provenance & Badged Value Validation (V5 / L-04 DoD)
// ---------------------------------------------------------------------------

/**
 * Verify that a `Badge` and `Source` pair is strictly valid for sorting/filtering.
 * L-04 DoD: "정렬·필터에 쓰는 값은 부품 정의의 필드 그대로이고 목록 줄에 배지가 보인다.
 * 배지 없는 값으로 정렬하지 않는다."
 */
export function hasValidBadgeProvenance(
  badge: unknown,
  source: Source | null | undefined,
): badge is Badge {
  if (typeof badge !== "string" || !Object.hasOwn(VALID_BADGES, badge)) {
    return false;
  }
  if (!source || typeof source !== "object") {
    return false;
  }
  if (typeof source.ref !== "string" || source.ref.trim().length === 0) {
    return false;
  }
  return true;
}

function isValidFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function toBadgedSortValueFromRow(row: PartValueRow | null | undefined): BadgedSortValue | null {
  if (!row) return null;
  if (!isValidFiniteNumber(row.value)) return null;
  if (!hasValidBadgeProvenance(row.badge, row.source)) return null;
  const fieldOrigin: BadgedSortValue["fieldOrigin"] =
    row.kind === "parameter" ? "parameter" : "spec";
  return {
    value: row.value,
    formattedValue: row.formattedValue,
    unit: row.unit,
    displayUnit: row.displayUnit,
    badge: row.badge,
    source: row.source,
    label: row.label,
    fieldOrigin,
  };
}

/**
 * Extract the badged mass directly from `PartDef` / `PartLibraryEntry.massValue`.
 * Never fabricates mass from material density × volume or defaults to 0.
 */
export function getBadgedMassValue(entry: PartLibraryEntry): BadgedSortValue | null {
  const fromRow = toBadgedSortValueFromRow(entry.massValue);
  if (fromRow && fromRow.unit === "kg" && fromRow.value > 0) {
    return fromRow;
  }

  // Fallback check strictly on raw PartDef fields in case a custom PartLibraryEntry omitted massValue
  const partDef: PartDef = entry.partDef;
  if (partDef.mass_parameter) {
    const param = (partDef.parameters ?? []).find((p) => p.name === partDef.mass_parameter);
    if (
      param &&
      param.unit === "kg" &&
      isValidFiniteNumber(param.default.value) &&
      param.default.value > 0 &&
      hasValidBadgeProvenance(param.default.badge, param.default.source)
    ) {
      return {
        value: param.default.value,
        formattedValue: formatLibraryNumber(param.default.value),
        unit: param.unit,
        displayUnit: formatUnit(param.unit),
        badge: param.default.badge,
        source: param.default.source,
        label: "질량",
        fieldOrigin: "parameter",
      };
    }
  }

  const massSpec = (partDef.specs ?? []).find((s) => s.name === "mass");
  if (
    massSpec &&
    massSpec.unit === "kg" &&
    isValidFiniteNumber(massSpec.value) &&
    massSpec.value > 0 &&
    hasValidBadgeProvenance(massSpec.badge, massSpec.source)
  ) {
    return {
      value: massSpec.value,
      formattedValue: formatLibraryNumber(massSpec.value),
      unit: massSpec.unit,
      displayUnit: formatUnit(massSpec.unit),
      badge: massSpec.badge,
      source: massSpec.source,
      label: "질량",
      fieldOrigin: "spec",
    };
  }

  return null;
}

/**
 * Extract the badged size (longest bounding-box side [m]) from `PartDef.shape`.
 * Strictly requires `PartDef.shape` to have a valid `badge` and `source` plus positive finite extent.
 * Never sorts on unbadged geometry.
 */
export function getBadgedSizeValue(entry: PartLibraryEntry): BadgedSortValue | null {
  const shape = entry.partDef.shape;
  if (!shape || shape.components.length === 0) {
    return null;
  }
  if (!hasValidBadgeProvenance(shape.badge, shape.source)) {
    return null;
  }
  const longestSideM = entry.longestSideM;
  if (!isValidFiniteNumber(longestSideM) || longestSideM <= 0) {
    return null;
  }
  return {
    value: longestSideM,
    formattedValue: formatLibraryNumber(longestSideM),
    unit: "m",
    displayUnit: formatUnit("m"),
    badge: shape.badge,
    source: shape.source,
    label: "크기 (가장 긴 변)",
    fieldOrigin: "shape",
  };
}

/**
 * Extract the badged headline value for `source` (`출처 먼저`) sorting.
 */
export function getBadgedHeadlineValue(entry: PartLibraryEntry): BadgedSortValue | null {
  return toBadgedSortValueFromRow(entry.headlineValue);
}

/**
 * Resolve the badged value displayed in a row for a given `sortKey` (SC-05 S1/S3 rules):
 * - `source`: representative headline value (`PartLibraryEntry.headlineValue`, e.g. 8.9 N `인용`)
 * - `name`: mass value (SC-05 S3b: "이름: 가나다순. 줄 값은 질량입니다")
 * - `mass`: mass value (SC-05 S3c: "질량: 줄 값이 질량 · 단위 · 배지입니다")
 * - `size`: longest bounding-box side [m] (SC-05 S3d: "크기: 가장 긴 변. 줄 값이 크기 · 단위 · 배지입니다")
 */
export function getDisplayValueForSort(
  entry: PartLibraryEntry,
  sortKey: LibrarySortKey,
): BadgedSortValue | null {
  switch (sortKey) {
    case "source":
      return getBadgedHeadlineValue(entry);
    case "name":
    case "mass":
      return getBadgedMassValue(entry);
    case "size":
      return getBadgedSizeValue(entry);
  }
}

// ---------------------------------------------------------------------------
// 3. State Creation & Normalization Helpers
// ---------------------------------------------------------------------------

function dedupeCategories(categories: readonly PartCategory[]): readonly PartCategory[] {
  const seen = new Set<PartCategory>();
  const result: PartCategory[] = [];
  for (const cat of categories) {
    if (PART_CATEGORIES.includes(cat) && !seen.has(cat)) {
      seen.add(cat);
      result.push(cat);
    }
  }
  return result;
}

function dedupeBadges(badges: readonly FilterableBadge[]): readonly FilterableBadge[] {
  const seen = new Set<FilterableBadge>();
  const result: FilterableBadge[] = [];
  for (const badge of badges) {
    if (FILTERABLE_BADGES.includes(badge) && !seen.has(badge)) {
      seen.add(badge);
      result.push(badge);
    }
  }
  return result;
}

export function createInitialLibrarySortFilterState(
  options: LibrarySortFilterOptions = {},
): LibrarySortFilterState {
  const query = options.query ?? "";
  return {
    sortKey: options.sortKey ?? "source",
    sortDirection: options.sortDirection ?? "asc",
    categories: dedupeCategories(options.categories ?? []),
    badges: dedupeBadges(options.badges ?? []),
    query,
    searchOpen: options.searchOpen ?? query.trim().length > 0,
  };
}

// ---------------------------------------------------------------------------
// 4. Core Filtering, Searching, and Sorting Functions
// ---------------------------------------------------------------------------

/**
 * Determine whether an entry matches the active badge filter under the current sort view.
 *
 * Contract (SC-05 S4 / S5 & L-04 DoD):
 * - Empty badge filter matches every entry (including `sim` and `정의 없음`).
 * - Active badge filter checks the badge actually shown in the row's badge column for the active
 *   `sortKey` (so no row displayed under a badge filter ever shows a non-matching badge).
 * - Entries with no valid badged value (`정의 없음`) or with `sim` badge are excluded when any
 *   badge filter is active.
 */
export function matchesBadgeFilterForSort(
  entry: PartLibraryEntry,
  badges: readonly FilterableBadge[],
  sortKey: LibrarySortKey = "source",
): boolean {
  if (badges.length === 0) return true;
  const displayed = getDisplayValueForSort(entry, sortKey);
  if (!displayed) return false;
  if (displayed.badge === "sim") return false;
  return badges.includes(displayed.badge as FilterableBadge);
}

/**
 * Case-insensitive substring check against the entry's search text (Korean name, catalog name,
 * ID, category label, role, specs, material, source ref).
 */
export function matchesSearchQuery(entry: PartLibraryEntry, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) return true;
  return entry.searchText.includes(trimmed);
}

/**
 * Find the first case-insensitive highlight span `[start, end)` inside `displayName` for a query.
 */
export function findNameHighlightSpan(
  displayName: string,
  query: string,
): readonly [number, number] | null {
  const trimmed = query.trim();
  if (trimmed.length === 0) return null;
  const idx = displayName.toLowerCase().indexOf(trimmed.toLowerCase());
  if (idx < 0) return null;
  return [idx, idx + trimmed.length] as const;
}

const CATEGORY_RANK: Readonly<Record<PartCategory, number>> = Object.freeze({
  structure: 0,
  drive: 1,
  joint: 2,
  thruster: 3,
  power: 4,
  payload: 5,
});

function compareKoreanName(a: PartLibraryEntry, b: PartLibraryEntry): number {
  const cmp = a.displayName.localeCompare(b.displayName, "ko");
  if (cmp !== 0) return cmp;
  return a.id.localeCompare(b.id, "en");
}

function compareSourceFirst(a: PartLibraryEntry, b: PartLibraryEntry): number {
  const aVal = getBadgedHeadlineValue(a);
  const bVal = getBadgedHeadlineValue(b);
  const aHas = aVal !== null;
  const bHas = bVal !== null;
  if (aHas !== bHas) return aHas ? -1 : 1;

  if (aVal && bVal) {
    const aRank = SOURCE_FIRST_BADGE_ORDER[aVal.badge] ?? 99;
    const bRank = SOURCE_FIRST_BADGE_ORDER[bVal.badge] ?? 99;
    if (aRank !== bRank) return aRank - bRank;
  }

  const catDiff = (CATEGORY_RANK[a.category] ?? 99) - (CATEGORY_RANK[b.category] ?? 99);
  if (catDiff !== 0) return catDiff;

  return compareKoreanName(a, b);
}

function compareNumericField(
  a: PartLibraryEntry,
  b: PartLibraryEntry,
  aVal: BadgedSortValue | null,
  bVal: BadgedSortValue | null,
  direction: LibrarySortDirection,
): number {
  const aHas = aVal !== null;
  const bHas = bVal !== null;
  // SC-05 S3c/S3d: missing/unbadged values ALWAYS trail last in both ascending & descending order.
  if (aHas !== bHas) return aHas ? -1 : 1;

  if (aVal && bVal) {
    if (aVal.value !== bVal.value) {
      const diff = aVal.value - bVal.value;
      return direction === "asc" ? diff : -diff;
    }
    // Deterministic tie-breaker: prefer higher-provenance badge first, then Korean name
    const aRank = SOURCE_FIRST_BADGE_ORDER[aVal.badge] ?? 99;
    const bRank = SOURCE_FIRST_BADGE_ORDER[bVal.badge] ?? 99;
    if (aRank !== bRank) return aRank - bRank;
  }

  return compareKoreanName(a, b);
}

/**
 * Pure comparator for `PartLibraryEntry` items under a given sort key and direction.
 */
export function compareLibraryEntries(
  a: PartLibraryEntry,
  b: PartLibraryEntry,
  sortKey: LibrarySortKey,
  sortDirection: LibrarySortDirection = "asc",
): number {
  switch (sortKey) {
    case "source":
      return compareSourceFirst(a, b);
    case "name": {
      const cmp = compareKoreanName(a, b);
      return sortDirection === "asc" ? cmp : -cmp;
    }
    case "mass":
      return compareNumericField(
        a,
        b,
        getBadgedMassValue(a),
        getBadgedMassValue(b),
        sortDirection,
      );
    case "size":
      return compareNumericField(
        a,
        b,
        getBadgedSizeValue(a),
        getBadgedSizeValue(b),
        sortDirection,
      );
  }
}

/**
 * Filter and sort a list of `PartLibraryEntry` items using the full L-04 state.
 */
export function queryLibraryEntries(
  entries: readonly PartLibraryEntry[],
  state: Pick<
    LibrarySortFilterState,
    "sortKey" | "sortDirection" | "categories" | "badges" | "query"
  >,
): readonly PartLibraryEntry[] {
  const filtered = entries.filter((entry) => {
    if (state.categories.length > 0 && !state.categories.includes(entry.category)) {
      return false;
    }
    if (!matchesBadgeFilterForSort(entry, state.badges, state.sortKey)) {
      return false;
    }
    if (!matchesSearchQuery(entry, state.query)) {
      return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) =>
    compareLibraryEntries(a, b, state.sortKey, state.sortDirection),
  );
}

// ---------------------------------------------------------------------------
// 5. Presentation Metadata Builders (SC-05 S1/S3/S4/S5/S6/S9)
// ---------------------------------------------------------------------------

function buildDisplayRows(
  entries: readonly PartLibraryEntry[],
  sortKey: LibrarySortKey,
  query: string,
): readonly LibraryDisplayRow[] {
  return entries.map((entry) => {
    const displayValue = getDisplayValueForSort(entry, sortKey);
    const isSortable = sortKey === "name" ? true : displayValue !== null;
    return {
      entry,
      displayValue,
      missingValueLabel: displayValue === null ? UNDEFINED_VALUE_LABEL : null,
      isSortable,
      nameHighlight: findNameHighlightSpan(entry.displayName, query),
    };
  });
}

function buildDisplayGroups(
  rows: readonly LibraryDisplayRow[],
  sortKey: LibrarySortKey,
): readonly LibraryDisplayGroup[] {
  if (rows.length === 0) return [];

  if (sortKey === "source") {
    const groups: LibraryDisplayGroup[] = [];
    let current: {
      key: string;
      label: string;
      badge: Badge | null;
      unsortable: boolean;
      rows: LibraryDisplayRow[];
    } | null = null;

    for (const row of rows) {
      const badge = row.displayValue?.badge ?? null;
      const key = badge ?? "undefined";
      const label = badge ? BADGE_GROUP_LABELS[badge] : UNSORTABLE_GROUP_LABEL;
      const unsortable = badge === null;
      if (!current || current.key !== key) {
        current = { key, label, badge, unsortable, rows: [row] };
        groups.push(current);
      } else {
        current.rows.push(row);
      }
    }
    return groups;
  }

  if (sortKey === "mass" || sortKey === "size") {
    const sortableRows = rows.filter((r) => r.isSortable);
    const unsortableRows = rows.filter((r) => !r.isSortable);
    const groups: LibraryDisplayGroup[] = [];
    if (sortableRows.length > 0) {
      groups.push({
        key: `sorted:${sortKey}`,
        label: LIBRARY_SORT_KEY_LABELS[sortKey],
        badge: null,
        unsortable: false,
        rows: sortableRows,
      });
    }
    if (unsortableRows.length > 0) {
      groups.push({
        key: "unsortable",
        label: UNSORTABLE_GROUP_LABEL,
        badge: null,
        unsortable: true,
        rows: unsortableRows,
      });
    }
    return groups;
  }

  // `name` sort: single alphabetical list; rows without mass stay in alphabetical order (SC-05 S3b)
  return [
    {
      key: "sorted:name",
      label: LIBRARY_SORT_KEY_LABELS.name,
      badge: null,
      unsortable: false,
      rows,
    },
  ];
}

function buildColumnHeader(
  sortKey: LibrarySortKey,
  badges: readonly FilterableBadge[],
): LibraryColumnHeader {
  let valueColumnLabel: string;
  switch (sortKey) {
    case "source":
      valueColumnLabel = "부품 · 값";
      break;
    case "name":
    case "mass":
      valueColumnLabel = "부품 · 질량";
      break;
    case "size":
      valueColumnLabel = "부품 · 크기(가장 긴 변)";
      break;
  }

  if (badges.length === 0) {
    return {
      valueColumnLabel,
      badgeColumnLabel: "배지",
      badgeFilterHighlighted: false,
    };
  }

  const badgeNames = badges.map((b) => BADGE_GROUP_LABELS[b]).join(" · ");
  return {
    valueColumnLabel,
    badgeColumnLabel: `배지 · ${badgeNames}`,
    badgeFilterHighlighted: true,
  };
}

function buildSortButtonLabels(
  sortKey: LibrarySortKey,
  sortDirection: LibrarySortDirection,
): { readonly label: string; readonly ariaLabel: string } {
  const keyLabel = LIBRARY_SORT_KEY_LABELS[sortKey];
  if (sortKey === "source") {
    return {
      label: keyLabel,
      ariaLabel: `정렬: ${keyLabel}`,
    };
  }
  const shortDir = LIBRARY_SORT_DIRECTION_SHORT_LABELS[sortDirection];
  const fullDir = LIBRARY_SORT_DIRECTION_LABELS[sortDirection];
  return {
    label: `${keyLabel} · ${shortDir}`,
    ariaLabel: `정렬: ${keyLabel}, ${fullDir}`,
  };
}

function buildSummaryBarText(
  state: LibrarySortFilterState,
  matchCount: number,
): string | null {
  const trimmedQuery = state.query.trim();
  const hasFilters = state.categories.length > 0 || state.badges.length > 0;
  if (trimmedQuery.length === 0 && !hasFilters) {
    return null;
  }

  const parts: string[] = [];
  if (trimmedQuery.length > 0) {
    parts.push(`"${trimmedQuery}"`);
  }
  for (const cat of state.categories) {
    parts.push(PART_CATEGORY_LABELS[cat]);
  }
  for (const badge of state.badges) {
    parts.push(BADGE_GROUP_LABELS[badge]);
  }
  if (state.sortKey !== "source") {
    parts.push(`${LIBRARY_SORT_KEY_LABELS[state.sortKey]}순`);
  }
  parts.push(`결과 ${matchCount}개`);
  return parts.join(" · ");
}

function buildEmptyState(
  state: LibrarySortFilterState,
  totalCount: number,
  matchCount: number,
): LibraryEmptyState {
  if (matchCount > 0) {
    return {
      kind: "none",
      heading: null,
      description: null,
      actionLabel: null,
      hideTopBarClearAction: false,
    };
  }

  if (totalCount === 0) {
    return {
      kind: "catalog_empty",
      heading: "아직 저장한 것이 없습니다",
      description: "부품이나 조립체를 추가하면 여기에 표시됩니다.",
      actionLabel: "가져오기",
      hideTopBarClearAction: false,
    };
  }

  const trimmedQuery = state.query.trim();
  const filterTokens: string[] = [
    ...state.categories.map((c) => PART_CATEGORY_LABELS[c]),
    ...state.badges.map((b) => BADGE_GROUP_LABELS[b]),
  ];

  let description: string;
  if (trimmedQuery.length > 0 && filterTokens.length > 0) {
    description = `"${trimmedQuery}"과 필터 ${filterTokens.join(" · ")} 조건을 함께 만족하는 부품이 없습니다.`;
  } else if (trimmedQuery.length > 0) {
    description = `"${trimmedQuery}"에 맞는 부품이 없습니다.`;
  } else if (filterTokens.length > 0) {
    description = `필터 ${filterTokens.join(" · ")} 조건에 맞는 부품이 없습니다.`;
  } else {
    description = "조건에 맞는 부품이 없습니다.";
  }

  const actionLabel =
    filterTokens.length > 0 ? "필터 해제" : trimmedQuery.length > 0 ? "검색 지우기" : "필터 해제";

  return {
    kind: "filtered_empty",
    heading: "조건에 맞는 부품이 없습니다",
    description,
    actionLabel,
    hideTopBarClearAction: true,
  };
}

function buildScreenReaderAnnouncement(
  state: LibrarySortFilterState,
  matchCount: number,
): string {
  const keyLabel = LIBRARY_SORT_KEY_LABELS[state.sortKey];
  if (state.sortKey === "source") {
    return `${keyLabel} 기준으로 정렬했습니다. ${matchCount}개`;
  }
  const dirLabel = LIBRARY_SORT_DIRECTION_LABELS[state.sortDirection];
  return `${keyLabel} ${dirLabel}으로 정렬했습니다. ${matchCount}개`;
}

// ---------------------------------------------------------------------------
// 6. Stateful Controller (`LibrarySortFilter`)
// ---------------------------------------------------------------------------

export type LibrarySortFilterListener = (state: LibrarySortFilterState) => void;

/**
 * Stateful, framework-agnostic controller for SC-05 library sorting, filtering,
 * search (`/` shortcut), and value-badge column metadata (`L-04`).
 */
export class LibrarySortFilter {
  private state: LibrarySortFilterState;
  private readonly listeners = new Set<LibrarySortFilterListener>();

  constructor(options: LibrarySortFilterOptions = {}) {
    this.state = createInitialLibrarySortFilterState(options);
  }

  /** Return the current immutable sort/filter/search state snapshot. */
  getState(): LibrarySortFilterState {
    return this.state;
  }

  /** Subscribe to state transitions. Returns an unsubscribe function. */
  subscribe(listener: LibrarySortFilterListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private update(next: LibrarySortFilterState): LibrarySortFilterState {
    if (
      next.sortKey === this.state.sortKey &&
      next.sortDirection === this.state.sortDirection &&
      next.query === this.state.query &&
      next.searchOpen === this.state.searchOpen &&
      next.categories.length === this.state.categories.length &&
      next.categories.every((c, idx) => c === this.state.categories[idx]) &&
      next.badges.length === this.state.badges.length &&
      next.badges.every((b, idx) => b === this.state.badges[idx])
    ) {
      return this.state;
    }
    this.state = next;
    for (const listener of this.listeners) {
      listener(this.state);
    }
    return this.state;
  }

  /**
   * Select a sort key (`source`, `name`, `mass`, `size`), optionally specifying direction.
   * Selecting `source` resets sorting to the default SC-05 source-first order.
   */
  setSortKey(
    sortKey: LibrarySortKey,
    sortDirection?: LibrarySortDirection,
  ): LibrarySortFilterState {
    return this.update({
      ...this.state,
      sortKey,
      sortDirection: sortDirection ?? this.state.sortDirection,
    });
  }

  /** Change sort direction (`asc` / `desc`) used for `name`, `mass`, and `size`. */
  setSortDirection(sortDirection: LibrarySortDirection): LibrarySortFilterState {
    return this.update({
      ...this.state,
      sortDirection,
    });
  }

  /** Flip sort direction between `asc` and `desc`. */
  toggleSortDirection(): LibrarySortFilterState {
    return this.setSortDirection(this.state.sortDirection === "asc" ? "desc" : "asc");
  }

  /** Reset sorting back to the default `source` (`출처 먼저`) ascending state. */
  resetSort(): LibrarySortFilterState {
    return this.update({
      ...this.state,
      sortKey: "source",
      sortDirection: "asc",
    });
  }

  /** Toggle a category filter checkbox (OR within categories). */
  toggleCategory(category: PartCategory): LibrarySortFilterState {
    const exists = this.state.categories.includes(category);
    const categories = exists
      ? this.state.categories.filter((c) => c !== category)
      : [...this.state.categories, category];
    return this.update({
      ...this.state,
      categories,
    });
  }

  /** Replace active category filters. */
  setCategories(categories: readonly PartCategory[]): LibrarySortFilterState {
    return this.update({
      ...this.state,
      categories: dedupeCategories(categories),
    });
  }

  /** Toggle a value-badge filter checkbox (`cite`, `declared`, `default`, `estimate`). */
  toggleBadge(badge: FilterableBadge): LibrarySortFilterState {
    const exists = this.state.badges.includes(badge);
    const badges = exists
      ? this.state.badges.filter((b) => b !== badge)
      : [...this.state.badges, badge];
    return this.update({
      ...this.state,
      badges,
    });
  }

  /** Replace active badge filters. */
  setBadges(badges: readonly FilterableBadge[]): LibrarySortFilterState {
    return this.update({
      ...this.state,
      badges: dedupeBadges(badges),
    });
  }

  /**
   * Clear category and badge filters while keeping sort order and search text intact
   * (SC-05 S4: "해제: 팝오버의 해제, 또는 목록 맨 위 해제 줄. 정렬은 그대로 둡니다").
   */
  clearFilters(): LibrarySortFilterState {
    return this.update({
      ...this.state,
      categories: [],
      badges: [],
    });
  }

  /** Open the search input (SC-01 `/` shortcut, SC-05 S6). */
  openSearch(): LibrarySortFilterState {
    return this.update({
      ...this.state,
      searchOpen: true,
    });
  }

  /** Update search text (automatically opens search when non-empty). */
  setQuery(query: string): LibrarySortFilterState {
    return this.update({
      ...this.state,
      query,
      searchOpen: query.length > 0 ? true : this.state.searchOpen,
    });
  }

  /**
   * Clear search text and close the search field while keeping sort & filters unchanged
   * (SC-05 S6: "Esc는 검색어를 지우고 필드를 닫습니다. 정렬 · 필터는 그대로입니다").
   */
  closeSearch(): LibrarySortFilterState {
    return this.update({
      ...this.state,
      query: "",
      searchOpen: false,
    });
  }

  /**
   * Handle SC-01 / SC-05 library search keyboard shortcuts (`/` to open, `Esc` to close search).
   * Returns `true` when the key event was handled.
   */
  handleShortcutKey(key: string, options: { readonly inInput?: boolean } = {}): boolean {
    if (key === "/" && !options.inInput) {
      this.openSearch();
      return true;
    }
    if (key === "Escape" && (this.state.searchOpen || this.state.query.length > 0)) {
      this.closeSearch();
      return true;
    }
    return false;
  }

  /** Clear filters AND search text (used by empty-state recovery when only search caused 0 matches). */
  clearAllFiltersAndSearch(): LibrarySortFilterState {
    return this.update({
      ...this.state,
      categories: [],
      badges: [],
      query: "",
      searchOpen: false,
    });
  }

  /** Reset sort, filters, and search to default S1 state. */
  resetAll(): LibrarySortFilterState {
    return this.update(createInitialLibrarySortFilterState());
  }

  /**
   * Evaluate the given library entries (defaults to `BUILTIN_PART_LIBRARY_ENTRIES`)
   * and return a complete SC-05 view model.
   */
  evaluate(
    entries: readonly PartLibraryEntry[] = BUILTIN_PART_LIBRARY_ENTRIES,
  ): LibrarySortFilterResult {
    const sortedEntries = queryLibraryEntries(entries, this.state);
    const rows = buildDisplayRows(sortedEntries, this.state.sortKey, this.state.query);
    const groups = buildDisplayGroups(rows, this.state.sortKey);
    const columnHeader = buildColumnHeader(this.state.sortKey, this.state.badges);
    const sortLabels = buildSortButtonLabels(this.state.sortKey, this.state.sortDirection);
    const activeFilterCount = this.state.categories.length + this.state.badges.length;
    const hasActiveSearchOrFilter = activeFilterCount > 0 || this.state.query.trim().length > 0;
    const summaryBarText = buildSummaryBarText(this.state, rows.length);
    const emptyState = buildEmptyState(this.state, entries.length, rows.length);
    const screenReaderAnnouncement = buildScreenReaderAnnouncement(this.state, rows.length);

    return {
      state: this.state,
      totalCount: entries.length,
      matchCount: rows.length,
      rows,
      groups,
      columnHeader,
      sortButtonLabel: sortLabels.label,
      sortButtonAriaLabel: sortLabels.ariaLabel,
      activeFilterCount,
      filterButtonCountText: activeFilterCount > 0 ? `적용 ${activeFilterCount}` : "0",
      hasActiveSearchOrFilter,
      summaryBarText,
      screenReaderAnnouncement,
      emptyState,
    };
  }
}

export {
  BADGE_GROUP_LABELS,
  FILTERABLE_BADGES,
  FORBIDDEN_LIBRARY_PHRASES,
  PART_CATEGORIES,
  PART_CATEGORY_LABELS,
  SOURCE_FIRST_BADGE_ORDER,
};
