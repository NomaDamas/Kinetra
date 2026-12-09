import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { XRVoiceAudioSample, XRVoiceSTTClient, XRVoiceTranscript } from "../src/xr/voice/contract.ts";
import {
  classifyWebSpeechRuntimeError,
  createFallbackSTTClient,
  describeWebSpeechFallbackReason,
  probeWebSpeechSupport,
  resolveSTTBackend,
  WEB_SPEECH_DEFAULT_LANGUAGE,
  WEB_SPEECH_PREFERRED_SERVER_BACKEND,
  WEB_SPEECH_UNVERIFIED_TAG,
  type WebSpeechAvailabilityOptions,
  type WebSpeechFallbackReason,
  type WebSpeechProbeEnvironment,
} from "../src/xr/voice/speech-probe.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const RESEARCH_DOC_PATH = resolve(REPO_ROOT, "docs/research/quest-web-speech.md");

const SAMPLE_AUDIO: XRVoiceAudioSample = {
  bytes: new Uint8Array([1, 2, 3, 4]),
  mimeType: "audio/webm;codecs=opus",
  durationS: 1.8,
  sampleRateHz: 16_000,
};

const SERVER_TRANSCRIPT: XRVoiceTranscript = {
  text: "지붕 질량을 2킬로그램으로 바꿔 줘",
  language: "ko",
  durationS: 1.8,
  model: "faster-whisper-small",
};

const WEB_SPEECH_TRANSCRIPT: XRVoiceTranscript = {
  text: "지붕 질량을 2킬로그램으로 바꿔 줘",
  language: "ko-KR",
  durationS: 1.8,
  model: "web-speech-on-device",
};

function makeFakeServerClient(): XRVoiceSTTClient & { calls: number } {
  const client = {
    calls: 0,
    async transcribe(): Promise<XRVoiceTranscript> {
      client.calls += 1;
      return SERVER_TRANSCRIPT;
    },
  };
  return client;
}

class LegacyWebkitSpeechRecognition {
  lang = "";
  continuous = false;
  interimResults = false;
  onerror = null;
  onresult = null;
  start(): void {}
  stop(): void {}
  abort(): void {}
}

function makeModernSpeechRecognitionCtor(params: {
  readonly localStatus: string | Error;
  readonly remoteStatus: string | Error;
  readonly onInstall?: () => Promise<boolean>;
}) {
  const availableCalls: WebSpeechAvailabilityOptions[] = [];
  let startCalls = 0;

  class ModernSpeechRecognition {
    lang = "";
    continuous = false;
    interimResults = false;
    processLocally = false;
    onerror = null;
    onresult = null;

    start(): void {
      startCalls += 1;
    }
    stop(): void {}
    abort(): void {}

    static async available(opts: WebSpeechAvailabilityOptions): Promise<string> {
      availableCalls.push(opts);
      const outcome = opts.processLocally ? params.localStatus : params.remoteStatus;
      if (outcome instanceof Error) {
        throw outcome;
      }
      return outcome;
    }

    static async install(): Promise<boolean> {
      if (params.onInstall) {
        return params.onInstall();
      }
      return false;
    }
  }

  return {
    Ctor: ModernSpeechRecognition,
    availableCalls,
    getStartCalls: () => startCalls,
  };
}

describe("Web Speech API runtime feature probe & faster-whisper fallback (I-01f #495)", () => {
  it("falls back to server faster-whisper when Web Speech API is completely absent", async () => {
    const serverClient = makeFakeServerClient();
    const env: WebSpeechProbeEnvironment = {
      isSecureContext: true,
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 OculusBrowser/40.0 Chrome/138.0 VR Safari/537.36",
    };

    const report = await probeWebSpeechSupport({ env });
    expect(report.lang).toBe(WEB_SPEECH_DEFAULT_LANGUAGE);
    expect(report.hasSpeechRecognition).toBe(false);
    expect(report.hasWebkitSpeechRecognition).toBe(false);
    expect(report.constructorKind).toBe("none");
    expect(report.onDeviceReady).toBe(false);
    expect(report.shouldFallbackToServer).toBe(true);
    expect(report.fallbackReason).toBe("api_absent");
    expect(report.questKoreanAccuracyStatus).toBe(WEB_SPEECH_UNVERIFIED_TAG);

    const resolved = resolveSTTBackend(report, {
      serverClient,
      allowExperimentalOnDeviceWebSpeech: true,
    });
    expect(resolved.target).toBe("server-faster-whisper");
    expect(resolved.backendId).toBe(WEB_SPEECH_PREFERRED_SERVER_BACKEND);
    expect(resolved.fellBackToServer).toBe(true);
    expect(resolved.reason).toBe("api_absent");
    expect(resolved.client).toBe(serverClient);
  });

  it("falls back when running outside a SecureContext even if constructors exist", async () => {
    const { Ctor } = makeModernSpeechRecognitionCtor({
      localStatus: "available",
      remoteStatus: "available",
    });
    const report = await probeWebSpeechSupport({
      env: {
        isSecureContext: false,
        SpeechRecognition: Ctor,
        webkitSpeechRecognition: Ctor,
      },
    });

    expect(report.isSecureContext).toBe(false);
    expect(report.hasSpeechRecognition).toBe(true);
    expect(report.onDeviceReady).toBe(false);
    expect(report.shouldFallbackToServer).toBe(true);
    expect(report.fallbackReason).toBe("insecure_context");
  });

  it("falls back when only legacy webkitSpeechRecognition without processLocally exists (chrome_android/Quest pattern)", async () => {
    const serverClient = makeFakeServerClient();
    const report = await probeWebSpeechSupport({
      env: {
        isSecureContext: true,
        webkitSpeechRecognition: LegacyWebkitSpeechRecognition,
      },
    });

    expect(report.hasSpeechRecognition).toBe(false);
    expect(report.hasWebkitSpeechRecognition).toBe(true);
    expect(report.constructorKind).toBe("webkitSpeechRecognition");
    expect(report.hasProcessLocallyProperty).toBe(false);
    expect(report.hasAvailableStatic).toBe(false);
    expect(report.localAvailability).toBe("unsupported");
    expect(report.onDeviceReady).toBe(false);
    expect(report.shouldFallbackToServer).toBe(true);
    expect(report.fallbackReason).toBe("process_locally_unsupported");

    const resolved = resolveSTTBackend(report, {
      serverClient,
      allowExperimentalOnDeviceWebSpeech: true,
    });
    expect(resolved.target).toBe("server-faster-whisper");
    expect(resolved.reason).toBe("process_locally_unsupported");
  });

  it("falls back cleanly when local ko-KR language pack is downloadable (not installed) without invoking install() or start()", async () => {
    const installSpy = vi.fn(async () => true);
    const { Ctor, availableCalls, getStartCalls } = makeModernSpeechRecognitionCtor({
      localStatus: "downloadable",
      remoteStatus: "available",
      onInstall: installSpy,
    });

    const report = await probeWebSpeechSupport({
      env: {
        isSecureContext: true,
        SpeechRecognition: Ctor,
        webkitSpeechRecognition: Ctor,
      },
      lang: "ko-KR",
    });

    expect(report.sameConstructor).toBe(true);
    expect(report.hasProcessLocallyProperty).toBe(true);
    expect(report.hasAvailableStatic).toBe(true);
    expect(report.hasInstallStatic).toBe(true);
    expect(report.localAvailability).toBe("downloadable");
    expect(report.remoteAvailability).toBe("available");
    expect(report.onDeviceReady).toBe(false);
    expect(report.shouldFallbackToServer).toBe(true);
    expect(report.fallbackReason).toBe("on_device_not_installed");

    expect(availableCalls).toEqual([
      { langs: ["ko-KR"], processLocally: true },
      { langs: ["ko-KR"], processLocally: false },
    ]);
    expect(installSpy).not.toHaveBeenCalled();
    expect(getStartCalls()).toBe(0);
  });

  it("falls back when microphone permission is explicitly denied even if on-device model is available", async () => {
    const { Ctor } = makeModernSpeechRecognitionCtor({
      localStatus: "available",
      remoteStatus: "available",
    });
    const report = await probeWebSpeechSupport({
      env: {
        isSecureContext: true,
        SpeechRecognition: Ctor,
        permissions: {
          query: async () => ({ state: "denied" }),
        },
      },
    });

    expect(report.microphonePermission).toBe("denied");
    expect(report.onDeviceReady).toBe(false);
    expect(report.shouldFallbackToServer).toBe(true);
    expect(report.fallbackReason).toBe("permission_denied");
  });

  it("keeps server faster-whisper as the default primary path per I-01a even when on-device Web Speech is ready", async () => {
    const serverClient = makeFakeServerClient();
    const webSpeechClient: XRVoiceSTTClient = {
      transcribe: vi.fn(async () => WEB_SPEECH_TRANSCRIPT),
    };
    const { Ctor } = makeModernSpeechRecognitionCtor({
      localStatus: "available",
      remoteStatus: "available",
    });

    const report = await probeWebSpeechSupport({
      env: {
        isSecureContext: true,
        userAgent: "Mozilla/5.0 (Quest 3) OculusBrowser/157.0",
        SpeechRecognition: Ctor,
        permissions: { query: async () => ({ state: "granted" }) },
      },
    });

    expect(report.onDeviceReady).toBe(true);
    expect(report.shouldFallbackToServer).toBe(false);
    expect(report.fallbackReason).toBeNull();
    expect(report.questKoreanAccuracyStatus).toBe(WEB_SPEECH_UNVERIFIED_TAG);

    // Default policy (I-01a): server faster-whisper remains primary.
    const defaultResolved = resolveSTTBackend(report, { serverClient, webSpeechClient });
    expect(defaultResolved.target).toBe("server-faster-whisper");
    expect(defaultResolved.client).toBe(serverClient);
    expect(defaultResolved.reason).toBe("primary_policy_server_stt");

    // Explicit opt-in uses on-device Web Speech only when ready + adapter supplied.
    const optInResolved = resolveSTTBackend(report, {
      serverClient,
      webSpeechClient,
      allowExperimentalOnDeviceWebSpeech: true,
    });
    expect(optInResolved.target).toBe("web-speech-on-device");
    expect(optInResolved.client).toBe(webSpeechClient);
    expect(optInResolved.fellBackToServer).toBe(false);
  });

  it("uses runtime feature detection only and never branches on User-Agent strings", async () => {
    const { Ctor } = makeModernSpeechRecognitionCtor({
      localStatus: "unavailable",
      remoteStatus: "unavailable",
    });

    const questUaReport = await probeWebSpeechSupport({
      env: {
        isSecureContext: true,
        userAgent: "Mozilla/5.0 (X11; Linux x86_64; Quest 3) OculusBrowser/157.0 Chrome/157.0 VR",
        SpeechRecognition: Ctor,
      },
    });
    const desktopUaReport = await probeWebSpeechSupport({
      env: {
        isSecureContext: true,
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/145.0.0.0 Safari/537.36",
        SpeechRecognition: Ctor,
      },
    });

    expect(questUaReport.fallbackReason).toBe("on_device_unavailable");
    expect(desktopUaReport.fallbackReason).toBe("on_device_unavailable");
    expect(questUaReport.onDeviceReady).toBe(desktopUaReport.onDeviceReady);
    expect(questUaReport.shouldFallbackToServer).toBe(desktopUaReport.shouldFallbackToServer);
  });

  it("handles constructor throws and available() rejections without throwing", async () => {
    class ThrowingSpeechRecognition {
      constructor() {
        throw new Error("blocked by policy");
      }
    }

    const ctorFail = await probeWebSpeechSupport({
      env: {
        isSecureContext: true,
        SpeechRecognition: ThrowingSpeechRecognition,
      },
    });
    expect(ctorFail.fallbackReason).toBe("constructor_failed");
    expect(ctorFail.shouldFallbackToServer).toBe(true);
    expect(ctorFail.errors.length).toBeGreaterThan(0);

    const { Ctor: RejectingCtor } = makeModernSpeechRecognitionCtor({
      localStatus: new Error("InvalidStateError"),
      remoteStatus: new Error("InvalidStateError"),
    });
    const availFail = await probeWebSpeechSupport({
      env: {
        isSecureContext: true,
        SpeechRecognition: RejectingCtor,
      },
    });
    expect(availFail.localAvailability).toBe("error");
    expect(availFail.fallbackReason).toBe("probe_error");
    expect(availFail.shouldFallbackToServer).toBe(true);
  });

  it("automatically falls back to server faster-whisper when Web Speech fails at runtime", async () => {
    const serverClient = makeFakeServerClient();
    const fallbackEvents: WebSpeechFallbackReason[] = [];

    const { Ctor } = makeModernSpeechRecognitionCtor({
      localStatus: "available",
      remoteStatus: "available",
    });
    const readyProbe = await probeWebSpeechSupport({
      env: { isSecureContext: true, SpeechRecognition: Ctor },
    });

    const failingWebSpeech: XRVoiceSTTClient = {
      async transcribe() {
        throw { error: "service-not-allowed", message: "blocked in Quest Browser" };
      },
    };

    const client = createFallbackSTTClient({
      primaryServerClient: serverClient,
      webSpeechClient: failingWebSpeech,
      useWebSpeechWhenReady: true,
      probeReport: readyProbe,
      onFallback: (reason) => fallbackEvents.push(reason),
    });

    const transcript = await client.transcribe(SAMPLE_AUDIO, { language: "ko" });
    expect(transcript).toEqual(SERVER_TRANSCRIPT);
    expect(serverClient.calls).toBe(1);
    expect(fallbackEvents).toEqual(["service_not_allowed"]);

    expect(classifyWebSpeechRuntimeError("not-allowed")).toBe("permission_denied");
    expect(classifyWebSpeechRuntimeError("language-not-supported")).toBe("language_not_supported");
    expect(classifyWebSpeechRuntimeError("network")).toBe("network_error");
    expect(classifyWebSpeechRuntimeError("audio-capture")).toBe("audio_capture_error");
    expect(classifyWebSpeechRuntimeError("unknown-code")).toBe("probe_error");
    expect(describeWebSpeechFallbackReason("service_not_allowed")).toContain("faster-whisper");
  });

  it("documents primary sources and preserves [확인 필요] honesty for unmeasured Quest hardware WER", () => {
    const doc = readFileSync(RESEARCH_DOC_PATH, "utf-8");
    expect(doc).toContain("developers.meta.com/vr/documentation/web/browser-specs/");
    expect(doc).toContain("developers.meta.com/vr/documentation/android-apps/speech-recognition/");
    expect(doc).toContain("developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition");
    expect(doc).toContain("chromium.org/developers/how-tos/api-keys/");
    expect(doc).toContain(WEB_SPEECH_UNVERIFIED_TAG);
    expect(doc).toContain("faster-whisper");
  });
});
