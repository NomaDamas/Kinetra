import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BodyPose, Frame, Quaternion } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import { HaloCaptionGenerator } from "../src/halo/captions.ts";
import { HaloEditor } from "../src/halo/editor/index.ts";
import {
  auditHaloNarrationScript,
  buildNarrationScriptFromCaptions,
  computeSuggestedFitRate,
  DISALLOWED_TTS_LICENSES,
  estimateNarrationDurationS,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_TTS_HONESTY_COPY,
  HALO_TTS_LANGUAGE_LABELS,
  HALO_TTS_LANGUAGES,
  HALO_TTS_LICENSE_LEDGER,
  HALO_TTS_PARAM_BOUNDS,
  HALO_TTS_PLAYBACK_STATES,
  HALO_TTS_SCHEMA_VERSION,
  HaloTtsError,
  HaloTTSNarrator,
  MandatoryNarrationError,
  selectBestTtsVoice,
  validateTtsLanguage,
  validateTtsLicenseRecord,
  WEB_SPEECH_API_LICENSE_RECORD,
  type HaloKeyAssumption,
  type HaloRecordedAttempt,
  type HaloTtsLicenseRecord,
  type HaloTtsNarratorSnapshot,
  type HaloVerdictContext,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
  type SpeechSynthesisVoiceLike,
} from "../src/halo/tts.ts";
import type { Sha256Digest } from "../src/skins/hash.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "../..");

function quatFromZ(angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

function makeTrajectory(runId: string, frameCount = 11, dtS = 0.2): Frame[] {
  const frames: Frame[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const t = Math.round(i * dtS * 1e9) / 1e9;
    const pose: BodyPose = {
      body: "chassis",
      position: { x: t * 1.4, y: 0, z: 0.4 + Math.max(0, Math.sin(t)) * 0.15 },
      orientation: quatFromZ(t * 0.2),
    };
    frames.push({
      type: "frame",
      run_id: runId,
      tick: i * 10,
      sim_time_s: t,
      poses: [pose],
      events: [],
    });
  }
  return frames;
}

function makeAttempts(): HaloRecordedAttempt[] {
  return [
    {
      runId: "run-fail-1",
      label: "시도 1",
      outcome: "failure",
      failureCause: "propellant_depleted",
      failureTimeS: 2.4,
      frames: makeTrajectory("run-fail-1"),
    },
    {
      runId: "run-fail-2",
      label: "시도 2",
      outcome: "failure",
      failureCause: "overturn",
      failureTimeS: 3.1,
      frames: makeTrajectory("run-fail-2"),
    },
    {
      runId: "run-ok-3",
      label: "시도 3",
      outcome: "success",
      frames: makeTrajectory("run-ok-3"),
    },
  ];
}

const GALLERY_ASSUMPTIONS: readonly HaloKeyAssumption[] = [
  {
    id: "nozzle_thrust",
    label: "노즐당 추력",
    valueText: "8",
    unit: "kN",
    badge: "declared",
    modifier: "카탈로그 밖",
  },
  {
    id: "thrust_noise",
    label: "추력 잡음",
    valueText: "없음",
    badge: "default",
  },
];

const FEASIBLE_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "FEASIBLE_FOUND",
  pSuccess: 0.152,
  ciLow: 0.123,
  ciHigh: 0.186,
  sampleCount: 500,
  keyAssumptions: GALLERY_ASSUMPTIONS,
  sensitivityTop: "노즐별 추력 잡음 ±10%",
};

const INFEASIBLE_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "INFEASIBLE_NECESSARY_CONDITION",
  violatedCondition: "추력 대 중량비 < 1",
  marginText: "여유 -0.18 (시뮬)",
  probabilityReason: "필요조건 위반으로 몬테카를로 미실행",
  sensitivityReason: "확률 미산출 상태",
  keyAssumptions: GALLERY_ASSUMPTIONS,
};

const NOT_FOUND_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "NOT_FOUND_IN_BUDGET",
  budgetSummary: "탐색 200회 · 60 s",
  probabilityReason: "성공 궤적 미발견",
  sensitivityReason: "성공 궤적 미발견",
  keyAssumptions: GALLERY_ASSUMPTIONS,
};

const OUT_OF_MODEL_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "OUT_OF_MODEL",
  phenomenon: "초음속 유동 압축성",
  probabilityReason: "모델 범위 밖 현상",
  sensitivityReason: "모델 범위 밖 현상",
  keyAssumptions: GALLERY_ASSUMPTIONS,
};

const SAMPLE_VOICES: readonly SpeechSynthesisVoiceLike[] = [
  { voiceURI: "ko-cloud", name: "Korean Cloud", lang: "ko-KR", localService: false, default: false },
  { voiceURI: "ko-local", name: "Yuna Local", lang: "ko-KR", localService: true, default: true },
  { voiceURI: "en-gb", name: "Daniel", lang: "en-GB", localService: true, default: false },
  { voiceURI: "en-us-local", name: "Samantha", lang: "en-US", localService: true, default: true },
];

/** Deterministic in-memory SpeechSynthesis harness for testing Web Speech API playback controls. */
class FakeSpeechSynthesis implements SpeechSynthesisLike {
  speaking = false;
  paused = false;
  pending = false;
  readonly spoken: SpeechSynthesisUtteranceLike[] = [];
  cancelCalls = 0;
  pauseCalls = 0;
  resumeCalls = 0;
  private readonly voices: readonly SpeechSynthesisVoiceLike[];
  private active: SpeechSynthesisUtteranceLike | null = null;

  constructor(voices: readonly SpeechSynthesisVoiceLike[] = SAMPLE_VOICES) {
    this.voices = voices;
  }

  speak(utterance: SpeechSynthesisUtteranceLike): void {
    this.spoken.push(utterance);
    this.active = utterance;
    this.speaking = true;
    this.paused = false;
    utterance.onstart?.({ type: "start" });
  }

  cancel(): void {
    this.cancelCalls += 1;
    const prev = this.active;
    this.active = null;
    this.speaking = false;
    this.paused = false;
    this.pending = false;
    prev?.onerror?.({ error: "canceled" });
  }

  pause(): void {
    this.pauseCalls += 1;
    if (this.speaking && !this.paused) {
      this.paused = true;
      this.active?.onpause?.({ type: "pause" });
    }
  }

  resume(): void {
    this.resumeCalls += 1;
    if (this.paused) {
      this.paused = false;
      this.active?.onresume?.({ type: "resume" });
    }
  }

  getVoices(): readonly SpeechSynthesisVoiceLike[] {
    return this.voices;
  }

  finishCurrent(): void {
    const current = this.active;
    if (!current) return;
    this.active = null;
    this.speaking = false;
    this.paused = false;
    current.onend?.({ type: "end" });
  }

  failCurrent(errorCode: string): void {
    const current = this.active;
    if (!current) return;
    this.active = null;
    this.speaking = false;
    this.paused = false;
    current.onerror?.({ error: errorCode });
  }
}

describe("H-02c HaloTTSNarrator optional defaults, license ledger, and configuration", () => {
  it("starts disabled by default (SC-08 S10), records V5 license metadata, and rejects disallowed licenses", () => {
    const synth = new FakeSpeechSynthesis();
    const narrator = new HaloTTSNarrator({ synthesis: synth });
    const snap = narrator.getSnapshot();

    expect(HALO_TTS_SCHEMA_VERSION).toBe(1);
    expect(HALO_TTS_LANGUAGES).toEqual(["ko-KR", "en-US"]);
    expect(HALO_TTS_LANGUAGE_LABELS["ko-KR"]).toContain("한국어");
    expect(HALO_TTS_PLAYBACK_STATES).toContain("unavailable");

    expect(narrator.isEnabled()).toBe(false);
    expect(narrator.isSupported()).toBe(true);
    expect(snap.enabled).toBe(false);
    expect(snap.playbackState).toBe("idle");
    expect(snap.statusNotice).toBe(HALO_TTS_HONESTY_COPY.defaultDisabledNotice);
    expect(snap.config.provenance).toEqual({
      rate: "default",
      pitch: "default",
      volume: "default",
      language: "default",
    });

    // V5 license record present & verified
    expect(HALO_TTS_LICENSE_LEDGER).toContain(WEB_SPEECH_API_LICENSE_RECORD);
    expect(snap.license.modelId).toBe("w3c-web-speech-api");
    expect(snap.license.spdxId).toBe("W3C-20150513");
    expect(snap.license.verified).toBe(true);
    expect(snap.licenseBadgeLabel).toContain(HALO_TTS_HONESTY_COPY.licenseRecordedBadge);

    // Calling play() while disabled throws TTS_DISABLED
    expect(() => narrator.play()).toThrowError(HaloTtsError);
    try {
      narrator.play();
    } catch (err) {
      expect((err as HaloTtsError).code).toBe("TTS_DISABLED");
    }

    // Disallowed copyleft licenses (e.g., AGPL ChatTTS) are rejected
    const agplModel: HaloTtsLicenseRecord = {
      ...WEB_SPEECH_API_LICENSE_RECORD,
      modelId: "chat-tts-agpl",
      modelName: "ChatTTS",
      spdxId: "AGPL-3.0-only",
      verified: true,
    };
    expect(DISALLOWED_TTS_LICENSES).toContain("AGPL-3.0");
    expect(() => validateTtsLicenseRecord(agplModel)).toThrowError(HaloTtsError);
    expect(() => new HaloTTSNarrator({ licenseRecord: agplModel })).toThrowError(HaloTtsError);

    // Unverified license rejected
    const unverifiedModel: HaloTtsLicenseRecord = {
      ...WEB_SPEECH_API_LICENSE_RECORD,
      modelId: "custom-tts",
      spdxId: "MIT",
      verified: false,
    };
    expect(() => validateTtsLicenseRecord(unverifiedModel)).toThrowError(HaloTtsError);
  });

  it("validates language, rate, pitch, and volume bounds and updates V5 provenance", () => {
    const synth = new FakeSpeechSynthesis();
    const narrator = new HaloTTSNarrator({ synthesis: synth });

    expect(validateTtsLanguage("ko-KR")).toBe("ko-KR");
    expect(validateTtsLanguage("en-US")).toBe("en-US");
    expect(() => validateTtsLanguage("ja-JP")).toThrowError(HaloTtsError);

    narrator.setRate(1.25);
    narrator.setPitch(1.1);
    narrator.setVolume(0.8);
    narrator.setLanguage("en-US");

    const cfg = narrator.getConfig();
    expect(cfg.rate).toBe(1.25);
    expect(cfg.pitch).toBe(1.1);
    expect(cfg.volume).toBe(0.8);
    expect(cfg.language).toBe("en-US");
    expect(cfg.provenance).toEqual({
      rate: "declared",
      pitch: "declared",
      volume: "declared",
      language: "declared",
    });

    expect(() => narrator.setRate(HALO_TTS_PARAM_BOUNDS.minRate - 0.1)).toThrowError(HaloTtsError);
    expect(() => narrator.setRate(HALO_TTS_PARAM_BOUNDS.maxRate + 0.1)).toThrowError(HaloTtsError);
    expect(() => narrator.setPitch(3.0)).toThrowError(HaloTtsError);
    expect(() => narrator.setVolume(-0.1)).toThrowError(HaloTtsError);
    expect(() => narrator.setVolume(Number.NaN)).toThrowError(HaloTtsError);
  });
});

describe("H-02c V1 honesty narration scripts across all verdict states", () => {
  it("generates deterministic 4-segment narration for FEASIBLE_FOUND with p_success, CI, n, assumptions, sample-of-many, and L3", () => {
    const synth = new FakeSpeechSynthesis();
    const narrator = new HaloTTSNarrator({ synthesis: synth });
    const editor = new HaloEditor({
      projectName: "달 로버 1호",
      planet: "moon",
      questionText: "이 로버가 달에서 20도 경사를 오를 수 있는가?",
      verdict: FEASIBLE_VERDICT,
      attempts: makeAttempts(),
      selectedAttemptRunIds: ["run-ok-3"], // omit failed attempts -> E2 end-card count locked
    });

    const scriptA = narrator.loadFromEditor(editor);
    const scriptB = narrator.loadFromEditor(editor);

    expect(scriptA.contentHash).toBe(scriptB.contentHash);
    expect(scriptA.cues.map((c) => c.segmentId)).toEqual([...HALO_SEGMENT_IDS]);
    expect(scriptA.audit.valid).toBe(true);
    expect(scriptA.audit.hasMandatoryHonestyClauses).toBe(true);
    expect(scriptA.audit.licenseVerified).toBe(true);
    expect(scriptA.audit.v4TrajectoryValid).toBe(true);

    const attemptCue = scriptA.cues.find((c) => c.segmentId === "attempt")!;
    const verdictCue = scriptA.cues.find((c) => c.segmentId === "verdict_reveal")!;
    const endCardCue = scriptA.cues.find((c) => c.segmentId === "end_card")!;

    // Attempt carries "표본 중 하나"
    expect(attemptCue.text).toContain(HALO_HONESTY_COPY.sampleOfMany);
    expect(attemptCue.locked).toBe(true);

    // Verdict reveal carries p_success, 95% CI, sampleCount, key assumption with V5 badge, and L3
    expect(verdictCue.text).toContain("15.2%");
    expect(verdictCue.text).toContain("12.3%");
    expect(verdictCue.text).toContain("18.6%");
    expect(verdictCue.text).toContain("500");
    expect(verdictCue.text).toContain("노즐당 추력 8 kN");
    expect(verdictCue.text).toContain("카탈로그 밖");
    expect(verdictCue.text).toContain("사용자 선언");
    expect(verdictCue.text).toContain(HALO_HONESTY_COPY.l3Empty);
    expect(verdictCue.locked).toBe(true);

    // End card carries E2 attempt count + L3
    expect(endCardCue.text).toContain("성공 1 / 전체 3");
    expect(endCardCue.text).toContain("영상에는 1건만 있음");
    expect(endCardCue.text).toContain(HALO_HONESTY_COPY.l3Empty);
    expect(endCardCue.locked).toBe(true);

    // Mandatory segments cannot be silenced
    expect(() => narrator.assertCanSilenceSegment("verdict_reveal")).toThrowError(
      MandatoryNarrationError,
    );
    expect(() => narrator.assertCanSilenceSegment("end_card")).toThrowError(
      MandatoryNarrationError,
    );
    // Editable question segment when verdict is valid is not locked
    expect(() => narrator.assertCanSilenceSegment("question")).not.toThrow();
  });

  it("embeds '판정 없음: 1회 실행' with zero fabricated probabilities when verdict is absent (none)", () => {
    const gen = new HaloCaptionGenerator();
    const track = gen.generate({
      projectName: "미리보기 로버",
      planet: "mars",
      verdict: { kind: "none" },
      attempts: makeAttempts(),
      selectedAttemptRunIds: ["run-ok-3"],
    });

    const script = buildNarrationScriptFromCaptions(track, { language: "ko-KR" });
    expect(script.audit.valid).toBe(true);
    expect(script.evidenceLevel).toBe("L1");

    for (const cue of script.cues) {
      expect(cue.text).toContain(HALO_HONESTY_COPY.noVerdict);
      expect(cue.locked).toBe(true);
    }
    const verdictCue = script.cues.find((c) => c.segmentId === "verdict_reveal")!;
    expect(verdictCue.text).not.toMatch(/\d+(?:\.\d+)?%/);
    expect(verdictCue.text).toContain(HALO_HONESTY_COPY.l3Empty);

    // Also verify English rendering preserves no-verdict honesty with zero fabricated percentages
    const enScript = buildNarrationScriptFromCaptions(track, { language: "en-US" });
    expect(enScript.audit.valid).toBe(true);
    const enVerdictCue = enScript.cues.find((c) => c.segmentId === "verdict_reveal")!;
    expect(enVerdictCue.text).toContain(HALO_TTS_HONESTY_COPY.enNoVerdict);
    expect(enVerdictCue.text).toContain(HALO_TTS_HONESTY_COPY.enL3Empty);
    expect(enVerdictCue.text).not.toMatch(/\b\d+(?:\.\d+)?\s*(%|percent)\b/i);
  });

  it("handles invalidated verdicts and all three non-FEASIBLE asymmetric verdict codes honestly", () => {
    const gen = new HaloCaptionGenerator();
    const attempts = makeAttempts();

    // Invalid verdict
    const invalidTrack = gen.generate({
      verdict: { kind: "invalid", previousCode: "FEASIBLE_FOUND", reason: "설계 변경" },
      attempts,
    });
    const invalidScript = buildNarrationScriptFromCaptions(invalidTrack);
    expect(invalidScript.audit.valid).toBe(true);
    expect(invalidScript.cues.find((c) => c.segmentId === "verdict_reveal")!.text).toContain(
      HALO_HONESTY_COPY.invalidVerdict,
    );

    // INFEASIBLE_NECESSARY_CONDITION
    const infeasibleTrack = gen.generate({ verdict: INFEASIBLE_VERDICT, attempts });
    const infeasibleScript = buildNarrationScriptFromCaptions(infeasibleTrack);
    const infeasibleText = infeasibleScript.cues.find((c) => c.segmentId === "verdict_reveal")!.text;
    expect(infeasibleScript.audit.valid).toBe(true);
    expect(infeasibleText).toContain(HALO_HONESTY_COPY.infeasibleSummary);
    expect(infeasibleText).toContain(HALO_HONESTY_COPY.probabilityNotComputed);
    expect(infeasibleText).toContain(HALO_HONESTY_COPY.sensitivityNotComputed);

    // NOT_FOUND_IN_BUDGET
    const notFoundTrack = gen.generate({ verdict: NOT_FOUND_VERDICT, attempts });
    const notFoundScript = buildNarrationScriptFromCaptions(notFoundTrack);
    const notFoundText = notFoundScript.cues.find((c) => c.segmentId === "verdict_reveal")!.text;
    expect(notFoundScript.audit.valid).toBe(true);
    expect(notFoundText).toContain(HALO_HONESTY_COPY.notFoundSummary);
    expect(notFoundText).toContain(HALO_HONESTY_COPY.probabilityNotComputed);

    // OUT_OF_MODEL
    const outTrack = gen.generate({ verdict: OUT_OF_MODEL_VERDICT, attempts });
    const outScript = buildNarrationScriptFromCaptions(outTrack);
    const outText = outScript.cues.find((c) => c.segmentId === "verdict_reveal")!.text;
    expect(outScript.audit.valid).toBe(true);
    expect(outText).toContain(HALO_HONESTY_COPY.outOfModel);
    expect(outText).toContain(HALO_HONESTY_COPY.probabilityNotComputed);
  });

  it("rejects forbidden V1 marketing phrases in custom question narration and flags tampered scripts in audit", () => {
    const narrator = new HaloTTSNarrator({ synthesis: new FakeSpeechSynthesis() });
    narrator.loadFromInput({
      projectName: "테스트 차량",
      planet: "earth",
      verdict: FEASIBLE_VERDICT,
      attempts: makeAttempts(),
    });

    expect(() => narrator.setQuestionNarration("이 차량은 현실과 동일하게 성공 확인 보장")).toThrowError(
      HaloTtsError,
    );

    const updated = narrator.setQuestionNarration("지구 평지에서 4륜차가 30미터를 주행할 수 있을까?");
    expect(updated.cues[0]!.customized).toBe(true);
    expect(updated.cues[0]!.text).toContain("30미터");
    expect(updated.audit.valid).toBe(true);

    // Direct audit catches stripped mandatory clause
    const tamperedScript = {
      ...updated,
      cues: updated.cues.map((c) =>
        c.segmentId === "verdict_reveal" ? { ...c, text: "짧은 요약" } : c,
      ),
    };
    const reAudit = auditHaloNarrationScript(tamperedScript);
    expect(reAudit.valid).toBe(false);
    expect(reAudit.hasMandatoryHonestyClauses).toBe(false);
  });
});

describe("H-02c segment timing alignment, language/voice selection, and Web Speech playback controls", () => {
  it("estimates spoken duration, detects segment overruns (SC-08 S10), and suggests a fitting rate", () => {
    const gen = new HaloCaptionGenerator();
    // Deliberately short verdict_reveal segment (2.0 s) so verbose narration overruns at 1.0x
    const track = gen.generate({
      projectName: "경사 로버",
      planet: "moon",
      verdict: FEASIBLE_VERDICT,
      attempts: makeAttempts(),
      segmentDurationsS: { question: 5.0, attempt: 12.0, verdict_reveal: 2.0, end_card: 4.0 },
    });

    const slowScript = buildNarrationScriptFromCaptions(track, { language: "ko-KR", rate: 1.0 });
    const verdictCue = slowScript.cues.find((c) => c.segmentId === "verdict_reveal")!;
    expect(verdictCue.durationEstimateBadge).toBe("estimate");
    expect(verdictCue.estimatedDurationS).toBeGreaterThan(2.0);
    expect(verdictCue.overrunsSegment).toBe(true);
    expect(verdictCue.overrunS).toBeGreaterThan(0);
    expect(verdictCue.overrunNotice).toContain(HALO_TTS_HONESTY_COPY.overrunNotice);
    expect(slowScript.audit.overrunSegmentIds).toContain("verdict_reveal");

    // Faster rate lowers estimated duration
    const fasterDur = estimateNarrationDurationS(verdictCue.text, "ko-KR", 2.0);
    expect(fasterDur).toBeLessThan(verdictCue.estimatedDurationS);

    const suggested = computeSuggestedFitRate("짧은 문장입니다", "ko-KR", 10.0);
    expect(suggested).toBe(HALO_TTS_PARAM_BOUNDS.defaultRate);
  });

  it("selects voices by explicit URI, exact BCP-47 locale, and language subtag with localService priority", () => {
    expect(selectBestTtsVoice(SAMPLE_VOICES, "ko-KR")?.voiceURI).toBe("ko-local");
    expect(selectBestTtsVoice(SAMPLE_VOICES, "ko-KR", "ko-cloud")?.voiceURI).toBe("ko-cloud");
    expect(selectBestTtsVoice(SAMPLE_VOICES, "en-US")?.voiceURI).toBe("en-us-local");
    // Fallback to subtag when exact locale absent
    const gbOnly = SAMPLE_VOICES.filter((v) => v.lang === "en-GB");
    expect(selectBestTtsVoice(gbOnly, "en-US")?.voiceURI).toBe("en-gb");
    expect(selectBestTtsVoice([], "ko-KR")).toBeNull();
  });

  it("drives sequential play, pause, resume, stop, playSegment, language switching, and error handling via SpeechSynthesis", () => {
    const synth = new FakeSpeechSynthesis();
    const narrator = new HaloTTSNarrator({ synthesis: synth });
    const observedStates: string[] = [];
    const unsubscribe = narrator.subscribe((s: HaloTtsNarratorSnapshot) => {
      observedStates.push(`${s.playbackState}:${s.activeSegmentId ?? "none"}`);
    });

    narrator.loadFromInput({
      projectName: "화성 드론",
      planet: "mars",
      verdict: FEASIBLE_VERDICT,
      attempts: makeAttempts(),
    });
    narrator.enable();

    // Play full 4-segment sequence
    const started = narrator.play();
    expect(started.playbackState).toBe("playing");
    expect(started.activeSegmentId).toBe("question");
    expect(synth.spoken).toHaveLength(1);
    expect(synth.spoken[0]!.lang).toBe("ko-KR");
    expect(synth.spoken[0]!.voice?.voiceURI).toBe("ko-local");

    // Pause and resume mid-segment
    const paused = narrator.pause();
    expect(paused.playbackState).toBe("paused");
    expect(synth.pauseCalls).toBe(1);

    const resumed = narrator.resume();
    expect(resumed.playbackState).toBe("playing");
    expect(synth.resumeCalls).toBe(1);

    // Advance through all 4 segments
    synth.finishCurrent(); // question -> attempt
    expect(narrator.getSnapshot().activeSegmentId).toBe("attempt");
    synth.finishCurrent(); // attempt -> verdict_reveal
    expect(narrator.getSnapshot().activeSegmentId).toBe("verdict_reveal");
    synth.finishCurrent(); // verdict_reveal -> end_card
    expect(narrator.getSnapshot().activeSegmentId).toBe("end_card");
    synth.finishCurrent(); // end_card -> completed

    const done = narrator.getSnapshot();
    expect(done.playbackState).toBe("completed");
    expect(done.activeSegmentId).toBeNull();
    expect(done.completedSegmentIds).toEqual([...HALO_SEGMENT_IDS]);
    expect(synth.spoken).toHaveLength(4);

    // Playhead lookup matches segment timestamps
    expect(narrator.getCueAtTime(1.0)?.segmentId).toBe("question");
    expect(narrator.getCueAtTime(7.0)?.segmentId).toBe("attempt");
    expect(narrator.getCueAtTime(18.0)?.segmentId).toBe("verdict_reveal");
    expect(narrator.getCueAtTime(24.0)?.segmentId).toBe("end_card");

    // Switch language to en-US, preview single segment, and verify stop() cancels cleanly
    narrator.setLanguage("en-US");
    expect(narrator.getScript()?.language).toBe("en-US");
    expect(narrator.getActiveVoice()?.voiceURI).toBe("en-us-local");

    narrator.playSegment("verdict_reveal");
    expect(narrator.getSnapshot().activeSegmentId).toBe("verdict_reveal");
    expect(synth.spoken.at(-1)!.lang).toBe("en-US");
    const stopped = narrator.stop();
    expect(stopped.playbackState).toBe("stopped");
    expect(stopped.activeSegmentId).toBeNull();

    // Synthesis error transitions cleanly to error state
    narrator.playSegment("question");
    synth.failCurrent("audio-busy");
    const errored = narrator.getSnapshot();
    expect(errored.playbackState).toBe("error");
    expect(errored.lastError).toContain("audio-busy");

    // Disabling clears error and stops active speech
    narrator.disable();
    expect(narrator.isEnabled()).toBe(false);
    expect(observedStates.length).toBeGreaterThan(5);
    unsubscribe();
    narrator.dispose();
  });

  it("degrades gracefully when window.speechSynthesis is unavailable (headless / SSR)", () => {
    const narrator = new HaloTTSNarrator({ synthesis: null });
    expect(narrator.isSupported()).toBe(false);
    expect(narrator.getAvailableVoices()).toEqual([]);
    expect(narrator.getActiveVoice()).toBeNull();

    const script = narrator.loadFromInput({
      projectName: "헤드리스 테스트",
      planet: "earth",
      verdict: FEASIBLE_VERDICT,
      attempts: makeAttempts(),
    });
    expect(script.audit.valid).toBe(true);

    narrator.enable();
    const snap = narrator.play();
    expect(snap.playbackState).toBe("unavailable");
    expect(snap.statusNotice).toBe(HALO_TTS_HONESTY_COPY.unsupportedNotice);
    expect(narrator.pause().playbackState).toBe("unavailable");
    expect(narrator.resume().playbackState).toBe("unavailable");
    expect(narrator.stop().playbackState).toBe("unavailable");
  });
});

describe("H-02c V4 read-only trajectory integrity & V5 literal hygiene", () => {
  it("never mutates recorded trajectories and blocks narration if baseline trajectory hashes mismatch", () => {
    const attempts = makeAttempts();
    const beforeHashes = attempts.map((a) => computeTrajectoryHash(a.frames));
    const narrator = new HaloTTSNarrator({ synthesis: new FakeSpeechSynthesis() });

    const script = narrator.loadFromInput({
      projectName: "V4 무결성 검증",
      planet: "moon",
      verdict: FEASIBLE_VERDICT,
      attempts,
    });
    const afterHashes = attempts.map((a) => computeTrajectoryHash(a.frames));
    expect(afterHashes).toEqual(beforeHashes);
    expect(script.trajectoryAudit.valid).toBe(true);

    // Tampered baseline hash -> HaloTtsError(TRAJECTORY_HASH_MISMATCH)
    const tamperedHash: Sha256Digest = `sha256:${"0".repeat(64)}`;
    expect(() =>
      narrator.loadFromInput({
        projectName: "V4 변조 감지",
        planet: "moon",
        verdict: FEASIBLE_VERDICT,
        attempts,
        baselineTrajectoryHashes: { "run-ok-3": tamperedHash },
      }),
    ).toThrowError(HaloTtsError);

    try {
      narrator.loadFromInput({
        projectName: "V4 변조 감지",
        planet: "moon",
        verdict: FEASIBLE_VERDICT,
        attempts,
        baselineTrajectoryHashes: { "run-ok-3": tamperedHash },
      });
    } catch (err) {
      expect((err as HaloTtsError).code).toBe("TRAJECTORY_HASH_MISMATCH");
    }
  });

  it("contains zero hardcoded planet gravity or liquid density literals in src/halo/tts.ts", () => {
    const source = readFileSync(join(STUDIO_DIR, "src/halo/tts.ts"), "utf-8");
    const bodies = ["earth", "mars", "moon"].map((name) =>
      JSON.parse(readFileSync(join(REPO_ROOT, `data/bodies/${name}.json`), "utf-8")),
    );
    const liquids = ["freshwater", "seawater"].map((name) =>
      JSON.parse(readFileSync(join(REPO_ROOT, `data/liquids/${name}.json`), "utf-8")),
    );

    const gravities: number[] = bodies.map((b) => b.gravity.value);
    const densities: number[] = liquids.map((l) => l.density.value);

    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "")
      .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, "");

    const numRe = /\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g;
    for (const match of codeOnly.matchAll(numRe)) {
      const value = Number(match[1]);
      if (!Number.isFinite(value)) continue;
      for (const g of gravities) {
        expect(
          Math.abs(value - g) / g < 0.015,
          `Found gravity-like literal ${match[1]} near ${g}`,
        ).toBe(false);
      }
      for (const rho of densities) {
        expect(
          Math.abs(value - rho) / rho < 0.003,
          `Found liquid-density-like literal ${match[1]} near ${rho}`,
        ).toBe(false);
      }
    }
  });
});
