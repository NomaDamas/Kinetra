import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Frame, PlatformTag, Project } from "@kinetra/schemas";
import { describe, expect, it, vi } from "vitest";
import {
  ALLOWED_CONVERSION_EVENT_KEYS,
  CONVERSION_FUNNEL_STAGES,
  CONVERSION_METRICS_COPY,
  CONVERSION_METRICS_FORMAT,
  CONVERSION_METRICS_SCHEMA_VERSION,
  CONVERSION_STAGE_LABELS,
  CompositeConversionMetricsSink,
  ConversionMetricsTracker,
  DEFAULT_CONVERSION_EVENTS_STORAGE_KEY,
  DEFAULT_CONVERSION_OPT_OUT_KEY,
  InMemoryConversionMetricsSink,
  LocalStorageConversionMetricsSink,
  NoopConversionMetricsSink,
  attachConversionTrackerToPlayPage,
  auditConversionEventForPii,
  bucketTimestampUtc,
  computeConversionFunnel,
  computeFunnelRateMetric,
  detectPiiPatternInString,
  evaluatePrivacyConsent,
  normalizeSourceChannel,
  sanitizeBundleContentHash,
  sanitizeBundleId,
  type ConversionMetricEvent,
  type KeyValueStorageLike,
} from "../src/halo/conversion-metrics.ts";
import { HaloPlayPageController } from "../src/halo/play-page.ts";
import { ShareBundlePublisher, type BuiltShareBundle } from "../src/halo/share-bundle.ts";
import { computeWilsonCi } from "../src/verdict/card.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");

const SAMPLE_HASH =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as const;
const OTHER_HASH =
  "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210" as const;

const FIXED_CLOCK_MS = Date.UTC(2026, 11, 9, 14, 37, 42, 819);

const PLATFORM_LINUX: PlatformTag = {
  os: { kind: "linux", kernel_release: "6.8.0" },
  cpu: { architecture: "x86_64", model: "AMD EPYC 7763" },
  image_digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  engine: {
    name: "mujoco",
    version: "4.0.0",
    distribution: "wheel",
    artifact_hash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  },
  runtime: { python: "3.12.7", numpy: "2.5.4" },
  core_build: { commit: "f8c6aef" },
  compute: {
    integrator: "implicitfast",
    timestep_s: 0.004,
    substeps_per_tick: 1,
    solver: { iterations: 50, tolerance: 1e-8 },
  },
  threads: { physics: 1, solver: 1 },
};

function createMemoryStorage(): KeyValueStorageLike & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string): string | null {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
    removeItem(key: string): void {
      map.delete(key);
    },
  };
}

function makeSampleProject(planet: "earth" | "mars" | "moon" = "mars"): Project {
  const source = {
    ref: "Kinetra H-03c conversion-metrics test fixture",
    locator: "apps/studio/test/conversion-metrics.test.ts",
    declared_by: "test-author",
  };
  return {
    world: { planet },
    design: {
      materials: [
        {
          id: "al-6061",
          name: "Aluminum 6061",
          density: { value: 2700, unit: "kg/m^3", badge: "declared", source },
          yield_strength: { value: 276e6, unit: "Pa", badge: "declared", source },
          elastic_modulus: { value: 68.9e9, unit: "Pa", badge: "declared", source },
          friction: { value: 0.61, unit: "1", badge: "declared", source },
        },
      ],
      instances: [
        {
          id: "chassis-1",
          part: "chassis-box",
          material: "al-6061",
          pose: {
            badge: "declared",
            source,
            position: { x: 0, y: 0, z: 0.4 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
      ],
    },
  };
}

function makeSampleFrames(durationS = 1.0, fps = 20): Frame[] {
  const count = Math.floor(durationS * fps) + 1;
  const frames: Frame[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = Math.round((i / fps) * 1e9) / 1e9;
    frames.push({
      type: "frame",
      run_id: "run-h03c-001",
      tick: i,
      sim_time_s: t,
      poses: [
        {
          body: "chassis",
          position: { x: t * 1.5, y: 0, z: 0.4 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
      events: [],
    });
  }
  return frames;
}

function buildTestShareBundle(planet: "earth" | "mars" | "moon" = "mars"): BuiltShareBundle {
  const publisher = new ShareBundlePublisher();
  const nSamples = 100;
  const nMet = 32;
  const ci = computeWilsonCi(nMet, nSamples);
  return publisher.build({
    projectId: "mars-rover-h03c",
    projectName: "화성 로버 전환 테스트",
    project: makeSampleProject(planet),
    seed: 19,
    frames: makeSampleFrames(),
    platform: PLATFORM_LINUX,
    verdict: {
      kind: "valid",
      planet,
      platform: PLATFORM_LINUX,
      seed: 19,
      durationS: 1.0,
      timestepS: 0.004,
      nMet,
      nFailed: nSamples - nMet,
      nUndetermined: 0,
      ciMethod: "wilson_95",
      badge: "sim",
      verdict: {
        kind: "valid",
        code: "FEASIBLE_FOUND",
        pSuccess: ci.p,
        ciLow: ci.low,
        ciHigh: ci.high,
        sampleCount: nSamples,
        sensitivityTop: "지면 마찰",
        computedAt: "2026-12-09T12:00:00Z",
        keyAssumptions: [],
      },
    },
  });
}

// ---------------------------------------------------------------------------
// 1. Privacy, Zero-PII Guarantee, Sanitization & Literal Hygiene
// ---------------------------------------------------------------------------

describe("H-03c share-events privacy, zero-PII enforcement, and timestamp bucketing", () => {
  it("buckets UTC timestamps to hour (default), day, and minute to prevent sub-second correlation", () => {
    expect(bucketTimestampUtc(FIXED_CLOCK_MS)).toBe("2026-12-09T14:00:00.000Z");
    expect(bucketTimestampUtc(new Date(FIXED_CLOCK_MS), "day")).toBe("2026-12-09T00:00:00.000Z");
    expect(bucketTimestampUtc(FIXED_CLOCK_MS, "minute")).toBe("2026-12-09T14:37:00.000Z");
    expect(() => bucketTimestampUtc(Number.NaN)).toThrow(RangeError);
  });

  it("sanitizes bundle IDs, hashes, and source channels while rejecting PII-like strings", () => {
    expect(sanitizeBundleId("sb-0123456789abcdef")).toBe("sb-0123456789abcdef");
    expect(sanitizeBundleId("user@example.com")).toBeNull();
    expect(sanitizeBundleId("192.168.1.42")).toBeNull();
    expect(sanitizeBundleId("https://evil.example/play?token=abc")).toBeNull();
    expect(sanitizeBundleId("   ")).toBeNull();

    expect(sanitizeBundleContentHash(SAMPLE_HASH.toUpperCase())).toBe(SAMPLE_HASH);
    expect(sanitizeBundleContentHash("not-a-hash")).toBeNull();

    expect(normalizeSourceChannel("share_link")).toBe("share_link");
    expect(normalizeSourceChannel("https://twitter.com/alice/status/123")).toBe("unknown");
    expect(normalizeSourceChannel(null)).toBe("unknown");
  });

  it("detects PII keys, unknown keys, and PII value patterns via auditConversionEventForPii", () => {
    expect(detectPiiPatternInString("alice@example.org")).toBe("email address");
    expect(detectPiiPatternInString("203.0.113.7")).toBe("IPv4 address");
    expect(detectPiiPatternInString("2001:0db8:85a3:0000:0000:8a2e:0370:7334")).toBe("IPv6 address");
    expect(detectPiiPatternInString("010-1234-5678")).toBe("phone number");
    expect(detectPiiPatternInString("https://user:pass@example.com/a")).toBe(
      "URL with embedded credentials",
    );
    expect(detectPiiPatternInString("?token=secret123")).toBe("sensitive query string parameter");
    // Legitimate SHA-256 hashes and ISO UTC timestamps are never false-positived as IPv6/PII
    expect(detectPiiPatternInString(SAMPLE_HASH)).toBeNull();
    expect(detectPiiPatternInString("2026-12-09T14:00:00.000Z")).toBeNull();

    const dirtyPayload = {
      schemaVersion: 1,
      email: "user@example.com",
      user_agent: "Mozilla/5.0",
      ipAddress: "198.51.100.12",
      extraField: "unexpected",
    };
    const violations = auditConversionEventForPii(dirtyPayload);
    expect(violations.length).toBeGreaterThanOrEqual(4);
    expect(violations.some((v) => v.includes('forbidden PII/tracking key "email"'))).toBe(true);
    expect(violations.some((v) => v.includes('forbidden PII/tracking key "user_agent"'))).toBe(true);
    expect(violations.some((v) => v.includes("IPv4 address"))).toBe(true);
    expect(violations.some((v) => v.includes('unknown key "extraField"'))).toBe(true);
  });

  it("contains zero hardcoded gravity or liquid density literals in conversion-metrics.ts", () => {
    const src = readFileSync(resolve(STUDIO_DIR, "src/halo/conversion-metrics.ts"), "utf-8");
    const forbidden = [
      /\b9\.81\b/,
      /\b9\.80665\b/,
      /\b3\.72\b/,
      /\b3\.73\b/,
      /\b3\.71\b/,
      /\b1\.62\b/,
      /\b998\.2\b/,
      /\b1025\b/,
      /\b1026\b/,
    ];
    for (const pattern of forbidden) {
      expect(src).not.toMatch(pattern);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Opt-out, Do-Not-Track (DNT), and Global Privacy Control (GPC)
// ---------------------------------------------------------------------------

describe("H-03c share-events opt-out, Do-Not-Track, and Global Privacy Control respect", () => {
  it("blocks all recording when navigator.doNotTrack, navigator.msDoNotTrack, or window.doNotTrack is enabled", () => {
    for (const signal of [
      { navigator: { doNotTrack: "1" }, window: null },
      { navigator: { doNotTrack: "yes" }, window: null },
      { navigator: { msDoNotTrack: "1" }, window: null },
      { navigator: { doNotTrack: null }, window: { doNotTrack: "1" } },
    ]) {
      const sink = new InMemoryConversionMetricsSink();
      const tracker = new ConversionMetricsTracker({
        sink,
        navigator: signal.navigator,
        window: signal.window,
        now: () => FIXED_CLOCK_MS,
      });

      const status = tracker.getPrivacyStatus();
      expect(status.allowed).toBe(false);
      expect(status.reason).toBe("do_not_track");
      expect(status.doNotTrack).toBe(true);
      expect(status.disclosureKo).toBe(CONVERSION_METRICS_COPY.doNotTrackNoticeKo);

      const res = tracker.trackPlayView({ bundleId: "sb-dnt-test", planet: "mars" });
      expect(res.recorded).toBe(false);
      expect(res.reason).toBe("do_not_track");
      expect(res.event).toBeNull();
      expect(sink.readAll()).toHaveLength(0);
    }
  });

  it("blocks all recording when Global Privacy Control (GPC) is true", () => {
    const sink = new InMemoryConversionMetricsSink();
    const tracker = new ConversionMetricsTracker({
      sink,
      navigator: { doNotTrack: "0", globalPrivacyControl: true },
      window: null,
    });

    const status = tracker.getPrivacyStatus();
    expect(status.allowed).toBe(false);
    expect(status.reason).toBe("global_privacy_control");
    expect(status.globalPrivacyControl).toBe(true);
    expect(tracker.trackPlayView({ bundleId: "sb-gpc" }).recorded).toBe(false);
    expect(sink.readAll()).toHaveLength(0);
  });

  it("respects explicit opt-out, persists only boolean flag '1', and clears stored events on opt-out", () => {
    const storage = createMemoryStorage();
    const sink = new LocalStorageConversionMetricsSink(storage);

    const tracker = new ConversionMetricsTracker({
      sink,
      optOutStorage: storage,
      navigator: { doNotTrack: "0", globalPrivacyControl: false },
      window: null,
      now: () => FIXED_CLOCK_MS,
    });

    expect(tracker.isTrackingAllowed()).toBe(true);
    expect(tracker.trackPlayView({ bundleId: "sb-001", planet: "earth" }).recorded).toBe(true);
    expect(sink.readAll()).toHaveLength(1);

    // User opts out -> clears previously recorded local events & persists only "1"
    const optedOutStatus = tracker.setOptOut(true);
    expect(optedOutStatus.allowed).toBe(false);
    expect(optedOutStatus.reason).toBe("opted_out");
    expect(storage.map.get(DEFAULT_CONVERSION_OPT_OUT_KEY)).toBe("1");
    expect(sink.readAll()).toHaveLength(0);

    // Further events are ignored
    const blocked = tracker.trackReplayPlay({ bundleId: "sb-001", planet: "earth" });
    expect(blocked.recorded).toBe(false);
    expect(blocked.reason).toBe("opted_out");
    expect(sink.readAll()).toHaveLength(0);

    // Fresh tracker instance restores opt-out preference from storage without any user ID
    const restored = new ConversionMetricsTracker({
      sink,
      optOutStorage: storage,
      navigator: { doNotTrack: "0", globalPrivacyControl: false },
      window: null,
    });
    expect(restored.isTrackingAllowed()).toBe(false);
    expect(restored.getPrivacyStatus().reason).toBe("opted_out");

    // Re-enabling removes the flag and permits recording again
    restored.setOptOut(false);
    expect(storage.map.has(DEFAULT_CONVERSION_OPT_OUT_KEY)).toBe(false);
    expect(restored.trackPlayView({ bundleId: "sb-001", planet: "earth" }).recorded).toBe(true);
    expect(sink.readAll()).toHaveLength(1);
  });

  it("evaluates clean allowed consent when no opt-out/DNT/GPC signals are set", () => {
    const status = evaluatePrivacyConsent({
      explicitOptOut: false,
      navigator: { doNotTrack: "0", globalPrivacyControl: false },
      window: { doNotTrack: "0" },
    });
    expect(status.allowed).toBe(true);
    expect(status.reason).toBe("allowed");
    expect(status.disclosureKo).toBe(CONVERSION_METRICS_COPY.privacyDisclosureKo);
  });
});

// ---------------------------------------------------------------------------
// 3. Full 5-Stage Funnel Tracking, Deduplication & Local/Offline Sinks
// ---------------------------------------------------------------------------

describe("H-03c share-events 5-stage funnel tracking and offline sinks", () => {
  it("records play_view -> replay_play -> open_in_studio -> first_edit -> first_run with zero PII", () => {
    let visitIdx = 0;
    const sink = new InMemoryConversionMetricsSink();
    const tracker = new ConversionMetricsTracker({
      sink,
      navigator: { doNotTrack: "0", globalPrivacyControl: false },
      window: null,
      now: () => FIXED_CLOCK_MS,
      visitIdFactory: () => {
        visitIdx += 1;
        return `visit-${visitIdx}`;
      },
    });

    const baseCtx = {
      bundleId: "sb-mars-01",
      bundleContentHash: SAMPLE_HASH,
      planet: "mars" as const,
      verdictKind: "valid" as const,
      verdictStatus: "FEASIBLE_FOUND" as const,
      sourceChannel: "share_link" as const,
    };

    const r1 = tracker.trackPlayView(baseCtx);
    const r2 = tracker.trackReplayPlay({ ...baseCtx, playbackTrigger: "play_button" });
    const r3 = tracker.trackOpenInStudio({ ...baseCtx, openMethod: "open_in_studio" });
    const r4 = tracker.trackFirstEdit({ ...baseCtx, editCategory: "actuator" });
    const r5 = tracker.trackFirstRun({ ...baseCtx, runKind: "judge" });

    expect([r1, r2, r3, r4, r5].every((r) => r.recorded)).toBe(true);
    expect(sink.readAll().map((ev) => ev.type)).toEqual([...CONVERSION_FUNNEL_STAGES]);

    // Verify allow-list & zero PII on every recorded event
    for (const ev of sink.readAll()) {
      expect(ev.schemaVersion).toBe(CONVERSION_METRICS_SCHEMA_VERSION);
      expect(ev.occurredAtBucket).toBe("2026-12-09T14:00:00.000Z");
      expect(ev.ephemeralVisitId).toBe("visit-1");
      expect(auditConversionEventForPii(ev)).toEqual([]);
      for (const key of Object.keys(ev)) {
        expect(Object.prototype.hasOwnProperty.call(ALLOWED_CONVERSION_EVENT_KEYS, key)).toBe(true);
      }
    }

    // Duplicate stage in the same visit + bundle is deduplicated
    const dup = tracker.trackReplayPlay(baseCtx);
    expect(dup.recorded).toBe(false);
    expect(dup.reason).toBe("duplicate_in_visit");
    expect(sink.readAll()).toHaveLength(5);

    // New visit rotates ephemeral visit ID and allows recording fresh funnel stages
    const nextVisit = tracker.startNewVisit();
    expect(nextVisit).toBe("visit-2");
    expect(tracker.trackPlayView(baseCtx).recorded).toBe(true);
    expect(sink.readAll()).toHaveLength(6);
  });

  it("supports offline NDJSON export/import, LocalStorage sink, Composite sink, and Noop sink", async () => {
    const storage = createMemoryStorage();
    const memSink = new InMemoryConversionMetricsSink({ maxEvents: 10 });
    const lsSink = new LocalStorageConversionMetricsSink(storage, {
      storageKey: DEFAULT_CONVERSION_EVENTS_STORAGE_KEY,
      maxEvents: 10,
    });
    const noopSink = new NoopConversionMetricsSink();
    const flushSpy = vi.fn<() => void>();
    const composite = new CompositeConversionMetricsSink([
      memSink,
      lsSink,
      noopSink,
      {
        kind: "custom",
        write: () => {},
        readAll: () => [],
        clear: () => {},
        flush: flushSpy,
      },
    ]);

    const tracker = new ConversionMetricsTracker({
      sink: composite,
      navigator: { doNotTrack: "0", globalPrivacyControl: false },
      window: null,
      now: () => FIXED_CLOCK_MS,
    });

    tracker.trackPlayView({ bundleId: "sb-offline-1", planet: "moon", sourceChannel: "direct" });
    tracker.trackReplayPlay({ bundleId: "sb-offline-1", planet: "moon", sourceChannel: "direct" });
    await tracker.flush();

    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(memSink.readAll()).toHaveLength(2);
    expect(lsSink.readAll()).toHaveLength(2);
    expect(noopSink.readAll()).toHaveLength(0);

    // Offline NDJSON round-trip ignores malformed or PII-tainted lines
    const validNdjson = memSink.exportNdjson();
    const taintedLine = JSON.stringify({
      schemaVersion: 1,
      eventId: "ev-bad",
      ephemeralVisitId: "v-bad",
      type: "play_view",
      occurredAtBucket: "2026-12-09T14:00:00.000Z",
      bundleId: "sb-1",
      bundleContentHash: null,
      planet: "mars",
      verdictKind: null,
      verdictStatus: null,
      sourceChannel: "direct",
      openMethod: null,
      playbackTrigger: null,
      editCategory: null,
      runKind: null,
      email: "leak@example.com",
    });
    const reimported = new InMemoryConversionMetricsSink();
    const accepted = reimported.importNdjson(`${validNdjson}\n{not-json}\n${taintedLine}\n`);
    expect(accepted).toBe(2);
    expect(reimported.readAll()).toHaveLength(2);

    // Direct write with PII is refused by sink guard
    expect(() =>
      memSink.write({
        ...memSink.readAll()[0]!,
        bundleId: "alice@example.com",
      }),
    ).toThrow(/PII/);

    // LocalStorage gracefully ignores corrupt stored payload
    storage.setItem(DEFAULT_CONVERSION_EVENTS_STORAGE_KEY, "{corrupt json");
    expect(lsSink.readAll()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. Funnel Rate Calculation with Wilson 95% CI & Sample Count
// ---------------------------------------------------------------------------

describe("H-03c share-events funnel calculation with Wilson 95% CI and sample counts", () => {
  it("computes exact Wilson 95% CI and explicit sample counts, and handles n=0 honestly", () => {
    const empty = computeFunnelRateMetric(0, 0);
    expect(empty.rate).toBeNull();
    expect(empty.ciLow).toBeNull();
    expect(empty.ciHigh).toBeNull();
    expect(empty.sampleCount).toBe(0);
    expect(empty.summaryText).toBe("표본 없음 (n=0)");

    const expected = computeWilsonCi(12, 40);
    const metric = computeFunnelRateMetric(12, 40);
    expect(metric.numerator).toBe(12);
    expect(metric.denominator).toBe(40);
    expect(metric.sampleCount).toBe(40);
    expect(metric.rate).toBeCloseTo(expected.p, 10);
    expect(metric.ciLow).toBeCloseTo(expected.low, 10);
    expect(metric.ciHigh).toBeCloseTo(expected.high, 10);
    expect(metric.ciMethod).toBe("wilson_95");
    expect(metric.rateText).toBe("30.0%");
    expect(metric.summaryText).toContain("(n=40)");

    expect(() => computeFunnelRateMetric(5, 4)).toThrow(RangeError);
    expect(() => computeFunnelRateMetric(-1, 4)).toThrow(RangeError);
  });

  it("aggregates multi-visit funnel stages, step transitions, cumulative rates, and slice filters", () => {
    const sink = new InMemoryConversionMetricsSink();
    let seq = 0;
    const tracker = new ConversionMetricsTracker({
      sink,
      navigator: { doNotTrack: "0", globalPrivacyControl: false },
      window: null,
      now: () => FIXED_CLOCK_MS,
      visitIdFactory: () => {
        seq += 1;
        return `v-${seq}`;
      },
    });

    // Cohort for bundle A (mars): 20 play_view -> 15 replay_play -> 8 open_in_studio -> 5 first_edit -> 3 first_run
    for (let i = 0; i < 20; i += 1) {
      if (i > 0) tracker.startNewVisit();
      const ctx = {
        bundleId: "sb-bundle-a",
        bundleContentHash: SAMPLE_HASH,
        planet: "mars" as const,
        verdictKind: "valid" as const,
        sourceChannel: "share_link" as const,
      };
      tracker.trackPlayView(ctx);
      if (i < 15) tracker.trackReplayPlay(ctx);
      if (i < 8) tracker.trackOpenInStudio(ctx);
      if (i < 5) tracker.trackFirstEdit(ctx);
      if (i < 3) tracker.trackFirstRun(ctx);
    }

    // Cohort for bundle B (earth): 4 play_view -> 2 replay_play
    for (let i = 0; i < 4; i += 1) {
      tracker.startNewVisit();
      const ctx = {
        bundleId: "sb-bundle-b",
        bundleContentHash: OTHER_HASH,
        planet: "earth" as const,
        verdictKind: "none" as const,
        sourceChannel: "direct" as const,
      };
      tracker.trackPlayView(ctx);
      if (i < 2) tracker.trackReplayPlay(ctx);
    }

    const reportA = tracker.computeFunnel({ filter: { bundleId: "sb-bundle-a" } });
    expect(reportA.format).toBe(CONVERSION_METRICS_FORMAT);
    expect(reportA.schemaVersion).toBe(CONVERSION_METRICS_SCHEMA_VERSION);
    expect(reportA.totalVisits).toBe(20);
    expect(reportA.outOfOrderVisitCount).toBe(0);
    expect(reportA.honestyNoticeKo).toBe(CONVERSION_METRICS_COPY.funnelHonestyNoticeKo);

    expect(reportA.stages.map((s) => s.qualifiedVisits)).toEqual([20, 15, 8, 5, 3]);
    expect(reportA.stages.map((s) => s.labelKo)).toEqual(
      CONVERSION_FUNNEL_STAGES.map((stage) => CONVERSION_STAGE_LABELS[stage]),
    );

    // Adjacent transitions: 15/20, 8/15, 5/8, 3/5
    expect(reportA.transitions).toHaveLength(4);
    expect(reportA.transitions[0]?.numerator).toBe(15);
    expect(reportA.transitions[0]?.denominator).toBe(20);
    expect(reportA.transitions[0]?.rate).toBeCloseTo(0.75, 8);
    expect(reportA.transitions[1]?.numerator).toBe(8);
    expect(reportA.transitions[1]?.denominator).toBe(15);
    expect(reportA.transitions[2]?.numerator).toBe(5);
    expect(reportA.transitions[2]?.denominator).toBe(8);
    expect(reportA.transitions[3]?.numerator).toBe(3);
    expect(reportA.transitions[3]?.denominator).toBe(5);

    // Overall rates match computeWilsonCi directly
    const playToStudioCi = computeWilsonCi(8, 20);
    expect(reportA.overallPlayToStudio.rate).toBeCloseTo(playToStudioCi.p, 10);
    expect(reportA.overallPlayToStudio.ciLow).toBeCloseTo(playToStudioCi.low, 10);
    expect(reportA.overallPlayToStudio.ciHigh).toBeCloseTo(playToStudioCi.high, 10);
    expect(reportA.overallPlayToStudio.sampleCount).toBe(20);

    const playToRunCi = computeWilsonCi(3, 20);
    expect(reportA.overallPlayToFirstRun.rate).toBeCloseTo(playToRunCi.p, 10);
    expect(reportA.overallPlayToFirstRun.ciLow).toBeCloseTo(playToRunCi.low, 10);
    expect(reportA.overallPlayToFirstRun.ciHigh).toBeCloseTo(playToRunCi.high, 10);
    expect(reportA.overallPlayToFirstRun.sampleCount).toBe(20);

    // Planet filter isolates bundle B
    const reportEarth = tracker.computeFunnel({ filter: { planet: "earth" } });
    expect(reportEarth.totalVisits).toBe(4);
    expect(reportEarth.stages[0]?.qualifiedVisits).toBe(4);
    expect(reportEarth.stages[1]?.qualifiedVisits).toBe(2);
    expect(reportEarth.stages[2]?.qualifiedVisits).toBe(0);
    expect(reportEarth.transitions[2]?.rate).toBeNull();
    expect(reportEarth.transitions[2]?.sampleCount).toBe(0);

    // Exported JSON report passes PII audit (non-event report payload)
    const exportedJson = tracker.exportReportJson({ filter: { bundleId: "sb-bundle-a" } });
    const parsedReport = JSON.parse(exportedJson) as unknown;
    expect(auditConversionEventForPii(parsedReport, { enforceEventAllowList: false })).toEqual([]);
  });

  it("handles out-of-order visits honestly under strictOrder (default) vs relaxed mode", () => {
    const makeEvent = (
      visitId: string,
      type: ConversionMetricEvent["type"],
      idx: number,
    ): ConversionMetricEvent => ({
      schemaVersion: CONVERSION_METRICS_SCHEMA_VERSION,
      eventId: `ev-${visitId}-${idx}`,
      ephemeralVisitId: visitId,
      type,
      occurredAtBucket: "2026-12-09T14:00:00.000Z",
      bundleId: "sb-order",
      bundleContentHash: SAMPLE_HASH,
      planet: "mars",
      verdictKind: "valid",
      verdictStatus: "FEASIBLE_FOUND",
      sourceChannel: "share_link",
      openMethod: type === "open_in_studio" ? "open_in_studio" : null,
      playbackTrigger: type === "replay_play" ? "play_button" : null,
      editCategory: type === "first_edit" ? "part" : null,
      runKind: type === "first_run" ? "preview" : null,
    });

    const events: ConversionMetricEvent[] = [
      // Visit 1: complete ordered funnel
      makeEvent("v-1", "play_view", 1),
      makeEvent("v-1", "replay_play", 2),
      makeEvent("v-1", "open_in_studio", 3),
      // Visit 2: jumped straight from play_view to open_in_studio without replay_play
      makeEvent("v-2", "play_view", 1),
      makeEvent("v-2", "open_in_studio", 2),
      // Visit 3: orphaned open_in_studio without play_view
      makeEvent("v-3", "open_in_studio", 1),
    ];

    const strict = computeConversionFunnel(events, {
      strictOrder: true,
      now: () => FIXED_CLOCK_MS,
    });
    expect(strict.outOfOrderVisitCount).toBe(2);
    expect(strict.stages[0]?.qualifiedVisits).toBe(2); // v-1, v-2
    expect(strict.stages[1]?.qualifiedVisits).toBe(1); // v-1
    expect(strict.stages[2]?.qualifiedVisits).toBe(1); // only v-1 passed replay_play first
    expect(strict.overallPlayToStudio.numerator).toBe(1);
    expect(strict.overallPlayToStudio.denominator).toBe(2);

    const relaxed = computeConversionFunnel(events, {
      strictOrder: false,
      now: () => FIXED_CLOCK_MS,
    });
    expect(relaxed.outOfOrderVisitCount).toBe(2);
    expect(relaxed.stages[0]?.qualifiedVisits).toBe(2); // v-1, v-2
    expect(relaxed.stages[2]?.uniqueVisits).toBe(3); // v-1, v-2, v-3
    // Still intersects with play_view so conversion rate never exceeds 100%
    expect(relaxed.overallPlayToStudio.numerator).toBe(2);
    expect(relaxed.overallPlayToStudio.denominator).toBe(2);
    expect(relaxed.overallPlayToStudio.rate).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. Integration with H-03b `HaloPlayPageController`
// ---------------------------------------------------------------------------

describe("H-03c share-events integration with HaloPlayPageController", () => {
  it("automatically instruments play_view, replay_play, open_in_studio, first_edit, and first_run without coupling play-page.ts", async () => {
    const bundle = buildTestShareBundle("mars");
    const controller = new HaloPlayPageController();
    const sink = new InMemoryConversionMetricsSink();
    const tracker = new ConversionMetricsTracker({
      sink,
      navigator: { doNotTrack: "0", globalPrivacyControl: false },
      window: null,
      now: () => FIXED_CLOCK_MS,
    });

    const bridge = attachConversionTrackerToPlayPage(controller, tracker, {
      sourceChannel: "share_link",
    });

    // 1. Loading a verified bundle records `play_view`
    const readyState = await controller.load({ kind: "built", bundle });
    expect(readyState.status).toBe("ready");
    expect(sink.readAll().map((e) => e.type)).toEqual(["play_view"]);
    expect(sink.readAll()[0]?.bundleId).toBe(bundle.bundleId);
    expect(sink.readAll()[0]?.bundleContentHash).toBe(bundle.contentHash);
    expect(sink.readAll()[0]?.planet).toBe("mars");
    expect(sink.readAll()[0]?.verdictKind).toBe("valid");
    expect(sink.readAll()[0]?.verdictStatus).toBe("FEASIBLE_FOUND");

    // 2. Starting playback records `replay_play` once (pause/resume deduplicated)
    controller.play();
    controller.pause();
    controller.play();
    expect(sink.readAll().map((e) => e.type)).toEqual(["play_view", "replay_play"]);

    // 3. Forking to Studio records `open_in_studio`
    const forkPayload = controller.forkToStudio();
    bridge.recordForkPayload(forkPayload);
    expect(sink.readAll().map((e) => e.type)).toEqual([
      "play_view",
      "replay_play",
      "open_in_studio",
    ]);
    expect(sink.readAll()[2]?.openMethod).toBe("open_in_studio");

    // 4. First edit and first run in Studio complete the 5-stage funnel
    bridge.recordFirstEdit("material");
    bridge.recordFirstRun("preview");

    const report = tracker.computeFunnel();
    expect(report.stages.map((s) => s.qualifiedVisits)).toEqual([1, 1, 1, 1, 1]);
    expect(report.overallPlayToFirstRun.rate).toBe(1);
    expect(report.overallPlayToFirstRun.sampleCount).toBe(1);
    expect(report.overallPlayToFirstRun.ciLow).toBeGreaterThan(0);
    expect(report.overallPlayToFirstRun.ciLow).toBeLessThan(1);

    // Every emitted event is PII-free
    for (const ev of sink.readAll()) {
      expect(auditConversionEventForPii(ev)).toEqual([]);
    }

    bridge.dispose();
  });

  it("emits zero events from HaloPlayPageController when DNT is enabled", async () => {
    const bundle = buildTestShareBundle("moon");
    const controller = new HaloPlayPageController();
    const sink = new InMemoryConversionMetricsSink();
    const tracker = new ConversionMetricsTracker({
      sink,
      navigator: { doNotTrack: "1" },
      window: null,
    });

    const bridge = attachConversionTrackerToPlayPage(controller, tracker);
    await controller.load({ kind: "built", bundle });
    controller.play();
    bridge.recordForkPayload(controller.forkToStudio());
    bridge.recordFirstEdit("part");
    bridge.recordFirstRun("judge");

    expect(sink.readAll()).toHaveLength(0);
    bridge.dispose();
  });
});
