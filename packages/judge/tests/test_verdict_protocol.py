"""J-01c: Verdict-run execution protocol and client display contract tests.

`uv run pytest packages/judge/tests/test_verdict_protocol.py -q`

Every physics execution test here uses real MuJoCo 4.0.0 `PreviewRun` runs (`RunKind.VERDICT_SAMPLE`).
Synthetic clocks (`clock=`) are used only to verify `[추정]` ETA arithmetic and budget thresholds
deterministically; the simulations, Wilson 95% CIs, and platform tags are always real.
"""

from __future__ import annotations

import json
import pytest
from kinetra_core import (
    PlatformTag,
    Project,
    ReasonCode,
    RunKind,
    VerdictState,
    project_hash,
)
from pydantic import ValidationError

from kinetra_judge.budget import (
    ESTIMATE_TIME_LABEL,
    BudgetPhase,
    VerdictTimeBudget,
)
from kinetra_judge.mc import (
    CI_LABEL,
    ENGINE_APPLIED,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    VerdictComparison,
    VerdictComparisonResult,
    compare_verdicts,
    run_verdict,
    wilson_ci,
)
from kinetra_judge.verdict_protocol import (
    MIN_VERDICT_SAMPLES,
    PREVIEW_NOT_VERDICT_LABEL,
    VERDICT_ETA_PREFIX,
    VERDICT_INVALIDATED_LABEL,
    VERDICT_NO_REAL_MEASUREMENT_LABEL,
    VERDICT_PLATFORM_DISPLAY_LABEL,
    VERDICT_PROTOCOL_HONESTY_LABEL,
    VERDICT_PROTOCOL_VERSION,
    VerdictClientDisplayController,
    VerdictDisplayCard,
    VerdictDisplayStatus,
    VerdictEvidenceCode,
    VerdictExecutionMode,
    VerdictProgressMessage,
    VerdictProtocolSession,
    VerdictRejectedMessage,
    VerdictResultMessage,
    VerdictRunRequest,
    build_verdict_display_card,
    dump_verdict_message,
    execute_verdict_request,
    execute_verdict_request_with_samples,
    invalidate_verdict_display,
    parse_verdict_client_message,
    parse_verdict_server_message,
    preview_not_verdict_notice,
)

from test_mc import DURATION_S, SEED, block_on_ramp, engine_sample, slid_goal, table_of


# --- Request validation & wire serialization (G5) ---------------------------------------------------------------


def test_verdict_run_request_validation_and_v1_min_samples():
    project = block_on_ramp()
    goal = slid_goal(project)

    # Budgeted mode (default)
    req = VerdictRunRequest(
        id="req-budget-1",
        project_id="ramp",
        revision=0,
        goal=goal,
        duration_s=DURATION_S,
        seed=SEED,
        budget=VerdictTimeBudget(target_time_s=30.0, target_samples=6, min_samples=3, max_samples=10),
    )
    assert req.type == "verdict_run"
    assert req.protocol_version == VERDICT_PROTOCOL_VERSION
    assert req.mode is VerdictExecutionMode.BUDGETED

    # Fixed samples mode requires n_samples >= 2 (V1: 1-run preview is never a verdict)
    fixed = VerdictRunRequest(
        id="req-fixed-1",
        project_id="ramp",
        goal=goal,
        duration_s=DURATION_S,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=4,
    )
    assert fixed.n_samples == 4

    with pytest.raises(ValidationError):
        VerdictRunRequest(
            id="req-preview-like",
            project_id="ramp",
            goal=goal,
            duration_s=DURATION_S,
            mode=VerdictExecutionMode.FIXED_SAMPLES,
            n_samples=1,
        )

    # Mode mismatches are refused
    with pytest.raises(ValidationError, match="fixed_samples mode requires n_samples"):
        VerdictRunRequest(
            id="req-bad-fixed",
            project_id="ramp",
            goal=goal,
            duration_s=DURATION_S,
            mode=VerdictExecutionMode.FIXED_SAMPLES,
        )
    with pytest.raises(ValidationError, match="budgeted mode determines sample count"):
        VerdictRunRequest(
            id="req-bad-budget",
            project_id="ramp",
            goal=goal,
            duration_s=DURATION_S,
            mode=VerdictExecutionMode.BUDGETED,
            n_samples=5,
        )
    with pytest.raises(ValidationError, match="fixed_samples mode cannot also specify budget"):
        VerdictRunRequest(
            id="req-both",
            project_id="ramp",
            goal=goal,
            duration_s=DURATION_S,
            mode=VerdictExecutionMode.FIXED_SAMPLES,
            n_samples=4,
            budget=VerdictTimeBudget(),
        )

    # G5 forward compatibility: unknown optional wire fields are ignored on wire messages
    raw_dict = json.loads(dump_verdict_message(fixed))
    raw_dict["future_optional_hint"] = {"v": 99}
    reparsed = parse_verdict_client_message(json.dumps(raw_dict))
    assert reparsed == fixed


# --- End-to-end budgeted verdict protocol execution & client display --------------------------------------------


def test_budgeted_verdict_protocol_end_to_end_real_engine():
    """Full wire round-trip (request -> progress messages with [추정] ETA -> result -> client card)."""
    project = block_on_ramp()
    before_hash = project_hash(project)
    goal = slid_goal(project)
    budget = VerdictTimeBudget(target_time_s=60.0, target_samples=6, min_samples=3, max_samples=10, probe_samples=2)

    session = VerdictProtocolSession(project_id="ramp", project=project, revision=3)
    req = VerdictRunRequest(
        id="verdict-req-001",
        project_id="ramp",
        revision=3,
        goal=goal,
        duration_s=DURATION_S,
        seed=SEED,
        budget=budget,
    )

    result = session.submit(req)
    assert isinstance(result, VerdictResultMessage)
    assert project_hash(project) == before_hash  # C7: verdict never mutates project

    # Exact bit-for-bit match against plain `run_verdict` for the same n_samples and seed
    plain = run_verdict(
        project, goal, n=result.n_samples, seed=SEED, duration_s=DURATION_S, project_id="ramp", revision=3
    )
    assert result.n_samples == 6
    assert result.verdict == plain
    assert compare_verdicts(result.verdict, plain) == VerdictComparisonResult(
        status=VerdictComparison.MATCH, differs=()
    )

    # Summary fields match verdict & Wilson 95% CI
    determined = result.n_met + result.n_failed
    assert determined + result.n_undetermined == result.n_samples
    if determined > 0:
        assert result.p_success == result.n_met / determined
        assert (result.ci_low, result.ci_high) == wilson_ci(result.n_met, determined)
    assert result.ci_method == "wilson_95"
    assert result.badge == "sim"
    assert result.is_verdict is True
    assert result.time_badge == "estimate"
    assert VERDICT_ETA_PREFIX in result.eta_summary_text
    assert result.platform == plain.platform

    # V1 honesty labels preserved
    for label in (
        VERDICT_LABEL,
        CI_LABEL,
        PLATFORM_LABEL,
        ESTIMATE_TIME_LABEL,
        VERDICT_PROTOCOL_HONESTY_LABEL,
        VERDICT_PLATFORM_DISPLAY_LABEL,
    ):
        assert label in result.honesty_labels

    # Progress trace streamed over wire in strictly monotonic sequence with [추정] ETA
    progress = session.client.progress_history
    assert len(progress) == 5  # probe=2 (PLANNED), 3, 4, 5 (RUNNING), 6 (COMPLETED)
    assert [p.sequence for p in progress] == [1, 2, 3, 4, 5]
    assert [p.phase for p in progress] == [
        BudgetPhase.PLANNED,
        BudgetPhase.RUNNING,
        BudgetPhase.RUNNING,
        BudgetPhase.RUNNING,
        BudgetPhase.COMPLETED,
    ]
    assert [p.completed_samples for p in progress] == [2, 3, 4, 5, 6]
    assert all(p.total_samples == 6 for p in progress)
    assert all(p.time_badge == "estimate" for p in progress)
    assert all(VERDICT_ETA_PREFIX in p.eta_text for p in progress)
    assert progress[-1].progress == 1.0
    assert progress[-1].estimated_remaining_s == 0.0

    # Client display card populated cleanly
    state = session.client.state
    assert state.verdict_state is VerdictState.VALID
    assert state.active_request_id is None
    assert state.last_rejection is None
    assert state.preview_notice.is_verdict is False
    assert state.preview_notice.phrase == PREVIEW_NOT_VERDICT_LABEL

    card = state.card
    assert card is not None
    assert card.verdict_state is VerdictState.VALID
    assert card.evidence_level is VerdictEvidenceCode.L2_VERDICT
    assert card.status is VerdictDisplayStatus.FEASIBLE_FOUND
    assert card.is_weak_evidence is False
    assert card.n_samples == 6
    assert card.ci_method == "wilson_95"
    assert card.platform_summary.platform == result.platform
    assert card.platform_summary.engine == result.platform.engine.name
    assert card.l3_empty_notice == VERDICT_NO_REAL_MEASUREMENT_LABEL
    assert VERDICT_ETA_PREFIX in card.eta_summary_text
    assert card.invalidation_notice is None

    # Every wire frame parses cleanly through the codec
    assert len(session.wire_log) == 1 + len(progress) + 1
    assert parse_verdict_client_message(session.wire_log[0]) == req
    for idx, raw_p in enumerate(session.wire_log[1:-1]):
        assert parse_verdict_server_message(raw_p) == progress[idx]
    assert parse_verdict_server_message(session.wire_log[-1]) == result


def test_fixed_samples_protocol_streams_eta_and_matches_run_verdict():
    """Fixed-sample mode runs exactly n_samples >= 2, emits measured [추정] ETA, and matches run_verdict."""
    project = block_on_ramp()
    goal = slid_goal(project)
    req = VerdictRunRequest(
        id="fixed-req-01",
        project_id="ramp",
        revision=0,
        goal=goal,
        duration_s=DURATION_S,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=4,
    )

    now = {"t": 0.0}
    real_sample = engine_sample(project, duration_s=DURATION_S)

    def timed_sample(i, values):
        res = real_sample(i, values)
        now["t"] += 0.25
        return res

    streamed: list[VerdictProgressMessage] = []
    progress, final = execute_verdict_request_with_samples(
        req,
        table=table_of(project),
        revision=0,
        applied=ENGINE_APPLIED,
        run_sample=timed_sample,
        on_progress=streamed.append,
        clock=lambda: now["t"],
    )

    assert isinstance(final, VerdictResultMessage)
    assert tuple(streamed) == progress
    assert len(progress) == 4
    assert [p.phase for p in progress] == [
        BudgetPhase.PLANNED,
        BudgetPhase.RUNNING,
        BudgetPhase.RUNNING,
        BudgetPhase.COMPLETED,
    ]
    assert [(p.completed_samples, p.estimated_remaining_s) for p in progress] == [
        (1, pytest.approx(0.75)),
        (2, pytest.approx(0.50)),
        (3, pytest.approx(0.25)),
        (4, pytest.approx(0.0)),
    ]
    assert all(VERDICT_ETA_PREFIX in p.eta_text for p in progress)
    assert final.plan is None
    assert final.n_samples == 4
    assert final.elapsed_s == pytest.approx(1.0)
    assert final.mean_per_sample_s == pytest.approx(0.25)

    plain = run_verdict(project, goal, n=4, seed=SEED, duration_s=DURATION_S, project_id="ramp", revision=0)
    assert final.verdict == plain


# --- Document edit invalidation (D5) & stale revision handling --------------------------------------------------


def test_document_edit_invalidates_displayed_verdict_and_stale_request_is_rejected():
    project = block_on_ramp()
    goal = slid_goal(project)
    budget = VerdictTimeBudget(target_time_s=60.0, target_samples=3, min_samples=2, max_samples=6, probe_samples=1)
    session = VerdictProtocolSession(project_id="ramp", project=project, revision=1)

    res = session.submit(
        VerdictRunRequest(
            id="req-v1",
            project_id="ramp",
            revision=1,
            goal=goal,
            duration_s=0.1,
            seed=SEED,
            budget=budget,
        )
    )
    assert isinstance(res, VerdictResultMessage)
    assert session.client.state.verdict_state is VerdictState.VALID
    assert session.client.state.card is not None
    assert session.client.state.card.verdict_state is VerdictState.VALID

    # Document changes to revision 2 -> client display card becomes INVALID with D5 phrase
    updated_state = session.update_project(project, revision=2)
    assert updated_state.document_revision == 2
    assert updated_state.verdict_state is VerdictState.INVALID
    assert updated_state.card is not None
    assert updated_state.card.verdict_state is VerdictState.INVALID
    assert updated_state.card.evidence_level is VerdictEvidenceCode.NONE_INVALID
    assert updated_state.card.status is VerdictDisplayStatus.INVALID
    assert updated_state.card.invalidation_notice == VERDICT_INVALIDATED_LABEL

    # Requesting a verdict pinned to stale revision 1 is rejected with INVALID_COMMAND (stale revision)
    rejected = session.submit(
        VerdictRunRequest(
            id="req-stale",
            project_id="ramp",
            revision=1,
            goal=goal,
            duration_s=0.1,
            seed=SEED,
            budget=budget,
        )
    )
    assert isinstance(rejected, VerdictRejectedMessage)
    assert rejected.request_id == "req-stale"
    assert rejected.reasons[0].code is ReasonCode.INVALID_COMMAND
    assert session.client.state.last_rejection == rejected


def test_late_arriving_result_for_older_revision_is_marked_invalid_on_client():
    project = block_on_ramp()
    goal = slid_goal(project)
    req = VerdictRunRequest(
        id="req-old-rev",
        project_id="ramp",
        revision=0,
        goal=goal,
        duration_s=0.1,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=3,
    )
    _, result = execute_verdict_request(project, req, revision=0)
    assert isinstance(result, VerdictResultMessage)

    # Client has already advanced to revision 1 before result from revision 0 arrives
    controller = VerdictClientDisplayController(project_id="ramp", revision=1)
    state = controller.apply_message(result)
    assert state.verdict_state is VerdictState.INVALID
    assert state.card is not None
    assert state.card.verdict_state is VerdictState.INVALID
    assert state.card.invalidation_notice == VERDICT_INVALIDATED_LABEL


# --- V1 honesty guards: preview refusal, undetermined samples, platform mismatch --------------------------------


def test_preview_run_sample_is_refused_and_preview_notice_is_explicit():
    project = block_on_ramp()
    goal = slid_goal(project)
    req = VerdictRunRequest(
        id="req-preview-rejected",
        project_id="ramp",
        revision=0,
        goal=goal,
        duration_s=0.1,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=3,
    )
    progress, final = execute_verdict_request_with_samples(
        req,
        table=table_of(project),
        revision=0,
        applied=ENGINE_APPLIED,
        run_sample=engine_sample(project, kind=RunKind.PREVIEW, duration_s=0.1),
    )
    assert progress == ()
    assert isinstance(final, VerdictRejectedMessage)
    assert final.reasons[0].code is ReasonCode.INVALID_COMMAND
    assert "verdict_sample" in final.reasons[0].message

    notice = preview_not_verdict_notice(run_id="preview-1")
    assert notice.evidence_level == "L1"
    assert notice.is_verdict is False
    assert notice.phrase == PREVIEW_NOT_VERDICT_LABEL
    assert notice.n_samples == 1


def test_undetermined_and_zero_success_display_statuses_are_marked_weak():
    project = block_on_ramp()
    goal = slid_goal(project)
    req = VerdictRunRequest(
        id="req-undet",
        project_id="ramp",
        revision=0,
        goal=goal,
        duration_s=0.02,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=3,
    )
    _, res_undet = execute_verdict_request_with_samples(
        req,
        table=table_of(project),
        revision=0,
        applied=ENGINE_APPLIED,
        run_sample=engine_sample(project, stopped=True, duration_s=0.02),
    )
    assert isinstance(res_undet, VerdictResultMessage)
    assert res_undet.n_undetermined == 3
    assert (res_undet.p_success, res_undet.ci_low, res_undet.ci_high) == (None, None, None)
    assert any("판단 불가 3개 표본" in label for label in res_undet.honesty_labels)

    card_undet = build_verdict_display_card(res_undet)
    assert card_undet.status is VerdictDisplayStatus.UNDETERMINED
    assert card_undet.is_weak_evidence is True
    assert "판단 불가" in card_undet.p_success_text
    assert "계산 불가" in card_undet.ci_text

    # Unreachable goal -> n_met == 0, n_failed == 3 -> NOT_FOUND_IN_BUDGET (weak evidence)
    impossible_goal = {
        "conditions": [
            {
                "kind": "reach",
                "id": "far_away",
                "instance": "block1",
                "region": {"min": {"x": 500, "y": 500, "z": 500}, "max": {"x": 510, "y": 510, "z": 510}},
            }
        ]
    }
    req_fail = VerdictRunRequest.model_validate(
        {
            "id": "req-zero",
            "project_id": "ramp",
            "revision": 0,
            "goal": impossible_goal,
            "duration_s": 0.05,
            "seed": SEED,
            "mode": "fixed_samples",
            "n_samples": 3,
        }
    )
    _, res_fail = execute_verdict_request(project, req_fail, revision=0)
    assert isinstance(res_fail, VerdictResultMessage)
    assert (res_fail.n_met, res_fail.n_failed, res_fail.n_undetermined) == (0, 3, 0)
    assert res_fail.p_success == 0.0
    assert (res_fail.ci_low, res_fail.ci_high) == wilson_ci(0, 3)

    card_fail = build_verdict_display_card(res_fail)
    assert card_fail.status is VerdictDisplayStatus.NOT_FOUND_IN_BUDGET
    assert card_fail.is_weak_evidence is True
    assert card_fail.ci_text.startswith("95% Wilson CI")


def test_cross_platform_comparison_reports_not_comparable_h5():
    """H2/H5: two results with differing platform tags are never treated as equal values."""
    project = block_on_ramp()
    goal = slid_goal(project)
    req = VerdictRunRequest(
        id="req-plat-1",
        project_id="ramp",
        revision=0,
        goal=goal,
        duration_s=0.1,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=3,
    )
    _, res = execute_verdict_request(project, req, revision=0)
    assert isinstance(res, VerdictResultMessage)

    controller = VerdictClientDisplayController(project_id="ramp", revision=0)
    controller.apply_message(res)

    # Same result -> MATCH
    assert controller.compare_with(res) == VerdictComparisonResult(status=VerdictComparison.MATCH, differs=())

    # Different platform tag -> NOT_COMPARABLE (differs=("platform",))
    other_platform_data = res.platform.model_dump(mode="json")
    other_platform_data["cpu"]["architecture"] = "arm64" if res.platform.cpu.architecture != "arm64" else "x86_64"
    other_platform = PlatformTag.model_validate(other_platform_data)

    other_verdict = res.verdict.model_copy(update={"platform": other_platform})
    other_res = res.model_copy(update={"platform": other_platform, "verdict": other_verdict})
    assert controller.compare_with(other_res) == VerdictComparisonResult(
        status=VerdictComparison.NOT_COMPARABLE,
        differs=("platform",),
    )


# --- Wire tamper resistance & client controller guards ----------------------------------------------------------


def test_result_message_rejects_drifted_fields_or_missing_honesty_labels():
    project = block_on_ramp()
    goal = slid_goal(project)
    req = VerdictRunRequest(
        id="req-tamper",
        project_id="ramp",
        revision=0,
        goal=goal,
        duration_s=0.1,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=3,
    )
    _, res = execute_verdict_request(project, req, revision=0)
    assert isinstance(res, VerdictResultMessage)
    raw = res.model_dump(mode="json")

    # Tampering n_samples or CI bounds is rejected
    with pytest.raises(ValidationError, match="sample counts must match verdict"):
        VerdictResultMessage.model_validate({**raw, "n_samples": 4})
    with pytest.raises(ValidationError, match="p_success and Wilson CI bounds must match"):
        VerdictResultMessage.model_validate({**raw, "ci_high": 1.0 if raw["ci_high"] != 1.0 else 0.5})

    # Stripping a required V1 honesty label is rejected
    with pytest.raises(ValidationError, match="honesty_labels missing required V1 label"):
        VerdictResultMessage.model_validate(
            {**raw, "honesty_labels": [lbl for lbl in raw["honesty_labels"] if lbl != CI_LABEL]}
        )

    # Stripping [추정] from eta_summary_text is rejected
    with pytest.raises(ValidationError, match="eta_summary_text must contain"):
        VerdictResultMessage.model_validate({**raw, "eta_summary_text": "완료 0.5s"})

    # Stripping [추정] from progress eta_text is rejected
    prog_raw = {
        "type": "verdict_progress",
        "protocol_version": 1,
        "request_id": "req-tamper",
        "project_id": "ramp",
        "revision": 0,
        "sequence": 1,
        "phase": "running",
        "completed_samples": 1,
        "total_samples": 3,
        "progress": 1 / 3,
        "elapsed_s": 0.1,
        "mean_per_sample_s": 0.1,
        "estimated_total_s": 0.3,
        "estimated_remaining_s": 0.2,
        "eta_text": "남은 시간 0.2s",
    }
    with pytest.raises(ValidationError, match="eta_text must include"):
        VerdictProgressMessage.model_validate(prog_raw)


def test_client_controller_enforces_project_id_and_monotonic_progress_sequence():
    controller = VerdictClientDisplayController(project_id="ramp", revision=0)

    good_p1 = VerdictProgressMessage(
        request_id="r1",
        project_id="ramp",
        revision=0,
        sequence=1,
        phase=BudgetPhase.PLANNED,
        completed_samples=1,
        total_samples=4,
        progress=0.25,
        elapsed_s=0.1,
        mean_per_sample_s=0.1,
        estimated_total_s=0.4,
        estimated_remaining_s=0.3,
        eta_text="[추정] 남은 시간 약 0.30 s",
    )
    controller.apply_message(good_p1)

    # Non-monotonic sequence for same request is refused
    with pytest.raises(ValueError, match="non-monotonic verdict_progress sequence"):
        controller.apply_message(good_p1)

    # Wrong project_id is refused
    wrong_proj = good_p1.model_copy(update={"project_id": "other_project", "sequence": 2})
    with pytest.raises(ValueError, match="does not match subscribed"):
        controller.apply_message(wrong_proj)

    # Invalidating a valid card preserves metrics while marking invalid
    project = block_on_ramp()
    req = VerdictRunRequest(
        id="r-inv",
        project_id="ramp",
        revision=0,
        goal=slid_goal(project),
        duration_s=0.1,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=MIN_VERDICT_SAMPLES,
    )
    _, res = execute_verdict_request(project, req, revision=0)
    assert isinstance(res, VerdictResultMessage)
    card = build_verdict_display_card(res)
    inv = invalidate_verdict_display(card)
    assert inv.n_samples == card.n_samples
    assert inv.p_success == card.p_success
    assert inv.verdict_state is VerdictState.INVALID
    assert inv.invalidation_notice == VERDICT_INVALIDATED_LABEL
    assert VerdictDisplayCard.model_validate(inv.model_dump(mode="json")) == inv


def test_incomplete_project_returns_structured_verdict_rejected():
    """Missing material/part definitions produce VerdictRejectedMessage instead of crashing."""
    data = block_on_ramp().model_dump(mode="json")
    data["design"]["materials"] = []  # instance references missing material 'grip'
    incomplete = Project.model_validate(data)
    goal = slid_goal(incomplete)
    req = VerdictRunRequest(
        id="req-incomplete",
        project_id="ramp",
        revision=0,
        goal=goal,
        duration_s=0.1,
        seed=SEED,
        mode=VerdictExecutionMode.FIXED_SAMPLES,
        n_samples=3,
    )
    progress, res = execute_verdict_request(incomplete, req, revision=0)
    assert progress == ()
    assert isinstance(res, VerdictRejectedMessage)
    assert res.request_id == "req-incomplete"
    assert len(res.reasons) >= 1
    assert any(r.code is ReasonCode.MISSING_DEFINITION for r in res.reasons)
