"""Necessary-condition analytical screen for manga thought-experiment scenes (T-02).

    screen_manga_scene(scene, benchmarks=None) -> MangaNecessaryScreen

Evaluates four L0 necessary-condition families for a `MangaSceneInput` (T-01):
1. `energy` & `power`: minimum mechanical energy [J] and average mechanical power [W] required by the
   claimed kinematics under the planet's uniform gravity from `data/bodies/<planet>.json`.
2. `impulse_momentum`: minimum impulse / momentum transfer [N*s] required to achieve the claimed
   motion (or counteract gravity over the lift duration).
3. `reaction_friction` & `reaction_force`: flat-ground Coulomb friction impulse bound [N*s] using
   `data/bodies/<planet>.json`'s `ground_friction` distribution (evaluated at both nominal and
   favourable ends), plus minimum average reaction force [N] over the interaction interval/stroke.
4. `structural_stress`: nominal contact / cross-sectional stress [Pa] (`F_req / A_contact`) compared
   against a sourced stress benchmark or a cited material yield strength from
   `kinetra_core.load_material_catalog()`.

Design rules:
- V1 (Honest L0 verdict): `verdict` is always `None` and `is_verdict` is always `False`. Exceeding
  an ideal analytical bound produces `CheckStatus.WARNING` (L0 evidence only), never
  `INFEASIBLE_NECESSARY_CONDITION`, and never skips downstream rigid-body simulation. Scenes carrying
  blocking out-of-model flags (`energy_beam`, `ki_aura`, `transformation`, `teleportation`,
  `magic_or_superpower`) are returned with `disposition = MangaScreenDisposition.OUT_OF_MODEL` and
  all checks marked `NOT_APPLICABLE` — impossibility is never fabricated for out-of-model phenomena.
- V5 (Clean provenance): every comparison benchmark (e.g. human muscle power, material yield
  strength, contact area) must carry a `kinetra_core.Quantity` with a valid `Badge` and
  non-placeholder `Source`. Missing comparison benchmarks are NEVER invented or hardcoded; the check
  reports its computed SI demand (`required`) with `status = CheckStatus.NOT_APPLICABLE` and a
  `[확인 필요]` notice.
- W-01 / C4 (Planet constants): gravity, atmosphere density, and ground friction are read exclusively
  from `data/bodies/<planet>.json` via `kinetra_core.load_body`.
"""

from __future__ import annotations

import math
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Literal

from kinetra_core import (
    BODY_IDS,
    Assumption,
    Badge,
    Body,
    Quantity,
    Unit,
    load_body,
    load_material_catalog,
)
from kinetra_core.assumption import NormalDistribution, UniformDistribution
from kinetra_core.conventions import ID_PATTERN
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .manga_scene import (
    NO_ORIGINAL_LIKENESS_LABEL,
    OUT_OF_MODEL_NOTICE,
    PLANET_DATA_LABEL,
    MangaSceneInput,
    OutOfModelKind,
    SceneKind,
    validate_manga_scene,
)
from .necessary import (
    FAVORABLE_LABEL,
    FRICTION_KEY,
    SCREEN_LABEL,
    CheckStatus,
    unapplied_label,
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_Positive = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0)]

MANGA_L0_SCREEN_LABEL = (
    "L0 만화 장면 필요조건 해석 스크린이다: 이상 강체·균일 중력·무항력 하한 대비 비교 증거만 제시하며, "
    "실제 시뮬을 생략하거나 최종 불가능 판정(INFEASIBLE_NECESSARY_CONDITION)으로 승격하지 않는다"
)
UNIFORM_GRAVITY_LABEL = "근사: 균일 중력(행성별 g 하나, data/bodies 기준)과 무항력 진공 하한을 사용한다"
BENCHMARK_PROVENANCE_LABEL = (
    "비교 기준(사람 근육 출력·재료 강도 등)은 V5 출처가 있는 값만 판정에 쓰며, 기준이 없으면 [확인 필요]로 두고 적용하지 않는다"
)
OUT_OF_MODEL_SCREEN_LABEL = (
    "모델 밖 현상(에너지 빔·기·변신·순간이동·초능력 등)이 포함돼 강체 필요조건으로 불가능을 판정하지 않는다(모델 밖)"
)

CONTACT_AREA_KEY = "contact_area"
RELEASE_STROKE_KEY = "release_stroke"

_BLOCKING_OOM_KINDS = frozenset(
    {
        OutOfModelKind.ENERGY_BEAM,
        OutOfModelKind.KI_AURA,
        OutOfModelKind.TRANSFORMATION,
        OutOfModelKind.TELEPORTATION,
        OutOfModelKind.MAGIC_OR_SUPERPOWER,
    }
)

BenchmarkKind = Literal["energy", "power", "impulse", "force", "stress"]
MangaCheckName = Literal[
    "energy",
    "power",
    "impulse_momentum",
    "reaction_friction",
    "reaction_force",
    "structural_stress",
]
MangaCheckKind = Literal["energy", "power", "impulse", "friction", "reaction_force", "stress"]

_BENCHMARK_UNIT: dict[BenchmarkKind, Unit] = {
    "energy": Unit.J,
    "power": Unit.W,
    "impulse": Unit.N_S,
    "force": Unit.N,
    "stress": Unit.PA,
}


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


def _non_blank(value: str, field_name: str) -> str:
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"{field_name} must not be blank")
    return stripped


class AreaQuantity(Quantity):
    """Cross-sectional or contact area [m^2], strictly positive."""

    value: _Positive
    unit: Literal[Unit.M2]


class StressQuantity(Quantity):
    """Allowable or yield stress [Pa], strictly positive."""

    value: _Positive
    unit: Literal[Unit.PA]


class ComparisonBenchmark(_Strict):
    """One V5-sourced physical reference bound used by the T-02 necessary-condition screen.

    Every benchmark carries a `Quantity` with closed SI unit, V5 `Badge`, and non-placeholder
    `Source`. Without a sourced benchmark, the corresponding check is marked `not_applicable`
    with `[확인 필요]` rather than guessing a limit.
    """

    id: _Id
    name: str = Field(min_length=1, max_length=120)
    kind: BenchmarkKind
    limit: Quantity
    notes: str | None = Field(default=None, max_length=300)

    @field_validator("name")
    @classmethod
    def _check_name(cls, v: str) -> str:
        return _non_blank(v, "name")

    @field_validator("notes")
    @classmethod
    def _check_notes(cls, v: str | None) -> str | None:
        return None if v is None else _non_blank(v, "notes")

    @model_validator(mode="after")
    def _check_limit_unit_and_sign(self) -> "ComparisonBenchmark":
        expected = _BENCHMARK_UNIT[self.kind]
        if self.limit.unit is not expected:
            raise ValueError(
                f"benchmark {self.id!r} ({self.kind}) requires unit {expected.value!r}, got {self.limit.unit.value!r}"
            )
        if self.limit.value <= 0.0:
            raise ValueError(f"benchmark {self.id!r} limit must be > 0, got {self.limit.value}")
        return self


class MangaBenchmarks(_Strict):
    """Optional V5-sourced comparison limits and geometric inputs supplied to `screen_manga_scene`.

    Any omitted field leaves the corresponding comparison unsupplied (`not_applicable` with
    `[확인 필요]`) unless `scene.claim.loads` (for energy/power/impulse/force) or `material_id`
    (for structural stress via `kinetra_core.load_material_catalog()`) provides a sourced bound.
    """

    energy: ComparisonBenchmark | None = None
    power: ComparisonBenchmark | None = None
    impulse: ComparisonBenchmark | None = None
    force: ComparisonBenchmark | None = None
    stress: ComparisonBenchmark | None = None
    material_id: _Id | None = None
    contact_area: AreaQuantity | None = None

    @model_validator(mode="after")
    def _check_kinds(self) -> "MangaBenchmarks":
        for field_name in ("energy", "power", "impulse", "force", "stress"):
            bm = getattr(self, field_name)
            if bm is not None and bm.kind != field_name:
                raise ValueError(f"benchmarks.{field_name} must have kind={field_name!r}, got {bm.kind!r}")
        return self


class MangaScreenDisposition(StrEnum):
    """High-level L0 screening summary (never an L2 final verdict)."""

    OUT_OF_MODEL = "out_of_model"
    INCOMPLETE_INPUT = "incomplete_input"
    L0_WARNING = "l0_warning"
    L0_NO_VIOLATION = "l0_no_violation"
    L0_UNBOUNDED = "l0_unbounded"


class MangaNecessaryCheck(_Strict):
    """One L0 necessary-condition check for a manga scene.

    - `required`: analytical lower bound on the physical demand in `unit` (`None` if not computable).
    - `available`: upper bound from a sourced benchmark or planet friction at the favourable end
      (`None` when no sourced bound is available or the scene is out of model).
    - `nominal_available`: upper bound at nominal assumption values (e.g. nominal `ground_friction`).
    - `benchmark_*`: V5 provenance of the comparison bound used, if any.
    """

    name: MangaCheckName
    kind: MangaCheckKind
    status: CheckStatus
    required: float | None
    available: float | None
    nominal_available: float | None = None
    unit: str
    favorable: dict[str, float] = Field(default_factory=dict)
    benchmark_id: str | None = None
    benchmark_label: str | None = None
    benchmark_badge: Badge | None = None
    benchmark_source_ref: str | None = None
    reason: str


class MangaNecessaryScreen(_Strict):
    """L0 analytical necessary-condition screening result for a `MangaSceneInput` (T-02).

    `verdict` is always `None` and `is_verdict` is always `False` (V1): L0 analytical screens
    never declare final impossibility or replace simulation / Monte-Carlo.
    """

    scene_id: _Id
    planet: _Id
    disposition: MangaScreenDisposition
    verdict: None = None
    is_verdict: Literal[False] = False
    has_out_of_model: bool
    simulatable_rigid_body: bool
    checks: tuple[MangaNecessaryCheck, ...]
    labels: tuple[str, ...]

    def check(self, name: MangaCheckName) -> MangaNecessaryCheck:
        for c in self.checks:
            if c.name == name:
                return c
        raise KeyError(f"unknown check {name!r}")


# --- Internal physics helpers -------------------------------------------------------------------------


def _support(a: Assumption) -> tuple[float, ...]:
    """Distribution support endpoints (open ends are +/-inf), matching `necessary.py`."""
    d = a.distribution
    if isinstance(d, UniformDistribution):
        return (float(d.low), float(d.high))
    if isinstance(d, NormalDistribution):
        lo = -math.inf if d.clip_low is None else float(d.clip_low)
        hi = math.inf if d.clip_high is None else float(d.clip_high)
        return (lo, hi)
    return (float(a.value.value),)


def _favorable_high(a: Assumption) -> float:
    """Largest finite positive endpoint of `a`'s distribution (used when a larger parameter relaxes a bound)."""
    pts = [v for v in _support(a) if v > 0.0]
    if not pts:
        return float(a.value.value)
    return max(pts)


def _find_assumption(scene: MangaSceneInput, key: str, expected_unit: Unit) -> Assumption | None:
    for a in scene.assumptions.assumptions:
        if a.key == key and a.value.unit is expected_unit:
            return a
    return None


def _ballistic_min_speed_sq(horizontal_distance: float, release_height: float, g: float, launch_angle: float | None) -> tuple[float, float]:
    """Return `(v_sq, theta_used)` for vacuum projectile flight over `horizontal_distance` from `release_height` >= 0.

    When `launch_angle` is supplied and geometrically feasible (`R * tan(theta) + h0 > 0` and `cos(theta) > 0`),
    evaluates the exact ballistic launch speed at that angle; otherwise returns the global minimum over all angles:
    `v_min^2 = g * (sqrt(R^2 + h0^2) - h0)` achieved at `tan(theta_opt) = (sqrt(R^2 + h0^2) + h0) / R`.
    """
    r = horizontal_distance
    h0 = release_height
    if r <= 0.0:
        return (0.0, math.pi / 2.0)

    if launch_angle is not None:
        c = math.cos(launch_angle)
        if c > 1e-9:
            denom = r * math.tan(launch_angle) + h0
            if denom > 1e-9:
                v_sq = g * r * r / (2.0 * c * c * denom)
                return (v_sq, launch_angle)

    hyp = math.hypot(r, h0)
    v_sq = max(0.0, g * (hyp - h0))
    theta_opt = math.atan2(hyp + h0, r)
    return (v_sq, theta_opt)


class _KinematicsDemand:
    """Derived minimum physical demands in SI units for one scene on a specific planet."""

    def __init__(self, scene: MangaSceneInput, body: Body) -> None:
        g = float(body.gravity.value)
        kin = scene.claim.kinematics
        kind = scene.claim.scene_kind

        subject = scene.actor(scene.claim.subject_actor)
        target = scene.actor(scene.claim.target_actor) if scene.claim.target_actor is not None else None

        self.subject_mass = float(subject.mass.value)
        self.target_mass = float(target.mass.value) if target is not None else None
        self.g = g

        # Moving / loaded actor mass
        if kind is SceneKind.THROW:
            assert target is not None
            m = float(target.mass.value)
            ground_mass = self.subject_mass + m
        elif kind is SceneKind.LEAP:
            m = self.subject_mass
            ground_mass = self.subject_mass
        elif kind is SceneKind.IMPACT:
            m = self.subject_mass
            ground_mass = self.subject_mass
        elif kind is SceneKind.LIFT:
            m = float(target.mass.value) if target is not None else self.subject_mass
            ground_mass = self.subject_mass + (float(target.mass.value) if target is not None else 0.0)
        else:  # SceneKind.OTHER
            m = float(target.mass.value) if target is not None else self.subject_mass
            ground_mass = self.subject_mass + (float(target.mass.value) if target is not None else 0.0)

        self.moving_mass = m
        self.ground_mass = ground_mass

        speed_val = float(kin.speed.value) if kin.speed is not None else None
        impact_speed_val = float(kin.impact_speed.value) if kin.impact_speed is not None else None
        height_val = float(kin.height.value) if kin.height is not None else None
        dist_val = float(kin.horizontal_distance.value) if kin.horizontal_distance is not None else None
        angle_val = float(kin.launch_angle.value) if kin.launch_angle is not None else None
        duration_val = float(kin.duration.value) if kin.duration is not None else None
        stop_time_val = float(kin.stopping_time.value) if kin.stopping_time is not None else None
        stop_dist_val = float(kin.stopping_distance.value) if kin.stopping_distance is not None else None

        self.duration = duration_val
        self.stopping_time = stop_time_val
        self.stopping_distance = stop_dist_val

        # Release stroke assumption (optional)
        stroke_assumption = _find_assumption(scene, RELEASE_STROKE_KEY, Unit.M)
        self.stroke_assumption = stroke_assumption

        # --- Derive energy [J], launch/impact velocity components [m/s], impulse [N*s], reaction force [N] ---
        energy_req: float | None = None
        v_req: float | None = None
        vx_req: float | None = None
        vz_req: float | None = None
        impulse_req: float | None = None
        force_req: float | None = None
        force_favorable: dict[str, float] = {}

        if kind is SceneKind.THROW:
            # Vacuum lower bound on kinetic energy at release
            v_candidates: list[tuple[float, float | None]] = []
            if speed_val is not None:
                v_candidates.append((speed_val, angle_val))
            if dist_val is not None and dist_val > 0.0:
                h0 = height_val if height_val is not None else 0.0
                v_sq, theta_used = _ballistic_min_speed_sq(dist_val, h0, g, angle_val)
                v_candidates.append((math.sqrt(v_sq), theta_used))
            elif height_val is not None and speed_val is None:
                # Straight upward throw to height
                v_candidates.append((math.sqrt(2.0 * g * height_val), math.pi / 2.0))

            if v_candidates:
                v_req, theta_eff = max(v_candidates, key=lambda pair: pair[0])
                energy_req = 0.5 * m * v_req * v_req
                if theta_eff is not None:
                    vx_req = abs(v_req * math.cos(theta_eff))
                    vz_req = max(0.0, v_req * math.sin(theta_eff))
                impulse_req = m * v_req

                f_bounds: list[float] = []
                if duration_val is not None:
                    if vx_req is not None and vz_req is not None:
                        f_x = m * vx_req / duration_val
                        f_z = m * vz_req / duration_val + m * g
                        f_bounds.append(math.hypot(f_x, f_z))
                    else:
                        f_bounds.append(m * v_req / duration_val)
                if stop_dist_val is not None:
                    f_bounds.append(energy_req / stop_dist_val)
                elif stroke_assumption is not None:
                    stroke_hi = _favorable_high(stroke_assumption)
                    if not math.isinf(stroke_hi) and stroke_hi > 0.0:
                        f_stroke = energy_req / stroke_hi
                        if not f_bounds or f_stroke > max(f_bounds):
                            force_favorable[RELEASE_STROKE_KEY] = stroke_hi
                        f_bounds.append(f_stroke)
                if f_bounds:
                    force_req = max(f_bounds)

        elif kind is SceneKind.LEAP:
            e_candidates: list[tuple[float, float | None, float | None]] = []
            if speed_val is not None:
                e_s = 0.5 * m * speed_val * speed_val
                if angle_val is not None:
                    e_candidates.append((e_s, abs(speed_val * math.cos(angle_val)), max(0.0, speed_val * math.sin(angle_val))))
                else:
                    e_candidates.append((e_s, None, None))
            if height_val is not None:
                e_h = m * g * height_val
                v_h = math.sqrt(2.0 * g * height_val)
                e_candidates.append((e_h, 0.0, v_h))
            if dist_val is not None and dist_val > 0.0:
                v_sq, theta_used = _ballistic_min_speed_sq(dist_val, 0.0, g, angle_val)
                v_d = math.sqrt(v_sq)
                e_candidates.append((0.5 * m * v_sq, abs(v_d * math.cos(theta_used)), max(0.0, v_d * math.sin(theta_used))))

            if e_candidates:
                energy_req, vx_req, vz_req = max(e_candidates, key=lambda item: item[0])
                v_req = math.sqrt(2.0 * energy_req / m)
                impulse_req = m * v_req

                f_bounds = []
                if duration_val is not None:
                    if vx_req is not None and vz_req is not None:
                        f_x = m * vx_req / duration_val
                        f_z = m * vz_req / duration_val + m * g
                        f_bounds.append(math.hypot(f_x, f_z))
                    else:
                        f_bounds.append(m * v_req / duration_val + m * g)
                if stop_dist_val is not None:
                    f_bounds.append(energy_req / stop_dist_val + m * g)
                elif stroke_assumption is not None:
                    stroke_hi = _favorable_high(stroke_assumption)
                    if not math.isinf(stroke_hi) and stroke_hi > 0.0:
                        f_stroke = energy_req / stroke_hi + m * g
                        if not f_bounds or f_stroke > max(f_bounds):
                            force_favorable[RELEASE_STROKE_KEY] = stroke_hi
                        f_bounds.append(f_stroke)
                if f_bounds:
                    force_req = max(f_bounds)

        elif kind is SceneKind.IMPACT:
            v_imp = impact_speed_val if impact_speed_val is not None else speed_val
            if v_imp is not None:
                v_req = v_imp
                energy_req = 0.5 * m * v_imp * v_imp
                impulse_req = m * v_imp
                t_stop = stop_time_val if stop_time_val is not None else duration_val
                f_bounds = []
                if t_stop is not None:
                    f_bounds.append(m * v_imp / t_stop)
                if stop_dist_val is not None:
                    f_bounds.append(energy_req / stop_dist_val)
                if f_bounds:
                    force_req = max(f_bounds)

        elif kind is SceneKind.LIFT:
            if height_val is not None:
                energy_req = m * g * height_val
                if speed_val is not None:
                    energy_req += 0.5 * m * speed_val * speed_val
                    v_req = speed_val
                else:
                    v_req = 0.0
                if duration_val is not None:
                    impulse_req = m * g * duration_val + m * v_req
                    force_req = m * g + (m * v_req / duration_val)
                else:
                    force_req = m * g

        else:  # SceneKind.OTHER
            v_any = impact_speed_val if impact_speed_val is not None else speed_val
            e_opts: list[float] = []
            if v_any is not None:
                e_opts.append(0.5 * m * v_any * v_any)
            if height_val is not None:
                e_opts.append(m * g * height_val)
            if dist_val is not None and dist_val > 0.0:
                v_sq, _ = _ballistic_min_speed_sq(dist_val, 0.0, g, angle_val)
                e_opts.append(0.5 * m * v_sq)
            if e_opts:
                energy_req = max(e_opts)
                v_req = v_any if v_any is not None else math.sqrt(2.0 * energy_req / m)
                impulse_req = m * v_req
                t_eff = stop_time_val if stop_time_val is not None else duration_val
                f_bounds = []
                if t_eff is not None and v_req is not None:
                    f_bounds.append(m * v_req / t_eff)
                if stop_dist_val is not None:
                    f_bounds.append(energy_req / stop_dist_val)
                if f_bounds:
                    force_req = max(f_bounds)

        self.energy_req = energy_req
        self.v_req = v_req
        self.vx_req = vx_req
        self.vz_req = vz_req
        self.impulse_req = impulse_req
        self.force_req = force_req
        self.force_favorable = force_favorable

        # Average power [W] when energy and time interval are known
        t_power = stop_time_val if (kind is SceneKind.IMPACT and stop_time_val is not None) else duration_val
        self.power_duration = t_power
        self.power_req = (energy_req / t_power) if (energy_req is not None and t_power is not None) else None


def _resolve_benchmark(
    explicit: ComparisonBenchmark | None,
    scene_load: Quantity | None,
    scene_load_id: str,
    scene_load_label: str,
    *,
    strict_cited_only: bool,
) -> tuple[tuple[str, str, Quantity] | None, str | None]:
    """Choose the sourced comparison limit `(id, label, quantity)` or return `(None, skip_reason)`."""
    if explicit is not None:
        if strict_cited_only and explicit.limit.badge is not Badge.CITE:
            return (
                None,
                f"비교 기준 '{explicit.name}'의 배지가 {explicit.limit.badge.value!r}(인용 값 아님)이어서 엄격 모드에서 판정에 쓰지 않는다([확인 필요])",
            )
        return (explicit.id, explicit.name, explicit.limit), None
    if scene_load is not None:
        if strict_cited_only and scene_load.badge is not Badge.CITE:
            return (
                None,
                f"장면 입력 '{scene_load_label}'의 배지가 {scene_load.badge.value!r}(인용 값 아님)이어서 엄격 모드에서 판정에 쓰지 않는다([확인 필요])",
            )
        return (scene_load_id, scene_load_label, scene_load), None
    return None, None


def _make_bound_check(
    *,
    name: MangaCheckName,
    kind: MangaCheckKind,
    required: float,
    available: float,
    unit: str,
    pass_reason: str,
    warning_reason: str,
    nominal_available: float | None = None,
    favorable: dict[str, float] | None = None,
    bm_id: str | None = None,
    bm_label: str | None = None,
    bm_qty: Quantity | None = None,
) -> MangaNecessaryCheck:
    status = CheckStatus.WARNING if required > available else CheckStatus.PASSED
    return MangaNecessaryCheck(
        name=name,
        kind=kind,
        status=status,
        required=required,
        available=available,
        nominal_available=nominal_available,
        unit=unit,
        favorable=favorable or {},
        benchmark_id=bm_id,
        benchmark_label=bm_label,
        benchmark_badge=None if bm_qty is None else bm_qty.badge,
        benchmark_source_ref=None if bm_qty is None else bm_qty.source.ref,
        reason=warning_reason if status is CheckStatus.WARNING else pass_reason,
    )


def _na_check(
    *,
    name: MangaCheckName,
    kind: MangaCheckKind,
    unit: str,
    reason: str,
    required: float | None = None,
    favorable: dict[str, float] | None = None,
) -> MangaNecessaryCheck:
    return MangaNecessaryCheck(
        name=name,
        kind=kind,
        status=CheckStatus.NOT_APPLICABLE,
        required=required,
        available=None,
        nominal_available=None,
        unit=unit,
        favorable=favorable or {},
        reason=reason,
    )


def _all_na(reason: str) -> tuple[MangaNecessaryCheck, ...]:
    specs: tuple[tuple[MangaCheckName, MangaCheckKind, str], ...] = (
        ("energy", "energy", "J"),
        ("power", "power", "W"),
        ("impulse_momentum", "impulse", "N*s"),
        ("reaction_friction", "friction", "N*s"),
        ("reaction_force", "reaction_force", "N"),
        ("structural_stress", "stress", "Pa"),
    )
    return tuple(_na_check(name=n, kind=k, unit=u, reason=reason) for n, k, u in specs)


def screen_manga_scene(
    scene: MangaSceneInput,
    benchmarks: MangaBenchmarks | None = None,
    *,
    bodies_directory: Path | None = None,
    strict_cited_only: bool = False,
) -> MangaNecessaryScreen:
    """Run L0 analytical necessary-condition checks on a `MangaSceneInput`.

    Never fabricates impossibility for out-of-model scenes, never invents unsourced comparison
    benchmarks, and always reads planetary gravity and ground friction from `data/bodies`.
    """
    bm = benchmarks if benchmarks is not None else MangaBenchmarks()

    known_planets: tuple[str, ...]
    if bodies_directory is not None:
        known_planets = tuple(sorted(p.stem for p in bodies_directory.glob("*.json")))
    else:
        known_planets = BODY_IDS

    validation = validate_manga_scene(scene, planets=known_planets)
    has_out_of_model = validation.has_out_of_model
    blocking_flags = tuple(f for f in scene.out_of_model_flags if f.kind in _BLOCKING_OOM_KINDS)

    base_labels: list[str] = [
        MANGA_L0_SCREEN_LABEL,
        SCREEN_LABEL,
        UNIFORM_GRAVITY_LABEL,
        PLANET_DATA_LABEL,
        BENCHMARK_PROVENANCE_LABEL,
        FAVORABLE_LABEL,
        NO_ORIGINAL_LIKENESS_LABEL,
    ]
    if has_out_of_model:
        base_labels.append(OUT_OF_MODEL_NOTICE)

    # 1. Blocking out-of-model phenomena: NEVER fabricate impossibility via rigid-body checks
    if blocking_flags:
        elements = ", ".join(f"{f.element}({f.kind.value})" for f in blocking_flags)
        reason = (
            f"모델 밖 현상({elements})이 포함돼 강체 필요조건으로 불가능을 판정하지 않는다(모델 밖)"
        )
        base_labels.append(OUT_OF_MODEL_SCREEN_LABEL)
        return MangaNecessaryScreen(
            scene_id=scene.id,
            planet=scene.planet,
            disposition=MangaScreenDisposition.OUT_OF_MODEL,
            has_out_of_model=True,
            simulatable_rigid_body=False,
            checks=_all_na(reason),
            labels=tuple(base_labels),
        )

    # 2. Incomplete input (unknown planet or missing required kinematics / target_actor)
    if not validation.ready_for_necessary_screen:
        err_summary = "; ".join(i.message for i in validation.issues if i.severity == "error")
        reason = f"필요조건 검사를 위한 필수 입력이 부족하거나 유효하지 않다: {err_summary}"
        return MangaNecessaryScreen(
            scene_id=scene.id,
            planet=scene.planet,
            disposition=MangaScreenDisposition.INCOMPLETE_INPUT,
            has_out_of_model=has_out_of_model,
            simulatable_rigid_body=False,
            checks=_all_na(reason),
            labels=tuple(base_labels),
        )

    # 3. Load planet constants from data/bodies/<planet>.json (never hardcoded)
    body = load_body(scene.planet, directory=bodies_directory)
    demand = _KinematicsDemand(scene, body)
    loads = scene.claim.loads

    checks: list[MangaNecessaryCheck] = []
    extra_labels: list[str] = []

    def _note_benchmark_badge(bm_label: str, qty: Quantity) -> None:
        if qty.badge is not Badge.CITE:
            extra_labels.append(
                f"비교 기준 '{bm_label}'의 값 배지가 {qty.badge.value!r}다(인용 값이 아님): [확인 필요] 출처 '{qty.source.ref}'"
            )

    # --- Check 1: Energy [J] ---
    if demand.energy_req is None:
        checks.append(
            _na_check(
                name="energy",
                kind="energy",
                unit="J",
                reason="주어진 운동학 입력에서 최소 필요 에너지를 산정할 수 없다",
            )
        )
    else:
        resolved, skip_reason = _resolve_benchmark(
            bm.energy,
            loads.energy,
            "claim.loads.energy",
            "장면 선언 에너지",
            strict_cited_only=strict_cited_only,
        )
        # Fallback: if no direct energy limit, check power benchmark * duration
        if resolved is None and skip_reason is None and demand.power_duration is not None:
            p_res, p_skip = _resolve_benchmark(
                bm.power,
                loads.power,
                "claim.loads.power",
                "장면 선언 출력",
                strict_cited_only=strict_cited_only,
            )
            if p_res is not None:
                p_id, p_label, p_qty = p_res
                avail_j = float(p_qty.value) * demand.power_duration
                _note_benchmark_badge(p_label, p_qty)
                checks.append(
                    _make_bound_check(
                        name="energy",
                        kind="energy",
                        required=demand.energy_req,
                        available=avail_j,
                        unit="J",
                        pass_reason=f"이상 하한 에너지가 비교 기준 '{p_label}'의 시간 적분 상한(P·t) 안이다",
                        warning_reason=(
                            f"이상 강체·균일 중력·무항력 하한에서도 필요 에너지가 비교 기준 '{p_label}'의 "
                            "시간 적분 상한(P·t)을 넘는다는 L0 해석 경고다(최종 판정 아님)"
                        ),
                        bm_id=p_id,
                        bm_label=p_label,
                        bm_qty=p_qty,
                    )
                )
            else:
                checks.append(
                    _na_check(
                        name="energy",
                        kind="energy",
                        unit="J",
                        required=demand.energy_req,
                        reason=p_skip
                        or "출처 있는 에너지(또는 출력) 비교 기준이 없어 판정에 쓰지 않는다([확인 필요])",
                    )
                )
        elif resolved is not None:
            bm_id, bm_label, bm_qty = resolved
            _note_benchmark_badge(bm_label, bm_qty)
            checks.append(
                _make_bound_check(
                    name="energy",
                    kind="energy",
                    required=demand.energy_req,
                    available=float(bm_qty.value),
                    unit="J",
                    pass_reason=f"이상 하한 에너지가 비교 기준 '{bm_label}' 상한 안이다",
                    warning_reason=(
                        f"이상 강체·균일 중력·무항력 하한에서도 필요 에너지가 비교 기준 '{bm_label}' 상한을 "
                        "넘는다는 L0 해석 경고다(최종 판정 아님)"
                    ),
                    bm_id=bm_id,
                    bm_label=bm_label,
                    bm_qty=bm_qty,
                )
            )
        else:
            checks.append(
                _na_check(
                    name="energy",
                    kind="energy",
                    unit="J",
                    required=demand.energy_req,
                    reason=skip_reason or "출처 있는 에너지 비교 기준이 없어 판정에 쓰지 않는다([확인 필요])",
                )
            )

    # --- Check 2: Average Mechanical Power [W] ---
    if demand.power_req is None:
        checks.append(
            _na_check(
                name="power",
                kind="power",
                unit="W",
                reason="가속·상호작용 시간(duration/stopping_time)이 없어 평균 필요 출력을 산정할 수 없다",
            )
        )
    else:
        resolved, skip_reason = _resolve_benchmark(
            bm.power,
            loads.power,
            "claim.loads.power",
            "장면 선언 출력",
            strict_cited_only=strict_cited_only,
        )
        if resolved is not None:
            bm_id, bm_label, bm_qty = resolved
            _note_benchmark_badge(bm_label, bm_qty)
            checks.append(
                _make_bound_check(
                    name="power",
                    kind="power",
                    required=demand.power_req,
                    available=float(bm_qty.value),
                    unit="W",
                    pass_reason=f"필요 평균 출력이 비교 기준 '{bm_label}' 상한 안이다",
                    warning_reason=(
                        f"이상 하한 기준 필요 평균 출력이 비교 기준 '{bm_label}' 상한을 넘는다는 "
                        "L0 해석 경고다(최종 판정 아님)"
                    ),
                    bm_id=bm_id,
                    bm_label=bm_label,
                    bm_qty=bm_qty,
                )
            )
        else:
            checks.append(
                _na_check(
                    name="power",
                    kind="power",
                    unit="W",
                    required=demand.power_req,
                    reason=skip_reason or "출처 있는 출력 비교 기준(예: 사람 근육 출력)이 없어 판정에 쓰지 않는다([확인 필요])",
                )
            )

    # --- Check 3: Impulse / Momentum [N*s] ---
    if demand.impulse_req is None:
        checks.append(
            _na_check(
                name="impulse_momentum",
                kind="impulse",
                unit="N*s",
                reason="주어진 운동학 입력에서 필요 충격량(운동량 변화)을 산정할 수 없다",
            )
        )
    else:
        resolved, skip_reason = _resolve_benchmark(
            bm.impulse,
            loads.impulse,
            "claim.loads.impulse",
            "장면 선언 충격량",
            strict_cited_only=strict_cited_only,
        )
        if resolved is None and skip_reason is None and demand.power_duration is not None:
            f_res, f_skip = _resolve_benchmark(
                bm.force,
                loads.force,
                "claim.loads.force",
                "장면 선언 힘",
                strict_cited_only=strict_cited_only,
            )
            if f_res is not None:
                f_id, f_label, f_qty = f_res
                avail_imp = float(f_qty.value) * demand.power_duration
                _note_benchmark_badge(f_label, f_qty)
                checks.append(
                    _make_bound_check(
                        name="impulse_momentum",
                        kind="impulse",
                        required=demand.impulse_req,
                        available=avail_imp,
                        unit="N*s",
                        pass_reason=f"필요 충격량이 비교 기준 '{f_label}'의 시간 적분 상한(F·t) 안이다",
                        warning_reason=(
                            f"필요 충격량이 비교 기준 '{f_label}'의 시간 적분 상한(F·t)을 넘는다는 "
                            "L0 해석 경고다(최종 판정 아님)"
                        ),
                        bm_id=f_id,
                        bm_label=f_label,
                        bm_qty=f_qty,
                    )
                )
            else:
                checks.append(
                    _na_check(
                        name="impulse_momentum",
                        kind="impulse",
                        unit="N*s",
                        required=demand.impulse_req,
                        reason=f_skip
                        or "출처 있는 충격량(또는 힘) 비교 기준이 없어 판정에 쓰지 않는다([확인 필요])",
                    )
                )
        elif resolved is not None:
            bm_id, bm_label, bm_qty = resolved
            _note_benchmark_badge(bm_label, bm_qty)
            checks.append(
                _make_bound_check(
                    name="impulse_momentum",
                    kind="impulse",
                    required=demand.impulse_req,
                    available=float(bm_qty.value),
                    unit="N*s",
                    pass_reason=f"필요 충격량이 비교 기준 '{bm_label}' 상한 안이다",
                    warning_reason=(
                        f"필요 충격량이 비교 기준 '{bm_label}' 상한을 넘는다는 "
                        "L0 해석 경고다(최종 판정 아님)"
                    ),
                    bm_id=bm_id,
                    bm_label=bm_label,
                    bm_qty=bm_qty,
                )
            )
        else:
            checks.append(
                _na_check(
                    name="impulse_momentum",
                    kind="impulse",
                    unit="N*s",
                    required=demand.impulse_req,
                    reason=skip_reason or "출처 있는 충격량 비교 기준이 없어 판정에 쓰지 않는다([확인 필요])",
                )
            )

    # --- Check 4: Ground Reaction-Force / Friction Impulse [N*s] (from data/bodies) ---
    if scene.claim.scene_kind not in (SceneKind.THROW, SceneKind.LEAP):
        checks.append(
            _na_check(
                name="reaction_friction",
                kind="friction",
                unit="N*s",
                reason="수평 지면 마찰 반력 상한은 투척(throw)·도약(leap) 장면에만 적용한다",
            )
        )
    elif demand.vx_req is None or demand.vx_req <= 0.0:
        checks.append(
            _na_check(
                name="reaction_friction",
                kind="friction",
                unit="N*s",
                reason="수평 속도 성분이 없거나 결정되지 않아 지면 마찰 충격량 검사를 적용하지 않는다",
            )
        )
    elif demand.duration is None:
        checks.append(
            _na_check(
                name="reaction_friction",
                kind="friction",
                unit="N*s",
                required=demand.moving_mass * demand.vx_req,
                reason="가속(밀어내기) 시간(duration)이 없어 지면 수직 충격량 상한을 묶지 못한다",
            )
        )
    else:
        p_x = demand.moving_mass * demand.vx_req
        p_z = demand.moving_mass * (demand.vz_req or 0.0)
        normal_impulse = demand.ground_mass * demand.g * demand.duration + p_z

        friction_assumption = body.ground_friction
        ends = [mu for mu in _support(friction_assumption) if mu >= 0.0]
        mu_fav = max(ends) if ends else float(friction_assumption.value.value)
        mu_nom = float(friction_assumption.value.value)

        avail_fav = math.inf if math.isinf(mu_fav) else mu_fav * normal_impulse
        avail_nom = mu_nom * normal_impulse

        checks.append(
            _make_bound_check(
                name="reaction_friction",
                kind="friction",
                required=p_x,
                available=avail_fav,
                nominal_available=avail_nom,
                unit="N*s",
                favorable={FRICTION_KEY: mu_fav},
                bm_id=f"{body.id}.ground_friction",
                bm_label=f"{body.name} 지면 마찰 계수(data/bodies/{body.id}.json)",
                bm_qty=friction_assumption.value,
                pass_reason=(
                    f"{body.name} 평지 마찰 분포의 유리한 끝(μ={mu_fav:.4g})에서 수평 반력 충격량이 "
                    "평지 쿨롱 마찰 상한 안이다"
                ),
                warning_reason=(
                    f"{body.name} 평지 마찰 분포의 유리한 끝(μ={mu_fav:.4g})을 써도 외부 지지대 없는 평지 마찰만으로는 "
                    "필요 수평 충격량이 상한을 넘는다는 L0 해석 경고다(발판·벽 지지 등 외부 구속은 모델 밖, 최종 판정 아님)"
                ),
            )
        )

    # --- Check 5: Reaction Force [N] ---
    if demand.force_req is None:
        checks.append(
            _na_check(
                name="reaction_force",
                kind="reaction_force",
                unit="N",
                reason="가속·제동 시간(duration/stopping_time)이나 이동 거리(stopping_distance/release_stroke)가 없어 평균 반력을 산정할 수 없다",
            )
        )
    else:
        resolved, skip_reason = _resolve_benchmark(
            bm.force,
            loads.force,
            "claim.loads.force",
            "장면 선언 힘",
            strict_cited_only=strict_cited_only,
        )
        if resolved is not None:
            bm_id, bm_label, bm_qty = resolved
            _note_benchmark_badge(bm_label, bm_qty)
            checks.append(
                _make_bound_check(
                    name="reaction_force",
                    kind="reaction_force",
                    required=demand.force_req,
                    available=float(bm_qty.value),
                    unit="N",
                    favorable=demand.force_favorable,
                    pass_reason=f"최소 평균 반력이 비교 기준 '{bm_label}' 상한 안이다",
                    warning_reason=(
                        f"이상 하한 기준 최소 평균 반력이 비교 기준 '{bm_label}' 상한을 넘는다는 "
                        "L0 해석 경고다(최종 판정 아님)"
                    ),
                    bm_id=bm_id,
                    bm_label=bm_label,
                    bm_qty=bm_qty,
                )
            )
        else:
            checks.append(
                _na_check(
                    name="reaction_force",
                    kind="reaction_force",
                    unit="N",
                    required=demand.force_req,
                    favorable=demand.force_favorable,
                    reason=skip_reason or "출처 있는 반력/힘 비교 기준이 없어 판정에 쓰지 않는다([확인 필요])",
                )
            )

    # --- Check 6: Structural Stress [Pa] ---
    area_assumption = _find_assumption(scene, CONTACT_AREA_KEY, Unit.M2)
    area_fav: float | None = None
    area_nom: float | None = None
    stress_favorable: dict[str, float] = dict(demand.force_favorable)

    if bm.contact_area is not None:
        area_fav = float(bm.contact_area.value)
        area_nom = area_fav
    elif area_assumption is not None:
        area_nom = float(area_assumption.value.value)
        area_fav = _favorable_high(area_assumption)
        stress_favorable[CONTACT_AREA_KEY] = area_fav

    if demand.force_req is None:
        checks.append(
            _na_check(
                name="structural_stress",
                kind="stress",
                unit="Pa",
                reason="필요 반력이 산정되지 않아 구조 응력을 계산할 수 없다",
            )
        )
    elif area_fav is None or area_fav <= 0.0:
        checks.append(
            _na_check(
                name="structural_stress",
                kind="stress",
                unit="Pa",
                reason="접촉·하중 단면적(contact_area, m^2) 출처/가정이 없어 구조 응력을 임의로 추정하지 않는다([확인 필요])",
            )
        )
    else:
        sigma_req = 0.0 if math.isinf(area_fav) else (demand.force_req / area_fav)
        stress_bm: tuple[str, str, Quantity] | None = None
        stress_skip: str | None = None

        if bm.stress is not None:
            stress_bm, stress_skip = _resolve_benchmark(
                bm.stress,
                None,
                "",
                "",
                strict_cited_only=strict_cited_only,
            )
        elif bm.material_id is not None:
            catalog = load_material_catalog()
            try:
                mat = catalog.get(bm.material_id).material
            except KeyError:
                stress_skip = (
                    f"재료 카탈로그에 없는 재료 ID {bm.material_id!r}이어서 항복강도 비교에 쓰지 않는다([확인 필요])"
                )
            else:
                stress_bm = (
                    f"material.{mat.id}.yield_strength",
                    f"{mat.name} 항복강도",
                    mat.yield_strength,
                )

        if stress_bm is not None:
            s_id, s_label, s_qty = stress_bm
            _note_benchmark_badge(s_label, s_qty)
            checks.append(
                _make_bound_check(
                    name="structural_stress",
                    kind="stress",
                    required=sigma_req,
                    available=float(s_qty.value),
                    unit="Pa",
                    favorable=stress_favorable,
                    bm_id=s_id,
                    bm_label=s_label,
                    bm_qty=s_qty,
                    pass_reason=f"단순화 평균 응력(F/A)이 비교 기준 '{s_label}' 이하이다",
                    warning_reason=(
                        f"단순화 평균 응력(F/A)이 비교 기준 '{s_label}'을 넘는다는 L0 해석 경고다"
                        "(단면 형상·응력 집중·비선형 변형은 FEM 모델 밖, 최종 판정 아님)"
                    ),
                )
            )
        else:
            checks.append(
                _na_check(
                    name="structural_stress",
                    kind="stress",
                    unit="Pa",
                    required=sigma_req,
                    favorable=stress_favorable,
                    reason=stress_skip
                    or "출처 있는 재료 항복강도/응력 비교 기준이 없어 판정에 쓰지 않는다([확인 필요])",
                )
            )

    # Record unapplied user assumptions honestly (matching `necessary.py`)
    for a in scene.assumptions.assumptions:
        if a.key == CONTACT_AREA_KEY and a.value.unit is Unit.M2 and bm.contact_area is None and demand.force_req is not None:
            continue
        if a.key == RELEASE_STROKE_KEY and RELEASE_STROKE_KEY in demand.force_favorable:
            continue
        extra_labels.append(unapplied_label(a.key))

    statuses = {c.status for c in checks}
    if CheckStatus.WARNING in statuses:
        disposition = MangaScreenDisposition.L0_WARNING
    elif CheckStatus.PASSED in statuses:
        disposition = MangaScreenDisposition.L0_NO_VIOLATION
    else:
        disposition = MangaScreenDisposition.L0_UNBOUNDED

    return MangaNecessaryScreen(
        scene_id=scene.id,
        planet=scene.planet,
        disposition=disposition,
        has_out_of_model=has_out_of_model,
        simulatable_rigid_body=validation.simulatable_rigid_body,
        checks=tuple(checks),
        labels=tuple(base_labels + extra_labels),
    )
