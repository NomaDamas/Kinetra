"""Explicit mass, material, and inertia declaration with V5 badges for imported GLB parts (L-02c, #184).

Imported 3D meshes (`glb_import.py`, L-02a) with collision proxies (`import_proxy.py`, L-02b) carry visual and
collision geometry only — their real mass is UNKNOWN. Silently inferring mass from visual mesh geometry and
presenting it as ground truth violates V1 (정직한 판정) and V5 (깨끗한 출처) and is explicitly prohibited.

This module implements the deterministic mass-declaration step for imported GLB parts:

1. **Two explicit declaration modes (never silent inference from visual mesh)**:
   - **Direct user-declared mass (`MassDeclarationMode.DIRECT_MASS`)**:
     The user explicitly enters mass [kg] (strictly positive, finite) with `Badge.DECLARED` and a structured
     `Source` (with `declared_by`, optional `declared_at`, non-placeholder `ref`). The declared mass is spread
     uniformly over the collision proxy volume to compute the centre of mass and 3x3 inertia tensor (effective
     density = `declared_mass / proxy_volume`), disclosing the uniform-density proxy assumption.
   - **Density × collision proxy volume (`MassDeclarationMode.MATERIAL_DENSITY`)**:
     The user explicitly chooses either:
     * a catalog material (`material_id` from `kinetra_core.load_material_catalog()` or a `Material` object)
       whose density carries `Badge.CITE` (or `Badge.ESTIMATE`), OR
     * an explicitly badged density `Quantity` (`Unit.KG_PER_M3`, carrying `Badge.DECLARED`, `Badge.CITE`,
       or `Badge.ESTIMATE`; bare unbadged numbers are rejected).
     Mass is computed as `density × proxy_volume` (strictly using the collision proxy volume, NEVER the raw
     visual mesh volume). Because the user chose the material/density assumption for an unknown imported asset,
     the resulting declared-mass quantity carries `Badge.DECLARED` for the verdict assumption table while
     explicitly recording the input density badge (`Badge.CITE`, `Badge.ESTIMATE`, or `Badge.DECLARED`) and
     the collision-proxy volume approximation disclosure (including proxy vs. mesh volume difference when
     available, or open-mesh disclosure).

2. **Exact solid-proxy centre of mass and positive-definite inertia tensor**:
   - Analytic closed-form inertia for `BoxProxyShape` (including orientation rotation `R diag(d) R^T`).
   - Exact tetrahedral divergence-theorem volume, centroid, and 3x3 inertia tensor for `ConvexHullProxyShape`
     using the closed outward-oriented triangulated polytope surface (Tonon 2004 / Blow & Bivar exact polyhedral
     second-moment integration over signed tetrahedra).
   - Multi-shape composition via the parallel-axis theorem into the total centre of mass in part-local `+Z`-up
     metres (`kinetra_core.conventions.COORDINATE_FRAME`).
   - Strict physicality verification: strictly positive finite mass, strictly positive principal moments
     `I_1 >= I_2 >= I_3 > 0`, and triangle inequality `I_2 + I_3 >= I_1` (within numerical tolerance).
   - Emits MuJoCo 4.0 `<inertial pos="..." mass="..." fullinertia="Ixx Iyy Izz Ixy Ixz Iyz"/>` compatible with
     `<compiler angle="radian" inertiafromgeom="false"/>` (`kinetra_engine.compiler.mjcf`).

3. **Verdict assumption-table integration (`to_assumption` / `to_assumptions` / `attach_to_assumption_table`)**:
   - Exports `kinetra_core.Assumption` rows with `Badge.DECLARED` (and, in material-density mode, an optional
     companion density assumption row carrying the material's `Badge.CITE`/`Badge.ESTIMATE`/`Badge.DECLARED`)
     so the declared mass always appears as a declared assumption in `AssumptionTable` and
     `VerdictAssumptionTable` (DoD of #184).

4. **Strict guards**:
   - Rejects zero, negative, NaN, infinite, or boolean mass/density values.
   - Rejects bare/unbadged mass or density inputs (requires `Badge` + structured non-placeholder `Source`, or
     explicit `declared_by` / catalog material).
   - Rejects `Badge.SIM` or `Badge.DEFAULT` for user mass declarations (mass cannot be fabricated by the engine
     or hidden behind a silent default).
   - Rejects visual-mesh-only inputs without an `ImportedCollisionProxy` (or proxies with `is_visual_mesh_used`
     True or non-positive proxy volume).
   - Never hardcodes gravity or liquid density literals.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum
from typing import Any
from xml.sax.saxutils import quoteattr

from kinetra_core import (
    BADGE_LABEL_KO,
    Assumption,
    AssumptionTable,
    Badge,
    COORDINATE_FRAME,
    Confidence,
    Density,
    DerivedInertia,
    DerivedScalar,
    DerivedVector,
    FixedDistribution,
    Material,
    Provenance,
    Quantity,
    Source,
    Unit,
    load_material_catalog,
)
from kinetra_core.assumption import ENGINE_CONSTANT_NAMES, Distribution
from kinetra_core.convex import rotation as quat_rotation
from kinetra_core.world import PLANET_CONSTANT_NAMES

from .import_proxy import (
    BoxProxyShape,
    ConvexHullProxyShape,
    ImportedCollisionProxy,
    ProxyMode,
    ProxyShape,
)

IMPORT_MASS_SCHEMA_VERSION = 1
GENERATOR = "kinetra_engine.parts.import_mass"
_COMPUTED_BY = "kinetra_engine.parts.import_mass (exact proxy-solid inertia, parallel-axis composition)"

ASSUMPTION_LABEL_PREFIX_KO = "가져온 에셋 선언 질량"
"""Prefix for the verdict assumption-table label of a declared imported part mass (L-02c DoD)."""

_PHYSICAL_REL_TOL = 1e-9
_VOLUME_EPS = 1e-18
_KEY_UNSAFE_RE = re.compile(r"[^a-z0-9_]+")

_ALLOWED_DENSITY_BADGES = frozenset({Badge.CITE, Badge.ESTIMATE, Badge.DECLARED})
_ALLOWED_MASS_BADGES = frozenset({Badge.DECLARED})

_VISUAL_MESH_GUARD_NOTE = (
    "Visual mesh geometry is NEVER used to infer mass or inertia; mass is strictly user-declared "
    "(direct mass or explicit material/density x collision proxy volume) with Badge.DECLARED, "
    "and inertia is integrated over the collision proxy solid under MuJoCo inertiafromgeom='false'."
)


class ImportMassError(ValueError):
    """Raised when an imported part mass declaration, material/density input, badge, or proxy is invalid."""


class MassDeclarationMode(StrEnum):
    """How the user declared the mass of an imported GLB part."""

    DIRECT_MASS = "direct_mass"
    MATERIAL_DENSITY = "material_density"


@dataclass(frozen=True)
class DirectMassInput:
    """Direct user-declared mass [kg] for an imported part (`Badge.DECLARED` required)."""

    mass: Quantity

    def __post_init__(self) -> None:
        if not isinstance(self.mass, Quantity):
            raise ImportMassError(
                "DirectMassInput.mass must be a badged kinetra_core.Quantity (bare unbadged numbers are rejected)"
            )
        if self.mass.unit is not Unit.KG:
            raise ImportMassError(f"DirectMassInput.mass must have unit 'kg', got {self.mass.unit.value!r}")
        if self.mass.badge not in _ALLOWED_MASS_BADGES:
            raise ImportMassError(
                f"DirectMassInput.mass must carry badge 'declared' (사용자 선언), got {self.mass.badge.value!r}"
            )
        if not (math.isfinite(self.mass.value) and self.mass.value > 0.0):
            raise ImportMassError(f"DirectMassInput.mass must be finite and > 0 kg, got {self.mass.value!r}")


@dataclass(frozen=True)
class MaterialDensityInput:
    """Explicit material or badged density used with collision proxy volume to declare imported part mass.

    Provide exactly one of `material_id` (from `load_material_catalog()`), `material` (`kinetra_core.Material`),
    or `density` (`Density` or `Quantity` with unit `kg/m^3` and badge in `{cite, estimate, declared}`).
    `declared_by` records who chose this material/density assumption for the imported asset.
    """

    material_id: str | None = None
    material: Material | None = None
    density: Density | Quantity | None = None
    declared_by: str | None = None
    declared_at: datetime | None = None
    note: str | None = None

    def __post_init__(self) -> None:
        provided = sum(x is not None for x in (self.material_id, self.material, self.density))
        if provided != 1:
            raise ImportMassError(
                "MaterialDensityInput requires exactly one of material_id, material, or density"
            )
        if self.material_id is not None:
            if not isinstance(self.material_id, str) or not self.material_id.strip():
                raise ImportMassError("material_id must be a non-empty string")
        if self.material is not None and not isinstance(self.material, Material):
            raise ImportMassError("material must be a kinetra_core.Material instance")
        if self.density is not None:
            if not isinstance(self.density, Quantity):
                raise ImportMassError(
                    "density must be a badged kinetra_core.Quantity/Density (bare unbadged numbers are rejected)"
                )
            if self.density.unit is not Unit.KG_PER_M3:
                raise ImportMassError(
                    f"density must have unit 'kg/m^3', got {self.density.unit.value!r}"
                )
            if self.density.badge not in _ALLOWED_DENSITY_BADGES:
                raise ImportMassError(
                    f"density badge must be one of 'cite', 'estimate', or 'declared', got {self.density.badge.value!r}"
                )
            if not (math.isfinite(self.density.value) and self.density.value > 0.0):
                raise ImportMassError(f"density must be finite and > 0 kg/m^3, got {self.density.value!r}")
        if self.declared_by is not None and (not isinstance(self.declared_by, str) or not self.declared_by.strip()):
            raise ImportMassError("declared_by must be a non-empty string when given")


@dataclass(frozen=True)
class ProxyShapeInertia:
    """Mass, volume, centroid, and inertia contribution of one collision proxy shape."""

    shape_id: str
    kind: str
    volume_m3: float
    mass_kg: float
    centroid_m: tuple[float, float, float]
    inertia_about_centroid_kg_m2: tuple[float, float, float, float, float, float]

    def to_dict(self) -> dict[str, Any]:
        ixx, iyy, izz, ixy, ixz, iyz = self.inertia_about_centroid_kg_m2
        return {
            "shape_id": self.shape_id,
            "kind": self.kind,
            "volume_m3": self.volume_m3,
            "mass_kg": self.mass_kg,
            "centroid_m": list(self.centroid_m),
            "inertia_about_centroid_kg_m2": {
                "ixx": ixx,
                "iyy": iyy,
                "izz": izz,
                "ixy": ixy,
                "ixz": ixz,
                "iyz": iyz,
            },
        }


@dataclass(frozen=True)
class ImportedPartMassDeclaration:
    """Complete mass, centre of mass, inertia, and V5 provenance record for an imported GLB part (L-02c)."""

    asset_name: str
    assumption_key: str
    mode: MassDeclarationMode
    source_mesh_sha256: str
    proxy_sha256: str
    declaration_sha256: str
    proxy_mode: ProxyMode
    proxy_volume_m3: DerivedScalar
    declared_mass: Quantity  # Always Badge.DECLARED, Unit.KG (enters the verdict assumption table)
    mass_badge: Badge  # Always Badge.DECLARED
    effective_density: Density  # Either chosen material/input density or declared_mass / proxy_volume
    material_id: str | None
    material_name: str | None
    density_input_badge: Badge  # Badge.CITE / Badge.ESTIMATE / Badge.DECLARED
    center_of_mass: DerivedVector
    inertia: DerivedInertia
    principal_moments_kg_m2: tuple[float, float, float]
    shape_contributions: tuple[ProxyShapeInertia, ...]
    input_badges: tuple[Badge, ...]
    disclosure_label_ko: str
    assumptions: tuple[str, ...]
    is_inferred_from_visual_mesh: bool = False  # Always False (V1/V5 invariant)
    coordinate_frame: str = COORDINATE_FRAME

    @property
    def mass_kg(self) -> float:
        return float(self.declared_mass.value)

    @property
    def badge_label_ko(self) -> str:
        return BADGE_LABEL_KO[self.mass_badge]

    @property
    def density_badge_label_ko(self) -> str:
        return BADGE_LABEL_KO[self.density_input_badge]

    def to_assumption(
        self,
        *,
        key: str | None = None,
        label: str | None = None,
        distribution: Distribution | None = None,
        confidence: Confidence | None = None,
        editable: bool = True,
    ) -> Assumption:
        """Build the `kinetra_core.Assumption` row for the verdict assumption table (`Badge.DECLARED`)."""
        row_key = _validate_assumption_key(key if key is not None else self.assumption_key)
        row_label = label if label is not None else self._default_assumption_label()
        if len(row_label) > 100:
            row_label = row_label[:97] + "..."
        row_dist = distribution if distribution is not None else FixedDistribution(kind="fixed")
        if confidence is not None:
            row_conf = confidence
        else:
            # Direct user declaration gets MED (user measured/specified); proxy-volume density estimate gets LOW
            # because collision proxy volume approximates the true solid and assumes homogeneity.
            row_conf = Confidence.MED if self.mode is MassDeclarationMode.DIRECT_MASS else Confidence.LOW
        return Assumption(
            key=row_key,
            label=row_label,
            value=self.declared_mass,
            distribution=row_dist,
            confidence=row_conf,
            editable=editable,
        )

    def to_assumptions(
        self,
        *,
        key: str | None = None,
        include_density_row: bool = False,
        distribution: Distribution | None = None,
    ) -> tuple[Assumption, ...]:
        """Return verdict assumption rows for this imported part (declared mass, plus optional density row)."""
        mass_row = self.to_assumption(key=key, distribution=distribution)
        if not include_density_row or self.mode is not MassDeclarationMode.MATERIAL_DENSITY:
            return (mass_row,)
        base = mass_row.key
        dens_key = _sanitize_assumption_key(f"{base}_density")
        if dens_key == mass_row.key:
            dens_key = _sanitize_assumption_key(f"{base[:55]}_rho")
        mat_tag = self.material_name or self.material_id or "사용자 지정 밀도"
        dens_label = f"가져온 에셋 밀도({self.asset_name}: {mat_tag})"
        if len(dens_label) > 100:
            dens_label = dens_label[:97] + "..."
        dens_conf = Confidence.HIGH if self.density_input_badge is Badge.CITE else Confidence.LOW
        dens_row = Assumption(
            key=dens_key,
            label=dens_label,
            value=Quantity(
                value=self.effective_density.value,
                unit=Unit.KG_PER_M3,
                badge=self.effective_density.badge,
                source=self.effective_density.source,
            ),
            distribution=FixedDistribution(kind="fixed"),
            confidence=dens_conf,
            editable=self.density_input_badge is Badge.DECLARED,
        )
        return (mass_row, dens_row)

    def _default_assumption_label(self) -> str:
        mode_tag = (
            "직접 입력"
            if self.mode is MassDeclarationMode.DIRECT_MASS
            else (f"{self.material_id}×프록시" if self.material_id else "밀도×프록시")
        )
        return f"{ASSUMPTION_LABEL_PREFIX_KO}({self.asset_name}, {mode_tag})"

    def to_mujoco_inertial_xml(self) -> str:
        """Return a MuJoCo 4.0 `<inertial pos="..." mass="..." fullinertia="..."/>` element.

        `fullinertia` ordering matches MuJoCo and `kinetra_engine.compiler.mjcf`: `Ixx Iyy Izz Ixy Ixz Iyz`
        about the body's centre of mass in part-local axes (for use with `<compiler inertiafromgeom="false"/>`).
        """
        com = self.center_of_mass
        inert = self.inertia
        pos_s = " ".join(_fmt_num(v) for v in (com.x, com.y, com.z))
        mass_s = _fmt_num(self.mass_kg)
        full_s = " ".join(
            _fmt_num(v) for v in (inert.ixx, inert.iyy, inert.izz, inert.ixy, inert.ixz, inert.iyz)
        )
        return f"<inertial pos={quoteattr(pos_s)} mass={quoteattr(mass_s)} fullinertia={quoteattr(full_s)}/>"

    def to_mujoco_body_xml(
        self,
        proxy: ImportedCollisionProxy,
        *,
        body_name: str = "imported_part",
        mesh_prefix: str | None = None,
        friction: float = 0.5,
        freejoint: bool = True,
    ) -> tuple[str, str]:
        """Return `(asset_xml, body_xml)` pairing this declared `<inertial>` with `proxy`'s collision geoms.

        Verifies `proxy.proxy_sha256 == self.proxy_sha256` so an inertial tensor can never be silently attached
        to a different collision proxy.
        """
        if proxy.proxy_sha256 != self.proxy_sha256:
            raise ImportMassError(
                f"proxy_sha256 mismatch: mass declaration was computed for {self.proxy_sha256}, "
                f"got proxy {proxy.proxy_sha256}"
            )
        asset_xml, geoms_xml = proxy.to_mujoco_xml_fragment(
            body_name=body_name,
            mesh_prefix=mesh_prefix,
            friction=friction,
        )
        lines = [f"<body name={quoteattr(body_name)}>"]
        if freejoint:
            lines.append("  <freejoint/>")
        lines.append(f"  {self.to_mujoco_inertial_xml()}")
        for gl in geoms_xml.splitlines():
            if gl.strip():
                lines.append(f"  {gl}")
        lines.append("</body>")
        return asset_xml, "\n".join(lines)

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": IMPORT_MASS_SCHEMA_VERSION,
            "generator": GENERATOR,
            "coordinate_frame": self.coordinate_frame,
            "asset_name": self.asset_name,
            "assumption_key": self.assumption_key,
            "mode": self.mode.value,
            "source_mesh_sha256": self.source_mesh_sha256,
            "proxy_sha256": self.proxy_sha256,
            "declaration_sha256": self.declaration_sha256,
            "proxy_mode": self.proxy_mode.value,
            "proxy_volume_m3": self.proxy_volume_m3.model_dump(mode="json", exclude_none=True),
            "declared_mass": self.declared_mass.model_dump(mode="json", exclude_none=True),
            "mass_badge": self.mass_badge.value,
            "badge_label_ko": self.badge_label_ko,
            "effective_density": self.effective_density.model_dump(mode="json", exclude_none=True),
            "material_id": self.material_id,
            "material_name": self.material_name,
            "density_input_badge": self.density_input_badge.value,
            "density_badge_label_ko": self.density_badge_label_ko,
            "center_of_mass": self.center_of_mass.model_dump(mode="json", exclude_none=True),
            "inertia": self.inertia.model_dump(mode="json", exclude_none=True),
            "principal_moments_kg_m2": list(self.principal_moments_kg_m2),
            "shape_contributions": [s.to_dict() for s in self.shape_contributions],
            "input_badges": [b.value for b in self.input_badges],
            "disclosure_label_ko": self.disclosure_label_ko,
            "assumptions": list(self.assumptions),
            "is_inferred_from_visual_mesh": self.is_inferred_from_visual_mesh,
        }


# --- Helpers -----------------------------------------------------------------------------------------------------


def _fmt_num(x: float) -> str:
    return repr(float(x) + 0.0)


def _sanitize_assumption_key(raw: str) -> str:
    """Convert an arbitrary asset/part name into a valid `kinetra_core.conventions.NAME_PATTERN` key."""
    slug = _KEY_UNSAFE_RE.sub("_", raw.strip().casefold()).strip("_")
    if not slug or not slug[0].isalpha():
        slug = f"imported_{slug}" if slug else "imported_part"
    if not slug.endswith("_mass") and not slug.endswith("_density") and not slug.endswith("_rho"):
        slug = f"{slug}_mass"
    if len(slug) > 64:
        slug = slug[:64].rstrip("_")
    if slug in PLANET_CONSTANT_NAMES or slug in ENGINE_CONSTANT_NAMES:
        slug = f"imported_{slug}"[:64]
    return slug


def _validate_assumption_key(key: str) -> str:
    if not isinstance(key, str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", key):
        raise ImportMassError(
            f"assumption_key must match NAME_PATTERN '^[a-z][a-z0-9_]{{0,63}}$', got {key!r}"
        )
    if key in PLANET_CONSTANT_NAMES:
        raise ImportMassError(
            f"assumption_key {key!r} collides with a reserved planet constant name"
        )
    if key in ENGINE_CONSTANT_NAMES:
        raise ImportMassError(
            f"assumption_key {key!r} collides with a reserved engine constant name"
        )
    return key


def _make_declared_mass_quantity(
    mass_kg: float,
    *,
    ref: str,
    declared_by: str,
    declared_at: datetime | None = None,
    locator: str | None = None,
) -> Quantity:
    if isinstance(mass_kg, bool) or not isinstance(mass_kg, (int, float)):
        raise ImportMassError(f"mass_kg must be a finite positive number, got {mass_kg!r}")
    val = float(mass_kg)
    if not (math.isfinite(val) and val > 0.0):
        raise ImportMassError(f"mass_kg must be finite and > 0 kg, got {mass_kg!r}")
    try:
        src = Source(
            ref=ref[:500],
            locator=locator[:200] if locator else None,
            declared_by=declared_by,
            declared_at=declared_at,
        )
        return Quantity(value=val, unit=Unit.KG, badge=Badge.DECLARED, source=src)
    except Exception as exc:
        raise ImportMassError(f"invalid declared mass provenance: {exc}") from None


# --- Exact solid-proxy volume, centroid, and inertia tensor computation ------------------------------------------


def _box_inertia_about_center(shape: BoxProxyShape, mass: float) -> tuple[float, float, float, float, float, float]:
    """Exact inertia tensor of a homogeneous box about its own centroid, rotated into part-local axes."""
    a, b, c = shape.size
    diag = (
        mass * (b * b + c * c) / 12.0,
        mass * (a * a + c * c) / 12.0,
        mass * (a * a + b * b) / 12.0,
    )
    r = quat_rotation(shape.orientation)
    t = [[sum(r[i][k] * diag[k] * r[j][k] for k in range(3)) for j in range(3)] for i in range(3)]
    return (t[0][0], t[1][1], t[2][2], t[0][1], t[0][2], t[1][2])


def _convex_hull_exact_moments(
    shape: ConvexHullProxyShape,
    density_kg_m3: float,
) -> tuple[float, tuple[float, float, float], tuple[float, float, float, float, float, float]]:
    """Exact volume, centroid, and inertia tensor about centroid for a closed convex polytope.

    Integrates over signed tetrahedra `(origin_ref, v0, v1, v2)` anchored at the shape's vertex mean
    (shifting to the mean before cubing eliminates catastrophic cancellation for meshes far from `(0, 0, 0)`).

    For a single tetrahedron with vertices `(0, a, b, c)` and signed volume `V = (a . (b x c)) / 6`:
      - centroid: `(a + b + c) / 4`
      - covariance matrix `C_ij = integral(x_i x_j dV) = (V / 20) * (2*(a_i a_j + b_i b_j + c_i c_j) +
        a_i b_j + b_i a_j + a_i c_j + c_i a_j + b_i c_j + c_i b_j)`
      - inertia tensor about the origin: `I = rho * (tr(C) * I_3 - C)`
      - shifted to the polytope centroid by the parallel-axis theorem.
    """
    if len(shape.vertices) < 4 or len(shape.faces) < 4:
        raise ImportMassError(
            f"convex hull shape {shape.id!r} has insufficient vertices/faces ({len(shape.vertices)}/{len(shape.faces)})"
        )

    n_verts = len(shape.vertices)
    # Shift coordinates to vertex mean for numerical stability
    ox = sum(v[0] for v in shape.vertices) / n_verts
    oy = sum(v[1] for v in shape.vertices) / n_verts
    oz = sum(v[2] for v in shape.vertices) / n_verts
    rel = [(v[0] - ox, v[1] - oy, v[2] - oz) for v in shape.vertices]

    total_vol = 0.0
    m1x = m1y = m1z = 0.0
    # Second-moment covariance C_ij = integral(x_i * x_j dV) about shifted origin
    cxx = cyy = czz = cxy = cxz = cyz = 0.0

    for f in shape.faces:
        i0, i1, i2 = f
        a = rel[i0]
        b = rel[i1]
        c = rel[i2]
        # Signed volume of tetrahedron (0, a, b, c): det(a, b, c) / 6
        bx_c_x = b[1] * c[2] - b[2] * c[1]
        bx_c_y = b[2] * c[0] - b[0] * c[2]
        bx_c_z = b[0] * c[1] - b[1] * c[0]
        dv = (a[0] * bx_c_x + a[1] * bx_c_y + a[2] * bx_c_z) / 6.0
        total_vol += dv
        m1x += dv * (a[0] + b[0] + c[0]) * 0.25
        m1y += dv * (a[1] + b[1] + c[1]) * 0.25
        m1z += dv * (a[2] + b[2] + c[2]) * 0.25

        w = dv / 20.0
        ax, ay, az = a
        bx, by, bz = b
        cx, cy, cz = c
        cxx += w * (2.0 * (ax * ax + bx * bx + cx * cx) + 2.0 * (ax * bx + ax * cx + bx * cx))
        cyy += w * (2.0 * (ay * ay + by * by + cy * cy) + 2.0 * (ay * by + ay * cy + by * cy))
        czz += w * (2.0 * (az * az + bz * bz + cz * cz) + 2.0 * (az * bz + az * cz + bz * cz))
        cxy += w * (
            2.0 * (ax * ay + bx * by + cx * cy)
            + ax * by + bx * ay
            + ax * cy + cx * ay
            + bx * cy + cx * by
        )
        cxz += w * (
            2.0 * (ax * az + bx * bz + cx * cz)
            + ax * bz + bx * az
            + ax * cz + cx * az
            + bx * cz + cx * bz
        )
        cyz += w * (
            2.0 * (ay * az + by * bz + cy * cz)
            + ay * bz + by * az
            + ay * cz + cy * az
            + by * cz + cy * bz
        )

    if total_vol < 0.0:
        # Handle inverted face winding consistently while preserving positive solid volume
        total_vol = -total_vol
        m1x, m1y, m1z = -m1x, -m1y, -m1z
        cxx, cyy, czz = -cxx, -cyy, -czz
        cxy, cxz, cyz = -cxy, -cxz, -cyz

    if not (math.isfinite(total_vol) and total_vol > _VOLUME_EPS):
        raise ImportMassError(
            f"convex hull shape {shape.id!r} has non-positive or non-finite volume ({total_vol!r} m^3)"
        )

    # Centroid in shifted coordinates
    sx = m1x / total_vol
    sy = m1y / total_vol
    sz = m1z / total_vol

    # Shift covariance to centroid: C_com = C_origin - V * (s outer s)
    cxx_c = cxx - total_vol * sx * sx
    cyy_c = cyy - total_vol * sy * sy
    czz_c = czz - total_vol * sz * sz
    cxy_c = cxy - total_vol * sx * sy
    cxz_c = cxz - total_vol * sx * sz
    cyz_c = cyz - total_vol * sy * sz

    # Inertia tensor about centroid: I = rho * (tr(C_com) I_3 - C_com)
    ixx = density_kg_m3 * (cyy_c + czz_c)
    iyy = density_kg_m3 * (cxx_c + czz_c)
    izz = density_kg_m3 * (cxx_c + cyy_c)
    ixy = -density_kg_m3 * cxy_c
    ixz = -density_kg_m3 * cxz_c
    iyz = -density_kg_m3 * cyz_c

    centroid = (ox + sx, oy + sy, oz + sz)
    return total_vol, centroid, (ixx, iyy, izz, ixy, ixz, iyz)


def _principal_moments(inertia: tuple[float, float, float, float, float, float]) -> tuple[float, float, float]:
    """Eigenvalues of the symmetric 3x3 inertia matrix via cyclic Jacobi, sorted ascending."""
    a = [
        [inertia[0], inertia[3], inertia[4]],
        [inertia[3], inertia[1], inertia[5]],
        [inertia[4], inertia[5], inertia[2]],
    ]
    for _ in range(60):
        off = abs(a[0][1]) + abs(a[0][2]) + abs(a[1][2])
        if off <= 1e-15 * (abs(a[0][0]) + abs(a[1][1]) + abs(a[2][2])) or off == 0.0:
            break
        for p, q in ((0, 1), (0, 2), (1, 2)):
            if a[p][q] == 0.0:
                continue
            theta = (a[q][q] - a[p][p]) / (2.0 * a[p][q])
            t = math.copysign(1.0, theta) / (abs(theta) + math.sqrt(theta * theta + 1.0))
            c = 1.0 / math.sqrt(t * t + 1.0)
            s = t * c
            for k in range(3):
                akp, akq = a[k][p], a[k][q]
                a[k][p], a[k][q] = c * akp - s * akq, s * akp + c * akq
            for k in range(3):
                apk, aqk = a[p][k], a[q][k]
                a[p][k], a[q][k] = c * apk - s * aqk, s * apk + c * aqk
    vals = sorted(a[k][k] for k in range(3))
    return (float(vals[0]), float(vals[1]), float(vals[2]))


def _check_positive_definite_inertia(
    mass: float,
    inertia: tuple[float, float, float, float, float, float],
) -> tuple[float, float, float]:
    """Verify positive finite mass, strictly positive principal moments (positive-definite), and triangle inequality."""
    if not (math.isfinite(mass) and mass > 0.0) or not all(math.isfinite(x) for x in inertia):
        raise ImportMassError("computed mass or inertia tensor contains non-finite or non-positive values")
    lo, mid, hi = _principal_moments(inertia)
    if not (lo > 0.0 and mid > 0.0 and hi > 0.0):
        raise ImportMassError(
            f"computed inertia tensor is not positive-definite (principal moments {lo:.6g}, {mid:.6g}, {hi:.6g} kg*m^2)"
        )
    slack = _PHYSICAL_REL_TOL * (lo + mid + hi)
    if lo + mid < hi - slack:
        raise ImportMassError(
            f"computed inertia tensor violates the triangle inequality "
            f"(principal moments {lo:.6g}, {mid:.6g}, {hi:.6g} kg*m^2)"
        )
    return (lo, mid, hi)


def _compute_proxy_inertial_properties(
    shapes: Sequence[ProxyShape],
    density_kg_m3: float,
) -> tuple[
    float,
    tuple[float, float, float],
    tuple[float, float, float, float, float, float],
    tuple[ProxyShapeInertia, ...],
]:
    """Compute exact total proxy volume, centre of mass, inertia tensor, and per-shape contributions."""
    if not shapes:
        raise ImportMassError("collision proxy has no shapes; cannot compute mass or inertia")

    per_shape: list[ProxyShapeInertia] = []
    total_vol = 0.0
    total_mass = 0.0
    weighted_com = [0.0, 0.0, 0.0]

    for shape in shapes:
        if isinstance(shape, BoxProxyShape):
            sx, sy, sz = shape.size
            vol = sx * sy * sz
            if not (math.isfinite(vol) and vol > _VOLUME_EPS):
                raise ImportMassError(f"box proxy shape {shape.id!r} has non-positive volume ({vol!r} m^3)")
            mass = density_kg_m3 * vol
            centroid = shape.center
            local_i = _box_inertia_about_center(shape, mass)
        elif isinstance(shape, ConvexHullProxyShape):
            vol, centroid, local_i = _convex_hull_exact_moments(shape, density_kg_m3)
            mass = density_kg_m3 * vol
        else:
            raise ImportMassError(f"unsupported collision proxy shape type: {type(shape).__name__}")

        total_vol += vol
        total_mass += mass
        weighted_com[0] += mass * centroid[0]
        weighted_com[1] += mass * centroid[1]
        weighted_com[2] += mass * centroid[2]
        per_shape.append(
            ProxyShapeInertia(
                shape_id=shape.id,
                kind=shape.kind.value,
                volume_m3=vol,
                mass_kg=mass,
                centroid_m=centroid,
                inertia_about_centroid_kg_m2=local_i,
            )
        )

    if not (math.isfinite(total_vol) and total_vol > _VOLUME_EPS):
        raise ImportMassError(f"total collision proxy volume must be > 0 m^3, got {total_vol!r}")
    if not (math.isfinite(total_mass) and total_mass > 0.0):
        raise ImportMassError(f"total computed mass must be > 0 kg, got {total_mass!r}")

    com = (
        weighted_com[0] / total_mass,
        weighted_com[1] / total_mass,
        weighted_com[2] / total_mass,
    )

    ixx = iyy = izz = ixy = ixz = iyz = 0.0
    for item in per_shape:
        li = item.inertia_about_centroid_kg_m2
        m = item.mass_kg
        dx = item.centroid_m[0] - com[0]
        dy = item.centroid_m[1] - com[1]
        dz = item.centroid_m[2] - com[2]
        ixx += li[0] + m * (dy * dy + dz * dz)
        iyy += li[1] + m * (dx * dx + dz * dz)
        izz += li[2] + m * (dx * dx + dy * dy)
        ixy += li[3] - m * dx * dy
        ixz += li[4] - m * dx * dz
        iyz += li[5] - m * dy * dz

    return total_vol, com, (ixx, iyy, izz, ixy, ixz, iyz), tuple(per_shape)


def _proxy_total_volume(shapes: Sequence[ProxyShape]) -> float:
    """Exact total solid volume [m^3] of the collision proxy shapes (unit-density integration)."""
    total_vol = 0.0
    for shape in shapes:
        if isinstance(shape, BoxProxyShape):
            sx, sy, sz = shape.size
            vol = sx * sy * sz
            if not (math.isfinite(vol) and vol > _VOLUME_EPS):
                raise ImportMassError(f"box proxy shape {shape.id!r} has non-positive volume ({vol!r} m^3)")
            total_vol += vol
        elif isinstance(shape, ConvexHullProxyShape):
            vol, _, _ = _convex_hull_exact_moments(shape, 1.0)
            total_vol += vol
        else:
            raise ImportMassError(f"unsupported collision proxy shape type: {type(shape).__name__}")
    if not (math.isfinite(total_vol) and total_vol > _VOLUME_EPS):
        raise ImportMassError(f"total collision proxy volume must be > 0 m^3, got {total_vol!r}")
    return total_vol


def _resolve_material_density(
    spec: MaterialDensityInput,
) -> tuple[Density, str | None, str | None, Badge]:
    """Resolve `MaterialDensityInput` into `(Density, material_id, material_name, density_badge)`."""
    if spec.material_id is not None:
        catalog = load_material_catalog()
        try:
            entry = catalog.get(spec.material_id.strip())
        except KeyError:
            known = ", ".join(e.material.id for e in catalog.entries)
            raise ImportMassError(
                f"unknown catalog material_id {spec.material_id!r}; known catalog materials: {known}"
            ) from None
        mat = entry.material
        return mat.density, mat.id, mat.name, mat.density.badge

    if spec.material is not None:
        mat = spec.material
        if mat.density.badge not in _ALLOWED_DENSITY_BADGES:
            raise ImportMassError(
                f"material {mat.id!r} density badge must be cite/estimate/declared, got {mat.density.badge.value!r}"
            )
        return mat.density, mat.id, mat.name, mat.density.badge

    assert spec.density is not None
    d = spec.density
    dens = (
        d
        if isinstance(d, Density)
        else Density(value=d.value, unit=Unit.KG_PER_M3, badge=d.badge, source=d.source)
    )
    return dens, None, None, dens.badge


def _validate_proxy(proxy: ImportedCollisionProxy) -> None:
    if not isinstance(proxy, ImportedCollisionProxy):
        raise ImportMassError(
            "proxy must be an ImportedCollisionProxy from kinetra_engine.parts.import_proxy "
            "(mass cannot be declared directly from a raw visual mesh without a collision proxy)"
        )
    if proxy.is_visual_mesh_used:
        raise ImportMassError(
            "collision proxy flags is_visual_mesh_used=True; visual meshes are never permitted for collision or inertia"
        )
    if not proxy.shapes:
        raise ImportMassError("collision proxy contains no shapes")


def _format_disclosure_ko(
    *,
    mode: MassDeclarationMode,
    proxy: ImportedCollisionProxy,
    mass_kg: float,
    density: Density,
    material_name: str | None,
) -> str:
    proxy_mode_ko = {
        ProxyMode.BOUNDING_BOX: "경계 상자",
        ProxyMode.CONVEX_HULL: "볼록 껍질",
        ProxyMode.MULTI_HULL: f"다중 볼록 분해({proxy.shape_count}개)",
    }[proxy.mode]
    if mode is MassDeclarationMode.DIRECT_MASS:
        return (
            f"사용자 선언 질량 {mass_kg:.4g} kg — 시각 메시 추론 미사용; "
            f"관성 텐서는 충돌 프록시({proxy_mode_ko}) 균일 밀도 가정으로 계산"
        )
    mat_desc = material_name if material_name else "선언 밀도"
    dens_badge_ko = BADGE_LABEL_KO[density.badge]
    if proxy.metrics.mesh_volume_reliable:
        sign = "+" if proxy.metrics.volume_error_percent >= 0.0 else ""
        vol_note = f"프록시 부피 오차 {sign}{proxy.metrics.volume_error_percent:.1f}%"
    else:
        vol_note = "원본 메시 비다양체/열림(프록시 부피 기준)"
    return (
        f"사용자 선언 질량 {mass_kg:.4g} kg ({mat_desc} {density.value:.4g} kg/m^3 [{dens_badge_ko}] × "
        f"충돌 프록시({proxy_mode_ko}) 부피, {vol_note}) — 균일 충실체 근사, 시각 메시 추론 미사용"
    )


def _declaration_content_hash(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()


# --- Public API --------------------------------------------------------------------------------------------------


def declare_import_mass(
    proxy: ImportedCollisionProxy,
    *,
    direct_mass: DirectMassInput | Quantity | None = None,
    mass_kg: float | None = None,
    material_density: MaterialDensityInput | None = None,
    material_id: str | None = None,
    material: Material | None = None,
    density: Density | Quantity | None = None,
    declared_by: str | None = None,
    declared_at: datetime | None = None,
    source_ref: str | None = None,
    assumption_key: str | None = None,
) -> ImportedPartMassDeclaration:
    """Explicitly declare mass, material/density provenance, and proxy inertia for an imported GLB part (L-02c).

    Never infers mass silently from visual mesh geometry. Exactly one declaration path must be provided:

    Path A — **Direct user-declared mass (`MassDeclarationMode.DIRECT_MASS`)**:
      - Pass `direct_mass=DirectMassInput(mass=Quantity(..., unit=Unit.KG, badge=Badge.DECLARED, source=...))`
        or `direct_mass=Quantity(..., unit=Unit.KG, badge=Badge.DECLARED, source=...)`, OR
      - Pass `mass_kg=<positive float>` together with explicit `declared_by=<non-empty user identifier>`
        (bare `mass_kg` without `declared_by` is rejected so unbadged/unattributed mass cannot slip through).

    Path B — **Material / density × collision proxy volume (`MassDeclarationMode.MATERIAL_DENSITY`)**:
      - Pass `material_density=MaterialDensityInput(...)`, OR
      - Pass one of `material_id` (catalog ID from `load_material_catalog()`), `material` (`Material`),
        or `density` (`Density` / `Quantity` with unit `kg/m^3` and badge `cite`/`estimate`/`declared`).
        In this path the resulting declared mass carries `Badge.DECLARED` (the user chose this material/density
        assumption for an unknown imported object) while preserving `density_input_badge` (`Badge.CITE` /
        `Badge.ESTIMATE` / `Badge.DECLARED`) and explicit proxy-volume approximation disclosures.

    Returns an `ImportedPartMassDeclaration` with exact positive-definite inertia tensor computed from `proxy`,
    V5 badges, Korean/English approximation disclosures, MuJoCo `<inertial>` XML helper, and `to_assumption()`
    for the verdict assumption table.
    """
    _validate_proxy(proxy)

    has_direct = direct_mass is not None or mass_kg is not None
    has_material = any(x is not None for x in (material_density, material_id, material, density))

    if not has_direct and not has_material:
        raise ImportMassError(
            "imported part mass is unknown and cannot be inferred silently from visual mesh: "
            "provide either direct_mass (or mass_kg + declared_by) OR material_density / material_id / material / density"
        )
    if has_direct and has_material:
        raise ImportMassError(
            "provide either direct mass OR material/density declaration, not both at once"
        )

    proxy_vol = _proxy_total_volume(proxy.shapes)
    key = (
        _validate_assumption_key(assumption_key)
        if assumption_key is not None
        else _sanitize_assumption_key(proxy.asset_name)
    )
    sim_source = Source(
        ref=_COMPUTED_BY,
        locator=f"asset {proxy.asset_name} (proxy {proxy.mode.value}, {proxy.shape_count} shape(s))",
    )

    assumptions: list[str] = [_VISUAL_MESH_GUARD_NOTE]
    if proxy.shape_count > 1:
        assumptions.append(
            f"Multi-hull collision proxy ({proxy.shape_count} convex hulls): total proxy volume and inertia sum "
            "each hull independently (assuming non-overlapping BSP partition; any hull overlap would double-count)."
        )

    if has_direct:
        if direct_mass is not None and mass_kg is not None:
            raise ImportMassError("pass either direct_mass or mass_kg, not both")

        if isinstance(direct_mass, DirectMassInput):
            declared_mass_q = direct_mass.mass
        elif isinstance(direct_mass, Quantity):
            declared_mass_q = DirectMassInput(mass=direct_mass).mass
        elif direct_mass is not None:
            raise ImportMassError(
                "direct_mass must be a DirectMassInput or badged Quantity (bare unbadged numbers are rejected)"
            )
        else:
            assert mass_kg is not None
            if declared_by is None or not isinstance(declared_by, str) or not declared_by.strip():
                raise ImportMassError(
                    "mass_kg requires explicit declared_by attribution so the declaration carries V5 Badge.DECLARED provenance"
                )
            ref = (
                source_ref.strip()
                if source_ref is not None and source_ref.strip()
                else f"User-declared direct mass for imported GLB asset '{proxy.asset_name}' ({float(mass_kg):.6g} kg)"
            )
            declared_mass_q = _make_declared_mass_quantity(
                mass_kg,
                ref=ref,
                declared_by=declared_by.strip(),
                declared_at=declared_at,
                locator=f"asset {proxy.asset_name}",
            )

        mode = MassDeclarationMode.DIRECT_MASS
        rho = declared_mass_q.value / proxy_vol
        eff_ref = (
            f"effective density = user-declared mass ({declared_mass_q.value!r} kg; {declared_mass_q.source.ref}) / "
            f"collision proxy volume ({proxy_vol!r} m^3, mode={proxy.mode.value}) of imported asset '{proxy.asset_name}': "
            "uniform-density assumption for inertia only, not a material"
        )
        effective_density = Density(
            value=rho,
            unit=Unit.KG_PER_M3,
            badge=Badge.DECLARED,
            source=Source(
                ref=eff_ref[:500],
                locator=declared_mass_q.source.locator,
                declared_by=declared_mass_q.source.declared_by,
                declared_at=declared_mass_q.source.declared_at,
            ),
        )
        material_id_out: str | None = None
        material_name_out: str | None = None
        density_input_badge = Badge.DECLARED
        assumptions.append(
            f"Mass ({declared_mass_q.value:.6g} kg) is directly user-declared (Badge.DECLARED) and spread uniformly "
            f"over the {proxy.mode.value} collision proxy volume ({proxy_vol:.6g} m^3; effective density {rho:.6g} kg/m^3) "
            "to compute centre of mass and inertia. Real imported objects may be hollow or have non-uniform mass distribution."
        )
    else:
        if material_density is not None:
            if any(x is not None for x in (material_id, material, density)):
                raise ImportMassError(
                    "pass either material_density or individual material_id/material/density arguments, not both"
                )
            if not isinstance(material_density, MaterialDensityInput):
                raise ImportMassError("material_density must be a MaterialDensityInput instance")
            mat_spec = material_density
        else:
            mat_spec = MaterialDensityInput(
                material_id=material_id,
                material=material,
                density=density,
                declared_by=declared_by,
                declared_at=declared_at,
                note=source_ref,
            )

        effective_density, material_id_out, material_name_out, density_input_badge = _resolve_material_density(mat_spec)
        mode = MassDeclarationMode.MATERIAL_DENSITY
        rho = effective_density.value
        computed_mass = rho * proxy_vol
        if not (math.isfinite(computed_mass) and computed_mass > 0.0):
            raise ImportMassError(
                f"density ({rho!r} kg/m^3) x proxy volume ({proxy_vol!r} m^3) produced invalid mass {computed_mass!r}"
            )

        author = (
            mat_spec.declared_by
            or declared_by
            or (effective_density.source.declared_by if effective_density.badge is Badge.DECLARED else None)
            or (proxy.asset_provenance.author if proxy.asset_provenance is not None else "studio_user")
        )
        decl_at = mat_spec.declared_at or declared_at
        mat_desc = (
            f"catalog material '{material_id_out}' ({material_name_out})"
            if material_id_out is not None
            else "explicitly badged density"
        )
        extra_note = f"; {mat_spec.note.strip()}" if mat_spec.note and mat_spec.note.strip() else ""
        mass_ref = (
            f"User-declared mass via {mat_desc} density ({rho:.6g} kg/m^3, badge={density_input_badge.value}) x "
            f"collision proxy volume ({proxy_vol:.6g} m^3, mode={proxy.mode.value}) for imported asset "
            f"'{proxy.asset_name}'{extra_note}"
        )
        declared_mass_q = _make_declared_mass_quantity(
            computed_mass,
            ref=mass_ref,
            declared_by=author,
            declared_at=decl_at,
            locator=f"asset {proxy.asset_name} ({proxy.mode.value})",
        )
        assumptions.append(
            f"Mass ({computed_mass:.6g} kg) is declared as {mat_desc} density ({rho:.6g} kg/m^3, "
            f"badge={density_input_badge.value}) x {proxy.mode.value} collision proxy volume ({proxy_vol:.6g} m^3), "
            "assuming a solid homogeneous body filling the collision proxy."
        )
        if proxy.metrics.mesh_volume_reliable:
            assumptions.append(
                f"Collision proxy volume approximation disclosure: proxy volume differs from closed visual mesh "
                f"volume ({proxy.metrics.mesh_volume_m3.value:.6g} m^3) by {proxy.metrics.volume_error_percent:+.2f}% "
                f"(max surface Hausdorff error {proxy.metrics.hausdorff_distance_m.value * 1e3:.2f} mm)."
            )
        else:
            assumptions.append(
                "Collision proxy volume approximation disclosure: source visual mesh is open/non-manifold so "
                "mesh volume is unreliable; mass is derived strictly from the closed collision proxy solid volume."
            )

    total_vol, com, inertia_6, contributions = _compute_proxy_inertial_properties(proxy.shapes, rho)
    principal = _check_positive_definite_inertia(declared_mass_q.value, inertia_6)

    order = list(Badge)
    input_badges = tuple(
        sorted(
            {
                declared_mass_q.badge,
                density_input_badge,
                proxy.mode_provenance.badge,
            },
            key=order.index,
        )
    )

    disclosure_ko = _format_disclosure_ko(
        mode=mode,
        proxy=proxy,
        mass_kg=declared_mass_q.value,
        density=effective_density,
        material_name=material_name_out,
    )

    vol_scalar = DerivedScalar(value=total_vol, unit=Unit.M3, badge=Badge.SIM, source=sim_source)
    com_vec = DerivedVector(x=com[0], y=com[1], z=com[2], unit=Unit.M, badge=Badge.SIM, source=sim_source)
    inert_tensor = DerivedInertia(
        ixx=inertia_6[0],
        iyy=inertia_6[1],
        izz=inertia_6[2],
        ixy=inertia_6[3],
        ixz=inertia_6[4],
        iyz=inertia_6[5],
        unit=Unit.KG_M2,
        badge=Badge.SIM,
        source=sim_source,
    )

    hash_payload = {
        "schema_version": IMPORT_MASS_SCHEMA_VERSION,
        "asset_name": proxy.asset_name,
        "assumption_key": key,
        "mode": mode.value,
        "source_mesh_sha256": proxy.source_mesh_sha256,
        "proxy_sha256": proxy.proxy_sha256,
        "declared_mass_kg": declared_mass_q.value,
        "mass_badge": declared_mass_q.badge.value,
        "density_kg_m3": effective_density.value,
        "density_input_badge": density_input_badge.value,
        "material_id": material_id_out,
        "com_m": list(com),
        "inertia_kg_m2": list(inertia_6),
    }
    decl_sha = _declaration_content_hash(hash_payload)

    return ImportedPartMassDeclaration(
        asset_name=proxy.asset_name,
        assumption_key=key,
        mode=mode,
        source_mesh_sha256=proxy.source_mesh_sha256,
        proxy_sha256=proxy.proxy_sha256,
        declaration_sha256=decl_sha,
        proxy_mode=proxy.mode,
        proxy_volume_m3=vol_scalar,
        declared_mass=declared_mass_q,
        mass_badge=Badge.DECLARED,
        effective_density=effective_density,
        material_id=material_id_out,
        material_name=material_name_out,
        density_input_badge=density_input_badge,
        center_of_mass=com_vec,
        inertia=inert_tensor,
        principal_moments_kg_m2=principal,
        shape_contributions=contributions,
        input_badges=input_badges,
        disclosure_label_ko=disclosure_ko,
        assumptions=tuple(assumptions),
        is_inferred_from_visual_mesh=False,
        coordinate_frame=proxy.coordinate_frame,
    )


def attach_to_assumption_table(
    table: AssumptionTable,
    declarations: ImportedPartMassDeclaration | Sequence[ImportedPartMassDeclaration],
    *,
    include_density_row: bool = False,
    replace_existing: bool = True,
) -> AssumptionTable:
    """Insert declared imported-part mass assumption(s) into a `kinetra_core.AssumptionTable`.

    Preserves unrelated rows. When `replace_existing=True` (default), updates any row with the same key in place;
    when `replace_existing=False`, raises `ImportMassError` on duplicate key.
    """
    if not isinstance(table, AssumptionTable):
        raise ImportMassError("table must be a kinetra_core.AssumptionTable")
    items: tuple[ImportedPartMassDeclaration, ...] = (
        (declarations,)
        if isinstance(declarations, ImportedPartMassDeclaration)
        else tuple(declarations)
    )
    new_rows: list[Assumption] = []
    for decl in items:
        if not isinstance(decl, ImportedPartMassDeclaration):
            raise ImportMassError("each item must be an ImportedPartMassDeclaration")
        new_rows.extend(decl.to_assumptions(include_density_row=include_density_row))

    existing_by_key = {a.key: a for a in table.assumptions}
    incoming_by_key: dict[str, Assumption] = {}
    for row in new_rows:
        if row.key in incoming_by_key:
            raise ImportMassError(f"duplicate assumption key {row.key!r} among imported mass declarations")
        if not replace_existing and row.key in existing_by_key:
            raise ImportMassError(f"assumption key {row.key!r} already exists in AssumptionTable")
        incoming_by_key[row.key] = row

    merged: list[Assumption] = []
    seen: set[str] = set()
    for row in table.assumptions:
        if row.key in incoming_by_key:
            merged.append(incoming_by_key[row.key])
            seen.add(row.key)
        else:
            merged.append(row)
    for row in new_rows:
        if row.key not in seen:
            merged.append(row)
            seen.add(row.key)

    return AssumptionTable(assumptions=tuple(merged))


__all__ = [
    "ASSUMPTION_LABEL_PREFIX_KO",
    "DirectMassInput",
    "GENERATOR",
    "IMPORT_MASS_SCHEMA_VERSION",
    "ImportMassError",
    "ImportedPartMassDeclaration",
    "MassDeclarationMode",
    "MaterialDensityInput",
    "ProxyShapeInertia",
    "attach_to_assumption_table",
    "declare_import_mass",
]
