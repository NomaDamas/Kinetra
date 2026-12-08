/**
 * Agent proposal ghost-preview contract, diff engine, numeric delta table, and
 * non-mutating lifecycle state machine (`G-03b`, issue #149).
 *
 * Bridges:
 * - `packages/engine/src/kinetra_engine/agent/proposal.py` (`G-03a`: `Proposal`, `ProposedCall`,
 *   `Explanation`, `EXPLANATION_LABEL`, `VERDICT_NOTICE`)
 * - `packages/engine/src/kinetra_engine/agent/guard.py` (`G-04`: `OutOfCatalog`)
 * - `packages/engine/src/kinetra_engine/agent/query_tools.py` (`G-02b`: `mass_properties` JSON)
 * - `packages/core/src/kinetra_core/protocol.py` (`C-05a`: `Publish`, `Request(undo)`)
 *
 * Invariants (`docs/plan/values.md` V1, V2, V5; `docs/architecture/client-adapter.md` C1, D1, D4, D7):
 * - Pure computation: comparing `baseProject` vs `previewProject` NEVER mutates either `Project` (D1).
 * - Ghost state is local preview only (D7) and emits zero wire commands until the user explicitly confirms.
 * - No auto-accept (issue #149 out-of-scope / G-03a rule): a proposal starts in `"proposed"` or `"previewing"`
 *   and only transitions to `"accepted"` when the user explicitly clicks apply/accept.
 * - Every numeric delta row carries its SI unit and provenance `ValueBadgeKind` (`sim`, `cite`, `default`,
 *   `declared`, `estimate`) plus optional modifier (e.g. `카탈로그 밖`).
 * - Agent explanations are ALWAYS structurally marked `isVerdict: false` with `EXPLANATION_LABEL` (V1).
 * - Zero hardcoded gravity literals anywhere in client code (`test_bodies.py`).
 */

import type {
  Badge,
  Command,
  CommandBatch,
  Instance,
  Material,
  Origin,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  Request,
  ShapeComponent,
  WorldPosition,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import {
  add3,
  buildPickableInstances,
  distance3,
  evaluateAxisExpr,
  normalizeQuat,
  resolveParameterMap,
  rotateVec3ByQuat,
  type PickableInstance,
  type Vec3,
} from "../viewport/index.ts";
import { buildPublishMessage, buildUndoRedoRequest, quatAngleBetween } from "../gizmo/index.ts";

/** Fixed structural label from `kinetra_engine.agent.proposal.EXPLANATION_LABEL` (V1). */
export const PROPOSAL_EXPLANATION_LABEL =
  "에이전트 설명이며 판정이 아닙니다. 판정은 실행 뒤 시뮬로만 나옵니다" as const;

/** Fixed notice from `kinetra_engine.agent.proposal.VERDICT_NOTICE` when sentences were stripped. */
export const PROPOSAL_VERDICT_NOTICE = "판정은 실행 뒤 시뮬로만 나옵니다" as const;

/** Honesty notice displayed whenever a ghost preview is shown (D1, D7, V1). */
export const GHOST_PREVIEW_HONESTY_NOTE =
  "뷰포트에 적용 후 모습을 반투명 고스트로 겹쳐 보여 주는 중입니다. 수락하기 전까지 설계는 바뀌지 않습니다." as const;

/**
 * Terms that belong strictly to L2 verdicts or unsafe auto-verdict claims and must not appear
 * in proposal preview chrome (`docs/plan/values.md` V1).
 */
export const FORBIDDEN_PROPOSAL_VERDICT_TERMS = [
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
  "판정 통과",
  "자동 수락",
  "현실과 동일",
] as const;

/** Badge strength ordering from `kinetra_engine.statics.twr.BADGE_STRENGTH` (strongest first). */
export const BADGE_STRENGTH_ORDER: readonly ValueBadgeKind[] = [
  "sim",
  "cite",
  "default",
  "declared",
  "estimate",
] as const;

export function weakestBadge(badges: Iterable<ValueBadgeKind>): ValueBadgeKind {
  let worstIdx = -1;
  for (const badge of badges) {
    const idx = BADGE_STRENGTH_ORDER.indexOf(badge);
    if (idx > worstIdx) {
      worstIdx = idx;
    }
  }
  return worstIdx >= 0 ? BADGE_STRENGTH_ORDER[worstIdx]! : "estimate";
}

// ---------------------------------------------------------------------------
// G-03a / G-04 / G-02b proposal payload types
// ---------------------------------------------------------------------------

/** Mirrors `kinetra_engine.agent.guard.OutOfCatalog.to_json()`. */
export interface OutOfCatalogFinding {
  readonly id: string;
  readonly kind: "thrust" | "differs" | "spec" | "material";
  readonly instance: string;
  readonly definition: string;
  readonly definition_hash: string;
  readonly field: string;
  /** e.g. `"카탈로그 밖 · 사용자 선언"` or `"카탈로그와 다름"`. */
  readonly label: string;
  readonly message: string;
}

/** Mirrors `kinetra_engine.agent.proposal.ProposedCall` serialized for the client. */
export interface ProposedCallItem {
  readonly tool: string;
  readonly summary: string;
  readonly command?: Command;
  readonly effects?: Readonly<Record<string, unknown>>;
  readonly out_of_catalog?: readonly OutOfCatalogFinding[];
}

/** Mirrors `kinetra_engine.agent.proposal.Explanation.to_json()` (V1). */
export interface ProposalExplanation {
  readonly by?: "agent";
  readonly is_verdict: false;
  readonly label: string;
  readonly text: string;
  readonly notice?: string;
  readonly verdict_like_removed?: number;
}

/**
 * Optional core-computed mass/CoM snapshot (matches `query_tools.mass_summary` JSON or
 * simplified core-derived struct). When provided for both base and preview projects, the
 * delta table uses the core's exact numbers verbatim (`client-adapter.md` D4).
 */
export interface CoreMassSnapshot {
  readonly dryMassKg: number;
  readonly dryCenterOfMassM: Vec3;
  readonly wetMassKg?: number;
  readonly wetCenterOfMassM?: Vec3;
  readonly badge: ValueBadgeKind;
  readonly inputBadges?: readonly ValueBadgeKind[];
  readonly computedBy?: string;
}

/** Raw JSON shape emitted by `kinetra_engine.agent.query_tools.mass_summary`. */
export interface RawMassSummaryJson {
  readonly badge?: Badge;
  readonly computed_by?: string;
  readonly dry: {
    readonly mass_kg: number;
    readonly center_of_mass_m: { readonly x: number; readonly y: number; readonly z: number };
  };
  readonly with_propellant?: {
    readonly mass_kg: number;
    readonly center_of_mass_m: { readonly x: number; readonly y: number; readonly z: number };
  };
  readonly input_badges?: readonly Badge[];
}

/** Parse `query_tools.mass_summary` JSON into `CoreMassSnapshot` preserving weakest input badge. */
export function coreMassFromQueryJson(raw: RawMassSummaryJson): CoreMassSnapshot {
  const inputBadges: readonly ValueBadgeKind[] = raw.input_badges
    ? [...raw.input_badges]
    : raw.badge
      ? [raw.badge]
      : ["sim"];
  return {
    dryMassKg: raw.dry.mass_kg,
    dryCenterOfMassM: { ...raw.dry.center_of_mass_m },
    wetMassKg: raw.with_propellant?.mass_kg,
    wetCenterOfMassM: raw.with_propellant
      ? { ...raw.with_propellant.center_of_mass_m }
      : undefined,
    badge: inputBadges.length > 0 ? weakestBadge(inputBadges) : (raw.badge ?? "sim"),
    inputBadges,
    computedBy: raw.computed_by,
  };
}

/**
 * Complete validated, unapplied agent proposal bundle handed to the Ghost Preview (`G-03b`).
 * Mirrors `kinetra_engine.agent.proposal.Proposal` (`G-03a`).
 */
export interface AgentProposal {
  readonly id: string;
  readonly title: string;
  readonly request: string;
  readonly baseRevision: number;
  readonly baseProject: Project;
  readonly previewProject: Project;
  readonly command: CommandBatch | Command;
  readonly calls: readonly ProposedCallItem[];
  readonly explanation?: ProposalExplanation;
  /** Optional core-computed mass properties for `baseProject` (D4 preferred source). */
  readonly baseMass?: CoreMassSnapshot | null;
  /** Optional core-computed mass properties for `previewProject` (D4 preferred source). */
  readonly previewMass?: CoreMassSnapshot | null;
}

// ---------------------------------------------------------------------------
// Instance-level ghost diff types
// ---------------------------------------------------------------------------

export type GhostChangeKind = "added" | "removed" | "moved" | "modified";

export interface ParameterDiffEntry {
  readonly name: string;
  readonly unit: string;
  readonly beforeValue: number | null;
  readonly afterValue: number | null;
  readonly badge: ValueBadgeKind;
}

export interface MaterialDiffEntry {
  readonly beforeMaterialId: string | null;
  readonly afterMaterialId: string | null;
}

export interface PartRelinkDiffEntry {
  readonly beforePartId: string;
  readonly afterPartId: string;
}

export interface GhostInstanceDiff {
  readonly id: string;
  readonly kind: GhostChangeKind;
  readonly partId: string;
  readonly partName: string;
  /** Pickable geometry in `baseProject` (null for `added`). */
  readonly before: PickableInstance | null;
  /** Pickable geometry in `previewProject` (null for `removed`). */
  readonly after: PickableInstance | null;
  /** Euclidean displacement magnitude [m] between before and after poses (`0` for added/removed). */
  readonly translationDeltaM: number;
  /** Shortest rotation angle [rad] between before and after orientations (`0` for added/removed). */
  readonly rotationDeltaRad: number;
  readonly poseChanged: boolean;
  readonly materialChange: MaterialDiffEntry | null;
  readonly partChange: PartRelinkDiffEntry | null;
  readonly parameterChanges: readonly ParameterDiffEntry[];
  readonly outOfCatalog: readonly OutOfCatalogFinding[];
}

// ---------------------------------------------------------------------------
// Numeric delta table types (mass, CoM, part/joint/actuator counts, out-of-catalog)
// ---------------------------------------------------------------------------

export type NumericDeltaMetricId =
  | "mass"
  | "com_x"
  | "com_y"
  | "com_z"
  | "com_shift"
  | "part_count"
  | "joint_count"
  | "actuator_count"
  | "command_count";

export interface NumericDeltaRow {
  readonly id: NumericDeltaMetricId;
  readonly label: string;
  readonly beforeValue: number | null;
  readonly afterValue: number | null;
  readonly deltaValue: number | null;
  readonly beforeFormatted: string;
  readonly afterFormatted: string;
  readonly deltaFormatted: string;
  readonly unit: string;
  readonly badge: ValueBadgeKind;
  /** Optional ValueBadge modifier prefix (e.g. `"카탈로그 밖"`). */
  readonly badgeModifier?: string;
  /** Short provenance explanation shown on inspection or tooltip. */
  readonly sourceNote: string;
  readonly changed: boolean;
}

export interface ComputedMassEstimate {
  readonly massKg: number;
  readonly centerOfMassM: Vec3;
  readonly badge: ValueBadgeKind;
  readonly inputBadges: readonly ValueBadgeKind[];
  readonly sourceNote: string;
  readonly partial: boolean;
}

export interface ProposalGhostDiff {
  readonly baseRevision: number;
  readonly added: readonly GhostInstanceDiff[];
  readonly removed: readonly GhostInstanceDiff[];
  readonly moved: readonly GhostInstanceDiff[];
  readonly modified: readonly GhostInstanceDiff[];
  /** Unchanged instances kept for context rendering. */
  readonly unchangedIds: readonly string[];
  /** All changed instance diffs in deterministic order (added, moved, modified, removed). */
  readonly allChanges: readonly GhostInstanceDiff[];
  /** Whether the proposal deletes any instance (requires explicit confirmation in UI). */
  readonly hasRemovals: boolean;
  /** Aggregate out-of-catalog findings carried by the proposal's calls. */
  readonly outOfCatalog: readonly OutOfCatalogFinding[];
  readonly baseMass: ComputedMassEstimate | null;
  readonly previewMass: ComputedMassEstimate | null;
  readonly beforeInstanceCount: number;
  readonly afterInstanceCount: number;
  readonly beforeJointCount: number;
  readonly afterJointCount: number;
  readonly beforeActuatorCount: number;
  readonly afterActuatorCount: number;
  readonly commandCount: number;
  /** Structured numeric delta table with SI units and provenance ValueBadges. */
  readonly numericDeltas: readonly NumericDeltaRow[];
  readonly hasChanges: boolean;
}

// ---------------------------------------------------------------------------
// Analytic primitive mass/CoM fallback (mirrors `kinetra_engine.parts.mass`)
// ---------------------------------------------------------------------------

const POSE_TRANSLATION_EPSILON_M = 1e-6;
const POSE_ROTATION_EPSILON_RAD = 1e-6;
const PARAM_EPSILON = 1e-9;

function resolveParamQuantity(
  part: PartDef | undefined,
  instParams: readonly ParamValue[] | undefined,
  name: string,
): { readonly value: number; readonly badge: ValueBadgeKind } | null {
  const override = instParams?.find((p) => p.name === name);
  if (override) {
    return { value: override.value, badge: override.badge };
  }
  const def = part?.parameters?.find((p) => p.name === name);
  if (def) {
    return { value: def.default.value, badge: def.default.badge };
  }
  return null;
}

function componentVolumeM3(
  comp: ShapeComponent,
  params: Readonly<Record<string, number>>,
): number {
  const p = comp.primitive;
  if (p.kind === "box") {
    const sx = evaluateAxisExpr(p.size_x, params);
    const sy = evaluateAxisExpr(p.size_y, params);
    const sz = evaluateAxisExpr(p.size_z, params);
    return sx > 0 && sy > 0 && sz > 0 ? sx * sy * sz : 0;
  }
  if (p.kind === "cylinder") {
    const r = evaluateAxisExpr(p.radius, params);
    const l = evaluateAxisExpr(p.length, params);
    return r > 0 && l > 0 ? Math.PI * r * r * l : 0;
  }
  const r = evaluateAxisExpr(p.radius, params);
  return r > 0 ? (4 / 3) * Math.PI * r * r * r : 0;
}

interface InstanceMassResult {
  readonly massKg: number;
  readonly worldComM: Vec3;
  readonly inputBadges: readonly ValueBadgeKind[];
}

function computeInstanceAnalyticMass(
  inst: Instance,
  partMap: ReadonlyMap<string, PartDef>,
  materialMap: ReadonlyMap<string, Material>,
): InstanceMassResult | null {
  const part = partMap.get(inst.part);
  if (!part?.shape || part.shape.components.length === 0) return null;

  const params = resolveParameterMap(part, inst.parameters);
  const orientation = normalizeQuat(inst.pose.orientation);
  const position = inst.pose.position;

  let netVolume = 0;
  let weightedLocalX = 0;
  let weightedLocalY = 0;
  let weightedLocalZ = 0;

  for (const comp of part.shape.components) {
    const vol = componentVolumeM3(comp, params);
    if (vol <= 0) continue;
    const sign = (comp.operation ?? "add") === "subtract" ? -1 : 1;
    const signedVol = sign * vol;
    const lx = evaluateAxisExpr(comp.position.x, params);
    const ly = evaluateAxisExpr(comp.position.y, params);
    const lz = evaluateAxisExpr(comp.position.z, params);
    netVolume += signedVol;
    weightedLocalX += signedVol * lx;
    weightedLocalY += signedVol * ly;
    weightedLocalZ += signedVol * lz;
  }

  if (!(netVolume > 0)) return null;

  const localCom: Vec3 = {
    x: weightedLocalX / netVolume,
    y: weightedLocalY / netVolume,
    z: weightedLocalZ / netVolume,
  };
  const worldComM = add3(rotateVec3ByQuat(localCom, orientation), position);

  const badges = new Set<ValueBadgeKind>([part.shape.badge, inst.pose.badge]);
  for (const pDef of part.parameters ?? []) {
    const override = inst.parameters?.find((pv) => pv.name === pDef.name);
    badges.add(override ? override.badge : pDef.default.badge);
  }

  let massKg: number;
  if (part.mass_parameter) {
    const massParam = resolveParamQuantity(part, inst.parameters, part.mass_parameter);
    if (!massParam || !(massParam.value > 0)) return null;
    massKg = massParam.value;
    badges.add(massParam.badge);
  } else {
    const mat = inst.material ? materialMap.get(inst.material) : undefined;
    if (!mat || !(mat.density.value > 0)) return null;
    massKg = mat.density.value * netVolume;
    badges.add(mat.density.badge);
  }

  return {
    massKg,
    worldComM,
    inputBadges: [...badges],
  };
}

/**
 * Compute assembly mass & world CoM from a `Project` using either a core-computed
 * `CoreMassSnapshot` (preferred, D4) or closed-form analytic primitive integration
 * (matching `kinetra_engine.parts.mass` when core snapshot is not attached).
 *
 * Returns `null` when the project has no instances with resolvable mass.
 */
export function resolveProjectMassEstimate(
  project: Project,
  coreSnapshot?: CoreMassSnapshot | null,
): ComputedMassEstimate | null {
  if (coreSnapshot) {
    const massKg = coreSnapshot.wetMassKg ?? coreSnapshot.dryMassKg;
    const com = coreSnapshot.wetCenterOfMassM ?? coreSnapshot.dryCenterOfMassM;
    const inputBadges =
      coreSnapshot.inputBadges && coreSnapshot.inputBadges.length > 0
        ? coreSnapshot.inputBadges
        : [coreSnapshot.badge];
    return {
      massKg,
      centerOfMassM: com,
      badge: coreSnapshot.badge,
      inputBadges,
      sourceNote: coreSnapshot.computedBy ?? "코어 질량·무게중심 계산 (L0 해석 계산)",
      partial: false,
    };
  }

  const instances = project.design?.instances ?? [];
  if (instances.length === 0) {
    return {
      massKg: 0,
      centerOfMassM: { x: 0, y: 0, z: 0 },
      badge: "sim",
      inputBadges: ["sim"],
      sourceNote: "인스턴스 없음 (0 kg)",
      partial: false,
    };
  }

  const partMap = new Map<string, PartDef>();
  for (const part of project.design?.parts ?? []) {
    partMap.set(part.id, part);
  }
  const materialMap = new Map<string, Material>();
  for (const mat of project.design?.materials ?? []) {
    materialMap.set(mat.id, mat);
  }

  let totalMass = 0;
  let sumMx = 0;
  let sumMy = 0;
  let sumMz = 0;
  let resolvedCount = 0;
  const allInputBadges = new Set<ValueBadgeKind>();

  for (const inst of instances) {
    const m = computeInstanceAnalyticMass(inst, partMap, materialMap);
    if (!m) continue;
    resolvedCount += 1;
    totalMass += m.massKg;
    sumMx += m.massKg * m.worldComM.x;
    sumMy += m.massKg * m.worldComM.y;
    sumMz += m.massKg * m.worldComM.z;
    for (const b of m.inputBadges) {
      allInputBadges.add(b);
    }
  }

  if (resolvedCount === 0 || !(totalMass > 0)) return null;

  const partial = resolvedCount < instances.length;
  // When any instance lacks resolvable material/shape, downgrade badge to "estimate" so we never overstate confidence (V1/V5).
  const badge: ValueBadgeKind = partial ? "estimate" : weakestBadge(allInputBadges);

  return {
    massKg: totalMass,
    centerOfMassM: {
      x: sumMx / totalMass,
      y: sumMy / totalMass,
      z: sumMz / totalMass,
    },
    badge,
    inputBadges: [...allInputBadges],
    sourceNote: partial
      ? `형상·재질이 있는 부품 ${resolvedCount}/${instances.length}개 기준 해석 추정`
      : "형상 레시피·밀도·자세 기반 해석 계산 (L0)",
    partial,
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers (SI units, signed deltas, clean zero)
// ---------------------------------------------------------------------------

function cleanZero(n: number, threshold = 5e-7): number {
  return Math.abs(n) < threshold ? 0 : n;
}

export function formatMassKg(kg: number): string {
  if (!Number.isFinite(kg)) return "–";
  const v = cleanZero(kg, 5e-5);
  const abs = Math.abs(v);
  if (abs === 0) return "0";
  if (abs >= 100) return v.toFixed(1);
  if (abs >= 1) return v.toFixed(2);
  return v.toFixed(3);
}

export function formatSignedMassKg(deltaKg: number): string {
  if (!Number.isFinite(deltaKg)) return "–";
  const v = cleanZero(deltaKg, 5e-5);
  if (v === 0) return "±0";
  const sign = v > 0 ? "+" : "-";
  return `${sign}${formatMassKg(Math.abs(v))}`;
}

export function formatCoordM(m: number): string {
  if (!Number.isFinite(m)) return "–";
  const v = cleanZero(m, 5e-4);
  return v.toFixed(3);
}

export function formatSignedCoordM(deltaM: number): string {
  if (!Number.isFinite(deltaM)) return "–";
  const v = cleanZero(deltaM, 5e-4);
  if (v === 0) return "±0.000";
  const sign = v > 0 ? "+" : "-";
  return `${sign}${Math.abs(v).toFixed(3)}`;
}

export function formatSignedInteger(delta: number): string {
  if (!Number.isFinite(delta)) return "–";
  const rounded = Math.trunc(delta);
  if (rounded === 0) return "±0";
  return rounded > 0 ? `+${rounded}` : `${rounded}`;
}

export function countCommandsInCommand(command: CommandBatch | Command): number {
  if (command.type === "batch") {
    return command.commands.length;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Core diff engine: `computeProposalGhostDiff`
// ---------------------------------------------------------------------------

function diffInstanceParameters(
  beforeInst: Instance,
  afterInst: Instance,
  beforePart: PartDef | undefined,
  afterPart: PartDef | undefined,
): readonly ParameterDiffEntry[] {
  const beforeMap = new Map<string, ParamValue>();
  for (const p of beforeInst.parameters ?? []) {
    beforeMap.set(p.name, p);
  }
  const afterMap = new Map<string, ParamValue>();
  for (const p of afterInst.parameters ?? []) {
    afterMap.set(p.name, p);
  }

  const names = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);
  const sortedNames = [...names].sort((a, b) => a.localeCompare(b));
  const diffs: ParameterDiffEntry[] = [];

  for (const name of sortedNames) {
    const bp = beforeMap.get(name);
    const ap = afterMap.get(name);
    const bDef = beforePart?.parameters?.find((d) => d.name === name);
    const aDef = afterPart?.parameters?.find((d) => d.name === name);

    const beforeVal = bp ? bp.value : (bDef?.default.value ?? null);
    const afterVal = ap ? ap.value : (aDef?.default.value ?? null);

    if (
      beforeVal !== null &&
      afterVal !== null &&
      Math.abs(beforeVal - afterVal) <= PARAM_EPSILON &&
      Boolean(bp) === Boolean(ap)
    ) {
      continue;
    }

    const unit = ap?.unit ?? bp?.unit ?? aDef?.unit ?? bDef?.unit ?? "1";
    const badge: ValueBadgeKind =
      ap?.badge ?? aDef?.default.badge ?? bp?.badge ?? bDef?.default.badge ?? "declared";

    diffs.push({
      name,
      unit,
      beforeValue: beforeVal,
      afterValue: afterVal,
      badge,
    });
  }

  return diffs;
}

function collectOutOfCatalog(calls: readonly ProposedCallItem[]): readonly OutOfCatalogFinding[] {
  const seen = new Set<string>();
  const out: OutOfCatalogFinding[] = [];
  for (const call of calls) {
    for (const f of call.out_of_catalog ?? []) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      out.push(f);
    }
  }
  return out;
}

/**
 * Pure diff computation comparing `proposal.baseProject` and `proposal.previewProject` (`G-03b`).
 *
 * Classifies every instance into `added`, `removed`, `moved` (pose changed without non-pose edits),
 * `modified` (material, parameters, or part definition changed, optionally with pose change), or
 * `unchanged`. Computes the numeric delta table (mass, CoM X/Y/Z & shift, part/joint/actuator/command
 * counts) with SI units and provenance `ValueBadge` kinds.
 *
 * Never mutates either `Project` (D1).
 */
export function computeProposalGhostDiff(proposal: AgentProposal): ProposalGhostDiff {
  const { baseProject, previewProject } = proposal;

  const basePickables = buildPickableInstances(baseProject);
  const previewPickables = buildPickableInstances(previewProject);

  const basePickMap = new Map<string, PickableInstance>(basePickables.map((p) => [p.id, p]));
  const previewPickMap = new Map<string, PickableInstance>(previewPickables.map((p) => [p.id, p]));

  const baseInstances = baseProject.design?.instances ?? [];
  const previewInstances = previewProject.design?.instances ?? [];
  const baseInstMap = new Map<string, Instance>(baseInstances.map((i) => [i.id, i]));
  const previewInstMap = new Map<string, Instance>(previewInstances.map((i) => [i.id, i]));

  const basePartMap = new Map<string, PartDef>(
    (baseProject.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const previewPartMap = new Map<string, PartDef>(
    (previewProject.design?.parts ?? []).map((p) => [p.id, p]),
  );

  const outOfCatalog = collectOutOfCatalog(proposal.calls);
  const oocByInstance = new Map<string, OutOfCatalogFinding[]>();
  for (const finding of outOfCatalog) {
    const list = oocByInstance.get(finding.instance) ?? [];
    list.push(finding);
    oocByInstance.set(finding.instance, list);
  }

  const added: GhostInstanceDiff[] = [];
  const removed: GhostInstanceDiff[] = [];
  const moved: GhostInstanceDiff[] = [];
  const modified: GhostInstanceDiff[] = [];
  const unchangedIds: string[] = [];

  // Instances present in preview (added, moved, modified, or unchanged)
  for (const afterInst of previewInstances) {
    const beforeInst = baseInstMap.get(afterInst.id);
    const afterPick = previewPickMap.get(afterInst.id) ?? null;
    const instOoc = oocByInstance.get(afterInst.id) ?? [];

    if (!beforeInst) {
      added.push({
        id: afterInst.id,
        kind: "added",
        partId: afterInst.part,
        partName: afterPick?.partName ?? afterInst.part,
        before: null,
        after: afterPick,
        translationDeltaM: 0,
        rotationDeltaRad: 0,
        poseChanged: false,
        materialChange: null,
        partChange: null,
        parameterChanges: [],
        outOfCatalog: instOoc,
      });
      continue;
    }

    const beforePick = basePickMap.get(afterInst.id) ?? null;
    const translationDeltaM = distance3(beforeInst.pose.position, afterInst.pose.position);
    const rotationDeltaRad = quatAngleBetween(
      normalizeQuat(beforeInst.pose.orientation),
      normalizeQuat(afterInst.pose.orientation),
    );
    const poseChanged =
      translationDeltaM > POSE_TRANSLATION_EPSILON_M ||
      rotationDeltaRad > POSE_ROTATION_EPSILON_RAD;

    const materialChange: MaterialDiffEntry | null =
      (beforeInst.material ?? null) === (afterInst.material ?? null)
        ? null
        : {
            beforeMaterialId: beforeInst.material ?? null,
            afterMaterialId: afterInst.material ?? null,
          };

    const partChange: PartRelinkDiffEntry | null =
      beforeInst.part === afterInst.part
        ? null
        : {
            beforePartId: beforeInst.part,
            afterPartId: afterInst.part,
          };

    const parameterChanges = diffInstanceParameters(
      beforeInst,
      afterInst,
      basePartMap.get(beforeInst.part),
      previewPartMap.get(afterInst.part),
    );

    const hasPropertyEdit =
      materialChange !== null || partChange !== null || parameterChanges.length > 0;

    if (hasPropertyEdit) {
      modified.push({
        id: afterInst.id,
        kind: "modified",
        partId: afterInst.part,
        partName: afterPick?.partName ?? afterInst.part,
        before: beforePick,
        after: afterPick,
        translationDeltaM,
        rotationDeltaRad,
        poseChanged,
        materialChange,
        partChange,
        parameterChanges,
        outOfCatalog: instOoc,
      });
    } else if (poseChanged) {
      moved.push({
        id: afterInst.id,
        kind: "moved",
        partId: afterInst.part,
        partName: afterPick?.partName ?? afterInst.part,
        before: beforePick,
        after: afterPick,
        translationDeltaM,
        rotationDeltaRad,
        poseChanged: true,
        materialChange: null,
        partChange: null,
        parameterChanges: [],
        outOfCatalog: instOoc,
      });
    } else {
      unchangedIds.push(afterInst.id);
    }
  }

  // Instances present in base but absent from preview (removed)
  for (const beforeInst of baseInstances) {
    if (previewInstMap.has(beforeInst.id)) continue;
    const beforePick = basePickMap.get(beforeInst.id) ?? null;
    removed.push({
      id: beforeInst.id,
      kind: "removed",
      partId: beforeInst.part,
      partName: beforePick?.partName ?? beforeInst.part,
      before: beforePick,
      after: null,
      translationDeltaM: 0,
      rotationDeltaRad: 0,
      poseChanged: false,
      materialChange: null,
      partChange: null,
      parameterChanges: [],
      outOfCatalog: [],
    });
  }

  const baseMass = resolveProjectMassEstimate(baseProject, proposal.baseMass);
  const previewMass = resolveProjectMassEstimate(previewProject, proposal.previewMass);

  const beforeInstanceCount = baseInstances.length;
  const afterInstanceCount = previewInstances.length;
  const beforeJointCount = baseProject.design?.joints?.length ?? 0;
  const afterJointCount = previewProject.design?.joints?.length ?? 0;
  const beforeActuatorCount = baseProject.design?.actuators?.length ?? 0;
  const afterActuatorCount = previewProject.design?.actuators?.length ?? 0;
  const commandCount = countCommandsInCommand(proposal.command);

  const numericDeltas: NumericDeltaRow[] = [];

  // 1. Mass delta [kg]
  if (baseMass && previewMass) {
    const massBadge = weakestBadge([baseMass.badge, previewMass.badge]);
    const massDelta = previewMass.massKg - baseMass.massKg;
    const hasOutOfCatalogMaterial = outOfCatalog.some(
      (f) => f.kind === "material" || f.kind === "differs",
    );
    numericDeltas.push({
      id: "mass",
      label: "총질량",
      beforeValue: baseMass.massKg,
      afterValue: previewMass.massKg,
      deltaValue: massDelta,
      beforeFormatted: formatMassKg(baseMass.massKg),
      afterFormatted: formatMassKg(previewMass.massKg),
      deltaFormatted: formatSignedMassKg(massDelta),
      unit: "kg",
      badge: massBadge,
      badgeModifier: hasOutOfCatalogMaterial ? "카탈로그 밖" : undefined,
      sourceNote: previewMass.sourceNote,
      changed: Math.abs(massDelta) > 1e-6,
    });

    // 2. Center of Mass height Z [m] and total 3D shift [m]
    const comZDelta = previewMass.centerOfMassM.z - baseMass.centerOfMassM.z;
    numericDeltas.push({
      id: "com_z",
      label: "무게중심 높이 (Z)",
      beforeValue: baseMass.centerOfMassM.z,
      afterValue: previewMass.centerOfMassM.z,
      deltaValue: comZDelta,
      beforeFormatted: formatCoordM(baseMass.centerOfMassM.z),
      afterFormatted: formatCoordM(previewMass.centerOfMassM.z),
      deltaFormatted: formatSignedCoordM(comZDelta),
      unit: "m",
      badge: massBadge,
      sourceNote: previewMass.sourceNote,
      changed: Math.abs(comZDelta) > 1e-6,
    });

    const comXDelta = previewMass.centerOfMassM.x - baseMass.centerOfMassM.x;
    numericDeltas.push({
      id: "com_x",
      label: "무게중심 X",
      beforeValue: baseMass.centerOfMassM.x,
      afterValue: previewMass.centerOfMassM.x,
      deltaValue: comXDelta,
      beforeFormatted: formatCoordM(baseMass.centerOfMassM.x),
      afterFormatted: formatCoordM(previewMass.centerOfMassM.x),
      deltaFormatted: formatSignedCoordM(comXDelta),
      unit: "m",
      badge: massBadge,
      sourceNote: previewMass.sourceNote,
      changed: Math.abs(comXDelta) > 1e-6,
    });

    const comYDelta = previewMass.centerOfMassM.y - baseMass.centerOfMassM.y;
    numericDeltas.push({
      id: "com_y",
      label: "무게중심 Y",
      beforeValue: baseMass.centerOfMassM.y,
      afterValue: previewMass.centerOfMassM.y,
      deltaValue: comYDelta,
      beforeFormatted: formatCoordM(baseMass.centerOfMassM.y),
      afterFormatted: formatCoordM(previewMass.centerOfMassM.y),
      deltaFormatted: formatSignedCoordM(comYDelta),
      unit: "m",
      badge: massBadge,
      sourceNote: previewMass.sourceNote,
      changed: Math.abs(comYDelta) > 1e-6,
    });

    const comShiftM = distance3(baseMass.centerOfMassM, previewMass.centerOfMassM);
    numericDeltas.push({
      id: "com_shift",
      label: "무게중심 이동 거리",
      beforeValue: 0,
      afterValue: comShiftM,
      deltaValue: comShiftM,
      beforeFormatted: "0.000",
      afterFormatted: formatCoordM(comShiftM),
      deltaFormatted: formatSignedCoordM(comShiftM),
      unit: "m",
      badge: massBadge,
      sourceNote: "적용 전·후 3D 무게중심 유클리드 거리",
      changed: comShiftM > 1e-6,
    });
  }

  // 3. Part count (instances)
  const partDelta = afterInstanceCount - beforeInstanceCount;
  numericDeltas.push({
    id: "part_count",
    label: "부품 수",
    beforeValue: beforeInstanceCount,
    afterValue: afterInstanceCount,
    deltaValue: partDelta,
    beforeFormatted: `${beforeInstanceCount}`,
    afterFormatted: `${afterInstanceCount}`,
    deltaFormatted: formatSignedInteger(partDelta),
    unit: "개",
    badge: "sim",
    sourceNote: "설계 인스턴스 목록 직접 집계",
    changed: partDelta !== 0,
  });

  // 4. Joint count (shown when changed or non-zero)
  const jointDelta = afterJointCount - beforeJointCount;
  if (jointDelta !== 0 || beforeJointCount > 0 || afterJointCount > 0) {
    numericDeltas.push({
      id: "joint_count",
      label: "결합 수",
      beforeValue: beforeJointCount,
      afterValue: afterJointCount,
      deltaValue: jointDelta,
      beforeFormatted: `${beforeJointCount}`,
      afterFormatted: `${afterJointCount}`,
      deltaFormatted: formatSignedInteger(jointDelta),
      unit: "개",
      badge: "sim",
      sourceNote: "설계 관절(Joint) 목록 직접 집계",
      changed: jointDelta !== 0,
    });
  }

  // 5. Actuator count (shown when changed or non-zero)
  const actuatorDelta = afterActuatorCount - beforeActuatorCount;
  if (actuatorDelta !== 0 || beforeActuatorCount > 0 || afterActuatorCount > 0) {
    numericDeltas.push({
      id: "actuator_count",
      label: "액추에이터 수",
      beforeValue: beforeActuatorCount,
      afterValue: afterActuatorCount,
      deltaValue: actuatorDelta,
      beforeFormatted: `${beforeActuatorCount}`,
      afterFormatted: `${afterActuatorCount}`,
      deltaFormatted: formatSignedInteger(actuatorDelta),
      unit: "개",
      badge: "sim",
      sourceNote: "설계 액추에이터 목록 직접 집계",
      changed: actuatorDelta !== 0,
    });
  }

  // 6. Command count
  numericDeltas.push({
    id: "command_count",
    label: "명령 수",
    beforeValue: null,
    afterValue: commandCount,
    deltaValue: null,
    beforeFormatted: "–",
    afterFormatted: `${commandCount}`,
    deltaFormatted: `${commandCount}`,
    unit: "건",
    badge: "sim",
    sourceNote: "적용 시 발행되는 원자적 CommandBatch 편집 수",
    changed: commandCount > 0,
  });

  const allChanges: readonly GhostInstanceDiff[] = [
    ...added,
    ...moved,
    ...modified,
    ...removed,
  ];

  const hasChanges =
    allChanges.length > 0 ||
    jointDelta !== 0 ||
    actuatorDelta !== 0 ||
    baseProject.world.planet !== previewProject.world.planet;

  return {
    baseRevision: proposal.baseRevision,
    added,
    removed,
    moved,
    modified,
    unchangedIds,
    allChanges,
    hasRemovals: removed.length > 0,
    outOfCatalog,
    baseMass,
    previewMass,
    beforeInstanceCount,
    afterInstanceCount,
    beforeJointCount,
    afterJointCount,
    beforeActuatorCount,
    afterActuatorCount,
    commandCount,
    numericDeltas,
    hasChanges,
  };
}

// ---------------------------------------------------------------------------
// Non-mutating proposal preview lifecycle state machine (apply / reject / undo)
// ---------------------------------------------------------------------------

export type ProposalReviewStatus =
  | "proposed"
  | "previewing"
  | "accepted"
  | "rejected"
  | "undone";

export interface ProposalReviewState {
  readonly proposal: AgentProposal;
  readonly diff: ProposalGhostDiff;
  readonly status: ProposalReviewStatus;
  /** Whether the 3D ghost overlay is currently visible in the viewport. */
  readonly ghostVisible: boolean;
  /** ID of a diff instance currently highlighted/hovered in the card or viewport. */
  readonly highlightedInstanceId: string | null;
  /** Whether the user confirmed removals (when `diff.hasRemovals` is true). */
  readonly removalsConfirmed: boolean;
  /** Set of out-of-catalog finding IDs confirmed by the user (G-04). */
  readonly confirmedOutOfCatalogIds: readonly string[];
  /** Wire `Publish` emitted ONLY when the user explicitly confirms apply (`status === "accepted"`). */
  readonly emittedPublish: Publish | null;
  /** Wire `Request(undo)` emitted ONLY when the user clicks undo after acceptance. */
  readonly emittedUndo: Request | null;
}

export interface CreateProposalReviewOptions {
  /** Whether ghost overlay starts visible. Defaults to `true` (G-03b). */
  readonly initialGhostVisible?: boolean;
}

/**
 * Create the initial review state for an unapplied proposal.
 * Never mutates `proposal.baseProject` or `proposal.previewProject` and emits zero wire commands.
 */
export function createProposalReviewState(
  proposal: AgentProposal,
  options: CreateProposalReviewOptions = {},
): ProposalReviewState {
  const diff = computeProposalGhostDiff(proposal);
  const ghostVisible = options.initialGhostVisible ?? true;
  return {
    proposal,
    diff,
    status: ghostVisible ? "previewing" : "proposed",
    ghostVisible,
    highlightedInstanceId: null,
    removalsConfirmed: false,
    confirmedOutOfCatalogIds: [],
    emittedPublish: null,
    emittedUndo: null,
  };
}

export function canConfirmProposalApply(state: ProposalReviewState): {
  readonly allowed: boolean;
  readonly reason: string | null;
} {
  if (state.status !== "proposed" && state.status !== "previewing") {
    return { allowed: false, reason: "이미 처리된 변경안입니다." };
  }
  if (state.diff.hasRemovals && !state.removalsConfirmed) {
    return {
      allowed: false,
      reason: "부품 삭제가 포함되어 있어 삭제 확인이 필요합니다.",
    };
  }
  const confirmedSet = new Set(state.confirmedOutOfCatalogIds);
  const missingOoc = state.diff.outOfCatalog.filter((f) => !confirmedSet.has(f.id));
  if (missingOoc.length > 0) {
    return {
      allowed: false,
      reason: `카탈로그 밖 항목 ${missingOoc.length}건에 대한 확인이 필요합니다.`,
    };
  }
  return { allowed: true, reason: null };
}

export type ProposalReviewAction =
  | { readonly type: "toggle_ghost"; readonly visible?: boolean }
  | { readonly type: "highlight_instance"; readonly instanceId: string | null }
  | { readonly type: "set_removals_confirmed"; readonly confirmed: boolean }
  | { readonly type: "toggle_ooc_confirmed"; readonly findingId: string; readonly confirmed?: boolean }
  | { readonly type: "confirm_all_ooc" }
  | {
      readonly type: "confirm_apply";
      readonly commandId: string;
      readonly origin?: Origin;
      /** Override explicit confirmation flags when triggered via dedicated "삭제 포함 수락" action. */
      readonly forceConfirmRemovals?: boolean;
      readonly forceConfirmOutOfCatalog?: boolean;
    }
  | { readonly type: "reject" }
  | { readonly type: "request_undo"; readonly requestId: string; readonly origin?: Origin }
  | { readonly type: "reopen" };

/**
 * Pure reducer for proposal ghost preview, confirmation gating, apply (`Publish`), reject,
 * and post-apply undo (`Request(undo)`).
 *
 * Guarantees:
 * - Neither `baseProject` nor `previewProject` is ever mutated (D1).
 * - `emittedPublish` stays `null` until an explicit `confirm_apply` action satisfies all confirmation
 *   gates (no auto-accept; removals and out-of-catalog findings must be explicitly confirmed).
 * - `reject` clears `ghostVisible`, sets `status: "rejected"`, and guarantees `emittedPublish === null`.
 */
export function proposalReviewReducer(
  state: ProposalReviewState,
  action: ProposalReviewAction,
): ProposalReviewState {
  switch (action.type) {
    case "toggle_ghost": {
      if (state.status !== "proposed" && state.status !== "previewing") return state;
      const nextVisible = action.visible ?? !state.ghostVisible;
      return {
        ...state,
        ghostVisible: nextVisible,
        status: nextVisible ? "previewing" : "proposed",
      };
    }

    case "highlight_instance": {
      if (state.highlightedInstanceId === action.instanceId) return state;
      return {
        ...state,
        highlightedInstanceId: action.instanceId,
      };
    }

    case "set_removals_confirmed": {
      if (state.status !== "proposed" && state.status !== "previewing") return state;
      return {
        ...state,
        removalsConfirmed: action.confirmed,
      };
    }

    case "toggle_ooc_confirmed": {
      if (state.status !== "proposed" && state.status !== "previewing") return state;
      const next = new Set(state.confirmedOutOfCatalogIds);
      const shouldConfirm = action.confirmed ?? !next.has(action.findingId);
      if (shouldConfirm) {
        next.add(action.findingId);
      } else {
        next.delete(action.findingId);
      }
      return {
        ...state,
        confirmedOutOfCatalogIds: [...next],
      };
    }

    case "confirm_all_ooc": {
      if (state.status !== "proposed" && state.status !== "previewing") return state;
      return {
        ...state,
        confirmedOutOfCatalogIds: state.diff.outOfCatalog.map((f) => f.id),
      };
    }

    case "confirm_apply": {
      if (state.status !== "proposed" && state.status !== "previewing") return state;
      const removalsConfirmed = action.forceConfirmRemovals ? true : state.removalsConfirmed;
      const confirmedOutOfCatalogIds = action.forceConfirmOutOfCatalog
        ? state.diff.outOfCatalog.map((f) => f.id)
        : state.confirmedOutOfCatalogIds;
      const candidateState: ProposalReviewState = {
        ...state,
        removalsConfirmed,
        confirmedOutOfCatalogIds,
      };
      const gate = canConfirmProposalApply(candidateState);
      if (!gate.allowed) {
        return candidateState;
      }

      const publish = buildPublishMessage({
        id: action.commandId,
        baseRevision: state.proposal.baseRevision,
        command: state.proposal.command,
        origin: action.origin ?? "agent",
      });

      return {
        ...candidateState,
        status: "accepted",
        ghostVisible: false,
        emittedPublish: publish,
        emittedUndo: null,
      };
    }

    case "reject": {
      if (state.status !== "proposed" && state.status !== "previewing") return state;
      return {
        ...state,
        status: "rejected",
        ghostVisible: false,
        highlightedInstanceId: null,
        emittedPublish: null,
      };
    }

    case "request_undo": {
      if (state.status !== "accepted") return state;
      const undoReq = buildUndoRedoRequest({
        id: action.requestId,
        action: "undo",
        origin: action.origin ?? "mouse",
      });
      return {
        ...state,
        status: "undone",
        emittedUndo: undoReq,
      };
    }

    case "reopen": {
      if (state.status !== "rejected" && state.status !== "undone") return state;
      return {
        ...state,
        status: "previewing",
        ghostVisible: true,
        emittedPublish: null,
        emittedUndo: null,
      };
    }
  }
}

export type { Quaternion, WorldPosition };
