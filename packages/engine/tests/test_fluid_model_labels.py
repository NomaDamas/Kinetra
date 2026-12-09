"""FL-04b (#299): Mandatory fluid approximation labels & out-of-model disclosures.

`uv run pytest packages/engine/tests/test_fluid_model_labels.py -q`

Verifies every DoD requirement of issue #299:
1. Canonical fluid approximation labels (hydrostatic buoyancy, Morison/quadratic underwater drag,
   shape added mass, and visual-only waves) match studio SC-12 (`apps/studio/src/water/contract.ts`)
   verbatim and preserve V5 provenance badges without inventing new badges.
2. Water scenes automatically emit all four mandatory `"이 모델이 보지 않는 것"` disclosures:
   `파도 하중`, `조파 저항`, `슬로싱`, `공동`.
3. `require_fluid_model_labels` strictly fails (`FluidLabelDisclosureError`, subclass of `ValueError`)
   whenever a water scene omits any required approximation label or any out-of-model disclosure,
   while allowing dry scenes cleanly.
4. `attach_fluid_disclosures_to_verdict` attaches fluid model labels, out-of-model disclosures,
   visual-only wave notices, and FL-02c non-natural planetary liquid warnings to both plain dict
   verdict payloads and immutable Pydantic `Verdict` / `VerdictResultMessage` models without
   mutating inputs or altering any physics constant.
5. Zero hardcoded gravity or liquid-density literals in `model_labels.py`, and exact parity with
   `apps/studio/src/water/contract.ts`.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from pydantic import BaseModel, ConfigDict

from kinetra_core import (
    BODY_IDS,
    Badge,
    Project,
    load_body,
    load_liquid,
    verdict_assumption_table,
)
from kinetra_core.liquid_guard import NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
from kinetra_engine.fluid.added_mass import ADDED_MASS_LABEL
from kinetra_engine.fluid.buoyancy import BUOYANCY_LABEL, WaterColumn
from kinetra_engine.fluid.model_labels import (
    FLUID_ADDED_MASS_LABEL,
    FLUID_BUOYANCY_LABEL,
    FLUID_OUT_OF_MODEL_DETAILS,
    FLUID_OUT_OF_MODEL_HEADING,
    FLUID_OUT_OF_MODEL_ITEMS,
    FLUID_OUT_OF_MODEL_SUMMARY,
    FLUID_VISUAL_WAVES_LABEL,
    FLUID_VISUAL_WAVES_NOTICE,
    FLUID_WATER_DRAG_LABEL,
    FluidLabelDisclosureError,
    FluidModelLabel,
    FluidModelLabelBundle,
    FluidOutOfModelDisclosure,
    VerdictFluidDisclosureReport,
    attach_fluid_disclosures_to_verdict,
    build_fluid_model_labels,
    fluid_out_of_model_disclosures,
    require_fluid_model_labels,
)
from kinetra_engine.fluid.water_drag import WATER_DRAG_LABEL

REPO = Path(__file__).resolve().parents[3]
STUDIO_CONTRACT_PATH = REPO / "apps" / "studio" / "src" / "water" / "contract.ts"
SRC = {"ref": "FL-04b test fixture: value chosen by the test", "locator": "test_fluid_model_labels.py"}


def _water_column(liquid_id: str = "seawater", wid: str = "basin_1", density: float | None = None) -> WaterColumn:
    rho = density if density is not None else load_liquid(liquid_id).density.value
    return WaterColumn(
        id=wid,
        liquid_id=liquid_id,
        density=rho,
        x=0.0,
        y=0.0,
        yaw=0.0,
        length=10.0,
        width=6.0,
        surface_elevation=0.0,
        depth=3.0,
    )


def _dummy_project(planet: str = "earth") -> Project:
    q = lambda value, unit: {"value": value, "unit": unit, "badge": "declared", "source": SRC}
    ax = lambda v: {"offset": v, "terms": []}
    shape = {
        "badge": "declared",
        "source": SRC,
        "components": [
            {
                "id": "hull_box",
                "operation": "add",
                "primitive": {"kind": "box", "size_x": ax(0.4), "size_y": ax(0.2), "size_z": ax(0.1)},
                "position": {"x": ax(0.0), "y": ax(0.0), "z": ax(0.0)},
            }
        ],
    }
    material = {
        "id": "foam",
        "name": "Test foam",
        "density": q(300.0, "kg/m^3"),
        "yield_strength": q(5.0e6, "Pa"),
        "elastic_modulus": q(2.0e8, "Pa"),
        "friction": q(0.4, "1"),
    }
    part = {"id": "hull", "name": "hull", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "hull1",
        "part": "hull",
        "material": "foam",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": 0.0, "y": 0.0, "z": 0.0},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        },
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": planet},
        }
    )


class _SampleVerdictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    planet: str
    p_success: float | None = 0.85
    model_labels: tuple[str, ...] = ()
    labels: tuple[str, ...] = ()


class _SampleVerdictWrapper(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    verdict: _SampleVerdictModel
    model_labels: tuple[str, ...] = ()
    honesty_labels: tuple[str, ...] = ()
    out_of_scope: tuple[str, ...] = ()


# ---------------------------------------------------------------------------
# 1. Canonical label constants & studio SC-12 parity
# ---------------------------------------------------------------------------


def test_canonical_constants_match_engine_subsystems_and_studio_contract() -> None:
    assert FLUID_BUOYANCY_LABEL == BUOYANCY_LABEL == "근사: 부력(프록시의 잠긴 부피)"
    assert FLUID_WATER_DRAG_LABEL == WATER_DRAG_LABEL == "근사: 수중 항력(집중 계수)"
    assert FLUID_ADDED_MASS_LABEL == ADDED_MASS_LABEL == "근사: 부가질량(형상 계수, 완전 잠김 기준)"
    assert FLUID_VISUAL_WAVES_LABEL == "시각 전용: 파도"
    assert FLUID_VISUAL_WAVES_NOTICE == "파도: 시각 전용(물리 수면은 평면)"
    assert FLUID_OUT_OF_MODEL_HEADING == "이 모델이 보지 않는 것"
    assert FLUID_OUT_OF_MODEL_ITEMS == ("파도 하중", "조파 저항", "슬로싱", "공동")
    assert set(FLUID_OUT_OF_MODEL_DETAILS) == set(FLUID_OUT_OF_MODEL_ITEMS)

    # Exact string parity with Studio SC-12 contract (`apps/studio/src/water/contract.ts`)
    contract_src = STUDIO_CONTRACT_PATH.read_text(encoding="utf-8")
    for expected in (
        FLUID_BUOYANCY_LABEL,
        FLUID_WATER_DRAG_LABEL,
        FLUID_ADDED_MASS_LABEL,
        FLUID_VISUAL_WAVES_LABEL,
        FLUID_VISUAL_WAVES_NOTICE,
        FLUID_OUT_OF_MODEL_HEADING,
        *FLUID_OUT_OF_MODEL_ITEMS,
    ):
        assert f'"{expected}"' in contract_src, f"studio contract missing {expected!r}"


# ---------------------------------------------------------------------------
# 2. build_fluid_model_labels: dry vs water, toggles, planet provenance
# ---------------------------------------------------------------------------


def test_build_fluid_model_labels_dry_scene_returns_empty_bundle() -> None:
    bundle = build_fluid_model_labels((), planet="earth")
    assert isinstance(bundle, FluidModelLabelBundle)
    assert bundle.has_water is False
    assert bundle.water_body_ids == ()
    assert bundle.planet == "earth"
    assert bundle.labels == ()
    assert bundle.label_texts == ()
    assert bundle.active_approximation_label_texts == ()
    assert bundle.required_verdict_label_texts == ()
    assert bundle.out_of_model_items == ()
    assert bundle.out_of_model_codes == ()
    assert bundle.out_of_model_summary is None
    assert bundle.visual_wave_notice is None
    assert bundle.non_natural_liquid_notices == ()
    assert bundle.all_verdict_notices == ()


def test_build_fluid_model_labels_water_scene_emits_all_four_labels_and_four_exclusions() -> None:
    wc = _water_column("seawater", "harbor_1")
    bundle = build_fluid_model_labels([wc], added_mass_enabled=True, visual_waves_enabled=False, planet="earth")

    assert bundle.has_water is True
    assert bundle.water_body_ids == ("harbor_1",)
    assert bundle.planet == "earth"
    assert [lbl.kind for lbl in bundle.labels] == ["buoyancy", "water_drag", "added_mass", "visual_waves"]
    assert bundle.label_texts == (
        FLUID_BUOYANCY_LABEL,
        FLUID_WATER_DRAG_LABEL,
        FLUID_ADDED_MASS_LABEL,
        FLUID_VISUAL_WAVES_LABEL,
    )
    assert bundle.active_approximation_label_texts == (
        FLUID_BUOYANCY_LABEL,
        FLUID_WATER_DRAG_LABEL,
        FLUID_ADDED_MASS_LABEL,
    )
    assert bundle.required_verdict_label_texts == (
        FLUID_BUOYANCY_LABEL,
        FLUID_WATER_DRAG_LABEL,
        FLUID_ADDED_MASS_LABEL,
    )

    # Visual waves label always carries `affects_physics=False` and `category="visual_only"`
    waves_label = bundle.labels[3]
    assert waves_label.category == "visual_only"
    assert waves_label.affects_physics is False
    assert waves_label.enabled is False
    assert bundle.visual_wave_notice is None

    # All 4 mandatory out-of-model disclosures present
    assert bundle.out_of_model_heading == "이 모델이 보지 않는 것"
    assert bundle.out_of_model_codes == ("파도 하중", "조파 저항", "슬로싱", "공동")
    assert bundle.out_of_model_items == fluid_out_of_model_disclosures()
    assert bundle.out_of_model_summary == FLUID_OUT_OF_MODEL_SUMMARY
    assert bundle.non_natural_liquid_notices == ()

    # Natural Earth seawater keeps `Badge.CITE`
    assert len(bundle.liquid_provenance) == 1
    assert bundle.liquid_provenance[0].is_natural_on_planet is True
    assert bundle.liquid_provenance[0].effective_badge is Badge.CITE
    assert bundle.liquid_provenance[0].notice is None


def test_build_fluid_model_labels_added_mass_disabled_and_visual_waves_enabled() -> None:
    wc = _water_column("freshwater", "lake_1")
    bundle = build_fluid_model_labels(
        [wc],
        added_mass_enabled=False,
        visual_waves_enabled=True,
        planet="earth",
    )

    assert bundle.added_mass_enabled is False
    assert bundle.visual_waves_enabled is True
    am_lbl = next(lbl for lbl in bundle.labels if lbl.kind == "added_mass")
    waves_lbl = next(lbl for lbl in bundle.labels if lbl.kind == "visual_waves")
    assert am_lbl.enabled is False
    assert waves_lbl.enabled is True
    assert waves_lbl.affects_physics is False

    assert bundle.active_approximation_label_texts == (
        FLUID_BUOYANCY_LABEL,
        FLUID_WATER_DRAG_LABEL,
    )
    assert bundle.required_verdict_label_texts == (
        FLUID_BUOYANCY_LABEL,
        FLUID_WATER_DRAG_LABEL,
        FLUID_VISUAL_WAVES_LABEL,
    )
    assert bundle.visual_wave_notice == FLUID_VISUAL_WAVES_NOTICE
    assert FLUID_VISUAL_WAVES_NOTICE in bundle.all_verdict_notices


@pytest.mark.parametrize("planet", ("mars", "moon"))
def test_build_fluid_model_labels_non_natural_planet_liquid_attaches_fl02c_notice(planet: str) -> None:
    wc = _water_column("freshwater", "test_tank")
    project = _dummy_project(planet)
    table = verdict_assumption_table(project.assumptions, load_body(planet), project.design)

    bundle = build_fluid_model_labels([wc], table=table)
    assert bundle.planet == planet
    assert bundle.non_natural_liquid_notices == (NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,)
    assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in bundle.all_verdict_notices
    assert bundle.liquid_provenance[0].is_natural_on_planet is False
    assert bundle.liquid_provenance[0].effective_badge is Badge.DECLARED


def test_build_fluid_model_labels_accepts_dict_water_specs_and_rejects_bad_inputs() -> None:
    water_dict = {"id": "pool_a", "liquid_id": "custom_oil"}
    bundle = build_fluid_model_labels([water_dict], planet="earth")
    assert bundle.water_body_ids == ("pool_a",)
    assert bundle.liquid_provenance[0].liquid_id == "custom_oil"
    assert bundle.liquid_provenance[0].is_natural_on_planet is False
    assert bundle.liquid_provenance[0].effective_badge is Badge.DECLARED
    assert bundle.non_natural_liquid_notices == (NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,)

    with pytest.raises(TypeError, match="waters must be a sequence"):
        build_fluid_model_labels("seawater")

    with pytest.raises(KeyError, match="unknown planet"):
        build_fluid_model_labels([water_dict], planet="venus")


# ---------------------------------------------------------------------------
# 3. require_fluid_model_labels: strict failure on any missing label or exclusion
# ---------------------------------------------------------------------------


def test_require_fluid_model_labels_passes_for_complete_water_bundle_and_dry_scenes() -> None:
    # Dry scene passes even with empty lists
    require_fluid_model_labels((), (), has_water=False)

    # Water scene passes with structured FluidModelLabel + FluidOutOfModelDisclosure objects
    bundle = build_fluid_model_labels([_water_column()], added_mass_enabled=True, visual_waves_enabled=True)
    require_fluid_model_labels(
        bundle.labels,
        bundle.out_of_model_items,
        has_water=True,
        added_mass_enabled=True,
        visual_waves_enabled=True,
    )

    # Also passes when single combined string list contains both labels and out-of-model summary
    require_fluid_model_labels(
        bundle.required_verdict_label_texts + bundle.all_verdict_notices,
        has_water=True,
        added_mass_enabled=True,
        visual_waves_enabled=True,
    )


@pytest.mark.parametrize(
    "omitted_label",
    (FLUID_BUOYANCY_LABEL, FLUID_WATER_DRAG_LABEL, FLUID_ADDED_MASS_LABEL),
)
def test_require_fluid_model_labels_fails_when_any_approximation_label_is_missing(omitted_label: str) -> None:
    all_labels = [FLUID_BUOYANCY_LABEL, FLUID_WATER_DRAG_LABEL, FLUID_ADDED_MASS_LABEL]
    partial_labels = [lbl for lbl in all_labels if lbl != omitted_label]

    with pytest.raises(FluidLabelDisclosureError) as exc_info:
        require_fluid_model_labels(
            partial_labels,
            FLUID_OUT_OF_MODEL_ITEMS,
            has_water=True,
            added_mass_enabled=True,
        )
    assert isinstance(exc_info.value, ValueError)
    assert exc_info.value.missing_labels == (omitted_label,)
    assert exc_info.value.missing_out_of_model_items == ()


@pytest.mark.parametrize("omitted_item", FLUID_OUT_OF_MODEL_ITEMS)
def test_require_fluid_model_labels_fails_when_any_out_of_model_item_is_missing(omitted_item: str) -> None:
    complete_labels = (FLUID_BUOYANCY_LABEL, FLUID_WATER_DRAG_LABEL, FLUID_ADDED_MASS_LABEL)
    partial_oom = tuple(item for item in FLUID_OUT_OF_MODEL_ITEMS if item != omitted_item)

    with pytest.raises(FluidLabelDisclosureError) as exc_info:
        require_fluid_model_labels(
            complete_labels,
            partial_oom,
            has_water=True,
            added_mass_enabled=True,
        )
    assert exc_info.value.missing_labels == ()
    assert exc_info.value.missing_out_of_model_items == (omitted_item,)


def test_require_fluid_model_labels_enforces_visual_waves_and_non_natural_notice_when_requested() -> None:
    base_labels = (FLUID_BUOYANCY_LABEL, FLUID_WATER_DRAG_LABEL)

    # When added_mass_enabled=False, omitting added mass passes
    require_fluid_model_labels(
        base_labels,
        FLUID_OUT_OF_MODEL_ITEMS,
        has_water=True,
        added_mass_enabled=False,
    )

    # When visual_waves_enabled=True, omitting visual waves label fails
    with pytest.raises(FluidLabelDisclosureError) as exc_info:
        require_fluid_model_labels(
            base_labels,
            FLUID_OUT_OF_MODEL_ITEMS,
            has_water=True,
            added_mass_enabled=False,
            visual_waves_enabled=True,
        )
    assert exc_info.value.missing_labels == (FLUID_VISUAL_WAVES_LABEL,)

    # When non_natural_planet_liquid=True, omitting FL-02c notice fails
    with pytest.raises(FluidLabelDisclosureError) as exc_info2:
        require_fluid_model_labels(
            base_labels,
            FLUID_OUT_OF_MODEL_ITEMS,
            has_water=True,
            added_mass_enabled=False,
            non_natural_planet_liquid=True,
        )
    assert exc_info2.value.missing_notices == (NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,)


# ---------------------------------------------------------------------------
# 4. attach_fluid_disclosures_to_verdict: dict, Pydantic model, wrapper, dry
# ---------------------------------------------------------------------------


def test_attach_fluid_disclosures_to_dict_verdict_is_immutable_and_complete() -> None:
    original = {
        "planet": "earth",
        "p_success": 0.9,
        "model_labels": ("근사: 균일 중력(행성별 g 하나)",),
        "labels": ("판정: 몬테카를로",),
    }
    wc = _water_column("seawater", "bay")

    report = attach_fluid_disclosures_to_verdict(
        original,
        [wc],
        added_mass_enabled=True,
        visual_waves_enabled=True,
    )
    assert isinstance(report, VerdictFluidDisclosureReport)

    # Original dict untouched
    assert original["model_labels"] == ("근사: 균일 중력(행성별 g 하나)",)
    assert "out_of_model_items" not in original

    # Attached verdict carries existing + fluid labels without duplication
    assert report.verdict["model_labels"] == (
        "근사: 균일 중력(행성별 g 하나)",
        FLUID_BUOYANCY_LABEL,
        FLUID_WATER_DRAG_LABEL,
        FLUID_ADDED_MASS_LABEL,
        FLUID_VISUAL_WAVES_LABEL,
    )
    assert FLUID_OUT_OF_MODEL_SUMMARY in report.verdict["labels"]
    assert FLUID_VISUAL_WAVES_NOTICE in report.verdict["labels"]
    assert report.verdict["out_of_model_heading"] == FLUID_OUT_OF_MODEL_HEADING
    assert report.verdict["out_of_model_items"] == FLUID_OUT_OF_MODEL_ITEMS

    # Idempotent re-attachment does not duplicate entries
    report2 = attach_fluid_disclosures_to_verdict(
        report.verdict,
        [wc],
        added_mass_enabled=True,
        visual_waves_enabled=True,
    )
    assert report2.verdict["model_labels"] == report.verdict["model_labels"]
    assert report2.verdict["labels"] == report.verdict["labels"]
    assert report2.verdict["out_of_model_items"] == report.verdict["out_of_model_items"]


@pytest.mark.parametrize("planet", BODY_IDS)
def test_attach_fluid_disclosures_to_pydantic_verdict_and_wrapper(planet: str) -> None:
    verdict_obj = _SampleVerdictModel(
        planet=planet,
        model_labels=("근사: 균일 중력(행성별 g 하나)",),
        labels=("판정: 몬테카를로",),
    )
    wrapper_obj = _SampleVerdictWrapper(
        verdict=verdict_obj,
        model_labels=verdict_obj.model_labels,
        honesty_labels=verdict_obj.labels,
        out_of_scope=("CFD",),
    )
    wc = _water_column("freshwater", "tank_01")

    attached = attach_fluid_disclosures_to_verdict(wrapper_obj, [wc], added_mass_enabled=True)
    updated_wrapper = attached.verdict
    assert isinstance(updated_wrapper, _SampleVerdictWrapper)

    # Original objects are immutable / untouched
    assert wrapper_obj.model_labels == ("근사: 균일 중력(행성별 g 하나)",)
    assert wrapper_obj.out_of_scope == ("CFD",)

    # Updated wrapper and inner verdict both carry fluid labels & out-of-model items
    for required_lbl in (FLUID_BUOYANCY_LABEL, FLUID_WATER_DRAG_LABEL, FLUID_ADDED_MASS_LABEL):
        assert required_lbl in updated_wrapper.model_labels
        assert required_lbl in updated_wrapper.verdict.model_labels
    for item in FLUID_OUT_OF_MODEL_ITEMS:
        assert item in updated_wrapper.out_of_scope
    assert FLUID_OUT_OF_MODEL_SUMMARY in updated_wrapper.honesty_labels
    assert FLUID_OUT_OF_MODEL_SUMMARY in updated_wrapper.verdict.labels

    if planet == "earth":
        assert attached.warnings == ()
        assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO not in updated_wrapper.verdict.labels
    else:
        assert attached.warnings == (NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,)
        assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in updated_wrapper.verdict.labels
        assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in updated_wrapper.honesty_labels


def test_attach_fluid_disclosures_dry_scene_preserves_verdict_without_fluid_labels() -> None:
    verdict_obj = _SampleVerdictModel(
        planet="mars",
        model_labels=("근사: 균일 중력(행성별 g 하나)",),
        labels=("판정: 몬테카를로",),
    )
    report = attach_fluid_disclosures_to_verdict(verdict_obj, ())
    assert report.bundle.has_water is False
    assert report.verdict == verdict_obj
    assert report.out_of_model_items == ()
    assert FLUID_BUOYANCY_LABEL not in report.model_labels


# ---------------------------------------------------------------------------
# 5. Purely descriptive invariant: zero gravity/density literals & no mutation
# ---------------------------------------------------------------------------


def test_model_labels_module_contains_no_gravity_or_liquid_density_literals() -> None:
    module_path = REPO / "packages" / "engine" / "src" / "kinetra_engine" / "fluid" / "model_labels.py"
    source = module_path.read_text(encoding="utf-8")
    # Ensure no numeric literal resembling Earth/Mars/Moon gravity or water/seawater density appears
    forbidden_patterns = (
        r"(?<!\d)9\.8(?:0665|1)?(?!\d)",
        r"(?<!\d)3\.7[123]?(?!\d)",
        r"(?<!\d)1\.62?(?!\d)",
        r"(?<!\d)998(?:\.2\d*)?(?!\d)",
        r"(?<!\d)102[56](?:\.\d+)?(?!\d)",
        r"(?<!\d)1000(?:\.0+)?(?!\d)",
    )
    for pat in forbidden_patterns:
        assert re.search(pat, source) is None, f"unexpected literal matching {pat!r} in model_labels.py"
