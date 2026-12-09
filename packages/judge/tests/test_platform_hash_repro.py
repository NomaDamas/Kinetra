"""A0-05a (#432): Platform hash repeatability bounds and cross-platform verdict comparison.

Runs real MuJoCo 4.0.0 simulations (no mocks, no fabricated numbers, zero gravity/liquid literals) to verify:
1. Same-seed bitwise trajectory hash repeatability across in-process repeats and independent subprocesses.
2. Thread-count sensitivity: environment thread variables (`OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`, etc.)
   for single-thread `mj_step` and `mujoco.rollout.Rollout(nthread=1, 2, 4)` batch rollouts.
3. Timestep (`dt`) sensitivity: each `dt` is bitwise repeatable with itself, changing `dt` alters both the
   trajectory hash and `PlatformTag.compute.timestep_s` (A0-05 H1/H7), and `compare_trajectories` honestly
   reports `NOT_COMPARABLE`.
4. Cross-platform difference vs committed macOS arm64 reference (`spikes/mujoco-wasm/reference/`): measures
   pre-contact and full-trajectory `max |dqpos|` and verifies zero J-02a/J-05 goal status flips across all
   23 scenarios (`pitch >= 340 deg`, `roll >= 340 deg`, `end_tilt <= 30 deg`).
5. Verdict CI repeatability & stability on J-05 `RocketCarFixture`: fixed-seed repeats yield exact
   `VerdictComparison.MATCH`, and cross-tag comparisons report `NOT_COMPARABLE` (A0-05 H2/H5).

See `docs/research/platform-hash-repro.md` for full measured numbers, container digest evidence, and
honest `[확인 필요]` boundaries.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import platform
import subprocess
import sys
from pathlib import Path

import mujoco
import mujoco.rollout as mj_rollout
import numpy as np
import pytest
from kinetra_core import (
    TrajectoryComparison,
    compare_trajectories,
)
from kinetra_engine.run.platform_tag import platform_tag

from kinetra_judge import (
    Status,
    VerdictComparison,
    compare_verdicts,
    wilson_ci,
)
from kinetra_judge.rocket_car_fixture import RocketCarFixture

REPO = Path(__file__).resolve().parents[3]
SPIKE_DIR = REPO / "spikes" / "mujoco-wasm"
REF_MANIFEST = SPIKE_DIR / "reference" / "manifest.json"
REF_QPOS = SPIKE_DIR / "reference" / "native_qpos.f64"

# Measured cross-platform bounds vs committed macOS arm64 reference (spikes/mujoco-wasm/REPORT.md 5.5 & #432):
# - Pre-contact worst on Linux x86-64: 1.734e-12 (bound 1e-9)
# - Full trajectory worst on Linux x86-64: 7.692e-4 (bound 5e-3)
CROSS_PLATFORM_PRE_CONTACT_BOUND = 1e-9
CROSS_PLATFORM_FULL_BOUND = 5e-3


def _load_gen_reference():
    spec = importlib.util.spec_from_file_location("kinetra_spike_gen_reference", SPIKE_DIR / "gen_reference.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _evaluate_j02a_rocket_conditions(qpos: np.ndarray) -> tuple[bool, float, float, float]:
    """Evaluate J-02a / J-05 style conditions (`pitch >= 340 deg`, `roll >= 340 deg`, `end_tilt <= 30 deg`) on `qpos`."""
    q = qpos[:, 3:7]
    w0, x0, y0, z0 = q[:-1, 0], q[:-1, 1], q[:-1, 2], q[:-1, 3]
    w1, x1, y1, z1 = q[1:, 0], q[1:, 1], q[1:, 2], q[1:, 3]
    dw = w0 * w1 + x0 * x1 + y0 * y1 + z0 * z1
    dx = w0 * x1 - x0 * w1 - y0 * z1 + z0 * y1
    dy = w0 * y1 + x0 * z1 - y0 * w1 - z0 * x1
    sign = np.where(dw < 0.0, -1.0, 1.0)
    dw, dx, dy = dw * sign, dx * sign, dy * sign
    dz = (w0 * z1 - x0 * y1 + y0 * x1 - z0 * w1) * sign
    vnorm = np.sqrt(dx * dx + dy * dy + dz * dz)
    ang = 2.0 * np.arctan2(vnorm, dw)
    scale = np.where(vnorm > 1e-15, ang / vnorm, 0.0)
    roll_deg = float(abs(np.degrees(np.sum(dx * scale))))
    pitch_deg = float(abs(np.degrees(np.sum(dy * scale))))

    up_z_end = float(1.0 - 2.0 * (q[-1, 1] ** 2 + q[-1, 2] ** 2))
    end_tilt_deg = float(np.degrees(np.arccos(np.clip(up_z_end, -1.0, 1.0))))
    met = (pitch_deg >= 340.0) and (roll_deg >= 340.0) and (end_tilt_deg <= 30.0)
    return met, pitch_deg, roll_deg, end_tilt_deg


def _run_rocket_xml_with_dt(gen_ref, dt: float) -> np.ndarray:
    """Run the nominal rocket car MJCF with a given integrator timestep `dt`."""
    sc0 = gen_ref.scenarios()[0]
    q0, v0 = gen_ref.initial_state(0.0)
    m = mujoco.MjModel.from_xml_string(gen_ref.MODEL_XML.read_text(encoding="utf-8"))
    m.opt.timestep = dt
    d = mujoco.MjData(m)
    m.actuator_gear[:, 2] = gen_ref.FMAX
    mujoco.mj_setConst(m, d)
    nstep = int(round(gen_ref.T_SIM / dt))
    t = np.arange(nstep) * dt
    thr = np.zeros((nstep, len(gen_ref.THRUSTER_GROUP)))
    for w in sc0["windows"]:
        on = (t >= w["ts"]) & (t < w["ts"] + w["dur"])
        for i, (_, grp) in enumerate(gen_ref.THRUSTER_GROUP):
            if grp == w["group"]:
                thr[:, i] += on * w["mag"]
    d.qpos[:] = q0
    d.qvel[:] = v0
    mujoco.mj_forward(m, d)
    q = np.empty((nstep + 1, m.nq), dtype="<f8")
    q[0] = d.qpos
    for k in range(nstep):
        d.ctrl[:] = thr[k]
        mujoco.mj_step(m, d)
        q[k + 1] = d.qpos
    return q


def test_same_platform_subprocess_hash_repeatability():
    """DoD (#432): Independent processes on the same platform produce bit-identical 23-scenario hashes."""
    code = (
        "import hashlib, sys; "
        f"sys.path.insert(0, {str(SPIKE_DIR)!r}); "
        "import gen_reference as g; "
        "m, b = g.build(); "
        "print(hashlib.sha256(b.tobytes()).hexdigest(), m['scenarios'][0]['qpos_sha256'])"
    )
    results = [
        subprocess.check_output([sys.executable, "-c", code], text=True).strip()
        for _ in range(3)
    ]
    assert len(set(results)) == 1, f"subprocess hashes diverged: {results}"
    blob_sha, nom_sha = results[0].split()
    assert len(blob_sha) == 64 and len(nom_sha) == 64


def test_thread_count_sensitivity_env_and_rollout():
    """DoD (#432): Single-thread `mj_step` is invariant to BLAS/OMP thread env vars, and `mujoco.rollout`
    with independent per-thread `MjData` matches single-thread `mj_step` bit-for-bit for nthread in (1, 2, 4)."""
    gen_ref = _load_gen_reference()

    # 1. Environment thread-count variables do not alter single-thread mj_step hashes
    code = (
        "import hashlib, sys; "
        f"sys.path.insert(0, {str(SPIKE_DIR)!r}); "
        "import gen_reference as g; "
        "sc = g.scenarios()[0]; "
        "q, _ = g.run(g.controls(sc['windows']), *g.initial_state(0.0)); "
        "print(g.sha256_bytes(q))"
    )
    env_hashes = []
    for nthreads in ("1", "2", "4"):
        env = {
            **os.environ,
            "OMP_NUM_THREADS": nthreads,
            "OPENBLAS_NUM_THREADS": nthreads,
            "MKL_NUM_THREADS": nthreads,
            "NUMEXPR_NUM_THREADS": nthreads,
        }
        env_hashes.append(subprocess.check_output([sys.executable, "-c", code], env=env, text=True).strip())
    assert len(set(env_hashes)) == 1, f"thread env vars altered trajectory hash: {env_hashes}"

    # 2. mujoco.rollout across nthread = 1, 2, 4 matches single-thread mj_step bit-for-bit on 4 scenarios
    batch_sc = gen_ref.scenarios()[:4]
    m_base, _ = gen_ref.make_model()
    state_size = mujoco.mj_stateSize(m_base, mujoco.mjtState.mjSTATE_FULLPHYSICS)
    init_states = np.zeros((len(batch_sc), state_size), dtype=np.float64)
    ctrl_batch = np.zeros((len(batch_sc), gen_ref.NSTEP, m_base.nu), dtype=np.float64)
    ref_slices = []
    for idx, sc in enumerate(batch_sc):
        q_i, v_i = gen_ref.initial_state(sc["dz"])
        d_tmp = mujoco.MjData(m_base)
        d_tmp.qpos[:] = q_i
        d_tmp.qvel[:] = v_i
        mujoco.mj_forward(m_base, d_tmp)
        mujoco.mj_getState(m_base, d_tmp, init_states[idx], mujoco.mjtState.mjSTATE_FULLPHYSICS)
        ctrl_batch[idx] = gen_ref.controls(sc["windows"])
        q_ref, _ = gen_ref.run(ctrl_batch[idx], q_i, v_i)
        ref_slices.append(q_ref[1:])

    ref_batch = np.stack(ref_slices, axis=0)
    ref_sha = hashlib.sha256(np.ascontiguousarray(ref_batch, dtype="<f8").tobytes()).hexdigest()

    for nthread in (1, 2, 4):
        datas = [mujoco.MjData(m_base) for _ in range(nthread)]
        with mj_rollout.Rollout(nthread=nthread) as roller:
            states, _ = roller.rollout(m_base, datas, init_states, ctrl_batch)
        qpos_batch = states[:, :, 1 : 1 + m_base.nq]
        batch_sha = hashlib.sha256(np.ascontiguousarray(qpos_batch, dtype="<f8").tobytes()).hexdigest()
        assert batch_sha == ref_sha, f"rollout nthread={nthread} diverged from single-thread mj_step"
        assert float(np.abs(qpos_batch - ref_batch).max()) == 0.0

    # PlatformTag records the PreviewRun single-thread contract (physics=1, solver=1)
    tag = platform_tag(m_base)
    assert tag.threads.physics == 1 and tag.threads.solver == 1


def test_dt_sensitivity_changes_hash_and_platform_tag():
    """DoD (#432): Each `dt` is bitwise repeatable with itself, changing `dt` alters trajectory & tag (H1/H7)."""
    gen_ref = _load_gen_reference()
    q_4ms_a = _run_rocket_xml_with_dt(gen_ref, 0.004)
    q_4ms_b = _run_rocket_xml_with_dt(gen_ref, 0.004)
    q_2ms_a = _run_rocket_xml_with_dt(gen_ref, 0.002)
    q_2ms_b = _run_rocket_xml_with_dt(gen_ref, 0.002)

    assert q_4ms_a.tobytes() == q_4ms_b.tobytes()
    assert q_2ms_a.tobytes() == q_2ms_b.tobytes()
    assert gen_ref.sha256_bytes(q_4ms_a) != gen_ref.sha256_bytes(q_2ms_a)

    # At common 0.004 s timestamps, changing dt causes a measurable macroscopic divergence
    pos_diff_m = float(np.linalg.norm(q_4ms_a[:, :3] - q_2ms_a[::2, :3], axis=1).max())
    assert pos_diff_m > 0.1

    # On J-05 PreviewRun, different dt values carry distinct PlatformTag.compute.timestep_s -> NOT_COMPARABLE
    nom_2ms = RocketCarFixture(timestep_s=0.002).run_nominal_trajectory()
    nom_1ms = RocketCarFixture(timestep_s=0.001).run_nominal_trajectory()
    assert nom_2ms.goal_result.status is Status.MET
    assert nom_1ms.goal_result.status is Status.MET
    assert nom_2ms.trajectory.hash != nom_1ms.trajectory.hash
    assert nom_2ms.trajectory.platform.compute.timestep_s == pytest.approx(0.002)
    assert nom_1ms.trajectory.platform.compute.timestep_s == pytest.approx(0.001)
    assert compare_trajectories(nom_2ms.trajectory, nom_1ms.trajectory) is TrajectoryComparison.NOT_COMPARABLE


def test_cross_platform_diff_and_condition_agreement_vs_committed_macos_reference():
    """DoD (#432): Re-measure 23 scenarios against committed macOS arm64 reference and compare success outcomes."""
    gen_ref = _load_gen_reference()
    stored = json.loads(REF_MANIFEST.read_text(encoding="utf-8"))
    rows, nq = stored["rows_per_scenario"], stored["nq"]
    old = np.fromfile(REF_QPOS, dtype="<f8").reshape(len(stored["scenarios"]), rows, nq)

    manifest, blob = gen_ref.build()
    new = np.frombuffer(blob.tobytes(), dtype="<f8").reshape(len(manifest["scenarios"]), rows, nq)

    same_platform = platform.platform() == stored["platform"]
    worst_pre = 0.0
    worst_full = 0.0
    flips = 0
    mac_met = 0
    cur_met = 0

    for i, (s_, m_) in enumerate(zip(stored["scenarios"], manifest["scenarios"])):
        assert s_["first_contact_step"] == m_["first_contact_step"], f"{s_['id']}: first contact step changed"
        pre = min(s_["first_contact_step"], m_["first_contact_step"])
        diff = np.abs(old[i] - new[i])
        pre_max = float(diff[:pre].max())
        full_max = float(diff.max())
        worst_pre = max(worst_pre, pre_max)
        worst_full = max(worst_full, full_max)

        em_met, *_ = _evaluate_j02a_rocket_conditions(old[i])
        el_met, *_ = _evaluate_j02a_rocket_conditions(new[i])
        mac_met += int(em_met)
        cur_met += int(el_met)
        if em_met != el_met:
            flips += 1

    if same_platform:
        assert worst_full == 0.0
        assert flips == 0
    else:
        assert worst_pre < CROSS_PLATFORM_PRE_CONTACT_BOUND
        assert worst_full < CROSS_PLATFORM_FULL_BOUND
        # Measured on Linux x86-64 vs macOS arm64: 7/23 met on both platforms, 0 flips
        assert mac_met == 7 and cur_met == 7 and flips == 0


def test_j05_verdict_ci_repeatability_and_stability():
    """DoD (#432): Fixed-seed Monte Carlo verdict & 95% Wilson CI repeat bit-for-bit on the same platform,
    and platform-tag differences are reported honestly as `NOT_COMPARABLE` (H2/H5)."""
    fixture = RocketCarFixture(n_samples=6)
    v1 = fixture.run_verdict()
    v2 = fixture.run_verdict()

    cmp_same = compare_verdicts(v1, v2)
    assert cmp_same.status is VerdictComparison.MATCH
    assert cmp_same.differs == ()
    assert v1 == v2
    assert v1.p_success is not None and v1.ci_low is not None and v1.ci_high is not None
    expected_lo, expected_hi = wilson_ci(v1.n_met, v1.n_met + v1.n_failed)
    assert (v1.ci_low, v1.ci_high) == (expected_lo, expected_hi)
    assert 0.0 <= v1.ci_low <= v1.p_success <= v1.ci_high <= 1.0

    # Different CPU/OS platform tag -> NOT_COMPARABLE (never falsely called "reproduced", H2/H5)
    other_platform = {
        **v1.platform.model_dump(mode="json"),
        "os": {"kind": "macos", "kernel_release": "24.6.0"},
        "cpu": {"architecture": "arm64", "model": "Apple M2 Pro"},
    }
    v_other = type(v1).model_validate({**v1.model_dump(mode="json"), "platform": other_platform})
    cmp_cross = compare_verdicts(v1, v_other)
    assert cmp_cross.status is VerdictComparison.NOT_COMPARABLE
    assert cmp_cross.differs == ("platform",)
