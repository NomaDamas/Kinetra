import { DOCUMENT_PROTOCOL_VERSION, createHelloMessage } from "../../viewport/documentSync.ts";
import type {
  DiscoveryCandidate,
  EndpointProbeResult,
  HeadsetDiagnosticItem,
  HeadsetDiagnosticsReport,
  HeadsetEnvironmentSnapshot,
  HeadsetFetchLike,
  HeadsetPairingConfig,
  HeadsetProbeSocketLike,
  HeadsetTransportMode,
} from "./contract.ts";
import {
  classifyHostAddress,
  DEFAULT_CORE_HUB_PORT,
  DEFAULT_STUDIO_PORT,
  deriveDefaultCoreHubUrl,
  detectHeadsetBrowserLabel,
  inferTransportMode,
  isMixedContentSafe,
  isWebXrSecureOrigin,
  parseHeadsetPairingUrl,
  tryParseUrl,
  validatePairingConfig,
} from "./pairing.ts";

/**
 * LAN / Tunnel Discovery & Live Reachability Diagnostics (`XR-01c`, Issue #206).
 *
 * Responsibilities:
 * 1. Build structured LAN HTTPS, HTTPS Tunnel (Tailscale Serve / Cloudflare Tunnel), and USB
 *    `adb reverse` candidate endpoints from operator-known LAN addresses or current page context.
 * 2. Actively probe Studio HTTP(S) reachability and Core Hub WebSocket (`hello` protocol handshake)
 *    with injectable `fetch` / `createSocket` primitives for deterministic Vitest testing.
 * 3. Produce a single `HeadsetDiagnosticsReport` combining static URL/TLS/Secure-Context checks,
 *    runtime `navigator.xr` + `isSecureContext` checks, active probes, and honest A0-07 hardware
 *    verification status (`[확인 필요]` until verified on an actual headset).
 */

export const HARDWARE_VERIFICATION_UNVERIFIED_LABEL =
  "[확인 필요] A0-07 실기 헤드셋 미확보 — 절차·진단은 데스크톱/에뮬레이터 기준이며 실기 접속 검증이 필요합니다" as const;

export const HARDWARE_VERIFICATION_VERIFIED_LABEL =
  "실기 헤드셋 접속 검증 완료" as const;

export const DEFAULT_PROBE_TIMEOUT_MS = 3500;

export interface BuildDiscoveryCandidatesOptions {
  /** LAN IPv4 addresses or mDNS `.local` hostnames of the founder's PC (e.g. `192.168.0.15`, `dev-mac.local`). */
  readonly lanHosts?: readonly string[];
  /** HTTPS tunnel hostnames or full URLs (e.g. `kinetra.tailnet.ts.net` or `https://foo.trycloudflare.com`). */
  readonly tunnelHosts?: readonly string[];
  /** Optional current browser URL to include if it is already LAN/tunnel/loopback. */
  readonly currentPageUrl?: string;
  readonly studioPort?: number;
  readonly coreHubPort?: number;
  /** Include USB `adb reverse` loopback candidate for tethered Quest / Android XR devices. */
  readonly includeAdbReverse?: boolean;
}

export interface RunDiagnosticsOptions {
  readonly config: HeadsetPairingConfig;
  readonly environment?: Partial<HeadsetEnvironmentSnapshot>;
  readonly candidates?: readonly DiscoveryCandidate[];
  readonly probeEndpoints?: boolean;
  readonly probeTimeoutMs?: number;
  readonly fetchImpl?: HeadsetFetchLike | null;
  readonly createSocket?: ((url: string) => HeadsetProbeSocketLike) | null;
  readonly hardwareVerified?: boolean;
  readonly now?: () => Date;
}

function normalizeHostInput(raw: string): { readonly hostname: string; readonly port: number | null; readonly protocol: string | null } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = tryParseUrl(trimmed);
    if (!parsed) return null;
    return {
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : null,
      protocol: parsed.protocol,
    };
  }
  const parsed = tryParseUrl(`https://${trimmed}`);
  if (!parsed) return null;
  return {
    hostname: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : null,
    protocol: null,
  };
}

/**
 * Generate deduplicated LAN HTTPS, HTTPS Tunnel, and USB `adb reverse` candidate endpoints
 * for operator selection and diagnostics.
 */
export function buildDiscoveryCandidates(options: BuildDiscoveryCandidatesOptions): readonly DiscoveryCandidate[] {
  const studioPort = options.studioPort ?? DEFAULT_STUDIO_PORT;
  const coreHubPort = options.coreHubPort ?? DEFAULT_CORE_HUB_PORT;
  const seen = new Set<string>();
  const candidates: DiscoveryCandidate[] = [];

  const pushCandidate = (candidate: DiscoveryCandidate): void => {
    const key = `${candidate.studioUrl}|${candidate.coreHubUrl}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  // 1. Tunnel candidates first (public TLS, zero headset CA setup).
  for (const rawTunnel of options.tunnelHosts ?? []) {
    const normalized = normalizeHostInput(rawTunnel);
    if (!normalized) continue;
    const hostClass = classifyHostAddress(normalized.hostname);
    if (hostClass === "invalid" || hostClass === "loopback") continue;
    const studioOrigin = normalized.port
      ? `https://${normalized.hostname}:${normalized.port}`
      : `https://${normalized.hostname}`;
    const coreHubUrl = `wss://${normalized.hostname}/ws`;
    pushCandidate({
      id: `tunnel:${normalized.hostname}`,
      label: `HTTPS 터널 (${normalized.hostname})`,
      mode: "tunnel-https",
      studioUrl: studioOrigin,
      coreHubUrl,
      hostClass,
      selfSignedTls: false,
      notes: "공인 TLS 인증서를 터널이 자동 종료하므로 헤드셋에 별도 CA 설치가 필요 없습니다.",
    });
  }

  // 2. LAN HTTPS candidates (low latency on local Wi-Fi; requires mkcert CA trust on headset).
  for (const rawLan of options.lanHosts ?? []) {
    const normalized = normalizeHostInput(rawLan);
    if (!normalized) continue;
    const hostClass = classifyHostAddress(normalized.hostname);
    if (hostClass === "invalid" || hostClass === "loopback") continue;
    const port = normalized.port ?? studioPort;
    const studioOrigin = `https://${normalized.hostname}:${port}`;
    const coreHubUrl = `wss://${normalized.hostname}:${coreHubPort}`;
    pushCandidate({
      id: `lan:${normalized.hostname}:${port}`,
      label: `LAN HTTPS (${normalized.hostname}:${port})`,
      mode: "lan-https",
      studioUrl: studioOrigin,
      coreHubUrl,
      hostClass,
      selfSignedTls: true,
      notes: "동일 Wi-Fi에서 최저 지연. mkcert 인증서 신뢰 설정과 Core Hub allow_remote=True + ssl 필요.",
    });
  }

  // 3. Current page candidate if operator already opened Studio on a LAN/tunnel host.
  if (options.currentPageUrl) {
    const parsedPage = tryParseUrl(options.currentPageUrl);
    if (parsedPage && (parsedPage.protocol === "https:" || parsedPage.protocol === "http:")) {
      const hostClass = classifyHostAddress(parsedPage.hostname);
      const parsedPairing = parseHeadsetPairingUrl(parsedPage.href);
      const coreHubUrl =
        parsedPairing.coreHubUrl ?? deriveDefaultCoreHubUrl(parsedPage.href, coreHubPort);
      if (coreHubUrl && hostClass !== "invalid") {
        const mode: HeadsetTransportMode = inferTransportMode(parsedPage.href);
        pushCandidate({
          id: `current:${parsedPage.origin}`,
          label: `현재 페이지 (${parsedPage.host})`,
          mode,
          studioUrl: parsedPage.origin,
          coreHubUrl,
          hostClass,
          selfSignedTls: hostClass === "private-lan-ipv4" || hostClass === "mdns-local",
          notes: "현재 열린 브라우저 오리진에서 추론한 경로입니다.",
        });
      }
    }
  }

  // 4. Optional USB adb reverse candidate (tethered Quest / Android XR).
  if (options.includeAdbReverse ?? true) {
    pushCandidate({
      id: `adb-reverse:${studioPort}:${coreHubPort}`,
      label: `USB adb reverse (localhost:${studioPort})`,
      mode: "adb-reverse",
      studioUrl: `http://localhost:${studioPort}`,
      coreHubUrl: `ws://127.0.0.1:${coreHubPort}`,
      hostClass: "loopback",
      selfSignedTls: false,
      notes:
        `USB 케이블 연결 후 'adb reverse tcp:${studioPort} tcp:${studioPort}' 및 'adb reverse tcp:${coreHubPort} tcp:${coreHubPort}' 실행 시 TLS 인증서 없이 보안 컨텍스트로 접속됩니다.`,
    });
  }

  return candidates;
}

/**
 * Probe Studio HTTP(S) endpoint reachability and detect TLS handshake vs network failures.
 */
export async function probeStudioEndpoint(
  studioUrl: string,
  options?: {
    readonly fetchImpl?: HeadsetFetchLike | null;
    readonly timeoutMs?: number;
  },
): Promise<EndpointProbeResult> {
  const parsed = tryParseUrl(studioUrl);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return {
      target: "studio",
      url: studioUrl,
      status: "unreachable",
      latencyMs: null,
      detail: "유효한 http(s) Studio 주소가 아닙니다.",
    };
  }

  const fetchFn =
    options?.fetchImpl !== undefined
      ? options.fetchImpl
      : typeof globalThis.fetch === "function"
        ? (globalThis.fetch.bind(globalThis) as unknown as HeadsetFetchLike)
        : null;

  if (!fetchFn) {
    return {
      target: "studio",
      url: parsed.origin,
      status: "skipped",
      latencyMs: null,
      detail: "현재 런타임에 fetch 구현이 없어 Studio 도달성 프로브를 건너뛰었습니다.",
    };
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timedOut = false;
  const timer =
    controller !== null
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : undefined;

  const started = Date.now();
  try {
    const res = await fetchFn(parsed.origin, {
      method: "HEAD",
      mode: "no-cors",
      signal: controller?.signal,
    });
    const latencyMs = Math.max(0, Date.now() - started);
    if (res.ok || res.status === 0 || (res.status >= 200 && res.status < 500)) {
      return {
        target: "studio",
        url: parsed.origin,
        status: "reachable",
        latencyMs,
        detail: `Studio 응답 확인 (${latencyMs} ms, HTTP ${res.status || "opaque"})`,
      };
    }
    return {
      target: "studio",
      url: parsed.origin,
      status: "unreachable",
      latencyMs,
      detail: `Studio가 HTTP ${res.status} 오류를 반환했습니다.`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - started);
    const msg = err instanceof Error ? err.message : String(err);
    if (timedOut || /abort|timeout/i.test(msg)) {
      return {
        target: "studio",
        url: parsed.origin,
        status: "timeout",
        latencyMs,
        detail: `Studio 응답 시간 초과 (${timeoutMs} ms). 방화벽 또는 동일 Wi-Fi 여부를 확인하세요.`,
      };
    }
    if (/cert|tls|ssl|handshake|authority|self.?signed/i.test(msg)) {
      return {
        target: "studio",
        url: parsed.origin,
        status: "tls_error",
        latencyMs,
        detail: `TLS 인증서 신뢰 오류: ${msg}`,
      };
    }
    return {
      target: "studio",
      url: parsed.origin,
      status: "unreachable",
      latencyMs,
      detail: `Studio 접속 실패: ${msg}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe Core Hub WebSocket endpoint by performing the protocol v1 `hello` handshake.
 * Distinguishes reachable Core Hub, TLS rejection, `allowed_origins` 403 rejection, and timeout.
 */
export async function probeCoreHubEndpoint(
  coreHubUrl: string,
  options?: {
    readonly createSocket?: ((url: string) => HeadsetProbeSocketLike) | null;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly result: EndpointProbeResult; readonly protocolVersion: number | null }> {
  const parsed = tryParseUrl(coreHubUrl);
  if (!parsed || (parsed.protocol !== "ws:" && parsed.protocol !== "wss:")) {
    return {
      result: {
        target: "core_hub",
        url: coreHubUrl,
        status: "unreachable",
        latencyMs: null,
        detail: "유효한 ws:// 또는 wss:// Core Hub 주소가 아닙니다.",
      },
      protocolVersion: null,
    };
  }

  const factory =
    options?.createSocket !== undefined
      ? options.createSocket
      : typeof globalThis.WebSocket === "function"
        ? (url: string) => new globalThis.WebSocket(url) as unknown as HeadsetProbeSocketLike
        : null;

  if (!factory) {
    return {
      result: {
        target: "core_hub",
        url: parsed.href,
        status: "skipped",
        latencyMs: null,
        detail: "WebSocket 구현이 없어 Core Hub 프로브를 건너뛰었습니다.",
      },
      protocolVersion: null,
    };
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const started = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    let socket: HeadsetProbeSocketLike;
    let opened = false;

    const finish = (
      status: EndpointProbeResult["status"],
      detail: string,
      protocolVersion: number | null = null,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close(1000, "xr-headset-probe");
      } catch {
        // Ignore close errors after failed handshake.
      }
      resolve({
        result: {
          target: "core_hub",
          url: parsed.href,
          status,
          latencyMs: Math.max(0, Date.now() - started),
          detail,
        },
        protocolVersion,
      });
    };

    const timer = setTimeout(() => {
      finish(
        "timeout",
        `Core Hub WebSocket 핸드셰이크 시간 초과 (${timeoutMs} ms). 방화벽·포트·allow_remote 설정을 확인하세요.`,
      );
    }, timeoutMs);

    try {
      socket = factory(parsed.href);
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      resolve({
        result: {
          target: "core_hub",
          url: parsed.href,
          status: /security|mixed|tls|cert/i.test(msg) ? "tls_error" : "unreachable",
          latencyMs: Math.max(0, Date.now() - started),
          detail: `WebSocket 생성 실패: ${msg}`,
        },
        protocolVersion: null,
      });
      return;
    }

    socket.addEventListener("open", () => {
      opened = true;
      try {
        socket.send(JSON.stringify(createHelloMessage()));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        finish("unreachable", `Core Hub hello 전송 실패: ${msg}`);
      }
    });

    socket.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data) as {
          readonly type?: string;
          readonly protocol?: number;
          readonly message?: string;
        };
        if (msg.type === "hello" && typeof msg.protocol === "number") {
          finish(
            "reachable",
            `Core Hub 프로토콜 v${msg.protocol} 응답 확인 (${Math.max(0, Date.now() - started)} ms)`,
            msg.protocol,
          );
        } else if (msg.type === "error") {
          finish("unreachable", `Core Hub 프로토콜 오류: ${msg.message ?? "unknown"}`);
        }
      } catch {
        // Wait for valid hello or close/timeout.
      }
    });

    socket.addEventListener("error", (ev) => {
      const msg = ev instanceof Error ? ev.message : typeof ev === "string" ? ev : "";
      if (/403|origin|forbidden/i.test(msg)) {
        finish(
          "origin_rejected",
          "Core Hub가 이 브라우저 Origin을 거부했습니다(HTTP 403). --allowed-origin에 Studio 오리진을 추가하세요.",
        );
      } else if (/tls|ssl|cert|handshake/i.test(msg)) {
        finish(
          "tls_error",
          "wss:// TLS 인증서가 헤드셋에서 신뢰되지 않았습니다. mkcert 루트 CA 설치 또는 HTTPS 터널을 사용하세요.",
        );
      } else if (!opened) {
        finish(
          "unreachable",
          `Core Hub(${parsed.href}) 연결 실패. 서버 실행 여부, TLS 인증서 신뢰, allowed_origins 설정을 확인하세요.`,
        );
      }
    });

    socket.addEventListener("close", (ev) => {
      if (settled) return;
      const code = ev?.code;
      const reason = ev?.reason ?? "";
      if (code === 1008 || /403|origin/i.test(reason)) {
        finish(
          "origin_rejected",
          `Core Hub가 연결을 거부했습니다(code ${code ?? "unknown"}): allowed_origins에 Studio 오리진을 추가하세요.`,
        );
      } else if (code === 1015) {
        finish("tls_error", "TLS 핸드셰이크 실패(code 1015). 헤드셋 인증서 신뢰를 확인하세요.");
      } else if (!opened) {
        finish(
          "unreachable",
          `Core Hub 연결이 핸드셰이크 전에 닫혔습니다(code ${code ?? "unknown"}).`,
        );
      } else {
        finish(
          "unreachable",
          `Core Hub가 hello 응답(v${DOCUMENT_PROTOCOL_VERSION}) 없이 연결을 닫았습니다(code ${code ?? "unknown"}).`,
        );
      }
    });
  });
}

function resolveEnvironmentSnapshot(
  override?: Partial<HeadsetEnvironmentSnapshot>,
  fallbackPageUrl?: string,
): HeadsetEnvironmentSnapshot {
  const g = globalThis as {
    readonly isSecureContext?: boolean;
    readonly location?: { readonly href?: string };
    readonly navigator?: {
      readonly xr?: unknown;
      readonly userAgent?: string;
    };
  };
  const pageUrl = override?.pageUrl ?? g.location?.href ?? fallbackPageUrl ?? "http://localhost:5173/";
  const inferredSecure = isWebXrSecureOrigin(pageUrl);
  return {
    pageUrl,
    isSecureContext: override?.isSecureContext ?? g.isSecureContext ?? inferredSecure,
    hasNavigatorXr: override?.hasNavigatorXr ?? Boolean(g.navigator?.xr),
    userAgent: override?.userAgent ?? g.navigator?.userAgent ?? "",
    coreHubUrl: override?.coreHubUrl ?? null,
  };
}

/**
 * Run the full XR-01c headset connection diagnostic suite and return a structured report.
 */
export async function runHeadsetDiagnostics(
  options: RunDiagnosticsOptions,
): Promise<{ readonly report: HeadsetDiagnosticsReport; readonly coreHubProtocolVersion: number | null }> {
  const env = resolveEnvironmentSnapshot(options.environment, options.config.studioBaseUrl);
  const items: HeadsetDiagnosticItem[] = [...validatePairingConfig(options.config)];
  const studioParsed = tryParseUrl(options.config.studioBaseUrl);
  const coreParsed = tryParseUrl(options.config.coreHubUrl);
  const hostClass = studioParsed ? classifyHostAddress(studioParsed.hostname) : "invalid";

  // Runtime Secure Context check (browser's actual `window.isSecureContext` may differ from config).
  if (!env.isSecureContext) {
    items.push({
      code: "studio_secure_context",
      severity: "fail",
      title: "현재 브라우저 세션이 비보안 컨텍스트",
      detail: `window.isSecureContext === false (${env.pageUrl}). 브라우저가 navigator.xr를 비활성화합니다.`,
      remediation: "HTTPS 페어링 URL로 다시 열거나 USB adb reverse(http://localhost:5173)를 사용하세요.",
    });
  }

  // WebXR API presence check
  if (env.hasNavigatorXr) {
    items.push({
      code: "webxr_api_present",
      severity: "pass",
      title: "WebXR API(navigator.xr) 감지됨",
      detail: "현재 브라우저에서 WebXR 세션을 요청할 수 있습니다.",
      remediation: null,
    });
  } else {
    items.push({
      code: "webxr_api_present",
      severity: "warn",
      title: "현재 브라우저에 navigator.xr 없음",
      detail:
        "데스크톱 일반 브라우저에서는 정상입니다. 아래 페어링 URL을 헤드셋 브라우저(Quest Browser / Safari visionOS / Chrome Android XR)에서 여세요.",
      remediation: "헤드셋 브라우저에서 페어링 URL을 열거나 개발 시 WebXR 에뮬레이터(XR-01b)를 사용하세요.",
    });
  }

  // Honest A0-07 hardware verification status (`docs/decisions/headset.md`)
  const hardwareVerified = options.hardwareVerified === true;
  if (!hardwareVerified) {
    items.push({
      code: "hardware_verification_pending",
      severity: "warn",
      title: "실기 헤드셋 검증 대기 [확인 필요]",
      detail: HARDWARE_VERIFICATION_UNVERIFIED_LABEL,
      remediation:
        "A0-07 헤드셋 확보 후 docs/process/xr-headset-setup.md 절차대로 실기 접속·세션 진입·공유 장면 동기화를 확인하세요.",
    });
  }

  // Optional active reachability probes
  const probes: EndpointProbeResult[] = [];
  let coreHubProtocolVersion: number | null = null;
  if (options.probeEndpoints) {
    const studioProbe = await probeStudioEndpoint(options.config.studioBaseUrl, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.probeTimeoutMs,
    });
    probes.push(studioProbe);

    const coreProbe = await probeCoreHubEndpoint(options.config.coreHubUrl, {
      createSocket: options.createSocket,
      timeoutMs: options.probeTimeoutMs,
    });
    probes.push(coreProbe.result);
    coreHubProtocolVersion = coreProbe.protocolVersion;

    if (studioProbe.status === "tls_error" || coreProbe.result.status === "tls_error") {
      items.push({
        code: "tls_certificate_trust",
        severity: "fail",
        title: "프로브 중 TLS 인증서 오류 감지",
        detail:
          studioProbe.status === "tls_error" ? studioProbe.detail : coreProbe.result.detail,
        remediation:
          "mkcert 루트 CA를 헤드셋에 설치하거나 공인 TLS가 제공되는 HTTPS 터널(Tailscale Serve / Cloudflare Tunnel)로 전환하세요.",
      });
    }

    if (coreProbe.result.status === "origin_rejected") {
      items.push({
        code: "core_origin_mismatch",
        severity: "fail",
        title: "Core Hub Origin 거부(403)",
        detail: coreProbe.result.detail,
        remediation: studioParsed
          ? `Core Hub 실행 시 --allowed-origin ${studioParsed.origin} 옵션을 포함하세요.`
          : "Core Hub allowed_origins에 Studio HTTPS 오리진을 추가하세요.",
      });
    }
  }

  const secureContextOk =
    env.isSecureContext && (studioParsed ? isWebXrSecureOrigin(studioParsed.href) : false);
  const mixedContentSafe =
    studioParsed !== null && coreParsed !== null
      ? isMixedContentSafe(studioParsed.href, coreParsed.href)
      : false;

  const hasFail =
    items.some((i) => i.severity === "fail") ||
    probes.some(
      (p) =>
        p.status === "unreachable" ||
        p.status === "tls_error" ||
        p.status === "origin_rejected" ||
        p.status === "timeout",
    );
  const hasWarn = items.some((i) => i.severity === "warn");

  const overallStatus: HeadsetDiagnosticsReport["overallStatus"] = hasFail
    ? "blocked"
    : hasWarn
      ? "degraded"
      : "ready";

  const timestampIso = (options.now ? options.now() : new Date()).toISOString();

  return {
    report: {
      timestampIso,
      mode: options.config.mode,
      studioOrigin: studioParsed?.origin ?? null,
      coreHubUrl: coreParsed?.href.replace(/\/$/, "") ?? null,
      hostClass,
      secureContextOk,
      mixedContentSafe,
      webXrAvailable: env.hasNavigatorXr,
      headsetBrowserLabel: detectHeadsetBrowserLabel(env.userAgent),
      overallStatus,
      hardwareVerification: hardwareVerified ? "verified" : "unverified",
      hardwareVerificationLabel: hardwareVerified
        ? HARDWARE_VERIFICATION_VERIFIED_LABEL
        : HARDWARE_VERIFICATION_UNVERIFIED_LABEL,
      items,
      probes,
      candidates: options.candidates ?? [],
    },
    coreHubProtocolVersion,
  };
}
