"""Tests for real loopback TCP HIL bridge, Serial/UART adapter contract, latency injection, and profile replay."""

from __future__ import annotations

import json
import socket
import threading

from kinetra_bench import (
    DefenseCommand,
    DefenseEpisode,
    ExecutionMode,
    HilBridge,
    LatencyProfile,
    LoopbackHilTcpServer,
    PredictiveDefenderAgent,
    REFERENCE_HARDWARE_PROFILES,
    SensorConfig,
    SensorFrame,
    SensorSuite,
    SerialUartAdapter,
    TcpJsonLinesAdapter,
    UdpJsonAdapter,
    run_benchmark,
    tier1_single_target,
)


class _InMemorySerialPort:
    """Deterministic in-memory UART line pipe simulating an Arduino/STM32 microcontroller responder."""

    def __init__(self) -> None:
        self._last_resp: bytes = b""
        self.closed = False
        self.tx_count = 0

    def write(self, data: bytes) -> int:
        self.tx_count += 1
        req = json.loads(data.decode("utf-8"))
        tgt = req.get("tgt")
        if tgt is None:
            cmd = {"accel_cmd": [0.0, 0.0, 0.0], "target_id": None, "tick": req["tick"]}
        else:
            pos = req["pos"]
            tpos = tgt["pos"]
            cmd = {
                "accel_cmd": [
                    3.0 * (tpos[0] - pos[0]),
                    3.0 * (tpos[1] - pos[1]),
                    3.0 * (tpos[2] - pos[2]),
                ],
                "target_id": tgt["id"],
                "tick": req["tick"],
            }
        self._last_resp = (json.dumps(cmd) + "\n").encode("utf-8")
        return len(data)

    def flush(self) -> None:
        pass

    def readline(self) -> bytes:
        return self._last_resp

    def close(self) -> None:
        self.closed = True


def test_loopback_tcp_hil_measures_real_rtt_and_injects_delay_ticks():
    sc = tier1_single_target()
    # Inject 25ms inference delay (> 20ms timestep_s and > 20ms deadline_ms) on real loopback TCP socket
    with LoopbackHilTcpServer(PredictiveDefenderAgent, inference_delay_s=0.025) as server:
        host, port = server.address
        adapter = TcpJsonLinesAdapter(host, port, timeout_s=1.0)
        bridge = HilBridge(
            mode=ExecutionMode.HIL_REALTIME,
            timestep_s=sc.timestep_s,
            deadline_ms=sc.control_deadline_ms,
            transport=adapter,
            hardware_profile=REFERENCE_HARDWARE_PROFILES["rpi5"],
        )
        try:
            ep = DefenseEpisode(sc, seed=1, trial_index=0)
            sensors = SensorSuite(SensorConfig.ideal(), timestep_s=sc.timestep_s, seed=1, trial_index=0)
            bridge.reset_episode(seed=1, trial_index=0)

            for _ in range(10):
                frame = sensors.observe(ep)
                cmd, tel = bridge.step(frame)
                ep.step(cmd)
                # 25ms wall-clock RTT over 20ms tick must inject >= 1 delay tick and miss 20ms deadline
                assert tel.latency_ms >= 20.0
                assert tel.injected_delay_ticks >= 1
                assert tel.deadline_missed is True

            # Export recorded latency profile for offline replay
            recorded = bridge.recorded_latency_profile("rpi5-loopback-test")
            assert recorded.badge == "measured"
            assert len(recorded.samples_ms) == 10
            assert min(recorded.samples_ms) >= 20.0
        finally:
            bridge.close()


def test_loopback_tcp_hil_fast_board_succeeds_on_tier1_monte_carlo():
    sc = tier1_single_target()
    with LoopbackHilTcpServer(PredictiveDefenderAgent, inference_delay_s=0.0) as server:
        host, port = server.address
        adapter = TcpJsonLinesAdapter(host, port, timeout_s=1.0)
        try:
            report = run_benchmark(
                sc,
                transport=adapter,
                mode=ExecutionMode.HIL_REALTIME,
                n_runs=5,
                seed=21,
                hardware_profile=REFERENCE_HARDWARE_PROFILES["jetson_orin_nano"],
                compute_degradation_delta=False,
                agent_name="jetson-loopback-predictive",
            )
            assert report.n_runs == 5
            assert report.success_rate >= 0.8
            assert report.latency.measurement_badge == "measured"
            assert report.latency.p95_ms < 20.0
            assert report.latency.deadline_miss_rate < 0.05
        finally:
            adapter.close()


def test_udp_json_adapter_roundtrip():
    sc = tier1_single_target()
    ep = DefenseEpisode(sc, seed=2, trial_index=0)
    frame = SensorSuite(SensorConfig.ideal(), timestep_s=sc.timestep_s, seed=2, trial_index=0).observe(ep)

    srv_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    srv_sock.bind(("127.0.0.1", 0))
    srv_sock.settimeout(2.0)
    host, port = srv_sock.getsockname()

    def _serve_once() -> None:
        data, addr = srv_sock.recvfrom(65535)
        req = json.loads(data.decode("utf-8"))
        parsed = SensorFrame.model_validate(req["frame"])
        cmd = PredictiveDefenderAgent().act(parsed)
        srv_sock.sendto(json.dumps(cmd.model_dump(mode="json")).encode("utf-8"), addr)
        srv_sock.close()

    t = threading.Thread(target=_serve_once, daemon=True)
    t.start()

    adapter = UdpJsonAdapter(host, port, timeout_s=1.0)
    try:
        cmd = adapter.exchange(frame, reset=True)
        assert isinstance(cmd, DefenseCommand)
        assert cmd.tick == frame.tick
        assert cmd.target_id == "tgt-00"
    finally:
        adapter.close()
        t.join(timeout=2.0)


def test_serial_uart_adapter_contract_for_mcu():
    sc = tier1_single_target()
    ep = DefenseEpisode(sc, seed=3, trial_index=0)
    frame = SensorSuite(SensorConfig.ideal(), timestep_s=sc.timestep_s, seed=3, trial_index=0).observe(ep)
    port = _InMemorySerialPort()
    adapter = SerialUartAdapter(port, baudrate=115200)

    cmd = adapter.exchange(frame, reset=True)
    assert port.tx_count == 1
    assert cmd.target_id == "tgt-00"
    assert any(abs(v) > 0.0 for v in cmd.accel_cmd)
    adapter.close()
    assert port.closed is True


def test_latency_profile_replay_is_deterministic_and_degrades_at_high_delay():
    sc = tier1_single_target()
    fast_profile = LatencyProfile(profile_name="fast-edge", mean_ms=4.0, std_ms=1.0, badge="estimate")
    slow_profile = LatencyProfile(profile_name="overloaded-mcu", mean_ms=320.0, std_ms=20.0, badge="estimate")

    rep_fast_a = run_benchmark(
        sc,
        agent=PredictiveDefenderAgent(),
        mode=ExecutionMode.LATENCY_PROFILE_REPLAY,
        n_runs=8,
        seed=99,
        latency_profile=fast_profile,
        hardware_profile=REFERENCE_HARDWARE_PROFILES["jetson_orin_nano"],
        compute_degradation_delta=False,
    )
    rep_fast_b = run_benchmark(
        sc,
        agent=PredictiveDefenderAgent(),
        mode=ExecutionMode.LATENCY_PROFILE_REPLAY,
        n_runs=8,
        seed=99,
        latency_profile=fast_profile,
        hardware_profile=REFERENCE_HARDWARE_PROFILES["jetson_orin_nano"],
        compute_degradation_delta=False,
    )
    rep_slow = run_benchmark(
        sc,
        agent=PredictiveDefenderAgent(),
        mode=ExecutionMode.LATENCY_PROFILE_REPLAY,
        n_runs=8,
        seed=99,
        latency_profile=slow_profile,
        hardware_profile=REFERENCE_HARDWARE_PROFILES["arduino_mega"],
        compute_degradation_delta=False,
    )

    assert rep_fast_a.reproducibility_hash == rep_fast_b.reproducibility_hash
    assert rep_fast_a.success_rate == rep_fast_b.success_rate
    assert rep_fast_a.latency.mean_injected_delay_ticks == 0.0
    assert rep_slow.latency.mean_injected_delay_ticks >= 12.0
    assert rep_slow.latency.deadline_miss_rate == 1.0
    assert rep_slow.efficiency.composite_score < rep_fast_a.efficiency.composite_score
