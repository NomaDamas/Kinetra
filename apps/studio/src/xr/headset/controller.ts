import type {
  DiscoveryCandidate,
  HeadsetConnectionPhase,
  HeadsetConnectionState,
  HeadsetEnvironmentSnapshot,
  HeadsetFetchLike,
  HeadsetPairingConfig,
  HeadsetProbeSocketLike,
  HeadsetTransportMode,
} from "./contract.ts";
import { buildDiscoveryCandidates, runHeadsetDiagnostics } from "./discovery.ts";
import {
  buildHeadsetPairingBundle,
  DEFAULT_CORE_HUB_PORT,
  DEFAULT_PROJECT_ID,
  DEFAULT_STUDIO_PORT,
} from "./pairing.ts";

/**
 * Stateful Headset Connection & Diagnostics Controller (`XR-01c`, Issue #206).
 *
 * Bridges pairing URL generation, LAN/tunnel discovery candidate selection, active Studio +
 * Core Hub reachability probes, and reactive UI subscription for `HeadsetConnectionPanel`.
 */

export interface HeadsetConnectionControllerOptions {
  readonly initialConfig?: Partial<HeadsetPairingConfig>;
  readonly lanHosts?: readonly string[];
  readonly tunnelHosts?: readonly string[];
  readonly environment?: Partial<HeadsetEnvironmentSnapshot>;
  readonly fetchImpl?: HeadsetFetchLike | null;
  readonly createSocket?: ((url: string) => HeadsetProbeSocketLike) | null;
  readonly probeTimeoutMs?: number;
  readonly hardwareVerified?: boolean;
  readonly onStateChange?: (state: HeadsetConnectionState) => void;
}

function createDefaultConfig(partial?: Partial<HeadsetPairingConfig>): HeadsetPairingConfig {
  const mode: HeadsetTransportMode = partial?.mode ?? "lan-https";
  return {
    mode,
    studioBaseUrl: partial?.studioBaseUrl ?? `https://192.168.0.10:${DEFAULT_STUDIO_PORT}`,
    coreHubUrl: partial?.coreHubUrl ?? `wss://192.168.0.10:${DEFAULT_CORE_HUB_PORT}`,
    projectId: partial?.projectId ?? DEFAULT_PROJECT_ID,
    pairingCode: partial?.pairingCode,
    selfSignedTls: partial?.selfSignedTls,
    tunnelProvider: partial?.tunnelProvider,
  };
}

export class HeadsetConnectionController {
  private state: HeadsetConnectionState;
  private readonly listeners = new Set<(state: HeadsetConnectionState) => void>();
  private readonly environment?: Partial<HeadsetEnvironmentSnapshot>;
  private readonly fetchImpl?: HeadsetFetchLike | null;
  private readonly createSocket?: ((url: string) => HeadsetProbeSocketLike) | null;
  private readonly probeTimeoutMs?: number;
  private readonly hardwareVerified: boolean;
  private candidates: readonly DiscoveryCandidate[];
  private runSeq = 0;

  constructor(options: HeadsetConnectionControllerOptions = {}) {
    this.environment = options.environment;
    this.fetchImpl = options.fetchImpl;
    this.createSocket = options.createSocket;
    this.probeTimeoutMs = options.probeTimeoutMs;
    this.hardwareVerified = options.hardwareVerified === true;

    const config = createDefaultConfig(options.initialConfig);
    this.candidates = buildDiscoveryCandidates({
      lanHosts: options.lanHosts,
      tunnelHosts: options.tunnelHosts,
      currentPageUrl: options.environment?.pageUrl,
      includeAdbReverse: true,
    });

    const bundle = buildHeadsetPairingBundle(config);
    this.state = {
      phase: bundle.ready ? "idle" : "blocked",
      mode: config.mode,
      config,
      bundle,
      report: null,
      coreHubConnected: false,
      coreHubProtocolVersion: null,
      lastProbeError: null,
      copyFeedback: null,
    };

    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }
  }

  get currentState(): HeadsetConnectionState {
    return this.state;
  }

  get discoveryCandidates(): readonly DiscoveryCandidate[] {
    return this.candidates;
  }

  subscribe(listener: (state: HeadsetConnectionState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(next: HeadsetConnectionState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  /** Update one or more pairing fields and immediately recompute the pairing bundle & validation. */
  updateConfig(patch: Partial<HeadsetPairingConfig>): HeadsetConnectionState {
    const nextConfig: HeadsetPairingConfig = {
      ...this.state.config,
      ...patch,
    };
    const bundle = buildHeadsetPairingBundle(nextConfig);
    const phase: HeadsetConnectionPhase = bundle.ready ? "idle" : "blocked";
    this.emit({
      ...this.state,
      phase,
      mode: nextConfig.mode,
      config: nextConfig,
      bundle,
      coreHubConnected: false,
      coreHubProtocolVersion: null,
      lastProbeError: null,
      copyFeedback: null,
    });
    return this.state;
  }

  /** Apply one discovered LAN / tunnel / adb-reverse candidate directly to the pairing config. */
  selectCandidate(candidateId: string): HeadsetConnectionState {
    const match = this.candidates.find((c) => c.id === candidateId);
    if (!match) return this.state;
    return this.updateConfig({
      mode: match.mode,
      studioBaseUrl: match.studioUrl,
      coreHubUrl: match.coreHubUrl,
      selfSignedTls: match.selfSignedTls,
    });
  }

  /** Refresh discovery candidates (e.g., after the operator adds a LAN IP or tunnel hostname). */
  setDiscoveryHosts(params: {
    readonly lanHosts?: readonly string[];
    readonly tunnelHosts?: readonly string[];
  }): readonly DiscoveryCandidate[] {
    this.candidates = buildDiscoveryCandidates({
      lanHosts: params.lanHosts,
      tunnelHosts: params.tunnelHosts,
      currentPageUrl: this.environment?.pageUrl,
      includeAdbReverse: true,
    });
    this.emit({ ...this.state });
    return this.candidates;
  }

  /** Record clipboard copy feedback for UI status messaging. */
  setCopyFeedback(message: string | null): void {
    this.emit({ ...this.state, copyFeedback: message });
  }

  /**
   * Run static checks and (optionally) live Studio + Core Hub reachability probes.
   * Updates `phase` to `connected`, `degraded`, `blocked`, or `error`.
   */
  async runDiagnostics(options?: { readonly probeEndpoints?: boolean }): Promise<HeadsetConnectionState> {
    const seq = ++this.runSeq;
    const probeEndpoints = options?.probeEndpoints ?? true;

    this.emit({
      ...this.state,
      phase: probeEndpoints ? "connecting" : "diagnosing",
      lastProbeError: null,
    });

    try {
      const { report, coreHubProtocolVersion } = await runHeadsetDiagnostics({
        config: this.state.config,
        environment: this.environment,
        candidates: this.candidates,
        probeEndpoints,
        probeTimeoutMs: this.probeTimeoutMs,
        fetchImpl: this.fetchImpl,
        createSocket: this.createSocket,
        hardwareVerified: this.hardwareVerified,
      });

      // Ignore stale concurrent probe completions.
      if (seq !== this.runSeq) return this.state;

      const coreProbe = report.probes.find((p) => p.target === "core_hub");
      const coreHubConnected = coreProbe?.status === "reachable";
      const failedProbe = report.probes.find(
        (p) =>
          p.status === "unreachable" ||
          p.status === "tls_error" ||
          p.status === "origin_rejected" ||
          p.status === "timeout",
      );

      const phase: HeadsetConnectionPhase =
        report.overallStatus === "blocked"
          ? "blocked"
          : coreHubConnected
            ? "connected"
            : report.overallStatus === "degraded"
              ? "degraded"
              : "idle";

      this.emit({
        ...this.state,
        phase,
        report,
        coreHubConnected,
        coreHubProtocolVersion,
        lastProbeError: failedProbe?.detail ?? null,
      });
      return this.state;
    } catch (err) {
      if (seq !== this.runSeq) return this.state;
      const detail = err instanceof Error ? err.message : String(err);
      this.emit({
        ...this.state,
        phase: "error",
        coreHubConnected: false,
        coreHubProtocolVersion: null,
        lastProbeError: detail,
      });
      return this.state;
    }
  }
}
