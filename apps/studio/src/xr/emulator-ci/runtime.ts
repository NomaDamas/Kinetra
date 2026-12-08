import type {
  XREmulatorBridgeState,
  XREmulatorDevRuntimeConfig,
  XRPlaywrightRuntimeSpec,
} from "./contract.ts";
import { getEmulatorDeviceProfile, META_QUEST_3_PROFILE_ID } from "./provenance.ts";

/**
 * Local Dev & Playwright CI Runtime Helpers (`XR-01b`, Issue #205).
 *
 * Encodes the exact invariants discovered in A0-02b (`spikes/webxr/REPORT.md`):
 * 1. `forceInstall: true` — Chromium (including Headless Shell) ships its own `navigator.xr`
 *    stub, so IWER must override it explicitly.
 * 2. `pmndrsEmulate: false` — avoids double-installing IWER and prevents lazy-loading
 *    `@iwer/devui` or synthetic room bundles.
 * 3. `localProfilesPath` — serves `@webxr-input-profiles/assets` JSON over loopback
 *    (`127.0.0.1`) so CI and offline development make zero external CDN requests.
 * 4. Resource guard rule — heavy Playwright runs require `CI=true` or `KINETRA_GUARD_PASSED=1`
 *    (exit code 3 outside the guard, matching `spikes/webxr/guard.mjs`).
 */

export const XR_CI_GUARD_EXIT_CODE = 3 as const;
export const DEFAULT_LOCAL_PROFILES_PATH = "/profiles/" as const;
export const DEFAULT_DEV_FRAME_INTERVAL_MS = 1000 / 60;

export interface DevRuntimeConfigOptions {
  readonly deviceProfileId?: string;
  readonly localProfilesPath?: string;
  readonly stereoEnabled?: boolean;
  readonly frameIntervalMs?: number;
}

export function createDevRuntimeConfig(
  options: DevRuntimeConfigOptions = {},
): XREmulatorDevRuntimeConfig {
  const profile = getEmulatorDeviceProfile(options.deviceProfileId ?? META_QUEST_3_PROFILE_ID);
  const localProfilesPath = normalizeProfilesPath(
    options.localProfilesPath ?? DEFAULT_LOCAL_PROFILES_PATH,
  );
  const frameIntervalMs =
    options.frameIntervalMs !== undefined &&
    Number.isFinite(options.frameIntervalMs) &&
    options.frameIntervalMs > 0
      ? options.frameIntervalMs
      : DEFAULT_DEV_FRAME_INTERVAL_MS;

  return {
    deviceProfileId: profile.id,
    forceInstall: true,
    pmndrsEmulate: false,
    localProfilesPath,
    stereoEnabled: options.stereoEnabled ?? false,
    controllerModelLoading: false,
    nominalFrameRateHz: profile.nominalFrameRateHz,
    frameIntervalMs,
  };
}

function normalizeProfilesPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return DEFAULT_LOCAL_PROFILES_PATH;
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

export interface PlaywrightRuntimeSpecOptions extends DevRuntimeConfigOptions {
  readonly port?: number;
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
}

/**
 * Build the Playwright CI runner specification binding Studio's `XRSessionControls`
 * test IDs (`data-testid="xr-enter-vr-button"`, etc.) with the loopback IWER config.
 */
export function createPlaywrightRuntimeSpec(
  options: PlaywrightRuntimeSpecOptions = {},
): XRPlaywrightRuntimeSpec {
  const runtimeConfig = createDevRuntimeConfig(options);
  const port = options.port ?? 4173;
  const allowedOrigins = [`http://127.0.0.1:${port}`];

  return {
    guardEnvVars: ["CI", "KINETRA_GUARD_PASSED"],
    guardRefusalExitCode: XR_CI_GUARD_EXIT_CODE,
    loopbackHost: "127.0.0.1",
    viewport: {
      width: options.viewportWidth ?? 1280,
      height: options.viewportHeight ?? 720,
    },
    enterButtonSelector: '[data-testid="xr-enter-vr-button"]',
    exitButtonSelector: '[data-testid="xr-exit-button"]',
    statusSelector: '[data-testid="xr-status-text"]',
    runtimeConfig,
    allowedOrigins,
  };
}

export interface GuardCheckResult {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly exitCode: 0 | typeof XR_CI_GUARD_EXIT_CODE;
}

/**
 * Mirror `spikes/webxr/guard.mjs`: browser-based Playwright runs must run either in CI
 * (`CI=true`) or under `tools/dev/resource_guard.py` (`KINETRA_GUARD_PASSED=1`).
 */
export function checkEmulatorCiGuard(
  env: Readonly<Record<string, string | undefined>>,
): GuardCheckResult {
  if (env.CI === "true" || env.KINETRA_GUARD_PASSED === "1") {
    return { allowed: true, reason: null, exitCode: 0 };
  }
  return {
    allowed: false,
    reason:
      "Refusing to launch browser XR run outside the resource guard: set CI=true or run via tools/dev/resource_guard.py (KINETRA_GUARD_PASSED=1)",
    exitCode: XR_CI_GUARD_EXIT_CODE,
  };
}

export interface LoopbackRequestAudit {
  readonly allLoopback: boolean;
  readonly requestedOrigins: readonly string[];
  readonly disallowedUrls: readonly string[];
}

/**
 * Audit every HTTP(S) URL requested during a local dev or Playwright CI session to
 * confirm zero external CDN traffic (`spikes/webxr/REPORT.md` loopback invariant).
 */
export function validateLoopbackRequests(urls: readonly string[]): LoopbackRequestAudit {
  const origins = new Set<string>();
  const disallowed: string[] = [];

  for (const rawUrl of urls) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      disallowed.push(rawUrl);
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      continue;
    }
    origins.add(parsed.origin);
    const isLoopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]";
    if (!isLoopback) {
      disallowed.push(rawUrl);
    }
  }

  return {
    allLoopback: disallowed.length === 0,
    requestedOrigins: [...origins].sort(),
    disallowedUrls: disallowed,
  };
}

export interface BrowserEmulatorTarget {
  navigator?: {
    xr?: unknown;
    readonly userAgent?: string;
  };
  __kinetraXrBridge?: {
    readonly config: XREmulatorDevRuntimeConfig;
    readonly getState: () => XREmulatorBridgeState;
  };
}

export interface InstallBridgeResult {
  readonly installed: boolean;
  readonly nativeXrDetectedBeforeInstall: boolean;
  readonly previousXr: unknown;
}

/**
 * Install an emulated `XRSystem` onto a browser-like global (`window` / `globalThis` / HappyDOM)
 * using the `forceInstall` policy required for Chromium & Playwright Headless Shell.
 * Returns a cleanup callback that restores any previous `navigator.xr` and bridge state.
 */
export function installEmulatedNavigatorXr(params: {
  readonly target: BrowserEmulatorTarget;
  readonly xrSystem: unknown;
  readonly config: XREmulatorDevRuntimeConfig;
  readonly getState: () => XREmulatorBridgeState;
}): { readonly result: InstallBridgeResult; readonly uninstall: () => void } {
  const nav = params.target.navigator ?? {};
  const previousXr = nav.xr;
  const nativeXrDetectedBeforeInstall = previousXr !== undefined && previousXr !== null;

  if (!params.target.navigator) {
    params.target.navigator = nav;
  }

  const descriptor = Object.getOwnPropertyDescriptor(nav, "xr");
  const canAssignDirectly = !descriptor || descriptor.writable === true;
  if (canAssignDirectly) {
    nav.xr = params.xrSystem;
  } else if (descriptor.configurable) {
    Object.defineProperty(nav, "xr", {
      value: params.xrSystem,
      configurable: true,
      writable: true,
    });
  } else {
    throw new Error("Cannot forceInstall emulated navigator.xr onto non-configurable navigator");
  }

  const previousBridge = params.target.__kinetraXrBridge;
  params.target.__kinetraXrBridge = {
    config: params.config,
    getState: params.getState,
  };

  const uninstall = (): void => {
    if (descriptor && !descriptor.writable && descriptor.configurable) {
      Object.defineProperty(nav, "xr", descriptor);
    } else if (previousXr === undefined) {
      delete nav.xr;
    } else {
      nav.xr = previousXr;
    }
    if (previousBridge === undefined) {
      delete params.target.__kinetraXrBridge;
    } else {
      params.target.__kinetraXrBridge = previousBridge;
    }
  };

  return {
    result: {
      installed: true,
      nativeXrDetectedBeforeInstall,
      previousXr,
    },
    uninstall,
  };
}

/**
 * Generate a deterministic Playwright `page.addInitScript` payload snippet that passes
 * the Studio emulator runtime configuration into the browser page before boot.
 */
export function buildPlaywrightInitPayload(spec: XRPlaywrightRuntimeSpec): string {
  return JSON.stringify(
    {
      deviceProfileId: spec.runtimeConfig.deviceProfileId,
      forceInstall: spec.runtimeConfig.forceInstall,
      pmndrsEmulate: spec.runtimeConfig.pmndrsEmulate,
      localProfilesPath: spec.runtimeConfig.localProfilesPath,
      stereoEnabled: spec.runtimeConfig.stereoEnabled,
      controllerModelLoading: spec.runtimeConfig.controllerModelLoading,
      nominalFrameRateHz: spec.runtimeConfig.nominalFrameRateHz,
    },
    null,
    2,
  );
}
