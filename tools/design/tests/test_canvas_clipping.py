"""디자인 시스템 캔버스 아트보드 기하·잘림 자동 점검 테스트 (D0-02f, #427).

    uv run pytest tools/design/tests -q   (저장소 루트에서)

정적 기하·DOM 파서·CLI 분기는 브라우저 없이 항상 실행된다.
헤드리스 Chrome/Chromium이 설치된 환경에서는 원본 `build_export.py --measure`로
실제 자연 높이와 콘텐츠 잘림 여부까지 검증한다.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import check_clipping as clip  # noqa: E402


def test_static_geometry_all_artboards_match_canvas_and_border_box():
    rows = clip.inspect_static_geometry()
    assert len(rows) == 11
    for r in rows:
        assert r.geometry_ok, r
        assert r.padding_px == 48, r.name


def test_build_export_measure_generates_valid_measure_html(tmp_path):
    res = subprocess.run(
        [sys.executable, str(clip.BUILDER), str(clip.SOURCE), str(tmp_path), "--measure"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr
    measure_html = (tmp_path / "measure.html").read_text(encoding="utf-8")
    assert '<pre id="out"></pre>' in measure_html
    assert "ENDMEASURE" in measure_html
    # --measure 모드에서는 고정 height 대신 자연 높이를 재므로 min-height가 없다
    for board in ("Tokens-Scale.dc.html", "Inspector.dc.html", "AgentBar.dc.html"):
        assert f'data-board="{board}"' in measure_html


def test_parse_measure_dom_distinguishes_padding_overflow_from_content_clip():
    canvas = {
        "boards": {
            "Tokens-Scale.dc.html": {"w": 1440, "h": 1100, "title": "A. 토큰"},
            "Inspector.dc.html": {"w": 1440, "h": 920, "title": "D. 인스펙터"},
            "Clipped.dc.html": {"w": 1440, "h": 800, "title": "잘림 예시"},
        }
    }
    dom = (
        '<pre id="out">MEASURE'
        + json.dumps(
            [
                {"name": "Tokens-Scale.dc.html", "natural": 1102, "overflowX": 0},
                {"name": "Inspector.dc.html", "natural": 867, "overflowX": 0},
                {"name": "Clipped.dc.html", "natural": 860, "overflowX": 0},
            ]
        )
        + "ENDMEASURE</pre>"
        + '<pre id="content-out">CONTENT'
        + json.dumps(
            [
                {"name": "Tokens-Scale.dc.html", "contentBottom": 1054, "paddingBottom": 48},
                {"name": "Inspector.dc.html", "contentBottom": 819, "paddingBottom": 48},
                {"name": "Clipped.dc.html", "contentBottom": 812, "paddingBottom": 48},
            ]
        )
        + "ENDCONTENT</pre>"
    )
    rows = {r.name: r for r in clip.parse_measure_dom(dom, canvas)}

    ts = rows["Tokens-Scale.dc.html"]
    assert ts.box_delta_px == 2
    assert ts.content_delta_px == -46
    assert ts.box_overflows is True
    assert ts.content_clipped is False

    insp = rows["Inspector.dc.html"]
    assert insp.box_delta_px == -53
    assert insp.content_delta_px == -101
    assert insp.box_overflows is False
    assert insp.content_clipped is False

    clipped = rows["Clipped.dc.html"]
    assert clipped.box_delta_px == 60
    assert clipped.content_delta_px == 12
    assert clipped.box_overflows is True
    assert clipped.content_clipped is True


def test_static_geometry_detects_mismatched_root_height(tmp_path):
    (tmp_path / "canvas.json").write_text(
        json.dumps({"boards": {"A.dc.html": {"w": 1440, "h": 900, "title": "A"}}, "order": ["A.dc.html"]}),
        encoding="utf-8",
    )
    (tmp_path / "A.dc.html").write_text(
        '<div style="width:1440px;height:960px;box-sizing:border-box;padding:48px"></div>'
        '<script data-props=\'{"$preview":{"width":1440,"height":900}}\'></script>',
        encoding="utf-8",
    )
    rows = clip.inspect_static_geometry(tmp_path)
    assert len(rows) == 1
    assert rows[0].geometry_ok is False
    assert rows[0].root_h == 960
    assert rows[0].canvas_h == 900
    assert clip.main(["--source", str(tmp_path), "--static-only"]) == 1


def test_cli_static_only_succeeds_for_repo_design_system():
    assert clip.main(["--static-only"]) == 0


@pytest.mark.skipif(clip.find_browser() is None, reason="헤드리스 Chrome/Chromium 미설치 환경")
def test_live_browser_measure_no_content_clipped_on_all_artboards():
    rows = clip.measure_with_browser(offline=True)
    by_name = {r.name: r for r in rows}
    assert len(by_name) == 11

    # 11개 아트보드 모두 가로 넘침과 실제 콘텐츠 하단 잘림은 0이다
    for r in rows:
        assert r.overflow_x == 0, r
        assert r.content_bottom is not None
        assert not r.content_clipped, f"{r.name}: content_bottom={r.content_bottom} > canvas_h={r.canvas_h}"

    # D0-02e(#395)에서 줄인 세 아트보드 중 Inspector와 AgentBar는 박스 높이도 여유가 있다
    assert not by_name["Inspector.dc.html"].box_overflows
    assert not by_name["AgentBar.dc.html"].box_overflows
