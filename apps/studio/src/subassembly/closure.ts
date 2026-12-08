import type {
  Actuator,
  Assumption,
  Instance,
  Joint,
  Material,
  PartDef,
  Project,
  ScheduleEntry,
} from "@kinetra/schemas";
import { evaluateAxisExpr, resolveParameterMap } from "../viewport/index.ts";

/**
 * Sub-assembly graph closure and deterministic mass inspection (`B-12`, issue #444).
 *
 * Joint direction convention (`kinetra_core.designspec.Joint`, `kinetra_engine.compiler.bodytree`):
 * - Every `Joint` connects `a` (parent side) to `b` (child side).
 * - Selecting a part and cloning its sub-assembly collects the selected root instance and all
 *   descendant parts joined beneath it (`mode: "descendants"`, default), cleanly excluding the
 *   parent-side boundary joint(s) while preserving every internal joint, actuator, material,
 *   parameter override, declared-value badge/source, and bound editable assumption.
 * - Alternative closure modes:
 *   - `"connected"`: entire undirected connected component reachable from the seed(s).
 *   - `"explicit"`: exact user-provided instance set (only internal joints preserved; all
 *     crossing boundary joints excluded).
 */

export type SubassemblyClosureMode = "descendants" | "connected" | "explicit";

export interface SelectSubassemblyOptions {
  readonly project: Project;
  /** Primary root instance ID(s) to clone. Accepts one root ID or multiple seed IDs. */
  readonly rootInstanceId?: string;
  readonly seedInstanceIds?: readonly string[];
  /**
   * Closure traversal policy:
   * - `"descendants"` (default): follow directed `a -> b` joint edges from root(s) so selecting
   *   a wheel assembly / arm attached to a chassis collects the arm + motor + wheel subtree
   *   without pulling in the chassis or sibling limbs.
   * - `"connected"`: follow undirected joint edges (`a <-> b`) for the full connected component.
   * - `"explicit"`: keep only the explicitly listed seed instances.
   */
  readonly mode?: SubassemblyClosureMode;
  /**
   * Optional instance IDs that act as hard cut boundaries during traversal (never entered, so
   * joints crossing into `stopAtInstanceIds` are cleanly classified as external boundary joints).
   */
  readonly stopAtInstanceIds?: readonly string[];
  /**
   * Optional joint IDs to treat as cut boundaries during traversal.
   */
  readonly excludeJointIds?: readonly string[];
}

export interface SubassemblyBoundaryJoint {
  readonly joint: Joint;
  /** Which endpoint lies inside the selected sub-assembly. */
  readonly insideEnd: "a" | "b";
  /** The instance ID inside the selected sub-assembly. */
  readonly insideInstanceId: string;
  /** The snap point ID on the inside instance (this snap point becomes free on the clone). */
  readonly insideSnapPointId: string;
  /** The external instance ID outside the selected sub-assembly. */
  readonly outsideInstanceId: string;
  /** The snap point ID on the external instance. */
  readonly outsideSnapPointId: string;
}

export interface SubassemblySelection {
  readonly mode: SubassemblyClosureMode;
  /** Seed instance IDs that exist in `project` (in project instance order). */
  readonly rootInstanceIds: readonly string[];
  /** Selected sub-assembly instances in canonical project instance order. */
  readonly instances: readonly Instance[];
  readonly instanceIds: readonly string[];
  /** Joints with both `a` and `b` inside the selected sub-assembly (preserved on clone). */
  readonly internalJoints: readonly Joint[];
  /** Joints crossing between the sub-assembly and outside instances (excluded on clone). */
  readonly externalBoundaryJoints: readonly SubassemblyBoundaryJoint[];
  /** Actuators mounted on instances in the sub-assembly whose joint (if motor) is internal. */
  readonly internalActuators: readonly Actuator[];
  /** Actuators mounted on instances in the sub-assembly whose motor joint crosses the boundary. */
  readonly excludedBoundaryActuators: readonly Actuator[];
  /** Schedule entries strictly referencing `internalActuators` or separator instances in the sub-assembly. */
  readonly internalScheduleEntries: readonly ScheduleEntry[];
  /** Editable assumptions bound to an `instance_parameter` of a member instance. */
  readonly boundAssumptions: readonly Assumption[];
  /** Non-editable assumptions bound to a member instance (cannot be added via `add_assumption`). */
  readonly skippedNonEditableAssumptions: readonly Assumption[];
}

export interface InstanceMassBreakdown {
  readonly instanceId: string;
  readonly partId: string;
  readonly materialId: string | null;
  /** Computed mass [kg], or `null` if the part has neither `mass_parameter` nor shape+material. */
  readonly massKg: number | null;
  readonly source: "mass_parameter" | "shape_density" | "unavailable";
}

export interface SubassemblyMassSummary {
  readonly totalMassKg: number;
  readonly complete: boolean;
  readonly breakdown: readonly InstanceMassBreakdown[];
}

/**
 * Resolve the connected sub-assembly closure for one root instance (or seed set) in `project`.
 *
 * Guarantees:
 * - Deterministic ordering matching `project.design` collection order.
 * - `internalJoints` contains ONLY joints where both `a.instance` and `b.instance` belong to
 *   the sub-assembly.
 * - `externalBoundaryJoints` contains every joint with exactly one endpoint inside the
 *   sub-assembly, recording which snap point becomes the open attachment port on the clone.
 * - `internalActuators` contains every thruster on a member instance and every motor on a
 *   member instance whose driven joint is in `internalJoints`.
 */
export function selectSubassembly(options: SelectSubassemblyOptions): SubassemblySelection {
  const mode: SubassemblyClosureMode = options.mode ?? "descendants";
  const allInstances = options.project.design?.instances ?? [];
  const allJoints = options.project.design?.joints ?? [];
  const allActuators = options.project.design?.actuators ?? [];
  const allEntries = options.project.design?.schedule?.entries ?? [];
  const allAssumptions = options.project.assumptions?.assumptions ?? [];

  const existingIds = new Set(allInstances.map((i) => i.id));
  const rawSeeds: string[] = [];
  if (options.rootInstanceId !== undefined) {
    rawSeeds.push(options.rootInstanceId);
  }
  if (options.seedInstanceIds !== undefined) {
    for (const id of options.seedInstanceIds) {
      rawSeeds.push(id);
    }
  }

  const seedSet = new Set(rawSeeds.filter((id) => existingIds.has(id)));
  const rootInstanceIds = allInstances.filter((i) => seedSet.has(i.id)).map((i) => i.id);

  if (rootInstanceIds.length === 0) {
    return {
      mode,
      rootInstanceIds: [],
      instances: [],
      instanceIds: [],
      internalJoints: [],
      externalBoundaryJoints: [],
      internalActuators: [],
      excludedBoundaryActuators: [],
      internalScheduleEntries: [],
      boundAssumptions: [],
      skippedNonEditableAssumptions: [],
    };
  }

  const stopSet = new Set(options.stopAtInstanceIds ?? []);
  const cutJointSet = new Set(options.excludeJointIds ?? []);

  // Build adjacency lists once for O(V + E) deterministic BFS traversal.
  const outgoing = new Map<string, string[]>();
  const undirected = new Map<string, string[]>();

  for (const joint of allJoints) {
    if (cutJointSet.has(joint.id)) continue;
    const a = joint.a.instance;
    const b = joint.b.instance;
    if (!existingIds.has(a) || !existingIds.has(b)) continue;

    let outA = outgoing.get(a);
    if (!outA) {
      outA = [];
      outgoing.set(a, outA);
    }
    outA.push(b);

    let undA = undirected.get(a);
    if (!undA) {
      undA = [];
      undirected.set(a, undA);
    }
    undA.push(b);

    let undB = undirected.get(b);
    if (!undB) {
      undB = [];
      undirected.set(b, undB);
    }
    undB.push(a);
  }

  const selectedIds = new Set<string>(rootInstanceIds);

  if (mode !== "explicit") {
    const queue = [...rootInstanceIds];
    let head = 0;
    const adjacency = mode === "descendants" ? outgoing : undirected;

    while (head < queue.length) {
      const current = queue[head]!;
      head += 1;
      const neighbors = adjacency.get(current);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (selectedIds.has(next)) continue;
        if (stopSet.has(next) && !seedSet.has(next)) continue;
        selectedIds.add(next);
        queue.push(next);
      }
    }
  }

  const instances = allInstances.filter((inst) => selectedIds.has(inst.id));
  const instanceIds = instances.map((inst) => inst.id);

  const internalJoints: Joint[] = [];
  const externalBoundaryJoints: SubassemblyBoundaryJoint[] = [];

  for (const joint of allJoints) {
    const aIn = selectedIds.has(joint.a.instance);
    const bIn = selectedIds.has(joint.b.instance);
    if (aIn && bIn) {
      internalJoints.push(joint);
    } else if (aIn !== bIn) {
      externalBoundaryJoints.push(
        aIn
          ? {
              joint,
              insideEnd: "a",
              insideInstanceId: joint.a.instance,
              insideSnapPointId: joint.a.snap_point,
              outsideInstanceId: joint.b.instance,
              outsideSnapPointId: joint.b.snap_point,
            }
          : {
              joint,
              insideEnd: "b",
              insideInstanceId: joint.b.instance,
              insideSnapPointId: joint.b.snap_point,
              outsideInstanceId: joint.a.instance,
              outsideSnapPointId: joint.a.snap_point,
            },
      );
    }
  }

  const internalJointIdSet = new Set(internalJoints.map((j) => j.id));

  const internalActuators: Actuator[] = [];
  const excludedBoundaryActuators: Actuator[] = [];

  for (const act of allActuators) {
    if (!selectedIds.has(act.instance)) continue;
    if (act.kind === "motor") {
      if (act.joint != null && internalJointIdSet.has(act.joint)) {
        internalActuators.push(act);
      } else {
        excludedBoundaryActuators.push(act);
      }
    } else {
      internalActuators.push(act);
    }
  }

  const internalActuatorIdSet = new Set(internalActuators.map((a) => a.id));
  const internalScheduleEntries = allEntries.filter((entry) =>
    entry.type === "actuate"
      ? internalActuatorIdSet.has(entry.actuator)
      : selectedIds.has(entry.separator),
  );

  const boundAssumptions: Assumption[] = [];
  const skippedNonEditableAssumptions: Assumption[] = [];
  for (const assumption of allAssumptions) {
    const binding = assumption.binding;
    if (binding?.kind === "instance_parameter" && selectedIds.has(binding.instance)) {
      if (assumption.editable ?? true) {
        boundAssumptions.push(assumption);
      } else {
        skippedNonEditableAssumptions.push(assumption);
      }
    }
  }

  return {
    mode,
    rootInstanceIds,
    instances,
    instanceIds,
    internalJoints,
    externalBoundaryJoints,
    internalActuators,
    excludedBoundaryActuators,
    internalScheduleEntries,
    boundAssumptions,
    skippedNonEditableAssumptions,
  };
}

/**
 * Compute the closed-form net volume [m^3] of a `PartDef`'s shape recipe at resolved parameters
 * (matching `kinetra_engine.parts._shape.primitive_volume` and `signed_volumes`).
 */
export function computePartNetVolumeM3(part: PartDef, instance: Instance): number | null {
  const shape = part.shape;
  if (!shape || shape.components.length === 0) return null;

  const params = resolveParameterMap(part, instance.parameters);
  let netVolume = 0;

  for (const comp of shape.components) {
    const p = comp.primitive;
    let vol: number;
    if (p.kind === "box") {
      const sx = evaluateAxisExpr(p.size_x, params);
      const sy = evaluateAxisExpr(p.size_y, params);
      const sz = evaluateAxisExpr(p.size_z, params);
      if (!(sx > 0 && sy > 0 && sz > 0)) return null;
      vol = sx * sy * sz;
    } else if (p.kind === "cylinder") {
      const r = evaluateAxisExpr(p.radius, params);
      const l = evaluateAxisExpr(p.length, params);
      if (!(r > 0 && l > 0)) return null;
      vol = Math.PI * r * r * l;
    } else {
      const r = evaluateAxisExpr(p.radius, params);
      if (!(r > 0)) return null;
      vol = (4 / 3) * Math.PI * r * r * r;
    }
    netVolume += (comp.operation ?? "add") === "subtract" ? -vol : vol;
  }

  return netVolume > 0 ? netVolume : null;
}

/**
 * Compute the analytic mass [kg] of a single `Instance` using the exact same rules as
 * `kinetra_engine.parts.mass.mass_properties`:
 * - If `part.mass_parameter` is set, read the instance's parameter override (or part default) [kg].
 * - Otherwise, multiply the assigned `Material.density.value` [kg/m^3] by the net shape volume [m^3].
 */
export function computeInstanceMassKg(
  instance: Instance,
  partById: ReadonlyMap<string, PartDef>,
  materialById: ReadonlyMap<string, Material>,
): InstanceMassBreakdown {
  const part = partById.get(instance.part);
  if (!part) {
    return {
      instanceId: instance.id,
      partId: instance.part,
      materialId: instance.material ?? null,
      massKg: null,
      source: "unavailable",
    };
  }

  if (part.mass_parameter != null) {
    const override = (instance.parameters ?? []).find((p) => p.name === part.mass_parameter);
    const paramDef = (part.parameters ?? []).find((p) => p.name === part.mass_parameter);
    const massKg = override?.value ?? paramDef?.default.value ?? null;
    if (massKg !== null && Number.isFinite(massKg) && massKg > 0) {
      return {
        instanceId: instance.id,
        partId: part.id,
        materialId: instance.material ?? null,
        massKg,
        source: "mass_parameter",
      };
    }
    return {
      instanceId: instance.id,
      partId: part.id,
      materialId: instance.material ?? null,
      massKg: null,
      source: "unavailable",
    };
  }

  if (!instance.material) {
    return {
      instanceId: instance.id,
      partId: part.id,
      materialId: null,
      massKg: null,
      source: "unavailable",
    };
  }

  const material = materialById.get(instance.material);
  const netVolume = computePartNetVolumeM3(part, instance);
  if (!material || netVolume === null) {
    return {
      instanceId: instance.id,
      partId: part.id,
      materialId: instance.material,
      massKg: null,
      source: "unavailable",
    };
  }

  return {
    instanceId: instance.id,
    partId: part.id,
    materialId: material.id,
    massKg: material.density.value * netVolume,
    source: "shape_density",
  };
}

/**
 * Sum analytic mass [kg] over a subset of instances (or all instances when `instanceIds` is omitted).
 */
export function computeProjectMassSummary(
  project: Project,
  instanceIds?: readonly string[],
): SubassemblyMassSummary {
  const partById = new Map<string, PartDef>(
    (project.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const materialById = new Map<string, Material>(
    (project.design?.materials ?? []).map((m) => [m.id, m]),
  );
  const filter = instanceIds ? new Set(instanceIds) : null;
  const targets = (project.design?.instances ?? []).filter((inst) =>
    filter === null ? true : filter.has(inst.id),
  );

  let totalMassKg = 0;
  let complete = true;
  const breakdown: InstanceMassBreakdown[] = [];

  for (const inst of targets) {
    const entry = computeInstanceMassKg(inst, partById, materialById);
    breakdown.push(entry);
    if (entry.massKg === null) {
      complete = false;
    } else {
      totalMassKg += entry.massKg;
    }
  }

  return {
    totalMassKg,
    complete,
    breakdown,
  };
}
