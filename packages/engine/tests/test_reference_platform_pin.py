"""A0-05d (#478): Reference platform pinning & exact MuJoCo 4.0.0 lockfile compliance tests.

Verifies:
1. Exact MuJoCo version pin (`mujoco-core==4.0.0`) in `packages/engine/pyproject.toml` (no floating specifiers,
   no `mujoco` viewer meta-package).
2. `uv.lock` integrity: single `mujoco-core==4.0.0` entry, `kinetra-engine` exact specifier, sdist + Linux x86-64
   manylinux wheel SHA-256 hashes, and locked NumPy version (`2.5.4` on Python >= 3.12).
3. Live runtime consistency: `mujoco.__version__ == "4.0.0"`, `mujoco-core` distribution metadata == `"4.0.0"`,
   and `platform_tag(model).engine.artifact_hash` matches an actual `uv.lock` wheel hash.
4. Cross-repo consistency: spike PEP 723 headers (`mujoco==4.0.0`), browser WASM packages
   (`@mujoco/mujoco == "4.0.0"`), and `assets/LEDGER.csv` (`dep-mujoco-core-4.0.0` Apache-2.0 + sdist hash).
5. CI workflow (`.github/workflows/engine.yml`) enforces `uv sync --locked`, and if a container image is configured,
   it must use an immutable `@sha256:<64-hex>` digest matching `KINETRA_IMAGE_DIGEST`.
6. H1/H3 `KINETRA_IMAGE_DIGEST` contract across `platform_tag`, `PlatformTag`, `ReferencePlatformSpec.strict_h3`,
   `PinnedPlatformVerifier`, and `compare_trajectories`.
7. `docs/decisions/reference-platform.md` records the specification, `[확인 필요]` founder approval items,
   and exact locked constants.

Run:
    uv run pytest packages/engine/tests/test_reference_platform_pin.py -q
"""

from __future__ import annotations

import csv
import importlib.metadata as importlib_metadata
import json
import platform
import re
import sys
import tomllib
from pathlib import Path

import mujoco
import pytest
import yaml
from pydantic import ValidationError

from kinetra_core import (
    PlatformTag,
    TrajectoryComparison,
    TrajectoryEvidence,
    compare_trajectories,
)
from kinetra_engine.hosting.workspace import PinnedPlatformVerifier, PlatformVerificationError
from kinetra_engine.leaderboard.models import ReferencePlatformError, ReferencePlatformSpec
from kinetra_engine.run.platform_tag import ENGINE_DISTRIBUTION, platform_tag

platform_tag_module = sys.modules["kinetra_engine.run.platform_tag"]

REPO_ROOT = Path(__file__).resolve().parents[3]
ENGINE_PYPROJECT = REPO_ROOT / "packages" / "engine" / "pyproject.toml"
ROOT_PYPROJECT = REPO_ROOT / "pyproject.toml"
UV_LOCK = REPO_ROOT / "uv.lock"
ENGINE_WORKFLOW = REPO_ROOT / ".github" / "workflows" / "engine.yml"
LEDGER_CSV = REPO_ROOT / "assets" / "LEDGER.csv"
REF_PLATFORM_DOC = REPO_ROOT / "docs" / "decisions" / "reference-platform.md"

EXPECTED_MUJOCO_VERSION = "4.0.0"
EXPECTED_MUJOCO_DIST = "mujoco-core"
EXPECTED_MUJOCO_SPEC = f"{EXPECTED_MUJOCO_DIST}=={EXPECTED_MUJOCO_VERSION}"
EXPECTED_NUMPY_PY312_VERSION = "2.5.4"
EXPECTED_REF_IMAGE_DIGEST = "sha256:531f855bda2c73cd6ef67d56b733b357cea384185b3022bd09f05e002cd144ca"
EXPECTED_REF_IMAGE = f"ghcr.io/astral-sh/uv@{EXPECTED_REF_IMAGE_DIGEST}"

SHA256_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
IMMUTABLE_IMAGE_RE = re.compile(r"^[^@\s]+@(sha256:[0-9a-f]{64})$")
PEP723_MUJOCO_RE = re.compile(r'["\']mujoco([^"\']*)["\']')

_PROBE_MJCF = (
    '<mujoco model="ref_pin_probe">'
    '<option timestep="0.002"/>'
    "<worldbody>"
    '<body name="box"><freejoint/><geom type="box" size="0.1 0.1 0.1"/></body>'
    "</worldbody>"
    "</mujoco>"
)


def _probe_model() -> mujoco.MjModel:
    return mujoco.MjModel.from_xml_string(_PROBE_MJCF)


def _load_uv_lock() -> dict:
    return tomllib.loads(UV_LOCK.read_text(encoding="utf-8"))


def _mujoco_core_lock_entries(lock: dict) -> list[dict]:
    return [p for p in lock.get("package", []) if p.get("name") == EXPECTED_MUJOCO_DIST]


# --- 1. Exact MuJoCo version pin in pyproject.toml & uv.lock ------------------------------------------------


def test_engine_pyproject_pins_exact_mujoco_core_version():
    data = tomllib.loads(ENGINE_PYPROJECT.read_text(encoding="utf-8"))
    deps: list[str] = data["project"]["dependencies"]
    mujoco_deps = [d.strip() for d in deps if re.match(r"^mujoco(?:[-_][a-z0-9]+)?(?:\b|[=<>!~])", d.strip())]
    assert mujoco_deps == [EXPECTED_MUJOCO_SPEC], (
        f"packages/engine/pyproject.toml must pin exactly {EXPECTED_MUJOCO_SPEC!r}; got {mujoco_deps!r}"
    )


def test_workspace_packages_do_not_declare_floating_mujoco_dependencies():
    for pyproject in (ROOT_PYPROJECT, *sorted((REPO_ROOT / "packages").glob("*/pyproject.toml"))):
        data = tomllib.loads(pyproject.read_text(encoding="utf-8"))
        deps = list(data.get("project", {}).get("dependencies", []))
        for group_deps in data.get("dependency-groups", {}).values():
            deps.extend(group_deps)
        for dep in deps:
            stripped = dep.strip()
            if re.match(r"^mujoco(?:[-_][a-z0-9]+)?(?:\b|[=<>!~])", stripped):
                assert pyproject == ENGINE_PYPROJECT, f"unexpected mujoco dependency {stripped!r} in {pyproject}"
                assert stripped == EXPECTED_MUJOCO_SPEC


def test_uv_lock_pins_single_exact_mujoco_core_4_0_0_with_linux_x86_64_wheel_hashes():
    lock = _load_uv_lock()
    entries = _mujoco_core_lock_entries(lock)
    assert len(entries) == 1, f"expected 1 mujoco-core entry in uv.lock, found {len(entries)}"
    entry = entries[0]
    assert entry["version"] == EXPECTED_MUJOCO_VERSION

    # Ensure meta-package `mujoco` is not resolved into the workspace lockfile.
    meta_entries = [p for p in lock.get("package", []) if p.get("name") == "mujoco"]
    assert meta_entries == [], "workspace uv.lock must not pull viewer meta-package `mujoco`"

    # Ensure kinetra-engine metadata pins `==4.0.0`.
    engine_pkgs = [p for p in lock.get("package", []) if p.get("name") == "kinetra-engine"]
    assert len(engine_pkgs) == 1
    req_dist = engine_pkgs[0].get("metadata", {}).get("requires-dist", [])
    mj_reqs = [r for r in req_dist if r.get("name") == EXPECTED_MUJOCO_DIST]
    assert mj_reqs == [{"name": EXPECTED_MUJOCO_DIST, "specifier": f"=={EXPECTED_MUJOCO_VERSION}"}]

    # Verify sdist hash and Linux x86-64 manylinux wheels (specifically cp312 reference target).
    sdist = entry.get("sdist", {})
    assert SHA256_RE.match(sdist.get("hash", "")), f"missing/invalid sdist sha256: {sdist!r}"
    wheels = entry.get("wheels", [])
    assert wheels, "mujoco-core must have locked wheels in uv.lock"
    x86_linux_wheels = [
        w for w in wheels if "manylinux" in w["url"] and "x86_64" in w["url"] and SHA256_RE.match(w.get("hash", ""))
    ]
    assert x86_linux_wheels, "uv.lock must contain hashed manylinux x86_64 wheels for mujoco-core"
    cp312_x86 = [w for w in x86_linux_wheels if "-cp312-cp312-" in w["url"]]
    assert len(cp312_x86) == 1
    assert cp312_x86[0]["hash"] == "sha256:1cea4f32972ade944fef7a9b586272a83352bf0c6404455d7ea56d7f9edaa136"


def test_uv_lock_locks_numpy_2_5_4_for_python_3_12_reference_branch():
    lock = _load_uv_lock()
    entry = _mujoco_core_lock_entries(lock)[0]
    py312_numpy = [
        d
        for d in entry.get("dependencies", [])
        if d.get("name") == "numpy" and "3.12" in d.get("marker", "") and ">=" in d.get("marker", "")
    ]
    assert len(py312_numpy) == 1
    assert py312_numpy[0]["version"] == EXPECTED_NUMPY_PY312_VERSION


# --- 2. Live runtime & platform_tag wheel-hash consistency --------------------------------------------------


def test_runtime_mujoco_version_and_platform_tag_match_lockfile():
    assert ENGINE_DISTRIBUTION == EXPECTED_MUJOCO_DIST
    assert mujoco.__version__ == EXPECTED_MUJOCO_VERSION
    assert importlib_metadata.version(EXPECTED_MUJOCO_DIST) == EXPECTED_MUJOCO_VERSION

    tag = platform_tag(_probe_model())
    assert tag.engine.name == "mujoco"
    assert tag.engine.version == EXPECTED_MUJOCO_VERSION
    assert tag.engine.distribution == "wheel"
    assert SHA256_RE.match(tag.engine.artifact_hash)
    assert tag.threads.physics == 1 and tag.threads.solver == 1

    entry = _mujoco_core_lock_entries(_load_uv_lock())[0]
    locked_hashes = {w["hash"] for w in entry.get("wheels", [])}
    assert tag.engine.artifact_hash in locked_hashes


# --- 3. Cross-repo consistency (spikes, WASM packages, LEDGER.csv) -----------------------------------------


def test_spike_pep723_scripts_pin_exact_mujoco_4_0_0():
    spike_py_files = sorted((REPO_ROOT / "spikes").rglob("*.py"))
    checked = 0
    for path in spike_py_files:
        head = "\n".join(path.read_text(encoding="utf-8").splitlines()[:25])
        if "# /// script" not in head:
            continue
        for match in PEP723_MUJOCO_RE.finditer(head):
            checked += 1
            assert match.group(1) == f"=={EXPECTED_MUJOCO_VERSION}", (
                f"{path.relative_to(REPO_ROOT)} has non-pinned mujoco dependency: {match.group(0)!r}"
            )
    assert checked >= 10, f"expected at least 10 spike PEP 723 mujoco pins, found {checked}"


def test_wasm_packages_pin_exact_mujoco_4_0_0():
    for rel in ("apps/studio/package.json", "spikes/mujoco-wasm/package.json"):
        pkg = json.loads((REPO_ROOT / rel).read_text(encoding="utf-8"))
        deps = {**pkg.get("dependencies", {}), **pkg.get("devDependencies", {})}
        assert deps.get("@mujoco/mujoco") == EXPECTED_MUJOCO_VERSION, (
            f"{rel} must pin @mujoco/mujoco to exact {EXPECTED_MUJOCO_VERSION!r}, got {deps.get('@mujoco/mujoco')!r}"
        )


def test_dependency_ledger_records_mujoco_core_4_0_0_with_matching_sdist_sha256():
    lock_sdist_hash = _mujoco_core_lock_entries(_load_uv_lock())[0]["sdist"]["hash"]
    with LEDGER_CSV.open(encoding="utf-8", newline="") as f:
        rows = {row["에셋 ID"]: row for row in csv.DictReader(f)}
    assert "dep-mujoco-core-4.0.0" in rows
    row = rows["dep-mujoco-core-4.0.0"]
    assert row["라이선스(SPDX)"] == "Apache-2.0"
    assert row["원본 해시"] == lock_sdist_hash
    assert row["경로"] == "packages/engine/pyproject.toml"
    assert row["kind"] == "dependency"


# --- 4. CI workflow lockfile & container digest policy ------------------------------------------------------


def test_engine_workflow_enforces_locked_uv_sync_and_immutable_container_policy():
    wf = yaml.safe_load(ENGINE_WORKFLOW.read_text(encoding="utf-8"))
    pytest_job = wf["jobs"]["pytest"]
    steps = pytest_job["steps"]

    # Must run `uv sync --locked` so uv.lock drift fails CI immediately.
    run_commands = [str(s.get("run", "")) for s in steps]
    assert any("uv sync --locked" in cmd for cmd in run_commands), (
        ".github/workflows/engine.yml must execute `uv sync --locked`"
    )

    # After founder approval (2026-12-11), the pytest job MUST pin the authoritative uv container
    # image by immutable @sha256 digest and match env.KINETRA_IMAGE_DIGEST verbatim.
    container = pytest_job.get("container")
    assert container is not None, ".github/workflows/engine.yml pytest job must configure a digest-pinned container"
    image = container if isinstance(container, str) else container.get("image", "")
    match = IMMUTABLE_IMAGE_RE.match(image)
    assert match is not None, f"CI container image must be pinned by @sha256:<64-hex>, got {image!r}"
    assert image == EXPECTED_REF_IMAGE, f"expected pinned reference image {EXPECTED_REF_IMAGE!r}, got {image!r}"
    digest = match.group(1)
    job_env = {**wf.get("env", {}), **pytest_job.get("env", {})}
    assert job_env.get("KINETRA_IMAGE_DIGEST") == digest, (
        "CI job env.KINETRA_IMAGE_DIGEST must exactly match the container image @sha256 digest"
    )
    # Slim uv container requires git and OCCT/OCP OpenGL/X11 runtime libraries plus safe.directory.
    all_runs = "\n".join(run_commands)
    for pkg in ("git", "procps", "libgl1", "libglu1-mesa", "libxrender1", "libxext6", "libsm6", "libice6", "libxi6", "libfontconfig1"):
        assert pkg in all_runs, f".github/workflows/engine.yml must install required runtime apt package {pkg!r}"
    assert "safe.directory" in all_runs, ".github/workflows/engine.yml must configure git safe.directory in root container"


# --- 5. H1/H3 KINETRA_IMAGE_DIGEST contract ----------------------------------------------------------------


def _tag_with_env(monkeypatch: pytest.MonkeyPatch, digest: str | None) -> PlatformTag:
    platform_tag_module._fixed.cache_clear()
    if digest is None:
        monkeypatch.delenv("KINETRA_IMAGE_DIGEST", raising=False)
    else:
        monkeypatch.setenv("KINETRA_IMAGE_DIGEST", digest)
    try:
        return platform_tag(_probe_model())
    finally:
        platform_tag_module._fixed.cache_clear()


def test_h1_h3_unset_or_empty_image_digest_is_none_and_rejected_by_strict_h3(monkeypatch):
    for raw_env in (None, ""):
        tag = _tag_with_env(monkeypatch, raw_env)
        assert tag.image_digest is None

        with pytest.raises(ReferencePlatformError) as exc_info:
            ReferencePlatformSpec.strict_h3(tag)
        assert "image_digest" in exc_info.value.mismatched_components

        verifier = PinnedPlatformVerifier()
        report = verifier.verify_tag(tag)
        assert report.verified is False
        assert "image_digest" in report.mismatched_components


@pytest.mark.parametrize(
    "bad_digest",
    [
        "ubuntu:24.04",
        "latest",
        "sha256:1234",
        "sha256:" + "A" * 64,  # uppercase hex forbidden
        "md5:" + "a" * 32,
        "ghcr.io/nomadamas/kinetra@sha256:" + "a" * 64,  # full image ref, not bare sha256:...
    ],
)
def test_h1_h3_malformed_kinetra_image_digest_is_rejected_by_platform_tag(monkeypatch, bad_digest):
    with pytest.raises(ValidationError):
        _tag_with_env(monkeypatch, bad_digest)


def test_h1_h3_valid_kinetra_image_digest_passes_strict_h3_and_isolates_different_digests(monkeypatch):
    digest_a = "sha256:" + "a" * 64
    digest_b = "sha256:" + "b" * 64
    tag_a = _tag_with_env(monkeypatch, digest_a)
    tag_b = _tag_with_env(monkeypatch, digest_b)

    assert tag_a.image_digest == digest_a
    assert tag_b.image_digest == digest_b

    # H1/H2: two runs with different image digests are never comparable even if trajectory hashes match.
    ev_a = TrajectoryEvidence(hash="sha256:" + "0" * 64, platform=tag_a)
    ev_b = TrajectoryEvidence(hash="sha256:" + "0" * 64, platform=tag_b)
    assert compare_trajectories(ev_a, ev_b) is TrajectoryComparison.NOT_COMPARABLE

    if platform.system() == "Linux" and platform.machine() == "x86_64":
        spec = ReferencePlatformSpec.strict_h3(tag_a)
        assert spec.image_digest == digest_a
        assert spec.check(tag_a) == ()
        assert spec.check(tag_b) == ("image_digest",)

        verifier = PinnedPlatformVerifier.strict_h3_from_tag(tag_a)
        assert verifier.verify_tag(tag_a).verified is True
        rep_b = verifier.verify_tag(tag_b)
        assert rep_b.verified is False
        assert rep_b.mismatched_components == ("image_digest",)
    else:
        with pytest.raises(PlatformVerificationError):
            PinnedPlatformVerifier.strict_h3_from_tag(tag_a)


# --- 6. Reference platform decision document completeness ---------------------------------------------------


def test_reference_platform_decision_doc_exists_and_covers_h1_h3_and_pending_approvals():
    assert REF_PLATFORM_DOC.is_file()
    text = REF_PLATFORM_DOC.read_text(encoding="utf-8")
    for required_token in (
        "#478",
        "mujoco-core==4.0.0",
        "KINETRA_IMAGE_DIGEST",
        "uv sync --locked",
        "H1",
        "H3",
        "H7",
        "[확인 필요]",
        "창업자 승인(채팅, 2026-12-11)",
        EXPECTED_REF_IMAGE,
        EXPECTED_REF_IMAGE_DIGEST,
        "sha256:1cea4f32972ade944fef7a9b586272a83352bf0c6404455d7ea56d7f9edaa136",
        "sha256:7300cc232f27ceb8694aa45b26c790667eebd4a06286156b49b9726e3bf1d7cf",
    ):
        assert required_token in text, f"docs/decisions/reference-platform.md missing required token: {required_token!r}"
