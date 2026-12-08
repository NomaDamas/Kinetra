import type { ReactElement } from "react";
import { useMemo } from "react";
import {
  add3,
  projectWorldToScreen,
  scale3,
  type CameraState,
  type ViewportSize,
} from "../viewport/index.ts";
import type { SnapPreviewState } from "./session.ts";
import { jointKindLabelKo } from "./rules.ts";

/**
 * SVG overlay layer rendering snap-point markers, axis indicators, and explicit Korean
 * acceptance/rejection labels (`B-04b`, issue #108).
 *
 * Styled exclusively with `@kinetra/ui/tokens.css` semantic tokens. Never communicates
 * rejection by colour alone: always renders `rejection.messageKo`.
 */

export interface SnapOverlayProps {
  readonly preview: SnapPreviewState | null;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  /** Length of projected snap axis indicator in metres (default 0.08 m). */
  readonly axisIndicatorLengthM?: number;
}

export function SnapOverlay({
  preview,
  camera,
  viewport,
  axisIndicatorLengthM = 0.08,
}: SnapOverlayProps): ReactElement | null {
  const projected = useMemo(() => {
    if (!preview || preview.status === "idle") return null;

    if (preview.status === "snapped" && preview.activeCandidate) {
      const targetPos = preview.activeCandidate.targetSnap.worldPosition;
      const targetAxisTip = add3(
        targetPos,
        scale3(preview.activeCandidate.targetSnap.axisZ, axisIndicatorLengthM),
      );
      const origin = projectWorldToScreen(targetPos, camera, viewport);
      const tip = projectWorldToScreen(targetAxisTip, camera, viewport);
      if (!origin.visible) return null;

      return {
        status: "snapped" as const,
        origin,
        tip: tip.visible ? tip : null,
        label: `${preview.activeCandidate.targetSnap.snap.id} ↔ ${preview.activeCandidate.movingSnap.snap.id} · ${jointKindLabelKo(preview.activeCandidate.jointKind)}`,
      };
    }

    if (preview.status === "rejected" && preview.rejection && preview.previewPosition) {
      const origin = projectWorldToScreen(preview.previewPosition, camera, viewport);
      if (!origin.visible) return null;

      return {
        status: "rejected" as const,
        origin,
        tip: null,
        code: preview.rejection.code,
        label: preview.rejection.messageKo,
      };
    }

    return null;
  }, [axisIndicatorLengthM, camera, preview, viewport]);

  if (!projected) return null;

  if (projected.status === "snapped") {
    return (
      <g data-layer="snap" data-snap-status="snapped">
        {projected.tip && (
          <line
            className="kin-snap__axis kin-snap__axis--valid"
            x1={projected.origin.x}
            y1={projected.origin.y}
            x2={projected.tip.x}
            y2={projected.tip.y}
          />
        )}
        <circle
          className="kin-snap__marker kin-snap__marker--valid"
          cx={projected.origin.x}
          cy={projected.origin.y}
          r={7}
        />
        <text
          className="kin-snap__label kin-snap__label--valid"
          data-snap-label="accepted"
          x={projected.origin.x + 12}
          y={projected.origin.y - 10}
        >
          {projected.label}
        </text>
      </g>
    );
  }

  return (
    <g
      data-layer="snap"
      data-snap-status="rejected"
      data-snap-rejection-code={projected.code}
    >
      <circle
        className="kin-snap__marker kin-snap__marker--rejected"
        cx={projected.origin.x}
        cy={projected.origin.y}
        r={7}
      />
      <text
        className="kin-snap__label kin-snap__label--rejected"
        data-snap-label="rejected"
        x={projected.origin.x + 12}
        y={projected.origin.y - 10}
      >
        {projected.label}
      </text>
    </g>
  );
}
