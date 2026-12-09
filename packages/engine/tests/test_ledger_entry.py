"""L-02d (#185): Automated asset ledger entry generation, SPDX validation, append-only writer, and share gate.

Tests verify:
1. Schema/header drift check: `LEDGER_COLUMNS` and `LEDGER_KINDS` match `tools/assets/credits.py` verbatim.
2. SPDX license validation accepts every allowlisted identifier and valid compound expressions (`AND`, `OR`,
   `WITH`, `LicenseRef-*` with `LicenseRef 사유: ...`), and rejects missing, disallowed, NC, NOASSERTION,
   NONE, UNKNOWN, lowercase, and malformed licenses via `LicenseRejectedError`.
3. URL, author, date, hash, and repo-relative path validation reject placeholders, newlines, surrounding
   whitespace, path traversal (`..`, absolute, backslash), invalid dates, and malformed SHA-256 digests.
4. End-to-end integration with L-02a (`glb_import.normalize_glb`) -> `build_project_asset_record` ->
   `build_ledger_entry_from_import` -> `append_ledger_entries` -> `tools/assets/credits.py` (`read_ledger`
   + `render`) and `scripts/check_assets.py` (`check`) passes with 0 errors.
5. Append-only invariants: appending never alters existing bytes, rejects duplicate `에셋 ID` and duplicate
   `kind=asset` `경로`, validates files & unmodified hashes when `repo_root` is supplied, and handles files
   missing a trailing newline cleanly.
6. V5 share gate (`evaluate_share_gate` / `assert_shareable`): blocks sharing when provenance or license is
   missing/disallowed, or when a repository asset lacks a matching ledger row or fails file/hash checks;
   allows sharing when provenance and ledger entries are valid.
7. Real repository `assets/LEDGER.csv` round-trips through `read_ledger_entries` without error.
"""

from __future__ import annotations

import importlib.util
import struct
import sys
from datetime import date
from pathlib import Path

import pytest

from kinetra_core import Badge
from kinetra_engine.parts import _tessellate as tess
from kinetra_engine.parts.glb_import import (
    AssetLicenseProvenance,
    NormalizationConfig,
    OriginAlignment,
    SourceUnit,
    UpAxis,
    normalize_glb,
)
from kinetra_engine.parts.ledger_entry import (
    LEDGER_COLUMNS,
    LEDGER_KINDS,
    LedgerAppendError,
    LedgerEntry,
    LedgerEntryError,
    LedgerKind,
    LicenseRejectedError,
    ProjectAssetRecord,
    ShareBlockedError,
    append_ledger_entries,
    assert_shareable,
    build_ledger_entry_for_file,
    build_ledger_entry_from_import,
    build_project_asset_record,
    default_attribution,
    evaluate_share_gate,
    init_ledger_file,
    is_repo_asset_path,
    make_asset_id,
    normalize_repo_path,
    read_ledger_entries,
    sha256_bytes,
    sha256_file,
    validate_iso_date,
    validate_sha256_digest,
    validate_source_urls,
    validate_spdx_license,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
CREDITS_PATH = REPO_ROOT / "tools" / "assets" / "credits.py"
CHECK_ASSETS_PATH = REPO_ROOT / "scripts" / "check_assets.py"
REAL_LEDGER_PATH = REPO_ROOT / "assets" / "LEDGER.csv"


@pytest.fixture(scope="module")
def credits_mod():
    spec = importlib.util.spec_from_file_location("kinetra_tools_assets_credits_test", CREDITS_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def check_assets_mod():
    spec = importlib.util.spec_from_file_location("kinetra_scripts_check_assets_test", CHECK_ASSETS_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _pad4(b: bytes, fill: bytes) -> bytes:
    return b + fill * (-len(b) % 4)


def _make_sample_glb(sx: float = 0.5, sy: float = 0.4, sz: float = 0.3) -> bytes:
    """Create a minimal valid glTF 2.0 binary `.glb` box fixture."""
    import json

    mesh = tess.box(sx, sy, sz)
    pos_bytes = struct.pack(f"<{len(mesh.positions)}f", *mesh.positions)
    stored_pos = struct.unpack(f"<{len(mesh.positions)}f", pos_bytes)
    cols = [stored_pos[k::3] for k in range(3)]
    nor_bytes = struct.pack(f"<{len(mesh.normals)}f", *mesh.normals)
    idx_bytes = struct.pack(f"<{len(mesh.indices)}H", *mesh.indices)

    bin_buf = bytearray()
    views: list[dict] = []
    accessors: list[dict] = []

    def add(payload: bytes, target: int, acc: dict) -> int:
        off = len(bin_buf)
        bin_buf.extend(_pad4(payload, b"\x00"))
        views.append({"buffer": 0, "byteOffset": off, "byteLength": len(payload), "target": target})
        accessors.append({"bufferView": len(views) - 1, "byteOffset": 0, **acc})
        return len(accessors) - 1

    pos_acc = add(
        pos_bytes,
        34962,
        {
            "componentType": 5126,
            "count": mesh.vertex_count,
            "type": "VEC3",
            "min": [min(c) for c in cols],
            "max": [max(c) for c in cols],
        },
    )
    nor_acc = add(nor_bytes, 34962, {"componentType": 5126, "count": mesh.vertex_count, "type": "VEC3"})
    idx_acc = add(idx_bytes, 34963, {"componentType": 5123, "count": len(mesh.indices), "type": "SCALAR"})

    doc = {
        "asset": {"version": "2.0", "generator": "test_ledger_entry"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "box", "mesh": 0}],
        "meshes": [{"name": "box", "primitives": [{"attributes": {"POSITION": pos_acc, "NORMAL": nor_acc}, "indices": idx_acc}]}],
        "buffers": [{"byteLength": len(bin_buf)}],
        "bufferViews": views,
        "accessors": accessors,
    }
    json_chunk = _pad4(json.dumps(doc, separators=(",", ":")).encode("utf-8"), b" ")
    bin_chunk = _pad4(bytes(bin_buf), b"\x00")
    total = 12 + 8 + len(json_chunk) + 8 + len(bin_chunk)
    return (
        struct.pack("<III", 0x46546C67, 2, total)
        + struct.pack("<II", len(json_chunk), 0x4E4F534A)
        + json_chunk
        + struct.pack("<II", len(bin_chunk), 0x004E4942)
        + bin_chunk
    )


def _sample_entry(**overrides) -> LedgerEntry:
    base = dict(
        asset_id="asset-import-rover-wheel",
        path="assets/props/rover_wheel.glb",
        source_url="https://example.org/models/rover-wheel.glb https://example.org/license",
        author="Jane Doe",
        license_spdx="CC-BY-4.0",
        received_date="2026-12-09",
        original_hash=sha256_bytes(b"rover-wheel-raw-bytes"),
        changes="없음",
        usage="시각: 로버 바퀴 메시",
        attribution="Rover Wheel by Jane Doe (CC-BY-4.0)",
        reviewer="omp",
        kind=LedgerKind.ASSET,
    )
    base.update(overrides)
    return LedgerEntry(**base)


# --- 1. Drift & real-ledger compatibility -------------------------------------------------------------------------


def test_ledger_schema_matches_tools_assets_credits(credits_mod):
    assert list(LEDGER_COLUMNS) == credits_mod.COLUMNS
    assert LEDGER_KINDS == credits_mod.KINDS


def test_read_real_repo_ledger_succeeds(credits_mod):
    ours = read_ledger_entries(REAL_LEDGER_PATH)
    theirs = credits_mod.read_ledger(REAL_LEDGER_PATH)
    assert len(ours) == len(theirs)
    assert len(ours) > 0
    for entry, raw_row in zip(ours, theirs):
        assert entry.to_row_dict() == raw_row


# --- 2. SPDX license validation -----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "expr",
    [
        "CC0-1.0",
        "CC-BY-4.0",
        "CC-BY-SA-4.0",
        "MIT",
        "Apache-2.0",
        "MIT OR Apache-2.0",
        "(MIT OR Apache-2.0) AND Zlib",
        "GPL-2.0-or-later WITH Classpath-exception-2.0",
    ],
)
def test_import_license_accepts_allowed_spdx(expr):
    assert validate_spdx_license(expr) == expr


@pytest.mark.parametrize(
    "bad_expr",
    [
        "",
        "   ",
        "CC-BY-NC-4.0",
        "CC-BY-NC-SA-4.0",
        "NOASSERTION",
        "NONE",
        "UNKNOWN",
        "MIT AND NOASSERTION",
        "WTFPL",
        "Proprietary",
        "mit",
        "MIT and Zlib",
        "MIT AND",
        "(MIT",
        "MIT WITH Bad-Exception",
        "MIT\n",
        " MIT",
        "LicenseRef-Custom-Without-Reason",
    ],
)
def test_import_license_rejects_missing_and_disallowed_spdx(bad_expr):
    with pytest.raises(LicenseRejectedError):
        validate_spdx_license(bad_expr)


def test_import_license_licenseref_requires_reason():
    with pytest.raises(LicenseRejectedError):
        validate_spdx_license("LicenseRef-Vendor-CAD", changes_note="없음")
    with pytest.raises(LicenseRejectedError):
        validate_spdx_license("LicenseRef-Vendor-CAD", changes_note="LicenseRef 사유:   ")
    assert (
        validate_spdx_license(
            "LicenseRef-Vendor-CAD",
            changes_note="없음. LicenseRef 사유: 벤더 상업 사용 허가서 확인 완료",
        )
        == "LicenseRef-Vendor-CAD"
    )


# --- 3. Field & primitive validators ------------------------------------------------------------------------------


def test_validators_reject_invalid_urls_dates_hashes_and_paths():
    assert validate_source_urls("https://example.org/a.glb https://example.org/license") == (
        "https://example.org/a.glb https://example.org/license"
    )
    assert validate_source_urls(["https://example.org/a.glb", "http://example.org/b"]) == (
        "https://example.org/a.glb http://example.org/b"
    )
    for bad_url in ("", "   ", "ftp://example.org/a.glb", "not-a-url", "https://example.org/a\nb", "TBD", "https://"):
        with pytest.raises(LedgerEntryError):
            validate_source_urls(bad_url)

    assert validate_iso_date(date(2026, 12, 9)) == "2026-12-09"
    for bad_date in ("2026-13-01", "2026-02-30", "20261209", "2026-1-9", "2026-12-09T00:00"):
        with pytest.raises(LedgerEntryError):
            validate_iso_date(bad_date)

    good_hash = sha256_bytes(b"abc")
    assert validate_sha256_digest(good_hash) == good_hash
    for bad_hash in ("sha256:abc", "sha256:" + "A" * 64, "md5:" + "0" * 64, "0" * 64):
        with pytest.raises(LedgerEntryError):
            validate_sha256_digest(bad_hash)

    assert normalize_repo_path("assets/props/wheel.glb") == "assets/props/wheel.glb"
    for bad_path in ("", "/etc/passwd", "../secret.glb", "assets/../x.glb", "assets\\x.glb", "C:x.glb", " assets/a.glb"):
        with pytest.raises(LedgerEntryError):
            normalize_repo_path(bad_path)

    assert is_repo_asset_path("assets/props/wheel.glb") is True
    assert is_repo_asset_path("apps/studio/public/models/wheel.glb") is True
    assert is_repo_asset_path("assets/LEDGER.csv") is False
    assert is_repo_asset_path("packages/engine/README.md") is False


def test_entry_rejects_placeholders_newlines_and_bad_kind():
    with pytest.raises(LedgerEntryError):
        _sample_entry(author="TBD")
    with pytest.raises(LedgerEntryError):
        _sample_entry(author="unknown")
    with pytest.raises(LedgerEntryError):
        _sample_entry(usage="a\nb")
    with pytest.raises(LedgerEntryError):
        _sample_entry(attribution=" leading")
    with pytest.raises(LedgerEntryError):
        _sample_entry(kind="tool")
    with pytest.raises(LicenseRejectedError):
        _sample_entry(license_spdx="CC-BY-NC-4.0")


def test_make_asset_id_and_default_attribution():
    assert make_asset_id("Mars Rover Wheel v2") == "asset-import-mars-rover-wheel-v2"
    # Non-ASCII name produces deterministic ASCII-safe fallback slug
    ko_id = make_asset_id("화성 탐사선 바퀴")
    assert ko_id.startswith("asset-import-")
    assert ko_id == make_asset_id("화성 탐사선 바퀴")
    assert default_attribution("Wheel", "Ada Lovelace", "CC0-1.0") == "Wheel, Ada Lovelace. CC0-1.0."


# --- 4. L-02a integration + credits.py + check_assets.py end-to-end -----------------------------------------------


def test_import_license_end_to_end_with_glb_import_credits_and_check_assets(
    tmp_path: Path, credits_mod, check_assets_mod
):
    raw_glb = _make_sample_glb(200.0, 100.0, 50.0)
    prov = AssetLicenseProvenance(
        asset_name="Lunar Wheel",
        origin="Open 3D Hardware Archive",
        author="Ada Lovelace",
        license_spdx="CC-BY-4.0",
        badge=Badge.CITE,
        url="https://example.org/hardware/lunar-wheel.glb",
    )
    norm = normalize_glb(
        raw_glb,
        config=NormalizationConfig(
            source_unit=SourceUnit.MM,
            source_up_axis=UpAxis.Y_UP,
            origin_alignment=OriginAlignment.CENTER_XY_GROUND_Z,
        ),
        provenance=prov,
    )

    # 1. Record provenance into the project
    project_record = build_project_asset_record(
        norm,
        received_date="2026-12-09",
        repo_path="assets/imported/lunar_wheel.glb",
    )
    assert project_record.asset_id == "asset-import-lunar-wheel"
    assert project_record.source_sha256 == norm.source_sha256
    assert project_record.normalized_sha256 == norm.normalized_sha256
    assert project_record.license_spdx == "CC-BY-4.0"
    assert project_record.to_provenance().badge is Badge.CITE
    # Round-trip JSON dict representation
    assert ProjectAssetRecord.from_dict(project_record.to_dict()) == project_record

    # 2. Place normalized GLB in a temporary repo tree and append ledger entry
    asset_file = tmp_path / "assets" / "imported" / "lunar_wheel.glb"
    asset_file.parent.mkdir(parents=True, exist_ok=True)
    asset_file.write_bytes(norm.normalized_glb)

    ledger_file = tmp_path / "assets" / "LEDGER.csv"
    entry = build_ledger_entry_from_import(
        norm,
        repo_path="assets/imported/lunar_wheel.glb",
        received_date="2026-12-09",
        reviewer="omp",
    )
    res = append_ledger_entries(ledger_file, entry, create_if_missing=True, repo_root=tmp_path)
    assert res.previous_row_count == 0
    assert res.total_row_count == 1
    assert res.appended_ids == ("asset-import-lunar-wheel",)

    # 3. Verify compatibility with tools/assets/credits.py
    parsed_by_credits = credits_mod.read_ledger(ledger_file)
    assert len(parsed_by_credits) == 1
    assert parsed_by_credits[0]["에셋 ID"] == "asset-import-lunar-wheel"
    assert parsed_by_credits[0]["라이선스(SPDX)"] == "CC-BY-4.0"
    assert parsed_by_credits[0]["원본 해시"] == norm.source_sha256
    credits_md = credits_mod.render(parsed_by_credits)
    (tmp_path / "CREDITS.md").write_text(credits_md, encoding="utf-8")

    # 4. Verify scripts/check_assets.py passes cleanly (normalized derivative skips raw-hash check honestly)
    check_report = check_assets_mod.check(tmp_path)
    assert check_report.errors == []
    assert check_report.assets == 1
    assert check_report.files == 1
    assert check_report.hash_skipped == ["asset-import-lunar-wheel"]

    # 5. Also verify an unmodified asset written via build_ledger_entry_for_file passes exact SHA-256 check
    raw_file = tmp_path / "assets" / "imported" / "raw_bracket.glb"
    raw_file.write_bytes(raw_glb)
    unmodified_entry = build_ledger_entry_for_file(
        raw_file,
        repo_root=tmp_path,
        source_url="https://example.org/hardware/raw-bracket.glb",
        author="Grace Hopper",
        license_spdx="CC0-1.0",
        received_date="2026-12-09",
        reviewer="omp",
    )
    res2 = append_ledger_entries(ledger_file, unmodified_entry, repo_root=tmp_path)
    assert res2.previous_row_count == 1
    assert res2.total_row_count == 2
    (tmp_path / "CREDITS.md").write_text(credits_mod.generate(ledger_file), encoding="utf-8")

    check_report2 = check_assets_mod.check(tmp_path)
    assert check_report2.errors == []
    assert check_report2.assets == 2
    assert check_report2.hashed == 1
    assert sha256_file(raw_file) == unmodified_entry.original_hash


# --- 5. Append-only guarantees & duplicate/tamper rejection -------------------------------------------------------


def test_append_only_preserves_existing_bytes_verbatim_and_rejects_duplicates(tmp_path: Path, credits_mod):
    ledger = tmp_path / "assets" / "LEDGER.csv"
    init_ledger_file(ledger)
    # init refuses overwrite
    with pytest.raises(LedgerAppendError):
        init_ledger_file(ledger)

    e1 = _sample_entry(asset_id="asset-a", path="assets/a.glb", original_hash=sha256_bytes(b"a"))
    e2 = _sample_entry(asset_id="asset-b", path="assets/b.glb", original_hash=sha256_bytes(b"b"))

    append_ledger_entries(ledger, e1)
    bytes_after_e1 = ledger.read_bytes()

    # Duplicate asset_id rejected without modifying file
    with pytest.raises(LedgerAppendError, match="에셋 ID 중복"):
        append_ledger_entries(ledger, _sample_entry(asset_id="asset-a", path="assets/other.glb"))
    assert ledger.read_bytes() == bytes_after_e1

    # Duplicate asset path rejected without modifying file
    with pytest.raises(LedgerAppendError, match="에셋 하나에 행 하나"):
        append_ledger_entries(ledger, _sample_entry(asset_id="asset-other", path="assets/a.glb"))
    assert ledger.read_bytes() == bytes_after_e1

    # Append e2 and verify prefix bytes are strictly identical (append-only)
    append_ledger_entries(ledger, e2)
    bytes_after_e2 = ledger.read_bytes()
    assert bytes_after_e2.startswith(bytes_after_e1)
    assert len(credits_mod.read_ledger(ledger)) == 2


def test_append_handles_missing_trailing_newline_and_validates_repo_files(tmp_path: Path, credits_mod):
    ledger = tmp_path / "assets" / "LEDGER.csv"
    f1 = tmp_path / "assets" / "one.glb"
    f2 = tmp_path / "assets" / "two.glb"
    f1.parent.mkdir(parents=True, exist_ok=True)
    f1.write_bytes(b"one")
    f2.write_bytes(b"two")

    e1 = _sample_entry(asset_id="asset-one", path="assets/one.glb", original_hash=sha256_bytes(b"one"))
    e2 = _sample_entry(asset_id="asset-two", path="assets/two.glb", original_hash=sha256_bytes(b"two"))

    append_ledger_entries(ledger, e1, create_if_missing=True, repo_root=tmp_path)
    # Strip trailing newline to simulate a hand-edited CSV without trailing LF
    stripped = ledger.read_bytes().rstrip(b"\n")
    ledger.write_bytes(stripped)

    append_ledger_entries(ledger, e2, repo_root=tmp_path)
    assert ledger.read_bytes().startswith(stripped + b"\n")
    assert len(credits_mod.read_ledger(ledger)) == 2

    # Hash mismatch on unmodified file is rejected when repo_root is provided
    f3 = tmp_path / "assets" / "three.glb"
    f3.write_bytes(b"actual-content")
    wrong_hash_entry = _sample_entry(
        asset_id="asset-three",
        path="assets/three.glb",
        original_hash=sha256_bytes(b"different-content"),
        changes="없음",
    )
    with pytest.raises(LedgerAppendError, match="해시가 원장과 다르다"):
        append_ledger_entries(ledger, wrong_hash_entry, repo_root=tmp_path)


# --- 6. V5 Share Gate (출처를 모르면 공유가 막힌다) ---------------------------------------------------------------


def test_import_license_share_gate_blocks_missing_provenance_disallowed_license_and_missing_ledger(tmp_path: Path):
    # Case A: unknown / placeholder origin or disallowed license in raw project payload blocks sharing
    raw_bad_assets = [
        {
            "asset_id": "asset-unknown",
            "asset_name": "Mystery Mesh",
            "origin": "unknown",
            "author": "Alice",
            "license_spdx": "CC0-1.0",
            "source_sha256": sha256_bytes(b"mystery"),
        },
        {
            "asset_id": "asset-nc",
            "asset_name": "NC Mesh",
            "origin": "Some Site",
            "author": "Bob",
            "license_spdx": "CC-BY-NC-4.0",
            "source_sha256": sha256_bytes(b"nc"),
        },
        {
            "asset_id": "asset-nolicense",
            "asset_name": "No License Mesh",
            "origin": "Some Site",
            "author": "Carol",
            "license_spdx": "",
            "source_sha256": sha256_bytes(b"nl"),
        },
    ]
    report = evaluate_share_gate(raw_bad_assets)
    assert report.allowed is False
    assert report.checked_count == 3
    codes = {f.asset_id: f.code for f in report.findings}
    assert codes["asset-unknown"] == "PROVENANCE_INVALID"
    assert codes["asset-nc"] == "LICENSE_REJECTED"
    assert codes["asset-nolicense"] == "LICENSE_REJECTED"

    with pytest.raises(ShareBlockedError) as exc_info:
        assert_shareable(raw_bad_assets)
    assert len(exc_info.value.reasons) == 3

    # Case B: user-local declared asset with valid provenance & license (not committed in repo) passes
    local_record = ProjectAssetRecord(
        asset_id="asset-local-chassis",
        asset_name="Custom Chassis",
        origin="Self-authored in Blender",
        author="User Engineer",
        license_spdx="CC0-1.0",
        source_sha256=sha256_bytes(b"chassis"),
        badge=Badge.DECLARED,
    )
    local_report = assert_shareable([local_record])
    assert local_report.allowed is True
    assert local_report.checked_count == 1

    # Case C: repo-tracked asset without ledger row is blocked
    repo_asset_file = tmp_path / "assets" / "props" / "fin.glb"
    repo_asset_file.parent.mkdir(parents=True, exist_ok=True)
    fin_bytes = b"fin-glb-bytes"
    repo_asset_file.write_bytes(fin_bytes)

    repo_record = ProjectAssetRecord(
        asset_id="asset-import-fin",
        asset_name="Rocket Fin",
        origin="Open Rocket Parts",
        author="Designer",
        license_spdx="MIT",
        source_sha256=sha256_bytes(fin_bytes),
        source_url="https://example.org/fin.glb",
        badge=Badge.CITE,
        repo_path="assets/props/fin.glb",
    )
    ledger = tmp_path / "assets" / "LEDGER.csv"
    init_ledger_file(ledger)

    blocked = evaluate_share_gate([repo_record], ledger_path=ledger, repo_root=tmp_path)
    assert blocked.allowed is False
    assert blocked.findings[0].code == "LEDGER_ROW_MISSING"

    # Case D: after appending matching ledger entry, share gate passes
    entry = repo_record.to_ledger_entry(received_date="2026-12-09", reviewer="omp")
    append_ledger_entries(ledger, entry, repo_root=tmp_path)

    ok_report = assert_shareable([repo_record], ledger_path=ledger, repo_root=tmp_path)
    assert ok_report.allowed is True
    assert ok_report.findings == ()

    # Case E: tampering with the on-disk unmodified asset file blocks sharing again
    repo_asset_file.write_bytes(b"tampered-fin-bytes")
    tampered = evaluate_share_gate([repo_record], ledger_path=ledger, repo_root=tmp_path)
    assert tampered.allowed is False
    assert tampered.findings[0].code == "ASSET_HASH_MISMATCH"
