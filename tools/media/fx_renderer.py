"""Pure-NumPy + PIL realistic visual FX renderer for Kinetra Halo 24fps MP4 demos.

Provides four vectorized, deterministic offline visual FX renderers (zero new
Python dependencies; purely read-only over recorded physics trajectories — V4
trajectory hashes are never modified):

1. `render_ocean_surface`:
   Perspective-projected multi-wave animated Gerstner ocean plane with analytic
   surface normals, Schlick Fresnel sky reflection, deep-to-shallow ocean teal/navy
   gradient, crisp sparkling solar specular glints, whitecap foam crests, and
   dynamic V-shaped Kelvin wake + bow splash foam trailing behind moving boats/ships.
2. `render_rocket_plume`:
   Layered additive volumetric flame cone (3000 K white-hot inner core -> bright
   amber-gold -> orange-red outer plume), animated standing Mach shock diamonds,
   deterministic turbulence flicker, glowing ground bounce light on launch pad /
   terrain, vacuum plume expansion with altitude, and drifting translucent smoke
   puffs trailing behind the vehicle.
3. `render_water_jet`:
   Two-phase water-rocket exhaust: high-pressure foaming white-cyan water column +
   radial ballistic droplet spray particles during water expulsion, transitioning to
   expanding translucent white vapor mist during adiabatic air blow-down.
4. `render_impact_sparks`:
   Deterministic ballistic incandescent sparks (white-yellow-orange hot streaks),
   momentary impact flash bloom, and expanding ground dust or water splash plume
   at real MuJoCo contact / joint-break timestamps.

Design & honesty invariants:
- **Zero gravity / liquid-density literals (W-01 / FL-02a / V5):** Purely visual
  screen/world FX constants; never encodes planetary gravity or water density.
- **V4 trajectory immutability:** Accepts read-only coordinates/velocities/times
  and paints onto a PIL `Image`.
- **Determinism:** Uses explicit integer hash LCGs (no global RNG state).
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageDraw


@dataclass(frozen=True)
class VesselWakeSource:
    """Moving boat/ship pose used to paint V-shaped Kelvin wake & bow splash."""

    position: np.ndarray  # (3,) world position (m)
    forward: np.ndarray  # (3,) unit forward heading in world XY
    speed_m_s: float
    hull_length_m: float = 1.0
    hull_beam_m: float = 0.42
    trail: Sequence[tuple[float, float, float]] = ()


def _project_pt(
    pt: np.ndarray,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    w: int,
    h: int,
    focal: float,
) -> tuple[float, float, float]:
    rel = pt - cam_pos
    zc = float(np.dot(rel, fwd))
    if zc <= 0.05:
        return 0.0, 0.0, zc
    xc = float(np.dot(rel, right))
    yc = float(np.dot(rel, up))
    sx = 0.5 * w + focal * (xc / zc)
    sy = 0.5 * h - focal * (yc / zc)
    return sx, sy, zc


def _hash_u01(seed: int) -> float:
    x = ((seed * 2654435761) ^ (seed >> 13)) & 0xFFFFFFFF
    x = ((x * 2246822519) ^ (x >> 16)) & 0xFFFFFFFF
    return (x & 0xFFFFFF) / float(0x1000000)


# ---------------------------------------------------------------------------
# 1. Realistic Ocean / Fluid Surface Renderer (Gerstner + Fresnel + Wakes)
# ---------------------------------------------------------------------------


# Four directional wave octaves (kx, ky, omega_rad_s, slope_amp)
_GERSTNER_WAVES: tuple[tuple[float, float, float, float], ...] = (
    (1.45, 0.62, 2.35, 0.135),
    (-0.92, 1.88, 3.10, 0.095),
    (2.85, -1.75, 4.25, 0.068),
    (-3.60, -2.40, 5.40, 0.045),
)


def render_ocean_surface(
    panel: Image.Image,
    *,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    focal: float,
    sim_time_s: float,
    water_z: float = 0.0,
    planet: str = "earth",
    sky_top: tuple[int, int, int] = (26, 52, 86),
    sky_bot: tuple[int, int, int] = (54, 88, 120),
    vessels: Sequence[VesselWakeSource] = (),
    sun_dir: np.ndarray | None = None,
    fog_distance_m: float = 28.0,
) -> bool:
    """Ray-cast `z = water_z` ocean plane with Gerstner normals, Fresnel, glints & wakes."""
    cam_z_rel = float(cam_pos[2]) - float(water_z)
    if cam_z_rel <= 1e-4:
        return False

    w, h = panel.size
    cx = 0.5 * w
    cy = 0.5 * h

    # Half-resolution vectorized ray-plane evaluation for crisp 24fps speed
    sw = max(2, (w + 1) // 2)
    sh = max(2, (h + 1) // 2)
    xs = (np.linspace(0.5, w - 0.5, sw, dtype=np.float32) - np.float32(cx)) / np.float32(focal)
    ys_all = (np.float32(cy) - np.linspace(0.5, h - 0.5, sh, dtype=np.float32)) / np.float32(focal)

    rz_row = np.float32(fwd[2]) + ys_all * np.float32(up[2])
    rx_max_z = abs(float(right[2])) * float(np.max(np.abs(xs)))
    water_rows = np.nonzero(rz_row - rx_max_z < -1e-4)[0]
    if len(water_rows) == 0:
        return False

    sy_start = int(water_rows[0])
    ys_sub = ys_all[sy_start:]

    ray_x = np.float32(fwd[0]) + ys_sub[:, None] * np.float32(up[0]) + xs[None, :] * np.float32(right[0])
    ray_y = np.float32(fwd[1]) + ys_sub[:, None] * np.float32(up[1]) + xs[None, :] * np.float32(right[1])
    ray_z = np.float32(fwd[2]) + ys_sub[:, None] * np.float32(up[2]) + xs[None, :] * np.float32(right[2])

    valid = ray_z < np.float32(-1e-4)
    if not np.any(valid):
        return False

    safe_rz = np.where(valid, ray_z, np.float32(-1.0))
    t_dist = np.float32(-cam_z_rel) / safe_rz
    t_clamped = np.clip(t_dist, np.float32(0.05), np.float32(180.0))

    wx = np.float32(cam_pos[0]) + t_clamped * ray_x
    wy = np.float32(cam_pos[1]) + t_clamped * ray_y

    # Normalized view direction from surface point toward camera
    inv_rlen = np.float32(1.0) / np.sqrt(ray_x * ray_x + ray_y * ray_y + ray_z * ray_z)
    vx = -ray_x * inv_rlen
    vy = -ray_y * inv_rlen
    vz = -ray_z * inv_rlen

    # Multi-wave animated Gerstner height & analytic gradient (dh/dx, dh/dy)
    t_f = np.float32(sim_time_s)
    dhdx = np.zeros_like(wx)
    dhdy = np.zeros_like(wx)
    crest = np.zeros_like(wx)
    # Distance attenuation prevents horizon aliasing moire
    wave_atten = np.exp(-t_clamped / np.float32(34.0))

    for kx, ky, omega, amp in _GERSTNER_WAVES:
        phase = np.float32(kx) * wx + np.float32(ky) * wy - np.float32(omega) * t_f
        c_p = np.cos(phase)
        s_p = np.sin(phase)
        a_f = np.float32(amp)
        dhdx += a_f * np.float32(kx) * c_p
        dhdy += a_f * np.float32(ky) * c_p
        crest += a_f * s_p

    # Fine high-frequency capillary ripple for sparkling sun glints
    cap_phase = np.float32(7.4) * wx - np.float32(6.1) * wy + np.float32(6.8) * t_f
    dhdx += np.float32(0.055) * np.cos(cap_phase)
    dhdy -= np.float32(0.048) * np.sin(cap_phase * np.float32(1.13))

    dhdx *= wave_atten
    dhdy *= wave_atten

    # Dynamic Kelvin V-wake + bow splash perturbation from each vessel
    foam_mask = np.zeros_like(wx)
    for vsl in vessels:
        px = np.float32(vsl.position[0])
        py = np.float32(vsl.position[1])
        fx = float(vsl.forward[0])
        fy = float(vsl.forward[1])
        fn = math.hypot(fx, fy)
        if fn < 1e-5:
            fx, fy = 1.0, 0.0
        else:
            fx, fy = fx / fn, fy / fn
        rx_v, ry_v = -fy, fx

        dx_v = wx - px
        dy_v = wy - py
        # along_aft > 0 behind the vessel, lat = signed transverse distance
        along_aft = -(dx_v * np.float32(fx) + dy_v * np.float32(fy))
        lat = dx_v * np.float32(rx_v) + dy_v * np.float32(ry_v)
        abs_lat = np.abs(lat)

        hlen = np.float32(max(0.35, vsl.hull_length_m))
        beam = np.float32(max(0.18, vsl.hull_beam_m))
        spd_factor = np.float32(min(1.35, 0.35 + 0.55 * abs(vsl.speed_m_s)))

        # Kelvin wake half-angle ~19.5 deg (tan(19.5) ~ 0.354)
        wake_len = hlen * np.float32(4.8)
        in_aft = (along_aft > -hlen * np.float32(0.55)) & (along_aft < wake_len)
        wake_spread = beam * np.float32(0.45) + np.maximum(np.float32(0.0), along_aft + hlen * np.float32(0.35)) * np.float32(0.36)
        arm_dist = np.abs(abs_lat - wake_spread)
        arm_width = beam * np.float32(0.28) + np.maximum(np.float32(0.0), along_aft) * np.float32(0.085)

        decay_aft = np.exp(-np.maximum(np.float32(0.0), along_aft) / np.maximum(np.float32(0.4), hlen * np.float32(2.4)))
        kelvin_arms = np.exp(-((arm_dist / np.maximum(np.float32(0.05), arm_width)) ** 2)) * decay_aft

        # Turbulent center wash directly astern of the hull
        center_wash = (
            np.exp(-((abs_lat / np.maximum(np.float32(0.06), beam * np.float32(0.42))) ** 2))
            * np.exp(-np.maximum(np.float32(0.0), along_aft) / np.maximum(np.float32(0.35), hlen * np.float32(1.9)))
            * (along_aft > np.float32(0.05))
        )

        # Bow splash ring right at the bow (+0.48 * hull_length forward)
        bow_dx = wx - (px + np.float32(fx) * hlen * np.float32(0.46))
        bow_dy = wy - (py + np.float32(fy) * hlen * np.float32(0.46))
        bow_r2 = bow_dx * bow_dx + bow_dy * bow_dy
        bow_sigma = np.maximum(np.float32(0.08), beam * np.float32(0.55))
        bow_foam = np.exp(-bow_r2 / (bow_sigma * bow_sigma * np.float32(1.75))) * np.float32(0.95)

        # Animated foam breakup ripple
        wake_ripple = np.float32(0.62) + np.float32(0.38) * np.sin(
            along_aft * np.float32(11.0) - t_f * np.float32(8.5) + abs_lat * np.float32(6.0)
        )
        vsl_foam = np.where(
            in_aft,
            (kelvin_arms * np.float32(0.82) + center_wash * np.float32(0.58)) * wake_ripple * spd_factor,
            np.float32(0.0),
        ) + bow_foam * spd_factor

        foam_mask = np.maximum(foam_mask, np.clip(vsl_foam, np.float32(0.0), np.float32(1.0)))

        # Perturb ocean normal along Kelvin wave crests so wake catches sunlight
        wake_wave = np.where(in_aft, kelvin_arms * np.cos(arm_dist * np.float32(14.0) - t_f * np.float32(6.0)), np.float32(0.0))
        dhdx += wake_wave * np.float32(rx_v * 0.24) * spd_factor
        dhdy += wake_wave * np.float32(ry_v * 0.24) * spd_factor

    # Unit surface normal n = normalize(-dhdx, -dhdy, 1)
    nx = -dhdx
    ny = -dhdy
    nz = np.ones_like(wx)
    inv_n = np.float32(1.0) / np.sqrt(nx * nx + ny * ny + nz * nz)
    nx *= inv_n
    ny *= inv_n
    nz *= inv_n

    # Schlick Fresnel approximation (F0 = 0.02 for water)
    ndotv = np.clip(nx * vx + ny * vy + nz * vz, np.float32(0.0), np.float32(1.0))
    fresnel = np.float32(0.02) + np.float32(0.98) * ((np.float32(1.0) - ndotv) ** 5)
    fresnel = np.clip(fresnel * np.float32(1.18), np.float32(0.04), np.float32(0.88))

    # Deep-to-shallow water body color (Mars declared basin gets dusty amber-teal tint)
    if planet == "mars":
        deep_col = np.array([22.0, 50.0, 74.0], dtype=np.float32)
        shallow_col = np.array([58.0, 126.0, 148.0], dtype=np.float32)
        sky_refl_col = np.array(
            [0.45 * sky_top[0] + 0.55 * sky_bot[0] + 24.0,
             0.45 * sky_top[1] + 0.55 * sky_bot[1] + 18.0,
             0.45 * sky_top[2] + 0.55 * sky_bot[2] + 16.0],
            dtype=np.float32,
        )
        sun_col = np.array([255.0, 224.0, 186.0], dtype=np.float32)
    else:
        deep_col = np.array([9.0, 38.0, 76.0], dtype=np.float32)
        shallow_col = np.array([22.0, 114.0, 148.0], dtype=np.float32)
        sky_refl_col = np.array(
            [0.35 * sky_top[0] + 0.65 * sky_bot[0] + 34.0,
             0.35 * sky_top[1] + 0.65 * sky_bot[1] + 48.0,
             0.35 * sky_top[2] + 0.65 * sky_bot[2] + 64.0],
            dtype=np.float32,
        )
        sun_col = np.array([255.0, 248.0, 224.0], dtype=np.float32)

    # Subsurface scattering teal glow on wave crests + shallow-to-deep distance shift
    shallow_w = np.clip(
        np.exp(-t_clamped / np.float32(9.0)) * np.float32(0.68) + np.clip(crest * np.float32(1.8), np.float32(0.0), np.float32(0.45)),
        np.float32(0.0),
        np.float32(1.0),
    )
    water_body = deep_col[None, None, :] * (np.float32(1.0) - shallow_w[:, :, None]) + shallow_col[None, None, :] * shallow_w[:, :, None]

    # Solar directional diffuse + crisp sparkling sun glints
    if sun_dir is None:
        sdir = np.array([0.46, -0.58, 0.67], dtype=np.float32)
    else:
        sdir = np.asarray(sun_dir, dtype=np.float32)
    sdir = sdir / np.float32(max(1e-6, float(np.linalg.norm(sdir))))

    ndotl = np.clip(nx * sdir[0] + ny * sdir[1] + nz * sdir[2], np.float32(0.0), np.float32(1.0))
    # Half-vector Blinn-Phong specular: tight glint + broader sheen
    hx = sdir[0] + vx
    hy = sdir[1] + vy
    hz = sdir[2] + vz
    inv_h = np.float32(1.0) / np.sqrt(hx * hx + hy * hy + hz * hz + np.float32(1e-8))
    ndoth = np.clip((nx * hx + ny * hy + nz * hz) * inv_h, np.float32(0.0), np.float32(1.0))
    spec_glint = (ndoth ** 96) * np.float32(1.45) + (ndoth ** 18) * np.float32(0.24)
    # Subtle crest shimmer modulation
    shimmer = np.float32(0.75) + np.float32(0.25) * np.sin(wx * np.float32(13.0) + wy * np.float32(9.0) - t_f * np.float32(7.0))
    spec_rgb = sun_col[None, None, :] * (spec_glint * shimmer * wave_atten)[:, :, None]

    # Combine refracted water body + Fresnel sky reflection + solar glints
    lit_water = (
        water_body * (np.float32(0.68) + np.float32(0.42) * ndotl[:, :, None]) * (np.float32(1.0) - fresnel[:, :, None])
        + sky_refl_col[None, None, :] * fresnel[:, :, None]
        + spec_rgb
    )

    # Whitecap wave crest foam + dynamic Kelvin vessel wake foam
    whitecap = np.clip((crest - np.float32(0.185)) * np.float32(5.2), np.float32(0.0), np.float32(0.55)) * wave_atten
    total_foam = np.clip(np.maximum(foam_mask, whitecap), np.float32(0.0), np.float32(0.95))
    foam_col = np.array([234.0, 245.0, 252.0], dtype=np.float32) if planet != "mars" else np.array([236.0, 228.0, 218.0], dtype=np.float32)
    lit_water = lit_water * (np.float32(1.0) - total_foam[:, :, None]) + foam_col[None, None, :] * total_foam[:, :, None]

    # Atmospheric horizon distance fog
    fog_alpha = np.float32(1.0) - np.exp(-t_clamped / np.float32(max(2.0, fog_distance_m)))
    fog_alpha = np.clip(fog_alpha, np.float32(0.0), np.float32(0.94))[:, :, None]
    fog_arr = np.array(sky_bot, dtype=np.float32)[None, None, :]
    blended = lit_water * (np.float32(1.0) - fog_alpha) + fog_arr * fog_alpha

    # Preserve existing sky pixels above horizon
    y_full = min(h - 1, sy_start * 2)
    nh_full = h - y_full
    existing = np.asarray(
        panel.crop((0, y_full, w, h)).resize((sw, len(ys_sub)), Image.Resampling.BILINEAR),
        dtype=np.float32,
    )
    out_small = np.where(valid[:, :, None], blended, existing)
    water_img = Image.fromarray(np.clip(out_small, 0.0, 255.0).astype(np.uint8), mode="RGB").resize(
        (w, nh_full), Image.Resampling.BILINEAR
    )
    panel.paste(water_img, (0, y_full))

    # Crisp spray droplets around each vessel bow for foreground tactile sparkle
    if vessels:
        draw = ImageDraw.Draw(panel)
        for vi, vsl in enumerate(vessels):
            if abs(vsl.speed_m_s) < 0.04:
                continue
            fx = float(vsl.forward[0])
            fy = float(vsl.forward[1])
            fn = math.hypot(fx, fy) or 1.0
            fx, fy = fx / fn, fy / fn
            rx_v, ry_v = -fy, fx
            bow_base = vsl.position + np.array([fx * vsl.hull_length_m * 0.45, fy * vsl.hull_length_m * 0.45, 0.0], dtype=np.float64)
            bow_base[2] = water_z + 0.02
            for k in range(14):
                age = ((sim_time_s * 2.8 + _hash_u01(vi * 97 + k * 31)) % 1.0)
                side = 1.0 if (k % 2 == 0) else -1.0
                lat_sp = side * (0.08 + 0.32 * age) * max(0.3, vsl.hull_beam_m)
                aft_sp = -0.35 * age * max(0.3, vsl.hull_length_m)
                up_sp = (0.28 * age - 0.34 * age * age) * max(0.3, vsl.hull_length_m)
                pt = bow_base + np.array(
                    [fx * aft_sp + rx_v * lat_sp, fy * aft_sp + ry_v * lat_sp, max(0.0, up_sp)],
                    dtype=np.float64,
                )
                sx, sy, zc = _project_pt(pt, cam_pos, right, up, fwd, w, h, focal)
                if zc > 0.15 and 0 <= sx < w and 0 <= sy < h:
                    rad = max(1.0, (1.0 - age) * 2.4)
                    c_b = int(218 + 34 * (1.0 - age))
                    draw.ellipse([sx - rad, sy - rad, sx + rad, sy + rad], fill=(c_b - 12, c_b, 255))

    return True


# ---------------------------------------------------------------------------
# 2. Rocket Flame Plume, Mach Shock Diamonds & Smoke Trail Renderer
# ---------------------------------------------------------------------------


def _alpha_add_rgba_layer(panel: Image.Image, fx_rgba: Image.Image, *, additive: bool = True) -> None:
    """Composite an RGBA FX layer onto RGB `panel` using either additive or alpha blend."""
    base = np.asarray(panel, dtype=np.float32)
    over = np.asarray(fx_rgba, dtype=np.float32)
    alpha = over[:, :, 3:4] / np.float32(255.0)
    if additive:
        # Screen/additive hybrid: bright core saturates cleanly without harsh clipping bands
        added = base * (np.float32(1.0) - alpha * np.float32(0.35)) + over[:, :, :3] * alpha * np.float32(1.22)
    else:
        added = base * (np.float32(1.0) - alpha) + over[:, :, :3] * alpha
    panel.paste(Image.fromarray(np.clip(added, 0.0, 255.0).astype(np.uint8), mode="RGB"))


def render_rocket_plume(
    panel: Image.Image,
    *,
    nozzle_pos: np.ndarray,
    exhaust_dir: np.ndarray,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    focal: float,
    sim_time_s: float,
    plume_length_m: float,
    plume_radius_m: float,
    intensity: float = 1.0,
    altitude_m: float = 0.0,
    vacuum_expansion: float = 0.0,
    ground_z: float | None = 0.0,
    include_smoke: bool = True,
    seed: int = 101,
) -> bool:
    """Render layered volumetric rocket flame cone, Mach diamonds, ground glow & smoke trail."""
    if intensity <= 1e-3 or plume_length_m <= 1e-5:
        return False

    w, h = panel.size
    en = float(np.linalg.norm(exhaust_dir))
    if en < 1e-9:
        return False
    edir = exhaust_dir / en

    nx_s, ny_s, nz_c = _project_pt(nozzle_pos, cam_pos, right, up, fwd, w, h, focal)
    if nz_c <= 0.05:
        return False

    # Project nozzle + plume tip to get exact screen-space axis and scale
    tip_world = nozzle_pos + edir * plume_length_m
    tx_s, ty_s, tz_c = _project_pt(tip_world, cam_pos, right, up, fwd, w, h, focal)
    if tz_c <= 0.05:
        return False

    dx = tx_s - nx_s
    dy = ty_s - ny_s
    len_px = math.hypot(dx, dy)
    if len_px < 2.0:
        # Handle near head-on view gracefully
        len_px = max(8.0, (plume_length_m / max(0.2, nz_c)) * focal * 0.45)
        ux, uy = 0.0, 1.0
    else:
        ux, uy = dx / len_px, dy / len_px
    px, py = -uy, ux

    # High-frequency deterministic turbulence flicker
    flicker = 0.90 + 0.14 * math.sin(sim_time_s * 47.0 + seed * 0.7) + 0.08 * math.cos(sim_time_s * 73.0 + seed * 1.3)
    len_px *= flicker * max(0.35, min(1.5, intensity))

    # Vacuum plume expansion at high altitude (bell widens and softens in thin air)
    vac = max(0.0, min(1.0, vacuum_expansion if vacuum_expansion > 0.0 else (altitude_m / 65_000.0)))
    base_rad_px = max(2.5, (plume_radius_m / max(0.2, nz_c)) * focal) * (1.0 + 1.35 * vac)
    base_rad_px = min(base_rad_px, min(w, h) * 0.16)
    len_px = min(len_px, min(w, h) * 0.62)

    # 1. Translucent drifting exhaust smoke trail (drawn first, behind flame)
    if include_smoke and vac < 0.75:
        smoke_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        sdraw = ImageDraw.Draw(smoke_layer)
        smoke_alpha_scale = (1.0 - vac) * min(1.0, intensity)
        n_puffs = 12
        for k in range(n_puffs):
            frac = (k + ((sim_time_s * 4.5 + _hash_u01(seed + k * 19)) % 1.0)) / float(n_puffs)
            dist_px = len_px * (0.42 + 1.45 * frac)
            sway = (math.sin(sim_time_s * 3.8 + k * 1.7 + seed) * 0.38 + (_hash_u01(seed * 7 + k) - 0.5) * 0.45) * base_rad_px * (1.0 + 2.2 * frac)
            cx_p = nx_s + ux * dist_px + px * sway
            cy_p = ny_s + uy * dist_px + py * sway
            rad_p = base_rad_px * (0.75 + 2.4 * frac)
            alpha_p = int(max(0.0, min(130.0, (1.0 - frac) ** 1.35 * 112.0 * smoke_alpha_scale)))
            if alpha_p > 3 and -rad_p < cx_p < w + rad_p and -rad_p < cy_p < h + rad_p:
                warm = max(0.0, 1.0 - frac * 2.2)
                r_c = int(172 + 52 * warm)
                g_c = int(168 + 24 * warm)
                b_c = int(166 - 18 * warm)
                sdraw.ellipse([cx_p - rad_p, cy_p - rad_p, cx_p + rad_p, cy_p + rad_p], fill=(r_c, g_c, b_c, alpha_p))
        _alpha_add_rgba_layer(panel, smoke_layer, additive=False)

    # 2. Additive glowing flame cone, Mach diamonds, and optional ground bounce light
    flame_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    fdraw = ImageDraw.Draw(flame_layer)

    # Ground bounce illumination when close to ground/launch pad
    if ground_z is not None:
        h_above = float(nozzle_pos[2]) - float(ground_z)
        if -0.2 <= h_above <= plume_length_m * 3.5:
            prox = max(0.0, 1.0 - max(0.0, h_above) / max(0.25, plume_length_m * 3.5))
            g_pt = np.array([nozzle_pos[0], nozzle_pos[1], ground_z], dtype=np.float64)
            gx_s, gy_s, gz_c = _project_pt(g_pt, cam_pos, right, up, fwd, w, h, focal)
            if gz_c > 0.1:
                g_rad = max(10.0, base_rad_px * (4.2 + 2.5 * prox))
                for ring_i, (r_mul, a_mul, col) in enumerate(
                    (
                        (1.0, 0.24, (255, 118, 36)),
                        (0.62, 0.36, (255, 184, 72)),
                        (0.32, 0.45, (255, 240, 192)),
                    )
                ):
                    rx_g = g_rad * r_mul
                    ry_g = rx_g * 0.44
                    al = int(255 * a_mul * prox * min(1.0, intensity))
                    if al > 2:
                        fdraw.ellipse([gx_s - rx_g, gy_s - ry_g, gx_s + rx_g, gy_s + ry_g], fill=(col[0], col[1], col[2], al))

    def _draw_plume_envelope(length_mul: float, width_mul: float, color_rgba: tuple[int, int, int, int]) -> None:
        n_seg = 12
        left_pts: list[tuple[float, float]] = []
        right_pts: list[tuple[float, float]] = []
        cur_len = len_px * length_mul
        cur_w = base_rad_px * width_mul
        for i in range(n_seg + 1):
            s = i / float(n_seg)
            # Bell-shaped plume profile: expands just below nozzle, then tapers to a luminous tip
            if vac > 0.3:
                w_profile = (0.72 + 1.45 * math.sin(s * math.pi * 0.72)) * (1.0 - 0.62 * (s ** 1.4))
            else:
                w_profile = (0.78 + 0.55 * math.sin(s * math.pi * 0.85)) * (1.0 - 0.88 * (s ** 1.25))
            w_profile *= 1.0 + 0.08 * math.sin(s * 16.0 - sim_time_s * 34.0 + seed)
            half_w = max(0.6, cur_w * w_profile)
            bx = nx_s + ux * (cur_len * s)
            by = ny_s + uy * (cur_len * s)
            left_pts.append((bx + px * half_w, by + py * half_w))
            right_pts.append((bx - px * half_w, by - py * half_w))
        poly = left_pts + list(reversed(right_pts))
        fdraw.polygon(poly, fill=color_rgba)

    # Outer soft atmospheric bloom halo (orange-red -> magenta-violet hint in vacuum)
    outer_col = (242, 92, 34, int(78 * min(1.0, intensity))) if vac < 0.5 else (238, 118, 96, int(72 * min(1.0, intensity)))
    _draw_plume_envelope(1.18, 1.95, outer_col)
    # Mid orange-red plume body
    _draw_plume_envelope(1.00, 1.28, (255, 134, 42, int(148 * min(1.0, intensity))))
    # Bright amber-gold inner flame
    _draw_plume_envelope(0.76, 0.82, (255, 204, 88, int(196 * min(1.0, intensity))))
    # 3000K white-hot core right out of the nozzle throat
    _draw_plume_envelope(0.46, 0.46, (255, 250, 228, int(235 * min(1.0, intensity))))

    # Animated standing Mach shock diamonds along centerline
    if vac < 0.72 and len_px >= 10.0:
        n_diamonds = 4 if len_px >= 28.0 else 3
        for d in range(n_diamonds):
            frac = 0.14 + 0.18 * d + 0.014 * math.sin(sim_time_s * 38.0 + d * 1.9 + seed)
            if frac >= 0.82:
                continue
            dcx = nx_s + ux * (len_px * frac)
            dcy = ny_s + uy * (len_px * frac)
            d_len = max(2.2, len_px * (0.072 - 0.008 * d))
            d_wid = max(1.4, base_rad_px * (0.44 - 0.06 * d))
            alpha_d = int(max(60, min(245, (230 - d * 36) * (1.0 - vac) * min(1.0, intensity))))
            diamond = [
                (dcx - ux * d_len, dcy - uy * d_len),
                (dcx + px * d_wid, dcy + py * d_wid),
                (dcx + ux * d_len, dcy + uy * d_len),
                (dcx - px * d_wid, dcy - py * d_wid),
            ]
            fdraw.polygon(diamond, fill=(255, 252, 232, alpha_d))

    # Nozzle exit hot glow disc
    nr = max(2.5, base_rad_px * 0.92)
    fdraw.ellipse([nx_s - nr, ny_s - nr, nx_s + nr, ny_s + nr], fill=(255, 246, 206, int(210 * min(1.0, intensity))))

    _alpha_add_rgba_layer(panel, flame_layer, additive=True)
    return True


# ---------------------------------------------------------------------------
# 3. Two-Phase Water-Rocket Jet & Mist Spray Renderer
# ---------------------------------------------------------------------------


def render_water_jet(
    panel: Image.Image,
    *,
    nozzle_pos: np.ndarray,
    exhaust_dir: np.ndarray,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    focal: float,
    sim_time_s: float,
    phase: str,
    jet_length_m: float,
    jet_radius_m: float,
    intensity: float = 1.0,
    ground_z: float | None = 0.0,
    seed: int = 303,
) -> bool:
    """Render two-phase water-rocket jet: foaming water column + droplets, or air blow-down mist."""
    if intensity <= 1e-3 or jet_length_m <= 1e-5:
        return False

    low_phase = phase.lower()
    is_water_phase = ("water" in low_phase) or ("liquid" in low_phase) or ("launch_tube" in low_phase)
    is_air_phase = ("air" in low_phase) or ("blow" in low_phase) or ("gas" in low_phase)
    if not (is_water_phase or is_air_phase):
        return False

    w, h = panel.size
    en = float(np.linalg.norm(exhaust_dir))
    if en < 1e-9:
        return False
    edir = exhaust_dir / en

    nx_s, ny_s, nz_c = _project_pt(nozzle_pos, cam_pos, right, up, fwd, w, h, focal)
    if nz_c <= 0.05:
        return False

    tip_world = nozzle_pos + edir * jet_length_m
    tx_s, ty_s, tz_c = _project_pt(tip_world, cam_pos, right, up, fwd, w, h, focal)
    if tz_c <= 0.05:
        return False

    dx = tx_s - nx_s
    dy = ty_s - ny_s
    len_px = math.hypot(dx, dy)
    if len_px < 2.0:
        len_px = max(10.0, (jet_length_m / max(0.2, nz_c)) * focal * 0.45)
        ux, uy = 0.0, 1.0
    else:
        ux, uy = dx / len_px, dy / len_px
    px, py = -uy, ux

    base_rad_px = max(2.2, (jet_radius_m / max(0.2, nz_c)) * focal)
    base_rad_px = min(base_rad_px, min(w, h) * 0.14)
    len_px = min(len_px, min(w, h) * 0.65)

    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)

    if is_water_phase:
        # Outer frothy cyan-white spray sheath
        n_seg = 12
        for w_mul, l_mul, col in (
            (2.2, 1.15, (148, 224, 250, int(115 * min(1.0, intensity)))),
            (1.25, 1.00, (206, 244, 255, int(185 * min(1.0, intensity)))),
            (0.62, 0.85, (246, 253, 255, int(238 * min(1.0, intensity)))),
        ):
            left_pts: list[tuple[float, float]] = []
            right_pts: list[tuple[float, float]] = []
            for i in range(n_seg + 1):
                s = i / float(n_seg)
                spread = (0.7 + 1.8 * (s ** 0.85)) * (1.0 - 0.25 * (s ** 2))
                wobble = 1.0 + 0.12 * math.sin(s * 22.0 - sim_time_s * 42.0 + seed)
                hw = max(0.8, base_rad_px * w_mul * spread * wobble)
                bx = nx_s + ux * (len_px * l_mul * s)
                by = ny_s + uy * (len_px * l_mul * s)
                left_pts.append((bx + px * hw, by + py * hw))
                right_pts.append((bx - px * hw, by - py * hw))
            draw.polygon(left_pts + list(reversed(right_pts)), fill=col)

        # Radial foaming droplet spray particles along jet column
        n_drops = 34
        for k in range(n_drops):
            u_age = (sim_time_s * 6.5 + _hash_u01(seed + k * 37)) % 1.0
            side_r = (_hash_u01(seed + k * 71) - 0.5) * 2.0
            dist_p = len_px * (0.08 + 1.25 * u_age)
            lat_p = side_r * base_rad_px * (1.2 + 4.8 * u_age)
            cx_d = nx_s + ux * dist_p + px * lat_p
            cy_d = ny_s + uy * dist_p + py * lat_p
            rad_d = max(1.0, (1.0 - u_age * 0.6) * max(1.8, base_rad_px * 0.48))
            al_d = int(max(30, min(230, (1.0 - u_age) * 235 * min(1.0, intensity))))
            if -rad_d < cx_d < w + rad_d and -rad_d < cy_d < h + rad_d:
                draw.ellipse([cx_d - rad_d, cy_d - rad_d, cx_d + rad_d, cy_d + rad_d], fill=(224, 248, 255, al_d))

        # Ground splash ring when jet strikes launch pad / ground
        if ground_z is not None:
            h_above = float(nozzle_pos[2]) - float(ground_z)
            if -0.1 <= h_above <= jet_length_m * 1.8:
                prox = max(0.0, 1.0 - max(0.0, h_above) / max(0.3, jet_length_m * 1.8))
                g_pt = np.array([nozzle_pos[0], nozzle_pos[1], ground_z], dtype=np.float64)
                gx_s, gy_s, gz_c = _project_pt(g_pt, cam_pos, right, up, fwd, w, h, focal)
                if gz_c > 0.1:
                    rx_s = max(12.0, base_rad_px * (4.5 + 3.0 * prox))
                    ry_s = rx_s * 0.36
                    draw.ellipse(
                        [gx_s - rx_s, gy_s - ry_s, gx_s + rx_s, gy_s + ry_s],
                        fill=(206, 242, 255, int(130 * prox)),
                    )
    else:
        # Adiabatic air blow-down: expanding translucent white-blue vapor mist puffs
        n_mist = 18
        for k in range(n_mist):
            u_age = (sim_time_s * 5.0 + _hash_u01(seed + 500 + k * 29)) % 1.0
            side_r = (_hash_u01(seed + 500 + k * 53) - 0.5) * 2.0
            dist_p = len_px * (0.06 + 1.35 * u_age)
            lat_p = side_r * base_rad_px * (0.8 + 4.4 * u_age)
            cx_m = nx_s + ux * dist_p + px * lat_p
            cy_m = ny_s + uy * dist_p + py * lat_p
            rad_m = max(2.5, base_rad_px * (0.85 + 3.2 * u_age))
            al_m = int(max(12, min(150, (1.0 - u_age) ** 1.2 * 145 * min(1.0, intensity))))
            if -rad_m < cx_m < w + rad_m and -rad_m < cy_m < h + rad_m:
                draw.ellipse([cx_m - rad_m, cy_m - rad_m, cx_m + rad_m, cy_m + rad_m], fill=(228, 240, 250, al_m))

    _alpha_add_rgba_layer(panel, layer, additive=False)
    return True


# ---------------------------------------------------------------------------
# 4. Collision Impact Sparks, Flash & Debris / Splash Renderer
# ---------------------------------------------------------------------------


def render_impact_sparks(
    panel: Image.Image,
    *,
    impact_pos: np.ndarray,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    focal: float,
    age_s: float,
    duration_s: float = 0.75,
    mode: str = "ground",  # "ground" (sparks + dust) | "naval" (sparks + water splash)
    scale_m: float = 0.55,
    seed: int = 707,
) -> bool:
    """Render deterministic incandescent ballistic sparks, impact flash & dust/water plume."""
    if age_s < 0.0 or age_s > duration_s:
        return False

    w, h = panel.size
    ix_s, iy_s, iz_c = _project_pt(impact_pos, cam_pos, right, up, fwd, w, h, focal)
    if iz_c <= 0.1:
        return False

    norm_age = age_s / max(1e-6, duration_s)
    fade = max(0.0, 1.0 - norm_age)

    # 1. Expanding translucent dust puff (ground) or water spray plume (naval)
    plume_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    pdraw = ImageDraw.Draw(plume_layer)
    n_puffs = 12
    for k in range(n_puffs):
        ang = _hash_u01(seed + k * 13) * 2.0 * math.pi
        elev = 0.25 + 0.75 * _hash_u01(seed + k * 29)
        spd = scale_m * (0.65 + 1.35 * _hash_u01(seed + k * 47))
        pt = impact_pos + np.array(
            [
                math.cos(ang) * spd * age_s * 1.4,
                math.sin(ang) * spd * age_s * 1.4,
                max(0.0, elev * spd * age_s * 1.8 - 1.2 * age_s * age_s * scale_m),
            ],
            dtype=np.float64,
        )
        sx, sy, zc = _project_pt(pt, cam_pos, right, up, fwd, w, h, focal)
        if zc > 0.1:
            rad = max(3.0, (scale_m * (0.14 + 0.34 * norm_age) / max(0.2, zc)) * focal)
            al = int(max(0.0, min(145.0, (fade ** 1.15) * 135.0)))
            if mode == "naval":
                col = (214, 244, 255, al)
            else:
                col = (188, 174, 154, al)
            pdraw.ellipse([sx - rad, sy - rad, sx + rad, sy + rad], fill=col)
    _alpha_add_rgba_layer(panel, plume_layer, additive=False)

    # 2. Additive momentary impact flash + incandescent ballistic spark streaks
    spark_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    sdraw = ImageDraw.Draw(spark_layer)

    # Initial hot flash burst during first 25% of impact window
    if norm_age < 0.32:
        flash_k = (1.0 - norm_age / 0.32) ** 1.5
        f_rad = max(8.0, (scale_m * (0.35 + 0.45 * (1.0 - flash_k)) / max(0.2, iz_c)) * focal)
        sdraw.ellipse([ix_s - f_rad, iy_s - f_rad, ix_s + f_rad, iy_s + f_rad], fill=(255, 168, 56, int(175 * flash_k)))
        c_rad = f_rad * 0.48
        sdraw.ellipse([ix_s - c_rad, iy_s - c_rad, ix_s + c_rad, iy_s + c_rad], fill=(255, 252, 230, int(245 * flash_k)))

    # Ballistic spark streaks (white-hot -> bright yellow -> orange-red cooling)
    n_sparks = 28
    # Visual ballistic drop rate (screen/scene artistic arc, not a planetary gravity constant)
    drop_accel = 2.4 * scale_m
    dt_streak = 0.045
    for k in range(n_sparks):
        az = _hash_u01(seed + 100 + k * 17) * 2.0 * math.pi
        el = 0.18 + 0.88 * _hash_u01(seed + 100 + k * 41)
        spd = scale_m * (1.8 + 3.6 * _hash_u01(seed + 100 + k * 67))
        vx = math.cos(az) * math.cos(el) * spd
        vy = math.sin(az) * math.cos(el) * spd
        vz = math.sin(el) * spd

        t_head = age_s
        t_tail = max(0.0, age_s - dt_streak)

        p_head = impact_pos + np.array(
            [vx * t_head, vy * t_head, max(-0.08, vz * t_head - 0.5 * drop_accel * t_head * t_head)],
            dtype=np.float64,
        )
        p_tail = impact_pos + np.array(
            [vx * t_tail, vy * t_tail, max(-0.08, vz * t_tail - 0.5 * drop_accel * t_tail * t_tail)],
            dtype=np.float64,
        )
        hx_s, hy_s, hz_c = _project_pt(p_head, cam_pos, right, up, fwd, w, h, focal)
        tx_s, ty_s, tz_c = _project_pt(p_tail, cam_pos, right, up, fwd, w, h, focal)
        if hz_c > 0.1 and tz_c > 0.1:
            heat = max(0.0, 1.0 - norm_age * (0.75 + 0.5 * _hash_u01(seed + 300 + k)))
            r_c = 255
            g_c = int(105 + 148 * heat)
            b_c = int(24 + 210 * (heat * heat))
            al_s = int(max(40, min(255, fade * 255)))
            sdraw.line([(tx_s, ty_s), (hx_s, hy_s)], fill=(r_c, g_c, b_c, al_s), width=2 if heat > 0.45 else 1)
            if heat > 0.55:
                sdraw.ellipse([hx_s - 1.5, hy_s - 1.5, hx_s + 1.5, hy_s + 1.5], fill=(255, 254, 238, al_s))

    _alpha_add_rgba_layer(panel, spark_layer, additive=True)
    return True
