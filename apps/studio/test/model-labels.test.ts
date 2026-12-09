import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Assumption, PlatformTag } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AssumptionEditor } from "../src/verdict/assumption-editor.ts";
import {
  GRAVITY_GRADIENT_EXCLUSION,
  VerdictCard,
  type VerdictAssumptionSummaryRow,
  type VerdictCardInput,
} from "../src/verdict/card.ts";
import {
  assessGravityValidityScope,
  auditUniformGravityDisclosures,
  buildVerdictCardWithUniformGravity,
  CITED_PLANET_MEAN_RADIUS_M,
  computeApproxGravityRelativeError,
  computeExactGravityRelativeError,
  createAssumptionEditorStateWithUniformGravity,
  ensureUniformGravityModelLabel,
  GRAVITY_OUT_OF_MODEL_PHRASE,
  LUMPED_DRAG_MODEL_LABEL,
  planetDefaultModelLabels,
  UNIFORM_GRAVITY_MODEL_LABEL,
  type S1PlanetId,
} from "../src/verdict/model-labels.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ALL_PLANETS: readonly S1PlanetId[] = ["earth", "mars", "moon"];

function makePlatformTag(): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "AMD EPYC 9654" },
    image_digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    engine: {
      name: "mujoco",
      version: "4.0.0",
      distribution: "wheel",
      artifact_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    runtime: { python: "3.12.7", numpy: "2.1.3" },
    core_build: { commit: "cae87ea" },
    compute: {
      integrator: "implicitfast",
      timestep_s: 0.002,
      substeps_per_tick: 1,
      solver: { iterations: 50, tolerance: 1e-8 },
    },
    threads: { physics: 1, solver: 1 },
  };
}

const SAMPLE_VERDICT_ASSUMPTIONS: readonly VerdictAssumptionSummaryRow[] = [
  {
    key: "ground_friction",
    label: "지면 마찰",
    valueText: "0.5628",
    unit: "1",
    badge: "estimate",
    distributionText: "균등 [0.3443, 0.7813]",
    confidence: "low",
    readOnly: true,
  },
];

const SAMPLE_PLANET_ROWS: readonly Assumption[] = [
  {
    key: "ground_friction",
    label: "지면 마찰",
    value: {
      value: 0.5628,
      unit: "1",
      badge: "estimate",
      source: { ref: "data/bodies/earth.json" },
    },
    distribution: {
      kind: "uniform",
      low: 0.3443,
      high: 0.7813,
      badge: "estimate",
      source: { ref: "data/bodies/earth.json" },
    },
    confidence: "low",
    editable: false,
  },
];

function makeVerdictInput(planet: S1PlanetId, overrides: Partial<VerdictCardInput> = {}): VerdictCardInput {
  return {
    phase: "verdict",
    status: "FEASIBLE_FOUND",
    planet,
    nSamples: 100,
    nMet: 80,
    nFailed: 20,
    nUndetermined: 0,
    platform: makePlatformTag(),
    assumptions: SAMPLE_VERDICT_ASSUMPTIONS,
    modelLabels: planetDefaultModelLabels(planet),
    includeGravityGradientExclusion: true,
    execution: {
      seed: 42,
      seedBadge: "default",
      nSamples: 100,
      elapsedS: 12,
      elapsedBadge: "sim",
    },
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

function click(el: Element | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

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

describe("W-06 uniform gravity model labels & verdict/assumption-table display", () => {
  it("always includes uniform gravity label on all 3 planets (and drag only on Earth/Mars)", () => {
    for (const planet of ALL_PLANETS) {
      const labels = planetDefaultModelLabels(planet);
      expect(labels).toContain(UNIFORM_GRAVITY_MODEL_LABEL);
      expect(UNIFORM_GRAVITY_MODEL_LABEL).toBe("근사: 균일 중력(행성별 g 하나)");
      if (planet === "moon") {
        expect(labels).not.toContain(LUMPED_DRAG_MODEL_LABEL);
      } else {
        expect(labels).toContain(LUMPED_DRAG_MODEL_LABEL);
      }
    }
    expect(ensureUniformGravityModelLabel([])).toEqual([UNIFORM_GRAVITY_MODEL_LABEL]);
    expect(
      ensureUniformGravityModelLabel([LUMPED_DRAG_MODEL_LABEL, UNIFORM_GRAVITY_MODEL_LABEL]),
    ).toEqual([LUMPED_DRAG_MODEL_LABEL, UNIFORM_GRAVITY_MODEL_LABEL]);
  });

  it("renders uniform gravity label in AssumptionEditor and VerdictCard, plus gravity gradient in unseen list", () => {
    for (const planet of ALL_PLANETS) {
      // 1. AssumptionEditor shows the W-06 label
      const editorState = createAssumptionEditorStateWithUniformGravity({
        planetRows: SAMPLE_PLANET_ROWS,
        modelLabels: planet === "moon" ? [] : [LUMPED_DRAG_MODEL_LABEL],
      });
      expect(editorState.modelLabels).toContain(UNIFORM_GRAVITY_MODEL_LABEL);

      act(() => {
        root.render(createElement(AssumptionEditor, { initialState: editorState }));
      });
      expect(container.textContent).toContain("근사: 균일 중력(행성별 g 하나)");

      // 2. VerdictCard shows the W-06 label in assumptions and gravity gradient in "이 모델이 보지 않는 것"
      const input = makeVerdictInput(planet);
      act(() => {
        root.render(createElement(VerdictCard, { input }));
      });

      const assumeBtn = container.querySelector('[data-ctl="가정표 머리"]');
      click(assumeBtn);
      expect(container.textContent).toContain("근사: 균일 중력(행성별 g 하나)");

      const unseenBtn = container.querySelector('[data-ctl="이 모델이 보지 않는 것 머리"]');
      click(unseenBtn);
      const unseenText = container.querySelector('[aria-label="이 모델이 보지 않는 것"]')?.textContent ?? "";
      expect(unseenText).toContain("높이에 따른 중력 변화, 중력 구배");
    }
  });

  it("fails audit when uniform gravity label or out-of-model item is removed", () => {
    const cleanVm = buildVerdictCardWithUniformGravity(
      makeVerdictInput("mars", { modelLabels: [], includeGravityGradientExclusion: false }),
    );
    expect(auditUniformGravityDisclosures(cleanVm)).toEqual([]);

    const missingLabel = auditUniformGravityDisclosures({
      modelLabels: [LUMPED_DRAG_MODEL_LABEL],
      exclusions: [GRAVITY_GRADIENT_EXCLUSION],
    });
    expect(missingLabel.length).toBe(1);
    expect(missingLabel[0]).toContain(UNIFORM_GRAVITY_MODEL_LABEL);

    const missingExclusion = auditUniformGravityDisclosures({
      modelLabels: [UNIFORM_GRAVITY_MODEL_LABEL],
      exclusions: [],
    });
    expect(missingExclusion.length).toBe(1);
    expect(missingExclusion[0]).toContain(GRAVITY_OUT_OF_MODEL_PHRASE);
  });

  it("computes 2h/R scope validity using cited planetary mean radii", () => {
    for (const planet of ALL_PLANETS) {
      const r = CITED_PLANET_MEAN_RADIUS_M[planet];
      expect(r.badge).toBe("cite");
      expect(r.sourceUrl).toMatch(/^https:\/\/nssdc\.gsfc\.nasa\.gov\//);
      expect(r.accessedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      // Workbench altitude (10 m) -> within_model
      const ok = assessGravityValidityScope({ planet, maxAltitudeM: 10 });
      expect(ok.status).toBe("within_model");
      expect(ok.withinValidityScope).toBe(true);
      expect(ok.warnings).toEqual([]);
      expect(ok.approxRelativeError).toBeCloseTo(computeApproxGravityRelativeError(10, planet), 12);
      expect(ok.exactRelativeError).toBeCloseTo(computeExactGravityRelativeError(10, planet), 12);

      // 0.2% altitude -> caution
      const hCaution = 0.001 * r.radiusM;
      const caution = assessGravityValidityScope({ planet, maxAltitudeM: hCaution });
      expect(caution.status).toBe("caution");
      expect(caution.warnings.length).toBe(1);

      // 2% altitude -> out_of_model
      const hOom = 0.01 * r.radiusM;
      const oom = assessGravityValidityScope({ planet, maxAltitudeM: hOom });
      expect(oom.status).toBe("out_of_model");
      expect(oom.withinValidityScope).toBe(false);
      expect(oom.warnings[0]).toContain(GRAVITY_OUT_OF_MODEL_PHRASE);
    }
  });

  it("contains zero hardcoded gravity or liquid-density literals in verdict/model-labels.ts", () => {
    const src = readFileSync(join(STUDIO_DIR, "src/verdict/model-labels.ts"), "utf8");
    expect(src).not.toMatch(/\b(9\.81|9\.80665|3\.73|3\.72|3\.71|3\.7|1\.62|1\.6|998\.2|1025|1026)\b/);
  });
});
