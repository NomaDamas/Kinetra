import type {
  Actuator,
  ActuatorKind,
  ControlAppliedEvent,
  ControlMessage,
  Frame,
  FrameEvent,
  RecordedControl,
  RunRequest,
} from "@kinetra/schemas";

export type InputDeviceKind = "keyboard" | "mouse" | "gamepad";

export interface ControlChannelSpec {
  readonly id: string;
  readonly kind: ActuatorKind;
  readonly label?: string;
}

export interface KeyBinding {
  readonly channel: string;
  /** Physical KeyboardEvent.code (e.g. "KeyW", "ArrowUp", "Space"). */
  readonly code: string;
  /** Command value applied while the key is pressed. */
  readonly value: number;
}

export interface MouseAxisBinding {
  readonly channel: string;
  readonly axis: "x" | "y" | "wheel";
  /** Scale factor applied to normalized input before clamping. */
  readonly scale: number;
  readonly deadzone?: number;
}

export interface GamepadAxisBinding {
  readonly channel: string;
  readonly axisIndex: number;
  readonly invert?: boolean;
  readonly deadzone?: number;
}

export interface GamepadButtonBinding {
  readonly channel: string;
  readonly buttonIndex: number;
  readonly value: number;
}

export interface ControlBindingMap {
  readonly keys: readonly KeyBinding[];
  readonly mouseAxes?: readonly MouseAxisBinding[];
  readonly gamepadAxes?: readonly GamepadAxisBinding[];
  readonly gamepadButtons?: readonly GamepadButtonBinding[];
}

export interface PointerSample {
  /** Normalized [-1, 1] pointer axes (e.g. drag offset relative to viewport). */
  readonly x?: number;
  readonly y?: number;
  /** Normalized [-1, 1] wheel impulse/step. */
  readonly wheel?: number;
}

export interface GamepadSnapshot {
  readonly axes: readonly number[];
  readonly buttons: readonly { readonly pressed: boolean; readonly value: number }[];
}

export interface RateLimitOptions {
  /** Minimum interval in ms between emitted updates for the same channel (0 disables throttling). */
  readonly minIntervalMs: number;
  /** Minimum absolute delta required to emit a non-zero intermediate change. */
  readonly epsilon?: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitOptions = {
  minIntervalMs: 16,
  epsilon: 1e-4,
};

/**
 * Clamp a manual actuator command to the protocol bounds:
 * motors accept [-1, 1], thrusters accept [0, 1]. Non-finite inputs clamp to 0.
 */
export function clampActuatorValue(kind: ActuatorKind, value: number): number {
  if (!Number.isFinite(value)) return 0;
  const lo = kind === "thruster" ? 0 : -1;
  const clamped = Math.max(lo, Math.min(1, value));
  return Object.is(clamped, -0) ? 0 : clamped;
}

export function applyDeadzone(value: number, deadzone = 0.08): number {
  if (!Number.isFinite(value)) return 0;
  const dz = Math.max(0, Math.min(0.99, deadzone));
  const abs = Math.abs(value);
  if (abs <= dz) return 0;
  const scaled = (abs - dz) / (1 - dz);
  return Math.sign(value) * Math.min(1, scaled);
}

/**
 * Build default WASD / Arrow / Space keyboard bindings from a project's actuators.
 * Motors get W/S + ArrowUp/ArrowDown (forward/reverse) and A/D + ArrowLeft/ArrowRight
 * differential steering when left/right motor ids are present. Thrusters get Space / ShiftLeft.
 */
export function createDefaultBindings(actuators: readonly Pick<Actuator, "id" | "kind">[]): ControlBindingMap {
  const motors = actuators.filter((a) => a.kind === "motor");
  const thrusters = actuators.filter((a) => a.kind === "thruster");
  const keys: KeyBinding[] = [];

  for (const m of motors) {
    keys.push({ channel: m.id, code: "KeyW", value: 1 });
    keys.push({ channel: m.id, code: "ArrowUp", value: 1 });
    keys.push({ channel: m.id, code: "KeyS", value: -1 });
    keys.push({ channel: m.id, code: "ArrowDown", value: -1 });

    const idLower = m.id.toLowerCase();
    const isLeft = idLower.endsWith("l") || idLower.includes("-l") || idLower.includes("left");
    const isRight = idLower.endsWith("r") || idLower.includes("-r") || idLower.includes("right");
    if (isLeft && !isRight) {
      keys.push({ channel: m.id, code: "KeyA", value: -1 });
      keys.push({ channel: m.id, code: "ArrowLeft", value: -1 });
      keys.push({ channel: m.id, code: "KeyD", value: 1 });
      keys.push({ channel: m.id, code: "ArrowRight", value: 1 });
    } else if (isRight && !isLeft) {
      keys.push({ channel: m.id, code: "KeyA", value: 1 });
      keys.push({ channel: m.id, code: "ArrowLeft", value: 1 });
      keys.push({ channel: m.id, code: "KeyD", value: -1 });
      keys.push({ channel: m.id, code: "ArrowRight", value: -1 });
    }
  }

  for (const t of thrusters) {
    keys.push({ channel: t.id, code: "Space", value: 1 });
    keys.push({ channel: t.id, code: "ShiftLeft", value: 1 });
  }

  return { keys };
}

/**
 * Pure input mapper: combines active keyboard keys, optional mouse axes, and optional gamepad state
 * into clamped per-channel command values.
 */
export class ManualControlMapper {
  private readonly channels: ReadonlyMap<string, ControlChannelSpec>;
  private readonly bindings: ControlBindingMap;
  private readonly pressedKeys = new Set<string>();
  private pointer: PointerSample = {};
  private gamepad: GamepadSnapshot | null = null;

  constructor(channels: readonly ControlChannelSpec[], bindings?: ControlBindingMap) {
    this.channels = new Map(channels.map((c) => [c.id, c]));
    this.bindings = bindings ?? createDefaultBindings(channels);
  }

  get channelSpecs(): readonly ControlChannelSpec[] {
    return [...this.channels.values()];
  }

  setKey(code: string, pressed: boolean): void {
    if (pressed) {
      this.pressedKeys.add(code);
    } else {
      this.pressedKeys.delete(code);
    }
  }

  setPointer(sample: PointerSample): void {
    this.pointer = sample;
  }

  setGamepad(snapshot: GamepadSnapshot | null): void {
    this.gamepad = snapshot;
  }

  reset(): void {
    this.pressedKeys.clear();
    this.pointer = {};
    this.gamepad = null;
  }

  /** Compute current clamped command for every configured actuator channel. */
  evaluate(): Readonly<Record<string, number>> {
    const raw = new Map<string, number>();
    for (const id of this.channels.keys()) {
      raw.set(id, 0);
    }

    for (const kb of this.bindings.keys) {
      if (!this.pressedKeys.has(kb.code)) continue;
      if (!this.channels.has(kb.channel)) continue;
      raw.set(kb.channel, (raw.get(kb.channel) ?? 0) + kb.value);
    }

    for (const mb of this.bindings.mouseAxes ?? []) {
      if (!this.channels.has(mb.channel)) continue;
      const axisVal = this.pointer[mb.axis];
      if (axisVal === undefined) continue;
      const shaped = applyDeadzone(axisVal, mb.deadzone ?? 0) * mb.scale;
      raw.set(mb.channel, (raw.get(mb.channel) ?? 0) + shaped);
    }

    if (this.gamepad !== null) {
      for (const ga of this.bindings.gamepadAxes ?? []) {
        if (!this.channels.has(ga.channel)) continue;
        const axisVal = this.gamepad.axes[ga.axisIndex] ?? 0;
        const shaped = applyDeadzone(axisVal, ga.deadzone ?? 0.1) * (ga.invert ? -1 : 1);
        raw.set(ga.channel, (raw.get(ga.channel) ?? 0) + shaped);
      }
      for (const gb of this.bindings.gamepadButtons ?? []) {
        if (!this.channels.has(gb.channel)) continue;
        const btn = this.gamepad.buttons[gb.buttonIndex];
        if (!btn) continue;
        if (btn.pressed || btn.value > 0) {
          const strength = btn.value > 0 ? btn.value : 1;
          raw.set(gb.channel, (raw.get(gb.channel) ?? 0) + gb.value * strength);
        }
      }
    }

    const out: Record<string, number> = {};
    for (const [id, spec] of this.channels.entries()) {
      out[id] = clampActuatorValue(spec.kind, raw.get(id) ?? 0);
    }
    return out;
  }
}

export interface ControlEmission {
  readonly message: ControlMessage;
  readonly emittedAtMs: number;
}

/**
 * Rate-limited protocol control emitter for one active run.
 * - Clamps every channel to protocol bounds.
 * - Deduplicates unchanged values within `epsilon`.
 * - Enforces per-channel `minIntervalMs` rate limiting, while always flushing release-to-zero immediately
 *   so letting go of a key never leaves an actuator stuck on.
 */
export class ManualControlStream {
  private readonly runId: string;
  private readonly mapper: ManualControlMapper;
  private readonly minIntervalMs: number;
  private readonly epsilon: number;
  private readonly lastSentValue = new Map<string, number>();
  private readonly lastSentAtMs = new Map<string, number>();
  private readonly pendingValues = new Map<string, number>();
  private nextSeq = 1;

  constructor(
    runId: string,
    mapper: ManualControlMapper,
    options: Partial<RateLimitOptions> = {},
  ) {
    this.runId = runId;
    this.mapper = mapper;
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? DEFAULT_RATE_LIMIT.minIntervalMs);
    this.epsilon = Math.max(0, options.epsilon ?? DEFAULT_RATE_LIMIT.epsilon ?? 1e-4);
  }

  get sequence(): number {
    return this.nextSeq - 1;
  }

  /**
   * Poll the mapper at `nowMs` and return any protocol `control` messages ready to send.
   */
  poll(nowMs: number): ControlEmission[] {
    const current = this.mapper.evaluate();
    const out: ControlEmission[] = [];

    for (const [channel, value] of Object.entries(current)) {
      const prev = this.lastSentValue.get(channel) ?? 0;
      const changed = Math.abs(value - prev) > this.epsilon || (value === 0 && prev !== 0);
      if (!changed) {
        this.pendingValues.delete(channel);
        continue;
      }

      const lastAt = this.lastSentAtMs.get(channel);
      const isReleaseToZero = value === 0 && prev !== 0;
      const elapsed = lastAt === undefined ? Number.POSITIVE_INFINITY : nowMs - lastAt;
      if (isReleaseToZero || elapsed >= this.minIntervalMs) {
        const seq = this.nextSeq++;
        this.lastSentValue.set(channel, value);
        this.lastSentAtMs.set(channel, nowMs);
        this.pendingValues.delete(channel);
        out.push({
          emittedAtMs: nowMs,
          message: {
            type: "control",
            run_id: this.runId,
            channel,
            value,
            seq,
          },
        });
      } else {
        this.pendingValues.set(channel, value);
      }
    }

    return out;
  }

  /**
   * Flush any rate-limited pending channel updates whose cooldown has elapsed by `nowMs`.
   */
  flush(nowMs: number): ControlEmission[] {
    const out: ControlEmission[] = [];
    for (const [channel, value] of [...this.pendingValues.entries()]) {
      const lastAt = this.lastSentAtMs.get(channel) ?? -Infinity;
      if (nowMs - lastAt >= this.minIntervalMs) {
        const prev = this.lastSentValue.get(channel) ?? 0;
        this.pendingValues.delete(channel);
        if (Math.abs(value - prev) <= this.epsilon && !(value === 0 && prev !== 0)) continue;
        const seq = this.nextSeq++;
        this.lastSentValue.set(channel, value);
        this.lastSentAtMs.set(channel, nowMs);
        out.push({
          emittedAtMs: nowMs,
          message: {
            type: "control",
            run_id: this.runId,
            channel,
            value,
            seq,
          },
        });
      }
    }
    return out;
  }

  /** Reset mapper and emit zero commands for any active non-zero channels (e.g. window blur). */
  releaseAll(nowMs: number): ControlEmission[] {
    this.mapper.reset();
    return this.poll(nowMs);
  }
}

/**
 * Extract recorded manual control inputs from a received run stream so a replay `RunRequest`
 * can reproduce the exact trajectory (F5).
 */
export function extractRecordedControls(frames: readonly Frame[]): RecordedControl[] {
  const out: RecordedControl[] = [];
  for (const frame of frames) {
    for (const event of frame.events ?? []) {
      if (isControlAppliedEvent(event)) {
        out.push({
          tick: event.tick,
          channel: event.channel,
          value: event.value,
          ...(event.seq !== undefined ? { seq: event.seq } : {}),
        });
      }
    }
  }
  return out;
}

export function isControlAppliedEvent(event: FrameEvent): event is ControlAppliedEvent {
  return event.kind === "control";
}

/**
 * Build a replay `RunRequest` carrying the recorded control inputs from a previous live run.
 */
export function buildReplayRunRequest(params: {
  readonly id: string;
  readonly duration_s: number;
  readonly seed?: number;
  readonly speed?: number;
  readonly frames: readonly Frame[];
}): RunRequest {
  return {
    type: "run",
    id: params.id,
    duration_s: params.duration_s,
    seed: params.seed ?? 0,
    speed: params.speed ?? 1,
    controls: extractRecordedControls(params.frames),
  };
}

/**
 * Indicators for live manual control:
 * - End-to-end input->frame/pixel latency statistics (threshold: local <= 100 ms, `engine.md` 3.5)
 * - Playback speed ratio = simulated delta / wall delta (`client-adapter.md` 4.1: show whenever != 1)
 */
export interface LatencySummary {
  readonly count: number;
  readonly medianMs: number | null;
  readonly p95Ms: number | null;
  readonly maxMs: number | null;
  readonly thresholdMs: number;
  readonly withinThreshold: boolean | null;
}

export interface StepSpeedIndicator {
  /** Simulated seconds advanced per wall-clock second (1.0 = real time, < 1.0 = slower than real time). */
  readonly playbackRatio: number | null;
  /** True when the core is pacing or running slower than real time (`client-adapter.md` 4.1). */
  readonly showSlowIndicator: boolean;
  /** Latest frame's simulated time [s]. */
  readonly simTimeS: number;
  /** Latest frame's public tick. */
  readonly tick: number;
  /** Honest L1 run banner required for preview runs (`client-adapter.md` F6). */
  readonly honestyNotice: "1회 실행. 판정이 아닙니다";
}

export interface ControlIndicatorSnapshot {
  readonly latency: LatencySummary;
  readonly speed: StepSpeedIndicator;
  readonly recordedCount: number;
}

export const LOCAL_LATENCY_THRESHOLD_MS = 100;

export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? null;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const a = sorted[mid - 1] ?? 0;
  const b = sorted[mid] ?? 0;
  return (a + b) / 2;
}

export class ControlTelemetryTracker {
  private readonly pendingSeqAtMs = new Map<number, number>();
  private readonly latencySamplesMs: number[] = [];
  private readonly recorded: RecordedControl[] = [];
  private readonly windowSize: number;
  private readonly speedWindow: { simTimeS: number; wallMs: number }[] = [];
  private lastTick = 0;
  private lastSimTimeS = 0;

  constructor(windowSize = 20) {
    this.windowSize = Math.max(2, windowSize);
  }

  /** Record the wall-clock timestamp when a manual control message with `seq` was initiated (e.g. KeyboardEvent.timeStamp). */
  recordInputSent(seq: number, inputTimestampMs: number): void {
    this.pendingSeqAtMs.set(seq, inputTimestampMs);
  }

  /**
   * Consume a rendered frame at `renderedAtMs`:
   * - Updates playback speed indicator from `frame.sim_time_s` vs wall time (`client-adapter.md` 4.1).
   * - Records any `ControlAppliedEvent`s for replay (F5) and resolves matching `seq` latency samples.
   */
  onFrameRendered(frame: Frame, renderedAtMs: number): void {
    this.lastTick = frame.tick;
    this.lastSimTimeS = frame.sim_time_s;
    this.speedWindow.push({ simTimeS: frame.sim_time_s, wallMs: renderedAtMs });
    if (this.speedWindow.length > this.windowSize) {
      this.speedWindow.shift();
    }

    for (const ev of frame.events ?? []) {
      if (!isControlAppliedEvent(ev)) continue;
      this.recorded.push({
        tick: ev.tick,
        channel: ev.channel,
        value: ev.value,
        ...(ev.seq !== undefined ? { seq: ev.seq } : {}),
      });
      if (ev.seq !== undefined && ev.seq !== null) {
        const sentAt = this.pendingSeqAtMs.get(ev.seq);
        if (sentAt !== undefined) {
          this.pendingSeqAtMs.delete(ev.seq);
          const dt = renderedAtMs - sentAt;
          if (Number.isFinite(dt) && dt >= 0) {
            this.latencySamplesMs.push(dt);
          }
        }
      }
    }
  }

  get recordedControls(): readonly RecordedControl[] {
    return this.recorded;
  }

  get samplesMs(): readonly number[] {
    return this.latencySamplesMs;
  }

  snapshot(): ControlIndicatorSnapshot {
    const sorted = [...this.latencySamplesMs].sort((a, b) => a - b);
    const med = median(sorted);
    const p95 = percentile(sorted, 95);
    const maxMs = sorted.length > 0 ? (sorted[sorted.length - 1] ?? null) : null;

    let playbackRatio: number | null = null;
    if (this.speedWindow.length >= 2) {
      const first = this.speedWindow[0]!;
      const last = this.speedWindow[this.speedWindow.length - 1]!;
      const dWallS = (last.wallMs - first.wallMs) / 1000;
      const dSimS = last.simTimeS - first.simTimeS;
      if (dWallS > 0 && dSimS >= 0) {
        playbackRatio = dSimS / dWallS;
      }
    }

    return {
      latency: {
        count: sorted.length,
        medianMs: med,
        p95Ms: p95,
        maxMs,
        thresholdMs: LOCAL_LATENCY_THRESHOLD_MS,
        withinThreshold: p95 === null ? null : p95 <= LOCAL_LATENCY_THRESHOLD_MS,
      },
      speed: {
        playbackRatio,
        showSlowIndicator: playbackRatio !== null && playbackRatio < 0.95,
        simTimeS: this.lastSimTimeS,
        tick: this.lastTick,
        honestyNotice: "1회 실행. 판정이 아닙니다",
      },
      recordedCount: this.recorded.length,
    };
  }
}

/**
 * Decode a core binary frame (client-adapter.md 3.3.1, little-endian) into a `Frame` object.
 * Layout: 24-byte header + 28 * n bytes float32 poses (x, y, z, qx, qy, qz, qw) + UTF-8 JSON events.
 */
export function decodeBinaryFrame(buf: ArrayBuffer, runId: string, bodyIds: readonly string[]): Frame {
  if (buf.byteLength < 24) {
    throw new Error(`binary frame too short: ${buf.byteLength} bytes`);
  }
  const view = new DataView(buf);
  const version = view.getUint8(0);
  if (version !== 1) {
    throw new Error(`unsupported binary frame version ${version}`);
  }
  const tick = view.getUint32(4, true);
  const count = view.getUint32(8, true);
  const eventBytes = view.getUint32(12, true);
  const simTimeS = view.getFloat64(16, true);
  if (count !== bodyIds.length) {
    throw new Error(`binary frame has ${count} bodies, expected ${bodyIds.length}`);
  }
  const expectedBytes = 24 + 28 * count + eventBytes;
  if (buf.byteLength !== expectedBytes) {
    throw new Error(`binary frame has ${buf.byteLength} bytes, header says ${expectedBytes}`);
  }
  const floats = new Float32Array(buf, 24, 7 * count);
  const eventsText = new TextDecoder().decode(new Uint8Array(buf, 24 + 28 * count, eventBytes));
  const events = JSON.parse(eventsText) as FrameEvent[];
  return {
    type: "frame",
    run_id: runId,
    tick,
    sim_time_s: simTimeS,
    poses: bodyIds.map((body, i) => ({
      body,
      position: {
        x: floats[7 * i] ?? 0,
        y: floats[7 * i + 1] ?? 0,
        z: floats[7 * i + 2] ?? 0,
      },
      orientation: {
        x: floats[7 * i + 3] ?? 0,
        y: floats[7 * i + 4] ?? 0,
        z: floats[7 * i + 5] ?? 0,
        w: floats[7 * i + 6] ?? 1,
      },
    })),
    events,
  };
}
