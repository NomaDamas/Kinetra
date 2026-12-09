"""Mandatory fluid approximation labels & out-of-model disclosures for S2 water scenes (FL-04b, issue #299).

    bundle = build_fluid_model_labels(waters, added_mass_enabled=True, visual_waves_enabled=False, ...)
    require_fluid_model_labels(labels, out_of_model_items, has_water=True, ...)
    attached = attach_fluid_disclosures_to_verdict(verdict, waters, ...)

Enforces **V1 정직한 판정** and **V5 깨끗한 출처** (`docs/plan/studio-plan.md` §15.2, issue #299) across
the Python engine, assumption tables, and verdict payloads, staying strictly aligned with the studio SC-12
contract (`apps/studio/src/water/contract.ts`, `WaterConfigPanel.tsx`, `FluidLabelsPanel.tsx`):

1. **Mandatory fluid approximation & visual-only model labels** (never creating new value badges beyond
   V5's 5 badges `시뮬`/`인용`/`기본값`/`사용자 선언`/`추정`):
   - Hydrostatic buoyancy (FL-03a): ``"근사: 부력(프록시의 잠긴 부피)"``
   - Submerged quadratic/Morison-style lumped drag (FL-03b): ``"근사: 수중 항력(집중 계수)"``
   - Shape added mass (FL-03c): ``"근사: 부가질량(형상 계수, 완전 잠김 기준)"`` (active when enabled)
   - Visual-only surface waves (FL-04a/b): ``"시각 전용: 파도"`` + non-dismissible honesty notice
     ``"파도: 시각 전용(물리 수면은 평면)"`` (never alters physical water height or trajectory hashes)

2. **Mandatory out-of-model disclosures for ``"이 모델이 보지 않는 것"``** whenever a project has at least
   one water body:
   - ``"파도 하중"`` (wave loads)
   - ``"조파 저항"`` (wave-making resistance)
   - ``"슬로싱"`` (sloshing)
   - ``"공동"`` (cavitation)

3. **Planetary liquid provenance disclosure (FL-02c / V5):**
   - Never hardcodes any planet gravity or liquid density literal; planetary availability is checked
     strictly via ``kinetra_core.load_body`` / ``kinetra_core.has_natural_surface_liquid`` and reference
     liquids via ``kinetra_core.load_liquid``.
   - When a water body uses a liquid not naturally present on the scene's planet (e.g. water on Mars or
     the Moon), attaches the exact FL-02c disclosure
     ``"이 행성 표면에 이 액체가 있다는 근거는 없습니다(사용자 선언)"``.

4. **Strict verification guard (`require_fluid_model_labels`) & verdict attachment
   (`attach_fluid_disclosures_to_verdict`):**
   - Missing any required approximation label or any of the 4 out-of-model disclosures on a water scene
     raises ``FluidLabelDisclosureError`` (subclass of ``ValueError``).
   - Purely descriptive: never modifies planet gravity, liquid densities, water geometry, or simulation
     results.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from kinetra_core import (
    BODY_IDS,
    Badge,
    Liquid,
    VerdictAssumptionTable,
    has_natural_surface_liquid,
    load_body,
    load_liquid,
)
from kinetra_core.liquid_guard import NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO

from .added_mass import ADDED_MASS_LABEL
from .buoyancy import BUOYANCY_LABEL, WaterColumn
from .water_drag import WATER_DRAG_LABEL

# ---------------------------------------------------------------------------
# Canonical FL-04b labels & out-of-model disclosures (studio-plan.md §15.2)
# ---------------------------------------------------------------------------

FLUID_BUOYANCY_LABEL: str = BUOYANCY_LABEL
"""FL-03a hydrostatic buoyancy approximation label (``"근사: 부력(프록시의 잠긴 부피)"``)."""

FLUID_WATER_DRAG_LABEL: str = WATER_DRAG_LABEL
"""FL-03b lumped quadratic / Morison-style underwater drag label (``"근사: 수중 항력(집중 계수)"``)."""

FLUID_ADDED_MASS_LABEL: str = ADDED_MASS_LABEL
"""FL-03c shape added-mass approximation label (``"근사: 부가질량(형상 계수, 완전 잠김 기준)"``)."""

FLUID_VISUAL_WAVES_LABEL: str = "시각 전용: 파도"
"""FL-04b compact visual-only wave model label for inspector & assumption table."""

FLUID_VISUAL_WAVES_NOTICE: str = "파도: 시각 전용(물리 수면은 평면)"
"""FL-04a non-dismissible honesty notice when visual waves are rendered."""

FLUID_OUT_OF_MODEL_HEADING: str = "이 모델이 보지 않는 것"
"""Verdict-card heading where fluid model limitations are automatically disclosed."""

FLUID_OUT_OF_MODEL_ITEMS: tuple[str, ...] = (
    "파도 하중",
    "조파 저항",
    "슬로싱",
    "공동",
)
"""Mandatory FL-04b phenomena automatically listed under ``"이 모델이 보지 않는 것"`` for water scenes."""

FLUID_OUT_OF_MODEL_DETAILS: Mapping[str, str] = {
    "파도 하중": "물리 수면은 정지 평면이며 동적 파랑 충격·파고 하중은 계산하지 않습니다.",
    "조파 저항": "자유수면 변형으로 발생하는 선체 조파 저항은 모델 밖입니다.",
    "슬로싱": "탱크·선체 내부 액체의 자유수면 출렁임(슬로싱)은 계산하지 않습니다.",
    "공동": "고속 유동·추진기 주변의 국부 압력 저하와 공동(캐비테이션) 현상은 모델 밖입니다.",
}
"""Human-readable descriptions paired with each mandatory ``FLUID_OUT_OF_MODEL_ITEMS`` entry."""

FLUID_OUT_OF_MODEL_SUMMARY_PREFIX: str = "이 모델이 보지 않는 것(유체): "
"""Prefix for the compact single-line out-of-model disclosure attached to verdict labels."""

FLUID_OUT_OF_MODEL_SUMMARY: str = (
    FLUID_OUT_OF_MODEL_SUMMARY_PREFIX + ", ".join(FLUID_OUT_OF_MODEL_ITEMS)
)
"""Canonical compact out-of-model summary line carrying all four mandatory FL-04b items."""

FLUID_HYDROSTATICS_APPROX_DETAIL: str = (
    "정수압 부력 근사: 수역 기둥과 충돌 프록시의 교집합 부피·도심으로 부력을 계산합니다(물리 수면은 평면)."
)
FLUID_DRAG_APPROX_DETAIL: str = (
    "모리슨/2차 집중 항력 근사: 잠긴 비율에 따라 액체 밀도와 대기 밀도를 가중해 집중 2차 항력을 적용합니다."
)
FLUID_ADDED_MASS_ENABLED_DETAIL: str = (
    "형상 부가질량 근사: 형상별 부가질량 계수를 완전 잠김 기준의 관성 증가와 중력 보상으로 적용합니다."
)
FLUID_ADDED_MASS_DISABLED_DETAIL: str = "부가질량 근사가 꺼져 있습니다."

FluidModelLabelKind = Literal["buoyancy", "water_drag", "added_mass", "visual_waves"]
FluidModelLabelCategory = Literal["approximation", "visual_only"]


class FluidLabelDisclosureError(ValueError):
    """Raised when a water scene's labels or verdict disclosures omit required FL-04b items."""

    def __init__(
        self,
        message: str,
        *,
        missing_labels: tuple[str, ...] = (),
        missing_out_of_model_items: tuple[str, ...] = (),
        missing_notices: tuple[str, ...] = (),
    ) -> None:
        super().__init__(message)
        self.missing_labels = missing_labels
        self.missing_out_of_model_items = missing_out_of_model_items
        self.missing_notices = missing_notices


# ---------------------------------------------------------------------------
# Structured label & disclosure dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FluidModelLabel:
    """One structured fluid model label mirroring studio ``FluidModelLabelEntry`` & engine ``ModelLabel``.

    - ``kind``: ``"buoyancy"`` | ``"water_drag"`` | ``"added_mass"`` | ``"visual_waves"``
    - ``text``: exact canonical Korean label shown in inspector, assumption table, and verdict card
    - ``category``: ``"approximation"`` for physical approximations, ``"visual_only"`` for waves
    - ``enabled``: whether the sub-model or visual overlay is currently enabled
    - ``detail``: concise explanation of what is approximated (or that waves are display-only)
    - ``affects_physics``: always ``False`` for ``"visual_waves"`` (FL-04a invariance)
    - ``instance`` / ``part`` / ``host`` / ``percent``: ``None`` (scene/model-wide, matching ``ModelLabel``)
    """

    kind: FluidModelLabelKind
    text: str
    category: FluidModelLabelCategory
    enabled: bool
    detail: str
    affects_physics: bool
    instance: None = None
    part: None = None
    host: None = None
    percent: None = None


@dataclass(frozen=True)
class FluidOutOfModelDisclosure:
    """One mandatory ``"이 모델이 보지 않는 것"`` item for a scene containing water bodies."""

    code: str
    description: str
    category: Literal["fluid"] = "fluid"


@dataclass(frozen=True)
class FluidLiquidProvenanceNote:
    """Planetary surface-liquid provenance note for one water body (V5 / FL-02c)."""

    water_body_id: str
    liquid_id: str
    planet: str | None
    is_natural_on_planet: bool
    effective_badge: Badge
    notice: str | None


@dataclass(frozen=True)
class FluidModelLabelBundle:
    """Complete FL-04b disclosure bundle for inspector, assumption table, and verdict cards."""

    has_water: bool
    water_body_ids: tuple[str, ...]
    planet: str | None
    added_mass_enabled: bool
    visual_waves_enabled: bool
    labels: tuple[FluidModelLabel, ...]
    out_of_model_heading: str
    out_of_model_items: tuple[FluidOutOfModelDisclosure, ...]
    visual_wave_notice: str | None
    non_natural_liquid_notices: tuple[str, ...]
    liquid_provenance: tuple[FluidLiquidProvenanceNote, ...]

    @property
    def label_texts(self) -> tuple[str, ...]:
        """All structured label texts (inspector & assumption table)."""
        return tuple(entry.text for entry in self.labels)

    @property
    def active_approximation_label_texts(self) -> tuple[str, ...]:
        """Enabled physical approximation label texts (buoyancy, water drag, and added mass if enabled)."""
        return tuple(
            entry.text
            for entry in self.labels
            if entry.category == "approximation" and entry.enabled
        )

    @property
    def required_verdict_label_texts(self) -> tuple[str, ...]:
        """Labels that MUST appear on a verdict card for this scene."""
        if not self.has_water:
            return ()
        out = list(self.active_approximation_label_texts)
        if self.visual_waves_enabled:
            out.append(FLUID_VISUAL_WAVES_LABEL)
        return tuple(out)

    @property
    def out_of_model_codes(self) -> tuple[str, ...]:
        """Exact short codes required under ``"이 모델이 보지 않는 것"``."""
        return tuple(item.code for item in self.out_of_model_items)

    @property
    def out_of_model_summary(self) -> str | None:
        """Compact single-line ``"이 모델이 보지 않는 것(유체): ..."`` string, or ``None`` if dry."""
        if not self.has_water:
            return None
        return FLUID_OUT_OF_MODEL_SUMMARY

    @property
    def all_verdict_notices(self) -> tuple[str, ...]:
        """All mandatory human-readable notices to attach to a verdict's ``labels``."""
        if not self.has_water:
            return ()
        notices: list[str] = [FLUID_OUT_OF_MODEL_SUMMARY]
        if self.visual_wave_notice is not None:
            notices.append(self.visual_wave_notice)
        for notice in self.non_natural_liquid_notices:
            if notice not in notices:
                notices.append(notice)
        return tuple(notices)


@dataclass(frozen=True)
class VerdictFluidDisclosureReport:
    """Result of attaching FL-04b fluid approximation labels & out-of-model disclosures to a verdict."""

    verdict: Any
    bundle: FluidModelLabelBundle
    model_labels: tuple[str, ...]
    verdict_labels: tuple[str, ...]
    out_of_model_heading: str
    out_of_model_items: tuple[FluidOutOfModelDisclosure, ...]
    warnings: tuple[str, ...]


# ---------------------------------------------------------------------------
# Internal helpers (read-only extraction; zero hardcoded gravity or density)
# ---------------------------------------------------------------------------


def _extract_water_id(water: Any, index: int) -> str:
    if isinstance(water, WaterColumn):
        return water.id
    if isinstance(water, Mapping):
        wid = water.get("id")
        if isinstance(wid, str) and wid.strip():
            return wid.strip()
        return f"water_{index}"
    wid = getattr(water, "id", None)
    if isinstance(wid, str) and wid.strip():
        return wid.strip()
    return f"water_{index}"


def _extract_liquid_id(water: Any) -> str | None:
    if isinstance(water, WaterColumn):
        return water.liquid_id
    if isinstance(water, Mapping):
        for key in ("liquid_id", "liquidId", "liquid"):
            val = water.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
            if isinstance(val, Mapping) and isinstance(val.get("id"), str):
                return str(val["id"]).strip()
            if isinstance(val, Liquid):
                return val.id
        return None
    for attr in ("liquid_id", "liquidId", "liquid"):
        val = getattr(water, attr, None)
        if isinstance(val, str) and val.strip():
            return val.strip()
        if isinstance(val, Liquid):
            return val.id
    return None


def _resolve_liquid_provenance(
    waters: Sequence[Any],
    *,
    planet: str | None,
    bodies_directory: Path | None,
    liquids_directory: Path | None,
) -> tuple[tuple[FluidLiquidProvenanceNote, ...], tuple[str, ...]]:
    if not waters:
        return (), ()

    if planet is not None:
        # Validate planet id strictly against `data/bodies/*.json` (no silent unknown planet)
        load_body(planet, directory=bodies_directory)

    notes: list[FluidLiquidProvenanceNote] = []
    notices: list[str] = []

    for idx, wb in enumerate(waters):
        wid = _extract_water_id(wb, idx)
        lid = _extract_liquid_id(wb) or "unknown"

        ref_badge: Badge = Badge.DECLARED
        try:
            ref_liq = load_liquid(lid, directory=liquids_directory)
            ref_badge = ref_liq.density.badge
        except (KeyError, FileNotFoundError):
            ref_badge = Badge.DECLARED

        if planet is None:
            is_natural = ref_badge is Badge.CITE
            effective_badge = ref_badge
            notice = None
        else:
            is_natural = has_natural_surface_liquid(planet, lid, directory=bodies_directory)
            if is_natural:
                effective_badge = ref_badge
                notice = None
            else:
                effective_badge = Badge.DECLARED
                notice = NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
                if notice not in notices:
                    notices.append(notice)

        notes.append(
            FluidLiquidProvenanceNote(
                water_body_id=wid,
                liquid_id=lid,
                planet=planet,
                is_natural_on_planet=is_natural,
                effective_badge=effective_badge,
                notice=notice,
            )
        )

    return tuple(notes), tuple(notices)


def _dedupe_preserve_order(items: Sequence[str]) -> tuple[str, ...]:
    seen: list[str] = []
    for item in items:
        if item and item not in seen:
            seen.append(item)
    return tuple(seen)


def _extract_waters_from_source(waters: Any) -> tuple[Any, ...]:
    """Normalize a water sequence, `BodyTree`, or `Project`-like container into a tuple of water entries."""
    if waters is None:
        return ()
    if isinstance(waters, (str, bytes)):
        raise TypeError("waters must be a sequence of water bodies/columns, not str/bytes")
    if isinstance(waters, Sequence):
        return tuple(waters)
    # Support BodyTree or World/Project-like objects carrying `water_bodies`
    if hasattr(waters, "water_bodies"):
        wb = getattr(waters, "water_bodies")
        if wb is None:
            return ()
        return tuple(wb)
    if hasattr(waters, "world") and hasattr(waters.world, "water_bodies"):
        wb = getattr(waters.world, "water_bodies")
        if wb is None:
            return ()
        return tuple(wb)
    raise TypeError(f"unsupported waters container: {type(waters).__name__}")


def _infer_planet(
    waters_source: Any,
    *,
    planet: str | None,
    verdict: Any | None = None,
    table: VerdictAssumptionTable | None = None,
) -> str | None:
    if planet is not None:
        return planet
    if table is not None:
        return table.planet
    if verdict is not None:
        if isinstance(verdict, Mapping):
            v_planet = verdict.get("planet")
            if isinstance(v_planet, str) and v_planet in BODY_IDS:
                return v_planet
        else:
            v_planet = getattr(verdict, "planet", None)
            if isinstance(v_planet, str) and v_planet in BODY_IDS:
                return v_planet
            inner = getattr(verdict, "verdict", None)
            if inner is not None:
                i_planet = getattr(inner, "planet", None)
                if isinstance(i_planet, str) and i_planet in BODY_IDS:
                    return i_planet
    if hasattr(waters_source, "planet"):
        p = getattr(waters_source, "planet")
        if isinstance(p, str):
            return p
        if hasattr(p, "planet") and isinstance(p.planet, str):
            return p.planet
    if hasattr(waters_source, "world") and hasattr(waters_source.world, "planet"):
        p = getattr(waters_source.world, "planet")
        if isinstance(p, str):
            return p
    return None


# ---------------------------------------------------------------------------
# Public API: build / require / attach
# ---------------------------------------------------------------------------


def fluid_out_of_model_disclosures() -> tuple[FluidOutOfModelDisclosure, ...]:
    """Return the four mandatory FL-04b ``"이 모델이 보지 않는 것"`` disclosures in canonical order."""
    return tuple(
        FluidOutOfModelDisclosure(
            code=code,
            description=FLUID_OUT_OF_MODEL_DETAILS[code],
        )
        for code in FLUID_OUT_OF_MODEL_ITEMS
    )


def build_fluid_model_labels(
    waters: Sequence[Any] | Any,
    *,
    added_mass_enabled: bool = True,
    visual_waves_enabled: bool = False,
    planet: str | None = None,
    table: VerdictAssumptionTable | None = None,
    bodies_directory: Path | None = None,
    liquids_directory: Path | None = None,
) -> FluidModelLabelBundle:
    """Build the canonical FL-04b fluid approximation labels and out-of-model disclosures.

    Matches `apps/studio/src/water/contract.ts::buildFluidLabelsSummary` verbatim:
    - When ``waters`` is empty: returns an empty dry-scene bundle (``has_water=False``).
    - When ``waters`` has >= 1 water body:
      * Always includes the 4 canonical SC-12 / FL-04b label entries in fixed order:
        1. ``근사: 부력(프록시의 잠긴 부피)`` (`enabled=True`)
        2. ``근사: 수중 항력(집중 계수)`` (`enabled=True`)
        3. ``근사: 부가질량(형상 계수, 완전 잠김 기준)`` (`enabled=added_mass_enabled`)
        4. ``시각 전용: 파도`` (`enabled=visual_waves_enabled`, `affects_physics=False`)
      * Always populates all 4 mandatory out-of-model disclosures:
        ``파도 하중``, ``조파 저항``, ``슬로싱``, ``공동``.
      * When ``visual_waves_enabled=True``, includes ``"파도: 시각 전용(물리 수면은 평면)"``.
      * When ``planet`` is provided (or inferred from ``table`` / ``BodyTree``) and any water body
        uses a liquid not naturally occurring on that planet (e.g. Mars/Moon), attaches the exact
        FL-02c notice ``"이 행성 표면에 이 액체가 있다는 근거는 없습니다(사용자 선언)"``.

    Never mutates inputs and never reads or hardcodes gravity or liquid density literals.
    """
    water_items = _extract_waters_from_source(waters)
    resolved_planet = _infer_planet(waters, planet=planet, table=table)

    if len(water_items) == 0:
        if resolved_planet is not None:
            load_body(resolved_planet, directory=bodies_directory)
        return FluidModelLabelBundle(
            has_water=False,
            water_body_ids=(),
            planet=resolved_planet,
            added_mass_enabled=added_mass_enabled,
            visual_waves_enabled=visual_waves_enabled,
            labels=(),
            out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
            out_of_model_items=(),
            visual_wave_notice=None,
            non_natural_liquid_notices=(),
            liquid_provenance=(),
        )

    water_ids = tuple(_extract_water_id(wb, idx) for idx, wb in enumerate(water_items))
    provenance, non_natural_notices = _resolve_liquid_provenance(
        water_items,
        planet=resolved_planet,
        bodies_directory=bodies_directory,
        liquids_directory=liquids_directory,
    )

    labels = (
        FluidModelLabel(
            kind="buoyancy",
            text=FLUID_BUOYANCY_LABEL,
            category="approximation",
            enabled=True,
            detail=FLUID_HYDROSTATICS_APPROX_DETAIL,
            affects_physics=True,
        ),
        FluidModelLabel(
            kind="water_drag",
            text=FLUID_WATER_DRAG_LABEL,
            category="approximation",
            enabled=True,
            detail=FLUID_DRAG_APPROX_DETAIL,
            affects_physics=True,
        ),
        FluidModelLabel(
            kind="added_mass",
            text=FLUID_ADDED_MASS_LABEL,
            category="approximation",
            enabled=added_mass_enabled,
            detail=(
                FLUID_ADDED_MASS_ENABLED_DETAIL
                if added_mass_enabled
                else FLUID_ADDED_MASS_DISABLED_DETAIL
            ),
            affects_physics=True,
        ),
        FluidModelLabel(
            kind="visual_waves",
            text=FLUID_VISUAL_WAVES_LABEL,
            category="visual_only",
            enabled=visual_waves_enabled,
            detail=FLUID_VISUAL_WAVES_NOTICE,
            affects_physics=False,
        ),
    )

    return FluidModelLabelBundle(
        has_water=True,
        water_body_ids=water_ids,
        planet=resolved_planet,
        added_mass_enabled=added_mass_enabled,
        visual_waves_enabled=visual_waves_enabled,
        labels=labels,
        out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
        out_of_model_items=fluid_out_of_model_disclosures(),
        visual_wave_notice=FLUID_VISUAL_WAVES_NOTICE if visual_waves_enabled else None,
        non_natural_liquid_notices=non_natural_notices,
        liquid_provenance=provenance,
    )


def _normalize_text_corpus(
    items: Sequence[str | FluidModelLabel | FluidOutOfModelDisclosure],
) -> tuple[str, ...]:
    out: list[str] = []
    for item in items:
        if isinstance(item, str):
            out.append(item)
        elif isinstance(item, FluidModelLabel):
            out.append(item.text)
        elif isinstance(item, FluidOutOfModelDisclosure):
            out.append(f"{item.code}: {item.description}")
        else:
            raise TypeError(f"expected str, FluidModelLabel, or FluidOutOfModelDisclosure, got {type(item).__name__}")
    return tuple(out)


def require_fluid_model_labels(
    labels: Sequence[str | FluidModelLabel],
    out_of_model_items: Sequence[str | FluidOutOfModelDisclosure] | None = None,
    *,
    has_water: bool = True,
    added_mass_enabled: bool = True,
    visual_waves_enabled: bool = False,
    require_visual_waves_label: bool = False,
    non_natural_planet_liquid: bool = False,
) -> None:
    """Strict FL-04b guard verifying that every mandatory fluid label and out-of-model item is present.

    Raises ``FluidLabelDisclosureError`` (a ``ValueError`` subclass) when ``has_water=True`` and any
    required disclosure is missing:
    - Approximation labels:
      * ``FLUID_BUOYANCY_LABEL`` (always required when ``has_water=True``)
      * ``FLUID_WATER_DRAG_LABEL`` (always required when ``has_water=True``)
      * ``FLUID_ADDED_MASS_LABEL`` (required when ``added_mass_enabled=True``)
      * ``FLUID_VISUAL_WAVES_LABEL`` (required when ``visual_waves_enabled=True`` or
        ``require_visual_waves_label=True``)
    - Out-of-model disclosures (checked across ``out_of_model_items`` if provided, otherwise across
      ``labels`` so single-list verdict payloads can also be audited cleanly):
      * ``"파도 하중"``, ``"조파 저항"``, ``"슬로싱"``, ``"공동"``
    - Optional honesty notices:
      * When ``visual_waves_enabled=True`` and ``out_of_model_items`` is checked or notices are passed,
        verifies ``FLUID_VISUAL_WAVES_LABEL`` (and if ``non_natural_planet_liquid=True``, verifies
        ``NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO``).

    When ``has_water=False``, passes unconditionally (dry scenes do not require fluid labels).
    """
    if not has_water:
        return

    label_texts = _normalize_text_corpus(labels)
    combined_label_blob = "\n".join(label_texts)

    required_labels: list[str] = [FLUID_BUOYANCY_LABEL, FLUID_WATER_DRAG_LABEL]
    if added_mass_enabled:
        required_labels.append(FLUID_ADDED_MASS_LABEL)
    if visual_waves_enabled or require_visual_waves_label:
        required_labels.append(FLUID_VISUAL_WAVES_LABEL)

    missing_labels = tuple(req for req in required_labels if req not in combined_label_blob)

    if out_of_model_items is not None:
        oom_texts = _normalize_text_corpus(out_of_model_items)
        oom_blob = "\n".join(oom_texts)
    else:
        oom_blob = combined_label_blob

    missing_oom = tuple(item for item in FLUID_OUT_OF_MODEL_ITEMS if item not in oom_blob)

    missing_notices_list: list[str] = []
    full_blob = combined_label_blob if out_of_model_items is None else f"{combined_label_blob}\n{oom_blob}"
    if non_natural_planet_liquid and NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO not in full_blob:
        missing_notices_list.append(NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO)
    missing_notices = tuple(missing_notices_list)

    if missing_labels or missing_oom or missing_notices:
        parts: list[str] = []
        if missing_labels:
            parts.append(f"missing fluid model labels: {list(missing_labels)!r}")
        if missing_oom:
            parts.append(
                f"missing '{FLUID_OUT_OF_MODEL_HEADING}' items: {list(missing_oom)!r}"
            )
        if missing_notices:
            parts.append(f"missing mandatory fluid notices: {list(missing_notices)!r}")
        raise FluidLabelDisclosureError(
            "FL-04b fluid disclosure check failed: " + "; ".join(parts),
            missing_labels=missing_labels,
            missing_out_of_model_items=missing_oom,
            missing_notices=missing_notices,
        )


def attach_fluid_disclosures_to_verdict(
    verdict: Any,
    waters: Sequence[Any] | Any,
    *,
    added_mass_enabled: bool = True,
    visual_waves_enabled: bool = False,
    planet: str | None = None,
    bodies_directory: Path | None = None,
    liquids_directory: Path | None = None,
) -> VerdictFluidDisclosureReport:
    """Attach mandatory FL-04b fluid approximation labels & out-of-model disclosures to a verdict object.

    Supports:
    - Immutable Pydantic v2 models with ``model_copy`` (e.g. ``kinetra_judge.mc.Verdict``,
      ``kinetra_judge.verdict_protocol.VerdictResultMessage``,
      ``kinetra_judge.water_verdict.WaterVerdictReport``)
    - Plain ``Mapping`` / ``dict`` verdict payloads (returns a shallow-copied ``dict`` with merged
      ``model_labels``, ``labels``, ``out_of_model_heading``, and ``out_of_model_items``)

    Never mutates the caller's input verdict object. Validates the resulting labels with
    ``require_fluid_model_labels`` before returning so a water verdict can never slip through
    without all required approximation labels and out-of-model items.
    """
    resolved_planet = _infer_planet(waters, planet=planet, verdict=verdict)
    bundle = build_fluid_model_labels(
        waters,
        added_mass_enabled=added_mass_enabled,
        visual_waves_enabled=visual_waves_enabled,
        planet=resolved_planet,
        bodies_directory=bodies_directory,
        liquids_directory=liquids_directory,
    )

    if isinstance(verdict, Mapping):
        existing_model_labels = tuple(verdict.get("model_labels", ()))
        existing_verdict_labels = tuple(verdict.get("labels", ()))
        existing_oom = tuple(verdict.get("out_of_model_items", ()))

        if not bundle.has_water:
            copied = dict(verdict)
            return VerdictFluidDisclosureReport(
                verdict=copied,
                bundle=bundle,
                model_labels=existing_model_labels,
                verdict_labels=existing_verdict_labels,
                out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
                out_of_model_items=(),
                warnings=(),
            )

        merged_model_labels = _dedupe_preserve_order(
            existing_model_labels + bundle.required_verdict_label_texts
        )
        merged_verdict_labels = _dedupe_preserve_order(
            existing_verdict_labels + bundle.all_verdict_notices
        )
        merged_oom_codes = _dedupe_preserve_order(
            tuple(str(x) for x in existing_oom) + bundle.out_of_model_codes
        )

        require_fluid_model_labels(
            merged_model_labels + merged_verdict_labels,
            merged_oom_codes,
            has_water=True,
            added_mass_enabled=added_mass_enabled,
            visual_waves_enabled=visual_waves_enabled,
            non_natural_planet_liquid=bool(bundle.non_natural_liquid_notices),
        )

        updated_dict = dict(verdict)
        updated_dict["model_labels"] = merged_model_labels
        updated_dict["labels"] = merged_verdict_labels
        updated_dict["out_of_model_heading"] = FLUID_OUT_OF_MODEL_HEADING
        updated_dict["out_of_model_items"] = merged_oom_codes

        return VerdictFluidDisclosureReport(
            verdict=updated_dict,
            bundle=bundle,
            model_labels=merged_model_labels,
            verdict_labels=merged_verdict_labels,
            out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
            out_of_model_items=bundle.out_of_model_items,
            warnings=bundle.non_natural_liquid_notices,
        )

    # Pydantic model (e.g. Verdict, VerdictResultMessage, WaterVerdictReport)
    if not hasattr(verdict, "model_copy"):
        raise TypeError(
            "verdict must be a Mapping or a Pydantic model supporting model_copy(), "
            f"got {type(verdict).__name__}"
        )

    # Handle composite wrapper models carrying an inner `.verdict` (e.g. WaterVerdictReport / VerdictResultMessage)
    if hasattr(verdict, "verdict") and hasattr(verdict.verdict, "model_copy") and hasattr(verdict.verdict, "model_labels"):
        inner_report = attach_fluid_disclosures_to_verdict(
            verdict.verdict,
            waters,
            added_mass_enabled=added_mass_enabled,
            visual_waves_enabled=visual_waves_enabled,
            planet=resolved_planet,
            bodies_directory=bodies_directory,
            liquids_directory=liquids_directory,
        )
        if not bundle.has_water:
            return VerdictFluidDisclosureReport(
                verdict=verdict,
                bundle=bundle,
                model_labels=inner_report.model_labels,
                verdict_labels=inner_report.verdict_labels,
                out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
                out_of_model_items=(),
                warnings=(),
            )

        updates: dict[str, Any] = {"verdict": inner_report.verdict}
        if hasattr(verdict, "model_labels"):
            updates["model_labels"] = inner_report.model_labels
        if hasattr(verdict, "honesty_labels"):
            updates["honesty_labels"] = _dedupe_preserve_order(
                tuple(getattr(verdict, "honesty_labels")) + inner_report.verdict_labels
            )
        if hasattr(verdict, "labels"):
            updates["labels"] = _dedupe_preserve_order(
                tuple(getattr(verdict, "labels")) + inner_report.verdict_labels
            )
        if hasattr(verdict, "out_of_scope"):
            updates["out_of_scope"] = _dedupe_preserve_order(
                tuple(getattr(verdict, "out_of_scope")) + bundle.out_of_model_codes
            )

        updated_outer = verdict.model_copy(update=updates)
        return VerdictFluidDisclosureReport(
            verdict=updated_outer,
            bundle=bundle,
            model_labels=inner_report.model_labels,
            verdict_labels=inner_report.verdict_labels,
            out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
            out_of_model_items=bundle.out_of_model_items,
            warnings=bundle.non_natural_liquid_notices,
        )

    existing_model_labels = tuple(getattr(verdict, "model_labels", ()))
    existing_verdict_labels = tuple(getattr(verdict, "labels", ()))

    if not bundle.has_water:
        return VerdictFluidDisclosureReport(
            verdict=verdict,
            bundle=bundle,
            model_labels=existing_model_labels,
            verdict_labels=existing_verdict_labels,
            out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
            out_of_model_items=(),
            warnings=(),
        )

    merged_model_labels = _dedupe_preserve_order(
        existing_model_labels + bundle.required_verdict_label_texts
    )
    merged_verdict_labels = _dedupe_preserve_order(
        existing_verdict_labels + bundle.all_verdict_notices
    )

    require_fluid_model_labels(
        merged_model_labels + merged_verdict_labels,
        bundle.out_of_model_items,
        has_water=True,
        added_mass_enabled=added_mass_enabled,
        visual_waves_enabled=visual_waves_enabled,
        non_natural_planet_liquid=bool(bundle.non_natural_liquid_notices),
    )

    model_updates: dict[str, Any] = {}
    if hasattr(verdict, "model_labels"):
        model_updates["model_labels"] = merged_model_labels
    if hasattr(verdict, "labels"):
        model_updates["labels"] = merged_verdict_labels
    if hasattr(verdict, "out_of_scope"):
        model_updates["out_of_scope"] = _dedupe_preserve_order(
            tuple(getattr(verdict, "out_of_scope")) + bundle.out_of_model_codes
        )

    updated_verdict = verdict.model_copy(update=model_updates)
    return VerdictFluidDisclosureReport(
        verdict=updated_verdict,
        bundle=bundle,
        model_labels=merged_model_labels,
        verdict_labels=merged_verdict_labels,
        out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
        out_of_model_items=bundle.out_of_model_items,
        warnings=bundle.non_natural_liquid_notices,
    )


__all__ = [
    "FLUID_ADDED_MASS_DISABLED_DETAIL",
    "FLUID_ADDED_MASS_ENABLED_DETAIL",
    "FLUID_ADDED_MASS_LABEL",
    "FLUID_BUOYANCY_LABEL",
    "FLUID_DRAG_APPROX_DETAIL",
    "FLUID_HYDROSTATICS_APPROX_DETAIL",
    "FLUID_OUT_OF_MODEL_DETAILS",
    "FLUID_OUT_OF_MODEL_HEADING",
    "FLUID_OUT_OF_MODEL_ITEMS",
    "FLUID_OUT_OF_MODEL_SUMMARY",
    "FLUID_OUT_OF_MODEL_SUMMARY_PREFIX",
    "FLUID_VISUAL_WAVES_LABEL",
    "FLUID_VISUAL_WAVES_NOTICE",
    "FLUID_WATER_DRAG_LABEL",
    "FluidLabelDisclosureError",
    "FluidLiquidProvenanceNote",
    "FluidModelLabel",
    "FluidModelLabelBundle",
    "FluidModelLabelCategory",
    "FluidModelLabelKind",
    "FluidOutOfModelDisclosure",
    "VerdictFluidDisclosureReport",
    "attach_fluid_disclosures_to_verdict",
    "build_fluid_model_labels",
    "fluid_out_of_model_disclosures",
    "require_fluid_model_labels",
]
