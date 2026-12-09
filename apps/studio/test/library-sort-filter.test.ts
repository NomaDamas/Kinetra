import type { Badge, PartDef } from "@kinetra/schemas";
import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_PART_LIBRARY_ENTRIES,
  FORBIDDEN_LIBRARY_PHRASES,
  buildPartLibraryEntry,
  type PartLibraryEntry,
} from "../src/library/catalog.ts";
import {
  FILTERABLE_BADGES,
  LIBRARY_SORT_DIRECTIONS,
  LIBRARY_SORT_KEYS,
  LibrarySortFilter,
  PART_CATEGORIES,
  SIM_BADGE_FILTER_NOTICE,
  SOURCE_FIRST_BADGE_ORDER,
  UNDEFINED_VALUE_LABEL,
  UNSORTABLE_GROUP_LABEL,
  compareLibraryEntries,
  createInitialLibrarySortFilterState,
  findNameHighlightSpan,
  getBadgedMassValue,
  getBadgedSizeValue,
  getDisplayValueForSort,
  hasValidBadgeProvenance,
  matchesBadgeFilterForSort,
  queryLibraryEntries,
} from "../src/library/sort-filter.ts";

const DECLARED_SOURCE = {
  ref: "L-04 test fixture: founder-declared custom part",
  declared_by: "founder",
  declared_at: "2026-12-09T00:00:00Z",
} as const;

const SIM_SOURCE = {
  ref: "L-04 test fixture: analytic assembly mass sum",
} as const;

const IDENTITY_QUAT = { x: 0, y: 0, z: 0, w: 1 } as const;

function makeCustomPart(params: {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string;
  readonly role?: PartDef["role"];
  readonly massKg?: number;
  readonly massBadge?: Badge;
  readonly massSourceRef?: string;
  readonly sizeM?: number;
  readonly sizeBadge?: Badge;
  readonly sizeSourceRef?: string;
}): PartLibraryEntry {
  const specs: NonNullable<PartDef["specs"]> = [];
  if (params.massKg !== undefined) {
    specs.push({
      name: "mass",
      value: params.massKg,
      unit: "kg",
      badge: (params.massBadge ?? "declared") as Badge,
      source:
        params.massBadge === "declared"
          ? { ...DECLARED_SOURCE, ref: params.massSourceRef ?? DECLARED_SOURCE.ref }
          : { ref: params.massSourceRef ?? "L-04 test fixture spec source" },
    });
  }

  const shape: PartDef["shape"] =
    params.sizeM !== undefined
      ? {
          badge: (params.sizeBadge ?? "declared") as Badge,
          source:
            params.sizeBadge === "declared"
              ? { ...DECLARED_SOURCE, ref: params.sizeSourceRef ?? DECLARED_SOURCE.ref }
              : { ref: params.sizeSourceRef ?? "L-04 test fixture shape source" },
          components: [
            {
              id: "box",
              operation: "add",
              position: {
                x: { offset: 0, terms: [] },
                y: { offset: 0, terms: [] },
                z: { offset: 0, terms: [] },
              },
              orientation: IDENTITY_QUAT,
              primitive: {
                kind: "box",
                size_x: { offset: params.sizeM, terms: [] },
                size_y: { offset: params.sizeM * 0.5, terms: [] },
                size_z: { offset: params.sizeM * 0.25, terms: [] },
              },
            },
          ],
        }
      : undefined;

  const partDef: PartDef = {
    id: params.id,
    name: params.name,
    role: params.role,
    specs,
    parameters: [],
    snap_points: [],
    shape,
  };

  return buildPartLibraryEntry(partDef, {
    displayName: params.displayName ?? params.name,
  });
}

describe("L-04 LibrarySortFilter — default source-first ordering & provenance rules", () => {
  it("defaults to source-first ordering (cite before default/declared/sim/estimate) with grouped headers", () => {
    const controller = new LibrarySortFilter();
    const result = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);

    expect(result.state).toEqual(createInitialLibrarySortFilterState());
    expect(result.sortButtonLabel).toBe("출처 먼저");
    expect(result.sortButtonAriaLabel).toBe("정렬: 출처 먼저");
    expect(result.activeFilterCount).toBe(0);
    expect(result.filterButtonCountText).toBe("0");
    expect(result.columnHeader).toEqual({
      valueColumnLabel: "부품 · 값",
      badgeColumnLabel: "배지",
      badgeFilterHighlighted: false,
    });
    expect(result.totalCount).toBe(BUILTIN_PART_LIBRARY_ENTRIES.length);
    expect(result.matchCount).toBe(BUILTIN_PART_LIBRARY_ENTRIES.length);

    // First group MUST be cited (`인용`), and ranks must be monotonically non-decreasing.
    expect(result.groups[0]?.badge).toBe("cite");
    expect(result.groups[0]?.label).toBe("인용");
    let prevRank = -1;
    for (const row of result.rows) {
      expect(row.displayValue).not.toBeNull();
      const rank = SOURCE_FIRST_BADGE_ORDER[row.displayValue!.badge];
      expect(rank).toBeGreaterThanOrEqual(prevRank);
      prevRank = rank;
    }

    // Verify all 5 badges follow canonical SC-05 source-first order, with undefined last.
    const mixed: readonly PartLibraryEntry[] = [
      makeCustomPart({ id: "p-undef", name: "고정 결합" }),
      makeCustomPart({ id: "p-est", name: "추정 부품", massKg: 0.4, massBadge: "estimate" }),
      makeCustomPart({
        id: "p-sim",
        name: "시뮬 조립체",
        massKg: 1.3,
        massBadge: "sim",
        massSourceRef: SIM_SOURCE.ref,
      }),
      makeCustomPart({ id: "p-decl", name: "선언 부품", massKg: 0.9, massBadge: "declared" }),
      makeCustomPart({ id: "p-def", name: "기본 부품", massKg: 0.5, massBadge: "default" }),
      makeCustomPart({
        id: "p-cite",
        name: "인용 부품",
        massKg: 0.3,
        massBadge: "cite",
        massSourceRef: "Datasheet Table 1",
      }),
    ];

    const mixedResult = controller.evaluate(mixed);
    expect(mixedResult.rows.map((r) => r.entry.id)).toEqual([
      "p-cite",
      "p-def",
      "p-decl",
      "p-sim",
      "p-est",
      "p-undef",
    ]);
    expect(mixedResult.groups.map((g) => g.label)).toEqual([
      "인용",
      "기본값",
      "사용자 선언",
      "시뮬",
      "추정",
      UNSORTABLE_GROUP_LABEL,
    ]);
    const lastRow = mixedResult.rows[mixedResult.rows.length - 1]!;
    expect(lastRow.displayValue).toBeNull();
    expect(lastRow.missingValueLabel).toBe(UNDEFINED_VALUE_LABEL);
    expect(lastRow.isSortable).toBe(false);
  });

  it("rejects unbadged or missing-source fields so unbadged values are never used for sorting", () => {
    expect(hasValidBadgeProvenance("cite", { ref: "datasheet" })).toBe(true);
    expect(hasValidBadgeProvenance("declared", DECLARED_SOURCE)).toBe(true);
    expect(hasValidBadgeProvenance(undefined, { ref: "x" })).toBe(false);
    expect(hasValidBadgeProvenance("unknown", { ref: "x" })).toBe(false);
    expect(hasValidBadgeProvenance("cite", { ref: "   " })).toBe(false);
    expect(hasValidBadgeProvenance("cite", null)).toBe(false);

    // Construct an entry whose mass spec has an empty source ref & invalid badge (simulating corrupt/unbadged input)
    const badMassPart: PartDef = {
      id: "unbadged-mass",
      name: "무배지 부품",
      specs: [
        {
          name: "mass",
          value: 0.01,
          unit: "kg",
          badge: "" as unknown as Badge,
          source: { ref: "" },
        },
      ],
      shape: {
        badge: "" as unknown as Badge,
        source: { ref: "" },
        components: [
          {
            id: "b",
            operation: "add",
            position: {
              x: { offset: 0, terms: [] },
              y: { offset: 0, terms: [] },
              z: { offset: 0, terms: [] },
            },
            orientation: IDENTITY_QUAT,
            primitive: {
              kind: "box",
              size_x: { offset: 0.05, terms: [] },
              size_y: { offset: 0.05, terms: [] },
              size_z: { offset: 0.05, terms: [] },
            },
          },
        ],
      },
    };
    const badEntry = buildPartLibraryEntry(badMassPart, { displayName: "무배지 부품" });
    const validEntry = makeCustomPart({
      id: "valid-part",
      name: "정상 부품",
      massKg: 2.5,
      massBadge: "declared",
      sizeM: 0.8,
      sizeBadge: "declared",
    });

    expect(getBadgedMassValue(badEntry)).toBeNull();
    expect(getBadgedSizeValue(badEntry)).toBeNull();

    const massAsc = queryLibraryEntries([badEntry, validEntry], {
      sortKey: "mass",
      sortDirection: "asc",
      categories: [],
      badges: [],
      query: "",
    });
    expect(massAsc.map((e) => e.id)).toEqual(["valid-part", "unbadged-mass"]);

    const massDesc = queryLibraryEntries([badEntry, validEntry], {
      sortKey: "mass",
      sortDirection: "desc",
      categories: [],
      badges: [],
      query: "",
    });
    expect(massDesc.map((e) => e.id)).toEqual(["valid-part", "unbadged-mass"]);

    const sizeAsc = queryLibraryEntries([badEntry, validEntry], {
      sortKey: "size",
      sortDirection: "asc",
      categories: [],
      badges: [],
      query: "",
    });
    expect(sizeAsc.map((e) => e.id)).toEqual(["valid-part", "unbadged-mass"]);
  });
});

describe("L-04 LibrarySortFilter — 3 sort modes (name, mass, size) & directions", () => {
  it("sorts by name (Korean collation asc & desc), keeping mass-less rows in alphabetical order (SC-05 S3b)", () => {
    const controller = new LibrarySortFilter();
    controller.setSortKey("name", "asc");
    const asc = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);

    expect(asc.sortButtonLabel).toBe("이름 · 오름");
    expect(asc.sortButtonAriaLabel).toBe("정렬: 이름, 오름차순");
    expect(asc.columnHeader.valueColumnLabel).toBe("부품 · 질량");
    expect(asc.groups).toHaveLength(1);
    expect(asc.screenReaderAnnouncement).toBe(
      `이름 오름차순으로 정렬했습니다. ${BUILTIN_PART_LIBRARY_ENTRIES.length}개`,
    );

    const ascNames = asc.rows.map((r) => r.entry.displayName);
    const expectedAsc = [...ascNames].sort((a, b) => a.localeCompare(b, "ko"));
    expect(ascNames).toEqual(expectedAsc);

    // Material-based part (`I-빔`) has no PartDef mass -> displays `정의 없음`, stays in name order
    const beamRow = asc.rows.find((r) => r.entry.id === "beam")!;
    expect(beamRow.displayValue).toBeNull();
    expect(beamRow.missingValueLabel).toBe(UNDEFINED_VALUE_LABEL);
    expect(beamRow.isSortable).toBe(true);

    // Descending flips the alphabetical order
    controller.setSortDirection("desc");
    const desc = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    expect(desc.sortButtonLabel).toBe("이름 · 내림");
    expect(desc.rows.map((r) => r.entry.id)).toEqual([...asc.rows].reverse().map((r) => r.entry.id));
  });

  it("sorts by mass (asc & desc) using verbatim PartDef mass fields and trails undefined-mass rows last (SC-05 S3c)", () => {
    const controller = new LibrarySortFilter();
    controller.setSortKey("mass", "asc");
    const asc = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);

    expect(asc.sortButtonLabel).toBe("질량 · 오름");
    expect(asc.columnHeader.valueColumnLabel).toBe("부품 · 질량");

    const sortableAsc = asc.rows.filter((r) => r.isSortable);
    const unsortableAsc = asc.rows.filter((r) => !r.isSortable);
    expect(sortableAsc.length).toBeGreaterThan(0);
    expect(unsortableAsc.length).toBeGreaterThan(0);

    // All sortable rows precede all unsortable rows
    expect(asc.rows.slice(0, sortableAsc.length)).toEqual(sortableAsc);
    expect(asc.rows.slice(sortableAsc.length)).toEqual(unsortableAsc);

    // Groups cleanly separate sorted values from trailing `값 없음 · 정렬 대상 아님`
    expect(asc.groups.map((g) => g.label)).toEqual(["질량", UNSORTABLE_GROUP_LABEL]);
    expect(asc.groups[1]?.unsortable).toBe(true);

    // Values are strictly non-decreasing and match raw PartDef fields with valid badges
    for (let i = 1; i < sortableAsc.length; i += 1) {
      expect(sortableAsc[i]!.displayValue!.value).toBeGreaterThanOrEqual(
        sortableAsc[i - 1]!.displayValue!.value,
      );
    }
    for (const row of sortableAsc) {
      expect(row.displayValue?.unit).toBe("kg");
      expect(hasValidBadgeProvenance(row.displayValue?.badge, row.displayValue?.source)).toBe(true);
    }
    for (const row of unsortableAsc) {
      expect(row.displayValue).toBeNull();
      expect(row.missingValueLabel).toBe(UNDEFINED_VALUE_LABEL);
    }

    // Lightest built-in PartDef with mass is spring-damper (0.000673 kg, estimate), heaviest is ballast-weight (2 kg, default)
    expect(sortableAsc[0]?.entry.id).toBe("spring-damper-lee-lc032b08");
    expect(sortableAsc[sortableAsc.length - 1]?.entry.id).toBe("ballast-weight");

    // Descending: heaviest first, YET unsortable rows STILL trail at the very end!
    controller.toggleSortDirection();
    const desc = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    expect(desc.sortButtonLabel).toBe("질량 · 내림");
    const sortableDesc = desc.rows.filter((r) => r.isSortable);
    const unsortableDesc = desc.rows.filter((r) => !r.isSortable);
    expect(desc.rows.slice(0, sortableDesc.length)).toEqual(sortableDesc);
    expect(desc.rows.slice(sortableDesc.length)).toEqual(unsortableDesc);
    expect(sortableDesc[0]?.entry.id).toBe("ballast-weight");
    expect(sortableDesc[sortableDesc.length - 1]?.entry.id).toBe("spring-damper-lee-lc032b08");
  });

  it("sorts by size (longest bounding-box side [m], asc & desc) and trails shapeless rows last (SC-05 S3d)", () => {
    const shapeless = makeCustomPart({
      id: "fixed-joint-no-shape",
      name: "고정 결합",
      massKg: 0.1,
      massBadge: "default",
    });
    const entries = [...BUILTIN_PART_LIBRARY_ENTRIES, shapeless];

    const controller = new LibrarySortFilter();
    controller.setSortKey("size", "desc");
    const desc = controller.evaluate(entries);

    expect(desc.sortButtonLabel).toBe("크기 · 내림");
    expect(desc.columnHeader.valueColumnLabel).toBe("부품 · 크기(가장 긴 변)");

    const sortableDesc = desc.rows.filter((r) => r.isSortable);
    const unsortableDesc = desc.rows.filter((r) => !r.isSortable);
    expect(unsortableDesc.map((r) => r.entry.id)).toEqual(["fixed-joint-no-shape"]);
    expect(desc.rows[desc.rows.length - 1]?.entry.id).toBe("fixed-joint-no-shape");
    expect(desc.rows[desc.rows.length - 1]?.missingValueLabel).toBe(UNDEFINED_VALUE_LABEL);
    expect(desc.groups[desc.groups.length - 1]?.label).toBe(UNSORTABLE_GROUP_LABEL);

    // Values are strictly non-increasing and carry shape badge + m unit
    for (let i = 1; i < sortableDesc.length; i += 1) {
      expect(sortableDesc[i]!.displayValue!.value).toBeLessThanOrEqual(
        sortableDesc[i - 1]!.displayValue!.value,
      );
    }
    for (const row of sortableDesc) {
      expect(row.displayValue?.unit).toBe("m");
      expect(row.displayValue?.fieldOrigin).toBe("shape");
      expect(row.displayValue?.badge).toBe(row.entry.partDef.shape?.badge);
    }

    // Largest built-in part is beam (0.5 m)
    expect(sortableDesc[0]?.entry.id).toBe("beam");

    // Ascending still keeps shapeless entry at the end
    controller.setSortDirection("asc");
    const asc = controller.evaluate(entries);
    expect(asc.rows[asc.rows.length - 1]?.entry.id).toBe("fixed-joint-no-shape");
    expect(asc.rows[0]?.entry.id).toBe("spring-damper-lee-lc032b08");
  });

  it("breaks numeric ties deterministically by source-first badge order then Korean name", () => {
    const tieDefault = makeCustomPart({
      id: "tie-default",
      name: "가 부품",
      massKg: 1.0,
      massBadge: "default",
    });
    const tieCite = makeCustomPart({
      id: "tie-cite",
      name: "하 부품",
      massKg: 1.0,
      massBadge: "cite",
      massSourceRef: "Datasheet",
    });
    expect(compareLibraryEntries(tieCite, tieDefault, "mass", "asc")).toBeLessThan(0);
    expect(compareLibraryEntries(tieCite, tieDefault, "mass", "desc")).toBeLessThan(0);
  });
});

describe("L-04 LibrarySortFilter — category & 4-badge filtering (SC-05 S4/S5)", () => {
  it("filters by categories (OR within categories) and badges (OR within badges), AND across groups", () => {
    const controller = new LibrarySortFilter();

    // Category structure + badge default (mirrors SC-05 S4a/S4b)
    controller.toggleCategory("structure");
    controller.toggleBadge("default");
    const s4 = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);

    expect(s4.activeFilterCount).toBe(2);
    expect(s4.filterButtonCountText).toBe("적용 2");
    expect(s4.columnHeader.badgeFilterHighlighted).toBe(true);
    expect(s4.columnHeader.badgeColumnLabel).toBe("배지 · 기본값");
    expect(s4.summaryBarText).toBe(`구조 · 기본값 · 결과 ${s4.matchCount}개`);
    expect(s4.matchCount).toBeGreaterThan(0);
    expect(
      s4.rows.every(
        (r) => r.entry.category === "structure" && r.displayValue?.badge === "default",
      ),
    ).toBe(true);

    // Adding a second category widens results (OR within categories)
    controller.toggleCategory("power");
    const s4MultiCat = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    expect(s4MultiCat.activeFilterCount).toBe(3);
    expect(s4MultiCat.matchCount).toBeGreaterThan(s4.matchCount);
    expect(
      s4MultiCat.rows.every(
        (r) =>
          (r.entry.category === "structure" || r.entry.category === "power") &&
          r.displayValue?.badge === "default",
      ),
    ).toBe(true);

    // Clearing filters resets categories & badges while keeping active sort order (SC-05 S4)
    controller.setSortKey("mass", "desc");
    controller.clearFilters();
    const afterClear = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    expect(afterClear.activeFilterCount).toBe(0);
    expect(afterClear.state.sortKey).toBe("mass");
    expect(afterClear.state.sortDirection).toBe("desc");
    expect(afterClear.columnHeader.badgeFilterHighlighted).toBe(false);
    expect(afterClear.columnHeader.badgeColumnLabel).toBe("배지");
  });

  it("supports all 4 filterable badges and excludes `sim` and `정의 없음` rows when a badge filter is active", () => {
    expect(FILTERABLE_BADGES).toEqual(["cite", "declared", "default", "estimate"]);
    expect(SIM_BADGE_FILTER_NOTICE).toContain("시뮬");

    const entries: readonly PartLibraryEntry[] = [
      makeCustomPart({ id: "b-cite", name: "인용 A", massKg: 1, massBadge: "cite" }),
      makeCustomPart({ id: "b-decl", name: "선언 B", massKg: 2, massBadge: "declared" }),
      makeCustomPart({ id: "b-def", name: "기본 C", massKg: 3, massBadge: "default" }),
      makeCustomPart({ id: "b-est", name: "추정 D", massKg: 4, massBadge: "estimate" }),
      makeCustomPart({
        id: "b-sim",
        name: "시뮬 조립체 E",
        massKg: 5,
        massBadge: "sim",
        massSourceRef: SIM_SOURCE.ref,
      }),
      makeCustomPart({ id: "b-none", name: "정의없음 F" }),
    ];

    for (const badge of FILTERABLE_BADGES) {
      const controller = new LibrarySortFilter({ badges: [badge] });
      const res = controller.evaluate(entries);
      expect(res.matchCount).toBe(1);
      expect(res.rows[0]?.displayValue?.badge).toBe(badge);
    }

    // Even when all 4 filterable badges are selected, `sim` and `정의 없음` remain excluded (SC-05 S4/S5)
    const allFour = new LibrarySortFilter({ badges: [...FILTERABLE_BADGES] }).evaluate(entries);
    expect(allFour.rows.map((r) => r.entry.id)).toEqual(["b-cite", "b-def", "b-decl", "b-est"]);
    expect(allFour.rows.some((r) => r.entry.id === "b-sim")).toBe(false);
    expect(allFour.rows.some((r) => r.entry.id === "b-none")).toBe(false);
  });

  it("evaluates badge filters against the active sort key's displayed column badge", () => {
    // Spring-damper has: headlineValue = free_length [cite], massValue = mass [estimate], shape = [declared].
    const spring = BUILTIN_PART_LIBRARY_ENTRIES.find(
      (e) => e.id === "spring-damper-lee-lc032b08",
    )!;
    expect(getDisplayValueForSort(spring, "source")?.badge).toBe("cite");
    expect(getDisplayValueForSort(spring, "mass")?.badge).toBe("estimate");
    expect(getDisplayValueForSort(spring, "size")?.badge).toBe("declared");

    expect(matchesBadgeFilterForSort(spring, ["cite"], "source")).toBe(true);
    expect(matchesBadgeFilterForSort(spring, ["cite"], "mass")).toBe(false);
    expect(matchesBadgeFilterForSort(spring, ["estimate"], "mass")).toBe(true);
    expect(matchesBadgeFilterForSort(spring, ["declared"], "size")).toBe(true);

    // When filtering by `declared` while sorting by `size`, every visible row's displayed badge is `declared`.
    const controller = new LibrarySortFilter({ sortKey: "size", badges: ["declared"] });
    const res = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    expect(res.rows.map((r) => r.entry.id)).toEqual(["spring-damper-lee-lc032b08"]);
    expect(res.rows.every((r) => r.displayValue?.badge === "declared")).toBe(true);
  });
});

describe("L-04 LibrarySortFilter — combined search (`/`), sort, filter, and empty states (SC-05 S6/S9)", () => {
  it("combines `/` search + badge filter + mass sort exactly as in SC-05 S6a and S6b", () => {
    const controller = new LibrarySortFilter();

    // SC-01 `/` opens search when not inside an input
    expect(controller.handleShortcutKey("/", { inInput: true })).toBe(false);
    expect(controller.getState().searchOpen).toBe(false);
    expect(controller.handleShortcutKey("/", { inInput: false })).toBe(true);
    expect(controller.getState().searchOpen).toBe(true);

    // SC-05 S6a: query "추력" + filter `인용` + sort `질량` asc -> 1 result (VACCO thruster)
    controller.setQuery("추력");
    controller.setBadges(["cite"]);
    controller.setSortKey("mass", "asc");

    const s6a = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    expect(s6a.matchCount).toBe(1);
    expect(s6a.rows[0]?.entry.id).toBe("thruster-vacco-48003040");
    expect(s6a.rows[0]?.displayValue?.unit).toBe("kg");
    expect(s6a.rows[0]?.displayValue?.badge).toBe("cite");
    expect(s6a.rows[0]?.nameHighlight).toEqual(
      findNameHighlightSpan(s6a.rows[0]!.entry.displayName, "추력"),
    );
    expect(s6a.summaryBarText).toBe('"추력" · 인용 · 질량순 · 결과 1개');
    expect(s6a.columnHeader).toEqual({
      valueColumnLabel: "부품 · 질량",
      badgeColumnLabel: "배지 · 인용",
      badgeFilterHighlighted: true,
    });
    expect(s6a.emptyState.kind).toBe("none");

    // SC-05 S6b: switch badge filter to `기본값` -> 0 results, single action `필터 해제`, top-bar clear hidden
    controller.setBadges(["default"]);
    const s6b = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    expect(s6b.matchCount).toBe(0);
    expect(s6b.rows).toHaveLength(0);
    expect(s6b.groups).toHaveLength(0);
    expect(s6b.summaryBarText).toBe('"추력" · 기본값 · 질량순 · 결과 0개');
    expect(s6b.emptyState.kind).toBe("filtered_empty");
    expect(s6b.emptyState.heading).toBe("조건에 맞는 부품이 없습니다");
    expect(s6b.emptyState.description).toContain('"추력"');
    expect(s6b.emptyState.description).toContain("기본값");
    expect(s6b.emptyState.actionLabel).toBe("필터 해제");
    expect(s6b.emptyState.hideTopBarClearAction).toBe(true);

    // Esc clears search text and closes search input while preserving sort & filters (SC-05 S6)
    expect(controller.handleShortcutKey("Escape")).toBe(true);
    expect(controller.getState().query).toBe("");
    expect(controller.getState().searchOpen).toBe(false);
    expect(controller.getState().badges).toEqual(["default"]);
    expect(controller.getState().sortKey).toBe("mass");
  });

  it("handles search-only empty state and catalog-empty state (SC-05 S9)", () => {
    const controller = new LibrarySortFilter({ query: "존재하지않는부품" });
    const searchEmpty = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    expect(searchEmpty.emptyState.kind).toBe("filtered_empty");
    expect(searchEmpty.emptyState.heading).toBe("조건에 맞는 부품이 없습니다");
    expect(searchEmpty.emptyState.actionLabel).toBe("검색 지우기");
    expect(searchEmpty.emptyState.hideTopBarClearAction).toBe(true);

    const catalogEmpty = new LibrarySortFilter().evaluate([]);
    expect(catalogEmpty.emptyState.kind).toBe("catalog_empty");
    expect(catalogEmpty.emptyState.heading).toBe("아직 저장한 것이 없습니다");
    expect(catalogEmpty.emptyState.actionLabel).toBe("가져오기");
    expect(catalogEmpty.emptyState.hideTopBarClearAction).toBe(false);
  });

  it("notifies subscribers on state transitions and supports resetSort / resetAll cleanly", () => {
    const controller = new LibrarySortFilter();
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);

    controller.setSortKey("size", "desc");
    controller.setSortKey("size", "desc"); // no-op: should not re-notify
    controller.toggleCategory("thruster");
    controller.toggleCategory("thruster"); // toggles back off
    controller.setQuery("beam");
    controller.resetSort();
    controller.clearAllFiltersAndSearch();
    controller.resetAll(); // already at initial -> no-op

    expect(listener).toHaveBeenCalledTimes(6);
    unsubscribe();

    controller.setSortKey("mass");
    expect(listener).toHaveBeenCalledTimes(6);
  });

  it("exposes exact SC-05 dictionaries and contains zero forbidden library phrases", () => {
    expect(LIBRARY_SORT_KEYS).toEqual(["source", "name", "mass", "size"]);
    expect(LIBRARY_SORT_DIRECTIONS).toEqual(["asc", "desc"]);
    expect(PART_CATEGORIES).toEqual([
      "structure",
      "drive",
      "joint",
      "thruster",
      "power",
      "payload",
    ]);

    const controller = new LibrarySortFilter({ query: "없는것", badges: ["cite"] });
    const res = controller.evaluate(BUILTIN_PART_LIBRARY_ENTRIES);
    const allUiStrings = [
      res.sortButtonLabel,
      res.sortButtonAriaLabel,
      res.columnHeader.valueColumnLabel,
      res.columnHeader.badgeColumnLabel,
      res.summaryBarText ?? "",
      res.screenReaderAnnouncement,
      res.emptyState.heading ?? "",
      res.emptyState.description ?? "",
      res.emptyState.actionLabel ?? "",
      SIM_BADGE_FILTER_NOTICE,
      UNDEFINED_VALUE_LABEL,
      UNSORTABLE_GROUP_LABEL,
    ].join(" ");

    for (const forbidden of FORBIDDEN_LIBRARY_PHRASES) {
      expect(allUiStrings).not.toContain(forbidden);
    }
  });
});
