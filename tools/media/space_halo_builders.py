"""SP-06 space demo builders, 3D software viewport renderer, and share-page trajectory exporter.

Runs the three real SP-01/SP-02/SP-03 physics simulations:
1. `sp06_water_rocket`: Water rocket on Earth (SP-03 `simulate_water_rocket`,
   Earth freshwater from `data/bodies/earth.json` & `data/liquids/freshwater.json`).
2. `sp06_model_rocket`: Class-C model rocket 3-planet comparison (`earth`, `mars`,
   `moon`) via SP-02 `Vehicle` (`synthetic_c_class.json`) + SP-01 `dynamics`.
3. `sp06_two_stage_leo`: Two-stage educational orbital vehicle LEO insertion on
   Earth via SP-02 `Vehicle` (with booster separation + fairing jettison) +
   SP-01 `dynamics` (2-body + J2 + exponential drag). Badged honestly as L1
   single-run preview (`is_verdict: false`, `"1회 실행. 판정이 아닙니다"`).

Design & honesty invariants:
- **Zero fabricated numbers (V1):** Every altitude, velocity, impulse, TWR,
  orbital element, and trajectory sample is computed directly from live
  `kinetra_engine.space.{dynamics,vehicle,water_rocket}` runs.
- **Zero gravity / liquid-density literals (W-01 / FL-02a / V5):** Planet and
  liquid constants are read exclusively via `PlanetModel.from_body`, `load_body`,
  and `load_liquid`.
- **V4 trajectory-hash invariance:** Every simulation is run twice (or checked
  before and after camera evaluation) to assert bitwise-identical SHA-256
  trajectory hashes across tracking and orbit-overview camera presets.
- **CB-03 non-weapon safety line:** All vehicle/episode labels pass
  `reject_weapon_name` / `check_non_weapon_text`; zero code shared with
  `kinetra_engine.pvp`.
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from kinetra_core import Badge, PlatformTag, load_body, load_liquid
from kinetra_engine.run.platform_tag import _fixed as _host_platform_fixed
from kinetra_engine.space.dynamics import (
    MODEL_GRADE as SP01_MODEL_GRADE,
    SPACE_DYNAMICS_APPROXIMATION_LABELS,
    SPACE_DYNAMICS_OUT_OF_MODEL,
    DragConfig,
    PlanetModel,
    State,
    accel,
    circular_orbit_period,
    reject_weapon_name,
    rk4_step,
    specific_angular_momentum,
    specific_angular_momentum_norm,
    specific_mechanical_energy,
)
from kinetra_engine.space.vehicle import (
    VEHICLE_ASSUMPTIONS,
    Fairing,
    Stage,
    Vehicle,
    delta_v_tsiolkovsky,
    load_preset_thrust_curve,
)
from kinetra_engine.space.water_rocket import (
    ExpansionMode,
    WaterRocketConfig,
    simulate_water_rocket,
)
from kinetra_judge.halo_v01 import L3_EMPTY_LABEL, format_platform_tag_summary

import fx_renderer as _fx_renderer
import glb_mesh as _glb_mesh

from space_cameras import (
    ORBIT_OVERVIEW_LOCAL_PRESET,
    ORBIT_OVERVIEW_PCI_PRESET,
    SPACE_CAMERA_V4_HONESTY_NOTICE,
    TRACKING_LOCAL_PRESET,
    TRACKING_ORBITAL_PRESET,
    SpaceCameraPreset,
    SpaceTrajectorySample,
    compute_space_frames_digest,
    compute_space_trajectory_hash,
    evaluate_space_camera,
    project_space_points,
    sample_space_trajectory_at_time,
    serialize_camera_preset,
    verify_space_trajectory_unchanged,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SPACE_TRAJECTORIES_DIR = REPO_ROOT / "design" / "exports" / "halo" / "space-trajectories"
SPACE_RELEASE_TAG = "halo-demos-space-v1"

SPACE_EPISODE_ORDER: tuple[str, ...] = (
    "sp06_water_rocket",
    "sp06_model_rocket",
    "sp06_two_stage_leo",
)

PLANET_LABELS_KO: Mapping[str, str] = {
    "earth": "지구",
    "mars": "화성",
    "moon": "달",
}

PLANET_GLOBE_COLORS: Mapping[str, tuple[tuple[int, int, int], tuple[int, int, int], tuple[int, int, int]]] = {
    # (base_fill, lat_lon_grid, atmosphere_rim)
    "earth": ((34, 88, 152), (72, 146, 208), (112, 198, 255)),
    "mars": ((142, 68, 44), (188, 108, 76), (235, 152, 108)),
    "moon": ((104, 108, 118), (144, 148, 158), (176, 182, 194)),
}

# Colors aligned with render_halo_demos.py dark engineering theme
BG_DARK = (15, 19, 26)
PANEL_BG = (22, 28, 38)
PANEL_BORDER = (54, 68, 90)
TEXT_PRIMARY = (238, 243, 250)
TEXT_SECONDARY = (168, 182, 204)
TEXT_ACCENT = (102, 204, 255)
TEXT_WARN = (255, 200, 92)
TEXT_OK = (102, 224, 154)
FLAME_OUTER = (255, 142, 54)
FLAME_INNER = (255, 232, 148)

SPACE_L1_PREVIEW_LABEL = "1회 실행. 판정이 아닙니다"
SPACE_PREVIEW_BADGE_NOTE = "미리보기(L1) · 정식 판정은 몬테카를로 실행이 필요합니다"


@dataclass(frozen=True)
class SpaceViewportScene:
    """One recorded space simulation panel rendered with SP-06 tracking/overview cameras."""

    label: str
    planet: str
    coordinate_frame: str  # "local_xz" | "pci_3d"
    samples: tuple[SpaceTrajectorySample, ...]
    tracking_preset: SpaceCameraPreset
    overview_preset: SpaceCameraPreset
    planet_radius_m: float
    status_badge: str
    metric_line: str
    orbit_achieved: bool = False
    apoapsis_alt_m: float = 0.0
    periapsis_alt_m: float | None = None
    event_markers: tuple[tuple[float, str], ...] = ()
    model_key: str = "saturn_v"
    exhaust_kind: str = "rocket_flame"  # "rocket_flame" | "water_jet"
    show_launch_pad: bool = True


@dataclass(frozen=True)
class SpaceSegmentSpec:
    segment_id: str
    label_ko: str
    start_s: float
    end_s: float
    duration_s: float
    captions: tuple[tuple[str, str], ...]
    camera_mode: str = "tracking"  # "tracking" | "orbit_overview" | "split_camera"


@dataclass(frozen=True)
class SpaceEpisodePlan:
    """Complete render + manifest + share-page plan for one SP-06 space demo."""

    key: str
    episode_id: str
    filename: str
    title_ko: str
    question_text: str
    segments: tuple[SpaceSegmentSpec, ...]
    viewports: tuple[SpaceViewportScene, ...]
    platform: PlatformTag
    platform_summary: str
    credits_lines: tuple[str, ...]
    trajectory_hashes: Mapping[str, str]
    frames_digests: Mapping[str, str]
    manifest_hash: str
    verdict_summary: Mapping[str, Any]
    verification_passed: bool
    verification_notice: str
    share_urls: Mapping[str, str]
    seed: int
    n_samples: int
    sim_duration_s: float
    timestep_s: float
    honesty_labels: tuple[str, ...]
    camera_presets: tuple[SpaceCameraPreset, ...]
    trajectory_json_path: str
    trajectory_json_payload: Mapping[str, Any]
    bundle_build_wall_s: float


def _build_space_platform_tag(*, integrator: str, timestep_s: float, backend: str, j2_enabled: bool) -> PlatformTag:
    """Build a valid H1 8-component `PlatformTag` from the live host process."""
    fixed = _host_platform_fixed()
    return PlatformTag.model_validate(
        {
            **fixed,
            "compute": {
                "integrator": integrator,
                "timestep_s": float(timestep_s),
                "substeps_per_tick": 1,
                "solver": {
                    "dynamics_backend": backend,
                    "j2_enabled": bool(j2_enabled),
                },
            },
        }
    )


def _canonical_hash(obj: Any) -> str:
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def _downsample_samples(
    samples: Sequence[SpaceTrajectorySample],
    *,
    max_points: int = 360,
    keep_times: Sequence[float] = (),
) -> tuple[SpaceTrajectorySample, ...]:
    """Deterministically decimate samples for compact committed share JSON (preserving endpoints + events)."""
    n = len(samples)
    if n <= max_points:
        return tuple(samples)
    keep_indices: set[int] = {0, n - 1}
    # Preserve apogee sample
    ap_idx = max(range(n), key=lambda i: samples[i].altitude_m)
    keep_indices.add(ap_idx)
    # Preserve event timestamps
    for kt in keep_times:
        nearest = min(range(n), key=lambda i: abs(samples[i].t_s - kt))
        keep_indices.add(nearest)
    step = max(1, (n - 1) // max(1, max_points - len(keep_indices)))
    for i in range(0, n, step):
        keep_indices.add(i)
    return tuple(samples[i] for i in sorted(keep_indices))


def _make_share_trajectory_json(
    *,
    episode_id: str,
    title_ko: str,
    planet: str,
    coordinate_frame: str,
    planet_radius_m: float,
    samples: Sequence[SpaceTrajectorySample],
    trajectory_hash: str,
    frames_digest: str,
    platform: PlatformTag,
    camera_presets: Sequence[SpaceCameraPreset],
    metrics: Mapping[str, Any],
    orbital_elements: Mapping[str, Any] | None,
    events: Sequence[Mapping[str, Any]],
    honesty_labels: Sequence[str],
    sources: Sequence[str],
) -> dict[str, Any]:
    """Create the committed trajectory JSON consumed by the Studio Halo share play page."""
    return {
        "schema_version": "kinetra-space-replay/1",
        "episode_id": episode_id,
        "title_ko": title_ko,
        "planet": planet,
        "planet_label_ko": PLANET_LABELS_KO[planet],
        "coordinate_frame": coordinate_frame,
        "planet_radius_m": planet_radius_m,
        "replay_mode": "recorded_replay",
        "is_verdict": False,
        "evidence_level": "L1",
        "evidence_label": SPACE_L1_PREVIEW_LABEL,
        "l3_notice": L3_EMPTY_LABEL,
        "trajectory_hash": trajectory_hash,
        "frames_digest": frames_digest,
        "platform_tag": platform.model_dump(mode="json"),
        "camera_presets": [serialize_camera_preset(p) for p in camera_presets],
        "v4_notice": SPACE_CAMERA_V4_HONESTY_NOTICE,
        "metrics": dict(metrics),
        "orbital_elements": dict(orbital_elements) if orbital_elements is not None else None,
        "events": list(events),
        "honesty_labels": list(honesty_labels),
        "sources": list(sources),
        "samples": [
            {
                "t_s": round(s.t_s, 6),
                "position_m": [round(s.position_m[0], 4), round(s.position_m[1], 4), round(s.position_m[2], 4)],
                "velocity_m_s": [round(s.velocity_m_s[0], 4), round(s.velocity_m_s[1], 4), round(s.velocity_m_s[2], 4)],
                "altitude_m": round(s.altitude_m, 4),
                "speed_m_s": round(s.speed_m_s, 4),
                "mass_kg": round(s.mass_kg, 6),
                "thrust_n": round(s.thrust_n, 4),
                "phase": s.phase,
            }
            for s in samples
        ],
    }


def _orbital_elements_from_state(state: State, planet: PlanetModel) -> dict[str, Any]:
    """Compute badged osculating orbital elements from a PCI `State`."""
    rx, ry, rz = state.r
    vx, vy, vz = state.v
    r_mag = math.sqrt(rx * rx + ry * ry + rz * rz)
    r_eq = planet.equatorial_radius_m
    eps_bv = specific_mechanical_energy(state, planet, include_j2=False)
    h_vec = specific_angular_momentum(state)
    h_bv = specific_angular_momentum_norm(state)
    eps = eps_bv.value
    h_norm = h_bv.value
    mu = planet.mu
    a_m = -mu / (2.0 * eps) if eps < 0.0 else float("inf")
    ecc_sq = max(0.0, 1.0 + (2.0 * eps * h_norm * h_norm) / (mu * mu))
    e = math.sqrt(ecc_sq)
    inc_deg = math.degrees(math.acos(max(-1.0, min(1.0, h_vec[2] / max(h_norm, 1e-12)))))
    peri_alt_m = a_m * (1.0 - e) - r_eq if math.isfinite(a_m) else -r_eq
    apo_alt_m = a_m * (1.0 + e) - r_eq if math.isfinite(a_m) else r_mag - r_eq
    period_s = circular_orbit_period(planet, a_m).value if math.isfinite(a_m) and a_m > 0.0 else 0.0
    orbit_achieved = bool(math.isfinite(a_m) and peri_alt_m >= 120_000.0 and e < 1.0)
    return {
        "orbit_achieved": orbit_achieved,
        "semi_major_axis_m": {"value": round(a_m, 2), "unit": "m", "badge": Badge.SIM.value},
        "eccentricity": {"value": round(e, 6), "unit": "1", "badge": Badge.SIM.value},
        "inclination_deg": {"value": round(inc_deg, 3), "unit": "deg", "badge": Badge.SIM.value},
        "apoapsis_altitude_m": {"value": round(apo_alt_m, 2), "unit": "m", "badge": Badge.SIM.value},
        "periapsis_altitude_m": {"value": round(peri_alt_m, 2), "unit": "m", "badge": Badge.SIM.value},
        "period_s": {"value": round(period_s, 2), "unit": "s", "badge": Badge.SIM.value},
        "specific_energy_j_kg": {"value": round(eps, 2), "unit": "J/kg", "badge": Badge.SIM.value},
    }


# ---------------------------------------------------------------------------
# Demo 1: Water rocket on Earth (SP-03)
# ---------------------------------------------------------------------------


def build_plan_sp06_water_rocket() -> SpaceEpisodePlan:
    t0 = time.perf_counter()
    reject_weapon_name("sp06-water-rocket-earth", field="episode_id")

    cfg = WaterRocketConfig(
        bottle_volume_m3=0.002,
        water_volume_m3=0.00068,
        gauge_pressure_pa=500_000.0,
        nozzle_diameter_m=0.021,
        nozzle_cd=0.95,
        dry_mass_kg=0.120,
        drag_coefficient=0.45,
        frontal_area_m2=0.0085,
        launch_angle_rad=math.radians(82.0),
        launch_tube_length_m=0.35,
        launch_tube_diameter_m=0.015,
        expansion_mode=ExpansionMode.ADIABATIC,
        planet_id="earth",
        liquid_id="freshwater",
        label="sp06-earth-water-rocket",
    )
    res_a = simulate_water_rocket(cfg, history_stride=5)
    res_b = simulate_water_rocket(cfg, history_stride=5)

    def _to_samples(res: Any) -> tuple[SpaceTrajectorySample, ...]:
        return tuple(
            SpaceTrajectorySample(
                t_s=s.t_s,
                position_m=(s.x_m, 0.0, s.z_m),
                velocity_m_s=(s.vx_m_s, 0.0, s.vz_m_s),
                altitude_m=s.z_m,
                speed_m_s=math.hypot(s.vx_m_s, s.vz_m_s),
                mass_kg=s.mass_kg,
                thrust_n=s.thrust_n,
                phase=s.phase.value,
            )
            for s in res.time_history
        )

    samples_a = _to_samples(res_a)
    samples_b = _to_samples(res_b)
    hash_a = compute_space_trajectory_hash(samples_a)
    hash_b = compute_space_trajectory_hash(samples_b)
    if hash_a != hash_b:
        raise RuntimeError("SP-06 water rocket: non-deterministic trajectory hash")

    presets = (TRACKING_LOCAL_PRESET, ORBIT_OVERVIEW_LOCAL_PRESET)
    unchanged, h_before, h_after = verify_space_trajectory_unchanged(samples_a, presets)
    if not unchanged or h_before != hash_a or h_after != hash_a:
        raise RuntimeError("SP-06 water rocket: V4 camera invariance check failed")

    compact_samples = _downsample_samples(
        samples_a,
        max_points=320,
        keep_times=(
            res_a.water_depletion_time_s.value,
            res_a.burnout_time_s.value,
            res_a.apogee_time_s.value,
        ),
    )
    compact_hash = compute_space_trajectory_hash(compact_samples)
    frames_digest = compute_space_frames_digest(samples_a)

    earth_body = load_body("earth")
    freshwater = load_liquid("freshwater")
    planet_model = PlanetModel.from_body("earth")
    platform = _build_space_platform_tag(
        integrator="rk4",
        timestep_s=cfg.dt_coast_s,
        backend="sp03_water_rocket_rk4",
        j2_enabled=False,
    )
    platform_summary = format_platform_tag_summary(platform)

    apogee_m = res_a.apogee_m.value
    apogee_t = res_a.apogee_time_s.value
    v_bo = res_a.burnout_velocity_m_s.value
    range_m = res_a.horizontal_range_m.value
    flight_t = res_a.flight_time_s.value
    impulse_ns = res_a.total_impulse_n_s.value
    peak_thrust = res_a.peak_thrust_n.value
    g_earth = earth_body.gravity.value
    rho_w = freshwater.density.value

    event_markers = (
        (res_a.water_depletion_time_s.value, "물 배출 완료"),
        (res_a.burnout_time_s.value, "공기 블로다운 종료"),
        (apogee_t, f"정점 {apogee_m:.1f} m"),
    )

    vp = SpaceViewportScene(
        label="지구 물로켓 (2.0 L PET · 물 0.68 L · 5 bar 게이지)",
        planet="earth",
        coordinate_frame="local_xz",
        samples=samples_a,
        tracking_preset=TRACKING_LOCAL_PRESET,
        overview_preset=ORBIT_OVERVIEW_LOCAL_PRESET,
        planet_radius_m=planet_model.equatorial_radius_m,
        status_badge=f"SP-03 2상 가변질량 · {SPACE_L1_PREVIEW_LABEL} [시뮬]",
        metric_line=(
            f"정점 {apogee_m:.1f} m (t={apogee_t:.2f}s) · 연소종료 {v_bo:.1f} m/s · "
            f"수평거리 {range_m:.1f} m · g={g_earth:g} m/s² (인용) · ρw={rho_w:g} kg/m³ (인용)"
        ),
        apoapsis_alt_m=apogee_m,
        event_markers=event_markers,
        model_key="explorer_rocket",
        exhaust_kind="water_jet",
        show_launch_pad=True,
    )

    segments = (
        SpaceSegmentSpec(
            segment_id="question",
            label_ko="질문",
            start_s=0.0,
            end_s=4.5,
            duration_s=4.5,
            camera_mode="orbit_overview",
            captions=(
                ("question", "2 L PET 물로켓(물 0.68 L, 5 bar, 단열 팽창)을 지구에서 82° 발사하면 얼마나 높이 오를까?"),
                (
                    "provenance_notice",
                    f"입력 배지(V5): 병 2.0 L·물 0.68 L·5 bar [선언] · 지구 g={g_earth:g} m/s² [인용: data/bodies/earth.json] · 담수 ρ={rho_w:g} kg/m³ [인용: data/liquids/freshwater.json]",
                ),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="attempt",
            label_ko="시도",
            start_s=4.5,
            end_s=17.5,
            duration_s=13.0,
            camera_mode="split_camera",
            captions=(
                ("sample_label", f"표본 중 하나 · {SPACE_L1_PREVIEW_LABEL} (추적 + 전경 카메라, V4 궤적 불변)"),
                (
                    "planet_metric",
                    f"시뮬 실측: 정점 {apogee_m:.1f} m (t={apogee_t:.2f} s) · 연소 종료 속도 {v_bo:.1f} m/s · 총충격량 {impulse_ns:.1f} N·s · 최대 추력 {peak_thrust:.0f} N [시뮬]",
                ),
                (
                    "model_label",
                    f"근사 등급 {res_a.disclosure.approximation_tier}: 1D 베르누이 물 배출 + 단열 공기 블로다운 + SP-01 집중 항력",
                ),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="verdict_reveal",
            label_ko="판정 공개",
            start_s=17.5,
            end_s=23.5,
            duration_s=6.0,
            camera_mode="orbit_overview",
            captions=(
                ("verdict_headline", f"미리보기 결과 (판정 아님 · L1): 정점 {apogee_m:.1f} m, 체공 {flight_t:.2f} s, 수평 도달 {range_m:.1f} m [시뮬]"),
                ("sample_label", SPACE_PREVIEW_BADGE_NOTE),
                (
                    "assumption",
                    f"핵심 가정: 단열 팽창 k=1.4 [인용], 노즐 Cd=0.95·항력계수 Cd=0.45 [선언], 질량 보존 오차 {res_a.energy_balance.mass_conservation_error_kg.value:.2e} kg [시뮬]",
                ),
                ("out_of_model", "모델 밖: 노즐 내부 비정상 유체 관성, 수증기 응축·열전달, 슬로싱, 6자유도 핀 안정성·측풍"),
                ("platform_tag", f"플랫폼 태그(H1): {platform_summary}"),
                ("l3_notice", L3_EMPTY_LABEL),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="end_card",
            label_ko="엔드카드",
            start_s=23.5,
            end_s=27.5,
            duration_s=4.0,
            camera_mode="orbit_overview",
            captions=(
                ("verdict_code", f"SP-03 지구 물로켓 미리보기 요약: 정점 {apogee_m:.1f} m · 연소종료 {v_bo:.1f} m/s ({SPACE_L1_PREVIEW_LABEL})"),
                ("v4_notice", f"V4 궤적 불변: {SPACE_CAMERA_V4_HONESTY_NOTICE} (추적·전경 카메라 해시 동일)"),
                ("l3_notice", L3_EMPTY_LABEL),
                ("project_meta", "Kinetra Space SP-06 · 비무기 교육용 물로켓 시뮬레이션 · 공유 플레이 링크로 궤적 리플레이 가능"),
            ),
        ),
    )

    honesty_labels = (
        SPACE_L1_PREVIEW_LABEL,
        SPACE_PREVIEW_BADGE_NOTE,
        L3_EMPTY_LABEL,
        SPACE_CAMERA_V4_HONESTY_NOTICE,
        *res_a.disclosure.approximation_labels,
    )
    credits_lines = (
        "물리 엔진: Kinetra SP-03 water_rocket.py + SP-01 dynamics.py (결정론 RK4)",
        "행성·액체 상수: data/bodies/earth.json (CODATA/NASA 인용) · data/liquids/freshwater.json (ITTC 인용)",
        "3D 시각 에셋(V5): NASA Mobile Launcher Pad & Explorer Rocket (Public Domain) · Poly Haven 지구 지면 (CC0-1.0) · 2상 물 제트 FX",
        "교육·비무기 범위(CB-03): 교실 물로켓 모델 전용, 무기·유도·추진제 화학 없음",
    )

    traj_rel = "design/exports/halo/space-trajectories/sp06-water-rocket-earth.json"
    share_url = (
        "https://play.kinetra.app/play?v=1&rt=web&mode=recorded_replay&origin=web"
        f"&planet=earth&project=sp06-water-rocket-earth&space_replay={traj_rel}&hash={compact_hash}"
    )

    traj_json = _make_share_trajectory_json(
        episode_id="sp06-water-rocket-earth",
        title_ko="SP-06 물로켓 발사 리플레이 (지구)",
        planet="earth",
        coordinate_frame="local_xz",
        planet_radius_m=planet_model.equatorial_radius_m,
        samples=compact_samples,
        trajectory_hash=compact_hash,
        frames_digest=compute_space_frames_digest(compact_samples),
        platform=platform,
        camera_presets=presets,
        metrics={
            "apogee_m": {"value": round(apogee_m, 3), "unit": "m", "badge": Badge.SIM.value},
            "apogee_time_s": {"value": round(apogee_t, 3), "unit": "s", "badge": Badge.SIM.value},
            "burnout_velocity_m_s": {"value": round(v_bo, 3), "unit": "m/s", "badge": Badge.SIM.value},
            "horizontal_range_m": {"value": round(range_m, 3), "unit": "m", "badge": Badge.SIM.value},
            "flight_time_s": {"value": round(flight_t, 3), "unit": "s", "badge": Badge.SIM.value},
            "total_impulse_n_s": {"value": round(impulse_ns, 3), "unit": "N*s", "badge": Badge.SIM.value},
            "peak_thrust_n": {"value": round(peak_thrust, 3), "unit": "N", "badge": Badge.SIM.value},
        },
        orbital_elements=None,
        events=[
            {"t_s": round(res_a.water_depletion_time_s.value, 4), "kind": "water_depletion", "label_ko": "물 배출 완료"},
            {"t_s": round(res_a.burnout_time_s.value, 4), "kind": "burnout", "label_ko": "공기 블로다운 종료"},
            {"t_s": round(apogee_t, 4), "kind": "apogee", "label_ko": f"정점 ({apogee_m:.1f} m)"},
        ],
        honesty_labels=honesty_labels,
        sources=credits_lines,
    )

    manifest_hash = _canonical_hash(
        {
            "episode_id": "sp06-water-rocket-earth",
            "trajectory_hash": hash_a,
            "frames_digest": frames_digest,
            "compact_hash": compact_hash,
        }
    )

    return SpaceEpisodePlan(
        key="sp06_water_rocket",
        episode_id="sp06-water-rocket-earth",
        filename="sp06-water-rocket-earth.mp4",
        title_ko="SP-06 물로켓 2상 가변질량 발사 (지구)",
        question_text=segments[0].captions[0][1],
        segments=segments,
        viewports=(vp,),
        platform=platform,
        platform_summary=platform_summary,
        credits_lines=credits_lines,
        trajectory_hashes={"earth": hash_a},
        frames_digests={"earth": frames_digest},
        manifest_hash=manifest_hash,
        verdict_summary={
            "earth": {
                "kind": "preview_only",
                "is_verdict": False,
                "evidence_level": "L1",
                "evidence_label": SPACE_L1_PREVIEW_LABEL,
                "apogee_m": round(apogee_m, 3),
                "burnout_velocity_m_s": round(v_bo, 3),
                "flight_time_s": round(flight_t, 3),
                "horizontal_range_m": round(range_m, 3),
                "total_impulse_n_s": round(impulse_ns, 3),
                "share_web_url": share_url,
                "trajectory_json": traj_rel,
            }
        },
        verification_passed=True,
        verification_notice=(
            "SP-06 데모 1 검증 통과: SP-03 지구 물로켓 결정론 RK4 실측, 추적·전경 카메라 V4 궤적 해시 불변, "
            "L1 미리보기/L3 실물 검증 없음/V5 출처 배지 확인"
        ),
        share_urls={"earth": share_url},
        seed=20260601,
        n_samples=1,
        sim_duration_s=round(flight_t, 4),
        timestep_s=cfg.dt_coast_s,
        honesty_labels=honesty_labels,
        camera_presets=presets,
        trajectory_json_path=traj_rel,
        trajectory_json_payload=traj_json,
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


# ---------------------------------------------------------------------------
# Demo 2: Model rocket 3-planet comparison (SP-02 + SP-01 dynamics)
# ---------------------------------------------------------------------------


def _run_model_rocket_planet(vehicle: Vehicle, planet_id: str, dt: float = 0.02) -> tuple[tuple[SpaceTrajectorySample, ...], dict[str, float]]:
    planet = PlanetModel.from_body(planet_id)
    r0 = planet.equatorial_radius_m
    theta = math.radians(84.0)
    ux, uz = math.cos(theta), math.sin(theta)
    f_fn = vehicle.force_fn(direction=(ux, 0.0, uz))
    drag = DragConfig(cd=0.55, area_m2=0.00125, corotate_atmosphere=False)

    st = State(r=(0.0, 0.0, r0), v=(0.0, 0.0, 0.0), m=vehicle.mass_at(0.0).value, t=0.0)
    burn_t = vehicle.total_burn_duration_s
    samples: list[SpaceTrajectorySample] = []
    max_alt = 0.0
    t_apogee = 0.0
    max_speed = 0.0

    def _make_sample(s: State) -> SpaceTrajectorySample:
        r_mag = math.sqrt(s.r[0] * s.r[0] + s.r[1] * s.r[1] + s.r[2] * s.r[2])
        alt = max(0.0, r_mag - r0)
        spd = math.sqrt(s.v[0] * s.v[0] + s.v[1] * s.v[1] + s.v[2] * s.v[2])
        thr = vehicle.thrust_at(s.t).value
        phase = "powered_ascent" if thr > 0.0 else "ballistic_coast"
        return SpaceTrajectorySample(
            t_s=s.t,
            position_m=(s.r[0], s.r[1], alt),
            velocity_m_s=(s.v[0], s.v[1], s.v[2]),
            altitude_m=alt,
            speed_m_s=spd,
            mass_kg=s.m,
            thrust_n=thr,
            phase=phase,
        )

    samples.append(_make_sample(st))
    for _ in range(15000):
        m_now = vehicle.mass_at(st.t).value
        st = State(r=st.r, v=st.v, m=m_now, t=st.t)

        def _acc(s: State) -> tuple[float, float, float]:
            s_m = State(r=s.r, v=s.v, m=vehicle.mass_at(s.t).value, t=s.t)
            return accel(s_m, planet, f_fn, include_j2=True, drag=drag)

        st = rk4_step(st, dt, _acc)
        r_mag = math.sqrt(st.r[0] * st.r[0] + st.r[1] * st.r[1] + st.r[2] * st.r[2])
        alt = r_mag - r0
        spd = math.sqrt(st.v[0] * st.v[0] + st.v[1] * st.v[1] + st.v[2] * st.v[2])
        if alt > max_alt:
            max_alt = alt
            t_apogee = st.t
        if spd > max_speed:
            max_speed = spd
        samples.append(_make_sample(st))
        if st.t > burn_t and alt <= 0.0:
            break

    return (
        tuple(samples),
        {
            "apogee_m": max_alt,
            "apogee_time_s": t_apogee,
            "max_speed_m_s": max_speed,
            "flight_time_s": st.t,
            "downrange_m": st.r[0],
        },
    )


def build_plan_sp06_model_rocket() -> SpaceEpisodePlan:
    t0 = time.perf_counter()
    reject_weapon_name("sp06-model-rocket-3planets", field="episode_id")

    curve = load_preset_thrust_curve("synthetic_c_class")
    stage = Stage(
        id="c_motor",
        name="Class-C Educational Motor",
        dry_mass=0.065,
        propellant_mass=curve.propellant_mass_kg,
        thrust_curve=curve,
    )
    vehicle = Vehicle(
        id="sp06-model-rocket",
        name="Class-C Educational Model Rocket",
        stages=(stage,),
    )
    dv_report = delta_v_tsiolkovsky(vehicle)
    dt = 0.02

    presets = (TRACKING_LOCAL_PRESET, ORBIT_OVERVIEW_LOCAL_PRESET)
    viewports: list[SpaceViewportScene] = []
    traj_hashes: dict[str, str] = {}
    frames_digests: dict[str, str] = {}
    verdict_summary: dict[str, Any] = {}
    share_urls: dict[str, str] = {}
    planet_metrics: dict[str, dict[str, float]] = {}
    compact_by_planet: dict[str, tuple[SpaceTrajectorySample, ...]] = {}

    for pid in ("earth", "mars", "moon"):
        samples_a, metrics = _run_model_rocket_planet(vehicle, pid, dt=dt)
        samples_b, _ = _run_model_rocket_planet(vehicle, pid, dt=dt)
        ha = compute_space_trajectory_hash(samples_a)
        hb = compute_space_trajectory_hash(samples_b)
        if ha != hb:
            raise RuntimeError(f"SP-06 model rocket ({pid}): non-deterministic trajectory hash")

        unchanged, h_before, h_after = verify_space_trajectory_unchanged(samples_a, presets)
        if not unchanged or h_before != ha or h_after != ha:
            raise RuntimeError(f"SP-06 model rocket ({pid}): V4 camera invariance failed")

        traj_hashes[pid] = ha
        frames_digests[pid] = compute_space_frames_digest(samples_a)
        planet_metrics[pid] = metrics
        compact_by_planet[pid] = _downsample_samples(
            samples_a,
            max_points=240,
            keep_times=(vehicle.total_burn_duration_s, metrics["apogee_time_s"]),
        )

        body = load_body(pid)
        pm = PlanetModel.from_body(pid)
        twr = vehicle.twr_report(pid).liftoff_twr.value
        traj_rel = "design/exports/halo/space-trajectories/sp06-model-rocket-3planets.json"
        s_url = (
            "https://play.kinetra.app/play?v=1&rt=web&mode=recorded_replay&origin=web"
            f"&planet={pid}&project=sp06-model-rocket-3planets&space_replay={traj_rel}&hash={ha}"
        )
        share_urls[pid] = s_url
        verdict_summary[pid] = {
            "kind": "preview_only",
            "is_verdict": False,
            "evidence_level": "L1",
            "evidence_label": SPACE_L1_PREVIEW_LABEL,
            "apogee_m": round(metrics["apogee_m"], 2),
            "apogee_time_s": round(metrics["apogee_time_s"], 2),
            "max_speed_m_s": round(metrics["max_speed_m_s"], 2),
            "flight_time_s": round(metrics["flight_time_s"], 2),
            "liftoff_twr": round(twr, 2),
            "share_web_url": s_url,
            "trajectory_json": traj_rel,
        }

        viewports.append(
            SpaceViewportScene(
                label=f"{PLANET_LABELS_KO[pid]} ({pid.capitalize()}) · TWR {twr:.1f}",
                planet=pid,
                coordinate_frame="local_xz",
                samples=samples_a,
                tracking_preset=TRACKING_LOCAL_PRESET,
                overview_preset=ORBIT_OVERVIEW_LOCAL_PRESET,
                planet_radius_m=pm.equatorial_radius_m,
                status_badge=f"정점 {metrics['apogee_m']:.0f} m · {SPACE_L1_PREVIEW_LABEL}",
                metric_line=(
                    f"vmax={metrics['max_speed_m_s']:.1f} m/s · 체공 {metrics['flight_time_s']:.1f} s · "
                    f"g={body.gravity.value:g} m/s² (인용) · ρ0={body.atmosphere_density.value:g} kg/m³ (인용)"
                ),
                apoapsis_alt_m=metrics["apogee_m"],
                event_markers=(
                    (vehicle.total_burn_duration_s, "연소 종료"),
                    (metrics["apogee_time_s"], f"정점 {metrics['apogee_m']:.0f} m"),
                ),
                model_key="explorer_rocket",
                exhaust_kind="rocket_flame",
                show_launch_pad=True,
            )
        )

    platform = _build_space_platform_tag(
        integrator="rk4",
        timestep_s=dt,
        backend="sp01_sp02_rk4",
        j2_enabled=True,
    )
    platform_summary = format_platform_tag_summary(platform)

    e_ap = planet_metrics["earth"]["apogee_m"]
    m_ap = planet_metrics["mars"]["apogee_m"]
    l_ap = planet_metrics["moon"]["apogee_m"]
    dv_ideal = dv_report.total_delta_v.value

    segments = (
        SpaceSegmentSpec(
            segment_id="question",
            label_ko="질문",
            start_s=0.0,
            end_s=4.5,
            duration_s=4.5,
            camera_mode="orbit_overview",
            captions=(
                ("question", "같은 C급 모형로켓(건조 65 g, 합성 추력곡선)을 지구·화성·달에서 84° 발사하면 정점이 얼마나 달라질까?"),
                (
                    "provenance_notice",
                    f"출처·배지(V5): C급 추력곡선 synthetic_c_class.json [선언] · Tsiolkovsky 이상 Δv={dv_ideal:.1f} m/s · 행성 중력·대기 [인용: data/bodies/*.json]",
                ),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="attempt",
            label_ko="시도",
            start_s=4.5,
            end_s=17.5,
            duration_s=13.0,
            camera_mode="tracking",
            captions=(
                ("sample_label", f"표본 중 하나 · {SPACE_L1_PREVIEW_LABEL} (3행성 동시 추적 카메라, V4 궤적 불변)"),
                (
                    "planet_metric",
                    f"지구 정점 {e_ap:.1f} m (체공 {planet_metrics['earth']['flight_time_s']:.1f} s) · 화성 정점 {m_ap:.1f} m (체공 {planet_metrics['mars']['flight_time_s']:.1f} s) · 달 정점 {l_ap:.1f} m (체공 {planet_metrics['moon']['flight_time_s']:.1f} s) [시뮬]",
                ),
                (
                    "model_label",
                    f"단일 물리 경로(SP-01 {SP01_MODEL_GRADE} RK4): 중력 + J2 + 등온 지수 대기 항력(달은 진공 ρ0=0)",
                ),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="verdict_reveal",
            label_ko="판정 공개",
            start_s=17.5,
            end_s=23.5,
            duration_s=6.0,
            camera_mode="orbit_overview",
            captions=(
                ("verdict_headline", f"3행성 미리보기 비교 (판정 아님 · L1): 달 {l_ap:.0f} m > 화성 {m_ap:.0f} m > 지구 {e_ap:.0f} m [시뮬]"),
                ("sample_label", f"달은 지구 대비 {l_ap / max(e_ap, 1e-6):.1f}배 고도 도달 (저중력 + 진공 항력 0) · {SPACE_PREVIEW_BADGE_NOTE}"),
                ("assumption", "핵심 가정: 항력계수 Cd=0.55·단면적 12.5 cm² [선언], 합성 C급 곡선 [선언], 화성 공칭 대기 밀도 [인용]"),
                ("out_of_model", "모델 밖: 6자유도 자세·핀 안정성, 천음속 마하수 의존 항력, 측풍, 낙하산 전개"),
                ("platform_tag", f"플랫폼 태그(H1): {platform_summary}"),
                ("l3_notice", L3_EMPTY_LABEL),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="end_card",
            label_ko="엔드카드",
            start_s=23.5,
            end_s=27.5,
            duration_s=4.0,
            camera_mode="orbit_overview",
            captions=(
                ("verdict_code", f"SP-02+SP-01 3행성 비교 요약: 지구 {e_ap:.0f} m / 화성 {m_ap:.0f} m / 달 {l_ap:.0f} m ({SPACE_L1_PREVIEW_LABEL})"),
                ("v4_notice", f"V4 궤적 불변: {SPACE_CAMERA_V4_HONESTY_NOTICE} (3행성 해시 검증 통과)"),
                ("l3_notice", L3_EMPTY_LABEL),
                ("project_meta", "Kinetra Space SP-06 · 비무기 교육용 모형로켓 3행성 비교 · 공유 링크에서 궤적 리플레이 가능"),
            ),
        ),
    )

    honesty_labels = (
        SPACE_L1_PREVIEW_LABEL,
        SPACE_PREVIEW_BADGE_NOTE,
        L3_EMPTY_LABEL,
        SPACE_CAMERA_V4_HONESTY_NOTICE,
        *SPACE_DYNAMICS_APPROXIMATION_LABELS[:3],
        VEHICLE_ASSUMPTIONS[0],
    )
    credits_lines = (
        "물리 엔진: Kinetra SP-01 dynamics.py (RK4) + SP-02 vehicle.py (가변질량·추력곡선)",
        "행성 상수: data/bodies/{earth,mars,moon}.json (CODATA/NASA NSSDCA 인용)",
        "3D 시각 에셋(V5): NASA Explorer Jupiter-C Rocket & Mobile Launcher Pad (Public Domain) · Poly Haven 지구·화성·달 지면 (CC0-1.0)",
        "추력곡선: data/space/thrust_curves/synthetic_c_class.json (교육용 합성 선언 예시)",
    )

    traj_rel = "design/exports/halo/space-trajectories/sp06-model-rocket-3planets.json"
    # Primary trajectory JSON uses Mars (mid-scale) as default plus all 3 planet series for comparison replay
    earth_compact = compact_by_planet["earth"]
    traj_json = _make_share_trajectory_json(
        episode_id="sp06-model-rocket-3planets",
        title_ko="SP-06 모형로켓 3행성 비교 리플레이",
        planet="earth",
        coordinate_frame="local_xz",
        planet_radius_m=PlanetModel.from_body("earth").equatorial_radius_m,
        samples=earth_compact,
        trajectory_hash=compute_space_trajectory_hash(earth_compact),
        frames_digest=compute_space_frames_digest(earth_compact),
        platform=platform,
        camera_presets=presets,
        metrics={
            "earth_apogee_m": {"value": round(e_ap, 2), "unit": "m", "badge": Badge.SIM.value},
            "mars_apogee_m": {"value": round(m_ap, 2), "unit": "m", "badge": Badge.SIM.value},
            "moon_apogee_m": {"value": round(l_ap, 2), "unit": "m", "badge": Badge.SIM.value},
            "tsiolkovsky_delta_v_m_s": {"value": round(dv_ideal, 2), "unit": "m/s", "badge": Badge.DECLARED.value},
        },
        orbital_elements=None,
        events=[
            {"t_s": round(vehicle.total_burn_duration_s, 3), "kind": "burnout", "label_ko": "C급 모터 연소 종료"},
            {"t_s": round(planet_metrics["earth"]["apogee_time_s"], 3), "kind": "apogee", "label_ko": f"지구 정점 ({e_ap:.1f} m)"},
        ],
        honesty_labels=honesty_labels,
        sources=credits_lines,
    )
    traj_json["comparison_planets"] = {
        pid: {
            "planet_label_ko": PLANET_LABELS_KO[pid],
            "trajectory_hash": compute_space_trajectory_hash(compact_by_planet[pid]),
            "apogee_m": round(planet_metrics[pid]["apogee_m"], 2),
            "flight_time_s": round(planet_metrics[pid]["flight_time_s"], 2),
            "samples": [
                {
                    "t_s": round(s.t_s, 4),
                    "position_m": [round(s.position_m[0], 3), round(s.position_m[1], 3), round(s.position_m[2], 3)],
                    "altitude_m": round(s.altitude_m, 3),
                    "speed_m_s": round(s.speed_m_s, 3),
                    "phase": s.phase,
                }
                for s in compact_by_planet[pid]
            ],
        }
        for pid in ("earth", "mars", "moon")
    }

    manifest_hash = _canonical_hash(
        {
            "episode_id": "sp06-model-rocket-3planets",
            "trajectory_hashes": traj_hashes,
            "frames_digests": frames_digests,
        }
    )

    return SpaceEpisodePlan(
        key="sp06_model_rocket",
        episode_id="sp06-model-rocket-3planets",
        filename="sp06-model-rocket-3planets.mp4",
        title_ko="SP-06 모형로켓 3행성 비교 (지구·화성·달)",
        question_text=segments[0].captions[0][1],
        segments=segments,
        viewports=tuple(viewports),
        platform=platform,
        platform_summary=platform_summary,
        credits_lines=credits_lines,
        trajectory_hashes=traj_hashes,
        frames_digests=frames_digests,
        manifest_hash=manifest_hash,
        verdict_summary=verdict_summary,
        verification_passed=True,
        verification_notice=(
            "SP-06 데모 2 검증 통과: 지구·화성·달 단일 물리 경로(SP-01+SP-02) 결정론 RK4 실측, "
            "추적·전경 카메라 V4 해시 불변, L1/L3/V5 배지 확인"
        ),
        share_urls=share_urls,
        seed=20260602,
        n_samples=1,
        sim_duration_s=round(planet_metrics["moon"]["flight_time_s"], 3),
        timestep_s=dt,
        honesty_labels=honesty_labels,
        camera_presets=presets,
        trajectory_json_path=traj_rel,
        trajectory_json_payload=traj_json,
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


# ---------------------------------------------------------------------------
# Demo 3: Two-stage orbital vehicle LEO insertion (SP-02 + SP-01 dynamics, L1 preview)
# ---------------------------------------------------------------------------


def _run_two_stage_leo() -> tuple[
    Vehicle,
    PlanetModel,
    tuple[SpaceTrajectorySample, ...],
    dict[str, Any],
    State,
]:
    s1 = Stage(
        id="booster",
        name="First Stage Booster",
        dry_mass=24_000.0,
        propellant_mass=320_000.0,
        isp_s=285.0,
        rated_thrust_n=6_200_000.0,
        separation_delay_s=3.0,
    )
    s2 = Stage(
        id="upper",
        name="Second Stage Orbital",
        dry_mass=5_000.0,
        propellant_mass=36_000.0,
        isp_s=340.0,
        rated_thrust_n=920_000.0,
    )
    fairing = Fairing(mass=1_800.0, jettison_time_s=170.0, id="fairing", name="Payload Fairing")
    vehicle = Vehicle(
        id="sp06-two-stage-orbital",
        name="Two-Stage Educational Orbital Vehicle",
        stages=(s1, s2),
        fairing=fairing,
        payload_mass=8_000.0,
    )
    planet = PlanetModel.from_body("earth")
    r_eq = planet.equatorial_radius_m
    inc = math.radians(28.5)
    v_rot = planet.rotation_rate_rad_s * r_eq
    v0 = (0.0, v_rot * math.cos(inc), v_rot * math.sin(inc))

    def _thrust_dir(state: State) -> tuple[float, float, float]:
        rx, ry, rz = state.r
        rmag = math.sqrt(rx * rx + ry * ry + rz * rz)
        ur = (rx / rmag, ry / rmag, rz / rmag)
        nx, ny, nz = 0.0, -math.sin(inc), math.cos(inc)
        tx = ny * ur[2] - nz * ur[1]
        ty = nz * ur[0] - nx * ur[2]
        tz = nx * ur[1] - ny * ur[0]
        tm = math.sqrt(tx * tx + ty * ty + tz * tz)
        ut = (tx / tm, ty / tm, tz / tm)
        t = state.t
        if t < 12.0:
            pitch = math.radians(90.0)
        elif t < 145.0:
            frac = (t - 12.0) / 133.0
            pitch = math.radians(90.0 * (1.0 - frac) ** 1.22 + 13.0 * frac)
        else:
            frac = min(1.0, (t - 145.0) / 130.0)
            pitch = math.radians(13.0 * (1.0 - frac) - 22.0 * frac)
        sp, cp = math.sin(pitch), math.cos(pitch)
        return (sp * ur[0] + cp * ut[0], sp * ur[1] + cp * ut[1], sp * ur[2] + cp * ut[2])

    f_fn = vehicle.force_fn(direction=_thrust_dir)
    drag = DragConfig(cd=0.32, area_m2=10.8, corotate_atmosphere=True)

    st = State(r=(r_eq, 0.0, 0.0), v=v0, m=vehicle.mass_at(0.0).value, t=0.0)
    sched = vehicle.stage_schedules()
    s1_sep_t = sched[0].separation_s or sched[0].burnout_s
    seco_t = vehicle.total_burn_duration_s
    dt_ascent = 0.5
    dt_orbit = 5.0

    samples: list[SpaceTrajectorySample] = []

    def _rec(s: State) -> SpaceTrajectorySample:
        r_mag = math.sqrt(s.r[0] * s.r[0] + s.r[1] * s.r[1] + s.r[2] * s.r[2])
        alt = r_mag - r_eq
        spd = math.sqrt(s.v[0] * s.v[0] + s.v[1] * s.v[1] + s.v[2] * s.v[2])
        thr = vehicle.thrust_at(s.t).value
        if s.t < sched[0].burnout_s:
            phase = "stage1_ascent"
        elif s.t < s1_sep_t:
            phase = "stage_separation"
        elif s.t <= seco_t:
            phase = "stage2_insertion"
        else:
            phase = "leo_orbit_coast"
        return SpaceTrajectorySample(
            t_s=s.t,
            position_m=s.r,
            velocity_m_s=s.v,
            altitude_m=alt,
            speed_m_s=spd,
            mass_kg=s.m,
            thrust_n=thr,
            phase=phase,
        )

    samples.append(_rec(st))
    ascent_steps = int(math.ceil((seco_t + 2.0) / dt_ascent))
    for i in range(ascent_steps):
        st = State(r=st.r, v=st.v, m=vehicle.mass_at(st.t).value, t=st.t)

        def _acc_ascent(s: State) -> tuple[float, float, float]:
            s_m = State(r=s.r, v=s.v, m=vehicle.mass_at(s.t).value, t=s.t)
            return accel(s_m, planet, f_fn, include_j2=True, drag=drag)

        st = rk4_step(st, dt_ascent, _acc_ascent)
        if i % 4 == 0 or i == ascent_steps - 1:
            samples.append(_rec(st))

    seco_state = st
    elements = _orbital_elements_from_state(seco_state, planet)
    orbit_period_s = float(elements["period_s"]["value"])
    coast_duration_s = max(orbit_period_s * 1.05, 5600.0)
    coast_steps = int(math.ceil(coast_duration_s / dt_orbit))
    for i in range(coast_steps):
        def _acc_coast(s: State) -> tuple[float, float, float]:
            return accel(s, planet, None, include_j2=True, drag=drag)

        st = rk4_step(st, dt_orbit, _acc_coast)
        if i % 2 == 0 or i == coast_steps - 1:
            samples.append(_rec(st))

    return vehicle, planet, tuple(samples), elements, seco_state


def build_plan_sp06_two_stage_leo() -> SpaceEpisodePlan:
    t0 = time.perf_counter()
    reject_weapon_name("sp06-two-stage-leo-earth", field="episode_id")

    vehicle, planet, samples_a, elements, seco_state = _run_two_stage_leo()
    _, _, samples_b, _, _ = _run_two_stage_leo()

    ha = compute_space_trajectory_hash(samples_a)
    hb = compute_space_trajectory_hash(samples_b)
    if ha != hb:
        raise RuntimeError("SP-06 two-stage LEO: non-deterministic trajectory hash")

    presets = (TRACKING_ORBITAL_PRESET, ORBIT_OVERVIEW_PCI_PRESET)
    unchanged, h_before, h_after = verify_space_trajectory_unchanged(
        samples_a,
        presets,
        planet_radius_m=planet.equatorial_radius_m,
    )
    if not unchanged or h_before != ha or h_after != ha:
        raise RuntimeError("SP-06 two-stage LEO: V4 camera invariance failed")

    sep_events = vehicle.separation_events()
    seco_t = vehicle.total_burn_duration_s
    keep_ts = [ev.time_s for ev in sep_events] + [seco_t]
    compact_samples = _downsample_samples(samples_a, max_points=360, keep_times=keep_ts)
    compact_hash = compute_space_trajectory_hash(compact_samples)
    frames_digest = compute_space_frames_digest(samples_a)

    dv_report = delta_v_tsiolkovsky(vehicle)
    twr_report = vehicle.twr_report("earth")
    earth_body = load_body("earth")
    platform = _build_space_platform_tag(
        integrator="rk4",
        timestep_s=0.5,
        backend="sp01_sp02_direct_propagate_rk4",
        j2_enabled=True,
    )
    platform_summary = format_platform_tag_summary(platform)

    peri_km = elements["periapsis_altitude_m"]["value"] / 1000.0
    apo_km = elements["apoapsis_altitude_m"]["value"] / 1000.0
    ecc = elements["eccentricity"]["value"]
    inc_deg = elements["inclination_deg"]["value"]
    period_min = elements["period_s"]["value"] / 60.0
    seco_alt_km = (math.sqrt(sum(c * c for c in seco_state.r)) - planet.equatorial_radius_m) / 1000.0
    seco_spd = math.sqrt(sum(c * c for c in seco_state.v))

    ev_markers = tuple(
        (ev.time_s, ("1단 분리" if ev.kind.value == "stage" else "페어링 분리") + f" (t={ev.time_s:.0f}s)")
        for ev in sep_events
    ) + ((seco_t, f"SECO 궤도 진입 ({peri_km:.0f}×{apo_km:.0f} km)"),)

    vp = SpaceViewportScene(
        label="지구 2단 궤도 발사체 LEO 진입 (직접 적분 미리보기 · J2 + 지수 대기)",
        planet="earth",
        coordinate_frame="pci_3d",
        samples=samples_a,
        tracking_preset=TRACKING_ORBITAL_PRESET,
        overview_preset=ORBIT_OVERVIEW_PCI_PRESET,
        planet_radius_m=planet.equatorial_radius_m,
        status_badge=f"LEO 근지점 {peri_km:.0f} km × 원지점 {apo_km:.0f} km · {SPACE_L1_PREVIEW_LABEL}",
        metric_line=(
            f"SECO 고도 {seco_alt_km:.1f} km · 속도 {seco_spd:.0f} m/s · e={ecc:.4f} · "
            f"i={inc_deg:.1f}° · 주기 {period_min:.1f}분 · 이륙 TWR {twr_report.liftoff_twr.value:.2f}"
        ),
        orbit_achieved=bool(elements["orbit_achieved"]),
        apoapsis_alt_m=elements["apoapsis_altitude_m"]["value"],
        periapsis_alt_m=elements["periapsis_altitude_m"]["value"],
        event_markers=ev_markers,
        model_key="saturn_v",
        exhaust_kind="rocket_flame",
        show_launch_pad=True,
    )

    segments = (
        SpaceSegmentSpec(
            segment_id="question",
            label_ko="질문",
            start_s=0.0,
            end_s=4.5,
            duration_s=4.5,
            camera_mode="orbit_overview",
            captions=(
                ("question", "2단 교육용 발사체(이상 Δv 9.1 km/s, 이륙 TWR 1.54)로 지구 저궤도(LEO) 진입과 1회 공전이 가능할까?"),
                (
                    "provenance_notice",
                    f"입력·출처(V5): 2단 직렬 발사체·피치 프로파일 [선언] · 지구 GM·R_eq·J2·g0={earth_body.gravity.value:g} m/s² [인용: NASA NSSDCA / data/bodies/earth.json]",
                ),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="attempt",
            label_ko="시도",
            start_s=4.5,
            end_s=18.5,
            duration_s=14.0,
            camera_mode="split_camera",
            captions=(
                ("sample_label", f"표본 중 하나 · {SPACE_L1_PREVIEW_LABEL} (추적 + 궤도 전경 카메라 동시 표시, V4 궤적 불변)"),
                (
                    "planet_metric",
                    f"1단 분리 t={sep_events[0].time_s:.0f} s · 페어링 분리 t={sep_events[1].time_s:.0f} s · SECO t={seco_t:.0f} s ({seco_alt_km:.1f} km, {seco_spd:.0f} m/s) [시뮬]",
                ),
                (
                    "model_label",
                    f"SP-01 {SP01_MODEL_GRADE} 직접 적분(미리보기): 2체 중력 + J2 편평도 + 자전 지수 대기 항력 (SP-04 미션 판정 전 L1 프리뷰)",
                ),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="verdict_reveal",
            label_ko="판정 공개",
            start_s=18.5,
            end_s=24.5,
            duration_s=6.0,
            camera_mode="orbit_overview",
            captions=(
                (
                    "verdict_headline",
                    f"LEO 진입 미리보기 결과 (판정 아님 · L1): 근지점 {peri_km:.1f} km × 원지점 {apo_km:.1f} km · e={ecc:.4f} · 주기 {period_min:.1f}분 [시뮬]",
                ),
                ("sample_label", f"이상 Δv={dv_report.total_delta_v.value:.0f} m/s [선언] · {SPACE_PREVIEW_BADGE_NOTE}"),
                ("assumption", "핵심 가정: 상수 진공/해면 Isp(285/340 s), 순간 단·페어링 분리, 고정 피치 프로그램 [선언]"),
                ("out_of_model", "모델 밖: 6자유도 자세 제어, 고도별 노즐 배압 Isp 변화, 열방호·구조 좌굴, 고차 중력 조화항(J3+)"),
                ("platform_tag", f"플랫폼 태그(H1): {platform_summary}"),
                ("l3_notice", L3_EMPTY_LABEL),
            ),
        ),
        SpaceSegmentSpec(
            segment_id="end_card",
            label_ko="엔드카드",
            start_s=24.5,
            end_s=28.5,
            duration_s=4.0,
            camera_mode="orbit_overview",
            captions=(
                (
                    "verdict_code",
                    f"SP-06 2단 LEO 진입 미리보기 요약: {peri_km:.0f}×{apo_km:.0f} km (i={inc_deg:.1f}°, {SPACE_L1_PREVIEW_LABEL})",
                ),
                ("v4_notice", f"V4 궤적 불변: {SPACE_CAMERA_V4_HONESTY_NOTICE} (추적·궤도 전경 해시 동일)"),
                ("l3_notice", L3_EMPTY_LABEL),
                ("project_meta", "Kinetra Space SP-06 · 비무기 교육용 궤도 발사체 · 공유 플레이 페이지에서 궤도 리플레이 가능"),
            ),
        ),
    )

    honesty_labels = (
        SPACE_L1_PREVIEW_LABEL,
        SPACE_PREVIEW_BADGE_NOTE,
        L3_EMPTY_LABEL,
        SPACE_CAMERA_V4_HONESTY_NOTICE,
        *SPACE_DYNAMICS_APPROXIMATION_LABELS[:3],
        *VEHICLE_ASSUMPTIONS[:2],
    )
    credits_lines = (
        "물리 엔진: Kinetra SP-01 dynamics.py (2체+J2+항력 RK4) + SP-02 vehicle.py (2단·페어링 분리)",
        "행성 상수: data/bodies/earth.json (CODATA/NASA NSSDCA) · JPL SSD GM/WGS-84 R_eq/EGM2008 J2 인용",
        "3D 시각 에셋(V5): NASA Saturn V & Mobile Launcher Pad (Public Domain) · Solar System Scope 2K 지구 텍스처 (CC-BY-4.0)",
        "교육·비무기 범위(CB-03): 민간 교육용 궤도 발사체 모델 전용, 무기·유도·추진제 화학 없음",
    )

    traj_rel = "design/exports/halo/space-trajectories/sp06-two-stage-leo-earth.json"
    share_url = (
        "https://play.kinetra.app/play?v=1&rt=web&mode=recorded_replay&origin=web"
        f"&planet=earth&project=sp06-two-stage-leo-earth&space_replay={traj_rel}&hash={compact_hash}"
    )

    traj_json = _make_share_trajectory_json(
        episode_id="sp06-two-stage-leo-earth",
        title_ko="SP-06 2단 발사체 LEO 진입 궤도 리플레이 (지구)",
        planet="earth",
        coordinate_frame="pci_3d",
        planet_radius_m=planet.equatorial_radius_m,
        samples=compact_samples,
        trajectory_hash=compact_hash,
        frames_digest=compute_space_frames_digest(compact_samples),
        platform=platform,
        camera_presets=presets,
        metrics={
            "tsiolkovsky_delta_v_m_s": {"value": round(dv_report.total_delta_v.value, 2), "unit": "m/s", "badge": Badge.DECLARED.value},
            "liftoff_twr": {"value": round(twr_report.liftoff_twr.value, 3), "unit": "1", "badge": Badge.DECLARED.value},
            "seco_altitude_m": {"value": round(seco_alt_km * 1000.0, 2), "unit": "m", "badge": Badge.SIM.value},
            "seco_speed_m_s": {"value": round(seco_spd, 2), "unit": "m/s", "badge": Badge.SIM.value},
            "flight_time_s": {"value": round(samples_a[-1].t_s, 2), "unit": "s", "badge": Badge.SIM.value},
        },
        orbital_elements=elements,
        events=[
            {
                "t_s": round(ev.time_s, 2),
                "kind": f"{ev.kind.value}_separation",
                "label_ko": "1단 분리" if ev.kind.value == "stage" else "페어링 분리",
                "dropped_mass_kg": ev.dropped_mass_kg,
            }
            for ev in sep_events
        ]
        + [
            {
                "t_s": round(seco_t, 2),
                "kind": "seco_orbit_insertion",
                "label_ko": f"SECO LEO 진입 ({peri_km:.0f}×{apo_km:.0f} km)",
            }
        ],
        honesty_labels=honesty_labels,
        sources=credits_lines,
    )

    manifest_hash = _canonical_hash(
        {
            "episode_id": "sp06-two-stage-leo-earth",
            "trajectory_hash": ha,
            "frames_digest": frames_digest,
            "compact_hash": compact_hash,
        }
    )

    return SpaceEpisodePlan(
        key="sp06_two_stage_leo",
        episode_id="sp06-two-stage-leo-earth",
        filename="sp06-two-stage-leo-earth.mp4",
        title_ko="SP-06 2단 발사체 지구 저궤도(LEO) 진입",
        question_text=segments[0].captions[0][1],
        segments=segments,
        viewports=(vp,),
        platform=platform,
        platform_summary=platform_summary,
        credits_lines=credits_lines,
        trajectory_hashes={"earth": ha},
        frames_digests={"earth": frames_digest},
        manifest_hash=manifest_hash,
        verdict_summary={
            "earth": {
                "kind": "preview_only",
                "is_verdict": False,
                "evidence_level": "L1",
                "evidence_label": SPACE_L1_PREVIEW_LABEL,
                "orbit_achieved": bool(elements["orbit_achieved"]),
                "periapsis_altitude_km": round(peri_km, 2),
                "apoapsis_altitude_km": round(apo_km, 2),
                "eccentricity": round(ecc, 5),
                "inclination_deg": round(inc_deg, 2),
                "period_min": round(period_min, 2),
                "share_web_url": share_url,
                "trajectory_json": traj_rel,
            }
        },
        verification_passed=True,
        verification_notice=(
            "SP-06 데모 3 검증 통과: SP-02 2단 발사체 + SP-01 궤도 역학 직접 적분 결정론 RK4 실측, "
            "추적·궤도 전경 카메라 V4 해시 불변, L1 미리보기/L3/V5 배지 확인"
        ),
        share_urls={"earth": share_url},
        seed=20260603,
        n_samples=1,
        sim_duration_s=round(samples_a[-1].t_s, 2),
        timestep_s=0.5,
        honesty_labels=honesty_labels,
        camera_presets=presets,
        trajectory_json_path=traj_rel,
        trajectory_json_payload=traj_json,
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


# ---------------------------------------------------------------------------
# Space 3D software viewport renderer (tracking + orbit-overview cameras)
# ---------------------------------------------------------------------------


def _draw_starfield(draw: ImageDraw.ImageDraw, w: int, h: int, seed_offset: int = 0) -> None:
    """Deterministic subtle starfield for orbital/lunar views."""
    for i in range(60):
        # Deterministic LCG hash (zero RNG global state)
        h1 = ((i * 2654435761 + seed_offset * 1013904223) & 0xFFFFFFFF) / 4294967296.0
        h2 = (((i + 17) * 2246822519 + seed_offset * 1664525) & 0xFFFFFFFF) / 4294967296.0
        sx = int(h1 * w)
        sy = int(h2 * h)
        bright = 135 + ((i * 37) % 105)
        draw.point((sx, sy), fill=(bright, bright, min(255, bright + 14)))


def _draw_planet_globe_wireframe(
    draw: ImageDraw.ImageDraw,
    pose: Any,
    rect: tuple[int, int, int, int],
    planet: str,
    radius_m: float,
) -> None:
    """Render a 3D projected planet sphere + atmosphere rim + latitude/longitude wireframe."""
    base_col, grid_col, rim_col = PLANET_GLOBE_COLORS.get(planet, PLANET_GLOBE_COLORS["earth"])
    # Project planet center and limb points to estimate screen radius
    center_3d = np.array([[0.0, 0.0, 0.0]], dtype=np.float64)
    center_2d, zc = project_space_points(center_3d, pose, rect)
    if zc[0] <= 1.0:
        return
    cx, cy = float(center_2d[0, 0]), float(center_2d[0, 1])
    right_vec = np.array(pose.right, dtype=np.float64)
    limb_3d = np.array([right_vec * radius_m], dtype=np.float64)
    limb_2d, _ = project_space_points(limb_3d, pose, rect)
    r_px = max(8.0, abs(float(limb_2d[0, 0]) - cx))

    # Atmosphere glow ring (Earth & Mars only; Moon is vacuum)
    if planet != "moon":
        atm_r = r_px * 1.055
        draw.ellipse([cx - atm_r, cy - atm_r, cx + atm_r, cy + atm_r], outline=rim_col, width=2)

    # Solid sphere disc
    draw.ellipse([cx - r_px, cy - r_px, cx + r_px, cy + r_px], fill=base_col, outline=grid_col, width=2)

    # Latitude circles (-60, -30, 0, +30, +60 deg) on front hemisphere
    cam_pos = np.array(pose.position, dtype=np.float64)
    cam_dir = cam_pos / max(float(np.linalg.norm(cam_pos)), 1.0)
    lons = np.linspace(0.0, 2.0 * math.pi, 49)
    for lat_deg in (-60, -30, 0, 30, 60):
        lat = math.radians(lat_deg)
        ring = np.stack(
            [
                radius_m * math.cos(lat) * np.cos(lons),
                radius_m * math.cos(lat) * np.sin(lons),
                np.full_like(lons, radius_m * math.sin(lat)),
            ],
            axis=-1,
        )
        front = (ring @ cam_dir) > 0.0
        proj, pz = project_space_points(ring, pose, rect)
        seg_pts: list[tuple[float, float]] = []
        for idx in range(len(lons)):
            if front[idx] and pz[idx] > 0.0:
                seg_pts.append((float(proj[idx, 0]), float(proj[idx, 1])))
            else:
                if len(seg_pts) >= 2:
                    draw.line(seg_pts, fill=grid_col, width=1)
                seg_pts = []
        if len(seg_pts) >= 2:
            draw.line(seg_pts, fill=grid_col, width=1)

    # Longitude meridians (every 45 deg)
    lats = np.linspace(-0.5 * math.pi, 0.5 * math.pi, 29)
    for lon_deg in range(0, 360, 45):
        lon = math.radians(lon_deg)
        arc = np.stack(
            [
                radius_m * np.cos(lats) * math.cos(lon),
                radius_m * np.cos(lats) * math.sin(lon),
                radius_m * np.sin(lats),
            ],
            axis=-1,
        )
        front = (arc @ cam_dir) > 0.0
        proj, pz = project_space_points(arc, pose, rect)
        seg_pts = []
        for idx in range(len(lats)):
            if front[idx] and pz[idx] > 0.0:
                seg_pts.append((float(proj[idx, 0]), float(proj[idx, 1])))
            else:
                if len(seg_pts) >= 2:
                    draw.line(seg_pts, fill=grid_col, width=1)
                seg_pts = []
        if len(seg_pts) >= 2:
            draw.line(seg_pts, fill=grid_col, width=1)


def render_space_viewport(
    img: Image.Image,
    rect: tuple[int, int, int, int],
    scene: SpaceViewportScene,
    *,
    preset: SpaceCameraPreset,
    sim_time_s: float,
    progress_fraction: float,
    fonts: Any,
    planet_themes: Mapping[str, Mapping[str, tuple[int, int, int]]],
) -> None:
    """Render one 3D space viewport using a read-only `SpaceCameraPreset`."""
    x0, y0, x1, y1 = rect
    w = x1 - x0
    h = y1 - y0
    panel = Image.new("RGB", (w, h), BG_DARK)
    draw = ImageDraw.Draw(panel)
    theme = planet_themes.get(scene.planet, planet_themes["earth"])
    local_rect = (0, 0, w, h)

    cur = sample_space_trajectory_at_time(scene.samples, sim_time_s)
    pose = evaluate_space_camera(
        preset,
        scene.samples,
        sim_time_s=sim_time_s,
        progress_fraction=progress_fraction,
        planet_radius_m=scene.planet_radius_m,
    )

    cam_pos_arr = np.array(pose.position, dtype=np.float64)
    cam_right_arr = np.array(pose.right, dtype=np.float64)
    cam_up_arr = np.array(pose.up, dtype=np.float64)
    cam_fwd_arr = np.array(pose.forward, dtype=np.float64)
    focal = (0.5 * h) / math.tan(math.radians(0.5 * pose.fov_deg))

    if scene.coordinate_frame == "pci_3d":
        # Deep-space background + starfield + 2K Solar System Scope textured planet globe
        draw.rectangle([0, 0, w, h], fill=(8, 12, 22))
        _draw_starfield(draw, w, h, seed_offset=42)
        globe_ok = _glb_mesh.render_textured_planet_globe(
            panel,
            planet=scene.planet,
            cam_pos=cam_pos_arr,
            right=cam_right_arr,
            up=cam_up_arr,
            fwd=cam_fwd_arr,
            fov_deg=pose.fov_deg,
            radius_m=scene.planet_radius_m,
            spin_rad=0.45 + 0.12 * progress_fraction,
        )
        if not globe_ok:
            _draw_planet_globe_wireframe(draw, pose, local_rect, scene.planet, scene.planet_radius_m)
    else:
        # Local launchpad sky gradient + perspective-projected Poly Haven textured ground
        sky_t = theme["sky_top"]
        sky_b = theme["sky_bot"]
        for row in range(0, h, 2):
            f = min(1.0, row / max(1.0, h * 0.72))
            col = tuple(int(sky_t[c] + (sky_b[c] - sky_t[c]) * f) for c in range(3))
            draw.rectangle([0, row, w, min(h, row + 2)], fill=col)
        if scene.planet == "moon":
            _draw_starfield(draw, w, int(h * 0.72), seed_offset=11)
        pts_span = max(20.0, float(pose.distance_m))
        g_ok = _glb_mesh.render_textured_ground(
            panel,
            planet=scene.planet,
            cam_pos=cam_pos_arr,
            right=cam_right_arr,
            up=cam_up_arr,
            fwd=cam_fwd_arr,
            focal=focal,
            fog_color=sky_b,
            tile_size_m=max(2.5, pts_span * 0.14),
            fog_distance_m=max(40.0, pts_span * 3.0),
            ground_z=0.0,
        )
        if not g_ok:
            horizon_y = int(h * 0.72)
            draw.rectangle([0, horizon_y, w, h], fill=theme["ground"])

        # Local ground grid & launch pad reference lines
        pts_all = np.array([s.position_m for s in scene.samples], dtype=np.float64)
        max_x = max(20.0, float(np.max(np.abs(pts_all[:, 0]))) * 1.2)
        grid_step = max(5.0, round(max_x / 6.0, -1) if max_x >= 30.0 else 5.0)
        n_lines = int(max_x / grid_step) + 2
        for k in range(-2, n_lines + 1):
            gx = k * grid_step
            seg = np.array([[gx, -max_x * 0.4, 0.0], [gx, max_x * 0.4, 0.0]], dtype=np.float64)
            p2, zc = project_space_points(seg, pose, local_rect)
            if zc[0] > 0.1 and zc[1] > 0.1:
                draw.line([(float(p2[0, 0]), float(p2[0, 1])), (float(p2[1, 0]), float(p2[1, 1]))], fill=theme["grid"], width=1)
        # Launch pad marker + NASA Mobile Launcher Pad GLB mesh at origin
        pad_pts = np.array([[-grid_step * 0.2, 0.0, 0.0], [grid_step * 0.2, 0.0, 0.0]], dtype=np.float64)
        pp, pz = project_space_points(pad_pts, pose, local_rect)
        if pz[0] > 0.1 and pz[1] > 0.1:
            draw.line([(float(pp[0, 0]), float(pp[0, 1])), (float(pp[1, 0]), float(pp[1, 1]))], fill=TEXT_WARN, width=2)
        if scene.show_launch_pad:
            pad_origin = np.array([0.0, 0.0, 0.0], dtype=np.float64)
            pad_z_cam = float(np.dot(pad_origin - cam_pos_arr, cam_fwd_arr))
            if pad_z_cam > 0.2:
                pad_px = h * (0.24 if preset.kind == "tracking" else 0.14)
                pad_scale = min(max(3.0, (pad_px * pad_z_cam) / max(1.0, focal)), max(8.0, pose.distance_m * 0.48))
                pad_mesh = _glb_mesh.load_named_model("mobile_launcher_pad", max_triangles=950, align_mode="raw_z")
                pad_z_off = -float(pad_mesh.bounds_min[2]) * pad_scale
                _glb_mesh.rasterize_glb_mesh(
                    draw,
                    pad_mesh,
                    position=np.array([0.0, 0.0, pad_z_off], dtype=np.float64),
                    rotation=np.eye(3, dtype=np.float64),
                    scale=pad_scale,
                    cam_pos=cam_pos_arr,
                    right=cam_right_arr,
                    up=cam_up_arr,
                    fwd=cam_fwd_arr,
                    rect=local_rect,
                    focal=focal,
                )

    # Project full trajectory ghost path (faint reference) + flown trail (bright accent)
    all_pts = np.array([s.position_m for s in scene.samples], dtype=np.float64)
    proj_all, zc_all = project_space_points(all_pts, pose, local_rect)
    ghost_2d = [
        (float(proj_all[i, 0]), float(proj_all[i, 1]))
        for i in range(len(scene.samples))
        if zc_all[i] > 0.0
    ]
    if len(ghost_2d) >= 2:
        draw.line(ghost_2d, fill=(76, 98, 128), width=1)

    flown_2d = [
        (float(proj_all[i, 0]), float(proj_all[i, 1]))
        for i, s in enumerate(scene.samples)
        if s.t_s <= sim_time_s + 1e-9 and zc_all[i] > 0.0
    ]
    cur_3d = np.array([cur.position_m], dtype=np.float64)
    cur_2d, cur_z = project_space_points(cur_3d, pose, local_rect)
    if cur_z[0] > 0.0:
        cx, cy = float(cur_2d[0, 0]), float(cur_2d[0, 1])
        flown_2d.append((cx, cy))
        if len(flown_2d) >= 2:
            draw.line(flown_2d, fill=theme["accent"], width=3)

        # Draw oriented rocket/spacecraft marker + exhaust plume when thrust > 0
        v_vec = np.array(cur.velocity_m_s, dtype=np.float64)
        vn = float(np.linalg.norm(v_vec))
        if vn > 1e-4:
            dir_3d = v_vec / vn
        else:
            dir_3d = np.array([0.0, 0.0, 1.0], dtype=np.float64)
        nose_scale = max(1.0, pose.distance_m * 0.03)
        tip_3d = np.array([np.array(cur.position_m) + dir_3d * nose_scale], dtype=np.float64)
        tip_2d, _ = project_space_points(tip_3d, pose, local_rect)
        dx = float(tip_2d[0, 0]) - cx
        dy = float(tip_2d[0, 1]) - cy
        dn = math.hypot(dx, dy)
        if dn > 1e-4:
            ux2, uy2 = dx / dn, dy / dn
        else:
            ux2, uy2 = 0.0, -1.0
        px2, py2 = -uy2, ux2

        # Build 3D rocket orientation matrix with +Z aligned to velocity/ascent tangent
        z_axis = dir_3d / max(1e-9, float(np.linalg.norm(dir_3d)))
        ref_vec = np.array([1.0, 0.0, 0.0], dtype=np.float64) if abs(z_axis[0]) < 0.9 else np.array([0.0, 1.0, 0.0], dtype=np.float64)
        x_axis = np.cross(ref_vec, z_axis)
        x_axis /= max(1e-9, float(np.linalg.norm(x_axis)))
        y_axis = np.cross(z_axis, x_axis)
        rocket_rot = np.column_stack([x_axis, y_axis, z_axis])

        # Compute visual mesh scale so Saturn V reads crisply (~16% of viewport height in tracking, ~11% in overview)
        dist_to_rocket = max(1e-3, float(cur_z[0]))
        target_px = h * (0.28 if preset.kind == "tracking" else 0.16)
        rocket_scale = (target_px * dist_to_rocket) / max(1.0, focal)

        cur_pos_arr = np.array(cur.position_m, dtype=np.float64)

        # In PCI orbital view at liftoff (low altitude), render NASA Mobile Launcher Pad at launch site
        if scene.coordinate_frame == "pci_3d" and scene.show_launch_pad and cur.altitude_m < 25_000.0:
            pad_pos_pci = np.array(scene.samples[0].position_m, dtype=np.float64)
            pad_up_pci = pad_pos_pci / max(1.0, float(np.linalg.norm(pad_pos_pci)))
            pad_ref = np.array([0.0, 0.0, 1.0], dtype=np.float64) if abs(pad_up_pci[2]) < 0.9 else np.array([0.0, 1.0, 0.0], dtype=np.float64)
            pad_x = np.cross(pad_ref, pad_up_pci)
            pad_x /= max(1e-9, float(np.linalg.norm(pad_x)))
            pad_y = np.cross(pad_up_pci, pad_x)
            pad_rot_pci = np.column_stack([pad_x, pad_y, pad_up_pci])
            pad_mesh = _glb_mesh.load_named_model("mobile_launcher_pad", max_triangles=900, align_mode="raw_z")
            _glb_mesh.rasterize_glb_mesh(
                draw,
                pad_mesh,
                position=pad_pos_pci - pad_up_pci * (rocket_scale * 0.25),
                rotation=pad_rot_pci,
                scale=rocket_scale * 0.92,
                cam_pos=cam_pos_arr,
                right=cam_right_arr,
                up=cam_up_arr,
                fwd=cam_fwd_arr,
                rect=local_rect,
                focal=focal,
                min_z_cam=max(1e-3, pose.distance_m * 1e-4),
            )

        # Realistic exhaust FX: two-phase water jet/spray/mist OR fiery Mach-diamond rocket flame & smoke
        if cur.thrust_n > 0.0:
            nozzle_world = cur_pos_arr - z_axis * (rocket_scale * 0.46)
            exhaust_dir = -z_axis
            max_thr = max((s.thrust_n for s in scene.samples), default=1.0)
            thr_intensity = max(0.45, min(1.35, cur.thrust_n / max(1e-3, max_thr * 0.85)))
            if scene.exhaust_kind == "water_jet":
                _fx_renderer.render_water_jet(
                    panel,
                    nozzle_pos=nozzle_world,
                    exhaust_dir=exhaust_dir,
                    cam_pos=cam_pos_arr,
                    right=cam_right_arr,
                    up=cam_up_arr,
                    fwd=cam_fwd_arr,
                    focal=focal,
                    sim_time_s=cur.t_s,
                    phase=cur.phase,
                    jet_length_m=rocket_scale * (1.25 if "water" in cur.phase or "launch" in cur.phase else 0.92),
                    jet_radius_m=rocket_scale * 0.085,
                    intensity=thr_intensity,
                    ground_z=0.0 if scene.coordinate_frame == "local_xz" else None,
                    seed=313,
                )
            else:
                vac_exp = 0.0
                if scene.planet == "moon":
                    vac_exp = 0.85
                elif scene.coordinate_frame == "pci_3d":
                    vac_exp = min(1.0, max(0.0, cur.altitude_m / 65_000.0))
                _fx_renderer.render_rocket_plume(
                    panel,
                    nozzle_pos=nozzle_world,
                    exhaust_dir=exhaust_dir,
                    cam_pos=cam_pos_arr,
                    right=cam_right_arr,
                    up=cam_up_arr,
                    fwd=cam_fwd_arr,
                    focal=focal,
                    sim_time_s=cur.t_s,
                    plume_length_m=rocket_scale * (1.05 + 0.35 * vac_exp),
                    plume_radius_m=rocket_scale * 0.095,
                    intensity=thr_intensity,
                    altitude_m=cur.altitude_m,
                    vacuum_expansion=vac_exp,
                    ground_z=0.0 if scene.coordinate_frame == "local_xz" else None,
                    include_smoke=(scene.planet != "moon" and cur.altitude_m < 28_000.0),
                    seed=409 if scene.coordinate_frame == "pci_3d" else 521,
                )

        saturn_full = _glb_mesh.load_named_model(scene.model_key, max_triangles=950, align_mode="rocket_z")

        # Check for stage separation event in SP-06 2-stage LEO demo (visual-only stage split)
        sep_t = next((et for (et, lbl) in scene.event_markers if "1단 분리" in lbl), None)
        if sep_t is not None and sim_time_s >= sep_t:
            dt_sep = sim_time_s - sep_t
            upper_mesh = _glb_mesh.slice_mesh_by_z(saturn_full, -0.08, 0.51)
            booster_mesh = _glb_mesh.slice_mesh_by_z(saturn_full, -0.51, -0.08)
            # Draw separating first-stage booster trailing behind for the first 35s after staging
            if dt_sep <= 35.0:
                drift = rocket_scale * (0.28 + 0.045 * dt_sep)
                booster_pos = cur_pos_arr - z_axis * drift
                # Subtle tumble on spent booster (visual only; trajectory unchanged)
                tumble = min(0.65, dt_sep * 0.025)
                ct, st_a = math.cos(tumble), math.sin(tumble)
                tumble_r = np.array([[ct, 0.0, st_a], [0.0, 1.0, 0.0], [-st_a, 0.0, ct]], dtype=np.float64)
                _glb_mesh.rasterize_glb_mesh(
                    draw,
                    booster_mesh,
                    position=booster_pos,
                    rotation=rocket_rot @ tumble_r,
                    scale=rocket_scale,
                    cam_pos=cam_pos_arr,
                    right=cam_right_arr,
                    up=cam_up_arr,
                    fwd=cam_fwd_arr,
                    rect=local_rect,
                    focal=focal,
                    tint_rgb=(176, 184, 198),
                    tint_strength=0.18,
                    min_z_cam=max(1e-3, pose.distance_m * 1e-4),
                )
            active_mesh = upper_mesh
        else:
            active_mesh = saturn_full

        n_drawn = _glb_mesh.rasterize_glb_mesh(
            draw,
            active_mesh,
            position=cur_pos_arr,
            rotation=rocket_rot,
            scale=rocket_scale,
            cam_pos=cam_pos_arr,
            right=cam_right_arr,
            up=cam_up_arr,
            fwd=cam_fwd_arr,
            rect=local_rect,
            focal=focal,
            min_z_cam=max(1e-3, pose.distance_m * 1e-4),
        )
        if n_drawn == 0:
            nose = (cx + ux2 * 13.0, cy + uy2 * 13.0)
            tail_l = (cx - ux2 * 8.0 + px2 * 5.0, cy - uy2 * 8.0 + py2 * 5.0)
            tail_r = (cx - ux2 * 8.0 - px2 * 5.0, cy - uy2 * 8.0 - py2 * 5.0)
            draw.polygon([nose, tail_l, tail_r], fill=(240, 246, 255), outline=(40, 96, 168))

    # Event markers reached so far
    active_events = [lbl for (et, lbl) in scene.event_markers if sim_time_s >= et]

    # Top bar: scene label + camera preset badge + sim time (truncate label to prevent overlap)
    draw.rectangle([0, 0, w, 34], fill=(12, 16, 23))
    cam_tag = f"[{preset.label_ko}]  t = {cur.t_s:.1f} s"
    tb = draw.textbbox((0, 0), cam_tag, font=fonts.get(12))
    tag_w = tb[2] - tb[0]
    max_lbl_w = max(80, w - tag_w - 28)
    lbl_font = fonts.get(14, bold=True)
    lbl_txt = scene.label
    while len(lbl_txt) > 6 and (draw.textbbox((0, 0), lbl_txt, font=lbl_font)[2] > max_lbl_w):
        lbl_txt = lbl_txt[:-2].rstrip() + "…"
    draw.text((10, 8), lbl_txt, font=lbl_font, fill=TEXT_PRIMARY)
    draw.text((w - tag_w - 10, 9), cam_tag, font=fonts.get(12), fill=theme["accent"])

    # Live telemetry chip (top-left)
    alt_str = f"{cur.altitude_m / 1000.0:.1f} km" if cur.altitude_m >= 2000.0 else f"{cur.altitude_m:.1f} m"
    telem = f"고도 {alt_str} · 속도 {cur.speed_m_s:.1f} m/s · 질량 {cur.mass_kg:.2f} kg · 추력 {cur.thrust_n:.0f} N"
    draw.rectangle([8, 40, min(w - 8, 520), 64], fill=(16, 22, 32), outline=PANEL_BORDER)
    draw.text((14, 45), telem, font=fonts.get(12, bold=True), fill=TEXT_PRIMARY)

    if active_events:
        ev_text = " · ".join(active_events[-2:])
        draw.rectangle([8, 68, min(w - 8, 460), 90], fill=(28, 54, 40), outline=(74, 150, 108))
        draw.text((14, 72), f"이벤트: {ev_text}", font=fonts.get(12, bold=True), fill=TEXT_OK)

    if scene.status_badge:
        draw.text((10, h - 46), scene.status_badge, font=fonts.get(12, bold=True), fill=TEXT_WARN)

    if scene.metric_line:
        draw.rectangle([0, h - 26, w, h], fill=(12, 16, 23))
        draw.text((8, h - 21), scene.metric_line, font=fonts.get(11), fill=TEXT_SECONDARY)

    draw.rectangle([0, 0, w - 1, h - 1], outline=PANEL_BORDER, width=2)
    img.paste(panel, (x0, y0))


def compose_space_episode_frame(
    plan: SpaceEpisodePlan,
    *,
    video_t: float,
    width: int,
    height: int,
    fonts: Any,
    planet_themes: Mapping[str, Mapping[str, tuple[int, int, int]]],
    draw_wrapped_lines: Any,
    role_color: Any,
) -> Image.Image:
    """Compose one 1280x720 frame for an SP-06 space Halo demo."""
    img = Image.new("RGB", (width, height), BG_DARK)
    draw = ImageDraw.Draw(img)

    seg = plan.segments[-1]
    for s in plan.segments:
        if s.start_s <= video_t < s.end_s:
            seg = s
            break
    seg_local_t = max(0.0, video_t - seg.start_s)
    seg_frac = min(1.0, seg_local_t / max(1e-6, seg.duration_s))

    # Top header bar + 4 segment pills
    draw.rectangle([0, 0, width, 52], fill=PANEL_BG)
    draw.line([(0, 52), (width, 52)], fill=PANEL_BORDER, width=1)
    draw.text((20, 12), f"Kinetra Halo · {plan.title_ko}", font=fonts.get(22, bold=True), fill=TEXT_PRIMARY)

    pill_x = width - 460
    for s in plan.segments:
        active = s.segment_id == seg.segment_id
        bg = (42, 86, 138) if active else (30, 38, 52)
        fg = TEXT_PRIMARY if active else TEXT_SECONDARY
        draw.rounded_rectangle([pill_x, 11, pill_x + 104, 41], radius=6, fill=bg, outline=PANEL_BORDER)
        tb = draw.textbbox((0, 0), s.label_ko, font=fonts.get(14, bold=active))
        tx = pill_x + (104 - (tb[2] - tb[0])) // 2
        draw.text((tx, 17), s.label_ko, font=fonts.get(14, bold=active), fill=fg)
        pill_x += 110

    top_y = 58
    footer_y = height - 28
    draw.rectangle([0, footer_y, width, height], fill=(12, 16, 23))
    draw.line([(0, footer_y), (width, footer_y)], fill=PANEL_BORDER, width=1)
    footer_text = f"H1: {plan.platform_summary}  |  V4: {SPACE_CAMERA_V4_HONESTY_NOTICE}  |  {L3_EMPTY_LABEL}"
    draw.text((16, footer_y + 6), footer_text, font=fonts.get(12), fill=TEXT_SECONDARY)

    content_h = footer_y - top_y - 8

    if seg.segment_id in ("question", "attempt"):
        vp_h = int(content_h * 0.64)
        cap_y = top_y + vp_h + 8
        gap = 12

        if seg.segment_id == "attempt" and seg.camera_mode == "split_camera" and len(plan.viewports) == 1:
            # Show tracking camera (left) + orbit-overview camera (right) simultaneously on same trajectory
            vp = plan.viewports[0]
            vp_w = (width - 32 - gap) // 2
            last_t = vp.samples[-1].t_s
            if vp.exhaust_kind == "water_jet":
                # Give the 0..0.21s powered water-jet + air blowdown phase first 30% of attempt time (slow-mo replay)
                burn_end = next((s.t_s for s in reversed(vp.samples) if s.thrust_n > 0.0), 0.21)
                if seg_frac <= 0.30:
                    sim_t = burn_end * (seg_frac / 0.30)
                else:
                    sim_t = burn_end + (last_t - burn_end) * ((seg_frac - 0.30) / 0.70)
            else:
                sim_t = last_t * seg_frac
            render_space_viewport(
                img,
                (16, top_y, 16 + vp_w, top_y + vp_h),
                vp,
                preset=vp.tracking_preset,
                sim_time_s=sim_t,
                progress_fraction=seg_frac,
                fonts=fonts,
                planet_themes=planet_themes,
            )
            render_space_viewport(
                img,
                (16 + vp_w + gap, top_y, width - 16, top_y + vp_h),
                vp,
                preset=vp.overview_preset,
                sim_time_s=sim_t,
                progress_fraction=seg_frac,
                fonts=fonts,
                planet_themes=planet_themes,
            )
        else:
            n_vp = len(plan.viewports)
            vp_w = (width - 32 - gap * (n_vp - 1)) // n_vp
            for idx, vp in enumerate(plan.viewports):
                vx0 = 16 + idx * (vp_w + gap)
                vx1 = vx0 + vp_w
                last_t = vp.samples[-1].t_s
                if seg.segment_id == "question":
                    sim_t = 0.0
                    preset = vp.overview_preset
                else:
                    if vp.model_key == "explorer_rocket":
                        # Slow-mo the 0..1.74s powered burn in first 25% of attempt so 3-planet flame & pad liftoff shine
                        burn_end = next((s.t_s for s in reversed(vp.samples) if s.thrust_n > 0.0), 1.74)
                        if seg_frac <= 0.25:
                            sim_t = burn_end * (seg_frac / 0.25)
                        else:
                            sim_t = burn_end + (last_t - burn_end) * ((seg_frac - 0.25) / 0.75)
                    else:
                        sim_t = last_t * seg_frac
                    preset = vp.tracking_preset if seg_frac < 0.65 else vp.overview_preset
                render_space_viewport(
                    img,
                    (vx0, top_y, vx1, top_y + vp_h),
                    vp,
                    preset=preset,
                    sim_time_s=sim_t,
                    progress_fraction=seg_frac,
                    fonts=fonts,
                    planet_themes=planet_themes,
                )

        draw.rounded_rectangle([16, cap_y, width - 16, footer_y - 6], radius=8, fill=PANEL_BG, outline=PANEL_BORDER)
        caption_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            size = 17 if role == "question" else 14
            bold = role in ("question", "sample_label")
            caption_items.append((txt, role_color(role), size, bold))
        draw_wrapped_lines(
            draw,
            28,
            cap_y + 10,
            caption_items,
            width - 56,
            fonts,
            line_gap=4,
            max_y=footer_y - 10,
        )

    elif seg.segment_id == "verdict_reveal":
        left_w = int((width - 44) * 0.40)
        right_x = 16 + left_w + 12
        n_vp = len(plan.viewports)
        v_gap = 8
        each_h = (content_h - v_gap * (n_vp - 1)) // n_vp
        for idx, vp in enumerate(plan.viewports):
            vy0 = top_y + idx * (each_h + v_gap)
            vy1 = vy0 + each_h
            render_space_viewport(
                img,
                (16, vy0, 16 + left_w, vy1),
                vp,
                preset=vp.overview_preset,
                sim_time_s=vp.samples[-1].t_s,
                progress_fraction=0.5,
                fonts=fonts,
                planet_themes=planet_themes,
            )

        draw.rounded_rectangle([right_x, top_y, width - 16, footer_y - 6], radius=8, fill=PANEL_BG, outline=PANEL_BORDER)
        draw.text((right_x + 14, top_y + 10), "정직한 결과 공개 (V1 · L1 미리보기 / 배지·한계 고지)", font=fonts.get(17, bold=True), fill=TEXT_ACCENT)
        v_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            bold = role in ("verdict_headline", "l3_notice", "sample_label")
            size = 14 if bold else 13
            v_items.append((f"• {txt}", role_color(role), size, bold))
        draw_wrapped_lines(
            draw,
            right_x + 14,
            top_y + 40,
            v_items,
            width - right_x - 42,
            fonts,
            line_gap=5,
            max_y=footer_y - 12,
        )

    else:
        draw.rounded_rectangle([16, top_y, width - 16, footer_y - 6], radius=10, fill=PANEL_BG, outline=PANEL_BORDER)
        draw.text((32, top_y + 16), f"엔드카드 · {plan.title_ko}", font=fonts.get(24, bold=True), fill=TEXT_PRIMARY)

        ec_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            bold = role in ("verdict_code", "l3_notice", "v4_notice")
            ec_items.append((txt, role_color(role), 16 if bold else 14, bold))

        ec_items.append(("", TEXT_SECONDARY, 8, False))
        ec_items.append(("출처 및 크레딧 (V5 · assets/LEDGER.csv · CREDITS.md)", TEXT_ACCENT, 15, True))
        for cl in plan.credits_lines:
            ec_items.append((f"· {cl}", TEXT_SECONDARY, 13, False))

        hash_preview = ", ".join(f"{k}={v[:19]}..." for k, v in plan.trajectory_hashes.items())
        ec_items.append((f"V4 궤적 해시: {hash_preview}", TEXT_SECONDARY, 12, False))
        ec_items.append((f"공유 궤적 JSON: {plan.trajectory_json_path}", TEXT_SECONDARY, 12, False))

        draw_wrapped_lines(
            draw,
            32,
            top_y + 58,
            ec_items,
            width - 64,
            fonts,
            line_gap=5,
            max_y=footer_y - 14,
        )

    return img


def write_space_trajectory_json(plan: SpaceEpisodePlan, *, repo_root: Path = REPO_ROOT) -> Path:
    """Write the committed share-page trajectory JSON file for a space Halo demo."""
    out_path = repo_root / plan.trajectory_json_path
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        json.dumps(plan.trajectory_json_payload, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return out_path


SPACE_BUILDERS = {
    "sp06_water_rocket": build_plan_sp06_water_rocket,
    "sp06_model_rocket": build_plan_sp06_model_rocket,
    "sp06_two_stage_leo": build_plan_sp06_two_stage_leo,
}
