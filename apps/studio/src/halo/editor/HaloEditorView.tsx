/**
 * SC-08 Halo Editor React View (`H-02a`, Issue #192).
 *
 * Implements the fixed four-segment Halo composition workflow (`질문 → 시도 → 판정 공개 → 엔드카드`):
 * - 16:9 preview stage with opaque `color.bg.panel` caption plate and explicit play/pause control
 *   (WCAG 2.2.2: never auto-plays).
 * - Right-hand 320px segment editor panel:
 *   - Segment duration input (`s`, `ValueBadge` `default` → `declared`, range validation).
 *   - Camera preset selector (4 H-01a presets: `추적`, `고정`, `궤도`, `부품 근접`, plus custom presets)
 *     with V4 notice `"카메라는 궤적을 바꾸지 않습니다"`.
 *   - Progressive disclosure accordions (at most one open at a time, SC-08 0절 4항):
 *     - `자막`: editable question copy + locked mandatory verdict/attempt/L3 captions (no disable switch).
 *     - `시도` (only when `시도` segment is selected): recorded attempts checklist (▲ failure cause + time,
 *       success attempts) with `"기록된 궤적 그대로입니다"`.
 *     - `더 보기`: camera preset kind labels & viewpoint transition keyframes list (`키프레임 추가` / delete).
 * - Bottom V4 trajectory integrity strip (`"궤적 해시 같음 · 편집은 길이·카메라·자막만 바꿉니다"` or SC-08 S14
 *   mismatch error) + proportional 4-segment timeline cards with keyboard arrow navigation (SC-08 S18).
 * - SC-08 states: empty state (S15), invalid verdict banner & explicit fallback (S11), export lock
 *   reasons (S12), trajectory hash mismatch (S14), and engine offline chip (S17).
 * - Strict SC-08 0절 compliance:
 *   - 0 `primary` buttons inside the editor surface (SC-01 top bar `내보내기` is the sole primary action;
 *     optionally rendered when `showExportAction` is true with `data-primary="1"`).
 *   - All numeric values carry explicit units + `ValueBadge`.
 *   - Evidence color denotes evidence strength only (never green success / red failure).
 */

import { EvidenceLevel, ValueBadge, type ValueBadgeKind } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, PlayIcon, WarningIcon } from "../../icons.tsx";
import { PLANET_LABELS } from "../../state.ts";
import {
  CAMERA_PRESET_KIND_LABELS,
  formatDurationSeconds,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  HaloEditor,
  SEGMENT_DURATION_BOUNDS_S,
  type HaloAccordionSection,
  type HaloCaptionLine,
  type HaloEditorState,
  type HaloExportLockReason,
  type HaloSegmentId,
  type HaloVerdictContext,
} from "./contract.ts";
import "./halo-editor.css";

export interface HaloEditorViewProps {
  /** Stateful `HaloEditor` controller owning the composition & V4 trajectory audit. */
  readonly editor: HaloEditor;
  /** Optional callback fired whenever editor state mutates. */
  readonly onStateChange?: (state: HaloEditorState) => void;
  /** Optional callback when the user clicks the empty-state `"실행 모드로"` CTA (SC-08 S15). */
  readonly onGoToRunMode?: () => void;
  /** Optional callback when the user clicks `"판정으로 가기"` on an invalidated verdict (SC-08 S11). */
  readonly onGoToJudgeMode?: () => void;
  /** Optional callback when the user clicks `"다시 연결"` while offline (SC-08 S17). */
  readonly onReconnectEngine?: () => void;
  /** Optional callback when the user triggers export (`내보내기`, only when `showExportButton` is true). */
  readonly onRequestExport?: (state: HaloEditorState) => void;
  /** Optional callback when a V5 `ValueBadge` is inspected. */
  readonly onInspectBadge?: (fieldLabel: string, kind: ValueBadgeKind, refText: string) => void;
  /**
   * When true, renders the SC-08 single primary `내보내기` action in the editor header bar
   * (for standalone SC-08 view / preview). Inside `StudioShell`, SC-01 top bar owns `내보내기`
   * so leave this `false` (default) to keep `primary` button count strictly 1 per screen.
   */
  readonly showExportButton?: boolean;
}

function LockIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="5.5" width="7" height="5" rx="1" />
      <path d="M4 5.5V4a2 2 0 1 1 4 0v1.5" />
    </svg>
  );
}

function PauseIcon(): ReactElement {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <rect x="2" y="1.5" width="2.2" height="7" fill="currentColor" />
      <rect x="5.8" y="1.5" width="2.2" height="7" fill="currentColor" />
    </svg>
  );
}

function renderEvidenceBadgeForVerdict(verdict: HaloVerdictContext, narrow = false): ReactElement {
  if (verdict.kind === "none") {
    return <EvidenceLevel level="L1" narrow={narrow} />;
  }
  if (verdict.kind === "invalid") {
    return <EvidenceLevel level="none" reason="invalid" />;
  }
  if (verdict.code === "OUT_OF_MODEL") {
    return <EvidenceLevel level="none" reason="out-of-model" />;
  }
  return <EvidenceLevel level="L2" verdict={verdict.code} />;
}

function renderCaptionBadge(
  line: HaloCaptionLine,
  onInspectBadge?: (fieldLabel: string, kind: ValueBadgeKind, refText: string) => void,
): ReactElement | null {
  if (!line.badge) return null;
  if (line.badge === "sim") {
    return (
      <ValueBadge
        kind="sim"
        stale={line.stale}
        modifier={line.badgeModifier}
        aria-label={`${line.text} 출처 배지`}
        onClick={() => onInspectBadge?.(line.id, "sim", line.text)}
      />
    );
  }
  return (
    <ValueBadge
      kind={line.badge}
      modifier={line.badgeModifier}
      aria-label={`${line.text} 출처 배지`}
      onClick={() => onInspectBadge?.(line.id, line.badge!, line.text)}
    />
  );
}

export function HaloEditorView({
  editor,
  onStateChange,
  onGoToRunMode,
  onGoToJudgeMode,
  onReconnectEngine,
  onRequestExport,
  onInspectBadge,
  showExportButton = false,
}: HaloEditorViewProps): ReactElement {
  const [version, setVersion] = useState(0);
  const [durationDraft, setDurationDraft] = useState<string>(() =>
    formatDurationSeconds(editor.getState().segments[editor.getState().selectedSegmentId].durationS),
  );
  const [durationError, setDurationError] = useState<string | null>(null);
  const [keyframeTimeDraft, setKeyframeTimeDraft] = useState("1.0");
  const [keyframePresetDraft, setKeyframePresetDraft] = useState<string>(
    () => editor.listCameraPresets()[0]?.id ?? "preset-follow",
  );
  const [keyframeError, setKeyframeError] = useState<string | null>(null);

  const commit = useCallback(
    (nextState?: HaloEditorState): void => {
      setVersion((v) => v + 1);
      onStateChange?.(nextState ?? editor.getState());
    },
    [editor, onStateChange],
  );

  // Read fresh snapshot on every render triggered by `version` or `editor` change.
  const state = useMemo(() => {
    void version;
    return editor.getState();
  }, [editor, version]);

  const selectedSegment = state.segments[state.selectedSegmentId];
  const timings = useMemo(() => {
    void version;
    return editor.getSegmentTimings();
  }, [editor, version]);
  const totalDurationS = useMemo(() => {
    void version;
    return editor.getTotalDurationS();
  }, [editor, version]);
  const effectiveVerdict = useMemo(() => {
    void version;
    return editor.getEffectiveVerdict();
  }, [editor, version]);
  const captions = useMemo(() => {
    void version;
    return editor.getCaptionsForSegment(state.selectedSegmentId, PLANET_LABELS[state.planet]);
  }, [editor, version, state.selectedSegmentId, state.planet]);
  const endCardSummary = useMemo(() => {
    void version;
    return editor.getEndCardAttemptSummary();
  }, [editor, version]);
  const exportLocks: readonly HaloExportLockReason[] = useMemo(() => {
    void version;
    return editor.getExportLocks();
  }, [editor, version]);
  const cameraPresets = useMemo(() => {
    void version;
    return editor.listCameraPresets();
  }, [editor, version]);
  const cameraKeyframes = useMemo(() => {
    void version;
    return editor.listCameraKeyframes();
  }, [editor, version]);

  // Synchronize duration text input when segment selection changes.
  useEffect(() => {
    setDurationDraft(formatDurationSeconds(selectedSegment.durationS));
    setDurationError(null);
  }, [selectedSegment.id, selectedSegment.durationS]);

  // Esc closes open accordion (SC-08 6절).
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape" && editor.getState().openAccordion !== "none") {
        event.preventDefault();
        commit(editor.closeAccordion());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editor, commit]);

  const handleSelectSegment = (id: HaloSegmentId): void => {
    commit(editor.selectSegment(id));
  };

  const handleSegmentCardKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      commit(editor.stepSegment(1));
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      commit(editor.stepSegment(-1));
    }
  };

  const handleDurationChange = (raw: string): void => {
    setDurationDraft(raw);
    const trimmed = raw.trim();
    if (trimmed === "") {
      setDurationError(`${selectedSegment.label} 길이를 입력하세요 (s).`);
      return;
    }
    const parsed = Number(trimmed);
    const { state: nextState, error } = editor.setSegmentDuration(selectedSegment.id, parsed);
    if (error) {
      setDurationError(error.message);
      commit(nextState);
    } else {
      setDurationError(null);
      commit(nextState);
    }
  };

  const handleCameraChange = (presetId: string): void => {
    commit(editor.setSegmentCameraPreset(selectedSegment.id, presetId));
  };

  const handleToggleAccordion = (section: Exclude<HaloAccordionSection, "none">): void => {
    commit(editor.toggleAccordion(section));
  };

  const handleTogglePlay = (): void => {
    commit(editor.setPlaying(!state.playing));
  };

  const handleToggleAttempt = (runId: string): void => {
    commit(editor.toggleAttemptSelection(runId));
  };

  const handleQuestionChange = (nextText: string): void => {
    commit(editor.setQuestionText(nextText));
  };

  const handleAddKeyframe = (): void => {
    const parsedTime = Number(keyframeTimeDraft.trim());
    if (!Number.isFinite(parsedTime) || parsedTime < 0) {
      setKeyframeError("시각(s)은 0 이상의 숫자여야 합니다.");
      return;
    }
    try {
      editor.addCameraKeyframe({
        simTimeS: parsedTime,
        presetId: keyframePresetDraft,
      });
      setKeyframeError(null);
      commit();
    } catch (err: unknown) {
      setKeyframeError(err instanceof Error ? err.message : "키프레임을 추가할 수 없습니다.");
    }
  };

  const handleRemoveKeyframe = (id: string): void => {
    editor.removeCameraKeyframe(id);
    commit();
  };

  const planetLabel = PLANET_LABELS[state.planet];
  const bounds = SEGMENT_DURATION_BOUNDS_S[selectedSegment.id];
  const exportBlocked = exportLocks.length > 0;
  const isEmpty = state.attempts.length === 0;

  // SC-08 S15: Empty state when no recorded run exists
  if (isEmpty) {
    return (
      <section
        className="kin-halo-editor kin-halo-editor--empty"
        aria-label="Halo 편집기"
        data-halo-editor="empty"
      >
        <div className="kin-halo-empty">
          <h2 className="kin-halo-empty__heading">{HALO_HONESTY_COPY.emptyHeading}</h2>
          <p className="kin-halo-empty__detail">{HALO_HONESTY_COPY.emptyDetail}</p>
          <button
            type="button"
            className="kin-halo-btn kin-halo-btn--secondary"
            onClick={() => onGoToRunMode?.()}
          >
            {HALO_HONESTY_COPY.emptyAction}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="kin-halo-editor" aria-label="Halo 편집기" data-halo-editor="ready">
      {/* Optional standalone status/export strip (offline chip, evidence badge, optional primary export) */}
      {(showExportButton || !state.engineOnline) && (
        <div className="kin-halo-editor__topbar">
          <div className="kin-halo-editor__topbar-meta">
            <span className="kin-halo-editor__project">
              {state.projectName} · {planetLabel}
            </span>
            {renderEvidenceBadgeForVerdict(effectiveVerdict, true)}
            {!state.engineOnline && (
              <span className="kin-halo-offline-chip" role="status">
                <WarningIcon />
                <span>{HALO_HONESTY_COPY.engineOfflineChip}</span>
                {onReconnectEngine && (
                  <button
                    type="button"
                    className="kin-halo-btn kin-halo-btn--ghost"
                    onClick={onReconnectEngine}
                  >
                    다시 연결
                  </button>
                )}
              </span>
            )}
          </div>
          {showExportButton && (
            <button
              type="button"
              className="kin-halo-btn kin-halo-btn--primary"
              data-primary="1"
              data-ctl="내보내기"
              disabled={exportBlocked}
              title={exportBlocked ? exportLocks[0]?.title : "Halo 영상 내보내기"}
              onClick={() => {
                if (!exportBlocked) onRequestExport?.(editor.getState());
              }}
            >
              내보내기
            </button>
          )}
        </div>
      )}

      {/* Main two-column workspace: 16:9 preview + 320px segment editor panel */}
      <div className="kin-halo-editor__main">
        {/* 16:9 Preview Stage */}
        <div className="kin-halo-stage">
          <div
            className="kin-halo-preview"
            data-halo-segment-preview={selectedSegment.id}
            aria-label={`Halo 미리보기 — ${selectedSegment.label}`}
          >
            <div className="kin-halo-preview__top-meta">
              <span className="kin-halo-preview__proto-label">
                {HALO_HONESTY_COPY.scenePrototypeLabel}
              </span>
              <span className="kin-halo-preview__segment-pill">
                {selectedSegment.label} · {formatDurationSeconds(selectedSegment.durationS)} s
              </span>
            </div>

            {state.verdict.kind === "invalid" && !state.allowExportWithoutVerdict && (
              <div className="kin-halo-banner kin-halo-banner--invalid" role="status">
                <div className="kin-halo-banner__text">
                  <EvidenceLevel level="none" reason="invalid" />
                </div>
                <div className="kin-halo-banner__actions">
                  <button
                    type="button"
                    className="kin-halo-btn kin-halo-btn--secondary"
                    onClick={() => onGoToJudgeMode?.()}
                  >
                    판정으로 가기
                  </button>
                  <button
                    type="button"
                    className="kin-halo-btn kin-halo-btn--secondary"
                    onClick={() => commit(editor.setAllowExportWithoutVerdict(true))}
                  >
                    판정 없이 내보내기
                  </button>
                </div>
              </div>
            )}

            {/* Opaque caption plate (`color.bg.panel`, SC-08 2.1절) */}
            <div className="kin-halo-caption-plate" data-halo-caption-plate="1">
              {selectedSegment.id === "verdict_reveal" || selectedSegment.id === "end_card" ? (
                <div className="kin-halo-caption-plate__evidence">
                  {renderEvidenceBadgeForVerdict(effectiveVerdict)}
                  {effectiveVerdict.kind === "valid" && effectiveVerdict.stale && (
                    <span className="kin-halo-stale-note">
                      {HALO_HONESTY_COPY.stalePrefix}
                      {effectiveVerdict.computedAt ? ` ${effectiveVerdict.computedAt}` : ""}
                    </span>
                  )}
                </div>
              ) : null}

              <ul className="kin-halo-caption-list">
                {captions.map((line) => (
                  <li
                    key={line.id}
                    className={`kin-halo-caption-line kin-halo-caption-line--${line.role}`}
                    data-caption-role={line.role}
                    data-caption-locked={line.locked ? "1" : "0"}
                  >
                    <span className="kin-halo-caption-line__text">{line.text}</span>
                    {renderCaptionBadge(line, onInspectBadge)}
                  </li>
                ))}
              </ul>
            </div>

            {/* Preview playback control (SC-08 5.1절 ⑦) */}
            <div className="kin-halo-preview__controls">
              <button
                type="button"
                className="kin-halo-btn kin-halo-btn--secondary"
                data-ctl="미리보기 재생"
                aria-pressed={state.playing}
                onClick={handleTogglePlay}
              >
                {state.playing ? <PauseIcon /> : <PlayIcon />}
                <span>{state.playing ? "일시정지" : "미리보기"}</span>
              </button>
              <span className="kin-halo-preview__time">
                {formatDurationSeconds(state.playheadS)} / {formatDurationSeconds(totalDurationS)} s
              </span>
            </div>
          </div>

          {/* Export lock reasons (SC-08 S12 / S14) */}
          {exportLocks.length > 0 && (
            <div className="kin-halo-locks" role="alert" data-halo-export-locks="1">
              {exportLocks.map((lock) => (
                <div
                  key={lock.code}
                  className={`kin-halo-lock-item kin-halo-lock-item--${
                    lock.code === "TRAJECTORY_HASH_MISMATCH" ? "danger" : "warning"
                  }`}
                  data-lock-code={lock.code}
                >
                  <WarningIcon />
                  <div className="kin-halo-lock-item__body">
                    <strong className="kin-halo-lock-item__title">{lock.title}</strong>
                    <span className="kin-halo-lock-item__detail">{lock.detail}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right-hand 320px Segment Editor Panel (SC-08 2.1절) */}
        <aside className="kin-halo-panel" aria-label="구간 편집">
          <header className="kin-halo-panel__header">
            <h2 className="kin-halo-panel__title">구간 편집</h2>
            <span className="kin-halo-panel__segment-name" data-selected-segment={selectedSegment.id}>
              {selectedSegment.label}
            </span>
          </header>

          {/* ⑤ Duration field (`s` + V5 ValueBadge) */}
          <div className="kin-halo-field">
            <div className="kin-halo-field__label-row">
              <label htmlFor="halo-segment-duration" className="kin-halo-field__label">
                길이
              </label>
              <ValueBadge
                kind={selectedSegment.durationProvenance.badge}
                aria-label="구간 길이 출처 배지"
                onClick={() =>
                  onInspectBadge?.(
                    "구간 길이",
                    selectedSegment.durationProvenance.badge,
                    selectedSegment.durationProvenance.source.ref,
                  )
                }
              />
            </div>
            <div className="kin-halo-field__input-row">
              <input
                id="halo-segment-duration"
                type="number"
                step="0.5"
                min={bounds.minS}
                max={bounds.maxS}
                value={durationDraft}
                data-ctl="길이"
                aria-invalid={durationError !== null}
                className={
                  durationError
                    ? "kin-halo-input kin-halo-input--error"
                    : "kin-halo-input"
                }
                onChange={(e) => handleDurationChange(e.target.value)}
              />
              <span className="kin-halo-field__unit">s</span>
            </div>
            {selectedSegment.durationProvenance.previousValue !== undefined && !durationError && (
              <span className="kin-halo-field__hint">
                바뀜: {String(selectedSegment.durationProvenance.previousValue)} s →{" "}
                {formatDurationSeconds(selectedSegment.durationS)} s
              </span>
            )}
            {durationError && (
              <span className="kin-halo-field__error" role="alert">
                {durationError}
              </span>
            )}
          </div>

          {/* ⑥ Camera preset selector (4 H-01a presets + V4 honesty notice) */}
          <div className="kin-halo-field">
            <div className="kin-halo-field__label-row">
              <label htmlFor="halo-segment-camera" className="kin-halo-field__label">
                카메라
              </label>
              <ValueBadge
                kind={selectedSegment.cameraProvenance.badge}
                aria-label="구간 카메라 출처 배지"
                onClick={() =>
                  onInspectBadge?.(
                    "구간 카메라",
                    selectedSegment.cameraProvenance.badge,
                    selectedSegment.cameraProvenance.source.ref,
                  )
                }
              />
            </div>
            <select
              id="halo-segment-camera"
              data-ctl="카메라"
              className="kin-halo-select"
              value={selectedSegment.cameraPresetId}
              onChange={(e) => handleCameraChange(e.target.value)}
            >
              {cameraPresets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name} ({CAMERA_PRESET_KIND_LABELS[preset.kind]})
                </option>
              ))}
            </select>
            <span className="kin-halo-field__hint">{HALO_HONESTY_COPY.cameraNoTrajectoryChange}</span>
          </div>

          {/* Progressive Disclosure Accordions (max 1 open at a time, SC-08 0절 4항) */}
          <div className="kin-halo-accordions">
            {/* ⑧ Captions Accordion */}
            <div className="kin-halo-accordion">
              <button
                type="button"
                className="kin-halo-accordion__trigger"
                data-ctl="자막"
                aria-expanded={state.openAccordion === "captions"}
                onClick={() => handleToggleAccordion("captions")}
              >
                {state.openAccordion === "captions" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                <span>자막 · {captions.length}줄</span>
              </button>
              {state.openAccordion === "captions" && (
                <div className="kin-halo-accordion__body" data-accordion-panel="captions">
                  {selectedSegment.id === "question" && (
                    <div className="kin-halo-field">
                      <label htmlFor="halo-question-copy" className="kin-halo-field__label">
                        질문 문구
                      </label>
                      <input
                        id="halo-question-copy"
                        type="text"
                        className="kin-halo-input"
                        value={state.questionText}
                        onChange={(e) => handleQuestionChange(e.target.value)}
                      />
                    </div>
                  )}
                  <ul className="kin-halo-caption-detail-list">
                    {captions.map((line) => (
                      <li key={line.id} className="kin-halo-caption-detail-item">
                        <div className="kin-halo-caption-detail-item__row">
                          <span>{line.text}</span>
                          {renderCaptionBadge(line, onInspectBadge)}
                        </div>
                        {line.locked && (
                          <div className="kin-halo-caption-lock" data-caption-lock-notice="1">
                            <LockIcon />
                            <span>끌 수 없음 · {line.lockReason}</span>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* Attempt selector accordion (SC-08 S3: progressive disclosure only on `시도` segment) */}
            {selectedSegment.id === "attempt" && (
              <div className="kin-halo-accordion">
                <button
                  type="button"
                  className="kin-halo-accordion__trigger"
                  data-ctl="시도 선택"
                  aria-expanded={state.openAccordion === "attempts"}
                  onClick={() => handleToggleAccordion("attempts")}
                >
                  {state.openAccordion === "attempts" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>
                    시도 · 기록 {state.attempts.length}건 / 영상 {state.selectedAttemptRunIds.length}건
                  </span>
                </button>
                {state.openAccordion === "attempts" && (
                  <div className="kin-halo-accordion__body" data-accordion-panel="attempts">
                    <p className="kin-halo-field__hint">
                      {HALO_HONESTY_COPY.recordedTrajectoryReadonly}
                    </p>
                    <ul className="kin-halo-attempt-list">
                      {state.attempts.map((attempt) => {
                        const checked = state.selectedAttemptRunIds.includes(attempt.runId);
                        const causeLabel =
                          attempt.outcome === "failure"
                            ? HALO_FAILURE_CAUSE_LABELS[attempt.failureCause ?? "unclassified"]
                            : "성공 조건 충족";
                        const markerGlyph =
                          attempt.outcome === "failure"
                            ? attempt.failureCause === "break"
                              ? "✕"
                              : "▲"
                            : "●";
                        return (
                          <li key={attempt.runId} className="kin-halo-attempt-item">
                            <label className="kin-halo-attempt-item__label">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => handleToggleAttempt(attempt.runId)}
                              />
                              <span className="kin-halo-attempt-item__glyph" aria-hidden="true">
                                {markerGlyph}
                              </span>
                              <span className="kin-halo-attempt-item__name">{attempt.label}</span>
                              <span className="kin-halo-attempt-item__meta">
                                {causeLabel}
                                {attempt.outcome === "failure" &&
                                attempt.failureTimeS !== undefined
                                  ? ` · ${attempt.failureTimeS.toFixed(1)} s`
                                  : ""}
                              </span>
                              <ValueBadge
                                kind="sim"
                                aria-label={`${attempt.label} 시뮬 배지`}
                                onClick={() => onInspectBadge?.(attempt.label, "sim", attempt.runId)}
                              />
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {/* ⑨ More accordion: camera preset kinds & viewpoint keyframes (SC-08 S9) */}
            <div className="kin-halo-accordion">
              <button
                type="button"
                className="kin-halo-accordion__trigger"
                data-ctl="더 보기"
                aria-expanded={state.openAccordion === "more"}
                onClick={() => handleToggleAccordion("more")}
              >
                {state.openAccordion === "more" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                <span>더 보기</span>
              </button>
              {state.openAccordion === "more" && (
                <div className="kin-halo-accordion__body" data-accordion-panel="more">
                  <div className="kin-halo-subblock">
                    <span className="kin-halo-field__label">시점 전환 키프레임</span>
                    <div className="kin-halo-kf-form">
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        aria-label="키프레임 시각 (s)"
                        className="kin-halo-input kin-halo-input--compact"
                        value={keyframeTimeDraft}
                        onChange={(e) => setKeyframeTimeDraft(e.target.value)}
                      />
                      <span className="kin-halo-field__unit">s</span>
                      <select
                        aria-label="키프레임 카메라 프리셋"
                        className="kin-halo-select kin-halo-select--compact"
                        value={keyframePresetDraft}
                        onChange={(e) => setKeyframePresetDraft(e.target.value)}
                      >
                        {cameraPresets.map((preset) => (
                          <option key={preset.id} value={preset.id}>
                            {preset.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="kin-halo-btn kin-halo-btn--secondary"
                        onClick={handleAddKeyframe}
                      >
                        키프레임 추가
                      </button>
                    </div>
                    {keyframeError && (
                      <span className="kin-halo-field__error" role="alert">
                        {keyframeError}
                      </span>
                    )}
                    {cameraKeyframes.length === 0 ? (
                      <span className="kin-halo-field__hint">등록된 시점 전환 키프레임이 없습니다.</span>
                    ) : (
                      <ul className="kin-halo-kf-list">
                        {cameraKeyframes.map((kf) => {
                          const presetName =
                            editor.cameraPresets.getPreset(kf.presetId)?.name ?? kf.presetId;
                          return (
                            <li key={kf.id} className="kin-halo-kf-item">
                              <span>
                                {kf.simTimeS.toFixed(1)} s · {presetName}
                              </span>
                              <button
                                type="button"
                                className="kin-halo-btn kin-halo-btn--ghost"
                                onClick={() => handleRemoveKeyframe(kf.id)}
                              >
                                삭제
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </aside>
      </div>

      {/* Bottom V4 trajectory integrity line + proportional fixed 4-segment timeline (SC-08 2.1절) */}
      <footer className="kin-halo-timeline">
        <div
          className={
            state.trajectoryAudit.valid
              ? "kin-halo-v4-strip"
              : "kin-halo-v4-strip kin-halo-v4-strip--mismatch"
          }
          data-v4-valid={state.trajectoryAudit.valid ? "1" : "0"}
          role="status"
        >
          {!state.trajectoryAudit.valid && <WarningIcon />}
          <span>{state.trajectoryAudit.notice}</span>
          {state.trajectoryAudit.detail && (
            <span className="kin-halo-v4-strip__detail">{state.trajectoryAudit.detail}</span>
          )}
        </div>

        <div
          className="kin-halo-segments"
          role="tablist"
          aria-label="Halo 4개 고정 구간"
          data-halo-segment-strip="1"
        >
          {HALO_SEGMENT_IDS.map((segId) => {
            const timing = timings.find((t) => t.id === segId)!;
            const isSelected = state.selectedSegmentId === segId;
            return (
              <button
                key={segId}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-ctl={HALO_SEGMENT_LABELS[segId]}
                data-segment-id={segId}
                style={{ flexGrow: Math.max(timing.durationS, 0.5) }}
                className={
                  isSelected
                    ? "kin-halo-segment-card kin-halo-segment-card--selected"
                    : "kin-halo-segment-card"
                }
                onClick={() => handleSelectSegment(segId)}
                onKeyDown={handleSegmentCardKeyDown}
              >
                <span className="kin-halo-segment-card__title">{timing.label}</span>
                <span className="kin-halo-segment-card__meta">
                  {formatDurationSeconds(timing.durationS)} s · {timing.cameraPresetName}
                </span>
                {segId === "attempt" && (
                  <span className="kin-halo-segment-card__sub">
                    기록된 시도 {state.attempts.length} · 영상 {state.selectedAttemptRunIds.length}
                  </span>
                )}
                {segId === "end_card" && endCardSummary && (
                  <span className="kin-halo-segment-card__sub">
                    {HALO_HONESTY_COPY.attemptCountShownBadge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </footer>
    </section>
  );
}
