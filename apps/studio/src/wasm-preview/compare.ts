/**
 * Deterministic trajectory comparison and H1/H2 platform-tag accounting for X-05.
 *
 * Pure math (no DOM, no MuJoCo runtime dependency) so every divergence record can be
 * audited and unit-tested deterministically.
 *
 * Conventions:
 * - MuJoCo `qpos` free-joint root layout: `[x, y, z, qw, qx, qy, qz, ...remainingDOFs]`.
 * - Geodesic angle between unit quaternions `(w, x, y, z)` is sign-invariant:
 *   `2 * atan2(||vec(a* b)||, |w(a* b)|)` (`spikes/mujoco-wasm/src/compare.js`).
 * - Platform-tag comparison follows `docs/decisions/engine.md` 5.4 (H1/H2) and
 *   `packages/core/src/kinetra_core/trajectory.py`.
 */

import type { PlatformTag, TrajectoryComparison, TrajectoryEvidence } from "@kinetra/schemas";
import { WASM_PREVIEW_BADGE, type TrajectoryDifferenceRecord } from "./contract.ts";

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

/** Compute `sha256:<hex>` of arbitrary bytes using Web Crypto (works in browsers and Node >= 20). */
export async function sha256Prefixed(data: ArrayBufferView | ArrayBuffer): Promise<string> {
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  // Copy into a standalone ArrayBuffer so SubtleCrypto accepts views into shared/wasm memory.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `sha256:${hex}`;
}

/**
 * Geodesic angle [rad] between two MuJoCo unit quaternions stored as `(w, x, y, z)`.
 * Sign-invariant: `q` and `-q` represent the same rotation and yield `0`.
 */
export function quatGeodesicAngleWxyz(
  a: ArrayLike<number>,
  ai: number,
  b: ArrayLike<number>,
  bi: number,
): number {
  const aw = a[ai]!;
  const ax = -a[ai + 1]!;
  const ay = -a[ai + 2]!;
  const az = -a[ai + 3]!;
  const bw = b[bi]!;
  const bx = b[bi + 1]!;
  const by = b[bi + 2]!;
  const bz = b[bi + 3]!;

  const w = aw * bw - ax * bx - ay * by - az * bz;
  const x = aw * bx + ax * bw + ay * bz - az * by;
  const y = aw * by - ax * bz + ay * bw + az * bx;
  const z = aw * bz + ax * by - ay * bx + az * bw;
  return 2 * Math.atan2(Math.hypot(x, y, z), Math.abs(w));
}

function solverEquals(
  a: Readonly<Record<string, number | boolean | string>>,
  b: Readonly<Record<string, number | boolean | string>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Exact equality of two H1 `PlatformTag` values across all 8 components (`engine.md` 5.4).
 * Matches Python `PlatformTag.__eq__` semantics.
 */
export function platformTagsEqual(a: PlatformTag, b: PlatformTag): boolean {
  if (a.os.kind !== b.os.kind || a.os.kernel_release !== b.os.kernel_release) return false;
  if (a.cpu.architecture !== b.cpu.architecture || a.cpu.model !== b.cpu.model) return false;
  if (a.image_digest !== b.image_digest) return false;
  if (a.engine.distribution !== b.engine.distribution) return false;
  if (a.engine.name !== b.engine.name || a.engine.version !== b.engine.version) return false;
  if (a.engine.distribution === "custom_build" && b.engine.distribution === "custom_build") {
    if (a.engine.compiler !== b.engine.compiler || a.engine.build_flags !== b.engine.build_flags) {
      return false;
    }
  } else if (
    (a.engine.distribution === "wheel" && b.engine.distribution === "wheel") ||
    (a.engine.distribution === "wasm_package" && b.engine.distribution === "wasm_package")
  ) {
    if (a.engine.artifact_hash !== b.engine.artifact_hash) return false;
  }
  if (a.runtime.python !== b.runtime.python || a.runtime.numpy !== b.runtime.numpy) return false;
  if (a.core_build.commit !== b.core_build.commit) return false;
  if (
    a.compute.integrator !== b.compute.integrator ||
    a.compute.timestep_s !== b.compute.timestep_s ||
    a.compute.substeps_per_tick !== b.compute.substeps_per_tick ||
    !solverEquals(a.compute.solver, b.compute.solver)
  ) {
    return false;
  }
  if (a.threads.physics !== b.threads.physics || a.threads.solver !== b.threads.solver) return false;
  return true;
}

/** Validate that a `TrajectoryEvidence` carries both a `sha256:` hash and all 8 `PlatformTag` fields (H1). */
export function assertValidTrajectoryEvidence(ev: TrajectoryEvidence, label = "trajectory"): void {
  if (!SHA256_RE.test(ev.hash)) {
    throw new Error(`${label}: invalid trajectory hash ${JSON.stringify(ev.hash)}`);
  }
  const p = ev.platform;
  if (!p || !p.os || !p.cpu || !p.engine || !p.runtime || !p.core_build || !p.compute || !p.threads) {
    throw new Error(`${label}: platform tag is missing one of the eight H1 components`);
  }
  if (!("image_digest" in p)) {
    throw new Error(`${label}: platform.image_digest must be explicitly present (string or null)`);
  }
}

/**
 * H2 trajectory evidence comparison mirroring `kinetra_core.compare_trajectories`.
 *
 * - Different platform tags → `"not_comparable"` (hashes are not compared as reproduction).
 * - Equal platform tags + equal hashes → `"match"`.
 * - Equal platform tags + differing hashes → `"mismatch"`.
 */
export function compareTrajectoryEvidence(
  a: TrajectoryEvidence,
  b: TrajectoryEvidence,
): TrajectoryComparison {
  assertValidTrajectoryEvidence(a, "a");
  assertValidTrajectoryEvidence(b, "b");
  if (!platformTagsEqual(a.platform, b.platform)) return "not_comparable";
  return a.hash === b.hash ? "match" : "mismatch";
}

export interface CompareNativeVsWasmInput {
  readonly scenarioId: string;
  readonly rows: number;
  readonly nq: number;
  readonly nativeQpos: Float64Array;
  readonly wasmQpos: Float64Array;
  readonly nativeEvidence: TrajectoryEvidence;
  readonly wasmEvidence: TrajectoryEvidence;
  /** First contact tick in the native reference run (`-1` if none). */
  readonly firstContactTickNative?: number;
  /** First contact tick in the WASM preview run (`-1` if none). */
  readonly firstContactTickWasm?: number;
}

/**
 * Record the numeric trajectory difference between a WASM preview run and a native reference run,
 * always preserving BOTH H1 platform tags and H2 comparison status (A0-05 DoD).
 *
 * Throws if either trajectory is shorter than `rows * nq` or contains any non-finite (`NaN`/`Infinity`) value.
 */
export function recordTrajectoryDifference(
  input: CompareNativeVsWasmInput,
): TrajectoryDifferenceRecord {
  const {
    scenarioId,
    rows,
    nq,
    nativeQpos,
    wasmQpos,
    nativeEvidence,
    wasmEvidence,
    firstContactTickNative = -1,
    firstContactTickWasm = -1,
  } = input;

  if (!Number.isInteger(rows) || rows <= 0) {
    throw new Error(`rows must be a positive integer, got ${rows}`);
  }
  if (!Number.isInteger(nq) || nq < 7) {
    throw new Error(`nq must be an integer >= 7 (root free joint), got ${nq}`);
  }
  const total = rows * nq;
  if (nativeQpos.length < total || wasmQpos.length < total) {
    throw new Error(
      `trajectory shorter than rows*nq (${total}): native=${nativeQpos.length}, wasm=${wasmQpos.length}`,
    );
  }

  assertValidTrajectoryEvidence(nativeEvidence, "nativeEvidence");
  assertValidTrajectoryEvidence(wasmEvidence, "wasmEvidence");

  for (const [label, arr] of [
    ["native", nativeQpos],
    ["wasm", wasmQpos],
  ] as const) {
    for (let i = 0; i < total; i += 1) {
      if (!Number.isFinite(arr[i])) {
        throw new Error(
          `non-finite value in ${label} trajectory at row ${Math.floor(i / nq)}, column ${i % nq}`,
        );
      }
    }
  }

  let maxPos = 0;
  let maxPosTick = 0;
  let maxAng = 0;
  let maxAngTick = 0;
  let maxDof = 0;
  let maxDofTick = 0;
  let prePos = 0;
  let preAng = 0;
  let postPos = 0;
  let postAng = 0;
  let bitwisePrefix = rows;
  let lastPos = 0;
  let lastAng = 0;

  for (let r = 0; r < rows; r += 1) {
    const o = r * nq;
    if (bitwisePrefix === rows) {
      for (let j = 0; j < nq; j += 1) {
        if (!Object.is(nativeQpos[o + j], wasmQpos[o + j])) {
          bitwisePrefix = r;
          break;
        }
      }
    }

    const posErr = Math.hypot(
      wasmQpos[o]! - nativeQpos[o]!,
      wasmQpos[o + 1]! - nativeQpos[o + 1]!,
      wasmQpos[o + 2]! - nativeQpos[o + 2]!,
    );
    const angErr = quatGeodesicAngleWxyz(nativeQpos, o + 3, wasmQpos, o + 3);
    let dofErr = 0;
    for (let j = 7; j < nq; j += 1) {
      const d = Math.abs(wasmQpos[o + j]! - nativeQpos[o + j]!);
      if (d > dofErr) dofErr = d;
    }

    if (posErr > maxPos) {
      maxPos = posErr;
      maxPosTick = r;
    }
    if (angErr > maxAng) {
      maxAng = angErr;
      maxAngTick = r;
    }
    if (dofErr > maxDof) {
      maxDof = dofErr;
      maxDofTick = r;
    }

    const isPreContact = firstContactTickNative < 0 || r < firstContactTickNative;
    if (isPreContact) {
      if (posErr > prePos) prePos = posErr;
      if (angErr > preAng) preAng = angErr;
    } else {
      if (posErr > postPos) postPos = posErr;
      if (angErr > postAng) postAng = angErr;
    }

    if (r === rows - 1) {
      lastPos = posErr;
      lastAng = angErr;
    }
  }

  const tagComparison = compareTrajectoryEvidence(nativeEvidence, wasmEvidence);

  return {
    scenarioId,
    rows,
    nq,
    nativePlatform: nativeEvidence.platform,
    wasmPlatform: wasmEvidence.platform,
    nativeTrajectoryHash: nativeEvidence.hash,
    wasmTrajectoryHash: wasmEvidence.hash,
    tagComparison,
    bitwiseIdentical: bitwisePrefix === rows,
    bitwiseEqualPrefixRows: bitwisePrefix,
    maxPosErrM: maxPos,
    maxPosErrTick: maxPosTick,
    maxAngErrRad: maxAng,
    maxAngErrTick: maxAngTick,
    maxDofErr: maxDof,
    maxDofErrTick: maxDofTick,
    firstContactTickNative,
    firstContactTickWasm,
    preContactMaxPosErrM: prePos,
    preContactMaxAngErrRad: preAng,
    postContactMaxPosErrM: firstContactTickNative >= 0 ? postPos : null,
    postContactMaxAngErrRad: firstContactTickNative >= 0 ? postAng : null,
    finalPosErrM: lastPos,
    finalAngErrRad: lastAng,
    note: `${WASM_PREVIEW_BADGE.canonicalPhrase}. 플랫폼이 다른 실행의 수치 비교이며 재현 확인이나 판정이 아닙니다.`,
  };
}
