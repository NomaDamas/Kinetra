import type {
  OpenXRCapabilityReport,
  OpenXRFallbackReason,
  OpenXRReferenceSpace,
  OpenXRRuntimeBridgeLike,
  OpenXRRuntimeProbeSnapshot,
} from "./contract.ts";

/**
 * OpenXR Runtime Capability Probe & Graceful Desktop Fallback (`GD-04`, Issue #252).
 *
 * Honesty & resilience invariants (`docs/architecture/client-adapter.md`, `docs/decisions/engine.md`):
 * - Never fabricates an initialized OpenXR runtime or connected HMD.
 * - Reports `hardwareVerified: false` with explicit `[확인 필요]` notice unless the runtime bridge
 *   positively confirms a physical OpenXR headset.
 * - Falls back cleanly to desktop viewport mode (`fallbackToDesktop: true`) with a structured
 *   `OpenXRFallbackReason` and Korean user-facing message whenever the loader is missing,
 *   `OpenXRInterface.initialize()` fails, no HMD is attached, or the GD conditional gate is closed.
 */

export const DEFAULT_OPENXR_REFERENCE_SPACE_ORDER: readonly OpenXRReferenceSpace[] = Object.freeze([
  "STAGE",
  "LOCAL_FLOOR",
  "LOCAL",
]);

export const OPENXR_EXTENSION_HAND_TRACKING = "XR_EXT_hand_tracking" as const;
export const OPENXR_EXTENSION_HAND_INTERACTION = "XR_EXT_hand_interaction" as const;
export const OPENXR_EXTENSION_EYE_GAZE = "XR_EXT_eye_gaze_interaction" as const;
export const OPENXR_EXTENSION_FB_PASSTHROUGH = "XR_FB_passthrough" as const;

export const OPENXR_HARDWARE_UNVERIFIED_NOTICE =
  "실물 OpenXR 헤드셋 미검증 [확인 필요] — 실기 주사율·입력 지연은 헤드셋 측정이 필요합니다" as const;

export const OPENXR_HARDWARE_VERIFIED_NOTICE =
  "실물 OpenXR 헤드셋 연결 확인됨" as const;

export function describeOpenXRFallbackReason(
  reason: OpenXRFallbackReason,
  detail?: string | null,
): string | null {
  const suffix = detail && detail.trim().length > 0 ? ` (${detail.trim()})` : "";
  switch (reason) {
    case "none":
      return null;
    case "runtime_absent":
      return `OpenXR 런타임을 찾을 수 없어 데스크톱 뷰포트로 계속합니다${suffix}`;
    case "loader_init_failed":
      return `OpenXR 초기화에 실패해 데스크톱 뷰포트로 계속합니다${suffix}`;
    case "hmd_not_connected":
      return `연결된 OpenXR 헤드셋이 없어 데스크톱 뷰포트로 계속합니다${suffix}`;
    case "reference_space_unsupported":
      return `지원되는 OpenXR 스테이지 기준 공간(STAGE/LOCAL_FLOOR/LOCAL)이 없어 데스크톱 뷰포트로 계속합니다${suffix}`;
    case "action_set_binding_failed":
      return `OpenXR 액션 맵 바인딩에 실패해 데스크톱 뷰포트로 복귀했습니다${suffix}`;
    case "session_lost":
      return `OpenXR 세션이 종료되어 데스크톱 뷰포트로 복귀했습니다${suffix}`;
    case "gd_track_gate_closed":
      return `GD 조건부 트랙 게이트가 아직 열리지 않아 데스크톱 뷰포트로 유지합니다${suffix}`;
  }
}

export function selectPreferredOpenXRReferenceSpace(
  supported: readonly OpenXRReferenceSpace[],
  preferredOrder: readonly OpenXRReferenceSpace[] = DEFAULT_OPENXR_REFERENCE_SPACE_ORDER,
): OpenXRReferenceSpace | null {
  for (const candidate of preferredOrder) {
    if (supported.includes(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function createUnprobedOpenXRCapabilityReport(): OpenXRCapabilityReport {
  return {
    probed: false,
    runtimeAvailable: false,
    initialized: false,
    canEnterOpenXR: false,
    fallbackToDesktop: true,
    fallbackReason: "runtime_absent",
    fallbackMessage: describeOpenXRFallbackReason("runtime_absent"),
    runtimeName: null,
    apiVersion: null,
    systemName: null,
    selectedReferenceSpace: null,
    supportedReferenceSpaces: [],
    supportsHandTracking: false,
    supportsEyeGaze: false,
    supportsPassthrough: false,
    enabledExtensions: [],
    supportedRefreshRatesHz: [],
    hardwareVerified: false,
    hardwareVerificationNotice: OPENXR_HARDWARE_UNVERIFIED_NOTICE,
  };
}

export function evaluateOpenXRProbeSnapshot(
  snapshot: OpenXRRuntimeProbeSnapshot,
  options?: {
    readonly preferredReferenceSpaceOrder?: readonly OpenXRReferenceSpace[];
    readonly gdTrackGateOpen?: boolean;
  },
): OpenXRCapabilityReport {
  const preferredOrder =
    options?.preferredReferenceSpaceOrder ?? DEFAULT_OPENXR_REFERENCE_SPACE_ORDER;
  const supportedSpaces = [...snapshot.supportedReferenceSpaces];
  const selectedReferenceSpace = selectPreferredOpenXRReferenceSpace(supportedSpaces, preferredOrder);
  const enabledExtensions = [...snapshot.enabledExtensions];
  const supportedRefreshRatesHz = snapshot.supportedRefreshRatesHz.filter(
    (hz) => Number.isFinite(hz) && hz > 0,
  );

  const supportsHandTracking =
    enabledExtensions.includes(OPENXR_EXTENSION_HAND_TRACKING) ||
    enabledExtensions.includes(OPENXR_EXTENSION_HAND_INTERACTION);
  const supportsEyeGaze = enabledExtensions.includes(OPENXR_EXTENSION_EYE_GAZE);
  const supportsPassthrough = enabledExtensions.includes(OPENXR_EXTENSION_FB_PASSTHROUGH);

  const systemName =
    snapshot.systemName && snapshot.systemName.trim().length > 0 ? snapshot.systemName.trim() : null;
  const runtimeName =
    snapshot.runtimeName && snapshot.runtimeName.trim().length > 0
      ? snapshot.runtimeName.trim()
      : null;
  const apiVersion =
    snapshot.apiVersion && snapshot.apiVersion.trim().length > 0
      ? snapshot.apiVersion.trim()
      : null;

  let fallbackReason: OpenXRFallbackReason = "none";
  if (options?.gdTrackGateOpen === false) {
    fallbackReason = "gd_track_gate_closed";
  } else if (!snapshot.runtimeAvailable) {
    fallbackReason = "runtime_absent";
  } else if (!snapshot.initialized) {
    fallbackReason = "loader_init_failed";
  } else if (systemName === null) {
    fallbackReason = "hmd_not_connected";
  } else if (selectedReferenceSpace === null) {
    fallbackReason = "reference_space_unsupported";
  }

  const canEnterOpenXR = fallbackReason === "none";
  const hardwareVerified = canEnterOpenXR && snapshot.hardwareVerified === true;

  return {
    probed: true,
    runtimeAvailable: snapshot.runtimeAvailable,
    initialized: snapshot.initialized,
    canEnterOpenXR,
    fallbackToDesktop: !canEnterOpenXR,
    fallbackReason,
    fallbackMessage: describeOpenXRFallbackReason(fallbackReason, snapshot.errorDetail),
    runtimeName,
    apiVersion,
    systemName,
    selectedReferenceSpace,
    supportedReferenceSpaces: supportedSpaces,
    supportsHandTracking,
    supportsEyeGaze,
    supportsPassthrough,
    enabledExtensions,
    supportedRefreshRatesHz,
    hardwareVerified,
    hardwareVerificationNotice: hardwareVerified
      ? OPENXR_HARDWARE_VERIFIED_NOTICE
      : OPENXR_HARDWARE_UNVERIFIED_NOTICE,
  };
}

/**
 * Probe the OpenXR runtime via an injected `OpenXRRuntimeBridgeLike`.
 * When `bridge` is absent or throws during probing, returns a clean desktop fallback report
 * rather than raising an unhandled error.
 */
export async function probeOpenXRCapabilities(
  bridge: OpenXRRuntimeBridgeLike | null | undefined,
  options?: {
    readonly preferredReferenceSpaceOrder?: readonly OpenXRReferenceSpace[];
    readonly gdTrackGateOpen?: boolean;
  },
): Promise<OpenXRCapabilityReport> {
  if (!bridge) {
    return evaluateOpenXRProbeSnapshot(
      {
        runtimeAvailable: false,
        initialized: false,
        runtimeName: null,
        apiVersion: null,
        systemName: null,
        supportedReferenceSpaces: [],
        enabledExtensions: [],
        supportedRefreshRatesHz: [],
        hardwareVerified: false,
      },
      options,
    );
  }

  try {
    const snapshot = await bridge.probeCapabilities();
    return evaluateOpenXRProbeSnapshot(snapshot, options);
  } catch (err) {
    const errorDetail = err instanceof Error ? err.message : String(err);
    return evaluateOpenXRProbeSnapshot(
      {
        runtimeAvailable: true,
        initialized: false,
        runtimeName: null,
        apiVersion: null,
        systemName: null,
        supportedReferenceSpaces: [],
        enabledExtensions: [],
        supportedRefreshRatesHz: [],
        hardwareVerified: false,
        errorDetail,
      },
      options,
    );
  }
}
