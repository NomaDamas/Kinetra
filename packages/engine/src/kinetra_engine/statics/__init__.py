"""Static checks before a run (X-03) and dynamic joint load-case extraction (HW-03a).

L0 analytic checks: support polygon and tip-over angle (X-03a); static joint load against the break threshold (X-03b);
thrust-to-weight on each planet and burn time (X-07); thrust centre, thrust line and torque about the centre of mass at
a moment of the schedule (X-06).

Simulated load cases (HW-03a): peak forces and moments (axial, shear, bending, torsion) with quantiles, `sim` badges,
rigid-body contact shock warnings, and deterministic JSON export across single runs and Monte Carlo verdict samples.
"""

from .load_cases import (
    CONTACT_IMPACT_SPEED_M_S,
    CONTACT_SHOCK_WEIGHT_RATIO,
    DEFAULT_QUANTILES,
    LOAD_CASE_MODEL_LABEL,
    RIGID_CONTACT_SHOCK_LABEL,
    JointLoadCase,
    JointLoadCaseTable,
    JointLoadRecorder,
    LoadCaseSourceKind,
    LoadChannelStats,
    QuantileEntry,
    SimQuantity,
    StaticJointReference,
    extract_load_cases,
    extract_verdict_load_cases,
)
from .static_load import JointLoad, LoadInterval, LoadStatus, StaticLoads, static_loads
from .thrust_center import ThrustCenter, ThrusterForce, thrust_center
from .tipover import RIM_SEGMENTS, SupportEdge, SupportPoint, Tipover, TipoverError, tipover
from .twr import (
    BADGE_STRENGTH,
    AnalyticValue,
    InputBadges,
    NoValue,
    PlanetRatio,
    ThrusterBurn,
    ThrustToWeight,
    thrust_to_weight,
    weakest,
)

__all__ = [
    "BADGE_STRENGTH",
    "CONTACT_IMPACT_SPEED_M_S",
    "CONTACT_SHOCK_WEIGHT_RATIO",
    "DEFAULT_QUANTILES",
    "LOAD_CASE_MODEL_LABEL",
    "RIGID_CONTACT_SHOCK_LABEL",
    "RIM_SEGMENTS",
    "AnalyticValue",
    "InputBadges",
    "JointLoad",
    "JointLoadCase",
    "JointLoadCaseTable",
    "JointLoadRecorder",
    "LoadCaseSourceKind",
    "LoadChannelStats",
    "LoadInterval",
    "LoadStatus",
    "NoValue",
    "PlanetRatio",
    "QuantileEntry",
    "SimQuantity",
    "StaticJointReference",
    "StaticLoads",
    "SupportEdge",
    "SupportPoint",
    "ThrustCenter",
    "ThrustToWeight",
    "ThrusterBurn",
    "ThrusterForce",
    "Tipover",
    "TipoverError",
    "extract_load_cases",
    "extract_verdict_load_cases",
    "static_loads",
    "thrust_center",
    "thrust_to_weight",
    "tipover",
    "weakest",
]
