"""CB-11 (#340): Combat tournament bracket, server re-simulation, and Wilson-CI leaderboard tests.

    uv run pytest packages/engine/tests/test_tournament.py -q

Safety line: Game-level kinetic/ramming/structural-break combat ONLY. No explosives, no propellant
chemistry, no warheads/fuzes, no real weapon guidance.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from pathlib import Path

import mujoco
import pytest
from gltf_samples import catalog_material, library_part
from pydantic import ValidationError

from kinetra_core import (
    PlatformTag,
    Project,
    TrajectoryEvidence,
    check_placement,
    project_hash,
)
from kinetra_engine.leaderboard import (
    CROSS_PLATFORM_COMPARISON_LABEL,
    TOURNAMENT_RESIM_LABEL,
    TOURNAMENT_VERDICT_LABEL,
    BracketSection,
    MatchDecidedBy,
    MatchDef,
    MatchStatus,
    RankingMode,
    ReferencePlatformError,
    ReferencePlatformSpec,
    SeedingPolicy,
    TournamentBracket,
    TournamentEntrant,
    TournamentError,
    TournamentSnapshot,
    VerificationStatus,
    seed_entrants,
    verify_verdict_pair,
    wilson_ci,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PlayerSlot,
    PvpBreakEvent,
    PvpMatchConfig,
    PvpMatchResult,
    PvpPlayerStats,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
)
from kinetra_engine.pvp.rules import CombatRules, JointBreakRule, TimeoutPolicy, VictoryRule
from kinetra_engine.pvp.verdict import CombatVerdictComparison
from kinetra_engine.run.platform_tag import platform_tag

SRC = {"ref": "CB-11 tournament test fixture: value chosen by test", "locator": "test_tournament.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S = math.sqrt(0.5)
EXHAUST_AFT = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FACE_PLUS_X = {"x": 0.0, "y": S, "z": 0.0, "w": S}
FACE_MINUS_X = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FLIP_X = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}
MZ = 0.04729059031466532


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
            "assumptions": {"assumptions": []},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def _passive_block(
    *,
    planet: str = "moon",
    crest_threshold_n: float = 5.0,
    base_density: float = 500.0,
    friction: float = 0.05,
) -> Project:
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
            "assumptions": {"assumptions": []},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def _host_platform() -> PlatformTag:
    model = mujoco.MjModel.from_xml_string("<mujoco><worldbody/></mujoco>")
    return platform_tag(model)


def _host_ref_spec() -> ReferencePlatformSpec:
    return ReferencePlatformSpec.from_platform_tag(_host_platform(), pin_cpu_model=True, require_image_digest=False)


def _match_def(
    *,
    planet: str = "moon",
    n_runs: int = 3,
    duration_s: float = 1.0,
    base_seed: int = 42,
    spawn_distance_m: float | None = None,
) -> MatchDef:
    rules = CombatRules(
        rules_id="cb11-kinetic-cup",
        name="CB-11 Kinetic Cup",
        joint_break=JointBreakRule(require_opponent_contact=False, break_loss_threshold=1),
        victory=VictoryRule(max_duration_s=5.0, on_timeout=TimeoutPolicy.DRAW),
    )
    return MatchDef(
        match_def_id="cb11-lunar-arena",
        title="CB-11 Lunar Kinetic Cup",
        planet=planet,
        rules=rules,
        duration_s=duration_s,
        n_runs=n_runs,
        base_seed=base_seed,
        spawn_distance_m=spawn_distance_m,
    )


def _make_synthetic_runner(
    power_by_hash: Mapping[str, float],
    *,
    platform: PlatformTag | None = None,
    override_outcomes: Mapping[tuple[str, str], list[PvpWinner]] | None = None,
    tamper_replay: bool = False,
):
    """Deterministic `MatchRunner` hook for fast topology/ranking/reset/verification tests."""
    plat = platform or _host_platform()
    overrides = override_outcomes or {}

    def _runner(
        sample_index: int,
        p1_proj: Project,
        p2_proj: Project,
        config: PvpMatchConfig,
        p1_spawn: SpawnTransform | None,
        p2_spawn: SpawnTransform | None,
        sample_values: Mapping[str, float],
    ) -> PvpMatchResult:
        _ = p1_spawn, p2_spawn, sample_values
        h1 = project_hash(p1_proj)
        h2 = project_hash(p2_proj)

        if (h1, h2) in overrides:
            seq = overrides[(h1, h2)]
            winner = seq[sample_index % len(seq)]
        else:
            p1_pow = power_by_hash[h1]
            p2_pow = power_by_hash[h2]
            if p1_pow > p2_pow:
                winner = PvpWinner.P1
            elif p2_pow > p1_pow:
                winner = PvpWinner.P2
            else:
                winner = PvpWinner.DRAW

        ts = config.timestep_s or 0.002
        breaks: tuple[PvpBreakEvent, ...] = ()
        if winner is PvpWinner.UNDETERMINED:
            term = PvpTerminationReason.SIMULATION_FAILED
            p1_broken, p2_broken = 0, 0
            traj = None
        elif winner is PvpWinner.P1:
            term = PvpTerminationReason.BREAK_THRESHOLD_REACHED
            p1_broken, p2_broken = 0, 1
            breaks = (
                PvpBreakEvent(
                    tick=10,
                    sim_time_s=10 * ts,
                    victim=PlayerSlot.P2,
                    attacker=PlayerSlot.P1,
                    joint_id="crest-weld",
                    arena_joint_id="p2__crest-weld",
                    child_body="p2__crest",
                    load_n=100.0,
                    threshold_n=10.0,
                    recent_opponent_contact=True,
                ),
            )
            traj = TrajectoryEvidence(hash="sha256:" + f"{sample_index + 1:064x}", platform=plat)
        elif winner is PvpWinner.P2:
            term = PvpTerminationReason.BREAK_THRESHOLD_REACHED
            p1_broken, p2_broken = 1, 0
            breaks = (
                PvpBreakEvent(
                    tick=10,
                    sim_time_s=10 * ts,
                    victim=PlayerSlot.P1,
                    attacker=PlayerSlot.P2,
                    joint_id="crest-weld",
                    arena_joint_id="p1__crest-weld",
                    child_body="p1__crest",
                    load_n=100.0,
                    threshold_n=10.0,
                    recent_opponent_contact=True,
                ),
            )
            traj = TrajectoryEvidence(hash="sha256:" + f"{sample_index + 1:064x}", platform=plat)
        else:
            term = PvpTerminationReason.DURATION_REACHED
            p1_broken, p2_broken = 0, 0
            traj = TrajectoryEvidence(hash="sha256:" + f"{sample_index + 1:064x}", platform=plat)

        replay_seed = (config.seed + sample_index + (99999 if tamper_replay else 0)) & ((1 << 64) - 1)
        replay_hash = f"sha256:{replay_seed:064x}"
        return PvpMatchResult(
            match_id=config.match_id,
            planet=p1_proj.world.planet,
            seed=config.seed,
            timestep_s=ts,
            last_tick=0 if term is PvpTerminationReason.SIMULATION_FAILED else int(round(config.duration_s / ts)),
            duration_simulated_s=0.0 if term is PvpTerminationReason.SIMULATION_FAILED else config.duration_s,
            termination=term,
            winner=winner,
            p1=PvpPlayerStats(
                player=PlayerSlot.P1,
                project_hash=h1,
                spawn=SpawnTransform(dx=-0.5, dy=0.0, yaw_rad=0.0),
                initial_breakable_joints=1,
                broken_joints=p1_broken,
                intact_breakable_joints=1 - p1_broken,
                breaks_inflicted=p2_broken,
                control_count=0,
            ),
            p2=PvpPlayerStats(
                player=PlayerSlot.P2,
                project_hash=h2,
                spawn=SpawnTransform(dx=0.5, dy=0.0, yaw_rad=math.pi),
                initial_breakable_joints=1,
                broken_joints=p2_broken,
                intact_breakable_joints=1 - p2_broken,
                breaks_inflicted=p1_broken,
                control_count=0,
            ),
            breaks=breaks,
            contacts={"first_contact_tick": None, "contact_ticks": 0, "contact_pairs": ()},
            spawn_clearance_m=0.5,
            platform=plat,
            trajectory=traj,
            replay_hash=replay_hash,
            labels=(GAME_PHYSICS_SAFETY_LABEL,),
        )

    return _runner


def _distinct_entrants(count: int, *, planet: str = "moon") -> tuple[list[TournamentEntrant], dict[str, float]]:
    entrants: list[TournamentEntrant] = []
    power: dict[str, float] = {}
    for i in range(count):
        proj = _passive_block(planet=planet, crest_threshold_n=10.0 + i * 5.0, base_density=400.0 + i * 25.0)
        ent = TournamentEntrant(
            entrant_id=f"bot-{i + 1}",
            submitter=f"team-{i + 1}",
            design_name=f"Design #{i + 1}",
            project=proj,
            seed_rank=i + 1,
            prior_win_rate=(count - i) / (count + 1),
            prior_ci_low=(count - i) / (count + 2),
        )
        entrants.append(ent)
        # Seed 1 is strongest, seed N is weakest by default
        power[ent.definition_hash] = float(count - i)
    return entrants, power


# --- 1. MatchDef & Seeding Validation Tests ------------------------------------------------------------------


def test_match_def_rejects_single_run_and_excess_duration() -> None:
    with pytest.raises(ValidationError):
        _match_def(n_runs=1)  # V1: n_runs >= 2 required

    with pytest.raises(ValidationError):
        _match_def(duration_s=10.0)  # exceeds rules.victory.max_duration_s = 5.0


def test_seeding_policies_and_validation() -> None:
    entrants, _ = _distinct_entrants(4)

    # Explicit seed_rank ordering
    shuffled = [entrants[2], entrants[0], entrants[3], entrants[1]]
    seeded = seed_entrants(shuffled, planet="moon", policy=SeedingPolicy.EXPLICIT)
    assert [meta.entrant_id for meta, _ in seeded] == ["bot-1", "bot-2", "bot-3", "bot-4"]
    assert [meta.seed for meta, _ in seeded] == [1, 2, 3, 4]

    # Prior win-rate descending
    seeded_wr = seed_entrants(shuffled, planet="moon", policy=SeedingPolicy.PRIOR_WIN_RATE)
    assert [meta.entrant_id for meta, _ in seeded_wr] == ["bot-1", "bot-2", "bot-3", "bot-4"]

    # Entrant ID lexicographic
    seeded_id = seed_entrants(list(reversed(entrants)), planet="moon", policy=SeedingPolicy.ENTRANT_ID)
    assert [meta.entrant_id for meta, _ in seeded_id] == ["bot-1", "bot-2", "bot-3", "bot-4"]

    # Fewer than 2 entrants rejected
    with pytest.raises(TournamentError, match="at least 2 entrants"):
        seed_entrants([entrants[0]], planet="moon")

    # Duplicate entrant_id rejected
    with pytest.raises(TournamentError, match="duplicate entrant_id"):
        seed_entrants([entrants[0], entrants[0]], planet="moon")

    # Planet mismatch rejected
    earth_ent = entrants[0].model_copy(update={"entrant_id": "earth-bot", "project": _passive_block(planet="earth")})
    with pytest.raises(TournamentError, match="does not match MatchDef planet"):
        seed_entrants([entrants[0], earth_ent], planet="moon")


# --- 2. Double-Elimination Topology, BYEs, Scheduling & Grand-Final Reset -----------------------------------


def test_double_elimination_4_entrants_upper_champion_skips_reset() -> None:
    entrants, power = _distinct_entrants(4)
    mdef = _match_def(n_runs=6)
    bracket = TournamentBracket(
        tournament_id="cup-4",
        match_def=mdef,
        entrants=entrants,
        reference_platform=_host_ref_spec(),
        match_runner=_make_synthetic_runner(power),
    )

    # Folded seeding for 4 entrants: UB-R1-M1 = (1 vs 4), UB-R1-M2 = (2 vs 3)
    r1 = bracket.pending_matches()
    assert [m.match_id for m in r1] == ["UB-R1-M1", "UB-R1-M2"]
    assert (r1[0].p1_entrant_id, r1[0].p2_entrant_id) == ("bot-1", "bot-4")
    assert (r1[1].p1_entrant_id, r1[1].p2_entrant_id) == ("bot-2", "bot-3")

    # schedule_matches respects max_count
    assert len(bracket.schedule_matches(max_count=1)) == 1
    assert bracket.next_match().match_id == "UB-R1-M1"  # type: ignore[union-attr]

    lb = bracket.run_all()
    assert bracket.is_complete
    assert bracket.champion_id == "bot-1"
    assert lb.champion_id == "bot-1"

    # Grand Final 1 won by undefeated upper-bracket finalist -> GF-2 is SKIPPED
    assert bracket.get_match("GF-1").status is MatchStatus.COMPLETED
    assert bracket.get_match("GF-1").winner_id == "bot-1"
    assert bracket.get_match("GF-2").status is MatchStatus.SKIPPED

    # Double-elimination placements: 1st bot-1, 2nd bot-2, 3rd bot-3, 4th bot-4
    placement_map = {s.entrant_id: s.placement for s in lb.standings}
    assert placement_map == {"bot-1": 1, "bot-2": 2, "bot-3": 3, "bot-4": 4}

    # Every entrant except champion is eliminated after 2 losses
    for s in lb.standings:
        if s.entrant_id == "bot-1":
            assert not s.eliminated
            assert s.series_lost == 0
        else:
            assert s.eliminated
            assert s.series_lost == 2


def test_double_elimination_grand_final_reset_when_lower_champion_wins_gf1() -> None:
    entrants, power = _distinct_entrants(4)
    h1 = entrants[0].definition_hash
    h2 = entrants[1].definition_hash
    mdef = _match_def(n_runs=6)

    # First encounter (UB-R2-M1): bot-1 beats bot-2.
    # In GF-1 (bot-1 vs bot-2): bot-2 wins -> triggers GF-2 reset!
    # In GF-2 (bot-1 vs bot-2): bot-2 wins again -> bot-2 becomes champion!
    call_counts = {"1v2": 0}
    base_runner = _make_synthetic_runner(power)
    gf_override = _make_synthetic_runner(power, override_outcomes={(h1, h2): [PvpWinner.P2]})

    def _reset_runner(sample_index, p1_proj, p2_proj, config, p1_spawn, p2_spawn, sample_values):
        hp1, hp2 = project_hash(p1_proj), project_hash(p2_proj)
        if hp1 == h1 and hp2 == h2 and ("-GF-1-" in config.match_id or "-GF-2-" in config.match_id):
            if sample_index == 0:
                call_counts["1v2"] += 1
            return gf_override(sample_index, p1_proj, p2_proj, config, p1_spawn, p2_spawn, sample_values)
        return base_runner(sample_index, p1_proj, p2_proj, config, p1_spawn, p2_spawn, sample_values)

    bracket = TournamentBracket(
        tournament_id="cup-reset",
        match_def=mdef,
        entrants=entrants,
        reference_platform=_host_ref_spec(),
        match_runner=_reset_runner,
    )

    # Step manually until GF-1 completes, verifying GF-2 becomes READY
    while bracket.get_match("GF-1").status is not MatchStatus.COMPLETED:
        nxt = bracket.next_match()
        assert nxt is not None
        bracket.run_match(nxt.match_id)

    assert not bracket.is_complete
    gf2 = bracket.get_match("GF-2")
    assert gf2.status is MatchStatus.READY
    assert gf2.p1_entrant_id == "bot-1"
    assert gf2.p2_entrant_id == "bot-2"

    bracket.run_match("GF-2")
    assert bracket.is_complete
    assert bracket.champion_id == "bot-2"
    lb = bracket.leaderboard()
    placement_map = {s.entrant_id: s.placement for s in lb.standings}
    assert placement_map["bot-2"] == 1
    assert placement_map["bot-1"] == 2
    assert call_counts["1v2"] == 2


@pytest.mark.parametrize("n_entrants", [2, 3, 5, 6, 8])
def test_double_elimination_various_entrant_counts_with_byes(n_entrants: int) -> None:
    entrants, power = _distinct_entrants(n_entrants)
    mdef = _match_def(n_runs=4)
    bracket = TournamentBracket(
        tournament_id=f"cup-{n_entrants}",
        match_def=mdef,
        entrants=entrants,
        reference_platform=_host_ref_spec(),
        match_runner=_make_synthetic_runner(power),
    )

    lb = bracket.run_all()
    assert bracket.is_complete
    assert bracket.champion_id == "bot-1"
    assert bracket.pending_matches() == ()

    # Exactly 1 undefeated champion, and every other entrant eliminated exactly once
    eliminated = [s for s in lb.standings if s.eliminated]
    assert len(eliminated) == n_entrants - 1
    placements = sorted(s.placement for s in lb.standings if s.placement is not None)
    assert placements == list(range(1, n_entrants + 1))

    # No match ever remains WAITING or READY once complete
    for m in bracket.matches():
        assert m.status in (MatchStatus.COMPLETED, MatchStatus.BYE, MatchStatus.SKIPPED)


# --- 3. Wilson CI Ranking, Tie-Breaking & V1 Honesty Tests ---------------------------------------------------


def test_wilson_ci_leaderboard_ranking_overlap_and_separation() -> None:
    entrants, power = _distinct_entrants(4)
    h1, h2, h3, h4 = [e.definition_hash for e in entrants]

    # Configure deterministic per-matchup run outcomes across 10 runs so:
    # - bot-1 dominates (10/10 vs bot-4, 9/10 vs bot-2 twice -> 28/30 = 93.3%)
    # - bot-2 wins 7/10 vs bot-3 (twice) and 1/10 vs bot-1 (twice) -> 16/40 = 40.0%
    # - bot-3 wins 6/10 vs bot-4 and 3/10 vs bot-2 (twice) -> 12/30 = 40.0%
    # - bot-4 wins 0/10 vs bot-1 and 4/10 vs bot-3 -> 4/20 = 20.0%
    overrides = {
        (h1, h4): [PvpWinner.P1] * 10,
        (h2, h3): [PvpWinner.P1] * 7 + [PvpWinner.P2] * 3,
        (h1, h2): [PvpWinner.P1] * 9 + [PvpWinner.P2] * 1,
        (h4, h3): [PvpWinner.P2] * 6 + [PvpWinner.P1] * 4,
        (h3, h4): [PvpWinner.P1] * 6 + [PvpWinner.P2] * 4,
        (h3, h2): [PvpWinner.P2] * 7 + [PvpWinner.P1] * 3,
    }
    mdef = _match_def(n_runs=10)
    bracket = TournamentBracket(
        tournament_id="cup-wilson",
        match_def=mdef,
        entrants=entrants,
        reference_platform=_host_ref_spec(),
        match_runner=_make_synthetic_runner(power, override_outcomes=overrides),
    )
    lb_p = bracket.run_all()
    lb_lo = bracket.leaderboard(mode=RankingMode.WILSON_LOWER_BOUND)

    # Mandatory V1 / H1–H5 / safety labels attached
    assert GAME_PHYSICS_SAFETY_LABEL in lb_p.labels
    assert TOURNAMENT_VERDICT_LABEL in lb_p.labels

    # Exact Wilson CI check on every entrant standing
    for s in lb_p.standings:
        assert s.valid_runs == s.run_wins + s.run_losses + s.run_draws
        assert s.valid_runs > 0
        expected_wr = s.run_wins / s.valid_runs
        expected_lo, expected_hi = wilson_ci(s.run_wins, s.valid_runs)
        assert s.win_rate == pytest.approx(expected_wr)
        assert s.ci_low == pytest.approx(expected_lo)
        assert s.ci_high == pytest.approx(expected_hi)

    # Leader (bot-1) has highest win_rate and is statistically separated from weaker entrants
    assert lb_p.standings[0].entrant_id == "bot-1"
    assert lb_p.standings[0].rank == 1
    assert lb_p.standings[0].ci_overlaps_above is False
    assert lb_p.standings[-1].entrant_id == "bot-4"
    assert lb_p.standings[-1].statistically_separated_from_leader is True
    # bot-2 (16/40) and bot-3 (12/30) both have 0.40 win rate -> overlapping CIs, tie-broken by narrower/higher ci_low
    assert lb_p.standings[1].entrant_id == "bot-2"
    assert lb_p.standings[2].entrant_id == "bot-3"
    assert lb_p.standings[2].ci_overlaps_above is True

    # Lower-bound ranking mode orders deterministically by ci_low descending
    ci_lows = [s.ci_low for s in lb_lo.standings]
    assert ci_lows == sorted(ci_lows, reverse=True)


def test_all_draw_match_resolves_deterministically_by_seed_tiebreak() -> None:
    entrants, power = _distinct_entrants(2)
    h1, h2 = entrants[0].definition_hash, entrants[1].definition_hash
    mdef = _match_def(n_runs=4)
    bracket = TournamentBracket(
        tournament_id="cup-draws",
        match_def=mdef,
        entrants=entrants,
        reference_platform=_host_ref_spec(),
        match_runner=_make_synthetic_runner(power, override_outcomes={(h1, h2): [PvpWinner.DRAW]}),
    )

    m1 = bracket.run_match("UB-R1-M1")
    assert m1.winner_id == "bot-1"
    assert m1.decided_by is MatchDecidedBy.SEED_TIEBREAK
    assert m1.verdict is not None
    assert m1.verdict.draws == 4
    assert m1.verdict.advantage_label == "우세 없음"


# --- 4. Real MuJoCo Server Re-simulation & 100% Platform-Tagged Verification (A0-05 / H1–H5) -----------------


def test_real_mujoco_tournament_and_100pct_same_platform_resim_match(tmp_path: Path) -> None:
    """End-to-end real MuJoCo `PvpArenaSession` 3-entrant double-elimination tournament + 100% re-sim check."""
    heavy_rammer = _rammer_sled(planet="moon", bumper_threshold_n=220.0, hull_density=550.0, schedule_on=True)
    light_rammer = _rammer_sled(planet="moon", bumper_threshold_n=12.0, hull_density=350.0, schedule_on=True)
    passive_target = _passive_block(planet="moon", crest_threshold_n=5.0, base_density=450.0)

    entrants = [
        TournamentEntrant(
            entrant_id="heavy-rammer",
            submitter="alice",
            design_name="Heavy Sled",
            project=heavy_rammer,
            seed_rank=1,
        ),
        TournamentEntrant(
            entrant_id="light-rammer",
            submitter="bob",
            design_name="Light Sled",
            project=light_rammer,
            seed_rank=2,
        ),
        TournamentEntrant(
            entrant_id="passive-target",
            submitter="carol",
            design_name="Passive Block",
            project=passive_target,
            seed_rank=3,
        ),
    ]

    mdef = _match_def(planet="moon", n_runs=2, duration_s=0.9, base_seed=17, spawn_distance_m=None)
    bracket = TournamentBracket(
        tournament_id="lunar-real-cup",
        match_def=mdef,
        entrants=entrants,
        reference_platform=_host_ref_spec(),
    )

    lb = bracket.run_all()
    assert bracket.is_complete
    assert bracket.platform is not None
    assert lb.platform == bracket.platform
    # Heavy rammer with strong 220 N bumper beats fragile 12 N rammer and passive 5 N target
    assert lb.champion_id == "heavy-rammer"
    assert lb.standings[0].entrant_id == "heavy-rammer"
    assert lb.standings[0].win_rate is not None and lb.standings[0].win_rate > 0.0

    # Re-simulate EVERY completed match on the same host -> 100% bit-for-bit reproduction (A0-05)
    report = bracket.verify_all_resimulations(enforce_reference_platform=True)
    assert report.checked_matches >= 3
    assert report.mismatched_matches == 0
    assert report.cross_platform_matches == 0
    assert report.matched_matches == report.checked_matches
    assert report.match_rate_same_platform == 1.0
    assert report.all_same_platform_matched is True
    assert TOURNAMENT_RESIM_LABEL in report.labels
    for res in report.results:
        assert res.status is VerificationStatus.VERIFIED_MATCH
        assert res.label_ko == "일치"
        assert res.comparison is CombatVerdictComparison.MATCH
        assert res.replay_hashes_match is True
        assert res.platform_differs == ()

    # Snapshot persistence round-trip
    out_file = tmp_path / "tournament_snapshot.json"
    bracket.save(out_file)
    loaded = TournamentBracket.load_snapshot(out_file)
    assert isinstance(loaded, TournamentSnapshot)
    assert loaded == bracket.snapshot()


def test_h3_reference_platform_gate_refuses_non_reference_host() -> None:
    entrants, power = _distinct_entrants(2)
    host = _host_platform()
    wrong_ref = ReferencePlatformSpec(
        os_kind="darwin" if host.os.kind == "linux" else "linux",
        cpu_architecture="arm64" if host.cpu.architecture == "x86_64" else "x86_64",
        require_image_digest=False,
    )
    bracket = TournamentBracket(
        tournament_id="cup-h3-gate",
        match_def=_match_def(n_runs=2),
        entrants=entrants,
        reference_platform=wrong_ref,
        match_runner=_make_synthetic_runner(power, platform=host),
    )

    with pytest.raises(ReferencePlatformError) as exc_info:
        bracket.run_match("UB-R1-M1")
    assert "os" in exc_info.value.mismatched_components
    assert "cpu" in exc_info.value.mismatched_components
    # Failed H3 check must NOT advance or mark the match completed
    assert bracket.get_match("UB-R1-M1").status is MatchStatus.READY


def test_cross_platform_and_mismatch_verification_honesty() -> None:
    entrants, power = _distinct_entrants(2)
    host = _host_platform()
    other_platform = host.model_copy(
        update={"os": host.os.model_copy(update={"kind": "darwin" if host.os.kind == "linux" else "linux"})}
    )

    bracket = TournamentBracket(
        tournament_id="cup-verify-modes",
        match_def=_match_def(n_runs=3),
        entrants=entrants,
        reference_platform=_host_ref_spec(),
        match_runner=_make_synthetic_runner(power, platform=host),
    )
    bracket.run_match("UB-R1-M1")

    # 1. Cross-platform re-sim -> strictly "비교" (CROSS_PLATFORM_COMPARISON) and NOT_COMPARABLE (H2/H4/H5)
    cross_res = bracket.verify_match_resimulation(
        "UB-R1-M1",
        match_runner=_make_synthetic_runner(power, platform=other_platform),
    )
    assert cross_res.status is VerificationStatus.CROSS_PLATFORM_COMPARISON
    assert cross_res.label_ko == "비교"
    assert cross_res.comparison is CombatVerdictComparison.NOT_COMPARABLE
    assert cross_res.platform_differs == ("os",)
    assert cross_res.replay_hashes_match is None
    assert cross_res.note == CROSS_PLATFORM_COMPARISON_LABEL

    # 2. Same platform but tampered replay hash -> MISMATCH ("불일치")
    tampered_res = bracket.verify_match_resimulation(
        "UB-R1-M1",
        match_runner=_make_synthetic_runner(power, platform=host, tamper_replay=True),
    )
    assert tampered_res.status is VerificationStatus.MISMATCH
    assert tampered_res.label_ko == "불일치"
    assert tampered_res.comparison is CombatVerdictComparison.MISMATCH
    assert tampered_res.replay_hashes_match is False

    # 3. Direct verify_verdict_pair symmetry on identical verdict
    v = bracket.get_match("UB-R1-M1").verdict
    assert v is not None
    same_res = verify_verdict_pair("UB-R1-M1", v, v)
    assert same_res.status is VerificationStatus.VERIFIED_MATCH
    assert same_res.p1_win_rate_delta == 0.0
