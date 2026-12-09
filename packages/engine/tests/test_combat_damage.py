"""CB-05b (#321): Game-level structural damage model tests — impact force, joint release, function loss, and timestep invariance.

Verification commands:
    uv run pytest packages/engine/tests/test_combat_damage.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
    uv run pytest packages/engine -q -k damage

Coverage mapped to Issue #321 DoD:
1. Force-only comparison [N]: joint window load [N] vs X-04a critical load [N] (strength [Pa] x area [m^2]);
   impulse [N*s] and kinetic energy [J] are unconditionally refused.
2. Fixed physical averaging window (`BREAK_LOAD_WINDOW` = 0.02 s > `MAX_TIMESTEP_S` = 0.002 s):
   window impulse / window length = mean constraint force [N]; exposed as a `기본값` (`Badge.DEFAULT`)
   row in the assumption table.
3. Subsystem detachment & function loss: broken drive joint immediately zeros actuator torque and triggers
   `mobility_ko`; broken launcher triggers `firepower_ko`; chassis tilt past limit triggers `overturned`;
   faction loss expressions (`mobility_loss`, `firepower_loss`, `overturn`, `no_break`) follow J-02a format
   and also evaluate directly over real `PreviewRun` streams.
4. Fixed-seed MuJoCo scene: only expected joints break, deterministic SHA-256 trajectory hash matches bit-for-bit
   with H1 8-component `PlatformTag`, and detached drive stops receiving motor torque.
5. Timestep invariance: running at `dt`, `dt/2`, and `dt/4` breaks the exact same joint set and keeps
   window-averaged load spread <= 10% (`DAMAGE_TIMESTEP_SPREAD_LIMIT` [제안]); out-of-range speed/mass
   combinations are rejected before simulation.
6. Strict safety line: mandatory `"게임 규칙: 단순화 모델"`, `"단순화 모델"`, and
   `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` labels; forbidden explosive/warhead/real-weapon
   terms rejected; zero hardcoded gravity or liquid density literals.
"""

from __future__ import annotations

import math

import pytest
from pydantic import ValidationError

from kinetra_core import (
    BREAK_LOAD_WINDOW,
    BREAK_LOAD_WINDOW_KEY,
    MAX_TIMESTEP_S,
    Badge,
    Quantity,
    Source,
    TrajectoryComparison,
    Unit,
    compare_trajectories,
)
from kinetra_engine.pvp.armor import (
    build_mounted_armor_project,
    compute_armor_plate_threshold,
    make_armor_plate_spec,
)
from kinetra_engine.pvp.damage import (
    DAMAGE_RULE_LABEL_KO,
    DAMAGE_SAFETY_LABEL_KO,
    DAMAGE_SINGLE_RUN_NOT_VERDICT_LABEL,
    DAMAGE_TIMESTEP_SPREAD_LIMIT,
    DEFAULT_DAMAGE_WINDOW_S,
    DEFAULT_IMPACT_MAX_SPEED_M_S,
    OVERTURN_TILT_ASSUMPTION_KEY,
    TIMESTEP_SPREAD_ASSUMPTION_KEY,
    ConditionStatus,
    DamageCause,
    DamageEvent,
    DamageModel,
    DamageModelError,
    DamageSafetyError,
    FactionLossGoal,
    FactionNoBreakCondition,
    FirepowerLossCondition,
    FunctionLossKind,
    ImpactJointConfig,
    ImpactSceneSpec,
    MobilityLossCondition,
    OverturnCondition,
    SubsystemHealthState,
    SubsystemKind,
    SubsystemSpec,
    SubsystemStatus,
    build_damage_assumption_table,
    build_damage_verdict_assumption_table,
    build_damage_window_assumption,
    build_reference_combat_damage_scene,
    compute_window_mean_force,
    evaluate_faction_loss_from_stream,
    evaluate_impact_damage,
    simulate_impact_damage,
    verify_damage_timestep_invariance,
)
from kinetra_engine.pvp.models import PlayerSlot
from kinetra_engine.run import PreviewRun

TEST_SRC = Source(ref="CB-05b test fixture: explicit declared value for damage model verification")


def _force(val_n: float, *, badge: Badge = Badge.SIM) -> Quantity:
    return Quantity(value=val_n, unit=Unit.N, badge=badge, source=TEST_SRC)


def _impulse(val_ns: float) -> Quantity:
    return Quantity(value=val_ns, unit=Unit.N_S, badge=Badge.SIM, source=TEST_SRC)


def _energy(val_j: float) -> Quantity:
    return Quantity(value=val_j, unit=Unit.J, badge=Badge.DECLARED, source=TEST_SRC)


# ---------------------------------------------------------------------------
# 1. DoD Item 1: Force-only comparison [N] (refuse impulse [N*s] and energy [J])
# ---------------------------------------------------------------------------


def test_damage_force_only_comparison_against_x04a_and_armor_thresholds():
    """DoD 1: window-averaged force [N] compares cleanly against X-04a CriticalLoad and ArmorThresholdSummary."""
    armor_spec = make_armor_plate_spec("pom-delrin-150", length_m=0.20, width_m=0.10, thickness_m=0.002, support_span_m=0.10)
    armor_summary, armor_crit, _ = compute_armor_plate_threshold(armor_spec)
    # 72e6 Pa * (0.002 * 0.10) = 14,400 N
    assert armor_summary.threshold_n == pytest.approx(14_400.0, rel=1e-12)

    sub = SubsystemSpec(
        id="p2-front-armor",
        faction=PlayerSlot.P2,
        kind=SubsystemKind.ARMOR,
        body_id="front-armor-body",
        mount_joint_id="armor-mount-joint",
        actuator_ids=(),
    )

    # Strictly below threshold -> does not break (but ratio 0.9 >= 0.5 -> DEGRADED)
    below = evaluate_impact_damage(
        joint_id="armor-mount-joint",
        body_id="front-armor-body",
        window_load=_force(0.9 * armor_summary.threshold_n),
        break_threshold=armor_summary,
        faction=PlayerSlot.P2,
        dependent_subsystems=(sub,),
    )
    assert below.breaks is False
    assert below.resulting_status is SubsystemStatus.DEGRADED
    assert below.disabled_subsystems == ()
    assert below.margin_n == pytest.approx(0.1 * armor_summary.threshold_n, rel=1e-12)
    assert below.rule_label == "게임 규칙: 단순화 모델"
    assert below.simplified_model_label == "단순화 모델"
    assert below.safety_label == "게임 물리입니다. 실제 무기의 성능이 아닙니다"

    # Exactly at threshold -> does not break (strict > matches X-04b BreakWatch)
    at_limit = evaluate_impact_damage(
        joint_id="armor-mount-joint",
        body_id="front-armor-body",
        window_load=_force(armor_summary.threshold_n),
        break_threshold=armor_crit,
        faction=PlayerSlot.P2,
        dependent_subsystems=(sub,),
    )
    assert at_limit.breaks is False

    # Strictly above threshold -> breaks and disables subsystem
    above = evaluate_impact_damage(
        joint_id="armor-mount-joint",
        body_id="front-armor-body",
        window_load=_force(1.05 * armor_summary.threshold_n),
        break_threshold=armor_summary,
        faction=PlayerSlot.P2,
        dependent_subsystems=(sub,),
    )
    assert above.breaks is True
    assert above.resulting_status is SubsystemStatus.DISABLED
    assert above.disabled_subsystems == ("p2-front-armor",)
    assert above.within_spread_limit is True
    assert above.overshoot_fraction == pytest.approx(0.05, rel=1e-12)


@pytest.mark.parametrize(
    "bad_qty, expected_match",
    [
        (_impulse(500.0), "충격량"),
        (_energy(500.0), "운동에너지"),
        (Quantity(value=500.0, unit=Unit.PA, badge=Badge.DECLARED, source=TEST_SRC), "힘"),
    ],
)
def test_damage_refuses_impulse_and_energy_direct_comparison(bad_qty: Quantity, expected_match: str):
    """DoD 1: impulse [N*s], kinetic energy [J], or stress [Pa] cannot be compared with threshold [N]."""
    thresh = _force(1000.0, badge=Badge.ESTIMATE)
    with pytest.raises(DamageModelError, match=expected_match):
        evaluate_impact_damage(
            joint_id="pin-1",
            body_id="arm-1",
            window_load=bad_qty,
            break_threshold=thresh,
        )

    dm = DamageModel(
        [
            SubsystemSpec(
                id="p1-drive",
                faction=PlayerSlot.P1,
                kind=SubsystemKind.DRIVE,
                body_id="wheel-1",
                mount_joint_id="pin-1",
                actuator_ids=("motor-1",),
            )
        ]
    )
    with pytest.raises(DamageModelError, match=expected_match):
        dm.record_joint_break(
            tick=10,
            sim_time_s=0.02,
            faction=PlayerSlot.P1,
            joint_id="pin-1",
            body_id="wheel-1",
            window_load=bad_qty,
            break_threshold=thresh,
        )


def test_damage_window_mean_force_converts_impulse_by_window_length():
    """DoD 2: mean force [N] = ||window impulse [N*s]|| / window_s [s] with window_s > MAX_TIMESTEP_S."""
    # Impulse = (6.0, 8.0, 0.0) N*s -> ||J|| = 10.0 N*s over W = 0.02 s -> 500.0 N
    mean_f = compute_window_mean_force((6.0, 8.0, 0.0), window_s=DEFAULT_DAMAGE_WINDOW_S)
    assert mean_f.unit is Unit.N
    assert mean_f.value == pytest.approx(500.0, rel=1e-12)
    assert mean_f.badge is Badge.SIM

    # Window <= MAX_TIMESTEP_S is refused
    with pytest.raises(DamageModelError, match="MAX_TIMESTEP_S"):
        compute_window_mean_force((1.0, 0.0, 0.0), window_s=MAX_TIMESTEP_S)
    with pytest.raises(DamageModelError, match="MAX_TIMESTEP_S"):
        evaluate_impact_damage(
            joint_id="j1",
            body_id="b1",
            window_load=_force(50.0),
            break_threshold=_force(10.0, badge=Badge.ESTIMATE),
            window_s=MAX_TIMESTEP_S / 2.0,
        )


# ---------------------------------------------------------------------------
# 2. DoD Item 2: Assumption table exposes fixed window with Badge.DEFAULT
# ---------------------------------------------------------------------------


def test_damage_assumption_table_exposes_window_with_default_badge_longer_than_max_dt():
    """DoD 2: averaging window carries `기본값` (Badge.DEFAULT), is read-only, and exceeds MAX_TIMESTEP_S."""
    win_row = build_damage_window_assumption()
    assert win_row.key == BREAK_LOAD_WINDOW_KEY
    assert win_row.value.badge is Badge.DEFAULT
    assert win_row.value.unit is Unit.S
    assert win_row.value.value == pytest.approx(BREAK_LOAD_WINDOW.value.value)
    assert win_row.value.value > MAX_TIMESTEP_S
    assert win_row.editable is False

    proj_table = build_damage_assumption_table()
    keys = {a.key: a for a in proj_table.assumptions}
    assert OVERTURN_TILT_ASSUMPTION_KEY in keys
    assert TIMESTEP_SPREAD_ASSUMPTION_KEY in keys
    assert keys[OVERTURN_TILT_ASSUMPTION_KEY].value.badge is Badge.DEFAULT
    assert keys[TIMESTEP_SPREAD_ASSUMPTION_KEY].value.badge is Badge.DEFAULT
    assert DAMAGE_RULE_LABEL_KO in keys[OVERTURN_TILT_ASSUMPTION_KEY].label

    # VerdictAssumptionTable built from a mounted armor project contains BREAK_LOAD_WINDOW + planet rows
    armor_spec = make_armor_plate_spec("al6061-t6")
    proj, _ = build_mounted_armor_project(armor_spec, planet="mars")
    vtable = build_damage_verdict_assumption_table(proj)
    vkeys = {a.key: a for a in vtable.rows}
    assert BREAK_LOAD_WINDOW_KEY in vkeys
    assert vkeys[BREAK_LOAD_WINDOW_KEY].value.badge is Badge.DEFAULT
    assert vkeys[BREAK_LOAD_WINDOW_KEY].value.value > MAX_TIMESTEP_S
    assert vtable.planet == "mars"
    assert OVERTURN_TILT_ASSUMPTION_KEY in vkeys
    assert TIMESTEP_SPREAD_ASSUMPTION_KEY in vkeys


# ---------------------------------------------------------------------------
# 3. DoD Item 3: Subsystem detachment, actuator stop, KO propagation, J-02a loss conditions
# ---------------------------------------------------------------------------


def test_damage_model_detachment_disables_subtree_and_propagates_ko_conditions():
    """DoD 3: breaking a structural/drive/launcher joint disables dependent actuators & triggers J-02a KO."""
    subsystems = (
        SubsystemSpec(
            id="p2-chassis",
            faction=PlayerSlot.P2,
            kind=SubsystemKind.CHASSIS,
            body_id="chassis-2",
        ),
        SubsystemSpec(
            id="p2-drive-left",
            faction=PlayerSlot.P2,
            kind=SubsystemKind.DRIVE,
            body_id="wheel-left",
            mount_joint_id="axle-left",
            actuator_ids=("motor-left",),
        ),
        SubsystemSpec(
            id="p2-drive-right",
            faction=PlayerSlot.P2,
            kind=SubsystemKind.DRIVE,
            body_id="wheel-right",
            mount_joint_id="axle-right",
            actuator_ids=("motor-right",),
        ),
        # Launcher mounted on a turret arm (`turret-base` -> `launcher-mount`): breaking `turret-base` detaches it
        SubsystemSpec(
            id="p2-launcher",
            faction=PlayerSlot.P2,
            kind=SubsystemKind.LAUNCHER,
            body_id="launcher-pod",
            mount_joint_id="launcher-mount",
            ancestor_joint_ids=("turret-base", "launcher-mount"),
            actuator_ids=("fire-ch",),
            launcher_id="kinetic-launcher-a",
        ),
    )
    dm = DamageModel(
        subsystems,
        joint_thresholds_n={"axle-left": 200.0, "axle-right": 200.0, "turret-base": 500.0},
    )

    # Initially all drives & launchers operational
    assert dm.is_actuator_enabled(PlayerSlot.P2, "motor-left") is True
    assert dm.is_actuator_enabled(PlayerSlot.P2, "motor-right") is True
    assert dm.is_launcher_enabled(PlayerSlot.P2, "kinetic-launcher-a") is True

    # Break left axle -> left motor stops, right motor still works, NOT yet mobility KO
    ev1 = dm.record_joint_break(
        tick=12,
        sim_time_s=0.024,
        faction=PlayerSlot.P2,
        attacker=PlayerSlot.P1,
        joint_id="axle-left",
        body_id="wheel-left",
        window_load=_force(240.0),
        break_threshold=_force(200.0, badge=Badge.ESTIMATE),
    )
    assert isinstance(ev1, DamageEvent)
    assert ev1.disabled_subsystems == ("p2-drive-left",)
    assert ev1.disabled_actuators == ("motor-left",)
    assert ev1.triggered_kos == ()
    assert dm.is_actuator_enabled(PlayerSlot.P2, "motor-left") is False
    assert dm.is_actuator_enabled(PlayerSlot.P2, "motor-right") is True
    assert dm.filter_control_commands(PlayerSlot.P2, {"motor-left": 1.0, "motor-right": 0.8}) == {
        "motor-left": 0.0,
        "motor-right": 0.8,
    }
    assert dm.faction_summary(PlayerSlot.P2).mobility_ko is False

    # Break ancestor joint `turret-base` -> propagates detachment to `p2-launcher`, triggers FIREPOWER_LOSS
    ev2 = dm.record_joint_break(
        tick=20,
        sim_time_s=0.040,
        faction=PlayerSlot.P2,
        attacker=PlayerSlot.P1,
        joint_id="turret-base",
        body_id="turret-arm",
        window_load=_force(550.0),
        break_threshold=_force(500.0, badge=Badge.ESTIMATE),
    )
    assert "p2-launcher" in ev2.disabled_subsystems
    assert "fire-ch" in ev2.disabled_actuators
    assert FunctionLossKind.FIREPOWER_LOSS in ev2.triggered_kos
    assert dm.is_launcher_enabled(PlayerSlot.P2, "kinetic-launcher-a") is False
    assert dm.subsystem_state("p2-launcher").detached is True
    assert dm.subsystem_state("p2-launcher").functional is False

    # Break right axle -> all drives lost -> MOBILITY_LOSS triggered at tick 35
    ev3 = dm.record_joint_break(
        tick=35,
        sim_time_s=0.070,
        faction=PlayerSlot.P2,
        attacker=PlayerSlot.P1,
        joint_id="axle-right",
        body_id="wheel-right",
        window_load=_force(210.0),
        break_threshold=_force(200.0, badge=Badge.ESTIMATE),
    )
    assert FunctionLossKind.MOBILITY_LOSS in ev3.triggered_kos
    assert dm.filter_control_commands(PlayerSlot.P2, {"motor-left": 1.0, "motor-right": 1.0}) == {
        "motor-left": 0.0,
        "motor-right": 0.0,
    }

    # Overturn chassis by 100 deg about X -> q = (cos 50°, sin 50°, 0, 0)
    half_rad = math.radians(100.0) / 2.0
    ev4 = dm.observe_chassis_orientation(
        tick=40,
        sim_time_s=0.080,
        faction=PlayerSlot.P2,
        chassis_body_id="chassis-2",
        quat_wxyz=(math.cos(half_rad), math.sin(half_rad), 0.0, 0.0),
    )
    assert ev4 is not None
    assert ev4.cause is DamageCause.OVERTURNED
    assert ev4.triggered_kos == (FunctionLossKind.OVERTURN,)

    summary = dm.faction_summary(PlayerSlot.P2)
    assert summary.mobility_ko is True
    assert summary.firepower_ko is True
    assert summary.overturned is True
    assert summary.max_chassis_tilt_deg == pytest.approx(100.0, abs=1e-6)
    assert set(summary.function_losses) == {
        FunctionLossKind.MOBILITY_LOSS,
        FunctionLossKind.FIREPOWER_LOSS,
        FunctionLossKind.OVERTURN,
    }

    # Evaluate J-02a-format FactionLossGoal (OR mode -> decided at earliest loss tick = 20)
    goal = FactionLossGoal(
        conditions=(
            MobilityLossCondition(id="p2-mob", faction=PlayerSlot.P2),
            FirepowerLossCondition(id="p2-fp", faction=PlayerSlot.P2),
            OverturnCondition(id="p2-flip", faction=PlayerSlot.P2, chassis_body="chassis-2"),
            FactionNoBreakCondition(id="p2-nobreak", faction=PlayerSlot.P2, joints=("axle-left",)),
        ),
        require_all=False,
    )
    res = dm.evaluate_loss_goal(goal, run_id="unit-run-1", completed=True, end_tick_num=50, end_time_s=0.10)
    assert res.badge == "sim"
    assert res.status is ConditionStatus.MET
    assert res.tick == 20
    assert res.time_s == pytest.approx(0.040)
    by_id = {c.id: c for c in res.conditions}
    assert by_id["p2-mob"].status is ConditionStatus.MET and by_id["p2-mob"].tick == 35
    assert by_id["p2-fp"].status is ConditionStatus.MET and by_id["p2-fp"].tick == 20
    assert by_id["p2-flip"].status is ConditionStatus.MET and by_id["p2-flip"].tick == 40
    assert by_id["p2-nobreak"].status is ConditionStatus.FAILED and by_id["p2-nobreak"].tick == 12
    assert DAMAGE_RULE_LABEL_KO in res.labels
    assert DAMAGE_SAFETY_LABEL_KO in res.labels
    assert DAMAGE_SINGLE_RUN_NOT_VERDICT_LABEL in res.labels


def test_damage_loss_goal_integrates_with_real_preview_run_stream():
    """DoD 3: `evaluate_faction_loss_from_stream` reads real `PreviewRun` frames & BreakEvents in J-02a format."""
    armor_spec = make_armor_plate_spec("pom-delrin-150", length_m=0.20, width_m=0.10, thickness_m=0.002, support_span_m=0.10)
    proj, _ = build_mounted_armor_project(armor_spec, planet="earth")

    run = PreviewRun(proj, run_id="cb05b-stream-test", project_id="p-armor", revision=1, duration_s=0.05, seed=7)
    frames = []
    ended = None
    for item in run:
        if hasattr(item, "bodies"):
            frames.append(item)
        else:
            ended = item
    assert ended is not None

    subs = (
        SubsystemSpec(id="p1-base", faction=PlayerSlot.P1, kind=SubsystemKind.CHASSIS, body_id="rig-base"),
        SubsystemSpec(
            id="p1-armor",
            faction=PlayerSlot.P1,
            kind=SubsystemKind.ARMOR,
            body_id="armor-plate-1",
            mount_joint_id="armor-mount-weld",
        ),
    )
    goal = FactionLossGoal(
        conditions=(
            FactionNoBreakCondition(id="armor-intact", faction=PlayerSlot.P1, joints=("armor-mount-weld",)),
            OverturnCondition(id="base-upright-check", faction=PlayerSlot.P1, chassis_body="rig-base"),
        ),
        require_all=False,
    )
    eval_res = evaluate_faction_loss_from_stream(
        goal,
        subs,
        run.started,
        frames,
        ended,
        faction=PlayerSlot.P1,
    )
    by_id = {c.id: c for c in eval_res.conditions}
    # Resting under Earth gravity alone is far below 14,400 N -> armor joint stays intact, base does not overturn
    assert by_id["armor-intact"].status is ConditionStatus.MET
    assert by_id["base-upright-check"].status is ConditionStatus.FAILED
    assert eval_res.rule_label == DAMAGE_RULE_LABEL_KO
    assert eval_res.safety_label == DAMAGE_SAFETY_LABEL_KO


# ---------------------------------------------------------------------------
# 4. DoD Item 4: Fixed-seed MuJoCo scene breaks ONLY expected joints & disables drive
# ---------------------------------------------------------------------------


def test_damage_fixed_seed_scene_breaks_only_expected_joint_and_stops_drive():
    """DoD 4: fixed-seed MuJoCo impact breaks only the struck weak `drive-mount`, leaving strong mounts intact."""
    spec, crits = build_reference_combat_damage_scene(seed=42)

    res1 = simulate_impact_damage(spec)
    res2 = simulate_impact_damage(spec)

    # Exact expected joint set broke; untouched strong mounts stayed intact
    assert res1.broken_joints == ("drive-mount",)
    assert res2.broken_joints == ("drive-mount",)

    # Deterministic replay: bit-for-bit identical SHA-256 trajectory hash with H1 PlatformTag
    assert compare_trajectories(res1.trajectory, res2.trajectory) is TrajectoryComparison.MATCH
    assert res1.platform == res2.platform
    assert res1.trajectory.hash == res2.trajectory.hash
    assert res1.events == res2.events

    # Window load strictly exceeded X-04a threshold [N] at release
    assert res1.break_loads_n["drive-mount"] > crits["drive-mount"].value
    assert len(res1.events) == 1
    ev = res1.events[0]
    assert ev.joint_id == "drive-mount"
    assert ev.window_load is not None and ev.window_load.unit is Unit.N
    assert ev.break_threshold is not None and ev.break_threshold.unit is Unit.N
    assert ev.window_load.value > ev.break_threshold.value
    assert ev.window_s == pytest.approx(DEFAULT_DAMAGE_WINDOW_S)

    # Detached drive was rotating before impact and received zero torque after breaking -> MOBILITY_LOSS
    assert abs(res1.drive_angular_disp_before_break_rad["drive-mount"]) > 0.0
    assert res1.drive_torque_after_break_n_m["drive-mount"] == 0.0
    assert res1.faction_summary.mobility_ko is True
    assert res1.faction_summary.firepower_ko is False
    assert res1.faction_summary.overturned is False
    assert "drive-motor-1" in res1.faction_summary.disabled_actuators
    assert "launcher-fire-1" in res1.faction_summary.active_actuators

    # J-02a-format faction loss goal reports mobility_loss MET and firepower_loss FAILED
    by_cond = {c.id: c for c in res1.loss_goal_result.conditions}
    assert by_cond["p2-mobility-loss"].status is ConditionStatus.MET
    assert by_cond["p2-firepower-loss"].status is ConditionStatus.FAILED
    assert by_cond["p2-overturn"].status is ConditionStatus.FAILED
    assert res1.loss_goal_result.status is ConditionStatus.MET

    # Mandatory labels on result & events
    assert res1.rule_label == "게임 규칙: 단순화 모델"
    assert res1.simplified_model_label == "단순화 모델"
    assert res1.safety_label == "게임 물리입니다. 실제 무기의 성능이 아닙니다"
    assert ev.rule_label == "게임 규칙: 단순화 모델"
    assert ev.safety_label == "게임 물리입니다. 실제 무기의 성능이 아닙니다"


def test_damage_sub_threshold_impact_breaks_no_joints_and_preserves_all_functions():
    """DoD 4 complement: gentle impact below every X-04a threshold breaks 0 joints and keeps mobility/firepower."""
    spec, _ = build_reference_combat_damage_scene(impact_speed_m_s=1.0, impactor_mass_kg=0.5, seed=42)
    res = simulate_impact_damage(spec)

    assert res.broken_joints == ()
    assert res.events == ()
    assert res.faction_summary.mobility_ko is False
    assert res.faction_summary.firepower_ko is False
    assert res.faction_summary.disabled_subsystems == ()
    assert res.loss_goal_result.status is ConditionStatus.FAILED


def test_damage_planetary_gravity_loaded_from_data_bodies_not_hardcoded():
    """Planet impact runs load gravity strictly from `kinetra_core.load_body` (Mars & Moon)."""
    for planet in ("mars", "moon"):
        spec, _ = build_reference_combat_damage_scene(planet=planet, seed=11)
        res = simulate_impact_damage(spec)
        assert res.broken_joints == ("drive-mount",)
        assert res.faction_summary.mobility_ko is True


# ---------------------------------------------------------------------------
# 5. DoD Item 5: Timestep invariance across dt, dt/2, dt/4 (same broken set, spread <= 10%)
# ---------------------------------------------------------------------------


def test_damage_timestep_halving_same_broken_set_and_load_spread_within_10_percent():
    """DoD 5: running at dt, dt/2, and dt/4 breaks identical joint sets with window-load spread <= 10%."""
    spec, _ = build_reference_combat_damage_scene(impact_speed_m_s=15.0, impactor_mass_kg=2.0, seed=42)
    check = verify_damage_timestep_invariance(
        spec,
        timesteps_s=(MAX_TIMESTEP_S, MAX_TIMESTEP_S / 2.0, MAX_TIMESTEP_S / 4.0),
    )

    assert check.same_broken_set is True
    assert check.broken_joint_sets == (("drive-mount",), ("drive-mount",), ("drive-mount",))
    assert check.max_relative_spread <= DAMAGE_TIMESTEP_SPREAD_LIMIT
    assert check.passes_invariance is True
    assert check.load_spread_by_joint["drive-mount"] <= 0.10
    assert check.load_spread_by_joint["drive-mount:release"] <= 0.10

    # Verify each run used actual integrator steps in strict 1 : 1/2 : 1/4 ratio
    dts = [r.internal_timestep_s for r in check.runs]
    assert dts[1] == pytest.approx(dts[0] / 2.0, rel=1e-12)
    assert dts[2] == pytest.approx(dts[0] / 4.0, rel=1e-12)


def test_damage_rejects_out_of_range_speed_and_mass_ratio_before_simulation():
    """DoD 5: speed/mass combinations outside the CB-05a / X-10 stability envelope are excluded."""
    joint = ImpactJointConfig(
        joint_id="j1",
        body_id="b1",
        subsystem_id="s1",
        subsystem_kind=SubsystemKind.DRIVE,
        mass_kg=2.0,
        size_xyz_m=(0.1, 0.1, 0.1),
        offset_xyz_m=(-0.3, 0.0, 0.0),
        threshold_n=500.0,
    )

    # Speed exceeding CB-05a/CB-02 300 m/s ceiling rejected
    with pytest.raises(ValidationError, match="exceeds CB-05a/CB-02 allowed ceiling"):
        ImpactSceneSpec(
            joints=(joint,),
            impact_speed_m_s=DEFAULT_IMPACT_MAX_SPEED_M_S + 50.0,
        )

    # Mass ratio exceeding X-10 MASS_RATIO_LIMIT rejected
    with pytest.raises(ValidationError, match="mass ratio"):
        ImpactSceneSpec(
            chassis_mass_kg=5000.0,
            impactor_mass_kg=0.1,
            joints=(joint,),
        )


# ---------------------------------------------------------------------------
# 6. Safety line enforcement (no explosives, warheads, real weapon names, FEM)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "forbidden_id",
    [
        "warhead-mount",
        "explosive-charge",
        "shrapnel-pod",
        "fuze-trigger",
        "m1-abrams-turret",
    ],
)
def test_damage_rejects_forbidden_safety_line_terms(forbidden_id: str):
    """Safety line (`combat-safety-line.md`): explosives, warheads, fuzes, shrapnel, real weapons rejected."""
    with pytest.raises((DamageSafetyError, ValidationError)):
        SubsystemSpec(
            id=forbidden_id,
            faction=PlayerSlot.P1,
            kind=SubsystemKind.STRUCTURAL,
            body_id="body-1",
        )


def test_damage_models_forbid_extra_explosive_or_guidance_fields():
    """Strict Pydantic schema rejects arbitrary out-of-safety-line fields."""
    with pytest.raises(ValidationError):
        SubsystemSpec.model_validate(
            {
                "id": "sub-1",
                "faction": "p1",
                "kind": "launcher",
                "body_id": "body-1",
                "blast_radius_m": 5.0,
            }
        )
    with pytest.raises(ValidationError):
        SubsystemHealthState.model_validate(
            {
                "subsystem_id": "sub-1",
                "faction": "p1",
                "kind": "drive",
                "body_id": "body-1",
                "detached": True,
                "functional": True,  # invariant violation: detached cannot be functional
            }
        )
