"""H-07: Validation tests for `design/exports/halo/manifest.json` and rendered Halo MP4 assets.

    uv run pytest tools/media/tests/test_halo_manifest.py -q

Verifies:
1. Manifest schema completeness: version, storage rationale, constraints, H1 8-component
   `platform_tag`, V5 credits source links, and all 5 required Halo episodes
   (`v01`, `v02`, `fl05c`, `cb09a`, `cb09b`).
2. Video delivery constraints: <=1280x720, <=30.0 s, <=8 MiB each, H.264 codec, positive
   frame counts matching `fps * duration_s`, valid `sha256:` digests, non-empty URL or
   committed path.
3. V1 / V4 / V5 honesty & combat safety line invariants:
   - All 5 episodes pass their `kinetra_judge` verification (`verification.passed == True`).
   - Fixed 4-segment order (`question`, `attempt`, `verdict_reveal`, `end_card`).
   - Mandatory L3 `"실물 검증 없음"` disclosure in every episode.
   - Combat episodes (`cb09a`, `cb09b`) carry locked `"게임 물리입니다. 실제 무기의 성능이 아닙니다"`
     in every segment and `"단순화 모델"` disclosure.
   - Zero forbidden overclaiming phrases or real-weapon/trademark strings across all captions.
   - Every episode carries non-empty V4 `trajectory_hashes`, `frames_digests`, and
     `halo_manifest_hash`, plus V5 credits entries.
4. On-disk SHA-256 verification: for any committed MP4 file (or when `KINETRA_HALO_MP4_DIR`
   points to rendered MP4s), verifies exact file existence, size_bytes, and SHA-256 digest.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any

import pytest

from kinetra_judge.halo_cb09a import (
    CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS,
    CB09A_SAFETY_DISCLAIMER,
    CB09A_SIMPLIFIED_MODEL_LABEL,
)
from kinetra_judge.halo_v01 import (
    FORBIDDEN_HALO_PHRASES,
    L3_EMPTY_LABEL,
    PLATFORM_TAG_H1_COMPONENTS,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
MANIFEST_PATH = REPO_ROOT / "design" / "exports" / "halo" / "manifest.json"
RENDERER_SCRIPT = REPO_ROOT / "tools" / "media" / "render_halo_demos.py"

EXPECTED_KEYS = ("v01", "v02", "fl05c", "cb09a", "cb09b")
EXPECTED_SEGMENTS = ("question", "attempt", "verdict_reveal", "end_card")
SHA256_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
MAX_WIDTH = 1280
MAX_HEIGHT = 720
MAX_DURATION_S = 30.0
MAX_BYTES = 8 * 1024 * 1024


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return "sha256:" + h.hexdigest()


@pytest.fixture(scope="module")
def manifest() -> dict[str, Any]:
    assert MANIFEST_PATH.is_file(), f"Missing Halo manifest: {MANIFEST_PATH}"
    data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    assert isinstance(data, dict)
    return data


def test_renderer_script_exists_and_is_not_in_product_packages():
    assert RENDERER_SCRIPT.is_file()
    rel = RENDERER_SCRIPT.relative_to(REPO_ROOT).as_posix()
    assert rel == "tools/media/render_halo_demos.py"
    assert not rel.startswith("packages/")


def test_manifest_top_level_schema_and_storage_choice(manifest: dict[str, Any]):
    assert manifest["schema_version"] == 1
    assert manifest["issue"] == "H-07"
    assert manifest["generator"] == "tools/media/render_halo_demos.py"
    assert isinstance(manifest["generated_at_utc"], str) and manifest["generated_at_utc"].endswith("Z")

    storage = manifest["storage"]
    assert storage["mode"] in ("github_release", "repo_committed")
    assert isinstance(storage["rationale"], str) and len(storage["rationale"].strip()) > 20
    if storage["mode"] == "github_release":
        assert storage["release_tag"] == "halo-demos-v1"
        assert storage["release_url"].startswith("https://github.com/NomaDamas/Kinetra/releases/tag/")

    constraints = manifest["constraints"]
    assert constraints["max_width"] == MAX_WIDTH
    assert constraints["max_height"] == MAX_HEIGHT
    assert constraints["max_duration_s"] == MAX_DURATION_S
    assert constraints["max_bytes_per_video"] == MAX_BYTES

    v5 = manifest["v5_credits_source"]
    assert (REPO_ROOT / v5["ledger"]).is_file()
    assert (REPO_ROOT / v5["credits"]).is_file()
    assert (REPO_ROOT / v5["pyav_license_decision"]).is_file()

    # H1 PlatformTag 8-component check at top level
    pt = manifest["platform_tag"]
    for comp in PLATFORM_TAG_H1_COMPONENTS:
        assert comp in pt, f"Missing H1 PlatformTag component: {comp}"


def test_manifest_contains_all_five_episodes_within_delivery_limits(manifest: dict[str, Any]):
    episodes = manifest["episodes"]
    assert isinstance(episodes, list)
    keys = tuple(ep["key"] for ep in episodes)
    assert keys == EXPECTED_KEYS

    seen_filenames: set[str] = set()
    seen_hashes: set[str] = set()
    for ep in episodes:
        fname = ep["filename"]
        assert fname.endswith(".mp4")
        assert fname not in seen_filenames
        seen_filenames.add(fname)

        assert SHA256_RE.match(ep["sha256"]), f"{ep["key"]}: invalid sha256 {ep["sha256"]!r}"
        assert ep["sha256"] not in seen_hashes, f"{ep["key"]}: duplicate mp4 sha256"
        seen_hashes.add(ep["sha256"])

        assert 0 < ep["size_bytes"] <= MAX_BYTES, f"{ep["key"]}: size_bytes={ep["size_bytes"]} out of bounds"
        assert 0 < ep["width"] <= MAX_WIDTH
        assert 0 < ep["height"] <= MAX_HEIGHT
        assert 0 < ep["fps"] <= 60
        assert ep["codec"] == "h264"
        assert 0.0 < ep["duration_s"] <= MAX_DURATION_S + 0.05
        assert ep["frame_count"] > 0
        expected_frames = ep["fps"] * ep["duration_s"]
        assert abs(ep["frame_count"] - expected_frames) <= max(2, ep["fps"] * 0.15)

        if ep["storage_mode"] == "github_release":
            assert ep["asset_url"] == (
                f"https://github.com/NomaDamas/Kinetra/releases/download/{ep["release_tag"]}/{fname}"
            )
            assert ep["committed_path"] is None
        else:
            assert isinstance(ep["committed_path"], str) and ep["committed_path"].endswith(".mp4")

        # H1 platform_tag completeness & run hashes
        for comp in PLATFORM_TAG_H1_COMPONENTS:
            assert comp in ep["platform_tag"], f"{ep["key"]}: missing H1 component {comp}"
        rh = ep["run_hashes"]
        assert len(rh["trajectory_hashes"]) >= 1
        assert len(rh["frames_digests"]) >= 1
        for hval in (*rh["trajectory_hashes"].values(), *rh["frames_digests"].values(), rh["halo_manifest_hash"]):
            assert SHA256_RE.match(hval), f"{ep["key"]}: invalid run hash {hval!r}"

        assert ep["verification"]["passed"] is True, f"{ep["key"]}: verification did not pass"


def test_manifest_captions_honesty_v1_v5_and_combat_safety(manifest: dict[str, Any]):
    for ep in manifest["episodes"]:
        seg_ids = tuple(s["id"] for s in ep["segments"])
        assert seg_ids == EXPECTED_SEGMENTS, f"{ep["key"]}: unexpected segments {seg_ids}"

        all_texts = [ep["title_ko"]]
        for seg in ep["segments"]:
            assert seg["duration_s"] > 0
            assert seg["caption_count"] == len(seg["captions"]) >= 1
            all_texts.extend(c["text"] for c in seg["captions"])

        # L3 honesty notice must appear in captions
        assert any(L3_EMPTY_LABEL in t for t in all_texts), f"{ep["key"]}: missing L3 notice"

        # Credits present (V5)
        assert isinstance(ep["credits"], list) and len(ep["credits"]) >= 2

        # Forbidden phrases check
        forbidden = (
            (*FORBIDDEN_HALO_PHRASES, *CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS)
            if ep["is_combat"]
            else FORBIDDEN_HALO_PHRASES
        )
        for txt in all_texts:
            folded = txt.casefold()
            for bad in forbidden:
                assert bad.casefold() not in folded, f"{ep["key"]}: forbidden phrase {bad!r} in {txt!r}"

        if ep["is_combat"]:
            assert ep["key"] in ("cb09a", "cb09b")
            assert ep["safety_disclaimer"] == CB09A_SAFETY_DISCLAIMER
            for seg in ep["segments"]:
                seg_texts = [c["text"] for c in seg["captions"]]
                assert any(CB09A_SAFETY_DISCLAIMER in t for t in seg_texts), (
                    f"{ep["key"]} seg={seg["id"]}: missing mandatory combat safety disclaimer"
                )
            assert any(CB09A_SIMPLIFIED_MODEL_LABEL in t for t in all_texts), (
                f"{ep["key"]}: missing simplified model label"
            )
        else:
            assert ep["key"] in ("v01", "v02", "fl05c")
            assert ep["safety_disclaimer"] is None


def test_committed_or_local_mp4_files_match_recorded_sha256(manifest: dict[str, Any]):
    """Validate sha256 & byte length of any committed MP4s (and optionally KINETRA_HALO_MP4_DIR)."""
    local_dir_env = os.environ.get("KINETRA_HALO_MP4_DIR")
    local_dir = Path(local_dir_env) if local_dir_env else None

    for ep in manifest["episodes"]:
        candidates: list[Path] = []
        if ep["committed_path"]:
            p = REPO_ROOT / ep["committed_path"]
            assert p.is_file(), f"Committed MP4 missing: {p}"
            candidates.append(p)
        if local_dir is not None:
            p = local_dir / ep["filename"]
            assert p.is_file(), f"Rendered MP4 missing in KINETRA_HALO_MP4_DIR: {p}"
            candidates.append(p)

        for mp4_path in candidates:
            assert mp4_path.stat().st_size == ep["size_bytes"], (
                f"{ep["filename"]}: size mismatch {mp4_path.stat().st_size} != {ep["size_bytes"]}"
            )
            assert _sha256_file(mp4_path) == ep["sha256"], (
                f"{ep["filename"]}: sha256 mismatch"
            )
