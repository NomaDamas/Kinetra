/**
 * Causal dependency analyzer for agent proposal partial accept (`G-03c`, issue #150).
 *
 * Turns an unapplied `AgentProposal` (either call-grouped `ProposedCallItem[]` carrying
 * per-call commands or a flat `CommandBatch` / single `EditCommand`) into an ordered list
 * of selectable change items with a directed acyclic dependency graph (`prerequisite -> dependent`).
 *
 * Enforced causal edges mirror `kinetra_core.commands.apply_command`, `kinetra_core.project.Project`,
 * `kinetra_core.designspec.DesignSpec`, and `kinetra_core.validator.validate_command`:
 * - Definition -> user: `add_part_def` -> `add_instance` / `relink_instance` / `replace_part_def` /
 *   `remove_part_def` / `add_assumption(part_spec)`; `add_material_def` -> `add_instance` /
 *   `set_instance_material` / `add_terrain_prop` / `replace_terrain_prop` / `replace_material_def` /
 *   `remove_material_def` / `add_assumption(material_property)`.
 * - Instance -> dependents: `add_instance` -> `move_instance` / `set_parameter` / `clear_parameter` /
 *   `set_instance_material` / `relink_instance` / `add_joint` / `replace_joint` / `add_actuator` /
 *   `add_control_entry(separate)` / `replace_control_entry(separate)` / `add_assumption(instance_parameter)`.
 * - Joint -> actuator: `add_joint` / `replace_joint` -> `add_actuator` / `replace_joint` / `remove_joint`.
 * - Actuator -> schedule entry: `add_actuator` -> `add_control_entry(actuate)` / `replace_control_entry(actuate)` / `remove_actuator`.
 * - Pose/parameter -> snap joint: `move_instance` / `set_parameter` / `clear_parameter` / `relink_instance`
 *   preceding `add_joint` / `replace_joint` on that instance, so joined snap points still meet.
 * - Cleanup -> removal: `remove_assumption` bound to an instance/part/material -> `remove_instance` /
 *   `remove_part_def` / `remove_material_def`; removing/relinking users -> `remove_part_def` / `remove_material_def`.
 * - Resource slot release -> reuse: `remove_joint` freeing a snap point -> `add_joint` using that snap point;
 *   `remove_control_entry` freeing an actuator time window -> `add_control_entry` overlapping it;
 *   `remove_<entity>` -> `add_<entity>` with the same ID; `remove_assumption` freeing a binding -> `add_assumption` on the same binding.
 *
 * Pure computation: never mutates `proposal.baseProject` or `proposal.previewProject` (D1).
 */

import type {
  AssumptionBinding,
  Command,
  EditCommand,
  Project,
} from "@kinetra/schemas";
import type { AgentProposal, OutOfCatalogFinding, ProposedCallItem } from "../proposal/index.ts";

export type ProposalEntityKind =
  | "part"
  | "material"
  | "instance"
  | "joint"
  | "actuator"
  | "schedule_entry"
  | "assumption"
  | "prop"
  | "water_body"
  | "planet";

/** Stable key identifying a project entity (`"<kind>:<id>"`). */
export type EntityKey = `${ProposalEntityKind}:${string}`;

export type ProposalChangeCategory =
  | "definition"
  | "instance"
  | "joint"
  | "actuator"
  | "schedule"
  | "assumption"
  | "world"
  | "mixed";

export interface ProposalChangeItem {
  readonly id: string;
  readonly index: number;
  readonly tool: string;
  readonly summary: string;
  readonly category: ProposalChangeCategory;
  readonly commands: readonly EditCommand[];
  readonly outOfCatalog: readonly OutOfCatalogFinding[];
  readonly hasRemovals: boolean;
  readonly removedInstanceIds: readonly string[];
  readonly creates: readonly EntityKey[];
  readonly modifies: readonly EntityKey[];
  readonly removes: readonly EntityKey[];
  readonly references: readonly EntityKey[];
}

export interface DependencyReason {
  readonly prerequisiteId: string;
  readonly dependentId: string;
  readonly reason: string;
  readonly entityKey?: EntityKey;
}

export interface ProposalDependencyGraph {
  readonly items: readonly ProposalChangeItem[];
  readonly itemById: Readonly<Record<string, ProposalChangeItem>>;
  /** Map from `itemId` -> direct prerequisite `itemId`s required before `itemId` can be accepted. */
  readonly prerequisites: Readonly<Record<string, readonly string[]>>;
  /** Map from `itemId` -> direct dependent `itemId`s that require `itemId`. */
  readonly dependents: Readonly<Record<string, readonly string[]>>;
  /** Human-readable causal explanation for every direct dependency edge. */
  readonly edges: readonly DependencyReason[];
}

export interface SelectionValidationResult {
  readonly valid: boolean;
  readonly missingPrerequisites: readonly DependencyReason[];
}

export interface SelectionToggleResult {
  readonly selectedItemIds: readonly string[];
  /** Additional prerequisite IDs auto-enabled (when enabling) or dependent IDs auto-disabled (when disabling). */
  readonly autoAffectedIds: readonly string[];
  readonly kind: "enabled" | "disabled";
}

function entityKey(kind: ProposalEntityKind, id: string): EntityKey {
  return `${kind}:${id}`;
}

function snapKey(instanceId: string, snapPointId: string): string {
  return `${instanceId}/${snapPointId}`;
}

function bindingIdentity(binding: AssumptionBinding): string {
  if (binding.kind === "instance_parameter") {
    return `instance_parameter:${binding.instance}:${binding.parameter}`;
  }
  if (binding.kind === "material_property") {
    return `material_property:${binding.material}:${binding.property}`;
  }
  return `part_spec:${binding.part}:${binding.spec}`;
}

function bindingEntityKey(binding: AssumptionBinding): EntityKey {
  if (binding.kind === "instance_parameter") {
    return entityKey("instance", binding.instance);
  }
  if (binding.kind === "material_property") {
    return entityKey("material", binding.material);
  }
  return entityKey("part", binding.part);
}

/** Flatten a single `Command` or `CommandBatch` into ordered `EditCommand`s. */
export function flattenCommand(command: Command): readonly EditCommand[] {
  if (command.type === "batch") {
    return command.commands;
  }
  return [command];
}

function summarizeEditCommand(cmd: EditCommand): string {
  switch (cmd.type) {
    case "add_part_def":
      return `부품 정의 추가: ${cmd.part.id}`;
    case "replace_part_def":
      return `부품 정의 교체: ${cmd.part.id}`;
    case "remove_part_def":
      return `부품 정의 삭제: ${cmd.id}`;
    case "add_material_def":
      return `재질 정의 추가: ${cmd.material.id}`;
    case "replace_material_def":
      return `재질 정의 교체: ${cmd.material.id}`;
    case "remove_material_def":
      return `재질 정의 삭제: ${cmd.id}`;
    case "add_instance":
      return `부품 배치: ${cmd.instance.id} (${cmd.instance.part})`;
    case "remove_instance":
      return `부품 삭제: ${cmd.id}`;
    case "move_instance":
      return `부품 이동: ${cmd.id}`;
    case "set_parameter":
      return `매개변수 설정: ${cmd.instance}.${cmd.parameter.name}`;
    case "clear_parameter":
      return `매개변수 초기화: ${cmd.instance}.${cmd.name}`;
    case "set_instance_material":
      return `재질 지정: ${cmd.id} → ${cmd.material ?? "없음"}`;
    case "relink_instance":
      return `부품 정의 연결 변경: ${cmd.id} → ${cmd.part}`;
    case "add_joint":
      return `결합 추가: ${cmd.joint.id} (${cmd.joint.a.instance} ↔ ${cmd.joint.b.instance})`;
    case "replace_joint":
      return `결합 수정: ${cmd.joint.id}`;
    case "remove_joint":
      return `결합 해제: ${cmd.id}`;
    case "add_actuator":
      return `액추에이터 추가: ${cmd.actuator.id} (${cmd.actuator.instance})`;
    case "remove_actuator":
      return `액추에이터 삭제: ${cmd.id}`;
    case "add_control_entry":
      return `제어 스케줄 추가: ${cmd.entry.id}`;
    case "replace_control_entry":
      return `제어 스케줄 수정: ${cmd.entry.id}`;
    case "remove_control_entry":
      return `제어 스케줄 삭제: ${cmd.id}`;
    case "add_assumption":
      return `가정 추가: ${cmd.assumption.key}`;
    case "set_assumption":
      return `가정 수정: ${cmd.assumption.key}`;
    case "remove_assumption":
      return `가정 삭제: ${cmd.key}`;
    case "select_planet":
      return `행성 전환: ${cmd.planet}`;
    case "add_terrain_prop":
      return `지형 소품 추가: ${cmd.prop.id}`;
    case "replace_terrain_prop":
      return `지형 소품 수정: ${cmd.prop.id}`;
    case "remove_terrain_prop":
      return `지형 소품 삭제: ${cmd.id}`;
    case "set_water_body":
      return `수역 설정: ${cmd.water_body.id}`;
    case "remove_water_body":
      return `수역 삭제: ${cmd.id}`;
  }
}

function classifyCommandCategory(cmd: EditCommand): ProposalChangeCategory {
  switch (cmd.type) {
    case "add_part_def":
    case "replace_part_def":
    case "remove_part_def":
    case "add_material_def":
    case "replace_material_def":
    case "remove_material_def":
      return "definition";
    case "add_instance":
    case "remove_instance":
    case "move_instance":
    case "set_parameter":
    case "clear_parameter":
    case "set_instance_material":
    case "relink_instance":
      return "instance";
    case "add_joint":
    case "replace_joint":
    case "remove_joint":
      return "joint";
    case "add_actuator":
    case "remove_actuator":
      return "actuator";
    case "add_control_entry":
    case "replace_control_entry":
    case "remove_control_entry":
      return "schedule";
    case "add_assumption":
    case "set_assumption":
    case "remove_assumption":
      return "assumption";
    case "select_planet":
    case "add_terrain_prop":
    case "replace_terrain_prop":
    case "remove_terrain_prop":
    case "set_water_body":
    case "remove_water_body":
      return "world";
  }
}

function classifyItemCategory(commands: readonly EditCommand[]): ProposalChangeCategory {
  if (commands.length === 0) return "mixed";
  const cats = new Set(commands.map(classifyCommandCategory));
  if (cats.size === 1) {
    return [...cats][0]!;
  }
  // Common composite edit-tool call (e.g. `add_part` = [add_part_def?, add_material_def?, add_instance, add_joint?])
  if (cats.has("instance")) return "instance";
  if (cats.has("joint")) return "joint";
  if (cats.has("actuator")) return "actuator";
  if (cats.has("schedule")) return "schedule";
  return "mixed";
}

interface CommandFootprint {
  readonly creates: Set<EntityKey>;
  readonly modifies: Set<EntityKey>;
  readonly removes: Set<EntityKey>;
  readonly references: Set<EntityKey>;
  readonly removedInstanceIds: Set<string>;
  readonly usedSnapSlots: Set<string>;
  readonly freedSnapSlots: Set<string>;
  readonly poseOrShapeAffectedInstances: Set<string>;
  readonly joinedInstances: Set<string>;
  readonly addedActuateIntervals: Array<{ readonly actuator: string; readonly start: number; readonly end: number }>;
  readonly removedControlEntryIds: Set<string>;
  readonly addedAssumptionBindings: Set<string>;
  readonly removedAssumptionKeys: Set<string>;
  readonly paramMutations: Set<string>;
  readonly materialReassignments: Array<{ readonly instanceId: string; readonly newMaterial: string | null }>;
  readonly partRelinks: Array<{ readonly instanceId: string; readonly newPart: string }>;
  readonly removedPropIds: Set<string>;
}

function createEmptyFootprint(): CommandFootprint {
  return {
    creates: new Set(),
    modifies: new Set(),
    removes: new Set(),
    references: new Set(),
    removedInstanceIds: new Set(),
    usedSnapSlots: new Set(),
    freedSnapSlots: new Set(),
    poseOrShapeAffectedInstances: new Set(),
    joinedInstances: new Set(),
    addedActuateIntervals: [],
    removedControlEntryIds: new Set(),
    addedAssumptionBindings: new Set(),
    removedAssumptionKeys: new Set(),
    paramMutations: new Set(),
    materialReassignments: [],
    partRelinks: [],
    removedPropIds: new Set(),
  };
}

function recordEditFootprint(
  cmd: EditCommand,
  fp: CommandFootprint,
  baseProject: Project,
  knownJoints: Map<string, { readonly a: { readonly instance: string; readonly snap_point: string }; readonly b: { readonly instance: string; readonly snap_point: string } }>,
): void {
  switch (cmd.type) {
    case "add_part_def":
      fp.creates.add(entityKey("part", cmd.part.id));
      break;
    case "replace_part_def":
      fp.modifies.add(entityKey("part", cmd.part.id));
      fp.references.add(entityKey("part", cmd.part.id));
      break;
    case "remove_part_def":
      fp.removes.add(entityKey("part", cmd.id));
      fp.references.add(entityKey("part", cmd.id));
      break;
    case "add_material_def":
      fp.creates.add(entityKey("material", cmd.material.id));
      break;
    case "replace_material_def":
      fp.modifies.add(entityKey("material", cmd.material.id));
      fp.references.add(entityKey("material", cmd.material.id));
      break;
    case "remove_material_def":
      fp.removes.add(entityKey("material", cmd.id));
      fp.references.add(entityKey("material", cmd.id));
      break;
    case "add_instance":
      fp.creates.add(entityKey("instance", cmd.instance.id));
      fp.references.add(entityKey("part", cmd.instance.part));
      if (cmd.instance.material) {
        fp.references.add(entityKey("material", cmd.instance.material));
      }
      break;
    case "remove_instance": {
      fp.removes.add(entityKey("instance", cmd.id));
      fp.references.add(entityKey("instance", cmd.id));
      fp.removedInstanceIds.add(cmd.id);
      // Removing an instance cascades its joints in core `apply_command`, freeing their snap points.
      for (const [jid, j] of knownJoints.entries()) {
        if (j.a.instance === cmd.id || j.b.instance === cmd.id) {
          fp.removes.add(entityKey("joint", jid));
          fp.freedSnapSlots.add(snapKey(j.a.instance, j.a.snap_point));
          fp.freedSnapSlots.add(snapKey(j.b.instance, j.b.snap_point));
        }
      }
      break;
    }
    case "move_instance":
      fp.modifies.add(entityKey("instance", cmd.id));
      fp.references.add(entityKey("instance", cmd.id));
      fp.poseOrShapeAffectedInstances.add(cmd.id);
      break;
    case "set_parameter":
      fp.modifies.add(entityKey("instance", cmd.instance));
      fp.references.add(entityKey("instance", cmd.instance));
      fp.poseOrShapeAffectedInstances.add(cmd.instance);
      fp.paramMutations.add(`${cmd.instance}/${cmd.parameter.name}`);
      break;
    case "clear_parameter":
      fp.modifies.add(entityKey("instance", cmd.instance));
      fp.references.add(entityKey("instance", cmd.instance));
      fp.poseOrShapeAffectedInstances.add(cmd.instance);
      fp.paramMutations.add(`${cmd.instance}/${cmd.name}`);
      break;
    case "set_instance_material":
      fp.modifies.add(entityKey("instance", cmd.id));
      fp.references.add(entityKey("instance", cmd.id));
      if (cmd.material) {
        fp.references.add(entityKey("material", cmd.material));
      }
      fp.materialReassignments.push({ instanceId: cmd.id, newMaterial: cmd.material });
      break;
    case "relink_instance":
      fp.modifies.add(entityKey("instance", cmd.id));
      fp.references.add(entityKey("instance", cmd.id));
      fp.references.add(entityKey("part", cmd.part));
      fp.poseOrShapeAffectedInstances.add(cmd.id);
      fp.partRelinks.push({ instanceId: cmd.id, newPart: cmd.part });
      break;
    case "add_joint":
      fp.creates.add(entityKey("joint", cmd.joint.id));
      fp.references.add(entityKey("instance", cmd.joint.a.instance));
      fp.references.add(entityKey("instance", cmd.joint.b.instance));
      fp.usedSnapSlots.add(snapKey(cmd.joint.a.instance, cmd.joint.a.snap_point));
      fp.usedSnapSlots.add(snapKey(cmd.joint.b.instance, cmd.joint.b.snap_point));
      fp.joinedInstances.add(cmd.joint.a.instance);
      fp.joinedInstances.add(cmd.joint.b.instance);
      knownJoints.set(cmd.joint.id, { a: cmd.joint.a, b: cmd.joint.b });
      break;
    case "replace_joint": {
      fp.modifies.add(entityKey("joint", cmd.joint.id));
      fp.references.add(entityKey("joint", cmd.joint.id));
      fp.references.add(entityKey("instance", cmd.joint.a.instance));
      fp.references.add(entityKey("instance", cmd.joint.b.instance));
      const prev = knownJoints.get(cmd.joint.id);
      if (prev) {
        fp.freedSnapSlots.add(snapKey(prev.a.instance, prev.a.snap_point));
        fp.freedSnapSlots.add(snapKey(prev.b.instance, prev.b.snap_point));
      }
      fp.usedSnapSlots.add(snapKey(cmd.joint.a.instance, cmd.joint.a.snap_point));
      fp.usedSnapSlots.add(snapKey(cmd.joint.b.instance, cmd.joint.b.snap_point));
      fp.joinedInstances.add(cmd.joint.a.instance);
      fp.joinedInstances.add(cmd.joint.b.instance);
      knownJoints.set(cmd.joint.id, { a: cmd.joint.a, b: cmd.joint.b });
      break;
    }
    case "remove_joint": {
      fp.removes.add(entityKey("joint", cmd.id));
      fp.references.add(entityKey("joint", cmd.id));
      const prev = knownJoints.get(cmd.id);
      if (prev) {
        fp.freedSnapSlots.add(snapKey(prev.a.instance, prev.a.snap_point));
        fp.freedSnapSlots.add(snapKey(prev.b.instance, prev.b.snap_point));
      }
      break;
    }
    case "add_actuator":
      fp.creates.add(entityKey("actuator", cmd.actuator.id));
      fp.references.add(entityKey("instance", cmd.actuator.instance));
      if (cmd.actuator.joint) {
        fp.references.add(entityKey("joint", cmd.actuator.joint));
      }
      if (cmd.actuator.supply) {
        fp.references.add(entityKey("instance", cmd.actuator.supply));
      }
      break;
    case "remove_actuator":
      fp.removes.add(entityKey("actuator", cmd.id));
      fp.references.add(entityKey("actuator", cmd.id));
      break;
    case "add_control_entry":
      fp.creates.add(entityKey("schedule_entry", cmd.entry.id));
      if (cmd.entry.type === "actuate") {
        fp.references.add(entityKey("actuator", cmd.entry.actuator));
        fp.addedActuateIntervals.push({
          actuator: cmd.entry.actuator,
          start: cmd.entry.start,
          end: cmd.entry.end,
        });
      } else {
        fp.references.add(entityKey("instance", cmd.entry.separator));
      }
      break;
    case "replace_control_entry":
      fp.modifies.add(entityKey("schedule_entry", cmd.entry.id));
      fp.references.add(entityKey("schedule_entry", cmd.entry.id));
      if (cmd.entry.type === "actuate") {
        fp.references.add(entityKey("actuator", cmd.entry.actuator));
        fp.addedActuateIntervals.push({
          actuator: cmd.entry.actuator,
          start: cmd.entry.start,
          end: cmd.entry.end,
        });
      } else {
        fp.references.add(entityKey("instance", cmd.entry.separator));
      }
      break;
    case "remove_control_entry":
      fp.removes.add(entityKey("schedule_entry", cmd.id));
      fp.references.add(entityKey("schedule_entry", cmd.id));
      fp.removedControlEntryIds.add(cmd.id);
      break;
    case "add_assumption":
      fp.creates.add(entityKey("assumption", cmd.assumption.key));
      if (cmd.assumption.binding) {
        fp.references.add(bindingEntityKey(cmd.assumption.binding));
        fp.addedAssumptionBindings.add(bindingIdentity(cmd.assumption.binding));
      }
      break;
    case "set_assumption":
      fp.modifies.add(entityKey("assumption", cmd.assumption.key));
      fp.references.add(entityKey("assumption", cmd.assumption.key));
      if (cmd.assumption.binding) {
        fp.references.add(bindingEntityKey(cmd.assumption.binding));
        fp.addedAssumptionBindings.add(bindingIdentity(cmd.assumption.binding));
      }
      break;
    case "remove_assumption":
      fp.removes.add(entityKey("assumption", cmd.key));
      fp.references.add(entityKey("assumption", cmd.key));
      fp.removedAssumptionKeys.add(cmd.key);
      break;
    case "select_planet":
      fp.modifies.add(entityKey("planet", "world"));
      break;
    case "add_terrain_prop":
      fp.creates.add(entityKey("prop", cmd.prop.id));
      if (cmd.prop.material) {
        fp.references.add(entityKey("material", cmd.prop.material));
      }
      break;
    case "replace_terrain_prop":
      fp.modifies.add(entityKey("prop", cmd.prop.id));
      fp.references.add(entityKey("prop", cmd.prop.id));
      if (cmd.prop.material) {
        fp.references.add(entityKey("material", cmd.prop.material));
      }
      break;
    case "remove_terrain_prop":
      fp.removes.add(entityKey("prop", cmd.id));
      fp.references.add(entityKey("prop", cmd.id));
      fp.removedPropIds.add(cmd.id);
      break;
    case "set_water_body": {
      const key = entityKey("water_body", cmd.water_body.id);
      const existsInBase = (baseProject.world.water_bodies ?? []).some(
        (wb) => wb.id === cmd.water_body.id,
      );
      if (existsInBase || fp.creates.has(key)) {
        fp.modifies.add(key);
        fp.references.add(key);
      } else {
        fp.creates.add(key);
      }
      break;
    }
    case "remove_water_body": {
      const key = entityKey("water_body", cmd.id);
      fp.removes.add(key);
      fp.references.add(key);
      break;
    }
  }

  // Ensure references never include self-created entities within the same item
  for (const created of fp.creates) {
    fp.references.delete(created);
  }
  void baseProject;
}

interface RawItemSpec {
  readonly id: string;
  readonly tool: string;
  readonly summary: string;
  readonly commands: readonly EditCommand[];
  readonly outOfCatalog: readonly OutOfCatalogFinding[];
}

function extractRawItems(proposal: AgentProposal): readonly RawItemSpec[] {
  const callsWithCommands = proposal.calls.filter(
    (c): c is ProposedCallItem & { readonly command: Command } => c.command !== undefined,
  );

  // If every call carries its concrete `Command`, treat each call as one selectable card unit.
  // This matches G-03a (`ProposedCall.command`) and preserves atomic edit-tool semantics.
  if (proposal.calls.length > 0 && callsWithCommands.length === proposal.calls.length) {
    return callsWithCommands.map((call, idx) => ({
      id: `item-${idx + 1}`,
      tool: call.tool,
      summary: call.summary,
      commands: flattenCommand(call.command),
      outOfCatalog: call.out_of_catalog ?? [],
    }));
  }

  // Otherwise decompose `proposal.command` into one selectable item per `EditCommand`,
  // attaching any matching out-of-catalog findings by affected instance / definition.
  const allOoc: OutOfCatalogFinding[] = [];
  const seenOoc = new Set<string>();
  for (const call of proposal.calls) {
    for (const f of call.out_of_catalog ?? []) {
      if (!seenOoc.has(f.id)) {
        seenOoc.add(f.id);
        allOoc.push(f);
      }
    }
  }

  const edits = flattenCommand(proposal.command);
  const assignedOoc = new Set<string>();

  const specs = edits.map((edit, idx): RawItemSpec => {
    const matchedOoc: OutOfCatalogFinding[] = [];
    for (const f of allOoc) {
      if (assignedOoc.has(f.id)) continue;
      const matchesInstance =
        (edit.type === "add_instance" && edit.instance.id === f.instance) ||
        (edit.type === "set_instance_material" && edit.id === f.instance) ||
        (edit.type === "relink_instance" && edit.id === f.instance) ||
        (edit.type === "set_parameter" && edit.instance === f.instance);
      const matchesDef =
        (edit.type === "add_part_def" && edit.part.id === f.definition) ||
        (edit.type === "replace_part_def" && edit.part.id === f.definition) ||
        (edit.type === "add_material_def" && edit.material.id === f.definition) ||
        (edit.type === "replace_material_def" && edit.material.id === f.definition);
      if (matchesInstance || matchesDef) {
        matchedOoc.push(f);
        assignedOoc.add(f.id);
      }
    }
    return {
      id: `item-${idx + 1}`,
      tool: edit.type,
      summary: summarizeEditCommand(edit),
      commands: [edit],
      outOfCatalog: matchedOoc,
    };
  });

  // Attach any remaining unmatched OOC findings to the first item so none are ever dropped (G-04).
  const leftover = allOoc.filter((f) => !assignedOoc.has(f.id));
  if (leftover.length > 0 && specs.length > 0) {
    const first = specs[0]!;
    specs[0] = {
      ...first,
      outOfCatalog: [...first.outOfCatalog, ...leftover],
    };
  }

  return specs;
}

function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Analyze `proposal` against `proposal.baseProject` and construct a causal dependency graph
 * guaranteeing that any dependency-closed subset of items produces a structurally valid `CommandBatch`.
 */
export function buildProposalDependencyGraph(proposal: AgentProposal): ProposalDependencyGraph {
  const baseProject = proposal.baseProject;
  const rawItems = extractRawItems(proposal);

  // Track known joints (starting from baseProject) so remove_instance/remove_joint can compute freed snap slots.
  const knownJoints = new Map<
    string,
    {
      readonly a: { readonly instance: string; readonly snap_point: string };
      readonly b: { readonly instance: string; readonly snap_point: string };
    }
  >();
  for (const j of baseProject.design?.joints ?? []) {
    knownJoints.set(j.id, { a: j.a, b: j.b });
  }

  // Track baseProject schedule entries for overlap-release detection
  const baseActuateEntries = new Map<
    string,
    { readonly actuator: string; readonly start: number; readonly end: number }
  >();
  for (const e of baseProject.design?.schedule?.entries ?? []) {
    if (e.type === "actuate") {
      baseActuateEntries.set(e.id, { actuator: e.actuator, start: e.start, end: e.end });
    }
  }

  // Track baseProject assumption bindings for removal-before-delete / slot-reuse detection
  const baseAssumptionBindings = new Map<string, { readonly identity: string; readonly entity: EntityKey }>();
  for (const a of baseProject.assumptions?.assumptions ?? []) {
    if (a.binding) {
      baseAssumptionBindings.set(a.key, {
        identity: bindingIdentity(a.binding),
        entity: bindingEntityKey(a.binding),
      });
    }
  }

  // Track baseProject definition usage (part -> instances, material -> instances + props)
  const basePartUsers = new Map<string, Set<string>>();
  const baseMaterialInstanceUsers = new Map<string, Set<string>>();
  for (const inst of baseProject.design?.instances ?? []) {
    const pSet = basePartUsers.get(inst.part) ?? new Set<string>();
    pSet.add(inst.id);
    basePartUsers.set(inst.part, pSet);
    if (inst.material) {
      const mSet = baseMaterialInstanceUsers.get(inst.material) ?? new Set<string>();
      mSet.add(inst.id);
      baseMaterialInstanceUsers.set(inst.material, mSet);
    }
  }
  const baseMaterialPropUsers = new Map<string, Set<string>>();
  for (const prop of baseProject.world.terrain_props ?? []) {
    if (prop.material) {
      const set = baseMaterialPropUsers.get(prop.material) ?? new Set<string>();
      set.add(prop.id);
      baseMaterialPropUsers.set(prop.material, set);
    }
  }

  const items: ProposalChangeItem[] = [];
  const footprints: CommandFootprint[] = [];

  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const raw = rawItems[idx]!;
    const fp = createEmptyFootprint();
    for (const cmd of raw.commands) {
      recordEditFootprint(cmd, fp, baseProject, knownJoints);
    }
    footprints.push(fp);
    items.push({
      id: raw.id,
      index: idx,
      tool: raw.tool,
      summary: raw.summary,
      category: classifyItemCategory(raw.commands),
      commands: raw.commands,
      outOfCatalog: raw.outOfCatalog,
      hasRemovals: fp.removedInstanceIds.size > 0,
      removedInstanceIds: [...fp.removedInstanceIds],
      creates: [...fp.creates],
      modifies: [...fp.modifies],
      removes: [...fp.removes],
      references: [...fp.references],
    });
  }

  // Build directed dependency edges (always strictly earlier index -> later index, guaranteeing a DAG).
  const prereqSets = new Map<string, Set<string>>();
  const depSets = new Map<string, Set<string>>();
  const edgeKeys = new Set<string>();
  const edges: DependencyReason[] = [];

  for (const item of items) {
    prereqSets.set(item.id, new Set());
    depSets.set(item.id, new Set());
  }

  const addEdge = (prereqId: string, depId: string, reason: string, entity?: EntityKey): void => {
    if (prereqId === depId) return;
    const key = `${prereqId}->${depId}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    prereqSets.get(depId)!.add(prereqId);
    depSets.get(prereqId)!.add(depId);
    edges.push(
      entity !== undefined
        ? { prerequisiteId: prereqId, dependentId: depId, reason, entityKey: entity }
        : { prerequisiteId: prereqId, dependentId: depId, reason },
    );
  };

  // Track latest creator / modifier / remover per entity as we scan items in causal order.
  const createdBy = new Map<EntityKey, string>();
  const removedBy = new Map<EntityKey, string>();
  const modifiedBy = new Map<EntityKey, string>();
  const snapFreedBy = new Map<string, string>();
  const poseAffectedBy = new Map<string, string>();
  const assumptionRemovedByKey = new Map<string, string>();
  const controlRemovedById = new Map<string, string>();
  const assumptionBindingFreedBy = new Map<string, string>();
  const partDefReplacedBy = new Map<string, string>();
  const jointReplacedBy = new Map<string, string>();
  const instanceRelinkedBy = new Map<string, string>();
  const instancePartReleasedBy = new Map<string, string>(); // `${partId}:${instanceId}` -> itemId
  const instanceMatReleasedBy = new Map<string, string>(); // `${matId}:${instanceId}` -> itemId
  const propMatReleasedBy = new Map<string, string>(); // `${matId}:${propId}` -> itemId

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const fp = footprints[i]!;

    // 1. Creation -> reference / modification / removal dependency (part_def -> instance -> joint -> actuator -> schedule)
    for (const ref of fp.references) {
      const creator = createdBy.get(ref);
      if (creator) {
        addEdge(creator, item.id, `${ref} 생성이 선행되어야 합니다`, ref);
      }
      // If a part_def was replaced earlier and this item creates/edits an instance or relinks to that part
      if (ref.startsWith("part:")) {
        const replacer = partDefReplacedBy.get(ref);
        if (replacer) {
          addEdge(replacer, item.id, `${ref} 정의 교체가 선행되어야 합니다`, ref);
        }
      }
      // If a joint was replaced earlier (e.g. fixed -> hinge) and this item attaches an actuator to it
      if (ref.startsWith("joint:")) {
        const jReplacer = jointReplacedBy.get(ref);
        if (jReplacer) {
          addEdge(jReplacer, item.id, `${ref} 결합 수정이 선행되어야 합니다`, ref);
        }
      }
      // If an instance was relinked earlier and this item modifies parameters or joins it
      if (ref.startsWith("instance:")) {
        const relinker = instanceRelinkedBy.get(ref);
        if (relinker) {
          addEdge(relinker, item.id, `${ref} 부품 연결 변경이 선행되어야 합니다`, ref);
        }
      }
    }

    // 2. Re-creation after removal of the same entity ID
    for (const created of fp.creates) {
      const remover = removedBy.get(created);
      if (remover) {
        addEdge(remover, item.id, `기존 ${created} 삭제가 선행되어야 합니다`, created);
      }
    }

    // 3. Snap point slot release -> reuse by add_joint / replace_joint
    for (const slot of fp.usedSnapSlots) {
      const freer = snapFreedBy.get(slot);
      if (freer) {
        addEdge(freer, item.id, `스냅 포인트 ${slot} 해제가 선행되어야 합니다`);
      }
    }

    // 4. Pose or parameter update -> joint connecting that instance (stored poses must keep snaps coincident)
    for (const instId of fp.joinedInstances) {
      const mover = poseAffectedBy.get(instId);
      if (mover) {
        addEdge(
          mover,
          item.id,
          `${instId}의 위치·매개변수 변경이 결합 스냅 일치에 선행되어야 합니다`,
          entityKey("instance", instId),
        );
      }
    }

    // 5. Assumption binding slot release -> reuse by add_assumption / set_assumption
    for (const bindId of fp.addedAssumptionBindings) {
      const freer = assumptionBindingFreedBy.get(bindId);
      if (freer) {
        addEdge(freer, item.id, `동일 대상 가정(${bindId}) 삭제가 선행되어야 합니다`);
      }
    }

    // 6. Schedule interval release -> overlapping actuate entry on same actuator
    for (const added of fp.addedActuateIntervals) {
      for (const [entryId, remover] of controlRemovedById.entries()) {
        const baseEntry = baseActuateEntries.get(entryId);
        if (
          baseEntry &&
          baseEntry.actuator === added.actuator &&
          intervalsOverlap(baseEntry.start, baseEntry.end, added.start, added.end)
        ) {
          addEdge(
            remover,
            item.id,
            `액추에이터 ${added.actuator}의 겹치는 제어 항목(${entryId}) 삭제가 선행되어야 합니다`,
            entityKey("schedule_entry", entryId),
          );
        }
      }
    }

    // 7. Cleanup of bound assumptions & definition users before remove_instance / remove_part_def / remove_material_def
    for (const removed of fp.removes) {
      // Bound assumptions in baseProject targeting this removed entity must be removed first
      for (const [aKey, info] of baseAssumptionBindings.entries()) {
        if (info.entity === removed) {
          const remover = assumptionRemovedByKey.get(aKey);
          if (remover) {
            addEdge(
              remover,
              item.id,
              `${removed}에 연결된 가정(${aKey}) 삭제가 선행되어야 합니다`,
              entityKey("assumption", aKey),
            );
          }
        }
      }

      // Removing a part_def requires all baseProject instances using it to be removed or relinked first
      if (removed.startsWith("part:")) {
        const partId = removed.slice("part:".length);
        const users = basePartUsers.get(partId);
        if (users) {
          for (const instId of users) {
            const releaser = instancePartReleasedBy.get(`${partId}:${instId}`);
            if (releaser) {
              addEdge(
                releaser,
                item.id,
                `부품 정의 ${partId}를 쓰는 인스턴스 ${instId} 정리가 선행되어야 합니다`,
                entityKey("instance", instId),
              );
            }
          }
        }
      }

      // Removing a material_def requires all baseProject instances & terrain props using it to be updated/removed first
      if (removed.startsWith("material:")) {
        const matId = removed.slice("material:".length);
        const instUsers = baseMaterialInstanceUsers.get(matId);
        if (instUsers) {
          for (const instId of instUsers) {
            const releaser = instanceMatReleasedBy.get(`${matId}:${instId}`);
            if (releaser) {
              addEdge(
                releaser,
                item.id,
                `재질 ${matId}를 쓰는 인스턴스 ${instId} 정리가 선행되어야 합니다`,
                entityKey("instance", instId),
              );
            }
          }
        }
        const propUsers = baseMaterialPropUsers.get(matId);
        if (propUsers) {
          for (const propId of propUsers) {
            const releaser = propMatReleasedBy.get(`${matId}:${propId}`);
            if (releaser) {
              addEdge(
                releaser,
                item.id,
                `재질 ${matId}를 쓰는 지형 소품 ${propId} 정리가 선행되어야 합니다`,
                entityKey("prop", propId),
              );
            }
          }
        }
      }
    }

    // 8. ClearParameter depends on an earlier SetParameter for the same instance/parameter if not already set in baseProject
    for (const cmd of item.commands) {
      if (cmd.type === "clear_parameter") {
        const baseInst = (baseProject.design?.instances ?? []).find((inst) => inst.id === cmd.instance);
        const hadParamInBase = (baseInst?.parameters ?? []).some((p) => p.name === cmd.name);
        if (!hadParamInBase) {
          const setterKey = entityKey("instance", cmd.instance);
          const modifier = modifiedBy.get(setterKey);
          if (modifier) {
            addEdge(
              modifier,
              item.id,
              `${cmd.instance}.${cmd.name} 설정이 선행되어야 합니다`,
              setterKey,
            );
          }
        }
      }
    }

    // Update running state maps after processing item `i`
    for (const created of fp.creates) {
      createdBy.set(created, item.id);
      removedBy.delete(created);
    }
    for (const mod of fp.modifies) {
      modifiedBy.set(mod, item.id);
      if (mod.startsWith("part:")) {
        partDefReplacedBy.set(mod, item.id);
      } else if (mod.startsWith("joint:")) {
        jointReplacedBy.set(mod, item.id);
      }
    }
    for (const rem of fp.removes) {
      removedBy.set(rem, item.id);
      createdBy.delete(rem);
    }
    for (const slot of fp.freedSnapSlots) {
      snapFreedBy.set(slot, item.id);
    }
    for (const instId of fp.poseOrShapeAffectedInstances) {
      poseAffectedBy.set(instId, item.id);
    }
    for (const aKey of fp.removedAssumptionKeys) {
      assumptionRemovedByKey.set(aKey, item.id);
      const baseBinding = baseAssumptionBindings.get(aKey);
      if (baseBinding) {
        assumptionBindingFreedBy.set(baseBinding.identity, item.id);
      }
    }
    for (const eId of fp.removedControlEntryIds) {
      controlRemovedById.set(eId, item.id);
    }
    for (const relink of fp.partRelinks) {
      instanceRelinkedBy.set(entityKey("instance", relink.instanceId), item.id);
      for (const [partId, users] of basePartUsers.entries()) {
        if (partId !== relink.newPart && users.has(relink.instanceId)) {
          instancePartReleasedBy.set(`${partId}:${relink.instanceId}`, item.id);
        }
      }
    }
    for (const instId of fp.removedInstanceIds) {
      for (const [partId, users] of basePartUsers.entries()) {
        if (users.has(instId)) {
          instancePartReleasedBy.set(`${partId}:${instId}`, item.id);
        }
      }
      for (const [matId, users] of baseMaterialInstanceUsers.entries()) {
        if (users.has(instId)) {
          instanceMatReleasedBy.set(`${matId}:${instId}`, item.id);
        }
      }
    }
    for (const matChange of fp.materialReassignments) {
      for (const [matId, users] of baseMaterialInstanceUsers.entries()) {
        if (matId !== matChange.newMaterial && users.has(matChange.instanceId)) {
          instanceMatReleasedBy.set(`${matId}:${matChange.instanceId}`, item.id);
        }
      }
    }
    for (const propId of fp.removedPropIds) {
      for (const [matId, users] of baseMaterialPropUsers.entries()) {
        if (users.has(propId)) {
          propMatReleasedBy.set(`${matId}:${propId}`, item.id);
        }
      }
    }
    for (const cmd of item.commands) {
      if (cmd.type === "replace_terrain_prop") {
        for (const [matId, users] of baseMaterialPropUsers.entries()) {
          if (matId !== cmd.prop.material && users.has(cmd.prop.id)) {
            propMatReleasedBy.set(`${matId}:${cmd.prop.id}`, item.id);
          }
        }
      }
    }
  }

  const itemById: Record<string, ProposalChangeItem> = {};
  const prerequisites: Record<string, readonly string[]> = {};
  const dependents: Record<string, readonly string[]> = {};

  const orderIndex = new Map(items.map((it) => [it.id, it.index]));
  const sortByIndex = (ids: Iterable<string>): string[] =>
    [...ids].sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));

  for (const item of items) {
    itemById[item.id] = item;
    prerequisites[item.id] = sortByIndex(prereqSets.get(item.id) ?? []);
    dependents[item.id] = sortByIndex(depSets.get(item.id) ?? []);
  }

  return {
    items,
    itemById,
    prerequisites,
    dependents,
    edges,
  };
}

/** Compute all transitive prerequisites of `itemId` in original proposal order (excluding `itemId`). */
export function getTransitivePrerequisites(
  graph: ProposalDependencyGraph,
  itemId: string,
): readonly string[] {
  const visited = new Set<string>();
  const stack = [...(graph.prerequisites[itemId] ?? [])];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const prev of graph.prerequisites[curr] ?? []) {
      if (!visited.has(prev)) stack.push(prev);
    }
  }
  return graph.items.filter((it) => visited.has(it.id)).map((it) => it.id);
}

/** Compute all transitive dependents of `itemId` in original proposal order (excluding `itemId`). */
export function getTransitiveDependents(
  graph: ProposalDependencyGraph,
  itemId: string,
): readonly string[] {
  const visited = new Set<string>();
  const stack = [...(graph.dependents[itemId] ?? [])];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const next of graph.dependents[curr] ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return graph.items.filter((it) => visited.has(it.id)).map((it) => it.id);
}

/**
 * Toggle `itemId` on or off while preserving causal dependency closure:
 * - Enabling `itemId` automatically enables all transitive prerequisites.
 * - Disabling `itemId` automatically disables all transitive dependents.
 */
export function toggleItemWithDependencies(
  graph: ProposalDependencyGraph,
  currentSelectedIds: readonly string[],
  itemId: string,
  targetSelected?: boolean,
): SelectionToggleResult {
  const selected = new Set(currentSelectedIds.filter((id) => graph.itemById[id] !== undefined));
  if (!graph.itemById[itemId]) {
    return {
      selectedItemIds: graph.items.filter((it) => selected.has(it.id)).map((it) => it.id),
      autoAffectedIds: [],
      kind: selected.has(itemId) ? "enabled" : "disabled",
    };
  }

  const shouldEnable = targetSelected ?? !selected.has(itemId);
  const autoAffected: string[] = [];

  if (shouldEnable) {
    selected.add(itemId);
    for (const prereqId of getTransitivePrerequisites(graph, itemId)) {
      if (!selected.has(prereqId)) {
        selected.add(prereqId);
        autoAffected.push(prereqId);
      }
    }
  } else {
    selected.delete(itemId);
    for (const depId of getTransitiveDependents(graph, itemId)) {
      if (selected.has(depId)) {
        selected.delete(depId);
        autoAffected.push(depId);
      }
    }
  }

  return {
    selectedItemIds: graph.items.filter((it) => selected.has(it.id)).map((it) => it.id),
    autoAffectedIds: autoAffected,
    kind: shouldEnable ? "enabled" : "disabled",
  };
}

/**
 * Expand an arbitrary item selection upward so every selected item's transitive prerequisites
 * are also included, returned in deterministic proposal order.
 */
export function closeSelectionWithPrerequisites(
  graph: ProposalDependencyGraph,
  requestedIds: readonly string[],
): readonly string[] {
  const selected = new Set<string>();
  for (const id of requestedIds) {
    if (!graph.itemById[id]) continue;
    selected.add(id);
    for (const prereq of getTransitivePrerequisites(graph, id)) {
      selected.add(prereq);
    }
  }
  return graph.items.filter((it) => selected.has(it.id)).map((it) => it.id);
}

/** Check whether `selectedIds` satisfies every causal prerequisite edge in `graph`. */
export function validateSelectionDependencies(
  graph: ProposalDependencyGraph,
  selectedIds: readonly string[],
): SelectionValidationResult {
  const selected = new Set(selectedIds);
  const missing: DependencyReason[] = [];
  for (const edge of graph.edges) {
    if (selected.has(edge.dependentId) && !selected.has(edge.prerequisiteId)) {
      missing.push(edge);
    }
  }
  return {
    valid: missing.length === 0,
    missingPrerequisites: missing,
  };
}
