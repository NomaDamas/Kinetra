"""Tests for virtual physical sensor noise, blur/quantization, frame drops, and delay pipeline."""

from __future__ import annotations

import math

from kinetra_bench import (
    DefenseCommand,
    DefenseEpisode,
    SensorConfig,
    SensorSuite,
    tier1_single_target,
)


def test_ideal_sensors_match_ground_truth_without_drops_or_delay():
    sc = tier1_single_target()
    ep = DefenseEpisode(sc, seed=5, trial_index=0)
    suite = SensorSuite(SensorConfig.ideal(), timestep_s=sc.timestep_s, seed=5, trial_index=0)

    frame = suite.observe(ep)
    assert frame.dropped is False
    assert frame.source_tick == ep.tick
    assert len(frame.vision) == 1
    assert len(frame.range_bearing) == 1

    true_pos = ep.active_targets()[0].position
    for i in range(3):
        assert math.isclose(frame.vision[0].estimated_position[i], true_pos[i], abs_tol=1e-6)
        assert math.isclose(frame.range_bearing[0].estimated_position[i], true_pos[i], abs_tol=1e-6)


def test_sensor_quantization_and_blur_affect_vision_readings():
    sc = tier1_single_target()
    ep = DefenseEpisode(sc, seed=9, trial_index=0)
    cfg = SensorConfig(
        vision_pos_noise_m=0.4,
        vision_blur_sigma_px=3.0,
        depth_quantization_m=0.5,
        range_noise_m=0.0,
        bearing_noise_rad=0.0,
        imu_accel_noise_mps2=0.0,
        frame_drop_prob=0.0,
        sensor_delay_s=0.0,
    )
    suite = SensorSuite(cfg, timestep_s=sc.timestep_s, seed=9, trial_index=0)
    frame = suite.observe(ep)
    det = frame.vision[0]
    # Depth must lie on the 0.5m quantization grid
    assert math.isclose((det.depth_m / 0.5) - round(det.depth_m / 0.5), 0.0, abs_tol=1e-9)
    assert det.blur_sigma_px == 3.0
    assert 0.0 < det.confidence < 1.0


def test_sensor_delay_and_frame_drop_behavior():
    sc = tier1_single_target()
    ep = DefenseEpisode(sc, seed=11, trial_index=0)
    cfg = SensorConfig(
        vision_pos_noise_m=0.1,
        frame_drop_prob=0.5,
        sensor_delay_s=0.06,  # 3 ticks at dt=0.02
    )
    suite = SensorSuite(cfg, timestep_s=sc.timestep_s, seed=11, trial_index=0)
    assert suite.delay_ticks == 3

    frames = []
    for _ in range(40):
        frames.append(suite.observe(ep))
        ep.step(DefenseCommand(accel_cmd=(0.0, 0.0, 0.0), tick=ep.tick))

    # First 3 warmup frames must be dropped because delay buffer hasn't filled
    assert all(f.dropped for f in frames[:3])
    # Subsequent non-dropped frames must carry source_tick == tick - 3
    valid = [f for f in frames[3:] if not f.dropped]
    assert len(valid) > 0
    assert all(f.tick - f.source_tick == 3 for f in valid)
    # With 50% drop prob over 37 ticks, some frames drop and some pass
    dropped_after_warmup = [f for f in frames[3:] if f.dropped]
    assert len(dropped_after_warmup) > 0
    assert suite.frames_dropped == 3 + len(dropped_after_warmup)
