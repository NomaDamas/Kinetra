"""Mass, centre of mass and inertia of a part from its shape recipe via the build123d / OCCT B-Rep kernel (B-01e).

Builds each `PartDef.shape` component as an exact OCCT B-Rep primitive (`Box`, `Cylinder`, `Sphere`), places it at the
component's resolved centre and unit-quaternion orientation, computes the boolean union of all `add` components minus
all `subtract` components, and integrates volume, centre of mass and inertia tensor with `BRepGProp.VolumeProperties_s`.

Unlike the closed-form path (`mass_properties`, B-01a), this handles overlapping added components, overlapping voids,
voids spanning multiple added components, and voids protruding outside the material (edge notches, saddle cutouts).
It also provides `solid_mass_properties` for arbitrary build123d shapes (fillets, chamfers, extrusions).

    kernel_mass_properties(part, material, parameters=None, tolerance=None) -> MassProperties
    build_part_solid(part, parameters=None) -> build123d.Shape

Units are SI and the frame is the part's local frame (`kinetra_core.conventions`).
"""

from __future__ import annotations

import importlib.metadata
import math
from collections.abc import Mapping
from typing import TYPE_CHECKING

from kinetra_core import (
    Badge,
    ComponentContribution,
    Derivation,
    DerivedInertia,
    DerivedScalar,
    DerivedVector,
    Dimension,
    MassProperties,
    Material,
    ParameterUse,
    PartDef,
    Provenance,
    Quantity,
    Source,
    Unit,
)
from kinetra_core.shape import Box, Cylinder, Sphere

from ._shape import Placed, Resolved, ShapeError, parameter_uses, resolve_shape
from .mass import _DECLARED_ASSUMPTION, _check_physical, _declared_density

if TYPE_CHECKING:
    from build123d import Shape as B3DShape

# Relative integration tolerance `eps` passed to OCCT `BRepGProp.VolumeProperties_s`.
# Must stay <= 1e-3 so OCCT runs adaptive 2D Gauss integration rather than non-adaptive quadrature.
DEFAULT_KERNEL_TOLERANCE = 1e-6

_COMPUTED_BY = "kinetra_engine.parts.kernel_mass_properties (build123d / OCCT B-Rep boolean + GProp volume integration)"
_DEFAULT_TOL_SOURCE = (
    "kinetra_engine.parts.kernel.DEFAULT_KERNEL_TOLERANCE: chosen relative eps for OCCT adaptive Gauss volume "
    "integration (must be <= 1e-3 for adaptive mode), not derived from a standard"
)
_CALLER_TOL_SOURCE = "tolerance argument of kernel_mass_properties"

_KERNEL_ASSUMPTIONS_BASE = (
    "Homogeneous rigid body: the material's single density applies uniformly to the net B-Rep solid; voids are empty.",
    "Shape components are combined by exact B-Rep booleans in the build123d / Open CASCADE Technology (OCCT) kernel: "
    "union of all `add` components minus union of all `subtract` components (overlapping unions, overlapping voids, "
    "spanning voids and protruding cutouts are evaluated without double-counting).",
    "Volume, centre of mass and inertia tensor are integrated over the B-Rep faces by OCCT BRepGProp.VolumeProperties_s "
    "using adaptive 2D Gauss quadrature to the stated relative tolerance (`derivation.tolerance`). "
    "`derivation.components` lists the unresolved primitive dimensions and individual primitive volumes/masses of each "
    "recipe component for traceability; when components overlap or voids protrude, their signed sum differs from the "
    "net boolean volume.",
)


def kernel_version_string() -> str:
    """Name and version of the installed build123d + OCCT binding packages."""
    import build123d

    b3d = getattr(build123d, "__version__", None) or importlib.metadata.version("build123d")
    try:
        ocp = importlib.metadata.version("cadquery-ocp-novtk")
    except importlib.metadata.PackageNotFoundError:
        try:
            ocp = importlib.metadata.version("cadquery-ocp")
        except importlib.metadata.PackageNotFoundError:
            ocp = "unknown"
    return f"build123d {b3d} (cadquery-ocp-novtk {ocp})"


def _resolve_tolerance(value: float | Quantity | None) -> Quantity:
    if value is None:
        return Quantity(value=DEFAULT_KERNEL_TOLERANCE, unit=Unit.ONE, badge=Badge.DEFAULT, source=Source(ref=_DEFAULT_TOL_SOURCE))
    if isinstance(value, Quantity):
        q = value
    else:
        q = Quantity(value=float(value), unit=Unit.ONE, badge=Badge.DECLARED, source=Source(ref=_CALLER_TOL_SOURCE))
    if q.unit is not Unit.ONE:
        raise ShapeError(f"tolerance is a relative bound (unit '1'), got {q.unit.value!r}")
    if not 0.0 < q.value <= 1.0:
        raise ShapeError(f"tolerance must be in (0, 1], got {q.value}")
    if q.badge is Badge.SIM:
        raise ShapeError("tolerance is chosen, not computed: badge 'sim' is not allowed")
    return Quantity(value=q.value, unit=q.unit, badge=q.badge, source=q.source)


def _location(center: tuple[float, float, float], qx: float, qy: float, qz: float, qw: float):
    from build123d import Location
    from OCP.gp import gp_Quaternion, gp_Trsf, gp_Vec

    n = math.hypot(qx, qy, qz, qw)
    trsf = gp_Trsf()
    trsf.SetTransformation(gp_Quaternion(qx / n, qy / n, qz / n, qw / n), gp_Vec(*center))
    return Location(trsf)


def _make_primitive(pl: Placed) -> B3DShape:
    from build123d import Box as B3DBox, Cylinder as B3DCylinder, Sphere as B3DSphere

    p = pl.component.primitive
    dims = pl.dims
    if isinstance(p, Box):
        solid = B3DBox(dims["size_x"], dims["size_y"], dims["size_z"])
    elif isinstance(p, Cylinder):
        solid = B3DCylinder(dims["radius"], dims["length"])
    else:
        assert isinstance(p, Sphere)
        solid = B3DSphere(dims["radius"])
    q = pl.component.orientation
    return solid.move(_location(pl.center, q.x, q.y, q.z, q.w))


def _build_solid_from_resolved(resolved: Resolved) -> B3DShape:
    adds = [_make_primitive(pl) for pl in resolved.placed if pl.component.operation == "add"]
    voids = [_make_primitive(pl) for pl in resolved.placed if pl.component.operation == "subtract"]
    if not adds:
        raise ShapeError("a shape needs at least one added component")

    body: B3DShape = adds[0] if len(adds) == 1 else adds[0].fuse(*adds[1:])
    if voids:
        body = body.cut(*voids)
    return body


def build_part_solid(part: PartDef, parameters: Mapping[str, Quantity] | None = None) -> B3DShape:
    """Build the net B-Rep solid of `part.shape` in the part's local frame (metres, +Z up) using build123d."""
    resolved = resolve_shape(part, parameters, check_disjoint=False)
    return _build_solid_from_resolved(resolved)


def integrate_solid_properties(
    solid: B3DShape,
    eps: float = DEFAULT_KERNEL_TOLERANCE,
) -> tuple[float, tuple[float, float, float], tuple[float, float, float, float, float, float], float]:
    """Integrate unit-density volume properties of a build123d shape via OCCT `BRepGProp.VolumeProperties_s`.

    Returns `(volume, center_of_mass, inertia_unit_density, achieved_rel_error)` where:
    - `volume` [m^3]
    - `center_of_mass` `(x, y, z)` [m] in the shape's frame
    - `inertia_unit_density` `(ixx, iyy, izz, ixy, ixz, iyz)` [m^5] about the centre of mass in the shape's axes,
      with matrix sign convention `ixy = -integral(x*y dV)` (matching `kinetra_core.massprops`)
    - `achieved_rel_error` is the relative error estimate returned by OCCT.
    """
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps

    if solid is None or solid.is_empty or not solid.solids():
        raise ShapeError("the voids remove all the material: net volume is not positive")

    props = GProp_GProps()
    err = float(BRepGProp.VolumeProperties_s(solid.wrapped, props, float(eps)))
    volume = float(props.Mass())
    if not (math.isfinite(volume) and volume > 0.0):
        raise ShapeError("the voids remove all the material: net volume is not positive")

    c = props.CentreOfMass()
    com = (float(c.X()), float(c.Y()), float(c.Z()))
    mat = props.MatrixOfInertia()
    # Symmetrise off-diagonal entries to eliminate 1-ULP asymmetry from quadrature.
    ixx = float(mat.Value(1, 1))
    iyy = float(mat.Value(2, 2))
    izz = float(mat.Value(3, 3))
    ixy = 0.5 * (float(mat.Value(1, 2)) + float(mat.Value(2, 1)))
    ixz = 0.5 * (float(mat.Value(1, 3)) + float(mat.Value(3, 1)))
    iyz = 0.5 * (float(mat.Value(2, 3)) + float(mat.Value(3, 2)))
    return volume, com, (ixx, iyy, izz, ixy, ixz, iyz), err


def kernel_mass_properties(
    part: PartDef,
    material: Material | None,
    parameters: Mapping[str, Quantity] | None = None,
    tolerance: float | Quantity | None = None,
) -> MassProperties:
    """Volume, mass, centre of mass and inertia of `part` computed by the build123d / OCCT B-Rep kernel (B-01e).

    Accepts any valid `PartDef.shape` recipe, including overlapping added components, overlapping voids, voids spanning
    multiple added components, and voids protruding outside the material (edge notches, saddle cutouts).

    Returns the same `MassProperties` contract as `mass_properties` (B-01a), with `derivation.method == "build123d-kernel"`,
    `derivation.kernel_version` naming the build123d / OCCT version, and `derivation.tolerance` recording the relative
    integration tolerance passed to `BRepGProp.VolumeProperties_s`.
    """
    tol = _resolve_tolerance(tolerance)
    resolved = resolve_shape(part, parameters, check_disjoint=False)
    shape = part.shape  # resolve_shape raised ShapeError if there is none
    assert shape is not None

    solid = _build_solid_from_resolved(resolved)
    volume, com, unit_inertia, achieved_err = integrate_solid_properties(solid, eps=tol.value)

    if part.mass_parameter is not None:
        mass, density = _declared_density(part, resolved, volume)
        material_id = None
        rho = density.value
    else:
        if material is None:
            raise ShapeError(f"part {part.id!r} has no mass_parameter, so its mass needs a material (density x volume)")
        density, material_id = material.density, material.id
        rho = density.value
        mass = rho * volume

    ixx, iyy, izz, ixy, ixz, iyz = (rho * v for v in unit_inertia)
    _check_physical(mass, (ixx, iyy, izz, ixy, ixz, iyz))

    uses = parameter_uses(part, resolved)
    if part.mass_parameter is not None and part.mass_parameter not in {u.name for u in uses}:
        uses = tuple(
            sorted(
                (*uses, ParameterUse(name=part.mass_parameter, value=resolved.quantities[part.mass_parameter])),
                key=lambda u: u.name,
            )
        )
    input_badges = sorted({shape.badge, density.badge, *(q.value.badge for q in uses)}, key=list(Badge).index)
    kver = kernel_version_string()
    source = Source(
        ref=f"{_COMPUTED_BY} [{kver}]",
        locator=f"part {part.id}, " + (f"material {material_id}" if material_id else f"declared mass {part.mass_parameter}"),
    )
    sim = {"badge": Badge.SIM, "source": source}
    contributions = tuple(
        ComponentContribution(
            id=pl.component.id,
            primitive=pl.component.primitive.kind,
            operation=pl.component.operation,
            dimensions=tuple(Dimension(name=n, value=v_) for n, v_ in pl.dims.items()),
            volume=pl.volume,
            mass=rho * pl.volume,
            center=pl.center,
            orientation=pl.component.orientation,
        )
        for pl in resolved.placed
    )
    base_assumptions = _KERNEL_ASSUMPTIONS_BASE if part.mass_parameter is None else (_DECLARED_ASSUMPTION, *_KERNEL_ASSUMPTIONS_BASE[1:])
    assumptions = (
        *base_assumptions,
        f"OCCT BRepGProp.VolumeProperties_s requested eps={tol.value:g} (badge {tol.badge.value}); achieved relative error estimate {achieved_err:.3e}.",
    )
    return MassProperties(
        part_id=part.id,
        volume=DerivedScalar(value=volume, unit=Unit.M3, **sim),
        mass=DerivedScalar(value=mass, unit=Unit.KG, **sim),
        center_of_mass=DerivedVector(x=com[0], y=com[1], z=com[2], unit=Unit.M, **sim),
        inertia=DerivedInertia(ixx=ixx, iyy=iyy, izz=izz, ixy=ixy, ixz=ixz, iyz=iyz, unit=Unit.KG_M2, **sim),
        derivation=Derivation(
            method="build123d-kernel",
            kernel_version=kver,
            tolerance=tol,
            shape=Provenance(badge=shape.badge, source=shape.source),
            material_id=material_id,
            density=density,
            parameters=uses,
            components=contributions,
            input_badges=tuple(input_badges),
            assumptions=assumptions,
        ),
    )
