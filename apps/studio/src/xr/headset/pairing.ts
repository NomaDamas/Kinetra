import type {
  HeadsetDiagnosticItem,
  HeadsetPairingBundle,
  HeadsetPairingConfig,
  HeadsetTransportMode,
  HostAddressClass,
  ParsedHeadsetPairingUrl,
} from "./contract.ts";

/**
 * Headset Pairing URL, Host Classification & TLS/Secure-Context Validation (`XR-01c`, Issue #206).
 *
 * Pure, dependency-free functions (Node + Browser safe) that:
 * 1. Classify hostnames (`loopback`, `private-lan-ipv4`, `mdns-local`, `tunnel-domain`, `public-hostname`).
 * 2. Build and parse deterministic headset pairing URLs (`?ws=<wss://...>&project=<id>&transport=<mode>&pair=<code>`).
 * 3. Validate WebXR Secure Context (`https://` or loopback), Core Hub mixed-content safety (`wss://` on `https://`),
 *    `Hub.serve(allowed_origins=[...])` origin matching, and remote-loopback traps (a headset opening
 *    `https://192.168.x.x:5173` cannot reach `ws://127.0.0.1:8799` on the founder's PC).
 */

/** Default Vite dev port used by `@kinetra/studio` (`apps/studio/package.json`). */
export const DEFAULT_STUDIO_PORT = 5173;

/** Default Core Hub document-channel port referenced in `docs/architecture/mcp-server.md`. */
export const DEFAULT_CORE_HUB_PORT = 8799;

/** Default project ID matching `packages/engine/src/kinetra_engine/mcp/__main__.py`. */
export const DEFAULT_PROJECT_ID = "studio";

/** Core Hub `ID_PATTERN` (`kinetra_core.protocol` / `Hub.__init__`). */
export const CORE_PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Known tunnel suffixes that terminate public TLS automatically (no CA cert install on headset). */
const TUNNEL_DOMAIN_SUFFIXES = [
  ".ts.net",
  ".trycloudflare.com",
  ".cfargotunnel.com",
  ".ngrok-free.app",
  ".ngrok.io",
  ".ngrok.app",
  ".loca.lt",
] as const;

/** Query parameter names carried in a headset pairing URL. */
export const PAIRING_QUERY_PARAMS = Object.freeze({
  ws: "ws",
  project: "project",
  pair: "pair",
  transport: "transport",
} as const);

const VALID_TRANSPORT_MODES: Record<HeadsetTransportMode, true> = {
  "lan-https": true,
  "tunnel-https": true,
  "adb-reverse": true,
  "local-loopback": true,
};

function isValidTransportMode(value: string): value is HeadsetTransportMode {
  return Object.prototype.hasOwnProperty.call(VALID_TRANSPORT_MODES, value);
}

/**
 * Return true if `hostname` is a loopback address (`localhost`, `127.x.y.z`, `::1`, `[::1]`, `*.localhost`).
 */
export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return false;
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  const parts = normalized.split(".");
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
    const octets = parts.map((p) => Number(p));
    if (octets.every((n) => n >= 0 && n <= 255) && octets[0] === 127) {
      return true;
    }
  }
  return false;
}

/**
 * Return true if `hostname` is an RFC 1918 private LAN IPv4 address (`10.0.0.0/8`, `172.16.0.0/12`,
 * `192.168.0.0/16`) or RFC 6598 CGNAT / Tailscale IPv4 (`100.64.0.0/10`).
 */
export function isPrivateLanIpv4(hostname: string): boolean {
  const normalized = hostname.trim();
  const parts = normalized.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) {
    return false;
  }
  const octets = parts.map((p) => Number(p));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Classify a hostname for headset network reachability and TLS trust diagnostics.
 */
export function classifyHostAddress(hostname: string): HostAddressClass {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return "invalid";
  if (isLoopbackHost(normalized)) return "loopback";
  if (isPrivateLanIpv4(normalized)) return "private-lan-ipv4";
  if (normalized.endsWith(".local")) return "mdns-local";
  if (TUNNEL_DOMAIN_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    return "tunnel-domain";
  }
  if (/^[a-z0-9.-]+$/.test(normalized) && !normalized.startsWith(".") && !normalized.endsWith(".")) {
    return "public-hostname";
  }
  return "invalid";
}

/** Safely parse a URL string, returning `null` on invalid input. */
export function tryParseUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

/**
 * Determine whether a Studio URL satisfies the W3C Secure Context requirement for `navigator.xr`.
 * Per the WebXR specification, `https:` is always potentially trustworthy, and `http:` is only
 * potentially trustworthy on loopback (`localhost`, `127.0.0.1`, `[::1]`) — e.g. via `adb reverse`.
 */
export function isWebXrSecureOrigin(studioUrl: string): boolean {
  const parsed = tryParseUrl(studioUrl);
  if (!parsed) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return true;
  return false;
}

/**
 * Determine whether pairing a Studio HTTP(S) URL with a Core Hub WS(S) URL avoids browser mixed-content
 * blocking. An `https:` page MUST use `wss:` (modern Chromium/Quest Browser/Safari block `ws:` on non-loopback
 * `https:` pages). Loopback `ws://127.0.0.1` is permitted only from a loopback page (e.g. `adb reverse`).
 */
export function isMixedContentSafe(studioUrl: string, coreHubUrl: string): boolean {
  const studio = tryParseUrl(studioUrl);
  const core = tryParseUrl(coreHubUrl);
  if (!studio || !core) return false;
  if (core.protocol !== "ws:" && core.protocol !== "wss:") return false;
  if (studio.protocol === "https:") {
    if (core.protocol === "wss:") return true;
    return isLoopbackHost(studio.hostname) && isLoopbackHost(core.hostname);
  }
  return true;
}

/**
 * Detect known XR headset browser families from `navigator.userAgent` (informational only;
 * device-specific optimizations are explicitly out of scope for XR-01c).
 */
export function detectHeadsetBrowserLabel(userAgent: string): string | null {
  if (!userAgent) return null;
  if (/Quest 3S/i.test(userAgent)) return "Meta Quest 3S (Quest Browser)";
  if (/Quest 3/i.test(userAgent)) return "Meta Quest 3 (Quest Browser)";
  if (/OculusBrowser|Quest/i.test(userAgent)) return "Meta Quest Browser";
  if (/VisionOS|Apple Vision/i.test(userAgent)) return "Apple Vision Pro (Safari)";
  if (/Android XR|Wolvic/i.test(userAgent)) return "Android XR / Wolvic Browser";
  if (/Pico/i.test(userAgent)) return "PICO Browser";
  return null;
}

/**
 * Derive a deterministic, human-readable 4-digit pairing code from project ID and origin
 * (or validate a caller-supplied code). Used as a visual confirmation token, never as auth.
 */
export function formatPairingCode(seed: string): string {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const digits = Math.abs(hash % 9000) + 1000;
  return `KNT-${digits}`;
}

/**
 * Validate a `HeadsetPairingConfig` and return structured diagnostics for URL syntax,
 * WebXR Secure Context, mixed-content safety (`wss://`), Core Hub loopback traps,
 * and self-signed LAN TLS trust requirements.
 */
export function validatePairingConfig(config: HeadsetPairingConfig): readonly HeadsetDiagnosticItem[] {
  const items: HeadsetDiagnosticItem[] = [];
  const studio = tryParseUrl(config.studioBaseUrl);
  const core = tryParseUrl(config.coreHubUrl);

  // 1. Studio URL syntax
  if (!studio || (studio.protocol !== "https:" && studio.protocol !== "http:")) {
    items.push({
      code: "studio_url_valid",
      severity: "fail",
      title: "Studio 주소 형식 오류",
      detail: `Studio 주소(${config.studioBaseUrl || "비어 있음"})가 올바른 http(s) URL이 아닙니다.`,
      remediation: "예: https://192.168.0.10:5173 또는 https://<호스트>.ts.net 형식으로 입력하세요.",
    });
  } else {
    items.push({
      code: "studio_url_valid",
      severity: "pass",
      title: "Studio 주소 확인됨",
      detail: `Studio 오리진: ${studio.origin}`,
      remediation: null,
    });
  }

  // 2. WebXR Secure Context check
  if (studio) {
    const secure = isWebXrSecureOrigin(studio.href);
    const hostClass = classifyHostAddress(studio.hostname);
    if (!secure) {
      items.push({
        code: "studio_secure_context",
        severity: "fail",
        title: "WebXR 보안 컨텍스트(HTTPS) 필요",
        detail: `${studio.origin}는 평문 HTTP 비루프백 주소입니다. 헤드셋 브라우저에서 navigator.xr가 차단됩니다.`,
        remediation:
          "LAN HTTPS(mkcert + Vite https) 또는 HTTPS 터널(Tailscale Serve / Cloudflare Tunnel)을 사용하거나 USB 연결 시 adb reverse로 http://localhost:5173을 포워딩하세요.",
      });
    } else {
      items.push({
        code: "studio_secure_context",
        severity: "pass",
        title: "WebXR 보안 컨텍스트 충족",
        detail:
          studio.protocol === "https:"
            ? `HTTPS 보안 오리진(${studio.origin})으로 WebXR API 접근이 허용됩니다.`
            : `루프백 보안 컨텍스트(${studio.origin})입니다 (USB adb reverse 또는 로컬 에뮬레이터 전용).`,
        remediation: null,
      });
    }

    // 3. Loopback unreachable warning when operator chooses LAN or Tunnel mode
    if (hostClass === "loopback" && (config.mode === "lan-https" || config.mode === "tunnel-https")) {
      items.push({
        code: "studio_loopback_unreachable_from_headset",
        severity: "fail",
        title: "헤드셋에서 루프백 주소 접속 불가",
        detail: `${studio.origin}는 헤드셋 자기 자신을 가리키므로 창업자 PC의 Studio에 도달할 수 없습니다.`,
        remediation:
          config.mode === "lan-https"
            ? "창업자 PC의 LAN IP(예: 192.168.x.x) 또는 mDNS(.local) 주소로 변경하세요."
            : "터널이 발급한 HTTPS 도메인(예: https://<machine>.ts.net)을 입력하세요.",
      });
    }

    // 4. TLS certificate trust guidance
    const likelySelfSigned =
      config.selfSignedTls ??
      (studio.protocol === "https:" && (hostClass === "private-lan-ipv4" || hostClass === "mdns-local"));
    if (studio.protocol === "https:" && likelySelfSigned) {
      items.push({
        code: "tls_certificate_trust",
        severity: "warn",
        title: "LAN 자체 서명(mkcert) 인증서 신뢰 필요",
        detail:
          "사설 LAN HTTPS 인증서는 헤드셋 브라우저가 기본 신뢰하지 않으므로, 인증서 경고가 뜨거나 wss:// WebSocket이 즉시 끊길 수 있습니다.",
        remediation:
          "mkcert 루트 CA(rootCA.pem)를 헤드셋에 설치하거나, 같은 인증서를 쓰는 Core Hub HTTPS 주소에 먼저 접속해 예외를 허용하거나, 공인 TLS가 붙는 터널(Tailscale Serve / Cloudflare Tunnel)을 사용하세요.",
      });
    } else if (studio.protocol === "https:") {
      items.push({
        code: "tls_certificate_trust",
        severity: "pass",
        title: "공인 TLS 도메인 사용",
        detail: `${studio.hostname}은 공인 TLS 인증서 경로로 별도 CA 설치 없이 헤드셋 브라우저가 신뢰할 수 있습니다.`,
        remediation: null,
      });
    }
  }

  // 5. Core Hub WebSocket URL syntax
  if (!core || (core.protocol !== "ws:" && core.protocol !== "wss:")) {
    items.push({
      code: "core_url_valid",
      severity: "fail",
      title: "Core Hub WebSocket 주소 오류",
      detail: `Core Hub 주소(${config.coreHubUrl || "비어 있음"})는 ws:// 또는 wss://로 시작해야 합니다.`,
      remediation: "예: wss://192.168.0.10:8799 또는 wss://<호스트>.ts.net/ws 형식으로 입력하세요.",
    });
  } else {
    items.push({
      code: "core_url_valid",
      severity: "pass",
      title: "Core Hub 주소 확인됨",
      detail: `문서·시뮬 채널: ${core.href} (프로젝트 ID: ${config.projectId})`,
      remediation: null,
    });
  }

  // 6. Mixed-content safety & remote-loopback trap
  if (studio && core && (core.protocol === "ws:" || core.protocol === "wss:")) {
    if (!isMixedContentSafe(studio.href, core.href)) {
      items.push({
        code: "core_wss_mixed_content",
        severity: "fail",
        title: "혼합 콘텐츠(Mixed Content) 차단 위험",
        detail: `HTTPS Studio(${studio.origin})에서 평문 WebSocket(${core.href})을 열면 헤드셋 브라우저가 연결을 차단합니다.`,
        remediation:
          "Core Hub에 TLS를 적용해 wss://로 열거나(Hub.serve(..., ssl=ctx)), HTTPS 리버스 프록시/터널 뒤로 WebSocket 경로를 프록시하세요.",
      });
    } else {
      items.push({
        code: "core_wss_mixed_content",
        severity: "pass",
        title: "WebSocket 보안 전송 일치",
        detail:
          core.protocol === "wss:"
            ? "HTTPS Studio와 WSS Core Hub 조합으로 혼합 콘텐츠 차단이 없습니다."
            : "루프백(adb reverse/로컬) 환경에서 ws:// 연결을 사용합니다.",
        remediation: null,
      });
    }

    const studioIsLoopback = isLoopbackHost(studio.hostname);
    const coreIsLoopback = isLoopbackHost(core.hostname);
    if (!studioIsLoopback && coreIsLoopback) {
      items.push({
        code: "core_remote_loopback_trap",
        severity: "fail",
        title: "원격 헤드셋에서 127.0.0.1 Core Hub 접속 불가",
        detail: `Studio는 원격 주소(${studio.hostname})인데 Core Hub가 루프백(${core.hostname})으로 지정되어 있어 헤드셋 브라우저가 연결할 수 없습니다.`,
        remediation:
          "Core Hub를 LAN 인터페이스(allow_remote=True, ssl=ctx) 또는 터널 WSS 주소로 노출하고 ?ws= 주소를 해당 주소로 지정하세요.",
      });
    }
  }

  // 7. Project ID check
  if (!CORE_PROJECT_ID_RE.test(config.projectId)) {
    items.push({
      code: "core_origin_mismatch",
      severity: "fail",
      title: "Core Hub 프로젝트 ID 형식 오류",
      detail: `프로젝트 ID(${config.projectId})가 Core Hub ID 규칙(${CORE_PROJECT_ID_RE.source})에 맞지 않습니다.`,
      remediation: "영문자 또는 숫자로 시작하는 1~64자 ID(예: studio, desk)를 사용하세요.",
    });
  }

  return items;
}

/**
 * Build a shareable headset pairing URL and Core Hub launch hints from `HeadsetPairingConfig`.
 */
export function buildHeadsetPairingBundle(config: HeadsetPairingConfig): HeadsetPairingBundle {
  const diagnostics = validatePairingConfig(config);
  const parsedStudio = tryParseUrl(config.studioBaseUrl);
  const parsedCore = tryParseUrl(config.coreHubUrl);

  const studioOrigin = parsedStudio ? parsedStudio.origin : config.studioBaseUrl.trim();
  const normalizedCoreUrl = parsedCore ? parsedCore.href.replace(/\/$/, "") : config.coreHubUrl.trim();
  const pairingCode =
    config.pairingCode?.trim() ||
    formatPairingCode(`${studioOrigin}|${normalizedCoreUrl}|${config.projectId}`);

  let pairingUrl = "";
  if (parsedStudio) {
    const url = new URL(parsedStudio.href);
    url.searchParams.set(PAIRING_QUERY_PARAMS.ws, normalizedCoreUrl);
    url.searchParams.set(PAIRING_QUERY_PARAMS.project, config.projectId);
    url.searchParams.set(PAIRING_QUERY_PARAMS.transport, config.mode);
    url.searchParams.set(PAIRING_QUERY_PARAMS.pair, pairingCode);
    pairingUrl = url.toString();
  }

  const requiresCoreRemoteBind =
    config.mode === "lan-https" ||
    (parsedCore !== null && !isLoopbackHost(parsedCore.hostname) && config.mode !== "adb-reverse");
  const requiresCoreTls = parsedStudio?.protocol === "https:" && parsedCore?.protocol === "wss:";

  const hasFail = diagnostics.some((item) => item.severity === "fail");
  const coreHubOriginFlag = `--allowed-origin ${studioOrigin}`;

  return {
    mode: config.mode,
    pairingUrl,
    studioOrigin,
    coreHubUrl: normalizedCoreUrl,
    projectId: config.projectId,
    pairingCode,
    requiredAllowedOrigin: studioOrigin,
    requiresCoreRemoteBind,
    requiresCoreTls,
    coreHubOriginFlag,
    diagnostics,
    ready: !hasFail && pairingUrl.length > 0,
  };
}

/**
 * Parse a headset browser URL (e.g. `window.location.href`) to extract the paired Core Hub
 * WebSocket URL, project ID, transport hint, and pairing code.
 */
export function parseHeadsetPairingUrl(rawUrl: string): ParsedHeadsetPairingUrl {
  const errors: string[] = [];
  const parsed = tryParseUrl(rawUrl);
  if (!parsed) {
    return {
      valid: false,
      studioUrl: rawUrl,
      studioOrigin: null,
      coreHubUrl: null,
      projectId: null,
      pairingCode: null,
      transportHint: null,
      errors: ["유효한 URL이 아닙니다."],
    };
  }

  const wsParam = parsed.searchParams.get(PAIRING_QUERY_PARAMS.ws)?.trim() ?? null;
  const projectParam = parsed.searchParams.get(PAIRING_QUERY_PARAMS.project)?.trim() ?? null;
  const pairParam = parsed.searchParams.get(PAIRING_QUERY_PARAMS.pair)?.trim() ?? null;
  const transportParam = parsed.searchParams.get(PAIRING_QUERY_PARAMS.transport)?.trim() ?? null;

  let coreHubUrl: string | null = null;
  if (wsParam) {
    const parsedWs = tryParseUrl(wsParam);
    if (!parsedWs || (parsedWs.protocol !== "ws:" && parsedWs.protocol !== "wss:")) {
      errors.push(`ws 파라미터(${wsParam})가 유효한 ws:// 또는 wss:// URL이 아닙니다.`);
    } else {
      coreHubUrl = parsedWs.href.replace(/\/$/, "");
    }
  }

  let projectId: string | null = projectParam;
  if (projectId !== null && !CORE_PROJECT_ID_RE.test(projectId)) {
    errors.push(`project 파라미터(${projectId})가 Core Hub ID 규칙에 맞지 않습니다.`);
    projectId = null;
  }

  let transportHint: HeadsetTransportMode | null = null;
  if (transportParam) {
    if (isValidTransportMode(transportParam)) {
      transportHint = transportParam;
    } else {
      errors.push(`알 수 없는 transport 파라미터입니다: ${transportParam}`);
    }
  }

  return {
    valid: errors.length === 0,
    studioUrl: parsed.href,
    studioOrigin: parsed.origin,
    coreHubUrl,
    projectId,
    pairingCode: pairParam,
    transportHint,
    errors,
  };
}

/**
 * Infer a default Core Hub WebSocket URL from a Studio page URL when `?ws=` is not explicitly set.
 * - `https://host:5173` → `wss://host:8799` (or `wss://host/ws` for tunnel domains)
 * - `http://127.0.0.1:5173` → `ws://127.0.0.1:8799`
 */
export function deriveDefaultCoreHubUrl(
  studioUrl: string,
  coreHubPort: number = DEFAULT_CORE_HUB_PORT,
): string | null {
  const parsed = tryParseUrl(studioUrl);
  if (!parsed) return null;
  const hostClass = classifyHostAddress(parsed.hostname);
  const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
  if (hostClass === "tunnel-domain") {
    return `${wsProto}//${parsed.hostname}/ws`;
  }
  const hostPart = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
  return `${wsProto}//${hostPart}:${coreHubPort}`;
}

/**
 * Infer the most likely `HeadsetTransportMode` from a Studio URL and optional query hint.
 */
export function inferTransportMode(studioUrl: string): HeadsetTransportMode {
  const parsed = parseHeadsetPairingUrl(studioUrl);
  if (parsed.transportHint) return parsed.transportHint;
  const url = tryParseUrl(studioUrl);
  if (!url) return "lan-https";
  const hostClass = classifyHostAddress(url.hostname);
  if (hostClass === "tunnel-domain" || hostClass === "public-hostname") return "tunnel-https";
  if (hostClass === "private-lan-ipv4" || hostClass === "mdns-local") return "lan-https";
  return "local-loopback";
}
