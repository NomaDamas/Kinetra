"""Mars atmospheric density uncertainty distribution assumption builder & Monte Carlo sampler (W-03d).

`data/bodies/mars.json` (W-01) records the NASA NSSDCA Mars Fact Sheet surface density
`~0.016 +/- 0.006 kg/m^3` (`6.36 mb` mean, `4.0 to 8.7 mb` by season, `~214 K`, range
`0.010 to 0.022 kg/m^3`), the only planetary constant whose primary source prints an explicit
uncertainty band (`+/- 37.5%`). Without W-03d, Mars verdicts silently collapse that band to a
single fixed value (`0.016`), hiding a terminal-speed swing of roughly `-15%` to `+26%` under
lumped quadratic drag (`v_t proportional to rho^(-1/2)`).

This module provides a pure-core, zero-literal implementation that reads all Mars planetary
constants strictly from `kinetra_core.bodies.load_body` (`data/bodies/mars.json`) and composes
with the W-03c verdict assumption table and J-01a Monte Carlo sampler:

1. **Uncertainty parsing from cited data (`parse_mars_atmosphere_uncertainty`)**:
   - Extracts the printed `+/-` half-width and explicit `range low to high` from
     `body.atmosphere_density.source.ref` (never hardcoding Mars density or gravity in code),
     and cross-checks them against `body.atmosphere_density.value`.
2. **Assumption builder (`mars_atmosphere_assumption`, `verdict_assumption_table_with_mars_atmosphere`)**:
   - Produces a read-only (`editable=False`) `Assumption` with key `"atmosphere_density"`
     (in `PLANET_CONSTANT_NAMES`, so `AssumptionTable` rejects it as a project row per rule C4,
     while `VerdictAssumptionTable` admits it as a planet row at judge time, W-03c).
   - Nominal `value` preserves `body.atmosphere_density` verbatim (`Badge.CITE` and cited NASA
     `Source` with `locator` and `url`).
   - Spread `distribution` is `UniformDistribution(low, high)` (or optional clipped
     `NormalDistribution` when explicitly requested) carrying `Badge.ESTIMATE` (`추정`) because
     NASA NSSDCA prints only `+/-` bounds and seasonal/diurnal spread, not a probability density
     shape. `confidence` is `Confidence.LOW`.
   - Earth and Moon are explicitly out of scope for W-03d (`verdict_assumption_table_with_mars_atmosphere`
     leaves Earth and Moon tables identical to `verdict_assumption_table`).
3. **J-01a-compatible Monte Carlo sampler (`derive_mars_atmosphere_seed`, `sample_mars_atmosphere_density`,
   `sample_verdict_assumptions`)**:
   - Uses the exact J-01a seed-derivation scheme:
     `SHA-256("{seed}|" + canonical_json(["assumption", key]))[:8]` -> 32-bit unsigned integer.
   - When NumPy is installed, `sample_mars_atmosphere_density` draws with
     `numpy.random.default_rng(stream_seed)` to match `kinetra_judge.mc.sample_assumption`
     bit-for-bit; falls back to pure-Python `random.Random` only when explicitly requested or
     if NumPy is unavailable.
4. **Analytical terminal-speed sensitivity cross-check (`terminal_speed`, `terminal_speed_sensitivity`)**:
   - Closed-form lumped quadratic drag check `v_t = sqrt(2 m g / (rho C_d A))` using `body.gravity`
     from `load_body("mars")` (never a hardcoded gravity literal) across the nominal, low, and
     high bounds of the Mars atmosphere distribution, verifying the `-14.7%` to `+26.5%`
     (`~ -15%` to `+26%`) swing stated in issue #498 and `docs/architecture/bodies.md`.
5. **Verdict-card disclosure & assumption summary (`mars_atmosphere_card_row`,
   `mars_atmosphere_disclosure`)**:
   - Structured, JSON-serializable verdict-card row and honesty disclosure showing nominal,
     distribution bounds, badges (`인용` for nominal, `추정` for distribution shape), relative
     uncertainty, terminal-speed sensitivity band, and explicit W-03d out-of-scope boundaries.

Out of scope (W-03d): Earth/Moon atmosphere distributions; altitude-, season-, or time-of-day-resolved
atmospheric density models.
"""

from __future__ import annotations

import hashlib
import json
import math
import random
import re
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .assumption import (
    Assumption,
    AssumptionTable,
    Confidence,
    FixedDistribution,
    NormalDistribution,
    UniformDistribution,
)
from .bodies import Body, VerdictAssumptionTable, load_body, verdict_assumption_table
from .conventions import Unit
from .designspec import DesignSpec
from .frames import MAX_SEED
from .provenance import BADGE_LABEL_KO, Badge, Quantity, Source
from .world import PLANET_CONSTANT_NAMES

# ---------------------------------------------------------------------------
# Canonical keys, labels, and explicit W-03d scope boundaries
# ---------------------------------------------------------------------------

MARS_BODY_ID: Literal["mars"] = "mars"
"""Canonical planet id for Mars in `data/bodies/mars.json`."""

MARS_ATMOSPHERE_DENSITY_KEY: Literal["atmosphere_density"] = "atmosphere_density"
"""Planet constant key for atmospheric density (member of `PLANET_CONSTANT_NAMES`, rule C4)."""
assert MARS_ATMOSPHERE_DENSITY_KEY in PLANET_CONSTANT_NAMES

MARS_ATMOSPHERE_LABEL_EN: str = "Atmosphere density (Mars surface)"
"""Default English assumption row label (parallels `Ground friction (regolith)`)."""

MARS_ATMOSPHERE_LABEL_KO: str = "화성 표면 대기 밀도"
"""Korean display label for verdict cards and Korean UI summaries."""

MARS_ATMOSPHERE_OUT_OF_SCOPE: tuple[str, ...] = (
    "지구·달 대기 밀도 분포 (W-03d 범위 밖)",
    "계절·고도·시각에 따른 시공간 대기 밀도 모델 (균일 표면 밀도 분포만 반영)",
)
"""Explicit W-03d scope exclusions disclosed alongside the assumption."""

# Regex patterns to parse cited NASA NSSDCA uncertainty from `data/bodies/mars.json` source.ref.
# Matches e.g. `~0.016 +/- 0.006 kg/m3` and `range 0.010 to 0.022`.
_PLUS_MINUS_RE = re.compile(
    r"(?:~|≈)?\s*(?P<nominal>\d+(?:\.\d+)?)\s*(?:\+/-|±)\s*(?P<half>\d+(?:\.\d+)?)\s*kg/m\^?3",
    re.IGNORECASE,
)
_RANGE_RE = re.compile(
    r"\brange\s+(?P<low>\d+(?:\.\d+)?)\s+to\s+(?P<high>\d+(?:\.\d+)?)\b",
    re.IGNORECASE,
)
_ACCESSED_RE = re.compile(r"\baccessed\s+(\d{4}-\d{2}-\d{2})\b")

_BOUND_CONSISTENCY_TOL = 1e-9


# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------


class MarsAtmosphereUncertainty(BaseModel):
    """Uncertainty bounds parsed directly from `data/bodies/mars.json`'s cited `source.ref`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    planet: Literal["mars"] = MARS_BODY_ID
    nominal: float = Field(gt=0.0, allow_inf_nan=False)
    half_width: float = Field(gt=0.0, allow_inf_nan=False)
    low: float = Field(gt=0.0, allow_inf_nan=False)
    high: float = Field(gt=0.0, allow_inf_nan=False)
    relative_uncertainty: float = Field(gt=0.0, allow_inf_nan=False)
    unit: Literal[Unit.KG_PER_M3] = Unit.KG_PER_M3
    accessed_date: str | None = None
    source_url: str | None = None
    source_locator: str | None = None

    @model_validator(mode="after")
    def _bounds_consistent(self) -> "MarsAtmosphereUncertainty":
        if not (self.low < self.nominal < self.high):
            raise ValueError(
                f"Mars atmosphere bounds must strictly bracket nominal: "
                f"low={self.low}, nominal={self.nominal}, high={self.high}"
            )
        if not math.isclose(self.nominal - self.half_width, self.low, rel_tol=0.0, abs_tol=_BOUND_CONSISTENCY_TOL):
            raise ValueError(
                f"low ({self.low}) does not match nominal - half_width ({self.nominal - self.half_width})"
            )
        if not math.isclose(self.nominal + self.half_width, self.high, rel_tol=0.0, abs_tol=_BOUND_CONSISTENCY_TOL):
            raise ValueError(
                f"high ({self.high}) does not match nominal + half_width ({self.nominal + self.half_width})"
            )
        expected_rel = self.half_width / self.nominal
        if not math.isclose(self.relative_uncertainty, expected_rel, rel_tol=1e-9, abs_tol=1e-12):
            raise ValueError("relative_uncertainty must equal half_width / nominal")
        return self


class TerminalSpeedSensitivity(BaseModel):
    """Closed-form lumped quadratic drag terminal-speed swing across Mars density bounds.

    Formula: `v_t(rho) = sqrt(2 * m * g / (rho * C_d * A))`.
    Because `v_t` scales as `rho^(-1/2)`:
    - At `rho = high` (denser atmosphere): `v_t` decreases (negative relative delta).
    - At `rho = low` (thinner atmosphere): `v_t` increases (positive relative delta).
    Relative ratios (`ratio_at_high`, `ratio_at_low`, `delta_pct_at_high`, `delta_pct_at_low`)
    depend solely on `(nominal, low, high)` and are invariant to mass, gravity, and `C_d * A`.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    planet: Literal["mars"] = MARS_BODY_ID
    gravity_m_per_s2: float = Field(gt=0.0, allow_inf_nan=False)
    mass_kg: float = Field(gt=0.0, allow_inf_nan=False)
    drag_area_m2: float = Field(gt=0.0, allow_inf_nan=False)
    rho_low: float = Field(gt=0.0, allow_inf_nan=False)
    rho_nominal: float = Field(gt=0.0, allow_inf_nan=False)
    rho_high: float = Field(gt=0.0, allow_inf_nan=False)
    v_nominal_m_per_s: float = Field(gt=0.0, allow_inf_nan=False)
    v_at_rho_high_m_per_s: float = Field(gt=0.0, allow_inf_nan=False)
    v_at_rho_low_m_per_s: float = Field(gt=0.0, allow_inf_nan=False)
    ratio_at_high: float = Field(gt=0.0, allow_inf_nan=False)
    ratio_at_low: float = Field(gt=0.0, allow_inf_nan=False)
    delta_pct_at_high: float = Field(allow_inf_nan=False)
    delta_pct_at_low: float = Field(allow_inf_nan=False)


class MarsAtmosphereCardRow(BaseModel):
    """Verdict-card assumption summary view for Mars atmospheric density (W-03d / J-04a)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    key: Literal["atmosphere_density"] = MARS_ATMOSPHERE_DENSITY_KEY
    label: str
    label_ko: str
    nominal: float
    unit: Literal[Unit.KG_PER_M3] = Unit.KG_PER_M3
    value_badge: Badge
    value_badge_ko: str
    distribution_kind: Literal["uniform", "normal"]
    low: float
    high: float
    distribution_badge: Badge
    distribution_badge_ko: str
    confidence: Confidence
    editable: Literal[False] = False
    relative_uncertainty_pct: float
    terminal_speed_delta_pct_low: float
    terminal_speed_delta_pct_high: float
    value_source: Source
    distribution_source: Source
    honesty_note: str
    out_of_scope: tuple[str, ...] = MARS_ATMOSPHERE_OUT_OF_SCOPE


class MarsAtmosphereSamplerSummary(BaseModel):
    """Summary statistics and provenance metadata for a batch of Monte Carlo draws."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    key: Literal["atmosphere_density"] = MARS_ATMOSPHERE_DENSITY_KEY
    seed: int = Field(ge=0, le=MAX_SEED)
    stream_seed: int = Field(ge=0)
    n_samples: int = Field(ge=1)
    distribution_kind: Literal["uniform", "normal", "fixed"]
    backend: Literal["numpy", "stdlib"]
    draws: tuple[float, ...]
    mean: float
    min_value: float
    max_value: float


# ---------------------------------------------------------------------------
# Uncertainty extraction from `data/bodies/mars.json`
# ---------------------------------------------------------------------------


def _require_mars_body(body: Body | None = None, *, directory: Path | None = None) -> Body:
    resolved = load_body(MARS_BODY_ID, directory=directory) if body is None else body
    if resolved.id != MARS_BODY_ID:
        raise ValueError(
            f"W-03d atmosphere density distribution is defined for Mars only (got planet {resolved.id!r}); "
            "Earth and Moon atmospheres are out of scope"
        )
    return resolved


def parse_mars_atmosphere_uncertainty(
    body: Body | None = None,
    *,
    directory: Path | None = None,
) -> MarsAtmosphereUncertainty:
    """Parse Mars surface density nominal and uncertainty bounds from `data/bodies/mars.json`.

    Never hardcodes Mars atmospheric density or half-width in Python: reads the cited nominal
    `body.atmosphere_density.value` and parses the printed `+/-` uncertainty and `range low to high`
    directly from `body.atmosphere_density.source.ref`, checking internal consistency.
    """
    mars = _require_mars_body(body, directory=directory)
    qty = mars.atmosphere_density
    ref = qty.source.ref
    nominal = float(qty.value)

    pm_match = _PLUS_MINUS_RE.search(ref)
    if pm_match is None:
        raise ValueError(
            f"Mars atmosphere_density.source.ref does not state a '+/- <half> kg/m^3' uncertainty band: {ref!r}"
        )
    ref_nominal = float(pm_match.group("nominal"))
    half_width = float(pm_match.group("half"))
    if not math.isclose(ref_nominal, nominal, rel_tol=0.0, abs_tol=_BOUND_CONSISTENCY_TOL):
        raise ValueError(
            f"Mars atmosphere_density.value ({nominal}) disagrees with source.ref nominal ({ref_nominal})"
        )

    low = nominal - half_width
    high = nominal + half_width
    range_match = _RANGE_RE.search(ref)
    if range_match is not None:
        ref_low = float(range_match.group("low"))
        ref_high = float(range_match.group("high"))
        if not math.isclose(ref_low, low, rel_tol=0.0, abs_tol=_BOUND_CONSISTENCY_TOL):
            raise ValueError(
                f"Mars atmosphere_density source.ref range low ({ref_low}) disagrees with nominal - half_width ({low})"
            )
        if not math.isclose(ref_high, high, rel_tol=0.0, abs_tol=_BOUND_CONSISTENCY_TOL):
            raise ValueError(
                f"Mars atmosphere_density source.ref range high ({ref_high}) disagrees with nominal + half_width ({high})"
            )
        low, high = ref_low, ref_high

    accessed_match = _ACCESSED_RE.search(ref)
    return MarsAtmosphereUncertainty(
        nominal=nominal,
        half_width=half_width,
        low=low,
        high=high,
        relative_uncertainty=half_width / nominal,
        accessed_date=accessed_match.group(1) if accessed_match is not None else None,
        source_url=qty.source.url,
        source_locator=qty.source.locator,
    )


# ---------------------------------------------------------------------------
# Assumption builder & VerdictAssumptionTable composition (W-03c / W-03d)
# ---------------------------------------------------------------------------


def _build_distribution_source(
    mars: Body,
    bounds: MarsAtmosphereUncertainty,
    *,
    kind: Literal["uniform", "normal"],
    normal_sigma_divisor: float | None = None,
) -> Source:
    """Build a concise V5 `Source` (<= 500 chars) explaining why the spread badge is `estimate`."""
    accessed = f" accessed {bounds.accessed_date}." if bounds.accessed_date else ""
    pct = bounds.relative_uncertainty * 100.0
    if kind == "uniform":
        shape_note = (
            f"Uniform[{bounds.low:g}, {bounds.high:g}] kg/m^3 around cited nominal {bounds.nominal:g} "
            f"(+/-{bounds.half_width:g}, +/-{pct:.1f}%): NASA NSSDCA Mars Fact Sheet prints +/- bounds "
            f"for seasonal/diurnal variation (4.0 to 8.7 mb) but no distribution shape; uniform is an estimate."
        )
    else:
        assert normal_sigma_divisor is not None
        std = bounds.half_width / normal_sigma_divisor
        shape_note = (
            f"Clipped Normal(mean={bounds.nominal:g}, std={std:g}, clip=[{bounds.low:g}, {bounds.high:g}]) "
            f"kg/m^3 (+/-{bounds.half_width:g}, +/-{pct:.1f}%): NASA NSSDCA Mars Fact Sheet prints +/- bounds "
            f"without a distribution shape; clipped normal is an estimate."
        )
    ref = f"{shape_note}{accessed}"
    return Source(
        ref=ref,
        locator=mars.atmosphere_density.source.locator or "Martian Atmosphere, 'Surface density'",
        url=mars.atmosphere_density.source.url,
    )


def mars_atmosphere_assumption(
    body: Body | None = None,
    *,
    directory: Path | None = None,
    distribution_kind: Literal["uniform", "normal"] = "uniform",
    normal_sigma_divisor: float = 2.0,
    label: str = MARS_ATMOSPHERE_LABEL_EN,
) -> Assumption:
    """Build the read-only Mars `atmosphere_density` `Assumption` row from `data/bodies/mars.json`.

    - `key`: `"atmosphere_density"` (in `PLANET_CONSTANT_NAMES`; rejected by project `AssumptionTable`,
      admitted by `VerdictAssumptionTable.planet_rows`).
    - `value`: exact `Quantity` from `data/bodies/mars.json` (`Badge.CITE`, NASA NSSDCA `Source`).
    - `distribution`: default `UniformDistribution(low=0.010, high=0.022, badge=Badge.ESTIMATE, ...)`
      derived from the cited `+/-` band (never hardcoded); optional clipped `NormalDistribution` when
      `distribution_kind="normal"` (`std = half_width / normal_sigma_divisor`, clipped to `[low, high]`).
    - `confidence`: `Confidence.LOW` (distribution shape is not printed by the source).
    - `editable`: `False` (rule C4: user cannot edit a planet constant).
    """
    mars = _require_mars_body(body, directory=directory)
    bounds = parse_mars_atmosphere_uncertainty(mars)
    nominal_quantity = Quantity(
        value=mars.atmosphere_density.value,
        unit=mars.atmosphere_density.unit,
        badge=mars.atmosphere_density.badge,
        source=mars.atmosphere_density.source,
    )
    if distribution_kind == "uniform":
        dist_source = _build_distribution_source(mars, bounds, kind="uniform")
        distribution: UniformDistribution | NormalDistribution = UniformDistribution(
            kind="uniform",
            low=bounds.low,
            high=bounds.high,
            badge=Badge.ESTIMATE,
            source=dist_source,
        )
    elif distribution_kind == "normal":
        if not (math.isfinite(normal_sigma_divisor) and normal_sigma_divisor > 0.0):
            raise ValueError(f"normal_sigma_divisor must be finite and > 0, got {normal_sigma_divisor}")
        dist_source = _build_distribution_source(
            mars, bounds, kind="normal", normal_sigma_divisor=normal_sigma_divisor
        )
        distribution = NormalDistribution(
            kind="normal",
            mean=bounds.nominal,
            std=bounds.half_width / normal_sigma_divisor,
            clip_low=bounds.low,
            clip_high=bounds.high,
            badge=Badge.ESTIMATE,
            source=dist_source,
        )
    else:
        raise ValueError(f"unsupported distribution_kind {distribution_kind!r}; expected 'uniform' or 'normal'")

    return Assumption(
        key=MARS_ATMOSPHERE_DENSITY_KEY,
        label=label,
        value=nominal_quantity,
        distribution=distribution,
        confidence=Confidence.LOW,
        editable=False,
    )


def planet_assumption_rows(
    body: Body,
    *,
    include_mars_atmosphere: bool = True,
    distribution_kind: Literal["uniform", "normal"] = "uniform",
) -> tuple[Assumption, ...]:
    """Planet rows for a verdict assumption table (W-03c + W-03d).

    - Earth and Moon: `(body.ground_friction,)` (out of scope for W-03d).
    - Mars: `(body.ground_friction, mars_atmosphere_assumption(body))` when `include_mars_atmosphere=True`.
    """
    if include_mars_atmosphere and body.id == MARS_BODY_ID:
        return (
            body.ground_friction,
            mars_atmosphere_assumption(body, distribution_kind=distribution_kind),
        )
    return (body.ground_friction,)


def verdict_assumption_table_with_mars_atmosphere(
    table: AssumptionTable,
    body: Body,
    design: DesignSpec,
    *,
    distribution_kind: Literal["uniform", "normal"] = "uniform",
) -> VerdictAssumptionTable:
    """Compose a `VerdictAssumptionTable` matching W-03c plus W-03d's Mars atmosphere row.

    Follows the exact composition point of `docs/architecture/bodies.md` ("가정표에서의 자리"):
    - Project `AssumptionTable` keeps rejecting planet keys (`atmosphere_density`, `ground_friction`, ...).
    - On Mars, `planet_rows` contains `(body.ground_friction, mars_atmosphere_assumption(body))`,
      followed by `engine_rows` (e.g. `BREAK_LOAD_WINDOW`) and `project.assumptions`.
    - On Earth and Moon, returns the identical `VerdictAssumptionTable` as `verdict_assumption_table`.
    """
    base = verdict_assumption_table(table, body, design)
    if body.id != MARS_BODY_ID:
        return base
    mars_atmo = mars_atmosphere_assumption(body, distribution_kind=distribution_kind)
    return VerdictAssumptionTable(
        planet=base.planet,
        planet_rows=base.planet_rows + (mars_atmo,),
        engine_rows=base.engine_rows,
        project=base.project,
    )


def validate_atmosphere_density_in_support(
    density: float,
    assumption: Assumption,
) -> float:
    """Validate that a sampled/override density lies within `assumption.distribution` support.

    Mirrors the ground-friction support guard of W-03c / X-01e: rejects NaN/inf, negative values,
    and out-of-support draws with `ValueError`.
    """
    val = float(density)
    if not math.isfinite(val):
        raise ValueError(f"atmosphere_density must be finite, got {density!r}")
    if val < 0.0:
        raise ValueError(f"atmosphere_density must be >= 0, got {val}")
    d = assumption.distribution
    if isinstance(d, FixedDistribution):
        if not math.isclose(val, assumption.value.value, rel_tol=0.0, abs_tol=1e-12):
            raise ValueError(
                f"atmosphere_density {val} does not match fixed nominal {assumption.value.value}"
            )
    elif isinstance(d, UniformDistribution):
        if not (d.low <= val <= d.high):
            raise ValueError(
                f"atmosphere_density {val} is outside the uniform distribution support [{d.low}, {d.high}]"
            )
    elif isinstance(d, NormalDistribution):
        if d.clip_low is not None and val < d.clip_low:
            raise ValueError(f"atmosphere_density {val} is below normal clip_low {d.clip_low}")
        if d.clip_high is not None and val > d.clip_high:
            raise ValueError(f"atmosphere_density {val} is above normal clip_high {d.clip_high}")
    return val


# ---------------------------------------------------------------------------
# J-01a-compatible Monte Carlo sampler (independent per-key deterministic stream)
# ---------------------------------------------------------------------------


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def derive_assumption_seed(seed: int, key: str) -> int:
    """Derive the 32-bit per-row RNG stream seed identical to `kinetra_judge.mc.derive_seed`.

    Formula: `int(SHA-256(f"{int(seed)}|" + canonical_json(["assumption", key]))[:8], 16)`.
    Adding or removing sibling assumptions never shifts this row's stream.
    """
    if isinstance(seed, bool) or not isinstance(seed, int) or not (0 <= seed <= MAX_SEED):
        raise ValueError(f"seed must be an int in 0 .. {MAX_SEED}, got {seed!r}")
    payload = f"{int(seed)}|".encode() + _canonical_json(["assumption", key]).encode()
    return int(hashlib.sha256(payload).hexdigest()[:8], 16)


def derive_mars_atmosphere_seed(seed: int) -> int:
    """Derive the J-01a stream seed for Mars `atmosphere_density` under verdict `seed`."""
    return derive_assumption_seed(seed, MARS_ATMOSPHERE_DENSITY_KEY)


def _sample_single_assumption(
    assumption: Assumption,
    n: int,
    seed: int,
    *,
    backend: Literal["auto", "numpy", "stdlib"] = "auto",
) -> tuple[tuple[float, ...], Literal["numpy", "stdlib"]]:
    if isinstance(n, bool) or not isinstance(n, int) or n < 1:
        raise ValueError(f"n must be an int >= 1, got {n!r}")
    stream_seed = derive_assumption_seed(seed, assumption.key)
    d = assumption.distribution

    if isinstance(d, FixedDistribution):
        chosen: Literal["numpy", "stdlib"] = "stdlib" if backend == "stdlib" else "numpy"
        return (float(assumption.value.value),) * n, chosen

    use_numpy = backend == "numpy"
    np_mod = None
    if backend in ("auto", "numpy"):
        try:
            import numpy as np  # type: ignore[import-not-found]

            np_mod = np
            use_numpy = True
        except ImportError:
            if backend == "numpy":
                raise
            use_numpy = False

    if use_numpy and np_mod is not None:
        rng = np_mod.random.default_rng(stream_seed)
        if isinstance(d, UniformDistribution):
            arr = rng.uniform(d.low, d.high, n)
        elif isinstance(d, NormalDistribution):
            arr = rng.normal(d.mean, d.std, n)
            lo = -math.inf if d.clip_low is None else d.clip_low
            hi = math.inf if d.clip_high is None else d.clip_high
            arr = np_mod.clip(arr, lo, hi)
        else:  # pragma: no cover - closed Distribution union
            raise TypeError(f"unsupported distribution {d!r}")
        return tuple(float(v) for v in arr), "numpy"

    py_rng = random.Random(stream_seed)
    if isinstance(d, UniformDistribution):
        draws = tuple(py_rng.uniform(d.low, d.high) for _ in range(n))
    elif isinstance(d, NormalDistribution):
        out: list[float] = []
        for _ in range(n):
            x = py_rng.gauss(d.mean, d.std)
            if d.clip_low is not None and x < d.clip_low:
                x = d.clip_low
            if d.clip_high is not None and x > d.clip_high:
                x = d.clip_high
            out.append(float(x))
        draws = tuple(out)
    else:  # pragma: no cover - closed Distribution union
        raise TypeError(f"unsupported distribution {d!r}")
    return draws, "stdlib"


def sample_mars_atmosphere_density(
    n: int,
    seed: int,
    *,
    body: Body | None = None,
    directory: Path | None = None,
    distribution_kind: Literal["uniform", "normal"] = "uniform",
    normal_sigma_divisor: float = 2.0,
    backend: Literal["auto", "numpy", "stdlib"] = "auto",
) -> MarsAtmosphereSamplerSummary:
    """Draw `n` deterministic Monte Carlo samples of Mars surface atmosphere density [kg/m^3].

    With `backend="auto"` (default) and NumPy present, the draws match
    `kinetra_judge.mc.sample_assumption(mars_atmosphere_assumption(), n, seed)` bit-for-bit.
    """
    assumption = mars_atmosphere_assumption(
        body,
        directory=directory,
        distribution_kind=distribution_kind,
        normal_sigma_divisor=normal_sigma_divisor,
    )
    stream_seed = derive_assumption_seed(seed, assumption.key)
    draws, used_backend = _sample_single_assumption(assumption, n, seed, backend=backend)
    return MarsAtmosphereSamplerSummary(
        seed=seed,
        stream_seed=stream_seed,
        n_samples=n,
        distribution_kind=assumption.distribution.kind,
        backend=used_backend,
        draws=draws,
        mean=math.fsum(draws) / len(draws),
        min_value=min(draws),
        max_value=max(draws),
    )


def sample_verdict_assumptions(
    rows: Sequence[Assumption],
    n: int,
    seed: int,
    *,
    backend: Literal["auto", "numpy", "stdlib"] = "auto",
) -> dict[str, tuple[float, ...]]:
    """Sample every row in `rows` with independent J-01a per-key streams.

    Compatible with `kinetra_judge.mc.sample_assumptions`: adding or removing Mars
    `atmosphere_density` never alters `ground_friction` or any project row's draws.
    """
    return {a.key: _sample_single_assumption(a, n, seed, backend=backend)[0] for a in rows}


# ---------------------------------------------------------------------------
# Closed-form terminal-speed sensitivity cross-check (lumped quadratic drag)
# ---------------------------------------------------------------------------


def terminal_speed(
    *,
    mass_kg: float,
    gravity_m_per_s2: float,
    atmosphere_density_kg_per_m3: float,
    drag_area_m2: float,
) -> float:
    """Closed-form terminal speed under lumped quadratic drag: `v_t = sqrt(2 m g / (rho C_d A))`."""
    for name, val in (
        ("mass_kg", mass_kg),
        ("gravity_m_per_s2", gravity_m_per_s2),
        ("atmosphere_density_kg_per_m3", atmosphere_density_kg_per_m3),
        ("drag_area_m2", drag_area_m2),
    ):
        if not (math.isfinite(val) and val > 0.0):
            raise ValueError(f"{name} must be finite and > 0, got {val!r}")
    return math.sqrt(2.0 * mass_kg * gravity_m_per_s2 / (atmosphere_density_kg_per_m3 * drag_area_m2))


def terminal_speed_sensitivity(
    *,
    mass_kg: float,
    drag_area_m2: float,
    body: Body | None = None,
    directory: Path | None = None,
) -> TerminalSpeedSensitivity:
    """Evaluate closed-form Mars terminal-speed sensitivity across the cited density bounds.

    Reads `gravity` and `atmosphere_density` strictly from `load_body("mars")` (zero hardcoded
    gravity or density literals).
    """
    mars = _require_mars_body(body, directory=directory)
    bounds = parse_mars_atmosphere_uncertainty(mars)
    g = float(mars.gravity.value)

    v_nom = terminal_speed(
        mass_kg=mass_kg,
        gravity_m_per_s2=g,
        atmosphere_density_kg_per_m3=bounds.nominal,
        drag_area_m2=drag_area_m2,
    )
    v_high_rho = terminal_speed(
        mass_kg=mass_kg,
        gravity_m_per_s2=g,
        atmosphere_density_kg_per_m3=bounds.high,
        drag_area_m2=drag_area_m2,
    )
    v_low_rho = terminal_speed(
        mass_kg=mass_kg,
        gravity_m_per_s2=g,
        atmosphere_density_kg_per_m3=bounds.low,
        drag_area_m2=drag_area_m2,
    )

    ratio_high = v_high_rho / v_nom
    ratio_low = v_low_rho / v_nom
    return TerminalSpeedSensitivity(
        gravity_m_per_s2=g,
        mass_kg=mass_kg,
        drag_area_m2=drag_area_m2,
        rho_low=bounds.low,
        rho_nominal=bounds.nominal,
        rho_high=bounds.high,
        v_nominal_m_per_s=v_nom,
        v_at_rho_high_m_per_s=v_high_rho,
        v_at_rho_low_m_per_s=v_low_rho,
        ratio_at_high=ratio_high,
        ratio_at_low=ratio_low,
        delta_pct_at_high=(ratio_high - 1.0) * 100.0,
        delta_pct_at_low=(ratio_low - 1.0) * 100.0,
    )


def terminal_speed_relative_bounds(
    body: Body | None = None,
    *,
    directory: Path | None = None,
) -> tuple[float, float]:
    """Mass/area-independent relative terminal-speed swing `(delta_pct_at_rho_high, delta_pct_at_rho_low)`.

    For `v_t proportional to rho^(-1/2)`:
    - At `rho_high`: `(sqrt(rho_nom / rho_high) - 1) * 100` (~ `-14.7%`).
    - At `rho_low`: `(sqrt(rho_nom / rho_low) - 1) * 100` (~ `+26.5%`).
    """
    bounds = parse_mars_atmosphere_uncertainty(body, directory=directory)
    delta_at_high = (math.sqrt(bounds.nominal / bounds.high) - 1.0) * 100.0
    delta_at_low = (math.sqrt(bounds.nominal / bounds.low) - 1.0) * 100.0
    return (delta_at_high, delta_at_low)


# ---------------------------------------------------------------------------
# Verdict-card summary row & honesty disclosure
# ---------------------------------------------------------------------------


def mars_atmosphere_card_row(
    body: Body | None = None,
    *,
    directory: Path | None = None,
    distribution_kind: Literal["uniform", "normal"] = "uniform",
) -> MarsAtmosphereCardRow:
    """Build a verdict-card assumption summary row displaying Mars atmospheric density uncertainty."""
    mars = _require_mars_body(body, directory=directory)
    bounds = parse_mars_atmosphere_uncertainty(mars)
    assumption = mars_atmosphere_assumption(mars, distribution_kind=distribution_kind)
    delta_low_pct, delta_high_pct = terminal_speed_relative_bounds(mars)
    dist = assumption.distribution
    assert isinstance(dist, (UniformDistribution, NormalDistribution))
    low = dist.low if isinstance(dist, UniformDistribution) else (dist.clip_low if dist.clip_low is not None else bounds.low)
    high = dist.high if isinstance(dist, UniformDistribution) else (dist.clip_high if dist.clip_high is not None else bounds.high)
    rel_pct = bounds.relative_uncertainty * 100.0

    honesty_note = (
        f"화성 표면 대기 밀도 {bounds.nominal:g} +/- {bounds.half_width:g} kg/m^3 "
        f"(±{rel_pct:.1f}%, 범위 {low:g}~{high:g} kg/m^3): "
        f"공칭값은 NASA NSSDCA 인용({BADGE_LABEL_KO[assumption.value.badge]}), "
        f"분포 모양은 출처가 주지 않아 추정({BADGE_LABEL_KO[dist.badge]})이다. "
        f"집중 항력(v_t ∝ ρ^-1/2) 기준 종단속도는 {delta_low_pct:+.1f}% ~ {delta_high_pct:+.1f}% 변한다."
    )

    return MarsAtmosphereCardRow(
        label=assumption.label,
        label_ko=MARS_ATMOSPHERE_LABEL_KO,
        nominal=bounds.nominal,
        value_badge=assumption.value.badge,
        value_badge_ko=BADGE_LABEL_KO[assumption.value.badge],
        distribution_kind=dist.kind,
        low=low,
        high=high,
        distribution_badge=dist.badge,
        distribution_badge_ko=BADGE_LABEL_KO[dist.badge],
        confidence=assumption.confidence,
        relative_uncertainty_pct=rel_pct,
        terminal_speed_delta_pct_low=delta_low_pct,
        terminal_speed_delta_pct_high=delta_high_pct,
        value_source=assumption.value.source,
        distribution_source=dist.source,
        honesty_note=honesty_note,
    )


def mars_atmosphere_disclosure(
    table: VerdictAssumptionTable,
    *,
    body: Body | None = None,
    directory: Path | None = None,
) -> Mapping[str, Any] | None:
    """Return a verdict-card disclosure dict if `table` is for Mars and carries `atmosphere_density`, else `None`."""
    if table.planet != MARS_BODY_ID:
        return None
    try:
        row = table.row(MARS_ATMOSPHERE_DENSITY_KEY)
    except KeyError:
        return None
    dist = row.distribution
    if not isinstance(dist, (UniformDistribution, NormalDistribution)):
        return None
    card_row = mars_atmosphere_card_row(body, directory=directory, distribution_kind=dist.kind)
    return card_row.model_dump(mode="json")


__all__ = [
    "MARS_ATMOSPHERE_DENSITY_KEY",
    "MARS_ATMOSPHERE_LABEL_EN",
    "MARS_ATMOSPHERE_LABEL_KO",
    "MARS_ATMOSPHERE_OUT_OF_SCOPE",
    "MARS_BODY_ID",
    "MarsAtmosphereCardRow",
    "MarsAtmosphereSamplerSummary",
    "MarsAtmosphereUncertainty",
    "TerminalSpeedSensitivity",
    "derive_assumption_seed",
    "derive_mars_atmosphere_seed",
    "mars_atmosphere_assumption",
    "mars_atmosphere_card_row",
    "mars_atmosphere_disclosure",
    "parse_mars_atmosphere_uncertainty",
    "planet_assumption_rows",
    "sample_mars_atmosphere_density",
    "sample_verdict_assumptions",
    "terminal_speed",
    "terminal_speed_relative_bounds",
    "terminal_speed_sensitivity",
    "validate_atmosphere_density_in_support",
    "verdict_assumption_table_with_mars_atmosphere",
]
