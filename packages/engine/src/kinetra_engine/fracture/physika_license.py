"""Physika license inspection and fail-closed distribution policy guard (PH-01, #838).

Modeled directly on I-01c (`packages/engine/tests/test_pyav_license_policy.py` and
`docs/decisions/pyav-license.md`) to keep Kinetra's redistributed artifacts 100% free
of GPL-3.0-or-later code from Physika's Blender add-on (`blender/physika/`).

Source-verified SPDX split in upstream `voyager-so/physika`:
  - `engine/` (C++ Jolt 5.7.0 solver, `physika_engine` CLI, `physika_vsim_native.bin`)
    and `physika_vsim.py`: `MIT OR Apache-2.0`.
  - `blender/physika/{schema,cut,identity,intent_v2,api}.py` and the PyPI wheel's
    bundled `extension.zip`: `GPL-3.0-or-later`.

Deployment policy (fail-closed):
  - `CLEAN_MIT_APACHE` (standalone `physika_engine` + `physika_vsim.py` + native
    helper with ZERO GPL markers): allowed in ALL deployment modes, including
    `REDISTRIBUTED_ARTIFACT`.
  - `GPL_BUNDLED_WHEEL` (any installation containing GPL markers such as
    `GPL-3.0`, `extension.zip`, `blender/physika`, `schema.py`, `cut.py`, `api.py`):
    **fail-closed rejected** (`PhysikaLicensePolicyError`) under
    `REDISTRIBUTED_ARTIFACT`; allowed ONLY under explicit
    `DeploymentMode.SERVER_INTERNAL_ISOLATED`.
  - `UNAVAILABLE`: neither native MIT installation nor Python package found.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Iterable

DEFAULT_PHYSIKA_HOME_ENV: str = "KINETRA_PHYSIKA_HOME"
DEFAULT_PHYSIKA_HOME_REL: str = "tools/physika-mit"

# Exact forbidden GPL artifacts / Blender add-on modules from voyager-so/physika
FORBIDDEN_GPL_FILENAMES: frozenset[str] = frozenset(
    {
        "extension.zip",
        "schema.py",
        "cut.py",
        "api.py",
        "identity.py",
        "intent_v2.py",
        "blender_manifest.toml",
    }
)

FORBIDDEN_GPL_PATH_SEGMENTS: tuple[str, ...] = (
    "blender/physika",
    "blender\\physika",
)

# Text markers scanned in Python headers, METADATA / LICENSE / PKG-INFO files.
# Matches GPL-2.0 / GPL-3.0 / AGPL while avoiding false positives on LGPL alone or MIT/Apache notices.
_GPL_TEXT_PATTERN = re.compile(
    r"(?:(?<![LA])GPL(?:[-_\s]?[23](?:\.0)?(?:-or-later|-only|\+)?)|GNU\s+GENERAL\s+PUBLIC\s+LICENSE)",
    re.IGNORECASE,
)

# Required clean MIT/Apache artifacts for a native standalone Physika installation
REQUIRED_NATIVE_FILES: tuple[str, ...] = (
    "physika_engine",
    "physika_vsim.py",
)

_SCANNABLE_TEXT_SUFFIXES: frozenset[str] = frozenset(
    {
        ".py",
        ".pyi",
        ".toml",
        ".txt",
        ".md",
        ".cfg",
        ".json",
        ".in",
    }
)
_SCANNABLE_EXACT_NAMES: frozenset[str] = frozenset(
    {
        "METADATA",
        "PKG-INFO",
        "LICENSE",
        "COPYING",
        "NOTICE",
        "RECORD",
    }
)
_MAX_SCAN_BYTES: int = 256 * 1024


class PhysikaLicenseStatus(StrEnum):
    """Classification of a discovered Physika installation."""

    CLEAN_MIT_APACHE = "clean_mit_apache"
    GPL_BUNDLED_WHEEL = "gpl_bundled_wheel"
    UNAVAILABLE = "unavailable"


class DeploymentMode(StrEnum):
    """Target deployment boundary for Physika license enforcement."""

    REDISTRIBUTED_ARTIFACT = "redistributed_artifact"
    SERVER_INTERNAL_ISOLATED = "server_internal_isolated"


class PhysikaLicensePolicyError(PermissionError):
    """Fail-closed exception raised when a Physika installation violates deployment license policy."""


@dataclass(frozen=True)
class PhysikaLicenseReport:
    """Audit report produced by `inspect_physika_installation`."""

    status: PhysikaLicenseStatus
    physika_home: Path | None
    python_pkg_dir: Path | None
    native_engine_path: Path | None
    vsim_module_path: Path | None
    spdx_expression: str
    gpl_markers_found: tuple[str, ...]
    scanned_files: int
    reasons: tuple[str, ...]

    @property
    def has_gpl_markers(self) -> bool:
        return bool(self.gpl_markers_found)

    @property
    def is_clean_mit_apache(self) -> bool:
        return self.status is PhysikaLicenseStatus.CLEAN_MIT_APACHE and not self.has_gpl_markers


def resolve_default_physika_home(explicit: Path | str | None = None) -> Path | None:
    """Resolve `physika_home` from explicit argument, `KINETRA_PHYSIKA_HOME`, or `~/tools/physika-mit`."""
    if explicit is not None:
        return Path(explicit).expanduser()
    env_val = os.environ.get(DEFAULT_PHYSIKA_HOME_ENV)
    if env_val:
        return Path(env_val).expanduser()
    candidate = Path.home() / DEFAULT_PHYSIKA_HOME_REL
    if candidate.is_dir():
        return candidate
    return None


def _is_scannable_text_file(path: Path) -> bool:
    if path.name in _SCANNABLE_EXACT_NAMES:
        return True
    if path.name.upper().startswith(("LICENSE", "COPYING", "NOTICE")):
        return True
    return path.suffix.lower() in _SCANNABLE_TEXT_SUFFIXES


def _iter_tree_files(root: Path) -> Iterable[Path]:
    if root.is_file():
        yield root
        return
    if not root.is_dir():
        return
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in ("__pycache__", ".git"))
        base = Path(dirpath)
        for fname in sorted(filenames):
            yield base / fname


def _scan_directory_for_gpl(root: Path) -> tuple[list[str], int]:
    """Scan a directory tree for forbidden GPL filenames, paths, wheel metadata, and SPDX markers."""
    markers: list[str] = []
    scanned = 0
    resolved_root = root.resolve()

    for file_path in _iter_tree_files(resolved_root):
        scanned += 1
        try:
            rel = file_path.relative_to(resolved_root).as_posix()
        except ValueError:
            rel = file_path.name

        fname = file_path.name
        if fname in FORBIDDEN_GPL_FILENAMES:
            markers.append(f"forbidden_file:{rel}")

        lower_rel = rel.lower()
        for seg in FORBIDDEN_GPL_PATH_SEGMENTS:
            if seg.lower() in lower_rel:
                markers.append(f"forbidden_path:{rel}")
                break

        if _is_scannable_text_file(file_path):
            try:
                raw = file_path.read_bytes()[:_MAX_SCAN_BYTES]
            except OSError:
                continue
            text = raw.decode("utf-8", errors="replace")
            if _GPL_TEXT_PATTERN.search(text):
                markers.append(f"gpl_text_marker:{rel}")

    # Also check sibling *.dist-info directories if scanning an installed site-packages python package
    parent = resolved_root.parent
    if parent.is_dir() and resolved_root.name == "physika":
        for dist_info in sorted(parent.glob("physika-*.dist-info")):
            if not dist_info.is_dir():
                continue
            for meta_file in _iter_tree_files(dist_info):
                scanned += 1
                rel = f"{dist_info.name}/{meta_file.relative_to(dist_info).as_posix()}"
                if _is_scannable_text_file(meta_file):
                    try:
                        text = meta_file.read_bytes()[:_MAX_SCAN_BYTES].decode("utf-8", errors="replace")
                    except OSError:
                        continue
                    if _GPL_TEXT_PATTERN.search(text):
                        markers.append(f"dist_info_gpl_marker:{rel}")
                    if "extension.zip" in text or "blender/physika" in text:
                        markers.append(f"dist_info_gpl_artifact:{rel}")

    return sorted(set(markers)), scanned


def _verify_vsim_mit_spdx(vsim_path: Path) -> bool:
    """Confirm `physika_vsim.py` explicitly declares `MIT OR Apache-2.0` SPDX header."""
    try:
        head = vsim_path.read_text(encoding="utf-8", errors="replace")[:512]
    except OSError:
        return False
    return "SPDX-License-Identifier: MIT OR Apache-2.0" in head


def _find_native_engine(home: Path) -> Path | None:
    for name in ("physika_engine", "physika_engine.exe"):
        candidate = home / name
        if candidate.is_file():
            return candidate
    return None


def inspect_physika_installation(
    physika_home: Path | str | None = None,
    python_pkg_dir: Path | str | None = None,
) -> PhysikaLicenseReport:
    """Inspect a Physika native directory and/or Python package directory for GPL markers.

    Parameters
    ----------
    physika_home:
        Directory containing standalone `physika_engine` + `physika_vsim.py`.
        If omitted and `python_pkg_dir` is also omitted, resolves via
        `KINETRA_PHYSIKA_HOME` or `~/tools/physika-mit`.
    python_pkg_dir:
        Optional directory of an installed `physika` Python package (e.g., from a PyPI wheel).
    """
    home_path: Path | None = None
    if physika_home is not None:
        home_path = Path(physika_home).expanduser()
    elif python_pkg_dir is None:
        home_path = resolve_default_physika_home(None)

    pkg_path: Path | None = Path(python_pkg_dir).expanduser() if python_pkg_dir is not None else None

    markers: list[str] = []
    scanned_total = 0
    reasons: list[str] = []

    native_engine: Path | None = None
    vsim_mod: Path | None = None
    native_present = False
    pkg_present = False

    if home_path is not None and home_path.is_dir():
        home_markers, home_scanned = _scan_directory_for_gpl(home_path)
        markers.extend(home_markers)
        scanned_total += home_scanned

        native_engine = _find_native_engine(home_path)
        vsim_candidate = home_path / "physika_vsim.py"
        if vsim_candidate.is_file():
            vsim_mod = vsim_candidate

        if native_engine is not None and vsim_mod is not None:
            native_present = True
            if not _verify_vsim_mit_spdx(vsim_mod):
                markers.append("missing_mit_apache_spdx:physika_vsim.py")
                reasons.append("physika_vsim.py is missing required 'SPDX-License-Identifier: MIT OR Apache-2.0' header.")
        elif home_markers:
            reasons.append(f"GPL markers found inside physika_home ({home_path}).")
        else:
            missing = [f for f in REQUIRED_NATIVE_FILES if not (home_path / f).is_file()]
            reasons.append(f"Incomplete native Physika directory ({home_path}); missing: {', '.join(missing)}.")

    if pkg_path is not None and pkg_path.exists():
        pkg_present = True
        pkg_markers, pkg_scanned = _scan_directory_for_gpl(pkg_path)
        markers.extend(pkg_markers)
        scanned_total += pkg_scanned
        if pkg_markers:
            reasons.append(f"GPL markers detected in Python physika package ({pkg_path}).")

    unique_markers = tuple(sorted(set(markers)))

    if unique_markers:
        reasons.append(
            f"Detected {len(unique_markers)} GPL/non-MIT marker(s): {', '.join(unique_markers[:8])}"
            + (" ..." if len(unique_markers) > 8 else "")
        )
        return PhysikaLicenseReport(
            status=PhysikaLicenseStatus.GPL_BUNDLED_WHEEL,
            physika_home=home_path,
            python_pkg_dir=pkg_path,
            native_engine_path=native_engine,
            vsim_module_path=vsim_mod,
            spdx_expression="GPL-3.0-or-later AND (MIT OR Apache-2.0)",
            gpl_markers_found=unique_markers,
            scanned_files=scanned_total,
            reasons=tuple(reasons),
        )

    if native_present:
        return PhysikaLicenseReport(
            status=PhysikaLicenseStatus.CLEAN_MIT_APACHE,
            physika_home=home_path,
            python_pkg_dir=pkg_path,
            native_engine_path=native_engine,
            vsim_module_path=vsim_mod,
            spdx_expression="MIT OR Apache-2.0",
            gpl_markers_found=(),
            scanned_files=scanned_total,
            reasons=("Verified standalone MIT/Apache-2.0 Physika engine + physika_vsim.py with zero GPL markers.",),
        )

    if pkg_present:
        # A Python package dir with zero GPL markers (e.g. clean custom wrapper or test fixture)
        return PhysikaLicenseReport(
            status=PhysikaLicenseStatus.CLEAN_MIT_APACHE,
            physika_home=home_path,
            python_pkg_dir=pkg_path,
            native_engine_path=native_engine,
            vsim_module_path=vsim_mod,
            spdx_expression="MIT OR Apache-2.0",
            gpl_markers_found=(),
            scanned_files=scanned_total,
            reasons=("Verified Python physika package directory with zero GPL markers.",),
        )

    if not reasons:
        reasons.append("No Physika native installation or Python package found.")

    return PhysikaLicenseReport(
        status=PhysikaLicenseStatus.UNAVAILABLE,
        physika_home=home_path,
        python_pkg_dir=pkg_path,
        native_engine_path=None,
        vsim_module_path=None,
        spdx_expression="NONE",
        gpl_markers_found=(),
        scanned_files=scanned_total,
        reasons=tuple(reasons),
    )


def enforce_physika_license_policy(
    report: PhysikaLicenseReport,
    deployment_mode: DeploymentMode = DeploymentMode.REDISTRIBUTED_ARTIFACT,
) -> PhysikaLicenseReport:
    """Fail-closed enforcement of Kinetra's Physika GPL containment policy (PH-01).

    Rules:
      - `CLEAN_MIT_APACHE`: allowed for all deployment modes (`REDISTRIBUTED_ARTIFACT`
        and `SERVER_INTERNAL_ISOLATED`).
      - `GPL_BUNDLED_WHEEL`: **always rejected** (`PhysikaLicensePolicyError`) under
        `REDISTRIBUTED_ARTIFACT`; permitted ONLY under explicit
        `DeploymentMode.SERVER_INTERNAL_ISOLATED`.
      - `UNAVAILABLE`: rejected (`PhysikaLicensePolicyError`) because no verified
        installation is available to execute.
    """
    if not isinstance(deployment_mode, DeploymentMode):
        raise PhysikaLicensePolicyError(
            f"Invalid deployment_mode {deployment_mode!r}; expected DeploymentMode enum (fail-closed)."
        )

    if report.status is PhysikaLicenseStatus.CLEAN_MIT_APACHE and not report.has_gpl_markers:
        return report

    if report.status is PhysikaLicenseStatus.GPL_BUNDLED_WHEEL:
        if deployment_mode is DeploymentMode.SERVER_INTERNAL_ISOLATED:
            return report
        marker_preview = ", ".join(report.gpl_markers_found[:6]) or "gpl_marker_detected"
        raise PhysikaLicensePolicyError(
            "Fail-closed Physika license policy rejection: GPL-3.0-or-later / Blender add-on "
            f"components ({marker_preview}) are forbidden in deployment_mode={deployment_mode.value!r}. "
            "Use a clean MIT/Apache-2.0 standalone engine build (KINETRA_PHYSIKA_HOME) or explicitly "
            "isolate execution under DeploymentMode.SERVER_INTERNAL_ISOLATED."
        )

    detail = "; ".join(report.reasons) if report.reasons else "Physika installation unavailable."
    raise PhysikaLicensePolicyError(
        f"Physika installation is unavailable (status={report.status.value}): {detail}"
    )


__all__ = [
    "DEFAULT_PHYSIKA_HOME_ENV",
    "DEFAULT_PHYSIKA_HOME_REL",
    "FORBIDDEN_GPL_FILENAMES",
    "FORBIDDEN_GPL_PATH_SEGMENTS",
    "REQUIRED_NATIVE_FILES",
    "DeploymentMode",
    "PhysikaLicensePolicyError",
    "PhysikaLicenseReport",
    "PhysikaLicenseStatus",
    "enforce_physika_license_policy",
    "inspect_physika_installation",
    "resolve_default_physika_home",
]
