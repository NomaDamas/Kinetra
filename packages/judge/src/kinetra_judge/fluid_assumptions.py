"""FL-05a: Fluid assumption Monte Carlo sampling, provenance, and sensitivity integration.

    build_fluid_assumption_table(project, waters, ...) -> VerdictAssumptionTable
    FluidAssumptionSampler(table, waters=..., added_mass_enabled=...)
    FluidSensitivityPlan.from_table(table, baseline, ...)
    run_fluid_monte_carlo(project, goal, waters, ...) -> WaterVerdictReport
    run_fluid_sensitivity(project, goal, waters, ...) -> FluidSensitivityResult

Integrates liquid density (`fluid_liquid_density`), hydrodynamic drag multiplier
(`fluid_drag_scale`), and added-mass multiplier (`fluid_added_mass_scale`) into the
standard `AssumptionTable` / `VerdictAssumptionTable` pipeline with full V5 `Badge`
and `Source` provenance, independent deterministic per-key RNG streams
(`derive_seed(seed, "assumption", key)`), and J-03-compatible one-at-a-time q05/q95
sensitivity ranking.

All liquid densities are loaded from `kinetra_core.load_liquid` (or explicit
user-declared `WaterColumn` density), and planet constants come from
`kinetra_core.load_body` — no gravity or liquid-density literals appear in code.

Out of scope (FL-05a): particle/grid fluid results in verdicts (S3) and wave-sea
verdicts (flat free-surface S2 approximation is explicitly disclosed on every report).
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    Assumption,
    AssumptionTable,
    Badge,
    Distribution,
    FixedDistribution,
    NormalDistribution,
    Project,
    Quantity,
    Source,
    UniformDistribution,
    VerdictAssumptionTable,
    load_body,
    verdict_assumption_table,
)
from kinetra_core.frames import MAX_SEED
from kinetra_engine.fluid.buoyancy import WaterColumn
from kinetra_engine.parts import PartCache

from .goal import Goal
from .mc import (
    assumptions_hash,
    derive_seed,
    is_random,
    sample_assumption,
    sample_assumptions,
)
from .sensitivity import (
    SensitivityReport,
    _pinned_table,
    _quantile,
)
from .water_verdict import (
    FLUID_ADDED_MASS_SCALE_KEY,
    FLUID_ASSUMPTION_KEYS,
    FLUID_DRAG_SCALE_KEY,
    FLUID_LIQUID_DENSITY_KEY,
    WATER_FLUID_APPROXIMATION_LABEL,
    WATER_OUT_OF_MODEL_LABEL,
    WATER_OUT_OF_SCOPE,
    WaterSensitivityReport,
    WaterVerdictConfig,
    WaterVerdictReport,
    build_water_assumption_table,
    fluid_model_labels,
    resolve_water_columns,
    run_water_sensitivity,
    run_water_verdict,
    water_verdict_assumptions,
)

# ---------------------------------------------------------------------------
# Public constants & V5 provenance
# ---------------------------------------------------------------------------

FLUID_ASSUMPTION_ORDER: tuple[str, str, str] = (
    FLUID_LIQUID_DENSITY_KEY,
    FLUID_DRAG_SCALE_KEY,
    FLUID_ADDED_MASS_SCALE_KEY,
)
"""Canonical order of the three fluid uncertainty keys in an assumption table."""

FLUID_SENSITIVITY_QUANTILES: tuple[float, float] = (0.05, 0.95)
"""J-03 one-at-a-time counterfactual quantiles used to rank fluid and non-fluid assumptions."""

FLUID_SAMPLER_OUT_OF_SCOPE: tuple[str, ...] = WATER_OUT_OF_SCOPE + (
    "입자·격자 유체(S3) 결과의 판정 반영",
    "파도가 있는 바다의 판정",
)
"""Explicit FL-05a scope boundaries disclosed alongside every fluid sensitivity result."""

_CUSTOM_FLUID_DISTRIBUTION_SRC = Source(
    ref=(
        "FL-05a user-configured fluid assumption distribution for Monte Carlo and OAT sensitivity "
        "(flat free surface, lumped drag and shape added mass); accessed 2026-12-09"
    ),
    locator="packages/judge/src/kinetra_judge/fluid_assumptions.py (FluidDistributionSpec)",
)


# ---------------------------------------------------------------------------
# Distribution specification & V5-validated fluid assumption rows
# ---------------------------------------------------------------------------


class FluidDistributionSpec(BaseModel):
    """Explicit override distributions for fluid assumptions with V5 provenance preserved.

    Each field is optional: when omitted (`None`), `water_verdict_assumptions` derives the
    default distribution from `WaterVerdictConfig` and `kinetra_core.load_liquid`.
    Supports `FixedDistribution`, `UniformDistribution`, and `NormalDistribution`.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    liquid_density: Distribution | None = None
    drag_scale: Distribution | None = None
    added_mass_scale: Distribution | None = None

    @model_validator(mode="after")
    def _validate_positive_support(self) -> "FluidDistributionSpec":
        for name, dist, strict_positive in (
            ("liquid_density", self.liquid_density, True),
            ("drag_scale", self.drag_scale, False),
            ("added_mass_scale", self.added_mass_scale, False),
        ):
            if dist is None or isinstance(dist, FixedDistribution):
                continue
            if isinstance(dist, UniformDistribution):
                if strict_positive and dist.low <= 0.0:
                    raise ValueError(f"{name} uniform low must be > 0, got {dist.low}")
                if not strict_positive and dist.low < 0.0:
                    raise ValueError(f"{name} uniform low must be >= 0, got {dist.low}")
            elif isinstance(dist, NormalDistribution):
                if strict_positive and (dist.mean <= 0.0 or (dist.clip_low is not None and dist.clip_low <= 0.0)):
                    raise ValueError(f"{name} normal distribution must stay strictly positive")
                if not strict_positive and (dist.mean < 0.0 or (dist.clip_low is not None and dist.clip_low < 0.0)):
                    raise ValueError(f"{name} normal distribution must be non-negative")
        return self


def _clamp_nominal_for_distribution(nominal: float, dist: Distribution) -> float:
    """Keep nominal inside `dist`'s declared support when caller overrides only the distribution."""
    if isinstance(dist, UniformDistribution):
        if dist.low <= nominal <= dist.high:
            return nominal
        return 0.5 * (dist.low + dist.high)
    if isinstance(dist, NormalDistribution):
        val = nominal
        if dist.clip_low is not None and val < dist.clip_low:
            val = dist.mean if dist.clip_low <= dist.mean else dist.clip_low
        if dist.clip_high is not None and val > dist.clip_high:
            val = dist.mean if dist.mean <= dist.clip_high else dist.clip_high
        return val
    return nominal


def _override_assumption_distribution(row: Assumption, dist: Distribution | None) -> Assumption:
    if dist is None:
        return row
    nominal = _clamp_nominal_for_distribution(row.value.value, dist)
    if math.isclose(nominal, row.value.value, rel_tol=1e-15, abs_tol=0.0):
        return row.model_copy(update={"distribution": dist})
    updated_qty = Quantity(
        value=nominal,
        unit=row.value.unit,
        badge=Badge.ESTIMATE if row.value.badge is Badge.CITE else row.value.badge,
        source=_CUSTOM_FLUID_DISTRIBUTION_SRC,
    )
    return row.model_copy(update={"value": updated_qty, "distribution": dist})


def fluid_assumption_rows(
    waters: Sequence[WaterColumn | Any],
    *,
    config: WaterVerdictConfig | None = None,
    distributions: FluidDistributionSpec | None = None,
    liquids_directory: Path | None = None,
) -> tuple[Assumption, ...]:
    """Build V5-provenanced fluid `Assumption` rows for density, drag scale, and added-mass scale.

    Returns `()` when `waters` is empty. When `distributions` is given, any non-`None`
    distribution overrides the corresponding default spread while preserving V5 `Badge`
    and `Source` metadata on both value and distribution.
    """
    base_rows = water_verdict_assumptions(waters, config=config, liquids_directory=liquids_directory)
    if not base_rows or distributions is None:
        return base_rows

    overrides: dict[str, Distribution | None] = {
        FLUID_LIQUID_DENSITY_KEY: distributions.liquid_density,
        FLUID_DRAG_SCALE_KEY: distributions.drag_scale,
        FLUID_ADDED_MASS_SCALE_KEY: distributions.added_mass_scale,
    }
    return tuple(_override_assumption_distribution(row, overrides.get(row.key)) for row in base_rows)


def build_fluid_assumption_table(
    project: Project,
    waters: Sequence[WaterColumn | Any],
    *,
    config: WaterVerdictConfig | None = None,
    distributions: FluidDistributionSpec | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> VerdictAssumptionTable:
    """Compose a `VerdictAssumptionTable` including fluid assumption rows without mutating `project`.

    Precedence:
    1. Explicit `distributions` override on fluid keys (highest priority for FL-05a experiments).
    2. Project-declared rows in `project.assumptions` (never mutated).
    3. Default fluid rows from `water_verdict_assumptions(waters, config=config)`.
    """
    columns = resolve_water_columns(waters, liquids_directory=liquids_directory)
    if distributions is None:
        return build_water_assumption_table(
            project,
            columns,
            config=config,
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )

    body = load_body(project.world.planet, directory=bodies_directory)
    base_table = verdict_assumption_table(project.assumptions, body, project.design)
    fluid_rows = fluid_assumption_rows(
        columns,
        config=config,
        distributions=distributions,
        liquids_directory=liquids_directory,
    )
    if not fluid_rows:
        return base_table

    fluid_by_key = {row.key: row for row in fluid_rows}
    explicit_override_keys = {
        key
        for key, dist in (
            (FLUID_LIQUID_DENSITY_KEY, distributions.liquid_density),
            (FLUID_DRAG_SCALE_KEY, distributions.drag_scale),
            (FLUID_ADDED_MASS_SCALE_KEY, distributions.added_mass_scale),
        )
        if dist is not None
    }

    existing_project = [
        fluid_by_key[a.key] if a.key in explicit_override_keys and a.key in fluid_by_key else a
        for a in base_table.project.assumptions
    ]
    existing_keys = {a.key for a in base_table.planet_rows} | {a.key for a in existing_project}
    extra = tuple(row for row in fluid_rows if row.key not in existing_keys)
    merged_project = AssumptionTable(assumptions=tuple(existing_project) + extra)
    return base_table.model_copy(update={"project": merged_project})


# ---------------------------------------------------------------------------
# Deterministic per-sample fluid assumption sampler (FL-05a)
# ---------------------------------------------------------------------------


class FluidSample(BaseModel):
    """One deterministic Monte Carlo draw of the fluid parameters and full assumption map."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    index: int = Field(ge=0)
    seed: int = Field(ge=0, le=MAX_SEED)
    liquid_density: float | None = Field(default=None, gt=0)
    drag_scale: float = Field(default=1.0, ge=0)
    added_mass_scale: float = Field(default=0.0, ge=0)
    values: dict[str, float]
    stream_seeds: dict[str, int]


class FluidSampleBatch(BaseModel):
    """Batch of `n` deterministic fluid-inclusive assumption draws for one MC seed."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    seed: int = Field(ge=0, le=MAX_SEED)
    n_samples: int = Field(ge=1)
    assumptions_hash: str
    fluid_keys: tuple[str, ...]
    random_fluid_keys: tuple[str, ...]
    fixed_fluid_keys: tuple[str, ...]
    samples: tuple[FluidSample, ...]
    by_key: dict[str, tuple[float, ...]]


class FluidAssumptionSampler:
    """Deterministic sampler linking `AssumptionTable` / `VerdictAssumptionTable` to fluid MC runs.

    Every assumption row draws from its own independent NumPy `default_rng` stream seeded by
    `derive_seed(seed, "assumption", key)` — matching `kinetra_judge.mc.sample_assumptions`
    bit-for-bit so adding/removing another row never shifts a fluid parameter's sequence and
    common random numbers (CRN) hold across OAT sensitivity runs.
    """

    def __init__(
        self,
        table: VerdictAssumptionTable | AssumptionTable | Sequence[Assumption],
        *,
        added_mass_enabled: bool = True,
    ) -> None:
        if isinstance(table, VerdictAssumptionTable):
            self._verdict_table: VerdictAssumptionTable | None = table
            self._rows: tuple[Assumption, ...] = table.rows
        elif isinstance(table, AssumptionTable):
            self._verdict_table = None
            self._rows = table.assumptions
        else:
            self._verdict_table = None
            self._rows = tuple(table)

        self._by_key: dict[str, Assumption] = {r.key: r for r in self._rows}
        if len(self._by_key) != len(self._rows):
            raise ValueError("duplicate assumption key in FluidAssumptionSampler")
        self._added_mass_enabled = added_mass_enabled

    @classmethod
    def from_project(
        cls,
        project: Project,
        waters: Sequence[WaterColumn | Any],
        *,
        config: WaterVerdictConfig | None = None,
        distributions: FluidDistributionSpec | None = None,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> "FluidAssumptionSampler":
        """Build a sampler directly from a `Project`, `waters`, and optional fluid spread config."""
        cfg = config or WaterVerdictConfig()
        table = build_fluid_assumption_table(
            project,
            waters,
            config=cfg,
            distributions=distributions,
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )
        return cls(table, added_mass_enabled=cfg.added_mass_enabled)

    @property
    def rows(self) -> tuple[Assumption, ...]:
        return self._rows

    @property
    def verdict_table(self) -> VerdictAssumptionTable | None:
        return self._verdict_table

    @property
    def fluid_rows(self) -> tuple[Assumption, ...]:
        return tuple(r for r in self._rows if r.key in FLUID_ASSUMPTION_KEYS)

    @property
    def fluid_keys(self) -> tuple[str, ...]:
        return tuple(r.key for r in self.fluid_rows)

    @property
    def random_fluid_keys(self) -> tuple[str, ...]:
        return tuple(r.key for r in self.fluid_rows if is_random(r))

    @property
    def fixed_fluid_keys(self) -> tuple[str, ...]:
        return tuple(r.key for r in self.fluid_rows if not is_random(r))

    @property
    def applied_fluid_keys(self) -> frozenset[str]:
        keys: set[str] = set()
        if FLUID_LIQUID_DENSITY_KEY in self._by_key:
            keys.add(FLUID_LIQUID_DENSITY_KEY)
        if FLUID_DRAG_SCALE_KEY in self._by_key:
            keys.add(FLUID_DRAG_SCALE_KEY)
        if self._added_mass_enabled and FLUID_ADDED_MASS_SCALE_KEY in self._by_key:
            keys.add(FLUID_ADDED_MASS_SCALE_KEY)
        return frozenset(keys)

    def stream_seed(self, seed: int, key: str) -> int:
        """Return the exact deterministic 32-bit stream seed for `key` under `seed`."""
        if not 0 <= seed <= MAX_SEED:
            raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")
        if key not in self._by_key:
            raise KeyError(f"unknown assumption key {key!r}")
        return derive_seed(seed, "assumption", key)

    def sample_key(self, key: str, *, n: int, seed: int) -> tuple[float, ...]:
        """Draw `n` deterministic samples for a single assumption key."""
        if n < 1:
            raise ValueError(f"n must be at least 1, got {n}")
        if not 0 <= seed <= MAX_SEED:
            raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")
        if key not in self._by_key:
            raise KeyError(f"unknown assumption key {key!r}")
        return sample_assumption(self._by_key[key], n, seed)

    def sample_batch(self, *, n: int, seed: int) -> FluidSampleBatch:
        """Draw `n` joint samples across all rows with deterministic per-key RNG streams."""
        if n < 1:
            raise ValueError(f"n must be at least 1, got {n}")
        if not 0 <= seed <= MAX_SEED:
            raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")

        by_key = sample_assumptions(self._rows, n, seed)
        stream_seeds = {r.key: derive_seed(seed, "assumption", r.key) for r in self._rows}
        samples: list[FluidSample] = []
        for idx in range(n):
            row_values = {k: v[idx] for k, v in by_key.items()}
            rho = row_values.get(FLUID_LIQUID_DENSITY_KEY)
            drag = row_values.get(FLUID_DRAG_SCALE_KEY, 1.0)
            am = row_values.get(FLUID_ADDED_MASS_SCALE_KEY, 1.0 if self._added_mass_enabled else 0.0)
            if rho is not None and rho <= 0.0:
                raise ValueError(f"sample {idx}: sampled fluid_liquid_density must be > 0, got {rho}")
            if drag < 0.0:
                raise ValueError(f"sample {idx}: sampled fluid_drag_scale must be >= 0, got {drag}")
            if am < 0.0:
                raise ValueError(f"sample {idx}: sampled fluid_added_mass_scale must be >= 0, got {am}")
            samples.append(
                FluidSample(
                    index=idx,
                    seed=seed,
                    liquid_density=rho,
                    drag_scale=drag,
                    added_mass_scale=am if self._added_mass_enabled else 0.0,
                    values=row_values,
                    stream_seeds=stream_seeds,
                )
            )

        table_hash = (
            assumptions_hash(self._verdict_table)
            if self._verdict_table is not None
            else f"rows:{len(self._rows)}:{','.join(r.key for r in self._rows)}"
        )
        return FluidSampleBatch(
            seed=seed,
            n_samples=n,
            assumptions_hash=table_hash,
            fluid_keys=self.fluid_keys,
            random_fluid_keys=self.random_fluid_keys,
            fixed_fluid_keys=self.fixed_fluid_keys,
            samples=tuple(samples),
            by_key=by_key,
        )

    def pinned_table(self, key: str, quantile: float) -> tuple[float, VerdictAssumptionTable]:
        """Return `(quantile_value, pinned_table)` for J-03 OAT counterfactual evaluation."""
        if self._verdict_table is None:
            raise ValueError("pinned_table requires a VerdictAssumptionTable")
        row = self._verdict_table.row(key)
        val = _quantile(row, quantile)
        return val, _pinned_table(self._verdict_table, key, quantile, val)


# ---------------------------------------------------------------------------
# Sensitivity plan & ranking summary (FL-05a)
# ---------------------------------------------------------------------------


class FluidSensitivityStep(BaseModel):
    """One planned OAT quantile pin for an applied random assumption."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    assumption_key: str
    label: str
    unit: str
    is_fluid: bool
    q05_value: float
    q95_value: float
    value_badge: Badge
    distribution_badge: Badge
    pinned_low_hash: str
    pinned_high_hash: str


class FluidSensitivityPlan(BaseModel):
    """Deterministic OAT q05/q95 counterfactual plan covering fluid + non-fluid assumptions.

    Plans the exact `(assumption_key, q05, q95)` counterfactuals to run under common random
    numbers (same `seed` and `n_samples`), while keeping fixed and unapplied rows separate.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    seed: int = Field(ge=0, le=MAX_SEED)
    n_samples: int = Field(ge=1)
    baseline_assumptions_hash: str
    quantiles: tuple[float, float] = FLUID_SENSITIVITY_QUANTILES
    steps: tuple[FluidSensitivityStep, ...]
    fluid_keys: tuple[str, ...]
    non_fluid_keys: tuple[str, ...]
    fixed_keys: tuple[str, ...]
    not_applied_keys: tuple[str, ...]
    total_verdict_runs: int = Field(ge=1)
    total_sample_simulations: int = Field(ge=1)

    @classmethod
    def from_table(
        cls,
        table: VerdictAssumptionTable,
        *,
        seed: int,
        n_samples: int,
        applied_keys: Sequence[str] | frozenset[str] | set[str] | None = None,
    ) -> "FluidSensitivityPlan":
        """Build an OAT counterfactual plan from a `VerdictAssumptionTable`.

        If `applied_keys` is provided, only random rows present in `applied_keys` are scheduled
        for perturbation; remaining random rows are listed in `not_applied_keys`. If omitted,
        every random row in `table` is scheduled.
        """
        if n_samples < 1:
            raise ValueError(f"n_samples must be at least 1, got {n_samples}")
        if not 0 <= seed <= MAX_SEED:
            raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")

        applied_set = None if applied_keys is None else set(applied_keys)
        steps: list[FluidSensitivityStep] = []
        fluid_keys: list[str] = []
        non_fluid_keys: list[str] = []
        fixed_keys: list[str] = []
        not_applied_keys: list[str] = []

        for row in table.rows:
            if not is_random(row):
                fixed_keys.append(row.key)
                continue
            if applied_set is not None and row.key not in applied_set:
                not_applied_keys.append(row.key)
                continue
            q05 = _quantile(row, FLUID_SENSITIVITY_QUANTILES[0])
            q95 = _quantile(row, FLUID_SENSITIVITY_QUANTILES[1])
            low_tbl = _pinned_table(table, row.key, FLUID_SENSITIVITY_QUANTILES[0], q05)
            high_tbl = _pinned_table(table, row.key, FLUID_SENSITIVITY_QUANTILES[1], q95)
            is_fluid = row.key in FLUID_ASSUMPTION_KEYS
            if is_fluid:
                fluid_keys.append(row.key)
            else:
                non_fluid_keys.append(row.key)
            dist = row.distribution
            assert isinstance(dist, (UniformDistribution, NormalDistribution))
            steps.append(
                FluidSensitivityStep(
                    assumption_key=row.key,
                    label=row.label,
                    unit=row.value.unit.value,
                    is_fluid=is_fluid,
                    q05_value=q05,
                    q95_value=q95,
                    value_badge=row.value.badge,
                    distribution_badge=dist.badge,
                    pinned_low_hash=assumptions_hash(low_tbl),
                    pinned_high_hash=assumptions_hash(high_tbl),
                )
            )

        total_runs = 1 + 2 * len(steps)
        return cls(
            seed=seed,
            n_samples=n_samples,
            baseline_assumptions_hash=assumptions_hash(table),
            steps=tuple(steps),
            fluid_keys=tuple(fluid_keys),
            non_fluid_keys=tuple(non_fluid_keys),
            fixed_keys=tuple(fixed_keys),
            not_applied_keys=tuple(not_applied_keys),
            total_verdict_runs=total_runs,
            total_sample_simulations=total_runs * n_samples,
        )


class FluidSensitivityRankEntry(BaseModel):
    """Ranked view of one sensitivity row annotated with fluid/non-fluid classification."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    rank: int = Field(ge=1)
    assumption_key: str
    label: str
    unit: str
    is_fluid: bool
    q05_value: float
    q95_value: float
    p_at_q05: float | None
    p_at_q95: float | None
    effect: float | None
    abs_effect: float | None
    flips_verdict: bool | None


class FluidSensitivityResult(BaseModel):
    """Complete FL-05a sensitivity result pairing `FluidSensitivityPlan`, real MuJoCo OAT report, and fluid rankings."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    plan: FluidSensitivityPlan
    report: WaterSensitivityReport
    ranking: tuple[FluidSensitivityRankEntry, ...]
    fluid_ranking: tuple[FluidSensitivityRankEntry, ...]
    dominant_fluid_assumption: str | None
    any_fluid_flips_verdict: bool
    out_of_scope: tuple[str, ...] = FLUID_SAMPLER_OUT_OF_SCOPE
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _consistent_ranking(self) -> "FluidSensitivityResult":
        sens: SensitivityReport = self.report.sensitivity
        if tuple(r.assumption_key for r in self.ranking) != tuple(r.assumption_key for r in sens.rows):
            raise ValueError("ranking keys must match report.sensitivity.rows in exact rank order")
        expected_fluid = tuple(r for r in self.ranking if r.is_fluid)
        if self.fluid_ranking != expected_fluid:
            raise ValueError("fluid_ranking must be the fluid subset of ranking in rank order")
        return self


def extract_fluid_ranking(report: SensitivityReport | WaterSensitivityReport) -> tuple[FluidSensitivityRankEntry, ...]:
    """Build annotated rank entries (preserving exact J-03 rank numbers) from a sensitivity report."""
    sens = report.sensitivity if isinstance(report, WaterSensitivityReport) else report
    entries: list[FluidSensitivityRankEntry] = []
    for row in sens.rows:
        entries.append(
            FluidSensitivityRankEntry(
                rank=row.rank,
                assumption_key=row.assumption_key,
                label=row.label,
                unit=row.unit,
                is_fluid=row.assumption_key in FLUID_ASSUMPTION_KEYS,
                q05_value=row.low.value,
                q95_value=row.high.value,
                p_at_q05=row.low.p_success,
                p_at_q95=row.high.p_success,
                effect=row.effect,
                abs_effect=None if row.effect is None else abs(row.effect),
                flips_verdict=row.flips_verdict,
            )
        )
    return tuple(entries)


# ---------------------------------------------------------------------------
# End-to-end FL-05a runners (real MuJoCo MC verdicts + OAT sensitivity)
# ---------------------------------------------------------------------------


def _project_with_fluid_overrides(
    project: Project,
    waters: Sequence[WaterColumn],
    *,
    config: WaterVerdictConfig,
    distributions: FluidDistributionSpec | None,
    liquids_directory: Path | None,
) -> Project:
    """Return a copy of `project` carrying explicit `distributions` overrides for `run_water_*` without mutating input."""
    if distributions is None:
        return project
    fluid_rows = fluid_assumption_rows(
        waters,
        config=config,
        distributions=distributions,
        liquids_directory=liquids_directory,
    )
    if not fluid_rows:
        return project
    by_key = {row.key: row for row in fluid_rows}
    override_keys = {
        key
        for key, dist in (
            (FLUID_LIQUID_DENSITY_KEY, distributions.liquid_density),
            (FLUID_DRAG_SCALE_KEY, distributions.drag_scale),
            (FLUID_ADDED_MASS_SCALE_KEY, distributions.added_mass_scale),
        )
        if dist is not None and key in by_key
    }
    if not override_keys:
        return project
    kept = [a for a in project.assumptions.assumptions if a.key not in override_keys]
    added = [by_key[k] for k in FLUID_ASSUMPTION_ORDER if k in override_keys]
    new_assumptions = AssumptionTable(assumptions=tuple(kept) + tuple(added))
    return project.model_copy(update={"assumptions": new_assumptions})


def run_fluid_monte_carlo(
    project: Project,
    goal: Goal,
    waters: Sequence[WaterColumn | Any],
    *,
    n: int,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int,
    config: WaterVerdictConfig | None = None,
    distributions: FluidDistributionSpec | None = None,
    cache: PartCache | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> WaterVerdictReport:
    """Run a real MuJoCo Monte Carlo verdict over fluid + planet + project assumption distributions (FL-05a).

    Supports both spread-based `WaterVerdictConfig` and explicit `FluidDistributionSpec`
    (e.g. uniform or clipped normal distributions on liquid density, drag scale, added-mass scale).
    Never mutates `project`.
    """
    cfg = config or WaterVerdictConfig()
    columns = resolve_water_columns(waters, liquids_directory=liquids_directory)
    run_project = _project_with_fluid_overrides(
        project,
        columns,
        config=cfg,
        distributions=distributions,
        liquids_directory=liquids_directory,
    )
    return run_water_verdict(
        run_project,
        goal,
        columns,
        n=n,
        seed=seed,
        duration_s=duration_s,
        project_id=project_id,
        revision=revision,
        config=cfg,
        cache=cache,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )


def run_fluid_sensitivity(
    project: Project,
    goal: Goal,
    waters: Sequence[WaterColumn | Any],
    *,
    n: int,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int,
    config: WaterVerdictConfig | None = None,
    distributions: FluidDistributionSpec | None = None,
    cache: PartCache | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> FluidSensitivityResult:
    """Plan and execute real MuJoCo OAT q05/q95 sensitivity analysis over fluid + non-fluid assumptions (FL-05a).

    Returns a `FluidSensitivityResult` with:
    - `plan`: the `FluidSensitivityPlan` matching the baseline's sampled rows and CRN seed.
    - `report`: the underlying `WaterSensitivityReport` (`SensitivityReport` + L0 hydrostatics).
    - `ranking`: all ranked rows (fluid + planet + bound project rows) in `|effect|` descending order.
    - `fluid_ranking`: fluid assumptions extracted in exact global rank order.
    - `dominant_fluid_assumption`: highest-ranked fluid assumption with non-zero measured effect (or `None`).
    """
    cfg = config or WaterVerdictConfig()
    columns = resolve_water_columns(waters, liquids_directory=liquids_directory)
    run_project = _project_with_fluid_overrides(
        project,
        columns,
        config=cfg,
        distributions=distributions,
        liquids_directory=liquids_directory,
    )
    table = build_fluid_assumption_table(
        project,
        columns,
        config=cfg,
        distributions=distributions,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )
    report = run_water_sensitivity(
        run_project,
        goal,
        columns,
        n=n,
        seed=seed,
        duration_s=duration_s,
        project_id=project_id,
        revision=revision,
        config=cfg,
        cache=cache,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )
    plan = FluidSensitivityPlan.from_table(
        table,
        seed=seed,
        n_samples=n,
        applied_keys=report.sensitivity.baseline.sampled,
    )
    ranking = extract_fluid_ranking(report)
    fluid_ranking = tuple(entry for entry in ranking if entry.is_fluid)
    dominant_fluid = next(
        (entry.assumption_key for entry in fluid_ranking if entry.effect is not None and entry.effect != 0.0),
        fluid_ranking[0].assumption_key if fluid_ranking else None,
    )
    any_fluid_flips = any(entry.flips_verdict is True for entry in fluid_ranking)
    labels = tuple(
        dict.fromkeys(
            list(report.sensitivity.labels)
            + list(fluid_model_labels(columns, added_mass_enabled=cfg.added_mass_enabled))
            + ([WATER_FLUID_APPROXIMATION_LABEL, WATER_OUT_OF_MODEL_LABEL] if columns else [])
        )
    )
    return FluidSensitivityResult(
        plan=plan,
        report=report,
        ranking=ranking,
        fluid_ranking=fluid_ranking,
        dominant_fluid_assumption=dominant_fluid,
        any_fluid_flips_verdict=any_fluid_flips,
        out_of_scope=FLUID_SAMPLER_OUT_OF_SCOPE if columns else (),
        labels=labels,
    )


__all__ = [
    "FLUID_ADDED_MASS_SCALE_KEY",
    "FLUID_ASSUMPTION_KEYS",
    "FLUID_ASSUMPTION_ORDER",
    "FLUID_DRAG_SCALE_KEY",
    "FLUID_LIQUID_DENSITY_KEY",
    "FLUID_SAMPLER_OUT_OF_SCOPE",
    "FLUID_SENSITIVITY_QUANTILES",
    "FluidAssumptionSampler",
    "FluidDistributionSpec",
    "FluidSample",
    "FluidSampleBatch",
    "FluidSensitivityPlan",
    "FluidSensitivityRankEntry",
    "FluidSensitivityResult",
    "FluidSensitivityStep",
    "build_fluid_assumption_table",
    "extract_fluid_ranking",
    "fluid_assumption_rows",
    "run_fluid_monte_carlo",
    "run_fluid_sensitivity",
]
