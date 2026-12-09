"""HW-04b (#357): Closed-loop hardware re-verdict tests (`-k closed_loop`).

Run on tacticall-rt05 with:
    uv run pytest packages/judge/tests/test_closed_loop_verdict.py -q
    uv run pytest packages/judge -q -k closed_loop

Verifies every DoD item of issue #357 (`[HW-04b] 폐루프 재판정`):
1. Consumes HW-04a `MassGapReport`, adds ONLY net unmodeled hardware mass (plus real CAD/catalog
   reference deltas when supplied), and NEVER double-counts `Badge.DECLARED` or `Badge.ESTIMATE`
   masses already inside `Project` (`after_total_mass == before_total_mass + net_delta`,
   `double_counted_declared_mass_kg == 0.0`).
2. Works for both `mass_parameter` parts (with bound `InstanceParameterBinding` assumption shifting)
   and `material_density` parts (cloning per-instance material so sibling instances sharing the
   original material are untouched) while leaving `game_only` combat parts untouched.
3. Runs real MuJoCo Monte Carlo verdicts (`run_verdict`, `RunKind.VERDICT_SAMPLE`, `n >= 2`) before
   and after with identical `(n_samples, seed, duration_s, timestep_s, goal_hash, PlatformTag)`,
   reporting side-by-side `p_success`, 95% Wilson CI shift, and honest `NOT_FOUND_IN_BUDGET`
   weak-evidence (`약한 증거`, `proves_impossibility=False`) transitions.
4. Fixed-seed determinism: running `run_closed_loop_verdict` twice with the same seed reproduces
   bit-for-bit identical before/after verdicts, `PlatformTag`, accounting, and canonical JSON.
5. J-05 rocket car legacy-v0 closed-loop regression: applies `+175.17596623759584 kg` (55.5 kg
   estimated) as net unmodeled hardware mass to `RocketCarFixture` (`1300.0 kg -> 1475.18 kg`) and
   verifies `FEASIBLE_FOUND -> NOT_FOUND_IN_BUDGET` (weak evidence) with full numeric comparison and
   exact provenance to `legacy-v0:apps/web/public/demo/roadster/{design,scenario}.json`.
"""

from __future__ import annotations

import json

import pytest
from kinetra_core import (
    Badge,
    DesignSpec,
    Instance,
    Joint,
    JointKind,
    ParamDef,
    ParamValue,
    PartDef,
    Pose,
    Position,
    Project,
    Quantity,
    Quaternion,
    Shape,
    ShapeComponent,
    SnapPoint,
    SnapRef,
    Source,
    Unit,
    World,
    WorldPosition,
    AxisExpr,
    Box,
    load_material_catalog,
    project_hash,
)
from kinetra_engine.export.mass_gap import (
    CLOSED_LOOP_NO_DOUBLE_COUNT_RULE,
    ReferenceMassSpec,
    ReferenceSourceKind,
    UnmodeledHardwareConfig,
    compute_mass_gap_report,
)
from kinetra_engine.parts import assembly_mass

from kinetra_judge.asymmetry import VerdictCategory
from kinetra_judge.closed_loop_verdict import (
    LEGACY_ROADSTER_AFTER_MASS_KG,
    LEGACY_ROADSTER_BASE_MASS_KG,
    LEGACY_ROADSTER_CLOSED_LOOP_SOURCE,
    LEGACY_ROADSTER_DESIGN_ARTIFACT,
    LEGACY_ROADSTER_MASS_ADDED_KG,
    LEGACY_ROADSTER_MASS_ESTIMATED_KG,
    LEGACY_ROADSTER_SCENARIO_ARTIFACT,
    WEAK_EVIDENCE_LOSS_LABEL,
    ClosedLoopTransition,
    ClosedLoopVerdictError,
    ClosedLoopVerdictReport,
    apply_closed_loop_mass,
    closed_loop_verdict_to_json,
    run_closed_loop_verdict,
    run_rocket_car_legacy_closed_loop_regression,
)
from kinetra_judge.goal import Goal
from kinetra_judge.mc import VerdictComparison, compare_verdicts
from kinetra_judge.rocket_car_fixture import RocketCarFixture


def _declared_src(ref: str = "HW-04b test declared value") -> Source:
    return Source(ref=ref, declared_by="hw04b-test")


def _cited_src(ref: str = "HW-04b test catalog datasheet") -> Source:
    return Source(ref=ref, locator="Table 1", url="https://example.com/hw04b-datasheet")


def _estimate_src(ref: str = "HW-04b test estimate") -> Source:
    return Source(ref=ref)


def _pose(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> Pose:
    return Pose(
        position=WorldPosition(x=x, y=y, z=z),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DECLARED,
        source=_declared_src("HW-04b test pose"),
    )


def _box_part(
    part_id: str,
    name: str,
    *,
    sx: float,
    sy: float,
    sz: float,
    mass_kg: float | None = None,
    mass_badge: Badge = Badge.DECLARED,
) -> PartDef:
    shape = Shape(
        badge=Badge.DECLARED,
        source=_declared_src(f"{part_id} shape"),
        components=(
            ShapeComponent(
                id="body",
                primitive=Box(
                    kind="box",
                    size_x=AxisExpr(offset=sx),
                    size_y=AxisExpr(offset=sy),
                    size_z=AxisExpr(offset=sz),
                ),
                operation="add",
                position=Position(x=AxisExpr(offset=0.0), y=AxisExpr(offset=0.0), z=AxisExpr(offset=0.0)),
                orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
            ),
        ),
    )
    snap_top = SnapPoint(
        id="top",
        kind="face",
        accepts=("face",),
        position=Position(x=AxisExpr(offset=0.0), y=AxisExpr(offset=0.0), z=AxisExpr(offset=sz * 0.5)),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DEFAULT,
        source=Source(ref="HW-04b test top snap"),
    )
    snap_bottom = SnapPoint(
        id="bottom",
        kind="face",
        accepts=("face",),
        position=Position(x=AxisExpr(offset=0.0), y=AxisExpr(offset=0.0), z=AxisExpr(offset=-sz * 0.5)),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DEFAULT,
        source=Source(ref="HW-04b test bottom snap"),
    )
    params: tuple[ParamDef, ...] = ()
    mp_name: str | None = None
    if mass_kg is not None:
        mp_name = "mass"
        src = _declared_src(f"{part_id} declared mass") if mass_badge is Badge.DECLARED else _estimate_src(f"{part_id} estimate mass")
        params = (
            ParamDef(
                name="mass",
                unit=Unit.KG,
                default=Quantity(value=mass_kg, unit=Unit.KG, badge=mass_badge, source=src),
                min=Quantity(value=0.01, unit=Unit.KG, badge=Badge.DEFAULT, source=Source(ref="HW-04b min mass")),
                max=Quantity(value=max(mass_kg * 3.0, 50.0), unit=Unit.KG, badge=Badge.DEFAULT, source=Source(ref="HW-04b max mass")),
            ),
        )
    return PartDef.model_validate(
        {
            "id": part_id,
            "name": name,
            "parameters": [p.model_dump(mode="json") for p in params],
            "mass_parameter": mp_name,
            "snap_points": [snap_top.model_dump(mode="json"), snap_bottom.model_dump(mode="json")],
            "shape": shape.model_dump(mode="json"),
        }
    )


def _thruster_sled_project(
    *,
    chassis_declared_mass_kg: float = 5.0,
    payload_estimate_mass_kg: float = 2.0,
    rated_thrust_n: float = 120.0,
    include_combat_part: bool = False,
) -> Project:
    """Small fast-to-simulate Earth thruster sled with declared-mass chassis, material-density plate,
    estimate-mass payload, and 1 upward cold-gas thruster for real MuJoCo closed-loop tests."""
    cat = load_material_catalog()
    al = cat.get("al6061-t6").material
    steel = cat.get("steel-a36").material

    chassis = _box_part(
        "sled-chassis",
        "Declared-Mass Chassis",
        sx=0.40,
        sy=0.30,
        sz=0.10,
        mass_kg=chassis_declared_mass_kg,
        mass_badge=Badge.DECLARED,
    )
    plate = _box_part(
        "al-plate",
        "Aluminum Structural Plate",
        sx=0.20,
        sy=0.20,
        sz=0.02,
        mass_kg=None,
    )
    payload = _box_part(
        "est-payload",
        "Estimated Payload Box",
        sx=0.12,
        sy=0.12,
        sz=0.08,
        mass_kg=payload_estimate_mass_kg,
        mass_badge=Badge.ESTIMATE,
    )
    q_flip_x = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}
    thruster = PartDef.model_validate(
        {
            "id": "lift-thruster",
            "name": "Cold-Gas Lift Thruster",
            "role": "thruster",
            "parameters": [
                {
                    "name": "thr_mass",
                    "unit": "kg",
                    "default": {"value": 0.5, "unit": "kg", "badge": "declared", "source": _declared_src("thruster mass").model_dump(mode="json")},
                    "min": {"value": 0.05, "unit": "kg", "badge": "default", "source": {"ref": "min thruster mass"}},
                    "max": {"value": 10.0, "unit": "kg", "badge": "default", "source": {"ref": "max thruster mass"}},
                }
            ],
            "mass_parameter": "thr_mass",
            "snap_points": [
                {
                    "id": "mount",
                    "kind": "face",
                    "accepts": ["face"],
                    "position": {"x": {"offset": 0.0}, "y": {"offset": 0.0}, "z": {"offset": -0.02}},
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                    "badge": "default",
                    "source": {"ref": "thruster mount"},
                },
                {
                    "id": "nozzle",
                    "kind": "nozzle",
                    "accepts": [],
                    "position": {"x": {"offset": 0.0}, "y": {"offset": 0.0}, "z": {"offset": 0.02}},
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                    "badge": "default",
                    "source": {"ref": "thruster nozzle"},
                },
            ],
            "specs": [
                {
                    "name": "rated_thrust",
                    "value": rated_thrust_n,
                    "unit": "N",
                    "badge": "declared",
                    "source": _declared_src("rated thrust").model_dump(mode="json"),
                },
                {
                    "name": "propellant_flow",
                    "value": 0.1,
                    "unit": "kg/s",
                    "badge": "declared",
                    "source": _declared_src("prop flow").model_dump(mode="json"),
                },
            ],
            "shape": {
                "badge": "declared",
                "source": _declared_src("thruster shape").model_dump(mode="json"),
                "components": [
                    {
                        "id": "body",
                        "operation": "add",
                        "primitive": {"kind": "cylinder", "radius": {"offset": 0.02}, "length": {"offset": 0.04}},
                        "position": {"x": {"offset": 0.0}, "y": {"offset": 0.0}, "z": {"offset": 0.0}},
                        "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                    }
                ],
            },
            "curves": [
                {
                    "name": "thrust",
                    "curve": {
                        "badge": "declared",
                        "source": _declared_src("thrust curve").model_dump(mode="json"),
                        "x_unit": "s",
                        "y_unit": "N",
                        "points": [{"x": 0.0, "y": rated_thrust_n}, {"x": 1.0, "y": rated_thrust_n}],
                    },
                }
            ],
        }
    )

    parts = [chassis, plate, payload, thruster]
    # Stack vertically on ground z = 0:
    # thruster sits at z = 0.02 (height 0.04 -> z in [0.00, 0.04])
    # chassis sits on top of thruster at z = 0.09 (height 0.10 -> z in [0.04, 0.14])
    # plate sits on top of chassis at z = 0.15 (height 0.02 -> z in [0.14, 0.16])
    # payload sits on top of plate at z = 0.20 (height 0.08 -> z in [0.16, 0.24])
    instances = [
        Instance(id="thr-1", part="lift-thruster", material="steel-a36", pose=Pose(
            position=WorldPosition(x=0.0, y=0.0, z=0.02),
            orientation=Quaternion(**q_flip_x),
            badge=Badge.DECLARED,
            source=_declared_src("thruster pose"),
        )),
        Instance(id="chassis-1", part="sled-chassis", material="al6061-t6", pose=_pose(0.0, 0.0, 0.09)),
        Instance(id="plate-1", part="al-plate", material="al6061-t6", pose=_pose(0.0, 0.0, 0.15)),
        Instance(id="payload-1", part="est-payload", material="al6061-t6", pose=_pose(0.0, 0.0, 0.20)),
    ]
    joints = [
        Joint(
            id="j-thr",
            kind=JointKind.FIXED,
            a=SnapRef(instance="chassis-1", snap_point="bottom"),
            b=SnapRef(instance="thr-1", snap_point="mount"),
        ),
        Joint(
            id="j-plate",
            kind=JointKind.FIXED,
            a=SnapRef(instance="chassis-1", snap_point="top"),
            b=SnapRef(instance="plate-1", snap_point="bottom"),
        ),
        Joint(
            id="j-payload",
            kind=JointKind.FIXED,
            a=SnapRef(instance="plate-1", snap_point="top"),
            b=SnapRef(instance="payload-1", snap_point="bottom"),
        ),
    ]

    if include_combat_part:
        armor = _box_part(
            "armor-plate-1",
            "Game-Only Armor Plate",
            sx=0.10,
            sy=0.10,
            sz=0.02,
            mass_kg=1.5,
            mass_badge=Badge.DECLARED,
        )
        parts.append(armor)
        instances.append(Instance(id="armor-1", part="armor-plate-1", material="steel-a36", pose=_pose(0.0, 0.0, 0.25)))
        joints.append(
            Joint(
                id="j-armor",
                kind=JointKind.FIXED,
                a=SnapRef(instance="payload-1", snap_point="top"),
                b=SnapRef(instance="armor-1", snap_point="bottom"),
            )
        )

    actuators = [{"id": "act-lift", "kind": "thruster", "instance": "thr-1"}]
    schedule = {
        "entries": [
            {
                "type": "actuate",
                "id": "burn-lift",
                "actuator": "act-lift",
                "start": 0.0,
                "end": 0.5,
                "command": 1.0,
                "badge": "declared",
                "source": _declared_src("lift burn").model_dump(mode="json"),
            }
        ]
    }
    assumptions = [
        {
            "key": "chassis_mass",
            "label": "Declared chassis mass uncertainty",
            "value": {"value": chassis_declared_mass_kg, "unit": "kg", "badge": "declared", "source": _declared_src("chassis nominal").model_dump(mode="json")},
            "distribution": {
                "kind": "uniform",
                "low": chassis_declared_mass_kg - 0.3,
                "high": chassis_declared_mass_kg + 0.3,
                "badge": "estimate",
                "source": _estimate_src("chassis uncertainty").model_dump(mode="json"),
            },
            "confidence": "low",
            "binding": {"kind": "instance_parameter", "instance": "chassis-1", "parameter": "mass"},
        }
    ]
    return Project.model_validate(
        {
            "design": {
                "materials": [al.model_dump(mode="json"), steel.model_dump(mode="json")],
                "parts": [p.model_dump(mode="json") for p in parts],
                "instances": [i.model_dump(mode="json") for i in instances],
                "joints": [j.model_dump(mode="json") for j in joints],
                "actuators": actuators,
                "schedule": schedule,
            },
            "world": {"planet": "earth", "terrain_props": []},
            "assumptions": {"assumptions": assumptions},
        }
    )


def _altitude_goal(min_z_m: float = 0.45) -> Goal:
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "lift-height",
                    "instance": "chassis-1",
                    "region": {
                        "min": {"x": -10.0, "y": -10.0, "z": min_z_m},
                        "max": {"x": 10.0, "y": 10.0, "z": 50.0},
                    },
                }
            ]
        }
    )


# ---------------------------------------------------------------------------
# 1. No double-counting of declared/estimated mass (HW-04b DoD #1, #2)
# ---------------------------------------------------------------------------


def test_closed_loop_mass_never_double_counts_declared_or_estimate_mass():
    """DoD #2: declared/estimated parts in Project are NEVER added twice;
    after_total_mass == before_total_mass + net_unmodeled_delta."""
    project = _thruster_sled_project(chassis_declared_mass_kg=5.0, payload_estimate_mass_kg=2.0)
    before_hash = project_hash(project)
    before_am = assembly_mass(project.design)

    gap = compute_mass_gap_report(project, use_cad_kernel=False)
    # Verify project indeed has substantial already-modeled declared + estimate mass
    assert gap.provenance_breakdown.declared_mass_kg == pytest.approx(5.5, rel=1e-9)  # chassis 5.0 + thruster 0.5
    assert gap.provenance_breakdown.estimate_mass_kg == pytest.approx(2.0, rel=1e-9)  # payload 2.0
    assert gap.provenance_breakdown.declared_or_estimate_mass_kg == pytest.approx(7.5, rel=1e-9)
    assert gap.unmodeled_hardware.total_estimated_mass_kg > 0.0

    update = apply_closed_loop_mass(project, gap)
    acc = update.accounting

    # Base project is untouched
    assert project_hash(project) == before_hash

    # Exact mass conservation: ONLY unmodeled hardware mass added (zero reference delta, zero double-counting)
    assert acc.double_counted_declared_mass_kg == 0.0
    assert acc.already_modeled_declared_mass_kg == pytest.approx(5.5, rel=1e-9)
    assert acc.already_modeled_estimate_mass_kg == pytest.approx(2.0, rel=1e-9)
    assert acc.applied_reference_delta_kg == pytest.approx(0.0, abs=1e-12)
    assert acc.applied_unmodeled_delta_kg == pytest.approx(gap.unmodeled_hardware.total_estimated_mass_kg, rel=1e-12)
    assert acc.total_net_mass_delta_kg == pytest.approx(gap.unmodeled_hardware.total_estimated_mass_kg, rel=1e-12)
    assert acc.before_total_mass_kg == pytest.approx(before_am.total.value, rel=1e-12)
    assert acc.after_total_mass_kg == pytest.approx(
        acc.before_total_mass_kg + gap.unmodeled_hardware.total_estimated_mass_kg,
        rel=1e-12,
    )
    # Critically: after mass is strictly far below what double-counting declared mass (+5.5 kg) would give
    assert acc.after_total_mass_kg < acc.before_total_mass_kg + acc.already_modeled_declared_mass_kg

    # Verify compiled assembly_mass of updated_project matches accounting exactly
    after_am = assembly_mass(update.updated_project.design)
    assert after_am.total.value == pytest.approx(acc.after_total_mass_kg, rel=1e-12)

    # Bound assumption on chassis-1 shifted by the exact same unmodeled delta
    chassis_a = next(a for a in update.updated_project.assumptions.assumptions if a.key == "chassis_mass")
    assert chassis_a.value.value == pytest.approx(5.0 + acc.applied_unmodeled_delta_kg, rel=1e-12)
    assert chassis_a.distribution.low == pytest.approx(4.7 + acc.applied_unmodeled_delta_kg, rel=1e-12)
    assert chassis_a.distribution.high == pytest.approx(5.3 + acc.applied_unmodeled_delta_kg, rel=1e-12)


def test_closed_loop_mass_applies_reference_cad_catalog_delta_and_material_density_without_touching_combat():
    """Real catalog ReferenceMassSpec on a material-density part + unmodeled mass + game_only combat exclusion."""
    project = _thruster_sled_project(include_combat_part=True)
    before_am = assembly_mass(project.design)
    plate_conceptual = next(r.mass for r in before_am.instances if r.instance == "plate-1")
    armor_before = next(r.mass for r in before_am.instances if r.instance == "armor-1")

    ref_spec = ReferenceMassSpec(
        instance_id="plate-1",
        reference_kind=ReferenceSourceKind.CALLER_CATALOG,
        mass_kg=plate_conceptual + 0.85,
        badge=Badge.CITE,
        source=_cited_src("Real machined plate datasheet"),
    )
    gap = compute_mass_gap_report(project, reference_masses=(ref_spec,), use_cad_kernel=False)
    assert gap.excluded_combat_instance_count == 1

    update = apply_closed_loop_mass(project, gap)
    acc = update.accounting
    after_am = assembly_mass(update.updated_project.design)

    # Reference delta (+0.85 kg on plate-1 via cloned material density) + unmodeled delta on chassis-1
    assert acc.applied_reference_delta_kg == pytest.approx(0.85, rel=1e-9)
    assert acc.applied_unmodeled_delta_kg == pytest.approx(gap.unmodeled_hardware.total_estimated_mass_kg, rel=1e-9)
    assert acc.after_total_mass_kg == pytest.approx(
        acc.before_total_mass_kg + 0.85 + gap.unmodeled_hardware.total_estimated_mass_kg,
        rel=1e-9,
    )
    assert after_am.total.value == pytest.approx(acc.after_total_mass_kg, rel=1e-9)

    # plate-1 has updated mass; combat armor-1 is strictly unchanged
    plate_after = next(r.mass for r in after_am.instances if r.instance == "plate-1")
    armor_after = next(r.mass for r in after_am.instances if r.instance == "armor-1")
    assert plate_after == pytest.approx(plate_conceptual + 0.85, rel=1e-9)
    assert armor_after == pytest.approx(armor_before, rel=1e-12)
    assert all(adj.instance_id != "armor-1" for adj in acc.adjustments)


# ---------------------------------------------------------------------------
# 2. Real MuJoCo before/after verdicts, CI shift, weak-evidence loss & seed determinism
# ---------------------------------------------------------------------------


def test_closed_loop_verdict_real_mujoco_witness_retained_and_lost_with_seed_reproducibility():
    """Real MuJoCo before/after Monte Carlo verdicts:
    - Small unmodeled mass retains witness (`WITNESS_RETAINED`, `FEASIBLE_FOUND -> FEASIBLE_FOUND`).
    - Heavy unmodeled mass loses witness (`WITNESS_LOST_WEAK_EVIDENCE`, `FEASIBLE_FOUND -> NOT_FOUND_IN_BUDGET`)
      explicitly marked weak evidence (`is_weak_evidence=True`, `proves_impossibility=False`).
    - Fixed seed reproduces bit-for-bit identically across runs and JSON serialization."""
    project = _thruster_sled_project(chassis_declared_mass_kg=5.0, payload_estimate_mass_kg=2.0, rated_thrust_n=120.0)
    goal = _altitude_goal(min_z_m=0.45)

    # Case A: default HW-04a unmodeled hardware mass (~0.2 kg) -> witness retained
    rep_retained = run_closed_loop_verdict(
        project,
        goal,
        n=4,
        seed=42,
        duration_s=0.6,
        project_id="sled-retained",
        revision=0,
    )
    assert rep_retained.before.category is VerdictCategory.FEASIBLE_FOUND
    assert rep_retained.after.category is VerdictCategory.FEASIBLE_FOUND
    assert rep_retained.shift.transition is ClosedLoopTransition.WITNESS_RETAINED
    assert rep_retained.shift.witness_retained is True
    assert rep_retained.shift.witness_lost is False
    assert rep_retained.shift.after_is_weak_evidence is False
    assert rep_retained.budget_and_seed.same_n_samples is True
    assert rep_retained.budget_and_seed.same_seed is True
    assert rep_retained.budget_and_seed.same_platform is True
    assert rep_retained.before.platform == rep_retained.after.platform
    assert rep_retained.budget_and_seed.n_samples == 4
    assert rep_retained.budget_and_seed.seed == 42
    assert CLOSED_LOOP_NO_DOUBLE_COUNT_RULE in rep_retained.labels

    # Fixed-seed determinism (DoD #5, #6): identical inputs -> bit-for-bit identical report & JSON
    rep_retained_again = run_closed_loop_verdict(
        project,
        goal,
        n=4,
        seed=42,
        duration_s=0.6,
        project_id="sled-retained",
        revision=0,
    )
    assert compare_verdicts(rep_retained.before.verdict, rep_retained_again.before.verdict).status is VerdictComparison.MATCH
    assert compare_verdicts(rep_retained.after.verdict, rep_retained_again.after.verdict).status is VerdictComparison.MATCH
    assert closed_loop_verdict_to_json(rep_retained) == closed_loop_verdict_to_json(rep_retained_again)
    assert ClosedLoopVerdictReport.model_validate(json.loads(closed_loop_verdict_to_json(rep_retained))) == rep_retained

    # Case B: heavy unmodeled hardware mass (+8.0 kg -> total ~17.6 kg, weight > 120 N thrust) -> witness lost (weak evidence)
    rep_lost = run_closed_loop_verdict(
        project,
        goal,
        n=4,
        seed=42,
        duration_s=0.6,
        project_id="sled-lost",
        revision=0,
        unmodeled_mass_override_kg=8.0,
        unmodeled_estimated_portion_kg=8.0,
        unmodeled_source_ref="HW-04b test heavy unmodeled hardware (+8.0 kg)",
        before_verdict=rep_retained.before.verdict,
    )
    assert rep_lost.before.category is VerdictCategory.FEASIBLE_FOUND
    assert rep_lost.after.category is VerdictCategory.NOT_FOUND_IN_BUDGET
    assert rep_lost.shift.transition is ClosedLoopTransition.WITNESS_LOST_WEAK_EVIDENCE
    assert rep_lost.shift.witness_retained is False
    assert rep_lost.shift.witness_lost is True
    assert rep_lost.shift.after_is_weak_evidence is True
    assert rep_lost.shift.after_proves_impossibility is False
    assert rep_lost.after.is_weak_evidence is True
    assert rep_lost.after.proves_impossibility is False
    assert rep_lost.after.p_success == 0.0
    assert rep_lost.after.ci_low == 0.0
    assert rep_lost.after.ci_high is not None and rep_lost.after.ci_high > 0.0
    assert rep_lost.shift.delta_p_success is not None and rep_lost.shift.delta_p_success < 0.0
    assert rep_lost.shift.weak_evidence_notice_ko is not None
    assert "약한 증거" in rep_lost.shift.weak_evidence_notice_ko
    assert "약한 증거" in rep_lost.shift.headline_ko
    assert WEAK_EVIDENCE_LOSS_LABEL in rep_lost.labels


def test_closed_loop_verdict_rejects_single_sample_and_mismatched_inputs():
    """V1 guard: n < 2 is rejected; mismatched MassGapReport or before_verdict is rejected."""
    project = _thruster_sled_project()
    goal = _altitude_goal()

    with pytest.raises(ValueError, match="preview"):
        run_closed_loop_verdict(project, goal, n=1, seed=0, duration_s=0.5, project_id="sled")

    other_project = _thruster_sled_project(chassis_declared_mass_kg=6.0)
    other_gap = compute_mass_gap_report(other_project, use_cad_kernel=False)
    with pytest.raises(ClosedLoopVerdictError, match="project_hash"):
        apply_closed_loop_mass(project, other_gap)

    gap = compute_mass_gap_report(project, use_cad_kernel=False)
    with pytest.raises(ClosedLoopVerdictError, match="not an exportable instance"):
        apply_closed_loop_mass(project, gap, unmodeled_target_instance="no-such-instance")


# ---------------------------------------------------------------------------
# 3. J-05 Rocket Car legacy-v0 closed-loop regression (HW-04b DoD #3, #4)
# ---------------------------------------------------------------------------


def test_closed_loop_rocket_car_legacy_regression_with_provenance_and_diff():
    """DoD #3 & #4: J-05 rocket car + legacy +175.2 kg (55.5 kg estimate) as net unmodeled hardware mass:
    - Before mass = 1300.0 kg (FEASIBLE_FOUND), After mass = 1475.175966 kg (NOT_FOUND_IN_BUDGET, weak evidence).
    - Zero double-counting of the 1300 kg declared masses already in J-05 RocketCarFixture.
    - Records exact numeric differences vs legacy-v0 and cites design.json + scenario.json provenance."""
    reg = run_rocket_car_legacy_closed_loop_regression()
    rep = reg.report
    diff = reg.legacy_diff

    # Exact mass conservation without double-counting
    assert rep.accounting.before_total_mass_kg == pytest.approx(LEGACY_ROADSTER_BASE_MASS_KG, rel=1e-9)
    assert rep.accounting.already_modeled_declared_mass_kg == pytest.approx(LEGACY_ROADSTER_BASE_MASS_KG, rel=1e-9)
    assert rep.accounting.applied_reference_delta_kg == pytest.approx(0.0, abs=1e-12)
    assert rep.accounting.applied_unmodeled_delta_kg == pytest.approx(LEGACY_ROADSTER_MASS_ADDED_KG, rel=1e-12)
    assert rep.accounting.unmodeled_estimated_portion_kg == pytest.approx(LEGACY_ROADSTER_MASS_ESTIMATED_KG, rel=1e-12)
    assert rep.accounting.after_total_mass_kg == pytest.approx(LEGACY_ROADSTER_AFTER_MASS_KG, rel=1e-9)
    assert rep.accounting.double_counted_declared_mass_kg == 0.0

    # Same budget, seed, duration, and H1 PlatformTag before & after
    assert rep.budget_and_seed.n_samples == 12
    assert rep.budget_and_seed.seed == 20260001
    assert rep.budget_and_seed.same_n_samples is True
    assert rep.budget_and_seed.same_seed is True
    assert rep.budget_and_seed.same_platform is True
    assert rep.before.platform == rep.after.platform

    # Real MuJoCo outcome: witness lost under +175.18 kg -> honest weak evidence NOT_FOUND_IN_BUDGET
    assert rep.before.category is VerdictCategory.FEASIBLE_FOUND
    assert rep.before.p_success is not None and rep.before.p_success > 0.0
    assert rep.after.category is VerdictCategory.NOT_FOUND_IN_BUDGET
    assert rep.after.n_met == 0
    assert rep.after.p_success == 0.0
    assert rep.after.is_weak_evidence is True
    assert rep.after.proves_impossibility is False
    assert rep.shift.transition is ClosedLoopTransition.WITNESS_LOST_WEAK_EVIDENCE
    assert rep.shift.witness_lost is True
    assert rep.shift.after_is_weak_evidence is True
    assert rep.shift.delta_p_success is not None and rep.shift.delta_p_success < 0.0

    # Legacy-v0 provenance & numeric diff (DoD #3, #4)
    assert diff.is_reproduction_check is False
    assert diff.legacy == LEGACY_ROADSTER_CLOSED_LOOP_SOURCE
    assert diff.legacy.git_tag == "legacy-v0"
    assert diff.legacy.design_artifact_path == LEGACY_ROADSTER_DESIGN_ARTIFACT
    assert diff.legacy.scenario_artifact_path == LEGACY_ROADSTER_SCENARIO_ARTIFACT
    assert "totals.mass_added_kg" in diff.legacy.design_fields
    assert "totals.mass_estimated_kg" in diff.legacy.design_fields
    assert diff.legacy.before_p_success == pytest.approx(0.152)
    assert diff.legacy.before_n_samples == 500
    assert diff.legacy.after_status == "NOT_FOUND_IN_BUDGET"
    assert diff.legacy.platform is None
    assert diff.mass_added_diff_kg == pytest.approx(0.0, abs=1e-9)
    assert diff.before_p_success_diff == pytest.approx(rep.before.p_success - 0.152, abs=1e-12)
    assert diff.before_p_success_diff_pp == pytest.approx((rep.before.p_success - 0.152) * 100.0, abs=1e-9)
    assert diff.after_p_success_diff == pytest.approx(0.0, abs=1e-12)
    assert diff.after_ci_high_diff is not None and diff.after_ci_high_diff < 0.0  # finite Wilson upper bound < legacy 1.0
    assert diff.both_before_feasible is True
    assert diff.both_after_not_found_in_budget is True
    assert any("design.json" in lbl and "scenario.json" in lbl for lbl in diff.labels)
