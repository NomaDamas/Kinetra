"""Cross-runtime share-link codec and H1 compatibility validator (GD-05, #253).

Provides a single runtime-neutral share bundle codec so projects authored in Godot + Jolt or in
the web Studio open identically on the static web play page and in Godot clients without splitting
bundle formats or hiding cross-platform differences.

Design & honesty rules (G2 / V1 / V2 / V4 / V5 / `engine.md` 5.4 H1–H8 / `client-adapter.md` F3, P1–P5):
- **Single canonical share bundle (`ShareLinkPayload`):** Encodes canonical `Project` hash
  (`kinetra_core.project_hash`), per-definition hashes, optional `MissionDef`/`MissionSpec` hash,
  optional Monte Carlo verdict hash + H1 `PlatformTag`, and optional recorded trajectory evidence
  (`TrajectoryEvidence`, H1). Permuting unordered project or mission collections yields byte-for-bit
  identical tokens and URLs.
- **Recorded replay first (F3 / H8):** Share links default to `ReplayMode.RECORDED_REPLAY` so the
  web play page replays recorded trajectories statically without re-simulating. Browser WASM
  re-execution (`wasm_preview`) and Godot/Jolt client simulation (`play_physics`) are explicitly
  labeled as non-verdict modes (V1 / P3).
- **Strict H1/H2/H5 platform-tag enforcement:** Every attached verdict and trajectory MUST carry a
  complete 8-component `PlatformTag` (`os`, `cpu`, `image_digest`, `engine`, `runtime`,
  `core_build`, `compute`, `threads`). Untagged hashes are refused (`UntaggedEvidenceError`).
  Comparing runs or verdicts across differing platform tags ALWAYS yields explicit
  `CompatStatus.NOT_COMPARABLE` (`"not_comparable"`, `"비교 불가"`) with exact differing H1
  component names, never silently equating hashes or `p_success` values.
- **V1 honest verdicts:** Refuses any verdict with `n_samples < 2` or `badge != "sim"` (a single
  preview run is never a verdict).
- **Planet constant isolation:** Never hardcodes gravity or liquid density literals; validates
  planet identifiers solely against `kinetra_core.BODY_IDS` and rejects embedded planet constants.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import zlib
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
from enum import StrEnum
from typing import Annotated, Any, Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from kinetra_core import (
    BODY_IDS,
    PLANET_CONSTANT_NAMES,
    DefinitionHash,
    PlatformTag,
    Project,
    TrajectoryComparison,
    TrajectoryEvidence,
    UntaggedTrajectory,
    canonical_order,
    compare_trajectories,
    definition_hash,
    project_hash,
    trajectory_evidence,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED

SHARE_LINK_FORMAT: Literal["kinetra-share-bundle"] = "kinetra-share-bundle"
"""Wire format identifier for cross-runtime share-link payloads."""

SHARE_LINK_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version of `ShareLinkPayload`."""

TOKEN_PREFIX_ZLIB = "v1z."
"""URL-safe token prefix for zlib-compressed canonical UTF-8 JSON."""

TOKEN_PREFIX_PLAIN = "v1j."
"""URL-safe token prefix for uncompressed canonical UTF-8 JSON."""

DEFAULT_WEB_PLAY_BASE_URL = "https://play.kinetra.app/play"
"""Default static web play page base URL (GD-05 / `engine.md` 5.4 H8)."""

DEFAULT_GODOT_SCHEME_URL = "kinetra://play"
"""Default Godot desktop/XR client deep-link base URL."""

MAX_INLINE_TOKEN_CHARS = 8192
"""Advisory URL length ceiling for inline query-carried share tokens."""

MAX_DECOMPRESSED_BYTES = 1_048_576
"""Decompression safety limit (1 MiB) to reject malformed or bomb payloads."""

MIN_VERDICT_SAMPLES = 2
"""Hard V1 lower bound: a 1-run preview is never a verdict."""

PLATFORM_COMPONENTS: tuple[str, ...] = (
    "os",
    "cpu",
    "image_digest",
    "engine",
    "runtime",
    "core_build",
    "compute",
    "threads",
)
"""The eight H1 platform-tag components (`docs/decisions/engine.md` 5.4)."""

VERDICT_REQUEST_FIELDS: tuple[str, ...] = (
    "planet",
    "definition_hash",
    "goal_hash",
    "assumptions_hash",
    "duration_s",
    "timestep_s",
    "n_samples",
    "seed",
)
"""Verdict request identity fields that must match before comparing outcomes (H2/H5)."""

SHARE_REPLAY_ONLY_LABEL = (
    "기록 재생 전용(F3/H8): 공유 페이지는 다시 시뮬하지 않고 기록된 궤적과 판정 플랫폼 태그를 그대로 재생한다"
)
SHARE_WASM_PREVIEW_LABEL = (
    "미리보기. 판정이 아닙니다: 브라우저 WASM 다시 실행은 미리보기이며 공식 판정이 아니다(H8/V1)"
)
SHARE_GODOT_PLAY_PHYSICS_LABEL = (
    "플레이 물리. 판정이 아닙니다: Godot + Jolt 클라이언트 실행은 플레이 물리이며 판정이 아니다(P1/P3)"
)
SHARE_PLATFORM_TAG_LABEL = (
    "플랫폼 태그 범위(H1/H5): 첨부된 판정과 궤적 해시는 함께 기록한 8개 플랫폼 태그에서 나온 값이며, "
    "태그가 다른 실행과 같은 값으로 비교하지 않는다"
)
SHARE_NO_VERDICT_LABEL = (
    "판정 없음(V1): 이 공유 번들에는 몬테카를로 판정이 첨부되지 않았다. 1회 미리보기 실행은 판정이 아니다"
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=256)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0)]
_UnitInterval = Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- Exceptions ----------------------------------------------------------------------------------------------


class ShareLinkError(ValueError):
    """Base error for share-link encoding, decoding, and validation failures."""


class ShareLinkDecodeError(ShareLinkError):
    """Raised when a share token or replay URL is corrupt, truncated, or malformed."""


class ShareLinkVersionError(ShareLinkError):
    """Raised when a share bundle declares an unsupported schema version."""


class UntaggedEvidenceError(ShareLinkError):
    """Raised when verdict or trajectory evidence lacks an H1 8-component `PlatformTag`."""


# --- Enums ---------------------------------------------------------------------------------------------------


class ClientRuntime(StrEnum):
    """Client or host runtime producing or opening a Kinetra share link."""

    WEB = "web"
    GODOT = "godot"
    HEADLESS = "headless"


class ReplayMode(StrEnum):
    """Execution/playback mode requested by a replay URL."""

    RECORDED_REPLAY = "recorded_replay"
    """F3/H8 default: static playback of recorded frames without re-simulation."""

    WASM_PREVIEW = "wasm_preview"
    """Browser WASM interactive preview (explicitly non-verdict, H8/V1)."""

    PLAY_PHYSICS = "play_physics"
    """Godot + Jolt local play physics (explicitly non-verdict, P1/P3)."""


class CompatStatus(StrEnum):
    """Cross-runtime and H1/H2/H5 comparability status."""

    MATCH = "match"
    MISMATCH = "mismatch"
    NOT_COMPARABLE = "not_comparable"
    INCOMPATIBLE = "incompatible"

    @property
    def label_ko(self) -> str:
        return _COMPAT_STATUS_KO[self]


_COMPAT_STATUS_KO: dict[CompatStatus, str] = {
    CompatStatus.MATCH: "일치",
    CompatStatus.MISMATCH: "불일치",
    CompatStatus.NOT_COMPARABLE: "비교 불가",
    CompatStatus.INCOMPATIBLE: "호환 불가",
}


# --- Helpers for deterministic canonicalization & strict JSON ------------------------------------------------


def _reject_planet_constant_keys(data: Any, context_name: str) -> Any:
    if isinstance(data, Mapping):
        sent = sorted(PLANET_CONSTANT_NAMES.intersection(data))
        if sent:
            raise ValueError(
                f"행성 상수({', '.join(sent)})는 {context_name}에 직접 넣을 수 없다: "
                "planet ID만 기록하고 상수는 data/bodies에서 읽는다"
            )
    return data


def _normalize_float(value: float) -> float:
    if not math.isfinite(value):
        raise ShareLinkError(f"유한하지 않은 숫자는 공유 링크에 인코딩할 수 없다: {value!r}")
    return 0.0 if value == 0.0 else float(value)


def _canonical_timestamp(dt: datetime) -> str:
    if dt.tzinfo is None:
        raise ShareLinkError(f"시간대(tzinfo)가 없는 시각은 정규화할 수 없다: {dt!r}")
    utc = dt.astimezone(timezone.utc)
    fraction = f".{utc.microsecond:06d}".rstrip("0") if utc.microsecond else ""
    return (
        f"{utc.year:04d}-{utc.month:02d}-{utc.day:02d}"
        f"T{utc.hour:02d}:{utc.minute:02d}:{utc.second:02d}{fraction}Z"
    )


def _normalize_nested(obj: Any) -> Any:
    if isinstance(obj, Mapping):
        return {str(k): _normalize_nested(obj[k]) for k in sorted(obj, key=str)}
    if isinstance(obj, (list, tuple)):
        return [_normalize_nested(item) for item in obj]
    if isinstance(obj, datetime):
        return _canonical_timestamp(obj)
    if isinstance(obj, bool) or obj is None or isinstance(obj, (str, int)):
        return obj
    if isinstance(obj, float):
        return _normalize_float(obj)
    if isinstance(obj, StrEnum):
        return obj.value
    if isinstance(obj, BaseModel):
        return _normalize_nested(obj.model_dump(mode="json"))
    raise ShareLinkError(f"공유 링크 정규화에서 지원하지 않는 값 타입: {type(obj).__name__}")


def _compact_canonical_json(obj: Any) -> str:
    normalized = _normalize_nested(obj)
    return json.dumps(normalized, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def _sha256_text(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def _strict_json_loads(text: str) -> Any:
    """Parse JSON while refusing duplicate keys and non-finite NaN/Infinity tokens."""

    def _no_dupes(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in pairs:
            if k in out:
                raise ShareLinkDecodeError(f"중복된 JSON 키가 있어 공유 링크를 거부했다: {k!r}")
            out[k] = v
        return out

    def _no_nonfinite(token: str) -> Any:
        raise ShareLinkDecodeError(f"유한하지 않은 JSON 숫자 토큰({token})은 허용되지 않는다")

    try:
        return json.loads(text, object_pairs_hook=_no_dupes, parse_constant=_no_nonfinite)
    except ShareLinkDecodeError:
        raise
    except (json.JSONDecodeError, RecursionError, TypeError) as exc:
        raise ShareLinkDecodeError(f"유효하지 않은 공유 링크 JSON: {exc}") from None


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    if not encoded:
        raise ShareLinkDecodeError("비어 있는 base64url 페이로드다")
    pad_len = (-len(encoded)) % 4
    try:
        return base64.urlsafe_b64decode(encoded + ("=" * pad_len))
    except Exception as exc:
        raise ShareLinkDecodeError(f"손상된 base64url 토큰: {exc}") from None


# --- Canonical Mission & Verdict Hashing (parity with kinetra_judge without circular import) ----------------


def _canonicalize_mission_condition(raw: Mapping[str, Any]) -> dict[str, Any]:
    cond = dict(raw)
    kind = cond.get("kind")
    if kind == "landing" and isinstance(cond.get("touch"), (list, tuple)):
        cond["touch"] = sorted(str(x) for x in cond["touch"])
    elif kind == "no_break" and isinstance(cond.get("joints"), (list, tuple)):
        cond["joints"] = sorted(str(x) for x in cond["joints"])
    elif kind == "reach" and isinstance(cond.get("region"), Mapping):
        region = cond["region"]
        if isinstance(region.get("min"), Mapping) and isinstance(region.get("max"), Mapping):
            cond["region"] = {
                "max": {k: _normalize_float(float(v)) for k, v in region["max"].items()},
                "min": {k: _normalize_float(float(v)) for k, v in region["min"].items()},
            }
    return _normalize_nested(cond)


def canonical_mission_dict(mission: BaseModel | Mapping[str, Any]) -> dict[str, Any]:
    """Canonicalize a `MissionDef` / `MissionSpec` (or JSON mapping) identically to `kinetra_judge.mission_authoring`.

    Sorts set-like collections (`start.required_instances`, `start.required_roles`, `start.forbidden_roles`,
    `terrain.required_prop_ids`, `terrain.allowed_kinds`, `water.allowed_liquids`, `goal.conditions` by `id`,
    `landing.touch`, `no_break.joints`), normalizes UTC timestamps and `-0.0`, and sorts all keys.
    """
    if isinstance(mission, BaseModel):
        data = mission.model_dump(mode="json")
        # Preserve exact datetime normalization if provenance.source.declared_at is a datetime on the model
        prov = getattr(mission, "provenance", None)
        if prov is not None:
            src = getattr(prov, "source", None)
            declared_at = getattr(src, "declared_at", None) if src is not None else None
            if isinstance(declared_at, datetime) and isinstance(data.get("provenance"), dict):
                src_dict = data["provenance"].get("source")
                if isinstance(src_dict, dict):
                    src_dict["declared_at"] = _canonical_timestamp(declared_at)
    elif isinstance(mission, Mapping):
        data = json.loads(json.dumps(dict(mission), default=str))
    else:
        raise TypeError(f"mission은 BaseModel 또는 Mapping이어야 한다: {type(mission).__name__}")

    _reject_planet_constant_keys(data, "MissionDef")

    if isinstance(data.get("start"), dict):
        start = data["start"]
        for key in ("required_instances", "required_roles", "forbidden_roles"):
            if isinstance(start.get(key), list):
                start[key] = sorted(start[key])

    if isinstance(data.get("terrain"), dict):
        terrain = data["terrain"]
        if isinstance(terrain.get("required_prop_ids"), list):
            terrain["required_prop_ids"] = sorted(terrain["required_prop_ids"])
        if isinstance(terrain.get("allowed_kinds"), list):
            terrain["allowed_kinds"] = sorted(terrain["allowed_kinds"])

    if isinstance(data.get("water"), dict):
        water = data["water"]
        if isinstance(water.get("allowed_liquids"), list):
            water["allowed_liquids"] = sorted(water["allowed_liquids"])

    if isinstance(data.get("goal"), dict) and isinstance(data["goal"].get("conditions"), list):
        data["goal"]["conditions"] = [
            _canonicalize_mission_condition(c)
            for c in sorted(data["goal"]["conditions"], key=lambda item: str(item.get("id", "")))
        ]

    if isinstance(data.get("provenance"), dict):
        src_dict = data["provenance"].get("source")
        if isinstance(src_dict, dict) and isinstance(src_dict.get("declared_at"), str):
            ts = src_dict["declared_at"]
            try:
                parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
                if parsed.tzinfo is not None:
                    src_dict["declared_at"] = _canonical_timestamp(parsed)
            except ValueError:
                pass

    return _normalize_nested(data)


def hash_mission_definition(mission: BaseModel | Mapping[str, Any]) -> str:
    """Compute canonical `sha256:` hash for a `MissionDef` / `MissionSpec` (matches `canonical_mission_hash`)."""
    payload = canonical_mission_dict(mission)
    text = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return _sha256_text(text)


def hash_goal_mapping(goal: BaseModel | Mapping[str, Any]) -> str:
    """Compute canonical `sha256:` hash for a `Goal` (matches `kinetra_judge.mc.goal_hash`)."""
    raw = goal.model_dump(mode="json") if isinstance(goal, BaseModel) else dict(goal)
    text = json.dumps(raw, sort_keys=True, separators=(",", ":"), default=str)
    return _sha256_text(text)


def hash_verdict_record(verdict: BaseModel | Mapping[str, Any]) -> str:
    """Compute deterministic `sha256:` hash over a full Monte Carlo verdict document."""
    raw = verdict.model_dump(mode="json") if isinstance(verdict, BaseModel) else dict(verdict)
    if raw.get("platform") is None:
        raise UntaggedEvidenceError("플랫폼 태그(H1)가 없는 판정은 해시하거나 공유 번들에 실을 수 없다")
    return _sha256_text(_compact_canonical_json(raw))


# --- Core Share-Link Schema Models --------------------------------------------------------------------------


class MissionRef(_Strict):
    """Canonical hash reference to an attached `MissionDef` / `MissionSpec`."""

    mission_id: _Id
    schema_version: Literal[1] = 1
    planet: _Id
    mission_hash: _Hash
    goal_hash: _Hash | None = None
    title: _NonEmpty | None = None

    @model_validator(mode="before")
    @classmethod
    def _reject_constants(cls, data: Any) -> Any:
        return _reject_planet_constant_keys(data, "MissionRef")

    @model_validator(mode="after")
    def _validate_planet(self) -> "MissionRef":
        if self.planet not in BODY_IDS:
            raise ValueError(f"알 수 없는 행성 '{self.planet}'; 지원 행성: {', '.join(BODY_IDS)}")
        return self


class VerdictEvidenceRef(_Strict):
    """Cryptographic verdict summary paired with its mandatory 8-component H1 `PlatformTag` (V1/H1/H5/H8)."""

    verdict_hash: _Hash
    badge: Literal["sim"] = "sim"
    planet: _Id
    definition_hash: _Hash
    goal_hash: _Hash
    assumptions_hash: _Hash
    duration_s: _Positive
    timestep_s: _Positive
    seed: _Seed
    n_samples: Annotated[int, Field(strict=True, ge=MIN_VERDICT_SAMPLES)]
    n_met: _NonNegativeInt
    n_failed: _NonNegativeInt
    n_undetermined: _NonNegativeInt
    p_success: _UnitInterval | None
    ci_low: _UnitInterval | None
    ci_high: _UnitInterval | None
    ci_method: Literal["wilson_95"] = "wilson_95"
    platform: PlatformTag

    @model_validator(mode="before")
    @classmethod
    def _require_platform_tag(cls, data: Any) -> Any:
        _reject_planet_constant_keys(data, "VerdictEvidenceRef")
        if isinstance(data, Mapping) and data.get("platform") is None:
            raise UntaggedEvidenceError(
                "판정 기록에는 H1 8개 구성요소 플랫폼 태그(platform)가 필수다 (engine.md 5.4 H1)"
            )
        return data

    @model_validator(mode="after")
    def _validate_consistency(self) -> "VerdictEvidenceRef":
        if self.planet not in BODY_IDS:
            raise ValueError(f"알 수 없는 행성 '{self.planet}'; 지원 행성: {', '.join(BODY_IDS)}")
        if self.n_met + self.n_failed + self.n_undetermined != self.n_samples:
            raise ValueError("n_met + n_failed + n_undetermined는 n_samples와 같아야 한다")
        determined = self.n_met + self.n_failed
        if determined == 0:
            if (self.p_success, self.ci_low, self.ci_high) != (None, None, None):
                raise ValueError("확정 표본이 0개이면 p_success, ci_low, ci_high는 모두 None이어야 한다")
        else:
            if self.p_success is None or self.ci_low is None or self.ci_high is None:
                raise ValueError("확정 표본이 1개 이상이면 p_success, ci_low, ci_high가 모두 있어야 한다")
            if not (self.ci_low <= self.p_success <= self.ci_high):
                raise ValueError("ci_low <= p_success <= ci_high를 만족해야 한다")
            expected_p = self.n_met / determined
            if not math.isclose(self.p_success, expected_p, rel_tol=1e-12, abs_tol=1e-15):
                raise ValueError("p_success는 n_met / (n_met + n_failed)와 같아야 한다")
        return self


class ShareLinkPayload(_Strict):
    """Runtime-neutral canonical share-link bundle manifest shared by Web and Godot clients (GD-05)."""

    format: Literal["kinetra-share-bundle"] = SHARE_LINK_FORMAT
    version: Literal[1] = SHARE_LINK_SCHEMA_VERSION
    origin_runtime: ClientRuntime
    replay_mode: ReplayMode = ReplayMode.RECORDED_REPLAY
    project_id: _Id
    project_hash: _Hash
    planet: _Id
    revision: _NonNegativeInt = 0
    definition_hashes: tuple[DefinitionHash, ...] = ()
    mission: MissionRef | None = None
    verdict: VerdictEvidenceRef | None = None
    trajectory: TrajectoryEvidence | None = None
    bundle_asset_hash: _Hash | None = None
    labels: tuple[_NonEmpty, ...] = ()

    @model_validator(mode="before")
    @classmethod
    def _pre_check(cls, data: Any) -> Any:
        _reject_planet_constant_keys(data, "ShareLinkPayload")
        if isinstance(data, Mapping):
            traj = data.get("trajectory")
            if isinstance(traj, Mapping) and traj.get("platform") is None:
                raise UntaggedEvidenceError(
                    "궤적 해시에는 H1 8개 구성요소 플랫폼 태그(platform)가 필수다 (engine.md 5.4 H1)"
                )
            verdict = data.get("verdict")
            if isinstance(verdict, Mapping) and verdict.get("platform") is None:
                raise UntaggedEvidenceError(
                    "판정 기록에는 H1 8개 구성요소 플랫폼 태그(platform)가 필수다 (engine.md 5.4 H1)"
                )
        return data

    @model_validator(mode="after")
    def _validate_cross_fields(self) -> "ShareLinkPayload":
        if self.planet not in BODY_IDS:
            raise ValueError(f"알 수 없는 행성 '{self.planet}'; 지원 행성: {', '.join(BODY_IDS)}")
        seen_defs: set[tuple[str, str]] = set()
        for entry in self.definition_hashes:
            key = (entry.kind, entry.id)
            if key in seen_defs:
                raise ValueError(f"definition_hashes에 중복 항목이 있다: {entry.kind}/{entry.id}")
            seen_defs.add(key)
        if self.mission is not None and self.mission.planet != self.planet:
            raise ValueError(
                f"미션 행성('{self.mission.planet}')이 프로젝트 행성('{self.planet}')과 다르다"
            )
        if self.verdict is not None:
            if self.verdict.planet != self.planet:
                raise ValueError(
                    f"판정 행성('{self.verdict.planet}')이 프로젝트 행성('{self.planet}')과 다르다"
                )
            if self.verdict.definition_hash != self.project_hash:
                raise ValueError(
                    "판정의 definition_hash가 공유 번들의 project_hash와 다르다 (V1: 다른 설계의 판정을 붙일 수 없다)"
                )
            if (
                self.mission is not None
                and self.mission.goal_hash is not None
                and self.verdict.goal_hash != self.mission.goal_hash
            ):
                raise ValueError(
                    "판정의 goal_hash가 첨부된 미션의 goal_hash와 다르다"
                )
        return self


class ReplayUrls(_Strict):
    """Canonical replay URLs for both the static Web play page and the Godot client."""

    web_url: str
    godot_url: str
    token: str
    payload_hash: _Hash
    token_length: _NonNegativeInt
    exceeds_url_advisory_limit: bool


class ShareLinkValidationResult(_Strict):
    """Structured result of cross-runtime share-link compatibility & H1 platform-tag validation."""

    compatible: bool
    status: CompatStatus
    origin_runtime: ClientRuntime | None = None
    target_runtime: ClientRuntime
    can_open_in_target: bool
    requires_recorded_replay_only: bool = True
    project_hash_matches: bool | None = None
    mission_hash_matches: bool | None = None
    verdict_comparison: CompatStatus | None = None
    trajectory_comparison: TrajectoryComparison | None = None
    platform_comparison: CompatStatus | None = None
    differing_platform_components: tuple[str, ...] = ()
    differing_fields: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()
    errors: tuple[str, ...] = ()
    labels: tuple[str, ...] = ()
    reason_ko: str


# --- H1 Platform-Tag & Verdict Comparison Functions ---------------------------------------------------------


def compare_platform_tags(a: PlatformTag, b: PlatformTag) -> tuple[CompatStatus, tuple[str, ...]]:
    """Compare two H1 8-component `PlatformTag` values (`engine.md` 5.4 H1/H2/H7).

    Returns `(CompatStatus.MATCH, ())` iff all eight components are equal; otherwise returns
    `(CompatStatus.NOT_COMPARABLE, differing_component_names)` in canonical H1 order.
    """
    differs = tuple(comp for comp in PLATFORM_COMPONENTS if getattr(a, comp) != getattr(b, comp))
    if differs:
        return CompatStatus.NOT_COMPARABLE, differs
    return CompatStatus.MATCH, ()


def compare_verdict_refs(
    a: VerdictEvidenceRef,
    b: VerdictEvidenceRef,
) -> tuple[CompatStatus, tuple[str, ...], tuple[str, ...]]:
    """Compare two `VerdictEvidenceRef` records under strict H1/H2/H5 rules.

    Returns `(status, differing_fields, differing_platform_components)`:
    - If any request field (`VERDICT_REQUEST_FIELDS`) OR any H1 platform component differs:
      returns `(CompatStatus.NOT_COMPARABLE, differing_fields, differing_platform_components)`
      without comparing `p_success` or `verdict_hash`.
    - Otherwise (same request and identical H1 `PlatformTag`):
      returns `(CompatStatus.MATCH, (), ())` when `verdict_hash` and all recorded fields match,
      or `(CompatStatus.MISMATCH, differing_recorded_fields, ())` when they differ.
    """
    req_differs = [f for f in VERDICT_REQUEST_FIELDS if getattr(a, f) != getattr(b, f)]
    plat_status, plat_differs = compare_platform_tags(a.platform, b.platform)
    if plat_status is CompatStatus.NOT_COMPARABLE:
        req_differs.append("platform")
    if req_differs:
        return CompatStatus.NOT_COMPARABLE, tuple(req_differs), plat_differs

    recorded_differs = tuple(
        f for f in VerdictEvidenceRef.model_fields if getattr(a, f) != getattr(b, f)
    )
    if recorded_differs:
        return CompatStatus.MISMATCH, recorded_differs, ()
    return CompatStatus.MATCH, (), ()


def mission_ref_from_spec(mission: MissionRef | BaseModel | Mapping[str, Any]) -> MissionRef:
    """Convert a `MissionDef` / `MissionSpec` / dict / `MissionRef` into a canonical `MissionRef`."""
    if isinstance(mission, MissionRef):
        return mission
    raw = mission.model_dump(mode="json") if isinstance(mission, BaseModel) else dict(mission)
    _reject_planet_constant_keys(raw, "MissionDef")
    mission_id = raw.get("id")
    planet = raw.get("planet")
    if not isinstance(mission_id, str) or not isinstance(planet, str):
        raise ShareLinkError("미션 정의에 유효한 id와 planet 문자열이 필요하다")
    schema_version = raw.get("schema_version", 1)
    if schema_version != 1:
        raise ShareLinkVersionError(f"지원하지 않는 미션 스키마 버전이다: {schema_version!r}")
    m_hash = hash_mission_definition(mission)
    goal_obj = getattr(mission, "goal", None) if isinstance(mission, BaseModel) else raw.get("goal")
    g_hash = hash_goal_mapping(goal_obj) if goal_obj is not None else None
    title = raw.get("title") if isinstance(raw.get("title"), str) and raw.get("title").strip() else None
    return MissionRef(
        mission_id=mission_id,
        schema_version=1,
        planet=planet,
        mission_hash=m_hash,
        goal_hash=g_hash,
        title=title,
    )


def verdict_ref_from_verdict(verdict: VerdictEvidenceRef | BaseModel | Mapping[str, Any]) -> VerdictEvidenceRef:
    """Convert a `kinetra_judge.mc.Verdict`, mapping, or `VerdictEvidenceRef` into a `VerdictEvidenceRef`.

    Refuses untagged verdicts (`UntaggedEvidenceError`) and non-V1 verdicts (`n_samples < 2` or `badge != "sim"`).
    """
    if isinstance(verdict, VerdictEvidenceRef):
        return verdict
    raw = verdict.model_dump(mode="json") if isinstance(verdict, BaseModel) else dict(verdict)
    _reject_planet_constant_keys(raw, "Verdict")
    if raw.get("platform") is None:
        raise UntaggedEvidenceError("플랫폼 태그(H1)가 없는 판정은 공유 링크에 실을 수 없다 (engine.md 5.4 H1)")
    v_hash = raw.get("verdict_hash") if isinstance(raw.get("verdict_hash"), str) else hash_verdict_record(verdict)
    return VerdictEvidenceRef(
        verdict_hash=v_hash,
        badge=raw.get("badge"),
        planet=raw.get("planet"),
        definition_hash=raw.get("definition_hash"),
        goal_hash=raw.get("goal_hash"),
        assumptions_hash=raw.get("assumptions_hash"),
        duration_s=raw.get("duration_s"),
        timestep_s=raw.get("timestep_s"),
        seed=raw.get("seed"),
        n_samples=raw.get("n_samples"),
        n_met=raw.get("n_met"),
        n_failed=raw.get("n_failed"),
        n_undetermined=raw.get("n_undetermined"),
        p_success=raw.get("p_success"),
        ci_low=raw.get("ci_low"),
        ci_high=raw.get("ci_high"),
        ci_method=raw.get("ci_method", "wilson_95"),
        platform=PlatformTag.model_validate(raw["platform"]),
    )


def _definition_hashes_for_project(project: Project) -> tuple[DefinitionHash, ...]:
    ordered = canonical_order(project)
    entries: list[DefinitionHash] = [
        DefinitionHash(kind="material", id=mat.id, hash=definition_hash(mat))
        for mat in ordered.design.materials
    ]
    entries.extend(
        DefinitionHash(kind="part", id=part.id, hash=definition_hash(part))
        for part in ordered.design.parts
    )
    return tuple(entries)


def _default_labels(
    *,
    replay_mode: ReplayMode,
    has_verdict: bool,
    has_trajectory: bool,
    extra_labels: Sequence[str] = (),
) -> tuple[str, ...]:
    out: list[str] = [SHARE_REPLAY_ONLY_LABEL]
    if replay_mode is ReplayMode.WASM_PREVIEW:
        out.append(SHARE_WASM_PREVIEW_LABEL)
    elif replay_mode is ReplayMode.PLAY_PHYSICS:
        out.append(SHARE_GODOT_PLAY_PHYSICS_LABEL)
    if has_verdict or has_trajectory:
        out.append(SHARE_PLATFORM_TAG_LABEL)
    if not has_verdict:
        out.append(SHARE_NO_VERDICT_LABEL)
    for label in extra_labels:
        stripped = label.strip()
        if stripped and stripped not in out:
            out.append(stripped)
    return tuple(out)


# --- ShareLinkCodec ------------------------------------------------------------------------------------------


class ShareLinkCodec:
    """Encode, decode, build replay URLs, and validate cross-runtime share links (Web <-> Godot)."""

    def __init__(
        self,
        *,
        web_base_url: str = DEFAULT_WEB_PLAY_BASE_URL,
        godot_scheme_url: str = DEFAULT_GODOT_SCHEME_URL,
        compress: bool = True,
        max_token_chars: int = MAX_INLINE_TOKEN_CHARS,
    ) -> None:
        if max_token_chars < 64:
            raise ValueError("max_token_chars는 64 이상이어야 한다")
        self.web_base_url = web_base_url
        self.godot_scheme_url = godot_scheme_url
        self.compress = compress
        self.max_token_chars = max_token_chars

    def build_payload(
        self,
        project: Project,
        *,
        project_id: str,
        origin_runtime: ClientRuntime = ClientRuntime.WEB,
        replay_mode: ReplayMode = ReplayMode.RECORDED_REPLAY,
        revision: int = 0,
        mission: MissionRef | BaseModel | Mapping[str, Any] | None = None,
        verdict: VerdictEvidenceRef | BaseModel | Mapping[str, Any] | None = None,
        trajectory: TrajectoryEvidence | Mapping[str, Any] | None = None,
        include_definition_hashes: bool = True,
        bundle_asset_hash: str | None = None,
        extra_labels: Sequence[str] = (),
    ) -> ShareLinkPayload:
        """Assemble a canonical `ShareLinkPayload` from a `Project` plus optional mission, verdict, and trajectory."""
        if not isinstance(project, Project):
            raise TypeError(f"project는 Project 인스턴스여야 한다: {type(project).__name__}")
        ordered = canonical_order(project)
        p_hash = project_hash(ordered)
        def_hashes = _definition_hashes_for_project(ordered) if include_definition_hashes else ()
        mission_ref = mission_ref_from_spec(mission) if mission is not None else None
        verdict_ref = verdict_ref_from_verdict(verdict) if verdict is not None else None

        traj_obj: TrajectoryEvidence | None = None
        if trajectory is not None:
            try:
                traj_obj = trajectory_evidence(trajectory)
            except UntaggedTrajectory as exc:
                raise UntaggedEvidenceError(str(exc)) from None

        labels = _default_labels(
            replay_mode=replay_mode,
            has_verdict=verdict_ref is not None,
            has_trajectory=traj_obj is not None,
            extra_labels=extra_labels,
        )
        return ShareLinkPayload(
            format=SHARE_LINK_FORMAT,
            version=SHARE_LINK_SCHEMA_VERSION,
            origin_runtime=origin_runtime,
            replay_mode=replay_mode,
            project_id=project_id,
            project_hash=p_hash,
            planet=ordered.world.planet,
            revision=revision,
            definition_hashes=def_hashes,
            mission=mission_ref,
            verdict=verdict_ref,
            trajectory=traj_obj,
            bundle_asset_hash=bundle_asset_hash,
            labels=labels,
        )

    def canonical_json(self, payload: ShareLinkPayload) -> str:
        """Deterministic canonical JSON representation of `payload` (UTF-8, sorted keys, compact)."""
        raw = payload.model_dump(mode="json")
        if raw.get("definition_hashes"):
            raw["definition_hashes"] = sorted(
                raw["definition_hashes"], key=lambda item: (item["kind"], item["id"])
            )
        return _compact_canonical_json(raw)

    def payload_hash(self, payload: ShareLinkPayload) -> str:
        """Deterministic `sha256:` digest of `canonical_json(payload)`."""
        return _sha256_text(self.canonical_json(payload))

    def encode(self, payload: ShareLinkPayload, *, compress: bool | None = None) -> str:
        """Encode `payload` into a deterministic URL-safe share token (`v1z.<b64>` or `v1j.<b64>`)."""
        use_compress = self.compress if compress is None else compress
        utf8_bytes = self.canonical_json(payload).encode("utf-8")
        if use_compress:
            compressed = zlib.compress(utf8_bytes, level=9)
            return TOKEN_PREFIX_ZLIB + _b64url_encode(compressed)
        return TOKEN_PREFIX_PLAIN + _b64url_encode(utf8_bytes)

    def _extract_token(self, token_or_url: str) -> str:
        text = token_or_url.strip()
        if not text:
            raise ShareLinkDecodeError("비어 있는 공유 링크 토큰 또는 URL이다")
        if text.startswith((TOKEN_PREFIX_ZLIB, TOKEN_PREFIX_PLAIN)):
            return text
        if "://" in text or text.startswith("/"):
            parsed = urlsplit(text)
            params = dict(parse_qsl(parsed.query, keep_blank_values=True))
            if "bundle" in params and params["bundle"]:
                return params["bundle"]
            frag_params = dict(parse_qsl(parsed.fragment, keep_blank_values=True))
            if "bundle" in frag_params and frag_params["bundle"]:
                return frag_params["bundle"]
            raise ShareLinkDecodeError("공유 URL에 'bundle' 파라미터가 없다")
        raise ShareLinkDecodeError(
            f"알 수 없는 공유 토큰 접두사다 (지원: {TOKEN_PREFIX_ZLIB}, {TOKEN_PREFIX_PLAIN})"
        )

    def decode(self, token_or_url: str) -> ShareLinkPayload:
        """Decode and validate a share token or replay URL into a `ShareLinkPayload`."""
        token = self._extract_token(token_or_url)
        if token.startswith(TOKEN_PREFIX_ZLIB):
            raw_bytes = _b64url_decode(token[len(TOKEN_PREFIX_ZLIB) :])
            decompressor = zlib.decompressobj()
            try:
                decompressed = decompressor.decompress(raw_bytes, MAX_DECOMPRESSED_BYTES + 1)
                if len(decompressed) > MAX_DECOMPRESSED_BYTES or decompressor.unconsumed_tail:
                    raise ShareLinkDecodeError("공유 링크 페이로드가 최대 허용 압축 해제 크기를 초과했다")
                tail = decompressor.flush()
                if len(decompressed) + len(tail) > MAX_DECOMPRESSED_BYTES:
                    raise ShareLinkDecodeError("공유 링크 페이로드가 최대 허용 압축 해제 크기를 초과했다")
                json_bytes = decompressed + tail
            except zlib.error as exc:
                raise ShareLinkDecodeError(f"손상된 압축 공유 토큰: {exc}") from None
        elif token.startswith(TOKEN_PREFIX_PLAIN):
            json_bytes = _b64url_decode(token[len(TOKEN_PREFIX_PLAIN) :])
            if len(json_bytes) > MAX_DECOMPRESSED_BYTES:
                raise ShareLinkDecodeError("공유 링크 페이로드가 최대 허용 크기를 초과했다")
        else:
            raise ShareLinkDecodeError(
                f"알 수 없는 공유 토큰 접두사다 (지원: {TOKEN_PREFIX_ZLIB}, {TOKEN_PREFIX_PLAIN})"
            )

        try:
            text = json_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ShareLinkDecodeError(f"공유 토큰이 유효한 UTF-8이 아니다: {exc}") from None

        data = _strict_json_loads(text)
        if not isinstance(data, Mapping):
            raise ShareLinkDecodeError("공유 링크 페이로드는 JSON 객체여야 한다")

        fmt = data.get("format")
        if fmt != SHARE_LINK_FORMAT:
            raise ShareLinkDecodeError(f"지원하지 않는 공유 링크 형식이다: {fmt!r}")

        version = data.get("version")
        if version != SHARE_LINK_SCHEMA_VERSION:
            raise ShareLinkVersionError(
                f"지원하지 않는 공유 링크 버전이다: {version!r} (지원 버전: {SHARE_LINK_SCHEMA_VERSION})"
            )

        try:
            return ShareLinkPayload.model_validate(data)
        except UntaggedEvidenceError:
            raise
        except ValidationError as exc:
            # Propagate UntaggedEvidenceError wrapped by pydantic when raised in a model_validator
            for err in exc.errors():
                ctx_err = err.get("ctx", {}).get("error")
                if isinstance(ctx_err, UntaggedEvidenceError):
                    raise ctx_err from None
            raise ShareLinkDecodeError(f"공유 링크 스키마 검증 실패: {exc}") from None

    def _build_url(
        self,
        base_url: str,
        payload: ShareLinkPayload,
        *,
        target_runtime: ClientRuntime,
        mode: ReplayMode,
        token: str,
        autoplay: bool = False,
        start_tick: int | None = None,
    ) -> str:
        if start_tick is not None and start_tick < 0:
            raise ValueError("start_tick은 0 이상이어야 한다")
        parsed = urlsplit(base_url)
        existing = parse_qsl(parsed.query, keep_blank_values=True)
        query_items: list[tuple[str, str]] = [
            (k, v)
            for k, v in existing
            if k not in {"v", "rt", "mode", "origin", "planet", "project", "bundle", "autoplay", "tick"}
        ]
        query_items.extend(
            [
                ("v", str(payload.version)),
                ("rt", target_runtime.value),
                ("mode", mode.value),
                ("origin", payload.origin_runtime.value),
                ("planet", payload.planet),
                ("project", payload.project_id),
                ("bundle", token),
            ]
        )
        if autoplay:
            query_items.append(("autoplay", "1"))
        if start_tick is not None:
            query_items.append(("tick", str(start_tick)))
        return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urlencode(query_items), parsed.fragment))

    def build_web_replay_url(
        self,
        payload: ShareLinkPayload,
        *,
        base_url: str | None = None,
        replay_mode: ReplayMode | None = None,
        autoplay: bool = False,
        start_tick: int | None = None,
    ) -> str:
        """Build a static Web play-page replay URL for any Web- or Godot-authored `ShareLinkPayload`.

        Defaults to `ReplayMode.RECORDED_REPLAY` (F3/H8); refuses `ReplayMode.PLAY_PHYSICS` on the web
        play page because Jolt play physics is Godot-only.
        """
        mode = ReplayMode.RECORDED_REPLAY if replay_mode is None else replay_mode
        if mode is ReplayMode.PLAY_PHYSICS:
            raise ShareLinkError(
                "웹 플레이 페이지는 Godot 플레이 물리 모드(play_physics)를 열 수 없다: "
                "recorded_replay 또는 wasm_preview를 사용해야 한다"
            )
        token = self.encode(payload)
        return self._build_url(
            base_url or self.web_base_url,
            payload,
            target_runtime=ClientRuntime.WEB,
            mode=mode,
            token=token,
            autoplay=autoplay,
            start_tick=start_tick,
        )

    def build_godot_replay_url(
        self,
        payload: ShareLinkPayload,
        *,
        scheme_url: str | None = None,
        replay_mode: ReplayMode | None = None,
        autoplay: bool = False,
        start_tick: int | None = None,
    ) -> str:
        """Build a Godot client deep-link URL (`kinetra://play?...`) for a `ShareLinkPayload`.

        Defaults to `payload.replay_mode` (or `RECORDED_REPLAY`); refuses `WASM_PREVIEW` on Godot.
        """
        mode = payload.replay_mode if replay_mode is None else replay_mode
        if mode is ReplayMode.WASM_PREVIEW:
            raise ShareLinkError(
                "Godot 클라이언트는 브라우저 WASM 미리보기 모드(wasm_preview)를 열 수 없다: "
                "recorded_replay 또는 play_physics를 사용해야 한다"
            )
        token = self.encode(payload)
        return self._build_url(
            scheme_url or self.godot_scheme_url,
            payload,
            target_runtime=ClientRuntime.GODOT,
            mode=mode,
            token=token,
            autoplay=autoplay,
            start_tick=start_tick,
        )

    def build_replay_urls(
        self,
        payload: ShareLinkPayload,
        *,
        web_base_url: str | None = None,
        godot_scheme_url: str | None = None,
        web_replay_mode: ReplayMode = ReplayMode.RECORDED_REPLAY,
        godot_replay_mode: ReplayMode | None = None,
        autoplay: bool = False,
        start_tick: int | None = None,
    ) -> ReplayUrls:
        """Build paired Web and Godot replay URLs sharing the exact same canonical share token."""
        token = self.encode(payload)
        p_hash = self.payload_hash(payload)
        if web_replay_mode is ReplayMode.PLAY_PHYSICS:
            raise ShareLinkError("웹 플레이 페이지 URL에는 recorded_replay 또는 wasm_preview만 허용된다")
        g_mode = payload.replay_mode if godot_replay_mode is None else godot_replay_mode
        if g_mode is ReplayMode.WASM_PREVIEW:
            raise ShareLinkError("Godot URL에는 recorded_replay 또는 play_physics만 허용된다")
        web_url = self._build_url(
            web_base_url or self.web_base_url,
            payload,
            target_runtime=ClientRuntime.WEB,
            mode=web_replay_mode,
            token=token,
            autoplay=autoplay,
            start_tick=start_tick,
        )
        godot_url = self._build_url(
            godot_scheme_url or self.godot_scheme_url,
            payload,
            target_runtime=ClientRuntime.GODOT,
            mode=g_mode,
            token=token,
            autoplay=autoplay,
            start_tick=start_tick,
        )
        return ReplayUrls(
            web_url=web_url,
            godot_url=godot_url,
            token=token,
            payload_hash=p_hash,
            token_length=len(token),
            exceeds_url_advisory_limit=len(token) > self.max_token_chars,
        )

    def parse_replay_url(self, url: str) -> tuple[ClientRuntime, ReplayMode, ShareLinkPayload, dict[str, str]]:
        """Parse a Web or Godot replay URL and verify query metadata agrees with the decoded payload."""
        parsed = urlsplit(url.strip())
        params = dict(parse_qsl(parsed.query, keep_blank_values=True))
        if "bundle" not in params or not params["bundle"]:
            raise ShareLinkDecodeError("리플레이 URL에 'bundle' 파라미터가 없다")
        payload = self.decode(params["bundle"])

        if "v" in params and params["v"] != str(payload.version):
            raise ShareLinkVersionError(
                f"URL 버전({params['v']!r})이 페이로드 버전({payload.version})과 다르다"
            )
        if "origin" in params and params["origin"] != payload.origin_runtime.value:
            raise ShareLinkDecodeError(
                f"URL origin({params['origin']!r})이 페이로드 origin_runtime({payload.origin_runtime.value!r})과 다르다"
            )
        if "planet" in params and params["planet"] != payload.planet:
            raise ShareLinkDecodeError(
                f"URL planet({params['planet']!r})이 페이로드 planet({payload.planet!r})과 다르다"
            )
        if "project" in params and params["project"] != payload.project_id:
            raise ShareLinkDecodeError(
                f"URL project({params['project']!r})이 페이로드 project_id({payload.project_id!r})과 다르다"
            )

        rt_raw = params.get("rt")
        if rt_raw is None:
            target_runtime = ClientRuntime.GODOT if parsed.scheme == "kinetra" else ClientRuntime.WEB
        else:
            try:
                target_runtime = ClientRuntime(rt_raw)
            except ValueError as exc:
                raise ShareLinkDecodeError(f"알 수 없는 대상 런타임(rt): {rt_raw!r}") from exc

        mode_raw = params.get("mode", ReplayMode.RECORDED_REPLAY.value)
        try:
            mode = ReplayMode(mode_raw)
        except ValueError as exc:
            raise ShareLinkDecodeError(f"알 수 없는 리플레이 모드(mode): {mode_raw!r}") from exc

        if target_runtime is ClientRuntime.WEB and mode is ReplayMode.PLAY_PHYSICS:
            raise ShareLinkDecodeError("웹 리플레이 URL은 play_physics 모드를 열 수 없다")
        if target_runtime is ClientRuntime.GODOT and mode is ReplayMode.WASM_PREVIEW:
            raise ShareLinkDecodeError("Godot 리플레이 URL은 wasm_preview 모드를 열 수 없다")

        meta = {k: v for k, v in params.items() if k != "bundle"}
        return target_runtime, mode, payload, meta

    def validate_compatibility(
        self,
        token_or_payload: str | ShareLinkPayload,
        *,
        target_runtime: ClientRuntime = ClientRuntime.WEB,
        local_project: Project | None = None,
        local_mission: MissionRef | BaseModel | Mapping[str, Any] | None = None,
        local_verdict: VerdictEvidenceRef | BaseModel | Mapping[str, Any] | None = None,
        local_trajectory: TrajectoryEvidence | Mapping[str, Any] | None = None,
        local_platform: PlatformTag | None = None,
    ) -> ShareLinkValidationResult:
        """Validate whether a share bundle opens cleanly on `target_runtime` and compare H1 evidence honestly."""
        try:
            payload = (
                token_or_payload
                if isinstance(token_or_payload, ShareLinkPayload)
                else self.decode(token_or_payload)
            )
        except ShareLinkError as exc:
            return ShareLinkValidationResult(
                compatible=False,
                status=CompatStatus.INCOMPATIBLE,
                origin_runtime=None,
                target_runtime=target_runtime,
                can_open_in_target=False,
                requires_recorded_replay_only=True,
                errors=(str(exc),),
                labels=(SHARE_REPLAY_ONLY_LABEL,),
                reason_ko=f"공유 번들을 해석할 수 없어 {target_runtime.value} 런타임에서 열 수 없다: {exc}",
            )

        errors: list[str] = []
        warnings: list[str] = []
        differing_fields: list[str] = []
        differing_platform: list[str] = []

        # 1. Project hash check
        project_hash_matches: bool | None = None
        if local_project is not None:
            local_p_hash = project_hash(canonical_order(local_project))
            project_hash_matches = local_p_hash == payload.project_hash
            if not project_hash_matches:
                errors.append(
                    f"프로젝트 해시 불일치: 번들={payload.project_hash}, 로컬={local_p_hash}"
                )
                differing_fields.append("project_hash")

        # 2. Mission hash check
        mission_hash_matches: bool | None = None
        if local_mission is not None:
            local_m_ref = mission_ref_from_spec(local_mission)
            if payload.mission is None:
                mission_hash_matches = False
                errors.append("공유 번들에 미션 정의 해시가 없으나 로컬 미션과 대조를 요청했다")
                differing_fields.append("mission")
            else:
                mission_hash_matches = local_m_ref.mission_hash == payload.mission.mission_hash
                if not mission_hash_matches:
                    errors.append(
                        f"미션 해시 불일치: 번들={payload.mission.mission_hash}, 로컬={local_m_ref.mission_hash}"
                    )
                    differing_fields.append("mission_hash")

        # 3. Verdict comparison (strict H1/H2/H5)
        verdict_cmp: CompatStatus | None = None
        if local_verdict is not None:
            try:
                local_v_ref = verdict_ref_from_verdict(local_verdict)
            except ShareLinkError as exc:
                errors.append(str(exc))
                verdict_cmp = CompatStatus.INCOMPATIBLE
            else:
                if payload.verdict is None:
                    verdict_cmp = CompatStatus.NOT_COMPARABLE
                    differing_fields.append("verdict")
                    warnings.append("공유 번들에 판정이 첨부되지 않아 로컬 판정과 비교할 수 없다")
                else:
                    verdict_cmp, v_fields, v_plat_diff = compare_verdict_refs(payload.verdict, local_v_ref)
                    for field in v_fields:
                        if field not in differing_fields:
                            differing_fields.append(field)
                    for comp in v_plat_diff:
                        if comp not in differing_platform:
                            differing_platform.append(comp)
                    if verdict_cmp is CompatStatus.NOT_COMPARABLE:
                        warnings.append(
                            "판정 비교 불가(H1/H5): 요청 또는 플랫폼 태그가 달라 p_success와 판정 해시를 비교하지 않았다"
                        )
                    elif verdict_cmp is CompatStatus.MISMATCH:
                        errors.append(
                            "동일 요청·동일 H1 플랫폼 태그에서 판정 기록이 불일치한다(H2)"
                        )

        # 4. Trajectory comparison (strict H1/H2 via kinetra_core.compare_trajectories)
        traj_cmp: TrajectoryComparison | None = None
        if local_trajectory is not None:
            try:
                local_traj = trajectory_evidence(local_trajectory)
            except UntaggedTrajectory as exc:
                errors.append(str(exc))
            else:
                if payload.trajectory is None:
                    traj_cmp = TrajectoryComparison.NOT_COMPARABLE
                    if "trajectory" not in differing_fields:
                        differing_fields.append("trajectory")
                    warnings.append("공유 번들에 궤적 증거가 없어 로컬 궤적과 비교할 수 없다")
                else:
                    traj_cmp = compare_trajectories(payload.trajectory, local_traj)
                    _, t_plat_diff = compare_platform_tags(payload.trajectory.platform, local_traj.platform)
                    for comp in t_plat_diff:
                        if comp not in differing_platform:
                            differing_platform.append(comp)
                    if traj_cmp is TrajectoryComparison.NOT_COMPARABLE:
                        if "platform" not in differing_fields:
                            differing_fields.append("platform")
                        warnings.append(
                            "궤적 비교 불가(H1/H2): 플랫폼 태그가 달라 궤적 해시를 재현 확인으로 비교하지 않았다"
                        )
                    elif traj_cmp is TrajectoryComparison.MISMATCH:
                        errors.append("동일 H1 플랫폼 태그에서 궤적 해시가 불일치한다(H2)")

        # 5. Direct H1 platform-tag comparison against local_platform (if provided)
        platform_cmp: CompatStatus | None = None
        bundle_platform = (
            payload.verdict.platform
            if payload.verdict is not None
            else (payload.trajectory.platform if payload.trajectory is not None else None)
        )
        if local_platform is not None and bundle_platform is not None:
            platform_cmp, p_diff = compare_platform_tags(bundle_platform, local_platform)
            for comp in p_diff:
                if comp not in differing_platform:
                    differing_platform.append(comp)
            if platform_cmp is CompatStatus.NOT_COMPARABLE:
                if "platform" not in differing_fields:
                    differing_fields.append("platform")
                warnings.append(
                    f"플랫폼 태그 불일치(H1): 다른 환경({', '.join(p_diff)})에서 기록된 번들이므로 "
                    "해시·판정 재현 비교는 '비교 불가(not_comparable)'로 표시하고 기록 재생만 수행한다"
                )
        elif differing_platform:
            platform_cmp = CompatStatus.NOT_COMPARABLE
        elif (
            verdict_cmp in (CompatStatus.MATCH, CompatStatus.MISMATCH)
            or traj_cmp in (TrajectoryComparison.MATCH, TrajectoryComparison.MISMATCH)
        ):
            platform_cmp = CompatStatus.MATCH

        # 6. Cross-runtime replay note
        if payload.origin_runtime != target_runtime:
            warnings.append(
                f"교차 런타임 열기({payload.origin_runtime.value} -> {target_runtime.value}): "
                "같은 정규 Project/Mission 해시로 열며, 기록된 궤적을 재시뮬 없이 재생한다(F3/H8)"
            )

        # 7. Overall status synthesis
        if project_hash_matches is False or mission_hash_matches is False or verdict_cmp is CompatStatus.INCOMPATIBLE:
            status = CompatStatus.INCOMPATIBLE
            can_open = False
            compatible = False
            reason_ko = "프로젝트 또는 미션 해시·증거 형식이 맞지 않아 호환 불가하다"
        elif verdict_cmp is CompatStatus.MISMATCH or traj_cmp is TrajectoryComparison.MISMATCH:
            status = CompatStatus.MISMATCH
            can_open = True
            compatible = False
            reason_ko = "같은 H1 플랫폼 태그에서 판정 또는 궤적 해시가 불일치했다(H2)"
        elif errors:
            status = CompatStatus.INCOMPATIBLE
            can_open = False
            compatible = False
            reason_ko = "; ".join(errors)
        elif (
            verdict_cmp is CompatStatus.NOT_COMPARABLE
            or traj_cmp is TrajectoryComparison.NOT_COMPARABLE
            or platform_cmp is CompatStatus.NOT_COMPARABLE
        ):
            status = CompatStatus.NOT_COMPARABLE
            can_open = True
            compatible = True
            diff_summary = ", ".join(differing_platform or differing_fields)
            reason_ko = (
                f"공유 번들은 {target_runtime.value} 런타임에서 기록 재생으로 열 수 있으나, "
                f"H1 플랫폼 태그 또는 요청 조건 차이({diff_summary})로 인해 재현 비교는 비교 불가(not_comparable)다"
            )
        else:
            status = CompatStatus.MATCH
            can_open = True
            compatible = True
            reason_ko = (
                f"{payload.origin_runtime.value}에서 생성한 공유 번들이 "
                f"{target_runtime.value} 런타임과 완전히 호환된다"
            )

        labels = list(payload.labels)
        if SHARE_REPLAY_ONLY_LABEL not in labels:
            labels.insert(0, SHARE_REPLAY_ONLY_LABEL)
        if target_runtime is ClientRuntime.WEB and payload.replay_mode is ReplayMode.PLAY_PHYSICS:
            if SHARE_GODOT_PLAY_PHYSICS_LABEL not in labels:
                labels.append(SHARE_GODOT_PLAY_PHYSICS_LABEL)

        return ShareLinkValidationResult(
            compatible=compatible,
            status=status,
            origin_runtime=payload.origin_runtime,
            target_runtime=target_runtime,
            can_open_in_target=can_open,
            requires_recorded_replay_only=True,
            project_hash_matches=project_hash_matches,
            mission_hash_matches=mission_hash_matches,
            verdict_comparison=verdict_cmp,
            trajectory_comparison=traj_cmp,
            platform_comparison=platform_cmp,
            differing_platform_components=tuple(differing_platform),
            differing_fields=tuple(differing_fields),
            warnings=tuple(warnings),
            errors=tuple(errors),
            labels=tuple(labels),
            reason_ko=reason_ko,
        )

    def compare_bundles(
        self,
        bundle_a: str | ShareLinkPayload,
        bundle_b: str | ShareLinkPayload,
    ) -> ShareLinkValidationResult:
        """Compare two share bundles (e.g. Godot-authored vs Web-authored) under GD-05 & H1/H2/H5 rules."""
        payload_a = bundle_a if isinstance(bundle_a, ShareLinkPayload) else self.decode(bundle_a)
        payload_b = bundle_b if isinstance(bundle_b, ShareLinkPayload) else self.decode(bundle_b)

        errors: list[str] = []
        warnings: list[str] = []
        differing_fields: list[str] = []
        differing_platform: list[str] = []

        project_matches = payload_a.project_hash == payload_b.project_hash
        if not project_matches:
            differing_fields.append("project_hash")
            errors.append(
                f"두 번들의 프로젝트 해시가 다르다: {payload_a.project_hash} != {payload_b.project_hash}"
            )

        mission_matches: bool | None = None
        if payload_a.mission is not None or payload_b.mission is not None:
            if payload_a.mission is None or payload_b.mission is None:
                mission_matches = False
                differing_fields.append("mission")
                errors.append("한쪽 번들에만 미션 정의가 첨부되어 있다")
            else:
                mission_matches = payload_a.mission.mission_hash == payload_b.mission.mission_hash
                if not mission_matches:
                    differing_fields.append("mission_hash")
                    errors.append(
                        f"두 번들의 미션 해시가 다르다: {payload_a.mission.mission_hash} != {payload_b.mission.mission_hash}"
                    )

        verdict_cmp: CompatStatus | None = None
        if payload_a.verdict is not None and payload_b.verdict is not None:
            verdict_cmp, v_fields, v_plat = compare_verdict_refs(payload_a.verdict, payload_b.verdict)
            for f in v_fields:
                if f not in differing_fields:
                    differing_fields.append(f)
            for c in v_plat:
                if c not in differing_platform:
                    differing_platform.append(c)
        elif payload_a.verdict is not None or payload_b.verdict is not None:
            verdict_cmp = CompatStatus.NOT_COMPARABLE
            differing_fields.append("verdict")
            warnings.append("한쪽 번들에만 판정이 첨부되어 있어 판정은 비교 불가하다")

        traj_cmp: TrajectoryComparison | None = None
        if payload_a.trajectory is not None and payload_b.trajectory is not None:
            traj_cmp = compare_trajectories(payload_a.trajectory, payload_b.trajectory)
            _, t_plat = compare_platform_tags(payload_a.trajectory.platform, payload_b.trajectory.platform)
            for c in t_plat:
                if c not in differing_platform:
                    differing_platform.append(c)
            if traj_cmp is TrajectoryComparison.NOT_COMPARABLE and "platform" not in differing_fields:
                differing_fields.append("platform")
        elif payload_a.trajectory is not None or payload_b.trajectory is not None:
            traj_cmp = TrajectoryComparison.NOT_COMPARABLE
            differing_fields.append("trajectory")
            warnings.append("한쪽 번들에만 궤적 증거가 첨부되어 있어 궤적은 비교 불가하다")

        platform_cmp: CompatStatus | None
        if differing_platform:
            platform_cmp = CompatStatus.NOT_COMPARABLE
        elif (
            verdict_cmp in (CompatStatus.MATCH, CompatStatus.MISMATCH)
            or traj_cmp in (TrajectoryComparison.MATCH, TrajectoryComparison.MISMATCH)
        ):
            platform_cmp = CompatStatus.MATCH
        else:
            platform_cmp = None

        if not project_matches or mission_matches is False:
            status = CompatStatus.INCOMPATIBLE
            compatible = False
            can_open = False
            reason_ko = "두 공유 번들의 프로젝트 또는 미션 해시가 다르다"
        elif verdict_cmp is CompatStatus.MISMATCH or traj_cmp is TrajectoryComparison.MISMATCH:
            status = CompatStatus.MISMATCH
            compatible = False
            can_open = True
            reason_ko = "같은 H1 플랫폼 태그에서 두 공유 번들의 판정 또는 궤적 해시가 불일치했다(H2)"
        elif (
            verdict_cmp is CompatStatus.NOT_COMPARABLE
            or traj_cmp is TrajectoryComparison.NOT_COMPARABLE
            or platform_cmp is CompatStatus.NOT_COMPARABLE
        ):
            status = CompatStatus.NOT_COMPARABLE
            compatible = True
            can_open = True
            summary = ", ".join(differing_platform or differing_fields)
            reason_ko = (
                f"두 공유 번들은 같은 프로젝트/미션 해시를 가리키지만 H1 플랫폼 태그 또는 "
                f"증거 조건 차이({summary})로 인해 재현 비교는 비교 불가(not_comparable)다"
            )
        else:
            status = CompatStatus.MATCH
            compatible = True
            can_open = True
            reason_ko = "두 공유 번들의 프로젝트·미션·증거 해시와 H1 플랫폼 태그가 완전히 일치한다"

        return ShareLinkValidationResult(
            compatible=compatible,
            status=status,
            origin_runtime=payload_a.origin_runtime,
            target_runtime=payload_b.origin_runtime,
            can_open_in_target=can_open,
            requires_recorded_replay_only=True,
            project_hash_matches=project_matches,
            mission_hash_matches=mission_matches,
            verdict_comparison=verdict_cmp,
            trajectory_comparison=traj_cmp,
            platform_comparison=platform_cmp,
            differing_platform_components=tuple(differing_platform),
            differing_fields=tuple(differing_fields),
            warnings=tuple(warnings),
            errors=tuple(errors),
            labels=(SHARE_REPLAY_ONLY_LABEL, SHARE_PLATFORM_TAG_LABEL),
            reason_ko=reason_ko,
        )


__all__ = [
    "ClientRuntime",
    "CompatStatus",
    "DEFAULT_GODOT_SCHEME_URL",
    "DEFAULT_WEB_PLAY_BASE_URL",
    "MAX_DECOMPRESSED_BYTES",
    "MAX_INLINE_TOKEN_CHARS",
    "MIN_VERDICT_SAMPLES",
    "MissionRef",
    "PLATFORM_COMPONENTS",
    "ReplayMode",
    "ReplayUrls",
    "SHARE_GODOT_PLAY_PHYSICS_LABEL",
    "SHARE_LINK_FORMAT",
    "SHARE_LINK_SCHEMA_VERSION",
    "SHARE_NO_VERDICT_LABEL",
    "SHARE_PLATFORM_TAG_LABEL",
    "SHARE_REPLAY_ONLY_LABEL",
    "SHARE_WASM_PREVIEW_LABEL",
    "ShareLinkCodec",
    "ShareLinkDecodeError",
    "ShareLinkError",
    "ShareLinkPayload",
    "ShareLinkValidationResult",
    "ShareLinkVersionError",
    "TOKEN_PREFIX_PLAIN",
    "TOKEN_PREFIX_ZLIB",
    "UntaggedEvidenceError",
    "VERDICT_REQUEST_FIELDS",
    "VerdictEvidenceRef",
    "canonical_mission_dict",
    "compare_platform_tags",
    "compare_verdict_refs",
    "hash_goal_mapping",
    "hash_mission_definition",
    "hash_verdict_record",
    "mission_ref_from_spec",
    "verdict_ref_from_verdict",
]
