import type {
  Applied,
  Hello,
  Origin,
  Project,
  ProtocolError,
  Resumed,
  ServerMessage,
  Snapshot,
  Subscribe,
  VerdictState,
} from "@kinetra/schemas";
import { applyProjectChanges } from "../planetSwitch.ts";

/**
 * Read-only document channel client for the Studio viewport (`client-adapter.md` 3.1, C-05a).
 *
 * Rules enforced:
 * - D1/D3: Client keeps a read-only `Project` copy updated only by `snapshot` and `applied`
 *   via `applyProjectChanges` (never re-implements the command applier).
 * - D2: Enforces strict revision monotonicity (`applied.revision === state.revision + 1`).
 * - D6: Supports reconnect resume via `(after_revision, epoch)`.
 * - G5: Speaks protocol version 1 and ignores unknown server message types.
 * - G-08: Surfaces `applied.origin` (including `"mcp"`) so external MCP edits reflect
 *   immediately in the viewport and show their origin badge.
 */

export const DOCUMENT_PROTOCOL_VERSION = 2 as const;

export type DocumentConnectionStatus =
  | "disconnected"
  | "connecting"
  | "handshaking"
  | "subscribed"
  | "error";

export interface AppliedUpdateMeta {
  readonly revision: number;
  readonly id: string;
  readonly cause: Applied["cause"];
  readonly origin: Origin;
  readonly commandType: Applied["command"]["type"];
}

export interface DocumentChannelState {
  readonly status: DocumentConnectionStatus;
  readonly projectId: string | null;
  readonly epoch: string | null;
  readonly revision: number | null;
  readonly verdict: VerdictState;
  readonly project: Project | null;
  readonly lastApplied: AppliedUpdateMeta | null;
  readonly appliedHistory: readonly AppliedUpdateMeta[];
  readonly lastError: string | null;
}

export function createInitialDocumentState(
  initialProject: Project | null = null,
): DocumentChannelState {
  return {
    status: "disconnected",
    projectId: null,
    epoch: null,
    revision: initialProject ? 0 : null,
    verdict: "none",
    project: initialProject,
    lastApplied: null,
    appliedHistory: [],
    lastError: null,
  };
}

export function createHelloMessage(): Hello {
  return { type: "hello", protocol: DOCUMENT_PROTOCOL_VERSION };
}

export function createSubscribeMessage(params: {
  readonly projectId: string;
  readonly afterRevision?: number | null;
  readonly epoch?: string | null;
}): Subscribe {
  if (params.afterRevision != null && params.epoch != null) {
    return {
      type: "subscribe",
      project: params.projectId,
      after_revision: params.afterRevision,
      epoch: params.epoch,
    };
  }
  return {
    type: "subscribe",
    project: params.projectId,
  };
}

export interface DocumentMessageResult {
  readonly state: DocumentChannelState;
  readonly outbound: readonly (Hello | Subscribe)[];
  readonly ignoredType?: string;
}

/**
 * Pure protocol state transition for one incoming server message on the document channel.
 */
export function reduceDocumentServerMessage(
  state: DocumentChannelState,
  message: ServerMessage | { readonly type: string },
  targetProjectId?: string,
): DocumentMessageResult {
  switch (message.type) {
    case "hello": {
      const hello = message as Hello;
      if (hello.protocol !== DOCUMENT_PROTOCOL_VERSION) {
        return {
          state: {
            ...state,
            status: "error",
            lastError: `지원하지 않는 프로토콜 버전: ${hello.protocol}`,
          },
          outbound: [],
        };
      }
      const projectId = targetProjectId ?? state.projectId;
      if (!projectId) {
        return {
          state: { ...state, status: "handshaking", lastError: null },
          outbound: [],
        };
      }
      const canResume =
        state.projectId === projectId && state.revision !== null && state.epoch !== null;
      return {
        state: { ...state, status: "handshaking", projectId, lastError: null },
        outbound: [
          createSubscribeMessage({
            projectId,
            afterRevision: canResume ? state.revision : undefined,
            epoch: canResume ? state.epoch : undefined,
          }),
        ],
      };
    }

    case "snapshot": {
      const snap = message as Snapshot;
      return {
        state: {
          ...state,
          status: "subscribed",
          projectId: snap.project_id,
          epoch: snap.epoch,
          revision: snap.revision,
          verdict: snap.verdict,
          project: snap.project,
          lastError: null,
        },
        outbound: [],
      };
    }

    case "resumed": {
      const resumed = message as Resumed;
      if (state.epoch !== resumed.epoch || state.revision !== resumed.after_revision) {
        return {
          state: {
            ...state,
            status: "error",
            lastError: "재접속 개정 번호가 일치하지 않습니다",
          },
          outbound: [],
        };
      }
      return {
        state: {
          ...state,
          status: "subscribed",
          projectId: resumed.project_id,
          lastError: null,
        },
        outbound: [],
      };
    }

    case "applied": {
      const applied = message as Applied;
      if (!state.project || state.revision === null) {
        return {
          state: {
            ...state,
            status: "error",
            lastError: "스냅샷 없이 applied 메시지를 받았습니다",
          },
          outbound: [],
        };
      }
      if (applied.revision !== state.revision + 1) {
        return {
          state: {
            ...state,
            status: "error",
            lastError: `개정 번호 누락: 기대 ${state.revision + 1}, 수신 ${applied.revision}`,
          },
          outbound: [],
        };
      }
      const nextProject = applyProjectChanges(state.project, applied.changes);
      const meta: AppliedUpdateMeta = {
        revision: applied.revision,
        id: applied.id,
        cause: applied.cause,
        origin: applied.origin,
        commandType: applied.command.type,
      };
      return {
        state: {
          ...state,
          status: "subscribed",
          revision: applied.revision,
          verdict: applied.verdict,
          project: nextProject,
          lastApplied: meta,
          appliedHistory: [...state.appliedHistory, meta],
          lastError: null,
        },
        outbound: [],
      };
    }

    case "error": {
      const err = message as ProtocolError;
      return {
        state: {
          ...state,
          status: err.fatal ? "error" : state.status,
          lastError: err.message,
        },
        outbound: [],
      };
    }

    case "accepted":
    case "rejected":
    case "run_started":
    case "frame":
    case "run_ended":
      return { state, outbound: [] };

    default:
      // Rule G5: clients ignore unknown message types.
      return { state, outbound: [], ignoredType: message.type };
  }
}

export interface DocumentSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export interface DocumentChannelClientOptions {
  readonly url: string;
  readonly projectId: string;
  readonly onStateChange: (state: DocumentChannelState) => void;
  readonly createSocket?: (url: string) => DocumentSocketLike;
}

/**
 * Live WebSocket subscriber for the Core Hub document channel (`ws://127.0.0.1:<port>`).
 * Used to mirror edits from UI, Agent, or Claude Code MCP (`origin: "mcp"`) into the viewport.
 */
export class DocumentChannelClient {
  private readonly options: DocumentChannelClientOptions;
  private socket: DocumentSocketLike | null = null;
  private currentState: DocumentChannelState = createInitialDocumentState();

  constructor(options: DocumentChannelClientOptions) {
    this.options = options;
  }

  get state(): DocumentChannelState {
    return this.currentState;
  }

  connect(): void {
    this.disconnect();
    this.updateState({
      ...this.currentState,
      status: "connecting",
      projectId: this.options.projectId,
      lastError: null,
    });

    const factory =
      this.options.createSocket ??
      ((url: string): DocumentSocketLike => new WebSocket(url) as unknown as DocumentSocketLike);
    const ws = factory(this.options.url);
    this.socket = ws;

    ws.addEventListener("open", () => {
      this.updateState({ ...this.currentState, status: "handshaking" });
      ws.send(JSON.stringify(createHelloMessage()));
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let parsed: ServerMessage | { readonly type: string };
      try {
        parsed = JSON.parse(event.data) as ServerMessage | { readonly type: string };
      } catch {
        this.updateState({
          ...this.currentState,
          status: "error",
          lastError: "문서 채널 JSON 파싱 오류",
        });
        return;
      }
      const { state: next, outbound } = reduceDocumentServerMessage(
        this.currentState,
        parsed,
        this.options.projectId,
      );
      this.updateState(next);
      for (const msg of outbound) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify(msg));
        }
      }
    });

    ws.addEventListener("close", () => {
      if (this.socket === ws) {
        this.socket = null;
        this.updateState({ ...this.currentState, status: "disconnected" });
      }
    });

    ws.addEventListener("error", () => {
      this.updateState({
        ...this.currentState,
        status: "error",
        lastError: "문서 채널 연결 오류",
      });
    });
  }

  disconnect(): void {
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      ws.close();
    }
  }

  private updateState(next: DocumentChannelState): void {
    this.currentState = next;
    this.options.onStateChange(next);
  }
}
