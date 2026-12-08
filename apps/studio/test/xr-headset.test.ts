import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOCUMENT_PROTOCOL_VERSION } from "../src/viewport/documentSync.ts";
import {
  buildDiscoveryCandidates,
  buildHeadsetPairingBundle,
  classifyHostAddress,
  deriveDefaultCoreHubUrl,
  detectHeadsetBrowserLabel,
  formatPairingCode,
  HARDWARE_VERIFICATION_UNVERIFIED_LABEL,
  HeadsetConnectionController,
  HeadsetConnectionPanel,
  inferTransportMode,
  isLoopbackHost,
  isMixedContentSafe,
  isPrivateLanIpv4,
  isWebXrSecureOrigin,
  parseHeadsetPairingUrl,
  probeCoreHubEndpoint,
  probeStudioEndpoint,
  runHeadsetDiagnostics,
  validatePairingConfig,
  type HeadsetFetchLike,
  type HeadsetProbeSocketLike,
} from "../src/xr/headset/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

class MockProbeSocket implements HeadsetProbeSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, ((ev?: unknown) => void)[]>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { readonly data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (ev?: { readonly code?: number; readonly reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (ev?: unknown) => void): void;
  addEventListener(
    type: string,
    listener:
      | (() => void)
      | ((ev: { readonly data: unknown }) => void)
      | ((ev?: { readonly code?: number; readonly reason?: string }) => void)
      | ((ev?: unknown) => void),
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (ev?: unknown) => void);
    this.listeners.set(type, list);
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const fn of this.listeners.get("open") ?? []) fn();
  }

  emitMessage(payload: unknown): void {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const fn of this.listeners.get("message") ?? []) fn({ data });
  }

  emitError(err?: unknown): void {
    for (const fn of this.listeners.get("error") ?? []) fn(err);
  }

  emitClose(code = 1006, reason = ""): void {
    this.readyState = 3;
    for (const fn of this.listeners.get("close") ?? []) fn({ code, reason });
  }
}

describe("XR-01c host classification, TLS & Secure Context checks", () => {
  it("classifies loopback, private LAN IPv4, mDNS, tunnel domains, and public hosts", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("192.168.1.42")).toBe(false);

    expect(isPrivateLanIpv4("192.168.1.42")).toBe(true);
    expect(isPrivateLanIpv4("10.0.0.5")).toBe(true);
    expect(isPrivateLanIpv4("172.16.4.9")).toBe(true);
    expect(isPrivateLanIpv4("100.80.12.3")).toBe(true);
    expect(isPrivateLanIpv4("8.8.8.8")).toBe(false);
    expect(isPrivateLanIpv4("999.1.1.1")).toBe(false);

    expect(classifyHostAddress("127.0.0.1")).toBe("loopback");
    expect(classifyHostAddress("192.168.0.22")).toBe("private-lan-ipv4");
    expect(classifyHostAddress("founder-mac.local")).toBe("mdns-local");
    expect(classifyHostAddress("kinetra.tail42.ts.net")).toBe("tunnel-domain");
    expect(classifyHostAddress("abc.trycloudflare.com")).toBe("tunnel-domain");
    expect(classifyHostAddress("studio.example.com")).toBe("public-hostname");
    expect(classifyHostAddress("")).toBe("invalid");
  });

  it("enforces W3C Secure Context rules for WebXR and mixed-content safety for Core Hub", () => {
    expect(isWebXrSecureOrigin("https://192.168.0.10:5173")).toBe(true);
    expect(isWebXrSecureOrigin("https://kinetra.tail.ts.net")).toBe(true);
    expect(isWebXrSecureOrigin("http://localhost:5173")).toBe(true);
    expect(isWebXrSecureOrigin("http://127.0.0.1:5173")).toBe(true);
    expect(isWebXrSecureOrigin("http://192.168.0.10:5173")).toBe(false);
    expect(isWebXrSecureOrigin("not-a-url")).toBe(false);

    expect(isMixedContentSafe("https://192.168.0.10:5173", "wss://192.168.0.10:8799")).toBe(true);
    expect(isMixedContentSafe("https://192.168.0.10:5173", "ws://192.168.0.10:8799")).toBe(false);
    expect(isMixedContentSafe("https://192.168.0.10:5173", "ws://127.0.0.1:8799")).toBe(false);
    expect(isMixedContentSafe("http://localhost:5173", "ws://127.0.0.1:8799")).toBe(true);
    expect(isMixedContentSafe("https://localhost:5173", "ws://127.0.0.1:8799")).toBe(true);
  });

  it("flags HTTP LAN insecure context, ws:// mixed content, and remote 127.0.0.1 Core Hub trap", () => {
    const items = validatePairingConfig({
      mode: "lan-https",
      studioBaseUrl: "http://192.168.1.50:5173",
      coreHubUrl: "ws://127.0.0.1:8799",
      projectId: "desk",
    });

    const byCode = new Map(items.map((i) => [i.code, i]));
    expect(byCode.get("studio_secure_context")?.severity).toBe("fail");
    expect(byCode.get("core_remote_loopback_trap")?.severity).toBe("fail");

    const httpsMixed = validatePairingConfig({
      mode: "lan-https",
      studioBaseUrl: "https://192.168.1.50:5173",
      coreHubUrl: "ws://192.168.1.50:8799",
      projectId: "desk",
    });
    expect(httpsMixed.find((i) => i.code === "core_wss_mixed_content")?.severity).toBe("fail");
  });

  it("blocks loopback Studio URL when operator selects LAN or Tunnel mode", () => {
    const items = validatePairingConfig({
      mode: "lan-https",
      studioBaseUrl: "https://127.0.0.1:5173",
      coreHubUrl: "wss://127.0.0.1:8799",
      projectId: "studio",
    });
    expect(
      items.find((i) => i.code === "studio_loopback_unreachable_from_headset")?.severity,
    ).toBe("fail");
  });

  it("detects headset browser families from User-Agent strings", () => {
    expect(detectHeadsetBrowserLabel("Mozilla/5.0 (X11; Linux x86_64) Quest 3 OculusBrowser")).toBe(
      "Meta Quest 3 (Quest Browser)",
    );
    expect(detectHeadsetBrowserLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X) VisionOS")).toBe(
      "Apple Vision Pro (Safari)",
    );
    expect(detectHeadsetBrowserLabel("Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0")).toBeNull();
  });
});

describe("XR-01c pairing URL generation & round-trip parsing", () => {
  it("builds a LAN HTTPS pairing bundle with exact Core Hub --allowed-origin flag and parses it back", () => {
    const bundle = buildHeadsetPairingBundle({
      mode: "lan-https",
      studioBaseUrl: "https://192.168.1.42:5173",
      coreHubUrl: "wss://192.168.1.42:8799",
      projectId: "rover-1",
    });

    expect(bundle.ready).toBe(true);
    expect(bundle.requiredAllowedOrigin).toBe("https://192.168.1.42:5173");
    expect(bundle.coreHubOriginFlag).toBe("--allowed-origin https://192.168.1.42:5173");
    expect(bundle.requiresCoreRemoteBind).toBe(true);
    expect(bundle.requiresCoreTls).toBe(true);
    expect(bundle.pairingCode).toMatch(/^KNT-\d{4}$/);
    expect(bundle.diagnostics.find((d) => d.code === "tls_certificate_trust")?.severity).toBe("warn");

    const parsed = parseHeadsetPairingUrl(bundle.pairingUrl);
    expect(parsed.valid).toBe(true);
    expect(parsed.studioOrigin).toBe("https://192.168.1.42:5173");
    expect(parsed.coreHubUrl).toBe("wss://192.168.1.42:8799");
    expect(parsed.projectId).toBe("rover-1");
    expect(parsed.transportHint).toBe("lan-https");
    expect(parsed.pairingCode).toBe(bundle.pairingCode);
  });

  it("builds a tunnel HTTPS pairing bundle without self-signed CA warning", () => {
    const bundle = buildHeadsetPairingBundle({
      mode: "tunnel-https",
      studioBaseUrl: "https://kinetra.tail42.ts.net",
      coreHubUrl: "wss://kinetra.tail42.ts.net/ws",
      projectId: "desk",
    });

    expect(bundle.ready).toBe(true);
    expect(bundle.diagnostics.find((d) => d.code === "tls_certificate_trust")?.severity).toBe("pass");
    expect(bundle.coreHubOriginFlag).toBe("--allowed-origin https://kinetra.tail42.ts.net");
  });

  it("rejects malformed ws/project/transport query parameters during URL parsing", () => {
    const parsed = parseHeadsetPairingUrl(
      "https://192.168.1.42:5173/?ws=http://not-ws&project=bad/id&transport=bluetooth",
    );
    expect(parsed.valid).toBe(false);
    expect(parsed.errors).toHaveLength(3);
    expect(parsed.coreHubUrl).toBeNull();
    expect(parsed.projectId).toBeNull();
    expect(parsed.transportHint).toBeNull();
  });

  it("derives default Core Hub URLs and infers transport mode accurately", () => {
    expect(deriveDefaultCoreHubUrl("https://192.168.1.42:5173")).toBe("wss://192.168.1.42:8799");
    expect(deriveDefaultCoreHubUrl("https://studio.tail.ts.net")).toBe("wss://studio.tail.ts.net/ws");
    expect(deriveDefaultCoreHubUrl("http://127.0.0.1:5173")).toBe("ws://127.0.0.1:8799");

    expect(inferTransportMode("https://studio.tail.ts.net")).toBe("tunnel-https");
    expect(inferTransportMode("https://192.168.0.10:5173")).toBe("lan-https");
    expect(inferTransportMode("http://localhost:5173/?transport=adb-reverse")).toBe("adb-reverse");
    expect(formatPairingCode("same-seed")).toBe(formatPairingCode("same-seed"));
  });
});

describe("XR-01c LAN/tunnel discovery & endpoint reachability probes", () => {
  it("builds deduplicated tunnel, LAN HTTPS, current page, and USB adb reverse candidates", () => {
    const candidates = buildDiscoveryCandidates({
      tunnelHosts: ["kinetra.tail42.ts.net", "https://kinetra.tail42.ts.net"],
      lanHosts: ["192.168.0.25", "founder-mac.local"],
      currentPageUrl: "https://192.168.0.25:5173/?project=desk",
      includeAdbReverse: true,
    });

    expect(candidates.map((c) => c.mode)).toEqual([
      "tunnel-https",
      "lan-https",
      "lan-https",
      "adb-reverse",
    ]);
    expect(candidates[0]?.studioUrl).toBe("https://kinetra.tail42.ts.net");
    expect(candidates[0]?.coreHubUrl).toBe("wss://kinetra.tail42.ts.net/ws");
    expect(candidates[0]?.selfSignedTls).toBe(false);
    expect(candidates[1]?.studioUrl).toBe("https://192.168.0.25:5173");
    expect(candidates[1]?.coreHubUrl).toBe("wss://192.168.0.25:8799");
    expect(candidates[1]?.selfSignedTls).toBe(true);
    expect(candidates[3]?.studioUrl).toBe("http://localhost:5173");
    expect(candidates[3]?.coreHubUrl).toBe("ws://127.0.0.1:8799");
  });

  it("probes Studio reachability and distinguishes reachable vs TLS errors vs timeouts", async () => {
    const okFetch: HeadsetFetchLike = async () => ({ ok: true, status: 200 });
    const okResult = await probeStudioEndpoint("https://192.168.0.25:5173", { fetchImpl: okFetch });
    expect(okResult.status).toBe("reachable");
    expect(okResult.latencyMs).not.toBeNull();

    const tlsFetch: HeadsetFetchLike = async () => {
      throw new Error("ERR_CERT_AUTHORITY_INVALID: self-signed certificate");
    };
    const tlsResult = await probeStudioEndpoint("https://192.168.0.25:5173", { fetchImpl: tlsFetch });
    expect(tlsResult.status).toBe("tls_error");

    const abortFetch: HeadsetFetchLike = async () => {
      throw new Error("The operation was aborted (timeout)");
    };
    const timeoutResult = await probeStudioEndpoint("https://192.168.0.25:5173", {
      fetchImpl: abortFetch,
    });
    expect(timeoutResult.status).toBe("timeout");
  });

  it("performs Core Hub protocol v1 hello handshake and detects 403 origin rejection", async () => {
    let createdSocket: MockProbeSocket | null = null;
    const probePromise = probeCoreHubEndpoint("wss://kinetra.tail42.ts.net/ws", {
      createSocket: () => {
        createdSocket = new MockProbeSocket();
        return createdSocket;
      },
    });

    expect(createdSocket).not.toBeNull();
    createdSocket!.emitOpen();
    expect(createdSocket!.sent).toHaveLength(1);
    expect(JSON.parse(createdSocket!.sent[0]!)).toEqual({
      type: "hello",
      protocol: DOCUMENT_PROTOCOL_VERSION,
    });

    createdSocket!.emitMessage({ type: "hello", protocol: DOCUMENT_PROTOCOL_VERSION });
    const { result, protocolVersion } = await probePromise;
    expect(result.status).toBe("reachable");
    expect(protocolVersion).toBe(DOCUMENT_PROTOCOL_VERSION);

    let rejectedSocket: MockProbeSocket | null = null;
    const rejectedPromise = probeCoreHubEndpoint("wss://192.168.0.25:8799", {
      createSocket: () => {
        rejectedSocket = new MockProbeSocket();
        return rejectedSocket;
      },
    });
    rejectedSocket!.emitError(new Error("Unexpected server response: 403 Forbidden (Origin)"));
    const rejected = await rejectedPromise;
    expect(rejected.result.status).toBe("origin_rejected");
    expect(rejected.protocolVersion).toBeNull();
  });

  it("runs full diagnostics with honest [확인 필요] A0-07 hardware verification state", async () => {
    const okFetch: HeadsetFetchLike = async () => ({ ok: true, status: 200 });
    const { report, coreHubProtocolVersion } = await runHeadsetDiagnostics({
      config: {
        mode: "tunnel-https",
        studioBaseUrl: "https://kinetra.tail42.ts.net",
        coreHubUrl: "wss://kinetra.tail42.ts.net/ws",
        projectId: "studio",
      },
      environment: {
        pageUrl: "https://kinetra.tail42.ts.net/?project=studio",
        isSecureContext: true,
        hasNavigatorXr: true,
        userAgent: "Mozilla/5.0 Quest 3 OculusBrowser",
      },
      probeEndpoints: true,
      fetchImpl: okFetch,
      createSocket: () => {
        const sock = new MockProbeSocket();
        queueMicrotask(() => {
          sock.emitOpen();
          sock.emitMessage({ type: "hello", protocol: DOCUMENT_PROTOCOL_VERSION });
        });
        return sock;
      },
    });

    expect(coreHubProtocolVersion).toBe(DOCUMENT_PROTOCOL_VERSION);
    expect(report.secureContextOk).toBe(true);
    expect(report.mixedContentSafe).toBe(true);
    expect(report.webXrAvailable).toBe(true);
    expect(report.headsetBrowserLabel).toBe("Meta Quest 3 (Quest Browser)");
    expect(report.hardwareVerification).toBe("unverified");
    expect(report.hardwareVerificationLabel).toBe(HARDWARE_VERIFICATION_UNVERIFIED_LABEL);
    expect(report.overallStatus).toBe("degraded");
    expect(report.probes.map((p) => p.status)).toEqual(["reachable", "reachable"]);
  });
});

describe("XR-01c HeadsetConnectionPanel React UI & Controller", () => {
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

  it("switches candidates, copies pairing URL/origin flag, and runs live connection diagnostics", async () => {
    const copied: string[] = [];
    const controller = new HeadsetConnectionController({
      lanHosts: ["192.168.1.42"],
      tunnelHosts: ["kinetra.tail42.ts.net"],
      environment: {
        pageUrl: "https://kinetra.tail42.ts.net/",
        isSecureContext: true,
        hasNavigatorXr: true,
        userAgent: "Quest 3",
      },
      fetchImpl: async () => ({ ok: true, status: 200 }),
      createSocket: () => {
        const sock = new MockProbeSocket();
        queueMicrotask(() => {
          sock.emitOpen();
          sock.emitMessage({ type: "hello", protocol: DOCUMENT_PROTOCOL_VERSION });
        });
        return sock;
      },
    });

    await act(async () => {
      root.render(
        createElement(HeadsetConnectionPanel, {
          controller,
          onCopyText: (text: string) => {
            copied.push(text);
          },
        }),
      );
    });

    const panel = container.querySelector('[data-testid="xr-headset-panel"]');
    expect(panel).not.toBeNull();
    expect(
      container.querySelector('[data-testid="xr-headset-hardware-notice"]')?.textContent,
    ).toContain("[확인 필요]");

    const tunnelBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="xr-headset-candidate-tunnel:kinetra.tail42.ts.net"]',
    );
    expect(tunnelBtn).not.toBeNull();

    await act(async () => {
      tunnelBtn!.click();
    });

    const pairingUrlEl = container.querySelector('[data-testid="xr-headset-pairing-url"]');
    expect(pairingUrlEl?.textContent).toContain("https://kinetra.tail42.ts.net/");
    expect(pairingUrlEl?.textContent).toContain("ws=wss%3A%2F%2Fkinetra.tail42.ts.net%2Fws");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="xr-headset-copy-url"]')?.click();
      await Promise.resolve();
    });
    expect(copied[0]).toContain("https://kinetra.tail42.ts.net/");
    expect(container.querySelector('[data-testid="xr-headset-copy-feedback"]')?.textContent).toContain(
      "복사됨",
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="xr-headset-diagnose-btn"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(panel?.getAttribute("data-headset-phase")).toBe("connected");
    expect(panel?.getAttribute("data-core-connected")).toBe("true");
    expect(
      container.querySelector('[data-testid="xr-headset-probe-core_hub"]')?.getAttribute(
        "data-probe-status",
      ),
    ).toBe("reachable");
  });

  it("shows blocked status when Studio is plain HTTP LAN and Core Hub is unreachable", async () => {
    const controller = new HeadsetConnectionController({
      initialConfig: {
        mode: "lan-https",
        studioBaseUrl: "http://192.168.1.42:5173",
        coreHubUrl: "ws://192.168.1.42:8799",
        projectId: "desk",
      },
      environment: {
        pageUrl: "http://192.168.1.42:5173/",
        isSecureContext: false,
        hasNavigatorXr: false,
        userAgent: "Quest 3",
      },
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
      createSocket: () => {
        const sock = new MockProbeSocket();
        queueMicrotask(() => {
          sock.emitError(new Error("ECONNREFUSED"));
        });
        return sock;
      },
    });

    await act(async () => {
      root.render(createElement(HeadsetConnectionPanel, { controller }));
    });

    const panel = container.querySelector('[data-testid="xr-headset-panel"]');
    expect(panel?.getAttribute("data-headset-phase")).toBe("blocked");
    expect(panel?.getAttribute("data-headset-ready")).toBe("false");

    await act(async () => {
      await controller.runDiagnostics({ probeEndpoints: true });
    });

    expect(panel?.getAttribute("data-headset-phase")).toBe("blocked");
    expect(
      container
        .querySelector('[data-testid="xr-headset-diag-studio_secure_context"]')
        ?.getAttribute("data-diag-severity"),
    ).toBe("fail");
  });
});
