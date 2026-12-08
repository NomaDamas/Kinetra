import type {
  ControlMessage,
  Frame,
  RecordedControl,
  RunEnded,
  RunStarted,
  ServerMessage,
} from "@kinetra/schemas";
import {
  ControlTelemetryTracker,
  decodeBinaryFrame,
  ManualControlMapper,
  ManualControlStream,
  type ControlBindingMap,
  type ControlChannelSpec,
  type ControlIndicatorSnapshot,
  type GamepadSnapshot,
  type PointerSample,
  type RateLimitOptions,
} from "./manualControl.ts";

export interface ControlSocketLike {
  readonly readyState: number;
  send(data: string): void;
}

const WS_OPEN = 1;

export interface LiveDriveSessionOptions {
  readonly runId: string;
  readonly channels: readonly ControlChannelSpec[];
  readonly bindings?: ControlBindingMap;
  readonly rateLimit?: Partial<RateLimitOptions>;
  readonly socket: ControlSocketLike;
  readonly now?: () => number;
  readonly onFrame?: (frame: Frame, indicators: ControlIndicatorSnapshot) => void;
  readonly onRunEnded?: (ended: RunEnded, recorded: readonly RecordedControl[]) => void;
}

/**
 * Connects browser keyboard/mouse/gamepad inputs to a live core run over WebSocket:
 * - Maps inputs through `ManualControlMapper` -> `ManualControlStream` (clamped & rate-limited).
 * - Sends protocol `control` messages on the socket without editing the Project document (I5).
 * - Decodes incoming binary/JSON `Frame` messages, tracks playback speed & end-to-end latency,
 *   and accumulates `ControlAppliedEvent` records for replay (F5).
 */
export class LiveDriveSession {
  readonly runId: string;
  readonly mapper: ManualControlMapper;
  readonly stream: ManualControlStream;
  readonly telemetry: ControlTelemetryTracker;
  private readonly socket: ControlSocketLike;
  private readonly now: () => number;
  private readonly onFrame?: (frame: Frame, indicators: ControlIndicatorSnapshot) => void;
  private readonly onRunEnded?: (ended: RunEnded, recorded: readonly RecordedControl[]) => void;
  private bodyIds: string[] = [];
  private active = true;
  private readonly sentMessages: ControlMessage[] = [];

  constructor(options: LiveDriveSessionOptions) {
    this.runId = options.runId;
    this.mapper = new ManualControlMapper(options.channels, options.bindings);
    this.stream = new ManualControlStream(options.runId, this.mapper, options.rateLimit);
    this.telemetry = new ControlTelemetryTracker();
    this.socket = options.socket;
    this.now = options.now ?? (() => performance.now());
    this.onFrame = options.onFrame;
    this.onRunEnded = options.onRunEnded;
  }

  get sent(): readonly ControlMessage[] {
    return this.sentMessages;
  }

  get recordedControls(): readonly RecordedControl[] {
    return this.telemetry.recordedControls;
  }

  get isActive(): boolean {
    return this.active;
  }

  /**
   * Handle a DOM keyboard event (keydown/keyup). Ignores key repeat and events coming from text inputs.
   * Returns the emitted protocol control messages (if any).
   */
  handleKeyboardEvent(
    event: Pick<KeyboardEvent, "type" | "code" | "repeat" | "timeStamp"> & {
      readonly target?: EventTarget | { readonly tagName?: string; readonly isContentEditable?: boolean } | null;
    },
  ): ControlMessage[] {
    if (!this.active) return [];
    if (event.repeat) return [];
    const target = event.target as { readonly tagName?: string; readonly isContentEditable?: boolean } | null | undefined;
    const tag = target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
      return [];
    }
    const pressed = event.type === "keydown";
    if (event.type !== "keydown" && event.type !== "keyup") return [];
    this.mapper.setKey(event.code, pressed);
    const ts = Number.isFinite(event.timeStamp) && event.timeStamp > 0 ? event.timeStamp : this.now();
    return this.emit(this.stream.poll(this.now()), ts);
  }

  updatePointer(sample: PointerSample, inputTimestampMs?: number): ControlMessage[] {
    if (!this.active) return [];
    this.mapper.setPointer(sample);
    const nowMs = this.now();
    return this.emit(this.stream.poll(nowMs), inputTimestampMs ?? nowMs);
  }

  updateGamepad(snapshot: GamepadSnapshot | null, inputTimestampMs?: number): ControlMessage[] {
    if (!this.active) return [];
    this.mapper.setGamepad(snapshot);
    const nowMs = this.now();
    return this.emit(this.stream.poll(nowMs), inputTimestampMs ?? nowMs);
  }

  flush(): ControlMessage[] {
    if (!this.active) return [];
    const nowMs = this.now();
    return this.emit(this.stream.flush(nowMs), nowMs);
  }

  releaseAll(): ControlMessage[] {
    const nowMs = this.now();
    return this.emit(this.stream.releaseAll(nowMs), nowMs);
  }

  /** Feed a raw WebSocket payload (JSON text or binary frame ArrayBuffer) from the core. */
  handleServerPayload(payload: string | ArrayBuffer, renderedAtMs?: number): Frame | null {
    const t = renderedAtMs ?? this.now();
    if (payload instanceof ArrayBuffer) {
      if (this.bodyIds.length === 0) return null;
      const frame = decodeBinaryFrame(payload, this.runId, this.bodyIds);
      this.consumeFrame(frame, t);
      return frame;
    }
    const msg = JSON.parse(payload) as ServerMessage;
    if (msg.type === "run_started" && msg.run_id === this.runId) {
      this.bodyIds = msg.bodies.map((b) => b.id);
      return null;
    }
    if (msg.type === "frame" && msg.run_id === this.runId) {
      this.consumeFrame(msg, t);
      return msg;
    }
    if (msg.type === "run_ended" && msg.run_id === this.runId) {
      this.active = false;
      this.onRunEnded?.(msg, this.telemetry.recordedControls);
      return null;
    }
    return null;
  }

  /**
   * Notify the tracker that `frame` has actually been drawn to the canvas at `renderedAtMs`
   * (useful when the renderer draws asynchronously in `requestAnimationFrame`).
   */
  recordFramePainted(frame: Frame, renderedAtMs?: number): ControlIndicatorSnapshot {
    this.telemetry.onFrameRendered(frame, renderedAtMs ?? this.now());
    const snap = this.telemetry.snapshot();
    this.onFrame?.(frame, snap);
    return snap;
  }

  /** Attach window keydown/keyup/blur listeners; returns a cleanup disposer. */
  attachWindowListeners(win: Pick<Window, "addEventListener" | "removeEventListener">): () => void {
    const onKey = (ev: Event) => {
      this.handleKeyboardEvent(ev as KeyboardEvent);
    };
    const onBlur = () => {
      this.releaseAll();
    };
    win.addEventListener("keydown", onKey);
    win.addEventListener("keyup", onKey);
    win.addEventListener("blur", onBlur);
    return () => {
      win.removeEventListener("keydown", onKey);
      win.removeEventListener("keyup", onKey);
      win.removeEventListener("blur", onBlur);
    };
  }

  private consumeFrame(frame: Frame, renderedAtMs: number): void {
    this.telemetry.onFrameRendered(frame, renderedAtMs);
    this.onFrame?.(frame, this.telemetry.snapshot());
  }

  private emit(emissions: readonly { readonly message: ControlMessage }[], inputTsMs: number): ControlMessage[] {
    const sent: ControlMessage[] = [];
    for (const item of emissions) {
      if (this.socket.readyState === WS_OPEN) {
        this.socket.send(JSON.stringify(item.message));
        this.sentMessages.push(item.message);
        if (item.message.seq !== undefined && item.message.seq !== null) {
          this.telemetry.recordInputSent(item.message.seq, inputTsMs);
        }
        sent.push(item.message);
      }
    }
    return sent;
  }
}

export type { RunStarted };
