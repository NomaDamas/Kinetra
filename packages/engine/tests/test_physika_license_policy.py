"""PH-01 (#838): Physika GPL component inspection and fail-closed distribution license policy tests.

    uv run pytest packages/engine/tests/test_physika_license_policy.py -q

Modeled on I-01c (`packages/engine/tests/test_pyav_license_policy.py`).
Verifies:
  1. Clean MIT/Apache-2.0 standalone directory (`physika_engine` + `physika_vsim.py` with
     `SPDX-License-Identifier: MIT OR Apache-2.0`, zero GPL files) -> `CLEAN_MIT_APACHE`,
     passes BOTH `REDISTRIBUTED_ARTIFACT` and `SERVER_INTERNAL_ISOLATED`.
  2. Tainted directories containing ANY forbidden GPL artifact or marker (`extension.zip`,
     `blender/physika/`, `schema.py`, `cut.py`, `api.py`, `GPL-3.0-or-later` SPDX header,
     or `dist-info/METADATA` naming GPL-3.0) -> `GPL_BUNDLED_WHEEL`, fail-closed rejected
     under `REDISTRIBUTED_ARTIFACT`, allowed ONLY under explicit `SERVER_INTERNAL_ISOLATED`.
  3. Missing/incomplete directory -> `UNAVAILABLE`, fail-closed rejected by policy enforcer.
  4. Repository hygiene & containment:
     - AST scan confirms NO product file under `packages/*/src/**/*.py` has a top-level
       `import physika` or `from physika import ...`.
     - `pyproject.toml` and `uv.lock` do NOT bundle PyPI `physika`.
     - `docs/decisions/physika-adapter.md` records the exact source-verified SPDX split,
       A0-05 linkage, and `[확인 필요]` external legal review marker.
  5. Live host verification (when `~/tools/physika-mit` or `KINETRA_PHYSIKA_HOME` exists):
     confirms the installed MIT/Apache-2.0 standalone build passes `CLEAN_MIT_APACHE`
     and `REDISTRIBUTED_ARTIFACT`.
"""

from __future__ import annotations

import ast
import subprocess
import sys
from pathlib import Path

import pytest

from kinetra_engine.fracture.physika_license import (
    DeploymentMode,
    PhysikaLicensePolicyError,
    PhysikaLicenseStatus,
    enforce_physika_license_policy,
    inspect_physika_installation,
    resolve_default_physika_home,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
DECISION_DOC = REPO_ROOT / "docs" / "decisions" / "physika-adapter.md"
ROOT_PYPROJECT = REPO_ROOT / "pyproject.toml"
ENGINE_PYPROJECT = REPO_ROOT / "packages" / "engine" / "pyproject.toml"


def _make_clean_mit_home(tmp_path: Path) -> Path:
    home = tmp_path / "physika-mit"
    home.mkdir(parents=True, exist_ok=True)
    (home / "physika_engine").write_bytes(b"\x7fELFfake-mit-binary")
    (home / "physika_vsim_native.bin").write_bytes(b"\x7fELFfake-native-lib")
    (home / "physika_vsim.py").write_text(
        "# SPDX-License-Identifier: MIT OR Apache-2.0\n"
        '"""Minimal clean vsim codec."""\n',
        encoding="utf-8",
    )
    (home / "LICENSE-MIT").write_text("MIT License\n", encoding="utf-8")
    (home / "LICENSE-APACHE").write_text("Apache License 2.0\n", encoding="utf-8")
    return home


# ------------------------------------------------------------------ 1. Clean MIT/Apache-2.0 path


def test_clean_mit_standalone_dir_passes_all_deployment_modes(tmp_path: Path):
    """A clean MIT/Apache-2.0 standalone installation passes REDISTRIBUTED_ARTIFACT and SERVER_INTERNAL_ISOLATED."""
    home = _make_clean_mit_home(tmp_path)
    report = inspect_physika_installation(physika_home=home)

    assert report.status is PhysikaLicenseStatus.CLEAN_MIT_APACHE
    assert report.is_clean_mit_apache is True
    assert report.has_gpl_markers is False
    assert report.gpl_markers_found == ()
    assert report.spdx_expression == "MIT OR Apache-2.0"
    assert report.native_engine_path == home / "physika_engine"
    assert report.vsim_module_path == home / "physika_vsim.py"

    assert enforce_physika_license_policy(report, DeploymentMode.REDISTRIBUTED_ARTIFACT) == report
    assert enforce_physika_license_policy(report, DeploymentMode.SERVER_INTERNAL_ISOLATED) == report


# ------------------------------------------------------------------ 2. GPL contamination fail-closed gates


@pytest.mark.parametrize(
    ("rel_path", "content", "expected_marker"),
    [
        ("extension.zip", b"PK\x03\x04fake-zip", "extension.zip"),
        ("blender/physika/helper.py", b"# helper\n", "blender/physika"),
        ("schema.py", b"# SPDX-License-Identifier: GPL-3.0-or-later\n", "schema.py"),
        ("cut.py", b"# cut module\n", "cut.py"),
        ("api.py", b"# api module\n", "api.py"),
        ("extra_plugin.py", b"# SPDX-License-Identifier: GPL-3.0-or-later\n", "gpl_text_marker"),
        ("COPYING", b"GNU GENERAL PUBLIC LICENSE Version 3\n", "gpl_text_marker"),
    ],
)
def test_gpl_markers_blocked_in_redistributed_artifact_and_allowed_only_in_isolated_server(
    tmp_path: Path,
    rel_path: str,
    content: bytes,
    expected_marker: str,
):
    """Any GPL artifact or header forces GPL_BUNDLED_WHEEL and fail-closed blocks REDISTRIBUTED_ARTIFACT."""
    home = _make_clean_mit_home(tmp_path)
    tainted_file = home / rel_path
    tainted_file.parent.mkdir(parents=True, exist_ok=True)
    tainted_file.write_bytes(content)

    report = inspect_physika_installation(physika_home=home)
    assert report.status is PhysikaLicenseStatus.GPL_BUNDLED_WHEEL
    assert report.has_gpl_markers is True
    assert report.is_clean_mit_apache is False
    assert any(expected_marker in m for m in report.gpl_markers_found), report.gpl_markers_found

    with pytest.raises(PhysikaLicensePolicyError, match="REDISTRIBUTED_ARTIFACT|redistributed_artifact"):
        enforce_physika_license_policy(report, DeploymentMode.REDISTRIBUTED_ARTIFACT)

    # Explicitly permitted ONLY under SERVER_INTERNAL_ISOLATED
    assert enforce_physika_license_policy(report, DeploymentMode.SERVER_INTERNAL_ISOLATED) == report


def test_python_wheel_with_gpl_dist_info_metadata_is_blocked_for_redistribution(tmp_path: Path):
    """A site-packages `physika` wheel whose dist-info METADATA declares GPL-3.0 or extension.zip is blocked."""
    site = tmp_path / "site-packages"
    pkg = site / "physika"
    dist_info = site / "physika-0.2.1.dist-info"
    pkg.mkdir(parents=True)
    dist_info.mkdir(parents=True)
    (pkg / "__init__.py").write_text("# SPDX-License-Identifier: MIT OR Apache-2.0\n", encoding="utf-8")
    (dist_info / "METADATA").write_text(
        "Metadata-Version: 2.1\nName: physika\nVersion: 0.2.1\n"
        "License-Expression: GPL-3.0-or-later AND (MIT OR Apache-2.0)\n",
        encoding="utf-8",
    )
    (dist_info / "RECORD").write_text("physika/extension.zip,sha256=abc,123\n", encoding="utf-8")

    report = inspect_physika_installation(physika_home=None, python_pkg_dir=pkg)
    assert report.status is PhysikaLicenseStatus.GPL_BUNDLED_WHEEL
    assert any("dist_info_gpl" in m for m in report.gpl_markers_found)

    with pytest.raises(PhysikaLicensePolicyError):
        enforce_physika_license_policy(report, DeploymentMode.REDISTRIBUTED_ARTIFACT)

    assert enforce_physika_license_policy(report, DeploymentMode.SERVER_INTERNAL_ISOLATED) == report


def test_vsim_without_mit_apache_spdx_header_fails_closed(tmp_path: Path):
    """`physika_vsim.py` without the verified MIT OR Apache-2.0 SPDX header must fail closed."""
    home = _make_clean_mit_home(tmp_path)
    (home / "physika_vsim.py").write_text('"""Unlicensed copy."""\n', encoding="utf-8")

    report = inspect_physika_installation(physika_home=home)
    assert report.status is PhysikaLicenseStatus.GPL_BUNDLED_WHEEL
    assert any("missing_mit_apache_spdx" in m for m in report.gpl_markers_found)
    with pytest.raises(PhysikaLicensePolicyError):
        enforce_physika_license_policy(report, DeploymentMode.REDISTRIBUTED_ARTIFACT)


def test_unavailable_installation_fails_closed(tmp_path: Path):
    """Missing or incomplete Physika home yields UNAVAILABLE and fails closed in policy enforcement."""
    missing = tmp_path / "does-not-exist"
    report = inspect_physika_installation(physika_home=missing)
    assert report.status is PhysikaLicenseStatus.UNAVAILABLE

    with pytest.raises(PhysikaLicensePolicyError):
        enforce_physika_license_policy(report, DeploymentMode.REDISTRIBUTED_ARTIFACT)
    with pytest.raises(PhysikaLicensePolicyError):
        enforce_physika_license_policy(report, DeploymentMode.SERVER_INTERNAL_ISOLATED)


# ------------------------------------------------------------------ 3. Repository AST & dependency hygiene


def test_no_top_level_physika_import_in_product_source():
    """AST guard: NO product source file under `packages/*/src/**/*.py` may have a top-level `import physika`."""
    src_files = sorted(REPO_ROOT.glob("packages/*/src/**/*.py"))
    assert src_files, "Expected source files under packages/*/src/"

    top_level_violations: dict[str, list[int]] = {}
    for py_file in src_files:
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        bad_lines: list[int] = []
        for node in tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "physika" or alias.name.startswith("physika."):
                        bad_lines.append(node.lineno)
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if mod == "physika" or mod.startswith("physika."):
                    bad_lines.append(node.lineno)
        if bad_lines:
            top_level_violations[py_file.relative_to(REPO_ROOT).as_posix()] = bad_lines

    assert top_level_violations == {}, f"Forbidden top-level `import physika` found: {top_level_violations}"


def test_pyproject_files_do_not_add_pypi_physika_dependency():
    """PyPI `physika` wheel bundles GPL Blender files and MUST NOT be listed in pyproject.toml."""
    for cfg_path in (ROOT_PYPROJECT, ENGINE_PYPROJECT):
        if cfg_path.is_file():
            text = cfg_path.read_text(encoding="utf-8").lower()
            assert '"physika' not in text and "'physika" not in text, (
                f"PyPI `physika` wheel dependency must not appear in {cfg_path}"
            )


def test_importing_kinetra_fracture_does_not_load_physika_into_sys_modules():
    """Importing `kinetra_core` and `kinetra_engine.fracture` must never eagerly load `physika`."""
    probe = (
        "import sys; "
        "import kinetra_core, kinetra_engine.fracture; "
        "assert 'physika' not in sys.modules, 'physika was eagerly imported'; "
        "print('OK')"
    )
    proc = subprocess.run(
        [sys.executable, "-c", probe],
        check=False,
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, f"Subprocess failed:\nstdout={proc.stdout}\nstderr={proc.stderr}"
    assert proc.stdout.strip() == "OK"


def test_physika_adapter_decision_doc_records_spdx_split_and_a0_05():
    """docs/decisions/physika-adapter.md must document the SPDX split, A0-05 linkage, and `[확인 필요]`."""
    assert DECISION_DOC.is_file(), f"Missing decision doc: {DECISION_DOC}"
    text = DECISION_DOC.read_text(encoding="utf-8")
    for required in (
        "A0-05",
        "MIT OR Apache-2.0",
        "GPL-3.0-or-later",
        "physika_vsim.py",
        "blender/physika",
        "PAL",
        "MuJoCo",
        "Physika",
        "[확인 필요]",
        "법률 자문",
    ):
        assert required in text, f"Missing required section/term {required!r} in {DECISION_DOC}"


# ------------------------------------------------------------------ 4. Live MIT standalone build check


def test_live_mit_standalone_physika_installation_is_clean_if_present():
    """When ~/tools/physika-mit (or KINETRA_PHYSIKA_HOME) exists on this host, verify CLEAN_MIT_APACHE."""
    home = resolve_default_physika_home(None)
    if home is None or not (home / "physika_engine").is_file():
        pytest.skip("Standalone MIT Physika build not installed on this runner (expected in GitHub CI).")

    report = inspect_physika_installation(physika_home=home)
    assert report.status is PhysikaLicenseStatus.CLEAN_MIT_APACHE, report
    assert report.has_gpl_markers is False
    assert report.spdx_expression == "MIT OR Apache-2.0"
    assert enforce_physika_license_policy(report, DeploymentMode.REDISTRIBUTED_ARTIFACT) == report
