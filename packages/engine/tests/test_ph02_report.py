"""PH-02 (#839): Verification tests for MIT/Apache build script and 3-planet Physika benchmark report.

    uv run pytest packages/engine/tests/test_ph02_report.py -q

Validates (unconditionally in CI without requiring ~/tools/physika-mit):
  1. `tools/physika/build_mit_engine.sh`:
     - Exists and is executable.
     - Pins `PHYSIKA_TAG="v0.2.1"` and `PHYSIKA_COMMIT="3839fdf5ff4355f6e8565391acdcc2ee122d8af1"`.
     - Verifies `SPDX-License-Identifier: MIT OR Apache-2.0` on `physika_vsim.py`.
     - Deletes `blender/` completely (`rm -rf ...blender`) strictly BEFORE running `cmake`.
     - Invokes `ctest`, generates `SHA256SUMS`, and validates `inspect_physika_installation` -> `CLEAN_MIT_APACHE`.
     - Passes `bash -n` syntax check.
  2. `docs/research/ph02-physika-benchmark.md`:
     - Exists, includes `단순화 모델(FEM 아님)`, `backend="physika_jolt_5.7.0"`, and all 3 planets (`earth`, `mars`, `moon`).
     - Zero forbidden CB-03 words (`explosive`, `blast`, `shrapnel`, `warhead`, `fuze`) and passes `guard_fracture_safety`.
     - Summary & raw per-run tables are numerically self-consistent:
       * Every Physika row has `shard_count >= 200`, `broken_count > 0`, `debris_count > 0`, `max_dust_tiles > 0`.
       * Every Physika and MuJoCo raw run row satisfies `sim_s / wall_s ≈ rtf` (within 2% rounding tolerance).
       * All 3 planets have 3 repeated runs with identical SHA-256 trajectory hashes per planet, and distinct hashes across planets.
  3. Live host verification (when `~/tools/physika-mit` or `KINETRA_PHYSIKA_HOME` is installed):
     - Runs `tools/physika/build_mit_engine.sh --verify-only --prefix <home>` and asserts exit 0 + `CLEAN_MIT_APACHE`.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path

import pytest

from kinetra_engine.fracture.deformation import FRACTURE_MODEL_LABEL, guard_fracture_safety
from kinetra_engine.fracture.physika_license import resolve_default_physika_home

REPO_ROOT = Path(__file__).resolve().parents[3]
BUILD_SCRIPT = REPO_ROOT / "tools" / "physika" / "build_mit_engine.sh"
BENCH_SCRIPT = REPO_ROOT / "tools" / "physika" / "bench_3planets.py"
BENCH_REPORT = REPO_ROOT / "docs" / "research" / "ph02-physika-benchmark.md"

PINNED_TAG = "v0.2.1"
PINNED_COMMIT = "3839fdf5ff4355f6e8565391acdcc2ee122d8af1"
CB03_FORBIDDEN_WORDS = ("explosive", "blast", "shrapnel", "warhead", "fuze")


# ------------------------------------------------------------------ 1. Build script contract


def test_build_mit_engine_script_exists_pins_commit_deletes_blender_before_cmake_and_passes_bash_n():
    assert BUILD_SCRIPT.is_file(), f"Missing MIT build script: {BUILD_SCRIPT}"
    assert os.access(BUILD_SCRIPT, os.X_OK), f"Build script must be executable: {BUILD_SCRIPT}"
    assert BENCH_SCRIPT.is_file(), f"Missing benchmark script: {BENCH_SCRIPT}"

    text = BUILD_SCRIPT.read_text(encoding="utf-8")
    assert f'PHYSIKA_TAG="{PINNED_TAG}"' in text
    assert f'PHYSIKA_COMMIT="{PINNED_COMMIT}"' in text
    assert "SPDX-License-Identifier: MIT OR Apache-2.0" in text
    assert "--prefix" in text
    assert "--verify-only" in text
    assert "ctest" in text
    assert "SHA256SUMS" in text
    assert "inspect_physika_installation" in text
    assert "CLEAN_MIT_APACHE" in text

    # Critical GPL containment ordering: `rm -rf ...blender` MUST appear strictly BEFORE `cmake -S`
    rm_match = re.search(r"rm\s+-rf\s+[^\n]*blender", text)
    cmake_match = re.search(r"cmake\s+-S\s+[^\n]*engine", text)
    assert rm_match is not None, "Build script must delete blender/ with `rm -rf`"
    assert cmake_match is not None, "Build script must configure engine/ with `cmake -S`"
    assert rm_match.start() < cmake_match.start(), (
        "GPL containment violation: `rm -rf .../blender` MUST run before `cmake -S .../engine`"
    )

    # Syntax check via bash -n
    proc = subprocess.run(
        ["bash", "-n", str(BUILD_SCRIPT)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"bash -n failed:\nstdout={proc.stdout}\nstderr={proc.stderr}"


# ------------------------------------------------------------------ 2. Benchmark report consistency & CB-03


def _parse_int(cell: str) -> int:
    return int(cell.strip().replace(",", "").strip("`"))


def _parse_float(cell: str) -> float:
    return float(cell.strip().replace(",", "").strip("`"))


def test_ph02_benchmark_report_safety_labels_and_table_consistency():
    assert BENCH_REPORT.is_file(), f"Missing PH-02 benchmark report: {BENCH_REPORT}"
    text = BENCH_REPORT.read_text(encoding="utf-8")

    # Mandatory V1 / H1 / CB-03 markers
    assert FRACTURE_MODEL_LABEL in text, f"Report missing mandatory V1 label: {FRACTURE_MODEL_LABEL}"
    assert 'backend="physika_jolt_5.7.0"' in text, "Report missing H1 backend tag"
    assert "clean_mit_apache" in text, "Report missing CLEAN_MIT_APACHE license status"

    lower_text = text.casefold()
    for bad in CB03_FORBIDDEN_WORDS:
        assert bad not in lower_text, f"Forbidden CB-03 term {bad!r} found in {BENCH_REPORT}"
    guard_fracture_safety(text, location="docs/research/ph02-physika-benchmark.md")

    # Parse raw Physika per-run rows:
    # | `physika_jolt_5.7.0` | `earth` | 1 | 216 | 511 | 50,914 | 150 | 19,538 | 3.0000 | 0.7569 | 3.964 | `4769607cf8696f02` |
    physika_rows: list[dict[str, object]] = []
    mujoco_rows: list[dict[str, object]] = []
    summary_rows: list[dict[str, object]] = []

    for line in text.splitlines():
        s = line.strip()
        if not s.startswith("|") or s.startswith("|---"):
            continue
        cells = [c.strip() for c in s.strip("|").split("|")]
        if len(cells) == 12 and cells[0] == "`physika_jolt_5.7.0`":
            physika_rows.append(
                {
                    "planet": cells[1].strip("`"),
                    "run": _parse_int(cells[2]),
                    "shards": _parse_int(cells[3]),
                    "broken": _parse_int(cells[4]),
                    "debris": _parse_int(cells[5]),
                    "dust_tiles": _parse_int(cells[6]),
                    "dust_voxels": _parse_int(cells[7]),
                    "sim_s": _parse_float(cells[8]),
                    "wall_s": _parse_float(cells[9]),
                    "rtf": _parse_float(cells[10]),
                    "hash": cells[11].strip("`"),
                }
            )
        elif len(cells) == 8 and cells[0] == "`mujoco_4.0.0`":
            mujoco_rows.append(
                {
                    "planet": cells[1].strip("`"),
                    "run": _parse_int(cells[2]),
                    "shards": _parse_int(cells[3]),
                    "sim_s": _parse_float(cells[4]),
                    "wall_s": _parse_float(cells[5]),
                    "rtf": _parse_float(cells[6]),
                    "hash": cells[7].strip("`"),
                }
            )
        elif len(cells) == 13 and any(f"(`{p}`)" in cells[0] for p in ("earth", "mars", "moon")):
            planet = next(p for p in ("earth", "mars", "moon") if f"(`{p}`)" in cells[0])
            summary_rows.append(
                {
                    "planet": planet,
                    "shards": _parse_int(cells[2]),
                    "broken": _parse_int(cells[3]),
                    "debris": _parse_int(cells[4]),
                    "dust_tiles": _parse_int(cells[5]),
                    "dust_voxels": _parse_int(cells[6]),
                    "sim_s": _parse_float(cells[7]),
                    "wall_s": _parse_float(cells[8]),
                    "rtf": _parse_float(cells[9]),
                }
            )

    # All 3 planets present in summary table with >= 200 pieces and consistent sim_s / wall_s ≈ rtf
    assert {r["planet"] for r in summary_rows} == {"earth", "mars", "moon"}
    for row in summary_rows:
        assert int(row["shards"]) >= 200, f"Expected >=200 shards, got {row}"
        assert int(row["broken"]) > 0
        assert int(row["debris"]) > 0
        assert int(row["dust_tiles"]) > 0
        assert int(row["dust_voxels"]) > 0
        expected_rtf = float(row["sim_s"]) / float(row["wall_s"])
        assert float(row["rtf"]) == pytest.approx(expected_rtf, rel=0.02), f"Summary RTF mismatch: {row}"

    # Raw Physika runs: 3 planets x 3 repeats = 9 rows
    assert len(physika_rows) == 9, f"Expected 9 raw Physika run rows, found {len(physika_rows)}"
    hashes_by_planet: dict[str, set[str]] = {"earth": set(), "mars": set(), "moon": set()}
    for row in physika_rows:
        planet = str(row["planet"])
        assert planet in hashes_by_planet
        assert int(row["shards"]) >= 200
        assert float(row["sim_s"]) >= 3.0 - 1e-6
        assert float(row["wall_s"]) > 0.0
        expected_rtf = float(row["sim_s"]) / float(row["wall_s"])
        assert float(row["rtf"]) == pytest.approx(expected_rtf, rel=0.02), f"Raw Physika RTF mismatch: {row}"
        hashes_by_planet[planet].add(str(row["hash"]))

    # Bitwise determinism within each planet (1 unique hash per planet) and physically distinct across planets
    for planet, hset in hashes_by_planet.items():
        assert len(hset) == 1, f"{planet}: expected deterministic single hash across 3 runs, got {hset}"
    all_planet_hashes = {next(iter(hset)) for hset in hashes_by_planet.values()}
    assert len(all_planet_hashes) == 3, "Expected distinct trajectory hashes across Earth, Mars, and Moon"

    # Raw MuJoCo 24-shard comparison runs: 3 planets x 3 repeats = 9 rows
    assert len(mujoco_rows) == 9, f"Expected 9 raw MuJoCo baseline rows, found {len(mujoco_rows)}"
    for row in mujoco_rows:
        assert int(row["shards"]) == 24
        expected_rtf = float(row["sim_s"]) / float(row["wall_s"])
        assert float(row["rtf"]) == pytest.approx(expected_rtf, rel=0.02), f"Raw MuJoCo RTF mismatch: {row}"


# ------------------------------------------------------------------ 3. Live --verify-only check (skipped on CI)


def test_build_mit_engine_verify_only_passes_when_installed():
    home = resolve_default_physika_home(None)
    if home is None or not (home / "physika_engine").is_file():
        pytest.skip("Standalone MIT Physika installation not present on this CI runner.")

    proc = subprocess.run(
        [str(BUILD_SCRIPT), "--verify-only", "--prefix", str(home)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"--verify-only failed:\nstdout={proc.stdout}\nstderr={proc.stderr}"
    assert "clean_mit_apache" in proc.stdout
    assert "gpl_files=0" in proc.stdout
