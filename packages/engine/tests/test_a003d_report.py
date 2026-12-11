"""Consistency verification tests for [A0-03d] idle-machine Godot/Jolt multi-body RTF report (#799).

Parses `docs/research/a003d-idle-jolt-rtf.md` directly and checks:
1. Required provenance metadata (issue #799, G1/V1/V3, CPU model, Godot 4.7.2 version & SHA-256,
   Jolt Physics engine setting, load average, resource_guard, honest limitations).
2. Section 3.1 summary table and Section 3.2 per-run raw table (32 rows: 8 scenes x (3 default + 1 threads-1))
   agree numerically:
   - Each default-thread scene has >= 3 raw repeats; threads-1 has >= 1 raw run.
   - Every raw run satisfies `sim_s / wall_s ≈ rtf` (within rounding tolerance of 4-decimal `wall_s`).
   - Summary median, mean, min, max, median `wall_s`, and threads-1 `rtf`/`wall_s` match the raw rows.
   - Pile scene RTF decreases monotonically from 10 -> 50 -> 100 -> 200 -> 1,000 -> 5,000 bodies.
   - Break scenes (`break-0`, `break-1000`) record 100/100 joints released.
3. Section 3.3 extra 5-repeat `pile-1000` boundary table is internally consistent (`sim_s / wall_s ≈ rtf`)
   and its combined 8-run median matches the text.
4. Section 4 comparison table cites `docs/research/a001d-idle-mujoco-rtf.md` and `a0-03a-main.json`
   accurately, and `docs/research/a003c-idle-jolt-rtf.md` links to A0-03d as measured.
"""

from __future__ import annotations

import json
import re
import statistics
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
A003D_REPORT = REPO_ROOT / "docs" / "research" / "a003d-idle-jolt-rtf.md"
A003C_REPORT = REPO_ROOT / "docs" / "research" / "a003c-idle-jolt-rtf.md"
A001D_REPORT = REPO_ROOT / "docs" / "research" / "a001d-idle-mujoco-rtf.md"
A003A_MAIN_JSON = REPO_ROOT / "spikes" / "godot-jolt" / "results" / "a0-03a-main.json"

EXPECTED_SCENES = (
    "pile-10",
    "pile-50",
    "pile-100",
    "pile-200",
    "pile-1000",
    "pile-5000",
    "break-0",
    "break-1000",
)

EXPECTED_BODIES = {
    "pile-10": 10,
    "pile-50": 50,
    "pile-100": 100,
    "pile-200": 200,
    "pile-1000": 1000,
    "pile-5000": 5000,
    "break-0": 100,
    "break-1000": 1100,
}


def _strip_md(cell: str) -> str:
    return cell.strip().strip("*").strip("`").strip()


def _parse_int(cell: str) -> int:
    return int(_strip_md(cell).replace(",", ""))


def _parse_float(cell: str) -> float:
    return float(_strip_md(cell).replace(",", ""))


def _extract_section(text: str, heading_prefix: str) -> str:
    lines = text.splitlines()
    start = None
    for idx, line in enumerate(lines):
        if line.startswith(heading_prefix):
            start = idx + 1
            break
    assert start is not None, f"Missing section heading starting with {heading_prefix!r}"
    level = len(heading_prefix.split()[0])
    out = []
    for line in lines[start:]:
        if line.startswith("#") and len(line.split()[0]) <= level:
            break
        out.append(line)
    return "\n".join(out)


def _parse_markdown_table(section_text: str) -> list[list[str]]:
    table_lines = [line for line in section_text.splitlines() if line.strip().startswith("|")]
    assert len(table_lines) >= 3, "Expected a markdown table with header, separator, and data rows"
    rows: list[list[str]] = []
    for line in table_lines[2:]:
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        rows.append(cells)
    return rows


@pytest.fixture(scope="module")
def report_text() -> str:
    assert A003D_REPORT.is_file(), f"Missing A0-03d report: {A003D_REPORT}"
    return A003D_REPORT.read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def summary_rows(report_text: str) -> dict[str, dict]:
    sec = _extract_section(report_text, "### 3.1")
    rows = _parse_markdown_table(sec)
    parsed: dict[str, dict] = {}
    for cells in rows:
        assert len(cells) == 12, f"Unexpected column count in 3.1 row: {cells}"
        label = _strip_md(cells[0])
        min_s, max_s = [s.strip() for s in cells[5].split("~")]
        parsed[label] = {
            "n_bodies": _parse_int(cells[1]),
            "repeats": _parse_int(cells[2]),
            "rtf_median": _parse_float(cells[3]),
            "rtf_mean": _parse_float(cells[4]),
            "rtf_min": float(min_s),
            "rtf_max": float(max_s),
            "wall_median": _parse_float(cells[6]),
            "t1_rtf": _parse_float(cells[7]),
            "t1_wall": _parse_float(cells[8]),
            "joints": cells[9],
            "hash_match": _strip_md(cells[10]),
            "hash_prefix": _strip_md(cells[11]),
        }
    return parsed


@pytest.fixture(scope="module")
def raw_rows(report_text: str) -> list[dict]:
    sec = _extract_section(report_text, "### 3.2")
    rows = _parse_markdown_table(sec)
    parsed: list[dict] = []
    for cells in rows:
        assert len(cells) == 12, f"Unexpected column count in 3.2 row: {cells}"
        load_match = re.fullmatch(r"([0-9]+\.[0-9]+)\s*→\s*([0-9]+\.[0-9]+)", cells[11].strip())
        assert load_match is not None, f"Invalid load average cell: {cells[11]!r}"
        parsed.append(
            {
                "label": _strip_md(cells[0]),
                "variant": _strip_md(cells[1]),
                "repeat": _parse_int(cells[2]),
                "n_bodies": _parse_int(cells[3]),
                "steps": _parse_int(cells[4]),
                "sim_s": _parse_float(cells[5]),
                "wall_s": _parse_float(cells[6]),
                "rtf": _parse_float(cells[7]),
                "build_s": _parse_float(cells[8]),
                "process_wall_s": _parse_float(cells[9]),
                "joints": cells[10].strip(),
                "load_before": float(load_match.group(1)),
                "load_after": float(load_match.group(2)),
            }
        )
    return parsed


def test_a003d_report_metadata_environment_and_honesty(report_text: str):
    for token in (
        "#799",
        "A0-03d",
        "G1",
        "V1 정직한 판정",
        "V3 한 번에 100%",
        "tacticall-rt05",
        "Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz",
        "4.7.2.stable.official.ed1daf0bf",
        "8d106cbe6144c2dc7e881d61d2429c1a8a76e6b22ef48bd5e48dcf934953f71e",
        "physics/3d/physics_engine=\"Jolt Physics\"",
        "Jolt Physics 5.5.0",
        "resource_guard.py --profile heavy",
        "~/tools/godot/",
        "a001d-idle-mujoco-rtf.md",
        "a003c-idle-jolt-rtf.md",
        "[확인 필요]",
        "`시뮬`",
        "`추정`",
    ):
        assert token in report_text, f"Missing required token {token!r} in {A003D_REPORT}"


def test_a003d_raw_runs_are_physically_and_mathematically_consistent(raw_rows: list[dict]):
    assert len(raw_rows) == len(EXPECTED_SCENES) * 4

    by_scene: dict[str, dict[str, list[dict]]] = {}
    for row in raw_rows:
        lbl = row["label"]
        var = row["variant"]
        rep = row["repeat"]
        rtf = row["rtf"]
        assert lbl in EXPECTED_BODIES
        assert row["n_bodies"] == EXPECTED_BODIES[lbl]
        assert row["steps"] == 1000
        assert row["sim_s"] == pytest.approx(2.0)
        assert row["wall_s"] > 0.0
        assert rtf > 0.0
        assert row["build_s"] > 0.0
        assert row["process_wall_s"] >= row["wall_s"]
        # Host has 8 logical cores; idle condition requires load_1m < 8.0 across all runs.
        assert 0.0 <= row["load_before"] < 8.0
        assert 0.0 <= row["load_after"] < 8.0

        # Check sim_s / wall_s matches reported rtf within 4-decimal rounding error of wall_s.
        expected_rtf = row["sim_s"] / row["wall_s"]
        rel_tol = (0.0001 / row["wall_s"]) + 1e-3
        assert rtf == pytest.approx(expected_rtf, rel=rel_tol, abs=0.005), (
            f"RTF mismatch for {lbl} {var} rep {rep}: rtf={rtf} vs sim/wall={expected_rtf:.4f}"
        )

        if lbl.startswith("break-"):
            assert row["joints"] == "100 / 100"
        else:
            assert row["joints"] == "0 / 0"

        by_scene.setdefault(lbl, {}).setdefault(var, []).append(row)

    assert set(by_scene) == set(EXPECTED_SCENES)
    for label in EXPECTED_SCENES:
        assert len(by_scene[label]["threads-default"]) == 3
        assert len(by_scene[label]["threads-1"]) == 1


def test_a003d_summary_table_matches_raw_runs_and_scales_monotonically(
    summary_rows: dict[str, dict],
    raw_rows: list[dict],
):
    assert tuple(summary_rows.keys()) == EXPECTED_SCENES

    for label in EXPECTED_SCENES:
        s = summary_rows[label]
        def_runs = [r for r in raw_rows if r["label"] == label and r["variant"] == "threads-default"]
        t1_runs = [r for r in raw_rows if r["label"] == label and r["variant"] == "threads-1"]
        assert len(def_runs) == s["repeats"] == 3
        assert len(t1_runs) == 1

        rtfs = [r["rtf"] for r in def_runs]
        walls = [r["wall_s"] for r in def_runs]

        assert s["n_bodies"] == EXPECTED_BODIES[label]
        assert s["rtf_median"] == pytest.approx(statistics.median(rtfs), abs=1e-4)
        assert s["rtf_mean"] == pytest.approx(statistics.mean(rtfs), abs=1e-4)
        assert s["rtf_min"] == pytest.approx(min(rtfs), abs=1e-4)
        assert s["rtf_max"] == pytest.approx(max(rtfs), abs=1e-4)
        assert s["wall_median"] == pytest.approx(statistics.median(walls), abs=1e-4)
        assert s["t1_rtf"] == pytest.approx(t1_runs[0]["rtf"], abs=1e-4)
        assert s["t1_wall"] == pytest.approx(t1_runs[0]["wall_s"], abs=1e-4)
        assert s["hash_match"] == "예"
        assert re.fullmatch(r"[0-9a-f]{16}", s["hash_prefix"]) is not None

    # Monotonic RTF decrease with body count across pile scenes (both default and 1-thread).
    pile_labels = ("pile-10", "pile-50", "pile-100", "pile-200", "pile-1000", "pile-5000")
    def_medians = [summary_rows[lbl]["rtf_median"] for lbl in pile_labels]
    t1_rtfs = [summary_rows[lbl]["t1_rtf"] for lbl in pile_labels]
    assert def_medians == sorted(def_medians, reverse=True)
    assert len(set(def_medians)) == len(pile_labels)
    assert t1_rtfs == sorted(t1_rtfs, reverse=True)
    assert len(set(t1_rtfs)) == len(pile_labels)


def test_a003d_extra_pile1000_boundary_table_consistent(report_text: str, raw_rows: list[dict]):
    sec = _extract_section(report_text, "### 3.3")
    rows = _parse_markdown_table(sec)
    assert len(rows) == 5

    extra_rtfs = []
    for idx, cells in enumerate(rows):
        assert len(cells) == 7
        assert _parse_int(cells[0]) == idx
        assert _parse_int(cells[1]) == 1000
        sim_s = _parse_float(cells[2])
        wall_s = _parse_float(cells[3])
        rtf = _parse_float(cells[4])
        assert sim_s == pytest.approx(2.0)
        assert rtf == pytest.approx(sim_s / wall_s, abs=1e-3)
        extra_rtfs.append(rtf)

    assert f"{statistics.median(extra_rtfs):.4f}" in sec
    assert f"{statistics.mean(extra_rtfs):.4f}" in sec

    main_p1000 = [r["rtf"] for r in raw_rows if r["label"] == "pile-1000" and r["variant"] == "threads-default"]
    combined = main_p1000 + extra_rtfs
    assert len(combined) == 8
    assert f"{statistics.median(combined):.4f}" in sec
    assert f"{statistics.mean(combined):.4f}" in sec


def test_a003d_cross_references_a001d_a003a_and_updates_a003c(
    report_text: str,
    summary_rows: dict[str, dict],
):
    assert A001D_REPORT.is_file()
    a001d_text = A001D_REPORT.read_text(encoding="utf-8")
    sec4 = _extract_section(report_text, "## 4.")
    comp_rows = _parse_markdown_table(sec4)
    assert len(comp_rows) == len(EXPECTED_SCENES)

    for cells in comp_rows:
        label = _strip_md(cells[0])
        assert label in summary_rows
        s = summary_rows[label]
        med_val = s["rtf_median"]
        t1_val = s["t1_rtf"]
        med_str = f"{med_val:.4f}"
        t1_str = f"{t1_val:.4f}"
        assert med_str in cells[2]
        assert t1_str in cells[3]

    # Key A0-01d MuJoCo figures cited in Section 4 must exist in A0-01d report.
    for mujoco_val in ("18.8405", "2.8453", "0.5443", "0.1459", "1.2640", "0.2161", "0.0362", "1.4147", "0.1790"):
        assert mujoco_val in a001d_text
        assert mujoco_val in sec4

    # Cross-platform hash match with committed A0-03a macOS arm64 JSON for shared 5 scenes.
    a003a = json.loads(A003A_MAIN_JSON.read_text(encoding="utf-8"))
    for entry in a003a["results"]:
        lbl = entry["label"]
        assert summary_rows[lbl]["hash_prefix"] == entry["runs"][0]["final_hash"][:16]

    # A0-03c report must now reference A0-03d as measured rather than blocked-only.
    a003c_text = A003C_REPORT.read_text(encoding="utf-8")
    assert "a003d-idle-jolt-rtf.md" in a003c_text
    assert "#799" in a003c_text
    assert "3.2458" in a003c_text
    assert "0.9752" in a003c_text
    assert "0.1242" in a003c_text
