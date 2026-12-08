import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPrecheckReport,
  findCriticalEdgeIndex,
  FORBIDDEN_PRECHECK_VERDICT_TERMS,
  PRECHECK_EVIDENCE_LABEL,
  PRECHECK_EVIDENCE_LEVEL,
  PRECHECK_HONESTY_NOTE,
  PrecheckPanel,
  PrecheckWarningCard,
  projectSupportOverlay,
  SupportPolygonOverlay,
  tipoverFromStaticsCheckJson,
  type JointLoadData,
  type RawStaticsCheckJson,
  type StaticLoadsData,
  type TipoverData,
} from "../src/precheck/index.ts";
import { createDefaultCamera, type ViewportSize } from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const VIEWPORT: ViewportSize = { width: 960, height: 600 };

/**
 * Load planet gravity directly from `data/bodies/*.json` (never hardcode gravity literals).
 */
function readBodyGravity(planet: "earth" | "mars" | "moon"): number {
  const raw = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "bodies", `${planet}.json`), "utf8"),
  ) as { gravity: { value: number } };
  return raw.gravity.value;
}

function makeStableBoxTipover(): TipoverData {
  // 0.4 x 0.2 x 0.6 m box standing flat on z = 0 (CoM height = 0.3 m, nearest edge = 0.1 m)
  const p0 = { instance: "chassis", geom: "chassis_box", x: -0.2, y: -0.1, z: 0 };
  const p1 = { instance: "chassis", geom: "chassis_box", x: 0.2, y: -0.1, z: 0 };
  const p2 = { instance: "chassis", geom: "chassis_box", x: 0.2, y: 0.1, z: 0 };
  const p3 = { instance: "chassis", geom: "chassis_box", x: -0.2, y: 0.1, z: 0 };
  const shortAngleRad = Math.atan2(0.1, 0.3);
  const longAngleRad = Math.atan2(0.2, 0.3);
  return {
    massKg: 12,
    centerOfMassM: { x: 0, y: 0, z: 0.3 },
    comProjectionM: { x: 0, y: 0 },
    comHeightM: 0.3,
    supportKind: "polygon",
    supportPointCount: 4,
    polygon: [p0, p1, p2, p3],
    edges: [
      { a: p0, b: p1, distanceM: 0.1, angleRad: shortAngleRad, angleDeg: (shortAngleRad * 180) / Math.PI },
      { a: p1, b: p2, distanceM: 0.2, angleRad: longAngleRad, angleDeg: (longAngleRad * 180) / Math.PI },
      { a: p2, b: p3, distanceM: 0.1, angleRad: shortAngleRad, angleDeg: (shortAngleRad * 180) / Math.PI },
      { a: p3, b: p0, distanceM: 0.2, angleRad: longAngleRad, angleDeg: (longAngleRad * 180) / Math.PI },
    ],
    marginM: 0.1,
    tipoverAngleRad: shortAngleRad,
    tipoverAngleDeg: (shortAngleRad * 180) / Math.PI,
    stable: true,
    approximations: [],
    assumptions: [
      "가정: 모든 결합은 저장된 자세(좌표 0)에 고정되고 설계 전체가 한 강체다",
      "가정: 지면은 z = 0 평면이고 지형 소품은 받침으로 세지 않는다",
    ],
    badge: "cite",
  };
}

function makeUnstableCantileverTipover(): TipoverData {
  // Base 0.2 m + cantilevered arm pushing CoM outside x = 0.1 by 0.08 m (margin = -0.08 m, h = 0.11 m)
  const p0 = { instance: "base", geom: "base_box", x: -0.1, y: -0.1, z: 0 };
  const p1 = { instance: "base", geom: "base_box", x: 0.1, y: -0.1, z: 0 };
  const p2 = { instance: "base", geom: "base_box", x: 0.1, y: 0.1, z: 0 };
  const p3 = { instance: "base", geom: "base_box", x: -0.1, y: 0.1, z: 0 };
  const angleRad = Math.atan2(-0.08, 0.11);
  return {
    massKg: 10,
    centerOfMassM: { x: 0.18, y: 0, z: 0.11 },
    comProjectionM: { x: 0.18, y: 0 },
    comHeightM: 0.11,
    supportKind: "polygon",
    supportPointCount: 4,
    polygon: [p0, p1, p2, p3],
    edges: [
      { a: p0, b: p1, distanceM: 0.1, angleRad: Math.atan2(0.1, 0.11), angleDeg: (Math.atan2(0.1, 0.11) * 180) / Math.PI },
      { a: p1, b: p2, distanceM: -0.08, angleRad, angleDeg: (angleRad * 180) / Math.PI },
      { a: p2, b: p3, distanceM: 0.1, angleRad: Math.atan2(0.1, 0.11), angleDeg: (Math.atan2(0.1, 0.11) * 180) / Math.PI },
      { a: p3, b: p0, distanceM: 0.28, angleRad: Math.atan2(0.28, 0.11), angleDeg: (Math.atan2(0.28, 0.11) * 180) / Math.PI },
    ],
    marginM: -0.08,
    tipoverAngleRad: angleRad,
    tipoverAngleDeg: (angleRad * 180) / Math.PI,
    stable: false,
    approximations: [
      "근사: 원판 접촉을 내접 64각형으로 셈(내접 다각형과 허용치 1e-06 m 안 점 합치기로 여유를 최대 0.00012 m 작게 냄)",
    ],
    assumptions: [
      "가정: 모든 결합은 저장된 자세(좌표 0)에 고정되고 설계 전체가 한 강체다",
      "가정: 중력 말고 미는 힘이 없다(추력, 모터 토크, 스프링 예압 없음)",
    ],
    badge: "declared",
  };
}

function makeStaticLoadsFixture(): StaticLoadsData {
  const gEarth = readBodyGravity("earth");
  const tipLoadN = 1 * gEarth;
  const tipThresholdN = 5;
  const rootLoadN = 7 * gEarth;
  const rootThresholdN = 75;

  const joints: JointLoadData[] = [
    {
      joint: "tip_weld",
      kind: "fixed",
      status: "hanging",
      reason: null,
      pointM: { x: 0.8, y: 0, z: 0.3 },
      axis: null,
      freeSide: "b",
      freeInstances: ["payload"],
      freeMassKg: 1,
      forceN: { x: 0, y: 0, z: -tipLoadN },
      momentNm: { x: 0, y: tipLoadN * 0.05, z: 0 },
      loadN: tipLoadN,
      axisLoad: null,
      thresholdN: tipThresholdN,
      marginN: tipThresholdN - tipLoadN,
      utilization: tipLoadN / tipThresholdN,
      exceeds: true,
      badge: "declared",
    },
    {
      joint: "arm_hinge",
      kind: "hinge",
      status: "hanging",
      reason: null,
      pointM: { x: 0.2, y: 0, z: 0.3 },
      axis: { x: 0, y: 1, z: 0 },
      freeSide: "b",
      freeInstances: ["arm", "payload"],
      freeMassKg: 7,
      forceN: { x: 0, y: 0, z: -rootLoadN },
      momentNm: { x: 0, y: 2.45 * gEarth, z: 0 },
      loadN: rootLoadN,
      axisLoad: 2.45 * gEarth,
      thresholdN: rootThresholdN,
      marginN: rootThresholdN - rootLoadN,
      utilization: rootLoadN / rootThresholdN,
      exceeds: false,
      badge: "cite",
    },
    {
      joint: "chassis_axle",
      kind: "fixed",
      status: "indeterminate",
      reason:
        "양쪽이 다 지면에 닿아 유일한 하중 분배는 정해지지 않는다(부정정). force_interval 등은 평형·접촉 조건을 만족하는 모든 분배의 보수적 상·하한이다",
      pointM: { x: 0.1, y: 0, z: 0.1 },
      axis: null,
      freeSide: null,
      freeInstances: [],
      freeMassKg: null,
      forceN: null,
      momentNm: null,
      loadN: null,
      axisLoad: null,
      thresholdN: 120,
      marginN: null,
      utilization: null,
      exceeds: false,
      loadIntervalN: { lower: 0, upper: 215.4 },
      badge: "sim",
    },
  ];

  return {
    planet: "earth",
    gravityMps2: gEarth,
    joints,
    tipover: makeUnstableCantileverTipover(),
    toleranceM: 1e-6,
    caveats: [
      "주의: 지지 여유가 -0.08 m(0 이하)라 설계가 이 자세로 정지해 있지 않다(X-03a). 하중은 이 자세로 붙잡아 둔 값이다",
    ],
    assumptions: [
      "가정: 모든 결합은 저장된 자세(좌표 0)에 고정되고 설계는 정지해 있다",
      "한계: 부정정 구간은 접촉 강성·침투·하중 분배를 고르지 않고 정적 평형만으로 얻은 보수적 상·하한이다. 유일한 하중이나 파단 여부를 뜻하지 않는다",
    ],
  };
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

describe("X-03c statics-warning derivation and L0 honesty contract", () => {
  it("derives tip-over, exceeding joint, near-threshold, free-axis, and indeterminate interval warnings as L0 해석 계산", () => {
    const loads = makeStaticLoadsFixture();
    const report = buildPrecheckReport({ staticLoads: loads });

    expect(report.evidenceLevel).toBe("L0");
    expect(report.evidenceLabel).toBe("해석 계산");
    expect(report.honestyNote).toBe("실행 전 정적 경고. 판정이 아닙니다");
    expect(report.canRunPreview).toBe(true);

    const categories = report.warnings.map((w) => w.category);
    expect(categories).toContain("tipover_unstable");
    expect(categories).toContain("joint_exceeds_threshold");
    expect(categories).toContain("joint_near_threshold");
    expect(categories).toContain("joint_free_axis_load");
    expect(categories).toContain("joint_indeterminate_interval");

    // Every warning MUST carry L0 "해석 계산" evidence metadata and zero forbidden verdict terms
    for (const w of report.warnings) {
      expect(w.evidenceLevel).toBe(PRECHECK_EVIDENCE_LEVEL);
      expect(w.evidenceLabel).toBe(PRECHECK_EVIDENCE_LABEL);
      const blob = [w.title, w.detail, w.note ?? "", ...w.metrics.map((m) => `${m.label} ${m.value}`)].join(" ");
      for (const forbidden of FORBIDDEN_PRECHECK_VERDICT_TERMS) {
        expect(blob).not.toContain(forbidden);
      }
    }

    // Indeterminate joint warning explicitly shows interval and never claims a nominal break
    const indet = report.warnings.find((w) => w.category === "joint_indeterminate_interval");
    expect(indet?.metrics.some((m) => m.value === "[0, 215.4]")).toBe(true);
    expect(indet?.note).toContain("파단 판정이 아닙니다");
  });

  it("handles stable designs, low tip-over angles, unsupported designs, degenerate support, and ground overlap", () => {
    const stable = buildPrecheckReport({ tipover: makeStableBoxTipover() });
    expect(stable.warnings).toHaveLength(0);
    expect(stable.canRunPreview).toBe(true);

    // Custom higher lowTipoverAngleDeg triggers low-margin advisory even when stable
    const narrowMargin = buildPrecheckReport(
      { tipover: makeStableBoxTipover() },
      { lowTipoverAngleDeg: 25 },
    );
    expect(narrowMargin.warnings.map((w) => w.category)).toEqual(["tipover_low_margin"]);

    // Unsupported (floating) design
    const floating: TipoverData = {
      ...makeStableBoxTipover(),
      supportKind: "none",
      supportPointCount: 0,
      polygon: [],
      edges: [],
      marginM: null,
      tipoverAngleRad: null,
      tipoverAngleDeg: null,
      stable: false,
    };
    const floatingReport = buildPrecheckReport({ tipover: floating });
    expect(floatingReport.warnings.map((w) => w.category)).toEqual(["support_none"]);

    // Degenerate point support (sphere on ground)
    const sphere: TipoverData = {
      ...makeStableBoxTipover(),
      supportKind: "point",
      supportPointCount: 1,
      polygon: [{ instance: "ball", geom: "ball_sphere", x: 0, y: 0, z: 0 }],
      edges: [],
      marginM: 0,
      tipoverAngleRad: 0,
      tipoverAngleDeg: 0,
      stable: false,
    };
    const sphereReport = buildPrecheckReport({ tipover: sphere });
    expect(sphereReport.warnings.map((w) => w.category)).toEqual(["support_degenerate"]);

    // Ground overlap (TipoverError)
    const overlapReport = buildPrecheckReport({
      groundOverlap: {
        message: "geom 'chassis_box' of instance 'chassis' reaches 0.02 m below the ground (z = 0)",
        instances: ["chassis"],
      },
    });
    expect(overlapReport.warnings.map((w) => w.category)).toEqual(["ground_overlap"]);
    expect(overlapReport.canRunPreview).toBe(true);
  });

  it("maps query_tools statics_check JSON payload cleanly into TipoverData", () => {
    const raw: RawStaticsCheckJson = {
      mass_kg: 12,
      center_of_mass_m: { x: 0, y: 0, z: 0.3 },
      com_projection_m: { x: 0, y: 0 },
      com_height_m: 0.3,
      support: "polygon",
      support_points: 4,
      polygon: [
        { instance: "chassis", geom: "box", x: -0.2, y: -0.1, z: 0 },
        { instance: "chassis", geom: "box", x: 0.2, y: -0.1, z: 0 },
        { instance: "chassis", geom: "box", x: 0.2, y: 0.1, z: 0 },
        { instance: "chassis", geom: "box", x: -0.2, y: 0.1, z: 0 },
      ],
      edges: [
        {
          a: { instance: "chassis", geom: "box", x: -0.2, y: -0.1, z: 0 },
          b: { instance: "chassis", geom: "box", x: 0.2, y: -0.1, z: 0 },
          distance_m: 0.1,
          angle_rad: Math.atan2(0.1, 0.3),
          angle_deg: (Math.atan2(0.1, 0.3) * 180) / Math.PI,
        },
      ],
      margin_m: 0.1,
      tipover_angle_rad: Math.atan2(0.1, 0.3),
      tipover_angle_deg: (Math.atan2(0.1, 0.3) * 180) / Math.PI,
      stable: true,
      approximations: [],
      assumptions: ["가정: 평지 z = 0"],
      badge: "cite",
    };

    const tip = tipoverFromStaticsCheckJson(raw);
    expect(tip.massKg).toBe(12);
    expect(tip.supportKind).toBe("polygon");
    expect(tip.polygon).toHaveLength(4);
    expect(tip.tipoverAngleDeg).toBeCloseTo(18.4349, 3);
    expect(tip.badge).toBe("cite");
  });
});

describe("X-03c SupportPolygonOverlay viewport rendering (statics-warning)", () => {
  it("projects support polygon vertices, critical tip-over edge, 3D CoM, plumb line, and ground projection", () => {
    const camera = createDefaultCamera();
    const unstable = makeUnstableCantileverTipover();
    const projected = projectSupportOverlay(unstable, camera, VIEWPORT);

    expect(projected.supportKind).toBe("polygon");
    expect(projected.stable).toBe(false);
    expect(projected.vertices).toHaveLength(4);
    expect(projected.criticalEdgeIndex).toBe(1);
    expect(findCriticalEdgeIndex(unstable.edges)).toBe(1);
    expect(projected.edges[1]?.isCritical).toBe(true);
    expect(projected.com3d.visible).toBe(true);
    expect(projected.comProjection.visible).toBe(true);

    act(() => {
      root.render(
        <SupportPolygonOverlay tipover={unstable} camera={camera} viewport={VIEWPORT} />,
      );
    });

    const overlay = container.querySelector('[data-layer="support-polygon"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute("data-evidence-level")).toBe("L0");
    expect(overlay?.getAttribute("data-stable")).toBe("false");
    expect(container.querySelector('[data-support-polygon-fill="1"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-support-vertex]').length).toBe(4);
    expect(container.querySelector('[data-critical-edge="true"]')).not.toBeNull();
    expect(container.querySelector('[data-com-plumb="1"]')).not.toBeNull();
    expect(container.querySelector('[data-com-marker="1"]')).not.toBeNull();
    expect(container.querySelector('[data-com-projection="1"]')).not.toBeNull();
    expect(container.querySelector('[data-support-annotation="1"]')?.textContent).toContain(
      "L0 해석 계산",
    );
  });

  it("renders nothing when visible=false or tipover=null and supports segment support", () => {
    const camera = createDefaultCamera();
    act(() => {
      root.render(
        <SupportPolygonOverlay tipover={makeStableBoxTipover()} camera={camera} viewport={VIEWPORT} visible={false} />,
      );
    });
    expect(container.querySelector('[data-layer="support-polygon"]')).toBeNull();

    const segmentTip: TipoverData = {
      ...makeStableBoxTipover(),
      supportKind: "segment",
      supportPointCount: 2,
      polygon: [
        { instance: "drum", geom: "cyl", x: -0.2, y: 0, z: 0 },
        { instance: "drum", geom: "cyl", x: 0.2, y: 0, z: 0 },
      ],
      edges: [],
      marginM: 0,
      tipoverAngleRad: 0,
      tipoverAngleDeg: 0,
      stable: false,
    };

    act(() => {
      root.render(
        <SupportPolygonOverlay tipover={segmentTip} camera={camera} viewport={VIEWPORT} />,
      );
    });
    expect(container.querySelector('[data-support-segment="1"]')).not.toBeNull();
    expect(container.querySelector('[data-support-polygon-fill="1"]')).toBeNull();
  });
});

describe("X-03c PrecheckPanel & PrecheckWarningCard DOM contract (statics-warning)", () => {
  it("renders honesty notice, L0 evidence basis, tip-over summary, load/interval warning cards, caveats, and assumptions", () => {
    const loads = makeStaticLoadsFixture();
    const onRunPreview = vi.fn();
    const onToggleOverlay = vi.fn();
    const onSelectTarget = vi.fn();

    act(() => {
      root.render(
        <PrecheckPanel
          input={{ staticLoads: loads }}
          overlayVisible
          onToggleOverlay={onToggleOverlay}
          onRunPreview={onRunPreview}
          onSelectTarget={onSelectTarget}
        />,
      );
    });

    const panel = container.querySelector('[data-precheck-panel="1"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("data-evidence-level")).toBe("L0");
    expect(panel?.getAttribute("data-can-run-preview")).toBe("true");

    // Honesty banner is non-dismissible and carries the exact phrase
    const honesty = container.querySelector('[data-precheck-honesty="1"]');
    expect(honesty).not.toBeNull();
    expect(honesty?.getAttribute("data-dismissible")).toBe("false");
    expect(honesty?.textContent).toContain(PRECHECK_HONESTY_NOTE);
    expect(honesty?.querySelector("button")).toBeNull();

    // L0 "해석 계산" basis badge is visible on panel and every warning card
    expect(container.querySelector('[data-precheck-basis="1"]')?.textContent).toContain("L0 해석 계산");
    const cards = [...container.querySelectorAll("[data-precheck-warning]")];
    expect(cards.length).toBeGreaterThanOrEqual(4);
    for (const card of cards) {
      expect(card.getAttribute("data-evidence-level")).toBe("L0");
      expect(card.querySelector('[data-warning-basis="1"]')?.textContent).toContain("L0 해석 계산");
    }

    // Tip-over angle and margin displayed
    expect(container.querySelector('[data-metric="tipover-angle"]')?.textContent).toContain("-36.03°");
    expect(container.querySelector('[data-metric="support-margin"]')?.textContent).toContain("-0.080 m");

    // Indeterminate interval displayed without fabricating a nominal break
    const indetRow = container.querySelector('[data-joint-row="chassis_axle"]');
    expect(indetRow?.getAttribute("data-joint-status")).toBe("indeterminate");
    expect(indetRow?.textContent).toContain("[0, 215.4] N");

    // Caveats & approximations are visible
    const caveats = container.querySelector('[data-precheck-caveats="1"]');
    expect(caveats?.textContent).toContain("지지 여유가 -0.08 m");
    expect(caveats?.textContent).toContain("원판 접촉을 내접 64각형으로 셈");

    // Preview button is NEVER disabled even with tip-over + threshold exceeding warnings
    const runBtn = container.querySelector<HTMLButtonElement>('[data-precheck-ctl="run-preview"]');
    expect(runBtn).not.toBeNull();
    expect(runBtn?.disabled).toBe(false);
    expect(runBtn?.getAttribute("aria-disabled")).toBeNull();
    act(() => {
      runBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onRunPreview).toHaveBeenCalledTimes(1);

    // Overlay toggle fires callback
    const toggleOverlayBtn = container.querySelector('[data-precheck-ctl="toggle-overlay"]');
    act(() => {
      toggleOverlayBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onToggleOverlay).toHaveBeenCalledWith(false);

    // Target chip click selects target
    const targetBtn = container.querySelector('[data-target-id="tip_weld"]');
    act(() => {
      targetBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onSelectTarget).toHaveBeenCalledWith("tip_weld");

    // Assumptions disclosure expands on click
    expect(container.querySelector('[data-precheck-assumptions-list="1"]')).toBeNull();
    const toggleAssumptions = container.querySelector('[data-precheck-ctl="toggle-assumptions"]');
    act(() => {
      toggleAssumptions?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const list = container.querySelector('[data-precheck-assumptions-list="1"]');
    expect(list).not.toBeNull();
    expect(list?.textContent).toContain("부정정 구간은 접촉 강성");

    // No forbidden L2 verdict terms anywhere in the rendered panel
    const panelText = panel?.textContent ?? "";
    for (const forbidden of FORBIDDEN_PRECHECK_VERDICT_TERMS) {
      expect(panelText).not.toContain(forbidden);
    }
  });

  it("renders standalone PrecheckWarningCard with ValueBadge click handler", () => {
    const onInspectBadge = vi.fn();
    const report = buildPrecheckReport({ tipover: makeUnstableCantileverTipover() });
    const first = report.warnings[0]!;

    act(() => {
      root.render(<PrecheckWarningCard warning={first} onInspectBadge={onInspectBadge} />);
    });

    const badgeBtn = container.querySelector<HTMLButtonElement>(".kin-value-badge");
    expect(badgeBtn).not.toBeNull();
    act(() => {
      badgeBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onInspectBadge).toHaveBeenCalledWith("전복각", "declared");
  });

  it("uses @kinetra/ui tokens exclusively in precheck.css (zero raw hex colour literals and no danger token)", () => {
    const css = readFileSync(join(STUDIO_DIR, "src", "precheck", "precheck.css"), "utf8");
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).not.toContain("color-status-danger");
  });
});
