#!/usr/bin/env python3
"""디자인 시스템 캔버스 아트보드의 기하(canvas.json/루트/$preview)와 자연 높이 잘림을 점검한다 (D0-02f, #427).

    uv run python tools/design/check_clipping.py                     # 정적 기하 점검 + 브라우저 있으면 자연 높이 측정
    uv run python tools/design/check_clipping.py --static-only       # 브라우저 없이 정적 기하(canvas.json·루트·$preview·패딩)만 점검
    uv run python tools/design/check_clipping.py --measure           # build_export.py --measure + 헤드리스 Chrome으로 자연 높이 측정 필수
    uv run python tools/design/check_clipping.py --json              # 결과를 JSON으로 출력
    uv run python tools/design/check_clipping.py --fail-on-overflow  # 자연 높이 또는 가로 넘침이 있는 아트보드가 있으면 종료 코드 1

원본 `source/tools/build_export.py --measure`가 만드는 `measure.html`을 임시 폴더에서 실행하고,
임시 `--user-data-dir`의 헤드리스 Chrome/Chromium으로 각 아트보드의 자연 높이(`natural`),
가로 넘침(`overflowX`), 그리고 실제 자식 콘텐츠 하단(`content_bottom`)을 잰다.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import asdict, dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
EXPORT = ROOT / "design" / "exports" / "design-system"
SOURCE = EXPORT / "source"
BUILDER = SOURCE / "tools" / "build_export.py"

ROOT_DIV_RE = re.compile(r'<div style="([^"]*)"')
STYLE_PROP_RE = re.compile(r"(?:^|;)\s*([a-z-]+)\s*:\s*([^;]+)")
PX_RE = re.compile(r"^(\d+(?:\.\d+)?)px$")
PREVIEW_RE = re.compile(r'"\$preview"\s*:\s*\{"width"\s*:\s*(\d+)\s*,\s*"height"\s*:\s*(\d+)\}')
MEASURE_RE = re.compile(r"MEASURE(\[.*?\])ENDMEASURE", re.S)
CONTENT_RE = re.compile(r"CONTENT(\[.*?\])ENDCONTENT", re.S)

CONTENT_SCRIPT = r"""
window.addEventListener('load', function () {
  var go = function () {
    var rows = [];
    document.querySelectorAll('[data-board]').forEach(function (el) {
      var p = el.getBoundingClientRect();
      var cs = getComputedStyle(el);
      var maxBottom = 0;
      el.querySelectorAll('*').forEach(function (c) {
        var r = c.getBoundingClientRect();
        if (r.height > 0 && r.width > 0) {
          var b = r.bottom - p.top;
          if (b > maxBottom) maxBottom = b;
        }
      });
      rows.push({
        name: el.getAttribute('data-board'),
        contentBottom: Math.ceil(maxBottom),
        paddingBottom: Math.round(parseFloat(cs.paddingBottom) || 0),
        paddingTop: Math.round(parseFloat(cs.paddingTop) || 0)
      });
    });
    var pre = document.createElement('pre');
    pre.id = 'content-out';
    pre.textContent = 'CONTENT' + JSON.stringify(rows) + 'ENDCONTENT';
    document.body.appendChild(pre);
  };
  (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(go, go);
});
"""


@dataclass(frozen=True)
class StaticArtboardGeometry:
    name: str
    title: str
    canvas_w: int
    canvas_h: int
    root_w: int | None
    root_h: int | None
    preview_w: int | None
    preview_h: int | None
    padding_px: int | None
    box_sizing: str | None
    overflow_css: str | None

    @property
    def geometry_ok(self) -> bool:
        return (
            self.root_w == self.canvas_w
            and self.root_h == self.canvas_h
            and self.preview_w == self.canvas_w
            and self.preview_h == self.canvas_h
            and self.box_sizing == "border-box"
        )


@dataclass(frozen=True)
class BoardClipMeasurement:
    name: str
    title: str
    canvas_w: int
    canvas_h: int
    natural_h: int
    overflow_x: int
    content_bottom: int | None = None
    padding_bottom: int | None = None

    @property
    def box_delta_px(self) -> int:
        """자연 박스 높이(하단 padding 포함) - canvas.json 높이. 양수면 고정 높이 박스 초과."""
        return self.natural_h - self.canvas_h

    @property
    def content_delta_px(self) -> int | None:
        """최하단 자식 콘텐츠 하단(padding 제외) - canvas.json 높이. 양수면 실제 내용이 잘림."""
        if self.content_bottom is None:
            return None
        return self.content_bottom - self.canvas_h

    @property
    def box_overflows(self) -> bool:
        return self.box_delta_px > 0 or self.overflow_x > 0

    @property
    def content_clipped(self) -> bool:
        return (self.content_delta_px is not None and self.content_delta_px > 0) or self.overflow_x > 0


def _parse_style(style_text: str) -> dict[str, str]:
    props: dict[str, str] = {}
    for m in STYLE_PROP_RE.finditer(style_text):
        props[m.group(1).strip().lower()] = m.group(2).strip()
    return props


def _parse_px(value: str | None) -> int | None:
    if not value:
        return None
    m = PX_RE.match(value.strip())
    if not m:
        return None
    return int(round(float(m.group(1))))


def inspect_static_geometry(source_dir: Path = SOURCE) -> list[StaticArtboardGeometry]:
    """canvas.json과 각 *.dc.html의 루트·$preview 기하를 정적으로 점검한다."""
    canvas = json.loads((source_dir / "canvas.json").read_text(encoding="utf-8"))
    boards = canvas["boards"]
    order = canvas["order"]
    if set(order) != set(boards):
        missing_in_order = sorted(set(boards) - set(order))
        missing_in_boards = sorted(set(order) - set(boards))
        raise ValueError(f"canvas.json order/boards 불일치: order누락={missing_in_order}, boards누락={missing_in_boards}")

    results: list[StaticArtboardGeometry] = []
    for name in order:
        board = boards[name]
        text = (source_dir / name).read_text(encoding="utf-8")
        root_m = ROOT_DIV_RE.search(text)
        props = _parse_style(root_m.group(1)) if root_m else {}
        preview_m = PREVIEW_RE.search(text)
        results.append(
            StaticArtboardGeometry(
                name=name,
                title=str(board.get("title", name)),
                canvas_w=int(board["w"]),
                canvas_h=int(board["h"]),
                root_w=_parse_px(props.get("width")),
                root_h=_parse_px(props.get("height")),
                preview_w=int(preview_m.group(1)) if preview_m else None,
                preview_h=int(preview_m.group(2)) if preview_m else None,
                padding_px=_parse_px(props.get("padding")),
                box_sizing=props.get("box-sizing"),
                overflow_css=props.get("overflow"),
            )
        )
    return results


def find_browser() -> list[str] | None:
    """헤드리스 실행 가능한 Chrome/Chromium 바이너리를 찾는다."""
    env_bin = os.environ.get("KINETRA_CHROME_BIN")
    candidates = [env_bin] if env_bin else []
    candidates += ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
    for name in candidates:
        if not name:
            continue
        found = shutil.which(name)
        if found:
            return [found, "--headless=new"]

    pw_roots = [
        Path.home() / ".cache" / "ms-playwright",
        Path.home() / "Library" / "Caches" / "ms-playwright",
    ]
    for pw_root in pw_roots:
        if not pw_root.is_dir():
            continue
        for exe in sorted(pw_root.glob("chromium_headless_shell-*/**/chrome-headless-shell")):
            if exe.is_file() and os.access(exe, os.X_OK):
                return [str(exe)]
    return None


def parse_measure_dom(dom: str, canvas: dict) -> list[BoardClipMeasurement]:
    """measure.html의 DOM 덤프에서 MEASURE/CONTENT 페이로드를 파싱한다."""
    m = MEASURE_RE.search(dom)
    if not m:
        raise RuntimeError("measure.html DOM에서 MEASURE[...]ENDMEASURE 결과를 찾지 못했다")
    raw_rows = json.loads(m.group(1))

    content_by_name: dict[str, dict] = {}
    cm = CONTENT_RE.search(dom)
    if cm:
        for row in json.loads(cm.group(1)):
            content_by_name[row["name"]] = row

    boards = canvas["boards"]
    measurements: list[BoardClipMeasurement] = []
    for row in raw_rows:
        name = row["name"]
        b = boards[name]
        cinfo = content_by_name.get(name, {})
        measurements.append(
            BoardClipMeasurement(
                name=name,
                title=str(b.get("title", name)),
                canvas_w=int(b["w"]),
                canvas_h=int(b["h"]),
                natural_h=int(row["natural"]),
                overflow_x=int(row["overflowX"]),
                content_bottom=int(cinfo["contentBottom"]) if "contentBottom" in cinfo else None,
                padding_bottom=int(cinfo["paddingBottom"]) if "paddingBottom" in cinfo else None,
            )
        )
    return measurements


def measure_with_browser(
    source_dir: Path = SOURCE,
    *,
    offline: bool = True,
    browser_cmd: list[str] | None = None,
    timeout_s: int = 30,
) -> list[BoardClipMeasurement]:
    """원본 build_export.py --measure + 임시 프로필 헤드리스 Chrome으로 자연 높이를 잰다."""
    cmd = browser_cmd or find_browser()
    if not cmd:
        raise RuntimeError("헤드리스 Chrome/Chromium을 찾지 못했다 (KINETRA_CHROME_BIN으로 지정 가능)")

    canvas = json.loads((source_dir / "canvas.json").read_text(encoding="utf-8"))
    builder = source_dir / "tools" / "build_export.py"

    with tempfile.TemporaryDirectory(prefix="kin-clip-") as td:
        tdp = Path(td)
        out_dir = tdp / "out"
        profile_dir = tdp / "chrome-profile"
        profile_dir.mkdir()

        build = subprocess.run(
            [sys.executable, str(builder), str(source_dir), str(out_dir), "--measure"],
            capture_output=True,
            text=True,
            check=False,
        )
        if build.returncode != 0:
            raise RuntimeError(f"build_export.py --measure 실패: {build.stderr or build.stdout}")

        measure_path = out_dir / "measure.html"
        html = measure_path.read_text(encoding="utf-8")
        probe_path = out_dir / "measure_probe.html"
        probe_path.write_text(html.replace("</body>", f"<script>{CONTENT_SCRIPT}</script></body>"), encoding="utf-8")

        flags = [
            "--disable-gpu",
            "--no-sandbox",
            f"--user-data-dir={profile_dir}",
            "--virtual-time-budget=5000",
            "--dump-dom",
        ]
        if offline:
            flags.append("--host-resolver-rules=MAP * 127.0.0.1")

        run = subprocess.run(
            [*cmd, *flags, probe_path.as_uri()],
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
        if run.returncode != 0:
            raise RuntimeError(f"헤드리스 브라우저 실행 실패(code={run.returncode}): {run.stderr[:400]}")

        return parse_measure_dom(run.stdout, canvas)


def format_markdown_table(measurements: list[BoardClipMeasurement]) -> str:
    lines = [
        "| 아트보드 | `canvas.json` 높이 | `measure.html` 자연 높이 | 박스 차이 | 콘텐츠 최하단 | 콘텐츠 여유 | 가로 넘침 | 판정 |",
        "|---|---:|---:|---:|---:|---:|---:|---|",
    ]
    for m in measurements:
        cb = f"{m.content_bottom}px" if m.content_bottom is not None else "-"
        cd = f"{m.content_delta_px:+d}px" if m.content_delta_px is not None else "-"
        if m.content_clipped:
            verdict = "콘텐츠 잘림"
        elif m.box_overflows:
            verdict = "하단 패딩만 초과(콘텐츠 안 잘림)"
        else:
            verdict = "여유"
        lines.append(
            f"| `{m.name}` | {m.canvas_h}px | {m.natural_h}px | {m.box_delta_px:+d}px | {cb} | {cd} | {m.overflow_x}px | {verdict} |"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--source", type=Path, default=SOURCE)
    ap.add_argument("--static-only", action="store_true", help="브라우저 측정 없이 정적 기하만 점검")
    ap.add_argument("--measure", action="store_true", help="브라우저 측정을 필수로 요구(브라우저 없으면 실패)")
    ap.add_argument("--online", action="store_true", help="Google Fonts 네트워크 요청을 막지 않는다")
    ap.add_argument("--json", action="store_true", help="JSON 출력")
    ap.add_argument("--fail-on-overflow", action="store_true", help="자연 높이나 가로 넘침이 있으면 종료 코드 1")
    ap.add_argument("--fail-on-content-clip", action="store_true", help="콘텐츠가 캔버스 밖으로 잘리면 종료 코드 1")
    args = ap.parse_args(argv)

    static_rows = inspect_static_geometry(args.source)
    bad_static = [r for r in static_rows if not r.geometry_ok]

    measured_rows: list[BoardClipMeasurement] | None = None
    browser = None if args.static_only else find_browser()
    if not args.static_only:
        if browser is None:
            if args.measure:
                print("error: 헤드리스 Chrome/Chromium을 찾지 못했다", file=sys.stderr)
                return 2
        else:
            measured_rows = measure_with_browser(args.source, offline=not args.online, browser_cmd=browser)

    if args.json:
        payload = {
            "static": [{**asdict(r), "geometry_ok": r.geometry_ok} for r in static_rows],
            "measured": (
                [
                    {
                        **asdict(m),
                        "box_delta_px": m.box_delta_px,
                        "content_delta_px": m.content_delta_px,
                        "box_overflows": m.box_overflows,
                        "content_clipped": m.content_clipped,
                    }
                    for m in measured_rows
                ]
                if measured_rows is not None
                else None
            ),
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"정적 기하 점검: {len(static_rows) - len(bad_static)}/{len(static_rows)} 통과")
        for r in bad_static:
            print(
                f"  FAIL {r.name}: canvas={r.canvas_w}x{r.canvas_h}, "
                f"root={r.root_w}x{r.root_h}, preview={r.preview_w}x{r.preview_h}, box_sizing={r.box_sizing}"
            )
        if measured_rows is not None:
            print()
            print(format_markdown_table(measured_rows))
        elif not args.static_only:
            print("브라우저 측정 생략: 헤드리스 Chrome/Chromium 미설치")

    if bad_static:
        return 1
    if measured_rows is not None:
        if args.fail_on_overflow and any(m.box_overflows for m in measured_rows):
            return 1
        if args.fail_on_content_clip and any(m.content_clipped for m in measured_rows):
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
