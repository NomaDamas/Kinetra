"""Uniform gravity model label, altitude/range validity scope check, and out-of-model disclosure (W-06).

Flat-workbench simulation uses a single uniform surface gravity vector `(0, 0, -g)` per planet,
read strictly from `data/bodies/{earth,mars,moon}.json` via `kinetra_core.load_body` (W-01 / W-03a).
This is a modelling approximation (KSP B12 / PC-02, issue #464), never a hidden assumption (V1):

1. **Always-present model label**:
   - `UNIFORM_GRAVITY_LABEL = "근사: 균일 중력(행성별 g 하나)"`
   - Attached to compile results (`uniform_gravity_labels(tree)`) and verdict assumption tables
     (`assumption_table_gravity_labels(table)`) on all three planets (`earth`, `mars`, `moon`),
     matching the `ModelLabel` structure of W-03b (`"근사: 집중 항력"`).
   - Purely descriptive: never alters `g` (`data/bodies` value stays unchanged, bit for bit).

2. **Out-of-model disclosure for verdict cards**:
   - `GRAVITY_OUT_OF_MODEL_ITEM = "높이에 따른 중력 변화, 중력 구배"`
   - Automatically provided for `"이 모델이 보지 않는 것"` on every planet.

3. **Altitude / range validity scope check**:
   - Relative gravity change at altitude `h` above a spherical body of mean radius `R`:
       exact: `|g(h) - g(0)| / g(0) = 1 - (R / (R + h))^2`
       first-order (`h << R`): `approx 2 * h / R`
   - Horizontal curvature drop / direction tilt over range `d`:
       `theta = d / R` [rad] (gravity vector rotates away from flat-ground `-Z`).
   - Planetary mean radii `R` are cited reference quantities (`Badge.CITE`, NASA NSSDCA fact sheets
     read `accessed 2026-11-11`) used **only** for approximation-scope disclosure and validity warnings,
     **never** fed into physics simulation or used to compute/override `g`.
   - When `h` or `d` exceeds the configured uniform-gravity validity thresholds, an explicit warning
     and out-of-model disclosure are emitted so the verdict cannot silently rely on a flat-ground
     uniform-`g` assumption at high altitude or long range.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Literal

from kinetra_core import (
    BODY_IDS,
    Badge,
    Body,
    Quantity,
    Source,
    Unit,
    VerdictAssumptionTable,
    load_body,
)

from .bodytree import BodyTree
from .labels import ModelLabel, model_labels

# ---------------------------------------------------------------------------
# Canonical W-06 labels & disclosures (issue #464, studio-plan.md §4.5 / §16)
# ---------------------------------------------------------------------------

UNIFORM_GRAVITY_LABEL: str = "근사: 균일 중력(행성별 g 하나)"
"""Model label attached to compile results and verdict assumption tables on all three planets (W-06)."""

UNIFORM_GRAVITY_LABEL_KIND: Literal["gravity"] = "gravity"
"""Kind tag identifying uniform-gravity approximation labels (parallel to W-03b `drag`)."""

GRAVITY_OUT_OF_MODEL_CODE: str = "중력 구배"
"""Short code for the verdict-card '이 모델이 보지 않는 것' entry (matches studio `GRAVITY_GRADIENT_EXCLUSION`)."""

GRAVITY_OUT_OF_MODEL_ITEM: str = "높이에 따른 중력 변화, 중력 구배"
"""Mandatory W-06 entry in the verdict card's '이 모델이 보지 않는 것' section."""

GRAVITY_OUT_OF_MODEL_HEADING: str = "이 모델이 보지 않는 것"
"""Verdict-card heading where `GRAVITY_OUT_OF_MODEL_ITEM` is disclosed."""

# ---------------------------------------------------------------------------
# Validity scope thresholds (dimensionless relative error / angle bounds)
# ---------------------------------------------------------------------------

DEFAULT_WARN_RELATIVE_ERROR: float = 0.001
"""Relative gravity error `2h/R >= 0.1%` (0.001) triggers an advisory caution warning."""

DEFAULT_OUT_OF_MODEL_RELATIVE_ERROR: float = 0.01
"""Relative gravity error `2h/R >= 1%` (0.01) marks the trajectory outside the uniform-gravity validity scope."""

DEFAULT_WARN_DIRECTION_TILT_RAD: float = 0.001
"""Horizontal range curvature tilt `d/R >= 0.001 rad` (~0.057 deg) triggers an advisory caution warning."""

DEFAULT_OUT_OF_MODEL_DIRECTION_TILT_RAD: float = 0.01
"""Horizontal range curvature tilt `d/R >= 0.01 rad` (~0.573 deg) marks the trajectory outside the flat-ground scope."""

# ---------------------------------------------------------------------------
# Cited planetary mean radii (documentation / validity-scope disclosure ONLY;
# NEVER used in MuJoCo physics or to alter `g` from `data/bodies/*.json`).
# ---------------------------------------------------------------------------

_EARTH_RADIUS_SOURCE = Source(
    ref=(
        "NASA NSSDCA Earth Fact Sheet (updated 15 Nov 2024), accessed 2026-11-11. "
        "Volumetric mean radius 6371.0 km (6,371,000 m). Used only for W-06 uniform-gravity "
        "approximation scope (2h/R), never in physics simulation."
    ),
    locator="Bulk parameters, 'Volumetric mean radius (km)'",
    url="https://nssdc.gsfc.nasa.gov/planetary/factsheet/earthfact.html",
)

_MARS_RADIUS_SOURCE = Source(
    ref=(
        "NASA NSSDCA Mars Fact Sheet (updated 19 May 2025), accessed 2026-11-11. "
        "Volumetric mean radius 3389.5 km (3,389,500 m). Used only for W-06 uniform-gravity "
        "approximation scope (2h/R), never in physics simulation."
    ),
    locator="Bulk parameters, 'Volumetric mean radius (km)'",
    url="https://nssdc.gsfc.nasa.gov/planetary/factsheet/marsfact.html",
)

_MOON_RADIUS_SOURCE = Source(
    ref=(
        "NASA NSSDCA Moon Fact Sheet (updated 11 Jan 2024), accessed 2026-11-11. "
        "Volumetric mean radius 1737.4 km (1,737,400 m). Used only for W-06 uniform-gravity "
        "approximation scope (2h/R), never in physics simulation."
    ),
    locator="Bulk parameters, 'Volumetric mean radius (km)'",
    url="https://nssdc.gsfc.nasa.gov/planetary/factsheet/moonfact.html",
)

PLANET_MEAN_RADIUS_M: Mapping[str, Quantity] = {
    "earth": Quantity(value=6_371_000.0, unit=Unit.M, badge=Badge.CITE, source=_EARTH_RADIUS_SOURCE),
    "mars": Quantity(value=3_389_500.0, unit=Unit.M, badge=Badge.CITE, source=_MARS_RADIUS_SOURCE),
    "moon": Quantity(value=1_737_400.0, unit=Unit.M, badge=Badge.CITE, source=_MOON_RADIUS_SOURCE),
}
"""Cited volumetric mean radii [m] for the three S1 planets (`earth`, `mars`, `moon`), for scope disclosure only."""


class GravityScopeStatus(StrEnum):
    """Validity classification of an operating altitude/range under the uniform-gravity approximation."""

    WITHIN_MODEL = "within_model"
    CAUTION = "caution"
    OUT_OF_MODEL = "out_of_model"


@dataclass(frozen=True)
class UniformGravityModelLabel:
    """Structured uniform-gravity approximation label mirroring `ModelLabel` (W-03b).

    `text` is always `UNIFORM_GRAVITY_LABEL` (`"근사: 균일 중력(행성별 g 하나)"`).
    `kind` is `"gravity"`, and `instance`, `part`, `host`, `percent` are `None` (model-wide).
    Carries the unmodified `planet` id and `gravity` `Quantity` read directly from `data/bodies`.
    """

    text: str
    kind: Literal["gravity"]
    planet: str
    gravity: Quantity
    instance: None = None
    part: None = None
    host: None = None
    percent: None = None


@dataclass(frozen=True)
class OutOfModelGravityDisclosure:
    """Verdict-card '이 모델이 보지 않는 것' entry for uniform gravity (W-06)."""

    code: str
    description: str
    category: Literal["gravity"] = "gravity"


@dataclass(frozen=True)
class GravityValidityAssessment:
    """Result of checking whether a scene/trajectory stays within the uniform-gravity validity scope.

    Formulae (spherical reference body of cited mean radius `R`):
    - First-order relative gravity difference at altitude `h`: `approx_relative_error = 2 * |h| / R`
    - Exact inverse-square relative difference for `h >= 0`: `exact_relative_error = 1 - (R / (R + h))^2`
      (for `h < 0` below reference datum with `R + h > 0`, `|1 - (R / (R + h))^2|`)
    - Direction tilt over horizontal range `d >= 0`: `horizontal_tilt_rad = d / R`

    Does NOT modify `gravity_m_per_s2`: `gravity` is always the unmodified `data/bodies` `Quantity`.
    """

    planet: str
    gravity: Quantity
    planet_radius: Quantity
    max_altitude_m: float
    max_horizontal_range_m: float
    approx_relative_error: float
    exact_relative_error: float
    horizontal_tilt_rad: float
    warn_relative_error: float
    out_of_model_relative_error: float
    status: GravityScopeStatus
    within_validity_scope: bool
    model_label: str
    out_of_model_item: str
    warnings: tuple[str, ...]
    out_of_model_disclosures: tuple[str, ...]


@dataclass(frozen=True)
class UniformGravityAssumptionDisclosure:
    """Complete W-06 disclosure bundle attached alongside a `VerdictAssumptionTable` or compile result."""

    planet: str
    gravity: Quantity
    model_labels: tuple[str, ...]
    out_of_model_items: tuple[OutOfModelGravityDisclosure, ...]
    validity: GravityValidityAssessment | None = None


def planet_mean_radius(planet_id: str) -> Quantity:
    """Return the cited volumetric mean radius [m] for `planet_id` (disclosure-only, never physics)."""
    if planet_id not in PLANET_MEAN_RADIUS_M:
        raise KeyError(f"unknown planet {planet_id!r}; known: {', '.join(BODY_IDS)}")
    return PLANET_MEAN_RADIUS_M[planet_id]


def uniform_gravity_label_for_body(body: Body) -> UniformGravityModelLabel:
    """Build the always-present W-06 uniform-gravity label for a loaded `Body` without altering `body.gravity`."""
    return UniformGravityModelLabel(
        text=UNIFORM_GRAVITY_LABEL,
        kind=UNIFORM_GRAVITY_LABEL_KIND,
        planet=body.id,
        gravity=body.gravity,
    )


def uniform_gravity_labels(tree: BodyTree) -> tuple[UniformGravityModelLabel, ...]:
    """Return the uniform-gravity model label for any compiled `BodyTree` (all three planets, unconditionally).

    Mirrors W-03b `drag_labels(tree)`, except uniform gravity applies on Earth, Mars, and the Moon alike.
    Never modifies `tree.planet.gravity`.
    """
    return (
        UniformGravityModelLabel(
            text=UNIFORM_GRAVITY_LABEL,
            kind=UNIFORM_GRAVITY_LABEL_KIND,
            planet=tree.planet.planet,
            gravity=tree.planet.gravity,
        ),
    )


def compile_model_labels_with_gravity(tree: BodyTree) -> tuple[ModelLabel | UniformGravityModelLabel, ...]:
    """Return all compile model labels (`model_labels(tree)`) plus the always-present uniform-gravity label."""
    return tuple(model_labels(tree)) + uniform_gravity_labels(tree)


def compile_model_label_texts(tree: BodyTree) -> tuple[str, ...]:
    """Canonical deduplicated model label texts for a compiled `BodyTree`, always including W-06."""
    seen: list[str] = []
    for lbl in compile_model_labels_with_gravity(tree):
        if lbl.text not in seen:
            seen.append(lbl.text)
    return tuple(seen)


def gravity_out_of_model_disclosure() -> OutOfModelGravityDisclosure:
    """Return the W-06 '이 모델이 보지 않는 것' disclosure item."""
    return OutOfModelGravityDisclosure(
        code=GRAVITY_OUT_OF_MODEL_CODE,
        description=GRAVITY_OUT_OF_MODEL_ITEM,
    )


def relative_gravity_error_approx(altitude_m: float, radius_m: float) -> float:
    """First-order uniform-gravity relative error `2 * |h| / R` (`docs/architecture/model-labels.md`)."""
    if not math.isfinite(altitude_m):
        raise ValueError(f"altitude_m must be finite, got {altitude_m!r}")
    if not math.isfinite(radius_m) or radius_m <= 0.0:
        raise ValueError(f"radius_m must be finite and > 0, got {radius_m!r}")
    return 2.0 * abs(altitude_m) / radius_m


def relative_gravity_error_exact(altitude_m: float, radius_m: float) -> float:
    """Exact inverse-square relative gravity difference `|1 - (R / (R + h))^2|` for `R + h > 0`."""
    if not math.isfinite(altitude_m):
        raise ValueError(f"altitude_m must be finite, got {altitude_m!r}")
    if not math.isfinite(radius_m) or radius_m <= 0.0:
        raise ValueError(f"radius_m must be finite and > 0, got {radius_m!r}")
    r_eff = radius_m + altitude_m
    if r_eff <= 0.0:
        raise ValueError(f"altitude_m {altitude_m} cannot reach or go below planet centre (radius {radius_m} m)")
    ratio = radius_m / r_eff
    return abs(1.0 - ratio * ratio)


def max_altitude_for_relative_error(planet_id: str, max_relative_error: float) -> float:
    """Altitude `h = (epsilon / 2) * R` [m] at which first-order `2h/R` equals `max_relative_error`."""
    if not math.isfinite(max_relative_error) or max_relative_error <= 0.0:
        raise ValueError(f"max_relative_error must be finite and > 0, got {max_relative_error!r}")
    r = planet_mean_radius(planet_id).value
    return 0.5 * max_relative_error * r


def assess_uniform_gravity_scope(
    planet_id: str,
    *,
    max_altitude_m: float,
    max_horizontal_range_m: float = 0.0,
    warn_relative_error: float = DEFAULT_WARN_RELATIVE_ERROR,
    out_of_model_relative_error: float = DEFAULT_OUT_OF_MODEL_RELATIVE_ERROR,
    warn_direction_tilt_rad: float = DEFAULT_WARN_DIRECTION_TILT_RAD,
    out_of_model_direction_tilt_rad: float = DEFAULT_OUT_OF_MODEL_DIRECTION_TILT_RAD,
    bodies_directory: Path | None = None,
) -> GravityValidityAssessment:
    """Evaluate whether `(max_altitude_m, max_horizontal_range_m)` stays inside the uniform-gravity validity scope.

    Reads the planet's unmodified `gravity` strictly through `kinetra_core.load_body(planet_id)` and uses
    the cited documentation radius `PLANET_MEAN_RADIUS_M[planet_id]` solely to compute `2h/R` and `d/R`.
    """
    if not math.isfinite(max_altitude_m):
        raise ValueError(f"max_altitude_m must be finite, got {max_altitude_m!r}")
    if not math.isfinite(max_horizontal_range_m) or max_horizontal_range_m < 0.0:
        raise ValueError(f"max_horizontal_range_m must be finite and >= 0, got {max_horizontal_range_m!r}")
    if not (0.0 < warn_relative_error <= out_of_model_relative_error):
        raise ValueError(
            "thresholds must satisfy 0 < warn_relative_error <= out_of_model_relative_error, "
            f"got warn={warn_relative_error}, out_of_model={out_of_model_relative_error}"
        )
    if not (0.0 < warn_direction_tilt_rad <= out_of_model_direction_tilt_rad):
        raise ValueError(
            "direction tilt thresholds must satisfy 0 < warn <= out_of_model, "
            f"got warn={warn_direction_tilt_rad}, out_of_model={out_of_model_direction_tilt_rad}"
        )

    body = load_body(planet_id, directory=bodies_directory)
    radius_q = planet_mean_radius(body.id)
    r_m = radius_q.value

    approx_err = relative_gravity_error_approx(max_altitude_m, r_m)
    exact_err = relative_gravity_error_exact(max_altitude_m, r_m)
    tilt_rad = max_horizontal_range_m / r_m

    warnings: list[str] = []
    disclosures: list[str] = [GRAVITY_OUT_OF_MODEL_ITEM]

    alt_oom = approx_err >= out_of_model_relative_error
    alt_warn = (not alt_oom) and (approx_err >= warn_relative_error)
    range_oom = tilt_rad >= out_of_model_direction_tilt_rad
    range_warn = (not range_oom) and (tilt_rad >= warn_direction_tilt_rad)

    if alt_oom:
        msg = (
            f"모델 범위 밖(균일 중력): {body.id} 고도 {max_altitude_m:g} m에서 "
            f"상대 중력 차이 2h/R ≈ {approx_err * 100.0:.2f}% "
            f"(허용 기준 {out_of_model_relative_error * 100.0:g}% 초과). "
            f"{GRAVITY_OUT_OF_MODEL_ITEM}"
        )
        warnings.append(msg)
        disclosures.append(msg)
    elif alt_warn:
        warnings.append(
            f"주의(균일 중력 근사): {body.id} 고도 {max_altitude_m:g} m에서 "
            f"상대 중력 차이 2h/R ≈ {approx_err * 100.0:.3f}% "
            f"(주의 기준 {warn_relative_error * 100.0:g}% 이상)"
        )

    if range_oom:
        msg = (
            f"모델 범위 밖(평지 균일 중력): {body.id} 수평 이동 거리 {max_horizontal_range_m:g} m에서 "
            f"중력 방향 기울기 d/R ≈ {tilt_rad:.4f} rad "
            f"(허용 기준 {out_of_model_direction_tilt_rad:g} rad 초과). 구형 행성·궤도는 모델 밖이다"
        )
        warnings.append(msg)
        disclosures.append(msg)
    elif range_warn:
        warnings.append(
            f"주의(평지 근사): {body.id} 수평 이동 거리 {max_horizontal_range_m:g} m에서 "
            f"중력 방향 기울기 d/R ≈ {tilt_rad:.4f} rad "
            f"(주의 기준 {warn_direction_tilt_rad:g} rad 이상)"
        )

    if alt_oom or range_oom:
        status = GravityScopeStatus.OUT_OF_MODEL
    elif alt_warn or range_warn:
        status = GravityScopeStatus.CAUTION
    else:
        status = GravityScopeStatus.WITHIN_MODEL

    return GravityValidityAssessment(
        planet=body.id,
        gravity=body.gravity,
        planet_radius=radius_q,
        max_altitude_m=float(max_altitude_m),
        max_horizontal_range_m=float(max_horizontal_range_m),
        approx_relative_error=approx_err,
        exact_relative_error=exact_err,
        horizontal_tilt_rad=tilt_rad,
        warn_relative_error=warn_relative_error,
        out_of_model_relative_error=out_of_model_relative_error,
        status=status,
        within_validity_scope=(status is not GravityScopeStatus.OUT_OF_MODEL),
        model_label=UNIFORM_GRAVITY_LABEL,
        out_of_model_item=GRAVITY_OUT_OF_MODEL_ITEM,
        warnings=tuple(warnings),
        out_of_model_disclosures=tuple(disclosures),
    )


def assess_trajectory_gravity_scope(
    planet_id: str,
    positions_xyz: Iterable[Sequence[float]],
    *,
    warn_relative_error: float = DEFAULT_WARN_RELATIVE_ERROR,
    out_of_model_relative_error: float = DEFAULT_OUT_OF_MODEL_RELATIVE_ERROR,
    warn_direction_tilt_rad: float = DEFAULT_WARN_DIRECTION_TILT_RAD,
    out_of_model_direction_tilt_rad: float = DEFAULT_OUT_OF_MODEL_DIRECTION_TILT_RAD,
    bodies_directory: Path | None = None,
) -> GravityValidityAssessment:
    """Assess uniform-gravity validity over a sequence of world `(x, y, z)` positions [m] (+Z up)."""
    max_alt = 0.0
    max_range = 0.0
    for pt in positions_xyz:
        if len(pt) != 3:
            raise ValueError(f"expected 3D (x, y, z) position, got length {len(pt)}")
        x, y, z = float(pt[0]), float(pt[1]), float(pt[2])
        if not (math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
            raise ValueError(f"position coordinates must be finite, got {(x, y, z)!r}")
        if abs(z) > max_alt:
            max_alt = abs(z)
        horiz = math.hypot(x, y)
        if horiz > max_range:
            max_range = horiz
    return assess_uniform_gravity_scope(
        planet_id,
        max_altitude_m=max_alt,
        max_horizontal_range_m=max_range,
        warn_relative_error=warn_relative_error,
        out_of_model_relative_error=out_of_model_relative_error,
        warn_direction_tilt_rad=warn_direction_tilt_rad,
        out_of_model_direction_tilt_rad=out_of_model_direction_tilt_rad,
        bodies_directory=bodies_directory,
    )


def assumption_table_gravity_labels(
    table: VerdictAssumptionTable,
    *,
    existing_labels: Sequence[str] = (),
) -> tuple[str, ...]:
    """Attach `UNIFORM_GRAVITY_LABEL` alongside a `VerdictAssumptionTable` on every planet.

    Deduplicates while preserving order. Never modifies `table` or planet gravity.
    """
    # Validate planet exists in `data/bodies` (no silent unknown planet)
    load_body(table.planet)
    out = list(existing_labels)
    if UNIFORM_GRAVITY_LABEL not in out:
        out.append(UNIFORM_GRAVITY_LABEL)
    return tuple(out)


def build_uniform_gravity_disclosure(
    table: VerdictAssumptionTable,
    *,
    tree: BodyTree | None = None,
    existing_labels: Sequence[str] = (),
    max_altitude_m: float | None = None,
    max_horizontal_range_m: float = 0.0,
    bodies_directory: Path | None = None,
) -> UniformGravityAssumptionDisclosure:
    """Build the full W-06 disclosure bundle (model labels + '이 모델이 보지 않는 것' + optional scope check).

    Reads `gravity` from `load_body(table.planet)` (or `tree.planet.gravity` when `tree` is supplied and matches
    `table.planet`) without mutating any constant.
    """
    body = load_body(table.planet, directory=bodies_directory)
    if tree is not None and tree.planet.planet != body.id:
        raise ValueError(f"tree planet {tree.planet.planet!r} does not match table planet {body.id!r}")

    labels: list[str] = []
    if tree is not None:
        for txt in compile_model_label_texts(tree):
            if txt not in labels:
                labels.append(txt)
    for txt in existing_labels:
        if txt not in labels:
            labels.append(txt)
    if UNIFORM_GRAVITY_LABEL not in labels:
        labels.append(UNIFORM_GRAVITY_LABEL)

    validity: GravityValidityAssessment | None = None
    if max_altitude_m is not None:
        validity = assess_uniform_gravity_scope(
            body.id,
            max_altitude_m=max_altitude_m,
            max_horizontal_range_m=max_horizontal_range_m,
            bodies_directory=bodies_directory,
        )

    return UniformGravityAssumptionDisclosure(
        planet=body.id,
        gravity=body.gravity,
        model_labels=tuple(labels),
        out_of_model_items=(gravity_out_of_model_disclosure(),),
        validity=validity,
    )


def require_uniform_gravity_label(labels: Sequence[str]) -> None:
    """Assert-style guard verifying that `UNIFORM_GRAVITY_LABEL` is present in `labels` (raises `ValueError` if missing)."""
    if UNIFORM_GRAVITY_LABEL not in labels:
        raise ValueError(
            f"missing mandatory W-06 uniform gravity model label {UNIFORM_GRAVITY_LABEL!r} in model_labels"
        )


def require_gravity_out_of_model_item(items: Sequence[str]) -> None:
    """Guard verifying that `GRAVITY_OUT_OF_MODEL_ITEM` is present in the verdict card's '이 모델이 보지 않는 것'."""
    if not any(GRAVITY_OUT_OF_MODEL_ITEM in item for item in items):
        raise ValueError(
            f"missing mandatory W-06 out-of-model item {GRAVITY_OUT_OF_MODEL_ITEM!r} in '{GRAVITY_OUT_OF_MODEL_HEADING}'"
        )


__all__ = [
    "DEFAULT_OUT_OF_MODEL_DIRECTION_TILT_RAD",
    "DEFAULT_OUT_OF_MODEL_RELATIVE_ERROR",
    "DEFAULT_WARN_DIRECTION_TILT_RAD",
    "DEFAULT_WARN_RELATIVE_ERROR",
    "GRAVITY_OUT_OF_MODEL_CODE",
    "GRAVITY_OUT_OF_MODEL_HEADING",
    "GRAVITY_OUT_OF_MODEL_ITEM",
    "PLANET_MEAN_RADIUS_M",
    "UNIFORM_GRAVITY_LABEL",
    "UNIFORM_GRAVITY_LABEL_KIND",
    "GravityScopeStatus",
    "GravityValidityAssessment",
    "OutOfModelGravityDisclosure",
    "UniformGravityAssumptionDisclosure",
    "UniformGravityModelLabel",
    "assess_trajectory_gravity_scope",
    "assess_uniform_gravity_scope",
    "assumption_table_gravity_labels",
    "build_uniform_gravity_disclosure",
    "compile_model_label_texts",
    "compile_model_labels_with_gravity",
    "gravity_out_of_model_disclosure",
    "max_altitude_for_relative_error",
    "planet_mean_radius",
    "relative_gravity_error_approx",
    "relative_gravity_error_exact",
    "require_gravity_out_of_model_item",
    "require_uniform_gravity_label",
    "uniform_gravity_label_for_body",
    "uniform_gravity_labels",
]
