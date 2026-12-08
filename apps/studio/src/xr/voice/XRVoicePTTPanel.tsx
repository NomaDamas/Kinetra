import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import { XR_VOICE_MS_PER_SECOND, type XRVoicePhase, type XRVoicePTTState } from "./contract.ts";
import type { XRVoicePTTController } from "./controller.ts";
import "./voice.css";

/**
 * Self-contained Spatial Push-to-Talk & Transcript Confirmation Panel (`XR-04a`, Issue #218).
 *
 * Exposes:
 * - Hold-to-talk (PTT) button (`onPointerDown` -> `startRecording`, `onPointerUp`/`onPointerCancel` -> `stopRecording`)
 * - Live recording timer & transcribing indicator (strictly non-always-on)
 * - Spatial transcript display & editable text field before execution (DoD #2, I6)
 * - Confidence & `[확인 필요]` / warning / forbidden rejection badges
 * - Explicit confirm button (with 2-step confirmation label for destructive `delete`) and cancel button
 */

export interface XRVoicePTTPanelProps {
  readonly controller: XRVoicePTTController;
  readonly nowMs?: () => number;
  readonly className?: string;
}

const PHASE_LABELS: Readonly<Record<XRVoicePhase, string>> = Object.freeze({
  idle: "누르고 말하기 대기",
  recording: "녹음 중… (떼면 받아쓰기)",
  transcribing: "받아쓰기 중…",
  awaiting_confirmation: "인식문 확인 대기",
  awaiting_second_confirmation: "삭제 2단계 확인 필요",
  needs_review: "[확인 필요] 인식문 검토",
  rejected: "허용되지 않은 요청",
  dispatching: "에이전트 전달 중…",
  dispatched: "명령 전달됨",
  cancelled: "취소됨",
  error: "음성 처리 오류",
});

export function XRVoicePTTPanel({
  controller,
  nowMs,
  className,
}: XRVoicePTTPanelProps): ReactElement {
  const [state, setState] = useState<XRVoicePTTState>(() => controller.currentState);
  const [draftText, setDraftText] = useState<string>(
    () => controller.currentState.confirmation?.displayTranscript ?? "",
  );

  useEffect(() => {
    setState(controller.currentState);
    setDraftText(controller.currentState.confirmation?.displayTranscript ?? "");
    return controller.subscribe((next) => {
      setState(next);
      setDraftText(next.confirmation?.displayTranscript ?? "");
    });
  }, [controller]);

  const currentTime = (): number => (nowMs ? nowMs() : Date.now());
  const confirmation = state.confirmation;

  const handlePttPress = (): void => {
    void controller.startRecording("ui-button", { timeMs: currentTime() });
  };

  const handlePttRelease = (): void => {
    void controller.stopRecording({ timeMs: currentTime() });
  };

  const handleTranscriptChange = (value: string): void => {
    setDraftText(value);
    controller.editTranscript(value, { timeMs: currentTime() });
  };

  const handleConfirm = (): void => {
    void controller.confirm({ timeMs: currentTime() });
  };

  const handleConfirmAsPrompt = (): void => {
    void controller.confirmAsAgentPrompt({ timeMs: currentTime() });
  };

  const handleCancel = (): void => {
    if (state.recording.active) {
      void controller.cancelRecording(currentTime());
    } else {
      controller.cancel();
    }
  };

  const confirmButtonLabel =
    confirmation && confirmation.requiredConfirmations === 2
      ? confirmation.confirmations === 0
        ? "삭제 1단계 확인"
        : "삭제 최종 확정 (2/2)"
      : "확인 후 실행";

  return (
    <section
      className={className ? `kin-xr-voice ${className}` : "kin-xr-voice"}
      aria-label="XR 누르고 말하기 음성 패널"
      data-testid="xr-voice-ptt-panel"
      data-voice-phase={state.phase}
      data-recording={state.recording.active ? "true" : "false"}
      data-always-listening="false"
    >
      <div className="kin-xr-voice-header">
        <span className="kin-xr-voice-title">XR 음성 에이전트 (PTT)</span>
        <span className="kin-xr-voice-phase" data-testid="xr-voice-phase-label">
          {PHASE_LABELS[state.phase]}
        </span>
      </div>

      <div className="kin-xr-voice-controls">
        <button
          type="button"
          className="kin-xr-voice-ptt-btn"
          data-testid="xr-voice-ptt-btn"
          aria-pressed={state.recording.active}
          onPointerDown={handlePttPress}
          onPointerUp={handlePttRelease}
          onPointerCancel={handleCancel}
        >
          {state.recording.active ? "녹음 중… (떼어 전송)" : "누르고 말하기"}
        </button>

        {state.recording.active ? (
          <span className="kin-xr-voice-timer" data-testid="xr-voice-recording-timer">
            {(state.recording.elapsedMs / XR_VOICE_MS_PER_SECOND).toFixed(1)}s
          </span>
        ) : null}
      </div>

      {confirmation ? (
        <div
          className="kin-xr-voice-card"
          role="dialog"
          aria-label="음성 인식문 확인"
          data-testid="xr-voice-confirmation-card"
          data-action={confirmation.command.action}
          data-status={confirmation.command.status}
        >
          <div className="kin-xr-voice-card-meta">
            <span data-testid="xr-voice-action-summary">{confirmation.summaryLabel}</span>
            <span className="kin-xr-voice-confidence" data-testid="xr-voice-confidence">
              신뢰도 {Math.round(confirmation.command.confidence * 100)}%
            </span>
          </div>

          <label className="kin-xr-voice-transcript-label">
            <span>인식문 (수정 후 확인 가능)</span>
            <input
              type="text"
              className="kin-xr-voice-transcript-input"
              data-testid="xr-voice-transcript-input"
              aria-label="음성 인식문"
              value={draftText}
              onChange={(e) => handleTranscriptChange(e.target.value)}
            />
          </label>

          {confirmation.command.warnings.length > 0 ? (
            <ul className="kin-xr-voice-warnings" data-testid="xr-voice-warnings">
              {confirmation.command.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          ) : null}

          {confirmation.command.reasons.length > 0 ? (
            <ul className="kin-xr-voice-reasons" data-testid="xr-voice-reasons">
              {confirmation.command.reasons.map((r) => (
                <li key={`${r.code}:${r.message}`}>
                  [{r.code}] {r.message}
                </li>
              ))}
            </ul>
          ) : null}

          <div className="kin-xr-voice-card-actions">
            {confirmation.canConfirm ? (
              <button
                type="button"
                className={
                  confirmation.command.requiresDoubleConfirm
                    ? "kin-xr-voice-btn kin-xr-voice-btn-danger"
                    : "kin-xr-voice-btn kin-xr-voice-btn-primary"
                }
                data-testid="xr-voice-confirm-btn"
                onClick={handleConfirm}
              >
                {confirmButtonLabel}
              </button>
            ) : null}

            {confirmation.canConfirmAsAgentPrompt ? (
              <button
                type="button"
                className="kin-xr-voice-btn"
                data-testid="xr-voice-confirm-prompt-btn"
                onClick={handleConfirmAsPrompt}
              >
                에이전트 요청으로 전달
              </button>
            ) : null}

            <button
              type="button"
              className="kin-xr-voice-btn"
              data-testid="xr-voice-cancel-btn"
              onClick={handleCancel}
            >
              취소
            </button>
          </div>
        </div>
      ) : null}

      {state.lastDispatch && state.phase === "dispatched" ? (
        <p className="kin-xr-voice-status" data-testid="xr-voice-dispatch-status">
          {state.lastDispatch.message}
        </p>
      ) : null}

      {state.lastError ? (
        <p className="kin-xr-voice-error" role="alert" data-testid="xr-voice-error">
          {state.lastError}
        </p>
      ) : null}
    </section>
  );
}
