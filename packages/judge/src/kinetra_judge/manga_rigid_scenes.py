"""Curated library of canonical rigid-body manga thought-experiment scenes (T-03).

Provides:
1. An original, articulated procedural mannequin (`MANNEQUIN_PART_ID`, `mannequin_part_def`,
   `build_mannequin_project`) built solely from parametric geometric primitives (feet, legs,
   pelvis, torso, shoulders, arms, head) with zero copyrighted character/IP likeness.
2. Five canonical rigid-body thought-experiment scene archetypes spanning leap, throw, swing/impact,
   cliff-landing, and catapult-launch mechanics:
   - `super_jump`: vertical/long leap from flat ground using an articulated mannequin and ground push-off.
   - `giant_sword_swing`: oversized rigid blade swung via a hinged shoulder/pivot on a weighted base.
   - `boulder_throw`: heavy rigid boulder launched from a seated launch carriage via a declared separation impulse.
   - `wall_run_cliff_landing`: rigid runner traversing a stepped cliff/ramp drop to a flat landing zone.
   - `catapult_launch`: lever-arm / counterweight rigid-body catapult launching a rigid payload over a range.

Each archetype exposes:
- `MangaRigidSceneTemplate`: catalog metadata, archetype enum, `SceneKind`, IP-free notice, out-of-model
  boundaries, and builders for:
  - `scene_input(planet="earth")` -> validated `MangaSceneInput` (T-01 contract)
  - `starter_project(planet="earth")` -> valid, compilable, simulatable `kinetra_core.Project`
  - `starter_goal()` -> `kinetra_judge.Goal` matching the rigid-body scene claim
- `build_rigid_scene_bundle(scene_id, planet="earth")` -> `RigidSceneBundle` combining all three plus
  T-01 `SceneValidationReport` (`is_verdict=False`, V1).

Design rules:
- V1 (Honest verdict): starter scenes and mannequin presets never claim or return a feasibility verdict
  (`is_verdict=False`). Simplified launch mechanisms (declared separation impulse, massless terrain
  props) carry explicit labels.
- V5 (Clean provenance): every physical `Quantity` carries a closed SI `Unit`, a `Badge`
  (`cite`, `default`, `declared`, `estimate`), and a non-placeholder `Source`.
- Planet constants (W-01 / C4): gravity, air density, ground friction and insolation are never
  hardcoded or stored on scenes/projects; planets are referenced solely by ID (`earth`, `mars`, `moon`)
  and resolved from `data/bodies`.
- Zero copyrighted IP: all names, descriptions, and primitive silhouettes are abstract physics
  archetypes using Kinetra's own mannequin geometry (`NO_ORIGINAL_LIKENESS_LABEL`).
"""

from __future__ import annotations

import math
from enum import StrEnum
from typing import Literal

from kinetra_core import (
    BODY_IDS,
    Assumption,
    AssumptionTable,
    AxisExpr,
    Badge,
    Confidence,
    ControlSchedule,
    DesignSpec,
    Incline,
    Instance,
    Joint,
    JointAxis,
    JointKind,
    JointLimits,
    Material,
    ParamDef,
    ParamTerm,
    ParamValue,
    PartDef,
    PartRole,
    Placement,
    Pose,
    Position,
    Project,
    PropSize,
    Quantity,
    Quaternion,
    RampProp,
    SeparateEntry,
    Shape,
    ShapeComponent,
    SnapPoint,
    SnapRef,
    Source,
    StepProp,
    UniformDistribution,
    Unit,
    World,
    WorldPosition,
    load_material_catalog,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.shape import Box as ShapeBox
from kinetra_core.shape import Cylinder as ShapeCylinder
from kinetra_core.shape import Sphere as ShapeSphere
from pydantic import BaseModel, ConfigDict, Field

from .goal import Box as GoalBox
from .goal import Goal, LandingCondition, Point, ReachCondition, RotationCondition, TimeLimitCondition
from .manga_scene import (
    INPUT_NOT_VERDICT_LABEL,
    NO_ORIGINAL_LIKENESS_LABEL,
    PLANET_DATA_LABEL,
    ActorRole,
    AngleQuantity,
    ClaimedKinematics,
    ClaimedLoads,
    DurationQuantity,
    EnergyQuantity,
    ForceQuantity,
    LengthQuantity,
    MangaSceneInput,
    MassQuantity,
    OutOfModelFlag,
    OutOfModelKind,
    PositiveLengthQuantity,
    PowerQuantity,
    SceneActor,
    SceneClaim,
    SceneKind,
    SceneValidationReport,
    SpeedQuantity,
    validate_manga_scene,
)

# --- Module-level constants & labels ---

MANNEQUIN_PART_ID = "kinetra-mannequin-v1"
MANNEQUIN_ORIGIN_LABEL = (
    "자체 제작 강체 마네킹(kinetra-mannequin-v1): 원작 캐릭터 외형·상표·화면을 쓰지 않고 "
    "박스·원기둥·구 기본형과 SI 질량 파라미터로만 구성한 Kinetra 자체 기하 모델이다"
)
STARTER_SCENE_NOT_VERDICT_LABEL = (
    "T-03 강체 시작 장면 템플릿이며 물리 판정이 아닙니다: 실제 판정은 시뮬레이션과 몬테카를로 실행으로만 산출한다"
)
SIMPLIFIED_LAUNCH_LABEL = (
    "단순화 강체 근사: 근육·지렛대 폭발·기/오라 등 비강체 에너지원은 모델링하지 않으며, "
    "강체 궤적 구간만 선언 분리 충격량·강체 관절·지형 소품으로 구성한다"
)

_IDENT_QUAT = Quaternion(x=0.0, y=0.0, z=0.0, w=1.0)
_FLIP_X_QUAT = Quaternion(x=1.0, y=0.0, z=0.0, w=0.0)  # +Z -> -Z
_ROT_Y_POS90 = Quaternion(x=0.0, y=math.sqrt(0.5), z=0.0, w=math.sqrt(0.5))  # +Z -> +X
_ROT_Y_NEG90 = Quaternion(x=0.0, y=-math.sqrt(0.5), z=0.0, w=math.sqrt(0.5))  # +Z -> -X
_ROT_Y_45 = Quaternion(x=0.0, y=math.sin(math.pi / 8.0), z=0.0, w=math.cos(math.pi / 8.0))  # +Z -> (+X,+Z) at 45 deg


# --- Provenance helpers (V5) ---

_SRC_MANNEQUIN_GEOM = Source(
    ref=(
        "Kinetra original T-03 procedural rigid mannequin silhouette drawn from disjoint boxes, cylinders "
        "and a sphere; abstract anthropometric proportions chosen by Kinetra with zero copyrighted character likeness"
    ),
    locator="kinetra_judge.manga_rigid_scenes.mannequin_part_def",
)
_SRC_MANNEQUIN_ANTHRO = Source(
    ref=(
        "NASA-STD-3001 Space Flight Human-System Standard Vol. 2 (Rev. C) & Winter (2009) Biomechanics and "
        "Motor Control of Human Movement: typical adult stature ~1.75 m and body mass ~75 kg reference scale; "
        "used as an order-of-magnitude estimate for the abstract mannequin"
    ),
    locator="Anthropometric reference adult scale (stature 1.75 m, mass 75 kg)",
)
_SRC_T03_DEFAULT = Source(
    ref=(
        "T-03 rigid-body starter scene geometry and snap-frame convention chosen by Kinetra for repeatable "
        "rigid-body thought-experiment simulation; not a measured product datasheet"
    ),
    locator="kinetra_judge.manga_rigid_scenes",
)
_SRC_T03_ESTIMATE = Source(
    ref=(
        "T-03 abstract thought-experiment kinematic estimate chosen to illustrate canonical manga-scale "
        "rigid-body mechanics without referencing any copyrighted work"
    ),
    locator="kinetra_judge.manga_rigid_scenes",
)
_SRC_T03_DECLARED = Source(
    ref=(
        "T-03 starter scene declared physical claim parameter for canonical rigid-body thought experiment; "
        "editable by the user prior to necessary-condition screening and simulation"
    ),
    declared_by="kinetra-t03-library",
)
_SRC_T03_SEPARATOR = Source(
    ref=(
        "T-03 declared separation impulse launch parameter (simplified rigid-body launch approximation; "
        "no biological muscle or supernatural energy source is modelled)"
    ),
    declared_by="kinetra-t03-library",
)


def _ax(offset: float = 0.0, *terms: tuple[str, float]) -> AxisExpr:
    return AxisExpr(
        offset=offset,
        terms=tuple(ParamTerm(param=name, factor=factor) for name, factor in terms),
    )


def _pos(x: AxisExpr | float = 0.0, y: AxisExpr | float = 0.0, z: AxisExpr | float = 0.0) -> Position:
    return Position(
        x=x if isinstance(x, AxisExpr) else _ax(x),
        y=y if isinstance(y, AxisExpr) else _ax(y),
        z=z if isinstance(z, AxisExpr) else _ax(z),
    )


def _qty(value: float, unit: Unit, badge: Badge, source: Source) -> Quantity:
    return Quantity(value=float(value), unit=unit, badge=badge, source=source)


def _pose(x: float, y: float, z: float, quat: Quaternion = _IDENT_QUAT) -> Pose:
    return Pose(
        position=WorldPosition(x=float(x), y=float(y), z=float(z)),
        orientation=quat,
        badge=Badge.DEFAULT,
        source=_SRC_T03_DEFAULT,
    )


def _param_def(
    name: str,
    unit: Unit,
    default: float,
    lo: float,
    hi: float,
    *,
    badge: Badge = Badge.DEFAULT,
    source: Source = _SRC_T03_DEFAULT,
) -> ParamDef:
    return ParamDef(
        name=name,
        unit=unit,
        default=_qty(default, unit, badge, source),
        min=_qty(lo, unit, Badge.DEFAULT, _SRC_T03_DEFAULT),
        max=_qty(hi, unit, Badge.DEFAULT, _SRC_T03_DEFAULT),
    )


def _param_val(name: str, value: float, unit: Unit, badge: Badge, source: Source) -> ParamValue:
    return ParamValue(name=name, value=float(value), unit=unit, badge=badge, source=source)


# --- Original procedural rigid mannequin (IP-free, V5-badged, compilable PartDef) ---


def mannequin_part_def() -> PartDef:
    """Return Kinetra's original, IP-free parametric rigid mannequin `PartDef`.

    Frame & geometry (+Z up, feet soles at z = 0, total standing height = `stature` [m]):
    - Constructed from 9 strictly disjoint primitives (boxes, cylinders, sphere) representing
      left/right feet, left/right legs, pelvis, torso, left/right arms, and head.
    - All component positions and sizes scale linearly with `stature`, keeping interiors strictly
      disjoint across the entire parameter range [0.8 m, 3.0 m] so `kinetra_engine.parts.mass_properties`
      and `collision_proxy` succeed without overlap errors.
    - Uses `mass_parameter="mass"` (kg) so any actor mass can be declared directly with V5 provenance.
    - Snap points:
      - `feet_base` (z = 0, outward -Z): mounts on a ground launch pad, separator, or platform.
      - `hand_mount` (+X front at torso mid-height, outward +X): attaches rigid props/blades.
      - `back_mount` (-X rear at torso mid-height, outward -X): attaches packs or harnesses.
      - `crown` (z = stature, outward +Z): top reference mount.
    """
    return PartDef(
        id=MANNEQUIN_PART_ID,
        name="Kinetra Rigid Mannequin (IP-free procedural figure)",
        parameters=(
            _param_def(
                "mass",
                Unit.KG,
                default=75.0,
                lo=10.0,
                hi=500.0,
                badge=Badge.ESTIMATE,
                source=_SRC_MANNEQUIN_ANTHRO,
            ),
            _param_def(
                "stature",
                Unit.M,
                default=1.75,
                lo=0.8,
                hi=3.0,
                badge=Badge.ESTIMATE,
                source=_SRC_MANNEQUIN_ANTHRO,
            ),
        ),
        snap_points=(
            SnapPoint(
                id="feet_base",
                kind="surface",
                accepts=("surface", "face", "payload_seat"),
                position=_pos(0.0, 0.0, 0.0),
                orientation=_FLIP_X_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_MANNEQUIN_GEOM,
            ),
            SnapPoint(
                id="hand_mount",
                kind="surface",
                accepts=("surface", "face", "handle"),
                position=_pos(_ax(0.0, ("stature", 0.14)), 0.0, _ax(0.0, ("stature", 0.66))),
                orientation=_ROT_Y_POS90,
                badge=Badge.DEFAULT,
                source=_SRC_MANNEQUIN_GEOM,
            ),
            SnapPoint(
                id="back_mount",
                kind="surface",
                accepts=("surface", "face"),
                position=_pos(_ax(0.0, ("stature", -0.10)), 0.0, _ax(0.0, ("stature", 0.66))),
                orientation=_ROT_Y_NEG90,
                badge=Badge.DEFAULT,
                source=_SRC_MANNEQUIN_GEOM,
            ),
            SnapPoint(
                id="crown",
                kind="surface",
                accepts=("surface", "face"),
                position=_pos(0.0, 0.0, _ax(0.0, ("stature", 1.0))),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_MANNEQUIN_GEOM,
            ),
        ),
        specs=(),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_MANNEQUIN_GEOM,
            components=(
                # Left and right feet: z in [0.00, 0.05] * stature, separated along Y
                ShapeComponent(
                    id="foot_left",
                    operation="add",
                    primitive=ShapeBox(kind="box", 
                        size_x=_ax(0.0, ("stature", 0.15)),
                        size_y=_ax(0.0, ("stature", 0.06)),
                        size_z=_ax(0.0, ("stature", 0.05)),
                    ),
                    position=_pos(
                        _ax(0.0, ("stature", 0.02)),
                        _ax(0.0, ("stature", 0.06)),
                        _ax(0.0, ("stature", 0.025)),
                    ),
                ),
                ShapeComponent(
                    id="foot_right",
                    operation="add",
                    primitive=ShapeBox(kind="box", 
                        size_x=_ax(0.0, ("stature", 0.15)),
                        size_y=_ax(0.0, ("stature", 0.06)),
                        size_z=_ax(0.0, ("stature", 0.05)),
                    ),
                    position=_pos(
                        _ax(0.0, ("stature", 0.02)),
                        _ax(0.0, ("stature", -0.06)),
                        _ax(0.0, ("stature", 0.025)),
                    ),
                ),
                # Left and right legs: cylinders z in [0.05, 0.48] * stature (length 0.43)
                ShapeComponent(
                    id="leg_left",
                    operation="add",
                    primitive=ShapeCylinder(kind="cylinder", 
                        radius=_ax(0.0, ("stature", 0.04)),
                        length=_ax(0.0, ("stature", 0.43)),
                    ),
                    position=_pos(
                        0.0,
                        _ax(0.0, ("stature", 0.06)),
                        _ax(0.0, ("stature", 0.265)),
                    ),
                ),
                ShapeComponent(
                    id="leg_right",
                    operation="add",
                    primitive=ShapeCylinder(kind="cylinder", 
                        radius=_ax(0.0, ("stature", 0.04)),
                        length=_ax(0.0, ("stature", 0.43)),
                    ),
                    position=_pos(
                        0.0,
                        _ax(0.0, ("stature", -0.06)),
                        _ax(0.0, ("stature", 0.265)),
                    ),
                ),
                # Pelvis: z in [0.48, 0.56] * stature (height 0.08)
                ShapeComponent(
                    id="pelvis",
                    operation="add",
                    primitive=ShapeBox(kind="box", 
                        size_x=_ax(0.0, ("stature", 0.14)),
                        size_y=_ax(0.0, ("stature", 0.22)),
                        size_z=_ax(0.0, ("stature", 0.08)),
                    ),
                    position=_pos(0.0, 0.0, _ax(0.0, ("stature", 0.52))),
                ),
                # Torso: z in [0.56, 0.84] * stature (height 0.28), x in [-0.10, +0.10], y in [-0.13, +0.13]
                ShapeComponent(
                    id="torso",
                    operation="add",
                    primitive=ShapeBox(kind="box", 
                        size_x=_ax(0.0, ("stature", 0.20)),
                        size_y=_ax(0.0, ("stature", 0.26)),
                        size_z=_ax(0.0, ("stature", 0.28)),
                    ),
                    position=_pos(0.0, 0.0, _ax(0.0, ("stature", 0.70))),
                ),
                # Left and right arms: y centred at +-0.175 (clear of torso +-0.13 by radius 0.035 -> edge at +-0.14)
                ShapeComponent(
                    id="arm_left",
                    operation="add",
                    primitive=ShapeCylinder(kind="cylinder", 
                        radius=_ax(0.0, ("stature", 0.035)),
                        length=_ax(0.0, ("stature", 0.32)),
                    ),
                    position=_pos(
                        0.0,
                        _ax(0.0, ("stature", 0.175)),
                        _ax(0.0, ("stature", 0.67)),
                    ),
                ),
                ShapeComponent(
                    id="arm_right",
                    operation="add",
                    primitive=ShapeCylinder(kind="cylinder", 
                        radius=_ax(0.0, ("stature", 0.035)),
                        length=_ax(0.0, ("stature", 0.32)),
                    ),
                    position=_pos(
                        0.0,
                        _ax(0.0, ("stature", -0.175)),
                        _ax(0.0, ("stature", 0.67)),
                    ),
                ),
                # Head: sphere radius 0.08 centred at z = 0.92 * stature -> z in [0.84, 1.00] * stature
                ShapeComponent(
                    id="head",
                    operation="add",
                    primitive=ShapeSphere(kind="sphere", 
                        radius=_ax(0.0, ("stature", 0.08)),
                    ),
                    position=_pos(0.0, 0.0, _ax(0.0, ("stature", 0.92))),
                ),
            ),
        ),
        mass_parameter="mass",
    )


# --- Additional reusable rigid-body starter parts (all V5-badged, disjoint primitives) ---


def _launch_base_part_def() -> PartDef:
    """Heavy flat anchor plate sitting on z = 0 with a top surface snap at z = height."""
    return PartDef(
        id="launch-base",
        name="Rigid Launch Base Plate",
        parameters=(
            _param_def("mass", Unit.KG, default=500.0, lo=10.0, hi=50000.0),
            _param_def("length", Unit.M, default=1.2, lo=0.2, hi=10.0),
            _param_def("width", Unit.M, default=1.2, lo=0.2, hi=10.0),
            _param_def("height", Unit.M, default=0.1, lo=0.04, hi=2.0),
        ),
        snap_points=(
            SnapPoint(
                id="top",
                kind="surface",
                accepts=("surface", "face", "payload_seat"),
                position=_pos(0.0, 0.0, _ax(0.0, ("height", 1.0))),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
            SnapPoint(
                id="side_px",
                kind="surface",
                accepts=("surface", "face"),
                position=_pos(_ax(0.0, ("length", 0.5)), 0.0, _ax(0.0, ("height", 0.5))),
                orientation=_ROT_Y_POS90,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_T03_DEFAULT,
            components=(
                ShapeComponent(
                    id="slab",
                    operation="add",
                    primitive=ShapeBox(kind="box", 
                        size_x=_ax(0.0, ("length", 1.0)),
                        size_y=_ax(0.0, ("width", 1.0)),
                        size_z=_ax(0.0, ("height", 1.0)),
                    ),
                    position=_pos(0.0, 0.0, _ax(0.0, ("height", 0.5))),
                ),
            ),
        ),
        mass_parameter="mass",
    )


def _impulse_launcher_part_def() -> PartDef:
    """Declared-impulse rigid separator (PartRole.SEPARATOR) for leap/throw/catapult launch stages.

    Allows impulse values up to 100,000 N*s so thought-experiment launch velocities can be tested
    honestly with MuJoCo while keeping the B-15 separation contract (`face_a` at +Z, `face_b` at -Z).
    """
    return PartDef(
        id="impulse-launcher",
        name="Declared-Impulse Rigid Launch Stage",
        role=PartRole.SEPARATOR,
        parameters=(
            _param_def("mass", Unit.KG, default=5.0, lo=0.1, hi=500.0),
            _param_def("radius", Unit.M, default=0.2, lo=0.05, hi=2.0),
            _param_def("length", Unit.M, default=0.08, lo=0.02, hi=0.5),
            _param_def(
                "separation_impulse",
                Unit.N_S,
                default=0.0,
                lo=0.0,
                hi=100000.0,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        snap_points=(
            SnapPoint(
                id="face_a",
                kind="surface",
                accepts=("surface", "face", "payload_seat"),
                position=_pos(0.0, 0.0, _ax(0.0, ("length", 0.5))),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
            SnapPoint(
                id="face_b",
                kind="surface",
                accepts=("surface", "face", "payload_seat"),
                position=_pos(0.0, 0.0, _ax(0.0, ("length", -0.5))),
                orientation=_FLIP_X_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_T03_DEFAULT,
            components=(
                ShapeComponent(
                    id="ring",
                    operation="add",
                    primitive=ShapeCylinder(kind="cylinder", 
                        radius=_ax(0.0, ("radius", 1.0)),
                        length=_ax(0.0, ("length", 1.0)),
                    ),
                    position=_pos(0.0, 0.0, 0.0),
                ),
            ),
        ),
        mass_parameter="mass",
    )


def _giant_blade_part_def() -> PartDef:
    """Abstract oversized rigid slab-blade (hilt + crossguard + rectangular blade, zero IP likeness)."""
    return PartDef(
        id="oversized-blade",
        name="Oversized Rigid Slab Blade (abstract archetype)",
        parameters=(
            _param_def("mass", Unit.KG, default=120.0, lo=5.0, hi=5000.0),
            _param_def("blade_length", Unit.M, default=2.2, lo=0.5, hi=8.0),
            _param_def("blade_width", Unit.M, default=0.28, lo=0.05, hi=1.5),
            _param_def("blade_thickness", Unit.M, default=0.04, lo=0.01, hi=0.3),
        ),
        snap_points=(
            SnapPoint(
                id="hilt_pivot",
                kind="handle",
                accepts=("handle", "surface", "face"),
                position=_pos(0.0, 0.0, 0.0),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_T03_DEFAULT,
            components=(
                # Hilt: along +X from [0.0, 0.35] m, sitting above z = 0 so it clears the pedestal top
                ShapeComponent(
                    id="hilt",
                    operation="add",
                    primitive=ShapeBox(
                        kind="box",
                        size_x=_ax(0.35),
                        size_y=_ax(0.05),
                        size_z=_ax(0.05),
                    ),
                    position=_pos(0.175, 0.0, 0.025),
                ),
                # Crossguard: along +X from [0.35, 0.42] m
                ShapeComponent(
                    id="guard",
                    operation="add",
                    primitive=ShapeBox(
                        kind="box",
                        size_x=_ax(0.07),
                        size_y=_ax(0.0, ("blade_width", 1.2)),
                        size_z=_ax(0.0, ("blade_thickness", 1.5)),
                    ),
                    position=_pos(0.385, 0.0, 0.025),
                ),
                # Blade body: along +X from [0.42, 0.42 + blade_length]
                ShapeComponent(
                    id="blade",
                    operation="add",
                    primitive=ShapeBox(
                        kind="box",
                        size_x=_ax(0.0, ("blade_length", 1.0)),
                        size_y=_ax(0.0, ("blade_width", 1.0)),
                        size_z=_ax(0.0, ("blade_thickness", 1.0)),
                    ),
                    position=_pos(_ax(0.42, ("blade_length", 0.5)), 0.0, 0.025),
                ),
            ),
        ),
        mass_parameter="mass",
    )


def _pivot_pedestal_part_def() -> PartDef:
    """Weighted rigid pedestal supporting a hinge pivot above z = 0."""
    return PartDef(
        id="pivot-pedestal",
        name="Weighted Pivot Pedestal",
        parameters=(
            _param_def("mass", Unit.KG, default=400.0, lo=20.0, hi=50000.0),
            _param_def("height", Unit.M, default=1.2, lo=0.3, hi=6.0),
        ),
        snap_points=(
            SnapPoint(
                id="pivot_top",
                kind="handle",
                accepts=("handle", "surface", "face"),
                position=_pos(0.0, 0.0, _ax(0.0, ("height", 1.0))),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
            SnapPoint(
                id="deck",
                kind="surface",
                accepts=("surface", "face"),
                position=_pos(-0.35, 0.0, _ax(0.12)),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_T03_DEFAULT,
            components=(
                # Wide base slab: z in [0.0, 0.12]
                ShapeComponent(
                    id="base_slab",
                    operation="add",
                    primitive=ShapeBox(kind="box", size_x=_ax(1.2), size_y=_ax(1.0), size_z=_ax(0.12)),
                    position=_pos(0.0, 0.0, 0.06),
                ),
                # Column: z in [0.12, height]
                ShapeComponent(
                    id="column",
                    operation="add",
                    primitive=ShapeBox(kind="box", 
                        size_x=_ax(0.24),
                        size_y=_ax(0.24),
                        size_z=_ax(-0.12, ("height", 1.0)),
                    ),
                    position=_pos(0.0, 0.0, _ax(0.06, ("height", 0.5))),
                ),
            ),
        ),
        mass_parameter="mass",
    )


def _boulder_part_def() -> PartDef:
    """Spherical rigid boulder projectile with declared mass and radius."""
    return PartDef(
        id="rigid-boulder",
        name="Rigid Spherical Boulder",
        parameters=(
            _param_def("mass", Unit.KG, default=500.0, lo=1.0, hi=50000.0),
            _param_def("radius", Unit.M, default=0.36, lo=0.05, hi=5.0),
        ),
        snap_points=(
            SnapPoint(
                id="mount_bottom",
                kind="surface",
                accepts=("surface", "face", "payload_seat"),
                position=_pos(0.0, 0.0, _ax(0.0, ("radius", -1.0))),
                orientation=_FLIP_X_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_T03_DEFAULT,
            components=(
                ShapeComponent(
                    id="rock",
                    operation="add",
                    primitive=ShapeSphere(kind="sphere", radius=_ax(0.0, ("radius", 1.0))),
                    position=_pos(0.0, 0.0, 0.0),
                ),
            ),
        ),
        mass_parameter="mass",
    )


def _catalog_steel() -> Material:
    return load_material_catalog().get("steel-a36").material


def _catalog_aluminum() -> Material:
    return load_material_catalog().get("al6061-t6").material


def _validate_planet(planet: str) -> str:
    if planet not in BODY_IDS:
        raise ValueError(f"unknown planet {planet!r}; supported planets: {', '.join(BODY_IDS)}")
    return planet


# --- Archetype Enum & Public Data Models ---


class RigidSceneArchetype(StrEnum):
    """The five canonical T-03 rigid-body thought-experiment scene archetypes."""

    SUPER_JUMP = "super_jump"
    GIANT_SWORD_SWING = "giant_sword_swing"
    BOULDER_THROW = "boulder_throw"
    WALL_RUN_CLIFF_LANDING = "wall_run_cliff_landing"
    CATAPULT_LAUNCH = "catapult_launch"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class MangaRigidSceneMetadata(_Strict):
    """Descriptive metadata for one canonical T-03 rigid-body thought-experiment scene."""

    id: str = Field(pattern=ID_PATTERN)
    archetype: RigidSceneArchetype
    scene_kind: SceneKind
    title_ko: str = Field(min_length=1, max_length=120)
    summary_ko: str = Field(min_length=1, max_length=300)
    uses_mannequin: bool = True
    suggested_duration_s: float = Field(strict=True, allow_inf_nan=False, gt=0.0)
    rigid_body_scope_ko: str = Field(min_length=1, max_length=400)
    out_of_model_notes_ko: tuple[str, ...]
    labels: tuple[str, ...]


class RigidSceneBundle(_Strict):
    """Complete T-03 starter scene bundle ready for T-01 validation, T-02 screening, and MuJoCo simulation.

    `is_verdict` is always `False` (V1): creating or loading a starter scene never produces a verdict.
    """

    metadata: MangaRigidSceneMetadata
    planet: str = Field(pattern=ID_PATTERN)
    scene_input: MangaSceneInput
    validation_report: SceneValidationReport
    project: Project
    goal: Goal
    is_verdict: Literal[False] = False
    labels: tuple[str, ...]


# --- Scene Builders (5 canonical archetypes) ---


def _build_super_jump(planet: str) -> tuple[MangaRigidSceneMetadata, MangaSceneInput, Project, Goal]:
    meta = MangaRigidSceneMetadata(
        id="super-jump",
        archetype=RigidSceneArchetype.SUPER_JUMP,
        scene_kind=SceneKind.LEAP,
        title_ko="초고도 제자리 도약 (추상 강체 사고실험)",
        summary_ko="75 kg 자체 마네킹이 평지에서 12 m 높이 목표 구역으로 수직 도약한다",
        uses_mannequin=True,
        suggested_duration_s=2.0,
        rigid_body_scope_ko="지면 반력·이륙 충격량 이후 자유 비행 궤적과 착지 거동을 강체 모델로 시뮬레이션한다",
        out_of_model_notes_ko=(
            "근육 수축 생체역학·지반 분쇄 파괴·초자연적 추진력(기/비행)은 모델 밖이며 강체 도약 구간만 다룬다",
        ),
        labels=(
            STARTER_SCENE_NOT_VERDICT_LABEL,
            MANNEQUIN_ORIGIN_LABEL,
            NO_ORIGINAL_LIKENESS_LABEL,
            PLANET_DATA_LABEL,
            SIMPLIFIED_LAUNCH_LABEL,
        ),
    )

    scene_input = MangaSceneInput(
        id="super-jump",
        title=meta.title_ko,
        planet=planet,
        actors=(
            SceneActor(
                id="jumper",
                name="Kinetra 도약 마네킹",
                role=ActorRole.PERFORMER,
                mass=MassQuantity(value=75.0, unit=Unit.KG, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO),
                characteristic_length=PositiveLengthQuantity(
                    value=1.75, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO
                ),
                notes="자체 제작 강체 마네킹(kinetra-mannequin-v1)",
            ),
        ),
        claim=SceneClaim(
            summary=meta.summary_ko,
            scene_kind=SceneKind.LEAP,
            subject_actor="jumper",
            kinematics=ClaimedKinematics(
                height=LengthQuantity(value=12.0, unit=Unit.M, badge=Badge.DECLARED, source=_SRC_T03_DECLARED),
                speed=SpeedQuantity(value=15.5, unit=Unit.M_PER_S, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                duration=DurationQuantity(value=0.25, unit=Unit.S, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                launch_angle=AngleQuantity(
                    value=math.pi / 2.0, unit=Unit.RAD, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT
                ),
            ),
            loads=ClaimedLoads(
                power=PowerQuantity(value=36000.0, unit=Unit.W, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
            ),
        ),
        assumptions=AssumptionTable(
            assumptions=(
                Assumption(
                    key="pushoff_duration",
                    label="발구름 가속 구간 시간 추정",
                    value=_qty(0.25, Unit.S, Badge.ESTIMATE, _SRC_T03_ESTIMATE),
                    distribution=UniformDistribution(
                        kind="uniform",
                        low=0.18,
                        high=0.35,
                        badge=Badge.ESTIMATE,
                        source=_SRC_T03_ESTIMATE,
                    ),
                    confidence=Confidence.LOW,
                    editable=True,
                ),
            )
        ),
        out_of_model_flags=(
            OutOfModelFlag(
                kind=OutOfModelKind.NON_RIGID_DESTRUCTION,
                element="발구름 지점 바닥 균열",
                reason="지면 파쇄·크레이터 형성은 비강체 파괴로 모델 밖이며 강체 도약 궤적만 시뮬레이션한다",
            ),
        ),
        source_note="T-03 canonical rigid-body archetype: super-jump (IP-free abstract physics scene)",
    )

    # Starter project:
    # Anchor slab on z = 0 (height 0.10 m) -> separator (length 0.08 m, inverted so face_a is at z=0.10, face_b at z=0.18)
    # Wait: separator face_a is at local +length/2 (+Z), face_b is at local -length/2 (-Z).
    # In push_apart, face_a side stays with separator and face_b side is released and pushed along direction_b (face_b's +Z).
    # If we flip the separator by _FLIP_X_QUAT (180 deg around X):
    # - local +Z becomes world -Z -> face_a is at z = z_sep - 0.04 = 0.10 (joined to launch_base.top at z = 0.10)
    # - local -Z becomes world +Z -> face_b is at z = z_sep + 0.04 = 0.18 (joined to jumper.feet_base at z = 0.18)
    # - direction_b (face_b's outward normal) points in world +Z (upward!) -> pushes jumper UP!
    base = _launch_base_part_def()
    launcher = _impulse_launcher_part_def()
    mannequin = mannequin_part_def()
    steel = _catalog_steel()

    # Desired takeoff speed ~15.5 m/s for 75 kg mannequin -> impulse J = 75 * 15.5 = 1162.5 N*s
    # (exact momentum split with 505 kg base gives ~13.5 m/s on mannequin, cleanly airborne on all 3 planets)
    project = Project(
        design=DesignSpec(
            materials=(steel,),
            parts=(base, launcher, mannequin),
            instances=(
                Instance(
                    id="anchor_pad",
                    part=base.id,
                    material=steel.id,
                    parameters=(_param_val("mass", 5000.0, Unit.KG, Badge.DEFAULT, _SRC_T03_DEFAULT),),
                    pose=_pose(0.0, 0.0, 0.0),
                ),
                Instance(
                    id="jump_stage",
                    part=launcher.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 5.0, Unit.KG, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("separation_impulse", 1200.0, Unit.N_S, Badge.DECLARED, _SRC_T03_SEPARATOR),
                    ),
                    pose=_pose(0.0, 0.0, 0.14, _FLIP_X_QUAT),
                ),
                Instance(
                    id="jumper",
                    part=mannequin.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 75.0, Unit.KG, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                        _param_val("stature", 1.75, Unit.M, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                    ),
                    pose=_pose(0.0, 0.0, 0.18),
                ),
            ),
            joints=(
                Joint(
                    id="pad_to_stage",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="anchor_pad", snap_point="top"),
                    b=SnapRef(instance="jump_stage", snap_point="face_a"),
                ),
                Joint(
                    id="stage_to_jumper",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="jump_stage", snap_point="face_b"),
                    b=SnapRef(instance="jumper", snap_point="feet_base"),
                ),
            ),
            schedule=ControlSchedule(
                entries=(
                    SeparateEntry(
                        type="separate",
                        id="pushoff",
                        separator="jump_stage",
                        at=0.05,
                        badge=Badge.DECLARED,
                        source=_SRC_T03_SEPARATOR,
                    ),
                )
            ),
        ),
        world=World(planet=planet),
        assumptions=scene_input.assumptions,
    )

    goal = Goal(
        conditions=(
            ReachCondition(
                kind="reach",
                id="reach_apex_12m",
                instance="jumper",
                region=GoalBox(min=Point(x=-3.0, y=-3.0, z=12.0), max=Point(x=3.0, y=3.0, z=30.0)),
            ),
            TimeLimitCondition(kind="time_limit", id="within_2s", seconds=2.0),
        )
    )
    return meta, scene_input, project, goal


def _build_giant_sword_swing(planet: str) -> tuple[MangaRigidSceneMetadata, MangaSceneInput, Project, Goal]:
    meta = MangaRigidSceneMetadata(
        id="giant-sword-swing",
        archetype=RigidSceneArchetype.GIANT_SWORD_SWING,
        scene_kind=SceneKind.IMPACT,
        title_ko="대형 강체 도검 휘두르기 (추상 강체 사고실험)",
        summary_ko="75 kg 자체 마네킹이 120 kg, 길이 2.2 m 대형 강체 도검을 0.4 s 안에 90도 휘둘러 18 m/s 선단 충격 속도를 낸다",
        uses_mannequin=True,
        suggested_duration_s=1.2,
        rigid_body_scope_ko="질량중심 편심과 관성모멘트, 힌지 축 반력·전복 안정성, 강체 회전 동역학을 시뮬레이션한다",
        out_of_model_notes_ko=(
            "검기·충격파·날 변형 및 절단 파괴(FEM)는 모델 밖이며 강체 회전·관성 하중 구간만 시뮬레이션한다",
        ),
        labels=(
            STARTER_SCENE_NOT_VERDICT_LABEL,
            MANNEQUIN_ORIGIN_LABEL,
            NO_ORIGINAL_LIKENESS_LABEL,
            PLANET_DATA_LABEL,
        ),
    )

    scene_input = MangaSceneInput(
        id="giant-sword-swing",
        title=meta.title_ko,
        planet=planet,
        actors=(
            SceneActor(
                id="wielder",
                name="Kinetra 도검 마네킹",
                role=ActorRole.PERFORMER,
                mass=MassQuantity(value=75.0, unit=Unit.KG, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO),
                characteristic_length=PositiveLengthQuantity(
                    value=1.75, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO
                ),
                notes="자체 제작 강체 마네킹(kinetra-mannequin-v1)",
            ),
            SceneActor(
                id="giant_blade",
                name="대형 강체 도검 (추상 모델)",
                role=ActorRole.PROP,
                mass=MassQuantity(value=120.0, unit=Unit.KG, badge=Badge.DECLARED, source=_SRC_T03_DECLARED),
                characteristic_length=PositiveLengthQuantity(
                    value=2.62, unit=Unit.M, badge=Badge.DECLARED, source=_SRC_T03_DECLARED
                ),
                notes="단순 직육면체 조합 강체; 특정 작품의 무기 외형을 사용하지 않는다",
            ),
        ),
        claim=SceneClaim(
            summary=meta.summary_ko,
            scene_kind=SceneKind.IMPACT,
            subject_actor="wielder",
            target_actor="giant_blade",
            kinematics=ClaimedKinematics(
                impact_speed=SpeedQuantity(
                    value=18.0, unit=Unit.M_PER_S, badge=Badge.DECLARED, source=_SRC_T03_DECLARED
                ),
                duration=DurationQuantity(value=0.4, unit=Unit.S, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                stopping_distance=PositiveLengthQuantity(
                    value=0.25, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE
                ),
            ),
            loads=ClaimedLoads(
                energy=EnergyQuantity(value=12000.0, unit=Unit.J, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
            ),
        ),
        assumptions=AssumptionTable(
            assumptions=(
                Assumption(
                    key="swing_arc_duration",
                    label="휘두르기 가속 시간 추정",
                    value=_qty(0.4, Unit.S, Badge.ESTIMATE, _SRC_T03_ESTIMATE),
                    distribution=UniformDistribution(
                        kind="uniform",
                        low=0.25,
                        high=0.6,
                        badge=Badge.ESTIMATE,
                        source=_SRC_T03_ESTIMATE,
                    ),
                    confidence=Confidence.LOW,
                    editable=True,
                ),
            )
        ),
        out_of_model_flags=(
            OutOfModelFlag(
                kind=OutOfModelKind.NON_RIGID_DESTRUCTION,
                element="목표물 절단 및 파쇄",
                reason="재료 절단·파단 역학은 강체 접촉 모델 밖이며 도검의 관성·토크·전복 거동만 시뮬레이션한다",
            ),
        ),
        source_note="T-03 canonical rigid-body archetype: giant-sword-swing (IP-free abstract physics scene)",
    )

    pedestal = _pivot_pedestal_part_def()
    mannequin = mannequin_part_def()
    blade = _giant_blade_part_def()
    steel = _catalog_steel()

    # Pedestal stands on z=0, pivot_top at (0, 0, 1.2) with identity orientation.
    # Mannequin stands on pedestal deck at (-0.35, 0, 0.12) welded via fixed joint.
    # Oversized blade attaches at hilt_pivot (0, 0, 1.2) via a vertical-plane hinge (Y axis)
    # so gravity/torque rotates the blade in the X-Z plane (pitching down from horizontal).
    project = Project(
        design=DesignSpec(
            materials=(steel,),
            parts=(pedestal, mannequin, blade),
            instances=(
                Instance(
                    id="stance_base",
                    part=pedestal.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 400.0, Unit.KG, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("height", 1.2, Unit.M, Badge.DEFAULT, _SRC_T03_DEFAULT),
                    ),
                    pose=_pose(0.0, 0.0, 0.0),
                ),
                Instance(
                    id="wielder",
                    part=mannequin.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 75.0, Unit.KG, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                        _param_val("stature", 1.75, Unit.M, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                    ),
                    pose=_pose(-0.35, 0.0, 0.12),
                ),
                Instance(
                    id="giant_blade",
                    part=blade.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 120.0, Unit.KG, Badge.DECLARED, _SRC_T03_DECLARED),
                        _param_val("blade_length", 2.2, Unit.M, Badge.DECLARED, _SRC_T03_DECLARED),
                    ),
                    pose=_pose(0.0, 0.0, 1.2),
                ),
            ),
            joints=(
                Joint(
                    id="wielder_stance",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="stance_base", snap_point="deck"),
                    b=SnapRef(instance="wielder", snap_point="feet_base"),
                ),
                Joint(
                    id="swing_hinge",
                    kind=JointKind.HINGE,
                    a=SnapRef(instance="stance_base", snap_point="pivot_top"),
                    b=SnapRef(instance="giant_blade", snap_point="hilt_pivot"),
                    axis=JointAxis(x=0.0, y=1.0, z=0.0, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
                    limits=JointLimits(
                        lower=_qty(-math.pi / 2.0, Unit.RAD, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        upper=_qty(math.pi / 2.0, Unit.RAD, Badge.DEFAULT, _SRC_T03_DEFAULT),
                    ),
                ),
            ),
        ),
        world=World(planet=planet),
        assumptions=scene_input.assumptions,
    )

    goal = Goal(
        conditions=(
            RotationCondition(kind="rotation", id="swing_90deg", instance="giant_blade", axis="y", angle_deg=90.0),
            TimeLimitCondition(kind="time_limit", id="within_1_2s", seconds=1.2),
        )
    )
    return meta, scene_input, project, goal


def _build_boulder_throw(planet: str) -> tuple[MangaRigidSceneMetadata, MangaSceneInput, Project, Goal]:
    meta = MangaRigidSceneMetadata(
        id="boulder-throw",
        archetype=RigidSceneArchetype.BOULDER_THROW,
        scene_kind=SceneKind.THROW,
        title_ko="대형 암석 투척 (추상 강체 사고실험)",
        summary_ko="75 kg 자체 마네킹이 500 kg 구형 암석을 45도 각도로 25 m 수평 투척한다",
        uses_mannequin=True,
        suggested_duration_s=3.0,
        rigid_body_scope_ko="암석 투사체의 이륙 이후 포물선 비행, 집중 공기 항력, 착지 바운스를 강체 모델로 시뮬레이션한다",
        out_of_model_notes_ko=(
            "맨손 파지·암석 파쇄 및 지면 크레이터 형성은 모델 밖이며 강체 투사체 비행 구간만 다룬다",
        ),
        labels=(
            STARTER_SCENE_NOT_VERDICT_LABEL,
            MANNEQUIN_ORIGIN_LABEL,
            NO_ORIGINAL_LIKENESS_LABEL,
            PLANET_DATA_LABEL,
            SIMPLIFIED_LAUNCH_LABEL,
        ),
    )

    scene_input = MangaSceneInput(
        id="boulder-throw",
        title=meta.title_ko,
        planet=planet,
        actors=(
            SceneActor(
                id="thrower",
                name="Kinetra 투척 마네킹",
                role=ActorRole.PERFORMER,
                mass=MassQuantity(value=75.0, unit=Unit.KG, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO),
                characteristic_length=PositiveLengthQuantity(
                    value=1.75, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO
                ),
                notes="자체 제작 강체 마네킹(kinetra-mannequin-v1)",
            ),
            SceneActor(
                id="boulder",
                name="구형 강체 암석",
                role=ActorRole.PROJECTILE,
                mass=MassQuantity(value=500.0, unit=Unit.KG, badge=Badge.DECLARED, source=_SRC_T03_DECLARED),
                characteristic_length=PositiveLengthQuantity(
                    value=0.72, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE
                ),
                notes="반지름 0.36 m 구형 강체(밀도 약 2560 kg/m^3 수준 화강암 규모 추정)",
            ),
        ),
        claim=SceneClaim(
            summary=meta.summary_ko,
            scene_kind=SceneKind.THROW,
            subject_actor="thrower",
            target_actor="boulder",
            kinematics=ClaimedKinematics(
                horizontal_distance=LengthQuantity(
                    value=25.0, unit=Unit.M, badge=Badge.DECLARED, source=_SRC_T03_DECLARED
                ),
                height=LengthQuantity(value=1.5, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                speed=SpeedQuantity(value=16.0, unit=Unit.M_PER_S, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                duration=DurationQuantity(value=0.35, unit=Unit.S, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                launch_angle=AngleQuantity(
                    value=math.pi / 4.0, unit=Unit.RAD, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT
                ),
            ),
            loads=ClaimedLoads(
                force=ForceQuantity(value=23000.0, unit=Unit.N, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
            ),
        ),
        assumptions=AssumptionTable(
            assumptions=(
                Assumption(
                    key="release_height",
                    label="투척 이륙 높이 추정",
                    value=_qty(1.5, Unit.M, Badge.ESTIMATE, _SRC_T03_ESTIMATE),
                    distribution=UniformDistribution(
                        kind="uniform",
                        low=1.1,
                        high=1.9,
                        badge=Badge.ESTIMATE,
                        source=_SRC_T03_ESTIMATE,
                    ),
                    confidence=Confidence.LOW,
                    editable=True,
                ),
            )
        ),
        out_of_model_flags=(
            OutOfModelFlag(
                kind=OutOfModelKind.NON_RIGID_DESTRUCTION,
                element="착지 지점 암석 파쇄",
                reason="충돌 파편화와 지반 함몰은 강체 모델 밖이며 투사체 비행·착지 위치만 검증한다",
            ),
        ),
        source_note="T-03 canonical rigid-body archetype: boulder-throw (IP-free abstract physics scene)",
    )

    # Starter project:
    # Pedestal on z = 0 (height 1.1 m), thrower mannequin welded to its deck,
    # separator tilted at 45 deg around Y so face_b pushes boulder along (+X, +Z) at 45 deg!
    # Let's compute exact snap positions with _ROT_Y_45:
    # We want separator's face_b to point along (+cos45, 0, +sin45) = (+s2, 0, +s2), where s2 = sqrt(0.5).
    # In separator local frame, face_b is at (0, 0, -L/2) with outward normal (0, 0, -1).
    # Rotate separator by q_sep so local -Z maps to (+s2, 0, +s2):
    # i.e. local +Z maps to (-s2, 0, -s2).
    # Rotate around Y by theta = -135 deg (-3*pi/4):
    #   R_y(theta) * (0, 0, 1) = (sin(theta), 0, cos(theta)) = (-s2, 0, -s2)
    #   R_y(theta) * (0, 0, -1) = (+s2, 0, +s2)  (face_b outward normal -> launch direction!)
    # Check boulder orientation:
    # In boulder local frame, mount_bottom is at (0, 0, -r) with outward normal (0, 0, -1).
    # If boulder is rotated by q_boulder = R_y(+45 deg):
    #   R_y(+45) * (0, 0, -r) = (-r*s2, 0, -r*s2)
    #   So boulder centre = face_b_world + (+r*s2, 0, +r*s2)!
    # Check pedestal top snap: pedestal.pivot_top is at (0, 0, 1.10).
    # Separator face_a is at local (0, 0, +L/2) -> in world: sep_pos + (-s2*L/2, 0, -s2*L/2).
    # Setting face_a_world = (0, 0, 1.10) => sep_pos = (+s2*L/2, 0, 1.10 + s2*L/2).
    # Then face_b_world = sep_pos + (+s2*L/2, 0, +s2*L/2) = (+s2*L, 0, 1.10 + s2*L).
    # And boulder_pos = face_b_world + (+r*s2, 0, +r*s2) = (s2*(L+r), 0, 1.10 + s2*(L+r)).
    # Verify non-overlap: pedestal top is at z=1.10, separator is a cylinder of radius 0.20 and length 0.08
    # tilted at 45 deg; its lowest corner could dip below z=1.10 by radius*sin45 ~ 0.14 if mounted right at z=1.10.
    # Instead, let's mount separator on pedestal's top with a small radius (0.10 m) or offset pedestal column
    # cleanly, OR use a clean vertical-launch + ramp or mount at the front face with exact geometry!
    # Better yet: use a clean angled cradle on top of launch_base where sep_pos is clear of pedestal,
    # OR keep pedestal's top flat and place separator upright? No, angled throw needs +X velocity!
    # Let's check: if separator is rotated by -135 deg around Y, its face_a is a circular face of radius r_sep
    # tilted 45 deg, so its lowest point is at z = z_face_a - r_sep * s2. That would overlap a horizontal box at z = z_face_a!
    # Cleanest, zero-overlap geometry: use a horizontal launch stage mounted on side_px of launch_base (or pedestal)
    # OR mount separator horizontally on `side_px` (normal +X, zero overlap!) and give launch_base height = 1.4 m!
    # Wait: if separator is mounted on `side_px` (+X face of pedestal column):
    # - pedestal column has x in [-0.12, +0.12], z in [0.12, 1.60].
    # - `side_px` is at (0.12, 0, 1.40) with outward +X.
    # - Separator rotated by _ROT_Y_NEG90: local +Z -> -X (so face_a is at -X, flush with x=0.12!),
    #   local -Z -> +X (so face_b is at x = 0.12 + 0.08 = 0.20, outward normal +X!).
    # - Boulder rotated by _ROT_Y_POS90: local -Z -> -X (so mount_bottom is at -r along X, flush with x=0.20!),
    #   boulder centre is at (0.20 + 0.36, 0, 1.40) = (0.56, 0, 1.40).
    # - Zero overlap! Exact snap coincidence! And when separator fires, boulder shoots along +X at z=1.40 m!
    # Wait: can we also launch at 45 deg with zero overlap? Yes! On a ramp or by putting a small angled block
    # or simply launching horizontally from elevated launch_base, OR launching diagonally from a corner where
    # pedestal doesn't extend past x=0.12 and z=1.60:
    # Even simpler: put face_a on a small standoff at (0.12, 0, 1.60) — wait, check_placement tests convex bodies
    # directly. If separator is at x > 0.12 + r_sep*s2 and z > 1.60 + r_sep*s2, it wouldn't touch the column unless
    # the snap point is on the box. Wait: if `side_px` is flat vertical at x = 0.60, horizontal launch along +X
    # from z = 1.50 m gives clean projectile motion along +X with zero overlap, AND we can place a RampProp
    # right in front or launch horizontally at 20 m/s! Wait: a horizontal throw from z = 1.5 m lands at
    # x = v * sqrt(2 * 1.5 / g) ≈ 20 * 0.55 = 11 m on Earth, whereas an upward component reaches 25 m easily.
    # How do we get an upward 45 deg launch with ZERO overlap in check_placement?
    # Easy! Put a Sphere component at the top of the pedestal! Wait — a sphere of radius 0.12 m centred at (0, 0, 1.38)
    # has a surface point at (0.12*s2, 0, 1.38 + 0.12*s2) with outward normal (+s2, 0, +s2)!
    # Because the sphere is strictly convex, a tangent plane at that point has ZERO overlap with a cylinder
    # (the separator) sitting on the outside of that tangent plane!
    # Let's verify that mathematically!
    # Sphere centre C = (0, 0, 1.38), radius R = 0.12.
    # Tangent point P = C + R * u, where u = (s2, 0, s2).
    # Separating plane between sphere and separator cylinder: normal = u, offset = dot(u, P).
    # Every point X in sphere satisfies dot(u, X - C) <= R => dot(u, X) <= dot(u, P).
    # Every point Y in separator cylinder (centred at P + (L/2)*u, axis u, half-length L/2) satisfies
    # dot(u, Y) >= dot(u, P).
    # Therefore `cx.separated(sphere, separator)` is EXACTLY TRUE with separating axis u!
    # And the column below the sphere stops at z = 1.38 - 0.12 = 1.26, while the separator's lowest z is
    # z_P - r_sep * s2 = (1.38 + 0.12*s2) - 0.10*s2 = 1.38 + 0.02*s2 = 1.394 > 1.26!
    # So the separator is ALSO strictly separated from the column AND the base slab AND the mannequin!
    # And similarly the boulder sphere of radius 0.36 sits at P + (L + 0.36)*u, strictly separated from the
    # separator along axis u!
    # That is geometrically exact, elegant, 100% overlap-free, and launches at true 45 degrees!
    s2 = math.sqrt(0.5)
    col_h = 1.26
    knuckle_r = 0.12
    knuckle_z = col_h + knuckle_r  # 1.38 m
    snap_x = knuckle_r * s2
    snap_z = knuckle_z + knuckle_r * s2
    sep_len = 0.08
    sep_r = 0.10
    boulder_r = 0.36

    # Quaternion for R_y(-135 deg): maps local +Z -> (-s2, 0, -s2), local -Z -> (+s2, 0, +s2)
    q_sep_45 = Quaternion(x=0.0, y=math.sin(-3.0 * math.pi / 8.0), z=0.0, w=math.cos(-3.0 * math.pi / 8.0))
    # Quaternion for R_y(+45 deg): maps local -Z -> (-s2, 0, -s2)
    q_boulder_45 = _ROT_Y_45

    throw_stand = PartDef(
        id="throw-stand",
        name="Rigid Throw Launch Pedestal",
        parameters=(_param_def("mass", Unit.KG, default=5000.0, lo=50.0, hi=50000.0),),
        snap_points=(
            SnapPoint(
                id="deck",
                kind="surface",
                accepts=("surface", "face"),
                position=_pos(-0.45, 0.0, 0.12),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
            SnapPoint(
                id="launch_socket",
                kind="surface",
                accepts=("surface", "face", "payload_seat"),
                position=_pos(snap_x, 0.0, snap_z),
                orientation=q_boulder_45,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_T03_DEFAULT,
            components=(
                ShapeComponent(
                    id="base_slab",
                    operation="add",
                    primitive=ShapeBox(kind="box", size_x=_ax(1.4), size_y=_ax(1.0), size_z=_ax(0.12)),
                    position=_pos(-0.1, 0.0, 0.06),
                ),
                ShapeComponent(
                    id="post",
                    operation="add",
                    primitive=ShapeBox(kind="box", size_x=_ax(0.20), size_y=_ax(0.20), size_z=_ax(col_h - 0.12)),
                    position=_pos(0.0, 0.0, 0.12 + (col_h - 0.12) / 2.0),
                ),
                ShapeComponent(
                    id="knuckle",
                    operation="add",
                    primitive=ShapeSphere(kind="sphere", radius=_ax(knuckle_r)),
                    position=_pos(0.0, 0.0, knuckle_z),
                ),
            ),
        ),
        mass_parameter="mass",
    )

    launcher = _impulse_launcher_part_def()
    mannequin = mannequin_part_def()
    boulder = _boulder_part_def()
    steel = _catalog_steel()

    sep_x = snap_x + (sep_len / 2.0) * s2
    sep_z = snap_z + (sep_len / 2.0) * s2
    boulder_x = snap_x + (sep_len + boulder_r) * s2
    boulder_z = snap_z + (sep_len + boulder_r) * s2

    # 500 kg boulder at 16 m/s -> ~8000 N*s declared separation impulse (with 5000 kg anchor, ~14.5 m/s)
    project = Project(
        design=DesignSpec(
            materials=(steel,),
            parts=(throw_stand, mannequin, launcher, boulder),
            instances=(
                Instance(
                    id="throw_stand",
                    part=throw_stand.id,
                    material=steel.id,
                    pose=_pose(0.0, 0.0, 0.0),
                ),
                Instance(
                    id="thrower",
                    part=mannequin.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 75.0, Unit.KG, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                        _param_val("stature", 1.75, Unit.M, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                    ),
                    pose=_pose(-0.45, 0.0, 0.12),
                ),
                Instance(
                    id="throw_stage",
                    part=launcher.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 5.0, Unit.KG, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("radius", sep_r, Unit.M, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("length", sep_len, Unit.M, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("separation_impulse", 8800.0, Unit.N_S, Badge.DECLARED, _SRC_T03_SEPARATOR),
                    ),
                    pose=_pose(sep_x, 0.0, sep_z, q_sep_45),
                ),
                Instance(
                    id="boulder",
                    part=boulder.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 500.0, Unit.KG, Badge.DECLARED, _SRC_T03_DECLARED),
                        _param_val("radius", boulder_r, Unit.M, Badge.ESTIMATE, _SRC_T03_ESTIMATE),
                    ),
                    pose=_pose(boulder_x, 0.0, boulder_z, q_boulder_45),
                ),
            ),
            joints=(
                Joint(
                    id="thrower_stance",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="throw_stand", snap_point="deck"),
                    b=SnapRef(instance="thrower", snap_point="feet_base"),
                ),
                Joint(
                    id="stand_to_stage",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="throw_stand", snap_point="launch_socket"),
                    b=SnapRef(instance="throw_stage", snap_point="face_a"),
                ),
                Joint(
                    id="stage_to_boulder",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="throw_stage", snap_point="face_b"),
                    b=SnapRef(instance="boulder", snap_point="mount_bottom"),
                ),
            ),
            schedule=ControlSchedule(
                entries=(
                    SeparateEntry(
                        type="separate",
                        id="release_boulder",
                        separator="throw_stage",
                        at=0.05,
                        badge=Badge.DECLARED,
                        source=_SRC_T03_SEPARATOR,
                    ),
                )
            ),
        ),
        world=World(planet=planet),
        assumptions=scene_input.assumptions,
    )

    goal = Goal(
        conditions=(
            ReachCondition(
                kind="reach",
                id="boulder_range_25m",
                instance="boulder",
                region=GoalBox(min=Point(x=24.0, y=-5.0, z=0.0), max=Point(x=40.0, y=5.0, z=15.0)),
            ),
            TimeLimitCondition(kind="time_limit", id="within_3s", seconds=3.0),
        )
    )
    return meta, scene_input, project, goal


def _build_wall_run_cliff_landing(planet: str) -> tuple[MangaRigidSceneMetadata, MangaSceneInput, Project, Goal]:
    meta = MangaRigidSceneMetadata(
        id="wall-run-cliff-landing",
        archetype=RigidSceneArchetype.WALL_RUN_CLIFF_LANDING,
        scene_kind=SceneKind.IMPACT,
        title_ko="벽면 질주 및 절벽 착지 (추상 강체 사고실험)",
        summary_ko="75 kg 자체 마네킹이 8 m 높이 절벽 단차에서 수평 10 m/s로 뛰어내려 평지에 착지한다",
        uses_mannequin=True,
        suggested_duration_s=2.5,
        rigid_body_scope_ko="절벽 단차·경사로 지형 소품 위 이탈 이후 자유 낙하, 착지 충격 속도, 착지 자세 기울기를 강체 모델로 시뮬레이션한다",
        out_of_model_notes_ko=(
            "벽면 흡착력·초자연적 마찰 증가·연조직 충격 흡수(관절 굴곡 생체역학)는 모델 밖이며 강체 낙하·착지 조건만 검증한다",
        ),
        labels=(
            STARTER_SCENE_NOT_VERDICT_LABEL,
            MANNEQUIN_ORIGIN_LABEL,
            NO_ORIGINAL_LIKENESS_LABEL,
            PLANET_DATA_LABEL,
            SIMPLIFIED_LAUNCH_LABEL,
        ),
    )

    scene_input = MangaSceneInput(
        id="wall-run-cliff-landing",
        title=meta.title_ko,
        planet=planet,
        actors=(
            SceneActor(
                id="runner",
                name="Kinetra 질주 마네킹",
                role=ActorRole.PERFORMER,
                mass=MassQuantity(value=75.0, unit=Unit.KG, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO),
                characteristic_length=PositiveLengthQuantity(
                    value=1.75, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO
                ),
                notes="자체 제작 강체 마네킹(kinetra-mannequin-v1)",
            ),
        ),
        claim=SceneClaim(
            summary=meta.summary_ko,
            scene_kind=SceneKind.IMPACT,
            subject_actor="runner",
            kinematics=ClaimedKinematics(
                height=LengthQuantity(value=8.0, unit=Unit.M, badge=Badge.DECLARED, source=_SRC_T03_DECLARED),
                speed=SpeedQuantity(value=10.0, unit=Unit.M_PER_S, badge=Badge.DECLARED, source=_SRC_T03_DECLARED),
                impact_speed=SpeedQuantity(
                    value=16.0, unit=Unit.M_PER_S, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE
                ),
                stopping_distance=PositiveLengthQuantity(
                    value=0.6, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE
                ),
                horizontal_distance=LengthQuantity(
                    value=12.0, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE
                ),
            ),
        ),
        assumptions=AssumptionTable(
            assumptions=(
                Assumption(
                    key="landing_crouch_stroke",
                    label="착지 감속 유효 스트로크 추정",
                    value=_qty(0.6, Unit.M, Badge.ESTIMATE, _SRC_T03_ESTIMATE),
                    distribution=UniformDistribution(
                        kind="uniform",
                        low=0.35,
                        high=0.85,
                        badge=Badge.ESTIMATE,
                        source=_SRC_T03_ESTIMATE,
                    ),
                    confidence=Confidence.LOW,
                    editable=True,
                ),
            )
        ),
        out_of_model_flags=(
            OutOfModelFlag(
                kind=OutOfModelKind.NON_RIGID_DESTRUCTION,
                element="착지 지점 충격 흡수 굴곡 및 바닥 파손",
                reason="다관절 능동 충격 흡수 제어와 바닥 파쇄는 모델 밖이며 강체 착지 속도·자세를 평가한다",
            ),
        ),
        source_note="T-03 canonical rigid-body archetype: wall-run-cliff-landing (IP-free abstract physics scene)",
    )

    # Starter project:
    # Cliff StepProp: 4 m x 4 m, height 8.0 m, centred at (0, 0) -> top surface is at z = 8.0 m, x in [-2, +2].
    # Landing RampProp (optional wall-run transition) at x = 8.0 m.
    # On top of the cliff step at z = 8.0 m sits a flat launch_base (height 0.10 m) + horizontal impulse launcher
    # pushing the runner along +X off the cliff edge!
    # Wait: let's check exact non-overlap with cliff top z = 8.0 m:
    # - `cliff_anchor` (launch_base): length 0.8 m, width 0.8 m, height 0.10 m, pose (0.6, 0.0, 8.0)
    #   -> sits right on top of the cliff step (z in [8.0, 8.1], x in [0.2, 1.0]).
    # - `run_launcher` (impulse_launcher): mounted on `cliff_anchor.side_px` at (1.0, 0.0, 8.05) — wait,
    #   if separator has radius 0.05 (length 0.08), centre at (1.04, 0.0, 8.05), its lowest z is 8.00 (no overlap with step!).
    # - Wait: mannequin `back_mount` is at (-0.10 * 1.75, 0, 0.66 * 1.75) = (-0.175, 0, 1.155) with normal -X!
    #   If we connect `run_launcher.face_b` to `runner.back_mount`, then `run_launcher` sits at z = 8.0 + 1.155 = 9.155 m!
    #   Let's mount `run_launcher` on a clean vertical push-block of height 1.25 m sitting on the cliff at z = 8.0 m:
    #   - `push_block`: box x in [0.2, 0.6] (len 0.4), y in [-0.3, 0.3], z in [8.0, 9.25] (height 1.25),
    #     snap `push_face` at (0.6, 0.0, 8.0 + 1.155 = 9.155) with outward +X!
    #   - `run_launcher` (length 0.08, radius 0.08) with _ROT_Y_NEG90:
    #     face_a (+Z local -> -X world) at (0.6, 0.0, 9.155) => centre at (0.64, 0.0, 9.155),
    #     face_b (-Z local -> +X world) at (0.68, 0.0, 9.155).
    #   - `runner` (mannequin, stature 1.75 m): back_mount is at (-0.175, 0, 1.155) in local frame.
    #     So runner pose = (0.68 + 0.175, 0.0, 8.0) = (0.855, 0.0, 8.0)!
    #     Check runner lowest z: feet_base at z = 8.0 (resting cleanly on top of the cliff step at z = 8.0!).
    #     Check runner feet x: foot_left/right x in [0.855 + 0.035 - 0.13125, 0.855 + 0.035 + 0.13125] = [0.75875, 1.02125],
    #     clearly > 0.68 (no overlap with push_block or run_launcher!).
    #     And runner torso x in [0.855 - 0.175, 0.855 + 0.175] = [0.68, 1.03], flush at x = 0.68 with face_b!
    #     And runner is well inside the cliff x in [-2.0, +2.0] before launch, then launches horizontally at ~10 m/s
    #     off the cliff edge at x = 2.0 m and falls 8 m to the ground plane z = 0!
    cliff_height = 8.0
    stature = 1.75
    back_z_local = 0.66 * stature  # 1.155 m
    back_x_local = -0.10 * stature  # -0.175 m
    sep_len = 0.08

    push_block = PartDef(
        id="cliff-push-block",
        name="Cliff Edge Launch Block",
        parameters=(_param_def("mass", Unit.KG, default=3000.0, lo=20.0, hi=50000.0),),
        snap_points=(
            SnapPoint(
                id="push_face",
                kind="surface",
                accepts=("surface", "face"),
                position=_pos(0.20, 0.0, back_z_local),
                orientation=_ROT_Y_POS90,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_T03_DEFAULT,
            components=(
                ShapeComponent(
                    id="block",
                    operation="add",
                    primitive=ShapeBox(kind="box", size_x=_ax(0.40), size_y=_ax(0.60), size_z=_ax(1.30)),
                    position=_pos(0.0, 0.0, 0.65),
                ),
            ),
        ),
        mass_parameter="mass",
    )

    launcher = _impulse_launcher_part_def()
    mannequin = mannequin_part_def()
    al = _catalog_aluminum()

    block_x = 0.40
    face_x = block_x + 0.20  # 0.60
    sep_x = face_x + sep_len / 2.0  # 0.64
    runner_x = face_x + sep_len - back_x_local  # 0.68 + 0.175 = 0.855

    cliff_step = StepProp(
        kind="step",
        id="cliff_ledge",
        material=al.id,
        placement=Placement(x=0.0, y=0.0, yaw=0.0, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
        length=PropSize(value=4.0, unit=Unit.M, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
        width=PropSize(value=4.0, unit=Unit.M, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
        height=PropSize(value=cliff_height, unit=Unit.M, badge=Badge.DECLARED, source=_SRC_T03_DECLARED),
    )

    project = Project(
        design=DesignSpec(
            materials=(al,),
            parts=(push_block, launcher, mannequin),
            instances=(
                Instance(
                    id="cliff_anchor",
                    part=push_block.id,
                    material=al.id,
                    pose=_pose(block_x, 0.0, cliff_height),
                ),
                Instance(
                    id="run_stage",
                    part=launcher.id,
                    material=al.id,
                    parameters=(
                        _param_val("mass", 5.0, Unit.KG, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("radius", 0.08, Unit.M, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("length", sep_len, Unit.M, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("separation_impulse", 780.0, Unit.N_S, Badge.DECLARED, _SRC_T03_SEPARATOR),
                    ),
                    pose=_pose(sep_x, 0.0, cliff_height + back_z_local, _ROT_Y_NEG90),
                ),
                Instance(
                    id="runner",
                    part=mannequin.id,
                    material=al.id,
                    parameters=(
                        _param_val("mass", 75.0, Unit.KG, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                        _param_val("stature", stature, Unit.M, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                    ),
                    pose=_pose(runner_x, 0.0, cliff_height),
                ),
            ),
            joints=(
                Joint(
                    id="block_to_stage",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="cliff_anchor", snap_point="push_face"),
                    b=SnapRef(instance="run_stage", snap_point="face_a"),
                ),
                Joint(
                    id="stage_to_runner",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="run_stage", snap_point="face_b"),
                    b=SnapRef(instance="runner", snap_point="back_mount"),
                ),
            ),
            schedule=ControlSchedule(
                entries=(
                    SeparateEntry(
                        type="separate",
                        id="sprint_off_cliff",
                        separator="run_stage",
                        at=0.05,
                        badge=Badge.DECLARED,
                        source=_SRC_T03_SEPARATOR,
                    ),
                )
            ),
        ),
        world=World(planet=planet, terrain_props=(cliff_step,)),
        assumptions=scene_input.assumptions,
    )

    goal = Goal(
        conditions=(
            ReachCondition(
                kind="reach",
                id="clear_cliff_zone",
                instance="runner",
                region=GoalBox(min=Point(x=6.0, y=-4.0, z=0.0), max=Point(x=30.0, y=4.0, z=12.0)),
            ),
            LandingCondition(
                kind="landing",
                id="upright_landing",
                instance="runner",
                max_tilt_deg=35.0,
                max_speed_m_s=18.0,
                touch=("runner",),
            ),
            TimeLimitCondition(kind="time_limit", id="within_2_5s", seconds=2.5),
        )
    )
    return meta, scene_input, project, goal


def _build_catapult_launch(planet: str) -> tuple[MangaRigidSceneMetadata, MangaSceneInput, Project, Goal]:
    meta = MangaRigidSceneMetadata(
        id="catapult-launch",
        archetype=RigidSceneArchetype.CATAPULT_LAUNCH,
        scene_kind=SceneKind.THROW,
        title_ko="지렛대 투석기 발사 (추상 강체 사고실험)",
        summary_ko="지렛대 투석기가 75 kg 자체 마네킹(또는 탑재체)을 경사 발사대에서 30 m 거리로 사출한다",
        uses_mannequin=True,
        suggested_duration_s=3.0,
        rigid_body_scope_ko="지렛대 회전 힌지·평형추·사출 분리 충격량·포물선 비행과 경사로 접촉을 강체 모델로 시뮬레이션한다",
        out_of_model_notes_ko=(
            "탄성 로프 비선형 히스테리시스·목재 파손·공기 와류는 모델 밖이며 강체 지렛대 및 투사체 궤적만 다룬다",
        ),
        labels=(
            STARTER_SCENE_NOT_VERDICT_LABEL,
            MANNEQUIN_ORIGIN_LABEL,
            NO_ORIGINAL_LIKENESS_LABEL,
            PLANET_DATA_LABEL,
            SIMPLIFIED_LAUNCH_LABEL,
        ),
    )

    scene_input = MangaSceneInput(
        id="catapult-launch",
        title=meta.title_ko,
        planet=planet,
        actors=(
            SceneActor(
                id="catapult_arm",
                name="강체 지렛대 투석기",
                role=ActorRole.PERFORMER,
                mass=MassQuantity(value=180.0, unit=Unit.KG, badge=Badge.DECLARED, source=_SRC_T03_DECLARED),
                characteristic_length=PositiveLengthQuantity(
                    value=3.0, unit=Unit.M, badge=Badge.DECLARED, source=_SRC_T03_DECLARED
                ),
                notes="단순 강체 지렛대 팔과 평형추 모델",
            ),
            SceneActor(
                id="rider",
                name="Kinetra 사출 마네킹",
                role=ActorRole.PROJECTILE,
                mass=MassQuantity(value=75.0, unit=Unit.KG, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO),
                characteristic_length=PositiveLengthQuantity(
                    value=1.75, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_MANNEQUIN_ANTHRO
                ),
                notes="자체 제작 강체 마네킹(kinetra-mannequin-v1)",
            ),
        ),
        claim=SceneClaim(
            summary=meta.summary_ko,
            scene_kind=SceneKind.THROW,
            subject_actor="catapult_arm",
            target_actor="rider",
            kinematics=ClaimedKinematics(
                horizontal_distance=LengthQuantity(
                    value=30.0, unit=Unit.M, badge=Badge.DECLARED, source=_SRC_T03_DECLARED
                ),
                height=LengthQuantity(value=1.5, unit=Unit.M, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                speed=SpeedQuantity(value=18.0, unit=Unit.M_PER_S, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                duration=DurationQuantity(value=0.3, unit=Unit.S, badge=Badge.ESTIMATE, source=_SRC_T03_ESTIMATE),
                launch_angle=AngleQuantity(
                    value=math.pi / 6.0, unit=Unit.RAD, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT
                ),
            ),
        ),
        assumptions=AssumptionTable(
            assumptions=(
                Assumption(
                    key="release_angle_rad",
                    label="투석기 이탈 각도 추정",
                    value=_qty(math.pi / 6.0, Unit.RAD, Badge.DEFAULT, _SRC_T03_DEFAULT),
                    distribution=UniformDistribution(
                        kind="uniform",
                        low=math.pi / 8.0,
                        high=math.pi / 3.0,
                        badge=Badge.ESTIMATE,
                        source=_SRC_T03_ESTIMATE,
                    ),
                    confidence=Confidence.LOW,
                    editable=True,
                ),
            )
        ),
        out_of_model_flags=(
            OutOfModelFlag(
                kind=OutOfModelKind.NON_RIGID_DESTRUCTION,
                element="지렛대 목재 탄성 변형 및 파손",
                reason="유연체 휨 변형과 파손은 FEM 영역으로 모델 밖이며 강체 힌지·이륙 궤적만 시뮬레이션한다",
            ),
        ),
        source_note="T-03 canonical rigid-body archetype: catapult-launch (IP-free abstract physics scene)",
    )

    # Starter project:
    # Weighted pivot pedestal (height 1.2 m) + hinged catapult_arm (length 3.0 m) + release separator on cradle
    # + Kinetra mannequin seated on the cradle, plus a catch/deflector ramp prop downrange.
    # Let's check geometry carefully for zero overlap:
    # - `catapult_frame` (pivot-pedestal, height 1.2 m): base slab z in [0, 0.12], column x in [-0.12, 0.12], z in [0.12, 1.20].
    # - Wait: if catapult_arm sits at pivot_top (0, 0, 1.20), its beam has z in [1.20 - 0.07, 1.20 + 0.07] = [1.13, 1.27],
    #   which overlaps the column top at z = 1.20!
    #   Good catch! Let's offset the pivot_top to y = 0 or make beam sit ABOVE z = 0 in arm local frame (z in [0, 0.14])
    #   so the bottom of the beam is at z = 1.20 (touching, zero overlap!).
    #   And put the counterweight at x = -0.90 (far from column x in [-0.12, 0.12], clear of z=0.12 since counterweight
    #   bottom is at 1.20 - 0.40 = 0.80 > 0.12!).
    # Let's verify every component of this clean catapult_arm:
    # - beam: x in [-0.90, +2.10] (length 3.0 m, centre +0.60), y in [-0.08, +0.08], z in [0.0, 0.14] (centre +0.07).
    #   At pose (0, 0, 1.20): z in [1.20, 1.34] -> strictly above pedestal column z in [0.12, 1.20]!
    # - counterweight: x in [-0.90, -0.50] (size 0.40, centre -0.70), y in [-0.20, +0.20], z in [-0.40, 0.0] (centre -0.20).
    #   At pose (0, 0, 1.20): x in [-0.90, -0.50], z in [0.80, 1.20] -> strictly separated from column (x in [-0.12, 0.12])
    #   and base slab (z in [0, 0.12])!
    # - cradle snap at (2.10, 0.0, 0.14) -> world (2.10, 0.0, 1.34), outward +Z.
    # - release separator (length 0.08, radius 0.12) flipped by _FLIP_X_QUAT at (2.10, 0.0, 1.38):
    #   face_a at z = 1.34 (joined to arm.cradle), face_b at z = 1.42 (outward +Z!).
    # - rider mannequin at (2.10, 0.0, 1.42) with feet_base at z = 1.42!
    #   When the counterweight pulls the short end down, the arm swings up and the scheduled separation at t=0.25 s
    #   releases the mannequin with the declared launch impulse!
    pedestal = _pivot_pedestal_part_def()
    arm = PartDef(
        id="catapult-arm",
        name="Rigid Lever Catapult Arm",
        parameters=(
            _param_def("mass", Unit.KG, default=180.0, lo=5.0, hi=10000.0),
            _param_def("arm_length", Unit.M, default=3.0, lo=0.8, hi=12.0),
        ),
        snap_points=(
            SnapPoint(
                id="pivot",
                kind="handle",
                accepts=("handle", "surface", "face"),
                position=_pos(0.0, 0.0, 0.0),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
            SnapPoint(
                id="cradle",
                kind="surface",
                accepts=("surface", "face", "payload_seat"),
                position=_pos(_ax(0.0, ("arm_length", 0.7)), 0.0, _ax(0.14)),
                orientation=_IDENT_QUAT,
                badge=Badge.DEFAULT,
                source=_SRC_T03_DEFAULT,
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=_SRC_T03_DEFAULT,
            components=(
                ShapeComponent(
                    id="beam",
                    operation="add",
                    primitive=ShapeBox(kind="box", 
                        size_x=_ax(0.0, ("arm_length", 1.0)),
                        size_y=_ax(0.16),
                        size_z=_ax(0.14),
                    ),
                    position=_pos(_ax(0.0, ("arm_length", 0.2)), 0.0, 0.07),
                ),
                ShapeComponent(
                    id="counterweight",
                    operation="add",
                    primitive=ShapeBox(kind="box", size_x=_ax(0.40), size_y=_ax(0.40), size_z=_ax(0.40)),
                    position=_pos(_ax(0.20, ("arm_length", -0.3)), 0.0, -0.20),
                ),
            ),
        ),
        mass_parameter="mass",
    )
    launcher = _impulse_launcher_part_def()
    mannequin = mannequin_part_def()
    steel = _catalog_steel()

    landing_ramp = RampProp(
        kind="ramp",
        id="downrange_marker_ramp",
        material=steel.id,
        placement=Placement(x=30.0, y=0.0, yaw=math.pi, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
        length=PropSize(value=4.0, unit=Unit.M, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
        width=PropSize(value=4.0, unit=Unit.M, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
        incline=Incline(value=0.35, unit=Unit.RAD, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
    )

    project = Project(
        design=DesignSpec(
            materials=(steel,),
            parts=(pedestal, arm, launcher, mannequin),
            instances=(
                Instance(
                    id="catapult_frame",
                    part=pedestal.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 1500.0, Unit.KG, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("height", 1.2, Unit.M, Badge.DEFAULT, _SRC_T03_DEFAULT),
                    ),
                    pose=_pose(0.0, 0.0, 0.0),
                ),
                Instance(
                    id="catapult_arm",
                    part=arm.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 180.0, Unit.KG, Badge.DECLARED, _SRC_T03_DECLARED),
                        _param_val("arm_length", 3.0, Unit.M, Badge.DECLARED, _SRC_T03_DECLARED),
                    ),
                    pose=_pose(0.0, 0.0, 1.2),
                ),
                Instance(
                    id="sling_release",
                    part=launcher.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 5.0, Unit.KG, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("radius", 0.12, Unit.M, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("length", 0.08, Unit.M, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        _param_val("separation_impulse", 1400.0, Unit.N_S, Badge.DECLARED, _SRC_T03_SEPARATOR),
                    ),
                    pose=_pose(2.1, 0.0, 1.38, _FLIP_X_QUAT),
                ),
                Instance(
                    id="rider",
                    part=mannequin.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", 75.0, Unit.KG, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                        _param_val("stature", 1.75, Unit.M, Badge.ESTIMATE, _SRC_MANNEQUIN_ANTHRO),
                    ),
                    pose=_pose(2.1, 0.0, 1.42),
                ),
            ),
            joints=(
                Joint(
                    id="catapult_pivot",
                    kind=JointKind.HINGE,
                    a=SnapRef(instance="catapult_frame", snap_point="pivot_top"),
                    b=SnapRef(instance="catapult_arm", snap_point="pivot"),
                    axis=JointAxis(x=0.0, y=1.0, z=0.0, badge=Badge.DEFAULT, source=_SRC_T03_DEFAULT),
                    limits=JointLimits(
                        lower=_qty(-math.pi / 3.0, Unit.RAD, Badge.DEFAULT, _SRC_T03_DEFAULT),
                        upper=_qty(math.pi / 3.0, Unit.RAD, Badge.DEFAULT, _SRC_T03_DEFAULT),
                    ),
                ),
                Joint(
                    id="cradle_to_release",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="catapult_arm", snap_point="cradle"),
                    b=SnapRef(instance="sling_release", snap_point="face_a"),
                ),
                Joint(
                    id="release_to_rider",
                    kind=JointKind.FIXED,
                    a=SnapRef(instance="sling_release", snap_point="face_b"),
                    b=SnapRef(instance="rider", snap_point="feet_base"),
                ),
            ),
            schedule=ControlSchedule(
                entries=(
                    SeparateEntry(
                        type="separate",
                        id="catapult_release",
                        separator="sling_release",
                        at=0.25,
                        badge=Badge.DECLARED,
                        source=_SRC_T03_SEPARATOR,
                    ),
                )
            ),
        ),
        world=World(planet=planet, terrain_props=(landing_ramp,)),
        assumptions=scene_input.assumptions,
    )

    goal = Goal(
        conditions=(
            ReachCondition(
                kind="reach",
                id="catapult_range_30m",
                instance="rider",
                region=GoalBox(min=Point(x=25.0, y=-6.0, z=0.0), max=Point(x=45.0, y=6.0, z=25.0)),
            ),
            TimeLimitCondition(kind="time_limit", id="within_3s", seconds=3.0),
        )
    )
    return meta, scene_input, project, goal


_BUILDERS = {
    RigidSceneArchetype.SUPER_JUMP: _build_super_jump,
    RigidSceneArchetype.GIANT_SWORD_SWING: _build_giant_sword_swing,
    RigidSceneArchetype.BOULDER_THROW: _build_boulder_throw,
    RigidSceneArchetype.WALL_RUN_CLIFF_LANDING: _build_wall_run_cliff_landing,
    RigidSceneArchetype.CATAPULT_LAUNCH: _build_catapult_launch,
}

_ID_TO_ARCHETYPE: dict[str, RigidSceneArchetype] = {
    "super-jump": RigidSceneArchetype.SUPER_JUMP,
    "giant-sword-swing": RigidSceneArchetype.GIANT_SWORD_SWING,
    "boulder-throw": RigidSceneArchetype.BOULDER_THROW,
    "wall-run-cliff-landing": RigidSceneArchetype.WALL_RUN_CLIFF_LANDING,
    "catapult-launch": RigidSceneArchetype.CATAPULT_LAUNCH,
}


def _resolve_archetype(scene_id: str | RigidSceneArchetype) -> RigidSceneArchetype:
    if isinstance(scene_id, RigidSceneArchetype):
        return scene_id
    if scene_id in _ID_TO_ARCHETYPE:
        return _ID_TO_ARCHETYPE[scene_id]
    try:
        return RigidSceneArchetype(scene_id)
    except ValueError as exc:
        known = ", ".join(sorted(_ID_TO_ARCHETYPE))
        raise KeyError(f"unknown rigid scene {scene_id!r}; available scenes: {known}") from exc


# --- Public Catalog API ---


def list_rigid_scenes() -> tuple[MangaRigidSceneMetadata, ...]:
    """Return metadata for every canonical T-03 rigid-body thought-experiment scene in catalog order."""
    return tuple(_BUILDERS[archetype]("earth")[0] for archetype in RigidSceneArchetype)


def rigid_scene_ids() -> tuple[str, ...]:
    """Return the stable hyphenated scene IDs of the canonical T-03 library."""
    return tuple(meta.id for meta in list_rigid_scenes())


def build_mannequin_project(
    *,
    planet: str = "earth",
    mass_kg: float = 75.0,
    stature_m: float = 1.75,
) -> Project:
    """Build a standalone compilable `Project` placing Kinetra's IP-free rigid mannequin on flat ground."""
    _validate_planet(planet)
    if not (10.0 <= mass_kg <= 500.0):
        raise ValueError(f"mass_kg must be in [10.0, 500.0], got {mass_kg}")
    if not (0.8 <= stature_m <= 3.0):
        raise ValueError(f"stature_m must be in [0.8, 3.0], got {stature_m}")
    mannequin = mannequin_part_def()
    steel = _catalog_steel()
    return Project(
        design=DesignSpec(
            materials=(steel,),
            parts=(mannequin,),
            instances=(
                Instance(
                    id="mannequin",
                    part=mannequin.id,
                    material=steel.id,
                    parameters=(
                        _param_val("mass", mass_kg, Unit.KG, Badge.DECLARED, _SRC_T03_DECLARED),
                        _param_val("stature", stature_m, Unit.M, Badge.DECLARED, _SRC_T03_DECLARED),
                    ),
                    pose=_pose(0.0, 0.0, 0.0),
                ),
            ),
        ),
        world=World(planet=planet),
    )


def build_rigid_scene_bundle(
    scene_id: str | RigidSceneArchetype,
    *,
    planet: str = "earth",
) -> RigidSceneBundle:
    """Build a complete, validated T-03 starter scene bundle for `scene_id` on `planet`.

    The returned bundle carries:
    - `scene_input`: T-01 `MangaSceneInput` with V5 provenance badges and explicit out-of-model notes.
    - `validation_report`: T-01 `SceneValidationReport` (`is_verdict=False`, `ready_for_necessary_screen=True`).
    - `project`: valid, compilable `kinetra_core.Project` containing Kinetra's IP-free mannequin and
      rigid-body scene setup (no hardcoded planet constants).
    - `goal`: `kinetra_judge.Goal` matching the rigid-body scene claim.
    """
    _validate_planet(planet)
    archetype = _resolve_archetype(scene_id)
    meta, scene_input, project, goal = _BUILDERS[archetype](planet)
    report = validate_manga_scene(scene_input)
    labels = tuple(dict.fromkeys((*meta.labels, INPUT_NOT_VERDICT_LABEL, *report.labels)))
    return RigidSceneBundle(
        metadata=meta,
        planet=planet,
        scene_input=scene_input,
        validation_report=report,
        project=project,
        goal=goal,
        labels=labels,
    )


def list_rigid_scene_bundles(*, planet: str = "earth") -> tuple[RigidSceneBundle, ...]:
    """Build every canonical T-03 rigid-body scene bundle on `planet`."""
    _validate_planet(planet)
    return tuple(build_rigid_scene_bundle(archetype, planet=planet) for archetype in RigidSceneArchetype)
