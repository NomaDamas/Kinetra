/**
 * Non-dismissible browser WASM preview badge (`docs/decisions/engine.md` 5.1절,
 * `docs/architecture/client-adapter.md` 5절 P3/P4).
 *
 * Contract:
 * - Always renders the preview-only text ("미리보기, 판정 아님" / "미리보기. 판정이 아닙니다").
 * - Cannot be collapsed, dismissed, or toggled off while WASM preview is active (P3).
 * - Never renders verdict terms (`FEASIBLE_FOUND`, `p_success`, CI, etc.).
 * - Optionally displays recorded WASM-vs-native trajectory divergence with both platform tags.
 */

import type { ReactElement } from "react";
import { StrengthBarsSvg } from "../icons.tsx";
import {
  WASM_PREVIEW_BADGE,
  type TrajectoryDifferenceRecord,
} from "./contract.ts";

export interface WasmPreviewBadgeProps {
  /** Compact mode renders the short pill "미리보기, 판정 아님"; default also carries the full A0-05 phrase. */
  readonly compact?: boolean;
  /** Optional recorded native-vs-WASM trajectory difference to expose platform tags honestly. */
  readonly difference?: TrajectoryDifferenceRecord | null;
}

export function WasmPreviewBadge({
  compact = false,
  difference = null,
}: WasmPreviewBadgeProps): ReactElement {
  return (
    <div
      role="status"
      aria-live="polite"
      data-wasm-preview-badge="1"
      data-dismissible="false"
      data-evidence-level={WASM_PREVIEW_BADGE.evidenceLevel}
      className="studio-wasm-preview-badge"
    >
      <StrengthBarsSvg filledCount={2} ariaHidden />
      <span className="studio-mono">{WASM_PREVIEW_BADGE.evidenceLevel}</span>
      <span data-wasm-preview-phrase="1">
        {compact
          ? WASM_PREVIEW_BADGE.badgeText
          : `${WASM_PREVIEW_BADGE.badgeText} · ${WASM_PREVIEW_BADGE.canonicalPhrase}`}
      </span>
      {difference && (
        <span data-wasm-diff-summary="1" className="studio-wasm-preview-badge__diff">
          네이티브 대비 최대 위치 차 {difference.maxPosErrM.toExponential(2)} m · 최대 자세 차{" "}
          {difference.maxAngErrRad.toExponential(2)} rad (
          {difference.nativePlatform.engine.distribution}:{difference.nativePlatform.os.kind}/
          {difference.nativePlatform.cpu.architecture} 대{" "}
          {difference.wasmPlatform.engine.distribution}:{difference.wasmPlatform.os.kind}/
          {difference.wasmPlatform.cpu.architecture})
        </span>
      )}
    </div>
  );
}
