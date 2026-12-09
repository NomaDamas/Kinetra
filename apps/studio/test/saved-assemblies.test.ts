import type { Command, EditCommand, Joint, PartDef, Project, SnapPoint } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  assemblyHash,
  canonicalAssemblyJson,
  parseAssemblyShareLink,
  parseSavedAssemblyFile,
  SavedAssemblies,
  SavedAssemblyError,
  sha256Hex,
  type StringStorage,
} from "../src/library/saved-assemblies.ts";

const DECLARED = {
  ref: "L-01b test fixture declaration",
  declared_by: "studio-test-founder",
  declared_at: "2026-12-09T00:00:00Z",
} as const;
const DEFAULT_SRC = { ref: "Kinetra part definition default parameter" } as const;
const IDENTITY = { x: 0, y: 0, z: 0, w: 1 };
const NOW = "2026-12-09T01:02:03.000Z";

function snap(id: string, kind: string, accepts: string[], x: number): SnapPoint {
  return {
    badge: "declared",
    source: DECLARED,
    id,
    kind,
    accepts,
    position: {
      x: { offset: x, terms: [] },
      y: { offset: 0, terms: [] },
      z: { offset: 0, terms: [] },
    },
    orientation: IDENTITY,
  };
}

function massPart(id: string, snaps: SnapPoint[]): PartDef {
  return {
    id,
    name: id,
    mass_parameter: "mass",
    parameters: [
      {
        name: "mass",
        unit: "kg",
        default: { badge: "default", source: DEFAULT_SRC, value: 1, unit: "kg" },
        min: { badge: "default", source: DEFAULT_SRC, value: 0.1, unit: "kg" },
        max: { badge: "default", source: DEFAULT_SRC, value: 10, unit: "kg" },
      },
    ],
    specs: [],
    snap_points: snaps,
  };
}

function inst(id: string, part: string, x: number, mass: number) {
  return {
    id,
    part,
    parameters: [{ name: "mass", badge: "declared" as const, source: DECLARED, value: mass, unit: "kg" as const }],
    material: null,
    pose: { badge: "declared" as const, source: DECLARED, position: { x, y: 0, z: 0 }, orientation: IDENTITY },
  };
}

function fixedJoint(id: string, a: [string, string], b: [string, string], kind: Joint["kind"] = "fixed"): Joint {
  return {
    id,
    kind,
    a: { instance: a[0], snap_point: a[1] },
    b: { instance: b[0], snap_point: b[1] },
    axis: kind === "fixed" ? null : { badge: "declared", source: DECLARED, x: 0, y: 0, z: 1 },
    limits: null,
    break_threshold: { badge: "declared", source: DECLARED, value: 450, unit: "N" },
  };
}

/** base-1 -> arm-1 -> motor-1 -> wheel-1 (hinge); battery-1 outside supplies the motor. */
function sourceProject(): Project {
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [
        massPart("base", [snap("out", "mount", ["mount"], 0)]),
        massPart("arm", [snap("in", "mount", ["mount"], 0), snap("out", "mount", ["mount"], 1)]),
        massPart("motor", [snap("in", "mount", ["mount"], 0), snap("shaft", "shaft", ["shaft"], 1)]),
        massPart("wheel", [snap("hub", "shaft", ["shaft"], 0)]),
        massPart("battery", []),
      ],
      instances: [
        inst("base-1", "base", 0, 5),
        inst("arm-1", "arm", 1, 0.5),
        inst("motor-1", "motor", 2, 1.2),
        inst("wheel-1", "wheel", 3, 0.8),
        inst("battery-1", "battery", 9, 2),
      ],
      joints: [
        fixedJoint("j-base-arm", ["base-1", "out"], ["arm-1", "in"]),
        fixedJoint("j-arm-motor", ["arm-1", "out"], ["motor-1", "in"]),
        fixedJoint("j-motor-wheel", ["motor-1", "shaft"], ["wheel-1", "hub"], "hinge"),
      ],
      actuators: [
        { id: "drive", kind: "motor", instance: "motor-1", joint: "j-motor-wheel", supply: "battery-1" },
      ],
      schedule: {
        entries: [
          { type: "actuate", id: "sched-drive", badge: "declared", source: DECLARED, actuator: "drive", start: 0, end: 4, command: 0.8 },
        ],
      },
    },
    assumptions: {
      assumptions: [
        {
          key: "motor_mass",
          label: "Motor mass",
          value: { badge: "declared", source: DECLARED, value: 1.2, unit: "kg" },
          distribution: { kind: "fixed" },
          confidence: "high",
          editable: true,
          binding: { kind: "instance_parameter", instance: "motor-1", parameter: "mass" },
        },
      ],
    },
  };
}

function targetProject(): Project {
  return {
    world: { planet: "mars", terrain_props: [] },
    design: {
      materials: [],
      parts: [massPart("base", [snap("out", "mount", ["mount"], 0)])],
      instances: [inst("base-1", "base", 0, 5)],
      joints: [],
      actuators: [],
    },
  };
}

function editsOf(command: Command | null): EditCommand[] {
  if (!command) return [];
  return command.type === "batch" ? [...command.commands] : [command];
}

/** Minimal applier for the add_* edits an insert emits (the engine's `apply_command` is the real one). */
function apply(project: Project, command: Command | null): Project {
  const d = project.design!;
  const design = {
    materials: [...(d.materials ?? [])],
    parts: [...(d.parts ?? [])],
    instances: [...(d.instances ?? [])],
    joints: [...(d.joints ?? [])],
    actuators: [...(d.actuators ?? [])],
    schedule: { entries: [...(d.schedule?.entries ?? [])] },
  };
  const assumptions = [...(project.assumptions?.assumptions ?? [])];
  for (const e of editsOf(command)) {
    if (e.type === "add_material_def") design.materials.push(e.material);
    else if (e.type === "add_part_def") design.parts.push(e.part);
    else if (e.type === "add_instance") design.instances.push(e.instance);
    else if (e.type === "add_joint") design.joints.push(e.joint);
    else if (e.type === "add_actuator") design.actuators.push(e.actuator);
    else if (e.type === "add_control_entry") design.schedule.entries.push(e.entry);
    else if (e.type === "add_assumption") assumptions.push(e.assumption);
    else throw new Error(`unexpected edit ${e.type}`);
  }
  return { ...project, design, assumptions: { assumptions } };
}

function memoryStorage(): StringStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function newManager(storage?: StringStorage): SavedAssemblies {
  return new SavedAssemblies({ now: () => NOW, storage });
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof SavedAssemblyError) return e.code;
    throw e;
  }
  return "no-error";
}

describe("library-mine: SHA-256 and canonical JSON", () => {
  it("matches the FIPS 180-4 vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("ignores key order, collection order and -0, never value", () => {
    const a = { b: 1, a: [{ id: "y" }, { id: "x" }], instances: [{ id: "q" }, { id: "p" }] };
    const b = { instances: [{ id: "p" }, { id: "q" }], a: [{ id: "y" }, { id: "x" }], b: 1 };
    expect(canonicalAssemblyJson(a)).toBe(canonicalAssemblyJson(b));
    expect(canonicalAssemblyJson({ v: -0 })).toBe('{"v":0}');
    expect(assemblyHash({ v: 1 })).not.toBe(assemblyHash({ v: 2 }));
  });
});

describe("library-mine: save, load, delete", () => {
  it("saves the selected sub-assembly with internal joints and counts what it drops", () => {
    const mine = newManager();
    const saved = mine.save({ project: sourceProject(), name: "  바퀴 모듈 ", rootInstanceId: "arm-1" });

    expect(saved.file.name).toBe("바퀴 모듈");
    expect(saved.file.bundle.instances.map((i) => i.id)).toEqual(["arm-1", "motor-1", "wheel-1"]);
    expect(saved.file.bundle.joints.map((j) => j.id)).toEqual(["j-arm-motor", "j-motor-wheel"]);
    expect(saved.file.bundle.parts.map((p) => p.id).sort()).toEqual(["arm", "motor", "wheel"]);
    expect(saved.file.bundle.actuators[0]?.supply).toBeNull();
    expect(saved.file.bundle.schedule_entries.map((e) => e.id)).toEqual(["sched-drive"]);
    expect(saved.file.bundle.assumptions.map((a) => a.key)).toEqual(["motor_mass"]);

    expect(saved.summary).toMatchObject({
      instanceCount: 3,
      jointCount: 2,
      actuatorCount: 1,
      droppedBoundaryJointCount: 1,
      droppedSupplyLinkCount: 1,
      massBadge: "sim",
      massComplete: true,
    });
    expect(saved.summary.totalMassKg).toBeCloseTo(0.5 + 1.2 + 0.8, 12);
    expect(mine.load(saved.id)).toBe(saved);
    expect(mine.list()).toHaveLength(1);
  });

  it("records the save as a declared value with who and when (V5)", () => {
    const saved = newManager().save({
      project: sourceProject(),
      name: "모듈",
      rootInstanceId: "arm-1",
      declaredBy: "founder-1",
    });
    expect(saved.file.provenance.badge).toBe("declared");
    expect(saved.file.provenance.source.declared_by).toBe("founder-1");
    expect(saved.file.provenance.source.declared_at).toBe(NOW);
    // Original badges and sources of definitions and poses are kept verbatim.
    expect(saved.file.bundle.instances[0]?.pose.source).toEqual(DECLARED);
    expect(saved.file.bundle.parts[0]?.parameters?.[0]?.default.badge).toBe("default");
  });

  it("refuses empty, duplicate and empty-selection saves and keeps the list unchanged", () => {
    const mine = newManager();
    expect(codeOf(() => mine.save({ project: sourceProject(), name: "   ", rootInstanceId: "arm-1" }))).toBe("empty_name");
    mine.save({ project: sourceProject(), name: "같은 이름", rootInstanceId: "arm-1" });
    expect(codeOf(() => mine.save({ project: sourceProject(), name: "같은 이름", rootInstanceId: "wheel-1" }))).toBe("name_taken");
    expect(codeOf(() => mine.save({ project: sourceProject(), name: "없음", rootInstanceId: "ghost" }))).toBe("empty_selection");
    expect(mine.list()).toHaveLength(1);
  });

  it("deletes, renames, and refuses to load what is gone", () => {
    const mine = newManager();
    const a = mine.save({ project: sourceProject(), name: "A", rootInstanceId: "arm-1" });
    const b = mine.save({ project: sourceProject(), name: "B", rootInstanceId: "wheel-1" });
    expect(mine.rename(a.id, "A2").file.name).toBe("A2");
    expect(codeOf(() => mine.rename(a.id, "B"))).toBe("name_taken");
    expect(mine.remove(a.id)).toBe(true);
    expect(mine.remove(a.id)).toBe(false);
    expect(codeOf(() => mine.load(a.id))).toBe("not_found");
    expect(mine.list().map((e) => e.id)).toEqual([b.id]);
  });

  it("persists through storage and restores the same list", () => {
    const storage = memoryStorage();
    const first = newManager(storage);
    const saved = first.save({ project: sourceProject(), name: "저장됨", rootInstanceId: "arm-1" });
    const second = newManager(storage);
    expect(second.list().map((e) => e.file.bundle_hash)).toEqual([saved.file.bundle_hash]);
    second.remove(saved.id);
    expect(newManager(storage).list()).toHaveLength(0);

    storage.setItem("kinetra.studio.saved-assemblies", "{not json");
    expect(codeOf(() => newManager(storage))).toBe("storage_corrupt");
  });
});

describe("library-mine: insert into another project keeps every joint", () => {
  it("emits one atomic batch that reproduces joints, actuator, schedule and assumption", () => {
    const mine = newManager();
    const saved = mine.save({ project: sourceProject(), name: "바퀴 모듈", rootInstanceId: "arm-1" });
    const plan = mine.planInsert(saved.id, { project: targetProject(), commandId: "ins-1", baseRevision: 3, origin: "agent" });

    expect(plan.command?.type).toBe("batch");
    expect(plan.publish).toMatchObject({ type: "publish", id: "ins-1", base_revision: 3, origin: "agent" });
    expect([...plan.addedPartIds].sort()).toEqual(["arm", "motor", "wheel"]);

    const after = apply(targetProject(), plan.command);
    const joints = after.design!.joints!;
    expect(joints.map((j) => [j.id, j.kind, j.a, j.b, j.axis, j.break_threshold])).toEqual(
      saved.file.bundle.joints.map((j) => [j.id, j.kind, j.a, j.b, j.axis, j.break_threshold]),
    );
    expect(after.design!.instances!.map((i) => i.id)).toEqual(["base-1", "arm-1", "motor-1", "wheel-1"]);
    expect(after.design!.actuators).toEqual([
      { id: "drive", kind: "motor", instance: "motor-1", joint: "j-motor-wheel", supply: null },
    ]);
    expect(after.design!.schedule?.entries?.[0]).toMatchObject({ id: "sched-drive", actuator: "drive" });
    expect(after.assumptions?.assumptions?.[0]).toMatchObject({
      key: "motor_mass",
      binding: { kind: "instance_parameter", instance: "motor-1", parameter: "mass" },
    });
    // Every inserted joint still points at existing instances and snap points.
    const instanceIds = new Set(after.design!.instances!.map((i) => i.id));
    for (const j of joints) {
      expect(instanceIds.has(j.a.instance) && instanceIds.has(j.b.instance)).toBe(true);
    }
  });

  it("remaps ids on collision and keeps joints, actuators and assumptions consistent", () => {
    const mine = newManager();
    const saved = mine.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const once = apply(targetProject(), mine.planInsert(saved.id, { project: targetProject() }).command);
    const plan = mine.planInsert(saved.id, { project: once });
    const twice = apply(once, plan.command);

    expect(plan.instanceIdMap["arm-1"]).not.toBe("arm-1");
    const ids = twice.design!.instances!.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    const armCopy = plan.instanceIdMap["arm-1"]!;
    const motorCopy = plan.instanceIdMap["motor-1"]!;
    const wheelCopy = plan.instanceIdMap["wheel-1"]!;
    expect(twice.design!.joints!.find((j) => j.id === plan.jointIdMap["j-arm-motor"])).toMatchObject({
      a: { instance: armCopy, snap_point: "out" },
      b: { instance: motorCopy, snap_point: "in" },
    });
    const drive = twice.design!.actuators!.find((a) => a.id === plan.actuatorIdMap["drive"])!;
    expect(drive).toMatchObject({ instance: motorCopy, joint: plan.jointIdMap["j-motor-wheel"] });
    expect(twice.design!.joints!.find((j) => j.id === drive.joint)?.b.instance).toBe(wheelCopy);
    expect(twice.assumptions!.assumptions!.map((a) => a.key)).toEqual(["motor_mass", plan.assumptionKeyMap["motor_mass"]]);
    expect(twice.design!.parts!.filter((p) => p.id === "arm")).toHaveLength(1);
  });

  it("translates poses rigidly and relabels the moved pose as declared", () => {
    const mine = newManager();
    const saved = mine.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const plan = mine.planInsert(saved.id, { project: targetProject(), offsetM: { x: 0, y: 0.5, z: 0 } });
    const after = apply(targetProject(), plan.command);
    const arm = after.design!.instances!.find((i) => i.id === "arm-1")!;
    const wheel = after.design!.instances!.find((i) => i.id === "wheel-1")!;
    expect(arm.pose.position).toEqual({ x: 1, y: 0.5, z: 0 });
    expect(wheel.pose.position.x - arm.pose.position.x).toBe(2);
    expect(arm.pose.badge).toBe("declared");
  });

  it("refuses to overwrite a same-id part that has another definition", () => {
    const mine = newManager();
    const saved = mine.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const conflicting = targetProject();
    conflicting.design!.parts!.push({ ...massPart("arm", []), name: "다른 암" });
    expect(codeOf(() => mine.planInsert(saved.id, { project: conflicting }))).toBe("definition_conflict");
  });
});

describe("library-mine: canonical JSON export and import", () => {
  it("round-trips byte for byte and gives the same hash for an equal assembly", () => {
    const a = newManager();
    const saved = a.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const text = a.exportJson(saved.id);
    expect(text.endsWith("\n")).toBe(true);

    const b = newManager();
    const imported = b.importJson(text);
    expect(imported.origin).toBe("imported");
    expect(b.exportJson(imported.id)).toBe(text);
    expect(imported.file.bundle_hash).toBe(saved.file.bundle_hash);
  });

  it("reads a reordered file as the same assembly", () => {
    const a = newManager();
    const saved = a.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const file = JSON.parse(a.exportJson(saved.id));
    file.bundle.instances.reverse();
    file.bundle.joints.reverse();
    const reordered = parseSavedAssemblyFile(JSON.stringify(file));
    expect(reordered.bundle_hash).toBe(saved.file.bundle_hash);
  });

  it("refuses edited, cut-off and foreign files with the right reason", () => {
    const a = newManager();
    const saved = a.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const text = a.exportJson(saved.id);
    const b = newManager();

    const edited = JSON.parse(text);
    edited.bundle.instances[0].parameters[0].value = 999;
    expect(codeOf(() => b.importJson(JSON.stringify(edited)))).toBe("hash_mismatch");
    expect(codeOf(() => b.importJson(text.slice(0, 200)))).toBe("not_json");
    expect(codeOf(() => b.importJson('{"format":"kinetra-project"}'))).toBe("not_an_assembly_file");
    const future = JSON.parse(text);
    future.version = 2;
    expect(codeOf(() => b.importJson(JSON.stringify(future)))).toBe("unsupported_version");
    expect(b.list()).toHaveLength(0);
  });

  it("refuses values whose badge and source disagree (V5), even with a matching hash", () => {
    const a = newManager();
    const saved = a.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const file = JSON.parse(a.exportJson(saved.id));
    file.bundle.instances[0].pose.badge = "cite"; // cited but no locator/url
    file.bundle_hash = assemblyHash(file.bundle);
    expect(codeOf(() => a.importJson(JSON.stringify(file)))).toBe("invalid_provenance");

    const placeholder = JSON.parse(a.exportJson(saved.id));
    placeholder.bundle.instances[0].pose.source.ref = "N/A";
    placeholder.bundle_hash = assemblyHash(placeholder.bundle);
    expect(codeOf(() => a.importJson(JSON.stringify(placeholder)))).toBe("invalid_provenance");
  });

  it("refuses a joint that points outside the file, even with a matching hash", () => {
    const a = newManager();
    const saved = a.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const file = JSON.parse(a.exportJson(saved.id));
    file.bundle.joints[0].b.instance = "ghost-1";
    file.bundle_hash = assemblyHash(file.bundle);
    expect(codeOf(() => a.importJson(JSON.stringify(file)))).toBe("invalid_assembly");
  });
});

describe("library-mine: share links", () => {
  it("carries the whole file in the URL fragment and reads it back", () => {
    const a = newManager();
    const saved = a.save({ project: sourceProject(), name: "공유 모듈 ✓", rootInstanceId: "arm-1" });
    const link = a.shareLink(saved.id, "https://studio.example/app?x=1#old");

    expect(link.startsWith("https://studio.example/app?x=1#kinetra-assembly=")).toBe(true);
    expect(link).not.toMatch(/\s/);
    expect(parseAssemblyShareLink(link)).toEqual(saved.file);

    const b = newManager();
    const imported = b.importShareLink(link);
    expect(imported.file.name).toBe("공유 모듈 ✓");
    expect(imported.file.bundle_hash).toBe(saved.file.bundle_hash);
  });

  it("refuses links without a payload, with bad base64, or with a tampered payload", () => {
    const a = newManager();
    const saved = a.save({ project: sourceProject(), name: "모듈", rootInstanceId: "arm-1" });
    const link = a.shareLink(saved.id, "https://studio.example/");
    expect(codeOf(() => parseAssemblyShareLink("https://studio.example/"))).toBe("bad_share_link");
    expect(codeOf(() => parseAssemblyShareLink("https://studio.example/#other=1"))).toBe("bad_share_link");
    expect(codeOf(() => parseAssemblyShareLink("https://studio.example/#kinetra-assembly=***"))).toBe("bad_share_link");
    const tampered = `${link.slice(0, -6)}AAAAAA`;
    expect(["bad_share_link", "not_json", "invalid_assembly", "hash_mismatch", "invalid_provenance", "not_an_assembly_file"]).toContain(
      codeOf(() => parseAssemblyShareLink(tampered)),
    );
  });
});
