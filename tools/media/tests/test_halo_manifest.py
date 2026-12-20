"""H-07 + SP-06 + FR-04 + PH-02: Validation tests for `design/exports/halo/manifest.json`, cameras, and Halo MP4 assets.

    uv run pytest tools/media/tests/test_halo_manifest.py -q

Verifies:
1. Manifest schema completeness: version, storage rationale, constraints, H1 8-component
   `platform_tag`, V5 credits source links, all 5 original H-07 Halo episodes
   (`v01`, `v02`, `fl05c`, `cb09a`, `cb09b`) preserved intact, all 3 SP-06 space
   episodes (`sp06_water_rocket`, `sp06_model_rocket`, `sp06_two_stage_leo`),
   both FR-04 fracture & denting episodes (`fr04_voronoi_3planets`, `fr04_arena_crawler`),
   AND the PH-02 large-scale Physika 3-planet tower episode (`ph02_physika_tower_3planets`).
2. Video delivery constraints: <=1280x720, <=30.0 s (FR-04: <=28s / <=26s and <=6 MiB;
   PH-02: <=28s and <=8 MiB), <=8 MiB each, H.264 codec, positive frame counts matching
   `fps * duration_s`, valid `sha256:` digests, non-empty URL or committed path.
3. V1 / V4 / V5 honesty & safety line invariants:
   - All 11 episodes pass verification (`verification.passed == True`).
   - Fixed 4-segment order (`question`, `attempt`, `verdict_reveal`, `end_card`).
   - Mandatory L3 `"실물 검증 없음"` disclosure in every episode.
   - Combat episodes (`cb09a`, `cb09b`, `fr04_arena_crawler`) carry locked
     `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` in every segment and `"단순화 모델"` disclosure.
   - FR-04 & PH-02 fracture episodes carry V1 `"단순화 모델(FEM 아님)"`, L1 `"1회 실행. 판정이 아닙니다"`,
     `export_policy == "game_only"` on `fr04_arena_crawler`, live V4 trajectory-hash
     invariance (gracefully skipping live Physika hash recomputation when `~/tools/physika-mit`
     is absent in CI), and zero forbidden CB-03 non-kinetic terms.
   - SP-06 space episodes carry L1 `"1회 실행. 판정이 아닙니다"` (non-verdict preview honesty),
     V4 camera presets (`tracking` + `orbit_overview`), committed share-page trajectory JSONs
     with valid H1 `platform_tag`, and zero weapon/missile/combat strings.
   - Zero forbidden overclaiming phrases across all captions.
4. SP-06 space camera presets (`tools/media/space_cameras.py`):
   - V4 trajectory-hash invariance across tracking & orbit-overview camera evaluation.
   - CB-03 non-weapon safety guard rejects weapon-named presets.
5. On-disk SHA-256 verification: for any committed MP4 file (or when `KINETRA_HALO_MP4_DIR`,
   `KINETRA_SPACE_HALO_MP4_DIR`, or `KINETRA_FRACTURE_HALO_MP4_DIR` points to rendered MP4s),
   verifies exact file existence, size_bytes, and SHA-256 digest.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

import pytest

from kinetra_engine.fracture.deformation import FRACTURE_MODEL_LABEL, guard_fracture_safety
from kinetra_engine.fracture.mujoco_shatter import run_shatter_simulation
from kinetra_engine.fracture.physika_adapter import PHYSIKA_BACKEND_ID, PhysikaFractureBackend
from kinetra_engine.fracture.physika_license import (
    DeploymentMode,
    PhysikaLicenseStatus,
    resolve_default_physika_home,
)
from kinetra_engine.space.dynamics import WeaponNameRejectedError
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
MEDIA_DIR = REPO_ROOT / "tools" / "media"
if str(MEDIA_DIR) not in sys.path:
    sys.path.insert(0, str(MEDIA_DIR))

import fracture_halo_builders as fhb  # noqa: E402
import space_cameras as sc  # noqa: E402

MANIFEST_PATH = REPO_ROOT / "design" / "exports" / "halo" / "manifest.json"
RENDERER_SCRIPT = MEDIA_DIR / "render_halo_demos.py"
SPACE_CAMERAS_SCRIPT = MEDIA_DIR / "space_cameras.py"
FRACTURE_BUILDERS_SCRIPT = MEDIA_DIR / "fracture_halo_builders.py"
PHYSIKA_BUILDER_SCRIPT = MEDIA_DIR / "physika_halo_builder.py"

H07_KEYS = ("v01", "v02", "fl05c", "cb09a", "cb09b")
SP06_KEYS = ("sp06_water_rocket", "sp06_model_rocket", "sp06_two_stage_leo")
FR04_KEYS = ("fr04_voronoi_3planets", "fr04_arena_crawler")
PH02_KEYS = ("ph02_physika_tower_3planets",)
FRACTURE_RELEASE_KEYS = (*FR04_KEYS, *PH02_KEYS)
EXPECTED_KEYS = (*H07_KEYS, *SP06_KEYS, *FR04_KEYS, *PH02_KEYS)
EXPECTED_SEGMENTS = ("question", "attempt", "verdict_reveal", "end_card")
SHA256_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
MAX_WIDTH = 1280
MAX_HEIGHT = 720
MAX_DURATION_S = 30.0
MAX_BYTES = 8 * 1024 * 1024
FR04_MAX_BYTES = 6 * 1024 * 1024
FR04_MAX_DURATIONS = {
    "fr04_voronoi_3planets": 28.0,
    "fr04_arena_crawler": 26.0,
    "ph02_physika_tower_3planets": 28.0,
}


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


def test_renderer_and_space_camera_scripts_exist_outside_product_packages():
    assert RENDERER_SCRIPT.is_file()
    assert SPACE_CAMERAS_SCRIPT.is_file()
    assert FRACTURE_BUILDERS_SCRIPT.is_file()
    assert PHYSIKA_BUILDER_SCRIPT.is_file()
    for p, expected in (
        (RENDERER_SCRIPT, "tools/media/render_halo_demos.py"),
        (SPACE_CAMERAS_SCRIPT, "tools/media/space_cameras.py"),
        (FRACTURE_BUILDERS_SCRIPT, "tools/media/fracture_halo_builders.py"),
        (PHYSIKA_BUILDER_SCRIPT, "tools/media/physika_halo_builder.py"),
    ):
        rel = p.relative_to(REPO_ROOT).as_posix()
        assert rel == expected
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

    space_storage = manifest["space_storage"]
    assert space_storage["issue"] == "SP-06"
    assert space_storage["mode"] == "github_release"
    assert space_storage["release_tag"] == "halo-demos-space-v1"
    assert space_storage["release_url"] == "https://github.com/NomaDamas/Kinetra/releases/tag/halo-demos-space-v1"
    assert (REPO_ROOT / space_storage["trajectories_dir"]).is_dir()

    fracture_storage = manifest["fracture_storage"]
    assert fracture_storage["issue"] == "FR-04"
    assert fracture_storage["mode"] == "github_release"
    assert fracture_storage["release_tag"] == "halo-demos-fracture-v1"
    assert fracture_storage["release_url"] == "https://github.com/NomaDamas/Kinetra/releases/tag/halo-demos-fracture-v1"
    assert isinstance(fracture_storage["rationale"], str) and len(fracture_storage["rationale"].strip()) > 20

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


def test_manifest_contains_all_h07_and_sp06_episodes_within_delivery_limits(manifest: dict[str, Any]):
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

        assert SHA256_RE.match(ep["sha256"]), f"{ep['key']}: invalid sha256 {ep['sha256']!r}"
        assert ep["sha256"] not in seen_hashes, f"{ep['key']}: duplicate mp4 sha256"
        seen_hashes.add(ep["sha256"])

        max_b = FR04_MAX_BYTES if ep["key"] in FR04_KEYS else MAX_BYTES
        max_d = FR04_MAX_DURATIONS.get(ep["key"], MAX_DURATION_S)
        assert 0 < ep["size_bytes"] <= max_b, f"{ep['key']}: size_bytes={ep['size_bytes']} out of bounds (limit {max_b})"
        assert 0 < ep["width"] <= MAX_WIDTH
        assert 0 < ep["height"] <= MAX_HEIGHT
        assert 0 < ep["fps"] <= 60
        assert ep["codec"] == "h264"
        assert 0.0 < ep["duration_s"] <= max_d + 0.05
        assert ep["frame_count"] > 0
        expected_frames = ep["fps"] * ep["duration_s"]
        assert abs(ep["frame_count"] - expected_frames) <= max(2, ep["fps"] * 0.15)

        if ep["storage_mode"] == "github_release":
            if ep["key"] in SP06_KEYS:
                expected_tag = "halo-demos-space-v1"
            elif ep["key"] in FRACTURE_RELEASE_KEYS:
                expected_tag = "halo-demos-fracture-v1"
            else:
                expected_tag = "halo-demos-v1"
            assert ep["release_tag"] == expected_tag
            assert ep["asset_url"] == (
                f"https://github.com/NomaDamas/Kinetra/releases/download/{ep['release_tag']}/{fname}"
            )
            assert ep["committed_path"] is None
        else:
            assert isinstance(ep["committed_path"], str) and ep["committed_path"].endswith(".mp4")

        # H1 platform_tag completeness & run hashes
        for comp in PLATFORM_TAG_H1_COMPONENTS:
            assert comp in ep["platform_tag"], f"{ep['key']}: missing H1 component {comp}"
        rh = ep["run_hashes"]
        assert len(rh["trajectory_hashes"]) >= 1
        assert len(rh["frames_digests"]) >= 1
        for hval in (*rh["trajectory_hashes"].values(), *rh["frames_digests"].values(), rh["halo_manifest_hash"]):
            assert SHA256_RE.match(hval), f"{ep['key']}: invalid run hash {hval!r}"

        assert ep["verification"]["passed"] is True, f"{ep['key']}: verification did not pass"


def test_manifest_captions_honesty_v1_v5_and_combat_safety(manifest: dict[str, Any]):
    for ep in manifest["episodes"]:
        seg_ids = tuple(s["id"] for s in ep["segments"])
        assert seg_ids == EXPECTED_SEGMENTS, f"{ep['key']}: unexpected segments {seg_ids}"

        all_texts = [ep["title_ko"]]
        for seg in ep["segments"]:
            assert seg["duration_s"] > 0
            assert seg["caption_count"] == len(seg["captions"]) >= 1
            all_texts.extend(c["text"] for c in seg["captions"])

        # L3 honesty notice must appear in captions
        assert any(L3_EMPTY_LABEL in t for t in all_texts), f"{ep['key']}: missing L3 notice"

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
                assert bad.casefold() not in folded, f"{ep['key']}: forbidden phrase {bad!r} in {txt!r}"

        if ep["is_combat"]:
            assert ep["key"] in ("cb09a", "cb09b", "fr04_arena_crawler")
            assert ep["safety_disclaimer"] == CB09A_SAFETY_DISCLAIMER
            for seg in ep["segments"]:
                seg_texts = [c["text"] for c in seg["captions"]]
                assert any(CB09A_SAFETY_DISCLAIMER in t for t in seg_texts), (
                    f"{ep['key']} seg={seg['id']}: missing mandatory combat safety disclaimer"
                )
            assert any(CB09A_SIMPLIFIED_MODEL_LABEL in t for t in all_texts), (
                f"{ep['key']}: missing simplified model label"
            )
        else:
            assert ep["key"] in ("v01", "v02", "fl05c", *SP06_KEYS, "fr04_voronoi_3planets", *PH02_KEYS)
            assert ep["safety_disclaimer"] is None

        if ep["key"] in SP06_KEYS:
            # V1 preview honesty: single space run must be marked not a verdict
            assert any("1회 실행. 판정이 아닙니다" in t for t in all_texts), f"{ep['key']}: missing L1 preview notice"
            # V4 camera presets present (tracking + orbit_overview)
            cam_kinds = {c["kind"] for c in ep["camera_presets"]}
            assert cam_kinds == {"tracking", "orbit_overview"}, f"{ep['key']}: missing space camera presets"
            # Non-weapon safety check on space captions
            for txt in all_texts:
                for weapon_term in ("미사일", "탄두", "신관", "로켓런처", "missile", "warhead", "icbm"):
                    assert weapon_term not in txt.casefold(), f"{ep['key']}: weapon term {weapon_term!r} in {txt!r}"

        if ep["key"] in FRACTURE_RELEASE_KEYS:
            # V1 honesty: mandatory simplified model label + single-run preview notice
            assert any(FRACTURE_MODEL_LABEL in t for t in all_texts), f"{ep['key']}: missing {FRACTURE_MODEL_LABEL}"
            assert any("1회 실행. 판정이 아닙니다" in t for t in all_texts), f"{ep['key']}: missing L1 preview notice"
            # CB-03 safety guard on every FR-04 / PH-02 caption & credit line
            for txt in (*all_texts, *ep["credits"]):
                guard_fracture_safety(txt, location=f"manifest:{ep['key']}")
            if ep["key"] == "fr04_arena_crawler":
                assert ep.get("export_policy") == "game_only"
                assert ep["verdict_summary"]["export_policy"] == "game_only"
                assert any(f"안전선 고지: {CB09A_SAFETY_DISCLAIMER} · {CB09A_SIMPLIFIED_MODEL_LABEL}" in t for t in all_texts)
            if ep["key"] in PH02_KEYS:
                assert ep["verdict_summary"]["backend_id"] == PHYSIKA_BACKEND_ID
                assert ep["verdict_summary"]["shard_count"] >= 200
                assert ep["platform_tag"]["engine"]["name"] == "physika_jolt"
                assert set(ep["verdict_summary"]["planets"].keys()) == {"earth", "mars", "moon"}
                assert any(PHYSIKA_BACKEND_ID in t for t in all_texts), f"{ep['key']}: missing H1 backend tag"
                for p_id, p_stats in ep["verdict_summary"]["planets"].items():
                    assert p_stats["shard_count"] >= 200, f"{ep['key']} {p_id}: shard_count < 200"
                    assert p_stats["debris_count"] > 0, f"{ep['key']} {p_id}: expected debris_count > 0"
                    assert p_stats["max_dust_tiles"] > 0, f"{ep['key']} {p_id}: expected max_dust_tiles > 0"


def test_fr04_fracture_trajectory_hashes_match_live_recomputation(manifest: dict[str, Any]):
    """V4 invariance: live MuJoCo FR-01 re-runs produce identical trajectory hashes to manifest.json."""
    by_key = {ep["key"]: ep for ep in manifest["episodes"]}

    ep1 = by_key["fr04_voronoi_3planets"]
    cfg1 = fhb.make_ep1_three_planet_config()
    for planet in ("earth", "mars", "moon"):
        tr = run_shatter_simulation(planet, cfg1)
        assert tr.shattered is True
        assert tr.mass_conservation_error_kg == 0.0
        assert ep1["run_hashes"]["trajectory_hashes"][planet] == "sha256:" + tr.trajectory_sha256

    ep2 = by_key["fr04_arena_crawler"]
    cfg2 = fhb.make_ep2_arena_crawler_config()
    tr2 = run_shatter_simulation("earth", cfg2)
    assert tr2.shattered is True
    assert tr2.mass_conservation_error_kg == 0.0
    assert ep2["run_hashes"]["trajectory_hashes"]["earth_barrier"] == "sha256:" + tr2.trajectory_sha256


def test_ph02_physika_trajectory_hashes_match_live_recomputation_if_installed(manifest: dict[str, Any]):
    """V4 invariance: live MIT Physika re-runs match manifest.json hashes (gracefully skipped in CI when absent)."""
    home = resolve_default_physika_home(None)
    if home is None or not (home / "physika_engine").is_file():
        pytest.skip("Standalone MIT Physika engine not installed on this runner (expected in GitHub CI).")

    backend = PhysikaFractureBackend(
        physika_home=home,
        deployment_mode=DeploymentMode.REDISTRIBUTED_ARTIFACT,
        threads=2,
    )
    report = backend.inspect_license()
    assert report.status is PhysikaLicenseStatus.CLEAN_MIT_APACHE

    by_key = {ep["key"]: ep for ep in manifest["episodes"]}
    ep = by_key["ph02_physika_tower_3planets"]
    for planet in ("earth", "mars", "moon"):
        spec = fhb.make_ph02_tower_spec(planet)
        take = backend.run(spec)
        assert take.shard_count >= 200
        assert ep["run_hashes"]["trajectory_hashes"][planet] == "sha256:" + take.trajectory_hash


def test_sp06_committed_trajectory_jsons_verify_v4_and_h1(manifest: dict[str, Any]):
    space_eps = [ep for ep in manifest["episodes"] if ep["key"] in SP06_KEYS]
    assert len(space_eps) == 3

    for ep in space_eps:
        traj_rel = ep["trajectory_json"]
        traj_path = REPO_ROOT / traj_rel
        assert traj_path.is_file(), f"{ep['key']}: missing committed trajectory JSON {traj_rel}"
        data = json.loads(traj_path.read_text(encoding="utf-8"))
        assert data["schema_version"] == "kinetra-space-replay/1"
        assert data["replay_mode"] == "recorded_replay"
        assert data["is_verdict"] is False
        assert "1회 실행. 판정이 아닙니다" in data["evidence_label"]
        assert L3_EMPTY_LABEL in data["l3_notice"]
        assert SHA256_RE.match(data["trajectory_hash"])
        assert SHA256_RE.match(data["frames_digest"])
        for comp in PLATFORM_TAG_H1_COMPONENTS:
            assert comp in data["platform_tag"], f"{ep['key']}: trajectory JSON missing H1 {comp}"

        samples = [
            sc.SpaceTrajectorySample(
                t_s=float(row["t_s"]),
                position_m=tuple(float(v) for v in row["position_m"]),
                velocity_m_s=tuple(float(v) for v in row["velocity_m_s"]),
                altitude_m=float(row["altitude_m"]),
                speed_m_s=float(row["speed_m_s"]),
                mass_kg=float(row["mass_kg"]),
                thrust_n=float(row["thrust_n"]),
                phase=str(row["phase"]),
            )
            for row in data["samples"]
        ]
        assert len(samples) >= 20
        # Verify camera presets do not mutate trajectory hash (V4)
        presets = (
            (sc.TRACKING_ORBITAL_PRESET, sc.ORBIT_OVERVIEW_PCI_PRESET)
            if data["coordinate_frame"] == "pci_3d"
            else (sc.TRACKING_LOCAL_PRESET, sc.ORBIT_OVERVIEW_LOCAL_PRESET)
        )
        unchanged, h_before, h_after = sc.verify_space_trajectory_unchanged(
            samples,
            presets,
            planet_radius_m=float(data["planet_radius_m"]),
        )
        assert unchanged and h_before == h_after

        if ep["key"] == "sp06_two_stage_leo":
            orb = data["orbital_elements"]
            assert orb is not None
            assert orb["orbit_achieved"] is True
            assert orb["periapsis_altitude_m"]["value"] >= 150_000.0
            assert 0.0 <= orb["eccentricity"]["value"] < 0.2


def test_space_camera_presets_v4_invariance_and_cb03_weapon_guard():
    samples = (
        sc.SpaceTrajectorySample(0.0, (6_378_137.0, 0.0, 0.0), (0.0, 7800.0, 0.0), 0.0, 7800.0, 1000.0, 0.0, "orbit"),
        sc.SpaceTrajectorySample(600.0, (5_500_000.0, 3_600_000.0, 800_000.0), (-4000.0, 6200.0, 1400.0), 220_000.0, 7500.0, 1000.0, 0.0, "orbit"),
    )
    unchanged, h1, h2 = sc.verify_space_trajectory_unchanged(
        samples,
        (sc.TRACKING_ORBITAL_PRESET, sc.ORBIT_OVERVIEW_PCI_PRESET),
        planet_radius_m=6_378_137.0,
    )
    assert unchanged and h1 == h2

    # CB-03 weapon name rejection on camera presets
    with pytest.raises(WeaponNameRejectedError):
        sc.SpaceCameraPreset(
            preset_id="icbm-tracking-cam",
            kind="tracking",
            label_ko="추적",
            coordinate_frame="pci_3d",
            distance_scale=1.0,
            min_distance_m=100.0,
            azimuth_deg=0.0,
            elevation_deg=10.0,
            orbit_sweep_deg=0.0,
            fov_deg=45.0,
            lead_fraction=0.0,
            badge="declared",
            source_ref="test",
        )


def test_committed_or_local_mp4_files_match_recorded_sha256(manifest: dict[str, Any]):
    """Validate sha256 & byte length of committed or local MP4s (H07 / SP06 / FR04 / PH02 env dirs)."""
    local_dir_env = os.environ.get("KINETRA_HALO_MP4_DIR")
    local_dir = Path(local_dir_env) if local_dir_env else None
    space_dir_env = os.environ.get("KINETRA_SPACE_HALO_MP4_DIR")
    space_dir = Path(space_dir_env) if space_dir_env else None
    fracture_dir_env = os.environ.get("KINETRA_FRACTURE_HALO_MP4_DIR")
    fracture_dir = Path(fracture_dir_env) if fracture_dir_env else None

    for ep in manifest["episodes"]:
        candidates: list[Path] = []
        if ep["committed_path"]:
            p = REPO_ROOT / ep["committed_path"]
            assert p.is_file(), f"Committed MP4 missing: {p}"
            candidates.append(p)
        if local_dir is not None and ep["key"] in H07_KEYS:
            p = local_dir / ep["filename"]
            assert p.is_file(), f"Rendered MP4 missing in KINETRA_HALO_MP4_DIR: {p}"
            candidates.append(p)
        if space_dir is not None and ep["key"] in SP06_KEYS:
            p = space_dir / ep["filename"]
            assert p.is_file(), f"Rendered SP-06 MP4 missing in KINETRA_SPACE_HALO_MP4_DIR: {p}"
            candidates.append(p)
        if fracture_dir is not None and ep["key"] in FRACTURE_RELEASE_KEYS:
            p = fracture_dir / ep["filename"]
            assert p.is_file(), f"Rendered fracture MP4 missing in KINETRA_FRACTURE_HALO_MP4_DIR: {p}"
            candidates.append(p)

        for mp4_path in candidates:
            assert mp4_path.stat().st_size == ep["size_bytes"], (
                f"{ep['filename']}: size mismatch {mp4_path.stat().st_size} != {ep['size_bytes']}"
            )
            assert _sha256_file(mp4_path) == ep["sha256"], (
                f"{ep['filename']}: sha256 mismatch"
            )
