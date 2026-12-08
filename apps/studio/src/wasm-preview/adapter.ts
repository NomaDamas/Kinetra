/**
 * Browser MuJoCo WASM preview adapter (`@mujoco/mujoco` 4.0.0, Apache-2.0).
 *
 * Implements X-05 (`#140`) under `docs/decisions/engine.md` 4.2 D3 / 5.1 / 5.4 and
 * `docs/architecture/client-adapter.md` 5절 (P1~P7):
 * - Loads the official `@mujoco/mujoco` pinned to `4.0.0` (matching native `mujoco-core==4.0.0`).
 * - Verifies `mj_versionString() === "4.0.0"` before running.
 * - Executes fixed-step forward dynamics, outputs protocol-compatible `Frame[]` (`{x,y,z,w}`
 *   quaternions, G4) and a dense `qposHistory` (`Float64Array`) with SHA-256 `TrajectoryEvidence`
 *   carrying a complete 8-component H1 `PlatformTag` (`distribution: "wasm_package"`).
 * - Always marks the run as preview-only (`kind: "preview"`, `verdict: null`,
 *   `badge: WASM_PREVIEW_BADGE`) — never emits a verdict.
 */

import loadMujoco, { type MainModule, type MjData, type MjModel } from "@mujoco/mujoco";
import type { BodyPose, BodyRef, ComputeTag, Frame, PlatformTag } from "@kinetra/schemas";
import {
  PINNED_MUJOCO_VERSION,
  PINNED_WASM_PACKAGE_SHA256,
  WASM_PACKAGE_NAME,
  WASM_PREVIEW_BADGE,
  type PreviewControlWindow,
  type WasmHostEnvironment,
  type WasmPreviewRunRequest,
  type WasmPreviewRunResult,
} from "./contract.ts";
import { sha256Prefixed } from "./compare.ts";

/** Zero-commit sentinel used only when no git commit SHA was supplied by build/host metadata. */
const UNKNOWN_COMMIT_HEX40 = "0000000000000000000000000000000000000000";
const COMMIT_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

/** Integrator enum names matching MuJoCo `mjtIntegrator` and `platform_tag.py`. */
const INTEGRATOR_NAMES: Readonly<Record<number, string>> = {
  0: "euler",
  1: "rk4",
  2: "implicit",
  3: "implicitfast",
  4: "discrete",
};

const SOLVER_NAMES: Readonly<Record<number, string>> = {
  0: "pgs",
  1: "cg",
  2: "newton",
};

const CONE_NAMES: Readonly<Record<number, string>> = {
  0: "pyramidal",
  1: "elliptic",
};

const JACOBIAN_NAMES: Readonly<Record<number, string>> = {
  0: "dense",
  1: "sparse",
  2: "auto",
};

/**
 * Fixed-step frame accumulator for browser `requestAnimationFrame` preview loops.
 * Direct typed port of `spikes/mujoco-wasm/src/accumulator.js`.
 */
export interface FrameStepPlan {
  readonly steps: number;
  readonly accS: number;
  readonly droppedS: number;
  readonly capped: boolean;
}

export function planPreviewFrameSteps(
  accS: number,
  frameMs: number,
  timestepS: number,
  maxStepsPerFrame: number,
): FrameStepPlan {
  if (!(timestepS > 0) || !Number.isFinite(timestepS)) {
    throw new Error(`timestepS must be finite and > 0, got ${timestepS}`);
  }
  if (!Number.isInteger(maxStepsPerFrame) || maxStepsPerFrame < 1) {
    throw new Error(`maxStepsPerFrame must be an integer >= 1, got ${maxStepsPerFrame}`);
  }
  const safeFrameMs = Math.max(0, frameMs);
  const addableMs = Math.min(safeFrameMs, maxStepsPerFrame * timestepS * 1000);
  let droppedS = (safeFrameMs - addableMs) / 1000;
  let nextAcc = accS + addableMs / 1000;
  let steps = 0;
  while (nextAcc >= timestepS && steps < maxStepsPerFrame) {
    nextAcc -= timestepS;
    steps += 1;
  }
  if (steps === maxStepsPerFrame && nextAcc >= timestepS) {
    droppedS += nextAcc;
    nextAcc = 0;
  }
  return { steps, accS: nextAcc, droppedS, capped: droppedS > 0 };
}

/**
 * Build a dense row-major control array (`stepCount * nu`) from deterministic time windows.
 * Window condition: `start_s <= t < end_s` where `t = k * timestepS`, matching `gen_reference.py`
 * and `packages/engine/src/kinetra_engine/run/preview.py`.
 */
export function buildControlTable(
  stepCount: number,
  nu: number,
  timestepS: number,
  windows: readonly PreviewControlWindow[],
): Float64Array {
  const ctrl = new Float64Array(stepCount * nu);
  if (nu === 0 || windows.length === 0) return ctrl;

  for (const w of windows) {
    for (let k = 0; k < stepCount; k += 1) {
      const t = k * timestepS;
      if (t >= w.start_s && t < w.end_s) {
        const row = k * nu;
        for (const idx of w.actuators) {
          if (idx < 0 || idx >= nu) {
            throw new Error(`control window actuator index ${idx} out of range [0, ${nu})`);
          }
          ctrl[row + idx] = (ctrl[row + idx] ?? 0) + w.value;
        }
      }
    }
  }
  return ctrl;
}

function readComputeTag(model: MjModel, substepsPerTick = 1): ComputeTag {
  const o = model.opt;
  return {
    integrator: INTEGRATOR_NAMES[o.integrator] ?? `integrator_${o.integrator}`,
    timestep_s: Number(o.timestep),
    substeps_per_tick: substepsPerTick,
    solver: {
      solver: SOLVER_NAMES[o.solver] ?? `solver_${o.solver}`,
      cone: CONE_NAMES[o.cone] ?? `cone_${o.cone}`,
      jacobian: JACOBIAN_NAMES[o.jacobian] ?? `jacobian_${o.jacobian}`,
      iterations: Number(o.iterations),
      tolerance: Number(o.tolerance),
      ls_iterations: Number(o.ls_iterations),
      ls_tolerance: Number(o.ls_tolerance),
      noslip_iterations: Number(o.noslip_iterations),
      noslip_tolerance: Number(o.noslip_tolerance),
      ccd_iterations: Number(o.ccd_iterations),
      ccd_tolerance: Number(o.ccd_tolerance),
      impratio: Number(o.impratio),
      disableflags: Number(o.disableflags),
      enableflags: Number(o.enableflags),
    },
  };
}

function detectDefaultHostEnvironment(): Required<WasmHostEnvironment> {
  const isNode =
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    typeof process.versions.node === "string";

  if (isNode) {
    return {
      osKind: process.platform === "darwin" ? "macos" : process.platform,
      osKernelRelease: "node-wasm",
      cpuArchitecture: process.arch || "wasm32",
      cpuModel: "wasm32-v8",
      runtimeName: "nodejs",
      runtimeVersion: process.versions.node,
      coreCommit: UNKNOWN_COMMIT_HEX40,
      artifactHash: PINNED_WASM_PACKAGE_SHA256,
    };
  }

  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  return {
    osKind: "browser",
    osKernelRelease: nav?.userAgent ? nav.userAgent.slice(0, 120) : "unknown",
    cpuArchitecture: "wasm32",
    cpuModel: nav?.hardwareConcurrency ? `wasm32-threads-${nav.hardwareConcurrency}` : "wasm32",
    runtimeName: "browser-wasm",
    runtimeVersion: "es2022",
    coreCommit: UNKNOWN_COMMIT_HEX40,
    artifactHash: PINNED_WASM_PACKAGE_SHA256,
  };
}

/**
 * Assemble a schema-valid H1 `PlatformTag` for a `@mujoco/mujoco` WASM preview run.
 * Mirrors `packages/engine/src/kinetra_engine/run/platform_tag.py` fields (`engine.md` 5.4).
 */
export function buildWasmPlatformTag(
  model: MjModel,
  engineVersion: string,
  host?: WasmHostEnvironment,
): PlatformTag {
  const defaults = detectDefaultHostEnvironment();
  const commit = host?.coreCommit && COMMIT_RE.test(host.coreCommit) ? host.coreCommit : defaults.coreCommit;
  const artifactHash =
    host?.artifactHash && SHA256_RE.test(host.artifactHash) ? host.artifactHash : defaults.artifactHash;
  const runtimeName = host?.runtimeName || defaults.runtimeName;
  const runtimeVersion = host?.runtimeVersion || defaults.runtimeVersion;

  return {
    os: {
      kind: host?.osKind || defaults.osKind,
      kernel_release: host?.osKernelRelease || defaults.osKernelRelease,
    },
    cpu: {
      architecture: host?.cpuArchitecture || defaults.cpuArchitecture,
      model: host?.cpuModel || defaults.cpuModel,
    },
    image_digest: null,
    engine: {
      name: "mujoco",
      version: engineVersion,
      distribution: "wasm_package",
      artifact_hash: artifactHash,
    },
    runtime: {
      python: `${runtimeName}:${runtimeVersion}`,
      numpy: `wasm-f64:${WASM_PACKAGE_NAME}@${engineVersion}`,
    },
    core_build: {
      commit,
    },
    compute: readComputeTag(model, 1),
    threads: {
      physics: 1,
      solver: 1,
    },
  };
}

function readBodiesFromModel(mj: MainModule, model: MjModel): { bodies: BodyRef[]; bodyIds: number[] } {
  const bodies: BodyRef[] = [];
  const bodyIds: number[] = [];
  const bodyObjType = mj.mjtObj.mjOBJ_BODY.value;
  for (let b = 1; b < model.nbody; b += 1) {
    const rawName = mj.mj_id2name(model, bodyObjType, b);
    const id = rawName && rawName.length > 0 ? rawName : `body-${b}`;
    bodies.push({ id, instances: [id] });
    bodyIds.push(b);
  }
  return { bodies, bodyIds };
}

function readBodyPoses(data: MjData, bodies: readonly BodyRef[], bodyIds: readonly number[]): BodyPose[] {
  const xpos = data.xpos;
  const xquat = data.xquat;
  const poses: BodyPose[] = [];

  for (let i = 0; i < bodies.length; i += 1) {
    const b = bodyIds[i]!;
    const pOff = b * 3;
    const qOff = b * 4;
    // MuJoCo stores quaternions as (w, x, y, z); Kinetra protocol G4 uses {x, y, z, w}.
    const qw = xquat[qOff]!;
    const qx = xquat[qOff + 1]!;
    const qy = xquat[qOff + 2]!;
    const qz = xquat[qOff + 3]!;
    poses.push({
      body: bodies[i]!.id,
      position: {
        x: xpos[pOff]!,
        y: xpos[pOff + 1]!,
        z: xpos[pOff + 2]!,
      },
      orientation: {
        x: qx,
        y: qy,
        z: qz,
        w: qw,
      },
    });
  }
  return poses;
}

export interface WasmPreviewAdapterOptions {
  /** Custom loader for testing version mismatch or runtime unavailability without monkey-patching globals. */
  readonly loader?: () => Promise<MainModule>;
  /** Expected pinned MuJoCo version (defaults to `4.0.0`). */
  readonly expectedVersion?: string;
}

/**
 * Stateful reusable adapter wrapping the official `@mujoco/mujoco` 4.0.0 WASM runtime.
 * Lazily loads the WASM module once and enforces version pinning against native `mujoco-core==4.0.0`.
 */
export class MuJoCoWasmPreviewAdapter {
  private readonly loader: () => Promise<MainModule>;
  private readonly expectedVersion: string;
  private modulePromise: Promise<MainModule> | null = null;
  private loadedVersion: string | null = null;

  constructor(options: WasmPreviewAdapterOptions = {}) {
    this.loader = options.loader ?? (() => loadMujoco());
    this.expectedVersion = options.expectedVersion ?? PINNED_MUJOCO_VERSION;
  }

  /** Load (or return cached) `@mujoco/mujoco` WASM module and assert the pinned version. */
  async ensureLoaded(): Promise<{ mj: MainModule; version: string }> {
    if (!this.modulePromise) {
      this.modulePromise = this.loader().catch((err: unknown) => {
        this.modulePromise = null;
        throw err;
      });
    }
    const mj = await this.modulePromise;
    const version = mj.mj_versionString();
    if (version !== this.expectedVersion) {
      throw new Error(
        `${WASM_PACKAGE_NAME} version mismatch: loaded ${version}, expected pinned ${this.expectedVersion} (A0-05)`,
      );
    }
    this.loadedVersion = version;
    return { mj, version };
  }

  get version(): string | null {
    return this.loadedVersion;
  }

  /**
   * Execute a single deterministic preview run in MuJoCo WASM.
   *
   * Guarantees:
   * - Disposes both `MjData` and `MjModel` in `finally` to avoid WASM heap leaks.
   * - Emits tick 0, every `frameEveryTicks`, and always the final tick (end-frame rule, F3/F4).
   * - Rejects non-finite state (`NaN` / `Infinity`) rather than emitting silent garbage.
   * - Never produces a verdict (`verdict: null`, `kind: "preview"`, `badge: WASM_PREVIEW_BADGE`).
   */
  async runPreview(request: WasmPreviewRunRequest): Promise<WasmPreviewRunResult> {
    const { mj, version } = await this.ensureLoaded();
    const frameEveryTicks = request.frameEveryTicks ?? 1;
    if (!Number.isInteger(frameEveryTicks) || frameEveryTicks < 1) {
      throw new Error(`frameEveryTicks must be a positive integer, got ${frameEveryTicks}`);
    }

    const model = mj.MjModel.from_xml_string(request.mjcfXml);
    const data = new mj.MjData(model);

    try {
      const timestepS = Number(model.opt.timestep);
      if (!(timestepS > 0) || !Number.isFinite(timestepS)) {
        throw new Error(`compiled model has invalid timestep: ${timestepS}`);
      }

      const nq = model.nq;
      const nv = model.nv;
      const nu = model.nu;

      if (request.actuatorGearZ && request.actuatorGearZ.length > 0) {
        if (request.actuatorGearZ.length !== nu) {
          throw new Error(
            `actuatorGearZ length ${request.actuatorGearZ.length} != model.nu ${nu}`,
          );
        }
        const gear = model.actuator_gear;
        for (let i = 0; i < nu; i += 1) {
          gear[i * 6 + 2] = request.actuatorGearZ[i]!;
        }
        mj.mj_setConst(model, data);
      }

      if (request.initialQpos) {
        if (request.initialQpos.length !== nq) {
          throw new Error(`initialQpos length ${request.initialQpos.length} != model.nq ${nq}`);
        }
        data.qpos.set(request.initialQpos);
      }

      if (request.initialQvel) {
        if (request.initialQvel.length !== nv) {
          throw new Error(`initialQvel length ${request.initialQvel.length} != model.nv ${nv}`);
        }
        data.qvel.set(request.initialQvel);
      }

      mj.mj_forward(model, data);

      const stepCount =
        request.stepCount !== undefined
          ? request.stepCount
          : Math.max(0, Math.ceil((request.durationS ?? 0) / timestepS - 1e-12));

      if (!Number.isInteger(stepCount) || stepCount < 0) {
        throw new Error(`stepCount must be a non-negative integer, got ${stepCount}`);
      }

      let controlTable: Float64Array | null = null;
      if (request.controlTable) {
        if (request.controlTable.length < stepCount * nu) {
          throw new Error(
            `controlTable length ${request.controlTable.length} < stepCount*nu (${stepCount * nu})`,
          );
        }
        controlTable = request.controlTable;
      } else if (request.controlWindows && request.controlWindows.length > 0) {
        controlTable = buildControlTable(stepCount, nu, timestepS, request.controlWindows);
      }

      const resolvedBodies = readBodiesFromModel(mj, model);
      let bodies: BodyRef[];
      let bodyIds: number[];
      if (request.bodies && request.bodies.length > 0) {
        const bodyObjType = mj.mjtObj.mjOBJ_BODY.value;
        bodies = [...request.bodies];
        bodyIds = request.bodies.map((ref) => {
          const bid = mj.mj_name2id(model, bodyObjType, ref.id);
          if (bid < 0) {
            throw new Error(`body ${JSON.stringify(ref.id)} not found in compiled MJCF model`);
          }
          return bid;
        });
      } else {
        bodies = resolvedBodies.bodies;
        bodyIds = resolvedBodies.bodyIds;
      }

      const platform = buildWasmPlatformTag(model, version, request.hostEnvironment);

      const qposHistory = new Float64Array((stepCount + 1) * nq);
      const contactCounts = new Int32Array(stepCount + 1);
      const frames: Frame[] = [];

      const qposView = data.qpos;
      const ctrlView = data.ctrl;

      // Record tick 0 (saved / initial pose)
      qposHistory.set(qposView, 0);
      contactCounts[0] = data.ncon;
      let firstContactTick = data.ncon > 0 ? 0 : -1;

      frames.push({
        type: "frame",
        run_id: request.runId,
        tick: 0,
        sim_time_s: 0,
        poses: readBodyPoses(data, bodies, bodyIds),
        events: [],
      });

      for (let k = 0; k < stepCount; k += 1) {
        if (controlTable && nu > 0) {
          const row = k * nu;
          for (let i = 0; i < nu; i += 1) {
            ctrlView[i] = controlTable[row + i]!;
          }
        }
        mj.mj_step(model, data);

        const tick = k + 1;
        const offset = tick * nq;
        qposHistory.set(qposView, offset);
        for (let j = 0; j < nq; j += 1) {
          if (!Number.isFinite(qposHistory[offset + j])) {
            throw new Error(`WASM preview diverged to non-finite qpos at tick ${tick}, col ${j}`);
          }
        }

        const ncon = data.ncon;
        contactCounts[tick] = ncon;
        if (firstContactTick < 0 && ncon > 0) {
          firstContactTick = tick;
        }

        if (tick % frameEveryTicks === 0 || tick === stepCount) {
          frames.push({
            type: "frame",
            run_id: request.runId,
            tick,
            sim_time_s: tick * timestepS,
            poses: readBodyPoses(data, bodies, bodyIds),
            events: [],
          });
        }
      }

      const trajectoryHash = await sha256Prefixed(qposHistory);

      return {
        kind: "preview",
        source: "browser_wasm",
        verdict: null,
        badge: WASM_PREVIEW_BADGE,
        runId: request.runId,
        projectId: request.projectId,
        revision: request.revision,
        definitionHash: request.definitionHash,
        planet: request.planet,
        seed: request.seed,
        enginePackage: WASM_PACKAGE_NAME,
        engineVersion: version,
        timestepS,
        stepCount,
        frameEveryTicks,
        nq,
        nv,
        nu,
        bodies,
        frames,
        qposHistory,
        contactCounts,
        firstContactTick,
        trajectory: {
          hash: trajectoryHash,
          platform,
        },
        labels: [
          WASM_PREVIEW_BADGE.canonicalPhrase,
          `엔진: ${WASM_PACKAGE_NAME}@${version} (단일 스레드 브라우저 WASM)`,
          "근사: 브라우저 WASM 궤적은 네이티브 MuJoCo와 비트 단위로 같지 않을 수 있으며 판정에 쓰이지 않습니다",
        ],
      };
    } finally {
      data.delete();
      model.delete();
    }
  }
}
