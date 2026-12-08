"""Data models for the server-resimulated asynchronous leaderboard (N-01, #262).

Implements the platform-tag and honesty rules from `docs/decisions/engine.md` 5.4 (H1–H5) and `docs/plan/values.md` (V1, V4):

- **V1 (Honest judgment)**: Scores come exclusively from server-side Monte Carlo re-simulation (`n_samples >= 2`,
  95% Wilson CI, `badge="sim"`). A single preview run is never accepted as a leaderboard score, and client-reported
  scores are never trusted or copied into official entries.
- **H1 (Platform tag)**: Every trajectory hash and server verdict carries its 8-component `PlatformTag`. Untagged
  hashes are refused (`UntaggedTrajectory`).
- **H2 (Reproduction comparison)**: Trajectory hashes are compared only when platform tags are equal (`match`,
  `mismatch`); differing tags yield `not_comparable` without comparing hashes.
- **H3 (Reference platform)**: Official leaderboard scoring runs only on the configured reference platform
  (Linux x86-64, pinned container image digest in strict H3 mode, pinned engine/runtime/core_build/threads).
  Non-reference hosts are refused with `ReferencePlatformError`.
- **H4 & H5 (Cross-platform local results)**: When a submitter attaches a local result produced under a different
  platform tag, its `p_success` is recorded strictly as `"비교"` (`VerificationStatus.CROSS_PLATFORM_COMPARISON`)
  alongside the numeric difference; it is never equated to the server value or used for ranking.
"""

from __future__ import annotations

import hashlib
import json
import math
from datetime import datetime, timezone
from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BODY_IDS,
    CoreBuildTag,
    EngineTag,
    PlatformTag,
    Project,
    RecordedControl,
    RuntimeTag,
    ThreadTag,
    TrajectoryComparison,
    TrajectoryEvidence,
    UntaggedTrajectory,
    VerdictAssumptionTable,
    project_hash,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED

Z_95 = 1.959963984540054
"""Two-sided 95% standard normal quantile (Φ⁻¹(0.975)), matching `kinetra_judge.mc.Z_95`."""

MIN_LEADERBOARD_SAMPLES = 2
"""Hard V1 lower bound: a single preview run (n=1) is never a verdict or leaderboard score."""

DEFAULT_LEADERBOARD_SAMPLES = 20
"""Default Monte Carlo sample count for asynchronous leaderboard challenges."""

LEADERBOARD_STORE_FORMAT: Literal["kinetra.async_leaderboard"] = "kinetra.async_leaderboard"
LEADERBOARD_STORE_VERSION: Literal[1] = 1

SERVER_VERDICT_LABEL = (
    "서버 재시뮬 판정: 제출된 프로젝트와 시드로 기준 플랫폼에서 몬테카를로 표본을 직접 다시 실행해 p_success를 냈다"
)
CI_LABEL = (
    "95% 신뢰구간은 Wilson 점수 구간이다. 표본 수에서 오는 불확실성만 담고 모델의 근사에서 오는 오차는 담지 않는다"
)
PLATFORM_TAG_LABEL = (
    "이 점수는 함께 기록한 기준 플랫폼 태그에서 낸 값이다. 태그가 다른 실행의 p_success와 같은 값이라고 보지 않는다"
)
CROSS_PLATFORM_COMPARISON_LABEL = (
    "비교: 제출자의 로컬 결과는 서버 기준 플랫폼과 태그가 다르므로 '비교'로만 표시한다. "
    "공식 순위와 점수는 기준 플랫폼의 서버 재시뮬 값만 사용한다"
)
SAME_PLATFORM_MATCH_LABEL = "일치: 기준 플랫폼과 같은 태그에서 궤적 해시와 p_success가 서버 재시뮬과 일치했다"
SAME_PLATFORM_MISMATCH_LABEL = (
    "불일치: 제출자 로컬 결과의 플랫폼 태그가 서버와 같지만 궤적 해시 또는 p_success가 다르다. "
    "클라이언트 보고값은 버리고 서버 재시뮬 값만 공식 점수로 기록했다"
)
SERVER_ONLY_LABEL = "서버 단독 판정: 제출물에 로컬 결과 없이 프로젝트와 시드만 제출되어 서버 재시뮬 값만 기록했다"

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=200)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0)]

PLATFORM_COMPONENTS = ("os", "cpu", "image_digest", "engine", "runtime", "core_build", "compute", "threads")
"""The eight components of `PlatformTag` (`docs/decisions/engine.md` 5.4 H1)."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ReferencePlatformError(RuntimeError):
    """Raised when the server's runtime platform does not match the configured H3 reference platform."""

    def __init__(self, message: str, *, mismatched_components: tuple[str, ...] = ()) -> None:
        super().__init__(message)
        self.mismatched_components = mismatched_components


class SubmissionError(ValueError):
    """Raised when a leaderboard submission violates challenge or protocol rules."""


class SampleOutcome(StrEnum):
    """Outcome of one Monte Carlo sample run, matching `kinetra_judge.goal.Status` values."""

    MET = "met"
    FAILED = "failed"
    UNDETERMINED = "undetermined"


class VerificationStatus(StrEnum):
    """How the submitter's optional local result relates to the authoritative server re-simulation (H2, H4)."""

    SERVER_ONLY = "server_only"
    VERIFIED_MATCH = "match"
    MISMATCH = "mismatch"
    CROSS_PLATFORM_COMPARISON = "comparison"

    @property
    def label_ko(self) -> str:
        return _VERIFICATION_LABEL_KO[self]


_VERIFICATION_LABEL_KO = {
    VerificationStatus.SERVER_ONLY: "서버 단독 판정",
    VerificationStatus.VERIFIED_MATCH: "일치",
    VerificationStatus.MISMATCH: "불일치",
    VerificationStatus.CROSS_PLATFORM_COMPARISON: "비교",
}


class RankingMode(StrEnum):
    """Deterministic ranking order for verified leaderboard entries."""

    P_SUCCESS = "p_success"
    WILSON_LOWER_BOUND = "wilson_lower_bound"


class SubmissionJobStatus(StrEnum):
    """Lifecycle state of an asynchronous leaderboard re-simulation job."""

    PENDING = "pending"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def wilson_ci(k: int, n: int, z: float = Z_95) -> tuple[float, float]:
    """95% Wilson score interval for `k` successes in `n` determined trials (matches `kinetra_judge.mc.wilson_ci`)."""
    if n < 1 or not 0 <= k <= n:
        raise ValueError(f"need 0 <= k <= n and n >= 1, got k={k}, n={n}")
    p = k / n
    denom = 1.0 + z * z / n
    centre = (p + z * z / (2.0 * n)) / denom
    half = z * math.sqrt(p * (1.0 - p) / n + z * z / (4.0 * n * n)) / denom
    return max(0.0, min(p, centre - half)), min(1.0, max(p, centre + half))


def goal_spec_hash(goal_spec: dict[str, Any]) -> str:
    """SHA-256 over the canonical JSON of a goal specification (matches `kinetra_judge.mc.goal_hash`)."""
    return _sha256(goal_spec)


def assumptions_table_hash(table: VerdictAssumptionTable) -> str:
    """SHA-256 over the canonical JSON of a verdict assumption table (matches `kinetra_judge.mc.assumptions_hash`)."""
    return _sha256({"planet": table.planet, "rows": [a.model_dump(mode="json") for a in table.rows]})


def controls_hash(controls: tuple[RecordedControl, ...]) -> str:
    """SHA-256 over the ordered recorded control sequence."""
    return _sha256([c.model_dump(mode="json") for c in controls])


def platform_tag_diff(a: PlatformTag, b: PlatformTag) -> tuple[str, ...]:
    """Return the names of the 8 platform-tag components where `a` and `b` differ."""
    return tuple(name for name in PLATFORM_COMPONENTS if getattr(a, name) != getattr(b, name))


def bundle_trajectory_hash(records: tuple[SampleTrajectoryRecord, ...], platform: PlatformTag) -> TrajectoryEvidence:
    """Aggregate deterministic SHA-256 over all sample trajectory hashes in order, tagged with `platform` (H1)."""
    payload = [
        {
            "sample_index": r.sample_index,
            "end_reason": r.end_reason,
            "last_tick": r.last_tick,
            "hash": None if r.trajectory is None else r.trajectory.hash,
        }
        for r in records
    ]
    return TrajectoryEvidence(hash=_sha256(payload), platform=platform)


def utc_now() -> datetime:
    """Current UTC timestamp."""
    return datetime.now(timezone.utc)


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class ReferencePlatformSpec(_Strict):
    """H3 reference platform policy (`docs/decisions/engine.md` 5.4 H3).

    Fixes components ①–⑥ and ⑧ of `PlatformTag`. Component ⑦ (`compute`) is run-specific (e.g., break-enabled runs
    use fixed substeps) and is recorded on every entry's `PlatformTag` rather than rejected here.
    """

    os_kind: _NonEmpty = "linux"
    kernel_release: _NonEmpty | None = None
    cpu_architecture: _NonEmpty = "x86_64"
    cpu_model: _NonEmpty | None = None
    require_image_digest: bool = True
    image_digest: _Hash | None = None
    engine: EngineTag | None = None
    runtime: RuntimeTag | None = None
    core_build: CoreBuildTag | None = None
    threads: ThreadTag = ThreadTag(physics=1, solver=1)

    @classmethod
    def strict_h3(cls, tag: PlatformTag, *, pin_cpu_model: bool = True) -> ReferencePlatformSpec:
        """Build a strict H3 reference platform policy from `tag` (requires Linux x86-64, container image digest, 1/1 threads)."""
        errors: list[str] = []
        if tag.os.kind != "linux":
            errors.append(f"os.kind={tag.os.kind!r} (H3 requires 'linux')")
        if tag.cpu.architecture != "x86_64":
            errors.append(f"cpu.architecture={tag.cpu.architecture!r} (H3 requires 'x86_64')")
        if tag.image_digest is None:
            errors.append("image_digest=None (H3 requires a pinned container image digest)")
        if tag.threads != ThreadTag(physics=1, solver=1):
            errors.append(f"threads=({tag.threads.physics}, {tag.threads.solver}) (H3 requires (1, 1))")
        if errors:
            raise ReferencePlatformError(
                "Platform tag does not satisfy strict H3 reference requirements: " + "; ".join(errors),
                mismatched_components=tuple(
                    c
                    for c, cond in (
                        ("os", tag.os.kind != "linux"),
                        ("cpu", tag.cpu.architecture != "x86_64"),
                        ("image_digest", tag.image_digest is None),
                        ("threads", tag.threads != ThreadTag(physics=1, solver=1)),
                    )
                    if cond
                ),
            )
        return cls(
            os_kind=tag.os.kind,
            kernel_release=tag.os.kernel_release,
            cpu_architecture=tag.cpu.architecture,
            cpu_model=tag.cpu.model if pin_cpu_model else None,
            require_image_digest=True,
            image_digest=tag.image_digest,
            engine=tag.engine,
            runtime=tag.runtime,
            core_build=tag.core_build,
            threads=tag.threads,
        )

    @classmethod
    def from_platform_tag(
        cls,
        tag: PlatformTag,
        *,
        pin_cpu_model: bool = True,
        require_image_digest: bool = False,
    ) -> ReferencePlatformSpec:
        """Pin components ①–⑥ and ⑧ from an observed `PlatformTag` (e.g., for local Linux x86-64 test servers)."""
        if require_image_digest and tag.image_digest is None:
            raise ReferencePlatformError(
                "image_digest is required when require_image_digest=True",
                mismatched_components=("image_digest",),
            )
        return cls(
            os_kind=tag.os.kind,
            kernel_release=tag.os.kernel_release,
            cpu_architecture=tag.cpu.architecture,
            cpu_model=tag.cpu.model if pin_cpu_model else None,
            require_image_digest=require_image_digest,
            image_digest=tag.image_digest,
            engine=tag.engine,
            runtime=tag.runtime,
            core_build=tag.core_build,
            threads=tag.threads,
        )

    def check(self, tag: PlatformTag) -> tuple[str, ...]:
        """Return mismatched platform component names; empty tuple means `tag` matches this reference platform."""
        mismatched: list[str] = []
        if tag.os.kind != self.os_kind or (
            self.kernel_release is not None and tag.os.kernel_release != self.kernel_release
        ):
            mismatched.append("os")
        if tag.cpu.architecture != self.cpu_architecture or (
            self.cpu_model is not None and tag.cpu.model != self.cpu_model
        ):
            mismatched.append("cpu")
        if self.require_image_digest and tag.image_digest is None:
            mismatched.append("image_digest")
        elif self.image_digest is not None and tag.image_digest != self.image_digest:
            mismatched.append("image_digest")
        if self.engine is not None and tag.engine != self.engine:
            mismatched.append("engine")
        if self.runtime is not None and tag.runtime != self.runtime:
            mismatched.append("runtime")
        if self.core_build is not None and tag.core_build != self.core_build:
            mismatched.append("core_build")
        if tag.threads != self.threads:
            mismatched.append("threads")
        return tuple(mismatched)

    def require_match(self, tag: PlatformTag) -> None:
        """Raise `ReferencePlatformError` unless `tag` matches this reference platform policy."""
        mismatched = self.check(tag)
        if mismatched:
            raise ReferencePlatformError(
                f"Server platform does not match H3 reference platform; mismatched components: {', '.join(mismatched)}",
                mismatched_components=mismatched,
            )


class ChallengeSpec(_Strict):
    """Fixed mission/challenge definition that asynchronous leaderboard submissions compete on."""

    challenge_id: _Id
    title: _NonEmpty
    planet: _Id
    goal_spec: dict[str, Any]
    goal_hash: _Hash
    duration_s: _Positive
    n_samples: Annotated[int, Field(strict=True, ge=MIN_LEADERBOARD_SAMPLES)] = DEFAULT_LEADERBOARD_SAMPLES
    timestep_s: _Positive | None = None

    @model_validator(mode="after")
    def _validate(self) -> ChallengeSpec:
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}; expected one of {BODY_IDS}")
        expected_hash = goal_spec_hash(self.goal_spec)
        if self.goal_hash != expected_hash:
            raise ValueError(f"goal_hash {self.goal_hash} does not match goal_spec hash {expected_hash}")
        return self

    @classmethod
    def create(
        cls,
        *,
        challenge_id: str,
        title: str,
        planet: str,
        goal: Any,
        duration_s: float,
        n_samples: int = DEFAULT_LEADERBOARD_SAMPLES,
        timestep_s: float | None = None,
    ) -> ChallengeSpec:
        """Create a `ChallengeSpec` from a `kinetra_judge.Goal` (or validated goal JSON dict)."""
        if isinstance(goal, BaseModel):
            spec = goal.model_dump(mode="json")
        elif isinstance(goal, dict):
            spec = dict(goal)
        else:
            raise TypeError(f"goal must be a Goal model or dict, not {type(goal).__name__}")
        return cls(
            challenge_id=challenge_id,
            title=title,
            planet=planet,
            goal_spec=spec,
            goal_hash=goal_spec_hash(spec),
            duration_s=duration_s,
            n_samples=n_samples,
            timestep_s=timestep_s,
        )


class ClientClaim(_Strict):
    """Optional local result attached by the submitter. NEVER trusted for official scoring or ranking.

    Every claim must carry its `PlatformTag` (H1). If `platform` is missing/None, `UntaggedTrajectory` is raised.
    """

    platform: PlatformTag
    p_success: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)] | None = None
    n_met: Annotated[int, Field(strict=True, ge=0)] | None = None
    n_failed: Annotated[int, Field(strict=True, ge=0)] | None = None
    n_undetermined: Annotated[int, Field(strict=True, ge=0)] | None = None
    bundle_trajectory: TrajectoryEvidence | None = None
    sample_trajectories: tuple[TrajectoryEvidence | None, ...] = ()

    @classmethod
    def parse(cls, record: ClientClaim | dict[str, Any]) -> ClientClaim:
        """Parse `record` as a `ClientClaim`, raising `UntaggedTrajectory` if any required platform tag is absent (H1)."""
        if isinstance(record, cls):
            return record
        if not isinstance(record, dict):
            raise TypeError(f"client claim must be a ClientClaim or mapping, not {type(record).__name__}")
        if record.get("platform") is None:
            raise UntaggedTrajectory("client local result without a platform tag is not evidence (engine.md 5.4 H1)")
        bt = record.get("bundle_trajectory")
        if isinstance(bt, dict) and bt.get("platform") is None:
            raise UntaggedTrajectory("bundle_trajectory without a platform tag is not evidence (engine.md 5.4 H1)")
        for idx, st in enumerate(record.get("sample_trajectories") or ()):
            if isinstance(st, dict) and st.get("platform") is None:
                raise UntaggedTrajectory(
                    f"sample_trajectories[{idx}] without a platform tag is not evidence (engine.md 5.4 H1)"
                )
        return cls.model_validate(record)

    @model_validator(mode="after")
    def _consistent_tags(self) -> ClientClaim:
        if self.bundle_trajectory is not None and self.bundle_trajectory.platform != self.platform:
            raise ValueError("bundle_trajectory.platform must equal ClientClaim.platform")
        for idx, st in enumerate(self.sample_trajectories):
            if st is not None and st.platform != self.platform:
                raise ValueError(f"sample_trajectories[{idx}].platform must equal ClientClaim.platform")
        return self


class Submission(_Strict):
    """An asynchronous leaderboard submission: project + seed (+ optional recorded controls and local claim)."""

    challenge_id: _Id
    submitter: _NonEmpty
    project: Project
    seed: _Seed
    controls: tuple[RecordedControl, ...] = ()
    local_claim: ClientClaim | None = None
    submitted_at: datetime | None = None

    @property
    def definition_hash(self) -> str:
        return project_hash(self.project)


class SampleTrajectoryRecord(_Strict):
    """Per-sample authoritative execution record produced by server re-simulation."""

    sample_index: Annotated[int, Field(strict=True, ge=0)]
    status: SampleOutcome
    end_reason: Literal["completed", "stopped", "failed"]
    last_tick: Annotated[int, Field(strict=True, ge=0)]
    trajectory: TrajectoryEvidence | None

    @model_validator(mode="after")
    def _trajectory_matches_end(self) -> SampleTrajectoryRecord:
        if self.end_reason == "failed" and self.trajectory is not None:
            raise ValueError("failed sample must not carry a trajectory hash")
        if self.end_reason in ("completed", "stopped") and self.trajectory is None:
            raise ValueError(f"{self.end_reason} sample must carry trajectory evidence with platform tag")
        return self


class ServerVerdict(_Strict):
    """Authoritative server-side Monte Carlo verdict computed on the H3 reference platform."""

    badge: Literal["sim"] = "sim"
    score_source: Literal["server_resimulation"] = "server_resimulation"
    planet: _Id
    definition_hash: _Hash
    goal_hash: _Hash
    assumptions_hash: _Hash
    controls_hash: _Hash
    duration_s: _Positive
    timestep_s: _Positive
    seed: _Seed
    n_samples: Annotated[int, Field(strict=True, ge=MIN_LEADERBOARD_SAMPLES)]
    n_met: Annotated[int, Field(strict=True, ge=0)]
    n_failed: Annotated[int, Field(strict=True, ge=0)]
    n_undetermined: Annotated[int, Field(strict=True, ge=0)]
    p_success: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)] | None
    ci_low: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)] | None
    ci_high: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)] | None
    ci_method: Literal["wilson_95"] = "wilson_95"
    platform: PlatformTag
    bundle_trajectory: TrajectoryEvidence
    sample_trajectories: tuple[SampleTrajectoryRecord, ...]
    sampled: tuple[str, ...]
    sampled_values: dict[str, tuple[float, ...]]
    not_applied: tuple[str, ...]
    model_labels: tuple[str, ...]
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _consistent(self) -> ServerVerdict:
        if self.n_met + self.n_failed + self.n_undetermined != self.n_samples:
            raise ValueError("n_met + n_failed + n_undetermined must equal n_samples")
        if len(self.sample_trajectories) != self.n_samples:
            raise ValueError("sample_trajectories must contain exactly n_samples entries")
        determined = self.n_met + self.n_failed
        if determined == 0:
            if (self.p_success, self.ci_low, self.ci_high) != (None, None, None):
                raise ValueError("no determined samples: p_success, ci_low, ci_high must be None")
        else:
            expected_p = self.n_met / determined
            expected_ci = wilson_ci(self.n_met, determined)
            if self.p_success != expected_p or (self.ci_low, self.ci_high) != expected_ci:
                raise ValueError("p_success and CI must equal the 95% Wilson interval of n_met over n_met + n_failed")
        if self.bundle_trajectory.platform != self.platform:
            raise ValueError("bundle_trajectory.platform must equal ServerVerdict.platform")
        expected_bundle = bundle_trajectory_hash(self.sample_trajectories, self.platform)
        if self.bundle_trajectory != expected_bundle:
            raise ValueError("bundle_trajectory does not match sample_trajectories")
        for idx, rec in enumerate(self.sample_trajectories):
            if rec.sample_index != idx:
                raise ValueError(f"sample_trajectories[{idx}] has sample_index={rec.sample_index}")
            if rec.trajectory is not None and rec.trajectory.platform != self.platform:
                raise ValueError(f"sample_trajectories[{idx}].trajectory.platform differs from verdict platform")
        if set(self.sampled_values) != set(self.sampled) or any(
            len(v) != self.n_samples for v in self.sampled_values.values()
        ):
            raise ValueError("sampled_values must contain n_samples draws for every sampled row")
        return self


class LocalVerification(_Strict):
    """Comparison between the submitter's optional local result and the server's authoritative re-simulation (H2, H4)."""

    status: VerificationStatus
    label_ko: _NonEmpty
    trajectory_comparison: TrajectoryComparison | None
    local_platform: PlatformTag | None = None
    local_p_success: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)] | None = None
    server_p_success: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)] | None = None
    p_success_delta: Annotated[float, Field(allow_inf_nan=False)] | None = None
    platform_differs: tuple[str, ...] = ()
    differs: tuple[str, ...] = ()
    note: _NonEmpty

    @model_validator(mode="after")
    def _consistent_status(self) -> LocalVerification:
        if self.label_ko != self.status.label_ko:
            raise ValueError(f"label_ko {self.label_ko!r} must equal status.label_ko {self.status.label_ko!r}")
        if self.status is VerificationStatus.CROSS_PLATFORM_COMPARISON:
            if self.trajectory_comparison is not TrajectoryComparison.NOT_COMPARABLE:
                raise ValueError("cross-platform comparison must have trajectory_comparison='not_comparable' (H2)")
            if not self.platform_differs:
                raise ValueError("cross-platform comparison must record which platform components differ")
        return self


class LeaderboardEntry(_Strict):
    """One persisted, server-resimulated leaderboard entry."""

    submission_id: _NonEmpty
    challenge_id: _Id
    submitter: _NonEmpty
    submitted_at: datetime
    verified_at: datetime
    verdict: ServerVerdict
    verification: LocalVerification

    @model_validator(mode="after")
    def _normalize_timestamps(self) -> LeaderboardEntry:
        object.__setattr__(self, "submitted_at", _ensure_utc(self.submitted_at))
        object.__setattr__(self, "verified_at", _ensure_utc(self.verified_at))
        return self

    @property
    def p_success(self) -> float | None:
        return self.verdict.p_success

    @property
    def ci_low(self) -> float | None:
        return self.verdict.ci_low

    @property
    def ci_high(self) -> float | None:
        return self.verdict.ci_high

    @property
    def platform(self) -> PlatformTag:
        return self.verdict.platform


class RankedEntry(_Strict):
    """A leaderboard entry with its computed rank and honest 95% CI overlap indicators (V1)."""

    rank: Annotated[int, Field(strict=True, ge=1)]
    entry: LeaderboardEntry
    ci_overlaps_above: bool
    statistically_separated_from_leader: bool


class SubmissionJob(_Strict):
    """Observable status record for an asynchronously queued submission."""

    job_id: _NonEmpty
    challenge_id: _Id
    submitter: _NonEmpty
    definition_hash: _Hash
    seed: _Seed
    status: SubmissionJobStatus
    submitted_at: datetime
    started_at: datetime | None = None
    finished_at: datetime | None = None
    entry_id: _NonEmpty | None = None
    error: str | None = None


class LeaderboardSnapshot(_Strict):
    """Serializable JSON persistence document for challenges and verified entries."""

    format: Literal["kinetra.async_leaderboard"] = LEADERBOARD_STORE_FORMAT
    schema_version: Literal[1] = LEADERBOARD_STORE_VERSION
    challenges: dict[str, ChallengeSpec]
    entries: tuple[LeaderboardEntry, ...]
