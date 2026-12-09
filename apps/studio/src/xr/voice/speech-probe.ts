import type { XRVoiceSTTClient } from "./contract.ts";

/**
 * Runtime Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`) feature probe and
 * server faster-whisper fallback resolver (`I-01f`, Issue #495).
 *
 * Design & policy invariants (`docs/decisions/stt.md`, `docs/research/quest-web-speech.md`,
 * `docs/architecture/client-adapter.md` C4/I2/I6, V1/V2/V5):
 * - Runtime feature detection ONLY — never infer browser capability from User-Agent strings
 *   (Meta Quest Browser Specifications explicitly warn against UA-based feature detection).
 * - Kinetra's primary STT path is server-side local `faster-whisper` (`kinetra_engine.stt.Transcriber`,
 *   I-01a). Web Speech API is NEVER promoted to primary by this module; it is probed strictly for
 *   diagnostics, evidence collection, and explicit opt-in fallback evaluation.
 * - Whenever Web Speech API is missing, non-secure-context, lacks `processLocally` / on-device
 *   availability, is blocked by permissions/service/network policy, or fails at runtime, the
 *   resolver cleanly routes to the server `faster-whisper` client.
 * - Physical Meta Quest headset measurements are never fabricated; unmeasured hardware properties
 *   remain tagged `[확인 필요]`.
 */

export const WEB_SPEECH_UNVERIFIED_TAG = "[확인 필요]" as const;

export const WEB_SPEECH_DEFAULT_LANGUAGE = "ko-KR" as const;

export const WEB_SPEECH_PREFERRED_SERVER_BACKEND = "local-faster-whisper" as const;

export const WEB_SPEECH_AVAILABILITY_STATUSES = [
  "available",
  "downloadable",
  "downloading",
  "unavailable",
  "unsupported",
  "error",
] as const;
export type WebSpeechAvailabilityStatus = (typeof WEB_SPEECH_AVAILABILITY_STATUSES)[number];

export const WEB_SPEECH_CONSTRUCTOR_KINDS = [
  "SpeechRecognition",
  "webkitSpeechRecognition",
  "none",
] as const;
export type WebSpeechConstructorKind = (typeof WEB_SPEECH_CONSTRUCTOR_KINDS)[number];

export const WEB_SPEECH_FALLBACK_REASONS = [
  "primary_policy_server_stt",
  "missing_window",
  "insecure_context",
  "api_absent",
  "constructor_failed",
  "process_locally_unsupported",
  "on_device_unavailable",
  "on_device_not_installed",
  "permission_denied",
  "service_not_allowed",
  "language_not_supported",
  "network_error",
  "audio_capture_error",
  "probe_error",
] as const;
export type WebSpeechFallbackReason = (typeof WEB_SPEECH_FALLBACK_REASONS)[number];

export const WEB_SPEECH_STT_ROUTE_TARGETS = [
  "server-faster-whisper",
  "web-speech-on-device",
  "unavailable",
] as const;
export type WebSpeechSttRouteTarget = (typeof WEB_SPEECH_STT_ROUTE_TARGETS)[number];

/** Minimal Web Speech API instance shape inspected at runtime (WICG Web Speech API). */
export interface WebSpeechRecognitionInstanceLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives?: number;
  processLocally?: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onerror: ((event: { readonly error: string; readonly message?: string }) => void) | null;
  onresult: ((event: unknown) => void) | null;
  onend?: (() => void) | null;
}

/** Minimal `SpeechRecognition.available()` options dictionary (WICG Web Speech API). */
export interface WebSpeechAvailabilityOptions {
  readonly langs: readonly string[];
  readonly processLocally?: boolean;
  readonly quality?: "command" | "dictation" | "conversation";
}

/** Minimal `SpeechRecognition` / `webkitSpeechRecognition` constructor shape. */
export interface WebSpeechRecognitionConstructorLike {
  new (): WebSpeechRecognitionInstanceLike;
  available?: (options: WebSpeechAvailabilityOptions) => Promise<string>;
  install?: (options: WebSpeechAvailabilityOptions) => Promise<boolean>;
}

/** Injected global-like environment inspected by `probeWebSpeechSupport`. */
export interface WebSpeechProbeEnvironment {
  readonly isSecureContext?: boolean;
  readonly userAgent?: string;
  readonly SpeechRecognition?: unknown;
  readonly webkitSpeechRecognition?: unknown;
  readonly permissions?: {
    readonly query?: (descriptor: { readonly name: string }) => Promise<{ readonly state: string }>;
  };
}

export interface ProbeWebSpeechOptions {
  readonly env?: WebSpeechProbeEnvironment | null;
  /** BCP-47 language tag to probe (default `"ko-KR"`). */
  readonly lang?: string;
  /** Whether to query `navigator.permissions.query({ name: "microphone" })` if exposed. */
  readonly checkMicrophonePermission?: boolean;
  /** Optional quality level for `SpeechRecognition.available()` (omitted by default). */
  readonly quality?: "command" | "dictation" | "conversation";
}

/** Structured, serializable Web Speech API runtime probe result. */
export interface WebSpeechProbeReport {
  readonly lang: string;
  readonly isSecureContext: boolean;
  /** Diagnostic-only UA string (never used as a feature gate). */
  readonly userAgent: string | null;
  readonly hasSpeechRecognition: boolean;
  readonly hasWebkitSpeechRecognition: boolean;
  readonly constructorKind: WebSpeechConstructorKind;
  readonly sameConstructor: boolean;
  readonly hasProcessLocallyProperty: boolean;
  readonly hasAvailableStatic: boolean;
  readonly hasInstallStatic: boolean;
  readonly localAvailability: WebSpeechAvailabilityStatus;
  readonly remoteAvailability: WebSpeechAvailabilityStatus;
  readonly microphonePermission: "granted" | "denied" | "prompt" | "unknown";
  /** True only when on-device `processLocally` is supported and the language pack is ready. */
  readonly onDeviceReady: boolean;
  /** True when Web Speech API is completely absent or blocked from running locally. */
  readonly shouldFallbackToServer: boolean;
  readonly fallbackReason: WebSpeechFallbackReason | null;
  readonly fallbackDetail: string;
  readonly errors: readonly string[];
  /** Physical Quest Korean accuracy cannot be determined by a feature probe alone. */
  readonly questKoreanAccuracyStatus: typeof WEB_SPEECH_UNVERIFIED_TAG;
}

export interface ResolveSTTBackendOptions {
  /** Primary server-side faster-whisper client (`kinetra_engine.stt.Transcriber`). */
  readonly serverClient: XRVoiceSTTClient | null;
  /**
   * When `false` (Kinetra default per I-01a `docs/decisions/stt.md`), always route to the
   * server faster-whisper backend regardless of Web Speech support.
   * When `true`, allows on-device Web Speech ONLY if `probe.onDeviceReady` is `true` and a
   * `webSpeechClient` adapter is supplied; otherwise cleanly falls back to `serverClient`.
   */
  readonly allowExperimentalOnDeviceWebSpeech?: boolean;
  /** Optional on-device Web Speech adapter (used only when explicitly opted-in and ready). */
  readonly webSpeechClient?: XRVoiceSTTClient | null;
}

export interface ResolvedSTTBackend {
  readonly target: WebSpeechSttRouteTarget;
  readonly backendId: string;
  readonly client: XRVoiceSTTClient | null;
  readonly fellBackToServer: boolean;
  readonly reason: WebSpeechFallbackReason | null;
  readonly reasonMessage: string;
  readonly probe: WebSpeechProbeReport;
}

const KNOWN_AVAILABILITY: Readonly<Record<string, WebSpeechAvailabilityStatus>> = Object.freeze({
  available: "available",
  downloadable: "downloadable",
  downloading: "downloading",
  unavailable: "unavailable",
});

const RUNTIME_ERROR_TO_FALLBACK: Readonly<Record<string, WebSpeechFallbackReason>> = Object.freeze({
  "not-allowed": "permission_denied",
  "service-not-allowed": "service_not_allowed",
  "language-not-supported": "language_not_supported",
  network: "network_error",
  "audio-capture": "audio_capture_error",
});

function isSpeechConstructor(value: unknown): value is WebSpeechRecognitionConstructorLike {
  return typeof value === "function";
}

function normalizeAvailability(raw: unknown): WebSpeechAvailabilityStatus {
  if (typeof raw === "string") {
    return KNOWN_AVAILABILITY[raw] ?? "error";
  }
  return "error";
}

function extractRuntimeErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "error" in err && typeof err.error === "string") {
    return err.error;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function resolveDefaultEnvironment(): WebSpeechProbeEnvironment | null {
  if (typeof globalThis === "undefined") {
    return null;
  }
  const g: Record<string, unknown> = globalThis;
  const rawNav = g.navigator;
  let userAgent: string | undefined;
  let permissions: WebSpeechProbeEnvironment["permissions"];

  if (typeof rawNav === "object" && rawNav !== null) {
    if ("userAgent" in rawNav && typeof rawNav.userAgent === "string") {
      userAgent = rawNav.userAgent;
    }
    if ("permissions" in rawNav && typeof rawNav.permissions === "object" && rawNav.permissions !== null) {
      const perms = rawNav.permissions;
      if ("query" in perms && typeof perms.query === "function") {
        permissions = {
          query: (descriptor) =>
            (perms.query as (d: { readonly name: string }) => Promise<{ readonly state: string }>)(
              descriptor,
            ),
        };
      }
    }
  }

  return {
    isSecureContext: typeof g.isSecureContext === "boolean" ? g.isSecureContext : false,
    userAgent,
    SpeechRecognition: g.SpeechRecognition,
    webkitSpeechRecognition: g.webkitSpeechRecognition,
    permissions,
  };
}

/**
 * Map a runtime `SpeechRecognitionErrorEvent.error` code to a structured fallback reason
 * so callers can immediately switch to the server `faster-whisper` client on runtime failure.
 */
export function classifyWebSpeechRuntimeError(errorCode: string): WebSpeechFallbackReason {
  const normalized = errorCode.trim().toLowerCase();
  return RUNTIME_ERROR_TO_FALLBACK[normalized] ?? "probe_error";
}

/** Human-readable Korean explanation for each fallback reason (for XR diagnostics / UI banners). */
export function describeWebSpeechFallbackReason(reason: WebSpeechFallbackReason): string {
  switch (reason) {
    case "primary_policy_server_stt":
      return "I-01a 결정에 따라 서버 로컬 faster-whisper를 주 경로로 사용합니다.";
    case "missing_window":
      return "브라우저 전역 환경이 없어 서버 faster-whisper로 전환합니다.";
    case "insecure_context":
      return "보안 컨텍스트(HTTPS/localhost)가 아니므로 Web Speech API를 쓸 수 없어 서버 faster-whisper로 전환합니다.";
    case "api_absent":
      return "이 브라우저에 SpeechRecognition/webkitSpeechRecognition이 없어 서버 faster-whisper로 전환합니다.";
    case "constructor_failed":
      return "SpeechRecognition 생성에 실패해 서버 faster-whisper로 전환합니다.";
    case "process_locally_unsupported":
      return "온디바이스 processLocally 속성이 없어 오디오가 외부 서버로 전송될 수 있으므로 서버 faster-whisper로 전환합니다.";
    case "on_device_unavailable":
      return "요청 언어의 온디바이스 언어 팩이 지원되지 않아 서버 faster-whisper로 전환합니다.";
    case "on_device_not_installed":
      return "온디바이스 언어 팩이 아직 설치되지 않아 서버 faster-whisper로 전환합니다.";
    case "permission_denied":
      return "마이크 또는 음성 인식 권한이 차단되어 서버 faster-whisper 경로 확인이 필요합니다.";
    case "service_not_allowed":
      return "브라우저가 음성 인식 서비스 사용을 거부(service-not-allowed)해 서버 faster-whisper로 전환합니다.";
    case "language_not_supported":
      return "요청 언어(ko-KR)가 인식기에서 지원되지 않아 서버 faster-whisper로 전환합니다.";
    case "network_error":
      return "브라우저 음성 인식 네트워크 오류(network)가 발생해 서버 faster-whisper로 전환합니다.";
    case "audio_capture_error":
      return "Web Speech 오디오 캡처 오류(audio-capture)가 발생해 서버 faster-whisper로 전환합니다.";
    case "probe_error":
      return "Web Speech API 점검 중 오류가 발생해 서버 faster-whisper로 전환합니다.";
  }
}

/**
 * Probe the current browser runtime for Web Speech API (`SpeechRecognition` /
 * `webkitSpeechRecognition`), `processLocally`, and `available()` without ever triggering
 * a language-pack download (`install()`), microphone recording (`start()`), or UA sniffing.
 */
export async function probeWebSpeechSupport(
  options: ProbeWebSpeechOptions = {},
): Promise<WebSpeechProbeReport> {
  const lang = options.lang ?? WEB_SPEECH_DEFAULT_LANGUAGE;
  const env = options.env === undefined ? resolveDefaultEnvironment() : options.env;
  const errors: string[] = [];

  if (!env) {
    const reason: WebSpeechFallbackReason = "missing_window";
    return {
      lang,
      isSecureContext: false,
      userAgent: null,
      hasSpeechRecognition: false,
      hasWebkitSpeechRecognition: false,
      constructorKind: "none",
      sameConstructor: false,
      hasProcessLocallyProperty: false,
      hasAvailableStatic: false,
      hasInstallStatic: false,
      localAvailability: "unsupported",
      remoteAvailability: "unsupported",
      microphonePermission: "unknown",
      onDeviceReady: false,
      shouldFallbackToServer: true,
      fallbackReason: reason,
      fallbackDetail: describeWebSpeechFallbackReason(reason),
      errors,
      questKoreanAccuracyStatus: WEB_SPEECH_UNVERIFIED_TAG,
    };
  }

  const isSecureContext = Boolean(env.isSecureContext);
  const userAgent = typeof env.userAgent === "string" ? env.userAgent : null;
  const srCtor = isSpeechConstructor(env.SpeechRecognition) ? env.SpeechRecognition : null;
  const wsrCtor = isSpeechConstructor(env.webkitSpeechRecognition)
    ? env.webkitSpeechRecognition
    : null;

  const hasSpeechRecognition = srCtor !== null;
  const hasWebkitSpeechRecognition = wsrCtor !== null;
  const ctor = srCtor ?? wsrCtor;
  const constructorKind: WebSpeechConstructorKind = srCtor
    ? "SpeechRecognition"
    : wsrCtor
      ? "webkitSpeechRecognition"
      : "none";
  const sameConstructor = Boolean(srCtor && wsrCtor && srCtor === wsrCtor);

  let microphonePermission: "granted" | "denied" | "prompt" | "unknown" = "unknown";
  if (options.checkMicrophonePermission !== false && typeof env.permissions?.query === "function") {
    try {
      const perm = await env.permissions.query({ name: "microphone" });
      if (perm.state === "granted" || perm.state === "denied" || perm.state === "prompt") {
        microphonePermission = perm.state;
      }
    } catch (err) {
      errors.push(`permissions.query: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!isSecureContext) {
    const reason: WebSpeechFallbackReason = "insecure_context";
    return {
      lang,
      isSecureContext,
      userAgent,
      hasSpeechRecognition,
      hasWebkitSpeechRecognition,
      constructorKind,
      sameConstructor,
      hasProcessLocallyProperty: false,
      hasAvailableStatic: Boolean(ctor && typeof ctor.available === "function"),
      hasInstallStatic: Boolean(ctor && typeof ctor.install === "function"),
      localAvailability: "unsupported",
      remoteAvailability: "unsupported",
      microphonePermission,
      onDeviceReady: false,
      shouldFallbackToServer: true,
      fallbackReason: reason,
      fallbackDetail: describeWebSpeechFallbackReason(reason),
      errors,
      questKoreanAccuracyStatus: WEB_SPEECH_UNVERIFIED_TAG,
    };
  }

  if (!ctor) {
    const reason: WebSpeechFallbackReason = "api_absent";
    return {
      lang,
      isSecureContext,
      userAgent,
      hasSpeechRecognition,
      hasWebkitSpeechRecognition,
      constructorKind,
      sameConstructor,
      hasProcessLocallyProperty: false,
      hasAvailableStatic: false,
      hasInstallStatic: false,
      localAvailability: "unsupported",
      remoteAvailability: "unsupported",
      microphonePermission,
      onDeviceReady: false,
      shouldFallbackToServer: true,
      fallbackReason: reason,
      fallbackDetail: describeWebSpeechFallbackReason(reason),
      errors,
      questKoreanAccuracyStatus: WEB_SPEECH_UNVERIFIED_TAG,
    };
  }

  const hasAvailableStatic = typeof ctor.available === "function";
  const hasInstallStatic = typeof ctor.install === "function";

  let hasProcessLocallyProperty = false;
  try {
    const instance = new ctor();
    hasProcessLocallyProperty = "processLocally" in instance;
  } catch (err) {
    errors.push(`constructor: ${err instanceof Error ? err.message : String(err)}`);
    const reason: WebSpeechFallbackReason = "constructor_failed";
    return {
      lang,
      isSecureContext,
      userAgent,
      hasSpeechRecognition,
      hasWebkitSpeechRecognition,
      constructorKind,
      sameConstructor,
      hasProcessLocallyProperty: false,
      hasAvailableStatic,
      hasInstallStatic,
      localAvailability: "error",
      remoteAvailability: "error",
      microphonePermission,
      onDeviceReady: false,
      shouldFallbackToServer: true,
      fallbackReason: reason,
      fallbackDetail: describeWebSpeechFallbackReason(reason),
      errors,
      questKoreanAccuracyStatus: WEB_SPEECH_UNVERIFIED_TAG,
    };
  }

  let localAvailability: WebSpeechAvailabilityStatus = "unsupported";
  let remoteAvailability: WebSpeechAvailabilityStatus = "unsupported";

  if (hasAvailableStatic && ctor.available) {
    const baseOpts = options.quality ? { langs: [lang], quality: options.quality } : { langs: [lang] };
    try {
      const localRaw = await ctor.available({ ...baseOpts, processLocally: true });
      localAvailability = normalizeAvailability(localRaw);
    } catch (err) {
      localAvailability = "error";
      errors.push(`available(local): ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const remoteRaw = await ctor.available({ ...baseOpts, processLocally: false });
      remoteAvailability = normalizeAvailability(remoteRaw);
    } catch (err) {
      remoteAvailability = "error";
      errors.push(`available(remote): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let fallbackReason: WebSpeechFallbackReason | null = null;
  if (microphonePermission === "denied") {
    fallbackReason = "permission_denied";
  } else if (!hasProcessLocallyProperty) {
    fallbackReason = "process_locally_unsupported";
  } else if (localAvailability === "unavailable" || localAvailability === "unsupported") {
    fallbackReason = "on_device_unavailable";
  } else if (localAvailability === "downloadable" || localAvailability === "downloading") {
    fallbackReason = "on_device_not_installed";
  } else if (localAvailability === "error") {
    fallbackReason = "probe_error";
  }

  const onDeviceReady = fallbackReason === null && localAvailability === "available";
  const shouldFallbackToServer = !onDeviceReady;
  const fallbackDetail =
    fallbackReason !== null
      ? describeWebSpeechFallbackReason(fallbackReason)
      : "온디바이스 Web Speech API가 준비되어 있으나 I-01a 기본 주 경로는 서버 faster-whisper입니다.";

  return {
    lang,
    isSecureContext,
    userAgent,
    hasSpeechRecognition,
    hasWebkitSpeechRecognition,
    constructorKind,
    sameConstructor,
    hasProcessLocallyProperty,
    hasAvailableStatic,
    hasInstallStatic,
    localAvailability,
    remoteAvailability,
    microphonePermission,
    onDeviceReady,
    shouldFallbackToServer,
    fallbackReason,
    fallbackDetail,
    errors,
    questKoreanAccuracyStatus: WEB_SPEECH_UNVERIFIED_TAG,
  };
}

/**
 * Resolve which STT backend should serve XR Push-to-Talk voice input given a `WebSpeechProbeReport`.
 *
 * By default (`allowExperimentalOnDeviceWebSpeech: false`), Kinetra ALWAYS selects the server
 * `faster-whisper` client per I-01a (`docs/decisions/stt.md`) for privacy, offline consistency,
 * and deterministic reproducibility. Even when experimental on-device Web Speech is opted in,
 * any missing/blocked/unavailable signal falls back cleanly to `serverClient`.
 */
export function resolveSTTBackend(
  probe: WebSpeechProbeReport,
  options: ResolveSTTBackendOptions,
): ResolvedSTTBackend {
  const { serverClient, allowExperimentalOnDeviceWebSpeech = false, webSpeechClient = null } = options;

  if (allowExperimentalOnDeviceWebSpeech && probe.onDeviceReady && webSpeechClient) {
    return {
      target: "web-speech-on-device",
      backendId: `web-speech:${probe.constructorKind}:local`,
      client: webSpeechClient,
      fellBackToServer: false,
      reason: null,
      reasonMessage: "실험적 온디바이스 Web Speech 경로를 사용합니다.",
      probe,
    };
  }

  const reason: WebSpeechFallbackReason = !allowExperimentalOnDeviceWebSpeech
    ? probe.fallbackReason ?? "primary_policy_server_stt"
    : probe.fallbackReason ?? "service_not_allowed";

  if (serverClient) {
    return {
      target: "server-faster-whisper",
      backendId: WEB_SPEECH_PREFERRED_SERVER_BACKEND,
      client: serverClient,
      fellBackToServer: true,
      reason,
      reasonMessage: describeWebSpeechFallbackReason(reason),
      probe,
    };
  }

  return {
    target: "unavailable",
    backendId: "none",
    client: null,
    fellBackToServer: false,
    reason,
    reasonMessage: `${describeWebSpeechFallbackReason(reason)} (서버 STT 클라이언트 미연결)`,
    probe,
  };
}

/**
 * Wrap an optional experimental Web Speech `XRVoiceSTTClient` with automatic fallback to the
 * server `faster-whisper` client whenever Web Speech throws or fails at runtime (e.g.
 * `not-allowed`, `service-not-allowed`, `language-not-supported`, `network`, `audio-capture`).
 */
export function createFallbackSTTClient(params: {
  readonly primaryServerClient: XRVoiceSTTClient;
  readonly webSpeechClient?: XRVoiceSTTClient | null;
  readonly useWebSpeechWhenReady?: boolean;
  readonly probeReport?: WebSpeechProbeReport | null;
  readonly onFallback?: (reason: WebSpeechFallbackReason, error: unknown) => void;
}): XRVoiceSTTClient {
  const {
    primaryServerClient,
    webSpeechClient = null,
    useWebSpeechWhenReady = false,
    probeReport = null,
    onFallback,
  } = params;

  return {
    async transcribe(audio, options) {
      const canTryWebSpeech =
        useWebSpeechWhenReady &&
        webSpeechClient !== null &&
        Boolean(probeReport?.onDeviceReady);

      if (!canTryWebSpeech) {
        return primaryServerClient.transcribe(audio, options);
      }

      try {
        return await webSpeechClient.transcribe(audio, options);
      } catch (err) {
        const rawCode = extractRuntimeErrorCode(err);
        const reason = classifyWebSpeechRuntimeError(rawCode);
        onFallback?.(reason, err);
        return primaryServerClient.transcribe(audio, options);
      }
    },
  };
}
