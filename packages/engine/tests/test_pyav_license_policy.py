"""I-01c (#490): PyAV wheel GPL component inspection and distribution license policy guard.

    uv run pytest packages/engine/tests/test_pyav_license_policy.py -q

Verifies:
1. Actual installed PyAV (`av`) wheel inspection: reads `av.library_versions`, bundled shared
   libraries (`av.libs/` or `.dylibs`), and `avcodec_license()` / `avcodec_configuration()`
   symbols directly from the installed library without mocking.
2. Distribution policy gate (fail-closed):
   - Any wheel exposing `--enable-gpl`, `--enable-nonfree`, `--enable-libx264`, `--enable-libx265`,
     or bundling `libx264*` / `libx265*` shared libraries MUST be rejected for
     `redistributed_artifact` targets (installers, container images, local bundles).
   - `dev_local` and `internal_hosted_service` targets are allowed only while non-redistribution
     is enforced and the GPL component is honestly declared in `assets/LEDGER.csv`.
   - Clean LGPL-only builds (no GPL flags/libs) and PyAV-absent PCM-only builds pass
     `redistributed_artifact`.
3. Repository hygiene & containment:
   - `assets/LEDGER.csv` records `dep-av-18.1.0` with an honest compound SPDX expression naming
     both `LGPL-2.1-or-later` and `GPL-2.0-or-later` (not BSD-3-Clause alone).
   - `docs/decisions/pyav-license.md` exists, documents all three distribution paths, records
     the founder-approved server-only internal service decision (GPL wheel never shipped to clients),
     exact `av.library_versions` and FFmpeg build flags, disclaims legal advice, and retains
     `[확인 필요]` for external legal review.
   - Static AST guard: no product source file under `packages/*/src/` outside the allowlisted
     STT decoder (`packages/engine/src/kinetra_engine/stt/transcriber.py`) may import `av`.
   - Runtime isolation guard: importing `kinetra_core`, `kinetra_engine`, and `kinetra_engine.stt`
     in a fresh Python subprocess must NOT eagerly load `av` into `sys.modules`.
"""

from __future__ import annotations

import ast
import csv
import ctypes
import subprocess
import sys
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import Iterable

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
LEDGER_PATH = REPO_ROOT / "assets" / "LEDGER.csv"
DECISION_DOC = REPO_ROOT / "docs" / "decisions" / "pyav-license.md"
ENGINE_PYPROJECT = REPO_ROOT / "packages" / "engine" / "pyproject.toml"

# Product source files allowed to import `av` under the founder-approved server-only internal service policy.
ALLOWED_AV_IMPORT_FILES = frozenset(
    {
        "packages/engine/src/kinetra_engine/stt/transcriber.py",
    }
)

FORBIDDEN_REDIST_FLAGS = frozenset(
    {
        "--enable-gpl",
        "--enable-nonfree",
        "--enable-libx264",
        "--enable-libx265",
        "--enable-libxvid",
    }
)

FORBIDDEN_REDIST_LIB_PREFIXES = (
    "libx264",
    "libx265",
    "libxvidcore",
)

FORBIDDEN_REDIST_CODECS = frozenset({"libx264", "libx264rgb", "libx265"})


class DistributionTarget(str, Enum):
    DEV_LOCAL = "dev_local"
    INTERNAL_HOSTED_SERVICE = "internal_hosted_service"
    REDISTRIBUTED_ARTIFACT = "redistributed_artifact"


@dataclass(frozen=True)
class PyavWheelInspection:
    av_installed: bool
    av_version: str | None
    library_versions: dict[str, tuple[int, int, int]]
    avcodec_license: str | None
    avcodec_configuration: str | None
    bundled_shared_libs: tuple[str, ...]
    gpl_codecs_present: tuple[str, ...]

    @property
    def config_flags(self) -> tuple[str, ...]:
        if not self.avcodec_configuration:
            return ()
        return tuple(self.avcodec_configuration.split())

    @property
    def forbidden_flags_present(self) -> tuple[str, ...]:
        return tuple(sorted(f for f in self.config_flags if f in FORBIDDEN_REDIST_FLAGS))

    @property
    def forbidden_libs_present(self) -> tuple[str, ...]:
        found = [
            name
            for name in self.bundled_shared_libs
            if any(name.startswith(prefix) for prefix in FORBIDDEN_REDIST_LIB_PREFIXES)
        ]
        return tuple(sorted(found))

    @property
    def has_gpl_components(self) -> bool:
        if not self.av_installed:
            return False
        lic = (self.avcodec_license or "").upper()
        # Note: "LGPL" contains substring "GPL", so match standalone GPL token.
        gpl_in_license = "LGPL" not in lic and "GPL" in lic
        return bool(
            gpl_in_license
            or self.forbidden_flags_present
            or self.forbidden_libs_present
            or self.gpl_codecs_present
        )


@dataclass(frozen=True)
class PolicyEvaluation:
    target: DistributionTarget
    allowed: bool
    reasons: tuple[str, ...]


def _find_bundled_libs_dir(av_module_file: Path) -> Path | None:
    site_dir = av_module_file.resolve().parent.parent
    candidates = [
        site_dir / "av.libs",  # manylinux auditwheel
        av_module_file.resolve().parent / ".dylibs",  # macOS delocate
        site_dir / "av.libs.d",
    ]
    for candidate in candidates:
        if candidate.is_dir():
            return candidate
    return None


def _read_avcodec_symbols(libs_dir: Path | None) -> tuple[str | None, str | None]:
    if libs_dir is None:
        return None, None
    patterns = ("libavcodec*.so*", "libavcodec*.dylib", "avcodec*.dll")
    for pat in patterns:
        matches = sorted(libs_dir.glob(pat))
        if matches:
            lib = ctypes.CDLL(str(matches[0]))
            lib.avcodec_license.restype = ctypes.c_char_p
            lib.avcodec_configuration.restype = ctypes.c_char_p
            lic = lib.avcodec_license()
            cfg = lib.avcodec_configuration()
            return (
                lic.decode("utf-8", errors="replace") if lic else None,
                cfg.decode("utf-8", errors="replace") if cfg else None,
            )
    return None, None


def inspect_installed_pyav() -> PyavWheelInspection:
    """Inspect the currently installed PyAV wheel without mocks."""
    try:
        import av
    except ImportError:
        return PyavWheelInspection(
            av_installed=False,
            av_version=None,
            library_versions={},
            avcodec_license=None,
            avcodec_configuration=None,
            bundled_shared_libs=(),
            gpl_codecs_present=(),
        )

    libs_dir = _find_bundled_libs_dir(Path(av.__file__))
    bundled = (
        tuple(sorted(p.name for p in libs_dir.iterdir() if p.is_file()))
        if libs_dir is not None
        else ()
    )
    avcodec_lic, avcodec_cfg = _read_avcodec_symbols(libs_dir)
    gpl_codecs = tuple(sorted(c for c in av.codecs_available if c in FORBIDDEN_REDIST_CODECS))
    lib_versions = {k: tuple(int(x) for x in v) for k, v in av.library_versions.items()}
    return PyavWheelInspection(
        av_installed=True,
        av_version=av.__version__,
        library_versions=lib_versions,
        avcodec_license=avcodec_lic,
        avcodec_configuration=avcodec_cfg,
        bundled_shared_libs=bundled,
        gpl_codecs_present=gpl_codecs,
    )


def evaluate_distribution_policy(
    inspection: PyavWheelInspection,
    target: DistributionTarget,
    *,
    ledger_declares_gpl: bool = True,
) -> PolicyEvaluation:
    """Fail-closed policy gate for PyAV wheel distribution."""
    if not inspection.av_installed:
        return PolicyEvaluation(
            target=target,
            allowed=True,
            reasons=("PyAV is not installed (PCM-only or external decoder path); no GPL wheel bundled.",),
        )

    reasons: list[str] = []
    if inspection.has_gpl_components:
        if inspection.forbidden_flags_present:
            reasons.append(f"GPL/nonfree FFmpeg flags present: {', '.join(inspection.forbidden_flags_present)}")
        if inspection.forbidden_libs_present:
            reasons.append(f"GPL shared libraries bundled: {', '.join(inspection.forbidden_libs_present)}")
        if inspection.gpl_codecs_present:
            reasons.append(f"GPL codecs registered in libavcodec: {', '.join(inspection.gpl_codecs_present)}")
        if not ledger_declares_gpl:
            reasons.append("assets/LEDGER.csv does not declare GPL component for installed PyAV wheel.")

    if target is DistributionTarget.REDISTRIBUTED_ARTIFACT:
        if inspection.has_gpl_components:
            return PolicyEvaluation(target=target, allowed=False, reasons=tuple(reasons))
        return PolicyEvaluation(
            target=target,
            allowed=True,
            reasons=("PyAV wheel contains no GPL/nonfree flags, codecs, or bundled GPL shared libraries.",),
        )

    # DEV_LOCAL or INTERNAL_HOSTED_SERVICE: permitted only if ledger honestly discloses GPL status.
    if inspection.has_gpl_components and not ledger_declares_gpl:
        return PolicyEvaluation(target=target, allowed=False, reasons=tuple(reasons))
    return PolicyEvaluation(
        target=target,
        allowed=True,
        reasons=tuple(reasons) if reasons else ("Clean PyAV build permitted for non-redistributed use.",),
    )


def _find_av_importers(paths: Iterable[Path]) -> dict[str, list[int]]:
    hits: dict[str, list[int]] = {}
    for py_file in sorted(paths):
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        lines: list[int] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "av" or alias.name.startswith("av."):
                        lines.append(node.lineno)
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if mod == "av" or mod.startswith("av."):
                    lines.append(node.lineno)
        if lines:
            rel = py_file.relative_to(REPO_ROOT).as_posix()
            hits[rel] = sorted(set(lines))
    return hits


def _load_ledger_row(asset_id: str) -> dict[str, str]:
    with LEDGER_PATH.open("r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            if row["에셋 ID"] == asset_id:
                return row
    raise AssertionError(f"{asset_id} not found in {LEDGER_PATH}")


# ------------------------------------------------------------------ 1. Live wheel inspection


def test_installed_pyav_wheel_inspection_records_actual_ffmpeg_config():
    """Inspect the real installed PyAV wheel and confirm all 7 FFmpeg libs + config symbols are readable."""
    info = inspect_installed_pyav()
    assert info.av_installed is True
    assert info.av_version is not None
    expected_libs = {
        "libavutil",
        "libavcodec",
        "libavformat",
        "libavdevice",
        "libavfilter",
        "libswscale",
        "libswresample",
    }
    assert expected_libs.issubset(info.library_versions.keys())
    for lib_name in expected_libs:
        ver = info.library_versions[lib_name]
        assert len(ver) == 3 and all(part >= 0 for part in ver)

    assert info.avcodec_license is not None
    assert info.avcodec_configuration is not None
    assert "--enable-version3" in info.config_flags


def test_installed_pyav_wheel_gpl_components_block_redistribution():
    """Current pinned PyAV 18.1.0 wheel links libx264/libx265 and MUST fail-closed on redistribution."""
    info = inspect_installed_pyav()
    assert info.av_installed is True
    # Confirm the actual wheel links libx264/libx265 even though --enable-gpl is absent.
    assert "--enable-gpl" not in info.config_flags
    assert "--enable-libx264" in info.config_flags
    assert "--enable-libx265" in info.config_flags
    assert any(name.startswith("libx264") for name in info.bundled_shared_libs)
    assert any(name.startswith("libx265") for name in info.bundled_shared_libs)
    assert info.has_gpl_components is True

    redist = evaluate_distribution_policy(info, DistributionTarget.REDISTRIBUTED_ARTIFACT)
    assert redist.allowed is False
    assert any("libx264" in r for r in redist.reasons)
    assert any("libx265" in r for r in redist.reasons)

    # Non-redistributed targets are allowed only when LEDGER.csv discloses GPL honestly.
    dev_ok = evaluate_distribution_policy(info, DistributionTarget.DEV_LOCAL, ledger_declares_gpl=True)
    assert dev_ok.allowed is True
    hosted_ok = evaluate_distribution_policy(
        info, DistributionTarget.INTERNAL_HOSTED_SERVICE, ledger_declares_gpl=True
    )
    assert hosted_ok.allowed is True

    # Undisclosed GPL fails even for dev/internal targets.
    undisclosed = evaluate_distribution_policy(info, DistributionTarget.DEV_LOCAL, ledger_declares_gpl=False)
    assert undisclosed.allowed is False


# ------------------------------------------------------------------ 2. Policy gate matrix (clean & GPL variants)


def test_policy_gate_allows_lgpl_only_pyav_build_for_redistribution():
    """An LGPL-only custom PyAV build (no libx264/libx265, no --enable-gpl) passes redistribution gate."""
    clean_lgpl = PyavWheelInspection(
        av_installed=True,
        av_version="18.1.0+lgpl",
        library_versions={"libavcodec": (62, 28, 102), "libavformat": (62, 12, 102)},
        avcodec_license="LGPL version 3 or later",
        avcodec_configuration="--disable-static --enable-shared --enable-version3 --enable-libopus --enable-libmp3lame",
        bundled_shared_libs=("libavcodec.so.62", "libavformat.so.62", "libopus.so.0", "libmp3lame.so.0"),
        gpl_codecs_present=(),
    )
    assert clean_lgpl.has_gpl_components is False
    res = evaluate_distribution_policy(clean_lgpl, DistributionTarget.REDISTRIBUTED_ARTIFACT)
    assert res.allowed is True


def test_policy_gate_allows_pcm_only_path_without_pyav():
    """Removing PyAV completely (PCM/wave/scipy or soundfile path) passes redistribution gate."""
    no_pyav = PyavWheelInspection(
        av_installed=False,
        av_version=None,
        library_versions={},
        avcodec_license=None,
        avcodec_configuration=None,
        bundled_shared_libs=(),
        gpl_codecs_present=(),
    )
    assert no_pyav.has_gpl_components is False
    res = evaluate_distribution_policy(no_pyav, DistributionTarget.REDISTRIBUTED_ARTIFACT)
    assert res.allowed is True


@pytest.mark.parametrize(
    ("lic", "cfg", "libs", "codecs"),
    [
        ("GPL version 2 or later", "--enable-gpl --enable-shared", ("libavcodec.so.62",), ()),
        ("LGPL version 3 or later", "--enable-version3 --enable-nonfree", ("libavcodec.so.62",), ()),
        ("LGPL version 3 or later", "--enable-version3", ("libavcodec.so.62", "libx264.so.165"), ()),
        ("LGPL version 3 or later", "--enable-version3", ("libavcodec.so.62",), ("libx265",)),
    ],
)
def test_policy_gate_blocks_any_gpl_or_nonfree_signal(lic, cfg, libs, codecs):
    """Any single GPL/nonfree indicator (license string, flag, bundled .so, or codec) blocks redistribution."""
    tainted = PyavWheelInspection(
        av_installed=True,
        av_version="18.1.0",
        library_versions={"libavcodec": (62, 28, 102)},
        avcodec_license=lic,
        avcodec_configuration=cfg,
        bundled_shared_libs=libs,
        gpl_codecs_present=codecs,
    )
    assert tainted.has_gpl_components is True
    res = evaluate_distribution_policy(tainted, DistributionTarget.REDISTRIBUTED_ARTIFACT)
    assert res.allowed is False


# ------------------------------------------------------------------ 3. Ledger, docs & code containment guards


def test_ledger_honestly_records_pyav_gpl_components():
    """assets/LEDGER.csv must disclose both LGPL and GPL-2.0-or-later for dep-av-18.1.0 (V5)."""
    row = _load_ledger_row("dep-av-18.1.0")
    spdx = row["라이선스(SPDX)"]
    assert "BSD-3-Clause" in spdx
    assert "LGPL-2.1-or-later" in spdx
    assert "GPL-2.0-or-later" in spdx
    assert "I-01c" in row["변경 내역"] or "I-01c" in row["표기 문구"]


def test_pyav_decision_doc_is_complete_and_records_server_only_approval():
    """docs/decisions/pyav-license.md must record the server-only approval, wheel flags, all options, and `[확인 필요]` legal review."""
    assert DECISION_DOC.is_file(), f"Missing decision document: {DECISION_DOC}"
    text = DECISION_DOC.read_text(encoding="utf-8")
    assert "창업자 승인(채팅, 2026-12-11)" in text
    assert "서버 전용 내부 서비스" in text
    assert "[확인 필요]" in text
    assert "법률 자문" in text
    assert "av.library_versions" in text
    assert "--enable-version3" in text
    assert "--enable-gpl" in text
    assert "--enable-libx264" in text
    assert "--enable-libx265" in text
    assert "libx264" in text and "libx265" in text
    # All three architectural distribution paths must be evaluated.
    assert "서버 전용" in text
    assert "LGPL-only" in text
    assert "soundfile" in text and "scipy" in text


def test_av_imports_are_confined_to_stt_transcriber():
    """No product module outside packages/engine/src/kinetra_engine/stt/transcriber.py may import `av`."""
    src_files = sorted(REPO_ROOT.glob("packages/*/src/**/*.py"))
    assert src_files, "Expected package source files under packages/*/src/"
    importers = _find_av_importers(src_files)
    unexpected = {path: lines for path, lines in importers.items() if path not in ALLOWED_AV_IMPORT_FILES}
    assert unexpected == {}, (
        f"Unexpected `av` imports outside allowed STT decoder {sorted(ALLOWED_AV_IMPORT_FILES)}: {unexpected}"
    )


def test_core_and_engine_imports_do_not_eagerly_load_av():
    """Importing kinetra_core, kinetra_engine, and kinetra_engine.stt must keep `av` out of sys.modules."""
    probe = (
        "import sys; "
        "import kinetra_core, kinetra_engine, kinetra_engine.stt; "
        "assert 'av' not in sys.modules, 'av was eagerly imported'; "
        "assert 'faster_whisper' not in sys.modules, 'faster_whisper was eagerly imported'; "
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
