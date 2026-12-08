#!/usr/bin/env python3
"""X-02c (A0-05 / engine.md 3.5 & 6.1 T2) real-core control-input-to-canvas-pixel latency probe.

Starts the real `kinetra_engine.protocol.Hub` serving `schemas/examples/Project.drive-car.json`
(7 rigid bodies, 2 motors + 1 thruster), serves a minimal HTML5 canvas page that speaks the real
Kinetra WebSocket protocol (binary frames + `control` messages), drives it with headless Chromium
sending real keyboard events (`Space` keydown/keyup), and measures `KeyboardEvent.timeStamp` ->
canvas pixel readback (`ctx.getImageData`) once the core's `ControlAppliedEvent` arrives and renders.

Must be run under the resource guard (`docs/process/dev-resources.md`):
    uv run python tools/dev/resource_guard.py --profile heavy -- \\
        uv run python apps/studio/scripts/measure_drive_latency.py --out apps/studio/scripts/drive-latency-result.json
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import platform
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from kinetra_core import PROTOCOL_VERSION, Project
from kinetra_engine.protocol import Hub

ROOT = Path(__file__).resolve().parents[3]
PROJECT_PATH = ROOT / "schemas" / "examples" / "Project.drive-car.json"

HTML_PAGE = """<!doctype html>
<html lang="ko">
<head><meta charset="utf-8"><title>X-02c Drive Latency Probe</title></head>
<body style="margin:0;background:#111;color:#eee;font-family:monospace">
<canvas id="c" width="320" height="240"></canvas>
<div id="notice">1회 실행. 판정이 아닙니다</div>
<script>
const params = new URLSearchParams(location.search);
const wsUrl = params.get("ws");
const protocolVersion = Number(params.get("protocol") || "2");
const durationS = Number(params.get("duration") || "12");
const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d", { willReadFrequently: true });

let bodyIds = [];
let nextSeq = 1;
let thrustOn = 0;
let appliedState = 0;
const pending = new Map(); // seq -> { inputTs, targetState, sentAt }
const samples = [];
let framesDrawn = 0;
let runEnded = false;
let playbackStartWall = null;
let playbackStartSim = null;
let lastSimTime = 0;

function decodeBinaryFrame(buf) {
  const v = new DataView(buf);
  const tick = v.getUint32(4, true);
  const count = v.getUint32(8, true);
  const eventBytes = v.getUint32(12, true);
  const simTimeS = v.getFloat64(16, true);
  const floats = new Float32Array(buf, 24, 7 * count);
  const eventsText = new TextDecoder().decode(new Uint8Array(buf, 24 + 28 * count, eventBytes));
  const events = JSON.parse(eventsText);
  return { tick, count, simTimeS, floats, events };
}

function drawFrame(frame) {
  // Background reflects applied actuator state in pixel (10,10); body positions drawn as white boxes.
  ctx.fillStyle = appliedState > 0 ? "#ff00ff" : "#001122";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#ffffff";
  for (let i = 0; i < frame.count; i++) {
    const x = 160 + frame.floats[7 * i] * 60;
    const y = 180 - frame.floats[7 * i + 2] * 60;
    ctx.fillRect(x - 4, y - 4, 8, 8);
  }
  framesDrawn++;
}

function readMarkerPixel() {
  const d = ctx.getImageData(10, 10, 1, 1).data;
  return d[0] > 200 && d[2] > 200 && d[1] < 50 ? 1 : 0;
}

const ws = new WebSocket(wsUrl);
ws.binaryType = "arraybuffer";

ws.onopen = () => {
  ws.send(JSON.stringify({ type: "hello", protocol: protocolVersion }));
};

ws.onmessage = (ev) => {
  if (ev.data instanceof ArrayBuffer) {
    const frame = decodeBinaryFrame(ev.data);
    const recvAt = performance.now();
    if (playbackStartWall === null) {
      playbackStartWall = recvAt;
      playbackStartSim = frame.simTimeS;
    }
    lastSimTime = frame.simTimeS;
    const matchedSeqs = [];
    for (const e of frame.events) {
      if (e.kind === "control" && e.channel === "thrust") {
        appliedState = e.value > 0 ? 1 : 0;
        if (typeof e.seq === "number") matchedSeqs.push({ seq: e.seq, value: appliedState, tick: e.tick });
      }
    }
    drawFrame(frame);
    const pixelState = readMarkerPixel();
    const paintedAt = performance.now();
    for (const m of matchedSeqs) {
      const rec = pending.get(m.seq);
      if (rec && pixelState === rec.targetState) {
        pending.delete(m.seq);
        samples.push({
          seq: m.seq,
          tick: m.tick,
          frame_tick: frame.tick,
          input_to_pixel_ms: paintedAt - rec.inputTs,
          send_to_pixel_ms: paintedAt - rec.sentAt,
          recv_to_pixel_ms: paintedAt - recvAt,
        });
      }
    }
    return;
  }
  const msg = JSON.parse(ev.data);
  if (msg.type === "hello") {
    ws.send(JSON.stringify({ type: "subscribe", project: "drive-car" }));
  } else if (msg.type === "snapshot") {
    ws.send(JSON.stringify({ type: "run", id: "latency-run", duration_s: durationS, seed: 0, speed: 1.0 }));
  } else if (msg.type === "run_started") {
    bodyIds = msg.bodies.map((b) => b.id);
    window.__DRIVE_READY = { bodyCount: bodyIds.length, timestepS: msg.timestep_s, frameEveryTicks: msg.frame_every_ticks };
  } else if (msg.type === "run_ended") {
    runEnded = true;
  }
};

ws.onerror = (e) => {
  window.__DRIVE_ERROR = String(e.message || "websocket error");
};

window.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || ws.readyState !== 1) return;
  thrustOn = thrustOn ? 0 : 1;
  const seq = nextSeq++;
  const inputTs = e.timeStamp > 0 ? e.timeStamp : performance.now();
  const sentAt = performance.now();
  pending.set(seq, { inputTs, targetState: thrustOn, sentAt });
  ws.send(JSON.stringify({ type: "control", run_id: "latency-run", channel: "thrust", value: thrustOn, seq }));
});

window.__DRIVE_RESULT = () => {
  const wallS = playbackStartWall === null ? 0 : (performance.now() - playbackStartWall) / 1000;
  const simS = playbackStartSim === null ? 0 : lastSimTime - playbackStartSim;
  return {
    bodyCount: bodyIds.length,
    framesDrawn,
    runEnded,
    playbackRatio: wallS > 0 ? simS / wallS : null,
    pendingCount: pending.size,
    samples,
  };
};
</script>
</body>
</html>
"""

PLAYWRIGHT_DRIVER = """
import { chromium } from "__PW_PATH__";

const url = process.env.PROBE_URL;
const presses = Number(process.env.PROBE_PRESSES || "30");
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  await page.goto(url);
  await page.waitForFunction(() => window.__DRIVE_READY || window.__DRIVE_ERROR, null, { timeout: 30000 });
  const err = await page.evaluate(() => window.__DRIVE_ERROR || null);
  if (err) throw new Error(err);
  const ready = await page.evaluate(() => window.__DRIVE_READY);
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press("Space");
    await new Promise((r) => setTimeout(r, 140 + ((i * 29) % 53)));
  }
  // Wait briefly for last sample to settle
  await new Promise((r) => setTimeout(r, 250));
  const res = await page.evaluate(() => window.__DRIVE_RESULT());
  console.log(JSON.stringify({ ready, browserVersion: browser.version(), result: res }));
} finally {
  await browser.close();
}
"""


def _require_guard() -> None:
    if os.environ.get("KINETRA_GUARD_PASSED") == "1" or os.environ.get("CI") == "true":
        return
    print(
        "Refusing to launch browser outside resource guard. Run with:\n"
        "  uv run python tools/dev/resource_guard.py --profile heavy -- "
        "uv run python apps/studio/scripts/measure_drive_latency.py",
        file=sys.stderr,
    )
    raise SystemExit(2)


def _cpu_model() -> str:
    cpuinfo = Path("/proc/cpuinfo")
    if cpuinfo.is_file():
        for line in cpuinfo.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("model name"):
                return line.split(":", 1)[1].strip()
    return platform.processor() or "unknown"


def _percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    idx = min(len(s) - 1, max(0, int((p / 100.0) * len(s) + 0.999999) - 1))
    return round(s[idx], 3)


def _median(values: list[float]) -> float | None:
    if not values:
        return None
    s = sorted(values)
    m = len(s) // 2
    val = s[m] if len(s) % 2 == 1 else 0.5 * (s[m - 1] + s[m])
    return round(val, 3)


async def run_probe(presses: int, duration_s: float) -> dict:
    project = Project.model_validate_json(PROJECT_PATH.read_text(encoding="utf-8"))
    hub = Hub({"drive-car": project})

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            body = HTML_PAGE.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):  # noqa: A002
            return

    http_srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    http_port = http_srv.server_address[1]
    http_thread = Thread(target=http_srv.serve_forever, daemon=True)
    http_thread.start()

    pw_path = (ROOT / "tools" / "design" / "node_modules" / "playwright-core" / "index.mjs").resolve()
    load_before = os.getloadavg()[0] if hasattr(os, "getloadavg") else None

    try:
        async with hub.serve(
            "127.0.0.1",
            0,
            allowed_origins=[f"http://127.0.0.1:{http_port}", None],
        ) as ws_srv:
            ws_port = ws_srv.sockets[0].getsockname()[1]
            probe_url = (
                f"http://127.0.0.1:{http_port}/?ws=ws://127.0.0.1:{ws_port}"
                f"&protocol={PROTOCOL_VERSION}&duration={duration_s}"
            )
            with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False, encoding="utf-8") as tmp:
                tmp.write(PLAYWRIGHT_DRIVER.replace("__PW_PATH__", str(pw_path)))
                driver_path = tmp.name
            try:
                env = {**os.environ, "PROBE_URL": probe_url, "PROBE_PRESSES": str(presses)}
                proc = await asyncio.create_subprocess_exec(
                    "node",
                    driver_path,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    env=env,
                )
                stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=90)
                if proc.returncode != 0:
                    raise RuntimeError(f"Playwright probe failed (rc={proc.returncode}): {stderr.decode()}")
                payload = json.loads(stdout.decode("utf-8").strip().splitlines()[-1])
            finally:
                Path(driver_path).unlink(missing_ok=True)
    finally:
        http_srv.shutdown()

    load_after = os.getloadavg()[0] if hasattr(os, "getloadavg") else None
    samples = payload["result"]["samples"]
    totals = [s["input_to_pixel_ms"] for s in samples]
    med = _median(totals)
    p95 = _percentile(totals, 95)
    return {
        "issue": "X-02c #130",
        "measured_at": datetime.now(timezone.utc).isoformat(),
        "project": str(PROJECT_PATH.relative_to(ROOT)),
        "body_count": payload["ready"]["bodyCount"],
        "timestep_s": payload["ready"]["timestepS"],
        "frame_every_ticks": payload["ready"]["frameEveryTicks"],
        "presses": presses,
        "samples_measured": len(totals),
        "threshold_ms": 100.0,
        "median_ms": med,
        "p95_ms": p95,
        "min_ms": round(min(totals), 3) if totals else None,
        "max_ms": round(max(totals), 3) if totals else None,
        "within_threshold_p95": (p95 <= 100.0) if p95 is not None else None,
        "playback_ratio": round(payload["result"]["playbackRatio"], 3) if payload["result"]["playbackRatio"] else None,
        "frames_drawn": payload["result"]["framesDrawn"],
        "browser": payload["browserVersion"],
        "machine": {
            "os": f"{platform.system()} {platform.release()}",
            "arch": platform.machine(),
            "cpu": _cpu_model(),
            "cpus": os.cpu_count(),
            "load_avg_1m": [round(load_before, 2), round(load_after, 2)] if load_before is not None else None,
        },
        "command": "uv run python tools/dev/resource_guard.py --profile heavy -- uv run python apps/studio/scripts/measure_drive_latency.py",
        "scope": "KeyboardEvent.timeStamp -> WebSocket control -> real MuJoCo Hub step -> binary frame -> 2D canvas draw + getImageData pixel readback (same machine, excludes display scanout)",
    }


def main(argv: list[str] | None = None) -> int:
    _require_guard()
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--presses", type=int, default=30)
    ap.add_argument("--duration", type=float, default=12.0)
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args(argv)
    summary = asyncio.run(run_probe(args.presses, args.duration))
    rendered = json.dumps(summary, indent=2, ensure_ascii=False) + "\n"
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered, encoding="utf-8")
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
