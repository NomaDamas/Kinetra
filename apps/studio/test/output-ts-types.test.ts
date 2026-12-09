// C-01e: Studio web reader code can import strict output-shape types from `@kinetra/schemas/out` so always-populated
// core fields (`spec.parts`, `world.terrain_props`, `schedule.entries`, `Derivation.method`, `Snapshot.project`) do not
// require `undefined` guards.
import { describe, expect, it } from "vitest";
import type {
  ControlSchedule,
  Derivation,
  DesignSpec,
  Project,
  Snapshot,
  World,
} from "@kinetra/schemas/out";
import type { DesignSpec as InputDesignSpec } from "@kinetra/schemas";

describe("C-01e output-shape TS types (@kinetra/schemas/out)", () => {
  it("exposes spec.parts, world.terrain_props, schedule.entries, and Derivation.method as required", () => {
    const emptyInput: InputDesignSpec = {};
    expect(emptyInput).toEqual({});

    const spec: DesignSpec = {
      materials: [],
      parts: [],
      instances: [],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    };
    const world: World = {
      planet: "earth",
      terrain_props: [],
    };
    const project: Project = {
      design: spec,
      world,
      assumptions: { assumptions: [] },
    };
    const snapshot: Snapshot = {
      type: "snapshot",
      project_id: "demo",
      epoch: "epoch-1",
      revision: 0,
      verdict: "none",
      project,
    };

    // Required accesses compile cleanly with zero `undefined` handling
    const partsLen: number = snapshot.project.design.parts.length;
    const propsLen: number = snapshot.project.world.terrain_props.length;
    const entriesLen: number = snapshot.project.design.schedule.entries.length;
    const derivationMethod: Derivation["method"] = "analytic-primitives";
    const methodAsString: string = derivationMethod;

    expect(partsLen).toBe(0);
    expect(propsLen).toBe(0);
    expect(entriesLen).toBe(0);
    expect(methodAsString).toBe("analytic-primitives");

    // @ts-expect-error undefined is not assignable to required Derivation.method
    const badMethod: Derivation["method"] = undefined;
    // @ts-expect-error output DesignSpec requires parts/materials/instances/joints/actuators/schedule
    const missingSpecFields: DesignSpec = {};
    // @ts-expect-error output World requires terrain_props
    const missingProps: World = { planet: "earth" };
    // @ts-expect-error output ControlSchedule requires entries
    const missingEntries: ControlSchedule = {};
    void [badMethod, missingSpecFields, missingProps, missingEntries];
  });
});
