#!/usr/bin/env bash
# Reproducible MIT/Apache-2.0-only standalone build script for voyager-so/physika (PH-02, #839).
#
# Builds ONLY the `MIT OR Apache-2.0` native C++ engine (`physika_engine`,
# `physika_vsim_native.bin`) and extracts the single `MIT OR Apache-2.0` Python
# codec (`physika_vsim.py`), deleting `blender/` completely BEFORE invoking CMake
# so zero GPL-3.0-or-later Blender add-on files ever enter the build or install prefix.
#
# Usage:
#   tools/physika/build_mit_engine.sh [--prefix DIR] [--verify-only] [--jobs N]
#
# Default prefix: $HOME/tools/physika-mit

set -euo pipefail

PHYSIKA_REPO="https://github.com/voyager-so/physika.git"
PHYSIKA_TAG="v0.2.1"
PHYSIKA_COMMIT="3839fdf5ff4355f6e8565391acdcc2ee122d8af1"
REQUIRED_SPDX="# SPDX-License-Identifier: MIT OR Apache-2.0"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

PREFIX="${HOME}/tools/physika-mit"
VERIFY_ONLY=0
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 2)"

usage() {
  cat <<'EOF'
Usage: tools/physika/build_mit_engine.sh [OPTIONS]

Build or verify a clean MIT/Apache-2.0-only standalone installation of voyager-so/physika.

Options:
  --prefix DIR     Installation directory (default: $HOME/tools/physika-mit)
  --verify-only    Verify an existing installation without cloning or rebuilding
  --jobs N         Parallel build jobs for CMake (default: host CPU count)
  -h, --help       Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --prefix requires a directory argument" >&2
        exit 2
      fi
      PREFIX="$2"
      shift 2
      ;;
    --verify-only)
      VERIFY_ONLY=1
      shift
      ;;
    --jobs)
      if [[ $# -lt 2 ]]; then
        echo "ERROR: --jobs requires an integer argument" >&2
        exit 2
      fi
      JOBS="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Expand leading tilde if passed literally
case "${PREFIX}" in
  "~"|"~/"*) PREFIX="${HOME}${PREFIX#\~}" ;;
esac

sha256_check() {
  local sums_file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "${sums_file}"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c "${sums_file}"
  else
    echo "ERROR: Neither sha256sum nor shasum found on PATH" >&2
    exit 1
  fi
}

sha256_generate() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$@"
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$@"
  else
    echo "ERROR: Neither sha256sum nor shasum found on PATH" >&2
    exit 1
  fi
}

verify_installation() {
  local prefix="$1"
  echo "[physika-mit] Verifying installation at: ${prefix}"

  if [[ ! -d "${prefix}" ]]; then
    echo "ERROR: Prefix directory does not exist: ${prefix}" >&2
    exit 1
  fi

  local required_files=(
    "physika_engine"
    "physika_vsim_native.bin"
    "physika_vsim.py"
    "LICENSE-MIT"
    "LICENSE-APACHE"
    "NOTICE"
    "SHA256SUMS"
  )
  for f in "${required_files[@]}"; do
    if [[ ! -f "${prefix}/${f}" ]]; then
      echo "ERROR: Missing required MIT/Apache artifact: ${prefix}/${f}" >&2
      exit 1
    fi
  done

  if [[ ! -x "${prefix}/physika_engine" ]]; then
    echo "ERROR: ${prefix}/physika_engine is not executable" >&2
    exit 1
  fi

  # Verify SPDX header on physika_vsim.py
  if ! head -n 5 "${prefix}/physika_vsim.py" | grep -Fq "${REQUIRED_SPDX}"; then
    echo "ERROR: ${prefix}/physika_vsim.py missing required header: ${REQUIRED_SPDX}" >&2
    exit 1
  fi

  # Verify SHA256SUMS (supports either relative or absolute paths recorded in SHA256SUMS)
  (cd "${prefix}" && sha256_check "${prefix}/SHA256SUMS")

  # Verify via Kinetra's fail-closed license inspector (`CLEAN_MIT_APACHE`, 0 GPL markers)
  local py_cmd=()
  if command -v uv >/dev/null 2>&1 && [[ -f "${REPO_ROOT}/pyproject.toml" ]]; then
    py_cmd=(uv run --directory "${REPO_ROOT}" python)
  elif command -v python3 >/dev/null 2>&1; then
    py_cmd=(python3)
  else
    echo "ERROR: python3/uv not found for license verification" >&2
    exit 1
  fi

  PYTHONPATH="${REPO_ROOT}/packages/core/src:${REPO_ROOT}/packages/engine/src${PYTHONPATH:+:${PYTHONPATH}}" \
    "${py_cmd[@]}" - "${prefix}" <<'PY'
import sys
from pathlib import Path
from kinetra_engine.fracture.physika_license import (
    DeploymentMode,
    PhysikaLicenseStatus,
    enforce_physika_license_policy,
    inspect_physika_installation,
)

prefix = Path(sys.argv[1]).expanduser().resolve()
report = inspect_physika_installation(physika_home=prefix)
assert report.status is PhysikaLicenseStatus.CLEAN_MIT_APACHE, (
    f"Expected CLEAN_MIT_APACHE, got {report.status.value}: markers={report.gpl_markers_found}, reasons={report.reasons}"
)
assert not report.has_gpl_markers, f"Unexpected GPL markers: {report.gpl_markers_found}"
enforce_physika_license_policy(report, DeploymentMode.REDISTRIBUTED_ARTIFACT)
print(
    f"[physika-mit] LICENSE OK: status={report.status.value} spdx={report.spdx_expression!r} "
    f"gpl_files=0 scanned_files={report.scanned_files} engine={report.native_engine_path}"
)
PY
}

if [[ "${VERIFY_ONLY}" -eq 1 ]]; then
  verify_installation "${PREFIX}"
  exit 0
fi

# Full clean MIT/Apache-2.0 source build
for tool in git cmake ctest; do
  if ! command -v "${tool}" >/dev/null 2>&1; then
    echo "ERROR: Required build tool not found on PATH: ${tool}" >&2
    exit 1
  fi
done

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/kinetra-physika-mit-XXXXXX")"
cleanup() {
  rm -rf "${TMP_ROOT}"
}
trap cleanup EXIT

SRC_DIR="${TMP_ROOT}/physika"
STAGE_VSIM="${TMP_ROOT}/physika_vsim.py"
BUILD_DIR="${TMP_ROOT}/build"

echo "[physika-mit] Cloning ${PHYSIKA_REPO} @ ${PHYSIKA_TAG} (${PHYSIKA_COMMIT}) ..."
git clone --depth 1 --branch "${PHYSIKA_TAG}" "${PHYSIKA_REPO}" "${SRC_DIR}"

ACTUAL_COMMIT="$(git -C "${SRC_DIR}" rev-parse HEAD)"
if [[ "${ACTUAL_COMMIT}" != "${PHYSIKA_COMMIT}" ]]; then
  echo "ERROR: Commit SHA mismatch! Expected ${PHYSIKA_COMMIT}, got ${ACTUAL_COMMIT}" >&2
  exit 1
fi
echo "[physika-mit] Verified pinned commit: ${ACTUAL_COMMIT}"

VSIM_SRC="${SRC_DIR}/blender/physika/physika_vsim.py"
if [[ ! -f "${VSIM_SRC}" ]]; then
  echo "ERROR: Expected ${VSIM_SRC} not found in upstream checkout" >&2
  exit 1
fi
if ! head -n 5 "${VSIM_SRC}" | grep -Fq "${REQUIRED_SPDX}"; then
  echo "ERROR: ${VSIM_SRC} missing required SPDX header: ${REQUIRED_SPDX}" >&2
  exit 1
fi
cp "${VSIM_SRC}" "${STAGE_VSIM}"
echo "[physika-mit] Staged MIT/Apache physika_vsim.py and verified SPDX header."

# CRITICAL GPL CONTAINMENT STEP: delete blender/ completely BEFORE running CMake!
rm -rf "${SRC_DIR}/blender"
if [[ -e "${SRC_DIR}/blender" ]]; then
  echo "ERROR: Failed to delete ${SRC_DIR}/blender prior to CMake build" >&2
  exit 1
fi
echo "[physika-mit] Deleted blender/ completely prior to CMake configuration."

echo "[physika-mit] Configuring CMake (Release) for engine/ ..."
cmake -S "${SRC_DIR}/engine" -B "${BUILD_DIR}" -DCMAKE_BUILD_TYPE=Release

echo "[physika-mit] Building engine/ with ${JOBS} job(s) ..."
cmake --build "${BUILD_DIR}" --config Release --parallel "${JOBS}"

echo "[physika-mit] Running ctest ..."
ctest --test-dir "${BUILD_DIR}" --output-on-failure

echo "[physika-mit] Installing MIT/Apache-2.0 artifacts to ${PREFIX} ..."
mkdir -p "${PREFIX}"

ENGINE_BIN="${BUILD_DIR}/physika_engine"
if [[ ! -f "${ENGINE_BIN}" && -f "${BUILD_DIR}/Release/physika_engine" ]]; then
  ENGINE_BIN="${BUILD_DIR}/Release/physika_engine"
fi
NATIVE_BIN="${BUILD_DIR}/physika_vsim_native.bin"
if [[ ! -f "${NATIVE_BIN}" && -f "${BUILD_DIR}/Release/physika_vsim_native.bin" ]]; then
  NATIVE_BIN="${BUILD_DIR}/Release/physika_vsim_native.bin"
fi

install -m 0755 "${ENGINE_BIN}" "${PREFIX}/physika_engine"
install -m 0755 "${NATIVE_BIN}" "${PREFIX}/physika_vsim_native.bin"
install -m 0644 "${STAGE_VSIM}" "${PREFIX}/physika_vsim.py"
install -m 0644 "${SRC_DIR}/engine/LICENSE-MIT" "${PREFIX}/LICENSE-MIT"
install -m 0644 "${SRC_DIR}/engine/LICENSE-APACHE" "${PREFIX}/LICENSE-APACHE"
install -m 0644 "${SRC_DIR}/engine/NOTICE" "${PREFIX}/NOTICE"

(
  cd "${PREFIX}"
  sha256_generate physika_engine physika_vsim_native.bin physika_vsim.py > "${PREFIX}/SHA256SUMS"
)

verify_installation "${PREFIX}"
echo "[physika-mit] Done. Clean MIT/Apache-2.0 installation ready at ${PREFIX}"
