"""N-02 (#263): Ghost racing tests — server-verified extraction, time-synced interpolation, zero interference, splits.

    uv run pytest packages/engine/tests/test_ghost_racing.py -q

Every physics test compiles and runs real MuJoCo simulations (`PreviewRun`) on the current host, verifies V4
trajectory integrity against `AsyncLeaderboardService` server verdicts, proves zero physics interference between
player and ghost, and checks split-time delta calculation.
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pytest

from kinetra_core import (
    BodyPose,
    BodyRef,
    Frame,
    PlatformTag,
    Project,
    Quaternion,
    RecordedControl,
    RunCompleted,
    RunEnded,
    RunKind,
    TrajectoryComparison,
    TrajectoryEvidence,
    WorldPosition,
    compare_trajectories,
    load_body,
    project_hash,
)
from kinetra_engine.leaderboard import (
    GHOST_NON_INTERFERENCE_LABEL,
    GHOST_REPLAY_FORMAT,
    GHOST_REPLAY_VERSION,
    GHOST_TRAJECTORY_INTEGRITY_LABEL,
    AsyncLeaderboardService,
    ChallengeSpec,
    GhostError,
    GhostKeyframe,
    GhostRaceSession,
    GhostReplay,
    JsonLeaderboardStore,
    LeaderboardEntry,
    ReferencePlatformError,
    ReferencePlatformSpec,
    SampleOutcome,
    SplitBox,
    SplitCrossing,
    SplitGate,
    SplitPoint,
    Submission,
    compare_splits,
    current_server_platform,
    extract_ghost_replay,
    extract_split_gates_from_goal,
    interpolate_ghost_at,
    interpolate_pose,
    measure_split_crossings,
    race_against_ghost,
    select_ghost_sample_index,
    slerp_quaternion,
)
from kinetra_engine.run import PreviewRun
from kinetra_judge import Goal

SRC = {"ref": "N-02 test fixture: value chosen by the test", "locator": "test_ghost_racing.py"}
SIDE = 0.1
THICK = 0.02
RAMP_LENGTH = 3.0
DURATION_S = 0.8
SEED = 23
N_SAMPLES = 4


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def block_on_ramp(
    *,
    incline_deg: float = 35.0,
    planet: str = "earth",
    material_density: float = 800.0,
    material_friction: float = 1.0,
    use_ground_friction: bool = True,
) -> Project:
    """Block resting on an inclined ramp.

    When `use_ground_friction=True`, the ramp has `material=None` so it uses the planet's `ground_friction`
    assumption distribution during Monte Carlo runs; when `False`, it uses the explicit `grip` material.
    """
    theta = math.radians(incline_deg)
    material = {
        "id": "grip",
        "name": "Test grip",
        "density": _q(material_density, "kg/m^3"),
        "yield_strength": _q(1.0e8, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(material_friction, "1"),
    }
    part = {
        "id": "plate",
        "name": "plate",
        "parameters": [],
        "snap_points": [],
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "c",
                    "operation": "add",
                    "primitive": {
                        "kind": "box",
                        "size_x": _ax(SIDE),
                        "size_y": _ax(SIDE),
                        "size_z": _ax(THICK),
                    },
                    "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
                }
            ],
        },
    }
    centre = (
        np.array([0.0, 0.0, RAMP_LENGTH / 2 * math.tan(theta)])
        + np.array([-math.sin(theta), 0.0, math.cos(theta)]) * THICK / 2
    )
    tilt = {"x": 0.0, "y": math.sin(-theta / 2), "z": 0.0, "w": math.cos(-theta / 2)}
    inst = {
        "id": "block1",
        "part": "plate",
        "material": "grip",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": dict(zip("xyz", map(float, centre), strict=True)),
            "orientation": tilt,
        },
    }
    ramp = {
        "id": "ramp1",
        "kind": "ramp",
        "material": None if use_ground_friction else "grip",
        "placement": {"badge": "declared", "source": SRC, "x": 0.0, "y": 0.0, "yaw": 0.0},
        "length": _q(RAMP_LENGTH, "m"),
        "width": _q(1.0, "m"),
        "incline": _q(theta, "rad"),
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": planet, "terrain_props": [ramp]},
            "assumptions": {"assumptions": []},
        }
    )


def downhill_goal(project: Project, *, cp1_m: float = 0.05, finish_m: float = 0.15) -> Goal:
    x0 = project.design.instances[0].pose.position.x
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "cp1",
                    "instance": "block1",
                    "region": {
                        "min": {"x": -10.0, "y": -10.0, "z": -10.0},
                        "max": {"x": x0 - cp1_m, "y": 10.0, "z": 10.0},
                    },
                },
                {
                    "kind": "reach",
                    "id": "finish",
                    "instance": "block1",
                    "region": {
                        "min": {"x": -10.0, "y": -10.0, "z": -10.0},
                        "max": {"x": x0 - finish_m, "y": 10.0, "z": 10.0},
                    },
                },
            ]
        }
    )


def _mutate_platform(tag: PlatformTag, path: tuple[str, ...], value) -> PlatformTag:
    data = tag.model_dump(mode="json")
    node = data
    for key in path[:-1]:
        node = node[key]
    assert node[path[-1]] != value
    node[path[-1]] = value
    return PlatformTag.model_validate(data)


@pytest.fixture(scope="module")
def host_platform() -> PlatformTag:
    return current_server_platform(block_on_ramp())


@pytest.fixture(scope="module")
def host_ref_spec(host_platform: PlatformTag) -> ReferencePlatformSpec:
    return ReferencePlatformSpec.from_platform_tag(host_platform, require_image_digest=False)


@pytest.fixture(scope="module")
def steep_project() -> Project:
    # Steep enough that ground_friction samples reliably slide past both checkpoints.
    return block_on_ramp(incline_deg=42.0, planet="earth")


@pytest.fixture(scope="module")
def ramp_challenge(steep_project: Project) -> ChallengeSpec:
    return ChallengeSpec.create(
        challenge_id="earth-ghost-ramp",
        title="Earth Steep Ramp Time Trial",
        planet="earth",
        goal=downhill_goal(steep_project),
        duration_s=DURATION_S,
        n_samples=N_SAMPLES,
    )


@pytest.fixture(scope="module")
def verified_submission_and_entry(
    ramp_challenge: ChallengeSpec,
    steep_project: Project,
    host_ref_spec: ReferencePlatformSpec,
) -> tuple[Submission, LeaderboardEntry]:
    sub = Submission(
        challenge_id=ramp_challenge.challenge_id,
        submitter="ghost-owner",
        project=steep_project,
        seed=SEED,
    )
    store = JsonLeaderboardStore()
    store.register_challenge(ramp_challenge)
    with AsyncLeaderboardService(store, reference_platform=host_ref_spec) as svc:
        entry = svc.submit_sync(sub, submission_id="sub-ghost-01")
    return sub, entry


@pytest.fixture(scope="module")
def verified_ghost(
    ramp_challenge: ChallengeSpec,
    verified_submission_and_entry: tuple[Submission, LeaderboardEntry],
    host_ref_spec: ReferencePlatformSpec,
) -> GhostReplay:
    sub, entry = verified_submission_and_entry
    return extract_ghost_replay(ramp_challenge, entry, sub, reference_platform=host_ref_spec)


# --- 1. Server-verified ghost extraction & V4 trajectory integrity ---------------------------------------------


def test_extract_ghost_replay_matches_server_verdict_trajectory(
    ramp_challenge: ChallengeSpec,
    verified_submission_and_entry: tuple[Submission, LeaderboardEntry],
    verified_ghost: GhostReplay,
):
    sub, entry = verified_submission_and_entry
    rec = entry.verdict.sample_trajectories[verified_ghost.sample_index]
    assert rec.status is SampleOutcome.MET
    assert rec.trajectory is not None

    assert verified_ghost.format == GHOST_REPLAY_FORMAT
    assert verified_ghost.schema_version == GHOST_REPLAY_VERSION
    assert verified_ghost.submission_id == entry.submission_id
    assert verified_ghost.challenge_id == ramp_challenge.challenge_id
    assert verified_ghost.submitter == "ghost-owner"
    assert verified_ghost.definition_hash == project_hash(sub.project)
    assert verified_ghost.goal_hash == ramp_challenge.goal_hash
    assert verified_ghost.seed == SEED
    assert verified_ghost.sample_outcome is SampleOutcome.MET
    assert verified_ghost.last_tick == rec.last_tick
    assert compare_trajectories(verified_ghost.trajectory, rec.trajectory) is TrajectoryComparison.MATCH
    assert verified_ghost.keyframes[0].tick == 0
    assert verified_ghost.keyframes[-1].tick == verified_ghost.last_tick
    assert len(verified_ghost.keyframes) == verified_ghost.last_tick + 1
    assert GHOST_NON_INTERFERENCE_LABEL in verified_ghost.labels
    assert GHOST_TRAJECTORY_INTEGRITY_LABEL in verified_ghost.labels


def test_extract_ghost_replay_downsampling_and_json_roundtrip(
    ramp_challenge: ChallengeSpec,
    verified_submission_and_entry: tuple[Submission, LeaderboardEntry],
    host_ref_spec: ReferencePlatformSpec,
    tmp_path: Path,
):
    sub, entry = verified_submission_and_entry
    sparse = extract_ghost_replay(
        ramp_challenge,
        entry,
        sub,
        reference_platform=host_ref_spec,
        frame_every_ticks=10,
    )
    assert sparse.frame_every_ticks == 10
    assert sparse.keyframes[0].tick == 0
    assert sparse.keyframes[-1].tick == sparse.last_tick
    for kf in sparse.keyframes[:-1]:
        assert kf.tick % 10 == 0

    path = sparse.save(tmp_path / "ghost.json")
    loaded = GhostReplay.load(path)
    assert loaded == sparse
    assert GhostReplay.from_json(sparse.to_json()) == sparse


def test_extract_ghost_refuses_tampered_entry_mismatched_inputs_and_wrong_platform(
    ramp_challenge: ChallengeSpec,
    verified_submission_and_entry: tuple[Submission, LeaderboardEntry],
    host_ref_spec: ReferencePlatformSpec,
    host_platform: PlatformTag,
):
    sub, entry = verified_submission_and_entry

    # 1. Tampered submission project (different definition_hash)
    other_proj = block_on_ramp(incline_deg=38.0, planet="earth")
    bad_sub_proj = sub.model_copy(update={"project": other_proj})
    with pytest.raises(GhostError, match="definition_hash"):
        extract_ghost_replay(ramp_challenge, entry, bad_sub_proj, reference_platform=host_ref_spec)

    # 2. Tampered submission seed
    bad_sub_seed = sub.model_copy(update={"seed": SEED + 1})
    with pytest.raises(GhostError, match="seed"):
        extract_ghost_replay(ramp_challenge, entry, bad_sub_seed, reference_platform=host_ref_spec)

    # 3. Tampered submission controls
    bad_sub_ctrl = sub.model_copy(update={"controls": (RecordedControl(tick=1, channel="m1", value=0.5),)})
    with pytest.raises(GhostError, match="controls"):
        extract_ghost_replay(ramp_challenge, entry, bad_sub_ctrl, reference_platform=host_ref_spec)

    # 4. Out-of-range sample_index
    with pytest.raises(GhostError, match="sample_index"):
        extract_ghost_replay(ramp_challenge, entry, sub, reference_platform=host_ref_spec, sample_index=99)

    # 5. Tampered entry trajectory hash -> V4 integrity check must refuse
    idx = select_ghost_sample_index(entry.verdict)
    orig_rec = entry.verdict.sample_trajectories[idx]
    assert orig_rec.trajectory is not None
    fake_hash = "sha256:" + ("a" if orig_rec.trajectory.hash[-1] != "a" else "b") * 64
    tampered_rec = orig_rec.model_copy(
        update={"trajectory": TrajectoryEvidence(hash=fake_hash, platform=orig_rec.trajectory.platform)}
    )
    recs = list(entry.verdict.sample_trajectories)
    recs[idx] = tampered_rec
    # Bypass ServerVerdict bundle validator via model_construct to simulate tampered storage
    tampered_verdict = entry.verdict.model_construct(
        **{**entry.verdict.__dict__, "sample_trajectories": tuple(recs)}
    )
    tampered_entry = entry.model_construct(**{**entry.__dict__, "verdict": tampered_verdict})
    with pytest.raises(GhostError, match="V4 trajectory integrity"):
        extract_ghost_replay(ramp_challenge, tampered_entry, sub, reference_platform=host_ref_spec)

    # 6. Non-reference platform rejected (H3)
    wrong_plat = _mutate_platform(host_platform, ("os", "kind"), "macos")
    wrong_ref = ReferencePlatformSpec.from_platform_tag(wrong_plat, require_image_digest=False)
    with pytest.raises(ReferencePlatformError):
        extract_ghost_replay(ramp_challenge, entry, sub, reference_platform=wrong_ref)


def test_select_ghost_sample_index_requires_met_unless_allow_non_met(
    host_ref_spec: ReferencePlatformSpec,
):
    # Flat ramp -> block never reaches 2 m downhill -> all FAILED
    flat_proj = block_on_ramp(incline_deg=1.0, planet="earth")
    impossible_goal = downhill_goal(flat_proj, cp1_m=1.0, finish_m=2.0)
    challenge = ChallengeSpec.create(
        challenge_id="earth-flat-fail",
        title="Impossible Flat Slide",
        planet="earth",
        goal=impossible_goal,
        duration_s=0.3,
        n_samples=2,
    )
    sub = Submission(challenge_id=challenge.challenge_id, submitter="bob", project=flat_proj, seed=5)
    store = JsonLeaderboardStore()
    store.register_challenge(challenge)
    with AsyncLeaderboardService(store, reference_platform=host_ref_spec) as svc:
        entry = svc.submit_sync(sub, submission_id="sub-flat-01")

    assert entry.verdict.n_met == 0
    with pytest.raises(GhostError, match="no MET sample"):
        select_ghost_sample_index(entry.verdict)

    assert select_ghost_sample_index(entry.verdict, allow_non_met=True) == 0
    ghost = extract_ghost_replay(
        challenge, entry, sub, reference_platform=host_ref_spec, allow_non_met=True
    )
    assert ghost.sample_outcome is SampleOutcome.FAILED


# --- 2. Time-synchronized pose interpolation (exact keyframes + LERP + shortest-arc SLERP) ---------------------


def test_slerp_quaternion_exact_endpoints_midpoint_and_antipodal_shortest_arc():
    q0 = Quaternion(x=0.0, y=0.0, z=0.0, w=1.0)
    # 90 deg rotation around Z: (0, 0, sin(pi/4), cos(pi/4))
    s = math.sin(math.pi / 4.0)
    c = math.cos(math.pi / 4.0)
    q1 = Quaternion(x=0.0, y=0.0, z=s, w=c)
    # Antipodal representation of the exact same orientation
    q1_neg = Quaternion(x=0.0, y=0.0, z=-s, w=-c)

    assert slerp_quaternion(q0, q1, 0.0) == q0
    assert slerp_quaternion(q0, q1, 1.0) == q1

    mid = slerp_quaternion(q0, q1, 0.5)
    mid_neg = slerp_quaternion(q0, q1_neg, 0.5)
    expected_z = math.sin(math.pi / 8.0)
    expected_w = math.cos(math.pi / 8.0)

    for q in (mid, mid_neg):
        assert math.hypot(q.x, q.y, q.z, q.w) == pytest.approx(1.0, abs=1e-12)
        assert q.x == pytest.approx(0.0, abs=1e-12)
        assert q.y == pytest.approx(0.0, abs=1e-12)
        assert abs(q.z) == pytest.approx(expected_z, abs=1e-9)
        assert abs(q.w) == pytest.approx(expected_w, abs=1e-9)
        # Same sign confirms shortest arc (45 deg), not long arc (135 deg)
        assert q.z * q.w > 0.0

    with pytest.raises(ValueError):
        slerp_quaternion(q0, q1, -0.1)
    with pytest.raises(ValueError):
        slerp_quaternion(q0, q1, 1.1)


def test_interpolate_pose_linear_position_and_unit_orientation():
    p0 = BodyPose(
        body="b1",
        position=WorldPosition(x=1.0, y=2.0, z=3.0),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
    )
    p1 = BodyPose(
        body="b1",
        position=WorldPosition(x=5.0, y=-2.0, z=7.0),
        orientation=Quaternion(x=0.0, y=math.sin(math.pi / 4.0), z=0.0, w=math.cos(math.pi / 4.0)),
    )
    mid = interpolate_pose(p0, p1, 0.25)
    assert mid.body == "b1"
    assert mid.position.x == pytest.approx(2.0)
    assert mid.position.y == pytest.approx(1.0)
    assert mid.position.z == pytest.approx(4.0)
    assert mid.orientation.y == pytest.approx(math.sin(math.pi / 16.0), abs=1e-9)
    assert mid.orientation.w == pytest.approx(math.cos(math.pi / 16.0), abs=1e-9)

    p_other = p1.model_copy(update={"body": "b2"})
    with pytest.raises(ValueError, match="different bodies"):
        interpolate_pose(p0, p_other, 0.5)


def test_interpolate_ghost_at_exact_keyframes_midpoints_and_clamping(
    ramp_challenge: ChallengeSpec,
    verified_submission_and_entry: tuple[Submission, LeaderboardEntry],
    verified_ghost: GhostReplay,
    host_ref_spec: ReferencePlatformSpec,
):
    # Exact keyframe hits have zero drift vs. recorded keyframes (V4).
    for idx in (0, len(verified_ghost.keyframes) // 2, len(verified_ghost.keyframes) - 1):
        kf = verified_ghost.keyframes[idx]
        st = interpolate_ghost_at(verified_ghost, kf.sim_time_s)
        assert st.clamped is False
        assert st.poses == kf.poses
        assert st.bracket_ticks == (kf.tick, kf.tick)

    # Sparse ghost interpolation between keyframes 0 and 10
    sub, entry = verified_submission_and_entry
    sparse = extract_ghost_replay(
        ramp_challenge, entry, sub, reference_platform=host_ref_spec, frame_every_ticks=10
    )
    k0, k1 = sparse.keyframes[0], sparse.keyframes[1]
    mid_t = 0.5 * (k0.sim_time_s + k1.sim_time_s)
    st_mid = interpolate_ghost_at(sparse, mid_t)
    assert st_mid.clamped is False
    assert st_mid.bracket_ticks == (k0.tick, k1.tick)
    assert st_mid.alpha == pytest.approx(0.5)
    bid = sparse.bodies[0].id
    p0 = k0.poses[0].position
    p1 = k1.poses[0].position
    pm = st_mid.pose_of(bid).position
    assert pm.x == pytest.approx(0.5 * (p0.x + p1.x))
    assert pm.y == pytest.approx(0.5 * (p0.y + p1.y))
    assert pm.z == pytest.approx(0.5 * (p0.z + p1.z))

    # Past end clamps to final pose
    over = interpolate_ghost_at(verified_ghost, verified_ghost.end_time_s + 5.0)
    assert over.clamped is True
    assert over.alpha == 1.0
    assert over.poses == verified_ghost.keyframes[-1].poses

    with pytest.raises(ValueError):
        interpolate_ghost_at(verified_ghost, -0.01)


# --- 3. Zero physics interference between player and ghost -----------------------------------------------------


def test_ghost_race_has_zero_physics_interference_with_player(
    ramp_challenge: ChallengeSpec,
    steep_project: Project,
    verified_ghost: GhostReplay,
    verified_submission_and_entry: tuple[Submission, LeaderboardEntry],
):
    """Player run in GhostRaceSession must be bit-for-bit identical to an isolated PreviewRun without any ghost."""
    _, entry = verified_submission_and_entry
    # Run player with the exact same ground_friction as the ghost sample so player & ghost occupy identical coordinates!
    ghost_mu = entry.verdict.sampled_values["ground_friction"][verified_ghost.sample_index]

    standalone_run = PreviewRun(
        steep_project,
        run_id="standalone-check",
        project_id=ramp_challenge.challenge_id,
        revision=0,
        duration_s=ramp_challenge.duration_s,
        seed=SEED,
        kind=RunKind.PREVIEW,
        frame_every_ticks=1,
        ground_friction=ghost_mu,
    )
    standalone_stream = list(standalone_run)
    standalone_frames = standalone_stream[:-1]
    standalone_ended = standalone_stream[-1]
    assert isinstance(standalone_ended, RunEnded)
    assert isinstance(standalone_ended.end, RunCompleted)

    race_frames, summary = race_against_ghost(
        ramp_challenge,
        verified_ghost,
        steep_project,
        player_seed=SEED,
        frame_every_ticks=1,
        ground_friction=ghost_mu,
    )

    assert summary.physics_isolated is True
    assert summary.player_trajectory is not None
    assert compare_trajectories(summary.player_trajectory, standalone_ended.end.trajectory) is TrajectoryComparison.MATCH
    assert compare_trajectories(summary.player_trajectory, verified_ghost.trajectory) is TrajectoryComparison.MATCH
    assert len(race_frames) == len(standalone_frames)

    # Every player pose & event matches standalone bit-for-bit, AND distance to overlapping ghost is 0.0 m (no collision!)
    for rf, sf in zip(race_frames, standalone_frames, strict=True):
        assert isinstance(sf, Frame)
        assert rf.tick == sf.tick
        assert rf.sim_time_s == sf.sim_time_s
        assert rf.player_frame.poses == sf.poses
        assert rf.player_frame.events == sf.events
        for dist in rf.body_distances_m.values():
            assert dist == pytest.approx(0.0, abs=1e-12)

    # Identical trajectory -> tied on every split gate
    assert len(summary.splits) == 2
    for sp in summary.splits:
        assert sp.status == "tied"
        assert sp.delta_s == 0.0
    assert summary.finish_delta_s == 0.0


def test_ghost_race_cross_rate_sync_preserves_player_trajectory(
    ramp_challenge: ChallengeSpec,
    steep_project: Project,
    verified_submission_and_entry: tuple[Submission, LeaderboardEntry],
    host_ref_spec: ReferencePlatformSpec,
):
    """Player running at frame_every_ticks=3 against a ghost recorded at frame_every_ticks=10 stays synced & isolated."""
    sub, entry = verified_submission_and_entry
    sparse_ghost = extract_ghost_replay(
        ramp_challenge, entry, sub, reference_platform=host_ref_spec, frame_every_ticks=10
    )
    earth_fric = load_body("earth").ground_friction.distribution
    player_mu = float(earth_fric.low) + 0.05

    standalone = list(
        PreviewRun(
            steep_project,
            run_id="solo-rate",
            project_id=ramp_challenge.challenge_id,
            revision=0,
            duration_s=ramp_challenge.duration_s,
            seed=99,
            kind=RunKind.PREVIEW,
            frame_every_ticks=3,
            ground_friction=player_mu,
        )
    )
    solo_ended = standalone[-1]
    assert isinstance(solo_ended, RunEnded) and isinstance(solo_ended.end, RunCompleted)

    race_frames, summary = race_against_ghost(
        ramp_challenge,
        sparse_ghost,
        steep_project,
        player_seed=99,
        frame_every_ticks=3,
        ground_friction=player_mu,
    )
    assert summary.player_trajectory is not None
    assert compare_trajectories(summary.player_trajectory, solo_ended.end.trajectory) is TrajectoryComparison.MATCH
    assert len(race_frames) == len(standalone) - 1
    assert any(0.0 < rf.ghost_state.alpha < 1.0 for rf in race_frames)


# --- 4. Split-time delta comparison (ahead, behind, live non-spoiler splits, sub-frame interpolation) ----------


def test_split_deltas_ahead_and_behind_on_real_mujoco_runs(
    ramp_challenge: ChallengeSpec,
    steep_project: Project,
    verified_ghost: GhostReplay,
    verified_submission_and_entry: tuple[Submission, LeaderboardEntry],
):
    _, entry = verified_submission_and_entry
    ghost_mu = entry.verdict.sampled_values["ground_friction"][verified_ghost.sample_index]

    earth_fric = load_body("earth").ground_friction.distribution

    # Faster player: lower friction within Earth distribution support -> crosses both gates earlier (ahead)
    faster_mu = float(earth_fric.low)
    assert faster_mu < ghost_mu
    fast_frames, fast_summary = race_against_ghost(
        ramp_challenge,
        verified_ghost,
        steep_project,
        player_seed=SEED,
        frame_every_ticks=1,
        ground_friction=faster_mu,
    )
    assert len(fast_summary.splits) == 2
    assert [s.gate_id for s in fast_summary.splits] == ["cp1", "finish"]
    for sp in fast_summary.splits:
        assert sp.status == "ahead"
        assert sp.delta_s is not None and sp.delta_s < 0.0
        assert sp.player_time_s is not None and sp.ghost_time_s is not None
        assert sp.delta_s == pytest.approx(sp.player_time_s - sp.ghost_time_s)
    assert fast_summary.finish_delta_s == fast_summary.splits[-1].delta_s
    assert fast_summary.finish_delta_s is not None and fast_summary.finish_delta_s < 0.0
    assert fast_summary.player_outcome is SampleOutcome.MET

    # Live non-spoiler check: at tick 0 neither has crossed yet; when player crosses cp1 before ghost,
    # live split temporarily reports "player_only" until sim_time_s reaches ghost's cp1 crossing!
    assert all(sp.status == "neither" for sp in fast_frames[0].splits_so_far)
    cp1_player_t = fast_summary.splits[0].player_time_s
    cp1_ghost_t = fast_summary.splits[0].ghost_time_s
    assert cp1_player_t is not None and cp1_ghost_t is not None and cp1_player_t < cp1_ghost_t
    between_frames = [rf for rf in fast_frames if cp1_player_t < rf.sim_time_s < cp1_ghost_t - 1e-6]
    assert between_frames, "expected at least one frame between player and ghost cp1 crossing"
    assert between_frames[0].splits_so_far[0].status == "player_only"
    assert fast_frames[-1].splits_so_far == fast_summary.splits

    # Slower player: higher friction within Earth distribution support -> crosses gates later (behind)
    slower_mu = float(earth_fric.high)
    assert slower_mu > ghost_mu
    _, slow_summary = race_against_ghost(
        ramp_challenge,
        verified_ghost,
        steep_project,
        player_seed=SEED,
        frame_every_ticks=1,
        ground_friction=slower_mu,
    )
    for sp in slow_summary.splits:
        if sp.status == "behind":
            assert sp.delta_s is not None and sp.delta_s > 0.0
        else:
            # If high friction prevented crossing within DURATION_S, ghost_only is also strictly slower
            assert sp.status == "ghost_only"
    assert slow_summary.splits[0].status == "behind"
    assert slow_summary.splits[0].delta_s is not None and slow_summary.splits[0].delta_s > 0.0


def test_subframe_split_crossing_interpolation_and_all_delta_statuses():
    bodies = (BodyRef(id="b1", instances=("inst1",)),)
    q = Quaternion(x=0.0, y=0.0, z=0.0, w=1.0)
    # Linear motion along +X from x=0 at t=0.0 to x=10 at t=1.0 (velocity = 10 m/s)
    kfs = (
        GhostKeyframe(tick=0, sim_time_s=0.0, poses=(BodyPose(body="b1", position=WorldPosition(x=0.0, y=0.0, z=0.0), orientation=q),)),
        GhostKeyframe(tick=1, sim_time_s=1.0, poses=(BodyPose(body="b1", position=WorldPosition(x=10.0, y=0.0, z=0.0), orientation=q),)),
    )
    gates = (
        SplitGate(
            gate_id="g_mid",
            instance="inst1",
            region=SplitBox(min=SplitPoint(x=2.5, y=-1.0, z=-1.0), max=SplitPoint(x=3.5, y=1.0, z=1.0)),
        ),
        SplitGate(
            gate_id="g_miss",
            instance="inst1",
            region=SplitBox(min=SplitPoint(x=20.0, y=-1.0, z=-1.0), max=SplitPoint(x=25.0, y=1.0, z=1.0)),
        ),
    )
    crossings = measure_split_crossings(bodies, kfs, gates)
    assert crossings[0].crossed is True
    assert crossings[0].interpolated is True
    assert crossings[0].sim_time_s == pytest.approx(0.25)
    assert crossings[0].position is not None and crossings[0].position.x == pytest.approx(2.5)
    assert crossings[1].crossed is False
    assert crossings[1].sim_time_s is None

    # Compare all 6 SplitStatus outcomes
    p_cross = (
        SplitCrossing(gate_id="g1", crossed=True, sim_time_s=1.0, tick=1, position=WorldPosition(x=0, y=0, z=0)),
        SplitCrossing(gate_id="g2", crossed=True, sim_time_s=2.0, tick=2, position=WorldPosition(x=0, y=0, z=0)),
        SplitCrossing(gate_id="g3", crossed=True, sim_time_s=3.0, tick=3, position=WorldPosition(x=0, y=0, z=0)),
        SplitCrossing(gate_id="g4", crossed=True, sim_time_s=4.0, tick=4, position=WorldPosition(x=0, y=0, z=0)),
        SplitCrossing(gate_id="g5", crossed=False),
        SplitCrossing(gate_id="g6", crossed=False),
    )
    g_cross = (
        SplitCrossing(gate_id="g1", crossed=True, sim_time_s=1.5, tick=2, position=WorldPosition(x=0, y=0, z=0)),
        SplitCrossing(gate_id="g2", crossed=True, sim_time_s=1.5, tick=2, position=WorldPosition(x=0, y=0, z=0)),
        SplitCrossing(gate_id="g3", crossed=True, sim_time_s=3.0, tick=3, position=WorldPosition(x=0, y=0, z=0)),
        SplitCrossing(gate_id="g4", crossed=False),
        SplitCrossing(gate_id="g5", crossed=True, sim_time_s=5.0, tick=5, position=WorldPosition(x=0, y=0, z=0)),
        SplitCrossing(gate_id="g6", crossed=False),
    )
    deltas = compare_splits(p_cross, g_cross)
    assert [(d.gate_id, d.status, d.delta_s) for d in deltas] == [
        ("g1", "ahead", pytest.approx(-0.5)),
        ("g2", "behind", pytest.approx(0.5)),
        ("g3", "tied", 0.0),
        ("g4", "player_only", None),
        ("g5", "ghost_only", None),
        ("g6", "neither", None),
    ]


def test_session_validation_guards(
    ramp_challenge: ChallengeSpec,
    steep_project: Project,
    verified_ghost: GhostReplay,
):
    gates = extract_split_gates_from_goal(ramp_challenge.goal_spec)
    assert [g.gate_id for g in gates] == ["cp1", "finish"]

    # Planet mismatch rejected
    mars_proj = block_on_ramp(incline_deg=42.0, planet="mars")
    with pytest.raises(GhostError, match="planet mismatch"):
        GhostRaceSession(ramp_challenge, verified_ghost, mars_proj)

    # Challenge ID mismatch rejected
    other_challenge = ChallengeSpec.create(
        challenge_id="other-challenge",
        title="Other",
        planet="earth",
        goal=downhill_goal(steep_project),
        duration_s=DURATION_S,
        n_samples=N_SAMPLES,
    )
    with pytest.raises(GhostError, match="challenge_id"):
        GhostRaceSession(other_challenge, verified_ghost, steep_project)

    # Duplicate split gate_id rejected
    dup_gates = (gates[0], gates[0])
    with pytest.raises(GhostError, match="duplicate split gate_id"):
        GhostRaceSession(ramp_challenge, verified_ghost, steep_project, splits=dup_gates)

    # Unknown split instance rejected
    bad_gate = SplitGate(gate_id="bad", instance="no_such_part", region=gates[0].region)
    with pytest.raises(GhostError, match="does not belong"):
        GhostRaceSession(ramp_challenge, verified_ghost, steep_project, splits=(bad_gate,))

    # Double consumption rejected
    session = GhostRaceSession(ramp_challenge, verified_ghost, steep_project, frame_every_ticks=20)
    session.run()
    with pytest.raises(GhostError, match="already been run"):
        session.run()
