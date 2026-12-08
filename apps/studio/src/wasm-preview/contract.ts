/**
 * X-05 Browser MuJoCo WASM Preview Adapter — contract & constants.
 *
 * Authority:
 * - `docs/decisions/engine.md` 4.2 D3, 5.1, 5.3, 5.4 (A0-05)
 * - `docs/architecture/client-adapter.md` 5절 (P1~P7)
 * - Issue #140 `[X-05] (조건부) 브라우저 WASM 미리보기`
 *
 * Non-negotiable honesty rules:
 * 1. Browser WASM is strictly a preview (`kind: "preview"`, `verdict: null`).
 *    It NEVER emits a verdict card, `p_success`, confidence interval, or
 *    `FEASIBLE_FOUND` / `INFEASIBLE_NECESSARY_CONDITION` / `NOT_FOUND_IN_BUDGET`.
 * 2. Official `@mujoco/mujoco` is pinned to the exact same version as the native
 *    core `mujoco-core` wheel (`4.0.0`).
 * 3. Every trajectory divergence report records BOTH the WASM `PlatformTag`
 *    and the native `PlatformTag` (H1), and flags them as `not_comparable`
 *    for bitwise reproduction (H2) while reporting numeric pose/angle deltas.
 */

import type { BodyPose, BodyRef, Frame, PlatformTag, TrajectoryEvidence } from "@kinetra/schemas";

/** Official MuJoCo WASM npm package name (A0-05). */
export const WASM_PACKAGE_NAME = "@mujoco/mujoco" as const;

/** Pinned engine version matching `packages/engine/pyproject.toml` (`mujoco-core==4.0.0`). */
export const PINNED_MUJOCO_VERSION = "4.0.0" as const;

/**
 * SHA-256 of the official `@mujoco/mujoco@4.0.0` npm tarball recorded in `assets/LEDGER.csv`
 * (`dep-mujoco-wasm-4.0.0`). Used as the default `WasmEngine.artifact_hash` when no runtime
 * wasm binary hash is overridden.
 */
export const PINNED_WASM_PACKAGE_SHA256 =
  "sha256:66b97038b28d323dee676cf6c696074ef57e5e6f62521a5f48045ebaebdd27a0" as const;

/** SHA-256 of the bundled single-thread `mujoco.wasm` binary inside `@mujoco/mujoco@4.0.0`. */
export const PINNED_WASM_BINARY_SHA256 =
  "sha256:51ae58ae3c69145f6570aeb1fae27f8f142b2d883c804c4747c1a0c3bc80b0de" as const;

/**
 * Canonical preview-only honesty phrases (A0-05 `docs/decisions/engine.md` 5.1절 & P3).
 * Final UI wording may be updated by approved design exports, preserving this meaning.
 */
export const WASM_PREVIEW_BADGE = {
  /** Compact badge phrase (non-dismissible). */
  badgeText: "미리보기, 판정 아님",
  /** Full canonical phrase from `docs/decisions/engine.md` 5.1절. */
  canonicalPhrase: "미리보기. 판정이 아닙니다",
  /** Evidence level code for single-run preview. */
  evidenceLevel: "L1",
  /** P3: preview badge cannot be collapsed or hidden while WASM preview runs. */
  dismissible: false,
} as const;

/**
 * Forbidden verdict terms that MUST NEVER appear in WASM preview badges or labels
 * (`docs/architecture/client-adapter.md` 5절 P3/P4).
 */
export const FORBIDDEN_PREVIEW_VERDICT_TERMS = [
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
  "현실과 동일",
] as const;

/**
 * Execution mode resolved by the native-fallback router.
 * - `native_core`: authoritative MuJoCo native core over WebSocket (S1 default, Configuration A).
 * - `wasm_preview`: client-side `@mujoco/mujoco` 4.0.0 preview (used when core is offline or
 *   in a coreless shared-link replay page).
 * - `recorded_replay_only`: neither native core nor browser WASM is available; falls back to
 *   replaying the stored trajectory frames without re-simulation (`engine.md` 5.4 H8).
 */
export type PreviewExecutionMode = "native_core" | "wasm_preview" | "recorded_replay_only";

export interface PreviewCapabilityInput {
  /** True when the authoritative native MuJoCo core WebSocket connection is active. */
  readonly nativeCoreOnline: boolean;
  /** True when the user explicitly requests browser WASM preview (e.g. shared-link re-run). */
  readonly preferWasmPreview?: boolean;
  /** True when WebAssembly is supported in this runtime (defaults to probing `globalThis.WebAssembly`). */
  readonly wasmSupported?: boolean;
  /** True when an authoritative recorded trajectory is available for static replay. */
  readonly hasRecordedReplay?: boolean;
}

export interface PreviewRouteDecision {
  readonly mode: PreviewExecutionMode;
  readonly canProduceVerdict: boolean;
  readonly badgeText: string | null;
  readonly canonicalPhrase: string;
  readonly fallbackReason:
    | "native_available"
    | "native_offline_using_wasm"
    | "explicit_wasm_preview"
    | "wasm_unavailable_replay_only"
    | "no_runtime_available";
}

/**
 * Resolve execution mode with strict native-first and safe fallback semantics.
 *
 * - Authoritative native core is preferred whenever online (unless `preferWasmPreview` is set,
 *   e.g. testing WASM preview explicitly).
 * - When native core is offline (shared link / disconnected client), falls back to browser WASM
 *   preview if WebAssembly is available.
 * - If WebAssembly is also unavailable, degrades gracefully to `recorded_replay_only` without
 *   pretending to run physics or producing a verdict.
 * - Only `native_core` may request/produce authoritative L2 verdicts (`canProduceVerdict: true`).
 */
export function resolvePreviewRoute(input: PreviewCapabilityInput): PreviewRouteDecision {
  const wasmSupported = input.wasmSupported ?? typeof globalThis.WebAssembly === "object";

  if (input.preferWasmPreview && wasmSupported) {
    return {
      mode: "wasm_preview",
      canProduceVerdict: false,
      badgeText: WASM_PREVIEW_BADGE.badgeText,
      canonicalPhrase: WASM_PREVIEW_BADGE.canonicalPhrase,
      fallbackReason: "explicit_wasm_preview",
    };
  }

  if (input.nativeCoreOnline) {
    return {
      mode: "native_core",
      canProduceVerdict: true,
      badgeText: null,
      canonicalPhrase: "1회 실행. 판정이 아닙니다",
      fallbackReason: "native_available",
    };
  }

  if (wasmSupported) {
    return {
      mode: "wasm_preview",
      canProduceVerdict: false,
      badgeText: WASM_PREVIEW_BADGE.badgeText,
      canonicalPhrase: WASM_PREVIEW_BADGE.canonicalPhrase,
      fallbackReason: "native_offline_using_wasm",
    };
  }

  return {
    mode: "recorded_replay_only",
    canProduceVerdict: false,
    badgeText: null,
    canonicalPhrase: input.hasRecordedReplay
      ? "기록된 궤적 재생. 다시 시뮬하지 않습니다"
      : "엔진 연결 끊김 · WebAssembly 미지원",
    fallbackReason: input.hasRecordedReplay ? "wasm_unavailable_replay_only" : "no_runtime_available",
  };
}

/** Control window compatible with both schedule entries and A0-01b rocket-car reference windows. */
export interface PreviewControlWindow {
  /** Start time [s], inclusive (`start_s <= t`). */
  readonly start_s: number;
  /** End time [s], exclusive (`t < end_s`). */
  readonly end_s: number;
  /** Actuator indices (0-based in `data.ctrl`) driven during this window. */
  readonly actuators: readonly number[];
  /** Control command value added to each targeted actuator during the window. */
  readonly value: number;
}

/** Request to execute a single browser WASM preview run from compiled MJCF XML. */
export interface WasmPreviewRunRequest {
  readonly runId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly definitionHash: string;
  readonly planet: string;
  readonly seed: number;
  /** Compiled MJCF XML string produced by the core compiler or shared bundle. */
  readonly mjcfXml: string;
  /** Total simulation duration [s]. Steps run until `tick * timestep_s >= durationS` (or `stepCount` if provided). */
  readonly durationS?: number;
  /** Explicit number of physics steps to execute (overrides `durationS` when given). */
  readonly stepCount?: number;
  /** Emit a `Frame` every N ticks (plus tick 0 and end tick). Defaults to 1. */
  readonly frameEveryTicks?: number;
  /** Optional initial `qpos` override (length must match `model.nq`). */
  readonly initialQpos?: readonly number[] | Float64Array;
  /** Optional initial `qvel` override (length must match `model.nv`). */
  readonly initialQvel?: readonly number[] | Float64Array;
  /** Optional per-actuator gear[i, 2] override (e.g. A0-01b rocket-car `fmax_N = 8000`). */
  readonly actuatorGearZ?: readonly number[];
  /** Optional deterministic control windows applied before each step. */
  readonly controlWindows?: readonly PreviewControlWindow[];
  /** Optional pre-built flat control table (`stepCount * model.nu`, row-major). */
  readonly controlTable?: Float64Array;
  /** Optional body list override (defaults to all non-world bodies from the compiled model). */
  readonly bodies?: readonly BodyRef[];
  /** Optional host environment metadata for the WASM `PlatformTag`. */
  readonly hostEnvironment?: WasmHostEnvironment;
}

/** Environment metadata used to assemble a valid H1 `PlatformTag` for browser/Node WASM runs. */
export interface WasmHostEnvironment {
  readonly osKind?: string;
  readonly osKernelRelease?: string;
  readonly cpuArchitecture?: string;
  readonly cpuModel?: string;
  readonly runtimeName?: string;
  readonly runtimeVersion?: string;
  readonly coreCommit?: string;
  readonly artifactHash?: string;
}

/**
 * Full output of a browser WASM preview execution.
 *
 * Notice `verdict` is strictly typed as `null` — the WASM adapter cannot return a verdict.
 */
export interface WasmPreviewRunResult {
  readonly kind: "preview";
  readonly source: "browser_wasm";
  /** Always `null`: browser WASM NEVER produces an L2 verdict (V1, P1, P4). */
  readonly verdict: null;
  readonly badge: typeof WASM_PREVIEW_BADGE;
  readonly runId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly definitionHash: string;
  readonly planet: string;
  readonly seed: number;
  readonly enginePackage: typeof WASM_PACKAGE_NAME;
  readonly engineVersion: string;
  readonly timestepS: number;
  readonly stepCount: number;
  readonly frameEveryTicks: number;
  readonly nq: number;
  readonly nv: number;
  readonly nu: number;
  readonly bodies: readonly BodyRef[];
  /** Protocol-compatible frames (tick 0, every `frameEveryTicks`, and end tick). */
  readonly frames: readonly Frame[];
  /** Full dense `qpos` history: `(stepCount + 1) * nq` float64 values, row-major. */
  readonly qposHistory: Float64Array;
  /** Contact count (`data.ncon`) at each tick `0..stepCount`. */
  readonly contactCounts: Int32Array;
  /** First tick with `ncon > 0`, or `-1` if no contact occurred. */
  readonly firstContactTick: number;
  /** SHA-256 of `qposHistory` paired with the WASM `PlatformTag` (H1). */
  readonly trajectory: TrajectoryEvidence;
  /** Non-empty honesty/approximation labels attached to this preview run. */
  readonly labels: readonly string[];
}

/**
 * Recorded trajectory divergence between a browser WASM preview run and an authoritative
 * native MuJoCo run, carrying BOTH platform tags (A0-05 DoD, `engine.md` 5.1 & 5.4).
 */
export interface TrajectoryDifferenceRecord {
  readonly scenarioId: string;
  readonly rows: number;
  readonly nq: number;
  /** Platform tag of the authoritative native reference run (H1). */
  readonly nativePlatform: PlatformTag;
  /** Platform tag of the browser WASM preview run (H1). */
  readonly wasmPlatform: PlatformTag;
  /** Trajectory hash of the native run (`sha256:...`). */
  readonly nativeTrajectoryHash: string;
  /** Trajectory hash of the WASM run (`sha256:...`). */
  readonly wasmTrajectoryHash: string;
  /**
   * H2 tag-based comparison verdict between the two runs.
   * For native (`wheel`) vs WASM (`wasm_package`), tags differ so this is `"not_comparable"`
   * for bitwise reproduction even when numeric differences are tiny.
   */
  readonly tagComparison: "match" | "mismatch" | "not_comparable";
  /** True only when every row and column of `qpos` is `Object.is` identical. */
  readonly bitwiseIdentical: boolean;
  /** Number of leading rows (`0..rows`) that are bitwise equal. */
  readonly bitwiseEqualPrefixRows: number;
  /** Maximum Euclidean root-position error `||p_wasm - p_native||_2` [m]. */
  readonly maxPosErrM: number;
  readonly maxPosErrTick: number;
  /** Maximum geodesic root-quaternion angle error [rad] (sign-invariant). */
  readonly maxAngErrRad: number;
  readonly maxAngErrTick: number;
  /** Maximum absolute error across remaining DOFs (`qpos[7..nq-1]`), e.g. wheel angles [rad]. */
  readonly maxDofErr: number;
  readonly maxDofErrTick: number;
  /** Errors split at `firstContactTickNative` (`-1` if no contact). */
  readonly firstContactTickNative: number;
  readonly firstContactTickWasm: number;
  readonly preContactMaxPosErrM: number;
  readonly preContactMaxAngErrRad: number;
  readonly postContactMaxPosErrM: number | null;
  readonly postContactMaxAngErrRad: number | null;
  readonly finalPosErrM: number;
  readonly finalAngErrRad: number;
  /** Always preview-only note (V1, P6). */
  readonly note: string;
}

/** Helper type for consumers inspecting poses without importing MuJoCo internals. */
export type PreviewBodyPose = BodyPose;
