"""CB-06a (#323): Combat rules, resource limits, legal joint-break conditions, and fairness validation tests.

    uv run pytest packages/engine/tests/test_combat_rules.py -q

Safety line: Game-level kinetic/ramming/structural-break combat ONLY. No explosives, no propellant
chemistry, no warheads/fuzes, no real weapon guidance.
"""

from __future__ import annotations

import json
import math

import mujoco

import pytest
from gltf_samples import catalog_material, library_part
from pydantic import ValidationError

from kinetra_core import (
    Badge,
    PlatformTag,
    Project,
    TrajectoryEvidence,
    check_placement,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    PlayerSlot,
    PvpBreakEvent,
    PvpContactSummary,
    PvpMatchConfig,
    PvpMatchResult,
    PvpPlayerStats,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
)
from kinetra_engine.pvp.rules import (
    COMBAT_RULES_DENOMINATOR_LABEL,
    COMBAT_RULES_SCHEMA_VERSION,
    COMBAT_RULES_SIMPLIFIED_HEAT_LABEL,
    COMBAT_RULES_UNDETERMINED_LABEL,
    BreakAttributionStatus,
    CombatRuleError,
    CombatRules,
    FairnessBounds,
    JointBreakRule,
    ResourceBudget,
    SideLoadout,
    SideResourceState,
    SpawnSeparationRule,
    TimeoutPolicy,
    VictoryMode,
    VictoryRule,
    ViolationCode,
    ViolationSeverity,
    WinRateDenominator,
    ZoneControlSpec,
    adjudicate_match_result,
    audit_design_against_rules,
    classify_break_event,
    tally_combat_outcomes,
    validate_match_fairness,
)
from kinetra_engine.pvp.session import PvpArenaSession
from kinetra_engine.run.platform_tag import platform_tag

SRC = {"ref": "CB-06a combat rules test fixture: value chosen by test", "locator": "test_combat_rules.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S = math.sqrt(0.5)
EXHAUST_AFT = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FACE_PLUS_X = {"x": 0.0, "y": S, "z": 0.0, "w": S}
FACE_MINUS_X = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FLIP_X = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}
MZ = 0.04729059031466532
SHA_A = "sha256:" + "a" * 64
SHA_B = "sha256:" + "b" * 64
SHA_T = "sha256:" + "c" * 64
SHA_R = "sha256:" + "d" * 64


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _pos(x: float, y: float, z: float) -> dict:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _snap(sid: str, kind: str, at: tuple[float, float, float], ori: dict = IDENT) -> dict:
    return {
        "id": sid,
        "kind": kind,
        "accepts": [kind],
        "badge": "declared",
        "source": SRC,
        "position": _pos(*at),
        "orientation": ori,
    }


def _box_part(pid: str, size: tuple[float, float, float], center: tuple[float, float, float], snaps: list[dict]) -> dict:
    sx, sy, sz = size
    return {
        "id": pid,
        "name": pid,
        "parameters": [],
        "snap_points": snaps,
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "body",
                    "operation": "add",
                    "primitive": {"kind": "box", "size_x": _ax(sx), "size_y": _ax(sy), "size_z": _ax(sz)},
                    "position": _pos(*center),
                }
            ],
        },
    }


def _material(mid: str, *, density: float, friction: float = 0.05) -> dict:
    return {
        "id": mid,
        "name": mid,
        "density": _q(density, "kg/m^3"),
        "yield_strength": _q(5.0e7, "Pa"),
        "elastic_modulus": _q(2.0e9, "Pa"),
        "friction": _q(friction, "1"),
    }


def _inst(iid: str, part: str, mat: str, at: tuple[float, float, float], ori: dict = IDENT) -> dict:
    return {
        "id": iid,
        "part": part,
        "material": mat,
        "pose": {"badge": "declared", "source": SRC, "position": dict(zip("xyz", at)), "orientation": ori},
    }


def _fixed(jid: str, a: tuple[str, str], b: tuple[str, str], threshold_n: float | None = None) -> dict:
    j: dict = {
        "id": jid,
        "kind": "fixed",
        "a": {"instance": a[0], "snap_point": a[1]},
        "b": {"instance": b[0], "snap_point": b[1]},
    }
    if threshold_n is not None:
        j["break_threshold"] = _q(threshold_n, "N")
    return j


def _sled_design(
    *,
    planet: str = "moon",
    bumper_threshold_n: float | None = 25.0,
    hull_density: float = 400.0,
    extra_breakable: bool = False,
    schedule_on: bool = False,
) -> Project:
    hull = _box_part(
        "hull",
        (0.30, 0.20, 0.12),
        (0.0, 0.0, 0.06),
        [
            _snap("front", "face", (0.15, 0.0, 0.06), FACE_PLUS_X),
            _snap("rear", "face", (-0.15, 0.0, 0.06), EXHAUST_AFT),
            _snap("top", "face", (0.0, 0.0, 0.12), IDENT),
        ],
    )
    bumper = _box_part(
        "bumper",
        (0.06, 0.20, 0.10),
        (0.0, 0.0, 0.0),
        [_snap("mount", "face", (-0.03, 0.0, 0.0), FACE_MINUS_X)],
    )
    parts = [hull, bumper, library_part("thruster-vacco-48003040").model_dump(mode="json")]
    instances = [
        _inst("hull", "hull", "sled-hull", (0.0, 0.0, 0.0)),
        _inst("bumper", "bumper", "sled-bumper", (0.18, 0.0, 0.06)),
        _inst("jet", "thruster-vacco-48003040", "steel-a36", (-0.15 - MZ, 0.0, 0.06), EXHAUST_AFT),
    ]
    joints = [
        _fixed("bumper-weld", ("hull", "front"), ("bumper", "mount"), bumper_threshold_n),
        _fixed("jet-weld", ("hull", "rear"), ("jet", "mount"), None),
    ]
    if extra_breakable:
        mast = _box_part(
            "mast",
            (0.06, 0.06, 0.10),
            (0.0, 0.0, 0.05),
            [_snap("base", "face", (0.0, 0.0, 0.0), FLIP_X)],
        )
        parts.append(mast)
        instances.append(_inst("mast", "mast", "sled-bumper", (0.0, 0.0, 0.12)))
        joints.append(_fixed("mast-weld", ("hull", "top"), ("mast", "base"), 15.0))

    entries = []
    if schedule_on:
        entries.append(
            {
                "type": "actuate",
                "id": "boost-sched",
                "actuator": "thrust",
                "start": 0.0,
                "end": 1.2,
                "command": 1.0,
                "badge": "declared",
                "source": SRC,
            }
        )

    proj = Project.model_validate(
        {
            "design": {
                "materials": [
                    _material("sled-hull", density=hull_density, friction=0.02),
                    _material("sled-bumper", density=400.0, friction=0.02),
                    catalog_material("steel-a36").model_dump(mode="json"),
                ],
                "parts": parts,
                "instances": instances,
                "joints": joints,
                "actuators": [{"id": "thrust", "kind": "thruster", "instance": "jet"}],
                "schedule": {"entries": entries},
            },
            "world": {"planet": planet},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def _dummy_platform() -> PlatformTag:
    model = mujoco.MjModel.from_xml_string("<mujoco><worldbody/></mujoco>")
    return platform_tag(model)


def _synthetic_match_result(
    *,
    termination: PvpTerminationReason = PvpTerminationReason.DURATION_REACHED,
    winner: PvpWinner = PvpWinner.DRAW,
    p1_init_breaks: int = 2,
    p2_init_breaks: int = 2,
    breaks: tuple[PvpBreakEvent, ...] = (),
) -> PvpMatchResult:
    p1_b = sum(1 for b in breaks if b.victim is PlayerSlot.P1)
    p2_b = sum(1 for b in breaks if b.victim is PlayerSlot.P2)
    plat = _dummy_platform()
    traj = None if termination is PvpTerminationReason.SIMULATION_FAILED else TrajectoryEvidence(hash=SHA_T, platform=plat)
    return PvpMatchResult(
        match_id="synth-match",
        planet="moon",
        seed=0,
        timestep_s=0.002,
        last_tick=500,
        duration_simulated_s=1.0,
        termination=termination,
        winner=winner,
        p1=PvpPlayerStats(
            player=PlayerSlot.P1,
            project_hash=SHA_A,
            spawn=SpawnTransform(dx=-1.0, dy=0.0, yaw_rad=0.0),
            initial_breakable_joints=p1_init_breaks,
            broken_joints=p1_b,
            intact_breakable_joints=p1_init_breaks - p1_b,
            breaks_inflicted=p2_b,
            control_count=0,
        ),
        p2=PvpPlayerStats(
            player=PlayerSlot.P2,
            project_hash=SHA_B,
            spawn=SpawnTransform(dx=1.0, dy=0.0, yaw_rad=math.pi),
            initial_breakable_joints=p2_init_breaks,
            broken_joints=p2_b,
            intact_breakable_joints=p2_init_breaks - p2_b,
            breaks_inflicted=p1_b,
            control_count=0,
        ),
        breaks=breaks,
        controls=(),
        contacts=PvpContactSummary(),
        spawn_clearance_m=1.2,
        platform=plat,
        trajectory=traj,
        replay_hash=SHA_R,
        labels=(PLAY_PHYSICS_LABEL, GAME_PHYSICS_SAFETY_LABEL),
    )


def _break_event(
    *,
    tick: int,
    victim: PlayerSlot,
    joint_id: str = "bumper-weld",
    load_n: float = 40.0,
    threshold_n: float = 25.0,
    recent_opponent_contact: bool = True,
    sim_time_s: float | None = None,
) -> PvpBreakEvent:
    return PvpBreakEvent(
        tick=tick,
        sim_time_s=tick * 0.002 if sim_time_s is None else sim_time_s,
        victim=victim,
        attacker=victim.opponent,
        joint_id=joint_id,
        arena_joint_id=f"{victim.value}-{joint_id}",
        child_body=f"{victim.value}-bumper",
        load_n=load_n,
        threshold_n=threshold_n,
        recent_opponent_contact=recent_opponent_contact,
    )


# --- 1. Schema validation, safety line, serialization roundtrip -----------------------------------------------


def test_combat_rules_schema_defaults_roundtrip_and_hash():
    rules = CombatRules()
    assert rules.schema_version == COMBAT_RULES_SCHEMA_VERSION
    assert rules.safety_label == GAME_PHYSICS_SAFETY_LABEL
    assert rules.budget.badge is Badge.DEFAULT
    assert rules.victory.on_timeout is TimeoutPolicy.DRAW
    assert rules.victory.denominator is WinRateDenominator.ALL_VALID_INCLUDING_DRAWS

    dumped = rules.model_dump_json()
    reloaded = CombatRules.model_validate_json(dumped)
    assert reloaded == rules
    assert reloaded.rules_hash() == rules.rules_hash()

    # Labels carry safety disclaimer, play physics notice, simplified heat, and denominator rule.
    lbls = rules.labels()
    assert GAME_PHYSICS_SAFETY_LABEL in lbls
    assert PLAY_PHYSICS_LABEL in lbls
    assert COMBAT_RULES_SIMPLIFIED_HEAT_LABEL in lbls
    assert COMBAT_RULES_DENOMINATOR_LABEL in lbls

    # Changing any rule parameter changes the canonical hash.
    alt = CombatRules(budget=ResourceBudget(max_mass_kg=100.0, badge=Badge.DECLARED))
    assert alt.rules_hash() != rules.rules_hash()


def test_combat_rules_safety_line_blocks_forbidden_fields_and_terms():
    # Extra explosive/guidance fields must be rejected by extra="forbid".
    with pytest.raises(ValidationError):
        CombatRules.model_validate({"explosive_yield_kg": 1.0})
    with pytest.raises(ValidationError):
        CombatRules.model_validate({"auto_aim": True})

    # Safety label cannot be removed or overwritten.
    with pytest.raises(ValidationError):
        CombatRules.model_validate({"safety_label": "real weapon model"})

    # Forbidden terms in rules_id or name must fail validation.
    with pytest.raises(ValidationError, match="safety-line violation"):
        CombatRules(rules_id="warhead-duel")
    with pytest.raises(ValidationError, match="safety-line violation"):
        CombatRules(name="Homing Seeker Arena")
    with pytest.raises(ValidationError, match="safety-line violation"):
        CombatRules(name="자동조준 대결 규칙")


def test_combat_rules_invalid_bounds_and_zone_requirements_rejected():
    with pytest.raises(ValidationError, match="min_clearance_m"):
        SpawnSeparationRule(min_clearance_m=5.0, max_clearance_m=2.0)

    with pytest.raises(ValidationError, match="min_threshold_n"):
        JointBreakRule(min_threshold_n=100.0, max_threshold_n=10.0)

    with pytest.raises(ValidationError, match="requires a `zone`"):
        VictoryRule(mode=VictoryMode.ZONE_CONTROL, zone=None)

    with pytest.raises(ValidationError, match="hold_duration_s"):
        VictoryRule(
            mode=VictoryMode.HYBRID,
            max_duration_s=10.0,
            zone=ZoneControlSpec(hold_duration_s=12.0),
        )

    with pytest.raises(ValidationError, match="grace_period_s"):
        CombatRules(
            joint_break=JointBreakRule(grace_period_s=5.0),
            victory=VictoryRule(max_duration_s=5.0),
        )

    # Example 2: zone-control + kinetic hybrid ruleset roundtrip.
    hybrid = CombatRules(
        rules_id="mars-zone-kinetic",
        name="Mars Kinetic Zone Control",
        budget=ResourceBudget(max_mass_kg=120.0, max_energy_j=20_000.0, max_ammo=10, max_heat_j=8_000.0),
        spawn=SpawnSeparationRule(allowed_planets=("mars",), min_clearance_m=1.0, max_clearance_m=20.0),
        victory=VictoryRule(
            mode=VictoryMode.HYBRID,
            max_duration_s=25.0,
            on_timeout=TimeoutPolicy.FEWER_BREAKS,
            zone=ZoneControlSpec(center_x_m=0.0, center_y_m=0.0, radius_m=2.0, hold_duration_s=4.0),
        ),
    )
    assert CombatRules.model_validate(json.loads(hybrid.model_dump_json())) == hybrid


# --- 2. Runtime resource budgets: energy, ammo, heat & overheat cooling --------------------------------------


def test_side_resource_state_enforces_energy_ammo_and_heat_lockout():
    budget = ResourceBudget(
        max_energy_j=1_500.0,
        max_ammo=3,
        max_heat_j=1_000.0,
        heat_dissipation_w=200.0,
        heat_resume_fraction=0.60,
    )
    st = SideResourceState(player=PlayerSlot.P1, budget=budget)

    # Shot 1: within energy, ammo, and heat.
    st, r1 = st.try_spend(energy_j=500.0, ammo=1, heat_j=600.0)
    assert r1.allowed is True
    assert r1.remaining_energy_j == pytest.approx(1_000.0)
    assert r1.remaining_ammo == 2
    assert r1.current_heat_j == pytest.approx(600.0)
    assert r1.overheated is False

    # Shot 2 pushing strictly above max_heat_j is rejected atomically (no deduction).
    st_same, r_over = st.try_spend(energy_j=500.0, ammo=1, heat_j=500.0)
    assert r_over.allowed is False
    assert "heat budget exceeded" in (r_over.reason or "")
    assert st_same == st

    # Shot 2 hitting exact max_heat_j triggers overheat lockout.
    st, r2 = st.try_spend(energy_j=500.0, ammo=1, heat_j=400.0)
    assert r2.allowed is True
    assert r2.overheated is True
    assert st.overheated is True

    # While overheated, firing is locked out even if energy & ammo remain.
    st_locked, r_locked = st.try_spend(energy_j=100.0, ammo=1, heat_j=10.0)
    assert r_locked.allowed is False
    assert "overheated" in (r_locked.reason or "")
    assert st_locked == st

    # Partial cooling (1.5 s * 200 W = 300 J -> heat 700 J > resume 600 J) keeps lockout.
    st = st.cool(1.5)
    assert st.heat_j == pytest.approx(700.0)
    assert st.overheated is True

    # Cooling another 0.5 s brings heat to 600 J (<= 0.60 * 1000) -> lockout clears.
    st = st.cool(0.5)
    assert st.heat_j == pytest.approx(600.0)
    assert st.overheated is False

    # Shot 3 uses remaining ammo and energy.
    st, r3 = st.try_spend(energy_j=500.0, ammo=1, heat_j=200.0)
    assert r3.allowed is True
    assert r3.remaining_ammo == 0
    assert r3.remaining_energy_j == pytest.approx(0.0)

    # Shot 4 fails on energy / ammo exhaustion.
    _, r4_energy = st.try_spend(energy_j=10.0, ammo=0, heat_j=0.0)
    assert r4_energy.allowed is False
    assert "energy budget exceeded" in (r4_energy.reason or "")

    _, r4_ammo = st.try_spend(energy_j=0.0, ammo=1, heat_j=0.0)
    assert r4_ammo.allowed is False
    assert "ammo budget exceeded" in (r4_ammo.reason or "")


# --- 3. Pre-match design budget & fairness validation --------------------------------------------------------


def test_fairness_validation_passes_balanced_designs_and_blocks_budget_overruns():
    p1 = _sled_design(planet="moon", bumper_threshold_n=25.0, hull_density=400.0)
    p2 = _sled_design(planet="moon", bumper_threshold_n=30.0, hull_density=450.0)

    rules = CombatRules(
        budget=ResourceBudget(max_mass_kg=10.0, max_energy_j=5_000.0, max_ammo=5, max_heat_j=2_000.0),
        spawn=SpawnSeparationRule(min_clearance_m=0.5, max_clearance_m=10.0),
        joint_break=JointBreakRule(
            min_breakable_joints_per_side=1,
            min_threshold_n=5.0,
            max_threshold_n=100.0,
            break_loss_threshold=1,
        ),
        fairness=FairnessBounds(max_mass_ratio=1.5, max_energy_ratio=1.5, max_break_threshold_ratio=2.0),
    )

    lo1 = SideLoadout(declared_ammo=4, declared_launch_energy_per_shot_j=600.0, declared_heat_per_shot_j=400.0)
    lo2 = SideLoadout(declared_ammo=4, declared_launch_energy_per_shot_j=700.0, declared_heat_per_shot_j=450.0)
    sp1 = SpawnTransform(dx=-1.0, dy=0.0, yaw_rad=0.0)
    sp2 = SpawnTransform(dx=+1.0, dy=0.0, yaw_rad=math.pi)
    cfg = rules.to_match_config(match_id="balanced-duel", duration_s=10.0)

    report = validate_match_fairness(
        p1, p2, rules,
        p1_loadout=lo1, p2_loadout=lo2,
        p1_spawn=sp1, p2_spawn=sp2,
        config=cfg,
        strict=True,
    )
    assert report.passed is True
    assert report.errors == ()
    assert report.spawn_clearance_m is not None and report.spawn_clearance_m >= 0.5
    assert report.mass_ratio is not None and report.mass_ratio <= 1.5
    assert report.energy_ratio is not None and report.energy_ratio <= 1.5

    # Exceeding mass budget blocks match start when strict=True.
    heavy = _sled_design(planet="moon", bumper_threshold_n=25.0, hull_density=5_000.0)
    with pytest.raises(CombatRuleError, match="mass_budget_exceeded"):
        validate_match_fairness(heavy, p2, rules, strict=True)

    # Exceeding energy, ammo, and heat budgets are all reported.
    over_lo = SideLoadout(declared_ammo=8, declared_launch_energy_per_shot_j=1_200.0, declared_heat_per_shot_j=3_000.0)
    _, side_v = audit_design_against_rules(p1, rules, player=PlayerSlot.P1, loadout=over_lo)
    codes = {v.code for v in side_v}
    assert {
        ViolationCode.ENERGY_BUDGET_EXCEEDED,
        ViolationCode.AMMO_BUDGET_EXCEEDED,
        ViolationCode.HEAT_BUDGET_EXCEEDED,
    } <= codes


def test_fairness_validation_catches_spawn_break_and_parity_violations():
    p1 = _sled_design(planet="moon", bumper_threshold_n=20.0, hull_density=300.0, extra_breakable=True)
    # p2 has no breakable joint and is much heavier
    p2_invuln = _sled_design(planet="moon", bumper_threshold_n=None, hull_density=1_200.0)
    rules = CombatRules(
        budget=ResourceBudget(max_mass_kg=50.0, max_actuators=1),
        spawn=SpawnSeparationRule(min_clearance_m=1.0, max_clearance_m=5.0, symmetry_tolerance_m=0.1),
        joint_break=JointBreakRule(
            min_breakable_joints_per_side=1,
            min_threshold_n=10.0,
            max_threshold_n=100.0,
        ),
        fairness=FairnessBounds(
            max_mass_ratio=1.8,
            max_break_threshold_ratio=2.0,
            require_equal_breakable_joint_count=True,
        ),
    )

    rep = validate_match_fairness(
        p1,
        p2_invuln,
        rules,
        p1_spawn=SpawnTransform(dx=-0.1, dy=0.0, yaw_rad=0.0),
        p2_spawn=SpawnTransform(dx=+0.1, dy=0.0, yaw_rad=math.pi),
    )
    assert rep.passed is False
    codes = {v.code for v in rep.errors}
    assert ViolationCode.INSUFFICIENT_BREAKABLE_JOINTS in codes
    assert ViolationCode.SPAWN_TOO_CLOSE in codes
    assert ViolationCode.UNFAIR_MASS_RATIO in codes
    assert ViolationCode.UNFAIR_BREAKABLE_JOINT_COUNT in codes

    # Asymmetric spawns and excessive separation are caught.
    p2_ok = _sled_design(planet="moon", bumper_threshold_n=200.0, hull_density=300.0)
    rep_asym = validate_match_fairness(
        p1,
        p2_ok,
        rules,
        p1_spawn=SpawnTransform(dx=0.0, dy=0.0, yaw_rad=0.0),
        p2_spawn=SpawnTransform(dx=8.0, dy=0.0, yaw_rad=math.pi),
    )
    asym_codes = {v.code for v in rep_asym.errors}
    assert ViolationCode.SPAWN_TOO_FAR in asym_codes
    assert ViolationCode.SPAWN_ASYMMETRIC in asym_codes
    assert ViolationCode.BREAK_THRESHOLD_ABOVE_MAX in asym_codes
    assert ViolationCode.UNFAIR_BREAK_THRESHOLD_RATIO in asym_codes

    # Planet mismatch & disallowed planet are caught.
    p2_earth = _sled_design(planet="earth", bumper_threshold_n=20.0, hull_density=300.0)
    moon_only = CombatRules(spawn=SpawnSeparationRule(allowed_planets=("moon",)))
    rep_planet = validate_match_fairness(p1, p2_earth, moon_only)
    p_codes = {v.code for v in rep_planet.errors}
    assert ViolationCode.PLANET_MISMATCH in p_codes
    assert ViolationCode.PLANET_NOT_ALLOWED in p_codes


def test_fairness_validation_checks_match_config_alignment():
    p1 = _sled_design(planet="moon", bumper_threshold_n=20.0)
    p2 = _sled_design(planet="moon", bumper_threshold_n=20.0)
    rules = CombatRules(
        spawn=SpawnSeparationRule(min_clearance_m=1.0, max_clearance_m=10.0),
        joint_break=JointBreakRule(break_loss_threshold=1),
        victory=VictoryRule(max_duration_s=5.0),
    )
    bad_cfg = PvpMatchConfig(duration_s=12.0, min_spawn_clearance_m=0.3, break_loss_threshold=2)
    rep = validate_match_fairness(p1, p2, rules, config=bad_cfg)
    codes = {v.code for v in rep.errors}
    assert ViolationCode.DURATION_EXCEEDS_RULE in codes
    assert ViolationCode.SPAWN_TOO_CLOSE in codes
    assert ViolationCode.BREAK_LOSS_THRESHOLD_MISMATCH in codes


# --- 4. Legal joint-break classification, simultaneous KO draw, timeout & denominator tally ------------------


def test_classify_break_event_enforces_contact_grace_threshold_and_separator_rules():
    rule = JointBreakRule(
        min_threshold_n=10.0,
        max_threshold_n=500.0,
        require_opponent_contact=True,
        grace_period_s=0.1,
    )

    legal = classify_break_event(_break_event(tick=100, victim=PlayerSlot.P2, threshold_n=25.0, recent_opponent_contact=True), rule)
    assert legal.status is BreakAttributionStatus.LEGAL_COMBAT_BREAK
    assert legal.counts_toward_ko is True

    no_contact = classify_break_event(_break_event(tick=100, victim=PlayerSlot.P2, threshold_n=25.0, recent_opponent_contact=False), rule)
    assert no_contact.status is BreakAttributionStatus.IGNORED_NO_OPPONENT_CONTACT
    assert no_contact.counts_toward_ko is False

    early = classify_break_event(_break_event(tick=10, victim=PlayerSlot.P2, sim_time_s=0.02, threshold_n=25.0), rule)
    assert early.status is BreakAttributionStatus.IGNORED_BEFORE_GRACE_PERIOD
    assert early.counts_toward_ko is False

    out_of_range = classify_break_event(_break_event(tick=100, victim=PlayerSlot.P2, threshold_n=900.0), rule)
    assert out_of_range.status is BreakAttributionStatus.IGNORED_OUT_OF_THRESHOLD_RANGE
    assert out_of_range.counts_toward_ko is False

    sep = classify_break_event(
        _break_event(tick=100, victim=PlayerSlot.P2, joint_id="stage-sep", threshold_n=25.0),
        rule,
        separator_joint_ids=frozenset({"stage-sep"}),
    )
    assert sep.status is BreakAttributionStatus.IGNORED_SELF_SEPARATION
    assert sep.counts_toward_ko is False


def test_adjudicate_simultaneous_ko_and_timeout_policies():
    rules_draw = CombatRules(
        joint_break=JointBreakRule(break_loss_threshold=1),
        victory=VictoryRule(on_timeout=TimeoutPolicy.DRAW),
    )

    # Same-tick mutual KO MUST resolve to DRAW (CB-06a DoD).
    same_tick = _synthetic_match_result(
        termination=PvpTerminationReason.BREAK_THRESHOLD_REACHED,
        winner=PvpWinner.DRAW,
        breaks=(
            _break_event(tick=200, victim=PlayerSlot.P1),
            _break_event(tick=200, victim=PlayerSlot.P2),
        ),
    )
    oc_sim = adjudicate_match_result(same_tick, rules_draw)
    assert oc_sim.winner is PvpWinner.DRAW
    assert oc_sim.decided_by == "simultaneous_ko_draw"
    assert oc_sim.ko_tick == 200

    # Timeout with default on_timeout=DRAW yields DRAW even if one side took a non-KO break.
    timeout_res = _synthetic_match_result(
        termination=PvpTerminationReason.DURATION_REACHED,
        winner=PvpWinner.P1,
        p1_init_breaks=3,
        p2_init_breaks=3,
        breaks=(_break_event(tick=300, victim=PlayerSlot.P2),),
    )
    rules_ko2_draw = CombatRules(
        joint_break=JointBreakRule(break_loss_threshold=2),
        victory=VictoryRule(on_timeout=TimeoutPolicy.DRAW),
    )
    oc_to_draw = adjudicate_match_result(timeout_res, rules_ko2_draw)
    assert oc_to_draw.winner is PvpWinner.DRAW
    assert oc_to_draw.decided_by == "timeout"

    # Timeout with FEWER_BREAKS yields P1 win when P2 took 1 break and P1 took 0.
    rules_ko2_fewer = CombatRules(
        joint_break=JointBreakRule(break_loss_threshold=2),
        victory=VictoryRule(on_timeout=TimeoutPolicy.FEWER_BREAKS),
    )
    oc_to_p1 = adjudicate_match_result(timeout_res, rules_ko2_fewer)
    assert oc_to_p1.winner is PvpWinner.P1
    assert oc_to_p1.decided_by == "timeout"

    # Simulation failure -> UNDETERMINED.
    failed = _synthetic_match_result(
        termination=PvpTerminationReason.SIMULATION_FAILED,
        winner=PvpWinner.UNDETERMINED,
    )
    oc_fail = adjudicate_match_result(failed, rules_draw)
    assert oc_fail.winner is PvpWinner.UNDETERMINED
    assert oc_fail.decided_by == "simulation_failed"


def test_tally_combat_outcomes_denominator_and_undetermined_when_zero_valid():
    rules = CombatRules(joint_break=JointBreakRule(break_loss_threshold=1))

    # All invalid (simulation errors) -> status == "판정 불가", rates are None.
    fail_res = _synthetic_match_result(
        termination=PvpTerminationReason.SIMULATION_FAILED,
        winner=PvpWinner.UNDETERMINED,
    )
    fail_oc = adjudicate_match_result(fail_res, rules)
    tally_zero = tally_combat_outcomes([fail_oc, fail_oc], rules)
    assert tally_zero.valid_runs == 0
    assert tally_zero.invalid_runs == 2
    assert tally_zero.status == COMBAT_RULES_UNDETERMINED_LABEL
    assert tally_zero.p1_win_rate is None
    assert tally_zero.p2_win_rate is None
    assert tally_zero.draw_rate is None

    # Mixed valid + draws + invalid: denominator is valid_runs (includes draws, excludes invalid).
    p1_win_oc = adjudicate_match_result(
        _synthetic_match_result(
            termination=PvpTerminationReason.BREAK_THRESHOLD_REACHED,
            winner=PvpWinner.P1,
            breaks=(_break_event(tick=150, victim=PlayerSlot.P2),),
        ),
        rules,
    )
    p2_win_oc = adjudicate_match_result(
        _synthetic_match_result(
            termination=PvpTerminationReason.BREAK_THRESHOLD_REACHED,
            winner=PvpWinner.P2,
            breaks=(_break_event(tick=150, victim=PlayerSlot.P1),),
        ),
        rules,
    )
    draw_oc = adjudicate_match_result(
        _synthetic_match_result(termination=PvpTerminationReason.DURATION_REACHED, winner=PvpWinner.DRAW),
        rules,
    )

    tally = tally_combat_outcomes([p1_win_oc, p1_win_oc, p2_win_oc, draw_oc, fail_oc], rules)
    assert tally.total_runs == 5
    assert tally.valid_runs == 4
    assert tally.invalid_runs == 1
    assert tally.status == "determined"
    assert tally.p1_win_rate == pytest.approx(2 / 4)
    assert tally.p2_win_rate == pytest.approx(1 / 4)
    assert tally.draw_rate == pytest.approx(1 / 4)
    assert tally.p1_ci_low is not None and tally.p1_ci_high is not None
    assert 0.0 <= tally.p1_ci_low <= tally.p1_win_rate <= tally.p1_ci_high <= 1.0


# --- 5. End-to-end integration with PvpArenaSession ----------------------------------------------------------


def test_combat_rules_integrate_with_live_pvp_arena_session():
    """Validate two designs under CombatRules, run one deterministic MuJoCo PvP match, and adjudicate."""
    p1 = _sled_design(planet="moon", bumper_threshold_n=60.0, hull_density=400.0, schedule_on=True)
    p2 = _sled_design(planet="moon", bumper_threshold_n=18.0, hull_density=400.0, schedule_on=True)

    rules = CombatRules(
        rules_id="moon-sled-ram",
        name="Moon Kinetic Ramming Rules",
        budget=ResourceBudget(max_mass_kg=25.0, max_energy_j=10_000.0, max_ammo=0, max_heat_j=5_000.0),
        spawn=SpawnSeparationRule(min_clearance_m=0.3, max_clearance_m=5.0, allowed_planets=("moon",)),
        joint_break=JointBreakRule(
            min_breakable_joints_per_side=1,
            min_threshold_n=5.0,
            max_threshold_n=100.0,
            break_loss_threshold=1,
            require_opponent_contact=True,
        ),
        fairness=FairnessBounds(max_mass_ratio=1.5, max_break_threshold_ratio=4.0),
        victory=VictoryRule(max_duration_s=2.0, on_timeout=TimeoutPolicy.DRAW),
    )

    cfg = rules.to_match_config(match_id="moon-ram-1", seed=42, duration_s=1.5)
    report = validate_match_fairness(p1, p2, rules, config=cfg, strict=True)
    assert report.passed is True

    session = PvpArenaSession(p1, p2, config=cfg)
    result = session.run()
    outcome = adjudicate_match_result(result, rules)
    assert outcome.rules_hash == rules.rules_hash()
    assert outcome.winner in (PvpWinner.P1, PvpWinner.P2, PvpWinner.DRAW)
    assert outcome.decided_by in ("ko", "simultaneous_ko_draw", "timeout")
    assert GAME_PHYSICS_SAFETY_LABEL in outcome.labels
