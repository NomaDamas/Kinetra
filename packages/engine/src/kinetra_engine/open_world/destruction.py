"""GD-03 open-world map streaming & multi-body destruction manager (#251).

Implements deterministic open-world chunk streaming, floating-origin rebasing, LOD/debris culling
with an explicit active-body & bandwidth budget guard, BFS/wavefront break propagation queueing,
deterministic destruction ordering & SHA-256 replay hashing, and native MuJoCo platform-tagged
destruction measurements.

Design & honesty rules (G2 / V1 / V2 / V4 / V5 / `engine.md` 3.5, 5.1, 5.4, 6.1):
- **Zero hardcoded gravity or liquid density literals:** Every physics benchmark resolves planet
  gravity and ground friction strictly from `kinetra_core.load_body(planet)`.
- **Deterministic destruction & replay hashing:** Break requests are ordered canonically by
  `(tick, hop, bond_id)` and bonds are released in sorted `bond_id` order (`compiler/breaks.py`
  convention). Replay hashes fold `(map_id, planet, seed, floating_origin, chunk_membership,
  ordered_breaks, active_body_states)` via canonical JSON SHA-256 so repeated runs on the same
  platform produce bit-identical digests.
- **Budget guard backed by M-05 (`open_world_budget.py`):** Evaluates active rigid-body count,
  debris cap, float32 floating-origin ULP, and 60 Hz pose-stream bandwidth on every scene tick,
  downgrading/culling distant debris deterministically by `(lod_priority, distance_desc, age_desc,
  body_id)` instead of silently overflowing budgets.
- **Honest platform tagging & load gating (H1, T1):** Every native MuJoCo destruction measurement
  records the 8-component `PlatformTag` (`kinetra_engine.run.platform_tag`), before/after
  `HostLoadSnapshot`, idle-machine status (`load_1m < cores`), and explicit `[확인 필요]` markers
  when Godot + Jolt measurements are absent — never claiming real-time pass or verdict equivalence
  without measured idle-machine evidence.
"""

from __future__ import annotations

import hashlib
import heapq
import json
import math
import time
from collections import defaultdict
from collections.abc import Iterable, Sequence
from datetime import datetime, timezone
from enum import StrEnum
from typing import Annotated, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import BODY_IDS, PlatformTag, load_body
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED
from kinetra_engine.compat.godot_adapter import GODOT_PLAY_PHYSICS_LABELS, UNVERIFIED_MARKER
from kinetra_engine.compiler.breaks import BREAK_LABEL
from kinetra_engine.open_world_budget import (
    DEFAULT_BANDWIDTH_BUDGET_MBPS,
    DEFAULT_BODY_BOX_HALF_M,
    DEFAULT_BOX_DENSITY_KG_M3,
    DEFAULT_FLOAT32_PRECISION_LIMIT_M,
    DEFAULT_POSE_RATE_HZ,
    DEFAULT_S1_BODY_THRESHOLD,
    DEFAULT_T1_MIN_BODIES,
    DEFAULT_T1_RTF_THRESHOLD,
    POSE_BYTES_PER_BODY,
    QUANTIZED_POSE_BYTES_PER_BODY,
    BudgetStatus,
    HostLoadSnapshot,
    OpenWorldMapSpec,
    ScopeOwner,
    estimate_pose_stream_mbps,
    evaluate_open_world_map_budget,
    float32_ulp_at,
)
from kinetra_engine.run.platform_tag import platform_tag

GD03_DESTRUCTION_SCHEMA_VERSION: Literal[1] = 1
"""Schema version for serialized GD-03 open-world destruction snapshots and measurements."""

DEFAULT_LOD_FULL_RADIUS_M = 200.0
"""Distance from focus within which bodies run at full simulation fidelity (`default`)."""

DEFAULT_LOD_SIMPLIFIED_RADIUS_M = 500.0
"""Distance from focus within which bodies run at simplified/sleeping LOD (`default`)."""

DEFAULT_DEBRIS_BUDGET = 128
"""Default cap on simultaneously retained active debris fragments before deterministic culling (`default`)."""

DEFAULT_PROPAGATION_ATTENUATION = 0.55
"""Fraction of a broken bond's excess load transferred to each intact neighboring bond (`default`)."""

DEFAULT_PROPAGATION_MAX_HOPS = 6
"""Maximum cascade hop depth processed per tick to bound destruction propagation cost (`default`)."""

GD03_PLAY_PHYSICS_LABEL = GODOT_PLAY_PHYSICS_LABELS["play_physics"]
"""V1 screen disclaimer whenever open-world play physics is displayed instead of verdict Monte Carlo."""

GD03_HONESTY_LABEL = (
    "GD-03 열린 세계 맵·다물체 파괴: 모든 파단 순서는 (tick, hop, bond_id) 결정론적 규범 순서와 "
    "SHA-256 리플레이 해시로 기록하며, 모든 실측 배속은 8항목 플랫폼 태그(H1)와 호스트 부하"
    f"(load_1m < cores)를 함께 남긴다. 미측정 엔진 항목은 {UNVERIFIED_MARKER}로 명시한다"
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=500)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Sha256Hex = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
_Vec3 = tuple[_Finite, _Finite, _Finite]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- Enums ----------------------------------------------------------------------------------------------------


class DestructionLodLevel(StrEnum):
    """Simulation and streaming detail tier assigned to each open-world body."""

    FULL = "full"
    """Active full rigid-body & breakable-bond simulation inside the near focus radius."""

    SIMPLIFIED = "simplified"
    """Coarser/sleeping mid-range simulation tier retained within the streaming neighborhood."""

    CULLED = "culled"
    """Parked or culled out of active simulation (distant chunk unloaded or debris budget exceeded)."""


class BodyDestructionState(StrEnum):
    """Lifecycle state of a body inside an `OpenWorldScene`."""

    INTACT = "intact"
    """Original structural body with zero or more intact bonds."""

    FRACTURED = "fractured"
    """Structural body that has had at least one incident bond broken."""

    DEBRIS = "debris"
    """Detached free fragment eligible for distance/age/budget culling."""

    CULLED = "culled"
    """Removed from the active simulation set by chunk unloading or debris culling."""


# --- Coordinates, chunks & floating origin --------------------------------------------------------------------


class ChunkCoord(_Strict):
    """Integer `(cx, cy)` tile index on the open-world chunk grid."""

    cx: int = Field(strict=True)
    cy: int = Field(strict=True)

    def chebyshev_distance(self, other: "ChunkCoord") -> int:
        return max(abs(self.cx - other.cx), abs(self.cy - other.cy))

    def to_key(self) -> str:
        return f"{self.cx},{self.cy}"


def world_to_chunk(x_m: float, y_m: float, chunk_size_m: float) -> ChunkCoord:
    """Map continuous world `(x_m, y_m)` meters deterministically to its containing `ChunkCoord`."""
    if not (math.isfinite(x_m) and math.isfinite(y_m)):
        raise ValueError(f"world coordinates must be finite, got ({x_m!r}, {y_m!r})")
    if not (math.isfinite(chunk_size_m) and chunk_size_m > 0.0):
        raise ValueError(f"chunk_size_m must be positive finite, got {chunk_size_m!r}")
    return ChunkCoord(cx=math.floor(x_m / chunk_size_m), cy=math.floor(y_m / chunk_size_m))


class FloatingOriginFrame(_Strict):
    """Active floating-origin frame anchored at the focus chunk center to preserve float32 precision."""

    origin_chunk: ChunkCoord
    origin_world_m: _Vec3
    max_active_offset_m: _NonNegative
    local_float32_ulp_m: _NonNegative
    rebase_count: _NonNegativeInt = 0

    def world_to_local(self, pos_m: Sequence[float]) -> tuple[float, float, float]:
        """Convert world meters `(x, y, z)` into floating-origin local coordinates."""
        return (
            round(float(pos_m[0]) - self.origin_world_m[0], 6),
            round(float(pos_m[1]) - self.origin_world_m[1], 6),
            round(float(pos_m[2]) - self.origin_world_m[2], 6),
        )


class ChunkStreamingPolicy(_Strict):
    """Streaming, LOD, and floating-origin policy bound to an `OpenWorldMapSpec`."""

    chunk_size_m: _Positive = 250.0
    active_radius_chunks: _PositiveInt = 2
    preload_radius_chunks: _PositiveInt = 3
    lod_full_radius_m: _Positive = DEFAULT_LOD_FULL_RADIUS_M
    lod_simplified_radius_m: _Positive = DEFAULT_LOD_SIMPLIFIED_RADIUS_M
    max_active_bodies: _PositiveInt = DEFAULT_S1_BODY_THRESHOLD
    max_active_debris: _PositiveInt = DEFAULT_DEBRIS_BUDGET
    debris_max_age_ticks: _PositiveInt = 600
    rebase_threshold_chunks: _PositiveInt = 1
    use_quantized_poses: bool = False
    pose_rate_hz: _Positive = DEFAULT_POSE_RATE_HZ
    bandwidth_budget_mbps: _Positive = DEFAULT_BANDWIDTH_BUDGET_MBPS
    float32_precision_limit_m: _Positive = DEFAULT_FLOAT32_PRECISION_LIMIT_M

    @model_validator(mode="after")
    def _validate_policy(self) -> "ChunkStreamingPolicy":
        if self.preload_radius_chunks < self.active_radius_chunks:
            raise ValueError(
                f"preload_radius_chunks ({self.preload_radius_chunks}) must be >= "
                f"active_radius_chunks ({self.active_radius_chunks})"
            )
        if self.lod_simplified_radius_m < self.lod_full_radius_m:
            raise ValueError(
                f"lod_simplified_radius_m ({self.lod_simplified_radius_m}) must be >= "
                f"lod_full_radius_m ({self.lod_full_radius_m})"
            )
        if self.max_active_debris > self.max_active_bodies:
            raise ValueError(
                f"max_active_debris ({self.max_active_debris}) cannot exceed "
                f"max_active_bodies ({self.max_active_bodies})"
            )
        return self


class ChunkState(_Strict):
    """Deterministic state snapshot of one streamed chunk tile."""

    coord: ChunkCoord
    loaded: bool
    active: bool
    body_ids: tuple[str, ...]
    debris_ids: tuple[str, ...]
    intact_bond_count: _NonNegativeInt


class ChunkStreamDiff(_Strict):
    """Exact chunk load/unload and floating-origin rebase delta produced on focus update."""

    focus_chunk: ChunkCoord
    loaded_chunks: tuple[ChunkCoord, ...]
    unloaded_chunks: tuple[ChunkCoord, ...]
    active_chunks: tuple[ChunkCoord, ...]
    rebased_origin: bool
    floating_origin: FloatingOriginFrame


# --- Open-world bodies & breakable bonds ----------------------------------------------------------------------


class OpenWorldBody(_Strict):
    """Rigid body registered in an `OpenWorldScene` (structural element or detached debris)."""

    body_id: _Id
    position_m: _Vec3
    mass_kg: _Positive
    bounding_radius_m: _Positive = 0.1
    state: BodyDestructionState = BodyDestructionState.INTACT
    lod: DestructionLodLevel = DestructionLodLevel.FULL
    is_static: bool = False
    is_protected: bool = False
    """Protected bodies (e.g. player vehicle/hero chassis) are never culled by debris/LOD guards."""
    created_tick: _NonNegativeInt = 0
    detached_tick: _NonNegativeInt | None = None
    parent_body_id: _Id | None = None


class DestructionBond(_Strict):
    """Breakable structural bond joining two bodies (`compiler/breaks.py` scalar-threshold semantics)."""

    bond_id: _Id
    body_a: _Id
    body_b: _Id
    threshold_n: _Positive
    """Scalar force threshold [N] over the load window (same simplified model as `compiler/breaks.py`)."""
    load_n: _NonNegative = 0.0
    broken: bool = False
    broken_tick: _NonNegativeInt | None = None
    break_hop: _NonNegativeInt | None = None

    @model_validator(mode="after")
    def _validate_endpoints(self) -> "DestructionBond":
        if self.body_a == self.body_b:
            raise ValueError(f"bond {self.bond_id!r} cannot join body {self.body_a!r} to itself")
        return self


# --- Break propagation queue ----------------------------------------------------------------------------------


class BreakRequest(_Strict):
    """Queued break candidate with deterministic priority `(tick, hop, bond_id)`."""

    bond_id: _Id
    tick: _NonNegativeInt
    hop: _NonNegativeInt = 0
    applied_load_n: _Positive
    threshold_n: _Positive
    cause_bond_id: _Id | None = None

    @model_validator(mode="after")
    def _validate_load(self) -> "BreakRequest":
        if self.applied_load_n <= self.threshold_n:
            raise ValueError(
                f"BreakRequest for {self.bond_id!r} requires applied_load_n ({self.applied_load_n}) > "
                f"threshold_n ({self.threshold_n})"
            )
        return self


class BreakOrderRecord(_Strict):
    """Canonical record of one executed structural bond break in deterministic replay order."""

    sequence_index: _NonNegativeInt
    tick: _NonNegativeInt
    hop: _NonNegativeInt
    bond_id: _Id
    body_a: _Id
    body_b: _Id
    load_n: _Positive
    threshold_n: _Positive
    cause_bond_id: _Id | None = None
    spawned_debris_ids: tuple[_Id, ...] = ()


class BreakPropagationQueue:
    """Deterministic priority queue for multi-body break cascades ordered by `(tick, hop, bond_id)`.

    Deduplicates multiple pending requests targeting the same `bond_id` at or after the earliest
    `(tick, hop)` while keeping the maximum applied load so input insertion order never changes
    destruction order or replay hashes.
    """

    def __init__(
        self,
        *,
        attenuation: float = DEFAULT_PROPAGATION_ATTENUATION,
        max_hops: int = DEFAULT_PROPAGATION_MAX_HOPS,
    ) -> None:
        if not (math.isfinite(attenuation) and 0.0 <= attenuation <= 1.0):
            raise ValueError(f"attenuation must be in [0.0, 1.0], got {attenuation!r}")
        if not isinstance(max_hops, int) or max_hops < 0:
            raise ValueError(f"max_hops must be a non-negative int, got {max_hops!r}")
        self.attenuation = float(attenuation)
        self.max_hops = max_hops
        self._heap: list[tuple[int, int, str]] = []
        self._pending: dict[str, BreakRequest] = {}

    def __len__(self) -> int:
        return len(self._pending)

    def enqueue(self, request: BreakRequest) -> bool:
        """Insert or merge a `BreakRequest`; returns True if a new or earlier/stronger entry was queued."""
        if request.hop > self.max_hops:
            return False
        existing = self._pending.get(request.bond_id)
        if existing is None:
            self._pending[request.bond_id] = request
            heapq.heappush(self._heap, (request.tick, request.hop, request.bond_id))
            return True

        new_key = (request.tick, request.hop)
        old_key = (existing.tick, existing.hop)
        if new_key < old_key:
            self._pending[request.bond_id] = request
            heapq.heappush(self._heap, (request.tick, request.hop, request.bond_id))
            return True
        if new_key == old_key and request.applied_load_n > existing.applied_load_n:
            merged_cause = existing.cause_bond_id
            if request.cause_bond_id is not None and (
                merged_cause is None or request.cause_bond_id < merged_cause
            ):
                merged_cause = request.cause_bond_id
            self._pending[request.bond_id] = request.model_copy(update={"cause_bond_id": merged_cause})
            return True
        return False

    def pop_ready(self, up_to_tick: int) -> BreakRequest | None:
        """Pop the next canonical `BreakRequest` with `request.tick <= up_to_tick`, or `None`."""
        while self._heap:
            tick, hop, bond_id = self._heap[0]
            if tick > up_to_tick:
                return None
            heapq.heappop(self._heap)
            current = self._pending.get(bond_id)
            if current is None:
                continue
            if (current.tick, current.hop) != (tick, hop):
                # Stale heap entry superseded by an earlier (tick, hop) request
                continue
            del self._pending[bond_id]
            return current
        return None

    def clear(self) -> None:
        self._heap.clear()
        self._pending.clear()


# --- LOD & debris culling budget guard ------------------------------------------------------------------------


class DestructionBudgetReport(_Strict):
    """Per-tick active-body, debris, float32 precision, and pose-stream bandwidth budget status."""

    tick: _NonNegativeInt
    total_bodies: _NonNegativeInt
    active_bodies: _NonNegativeInt
    full_lod_bodies: _NonNegativeInt
    simplified_lod_bodies: _NonNegativeInt
    culled_bodies: _NonNegativeInt
    active_debris: _NonNegativeInt
    culled_debris_this_tick: _NonNegativeInt
    demoted_bodies_this_tick: _NonNegativeInt
    max_active_bodies: _PositiveInt
    max_active_debris: _PositiveInt
    estimated_bandwidth_mbps: _NonNegative
    bandwidth_budget_mbps: _Positive
    floating_origin_ulp_m: _NonNegative
    float32_precision_limit_m: _Positive
    body_budget_status: BudgetStatus
    debris_budget_status: BudgetStatus
    bandwidth_status: BudgetStatus
    precision_status: BudgetStatus
    overall_status: BudgetStatus
    scope_owner: ScopeOwner
    note: _NonEmpty


class LodBudgetGuard:
    """Enforces LOD tiers, debris caps, and active-body streaming budgets deterministically."""

    def __init__(self, policy: ChunkStreamingPolicy) -> None:
        self.policy = policy

    def evaluate_and_cull(
        self,
        *,
        tick: int,
        focus_pos_m: tuple[float, float, float],
        active_chunks: set[tuple[int, int]],
        bodies: dict[str, OpenWorldBody],
        floating_origin: FloatingOriginFrame,
    ) -> tuple[dict[str, OpenWorldBody], tuple[str, ...], tuple[str, ...], DestructionBudgetReport]:
        """Assign deterministic LOD tiers and cull excess debris/distant bodies to enforce budgets.

        Returns `(updated_bodies, culled_debris_ids, demoted_body_ids, budget_report)`.
        """
        pol = self.policy
        updated = dict(bodies)
        culled_debris: list[str] = []
        demoted_bodies: list[str] = []

        # Step 1: Assign baseline LOD from chunk membership & focus distance; expire aged debris.
        active_debris_candidates: list[tuple[float, int, str]] = []
        active_non_protected: list[tuple[int, float, str]] = []

        for body_id in sorted(updated):
            body = updated[body_id]
            if body.state is BodyDestructionState.CULLED:
                continue

            chunk = world_to_chunk(body.position_m[0], body.position_m[1], pol.chunk_size_m)
            in_active_chunk = (chunk.cx, chunk.cy) in active_chunks
            dx = body.position_m[0] - focus_pos_m[0]
            dy = body.position_m[1] - focus_pos_m[1]
            dz = body.position_m[2] - focus_pos_m[2]
            dist = math.sqrt(dx * dx + dy * dy + dz * dz)

            # Aged debris culling (never culls protected hero bodies)
            if (
                body.state is BodyDestructionState.DEBRIS
                and not body.is_protected
                and body.detached_tick is not None
                and (tick - body.detached_tick) > pol.debris_max_age_ticks
            ):
                updated[body_id] = body.model_copy(
                    update={"state": BodyDestructionState.CULLED, "lod": DestructionLodLevel.CULLED}
                )
                culled_debris.append(body_id)
                continue

            if not in_active_chunk and not body.is_protected:
                if body.state is BodyDestructionState.DEBRIS:
                    updated[body_id] = body.model_copy(
                        update={"state": BodyDestructionState.CULLED, "lod": DestructionLodLevel.CULLED}
                    )
                    culled_debris.append(body_id)
                elif body.lod is not DestructionLodLevel.CULLED:
                    updated[body_id] = body.model_copy(update={"lod": DestructionLodLevel.CULLED})
                    demoted_bodies.append(body_id)
                continue

            if dist <= pol.lod_full_radius_m or body.is_protected:
                target_lod = DestructionLodLevel.FULL
            elif dist <= pol.lod_simplified_radius_m:
                target_lod = DestructionLodLevel.SIMPLIFIED
            else:
                target_lod = DestructionLodLevel.CULLED

            if target_lod is DestructionLodLevel.CULLED and body.state is BodyDestructionState.DEBRIS:
                updated[body_id] = body.model_copy(
                    update={"state": BodyDestructionState.CULLED, "lod": DestructionLodLevel.CULLED}
                )
                culled_debris.append(body_id)
                continue

            if body.lod is not target_lod:
                updated[body_id] = body.model_copy(update={"lod": target_lod})
                if target_lod is DestructionLodLevel.CULLED:
                    demoted_bodies.append(body_id)

            if target_lod is not DestructionLodLevel.CULLED:
                if body.state is BodyDestructionState.DEBRIS and not body.is_protected:
                    age = tick - (body.detached_tick if body.detached_tick is not None else body.created_tick)
                    active_debris_candidates.append((dist, age, body_id))
                elif not body.is_protected and not body.is_static:
                    tier = 1 if target_lod is DestructionLodLevel.SIMPLIFIED else 0
                    active_non_protected.append((tier, dist, body_id))

        # Step 2: Enforce max_active_debris cap (cull farthest, then oldest, then highest body_id).
        if len(active_debris_candidates) > pol.max_active_debris:
            active_debris_candidates.sort(key=lambda item: (-item[0], -item[1], item[2]))
            excess_debris = len(active_debris_candidates) - pol.max_active_debris
            for _dist, _age, body_id in active_debris_candidates[:excess_debris]:
                updated[body_id] = updated[body_id].model_copy(
                    update={"state": BodyDestructionState.CULLED, "lod": DestructionLodLevel.CULLED}
                )
                culled_debris.append(body_id)
            active_debris_candidates = active_debris_candidates[excess_debris:]

        # Step 3: Enforce max_active_bodies cap (cull remaining debris first, then farthest SIMPLIFIED/FULL).
        def _active_dynamic_count() -> int:
            return sum(
                1
                for b in updated.values()
                if not b.is_static and b.lod is not DestructionLodLevel.CULLED and b.state is not BodyDestructionState.CULLED
            )

        overflow = _active_dynamic_count() - pol.max_active_bodies
        if overflow > 0:
            # First cull remaining debris (farthest -> oldest -> body_id)
            active_debris_candidates.sort(key=lambda item: (-item[0], -item[1], item[2]))
            for _dist, _age, body_id in active_debris_candidates:
                if overflow <= 0:
                    break
                updated[body_id] = updated[body_id].model_copy(
                    update={"state": BodyDestructionState.CULLED, "lod": DestructionLodLevel.CULLED}
                )
                culled_debris.append(body_id)
                overflow -= 1

        if overflow > 0:
            # Then demote non-protected structural bodies (SIMPLIFIED before FULL, farthest first, then body_id)
            active_non_protected.sort(key=lambda item: (-item[0], -item[1], item[2]))
            for _tier, _dist, body_id in active_non_protected:
                if overflow <= 0:
                    break
                if updated[body_id].lod is DestructionLodLevel.CULLED:
                    continue
                updated[body_id] = updated[body_id].model_copy(update={"lod": DestructionLodLevel.CULLED})
                demoted_bodies.append(body_id)
                overflow -= 1

        # Compute post-culling telemetry & budget status
        full_count = 0
        simplified_count = 0
        culled_count = 0
        active_debris_count = 0
        active_dynamic = 0
        for b in updated.values():
            if b.state is BodyDestructionState.CULLED or b.lod is DestructionLodLevel.CULLED:
                culled_count += 1
                continue
            if b.lod is DestructionLodLevel.FULL:
                full_count += 1
            else:
                simplified_count += 1
            if not b.is_static:
                active_dynamic += 1
            if b.state is BodyDestructionState.DEBRIS:
                active_debris_count += 1

        bytes_per_body = QUANTIZED_POSE_BYTES_PER_BODY if pol.use_quantized_poses else POSE_BYTES_PER_BODY
        bw_mbps = estimate_pose_stream_mbps(
            active_dynamic,
            pol.pose_rate_hz,
            bytes_per_body=bytes_per_body,
        )

        body_status = BudgetStatus.WITHIN_BUDGET if active_dynamic <= pol.max_active_bodies else BudgetStatus.EXCEEDED
        debris_status = (
            BudgetStatus.WITHIN_BUDGET if active_debris_count <= pol.max_active_debris else BudgetStatus.EXCEEDED
        )
        bw_status = BudgetStatus.WITHIN_BUDGET if bw_mbps <= pol.bandwidth_budget_mbps else BudgetStatus.EXCEEDED
        prec_status = (
            BudgetStatus.WITHIN_BUDGET
            if floating_origin.local_float32_ulp_m <= pol.float32_precision_limit_m
            else BudgetStatus.EXCEEDED
        )
        overall = (
            BudgetStatus.WITHIN_BUDGET
            if all(s is BudgetStatus.WITHIN_BUDGET for s in (body_status, debris_status, bw_status, prec_status))
            else BudgetStatus.EXCEEDED
        )
        if active_dynamic >= DEFAULT_T1_MIN_BODIES or bw_status is BudgetStatus.EXCEEDED:
            owner = ScopeOwner.GD_CONDITIONAL_TRACK
        elif len(updated) > DEFAULT_S1_BODY_THRESHOLD:
            owner = ScopeOwner.WEB_WITH_STREAMING
        else:
            owner = ScopeOwner.WEB_CORE

        culled_sorted = tuple(sorted(set(culled_debris)))
        demoted_sorted = tuple(sorted(set(demoted_bodies)))
        note = (
            f"tick={tick}: 활성 동적 강체 {active_dynamic}/{pol.max_active_bodies} "
            f"(FULL {full_count}, SIMPLIFIED {simplified_count}, 파편 {active_debris_count}/{pol.max_active_debris}), "
            f"대역폭 {bw_mbps:.2f}/{pol.bandwidth_budget_mbps:.2f} Mbit/s, "
            f"부동 원점 ULP {floating_origin.local_float32_ulp_m * 1000:.4f} mm"
        )
        report = DestructionBudgetReport(
            tick=tick,
            total_bodies=len(updated),
            active_bodies=active_dynamic,
            full_lod_bodies=full_count,
            simplified_lod_bodies=simplified_count,
            culled_bodies=culled_count,
            active_debris=active_debris_count,
            culled_debris_this_tick=len(culled_sorted),
            demoted_bodies_this_tick=len(demoted_sorted),
            max_active_bodies=pol.max_active_bodies,
            max_active_debris=pol.max_active_debris,
            estimated_bandwidth_mbps=round(bw_mbps, 4),
            bandwidth_budget_mbps=pol.bandwidth_budget_mbps,
            floating_origin_ulp_m=floating_origin.local_float32_ulp_m,
            float32_precision_limit_m=pol.float32_precision_limit_m,
            body_budget_status=body_status,
            debris_budget_status=debris_status,
            bandwidth_status=bw_status,
            precision_status=prec_status,
            overall_status=overall,
            scope_owner=owner,
            note=note,
        )
        return updated, culled_sorted, demoted_sorted, report


# --- Open-world scene step summary & replay hash --------------------------------------------------------------


class SceneStepSummary(_Strict):
    """Deterministic observable result of advancing `OpenWorldScene` by one tick."""

    tick: _NonNegativeInt
    focus_position_m: _Vec3
    stream_diff: ChunkStreamDiff
    breaks_executed: tuple[BreakOrderRecord, ...]
    culled_debris_ids: tuple[str, ...]
    demoted_body_ids: tuple[str, ...]
    budget: DestructionBudgetReport
    replay_hash: _Sha256Hex


def compute_destruction_replay_hash(
    *,
    map_id: str,
    planet: str,
    seed: int,
    tick: int,
    floating_origin: FloatingOriginFrame,
    loaded_chunks: Iterable[ChunkCoord],
    break_history: Sequence[BreakOrderRecord],
    bodies: dict[str, OpenWorldBody],
) -> str:
    """Compute canonical SHA-256 replay hash over world state and deterministic destruction log."""
    payload = {
        "schema_version": GD03_DESTRUCTION_SCHEMA_VERSION,
        "map_id": map_id,
        "planet": planet,
        "seed": seed,
        "tick": tick,
        "origin_chunk": [floating_origin.origin_chunk.cx, floating_origin.origin_chunk.cy],
        "origin_world_m": [round(c, 6) for c in floating_origin.origin_world_m],
        "loaded_chunks": sorted([c.cx, c.cy] for c in loaded_chunks),
        "breaks": [
            {
                "seq": rec.sequence_index,
                "tick": rec.tick,
                "hop": rec.hop,
                "bond_id": rec.bond_id,
                "load_n": round(rec.load_n, 6),
                "threshold_n": round(rec.threshold_n, 6),
                "cause": rec.cause_bond_id,
                "debris": list(rec.spawned_debris_ids),
            }
            for rec in break_history
        ],
        "bodies": [
            {
                "id": bid,
                "pos": [round(v, 6) for v in bodies[bid].position_m],
                "state": bodies[bid].state.value,
                "lod": bodies[bid].lod.value,
                "detached_tick": bodies[bid].detached_tick,
            }
            for bid in sorted(bodies)
        ],
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


# --- OpenWorldScene manager -----------------------------------------------------------------------------------


class OpenWorldScene:
    """Open-world map streaming & multi-body destruction coordinator (GD-03).

    Manages:
    1. Multi-km chunk streaming (`update_focus`) with floating-origin rebasing so client float32
       coordinates stay within `policy.float32_precision_limit_m`.
    2. Structural body/bond graph with deterministic BFS/wavefront break propagation
       (`apply_bond_loads`, `queue_break`, `step`) ordered canonically by `(tick, hop, bond_id)`.
    3. Debris detachment & `LodBudgetGuard` culling to enforce `max_active_bodies`,
       `max_active_debris`, and `bandwidth_budget_mbps` deterministically.
    4. Canonical SHA-256 `replay_hash()` and M-05 analytical map budget checks.
    """

    def __init__(
        self,
        map_spec: OpenWorldMapSpec,
        *,
        policy: ChunkStreamingPolicy | None = None,
        seed: int = 0,
        propagation_attenuation: float = DEFAULT_PROPAGATION_ATTENUATION,
        propagation_max_hops: int = DEFAULT_PROPAGATION_MAX_HOPS,
        debris_per_break: int = 1,
    ) -> None:
        if not (isinstance(seed, int) and 0 <= seed <= MAX_SEED):
            raise ValueError(f"seed must be in [0, {MAX_SEED}], got {seed!r}")
        if not isinstance(debris_per_break, int) or debris_per_break < 0:
            raise ValueError(f"debris_per_break must be >= 0, got {debris_per_break!r}")

        self.map_spec = map_spec
        self.policy = policy or ChunkStreamingPolicy(
            chunk_size_m=map_spec.chunk_size_m,
            active_radius_chunks=map_spec.active_radius_chunks,
            preload_radius_chunks=map_spec.active_radius_chunks + 1,
            max_active_bodies=map_spec.active_sim_bodies,
            max_active_debris=min(DEFAULT_DEBRIS_BUDGET, map_spec.active_sim_bodies),
            use_quantized_poses=map_spec.use_quantized_poses,
            pose_rate_hz=map_spec.pose_rate_hz,
            bandwidth_budget_mbps=map_spec.bandwidth_budget_mbps,
            float32_precision_limit_m=map_spec.float32_precision_limit_m,
        )
        self.seed = seed
        self.debris_per_break = debris_per_break

        self._tick: int = 0
        self._focus_pos: tuple[float, float, float] = (0.0, 0.0, 0.0)
        self._bodies: dict[str, OpenWorldBody] = {}
        self._bonds: dict[str, DestructionBond] = {}
        self._adjacency: dict[str, set[str]] = defaultdict(set)
        self._loaded_chunks: set[tuple[int, int]] = set()
        self._active_chunks: set[tuple[int, int]] = set()
        self._break_history: list[BreakOrderRecord] = []

        self._queue = BreakPropagationQueue(
            attenuation=propagation_attenuation,
            max_hops=propagation_max_hops,
        )
        self._lod_guard = LodBudgetGuard(self.policy)
        self._floating_origin = self._make_floating_origin(ChunkCoord(cx=0, cy=0), rebase_count=0)
        self.update_focus((0.0, 0.0, 0.0))

    @property
    def tick(self) -> int:
        return self._tick

    @property
    def focus_position_m(self) -> tuple[float, float, float]:
        return self._focus_pos

    @property
    def floating_origin(self) -> FloatingOriginFrame:
        return self._floating_origin

    @property
    def bodies(self) -> dict[str, OpenWorldBody]:
        return dict(self._bodies)

    @property
    def bonds(self) -> dict[str, DestructionBond]:
        return dict(self._bonds)

    @property
    def break_history(self) -> tuple[BreakOrderRecord, ...]:
        return tuple(self._break_history)

    @property
    def loaded_chunks(self) -> tuple[ChunkCoord, ...]:
        return tuple(ChunkCoord(cx=cx, cy=cy) for cx, cy in sorted(self._loaded_chunks))

    @property
    def active_chunks(self) -> tuple[ChunkCoord, ...]:
        return tuple(ChunkCoord(cx=cx, cy=cy) for cx, cy in sorted(self._active_chunks))

    def _chunk_center_world(self, coord: ChunkCoord) -> tuple[float, float, float]:
        cs = self.policy.chunk_size_m
        return ((coord.cx + 0.5) * cs, (coord.cy + 0.5) * cs, 0.0)

    def _make_floating_origin(self, origin_chunk: ChunkCoord, *, rebase_count: int) -> FloatingOriginFrame:
        max_offset = max(
            (self.policy.active_radius_chunks + 0.5) * self.policy.chunk_size_m,
            self.map_spec.max_elevation_m,
        )
        return FloatingOriginFrame(
            origin_chunk=origin_chunk,
            origin_world_m=self._chunk_center_world(origin_chunk),
            max_active_offset_m=round(max_offset, 6),
            local_float32_ulp_m=float32_ulp_at(max_offset),
            rebase_count=rebase_count,
        )

    def _neighborhood(self, center: ChunkCoord, radius: int) -> set[tuple[int, int]]:
        return {
            (center.cx + dx, center.cy + dy)
            for dx in range(-radius, radius + 1)
            for dy in range(-radius, radius + 1)
        }

    def add_body(self, body: OpenWorldBody) -> None:
        """Register a rigid body in the open-world scene (rejects duplicate IDs)."""
        if body.body_id in self._bodies:
            raise ValueError(f"body {body.body_id!r} already exists in scene {self.map_spec.map_id!r}")
        self._bodies[body.body_id] = body

    def move_body(self, body_id: str, position_m: tuple[float, float, float]) -> None:
        """Update a body's world position (e.g. synced from physics tick)."""
        if body_id not in self._bodies:
            raise KeyError(f"unknown body {body_id!r}")
        if not all(math.isfinite(v) for v in position_m):
            raise ValueError(f"position_m must be finite, got {position_m!r}")
        self._bodies[body_id] = self._bodies[body_id].model_copy(update={"position_m": position_m})

    def add_bond(self, bond: DestructionBond) -> None:
        """Register a breakable structural bond between two existing bodies."""
        if bond.bond_id in self._bonds:
            raise ValueError(f"bond {bond.bond_id!r} already exists in scene {self.map_spec.map_id!r}")
        if bond.body_a not in self._bodies:
            raise ValueError(f"bond {bond.bond_id!r} references unknown body_a {bond.body_a!r}")
        if bond.body_b not in self._bodies:
            raise ValueError(f"bond {bond.bond_id!r} references unknown body_b {bond.body_b!r}")
        self._bonds[bond.bond_id] = bond
        self._adjacency[bond.body_a].add(bond.bond_id)
        self._adjacency[bond.body_b].add(bond.bond_id)

    def update_focus(self, focus_pos_m: tuple[float, float, float]) -> ChunkStreamDiff:
        """Stream chunks around `focus_pos_m` and rebase floating origin when focus moves past threshold."""
        if not all(math.isfinite(v) for v in focus_pos_m):
            raise ValueError(f"focus_pos_m must be finite, got {focus_pos_m!r}")
        self._focus_pos = (float(focus_pos_m[0]), float(focus_pos_m[1]), float(focus_pos_m[2]))
        focus_chunk = world_to_chunk(self._focus_pos[0], self._focus_pos[1], self.policy.chunk_size_m)

        new_loaded = self._neighborhood(focus_chunk, self.policy.preload_radius_chunks)
        new_active = self._neighborhood(focus_chunk, self.policy.active_radius_chunks)

        added = tuple(ChunkCoord(cx=cx, cy=cy) for cx, cy in sorted(new_loaded - self._loaded_chunks))
        removed = tuple(ChunkCoord(cx=cx, cy=cy) for cx, cy in sorted(self._loaded_chunks - new_loaded))
        self._loaded_chunks = new_loaded
        self._active_chunks = new_active

        rebased = False
        if focus_chunk.chebyshev_distance(self._floating_origin.origin_chunk) >= self.policy.rebase_threshold_chunks:
            self._floating_origin = self._make_floating_origin(
                focus_chunk,
                rebase_count=self._floating_origin.rebase_count + 1,
            )
            rebased = True

        return ChunkStreamDiff(
            focus_chunk=focus_chunk,
            loaded_chunks=added,
            unloaded_chunks=removed,
            active_chunks=self.active_chunks,
            rebased_origin=rebased,
            floating_origin=self._floating_origin,
        )

    def chunk_states(self) -> tuple[ChunkState, ...]:
        """Return deterministic `ChunkState` snapshots for all currently loaded chunks."""
        bodies_by_chunk: dict[tuple[int, int], list[str]] = defaultdict(list)
        debris_by_chunk: dict[tuple[int, int], list[str]] = defaultdict(list)
        bonds_by_chunk: dict[tuple[int, int], int] = defaultdict(int)

        for bid in sorted(self._bodies):
            b = self._bodies[bid]
            if b.state is BodyDestructionState.CULLED:
                continue
            cc = world_to_chunk(b.position_m[0], b.position_m[1], self.policy.chunk_size_m)
            key = (cc.cx, cc.cy)
            if b.state is BodyDestructionState.DEBRIS:
                debris_by_chunk[key].append(bid)
            else:
                bodies_by_chunk[key].append(bid)

        for bond_id in sorted(self._bonds):
            bond = self._bonds[bond_id]
            if bond.broken:
                continue
            ba = self._bodies[bond.body_a]
            cc = world_to_chunk(ba.position_m[0], ba.position_m[1], self.policy.chunk_size_m)
            bonds_by_chunk[(cc.cx, cc.cy)] += 1

        return tuple(
            ChunkState(
                coord=ChunkCoord(cx=cx, cy=cy),
                loaded=True,
                active=(cx, cy) in self._active_chunks,
                body_ids=tuple(bodies_by_chunk.get((cx, cy), ())),
                debris_ids=tuple(debris_by_chunk.get((cx, cy), ())),
                intact_bond_count=bonds_by_chunk.get((cx, cy), 0),
            )
            for cx, cy in sorted(self._loaded_chunks)
        )

    def queue_break(
        self,
        bond_id: str,
        *,
        applied_load_n: float,
        tick: int | None = None,
        hop: int = 0,
        cause_bond_id: str | None = None,
    ) -> bool:
        """Enqueue a structural bond break if intact and `applied_load_n > threshold_n`."""
        if bond_id not in self._bonds:
            raise KeyError(f"unknown bond {bond_id!r}")
        bond = self._bonds[bond_id]
        if bond.broken:
            return False
        if not math.isfinite(applied_load_n) or applied_load_n <= bond.threshold_n:
            return False
        target_tick = self._tick + 1 if tick is None else tick
        req = BreakRequest(
            bond_id=bond_id,
            tick=target_tick,
            hop=hop,
            applied_load_n=applied_load_n,
            threshold_n=bond.threshold_n,
            cause_bond_id=cause_bond_id,
        )
        return self._queue.enqueue(req)

    def apply_bond_loads(self, loads_by_bond_id: dict[str, float], *, tick: int | None = None) -> tuple[str, ...]:
        """Update observed window-averaged loads [N] on intact bonds and enqueue every bond over threshold.

        Matches `compiler/breaks.py`: strict `load > threshold` in canonical sorted `bond_id` order.
        """
        queued: list[str] = []
        for bond_id in sorted(loads_by_bond_id):
            if bond_id not in self._bonds:
                raise KeyError(f"unknown bond {bond_id!r}")
            load_n = float(loads_by_bond_id[bond_id])
            if not math.isfinite(load_n) or load_n < 0.0:
                raise ValueError(f"bond load for {bond_id!r} must be non-negative finite, got {load_n!r}")
            bond = self._bonds[bond_id]
            if bond.broken:
                continue
            self._bonds[bond_id] = bond.model_copy(update={"load_n": load_n})
            if load_n > bond.threshold_n:
                if self.queue_break(bond_id, applied_load_n=load_n, tick=tick, hop=0):
                    queued.append(bond_id)
        return tuple(queued)

    def _spawn_debris_for_break(self, bond: DestructionBond, *, tick: int) -> tuple[str, ...]:
        """Deterministically spawn detached debris fragments at the broken bond midpoint."""
        if self.debris_per_break == 0:
            return ()
        ba = self._bodies[bond.body_a]
        bb = self._bodies[bond.body_b]
        mid_x = 0.5 * (ba.position_m[0] + bb.position_m[0])
        mid_y = 0.5 * (ba.position_m[1] + bb.position_m[1])
        mid_z = 0.5 * (ba.position_m[2] + bb.position_m[2])
        frag_mass = max(1e-3, 0.05 * min(ba.mass_kg, bb.mass_kg) / self.debris_per_break)
        frag_radius = max(0.02, 0.25 * min(ba.bounding_radius_m, bb.bounding_radius_m))

        spawned: list[str] = []
        for idx in range(self.debris_per_break):
            debris_id = f"debris_{bond.bond_id}_{idx}"
            if debris_id in self._bodies:
                continue
            # Small deterministic radial offset derived from (seed, bond_id, idx)
            offset_angle = (idx * 2.0 * math.pi) / max(1, self.debris_per_break)
            offset_r = 0.05 * (idx + 1)
            pos = (
                round(mid_x + offset_r * math.cos(offset_angle), 6),
                round(mid_y + offset_r * math.sin(offset_angle), 6),
                round(mid_z + 0.02 * (idx + 1), 6),
            )
            self._bodies[debris_id] = OpenWorldBody(
                body_id=debris_id,
                position_m=pos,
                mass_kg=round(frag_mass, 6),
                bounding_radius_m=round(frag_radius, 6),
                state=BodyDestructionState.DEBRIS,
                lod=DestructionLodLevel.FULL,
                is_static=False,
                is_protected=False,
                created_tick=tick,
                detached_tick=tick,
                parent_body_id=bond.body_a,
            )
            spawned.append(debris_id)
        return tuple(spawned)

    def _update_endpoint_state_after_break(self, body_id: str, *, tick: int) -> None:
        """Mark an endpoint body as FRACTURED, or DEBRIS if it lost all intact structural bonds."""
        body = self._bodies[body_id]
        if body.is_static or body.state is BodyDestructionState.CULLED:
            return
        remaining_intact = any(not self._bonds[bid].broken for bid in self._adjacency[body_id])
        if remaining_intact:
            if body.state is BodyDestructionState.INTACT:
                self._bodies[body_id] = body.model_copy(update={"state": BodyDestructionState.FRACTURED})
        elif not body.is_protected:
            self._bodies[body_id] = body.model_copy(
                update={"state": BodyDestructionState.DEBRIS, "detached_tick": tick}
            )
        elif body.state is BodyDestructionState.INTACT:
            self._bodies[body_id] = body.model_copy(update={"state": BodyDestructionState.FRACTURED})

    def step(
        self,
        *,
        focus_pos_m: tuple[float, float, float] | None = None,
        bond_loads_n: dict[str, float] | None = None,
    ) -> SceneStepSummary:
        """Advance the open-world scene by one deterministic tick.

        Order of operations (strictly deterministic):
        1. Increment `tick`.
        2. Stream chunks & rebase floating origin for `focus_pos_m` (or keep current focus).
        3. Apply any external `bond_loads_n` (enqueuing bonds strictly over threshold).
        4. Drain `BreakPropagationQueue` up to `tick` in canonical `(tick, hop, bond_id)` order,
           propagating attenuated excess load to intact incident neighbor bonds (`hop + 1`).
        5. Run `LodBudgetGuard` to assign LOD tiers, expire old debris, and enforce active-body
           & debris caps deterministically.
        6. Compute canonical SHA-256 `replay_hash`.
        """
        self._tick += 1
        current_tick = self._tick
        target_focus = self._focus_pos if focus_pos_m is None else focus_pos_m
        stream_diff = self.update_focus(target_focus)

        if bond_loads_n:
            self.apply_bond_loads(bond_loads_n, tick=current_tick)

        executed_this_tick: list[BreakOrderRecord] = []
        while True:
            req = self._queue.pop_ready(current_tick)
            if req is None:
                break
            bond = self._bonds[req.bond_id]
            if bond.broken:
                continue

            # Release the bond
            broken_bond = bond.model_copy(
                update={
                    "load_n": req.applied_load_n,
                    "broken": True,
                    "broken_tick": current_tick,
                    "break_hop": req.hop,
                }
            )
            self._bonds[req.bond_id] = broken_bond
            spawned = self._spawn_debris_for_break(broken_bond, tick=current_tick)

            self._update_endpoint_state_after_break(broken_bond.body_a, tick=current_tick)
            self._update_endpoint_state_after_break(broken_bond.body_b, tick=current_tick)

            record = BreakOrderRecord(
                sequence_index=len(self._break_history),
                tick=current_tick,
                hop=req.hop,
                bond_id=broken_bond.bond_id,
                body_a=broken_bond.body_a,
                body_b=broken_bond.body_b,
                load_n=req.applied_load_n,
                threshold_n=broken_bond.threshold_n,
                cause_bond_id=req.cause_bond_id,
                spawned_debris_ids=spawned,
            )
            self._break_history.append(record)
            executed_this_tick.append(record)

            # Propagate attenuated load to intact adjacent bonds in deterministic bond_id order
            if req.hop < self._queue.max_hops and self._queue.attenuation > 0.0:
                neighbors = sorted(
                    (self._adjacency[broken_bond.body_a] | self._adjacency[broken_bond.body_b])
                    - {broken_bond.bond_id}
                )
                intact_neighbors = [nid for nid in neighbors if not self._bonds[nid].broken]
                if intact_neighbors:
                    transferred = req.applied_load_n * self._queue.attenuation
                    for nid in intact_neighbors:
                        nb = self._bonds[nid]
                        combined_load = nb.load_n + transferred
                        self._bonds[nid] = nb.model_copy(update={"load_n": combined_load})
                        if combined_load > nb.threshold_n:
                            self._queue.enqueue(
                                BreakRequest(
                                    bond_id=nid,
                                    tick=current_tick,
                                    hop=req.hop + 1,
                                    applied_load_n=combined_load,
                                    threshold_n=nb.threshold_n,
                                    cause_bond_id=broken_bond.bond_id,
                                )
                            )

        # Enforce LOD, debris, and active-body streaming budgets
        self._bodies, culled_debris, demoted_bodies, budget_report = self._lod_guard.evaluate_and_cull(
            tick=current_tick,
            focus_pos_m=self._focus_pos,
            active_chunks=self._active_chunks,
            bodies=self._bodies,
            floating_origin=self._floating_origin,
        )

        digest = self.replay_hash()
        return SceneStepSummary(
            tick=current_tick,
            focus_position_m=self._focus_pos,
            stream_diff=stream_diff,
            breaks_executed=tuple(executed_this_tick),
            culled_debris_ids=culled_debris,
            demoted_body_ids=demoted_bodies,
            budget=budget_report,
            replay_hash=digest,
        )

    def replay_hash(self) -> str:
        """Return the current canonical SHA-256 replay digest of world & destruction state."""
        return compute_destruction_replay_hash(
            map_id=self.map_spec.map_id,
            planet=self.map_spec.planet,
            seed=self.seed,
            tick=self._tick,
            floating_origin=self._floating_origin,
            loaded_chunks=self.loaded_chunks,
            break_history=self._break_history,
            bodies=self._bodies,
        )

    def analytical_map_budget(self):
        """Delegate to M-05 `evaluate_open_world_map_budget` for full map precision & bandwidth budget."""
        return evaluate_open_world_map_budget(self.map_spec)


# --- Native MuJoCo multi-body open-world destruction benchmark (platform-tagged, H1 / T1) ---------------------


class DestructionBenchmarkResult(_Strict):
    """Platform-tagged native MuJoCo open-world multi-body destruction measurement (GD-03)."""

    schema_version: Literal[1] = GD03_DESTRUCTION_SCHEMA_VERSION
    label: _NonEmpty
    planet: _Id
    seed: _Seed
    n_structures: _PositiveInt
    bodies_per_structure: _PositiveInt
    n_bodies_total: _PositiveInt
    n_welds_total: _NonNegativeInt
    n_welds_released: _NonNegativeInt
    map_extent_m: _Positive
    timestep_s: _Positive
    steps_completed: _PositiveInt
    repeats: _PositiveInt
    compile_s_median: _NonNegative
    rtf_wall_median: _NonNegative
    rtf_wall_min: _NonNegative
    rtf_wall_max: _NonNegative
    max_contacts: _NonNegativeInt
    finite: bool
    deterministic_match: bool
    replay_hash: _Sha256Hex
    break_order: tuple[str, ...]
    platform: PlatformTag
    host_load_before: HostLoadSnapshot
    host_load_after: HostLoadSnapshot
    is_idle_measurement: bool
    meets_final_version_t1: bool
    """True iff `n_bodies_total >= 1000`, `is_idle_measurement`, and `rtf_wall_median >= 1.0`."""
    source_badge: Literal["sim", "estimate"]
    measured_at_utc: _NonEmpty
    break_model_label: _NonEmpty = BREAK_LABEL
    play_physics_label: _NonEmpty = GD03_PLAY_PHYSICS_LABEL
    honesty_label: _NonEmpty = GD03_HONESTY_LABEL
    jolt_comparison_note: _NonEmpty = (
        f"Godot + Jolt 한가한 머신 다물체 파괴 실측 미확보 {UNVERIFIED_MARKER}"
    )

    def to_canonical_json(self) -> str:
        """Deterministic sorted-key JSON serialization for evidence logs."""
        return json.dumps(self.model_dump(mode="json"), ensure_ascii=False, sort_keys=True, indent=2) + "\n"


def build_destruction_mjcf(
    *,
    planet: str = "earth",
    n_structures: int = 4,
    bodies_per_structure: int = 6,
    map_extent_m: float = 2000.0,
    timestep_s: float = 0.002,
    seed: int = 0,
    box_half_m: float = DEFAULT_BODY_BOX_HALF_M,
    box_density_kg_m3: float = DEFAULT_BOX_DENSITY_KG_M3,
) -> tuple[str, int, tuple[str, ...]]:
    """Build deterministic multi-structure destructible open-world MJCF from `load_body(planet)`.

    Reads planet gravity and ground friction strictly from `kinetra_core.load_body(planet)`
    (zero hardcoded planet or liquid constants).

    Returns `(mjcf_xml, n_bodies_total, ordered_weld_names)`.
    """
    if planet not in BODY_IDS:
        raise ValueError(f"unknown planet {planet!r}; expected one of {BODY_IDS}")
    if n_structures < 1 or bodies_per_structure < 2:
        raise ValueError("n_structures must be >= 1 and bodies_per_structure must be >= 2")
    if not (math.isfinite(map_extent_m) and map_extent_m > 0.0):
        raise ValueError(f"map_extent_m must be positive finite, got {map_extent_m!r}")
    if not (math.isfinite(timestep_s) and timestep_s > 0.0):
        raise ValueError(f"timestep_s must be positive finite, got {timestep_s!r}")

    body_data = load_body(planet)
    gravity_z = -float(body_data.gravity.value)
    ground_mu = float(body_data.ground_friction.value.value)
    rng = np.random.default_rng(seed)

    grid_side = max(1, math.ceil(math.sqrt(n_structures)))
    half_span = map_extent_m * 0.5
    step = (map_extent_m / grid_side) if grid_side > 1 else 0.0
    gap = 0.002

    bodies_xml: list[str] = []
    welds_xml: list[str] = []
    weld_names: list[str] = []

    for s_idx in range(n_structures):
        gy, gx = divmod(s_idx, grid_side)
        cx = (-half_span + (gx + 0.5) * step if grid_side > 1 else 0.0) + float(rng.uniform(-0.25, 0.25))
        cy = (-half_span + (gy + 0.5) * step if grid_side > 1 else 0.0) + float(rng.uniform(-0.25, 0.25))

        for level in range(bodies_per_structure):
            z = box_half_m + 0.01 + level * (2.0 * box_half_m + gap)
            bname = f"st{s_idx:03d}_b{level:03d}"
            bodies_xml.append(
                f'<body name="{bname}" pos="{cx:.6f} {cy:.6f} {z:.6f}">'
                "<freejoint/>"
                f'<geom type="box" size="{box_half_m:.6f} {box_half_m:.6f} {box_half_m:.6f}" '
                f'density="{box_density_kg_m3:.3f}" friction="{ground_mu:.6f} 0.005 0.0001"/>'
                "</body>"
            )
            if level > 0:
                below = f"st{s_idx:03d}_b{level - 1:03d}"
                wname = f"weld_st{s_idx:03d}_b{level:03d}"
                welds_xml.append(f'<weld name="{wname}" body1="{bname}" body2="{below}"/>')
                weld_names.append(wname)

    body_block = "\n    ".join(bodies_xml)
    weld_block = "\n    ".join(welds_xml)
    xml = (
        "<mujoco>\n"
        f'  <option timestep="{timestep_s}" integrator="Euler" gravity="0 0 {gravity_z:.8f}"/>\n'
        '  <size memory="1G"/>\n'
        "  <worldbody>\n"
        f'    <geom name="ground" type="plane" size="0 0 0.1" friction="{ground_mu:.6f} 0.005 0.0001"/>\n'
        f"    {body_block}\n"
        "  </worldbody>\n"
        f"  <equality>\n    {weld_block}\n  </equality>\n"
        "</mujoco>\n"
    )
    return xml, n_structures * bodies_per_structure, tuple(sorted(weld_names))


def _median(values: Sequence[float]) -> float:
    ordered = sorted(values)
    mid = len(ordered) // 2
    if len(ordered) % 2 == 1:
        return ordered[mid]
    return 0.5 * (ordered[mid - 1] + ordered[mid])


def measure_open_world_destruction(
    *,
    label: str = "gd03-destruction",
    planet: str = "earth",
    n_structures: int = 4,
    bodies_per_structure: int = 6,
    map_extent_m: float = 2000.0,
    timestep_s: float = 0.002,
    steps: int = 60,
    seed: int = 0,
    repeats: int = 2,
) -> DestructionBenchmarkResult:
    """Run a reproducible platform-tagged native MuJoCo open-world destruction benchmark.

    Releases welds in canonical sorted `weld_name` order across the middle 80% of steps, checks
    bit-identical SHA-256 `qpos` + break-order replay hashes across `repeats`, and tags the result
    with the 8-component `PlatformTag` (H1) and idle-host load check (`load_1m < cores`, T1).
    """
    if steps < 2:
        raise ValueError(f"steps must be >= 2, got {steps}")
    if repeats < 1:
        raise ValueError(f"repeats must be >= 1, got {repeats}")

    xml, n_bodies_total, ordered_welds = build_destruction_mjcf(
        planet=planet,
        n_structures=n_structures,
        bodies_per_structure=bodies_per_structure,
        map_extent_m=map_extent_m,
        timestep_s=timestep_s,
        seed=seed,
    )

    load_before = HostLoadSnapshot.capture()
    rtf_walls: list[float] = []
    compile_times: list[float] = []
    replay_hashes: list[str] = []
    release_orders: list[tuple[str, ...]] = []
    max_contacts = 0
    all_finite = True
    last_model: mujoco.MjModel | None = None

    for _ in range(repeats):
        t0 = time.perf_counter()
        model = mujoco.MjModel.from_xml_string(xml)
        data = mujoco.MjData(model)
        compile_times.append(time.perf_counter() - t0)
        last_model = model

        # Map canonical sorted weld names -> MuJoCo equality indices
        name_to_eq = {
            mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_EQUALITY, eq_idx): eq_idx
            for eq_idx in range(model.neq)
        }
        start_step = max(1, steps // 10)
        end_step = max(start_step + 1, (steps * 9) // 10)
        span = max(1, end_step - start_step)
        schedule: dict[int, list[str]] = defaultdict(list)
        for idx, wname in enumerate(ordered_welds):
            step_at = start_step + (idx * span) // max(1, len(ordered_welds))
            schedule[step_at].append(wname)

        hasher = hashlib.sha256()
        released_names: list[str] = []
        run_max_con = 0

        tw0 = time.perf_counter()
        for step in range(1, steps + 1):
            if step in schedule:
                for wname in sorted(schedule[step]):
                    eq_idx = name_to_eq[wname]
                    data.eq_active[eq_idx] = 0
                    released_names.append(wname)
                    hasher.update(f"break:{step}:{wname}\n".encode("utf-8"))
            mujoco.mj_step(model, data)
            if data.ncon > run_max_con:
                run_max_con = int(data.ncon)
            if step % 10 == 0 or step == steps:
                hasher.update(np.ascontiguousarray(data.qpos, dtype=np.float64).tobytes())
        wall_s = max(time.perf_counter() - tw0, 1e-9)

        sim_s = steps * timestep_s
        rtf_walls.append(sim_s / wall_s)
        max_contacts = max(max_contacts, run_max_con)
        if not (np.all(np.isfinite(data.qpos)) and np.all(np.isfinite(data.qvel))):
            all_finite = False
        replay_hashes.append(hasher.hexdigest())
        release_orders.append(tuple(released_names))

    load_after = HostLoadSnapshot.capture()
    assert last_model is not None
    tag = platform_tag(last_model)

    is_idle = load_before.is_idle and load_after.is_idle
    det_match = len(set(replay_hashes)) == 1 and len(set(release_orders)) == 1
    rtf_med = _median(rtf_walls)
    meets_t1 = (
        n_bodies_total >= DEFAULT_T1_MIN_BODIES
        and is_idle
        and rtf_med >= DEFAULT_T1_RTF_THRESHOLD
        and all_finite
        and det_match
    )

    return DestructionBenchmarkResult(
        label=label,
        planet=planet,
        seed=seed,
        n_structures=n_structures,
        bodies_per_structure=bodies_per_structure,
        n_bodies_total=n_bodies_total,
        n_welds_total=len(ordered_welds),
        n_welds_released=len(release_orders[0]),
        map_extent_m=map_extent_m,
        timestep_s=timestep_s,
        steps_completed=steps,
        repeats=repeats,
        compile_s_median=round(_median(compile_times), 6),
        rtf_wall_median=round(rtf_med, 6),
        rtf_wall_min=round(min(rtf_walls), 6),
        rtf_wall_max=round(max(rtf_walls), 6),
        max_contacts=max_contacts,
        finite=all_finite,
        deterministic_match=det_match,
        replay_hash=replay_hashes[0],
        break_order=release_orders[0],
        platform=tag,
        host_load_before=load_before,
        host_load_after=load_after,
        is_idle_measurement=is_idle,
        meets_final_version_t1=meets_t1,
        source_badge="sim" if is_idle else "estimate",
        measured_at_utc=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    )
