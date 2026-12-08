import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CommandBatch,
  Instance,
  Material,
  PartDef,
  Project,
  Publish,
  Request,
} from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canConfirmProposalApply,
  computeProposalGhostDiff,
  coreMassFromQueryJson,
  createProposalReviewState,
  FORBIDDEN_PROPOSAL_VERDICT_TERMS,
  GHOST_PREVIEW_HONESTY_NOTE,
  GhostViewportOverlay,
  projectProposalGhostOverlay,
  PROPOSAL_EXPLANATION_LABEL,
  ProposalGhostCard,
  proposalReviewReducer,
  resolveProjectMassEstimate,
  weakestBadge,
  type AgentProposal,
  type OutOfCatalogFinding,
  type RawMassSummaryJson,
} from "../src/proposal/index.ts";
import { createDefaultCamera, type ViewportSize } from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const VIEWPORT: ViewportSize = { width: 960, height: 600 };

const TEST_SOURCE = {
  ref: "Kinetra G-03b deterministic unit test fixture",
  locator: "apps/studio/test/proposal-ghost.test.tsx",
} as const;

const DECLARED_SOURCE = {
  ref: "User request stated in test fixture",
  declared_by: "test-user",
} as const;

function makeMaterial(id: string, densityKgPerM3: number, badge: "cite" | "declared" = "cite"): Material {
  const src = badge === "cite" ? TEST_SOURCE : DECLARED_SOURCE;
  return {
    id,
    name: id,
    density: { badge, source: src, value: densityKgPerM3, unit: "kg/m^3" },
    yield_strength: { badge, source: src, value: 2.76e8, unit: "Pa" },
    elastic_modulus: { badge, source: src, value: 6.89e10, unit: "Pa" },
    friction: { badge: "default", source: { ref: "default Coulomb friction" }, value: 0.5, unit: "1" },
  };
}

function makeBoxPart(id: string, name: string, sx: number, sy: number, sz: number): PartDef {
  return {
    id,
    name,
    parameters: [
      {
        name: "length",
        unit: "m",
        default: { badge: "default", source: { ref: "part default length" }, value: sx, unit: "m" },
        min: { badge: "default", source: { ref: "part min length" }, value: 0.05, unit: "m" },
        max: { badge: "default", source: { ref: "part max length" }, value: 2.0, unit: "m" },
      },
    ],
    snap_points: [],
    specs: [],
    shape: {
      badge: "cite",
      source: TEST_SOURCE,
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: 0, terms: [{ param: "length", factor: 1 }] },
            size_y: { offset: sy, terms: [] },
            size_z: { offset: sz, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    },
  };
}

function makeInstance(
  id: string,
  part: string,
  material: string | null,
  pos: { x: number; y: number; z: number },
  lengthOverride?: number,
): Instance {
  return {
    id,
    part,
    material,
    parameters:
      lengthOverride !== undefined
        ? [
            {
              name: "length",
              badge: "declared",
              source: DECLARED_SOURCE,
              value: lengthOverride,
              unit: "m",
            },
          ]
        : [],
    pose: {
      badge: "sim",
      source: { ref: "closed-form snap pose" },
      position: { ...pos },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  };
}

function makeBaseProject(): Project {
  // Base design:
  // - chassis-1: 0.5 x 0.2 x 0.2 m (vol 0.02 m^3), al6061 (1000 kg/m^3 -> 20 kg) at (0, 0, 0.1)
  // - arm-1:     0.2 x 0.1 x 0.1 m (vol 0.002 m^3), al6061 (1000 kg/m^3 -> 2 kg) at (0.35, 0, 0.25)
  // - tail-1:    0.1 x 0.1 x 0.1 m (vol 0.001 m^3), al6061 (1000 kg/m^3 -> 1 kg) at (-0.3, 0, 0.1)
  // Total base mass = 23 kg; CoM_z = (20*0.1 + 2*0.25 + 1*0.1) / 23 = 2.6 / 23 ≈ 0.113043 m
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [
        makeMaterial("al6061", 1000, "cite"),
        makeMaterial("steel", 2000, "declared"),
      ],
      parts: [
        makeBoxPart("chassis", "차체", 0.5, 0.2, 0.2),
        makeBoxPart("arm", "지지 빔", 0.2, 0.1, 0.1),
        makeBoxPart("thruster", "냉가스 추력기", 0.1, 0.1, 0.1),
      ],
      instances: [
        makeInstance("chassis-1", "chassis", "al6061", { x: 0, y: 0, z: 0.1 }),
        makeInstance("arm-1", "arm", "al6061", { x: 0.35, y: 0, z: 0.25 }),
        makeInstance("tail-1", "thruster", "al6061", { x: -0.3, y: 0, z: 0.1 }),
      ],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
  };
}

function makeRichProposal(options: {
  readonly withRemoval?: boolean;
  readonly withOutOfCatalog?: boolean;
} = {}): AgentProposal {
  const baseProject = makeBaseProject();
  const withRemoval = options.withRemoval ?? false;
  const withOutOfCatalog = options.withOutOfCatalog ?? false;

  // Preview changes:
  // - chassis-1: moved from (0, 0, 0.1) to (0.15, 0, 0.1) [moved]
  // - arm-1:     material changed al6061 -> steel (2000 kg/m^3) + length 0.2 -> 0.4 m (vol 0.004 -> 8 kg) [modified]
  // - thruster-1: added at (0, 0, 0.45), vol 0.001 m^3, steel 2000 kg/m^3 -> 2 kg [added]
  // - tail-1:    kept unless withRemoval === true [unchanged or removed]
  const previewInstances: Instance[] = [
    makeInstance("chassis-1", "chassis", "al6061", { x: 0.15, y: 0, z: 0.1 }),
    makeInstance("arm-1", "arm", "steel", { x: 0.35, y: 0, z: 0.25 }, 0.4),
    makeInstance("thruster-1", "thruster", "steel", { x: 0, y: 0, z: 0.45 }),
  ];
  if (!withRemoval) {
    previewInstances.push(makeInstance("tail-1", "thruster", "al6061", { x: -0.3, y: 0, z: 0.1 }));
  }

  const previewProject: Project = {
    ...baseProject,
    design: {
      ...baseProject.design!,
      instances: previewInstances,
    },
  };

  const batch: CommandBatch = {
    type: "batch",
    commands: [
      {
        type: "move_instance",
        id: "chassis-1",
        pose: previewInstances[0]!.pose,
      },
      {
        type: "set_instance_material",
        id: "arm-1",
        material: "steel",
      },
      {
        type: "set_parameter",
        instance: "arm-1",
        parameter: previewInstances[1]!.parameters![0]!,
      },
      {
        type: "add_instance",
        instance: previewInstances[2]!,
      },
      ...(withRemoval ? [{ type: "remove_instance" as const, id: "tail-1" }] : []),
    ],
  };

  const oocFindings: OutOfCatalogFinding[] = withOutOfCatalog
    ? [
        {
          id: "ooc-thruster-8kn",
          kind: "thrust",
          instance: "thruster-1",
          definition: "thruster",
          definition_hash: "abc123",
          field: "rated_thrust",
          label: "카탈로그 밖 · 사용자 선언",
          message:
            "카탈로그 밖 · 사용자 선언: rated thrust 8000 N of part 'thruster' is outside the cited catalog range 0.1..8.9 N",
        },
      ]
    : [];

  return {
    id: "prop-1",
    title: "추력기 추가 및 지지 빔 보강",
    request: "차체를 0.15 m 옮기고 지지 빔을 강철로 바꾸고 상단에 추력기를 달아 줘",
    baseRevision: 4,
    baseProject,
    previewProject,
    command: batch,
    calls: [
      {
        tool: "add_part",
        summary: "thruster-1 상단 추가",
        out_of_catalog: oocFindings,
      },
    ],
    explanation: {
      by: "agent",
      is_verdict: false,
      label: PROPOSAL_EXPLANATION_LABEL,
      text: "차체를 앞쪽으로 0.15 m 옮기고 지지 빔 재질을 강철로 변경한 뒤 상단에 추력기 1개를 추가하는 변경안입니다.",
    },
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

describe("G-03b ghost-preview diff computation and numeric deltas", () => {
  it("classifies added, moved, modified, removed, and unchanged instances without mutating either Project", () => {
    const proposal = makeRichProposal({ withRemoval: true });
    const baseBeforeJson = JSON.stringify(proposal.baseProject);
    const previewBeforeJson = JSON.stringify(proposal.previewProject);

    const diff = computeProposalGhostDiff(proposal);

    // Pure diff: neither base nor preview Project mutated (D1)
    expect(JSON.stringify(proposal.baseProject)).toBe(baseBeforeJson);
    expect(JSON.stringify(proposal.previewProject)).toBe(previewBeforeJson);

    expect(diff.added.map((i) => i.id)).toEqual(["thruster-1"]);
    expect(diff.moved.map((i) => i.id)).toEqual(["chassis-1"]);
    expect(diff.modified.map((i) => i.id)).toEqual(["arm-1"]);
    expect(diff.removed.map((i) => i.id)).toEqual(["tail-1"]);
    expect(diff.unchangedIds).toEqual([]);
    expect(diff.hasRemovals).toBe(true);
    expect(diff.hasChanges).toBe(true);

    // Moved instance displacement exact in SI metres
    expect(diff.moved[0]?.translationDeltaM).toBeCloseTo(0.15, 6);
    expect(diff.moved[0]?.poseChanged).toBe(true);

    // Modified instance tracks both material and parameter changes
    expect(diff.modified[0]?.materialChange).toEqual({
      beforeMaterialId: "al6061",
      afterMaterialId: "steel",
    });
    expect(diff.modified[0]?.parameterChanges).toHaveLength(1);
    expect(diff.modified[0]?.parameterChanges[0]).toMatchObject({
      name: "length",
      unit: "m",
      beforeValue: 0.2,
      afterValue: 0.4,
      badge: "declared",
    });

    // Mass & CoM numeric deltas
    // Base: 20 + 2 + 1 = 23 kg; Preview (with tail-1 removed): 20 + 8 + 2 = 30 kg -> +7 kg
    const massRow = diff.numericDeltas.find((r) => r.id === "mass");
    expect(massRow).toBeDefined();
    expect(massRow?.beforeValue).toBeCloseTo(23, 6);
    expect(massRow?.afterValue).toBeCloseTo(30, 6);
    expect(massRow?.deltaValue).toBeCloseTo(7, 6);
    expect(massRow?.unit).toBe("kg");
    // Weakest input badge: steel density & overridden length are "declared"
    expect(massRow?.badge).toBe("declared");

    // CoM height Z: base 2.6/23 ≈ 0.113043 m -> preview (20*0.1 + 8*0.25 + 2*0.45)/30 = 4.9/30 ≈ 0.163333 m
    const comZRow = diff.numericDeltas.find((r) => r.id === "com_z");
    expect(comZRow?.beforeValue).toBeCloseTo(2.6 / 23, 5);
    expect(comZRow?.afterValue).toBeCloseTo(4.9 / 30, 5);
    expect(comZRow?.unit).toBe("m");
    expect(comZRow?.changed).toBe(true);

    // Part count: 3 -> 3 (1 added, 1 removed)
    const partCountRow = diff.numericDeltas.find((r) => r.id === "part_count");
    expect(partCountRow?.beforeValue).toBe(3);
    expect(partCountRow?.afterValue).toBe(3);
    expect(partCountRow?.deltaFormatted).toBe("±0");
    expect(partCountRow?.unit).toBe("개");
    expect(partCountRow?.badge).toBe("sim");

    // Command count = 5 edits in batch
    const cmdRow = diff.numericDeltas.find((r) => r.id === "command_count");
    expect(cmdRow?.afterValue).toBe(5);
    expect(cmdRow?.unit).toBe("건");
  });

  it("prefers core-computed mass_properties snapshots when provided (D4) and propagates weakest input badge", () => {
    const rawBase: RawMassSummaryJson = {
      badge: "sim",
      computed_by: "kinetra_engine.compiler.compile_thrust",
      dry: { mass_kg: 12.5, center_of_mass_m: { x: 0, y: 0, z: 0.25 } },
      input_badges: ["cite", "default"],
    };
    const rawPreview: RawMassSummaryJson = {
      badge: "sim",
      computed_by: "kinetra_engine.compiler.compile_thrust",
      dry: { mass_kg: 14.0, center_of_mass_m: { x: 0.05, y: 0, z: 0.3 } },
      with_propellant: { mass_kg: 16.5, center_of_mass_m: { x: 0.04, y: 0, z: 0.32 } },
      input_badges: ["cite", "declared"],
    };

    const proposal: AgentProposal = {
      ...makeRichProposal(),
      baseMass: coreMassFromQueryJson(rawBase),
      previewMass: coreMassFromQueryJson(rawPreview),
    };

    const diff = computeProposalGhostDiff(proposal);
    const massRow = diff.numericDeltas.find((r) => r.id === "mass");
    expect(massRow?.beforeValue).toBe(12.5);
    expect(massRow?.afterValue).toBe(16.5);
    expect(massRow?.deltaValue).toBe(4);
    expect(massRow?.badge).toBe("declared");
    expect(weakestBadge(["sim", "cite", "default"])).toBe("default");
    expect(weakestBadge(["cite", "estimate", "declared"])).toBe("estimate");
  });

  it("downgrades analytic mass badge to estimate when any instance lacks material or shape", () => {
    const base = makeBaseProject();
    const partialProject: Project = {
      ...base,
      design: {
        ...base.design!,
        instances: [
          ...base.design!.instances!,
          makeInstance("unknown-1", "chassis", null, { x: 0.8, y: 0, z: 0.1 }),
        ],
      },
    };
    const est = resolveProjectMassEstimate(partialProject);
    expect(est).not.toBeNull();
    expect(est?.partial).toBe(true);
    expect(est?.badge).toBe("estimate");
  });
});

describe("G-03b non-mutating review lifecycle (apply / reject / confirmation gates / undo)", () => {
  it("never auto-accepts and enforces deletion and out-of-catalog confirmation before emitting Publish", () => {
    const proposal = makeRichProposal({ withRemoval: true, withOutOfCatalog: true });
    let state = createProposalReviewState(proposal);

    // Starts in previewing, zero emitted commands
    expect(state.status).toBe("previewing");
    expect(state.ghostVisible).toBe(true);
    expect(state.emittedPublish).toBeNull();

    // Gate refuses apply while removals and out-of-catalog are unconfirmed
    expect(canConfirmProposalApply(state).allowed).toBe(false);
    const blockedAttempt = proposalReviewReducer(state, {
      type: "confirm_apply",
      commandId: "cmd-blocked",
    });
    expect(blockedAttempt.status).toBe("previewing");
    expect(blockedAttempt.emittedPublish).toBeNull();

    // Confirm removals only -> still gated by out-of-catalog finding
    state = proposalReviewReducer(state, { type: "set_removals_confirmed", confirmed: true });
    expect(canConfirmProposalApply(state).allowed).toBe(false);

    // Confirm out-of-catalog finding -> gate opens
    state = proposalReviewReducer(state, {
      type: "toggle_ooc_confirmed",
      findingId: "ooc-thruster-8kn",
      confirmed: true,
    });
    expect(canConfirmProposalApply(state).allowed).toBe(true);

    // Explicit confirm_apply emits exactly one Publish message with base_revision and origin="agent"
    state = proposalReviewReducer(state, {
      type: "confirm_apply",
      commandId: "cmd-apply-1",
      origin: "agent",
    });
    expect(state.status).toBe("accepted");
    expect(state.ghostVisible).toBe(false);
    expect(state.emittedPublish).toEqual({
      type: "publish",
      id: "cmd-apply-1",
      base_revision: 4,
      command: proposal.command,
      origin: "agent",
    });

    // Undo after acceptance emits a wire Request(undo)
    state = proposalReviewReducer(state, {
      type: "request_undo",
      requestId: "req-undo-1",
    });
    expect(state.status).toBe("undone");
    expect(state.emittedUndo).toEqual({
      type: "request",
      id: "req-undo-1",
      action: "undo",
      origin: "mouse",
    });
  });

  it("reject clears ghost preview and emits zero Publish messages", () => {
    const proposal = makeRichProposal();
    const initial = createProposalReviewState(proposal);
    const rejected = proposalReviewReducer(initial, { type: "reject" });

    expect(rejected.status).toBe("rejected");
    expect(rejected.ghostVisible).toBe(false);
    expect(rejected.emittedPublish).toBeNull();
  });
});

describe("G-03b GhostViewportOverlay and ProposalGhostCard DOM contract", () => {
  it("projects and renders translucent ghost faces for added, moved, modified, and removed instances plus CoM shift", () => {
    const proposal = makeRichProposal({ withRemoval: true });
    const diff = computeProposalGhostDiff(proposal);
    const camera = createDefaultCamera();
    const onSelectGhost = vi.fn();

    const projected = projectProposalGhostOverlay(diff, camera, VIEWPORT);
    expect(projected.items).toHaveLength(4);
    const movedProjected = projected.items.find((i) => i.id === "chassis-1");
    expect(movedProjected?.kind).toBe("moved");
    expect(movedProjected?.originQuads.length).toBeGreaterThan(0);
    expect(movedProjected?.displacementArrow).not.toBeNull();
    expect(projected.comShift).not.toBeNull();
    expect(projected.comShift!.shiftM).toBeGreaterThan(0);

    act(() => {
      root.render(
        <GhostViewportOverlay
          diff={diff}
          camera={camera}
          viewport={VIEWPORT}
          highlightedInstanceId="thruster-1"
          onSelectGhostInstance={onSelectGhost}
        />,
      );
    });

    const layer = container.querySelector('[data-layer="proposal-ghost"]');
    expect(layer).not.toBeNull();
    expect(layer?.getAttribute("data-ghost-added")).toBe("1");
    expect(layer?.getAttribute("data-ghost-moved")).toBe("1");
    expect(layer?.getAttribute("data-ghost-modified")).toBe("1");
    expect(layer?.getAttribute("data-ghost-removed")).toBe("1");

    const addedNode = container.querySelector('[data-ghost-instance="thruster-1"]');
    expect(addedNode?.getAttribute("data-ghost-kind")).toBe("added");
    expect(addedNode?.getAttribute("data-ghost-highlighted")).toBe("true");
    expect(container.querySelector('[data-ghost-label="thruster-1"]')?.textContent).toBe(
      "+ thruster-1",
    );
    expect(container.querySelector('[data-ghost-label="tail-1"]')?.textContent).toBe("− tail-1");
    expect(container.querySelector('[data-ghost-displacement="1"]')).not.toBeNull();
    expect(container.querySelector('[data-ghost-com-shift="1"]')).not.toBeNull();
    expect(container.querySelector('[data-ghost-com-label="1"]')?.textContent).toContain("CoM Δ");

    act(() => {
      addedNode?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onSelectGhost).toHaveBeenCalledWith("thruster-1");

    // visible=false unrenders ghost overlay cleanly
    act(() => {
      root.render(
        <GhostViewportOverlay diff={diff} camera={camera} viewport={VIEWPORT} visible={false} />,
      );
    });
    expect(container.querySelector('[data-layer="proposal-ghost"]')).toBeNull();
  });

  it("renders ProposalGhostCard with numeric delta table, ValueBadges, non-verdict explanation, and interactive apply/reject/undo", () => {
    const proposal = makeRichProposal({ withRemoval: true, withOutOfCatalog: true });
    const baseSnapshotBefore = JSON.stringify(proposal.baseProject);
    const onApply = vi.fn<(publish: Publish, prop: AgentProposal) => void>();
    const onReject = vi.fn();
    const onUndo = vi.fn<(req: Request, prop: AgentProposal) => void>();
    const onGhostToggle = vi.fn();
    const onHighlight = vi.fn();
    const onInspectBadge = vi.fn();

    act(() => {
      root.render(
        <ProposalGhostCard
          proposal={proposal}
          onApply={onApply}
          onReject={onReject}
          onUndo={onUndo}
          onGhostVisibilityChange={onGhostToggle}
          onHighlightInstance={onHighlight}
          onInspectBadge={onInspectBadge}
        />,
      );
    });

    const card = container.querySelector('[data-proposal-card="prop-1"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute("data-proposal-status")).toBe("previewing");
    expect(card?.getAttribute("data-ghost-visible")).toBe("true");

    // Honesty banner & non-verdict explanation label present (V1)
    expect(container.querySelector('[data-proposal-preview-note="1"]')?.textContent).toContain(
      GHOST_PREVIEW_HONESTY_NOTE,
    );
    expect(container.querySelector('[data-explanation-label="1"]')?.textContent).toContain(
      PROPOSAL_EXPLANATION_LABEL,
    );

    // Numeric delta rows show units & ValueBadges
    expect(container.querySelector('[data-delta-row="mass"]')?.textContent).toContain("kg");
    expect(container.querySelector('[data-delta-row="com_z"]')?.textContent).toContain("m");
    expect(container.querySelector('[data-delta-row="part_count"]')?.textContent).toContain("개");
    expect(container.querySelector('[data-delta-row="command_count"]')?.textContent).toContain("건");

    // Clicking a ValueBadge opens provenance inspection without being disabled
    const massBadge = container.querySelector<HTMLButtonElement>(
      '[data-delta-row="mass"] .kin-value-badge',
    );
    expect(massBadge).not.toBeNull();
    act(() => {
      massBadge?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onInspectBadge).toHaveBeenCalledTimes(1);

    // Apply button is initially disabled until both removal & out-of-catalog checkboxes are confirmed
    const applyBtn = container.querySelector<HTMLButtonElement>('[data-proposal-ctl="apply"]');
    expect(applyBtn?.disabled).toBe(true);
    expect(onApply).not.toHaveBeenCalled();

    // Toggle ghost preview off and back on
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-proposal-ctl="toggle-ghost"]',
    );
    act(() => {
      toggleBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onGhostToggle).toHaveBeenLastCalledWith(false);
    expect(card?.getAttribute("data-ghost-visible")).toBe("false");

    // Confirm removal and out-of-catalog findings
    const removalCheck = container.querySelector<HTMLInputElement>(
      '[data-proposal-ctl="confirm-removals"]',
    );
    const oocCheck = container.querySelector<HTMLInputElement>(
      '[data-proposal-ooc-check="ooc-thruster-8kn"]',
    );
    act(() => {
      removalCheck?.click();
      oocCheck?.click();
    });
    expect(applyBtn?.disabled).toBe(false);

    // Click apply -> emits Publish, transitions to accepted, baseProject remains unmutated
    act(() => {
      applyBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onApply).toHaveBeenCalledTimes(1);
    const emittedPublish = onApply.mock.calls[0]![0];
    expect(emittedPublish.type).toBe("publish");
    expect(emittedPublish.base_revision).toBe(4);
    expect(emittedPublish.command).toEqual(proposal.command);
    expect(JSON.stringify(proposal.baseProject)).toBe(baseSnapshotBefore);
    expect(card?.getAttribute("data-proposal-status")).toBe("accepted");

    // Click undo -> emits Request(undo)
    const undoBtn = container.querySelector<HTMLButtonElement>('[data-proposal-ctl="undo"]');
    expect(undoBtn).not.toBeNull();
    act(() => {
      undoBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onUndo.mock.calls[0]![0]).toMatchObject({ type: "request", action: "undo" });
    expect(card?.getAttribute("data-proposal-status")).toBe("undone");

    // No forbidden verdict language anywhere in card
    const cardText = card?.textContent ?? "";
    for (const forbidden of FORBIDDEN_PROPOSAL_VERDICT_TERMS) {
      expect(cardText).not.toContain(forbidden);
    }
  });

  it("handles reject action cleanly without calling onApply or mutating Project", () => {
    const proposal = makeRichProposal();
    const baseSnapshotBefore = JSON.stringify(proposal.baseProject);
    const onApply = vi.fn();
    const onReject = vi.fn();

    act(() => {
      root.render(
        <ProposalGhostCard proposal={proposal} onApply={onApply} onReject={onReject} />,
      );
    });

    const rejectBtn = container.querySelector<HTMLButtonElement>('[data-proposal-ctl="reject"]');
    act(() => {
      rejectBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onApply).not.toHaveBeenCalled();
    expect(JSON.stringify(proposal.baseProject)).toBe(baseSnapshotBefore);
    expect(container.querySelector('[data-proposal-rejected-note="1"]')?.textContent).toContain(
      "설계는 바뀌지 않았습니다",
    );
  });

  it("uses @kinetra/ui tokens exclusively in proposal.css (zero raw hex/rgb colour literals)", () => {
    const css = readFileSync(join(STUDIO_DIR, "src", "proposal", "proposal.css"), "utf8");
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
  });
});
