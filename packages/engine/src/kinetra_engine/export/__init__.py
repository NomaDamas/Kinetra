"""Robotics exporters for a `Project` (K-05): URDF XML, LeRobot metadata/joint-map JSON, and USD ASCII (`.usda`).

    export_robotics_bundle(project, name="kinetra", *, robot_type="kinetra", fps=50, ...) -> RoboticsBundle
    to_urdf(project, name="kinetra", ...) -> str
    parse_urdf(xml_text) -> UrdfModel
    to_lerobot_metadata(project, *, robot_type="kinetra", fps=50, ...) -> dict[str, Any]
    to_lerobot_json(project, *, robot_type="kinetra", fps=50, ...) -> str
    to_usda(project, name="kinetra", ...) -> str

All three formats compile from the same canonical `BodyTree` + `Drives` so mass, inertia, joint topology,
actuator limits, and planet constants (`data/bodies`) are consistent across outputs and bit-for-bit
reproducible for any two projects sharing the same `project_hash`.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from kinetra_core import Project

from ..parts import PartCache
from ._common import ExportContext, prepare_export, quat_to_rpy, rpy_to_quat
from .lerobot import (
    LEROBOT_EXPORT_FORMAT,
    LEROBOT_SCHEMA_VERSION,
    SIM_TO_REAL_SCOPE_NOTE,
    to_lerobot_json,
    to_lerobot_metadata,
    to_lerobot_metadata_from_context,
)
from .urdf import (
    UNACTUATED_LIMIT_EFFORT,
    UNACTUATED_LIMIT_VELOCITY,
    UNLIMITED_PRISMATIC_BOUND_M,
    UrdfGeom,
    UrdfJoint,
    UrdfLink,
    UrdfModel,
    UrdfTransmission,
    parse_urdf,
    to_urdf,
    to_urdf_from_context,
)
from .usda import to_usda, to_usda_from_context, usd_identifier


@dataclass(frozen=True)
class RoboticsBundle:
    """All three K-05 robotics export artifacts compiled once from the same `ExportContext`."""

    project_hash: str
    planet: str
    urdf: str
    usda: str
    lerobot_metadata: dict[str, Any]
    lerobot_json: str


def export_robotics_bundle(
    project: Project,
    name: str = "kinetra",
    *,
    robot_type: str | None = None,
    fps: int = 50,
    include_visual: bool = True,
    include_collision: bool = True,
    include_transmissions: bool = True,
    include_terrain: bool = True,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
) -> RoboticsBundle:
    """Compile `project` once and emit deterministic URDF XML, USD ASCII (`.usda`), and LeRobot JSON."""
    ctx = prepare_export(project, cache=cache, bodies_directory=bodies_directory)
    urdf_xml = to_urdf_from_context(
        ctx,
        name=name,
        include_visual=include_visual,
        include_collision=include_collision,
        include_transmissions=include_transmissions,
    )
    usda_text = to_usda_from_context(ctx, name=name, include_terrain=include_terrain)
    meta = to_lerobot_metadata_from_context(
        ctx,
        robot_type=robot_type or name,
        fps=fps,
    )
    lerobot_text = json.dumps(meta, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    return RoboticsBundle(
        project_hash=ctx.project_hash,
        planet=ctx.tree.planet.planet,
        urdf=urdf_xml,
        usda=usda_text,
        lerobot_metadata=meta,
        lerobot_json=lerobot_text,
    )


__all__ = [
    "ExportContext",
    "LEROBOT_EXPORT_FORMAT",
    "LEROBOT_SCHEMA_VERSION",
    "RoboticsBundle",
    "SIM_TO_REAL_SCOPE_NOTE",
    "UNACTUATED_LIMIT_EFFORT",
    "UNACTUATED_LIMIT_VELOCITY",
    "UNLIMITED_PRISMATIC_BOUND_M",
    "UrdfGeom",
    "UrdfJoint",
    "UrdfLink",
    "UrdfModel",
    "UrdfTransmission",
    "export_robotics_bundle",
    "parse_urdf",
    "prepare_export",
    "quat_to_rpy",
    "rpy_to_quat",
    "to_lerobot_json",
    "to_lerobot_metadata",
    "to_lerobot_metadata_from_context",
    "to_urdf",
    "to_urdf_from_context",
    "to_usda",
    "to_usda_from_context",
    "usd_identifier",
]
