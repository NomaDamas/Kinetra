import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PlatformTag, TrajectoryEvidence } from "@kinetra/schemas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FORBIDDEN_PREVIEW_VERDICT_TERMS,
  MuJoCoWasmPreviewAdapter,
  PINNED_MUJOCO_VERSION,
  PINNED_WASM_PACKAGE_SHA256,
  WASM_PACKAGE_NAME,
  WASM_PREVIEW_BADGE,
  WasmPreviewBadge,
  buildControlTable,
  compareTrajectoryEvidence,
  planPreviewFrameSteps,
  platformTagsEqual,
  quatGeodesicAngleWxyz,
  recordTrajectoryDifference,
  resolvePreviewRoute,
  sha256Prefixed,
  type PreviewControlWindow,
  type WasmPreviewRunRequest,
} from "../src/wasm-preview/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const SPIKE_DIR = resolve(REPO_ROOT, "spikes/mujoco-wasm");

const SIMPLE_FALLING_BOX_XML = `<mujoco model="x05_falling_box">
  <option timestep="0.002" gravity="0 0 -9.80665" integrator="Euler"/>
  <worldbody>
    <geom name="ground" type="plane" size="5 5 0.1" friction="0.8 0.005 0.0001"/>
    <body name="chassis" pos="0 0 0.5">
      <freejoint name="root"/>
      <geom name="chassis_geom" type="box" size="0.1 0.1 0.1" mass="2.0"/>
    </body>
  </worldbody>
</mujoco>`;

interface ReferenceManifest {
  readonly mujoco_native_version: string;
  readonly numpy_version: string;
  readonly python: string;
  readonly platform: string;
  readonly dt: number;
  readonly n_steps: number;
  readonly nq: number;
  readonly nv: number;
  readonly nu: number;
  readonly fmax_N: number;
  readonly rows_per_scenario: number;
  readonly thruster_group: readonly number[];
  readonly scenarios: readonly {
    readonly id: string;
    readonly windows: readonly {
      readonly name: string;
      readonly group: number;
      readonly ts: number;
      readonly dur: number;
      readonly mag: number;
    }[];
    readonly qpos0: readonly number[];
    readonly qvel0: readonly number[];
    readonly ctrl_sha256: string;
    readonly qpos_sha256: string;
    readonly first_contact_step: number;
  }[];
}

function makeNativeTag(overrides: Partial<PlatformTag> = {}): PlatformTag {
  return {
    os: { kind: "macos", kernel_release: "24.6.0" },
    cpu: { architecture: "arm64", model: "Apple M2 Pro" },
    image_digest: null,
    engine: {
      name: "mujoco",
      version: PINNED_MUJOCO_VERSION,
      distribution: "wheel",
      artifact_hash: "sha256:c503ff7003dd7dfee19b575aed6a409fb9bc15bf9f1c4053892c793e05b5edb3",
    },
    runtime: { python: "3.12.11", numpy: "2.5.4" },
    core_build: { commit: "6065cca852a8b25af0ddc7ddb147e207d4383237" },
    compute: {
      integrator: "implicitfast",
      timestep_s: 0.004,
      substeps_per_tick: 1,
      solver: {
        solver: "newton",
        cone: "pyramidal",
        jacobian: "auto",
        iterations: 100,
        tolerance: 1e-8,
        ls_iterations: 50,
        ls_tolerance: 0.01,
        noslip_iterations: 0,
        noslip_tolerance: 1e-6,
        ccd_iterations: 35,
        ccd_tolerance: 1e-6,
        impratio: 1,
        disableflags: 0,
        enableflags: 0,
      },
    },
    threads: { physics: 1, solver: 1 },
    ...overrides,
  };
}

describe("X-05 native-fallback routing contract", () => {
  it("prefers authoritative native core when online and allows verdicts only on native core", () => {
    const decision = resolvePreviewRoute({ nativeCoreOnline: true, wasmSupported: true });
    expect(decision.mode).toBe("native_core");
    expect(decision.canProduceVerdict).toBe(true);
    expect(decision.fallbackReason).toBe("native_available");
    expect(decision.badgeText).toBeNull();
  });

  it("falls back to browser WASM preview when native core is offline, with preview-only badge and no verdict", () => {
    const decision = resolvePreviewRoute({ nativeCoreOnline: false, wasmSupported: true });
    expect(decision.mode).toBe("wasm_preview");
    expect(decision.canProduceVerdict).toBe(false);
    expect(decision.badgeText).toBe("미리보기, 판정 아님");
    expect(decision.canonicalPhrase).toBe("미리보기. 판정이 아닙니다");
    expect(decision.fallbackReason).toBe("native_offline_using_wasm");
  });

  it("honors explicit WASM preview preference (e.g. shared-link re-run) without enabling verdicts", () => {
    const decision = resolvePreviewRoute({
      nativeCoreOnline: true,
      preferWasmPreview: true,
      wasmSupported: true,
    });
    expect(decision.mode).toBe("wasm_preview");
    expect(decision.canProduceVerdict).toBe(false);
    expect(decision.badgeText).toBe("미리보기, 판정 아님");
    expect(decision.fallbackReason).toBe("explicit_wasm_preview");
  });

  it("degrades to recorded_replay_only when both native core and WebAssembly are unavailable", () => {
    const withReplay = resolvePreviewRoute({
      nativeCoreOnline: false,
      wasmSupported: false,
      hasRecordedReplay: true,
    });
    expect(withReplay.mode).toBe("recorded_replay_only");
    expect(withReplay.canProduceVerdict).toBe(false);
    expect(withReplay.fallbackReason).toBe("wasm_unavailable_replay_only");

    const withoutReplay = resolvePreviewRoute({
      nativeCoreOnline: false,
      wasmSupported: false,
      hasRecordedReplay: false,
    });
    expect(withoutReplay.mode).toBe("recorded_replay_only");
    expect(withoutReplay.canProduceVerdict).toBe(false);
    expect(withoutReplay.fallbackReason).toBe("no_runtime_available");
  });
});

describe("X-05 MuJoCo WASM preview adapter (@mujoco/mujoco 4.0.0)", () => {
  const adapter = new MuJoCoWasmPreviewAdapter();

  it("pins @mujoco/mujoco to 4.0.0 matching native mujoco-core==4.0.0 and rejects mismatched versions", async () => {
    const { version } = await adapter.ensureLoaded();
    expect(version).toBe(PINNED_MUJOCO_VERSION);

    const mismatched = new MuJoCoWasmPreviewAdapter({
      expectedVersion: "3.9.9",
    });
    await expect(mismatched.ensureLoaded()).rejects.toThrow(/version mismatch/);
  });

  it("runs a deterministic fixed-step preview with end-frame guarantee, no verdict, and valid H1 platform tag", async () => {
    const req: WasmPreviewRunRequest = {
      runId: "x05-box-drop",
      projectId: "box-drop",
      revision: 3,
      definitionHash: "sha256:" + "a".repeat(64),
      planet: "earth",
      seed: 0,
      mjcfXml: SIMPLE_FALLING_BOX_XML,
      stepCount: 50,
      frameEveryTicks: 9,
      hostEnvironment: {
        osKind: "linux",
        osKernelRelease: "test-kernel",
        cpuArchitecture: "x86_64",
        cpuModel: "test-wasm",
        coreCommit: "640e074e689eeaa24900a66af9388b25862c43fe",
      },
    };

    const runA = await adapter.runPreview(req);
    const runB = await adapter.runPreview(req);

    // Honesty & preview-only invariants (V1, A0-05, P1/P3/P4)
    expect(runA.kind).toBe("preview");
    expect(runA.source).toBe("browser_wasm");
    expect(runA.verdict).toBeNull();
    expect(runA.badge).toEqual(WASM_PREVIEW_BADGE);
    expect(runA.badge.badgeText).toBe("미리보기, 판정 아님");
    expect(runA.badge.canonicalPhrase).toBe("미리보기. 판정이 아닙니다");
    expect(runA.badge.dismissible).toBe(false);
    expect(runA.enginePackage).toBe(WASM_PACKAGE_NAME);
    expect(runA.engineVersion).toBe(PINNED_MUJOCO_VERSION);

    // Labels must never contain forbidden verdict words
    const allLabelText = [runA.badge.badgeText, runA.badge.canonicalPhrase, ...runA.labels].join(" ");
    for (const forbidden of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
      expect(allLabelText).not.toContain(forbidden);
    }

    // Stream frame ticks: 0, 9, 18, 27, 36, 45, and final tick 50 (end-frame rule F3/F4)
    expect(runA.frames.map((f) => f.tick)).toEqual([0, 9, 18, 27, 36, 45, 50]);
    expect(runA.bodies).toEqual([{ id: "chassis", instances: ["chassis"] }]);

    // Box drops under Earth gravity (-9.80665 m/s^2) over 0.1 s -> ~0.049 m drop from z=0.5
    const z0 = runA.frames[0]!.poses[0]!.position.z;
    const zEnd = runA.frames[runA.frames.length - 1]!.poses[0]!.position.z;
    expect(z0).toBeCloseTo(0.5, 6);
    expect(zEnd).toBeLessThan(z0 - 0.04);
    expect(zEnd).toBeGreaterThan(z0 - 0.06);

    // Quaternion follows Kinetra G4 {x, y, z, w} unit quaternion convention
    const qEnd = runA.frames[runA.frames.length - 1]!.poses[0]!.orientation;
    const qNorm = Math.hypot(qEnd.x, qEnd.y, qEnd.z, qEnd.w);
    expect(qNorm).toBeCloseTo(1, 6);
    expect(Math.abs(qEnd.w)).toBeCloseTo(1, 5);

    // H1 PlatformTag completeness for WASM
    expect(runA.trajectory.platform.engine).toEqual({
      name: "mujoco",
      version: "4.0.0",
      distribution: "wasm_package",
      artifact_hash: PINNED_WASM_PACKAGE_SHA256,
    });
    expect(runA.trajectory.platform.image_digest).toBeNull();
    expect(runA.trajectory.platform.compute.integrator).toBe("euler");
    expect(runA.trajectory.platform.compute.timestep_s).toBe(0.002);
    expect(runA.trajectory.platform.threads).toEqual({ physics: 1, solver: 1 });

    // Same-runtime repeatability: bitwise identical qpos and matching H2 evidence
    expect(runA.trajectory.hash).toBe(runB.trajectory.hash);
    expect(platformTagsEqual(runA.trajectory.platform, runB.trajectory.platform)).toBe(true);
    expect(compareTrajectoryEvidence(runA.trajectory, runB.trajectory)).toBe("match");
    expect(Array.from(runA.qposHistory)).toEqual(Array.from(runB.qposHistory));
  });

  it("reproduces A0-01b rocket_car nominal scenario and records native-vs-WASM trajectory difference with BOTH platform tags", async () => {
    const manifest: ReferenceManifest = JSON.parse(
      readFileSync(resolve(SPIKE_DIR, "reference/manifest.json"), "utf8"),
    );
    const rocketXml = readFileSync(resolve(SPIKE_DIR, "model/rocket_car.xml"), "utf8");
    const nativeBytes = readFileSync(resolve(SPIKE_DIR, "reference/native_qpos.f64"));

    const nominal = manifest.scenarios[0]!;
    expect(nominal.id).toBe("nominal");

    // Slice scenario 0 float64 rows from reference/native_qpos.f64
    const rowCount = manifest.rows_per_scenario;
    const nq = manifest.nq;
    const byteLen = rowCount * nq * 8;
    const nativeCopy = new Uint8Array(byteLen);
    nativeCopy.set(nativeBytes.subarray(0, byteLen));
    const nativeQpos = new Float64Array(nativeCopy.buffer);

    // Verify native reference integrity against manifest before comparing
    const nativeHash = await sha256Prefixed(nativeQpos);
    expect(nativeHash).toBe(`sha256:${nominal.qpos_sha256}`);

    // Convert manifest windows into PreviewControlWindow[] and verify byte-identical control table
    const controlWindows: PreviewControlWindow[] = nominal.windows.map((w) => {
      const actuators: number[] = [];
      for (let i = 0; i < manifest.nu; i += 1) {
        if (manifest.thruster_group[i] === w.group) actuators.push(i);
      }
      return {
        start_s: w.ts,
        end_s: w.ts + w.dur,
        actuators,
        value: w.mag,
      };
    });

    const controlTable = buildControlTable(manifest.n_steps, manifest.nu, manifest.dt, controlWindows);
    const ctrlHash = await sha256Prefixed(controlTable);
    expect(ctrlHash).toBe(`sha256:${nominal.ctrl_sha256}`);

    const gearZ = new Array<number>(manifest.nu).fill(manifest.fmax_N);
    const wasmResult = await adapter.runPreview({
      runId: "x05-rocket-nominal",
      projectId: "rocket-car-nominal",
      revision: 0,
      definitionHash: "sha256:83b4990f9e0cb742f41299886410132641f42f42ef8e1d13ea9bb49909932cd9",
      planet: "earth",
      seed: 0,
      mjcfXml: rocketXml,
      stepCount: manifest.n_steps,
      frameEveryTicks: 25,
      initialQpos: nominal.qpos0,
      initialQvel: nominal.qvel0,
      actuatorGearZ: gearZ,
      controlTable,
      hostEnvironment: {
        coreCommit: "640e074e689eeaa24900a66af9388b25862c43fe",
      },
    });

    const nativeEvidence: TrajectoryEvidence = {
      hash: nativeHash,
      platform: makeNativeTag(),
    };

    const diff = recordTrajectoryDifference({
      scenarioId: nominal.id,
      rows: rowCount,
      nq,
      nativeQpos,
      wasmQpos: wasmResult.qposHistory,
      nativeEvidence,
      wasmEvidence: wasmResult.trajectory,
      firstContactTickNative: nominal.first_contact_step,
      firstContactTickWasm: wasmResult.firstContactTick,
    });

    // Both platform tags are recorded side-by-side (A0-05 DoD)
    expect(diff.nativePlatform.engine.distribution).toBe("wheel");
    expect(diff.wasmPlatform.engine.distribution).toBe("wasm_package");
    expect(diff.nativePlatform.engine.version).toBe("4.0.0");
    expect(diff.wasmPlatform.engine.version).toBe("4.0.0");
    // H2: wheel vs wasm_package are different platform tags -> not_comparable for bitwise reproduction
    expect(diff.tagComparison).toBe("not_comparable");
    expect(diff.nativeTrajectoryHash).toBe(nativeHash);
    expect(diff.wasmTrajectoryHash).toBe(wasmResult.trajectory.hash);

    // WASM hash matches A0-01b recorded Chromium WASM qpos sha256 bit-for-bit across architectures
    expect(wasmResult.trajectory.hash).toBe(
      "sha256:656e75bb42df3c668431f181a1cede9ab2ee956b24d168de358fecdc9861cb95",
    );

    // Same first-contact step and exact A0-01b bounded divergence vs macOS arm64 native reference
    expect(diff.firstContactTickNative).toBe(551);
    expect(diff.firstContactTickWasm).toBe(551);
    expect(diff.preContactMaxPosErrM).toBeLessThan(1e-9);
    expect(diff.maxPosErrM).toBeLessThan(1e-2);
    expect(diff.maxAngErrRad).toBeLessThan(1e-2);
    expect(diff.note).toContain("미리보기. 판정이 아닙니다");
  });
});

describe("X-05 trajectory comparison & frame accumulator math", () => {
  it("handles quaternion double-cover sign invariance (q vs -q gives 0 rad)", () => {
    const a = [0.5, 0.5, 0.5, 0.5];
    const negA = [-0.5, -0.5, -0.5, -0.5];
    expect(quatGeodesicAngleWxyz(a, 0, negA, 0)).toBeCloseTo(0, 12);
  });

  it("rejects non-finite trajectory values instead of reporting a small error", () => {
    const tag = makeNativeTag();
    const ev: TrajectoryEvidence = { hash: "sha256:" + "1".repeat(64), platform: tag };
    const good = new Float64Array([0, 0, 1, 1, 0, 0, 0]);
    const bad = new Float64Array([0, Number.NaN, 1, 1, 0, 0, 0]);

    expect(() =>
      recordTrajectoryDifference({
        scenarioId: "nan-check",
        rows: 1,
        nq: 7,
        nativeQpos: good,
        wasmQpos: bad,
        nativeEvidence: ev,
        wasmEvidence: ev,
      }),
    ).toThrow(/non-finite/);
  });

  it("reports match, mismatch, and not_comparable strictly according to H1/H2", () => {
    const tagA = makeNativeTag();
    const tagB = makeNativeTag({ os: { kind: "linux", kernel_release: "7.0.0" } });
    const h1 = "sha256:" + "a".repeat(64);
    const h2 = "sha256:" + "b".repeat(64);

    expect(compareTrajectoryEvidence({ hash: h1, platform: tagA }, { hash: h1, platform: tagA })).toBe("match");
    expect(compareTrajectoryEvidence({ hash: h1, platform: tagA }, { hash: h2, platform: tagA })).toBe("mismatch");
    expect(compareTrajectoryEvidence({ hash: h1, platform: tagA }, { hash: h1, platform: tagB })).toBe(
      "not_comparable",
    );
  });

  it("accounts for fixed-step accumulation and catch-up capping deterministically", () => {
    const normal = planPreviewFrameSteps(0, 16, 0.004, 25);
    expect(normal.steps).toBe(4);
    expect(normal.droppedS).toBe(0);
    expect(normal.capped).toBe(false);

    const capped = planPreviewFrameSteps(0.03, 90, 0.004, 25);
    expect(capped.steps).toBe(25);
    expect(capped.capped).toBe(true);
    expect(capped.accS).toBe(0);
    expect(capped.droppedS).toBeCloseTo(0.02, 12);

    // Conservation check across a 300 ms stall: simulated + dropped + carried = real time
    const stalled = planPreviewFrameSteps(0, 300, 0.004, 25);
    expect(stalled.capped).toBe(true);
    expect(stalled.steps * 0.004 + stalled.droppedS + stalled.accS).toBeCloseTo(0.3, 12);
  });
});

describe("X-05 WasmPreviewBadge UI honesty contract (P3/P4)", () => {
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

  it("renders non-dismissible preview-only badge with no verdict language", () => {
    act(() => {
      root.render(<WasmPreviewBadge />);
    });

    const badge = container.querySelector('[data-wasm-preview-badge="1"]');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute("data-dismissible")).toBe("false");
    expect(badge?.getAttribute("data-evidence-level")).toBe("L1");
    expect(badge?.getAttribute("role")).toBe("status");
    expect(badge?.textContent).toContain("미리보기, 판정 아님");
    expect(badge?.textContent).toContain("미리보기. 판정이 아닙니다");

    // No close/dismiss button inside the badge (P3)
    expect(badge?.querySelector("button")).toBeNull();

    // Forbidden verdict terms must never appear
    for (const forbidden of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
      expect(badge?.textContent).not.toContain(forbidden);
    }
  });

  it("renders recorded native-vs-WASM divergence with both platform tags when provided", () => {
    const nativeTag = makeNativeTag();
    const wasmTag = makeNativeTag({
      os: { kind: "browser", kernel_release: "chromium-158" },
      cpu: { architecture: "wasm32", model: "wasm32-threads-10" },
      engine: {
        name: "mujoco",
        version: "4.0.0",
        distribution: "wasm_package",
        artifact_hash: PINNED_WASM_PACKAGE_SHA256,
      },
    });
    const diff = recordTrajectoryDifference({
      scenarioId: "nominal",
      rows: 2,
      nq: 7,
      nativeQpos: new Float64Array([0, 0, 1, 1, 0, 0, 0, 0, 0, 0.99, 1, 0, 0, 0]),
      wasmQpos: new Float64Array([0, 0, 1, 1, 0, 0, 0, 1e-6, 0, 0.99, 1, 0, 0, 0]),
      nativeEvidence: { hash: "sha256:" + "a".repeat(64), platform: nativeTag },
      wasmEvidence: { hash: "sha256:" + "b".repeat(64), platform: wasmTag },
    });

    act(() => {
      root.render(<WasmPreviewBadge compact difference={diff} />);
    });

    const summary = container.querySelector('[data-wasm-diff-summary="1"]');
    expect(summary?.textContent).toContain("1.00e-6 m");
    expect(summary?.textContent).toContain("wheel:macos/arm64");
    expect(summary?.textContent).toContain("wasm_package:browser/wasm32");
  });
});
