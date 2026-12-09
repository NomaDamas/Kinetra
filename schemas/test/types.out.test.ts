// C-01e: output-shape types (`schemas/types.out.ts`) mark fields with defaults as required because the core always
// emits them in `model_dump(mode="json")`. `pnpm lint` (tsc) checks every non-optional access and `@ts-expect-error`.
import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  ControlSchedule as OutControlSchedule,
  Derivation as OutDerivation,
  DesignSpec as OutDesignSpec,
  Project as OutProject,
  Snapshot as OutSnapshot,
  World as OutWorld,
} from "../types.out.ts";
import type { DesignSpec as InDesignSpec } from "../types.ts";

test("output DesignSpec requires parts, materials, instances, joints, actuators, and schedule", () => {
  const emptyInput: InDesignSpec = {};
  assert.deepEqual(emptyInput, {});

  // @ts-expect-error output DesignSpec requires all fields with defaults
  const missingFields: OutDesignSpec = {};
  void missingFields;

  const spec: OutDesignSpec = {
    materials: [],
    parts: [],
    instances: [],
    joints: [],
    actuators: [],
    schedule: { entries: [] },
  };
  // Direct access without undefined guards (issue #491 verification)
  const partCount: number = spec.parts.length;
  const entryCount: number = spec.schedule.entries.length;
  assert.equal(partCount, 0);
  assert.equal(entryCount, 0);
});

test("output Snapshot, Project, World, ControlSchedule, and Derivation expose always-populated fields as required", () => {
  const world: OutWorld = { planet: "earth", terrain_props: [] };
  const schedule: OutControlSchedule = { entries: [] };
  const project: OutProject = {
    design: {
      materials: [],
      parts: [],
      instances: [],
      joints: [],
      actuators: [],
      schedule,
    },
    world,
    assumptions: { assumptions: [] },
  };
  const snap: OutSnapshot = {
    type: "snapshot",
    project_id: "demo",
    epoch: "epoch-1",
    revision: 0,
    verdict: "none",
    project,
  };

  // Required nested accesses on Snapshot without any undefined narrowing
  const counts = {
    parts: snap.project.design.parts.length,
    props: snap.project.world.terrain_props.length,
    entries: snap.project.design.schedule.entries.length,
    assumptions: snap.project.assumptions.assumptions.length,
  };
  assert.deepEqual(counts, { parts: 0, props: 0, entries: 0, assumptions: 0 });

  // Derivation.method is required (not `... | undefined`) on output
  const methodValue: OutDerivation["method"] = "analytic-primitives";
  const methodText: string = methodValue;
  assert.equal(methodText, "analytic-primitives");

  // @ts-expect-error undefined is not assignable to required Derivation.method
  const missingMethod: OutDerivation["method"] = undefined;
  // @ts-expect-error World.terrain_props is required in output types
  const badWorld: OutWorld = { planet: "earth" };
  // @ts-expect-error ControlSchedule.entries is required in output types
  const badSchedule: OutControlSchedule = {};
  // @ts-expect-error Project.design and Project.assumptions are required in output types
  const badProject: OutProject = { world };
  void [missingMethod, badWorld, badSchedule, badProject];
});
