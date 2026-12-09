"""Part compiler: shape recipe to physical properties (B-01a, B-01e), collision proxy (B-01b), visual glTF (B-01c, B-01g), cache (B-01d), battery and tank supply (B-03d), spring-dampers (B-03e), assembly mass (B-02)."""

from ._shape import ShapeError
from .assembly import AssemblyMass, InstanceMass, assembly_mass
from .cache import CacheStats, PartCache, part_key, material_key
from .collision import collision_proxy
from .curves import CurveError, CurveRangeError, MotorCharacteristics, evaluate, motor_characteristics, motor_torque_limit
from .hollow_mesh import (
    DEFAULT_ANGULAR_DEFLECTION_RAD,
    DEFAULT_LINEAR_DEFLECTION_RATIO,
    HollowMeshStats,
    hollow_mesh,
    hollow_part_glb,
    hollow_part_gltf,
    inspect_mesh_manifold,
    is_watertight_manifold,
    mesh_signed_volume,
    tessellate_solid,
)
from .kernel import (
    DEFAULT_KERNEL_TOLERANCE,
    build_part_solid,
    integrate_solid_properties,
    kernel_mass_properties,
    kernel_version_string,
)
from .library import library_hashes, library_parts
from .mass import mass_properties
from .separator import ASSUMPTION_LABEL as SEPARATION_ASSUMPTION_LABEL, Separator, SeparatorError, separation_assumption, separator_from_part
from .springs import Oscillation, SpringDamperCharacteristics, oscillation, spring_damper_characteristics, spring_damper_force
from .thruster import Burn, CatalogFinding, Thruster, ThrusterError, burn, catalog_finding, thruster_from_part
from .supply import Draw, Supply, SupplyError, battery_supply, electrical_power, tank_supply, tank_total_mass
from .visual import part_glb, part_gltf, pbr_for

__all__ = [
    "AssemblyMass",
    "Burn",
    "CacheStats",
    "CatalogFinding",
    "CurveError",
    "CurveRangeError",
    "DEFAULT_ANGULAR_DEFLECTION_RAD",
    "DEFAULT_KERNEL_TOLERANCE",
    "DEFAULT_LINEAR_DEFLECTION_RATIO",
    "Draw",
    "HollowMeshStats",
    "InstanceMass",
    "MotorCharacteristics",
    "Oscillation",
    "PartCache",
    "SEPARATION_ASSUMPTION_LABEL",
    "Separator",
    "SeparatorError",
    "ShapeError",
    "SpringDamperCharacteristics",
    "Supply",
    "SupplyError",
    "Thruster",
    "ThrusterError",
    "assembly_mass",
    "battery_supply",
    "build_part_solid",
    "burn",
    "catalog_finding",
    "collision_proxy",
    "electrical_power",
    "evaluate",
    "hollow_mesh",
    "hollow_part_glb",
    "hollow_part_gltf",
    "inspect_mesh_manifold",
    "integrate_solid_properties",
    "is_watertight_manifold",
    "kernel_mass_properties",
    "kernel_version_string",
    "library_hashes",
    "library_parts",
    "mass_properties",
    "material_key",
    "mesh_signed_volume",
    "motor_characteristics",
    "motor_torque_limit",
    "oscillation",
    "part_glb",
    "part_gltf",
    "part_key",
    "pbr_for",
    "separation_assumption",
    "separator_from_part",
    "spring_damper_characteristics",
    "spring_damper_force",
    "tank_supply",
    "tank_total_mass",
    "tessellate_solid",
    "thruster_from_part",
]
