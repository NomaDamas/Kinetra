/**
 * Headset Connection & Pairing Contract (`XR-01c`, Issue #206).
 *
 * Covers the LAN HTTPS and tunnel connection path for WebXR headsets (e.g. Meta Quest 3,
 * Apple Vision Pro, Android XR) connecting to a founder machine's Kinetra Studio and Core Hub.
 *
 * Design principles:
 * - WebXR (`navigator.xr`) strictly requires a Secure Context (HTTPS or loopback).
 * - Core Hub (`Hub.serve` in `packages/engine/src/kinetra_engine/protocol/server.py`) binds to
 *   `127.0.0.1` by default, requires explicit `allowed_origins` for browser clients, and requires
 *   `allow_remote=True` + `ssl` (`wss://`) when exposed across a LAN to a headset browser.
 * - Real-device verification requires a physical headset (`docs/decisions/headset.md`, A0-07);
 *   until verified on hardware, hardware status is honestly marked `unverified` (`[확인 필요]`).
 */

/** Transport path used by a headset browser to reach Studio + Core Hub. */
export type HeadsetTransportMode = "lan-https" | "tunnel-https" | "adb-reverse" | "local-loopback";

/** Broad classification of the resolved Studio host address. */
export type HostAddressClass =
  | "loopback"
  | "private-lan-ipv4"
  | "mdns-local"
  | "tunnel-domain"
  | "public-hostname"
  | "invalid";

/** Severity level of an individual connection diagnostic check. */
export type DiagnosticSeverity = "pass" | "warn" | "fail";

/** Structured diagnostic code for every automated check in XR-01c. */
export type HeadsetDiagnosticCode =
  | "studio_url_valid"
  | "studio_secure_context"
  | "studio_loopback_unreachable_from_headset"
  | "core_url_valid"
  | "core_wss_mixed_content"
  | "core_origin_mismatch"
  | "core_remote_loopback_trap"
  | "tls_certificate_trust"
  | "webxr_api_present"
  | "hardware_verification_pending";

export interface HeadsetDiagnosticItem {
  readonly code: HeadsetDiagnosticCode;
  readonly severity: DiagnosticSeverity;
  readonly title: string;
  readonly detail: string;
  readonly remediation: string | null;
}

/**
 * Current browser/headset runtime probe values (injectable for deterministic Node/Vitest tests).
 */
export interface HeadsetEnvironmentSnapshot {
  readonly pageUrl: string;
  readonly isSecureContext: boolean;
  readonly hasNavigatorXr: boolean;
  readonly userAgent: string;
  /** Optional explicit Core Hub WebSocket URL override (defaults to `?ws=` query or derived). */
  readonly coreHubUrl?: string | null;
}

/**
 * Parsed and normalized Studio + Core Hub pairing parameters.
 */
export interface HeadsetPairingConfig {
  /** Transport strategy selected by the operator. */
  readonly mode: HeadsetTransportMode;
  /** Studio origin / host reachable from the headset (e.g. `https://192.168.1.42:5173` or `https://studio.example.ts.net`). */
  readonly studioBaseUrl: string;
  /** Core Hub WebSocket endpoint reachable from the headset (e.g. `wss://192.168.1.42:8799` or `wss://hub.example.ts.net`). */
  readonly coreHubUrl: string;
  /** Core Hub document project ID subscribed via `?project=<id>` (matches `ID_PATTERN`). */
  readonly projectId: string;
  /** Optional short human-readable pairing code (e.g. `KNT-4821`) displayed on desktop and headset. */
  readonly pairingCode?: string;
  /** Whether the TLS certificate is locally self-signed / mkcert (requiring CA trust on the headset). */
  readonly selfSignedTls?: boolean;
  /** Optional tunnel provider label for operator guidance (`tailscale`, `cloudflare`, `ngrok`, `custom`). */
  readonly tunnelProvider?: "tailscale" | "cloudflare" | "ngrok" | "custom";
}

/**
 * Generated headset pairing URL + Core Hub `--allowed-origin` CLI snippet.
 */
export interface HeadsetPairingBundle {
  readonly mode: HeadsetTransportMode;
  readonly pairingUrl: string;
  readonly studioOrigin: string;
  readonly coreHubUrl: string;
  readonly projectId: string;
  readonly pairingCode: string | null;
  /** Exact `Origin` string that Core Hub `Hub.serve(allowed_origins=[...])` must allow. */
  readonly requiredAllowedOrigin: string;
  /** Whether Core Hub must bind with `allow_remote=True` and TLS (`ssl=...`). */
  readonly requiresCoreRemoteBind: boolean;
  /** Whether Core Hub must present TLS (`wss://`) to avoid browser mixed-content blocks. */
  readonly requiresCoreTls: boolean;
  /** Ready-to-copy Core Hub & Studio launch hint for the founder's host machine. */
  readonly coreHubOriginFlag: string;
  /** Warnings discovered while building the pairing bundle (non-fatal or blocking). */
  readonly diagnostics: readonly HeadsetDiagnosticItem[];
  /** True only when zero `fail` diagnostics are present. */
  readonly ready: boolean;
}

/**
 * Parsed pairing parameters extracted from a headset browser URL (`?ws=...&project=...&pair=...&transport=...`).
 */
export interface ParsedHeadsetPairingUrl {
  readonly valid: boolean;
  readonly studioUrl: string;
  readonly studioOrigin: string | null;
  readonly coreHubUrl: string | null;
  readonly projectId: string | null;
  readonly pairingCode: string | null;
  readonly transportHint: HeadsetTransportMode | null;
  readonly errors: readonly string[];
}

/**
 * One discovered or operator-supplied host endpoint candidate during LAN / tunnel diagnostics.
 */
export interface DiscoveryCandidate {
  readonly id: string;
  readonly label: string;
  readonly mode: HeadsetTransportMode;
  readonly studioUrl: string;
  readonly coreHubUrl: string;
  readonly hostClass: HostAddressClass;
  readonly selfSignedTls: boolean;
  readonly notes: string;
}

/**
 * Result of actively probing one Studio or Core Hub endpoint (HTTP HEAD/GET or WebSocket handshake).
 */
export interface EndpointProbeResult {
  readonly target: "studio" | "core_hub";
  readonly url: string;
  readonly status: "reachable" | "unreachable" | "tls_error" | "origin_rejected" | "timeout" | "skipped";
  readonly latencyMs: number | null;
  readonly detail: string;
}

/**
 * Aggregate diagnostics report combining URL/TLS/security checks, discovery candidates,
 * optional active reachability probes, and honest A0-07 hardware verification state.
 */
export interface HeadsetDiagnosticsReport {
  readonly timestampIso: string;
  readonly mode: HeadsetTransportMode;
  readonly studioOrigin: string | null;
  readonly coreHubUrl: string | null;
  readonly hostClass: HostAddressClass;
  readonly secureContextOk: boolean;
  readonly mixedContentSafe: boolean;
  readonly webXrAvailable: boolean;
  readonly headsetBrowserLabel: string | null;
  readonly overallStatus: "ready" | "degraded" | "blocked";
  /**
   * Honest hardware status per XR-01c DoD & `docs/decisions/headset.md` (A0-07):
   * `"unverified"` (`[확인 필요]`) until verified on an actual physical headset.
   */
  readonly hardwareVerification: "unverified" | "verified";
  readonly hardwareVerificationLabel: string;
  readonly items: readonly HeadsetDiagnosticItem[];
  readonly probes: readonly EndpointProbeResult[];
  readonly candidates: readonly DiscoveryCandidate[];
}

/** Live connection phase tracked by `HeadsetConnectionController` and displayed in `HeadsetConnectionPanel`. */
export type HeadsetConnectionPhase =
  | "idle"
  | "diagnosing"
  | "connecting"
  | "connected"
  | "degraded"
  | "blocked"
  | "error";

export interface HeadsetConnectionState {
  readonly phase: HeadsetConnectionPhase;
  readonly mode: HeadsetTransportMode;
  readonly config: HeadsetPairingConfig;
  readonly bundle: HeadsetPairingBundle;
  readonly report: HeadsetDiagnosticsReport | null;
  readonly coreHubConnected: boolean;
  readonly coreHubProtocolVersion: number | null;
  readonly lastProbeError: string | null;
  readonly copyFeedback: string | null;
}

/** Minimal fetch interface for deterministic probe injection (no real network in Vitest). */
export interface HeadsetFetchLike {
  (
    input: string,
    init?: {
      readonly method?: string;
      readonly mode?: "cors" | "no-cors" | "same-origin";
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly ok: boolean; readonly status: number }>;
}

/** Minimal WebSocket probe interface for deterministic Core Hub handshake tests. */
export interface HeadsetProbeSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: (ev?: { readonly code?: number; readonly reason?: string }) => void): void;
  addEventListener(type: "error", listener: (ev?: unknown) => void): void;
}
