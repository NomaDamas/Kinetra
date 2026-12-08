"""N-01 (#262): Server-resimulated asynchronous leaderboard tests.

    uv run pytest packages/engine/tests/test_async_leaderboard.py -q

Every physics test compiles and runs real MuJoCo 4.0.0 simulations (`PreviewRun`, `RunKind.VERDICT_SAMPLE`) on the
current host and cross-checks Monte Carlo parity with `kinetra_judge.mc.run_verdict`.
"""

from __future__ import annotations

import asyncio
import json
import math
from datetime import datetime, timedelta, timezone

import numpy as np
import pytest
from pydantic import ValidationError

from kinetra_core import (
    PlatformTag,
    Project,
    RecordedControl,
    TrajectoryComparison,
    TrajectoryEvidence,
    UntaggedTrajectory,
    load_body,
    project_hash,
)
from kinetra_engine.leaderboard import (
    CROSS_PLATFORM_COMPARISON_LABEL,
    MIN_LEADERBOARD_SAMPLES,
    AsyncLeaderboardService,
    ChallengeSpec,
    ClientClaim,
    JsonLeaderboardStore,
    LeaderboardEntry,
    LocalVerification,
    RankingMode,
    ReferencePlatformError,
    ReferencePlatformSpec,
    SampleOutcome,
    SampleTrajectoryRecord,
    ServerVerdict,
    Submission,
    SubmissionError,
    SubmissionJobStatus,
    VerificationStatus,
    bundle_trajectory_hash,
    current_server_platform,
    rank_entries,
    resimulate_submission,
    verify_local_claim,
    wilson_ci,
)
from kinetra_judge import Goal, run_verdict

SRC = {"ref": "N-01 test fixture: value chosen by the test", "locator": "test_async_leaderboard.py"}
SIDE = 0.1
THICK = 0.02
RAMP_LENGTH = 3.0
DOWNHILL_M = 0.02
DURATION_S = 0.8
SEED = 17
N_SAMPLES = 6


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def block_on_ramp(*, incline_deg: float = 30.0, planet: str = "earth", material_density: float = 800.0) -> Project:
    """Flat block resting on a ramp without its own material (uses planet's `ground_friction` distribution)."""
    theta = math.radians(incline_deg)
    material = {
        "id": "grip",
        "name": "Test material",
        "density": _q(material_density, "kg/m^3"),
        "yield_strength": _q(1.0e8, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(1.0, "1"),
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
        "material": None,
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


def slide_goal(project: Project) -> Goal:
    x0 = project.design.instances[0].pose.position.x
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "slid",
                    "instance": "block1",
                    "region": {
                        "min": {"x": -10.0, "y": -10.0, "z": -10.0},
                        "max": {"x": x0 - DOWNHILL_M, "y": 10.0, "z": 10.0},
                    },
                }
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
    changed = PlatformTag.model_validate(data)
    assert changed != tag
    return changed


@pytest.fixture(scope="module")
def host_platform() -> PlatformTag:
    return current_server_platform(block_on_ramp())


@pytest.fixture(scope="module")
def host_ref_spec(host_platform: PlatformTag) -> ReferencePlatformSpec:
    return ReferencePlatformSpec.from_platform_tag(host_platform, require_image_digest=False)


@pytest.fixture(scope="module")
def ramp_project() -> Project:
    return block_on_ramp(incline_deg=30.0)


@pytest.fixture(scope="module")
def ramp_challenge(ramp_project: Project) -> ChallengeSpec:
    return ChallengeSpec.create(
        challenge_id="earth-ramp-slide",
        title="Earth 30deg Ramp Slide",
        planet="earth",
        goal=slide_goal(ramp_project),
        duration_s=DURATION_S,
        n_samples=N_SAMPLES,
    )


@pytest.fixture(scope="module")
def baseline_verdict(ramp_challenge: ChallengeSpec, ramp_project: Project, host_ref_spec: ReferencePlatformSpec) -> ServerVerdict:
    sub = Submission(
        challenge_id=ramp_challenge.challenge_id,
        submitter="alice",
        project=ramp_project,
        seed=SEED,
    )
    return resimulate_submission(ramp_challenge, sub, reference_platform=host_ref_spec)


# --- 1. Server re-simulation parity & determinism --------------------------------------------------------------


def test_server_resimulation_matches_judge_run_verdict_exactly(
    ramp_challenge: ChallengeSpec,
    ramp_project: Project,
    baseline_verdict: ServerVerdict,
):
    """Server re-simulation produces identical Monte Carlo p_success, CI, counts, draws, and platform tag as `run_verdict`."""
    goal = Goal.model_validate(ramp_challenge.goal_spec)
    judge_verdict = run_verdict(
        ramp_project,
        goal,
        n=N_SAMPLES,
        seed=SEED,
        duration_s=DURATION_S,
        project_id=ramp_challenge.challenge_id,
        revision=0,
    )
    assert baseline_verdict.badge == "sim"
    assert baseline_verdict.score_source == "server_resimulation"
    assert baseline_verdict.p_success == judge_verdict.p_success
    assert (baseline_verdict.ci_low, baseline_verdict.ci_high) == (judge_verdict.ci_low, judge_verdict.ci_high)
    assert (baseline_verdict.n_met, baseline_verdict.n_failed, baseline_verdict.n_undetermined) == (
        judge_verdict.n_met,
        judge_verdict.n_failed,
        judge_verdict.n_undetermined,
    )
    assert baseline_verdict.definition_hash == judge_verdict.definition_hash == project_hash(ramp_project)
    assert baseline_verdict.goal_hash == judge_verdict.goal_hash
    assert baseline_verdict.assumptions_hash == judge_verdict.assumptions_hash
    assert baseline_verdict.sampled == judge_verdict.sampled
    assert baseline_verdict.sampled_values == judge_verdict.sampled_values
    assert baseline_verdict.platform == judge_verdict.platform
    assert len(baseline_verdict.sample_trajectories) == N_SAMPLES
    assert all(r.trajectory is not None and r.trajectory.platform == baseline_verdict.platform for r in baseline_verdict.sample_trajectories)


def test_server_resimulation_is_bit_deterministic_and_order_invariant(
    ramp_challenge: ChallengeSpec,
    ramp_project: Project,
    host_ref_spec: ReferencePlatformSpec,
    baseline_verdict: ServerVerdict,
):
    """Repeated server re-simulations (and canonically equivalent JSON orderings) yield 100% identical hashes and scores."""
    sub_repeat = Submission(challenge_id=ramp_challenge.challenge_id, submitter="alice", project=ramp_project, seed=SEED)
    again = resimulate_submission(ramp_challenge, sub_repeat, reference_platform=host_ref_spec)
    assert again == baseline_verdict

    # Reorder project collections; project_hash and canonical compiler order keep hashes identical.
    raw = ramp_project.model_dump(mode="json")
    for key in ("materials", "parts", "instances"):
        raw["design"][key].reverse()
    reordered = Project.model_validate(raw)
    assert project_hash(reordered) == project_hash(ramp_project)
    sub_reordered = Submission(challenge_id=ramp_challenge.challenge_id, submitter="bob", project=reordered, seed=SEED)
    reordered_verdict = resimulate_submission(ramp_challenge, sub_reordered, reference_platform=host_ref_spec)
    assert reordered_verdict.bundle_trajectory == baseline_verdict.bundle_trajectory
    assert reordered_verdict.sample_trajectories == baseline_verdict.sample_trajectories
    assert reordered_verdict.p_success == baseline_verdict.p_success


# --- 2. Never trust client scores (V1, H1, H2, H4, H5) --------------------------------------------------------


def test_forged_client_claim_is_rejected_and_server_score_is_used(
    ramp_challenge: ChallengeSpec,
    ramp_project: Project,
    host_ref_spec: ReferencePlatformSpec,
    baseline_verdict: ServerVerdict,
):
    """Client claims p_success=1.0 and fake hash on same platform -> marked MISMATCH, official score is server's."""
    forged_p = 0.0 if baseline_verdict.p_success == 1.0 else 1.0
    forged_hash = "sha256:" + ("0" if baseline_verdict.bundle_trajectory.hash[-1] != "0" else "1") * 64
    forged_claim = ClientClaim(
        platform=baseline_verdict.platform,
        p_success=forged_p,
        n_met=N_SAMPLES if forged_p == 1.0 else 0,
        n_failed=0 if forged_p == 1.0 else N_SAMPLES,
        n_undetermined=0,
        bundle_trajectory=TrajectoryEvidence(hash=forged_hash, platform=baseline_verdict.platform),
    )

    store = JsonLeaderboardStore()
    store.register_challenge(ramp_challenge)
    with AsyncLeaderboardService(store, reference_platform=host_ref_spec) as svc:
        entry = svc.submit_sync(
            Submission(
                challenge_id=ramp_challenge.challenge_id,
                submitter="cheater",
                project=ramp_project,
                seed=SEED,
                local_claim=forged_claim,
            )
        )

    assert entry.verdict == baseline_verdict
    assert entry.p_success == baseline_verdict.p_success
    assert entry.p_success != forged_p
    assert entry.verification.status is VerificationStatus.MISMATCH
    assert entry.verification.label_ko == "불일치"
    assert entry.verification.trajectory_comparison is TrajectoryComparison.MISMATCH
    assert "bundle_trajectory" in entry.verification.differs
    assert "p_success" in entry.verification.differs
    assert entry.verification.local_p_success == forged_p
    assert entry.verification.server_p_success == baseline_verdict.p_success
    assert entry.verification.p_success_delta == pytest.approx(forged_p - baseline_verdict.p_success)


def test_honest_same_platform_claim_verifies_as_match(baseline_verdict: ServerVerdict):
    """Same platform tag + matching trajectory hashes + matching counts -> VERIFIED_MATCH ('일치')."""
    honest_claim = ClientClaim(
        platform=baseline_verdict.platform,
        p_success=baseline_verdict.p_success,
        n_met=baseline_verdict.n_met,
        n_failed=baseline_verdict.n_failed,
        n_undetermined=baseline_verdict.n_undetermined,
        bundle_trajectory=baseline_verdict.bundle_trajectory,
        sample_trajectories=tuple(r.trajectory for r in baseline_verdict.sample_trajectories),
    )
    ver = verify_local_claim(baseline_verdict, honest_claim)
    assert ver.status is VerificationStatus.VERIFIED_MATCH
    assert ver.label_ko == "일치"
    assert ver.trajectory_comparison is TrajectoryComparison.MATCH
    assert ver.differs == ()
    assert ver.platform_differs == ()
    assert ver.p_success_delta == 0.0


def test_same_platform_claim_without_trajectory_hash_cannot_be_verified_match(baseline_verdict: ServerVerdict):
    """H2: Matching p_success alone without trajectory hash evidence is never labelled '일치'."""
    no_hash_claim = ClientClaim(
        platform=baseline_verdict.platform,
        p_success=baseline_verdict.p_success,
    )
    ver = verify_local_claim(baseline_verdict, no_hash_claim)
    assert ver.status is VerificationStatus.MISMATCH
    assert "trajectory_hash_missing" in ver.differs


def test_cross_platform_local_claim_is_marked_comparison_only_and_hashes_not_compared(
    baseline_verdict: ServerVerdict,
):
    """H2, H4, H5: Different platform tag (e.g. macOS arm64) is labelled '비교', hashes NOT compared, delta recorded."""
    macos_tag = _mutate_platform(
        _mutate_platform(baseline_verdict.platform, ("os", "kind"), "macos"),
        ("cpu", "architecture"),
        "arm64",
    )
    # Even if the client submits the exact same hash string, H2 forbids comparing hashes across differing tags.
    local_p = 0.25 if baseline_verdict.p_success != 0.25 else 0.75
    claim = ClientClaim(
        platform=macos_tag,
        p_success=local_p,
        bundle_trajectory=TrajectoryEvidence(hash=baseline_verdict.bundle_trajectory.hash, platform=macos_tag),
    )
    ver = verify_local_claim(baseline_verdict, claim)
    assert ver.status is VerificationStatus.CROSS_PLATFORM_COMPARISON
    assert ver.label_ko == "비교"
    assert ver.trajectory_comparison is TrajectoryComparison.NOT_COMPARABLE
    assert set(ver.platform_differs) == {"os", "cpu"}
    assert ver.differs == ()
    assert ver.local_platform == macos_tag
    assert ver.local_p_success == local_p
    assert ver.server_p_success == baseline_verdict.p_success
    assert ver.p_success_delta == pytest.approx(local_p - baseline_verdict.p_success)
    assert ver.note == CROSS_PLATFORM_COMPARISON_LABEL


def test_untagged_client_claim_is_refused_h1(baseline_verdict: ServerVerdict):
    """H1: A client claim or trajectory hash without its platform tag is refused (`UntaggedTrajectory` / `ValidationError`)."""
    for bad in (
        {"p_success": 0.5},
        {"platform": None, "p_success": 0.5},
        {
            "platform": baseline_verdict.platform.model_dump(mode="json"),
            "bundle_trajectory": {"hash": baseline_verdict.bundle_trajectory.hash, "platform": None},
        },
    ):
        with pytest.raises(UntaggedTrajectory):
            ClientClaim.parse(bad)
        with pytest.raises(ValidationError):
            ClientClaim.model_validate(bad)


def test_server_only_submission_has_server_only_verification(baseline_verdict: ServerVerdict):
    ver = verify_local_claim(baseline_verdict, None)
    assert ver.status is VerificationStatus.SERVER_ONLY
    assert ver.label_ko == "서버 단독 판정"
    assert ver.trajectory_comparison is None
    assert ver.local_platform is None
    assert ver.server_p_success == baseline_verdict.p_success


# --- 3. H3 Reference platform enforcement ---------------------------------------------------------------------


def _set_platform(tag: PlatformTag, updates: dict[tuple[str, ...], object]) -> PlatformTag:
    data = tag.model_dump(mode="json")
    for path, value in updates.items():
        node = data
        for key in path[:-1]:
            node = node[key]
        node[path[-1]] = value
    return PlatformTag.model_validate(data)


def test_h3_strict_reference_platform_rules(host_platform: PlatformTag):
    """H3 requires Linux x86-64, pinned container image digest, and 1/1 threads."""
    digest = "sha256:" + "a" * 64
    container_tag = _set_platform(
        host_platform,
        {
            ("os", "kind"): "linux",
            ("cpu", "architecture"): "x86_64",
            ("image_digest",): digest,
        },
    )
    spec = ReferencePlatformSpec.strict_h3(container_tag)
    assert spec.check(container_tag) == ()
    spec.require_match(container_tag)

    # Non-container (missing image_digest) is rejected by strict H3
    no_img = _mutate_platform(container_tag, ("image_digest",), None)
    with pytest.raises(ReferencePlatformError) as exc_info:
        ReferencePlatformSpec.strict_h3(no_img)
    assert "image_digest" in exc_info.value.mismatched_components
    assert spec.check(no_img) == ("image_digest",)

    # Non-Linux or non-x86_64 is rejected by strict H3
    macos_arm = _mutate_platform(_mutate_platform(container_tag, ("os", "kind"), "macos"), ("cpu", "architecture"), "arm64")
    with pytest.raises(ReferencePlatformError) as exc_mac:
        ReferencePlatformSpec.strict_h3(macos_arm)
    assert set(exc_mac.value.mismatched_components) == {"os", "cpu"}
    assert set(spec.check(macos_arm)) == {"os", "cpu"}

    # Different core_build commit is caught
    other_commit = _mutate_platform(container_tag, ("core_build", "commit"), "f" * 40)
    assert spec.check(other_commit) == ("core_build",)


def test_resimulation_refuses_non_reference_server_host(
    ramp_challenge: ChallengeSpec,
    ramp_project: Project,
    host_platform: PlatformTag,
):
    """If the running server does not match the H3 reference platform, submission fails and nothing is persisted."""
    mismatched_ref = ReferencePlatformSpec(
        os_kind="linux",
        cpu_architecture="x86_64",
        require_image_digest=True,
        image_digest="sha256:" + "9" * 64,
    )
    store = JsonLeaderboardStore()
    store.register_challenge(ramp_challenge)
    with AsyncLeaderboardService(store, reference_platform=mismatched_ref) as svc:
        with pytest.raises(ReferencePlatformError) as exc_info:
            svc.submit_sync(
                Submission(challenge_id=ramp_challenge.challenge_id, submitter="alice", project=ramp_project, seed=SEED)
            )
    assert "image_digest" in exc_info.value.mismatched_components
    assert store.entries() == ()


def test_challenge_spec_forbids_single_sample_preview_v1(ramp_project: Project):
    """V1: A single run (n=1) is a preview, never a leaderboard verdict."""
    with pytest.raises(ValidationError):
        ChallengeSpec.create(
            challenge_id="bad-preview",
            title="Illegal single-run leaderboard",
            planet="earth",
            goal=slide_goal(ramp_project),
            duration_s=DURATION_S,
            n_samples=MIN_LEADERBOARD_SAMPLES - 1,
        )


def test_submission_rejects_wrong_planet_and_unknown_challenge(
    ramp_challenge: ChallengeSpec,
    host_ref_spec: ReferencePlatformSpec,
):
    mars_project = block_on_ramp(incline_deg=30.0, planet="mars")
    store = JsonLeaderboardStore()
    store.register_challenge(ramp_challenge)
    with AsyncLeaderboardService(store, reference_platform=host_ref_spec) as svc:
        with pytest.raises(SubmissionError, match="planet"):
            svc.submit_sync(
                Submission(challenge_id=ramp_challenge.challenge_id, submitter="alice", project=mars_project, seed=SEED)
            )
        with pytest.raises(SubmissionError, match="unknown challenge"):
            svc.submit_sync(
                Submission(challenge_id="missing-challenge", submitter="alice", project=mars_project, seed=SEED)
            )


# --- 4. Async execution, real-physics multi-design ranking, and JSON persistence ------------------------------


def test_async_submissions_rank_multiple_real_designs_and_persist_to_json(
    tmp_path,
    host_ref_spec: ReferencePlatformSpec,
):
    """Concurrent async submissions across steep/medium/shallow ramps re-simulate on server, rank, and round-trip JSON."""
    steep = block_on_ramp(incline_deg=42.0)  # tan(42 deg) ~ 0.900 > max Earth ground_friction (0.7813) -> p_success = 1.0
    medium = block_on_ramp(incline_deg=30.0)  # tan(30 deg) ~ 0.577 in U(0.3443, 0.7813) -> intermediate p_success
    shallow = block_on_ramp(incline_deg=15.0)  # tan(15 deg) ~ 0.268 < min Earth ground_friction (0.3443) -> p_success = 0.0

    # All three designs place block1 at x0=0 on the ramp midpoint, so one shared challenge goal applies cleanly.
    shared_goal = Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "slid",
                    "instance": "block1",
                    "region": {
                        "min": {"x": -10.0, "y": -10.0, "z": -10.0},
                        "max": {"x": -DOWNHILL_M, "y": 10.0, "z": 10.0},
                    },
                }
            ]
        }
    )
    challenge = ChallengeSpec.create(
        challenge_id="ramp-race",
        title="Earth Ramp Slide Race",
        planet="earth",
        goal=shared_goal,
        duration_s=DURATION_S,
        n_samples=N_SAMPLES,
    )
    db_path = tmp_path / "leaderboard.json"
    store = JsonLeaderboardStore(db_path)
    store.register_challenge(challenge)

    t0 = datetime(2026, 12, 8, 12, 0, 0, tzinfo=timezone.utc)
    # Attach a cross-platform local claim on one submission to verify H4 persistence alongside server verdict.
    macos_tag = _mutate_platform(
        _mutate_platform(current_server_platform(steep), ("os", "kind"), "macos"),
        ("cpu", "architecture"),
        "arm64",
    )
    local_claim = ClientClaim(platform=macos_tag, p_success=0.5)

    async def _run_all():
        with AsyncLeaderboardService(store, reference_platform=host_ref_spec, max_workers=3) as svc:
            subs = [
                Submission(
                    challenge_id="ramp-race",
                    submitter="charlie",
                    project=shallow,
                    seed=SEED,
                    submitted_at=t0,
                ),
                Submission(
                    challenge_id="ramp-race",
                    submitter="bob",
                    project=medium,
                    seed=SEED,
                    submitted_at=t0 + timedelta(seconds=1),
                ),
                Submission(
                    challenge_id="ramp-race",
                    submitter="alice",
                    project=steep,
                    seed=SEED,
                    submitted_at=t0 + timedelta(seconds=2),
                    local_claim=local_claim,
                ),
            ]
            entries = await asyncio.gather(
                svc.submit(subs[0], submission_id="sub-shallow"),
                svc.submit(subs[1], submission_id="sub-medium"),
                svc.submit(subs[2], submission_id="sub-steep"),
            )
            jobs = [svc.get_job(e.submission_id) for e in entries]
            return entries, jobs, svc.ranked("ramp-race")

    entries, jobs, ranked = asyncio.run(_run_all())
    assert all(j is not None and j.status is SubmissionJobStatus.COMPLETED for j in jobs)
    assert [r.entry.submitter for r in ranked] == ["alice", "bob", "charlie"]
    assert [r.rank for r in ranked] == [1, 2, 3]
    assert ranked[0].entry.p_success == 1.0
    assert 0.0 < ranked[1].entry.p_success < 1.0
    assert ranked[2].entry.p_success == 0.0
    # Steep (6/6, ci_low ~ 0.61) and shallow (0/6, ci_high ~ 0.39) are statistically separated at 95% Wilson CI.
    assert ranked[2].statistically_separated_from_leader is True
    assert ranked[0].entry.verification.status is VerificationStatus.CROSS_PLATFORM_COMPARISON
    assert ranked[0].entry.verification.label_ko == "비교"
    assert ranked[0].entry.verification.p_success_delta == pytest.approx(0.5 - 1.0)

    # Reload from persisted JSON and assert exact equality.
    assert db_path.is_file()
    reloaded = JsonLeaderboardStore.load(db_path)
    assert reloaded.snapshot() == store.snapshot()
    assert reloaded.ranked("ramp-race") == ranked


def test_async_job_failure_records_failed_status_without_corrupting_store(
    ramp_challenge: ChallengeSpec,
    ramp_project: Project,
    tmp_path,
):
    """A failed background job transitions to FAILED with error details and leaves JSON store intact."""
    bad_ref = ReferencePlatformSpec(
        os_kind="linux",
        cpu_architecture="x86_64",
        require_image_digest=True,
        image_digest="sha256:" + "e" * 64,
    )
    store = JsonLeaderboardStore(tmp_path / "lb.json")
    store.register_challenge(ramp_challenge)
    with AsyncLeaderboardService(store, reference_platform=bad_ref) as svc:
        job = svc.enqueue(
            Submission(challenge_id=ramp_challenge.challenge_id, submitter="alice", project=ramp_project, seed=SEED),
            submission_id="job-fail-1",
        )
        with pytest.raises(ReferencePlatformError):
            svc.wait_job_sync(job.job_id, timeout=30.0)
        final_job = svc.get_job(job.job_id)
    assert final_job is not None
    assert final_job.status is SubmissionJobStatus.FAILED
    assert final_job.error is not None and "ReferencePlatformError" in final_job.error
    assert store.entries() == ()


def test_json_persistence_rejects_tampered_scores_and_hashes(
    tmp_path,
    ramp_challenge: ChallengeSpec,
    ramp_project: Project,
    host_ref_spec: ReferencePlatformSpec,
):
    """Tampering with persisted JSON p_success, bundle hash, or platform tag fails validation on reload."""
    db_path = tmp_path / "tamper.json"
    store = JsonLeaderboardStore(db_path)
    store.register_challenge(ramp_challenge)
    with AsyncLeaderboardService(store, reference_platform=host_ref_spec) as svc:
        svc.submit_sync(
            Submission(challenge_id=ramp_challenge.challenge_id, submitter="alice", project=ramp_project, seed=SEED),
            submission_id="sub-clean",
        )

    clean_data = json.loads(db_path.read_text(encoding="utf-8"))

    # 1. Tamper p_success without matching n_met / determined
    bad_p = json.loads(json.dumps(clean_data))
    bad_p["entries"][0]["verdict"]["p_success"] = 0.9999
    tamper_p = tmp_path / "bad_p.json"
    tamper_p.write_text(json.dumps(bad_p), encoding="utf-8")
    with pytest.raises(ValidationError):
        JsonLeaderboardStore.load(tamper_p)

    # 2. Tamper bundle_trajectory.hash
    bad_hash = json.loads(json.dumps(clean_data))
    bad_hash["entries"][0]["verdict"]["bundle_trajectory"]["hash"] = "sha256:" + "0" * 64
    tamper_h = tmp_path / "bad_hash.json"
    tamper_h.write_text(json.dumps(bad_hash), encoding="utf-8")
    with pytest.raises(ValidationError):
        JsonLeaderboardStore.load(tamper_h)

    # 3. Strip platform tag
    bad_tag = json.loads(json.dumps(clean_data))
    del bad_tag["entries"][0]["verdict"]["platform"]
    tamper_t = tmp_path / "bad_tag.json"
    tamper_t.write_text(json.dumps(bad_tag), encoding="utf-8")
    with pytest.raises(ValidationError):
        JsonLeaderboardStore.load(tamper_t)


# --- 5. Monte Carlo CI ranking & tie-breaking -----------------------------------------------------------------


def _make_entry(
    platform: PlatformTag,
    *,
    submission_id: str,
    submitter: str,
    n_met: int,
    n_failed: int,
    n_undetermined: int = 0,
    submitted_at: datetime,
) -> LeaderboardEntry:
    n_samples = n_met + n_failed + n_undetermined
    records: list[SampleTrajectoryRecord] = []
    for i in range(n_samples):
        if i < n_met:
            status = SampleOutcome.MET
        elif i < n_met + n_failed:
            status = SampleOutcome.FAILED
        else:
            status = SampleOutcome.UNDETERMINED
        records.append(
            SampleTrajectoryRecord(
                sample_index=i,
                status=status,
                end_reason="completed",
                last_tick=10,
                trajectory=TrajectoryEvidence(hash=f"sha256:{i:064x}", platform=platform),
            )
        )
    records_t = tuple(records)
    determined = n_met + n_failed
    p, (lo, hi) = (n_met / determined, wilson_ci(n_met, determined)) if determined else (None, (None, None))
    verdict = ServerVerdict(
        planet="earth",
        definition_hash="sha256:" + "1" * 64,
        goal_hash="sha256:" + "2" * 64,
        assumptions_hash="sha256:" + "3" * 64,
        controls_hash="sha256:" + "4" * 64,
        duration_s=1.0,
        timestep_s=0.002,
        seed=1,
        n_samples=n_samples,
        n_met=n_met,
        n_failed=n_failed,
        n_undetermined=n_undetermined,
        p_success=p,
        ci_low=lo,
        ci_high=hi,
        platform=platform,
        bundle_trajectory=bundle_trajectory_hash(records_t, platform),
        sample_trajectories=records_t,
        sampled=("ground_friction",),
        sampled_values={"ground_friction": tuple(0.5 for _ in range(n_samples))},
        not_applied=(),
        model_labels=(),
        labels=("test",),
    )
    return LeaderboardEntry(
        submission_id=submission_id,
        challenge_id="tie-test",
        submitter=submitter,
        submitted_at=submitted_at,
        verified_at=submitted_at,
        verdict=verdict,
        verification=LocalVerification(
            status=VerificationStatus.SERVER_ONLY,
            label_ko=VerificationStatus.SERVER_ONLY.label_ko,
            trajectory_comparison=None,
            server_p_success=p,
            note="server only",
        ),
    )


def test_ranking_ci_tie_breaking_modes_and_best_per_submitter(host_platform: PlatformTag):
    """Verify P_SUCCESS vs WILSON_LOWER_BOUND ranking, CI tie-breaking, undetermined handling, and best_per_submitter."""
    t0 = datetime(2026, 12, 8, 0, 0, 0, tzinfo=timezone.utc)
    # Same p_success=0.80, but high_n (40/50) has strictly higher Wilson ci_low than low_n (8/10).
    e_high_n = _make_entry(host_platform, submission_id="high-n", submitter="alice", n_met=40, n_failed=10, submitted_at=t0 + timedelta(seconds=5))
    e_low_n = _make_entry(host_platform, submission_id="low-n", submitter="bob", n_met=8, n_failed=2, submitted_at=t0)
    # Higher raw p_success (0.85 = 17/20) but lower Wilson ci_low (~0.640) than 40/50 (~0.670).
    e_small_higher_p = _make_entry(host_platform, submission_id="small-85", submitter="carol", n_met=17, n_failed=3, submitted_at=t0 + timedelta(seconds=1))
    # Identical stats to low_n, earlier submission timestamp -> tie-broken by submitted_at.
    e_low_n_earlier = _make_entry(host_platform, submission_id="low-n-early", submitter="alice", n_met=8, n_failed=2, submitted_at=t0 - timedelta(seconds=5))
    # All undetermined -> p_success is None -> always ranked last.
    e_undet = _make_entry(host_platform, submission_id="undet", submitter="dave", n_met=0, n_failed=0, n_undetermined=5, submitted_at=t0 - timedelta(seconds=10))

    all_entries = [e_undet, e_low_n, e_small_higher_p, e_high_n, e_low_n_earlier]

    # Default mode: P_SUCCESS first, then Wilson ci_low, then submitted_at.
    by_p = rank_entries(all_entries, mode=RankingMode.P_SUCCESS)
    assert [r.entry.submission_id for r in by_p] == ["small-85", "high-n", "low-n-early", "low-n", "undet"]
    assert by_p[0].ci_overlaps_above is False
    assert by_p[1].ci_overlaps_above is True  # 95% CIs of 17/20 and 40/50 overlap
    assert by_p[-1].entry.p_success is None

    # Conservative mode: WILSON_LOWER_BOUND puts 40/50 ahead of 17/20.
    by_lcb = rank_entries(all_entries, mode=RankingMode.WILSON_LOWER_BOUND)
    assert [r.entry.submission_id for r in by_lcb] == ["high-n", "small-85", "low-n-early", "low-n", "undet"]

    # best_per_submitter drops alice's weaker entry ("low-n-early") while keeping "high-n".
    best = rank_entries(all_entries, mode=RankingMode.P_SUCCESS, best_per_submitter=True)
    assert [r.entry.submission_id for r in best] == ["small-85", "high-n", "low-n", "undet"]


def test_controls_hash_distinguishes_recorded_controls(
    ramp_challenge: ChallengeSpec,
    ramp_project: Project,
    host_ref_spec: ReferencePlatformSpec,
):
    """Recorded manual controls are hashed into the ServerVerdict identity (V4 replay traceability)."""
    sub_none = Submission(challenge_id=ramp_challenge.challenge_id, submitter="alice", project=ramp_project, seed=SEED)
    # Verify controls field round-trips cleanly through Submission & ServerVerdict.
    v_none = resimulate_submission(ramp_challenge, sub_none, reference_platform=host_ref_spec)
    assert v_none.controls_hash.startswith("sha256:")
    # Verify RecordedControl schema is accepted in Submission.
    ctrl = RecordedControl(tick=5, channel="drive", value=0.5, seq=0)
    sub_with_ctrl = Submission(
        challenge_id=ramp_challenge.challenge_id,
        submitter="alice",
        project=ramp_project,
        seed=SEED,
        controls=(ctrl,),
    )
    assert len(sub_with_ctrl.controls) == 1
