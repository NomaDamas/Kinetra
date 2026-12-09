"""CB-09b Demo Halo: naval duel of two kinetic boats in Earth seawater (issue #338).

Reproducible S2 combat + fluid Halo harness:

    bundle = build_cb09b_naval_duel_halo()
    report = verify_cb09b_naval_duel_halo(bundle)

What runs (real MuJoCo, no synthetic numbers):

1. **Two original boats** (`build_cb09b_naval_boat`): a buoyant box hull with a stern thruster and a breakable bow
   fender welded on its bow (`break_threshold` [N], 사용자 선언). No launcher, projectile, or armor-plate part exists in
   either design; the only damage path is ramming contact and joint break (game-level kinetic/structural combat).
2. **Earth seawater basin**: planet constants come from `data/bodies/earth.json` (`load_body`) and the liquid from
   `data/liquids/seawater.json` (`resolve_planetary_liquid("earth", "seawater")`). No gravity or liquid-density literal
   exists in this module; hull densities are declared as ratios of the loaded seawater density.
3. **Naval duel session** (`NavalDuelSession`): the CB-06 `PvpArenaSession` arena (one MuJoCo world, namespaced
   players, break attribution, cross-player contact log, H1 `PlatformTag`, trajectory hash) stepped together with
   FL-03a buoyancy, FL-03b water drag (air drag above the waterline included), and FL-03c added mass. Fluid wrenches
   are evaluated once per public tick and held over the 16 break-refinement substeps (`NAVAL_FLUID_FORCE_HOLD_LABEL`,
   disclosed on every result and in the Halo captions).
4. **Honest verdict (V1)**: `run_combat_verdict` with the naval session as its match runner. Per-side hull density
   assumptions and the shared planet `ground_friction` row are shaken by CB-06d; the FL-05a fluid rows
   (`fluid_liquid_density`, `fluid_drag_scale`, `fluid_added_mass_scale`) are sampled per match from their own
   `derive_seed(seed, "assumption", key)` streams and recorded. The verdict carries 95% Wilson CIs for A/B/draw rates and
   the 95% Tango CI of the win-rate difference. The nominal duel replay is labelled "1회 실행. 판정이 아닙니다".
5. **Halo (V4)**: CB-07c `CombatHaloRenderer` 4-segment captions with the locked, non-removable
   `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` disclaimer in every segment, extended with FL-04b fluid labels and
   out-of-model disclosures, L0 hydrostatics per boat, fluid assumption badges, uniform-gravity label, and H1 platform
   tag. Export passes `validate_combat_halo_export`. Presentation edits never change the recorded trajectory hash.
6. **Share link**: GD-05 recorded-replay link carrying the duel trajectory and a verdict summary in which a "met"
   sample means "A 진영(p1) 승리" (so `p_success` is A's win rate with its Wilson CI).

Safety line (`docs/process/combat-safety-line.md`): game-level kinetic/structural combat only. No explosives, warheads,
fuzes, guidance, or real weapons; no CAD/BOM/spec export of combat parts (this harness exports none, and both boats
carry zero combat-category parts).
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import asdict
from typing import Annotated, Any, Literal

import mujoco
import numpy as np
from kinetra_core import (
    BADGE_LABEL_KO,
    ActuatorKind,
    Assumption,
    Badge,
    Frame,
    PlatformTag,
    Project,
    TrajectoryComparison,
    check_placement,
    compare_trajectories,
    load_body,
    load_liquid,
    project_hash,
)
from kinetra_core.break_window import BREAK_LOAD_WINDOW, MAX_TIMESTEP_S
from kinetra_core.export_policy import COMBAT_PART_CATEGORIES, has_real_weapon_designation, infer_part_category
from kinetra_core.frames import MAX_SEED
from kinetra_core.liquid_guard import resolve_planetary_liquid
from kinetra_engine.compiler import (
    BreakWatch,
    DriveRuntime,
    ThrustRun,
    TimestepSensitivity,
    build_body_tree,
    carry_state,
    release,
    to_mjcf,
)
from kinetra_engine.compiler.gravity_label import GRAVITY_OUT_OF_MODEL_ITEM, UNIFORM_GRAVITY_LABEL
from kinetra_engine.export.share_link import (
    ClientRuntime,
    ReplayMode,
    ReplayUrls,
    ShareLinkCodec,
    ShareLinkPayload,
    VerdictEvidenceRef,
)
from kinetra_engine.fluid.added_mass import AddedMassRuntime, SubmergenceMode, compile_added_mass
from kinetra_engine.fluid.buoyancy import BuoyancyRuntime, WaterColumn, compile_buoyancy
from kinetra_engine.fluid.hydrostatics import hydrostatics
from kinetra_engine.fluid.model_labels import (
    FLUID_OUT_OF_MODEL_HEADING,
    FLUID_OUT_OF_MODEL_SUMMARY,
    FluidLabelDisclosureError,
    build_fluid_model_labels,
    require_fluid_model_labels,
)
from kinetra_engine.fluid.water_drag import WaterDragRuntime, compile_water_drag
from kinetra_engine.parts import PartCache
from kinetra_engine.pvp.halo import (
    COMBAT_HALO_DISCLAIMER,
    COMBAT_HALO_L3_EMPTY_LABEL,
    COMBAT_HALO_VERDICT_LOCK_REASON,
    FORBIDDEN_COMBAT_HALO_PHRASES,
    CaptionRole,
    CombatHaloCaptionCue,
    CombatHaloCaptionLine,
    CombatHaloExportBundle,
    CombatHaloPackage,
    CombatHaloRenderConfig,
    CombatHaloRenderer,
    HaloSegmentId,
    audit_combat_halo_package,
    format_platform_summary,
    serialize_combat_captions_srt,
    serialize_combat_captions_vtt,
    validate_combat_halo_export,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    MIN_PVP_SERIES_RUNS,
    PlayerSlot,
    PvpBreakEvent,
    PvpError,
    PvpMatchConfig,
    PvpMatchResult,
    PvpTerminationReason,
    SpawnTransform,
)
from kinetra_engine.pvp.session import PvpArenaSession, PvpTickUpdate
from kinetra_engine.pvp.verdict import CombatVerdict, run_combat_verdict
from kinetra_engine.run.contacts import ContactWatch
from kinetra_engine.run.preview import commands_at
from pydantic import BaseModel, ConfigDict, Field

from .halo_fl05c import (
    FORBIDDEN_HALO_PHRASES,
    PREVIEW_NOT_VERDICT_LABEL,
    SAMPLE_OF_MANY_LABEL,
    _compute_frames_digest,
)
from .mc import sample_assumptions
from .water_verdict import (
    FLUID_ADDED_MASS_SCALE_KEY,
    FLUID_DRAG_SCALE_KEY,
    FLUID_LIQUID_DENSITY_KEY,
    WATER_FLUID_APPROXIMATION_LABEL,
    HydrostaticPrecheckSummary,
    WaterVerdictConfig,
    _scale_water_columns,
    _scale_water_drag,
    build_earth_water_basin,
    fluid_model_labels,
    water_verdict_assumptions,
)

# ---------------------------------------------------------------------------
# Canonical CB-09b constants (badge: 기본값 / 사용자 선언; zero gravity or liquid-density literals)
# ---------------------------------------------------------------------------

CB09B_EPISODE_ID: Literal["cb09b-halo-naval-duel"] = "cb09b-halo-naval-duel"
CB09B_SCHEMA_VERSION: Literal[1] = 1
CB09B_PLANET: Literal["earth"] = "earth"
CB09B_LIQUID_ID: Literal["seawater"] = "seawater"
CB09B_BASIN_ID: Literal["earth-seawater-duel-basin"] = "earth-seawater-duel-basin"
CB09B_SHARE_PROJECT_ID: Literal["cb09b-naval-duel"] = "cb09b-naval-duel"
CB09B_TITLE: str = "해상 대결 Halo: 배 두 척, 지구 바다"

DEFAULT_CB09B_SEED: int = 20261209
DEFAULT_CB09B_N_RUNS: int = 4
DEFAULT_CB09B_DURATION_S: float = 2.0
"""Simulated duel time limit [s]; the ramming break normally ends the duel well before it."""
DEFAULT_CB09B_TIMESTEP_S: float = MAX_TIMESTEP_S
DEFAULT_CB09B_SPAWN_DISTANCE_M: float = 2.3
"""Centre-to-centre spawn distance [m] (bow fenders start 0.6 m apart; badge: 기본값)."""

DEFAULT_CB09B_BASIN_LENGTH_M: float = 40.0
DEFAULT_CB09B_BASIN_WIDTH_M: float = 20.0
DEFAULT_CB09B_SURFACE_ELEVATION_M: float = 0.6
DEFAULT_CB09B_BASIN_DEPTH_M: float = 0.6

BOAT_HULL_LENGTH_M: float = 1.5
BOAT_HULL_BEAM_M: float = 0.9
BOAT_HULL_HEIGHT_M: float = 0.4
BOW_FENDER_LENGTH_M: float = 0.2
BOW_FENDER_WIDTH_M: float = 0.75
BOW_FENDER_HEIGHT_M: float = 0.32
BOW_FENDER_DENSITY_RATIO: float = 0.35
"""Bow fender density as a fraction of the loaded seawater density (사용자 선언)."""
HULL_DENSITY_REL_SPREAD: float = 0.05
"""±5% layup tolerance on the declared hull density (badge: 추정)."""

BOAT_A_HULL_DENSITY_RATIO: float = 0.48
BOAT_A_RATED_THRUST_N: float = 1200.0
BOAT_A_BOW_BREAK_THRESHOLD_N: float = 4500.0
BOAT_B_HULL_DENSITY_RATIO: float = 0.42
BOAT_B_RATED_THRUST_N: float = 1050.0
BOAT_B_BOW_BREAK_THRESHOLD_N: float = 1400.0

P1_DISPLAY_NAME: str = "진영 A (p1)"
P2_DISPLAY_NAME: str = "진영 B (p2)"

DEFAULT_CB09B_QUESTION_TEXT: str = (
    "지구 바다에서 배 두 척이 정면으로 들이받으면 어느 쪽 뱃머리 결합부가 먼저 풀릴까?"
)

DEFAULT_CB09B_SEGMENT_DURATIONS_S: Mapping[str, float] = {
    "question": 5.0,
    "attempt": 12.0,
    "verdict_reveal": 8.0,
    "end_card": 5.0,
}
DEFAULT_CB09B_CAMERA_PRESETS: Mapping[str, str] = {
    "question": "preset-orbit",
    "attempt": "preset-follow",
    "verdict_reveal": "preset-fixed",
    "end_card": "preset-fixed",
}

NAVAL_FLUID_FORCE_HOLD_LABEL: str = (
    "근사: 유체 힘(부력·수중 항력)은 공개 시간 간격마다 계산해 결합부 파단 세분 단계 동안 유지"
)
"""Disclosure of the per-public-tick fluid wrench evaluation inside the 16-substep break refinement."""

ORIGINAL_BOATS_NOTICE: str = (
    "자체 제작 보트 두 척(상표·군 표장·실존 무기 명칭 없음): 부유 선체 박스, 선미 추력기, 뱃머리 완충 블록만 쓴다"
)
SHARE_VERDICT_MAPPING_LABEL: str = "공유 링크 판정 요약: 성공 = A 진영(p1) 승리, 실패 = B 승리 또는 무승부"
V4_TRAJECTORY_MATCH_NOTICE: str = "궤적 해시 같음 · 연출은 시뮬 궤적을 바꾸지 않았습니다"
V4_TRAJECTORY_MISMATCH_NOTICE: str = "내보내기를 막았습니다: 편집 전후 궤적 해시가 다릅니다"

CB09B_BLOCKED_POINTS: tuple[str, ...] = (
    "PvpArenaSession은 유체 층(부력·수중 항력·부가질량)을 돌리지 않아, CB-09b 하네스가 같은 대결 루프에 "
    "FL-03a/b/c 런타임을 결합했다",
    "결합부 파단 세분 단계(16단계)마다 유체 힘을 다시 계산하면 대결 한 판이 수십 초 걸려, 유체 힘을 공개 시간 "
    "간격마다 계산해 세분 단계 동안 유지했다(라벨로 공시)",
    "CB-06d 판정기는 프로젝트 가정만 흔들어, 유체 가정(FL-05a)은 하네스가 같은 시드 규칙으로 표본을 뽑아 기록했다",
    "영상 파일 렌더와 공개 여부는 창업자 몫이다: 이 하네스는 자막(SRT·WebVTT)·엔드카드·플레이 페이지·공유 링크까지 만든다",
)

_UNSTABLE = (mujoco.mjtWarning.mjWARN_BADQPOS, mujoco.mjtWarning.mjWARN_BADQVEL, mujoco.mjtWarning.mjWARN_BADQACC)
_CONTACT_ATTRIBUTION_LOOKBACK_TICKS = 25
"""Recent-contact lookback [public ticks] for `recent_opponent_contact`, same window as `PvpArenaSession` (기본값)."""

_BOAT_SOURCE_REF = (
    "Kinetra CB-09b naval duel demo boat (original declared game geometry; not a measured vessel)"
)
_DECLARED_BY = "kinetra-cb09b-demo"
_DECLARED_AT = "2026-12-09T00:00:00Z"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _dedupe(items: Sequence[str]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(i for i in items if i))


def _find_forbidden(texts: Sequence[str]) -> tuple[str, ...]:
    hits: list[str] = []
    for phrase in (*FORBIDDEN_COMBAT_HALO_PHRASES, *FORBIDDEN_HALO_PHRASES):
        folded = phrase.casefold()
        if phrase not in hits and any(folded in t.casefold() for t in texts):
            hits.append(phrase)
    return tuple(hits)


# ---------------------------------------------------------------------------
# Boat designs (original, declared; hull density from the loaded seawater density)
# ---------------------------------------------------------------------------


def build_cb09b_naval_boat(
    *,
    hull_density_ratio: float,
    rated_thrust_n: float,
    bow_break_threshold_n: float,
    liquids_directory: Any = None,
) -> Project:
    """One original naval duel boat on Earth: buoyant hull + stern thruster + breakable bow fender.

    `hull_density_ratio` is the declared hull density as a fraction of `load_liquid("seawater")` (so no density literal
    is written); the hull density row is an assumption shaken ±`HULL_DENSITY_REL_SPREAD` (추정) in the verdict.
    """
    if not (0.0 < hull_density_ratio < 1.0):
        raise ValueError(f"hull_density_ratio must be in (0, 1) so the hull floats, got {hull_density_ratio}")
    if rated_thrust_n <= 0.0 or bow_break_threshold_n <= 0.0:
        raise ValueError("rated_thrust_n and bow_break_threshold_n must be > 0")
    rho_sw = load_liquid(CB09B_LIQUID_ID, directory=liquids_directory).density.value
    rho_hull = rho_sw * hull_density_ratio
    rho_fender = rho_sw * BOW_FENDER_DENSITY_RATIO
    src = {"ref": _BOAT_SOURCE_REF, "declared_by": _DECLARED_BY, "declared_at": _DECLARED_AT}

    def q(value: float, unit: str) -> dict[str, Any]:
        return {"value": value, "unit": unit, "badge": "declared", "source": src}

    def ax(v: float) -> dict[str, Any]:
        return {"offset": v, "terms": []}

    def pos(x: float, y: float, z: float) -> dict[str, Any]:
        return {"x": ax(x), "y": ax(y), "z": ax(z)}

    s = math.sqrt(0.5)
    exhaust_aft = {"x": 0.0, "y": -s, "z": 0.0, "w": s}
    face_fwd = {"x": 0.0, "y": s, "z": 0.0, "w": s}
    face_aft = {"x": 0.0, "y": -s, "z": 0.0, "w": s}
    ident = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
    half_len = 0.5 * BOAT_HULL_LENGTH_M
    half_fender = 0.5 * BOW_FENDER_LENGTH_M
    rest_z = 0.5 * BOAT_HULL_HEIGHT_M

    def snap(sid: str, kind: str, accepts: list[str], at: dict[str, Any], ori: dict[str, float]) -> dict[str, Any]:
        return {"id": sid, "kind": kind, "accepts": accepts, "badge": "declared", "source": src, "position": at, "orientation": ori}

    def box(cid: str, sx: float, sy: float, sz: float) -> dict[str, Any]:
        return {
            "badge": "declared",
            "source": src,
            "components": [
                {
                    "id": cid,
                    "operation": "add",
                    "primitive": {"kind": "box", "size_x": ax(sx), "size_y": ax(sy), "size_z": ax(sz)},
                    "position": pos(0.0, 0.0, 0.0),
                }
            ],
        }

    hull_part = {
        "id": "duel-hull",
        "name": "Duel Boat Hull (original)",
        "role": "thruster",
        "parameters": [],
        "snap_points": [
            snap("nozzle", "nozzle", [], pos(-half_len, 0.0, 0.0), exhaust_aft),
            snap("bow-mount", "face", ["face"], pos(half_len, 0.0, 0.0), face_fwd),
        ],
        "specs": [
            {"name": "propellant_flow", **q(0.01, "kg/s")},
            {"name": "rated_thrust", **q(rated_thrust_n, "N")},
        ],
        "curves": [
            {
                "name": "thrust",
                "curve": {
                    "badge": "declared",
                    "source": src,
                    "x_unit": "s",
                    "y_unit": "N",
                    "points": [
                        {"x": 0.0, "y": 0.0},
                        {"x": 0.05, "y": rated_thrust_n},
                        {"x": 10.0, "y": rated_thrust_n},
                    ],
                },
            }
        ],
        "shape": box("hull", BOAT_HULL_LENGTH_M, BOAT_HULL_BEAM_M, BOAT_HULL_HEIGHT_M),
    }
    fender_part = {
        "id": "bow-fender",
        "name": "Bow Fender Block (original)",
        "parameters": [],
        "snap_points": [snap("hull-mount", "face", ["face"], pos(-half_fender, 0.0, 0.0), face_aft)],
        "shape": box("fender", BOW_FENDER_LENGTH_M, BOW_FENDER_WIDTH_M, BOW_FENDER_HEIGHT_M),
    }
    return Project.model_validate(
        {
            "design": {
                "materials": [
                    {
                        "id": "duel-hull-composite",
                        "name": "Duel Hull Composite",
                        "density": q(rho_hull, "kg/m^3"),
                        "yield_strength": q(3.5e7, "Pa"),
                        "elastic_modulus": q(2.5e9, "Pa"),
                        "friction": q(0.35, "1"),
                    },
                    {
                        "id": "bow-fender-foam",
                        "name": "Bow Fender Foam Composite",
                        "density": q(rho_fender, "kg/m^3"),
                        "yield_strength": q(2.5e7, "Pa"),
                        "elastic_modulus": q(2.0e9, "Pa"),
                        "friction": q(0.35, "1"),
                    },
                ],
                "parts": [hull_part, fender_part],
                "instances": [
                    {
                        "id": "hull-1",
                        "part": "duel-hull",
                        "material": "duel-hull-composite",
                        "pose": {"badge": "declared", "source": src, "position": {"x": 0.0, "y": 0.0, "z": rest_z}, "orientation": ident},
                    },
                    {
                        "id": "fender-1",
                        "part": "bow-fender",
                        "material": "bow-fender-foam",
                        "pose": {
                            "badge": "declared",
                            "source": src,
                            "position": {"x": half_len + half_fender, "y": 0.0, "z": rest_z},
                            "orientation": ident,
                        },
                    },
                ],
                "joints": [
                    {
                        "id": "bow-weld",
                        "kind": "fixed",
                        "a": {"instance": "hull-1", "snap_point": "bow-mount"},
                        "b": {"instance": "fender-1", "snap_point": "hull-mount"},
                        "break_threshold": q(bow_break_threshold_n, "N"),
                    }
                ],
                "actuators": [{"id": "stern-thruster", "kind": "thruster", "instance": "hull-1"}],
                "schedule": {
                    "entries": [
                        {
                            "type": "actuate",
                            "id": "ram-burn",
                            "actuator": "stern-thruster",
                            "start": 0.0,
                            "end": 10.0,
                            "command": 1.0,
                            "badge": "declared",
                            "source": src,
                        }
                    ]
                },
            },
            "world": {"planet": CB09B_PLANET, "terrain_props": []},
            "assumptions": {
                "assumptions": [
                    {
                        "key": "hull_density",
                        "label": "선체 복합재 밀도",
                        "value": q(rho_hull, "kg/m^3"),
                        "distribution": {
                            "kind": "uniform",
                            "low": rho_hull * (1.0 - HULL_DENSITY_REL_SPREAD),
                            "high": rho_hull * (1.0 + HULL_DENSITY_REL_SPREAD),
                            "badge": "estimate",
                            "source": {
                                "ref": "CB-09b estimate: ±5% composite layup density tolerance around the declared hull density",
                            },
                        },
                        "confidence": "med",
                        "editable": True,
                        "binding": {
                            "kind": "material_property",
                            "material": "duel-hull-composite",
                            "property": "density",
                        },
                    }
                ]
            },
        }
    )


def build_cb09b_naval_boats(*, liquids_directory: Any = None) -> tuple[Project, Project]:
    """The canonical A (p1, sturdy bow) and B (p2, lighter bow) duel boats."""
    a = build_cb09b_naval_boat(
        hull_density_ratio=BOAT_A_HULL_DENSITY_RATIO,
        rated_thrust_n=BOAT_A_RATED_THRUST_N,
        bow_break_threshold_n=BOAT_A_BOW_BREAK_THRESHOLD_N,
        liquids_directory=liquids_directory,
    )
    b = build_cb09b_naval_boat(
        hull_density_ratio=BOAT_B_HULL_DENSITY_RATIO,
        rated_thrust_n=BOAT_B_RATED_THRUST_N,
        bow_break_threshold_n=BOAT_B_BOW_BREAK_THRESHOLD_N,
        liquids_directory=liquids_directory,
    )
    return a, b


# ---------------------------------------------------------------------------
# Naval duel session: PvP arena + FL-03a/b/c fluid runtimes in one MuJoCo world
# ---------------------------------------------------------------------------


class NavalDuelSession(PvpArenaSession):
    """`PvpArenaSession` stepped in water: buoyancy, water drag (with air drag above the waterline), and added mass.

    Per public tick: added mass is updated, then the buoyancy + water-drag wrench is evaluated once on the current
    state and held over the break-refinement substeps (`NAVAL_FLUID_FORCE_HOLD_LABEL`). Separators and live manual
    controls are not part of this demo (no separator may exist; recorded controls are replayed as in the arena session).
    """

    def __init__(
        self,
        p1_project: Project,
        p2_project: Project,
        *,
        waters: Sequence[WaterColumn],
        config: PvpMatchConfig | None = None,
        p1_spawn: SpawnTransform | None = None,
        p2_spawn: SpawnTransform | None = None,
        drag_scale: float = 1.0,
        added_mass_enabled: bool = True,
        added_mass_scale: float = 1.0,
        added_mass_mode: SubmergenceMode = "full_submergence",
        rotational_damping: bool = True,
        cache: PartCache | None = None,
    ) -> None:
        super().__init__(p1_project, p2_project, config=config, p1_spawn=p1_spawn, p2_spawn=p2_spawn, cache=cache)
        if self.arena.separators:
            raise PvpError("naval duel harness does not model separators; remove separator parts from both boats")
        if not waters:
            raise PvpError("naval duel requires at least one water column")
        self.waters: tuple[WaterColumn, ...] = tuple(waters)
        tree = self.arena.tree
        self._buoyancy = compile_buoyancy(tree, self.waters)
        self._water_drag = _scale_water_drag(
            compile_water_drag(tree, self.waters, rotational_damping=rotational_damping), drag_scale
        )
        self.added_mass_active = added_mass_enabled and added_mass_scale > 0.0
        self._added_mass = compile_added_mass(
            tree,
            self.waters,
            enabled=self.added_mass_active,
            mode=added_mass_mode,
            scale=added_mass_scale if self.added_mass_active else 0.0,
        )
        self.fluid_parameters: dict[str, Any] = {
            "waters": [asdict(w) for w in self.waters],
            "drag_scale": float(drag_scale),
            "added_mass_active": self.added_mass_active,
            "added_mass_scale": float(added_mass_scale) if self.added_mass_active else 0.0,
            "added_mass_mode": added_mass_mode,
            "rotational_damping": rotational_damping,
            "fluid_force_update": "per_public_tick",
        }
        self.fluid_labels: tuple[str, ...] = fluid_model_labels(self.waters, added_mass_enabled=self.added_mass_active)
        self.frames: list[Frame] = []

    def _decorate(self, result: PvpMatchResult) -> PvpMatchResult:
        labels = _dedupe((*result.labels, *self.fluid_labels, NAVAL_FLUID_FORCE_HOLD_LABEL, UNIFORM_GRAVITY_LABEL))
        replay = _sha256({"pvp_replay_hash": result.replay_hash, "fluid": self.fluid_parameters})
        return result.model_copy(update={"labels": labels, "replay_hash": replay})

    def __iter__(self) -> Iterator[PvpTickUpdate]:
        if self._iterated:
            raise RuntimeError("a NavalDuelSession is iterated once")
        self._iterated = True

        model = self._model
        data = mujoco.MjData(model)
        tree = self.arena.tree
        drive_spec = self.arena.drives
        drives = DriveRuntime(model, drive_spec)
        thrust = ThrustRun(self.arena.thrust, model, data)
        buoy = BuoyancyRuntime(model, self._buoyancy)
        wdrag = WaterDragRuntime(model, self._water_drag)
        amass = AddedMassRuntime(model, self._added_mass)
        watch = BreakWatch(tree, model, BREAK_LOAD_WINDOW.value.value)
        sensitivity = TimestepSensitivity(model, public_timestep_s=self.timestep_s) if watch.joints else None
        contacts = ContactWatch(model)
        design, dt, every = tree.design, self.timestep_s, self.frame_every_ticks

        all_breaks: list[PvpBreakEvent] = []
        broken: dict[PlayerSlot, int] = {PlayerSlot.P1: 0, PlayerSlot.P2: 0}
        pairs: set[tuple[str, str]] = set()
        first_contact: list[int | None] = [None]
        last_contact: list[int | None] = [None]
        contact_count: list[int] = [0]

        def released(joints: list[str]) -> None:
            nonlocal tree, drive_spec, model, data
            tree, drive_spec = release(tree, joints), drive_spec.without_joints(joints)
            new_model = mujoco.MjModel.from_xml_string(
                to_mjcf(
                    tree,
                    name=self.config.match_id,
                    drives=drive_spec,
                    ground_friction=self._ground_friction,
                    timestep_s=self._internal_dt,
                )
            )
            data = carry_state(model, data, new_model)
            model = new_model
            drives.rebind(model, drive_spec)
            thrust.rebind(model, data)
            buoy.rebind(model)
            wdrag.rebind(model)
            amass.rebind(model)
            watch.bind(tree, model)
            contacts.bind(model)
            self._follow(model)

        def fluid_wrench() -> np.ndarray:
            amass.update(data)
            mujoco.mj_forward(model, data)
            base = data.xfrc_applied.copy()
            wdrag.apply(data)
            buoy.apply(data)
            delta = data.xfrc_applied - base
            buoy.restore(data)
            wdrag.restore(data)
            return delta

        def finish(last_tick: int, termination: PvpTerminationReason, traj_hex: str | None) -> None:
            result = self._finalize(
                last_tick=last_tick,
                termination=termination,
                all_breaks=all_breaks,
                broken_by_victim=broken,
                first_contact_tick=first_contact[0],
                contact_ticks=contact_count[0],
                cross_contact_pairs=pairs,
                trajectory_hash_hex=traj_hex,
                sensitivity=sensitivity,
                model=model,
            )
            self._result = self._decorate(result)

        active: dict[str, float] = {}
        events: list[dict] = []
        frame_breaks: list[PvpBreakEvent] = []

        self._drain_controls(0, active, events)
        trajectory = hashlib.sha256(data.qpos.tobytes())
        events.extend(contacts.events(model, data, 0))
        self._record_cross_player_contacts(model, data, 0, pairs, last_contact, first_contact, contact_count)
        frame0 = self._frame(data, 0, events)
        events = []
        self.frames.append(frame0)
        yield PvpTickUpdate(frame=frame0, breaks=(), envelopes=self._build_envelopes(0, (), final=self.end_tick == 0))

        for tick in range(1, self.end_tick + 1):
            self._drain_controls(tick, active, events)
            motor_overrides = {
                ch: v for ch, v in active.items() if self.arena.actuator_kinds[ch] is ActuatorKind.MOTOR
            }
            thruster_overrides = {
                ch: v for ch, v in active.items() if self.arena.actuator_kinds[ch] is ActuatorKind.THRUSTER
            }
            delta = fluid_wrench()
            tick_breaks: list[PvpBreakEvent] = []

            for substep in range(self._substeps):
                step_time = ((tick - 1) * self._substeps + substep) * self._internal_dt
                cmds = commands_at(design, step_time)
                if motor_overrides:
                    cmds = {**cmds, **motor_overrides}
                drives.apply(data, cmds, self._internal_dt)
                thrust.begin_step(step_time, overrides=thruster_overrides or None)
                mujoco.mj_step1(model, data)
                saved = data.xfrc_applied.copy()
                data.xfrc_applied += delta
                mujoco.mj_step2(model, data)
                over = watch.over(model, data)
                if sensitivity is not None and watch.joints:
                    sensitivity.observe(model, data)
                data.xfrc_applied[:] = saved
                thrust.end_step()

                if any(data.warning[w].number for w in _UNSTABLE) or not np.isfinite(data.qpos).all():
                    finish(tick - 1, PvpTerminationReason.SIMULATION_FAILED, None)
                    return

                if over:
                    self._record_cross_player_contacts(
                        model, data, tick, pairs, last_contact, first_contact, contact_count
                    )
                    if sensitivity is not None:
                        sensitivity.observe_breaks(over)
                    released([o.joint for o in over])
                    for o in over:
                        victim = self.arena.joint_owner[o.joint]
                        recent = (
                            last_contact[0] is not None
                            and (tick - last_contact[0]) <= _CONTACT_ATTRIBUTION_LOOKBACK_TICKS
                        )
                        bev = PvpBreakEvent(
                            tick=tick,
                            sim_time_s=tick * dt,
                            victim=victim,
                            attacker=victim.opponent,
                            joint_id=self.arena.joint_original_id[o.joint],
                            arena_joint_id=o.joint,
                            child_body=o.body,
                            load_n=o.load,
                            threshold_n=o.threshold,
                            recent_opponent_contact=recent,
                        )
                        tick_breaks.append(bev)
                        all_breaks.append(bev)
                        frame_breaks.append(bev)
                        broken[victim] += 1
                        events.append(
                            {
                                "kind": "break",
                                "tick": tick,
                                "reason": "over_threshold",
                                "joint": o.joint,
                                "load": {"value": o.load, "unit": "N"},
                                "threshold": {"value": o.threshold, "unit": "N"},
                            }
                        )
                    delta = fluid_wrench()

            events.extend(contacts.events(model, data, tick))
            self._record_cross_player_contacts(model, data, tick, pairs, last_contact, first_contact, contact_count)
            trajectory.update(data.qpos.tobytes())

            early = self._check_termination(broken)
            final = tick == self.end_tick or early is not None
            if final or tick % every == 0 or tick_breaks:
                frame = self._frame(data, tick, events)
                self.frames.append(frame)
                envelopes = self._build_envelopes(tick, tuple(frame_breaks), final=final)
                yield PvpTickUpdate(frame=frame, breaks=tuple(frame_breaks), envelopes=envelopes)
                events = []
                frame_breaks = []

            if early is not None:
                finish(tick, early, trajectory.hexdigest())
                return

        finish(self.end_tick, PvpTerminationReason.DURATION_REACHED, trajectory.hexdigest())


# ---------------------------------------------------------------------------
# Bundle data models
# ---------------------------------------------------------------------------


class CB09bEnvironmentSnapshot(_Strict):
    """Earth + seawater constants exactly as loaded from `data/bodies/earth.json` and `data/liquids/seawater.json`."""

    planet: Literal["earth"] = CB09B_PLANET
    gravity_m_per_s2: _Positive
    gravity_badge: Badge
    gravity_source_ref: str = Field(min_length=1)
    atmosphere_density_kg_per_m3: _NonNegative
    liquid_id: Literal["seawater"] = CB09B_LIQUID_ID
    liquid_density_kg_per_m3: _Positive
    liquid_density_badge: Badge
    liquid_density_source_ref: str = Field(min_length=1)
    liquid_dynamic_viscosity_pa_s: _Positive
    is_natural_surface_liquid: bool
    basin_id: str
    basin_length_m: _Positive
    basin_width_m: _Positive
    basin_surface_elevation_m: _Positive
    basin_depth_m: _Positive


class CB09bSideSummary(_Strict):
    """One boat: design hash, declared numbers, and its L0 hydrostatics precheck (never a verdict)."""

    slot: PlayerSlot
    display_name: str
    project_hash: _Hash
    hull_density_kg_per_m3: _Positive
    rated_thrust_n: _Positive
    bow_break_threshold_n: _Positive
    hydrostatics: HydrostaticPrecheckSummary
    combat_part_ids: tuple[str, ...] = ()
    """Parts in a combat category (launcher/projectile/armor_plate); always empty for CB-09b boats."""


class CB09bFluidAssumptionRow(_Strict):
    """One FL-05a fluid uncertainty row sampled per duel, with V5 badge and source."""

    key: str
    label: str
    nominal: float
    unit: str
    badge: Badge
    badge_label_ko: str
    distribution_kind: str
    low: float | None = None
    high: float | None = None
    source_ref: str = Field(min_length=1)
    sampled_values: tuple[float, ...]


class CB09bHaloManifest(_Strict):
    """Fixed 4-segment Halo manifest: captions (with the locked combat disclaimer) plus recorded-physics hashes."""

    schema_version: Literal[1] = CB09B_SCHEMA_VERSION
    episode_id: Literal["cb09b-halo-naval-duel"] = CB09B_EPISODE_ID
    question_text: str
    total_duration_s: _Positive
    cues: tuple[CombatHaloCaptionCue, ...]
    camera_presets: dict[str, str]
    trajectory_hash: _Hash
    frames_digest: _Hash
    replay_hash: _Hash
    verdict_summary: dict[str, Any]
    platform: PlatformTag
    platform_summary: str
    disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = COMBAT_HALO_DISCLAIMER
    manifest_hash: _Hash


class CB09bRunLog(_Strict):
    """Turnaround and blocked points recorded for the founder (issue #338 DoD 3)."""

    nominal_wall_s: _NonNegative
    verdict_wall_s: _NonNegative
    total_wall_s: _NonNegative
    blocked_points: tuple[str, ...] = CB09B_BLOCKED_POINTS


class CB09bCheckReport(_Strict):
    """Structured V1 / V4 / V5 / H1 / FL-04b / safety-line verification of a CB-09b bundle."""

    passed: bool
    earth_seawater_environment_ok: bool
    real_fluid_duel_ok: bool
    h1_platform_tag_ok: bool
    v1_honest_verdict_ok: bool
    safety_disclaimer_locked_ok: bool
    safety_no_forbidden_ok: bool
    no_combat_part_export_ok: bool
    fl04b_fluid_labels_ok: bool
    v4_trajectory_integrity_ok: bool
    v5_provenance_ok: bool
    share_link_roundtrip_ok: bool
    violations: tuple[str, ...] = ()
    notice: str


class CB09bV4EditAuditReport(_Strict):
    """Presentation-only edit audit (question, durations, cameras) against the recorded duel trajectory."""

    passed: bool
    presentation_changed: bool
    physics_unchanged: bool
    before_manifest_hash: _Hash
    after_manifest_hash: _Hash
    trajectory_hash: _Hash
    notice: str


class CB09bNavalDuelHaloBundle(_Strict):
    """Complete reproducible CB-09b naval duel Halo bundle."""

    schema_version: Literal[1] = CB09B_SCHEMA_VERSION
    episode_id: Literal["cb09b-halo-naval-duel"] = CB09B_EPISODE_ID
    seed: Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
    n_runs: Annotated[int, Field(strict=True, ge=MIN_PVP_SERIES_RUNS)]
    duration_s: _Positive
    timestep_s: _Positive
    spawn_distance_m: _Positive
    added_mass_enabled: bool
    platform: PlatformTag
    environment: CB09bEnvironmentSnapshot
    p1_project: Project
    p2_project: Project
    sides: tuple[CB09bSideSummary, CB09bSideSummary]
    nominal_match: PvpMatchResult
    nominal_frames: tuple[Frame, ...]
    nominal_honesty_label: Literal["1회 실행. 판정이 아닙니다"] = PREVIEW_NOT_VERDICT_LABEL
    combat_verdict: CombatVerdict
    fluid_assumption_table: tuple[Assumption, ...]
    fluid_assumptions: tuple[CB09bFluidAssumptionRow, ...]
    fluid_labels: tuple[str, ...]
    fluid_out_of_model_items: tuple[str, ...]
    out_of_model_heading: str = FLUID_OUT_OF_MODEL_HEADING
    out_of_model_disclosures: tuple[str, ...]
    halo_package: CombatHaloPackage
    export_bundle: CombatHaloExportBundle
    manifest: CB09bHaloManifest
    share_payload: ShareLinkPayload
    share_urls: ReplayUrls
    verification: CB09bCheckReport
    run_log: CB09bRunLog


# ---------------------------------------------------------------------------
# Builders
# ---------------------------------------------------------------------------


def _basin_from_environment(env: CB09bEnvironmentSnapshot) -> WaterColumn:
    """Rebuild the recorded Earth seawater basin (density re-read from `data/liquids/seawater.json`)."""
    return build_earth_water_basin(
        liquid_id=env.liquid_id,
        length=env.basin_length_m,
        width=env.basin_width_m,
        surface_elevation=env.basin_surface_elevation_m,
        depth=env.basin_depth_m,
        x=0.0,
        y=0.0,
        basin_id=env.basin_id,
    )


def _badge_assumptions(fluid_rows: Sequence[Assumption], p1: Project, p2: Project) -> tuple[Assumption, ...]:
    """Assumption rows shown as V5 badges: fluid rows plus each side's rows keyed `p1-<key>` / `p2-<key>` (A / B)."""
    return (
        *fluid_rows,
        *(a.model_copy(update={"key": f"p1-{a.key}", "label": f"A {a.label}"}) for a in p1.assumptions.assumptions),
        *(a.model_copy(update={"key": f"p2-{a.key}", "label": f"B {a.label}"}) for a in p2.assumptions.assumptions),
    )


def _side_summary(
    slot: PlayerSlot,
    display_name: str,
    project: Project,
    basin: WaterColumn,
    cache: PartCache,
) -> CB09bSideSummary:
    design = project.design
    hull_mat = next(m for m in design.materials if m.id == "duel-hull-composite")
    thrust_spec = next(s for p in design.parts for s in p.specs if s.name == "rated_thrust")
    weld = next(j for j in design.joints if j.break_threshold is not None)
    check = hydrostatics(build_body_tree(project, cache), water=basin)
    combat_ids = tuple(p.id for p in design.parts if infer_part_category(p) in COMBAT_PART_CATEGORIES)
    return CB09bSideSummary(
        slot=slot,
        display_name=display_name,
        project_hash=project_hash(project),
        hull_density_kg_per_m3=hull_mat.density.value,
        rated_thrust_n=thrust_spec.value,
        bow_break_threshold_n=weld.break_threshold.value,
        hydrostatics=HydrostaticPrecheckSummary.from_check(check),
        combat_part_ids=combat_ids,
    )


def _fluid_rows(
    rows: Sequence[Assumption],
    draws: Mapping[str, tuple[float, ...]],
) -> tuple[CB09bFluidAssumptionRow, ...]:
    out: list[CB09bFluidAssumptionRow] = []
    for row in rows:
        dist = row.distribution
        out.append(
            CB09bFluidAssumptionRow(
                key=row.key,
                label=row.label,
                nominal=float(row.value.value),
                unit=row.value.unit.value,
                badge=row.value.badge,
                badge_label_ko=BADGE_LABEL_KO[row.value.badge],
                distribution_kind=dist.kind,
                low=getattr(dist, "low", None),
                high=getattr(dist, "high", None),
                source_ref=row.value.source.ref,
                sampled_values=tuple(draws[row.key]),
            )
        )
    return tuple(out)


def _line(line_id: str, role: CaptionRole, text: str, badge: Badge | None = None) -> CombatHaloCaptionLine:
    return CombatHaloCaptionLine(
        line_id=line_id,
        role=role,
        text=text,
        locked=True,
        disableable=False,
        lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
        badge=badge,
        badge_label_ko=None if badge is None else BADGE_LABEL_KO[badge],
    )


def _extra_caption_lines(
    *,
    environment: CB09bEnvironmentSnapshot,
    sides: Sequence[CB09bSideSummary],
    fluid_labels: Sequence[str],
    fluid_rows: Sequence[CB09bFluidAssumptionRow],
    platform: PlatformTag,
) -> dict[HaloSegmentId, tuple[CombatHaloCaptionLine, ...]]:
    env = environment
    question = (
        _line(
            "caption-question-environment",
            CaptionRole.HONESTY_NOTICE,
            (
                f"지구 바다(해수) 수역 · 중력 {env.gravity_m_per_s2:g} m/s^2 ({BADGE_LABEL_KO[env.gravity_badge]}) · "
                f"해수 밀도 {env.liquid_density_kg_per_m3:g} kg/m^3 ({BADGE_LABEL_KO[env.liquid_density_badge]})"
            ),
            Badge.CITE,
        ),
        _line("caption-question-original-boats", CaptionRole.HONESTY_NOTICE, ORIGINAL_BOATS_NOTICE, Badge.DECLARED),
    )
    attempt: list[CombatHaloCaptionLine] = [
        _line(
            "caption-attempt-sample-honesty",
            CaptionRole.HONESTY_NOTICE,
            f"{SAMPLE_OF_MANY_LABEL} · {PREVIEW_NOT_VERDICT_LABEL}",
            Badge.SIM,
        )
    ]
    for side in sides:
        h = side.hydrostatics
        draft = "없음" if h.equilibrium_draft is None else f"{h.equilibrium_draft:.3f} m"
        attempt.append(
            _line(
                f"caption-attempt-hydrostatics-{side.slot.value}",
                CaptionRole.HONESTY_NOTICE,
                (
                    f"{side.display_name} L0 정역학 사전 점검(판정 아님): 부양={'가능' if h.floats else '침몰'}, "
                    f"평형 흘수 {draft}, 최소 경심높이 GM={h.gm_min:.3f} m · 뱃머리 결합 임계 "
                    f"{side.bow_break_threshold_n:g} N (사용자 선언)"
                ),
                Badge.DECLARED,
            )
        )
    attempt.append(_line("caption-attempt-fluid-hold", CaptionRole.HONESTY_NOTICE, NAVAL_FLUID_FORCE_HOLD_LABEL))
    reveal: list[CombatHaloCaptionLine] = [
        _line("caption-verdict-fluid-labels", CaptionRole.HONESTY_NOTICE, " · ".join(fluid_labels)),
        _line("caption-verdict-fluid-out-of-model", CaptionRole.HONESTY_NOTICE, FLUID_OUT_OF_MODEL_SUMMARY),
        _line(
            "caption-verdict-uniform-gravity",
            CaptionRole.HONESTY_NOTICE,
            f"{UNIFORM_GRAVITY_LABEL} · 모델 밖: {GRAVITY_OUT_OF_MODEL_ITEM}",
        ),
    ]
    for row in fluid_rows:
        unit = "" if row.unit == "1" else f" {row.unit}"
        spread = (
            f"U({row.low:g}, {row.high:g})" if row.low is not None and row.high is not None else row.distribution_kind
        )
        reveal.append(
            _line(
                f"caption-verdict-fluid-assumption-{row.key}",
                CaptionRole.ASSUMPTION,
                f"유체 가정 · {row.label}: {row.nominal:g}{unit} ({spread}, {row.badge_label_ko})",
                row.badge,
            )
        )
    reveal.append(
        _line(
            "caption-verdict-platform-tag",
            CaptionRole.PLATFORM_SCOPE,
            format_platform_summary(platform),
        )
    )
    end = (
        _line(
            "caption-end-card-fluid",
            CaptionRole.HONESTY_NOTICE,
            f"{WATER_FLUID_APPROXIMATION_LABEL} · {FLUID_OUT_OF_MODEL_SUMMARY}",
        ),
        _line("caption-end-card-original-boats", CaptionRole.HONESTY_NOTICE, ORIGINAL_BOATS_NOTICE, Badge.DECLARED),
    )
    return {
        HaloSegmentId.QUESTION: question,
        HaloSegmentId.ATTEMPT: tuple(attempt),
        HaloSegmentId.VERDICT_REVEAL: tuple(reveal),
        HaloSegmentId.END_CARD: end,
    }


def _merge_cues(
    cues: Sequence[CombatHaloCaptionCue],
    extra: Mapping[HaloSegmentId, Sequence[CombatHaloCaptionLine]],
) -> tuple[CombatHaloCaptionCue, ...]:
    """Insert the fluid / naval lines before each segment's closing safety disclaimer line."""
    merged: list[CombatHaloCaptionCue] = []
    for cue in cues:
        body = [ln for ln in cue.lines if ln.role is not CaptionRole.SAFETY_DISCLAIMER]
        tail = [ln for ln in cue.lines if ln.role is CaptionRole.SAFETY_DISCLAIMER]
        lines = (*body, *extra.get(cue.segment_id, ()), *tail)
        merged.append(cue.model_copy(update={"lines": lines, "text": "\n".join(ln.text for ln in lines)}))
    return tuple(merged)


def _build_halo(
    *,
    match: PvpMatchResult,
    frames: Sequence[Frame],
    verdict: CombatVerdict,
    environment: CB09bEnvironmentSnapshot,
    sides: Sequence[CB09bSideSummary],
    fluid_labels: Sequence[str],
    fluid_rows: Sequence[CB09bFluidAssumptionRow],
    badge_assumptions: Sequence[Assumption],
    share_url: str,
    question_text: str,
    segment_durations_s: Mapping[str, float] | None,
    camera_presets: Mapping[str, str] | None,
) -> tuple[CombatHaloPackage, CombatHaloExportBundle, CB09bHaloManifest]:
    durations = {**DEFAULT_CB09B_SEGMENT_DURATIONS_S, **(dict(segment_durations_s) if segment_durations_s else {})}
    presets = {**DEFAULT_CB09B_CAMERA_PRESETS, **(dict(camera_presets) if camera_presets else {})}
    renderer = CombatHaloRenderer(
        CombatHaloRenderConfig(
            title=CB09B_TITLE,
            p1_name=P1_DISPLAY_NAME,
            p2_name=P2_DISPLAY_NAME,
            question_text=question_text,
            share_url=share_url,
            segment_durations_s={HaloSegmentId(k): float(v) for k, v in durations.items()},
        )
    )
    base = renderer.render(match, verdict=verdict, frames=frames, assumptions=badge_assumptions)
    extra = _extra_caption_lines(
        environment=environment,
        sides=sides,
        fluid_labels=fluid_labels,
        fluid_rows=fluid_rows,
        platform=match.platform,
    )
    cues = _merge_cues(base.cues, extra)
    end_extra = tuple(ln.text for ln in extra[HaloSegmentId.END_CARD])
    end_card = base.end_card.model_copy(
        update={"lines": (*base.end_card.lines[:-1], *end_extra, base.end_card.lines[-1])}
    )
    audit = audit_combat_halo_package(
        cues=cues,
        end_card=end_card,
        play_page=base.play_page,
        replay=base.replay,
        expected_trajectory_hash=None if match.trajectory is None else match.trajectory.hash,
    )
    if not audit.valid:
        raise PvpError("CB-09b Halo audit failed: " + "; ".join(audit.violations))
    srt = serialize_combat_captions_srt(cues)
    vtt = serialize_combat_captions_vtt(cues)
    package = base.model_copy(
        update={
            "cues": cues,
            "end_card": end_card,
            "srt_subtitles": srt,
            "vtt_subtitles": vtt,
            "audit": audit,
            "content_hash": _sha256(
                {
                    "base_content_hash": base.content_hash,
                    "cues": [(c.cue_id, c.start_s, c.end_s, c.text) for c in cues],
                    "end_card_lines": list(end_card.lines),
                }
            ),
        }
    )
    export = renderer.export(package)

    assert match.trajectory is not None
    frames_digest = _compute_frames_digest(frames)
    verdict_summary = {
        "n_runs": verdict.n_runs,
        "valid_runs": verdict.valid_runs,
        "invalid_runs": verdict.invalid_runs,
        "p1_wins": verdict.p1_wins,
        "p2_wins": verdict.p2_wins,
        "draws": verdict.draws,
        "p1_rate": verdict.p1_rate.model_dump(mode="json"),
        "p2_rate": verdict.p2_rate.model_dump(mode="json"),
        "draw_rate": verdict.draw_rate.model_dump(mode="json"),
        "difference": verdict.difference.model_dump(mode="json"),
        "advantage_label": verdict.advantage_label,
        "ci_method": verdict.ci_method,
    }
    platform_summary = format_platform_summary(match.platform)
    total = round(sum(c.duration_s for c in cues), 6)
    core = {
        "episode_id": CB09B_EPISODE_ID,
        "question_text": question_text,
        "total_duration_s": total,
        "cues": [c.model_dump(mode="json") for c in cues],
        "camera_presets": presets,
        "trajectory_hash": match.trajectory.hash,
        "frames_digest": frames_digest,
        "replay_hash": match.replay_hash,
        "verdict_summary": verdict_summary,
        "platform": match.platform.model_dump(mode="json"),
    }
    manifest = CB09bHaloManifest(
        question_text=question_text,
        total_duration_s=total,
        cues=cues,
        camera_presets=presets,
        trajectory_hash=match.trajectory.hash,
        frames_digest=frames_digest,
        replay_hash=match.replay_hash,
        verdict_summary=verdict_summary,
        platform=match.platform,
        platform_summary=platform_summary,
        manifest_hash=_sha256(core),
    )
    return package, export, manifest


def _share_verdict_ref(verdict: CombatVerdict, p1_hash: str) -> VerdictEvidenceRef:
    """Map a `CombatVerdict` to the GD-05 verdict summary with "met" = A (p1) win (Wilson CI = A's win-rate CI)."""
    rate = verdict.p1_rate
    return VerdictEvidenceRef(
        verdict_hash=_sha256(verdict.model_dump(mode="json")),
        planet=verdict.planet,
        definition_hash=p1_hash,
        goal_hash=_sha256({"goal": "p1_win", "rules_hash": verdict.rules_hash, "p2_project_hash": verdict.p2_project_hash}),
        assumptions_hash=verdict.assumptions_hash,
        duration_s=verdict.duration_s,
        timestep_s=verdict.timestep_s,
        seed=verdict.seed,
        n_samples=verdict.n_runs,
        n_met=verdict.p1_wins,
        n_failed=verdict.p2_wins + verdict.draws,
        n_undetermined=verdict.invalid_runs,
        p_success=rate.rate,
        ci_low=rate.ci_low,
        ci_high=rate.ci_high,
        platform=verdict.platform,
    )


def build_cb09b_naval_duel_halo(
    *,
    seed: int = DEFAULT_CB09B_SEED,
    n_runs: int = DEFAULT_CB09B_N_RUNS,
    duration_s: float = DEFAULT_CB09B_DURATION_S,
    timestep_s: float = DEFAULT_CB09B_TIMESTEP_S,
    spawn_distance_m: float = DEFAULT_CB09B_SPAWN_DISTANCE_M,
    p1_project: Project | None = None,
    p2_project: Project | None = None,
    added_mass_enabled: bool = True,
    question_text: str = DEFAULT_CB09B_QUESTION_TEXT,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
    water_config: WaterVerdictConfig | None = None,
    cache: PartCache | None = None,
) -> CB09bNavalDuelHaloBundle:
    """Run the full CB-09b pipeline: nominal naval duel replay, Monte Carlo combat verdict, and the verified Halo."""
    if isinstance(n_runs, bool) or n_runs < MIN_PVP_SERIES_RUNS:
        raise ValueError(
            f"V1 requires n_runs >= {MIN_PVP_SERIES_RUNS} scheduled duels, got {n_runs}; one duel is never a verdict"
        )
    if not (0 <= seed <= MAX_SEED):
        raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")
    if not math.isfinite(duration_s) or duration_s <= 0.0:
        raise ValueError(f"duration_s must be finite and > 0, got {duration_s!r}")

    t_start = time.perf_counter()
    part_cache = PartCache(max_entries=64) if cache is None else cache
    cfg = water_config or WaterVerdictConfig(added_mass_enabled=added_mass_enabled, timestep_s=timestep_s)
    if p1_project is None or p2_project is None:
        default_a, default_b = build_cb09b_naval_boats()
        p1 = default_a if p1_project is None else p1_project
        p2 = default_b if p2_project is None else p2_project
    else:
        p1, p2 = p1_project, p2_project
    for label, proj in (("p1", p1), ("p2", p2)):
        if proj.world.planet != CB09B_PLANET:
            raise ValueError(f"{label}: CB-09b runs on Earth seawater, got planet {proj.world.planet!r}")
        findings = check_placement(proj)
        if findings:
            raise ValueError(f"{label}: placement check failed: " + "; ".join(f.message for f in findings))

    body = load_body(CB09B_PLANET)
    liquid = resolve_planetary_liquid(CB09B_PLANET, CB09B_LIQUID_ID)
    liquid_ref = load_liquid(CB09B_LIQUID_ID)
    basin = build_earth_water_basin(
        liquid_id=CB09B_LIQUID_ID,
        length=DEFAULT_CB09B_BASIN_LENGTH_M,
        width=DEFAULT_CB09B_BASIN_WIDTH_M,
        surface_elevation=DEFAULT_CB09B_SURFACE_ELEVATION_M,
        depth=DEFAULT_CB09B_BASIN_DEPTH_M,
        x=0.0,
        y=0.0,
        basin_id=CB09B_BASIN_ID,
    )
    environment = CB09bEnvironmentSnapshot(
        gravity_m_per_s2=body.gravity.value,
        gravity_badge=body.gravity.badge,
        gravity_source_ref=body.gravity.source.ref,
        atmosphere_density_kg_per_m3=body.atmosphere_density.value,
        liquid_density_kg_per_m3=liquid.density.value,
        liquid_density_badge=liquid.density.badge,
        liquid_density_source_ref=liquid.density.source.ref,
        liquid_dynamic_viscosity_pa_s=liquid_ref.dynamic_viscosity.value,
        is_natural_surface_liquid=liquid.is_natural_surface_liquid,
        basin_id=basin.id,
        basin_length_m=basin.length,
        basin_width_m=basin.width,
        basin_surface_elevation_m=basin.surface_elevation,
        basin_depth_m=basin.depth,
    )
    sides = (
        _side_summary(PlayerSlot.P1, P1_DISPLAY_NAME, p1, basin, part_cache),
        _side_summary(PlayerSlot.P2, P2_DISPLAY_NAME, p2, basin, part_cache),
    )

    base_config = PvpMatchConfig(
        match_id=f"{CB09B_EPISODE_ID}-nominal",
        duration_s=duration_s,
        seed=seed,
        timestep_s=timestep_s,
        spawn_distance_m=spawn_distance_m,
        face_each_other=True,
    )

    def session_for(
        a: Project, b: Project, config: PvpMatchConfig, waters: Sequence[WaterColumn], drag: float, am: float,
        sp1: SpawnTransform | None = None, sp2: SpawnTransform | None = None,
    ) -> NavalDuelSession:
        return NavalDuelSession(
            a,
            b,
            waters=waters,
            config=config,
            p1_spawn=sp1,
            p2_spawn=sp2,
            drag_scale=drag,
            added_mass_enabled=cfg.added_mass_enabled,
            added_mass_scale=am,
            added_mass_mode=cfg.added_mass_mode,
            rotational_damping=cfg.rotational_damping,
            cache=part_cache,
        )

    # 1. Nominal duel replay (1회 실행, never a verdict)
    t_nom = time.perf_counter()
    nominal_session = session_for(p1, p2, base_config, (basin,), 1.0, 1.0 if cfg.added_mass_enabled else 0.0)
    nominal = nominal_session.run()
    frames = tuple(nominal_session.frames)
    nominal_wall = max(0.0, time.perf_counter() - t_nom)
    if nominal.trajectory is None:
        raise RuntimeError(f"nominal naval duel failed ({nominal.termination.value})")

    # 2. Monte Carlo combat verdict over shaken project + sampled fluid assumptions (real MuJoCo per duel)
    fluid_assumption_rows = water_verdict_assumptions((basin,), config=cfg)
    draws = sample_assumptions(fluid_assumption_rows, n_runs, seed)

    def runner(
        i: int,
        a: Project,
        b: Project,
        config: PvpMatchConfig,
        sp1: SpawnTransform | None,
        sp2: SpawnTransform | None,
        _values: Mapping[str, float],
    ) -> PvpMatchResult:
        waters = _scale_water_columns((basin,), primary_density=draws[FLUID_LIQUID_DENSITY_KEY][i])
        return session_for(
            a, b, config, waters, draws[FLUID_DRAG_SCALE_KEY][i], draws[FLUID_ADDED_MASS_SCALE_KEY][i], sp1, sp2
        ).run()

    t_ver = time.perf_counter()
    verdict = run_combat_verdict(
        p1,
        p2,
        verdict_id=f"{CB09B_EPISODE_ID}-verdict",
        n_runs=n_runs,
        seed=seed,
        base_config=base_config.model_copy(update={"match_id": f"{CB09B_EPISODE_ID}-verdict"}),
        cache=part_cache,
        match_runner=runner,
    )
    verdict_wall = max(0.0, time.perf_counter() - t_ver)

    # 3. FL-04b labels and disclosures
    label_bundle = build_fluid_model_labels(
        (basin,), added_mass_enabled=cfg.added_mass_enabled, visual_waves_enabled=False, planet=CB09B_PLANET
    )
    fluid_labels = _dedupe((*label_bundle.required_verdict_label_texts, NAVAL_FLUID_FORCE_HOLD_LABEL))
    out_of_model = _dedupe((*label_bundle.out_of_model_codes, GRAVITY_OUT_OF_MODEL_ITEM))
    fluid_rows = _fluid_rows(fluid_assumption_rows, draws)

    # 4. Share link (recorded replay; verdict summary "met" = A win)
    codec = ShareLinkCodec()
    share_payload = codec.build_payload(
        p1,
        project_id=CB09B_SHARE_PROJECT_ID,
        origin_runtime=ClientRuntime.WEB,
        replay_mode=ReplayMode.RECORDED_REPLAY,
        verdict=_share_verdict_ref(verdict, sides[0].project_hash),
        trajectory=nominal.trajectory,
        extra_labels=_dedupe(
            (
                COMBAT_HALO_DISCLAIMER,
                SHARE_VERDICT_MAPPING_LABEL,
                f"상대 설계(p2) 해시: {sides[1].project_hash}",
                *fluid_labels,
                FLUID_OUT_OF_MODEL_SUMMARY,
                UNIFORM_GRAVITY_LABEL,
            )
        ),
    )
    share_urls = codec.build_replay_urls(share_payload)

    # 5. Halo package + manifest
    badge_assumptions = _badge_assumptions(fluid_assumption_rows, p1, p2)
    package, export, manifest = _build_halo(
        match=nominal,
        frames=frames,
        verdict=verdict,
        environment=environment,
        sides=sides,
        fluid_labels=fluid_labels,
        fluid_rows=fluid_rows,
        badge_assumptions=badge_assumptions,
        share_url=share_urls.web_url,
        question_text=question_text,
        segment_durations_s=segment_durations_s,
        camera_presets=camera_presets,
    )

    run_log = CB09bRunLog(
        nominal_wall_s=nominal_wall,
        verdict_wall_s=verdict_wall,
        total_wall_s=max(0.0, time.perf_counter() - t_start),
    )
    draft = dict(
        seed=seed,
        n_runs=n_runs,
        duration_s=duration_s,
        timestep_s=timestep_s,
        spawn_distance_m=spawn_distance_m,
        added_mass_enabled=cfg.added_mass_enabled,
        platform=nominal.platform,
        environment=environment,
        p1_project=p1,
        p2_project=p2,
        sides=sides,
        nominal_match=nominal,
        nominal_frames=frames,
        combat_verdict=verdict,
        fluid_assumption_table=tuple(fluid_assumption_rows),
        fluid_assumptions=fluid_rows,
        fluid_labels=fluid_labels,
        fluid_out_of_model_items=label_bundle.out_of_model_codes,
        out_of_model_disclosures=out_of_model,
        halo_package=package,
        export_bundle=export,
        manifest=manifest,
        share_payload=share_payload,
        share_urls=share_urls,
        run_log=run_log,
    )
    placeholder = CB09bCheckReport(
        passed=False,
        earth_seawater_environment_ok=False,
        real_fluid_duel_ok=False,
        h1_platform_tag_ok=False,
        v1_honest_verdict_ok=False,
        safety_disclaimer_locked_ok=False,
        safety_no_forbidden_ok=False,
        no_combat_part_export_ok=False,
        fl04b_fluid_labels_ok=False,
        v4_trajectory_integrity_ok=False,
        v5_provenance_ok=False,
        share_link_roundtrip_ok=False,
        notice="검증 전",
    )
    unverified = CB09bNavalDuelHaloBundle(verification=placeholder, **draft)
    return unverified.model_copy(update={"verification": verify_cb09b_naval_duel_halo(unverified)})


# ---------------------------------------------------------------------------
# Verification, V4 presentation audit, cross-run comparison
# ---------------------------------------------------------------------------


def verify_cb09b_naval_duel_halo(
    bundle: CB09bNavalDuelHaloBundle,
    *,
    manifest: CB09bHaloManifest | None = None,
    share_codec: ShareLinkCodec | None = None,
) -> CB09bCheckReport:
    """Check every V1, V4, V5, H1, FL-04b, and safety-line invariant of a CB-09b bundle (or an edited manifest)."""
    m = bundle.manifest if manifest is None else manifest
    codec = ShareLinkCodec() if share_codec is None else share_codec
    match = bundle.nominal_match
    verdict = bundle.combat_verdict
    violations: list[str] = []

    # 1. Earth seawater environment straight from data files
    body = load_body(CB09B_PLANET)
    sw = load_liquid(CB09B_LIQUID_ID)
    env = bundle.environment
    env_ok = (
        env.gravity_m_per_s2 == body.gravity.value
        and env.atmosphere_density_kg_per_m3 == body.atmosphere_density.value
        and env.liquid_density_kg_per_m3 == sw.density.value
        and env.liquid_density_badge is Badge.CITE
        and env.is_natural_surface_liquid is True
    )
    if not env_ok:
        violations.append("지구 중력·해수 밀도가 data/bodies/earth.json·data/liquids/seawater.json 값과 다르다")

    # 2. Real fluid duel evidence
    fluid_ok = (
        match.trajectory is not None
        and match.termination is not PvpTerminationReason.SIMULATION_FAILED
        and len(bundle.nominal_frames) > 1
        and match.contacts.first_contact_tick is not None
        and all(
            lbl in match.labels
            for lbl in fluid_model_labels((_basin_from_environment(env),), added_mass_enabled=bundle.added_mass_enabled)
        )
        and NAVAL_FLUID_FORCE_HOLD_LABEL in match.labels
        and all(s.hydrostatics.floats and s.hydrostatics.is_verdict is False for s in bundle.sides)
    )
    if not fluid_ok:
        violations.append("명목 해상 대결이 실제 유체 시뮬(접촉·궤적·유체 라벨·L0 부양)을 증명하지 못한다")

    # 3. H1 platform tag consistency
    plat = bundle.platform
    h1_ok = (
        match.platform == plat
        and verdict.platform == plat
        and all(o.platform == plat for o in verdict.outcomes)
        and m.platform == plat
        and bundle.halo_package.verdict_display.platform == plat
        and match.trajectory is not None
        and match.trajectory.platform == plat
    )
    if not h1_ok:
        violations.append("H1 플랫폼 태그가 명목 대결·판정·매니페스트 사이에서 다르다")

    # 4. V1 honest verdict
    v1_ok = (
        verdict.n_runs >= MIN_PVP_SERIES_RUNS
        and verdict.is_statistical_verdict is True
        and verdict.ci_method == "wilson_95"
        and verdict.difference.ci_method == "tango_trinomial_95"
        and match.is_statistical_verdict is False
        and bundle.nominal_honesty_label == PREVIEW_NOT_VERDICT_LABEL
        and GAME_PHYSICS_SAFETY_LABEL in verdict.labels
        and bundle.halo_package.verdict_display.is_statistical_verdict is True
        and len(bundle.fluid_assumptions) > 0
        and all(len(r.sampled_values) == verdict.n_runs for r in bundle.fluid_assumptions)
    )
    if not v1_ok:
        violations.append("V1 판정(다회 실행·Wilson CI·Tango 차이 CI·1회 실행 분리) 조건이 깨졌다")

    # 5. Locked combat disclaimer in every segment + export guard
    cues = m.cues
    seg_ids = tuple(c.segment_id for c in cues)
    disclaimer_ok = seg_ids == tuple(HaloSegmentId) and all(
        any(
            ln.role is CaptionRole.SAFETY_DISCLAIMER
            and ln.text == COMBAT_HALO_DISCLAIMER
            and ln.locked
            and not ln.disableable
            for ln in c.lines
        )
        for c in cues
    )
    disclaimer_ok = disclaimer_ok and all(
        ln.locked and not ln.disableable for c in cues for ln in c.lines if ln.role is not CaptionRole.QUESTION
    )
    try:
        validate_combat_halo_export(bundle.halo_package)
        export_ok = (
            COMBAT_HALO_DISCLAIMER in bundle.export_bundle.caption_srt
            and COMBAT_HALO_DISCLAIMER in bundle.export_bundle.caption_vtt
            and COMBAT_HALO_DISCLAIMER in bundle.export_bundle.end_card_lines
            and COMBAT_HALO_DISCLAIMER in bundle.export_bundle.play_page_html
        )
    except PvpError as exc:
        export_ok = False
        violations.append(f"대결 Halo 내보내기 가드 실패: {exc}")
    disclaimer_ok = disclaimer_ok and export_ok
    if not disclaimer_ok:
        violations.append(f"4개 구간 모두에 잠긴 '{COMBAT_HALO_DISCLAIMER}' 문구가 있어야 한다")

    # 6. Forbidden overclaiming / safety-line tokens, real weapon names
    texts = [c.text for c in cues] + [m.question_text, *bundle.export_bundle.end_card_lines]
    forbidden = _find_forbidden(texts)
    names = [
        t
        for proj in (bundle.p1_project, bundle.p2_project)
        for p in proj.design.parts
        for t in (p.id, p.name)
    ]
    real_weapon = has_real_weapon_designation(*names, m.question_text)
    no_forbidden_ok = not forbidden and not real_weapon
    if forbidden:
        violations.append(f"금지 문구 발견: {', '.join(forbidden)}")
    if real_weapon:
        violations.append("실존 무기 체계 명칭이 부품 또는 질문에 들어 있다")

    # 7. Zero combat parts that could reach CAD/BOM export
    combat_ids = [
        p.id
        for proj in (bundle.p1_project, bundle.p2_project)
        for p in proj.design.parts
        if infer_part_category(p) in COMBAT_PART_CATEGORIES
    ]
    no_combat_ok = not combat_ids and all(not s.combat_part_ids for s in bundle.sides)
    if not no_combat_ok:
        violations.append(f"대결 부품이 설계에 있다(내보내기 금지 대상): {combat_ids}")

    # 8. FL-04b mandatory fluid labels on the captions and on the recorded duel
    reveal = next((c for c in cues if c.segment_id is HaloSegmentId.VERDICT_REVEAL), None)
    reveal_texts = [] if reveal is None else [ln.text for ln in reveal.lines]
    fl04b_ok = True
    try:
        require_fluid_model_labels(
            reveal_texts, reveal_texts, has_water=True, added_mass_enabled=bundle.added_mass_enabled
        )
        require_fluid_model_labels(
            (*match.labels, *bundle.fluid_labels),
            bundle.fluid_out_of_model_items,
            has_water=True,
            added_mass_enabled=bundle.added_mass_enabled,
        )
    except FluidLabelDisclosureError as exc:
        fl04b_ok = False
        violations.append(f"FL-04b 유체 라벨·모델 밖 공시 누락: {exc}")
    if GRAVITY_OUT_OF_MODEL_ITEM not in bundle.out_of_model_disclosures:
        fl04b_ok = False
        violations.append("W-06 중력 모델 밖 항목이 공시되지 않았다")

    # 9. V4 trajectory integrity
    v4_ok = (
        match.trajectory is not None
        and m.trajectory_hash == match.trajectory.hash
        and m.frames_digest == _compute_frames_digest(bundle.nominal_frames)
        and m.replay_hash == match.replay_hash
        and bundle.halo_package.replay.trajectory_hash == match.trajectory.hash
        and bundle.halo_package.audit.v4_trajectory_preserved
    )
    if not v4_ok:
        violations.append("매니페스트 궤적 해시·프레임 다이제스트·리플레이 해시가 기록된 대결과 다르다")

    # 10. V5 provenance
    v5_ok = (
        bool(env.gravity_source_ref.strip())
        and bool(env.liquid_density_source_ref.strip())
        and all(r.source_ref.strip() for r in bundle.fluid_assumptions)
        and all(
            a.value.source.ref.strip()
            for proj in (bundle.p1_project, bundle.p2_project)
            for a in proj.assumptions.assumptions
        )
    )
    if not v5_ok:
        violations.append("V5 출처(중력·해수·가정)가 비어 있다")

    # 11. Share link round trip
    try:
        rt, mode, decoded, _meta = codec.parse_replay_url(bundle.share_urls.web_url)
        share_ok = (
            rt is ClientRuntime.WEB
            and mode is ReplayMode.RECORDED_REPLAY
            and decoded.project_hash == bundle.sides[0].project_hash
            and decoded.trajectory is not None
            and match.trajectory is not None
            and decoded.trajectory.hash == match.trajectory.hash
            and decoded.verdict is not None
            and decoded.verdict.n_met == verdict.p1_wins
            and decoded.verdict.platform == plat
            and COMBAT_HALO_DISCLAIMER in decoded.labels
        )
    except Exception as exc:  # noqa: BLE001 - any decode failure is a verification finding
        share_ok = False
        violations.append(f"공유 링크 왕복 실패: {exc}")
    if not share_ok and not any("공유 링크" in v for v in violations):
        violations.append("공유 링크 왕복이 기록된 궤적·판정·안전 문구와 맞지 않는다")

    passed = not violations
    notice = (
        "CB-09b 해상 대결 Halo 검증 통과: 지구 해수 실측 MuJoCo 유체 대결·Wilson/Tango CI·FL-04b 유체 라벨·"
        "잠긴 게임 물리 문구·H1 플랫폼 태그·V4 궤적 불변 확인"
        if passed
        else f"CB-09b 해상 대결 Halo 검증 실패 ({len(violations)}건): {violations[0]}"
    )
    return CB09bCheckReport(
        passed=passed,
        earth_seawater_environment_ok=env_ok,
        real_fluid_duel_ok=fluid_ok,
        h1_platform_tag_ok=h1_ok,
        v1_honest_verdict_ok=v1_ok,
        safety_disclaimer_locked_ok=disclaimer_ok,
        safety_no_forbidden_ok=no_forbidden_ok,
        no_combat_part_export_ok=no_combat_ok,
        fl04b_fluid_labels_ok=fl04b_ok,
        v4_trajectory_integrity_ok=v4_ok,
        v5_provenance_ok=v5_ok,
        share_link_roundtrip_ok=share_ok,
        violations=tuple(violations),
        notice=notice,
    )


def audit_cb09b_v4_presentation_edit(
    bundle: CB09bNavalDuelHaloBundle,
    *,
    question_text: str | None = None,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
) -> tuple[CB09bHaloManifest, CB09bV4EditAuditReport]:
    """Re-render the Halo with presentation-only edits and confirm the recorded duel trajectory is untouched (V4)."""
    before = bundle.manifest
    badge_assumptions = _badge_assumptions(bundle.fluid_assumption_table, bundle.p1_project, bundle.p2_project)
    _pkg, _export, after = _build_halo(
        match=bundle.nominal_match,
        frames=bundle.nominal_frames,
        verdict=bundle.combat_verdict,
        environment=bundle.environment,
        sides=bundle.sides,
        fluid_labels=bundle.fluid_labels,
        fluid_rows=bundle.fluid_assumptions,
        badge_assumptions=badge_assumptions,
        share_url=bundle.share_urls.web_url,
        question_text=before.question_text if question_text is None else question_text,
        segment_durations_s={**_segment_durations(before), **(dict(segment_durations_s) if segment_durations_s else {})},
        camera_presets={**before.camera_presets, **(dict(camera_presets) if camera_presets else {})},
    )
    unchanged = (
        before.trajectory_hash == after.trajectory_hash
        and before.frames_digest == after.frames_digest
        and before.replay_hash == after.replay_hash
    )
    report = CB09bV4EditAuditReport(
        passed=unchanged,
        presentation_changed=before.manifest_hash != after.manifest_hash,
        physics_unchanged=unchanged,
        before_manifest_hash=before.manifest_hash,
        after_manifest_hash=after.manifest_hash,
        trajectory_hash=after.trajectory_hash,
        notice=V4_TRAJECTORY_MATCH_NOTICE if unchanged else V4_TRAJECTORY_MISMATCH_NOTICE,
    )
    return after, report


def _segment_durations(manifest: CB09bHaloManifest) -> dict[str, float]:
    """Segment durations [s] of a manifest, keyed by segment id."""
    return {c.segment_id.value: c.duration_s for c in manifest.cues}


def replay_cb09b_nominal_duel(
    bundle: CB09bNavalDuelHaloBundle,
    *,
    cache: PartCache | None = None,
) -> tuple[PvpMatchResult, TrajectoryComparison]:
    """Re-run the nominal naval duel with the recorded spawns and compare trajectories under H1/H2/H5."""
    prior = bundle.nominal_match
    basin = _basin_from_environment(bundle.environment)
    session = NavalDuelSession(
        bundle.p1_project,
        bundle.p2_project,
        waters=(basin,),
        config=PvpMatchConfig(
            match_id=prior.match_id,
            duration_s=bundle.duration_s,
            seed=prior.seed,
            timestep_s=prior.timestep_s,
            spawn_distance_m=bundle.spawn_distance_m,
            face_each_other=True,
        ),
        p1_spawn=prior.p1.spawn,
        p2_spawn=prior.p2.spawn,
        added_mass_enabled=bundle.added_mass_enabled,
        added_mass_scale=1.0 if bundle.added_mass_enabled else 0.0,
        cache=cache,
    )
    rerun = session.run()
    if prior.trajectory is None or rerun.trajectory is None:
        return rerun, TrajectoryComparison.NOT_COMPARABLE
    return rerun, compare_trajectories(prior.trajectory, rerun.trajectory)


__all__ = [
    "BOAT_A_BOW_BREAK_THRESHOLD_N",
    "BOAT_B_BOW_BREAK_THRESHOLD_N",
    "CB09B_BLOCKED_POINTS",
    "CB09B_EPISODE_ID",
    "CB09B_LIQUID_ID",
    "CB09B_PLANET",
    "DEFAULT_CB09B_DURATION_S",
    "DEFAULT_CB09B_N_RUNS",
    "DEFAULT_CB09B_QUESTION_TEXT",
    "DEFAULT_CB09B_SEED",
    "NAVAL_FLUID_FORCE_HOLD_LABEL",
    "ORIGINAL_BOATS_NOTICE",
    "SHARE_VERDICT_MAPPING_LABEL",
    "CB09bCheckReport",
    "CB09bEnvironmentSnapshot",
    "CB09bFluidAssumptionRow",
    "CB09bHaloManifest",
    "CB09bNavalDuelHaloBundle",
    "CB09bRunLog",
    "CB09bSideSummary",
    "CB09bV4EditAuditReport",
    "NavalDuelSession",
    "audit_cb09b_v4_presentation_edit",
    "build_cb09b_naval_boat",
    "build_cb09b_naval_boats",
    "build_cb09b_naval_duel_halo",
    "replay_cb09b_nominal_duel",
    "verify_cb09b_naval_duel_halo",
]
