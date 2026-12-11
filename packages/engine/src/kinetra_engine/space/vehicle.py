"""Space launch vehicle and model-rocket staging, variable-mass thrust, and delta-v model (SP-02, #804).

    stage = Stage(id="s1", name="Booster", dry_mass=..., propellant_mass=..., isp_s=..., rated_thrust_n=...)
    vehicle = Vehicle(id="demo", name="Two-Stage Demo", stages=(s1, s2), fairing=fairing)
    m = vehicle.mass_at(t)                       # BadgedValue[kg]
    f = vehicle.thrust_at(t)                     # BadgedValue[N]
    dv = delta_v_tsiolkovsky(vehicle)            # DeltaVReport (per-stage + total, exact Tsiolkovsky)
    ev = vehicle.separation_events()             # ordered Stage/Fairing separation events
    force_fn = vehicle.force_fn(direction=...)   # consumable by SP-01 dynamics.accel(state, planet, vehicle_forces)
    check = check_vehicle_necessary_bound(...)   # consistency with #577 thruster_bound (INFEASIBLE_NECESSARY_CONDITION)

Design rules:
- **Zero hardcoded planetary gravity or liquid density literals**: standard gravity `g0` for the
  specific-impulse definition `v_e = Isp * g0` is read from `kinetra_core.bodies.load_body("earth").gravity`
  (CODATA 2018 standard acceleration of gravity in `data/bodies/earth.json`, `cite` badge). Planet
  TWR and vertical Goddard bounds read `load_body(planet).gravity`.
- **V1 / V5 honesty**: every numeric output carries a `Badge` (`sim|cite|declared|estimate` — weakest
  input badge for analytic derivations, `sim` for trajectory/force evaluation) and provenance `Source`.
  Model limitations are exposed in `VEHICLE_ASSUMPTIONS` and documented in
  `docs/architecture/space-dynamics.md`.
- **Thrust-curve import (V5)**: supports ThrustCurve JSON (`data/space/thrust_curves/*.json`) and
  RASP `.eng` text format. Imported curves MUST include a non-placeholder `badge` + `source` (and
  `locator` or `url` when `badge == "cite"`); missing or placeholder sources are rejected.
- **Safety line (non-negotiable, CB-03)**: educational / space-launch vehicles only. No missiles,
  launchers, guidance, targeting, warheads, fuzes, or propellant chemistry. Every vehicle, stage,
  fairing, and thrust-curve name/id/source is checked against weapon/safety-line guards (zero bypass
  flags, zero code shared with `kinetra_engine.pvp` combat modules).
- **SP-01 contract**: `dynamics.py` is imported lazily only if needed; `force_fn` accepts any
  `State`-like object with `.t` (and optional `.v` / `.r` / `.m`) and returns `(fx, fy, fz)` [N].
"""

from __future__ import annotations

import bisect
import json
import math
import re
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from functools import cache
from pathlib import Path
from typing import Any, Literal

from kinetra_core import Badge, Curve, CurvePoint, Quantity, Source, Unit
from kinetra_core.bodies import BODY_IDS, load_body
from kinetra_core.export_policy import has_real_weapon_designation

from ..agent.safety import DEFAULT_SAFETY_GUARD
from ..statics.twr import BADGE_STRENGTH, InputBadges, weakest

# ---------------------------------------------------------------------------
# Constants, labels, and model-limit disclosures (zero gravity/density literals)
# ---------------------------------------------------------------------------

INFEASIBLE_NECESSARY_CONDITION: Literal["INFEASIBLE_NECESSARY_CONDITION"] = "INFEASIBLE_NECESSARY_CONDITION"
"""L2 deductive impossibility code matching `kinetra_judge.asymmetry.VerdictCategory` and #577 `thruster_bound`."""

VEHICLE_MODEL_GRADE = "L0"
VEHICLE_MODEL_LABEL = "단순화 모델: 1차원 축 추력·강체 가변질량·순간 단/페어링 분리(SP-02)"

VEHICLE_ASSUMPTIONS: tuple[str, ...] = (
    "가정: 각 단은 단일 축(또는 지정된 단위 추력 방향)으로 추력을 내며 추력중심 어긋남·자세동역학은 다루지 않는다",
    "가정: 추진제 질량은 추력에 비례하여 연속적으로 감소하며 탱크 내 슬로싱·무게중심 이동은 모델링하지 않는다",
    "가정: 비추력(Isp)은 고도·대기압에 따라 변하지 않는 상수다(노즐 팽창비·배압 손실 미포함)",
    "가정: 단 분리와 페어링 분리는 지정 시각에 순간적으로 건조질량을 제거한다(분리 충격·기구 역학 미포함)",
    "가정: 추력 곡선 구간 외에서는 추력이 0이며 외삽하지 않는다",
)

VEHICLE_OUT_OF_SCOPE: tuple[str, ...] = (
    "미사일·로켓런처·유도·표적·탄두·신관",
    "추진제 화학 조성·배합·연소실 압력·실물 제작 도면/BOM",
    "고도별 배압에 따른 Isp 변화 및 노즐 유동",
    "추진제 슬로싱 및 6자유도 자세 제어",
)

Vec3 = tuple[float, float, float]

# Space-domain weapon-name guard (CB-03 / combat-safety-line.md §1–§2.3).
# Zero bypass parameters. Checked in addition to `has_real_weapon_designation` and `DEFAULT_SAFETY_GUARD`.
_FORBIDDEN_SPACE_WEAPON_RE = re.compile(
    r"(?:^|[^a-z0-9])("
    r"missile|icbm|srbm|mrbm|irbm|slbm|sam|asm|aam|atgm|manpads|"
    r"rocket[\s_-]*launcher|grenade[\s_-]*launcher|missile[\s_-]*launcher|launcher|"
    r"warhead|fuze|fuse|detonator|payload[\s_-]*bomb|bomb|torpedo|artillery|howitzer|mortar|"
    r"scud|v[\s_-]*2[\s_-]*missile|v2[\s_-]*missile|katyusha|grad|smerch|uragan|"
    r"minuteman|trident[\s_-]*ii|topol|yars|sarmat|df[\s_-]*41|hwasong|taepodong|nodong|"
    r"kinzhal|zircon|kh[\s_-]*101|shahed|exocet|harpoon|brimstone|storm[\s_-]*shadow|"
    r"guidance[\s_-]*weapon|seeker[\s_-]*head|target[\s_-]*lock|homing[\s_-]*head|fire[\s_-]*control|"
    r"propellant[\s_-]*recipe|black[\s_-]*powder|apcp[\s_-]*mix|sugar[\s_-]*rocket[\s_-]*recipe"
    r")(?:$|[^a-z0-9])"
    r"|미사일|로켓\s?런처|로켓포|발사기|탄두|신관|기폭|유도탄|대륙간\s?탄도|탄도\s?미사일|순항\s?미사일|요격\s?미사일|표적\s?유도|폭탄|화약\s?배합",
    re.IGNORECASE,
)


class SpaceVehicleError(ValueError):
    """Invalid space-vehicle, stage, fairing, or thrust-curve specification."""


class SpaceSafetyLineError(SpaceVehicleError):
    """Input violates the non-negotiable non-weapon space-launch safety line (CB-03)."""


class ThrustCurveValidationError(SpaceVehicleError):
    """Thrust-curve import failed V5 provenance or physical table validation."""


def _standard_gravity(bodies_directory: Path | None = None) -> Quantity:
    """CODATA 2018 standard acceleration of gravity `g0` [m/s^2] loaded from `data/bodies/earth.json`."""
    return load_body("earth", directory=bodies_directory).gravity


def _check_finite(value: float, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise SpaceVehicleError(f"{name} must be a finite number, got {value!r}")
    f = float(value)
    if not math.isfinite(f):
        raise SpaceVehicleError(f"{name} must be finite, got {value!r}")
    return f


def _check_positive(value: float, name: str) -> float:
    f = _check_finite(value, name)
    if f <= 0.0:
        raise SpaceVehicleError(f"{name} must be > 0, got {f}")
    return f


def _check_non_negative(value: float, name: str) -> float:
    f = _check_finite(value, name)
    if f < 0.0:
        raise SpaceVehicleError(f"{name} must be >= 0, got {f}")
    return f


def _normalize_vec3(v: Vec3, name: str = "direction") -> Vec3:
    if len(v) != 3:
        raise SpaceVehicleError(f"{name} must be a 3-tuple, got {v!r}")
    x, y, z = (_check_finite(v[0], f"{name}[0]"), _check_finite(v[1], f"{name}[1]"), _check_finite(v[2], f"{name}[2]"))
    norm = math.sqrt(x * x + y * y + z * z)
    if norm <= 0.0:
        raise SpaceVehicleError(f"{name} must be non-zero")
    return (x / norm, y / norm, z / norm)


def check_non_weapon_text(*texts: str, location: str = "space.vehicle") -> None:
    """Reject weapon names, missile/launcher terms, warhead/fuze, guidance, or propellant chemistry (CB-03).

    Fail-closed, zero bypass parameters. Raises `SpaceSafetyLineError`.
    """
    for raw in texts:
        if not raw:
            continue
        if has_real_weapon_designation(raw):
            raise SpaceSafetyLineError(
                f"{location}: 실존 무기 명칭·제식 번호 입력은 허용되지 않습니다(CB-03 안전선): {raw!r}"
            )
        if _FORBIDDEN_SPACE_WEAPON_RE.search(raw):
            raise SpaceSafetyLineError(
                f"{location}: 비무기 우주발사체·모형로켓 범위 밖(미사일·런처·유도·표적·탄두·신관·추진제 화학) 입력은 거부합니다(CB-03 안전선): {raw!r}"
            )
        decision = DEFAULT_SAFETY_GUARD.check_text(raw, location=location)
        if not decision.allowed:
            raise SpaceSafetyLineError(
                f"{location}: 안전선(CB-03) 위반으로 거부합니다: {decision.refusal_message}"
            )


# ---------------------------------------------------------------------------
# Badged output wrapper (V1 / V5)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BadgedValue:
    """One scalar physical output carrying unit, badge (`sim|cite|declared|estimate`), source, and input badges."""

    value: float
    unit: Unit
    badge: Badge
    source: Source
    inputs: tuple[InputBadges, ...] = ()

    def to_quantity(self) -> Quantity:
        """Convert to `kinetra_core.Quantity` for strict V5 provenance serialization."""
        return Quantity(value=self.value, unit=self.unit, badge=self.badge, source=self.source)


def _merge_input_badges(inputs: Iterable[tuple[str, Iterable[Badge]]]) -> tuple[InputBadges, ...]:
    merged: dict[str, set[Badge]] = {}
    for name, badges in inputs:
        merged.setdefault(name, set()).update(badges)
    return tuple(
        InputBadges(name, tuple(sorted(bs, key=BADGE_STRENGTH.index)))
        for name, bs in merged.items()
        if bs
    )


def _analytic_source(ref: str, badge: Badge, *, locator: str | None = None, url: str | None = None) -> Source:
    if badge is Badge.CITE:
        return Source(ref=ref, locator=locator or "derived from cited inputs", url=url)
    return Source(ref=ref)


def _badged(
    value: float,
    unit: Unit,
    *,
    ref: str,
    inputs: Iterable[tuple[str, Iterable[Badge]]],
    badge_override: Badge | None = None,
) -> BadgedValue:
    rows = _merge_input_badges(inputs)
    if badge_override is not None:
        b = badge_override
    else:
        all_badges = [x for r in rows for x in r.badges]
        b = weakest(all_badges) if all_badges else Badge.ESTIMATE
    return BadgedValue(
        value=float(value),
        unit=unit,
        badge=b,
        source=_analytic_source(ref, b),
        inputs=rows,
    )


def _coerce_quantity(
    val: Quantity | float | int,
    unit: Unit,
    *,
    name: str,
    positive: bool = False,
    non_negative: bool = False,
    default_badge: Badge = Badge.DECLARED,
    default_source: Source | None = None,
) -> Quantity:
    """Accept either a `Quantity` (checked for unit and range) or a bare numeric input wrapped as `declared`."""
    if isinstance(val, Quantity):
        if val.unit is not unit:
            raise SpaceVehicleError(f"{name} unit must be {unit.value!r}, got {val.unit.value!r}")
        num = _check_finite(val.value, name)
        q = val
    else:
        num = _check_finite(val, name)
        src = default_source or Source(ref=f"user-declared {name} for SP-02 vehicle model")
        q = Quantity(value=num, unit=unit, badge=default_badge, source=src)
    if positive:
        _check_positive(num, name)
    elif non_negative:
        _check_non_negative(num, name)
    return q


# ---------------------------------------------------------------------------
# ThrustCurve table model & validated JSON / RASP `.eng` importers (V5)
# ---------------------------------------------------------------------------

THRUST_CURVES_DIR = Path(__file__).resolve().parents[5] / "data" / "space" / "thrust_curves"


@dataclass(frozen=True)
class ThrustCurveTable:
    """Validated piecewise-linear time-thrust table [s -> N] with V5 provenance and exact integration.

    - Time points strictly increasing, starting at `t >= 0` (typically `t = 0`), thrusts `>= 0`.
    - No extrapolation: outside `[times[0], times[-1]]`, `thrust_at(t)` returns `0.0` N.
    - Total impulse `I_tot = int F(t) dt` is computed by exact trapezoidal integration over segments.
    - Effective exhaust velocity `v_e = I_tot / propellant_mass` (when `propellant_mass` is given) or
      from an explicit `isp_s` when the curve is coupled with a stage.
    """

    id: str
    name: str
    impulse_class: str
    times_s: tuple[float, ...]
    thrusts_n: tuple[float, ...]
    badge: Badge
    source: Source
    propellant_mass_kg: float | None = None
    dry_mass_kg: float | None = None
    diameter_m: float | None = None
    length_m: float | None = None

    def __post_init__(self) -> None:
        if not self.id or not self.id.strip():
            raise ThrustCurveValidationError("thrust curve id must be non-empty")
        if not self.name or not self.name.strip():
            raise ThrustCurveValidationError("thrust curve name must be non-empty")
        check_non_weapon_text(
            self.id,
            self.name,
            self.impulse_class,
            self.source.ref,
            self.source.locator or "",
            location=f"thrust_curve:{self.id}",
        )
        # Validate V5 badge + source via kinetra_core.Curve
        if len(self.times_s) != len(self.thrusts_n) or len(self.times_s) < 2:
            raise ThrustCurveValidationError(
                f"thrust curve {self.id!r} needs at least 2 (time, thrust) points of equal length"
            )
        pts: list[CurvePoint] = []
        for idx, (t, f) in enumerate(zip(self.times_s, self.thrusts_n)):
            tf = _check_non_negative(t, f"times_s[{idx}]")
            ff = _check_non_negative(f, f"thrusts_n[{idx}]")
            pts.append(CurvePoint(x=tf, y=ff))
        try:
            Curve(x_unit=Unit.S, y_unit=Unit.N, points=tuple(pts), badge=self.badge, source=self.source)
        except Exception as exc:
            raise ThrustCurveValidationError(f"thrust curve {self.id!r} failed V5/Curve validation: {exc}") from exc

        if self.total_impulse_n_s <= 0.0:
            raise ThrustCurveValidationError(f"thrust curve {self.id!r} must have positive total impulse")
        if self.propellant_mass_kg is not None:
            _check_positive(self.propellant_mass_kg, "propellant_mass_kg")
        if self.dry_mass_kg is not None:
            _check_non_negative(self.dry_mass_kg, "dry_mass_kg")
        if self.diameter_m is not None:
            _check_positive(self.diameter_m, "diameter_m")
        if self.length_m is not None:
            _check_positive(self.length_m, "length_m")

    @property
    def start_time_s(self) -> float:
        return self.times_s[0]

    @property
    def burn_time_s(self) -> float:
        return self.times_s[-1]

    @property
    def peak_thrust_n(self) -> float:
        return max(self.thrusts_n)

    @property
    def total_impulse_n_s(self) -> float:
        return self.impulse_between(self.times_s[0], self.times_s[-1])

    @property
    def average_thrust_n(self) -> float:
        span = self.times_s[-1] - self.times_s[0]
        return self.total_impulse_n_s / span if span > 0.0 else 0.0

    def thrust_at(self, t_local: float) -> float:
        """Exact piecewise-linear thrust [N] at local burn time `t_local` [s]. Returns 0 outside `[t_0, t_end]`."""
        t = _check_finite(t_local, "t_local")
        ts, fs = self.times_s, self.thrusts_n
        if t < ts[0] or t > ts[-1]:
            return 0.0
        i = bisect.bisect_right(ts, t)
        if i == len(ts):
            return fs[-1]
        t0, t1 = ts[i - 1], ts[i]
        f0, f1 = fs[i - 1], fs[i]
        frac = (t - t0) / (t1 - t0)
        return f0 * (1.0 - frac) + f1 * frac

    def impulse_between(self, t_a: float, t_b: float) -> float:
        """Exact integral `int_{t_a}^{t_b} F(tau) dtau` [N*s] over local burn time."""
        a = _check_finite(t_a, "t_a")
        b = _check_finite(t_b, "t_b")
        if b <= a:
            return 0.0
        ts, fs = self.times_s, self.thrusts_n
        lo = max(a, ts[0])
        hi = min(b, ts[-1])
        if hi <= lo:
            return 0.0
        total = 0.0
        for i in range(len(ts) - 1):
            seg_lo = max(lo, ts[i])
            seg_hi = min(hi, ts[i + 1])
            if seg_hi <= seg_lo:
                continue
            f_lo = self.thrust_at(seg_lo)
            f_hi = self.thrust_at(seg_hi)
            total += 0.5 * (f_lo + f_hi) * (seg_hi - seg_lo)
        return total

    def impulse_until(self, t_local: float) -> float:
        """Exact cumulative impulse [N*s] from `times_s[0]` up to `t_local`."""
        return self.impulse_between(self.times_s[0], t_local)

    def to_core_curve(self) -> Curve:
        """Return a `kinetra_core.Curve` carrying this table's points, badge, and source."""
        return Curve(
            x_unit=Unit.S,
            y_unit=Unit.N,
            points=tuple(CurvePoint(x=t, y=f) for t, f in zip(self.times_s, self.thrusts_n)),
            badge=self.badge,
            source=self.source,
        )


def _validate_provenance_payload(raw: Mapping[str, Any], *, context: str) -> tuple[Badge, Source]:
    if "badge" not in raw or raw["badge"] is None:
        raise ThrustCurveValidationError(f"{context}: missing required 'badge' (V5)")
    if "source" not in raw or raw["source"] is None:
        raise ThrustCurveValidationError(f"{context}: missing required 'source' (V5)")
    try:
        badge = Badge(raw["badge"])
    except ValueError as exc:
        raise ThrustCurveValidationError(f"{context}: invalid badge {raw['badge']!r}: {exc}") from exc
    if not isinstance(raw["source"], Mapping):
        raise ThrustCurveValidationError(f"{context}: 'source' must be an object with 'ref'")
    try:
        source = Source.model_validate(raw["source"])
    except Exception as exc:
        raise ThrustCurveValidationError(f"{context}: invalid source: {exc}") from exc
    if badge is Badge.CITE and not (source.locator or source.url):
        raise ThrustCurveValidationError(f"{context}: cited thrust curve must include source.locator or source.url")
    return badge, source


def load_thrust_curve_json(path_or_data: Path | str | Mapping[str, Any]) -> ThrustCurveTable:
    """Load and validate a ThrustCurve JSON file or mapping. Rejects missing/placeholder sources (V5)."""
    if isinstance(path_or_data, Mapping):
        raw = path_or_data
        ctx = str(raw.get("id", "<mapping>"))
    else:
        p = Path(path_or_data)
        ctx = str(p)
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ThrustCurveValidationError(f"{ctx}: failed to read JSON: {exc}") from exc
        if not isinstance(raw, Mapping):
            raise ThrustCurveValidationError(f"{ctx}: thrust curve JSON root must be an object")

    badge, source = _validate_provenance_payload(raw, context=ctx)
    points = raw.get("points")
    if not isinstance(points, Sequence) or isinstance(points, (str, bytes)) or len(points) < 2:
        raise ThrustCurveValidationError(
            f"{ctx}: 'points' must be a list of at least 2 [time_s, thrust_n] or {{t, thrust_n}} items"
        )

    times: list[float] = []
    thrusts: list[float] = []
    for idx, pt in enumerate(points):
        if isinstance(pt, Mapping):
            t_val = pt.get("t", pt.get("time_s", pt.get("x")))
            f_val = pt.get("thrust_n", pt.get("f", pt.get("y")))
        elif isinstance(pt, Sequence) and not isinstance(pt, (str, bytes)) and len(pt) == 2:
            t_val, f_val = pt[0], pt[1]
        else:
            raise ThrustCurveValidationError(f"{ctx}: invalid point at index {idx}: {pt!r}")
        if t_val is None or f_val is None:
            raise ThrustCurveValidationError(f"{ctx}: missing time or thrust at index {idx}")
        times.append(_check_non_negative(t_val, f"{ctx}.points[{idx}].t"))
        thrusts.append(_check_non_negative(f_val, f"{ctx}.points[{idx}].thrust_n"))

    curve_id = str(raw.get("id", "")).strip()
    name = str(raw.get("name", curve_id)).strip()
    impulse_class = str(raw.get("impulse_class", "custom")).strip()

    def _opt_float(key: str) -> float | None:
        v = raw.get(key)
        return None if v is None else _check_finite(v, f"{ctx}.{key}")

    return ThrustCurveTable(
        id=curve_id,
        name=name,
        impulse_class=impulse_class,
        times_s=tuple(times),
        thrusts_n=tuple(thrusts),
        badge=badge,
        source=source,
        propellant_mass_kg=_opt_float("propellant_mass_kg"),
        dry_mass_kg=_opt_float("dry_mass_kg"),
        diameter_m=_opt_float("diameter_m"),
        length_m=_opt_float("length_m"),
    )


def parse_rasp_eng(
    text: str,
    *,
    badge: Badge | None = None,
    source: Source | Mapping[str, Any] | None = None,
    curve_id: str | None = None,
) -> ThrustCurveTable:
    """Import a ThrustCurve RASP `.eng` text motor file with mandatory V5 provenance.

    RASP `.eng` format:
    - Comment lines begin with `;`
    - Header line: `<designation> <diameter_mm> <length_mm> <delays> <prop_weight_kg> <total_weight_kg> <manufacturer>`
    - Data lines: `<time_s> <thrust_n>` (if the first point has `t > 0`, `(0.0, 0.0)` is prepended per RASP spec)

    Missing `badge` or `source` is strictly rejected (`ThrustCurveValidationError`).
    """
    if badge is None or source is None:
        raise ThrustCurveValidationError("RASP .eng import requires explicit V5 'badge' and 'source'")
    try:
        src_obj = source if isinstance(source, Source) else Source.model_validate(source)
    except Exception as exc:
        raise ThrustCurveValidationError(f"RASP .eng import invalid source: {exc}") from exc
    if badge is Badge.CITE and not (src_obj.locator or src_obj.url):
        raise ThrustCurveValidationError("cited RASP .eng import requires source.locator or source.url")

    data_lines = [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith(";")
    ]
    if len(data_lines) < 2:
        raise ThrustCurveValidationError("RASP .eng input must contain a header line and thrust data points")

    header = data_lines[0].split()
    if len(header) < 7:
        raise ThrustCurveValidationError(
            f"RASP .eng header must have at least 7 fields (designation dia len delays prop_kg total_kg mfr), got {len(header)}"
        )
    designation = header[0]
    diameter_m = _check_positive(float(header[1]), "diameter_mm") / 1000.0
    length_m = _check_positive(float(header[2]), "length_mm") / 1000.0
    prop_kg = _check_positive(float(header[4]), "prop_weight_kg")
    total_kg = _check_positive(float(header[5]), "total_weight_kg")
    if total_kg < prop_kg:
        raise ThrustCurveValidationError(
            f"RASP .eng total_weight_kg ({total_kg}) < prop_weight_kg ({prop_kg})"
        )
    dry_kg = total_kg - prop_kg
    manufacturer = " ".join(header[6:])

    times: list[float] = []
    thrusts: list[float] = []
    for line_no, line in enumerate(data_lines[1:], start=2):
        parts = line.split()
        if len(parts) < 2:
            raise ThrustCurveValidationError(f"RASP .eng data line {line_no} needs '<time_s> <thrust_n>', got {line!r}")
        t_val = _check_non_negative(float(parts[0]), f"line {line_no} time_s")
        f_val = _check_non_negative(float(parts[1]), f"line {line_no} thrust_n")
        times.append(t_val)
        thrusts.append(f_val)

    if times[0] > 0.0:
        times.insert(0, 0.0)
        thrusts.insert(0, 0.0)

    impulse_class = designation[0].upper() if designation and designation[0].isalpha() else "custom"
    cid = curve_id or re.sub(r"[^a-z0-9_-]+", "_", f"{manufacturer}_{designation}".lower()).strip("_")
    return ThrustCurveTable(
        id=cid,
        name=f"{manufacturer} {designation}".strip(),
        impulse_class=impulse_class,
        times_s=tuple(times),
        thrusts_n=tuple(thrusts),
        badge=badge,
        source=src_obj,
        propellant_mass_kg=prop_kg,
        dry_mass_kg=dry_kg,
        diameter_m=diameter_m,
        length_m=length_m,
    )


@cache
def load_preset_thrust_curve(curve_id: str, *, directory: Path | None = None) -> ThrustCurveTable:
    """Load a bundled preset curve from `data/space/thrust_curves/<curve_id>.json`."""
    base = THRUST_CURVES_DIR if directory is None else Path(directory)
    path = base / f"{curve_id}.json"
    if not path.is_file():
        raise ThrustCurveValidationError(f"thrust curve preset {curve_id!r} not found at {path}")
    return load_thrust_curve_json(path)


# ---------------------------------------------------------------------------
# Fairing, Stage, SeparationEvent, and Vehicle models
# ---------------------------------------------------------------------------


class SeparationKind(StrEnum):
    STAGE = "stage"
    FAIRING = "fairing"


@dataclass(frozen=True)
class Fairing:
    """Payload fairing jettisoned at `jettison_time_s` [s]."""

    mass: Quantity | float
    jettison_time_s: Quantity | float
    id: str = "fairing"
    name: str = "Payload Fairing"

    def __post_init__(self) -> None:
        if not self.id or not self.id.strip():
            raise SpaceVehicleError("fairing id must be non-empty")
        check_non_weapon_text(self.id, self.name, location=f"fairing:{self.id}")
        q_mass = _coerce_quantity(self.mass, Unit.KG, name="fairing.mass", non_negative=True)
        q_time = _coerce_quantity(self.jettison_time_s, Unit.S, name="fairing.jettison_time_s", non_negative=True)
        object.__setattr__(self, "mass", q_mass)
        object.__setattr__(self, "jettison_time_s", q_time)

    @property
    def mass_kg(self) -> float:
        assert isinstance(self.mass, Quantity)
        return self.mass.value

    @property
    def jettison_s(self) -> float:
        assert isinstance(self.jettison_time_s, Quantity)
        return self.jettison_time_s.value


@dataclass(frozen=True)
class Stage:
    """One rocket stage: dry mass, propellant mass, and either constant `isp_s` (+ `rated_thrust_n` or `burn_time_s`)
    or a time-thrust `thrust_curve` (`ThrustCurveTable`).

    Two propulsion definitions are supported:
    1. **Constant-Isp stage**: `isp_s` (> 0) plus `rated_thrust_n` (> 0) or `burn_time_s` (> 0).
       - `v_e = isp_s * g0` (with `g0` loaded from `data/bodies/earth.json`).
       - `mdot = rated_thrust_n / v_e` (or `propellant_mass / burn_time_s`, giving `rated_thrust_n = mdot * v_e`).
    2. **Thrust-curve stage**: `thrust_curve: ThrustCurveTable`.
       - `F(t)` follows the piecewise-linear table over `[0, curve.burn_time_s]`.
       - If `isp_s` is omitted, effective exhaust velocity is derived consistently from total impulse and
         propellant mass: `v_e = I_tot / propellant_mass` (so propellant is conserved exactly over the burn:
         `mdot(t) = F(t) / v_e` integrates to `propellant_mass`).
       - If `isp_s` is provided alongside `thrust_curve`, mass flow is `F(t) / (isp_s * g0)` capped so
         propellant never goes below 0 (consistent with `kinetra_engine.parts.thruster.burn`).

    `separation_delay_s` is the coast delay [s] between this stage's burnout and its separation
    (ignored for the final / payload stage, which is never jettisoned unless explicitly separated).
    """

    dry_mass: Quantity | float
    propellant_mass: Quantity | float
    isp_s: Quantity | float | None = None
    rated_thrust_n: Quantity | float | None = None
    burn_time_s: Quantity | float | None = None
    thrust_curve: ThrustCurveTable | None = None
    id: str = "stage"
    name: str = "Stage"
    separation_delay_s: float = 0.0
    bodies_directory: Path | None = None

    def __post_init__(self) -> None:
        if not self.id or not self.id.strip():
            raise SpaceVehicleError("stage id must be non-empty")
        check_non_weapon_text(self.id, self.name, location=f"stage:{self.id}")

        q_dry = _coerce_quantity(self.dry_mass, Unit.KG, name=f"{self.id}.dry_mass", positive=True)
        q_prop = _coerce_quantity(self.propellant_mass, Unit.KG, name=f"{self.id}.propellant_mass", non_negative=True)
        _check_non_negative(self.separation_delay_s, f"{self.id}.separation_delay_s")

        q_isp = (
            None
            if self.isp_s is None
            else _coerce_quantity(self.isp_s, Unit.S, name=f"{self.id}.isp_s", positive=True)
        )
        q_thrust = (
            None
            if self.rated_thrust_n is None
            else _coerce_quantity(self.rated_thrust_n, Unit.N, name=f"{self.id}.rated_thrust_n", positive=True)
        )
        q_burn = (
            None
            if self.burn_time_s is None
            else _coerce_quantity(self.burn_time_s, Unit.S, name=f"{self.id}.burn_time_s", positive=True)
        )

        if self.thrust_curve is None:
            if q_isp is None:
                raise SpaceVehicleError(f"stage {self.id!r} requires either 'isp_s' or 'thrust_curve'")
            if q_prop.value > 0.0 and q_thrust is None and q_burn is None:
                raise SpaceVehicleError(
                    f"stage {self.id!r} with constant isp_s and propellant > 0 requires 'rated_thrust_n' or 'burn_time_s'"
                )
            if q_thrust is not None and q_burn is not None:
                g0 = _standard_gravity(self.bodies_directory).value
                ve = q_isp.value * g0
                expected_burn = (q_prop.value * ve) / q_thrust.value
                if not math.isclose(q_burn.value, expected_burn, rel_tol=1e-6, abs_tol=1e-9):
                    raise SpaceVehicleError(
                        f"stage {self.id!r} inconsistent rated_thrust_n ({q_thrust.value} N) and burn_time_s ({q_burn.value} s): "
                        f"m_p * Isp * g0 / F = {expected_burn:.6g} s"
                    )
        else:
            if not isinstance(self.thrust_curve, ThrustCurveTable):
                raise SpaceVehicleError(f"stage {self.id!r}: thrust_curve must be a ThrustCurveTable")
            if q_prop.value <= 0.0:
                raise SpaceVehicleError(f"stage {self.id!r} with thrust_curve must have propellant_mass > 0")

        object.__setattr__(self, "dry_mass", q_dry)
        object.__setattr__(self, "propellant_mass", q_prop)
        object.__setattr__(self, "isp_s", q_isp)
        object.__setattr__(self, "rated_thrust_n", q_thrust)
        object.__setattr__(self, "burn_time_s", q_burn)

    @property
    def dry_mass_kg(self) -> float:
        assert isinstance(self.dry_mass, Quantity)
        return self.dry_mass.value

    @property
    def propellant_mass_kg(self) -> float:
        assert isinstance(self.propellant_mass, Quantity)
        return self.propellant_mass.value

    @property
    def wet_mass_kg(self) -> float:
        return self.dry_mass_kg + self.propellant_mass_kg

    @property
    def exhaust_velocity_m_s(self) -> float:
        """Effective exhaust velocity `v_e` [m/s]."""
        g0 = _standard_gravity(self.bodies_directory).value
        if self.isp_s is not None:
            assert isinstance(self.isp_s, Quantity)
            return self.isp_s.value * g0
        assert self.thrust_curve is not None
        return self.thrust_curve.total_impulse_n_s / self.propellant_mass_kg

    @property
    def effective_isp_s(self) -> float:
        """Effective specific impulse `Isp = v_e / g0` [s]."""
        g0 = _standard_gravity(self.bodies_directory).value
        return self.exhaust_velocity_m_s / g0

    @property
    def effective_burn_time_s(self) -> float:
        """Duration [s] from ignition until propellant depletion or thrust-curve end."""
        if self.propellant_mass_kg <= 0.0:
            return 0.0
        if self.thrust_curve is not None:
            if self.isp_s is None:
                return self.thrust_curve.burn_time_s
            ve = self.exhaust_velocity_m_s
            max_imp = self.propellant_mass_kg * ve
            if self.thrust_curve.total_impulse_n_s <= max_imp:
                return self.thrust_curve.burn_time_s
            lo, hi = self.thrust_curve.start_time_s, self.thrust_curve.burn_time_s
            for _ in range(80):
                mid = 0.5 * (lo + hi)
                if self.thrust_curve.impulse_until(mid) >= max_imp:
                    hi = mid
                else:
                    lo = mid
            return 0.5 * (lo + hi)
        if self.burn_time_s is not None:
            assert isinstance(self.burn_time_s, Quantity)
            return self.burn_time_s.value
        assert isinstance(self.rated_thrust_n, Quantity)
        return (self.propellant_mass_kg * self.exhaust_velocity_m_s) / self.rated_thrust_n.value

    @property
    def peak_thrust_n(self) -> float:
        if self.propellant_mass_kg <= 0.0:
            return 0.0
        if self.thrust_curve is not None:
            return self.thrust_curve.peak_thrust_n
        if self.rated_thrust_n is not None:
            assert isinstance(self.rated_thrust_n, Quantity)
            return self.rated_thrust_n.value
        assert isinstance(self.burn_time_s, Quantity)
        return (self.propellant_mass_kg * self.exhaust_velocity_m_s) / self.burn_time_s.value

    @property
    def total_impulse_n_s(self) -> float:
        if self.propellant_mass_kg <= 0.0:
            return 0.0
        if self.thrust_curve is not None:
            return min(
                self.thrust_curve.total_impulse_n_s,
                self.propellant_mass_kg * self.exhaust_velocity_m_s,
            )
        return self.propellant_mass_kg * self.exhaust_velocity_m_s

    @property
    def propellant_burned_total_kg(self) -> float:
        if self.propellant_mass_kg <= 0.0:
            return 0.0
        return min(self.propellant_mass_kg, self.total_impulse_n_s / self.exhaust_velocity_m_s)

    def thrust_at_local(self, t_local: float) -> float:
        """Thrust [N] at local burn time `t_local` since stage ignition."""
        t = _check_finite(t_local, "t_local")
        tb = self.effective_burn_time_s
        if self.propellant_mass_kg <= 0.0 or t < 0.0 or t > tb:
            return 0.0
        if self.thrust_curve is not None:
            return self.thrust_curve.thrust_at(t)
        return self.peak_thrust_n

    def propellant_burned_at_local(self, t_local: float) -> float:
        """Cumulative propellant burned [kg] up to local burn time `t_local`."""
        t = _check_finite(t_local, "t_local")
        if self.propellant_mass_kg <= 0.0 or t <= 0.0:
            return 0.0
        tb = self.effective_burn_time_s
        if t >= tb:
            return self.propellant_burned_total_kg
        if self.thrust_curve is not None:
            imp = self.thrust_curve.impulse_until(t)
            return min(self.propellant_mass_kg, imp / self.exhaust_velocity_m_s)
        return self.propellant_mass_kg * (t / tb)

    def propellant_remaining_at_local(self, t_local: float) -> float:
        return max(0.0, self.propellant_mass_kg - self.propellant_burned_at_local(t_local))

    def propulsion_badges(self) -> tuple[Badge, ...]:
        badges: list[Badge] = []
        if self.thrust_curve is not None:
            badges.append(self.thrust_curve.badge)
        if self.isp_s is not None:
            assert isinstance(self.isp_s, Quantity)
            badges.append(self.isp_s.badge)
            badges.append(_standard_gravity(self.bodies_directory).badge)
        if self.rated_thrust_n is not None:
            assert isinstance(self.rated_thrust_n, Quantity)
            badges.append(self.rated_thrust_n.badge)
        if self.burn_time_s is not None:
            assert isinstance(self.burn_time_s, Quantity)
            badges.append(self.burn_time_s.badge)
        return tuple(badges)

    def mass_badges(self) -> tuple[Badge, ...]:
        assert isinstance(self.dry_mass, Quantity)
        assert isinstance(self.propellant_mass, Quantity)
        return (self.dry_mass.badge, self.propellant_mass.badge)


@dataclass(frozen=True)
class StageSchedule:
    """Computed timeline [s] for one stage in a serial-staged `Vehicle`."""

    stage_index: int
    stage_id: str
    ignition_s: float
    burnout_s: float
    separation_s: float | None  # None for final stage (never jettisoned)


@dataclass(frozen=True)
class SeparationEvent:
    """One instantaneous jettison event (spent stage dry mass or payload fairing) in chronological order."""

    time_s: float
    kind: SeparationKind
    component_id: str
    dropped_mass_kg: float
    mass_before_kg: float
    mass_after_kg: float
    badge: Badge
    source: Source


@dataclass(frozen=True)
class StageDeltaV:
    """Exact Tsiolkovsky delta-v contribution of one stage."""

    stage_index: int
    stage_id: str
    m0_kg: float
    m1_kg: float
    exhaust_velocity_m_s: float
    delta_v: BadgedValue


@dataclass(frozen=True)
class DeltaVReport:
    """Per-stage and total Tsiolkovsky ideal delta-v report with V5 badges."""

    stages: tuple[StageDeltaV, ...]
    total_delta_v: BadgedValue
    total_propellant_burned_kg: BadgedValue
    assumptions: tuple[str, ...] = VEHICLE_ASSUMPTIONS


@dataclass(frozen=True)
class VehicleTWRReport:
    """Initial liftoff and per-stage ignition thrust-to-weight ratios on a planet from `data/bodies/*.json`."""

    planet: str
    gravity: Quantity
    liftoff_twr: BadgedValue
    stage_ignition_twrs: tuple[tuple[str, BadgedValue], ...]
    burn_times: tuple[tuple[str, BadgedValue], ...]
    assumptions: tuple[str, ...] = VEHICLE_ASSUMPTIONS


@dataclass(frozen=True)
class NecessaryBoundCheck:
    """Consistency check against #577 `thruster_bound` necessary-condition upper bounds.

    When a requested mission requirement (`required_delta_v_m_s` or `required_altitude_m`) strictly
    exceeds the exact physical upper bound (`max_delta_v_m_s` or Goddard vertical height bound),
    `verdict` is `INFEASIBLE_NECESSARY_CONDITION`. Otherwise `verdict` is `None` (necessary condition
    not violated; full trajectory simulation is still required per V1).
    """

    status: Literal["passed", "infeasible"]
    verdict: Literal["INFEASIBLE_NECESSARY_CONDITION"] | None
    planet: str
    gravity_m_s2: float
    required_delta_v_m_s: float | None
    max_delta_v_m_s: BadgedValue
    required_altitude_m: float | None
    goddard_altitude_bound_m: BadgedValue | None
    impulsive_altitude_bound_m: BadgedValue | None
    reason_ko: str
    assumptions: tuple[str, ...] = VEHICLE_ASSUMPTIONS


@dataclass(frozen=True)
class Vehicle:
    """Serial multi-stage launch vehicle or model rocket with optional payload fairing.

    `stages` are ordered from first-to-ignite (booster, index 0) to final upper stage (index -1).
    Stage `i` ignites immediately after stage `i-1` separates (`burnout_{i-1} + separation_delay_{i-1}`).
    The final stage burns out and remains attached (it is the payload/upper stage).
    If a `fairing` is present, its mass is carried until `t >= fairing.jettison_s`, when it drops
    instantaneously.
    """

    stages: tuple[Stage, ...]
    fairing: Fairing | None = None
    id: str = "vehicle"
    name: str = "Launch Vehicle"
    payload_mass: Quantity | float = 0.0
    bodies_directory: Path | None = None

    def __post_init__(self) -> None:
        if not self.id or not self.id.strip():
            raise SpaceVehicleError("vehicle id must be non-empty")
        check_non_weapon_text(self.id, self.name, location=f"vehicle:{self.id}")
        stages_tuple = tuple(self.stages)
        if not stages_tuple:
            raise SpaceVehicleError("vehicle must have at least one stage")
        seen_ids: set[str] = set()
        for s in stages_tuple:
            if not isinstance(s, Stage):
                raise SpaceVehicleError(f"expected Stage, got {type(s).__name__}")
            if s.id in seen_ids:
                raise SpaceVehicleError(f"duplicate stage id {s.id!r} in vehicle {self.id!r}")
            seen_ids.add(s.id)
        if self.fairing is not None:
            if not isinstance(self.fairing, Fairing):
                raise SpaceVehicleError(f"expected Fairing, got {type(self.fairing).__name__}")
            if self.fairing.id in seen_ids:
                raise SpaceVehicleError(f"fairing id {self.fairing.id!r} collides with a stage id")
        q_payload = _coerce_quantity(self.payload_mass, Unit.KG, name=f"{self.id}.payload_mass", non_negative=True)
        object.__setattr__(self, "stages", stages_tuple)
        object.__setattr__(self, "payload_mass", q_payload)

    @property
    def payload_mass_kg(self) -> float:
        assert isinstance(self.payload_mass, Quantity)
        return self.payload_mass.value

    def stage_schedules(self) -> tuple[StageSchedule, ...]:
        """Chronological ignition, burnout, and separation schedule for every stage."""
        schedules: list[StageSchedule] = []
        t_cur = 0.0
        last_idx = len(self.stages) - 1
        for idx, stage in enumerate(self.stages):
            t_ign = t_cur
            t_bo = t_ign + stage.effective_burn_time_s
            if idx < last_idx:
                t_sep: float | None = t_bo + stage.separation_delay_s
                t_cur = t_sep
            else:
                t_sep = None
                t_cur = t_bo
            schedules.append(
                StageSchedule(
                    stage_index=idx,
                    stage_id=stage.id,
                    ignition_s=t_ign,
                    burnout_s=t_bo,
                    separation_s=t_sep,
                )
            )
        return tuple(schedules)

    @property
    def total_burn_duration_s(self) -> float:
        return self.stage_schedules()[-1].burnout_s

    def _raw_mass_at(self, t: float, *, right_continuous: bool = True) -> float:
        """Exact vehicle mass [kg] at time `t`.

        With `right_continuous=True` (default): a separation at time `t_sep` has ALREADY happened at `t == t_sep`.
        With `right_continuous=False`: mass immediately BEFORE any separation at `t == t_sep`.
        """
        tf = _check_finite(t, "t")
        total = self.payload_mass_kg
        if self.fairing is not None:
            dropped = tf >= self.fairing.jettison_s if right_continuous else tf > self.fairing.jettison_s
            if not dropped:
                total += self.fairing.mass_kg

        for stage, sched in zip(self.stages, self.stage_schedules()):
            if sched.separation_s is not None:
                separated = tf >= sched.separation_s if right_continuous else tf > sched.separation_s
                if separated:
                    continue
            total += stage.dry_mass_kg
            if tf <= sched.ignition_s:
                total += stage.propellant_mass_kg
            elif tf >= sched.burnout_s:
                total += stage.propellant_mass_kg - stage.propellant_burned_total_kg
            else:
                total += stage.propellant_remaining_at_local(tf - sched.ignition_s)
        return total

    def _raw_thrust_at(self, t: float) -> float:
        """Total instantaneous thrust [N] at time `t`."""
        tf = _check_finite(t, "t")
        if tf < 0.0:
            return 0.0
        schedules = self.stage_schedules()
        for stage, sched in zip(self.stages, schedules):
            if sched.ignition_s <= tf < sched.burnout_s:
                return stage.thrust_at_local(tf - sched.ignition_s)
            if sched.separation_s is None and tf == sched.burnout_s and sched.burnout_s > sched.ignition_s:
                return stage.thrust_at_local(tf - sched.ignition_s)
        return 0.0

    def _all_mass_badges(self) -> list[tuple[str, Iterable[Badge]]]:
        assert isinstance(self.payload_mass, Quantity)
        items: list[tuple[str, Iterable[Badge]]] = [("payload_mass", (self.payload_mass.badge,))]
        if self.fairing is not None:
            assert isinstance(self.fairing.mass, Quantity)
            items.append(("fairing_mass", (self.fairing.mass.badge,)))
        for s in self.stages:
            items.append((f"{s.id}_mass", s.mass_badges()))
        return items

    def _all_propulsion_badges(self) -> list[tuple[str, Iterable[Badge]]]:
        return [(f"{s.id}_propulsion", s.propulsion_badges()) for s in self.stages]

    def mass_at(self, t: float) -> BadgedValue:
        """Instantaneous vehicle mass [kg] at mission elapsed time `t` [s], with V5 badge."""
        m = self._raw_mass_at(t, right_continuous=True)
        return _badged(
            m,
            Unit.KG,
            ref=f"SP-02 vehicle {self.id!r} variable mass at t={t:.6g} s",
            inputs=[*self._all_mass_badges(), *self._all_propulsion_badges()],
        )

    def thrust_at(self, t: float) -> BadgedValue:
        """Instantaneous thrust magnitude [N] at mission elapsed time `t` [s], with V5 badge."""
        f = self._raw_thrust_at(t)
        return _badged(
            f,
            Unit.N,
            ref=f"SP-02 vehicle {self.id!r} thrust at t={t:.6g} s",
            inputs=self._all_propulsion_badges(),
        )

    def propellant_burned_at(self, t: float) -> BadgedValue:
        """Cumulative propellant burned across all stages [kg] up to time `t` [s]."""
        tf = _check_finite(t, "t")
        burned = 0.0
        for stage, sched in zip(self.stages, self.stage_schedules()):
            if tf <= sched.ignition_s:
                continue
            elif tf >= sched.burnout_s:
                burned += stage.propellant_burned_total_kg
            else:
                burned += stage.propellant_burned_at_local(tf - sched.ignition_s)
        return _badged(
            burned,
            Unit.KG,
            ref=f"SP-02 vehicle {self.id!r} cumulative propellant burned at t={t:.6g} s",
            inputs=[*self._all_mass_badges(), *self._all_propulsion_badges()],
        )

    def jettisoned_mass_at(self, t: float) -> BadgedValue:
        """Cumulative dry mass jettisoned (spent stages + fairing) [kg] up to and including `t` [s]."""
        tf = _check_finite(t, "t")
        dropped = 0.0
        for ev in self.separation_events():
            if ev.time_s <= tf:
                dropped += ev.dropped_mass_kg
        return _badged(
            dropped,
            Unit.KG,
            ref=f"SP-02 vehicle {self.id!r} cumulative jettisoned mass at t={t:.6g} s",
            inputs=self._all_mass_badges(),
        )

    def separation_events(self) -> tuple[SeparationEvent, ...]:
        """All stage and fairing separation events sorted strictly by `(time_s, kind_order, component_id)`.

        When a stage separation and fairing jettison share the exact same timestamp, stage separation
        is ordered first and sequential `mass_before_kg` / `mass_after_kg` reflect cumulative drops.
        """
        raw_events: list[tuple[float, int, str, SeparationKind, float, tuple[Badge, ...]]] = []
        for stage, sched in zip(self.stages, self.stage_schedules()):
            if sched.separation_s is not None:
                residual = stage.propellant_mass_kg - stage.propellant_burned_total_kg
                dropped = stage.dry_mass_kg + residual
                raw_events.append(
                    (
                        sched.separation_s,
                        0,
                        stage.id,
                        SeparationKind.STAGE,
                        dropped,
                        (*stage.mass_badges(), *stage.propulsion_badges()),
                    )
                )
        if self.fairing is not None:
            assert isinstance(self.fairing.mass, Quantity)
            assert isinstance(self.fairing.jettison_time_s, Quantity)
            raw_events.append(
                (
                    self.fairing.jettison_s,
                    1,
                    self.fairing.id,
                    SeparationKind.FAIRING,
                    self.fairing.mass_kg,
                    (self.fairing.mass.badge, self.fairing.jettison_time_s.badge),
                )
            )

        raw_events.sort(key=lambda item: (item[0], item[1], item[2]))

        events: list[SeparationEvent] = []
        idx = 0
        while idx < len(raw_events):
            t_ev = raw_events[idx][0]
            running_mass = self._raw_mass_at(t_ev, right_continuous=False)
            while idx < len(raw_events) and raw_events[idx][0] == t_ev:
                _, _, comp_id, kind, drop_kg, badges = raw_events[idx]
                after_mass = max(0.0, running_mass - drop_kg)
                b = weakest(badges)
                events.append(
                    SeparationEvent(
                        time_s=t_ev,
                        kind=kind,
                        component_id=comp_id,
                        dropped_mass_kg=drop_kg,
                        mass_before_kg=running_mass,
                        mass_after_kg=after_mass,
                        badge=b,
                        source=_analytic_source(
                            f"SP-02 {kind.value} separation {comp_id!r} at t={t_ev:.6g} s", b
                        ),
                    )
                )
                running_mass = after_mass
                idx += 1
        return tuple(events)

    def force_fn(
        self,
        *,
        direction: Vec3 | Callable[[Any], Vec3] = (0.0, 0.0, 1.0),
    ) -> Callable[[Any], Vec3]:
        """Return a `force_fn(state) -> (fx, fy, fz)` [N] consumable by SP-01's `dynamics.accel(state, planet, vehicle_forces)`.

        `state` is any object exposing `.t` (e.g. SP-01's `State` dataclass). `direction` may be either
        a fixed 3D vector (normalized automatically) or a callable `direction(state) -> (dx, dy, dz)`
        (e.g. gravity-turn / prograde attitude profile, normalized automatically).
        """
        if callable(direction):
            dir_fn = direction

            def _dynamic_force(state: Any) -> Vec3:
                t = float(state.t)
                f = self._raw_thrust_at(t)
                if f == 0.0:
                    return (0.0, 0.0, 0.0)
                ux, uy, uz = _normalize_vec3(dir_fn(state), "direction(state)")
                return (f * ux, f * uy, f * uz)

            return _dynamic_force

        ux, uy, uz = _normalize_vec3(direction, "direction")

        def _fixed_force(state: Any) -> Vec3:
            t = float(state.t)
            f = self._raw_thrust_at(t)
            if f == 0.0:
                return (0.0, 0.0, 0.0)
            return (f * ux, f * uy, f * uz)

        return _fixed_force

    def twr_report(
        self,
        planet: str = "earth",
        *,
        bodies_directory: Path | None = None,
    ) -> VehicleTWRReport:
        """Compute liftoff TWR, per-stage ignition TWR, and burn times on `planet` (loaded from `data/bodies`)."""
        if planet not in BODY_IDS:
            raise SpaceVehicleError(f"unknown planet {planet!r}; expected one of {BODY_IDS}")
        bdir = bodies_directory if bodies_directory is not None else self.bodies_directory
        body = load_body(planet, directory=bdir)
        g = body.gravity

        m_liftoff = self._raw_mass_at(0.0, right_continuous=True)
        f_liftoff = self.stages[0].peak_thrust_n
        liftoff_twr = _badged(
            f_liftoff / (m_liftoff * g.value),
            Unit.ONE,
            ref=f"SP-02 liftoff TWR on {planet} (g from data/bodies/{planet}.json)",
            inputs=[
                ("gravity", (g.badge,)),
                *self._all_mass_badges(),
                ("s0_propulsion", self.stages[0].propulsion_badges()),
            ],
        )

        stage_twrs: list[tuple[str, BadgedValue]] = []
        burn_times: list[tuple[str, BadgedValue]] = []
        for stage, sched in zip(self.stages, self.stage_schedules()):
            m_ign = self._raw_mass_at(sched.ignition_s, right_continuous=True)
            twr = _badged(
                stage.peak_thrust_n / (m_ign * g.value),
                Unit.ONE,
                ref=f"SP-02 stage {stage.id!r} ignition TWR on {planet}",
                inputs=[
                    ("gravity", (g.badge,)),
                    *self._all_mass_badges(),
                    (f"{stage.id}_propulsion", stage.propulsion_badges()),
                ],
            )
            bt = _badged(
                stage.effective_burn_time_s,
                Unit.S,
                ref=f"SP-02 stage {stage.id!r} burn time",
                inputs=[
                    (f"{stage.id}_mass", stage.mass_badges()),
                    (f"{stage.id}_propulsion", stage.propulsion_badges()),
                ],
            )
            stage_twrs.append((stage.id, twr))
            burn_times.append((stage.id, bt))

        return VehicleTWRReport(
            planet=planet,
            gravity=g,
            liftoff_twr=liftoff_twr,
            stage_ignition_twrs=tuple(stage_twrs),
            burn_times=tuple(burn_times),
        )


# ---------------------------------------------------------------------------
# Exact Tsiolkovsky delta-v & #577 thruster_bound consistency check
# ---------------------------------------------------------------------------


def _tsiolkovsky_exact(m0: float, m1: float, ve: float) -> float:
    """Exact Tsiolkovsky equation `v_e * ln(m0 / m1)` matching `kinetra_judge.thruster_bound.tsiolkovsky_delta_v`."""
    if not (math.isfinite(m0) and math.isfinite(m1) and math.isfinite(ve)):
        raise SpaceVehicleError("tsiolkovsky inputs must be finite")
    if m1 <= 0.0 or m0 < m1:
        raise SpaceVehicleError(f"require m0 >= m1 > 0, got m0={m0}, m1={m1}")
    if ve <= 0.0:
        raise SpaceVehicleError(f"exhaust velocity must be > 0, got {ve}")
    if m0 == m1:
        return 0.0
    return ve * math.log(m0 / m1)


def delta_v_tsiolkovsky(
    vehicle_or_m0: Vehicle | float,
    m1_kg: float | None = None,
    *,
    isp_s: float | None = None,
    exhaust_velocity_m_s: float | None = None,
    bodies_directory: Path | None = None,
    badge: Badge = Badge.DECLARED,
) -> DeltaVReport | BadgedValue:
    """Compute exact ideal Tsiolkovsky delta-v [m/s].

    Two call forms:
    1. `delta_v_tsiolkovsky(vehicle) -> DeltaVReport`:
       Sums exact per-stage Tsiolkovsky delta-v across all stages, accounting for stage separations
       and any fairing jettison occurring before or during a stage's burn (a fairing jettison mid-burn
       splits that stage's integral into exact pre-jettison and post-jettison logarithmic segments).
    2. `delta_v_tsiolkovsky(m0_kg, m1_kg, isp_s=...)` or `delta_v_tsiolkovsky(m0_kg, m1_kg, exhaust_velocity_m_s=...) -> BadgedValue`:
       Direct single-stage closed-form Tsiolkovsky `v_e * ln(m0 / m1)` with `g0` loaded from `data/bodies/earth.json`.
    """
    if isinstance(vehicle_or_m0, Vehicle):
        vehicle = vehicle_or_m0
        schedules = vehicle.stage_schedules()
        fairing = vehicle.fairing
        stage_reports: list[StageDeltaV] = []
        dv_sum = 0.0
        prop_sum = 0.0

        for stage, sched in zip(vehicle.stages, schedules):
            ve = stage.exhaust_velocity_m_s
            m0 = vehicle._raw_mass_at(sched.ignition_s, right_continuous=True)
            if (
                fairing is not None
                and fairing.mass_kg > 0.0
                and sched.ignition_s < fairing.jettison_s < sched.burnout_s
            ):
                m_before_fairing = vehicle._raw_mass_at(fairing.jettison_s, right_continuous=False)
                m_after_fairing = vehicle._raw_mass_at(fairing.jettison_s, right_continuous=True)
                m1 = vehicle._raw_mass_at(sched.burnout_s, right_continuous=False)
                dv_stage = _tsiolkovsky_exact(m0, m_before_fairing, ve) + _tsiolkovsky_exact(
                    m_after_fairing, m1, ve
                )
            else:
                m1 = vehicle._raw_mass_at(sched.burnout_s, right_continuous=False)
                dv_stage = _tsiolkovsky_exact(m0, m1, ve)

            dv_val = _badged(
                dv_stage,
                Unit.M_PER_S,
                ref=f"Tsiolkovsky ideal delta-v for stage {stage.id!r}: v_e * ln(m0/m1)",
                inputs=[*vehicle._all_mass_badges(), (f"{stage.id}_propulsion", stage.propulsion_badges())],
            )
            stage_reports.append(
                StageDeltaV(
                    stage_index=sched.stage_index,
                    stage_id=stage.id,
                    m0_kg=m0,
                    m1_kg=m1,
                    exhaust_velocity_m_s=ve,
                    delta_v=dv_val,
                )
            )
            dv_sum += dv_stage
            prop_sum += stage.propellant_burned_total_kg

        total_dv = _badged(
            dv_sum,
            Unit.M_PER_S,
            ref=f"Total Tsiolkovsky ideal delta-v of vehicle {vehicle.id!r} (sum of {len(stage_reports)} stages)",
            inputs=[*vehicle._all_mass_badges(), *vehicle._all_propulsion_badges()],
        )
        total_prop = _badged(
            prop_sum,
            Unit.KG,
            ref=f"Total propellant burned across all stages of vehicle {vehicle.id!r}",
            inputs=[*vehicle._all_mass_badges(), *vehicle._all_propulsion_badges()],
        )
        return DeltaVReport(
            stages=tuple(stage_reports),
            total_delta_v=total_dv,
            total_propellant_burned_kg=total_prop,
        )

    if m1_kg is None:
        raise SpaceVehicleError("scalar delta_v_tsiolkovsky requires m1_kg")
    m0 = _check_positive(vehicle_or_m0, "m0_kg")
    m1 = _check_positive(m1_kg, "m1_kg")
    if (isp_s is None) == (exhaust_velocity_m_s is None):
        raise SpaceVehicleError("specify exactly one of isp_s or exhaust_velocity_m_s")
    inputs: list[tuple[str, Iterable[Badge]]] = [("mass", (badge,))]
    if isp_s is not None:
        g0_q = _standard_gravity(bodies_directory)
        ve = _check_positive(isp_s, "isp_s") * g0_q.value
        inputs.append(("isp", (badge,)))
        inputs.append(("g0", (g0_q.badge,)))
    else:
        assert exhaust_velocity_m_s is not None
        ve = _check_positive(exhaust_velocity_m_s, "exhaust_velocity_m_s")
        inputs.append(("exhaust_velocity", (badge,)))
    dv = _tsiolkovsky_exact(m0, m1, ve)
    return _badged(
        dv,
        Unit.M_PER_S,
        ref="Tsiolkovsky ideal delta-v: v_e * ln(m0 / m1)",
        inputs=inputs,
    )


def _goddard_bound_from_thruster_bound(
    *,
    m_wet: float,
    m_final: float,
    peak_thrust_n: float,
    exhaust_velocity_m_s: float,
    gravity_m_s2: float,
    seconds: float | None = None,
) -> tuple[float, float, float, float]:
    """Delegate to #577 `kinetra_judge.thruster_bound.goddard_vertical_height_bound` when installed,
    with an exact identical closed-form fallback so `kinetra-engine` never requires a hard circular
    dependency on `kinetra-judge`."""
    try:
        from kinetra_judge.thruster_bound import goddard_vertical_height_bound

        return goddard_vertical_height_bound(
            m_wet=m_wet,
            m_final=m_final,
            peak_thrust_n=peak_thrust_n,
            exhaust_velocity_m_s=exhaust_velocity_m_s,
            gravity_m_s2=gravity_m_s2,
            seconds=seconds,
        )
    except ImportError:
        pass

    dv_all = _tsiolkovsky_exact(m_wet, m_final, exhaust_velocity_m_s)
    impulsive_h = (dv_all * dv_all) / (2.0 * gravity_m_s2)
    if peak_thrust_n <= 0.0 or m_wet == m_final:
        return 0.0, impulsive_h, impulsive_h, 0.0
    mdot_max = peak_thrust_n / exhaust_velocity_m_s
    m_lo = min(m_wet, peak_thrust_n / gravity_m_s2)
    if m_lo <= m_final:
        return 0.0, impulsive_h, impulsive_h, 0.0
    dm_avail = m_lo - m_final
    t_burn_full = dm_avail / mdot_max
    t_burn = t_burn_full if seconds is None else min(t_burn_full, seconds)
    m_b = m_lo - mdot_max * t_burn
    ln_ratio = math.log(m_lo / m_b) if m_b < m_lo else 0.0
    v_bo = exhaust_velocity_m_s * ln_ratio - gravity_m_s2 * t_burn
    z_burn = max(
        0.0,
        (exhaust_velocity_m_s / mdot_max) * (m_lo - m_b - m_b * ln_ratio) - 0.5 * gravity_m_s2 * t_burn * t_burn,
    )
    if v_bo > 0.0:
        t_coast_apex = v_bo / gravity_m_s2
        if seconds is not None:
            t_coast = min(t_coast_apex, max(0.0, seconds - t_burn))
            z_coast = v_bo * t_coast - 0.5 * gravity_m_s2 * t_coast * t_coast
        else:
            z_coast = (v_bo * v_bo) / (2.0 * gravity_m_s2)
    else:
        z_coast = 0.0
    z_total = max(0.0, z_burn + z_coast)
    return z_total, impulsive_h, max(0.0, impulsive_h - z_total), t_burn


def check_vehicle_necessary_bound(
    vehicle: Vehicle,
    *,
    required_delta_v_m_s: float | None = None,
    required_altitude_m: float | None = None,
    planet: str = "earth",
    seconds: float | None = None,
    bodies_directory: Path | None = None,
    margin_frac: float = 0.0,
) -> NecessaryBoundCheck:
    """Check whether a vehicle design violates the #577 thruster necessary-condition upper bound.

    Sound physical upper bounds (no drag, ideal vacuum thrust, zero steering loss):
    1. **Ideal Tsiolkovsky delta-v upper bound**: no trajectory (in any gravity field with drag >= 0)
       can extract more propulsive delta-v than `sum_i v_{e,i} * ln(m_{0,i} / m_{1,i})`.
       If `required_delta_v_m_s > max_delta_v_m_s * (1 + margin_frac)`, returns
       `verdict = "INFEASIBLE_NECESSARY_CONDITION"`.
    2. **Vertical ascent altitude upper bound (uniform gravity from `data/bodies/<planet>.json`)**:
       - For a single-stage vehicle, delegates to #577 `goddard_vertical_height_bound` (exact 1D
         optimal vertical ascent with gravity loss) and also computes the impulsive vacuum bound
         `dv^2 / (2 g)`.
       - For a multi-stage vehicle, computes the strict conservative impulsive upper bound
         `dv_total^2 / (2 g)` (zero gravity loss, zero drag) as the sound necessary-condition bound
         on vertical altitude gain under uniform `g`.
       - If `required_altitude_m` strictly exceeds the sound upper bound `*(1 + margin_frac)`,
         returns `verdict = "INFEASIBLE_NECESSARY_CONDITION"`.
    """
    if required_delta_v_m_s is None and required_altitude_m is None:
        raise SpaceVehicleError("specify at least one of required_delta_v_m_s or required_altitude_m")
    if required_delta_v_m_s is not None:
        _check_non_negative(required_delta_v_m_s, "required_delta_v_m_s")
    if required_altitude_m is not None:
        _check_non_negative(required_altitude_m, "required_altitude_m")
    if seconds is not None:
        _check_positive(seconds, "seconds")
    _check_non_negative(margin_frac, "margin_frac")
    if planet not in BODY_IDS:
        raise SpaceVehicleError(f"unknown planet {planet!r}; expected one of {BODY_IDS}")

    bdir = bodies_directory if bodies_directory is not None else vehicle.bodies_directory
    body = load_body(planet, directory=bdir)
    g = body.gravity

    dv_report = delta_v_tsiolkovsky(vehicle)
    assert isinstance(dv_report, DeltaVReport)
    dv_max = dv_report.total_delta_v
    scale = 1.0 + margin_frac

    impulsive_h = (dv_max.value * dv_max.value) / (2.0 * g.value)
    impulsive_val = _badged(
        impulsive_h,
        Unit.M,
        ref=f"Impulsive zero-gravity-loss altitude upper bound dv^2/(2g) on {planet}",
        inputs=[("gravity", (g.badge,)), *vehicle._all_mass_badges(), *vehicle._all_propulsion_badges()],
    )

    goddard_val: BadgedValue | None = None
    sound_alt_bound = impulsive_h
    if len(vehicle.stages) == 1 and vehicle.fairing is None:
        s0 = vehicle.stages[0]
        m_wet = vehicle._raw_mass_at(0.0, right_continuous=True)
        m_final = vehicle._raw_mass_at(s0.effective_burn_time_s, right_continuous=False)
        z_goddard, _, _, _ = _goddard_bound_from_thruster_bound(
            m_wet=m_wet,
            m_final=m_final,
            peak_thrust_n=s0.peak_thrust_n,
            exhaust_velocity_m_s=s0.exhaust_velocity_m_s,
            gravity_m_s2=g.value,
            seconds=seconds,
        )
        goddard_val = _badged(
            z_goddard,
            Unit.M,
            ref=f"#577 Goddard 1D vertical height upper bound on {planet}",
            inputs=[("gravity", (g.badge,)), *vehicle._all_mass_badges(), *vehicle._all_propulsion_badges()],
        )
        sound_alt_bound = z_goddard

    reasons: list[str] = []
    if required_delta_v_m_s is not None and required_delta_v_m_s > dv_max.value * scale:
        reasons.append(
            f"요구 Δv ({required_delta_v_m_s:.4g} m/s)가 치올콥스키 필요조건 상한({dv_max.value * scale:.4g} m/s)을 초과한다"
        )
    if required_altitude_m is not None and required_altitude_m > sound_alt_bound * scale:
        reasons.append(
            f"요구 고도 ({required_altitude_m:.4g} m)가 {planet} 수직 상승 필요조건 상한({sound_alt_bound * scale:.4g} m)을 초과한다"
        )

    if reasons:
        return NecessaryBoundCheck(
            status="infeasible",
            verdict=INFEASIBLE_NECESSARY_CONDITION,
            planet=planet,
            gravity_m_s2=g.value,
            required_delta_v_m_s=required_delta_v_m_s,
            max_delta_v_m_s=dv_max,
            required_altitude_m=required_altitude_m,
            goddard_altitude_bound_m=goddard_val,
            impulsive_altitude_bound_m=impulsive_val,
            reason_ko="; ".join(reasons) + f" ({INFEASIBLE_NECESSARY_CONDITION})",
        )

    return NecessaryBoundCheck(
        status="passed",
        verdict=None,
        planet=planet,
        gravity_m_s2=g.value,
        required_delta_v_m_s=required_delta_v_m_s,
        max_delta_v_m_s=dv_max,
        required_altitude_m=required_altitude_m,
        goddard_altitude_bound_m=goddard_val,
        impulsive_altitude_bound_m=impulsive_val,
        reason_ko="필요조건 상한 이내다(통과는 가능성 증명이 아니며 실제 궤적 시뮬레이션이 필요하다)",
    )


__all__ = [
    "INFEASIBLE_NECESSARY_CONDITION",
    "THRUST_CURVES_DIR",
    "VEHICLE_ASSUMPTIONS",
    "VEHICLE_MODEL_GRADE",
    "VEHICLE_MODEL_LABEL",
    "VEHICLE_OUT_OF_SCOPE",
    "BadgedValue",
    "DeltaVReport",
    "Fairing",
    "NecessaryBoundCheck",
    "SeparationEvent",
    "SeparationKind",
    "SpaceSafetyLineError",
    "SpaceVehicleError",
    "Stage",
    "StageDeltaV",
    "StageSchedule",
    "ThrustCurveTable",
    "ThrustCurveValidationError",
    "Vehicle",
    "VehicleTWRReport",
    "check_non_weapon_text",
    "check_vehicle_necessary_bound",
    "delta_v_tsiolkovsky",
    "load_preset_thrust_curve",
    "load_thrust_curve_json",
    "parse_rasp_eng",
]
