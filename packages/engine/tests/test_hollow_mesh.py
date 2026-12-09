"""B-01g: Hollow and cutout visual mesh generation via build123d / OCCT B-Rep boolean subtraction.

Verifies:
1. Watertight closed 2-manifold topology (every directed edge paired oppositely, Euler characteristic).
2. Outward-wound counter-clockwise triangles consistent with stored unit normals.
3. Volume agreement within 1% against `mass_properties` / `kernel_mass_properties` across hollow cylinders/tubes,
   box frames, plates with through-bores, blind bores, multi-hole plates, spherical pockets, closed hollow tanks,
   and arbitrary overlapping/protruding cutouts (`check_disjoint=False`).
4. Consistency with `collision_proxy` (both evaluate the same recipe/parameters; through-bores are physically empty
   in both the visual mesh and the decomposed collision proxy).
5. Valid glTF 2.0 binary output passing independent structural validation (`gltf_validate.validate`), with
   `extras.kinetra.voids == []` (no "voids not drawn" warning) and deterministic bytes.
"""

from __future__ import annotations

import math

import pytest
from gltf_samples import (
    ROT_X90,
    box,
    catalog_material,
    cyl,
    glossy_dielectric,
    library_part,
    mounting_plate,
    part,
    q,
    sphere,
    user_material,
)
from gltf_validate import accessor_values, is_closed_manifold, mesh_volume, triangles, validate

from kinetra_core import Quantity
from kinetra_engine.parts import (
    DEFAULT_ANGULAR_DEFLECTION_RAD,
    DEFAULT_LINEAR_DEFLECTION_RATIO,
    ShapeError,
    build_part_solid,
    collision_proxy,
    hollow_mesh,
    hollow_part_glb,
    hollow_part_gltf,
    inspect_mesh_manifold,
    is_watertight_manifold,
    kernel_mass_properties,
    mass_properties,
    mesh_signed_volume,
    tessellate_solid,
)

ALU = "al6061-t6"
STEEL = "steel-a36"


# --- helpers: ray/point containment check to verify holes are physically carved out ------------------------------------


def _ray_hits_mesh_z(pos: list[tuple[float, float, float]], tris: list[tuple[int, int, int]], x0: float, y0: float) -> list[float]:
    """Return sorted, deduplicated z-coordinates where the vertical line `(x0, y0, z)` pierces mesh surfaces."""
    raw: list[float] = []
    eps = 1e-12
    for a, b, c in tris:
        p0, p1, p2 = pos[a], pos[b], pos[c]
        # 2D barycentric test in XY plane
        v0x, v0y = p1[0] - p0[0], p1[1] - p0[1]
        v1x, v1y = p2[0] - p0[0], p2[1] - p0[1]
        denom = v0x * v1y - v0y * v1x
        if abs(denom) < eps:
            continue
        dx, dy = x0 - p0[0], y0 - p0[1]
        u = (dx * v1y - dy * v1x) / denom
        v = (v0x * dy - v0y * dx) / denom
        if u >= -1e-9 and v >= -1e-9 and (u + v) <= 1.0 + 1e-9:
            z = p0[2] + u * (p1[2] - p0[2]) + v * (p2[2] - p0[2])
            raw.append(z)
    raw.sort()
    # Deduplicate shared-edge hits (when the ray pierces an internal triangulation seam between coplanar triangles).
    hits: list[float] = []
    for z in raw:
        if not hits or abs(z - hits[-1]) > 1e-5:
            hits.append(z)
    return hits


def _mesh_from_glb(glb_bytes: bytes):
    glb = validate(glb_bytes)
    pos, tris = triangles(glb, 0)
    nor = list(accessor_values(glb, glb.doc["meshes"][0]["primitives"][0]["attributes"]["NORMAL"]))
    return glb, pos, nor, tris


def _assert_outward_normals(pos: list[tuple], nor: list[tuple], tris: list[tuple[int, int, int]]) -> None:
    for a, b, c in tris:
        pa, pb, pc = pos[a], pos[b], pos[c]
        e1 = (pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2])
        e2 = (pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2])
        face = (
            e1[1] * e2[2] - e1[2] * e2[1],
            e1[2] * e2[0] - e1[0] * e2[2],
            e1[0] * e2[1] - e1[1] * e2[0],
        )
        vn = (nor[a][0] + nor[b][0] + nor[c][0], nor[a][1] + nor[b][1] + nor[c][1], nor[a][2] + nor[b][2] + nor[c][2])
        assert face[0] * vn[0] + face[1] * vn[1] + face[2] * vn[2] > 0.0


# --- canonical hollow shapes: tube, box frame, plate with through/blind bores, multi-hole, tank ------------------------


def hollow_tube_part(r_out: float = 0.05, r_in: float = 0.04, length: float = 0.3) -> object:
    return part(
        "hollow-tube",
        [
            cyl("outer", r_out, length),
            cyl("bore", r_in, length, op="subtract"),
        ],
    )


def box_frame_part() -> object:
    return part(
        "box-frame",
        [
            box("outer", 0.2, 0.2, 0.08),
            box("cutout", 0.14, 0.14, 0.08, op="subtract"),
        ],
    )


def plate_through_bore_part() -> object:
    return part(
        "plate-through-bore",
        [
            box("plate", 0.2, 0.16, 0.02),
            cyl("hole", 0.025, 0.02, at=(0.02, -0.01, 0.0), op="subtract"),
        ],
    )


def multi_hole_plate_part() -> object:
    holes = [
        cyl(f"bolt_{i}", 0.008, 0.02, at=(x, y, 0.0), op="subtract")
        for i, (x, y) in enumerate(((-0.07, -0.05), (0.07, -0.05), (0.07, 0.05), (-0.07, 0.05)))
    ]
    return part("multi-hole-plate", [box("plate", 0.2, 0.16, 0.02), *holes])


def hollow_sphere_part() -> object:
    return part("hollow-sphere", [sphere("outer", 0.1), sphere("cavity", 0.075, op="subtract")])


def test_hollow_cylinder_tube_is_watertight_torus_and_matches_mass_and_proxy():
    p = hollow_tube_part(r_out=0.05, r_in=0.04, length=0.3)
    mat = catalog_material(ALU)
    mesh = hollow_mesh(p)
    stats = inspect_mesh_manifold(mesh)

    assert stats.is_watertight
    assert stats.open_or_nonmanifold_edges == 0
    # Genus-1 surface (a through-hole tube is homeomorphic to a torus): chi = 2 - 2g = 0.
    assert stats.euler_characteristic == 0

    mp = mass_properties(p, mat)
    true_vol = math.pi * (0.05**2 - 0.04**2) * 0.3
    assert mp.volume.value == pytest.approx(true_vol, rel=1e-12)
    assert stats.signed_volume == pytest.approx(mp.volume.value, rel=0.01)

    # Consistent with collision proxy: both leave the axial bore empty.
    proxy = collision_proxy(p)
    assert proxy.recipe_volume.value == pytest.approx(mp.volume.value, rel=1e-12)
    assert len(proxy.decomposed_voids) == 1 and proxy.decomposed_voids[0].layout == "ring"

    # Ray along the bore axis (0, 0, z) passes cleanly through without hitting any triangle.
    glb, pos, nor, tris = _mesh_from_glb(hollow_part_glb(p, mat))
    assert is_closed_manifold(pos, tris)
    _assert_outward_normals(pos, nor, tris)
    assert _ray_hits_mesh_z(pos, tris, 0.0, 0.0) == []
    # Ray through the solid wall at (0.045, 0, z) hits bottom (-0.15) and top (+0.15).
    wall_hits = _ray_hits_mesh_z(pos, tris, 0.045, 0.0)
    assert len(wall_hits) == 2
    assert wall_hits[0] == pytest.approx(-0.15, abs=1e-5)
    assert wall_hits[1] == pytest.approx(0.15, abs=1e-5)
    assert glb.doc["nodes"][0]["extras"]["kinetra"]["voids"] == []


def test_hollow_box_frame_is_exact_watertight_torus():
    p = box_frame_part()
    mat = catalog_material(STEEL)
    mesh = hollow_mesh(p)
    stats = inspect_mesh_manifold(mesh)

    assert stats.is_watertight
    assert stats.open_or_nonmanifold_edges == 0
    assert stats.euler_characteristic == 0

    mp = mass_properties(p, mat)
    true_vol = (0.2 * 0.2 - 0.14 * 0.14) * 0.08
    assert mp.volume.value == pytest.approx(true_vol, rel=1e-12)
    # Box frame has only planar faces, so volume is exact to floating-point precision.
    assert stats.signed_volume == pytest.approx(true_vol, rel=1e-6)

    glb, pos, nor, tris = _mesh_from_glb(hollow_part_glb(p, mat))
    assert is_closed_manifold(pos, tris)
    _assert_outward_normals(pos, nor, tris)
    assert _ray_hits_mesh_z(pos, tris, 0.0, 0.0) == []
    wall_hits = _ray_hits_mesh_z(pos, tris, 0.085, 0.0)
    assert len(wall_hits) == 2 and wall_hits == pytest.approx([-0.04, 0.04], abs=1e-5)
    assert glb.doc["nodes"][0]["extras"]["kinetra"]["voids"] == []


def test_plate_through_bore_carves_hole_and_matches_mass_and_proxy():
    p = plate_through_bore_part()
    mat = catalog_material(ALU)
    glb, pos, nor, tris = _mesh_from_glb(hollow_part_glb(p, mat))

    assert is_closed_manifold(pos, tris)
    _assert_outward_normals(pos, nor, tris)
    mp = mass_properties(p, mat)
    assert mesh_volume(pos, tris) == pytest.approx(mp.volume.value, rel=0.01)

    # Through-bore at (0.02, -0.01) is completely open.
    assert _ray_hits_mesh_z(pos, tris, 0.02, -0.01) == []
    # Outside the bore at (-0.05, 0.0) hits both top and bottom plate faces.
    plate_hits = _ray_hits_mesh_z(pos, tris, -0.05, 0.0)
    assert len(plate_hits) == 2 and plate_hits == pytest.approx([-0.01, 0.01], abs=1e-5)

    proxy = collision_proxy(p)
    assert len(proxy.decomposed_voids) == 1 and proxy.decomposed_voids[0].layout == "strips"
    assert glb.doc["nodes"][0]["extras"]["kinetra"]["voids"] == []


def test_mounting_plate_blind_bore_cuts_pocket_and_clears_voids():
    p = mounting_plate()
    mat = catalog_material(ALU)
    glb, pos, nor, tris = _mesh_from_glb(hollow_part_glb(p, mat))

    assert is_closed_manifold(pos, tris)
    _assert_outward_normals(pos, nor, tris)
    mp = mass_properties(p, mat)
    assert mesh_volume(pos, tris) == pytest.approx(mp.volume.value, rel=0.01)

    # Blind bore at (0.035, 0, 0.005) with length 0.01 cuts from z=0.0 to z=+0.01 (top face of plate).
    # So a vertical ray at (0.035, 0) pierces the bottom face (z=-0.01) and the blind bore floor (z=0.0),
    # NOT the top face (z=+0.01).
    bore_hits = _ray_hits_mesh_z(pos, tris, 0.035, 0.0)
    assert len(bore_hits) == 2
    assert bore_hits[0] == pytest.approx(-0.01, abs=1e-5)
    assert bore_hits[1] == pytest.approx(0.0, abs=1e-5)

    # Solid plate area at (-0.04, 0) spans z=-0.01 to z=+0.01.
    solid_hits = _ray_hits_mesh_z(pos, tris, -0.04, 0.0)
    assert len(solid_hits) == 2 and solid_hits == pytest.approx([-0.01, 0.01], abs=1e-5)

    # Voids list must be empty because the bore is now physically carved.
    extras = glb.doc["nodes"][0]["extras"]["kinetra"]
    assert extras["voids"] == []
    assert extras["part_id"] == "mounting-plate"
    assert extras["material_id"] == ALU
    assert extras["tessellation"]["method"] == "build123d-brep-boolean"


def test_mounting_plate_parameter_override_updates_cut_mesh():
    p = mounting_plate()
    mat = catalog_material(ALU)
    wide_param = {"width": Quantity.model_validate(q(0.2))}
    glb, pos, nor, tris = _mesh_from_glb(hollow_part_glb(p, mat, parameters=wide_param))

    assert is_closed_manifold(pos, tris)
    _assert_outward_normals(pos, nor, tris)
    xs = [v[0] for v in pos]
    assert max(xs) - min(xs) == pytest.approx(0.2, rel=1e-5)
    mp = mass_properties(p, mat, wide_param)
    assert mesh_volume(pos, tris) == pytest.approx(mp.volume.value, rel=0.01)
    assert glb.doc["nodes"][0]["extras"]["kinetra"]["parameters"]["width"]["value"] == 0.2
    assert glb.doc["nodes"][0]["extras"]["kinetra"]["voids"] == []


def test_library_tank_hollow_cavity_matches_mass_within_1_percent():
    p = library_part("tank")
    mat = catalog_material(ALU)
    glb, pos, nor, tris = _mesh_from_glb(hollow_part_glb(p, mat))

    assert is_closed_manifold(pos, tris)
    _assert_outward_normals(pos, nor, tris)
    mp = mass_properties(p, mat)
    assert mesh_volume(pos, tris) == pytest.approx(mp.volume.value, rel=0.01)
    assert glb.doc["nodes"][0]["extras"]["kinetra"]["voids"] == []

    # A vertical ray along the tank axis (0, 0, z) enters bottom wall, exits into internal cavity,
    # enters top wall, and exits top of nozzle -> at least 4 distinct z surface crossings (hollow interior).
    axis_hits = _ray_hits_mesh_z(pos, tris, 0.0, 0.0)
    assert len(axis_hits) >= 4


def test_multi_hole_plate_genus_4_watertight_and_volume():
    p = multi_hole_plate_part()
    mat = catalog_material(ALU)
    mesh = hollow_mesh(p)
    stats = inspect_mesh_manifold(mesh)

    assert stats.is_watertight
    assert stats.open_or_nonmanifold_edges == 0
    # 4 through-holes -> genus 4 -> chi = 2 - 2*4 = -6.
    assert stats.euler_characteristic == -6

    mp = mass_properties(p, mat)
    assert stats.signed_volume == pytest.approx(mp.volume.value, rel=0.01)

    _, pos, nor, tris = _mesh_from_glb(hollow_part_glb(p, mat))
    _assert_outward_normals(pos, nor, tris)
    for x, y in ((-0.07, -0.05), (0.07, -0.05), (0.07, 0.05), (-0.07, 0.05)):
        assert _ray_hits_mesh_z(pos, tris, x, y) == []


def test_hollow_sphere_two_shells_watertight_and_volume():
    p = hollow_sphere_part()
    mat = catalog_material(ALU)
    mesh = hollow_mesh(p)
    stats = inspect_mesh_manifold(mesh)

    assert stats.is_watertight
    assert stats.open_or_nonmanifold_edges == 0
    # Two concentric spherical shells: chi = 2 + 2 = 4.
    assert stats.euler_characteristic == 4

    mp = mass_properties(p, mat)
    assert stats.signed_volume == pytest.approx(mp.volume.value, rel=0.01)


def test_arbitrary_overlapping_and_protruding_cutouts_with_check_disjoint_false():
    # Edge notch + rotated through-bore + overlapping union: rejected when check_disjoint=True,
    # handled cleanly when check_disjoint=False and matches kernel_mass_properties within 1%.
    p = part(
        "notched-block",
        [
            box("base", 0.12, 0.10, 0.04, at=(0.0, 0.0, 0.0)),
            box("boss", 0.06, 0.06, 0.06, at=(0.0, 0.0, 0.02)),  # overlaps base
            box("notch", 0.04, 0.04, 0.06, at=(0.06, 0.0, 0.0), op="subtract"),  # protrudes outside +x face
            cyl("cross_bore", 0.012, 0.12, at=(-0.02, 0.0, 0.0), quat=ROT_X90, op="subtract"),  # rotated through-bore
        ],
    )
    mat = catalog_material(STEEL)
    with pytest.raises(ShapeError, match="overlap"):
        hollow_part_glb(p, mat, check_disjoint=True)

    glb, pos, nor, tris = _mesh_from_glb(hollow_part_glb(p, mat, check_disjoint=False))
    assert is_closed_manifold(pos, tris)
    _assert_outward_normals(pos, nor, tris)
    kmp = kernel_mass_properties(p, mat)
    assert mesh_volume(pos, tris) == pytest.approx(kmp.volume.value, rel=0.01)
    assert glb.doc["nodes"][0]["extras"]["kinetra"]["voids"] == []


# --- determinism, material slots, extensions, and error handling -------------------------------------------------------


def test_hollow_part_glb_is_deterministic_bytes():
    p = mounting_plate()
    mat = catalog_material(ALU)
    assert hollow_part_glb(p, mat) == hollow_part_glb(p, mat)

    tube = hollow_tube_part()
    assert hollow_part_glb(tube, mat) == hollow_part_glb(tube, mat)


def test_hollow_part_glb_supports_unassigned_material_fallback_and_khr_materials_ior():
    p = mounting_plate()

    # Unassigned material (None) -> neutral fallback
    glb_none = validate(hollow_part_glb(p, None))
    assert glb_none.doc["materials"][0]["name"] == "unassigned"
    assert glb_none.doc["nodes"][0]["extras"]["kinetra"]["material_id"] is None
    assert glb_none.doc["nodes"][0]["extras"]["kinetra"]["voids"] == []

    # User material not in catalog -> neutral fallback
    glb_user = validate(hollow_part_glb(p, user_material()))
    assert glb_user.doc["materials"][0]["extras"]["kinetra"]["pbr_from_catalog"] is False

    # Caller PBR with reflectance != 0.5 -> KHR_materials_ior extension declared
    glb_ior = validate(hollow_part_glb(p, catalog_material("pom-delrin-150"), pbr=glossy_dielectric()))
    assert glb_ior.doc["extensionsUsed"] == ["KHR_materials_ior"]
    assert glb_ior.doc["nodes"][0]["extras"]["kinetra"]["voids"] == []


def test_hollow_part_gltf_root_node_frame_and_metadata():
    p = hollow_tube_part()
    doc, payload = hollow_part_gltf(p, catalog_material(ALU))
    assert doc["asset"]["version"] == "2.0"
    assert doc["scenes"][0]["name"] == "hollow-tube-scene"
    assert doc["nodes"][0]["name"] == "hollow-tube"
    assert doc["nodes"][0]["extras"]["kinetra"]["voids"] == []
    assert doc["buffers"] == [{"byteLength": len(payload)}]
    assert not ({"images", "textures", "samplers"} & set(doc))


def test_hollow_part_rejects_empty_solid_and_invalid_inputs():
    # Void completely removes the added box -> ShapeError
    consumed = part(
        "consumed",
        [
            box("outer", 0.1, 0.1, 0.1),
            box("void", 0.2, 0.2, 0.2, op="subtract"),
        ],
    )
    with pytest.raises(ShapeError, match="not positive"):
        hollow_mesh(consumed, check_disjoint=False)

    # No shape recipe
    no_shape = part("empty", [box("b", 0.1, 0.1, 0.1)]).model_copy(update={"shape": None})
    with pytest.raises(ShapeError, match="no shape"):
        hollow_part_glb(no_shape, catalog_material(ALU))

    # Bad deflection bounds
    solid = build_part_solid(hollow_tube_part())
    with pytest.raises(ShapeError, match="linear_deflection_ratio"):
        tessellate_solid(solid, linear_deflection_ratio=0.0)
    with pytest.raises(ShapeError, match="angular_deflection_rad"):
        tessellate_solid(solid, angular_deflection_rad=2.5)


def test_is_watertight_manifold_detects_open_mesh():
    mesh = hollow_mesh(box_frame_part())
    assert is_watertight_manifold(mesh)
    assert mesh_signed_volume(mesh) > 0.0

    # Drop one triangle -> open boundary -> must report non-watertight.
    from kinetra_engine.parts._tessellate import Mesh

    broken = Mesh(mesh.positions, mesh.normals, mesh.indices[:-3])
    stats = inspect_mesh_manifold(broken)
    assert not stats.is_watertight
    assert stats.open_or_nonmanifold_edges == 3
    assert not is_watertight_manifold(broken)


def test_hollow_mesh_deflection_defaults_are_scale_invariant():
    for scale in (1e-2, 1.0, 10.0):
        p = hollow_tube_part(r_out=0.05 * scale, r_in=0.04 * scale, length=0.3 * scale)
        mesh = hollow_mesh(
            p,
            linear_deflection_ratio=DEFAULT_LINEAR_DEFLECTION_RATIO,
            angular_deflection_rad=DEFAULT_ANGULAR_DEFLECTION_RAD,
        )
        stats = inspect_mesh_manifold(mesh, weld_decimals=6 if scale >= 0.01 else 9)
        true_vol = math.pi * ((0.05 * scale) ** 2 - (0.04 * scale) ** 2) * (0.3 * scale)
        assert stats.is_watertight
        assert stats.signed_volume == pytest.approx(true_vol, rel=0.01)
