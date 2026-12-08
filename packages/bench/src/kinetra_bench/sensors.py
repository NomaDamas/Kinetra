"""Virtual physical sensor frame generator with configurable noise, blur/quantization, frame drop, and delay.

Produces multimodal synthetic observations (vision bounding boxes & quantized depth, range/bearing, and IMU)
from `DefenseEpisode` state without leaking ground-truth target states when sensors are degraded or delayed.
"""

from __future__ import annotations

import math
from collections import deque
from typing import Literal

import numpy as np
from kinetra_judge.mc import derive_seed
from pydantic import BaseModel, ConfigDict, Field

from .scenarios import DefenseEpisode, ScenarioSensorDefaults, TargetState, Vec3


class SensorConfig(BaseModel):
    """Configurable degradation parameters for the virtual physical sensor suite."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    vision_pos_noise_m: float = Field(default=0.15, ge=0.0)
    vision_blur_sigma_px: float = Field(default=0.0, ge=0.0)
    depth_quantization_m: float = Field(default=0.05, ge=0.0)
    range_noise_m: float = Field(default=0.20, ge=0.0)
    bearing_noise_rad: float = Field(default=0.004, ge=0.0)
    imu_accel_noise_mps2: float = Field(default=0.08, ge=0.0)
    frame_drop_prob: float = Field(default=0.0, ge=0.0, le=1.0)
    sensor_delay_s: float = Field(default=0.0, ge=0.0)
    vision_fov_half_rad: float = Field(default=math.pi, gt=0.0, le=math.pi)
    max_detection_range_m: float = Field(default=250.0, gt=0.0)
    image_width_px: int = Field(default=640, ge=32)
    image_height_px: int = Field(default=480, ge=32)

    @classmethod
    def from_scenario_defaults(cls, defaults: ScenarioSensorDefaults) -> "SensorConfig":
        return cls(
            vision_pos_noise_m=defaults.vision_pos_noise_m,
            vision_blur_sigma_px=defaults.vision_blur_sigma_px,
            depth_quantization_m=defaults.depth_quantization_m,
            range_noise_m=defaults.range_noise_m,
            bearing_noise_rad=defaults.bearing_noise_rad,
            imu_accel_noise_mps2=defaults.imu_accel_noise_mps2,
            frame_drop_prob=defaults.frame_drop_prob,
            sensor_delay_s=defaults.sensor_delay_s,
        )

    @classmethod
    def ideal(cls) -> "SensorConfig":
        """Noise-free, zero-drop, zero-delay baseline for Degradation Delta comparison."""
        return cls(
            vision_pos_noise_m=0.0,
            vision_blur_sigma_px=0.0,
            depth_quantization_m=0.0,
            range_noise_m=0.0,
            bearing_noise_rad=0.0,
            imu_accel_noise_mps2=0.0,
            frame_drop_prob=0.0,
            sensor_delay_s=0.0,
        )


class VisionDetection(BaseModel):
    """Virtual camera bounding box + quantized depth estimate for one observed target."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    track_id: str
    bbox_px: tuple[float, float, float, float]
    """(x_min, y_min, x_max, y_max) in pixel coordinates."""
    depth_m: float = Field(ge=0.0)
    estimated_position: Vec3
    confidence: float = Field(ge=0.0, le=1.0)
    blur_sigma_px: float = Field(ge=0.0)


class RangeBearingReading(BaseModel):
    """Virtual range/azimuth/elevation radar-like kinematic reading."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    track_id: str
    range_m: float = Field(ge=0.0)
    azimuth_rad: float
    elevation_rad: float
    closing_speed_mps: float
    estimated_position: Vec3


class ImuReading(BaseModel):
    """Virtual defender onboard IMU reading."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    position_m: Vec3
    velocity_mps: Vec3
    accel_mps2: Vec3
    energy_remaining_j: float


class SensorFrame(BaseModel):
    """One multimodal observation packet delivered to the agent or HIL board."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    tick: int = Field(ge=0)
    sim_time_s: float = Field(ge=0.0)
    source_tick: int = Field(ge=0)
    dropped: bool = False
    vision: tuple[VisionDetection, ...] = ()
    range_bearing: tuple[RangeBearingReading, ...] = ()
    imu: ImuReading
    protected_zone_center: Vec3
    protected_zone_radius_m: float
    badge: Literal["sim"] = "sim"


def _quantize(value: float, step: float) -> float:
    if step <= 0.0:
        return value
    return round(value / step) * step


class SensorSuite:
    """Stateful deterministic sensor stream simulator with ring-buffer delay and frame drops."""

    def __init__(self, config: SensorConfig, *, timestep_s: float, seed: int, trial_index: int = 0) -> None:
        self.config = config
        self.timestep_s = timestep_s
        self.delay_ticks = int(round(config.sensor_delay_s / timestep_s)) if timestep_s > 0 else 0
        self._rng = np.random.default_rng(derive_seed(seed, "defense_sensors", trial_index))
        self._queue: deque[SensorFrame] = deque()
        self.frames_generated = 0
        self.frames_dropped = 0

    def _build_raw_frame(self, episode: DefenseEpisode) -> SensorFrame:
        cfg = self.config
        dpos = episode.defender.position
        dvel = episode.defender.velocity
        dacc = episode.defender.acceleration

        imu_noise = self._rng.normal(0.0, cfg.imu_accel_noise_mps2, size=3) if cfg.imu_accel_noise_mps2 > 0 else np.zeros(3)
        imu = ImuReading(
            position_m=dpos,
            velocity_mps=dvel,
            accel_mps2=(
                float(dacc[0] + imu_noise[0]),
                float(dacc[1] + imu_noise[1]),
                float(dacc[2] + imu_noise[2]),
            ),
            energy_remaining_j=episode.defender.energy_remaining_j,
        )

        vision_list: list[VisionDetection] = []
        rb_list: list[RangeBearingReading] = []

        for tgt in episode.active_targets():
            self._append_target_measurements(tgt, dpos, dvel, vision_list, rb_list)

        return SensorFrame(
            tick=episode.tick,
            sim_time_s=episode.sim_time_s,
            source_tick=episode.tick,
            dropped=False,
            vision=tuple(vision_list),
            range_bearing=tuple(rb_list),
            imu=imu,
            protected_zone_center=episode.scenario.protected_zone.center,
            protected_zone_radius_m=episode.scenario.protected_zone.radius_m,
        )

    def _append_target_measurements(
        self,
        tgt: TargetState,
        dpos: Vec3,
        dvel: Vec3,
        vision_out: list[VisionDetection],
        rb_out: list[RangeBearingReading],
    ) -> None:
        cfg = self.config
        rx = tgt.position[0] - dpos[0]
        ry = tgt.position[1] - dpos[1]
        rz = tgt.position[2] - dpos[2]
        true_range = math.sqrt(rx * rx + ry * ry + rz * rz)
        if true_range > cfg.max_detection_range_m:
            return

        # True spherical coordinates
        true_az = math.atan2(ry, rx)
        horiz = math.sqrt(rx * rx + ry * ry)
        true_el = math.atan2(rz, max(horiz, 1e-9))

        # Vision reading: position noise + blur-amplified uncertainty + depth quantization
        effective_pos_sigma = cfg.vision_pos_noise_m * (1.0 + 0.35 * cfg.vision_blur_sigma_px)
        v_noise = self._rng.normal(0.0, effective_pos_sigma, size=3) if effective_pos_sigma > 0 else np.zeros(3)
        q_depth = max(0.1, _quantize(true_range + float(v_noise[0]), cfg.depth_quantization_m))

        # Project into synthetic image coordinates (simple equirectangular projection around az/el)
        u_center = (0.5 + true_az / (2.0 * math.pi)) * cfg.image_width_px + float(
            self._rng.normal(0.0, max(0.1, cfg.vision_blur_sigma_px))
        )
        v_center = (0.5 - true_el / math.pi) * cfg.image_height_px + float(
            self._rng.normal(0.0, max(0.1, cfg.vision_blur_sigma_px))
        )
        half_px = max(2.0, min(60.0, 120.0 / max(q_depth, 2.0) + 1.5 * cfg.vision_blur_sigma_px))
        bbox = (
            max(0.0, u_center - half_px),
            max(0.0, v_center - half_px),
            min(float(cfg.image_width_px), u_center + half_px),
            min(float(cfg.image_height_px), v_center + half_px),
        )
        # Reconstruct world estimate from noisy/quantized depth + noisy angles
        scale = q_depth / max(true_range, 1e-6)
        est_v_pos = (
            dpos[0] + rx * scale + float(v_noise[0]),
            dpos[1] + ry * scale + float(v_noise[1]),
            dpos[2] + rz * scale + float(v_noise[2]),
        )
        conf = max(0.05, min(1.0, math.exp(-0.12 * cfg.vision_blur_sigma_px - 0.004 * true_range)))
        vision_out.append(
            VisionDetection(
                track_id=tgt.target_id,
                bbox_px=bbox,
                depth_m=q_depth,
                estimated_position=est_v_pos,
                confidence=round(conf, 4),
                blur_sigma_px=cfg.vision_blur_sigma_px,
            )
        )

        # Range/bearing reading
        meas_range = max(0.05, true_range + (float(self._rng.normal(0.0, cfg.range_noise_m)) if cfg.range_noise_m > 0 else 0.0))
        meas_az = true_az + (float(self._rng.normal(0.0, cfg.bearing_noise_rad)) if cfg.bearing_noise_rad > 0 else 0.0)
        meas_el = true_el + (float(self._rng.normal(0.0, cfg.bearing_noise_rad)) if cfg.bearing_noise_rad > 0 else 0.0)

        rel_vx = tgt.velocity[0] - dvel[0]
        rel_vy = tgt.velocity[1] - dvel[1]
        rel_vz = tgt.velocity[2] - dvel[2]
        closing = -(rx * rel_vx + ry * rel_vy + rz * rel_vz) / max(true_range, 1e-6)

        cos_el = math.cos(meas_el)
        est_rb_pos = (
            dpos[0] + meas_range * cos_el * math.cos(meas_az),
            dpos[1] + meas_range * cos_el * math.sin(meas_az),
            dpos[2] + meas_range * math.sin(meas_el),
        )
        rb_out.append(
            RangeBearingReading(
                track_id=tgt.target_id,
                range_m=meas_range,
                azimuth_rad=meas_az,
                elevation_rad=meas_el,
                closing_speed_mps=closing,
                estimated_position=est_rb_pos,
            )
        )

    def observe(self, episode: DefenseEpisode) -> SensorFrame:
        """Sample sensor frame for current episode tick, applying delay buffer and stochastic frame drops."""
        self.frames_generated += 1
        raw = self._build_raw_frame(episode)
        self._queue.append(raw)

        if len(self._queue) > self.delay_ticks + 1:
            self._queue.popleft()

        # Delayed frame if pipeline has filled, otherwise oldest frame with dropped detections during warmup
        if len(self._queue) <= self.delay_ticks:
            delayed = raw.model_copy(update={"vision": (), "range_bearing": (), "dropped": True})
            self.frames_dropped += 1
            return delayed

        delivered = self._queue[0]
        is_dropped = self.config.frame_drop_prob > 0.0 and float(self._rng.random()) < self.config.frame_drop_prob
        if is_dropped:
            self.frames_dropped += 1
            return SensorFrame(
                tick=episode.tick,
                sim_time_s=episode.sim_time_s,
                source_tick=delivered.source_tick,
                dropped=True,
                vision=(),
                range_bearing=(),
                imu=raw.imu,
                protected_zone_center=raw.protected_zone_center,
                protected_zone_radius_m=raw.protected_zone_radius_m,
            )

        return delivered.model_copy(
            update={
                "tick": episode.tick,
                "sim_time_s": episode.sim_time_s,
            }
        )
