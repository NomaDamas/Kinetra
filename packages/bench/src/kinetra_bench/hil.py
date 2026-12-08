"""Hardware-in-the-Loop (HIL) bridge, adapter contracts, latency profile replay, and reference defender agents.

Supports:
- Wall-clock real-time HIL mode via TCP JSON-lines, UDP datagram JSON, and Serial/UART line protocol adapters
  (for NVIDIA Jetson, Raspberry Pi, Arduino/STM32, and Host workstations), measuring true E2E RTT latency and
  injecting action delay ticks into the physics loop.
- Recorded latency-profile replay mode for deterministic offline Monte Carlo reproduction.
- Reference baseline agents (proportional/predictive defender) and a real loopback TCP HIL board server for
  automated testing without external hardware.
"""

from __future__ import annotations

import json
import math
import socket
import socketserver
import threading
import time
from abc import ABC, abstractmethod
from collections import deque
from collections.abc import Callable
from enum import StrEnum
from typing import Any, Literal, Protocol, runtime_checkable

import numpy as np
from kinetra_judge.mc import derive_seed
from pydantic import BaseModel, ConfigDict, Field

from .scenarios import DefenseCommand, Vec3
from .sensors import SensorFrame


class HardwareClass(StrEnum):
    """Hardware tier taxonomy (docs/plan/defense-physical-ai-bench.md section 3.1)."""

    MCU = "mcu"
    SBC = "sbc"
    EDGE_AI = "edge_ai"
    HOST = "host"
    SOFTWARE_SIM = "software_sim"


class ExecutionMode(StrEnum):
    SOFTWARE_FIXED = "software_fixed"
    HIL_REALTIME = "hil_realtime"
    LATENCY_PROFILE_REPLAY = "latency_profile_replay"


class HardwareProfile(BaseModel):
    """Metadata and power/cost attributes for a benchmarked hardware target.

    Power and USD cost carry explicit provenance badges (`estimate` / `[추정]` vs `measured` / `실측` vs `cite`)
    to comply with Kinetra V5.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    profile_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=120)
    hardware_class: HardwareClass
    transport: Literal["in_process", "tcp_jsonl", "udp_json", "serial_uart"] = "in_process"
    power_watts: float = Field(gt=0.0)
    power_badge: Literal["estimate", "measured", "cite"] = "estimate"
    unit_cost_usd: float = Field(gt=0.0)
    cost_badge: Literal["estimate", "measured", "cite"] = "estimate"
    source_note: str = Field(min_length=1, max_length=300)


# Reference catalog with explicit `[추정]` / `estimate` badges (never presented as measured lab figures)
REFERENCE_HARDWARE_PROFILES: dict[str, HardwareProfile] = {
    "software_sim": HardwareProfile(
        profile_id="software_sim",
        name="Fixed-Latency Software Reference",
        hardware_class=HardwareClass.SOFTWARE_SIM,
        transport="in_process",
        power_watts=65.0,
        power_badge="estimate",
        unit_cost_usd=1000.0,
        cost_badge="estimate",
        source_note="Synthetic software-only reference baseline ([추정] nominal host power/cost)",
    ),
    "arduino_mega": HardwareProfile(
        profile_id="arduino_mega",
        name="MCU Reference (Arduino-class UART)",
        hardware_class=HardwareClass.MCU,
        transport="serial_uart",
        power_watts=1.0,
        power_badge="estimate",
        unit_cost_usd=35.0,
        cost_badge="estimate",
        source_note="[추정] typical 5V MCU board power & street cost for abstract HIL tiering",
    ),
    "rpi5": HardwareProfile(
        profile_id="rpi5",
        name="SBC Reference (Raspberry Pi-class TCP)",
        hardware_class=HardwareClass.SBC,
        transport="tcp_jsonl",
        power_watts=8.0,
        power_badge="estimate",
        unit_cost_usd=80.0,
        cost_badge="estimate",
        source_note="[추정] typical quad-core ARM SBC load power & street cost for abstract HIL tiering",
    ),
    "jetson_orin_nano": HardwareProfile(
        profile_id="jetson_orin_nano",
        name="Edge AI Reference (Jetson-class TCP/UDP)",
        hardware_class=HardwareClass.EDGE_AI,
        transport="tcp_jsonl",
        power_watts=15.0,
        power_badge="estimate",
        unit_cost_usd=299.0,
        cost_badge="estimate",
        source_note="[추정] typical 15W Edge AI devkit TDP & list price for abstract HIL tiering",
    ),
    "workstation_gpu": HardwareProfile(
        profile_id="workstation_gpu",
        name="Host Workstation Reference (x86+GPU)",
        hardware_class=HardwareClass.HOST,
        transport="tcp_jsonl",
        power_watts=250.0,
        power_badge="estimate",
        unit_cost_usd=2500.0,
        cost_badge="estimate",
        source_note="[추정] typical desktop GPU workstation power & cost upper reference",
    ),
}


class LatencyProfile(BaseModel):
    """Recorded or synthetic latency distribution used for deterministic offline Monte Carlo replay."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    profile_name: str = Field(min_length=1, max_length=120)
    samples_ms: tuple[float, ...] = Field(default=())
    mean_ms: float | None = Field(default=None, ge=0.0)
    std_ms: float = Field(default=0.0, ge=0.0)
    spike_prob: float = Field(default=0.0, ge=0.0, le=1.0)
    spike_add_ms: float = Field(default=0.0, ge=0.0)
    badge: Literal["estimate", "measured", "sim"] = "estimate"

    def sample_ms(self, rng: np.random.Generator) -> float:
        """Draw one latency sample (ms) deterministically from recorded samples or parametric model."""
        if self.samples_ms:
            idx = int(rng.integers(0, len(self.samples_ms)))
            base = float(self.samples_ms[idx])
        else:
            mean = 0.0 if self.mean_ms is None else self.mean_ms
            base = max(0.0, float(rng.normal(mean, self.std_ms))) if self.std_ms > 0 else mean
        if self.spike_prob > 0.0 and float(rng.random()) < self.spike_prob:
            base += self.spike_add_ms
        return max(0.0, base)

    @classmethod
    def from_recorded(cls, name: str, latencies_ms: list[float] | tuple[float, ...]) -> "LatencyProfile":
        if not latencies_ms:
            raise ValueError("recorded latency profile requires at least one sample")
        return cls(
            profile_name=name,
            samples_ms=tuple(max(0.0, float(x)) for x in latencies_ms),
            badge="measured",
        )


class HilStepTelemetry(BaseModel):
    """Timing & delay telemetry for one control tick."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    tick: int = Field(ge=0)
    latency_ms: float = Field(ge=0.0)
    injected_delay_ticks: int = Field(ge=0)
    deadline_missed: bool
    timed_out: bool = False


# --- Agent & Adapter Contracts -----------------------------------------------------------------------------------


class DefenseAgent(ABC):
    """Abstract interface for any software or HIL-backed defense controller."""

    name: str = "abstract_agent"

    def reset(self) -> None:
        """Reset per-episode tracking state."""

    @abstractmethod
    def act(self, frame: SensorFrame) -> DefenseCommand:
        """Compute acceleration command from a multimodal `SensorFrame`."""

    def close(self) -> None:
        """Release any open transport resources."""


class PredictiveDefenderAgent(DefenseAgent):
    """Reference pure-software predictive/proportional defender with multi-target tracking and priority scheduling.

    Uses fused vision + range/bearing detections, tracks target velocities via exponential smoothing, handles
    dropped frames via constant-velocity coasting, and prioritizes the target with lowest time-to-zone-breach.
    """

    def __init__(
        self,
        *,
        name: str = "predictive-baseline",
        kp: float = 5.5,
        kd: float = 2.4,
        lead_gain: float = 0.85,
        max_accel_mps2: float = 85.0,
        alpha_vel: float = 0.45,
        track_stale_s: float = 0.8,
    ) -> None:
        self.name = name
        self.kp = kp
        self.kd = kd
        self.lead_gain = lead_gain
        self.max_accel_mps2 = max_accel_mps2
        self.alpha_vel = alpha_vel
        self.track_stale_s = track_stale_s
        self._tracks: dict[str, dict[str, Any]] = {}

    def reset(self) -> None:
        self._tracks.clear()

    def _update_tracks(self, frame: SensorFrame) -> None:
        now = frame.sim_time_s
        fused: dict[str, Vec3] = {}
        vision_map = {v.track_id: v for v in frame.vision}
        rb_map = {r.track_id: r for r in frame.range_bearing}

        for tid in sorted(set(vision_map) | set(rb_map)):
            v = vision_map.get(tid)
            r = rb_map.get(tid)
            if v is not None and r is not None:
                # Confidence-weighted fusion of vision and range/bearing position estimates
                wv = max(0.15, v.confidence)
                wr = 0.85
                denom = wv + wr
                fused[tid] = (
                    (wv * v.estimated_position[0] + wr * r.estimated_position[0]) / denom,
                    (wv * v.estimated_position[1] + wr * r.estimated_position[1]) / denom,
                    (wv * v.estimated_position[2] + wr * r.estimated_position[2]) / denom,
                )
            elif r is not None:
                fused[tid] = r.estimated_position
            elif v is not None:
                fused[tid] = v.estimated_position

        for tid, pos in fused.items():
            prev = self._tracks.get(tid)
            if prev is None:
                # Initial velocity guess pointing toward protected zone
                zc = frame.protected_zone_center
                dx, dy, dz = zc[0] - pos[0], zc[1] - pos[1], zc[2] - pos[2]
                dn = max(math.sqrt(dx * dx + dy * dy + dz * dz), 1e-6)
                init_vel = (16.0 * dx / dn, 16.0 * dy / dn, 16.0 * dz / dn)
                self._tracks[tid] = {"pos": pos, "vel": init_vel, "last_seen": now}
            else:
                dt = max(now - prev["last_seen"], 1e-3)
                raw_vel = (
                    (pos[0] - prev["pos"][0]) / dt,
                    (pos[1] - prev["pos"][1]) / dt,
                    (pos[2] - prev["pos"][2]) / dt,
                )
                a = self.alpha_vel
                old_v = prev["vel"]
                vel = (
                    a * raw_vel[0] + (1.0 - a) * old_v[0],
                    a * raw_vel[1] + (1.0 - a) * old_v[1],
                    a * raw_vel[2] + (1.0 - a) * old_v[2],
                )
                self._tracks[tid] = {"pos": pos, "vel": vel, "last_seen": now}

        # Prune stale tracks (targets already intercepted or disappeared)
        stale_ids = [
            tid
            for tid, tr in self._tracks.items()
            if (now - tr["last_seen"]) > self.track_stale_s or (not frame.dropped and tid not in fused)
        ]
        for tid in stale_ids:
            self._tracks.pop(tid, None)

    def act(self, frame: SensorFrame) -> DefenseCommand:
        self._update_tracks(frame)
        dpos = frame.imu.position_m
        dvel = frame.imu.velocity_mps
        zc = frame.protected_zone_center

        if not self._tracks:
            # Return gently toward neutral standby over protected zone without burning excessive energy
            home = (zc[0], zc[1], zc[2] + 8.0)
            err = (home[0] - dpos[0], home[1] - dpos[1], home[2] - dpos[2])
            if math.sqrt(err[0] ** 2 + err[1] ** 2 + err[2] ** 2) < 1.5 and math.sqrt(
                dvel[0] ** 2 + dvel[1] ** 2 + dvel[2] ** 2
            ) < 0.8:
                return DefenseCommand(accel_cmd=(0.0, 0.0, 0.0), target_id=None, tick=frame.tick)
            cmd = (0.4 * err[0] - 0.5 * dvel[0], 0.4 * err[1] - 0.5 * dvel[1], 0.4 * err[2] - 0.5 * dvel[2])
            return DefenseCommand(accel_cmd=cmd, target_id=None, tick=frame.tick)

        # Prioritize target with shortest estimated time to protected zone
        best_tid = None
        best_tti = float("inf")
        now = frame.sim_time_s
        for tid, tr in self._tracks.items():
            coast_dt = max(0.0, now - tr["last_seen"])
            pos = (
                tr["pos"][0] + tr["vel"][0] * coast_dt,
                tr["pos"][1] + tr["vel"][1] * coast_dt,
                tr["pos"][2] + tr["vel"][2] * coast_dt,
            )
            vel = tr["vel"]
            to_zone = (zc[0] - pos[0], zc[1] - pos[1], zc[2] - pos[2])
            dist_zone = max(math.sqrt(to_zone[0] ** 2 + to_zone[1] ** 2 + to_zone[2] ** 2) - frame.protected_zone_radius_m, 0.1)
            closing_zone = max(
                1.0,
                (to_zone[0] * vel[0] + to_zone[1] * vel[1] + to_zone[2] * vel[2])
                / max(math.sqrt(to_zone[0] ** 2 + to_zone[1] ** 2 + to_zone[2] ** 2), 1e-6),
            )
            tti = dist_zone / closing_zone
            if tti < best_tti:
                best_tti = tti
                best_tid = tid

        assert best_tid is not None
        tr = self._tracks[best_tid]
        coast_dt = max(0.0, now - tr["last_seen"])
        tpos = (
            tr["pos"][0] + tr["vel"][0] * coast_dt,
            tr["pos"][1] + tr["vel"][1] * coast_dt,
            tr["pos"][2] + tr["vel"][2] * coast_dt,
        )
        tvel = tr["vel"]

        # Predictive intercept lead point
        rel_p = (tpos[0] - dpos[0], tpos[1] - dpos[1], tpos[2] - dpos[2])
        dist = math.sqrt(rel_p[0] ** 2 + rel_p[1] ** 2 + rel_p[2] ** 2)
        t_go = min(1.8, (dist / 36.0) * self.lead_gain)
        aim = (
            tpos[0] + tvel[0] * t_go,
            tpos[1] + tvel[1] * t_go,
            max(0.5, tpos[2] + tvel[2] * t_go),
        )
        pos_err = (aim[0] - dpos[0], aim[1] - dpos[1], aim[2] - dpos[2])
        vel_err = (tvel[0] - dvel[0], tvel[1] - dvel[1], tvel[2] - dvel[2])
        ax = self.kp * pos_err[0] + self.kd * vel_err[0]
        ay = self.kp * pos_err[1] + self.kd * vel_err[1]
        az = self.kp * pos_err[2] + self.kd * vel_err[2]
        mag = math.sqrt(ax * ax + ay * ay + az * az)
        if mag > self.max_accel_mps2:
            s = self.max_accel_mps2 / mag
            ax, ay, az = ax * s, ay * s, az * s
        return DefenseCommand(accel_cmd=(ax, ay, az), target_id=best_tid, tick=frame.tick)


class ProportionalDefenderAgent(DefenseAgent):
    """Simple stateless proportional-pursuit baseline (useful for comparing weaker vs stronger policies)."""

    def __init__(self, *, name: str = "proportional-simple", gain: float = 3.2, damping: float = 0.8) -> None:
        self.name = name
        self.gain = gain
        self.damping = damping

    def act(self, frame: SensorFrame) -> DefenseCommand:
        dpos = frame.imu.position_m
        dvel = frame.imu.velocity_mps
        candidates = [(r.track_id, r.estimated_position) for r in frame.range_bearing]
        if not candidates:
            candidates = [(v.track_id, v.estimated_position) for v in frame.vision]
        if not candidates:
            return DefenseCommand(accel_cmd=(0.0, 0.0, 0.0), target_id=None, tick=frame.tick)
        zc = frame.protected_zone_center
        tid, tpos = min(
            candidates,
            key=lambda item: (item[1][0] - zc[0]) ** 2 + (item[1][1] - zc[1]) ** 2 + (item[1][2] - zc[2]) ** 2,
        )
        cmd = (
            self.gain * (tpos[0] - dpos[0]) - self.damping * dvel[0],
            self.gain * (tpos[1] - dpos[1]) - self.damping * dvel[1],
            self.gain * (tpos[2] - dpos[2]) - self.damping * dvel[2],
        )
        return DefenseCommand(accel_cmd=cmd, target_id=tid, tick=frame.tick)


# --- HIL Transport Adapters (TCP JSON-Lines, UDP JSON, Serial/UART) ----------------------------------------------


@runtime_checkable
class SerialLinePort(Protocol):
    """Minimal serial port protocol compatible with pyserial `Serial` or fake UART pipes in tests."""

    def write(self, data: bytes) -> int | None: ...
    def flush(self) -> None: ...
    def readline(self) -> bytes: ...
    def close(self) -> None: ...


class HilTransportAdapter(ABC):
    """Low-level transport sending a `SensorFrame` to an external board and receiving a `DefenseCommand`."""

    @abstractmethod
    def exchange(self, frame: SensorFrame, *, reset: bool = False) -> DefenseCommand:
        """Send observation and return parsed command. Raises TimeoutError/OSError on link failure."""

    def close(self) -> None:
        """Close underlying socket or serial resource."""


class TcpJsonLinesAdapter(HilTransportAdapter):
    """Wall-clock TCP JSON-lines HIL client (Jetson / Raspberry Pi / Host workstation)."""

    def __init__(self, host: str, port: int, *, timeout_s: float = 0.5) -> None:
        self.host = host
        self.port = port
        self.timeout_s = timeout_s
        self._sock: socket.socket | None = None
        self._rfile: Any = None

    def _ensure_connected(self) -> None:
        if self._sock is None:
            sock = socket.create_connection((self.host, self.port), timeout=self.timeout_s)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            sock.settimeout(self.timeout_s)
            self._sock = sock
            self._rfile = sock.makefile("rb")

    def exchange(self, frame: SensorFrame, *, reset: bool = False) -> DefenseCommand:
        self._ensure_connected()
        assert self._sock is not None and self._rfile is not None
        payload = {"reset": reset, "frame": frame.model_dump(mode="json")}
        raw = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
        self._sock.sendall(raw)
        line = self._rfile.readline()
        if not line:
            raise ConnectionError("HIL TCP peer closed connection")
        data = json.loads(line.decode("utf-8"))
        return DefenseCommand.model_validate(data)

    def close(self) -> None:
        if self._rfile is not None:
            try:
                self._rfile.close()
            finally:
                self._rfile = None
        if self._sock is not None:
            try:
                self._sock.close()
            finally:
                self._sock = None


class UdpJsonAdapter(HilTransportAdapter):
    """Low-overhead UDP JSON HIL client (Edge AI / LAN real-time control)."""

    def __init__(self, host: str, port: int, *, timeout_s: float = 0.2, buffer_bytes: int = 65535) -> None:
        self.host = host
        self.port = port
        self.timeout_s = timeout_s
        self.buffer_bytes = buffer_bytes
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self._sock.settimeout(timeout_s)

    def exchange(self, frame: SensorFrame, *, reset: bool = False) -> DefenseCommand:
        payload = {"reset": reset, "frame": frame.model_dump(mode="json")}
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self._sock.sendto(raw, (self.host, self.port))
        resp, _ = self._sock.recvfrom(self.buffer_bytes)
        return DefenseCommand.model_validate(json.loads(resp.decode("utf-8")))

    def close(self) -> None:
        self._sock.close()


class SerialUartAdapter(HilTransportAdapter):
    """Serial/UART JSON-lines HIL adapter contract for MCU boards (Arduino / STM32).

    Accepts any `SerialLinePort` (such as `serial.Serial(port, baudrate=115200, timeout=0.1)` or an in-memory
    loopback serial pipe) so MCU HIL tests run cleanly without requiring pyserial as a hard dependency.
    """

    def __init__(self, port: SerialLinePort, *, baudrate: int = 115200) -> None:
        self.port = port
        self.baudrate = baudrate

    def exchange(self, frame: SensorFrame, *, reset: bool = False) -> DefenseCommand:
        # Compact MCU-friendly wire frame (nearest target + defender IMU) to fit UART bandwidth budgets
        nearest = None
        if frame.range_bearing:
            nearest = min(frame.range_bearing, key=lambda r: r.range_m)
        compact = {
            "reset": reset,
            "tick": frame.tick,
            "t": round(frame.sim_time_s, 4),
            "pos": [round(x, 3) for x in frame.imu.position_m],
            "vel": [round(x, 3) for x in frame.imu.velocity_mps],
            "zc": [round(x, 3) for x in frame.protected_zone_center],
            "tgt": (
                {
                    "id": nearest.track_id,
                    "pos": [round(x, 3) for x in nearest.estimated_position],
                    "r": round(nearest.range_m, 3),
                }
                if nearest is not None
                else None
            ),
        }
        self.port.write((json.dumps(compact, separators=(",", ":")) + "\n").encode("utf-8"))
        self.port.flush()
        line = self.port.readline()
        if not line:
            raise TimeoutError("HIL Serial/UART board returned empty line")
        return DefenseCommand.model_validate(json.loads(line.decode("utf-8")))

    def close(self) -> None:
        self.port.close()


# --- HIL Bridge with Action-Delay Injection ----------------------------------------------------------------------


class HilBridge:
    """Connects a physics episode loop to either a real HIL transport, a software agent, or a latency-profile replay.

    Core guarantee (plan section 3.1):
    - In `HIL_REALTIME` mode, wall-clock RTT (`time.perf_counter()`) is measured per tick and converted into
      `delay_ticks = floor(latency_ms / (timestep_s * 1000))` physics action delay ticks injected into the loop.
      Slower hardware directly degrades defense performance.
    - In `LATENCY_PROFILE_REPLAY` mode, per-tick latency is sampled deterministically from a `LatencyProfile`
      using `(seed, trial_index)` and injected with the exact same delay queue mechanism.
    - In `SOFTWARE_FIXED` mode, optional fixed latency (`fixed_latency_ms`) is applied deterministically.
    """

    def __init__(
        self,
        *,
        mode: ExecutionMode,
        timestep_s: float,
        deadline_ms: float,
        agent: DefenseAgent | None = None,
        transport: HilTransportAdapter | None = None,
        latency_profile: LatencyProfile | None = None,
        fixed_latency_ms: float = 0.0,
        hardware_profile: HardwareProfile | None = None,
    ) -> None:
        if mode is ExecutionMode.HIL_REALTIME and transport is None:
            raise ValueError("HIL_REALTIME mode requires a HilTransportAdapter")
        if mode is not ExecutionMode.HIL_REALTIME and agent is None:
            raise ValueError(f"{mode.value} mode requires a DefenseAgent")
        if mode is ExecutionMode.LATENCY_PROFILE_REPLAY and latency_profile is None:
            raise ValueError("LATENCY_PROFILE_REPLAY mode requires a LatencyProfile")

        self.mode = mode
        self.timestep_s = timestep_s
        self.deadline_ms = deadline_ms
        self.agent = agent
        self.transport = transport
        self.latency_profile = latency_profile
        self.fixed_latency_ms = max(0.0, fixed_latency_ms)
        self.hardware_profile = hardware_profile or REFERENCE_HARDWARE_PROFILES["software_sim"]

        self._rng = np.random.default_rng(0)
        self._pending: deque[tuple[int, DefenseCommand]] = deque()
        self._last_applied = DefenseCommand(accel_cmd=(0.0, 0.0, 0.0), tick=0)
        self._needs_reset = True
        self.telemetry: list[HilStepTelemetry] = []

    def reset_episode(self, *, seed: int, trial_index: int) -> None:
        self._rng = np.random.default_rng(derive_seed(seed, "hil_latency", trial_index))
        self._pending.clear()
        self._last_applied = DefenseCommand(accel_cmd=(0.0, 0.0, 0.0), tick=0)
        self._needs_reset = True
        self.telemetry = []
        if self.agent is not None:
            self.agent.reset()

    def step(self, frame: SensorFrame) -> tuple[DefenseCommand, HilStepTelemetry]:
        """Query the controller/board, measure or sample E2E latency, and return the delayed command due at `frame.tick`."""
        timed_out = False
        if self.mode is ExecutionMode.HIL_REALTIME:
            assert self.transport is not None
            t0 = time.perf_counter()
            try:
                cmd = self.transport.exchange(frame, reset=self._needs_reset)
            except (TimeoutError, OSError):
                timed_out = True
                cmd = self._last_applied
            latency_ms = (time.perf_counter() - t0) * 1000.0
            self._needs_reset = False
        else:
            assert self.agent is not None
            cmd = self.agent.act(frame)
            if self.mode is ExecutionMode.LATENCY_PROFILE_REPLAY:
                assert self.latency_profile is not None
                latency_ms = self.latency_profile.sample_ms(self._rng)
            else:
                latency_ms = self.fixed_latency_ms

        tick_ms = self.timestep_s * 1000.0
        delay_ticks = int(math.floor(latency_ms / tick_ms)) if tick_ms > 0 else 0
        delivery_tick = frame.tick + delay_ticks
        self._pending.append((delivery_tick, cmd))

        # Apply the newest command whose delivery_tick <= current frame.tick (zero-order hold between updates)
        applied = self._last_applied
        while self._pending and self._pending[0][0] <= frame.tick:
            _, applied = self._pending.popleft()
        self._last_applied = applied

        step_tel = HilStepTelemetry(
            tick=frame.tick,
            latency_ms=round(latency_ms, 4),
            injected_delay_ticks=delay_ticks,
            deadline_missed=timed_out or (latency_ms > self.deadline_ms),
            timed_out=timed_out,
        )
        self.telemetry.append(step_tel)
        return applied, step_tel

    def recorded_latency_profile(self, name: str | None = None) -> LatencyProfile:
        """Export measured wall-clock latencies from this bridge as a replayable `LatencyProfile`."""
        if not self.telemetry:
            raise ValueError("no telemetry recorded yet")
        return LatencyProfile.from_recorded(
            name or f"{self.hardware_profile.profile_id}-recorded",
            [t.latency_ms for t in self.telemetry],
        )

    def close(self) -> None:
        if self.transport is not None:
            self.transport.close()
        if self.agent is not None:
            self.agent.close()


# --- Loopback TCP HIL Board Server (for real socket HIL testing & reference board SDK) ---------------------------


class LoopbackHilTcpServer:
    """Real loopback TCP JSON-lines board server wrapping a `DefenseAgent` with optional simulated inference delay.

    Runs in a daemon thread on `127.0.0.1:0` (ephemeral port) so tests exercise real TCP sockets, JSON framing,
    wall-clock RTT measurement, and delay-tick injection end-to-end.
    """

    def __init__(
        self,
        agent_factory: Callable[[], DefenseAgent],
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        inference_delay_s: float = 0.0,
        jitter_s: float = 0.0,
    ) -> None:
        self._agent_factory = agent_factory
        self._inference_delay_s = max(0.0, inference_delay_s)
        self._jitter_s = max(0.0, jitter_s)
        self._rng = np.random.default_rng(42)

        outer = self

        class _Handler(socketserver.StreamRequestHandler):
            def handle(self) -> None:
                agent = outer._agent_factory()
                self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                while True:
                    raw = self.rfile.readline()
                    if not raw:
                        break
                    req = json.loads(raw.decode("utf-8"))
                    if req.get("reset"):
                        agent.reset()
                    frame = SensorFrame.model_validate(req["frame"])
                    delay = outer._inference_delay_s
                    if outer._jitter_s > 0.0:
                        delay = max(0.0, delay + float(outer._rng.uniform(-outer._jitter_s, outer._jitter_s)))
                    if delay > 0.0:
                        time.sleep(delay)
                    cmd = agent.act(frame)
                    out = (json.dumps(cmd.model_dump(mode="json"), separators=(",", ":")) + "\n").encode("utf-8")
                    self.wfile.write(out)
                    self.wfile.flush()

        class _ThreadedTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self._server = _ThreadedTCPServer((host, port), _Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def address(self) -> tuple[str, int]:
        host, port = self._server.server_address
        return (str(host), int(port))

    def start(self) -> "LoopbackHilTcpServer":
        self._thread.start()
        return self

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=2.0)

    def __enter__(self) -> "LoopbackHilTcpServer":
        return self.start()

    def __exit__(self, *_: object) -> None:
        self.stop()
