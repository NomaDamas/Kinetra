"""Deterministic LeRobot metadata and joint-map JSON exporter for a `Project` (K-05).

    to_lerobot_metadata(project, *, robot_type="kinetra", fps=50, cache=None, bodies_directory=None) -> dict[str, Any]
    to_lerobot_json(project, *, robot_type="kinetra", fps=50, cache=None, bodies_directory=None) -> str

**Scope (V1 honest boundary, issue #272).**
This exporter outputs LeRobot v2.1-compatible robot metadata, joint-map, observation/action feature
definitions, actuator torque/speed limits, and planet/provenance metadata directly from the compiled
`BodyTree` and `Drives`. It explicitly records `sim_to_real_status = "unverified_sim_only"` and does NOT
claim physical hardware validation or bundled robot-policy weights: real-world hardware verification is
outside K-05's scope.

- **Observation state (`observation.state`)**: ordered movable joints (`hinge` and `slider` in canonical tree
  order), exposing position (`rad` or `m`) and velocity (`rad/s` or `m/s`) channels, mapped 1-to-1 to
  `joint_map`.
- **Action vector (`action`)**: ordered motor actuators (`drives.motors` in canonical actuator id order),
  normalised PWM command range `[-1.0, 1.0]` with each actuator's physical `stall_torque` [N*m],
  `no_load_speed` [rad/s], `rated_voltage` [V], and `back_emf_damping` [N*m*s/rad].
- **Planet & provenance**: planet id, gravity (value, unit, badge, source from `data/bodies`), atmosphere
  density, ground friction nominal, and `project_hash` so downstream pipelines can trace every value.
- **Determinism**: canonical key sorting and `project_hash` guarantee byte-for-byte identical JSON for
  reordered projects with the same `project_hash`.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from kinetra_core import JointKind, Project

from ..parts import PartCache
from ._common import ExportContext, clean_zero, normalize_vec, prepare_export

LEROBOT_SCHEMA_VERSION = "2.1"
LEROBOT_EXPORT_FORMAT = "kinetra.lerobot.metadata.v1"
SIM_TO_REAL_SCOPE_NOTE = (
    "Simulation-derived robotics metadata and joint/actuator map only; "
    "no physical hardware validation or sim-to-real policy guarantee is claimed."
)


def _quantity_meta(q: Any) -> dict[str, Any]:
    return {
        "value": clean_zero(q.value),
        "unit": str(q.unit.value if hasattr(q.unit, "value") else q.unit),
        "badge": str(q.badge.value if hasattr(q.badge, "value") else q.badge),
        "source_ref": q.source.ref,
    }


def to_lerobot_metadata_from_context(
    ctx: ExportContext,
    *,
    robot_type: str = "kinetra",
    fps: int = 50,
) -> dict[str, Any]:
    """Build deterministic LeRobot metadata and joint-map dictionary from `ExportContext`."""
    if not isinstance(fps, int) or isinstance(fps, bool) or fps <= 0:
        raise ValueError(f"fps must be a positive integer, got {fps!r}")
    if not robot_type or not robot_type.strip():
        raise ValueError("robot_type must be a non-empty string")

    tree = ctx.tree
    drives = ctx.drives

    movable_bodies = [
        b for b in tree.bodies if b.joint is not None and b.joint.kind is not JointKind.FIXED
    ]

    joint_map: list[dict[str, Any]] = []
    state_pos_names: list[str] = []
    state_vel_names: list[str] = []

    for idx, b in enumerate(movable_bodies):
        assert b.joint is not None and b.parent is not None
        j = b.joint
        is_hinge = j.kind is JointKind.HINGE
        pos_unit = "rad" if is_hinge else "m"
        vel_unit = "rad/s" if is_hinge else "m/s"
        effort_unit = "N*m" if is_hinge else "N"
        urdf_type = (
            ("revolute" if j.range is not None else "continuous")
            if is_hinge
            else "prismatic"
        )
        motors = ctx.motors_for_joint(j.id)
        spring = drives.spring(j.id)
        axis = normalize_vec(j.axis)
        state_pos_names.append(f"{j.id}.pos")
        state_vel_names.append(f"{j.id}.vel")
        joint_map.append(
            {
                "index": idx,
                "joint_id": j.id,
                "kinetra_kind": j.kind.value,
                "urdf_type": urdf_type,
                "parent_link": b.parent,
                "child_link": b.id,
                "axis": [axis[0], axis[1], axis[2]],
                "reversed": j.reversed,
                "position_unit": pos_unit,
                "velocity_unit": vel_unit,
                "effort_unit": effort_unit,
                "limits": (
                    None
                    if j.range is None
                    else {
                        "lower": clean_zero(j.range[0]),
                        "upper": clean_zero(j.range[1]),
                        "unit": pos_unit,
                    }
                ),
                "actuators": [m.actuator for m in motors],
                "spring_damper": (
                    None
                    if spring is None
                    else {
                        "instance": spring.instance,
                        "part": spring.part,
                        "stiffness_n_per_m": clean_zero(spring.stiffness),
                        "damping_n_s_per_m": clean_zero(spring.damping),
                    }
                ),
            }
        )

    joint_index_by_id = {entry["joint_id"]: entry["index"] for entry in joint_map}

    actuator_map: list[dict[str, Any]] = []
    action_names: list[str] = []
    for idx, m in enumerate(drives.motors):
        action_names.append(m.actuator)
        actuator_map.append(
            {
                "index": idx,
                "actuator_id": m.actuator,
                "joint_id": m.joint,
                "joint_index": joint_index_by_id[m.joint],
                "instance_id": m.instance,
                "part_id": m.part.id,
                "command_range": [-1.0, 1.0],
                "command_unit": "normalized_duty",
                "stall_torque_nm": clean_zero(m.stall_torque),
                "no_load_speed_rad_s": clean_zero(m.no_load_speed),
                "rated_voltage_v": clean_zero(m.rated_voltage),
                "back_emf_damping_nm_s_per_rad": clean_zero(m.back_emf_damping),
                "supply_instance": m.supply,
            }
        )

    state_names = state_pos_names + state_vel_names

    features: dict[str, Any] = {
        "observation.state": {
            "dtype": "float32",
            "shape": [len(state_names)],
            "names": state_names,
        },
        "action": {
            "dtype": "float32",
            "shape": [len(action_names)],
            "names": action_names,
        },
    }

    planet = tree.planet
    links_summary = [
        {
            "link_id": b.id,
            "parent_link": b.parent,
            "instances": list(b.instances),
            "mass_kg": clean_zero(b.mass),
            "com_m": [clean_zero(b.com[0]), clean_zero(b.com[1]), clean_zero(b.com[2])],
        }
        for b in tree.bodies
    ]

    return {
        "format": LEROBOT_EXPORT_FORMAT,
        "codebase_version": LEROBOT_SCHEMA_VERSION,
        "robot_type": robot_type,
        "fps": fps,
        "project_hash": ctx.project_hash,
        "scope": {
            "sim_to_real_status": "unverified_sim_only",
            "exports_supported": ["metadata", "joint_map", "actuator_map", "feature_schema"],
            "exports_excluded": ["trained_policy_weights", "hardware_calibration", "real_robot_guarantee"],
            "note": SIM_TO_REAL_SCOPE_NOTE,
        },
        "environment": {
            "planet": planet.planet,
            "coordinate_frame": "right-handed, +Z up",
            "units": "SI",
            "gravity": _quantity_meta(planet.gravity),
            "atmosphere_density": _quantity_meta(planet.atmosphere_density),
            "ground_friction_nominal": _quantity_meta(planet.ground_friction.value),
        },
        "links": links_summary,
        "joint_map": joint_map,
        "actuator_map": actuator_map,
        "features": features,
    }


def to_lerobot_metadata(
    project: Project,
    *,
    robot_type: str = "kinetra",
    fps: int = 50,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
) -> dict[str, Any]:
    """Export LeRobot metadata and joint/actuator map dictionary for `project`."""
    ctx = prepare_export(project, cache=cache, bodies_directory=bodies_directory)
    return to_lerobot_metadata_from_context(ctx, robot_type=robot_type, fps=fps)


def to_lerobot_json(
    project: Project,
    *,
    robot_type: str = "kinetra",
    fps: int = 50,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
) -> str:
    """Export deterministic LeRobot metadata and joint-map JSON text for `project`."""
    meta = to_lerobot_metadata(
        project,
        robot_type=robot_type,
        fps=fps,
        cache=cache,
        bodies_directory=bodies_directory,
    )
    return json.dumps(meta, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
