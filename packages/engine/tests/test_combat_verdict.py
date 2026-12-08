"""CB-06d (#327): Combat win-rate verdict with 95% Wilson CIs, Tango difference CI, and V1 honesty tests.

    uv run pytest packages/engine/tests/test_combat_verdict.py -q

Safety line: Game-level kinetic/ramming/structural-break combat ONLY. No explosives, no propellant
chemistry, no warheads/fuzes, no real weapon guidance.
"""

from __future__ import annotations

import math

import mujoco
import pytest
from gltf_samples import catalog_material, library_part

from kinetra_core import (
    PlatformTag,
    Project,
    TrajectoryEvidence,
    check_placement,
    project_hash,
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
    wilson_ci,
)
from kinetra_engine.pvp.rules import (
    CombatRules,
    JointBreakRule,
    TimeoutPolicy,
    VictoryRule,
)
from kinetra_engine.pvp.session import PvpArenaSession
from kinetra_engine.pvp.verdict import (
    COMBAT_ADVANTAGE_NONE_LABEL,
    COMBAT_ADVANTAGE_P1_LABEL,
    COMBAT_ADVANTAGE_P2_LABEL,
    COMBAT_VERDICT_UNDETERMINED_LABEL,
    SINGLE_RUN_NOT_VERDICT_LABEL,
    CombatAdvantage,
    CombatOutcomeKind,
    CombatVerdict,
    CombatVerdictComparison,
    CombatVerdictError,
    ControlMode,
    RateEstimate,
    WinRateDifference,
    aggregate_combat_verdict,
    classify_match_outcome,
    compare_combat_verdicts,
    derive_seed,
    run_combat_verdict,
    single_match_verdict_notice,
    win_rate_diff_ci,
)
from kinetra_engine.run.platform_tag import platform_tag

SRC = {"ref": "CB-06d combat verdict test fixture: value chosen by test", "locator": "test_combat_verdict.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S = math.sqrt(0.5)
EXHAUST_AFT = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FACE_PLUS_X = {"x": 0.0, "y": S, "z": 0.0, "w": S}
FACE_MINUS_X = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FLIP_X = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}
MZ = 0.04729059031466532
SHA_A = "sha256:" + "1" * 64
SHA_B = "sha256:" + "2" * 64
SHA_T = "sha256:" + "3" * 64
SHA_R = "sha256:" + "4" * 64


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


def _rammer_sled(
    *,
    planet: str = "moon",
    bumper_threshold_n: float = 200.0,
    hull_density: float = 450.0,
    friction: float = 0.02,
    schedule_on: bool = True,
    assumptions: list[dict] | None = None,
) -> Project:
    hull = _box_part(
        "hull",
        (0.30, 0.20, 0.12),
        (0.0, 0.0, 0.06),
        [
            _snap("front", "face", (0.15, 0.0, 0.06), FACE_PLUS_X),
            _snap("rear", "face", (-0.15, 0.0, 0.06), EXHAUST_AFT),
        ],
    )
    bumper = _box_part(
        "bumper",
        (0.06, 0.20, 0.10),
        (0.0, 0.0, 0.0),
        [_snap("mount", "face", (-0.03, 0.0, 0.0), FACE_MINUS_X)],
    )
    thruster_part = library_part("thruster-vacco-48003040").model_dump(mode="json")
    jet_x = -0.15 - MZ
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
                    _material("sled-hull", density=hull_density, friction=friction),
                    _material("sled-bumper", density=400.0, friction=friction),
                    catalog_material("steel-a36").model_dump(mode="json"),
                ],
                "parts": [hull, bumper, thruster_part],
                "instances": [
                    _inst("hull", "hull", "sled-hull", (0.0, 0.0, 0.0)),
                    _inst("bumper", "bumper", "sled-bumper", (0.18, 0.0, 0.06)),
                    _inst("jet", "thruster-vacco-48003040", "steel-a36", (jet_x, 0.0, 0.06), EXHAUST_AFT),
                ],
                "joints": [
                    _fixed("bumper-weld", ("hull", "front"), ("bumper", "mount"), bumper_threshold_n),
                    _fixed("jet-weld", ("hull", "rear"), ("jet", "mount"), None),
                ],
                "actuators": [{"id": "thrust", "kind": "thruster", "instance": "jet"}],
                "schedule": {"entries": entries},
            },
            "world": {"planet": planet},
            "assumptions": {"assumptions": assumptions or []},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def _passive_block(
    *,
    planet: str = "moon",
    crest_threshold_n: float = 5.0,
    friction: float = 0.05,
    base_density: float = 500.0,
    assumptions: list[dict] | None = None,
) -> Project:
    """Two-block structure with NO thruster / launcher (cannot initiate an attack)."""
    base = _box_part(
        "base",
        (0.24, 0.24, 0.08),
        (0.0, 0.0, 0.04),
        [_snap("top", "face", (0.0, 0.0, 0.08), IDENT)],
    )
    crest = _box_part(
        "crest",
        (0.20, 0.20, 0.14),
        (0.0, 0.0, 0.07),
        [_snap("bottom", "face", (0.0, 0.0, 0.0), FLIP_X)],
    )
    proj = Project.model_validate(
        {
            "design": {
                "materials": [
                    _material("target-base", density=base_density, friction=friction),
                    _material("target-crest", density=300.0, friction=friction),
                ],
                "parts": [base, crest],
                "instances": [
                    _inst("base", "base", "target-base", (0.0, 0.0, 0.0)),
                    _inst("crest", "crest", "target-crest", (0.0, 0.0, 0.08)),
                ],
                "joints": [_fixed("crest-weld", ("base", "top"), ("crest", "bottom"), crest_threshold_n)],
                "actuators": [],
                "schedule": {"entries": []},
            },
            "world": {"planet": planet},
            "assumptions": {"assumptions": assumptions or []},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def _host_platform() -> PlatformTag:
    model = mujoco.MjModel.from_xml_string("<mujoco><worldbody/></mujoco>")
    return platform_tag(model)


def _synthetic_match(
    *,
    idx: int,
    winner: PvpWinner,
    termination: PvpTerminationReason = PvpTerminationReason.BREAK_THRESHOLD_REACHED,
    platform: PlatformTag | None = None,
    planet: str = "moon",
    p1_hash: str = SHA_A,
    p2_hash: str = SHA_B,
    p1_broken: int = 0,
    p2_broken: int = 0,
    breaks: tuple[PvpBreakEvent, ...] = (),
    timestep_s: float = 0.002,
    duration_s: float = 1.0,
) -> PvpMatchResult:
    plat = platform or _host_platform()
    failed = termination is PvpTerminationReason.SIMULATION_FAILED
    traj = None if failed else TrajectoryEvidence(hash=SHA_T, platform=plat)
    replay_hex = f"{idx:064x}"
    return PvpMatchResult(
        match_id=f"m-{idx}",
        planet=planet,
        seed=idx,
        timestep_s=timestep_s,
        last_tick=0 if failed else int(round(duration_s / timestep_s)),
        duration_simulated_s=0.0 if failed else duration_s,
        termination=termination,
        winner=PvpWinner.UNDETERMINED if failed else winner,
        p1=PvpPlayerStats(
            player=PlayerSlot.P1,
            project_hash=p1_hash,
            spawn=SpawnTransform(dx=-0.5, dy=0.0, yaw_rad=0.0),
            initial_breakable_joints=max(1, p1_broken),
            broken_joints=p1_broken,
            intact_breakable_joints=max(1, p1_broken) - p1_broken,
            breaks_inflicted=p2_broken,
            control_count=0,
        ),
        p2=PvpPlayerStats(
            player=PlayerSlot.P2,
            project_hash=p2_hash,
            spawn=SpawnTransform(dx=0.5, dy=0.0, yaw_rad=math.pi),
            initial_breakable_joints=max(1, p2_broken),
            broken_joints=p2_broken,
            intact_breakable_joints=max(1, p2_broken) - p2_broken,
            breaks_inflicted=p1_broken,
            control_count=0,
        ),
        breaks=breaks,
        controls=(),
        contacts=PvpContactSummary(),
        spawn_clearance_m=0.5,
        platform=plat,
        trajectory=traj,
        replay_hash=f"sha256:{replay_hex}",
        labels=(PLAY_PHYSICS_LABEL, GAME_PHYSICS_SAFETY_LABEL),
    )


# --- 1. Wilson CI & Tango paired trinomial difference CI math invariants ------------------------------------


def test_wilson_and_tango_difference_ci_exact_identities_and_antisymmetry():
    """Tango difference CI obeys exact side-swap antisymmetry, reduces to 2*wilson-1 when draws=0,
    and strictly contains 0 whenever p1_wins == p2_wins."""
    for w1, w2, d in [(0, 0, 10), (5, 5, 0), (5, 5, 8), (10, 0, 0), (8, 2, 4), (3, 0, 0), (4, 0, 0), (1, 0, 9)]:
        lo, hi = win_rate_diff_ci(w1, w2, d)
        lo_swap, hi_swap = win_rate_diff_ci(w2, w1, d)
        assert lo == pytest.approx(-hi_swap, abs=1e-11)
        assert hi == pytest.approx(-lo_swap, abs=1e-11)
        est = (w1 - w2) / (w1 + w2 + d)
        assert lo <= est <= hi
        if d == 0:
            wlo, whi = wilson_ci(w1, w1 + w2)
            assert lo == pytest.approx(2.0 * wlo - 1.0, abs=1e-10)
            assert hi == pytest.approx(2.0 * whi - 1.0, abs=1e-10)
        if w1 == w2:
            assert lo < 0.0 < hi
            assert lo == pytest.approx(-hi, abs=1e-11)

    with pytest.raises(ValueError):
        win_rate_diff_ci(0, 0, 0)
    with pytest.raises(ValueError):
        win_rate_diff_ci(-1, 2, 0)


# --- 2. Per-match classification & V1 single-match / manual honesty separation ------------------------------


def test_single_match_and_manual_control_are_never_statistical_verdicts():
    """CB-06d DoD: Any single match (n=1) or match with manual control MUST carry
    '1회 실행. 판정이 아닙니다' and MUST be refused by statistical verdict aggregation."""
    plat = _host_platform()
    m0 = _synthetic_match(idx=0, winner=PvpWinner.P1, p2_broken=1, platform=plat)
    m1 = _synthetic_match(idx=1, winner=PvpWinner.P1, p2_broken=1, platform=plat)

    # Single manual match -> honest V1 notice
    notice = single_match_verdict_notice(
        m0,
        p1_control_mode=ControlMode.MANUAL,
        p2_control_mode=ControlMode.SCHEDULE,
    )
    assert notice.is_statistical_verdict is False
    assert notice.verdict_label == SINGLE_RUN_NOT_VERDICT_LABEL == "1회 실행. 판정이 아닙니다"
    assert notice.outcome is CombatOutcomeKind.P1_WIN
    assert SINGLE_RUN_NOT_VERDICT_LABEL in notice.labels
    assert PLAY_PHYSICS_LABEL in notice.labels
    assert GAME_PHYSICS_SAFETY_LABEL in notice.labels

    # Single scheduled match (n=1) cannot be aggregated into a CombatVerdict
    with pytest.raises(CombatVerdictError, match="최소 2회"):
        aggregate_combat_verdict([m0])

    # Multi-run series with manual control on either side MUST be refused
    with pytest.raises(CombatVerdictError, match="1회 실행\\. 판정이 아닙니다"):
        aggregate_combat_verdict([m0, m1], p1_control_mode=ControlMode.MANUAL, p2_control_mode=ControlMode.SCHEDULE)
    with pytest.raises(CombatVerdictError, match="1회 실행\\. 판정이 아닙니다"):
        aggregate_combat_verdict([m0, m1], p1_control_mode=ControlMode.SCHEDULE, p2_control_mode=ControlMode.MANUAL)

    # ClassifiedMatch already tagged MANUAL is also rejected even if caller passes SCHEDULE
    cm_manual = classify_match_outcome(m0, p1_control_mode=ControlMode.MANUAL, p2_control_mode=ControlMode.SCHEDULE)
    cm_sched = classify_match_outcome(m1, p1_control_mode=ControlMode.SCHEDULE, p2_control_mode=ControlMode.SCHEDULE)
    with pytest.raises(CombatVerdictError, match="수동 조종"):
        aggregate_combat_verdict([cm_manual, cm_sched])

    # run_combat_verdict refuses manual mode and n_runs < 2
    p1 = _passive_block()
    p2 = _passive_block()
    with pytest.raises(CombatVerdictError, match="수동 조종"):
        run_combat_verdict(p1, p2, n_runs=2, p1_control_mode=ControlMode.MANUAL)
    with pytest.raises(CombatVerdictError, match="최소 2회"):
        run_combat_verdict(p1, p2, n_runs=1)


# --- 3. Advantage threshold ("우세" vs "우세 없음"), invalid-run exclusion & CB-06a rules --------------------


def test_advantage_requires_diff_ci_excluding_zero_and_excludes_invalid_runs():
    """CB-06d DoD:
    - Denominator is all valid matches including draws; simulation errors are counted separately.
    - '우세' is shown ONLY when the 95% CI of (p1_win_rate - p2_win_rate) excludes 0; else '우세 없음'.
    """
    plat = _host_platform()

    # 3 P1 wins, 0 P2 wins, 0 draws -> n=3 is too small for 95% CI to exclude 0!
    small_win_matches = [_synthetic_match(idx=i, winner=PvpWinner.P1, p2_broken=1, platform=plat) for i in range(3)]
    v_small = aggregate_combat_verdict(small_win_matches, verdict_id="small-n")
    assert v_small.status == "determined"
    assert v_small.p1_rate.rate == 1.0
    assert v_small.difference.includes_zero is True
    assert v_small.advantage is CombatAdvantage.NONE
    assert v_small.advantage_label == COMBAT_ADVANTAGE_NONE_LABEL == "우세 없음"

    # 8 P1 wins, 0 P2 wins, 2 draws, 2 invalid runs -> denominator = 10 (NOT 12, NOT 8!)
    mixed_matches = (
        [_synthetic_match(idx=i, winner=PvpWinner.P1, p2_broken=1, platform=plat) for i in range(8)]
        + [
            _synthetic_match(
                idx=8 + i,
                winner=PvpWinner.DRAW,
                termination=PvpTerminationReason.DURATION_REACHED,
                platform=plat,
            )
            for i in range(2)
        ]
        + [
            _synthetic_match(
                idx=10 + i,
                winner=PvpWinner.UNDETERMINED,
                termination=PvpTerminationReason.SIMULATION_FAILED,
                platform=plat,
            )
            for i in range(2)
        ]
    )
    v_mixed = aggregate_combat_verdict(mixed_matches, verdict_id="mixed")
    assert v_mixed.n_runs == 12
    assert v_mixed.valid_runs == 10
    assert v_mixed.invalid_runs == 2
    assert v_mixed.p1_rate == RateEstimate.from_counts(8, 10)
    assert v_mixed.p2_rate == RateEstimate.from_counts(0, 10)
    assert v_mixed.draw_rate == RateEstimate.from_counts(2, 10)
    assert v_mixed.p1_rate.rate == pytest.approx(0.8)
    assert v_mixed.draw_rate.rate == pytest.approx(0.2)
    assert v_mixed.difference.includes_zero is False
    assert v_mixed.difference.ci_low is not None and v_mixed.difference.ci_low > 0.0
    assert v_mixed.advantage is CombatAdvantage.P1
    assert v_mixed.advantage_label == COMBAT_ADVANTAGE_P1_LABEL
    assert any("무효 판(시뮬 오류) 2회" in lbl for lbl in v_mixed.labels)

    # Mirror: 0 P1 wins, 8 P2 wins, 2 draws -> P2 advantage
    p2_matches = (
        [_synthetic_match(idx=i, winner=PvpWinner.P2, p1_broken=1, platform=plat) for i in range(8)]
        + [
            _synthetic_match(
                idx=8 + i,
                winner=PvpWinner.DRAW,
                termination=PvpTerminationReason.DURATION_REACHED,
                platform=plat,
            )
            for i in range(2)
        ]
    )
    v_p2 = aggregate_combat_verdict(p2_matches, verdict_id="p2-dom")
    assert v_p2.advantage is CombatAdvantage.P2
    assert v_p2.advantage_label == COMBAT_ADVANTAGE_P2_LABEL
    assert v_p2.difference.ci_high is not None and v_p2.difference.ci_high < 0.0


def test_classify_match_outcome_honors_combat_rules_simultaneous_ko_and_timeout():
    """When `CombatRules` is passed, `classify_match_outcome` enforces CB-06a break legality & timeout rules."""
    plat = _host_platform()
    rules = CombatRules(
        joint_break=JointBreakRule(break_loss_threshold=1, require_opponent_contact=True),
        victory=VictoryRule(on_timeout=TimeoutPolicy.DRAW),
    )
    # Break WITHOUT recent opponent contact is ignored -> timeout -> DRAW
    non_contact_break = PvpBreakEvent(
        tick=100,
        sim_time_s=0.2,
        victim=PlayerSlot.P2,
        attacker=PlayerSlot.P1,
        joint_id="crest-weld",
        arena_joint_id="p2-crest-weld",
        child_body="p2-crest",
        load_n=12.0,
        threshold_n=5.0,
        recent_opponent_contact=False,
    )
    m = _synthetic_match(
        idx=0,
        winner=PvpWinner.P1,
        p2_broken=1,
        breaks=(non_contact_break,),
        platform=plat,
    )
    cm = classify_match_outcome(m, rules=rules)
    assert cm.outcome is CombatOutcomeKind.DRAW
    assert cm.decided_by == "timeout"
    assert cm.rules_hash == rules.rules_hash()


# --- 4. All-invalid test (CB-06d DoD: "전부 무효") -----------------------------------------------------------


def test_all_invalid_runs_report_undetermined_with_no_rates_ci_or_advantage():
    """CB-06d DoD(전부 무효): Every match ending in simulation error MUST yield '판정 불가',
    with no win rates, no CIs, no advantage, and invalid_runs disclosed on the verdict."""
    plat = _host_platform()
    p1 = _passive_block()
    p2 = _passive_block()

    def failing_runner(idx, p1_p, p2_p, cfg, sp1, sp2, vals):
        return _synthetic_match(
            idx=idx,
            winner=PvpWinner.UNDETERMINED,
            termination=PvpTerminationReason.SIMULATION_FAILED,
            platform=plat,
            p1_hash=project_hash(p1_p),
            p2_hash=project_hash(p2_p),
            timestep_s=0.002,
            duration_s=cfg.duration_s,
        )

    verdict = run_combat_verdict(
        p1,
        p2,
        verdict_id="all-failed",
        n_runs=5,
        seed=7,
        base_config=PvpMatchConfig(duration_s=0.5),
        match_runner=failing_runner,
    )
    assert verdict.n_runs == 5
    assert verdict.valid_runs == 0
    assert verdict.invalid_runs == 5
    assert verdict.status == COMBAT_VERDICT_UNDETERMINED_LABEL == "판정 불가"
    assert verdict.advantage is None
    assert verdict.advantage_label == COMBAT_VERDICT_UNDETERMINED_LABEL
    assert verdict.p1_rate.rate is None and verdict.p1_rate.ci_low is None and verdict.p1_rate.ci_high is None
    assert verdict.p2_rate.rate is None and verdict.p2_rate.ci_low is None and verdict.p2_rate.ci_high is None
    assert verdict.draw_rate.rate is None and verdict.draw_rate.ci_low is None and verdict.draw_rate.ci_high is None
    assert verdict.difference == WinRateDifference()
    assert any("판정 불가" in lbl for lbl in verdict.labels)
    assert any("무효 판(시뮬 오류) 5회" in lbl for lbl in verdict.labels)


# --- 5. All-draw real MuJoCo test (CB-06d DoD: "전부 무승부") ------------------------------------------------


def test_all_draw_passive_designs_short_duration_real_mujoco():
    """CB-06d DoD(전부 무승부): Two passive designs with no actuators and short time limit yield
    p1_win_rate == 0, p2_win_rate == 0, draw_rate == 1, and '우세 없음' in real MuJoCo."""
    p1 = _passive_block(planet="moon", crest_threshold_n=25.0)
    p2 = _passive_block(planet="moon", crest_threshold_n=25.0)

    cfg = PvpMatchConfig(
        duration_s=0.15,
        min_spawn_clearance_m=0.5,
        break_loss_threshold=1,
    )
    verdict = run_combat_verdict(
        p1,
        p2,
        verdict_id="all-draw-real",
        n_runs=4,
        seed=11,
        base_config=cfg,
    )
    assert verdict.status == "determined"
    assert verdict.valid_runs == 4
    assert verdict.invalid_runs == 0
    assert verdict.p1_wins == 0
    assert verdict.p2_wins == 0
    assert verdict.draws == 4
    assert verdict.p1_rate.rate == 0.0
    assert verdict.p2_rate.rate == 0.0
    assert verdict.draw_rate.rate == 1.0
    assert verdict.difference.diff == 0.0
    assert verdict.difference.includes_zero is True
    assert verdict.advantage is CombatAdvantage.NONE
    assert verdict.advantage_label == COMBAT_ADVANTAGE_NONE_LABEL == "우세 없음"
    assert "ground_friction" in verdict.sampled
    assert len(verdict.sampled_values["ground_friction"]) == 4


# --- 6. Mirror-symmetric real MuJoCo test (CB-06d DoD: "대칭") ----------------------------------------------


def test_mirror_symmetric_designs_diff_ci_includes_zero_real_mujoco():
    """CB-06d DoD(대칭): Identical designs placed in mirror symmetry MUST have a 95% difference CI
    that includes 0 (does NOT require each win rate to equal 50%)."""
    design = _rammer_sled(planet="moon", bumper_threshold_n=40.0, hull_density=450.0, schedule_on=True)
    cfg = PvpMatchConfig(
        duration_s=0.6,
        min_spawn_clearance_m=0.30,
        break_loss_threshold=1,
    )
    sp1 = SpawnTransform(dx=-0.45, dy=0.0, yaw_rad=0.0)
    sp2 = SpawnTransform(dx=0.45, dy=0.0, yaw_rad=math.pi)

    verdict = run_combat_verdict(
        design,
        design,
        verdict_id="mirror-sym",
        n_runs=4,
        seed=23,
        base_config=cfg,
        p1_spawn=sp1,
        p2_spawn=sp2,
    )
    assert verdict.status == "determined"
    assert verdict.valid_runs == 4
    assert verdict.difference.includes_zero is True
    assert verdict.difference.ci_low is not None and verdict.difference.ci_high is not None
    assert verdict.difference.ci_low <= 0.0 <= verdict.difference.ci_high
    assert verdict.advantage is CombatAdvantage.NONE
    assert verdict.advantage_label == COMBAT_ADVANTAGE_NONE_LABEL


# --- 7. Seed reproducibility & exact side-label swap symmetry (CB-06d DoD) ----------------------------------


def test_seed_reproducibility_and_exact_side_swap_symmetry_real_mujoco():
    """CB-06d DoD:
    - Re-running with the same seed reproduces the exact verdict (`compare_combat_verdicts -> MATCH`).
    - Swapping P1 <-> P2 with the same seed swaps `(p1_wins, p2_wins)` exactly and preserves `draws`.
    """
    strong_rammer = _rammer_sled(
        planet="moon",
        bumper_threshold_n=250.0,
        hull_density=500.0,
        schedule_on=True,
    )
    fragile_target = _passive_block(planet="moon", crest_threshold_n=4.0)
    cfg = PvpMatchConfig(
        duration_s=1.0,
        min_spawn_clearance_m=0.25,
        break_loss_threshold=1,
    )
    sp_left = SpawnTransform(dx=-0.45, dy=0.0, yaw_rad=0.0)
    sp_right = SpawnTransform(dx=0.45, dy=0.0, yaw_rad=math.pi)

    v_ab_1 = run_combat_verdict(
        strong_rammer,
        fragile_target,
        verdict_id="ab-run",
        n_runs=4,
        seed=42,
        base_config=cfg,
        p1_spawn=sp_left,
        p2_spawn=sp_right,
    )
    v_ab_2 = run_combat_verdict(
        strong_rammer,
        fragile_target,
        verdict_id="ab-run-repeat",
        n_runs=4,
        seed=42,
        base_config=cfg,
        p1_spawn=sp_left,
        p2_spawn=sp_right,
    )
    # Exact seed reproduction
    cmp_same = compare_combat_verdicts(v_ab_1, v_ab_2)
    assert cmp_same.status is CombatVerdictComparison.MATCH
    assert cmp_same.differs == ()
    assert v_ab_1.p1_wins == 4
    assert v_ab_1.p2_wins == 0
    assert v_ab_1.draws == 0
    assert v_ab_1.advantage is CombatAdvantage.P1

    # Swap sides (B as P1 on left, A as P2 on right, same seed & mirror spawns)
    v_ba = run_combat_verdict(
        fragile_target,
        strong_rammer,
        verdict_id="ba-run",
        n_runs=4,
        seed=42,
        base_config=cfg,
        p1_spawn=sp_left,
        p2_spawn=sp_right,
    )
    assert v_ba.p1_wins == v_ab_1.p2_wins == 0
    assert v_ba.p2_wins == v_ab_1.p1_wins == 4
    assert v_ba.draws == v_ab_1.draws == 0
    assert v_ba.advantage is CombatAdvantage.P2
    assert v_ba.difference.diff == pytest.approx(-v_ab_1.difference.diff)
    assert v_ba.difference.ci_low == pytest.approx(-v_ab_1.difference.ci_high, abs=1e-11)
    assert v_ba.difference.ci_high == pytest.approx(-v_ab_1.difference.ci_low, abs=1e-11)


def test_side_swap_symmetry_with_mixed_outcomes_and_bound_assumptions():
    """Even when mixed wins/losses/draws occur across samples with bound per-side assumptions,
    swapping P1 and P2 with the same seed swaps p1_wins <-> p2_wins identically and keeps draws equal."""
    plat = _host_platform()
    p1_assump = [
        {
            "key": "hull_density_a",
            "label": "A 선체 밀도",
            "value": _q(450.0, "kg/m^3"),
            "confidence": "med",
            "distribution": {"kind": "uniform", "low": 300.0, "high": 600.0, "badge": "declared", "source": SRC},
            "binding": {"kind": "material_property", "material": "sled-hull", "property": "density"},
        }
    ]
    p2_assump = [
        {
            "key": "base_density_b",
            "label": "B 기저 밀도",
            "value": _q(500.0, "kg/m^3"),
            "confidence": "med",
            "distribution": {"kind": "uniform", "low": 350.0, "high": 650.0, "badge": "declared", "source": SRC},
            "binding": {"kind": "material_property", "material": "target-base", "property": "density"},
        }
    ]
    design_a = _rammer_sled(assumptions=p1_assump)
    design_b = _passive_block(assumptions=p2_assump)

    # Symmetric deterministic physics model of the two densities + ground_friction
    def symmetric_runner(idx, p1_p, p2_p, cfg, sp1, sp2, vals):
        d1 = p1_p.design.materials[0].density.value
        d2 = p2_p.design.materials[0].density.value
        gf = cfg.ground_friction or 0.5
        margin = (d1 - d2) * (1.0 - 0.3 * gf)
        if margin > 35.0:
            w = PvpWinner.P1
        elif margin < -35.0:
            w = PvpWinner.P2
        else:
            w = PvpWinner.DRAW
        return _synthetic_match(
            idx=idx,
            winner=w,
            termination=PvpTerminationReason.DURATION_REACHED if w is PvpWinner.DRAW else PvpTerminationReason.BREAK_THRESHOLD_REACHED,
            platform=plat,
            p1_hash=project_hash(p1_p),
            p2_hash=project_hash(p2_p),
            duration_s=cfg.duration_s,
        )

    v_ab = run_combat_verdict(design_a, design_b, n_runs=20, seed=101, match_runner=symmetric_runner)
    v_ba = run_combat_verdict(design_b, design_a, n_runs=20, seed=101, match_runner=symmetric_runner)
    assert v_ab.p1_wins + v_ab.p2_wins + v_ab.draws == 20
    assert v_ab.p1_wins > 0 and v_ab.p2_wins > 0 and v_ab.draws > 0
    assert v_ba.p1_wins == v_ab.p2_wins
    assert v_ba.p2_wins == v_ab.p1_wins
    assert v_ba.draws == v_ab.draws


# --- 8. OAT sensitivity ("판정을 뒤집는 가정 1위") ----------------------------------------------------------


def test_oat_sensitivity_ranks_assumptions_and_identifies_dominant_flip_assumption():
    """CB-06d DoD: OAT sensitivity pins each applied random assumption to q05/q95 under common random numbers,
    ranks by |diff_q95 - diff_q05|, and reports `dominant_flip_assumption` when advantage flips."""
    plat = _host_platform()
    bound_density = {
        "key": "hull_density",
        "label": "선체 밀도",
        "value": _q(450.0, "kg/m^3"),
        "confidence": "med",
        "distribution": {"kind": "uniform", "low": 200.0, "high": 700.0, "badge": "declared", "source": SRC},
        "binding": {"kind": "material_property", "material": "sled-hull", "property": "density"},
    }
    unbound_note = {
        "key": "unbound_wind",
        "label": "미연결 풍속",
        "value": _q(5.0, "m/s"),
        "confidence": "low",
        "distribution": {"kind": "uniform", "low": 0.0, "high": 10.0, "badge": "declared", "source": SRC},
    }
    p1 = _rammer_sled(assumptions=[bound_density, unbound_note])
    p2 = _passive_block()

    # Sensitivity-responsive deterministic runner:
    # - High hull_density (> 500) -> P1 wins decisively
    # - Low hull_density (< 350) -> P2 wins decisively
    # - ground_friction has tiny secondary effect
    def sensitivity_runner(idx, p1_p, p2_p, cfg, sp1, sp2, vals):
        dens = p1_p.design.materials[0].density.value
        gf = cfg.ground_friction or 0.5
        score = (dens - 430.0) - 20.0 * (gf - 0.6)
        if score > 30.0:
            w = PvpWinner.P1
        elif score < -30.0:
            w = PvpWinner.P2
        else:
            w = PvpWinner.DRAW
        return _synthetic_match(
            idx=idx,
            winner=w,
            termination=PvpTerminationReason.DURATION_REACHED if w is PvpWinner.DRAW else PvpTerminationReason.BREAK_THRESHOLD_REACHED,
            platform=plat,
            p1_hash=project_hash(p1_p),
            p2_hash=project_hash(p2_p),
            duration_s=cfg.duration_s,
        )

    verdict = run_combat_verdict(
        p1,
        p2,
        verdict_id="oat-test",
        n_runs=16,
        seed=17,
        compute_sensitivity=True,
        match_runner=sensitivity_runner,
    )
    assert verdict.sensitivity is not None
    assert "p1:hull_density" in verdict.sampled
    assert "ground_friction" in verdict.sampled
    assert "p1:unbound_wind" in verdict.not_applied
    assert verdict.sensitivity.not_applied == verdict.not_applied

    # Rank 1 MUST be p1:hull_density and it MUST flip advantage between q05 and q95
    assert len(verdict.sensitivity.rows) == len(verdict.sampled)
    top = verdict.sensitivity.rows[0]
    assert top.rank == 1
    assert top.assumption_key == "p1:hull_density"
    assert top.flips_verdict is True
    assert top.low.advantage is CombatAdvantage.P2
    assert top.high.advantage is CombatAdvantage.P1
    assert top.effect is not None and top.effect > 1.0
    assert verdict.dominant_flip_assumption == "p1:hull_density"
    assert verdict.sensitivity.dominant_flip_assumption == "p1:hull_density"


# --- 9. Platform-tagged comparison (engine.md 5.4 H1/H2/H5) -------------------------------------------------


def test_platform_tagged_comparison_refuses_cross_platform_and_request_mismatch():
    """H1/H2/H5: Verdicts from different PlatformTags or different requests are NOT_COMPARABLE;
    identical platform + request with differing outcomes is MISMATCH; mixed platforms fail aggregation."""
    plat_a = _host_platform()
    plat_b = plat_a.model_copy(
        update={"os": plat_a.os.model_copy(update={"kernel_release": "9.9.9-other"})}
    )

    m_a = [_synthetic_match(idx=i, winner=PvpWinner.P1, p2_broken=1, platform=plat_a) for i in range(4)]
    m_b = [_synthetic_match(idx=i, winner=PvpWinner.P1, p2_broken=1, platform=plat_b) for i in range(4)]

    # Mixing PlatformTags in one series MUST raise CombatVerdictError
    with pytest.raises(CombatVerdictError, match="H2/H5"):
        aggregate_combat_verdict([m_a[0], m_b[1]])

    v_a = aggregate_combat_verdict(m_a, verdict_id="va", seed=5)
    v_a_dup = aggregate_combat_verdict(m_a, verdict_id="va-dup", seed=5)
    v_b = aggregate_combat_verdict(m_b, verdict_id="vb", seed=5)
    v_diff_seed = aggregate_combat_verdict(m_a, verdict_id="va-seed", seed=6)

    assert compare_combat_verdicts(v_a, v_a_dup).status is CombatVerdictComparison.MATCH

    cmp_plat = compare_combat_verdicts(v_a, v_b)
    assert cmp_plat.status is CombatVerdictComparison.NOT_COMPARABLE
    assert cmp_plat.differs == ("platform",)

    cmp_seed = compare_combat_verdicts(v_a, v_diff_seed)
    assert cmp_seed.status is CombatVerdictComparison.NOT_COMPARABLE
    assert cmp_seed.differs == ("seed",)

    # Same request & same platform, different outcomes -> MISMATCH
    m_alt = [_synthetic_match(idx=i, winner=PvpWinner.P2, p1_broken=1, platform=plat_a) for i in range(4)]
    v_alt = aggregate_combat_verdict(m_alt, verdict_id="v-alt", seed=5)
    cmp_mismatch = compare_combat_verdicts(v_a, v_alt)
    assert cmp_mismatch.status is CombatVerdictComparison.MISMATCH
    assert "p1_wins" in cmp_mismatch.differs and "p2_wins" in cmp_mismatch.differs


def test_derive_seed_matches_kinetra_judge_convention():
    """`derive_seed` stays deterministic and matches the SHA-256 prefix contract."""
    s1 = derive_seed(42, "assumption", "ground_friction")
    s2 = derive_seed(42, "assumption", "ground_friction")
    s3 = derive_seed(42, "assumption", "other_key")
    assert s1 == s2
    assert s1 != s3
    assert 0 <= s1 < 2**32
