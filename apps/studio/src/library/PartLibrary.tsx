/**
 * Basic Part Library panel (`L-01a`, issue #179).
 *
 * Implements the SC-05 Basic Parts catalog panel (`design/briefs/sc-05.md`, `design/exports/sc-05/`):
 * - Searchable list of cited `PartDef` definitions grouped source-first (`인용 → 기본값 → …`)
 * - Category filter chips + combined Category/ValueBadge filter popover (`종류` + 4 `값 배지`)
 * - Material & density display with `@kinetra/ui` `ValueBadge` and provenance inspection popover
 * - Single-row accordion preview with 2D orthographic schematic (`PartSchematicPreview`),
 *   complementary specs/parameters, material selector, and explicit CC0-1.0 provenance
 * - HTML5 drag-and-drop to the 3D workbench viewport (`PART_LIBRARY_DRAG_MIME`, `LibraryPartPayload`)
 *   plus keyboard-accessible `"작업대에 추가"` secondary action (0 primary buttons in panel)
 */

import type { Badge, Material, PartDef, Source } from "@kinetra/schemas";
import { ValueBadge, VALUE_BADGE_LABELS } from "@kinetra/ui";
import type {
  DragEvent,
  KeyboardEvent,
  MouseEvent,
  ReactElement,
} from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  BUILTIN_MATERIAL_CATALOG,
  BUILTIN_PART_DEFS,
  FILTERABLE_BADGES,
  PART_CATEGORIES,
  PART_CATEGORY_LABELS,
  PART_LIBRARY_DRAG_MIME,
  buildPartDropPayload,
  buildPartLibraryEntry,
  filterAndSortPartEntries,
  findMaterialOption,
  formatLibraryNumber,
  groupPartEntriesByBadge,
  parsePartDropPayload,
  serializePartDropPayload,
  type AssetProvenanceRecord,
  type FilterableBadge,
  type PartCategory,
  type PartDropPayload,
  type PartLibraryEntry,
  type PartMaterialOption,
  type PartValueRow,
} from "./catalog.ts";
import { PartSchematicPreview, PartThumbnailSvg } from "./PartPreviewSvg.tsx";
import "./part-library.css";

export interface ProvenanceInspection {
  readonly partId: string;
  readonly partName: string;
  readonly label: string;
  readonly formattedValue: string;
  readonly displayUnit: string;
  readonly badge: Badge;
  readonly source: Source;
  readonly assetProvenance: AssetProvenanceRecord;
}

export interface PartLibraryProps {
  /** Custom `PartDef` list; defaults to the built-in cited engine library (`BUILTIN_PART_DEFS`). */
  readonly parts?: readonly PartDef[];
  /** Optional pre-built `PartLibraryEntry` list (overrides `parts` if provided). */
  readonly entries?: readonly PartLibraryEntry[];
  /** Available materials with cited densities; defaults to `BUILTIN_MATERIAL_CATALOG`. */
  readonly materials?: readonly PartMaterialOption[];
  /** Raw schema `Material[]` alternative (converted automatically if `materials` is omitted). */
  readonly rawMaterials?: readonly Material[];
  /** Panel title (default `"라이브러리"`). */
  readonly title?: string;
  /** Initial search query. */
  readonly initialQuery?: string;
  /** Initial active category filters. */
  readonly initialCategories?: readonly PartCategory[];
  /** Initial active badge filters. */
  readonly initialBadges?: readonly FilterableBadge[];
  /** Currently selected part ID (optional controlled/initial selection). */
  readonly initialSelectedPartId?: string | null;
  /** Optional collapse panel callback (renders header collapse button when provided). */
  readonly onCollapse?: () => void;
  /** Called when a user selects/focuses a part row. */
  readonly onSelectPart?: (entry: PartLibraryEntry | null) => void;
  /** Called when a user starts dragging a part row toward the viewport (`B-05b`). */
  readonly onDragStartPart?: (payload: PartDropPayload) => void;
  /** Called when dragging ends. */
  readonly onDragEndPart?: (payload: PartDropPayload) => void;
  /** Keyboard/button alternative to drag-and-drop (`작업대에 추가`). */
  readonly onAddToWorkbench?: (payload: PartDropPayload) => void;
  /** Optional hook when a `ValueBadge` provenance popover is opened. */
  readonly onInspectProvenance?: (inspection: ProvenanceInspection) => void;
}

/**
 * Helper for 3D viewport drop targets (`WorkbenchViewport` host): extract a validated
 * `PartDropPayload` from a DOM `DragEvent`'s `DataTransfer`.
 */
export function extractDroppedPartPayload(
  dataTransfer: DataTransfer | null | undefined,
): PartDropPayload | null {
  if (!dataTransfer) return null;
  const raw = dataTransfer.getData(PART_LIBRARY_DRAG_MIME);
  if (!raw) return null;
  return parsePartDropPayload(raw);
}

const BADGE_HONESTY_NOTES: Readonly<Record<Badge, string>> = {
  cite: "출처와 위치가 기록된 인용 값입니다.",
  default: "사용자가 정하지 않아 시스템이 넣은 값입니다. 이 설계에 맞는지 확인된 적이 없습니다.",
  declared: "판정은 이 선언만큼만 맞습니다.",
  estimate: "근사 추정 값입니다. 적용하거나 고치면 사용자 선언으로 바뀝니다.",
  sim: "엔진 계산으로 얻은 값입니다.",
};

function renderCheckSvg(): ReactElement {
  return (
    <svg className="kin-lib__icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M2.5 6.5l2.3 2.3 4.7-5" />
    </svg>
  );
}

function renderGripSvg(): ReactElement {
  return (
    <svg className="kin-lib__icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M4 2.5h.01M8 2.5h.01M4 6h.01M8 6h.01M4 9.5h.01M8 9.5h.01" />
    </svg>
  );
}

function renderSearchSvg(): ReactElement {
  return (
    <svg className="kin-lib__icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M8.5 5a3.5 3.5 0 1 1-7 0a3.5 3.5 0 1 1 7 0M7.6 7.6l2.9 2.9" />
    </svg>
  );
}

function renderFilterSvg(): ReactElement {
  return (
    <svg className="kin-lib__icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M1.5 2.5h9l-3.5 4v3l-2 1v-4z" />
    </svg>
  );
}

function renderCloseSvg(): ReactElement {
  return (
    <svg className="kin-lib__icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
    </svg>
  );
}

function renderPlusSvg(): ReactElement {
  return (
    <svg className="kin-lib__icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M6 2v8M2 6h8" />
    </svg>
  );
}

function renderCollapseSvg(): ReactElement {
  return (
    <svg className="kin-lib__icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M7.5 2.5L4 6l3.5 3.5" />
    </svg>
  );
}

export function PartLibrary({
  parts,
  entries: providedEntries,
  materials: providedMaterials,
  rawMaterials,
  title = "라이브러리",
  initialQuery = "",
  initialCategories = [],
  initialBadges = [],
  initialSelectedPartId = null,
  onCollapse,
  onSelectPart,
  onDragStartPart,
  onDragEndPart,
  onAddToWorkbench,
  onInspectProvenance,
}: PartLibraryProps): ReactElement {
  const materialCatalog = useMemo<readonly PartMaterialOption[]>(() => {
    if (providedMaterials) return providedMaterials;
    if (rawMaterials) {
      return rawMaterials.map((m) => ({
        id: m.id,
        name: m.name,
        shortName: m.name,
        densityKgM3: m.density.value,
        densityBadge: m.density.badge,
        densitySource: m.density.source,
        baseColorHex: null,
        material: m,
      }));
    }
    return BUILTIN_MATERIAL_CATALOG;
  }, [providedMaterials, rawMaterials]);

  const allEntries = useMemo<readonly PartLibraryEntry[]>(() => {
    if (providedEntries) return providedEntries;
    const sourceParts = parts ?? BUILTIN_PART_DEFS;
    return sourceParts.map((partDef) =>
      buildPartLibraryEntry(partDef, { materials: materialCatalog }),
    );
  }, [materialCatalog, parts, providedEntries]);

  const [query, setQuery] = useState<string>(initialQuery);
  const [selectedCategories, setSelectedCategories] = useState<readonly PartCategory[]>(
    initialCategories,
  );
  const [selectedBadges, setSelectedBadges] = useState<readonly FilterableBadge[]>(initialBadges);
  const [selectedPartId, setSelectedPartId] = useState<string | null>(initialSelectedPartId);
  const [expandedPartId, setExpandedPartId] = useState<string | null>(null);
  const [filterPopoverOpen, setFilterPopoverOpen] = useState<boolean>(false);
  const [provenancePopover, setProvenancePopover] = useState<ProvenanceInspection | null>(null);
  const [draggingPartId, setDraggingPartId] = useState<string | null>(null);
  const [materialOverrides, setMaterialOverrides] = useState<Readonly<Record<string, string>>>({});

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const visibleEntries = useMemo(
    () =>
      filterAndSortPartEntries(allEntries, {
        query,
        categories: selectedCategories,
        badges: selectedBadges,
      }),
    [allEntries, query, selectedCategories, selectedBadges],
  );

  const groupedEntries = useMemo(() => groupPartEntriesByBadge(visibleEntries), [visibleEntries]);

  const activeFilterCount = selectedCategories.length + selectedBadges.length;
  const hasSearchOrFilter = query.trim().length > 0 || activeFilterCount > 0;

  const toggleCategory = useCallback((cat: PartCategory): void => {
    setSelectedCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat],
    );
  }, []);

  const toggleBadge = useCallback((badge: FilterableBadge): void => {
    setSelectedBadges((prev) =>
      prev.includes(badge) ? prev.filter((b) => b !== badge) : [...prev, badge],
    );
  }, []);

  const resetAllFilters = useCallback((): void => {
    setQuery("");
    setSelectedCategories([]);
    setSelectedBadges([]);
  }, []);

  const clearFilterSelections = useCallback((): void => {
    setSelectedCategories([]);
    setSelectedBadges([]);
  }, []);

  const resolveMaterialForEntry = useCallback(
    (entry: PartLibraryEntry): PartMaterialOption | null => {
      if (!entry.usesMaterial) return null;
      const overrideId = materialOverrides[entry.id];
      if (overrideId) {
        return findMaterialOption(overrideId, materialCatalog) ?? entry.defaultMaterial;
      }
      return entry.defaultMaterial;
    },
    [materialCatalog, materialOverrides],
  );

  const handleRowActivate = useCallback(
    (entry: PartLibraryEntry): void => {
      setSelectedPartId(entry.id);
      setExpandedPartId((prev) => (prev === entry.id ? null : entry.id));
      onSelectPart?.(entry);
    },
    [onSelectPart],
  );

  const openProvenance = useCallback(
    (
      e: MouseEvent<HTMLButtonElement>,
      entry: PartLibraryEntry,
      row: Pick<PartValueRow, "label" | "formattedValue" | "displayUnit" | "badge" | "source">,
    ): void => {
      e.stopPropagation();
      setFilterPopoverOpen(false);
      const inspection: ProvenanceInspection = {
        partId: entry.id,
        partName: entry.displayName,
        label: row.label,
        formattedValue: row.formattedValue,
        displayUnit: row.displayUnit,
        badge: row.badge,
        source: row.source,
        assetProvenance: entry.assetProvenance,
      };
      setProvenancePopover((prev) =>
        prev && prev.partId === inspection.partId && prev.label === inspection.label
          ? null
          : inspection,
      );
      onInspectProvenance?.(inspection);
    },
    [onInspectProvenance],
  );

  const handleDragStart = useCallback(
    (e: DragEvent<HTMLDivElement>, entry: PartLibraryEntry): void => {
      const mat = resolveMaterialForEntry(entry);
      const payload = buildPartDropPayload(entry, mat?.id ?? null);
      if (e.dataTransfer) {
        e.dataTransfer.setData(PART_LIBRARY_DRAG_MIME, serializePartDropPayload(payload));
        e.dataTransfer.setData("text/plain", entry.id);
        e.dataTransfer.effectAllowed = "copy";
      }
      setDraggingPartId(entry.id);
      onDragStartPart?.(payload);
    },
    [onDragStartPart, resolveMaterialForEntry],
  );

  const handleDragEnd = useCallback(
    (entry: PartLibraryEntry): void => {
      const mat = resolveMaterialForEntry(entry);
      const payload = buildPartDropPayload(entry, mat?.id ?? null);
      setDraggingPartId(null);
      onDragEndPart?.(payload);
    },
    [onDragEndPart, resolveMaterialForEntry],
  );

  const handleAddClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>, entry: PartLibraryEntry): void => {
      e.stopPropagation();
      const mat = resolveMaterialForEntry(entry);
      const payload = buildPartDropPayload(entry, mat?.id ?? null);
      onAddToWorkbench?.(payload);
    },
    [onAddToWorkbench, resolveMaterialForEntry],
  );

  const handlePanelKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>): void => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT";

      if (e.key === "Escape") {
        if (provenancePopover) {
          e.preventDefault();
          setProvenancePopover(null);
          return;
        }
        if (filterPopoverOpen) {
          e.preventDefault();
          setFilterPopoverOpen(false);
          return;
        }
        if (expandedPartId !== null) {
          e.preventDefault();
          setExpandedPartId(null);
          return;
        }
        if (query.length > 0) {
          e.preventDefault();
          setQuery("");
          return;
        }
      }

      if (e.key === "/" && !isInput && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    },
    [expandedPartId, filterPopoverOpen, provenancePopover, query.length],
  );

  const handleListKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>): void => {
      if (visibleEntries.length === 0) return;

      const currentIdx = visibleEntries.findIndex((entry) => entry.id === selectedPartId);

      if (e.key === "ArrowDown") {
        e.preventDefault();
        const nextEntry = visibleEntries[(currentIdx + 1) % visibleEntries.length]!;
        setSelectedPartId(nextEntry.id);
        onSelectPart?.(nextEntry);
        rowRefs.current.get(nextEntry.id)?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const nextEntry =
          visibleEntries[(currentIdx - 1 + visibleEntries.length) % visibleEntries.length]!;
        setSelectedPartId(nextEntry.id);
        onSelectPart?.(nextEntry);
        rowRefs.current.get(nextEntry.id)?.focus();
      } else if (e.key === "Enter" && selectedPartId) {
        const target = e.target as HTMLElement | null;
        if (target?.tagName === "BUTTON" || target?.tagName === "SELECT") return;
        e.preventDefault();
        setExpandedPartId((prev) => (prev === selectedPartId ? null : selectedPartId));
      } else if (e.key === "ArrowRight" && selectedPartId) {
        const rowEl = rowRefs.current.get(selectedPartId);
        const badgeBtn = rowEl?.querySelector<HTMLButtonElement>(".kin-value-badge");
        if (badgeBtn) {
          e.preventDefault();
          badgeBtn.focus();
        }
      }
    },
    [onSelectPart, selectedPartId, visibleEntries],
  );

  const filterSummaryParts: string[] = [];
  if (query.trim().length > 0) filterSummaryParts.push(`"${query.trim()}"`);
  for (const cat of selectedCategories) filterSummaryParts.push(PART_CATEGORY_LABELS[cat]);
  for (const b of selectedBadges) filterSummaryParts.push(VALUE_BADGE_LABELS[b]);

  const badgeColLabel =
    selectedBadges.length > 0
      ? `배지 · ${selectedBadges.map((b) => VALUE_BADGE_LABELS[b]).join(", ")}`
      : "배지";

  return (
    <aside
      aria-label={title}
      className="kin-lib"
      data-part-library="1"
      data-part-count={visibleEntries.length}
      onKeyDown={handlePanelKeyDown}
    >
      <header className="kin-lib__header">
        <h2 className="kin-lib__title">{title}</h2>
        <div className="kin-lib__header-actions">
          {onCollapse && (
            <button
              type="button"
              className="kin-lib__icon-btn"
              data-ctl="패널 접기"
              aria-label="라이브러리 접기"
              aria-expanded="true"
              onClick={onCollapse}
            >
              {renderCollapseSvg()}
            </button>
          )}
        </div>
      </header>

      <div className="kin-lib__tools">
        <div className="kin-lib__tool-row">
          <div className="kin-lib__search">
            {renderSearchSvg()}
            <input
              ref={searchInputRef}
              type="search"
              className="kin-lib__search-input"
              data-ctl="부품 검색"
              aria-label="부품 검색"
              placeholder="부품 검색 (/)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query.length > 0 && (
              <button
                type="button"
                className="kin-lib__icon-btn kin-lib__icon-btn--sm"
                data-ctl="검색 지우기"
                aria-label="검색 지우기"
                onClick={() => setQuery("")}
              >
                {renderCloseSvg()}
              </button>
            )}
          </div>

          <button
            type="button"
            className={
              activeFilterCount > 0
                ? "kin-lib__filter-btn kin-lib__filter-btn--active"
                : "kin-lib__filter-btn"
            }
            data-ctl="필터 버튼"
            aria-haspopup="dialog"
            aria-expanded={filterPopoverOpen}
            aria-label={`필터, 적용 ${activeFilterCount}`}
            onClick={() => {
              setProvenancePopover(null);
              setFilterPopoverOpen((prev) => !prev);
            }}
          >
            {renderFilterSvg()}
            필터
            <span className="kin-lib__filter-count">
              {activeFilterCount > 0 ? `적용 ${activeFilterCount}` : "0"}
            </span>
          </button>
        </div>

        <div
          role="group"
          aria-label="부품 종류 필터"
          className="kin-lib__categories"
          data-ctl="종류 필터"
        >
          <button
            type="button"
            className="kin-lib__cat-chip"
            data-category-filter="all"
            aria-pressed={selectedCategories.length === 0}
            onClick={() => setSelectedCategories([])}
          >
            전체
          </button>
          {PART_CATEGORIES.map((cat) => {
            const active = selectedCategories.includes(cat);
            return (
              <button
                key={cat}
                type="button"
                className="kin-lib__cat-chip"
                data-category-filter={cat}
                aria-pressed={active}
                onClick={() => toggleCategory(cat)}
              >
                {PART_CATEGORY_LABELS[cat]}
              </button>
            );
          })}
        </div>
      </div>

      {hasSearchOrFilter && (
        <div
          className="kin-lib__filter-bar"
          role="status"
          aria-live="polite"
          data-part-filter-status="1"
        >
          <span className="kin-lib__filter-bar-text">
            {filterSummaryParts.join(" · ")} · 결과 {visibleEntries.length}개
          </span>
          {visibleEntries.length > 0 && (
            <button
              type="button"
              className="kin-lib__btn kin-lib__btn--sm"
              data-ctl="필터 해제 줄"
              onClick={resetAllFilters}
            >
              해제
            </button>
          )}
        </div>
      )}

      <div className="kin-lib__col-head" aria-hidden="true">
        <span>부품 · 값</span>
        <span
          className={
            selectedBadges.length > 0
              ? "kin-lib__col-badge kin-lib__col-badge--filtered"
              : "kin-lib__col-badge"
          }
        >
          {badgeColLabel}
        </span>
      </div>

      <div
        role="grid"
        aria-label={`기본 부품 목록, ${visibleEntries.length}개, 출처 먼저 정렬`}
        tabIndex={0}
        data-ctl="부품 목록"
        className="kin-lib__list"
        onKeyDown={handleListKeyDown}
      >
        {visibleEntries.length === 0 ? (
          <div className="kin-lib__empty" data-part-empty="1">
            <h3 className="kin-lib__empty-title">조건에 맞는 부품이 없습니다</h3>
            <p className="kin-lib__empty-desc">
              검색어와 선택한 종류·배지 조건을 모두 만족하는 부품이 없습니다.
            </p>
            <button
              type="button"
              className="kin-lib__btn"
              data-ctl="빈 결과: 필터 해제"
              onClick={resetAllFilters}
            >
              필터 해제
            </button>
          </div>
        ) : (
          groupedEntries.map((group) => (
            <div key={group.key} data-part-group={group.key}>
              <div className="kin-lib__group-head" role="presentation">
                {group.label}
              </div>
              {group.entries.map((entry) => {
                const isSelected = selectedPartId === entry.id;
                const isExpanded = expandedPartId === entry.id;
                const isDragging = draggingPartId === entry.id;
                const activeMaterial = resolveMaterialForEntry(entry);

                const rowClasses = [
                  "kin-lib__row",
                  isSelected ? "kin-lib__row--selected" : "",
                  isExpanded ? "kin-lib__row--expanded" : "",
                  isDragging ? "kin-lib__row--dragging" : "",
                ]
                  .filter(Boolean)
                  .join(" ");

                const detailRows = entry.detailValues.filter((row) =>
                  row.kind === "material_density" ? false : true,
                );

                return (
                  <div
                    key={entry.id}
                    ref={(el) => {
                      if (el) {
                        rowRefs.current.set(entry.id, el);
                      } else {
                        rowRefs.current.delete(entry.id);
                      }
                    }}
                    role="row"
                    tabIndex={isSelected ? 0 : -1}
                    aria-selected={isSelected}
                    aria-expanded={isExpanded}
                    draggable
                    data-part-row={entry.id}
                    data-part-category={entry.category}
                    data-part-badge={entry.headlineValue?.badge ?? "none"}
                    className={rowClasses}
                    onClick={() => handleRowActivate(entry)}
                    onDragStart={(e) => handleDragStart(e, entry)}
                    onDragEnd={() => handleDragEnd(entry)}
                  >
                    <span className="kin-lib__grip" aria-hidden="true">
                      {renderGripSvg()}
                    </span>

                    <PartThumbnailSvg partDef={entry.partDef} category={entry.category} />

                    <div className="kin-lib__row-body">
                      <div className="kin-lib__row-l1" role="gridcell">
                        <span className="kin-lib__name">{entry.displayName}</span>
                        <span className="kin-lib__kind">{entry.categoryLabel}</span>
                      </div>

                      <div className="kin-lib__row-l2">
                        {entry.headlineValue ? (
                          <>
                            <span className="kin-lib__val-label">{entry.headlineValue.label}</span>
                            <span className="kin-lib__num">
                              {entry.headlineValue.formattedValue}
                              {entry.headlineValue.displayUnit === "–" ? (
                                <span className="kin-lib__unit" aria-label="무차원">
                                  {" "}
                                  –
                                </span>
                              ) : (
                                <span className="kin-lib__unit">
                                  {" "}
                                  {entry.headlineValue.displayUnit}
                                </span>
                              )}
                            </span>
                            <span className="kin-lib__badge-col" role="gridcell">
                              <ValueBadge
                                kind={entry.headlineValue.badge}
                                data-ctl="값 배지 열"
                                aria-expanded={
                                  provenancePopover?.partId === entry.id &&
                                  provenancePopover.label === entry.headlineValue.label
                                }
                                aria-label={`${VALUE_BADGE_LABELS[entry.headlineValue.badge]}. ${entry.displayName} ${entry.headlineValue.label} 출처 열기`}
                                onClick={(e) => openProvenance(e, entry, entry.headlineValue!)}
                              />
                            </span>
                          </>
                        ) : (
                          <span className="kin-lib__nodef">정의 없음</span>
                        )}
                      </div>

                      {activeMaterial && (
                        <div className="kin-lib__mat-row" data-part-material-row={entry.id}>
                          <span className="kin-lib__mat-name">{activeMaterial.shortName}</span>
                          <span className="kin-lib__num">
                            {formatLibraryNumber(activeMaterial.densityKgM3)}
                            <span className="kin-lib__unit"> kg/m³</span>
                          </span>
                          <span className="kin-lib__badge-col">
                            <ValueBadge
                              kind={activeMaterial.densityBadge}
                              aria-expanded={
                                provenancePopover?.partId === entry.id &&
                                provenancePopover.label === `밀도 (${activeMaterial.shortName})`
                              }
                              aria-label={`${VALUE_BADGE_LABELS[activeMaterial.densityBadge]}. ${activeMaterial.shortName} 밀도 출처 열기`}
                              onClick={(e) =>
                                openProvenance(e, entry, {
                                  label: `밀도 (${activeMaterial.shortName})`,
                                  formattedValue: formatLibraryNumber(activeMaterial.densityKgM3),
                                  displayUnit: "kg/m³",
                                  badge: activeMaterial.densityBadge,
                                  source: activeMaterial.densitySource,
                                })
                              }
                            />
                          </span>
                        </div>
                      )}
                    </div>

                    {isExpanded && (
                      <div
                        className="kin-lib__detail"
                        data-transient="1"
                        data-part-detail={entry.id}
                        role="gridcell"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="kin-lib__schematic">
                          <PartSchematicPreview
                            partDef={entry.partDef}
                            category={entry.category}
                            displayName={entry.displayName}
                          />
                          {entry.longestSideM !== null && entry.shapeBadge && (
                            <div className="kin-lib__schematic-dim-label">
                              <span className="kin-lib__val-label">최대 치수</span>
                              <span className="kin-lib__num">
                                {formatLibraryNumber(entry.longestSideM)}
                                <span className="kin-lib__unit"> m</span>
                              </span>
                              <ValueBadge
                                kind={entry.shapeBadge}
                                aria-label={`${VALUE_BADGE_LABELS[entry.shapeBadge]}. ${entry.displayName} 형상 치수 출처 열기`}
                                onClick={(e) =>
                                  openProvenance(e, entry, {
                                    label: "최대 치수",
                                    formattedValue: formatLibraryNumber(entry.longestSideM!),
                                    displayUnit: "m",
                                    badge: entry.shapeBadge!,
                                    source: entry.partDef.shape!.source,
                                  })
                                }
                              />
                            </div>
                          )}
                        </div>

                        {detailRows.length > 0 && (
                          <div className="kin-lib__specs">
                            {detailRows.map((row) => (
                              <div key={row.id} className="kin-lib__spec-row">
                                <span className="kin-lib__spec-key">{row.label}</span>
                                <span className="kin-lib__num">
                                  {row.formattedValue}
                                  <span className="kin-lib__unit"> {row.displayUnit}</span>
                                </span>
                                <span className="kin-lib__badge-col">
                                  <ValueBadge
                                    kind={row.badge}
                                    aria-label={`${VALUE_BADGE_LABELS[row.badge]}. ${entry.displayName} ${row.label} 출처 열기`}
                                    onClick={(e) => openProvenance(e, entry, row)}
                                  />
                                </span>
                              </div>
                            ))}
                          </div>
                        )}

                        {entry.usesMaterial && materialCatalog.length > 0 && (
                          <div className="kin-lib__material-picker">
                            <label
                              className="kin-lib__material-label"
                              htmlFor={`kin-lib-mat-${entry.id}`}
                            >
                              배치 재료 (질량 = 부피 × 밀도)
                            </label>
                            <select
                              id={`kin-lib-mat-${entry.id}`}
                              className="kin-lib__material-select"
                              data-part-material-select={entry.id}
                              value={activeMaterial?.id ?? ""}
                              onChange={(e) =>
                                setMaterialOverrides((prev) => ({
                                  ...prev,
                                  [entry.id]: e.target.value,
                                }))
                              }
                            >
                              {materialCatalog.map((mat) => (
                                <option key={mat.id} value={mat.id}>
                                  {mat.shortName} ({formatLibraryNumber(mat.densityKgM3)} kg/m³)
                                </option>
                              ))}
                            </select>
                          </div>
                        )}

                        <div className="kin-lib__provenance" data-part-provenance={entry.id}>
                          <div>
                            사양 출처{" "}
                            <span className="kin-lib__provenance-strong">
                              {entry.primarySource.ref}
                            </span>
                            {entry.primarySource.locator ? ` (${entry.primarySource.locator})` : ""}
                          </div>
                          <div className="kin-lib__cc0-row">
                            <span
                              className="kin-lib__license-pill"
                              data-part-license={entry.assetProvenance.license}
                            >
                              {entry.assetProvenance.license}
                            </span>
                            <span>{entry.assetProvenance.attribution}</span>
                          </div>
                          <div>
                            원장/정의 <span className="kin-lib__mono">{entry.id}.json</span> · 스냅{" "}
                            <span className="kin-lib__mono">{entry.snapPointCount}</span>개
                          </div>
                        </div>

                        <div className="kin-lib__detail-actions">
                          <button
                            type="button"
                            className="kin-lib__btn kin-lib__btn--sm"
                            data-ctl="작업대에 추가"
                            data-part-add={entry.id}
                            onClick={(e) => handleAddClick(e, entry)}
                          >
                            {renderPlusSvg()}
                            작업대에 추가
                          </button>
                          <span className="kin-lib__drag-hint">
                            뷰포트로 끌어 놓을 수 있습니다
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      <footer className="kin-lib__footer">
        <span className="kin-lib__footer-item">
          <kbd className="kin-lib__kbd">/</kbd>부품 검색
        </span>
        <span className="kin-lib__footer-item">
          <kbd className="kin-lib__kbd">Enter</kbd>펼침
        </span>
        <span className="kin-lib__footer-item">
          <kbd className="kin-lib__kbd">→</kbd>배지
        </span>
      </footer>

      {filterPopoverOpen && (
        <div
          className="kin-lib__popover"
          role="dialog"
          aria-label="필터"
          data-transient="1"
          data-part-filter-popover="1"
        >
          <div className="kin-lib__popover-head">
            <h3 className="kin-lib__popover-title">필터</h3>
            <button
              type="button"
              className="kin-lib__btn kin-lib__btn--sm"
              data-ctl="필터 해제"
              onClick={clearFilterSelections}
            >
              해제
            </button>
          </div>

          <div className="kin-lib__popover-section">종류</div>
          <div role="group" aria-label="종류" className="kin-lib__check-grid">
            {PART_CATEGORIES.map((cat) => {
              const checked = selectedCategories.includes(cat);
              return (
                <button
                  key={cat}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  className="kin-lib__check"
                  data-filter-category={cat}
                  onClick={() => toggleCategory(cat)}
                >
                  <span className="kin-lib__check-box">{checked ? renderCheckSvg() : null}</span>
                  {PART_CATEGORY_LABELS[cat]}
                </button>
              );
            })}
          </div>

          <div className="kin-lib__popover-section">값 배지</div>
          <div role="group" aria-label="값 배지" className="kin-lib__check-col">
            {FILTERABLE_BADGES.map((badge) => {
              const checked = selectedBadges.includes(badge);
              return (
                <button
                  key={badge}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  className="kin-lib__check"
                  data-filter-badge={badge}
                  onClick={() => toggleBadge(badge)}
                >
                  <span className="kin-lib__check-box">{checked ? renderCheckSvg() : null}</span>
                  <span>{VALUE_BADGE_LABELS[badge]}</span>
                </button>
              );
            })}
          </div>

          <p className="kin-lib__popover-note">
            시뮬 값은 선택지가 없습니다. 배지 필터를 켜면 배지가 없는 정의 없음 줄은 빠집니다.
          </p>
        </div>
      )}

      {provenancePopover && (
        <div
          className="kin-lib__popover"
          role="dialog"
          aria-label={`${VALUE_BADGE_LABELS[provenancePopover.badge]} 근거`}
          data-transient="1"
          data-part-provenance-popover="1"
        >
          <div className="kin-lib__popover-head">
            <h3 className="kin-lib__popover-title">근거 · {provenancePopover.label}</h3>
            <button
              type="button"
              className="kin-lib__icon-btn kin-lib__icon-btn--sm"
              aria-label="근거 닫기"
              data-ctl="근거 닫기"
              onClick={() => setProvenancePopover(null)}
            >
              {renderCloseSvg()}
            </button>
          </div>

          <div className="kin-lib__popover-row">
            <span className="kin-lib__popover-key">값</span>
            <span className="kin-lib__popover-val">
              <span className="kin-lib__num">
                {provenancePopover.formattedValue}
                <span className="kin-lib__unit"> {provenancePopover.displayUnit}</span>
              </span>{" "}
              <ValueBadge
                kind={provenancePopover.badge}
                aria-label={`${VALUE_BADGE_LABELS[provenancePopover.badge]} 배지`}
              />
            </span>
          </div>

          <div className="kin-lib__popover-row">
            <span className="kin-lib__popover-key">출처</span>
            <span className="kin-lib__popover-val">{provenancePopover.source.ref}</span>
          </div>

          {provenancePopover.source.locator && (
            <div className="kin-lib__popover-row">
              <span className="kin-lib__popover-key">위치</span>
              <span className="kin-lib__popover-val">{provenancePopover.source.locator}</span>
            </div>
          )}

          {provenancePopover.source.url && (
            <div className="kin-lib__popover-row">
              <span className="kin-lib__popover-key">링크</span>
              <span className="kin-lib__popover-val">
                <a
                  href={provenancePopover.source.url}
                  target="_blank"
                  rel="noreferrer"
                  className="kin-lib__popover-link"
                >
                  {provenancePopover.source.url}
                </a>
              </span>
            </div>
          )}

          <div className="kin-lib__popover-row">
            <span className="kin-lib__popover-key">라이선스</span>
            <span className="kin-lib__popover-val">
              {provenancePopover.source.license ?? provenancePopover.assetProvenance.license}
            </span>
          </div>

          {provenancePopover.source.declared_by && (
            <div className="kin-lib__popover-row">
              <span className="kin-lib__popover-key">선언자</span>
              <span className="kin-lib__popover-val">{provenancePopover.source.declared_by}</span>
            </div>
          )}

          {provenancePopover.source.declared_at && (
            <div className="kin-lib__popover-row">
              <span className="kin-lib__popover-key">선언 시각</span>
              <span className="kin-lib__popover-val">{provenancePopover.source.declared_at}</span>
            </div>
          )}

          <p className="kin-lib__popover-note">
            {BADGE_HONESTY_NOTES[provenancePopover.badge]}
          </p>
        </div>
      )}
    </aside>
  );
}
