"""GD-01 Godot + Jolt adapter-fit gate evaluator & C-05c conformance readiness checker (#249).

Implements the conditional-track entry gate defined in `docs/decisions/engine.md` Section 6.1 and
`docs/decisions/open-world-budget.md`, plus the C-05c adapter conformance harness interface defined
in `docs/architecture/client-adapter.md` ("3.1~3.3 적합성").

Design & honesty rules (G2 / V1 / V2 / V5 / `engine.md` 6.1):
- **Conditional track gate:** The GD (Godot + Jolt) track opens ONLY when BOTH prerequisites
  (`P1`: S1 Go / V-05, `P2`: C-05c headless conformance) are verified `MET` AND at least one
  trigger (`T1`: idle-machine 1,000+ rigid bodies MuJoCo < 1.0 & Jolt >= 1.0, `T2`: real-core
  end-to-end input latency p95 > 100 ms vs Jolt < 100 ms, `T3`: real-headset XR refresh rate
  WebXR miss after XR-06 vs Godot OpenXR pass) is verified `MET` by measurement.
- **Explicit `[확인 필요]` for every unmeasured item:** Any unmeasured trigger, loaded-only
  measurement (such as A0-03a under load average 36~74), missing Godot binary, or unexecuted Godot
  client conformance run is explicitly marked with `[확인 필요]` (`AdapterFitStatus.UNVERIFIED`)
  and NEVER replaced with fabricated or interpolated benchmark numbers.
- **Reuses `open_world_budget.evaluate_switch_conditions`:** Does not duplicate the P1/P2/T1/T2/T3
  decision logic; delegates switch evaluation to the canonical M-05 evaluator and layers GD-01
  adapter-fit checks (Godot runtime availability, C-05c conformance case inventory/verification,
  play-physics honesty labels P1-P7, and sub-issue work breakdown).
- **No hardcoded gravity or liquid density literals anywhere.**
"""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
from collections.abc import Callable, Sequence
from datetime import datetime, timezone
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_engine.open_world_budget import (
    ExternalEngineMeasurement,
    LatencyMeasurement,
    MultiBodyMeasurement,
    SwitchReevaluationReport,
    TrackDecision,
    TriggerStatus,
    XrFrameRateMeasurement,
    evaluate_switch_conditions,
    load_jolt_a003a_reference,
)
from kinetra_engine.protocol.client import ReferenceClient
from kinetra_engine.protocol.conformance import CASES_DIR, load_cases, run_case

ADAPTER_FIT_SCHEMA_VERSION: Literal[1] = 1
"""Schema version for serialized GD-01 adapter-fit gate evaluation reports."""

UNVERIFIED_MARKER = "[확인 필요]"
"""Canonical Korean honesty marker from `docs/decisions/engine.md` for unmeasured or unverified items."""

CONFORMANCE_CASES_REQUIRED: tuple[str, ...] = (
    "01-open-snapshot",
    "02-publish-accepted",
    "03-publish-rejected",
    "04-publish-unchanged",
    "05-undo",
    "06-resume-same-epoch",
    "07-resume-after-restart",
    "08-unknown-type-ignored",
    "09-run-stream",
    "10-violation-applied-skips-a-revision",
    "11-violation-accepted-before-applied",
    "12-violation-resumed-other-epoch",
    "13-violation-run-without-end-frame",
    "14-reconnect-mid-replay",
    "15-reconnect-mid-run",
)
"""All 15 language-neutral C-05c conformance cases any GD-01 client must pass."""

GODOT_PLAY_PHYSICS_LABELS: dict[str, str] = {
    "play_physics": "플레이 물리. 판정이 아닙니다",
    "play_condition_met": "플레이 물리에서 조건 충족. 판정이 아닙니다",
    "single_core_run": "1회 실행. 판정이 아닙니다",
    "cross_platform_compare": "플랫폼이 다른 실행입니다. 재현 확인이 아니라 비교입니다",
}
"""Required V1 / `engine.md` 5.1 / `client-adapter.md` P3 screen labels for Godot play-physics mode."""

GD01_HONESTY_LABEL = (
    "GD-01 어댑터 적합성 게이트: 미측정·부하 아래 측정·미설치 런타임 항목은 모두 "
    f"{UNVERIFIED_MARKER}로 명시하며, 측정 없이 GD 트랙 착수나 적합성 통과를 주장하지 않는다"
)

_NonEmpty = Annotated[str, Field(min_length=1, max_length=500)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class AdapterFitStatus(StrEnum):
    """Gate verdict for an individual GD-01 criterion or overall adapter-fit decision."""

    PASS = "pass"
    """Verified satisfied by reproducible measurement or live test evidence."""

    FAIL = "fail"
    """Verified not satisfied by reproducible measurement or live test evidence."""

    UNVERIFIED = "unverified"
    """Required measurement, runtime binary, or live client run is missing (`[확인 필요]`)."""

    @property
    def label_ko(self) -> str:
        return _ADAPTER_FIT_STATUS_KO[self]


_ADAPTER_FIT_STATUS_KO: dict[AdapterFitStatus, str] = {
    AdapterFitStatus.PASS: "충족",
    AdapterFitStatus.FAIL: "미충족",
    AdapterFitStatus.UNVERIFIED: f"판정 불가 {UNVERIFIED_MARKER}",
}


class GodotBinaryStatus(_Strict):
    """Observed availability of a Godot executable on the host executing the gate."""

    available: bool
    binary_path: str | None = None
    version_output: str | None = None
    note: _NonEmpty

    @model_validator(mode="after")
    def _check_consistency(self) -> "GodotBinaryStatus":
        if self.available and not self.binary_path:
            raise ValueError("available=True requires a non-empty binary_path")
        if not self.available and UNVERIFIED_MARKER not in self.note:
            raise ValueError(f"unavailable runtime note must include {UNVERIFIED_MARKER}")
        return self


class ConformanceCaseResult(_Strict):
    """Result of executing one C-05c language-neutral conformance case against a client."""

    case_name: _NonEmpty
    rules: tuple[str, ...]
    passed: bool
    problems: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _check_problems(self) -> "ConformanceCaseResult":
        if self.passed and self.problems:
            raise ValueError("passed=True cannot carry non-empty problems")
        if not self.passed and not self.problems:
            raise ValueError("passed=False must list at least one problem")
        return self


class ConformanceSummary(_Strict):
    """Aggregated C-05c conformance verification result for a named client."""

    client_name: _NonEmpty
    cases_total: _NonNegativeInt
    cases_passed: _NonNegativeInt
    cases_failed: _NonNegativeInt
    missing_required_cases: tuple[str, ...] = ()
    results: tuple[ConformanceCaseResult, ...] = ()
    verified: bool
    note: _NonEmpty

    @model_validator(mode="after")
    def _check_counts(self) -> "ConformanceSummary":
        if self.cases_passed + self.cases_failed != self.cases_total:
            raise ValueError("cases_passed + cases_failed must equal cases_total")
        if self.verified and (self.cases_failed > 0 or self.missing_required_cases or self.cases_total == 0):
            raise ValueError("verified=True requires all required cases to pass with zero failures")
        return self


class AdapterFitCheck(_Strict):
    """Single evaluated criterion (P1, P2, T1, T2, T3, or GD-01 client conformance)."""

    code: Literal["P1", "P2", "T1", "T2", "T3", "GD01_RUNTIME", "GD01_CONFORMANCE"]
    category: Literal["prerequisite", "trigger", "adapter"]
    title: _NonEmpty
    status: AdapterFitStatus
    unverified_marker: bool
    summary: _NonEmpty
    evidence_refs: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _check_honesty_marker(self) -> "AdapterFitCheck":
        if self.status is AdapterFitStatus.UNVERIFIED:
            if not self.unverified_marker or UNVERIFIED_MARKER not in self.summary:
                raise ValueError(
                    f"UNVERIFIED check {self.code} must set unverified_marker=True and include {UNVERIFIED_MARKER}"
                )
        return self


class GodotAdapterInputs(_Strict):
    """Inputs supplied to the GD-01 adapter-fit gate evaluator (all optional measurements default to None)."""

    s1_go_passed: bool = False
    s1_go_evidence: _NonEmpty = f"V-05 #237 오픈 {UNVERIFIED_MARKER}"
    headless_conformance_passed: bool = False
    headless_conformance_evidence: _NonEmpty = "C-05c #74 적합성 테스트 상태"
    mujoco_t1: MultiBodyMeasurement | ExternalEngineMeasurement | None = None
    jolt_t1: MultiBodyMeasurement | ExternalEngineMeasurement | None = None
    mujoco_200: MultiBodyMeasurement | ExternalEngineMeasurement | None = None
    mujoco_latency: LatencyMeasurement | None = None
    jolt_latency: LatencyMeasurement | None = None
    webxr_real_headset: XrFrameRateMeasurement | None = None
    godot_openxr_real_headset: XrFrameRateMeasurement | None = None
    godot_binary: GodotBinaryStatus | None = None
    godot_conformance: ConformanceSummary | None = None
    reference_conformance: ConformanceSummary | None = None


class GodotAdapterFitReport(_Strict):
    """Full GD-01 adapter-fit gate report combining `engine.md` 6.1 switch criteria and C-05c conformance."""

    schema_version: Literal[1] = ADAPTER_FIT_SCHEMA_VERSION
    evaluated_at_utc: _NonEmpty
    track_decision: TrackDecision
    adapter_fit_status: AdapterFitStatus
    gd_track_may_open: bool
    gd01_conformance_passed: bool
    checks: tuple[AdapterFitCheck, ...]
    switch_report: SwitchReevaluationReport
    godot_binary: GodotBinaryStatus
    reference_conformance: ConformanceSummary | None = None
    godot_conformance: ConformanceSummary | None = None
    unverified_items: tuple[str, ...]
    required_play_physics_labels: dict[str, str]
    blocking_actions: tuple[str, ...]
    honesty_label: _NonEmpty = GD01_HONESTY_LABEL

    def check_by_code(self, code: str) -> AdapterFitCheck:
        for item in self.checks:
            if item.code == code:
                return item
        raise KeyError(f"unknown check code: {code!r}")

    def to_canonical_json(self) -> str:
        """Deterministic sorted-key JSON serialization for snapshot/evidence storage."""
        return json.dumps(self.model_dump(mode="json"), ensure_ascii=False, sort_keys=True, indent=2) + "\n"


def detect_godot_binary(candidates: Sequence[str] = ("godot4", "godot")) -> GodotBinaryStatus:
    """Probe PATH for a Godot executable without assuming or fabricating availability."""
    for name in candidates:
        found = shutil.which(name)
        if not found:
            continue
        version_out: str | None = None
        try:
            proc = subprocess.run(
                [found, "--version"],
                capture_output=True,
                text=True,
                timeout=5.0,
                check=False,
            )
            text = (proc.stdout or proc.stderr or "").strip()
            version_out = text.splitlines()[0] if text else None
        except (OSError, subprocess.SubprocessError):
            version_out = None
        return GodotBinaryStatus(
            available=True,
            binary_path=found,
            version_output=version_out,
            note=f"Godot 바이너리 확인: {found}" + (f" ({version_out})" if version_out else ""),
        )
    return GodotBinaryStatus(
        available=False,
        binary_path=None,
        version_output=None,
        note=f"호스트 PATH에서 Godot 실행 파일({', '.join(candidates)})을 찾지 못함 {UNVERIFIED_MARKER}",
    )


async def run_conformance_gate_check(
    make_client: Callable[[str], Any] = ReferenceClient,
    *,
    client_name: str = "reference",
    cases_dir: Path = CASES_DIR,
) -> ConformanceSummary:
    """Run all recorded C-05c conformance cases against `make_client` and return a structured summary."""
    cases = load_cases(cases_dir)
    present_names = {c["case"] for c in cases}
    missing = tuple(name for name in CONFORMANCE_CASES_REQUIRED if name not in present_names)

    results: list[ConformanceCaseResult] = []
    for case in cases:
        problems = await run_case(case, make_client)
        results.append(
            ConformanceCaseResult(
                case_name=case["case"],
                rules=tuple(case.get("rules", ())),
                passed=not problems,
                problems=tuple(problems),
            )
        )

    passed_count = sum(1 for r in results if r.passed)
    failed_count = len(results) - passed_count
    verified = failed_count == 0 and not missing and len(results) > 0
    if verified:
        note = f"{client_name}: C-05c 적합성 사례 {passed_count}/{len(results)}건 통과"
    else:
        note = (
            f"{client_name}: C-05c 적합성 미통과 "
            f"(통과 {passed_count}/{len(results)}, 실패 {failed_count}, 누락 {len(missing)})"
        )
    return ConformanceSummary(
        client_name=client_name,
        cases_total=len(results),
        cases_passed=passed_count,
        cases_failed=failed_count,
        missing_required_cases=missing,
        results=tuple(results),
        verified=verified,
        note=note,
    )


def _map_trigger_status(status: TriggerStatus) -> AdapterFitStatus:
    if status is TriggerStatus.MET:
        return AdapterFitStatus.PASS
    if status is TriggerStatus.NOT_MET:
        return AdapterFitStatus.FAIL
    return AdapterFitStatus.UNVERIFIED


def _ensure_unverified_tag(text: str) -> str:
    if UNVERIFIED_MARKER in text:
        return text
    return f"{text} {UNVERIFIED_MARKER}"


class GodotAdapterFitEvaluator:
    """Evaluates GD-01 adapter-fit criteria (P1/P2/T1/T2/T3 + Godot runtime + C-05c conformance)."""

    def evaluate(self, inputs: GodotAdapterInputs) -> GodotAdapterFitReport:
        """Evaluate GD-01 readiness from explicit measurements and conformance evidence."""
        headless_passed = inputs.headless_conformance_passed
        conformance_evidence = inputs.headless_conformance_evidence
        if inputs.reference_conformance is not None:
            headless_passed = inputs.reference_conformance.verified
            conformance_evidence = inputs.reference_conformance.note

        switch_report = evaluate_switch_conditions(
            s1_go_passed=inputs.s1_go_passed,
            headless_conformance_passed=headless_passed,
            mujoco_t1=inputs.mujoco_t1,
            jolt_t1=inputs.jolt_t1,
            mujoco_200=inputs.mujoco_200,
            mujoco_latency=inputs.mujoco_latency,
            jolt_latency=inputs.jolt_latency,
            webxr_real_headset=inputs.webxr_real_headset,
            godot_openxr_real_headset=inputs.godot_openxr_real_headset,
            s1_go_evidence=inputs.s1_go_evidence,
            conformance_evidence=conformance_evidence,
        )

        checks: list[AdapterFitCheck] = []
        unverified_items: list[str] = []

        for cond in (*switch_report.prerequisites, *switch_report.triggers):
            fit_status = _map_trigger_status(cond.status)
            summary = _ensure_unverified_tag(cond.summary) if fit_status is AdapterFitStatus.UNVERIFIED else cond.summary
            check = AdapterFitCheck(
                code=cond.code,  # type: ignore[arg-type]
                category=cond.kind,
                title=cond.name,
                status=fit_status,
                unverified_marker=fit_status is AdapterFitStatus.UNVERIFIED,
                summary=summary,
                evidence_refs=cond.evidence_refs,
            )
            checks.append(check)
            if fit_status is AdapterFitStatus.UNVERIFIED:
                unverified_items.append(f"{cond.code}: {summary}")

        binary = inputs.godot_binary if inputs.godot_binary is not None else detect_godot_binary()
        if binary.available:
            runtime_check = AdapterFitCheck(
                code="GD01_RUNTIME",
                category="adapter",
                title="Godot 4.x + Jolt 런타임 바이너리 가용성",
                status=AdapterFitStatus.PASS,
                unverified_marker=False,
                summary=binary.note,
                evidence_refs=(binary.binary_path,) if binary.binary_path else (),
            )
        else:
            runtime_summary = _ensure_unverified_tag(binary.note)
            runtime_check = AdapterFitCheck(
                code="GD01_RUNTIME",
                category="adapter",
                title="Godot 4.x + Jolt 런타임 바이너리 가용성",
                status=AdapterFitStatus.UNVERIFIED,
                unverified_marker=True,
                summary=runtime_summary,
                evidence_refs=(),
            )
            unverified_items.append(f"GD01_RUNTIME: {runtime_summary}")
        checks.append(runtime_check)

        gd_conf = inputs.godot_conformance
        if gd_conf is None:
            conf_summary = (
                f"Godot 클라이언트의 C-05c 적합성 15개 사례 실행 기록 없음 "
                f"(실행 방법: `uv run python -m kinetra_engine.protocol.conformance serve <사례.json>`) "
                f"{UNVERIFIED_MARKER}"
            )
            conf_check = AdapterFitCheck(
                code="GD01_CONFORMANCE",
                category="adapter",
                title="Godot 클라이언트 C-05c 적합성 15개 사례 통과",
                status=AdapterFitStatus.UNVERIFIED,
                unverified_marker=True,
                summary=conf_summary,
                evidence_refs=("packages/engine/src/kinetra_engine/protocol/conformance_cases/",),
            )
            unverified_items.append(f"GD01_CONFORMANCE: {conf_summary}")
            gd01_conformance_passed = False
        elif gd_conf.verified:
            conf_check = AdapterFitCheck(
                code="GD01_CONFORMANCE",
                category="adapter",
                title="Godot 클라이언트 C-05c 적합성 15개 사례 통과",
                status=AdapterFitStatus.PASS,
                unverified_marker=False,
                summary=gd_conf.note,
                evidence_refs=(f"conformance://{gd_conf.client_name}",),
            )
            gd01_conformance_passed = True
        else:
            conf_check = AdapterFitCheck(
                code="GD01_CONFORMANCE",
                category="adapter",
                title="Godot 클라이언트 C-05c 적합성 15개 사례 통과",
                status=AdapterFitStatus.FAIL,
                unverified_marker=False,
                summary=gd_conf.note,
                evidence_refs=(f"conformance://{gd_conf.client_name}",),
            )
            gd01_conformance_passed = False
        checks.append(conf_check)

        gd_track_may_open = switch_report.decision is TrackDecision.OPEN_GD_TRACK

        blocking_actions = list(switch_report.next_actions)
        if not binary.available:
            blocking_actions.append(f"Godot 4.x + Jolt 런타임 확보 및 헤드리스 실행 확인 {UNVERIFIED_MARKER}")
        if not gd01_conformance_passed:
            blocking_actions.append(
                f"GD 트랙 개방 후 Godot 클라이언트로 C-05c 15개 적합성 사례 실행 및 통과 확인 {UNVERIFIED_MARKER}"
            )

        if gd_track_may_open and binary.available and gd01_conformance_passed:
            overall = AdapterFitStatus.PASS
        elif switch_report.decision is TrackDecision.STAY_WEB_ONLY or (
            gd_conf is not None and not gd_conf.verified
        ):
            overall = AdapterFitStatus.FAIL
        else:
            overall = AdapterFitStatus.UNVERIFIED

        return GodotAdapterFitReport(
            evaluated_at_utc=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            track_decision=switch_report.decision,
            adapter_fit_status=overall,
            gd_track_may_open=gd_track_may_open,
            gd01_conformance_passed=gd01_conformance_passed,
            checks=tuple(checks),
            switch_report=switch_report,
            godot_binary=binary,
            reference_conformance=inputs.reference_conformance,
            godot_conformance=gd_conf,
            unverified_items=tuple(unverified_items),
            required_play_physics_labels=dict(GODOT_PLAY_PHYSICS_LABELS),
            blocking_actions=tuple(blocking_actions),
        )


def evaluate_godot_adapter_fit(inputs: GodotAdapterInputs) -> GodotAdapterFitReport:
    """Convenience function wrapping `GodotAdapterFitEvaluator().evaluate(inputs)`."""
    return GodotAdapterFitEvaluator().evaluate(inputs)


def build_repository_snapshot_inputs(
    repo_root: Path,
    *,
    run_reference_conformance: bool = True,
    s1_go_passed: bool = False,
) -> GodotAdapterInputs:
    """Assemble honest inputs from committed repository evidence (never fabricates unmeasured data).

    Uses:
    - Committed M-05 idle Linux x86-64 MuJoCo measurement summary documented in
      `docs/decisions/open-world-budget.md` (i7-7700 8 cores, load 0.28~0.61, pile-1000 RTF 0.2426,
      pile-200 RTF 1.3016).
    - Committed A0-03a Jolt JSON (`spikes/godot-jolt/results/a0-03a-main.json`) loaded honestly as
      a loaded-machine (`is_idle_measurement=False`, `estimate`) measurement.
    - Optional live execution of C-05c conformance cases against `ReferenceClient` to verify P2.
    - Host Godot binary probe via `detect_godot_binary()`.
    - T2 (real-core latency), T3 (real headset XR), and Godot client conformance remain `None`
      so the evaluator marks them `[확인 필요]`.
    """
    a003a_path = repo_root / "spikes" / "godot-jolt" / "results" / "a0-03a-main.json"
    jolt_t1: ExternalEngineMeasurement | None = None
    if a003a_path.is_file():
        jolt_t1 = load_jolt_a003a_reference(a003a_path)

    mujoco_t1 = ExternalEngineMeasurement(
        engine_name="mujoco",
        engine_version="mujoco-core 4.0.0",
        scene_label="m05-pile-1000-t1",
        n_bodies=1000,
        rtf_wall_values=(0.2416, 0.2435),
        rtf_wall_median=0.2426,
        build_or_compile_s=0.2520,
        cores_logical=8,
        load_1m_range=(0.28, 0.61),
        is_idle_measurement=True,
        source_badge="sim",
        source_ref="docs/decisions/open-world-budget.md#2.2 (m05-pile-1000-t1, Linux x86-64 i7-7700, load 0.28~0.61)",
    )
    mujoco_200 = ExternalEngineMeasurement(
        engine_name="mujoco",
        engine_version="mujoco-core 4.0.0",
        scene_label="m05-pile-200",
        n_bodies=200,
        rtf_wall_values=(1.3006, 1.3027),
        rtf_wall_median=1.3016,
        build_or_compile_s=0.0146,
        cores_logical=8,
        load_1m_range=(0.28, 0.61),
        is_idle_measurement=True,
        source_badge="sim",
        source_ref="docs/decisions/open-world-budget.md#2.2 (m05-pile-200, Linux x86-64 i7-7700, load 0.28~0.61)",
    )

    ref_summary: ConformanceSummary | None = None
    if run_reference_conformance:
        ref_summary = asyncio.run(run_conformance_gate_check(ReferenceClient, client_name="reference"))

    return GodotAdapterInputs(
        s1_go_passed=s1_go_passed,
        s1_go_evidence="V-05 #237 오픈 (S1 Go 미집계)" if not s1_go_passed else "V-05 #237 통과",
        headless_conformance_passed=ref_summary.verified if ref_summary is not None else True,
        headless_conformance_evidence=(
            ref_summary.note if ref_summary is not None else "C-05c #74 닫힘 (packages/engine/tests/test_conformance.py)"
        ),
        mujoco_t1=mujoco_t1,
        jolt_t1=jolt_t1,
        mujoco_200=mujoco_200,
        mujoco_latency=None,
        jolt_latency=None,
        webxr_real_headset=None,
        godot_openxr_real_headset=None,
        godot_binary=detect_godot_binary(),
        godot_conformance=None,
        reference_conformance=ref_summary,
    )


def evaluate_repository_godot_adapter_fit(
    repo_root: Path,
    *,
    run_reference_conformance: bool = True,
    s1_go_passed: bool = False,
) -> GodotAdapterFitReport:
    """Build repository snapshot inputs and evaluate the GD-01 adapter-fit gate."""
    inputs = build_repository_snapshot_inputs(
        repo_root,
        run_reference_conformance=run_reference_conformance,
        s1_go_passed=s1_go_passed,
    )
    return evaluate_godot_adapter_fit(inputs)


def render_markdown_summary(report: GodotAdapterFitReport) -> str:
    """Render a compact Markdown gate table suitable for `docs/decisions/godot-adapter-fit.md`."""
    lines = [
        "| 코드 | 구분 | 기준 | 판정 | 요약 |",
        "|---|---|---|---|---|",
    ]
    for check in report.checks:
        summary = check.summary.replace("|", "\\|")
        lines.append(
            f"| **{check.code}** | {check.category} | {check.title} | **{check.status.label_ko}** | {summary} |"
        )
    return "\n".join(lines) + "\n"
