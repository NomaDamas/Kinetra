"""HW-03a: joint load-case extraction from simulation runs and Monte Carlo verdict samples.

`uv run pytest packages/engine -q -k load_cases`

Hand calculations checked here (gravity read from `data/bodies` through `load_body`, never hardcoded):
- Static cantilever at rest (`test_static_load.cantilever`): wall 64 kg on ground, arm 6 kg (0.6 x 0.1 x 0.1 m) +
  tip 1 kg (0.1 m cube). At steady rest:
  * root joint: |F| = 7 g, |M| = g * (6 * 0.3 + 1 * 0.65) = 2.45 g (pure bending about +y, torsion = 0).
  * tip joint:  |F| = 1 g, |M| = 0.05 g (pure bending about +y, torsion = 0).
  Tested both welded (all 3 instances in one MuJoCo body, Newton-Euler recovery) and split (3 bodies via break_threshold),
  on Earth and on the Moon.
- Axial / shear / bending / torsion decomposition on an offset L-bracket arm with a vertical +Y/-X snap axis so
  axial, shear, bending, and torsion are simultaneously non-zero and compared against closed-form static equations.
- Rigid-body contact shock warning ("강체 접촉 모델: 과대일 수 있음"):
  * Absent on quiescent resting cantilever and free-swinging pendulum (`swing` without ground collision).
  * Present when the swinging arm releases its hinge pin (`break_threshold`) and impacts the ground.
- Monte Carlo verdict samples (`extract_verdict_load_cases`):
  * Reproduces J-01a's per-row RNG streams, applies `ground_friction` and bound project assumptions (e.g., density),
    aggregates peaks and quantiles across samples, preserves `sim` badges and deterministic canonical JSON export.
- Non-interference: attaching `JointLoadRecorder` leaves `PreviewRun`'s trajectory hash bit-for-bit identical.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest
from test_body_tree import SRC, box, instance, joint, part, project, q, snap
from test_break_runtime import BOB_KG, HANGING_KG, swing
from test_static_load import L, M_ARM, M_TIP, RHO, TIP_HALF, cantilever, newton

from kinetra_core import Badge, JointKind, Project, Unit, load_body
from kinetra_engine.run import PreviewRun
from kinetra_engine.statics import (
    DEFAULT_QUANTILES,
    LOAD_CASE_MODEL_LABEL,
    RIGID_CONTACT_SHOCK_LABEL,
    JointLoadCaseTable,
    JointLoadRecorder,
    LoadCaseSourceKind,
    LoadStatus,
    extract_load_cases,
    extract_verdict_load_cases,
)

G_EARTH = load_body("earth").gravity.value
G_MOON = load_body("moon").gravity.value
EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"


def _cantilever_project(*, root_threshold=None, tip_threshold=None, planet: str = "earth") -> Project:
    tree = cantilever(root_threshold=root_threshold, tip_threshold=tip_threshold, planet=planet)
    return Project.model_validate(
        {"design": tree.design.model_dump(mode="json"), "world": {"planet": planet}}
    )


def _quantile(stats, q_level: float) -> float:
    for entry in stats.quantiles:
        if math.isclose(entry.quantile, q_level, abs_tol=1e-12):
            return entry.value
    raise KeyError(q_level)


# --- 1. Static hand-calculation verification (DoD item 3) ------------------------------------------------------------


@pytest.mark.parametrize("planet", ["earth", "moon"])
@pytest.mark.parametrize("split", [False, True])
def test_load_cases_static_cantilever_matches_hand_calculation(planet: str, split: bool):
    """At steady rest on Earth and Moon, both welded (Newton-Euler) and split (cfrc_int) cantilever joints match
    the exact free-body shear force and bending moment from hand calculation, with `sim` badges and SI units."""
    g = load_body(planet).gravity.value
    thresh = newton(1.0e6) if split else None
    proj = _cantilever_project(root_threshold=thresh, tip_threshold=thresh, planet=planet)

    table = extract_load_cases(proj, duration_s=0.4, seed=0)

    assert table.source_kind is LoadCaseSourceKind.SINGLE_RUN
    assert table.badge is Badge.SIM
    assert table.planet == planet
    assert table.n_samples == 1
    assert table.quantiles == DEFAULT_QUANTILES
    assert LOAD_CASE_MODEL_LABEL in table.labels
    assert RIGID_CONTACT_SHOCK_LABEL not in table.labels

    expected_root_f = (M_ARM + M_TIP) * g
    expected_root_m = g * (M_ARM * (L / 2.0) + M_TIP * (L + TIP_HALF))
    expected_tip_f = M_TIP * g
    expected_tip_m = M_TIP * g * TIP_HALF

    root = table.joint("root")
    tip = table.joint("tip")
    assert root.welded is (not split)
    assert tip.welded is (not split)
    assert root.badge is Badge.SIM and tip.badge is Badge.SIM
    assert not root.rigid_contact_impact_detected
    assert not tip.rigid_contact_impact_detected
    assert root.labels == () and tip.labels == ()

    # Median (p50) is settled steady state (free of the initial 1-tick soft-contact settling transient);
    # matches exact hand calculation to < 1e-3 relative tolerance.
    assert _quantile(root.force_magnitude, 0.50) == pytest.approx(expected_root_f, rel=1e-3)
    assert _quantile(root.moment_magnitude, 0.50) == pytest.approx(expected_root_m, rel=1e-3)
    assert _quantile(root.bending_moment, 0.50) == pytest.approx(expected_root_m, rel=1e-3)
    assert _quantile(root.torsion_moment, 0.50) == pytest.approx(0.0, abs=1e-6)

    assert _quantile(tip.force_magnitude, 0.50) == pytest.approx(expected_tip_f, rel=1e-3)
    assert _quantile(tip.moment_magnitude, 0.50) == pytest.approx(expected_tip_m, rel=1e-3)
    assert _quantile(tip.bending_moment, 0.50) == pytest.approx(expected_tip_m, rel=1e-3)
    assert _quantile(tip.torsion_moment, 0.50) == pytest.approx(0.0, abs=1e-6)

    # Peak >= p99 >= p95 >= p90 >= p50 monotonicity and explicit SI units / sim badges on every channel
    for jc in (root, tip):
        for ch, expected_unit in (
            (jc.force_magnitude, Unit.N),
            (jc.axial_force, Unit.N),
            (jc.shear_force, Unit.N),
            (jc.moment_magnitude, Unit.N_M),
            (jc.bending_moment, Unit.N_M),
            (jc.torsion_moment, Unit.N_M),
        ):
            assert ch.unit is expected_unit
            assert ch.badge is Badge.SIM
            qs = [e.value for e in ch.quantiles]
            assert all(e.badge is Badge.SIM and e.unit is expected_unit for e in ch.quantiles)
            assert qs == sorted(qs)
            assert ch.peak >= qs[-1] - 1e-12

    # L0 static reference is attached and agrees with the hand calculation (with L0 estimate badge, never sim)
    assert root.static_reference is not None
    assert root.static_reference.status is LoadStatus.HANGING
    assert root.static_reference.badge is Badge.ESTIMATE
    assert root.static_reference.grade == "L0"
    assert root.static_reference.force_magnitude_n == pytest.approx(expected_root_f, rel=1e-12)
    assert root.static_reference.moment_magnitude_nm == pytest.approx(expected_root_m, rel=1e-12)


def test_load_cases_axial_shear_bending_torsion_decomposition_matches_hand_calculation():
    """An L-shaped welded assembly resting on the ground where the joint snap +Z axis is tilted 45 deg in the
    X-Z plane, and a hanging mass is offset in both +X and +Y so axial, shear, bending, and torsion are all
    strictly positive and match the hand free-body projection."""
    # Wall: 0.4 m cube (64 kg) resting on z=0, centre at (0, 0, 0.2).
    # Snap on +x face at (0.2, 0.0, 0.3) rotated +45 deg about Y:
    # local +Z in world = (sin 45, 0, cos 45) = (sqrt(2)/2, 0, sqrt(2)/2).
    theta = math.pi / 4.0
    snap_q = {"x": 0.0, "y": math.sin(theta / 2.0), "z": 0.0, "w": math.cos(theta / 2.0)}
    # Arm: 0.2 x 0.2 x 0.1 m box (4 kg at 1000 kg/m^3), placed with its COM at (0.4, 0.15, 0.3):
    # lever vector r = c - p = (0.2, 0.15, 0.0).
    # Weight F_grav = (0, 0, -m g), so reaction on arm = (0, 0, +m g), moment about p:
    # M = -(r x F_grav) = -((0.2, 0.15, 0) x (0, 0, -m g)) = (0.15 m g, -0.2 m g, 0).
    # Wait: u_hat = (s, 0, s) with s = sqrt(2)/2.
    # Axial force:   |F . u_hat| = m g * s
    # Shear force:   |F - (F . u_hat) u_hat| = m g * s
    # Torsion:       |M . u_hat| = |0.15 m g * s| = 0.15 m g * s
    # Bending:       sqrt(|M|^2 - torsion^2) = m g * sqrt(0.15^2 + 0.2^2 - (0.15 * s)^2)
    m_arm = 0.2 * 0.2 * 0.1 * RHO  # 4.0 kg
    s = math.sqrt(0.5)
    f_expected = m_arm * G_EARTH
    ax_expected = f_expected * s
    sh_expected = f_expected * s
    mx, my = 0.15 * f_expected, -0.20 * f_expected
    m_mag_expected = math.hypot(mx, my)
    tor_expected = abs(mx * s)
    ben_expected = math.sqrt(m_mag_expected**2 - tor_expected**2)

    wall_snap = snap("face", (0.2, 0.0, 0.1))
    wall_snap["orientation"] = snap_q
    arm_snap = snap("root", (-0.2, -0.15, 0.0))
    arm_snap["orientation"] = snap_q
    parts = [
        part("wall", [box("w", 0.4, 0.4, 0.4)], [wall_snap]),
        part("arm", [box("a", 0.2, 0.2, 0.1)], [arm_snap]),
    ]
    instances = [
        instance("wall", "wall", (0.0, 0.0, 0.2)),
        instance("arm", "arm", (0.4, 0.15, 0.3)),
    ]
    proj = project(parts, instances, [joint("bracket", "fixed", ("wall", "face"), ("arm", "root"))])
    table = extract_load_cases(proj, duration_s=0.4, seed=0)
    jc = table.joint("bracket")

    assert _quantile(jc.force_magnitude, 0.50) == pytest.approx(f_expected, rel=1e-3)
    assert _quantile(jc.axial_force, 0.50) == pytest.approx(ax_expected, rel=1e-3)
    assert _quantile(jc.shear_force, 0.50) == pytest.approx(sh_expected, rel=1e-3)
    assert _quantile(jc.moment_magnitude, 0.50) == pytest.approx(m_mag_expected, rel=1e-3)
    assert _quantile(jc.torsion_moment, 0.50) == pytest.approx(tor_expected, rel=1e-3)
    assert _quantile(jc.bending_moment, 0.50) == pytest.approx(ben_expected, rel=1e-3)

    # Static reference agrees with the exact same decomposition
    ref = jc.static_reference
    assert ref is not None and ref.status is LoadStatus.HANGING
    assert ref.axial_force_n == pytest.approx(ax_expected, rel=1e-12)
    assert ref.shear_force_n == pytest.approx(sh_expected, rel=1e-12)
    assert ref.torsion_moment_nm == pytest.approx(tor_expected, rel=1e-12)
    assert ref.bending_moment_nm == pytest.approx(ben_expected, rel=1e-12)


# --- 2. Rigid-body contact shock warning (DoD item 2) ----------------------------------------------------------------


def test_load_cases_rigid_contact_impact_carries_warning_and_non_impact_does_not():
    """Swinging pendulum without ground collision has no rigid-contact shock warning; when the hinge pin releases
    and the arm slams into the ground, the surviving welds receive the mandatory warning label."""
    # Case A: holding swing (arm swings smoothly, never hits ground)
    proj_smooth = swing(1.0e9, 1.0e9, 1.0e9)
    tbl_smooth = extract_load_cases(proj_smooth, duration_s=0.35)
    assert RIGID_CONTACT_SHOCK_LABEL not in tbl_smooth.labels
    for jid in ("pin", "weld-mid", "weld-tip"):
        jc = tbl_smooth.joint(jid)
        assert not jc.rigid_contact_impact_detected
        assert RIGID_CONTACT_SHOCK_LABEL not in jc.labels
    # Dynamic pendulum pull at bottom of swing exceeds static 1*m*g (approaches ~3*m*g)
    assert tbl_smooth.joint("weld-tip").force_magnitude.peak > 2.5 * BOB_KG * G_EARTH

    # Case B: pin breaks at 1.5x hanging weight -> arm drops onto ground -> huge rigid-contact shock spike
    proj_impact = swing(1.0e9, 1.0e9, 1.5 * HANGING_KG * G_EARTH)
    tbl_impact = extract_load_cases(proj_impact, duration_s=0.6)
    assert RIGID_CONTACT_SHOCK_LABEL in tbl_impact.labels
    for jid in ("weld-mid", "weld-tip"):
        jc = tbl_impact.joint(jid)
        assert jc.rigid_contact_impact_detected
        assert RIGID_CONTACT_SHOCK_LABEL in jc.labels
        assert jc.force_magnitude.peak_from_rigid_contact
        # Rigid-contact shock peak is dramatically larger than smooth swing peak
        assert jc.force_magnitude.peak > 3.0 * tbl_smooth.joint(jid).force_magnitude.peak
    # Pin broke in mid-air before impact, so its peak was NOT from rigid-body contact impact
    assert not tbl_impact.joint("pin").rigid_contact_impact_detected


# --- 3. Verdict sample aggregation (DoD item 1) ----------------------------------------------------------------------


def test_load_cases_verdict_samples_aggregate_across_draws_with_sim_badge():
    """`extract_verdict_load_cases` draws `n` Monte Carlo samples (matching J-01a's per-row streams) and aggregates
    joint peak forces, moments, and quantiles across all samples with `sim` badges."""
    base = _cantilever_project()
    # Add a bound density assumption on the cantilever material so each sample scales weight proportionally
    data = base.model_dump(mode="json")
    mat_id = data["design"]["materials"][0]["id"]
    data["assumptions"] = {
        "assumptions": [
            {
                "key": "mat_density",
                "label": "Structural material density",
                "value": q(RHO, "kg/m^3"),
                "confidence": "med",
                "distribution": {
                    "kind": "uniform",
                    "low": 800.0,
                    "high": 1400.0,
                    "badge": "estimate",
                    "source": SRC,
                },
                "binding": {
                    "kind": "material_property",
                    "material": mat_id,
                    "property": "density",
                },
            }
        ]
    }
    proj = Project.model_validate(data)

    table = extract_verdict_load_cases(proj, n=4, seed=42, duration_s=0.15)

    assert table.source_kind is LoadCaseSourceKind.VERDICT_SAMPLES
    assert table.badge is Badge.SIM
    assert table.n_samples == 4
    assert table.seed == 42
    assert "ground_friction" in table.sampled_assumptions
    assert "mat_density" in table.sampled_assumptions

    root = table.joint("root")
    assert root.n_samples == 4
    assert root.n_steps_total == 4 * round(0.15 / table.timestep_s)
    assert root.badge is Badge.SIM
    # Because density is sampled in [800, 1400], the aggregated peak exceeds the nominal 1000 kg/m^3 weight
    # and the p99 exceeds p50 across the sample ensemble
    assert _quantile(root.force_magnitude, 0.99) > _quantile(root.force_magnitude, 0.50)

    # Reproducibility: same seed and n give byte-identical canonical JSON
    again = extract_verdict_load_cases(proj, n=4, seed=42, duration_s=0.15)
    assert table.to_canonical_json() == again.to_canonical_json()


# --- 4. Deterministic JSON export, example projects, and non-interference --------------------------------------------


def test_load_cases_canonical_json_is_deterministic_and_valid():
    proj = Project.model_validate_json((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))
    t1 = extract_load_cases(proj, duration_s=0.1, seed=7)
    t2 = extract_load_cases(proj, duration_s=0.1, seed=7)

    raw1 = t1.to_canonical_json()
    raw2 = t2.to_canonical_json()
    assert raw1 == raw2

    parsed = json.loads(raw1)
    assert parsed["format"] == "kinetra.joint_load_cases.v1"
    assert parsed["badge"] == "sim"
    assert len(parsed["joints"]) == len(proj.design.joints)
    assert [j["joint_id"] for j in parsed["joints"]] == sorted(j.id for j in proj.design.joints)
    # Round-trip back into Pydantic model
    reloaded = JointLoadCaseTable.model_validate(parsed)
    assert reloaded == t1


def test_load_cases_recorder_does_not_alter_preview_run_trajectory_hash():
    """Attaching `JointLoadRecorder` is purely observational: it never changes the trajectory hash."""
    proj = Project.model_validate_json((EXAMPLES / "Project.drive-car.json").read_text(encoding="utf-8"))
    r_plain = PreviewRun(proj, run_id="plain", project_id="p", revision=0, duration_s=0.15)
    end_plain = list(r_plain)[-1]

    r_rec = PreviewRun(proj, run_id="rec", project_id="p", revision=0, duration_s=0.15)
    recorder = JointLoadRecorder(r_rec.compiled.tree, r_rec.compiled.thrust, r_rec.compiled.model)
    recorder.set_drag_medium(r_rec.compiled.drag.medium_density)
    r_rec._load_recorder = recorder
    end_rec = list(r_rec)[-1]

    assert end_plain.end.trajectory.hash == end_rec.end.trajectory.hash
    assert len(recorder.samples) == len(proj.design.joints)


def test_load_cases_validates_inputs():
    proj = _cantilever_project()
    with pytest.raises(ValueError, match="quantile"):
        extract_load_cases(proj, duration_s=0.05, quantiles=(0.5, 1.5))
    with pytest.raises(ValueError, match="n must be at least 1"):
        extract_verdict_load_cases(proj, n=0, seed=0, duration_s=0.05)
    with pytest.raises(ValueError, match="seed"):
        extract_verdict_load_cases(proj, n=1, seed=-1, duration_s=0.05)
