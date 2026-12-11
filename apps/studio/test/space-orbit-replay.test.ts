import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SPACE_REPLAY_COPY,
  SPACE_REPLAY_SCHEMA_VERSION,
  SpaceOrbitReplayPanel,
  computeSpaceReplayDigest,
  interpolateSpaceReplaySample,
  projectSpaceOrbitReplay,
  validateSpaceReplayDocument,
  type SpaceReplayDocument,
} from "../src/halo/space-orbit-replay.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..", "..", "..");
const TRAJ_DIR = resolve(REPO_ROOT, "design", "exports", "halo", "space-trajectories");

function loadCommittedTrajectory(filename: string): SpaceReplayDocument {
  const raw = readFileSync(resolve(TRAJ_DIR, filename), "utf-8");
  return JSON.parse(raw) as SpaceReplayDocument;
}

describe("SP-06 share play page orbit & launch replay", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("validates all 3 committed SP-06 space trajectory JSONs with V1/V4/V5/H1 invariants", () => {
    for (const file of [
      "sp06-water-rocket-earth.json",
      "sp06-model-rocket-3planets.json",
      "sp06-two-stage-leo-earth.json",
    ]) {
      const doc = loadCommittedTrajectory(file);
      expect(doc.schema_version).toBe(SPACE_REPLAY_SCHEMA_VERSION);
      const res = validateSpaceReplayDocument(doc);
      expect(res.errors).toEqual([]);
      expect(res.valid).toBe(true);
      expect(res.computedSampleDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it("preserves V4 trajectory digest across tracking and orbit-overview camera switching on LEO orbit replay", () => {
    const leo = loadCommittedTrajectory("sp06-two-stage-leo-earth.json");
    const hashBefore = computeSpaceReplayDigest(leo.samples);

    const midT = (leo.samples[0]!.t_s + leo.samples[leo.samples.length - 1]!.t_s) * 0.5;
    const overviewProj = projectSpaceOrbitReplay(leo, midT, "orbit_overview");
    const trackingProj = projectSpaceOrbitReplay(leo, midT, "tracking");

    expect(overviewProj.planetRadiusPx).not.toBeNull();
    expect(overviewProj.fullPathPoints.length).toBeGreaterThan(20);
    expect(trackingProj.activeCameraKind).toBe("tracking");
    expect(overviewProj.activeCameraKind).toBe("orbit_overview");
    expect(overviewProj.craftPoint).not.toEqual(trackingProj.craftPoint);

    const hashAfter = computeSpaceReplayDigest(leo.samples);
    expect(hashAfter).toBe(hashBefore);

    const interp = interpolateSpaceReplaySample(leo.samples, midT);
    expect(interp.altitude_m).toBeGreaterThan(150_000);
  });

  it("renders SpaceOrbitReplayPanel on committed LEO trajectory with camera toggle and honesty labels", () => {
    const leo = loadCommittedTrajectory("sp06-two-stage-leo-earth.json");
    act(() => {
      root.render(createElement(SpaceOrbitReplayPanel, { document: leo }));
    });

    const section = container.querySelector("[data-space-replay]") as HTMLElement | null;
    expect(section).not.toBeNull();
    expect(section?.getAttribute("data-valid")).toBe("true");
    expect(section?.getAttribute("data-camera-kind")).toBe("orbit_overview");
    expect(container.textContent).toContain(SPACE_REPLAY_COPY.replayOnlyBanner);
    expect(container.textContent).toContain(SPACE_REPLAY_COPY.l1PreviewLabel);
    expect(container.textContent).toContain(SPACE_REPLAY_COPY.v4CameraNotice);
    expect(container.textContent).toContain("실물 검증 없음");

    const trackingBtn = container.querySelector('[data-ctl="space-camera-tracking"]') as HTMLButtonElement;
    expect(trackingBtn).not.toBeNull();
    act(() => {
      trackingBtn.click();
    });
    expect(section?.getAttribute("data-camera-kind")).toBe("tracking");

    const orbitMeta = container.querySelector("[data-orbit-achieved]");
    expect(orbitMeta?.getAttribute("data-orbit-achieved")).toBe("true");
  });
});
