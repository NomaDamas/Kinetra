import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ActuateEntry,
  Actuator,
  Badge,
  Instance,
  MassProperties,
  PartDef,
  Project,
  Quaternion,
  Source,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, type ValueBadgeKind } from "@kinetra/ui";
import { describe, expect, it, vi } from "vitest";
import {
  AUTO_KILONEWTON_THRESHOLD_N,
  DEFAULT_COT_MARKER_RADIUS_PX,
  FORBIDDEN_THRUST_OVERLAY_TERMS,
  THRUST_ALL_OFF_AT_TIME_NOTE,
  THRUST_COUPLE_ONLY_NOTE,
  THRUST_MAX_THRUST_BASIS_NOTE,
  THRUST_NO_THRUSTERS_LABEL,
  THRUST_NO_THRUSTERS_SWITCH_REASON,
  THRUST_OVERLAY_DEFAULT_ASSUMPTIONS,
  THRUST_OVERLAY_EVIDENCE_LABEL,
  THRUST_OVERLAY_EVIDENCE_LEVEL,
  THRUST_OVERLAY_FRAME_LABEL,
  THRUST_OVERLAY_HONESTY_BANNER,
  THRUST_PROPELLANT_DRAWN_NOTE,
  THRUST_PROPELLANT_FULL_NOTE,
  THRUST_PROPELLANT_FULL_SHORT_LABEL,
  ThrustOverlay,
  buildThrustOverlayFromServerResult,
  buildThrustPanelViewModel,
  buildThrusterOpenings,
  computeOffsetMomentDisclosure,
  computeOpeningImpulse,
  computeThrustOverlayFromProject,
  deriveScheduleTimePresets,
  evaluateThrustCurveAt,
  formatThrustBadgeLabel,
  formatThrustForce,
  integrateThrustCurveImpulse,
  isThrusterOutOfCatalog,
  projectThrustOverlay,
  verifyThrustOverlayParity,
  type RawServerThrustCenter,
  type TankPropellantStoreInput,
} from "../src/inspector/thrust-overlay.ts";
import { createDefaultCamera, type ViewportSize } from "../src/viewport/camera.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const VIEWPORT: ViewportSize = { width: 960, height: 600 };

const CITE_SRC: Source = {
  ref: "VACCO 48003040 Cold Gas Thruster Datasheet (test fixture)",
  locator: "Operating Parameters, 2.0 lbf",
};
const DECLARED_SRC: Source = {
  ref: "Founder declared thruster specification (test fixture)",
  declared_by: "founder-test",
  declared_at: "2026-12-09T00:00:00Z",
};
const ESTIMATE_SRC: Source = {
  ref: "Linear opening ramp shape estimate (test fixture)",
};
const DEFAULT_SRC: Source = {
  ref: "Kinetra default snap frame (test fixture)",
};
const SIM_SRC: Source = {
  ref: "kinetra_engine.parts.mass_properties (analytic primitives)",
};

const IDENTITY_QUAT: Quaternion = { x: 0, y: 0, z: 0, w: 1 };
/** 180° rotation around +X: maps local +Z to -Z (nozzle pointing down -> force points +Z up). */
const ROT_X_180: Quaternion = { x: 1, y: 0, z: 0, w: 0 };

function makeBodyPart(id: string, name: string, role: PartDef["role"] = null): PartDef {
  return {
    id,
    name,
    role,
    mass_parameter: null,
    parameters: [],
    snap_points: [],
  };
}

function makeThrusterPart(params: {
  readonly id: string;
  readonly name: string;
  readonly ratedThrustN: number;
  readonly propellantFlowKgS: number;
  readonly rampTimeS: number;
  readonly specBadge?: Badge;
  readonly curveBadge?: Badge;
  /** Local nozzle position [m]. */
  readonly nozzlePos?: { readonly x: number; readonly y: number; readonly z: number };
  /** Nozzle snap frame orientation (+Z = exhaust, -Z = force on part). */
  readonly nozzleOrientation?: Quaternion;
}): PartDef {
  const specBadge = params.specBadge ?? "cite";
  const curveBadge = params.curveBadge ?? "estimate";
  const specSrc = specBadge === "declared" ? DECLARED_SRC : CITE_SRC;
  const curveSrc =
    curveBadge === "declared"
      ? DECLARED_SRC
      : curveBadge === "cite"
        ? CITE_SRC
        : ESTIMATE_SRC;
  const nozzlePos = params.nozzlePos ?? { x: 0, y: 0, z: 0 };
  const nozzleOri = params.nozzleOrientation ?? ROT_X_180; // exhaust -Z -> force +Z

  return {
    id: params.id,
    name: params.name,
    role: "thruster",
    mass_parameter: null,
    parameters: [],
    specs: [
      {
        name: "rated_thrust",
        value: params.ratedThrustN,
        unit: "N",
        badge: specBadge,
        source: specSrc,
      },
      {
        name: "propellant_flow",
        value: params.propellantFlowKgS,
        unit: "kg/s",
        badge: specBadge,
        source: specSrc,
      },
    ],
    curves: [
      {
        name: "thrust",
        curve: {
          badge: curveBadge,
          source: curveSrc,
          x_unit: "s",
          y_unit: "N",
          points: [
            { x: 0, y: 0 },
            { x: params.rampTimeS, y: params.ratedThrustN },
          ],
        },
      },
    ],
    snap_points: [
      {
        id: "nozzle",
        kind: "nozzle",
        accepts: [],
        badge: "default",
        source: DEFAULT_SRC,
        position: {
          x: { offset: nozzlePos.x, terms: [] },
          y: { offset: nozzlePos.y, terms: [] },
          z: { offset: nozzlePos.z, terms: [] },
        },
        orientation: nozzleOri,
      },
    ],
  };
}

function makeInstance(params: {
  readonly id: string;
  readonly part: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly orientation?: Quaternion;
}): Instance {
  return {
    id: params.id,
    part: params.part,
    material: null,
    parameters: [],
    pose: {
      badge: "cite",
      source: CITE_SRC,
      position: { ...params.position },
      orientation: params.orientation ?? IDENTITY_QUAT,
    },
  };
}

function makeMassProperties(params: {
  readonly partId: string;
  readonly massKg: number;
  readonly localCom?: { readonly x: number; readonly y: number; readonly z: number };
}): MassProperties {
  const com = params.localCom ?? { x: 0, y: 0, z: 0 };
  return {
    part_id: params.partId,
    volume: { value: 0.001, unit: "m^3", badge: "sim", source: SIM_SRC },
    mass: { value: params.massKg, unit: "kg", badge: "sim", source: SIM_SRC },
    center_of_mass: {
      x: com.x,
      y: com.y,
      z: com.z,
      unit: "m",
      badge: "sim",
      source: SIM_SRC,
    },
    inertia: {
      ixx: 0.01,
      iyy: 0.01,
      izz: 0.01,
      ixy: 0,
      ixz: 0,
      iyz: 0,
      unit: "kg*m^2",
      badge: "sim",
      source: SIM_SRC,
    },
    derivation: {
      method: "analytic-primitives",
      material_id: null,
      density: { value: params.massKg / 0.001, unit: "kg/m^3", badge: "cite", source: CITE_SRC },
      shape: { badge: "cite", source: CITE_SRC },
      parameters: [],
      components: [],
      input_badges: ["cite"],
      assumptions: ["단일 강체 근사"],
    },
  };
}

function makeActuateEntry(
  id: string,
  actuator: string,
  start: number,
  end: number,
  command: number,
): ActuateEntry {
  return {
    type: "actuate",
    id,
    actuator,
    start,
    end,
    command,
    badge: "declared",
    source: DECLARED_SRC,
  };
}

function makeTestProject(params: {
  readonly parts: readonly PartDef[];
  readonly instances: readonly Instance[];
  readonly actuators: readonly Actuator[];
  readonly entries?: readonly ActuateEntry[];
}): Project {
  return {
    design: {
      parts: [...params.parts],
      materials: [],
      instances: [...params.instances],
      joints: [],
      actuators: [...params.actuators],
      schedule: {
        entries: [...(params.entries ?? [])],
      },
    },
    world: {
      planet: "earth",
      terrain_props: [],
    },
  };
}

describe("B-13 ThrustOverlay: center-of-thrust, thrust line, offset moment, dry/wet CoM & V5 provenance", () => {
  it("matches kinetra_engine.statics.thrust_center (X-06) verbatim on real starter rocket-car.json across schedule times and offset variant", () => {
    const starterPath = resolve(REPO_ROOT, "data/starters/rocket-car.json");
    const rawStarter = JSON.parse(readFileSync(starterPath, "utf8")) as { project: Project };
    const project = rawStarter.project;

    const fixturePath = resolve(REPO_ROOT, "apps/studio/test/fixtures/rocket-car-thrust.json");
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      per_instance: Record<string, MassProperties>;
      at_0: RawServerThrustCenter;
      at_0_025: RawServerThrustCenter;
      at_0_5: RawServerThrustCenter;
      at_2_0: RawServerThrustCenter;
      unscheduled: RawServerThrustCenter;
      offset_y_0_08_at_0_5: RawServerThrustCenter;
    };

    // 1. Steady burn at t = 0.5 s (past 0.05 s ramp): 5 N along +X through CoM.
    const snapSteady = computeThrustOverlayFromProject(project, fixture.per_instance, {
      timeS: 0.5,
    });
    const serverSteady = buildThrustOverlayFromServerResult(fixture.at_0_5, project);

    const paritySteady = verifyThrustOverlayParity(snapSteady, {
      forceN: serverSteady.forceN,
      torqueNm: serverSteady.torqueNm,
      centerOfThrustM: serverSteady.centerOfThrustM,
      momentArmM: serverSteady.momentArmM,
    });
    expect(paritySteady.matches).toBe(true);
    expect(paritySteady.forceDiffN).toBeLessThan(1e-12);
    expect(paritySteady.torqueDiffNm).toBeLessThan(1e-12);
    expect(paritySteady.centerDiffM!).toBeLessThan(1e-12);
    expect(snapSteady.forceN.x).toBeCloseTo(5.0, 12);
    expect(snapSteady.basis).toBe("schedule");
    expect(snapSteady.timeS).toBe(0.5);
    expect(snapSteady.inputBadges).toEqual(["declared"]);
    expect(snapSteady.badge).toBe("declared");
    expect(snapSteady.thrusters[0]!.badgeLabel).toBe("사용자 선언");

    // 2. Mid-ramp at t = 0.025 s: exactly half thrust (2.5 N).
    const snapRamp = computeThrustOverlayFromProject(project, fixture.per_instance, {
      timeS: 0.025,
    });
    const serverRamp = buildThrustOverlayFromServerResult(fixture.at_0_025, project);
    expect(snapRamp.forceN.x).toBeCloseTo(2.5, 12);
    expect(snapRamp.forceN.x).toBeCloseTo(serverRamp.forceN.x, 12);
    expect(snapRamp.thrusters[0]!.region).toBe("ramp");

    // 3. At t = 2.0 s (interval [0, 2) is half-open -> thruster OFF): zero thrust, all_off_at_time.
    const snapAfter = computeThrustOverlayFromProject(project, fixture.per_instance, {
      timeS: 2.0,
    });
    const serverAfter = buildThrustOverlayFromServerResult(fixture.at_2_0, project);
    expect(snapAfter.status).toBe("all_off_at_time");
    expect(snapAfter.thrusters).toHaveLength(0);
    expect(snapAfter.forceMagnitudeN).toBe(0);
    expect(snapAfter.coupleOnly).toBe(true);
    expect(serverAfter.status).toBe("all_off_at_time");

    // 4. Unscheduled rocket-car -> max_thrust basis with exact SC-15 / X-06 note.
    const projectUnscheduled: Project = {
      ...project,
      design: {
        ...project.design!,
        schedule: { entries: [] },
      },
    };
    const snapUnsched = computeThrustOverlayFromProject(
      projectUnscheduled,
      fixture.per_instance,
    );
    const serverUnsched = buildThrustOverlayFromServerResult(
      fixture.unscheduled,
      projectUnscheduled,
    );
    expect(snapUnsched.basis).toBe("max_thrust");
    expect(snapUnsched.timeS).toBeNull();
    expect(snapUnsched.basisNote).toBe(THRUST_MAX_THRUST_BASIS_NOTE);
    expect(snapUnsched.propellantNote).toBe(THRUST_PROPELLANT_FULL_NOTE);
    expect(snapUnsched.forceN.x).toBeCloseTo(serverUnsched.forceN.x, 12);

    // 5. Off-axis rocket-car (rocket-1 shifted +0.08 m in Y) -> exact yaw torque tau_z & lever arm parity with X-06.
    const projectOffset: Project = {
      ...project,
      design: {
        ...project.design!,
        instances: project.design!.instances!.map((inst) =>
          inst.id === "rocket-1"
            ? {
                ...inst,
                pose: {
                  ...inst.pose,
                  position: { ...inst.pose.position, y: 0.08 },
                },
              }
            : inst,
        ),
      },
    };
    const snapOffset = computeThrustOverlayFromProject(projectOffset, fixture.per_instance, {
      timeS: 0.5,
    });
    const serverOffset = buildThrustOverlayFromServerResult(
      fixture.offset_y_0_08_at_0_5,
      projectOffset,
    );
    const parityOffset = verifyThrustOverlayParity(snapOffset, {
      forceN: serverOffset.forceN,
      torqueNm: serverOffset.torqueNm,
      centerOfThrustM: serverOffset.centerOfThrustM,
      momentArmM: serverOffset.momentArmM,
    });
    expect(parityOffset.matches).toBe(true);
    expect(parityOffset.torqueDiffNm).toBeLessThan(1e-12);
    expect(parityOffset.momentArmDiffM!).toBeLessThan(1e-12);
    expect(snapOffset.offsetMoment!.hasOffsetTorque).toBe(true);
    expect(snapOffset.offsetMoment!.dominantTorqueAxis).toBe("z");
    expect(snapOffset.torqueNm.z).toBeCloseTo(serverOffset.torqueNm.z, 12);
    expect(snapOffset.momentArmM!).toBeCloseTo(serverOffset.momentArmM!, 12);
  });

  it("evaluates multi-thruster schedule transitions (touching openings, command 0, staggered starts) identically to X-06", () => {
    const F = 8.896443230521; // VACCO 48003040 2.0 lbf
    const T_OPEN = 0.007;
    const FLOW = 0.012110916249;
    const PLATE_A = 0.1;

    const platePart = makeBodyPart("plate", "기판");
    const thrusterPart = makeThrusterPart({
      id: "vacco",
      name: "냉가스 추력기",
      ratedThrustN: F,
      propellantFlowKgS: FLOW,
      rampTimeS: T_OPEN,
      specBadge: "cite",
      curveBadge: "estimate",
    });

    const plateInst = makeInstance({ id: "plate", part: "plate", position: { x: 0, y: 0, z: 0 } });
    const jetA = makeInstance({ id: "jet-a", part: "vacco", position: { x: PLATE_A, y: 0, z: 0 } });
    const jetB = makeInstance({ id: "jet-b", part: "vacco", position: { x: -PLATE_A, y: 0, z: 0 } });

    const mpMap: Record<string, MassProperties> = {
      plate: makeMassProperties({ partId: "plate", massKg: 2.0 }),
      "jet-a": makeMassProperties({ partId: "vacco", massKg: 0.5 }),
      "jet-b": makeMassProperties({ partId: "vacco", massKg: 0.5 }),
    };

    const proj = makeTestProject({
      parts: [platePart, thrusterPart],
      instances: [plateInst, jetA, jetB],
      actuators: [
        { id: "a", kind: "thruster", instance: "jet-a", supply: null },
        { id: "b", kind: "thruster", instance: "jet-b", supply: null },
      ],
      entries: [
        // Touching entries on `a` (0..3 at cmd 1.0, then 3..10 at cmd 1.0 -> single opening at on=0)
        makeActuateEntry("ea-1", "a", 0, 3, 1.0),
        makeActuateEntry("ea-2", "a", 3, 10, 1.0),
        // `b` starts at t = 5 s
        makeActuateEntry("eb-1", "b", 5, 10, 1.0),
      ],
    });

    // Touching entries merge into a single opening with openedAt = 0.
    const openingsA = buildThrusterOpenings(
      proj.design!.schedule!.entries!.filter((e): e is ActuateEntry => e.type === "actuate"),
      "a",
    );
    expect(openingsA).toHaveLength(2);
    expect(openingsA[0]!.openedAt).toBe(0);
    expect(openingsA[1]!.openedAt).toBe(0);

    // At t = 1 s: only `a` is ON -> F = +F z, CoT x = +0.1, tau_y = -0.1 * F, badge = cite.
    const at1 = computeThrustOverlayFromProject(proj, mpMap, { timeS: 1.0 });
    expect(at1.thrusters.map((t) => t.actuatorId)).toEqual(["a"]);
    expect(at1.forceN.z).toBeCloseTo(F, 12);
    expect(at1.torqueNm.y).toBeCloseTo(-PLATE_A * F, 12);
    expect(at1.centerOfThrustM!.x).toBeCloseTo(PLATE_A, 12);
    expect(at1.momentArmM!).toBeCloseTo(PLATE_A, 12);
    expect(at1.inputBadges).toEqual(["cite"]);

    // At t = 3.001 s: `a` stayed open across touching entries, so it is STILL steady (no ramp restart).
    const at3 = computeThrustOverlayFromProject(proj, mpMap, { timeS: 3.001 });
    expect(at3.forceN.z).toBeCloseTo(F, 12);
    expect(at3.thrusters[0]!.region).toBe("steady");
    expect(at3.thrusters[0]!.badge).toBe("cite");

    // At t = 5 + T_OPEN / 2: `a` is steady (F, cite) and `b` is mid-ramp (F/2, estimate).
    const at5Ramp = computeThrustOverlayFromProject(proj, mpMap, { timeS: 5 + T_OPEN / 2 });
    expect(at5Ramp.thrusters.map((t) => t.actuatorId)).toEqual(["a", "b"]);
    expect(at5Ramp.forceN.z).toBeCloseTo(1.5 * F, 12);
    expect(at5Ramp.torqueNm.y).toBeCloseTo(-PLATE_A * F + PLATE_A * (F / 2), 12);
    expect(at5Ramp.centerOfThrustM!.x).toBeCloseTo((PLATE_A * F - PLATE_A * (F / 2)) / (1.5 * F), 12);
    // V5 propagation: `a` is cite (steady), `b` is estimate (ramp) -> weakest is estimate.
    expect(at5Ramp.inputBadges).toEqual(["cite", "estimate"]);
    expect(at5Ramp.badge).toBe("estimate");

    // At t = 6 s: both steady -> symmetric, 2F, zero torque, CoT x = 0.
    const at6 = computeThrustOverlayFromProject(proj, mpMap, { timeS: 6.0 });
    expect(at6.forceN.z).toBeCloseTo(2 * F, 12);
    expect(at6.torqueMagnitudeNm).toBeLessThan(1e-12);
    expect(at6.centerOfThrustM!.x).toBeCloseTo(0, 12);
    expect(at6.momentArmM!).toBeLessThan(1e-12);
    expect(at6.inputBadges).toEqual(["cite"]);
    expect(at6.badge).toBe("cite");

    // Schedule where all entries have command 0 is STILL schedule basis (zero thrust, NEVER max_thrust).
    const allZeroProj = makeTestProject({
      parts: [platePart, thrusterPart],
      instances: [plateInst, jetA, jetB],
      actuators: [
        { id: "a", kind: "thruster", instance: "jet-a", supply: null },
        { id: "b", kind: "thruster", instance: "jet-b", supply: null },
      ],
      entries: [
        makeActuateEntry("z1", "a", 0, 10, 0),
        makeActuateEntry("z2", "b", 0, 10, 0),
      ],
    });
    const zeroSnap = computeThrustOverlayFromProject(allZeroProj, mpMap, { timeS: 1.0 });
    expect(zeroSnap.basis).toBe("schedule");
    expect(zeroSnap.basisNote).not.toBe(THRUST_MAX_THRUST_BASIS_NOTE);
    expect(zeroSnap.propellantNote).toBe(THRUST_PROPELLANT_DRAWN_NOTE);
    expect(zeroSnap.thrusters).toHaveLength(0);
    expect(zeroSnap.forceMagnitudeN).toBe(0);
    expect(zeroSnap.status).toBe("all_off_at_time");

    // Scheduled design without `timeS` or negative `timeS` throws RangeError (mirrors X-06 ValueError).
    expect(() => computeThrustOverlayFromProject(proj, mpMap)).toThrow(RangeError);
    expect(() => computeThrustOverlayFromProject(proj, mpMap, { timeS: -0.5 })).toThrow(RangeError);
  });

  it("handles pure couple (opposed thrusters, resultant F = 0) with null CoT/direction/arm and SC-15 S3(b) notice", () => {
    const F = 10;
    const armHalf = 0.2;
    const framePart = makeBodyPart("frame", "프레임");
    const upThruster = makeThrusterPart({
      id: "thr-up",
      name: "상향 추력기",
      ratedThrustN: F,
      propellantFlowKgS: 0.01,
      rampTimeS: 0.01,
      nozzleOrientation: ROT_X_180, // exhaust -Z -> force +Z
    });
    const downThruster = makeThrusterPart({
      id: "thr-down",
      name: "하향 추력기",
      ratedThrustN: F,
      propellantFlowKgS: 0.01,
      rampTimeS: 0.01,
      nozzleOrientation: IDENTITY_QUAT, // exhaust +Z -> force -Z
    });

    const proj = makeTestProject({
      parts: [framePart, upThruster, downThruster],
      instances: [
        makeInstance({ id: "frame-1", part: "frame", position: { x: 0, y: 0, z: 0 } }),
        makeInstance({ id: "jet-a", part: "thr-up", position: { x: armHalf, y: 0, z: 0 } }),
        makeInstance({ id: "jet-b", part: "thr-down", position: { x: -armHalf, y: 0, z: 0 } }),
      ],
      actuators: [
        { id: "a", kind: "thruster", instance: "jet-a", supply: null },
        { id: "b", kind: "thruster", instance: "jet-b", supply: null },
      ],
      entries: [
        makeActuateEntry("ea", "a", 0, 5, 1.0),
        makeActuateEntry("eb", "b", 0, 5, 1.0),
      ],
    });

    const mpMap: Record<string, MassProperties> = {
      "frame-1": makeMassProperties({ partId: "frame", massKg: 4.0 }),
      "jet-a": makeMassProperties({ partId: "thr-up", massKg: 0.5 }),
      "jet-b": makeMassProperties({ partId: "thr-down", massKg: 0.5 }),
    };

    const snap = computeThrustOverlayFromProject(proj, mpMap, { timeS: 1.0 });
    expect(snap.status).toBe("couple_only");
    expect(snap.coupleOnly).toBe(true);
    expect(snap.forceMagnitudeN).toBeLessThan(1e-12);
    expect(snap.centerOfThrustM).toBeNull();
    expect(snap.direction).toBeNull();
    expect(snap.momentArmM).toBeNull();
    expect(snap.axialTorqueNm).toBeNull();
    // Couple torque: (+0.2, 0, 0) x (0, 0, +10) + (-0.2, 0, 0) x (0, 0, -10) = (0, -4, 0) N·m
    expect(snap.torqueNm.x).toBeCloseTo(0, 12);
    expect(snap.torqueNm.y).toBeCloseTo(-2 * armHalf * F, 12);
    expect(snap.torqueNm.z).toBeCloseTo(0, 12);
    expect(snap.statusNote).toBe(THRUST_COUPLE_ONLY_NOTE);

    const panel = buildThrustPanelViewModel(snap, true);
    expect(panel.statusBanner).toBe(THRUST_COUPLE_ONLY_NOTE);
    expect(panel.directionText).toBeNull();
    expect(panel.centerOfThrustText).toBeNull();
    expect(panel.torqueText.y).toBe("-4");
  });

  it("computes dry vs. wet CoM comparison, fuel burn CoM shift, lever-arm delta, and empty tank cutoff", () => {
    const F = 20;
    const FLOW = 0.5; // 0.5 kg/s at 20 N -> 4 kg tank empties at t = 8 + ramp/2
    const RAMP = 0.02;

    const framePart = makeBodyPart("frame", "프레임");
    const tankPart = makeBodyPart("tank", "추진제 탱크", "tank");
    const thrusterPart = makeThrusterPart({
      id: "thr",
      name: "추력기",
      ratedThrustN: F,
      propellantFlowKgS: FLOW,
      rampTimeS: RAMP,
      specBadge: "declared",
      curveBadge: "declared",
    });

    // Dry frame (2 kg @ x=0), dry tank (2 kg @ x=+0.4), thruster (1 kg @ x=0) -> dry total = 5 kg, dry CoM_x = (2*0.4)/5 = 0.16 m
    // Propellant in tank: 4 kg at tank local (0,0,0) -> world x=+0.4
    // At t = 0.02 (just past ramp): drawn = FLOW * (0.02 - 0.01) = 0.005 kg -> wet propellant = 3.995 kg
    const proj = makeTestProject({
      parts: [framePart, tankPart, thrusterPart],
      instances: [
        makeInstance({ id: "frame-1", part: "frame", position: { x: 0, y: 0, z: 0 } }),
        makeInstance({ id: "tank-1", part: "tank", position: { x: 0.4, y: 0, z: 0 } }),
        makeInstance({ id: "jet-1", part: "thr", position: { x: 0, y: 0, z: 0 } }),
      ],
      actuators: [{ id: "main", kind: "thruster", instance: "jet-1", supply: "tank-1" }],
      entries: [makeActuateEntry("burn", "main", 0, 20, 1.0)],
    });

    const mpMap: Record<string, MassProperties> = {
      "frame-1": makeMassProperties({ partId: "frame", massKg: 2.0 }),
      "tank-1": makeMassProperties({ partId: "tank", massKg: 2.0 }),
      "jet-1": makeMassProperties({ partId: "thr", massKg: 1.0 }),
    };

    const stores: TankPropellantStoreInput[] = [
      {
        instanceId: "tank-1",
        initialMassKg: 4.0,
        capacityKg: 4.0,
        localCentroidM: { x: 0, y: 0, z: 0 },
        inputBadges: ["cite"],
      },
    ];

    // At t = 2.0 s: drawn = 0.5 * (2.0 - 0.01) = 0.995 kg -> remaining = 3.005 kg
    const snap2 = computeThrustOverlayFromProject(proj, mpMap, {
      timeS: 2.0,
      propellantStores: stores,
    });
    const rem2 = 4.0 - FLOW * (2.0 - RAMP / 2);
    const wetMass2 = 5.0 + rem2;
    const expectedDryComX = (2.0 * 0.4) / 5.0; // 0.16 m
    const expectedWetComX = ((2.0 + rem2) * 0.4) / wetMass2;

    expect(snap2.propellantRemainingByTank["tank-1"]).toBeCloseTo(rem2, 12);
    expect(snap2.massKg).toBeCloseTo(wetMass2, 12);
    expect(snap2.dryWetComparison.hasPropellant).toBe(true);
    expect(snap2.dryWetComparison.dryMassKg).toBeCloseTo(5.0, 12);
    expect(snap2.dryWetComparison.wetMassKg).toBeCloseTo(wetMass2, 12);
    expect(snap2.dryWetComparison.dryComM!.x).toBeCloseTo(expectedDryComX, 12);
    expect(snap2.dryWetComparison.wetComM!.x).toBeCloseTo(expectedWetComX, 12);
    expect(snap2.dryWetComparison.comShiftDistanceM!).toBeCloseTo(
      Math.abs(expectedWetComX - expectedDryComX),
      12,
    );
    // Nozzle at x=0 pushing +Z: lever arm about dry CoM is 0.16 m, about wet CoM is expectedWetComX (> 0.16 m).
    expect(snap2.dryWetComparison.dryOffset!.leverArmM!).toBeCloseTo(expectedDryComX, 12);
    expect(snap2.dryWetComparison.wetOffset!.leverArmM!).toBeCloseTo(expectedWetComX, 12);
    expect(snap2.dryWetComparison.leverArmDeltaM!).toBeCloseTo(
      expectedWetComX - expectedDryComX,
      12,
    );
    expect(snap2.dryWetComparison.torqueMagnitudeDeltaNm!).toBeCloseTo(
      (expectedWetComX - expectedDryComX) * F,
      12,
    );

    // After tank depletion (t_empty = 4 / 0.5 + 0.01 = 8.01 s -> test t = 9.0 s): thrust = 0, tankEmpty = true, wet CoM == dry CoM.
    const snapEmpty = computeThrustOverlayFromProject(proj, mpMap, {
      timeS: 9.0,
      propellantStores: stores,
    });
    expect(snapEmpty.propellantRemainingByTank["tank-1"]).toBe(0);
    expect(snapEmpty.thrusters[0]!.tankEmpty).toBe(true);
    expect(snapEmpty.thrusters[0]!.thrustN).toBe(0);
    expect(snapEmpty.forceMagnitudeN).toBe(0);
    expect(snapEmpty.massKg).toBeCloseTo(5.0, 12);
    expect(snapEmpty.centerOfMassM!.x).toBeCloseTo(expectedDryComX, 12);
  });

  it("propagates V5 badges honestly including out-of-catalog declared thrust (SC-15 S2 8 kN) and zero forbidden terms", () => {
    const part8kN = makeThrusterPart({
      id: "thr-8kn",
      name: "선언 8 kN 추력기",
      ratedThrustN: 8000,
      propellantFlowKgS: 10.89,
      rampTimeS: 0.05,
      specBadge: "declared",
      curveBadge: "declared",
    });
    const bodyPart = makeBodyPart("body", "차체");
    const proj = makeTestProject({
      parts: [bodyPart, part8kN],
      instances: [
        makeInstance({ id: "body-1", part: "body", position: { x: 0, y: 0, z: 0 } }),
        makeInstance({ id: "thr-l", part: "thr-8kn", position: { x: 0, y: 0.09, z: 0.18 } }),
        makeInstance({ id: "thr-r", part: "thr-8kn", position: { x: 0, y: 0.09, z: 0.18 } }),
      ],
      actuators: [
        { id: "t1", kind: "thruster", instance: "thr-l", supply: null },
        { id: "t2", kind: "thruster", instance: "thr-r", supply: null },
      ],
      entries: [
        makeActuateEntry("e1", "t1", 0, 1, 1.0),
        makeActuateEntry("e2", "t2", 0, 1, 1.0),
      ],
    });

    const mpMap: Record<string, MassProperties> = {
      "body-1": makeMassProperties({ partId: "body", massKg: 1300 }),
      "thr-l": makeMassProperties({ partId: "thr-8kn", massKg: 1 }),
      "thr-r": makeMassProperties({ partId: "thr-8kn", massKg: 1 }),
    };

    const snap = computeThrustOverlayFromProject(proj, mpMap, { timeS: 0.5 });
    expect(snap.forceUnit).toBe("kN");
    expect(snap.formattedForceMagnitude).toBe("16 kN");
    expect(snap.computedBadge).toBe("sim");
    expect(snap.badge).toBe("declared");
    expect(snap.inputBadges).toEqual(["declared"]);
    expect(isThrusterOutOfCatalog(8000)).toBe(true);
    expect(isThrusterOutOfCatalog(5)).toBe(false);
    expect(formatThrustBadgeLabel("declared", true)).toBe("카탈로그 밖 · 사용자 선언");
    expect(snap.inputThrustSummary).not.toBeNull();
    expect(snap.inputThrustSummary!.anyOutOfCatalog).toBe(true);
    expect(snap.inputThrustSummary!.displayBadgeLabel).toBe("카탈로그 밖 · 사용자 선언");
    expect(snap.inputThrustSummary!.summaryText).toBe("입력 추력: 노즐당 8 kN");
    expect(snap.evidenceLevel).toBe(THRUST_OVERLAY_EVIDENCE_LEVEL);
    expect(snap.evidenceLabel).toBe(THRUST_OVERLAY_EVIDENCE_LABEL);
    expect(snap.honestyBanner).toBe(THRUST_OVERLAY_HONESTY_BANNER);
    expect(snap.frameLabel).toBe(THRUST_OVERLAY_FRAME_LABEL);
    expect(snap.assumptions).toEqual(THRUST_OVERLAY_DEFAULT_ASSUMPTIONS);

    // V1 / SC-15 4.2 forbidden term check across all strings emitted by the snapshot & panel.
    const panel = buildThrustPanelViewModel(snap, true);
    const allCopy = [
      snap.honestyBanner,
      snap.frameLabel,
      snap.basisNote,
      snap.propellantNote,
      snap.statusNote ?? "",
      snap.offsetMoment?.disclosureNote ?? "",
      snap.dryWetComparison.summaryNote,
      snap.source.ref,
      ...snap.assumptions,
      panel.headerTitle,
      panel.readoutHeading,
      panel.basisNote,
      panel.propellantNote,
      panel.honestyBanner,
      panel.dryWetSummary,
      panel.inputThrustSummary?.summaryText ?? "",
      panel.inputThrustSummary?.displayBadgeLabel ?? "",
    ].join(" | ");

    for (const forbidden of FORBIDDEN_THRUST_OVERLAY_TERMS) {
      expect(allCopy).not.toContain(forbidden);
    }
  });

  it("handles no-thruster designs cleanly (SC-15 S3(c)) without fabricating zeros or enabling switch", () => {
    const chassis = makeBodyPart("chassis", "차체");
    const proj = makeTestProject({
      parts: [chassis],
      instances: [makeInstance({ id: "c1", part: "chassis", position: { x: 0, y: 0, z: 0.2 } })],
      actuators: [],
    });
    const mpMap: Record<string, MassProperties> = {
      c1: makeMassProperties({ partId: "chassis", massKg: 5.0 }),
    };

    const snap = computeThrustOverlayFromProject(proj, mpMap);
    expect(snap.status).toBe("no_thrusters");
    expect(snap.totalThrusterCount).toBe(0);
    expect(snap.centerOfThrustM).toBeNull();
    expect(snap.direction).toBeNull();
    expect(snap.statusNote).toBe(THRUST_NO_THRUSTERS_LABEL);

    const panel = buildThrustPanelViewModel(snap, true);
    expect(panel.headerTitle).toBe(`추력 · ${THRUST_NO_THRUSTERS_LABEL}`);
    expect(panel.switchChecked).toBe(false);
    expect(panel.switchDisabled).toBe(true);
    expect(panel.switchDisabledReason).toBe(THRUST_NO_THRUSTERS_SWITCH_REASON);
    expect(panel.showReadouts).toBe(false);
    expect(panel.timeSelectorDisabled).toBe(true);

    const projView = projectThrustOverlay(snap, createDefaultCamera(), VIEWPORT);
    expect(projView.cotMarker).toBeNull();
    expect(projView.thrustLine).toBeNull();
    expect(projView.leverArmLine).toBeNull();
    expect(projView.callout).toBeNull();
  });

  it("projects CoT diamond reticle, thrust line with arrowhead, lever arm, dry/wet shift, and per-thruster vectors onto viewport", () => {
    const bodyPart = makeBodyPart("body", "차체");
    const tankPart = makeBodyPart("tank", "탱크", "tank");
    const thrPart = makeThrusterPart({
      id: "thr",
      name: "추력기",
      ratedThrustN: 12,
      propellantFlowKgS: 0.05,
      rampTimeS: 0.01,
      specBadge: "cite",
      curveBadge: "estimate",
    });

    const proj = makeTestProject({
      parts: [bodyPart, tankPart, thrPart],
      instances: [
        makeInstance({ id: "body-1", part: "body", position: { x: 0, y: 0, z: 0.3 } }),
        makeInstance({ id: "tank-1", part: "tank", position: { x: 0, y: 0.25, z: 0.3 } }),
        makeInstance({ id: "jet-1", part: "thr", position: { x: 0.15, y: 0, z: 0.3 } }),
      ],
      actuators: [{ id: "main", kind: "thruster", instance: "jet-1", supply: "tank-1" }],
    });
    const mpMap: Record<string, MassProperties> = {
      "body-1": makeMassProperties({ partId: "body", massKg: 4.0 }),
      "tank-1": makeMassProperties({ partId: "tank", massKg: 1.0 }),
      "jet-1": makeMassProperties({ partId: "thr", massKg: 0.5 }),
    };
    const stores: TankPropellantStoreInput[] = [
      { instanceId: "tank-1", initialMassKg: 2.5, capacityKg: 2.5, localCentroidM: { x: 0, y: 0, z: 0 } },
    ];

    const snap = computeThrustOverlayFromProject(proj, mpMap, { propellantStores: stores });
    const camera = createDefaultCamera({ target: { x: 0, y: 0, z: 0.3 }, distanceM: 2.5 });
    const projected = projectThrustOverlay(snap, camera, VIEWPORT, {
      selectedActuatorId: "main",
    });

    expect(projected.visible).toBe(true);
    expect(projected.status).toBe("active");
    expect(projected.cotMarker).not.toBeNull();
    expect(projected.cotMarker!.radiusPx).toBe(DEFAULT_COT_MARKER_RADIUS_PX);
    expect(projected.cotMarker!.diamondSegments).toHaveLength(4);
    expect(projected.cotMarker!.screen.visible).toBe(true);

    expect(projected.thrustLine).not.toBeNull();
    expect(projected.thrustLine!.visible).toBe(true);
    expect(projected.thrustLine!.arrowHeadSegments).toHaveLength(2);
    expect(projected.thrustLine!.forceMagnitudeN).toBeCloseTo(12, 12);

    expect(projected.leverArmLine).not.toBeNull();
    expect(projected.leverArmLine!.visible).toBe(true);
    expect(projected.leverArmLine!.leverArmM).toBeGreaterThan(0.05);

    expect(projected.dryWetShiftLine).not.toBeNull();
    expect(projected.dryWetShiftLine!.visible).toBe(true);
    expect(projected.dryWetShiftLine!.shiftDistanceM).toBeGreaterThan(0.01);

    expect(projected.thrusterVectors).toHaveLength(1);
    expect(projected.thrusterVectors[0]!.actuatorId).toBe("main");
    expect(projected.thrusterVectors[0]!.selected).toBe(true);

    expect(projected.callout).not.toBeNull();
    expect(projected.callout!.computedBadge).toBe("sim");
    expect(projected.callout!.inputBadge).toBe("cite");
    expect(projected.callout!.basisNote).toBe(THRUST_MAX_THRUST_BASIS_NOTE);

    // Hidden overlay suppresses all markers cleanly.
    const hidden = projectThrustOverlay(snap, camera, VIEWPORT, { visible: false });
    expect(hidden.visible).toBe(false);
    expect(hidden.cotMarker).toBeNull();
    expect(hidden.thrustLine).toBeNull();
    expect(hidden.leverArmLine).toBeNull();
    expect(hidden.dryWetShiftLine).toBeNull();
    expect(hidden.thrusterVectors).toEqual([]);
    expect(hidden.callout).toBeNull();
  });

  it("manages ThrustOverlay controller state, schedule time switching, visibility toggles, staleness, and V5 evidence", () => {
    const bodyPart = makeBodyPart("body", "차체");
    const thrPart = makeThrusterPart({
      id: "thr",
      name: "냉가스 추력기",
      ratedThrustN: 25,
      propellantFlowKgS: 0.02,
      rampTimeS: 0.04,
      specBadge: "declared",
      curveBadge: "estimate",
    });

    const proj = makeTestProject({
      parts: [bodyPart, thrPart],
      instances: [
        makeInstance({ id: "body-1", part: "body", position: { x: 0, y: 0, z: 0 } }),
        makeInstance({ id: "jet-a", part: "thr", position: { x: 0.1, y: 0, z: 0 } }),
        makeInstance({ id: "jet-b", part: "thr", position: { x: -0.1, y: 0, z: 0 } }),
      ],
      actuators: [
        { id: "a", kind: "thruster", instance: "jet-a", supply: null },
        { id: "b", kind: "thruster", instance: "jet-b", supply: null },
      ],
      entries: [
        makeActuateEntry("ea", "a", 0, 2, 1.0),
        makeActuateEntry("eb", "b", 1, 2, 1.0),
      ],
    });
    const mpMap: Record<string, MassProperties> = {
      "body-1": makeMassProperties({ partId: "body", massKg: 4 }),
      "jet-a": makeMassProperties({ partId: "thr", massKg: 0.5 }),
      "jet-b": makeMassProperties({ partId: "thr", massKg: 0.5 }),
    };

    const presets = deriveScheduleTimePresets(proj);
    expect(presets.length).toBeGreaterThanOrEqual(4);
    expect(presets.some((p) => p.timeS === 0)).toBe(true);
    expect(presets.some((p) => p.timeS === 1)).toBe(true);

    const overlay = new ThrustOverlay({ forceUnit: "N" });
    const history: Array<{ timeS: number | null; forceN: number; visible: boolean; stale: boolean }> =
      [];
    const unsub = overlay.subscribe((st) => {
      history.push({
        timeS: st.timeS,
        forceN: st.snapshot.forceMagnitudeN,
        visible: st.visible,
        stale: st.snapshot.stale,
      });
    });

    // Update at t = 0.5 s: only `a` active (25 N, offset at x = +0.1 m).
    const s1 = overlay.updateFromProject(proj, mpMap, {
      timeS: 0.5,
      lastComputedAt: "2026-12-09T14:02:00Z",
    });
    expect(s1.forceMagnitudeN).toBeCloseTo(25, 12);
    expect(s1.centerOfThrustM!.x).toBeCloseTo(0.1, 12);
    expect(s1.torqueNm.y).toBeCloseTo(-2.5, 12);

    // Switch time to t = 1.5 s: BOTH `a` and `b` active (50 N, symmetric at x = 0, torque = 0).
    const st2 = overlay.setTime(1.5);
    expect(st2.snapshot.forceMagnitudeN).toBeCloseTo(50, 12);
    expect(st2.snapshot.centerOfThrustM!.x).toBeCloseTo(0, 12);
    expect(st2.snapshot.torqueMagnitudeNm).toBeLessThan(1e-12);
    expect(st2.panel.readoutHeading).toBe("읽기 값 · 켜진 추력기 2개");

    // Toggle visibility, switch unit to kN, go offline (stale), select actuator.
    overlay.toggleVisible();
    expect(overlay.getState().visible).toBe(false);
    expect(overlay.getState().panel.switchChecked).toBe(false);
    overlay.setVisible(true);
    overlay.setForceUnit("kN");
    expect(overlay.getSnapshot().formattedForceMagnitude).toBe("0.05 kN");
    overlay.setEngineOnline(false, "2026-12-09T14:02:00Z");
    expect(overlay.getSnapshot().stale).toBe(true);
    overlay.setSelectedActuator("a");

    // V5 evidence remains inspectable even when offline (V1).
    const readoutEv = overlay.getEvidence("readout");
    expect(readoutEv).not.toBeNull();
    expect(readoutEv!.badge).toBe("sim");
    expect(readoutEv!.stale).toBe(true);
    expect(readoutEv!.inputBadges).toEqual(["declared"]);

    const inputEv = overlay.getEvidence("input_thrust");
    expect(inputEv).not.toBeNull();
    expect(inputEv!.badge).toBe("declared");
    expect(inputEv!.modifier).toBe("카탈로그 밖");
    expect(inputEv!.displayBadgeLabel).toBe("카탈로그 밖 · 사용자 선언");

    const actEv = overlay.getEvidence("a");
    expect(actEv).not.toBeNull();
    expect(actEv!.badge).toBe("declared");
    expect(overlay.getEvidence("missing-act")).toBeNull();

    // Project through controller reflects selection & stale state.
    const projOut = overlay.project(createDefaultCamera(), VIEWPORT);
    expect(projOut.callout!.stale).toBe(true);
    expect(projOut.thrusterVectors.find((v) => v.actuatorId === "a")!.selected).toBe(true);

    // Unsubscribe and clear.
    const beforeCount = history.length;
    unsub();
    const spy = vi.fn();
    overlay.subscribe(spy);
    overlay.clear();
    expect(history.length).toBe(beforeCount);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(overlay.getSnapshot().status).toBe("no_thrusters");

    // Helper math sanity checks (curve evaluation, impulse integration, axial vs offset torque).
    const testCurve = thrPart.curves![0]!.curve;
    expect(evaluateThrustCurveAt(testCurve, -0.01)).toBe(0);
    expect(evaluateThrustCurveAt(testCurve, 0.02)).toBeCloseTo(12.5, 12);
    expect(evaluateThrustCurveAt(testCurve, 1.0)).toBeCloseTo(25, 12);
    expect(integrateThrustCurveImpulse(testCurve, 0.04)).toBeCloseTo(0.5 * 25 * 0.04, 12);
    expect(integrateThrustCurveImpulse(testCurve, 1.04)).toBeCloseTo(
      0.5 * 25 * 0.04 + 25 * 1.0,
      12,
    );
    const imp = computeOpeningImpulse(
      testCurve,
      [{ entryId: "e", start: 0, end: 2, command: 0.5, openedAt: 0 }],
      0,
      1.04,
    );
    expect(imp).toBeCloseTo(0.5 * (0.5 * 25 * 0.04 + 25 * 1.0), 12);

    // 3D skew wrench: axial torque (along F) + transverse offset torque (perpendicular to F).
    const skew = computeOffsetMomentDisclosure(
      [
        { nozzlePointM: { x: 0, y: 0.5, z: 0 }, forceVectorN: { x: 0, y: 0, z: 10 }, thrustN: 10 },
        { nozzlePointM: { x: 0.5, y: 0, z: 0 }, forceVectorN: { x: 0, y: 4, z: 0 }, thrustN: 4 },
        { nozzlePointM: { x: -0.5, y: 0, z: 0 }, forceVectorN: { x: 0, y: -4, z: 0 }, thrustN: 4 },
      ],
      { x: 0, y: 0, z: 0 },
    );
    // F = (0, 0, 10), tau = (5, 0, 4): axial = (0, 0, 4), offset = (5, 0, 0), arm = 0.5 m.
    expect(skew.leverArmM!).toBeCloseTo(0.5, 12);
    expect(skew.axialTorqueNm!.z).toBeCloseTo(4, 12);
    expect(skew.offsetTorqueNm!.x).toBeCloseTo(5, 12);
    expect(skew.offsetTorqueMagnitudeNm!).toBeCloseTo(5, 12);

    // Format helpers sanity
    expect(formatThrustForce(AUTO_KILONEWTON_THRESHOLD_N, "kN")).toBe("1 kN");
    expect(THRUST_ALL_OFF_AT_TIME_NOTE.length).toBeGreaterThan(0);
    expect(THRUST_PROPELLANT_FULL_SHORT_LABEL).toBe("추진제 가득 기준");
  });

  it("verifies SC-15 S3(a) unscheduled panel state shows disabled time selector and verbatim notes", () => {
    const bodyPart = makeBodyPart("body", "차체");
    const thrPart = makeThrusterPart({
      id: "thr",
      name: "추력기",
      ratedThrustN: 8,
      propellantFlowKgS: 0.01,
      rampTimeS: 0.01,
      specBadge: "cite",
      curveBadge: "estimate",
    });
    const proj = makeTestProject({
      parts: [bodyPart, thrPart],
      instances: [
        makeInstance({ id: "b1", part: "body", position: { x: 0, y: 0, z: 0 } }),
        makeInstance({ id: "t1", part: "thr", position: { x: 0, y: 0, z: 0 } }),
      ],
      actuators: [{ id: "main", kind: "thruster", instance: "t1", supply: null }],
      entries: [],
    });
    const mpMap: Record<string, MassProperties> = {
      b1: makeMassProperties({ partId: "body", massKg: 2 }),
      t1: makeMassProperties({ partId: "thr", massKg: 0.5 }),
    };

    const overlay = new ThrustOverlay();
    overlay.updateFromProject(proj, mpMap);
    const { panel, snapshot } = overlay.getState();

    expect(snapshot.basis).toBe("max_thrust");
    expect(panel.headerTitle).toBe("추력 · 스케줄 없음");
    expect(panel.timeSelectorDisabled).toBe(true);
    expect(panel.selectedTimeS).toBeNull();
    expect(panel.basisNote).toBe(THRUST_MAX_THRUST_BASIS_NOTE);
    expect(panel.propellantShortNote).toBe(THRUST_PROPELLANT_FULL_SHORT_LABEL);
    expect(panel.propellantNote).toBe(THRUST_PROPELLANT_FULL_NOTE);
    expect(panel.computedBadge).toBe("sim");
    expect(panel.inputThrustSummary!.weakestBadge).toBe("cite");
    expect(panel.inputThrustSummary!.weakestBadgeLabel).toBe(VALUE_BADGE_LABELS.cite);
  });
});
