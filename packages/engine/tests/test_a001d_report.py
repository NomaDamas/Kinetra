"""Consistency & live MuJoCo 4.0 verification tests for [A0-01d] idle multi-body RTF re-measurement (#332).

Checks:
1. Research report (`docs/research/a001d-idle-mujoco-rtf.md`) and spike report (`spikes/mujoco-limits/REPORT.md`)
   exist, record hardware specs, load average (< logical cores), H1 8-component PlatformTag, seed 0,
   10/50/100/200/1,000/5,000 body measurements, settled-phase measurements, break-1000 completion,
   value badges (`시뮬`, `추정`, `인용`), and honest `[확인 필요]` markers without fabricating omitted platforms.
2. Live MuJoCo 4.0.0 multi-body scaling run on the current host (10 / 50 / 100 / 200 bodies, seed 0,
   planet loaded exclusively via `kinetra_core.load_body("earth")` — zero hardcoded gravity/liquid literals)
   produces finite states, positive wall & CPU RTF, monotonic scaling direction, 8-component H1 `PlatformTag`,
   and bit-identical SHA-256 trajectory hashes across 2 fresh repeats.
3. Live `spikes/mujoco-limits/scale.py` drop vs. post-drop settled phase smoke check on a small scene
   confirms both phases run cleanly, record contacts, and repeat bit-for-bit with seed 0.
"""

from __future__ import annotations

import hashlib
import importlib.util
import re
import time
from pathlib import Path

import mujoco
import numpy as np
import pytest

from kinetra_core import PlatformTag, load_body
from kinetra_engine.open_world_budget import (
    BenchmarkSceneSpec,
    SceneKind,
    run_mujoco_multibody_benchmark,
)
from kinetra_engine.run.platform_tag import platform_tag

REPO_ROOT = Path(__file__).resolve().parents[3]
REPORT_PATH = REPO_ROOT / "docs" / "research" / "a001d-idle-mujoco-rtf.md"
SPIKE_REPORT_PATH = REPO_ROOT / "spikes" / "mujoco-limits" / "REPORT.md"
SCALE_SCRIPT_PATH = REPO_ROOT / "spikes" / "mujoco-limits" / "scale.py"


def _load_scale_module():
    spec = importlib.util.spec_from_file_location("kinetra_spike_scale_a001d", SCALE_SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_a001d_report_structure_platform_tag_and_honesty_markers():
    assert REPORT_PATH.is_file(), f"Missing A0-01d report: {REPORT_PATH}"
    text = REPORT_PATH.read_text(encoding="utf-8")

    # Issue, goal, and verbatim core value citation
    assert "#332" in text
    assert "A0-01d" in text
    assert "G1" in text
    assert "V1 정직한 판정" in text

    # Hardware, OS, load average, and H1 8-component PlatformTag fields
    for token in (
        "tacticall-rt05",
        "i7-7700",
        "load_1m",
        "PlatformTag",
        "image_digest",
        "artifact_hash",
        "core_build",
        "mujoco",
        "4.0.0",
        "seed=0",
        "rtf_wall",
        "rtf_cpu",
        "[확인 필요]",
        "`시뮬`",
        "`추정`",
        "`인용`",
    ):
        assert token in text, f"Expected token {token!r} in {REPORT_PATH}"

    # All required body counts and scenarios present
    for scenario in (
        "`pile-10`",
        "`pile-50`",
        "`pile-100`",
        "`pile-200`",
        "`break-0`",
        "`pile-1000`",
        "`break-1000`",
        "`pile-5000`",
        "`a001d-m05-pile-10`",
        "`a001d-m05-pile-50`",
        "`a001d-m05-pile-100`",
        "`a001d-m05-pile-200`",
        "`a001d-m05-pile-1000`",
        "`a001d-m05-break100-pile1000`",
        "`a001d-m05-pile-5000`",
    ):
        assert scenario in text, f"Missing scenario row {scenario!r} in {REPORT_PATH}"

    # Settled phase section and A0-05 threshold comparison present
    assert "정착(안정화) 이후 배속" in text
    assert "A0-05 문턱 대조" in text
    assert "100/100" in text

    # Verify reported scale.py 10/50/100/200 RTF values decrease monotonically with body count
    def _extract_first_rtf(label: str) -> float:
        pattern = re.compile(rf"\|\s*`{re.escape(label)}`\s*\|[^\n]*\|\s*\*\*([0-9]+\.[0-9]+)\s*/")
        m = pattern.search(text)
        assert m is not None, f"Could not parse RTF for {label} in {REPORT_PATH}"
        return float(m.group(1))

    r10 = _extract_first_rtf("pile-10")
    r50 = _extract_first_rtf("pile-50")
    r100 = _extract_first_rtf("pile-100")
    r200 = _extract_first_rtf("pile-200")
    assert r10 > r50 > r100 > r200 > 0.0


def test_a001d_spike_report_contains_idle_comparison_section():
    assert SPIKE_REPORT_PATH.is_file()
    text = SPIKE_REPORT_PATH.read_text(encoding="utf-8")
    assert "## A0-01d." in text
    assert "#332" in text
    assert "docs/research/a001d-idle-mujoco-rtf.md" in text
    assert "pile-10" in text and "pile-200" in text and "pile-1000" in text and "pile-5000" in text
    assert "break-1000" in text
    assert "정착(안정화) 이후 배속" in text


@pytest.fixture(scope="module")
def live_multibody_scaling():
    """Run live MuJoCo 4.0.0 multi-body scaling across 10/50/100/200 bodies (seed 0, 2 repeats)."""
    earth = load_body("earth")
    assert earth.id == "earth"
    measurements = {}
    for n in (10, 50, 100, 200):
        spec = BenchmarkSceneSpec(
            label=f"a001d-live-pile-{n}",
            scene_kind=SceneKind.PILE,
            planet="earth",
            n_bodies=n,
            seed=0,
            repeats=2,
            steps_target=50,
            hash_every_steps=10,
            wall_cap_s=30.0,
        )
        measurements[n] = run_mujoco_multibody_benchmark(spec)
    return measurements


def test_a001d_live_mujoco_scaling_h1_platform_tag_and_determinism(live_multibody_scaling):
    tags = []
    for n in (10, 50, 100, 200):
        m = live_multibody_scaling[n]
        assert m.deterministic_match is True
        assert len(m.runs) == 2
        assert all(r.finite for r in m.runs)
        assert all(r.warnings_count == 0 for r in m.runs)
        assert all(r.n_bodies_total == n for r in m.runs)
        assert all(r.steps_completed == 50 for r in m.runs)
        assert m.rtf_wall_median > 0.0
        assert m.rtf_cpu_median > 0.0
        assert m.host_load_before.cores_logical >= 1
        assert m.host_load_after.load_1m >= 0.0

        tag = m.platform
        assert isinstance(tag, PlatformTag)
        assert tag.engine.name == "mujoco"
        assert tag.engine.version.startswith("4.")
        assert tag.threads.physics == 1 and tag.threads.solver == 1
        assert tag.compute.timestep_s == pytest.approx(0.002)
        tags.append(tag)

    # All 4 scenes run in the same process must carry an identical H1 8-component PlatformTag
    assert all(t == tags[0] for t in tags[1:])

    # 10 bodies must run strictly faster than 200 bodies on real MuJoCo
    assert live_multibody_scaling[10].rtf_wall_median > live_multibody_scaling[200].rtf_wall_median
    assert live_multibody_scaling[10].rtf_cpu_median > live_multibody_scaling[200].rtf_cpu_median
    assert live_multibody_scaling[200].runs[0].ncon_max > live_multibody_scaling[10].runs[0].ncon_max


def test_a001d_scale_script_drop_and_settled_phase_repeat_deterministically():
    """Verify spikes/mujoco-limits/scale.py drop + settled phase runs cleanly and repeats bit-for-bit."""
    scale = _load_scale_module()
    hashes = []
    for _ in range(2):
        rng = np.random.default_rng(0)
        xml = scale.build_xml("pile", 10, rng, 0.002, "Euler")
        model = mujoco.MjModel.from_xml_string(xml)
        data = mujoco.MjData(model)
        vrng = np.random.default_rng(1)
        for i in range(model.njnt):
            if model.jnt_type[i] == mujoco.mjtJoint.mjJNT_FREE and i < 10:
                adr = model.jnt_dofadr[i]
                data.qvel[adr : adr + 2] = vrng.uniform(-0.3, 0.3, 2)
        mujoco.mj_forward(model, data)

        tag = platform_tag(model)
        assert tag.engine.name == "mujoco"
        assert tag.engine.version == mujoco.__version__

        t0 = time.perf_counter()
        mujoco.mj_step(model, data, nstep=250)  # 0.5 s drop
        w_drop = time.perf_counter() - t0
        assert w_drop > 0.0
        assert data.ncon > 0

        t1 = time.perf_counter()
        mujoco.mj_step(model, data, nstep=100)  # 0.2 s post-drop window
        w_settled = time.perf_counter() - t1
        assert w_settled > 0.0
        assert np.isfinite(data.qpos).all()
        hashes.append(hashlib.sha256(data.qpos.tobytes()).hexdigest())

    assert hashes[0] == hashes[1]
