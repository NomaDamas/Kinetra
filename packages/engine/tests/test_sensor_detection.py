"""CB-06b (#325): Abstract sensor detection rules, occlusion, V5 provenance, and sensor fusion tests.

    uv run pytest packages/engine/tests/test_sensor_detection.py -q

Safety line: Game-level abstract detection (range, FOV, geometric line-of-sight) ONLY.
No explosives, no propellant chemistry, no warheads/fuzes, no real sensor physics,
no auto-tracking / auto-aim / real weapon guidance.
"""

from __future__ import annotations

import math

import pytest
from gltf_samples import catalog_material
from pydantic import ValidationError

from kinetra_core import (
    BADGE_LABEL_KO,
    AssumptionTable,
    Badge,
    Project,
    Quantity,
    RampProp,
    Source,
    StepProp,
    Unit,
    check_placement,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    PlayerSlot,
    PvpMatchConfig,
    SpawnTransform,
)
from kinetra_engine.pvp.sensors import (
    DEFAULT_MAX_RANGE_M,
    DETECTION_ASSUMPTION_LABEL,
    DETECTION_NO_GUIDANCE_LABEL,
    DETECTION_RULE_SHORT_LABEL,
    SENSOR_DETECTION_SCHEMA_VERSION,
    AabbOccluder,
    DetectionBlockReason,
    FusionRule,
    ObbOccluder,
    RangeFalloffMode,
    SensorDetectionError,
    SensorFusionTracker,
    SensorModel,
    SensorPose,
    SphereOccluder,
    TrackStatus,
    TriangleMeshOccluder,
    detection_assumption_rows,
    detection_core_assumptions,
    evaluate_arena_frame_detection,
    occluders_from_arena_scene,
    occluders_from_terrain_props,
)
from kinetra_engine.pvp.session import PvpArenaSession

SRC = {"ref": "CB-06b sensor detection test fixture: value chosen by test", "locator": "test_sensor_detection.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S = math.sqrt(0.5)
FACE_PLUS_X = {"x": 0.0, "y": S, "z": 0.0, "w": S}
FACE_MINUS_X = {"x": 0.0, "y": -S, "z": 0.0, "w": S}


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _pos(x: float, y: float, z: float) -> dict:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _snap(sid: str, kind: str, at: tuple[float, float, float], ori: dict = IDENT) -> dict:
    return {
        "id": sid,
        "kind": kind,
        "accepts": [kind],
        "badge": "declared",
        "source": SRC,
        "position": _pos(*at),
        "orientation": ori,
    }


def _box_part(pid: str, size: tuple[float, float, float], center: tuple[float, float, float], snaps: list[dict]) -> dict:
    sx, sy, sz = size
    return {
        "id": pid,
        "name": pid,
        "parameters": [],
        "snap_points": snaps,
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "body",
                    "operation": "add",
                    "primitive": {"kind": "box", "size_x": _ax(sx), "size_y": _ax(sy), "size_z": _ax(sz)},
                    "position": _pos(*center),
                }
            ],
        },
    }


def _simple_arena_project(
    name: str,
    *,
    terrain_props: list[dict] | None = None,
) -> Project:
    """Build a minimal valid single-body vehicle Project for arena LOS tests (planet constants loaded from data/bodies)."""
    chassis = _box_part(
        "chassis",
        (0.6, 0.4, 0.3),
        (0.0, 0.0, 0.15),
        [_snap("front", "plate", (0.3, 0.0, 0.15), FACE_PLUS_X)],
    )
    bumper = _box_part(
        "bumper",
        (0.1, 0.4, 0.3),
        (0.05, 0.0, 0.15),
        [_snap("back", "plate", (0.0, 0.0, 0.15), FACE_MINUS_X)],
    )
    doc = {
        "world": {
            "planet": "earth",
            "terrain_props": terrain_props or [],
        },
        "design": {
            "materials": [catalog_material("al6061-t6").model_dump(mode="json")],
            "parts": [chassis, bumper],
            "instances": [
                {
                    "id": "hull",
                    "part": "chassis",
                    "material": "al6061-t6",
                    "pose": {
                        "badge": "declared",
                        "source": SRC,
                        "position": {"x": 0.0, "y": 0.0, "z": 0.0},
                        "orientation": IDENT,
                    },
                },
                {
                    "id": "nose",
                    "part": "bumper",
                    "material": "al6061-t6",
                    "pose": {
                        "badge": "declared",
                        "source": SRC,
                        "position": {"x": 0.3, "y": 0.0, "z": 0.0},
                        "orientation": IDENT,
                    },
                },
            ],
            "joints": [
                {
                    "id": "j-nose",
                    "kind": "fixed",
                    "a": {"instance": "hull", "snap_point": "front"},
                    "b": {"instance": "nose", "snap_point": "back"},
                    "break_threshold": _q(500.0, "N"),
                }
            ],
            "actuators": [],
            "schedule": {"entries": []},
        },
        "assumptions": {"assumptions": []},
    }
    proj = Project.model_validate(doc)
    check_placement(proj)
    return proj


# --- 1. Core DoD tests: range limit, FOV cone, occlusion behind barrier --------------------------------------


def test_detection_clear_line_of_sight_within_range_and_fov() -> None:
    sensor = SensorModel.create(
        sensor_id="front-sight",
        max_range_m=30.0,
        fov_rad=math.radians(90.0),
        base_detection_prob=1.0,
    )
    observer = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0), yaw_rad=0.0, faction=PlayerSlot.P1)
    target = SensorPose.from_position_yaw("p2-hull", (15.0, 2.0, 1.0), yaw_rad=math.pi, faction=PlayerSlot.P2)

    res = sensor.evaluate(observer, target, tick=5, sim_time_s=0.1)

    assert res.detected is True
    assert res.in_range is True
    assert res.in_fov is True
    assert res.has_line_of_sight is True
    assert res.blocking_occluder_id is None
    assert res.blocked_by is DetectionBlockReason.NONE
    assert res.detection_probability == pytest.approx(1.0)
    assert res.distance_m == pytest.approx(math.hypot(15.0, 2.0))
    assert res.assumption_label == "게임 규칙: 탐지(실제 센서 모델이 아님)"
    assert DETECTION_ASSUMPTION_LABEL in res.labels
    assert GAME_PHYSICS_SAFETY_LABEL in res.labels


def test_detection_target_outside_range_limit_is_not_detected() -> None:
    """DoD: 거리 한계 밖의 상대는 탐지되지 않는다."""
    sensor = SensorModel.create(
        sensor_id="range-rule",
        max_range_m=20.0,
        fov_rad=2.0 * math.pi,
        base_detection_prob=1.0,
    )
    observer = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0), yaw_rad=0.0, faction=PlayerSlot.P1)
    just_inside = SensorPose.from_position_yaw("p2-in", (20.0, 0.0, 1.0), faction=PlayerSlot.P2)
    outside = SensorPose.from_position_yaw("p2-out", (20.01, 0.0, 1.0), faction=PlayerSlot.P2)

    res_in = sensor.evaluate(observer, just_inside)
    res_out = sensor.evaluate(observer, outside)

    assert res_in.detected is True
    assert res_in.in_range is True

    assert res_out.detected is False
    assert res_out.in_range is False
    assert res_out.detection_probability == 0.0
    assert res_out.blocked_by is DetectionBlockReason.OUT_OF_RANGE


def test_detection_target_behind_barrier_is_occluded_and_not_detected() -> None:
    """DoD: 가림막 뒤의 상대는 탐지되지 않는다."""
    sensor = SensorModel.create(
        sensor_id="los-rule",
        max_range_m=50.0,
        fov_rad=math.pi,
        base_detection_prob=1.0,
    )
    observer = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0), yaw_rad=0.0, faction=PlayerSlot.P1)
    target = SensorPose.from_position_yaw("p2-hull", (20.0, 0.0, 1.0), yaw_rad=math.pi, faction=PlayerSlot.P2)
    wall = AabbOccluder(
        id="cover-wall",
        min_corner=(9.5, -4.0, 0.0),
        max_corner=(10.5, 4.0, 3.0),
    )

    blocked = sensor.evaluate(observer, target, occluders=[wall])
    assert blocked.in_range is True
    assert blocked.in_fov is True
    assert blocked.has_line_of_sight is False
    assert blocked.detected is False
    assert blocked.detection_probability == 0.0
    assert blocked.blocked_by is DetectionBlockReason.OCCLUDED
    assert blocked.blocking_occluder_id == "cover-wall"
    assert blocked.blocking_distance_m == pytest.approx(9.5, abs=1e-6)

    # Moving target above the wall clears line of sight
    target_above = SensorPose.from_position_yaw("p2-hull", (20.0, 0.0, 6.0), faction=PlayerSlot.P2)
    clear = sensor.evaluate(observer, target_above, occluders=[wall])
    assert clear.has_line_of_sight is True
    assert clear.detected is True
    assert clear.blocking_occluder_id is None

    # A wall placed behind the target (at x=25) must NOT occlude the target at x=20
    wall_behind = AabbOccluder(
        id="rear-wall",
        min_corner=(25.0, -4.0, 0.0),
        max_corner=(26.0, 4.0, 3.0),
    )
    clear_rear = sensor.evaluate(observer, target, occluders=[wall_behind])
    assert clear_rear.has_line_of_sight is True
    assert clear_rear.detected is True


def test_detection_fov_horizontal_and_vertical_cones() -> None:
    sensor = SensorModel.create(
        sensor_id="narrow-cone",
        max_range_m=50.0,
        fov_rad=math.radians(60.0),  # +/- 30 deg horizontal
        vertical_fov_rad=math.radians(40.0),  # +/- 20 deg vertical
    )
    observer = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0), yaw_rad=0.0, faction=PlayerSlot.P1)

    # 20 deg off boresight -> inside horizontal FOV
    t_in = SensorPose.from_position_yaw(
        "p2-in",
        (10.0 * math.cos(math.radians(20.0)), 10.0 * math.sin(math.radians(20.0)), 1.0),
    )
    assert sensor.evaluate(observer, t_in).detected is True

    # 45 deg off boresight -> outside horizontal FOV
    t_out_h = SensorPose.from_position_yaw("p2-out-h", (10.0, 10.0, 1.0))
    res_h = sensor.evaluate(observer, t_out_h)
    assert res_h.in_range is True
    assert res_h.in_fov is False
    assert res_h.detected is False
    assert res_h.detection_probability == 0.0
    assert res_h.blocked_by is DetectionBlockReason.OUT_OF_FOV

    # Directly behind observer -> outside FOV
    t_back = SensorPose.from_position_yaw("p2-back", (-5.0, 0.0, 1.0))
    assert sensor.evaluate(observer, t_back).blocked_by is DetectionBlockReason.OUT_OF_FOV

    # Rotating observer by +90 deg (+Y forward) makes (0, 10, 1) dead-ahead
    observer_left = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0), yaw_rad=math.pi / 2.0)
    t_north = SensorPose.from_position_yaw("p2-north", (0.0, 10.0, 1.0))
    assert sensor.evaluate(observer_left, t_north).detected is True

    # High elevation (35 deg > 20 deg half vertical FOV) -> outside vertical FOV
    t_high = SensorPose.from_position_yaw(
        "p2-high",
        (10.0 * math.cos(math.radians(35.0)), 0.0, 1.0 + 10.0 * math.sin(math.radians(35.0))),
    )
    res_v = sensor.evaluate(observer, t_high)
    assert res_v.in_fov is False
    assert res_v.detected is False
    assert res_v.blocked_by is DetectionBlockReason.OUT_OF_FOV


def test_detection_obb_sphere_mesh_ground_and_owner_exclusion_occluders() -> None:
    sensor = SensorModel.create(sensor_id="geom-check", max_range_m=40.0, fov_rad=math.pi)
    observer = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0))
    target = SensorPose.from_position_yaw("p2-hull", (10.0, 0.0, 1.0))

    # Rotated OBB (45 deg yaw) sitting across the ray at x=5
    yaw = math.pi / 4.0
    obb = ObbOccluder(
        id="angled-barrier",
        center=(5.0, 0.0, 1.0),
        half_extents=(0.5, 2.0, 1.5),
        quat_wxyz=(math.cos(yaw / 2.0), 0.0, 0.0, math.sin(yaw / 2.0)),
    )
    res_obb = sensor.evaluate(observer, target, occluders=[obb])
    assert res_obb.detected is False
    assert res_obb.blocking_occluder_id == "angled-barrier"

    # Sphere occluder blocking ray
    sphere = SphereOccluder(id="boulder", center=(5.0, 0.2, 1.0), radius_m=0.8)
    res_sph = sensor.evaluate(observer, target, occluders=[sphere])
    assert res_sph.detected is False
    assert res_sph.blocking_occluder_id == "boulder"

    # Triangle mesh barrier blocking ray
    mesh = TriangleMeshOccluder(
        id="tri-shield",
        triangles=(
            ((4.0, -2.0, 0.0), (4.0, 2.0, 0.0), (4.0, 0.0, 3.0)),
        ),
    )
    res_mesh = sensor.evaluate(observer, target, occluders=[mesh])
    assert res_mesh.detected is False
    assert res_mesh.blocking_occluder_id == "tri-shield"

    # Owner exclusion: observer's own hull or target's own hull does not self-occlude
    own_hull = AabbOccluder(
        id="p1-hull-box",
        min_corner=(-0.5, -0.5, 0.0),
        max_corner=(0.5, 0.5, 2.0),
        owner_id="p1-hull",
    )
    target_hull = AabbOccluder(
        id="p2-hull-box",
        min_corner=(9.5, -0.5, 0.0),
        max_corner=(10.5, 0.5, 2.0),
        owner_id="p2-hull",
    )
    res_self = sensor.evaluate(observer, target, occluders=[own_hull, target_hull])
    assert res_self.has_line_of_sight is True
    assert res_self.detected is True

    # Ground plane occlusion (z = 0) when ray dips underground
    below_ground = SensorPose.from_position_yaw("p2-sub", (10.0, 0.0, -1.0))
    res_ground = sensor.evaluate(observer, below_ground)
    assert res_ground.has_line_of_sight is False
    assert res_ground.blocking_occluder_id == "ground"
    assert res_ground.detected is False


def test_detection_terrain_props_step_and_ramp_occlude_line_of_sight() -> None:
    """World `StepProp` and `RampProp` terrain obstacles block line of sight via exact terrain conversion."""
    step = StepProp.model_validate(
        {
            "kind": "step",
            "id": "center-wall",
            "placement": {"x": 5.0, "y": 0.0, "yaw": 0.0, "badge": "declared", "source": SRC},
            "length": _q(1.0, "m"),
            "width": _q(6.0, "m"),
            "height": _q(2.5, "m"),
        }
    )
    ramp = RampProp.model_validate(
        {
            "kind": "ramp",
            "id": "ridge-ramp",
            "placement": {"x": 5.0, "y": 10.0, "yaw": 0.0, "badge": "declared", "source": SRC},
            "length": _q(4.0, "m"),
            "width": _q(4.0, "m"),
            "incline": _q(math.radians(35.0), "rad"),  # rise ~= 2.8m at x=7
        }
    )
    occs = occluders_from_terrain_props([step, ramp])
    assert len(occs) == 2

    sensor = SensorModel.create(sensor_id="terrain-los", max_range_m=30.0, fov_rad=math.pi)

    # Blocked by StepProp
    p1 = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0))
    p2 = SensorPose.from_position_yaw("p2-hull", (10.0, 0.0, 1.0))
    r_step = sensor.evaluate(p1, p2, occluders=occs)
    assert r_step.detected is False
    assert r_step.blocking_occluder_id == "terrain-center-wall"

    # Blocked by RampProp ridge
    p1_r = SensorPose.from_position_yaw("p1-hull", (0.0, 10.0, 0.8))
    p2_r = SensorPose.from_position_yaw("p2-hull", (10.0, 10.0, 0.8))
    r_ramp = sensor.evaluate(p1_r, p2_r, occluders=occs)
    assert r_ramp.detected is False
    assert r_ramp.blocking_occluder_id == "terrain-ridge-ramp"


# --- 2. Detection probability, smooth falloff, deterministic stochastic seeds, V5 badges ----------------------


def test_detection_smooth_falloff_and_deterministic_stochastic_seed() -> None:
    sensor = SensorModel.create(
        sensor_id="smooth-prob",
        max_range_m=100.0,
        fov_rad=math.pi,
        base_detection_prob=0.9,
        range_falloff_mode=RangeFalloffMode.SMOOTH,
        falloff_exponent=2.0,
        detection_threshold=0.5,
    )
    obs = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0))

    # At d = 50m (half max range): p = 0.9 * (1 - 0.5^2) = 0.675 >= 0.5 -> detected
    t_mid = SensorPose.from_position_yaw("p2-hull", (50.0, 0.0, 1.0))
    res_mid = sensor.evaluate(obs, t_mid)
    assert res_mid.detection_probability == pytest.approx(0.675)
    assert res_mid.detected is True

    # At d = 80m: p = 0.9 * (1 - 0.8^2) = 0.324 < 0.5 -> below threshold deterministically
    t_far = SensorPose.from_position_yaw("p2-hull", (80.0, 0.0, 1.0))
    res_far = sensor.evaluate(obs, t_far)
    assert res_far.detection_probability == pytest.approx(0.324)
    assert res_far.detected is False
    assert res_far.blocked_by is DetectionBlockReason.BELOW_THRESHOLD

    # Seeded stochastic mode is bit-for-bit reproducible and empirically tracks `p`
    r1 = sensor.evaluate(obs, t_mid, tick=10, stochastic=True, seed=42)
    r2 = sensor.evaluate(obs, t_mid, tick=10, stochastic=True, seed=42)
    assert r1 == r2
    assert r1.stochastic_draw is not None

    hits = sum(
        1
        for k in range(500)
        if sensor.evaluate(obs, t_mid, tick=k, stochastic=True, seed=7).detected
    )
    assert 0.58 <= hits / 500.0 <= 0.77  # centered near 0.675

    # Even in stochastic mode, occluded or out-of-range targets NEVER trigger a detection
    wall = AabbOccluder(id="wall", min_corner=(20.0, -5.0, 0.0), max_corner=(21.0, 5.0, 5.0))
    for k in range(50):
        blocked = sensor.evaluate(obs, t_mid, occluders=[wall], tick=k, stochastic=True, seed=k)
        assert blocked.detected is False
        assert blocked.detection_probability == 0.0


def test_detection_v5_badges_assumption_table_and_safety_line() -> None:
    """DoD: 가정표에 '게임 규칙: 탐지(실제 센서 모델이 아님)' 표시 + V5 배지 검증 + 안전선 가드."""
    default_sensor = SensorModel()
    assert default_sensor.schema_version == SENSOR_DETECTION_SCHEMA_VERSION
    assert default_sensor.max_range_m.value == DEFAULT_MAX_RANGE_M
    assert default_sensor.max_range_m.badge is Badge.DEFAULT
    assert default_sensor.assumption_label == "게임 규칙: 탐지(실제 센서 모델이 아님)"
    assert default_sensor.rule_label == DETECTION_RULE_SHORT_LABEL
    assert default_sensor.safety_label == GAME_PHYSICS_SAFETY_LABEL
    assert default_sensor.no_guidance_label == DETECTION_NO_GUIDANCE_LABEL

    badges = default_sensor.value_badges()
    assert badges["max_range_m"]["badge"] == "default"
    assert badges["max_range_m"]["badge_ko"] == BADGE_LABEL_KO[Badge.DEFAULT]

    # User-declared sensor carries `사용자 선언` badge
    user_src = Source(ref="User mission rule for short-range arena", declared_by="builder-a")
    custom = SensorModel.create(
        sensor_id="short-watch",
        max_range_m=25.0,
        fov_rad=math.radians(120.0),
        badge=Badge.DECLARED,
        source=user_src,
    )
    assert custom.max_range_m.badge is Badge.DECLARED
    assert custom.value_badges()["max_range_m"]["badge_ko"] == "사용자 선언"

    # Assumption-table rows carry exact DoD string and fit into `kinetra_core.AssumptionTable`
    rows = detection_assumption_rows(custom)
    assert len(rows) >= 5
    for row in rows:
        assert row.model_label == "게임 규칙: 탐지(실제 센서 모델이 아님)"
        assert row.is_physical_sensor_model is False
        assert row.badge_ko == "사용자 선언"

    core_assumptions = detection_core_assumptions(custom)
    table = AssumptionTable(assumptions=core_assumptions)
    assert len(table.assumptions) == 3
    assert all(DETECTION_ASSUMPTION_LABEL in a.label for a in table.assumptions)

    # Reject CITE badge on abstract game rule (never pretend a game rule is a cited real-world sensor spec)
    cited_q = Quantity(
        value=30.0,
        unit=Unit.M,
        badge=Badge.CITE,
        source=Source(ref="Some datasheet", locator="p.1"),
    )
    with pytest.raises(ValidationError, match="not a physical sensor model"):
        SensorModel(max_range_m=cited_q)

    # Reject safety-line forbidden terms (weapon guidance / seeker / auto-aim / radar_rcs)
    for bad_id in ("homing-seeker", "auto-aim-sensor", "fire-control-1", "radar-rcs-unit"):
        with pytest.raises(ValidationError, match="safety-line"):
            SensorModel.create(sensor_id=bad_id)

    # Reject extra unknown fields (`extra="forbid"`)
    with pytest.raises(ValidationError):
        SensorModel(rcs_m2=1.5)  # type: ignore[call-arg]


# --- 3. Sensor fusion state (multi-sensor noisy-OR / max, occlusion gating, stale decay & reset) --------------


def test_sensor_fusion_noisy_or_combines_weak_sensors_and_respects_occlusion() -> None:
    """Two weak clear-LOS sensors combine via NOISY_OR (`1 - (1-0.4)*(1-0.4) = 0.64 >= 0.5`),
    while occlusion still forces fused probability to 0.0."""
    s_left = SensorModel.create(
        sensor_id="left-watch",
        owner_faction=PlayerSlot.P1,
        max_range_m=40.0,
        fov_rad=math.pi,
        base_detection_prob=0.4,
        detection_threshold=0.5,
        local_offset_m=(0.0, 1.0, 0.0),
    )
    s_right = SensorModel.create(
        sensor_id="right-watch",
        owner_faction=PlayerSlot.P1,
        max_range_m=40.0,
        fov_rad=math.pi,
        base_detection_prob=0.4,
        detection_threshold=0.5,
        local_offset_m=(0.0, -1.0, 0.0),
    )
    tracker = SensorFusionTracker(
        PlayerSlot.P1,
        [s_left, s_right],
        fusion_rule=FusionRule.NOISY_OR,
        memory_decay_s=1.0,
        fused_threshold=0.5,
    )
    obs = SensorPose.from_position_yaw("p1-hull", (0.0, 0.0, 1.0), faction=PlayerSlot.P1)
    tgt = SensorPose.from_position_yaw("p2-hull", (15.0, 0.0, 1.0), faction=PlayerSlot.P2)

    # Tick 0: both sensors clear -> fused p = 1 - 0.6 * 0.6 = 0.64 >= 0.5 -> DETECTED
    st0 = tracker.update(tick=0, sim_time_s=0.0, observers=obs, targets=[tgt])
    assert st0.is_target_detected("p2-hull") is True
    tr0 = st0.tracks["p2-hull"]
    assert tr0.status is TrackStatus.DETECTED
    assert tr0.fused_probability == pytest.approx(0.64)
    assert set(tr0.detecting_sensor_ids) == {"left-watch", "right-watch"}
    assert st0.assumption_label == DETECTION_ASSUMPTION_LABEL
    assert PLAY_PHYSICS_LABEL in st0.labels

    # Tick 1 (t=0.4s): tall wall blocks both sensors -> fused p == 0.0, NOT live detected, track becomes STALE
    wall = AabbOccluder(id="full-wall", min_corner=(7.0, -5.0, 0.0), max_corner=(8.0, 5.0, 4.0))
    st1 = tracker.update(tick=1, sim_time_s=0.4, observers=obs, targets=[tgt], occluders=[wall])
    assert st1.is_target_detected("p2-hull") is False
    tr1 = st1.tracks["p2-hull"]
    assert tr1.status is TrackStatus.STALE
    assert tr1.currently_detected is False
    assert tr1.fused_probability == 0.0
    assert tr1.decayed_confidence == pytest.approx(0.64 * (1.0 - 0.4 / 1.0))
    assert tr1.last_known_position == (15.0, 0.0, 1.0)
    assert "p2-hull" in st1.stale_target_ids

    # Tick 2 (t=1.5s > memory_decay_s=1.0): still occluded -> LOST, last_known_position cleared
    st2 = tracker.update(tick=2, sim_time_s=1.5, observers=obs, targets=[tgt], occluders=[wall])
    tr2 = st2.tracks["p2-hull"]
    assert tr2.status is TrackStatus.LOST
    assert tr2.currently_detected is False
    assert tr2.decayed_confidence == 0.0
    assert tr2.last_known_position is None
    assert st2.detected_target_ids == ()
    assert st2.stale_target_ids == ()

    # Non-decreasing tick guard
    with pytest.raises(SensorDetectionError, match="non-decreasing"):
        tracker.update(tick=1, sim_time_s=1.6, observers=obs, targets=[tgt])

    # Reset clears memory
    tracker.reset()
    st_after = tracker.update(tick=0, sim_time_s=0.0, observers=obs, targets=[tgt], occluders=[wall])
    assert st_after.tracks["p2-hull"].status is TrackStatus.UNDETECTED


def test_sensor_fusion_distributed_sensors_partial_occlusion() -> None:
    """When one sensor is blocked by cover and a flank sensor has clear LOS, fusion detects via the clear sensor."""
    s_main = SensorModel.create(sensor_id="main-view", owner_faction=PlayerSlot.P1, max_range_m=30.0)
    s_flank = SensorModel.create(sensor_id="flank-view", owner_faction=PlayerSlot.P1, max_range_m=30.0)
    tracker = SensorFusionTracker(PlayerSlot.P1, [s_main, s_flank], fusion_rule=FusionRule.MAX)

    obs_main = SensorPose.from_position_yaw("p1-main", (0.0, 0.0, 1.0), yaw_rad=0.0, faction=PlayerSlot.P1)
    obs_flank = SensorPose.from_position_yaw("p1-flank", (0.0, 8.0, 1.0), yaw_rad=-0.4, faction=PlayerSlot.P1)
    tgt = SensorPose.from_position_yaw("p2-hull", (12.0, 0.0, 1.0), faction=PlayerSlot.P2)

    # Small wall directly on y=0 blocks main-view, does NOT block flank-view at y=8
    pillar = AabbOccluder(id="pillar", min_corner=(5.5, -1.0, 0.0), max_corner=(6.5, 1.0, 3.0))

    st = tracker.update(
        tick=0,
        sim_time_s=0.0,
        observers={"main-view": obs_main, "flank-view": obs_flank},
        targets=[tgt],
        occluders=[pillar],
    )
    tr = st.tracks["p2-hull"]
    assert tr.currently_detected is True
    assert tr.detecting_sensor_ids == ("flank-view",)
    by_sensor = {o.sensor_id: o for o in tr.observations}
    assert by_sensor["main-view"].blocked_by is DetectionBlockReason.OCCLUDED
    assert by_sensor["flank-view"].detected is True


def test_sensor_fusion_rejects_mismatched_faction_or_duplicate_sensors() -> None:
    s1 = SensorModel.create(sensor_id="s-dup", owner_faction=PlayerSlot.P1)
    s2 = SensorModel.create(sensor_id="s-dup", owner_faction=PlayerSlot.P1)
    with pytest.raises(SensorDetectionError, match="duplicate"):
        SensorFusionTracker(PlayerSlot.P1, [s1, s2])

    s_p2 = SensorModel.create(sensor_id="s-p2", owner_faction=PlayerSlot.P2)
    with pytest.raises(SensorDetectionError, match="belongs to p2"):
        SensorFusionTracker(PlayerSlot.P1, [s_p2])


# --- 4. Integration with real PvpArenaSession & shared terrain barrier ----------------------------------------


def test_detection_integration_with_pvp_arena_session_and_terrain_barrier() -> None:
    """End-to-end MuJoCo `PvpArenaSession` test: a tall StepProp wall at x=0 blocks mutual detection,
    and removing it (or shortening range below spawn distance) obeys both occlusion and range rules."""
    wall_prop = {
        "kind": "step",
        "id": "arena-divider",
        "placement": {"x": 0.0, "y": 0.0, "yaw": 0.0, "badge": "declared", "source": SRC},
        "length": _q(0.6, "m"),
        "width": _q(6.0, "m"),
        "height": _q(3.0, "m"),
    }
    p1_walled = _simple_arena_project("p1-walled", terrain_props=[wall_prop])
    p2_walled = _simple_arena_project("p2-walled", terrain_props=[wall_prop])

    cfg = PvpMatchConfig(match_id="cb06b-walled", duration_s=0.05, seed=0)
    session_walled = PvpArenaSession(
        p1_walled,
        p2_walled,
        config=cfg,
        p1_spawn=SpawnTransform(dx=-4.0, dy=0.0, yaw_rad=0.0),
        p2_spawn=SpawnTransform(dx=4.0, dy=0.0, yaw_rad=math.pi),
    )
    assert len(occluders_from_arena_scene(session_walled.arena)) == 1

    p1_tracker = SensorFusionTracker(
        PlayerSlot.P1,
        [SensorModel.create(sensor_id="p1-sight", owner_faction=PlayerSlot.P1, max_range_m=20.0, local_offset_m=(0.0, 0.0, 0.15))],
    )
    p2_tracker = SensorFusionTracker(
        PlayerSlot.P2,
        [SensorModel.create(sensor_id="p2-sight", owner_faction=PlayerSlot.P2, max_range_m=20.0, local_offset_m=(0.0, 0.0, 0.15))],
    )

    first_update = next(iter(session_walled))
    walled_states = evaluate_arena_frame_detection(
        first_update.frame,
        session_walled.arena,
        p1_tracker=p1_tracker,
        p2_tracker=p2_tracker,
    )
    # Divider wall blocks both sides despite being well within 20 m range
    assert walled_states[PlayerSlot.P1].detected_target_ids == ()
    assert walled_states[PlayerSlot.P2].detected_target_ids == ()
    for tr in walled_states[PlayerSlot.P1].tracks.values():
        assert tr.currently_detected is False
        assert tr.observations[0].blocked_by is DetectionBlockReason.OCCLUDED
        assert tr.observations[0].blocking_occluder_id == "terrain-arena-divider"

    # Open arena (no divider): long-range P1 detects P2; short-range P2 (< 8 m) does NOT detect P1
    p1_open = _simple_arena_project("p1-open")
    p2_open = _simple_arena_project("p2-open")
    session_open = PvpArenaSession(
        p1_open,
        p2_open,
        config=PvpMatchConfig(match_id="cb06b-open", duration_s=0.05, seed=0),
        p1_spawn=SpawnTransform(dx=-4.0, dy=0.0, yaw_rad=0.0),
        p2_spawn=SpawnTransform(dx=4.0, dy=0.0, yaw_rad=math.pi),
    )
    p1_long = SensorFusionTracker(
        PlayerSlot.P1,
        [SensorModel.create(sensor_id="p1-long", owner_faction=PlayerSlot.P1, max_range_m=20.0, local_offset_m=(0.0, 0.0, 0.15))],
    )
    p2_short = SensorFusionTracker(
        PlayerSlot.P2,
        [SensorModel.create(sensor_id="p2-short", owner_faction=PlayerSlot.P2, max_range_m=5.0, local_offset_m=(0.0, 0.0, 0.15))],
    )
    open_update = next(iter(session_open))
    open_states = evaluate_arena_frame_detection(
        open_update.frame,
        session_open.arena,
        p1_tracker=p1_long,
        p2_tracker=p2_short,
    )
    assert len(open_states[PlayerSlot.P1].detected_target_ids) >= 1
    assert open_states[PlayerSlot.P2].detected_target_ids == ()
    for tr in open_states[PlayerSlot.P2].tracks.values():
        assert tr.observations[0].blocked_by is DetectionBlockReason.OUT_OF_RANGE

    # Fusion state hash is deterministic across identical evaluations
    p1_long_dup = SensorFusionTracker(
        PlayerSlot.P1,
        [SensorModel.create(sensor_id="p1-long", owner_faction=PlayerSlot.P1, max_range_m=20.0, local_offset_m=(0.0, 0.0, 0.15))],
    )
    dup_states = evaluate_arena_frame_detection(
        open_update.frame,
        session_open.arena,
        p1_tracker=p1_long_dup,
    )
    assert open_states[PlayerSlot.P1].state_hash() == dup_states[PlayerSlot.P1].state_hash()
