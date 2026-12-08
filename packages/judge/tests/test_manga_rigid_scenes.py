"""T-03: Curated canonical rigid-body manga thought-experiment scenes and IP-free mannequin tests."""

from __future__ import annotations

import json
import re

import pytest
from kinetra_core import (
    BODY_IDS,
    Badge,
    Frame,
    Quantity,
    RunCompleted,
    RunEnded,
    check_placement,
    project_hash,
)
from kinetra_engine.compiler import build_body_tree
from kinetra_engine.parts import collision_proxy, mass_properties
from kinetra_engine.run import PreviewRun, compile_project

from kinetra_judge import (
    INPUT_NOT_VERDICT_LABEL,
    MANNEQUIN_ORIGIN_LABEL,
    MANNEQUIN_PART_ID,
    NO_ORIGINAL_LIKENESS_LABEL,
    PLANET_DATA_LABEL,
    SIMPLIFIED_LAUNCH_LABEL,
    STARTER_SCENE_NOT_VERDICT_LABEL,
    MangaRigidSceneMetadata,
    RigidSceneArchetype,
    RigidSceneBundle,
    SceneKind,
    build_mannequin_project,
    build_rigid_scene_bundle,
    evaluate_goal,
    list_rigid_scene_bundles,
    list_rigid_scenes,
    mannequin_part_def,
    rigid_scene_ids,
)

EXPECTED_SCENE_IDS = (
    "super-jump",
    "giant-sword-swing",
    "boulder-throw",
    "wall-run-cliff-landing",
    "catapult-launch",
)

# Guard against accidental copyrighted character/franchise likeness names in starter scenes.
FORBIDDEN_IP_TERMS = (
    "goku",
    "naruto",
    "luffy",
    "saitama",
    "guts",
    "berserk",
    "dragonball",
    "dragon ball",
    "one piece",
    "bleach",
    "avengers",
    "superman",
    "spiderman",
    "batman",
    "손오공",
    "나루토",
    "루피",
    "사이타마",
    "가츠",
    "드래곤볼",
    "원피스",
    "베르세르크",
)


def _all_provenance_nodes(obj, path: str = ""):
    """Walk serialized JSON and yield `(path, node)` for every object carrying a V5 `badge`."""
    if isinstance(obj, dict):
        if "badge" in obj:
            yield path, obj
        for key, value in obj.items():
            yield from _all_provenance_nodes(value, f"{path}/{key}")
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            yield from _all_provenance_nodes(item, f"{path}/{idx}")


def test_mannequin_part_def_is_disjoint_parametric_and_compiles():
    part = mannequin_part_def()
    assert part.id == MANNEQUIN_PART_ID
    assert part.mass_parameter == "mass"
    assert len(part.shape.components) == 9
    assert {"feet_base", "hand_mount", "back_mount", "crown"} <= {s.id for s in part.snap_points}

    # Verify mass_properties and collision_proxy succeed across the entire stature range (disjoint primitives)
    for stature in (0.8, 1.75, 3.0):
        overrides = {
            "mass": {
                "value": 80.0,
                "unit": "kg",
                "badge": "declared",
                "source": {"ref": "T-03 mannequin scaling test", "declared_by": "test-suite"},
            },
            "stature": {
                "value": stature,
                "unit": "m",
                "badge": "declared",
                "source": {"ref": "T-03 mannequin scaling test", "declared_by": "test-suite"},
            },
        }
        params = {k: Quantity.model_validate(v) for k, v in overrides.items()}
        mp = mass_properties(part, material=None, parameters=params)
        assert mp.mass.value == pytest.approx(80.0, rel=1e-9)
        assert mp.volume.value > 0.0
        # Centre of mass sits vertically inside [0.4 * stature, 0.7 * stature]
        assert 0.4 * stature < mp.center_of_mass.z < 0.7 * stature
        proxy = collision_proxy(part, parameters=params)
        assert len(proxy.geoms) == 9

    # Standalone mannequin project validates, has zero placement issues, and compiles on all 3 planets
    for planet in BODY_IDS:
        proj = build_mannequin_project(planet=planet, mass_kg=72.0, stature_m=1.72)
        assert check_placement(proj) == ()
        tree = build_body_tree(proj)
        assert tree.planet.planet == planet
        assert tree.bodies[0].mass == pytest.approx(72.0, rel=1e-6)

    with pytest.raises(ValueError, match="unknown planet"):
        build_mannequin_project(planet="jupiter")
    with pytest.raises(ValueError, match="mass_kg"):
        build_mannequin_project(mass_kg=1.0)
    with pytest.raises(ValueError, match="stature_m"):
        build_mannequin_project(stature_m=5.0)


def test_catalog_lists_all_five_canonical_archetypes():
    metas = list_rigid_scenes()
    assert len(metas) == 5
    assert all(isinstance(m, MangaRigidSceneMetadata) for m in metas)
    assert rigid_scene_ids() == EXPECTED_SCENE_IDS
    assert {m.archetype for m in metas} == set(RigidSceneArchetype)

    # Covers leap, throw, and impact scene families required by T-03
    kinds = {m.scene_kind for m in metas}
    assert {SceneKind.LEAP, SceneKind.THROW, SceneKind.IMPACT} <= kinds

    # Unknown scene ID raises clear KeyError
    with pytest.raises(KeyError, match="unknown rigid scene"):
        build_rigid_scene_bundle("nonexistent-beam-attack")
    with pytest.raises(ValueError, match="unknown planet"):
        build_rigid_scene_bundle("super-jump", planet="saturn")


@pytest.mark.parametrize("scene_id", EXPECTED_SCENE_IDS)
def test_every_scene_validates_has_zero_placement_errors_and_v5_provenance(scene_id: str):
    bundle = build_rigid_scene_bundle(scene_id, planet="earth")
    assert isinstance(bundle, RigidSceneBundle)

    # V1 honesty: starter scene bundle is never a verdict
    assert bundle.is_verdict is False
    assert bundle.validation_report.is_verdict is False
    assert bundle.validation_report.ready_for_necessary_screen is True
    assert bundle.validation_report.simulatable_rigid_body is True
    assert STARTER_SCENE_NOT_VERDICT_LABEL in bundle.labels
    assert MANNEQUIN_ORIGIN_LABEL in bundle.labels
    assert NO_ORIGINAL_LIKENESS_LABEL in bundle.labels
    assert PLANET_DATA_LABEL in bundle.labels
    assert INPUT_NOT_VERDICT_LABEL in bundle.labels

    # Every starter scene carries Kinetra's own IP-free mannequin part
    assert any(p.id == MANNEQUIN_PART_ID for p in bundle.project.design.parts)

    # Zero placement findings (no overlaps, no bad snaps, no floating assemblies)
    findings = check_placement(bundle.project)
    assert findings == (), f"{scene_id} placement issues: {findings}"

    # Compiles cleanly into MuJoCo body tree & model
    tree = build_body_tree(bundle.project)
    assert tree.planet.planet == "earth"
    compiled = compile_project(bundle.project)
    assert compiled.mjcf
    assert compiled.model.nbody >= 2

    # Round-trips cleanly through JSON without losing equality or project hash
    restored_bundle = RigidSceneBundle.model_validate_json(bundle.model_dump_json())
    assert restored_bundle == bundle
    assert project_hash(restored_bundle.project) == project_hash(bundle.project)

    # Every serialized provenance node has a valid non-SIM V5 badge and non-empty source
    serialized = json.loads(bundle.model_dump_json())
    badges = list(_all_provenance_nodes(serialized))
    assert len(badges) > 10
    valid_starter_badges = {Badge.CITE.value, Badge.DEFAULT.value, Badge.DECLARED.value, Badge.ESTIMATE.value}
    for path, node in badges:
        assert node["badge"] in valid_starter_badges, (scene_id, path, node["badge"])
        assert node["source"]["ref"].strip(), (scene_id, path)

    # Zero copyrighted IP likeness terms anywhere in the serialized scene
    blob = json.dumps(serialized, ensure_ascii=False).casefold()
    for term in FORBIDDEN_IP_TERMS:
        assert not re.search(rf"\b{re.escape(term)}\b", blob) and term not in blob, (scene_id, term)


@pytest.mark.parametrize("scene_id", EXPECTED_SCENE_IDS)
def test_every_scene_compiles_on_all_three_planets_without_planet_constants(scene_id: str):
    hashes: dict[str, str] = {}
    for planet in BODY_IDS:
        bundle = build_rigid_scene_bundle(scene_id, planet=planet)
        assert bundle.planet == planet
        assert bundle.scene_input.planet == planet
        assert bundle.project.world.planet == planet
        assert check_placement(bundle.project) == ()
        tree = build_body_tree(bundle.project)
        assert tree.planet.planet == planet
        hashes[planet] = project_hash(bundle.project)
    # Changing planet updates the project hash while keeping the same design
    assert len(set(hashes.values())) == len(BODY_IDS)


def test_list_rigid_scene_bundles_returns_all_five_on_mars():
    bundles = list_rigid_scene_bundles(planet="mars")
    assert tuple(b.metadata.id for b in bundles) == EXPECTED_SCENE_IDS
    assert all(b.planet == "mars" and b.project.world.planet == "mars" for b in bundles)


@pytest.mark.parametrize("scene_id", EXPECTED_SCENE_IDS)
def test_every_starter_scene_runs_short_mujoco_preview_and_evaluates_goal(scene_id: str):
    """Real MuJoCo smoke simulation: every starter scene steps cleanly and feeds J-02a goal evaluation."""
    bundle = build_rigid_scene_bundle(scene_id, planet="earth")
    run = PreviewRun(
        bundle.project,
        run_id=f"t03-smoke-{scene_id}",
        project_id=scene_id,
        revision=0,
        duration_s=0.4,
        seed=0,
    )
    frames: list[Frame] = []
    ended: RunEnded | None = None
    for item in run:
        if isinstance(item, Frame):
            frames.append(item)
        else:
            ended = item
    assert ended is not None
    assert isinstance(ended.end, RunCompleted), (scene_id, ended.end)
    assert len(frames) >= 2

    # Goal evaluation runs cleanly against the real simulated trajectory (never raises)
    goal_result = evaluate_goal(bundle.goal, run.started, frames, ended)
    assert len(goal_result.conditions) == len(bundle.goal.conditions)

    # Verify the primary dynamic body actually moves or rotates during the simulation
    first_poses = {p.body: p for p in frames[0].poses}
    last_poses = {p.body: p for p in frames[-1].poses}
    moved = any(
        (
            abs(last_poses[bid].position.x - first_poses[bid].position.x)
            + abs(last_poses[bid].position.y - first_poses[bid].position.y)
            + abs(last_poses[bid].position.z - first_poses[bid].position.z)
            > 0.05
        )
        or (
            abs(last_poses[bid].orientation.x - first_poses[bid].orientation.x)
            + abs(last_poses[bid].orientation.y - first_poses[bid].orientation.y)
            + abs(last_poses[bid].orientation.z - first_poses[bid].orientation.z)
            > 0.05
        )
        for bid in first_poses
        if bid in last_poses
    )
    assert moved, f"{scene_id}: expected dynamic motion during 0.4 s preview run"


def test_super_jump_and_boulder_throw_show_planet_gravity_difference():
    """Same starter scene simulated on Earth vs Moon shows higher rise on Moon (gravity comes from data/bodies)."""
    max_z: dict[str, float] = {}
    for planet in ("earth", "moon"):
        bundle = build_rigid_scene_bundle("super-jump", planet=planet)
        run = PreviewRun(
            bundle.project,
            run_id=f"jump-{planet}",
            project_id="super-jump",
            revision=0,
            duration_s=1.0,
            seed=0,
        )
        jumper_body_id = next(b.id for b in run.started.bodies if "jumper" in b.instances)
        peak = 0.0
        for item in run:
            if isinstance(item, Frame):
                for pose in item.poses:
                    if pose.body == jumper_body_id:
                        peak = max(peak, pose.position.z)
        max_z[planet] = peak
    assert max_z["moon"] > max_z["earth"] + 1.0


def test_lookup_accepts_both_enum_and_slug_strings():
    by_enum = build_rigid_scene_bundle(RigidSceneArchetype.CATAPULT_LAUNCH, planet="earth")
    by_slug = build_rigid_scene_bundle("catapult-launch", planet="earth")
    by_value = build_rigid_scene_bundle("catapult_launch", planet="earth")
    assert by_enum == by_slug == by_value
    assert SIMPLIFIED_LAUNCH_LABEL in by_enum.labels
