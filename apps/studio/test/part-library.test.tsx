import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PartDef } from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginLibraryPlacement,
  commitLibraryPlacement,
} from "../src/gizmo/placement.ts";
import {
  BUILTIN_CC0_PROVENANCE,
  BUILTIN_MATERIAL_CATALOG,
  BUILTIN_PART_DEFS,
  BUILTIN_PART_LIBRARY_ENTRIES,
  FORBIDDEN_LIBRARY_PHRASES,
  PART_CATEGORIES,
  PART_LIBRARY_DRAG_MIME,
  PartLibrary,
  buildPartDropPayload,
  buildPartLibraryEntry,
  extractDroppedPartPayload,
  filterAndSortPartEntries,
  parsePartDropPayload,
  serializePartDropPayload,
  type PartDropPayload,
  type ProvenanceInspection,
} from "../src/library/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const ENGINE_LIBRARY_DIR = resolve(
  REPO_ROOT,
  "packages/engine/src/kinetra_engine/parts/library",
);

function setNativeInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function click(el: Element | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function createMockDataTransfer(): DataTransfer {
  const store = new Map<string, string>();
  return {
    dropEffect: "none",
    effectAllowed: "all",
    files: [] as unknown as FileList,
    items: [] as unknown as DataTransferItemList,
    types: [],
    clearData(format?: string) {
      if (format) store.delete(format);
      else store.clear();
    },
    getData(format: string) {
      return store.get(format) ?? "";
    },
    setData(format: string, data: string) {
      store.set(format, data);
    },
    setDragImage() {},
  } as unknown as DataTransfer;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("L-01a built-in PartDef & Material catalog integrity (V5 provenance)", () => {
  it("loads every single engine library PartDef JSON file verbatim with zero missing entries", () => {
    const diskFiles = readdirSync(ENGINE_LIBRARY_DIR)
      .filter((f) => f.endsWith(".json"))
      .sort();
    const loadedIds = BUILTIN_PART_DEFS.map((p) => p.id).sort();
    const diskIds = diskFiles.map((f) => f.replace(/\.json$/, "")).sort();

    expect(loadedIds).toEqual(diskIds);
    expect(BUILTIN_PART_LIBRARY_ENTRIES).toHaveLength(diskFiles.length);

    // Spot-check verbatim datasheet numbers from VACCO thruster & Pololu 37D motor
    const thruster = BUILTIN_PART_LIBRARY_ENTRIES.find(
      (e) => e.id === "thruster-vacco-48003040",
    )!;
    expect(thruster.category).toBe("thruster");
    expect(thruster.headlineValue?.badge).toBe("cite");
    expect(thruster.headlineValue?.unit).toBe("N");
    expect(thruster.headlineValue?.value).toBeCloseTo(8.896443230521, 9);
    expect(thruster.headlineValue?.source.ref).toContain("VACCO");
    expect(thruster.assetProvenance.license).toBe("CC0-1.0");

    const motor = BUILTIN_PART_LIBRARY_ENTRIES.find((e) => e.id === "motor-37d-12v-50-1")!;
    expect(motor.category).toBe("drive");
    expect(motor.headlineValue?.badge).toBe("cite");
    expect(motor.massValue?.value).toBeCloseTo(0.205, 6);
    expect(motor.usesMaterial).toBe(false);
  });

  it("loads cited material densities from material_catalog.json and attaches them to material-based parts", () => {
    expect(BUILTIN_MATERIAL_CATALOG.length).toBeGreaterThanOrEqual(5);
    const al = BUILTIN_MATERIAL_CATALOG.find((m) => m.id === "al6061-t6")!;
    expect(al.densityBadge).toBe("cite");
    expect(al.densityKgM3).toBe(2700);
    expect(al.densitySource.ref).toContain("Kaiser Aluminum");

    const beam = BUILTIN_PART_LIBRARY_ENTRIES.find((e) => e.id === "beam")!;
    expect(beam.usesMaterial).toBe(true);
    expect(beam.defaultMaterial?.id).toBe("al6061-t6");
    expect(beam.defaultMaterial?.densityBadge).toBe("cite");
    expect(beam.longestSideM).toBeCloseTo(0.5, 6);
  });

  it("groups cited parts before default/estimate parts and keeps undefined-value parts last", () => {
    const emptyPart: PartDef = {
      id: "empty-bracket",
      name: "Empty bracket",
    };
    const entries = [
      ...BUILTIN_PART_LIBRARY_ENTRIES,
      buildPartLibraryEntry(emptyPart),
    ];
    const sorted = filterAndSortPartEntries(entries, {
      query: "",
      categories: [],
      badges: [],
    });

    // Cited entries come first
    expect(sorted[0]?.headlineValue?.badge).toBe("cite");
    // Entry without headlineValue trails at the very end
    expect(sorted[sorted.length - 1]?.id).toBe("empty-bracket");
    expect(sorted[sorted.length - 1]?.headlineValue).toBeNull();

    // Filtering by badge excludes the undefined-value entry (SC-05 S4/S5)
    const citedOnly = filterAndSortPartEntries(entries, {
      query: "",
      categories: [],
      badges: ["cite"],
    });
    expect(citedOnly.length).toBeGreaterThan(0);
    expect(citedOnly.every((e) => e.headlineValue?.badge === "cite")).toBe(true);
    expect(citedOnly.some((e) => e.id === "empty-bracket")).toBe(false);
  });

  it("serializes and parses drag-and-drop payloads compatible with B-05b placement", () => {
    const beam = BUILTIN_PART_LIBRARY_ENTRIES.find((e) => e.id === "beam")!;
    const dropPayload = buildPartDropPayload(beam, "ti-6al-4v");
    const wire = serializePartDropPayload(dropPayload);
    const parsed = parsePartDropPayload(wire);

    expect(parsed).not.toBeNull();
    expect(parsed?.libraryPayload.partId).toBe("beam");
    expect(parsed?.libraryPayload.material).toBe("ti-6al-4v");
    expect(parsed?.libraryPayload.partDef?.id).toBe("beam");
    expect(parsed?.assetProvenance.license).toBe(BUILTIN_CC0_PROVENANCE.license);

    // End-to-end B-05b placement integration: ghost -> commit -> valid Publish command batch
    const ghost = beginLibraryPlacement({
      payload: parsed!.libraryPayload,
      project: null,
    });
    expect(ghost.valid).toBe(true);
    expect(ghost.instanceId).toBe("beam-1");
    expect(ghost.position.z).toBeGreaterThan(0);

    const committed = commitLibraryPlacement({
      ghost,
      project: null,
      commandId: "cmd-drop-beam-1",
      baseRevision: 0,
    });
    expect(committed).not.toBeNull();
    expect(committed?.publish.type).toBe("publish");
    expect(committed?.command.type).toBe("batch");
    if (committed?.command.type === "batch") {
      expect(committed.command.commands.map((c) => c.type)).toEqual([
        "add_part_def",
        "add_instance",
      ]);
      const addInst = committed.command.commands[1];
      if (addInst?.type === "add_instance") {
        expect(addInst.instance.material).toBe("ti-6al-4v");
      }
    }
  });
});

describe("L-01a PartLibrary interactive UI, filtering, preview, provenance & drag-and-drop", () => {
  it("renders all built-in parts grouped by badge, with zero primary buttons and zero forbidden phrases", () => {
    act(() => {
      root.render(<PartLibrary />);
    });

    const panel = container.querySelector('[data-part-library="1"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("data-part-count")).toBe(String(BUILTIN_PART_DEFS.length));

    // SC-05 rule: 0 primary buttons inside the library panel
    expect(container.querySelectorAll('[data-primary="1"]').length).toBe(0);

    // Cited group appears before default group
    const groups = [...container.querySelectorAll("[data-part-group]")].map((g) =>
      g.getAttribute("data-part-group"),
    );
    expect(groups[0]).toBe("cite");
    expect(groups).toContain("default");

    // Material & density badges appear for structural parts like beam
    const beamMatRow = container.querySelector('[data-part-material-row="beam"]');
    expect(beamMatRow).not.toBeNull();
    expect(beamMatRow?.textContent).toContain("알루미늄 6061-T6");
    expect(beamMatRow?.textContent).toContain("2700");
    expect(beamMatRow?.textContent).toContain("kg/m³");
    expect(beamMatRow?.querySelector(".kin-value-badge--cite")?.textContent).toContain("인용");

    // Zero forbidden honesty phrases
    const text = panel?.textContent ?? "";
    for (const phrase of FORBIDDEN_LIBRARY_PHRASES) {
      expect(text).not.toContain(phrase);
    }
  });

  it("filters by search query, category chips, and badge filter popover with empty-state reset", () => {
    act(() => {
      root.render(<PartLibrary />);
    });

    // Search for "추력"
    const searchInput = container.querySelector<HTMLInputElement>('[data-ctl="부품 검색"]')!;
    act(() => {
      setNativeInputValue(searchInput, "추력");
    });
    const rowsAfterSearch = container.querySelectorAll("[data-part-row]");
    expect(rowsAfterSearch.length).toBe(1);
    expect(rowsAfterSearch[0]?.getAttribute("data-part-row")).toBe("thruster-vacco-48003040");
    expect(container.querySelector('[data-part-filter-status="1"]')?.textContent).toContain(
      "결과 1개",
    );

    // Clear search and test category chip ("구조")
    click(container.querySelector('[data-ctl="검색 지우기"]'));
    expect(container.querySelectorAll("[data-part-row]").length).toBe(BUILTIN_PART_DEFS.length);

    click(container.querySelector('[data-category-filter="structure"]'));
    const structureRows = [...container.querySelectorAll("[data-part-row]")];
    expect(structureRows.length).toBeGreaterThanOrEqual(3);
    expect(structureRows.every((r) => r.getAttribute("data-part-category") === "structure")).toBe(
      true,
    );

    // Combine with badge filter popover ("인용") -> 0 structural parts have cite headline -> empty state
    click(container.querySelector('[data-ctl="필터 버튼"]'));
    expect(container.querySelector('[data-part-filter-popover="1"]')).not.toBeNull();
    click(container.querySelector('[data-filter-badge="cite"]'));

    expect(container.querySelector('[data-part-empty="1"]')).not.toBeNull();
    expect(container.textContent).toContain("조건에 맞는 부품이 없습니다");

    // Empty-state reset button restores full catalog
    click(container.querySelector('[data-ctl="빈 결과: 필터 해제"]'));
    expect(container.querySelectorAll("[data-part-row]").length).toBe(BUILTIN_PART_DEFS.length);

    // Every defined category chip renders
    for (const cat of PART_CATEGORIES) {
      expect(container.querySelector(`[data-category-filter="${cat}"]`)).not.toBeNull();
    }
  });

  it("expands a single accordion row with 2D schematic preview, specs, CC0 provenance, material selector, and provenance popover", () => {
    const onInspect = vi.fn<(inspection: ProvenanceInspection) => void>();
    const onAdd = vi.fn<(payload: PartDropPayload) => void>();

    act(() => {
      root.render(
        <PartLibrary onInspectProvenance={onInspect} onAddToWorkbench={onAdd} />,
      );
    });

    // Click thruster row -> opens accordion detail
    click(container.querySelector('[data-part-row="thruster-vacco-48003040"]'));
    const thrusterDetail = container.querySelector('[data-part-detail="thruster-vacco-48003040"]');
    expect(thrusterDetail).not.toBeNull();
    expect(thrusterDetail?.querySelector('svg[role="img"]')).not.toBeNull();
    expect(thrusterDetail?.querySelector('[data-part-license="CC0-1.0"]')).not.toBeNull();
    expect(thrusterDetail?.textContent).toContain("VACCO Industries");
    expect(thrusterDetail?.textContent).toContain("뷰포트로 끌어 놓을 수 있습니다");

    // Clicking beam row closes thruster detail (single-open accordion, SC-05 0절 #4)
    click(container.querySelector('[data-part-row="beam"]'));
    expect(container.querySelector('[data-part-detail="thruster-vacco-48003040"]')).toBeNull();
    const beamDetail = container.querySelector('[data-part-detail="beam"]');
    expect(beamDetail).not.toBeNull();

    // Change beam material to Titanium Ti-6Al-4V and click "작업대에 추가"
    const matSelect = container.querySelector<HTMLSelectElement>(
      '[data-part-material-select="beam"]',
    )!;
    act(() => {
      setNativeInputValue(matSelect, "ti-6al-4v");
    });
    expect(container.querySelector('[data-part-material-row="beam"]')?.textContent).toContain(
      "4420",
    );

    click(container.querySelector('[data-part-add="beam"]'));
    expect(onAdd).toHaveBeenCalledTimes(1);
    const added = onAdd.mock.calls[0]![0];
    expect(added.libraryPayload.partId).toBe("beam");
    expect(added.libraryPayload.material).toBe("ti-6al-4v");
    expect(added.assetProvenance.license).toBe("CC0-1.0");

    // Click ValueBadge -> opens provenance inspection popover with source & license
    const beamDensityBadge = container.querySelector<HTMLButtonElement>(
      '[data-part-material-row="beam"] .kin-value-badge',
    );
    click(beamDensityBadge);
    const popover = container.querySelector('[data-part-provenance-popover="1"]');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("TIMET");
    expect(popover?.textContent).toContain("CC0-1.0");
    expect(onInspect).toHaveBeenCalledTimes(1);

    // Escape closes provenance popover
    act(() => {
      container
        .querySelector('[data-part-library="1"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-part-provenance-popover="1"]')).toBeNull();
  });

  it("transfers serialized PartDropPayload via HTML5 drag-and-drop to viewport drop targets", () => {
    const onDragStart = vi.fn<(payload: PartDropPayload) => void>();
    const onDragEnd = vi.fn<(payload: PartDropPayload) => void>();

    act(() => {
      root.render(
        <PartLibrary onDragStartPart={onDragStart} onDragEndPart={onDragEnd} />,
      );
    });

    const motorRow = container.querySelector<HTMLDivElement>(
      '[data-part-row="motor-37d-12v-50-1"]',
    )!;
    expect(motorRow.getAttribute("draggable")).toBe("true");

    const dt = createMockDataTransfer();
    const dragStartEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(dragStartEvent, "dataTransfer", { value: dt });

    act(() => {
      motorRow.dispatchEvent(dragStartEvent);
    });

    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(dt.getData(PART_LIBRARY_DRAG_MIME).length).toBeGreaterThan(0);

    // Viewport drop target extracts exact payload
    const extracted = extractDroppedPartPayload(dt);
    expect(extracted).not.toBeNull();
    expect(extracted?.libraryPayload.partId).toBe("motor-37d-12v-50-1");
    expect(extracted?.libraryPayload.partDef?.role).toBe("motor");
    expect(extracted?.libraryPayload.material).toBeNull();
    expect(extracted?.assetProvenance.license).toBe("CC0-1.0");

    const dragEndEvent = new Event("dragend", { bubbles: true });
    act(() => {
      motorRow.dispatchEvent(dragEndEvent);
    });
    expect(onDragEnd).toHaveBeenCalledTimes(1);
  });

  it("uses @kinetra/ui design tokens exclusively in part-library.css (zero hex, rgba, or evidence colour tokens)", () => {
    const css = readFileSync(join(STUDIO_DIR, "src", "library", "part-library.css"), "utf8");
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).not.toContain("--kin-color-evidence-");
  });
});
