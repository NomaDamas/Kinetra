/**
 * Public entry point for XR Headset Connection, Pairing & Diagnostics (`XR-01c`, Issue #206).
 */

export type {
  DiagnosticSeverity,
  DiscoveryCandidate,
  EndpointProbeResult,
  HeadsetConnectionPhase,
  HeadsetConnectionState,
  HeadsetDiagnosticCode,
  HeadsetDiagnosticItem,
  HeadsetDiagnosticsReport,
  HeadsetEnvironmentSnapshot,
  HeadsetFetchLike,
  HeadsetPairingBundle,
  HeadsetPairingConfig,
  HeadsetProbeSocketLike,
  HeadsetTransportMode,
  HostAddressClass,
  ParsedHeadsetPairingUrl,
} from "./contract.ts";

export {
  buildHeadsetPairingBundle,
  classifyHostAddress,
  CORE_PROJECT_ID_RE,
  DEFAULT_CORE_HUB_PORT,
  DEFAULT_PROJECT_ID,
  DEFAULT_STUDIO_PORT,
  deriveDefaultCoreHubUrl,
  detectHeadsetBrowserLabel,
  formatPairingCode,
  inferTransportMode,
  isLoopbackHost,
  isMixedContentSafe,
  isPrivateLanIpv4,
  isWebXrSecureOrigin,
  PAIRING_QUERY_PARAMS,
  parseHeadsetPairingUrl,
  tryParseUrl,
  validatePairingConfig,
} from "./pairing.ts";

export {
  buildDiscoveryCandidates,
  DEFAULT_PROBE_TIMEOUT_MS,
  HARDWARE_VERIFICATION_UNVERIFIED_LABEL,
  HARDWARE_VERIFICATION_VERIFIED_LABEL,
  probeCoreHubEndpoint,
  probeStudioEndpoint,
  runHeadsetDiagnostics,
  type BuildDiscoveryCandidatesOptions,
  type RunDiagnosticsOptions,
} from "./discovery.ts";

export {
  HeadsetConnectionController,
  type HeadsetConnectionControllerOptions,
} from "./controller.ts";

export {
  HeadsetConnectionPanel,
  type HeadsetConnectionPanelProps,
} from "./HeadsetConnectionPanel.tsx";
