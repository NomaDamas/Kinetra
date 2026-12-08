"""Offline particle/grid fluid runner architecture (FL-06, #305).

Implements the isolated offline fluid research runner designed in
`docs/research/fluid/offline-fluid-research.md` (T-06, #260):

- **Strict honesty boundary (V1 / FL-07):** every run produces an `OfflineFluidResult`
  in the separate research track (`R-FL-0` / `R-FL-1` / `R-FL-2`), never in the L0–L3
  verdict ladder. `is_verdict` is structurally fixed to `False`, `verdict` is `None`,
  `p_success` does not exist, and `banner_ko` is enforced verbatim as
  `"연구 실행(유체): 판정이 아닙니다"`.
- **Clean provenance & constant injection (V5):** planet gravity is always loaded via
  `kinetra_core.load_body` and liquid density/viscosity via `kinetra_core.load_liquid`
  (or explicit user-declared values with a non-placeholder source). Non-natural surface
  liquids on Mars or the Moon automatically carry the planetary availability warning.
- **Resource guard & hard caps (P0-09):** every run passes `tools/dev/resource_guard.py`
  (`--profile heavy` by default) before execution and enforces particle count, physical
  duration, timeout, and artifact disk budgets.
- **Pluggable isolated backends:**
  - `SubprocessFluidBackend`: process-isolated worker boundary (JSON file I/O, timeout,
    artifact budget enforcement, temporary raw-particle cleanup) suitable for Genesis
    World (Apache-2.0) or SPlisHSPlasH CLI (MIT). Explicitly refuses policy-excluded
    engines (`openfoam`, `fluidx3d`).
  - `ReferenceShallowWaterBackend`: deterministic, pure-NumPy 1D conservative
    finite-volume Saint-Venant (Rusanov flux) reference backend for offline CI and
    regression testing without heavy GPU dependencies.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Final, Literal, Protocol, runtime_checkable

import numpy as np

from kinetra_core import (
    LIQUID_IDS,
    Project,
    has_natural_surface_liquid,
    load_body,
    load_liquid,
)

from .buoyancy import WaterColumn

# ---------------------------------------------------------------------------
# Honest research-track constants & policy guards (V1, V5, T-06 §6 & §7.3)
# ---------------------------------------------------------------------------

FluidResearchGrade = Literal["R-FL-0", "R-FL-1", "R-FL-2"]
FluidSolverMethod = Literal["DFSPH", "MPM", "WCSPH", "SHALLOW_WATER_1D_REF"]
CouplingMode = Literal["none", "one_way_kinematic", "two_way_internal"]
ComputePrecision = Literal["float32", "float64"]
ResourceGuardVerdict = Literal["pass", "warn", "block", "error", "skipped"]

OFFLINE_FLUID_BANNER_KO: Final[str] = "연구 실행(유체): 판정이 아닙니다"
OFFLINE_FLUID_GRADE_LABELS: Final[dict[FluidResearchGrade, str]] = {
    "R-FL-0": "연구 실행(유체 · 미검증 해상도): 판정이 아닙니다",
    "R-FL-1": "연구 실행(유체 · 해상도 수렴 확인): 판정이 아닙니다",
    "R-FL-2": "연구 실행(유체 · 공개 사례 대조 완료): 판정이 아닙니다",
}
OFFLINE_FLUID_OUT_OF_SCOPE: Final[str] = (
    "완전 CFD 아님 · 난류 경계층/공동/조파저항/실물 검증 미포함"
)
OFFLINE_FLUID_CONVERGENCE_UNCHECKED_KO: Final[str] = "해상도 수렴 미확인"
OFFLINE_FLUID_BENCHMARK_NONE_KO: Final[str] = "공개 사례 대조 없음"

OFFLINE_FLUID_EXCLUDED_ENGINES: Final[frozenset[str]] = frozenset(
    {"openfoam", "fluidx3d"}
)
"""Engines explicitly excluded by studio-plan §15.2 / #305 (GPL full CFD, non-commercial)."""

DEFAULT_MAX_PARTICLES: Final[int] = 200_000
DEFAULT_MAX_DURATION_S: Final[float] = 5.0
DEFAULT_TIMEOUT_CPU_S: Final[float] = 600.0
DEFAULT_TIMEOUT_GPU_S: Final[float] = 300.0
DEFAULT_MAX_ARTIFACT_MIB: Final[float] = 200.0
DEFAULT_RESOURCE_GUARD_PROFILE: Final[str] = "heavy"

RESOURCE_GUARD_BLOCK_EXIT_CODE: Final[int] = 2
RESOURCE_GUARD_ERROR_EXIT_CODE: Final[int] = 3

_MIB_BYTES: Final[int] = 2**20
_DRY_DEPTH_EPS: Final[float] = 1e-9
_WAVE_FRONT_EPS: Final[float] = 1e-4
_CFL_NUMBER: Final[float] = 0.45
_MIN_SHALLOW_WATER_CELLS: Final[int] = 8
_REPO_ROOT: Final[Path] = Path(__file__).resolve().parents[5]
_DEFAULT_GUARD_SCRIPT: Final[Path] = _REPO_ROOT / "tools" / "dev" / "resource_guard.py"

_PLACEHOLDER_SOURCES: Final[frozenset[str]] = frozenset(
    {"", "tbd", "todo", "n/a", "na", "none", "null", "unknown", "없음", "출처 없음", "미정"}
)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class OfflineFluidError(RuntimeError):
    """Base error for offline fluid execution failures."""


class FluidBudgetExceededError(OfflineFluidError):
    """Raised when a job or backend output violates safety caps or engine policy."""


class ResourceGuardBlockedError(OfflineFluidError):
    """Raised when `tools/dev/resource_guard.py` blocks or fails measurement."""

    def __init__(self, report: ResourceGuardReport, message: str | None = None) -> None:
        self.report = report
        self.exit_code = report.exit_code
        self.verdict = report.verdict
        detail = message or (
            f"resource guard prevented offline fluid run: profile={report.profile!r}, "
            f"verdict={report.verdict!r}, exit_code={report.exit_code} ({report.detail})"
        )
        super().__init__(detail)


class FluidBackendError(OfflineFluidError):
    """Raised when an offline fluid backend fails or emits malformed output."""


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _require_positive_finite(value: float, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a real number, got {value!r}")
    out = float(value)
    if not (math.isfinite(out) and out > 0.0):
        raise ValueError(f"{name} must be finite and > 0, got {value!r}")
    return out


def _require_finite(value: float, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a real number, got {value!r}")
    out = float(value)
    if not math.isfinite(out):
        raise ValueError(f"{name} must be finite, got {value!r}")
    return out


def _require_non_negative_finite(value: float, name: str) -> float:
    out = _require_finite(value, name)
    if out < 0.0:
        raise ValueError(f"{name} must be >= 0, got {value!r}")
    return out


def _validate_engine_name(name: str) -> str:
    cleaned = name.strip()
    if not cleaned:
        raise ValueError("engine name must not be blank")
    lowered = cleaned.lower().replace("-", "").replace("_", "")
    if lowered in OFFLINE_FLUID_EXCLUDED_ENGINES:
        raise FluidBudgetExceededError(
            f"engine {cleaned!r} is explicitly excluded by studio-plan §15.2 / #305 "
            f"(excluded: {', '.join(sorted(OFFLINE_FLUID_EXCLUDED_ENGINES))})"
        )
    return cleaned


def _platform_tag(device: str) -> str:
    sys_name = platform.system().lower() or "unknown"
    arch = platform.machine().lower() or "unknown"
    py_ver = f"py{sys.version_info.major}.{sys.version_info.minor}"
    dev = device.strip().lower() or "cpu"
    return f"{sys_name}-{arch}-{py_ver}-{dev}"


# ---------------------------------------------------------------------------
# Physical property injection (V5: load_body + load_liquid, zero literals)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FluidPhysicalProperties:
    """Resolved planet gravity and liquid properties injected into an offline fluid run."""

    planet_id: str
    gravity_m_s2: float
    gravity_badge: str
    gravity_source_ref: str
    liquid_id: str
    density_kg_m3: float
    density_badge: str
    density_source_ref: str
    dynamic_viscosity_pa_s: float
    viscosity_badge: str
    viscosity_source_ref: str
    is_natural_surface_liquid: bool
    planetary_liquid_warning: str | None = None

    def __post_init__(self) -> None:
        if not self.planet_id.strip():
            raise ValueError("planet_id must not be blank")
        if not self.liquid_id.strip():
            raise ValueError("liquid_id must not be blank")
        _require_positive_finite(self.gravity_m_s2, "gravity_m_s2")
        _require_positive_finite(self.density_kg_m3, "density_kg_m3")
        _require_positive_finite(self.dynamic_viscosity_pa_s, "dynamic_viscosity_pa_s")
        if not self.is_natural_surface_liquid and not self.planetary_liquid_warning:
            raise ValueError(
                "non-natural planetary surface liquid must carry planetary_liquid_warning"
            )

    @property
    def kinematic_viscosity_m2_s(self) -> float:
        return self.dynamic_viscosity_pa_s / self.density_kg_m3

    def to_dict(self) -> dict[str, Any]:
        return {
            "planet_id": self.planet_id,
            "gravity_m_s2": self.gravity_m_s2,
            "gravity_badge": self.gravity_badge,
            "gravity_source_ref": self.gravity_source_ref,
            "liquid_id": self.liquid_id,
            "density_kg_m3": self.density_kg_m3,
            "density_badge": self.density_badge,
            "density_source_ref": self.density_source_ref,
            "dynamic_viscosity_pa_s": self.dynamic_viscosity_pa_s,
            "viscosity_badge": self.viscosity_badge,
            "viscosity_source_ref": self.viscosity_source_ref,
            "is_natural_surface_liquid": self.is_natural_surface_liquid,
            "planetary_liquid_warning": self.planetary_liquid_warning,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> FluidPhysicalProperties:
        return cls(
            planet_id=str(data["planet_id"]),
            gravity_m_s2=float(data["gravity_m_s2"]),
            gravity_badge=str(data["gravity_badge"]),
            gravity_source_ref=str(data["gravity_source_ref"]),
            liquid_id=str(data["liquid_id"]),
            density_kg_m3=float(data["density_kg_m3"]),
            density_badge=str(data["density_badge"]),
            density_source_ref=str(data["density_source_ref"]),
            dynamic_viscosity_pa_s=float(data["dynamic_viscosity_pa_s"]),
            viscosity_badge=str(data["viscosity_badge"]),
            viscosity_source_ref=str(data["viscosity_source_ref"]),
            is_natural_surface_liquid=bool(data["is_natural_surface_liquid"]),
            planetary_liquid_warning=(
                None
                if data.get("planetary_liquid_warning") is None
                else str(data["planetary_liquid_warning"])
            ),
        )


def resolve_fluid_properties(
    planet_id: str,
    liquid_id: str,
    *,
    declared_density_kg_m3: float | None = None,
    declared_viscosity_pa_s: float | None = None,
    declared_source_ref: str | None = None,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> FluidPhysicalProperties:
    """Load planet gravity via `load_body` and liquid properties via `load_liquid`.

    User-declared liquid overrides (`declared_density_kg_m3` / `declared_viscosity_pa_s`)
    require a real `declared_source_ref` and receive the `"declared"` badge. When the
    selected planet has no natural surface liquid matching `liquid_id` (Mars/Moon), an
    explicit warning quoting `body.surface_liquids.note` is attached.
    """
    body = load_body(planet_id, directory=bodies_dir)
    natural = has_natural_surface_liquid(planet_id, liquid_id, directory=bodies_dir)

    has_override = (
        declared_density_kg_m3 is not None or declared_viscosity_pa_s is not None
    )
    if has_override:
        ref = (declared_source_ref or "").strip()
        if ref.casefold() in _PLACEHOLDER_SOURCES:
            raise ValueError(
                "user-declared liquid properties require a non-placeholder declared_source_ref"
            )
    else:
        ref = ""

    ref_liquid = None
    if (
        declared_density_kg_m3 is None
        or declared_viscosity_pa_s is None
    ):
        if liquid_id not in LIQUID_IDS and liquids_dir is None:
            raise ValueError(
                f"custom liquid {liquid_id!r} requires both declared_density_kg_m3 "
                "and declared_viscosity_pa_s (with declared_source_ref)"
            )
        ref_liquid = load_liquid(liquid_id, directory=liquids_dir)

    if declared_density_kg_m3 is not None:
        density = _require_positive_finite(
            declared_density_kg_m3, "declared_density_kg_m3"
        )
        density_badge = "declared"
        density_ref = ref
    else:
        assert ref_liquid is not None
        density = float(ref_liquid.density.value)
        density_badge = str(ref_liquid.density.badge.value)
        density_ref = ref_liquid.density.source.ref

    if declared_viscosity_pa_s is not None:
        viscosity = _require_positive_finite(
            declared_viscosity_pa_s, "declared_viscosity_pa_s"
        )
        viscosity_badge = "declared"
        viscosity_ref = ref
    else:
        assert ref_liquid is not None
        viscosity = float(ref_liquid.dynamic_viscosity.value)
        viscosity_badge = str(ref_liquid.dynamic_viscosity.badge.value)
        viscosity_ref = ref_liquid.dynamic_viscosity.source.ref

    warning: str | None = None
    if not natural:
        warning = (
            f"사용자 선언 액체 환경 ({body.id}): {body.surface_liquids.note} "
            f"(요청 액체: {liquid_id})"
        )

    return FluidPhysicalProperties(
        planet_id=body.id,
        gravity_m_s2=float(body.gravity.value),
        gravity_badge=str(body.gravity.badge.value),
        gravity_source_ref=body.gravity.source.ref,
        liquid_id=liquid_id,
        density_kg_m3=density,
        density_badge=density_badge,
        density_source_ref=density_ref,
        dynamic_viscosity_pa_s=viscosity,
        viscosity_badge=viscosity_badge,
        viscosity_source_ref=viscosity_ref,
        is_natural_surface_liquid=natural,
        planetary_liquid_warning=warning,
    )


# ---------------------------------------------------------------------------
# Resource guard & hard budget caps (P0-09 / T-06 §7.3)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FluidBudget:
    """Hard safety caps and resource-guard policy for an offline fluid job."""

    max_particles: int = DEFAULT_MAX_PARTICLES
    max_duration_s: float = DEFAULT_MAX_DURATION_S
    timeout_s: float = DEFAULT_TIMEOUT_CPU_S
    max_artifact_mib: float = DEFAULT_MAX_ARTIFACT_MIB
    resource_guard_profile: str = DEFAULT_RESOURCE_GUARD_PROFILE
    enforce_resource_guard: bool = True
    cleanup_temp_particles: bool = True

    def __post_init__(self) -> None:
        if isinstance(self.max_particles, bool) or self.max_particles <= 0:
            raise ValueError(f"max_particles must be positive int, got {self.max_particles!r}")
        _require_positive_finite(self.max_duration_s, "max_duration_s")
        _require_positive_finite(self.timeout_s, "timeout_s")
        _require_positive_finite(self.max_artifact_mib, "max_artifact_mib")
        if not self.resource_guard_profile.strip():
            raise ValueError("resource_guard_profile must not be blank")

    @property
    def max_artifact_bytes(self) -> int:
        return int(self.max_artifact_mib * _MIB_BYTES)

    def to_dict(self) -> dict[str, Any]:
        return {
            "max_particles": self.max_particles,
            "max_duration_s": self.max_duration_s,
            "timeout_s": self.timeout_s,
            "max_artifact_mib": self.max_artifact_mib,
            "resource_guard_profile": self.resource_guard_profile,
            "enforce_resource_guard": self.enforce_resource_guard,
            "cleanup_temp_particles": self.cleanup_temp_particles,
        }


@dataclass(frozen=True)
class ResourceGuardReport:
    """Structured result of running `tools/dev/resource_guard.py`."""

    profile: str
    verdict: ResourceGuardVerdict
    exit_code: int
    ssd_free_gib: float | None = None
    swap_used_pct: float | None = None
    memory_pressure: str | None = None
    badge: str = "기본값"
    warnings: tuple[str, ...] = ()
    detail: str = ""

    @property
    def passed(self) -> bool:
        return self.verdict in ("pass", "warn", "skipped") and self.exit_code == 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "profile": self.profile,
            "verdict": self.verdict,
            "exit_code": self.exit_code,
            "ssd_free_gib": self.ssd_free_gib,
            "swap_used_pct": self.swap_used_pct,
            "memory_pressure": self.memory_pressure,
            "badge": self.badge,
            "warnings": list(self.warnings),
            "detail": self.detail,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> ResourceGuardReport:
        return cls(
            profile=str(data["profile"]),
            verdict=data["verdict"],
            exit_code=int(data["exit_code"]),
            ssd_free_gib=(
                None if data.get("ssd_free_gib") is None else float(data["ssd_free_gib"])
            ),
            swap_used_pct=(
                None if data.get("swap_used_pct") is None else float(data["swap_used_pct"])
            ),
            memory_pressure=(
                None
                if data.get("memory_pressure") is None
                else str(data["memory_pressure"])
            ),
            badge=str(data.get("badge", "기본값")),
            warnings=tuple(str(w) for w in data.get("warnings", ())),
            detail=str(data.get("detail", "")),
        )


ResourceGuardChecker = Callable[[str, Path | None], ResourceGuardReport]


def run_resource_guard(
    profile: str = DEFAULT_RESOURCE_GUARD_PROFILE,
    check_path: Path | None = None,
    *,
    guard_script: Path | None = None,
    config_path: Path | None = None,
    timeout_s: float = 20.0,
) -> ResourceGuardReport:
    """Invoke `tools/dev/resource_guard.py --profile <profile> --json` and parse the report."""
    script = guard_script or _DEFAULT_GUARD_SCRIPT
    if not script.is_file():
        return ResourceGuardReport(
            profile=profile,
            verdict="error",
            exit_code=RESOURCE_GUARD_ERROR_EXIT_CODE,
            detail=f"resource guard script not found: {script}",
        )

    cmd = [sys.executable, str(script), "--profile", profile, "--json"]
    if check_path is not None:
        cmd.extend(["--path", str(check_path)])
    if config_path is not None:
        cmd.extend(["--config", str(config_path)])

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return ResourceGuardReport(
            profile=profile,
            verdict="error",
            exit_code=RESOURCE_GUARD_ERROR_EXIT_CODE,
            detail=f"failed to run resource guard: {exc}",
        )

    stdout = proc.stdout.strip()
    stderr = proc.stderr.strip()
    if not stdout:
        return ResourceGuardReport(
            profile=profile,
            verdict="error",
            exit_code=proc.returncode or RESOURCE_GUARD_ERROR_EXIT_CODE,
            detail=stderr or "resource guard produced empty output",
        )

    try:
        payload = json.loads(stdout)
    except json.JSONDecodeError as exc:
        return ResourceGuardReport(
            profile=profile,
            verdict="error",
            exit_code=proc.returncode or RESOURCE_GUARD_ERROR_EXIT_CODE,
            detail=f"invalid resource guard JSON: {exc}; stderr={stderr}",
        )

    measurements = payload.get("measurements") or {}
    rows = payload.get("rows") or []
    warnings = tuple(
        f"{r.get('item')}: {r.get('value')} ({r.get('rule')})"
        for r in rows
        if r.get("status") == "warn"
    )
    raw_verdict = str(payload.get("verdict", "error"))
    verdict: ResourceGuardVerdict
    if raw_verdict in ("pass", "warn", "block"):
        verdict = raw_verdict  # type: ignore[assignment]
    else:
        verdict = "error"

    blocked_items = [
        f"{r.get('item')}: {r.get('value')} ({r.get('rule')})"
        for r in rows
        if r.get("status") == "block"
    ]
    detail = "; ".join(blocked_items) if blocked_items else (stderr or f"verdict={verdict}")

    return ResourceGuardReport(
        profile=str(payload.get("profile", profile)),
        verdict=verdict,
        exit_code=int(proc.returncode),
        ssd_free_gib=(
            None
            if measurements.get("ssd_free_gib") is None
            else float(measurements["ssd_free_gib"])
        ),
        swap_used_pct=(
            None
            if measurements.get("swap_used_pct") is None
            else float(measurements["swap_used_pct"])
        ),
        memory_pressure=(
            None
            if measurements.get("memory_pressure") is None
            else str(measurements["memory_pressure"])
        ),
        badge=str(payload.get("badge", "기본값")),
        warnings=warnings,
        detail=detail,
    )


# ---------------------------------------------------------------------------
# Job & domain specification
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FluidDomain:
    """Axis-aligned fluid tank / basin domain for an offline simulation [m]."""

    length_m: float
    width_m: float
    height_m: float
    origin: tuple[float, float, float] = (0.0, 0.0, 0.0)
    initial_water_length_m: float | None = None
    initial_water_depth_m: float | None = None
    bed_elevation_m: float = 0.0

    def __post_init__(self) -> None:
        _require_positive_finite(self.length_m, "length_m")
        _require_positive_finite(self.width_m, "width_m")
        _require_positive_finite(self.height_m, "height_m")
        if len(self.origin) != 3:
            raise ValueError("origin must have 3 coordinates")
        for idx, val in enumerate(self.origin):
            _require_finite(val, f"origin[{idx}]")
        _require_finite(self.bed_elevation_m, "bed_elevation_m")
        if self.initial_water_length_m is not None:
            wlen = _require_positive_finite(
                self.initial_water_length_m, "initial_water_length_m"
            )
            if wlen > self.length_m + 1e-12:
                raise ValueError(
                    f"initial_water_length_m ({wlen}) cannot exceed length_m ({self.length_m})"
                )
        if self.initial_water_depth_m is not None:
            wdep = _require_positive_finite(
                self.initial_water_depth_m, "initial_water_depth_m"
            )
            if wdep > self.height_m + 1e-12:
                raise ValueError(
                    f"initial_water_depth_m ({wdep}) cannot exceed height_m ({self.height_m})"
                )

    @property
    def effective_water_length_m(self) -> float:
        return (
            self.length_m
            if self.initial_water_length_m is None
            else self.initial_water_length_m
        )

    @property
    def effective_water_depth_m(self) -> float:
        return (
            0.5 * self.height_m
            if self.initial_water_depth_m is None
            else self.initial_water_depth_m
        )

    @property
    def initial_water_volume_m3(self) -> float:
        return self.effective_water_length_m * self.width_m * self.effective_water_depth_m

    @classmethod
    def from_water_column(
        cls,
        water: WaterColumn,
        *,
        headroom_factor: float = 1.5,
        initial_water_length_m: float | None = None,
    ) -> FluidDomain:
        """Construct a `FluidDomain` from a low-cost FL-03a `WaterColumn`."""
        factor = _require_positive_finite(headroom_factor, "headroom_factor")
        if factor < 1.0:
            raise ValueError(f"headroom_factor must be >= 1.0, got {factor}")
        return cls(
            length_m=water.length,
            width_m=water.width,
            height_m=water.depth * factor,
            origin=(
                water.x - 0.5 * water.length,
                water.y - 0.5 * water.width,
                water.bed_elevation,
            ),
            initial_water_length_m=initial_water_length_m,
            initial_water_depth_m=water.depth,
            bed_elevation_m=water.bed_elevation,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "length_m": self.length_m,
            "width_m": self.width_m,
            "height_m": self.height_m,
            "origin": list(self.origin),
            "initial_water_length_m": self.initial_water_length_m,
            "initial_water_depth_m": self.initial_water_depth_m,
            "bed_elevation_m": self.bed_elevation_m,
        }


@dataclass(frozen=True)
class KinematicPoseSample:
    """One pose sample along a pre-recorded MuJoCo rigid-body trajectory (M1 one-way coupling)."""

    time_s: float
    position: tuple[float, float, float]
    orientation_xyzw: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 1.0)
    linear_velocity: tuple[float, float, float] = (0.0, 0.0, 0.0)

    def __post_init__(self) -> None:
        _require_non_negative_finite(self.time_s, "time_s")
        if len(self.position) != 3:
            raise ValueError("position must have 3 coordinates")
        if len(self.orientation_xyzw) != 4:
            raise ValueError("orientation_xyzw must have 4 components")
        if len(self.linear_velocity) != 3:
            raise ValueError("linear_velocity must have 3 components")
        for val in (*self.position, *self.orientation_xyzw, *self.linear_velocity):
            _require_finite(val, "kinematic pose component")

    def to_dict(self) -> dict[str, Any]:
        return {
            "time_s": self.time_s,
            "position": list(self.position),
            "orientation_xyzw": list(self.orientation_xyzw),
            "linear_velocity": list(self.linear_velocity),
        }


@dataclass(frozen=True)
class FluidRigidBodyInput:
    """Rigid-body proxy passed into an offline fluid run (M1 kinematic or M2 internal 2-way)."""

    body_id: str
    mass_kg: float
    size_xyz_m: tuple[float, float, float]
    initial_position: tuple[float, float, float]
    kinematic_trajectory: tuple[KinematicPoseSample, ...] = ()

    def __post_init__(self) -> None:
        if not self.body_id.strip():
            raise ValueError("body_id must not be blank")
        _require_positive_finite(self.mass_kg, "mass_kg")
        if len(self.size_xyz_m) != 3:
            raise ValueError("size_xyz_m must have 3 positive lengths")
        for idx, s in enumerate(self.size_xyz_m):
            _require_positive_finite(s, f"size_xyz_m[{idx}]")
        if len(self.initial_position) != 3:
            raise ValueError("initial_position must have 3 coordinates")
        for idx, p in enumerate(self.initial_position):
            _require_finite(p, f"initial_position[{idx}]")
        times = [sample.time_s for sample in self.kinematic_trajectory]
        if any(t2 < t1 for t1, t2 in zip(times, times[1:])):
            raise ValueError("kinematic_trajectory timestamps must be non-decreasing")

    def sample_pose(self, time_s: float) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
        """Return interpolated `(position, linear_velocity)` at `time_s`."""
        traj = self.kinematic_trajectory
        if not traj:
            return self.initial_position, (0.0, 0.0, 0.0)
        if time_s <= traj[0].time_s:
            return traj[0].position, traj[0].linear_velocity
        if time_s >= traj[-1].time_s:
            return traj[-1].position, traj[-1].linear_velocity
        for left, right in zip(traj, traj[1:]):
            if left.time_s <= time_s <= right.time_s:
                span = right.time_s - left.time_s
                if span <= 0.0:
                    return right.position, right.linear_velocity
                alpha = (time_s - left.time_s) / span
                pos = tuple(
                    (1.0 - alpha) * a + alpha * b
                    for a, b in zip(left.position, right.position)
                )
                vel = tuple(
                    (1.0 - alpha) * a + alpha * b
                    for a, b in zip(left.linear_velocity, right.linear_velocity)
                )
                return (pos[0], pos[1], pos[2]), (vel[0], vel[1], vel[2])
        return traj[-1].position, traj[-1].linear_velocity

    def to_dict(self) -> dict[str, Any]:
        return {
            "body_id": self.body_id,
            "mass_kg": self.mass_kg,
            "size_xyz_m": list(self.size_xyz_m),
            "initial_position": list(self.initial_position),
            "kinematic_trajectory": [s.to_dict() for s in self.kinematic_trajectory],
        }


@dataclass(frozen=True)
class FluidDiscretization:
    """Spatial and temporal discretization metadata (`R-FL` card §6.2 item 5)."""

    dx_m: float
    dt_s: float
    duration_s: float
    output_fps: float = 30.0
    substeps: int = 1
    particle_count_estimate: int | None = None
    grid_resolution: tuple[int, int, int] | None = None

    def __post_init__(self) -> None:
        _require_positive_finite(self.dx_m, "dx_m")
        _require_positive_finite(self.dt_s, "dt_s")
        _require_positive_finite(self.duration_s, "duration_s")
        _require_positive_finite(self.output_fps, "output_fps")
        if isinstance(self.substeps, bool) or self.substeps <= 0:
            raise ValueError(f"substeps must be positive int, got {self.substeps!r}")
        if self.dt_s > self.duration_s + 1e-12:
            raise ValueError(
                f"dt_s ({self.dt_s}) must be <= duration_s ({self.duration_s})"
            )
        if self.particle_count_estimate is not None:
            if (
                isinstance(self.particle_count_estimate, bool)
                or self.particle_count_estimate <= 0
            ):
                raise ValueError(
                    f"particle_count_estimate must be positive int, got {self.particle_count_estimate!r}"
                )
        if self.grid_resolution is not None:
            if len(self.grid_resolution) != 3 or any(
                isinstance(n, bool) or n <= 0 for n in self.grid_resolution
            ):
                raise ValueError(
                    f"grid_resolution must be 3 positive ints, got {self.grid_resolution!r}"
                )

    def to_dict(self) -> dict[str, Any]:
        return {
            "dx_m": self.dx_m,
            "dt_s": self.dt_s,
            "duration_s": self.duration_s,
            "output_fps": self.output_fps,
            "substeps": self.substeps,
            "particle_count_estimate": self.particle_count_estimate,
            "grid_resolution": (
                None if self.grid_resolution is None else list(self.grid_resolution)
            ),
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> FluidDiscretization:
        grid = data.get("grid_resolution")
        return cls(
            dx_m=float(data["dx_m"]),
            dt_s=float(data["dt_s"]),
            duration_s=float(data["duration_s"]),
            output_fps=float(data.get("output_fps", 30.0)),
            substeps=int(data.get("substeps", 1)),
            particle_count_estimate=(
                None
                if data.get("particle_count_estimate") is None
                else int(data["particle_count_estimate"])
            ),
            grid_resolution=(
                None if grid is None else (int(grid[0]), int(grid[1]), int(grid[2]))
            ),
        )


@dataclass(frozen=True)
class OfflineFluidJob:
    """Immutable specification of one offline fluid research job."""

    job_id: str
    scene_name: str
    domain: FluidDomain
    discretization: FluidDiscretization
    planet_id: str = "earth"
    liquid_id: str = "freshwater"
    coupling_mode: CouplingMode = "none"
    rigid_bodies: tuple[FluidRigidBodyInput, ...] = ()
    seed: int = 0
    precision: ComputePrecision = "float64"
    budget: FluidBudget = field(default_factory=FluidBudget)
    declared_density_kg_m3: float | None = None
    declared_viscosity_pa_s: float | None = None
    declared_source_ref: str | None = None
    bodies_dir: Path | None = None
    liquids_dir: Path | None = None

    def __post_init__(self) -> None:
        if not self.job_id.strip():
            raise ValueError("job_id must not be blank")
        if not self.scene_name.strip():
            raise ValueError("scene_name must not be blank")
        if isinstance(self.seed, bool) or not isinstance(self.seed, int):
            raise ValueError(f"seed must be an int, got {self.seed!r}")
        if self.coupling_mode not in ("none", "one_way_kinematic", "two_way_internal"):
            raise ValueError(f"unsupported coupling_mode: {self.coupling_mode!r}")
        if self.precision not in ("float32", "float64"):
            raise ValueError(f"unsupported precision: {self.precision!r}")
        if self.discretization.duration_s > self.budget.max_duration_s + 1e-12:
            raise FluidBudgetExceededError(
                f"requested duration {self.discretization.duration_s}s exceeds "
                f"budget max_duration_s={self.budget.max_duration_s}s"
            )
        est = self.estimated_particle_count()
        if est > self.budget.max_particles:
            raise FluidBudgetExceededError(
                f"estimated particle/cell count {est} exceeds "
                f"budget max_particles={self.budget.max_particles}"
            )

    def estimated_particle_count(self) -> int:
        """Estimated discrete elements (explicit override or volumetric `V_w / dx^3`)."""
        if self.discretization.particle_count_estimate is not None:
            return self.discretization.particle_count_estimate
        vol = self.domain.initial_water_volume_m3
        dx3 = self.discretization.dx_m ** 3
        return max(1, int(math.ceil(vol / dx3)))

    def resolve_properties(self) -> FluidPhysicalProperties:
        """Resolve gravity and liquid properties from `load_body` and `load_liquid`."""
        return resolve_fluid_properties(
            self.planet_id,
            self.liquid_id,
            declared_density_kg_m3=self.declared_density_kg_m3,
            declared_viscosity_pa_s=self.declared_viscosity_pa_s,
            declared_source_ref=self.declared_source_ref,
            bodies_dir=self.bodies_dir,
            liquids_dir=self.liquids_dir,
        )

    @classmethod
    def from_water_column(
        cls,
        job_id: str,
        water: WaterColumn,
        *,
        discretization: FluidDiscretization,
        planet_id: str = "earth",
        scene_name: str | None = None,
        headroom_factor: float = 1.5,
        initial_water_length_m: float | None = None,
        coupling_mode: CouplingMode = "none",
        rigid_bodies: tuple[FluidRigidBodyInput, ...] = (),
        seed: int = 0,
        precision: ComputePrecision = "float64",
        budget: FluidBudget | None = None,
        declared_density_kg_m3: float | None = None,
        declared_viscosity_pa_s: float | None = None,
        declared_source_ref: str | None = None,
    ) -> OfflineFluidJob:
        """Create an `OfflineFluidJob` directly from a FL-03a `WaterColumn`."""
        domain = FluidDomain.from_water_column(
            water,
            headroom_factor=headroom_factor,
            initial_water_length_m=initial_water_length_m,
        )
        return cls(
            job_id=job_id,
            scene_name=scene_name or water.id,
            domain=domain,
            discretization=discretization,
            planet_id=planet_id,
            liquid_id=water.liquid_id,
            coupling_mode=coupling_mode,
            rigid_bodies=rigid_bodies,
            seed=seed,
            precision=precision,
            budget=budget or FluidBudget(),
            declared_density_kg_m3=declared_density_kg_m3,
            declared_viscosity_pa_s=declared_viscosity_pa_s,
            declared_source_ref=declared_source_ref,
        )

    @classmethod
    def from_project(
        cls,
        job_id: str,
        project: Project,
        water: WaterColumn,
        *,
        discretization: FluidDiscretization,
        scene_name: str | None = None,
        headroom_factor: float = 1.5,
        initial_water_length_m: float | None = None,
        coupling_mode: CouplingMode = "none",
        rigid_bodies: tuple[FluidRigidBodyInput, ...] = (),
        seed: int = 0,
        precision: ComputePrecision = "float64",
        budget: FluidBudget | None = None,
        declared_density_kg_m3: float | None = None,
        declared_viscosity_pa_s: float | None = None,
        declared_source_ref: str | None = None,
    ) -> OfflineFluidJob:
        """Create an `OfflineFluidJob` from a `Project` (inheriting `project.world.planet`)."""
        return cls.from_water_column(
            job_id=job_id,
            water=water,
            discretization=discretization,
            planet_id=project.world.planet,
            scene_name=scene_name or f"{project.world.planet}-{water.id}",
            headroom_factor=headroom_factor,
            initial_water_length_m=initial_water_length_m,
            coupling_mode=coupling_mode,
            rigid_bodies=rigid_bodies,
            seed=seed,
            precision=precision,
            budget=budget,
            declared_density_kg_m3=declared_density_kg_m3,
            declared_viscosity_pa_s=declared_viscosity_pa_s,
            declared_source_ref=declared_source_ref,
        )

    def to_worker_payload(self, properties: FluidPhysicalProperties) -> dict[str, Any]:
        """Serialize job + injected physical constants for an isolated worker subprocess."""
        return {
            "schema_version": 1,
            "job_id": self.job_id,
            "scene_name": self.scene_name,
            "coupling_mode": self.coupling_mode,
            "seed": self.seed,
            "precision": self.precision,
            "domain": self.domain.to_dict(),
            "discretization": self.discretization.to_dict(),
            "budget": self.budget.to_dict(),
            "fluid_properties": properties.to_dict(),
            "rigid_bodies": [rb.to_dict() for rb in self.rigid_bodies],
        }


# ---------------------------------------------------------------------------
# Replay frames, metadata, and strict R-FL result contract (§6.2)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RigidBodyFramePose:
    """Recorded 3D position of one rigid body at a replay frame."""

    body_id: str
    position: tuple[float, float, float]

    def to_dict(self) -> dict[str, Any]:
        return {"body_id": self.body_id, "position": list(self.position)}

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> RigidBodyFramePose:
        pos = data["position"]
        return cls(
            body_id=str(data["body_id"]),
            position=(float(pos[0]), float(pos[1]), float(pos[2])),
        )


@dataclass(frozen=True)
class FluidReplayFrame:
    """One compact replay frame suitable for offline playback and quantitative checks."""

    frame_index: int
    time_s: float
    surface_profile_x_m: tuple[float, ...]
    surface_height_m: tuple[float, ...]
    wave_front_x_m: float
    max_speed_m_s: float
    water_volume_m3: float
    boundary_force_n: tuple[float, float, float] = (0.0, 0.0, 0.0)
    rigid_body_poses: tuple[RigidBodyFramePose, ...] = ()
    mesh_artifact_relpath: str | None = None

    def __post_init__(self) -> None:
        if self.frame_index < 0:
            raise ValueError(f"frame_index must be >= 0, got {self.frame_index}")
        _require_non_negative_finite(self.time_s, "time_s")
        if len(self.surface_profile_x_m) != len(self.surface_height_m):
            raise ValueError(
                "surface_profile_x_m and surface_height_m must have equal length"
            )
        _require_finite(self.wave_front_x_m, "wave_front_x_m")
        _require_non_negative_finite(self.max_speed_m_s, "max_speed_m_s")
        _require_non_negative_finite(self.water_volume_m3, "water_volume_m3")
        if len(self.boundary_force_n) != 3:
            raise ValueError("boundary_force_n must have 3 force components")
        for idx, val in enumerate(self.boundary_force_n):
            _require_finite(val, f"boundary_force_n[{idx}]")

    @property
    def max_surface_height_m(self) -> float:
        return max(self.surface_height_m) if self.surface_height_m else 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "frame_index": self.frame_index,
            "time_s": self.time_s,
            "surface_profile_x_m": list(self.surface_profile_x_m),
            "surface_height_m": list(self.surface_height_m),
            "wave_front_x_m": self.wave_front_x_m,
            "max_speed_m_s": self.max_speed_m_s,
            "water_volume_m3": self.water_volume_m3,
            "boundary_force_n": list(self.boundary_force_n),
            "rigid_body_poses": [p.to_dict() for p in self.rigid_body_poses],
            "mesh_artifact_relpath": self.mesh_artifact_relpath,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> FluidReplayFrame:
        force = data.get("boundary_force_n", (0.0, 0.0, 0.0))
        return cls(
            frame_index=int(data["frame_index"]),
            time_s=float(data["time_s"]),
            surface_profile_x_m=tuple(float(v) for v in data["surface_profile_x_m"]),
            surface_height_m=tuple(float(v) for v in data["surface_height_m"]),
            wave_front_x_m=float(data["wave_front_x_m"]),
            max_speed_m_s=float(data["max_speed_m_s"]),
            water_volume_m3=float(data["water_volume_m3"]),
            boundary_force_n=(float(force[0]), float(force[1]), float(force[2])),
            rigid_body_poses=tuple(
                RigidBodyFramePose.from_dict(p)
                for p in data.get("rigid_body_poses", ())
            ),
            mesh_artifact_relpath=(
                None
                if data.get("mesh_artifact_relpath") is None
                else str(data["mesh_artifact_relpath"])
            ),
        )


@dataclass(frozen=True)
class EngineMetadata:
    """Backend identity and SPDX license metadata (`R-FL` card §6.2 item 4 & V5)."""

    name: str
    version: str
    solver_method: FluidSolverMethod
    coupling_mode: CouplingMode
    license_spdx: str

    def __post_init__(self) -> None:
        _validate_engine_name(self.name)
        if not self.version.strip():
            raise ValueError("engine version must not be blank")
        if not self.license_spdx.strip():
            raise ValueError("engine license_spdx must not be blank")

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "version": self.version,
            "solver_method": self.solver_method,
            "coupling_mode": self.coupling_mode,
            "license_spdx": self.license_spdx,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> EngineMetadata:
        return cls(
            name=str(data["name"]),
            version=str(data["version"]),
            solver_method=data["solver_method"],
            coupling_mode=data["coupling_mode"],
            license_spdx=str(data["license_spdx"]),
        )


@dataclass(frozen=True)
class ConvergenceRecord:
    """Resolution convergence check status (`R-FL` card §6.2 item 6)."""

    checked: bool = False
    resolutions_dx_m: tuple[float, ...] = ()
    metric_name: str | None = None
    relative_change_pct: float | None = None
    threshold_pct: float | None = None
    summary_ko: str = OFFLINE_FLUID_CONVERGENCE_UNCHECKED_KO

    def __post_init__(self) -> None:
        if not self.checked and OFFLINE_FLUID_CONVERGENCE_UNCHECKED_KO not in self.summary_ko:
            raise ValueError(
                f"unchecked convergence must include {OFFLINE_FLUID_CONVERGENCE_UNCHECKED_KO!r}"
            )
        if self.checked and len(self.resolutions_dx_m) < 2:
            raise ValueError("checked convergence requires at least two resolutions_dx_m")

    def to_dict(self) -> dict[str, Any]:
        return {
            "checked": self.checked,
            "resolutions_dx_m": list(self.resolutions_dx_m),
            "metric_name": self.metric_name,
            "relative_change_pct": self.relative_change_pct,
            "threshold_pct": self.threshold_pct,
            "summary_ko": self.summary_ko,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> ConvergenceRecord:
        return cls(
            checked=bool(data["checked"]),
            resolutions_dx_m=tuple(float(v) for v in data.get("resolutions_dx_m", ())),
            metric_name=(
                None if data.get("metric_name") is None else str(data["metric_name"])
            ),
            relative_change_pct=(
                None
                if data.get("relative_change_pct") is None
                else float(data["relative_change_pct"])
            ),
            threshold_pct=(
                None
                if data.get("threshold_pct") is None
                else float(data["threshold_pct"])
            ),
            summary_ko=str(
                data.get("summary_ko", OFFLINE_FLUID_CONVERGENCE_UNCHECKED_KO)
            ),
        )


@dataclass(frozen=True)
class BenchmarkReference:
    """Cited public benchmark comparison record (`R-FL-2` / FL-08)."""

    benchmark_id: str
    citation: str
    relative_error_pct: float
    summary_ko: str

    def __post_init__(self) -> None:
        if not self.benchmark_id.strip():
            raise ValueError("benchmark_id must not be blank")
        if self.citation.strip().casefold() in _PLACEHOLDER_SOURCES:
            raise ValueError("benchmark citation must not be empty or placeholder")
        _require_non_negative_finite(self.relative_error_pct, "relative_error_pct")

    def to_dict(self) -> dict[str, Any]:
        return {
            "benchmark_id": self.benchmark_id,
            "citation": self.citation,
            "relative_error_pct": self.relative_error_pct,
            "summary_ko": self.summary_ko,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> BenchmarkReference:
        return cls(
            benchmark_id=str(data["benchmark_id"]),
            citation=str(data["citation"]),
            relative_error_pct=float(data["relative_error_pct"]),
            summary_ko=str(data["summary_ko"]),
        )


@dataclass(frozen=True)
class OfflineFluidResult:
    """Immutable result of an offline fluid research execution.

    Structurally separated from MuJoCo L2 verdicts:
    - `is_verdict` is always `False`
    - `verdict` is always `None`
    - `banner_ko` is always `"연구 실행(유체): 판정이 아닙니다"`
    - `grade` is restricted to `R-FL-0` / `R-FL-1` / `R-FL-2`
    - `p_success` is intentionally absent and rejected on deserialization
    """

    job_id: str
    scene_name: str
    engine: EngineMetadata
    discretization: FluidDiscretization
    particle_or_cell_count: int
    properties: FluidPhysicalProperties
    resource_guard: ResourceGuardReport
    frames: tuple[FluidReplayFrame, ...]
    replay_hash: str
    wall_time_s: float
    platform_tag: str
    grade: FluidResearchGrade = "R-FL-0"
    is_verdict: Literal[False] = False
    verdict: None = None
    banner_ko: str = OFFLINE_FLUID_BANNER_KO
    grade_label_ko: str = ""
    convergence: ConvergenceRecord = field(default_factory=ConvergenceRecord)
    run_count: int = 1
    seed: int = 0
    precision: ComputePrecision = "float64"
    benchmark_reference: BenchmarkReference | None = None
    benchmark_summary_ko: str = OFFLINE_FLUID_BENCHMARK_NONE_KO
    out_of_scope: str = OFFLINE_FLUID_OUT_OF_SCOPE
    peak_rss_mib: float | None = None
    artifact_bytes: int = 0
    reproduce_command: str = ""

    def __post_init__(self) -> None:
        if self.is_verdict is not False:
            raise ValueError(
                f"OfflineFluidResult must enforce is_verdict=False, got {self.is_verdict!r}"
            )
        if self.verdict is not None:
            raise ValueError(
                f"OfflineFluidResult must enforce verdict=None, got {self.verdict!r}"
            )
        if self.banner_ko != OFFLINE_FLUID_BANNER_KO:
            raise ValueError(
                f"OfflineFluidResult.banner_ko must equal {OFFLINE_FLUID_BANNER_KO!r}, "
                f"got {self.banner_ko!r}"
            )
        if self.grade not in OFFLINE_FLUID_GRADE_LABELS:
            raise ValueError(
                f"grade must be one of {tuple(OFFLINE_FLUID_GRADE_LABELS)}, got {self.grade!r}"
            )
        expected_label = OFFLINE_FLUID_GRADE_LABELS[self.grade]
        if not self.grade_label_ko:
            object.__setattr__(self, "grade_label_ko", expected_label)
        elif self.grade_label_ko != expected_label:
            raise ValueError(
                f"grade_label_ko must match {expected_label!r} for grade {self.grade!r}, "
                f"got {self.grade_label_ko!r}"
            )
        if self.grade == "R-FL-1" and not self.convergence.checked:
            raise ValueError("grade 'R-FL-1' requires convergence.checked=True")
        if self.grade == "R-FL-2" and (
            not self.convergence.checked or self.benchmark_reference is None
        ):
            raise ValueError(
                "grade 'R-FL-2' requires convergence.checked=True and benchmark_reference"
            )
        if self.run_count < 1:
            raise ValueError(f"run_count must be >= 1, got {self.run_count}")
        if self.particle_or_cell_count <= 0:
            raise ValueError(
                f"particle_or_cell_count must be > 0, got {self.particle_or_cell_count}"
            )
        if not self.frames:
            raise ValueError("OfflineFluidResult must contain at least one replay frame")
        if not self.replay_hash.strip():
            raise ValueError("replay_hash must not be blank")
        _require_non_negative_finite(self.wall_time_s, "wall_time_s")
        if self.peak_rss_mib is not None:
            _require_non_negative_finite(self.peak_rss_mib, "peak_rss_mib")
        if self.artifact_bytes < 0:
            raise ValueError(f"artifact_bytes must be >= 0, got {self.artifact_bytes}")

    def replay_at(self, time_s: float) -> FluidReplayFrame:
        """Return the replay frame closest to `time_s` [s]."""
        _require_non_negative_finite(time_s, "time_s")
        return min(self.frames, key=lambda frame: abs(frame.time_s - time_s))

    def max_boundary_force_n(self) -> float:
        """Peak Euclidean magnitude of recorded boundary force across replay frames [N]."""
        return max(
            math.sqrt(f.boundary_force_n[0] ** 2 + f.boundary_force_n[1] ** 2 + f.boundary_force_n[2] ** 2)
            for f in self.frames
        )

    def volume_conservation_error_rel(self) -> float:
        """Maximum relative water volume drift across the replay relative to frame 0."""
        v0 = self.frames[0].water_volume_m3
        if v0 <= 0.0:
            return 0.0
        return max(abs(f.water_volume_m3 - v0) / v0 for f in self.frames)

    def to_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "scene_name": self.scene_name,
            "grade": self.grade,
            "is_verdict": False,
            "verdict": None,
            "banner_ko": self.banner_ko,
            "grade_label_ko": self.grade_label_ko,
            "engine": self.engine.to_dict(),
            "discretization": self.discretization.to_dict(),
            "particle_or_cell_count": self.particle_or_cell_count,
            "convergence": self.convergence.to_dict(),
            "run_count": self.run_count,
            "seed": self.seed,
            "precision": self.precision,
            "platform_tag": self.platform_tag,
            "fluid_properties": self.properties.to_dict(),
            "benchmark_reference": (
                None
                if self.benchmark_reference is None
                else self.benchmark_reference.to_dict()
            ),
            "benchmark_summary_ko": self.benchmark_summary_ko,
            "out_of_scope": self.out_of_scope,
            "resource_guard": self.resource_guard.to_dict(),
            "frames": [frame.to_dict() for frame in self.frames],
            "replay_hash": self.replay_hash,
            "wall_time_s": self.wall_time_s,
            "peak_rss_mib": self.peak_rss_mib,
            "artifact_bytes": self.artifact_bytes,
            "reproduce_command": self.reproduce_command,
        }

    def to_json(self, *, indent: int = 2) -> str:
        return json.dumps(self.to_dict(), ensure_ascii=False, indent=indent)

    def save_replay(self, path: Path, *, max_artifact_bytes: int | None = None) -> Path:
        """Write replay JSON artifact to `path` and enforce optional disk cap."""
        payload = self.to_json().encode("utf-8")
        if max_artifact_bytes is not None and len(payload) > max_artifact_bytes:
            raise FluidBudgetExceededError(
                f"replay artifact size {len(payload)} bytes exceeds cap {max_artifact_bytes} bytes"
            )
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
        return path

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> OfflineFluidResult:
        if "p_success" in data and data["p_success"] is not None:
            raise ValueError(
                "OfflineFluidResult must never carry p_success (research run is not an L2 verdict)"
            )
        bench_raw = data.get("benchmark_reference")
        return cls(
            job_id=str(data["job_id"]),
            scene_name=str(data["scene_name"]),
            grade=data["grade"],
            is_verdict=data["is_verdict"],
            verdict=data.get("verdict"),
            banner_ko=str(data["banner_ko"]),
            grade_label_ko=str(data.get("grade_label_ko", "")),
            engine=EngineMetadata.from_dict(data["engine"]),
            discretization=FluidDiscretization.from_dict(data["discretization"]),
            particle_or_cell_count=int(data["particle_or_cell_count"]),
            convergence=ConvergenceRecord.from_dict(data["convergence"]),
            run_count=int(data["run_count"]),
            seed=int(data["seed"]),
            precision=data["precision"],
            platform_tag=str(data["platform_tag"]),
            properties=FluidPhysicalProperties.from_dict(data["fluid_properties"]),
            benchmark_reference=(
                None if bench_raw is None else BenchmarkReference.from_dict(bench_raw)
            ),
            benchmark_summary_ko=str(
                data.get("benchmark_summary_ko", OFFLINE_FLUID_BENCHMARK_NONE_KO)
            ),
            out_of_scope=str(data.get("out_of_scope", OFFLINE_FLUID_OUT_OF_SCOPE)),
            resource_guard=ResourceGuardReport.from_dict(data["resource_guard"]),
            frames=tuple(FluidReplayFrame.from_dict(f) for f in data["frames"]),
            replay_hash=str(data["replay_hash"]),
            wall_time_s=float(data["wall_time_s"]),
            peak_rss_mib=(
                None
                if data.get("peak_rss_mib") is None
                else float(data["peak_rss_mib"])
            ),
            artifact_bytes=int(data.get("artifact_bytes", 0)),
            reproduce_command=str(data.get("reproduce_command", "")),
        )

    @classmethod
    def load_replay(cls, path: Path) -> OfflineFluidResult:
        """Read and validate a saved replay JSON bundle from `path`."""
        raw = json.loads(path.read_text(encoding="utf-8"))
        return cls.from_dict(raw)


def compute_replay_hash(
    frames: Sequence[FluidReplayFrame],
    properties: FluidPhysicalProperties,
    discretization: FluidDiscretization,
    seed: int,
) -> str:
    """Compute a deterministic SHA-256 hex digest over replay frames and injected inputs."""
    canonical = {
        "seed": seed,
        "gravity_m_s2": round(properties.gravity_m_s2, 12),
        "density_kg_m3": round(properties.density_kg_m3, 12),
        "dynamic_viscosity_pa_s": round(properties.dynamic_viscosity_pa_s, 12),
        "dx_m": round(discretization.dx_m, 12),
        "dt_s": round(discretization.dt_s, 12),
        "duration_s": round(discretization.duration_s, 12),
        "frames": [
            {
                "i": f.frame_index,
                "t": round(f.time_s, 9),
                "wf": round(f.wave_front_x_m, 9),
                "vmax": round(f.max_speed_m_s, 9),
                "vol": round(f.water_volume_m3, 9),
                "h": [round(h, 9) for h in f.surface_height_m],
                "f": [round(c, 9) for c in f.boundary_force_n],
                "rb": [
                    (p.body_id, [round(c, 9) for c in p.position])
                    for p in f.rigid_body_poses
                ],
            }
            for f in frames
        ],
    }
    encoded = json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


# ---------------------------------------------------------------------------
# Backend protocol & concrete backends
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BackendExecutionOutput:
    """Raw solver output returned by an `OfflineFluidBackend` to `OfflineFluidRunner`."""

    frames: tuple[FluidReplayFrame, ...]
    particle_or_cell_count: int
    platform_device: str
    wall_time_s: float
    peak_rss_mib: float | None = None
    artifact_bytes: int = 0
    reproduce_command: str = ""


@runtime_checkable
class OfflineFluidBackend(Protocol):
    """Pluggable solver backend executed inside `OfflineFluidRunner`."""

    @property
    def engine_name(self) -> str: ...

    @property
    def engine_version(self) -> str: ...

    @property
    def solver_method(self) -> FluidSolverMethod: ...

    @property
    def license_spdx(self) -> str: ...

    def execute(
        self,
        job: OfflineFluidJob,
        properties: FluidPhysicalProperties,
        *,
        work_dir: Path,
    ) -> BackendExecutionOutput: ...


class ReferenceShallowWaterBackend:
    """Deterministic 1D conservative Saint-Venant (Rusanov flux) reference fluid backend.

    Provides genuine free-surface shallow-water physics (exact volume conservation,
    gravity-driven dam-break wave propagation scaling with `sqrt(g * h0)`, hydrostatic +
    dynamic wall impact force scaling with `rho * g`, and optional one-way kinematic
    rigid-body wake perturbation) using NumPy only, for deterministic offline CI without
    GPU or multi-GiB solver dependencies.
    """

    def __init__(self, *, version: str = "1.0.0") -> None:
        self._version = version

    @property
    def engine_name(self) -> str:
        return "reference_shallow_water"

    @property
    def engine_version(self) -> str:
        return self._version

    @property
    def solver_method(self) -> FluidSolverMethod:
        return "SHALLOW_WATER_1D_REF"

    @property
    def license_spdx(self) -> str:
        return "Apache-2.0"

    def execute(
        self,
        job: OfflineFluidJob,
        properties: FluidPhysicalProperties,
        *,
        work_dir: Path,
    ) -> BackendExecutionOutput:
        t0 = time.monotonic()
        dtype = np.float32 if job.precision == "float32" else np.float64

        domain = job.domain
        disc = job.discretization
        g = float(properties.gravity_m_s2)
        rho = float(properties.density_kg_m3)
        nu = float(properties.kinematic_viscosity_m2_s)

        nx = max(_MIN_SHALLOW_WATER_CELLS, int(round(domain.length_m / disc.dx_m)))
        if nx > job.budget.max_particles:
            raise FluidBudgetExceededError(
                f"shallow-water cell count {nx} exceeds budget max_particles={job.budget.max_particles}"
            )
        dx = domain.length_m / nx
        x_centers = (np.arange(nx, dtype=np.float64) + 0.5) * dx

        h = np.zeros(nx, dtype=dtype)
        q = np.zeros(nx, dtype=dtype)

        water_len = domain.effective_water_length_m
        water_depth = domain.effective_water_depth_m
        wet_mask = x_centers <= water_len
        if not np.any(wet_mask):
            wet_mask[0] = True
        h[wet_mask] = dtype(water_depth)

        # Deterministic tiny initial velocity jitter only if seed != 0? No: keep exact
        # physical initial state while recording seed in replay hash for strict repeatability.
        sample_interval = 1.0 / disc.output_fps
        n_intervals = max(1, int(math.ceil(disc.duration_s / sample_interval)))
        target_times = [
            min(disc.duration_s, k * sample_interval) for k in range(n_intervals + 1)
        ]
        if target_times[-1] < disc.duration_s - 1e-12:
            target_times.append(disc.duration_s)

        frames: list[FluidReplayFrame] = []
        current_t = 0.0

        def _record_frame(frame_idx: int, sim_t: float) -> FluidReplayFrame:
            h64 = np.asarray(h, dtype=np.float64)
            q64 = np.asarray(q, dtype=np.float64)
            u64 = np.where(h64 > _DRY_DEPTH_EPS, q64 / np.maximum(h64, _DRY_DEPTH_EPS), 0.0)
            wet_idx = np.flatnonzero(h64 > _WAVE_FRONT_EPS)
            wave_front = float((wet_idx[-1] + 1) * dx) if wet_idx.size > 0 else 0.0
            volume = float(np.sum(h64) * dx * domain.width_m)
            max_speed = float(np.max(np.abs(u64))) if u64.size > 0 else 0.0

            # Force on downstream vertical wall (+X boundary): hydrostatic + momentum flux
            h_wall = float(h64[-1])
            u_wall = max(0.0, float(u64[-1]))
            fx_wall = (
                domain.width_m
                * rho
                * (0.5 * g * h_wall * h_wall + h_wall * u_wall * u_wall)
            )
            rb_poses = tuple(
                RigidBodyFramePose(body_id=rb.body_id, position=rb.sample_pose(sim_t)[0])
                for rb in job.rigid_bodies
            )
            return FluidReplayFrame(
                frame_index=frame_idx,
                time_s=sim_t,
                surface_profile_x_m=tuple(float(v) for v in x_centers),
                surface_height_m=tuple(float(v) for v in h64),
                wave_front_x_m=wave_front,
                max_speed_m_s=max_speed,
                water_volume_m3=volume,
                boundary_force_n=(float(fx_wall), 0.0, 0.0),
                rigid_body_poses=rb_poses,
            )

        frames.append(_record_frame(0, 0.0))

        # Finite-volume conservative Rusanov time integration
        for frame_idx, t_target in enumerate(target_times[1:], start=1):
            while current_t < t_target - 1e-12:
                h64 = np.asarray(h, dtype=np.float64)
                q64 = np.asarray(q, dtype=np.float64)
                wet = h64 > _DRY_DEPTH_EPS
                u64 = np.where(wet, q64 / np.maximum(h64, _DRY_DEPTH_EPS), 0.0)
                c64 = np.sqrt(g * np.maximum(h64, 0.0))
                s_max = float(np.max(np.abs(u64) + c64))
                cfl_dt = _CFL_NUMBER * dx / max(s_max, 1e-6)
                dt_step = min(disc.dt_s / disc.substeps, cfl_dt, t_target - current_t)
                if dt_step <= 0.0:
                    break

                # Reflective solid-wall ghost cells at x=0 and x=L
                h_ext = np.empty(nx + 2, dtype=np.float64)
                q_ext = np.empty(nx + 2, dtype=np.float64)
                h_ext[1:-1] = h64
                q_ext[1:-1] = q64
                h_ext[0] = h64[0]
                q_ext[0] = -q64[0]
                h_ext[-1] = h64[-1]
                q_ext[-1] = -q64[-1]

                wet_ext = h_ext > _DRY_DEPTH_EPS
                u_ext = np.where(wet_ext, q_ext / np.maximum(h_ext, _DRY_DEPTH_EPS), 0.0)
                c_ext = np.sqrt(g * np.maximum(h_ext, 0.0))

                # Physical fluxes F(h, q) = (q, q*u + 0.5*g*h^2)
                fh = q_ext
                fq = q_ext * u_ext + 0.5 * g * h_ext * h_ext

                # Local wave speed at each cell interface i+1/2
                a_face = np.maximum(
                    np.abs(u_ext[:-1]) + c_ext[:-1],
                    np.abs(u_ext[1:]) + c_ext[1:],
                )
                flux_h = 0.5 * (fh[:-1] + fh[1:]) - 0.5 * a_face * (h_ext[1:] - h_ext[:-1])
                flux_q = 0.5 * (fq[:-1] + fq[1:]) - 0.5 * a_face * (q_ext[1:] - q_ext[:-1])

                lam = dt_step / dx
                h_new = h64 - lam * (flux_h[1:] - flux_h[:-1])
                q_new = q64 - lam * (flux_q[1:] - flux_q[:-1])

                # Enforce dry-bed positivity
                dry_new = h_new <= _DRY_DEPTH_EPS
                h_new = np.where(dry_new, 0.0, h_new)
                q_new = np.where(dry_new, 0.0, q_new)

                # Laminar bed viscous damping using injected kinematic viscosity nu = mu / rho
                if nu > 0.0:
                    damp = np.where(
                        h_new > _DRY_DEPTH_EPS,
                        1.0 / (1.0 + dt_step * (3.0 * nu) / np.maximum(h_new * h_new, 1e-6)),
                        0.0,
                    )
                    q_new = q_new * damp

                # One-way kinematic body wake impulse (M1): imparts local momentum without
                # altering total water volume.
                if job.coupling_mode == "one_way_kinematic" and job.rigid_bodies:
                    for rb in job.rigid_bodies:
                        pos, vel = rb.sample_pose(current_t)
                        body_x_local = pos[0] - domain.origin[0]
                        half_x = 0.5 * rb.size_xyz_m[0]
                        body_bottom_z = pos[2] - 0.5 * rb.size_xyz_m[2]
                        in_x = np.abs(x_centers - body_x_local) <= (half_x + 0.5 * dx)
                        submerged = in_x & ((domain.bed_elevation_m + h_new) > body_bottom_z)
                        if np.any(submerged):
                            target_q = h_new[submerged] * vel[0]
                            blend = min(0.5, dt_step * 5.0)
                            q_new[submerged] = (1.0 - blend) * q_new[submerged] + blend * target_q

                h = h_new.astype(dtype, copy=False)
                q = q_new.astype(dtype, copy=False)
                current_t += dt_step

            frames.append(_record_frame(frame_idx, current_t))

        wall_time = time.monotonic() - t0
        reproduce = (
            f"python -c 'from kinetra_engine.fluid.offline_runner import ReferenceShallowWaterBackend' "
            f"# job_id={job.job_id} planet={properties.planet_id} liquid={properties.liquid_id} "
            f"dx={disc.dx_m} dt={disc.dt_s} T={disc.duration_s} seed={job.seed}"
        )
        return BackendExecutionOutput(
            frames=tuple(frames),
            particle_or_cell_count=nx,
            platform_device="cpu",
            wall_time_s=wall_time,
            artifact_bytes=0,
            reproduce_command=reproduce,
        )


class SubprocessFluidBackend:
    """Process-isolated external fluid worker backend (T-06 §5.2).

    Communicates with an external Python/CLI worker strictly over JSON files in a
    temporary working directory (`--input <job.json> --output <result.json>`), keeping
    heavy optional dependencies (e.g., Genesis World Apache-2.0 or SPlisHSPlasH MIT)
    completely decoupled from core Kinetra packages and MuJoCo determinism.
    """

    def __init__(
        self,
        *,
        command: Sequence[str],
        engine_name: str,
        engine_version: str,
        solver_method: FluidSolverMethod = "DFSPH",
        license_spdx: str = "Apache-2.0",
        extra_args: Sequence[str] = (),
        env: Mapping[str, str] | None = None,
    ) -> None:
        if not command:
            raise ValueError("command must contain at least one argument")
        self._command = tuple(str(c) for c in command)
        self._engine_name = _validate_engine_name(engine_name)
        if not engine_version.strip():
            raise ValueError("engine_version must not be blank")
        self._engine_version = engine_version.strip()
        self._solver_method = solver_method
        if not license_spdx.strip():
            raise ValueError("license_spdx must not be blank")
        self._license_spdx = license_spdx.strip()
        self._extra_args = tuple(str(a) for a in extra_args)
        self._env = dict(env) if env is not None else None

    @property
    def engine_name(self) -> str:
        return self._engine_name

    @property
    def engine_version(self) -> str:
        return self._engine_version

    @property
    def solver_method(self) -> FluidSolverMethod:
        return self._solver_method

    @property
    def license_spdx(self) -> str:
        return self._license_spdx

    def execute(
        self,
        job: OfflineFluidJob,
        properties: FluidPhysicalProperties,
        *,
        work_dir: Path,
    ) -> BackendExecutionOutput:
        work_dir.mkdir(parents=True, exist_ok=True)
        input_path = work_dir / "job_input.json"
        output_path = work_dir / "worker_output.json"

        payload = job.to_worker_payload(properties)
        input_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        cmd = [
            *self._command,
            "--input",
            str(input_path),
            "--output",
            str(output_path),
            *self._extra_args,
        ]
        merged_env = os.environ.copy()
        if self._env:
            merged_env.update(self._env)

        t0 = time.monotonic()
        try:
            proc = subprocess.run(
                cmd,
                cwd=str(work_dir),
                env=merged_env,
                capture_output=True,
                text=True,
                timeout=job.budget.timeout_s,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise FluidBudgetExceededError(
                f"offline fluid worker {self._engine_name!r} timed out after "
                f"{job.budget.timeout_s}s"
            ) from exc
        except OSError as exc:
            raise FluidBackendError(
                f"failed to launch offline fluid worker {self._command[0]!r}: {exc}"
            ) from exc

        wall_time = time.monotonic() - t0
        if proc.returncode != 0:
            stderr_tail = proc.stderr.strip()[-500:]
            raise FluidBackendError(
                f"offline fluid worker {self._engine_name!r} exited with code "
                f"{proc.returncode}: {stderr_tail}"
            )

        if not output_path.is_file():
            raise FluidBackendError(
                f"offline fluid worker {self._engine_name!r} succeeded but did not write {output_path}"
            )

        # Clean up raw temporary particle dumps if requested before measuring retained artifact size
        if job.budget.cleanup_temp_particles:
            raw_particles_dir = work_dir / "raw_particles"
            if raw_particles_dir.is_dir():
                shutil.rmtree(raw_particles_dir, ignore_errors=True)
            for pattern in ("*.partio", "*.bgeo", "*.raw_particles"):
                for leftover in work_dir.glob(pattern):
                    if leftover.is_file():
                        leftover.unlink(missing_ok=True)

        artifact_bytes = sum(
            p.stat().st_size
            for p in work_dir.rglob("*")
            if p.is_file() and p != input_path
        )
        if artifact_bytes > job.budget.max_artifact_bytes:
            raise FluidBudgetExceededError(
                f"worker artifact footprint {artifact_bytes} bytes exceeds "
                f"budget max_artifact_mib={job.budget.max_artifact_mib} "
                f"({job.budget.max_artifact_bytes} bytes)"
            )

        try:
            raw = json.loads(output_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise FluidBackendError(
                f"invalid worker output JSON from {self._engine_name!r}: {exc}"
            ) from exc

        if not isinstance(raw, Mapping):
            raise FluidBackendError("worker output JSON must be an object")

        raw_frames = raw.get("frames")
        if not isinstance(raw_frames, list) or not raw_frames:
            raise FluidBackendError("worker output JSON must include non-empty 'frames' list")

        try:
            frames = tuple(FluidReplayFrame.from_dict(item) for item in raw_frames)
            count = int(raw["particle_or_cell_count"])
        except (KeyError, TypeError, ValueError) as exc:
            raise FluidBackendError(f"malformed worker output fields: {exc}") from exc

        if count <= 0:
            raise FluidBackendError(
                f"worker reported invalid particle_or_cell_count={count}"
            )
        if count > job.budget.max_particles:
            raise FluidBudgetExceededError(
                f"worker particle_or_cell_count={count} exceeds "
                f"budget max_particles={job.budget.max_particles}"
            )

        peak_rss = raw.get("peak_rss_mib")
        device = str(raw.get("platform_device", "cpu"))
        reproduce = " ".join(cmd)

        return BackendExecutionOutput(
            frames=frames,
            particle_or_cell_count=count,
            platform_device=device,
            wall_time_s=wall_time,
            peak_rss_mib=None if peak_rss is None else float(peak_rss),
            artifact_bytes=artifact_bytes,
            reproduce_command=reproduce,
        )


# ---------------------------------------------------------------------------
# Runner orchestrator
# ---------------------------------------------------------------------------


class OfflineFluidRunner:
    """Executes offline fluid jobs under resource-guard, budget, V1, and V5 contracts."""

    def __init__(
        self,
        backend: OfflineFluidBackend,
        *,
        guard_checker: ResourceGuardChecker | None = None,
        work_root: Path | None = None,
    ) -> None:
        _validate_engine_name(backend.engine_name)
        self._backend = backend
        self._guard_checker = guard_checker or run_resource_guard
        self._work_root = work_root

    @property
    def backend(self) -> OfflineFluidBackend:
        return self._backend

    def _check_guard(self, job: OfflineFluidJob) -> ResourceGuardReport:
        if not job.budget.enforce_resource_guard:
            return ResourceGuardReport(
                profile=job.budget.resource_guard_profile,
                verdict="skipped",
                exit_code=0,
                detail="resource guard disabled in job budget",
            )
        report = self._guard_checker(
            job.budget.resource_guard_profile,
            self._work_root,
        )
        if not report.passed:
            raise ResourceGuardBlockedError(report)
        return report

    def run(
        self,
        job: OfflineFluidJob,
        *,
        benchmark_reference: BenchmarkReference | None = None,
    ) -> OfflineFluidResult:
        """Validate guard/budget, inject planet & liquid constants, execute backend, and wrap as R-FL."""
        _validate_engine_name(self._backend.engine_name)
        guard_report = self._check_guard(job)
        properties = job.resolve_properties()

        if self._work_root is not None:
            self._work_root.mkdir(parents=True, exist_ok=True)
            work_dir = self._work_root / job.job_id
            work_dir.mkdir(parents=True, exist_ok=True)
            output = self._backend.execute(job, properties, work_dir=work_dir)
        else:
            with tempfile.TemporaryDirectory(prefix=f"kinetra_fluid_{job.job_id}_") as tmp:
                output = self._backend.execute(job, properties, work_dir=Path(tmp))

        if output.particle_or_cell_count > job.budget.max_particles:
            raise FluidBudgetExceededError(
                f"backend produced {output.particle_or_cell_count} elements, exceeding "
                f"max_particles={job.budget.max_particles}"
            )
        if output.artifact_bytes > job.budget.max_artifact_bytes:
            raise FluidBudgetExceededError(
                f"backend artifact footprint {output.artifact_bytes} bytes exceeds "
                f"max_artifact_bytes={job.budget.max_artifact_bytes}"
            )

        replay_hash = compute_replay_hash(
            output.frames,
            properties,
            job.discretization,
            job.seed,
        )
        engine_meta = EngineMetadata(
            name=self._backend.engine_name,
            version=self._backend.engine_version,
            solver_method=self._backend.solver_method,
            coupling_mode=job.coupling_mode,
            license_spdx=self._backend.license_spdx,
        )
        bench_summary = (
            OFFLINE_FLUID_BENCHMARK_NONE_KO
            if benchmark_reference is None
            else benchmark_reference.summary_ko
        )

        # Single-resolution execution is always R-FL-0 (convergence not yet checked).
        return OfflineFluidResult(
            job_id=job.job_id,
            scene_name=job.scene_name,
            grade="R-FL-0",
            is_verdict=False,
            verdict=None,
            banner_ko=OFFLINE_FLUID_BANNER_KO,
            grade_label_ko=OFFLINE_FLUID_GRADE_LABELS["R-FL-0"],
            engine=engine_meta,
            discretization=job.discretization,
            particle_or_cell_count=output.particle_or_cell_count,
            convergence=ConvergenceRecord(checked=False),
            run_count=1,
            seed=job.seed,
            precision=job.precision,
            platform_tag=_platform_tag(output.platform_device),
            properties=properties,
            benchmark_reference=benchmark_reference,
            benchmark_summary_ko=bench_summary,
            out_of_scope=OFFLINE_FLUID_OUT_OF_SCOPE,
            resource_guard=guard_report,
            frames=output.frames,
            replay_hash=replay_hash,
            wall_time_s=output.wall_time_s,
            peak_rss_mib=output.peak_rss_mib,
            artifact_bytes=output.artifact_bytes,
            reproduce_command=output.reproduce_command,
        )

    def run_convergence_study(
        self,
        job: OfflineFluidJob,
        *,
        refined_dx_m: float,
        relative_change_threshold_pct: float = 5.0,
        metric: Literal["wave_front_x_m", "max_boundary_force_n", "final_max_height_m"] = "wave_front_x_m",
        benchmark_reference: BenchmarkReference | None = None,
    ) -> tuple[OfflineFluidResult, OfflineFluidResult]:
        """Run two resolutions (`dx` and `refined_dx_m < dx`) and assess R-FL-1 / R-FL-2 eligibility.

        If relative change between coarse and fine runs is within `relative_change_threshold_pct`,
        the fine result upgrades to `R-FL-1` (or `R-FL-2` when `benchmark_reference` is provided);
        otherwise it stays capped at `R-FL-0` while recording the measured relative difference.
        In all cases `is_verdict=False` and `banner_ko="연구 실행(유체): 판정이 아닙니다"` remain invariant.
        """
        fine_dx = _require_positive_finite(refined_dx_m, "refined_dx_m")
        if fine_dx >= job.discretization.dx_m:
            raise ValueError(
                f"refined_dx_m ({fine_dx}) must be strictly smaller than job dx_m ({job.discretization.dx_m})"
            )
        threshold = _require_positive_finite(
            relative_change_threshold_pct, "relative_change_threshold_pct"
        )

        coarse_result = self.run(job, benchmark_reference=benchmark_reference)
        fine_disc = replace(
            job.discretization,
            dx_m=fine_dx,
            particle_count_estimate=None,
        )
        fine_job = replace(
            job,
            job_id=f"{job.job_id}-fine",
            discretization=fine_disc,
        )
        fine_raw = self.run(fine_job, benchmark_reference=benchmark_reference)

        def _extract_metric(res: OfflineFluidResult) -> float:
            if metric == "wave_front_x_m":
                return res.frames[-1].wave_front_x_m
            if metric == "max_boundary_force_n":
                return res.max_boundary_force_n()
            if metric == "final_max_height_m":
                return res.frames[-1].max_surface_height_m
            raise ValueError(f"unsupported convergence metric: {metric!r}")

        v_coarse = _extract_metric(coarse_result)
        v_fine = _extract_metric(fine_raw)
        denom = max(abs(v_fine), 1e-12)
        rel_change_pct = 100.0 * abs(v_fine - v_coarse) / denom

        converged = rel_change_pct <= threshold
        status_txt = "수렴 이내" if converged else "임계 초과(R-FL-0 유지)"
        conv = ConvergenceRecord(
            checked=True,
            resolutions_dx_m=(job.discretization.dx_m, fine_dx),
            metric_name=metric,
            relative_change_pct=rel_change_pct,
            threshold_pct=threshold,
            summary_ko=(
                f"해상도 2단계 비교({job.discretization.dx_m:g} m → {fine_dx:g} m, "
                f"{metric}): 상대 변화 {rel_change_pct:.2f}% / 임계 {threshold:g}% — {status_txt}"
            ),
        )

        new_grade: FluidResearchGrade
        if converged and benchmark_reference is not None:
            new_grade = "R-FL-2"
        elif converged:
            new_grade = "R-FL-1"
        else:
            new_grade = "R-FL-0"

        fine_graded = replace(
            fine_raw,
            grade=new_grade,
            grade_label_ko=OFFLINE_FLUID_GRADE_LABELS[new_grade],
            convergence=conv,
        )
        return coarse_result, fine_graded


__all__ = [
    "BackendExecutionOutput",
    "BenchmarkReference",
    "ComputePrecision",
    "ConvergenceRecord",
    "CouplingMode",
    "DEFAULT_MAX_ARTIFACT_MIB",
    "DEFAULT_MAX_DURATION_S",
    "DEFAULT_MAX_PARTICLES",
    "DEFAULT_RESOURCE_GUARD_PROFILE",
    "DEFAULT_TIMEOUT_CPU_S",
    "DEFAULT_TIMEOUT_GPU_S",
    "EngineMetadata",
    "FluidBackendError",
    "FluidBudget",
    "FluidBudgetExceededError",
    "FluidDiscretization",
    "FluidDomain",
    "FluidPhysicalProperties",
    "FluidReplayFrame",
    "FluidResearchGrade",
    "FluidRigidBodyInput",
    "FluidSolverMethod",
    "KinematicPoseSample",
    "OFFLINE_FLUID_BANNER_KO",
    "OFFLINE_FLUID_BENCHMARK_NONE_KO",
    "OFFLINE_FLUID_CONVERGENCE_UNCHECKED_KO",
    "OFFLINE_FLUID_EXCLUDED_ENGINES",
    "OFFLINE_FLUID_GRADE_LABELS",
    "OFFLINE_FLUID_OUT_OF_SCOPE",
    "OfflineFluidBackend",
    "OfflineFluidError",
    "OfflineFluidJob",
    "OfflineFluidResult",
    "OfflineFluidRunner",
    "RESOURCE_GUARD_BLOCK_EXIT_CODE",
    "RESOURCE_GUARD_ERROR_EXIT_CODE",
    "ReferenceShallowWaterBackend",
    "ResourceGuardBlockedError",
    "ResourceGuardChecker",
    "ResourceGuardReport",
    "ResourceGuardVerdict",
    "RigidBodyFramePose",
    "SubprocessFluidBackend",
    "compute_replay_hash",
    "resolve_fluid_properties",
    "run_resource_guard",
]
