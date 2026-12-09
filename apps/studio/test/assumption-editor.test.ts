import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Assumption, PlatformTag, VerdictAssumptionTable } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASSUMPTION_EDITOR_COPY,
  ASSUMPTION_UNITS,
  AssumptionEditor,
  ENGINE_CONSTANT_KEYS,
  PLANET_CONSTANT_KEYS,
  applyAssumptionAdd,
  applyAssumptionEdit,
  applyAssumptionRemove,
  auditAssumptionEditorText,
  buildAssumptionEditorRows,
  buildUserDeclaredSource,
  computeOverrideWarnings,
  createAssumptionEditorState,
  formatAssumptionDistribution,
  formatAssumptionUnit,
  toVerdictAssumptionSummaryRows,
  validateBadgeAndSource,
  type AssumptionBadgeInspectEvent,
  type AssumptionEditCommand,
  type AssumptionEditorState,
} from "../src/verdict/assumption-editor.ts";
import {
  VERDICT_CARD_COPY,
  buildVerdictCardViewModel,
  computeWilsonCi,
  type InvalidatedVerdictInfo,
} from "../src/verdict/card.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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
    core_build: { commit: "71118be" },
    compute: {
      integrator: "implicitfast",
      timestep_s: 0.002,
      substeps_per_tick: 2,
      solver: { iterations: 50, tolerance: 1e-8 },
    },
    threads: {
      physics: 1,
      solver: 1,
    },
  };
}

function makeSampleTable(): VerdictAssumptionTable {
  const planetRow: Assumption = {
    key: "ground_friction",
    label: "지면 마찰",
    value: {
      value: 0.65,
      unit: "1",
      badge: "cite",
      source: {
        ref: "data/bodies/earth.json",
        locator: "ground_friction",
        license: "CC0-1.0",
      },
    },
    distribution: {
      kind: "uniform",
      low: 0.5,
      high: 0.8,
      badge: "cite",
      source: {
        ref: "data/bodies/earth.json",
        locator: "ground_friction.distribution",
        license: "CC0-1.0",
      },
    },
    confidence: "high",
    editable: false,
  };

  const engineRow: Assumption = {
    key: "break_load_window",
    label: "파단 하중 평균 창",
    value: {
      value: 0.02,
      unit: "s",
      badge: "default",
      source: {
        ref: "engine break_window.py default load averaging window",
      },
    },
    distribution: { kind: "fixed" },
    confidence: "med",
    editable: false,
  };

  const projectRows: Assumption[] = [
    {
      key: "nozzle_thrust",
      label: "노즐당 추력",
      value: {
        value: 8000,
        unit: "N",
        badge: "declared",
        source: {
          ref: "설계 시연 선언값",
          declared_by: "창업자",
          declared_at: "2026-11-10T09:00:00Z",
        },
      },
      distribution: { kind: "fixed" },
      confidence: "low",
      editable: true,
      binding: { kind: "part_spec", part: "cold-gas-thruster", spec: "max_thrust" },
    },
    {
      key: "chassis_mass",
      label: "차체 질량",
      value: {
        value: 1300,
        unit: "kg",
        badge: "cite",
        source: {
          ref: "카탈로그 차체 사양서",
          locator: "Table 2",
          license: "CC-BY-4.0",
        },
      },
      distribution: { kind: "fixed" },
      confidence: "med",
      editable: true,
      binding: { kind: "instance_parameter", instance: "chassis-1", parameter: "mass" },
    },
    {
      key: "thrust_noise",
      label: "노즐별 추력 잡음",
      value: {
        value: 0,
        unit: "1",
        badge: "default",
        source: {
          ref: "기본 잡음 없음 가정",
        },
      },
      distribution: { kind: "fixed" },
      confidence: "low",
      editable: true,
      binding: { kind: "instance_parameter", instance: "thruster-1", parameter: "noise_scale" },
    },
  ];

  return {
    planet: "earth",
    planet_rows: [planetRow],
    engine_rows: [engineRow],
    project: { assumptions: projectRows },
  };
}

function makeInitialState(): AssumptionEditorState {
  const ci = computeWilsonCi(76, 500);
  return createAssumptionEditorState({
    table: makeSampleTable(),
    modelLabels: ["근사: 집중 항력", "근사: 균일 중력(행성별 g 하나)"],
    constraintsByKey: {
      chassis_mass: {
        minExclusive: 0,
        outOfRangeMessageKo: "차체 질량은 0보다 커야 합니다.",
      },
      nozzle_thrust: {
        minExclusive: 0,
        catalogMin: 1,
        catalogMax: 8.9,
      },
    },
    verdict: {
      state: "valid",
      status: "FEASIBLE_FOUND",
      pSuccess: 76 / 500,
      ciLow: ci.low,
      ciHigh: ci.high,
      planet: "earth",
      platform: makePlatformTag(),
    },
  });
}

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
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

describe("J-04b AssumptionEditor state machine & core invariants", () => {
  it("orders planet -> engine -> project rows and preserves value, distribution, source, confidence, V5 badge", () => {
    const state = makeInitialState();
    const rows = buildAssumptionEditorRows(state);

    expect(rows.map((r) => r.assumption.key)).toEqual([
      "ground_friction",
      "break_load_window",
      "nozzle_thrust",
      "chassis_mass",
      "thrust_noise",
    ]);

    expect(rows[0]?.origin).toBe("planet");
    expect(rows[0]?.editable).toBe(false);
    expect(rows[0]?.assumption.value.badge).toBe("cite");
    expect(rows[0]?.distributionText).toBe("균등 [0.5, 0.8]");
    expect(rows[0]?.confidenceLabelKo).toBe("높음");

    expect(rows[1]?.origin).toBe("engine");
    expect(rows[1]?.editable).toBe(false);
    expect(rows[1]?.assumption.value.badge).toBe("default");

    // Nozzle thrust exceeds catalogMax (8.9 N) -> catalog override warning + badge modifier
    expect(rows[2]?.badgeModifier).toBe("카탈로그 밖");
    expect(rows[2]?.warnings.some((w) => w.code === "outside_catalog_range")).toBe(true);

    expect(formatAssumptionUnit("1")).toBe("–");
    expect(formatAssumptionUnit("kg")).toBe("kg");
    expect(ASSUMPTION_UNITS.includes("N")).toBe(true);
  });

  it("editing an assumption transitions badge to declared, emits override warning & set_assumption, and invalidates the verdict", () => {
    const state = makeInitialState();
    expect(state.verdictState).toBe("valid");

    const res = applyAssumptionEdit(state, "chassis_mass", {
      value: 1450,
      distributionKind: "uniform",
      uniformLow: 1300,
      uniformHigh: 1600,
      confidence: "low",
      declaredBy: "엔지니어 A",
      declaredAt: "2026-12-09T03:00:00Z",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Core command emitted
    expect(res.command.type).toBe("set_assumption");
    if (res.command.type === "set_assumption") {
      expect(res.command.assumption.key).toBe("chassis_mass");
      expect(res.command.assumption.value.value).toBe(1450);
      expect(res.command.assumption.value.badge).toBe("declared");
      expect(res.command.assumption.value.source.declared_by).toBe("엔지니어 A");
      expect(res.command.assumption.distribution).toEqual({
        kind: "uniform",
        low: 1300,
        high: 1600,
        badge: "declared",
        source: res.command.assumption.value.source,
      });
    }

    // Override warning for replacing a cited value
    expect(res.warnings.some((w) => w.code === "override_cited_value")).toBe(true);

    // Verdict invalidated (V1 / SC-04 S8 / S10 ③)
    expect(res.invalidatedVerdict).toBe(true);
    expect(res.state.verdictState).toBe("invalid");
    expect(res.invalidation?.reason).toBe("assumption_changed");
    expect(res.invalidation?.previousStatus).toBe("FEASIBLE_FOUND");
    expect(res.invalidation?.previousPSuccess).toBeCloseTo(76 / 500, 6);

    // Seamless handoff to J-04a VerdictCard view model
    const summaryRows = toVerdictAssumptionSummaryRows(res.state);
    const vm = buildVerdictCardViewModel({
      phase: "verdict",
      status: "FEASIBLE_FOUND",
      verdictState: res.state.verdictState,
      invalidation: res.invalidation ?? undefined,
      assumptions: summaryRows,
      planet: "earth",
    });
    expect(vm.phase).toBe("invalid");
    expect(vm.evidenceTone).toBe("none");
    expect(vm.invalidation?.reason).toBe("assumption_changed");
  });

  it("rejects invalid values or out-of-support distributions WITHOUT changing stored values or invalidating the verdict (SC-04 S10)", () => {
    const state = makeInitialState();

    // 1. Out-of-range value (chassis_mass <= 0)
    const zeroMass = applyAssumptionEdit(state, "chassis_mass", { value: 0 });
    expect(zeroMass.ok).toBe(false);
    expect(zeroMass.invalidatedVerdict).toBe(false);
    expect(zeroMass.state.verdictState).toBe("valid");
    if (!zeroMass.ok) {
      expect(zeroMass.errors[0]?.code).toBe("out_of_range");
      expect(zeroMass.errors[0]?.messageKo).toContain("0보다 커야 합니다");
    }

    // 2. Nominal outside uniform support
    const badUniform = applyAssumptionEdit(state, "chassis_mass", {
      value: 2000,
      distributionKind: "uniform",
      uniformLow: 1100,
      uniformHigh: 1500,
    });
    expect(badUniform.ok).toBe(false);
    expect(badUniform.invalidatedVerdict).toBe(false);
    if (!badUniform.ok) {
      expect(badUniform.errors.some((e) => e.code === "nominal_outside_support")).toBe(true);
    }

    // 3. Negative normal std
    const badNormal = applyAssumptionEdit(state, "chassis_mass", {
      value: 1300,
      distributionKind: "normal",
      normalMean: 1300,
      normalStd: -5,
    });
    expect(badNormal.ok).toBe(false);
    expect(badNormal.invalidatedVerdict).toBe(false);

    // 4. Placeholder source text rejected (V5 provenance rule)
    const placeholderSource = applyAssumptionEdit(state, "chassis_mass", {
      value: 1400,
      sourceRef: "TBD",
    });
    expect(placeholderSource.ok).toBe(false);
    expect(placeholderSource.invalidatedVerdict).toBe(false);
    expect(placeholderSource.state.verdictState).toBe("valid");
  });

  it("refuses editing or removing read-only planet, engine, and editable:false rows", () => {
    const state = makeInitialState();

    const editPlanet = applyAssumptionEdit(state, "ground_friction", { value: 0.9 });
    expect(editPlanet.ok).toBe(false);
    expect(editPlanet.invalidatedVerdict).toBe(false);
    if (!editPlanet.ok) expect(editPlanet.errors[0]?.code).toBe("not_editable");

    const removePlanet = applyAssumptionRemove(state, "ground_friction");
    expect(removePlanet.ok).toBe(false);
    if (!removePlanet.ok) expect(removePlanet.errors[0]?.code).toBe("not_editable");

    const editEngine = applyAssumptionEdit(state, "break_load_window", { value: 0.05 });
    expect(editEngine.ok).toBe(false);
    if (!editEngine.ok) expect(editEngine.errors[0]?.code).toBe("not_editable");

    const removeEngine = applyAssumptionRemove(state, "break_load_window");
    expect(removeEngine.ok).toBe(false);
    if (!removeEngine.ok) expect(removeEngine.errors[0]?.code).toBe("not_editable");
  });

  it("supports adding and removing editable assumptions while rejecting planet/engine/duplicate keys", () => {
    const state = makeInitialState();

    // Reject planet constant key (rule C4)
    for (const forbiddenKey of ["gravity", "ground_friction", "atmosphere_density"]) {
      expect(PLANET_CONSTANT_KEYS[forbiddenKey]).toBe(true);
      const res = applyAssumptionAdd(state, {
        key: forbiddenKey,
        label: "금지된 상수",
        value: 5,
        unit: "1",
        sourceRef: "사용자 입력",
        confidence: "low",
      });
      expect(res.ok).toBe(false);
      expect(res.invalidatedVerdict).toBe(false);
      if (!res.ok) {
        expect(res.errors.some((e) => e.code === "forbidden_planet_key")).toBe(true);
      }
    }

    // Reject engine constant key
    expect(ENGINE_CONSTANT_KEYS.break_load_window).toBe(true);
    const engineRes = applyAssumptionAdd(state, {
      key: "break_load_window",
      label: "엔진 상수 충돌",
      value: 0.05,
      unit: "s",
      sourceRef: "사용자 입력",
      confidence: "low",
    });
    expect(engineRes.ok).toBe(false);

    // Reject duplicate project key
    const dupRes = applyAssumptionAdd(state, {
      key: "chassis_mass",
      label: "중복 키",
      value: 1200,
      unit: "kg",
      sourceRef: "사용자 입력",
      confidence: "low",
    });
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) expect(dupRes.errors.some((e) => e.code === "duplicate_key")).toBe(true);

    // Add valid assumption with normal distribution -> emits AddAssumption & invalidates verdict
    const added = applyAssumptionAdd(state, {
      key: "payload_mass",
      label: "적재 질량",
      value: 45,
      unit: "kg",
      sourceRef: "시험 화물 계측",
      declaredBy: "창업자",
      declaredAt: "2026-12-09T03:10:00Z",
      distributionKind: "normal",
      normalMean: 45,
      normalStd: 2.5,
      normalClipLow: 35,
      normalClipHigh: 55,
      confidence: "med",
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.command.type).toBe("add_assumption");
    expect(added.invalidatedVerdict).toBe(true);
    expect(added.state.verdictState).toBe("invalid");
    expect(added.state.projectAssumptions.some((a) => a.key === "payload_mass")).toBe(true);
    expect(
      formatAssumptionDistribution(
        added.state.projectAssumptions.find((a) => a.key === "payload_mass")?.distribution,
      ),
    ).toBe("정규 μ=45, σ=2.5 (≥35, ≤55)");

    // Remove the newly added editable assumption -> emits RemoveAssumption
    const removed = applyAssumptionRemove(added.state, "payload_mass");
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.command).toEqual({ type: "remove_assumption", key: "payload_mass" });
    expect(removed.state.projectAssumptions.some((a) => a.key === "payload_mass")).toBe(false);
    expect(removed.state.verdictState).toBe("invalid");
  });

  it("enforces V5 provenance rules for cite vs declared badges", () => {
    // cite without locator or url is rejected
    const badCite = validateBadgeAndSource("cite", { ref: "Handbook" });
    expect(badCite.some((e) => e.code === "invalid_provenance")).toBe(true);

    // license on declared badge is rejected
    const licenseOnDeclared = validateBadgeAndSource("declared", {
      ref: "사용자 입력",
      license: "CC0-1.0",
    });
    expect(licenseOnDeclared.some((e) => e.code === "invalid_provenance")).toBe(true);

    // buildUserDeclaredSource produces a valid declared source
    const built = buildUserDeclaredSource({
      previousBadge: "default",
      previousSource: { ref: "기본값" },
      declaredBy: "테스터",
      declaredAt: "2026-12-09T04:00:00Z",
    });
    expect(validateBadgeAndSource("declared", built)).toEqual([]);

    // computeOverrideWarnings detects default -> declared override
    const base: Assumption = {
      key: "drag_coeff",
      label: "항력 계수",
      value: { value: 0.4, unit: "1", badge: "default", source: { ref: "기본값" } },
      confidence: "low",
      editable: true,
    };
    const next: Assumption = {
      ...base,
      value: { value: 0.55, unit: "1", badge: "declared", source: built },
    };
    const warnings = computeOverrideWarnings({ assumption: next, baseline: base });
    expect(warnings.some((w) => w.code === "override_default_value")).toBe(true);
  });
});

describe("J-04b AssumptionEditor React component (SC-04 S2 / S8 / S10)", () => {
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

  it("renders value, distribution, source, confidence, V5 badges, and model labels; editing marks verdict invalid", () => {
    const onChange = vi.fn<(next: AssumptionEditorState, cmd: AssumptionEditCommand) => void>();
    const onVerdictInvalidated = vi.fn<(info: InvalidatedVerdictInfo) => void>();
    const onRejudge = vi.fn();
    const onInspectBadge = vi.fn<(target: AssumptionBadgeInspectEvent) => void>();

    act(() => {
      root.render(
        createElement(AssumptionEditor, {
          initialState: makeInitialState(),
          onChange,
          onVerdictInvalidated,
          onRejudge,
          onInspectBadge,
        }),
      );
    });

    const textBefore = container.textContent ?? "";
    expect(textBefore).toContain("가정표 · 가정 5개");
    expect(textBefore).toContain("근사: 집중 항력");
    expect(textBefore).toContain("근사: 균일 중력(행성별 g 하나)");
    expect(textBefore).toContain("지면 마찰");
    expect(textBefore).toContain("균등 [0.5, 0.8]");
    expect(textBefore).toContain("신뢰도 높음");
    expect(textBefore).toContain("카탈로그 밖 · 사용자 선언");
    expect(textBefore).toContain("차체 질량");
    expect(textBefore).toContain("1300 kg");
    expect(container.querySelector("[data-assumption-verdict-invalidated='1']")).toBeNull();

    // Read-only planet row has NO edit/remove buttons, but its V5 ValueBadge IS clickable (V1)
    expect(container.querySelector('[data-ctl="편집: 지면 마찰"]')).toBeNull();
    expect(container.querySelector('[data-ctl="삭제: 지면 마찰"]')).toBeNull();
    const planetBadgeBtn = container.querySelector('[data-ctl="값 배지: 지면 마찰"]');
    expect(planetBadgeBtn).not.toBeNull();
    click(planetBadgeBtn);
    expect(onInspectBadge).toHaveBeenCalledTimes(1);
    expect(onInspectBadge.mock.calls[0]?.[0].badge).toBe("cite");
    expect(onInspectBadge.mock.calls[0]?.[0].origin).toBe("planet");

    // 1. Open inline editor for "차체 질량" and submit invalid value (0) -> rejected, verdict stays valid
    click(container.querySelector('[data-ctl="편집: 차체 질량"]'));
    const massInput = container.querySelector<HTMLInputElement>('[data-ctl="값 칸: 차체 질량"]');
    expect(massInput).not.toBeNull();
    act(() => {
      setInputValue(massInput!, "0");
    });
    click(container.querySelector('[data-ctl="적용: 차체 질량"]'));

    const errBox = container.querySelector('[data-validation-error="chassis_mass"]');
    expect(errBox?.textContent).toContain("0보다 커야 합니다");
    expect(errBox?.textContent).toContain("판정도 그대로입니다");
    expect(container.querySelector("[data-assumption-verdict-invalidated='1']")).toBeNull();
    expect(onVerdictInvalidated).not.toHaveBeenCalled();

    // 2. Enter valid edited value (1500) + uniform distribution -> badge cite -> declared, verdict invalidated
    act(() => {
      setInputValue(massInput!, "1500");
    });
    const distSelect = container.querySelector<HTMLSelectElement>('[data-ctl="분포 선택: 차체 질량"]');
    act(() => {
      setInputValue(distSelect!, "uniform");
    });
    const lowInput = container.querySelector<HTMLInputElement>('[data-ctl="균등 하한: 차체 질량"]');
    const highInput = container.querySelector<HTMLInputElement>('[data-ctl="균등 상한: 차체 질량"]');
    act(() => {
      setInputValue(lowInput!, "1400");
      setInputValue(highInput!, "1600");
    });
    click(container.querySelector('[data-ctl="적용: 차체 질량"]'));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[1].type).toBe("set_assumption");
    expect(onVerdictInvalidated).toHaveBeenCalledTimes(1);
    expect(onVerdictInvalidated.mock.calls[0]?.[0].reason).toBe("assumption_changed");

    // Invalidation banner shows SC-04 S8 / S10 ③ copy & struck-through previous verdict
    const invalidBanner = container.querySelector("[data-assumption-verdict-invalidated='1']");
    expect(invalidBanner).not.toBeNull();
    expect(invalidBanner?.textContent).toContain(VERDICT_CARD_COPY.invalidPhrase);
    expect(invalidBanner?.textContent).toContain("FEASIBLE_FOUND · 15.2%");

    // Diff & badge transition & override warning visible
    expect(container.querySelector('[data-assumption-diff="chassis_mass"]')?.textContent).toContain(
      "1300 → 1500",
    );
    expect(container.querySelector('[data-badge-transition="chassis_mass"]')?.textContent).toContain(
      "인용 → 사용자 선언",
    );
    expect(container.querySelector('[data-override-warning="override_cited_value"]')).not.toBeNull();

    // Rejudge button works (and is NOT a primary button)
    const rejudgeBtn = container.querySelector('[data-ctl="다시 판정"]');
    expect(rejudgeBtn).not.toBeNull();
    click(rejudgeBtn);
    expect(onRejudge).toHaveBeenCalledTimes(1);

    // Honesty copy audit
    expect(
      auditAssumptionEditorText(container.textContent ?? "", { expectInvalidated: true }),
    ).toEqual([]);
  });

  it("supports adding and removing assumptions via the UI and keeps Esc cancel non-destructive", () => {
    const onChange = vi.fn<(next: AssumptionEditorState, cmd: AssumptionEditCommand) => void>();

    act(() => {
      root.render(
        createElement(AssumptionEditor, {
          initialState: makeInitialState(),
          onChange,
        }),
      );
    });

    // Open edit on thrust_noise, press Escape -> closes without invalidating
    click(container.querySelector('[data-ctl="편집: 노즐별 추력 잡음"]'));
    const noiseInput = container.querySelector<HTMLInputElement>(
      '[data-ctl="값 칸: 노즐별 추력 잡음"]',
    );
    expect(noiseInput).not.toBeNull();
    act(() => {
      noiseInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-editing-row="thrust_noise"]')).toBeNull();
    expect(container.querySelector("[data-assumption-verdict-invalidated='1']")).toBeNull();

    // Add a new assumption via UI
    click(container.querySelector('[data-ctl="가정 추가"]'));
    const keyInput = container.querySelector<HTMLInputElement>('[data-ctl="새 가정 키"]');
    const labelInput = container.querySelector<HTMLInputElement>('[data-ctl="새 가정 이름"]');
    const valInput = container.querySelector<HTMLInputElement>('[data-ctl="새 가정 값"]');
    const srcInput = container.querySelector<HTMLInputElement>('[data-ctl="새 가정 출처"]');
    act(() => {
      setInputValue(keyInput!, "payload_mass");
      setInputValue(labelInput!, "적재 질량");
      setInputValue(valInput!, "25");
      setInputValue(srcInput!, "시험 하중 선언");
    });
    click(container.querySelector('[data-ctl="새 가정 저장"]'));

    expect(container.querySelector('[data-assumption-key="payload_mass"]')).not.toBeNull();
    expect(container.querySelector("[data-assumption-verdict-invalidated='1']")).not.toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[1].type).toBe("add_assumption");

    // Remove the newly added assumption via UI
    click(container.querySelector('[data-ctl="삭제: 적재 질량"]'));
    expect(container.querySelector('[data-assumption-key="payload_mass"]')).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1]?.[1]).toEqual({
      type: "remove_assumption",
      key: "payload_mass",
    });

    // Zero primary buttons anywhere in AssumptionEditor (SC-04 0절 rule 3)
    expect(container.querySelectorAll("[data-primary], .kin-btn--primary").length).toBe(0);
    expect(ASSUMPTION_EDITOR_COPY.invalidatedBannerTitle).toBe(VERDICT_CARD_COPY.invalidPhrase);
  });
});

describe("J-04b physical constant & V1 hygiene", () => {
  it("contains zero hardcoded gravity or liquid-density literals in assumption-editor.ts", () => {
    const src = readFileSync(join(STUDIO_DIR, "src/verdict/assumption-editor.ts"), "utf8");
    expect(src).not.toMatch(/\b(9\.81|9\.80665|3\.72|3\.71|1\.62|998\.2|1025|1026)\b/);
  });

  it("detects forbidden copy in auditAssumptionEditorText", () => {
    expect(
      auditAssumptionEditorText("이 가정은 현실과 동일하고 보장됩니다."),
    ).toHaveLength(2);
    expect(
      auditAssumptionEditorText("가정표만 표시됨", { expectInvalidated: true }),
    ).toHaveLength(1);
  });
});
