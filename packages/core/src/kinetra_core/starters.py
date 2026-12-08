"""Ready-to-run starter projects for S1 (`L-03`, issue #186).

The three canonical starter projects live as JSON files in `data/starters/`:

- `four-wheel-car.json` — rear-driven 4-wheel car with ramp terrain prop (default planet: `earth`)
- `rocket-car.json` — 4-wheel thruster-propelled rocket car (default planet: `mars`)
- `floating-boat.json` — buoyant composite hull with stern thruster for Earth water / planetary preview
  (default planet: `earth`)

Each file is a self-contained `StarterProjectBundle` carrying:
- Starter metadata (`starter_id`, `name`, `summary`, `default_planet`, `supported_planets`, V5 provenance)
- A canonical `Project` (`design`, `world`, `assumptions`) whose every physical value carries a V5
  `Badge` + `Source` and passes `Project` schema validation, `check_world_references`, and `check_placement`
- Deterministic replay bindings (`ReplayBinding`: `project_hash`, `definitions`, `default_seed`,
  `default_duration_s`, `default_timestep_s`, and per-planet `planet_project_hashes` across Earth/Mars/Moon)

Planet constants (gravity, atmosphere density, ground friction) and reference liquid constants are NEVER
hardcoded here or in the starter project documents; callers read them exclusively through `load_body`
and `load_liquid`.

Loading a starter project never produces a feasibility verdict (V1): `is_verdict` is always `False`.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from functools import cache
from importlib import resources
from importlib.resources.abc import Traversable
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .bodies import BODY_IDS, check_world_references, load_bodies
from .canonical import canonical_order, definition_hash, project_hash
from .conventions import ID_PATTERN
from .project import Project
from .projectfile import DefinitionHash
from .provenance import Badge, Provenance
from .validator import check_placement

STARTER_IDS: tuple[str, ...] = ("four-wheel-car", "rocket-car", "floating-boat")
"""The three canonical S1 starter project IDs (`L-03`, issue #186), in catalog order."""

STARTERS_DIR = Path(__file__).resolve().parents[4] / "data" / "starters"
"""`data/starters` of a source checkout (`packages/core/src/kinetra_core/starters.py` is four levels under root)."""

STARTERS_PACKAGED_DIR = "starters_data"
"""Optional package-data directory when distributed in a wheel (`kinetra_core/starters_data/`)."""

STARTER_SCHEMA_VERSION = "kinetra-starter/1"
"""Schema version identifier for canonical starter JSON bundles in `data/starters/`."""

_Sha256 = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_PositiveFloat = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]

_ALLOWED_STARTER_BADGES = frozenset({Badge.CITE, Badge.DEFAULT, Badge.DECLARED, Badge.ESTIMATE})


class ReplayBinding(BaseModel):
    """Deterministic replay contract bound to a starter project.

    Pins the canonical `project_hash`, every embedded material/part `DefinitionHash`, default replay
    parameters (`default_seed`, `default_duration_s`, `default_timestep_s`), and the canonical
    `project_hash` for each supported planet (`earth`, `mars`, `moon`) so re-opening or re-running a
    starter on any planet is verifiable without trusting wall-clock or file-order artifacts.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    project_hash: _Sha256
    definitions: tuple[DefinitionHash, ...]
    planet_project_hashes: dict[str, _Sha256]
    default_seed: _NonNegativeInt = 0
    default_duration_s: _PositiveFloat = 1.0
    default_timestep_s: _PositiveFloat = 0.002

    @model_validator(mode="after")
    def _unique_definition_keys(self) -> "ReplayBinding":
        keys = [(d.kind, d.id) for d in self.definitions]
        if len(set(keys)) != len(keys):
            raise ValueError("duplicate (kind, id) in replay.definitions")
        return self


class StarterProjectBundle(Provenance):
    """Validated canonical starter project bundle stored in `data/starters/<starter_id>.json`."""

    schema_version: Literal["kinetra-starter/1"] = STARTER_SCHEMA_VERSION
    starter_id: str = Field(pattern=ID_PATTERN)
    name: str = Field(min_length=1, max_length=100)
    summary: str = Field(min_length=1, max_length=500)
    default_planet: str = Field(pattern=ID_PATTERN)
    supported_planets: tuple[Annotated[str, Field(pattern=ID_PATTERN)], ...] = BODY_IDS
    is_verdict: Literal[False] = False
    project: Project
    replay: ReplayBinding

    @model_validator(mode="after")
    def _validate_starter_integrity(self) -> "StarterProjectBundle":
        if self.badge not in _ALLOWED_STARTER_BADGES:
            raise ValueError(
                f"starter provenance badge must be cite, default, declared, or estimate, not {self.badge.value!r}"
            )
        if not self.name.strip() or not self.summary.strip():
            raise ValueError("starter name and summary must not be blank")
        if len(set(self.supported_planets)) != len(self.supported_planets):
            raise ValueError("duplicate planet id in supported_planets")
        if set(self.supported_planets) != set(BODY_IDS):
            raise ValueError(
                f"supported_planets must cover all three planets {BODY_IDS}, got {self.supported_planets}"
            )
        if self.default_planet not in self.supported_planets:
            raise ValueError(
                f"default_planet {self.default_planet!r} must be in supported_planets {self.supported_planets}"
            )
        if self.project.world.planet != self.default_planet:
            raise ValueError(
                f"project.world.planet {self.project.world.planet!r} must match default_planet {self.default_planet!r}"
            )

        # Verify world planet & prop material references against data/bodies
        check_world_references(
            self.project.world,
            planets=load_bodies(),
            materials=(m.id for m in self.project.design.materials),
        )

        # Verify clean geometry placement (no overlap, floating, or invalid snap)
        findings = check_placement(self.project)
        if findings:
            summary = "; ".join(f"{f.code.value}: {f.message}" for f in findings)
            raise ValueError(f"starter {self.starter_id!r} failed placement check: {summary}")

        # Verify deterministic replay bindings match canonical project and definition hashes
        expected_hash = project_hash(self.project)
        if self.replay.project_hash != expected_hash:
            raise ValueError(
                f"starter {self.starter_id!r} replay.project_hash mismatch: "
                f"stored {self.replay.project_hash}, computed {expected_hash}"
            )

        expected_defs = compute_definition_hashes(self.project)
        if self.replay.definitions != expected_defs:
            raise ValueError(
                f"starter {self.starter_id!r} replay.definitions mismatch with embedded materials/parts"
            )

        expected_planet_hashes = compute_planet_project_hashes(self.project, planets=self.supported_planets)
        if self.replay.planet_project_hashes != expected_planet_hashes:
            raise ValueError(
                f"starter {self.starter_id!r} replay.planet_project_hashes mismatch with canonical planet hashes"
            )

        return self


def compute_definition_hashes(project: Project) -> tuple[DefinitionHash, ...]:
    """Compute canonical `DefinitionHash` tuples for every material and part in `project`."""
    design = canonical_order(project).design
    return (
        *(DefinitionHash(kind="material", id=m.id, hash=definition_hash(m)) for m in design.materials),
        *(DefinitionHash(kind="part", id=p.id, hash=definition_hash(p)) for p in design.parts),
    )


def project_for_planet(project: Project, planet: str) -> Project:
    """Return a validated `Project` identical to `project` except targeting `planet` (`earth`, `mars`, `moon`).

    Never mutates the original project and validates `planet` against `data/bodies`.
    """
    bodies = load_bodies()
    if planet not in bodies:
        raise KeyError(f"unknown planet {planet!r}; known: {', '.join(BODY_IDS)}")
    if project.world.planet == planet:
        return project
    updated_world = project.world.model_copy(update={"planet": planet})
    return Project.model_validate(
        {
            "design": project.design.model_dump(mode="json"),
            "world": updated_world.model_dump(mode="json"),
            "assumptions": project.assumptions.model_dump(mode="json"),
        }
    )


def compute_planet_project_hashes(
    project: Project,
    *,
    planets: tuple[str, ...] = BODY_IDS,
) -> dict[str, str]:
    """Compute the canonical `project_hash` of `project` on each planet in `planets`."""
    return {planet: project_hash(project_for_planet(project, planet)) for planet in planets}


def build_replay_binding(
    project: Project,
    *,
    default_seed: int = 0,
    default_duration_s: float = 1.0,
    default_timestep_s: float = 0.002,
    planets: tuple[str, ...] = BODY_IDS,
) -> ReplayBinding:
    """Construct a verified `ReplayBinding` for `project` across `planets`."""
    ordered = canonical_order(project)
    return ReplayBinding(
        project_hash=project_hash(ordered),
        definitions=compute_definition_hashes(ordered),
        planet_project_hashes=compute_planet_project_hashes(ordered, planets=planets),
        default_seed=default_seed,
        default_duration_s=default_duration_s,
        default_timestep_s=default_timestep_s,
    )


def iter_provenance_nodes(node: Any, path: str = "") -> list[tuple[str, dict[str, Any]]]:
    """Collect every V5 provenance dict (`badge` + `source`) in a serialized JSON tree."""
    found: list[tuple[str, dict[str, Any]]] = []
    if isinstance(node, dict):
        if "badge" in node and "source" in node:
            found.append((path or "/", node))
        for key, value in node.items():
            found.extend(iter_provenance_nodes(value, f"{path}/{key}"))
    elif isinstance(node, list):
        for idx, value in enumerate(node):
            found.extend(iter_provenance_nodes(value, f"{path}/{idx}"))
    return found


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"duplicate JSON key {key!r}")
        out[key] = value
    return out


def _no_non_finite(name: str) -> Any:
    raise ValueError(f"{name} is not a valid JSON number")


def _read_starter(path: Path | Traversable) -> StarterProjectBundle:
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise FileNotFoundError(f"starter project file not found: {path}") from None
    raw = json.loads(text, object_pairs_hook=_no_duplicate_keys, parse_constant=_no_non_finite)
    bundle = StarterProjectBundle.model_validate(raw)
    expected_filename = f"{bundle.starter_id}.json"
    if path.name != expected_filename:
        raise ValueError(
            f"{path.name}: starter_id {bundle.starter_id!r} must match file name {expected_filename!r}"
        )
    return bundle


@cache
def _load_default_starter(starter_id: str) -> StarterProjectBundle:
    if STARTERS_DIR.is_dir():
        return _read_starter(STARTERS_DIR / f"{starter_id}.json")
    return _read_starter(resources.files(__package__).joinpath(STARTERS_PACKAGED_DIR, f"{starter_id}.json"))


def list_starter_ids() -> tuple[str, ...]:
    """Return the canonical tuple of starter project IDs."""
    return STARTER_IDS


def load_starter(starter_id: str, *, directory: Path | None = None) -> StarterProjectBundle:
    """Load and validate `<directory>/<starter_id>.json` (default: `data/starters/`)."""
    if directory is None:
        if starter_id not in STARTER_IDS:
            raise KeyError(f"unknown starter {starter_id!r}; known: {', '.join(STARTER_IDS)}")
        return _load_default_starter(starter_id)
    return _read_starter(directory / f"{starter_id}.json")


def load_starters(*, directory: Path | None = None) -> Mapping[str, StarterProjectBundle]:
    """Load all three canonical starter project bundles keyed by `starter_id`."""
    return {sid: load_starter(sid, directory=directory) for sid in STARTER_IDS}


def load_starter_project(
    starter_id: str,
    *,
    planet: str | None = None,
    directory: Path | None = None,
) -> Project:
    """Load starter `starter_id` as a ready-to-run `Project`, optionally retargeted to `planet`.

    When `planet` is `None`, returns the starter's `default_planet` project.
    When `planet` is specified (`earth`, `mars`, or `moon`), returns a validated `Project` on that planet
    whose canonical hash equals `bundle.replay.planet_project_hashes[planet]`.
    """
    bundle = load_starter(starter_id, directory=directory)
    if planet is None:
        return bundle.project
    return project_for_planet(bundle.project, planet)


__all__ = [
    "ReplayBinding",
    "STARTERS_DIR",
    "STARTERS_PACKAGED_DIR",
    "STARTER_IDS",
    "STARTER_SCHEMA_VERSION",
    "StarterProjectBundle",
    "build_replay_binding",
    "compute_definition_hashes",
    "compute_planet_project_hashes",
    "iter_provenance_nodes",
    "list_starter_ids",
    "load_starter",
    "load_starter_project",
    "load_starters",
    "project_for_planet",
]
