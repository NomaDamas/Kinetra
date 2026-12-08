"""J-01c: Verdict-run execution protocol and client display contract.

Transport-neutral wire messages and execution/display helpers for running a Monte Carlo verdict
over the client-core boundary (`client-adapter.md` G1–G6, C7, D5, F6; `verdict-mc.md`; `verdict-budget.md`):

- Client -> Core: `VerdictRunRequest` (`type="verdict_run"`)
- Core -> Client: `VerdictProgressMessage` (`type="verdict_progress"`)
- Core -> Client: `VerdictResultMessage` (`type="verdict_result"`)
- Core -> Client: `VerdictRejectedMessage` (`type="verdict_rejected"`)
- Client display model: `VerdictDisplayCard`, `VerdictDisplayState`, `VerdictDisplayStatus`,
  `build_verdict_display_card`, `invalidate_verdict_display`, `preview_not_verdict_notice`
- Protocol execution bridge: `VerdictProtocolSession`, `execute_verdict_request`,
  `execute_verdict_request_with_samples`
- Wire codecs: `parse_verdict_client_message`, `parse_verdict_server_message`, `dump_verdict_message`

V1 / V5 / Platform-tag invariants enforced by both wire models and client display builders:
1. A verdict always requires Monte Carlo simulation over `n_samples >= 2` (`RunKind.VERDICT_SAMPLE`);
   a 1-sample preview run (`RunKind.PREVIEW`) is NEVER called a verdict and is explicitly marked
   with `PREVIEW_NOT_VERDICT_LABEL` (`"1회 실행. 판정이 아닙니다"`).
2. `VerdictResultMessage` and `VerdictDisplayCard` always carry `n_samples`, 95% Wilson CI
   (`ci_low`, `ci_high`, `ci_method="wilson_95"`), `PlatformTag` (engine.md 5.4 H1/H2/H5),
   V1 honesty labels (`VERDICT_LABEL`, `CI_LABEL`, `PLATFORM_LABEL`, plus any `not_applied` /
   `undetermined` / early-stop disclosures), and value badge `"sim"` for physical verdict numbers.
3. All ETA / wall-clock timing projections in `VerdictProgressMessage`, `SampleBudgetPlan`, and
   `VerdictDisplayCard` are strictly tagged `[추정]` (`time_badge="estimate"`) and derived from
   real measured probe/sample wall times — never hardcoded speeds or fabricated constants.
4. No gravity or liquid-density literals exist anywhere in this module; planet physics come
   exclusively from `kinetra_core.load_body` via `verdict_assumption_table`.
5. Running a verdict never mutates the `Project` (C7); editing the document transitions any
   previously valid display card to `VerdictState.INVALID` (D5: `"무효: 다시 판정해야 합니다"`).
"""

from __future__ import annotations

import math
import time
from collections.abc import Callable, Mapping, Sequence, Set
from enum import StrEnum
from typing import Annotated, Any, Literal, Union

from kinetra_core import (
    BlockedOperation,
    MAX_COMMAND_ID_LENGTH,
    PlatformTag,
    Project,
    ProjectIncomplete,
    Reason,
    ReasonCode,
    VerdictAssumptionTable,
    VerdictState,
    load_body,
    require_complete,
    verdict_assumption_table,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED
from kinetra_engine.compiler import CompileError
from kinetra_engine.parts import PartCache
from kinetra_engine.protocol.server import compile_reason
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, model_validator

from .budget import (
    DEFAULT_MAX_SAMPLES,
    DEFAULT_MIN_SAMPLES,
    DEFAULT_PROBE_SAMPLES,
    DEFAULT_TARGET_SAMPLES,
    DEFAULT_TARGET_TIME_S,
    ESTIMATE_TIME_LABEL,
    MIN_SAMPLE_FLOOR_LABEL,
    BudgetedVerdict,
    BudgetPhase,
    Clock,
    SampleBudgetPlan,
    VerdictProgress,
    VerdictTimeBudget,
    monte_carlo_with_budget,
    run_verdict_with_budget,
)
from .goal import Goal
from .mc import (
    CI_LABEL,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    RunSample,
    Verdict,
    VerdictComparisonResult,
    compare_verdicts,
    monte_carlo,
)

VERDICT_PROTOCOL_VERSION: Literal[1] = 1
"""Version of the J-01c verdict execution protocol message contract."""

MIN_VERDICT_SAMPLES: int = 2
"""Hard V1 lower bound: a single preview run (`n = 1`) is never a Monte Carlo verdict."""

# --- V1 / Client display honesty labels (aligned with `packages/ui/src/EvidenceLevel.tsx` & `verdict-mc.md`) ---

PREVIEW_NOT_VERDICT_LABEL = "1회 실행. 판정이 아닙니다"
"""Mandatory L1 notice (`client-adapter.md` F6, `EvidenceLevel.tsx`). Never hidden."""

VERDICT_INVALIDATED_LABEL = "무효: 다시 판정해야 합니다"
"""Mandatory D5 invalidation phrase (`EvidenceLevel.tsx`) shown when the project revision changes."""

VERDICT_OUT_OF_MODEL_LABEL = "모델 밖: 판정할 수 없습니다"
"""Mandatory out-of-model phrase (`EvidenceLevel.tsx`)."""

VERDICT_NO_REAL_MEASUREMENT_LABEL = "실물 검증 없음"
"""Mandatory L3 empty-state phrase (`EvidenceLevel.tsx`)."""

VERDICT_ETA_PREFIX = "[추정]"
"""Required prefix on every human-readable ETA / duration projection (`verdict-budget.md`, V5)."""

VERDICT_PROTOCOL_HONESTY_LABEL = (
    "판정 프로토콜(V1): 판정 결과는 코어의 몬테카를로 시뮬레이션(n >= 2)에서만 생성되며 "
    "클라이언트는 요청과 표시만 수행한다. 1회 미리보기 실행은 판정이 아니다"
)

VERDICT_PLATFORM_DISPLAY_LABEL = (
    "플랫폼 태그(H1/H5): 표시된 p_success와 95% Wilson 신뢰구간은 함께 기록된 플랫폼 태그에서만 유효하다. "
    "다른 플랫폼 태그의 판정과 같은 값으로 취급하지 않는다"
)

_RequestId = Annotated[str, Field(min_length=1, max_length=MAX_COMMAND_ID_LENGTH)]
_ProjectId = Annotated[str, Field(pattern=ID_PATTERN)]
_Revision = Annotated[int, Field(strict=True, ge=0)]
_FinitePositive = Annotated[float, Field(strict=True, gt=0, allow_inf_nan=False)]
_FiniteNonNeg = Annotated[float, Field(strict=True, ge=0, allow_inf_nan=False)]


class _WireMsg(BaseModel):
    """Transport-neutral wire message: ignores unknown optional fields (G5) and is immutable."""

    model_config = ConfigDict(extra="ignore", frozen=True)


class _StrictModel(BaseModel):
    """Strict local contract model: forbids unknown fields and is immutable."""

    model_config = ConfigDict(extra="forbid", frozen=True)


class VerdictExecutionMode(StrEnum):
    """How sample count is chosen for a `VerdictRunRequest`."""

    BUDGETED = "budgeted"
    FIXED_SAMPLES = "fixed_samples"


class VerdictEvidenceCode(StrEnum):
    """Evidence-level summary for client display (`EvidenceLevel.tsx` L0–L3 / none)."""

    L1_PREVIEW = "L1"
    L2_VERDICT = "L2"
    NONE_INVALID = "none_invalid"
    NONE_OUT_OF_MODEL = "none_out_of_model"


class VerdictDisplayStatus(StrEnum):
    """Outcome summary code rendered on the client verdict card."""

    FEASIBLE_FOUND = "FEASIBLE_FOUND"
    NOT_FOUND_IN_BUDGET = "NOT_FOUND_IN_BUDGET"
    UNDETERMINED = "UNDETERMINED"
    INVALID = "INVALID"
    RUNNING = "RUNNING"


# --- Wire messages: Client -> Core ------------------------------------------------------------------------------


class VerdictRunRequest(_WireMsg):
    """Client -> Core request to run a Monte Carlo verdict on the subscribed project (C7: read-only on Project).

    - `type`: `"verdict_run"`
    - `id`: caller-chosen request id (echoed in every `VerdictProgressMessage`, `VerdictResultMessage`,
      or `VerdictRejectedMessage`).
    - `project_id` / `revision`: optional target project/revision check. When `revision` is supplied and does
      not match the current document revision, the core rejects with `INVALID_COMMAND` (stale revision) rather than silently
      judging a different design.
    - `goal`: the J-02a `Goal` conditions evaluated on every Monte Carlo sample.
    - `duration_s`: simulated time [s] for each sample run.
    - `seed`: deterministic RNG seed (`0 .. MAX_SEED`).
    - `mode`:
      - `budgeted` (default): probes wall time and applies `budget` (J-04e) to choose `n_samples >= min_samples >= 2`
        and emit `[추정]` ETA progress updates.
      - `fixed_samples`: runs exactly `n_samples` (`>= 2`) samples while still streaming measured `[추정]` ETA progress.
    """

    type: Literal["verdict_run"] = "verdict_run"
    protocol_version: Literal[1] = VERDICT_PROTOCOL_VERSION
    id: _RequestId
    project_id: _ProjectId
    revision: _Revision | None = None
    goal: Goal
    duration_s: _FinitePositive
    seed: Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)] = 0
    mode: VerdictExecutionMode = VerdictExecutionMode.BUDGETED
    n_samples: Annotated[int, Field(strict=True, ge=MIN_VERDICT_SAMPLES)] | None = None
    budget: VerdictTimeBudget | None = None

    @model_validator(mode="after")
    def _validate_mode(self) -> "VerdictRunRequest":
        if self.mode is VerdictExecutionMode.FIXED_SAMPLES:
            if self.n_samples is None:
                raise ValueError("fixed_samples mode requires n_samples >= 2")
            if self.budget is not None:
                raise ValueError("fixed_samples mode cannot also specify budget; use budgeted mode")
        else:
            if self.n_samples is not None:
                raise ValueError("budgeted mode determines sample count via budget; omit n_samples or use fixed_samples")
        return self


# --- Wire messages: Core -> Client ------------------------------------------------------------------------------


class VerdictEtaDisplay(_StrictModel):
    """Human-readable and structured `[추정]` ETA payload attached to progress and display views."""

    time_badge: Literal["estimate"] = "estimate"
    estimated_total_s: _FinitePositive
    estimated_remaining_s: _FiniteNonNeg
    elapsed_s: _FiniteNonNeg
    mean_per_sample_s: _FinitePositive
    budget_s: _FinitePositive | None = None
    exceeds_budget: bool = False
    eta_text: str

    @model_validator(mode="after")
    def _requires_estimate_prefix(self) -> "VerdictEtaDisplay":
        if VERDICT_ETA_PREFIX not in self.eta_text:
            raise ValueError(f"eta_text must include the {VERDICT_ETA_PREFIX!r} marker (V5/J-04e)")
        return self


def format_eta_text(
    *,
    completed_samples: int,
    total_samples: int,
    estimated_remaining_s: float,
    estimated_total_s: float,
    phase: BudgetPhase,
    exceeds_budget: bool = False,
) -> str:
    """Format an explicit `[추정]` ETA line for client display."""
    if phase is BudgetPhase.COMPLETED:
        return f"{VERDICT_ETA_PREFIX} 완료 ({completed_samples}/{total_samples} 표본, 총 {estimated_total_s:.2f} s)"
    if phase is BudgetPhase.STOPPED_AT_BUDGET:
        return (
            f"{VERDICT_ETA_PREFIX} 시간 예산 도달로 조기 종료 "
            f"({completed_samples}/{total_samples} 표본, 총 {estimated_total_s:.2f} s)"
        )
    suffix = " · 시간 예산 초과 예상" if exceeds_budget else ""
    return (
        f"{VERDICT_ETA_PREFIX} 남은 시간 약 {estimated_remaining_s:.2f} s "
        f"(총 예상 {estimated_total_s:.2f} s, {completed_samples}/{total_samples} 표본{suffix})"
    )


class VerdictProgressMessage(_WireMsg):
    """Core -> Client streaming progress update during a verdict run.

    Carries completed/planned sample counts, progress fraction (`0..1`), measured elapsed wall time,
    and `[추정]` ETA fields (`time_badge="estimate"`, `eta_text` prefixed with `[추정]`).
    """

    type: Literal["verdict_progress"] = "verdict_progress"
    protocol_version: Literal[1] = VERDICT_PROTOCOL_VERSION
    request_id: _RequestId
    project_id: _ProjectId
    revision: _Revision
    sequence: Annotated[int, Field(strict=True, ge=1)]
    phase: BudgetPhase
    time_badge: Literal["estimate"] = "estimate"
    completed_samples: Annotated[int, Field(strict=True, ge=0)]
    total_samples: Annotated[int, Field(strict=True, ge=1)]
    progress: Annotated[float, Field(strict=True, ge=0.0, le=1.0, allow_inf_nan=False)]
    elapsed_s: _FiniteNonNeg
    mean_per_sample_s: _FinitePositive
    estimated_total_s: _FinitePositive
    estimated_remaining_s: _FiniteNonNeg
    budget_s: _FinitePositive | None = None
    exceeds_budget: bool = False
    eta_text: str
    labels: tuple[str, ...] = (ESTIMATE_TIME_LABEL,)

    @model_validator(mode="after")
    def _consistent(self) -> "VerdictProgressMessage":
        if self.completed_samples > self.total_samples:
            raise ValueError("completed_samples must be <= total_samples")
        expected = self.completed_samples / self.total_samples
        if not math.isclose(self.progress, expected, rel_tol=0.0, abs_tol=1e-12):
            raise ValueError("progress must equal completed_samples / total_samples")
        if VERDICT_ETA_PREFIX not in self.eta_text:
            raise ValueError(f"eta_text must include {VERDICT_ETA_PREFIX!r}")
        if not any(VERDICT_ETA_PREFIX in label for label in self.labels):
            raise ValueError(f"progress labels must include an {VERDICT_ETA_PREFIX!r} disclosure")
        return self


class VerdictResultMessage(_WireMsg):
    """Core -> Client final authoritative Monte Carlo verdict message.

    Directly exposes the key client-display summary fields (`n_samples`, `n_met`, `n_failed`,
    `n_undetermined`, `p_success`, `ci_low`, `ci_high`, `ci_method="wilson_95"`, `platform`,
    `honesty_labels`, `verdict_state`) alongside the complete immutable `Verdict` record and
    timing summary (`time_badge="estimate"`).

    Cross-field validation guarantees the summary fields can NEVER drift from `verdict` or
    hide V1 honesty labels, platform tags, or sample counts.
    """

    type: Literal["verdict_result"] = "verdict_result"
    protocol_version: Literal[1] = VERDICT_PROTOCOL_VERSION
    request_id: _RequestId
    project_id: _ProjectId
    revision: _Revision
    definition_hash: str
    verdict_state: Literal[VerdictState.VALID] = VerdictState.VALID
    badge: Literal["sim"] = "sim"
    is_verdict: Literal[True] = True
    n_samples: Annotated[int, Field(strict=True, ge=MIN_VERDICT_SAMPLES)]
    n_met: Annotated[int, Field(strict=True, ge=0)]
    n_failed: Annotated[int, Field(strict=True, ge=0)]
    n_undetermined: Annotated[int, Field(strict=True, ge=0)]
    p_success: float | None
    ci_low: float | None
    ci_high: float | None
    ci_method: Literal["wilson_95"] = "wilson_95"
    platform: PlatformTag
    verdict: Verdict
    plan: SampleBudgetPlan | None = None
    stopped_early: bool = False
    elapsed_s: _FiniteNonNeg
    mean_per_sample_s: _FiniteNonNeg
    time_badge: Literal["estimate"] = "estimate"
    eta_summary_text: str
    model_labels: tuple[str, ...]
    honesty_labels: tuple[str, ...]

    @model_validator(mode="after")
    def _consistent_with_verdict(self) -> "VerdictResultMessage":
        v = self.verdict
        if v.n_samples < MIN_VERDICT_SAMPLES:
            raise ValueError(f"a verdict result requires at least {MIN_VERDICT_SAMPLES} samples (V1)")
        if self.definition_hash != v.definition_hash:
            raise ValueError("definition_hash must match verdict.definition_hash")
        if (self.n_samples, self.n_met, self.n_failed, self.n_undetermined) != (
            v.n_samples,
            v.n_met,
            v.n_failed,
            v.n_undetermined,
        ):
            raise ValueError("sample counts must match verdict counts")
        if (self.p_success, self.ci_low, self.ci_high) != (v.p_success, v.ci_low, v.ci_high):
            raise ValueError("p_success and Wilson CI bounds must match verdict")
        if self.ci_method != v.ci_method:
            raise ValueError("ci_method must match verdict.ci_method")
        if self.platform != v.platform:
            raise ValueError("platform must match verdict.platform (H1)")
        if self.model_labels != v.model_labels:
            raise ValueError("model_labels must match verdict.model_labels")
        if VERDICT_ETA_PREFIX not in self.eta_summary_text:
            raise ValueError(f"eta_summary_text must contain {VERDICT_ETA_PREFIX!r}")
        for required_label in (VERDICT_LABEL, CI_LABEL, PLATFORM_LABEL):
            if required_label not in self.honesty_labels:
                raise ValueError(f"honesty_labels missing required V1 label: {required_label!r}")
        for v_label in v.labels:
            if v_label not in self.honesty_labels:
                raise ValueError(f"honesty_labels must preserve all verdict.labels (missing {v_label!r})")
        return self


class VerdictRejectedMessage(_WireMsg):
    """Core -> Client rejection of a `VerdictRunRequest` with structured `Reason`s (C3)."""

    type: Literal["verdict_rejected"] = "verdict_rejected"
    protocol_version: Literal[1] = VERDICT_PROTOCOL_VERSION
    request_id: _RequestId
    project_id: _ProjectId
    reasons: Annotated[tuple[Reason, ...], Field(min_length=1)]


VerdictClientMessage = Annotated[Union[VerdictRunRequest], Field(discriminator="type")]
VerdictServerMessage = Annotated[
    Union[VerdictProgressMessage, VerdictResultMessage, VerdictRejectedMessage],
    Field(discriminator="type"),
]

_CLIENT_ADAPTER = TypeAdapter(VerdictClientMessage)
_SERVER_ADAPTER = TypeAdapter(VerdictServerMessage)


def parse_verdict_client_message(raw: str | bytes | Mapping[str, Any]) -> VerdictRunRequest:
    """Validate a JSON string/bytes/dict as a `VerdictClientMessage`."""
    if isinstance(raw, (str, bytes)):
        return _CLIENT_ADAPTER.validate_json(raw)
    return _CLIENT_ADAPTER.validate_python(raw)


def parse_verdict_server_message(
    raw: str | bytes | Mapping[str, Any],
) -> VerdictProgressMessage | VerdictResultMessage | VerdictRejectedMessage:
    """Validate a JSON string/bytes/dict as a `VerdictServerMessage`."""
    if isinstance(raw, (str, bytes)):
        return _SERVER_ADAPTER.validate_json(raw)
    return _SERVER_ADAPTER.validate_python(raw)


def dump_verdict_message(message: BaseModel) -> str:
    """Serialize any verdict protocol message to canonical JSON text for WebSocket transport."""
    return message.model_dump_json()


# --- Client Display Contract ------------------------------------------------------------------------------------


class PlatformDisplaySummary(_StrictModel):
    """Compact platform tag representation rendered on the client verdict card (H1/H5)."""

    os: str
    arch: str
    engine: str
    engine_version: str
    python: str
    numpy: str
    integrator: str
    timestep_s: float
    core_commit: str
    short_tag: str
    platform: PlatformTag


def summarize_platform(platform: PlatformTag) -> PlatformDisplaySummary:
    """Build a deterministic human-readable platform tag summary from `PlatformTag`."""
    os_kind = platform.os.kind
    arch = platform.cpu.architecture
    engine_name = platform.engine.name
    engine_ver = platform.engine.version
    integrator = platform.compute.integrator
    short = f"{os_kind}/{arch} · {engine_name} {engine_ver} · {integrator}"
    return PlatformDisplaySummary(
        os=os_kind,
        arch=arch,
        engine=engine_name,
        engine_version=engine_ver,
        python=platform.runtime.python,
        numpy=platform.runtime.numpy,
        integrator=integrator,
        timestep_s=platform.compute.timestep_s,
        core_commit=platform.core_build.commit,
        short_tag=short,
        platform=platform,
    )


class PreviewDisplayNotice(_StrictModel):
    """Explicit L1 preview banner contract: a single preview run is NEVER shown as a verdict (V1, F6)."""

    evidence_level: Literal["L1"] = "L1"
    is_verdict: Literal[False] = False
    badge: Literal["sim"] = "sim"
    phrase: Literal["1회 실행. 판정이 아닙니다"] = PREVIEW_NOT_VERDICT_LABEL
    run_id: str | None = None
    n_samples: Literal[1] = 1


def preview_not_verdict_notice(run_id: str | None = None) -> PreviewDisplayNotice:
    """Construct the mandatory L1 preview disclaimer (`client-adapter.md` F6)."""
    return PreviewDisplayNotice(run_id=run_id)


class VerdictDisplayCard(_StrictModel):
    """Client-side display view model derived strictly from core `VerdictResultMessage` (never computed by client).

    Contains every element required by V1, `client-adapter.md` D4/D5/F6, `verdict-mc.md`, and `verdict-budget.md`:
    - `verdict_state`: `valid` (while revision matches) or `invalid` (after document edit, D5).
    - `evidence_level`: `L2` when valid, `none_invalid` when invalidated.
    - `status`: `FEASIBLE_FOUND` (`n_met > 0`), `NOT_FOUND_IN_BUDGET` (`n_met == 0 and n_failed > 0`),
      `UNDETERMINED` (`n_met == 0 and n_failed == 0`), or `INVALID` after document edit.
    - `p_success`, `ci_low`, `ci_high`, `ci_method="wilson_95"`, `p_success_text`, `ci_text`.
    - `n_samples`, `n_met`, `n_failed`, `n_undetermined`.
    - `platform_summary` (full `PlatformTag` + compact `short_tag`, H1/H5).
    - `sampled`, `not_applied` (honest disclosure of shaken vs unshaken assumptions).
    - `honesty_labels` and `model_labels`.
    - `eta_summary_text` (carrying `[추정]`, `time_badge="estimate"`).
    - `l3_empty_notice`: always states `"실물 검증 없음"` until real-world measurements exist.
    """

    request_id: _RequestId
    project_id: _ProjectId
    revision: _Revision
    definition_hash: str
    verdict_state: VerdictState
    evidence_level: VerdictEvidenceCode
    status: VerdictDisplayStatus
    is_weak_evidence: bool
    badge: Literal["sim"] = "sim"
    n_samples: Annotated[int, Field(strict=True, ge=MIN_VERDICT_SAMPLES)]
    n_met: Annotated[int, Field(strict=True, ge=0)]
    n_failed: Annotated[int, Field(strict=True, ge=0)]
    n_undetermined: Annotated[int, Field(strict=True, ge=0)]
    p_success: float | None
    ci_low: float | None
    ci_high: float | None
    ci_method: Literal["wilson_95"] = "wilson_95"
    p_success_text: str
    ci_text: str
    platform_summary: PlatformDisplaySummary
    sampled: tuple[str, ...]
    not_applied: tuple[str, ...]
    stopped_early: bool
    time_badge: Literal["estimate"] = "estimate"
    eta_summary_text: str
    model_labels: tuple[str, ...]
    honesty_labels: tuple[str, ...]
    invalidation_notice: str | None = None
    l3_empty_notice: Literal["실물 검증 없음"] = VERDICT_NO_REAL_MEASUREMENT_LABEL

    @model_validator(mode="after")
    def _validate_display_invariants(self) -> "VerdictDisplayCard":
        if self.n_met + self.n_failed + self.n_undetermined != self.n_samples:
            raise ValueError("display sample counts must sum to n_samples")
        if VERDICT_ETA_PREFIX not in self.eta_summary_text:
            raise ValueError(f"eta_summary_text must include {VERDICT_ETA_PREFIX!r}")
        if self.verdict_state is VerdictState.INVALID:
            if self.evidence_level is not VerdictEvidenceCode.NONE_INVALID:
                raise ValueError("invalidated display card must use evidence_level=none_invalid")
            if self.status is not VerdictDisplayStatus.INVALID:
                raise ValueError("invalidated display card must use status=INVALID")
            if self.invalidation_notice != VERDICT_INVALIDATED_LABEL:
                raise ValueError("invalidated display card must carry VERDICT_INVALIDATED_LABEL")
        elif self.verdict_state is VerdictState.VALID:
            if self.evidence_level is not VerdictEvidenceCode.L2_VERDICT:
                raise ValueError("valid display card must use evidence_level=L2")
            if self.invalidation_notice is not None:
                raise ValueError("valid display card must not carry invalidation_notice")
        else:
            raise ValueError("VerdictDisplayCard represents a valid or invalidated verdict, not VerdictState.NONE")
        return self


def _classify_display_status(verdict: Verdict) -> tuple[VerdictDisplayStatus, bool]:
    """Derive card status and weak-evidence flag from a Monte Carlo `Verdict`."""
    determined = verdict.n_met + verdict.n_failed
    if determined == 0:
        return VerdictDisplayStatus.UNDETERMINED, True
    if verdict.n_met > 0:
        return VerdictDisplayStatus.FEASIBLE_FOUND, False
    return VerdictDisplayStatus.NOT_FOUND_IN_BUDGET, True


def build_verdict_display_card(result: VerdictResultMessage) -> VerdictDisplayCard:
    """Convert a core `VerdictResultMessage` into a client-ready `VerdictDisplayCard`."""
    v = result.verdict
    status, weak = _classify_display_status(v)
    if v.p_success is None or v.ci_low is None or v.ci_high is None:
        p_text = "판단 불가 (유효 표본 0개)"
        ci_text = "95% Wilson CI: 계산 불가 (판단된 표본 없음)"
    else:
        p_text = f"{v.p_success * 100.0:.1f}% ({v.n_met}/{v.n_met + v.n_failed})"
        ci_text = f"95% Wilson CI [{v.ci_low * 100.0:.1f}%, {v.ci_high * 100.0:.1f}%] (n={v.n_samples})"
    return VerdictDisplayCard(
        request_id=result.request_id,
        project_id=result.project_id,
        revision=result.revision,
        definition_hash=result.definition_hash,
        verdict_state=VerdictState.VALID,
        evidence_level=VerdictEvidenceCode.L2_VERDICT,
        status=status,
        is_weak_evidence=weak,
        n_samples=result.n_samples,
        n_met=result.n_met,
        n_failed=result.n_failed,
        n_undetermined=result.n_undetermined,
        p_success=result.p_success,
        ci_low=result.ci_low,
        ci_high=result.ci_high,
        ci_method=result.ci_method,
        p_success_text=p_text,
        ci_text=ci_text,
        platform_summary=summarize_platform(result.platform),
        sampled=v.sampled,
        not_applied=v.not_applied,
        stopped_early=result.stopped_early,
        eta_summary_text=result.eta_summary_text,
        model_labels=result.model_labels,
        honesty_labels=result.honesty_labels,
        invalidation_notice=None,
    )


def invalidate_verdict_display(card: VerdictDisplayCard) -> VerdictDisplayCard:
    """Transition a previously valid `VerdictDisplayCard` to `VerdictState.INVALID` on document edit (D5)."""
    return VerdictDisplayCard(
        request_id=card.request_id,
        project_id=card.project_id,
        revision=card.revision,
        definition_hash=card.definition_hash,
        verdict_state=VerdictState.INVALID,
        evidence_level=VerdictEvidenceCode.NONE_INVALID,
        status=VerdictDisplayStatus.INVALID,
        is_weak_evidence=True,
        n_samples=card.n_samples,
        n_met=card.n_met,
        n_failed=card.n_failed,
        n_undetermined=card.n_undetermined,
        p_success=card.p_success,
        ci_low=card.ci_low,
        ci_high=card.ci_high,
        ci_method=card.ci_method,
        p_success_text=card.p_success_text,
        ci_text=card.ci_text,
        platform_summary=card.platform_summary,
        sampled=card.sampled,
        not_applied=card.not_applied,
        stopped_early=card.stopped_early,
        eta_summary_text=card.eta_summary_text,
        model_labels=card.model_labels,
        honesty_labels=card.honesty_labels,
        invalidation_notice=VERDICT_INVALIDATED_LABEL,
    )


class VerdictDisplayState(_StrictModel):
    """Mutable-free snapshot of a client's verdict panel state driven solely by protocol messages.

    - Before any verdict: `verdict_state=VerdictState.NONE`, `active_request_id=None`, `card=None`.
    - While running: `active_request_id` set, `latest_progress` updated with `[추정]` ETA.
    - On `VerdictResultMessage`: `verdict_state=VerdictState.VALID`, `card` built from result, `last_result` stored.
    - On `VerdictRejectedMessage`: `last_rejection` populated; previous card unchanged.
    - On document revision change (`on_document_revision`): any valid card becomes `INVALID` (D5).
    """

    project_id: _ProjectId
    document_revision: _Revision = 0
    verdict_state: VerdictState = VerdictState.NONE
    active_request_id: _RequestId | None = None
    latest_progress: VerdictProgressMessage | None = None
    card: VerdictDisplayCard | None = None
    last_result: VerdictResultMessage | None = None
    last_rejection: VerdictRejectedMessage | None = None
    preview_notice: PreviewDisplayNotice = Field(default_factory=preview_not_verdict_notice)


class VerdictClientDisplayController:
    """Headless client state machine for the verdict protocol (G1: transport-neutral, no UI framework).

    Consumes `VerdictServerMessage`s (or raw JSON strings) and document revision updates (`D5`),
    producing immutable `VerdictDisplayState` snapshots and checking platform-tag comparability (`H5`).
    """

    def __init__(self, project_id: str, revision: int = 0) -> None:
        self._state = VerdictDisplayState(project_id=project_id, document_revision=revision)
        self._progress_history: list[VerdictProgressMessage] = []

    @property
    def state(self) -> VerdictDisplayState:
        return self._state

    @property
    def progress_history(self) -> tuple[VerdictProgressMessage, ...]:
        return tuple(self._progress_history)

    def apply_raw(self, raw: str | bytes | Mapping[str, Any]) -> VerdictDisplayState:
        """Parse and apply one incoming server wire message."""
        return self.apply_message(parse_verdict_server_message(raw))

    def apply_message(
        self,
        message: VerdictProgressMessage | VerdictResultMessage | VerdictRejectedMessage,
    ) -> VerdictDisplayState:
        """Apply one validated core->client verdict protocol message."""
        if message.project_id != self._state.project_id:
            raise ValueError(
                f"message project_id {message.project_id!r} does not match subscribed {self._state.project_id!r}"
            )
        if isinstance(message, VerdictProgressMessage):
            if self._progress_history and self._progress_history[-1].request_id == message.request_id:
                if message.sequence <= self._progress_history[-1].sequence:
                    raise ValueError(
                        f"non-monotonic verdict_progress sequence {message.sequence} "
                        f"after {self._progress_history[-1].sequence}"
                    )
            else:
                self._progress_history = []
            self._progress_history.append(message)
            self._state = self._state.model_copy(
                update={
                    "active_request_id": message.request_id,
                    "latest_progress": message,
                    "last_rejection": None,
                }
            )
            return self._state

        if isinstance(message, VerdictResultMessage):
            card = build_verdict_display_card(message)
            verdict_state = VerdictState.VALID
            # If the document already moved past the judged revision (D5), mark invalid immediately.
            if message.revision != self._state.document_revision:
                card = invalidate_verdict_display(card)
                verdict_state = VerdictState.INVALID
            self._state = self._state.model_copy(
                update={
                    "verdict_state": verdict_state,
                    "active_request_id": None if self._state.active_request_id == message.request_id else self._state.active_request_id,
                    "card": card,
                    "last_result": message,
                    "last_rejection": None,
                }
            )
            return self._state

        if isinstance(message, VerdictRejectedMessage):
            self._state = self._state.model_copy(
                update={
                    "active_request_id": None if self._state.active_request_id == message.request_id else self._state.active_request_id,
                    "last_rejection": message,
                }
            )
            return self._state

        raise TypeError(f"unsupported verdict server message: {message!r}")

    def on_document_revision(self, new_revision: int) -> VerdictDisplayState:
        """Handle an `applied` revision change on the document channel (D5 invalidation)."""
        if new_revision < self._state.document_revision:
            raise ValueError(f"revision cannot decrease from {self._state.document_revision} to {new_revision}")
        if new_revision == self._state.document_revision:
            return self._state
        card = self._state.card
        verdict_state = self._state.verdict_state
        if card is not None and card.verdict_state is VerdictState.VALID:
            card = invalidate_verdict_display(card)
            verdict_state = VerdictState.INVALID
        self._state = self._state.model_copy(
            update={
                "document_revision": new_revision,
                "verdict_state": verdict_state,
                "card": card,
            }
        )
        return self._state

    def compare_with(self, other: VerdictResultMessage) -> VerdictComparisonResult:
        """Compare the currently displayed verdict with `other` under H2/H5 platform-tag rules."""
        if self._state.last_result is None:
            raise ValueError("no verdict result is currently displayed")
        return compare_verdicts(self._state.last_result.verdict, other.verdict)


# --- Core Execution Engine for Verdict Protocol -----------------------------------------------------------------


def _dedupe_labels(groups: Sequence[Sequence[str]]) -> tuple[str, ...]:
    seen: dict[str, None] = {}
    for group in groups:
        for label in group:
            seen[label] = None
    return tuple(seen)


def _progress_message_from_budget_event(
    *,
    request: VerdictRunRequest,
    revision: int,
    sequence: int,
    ev: VerdictProgress,
) -> VerdictProgressMessage:
    eta_text = format_eta_text(
        completed_samples=ev.completed_samples,
        total_samples=ev.total_samples,
        estimated_remaining_s=ev.estimated_remaining_s,
        estimated_total_s=ev.estimated_total_s,
        phase=ev.phase,
        exceeds_budget=ev.exceeds_budget,
    )
    return VerdictProgressMessage(
        request_id=request.id,
        project_id=request.project_id,
        revision=revision,
        sequence=sequence,
        phase=ev.phase,
        completed_samples=ev.completed_samples,
        total_samples=ev.total_samples,
        progress=ev.progress,
        elapsed_s=ev.elapsed_s,
        mean_per_sample_s=ev.mean_per_sample_s,
        estimated_total_s=ev.estimated_total_s,
        estimated_remaining_s=ev.estimated_remaining_s,
        budget_s=ev.budget_s,
        exceeds_budget=ev.exceeds_budget,
        eta_text=eta_text,
        labels=(ESTIMATE_TIME_LABEL, MIN_SAMPLE_FLOOR_LABEL),
    )


def _result_message_from_budgeted(
    *,
    request: VerdictRunRequest,
    revision: int,
    budgeted: BudgetedVerdict,
) -> VerdictResultMessage:
    v = budgeted.verdict
    final_phase = BudgetPhase.STOPPED_AT_BUDGET if budgeted.stopped_early else BudgetPhase.COMPLETED
    eta_summary = format_eta_text(
        completed_samples=budgeted.completed_samples,
        total_samples=budgeted.planned_samples,
        estimated_remaining_s=0.0,
        estimated_total_s=max(budgeted.elapsed_s, 1e-9),
        phase=final_phase,
        exceeds_budget=budgeted.plan.exceeds_budget,
    )
    honesty_labels = _dedupe_labels(
        (
            v.labels,
            budgeted.labels,
            (VERDICT_PROTOCOL_HONESTY_LABEL, VERDICT_PLATFORM_DISPLAY_LABEL),
        )
    )
    return VerdictResultMessage(
        request_id=request.id,
        project_id=request.project_id,
        revision=revision,
        definition_hash=v.definition_hash,
        n_samples=v.n_samples,
        n_met=v.n_met,
        n_failed=v.n_failed,
        n_undetermined=v.n_undetermined,
        p_success=v.p_success,
        ci_low=v.ci_low,
        ci_high=v.ci_high,
        ci_method=v.ci_method,
        platform=v.platform,
        verdict=v,
        plan=budgeted.plan,
        stopped_early=budgeted.stopped_early,
        elapsed_s=budgeted.elapsed_s,
        mean_per_sample_s=budgeted.mean_per_sample_s,
        eta_summary_text=eta_summary,
        model_labels=v.model_labels,
        honesty_labels=honesty_labels,
    )


def _reject_request(
    request: VerdictRunRequest,
    code: ReasonCode,
    message: str,
) -> VerdictRejectedMessage:
    return VerdictRejectedMessage(
        request_id=request.id,
        project_id=request.project_id,
        reasons=(Reason(code=code, message=message, ids=()),),
    )


def _run_fixed_samples_with_progress(
    *,
    request: VerdictRunRequest,
    revision: int,
    n_samples: int,
    run_one: RunSample,
    table: VerdictAssumptionTable,
    applied: Set[str],
    on_message: Callable[[VerdictProgressMessage], None] | None,
    clock: Clock,
) -> tuple[tuple[VerdictProgressMessage, ...], VerdictResultMessage]:
    """Execute a fixed-sample (`n_samples >= 2`) verdict while emitting measured `[추정]` ETA progress."""
    progress_messages: list[VerdictProgressMessage] = []
    sample_durations: list[float] = []
    t_run_start = clock()

    def timed_sample(i: int, values: Mapping[str, float]):
        t0 = clock()
        res = run_one(i, values)
        dt = max(clock() - t0, 0.0)
        sample_durations.append(dt)
        completed = len(sample_durations)
        elapsed = max(clock() - t_run_start, 0.0)
        mean_s = max(sum(sample_durations) / completed, 1e-9)
        remaining_samples = n_samples - completed
        remaining_s = max(0.0, mean_s * remaining_samples)
        est_total_s = max(elapsed + remaining_s, mean_s * n_samples, 1e-9)
        phase = BudgetPhase.COMPLETED if completed == n_samples else (
            BudgetPhase.PLANNED if completed == 1 else BudgetPhase.RUNNING
        )
        eta_text = format_eta_text(
            completed_samples=completed,
            total_samples=n_samples,
            estimated_remaining_s=remaining_s,
            estimated_total_s=est_total_s,
            phase=phase,
            exceeds_budget=False,
        )
        msg = VerdictProgressMessage(
            request_id=request.id,
            project_id=request.project_id,
            revision=revision,
            sequence=completed,
            phase=phase,
            completed_samples=completed,
            total_samples=n_samples,
            progress=completed / n_samples,
            elapsed_s=elapsed,
            mean_per_sample_s=mean_s,
            estimated_total_s=est_total_s,
            estimated_remaining_s=remaining_s,
            budget_s=None,
            exceeds_budget=False,
            eta_text=eta_text,
            labels=(ESTIMATE_TIME_LABEL, MIN_SAMPLE_FLOOR_LABEL),
        )
        progress_messages.append(msg)
        if on_message is not None:
            on_message(msg)
        return res

    verdict = monte_carlo(
        table,
        request.goal,
        n=n_samples,
        seed=request.seed,
        duration_s=request.duration_s,
        applied=applied,
        run_sample=timed_sample,
    )
    total_elapsed = max(clock() - t_run_start, 0.0)
    mean_per_sample = sum(sample_durations) / len(sample_durations)
    eta_summary = format_eta_text(
        completed_samples=n_samples,
        total_samples=n_samples,
        estimated_remaining_s=0.0,
        estimated_total_s=max(total_elapsed, 1e-9),
        phase=BudgetPhase.COMPLETED,
        exceeds_budget=False,
    )
    honesty_labels = _dedupe_labels(
        (
            verdict.labels,
            (ESTIMATE_TIME_LABEL, MIN_SAMPLE_FLOOR_LABEL, VERDICT_PROTOCOL_HONESTY_LABEL, VERDICT_PLATFORM_DISPLAY_LABEL),
        )
    )
    result_msg = VerdictResultMessage(
        request_id=request.id,
        project_id=request.project_id,
        revision=revision,
        definition_hash=verdict.definition_hash,
        n_samples=verdict.n_samples,
        n_met=verdict.n_met,
        n_failed=verdict.n_failed,
        n_undetermined=verdict.n_undetermined,
        p_success=verdict.p_success,
        ci_low=verdict.ci_low,
        ci_high=verdict.ci_high,
        ci_method=verdict.ci_method,
        platform=verdict.platform,
        verdict=verdict,
        plan=None,
        stopped_early=False,
        elapsed_s=total_elapsed,
        mean_per_sample_s=mean_per_sample,
        eta_summary_text=eta_summary,
        model_labels=verdict.model_labels,
        honesty_labels=honesty_labels,
    )
    return tuple(progress_messages), result_msg


def execute_verdict_request_with_samples(
    request: VerdictRunRequest,
    *,
    table: VerdictAssumptionTable,
    revision: int,
    applied: Set[str],
    run_sample: RunSample,
    on_progress: Callable[[VerdictProgressMessage], None] | None = None,
    clock: Clock = time.perf_counter,
) -> tuple[tuple[VerdictProgressMessage, ...], VerdictResultMessage | VerdictRejectedMessage]:
    """Execute a `VerdictRunRequest` using an injected `RunSample` stream provider.

    Validates revision matching, runs Monte Carlo sampling (`budgeted` or `fixed_samples`), streams
    `VerdictProgressMessage`s with `[추정]` ETA, and returns `(progress_messages, final_message)`.
    Never mutates the project; refuses preview runs (`RunKind.PREVIEW`) and cross-platform samples.
    """
    if request.revision is not None and request.revision != revision:
        return (
            (),
            _reject_request(
                request,
                ReasonCode.INVALID_COMMAND,
                f"requested revision {request.revision}, but document is at revision {revision}",
            ),
        )

    try:
        if request.mode is VerdictExecutionMode.FIXED_SAMPLES:
            assert request.n_samples is not None
            return _run_fixed_samples_with_progress(
                request=request,
                revision=revision,
                n_samples=request.n_samples,
                run_one=run_sample,
                table=table,
                applied=applied,
                on_message=on_progress,
                clock=clock,
            )

        progress_messages: list[VerdictProgressMessage] = []

        def handle_budget_progress(ev: VerdictProgress) -> None:
            msg = _progress_message_from_budget_event(
                request=request,
                revision=revision,
                sequence=len(progress_messages) + 1,
                ev=ev,
            )
            progress_messages.append(msg)
            if on_progress is not None:
                on_progress(msg)

        budgeted = monte_carlo_with_budget(
            table,
            request.goal,
            seed=request.seed,
            duration_s=request.duration_s,
            applied=applied,
            run_sample=run_sample,
            budget=request.budget or VerdictTimeBudget(),
            on_progress=handle_budget_progress,
            clock=clock,
        )
        return tuple(progress_messages), _result_message_from_budgeted(
            request=request,
            revision=revision,
            budgeted=budgeted,
        )
    except ValueError as exc:
        return (), _reject_request(request, ReasonCode.INVALID_COMMAND, str(exc))


def execute_verdict_request(
    project: Project,
    request: VerdictRunRequest,
    *,
    revision: int,
    cache: PartCache | None = None,
    on_progress: Callable[[VerdictProgressMessage], None] | None = None,
    clock: Clock = time.perf_counter,
) -> tuple[tuple[VerdictProgressMessage, ...], VerdictResultMessage | VerdictRejectedMessage]:
    """Execute a `VerdictRunRequest` on a real `Project` via the MuJoCo engine (`run_verdict` / `run_verdict_with_budget`).

    - Checks revision match (`INVALID_COMMAND` with stale-revision reason) and project completeness (`ProjectIncomplete`) before running.
    - Maps compiler refusals (`CompileError`) to structured `VerdictRejectedMessage` (`compile_reason`).
    - Streams `VerdictProgressMessage`s with measured `[추정]` ETA and returns the authoritative
      `VerdictResultMessage` carrying `n_samples`, 95% Wilson CI, `PlatformTag`, and V1 honesty labels.
    - Never mutates `project` (C7); `project_hash(project)` is unchanged before and after execution.
    """
    if request.revision is not None and request.revision != revision:
        return (
            (),
            _reject_request(
                request,
                ReasonCode.INVALID_COMMAND,
                f"requested revision {request.revision}, but document is at revision {revision}",
            ),
        )
    try:
        require_complete(project, BlockedOperation.VERDICT)
    except ProjectIncomplete as exc:
        return (), VerdictRejectedMessage(
            request_id=request.id,
            project_id=request.project_id,
            reasons=exc.reasons,
        )

    try:
        if request.mode is VerdictExecutionMode.FIXED_SAMPLES:
            assert request.n_samples is not None
            table = verdict_assumption_table(project.assumptions, load_body(project.world.planet), project.design)
            from kinetra_core import RunKind
            from kinetra_engine.run import PreviewRun
            from .mc import ENGINE_APPLIED, _consumed_bindings

            applied = set(ENGINE_APPLIED) | {a.key for a in project.assumptions.assumptions if a.binding is not None}

            def engine_sample(i: int, values: Mapping[str, float]):
                run = PreviewRun(
                    project,
                    run_id=f"verdict-{request.seed}-{i}",
                    project_id=request.project_id,
                    revision=revision,
                    duration_s=request.duration_s,
                    seed=request.seed,
                    kind=RunKind.VERDICT_SAMPLE,
                    frame_every_ticks=1,
                    cache=cache,
                    ground_friction=values["ground_friction"],
                    assumption_values=values,
                )
                applied.intersection_update(ENGINE_APPLIED | _consumed_bindings(project, run.compiled, request.duration_s))
                stream = list(run)
                return run.started, stream[:-1], stream[-1]

            return _run_fixed_samples_with_progress(
                request=request,
                revision=revision,
                n_samples=request.n_samples,
                run_one=engine_sample,
                table=table,
                applied=applied,
                on_message=on_progress,
                clock=clock,
            )

        progress_messages: list[VerdictProgressMessage] = []

        def handle_budget_progress(ev: VerdictProgress) -> None:
            msg = _progress_message_from_budget_event(
                request=request,
                revision=revision,
                sequence=len(progress_messages) + 1,
                ev=ev,
            )
            progress_messages.append(msg)
            if on_progress is not None:
                on_progress(msg)

        budgeted = run_verdict_with_budget(
            project,
            request.goal,
            seed=request.seed,
            duration_s=request.duration_s,
            project_id=request.project_id,
            revision=revision,
            budget=request.budget or VerdictTimeBudget(),
            on_progress=handle_budget_progress,
            cache=cache,
            clock=clock,
        )
        return tuple(progress_messages), _result_message_from_budgeted(
            request=request,
            revision=revision,
            budgeted=budgeted,
        )
    except CompileError as exc:
        return (), VerdictRejectedMessage(
            request_id=request.id,
            project_id=request.project_id,
            reasons=(compile_reason(exc),),
        )
    except ValueError as exc:
        return (), _reject_request(request, ReasonCode.INVALID_COMMAND, str(exc))


class VerdictProtocolSession:
    """In-process transport-neutral broker pairing core verdict execution with a `VerdictClientDisplayController`.

    Serializes every message through JSON (`dump_verdict_message` -> `parse_verdict_*_message`) so tests
    and headless adapters exercise the exact wire contract end to end without needing a separate socket.
    """

    def __init__(
        self,
        *,
        project_id: str,
        project: Project,
        revision: int = 0,
        cache: PartCache | None = None,
        clock: Clock = time.perf_counter,
    ) -> None:
        self.project_id = project_id
        self._project = project
        self._revision = revision
        self._cache = cache
        self._clock = clock
        self.client = VerdictClientDisplayController(project_id=project_id, revision=revision)
        self.wire_log: list[str] = []

    @property
    def project(self) -> Project:
        return self._project

    @property
    def revision(self) -> int:
        return self._revision

    def update_project(self, project: Project, *, revision: int) -> VerdictDisplayState:
        """Record a new document revision (D5: invalidates any prior valid verdict on the client)."""
        if revision <= self._revision:
            raise ValueError(f"new revision {revision} must be > current revision {self._revision}")
        self._project = project
        self._revision = revision
        return self.client.on_document_revision(revision)

    def submit(
        self,
        request: VerdictRunRequest | str | Mapping[str, Any],
    ) -> VerdictResultMessage | VerdictRejectedMessage:
        """Serialize request -> execute on core -> stream progress JSON -> deliver result JSON to client."""
        if isinstance(request, VerdictRunRequest):
            raw_req = dump_verdict_message(request)
        elif isinstance(request, str):
            raw_req = request
        else:
            raw_req = dump_verdict_message(parse_verdict_client_message(request))

        self.wire_log.append(raw_req)
        parsed_req = parse_verdict_client_message(raw_req)

        if parsed_req.project_id != self.project_id:
            rejected = _reject_request(
                parsed_req,
                ReasonCode.INVALID_COMMAND,
                f"unknown project_id {parsed_req.project_id!r}; session serves {self.project_id!r}",
            )
            raw_rej = dump_verdict_message(rejected)
            self.wire_log.append(raw_rej)
            return rejected

        def forward_progress(msg: VerdictProgressMessage) -> None:
            raw_prog = dump_verdict_message(msg)
            self.wire_log.append(raw_prog)
            self.client.apply_raw(raw_prog)

        _, final_msg = execute_verdict_request(
            self._project,
            parsed_req,
            revision=self._revision,
            cache=self._cache,
            on_progress=forward_progress,
            clock=self._clock,
        )
        raw_final = dump_verdict_message(final_msg)
        self.wire_log.append(raw_final)
        self.client.apply_raw(raw_final)
        return final_msg


__all__ = [
    "DEFAULT_MAX_SAMPLES",
    "DEFAULT_MIN_SAMPLES",
    "DEFAULT_PROBE_SAMPLES",
    "DEFAULT_TARGET_SAMPLES",
    "DEFAULT_TARGET_TIME_S",
    "MIN_VERDICT_SAMPLES",
    "PREVIEW_NOT_VERDICT_LABEL",
    "VERDICT_ETA_PREFIX",
    "VERDICT_INVALIDATED_LABEL",
    "VERDICT_NO_REAL_MEASUREMENT_LABEL",
    "VERDICT_OUT_OF_MODEL_LABEL",
    "VERDICT_PLATFORM_DISPLAY_LABEL",
    "VERDICT_PROTOCOL_HONESTY_LABEL",
    "VERDICT_PROTOCOL_VERSION",
    "PlatformDisplaySummary",
    "PreviewDisplayNotice",
    "VerdictClientDisplayController",
    "VerdictClientMessage",
    "VerdictDisplayCard",
    "VerdictDisplayState",
    "VerdictDisplayStatus",
    "VerdictEtaDisplay",
    "VerdictEvidenceCode",
    "VerdictExecutionMode",
    "VerdictProgressMessage",
    "VerdictProtocolSession",
    "VerdictRejectedMessage",
    "VerdictResultMessage",
    "VerdictRunRequest",
    "VerdictServerMessage",
    "build_verdict_display_card",
    "dump_verdict_message",
    "execute_verdict_request",
    "execute_verdict_request_with_samples",
    "format_eta_text",
    "invalidate_verdict_display",
    "parse_verdict_client_message",
    "parse_verdict_server_message",
    "preview_not_verdict_notice",
    "summarize_platform",
]
