import type { ReactElement } from "react";
import { useCallback, useEffect, useState } from "react";
import type {
  DiagnosticSeverity,
  HeadsetConnectionPhase,
  HeadsetConnectionState,
  HeadsetTransportMode,
} from "./contract.ts";
import type { HeadsetConnectionController } from "./controller.ts";
import { HARDWARE_VERIFICATION_UNVERIFIED_LABEL } from "./discovery.ts";
import "./headset.css";

/**
 * Self-contained React UI for Headset Connection, Pairing URL & Diagnostics (`XR-01c`, Issue #206).
 *
 * Designed as an isolated module under `apps/studio/src/xr/headset/` so Studio shell panels can
 * mount it without merge conflicts across sibling PRs.
 *
 * Features:
 * - Transport selector: LAN HTTPS / HTTPS 터널 / USB adb reverse
 * - Live pairing URL (`?ws=...&project=...&transport=...&pair=...`) + pairing code + Core Hub
 *   `--allowed-origin` CLI flag
 * - LAN/tunnel discovery candidate quick-fill buttons
 * - One-click Studio + Core Hub diagnostics (`runDiagnostics`) with pass/warn/fail breakdown
 * - Explicit `[확인 필요]` badge when physical headset verification (A0-07) has not yet been run
 */

export interface HeadsetConnectionPanelProps {
  readonly controller: HeadsetConnectionController;
  readonly autoDiagnose?: boolean;
  readonly onCopyText?: (text: string) => Promise<void> | void;
  readonly className?: string;
}

const TRANSPORT_OPTIONS: readonly { readonly mode: HeadsetTransportMode; readonly label: string }[] = [
  { mode: "lan-https", label: "LAN HTTPS" },
  { mode: "tunnel-https", label: "HTTPS 터널" },
  { mode: "adb-reverse", label: "USB adb reverse" },
];

const PHASE_LABELS: Record<HeadsetConnectionPhase, string> = {
  idle: "접속 준비",
  diagnosing: "진단 중…",
  connecting: "연결 확인 중…",
  connected: "Core Hub 연결됨",
  degraded: "주의 항목 있음",
  blocked: "보안·경로 차단됨",
  error: "진단 오류",
};

const SEVERITY_PREFIX: Record<DiagnosticSeverity, string> = {
  pass: "통과",
  warn: "주의",
  fail: "차단",
};

async function copyToClipboard(text: string): Promise<boolean> {
  const nav = globalThis.navigator as {
    readonly clipboard?: { writeText?: (value: string) => Promise<void> };
  } | undefined;
  if (!nav?.clipboard?.writeText) return false;
  await nav.clipboard.writeText(text);
  return true;
}

export function HeadsetConnectionPanel({
  controller,
  autoDiagnose = false,
  onCopyText,
  className,
}: HeadsetConnectionPanelProps): ReactElement {
  const [state, setState] = useState<HeadsetConnectionState>(() => controller.currentState);

  useEffect(() => {
    setState(controller.currentState);
    const unsub = controller.subscribe(setState);
    if (autoDiagnose && !controller.currentState.report) {
      void controller.runDiagnostics({ probeEndpoints: false });
    }
    return unsub;
  }, [controller, autoDiagnose]);

  const handleCopy = useCallback(
    async (label: string, text: string): Promise<void> => {
      if (!text) return;
      try {
        if (onCopyText) {
          await onCopyText(text);
          controller.setCopyFeedback(`${label} 복사됨`);
          return;
        }
        const ok = await copyToClipboard(text);
        controller.setCopyFeedback(ok ? `${label} 복사됨` : `${label}를 직접 선택해 복사하세요`);
      } catch {
        controller.setCopyFeedback(`${label} 복사 실패 — 직접 선택해 복사하세요`);
      }
    },
    [controller, onCopyText],
  );

  const handleDiagnose = useCallback((): void => {
    void controller.runDiagnostics({ probeEndpoints: true });
  }, [controller]);

  const diagnostics = state.report?.items ?? state.bundle.diagnostics;
  const candidates = controller.discoveryCandidates;
  const isBusy = state.phase === "diagnosing" || state.phase === "connecting";
  const hardwareUnverified = (state.report?.hardwareVerification ?? "unverified") === "unverified";

  return (
    <section
      className={className ? `kin-xr-headset ${className}` : "kin-xr-headset"}
      data-testid="xr-headset-panel"
      data-headset-phase={state.phase}
      data-headset-mode={state.mode}
      data-headset-ready={String(state.bundle.ready)}
      data-core-connected={String(state.coreHubConnected)}
      aria-label="XR 헤드셋 접속 및 진단"
    >
      <header className="kin-xr-headset__header">
        <h3 className="kin-xr-headset__title">헤드셋 접속 경로 (XR-01c)</h3>
        <span
          className={`kin-xr-headset__status-badge kin-xr-headset__status-badge--${state.phase}`}
          data-testid="xr-headset-status-badge"
          role="status"
        >
          {PHASE_LABELS[state.phase]}
          {state.coreHubProtocolVersion !== null ? ` · v${state.coreHubProtocolVersion}` : ""}
        </span>
      </header>

      {hardwareUnverified && (
        <p
          className="kin-xr-headset__honesty"
          data-testid="xr-headset-hardware-notice"
          data-hardware-verification="unverified"
        >
          {state.report?.hardwareVerificationLabel ?? HARDWARE_VERIFICATION_UNVERIFIED_LABEL}
        </p>
      )}

      <div className="kin-xr-headset__modes" role="group" aria-label="헤드셋 전송 경로">
        {TRANSPORT_OPTIONS.map((opt) => (
          <button
            key={opt.mode}
            type="button"
            className="kin-xr-headset__mode-btn"
            data-testid={`xr-headset-mode-${opt.mode}`}
            aria-pressed={state.mode === opt.mode}
            onClick={() => controller.updateConfig({ mode: opt.mode })}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {candidates.length > 0 && (
        <div className="kin-xr-headset__actions" aria-label="발견된 접속 후보">
          {candidates.map((cand) => (
            <button
              key={cand.id}
              type="button"
              className="kin-xr-headset__btn"
              data-testid={`xr-headset-candidate-${cand.id}`}
              onClick={() => controller.selectCandidate(cand.id)}
              title={cand.notes}
            >
              {cand.label}
            </button>
          ))}
        </div>
      )}

      <div className="kin-xr-headset__fields">
        <label className="kin-xr-headset__field">
          <span className="kin-xr-headset__label">Studio HTTPS 주소</span>
          <input
            type="url"
            className="kin-xr-headset__input"
            data-testid="xr-headset-studio-input"
            value={state.config.studioBaseUrl}
            onChange={(e) => controller.updateConfig({ studioBaseUrl: e.target.value })}
            placeholder="https://192.168.0.10:5173"
          />
        </label>

        <label className="kin-xr-headset__field">
          <span className="kin-xr-headset__label">Core Hub WSS 주소</span>
          <input
            type="url"
            className="kin-xr-headset__input"
            data-testid="xr-headset-core-input"
            value={state.config.coreHubUrl}
            onChange={(e) => controller.updateConfig({ coreHubUrl: e.target.value })}
            placeholder="wss://192.168.0.10:8799"
          />
        </label>

        <label className="kin-xr-headset__field">
          <span className="kin-xr-headset__label">프로젝트 ID</span>
          <input
            type="text"
            className="kin-xr-headset__input"
            data-testid="xr-headset-project-input"
            value={state.config.projectId}
            onChange={(e) => controller.updateConfig({ projectId: e.target.value })}
            placeholder="studio"
          />
        </label>
      </div>

      <div className="kin-xr-headset__pairing-box">
        <div className="kin-xr-headset__header">
          <span className="kin-xr-headset__label">
            헤드셋 페어링 URL {state.bundle.pairingCode ? `(코드 ${state.bundle.pairingCode})` : ""}
          </span>
          <div className="kin-xr-headset__actions">
            <button
              type="button"
              className="kin-xr-headset__btn"
              data-testid="xr-headset-copy-url"
              disabled={!state.bundle.pairingUrl}
              onClick={() => void handleCopy("페어링 URL", state.bundle.pairingUrl)}
            >
              URL 복사
            </button>
            <button
              type="button"
              className="kin-xr-headset__btn"
              data-testid="xr-headset-copy-origin-flag"
              disabled={!state.bundle.coreHubOriginFlag}
              onClick={() => void handleCopy("Core Hub Origin 옵션", state.bundle.coreHubOriginFlag)}
            >
              Origin 옵션 복사
            </button>
            <button
              type="button"
              className="kin-xr-headset__btn kin-xr-headset__btn--primary"
              data-testid="xr-headset-diagnose-btn"
              disabled={isBusy}
              onClick={handleDiagnose}
            >
              {isBusy ? "점검 중…" : "연결 진단"}
            </button>
          </div>
        </div>

        <code className="kin-xr-headset__code" data-testid="xr-headset-pairing-url">
          {state.bundle.pairingUrl || "유효한 Studio 주소를 입력하면 페어링 URL이 생성됩니다."}
        </code>

        <code className="kin-xr-headset__code" data-testid="xr-headset-origin-flag">
          {state.bundle.coreHubOriginFlag}
        </code>

        {state.copyFeedback && (
          <span className="kin-xr-headset__diag-fix" role="status" data-testid="xr-headset-copy-feedback">
            {state.copyFeedback}
          </span>
        )}
      </div>

      {state.report && state.report.probes.length > 0 && (
        <ul className="kin-xr-headset__list" data-testid="xr-headset-probe-list" aria-label="엔드포인트 프로브 결과">
          {state.report.probes.map((probe) => (
            <li
              key={`${probe.target}:${probe.url}`}
              className={`kin-xr-headset__diag-item ${
                probe.status === "reachable" || probe.status === "skipped"
                  ? ""
                  : "kin-xr-headset__diag-item--fail"
              }`}
              data-testid={`xr-headset-probe-${probe.target}`}
              data-probe-status={probe.status}
            >
              <span className="kin-xr-headset__diag-title">
                [{probe.target === "studio" ? "Studio" : "Core Hub"}] {probe.status}
                {probe.latencyMs !== null ? ` (${probe.latencyMs} ms)` : ""}
              </span>
              <span className="kin-xr-headset__diag-detail">{probe.detail}</span>
            </li>
          ))}
        </ul>
      )}

      <ul className="kin-xr-headset__list" data-testid="xr-headset-diagnostics-list" aria-label="보안·접속 진단 항목">
        {diagnostics.map((item, idx) => (
          <li
            key={`${item.code}-${idx}`}
            className={`kin-xr-headset__diag-item kin-xr-headset__diag-item--${item.severity}`}
            data-testid={`xr-headset-diag-${item.code}`}
            data-diag-severity={item.severity}
          >
            <span className="kin-xr-headset__diag-title">
              [{SEVERITY_PREFIX[item.severity]}] {item.title}
            </span>
            <span className="kin-xr-headset__diag-detail">{item.detail}</span>
            {item.remediation && <span className="kin-xr-headset__diag-fix">{item.remediation}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
