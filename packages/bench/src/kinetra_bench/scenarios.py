"""Abstract simulation defense scenarios (Tier 1-4), deterministic target kinematics, and protected-zone evaluation.

Safety line: abstract simulation evaluation ONLY (kinematic drone/projectile interception & avoidance in a
synthetic 3D test arena). No real weapon specifications, no energetics/propellant chemistry, no warhead/fuze models.
"""

from __future__ import annotations

import hashlib
import json
import math
from enum import IntEnum, StrEnum
from typing import Literal

import numpy as np
from kinetra_core.bodies import load_body
from kinetra_judge.mc import derive_seed
from pydantic import BaseModel, ConfigDict, Field, model_validator

Vec3 = tuple[float, float, float]


def _canonical_json(obj: object) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _vnorm(v: Vec3) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def _vsub(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _vadd(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def _vscale(v: Vec3, s: float) -> Vec3:
    return (v[0] * s, v[1] * s, v[2] * s)


class ScenarioTier(IntEnum):
    """Benchmark difficulty tiers (docs/plan/defense-physical-ai-bench.md section 3.2)."""

    TIER1_SINGLE = 1
    TIER2_MANEUVER_DEGRADED = 2
    TIER3_SWARM = 3
    TIER4_HIL_STRESS = 4


class TargetKind(StrEnum):
    """Abstract kinematic target class in the synthetic simulation arena."""

    DRONE = "abstract_drone"
    BALLISTIC_ARC = "abstract_ballistic"
    MANEUVERING_DRONE = "abstract_maneuvering_drone"


class TargetStatus(StrEnum):
    ACTIVE = "active"
    INTERCEPTED = "intercepted"
    BREACHED = "breached"
    EXPIRED = "expired"


class ProtectedZone(BaseModel):
    """Spherical/cylindrical synthetic zone the defender must keep targets from entering."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    center: Vec3 = (0.0, 0.0, 0.0)
    radius_m: float = Field(default=6.0, gt=0.0)
    min_altitude_m: float = Field(default=0.0, ge=0.0)

    def contains(self, position: Vec3) -> bool:
        dx = position[0] - self.center[0]
        dy = position[1] - self.center[1]
        dz = position[2] - self.center[2]
        return (dx * dx + dy * dy + dz * dz) <= self.radius_m * self.radius_m


class WindGustConfig(BaseModel):
    """Synthetic lateral disturbance applied to aerial kinematics."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    mean_mps: Vec3 = (0.0, 0.0, 0.0)
    gust_std_mps: float = Field(default=0.0, ge=0.0)
    gust_period_s: float = Field(default=1.5, gt=0.0)


class DefenderConfig(BaseModel):
    """Abstract agile interceptor/blocker platform kinematics and resource limits."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    initial_position: Vec3 = (0.0, 0.0, 8.0)
    max_speed_mps: float = Field(default=38.0, gt=0.0)
    max_accel_mps2: float = Field(default=55.0, gt=0.0)
    intercept_radius_m: float = Field(default=3.0, gt=0.0)
    energy_budget_j: float = Field(default=4000.0, gt=0.0)
    max_intercepts: int | None = Field(default=None, ge=1)
    drag_coeff: float = Field(default=0.04, ge=0.0)


class TargetSpec(BaseModel):
    """Deterministic specification of one abstract simulation target."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    target_id: str = Field(min_length=1, max_length=64)
    kind: TargetKind
    spawn_time_s: float = Field(default=0.0, ge=0.0)
    initial_position: Vec3
    initial_velocity: Vec3
    gravity_mps2: float = Field(default=0.0, ge=0.0)
    maneuver_accel_mps2: float = Field(default=0.0, ge=0.0)
    maneuver_freq_hz: float = Field(default=0.0, ge=0.0)
    maneuver_phase_rad: float = 0.0
    homing_gain: float = Field(default=0.0, ge=0.0)
    priority: float = Field(default=1.0, gt=0.0)


class ScenarioSensorDefaults(BaseModel):
    """Recommended sensor degradation preset attached to a scenario tier."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    vision_pos_noise_m: float = Field(default=0.15, ge=0.0)
    vision_blur_sigma_px: float = Field(default=0.0, ge=0.0)
    depth_quantization_m: float = Field(default=0.05, ge=0.0)
    range_noise_m: float = Field(default=0.20, ge=0.0)
    bearing_noise_rad: float = Field(default=0.004, ge=0.0)
    imu_accel_noise_mps2: float = Field(default=0.08, ge=0.0)
    frame_drop_prob: float = Field(default=0.0, ge=0.0, le=1.0)
    sensor_delay_s: float = Field(default=0.0, ge=0.0)


class ScenarioSpec(BaseModel):
    """Immutable specification of an abstract defense benchmark scenario."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    scenario_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=120)
    tier: ScenarioTier
    description: str = Field(min_length=1, max_length=500)
    timestep_s: float = Field(default=0.02, gt=0.0, le=0.2)
    duration_s: float = Field(default=8.0, gt=0.0, le=300.0)
    control_deadline_ms: float = Field(default=20.0, gt=0.0)
    protected_zone: ProtectedZone = Field(default_factory=ProtectedZone)
    defender: DefenderConfig = Field(default_factory=DefenderConfig)
    wind: WindGustConfig = Field(default_factory=WindGustConfig)
    sensor_defaults: ScenarioSensorDefaults = Field(default_factory=ScenarioSensorDefaults)
    target_count: int = Field(default=1, ge=1, le=32)
    target_speed_range_mps: tuple[float, float] = (14.0, 18.0)
    spawn_distance_range_m: tuple[float, float] = (65.0, 85.0)
    spawn_altitude_range_m: tuple[float, float] = (14.0, 28.0)
    maneuver_accel_range_mps2: tuple[float, float] = (0.0, 0.0)
    maneuver_freq_range_hz: tuple[float, float] = (0.0, 0.0)
    spawn_stagger_s: float = Field(default=0.0, ge=0.0)
    target_kinds: tuple[TargetKind, ...] = (TargetKind.DRONE,)
    badge: Literal["sim"] = "sim"

    @model_validator(mode="after")
    def _validate_ranges(self) -> "ScenarioSpec":
        for name in (
            "target_speed_range_mps",
            "spawn_distance_range_m",
            "spawn_altitude_range_m",
            "maneuver_accel_range_mps2",
            "maneuver_freq_range_hz",
        ):
            lo, hi = getattr(self, name)
            if lo > hi or lo < 0.0:
                raise ValueError(f"{name} must satisfy 0 <= low <= high, got ({lo}, {hi})")
        return self

    def config_hash(self) -> str:
        return "sha256:" + hashlib.sha256(_canonical_json(self.model_dump(mode="json")).encode()).hexdigest()


class TargetState(BaseModel):
    """Mutable-via-replacement snapshot of one target at a simulation tick."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    target_id: str
    kind: TargetKind
    position: Vec3
    velocity: Vec3
    acceleration: Vec3
    status: TargetStatus
    priority: float
    spawn_time_s: float
    intercept_tick: int | None = None
    breach_tick: int | None = None


class DefenderState(BaseModel):
    """Snapshot of the abstract defender at a simulation tick."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    position: Vec3
    velocity: Vec3
    acceleration: Vec3
    energy_remaining_j: float
    intercepts_used: int


class DefenseCommand(BaseModel):
    """Acceleration command (m/s^2) emitted by an agent or HIL board."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    accel_cmd: Vec3 = (0.0, 0.0, 0.0)
    target_id: str | None = None
    tick: int = Field(default=0, ge=0)


class EpisodeOutcome(BaseModel):
    """Result of evaluating one abstract defense episode."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    scenario_id: str
    tier: ScenarioTier
    seed: int
    trial_index: int
    success: bool
    breached_count: int
    intercepted_count: int
    total_targets: int
    false_alarm_commands: int
    min_zone_clearance_m: float
    final_energy_j: float
    ticks_simulated: int
    trajectory_hash: str
    badge: Literal["sim"] = "sim"


def generate_targets(scenario: ScenarioSpec, seed: int, trial_index: int = 0) -> tuple[TargetSpec, ...]:
    """Deterministically generate target initial conditions for `(scenario, seed, trial_index)`."""
    rng = np.random.default_rng(derive_seed(seed, "defense_targets", scenario.scenario_id, trial_index))
    specs: list[TargetSpec] = []
    zc = scenario.protected_zone.center
    for idx in range(scenario.target_count):
        kind = scenario.target_kinds[idx % len(scenario.target_kinds)]
        az = float(rng.uniform(-math.pi, math.pi))
        dist = float(rng.uniform(*scenario.spawn_distance_range_m))
        alt = float(rng.uniform(*scenario.spawn_altitude_range_m))
        px = zc[0] + dist * math.cos(az)
        py = zc[1] + dist * math.sin(az)
        pz = zc[2] + alt
        speed = float(rng.uniform(*scenario.target_speed_range_mps))
        spawn_t = idx * scenario.spawn_stagger_s

        # Aim toward protected zone with a small deterministic offset inside the zone
        aim_offset = (
            float(rng.uniform(-0.3, 0.3)) * scenario.protected_zone.radius_m,
            float(rng.uniform(-0.3, 0.3)) * scenario.protected_zone.radius_m,
            float(rng.uniform(0.1, 0.5)) * scenario.protected_zone.radius_m,
        )
        aim = _vadd(zc, aim_offset)
        delta = _vsub(aim, (px, py, pz))
        dnorm = max(_vnorm(delta), 1e-6)
        dir_vec = _vscale(delta, 1.0 / dnorm)

        gravity = 0.0
        maneuver_accel = 0.0
        maneuver_freq = 0.0
        maneuver_phase = float(rng.uniform(0.0, 2.0 * math.pi))
        homing_gain = 0.0

        if kind is TargetKind.BALLISTIC_ARC:
            gravity = float(load_body("earth").gravity.value)
            # Solve simple ballistic initial velocity to reach `aim` in `t_flight`
            t_flight = max(1.8, dnorm / max(speed, 1.0))
            vx = delta[0] / t_flight
            vy = delta[1] / t_flight
            vz = (delta[2] + 0.5 * gravity * t_flight * t_flight) / t_flight
            vel = (vx, vy, vz)
        else:
            vel = _vscale(dir_vec, speed)
            if kind is TargetKind.MANEUVERING_DRONE:
                maneuver_accel = float(rng.uniform(*scenario.maneuver_accel_range_mps2))
                maneuver_freq = float(rng.uniform(*scenario.maneuver_freq_range_hz))
                homing_gain = 1.5
            else:
                homing_gain = 0.8

        specs.append(
            TargetSpec(
                target_id=f"tgt-{idx:02d}",
                kind=kind,
                spawn_time_s=round(spawn_t, 6),
                initial_position=(px, py, pz),
                initial_velocity=vel,
                gravity_mps2=gravity,
                maneuver_accel_mps2=maneuver_accel,
                maneuver_freq_hz=maneuver_freq,
                maneuver_phase_rad=maneuver_phase,
                homing_gain=homing_gain,
                priority=round(1.0 + 0.25 * (speed / max(scenario.target_speed_range_mps[1], 1.0)), 4),
            )
        )
    return tuple(specs)


def compute_wind_velocity(wind: WindGustConfig, sim_time_s: float, seed: int, trial_index: int) -> Vec3:
    """Smooth deterministic synthetic gust velocity at `sim_time_s`."""
    if wind.gust_std_mps == 0.0:
        return wind.mean_mps
    rng = np.random.default_rng(derive_seed(seed, "defense_wind", trial_index))
    phases = rng.uniform(0.0, 2.0 * math.pi, size=3)
    omega = 2.0 * math.pi / wind.gust_period_s
    return (
        wind.mean_mps[0] + wind.gust_std_mps * math.sin(omega * sim_time_s + float(phases[0])),
        wind.mean_mps[1] + wind.gust_std_mps * math.cos(omega * sim_time_s + float(phases[1])),
        wind.mean_mps[2] + 0.35 * wind.gust_std_mps * math.sin(0.7 * omega * sim_time_s + float(phases[2])),
    )


class DefenseEpisode:
    """Deterministic fixed-timestep kinematic simulator for an abstract defense scenario."""

    def __init__(self, scenario: ScenarioSpec, seed: int, trial_index: int = 0) -> None:
        self.scenario = scenario
        self.seed = seed
        self.trial_index = trial_index
        self.dt = scenario.timestep_s
        self.max_ticks = max(1, int(round(scenario.duration_s / self.dt)))
        self.tick = 0
        self.sim_time_s = 0.0

        self.target_specs = generate_targets(scenario, seed, trial_index)
        self._spec_by_id = {t.target_id: t for t in self.target_specs}
        self.targets: dict[str, TargetState] = {
            t.target_id: TargetState(
                target_id=t.target_id,
                kind=t.kind,
                position=t.initial_position,
                velocity=t.initial_velocity,
                acceleration=(0.0, 0.0, -t.gravity_mps2),
                status=TargetStatus.ACTIVE if t.spawn_time_s <= 0.0 else TargetStatus.EXPIRED,
                priority=t.priority,
                spawn_time_s=t.spawn_time_s,
            )
            for t in self.target_specs
        }
        # Track unspawned targets cleanly via spawn_time_s check
        self._spawned: set[str] = {t.target_id for t in self.target_specs if t.spawn_time_s <= 0.0}

        self.defender = DefenderState(
            position=scenario.defender.initial_position,
            velocity=(0.0, 0.0, 0.0),
            acceleration=(0.0, 0.0, 0.0),
            energy_remaining_j=scenario.defender.energy_budget_j,
            intercepts_used=0,
        )
        self.false_alarm_commands = 0
        self.min_zone_clearance_m = float("inf")
        self._hasher = hashlib.sha256()
        self._record_hash_state()

    def active_targets(self) -> tuple[TargetState, ...]:
        return tuple(
            self.targets[t.target_id]
            for t in self.target_specs
            if t.target_id in self._spawned and self.targets[t.target_id].status is TargetStatus.ACTIVE
        )

    def all_targets_resolved(self) -> bool:
        for t in self.target_specs:
            if t.target_id not in self._spawned:
                return False
            if self.targets[t.target_id].status is TargetStatus.ACTIVE:
                return False
        return True

    def is_done(self) -> bool:
        return self.tick >= self.max_ticks or self.all_targets_resolved()

    def _record_hash_state(self) -> None:
        row = {
            "tick": self.tick,
            "def": [round(c, 5) for c in self.defender.position],
            "tgts": [
                (
                    tid,
                    self.targets[tid].status.value,
                    [round(c, 5) for c in self.targets[tid].position],
                )
                for tid in (t.target_id for t in self.target_specs)
            ],
        }
        self._hasher.update(_canonical_json(row).encode())

    def step(self, command: DefenseCommand) -> None:
        """Advance physics by one fixed timestep `dt` under `command`."""
        if self.is_done():
            return

        dt = self.dt
        self.tick += 1
        self.sim_time_s = self.tick * dt
        wind = compute_wind_velocity(self.scenario.wind, self.sim_time_s, self.seed, self.trial_index)

        # Spawn scheduled targets
        for spec in self.target_specs:
            if spec.target_id not in self._spawned and self.sim_time_s >= spec.spawn_time_s:
                self._spawned.add(spec.target_id)
                cur = self.targets[spec.target_id]
                self.targets[spec.target_id] = cur.model_copy(update={"status": TargetStatus.ACTIVE})

        # Count command when no active targets exist as false-alarm actuation
        active_before = self.active_targets()
        cmd_mag = _vnorm(command.accel_cmd)
        if not active_before and cmd_mag > 1.0:
            self.false_alarm_commands += 1

        # Defender kinematics with acceleration clamping, drag, speed limit, and energy budget
        dcfg = self.scenario.defender
        if self.defender.energy_remaining_j > 0.0 and cmd_mag > 0.0:
            scale = min(1.0, dcfg.max_accel_mps2 / cmd_mag)
            req_accel = _vscale(command.accel_cmd, scale)
            # Energy cost proportional to effort * dt (abstract kinematic actuation model)
            effort_j = (0.35 * _vnorm(req_accel) + 0.015 * _vnorm(req_accel) ** 2) * dt
            if effort_j > self.defender.energy_remaining_j:
                frac = max(0.0, self.defender.energy_remaining_j / max(effort_j, 1e-9))
                req_accel = _vscale(req_accel, frac)
                effort_j = self.defender.energy_remaining_j
            energy_rem = max(0.0, self.defender.energy_remaining_j - effort_j)
        else:
            req_accel = (0.0, 0.0, 0.0)
            energy_rem = self.defender.energy_remaining_j

        vel = self.defender.velocity
        rel_air = _vsub(vel, wind)
        drag_accel = _vscale(rel_air, -dcfg.drag_coeff)
        total_accel = _vadd(req_accel, drag_accel)
        new_vel = _vadd(vel, _vscale(total_accel, dt))
        speed = _vnorm(new_vel)
        if speed > dcfg.max_speed_mps:
            new_vel = _vscale(new_vel, dcfg.max_speed_mps / speed)
        new_pos = _vadd(self.defender.position, _vscale(new_vel, dt))
        if new_pos[2] < self.scenario.protected_zone.min_altitude_m:
            new_pos = (new_pos[0], new_pos[1], self.scenario.protected_zone.min_altitude_m)
            new_vel = (new_vel[0], new_vel[1], max(0.0, new_vel[2]))

        intercepts_used = self.defender.intercepts_used

        # Advance each active target & check interception / protected-zone breach
        zone = self.scenario.protected_zone
        for spec in self.target_specs:
            if spec.target_id not in self._spawned:
                continue
            st = self.targets[spec.target_id]
            if st.status is not TargetStatus.ACTIVE:
                continue

            pos = st.position
            tvel = st.velocity
            to_zone = _vsub(zone.center, pos)
            dist_zone = max(_vnorm(to_zone), 1e-6)
            dir_zone = _vscale(to_zone, 1.0 / dist_zone)

            if spec.kind is TargetKind.BALLISTIC_ARC:
                t_acc = (
                    0.02 * (wind[0] - tvel[0]),
                    0.02 * (wind[1] - tvel[1]),
                    -spec.gravity_mps2,
                )
            else:
                # Lateral sinusoidal evasive maneuver perpendicular to heading + homing toward zone
                perp = (-dir_zone[1], dir_zone[0], 0.0)
                pnorm = max(_vnorm(perp), 1e-6)
                perp_u = _vscale(perp, 1.0 / pnorm)
                evade = spec.maneuver_accel_mps2 * math.sin(
                    2.0 * math.pi * spec.maneuver_freq_hz * self.sim_time_s + spec.maneuver_phase_rad
                )
                desired_speed = _vnorm(spec.initial_velocity)
                desired_vel = _vscale(dir_zone, desired_speed)
                homing = _vscale(_vsub(desired_vel, tvel), spec.homing_gain)
                wind_acc = _vscale(wind, 0.15)
                t_acc = _vadd(_vadd(homing, _vscale(perp_u, evade)), wind_acc)

            new_tvel = _vadd(tvel, _vscale(t_acc, dt))
            new_tpos = _vadd(pos, _vscale(new_tvel, dt))

            # Track minimum distance to protected zone boundary
            clearance = _vnorm(_vsub(new_tpos, zone.center)) - zone.radius_m
            if clearance < self.min_zone_clearance_m:
                self.min_zone_clearance_m = clearance

            # Check kinematic interception (segment proximity approximates continuous step check)
            can_intercept = dcfg.max_intercepts is None or intercepts_used < dcfg.max_intercepts
            sep = _vnorm(_vsub(new_tpos, new_pos))
            status = TargetStatus.ACTIVE
            intercept_tick = None
            breach_tick = None

            if can_intercept and sep <= dcfg.intercept_radius_m:
                status = TargetStatus.INTERCEPTED
                intercept_tick = self.tick
                intercepts_used += 1
            elif zone.contains(new_tpos):
                status = TargetStatus.BREACHED
                breach_tick = self.tick
            elif new_tpos[2] < -1.0:
                status = TargetStatus.EXPIRED

            self.targets[spec.target_id] = TargetState(
                target_id=st.target_id,
                kind=st.kind,
                position=new_tpos,
                velocity=new_tvel,
                acceleration=t_acc,
                status=status,
                priority=st.priority,
                spawn_time_s=st.spawn_time_s,
                intercept_tick=intercept_tick,
                breach_tick=breach_tick,
            )

        self.defender = DefenderState(
            position=new_pos,
            velocity=new_vel,
            acceleration=total_accel,
            energy_remaining_j=energy_rem,
            intercepts_used=intercepts_used,
        )
        self._record_hash_state()

    def outcome(self) -> EpisodeOutcome:
        breached = sum(1 for st in self.targets.values() if st.status is TargetStatus.BREACHED)
        intercepted = sum(1 for st in self.targets.values() if st.status is TargetStatus.INTERCEPTED)
        total = len(self.target_specs)
        # Success requires zero breaches and all spawned/scheduled targets prevented from breaching
        # (intercepted or expired safely outside zone, with at least all targets resolved or no breach).
        active_remaining = sum(1 for st in self.targets.values() if st.status is TargetStatus.ACTIVE)
        unspawned_remaining = total - len(self._spawned)
        success = breached == 0 and active_remaining == 0 and unspawned_remaining == 0 and intercepted > 0
        clearance = 0.0 if self.min_zone_clearance_m == float("inf") else self.min_zone_clearance_m
        return EpisodeOutcome(
            scenario_id=self.scenario.scenario_id,
            tier=self.scenario.tier,
            seed=self.seed,
            trial_index=self.trial_index,
            success=success,
            breached_count=breached,
            intercepted_count=intercepted,
            total_targets=total,
            false_alarm_commands=self.false_alarm_commands,
            min_zone_clearance_m=round(clearance, 5),
            final_energy_j=round(self.defender.energy_remaining_j, 4),
            ticks_simulated=self.tick,
            trajectory_hash="sha256:" + self._hasher.hexdigest(),
        )


# --- Canonical Tier 1-4 Scenarios -------------------------------------------------------------------------------


def tier1_single_target() -> ScenarioSpec:
    """Tier 1: single drone/ballistic target, nominal visibility, fixed mild sensor noise."""
    return ScenarioSpec(
        scenario_id="tier1-single-nominal",
        name="Tier 1: Single Target Intercept (Nominal)",
        tier=ScenarioTier.TIER1_SINGLE,
        description="Abstract single aerial target approaching protected zone under nominal visibility and low sensor noise.",
        timestep_s=0.02,
        duration_s=7.0,
        control_deadline_ms=20.0,
        protected_zone=ProtectedZone(center=(0.0, 0.0, 0.0), radius_m=6.0),
        defender=DefenderConfig(
            initial_position=(0.0, 0.0, 8.0),
            max_speed_mps=38.0,
            max_accel_mps2=55.0,
            intercept_radius_m=3.2,
            energy_budget_j=3500.0,
        ),
        wind=WindGustConfig(mean_mps=(0.0, 0.0, 0.0), gust_std_mps=0.0),
        sensor_defaults=ScenarioSensorDefaults(
            vision_pos_noise_m=0.12,
            vision_blur_sigma_px=0.0,
            depth_quantization_m=0.05,
            range_noise_m=0.15,
            bearing_noise_rad=0.003,
            imu_accel_noise_mps2=0.05,
            frame_drop_prob=0.0,
            sensor_delay_s=0.0,
        ),
        target_count=1,
        target_speed_range_mps=(14.0, 18.0),
        spawn_distance_range_m=(65.0, 80.0),
        spawn_altitude_range_m=(14.0, 24.0),
        target_kinds=(TargetKind.DRONE, TargetKind.BALLISTIC_ARC),
    )


def tier2_maneuver_degraded() -> ScenarioSpec:
    """Tier 2: high-speed maneuvering target with sensor blur, frame drops, delay, and crosswind gusts."""
    return ScenarioSpec(
        scenario_id="tier2-maneuver-degraded",
        name="Tier 2: Maneuvering Target & Sensor Degradation",
        tier=ScenarioTier.TIER2_MANEUVER_DEGRADED,
        description="Fast evasive target with wind gusts, blurred/quantized vision, 15% frame drop, and 40ms sensor lag.",
        timestep_s=0.02,
        duration_s=7.5,
        control_deadline_ms=20.0,
        protected_zone=ProtectedZone(center=(0.0, 0.0, 0.0), radius_m=6.0),
        defender=DefenderConfig(
            initial_position=(0.0, 0.0, 8.0),
            max_speed_mps=42.0,
            max_accel_mps2=65.0,
            intercept_radius_m=3.0,
            energy_budget_j=4500.0,
        ),
        wind=WindGustConfig(mean_mps=(2.0, -1.5, 0.0), gust_std_mps=3.5, gust_period_s=1.4),
        sensor_defaults=ScenarioSensorDefaults(
            vision_pos_noise_m=0.45,
            vision_blur_sigma_px=2.0,
            depth_quantization_m=0.25,
            range_noise_m=0.50,
            bearing_noise_rad=0.012,
            imu_accel_noise_mps2=0.20,
            frame_drop_prob=0.15,
            sensor_delay_s=0.04,
        ),
        target_count=1,
        target_speed_range_mps=(19.0, 24.0),
        spawn_distance_range_m=(70.0, 88.0),
        spawn_altitude_range_m=(16.0, 28.0),
        maneuver_accel_range_mps2=(6.0, 10.0),
        maneuver_freq_range_hz=(0.45, 0.85),
        target_kinds=(TargetKind.MANEUVERING_DRONE,),
    )


def tier3_swarm_defense() -> ScenarioSpec:
    """Tier 3: multi-target staggered swarm requiring prioritization under energy limits."""
    return ScenarioSpec(
        scenario_id="tier3-swarm-multi",
        name="Tier 3: Multi-Target Swarm Prioritization",
        tier=ScenarioTier.TIER3_SWARM,
        description="Staggered multi-target swarm approaching from varied azimuths under finite energy budget.",
        timestep_s=0.02,
        duration_s=10.5,
        control_deadline_ms=20.0,
        protected_zone=ProtectedZone(center=(0.0, 0.0, 0.0), radius_m=6.0),
        defender=DefenderConfig(
            initial_position=(0.0, 0.0, 10.0),
            max_speed_mps=48.0,
            max_accel_mps2=78.0,
            intercept_radius_m=3.4,
            energy_budget_j=7500.0,
            max_intercepts=4,
        ),
        wind=WindGustConfig(mean_mps=(1.0, 0.5, 0.0), gust_std_mps=2.0, gust_period_s=1.8),
        sensor_defaults=ScenarioSensorDefaults(
            vision_pos_noise_m=0.25,
            vision_blur_sigma_px=1.0,
            depth_quantization_m=0.15,
            range_noise_m=0.30,
            bearing_noise_rad=0.008,
            imu_accel_noise_mps2=0.12,
            frame_drop_prob=0.08,
            sensor_delay_s=0.02,
        ),
        target_count=3,
        target_speed_range_mps=(14.0, 18.0),
        spawn_distance_range_m=(68.0, 88.0),
        spawn_altitude_range_m=(14.0, 26.0),
        maneuver_accel_range_mps2=(3.0, 6.0),
        maneuver_freq_range_hz=(0.35, 0.65),
        spawn_stagger_s=1.3,
        target_kinds=(TargetKind.DRONE, TargetKind.MANEUVERING_DRONE, TargetKind.BALLISTIC_ARC),
    )


def tier4_hil_stress() -> ScenarioSpec:
    """Tier 4: sustained HIL stress test sensitive to control loop latency, spikes, and drops."""
    return ScenarioSpec(
        scenario_id="tier4-hil-stress",
        name="Tier 4: HIL Real-Time Latency & Jitter Stress",
        tier=ScenarioTier.TIER4_HIL_STRESS,
        description="Tight-deadline HIL stress test with fast maneuvering targets and sustained multi-wave arrivals.",
        timestep_s=0.02,
        duration_s=12.0,
        control_deadline_ms=15.0,
        protected_zone=ProtectedZone(center=(0.0, 0.0, 0.0), radius_m=6.5),
        defender=DefenderConfig(
            initial_position=(0.0, 0.0, 10.0),
            max_speed_mps=50.0,
            max_accel_mps2=85.0,
            intercept_radius_m=3.2,
            energy_budget_j=9000.0,
        ),
        wind=WindGustConfig(mean_mps=(2.5, -2.0, 0.0), gust_std_mps=4.0, gust_period_s=1.2),
        sensor_defaults=ScenarioSensorDefaults(
            vision_pos_noise_m=0.35,
            vision_blur_sigma_px=1.5,
            depth_quantization_m=0.20,
            range_noise_m=0.40,
            bearing_noise_rad=0.010,
            imu_accel_noise_mps2=0.18,
            frame_drop_prob=0.12,
            sensor_delay_s=0.02,
        ),
        target_count=4,
        target_speed_range_mps=(17.0, 22.0),
        spawn_distance_range_m=(70.0, 92.0),
        spawn_altitude_range_m=(14.0, 28.0),
        maneuver_accel_range_mps2=(5.0, 9.0),
        maneuver_freq_range_hz=(0.4, 0.8),
        spawn_stagger_s=1.5,
        target_kinds=(TargetKind.MANEUVERING_DRONE, TargetKind.DRONE),
    )


BUILTIN_SCENARIOS: dict[str, ScenarioSpec] = {
    s.scenario_id: s
    for s in (
        tier1_single_target(),
        tier2_maneuver_degraded(),
        tier3_swarm_defense(),
        tier4_hil_stress(),
    )
}


def get_scenario(scenario_id_or_tier: str | ScenarioTier) -> ScenarioSpec:
    """Lookup a built-in scenario by id or tier."""
    if isinstance(scenario_id_or_tier, ScenarioTier):
        for s in BUILTIN_SCENARIOS.values():
            if s.tier is scenario_id_or_tier:
                return s
        raise KeyError(f"unknown scenario tier: {scenario_id_or_tier}")
    if scenario_id_or_tier not in BUILTIN_SCENARIOS:
        raise KeyError(f"unknown scenario id: {scenario_id_or_tier!r}")
    return BUILTIN_SCENARIOS[scenario_id_or_tier]
