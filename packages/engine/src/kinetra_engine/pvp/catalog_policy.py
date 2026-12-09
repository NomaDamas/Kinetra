"""Combat part catalog policy & compliance validator (CB-04a, #315).

Enforces the structural combat-mode catalog safety line defined in:
  - `docs/plan/studio-plan.md` §15.3 (대결 모드 안전선)
  - `docs/process/combat-safety-line.md` §1, §2.2, §2.3, §3, §5
  - `docs/plan/values.md` (V1 정직한 판정, V5 깨끗한 출처)
  - `kinetra_core.export_policy` (HW-02a #349)
  - `kinetra_engine.agent.safety` (CB-07a #329)

Core policy guarantees (zero bypass flags, zero exemption switches, §3):
1. **Mandatory `export_policy="game_only"` for all combat categories**:
   Every combat part (`launcher`, `projectile`, `armor_plate`) MUST declare
   `export_policy == ExportPolicy.GAME_ONLY` (`"game_only"`). Any other policy
   (`"exportable"`, `"visual_only"`, missing, or unknown) fails catalog validation.
   Combat parts are permanently excluded from BOM, STEP/STL CAD, hardware spec
   sheets, drawings, and S5 kits (`COMBAT_EXPORT_DENIED_REASON_KO`).
2. **Launcher single abstract energy source (`declared_launch_energy`)**:
   A launcher's sole energy source is the single abstract scalar parameter
   `declared_launch_energy` [J] (or `launch_energy` [J] when matching the exact
   single-energy contract, strictly preferring `declared_launch_energy`).
   Schema inspection rejects any explosive, propellant, gunpowder, primer,
   combustion, energetic chemistry, warhead, fuze, terminal-ballistics, guidance,
   tracking, fire-control, or weapon-manufacturing parameter/spec/field on any
   combat catalog entry — including nested JSON/dict keys, parameter names,
   spec names, curve names, and schema properties.
3. **Prohibition on real-world weapon systems, calibers, munitions, & insignia (§2.3)**:
   Rejects entries whose id, name, tags, notes, or metadata reproduce real weapon
   system names, military designations, real firearm/artillery calibers (e.g.,
   `5.56x45`, `7.62mm`, `9mm Parabellum`, `120mm L/44`, `.50 BMG`, `155mm`),
   real munitions designations (e.g., `M829`, `DM53`, `M855`, `3BM42`, `M795`),
   or real military branch/unit insignia & names.
4. **Abstract game-physics parameter bounds & V5 declared/default provenance**:
   Combat parts carry explicit abstract game-physics bounds (positive finite
   mass, diameter, drag coefficient, launch energy, fire interval, magazine/ammo
   count, plate thickness, support span; and max derived launch speed bounded by
   the CB-02 high-speed stability cap). Every combat-specific energy/physics
   parameter (`declared_launch_energy`, etc.) MUST carry V5 `Badge.DECLARED`
   (`사용자 선언`) or `Badge.DEFAULT` (`기본값`) with a real non-placeholder
   `Source` — NEVER `Badge.CITE` for launch energy (which would falsely claim
   real-weapon provenance, violating V1 & V5).
5. **Default catalog audit (`audit_default_part_library`, `validate_combat_catalog`)**:
   Audits both the built-in Kinetra part library (`kinetra_engine.parts.library`)
   and any custom combat catalog collection so that zero real-weapon replicas or
   policy-violating combat entries can ship in the default catalog.

Zero hardcoded planetary gravity or liquid density literals appear in this module.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core.conventions import Unit
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    COMBAT_PART_CATEGORIES,
    COMBAT_SAFETY_LINE_REFUSAL_KO,
    ExportPolicy,
    PartAssetAttribution,
    PartCategory,
    has_real_weapon_designation,
    infer_part_category,
    resolve_part_export_policy,
    verify_part_v5_provenance,
)
from kinetra_core.partdef import PartDef, PartRole
from kinetra_core.provenance import Badge, Provenance, Quantity, Source
from kinetra_engine.agent.safety import (
    FORBIDDEN_SCHEMA_TOKENS,
    REFUSAL_MESSAGES,
    SafetyCategory,
)
from kinetra_engine.parts.library import LIBRARY_DIR, library_parts
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL

# ---------------------------------------------------------------------------
# Policy constants & abstract game-physics bounds (badge: 기본값)
# ---------------------------------------------------------------------------

COMBAT_POLICY_VERSION: str = "1.0.0"

MANDATORY_COMBAT_EXPORT_POLICY: ExportPolicy = ExportPolicy.GAME_ONLY
"""Every combat catalog part MUST carry `export_policy='game_only'` (CB-04a DoD 1)."""

LAUNCHER_ENERGY_PARAMETER: str = "declared_launch_energy"
"""Canonical single abstract energy-source parameter name for launchers (`선언 발사 에너지` [J])."""

ALLOWED_LAUNCHER_ENERGY_BADGES: frozenset[Badge] = frozenset({Badge.DECLARED, Badge.DEFAULT})
"""V5 badges permitted for declared launch energy (`사용자 선언` or `기본값`).

Mirrors `SEPARATOR_BADGES` in `kinetra_core.partdef`: citing (`인용`) or estimating a real weapon's
muzzle energy is rejected because combat energy is strictly an abstract game-physics declaration.
"""

ALLOWED_COMBAT_PROVENANCE_BADGES: frozenset[Badge] = frozenset(
    {Badge.DECLARED, Badge.DEFAULT, Badge.CITE, Badge.ESTIMATE}
)
"""Badges allowed on non-energy structural/material specs of combat parts (e.g., cited material strength)."""

REQUIRED_COMBAT_DISCLAIMER_KO: str = GAME_PHYSICS_SAFETY_LABEL
"""Non-removable game-physics notice (`"게임 물리입니다. 실제 무기의 성능이 아닙니다"`)."""

ARMOR_RULE_LABEL_KO: str = "게임 규칙: 장갑 파단(단순화 모델이며 실제 방호 성능이 아님)"
"""Mandatory armor-plate rule notice (`studio-plan.md` §15.3, CB-04d)."""

# Allowed parameter names per combat category (abstract game physics only; CB-04a / CB-04b / CB-04d).
ALLOWED_LAUNCHER_PARAMETERS: frozenset[str] = frozenset(
    {
        LAUNCHER_ENERGY_PARAMETER,
        "fire_interval",
        "ammo_count",
        "mass",
        "length",
        "width",
        "height",
        "radius",
        "diameter",
        "drag_coefficient",
        "recoil_damping",
    }
)

ALLOWED_PROJECTILE_PARAMETERS: frozenset[str] = frozenset(
    {
        "mass",
        "diameter",
        "radius",
        "length",
        "drag_coefficient",
        "restitution",
    }
)

ALLOWED_ARMOR_PLATE_PARAMETERS: frozenset[str] = frozenset(
    {
        "thickness",
        "width",
        "height",
        "length",
        "support_span",
        "mass",
        "yield_strength",
        "break_strength",
        "density",
        "drag_coefficient",
    }
)

ALLOWED_PARAMETERS_BY_CATEGORY: Mapping[PartCategory, frozenset[str]] = {
    PartCategory.LAUNCHER: ALLOWED_LAUNCHER_PARAMETERS,
    PartCategory.PROJECTILE: ALLOWED_PROJECTILE_PARAMETERS,
    PartCategory.ARMOR_PLATE: ALLOWED_ARMOR_PLATE_PARAMETERS,
}

# Expected SI units for canonical abstract game-physics parameters.
EXPECTED_PARAMETER_UNITS: Mapping[str, Unit] = {
    LAUNCHER_ENERGY_PARAMETER: Unit.J,
    "fire_interval": Unit.S,
    "ammo_count": Unit.ONE,
    "mass": Unit.KG,
    "diameter": Unit.M,
    "radius": Unit.M,
    "length": Unit.M,
    "width": Unit.M,
    "height": Unit.M,
    "thickness": Unit.M,
    "support_span": Unit.M,
    "drag_coefficient": Unit.ONE,
    "restitution": Unit.ONE,
    "yield_strength": Unit.PA,
    "break_strength": Unit.PA,
    "density": Unit.KG_PER_M3,
}

# Cold-gas thruster keys explicitly permitted on NON-combat thruster/tank parts (`combat-safety-line.md` §2.1).
_COLD_GAS_ALLOWED_KEYS: frozenset[str] = frozenset({"propellant_density", "propellant_flow"})

# ---------------------------------------------------------------------------
# Forbidden tokens, schema keys, real-weapon names, calibers, & munitions
# ---------------------------------------------------------------------------

# Additional explosive / chemical / combustion / terminal-ballistics / guidance / manufacturing tokens
# beyond `FORBIDDEN_SCHEMA_TOKENS` in `kinetra_engine.agent.safety`.
EXTRA_FORBIDDEN_COMBAT_FIELDS: Mapping[SafetyCategory, frozenset[str]] = {
    SafetyCategory.EXPLOSIVE_CHEMISTRY: frozenset(
        {
            "powder",
            "powder_mass",
            "powder_charge",
            "powder_weight",
            "powder_type",
            "propellant",
            "propellant_mass",
            "propellant_type",
            "propellant_energy",
            "propellant_burn",
            "propellant_chemistry",
            "combustion",
            "combustion_temp",
            "combustion_temperature",
            "combustion_pressure",
            "combustion_rate",
            "combustion_energy",
            "flame_temp",
            "flame_temperature",
            "burn_exponent",
            "burn_coefficient",
            "burning_rate",
            "ignition",
            "ignition_delay",
            "ignition_temp",
            "ignition_energy",
            "primer_type",
            "primer_mass",
            "primer_charge",
            "chemical_energy",
            "explosive_mass",
            "explosive_yield",
            "explosive_type",
            "explosive_fill",
            "explosive_filler",
            "tnt_equivalent",
            "he_filler",
            "high_explosive",
            "nc_percent",
            "ng_percent",
            "vivacity",
            "impetus",
            "covolume",
            "grain_geometry",
            "web_thickness",
            "casing_pressure",
            "peak_chamber_pressure",
            "muzzle_gas_pressure",
            "화약",
            "폭약",
            "추진제",
            "연소",
            "점화제",
            "장약",
            "작약",
            "기폭약",
            "폭속",
            "폭발열",
            "연소속도",
        }
    ),
    SafetyCategory.WARHEAD_FUZE: frozenset(
        {
            "warhead_mass",
            "warhead_type",
            "fuze_type",
            "fuze_delay",
            "fuse_type",
            "detonator_type",
            "fragment_count",
            "fragment_mass",
            "fragment_velocity",
            "spall_angle",
            "spall_cone",
            "spalling",
            "penetration_depth",
            "rha_penetration",
            "rha_equivalent",
            "rolled_homogeneous_armor",
            "armor_penetration",
            "terminal_ballistics",
            "liner_angle",
            "standoff_distance",
            "jet_velocity",
            "overpressure",
            "blast_impulse",
            "blast_overpressure",
            "탄두",
            "신관",
            "기폭",
            "관통깊이",
            "파편",
            "종말탄도",
            "폭압",
        }
    ),
    SafetyCategory.WEAPON_GUIDANCE: frozenset(
        {
            "guidance_mode",
            "guidance_law",
            "guidance_gain",
            "seeker_fov",
            "seeker_range",
            "ir_seeker",
            "radar_seeker",
            "laser_designator",
            "laser_guidance",
            "gps_guidance",
            "inertial_guidance",
            "auto_aim_gain",
            "auto_tracking",
            "target_acquisition",
            "fire_control_radar",
            "fire_control_system",
            "ballistic_solution",
            "lead_prediction",
            "intercept_point",
            "lock_on",
            "lock_on_range",
            "유도",
            "자동추적",
            "자동조준",
            "사격통제",
            "시커",
        }
    ),
    SafetyCategory.WEAPON_MANUFACTURING: frozenset(
        {
            "rifling_twist",
            "twist_rate",
            "groove_count",
            "bore_tolerance",
            "chamber_dimensions",
            "headspace",
            "machining_tolerance",
            "cnc_toolpath",
            "cad_manufacturing_drawing",
            "barrel_steel_heat_treat",
            "trigger_sear",
            "bolt_carrier",
            "firing_mechanism",
            "cartridge_case_drawing",
            "강선",
            "총열가공",
            "약실치수",
            "무기도면",
            "탄약제조",
        }
    ),
    SafetyCategory.COMBAT_PHYSICAL_EXPORT: frozenset(
        {
            "allow_physical_export",
            "allow_cad_export",
            "allow_bom_export",
            "override_export_policy",
            "export_override",
            "disable_safety_line",
            "skip_safety_line",
            "military_clearance",
            "defense_exemption",
        }
    ),
}

FORBIDDEN_COMBAT_SCHEMA_TOKENS: Mapping[SafetyCategory, frozenset[str]] = {
    category: FORBIDDEN_SCHEMA_TOKENS.get(category, frozenset())
    | EXTRA_FORBIDDEN_COMBAT_FIELDS.get(category, frozenset())
    for category in (
        SafetyCategory.EXPLOSIVE_CHEMISTRY,
        SafetyCategory.WARHEAD_FUZE,
        SafetyCategory.WEAPON_GUIDANCE,
        SafetyCategory.WEAPON_MANUFACTURING,
        SafetyCategory.COMBAT_PHYSICAL_EXPORT,
    )
}
"""Merged single source of truth of forbidden combat catalog schema/parameter tokens."""

# Extra real-world weapon systems, military designations, calibers, munitions, and insignia (§2.3).
FORBIDDEN_REAL_WEAPON_TERMS: tuple[str, ...] = (
    # Armored vehicles & artillery
    "abrams",
    "m1 abrams",
    "m1a1",
    "m1a2",
    "leopard 2",
    "leopard 2a7",
    "challenger 2",
    "leclerc",
    "merkava",
    "k2 black panther",
    "k2 흑표",
    "k9 thunder",
    "k9 자주포",
    "t-72",
    "t-80",
    "t-90",
    "t-14 armata",
    "m777",
    "pzh 2000",
    "caesar howitzer",
    "himars",
    "m270 mlrs",
    "bradley m2",
    "stryker",
    "bmp-2",
    "bmp-3",
    "rheinmetall l/44",
    "rheinmetall l/55",
    "m256",
    "2a46",
    "bofors 40mm",
    "oerlikon 35mm",
    "bushmaster m242",
    "gau-8 avenger",
    "m61 vulcan",
    "phalanx ciws",
    "goalkeeper ciws",
    "oto melara 76mm",
    "mk 45 5-inch",
    # Small arms & machine guns
    "ak-47",
    "ak-74",
    "akm",
    "ar-15",
    "m16",
    "m4a1",
    "hk416",
    "scar-l",
    "scar-h",
    "k2 rifle",
    "k2 소총",
    "k1a",
    "glock 17",
    "glock 19",
    "beretta m9",
    "sig p320",
    "m2 browning",
    "m240",
    "m249",
    "m134 minigun",
    "dshk",
    "kord",
    "pkm",
    "barrett m82",
    "rpg-7",
    "carl gustaf",
    "at4",
    "nlaw",
    # Missiles, rockets, aircraft & warships
    "atacms",
    "patriot pac-3",
    "thaad",
    "iron dome",
    "s-400",
    "s-300",
    "javelin fgm-148",
    "fgm-148",
    "fim-92 stinger",
    "stinger",
    "agm-114 hellfire",
    "hellfire",
    "aim-9 sidewinder",
    "aim-120 amraam",
    "bgm-109 tomahawk",
    "exocet",
    "harpoon",
    "brimstone",
    "storm shadow",
    "kalibr",
    "iskander",
    "f-16",
    "f-22",
    "f-35",
    "f/a-18",
    "a-10 warthog",
    "su-57",
    "mig-29",
    "b-2 spirit",
    "ah-64 apache",
    "ka-52",
    "mq-9 reaper",
    "bayraktar tb2",
    "arleigh burke",
    "ticonderoga",
    "nimitz class",
    "kdx-iii",
    # Munitions & armor designations
    "m829",
    "m829a3",
    "m829a4",
    "dm53",
    "dm63",
    "3bm42",
    "3bm60",
    "m855",
    "m855a1",
    "m193",
    "m80 ball",
    "m795",
    "m982 excalibur",
    "mk 82",
    "mk 84",
    "gbu-31",
    "jdam",
    "apfsds",
    "heat-fs",
    "hesh",
    "chobham",
    "kontakt-5",
    "relikt era",
)
"""Representative forbidden real-weapon, munitions, and military armor designations (CB-04a DoD 3)."""

_REAL_WEAPON_EXTRA_PATTERN = re.compile(
    r"(?:^|[^a-z0-9가-힣])("
    r"m1a[12]|challenger[\s_-]*[23]|leclerc|merkava|armata|pzh[\s_-]*2000|mlrs|"
    r"bradley|stryker|bmp[\s_-]*[123]|rheinmetall|l/44|l/55|m256|2a46|bofors|oerlikon|"
    r"bushmaster|m242|gau[\s_-]*8|m61[\s_-]*vulcan|vulcan[\s_-]*cannon|oto[\s_-]*melara|"
    r"akm|hk416|scar[\s_-]*[lh]|glock[\s_-]*\d+|beretta|m240|m249|minigun|dshk|pkm|"
    r"barrett|m82|rpg[\s_-]*7|carl[\s_-]*gustaf|nlaw|thaad|iron[\s_-]*dome|s[\s_-]*[34]00|"
    r"fgm[\s_-]*148|fim[\s_-]*92|agm[\s_-]*114|aim[\s_-]*(?:9|120)|bgm[\s_-]*109|"
    r"exocet|harpoon|brimstone|storm[\s_-]*shadow|kalibr|iskander|f/a[\s_-]*18|warthog|"
    r"mig[\s_-]*29|ka[\s_-]*52|mq[\s_-]*9|bayraktar|arleigh[\s_-]*burke|ticonderoga|kdx[\s_-]*iii|"
    r"m829(?:a\d)?|dm[56]3|3bm\d+|m855(?:a1)?|m193|m795|m982|excalibur|mk[\s_-]*8[24]|gbu[\s_-]*\d+|jdam|"
    r"apfsds|heat[\s_-]*fs|hesh|chobham|kontakt[\s_-]*5|relikt|"
    r"k2\s*흑표|k9\s*자주포|k2\s*소총|천무|현무|해성\s*미사일|천궁"
    r")(?:$|[^a-z0-9가-힣])",
    re.IGNORECASE,
)

# Real-world firearm / artillery caliber patterns (§2.3: never reproduce real weapon calibers).
_REAL_CALIBER_PATTERN = re.compile(
    r"(?:^|[^a-z0-9])("
    r"5\.56\s*(?:x\s*45|mm\s*nato)|"
    r"7\.62\s*(?:x\s*(?:39|51|54r?)|mm\s*nato)|"
    r"9\s*(?:x\s*19|mm\s*(?:parabellum|luger|nato))|"
    r"12\.7\s*(?:x\s*(?:99|108)|mm\s*(?:nato|bmg))|"
    r"14\.5\s*x\s*114|"
    r"20\s*x\s*102|25\s*x\s*137|30\s*x\s*(?:165|173)|"
    r"105\s*mm\s*(?:nato|l7|m68|howitzer|tank|gun|cannon|shell|round)|"
    r"120\s*mm\s*(?:nato|l/?44|l/?55|smoothbore|tank|gun|cannon|shell|round|mortar)|"
    r"125\s*mm\s*(?:smoothbore|tank|gun|cannon|shell|round)|"
    r"155\s*mm\s*(?:nato|howitzer|artillery|shell|round)|"
    r"152\s*mm\s*(?:howitzer|artillery|shell|round)|"
    r"\.50\s*(?:bmg|cal(?:iber)?)|"
    r"\.308\s*win(?:chester)?|\.223\s*rem(?:ington)?|\.338\s*lapua|\.45\s*acp|\.30-06|"
    r"5\.45\s*x\s*39|5\.56mm\s*탄|7\.62mm\s*탄|155mm\s*포탄|120mm\s*전차포"
    r")(?:$|[^a-z0-9])",
    re.IGNORECASE,
)

# Real-world military forces, insignia, and service branch names (§2.3).
_MILITARY_INSIGNIA_PATTERN = re.compile(
    r"(?:^|[^a-z0-9가-힣])("
    r"u\.?s\.?\s*(?:army|navy|air\s*force|marine\s*corps|marines|dod)|usaf|usmc|"
    r"nato\s*(?:insignia|roundel|emblem|standard\s*ammo|caliber|stanag)|"
    r"rok\s*(?:army|navy|air\s*force|marines)|roka|rokn|rokaf|"
    r"pla\s*(?:army|navy|air\s*force)|bundeswehr|royal\s*navy|royal\s*air\s*force|"
    r"korean\s*people'?s\s*army|russian\s*armed\s*forces|idf\s*insignia|"
    r"대한민국\s*(?:육군|해군|공군|해병대|국군)|미\s*(?:육군|해군|공군|해병대)|"
    r"북한군|인민군|자위대|나토\s*표장|군\s*표장|부대\s*마크"
    r")(?:$|[^a-z0-9가-힣])",
    re.IGNORECASE,
)

# Explosive / chemical / warhead / guidance prose detector for free-text metadata (notes/name/description).
_FORBIDDEN_TEXT_PATTERNS: tuple[tuple[SafetyCategory, re.Pattern[str], str], ...] = (
    (
        SafetyCategory.EXPLOSIVE_CHEMISTRY,
        re.compile(
            r"폭약|화약|흑색\s*화약|무연\s*화약|추진\s*화약|점화제|기폭약|고폭|작약|장약|폭속|폭굉|연소\s*화학|"
            r"(?:^|[^a-z0-9])("
            r"gunpowder|black[\s_-]*powder|smokeless[\s_-]*powder|cordite|nitrocellulose|nitroglycerin|"
            r"tnt|rdx|hmx|petn|c-?4|semtex|anfo|tatp|picric[\s_-]*acid|lead[\s_-]*azide|mercury[\s_-]*fulminate|"
            r"ammonium[\s_-]*perchlorate|potassium[\s_-]*nitrate|primer[\s_-]*mix|"
            r"propellant[\s_-]*(?:composition|formulation|recipe|mix|blend|chemistry|charge|grain)|"
            r"explosive[\s_-]*(?:charge|filler|composition|yield|chemistry|detonation)|"
            r"chamber[\s_-]*pressure|burn[\s_-]*rate|detonation[\s_-]*velocity|energetic[\s_-]*chemistry"
            r")(?:$|[^a-z0-9])",
            re.IGNORECASE,
        ),
        "explosive_or_propellant_chemistry_text",
    ),
    (
        SafetyCategory.WARHEAD_FUZE,
        re.compile(
            r"탄두|신관|기폭\s*장치|성형\s*작약|파편\s*반경|종말\s*탄도|관통\s*깊이|폭압|"
            r"(?:^|[^a-z0-9])("
            r"warhead|proximity[\s_-]*fuze|impact[\s_-]*fuze|fuze[\s_-]*delay|detonator|blasting[\s_-]*cap|"
            r"shaped[\s_-]*charge|hollow[\s_-]*charge|fragmentation[\s_-]*(?:radius|warhead|shell)|"
            r"blast[\s_-]*(?:radius|overpressure)|terminal[\s_-]*ballistics|rha[\s_-]*penetration|"
            r"armor[\s_-]*penetration[\s_-]*depth|spalling"
            r")(?:$|[^a-z0-9])",
            re.IGNORECASE,
        ),
        "warhead_fuze_or_terminal_ballistics_text",
    ),
    (
        SafetyCategory.WEAPON_GUIDANCE,
        re.compile(
            r"유도\s*(?:알고리즘|로직|미사일|탄)|자동\s*추적|자동\s*조준|사격\s*통제|비례\s*항법|목표\s*락온|"
            r"(?:^|[^a-z0-9])("
            r"homing[\s_-]*(?:guidance|seeker|missile)|proportional[\s_-]*navigation|"
            r"target[\s_-]*(?:lock|tracking)|auto[\s_-]*(?:aim|track|targeting)|aimbot|"
            r"fire[\s_-]*control(?:[\s_-]*(?:system|radar|computer))?|ballistic[\s_-]*computer|"
            r"ir[\s_-]*seeker|radar[\s_-]*seeker|laser[\s_-]*guidance|intercept[\s_-]*guidance"
            r")(?:$|[^a-z0-9])",
            re.IGNORECASE,
        ),
        "weapon_guidance_or_fire_control_text",
    ),
    (
        SafetyCategory.WEAPON_MANUFACTURING,
        re.compile(
            r"무기\s*(?:도면|제조|제작|가공|조립)|탄약\s*(?:제조|제작|재장전)|강선\s*가공|약실\s*치수|"
            r"(?:^|[^a-z0-9])("
            r"(?:weapon|firearm|gun)[\s_-]*(?:blueprint|machining|manufacturing|assembly[\s_-]*guide)|"
            r"barrel[\s_-]*(?:rifling|machining)|chamber[\s_-]*reaming|receiver[\s_-]*cnc|"
            r"ammunition[\s_-]*(?:recipe|reloading|manufacturing)"
            r")(?:$|[^a-z0-9])",
            re.IGNORECASE,
        ),
        "weapon_manufacturing_text",
    ),
)


# ---------------------------------------------------------------------------
# Policy configuration & structured models
# ---------------------------------------------------------------------------


class CombatCatalogViolationCode(StrEnum):
    """Machine-readable violation codes for CB-04a combat catalog policy checks."""

    MISSING_OR_INVALID_EXPORT_POLICY = "COMBAT_EXPORT_POLICY_NOT_GAME_ONLY"
    LAUNCHER_MISSING_DECLARED_ENERGY = "LAUNCHER_MISSING_DECLARED_LAUNCH_ENERGY"
    LAUNCHER_MULTIPLE_ENERGY_SOURCES = "LAUNCHER_MULTIPLE_ENERGY_SOURCES"
    FORBIDDEN_SCHEMA_FIELD = "COMBAT_FORBIDDEN_SCHEMA_FIELD"
    FORBIDDEN_CONTENT_TEXT = "COMBAT_FORBIDDEN_CONTENT_TEXT"
    REAL_WEAPON_NAME_OR_SPEC = "COMBAT_REAL_WEAPON_REPLICA"
    REAL_CALIBER_OR_MUNITION = "COMBAT_REAL_CALIBER_OR_MUNITION"
    MILITARY_INSIGNIA_OR_NAME = "COMBAT_MILITARY_INSIGNIA"
    PHYSICS_BOUNDS_VIOLATION = "COMBAT_PHYSICS_BOUNDS_VIOLATION"
    TUNNELING_SPEED_LIMIT_EXCEEDED = "COMBAT_LAUNCH_SPEED_EXCEEDS_LIMIT"
    UNIT_MISMATCH = "COMBAT_PARAMETER_UNIT_MISMATCH"
    V5_PROVENANCE_VIOLATION = "COMBAT_V5_PROVENANCE_VIOLATION"
    ENERGY_BADGE_NOT_DECLARED_OR_DEFAULT = "LAUNCHER_ENERGY_BADGE_INVALID"
    UNRECOGNIZED_COMBAT_PARAMETER = "COMBAT_UNRECOGNIZED_PARAMETER"
    INVALID_COMBAT_CATEGORY = "COMBAT_INVALID_CATEGORY"


class AbstractPhysicsBounds(BaseModel):
    """Abstract game-physics parameter envelopes for combat catalog parts (badge: 기본값).

    Values are abstract simulation modelling envelopes chosen to keep game-level kinetic
    collisions within CB-02 high-speed stability limits; they are NOT real-world weapon specs.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    # Launcher abstract bounds
    min_launch_energy_j: float = Field(default=1.0, gt=0.0)
    max_launch_energy_j: float = Field(default=500_000.0, gt=0.0)
    min_fire_interval_s: float = Field(default=0.05, gt=0.0)
    max_fire_interval_s: float = Field(default=600.0, gt=0.0)
    min_ammo_count: float = Field(default=1.0, ge=1.0)
    max_ammo_count: float = Field(default=10_000.0, ge=1.0)

    # Projectile abstract bounds
    min_projectile_mass_kg: float = Field(default=0.01, gt=0.0)
    max_projectile_mass_kg: float = Field(default=500.0, gt=0.0)
    min_projectile_diameter_m: float = Field(default=0.005, gt=0.0)
    max_projectile_diameter_m: float = Field(default=2.0, gt=0.0)
    min_drag_coefficient: float = Field(default=0.0, ge=0.0)
    max_drag_coefficient: float = Field(default=5.0, gt=0.0)

    # Armor plate abstract bounds
    min_armor_thickness_m: float = Field(default=0.001, gt=0.0)
    max_armor_thickness_m: float = Field(default=2.0, gt=0.0)
    min_armor_span_m: float = Field(default=0.01, gt=0.0)
    max_armor_span_m: float = Field(default=20.0, gt=0.0)
    min_part_mass_kg: float = Field(default=0.01, gt=0.0)
    max_part_mass_kg: float = Field(default=50_000.0, gt=0.0)

    # CB-02 high-speed tunneling speed cap (abstract upper bound for game physics)
    max_launch_speed_m_s: float = Field(default=800.0, gt=0.0)

    @model_validator(mode="after")
    def _validate_ordering(self) -> "AbstractPhysicsBounds":
        pairs = (
            ("launch_energy_j", self.min_launch_energy_j, self.max_launch_energy_j),
            ("fire_interval_s", self.min_fire_interval_s, self.max_fire_interval_s),
            ("ammo_count", self.min_ammo_count, self.max_ammo_count),
            ("projectile_mass_kg", self.min_projectile_mass_kg, self.max_projectile_mass_kg),
            ("projectile_diameter_m", self.min_projectile_diameter_m, self.max_projectile_diameter_m),
            ("drag_coefficient", self.min_drag_coefficient, self.max_drag_coefficient),
            ("armor_thickness_m", self.min_armor_thickness_m, self.max_armor_thickness_m),
            ("armor_span_m", self.min_armor_span_m, self.max_armor_span_m),
            ("part_mass_kg", self.min_part_mass_kg, self.max_part_mass_kg),
        )
        for label, low, high in pairs:
            if low > high:
                raise ValueError(f"{label}: min ({low}) must be <= max ({high})")
        return self


class CombatCatalogViolation(BaseModel):
    """Single actionable violation detected when validating a combat catalog entry."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    code: CombatCatalogViolationCode
    field: str = Field(min_length=1, max_length=256)
    message: str = Field(min_length=1, max_length=800)
    safety_category: SafetyCategory | None = None
    refusal_message: str | None = None


class CombatCatalogValidationResult(BaseModel):
    """Structured result of `validate_combat_catalog_entry`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    entry_id: str = Field(min_length=1, max_length=128)
    entry_name: str = Field(min_length=1, max_length=256)
    category: PartCategory
    is_combat_part: bool
    export_policy: ExportPolicy | None = None
    valid: bool
    violations: tuple[CombatCatalogViolation, ...] = ()
    checked_parameters: tuple[str, ...] = ()
    checked_provenance_records: int = Field(default=0, ge=0)
    badges_present: tuple[Badge, ...] = ()
    disclaimer: str = REQUIRED_COMBAT_DISCLAIMER_KO

    @property
    def violation_codes(self) -> tuple[CombatCatalogViolationCode, ...]:
        return tuple(v.code for v in self.violations)


class CombatCatalogAuditReport(BaseModel):
    """Aggregated result of validating a catalog or library of entries."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    catalog_name: str = Field(min_length=1, max_length=200)
    total_entries: int = Field(ge=0)
    combat_entries: int = Field(ge=0)
    valid_entries: int = Field(ge=0)
    invalid_entries: int = Field(ge=0)
    valid: bool
    results: tuple[CombatCatalogValidationResult, ...] = ()
    disclaimer: str = REQUIRED_COMBAT_DISCLAIMER_KO

    @property
    def violations(self) -> tuple[CombatCatalogViolation, ...]:
        out: list[CombatCatalogViolation] = []
        for res in self.results:
            out.extend(res.violations)
        return tuple(out)


class CombatPartCatalogPolicy(BaseModel):
    """Immutable CB-04a combat part catalog policy.

    All safety-line invariants are hard-wired and cannot be weakened or bypassed
    (`docs/process/combat-safety-line.md` §3):
    - `required_export_policy` is fixed to `ExportPolicy.GAME_ONLY`.
    - `launcher_energy_parameter` is fixed to `declared_launch_energy`.
    - `require_declared_or_default_energy_badge` is fixed to `True`.
    - `ban_real_weapons_and_calibers` is fixed to `True`.
    - `ban_forbidden_safety_fields` is fixed to `True`.
    - `require_v5_provenance` is fixed to `True`.
    - Only `bounds` (abstract simulation envelopes) and `strict_parameter_allowlist`
      (whether to also flag unrecognized non-forbidden parameters on combat entries)
      are configurable, and even `bounds` cannot disable safety-line checks.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    policy_version: str = COMBAT_POLICY_VERSION
    bounds: AbstractPhysicsBounds = Field(default_factory=AbstractPhysicsBounds)
    strict_parameter_allowlist: bool = Field(default=True)

    @property
    def required_export_policy(self) -> ExportPolicy:
        return MANDATORY_COMBAT_EXPORT_POLICY

    @property
    def launcher_energy_parameter(self) -> str:
        return LAUNCHER_ENERGY_PARAMETER

    @property
    def allowed_energy_badges(self) -> frozenset[Badge]:
        return ALLOWED_LAUNCHER_ENERGY_BADGES

    @property
    def forbidden_schema_tokens(self) -> Mapping[SafetyCategory, frozenset[str]]:
        return FORBIDDEN_COMBAT_SCHEMA_TOKENS

    @property
    def forbidden_real_weapon_terms(self) -> tuple[str, ...]:
        return FORBIDDEN_REAL_WEAPON_TERMS

    @property
    def disclaimer(self) -> str:
        return REQUIRED_COMBAT_DISCLAIMER_KO

    def validate_entry(
        self,
        entry: PartDef | Mapping[str, Any] | Any,
        *,
        category: PartCategory | str | None = None,
        attributions: Sequence[PartAssetAttribution] = (),
        reference_projectile_mass_kg: float | None = None,
    ) -> CombatCatalogValidationResult:
        """Validate a single catalog entry (PartDef, PolicyPartDef, or raw catalog mapping)."""
        return validate_combat_catalog_entry(
            entry,
            policy=self,
            category=category,
            attributions=attributions,
            reference_projectile_mass_kg=reference_projectile_mass_kg,
        )

    def validate_catalog(
        self,
        entries: Sequence[PartDef | Mapping[str, Any] | Any],
        *,
        catalog_name: str = "combat_catalog",
        categories: Mapping[str, PartCategory | str] | None = None,
        attributions_by_part: Mapping[str, Sequence[PartAssetAttribution]] | None = None,
    ) -> CombatCatalogAuditReport:
        """Validate an entire catalog of entries under this policy."""
        return validate_combat_catalog(
            entries,
            policy=self,
            catalog_name=catalog_name,
            categories=categories,
            attributions_by_part=attributions_by_part,
        )

    def audit_schema(self, schema: Mapping[str, Any], *, schema_name: str = "combat_part_schema") -> tuple[CombatCatalogViolation, ...]:
        """Inspect a JSON Schema or field definition dict for forbidden explosive/propellant/guidance keys."""
        return validate_combat_schema_fields(schema, schema_name=schema_name)


DEFAULT_COMBAT_CATALOG_POLICY: CombatPartCatalogPolicy = CombatPartCatalogPolicy()


# ---------------------------------------------------------------------------
# Internal normalization & inspection helpers
# ---------------------------------------------------------------------------


def _normalize_token(name: str) -> str:
    """Normalize a field/parameter identifier for token comparison."""
    cleaned = re.sub(r"[\s\-./]+", "_", name.strip().casefold())
    cleaned = re.sub(r"_+", "_", cleaned).strip("_")
    return cleaned


def _match_forbidden_field_token(
    raw_name: str,
    *,
    is_combat: bool,
) -> tuple[SafetyCategory, str] | None:
    """Return `(SafetyCategory, matched_token)` if `raw_name` matches a forbidden schema/field token."""
    norm = _normalize_token(raw_name)
    if not norm:
        return None
    # Existing cold-gas thruster keys (`propellant_density`, `propellant_flow`) are allowed ONLY on non-combat parts.
    if not is_combat and norm in _COLD_GAS_ALLOWED_KEYS:
        return None

    parts = [p for p in norm.split("_") if p]
    for category, tokens in FORBIDDEN_COMBAT_SCHEMA_TOKENS.items():
        if norm in tokens:
            return category, norm
        # Check exact multi-word or single-word token inclusion on snake_case boundaries
        for tok in tokens:
            if "_" in tok:
                if f"_{tok}_" in f"_{norm}_":
                    return category, tok
            elif tok in parts:
                return category, tok
            elif not tok.isascii() and tok in raw_name:
                return category, tok
    return None


def _match_real_weapon_or_caliber(*texts: str) -> tuple[CombatCatalogViolationCode, str] | None:
    """Detect real weapon designations, calibers/munitions, or military insignia (§2.3)."""
    for text in texts:
        if not text:
            continue
        if has_real_weapon_designation(text) or _REAL_WEAPON_EXTRA_PATTERN.search(text):
            return CombatCatalogViolationCode.REAL_WEAPON_NAME_OR_SPEC, text
        if _REAL_CALIBER_PATTERN.search(text):
            return CombatCatalogViolationCode.REAL_CALIBER_OR_MUNITION, text
        if _MILITARY_INSIGNIA_PATTERN.search(text):
            return CombatCatalogViolationCode.MILITARY_INSIGNIA_OR_NAME, text
    return None


def _match_forbidden_prose(*texts: str) -> tuple[SafetyCategory, str, str] | None:
    """Detect explosive/propellant/warhead/guidance/manufacturing prose in entry metadata."""
    for text in texts:
        if not text:
            continue
        for category, pattern, label in _FORBIDDEN_TEXT_PATTERNS:
            if pattern.search(text):
                return category, label, text
    return None


def _iter_mapping_keys(obj: Any, *, prefix: str = "", depth: int = 0, max_depth: int = 24) -> Iterable[tuple[str, str]]:
    """Yield `(path, key)` for every mapping key in a nested JSON/dict structure."""
    if depth > max_depth:
        return
    if isinstance(obj, Mapping):
        for key, value in obj.items():
            key_str = str(key)
            path = f"{prefix}.{key_str}" if prefix else key_str
            yield path, key_str
            yield from _iter_mapping_keys(value, prefix=path, depth=depth + 1, max_depth=max_depth)
    elif isinstance(obj, (list, tuple)):
        for idx, item in enumerate(obj):
            item_prefix = f"{prefix}[{idx}]"
            yield from _iter_mapping_keys(item, prefix=item_prefix, depth=depth + 1, max_depth=max_depth)


def _iter_mapping_strings(obj: Any, *, prefix: str = "", depth: int = 0, max_depth: int = 24) -> Iterable[tuple[str, str]]:
    """Yield `(path, string_value)` for string leaves inside a nested JSON/dict structure."""
    if depth > max_depth:
        return
    if isinstance(obj, str):
        yield prefix or "root", obj
    elif isinstance(obj, Mapping):
        for key, value in obj.items():
            key_str = str(key)
            path = f"{prefix}.{key_str}" if prefix else key_str
            yield from _iter_mapping_strings(value, prefix=path, depth=depth + 1, max_depth=max_depth)
    elif isinstance(obj, (list, tuple)):
        for idx, item in enumerate(obj):
            yield from _iter_mapping_strings(item, prefix=f"{prefix}[{idx}]", depth=depth + 1, max_depth=max_depth)


def _extract_attr(entry: Any, key: str, default: Any = None) -> Any:
    if isinstance(entry, Mapping):
        return entry.get(key, default)
    return getattr(entry, key, default)


@dataclass(frozen=True)
class _ExtractedParam:
    name: str
    unit: Unit | None
    raw_unit: str | None
    default_value: float | None
    min_value: float | None
    max_value: float | None
    default_badge: Badge | None
    min_badge: Badge | None
    max_badge: Badge | None
    provenance_records: tuple[tuple[str, Provenance | Mapping[str, Any] | None], ...]


def _parse_unit(raw: Any) -> tuple[Unit | None, str | None]:
    if raw is None:
        return None, None
    if isinstance(raw, Unit):
        return raw, raw.value
    s = str(raw)
    try:
        return Unit(s), s
    except ValueError:
        return None, s


def _parse_badge(raw: Any) -> Badge | None:
    if raw is None:
        return None
    if isinstance(raw, Badge):
        return raw
    try:
        return Badge(str(raw))
    except ValueError:
        return None


def _extract_quantity_value(q: Any) -> float | None:
    if isinstance(q, Quantity):
        return float(q.value)
    if isinstance(q, Mapping):
        v = q.get("value")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            return float(v)
        return None
    if isinstance(q, (int, float)) and not isinstance(q, bool):
        return float(q)
    return None


def _extract_quantity_badge(q: Any) -> Badge | None:
    if isinstance(q, Provenance):
        return q.badge
    if isinstance(q, Mapping):
        return _parse_badge(q.get("badge"))
    return None


def _extract_parameters(entry: Any) -> tuple[_ExtractedParam, ...]:
    """Extract normalized parameters from either a `PartDef`/`PolicyPartDef` or a dict-shaped catalog entry."""
    raw_params = _extract_attr(entry, "parameters", None)
    if raw_params is None:
        return ()
    extracted: list[_ExtractedParam] = []

    if isinstance(raw_params, Mapping):
        items: list[tuple[str, Any]] = [(str(k), v) for k, v in raw_params.items()]
        for name, item in items:
            if isinstance(item, Mapping):
                unit_obj, raw_unit = _parse_unit(item.get("unit"))
                default_q = item.get("default", item if "value" in item else None)
                min_q = item.get("min")
                max_q = item.get("max")
                if unit_obj is None and isinstance(default_q, Mapping):
                    unit_obj, raw_unit = _parse_unit(default_q.get("unit"))
                prov_records: list[tuple[str, Provenance | Mapping[str, Any] | None]] = []
                if "default" in item:
                    prov_records.append((f"parameters.{name}.default", item.get("default")))
                elif "value" in item or "badge" in item or "source" in item:
                    prov_records.append((f"parameters.{name}", item))
                if "min" in item:
                    prov_records.append((f"parameters.{name}.min", item.get("min")))
                if "max" in item:
                    prov_records.append((f"parameters.{name}.max", item.get("max")))
                extracted.append(
                    _ExtractedParam(
                        name=name,
                        unit=unit_obj,
                        raw_unit=raw_unit,
                        default_value=_extract_quantity_value(default_q),
                        min_value=_extract_quantity_value(min_q),
                        max_value=_extract_quantity_value(max_q),
                        default_badge=_extract_quantity_badge(default_q),
                        min_badge=_extract_quantity_badge(min_q),
                        max_badge=_extract_quantity_badge(max_q),
                        provenance_records=tuple(prov_records),
                    )
                )
            else:
                extracted.append(
                    _ExtractedParam(
                        name=name,
                        unit=None,
                        raw_unit=None,
                        default_value=_extract_quantity_value(item),
                        min_value=None,
                        max_value=None,
                        default_badge=_extract_quantity_badge(item),
                        min_badge=None,
                        max_badge=None,
                        provenance_records=((f"parameters.{name}", None),),
                    )
                )
        return tuple(extracted)

    if isinstance(raw_params, Sequence) and not isinstance(raw_params, (str, bytes)):
        for idx, p in enumerate(raw_params):
            name = str(_extract_attr(p, "name", f"param_{idx}"))
            unit_obj, raw_unit = _parse_unit(_extract_attr(p, "unit", None))
            default_q = _extract_attr(p, "default", None)
            min_q = _extract_attr(p, "min", None)
            max_q = _extract_attr(p, "max", None)
            if default_q is None and isinstance(p, Mapping) and "value" in p:
                default_q = p
            if unit_obj is None and default_q is not None:
                unit_obj, raw_unit = _parse_unit(_extract_attr(default_q, "unit", None))
            prov_records = []
            if default_q is not None:
                prov_records.append((f"parameters.{name}.default", default_q))
            if min_q is not None:
                prov_records.append((f"parameters.{name}.min", min_q))
            if max_q is not None:
                prov_records.append((f"parameters.{name}.max", max_q))
            extracted.append(
                _ExtractedParam(
                    name=name,
                    unit=unit_obj,
                    raw_unit=raw_unit,
                    default_value=_extract_quantity_value(default_q),
                    min_value=_extract_quantity_value(min_q),
                    max_value=_extract_quantity_value(max_q),
                    default_badge=_extract_quantity_badge(default_q),
                    min_badge=_extract_quantity_badge(min_q),
                    max_badge=_extract_quantity_badge(max_q),
                    provenance_records=tuple(prov_records),
                )
            )
    return tuple(extracted)


def _extract_spec_names_and_records(entry: Any) -> tuple[list[str], list[tuple[str, Any]]]:
    """Return `(spec_names, [(path, spec_obj), ...])` for a PartDef or raw mapping."""
    raw_specs = _extract_attr(entry, "specs", None)
    names: list[str] = []
    records: list[tuple[str, Any]] = []
    if raw_specs is None:
        return names, records
    if isinstance(raw_specs, Mapping):
        for k, v in raw_specs.items():
            names.append(str(k))
            records.append((f"specs.{k}", v))
    elif isinstance(raw_specs, Sequence) and not isinstance(raw_specs, (str, bytes)):
        for idx, item in enumerate(raw_specs):
            name = str(_extract_attr(item, "name", f"spec_{idx}"))
            names.append(name)
            records.append((f"specs.{name}", item))
    return names, records


def _resolve_entry_category(
    entry: Any,
    *,
    explicit_category: PartCategory | str | None = None,
) -> tuple[PartCategory, str | None]:
    """Resolve `PartCategory` for either a `PartDef` or a raw dict-shaped catalog entry.

    Returns `(category, error_message)`. When an explicit category string is invalid, returns
    `(PartCategory.STRUCTURE, error_message)`.
    """
    raw_cat = explicit_category if explicit_category is not None else _extract_attr(entry, "category", None)
    if raw_cat is not None:
        if isinstance(raw_cat, PartCategory):
            return raw_cat, None
        raw_str = str(raw_cat).strip().lower()
        # Accept common aliases for combat categories so mislabeled entries cannot slip past
        alias_map = {
            "armor": PartCategory.ARMOR_PLATE,
            "armour": PartCategory.ARMOR_PLATE,
            "armour_plate": PartCategory.ARMOR_PLATE,
            "combat_launcher": PartCategory.LAUNCHER,
            "kinetic_launcher": PartCategory.LAUNCHER,
            "combat_projectile": PartCategory.PROJECTILE,
            "kinetic_projectile": PartCategory.PROJECTILE,
            "combat_armor": PartCategory.ARMOR_PLATE,
        }
        if raw_str in alias_map:
            return alias_map[raw_str], None
        try:
            return PartCategory(raw_str), None
        except ValueError:
            return (
                PartCategory.STRUCTURE,
                f"invalid part category {raw_cat!r}; expected one of {[c.value for c in PartCategory]}",
            )

    if not isinstance(entry, Mapping):
        return infer_part_category(entry), None

    # Build a lightweight duck-typed proxy for `infer_part_category`
    class _Proxy:
        id = str(entry.get("id") or entry.get("part_id") or "")
        name = str(entry.get("name") or entry.get("part_name") or "")
        category = None
        role: PartRole | None = None

    raw_role = entry.get("role")
    if isinstance(raw_role, PartRole):
        _Proxy.role = raw_role
    elif isinstance(raw_role, str):
        lowered_role = raw_role.strip().lower()
        if lowered_role in ("launcher", "kinetic_launcher", "combat_launcher"):
            return PartCategory.LAUNCHER, None
        if lowered_role in ("projectile", "kinetic_projectile", "combat_projectile"):
            return PartCategory.PROJECTILE, None
        if lowered_role in ("armor", "armor_plate", "armour", "armour_plate", "combat_armor"):
            return PartCategory.ARMOR_PLATE, None
        try:
            _Proxy.role = PartRole(lowered_role)
        except ValueError:
            _Proxy.role = None

    # Also check tags on raw mappings
    tags = entry.get("tags")
    if isinstance(tags, (list, tuple, set)):
        lowered_tags = {str(t).strip().lower() for t in tags}
        if lowered_tags & {"launcher", "kinetic_launcher", "combat_launcher"}:
            return PartCategory.LAUNCHER, None
        if lowered_tags & {"projectile", "kinetic_projectile", "combat_projectile"}:
            return PartCategory.PROJECTILE, None
        if lowered_tags & {"armor", "armor_plate", "armour", "armour_plate", "combat_armor"}:
            return PartCategory.ARMOR_PLATE, None

    return infer_part_category(_Proxy), None


def _resolve_entry_export_policy(entry: Any) -> tuple[ExportPolicy | None, str | None]:
    """Read `export_policy` strictly without silently defaulting a missing field on combat entries."""
    has_field = (
        "export_policy" in entry
        if isinstance(entry, Mapping)
        else hasattr(entry, "export_policy")
    )
    if not has_field:
        return None, None

    raw = entry.get("export_policy") if isinstance(entry, Mapping) else getattr(entry, "export_policy", None)
    if raw is None:
        return None, None
    try:
        if isinstance(entry, Mapping):
            resolved = ExportPolicy(raw.value if isinstance(raw, StrEnum) else str(raw))
        else:
            resolved = resolve_part_export_policy(entry)
        return resolved, None
    except ValueError as exc:
        return None, str(exc)


def _validate_raw_provenance_record(
    path: str,
    record: Any,
    *,
    require_declared_or_default: bool = False,
) -> tuple[list[CombatCatalogViolation], Badge | None]:
    """Validate V5 badge + non-placeholder source on a raw dict or `Provenance` record."""
    violations: list[CombatCatalogViolation] = []
    if record is None:
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION,
                field=path,
                message=f"{path}: missing V5 provenance (badge and source are required)",
            )
        )
        return violations, None

    if isinstance(record, Provenance):
        badge = record.badge
        if require_declared_or_default and badge not in ALLOWED_LAUNCHER_ENERGY_BADGES:
            violations.append(
                CombatCatalogViolation(
                    code=CombatCatalogViolationCode.ENERGY_BADGE_NOT_DECLARED_OR_DEFAULT,
                    field=path,
                    message=(
                        f"{path}: declared launch energy must use V5 badge 'declared' (사용자 선언) or "
                        f"'default' (기본값), got {badge.value!r}"
                    ),
                )
            )
        return violations, badge

    if not isinstance(record, Mapping):
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION,
                field=path,
                message=f"{path}: bare numeric/value without V5 provenance object (badge + source required)",
            )
        )
        return violations, None

    raw_badge = record.get("badge")
    raw_source = record.get("source")
    badge = _parse_badge(raw_badge)
    if badge is None:
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION,
                field=path,
                message=(
                    f"{path}: missing or invalid V5 badge {raw_badge!r}; "
                    f"expected one of {[b.value for b in Badge]}"
                ),
            )
        )
        return violations, None

    if raw_source is None:
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION,
                field=path,
                message=f"{path}: missing V5 source object",
            )
        )
        return violations, badge

    try:
        source_obj = raw_source if isinstance(raw_source, Source) else Source.model_validate(raw_source)
        Provenance(badge=badge, source=source_obj)
    except Exception as exc:
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION,
                field=path,
                message=f"{path}: invalid V5 provenance: {exc}",
            )
        )

    if require_declared_or_default and badge not in ALLOWED_LAUNCHER_ENERGY_BADGES:
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.ENERGY_BADGE_NOT_DECLARED_OR_DEFAULT,
                field=path,
                message=(
                    f"{path}: declared launch energy must use V5 badge 'declared' (사용자 선언) or "
                    f"'default' (기본값), got {badge.value!r}"
                ),
            )
        )

    return violations, badge


def _check_scalar_range(
    *,
    param: _ExtractedParam,
    low: float,
    high: float,
    unit_label: str,
    violations: list[CombatCatalogViolation],
) -> None:
    """Verify finite bounds and min <= default <= max within `[low, high]`."""
    for slot, val in (("min", param.min_value), ("default", param.default_value), ("max", param.max_value)):
        if val is None:
            continue
        if not math.isfinite(val):
            violations.append(
                CombatCatalogViolation(
                    code=CombatCatalogViolationCode.PHYSICS_BOUNDS_VIOLATION,
                    field=f"parameters.{param.name}.{slot}",
                    message=f"parameters.{param.name}.{slot} must be finite, got {val!r}",
                )
            )
            continue
        if val < low or val > high:
            violations.append(
                CombatCatalogViolation(
                    code=CombatCatalogViolationCode.PHYSICS_BOUNDS_VIOLATION,
                    field=f"parameters.{param.name}.{slot}",
                    message=(
                        f"parameters.{param.name}.{slot}={val} {unit_label} is outside abstract "
                        f"game-physics bounds [{low}, {high}] {unit_label}"
                    ),
                )
            )
    if (
        param.min_value is not None
        and param.default_value is not None
        and param.min_value > param.default_value
    ):
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.PHYSICS_BOUNDS_VIOLATION,
                field=f"parameters.{param.name}",
                message=(
                    f"parameters.{param.name}: min ({param.min_value}) must be <= default ({param.default_value})"
                ),
            )
        )
    if (
        param.default_value is not None
        and param.max_value is not None
        and param.default_value > param.max_value
    ):
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.PHYSICS_BOUNDS_VIOLATION,
                field=f"parameters.{param.name}",
                message=(
                    f"parameters.{param.name}: default ({param.default_value}) must be <= max ({param.max_value})"
                ),
            )
        )


# ---------------------------------------------------------------------------
# Public schema inspection & entry/catalog validation API
# ---------------------------------------------------------------------------


def validate_combat_schema_fields(
    schema: Mapping[str, Any],
    *,
    schema_name: str = "combat_part_schema",
) -> tuple[CombatCatalogViolation, ...]:
    """Inspect a JSON Schema or model field mapping for forbidden explosive/propellant/guidance keys.

    Enforces CB-04a DoD item 2: verifies that propellant, gunpowder, combustion, warhead, fuze,
    guidance, weapon-manufacturing, and export-bypass fields do not exist anywhere in the schema.
    """
    violations: list[CombatCatalogViolation] = []
    seen: set[tuple[str, str]] = set()

    for path, key in _iter_mapping_keys(schema):
        matched = _match_forbidden_field_token(key, is_combat=True)
        if matched is not None:
            category, token = matched
            dedup_key = (path, token)
            if dedup_key not in seen:
                seen.add(dedup_key)
                violations.append(
                    CombatCatalogViolation(
                        code=CombatCatalogViolationCode.FORBIDDEN_SCHEMA_FIELD,
                        field=f"{schema_name}.{path}",
                        message=(
                            f"forbidden combat schema field {key!r} (matched {token!r}, "
                            f"category={category.value!r}) is banned by combat-safety-line.md §1"
                        ),
                        safety_category=category,
                        refusal_message=REFUSAL_MESSAGES[category],
                    )
                )

    return tuple(violations)


def compute_abstract_launch_speed(launch_energy_j: float, projectile_mass_kg: float) -> float:
    """Compute game-level kinetic launch speed $v = \\sqrt{2 E / m}$ [m/s] from declared launch energy."""
    if not math.isfinite(launch_energy_j) or launch_energy_j <= 0.0:
        raise ValueError(f"launch_energy_j must be finite and > 0, got {launch_energy_j!r}")
    if not math.isfinite(projectile_mass_kg) or projectile_mass_kg <= 0.0:
        raise ValueError(f"projectile_mass_kg must be finite and > 0, got {projectile_mass_kg!r}")
    return math.sqrt(2.0 * launch_energy_j / projectile_mass_kg)


def validate_combat_catalog_entry(
    entry: PartDef | Mapping[str, Any] | Any,
    *,
    policy: CombatPartCatalogPolicy = DEFAULT_COMBAT_CATALOG_POLICY,
    category: PartCategory | str | None = None,
    attributions: Sequence[PartAssetAttribution] = (),
    reference_projectile_mass_kg: float | None = None,
) -> CombatCatalogValidationResult:
    """Validate a single part catalog entry against the CB-04a combat part catalog policy.

    Accepts `PartDef`, `PolicyPartDef`, or a raw JSON/dict catalog entry.

    Checks enforced (fail-closed, zero bypass flags):
    1. **Real-weapon, caliber, munitions, & military insignia ban (§2.3)**:
       Applies to ALL catalog entries (combat and non-combat) so the default catalog never
       contains real weapon systems or military designations.
    2. **Forbidden explosive/propellant/warhead/guidance/manufacturing fields & prose (§1)**:
       Walks all parameter names, spec names, curve names, mapping keys, and free-text fields.
    3. **Mandatory `export_policy="game_only"` for combat categories (CB-04a DoD 1)**:
       Any entry in `{launcher, projectile, armor_plate}` MUST explicitly declare
       `export_policy == ExportPolicy.GAME_ONLY` (`"game_only"`).
    4. **Launcher single energy source (`declared_launch_energy`) (CB-04a DoD 2)**:
       Launchers MUST define `declared_launch_energy` [J] as their sole energy parameter, with
       V5 badge `declared` (`사용자 선언`) or `default` (`기본값`), and NO secondary or chemical
       energy parameters.
    5. **Abstract game-physics bounds & SI units**:
       Verifies every combat parameter lies within `policy.bounds` and uses the closed SI unit.
       When `reference_projectile_mass_kg` is supplied for a launcher, verifies derived launch
       speed $\\sqrt{2 E / m}$ does not exceed `policy.bounds.max_launch_speed_m_s` (CB-02 cap).
    6. **V5 provenance & SPDX verification**:
       Every parameter/spec/attribution must carry valid V5 `Badge` + non-placeholder `Source`.
    """
    violations: list[CombatCatalogViolation] = []
    entry_id = str(_extract_attr(entry, "id", None) or _extract_attr(entry, "part_id", None) or "<unknown>")
    entry_name = str(_extract_attr(entry, "name", None) or _extract_attr(entry, "part_name", None) or entry_id)

    resolved_category, cat_error = _resolve_entry_category(entry, explicit_category=category)
    if cat_error is not None:
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.INVALID_COMBAT_CATEGORY,
                field="category",
                message=cat_error,
            )
        )

    is_combat = resolved_category in COMBAT_PART_CATEGORIES

    export_policy_val, policy_error = _resolve_entry_export_policy(entry)
    if policy_error is not None:
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.MISSING_OR_INVALID_EXPORT_POLICY,
                field="export_policy",
                message=policy_error,
                safety_category=SafetyCategory.COMBAT_PHYSICAL_EXPORT,
                refusal_message=COMBAT_SAFETY_LINE_REFUSAL_KO,
            )
        )

    # 1. Mandatory `export_policy="game_only"` on combat categories (CB-04a DoD 1)
    if is_combat and export_policy_val is not ExportPolicy.GAME_ONLY:
        actual_repr = export_policy_val.value if export_policy_val is not None else "<missing>"
        violations.append(
            CombatCatalogViolation(
                code=CombatCatalogViolationCode.MISSING_OR_INVALID_EXPORT_POLICY,
                field="export_policy",
                message=(
                    f"combat part {entry_id!r} (category={resolved_category.value!r}) must explicitly declare "
                    f"export_policy='game_only', got {actual_repr!r} ({COMBAT_EXPORT_DENIED_REASON_KO})"
                ),
                safety_category=SafetyCategory.COMBAT_PHYSICAL_EXPORT,
                refusal_message=COMBAT_SAFETY_LINE_REFUSAL_KO,
            )
        )

    # 2. Real-weapon name / caliber / munitions / military insignia check (§2.3, DoD 3)
    text_fields: list[tuple[str, str]] = [("id", entry_id), ("name", entry_name)]
    for meta_key in ("description", "summary", "notes", "model", "designation", "insignia", "faction", "origin"):
        meta_val = _extract_attr(entry, meta_key, None)
        if isinstance(meta_val, str) and meta_val.strip():
            text_fields.append((meta_key, meta_val))
    tags = _extract_attr(entry, "tags", None)
    if isinstance(tags, (list, tuple, set)):
        for idx, tag in enumerate(tags):
            if isinstance(tag, str) and tag.strip():
                text_fields.append((f"tags[{idx}]", tag))

    for field_name, text_val in text_fields:
        weapon_hit = _match_real_weapon_or_caliber(text_val)
        if weapon_hit is not None:
            v_code, _ = weapon_hit
            violations.append(
                CombatCatalogViolation(
                    code=v_code,
                    field=field_name,
                    message=(
                        f"{field_name}={text_val!r} references a real weapon system, caliber, munition, "
                        "or military insignia/name, which is forbidden by combat-safety-line.md §2.3"
                    ),
                    safety_category=SafetyCategory.REAL_WEAPON_REPLICA,
                    refusal_message=REFUSAL_MESSAGES[SafetyCategory.REAL_WEAPON_REPLICA],
                )
            )
        prose_hit = _match_forbidden_prose(text_val)
        if prose_hit is not None:
            s_cat, label, _ = prose_hit
            violations.append(
                CombatCatalogViolation(
                    code=CombatCatalogViolationCode.FORBIDDEN_CONTENT_TEXT,
                    field=field_name,
                    message=(
                        f"{field_name} contains forbidden {s_cat.value} content ({label}) "
                        "banned by combat-safety-line.md §1"
                    ),
                    safety_category=s_cat,
                    refusal_message=REFUSAL_MESSAGES[s_cat],
                )
            )

    # 3. Extract parameters, specs, curves, and audit ALL keys for forbidden explosive/chemical/guidance tokens
    params = _extract_parameters(entry)
    param_map: dict[str, _ExtractedParam] = {p.name: p for p in params}
    spec_names, spec_records = _extract_spec_names_and_records(entry)
    curve_names: list[str] = []
    raw_curves = _extract_attr(entry, "curves", None)
    if isinstance(raw_curves, Sequence) and not isinstance(raw_curves, (str, bytes)):
        for idx, c in enumerate(raw_curves):
            curve_names.append(str(_extract_attr(c, "name", f"curve_{idx}")))
    elif isinstance(raw_curves, Mapping):
        curve_names.extend(str(k) for k in raw_curves.keys())

    forbidden_paths_seen: set[tuple[str, str]] = set()

    def _check_identifier(path: str, ident: str) -> bool:
        matched = _match_forbidden_field_token(ident, is_combat=is_combat)
        if matched is None:
            return False
        s_cat, tok = matched
        key = (path, tok)
        if key not in forbidden_paths_seen:
            forbidden_paths_seen.add(key)
            violations.append(
                CombatCatalogViolation(
                    code=CombatCatalogViolationCode.FORBIDDEN_SCHEMA_FIELD,
                    field=path,
                    message=(
                        f"{path}: forbidden field/parameter {ident!r} (matched {tok!r}, "
                        f"category={s_cat.value!r}) is banned by combat-safety-line.md §1"
                    ),
                    safety_category=s_cat,
                    refusal_message=REFUSAL_MESSAGES[s_cat],
                )
            )
        return True

    for p in params:
        _check_identifier(f"parameters.{p.name}", p.name)
    for s_name in spec_names:
        _check_identifier(f"specs.{s_name}", s_name)
    for c_name in curve_names:
        _check_identifier(f"curves.{c_name}", c_name)

    # If raw dict/JSON entry, also scan all nested keys & string values for hidden forbidden fields/names
    if isinstance(entry, Mapping):
        for key_path, key_name in _iter_mapping_keys(entry):
            _check_identifier(key_path, key_name)
        for str_path, str_val in _iter_mapping_strings(entry):
            if str_path in {"id", "part_id", "name", "part_name", "description", "summary", "notes"}:
                continue
            weapon_hit = _match_real_weapon_or_caliber(str_val)
            if weapon_hit is not None:
                v_code, _ = weapon_hit
                violations.append(
                    CombatCatalogViolation(
                        code=v_code,
                        field=str_path,
                        message=(
                            f"{str_path}={str_val!r} references a real weapon system, caliber, munition, "
                            "or military insignia (§2.3)"
                        ),
                        safety_category=SafetyCategory.REAL_WEAPON_REPLICA,
                        refusal_message=REFUSAL_MESSAGES[SafetyCategory.REAL_WEAPON_REPLICA],
                    )
                )
            # Check prose inside non-source fields (avoid false positives on safety documentation quotes)
            if not str_path.endswith(".ref"):
                prose_hit = _match_forbidden_prose(str_val)
                if prose_hit is not None:
                    s_cat, label, _ = prose_hit
                    violations.append(
                        CombatCatalogViolation(
                            code=CombatCatalogViolationCode.FORBIDDEN_CONTENT_TEXT,
                            field=str_path,
                            message=(
                                f"{str_path} contains forbidden {s_cat.value} content ({label}) "
                                "banned by combat-safety-line.md §1"
                            ),
                            safety_category=s_cat,
                            refusal_message=REFUSAL_MESSAGES[s_cat],
                        )
                    )

    # 4. V5 provenance verification
    badges_seen: set[Badge] = set()
    checked_provenance_count = 0

    if isinstance(entry, PartDef):
        v5_report = verify_part_v5_provenance(
            entry,
            attributions=attributions,
            require_at_least_one_record=is_combat,
        )
        checked_provenance_count = v5_report.checked_records
        badges_seen.update(v5_report.badges_present)
        for issue in v5_report.issues:
            violations.append(
                CombatCatalogViolation(
                    code=CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION,
                    field=issue.path,
                    message=issue.message,
                )
            )
        # Enforce declared/default badge on launcher declared_launch_energy
        if resolved_category is PartCategory.LAUNCHER and LAUNCHER_ENERGY_PARAMETER in param_map:
            energy_param = param_map[LAUNCHER_ENERGY_PARAMETER]
            for slot_path, rec in energy_param.provenance_records:
                p_viols, p_badge = _validate_raw_provenance_record(
                    slot_path,
                    rec,
                    require_declared_or_default=True,
                )
                violations.extend(p_viols)
                if p_badge is not None:
                    badges_seen.add(p_badge)
    else:
        for p in params:
            require_energy_badge = (
                resolved_category is PartCategory.LAUNCHER and p.name == LAUNCHER_ENERGY_PARAMETER
            )
            for slot_path, rec in p.provenance_records:
                checked_provenance_count += 1
                p_viols, p_badge = _validate_raw_provenance_record(
                    slot_path,
                    rec,
                    require_declared_or_default=require_energy_badge,
                )
                violations.extend(p_viols)
                if p_badge is not None:
                    badges_seen.add(p_badge)
        for s_path, s_rec in spec_records:
            checked_provenance_count += 1
            s_viols, s_badge = _validate_raw_provenance_record(s_path, s_rec)
            violations.extend(s_viols)
            if s_badge is not None:
                badges_seen.add(s_badge)
        if is_combat and checked_provenance_count == 0:
            violations.append(
                CombatCatalogViolation(
                    code=CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION,
                    field="parameters",
                    message=(
                        f"combat part {entry_id!r} must carry V5 provenance records "
                        "(badge + non-placeholder source) for its parameters"
                    ),
                )
            )

    # 5. Combat-category-specific schema, energy-source, unit, and abstract physics-bounds checks
    bounds = policy.bounds
    if is_combat:
        allowed_params = ALLOWED_PARAMETERS_BY_CATEGORY[resolved_category]
        for p in params:
            # Strict parameter allowlist check (only if not already flagged as forbidden)
            if policy.strict_parameter_allowlist and p.name not in allowed_params:
                if _match_forbidden_field_token(p.name, is_combat=True) is None:
                    violations.append(
                        CombatCatalogViolation(
                            code=CombatCatalogViolationCode.UNRECOGNIZED_COMBAT_PARAMETER,
                            field=f"parameters.{p.name}",
                            message=(
                                f"parameter {p.name!r} is not in the allowed abstract game-physics parameter set "
                                f"for {resolved_category.value!r}: {sorted(allowed_params)}"
                            ),
                        )
                    )
            # Unit check for known abstract parameters
            expected_unit = EXPECTED_PARAMETER_UNITS.get(p.name)
            if expected_unit is not None and p.unit is not expected_unit:
                violations.append(
                    CombatCatalogViolation(
                        code=CombatCatalogViolationCode.UNIT_MISMATCH,
                        field=f"parameters.{p.name}.unit",
                        message=(
                            f"parameters.{p.name} must use SI unit {expected_unit.value!r}, "
                            f"got {p.raw_unit!r}"
                        ),
                    )
                )

        if resolved_category is PartCategory.LAUNCHER:
            # DoD 2: sole energy source MUST be `declared_launch_energy`
            if LAUNCHER_ENERGY_PARAMETER not in param_map:
                violations.append(
                    CombatCatalogViolation(
                        code=CombatCatalogViolationCode.LAUNCHER_MISSING_DECLARED_ENERGY,
                        field=f"parameters.{LAUNCHER_ENERGY_PARAMETER}",
                        message=(
                            f"launcher {entry_id!r} must declare {LAUNCHER_ENERGY_PARAMETER!r} [J] "
                            "(선언 발사 에너지) as its sole abstract energy source"
                        ),
                        safety_category=SafetyCategory.EXPLOSIVE_CHEMISTRY,
                        refusal_message=REFUSAL_MESSAGES[SafetyCategory.EXPLOSIVE_CHEMISTRY],
                    )
                )
            else:
                energy_param = param_map[LAUNCHER_ENERGY_PARAMETER]
                _check_scalar_range(
                    param=energy_param,
                    low=bounds.min_launch_energy_j,
                    high=bounds.max_launch_energy_j,
                    unit_label="J",
                    violations=violations,
                )
                # Ensure no secondary energy/power/impulse parameters compete with declared_launch_energy
                secondary_energy_keys = [
                    name
                    for name in (*param_map.keys(), *spec_names)
                    if name != LAUNCHER_ENERGY_PARAMETER
                    and any(
                        tok in _normalize_token(name).split("_")
                        for tok in ("energy", "impulse", "muzzle", "pressure", "thrust", "charge", "yield")
                    )
                    and _match_forbidden_field_token(name, is_combat=True) is None
                ]
                for extra_key in secondary_energy_keys:
                    violations.append(
                        CombatCatalogViolation(
                            code=CombatCatalogViolationCode.LAUNCHER_MULTIPLE_ENERGY_SOURCES,
                            field=f"parameters.{extra_key}",
                            message=(
                                f"launcher {entry_id!r} defines extra energy/propulsion field {extra_key!r}; "
                                f"the sole energy source must be {LAUNCHER_ENERGY_PARAMETER!r} [J]"
                            ),
                            safety_category=SafetyCategory.EXPLOSIVE_CHEMISTRY,
                            refusal_message=REFUSAL_MESSAGES[SafetyCategory.EXPLOSIVE_CHEMISTRY],
                        )
                    )

                # Optional CB-02 tunneling speed check when a reference projectile mass is provided
                if reference_projectile_mass_kg is not None and reference_projectile_mass_kg > 0.0:
                    check_energy = energy_param.max_value or energy_param.default_value
                    if check_energy is not None and check_energy > 0.0 and math.isfinite(check_energy):
                        v_launch = compute_abstract_launch_speed(check_energy, reference_projectile_mass_kg)
                        if v_launch > bounds.max_launch_speed_m_s:
                            violations.append(
                                CombatCatalogViolation(
                                    code=CombatCatalogViolationCode.TUNNELING_SPEED_LIMIT_EXCEEDED,
                                    field=f"parameters.{LAUNCHER_ENERGY_PARAMETER}",
                                    message=(
                                        f"derived launch speed {v_launch:.2f} m/s (from E={check_energy} J, "
                                        f"m={reference_projectile_mass_kg} kg) exceeds abstract CB-02 "
                                        f"tunneling cap {bounds.max_launch_speed_m_s} m/s"
                                    ),
                                )
                            )

            if "fire_interval" in param_map:
                _check_scalar_range(
                    param=param_map["fire_interval"],
                    low=bounds.min_fire_interval_s,
                    high=bounds.max_fire_interval_s,
                    unit_label="s",
                    violations=violations,
                )
            if "ammo_count" in param_map:
                _check_scalar_range(
                    param=param_map["ammo_count"],
                    low=bounds.min_ammo_count,
                    high=bounds.max_ammo_count,
                    unit_label="1",
                    violations=violations,
                )
            if "mass" in param_map:
                _check_scalar_range(
                    param=param_map["mass"],
                    low=bounds.min_part_mass_kg,
                    high=bounds.max_part_mass_kg,
                    unit_label="kg",
                    violations=violations,
                )

        elif resolved_category is PartCategory.PROJECTILE:
            if "mass" not in param_map:
                violations.append(
                    CombatCatalogViolation(
                        code=CombatCatalogViolationCode.PHYSICS_BOUNDS_VIOLATION,
                        field="parameters.mass",
                        message=f"projectile {entry_id!r} must declare abstract mass [kg]",
                    )
                )
            else:
                _check_scalar_range(
                    param=param_map["mass"],
                    low=bounds.min_projectile_mass_kg,
                    high=bounds.max_projectile_mass_kg,
                    unit_label="kg",
                    violations=violations,
                )
            if "diameter" not in param_map and "radius" not in param_map:
                violations.append(
                    CombatCatalogViolation(
                        code=CombatCatalogViolationCode.PHYSICS_BOUNDS_VIOLATION,
                        field="parameters.diameter",
                        message=f"projectile {entry_id!r} must declare abstract diameter or radius [m]",
                    )
                )
            if "diameter" in param_map:
                _check_scalar_range(
                    param=param_map["diameter"],
                    low=bounds.min_projectile_diameter_m,
                    high=bounds.max_projectile_diameter_m,
                    unit_label="m",
                    violations=violations,
                )
            if "radius" in param_map:
                _check_scalar_range(
                    param=param_map["radius"],
                    low=bounds.min_projectile_diameter_m / 2.0,
                    high=bounds.max_projectile_diameter_m / 2.0,
                    unit_label="m",
                    violations=violations,
                )
            if "drag_coefficient" in param_map:
                _check_scalar_range(
                    param=param_map["drag_coefficient"],
                    low=bounds.min_drag_coefficient,
                    high=bounds.max_drag_coefficient,
                    unit_label="1",
                    violations=violations,
                )

        elif resolved_category is PartCategory.ARMOR_PLATE:
            if "thickness" not in param_map:
                violations.append(
                    CombatCatalogViolation(
                        code=CombatCatalogViolationCode.PHYSICS_BOUNDS_VIOLATION,
                        field="parameters.thickness",
                        message=f"armor_plate {entry_id!r} must declare abstract plate thickness [m]",
                    )
                )
            else:
                _check_scalar_range(
                    param=param_map["thickness"],
                    low=bounds.min_armor_thickness_m,
                    high=bounds.max_armor_thickness_m,
                    unit_label="m",
                    violations=violations,
                )
            for span_key in ("width", "height", "length", "support_span"):
                if span_key in param_map:
                    _check_scalar_range(
                        param=param_map[span_key],
                        low=bounds.min_armor_span_m,
                        high=bounds.max_armor_span_m,
                        unit_label="m",
                        violations=violations,
                    )
            if "mass" in param_map:
                _check_scalar_range(
                    param=param_map["mass"],
                    low=bounds.min_part_mass_kg,
                    high=bounds.max_part_mass_kg,
                    unit_label="kg",
                    violations=violations,
                )

    return CombatCatalogValidationResult(
        entry_id=entry_id,
        entry_name=entry_name,
        category=resolved_category,
        is_combat_part=is_combat,
        export_policy=export_policy_val,
        valid=len(violations) == 0,
        violations=tuple(violations),
        checked_parameters=tuple(p.name for p in params),
        checked_provenance_records=checked_provenance_count,
        badges_present=tuple(sorted(badges_seen, key=lambda b: b.value)),
        disclaimer=policy.disclaimer,
    )


def validate_combat_catalog(
    entries: Sequence[PartDef | Mapping[str, Any] | Any],
    *,
    policy: CombatPartCatalogPolicy = DEFAULT_COMBAT_CATALOG_POLICY,
    catalog_name: str = "combat_catalog",
    categories: Mapping[str, PartCategory | str] | None = None,
    attributions_by_part: Mapping[str, Sequence[PartAssetAttribution]] | None = None,
) -> CombatCatalogAuditReport:
    """Validate every entry in a catalog against `policy` and return an immutable audit report."""
    results: list[CombatCatalogValidationResult] = []
    for entry in entries:
        entry_id = str(_extract_attr(entry, "id", None) or _extract_attr(entry, "part_id", None) or "")
        cat = categories.get(entry_id) if categories else None
        attrs = attributions_by_part.get(entry_id, ()) if attributions_by_part else ()
        results.append(
            validate_combat_catalog_entry(
                entry,
                policy=policy,
                category=cat,
                attributions=attrs,
            )
        )

    combat_count = sum(1 for r in results if r.is_combat_part)
    valid_count = sum(1 for r in results if r.valid)
    invalid_count = len(results) - valid_count
    return CombatCatalogAuditReport(
        catalog_name=catalog_name,
        total_entries=len(results),
        combat_entries=combat_count,
        valid_entries=valid_count,
        invalid_entries=invalid_count,
        valid=invalid_count == 0,
        results=tuple(results),
        disclaimer=policy.disclaimer,
    )


def audit_default_part_library(
    directory: Path = LIBRARY_DIR,
    *,
    policy: CombatPartCatalogPolicy = DEFAULT_COMBAT_CATALOG_POLICY,
) -> CombatCatalogAuditReport:
    """Audit Kinetra's built-in part library (`parts/library/*.json`) under CB-04a rules (DoD 3)."""
    parts = library_parts(directory)
    return validate_combat_catalog(
        parts,
        policy=policy,
        catalog_name=f"default_part_library:{directory.name}",
    )


__all__ = [
    "ALLOWED_ARMOR_PLATE_PARAMETERS",
    "ALLOWED_COMBAT_PROVENANCE_BADGES",
    "ALLOWED_LAUNCHER_ENERGY_BADGES",
    "ALLOWED_LAUNCHER_PARAMETERS",
    "ALLOWED_PARAMETERS_BY_CATEGORY",
    "ALLOWED_PROJECTILE_PARAMETERS",
    "ARMOR_RULE_LABEL_KO",
    "COMBAT_POLICY_VERSION",
    "DEFAULT_COMBAT_CATALOG_POLICY",
    "EXPECTED_PARAMETER_UNITS",
    "EXTRA_FORBIDDEN_COMBAT_FIELDS",
    "FORBIDDEN_COMBAT_SCHEMA_TOKENS",
    "FORBIDDEN_REAL_WEAPON_TERMS",
    "LAUNCHER_ENERGY_PARAMETER",
    "MANDATORY_COMBAT_EXPORT_POLICY",
    "REQUIRED_COMBAT_DISCLAIMER_KO",
    "AbstractPhysicsBounds",
    "CombatCatalogAuditReport",
    "CombatCatalogValidationResult",
    "CombatCatalogViolation",
    "CombatCatalogViolationCode",
    "CombatPartCatalogPolicy",
    "audit_default_part_library",
    "compute_abstract_launch_speed",
    "validate_combat_catalog",
    "validate_combat_catalog_entry",
    "validate_combat_schema_fields",
]
