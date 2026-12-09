"""Consistency tests for `docs/decisions/engine.md` (A0-05c, #477).

Verifies that:
1. The founder approval record (2026-11-11, issues #54 / PR #434, 8.2 questions 1~7, exact comment URL)
   and the `[제안]` retention note appear in both the header and Section 8.3.
2. Pre-merge / open-PR wording (`열린 PR`, `승인 대기`, `PR 브랜치`, stale branch/commit refs) is gone
   from the evidence table and body (excluding the historical 8.2 question table as approved).
3. Measured A0-02a, A0-02b, and A0-02c numbers cited in `docs/decisions/engine.md` Sections 3.1, 3.2(나/다/라),
   and 3.5 match the merged `spikes/web-client/REPORT.md` and `spikes/webxr/REPORT.md` reports verbatim.
4. Decisions D1~D6 remain intact.
"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ENGINE_DOC = ROOT / "docs" / "decisions" / "engine.md"
WEB_CLIENT_REPORT = ROOT / "spikes" / "web-client" / "REPORT.md"
WEBXR_REPORT = ROOT / "spikes" / "webxr" / "REPORT.md"
DEV_RESOURCES_DOC = ROOT / "docs" / "process" / "dev-resources.md"
WASM_REPORT = ROOT / "spikes" / "mujoco-wasm" / "REPORT.md"
GODOT_REPORT = ROOT / "spikes" / "godot-jolt" / "REPORT.md"

APPROVAL_COMMENT_URL = "https://github.com/NomaDamas/Kinetra/issues/54#issuecomment-6789390012"
NUMBER_RE = re.compile(r"(?<![A-Za-z0-9_#])(\d+(?:,\d{3})*(?:\.\d+)?(?:e[+-]?\d+)?)(?![A-Za-z0-9_])")


def _section(text: str, heading: str, next_heading: str | None = None) -> str:
    start = text.index(heading)
    if next_heading is None:
        return text[start:]
    end = text.index(next_heading, start + len(heading))
    return text[start:end]


def _extract_web_client_sections() -> tuple[str, str]:
    text = WEB_CLIENT_REPORT.read_text(encoding="utf-8")
    a02a = _section(text, "## A0-02a.", "## A0-02c.")
    a02c = _section(text, "## A0-02c.", "## A0-02a-f.")
    return a02a, a02c


def test_header_and_section_8_3_record_founder_approval() -> None:
    text = ENGINE_DOC.read_text(encoding="utf-8")
    header = _section(text, "# 결정: 엔진과 클라이언트 (A0-05)", "## 요약")
    section_8_3 = _section(text, "### 8.3 승인 기록")

    assert "승인됨 (2026-11-11, 창업자)" in header
    assert "창업자 승인 대기" not in header
    assert APPROVAL_COMMENT_URL in header
    assert "#54" in header
    assert "#434" in header
    assert "8.2절 질문 1~7" in header
    assert "`[제안]`" in header

    assert "2026-11-11" in section_8_3
    assert APPROVAL_COMMENT_URL in section_8_3
    assert "8.2절 질문 1~7" in section_8_3
    assert "#434" in section_8_3
    assert "**대기.**" not in section_8_3


def test_no_stale_open_pr_or_branch_references() -> None:
    text = ENGINE_DOC.read_text(encoding="utf-8")
    # Section 8.2 preserves the verbatim questions posed at approval time; everything outside it
    # must reflect the merged main paths and PR numbers.
    before_8_2 = text[: text.index("### 8.2 창업자가 정할 것")]
    after_8_2 = _section(text, "### 8.3 승인 기록")
    checked = before_8_2 + "\n" + after_8_2

    for stale in (
        "열린 PR",
        "머지 전",
        "승인 대기",
        "머지 대기",
        "PR 브랜치",
        "1ca561b",
        "acbf93f",
        "932b588",
        "a0-02a-web-pose-stream",
        "a0-02c-share-link",
        "a0-02b-webxr-spike",
    ):
        assert stale not in checked, f"stale pre-merge token found in engine.md: {stale!r}"

    evidence = _section(text, "## 읽은 증거", "## 1. 맥락")
    assert "| A0-02a 렌더·포즈 스트림 | `spikes/web-client/REPORT.md` | main (PR #415)" in evidence
    assert "| A0-02c 공유 링크 | 같은 파일 | main (PR #465" in evidence
    assert "| A0-02b WebXR | `spikes/webxr/REPORT.md` | main (PR #437) |" in evidence


def test_section_3_2_b_c_d_numbers_match_merged_reports_verbatim() -> None:
    engine_text = ENGINE_DOC.read_text(encoding="utf-8")
    a02a_report, a02c_report = _extract_web_client_sections()
    webxr_report = WEBXR_REPORT.read_text(encoding="utf-8")
    dev_resources = DEV_RESOURCES_DOC.read_text(encoding="utf-8")
    wasm_report = WASM_REPORT.read_text(encoding="utf-8")
    godot_report = GODOT_REPORT.read_text(encoding="utf-8")

    # (나) 실시간 플레이: A0-02a + A0-01b
    sec_b = _section(engine_text, "**(나) 실시간 플레이**", "**(다) XR**")
    src_b = a02a_report + "\n" + wasm_report
    missing_b = [n for n in NUMBER_RE.findall(sec_b) if n not in src_b]
    assert not missing_b, f"3.2(나) numbers missing from A0-02a/A0-01b reports: {missing_b}"

    # (다) XR: A0-02b + dev-resources
    sec_c = _section(engine_text, "**(다) XR**", "**(라) 웹 공유**")
    src_c = webxr_report + "\n" + dev_resources
    missing_c = [n for n in NUMBER_RE.findall(sec_c) if n not in src_c]
    assert not missing_c, f"3.2(다) numbers missing from A0-02b/dev-resources reports: {missing_c}"

    # Explicit verbatim check for the A0-02b values that changed on merge
    for token in ("17.10 ms", "58.5 fps", "16.7 / 29.8 / 31 ms", "7.15e-8 m", "1e-4 m"):
        assert token in sec_c, f"expected merged A0-02b token {token!r} in 3.2(다)"
        assert token.split(" ")[0] in webxr_report
    for obsolete in ("16.66 ms", "17.3 / 17.8 ms"):
        assert obsolete not in engine_text, f"obsolete pre-merge A0-02b token {obsolete!r} still in engine.md"

    # (라) 웹 공유: A0-02c + Godot + WASM
    sec_d = _section(engine_text, "**(라) 웹 공유**", "**(마) 결정론**")
    src_d = a02c_report + "\n" + godot_report + "\n" + wasm_report
    missing_d = [n for n in NUMBER_RE.findall(sec_d) if n not in src_d]
    assert not missing_d, f"3.2(라) numbers missing from A0-02c/Godot/WASM reports: {missing_d}"

    # Explicit verbatim check for the A0-02c values that changed on merge (PR #465)
    expected_a02c = (
        "703,278",
        "260,478",
        "233,089",
        "160,703",
        "120,646",
        "71 / 59 ms",
        "145 / 143 ms",
        "811 / 794 ms",
        "3,207 / 3,049 ms",
        "11,299 / 10,712 ms",
    )
    for token in expected_a02c:
        assert token in sec_d, f"expected merged A0-02c token {token!r} in 3.2(라)"
    for number in ("71", "59", "145", "143", "811", "794", "3,207", "3,049", "11,299", "10,712"):
        assert number in a02c_report, f"expected {number!r} verbatim in spikes/web-client/REPORT.md A0-02c"
    for obsolete in ("49 / 48 ms", "119 / 116 ms", "809 / 783 ms", "3,198 / 3,042 ms", "11,312 / 10,739 ms"):
        assert obsolete not in engine_text, f"obsolete pre-merge A0-02c token {obsolete!r} still in engine.md"


def test_section_3_1_and_3_5_reflect_merged_a0_02c_values() -> None:
    engine_text = ENGINE_DOC.read_text(encoding="utf-8")
    _, a02c_report = _extract_web_client_sections()

    sec_3_1 = _section(engine_text, "### 3.1 머신, 소프트웨어, 시드", "### 3.2 요구별 측정")
    assert "A0-02c 15~120(SwiftShader 15~46, Metal 22~120)" in sec_3_1
    assert "A0-02c 8~19" not in sec_3_1
    for token in ("15~120", "15~46", "22~120"):
        assert token in a02c_report

    sec_3_5 = _section(engine_text, "### 3.5 문턱 대조와 확정안", "## 4. S1 주 클라이언트")
    assert "794~811 ms" in sec_3_5
    assert "3,049~3,207 ms" in sec_3_5
    assert "0.78~0.81 s" not in sec_3_5


def test_decisions_d1_through_d6_remain_unchanged() -> None:
    engine_text = ENGINE_DOC.read_text(encoding="utf-8")
    sec_4_2 = _section(engine_text, "### 4.2 결정안", "### 4.3 포기한 것")
    for decision_id in ("| D1 |", "| D2 |", "| D3 |", "| D4 |", "| D5 |", "| D6 |"):
        assert decision_id in sec_4_2
