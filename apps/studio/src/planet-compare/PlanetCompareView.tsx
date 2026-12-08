/**
 * Three-planet side-by-side comparison view (`PlanetCompareView`, W-04b, Issue #88).
 *
 * Displays Earth, Mars, and Moon running the exact same design, seed, and control schedule:
 * - Synchronized trajectory side-by-side playback (shared `simTimeS`, playback speed F4/X-12).
 * - Per-planet environment constants read from `Body` (`data/bodies/*.json`) with V5 `ValueBadge`s.
 * - Side-by-side trajectory & verdict delta table relative to selectable baseline planet.
 * - Strict V1 honesty labels:
 *   - Preview mode (`mode === "preview"`): L1 `EvidenceLevel` ("1회 실행. 판정이 아닙니다") and
 *     ZERO verdict terms (`p_success`, CI, `FEASIBLE_FOUND`, etc.).
 *   - Verdict mode (`mode === "verdict"`): L2 Monte Carlo verdict per planet with `p_success`,
 *     95% Wilson CI, `n_met / n_failed / n_undetermined`, `not_applied`, and model labels.
 * - H1/H2/H5 platform-tag comparison banner + per-row platform indicator; withholds `p_success`
 *   delta whenever platform tags disagree.
 */

import type { Body, Frame, Project, RecordedControl } from "@kinetra/schemas";
import { EvidenceLevel, ValueBadge } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  COMPARE_HONESTY_LABELS,
  COMPARE_PLANETS,
  PLAYBACK_SPEEDS,
  type PlanetCompareMode,
  type PlanetCompareState,
  type PlanetDeltaRow,
  type PlanetRunPhase,
  type PlanetRunSlot,
  type PlaybackSpeed,
  type SynchronizedPlanetPoseView,
} from "./contract.ts";
import {
  formatConfidenceIntervalPct,
  formatMetricDelta,
  formatMetricValue,
  formatProbabilityDeltaPp,
  formatProbabilityPct,
} from "./metrics.ts";
import type { PlanetCompareRunner } from "./runner.ts";

export interface PlanetCompareViewProps {
  readonly runner: PlanetCompareRunner;
  readonly project: Project;
  readonly projectId: string;
  readonly revision: number;
  readonly goalHash?: string;
  readonly controls?: readonly RecordedControl[];
  readonly bodies?: Partial<Readonly<Record<PlanetId, Body>>>;
  /** Optional custom viewport renderer per planet (e.g. WebGL/Three.js canvas). */
  readonly renderViewport?: (
    slot: PlanetRunSlot,
    poseView: SynchronizedPlanetPoseView,
  ) => ReactElement;
  readonly onInspectBadge?: (planet: PlanetId, fieldLabel: string) => void;
}

const PHASE_LABELS: Readonly<Record<PlanetRunPhase, string>> = {
  idle: "대기",
  running: "실행 중",
  completed: "완료",
  stopped: "중지됨",
  failed: "엔진 실패",
  error: "오류",
};

function buildTrajectorySvgPath(
  frames: readonly Frame[],
  trackedBodyId: string | null,
  currentPose: SynchronizedPlanetPoseView,
): {
  readonly polyline: string;
  readonly currentPoint: { readonly cx: number; readonly cy: number } | null;
  readonly groundY: number;
} {
  const width = 260;
  const height = 104;
  const padX = 14;
  const padY = 12;

  const coords: Array<{ readonly x: number; readonly z: number }> = [];
  for (const frame of frames) {
    const pose = trackedBodyId
      ? frame.poses.find((p) => p.body === trackedBodyId)
      : frame.poses[0];
    if (pose) {
      coords.push({ x: pose.position.x, z: pose.position.z });
    }
  }

  if (coords.length === 0) {
    return { polyline: "", currentPoint: null, groundY: height - padY };
  }

  let minX = coords[0]!.x;
  let maxX = coords[0]!.x;
  let minZ = Math.min(0, coords[0]!.z);
  let maxZ = coords[0]!.z;

  for (const pt of coords) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.z < minZ) minZ = pt.z;
    if (pt.z > maxZ) maxZ = pt.z;
  }

  const spanX = Math.max(1e-3, maxX - minX);
  const spanZ = Math.max(1e-3, maxZ - minZ);
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const mapX = (x: number): number => padX + ((x - minX) / spanX) * innerW;
  const mapY = (z: number): number => padY + (1 - (z - minZ) / spanZ) * innerH;

  const polyline = coords
    .map((pt) => `${mapX(pt.x).toFixed(1)},${mapY(pt.z).toFixed(1)}`)
    .join(" ");

  const activePose = trackedBodyId
    ? currentPose.poses.find((p) => p.body === trackedBodyId)
    : currentPose.poses[0];
  const currentPoint = activePose
    ? { cx: mapX(activePose.position.x), cy: mapY(activePose.position.z) }
    : null;

  return {
    polyline,
    currentPoint,
    groundY: mapY(0),
  };
}

function DefaultPlanetViewport({
  slot,
  poseView,
  trackedBodyId,
}: {
  readonly slot: PlanetRunSlot;
  readonly poseView: SynchronizedPlanetPoseView;
  readonly trackedBodyId: string | null;
}): ReactElement {
  const { polyline, currentPoint, groundY } = useMemo(
    () => buildTrajectorySvgPath(slot.frames, trackedBodyId, poseView),
    [slot.frames, trackedBodyId, poseView],
  );
  const activePose = trackedBodyId
    ? poseView.poses.find((p) => p.body === trackedBodyId)
    : poseView.poses[0];

  return (
    <div
      className="kin-planet-compare__viewport"
      data-planet-viewport={slot.planet}
      aria-label={`${slot.labelKo} 궤적 미리보기`}
    >
      <svg
        className="kin-planet-compare__svg"
        viewBox="0 0 260 104"
        role="img"
        aria-label={`${slot.labelKo} 측면 궤적 (X-Z)`}
      >
        <line
          className="kin-planet-compare__svg-ground"
          x1="8"
          y1={groundY.toFixed(1)}
          x2="252"
          y2={groundY.toFixed(1)}
        />
        {polyline && <polyline className="kin-planet-compare__svg-path" points={polyline} />}
        {currentPoint && (
          <circle
            className="kin-planet-compare__svg-marker"
            cx={currentPoint.cx.toFixed(1)}
            cy={currentPoint.cy.toFixed(1)}
            r="4"
          />
        )}
      </svg>
      <div className="kin-planet-compare__pose-meta kin-planet-compare__mono">
        <span>
          t={poseView.clampedTimeS.toFixed(2)} s
          {poseView.tick !== null ? ` (tick ${poseView.tick})` : ""}
        </span>
        <span>
          {activePose
            ? `x=${activePose.position.x.toFixed(2)} m · z=${activePose.position.z.toFixed(2)} m`
            : "프레임 없음"}
        </span>
      </div>
    </div>
  );
}

function PlanetCard({
  slot,
  row,
  mode,
  poseView,
  trackedBodyId,
  renderViewport,
  onSelectBaseline,
  onInspectBadge,
}: {
  readonly slot: PlanetRunSlot;
  readonly row: PlanetDeltaRow;
  readonly mode: PlanetCompareMode;
  readonly poseView: SynchronizedPlanetPoseView;
  readonly trackedBodyId: string | null;
  readonly renderViewport?: PlanetCompareViewProps["renderViewport"];
  readonly onSelectBaseline: (planet: PlanetId) => void;
  readonly onInspectBadge?: (planet: PlanetId, fieldLabel: string) => void;
}): ReactElement {
  const verdict = mode === "verdict" ? slot.verdict : null;

  return (
    <article
      className={`kin-planet-compare__card${row.isBaseline ? " kin-planet-compare__card--baseline" : ""}`}
      data-planet-card={slot.planet}
      aria-label={`${slot.labelKo} 비교 카드`}
    >
      <div className="kin-planet-compare__card-head">
        <h3 className="kin-planet-compare__planet-name">
          <span>{slot.labelKo}</span>
          {row.isBaseline && <span className="kin-planet-compare__pill">기준 행성</span>}
        </h3>
        <div className="kin-planet-compare__controls">
          <span
            className={`kin-planet-compare__pill${
              slot.phase === "error" || slot.phase === "failed"
                ? " kin-planet-compare__pill--danger"
                : slot.phase === "running"
                  ? " kin-planet-compare__pill--warn"
                  : ""
            }`}
            data-planet-phase={slot.phase}
          >
            {PHASE_LABELS[slot.phase]}
          </span>
          {!row.isBaseline && (
            <button
              type="button"
              className="kin-planet-compare__btn"
              data-ctl={`기준 행성 선택: ${slot.planet}`}
              onClick={() => onSelectBaseline(slot.planet)}
            >
              기준으로
            </button>
          )}
        </div>
      </div>

      {slot.environment && (
        <div className="kin-planet-compare__env-rows" aria-label={`${slot.labelKo} 행성 상수`}>
          <div className="kin-planet-compare__env-row">
            <span className="kin-planet-compare__env-label">중력</span>
            <span className="kin-planet-compare__env-value kin-planet-compare__mono">
              {slot.environment.gravityMps2} m/s²
              <ValueBadge
                kind={slot.environment.gravityBadge}
                aria-label={`${slot.labelKo} 중력 배지`}
                onClick={() => onInspectBadge?.(slot.planet, "중력")}
              />
            </span>
          </div>
          <div className="kin-planet-compare__env-row">
            <span className="kin-planet-compare__env-label">대기 밀도</span>
            <span className="kin-planet-compare__env-value kin-planet-compare__mono">
              {slot.environment.atmosphereDensityKgPerM3} kg/m³
              <ValueBadge
                kind={slot.environment.atmosphereDensityBadge}
                aria-label={`${slot.labelKo} 대기 밀도 배지`}
                onClick={() => onInspectBadge?.(slot.planet, "대기 밀도")}
              />
            </span>
          </div>
          <div className="kin-planet-compare__env-row">
            <span className="kin-planet-compare__env-label">지면 마찰 (공칭)</span>
            <span className="kin-planet-compare__env-value kin-planet-compare__mono">
              {slot.environment.groundFrictionNominal}
              <ValueBadge
                kind={slot.environment.groundFrictionBadge}
                aria-label={`${slot.labelKo} 지면 마찰 배지`}
                onClick={() => onInspectBadge?.(slot.planet, "지면 마찰")}
              />
            </span>
          </div>
        </div>
      )}

      {renderViewport ? (
        renderViewport(slot, poseView)
      ) : (
        <DefaultPlanetViewport
          slot={slot}
          poseView={poseView}
          trackedBodyId={trackedBodyId}
        />
      )}

      {mode === "preview" ? (
        <div data-planet-honesty={slot.planet}>
          <EvidenceLevel level="L1" narrow />
        </div>
      ) : verdict ? (
        <div className="kin-planet-compare__verdict-box" data-planet-verdict={slot.planet}>
          <div className="kin-planet-compare__verdict-top">
            {verdict.verdict_code ? (
              <EvidenceLevel level="L2" verdict={verdict.verdict_code} />
            ) : (
              <span className="kin-planet-compare__pill">L2 몬테카를로 판정</span>
            )}
            <ValueBadge
              kind="sim"
              aria-label={`${slot.labelKo} 판정 시뮬 배지`}
              onClick={() => onInspectBadge?.(slot.planet, "판정")}
            />
          </div>
          <div className="kin-planet-compare__verdict-prob kin-planet-compare__mono">
            p_success = {formatProbabilityPct(verdict.p_success)}{" "}
            <span>{formatConfidenceIntervalPct(verdict.ci_low, verdict.ci_high)}</span>
          </div>
          <div className="kin-planet-compare__pose-meta kin-planet-compare__mono">
            <span>
              충족 {verdict.n_met} · 실패 {verdict.n_failed} · 판단 불가 {verdict.n_undetermined} (n=
              {verdict.n_samples})
            </span>
            <span>95% Wilson CI</span>
          </div>
          {verdict.not_applied.length > 0 && (
            <div className="kin-planet-compare__meta-foot">
              미적용 가정: {verdict.not_applied.join(", ")}
            </div>
          )}
        </div>
      ) : (
        <div className="kin-planet-compare__meta-foot">판정 결과 대기 중</div>
      )}

      {slot.errorMessage && (
        <div role="alert" className="kin-planet-compare__error">
          {slot.errorMessage}
        </div>
      )}

      <div className="kin-planet-compare__meta-foot kin-planet-compare__mono">
        <span>시드: {row.seed !== null ? row.seed : "—"}</span>
        <span>
          궤적 해시: {row.trajectoryHash ? `${row.trajectoryHash.slice(0, 20)}…` : "—"}
        </span>
        <span>플랫폼: {row.platformFingerprint ?? "—"}</span>
        {slot.modelLabels.length > 0 && (
          <span>모델 라벨: {slot.modelLabels.join(" · ")}</span>
        )}
      </div>
    </article>
  );
}

/**
 * Side-by-side Earth / Mars / Moon comparison workspace backed by `PlanetCompareRunner`.
 */
export function PlanetCompareView({
  runner,
  project,
  projectId,
  revision,
  goalHash,
  controls,
  bodies,
  renderViewport,
  onInspectBadge,
}: PlanetCompareViewProps): ReactElement {
  const [state, setState] = useState<PlanetCompareState>(() => runner.getState());
  const [selectedMode, setSelectedMode] = useState<PlanetCompareMode>(state.mode);
  const [seedInput, setSeedInput] = useState<string>(String(state.seed));
  const [durationInput, setDurationInput] = useState<string>(String(state.durationS));
  const [samplesInput, setSamplesInput] = useState<string>(String(state.nSamples ?? 20));
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    setState(runner.getState());
    return runner.subscribe((next) => setState(next));
  }, [runner]);

  const synchronizedPoses = useMemo(
    () => runner.getSynchronizedPoses(),
    [runner, state.slots, state.playback.simTimeS],
  );

  const handleRunAll = (): void => {
    const seed = Number(seedInput);
    const durationS = Number(durationInput);
    const nSamples = Number(samplesInput);

    if (!Number.isInteger(seed) || seed < 0) {
      setFormError("시드는 0 이상의 정수여야 합니다.");
      return;
    }
    if (!Number.isFinite(durationS) || durationS <= 0) {
      setFormError("실행 시간은 0 s보다 큰 유한한 숫자여야 합니다.");
      return;
    }
    if (selectedMode === "verdict" && (!Number.isInteger(nSamples) || nSamples < 1)) {
      setFormError("판정 비교 표본 수는 1 이상의 정수여야 합니다.");
      return;
    }

    setFormError(null);
    void runner.runAll({
      project,
      projectId,
      revision,
      seed,
      durationS,
      mode: selectedMode,
      nSamples: selectedMode === "verdict" ? nSamples : undefined,
      goalHash,
      controls,
      baselinePlanet: state.baselinePlanet,
      bodies,
    });
  };

  const platformBannerClass =
    state.platformComparison.status === "not_comparable"
      ? "kin-planet-compare__notice kin-planet-compare__notice--platform-mismatch"
      : state.platformComparison.status === "comparable"
        ? "kin-planet-compare__notice kin-planet-compare__notice--platform-ok"
        : "kin-planet-compare__notice";

  return (
    <section
      className="kin-planet-compare"
      aria-label="3행성 비교 실행"
      data-compare-mode={state.mode}
      data-platform-status={state.platformComparison.status}
    >
      <header className="kin-planet-compare__header">
        <div className="kin-planet-compare__title-group">
          <h2 className="kin-planet-compare__title">3행성 비교 실행 (지구 · 화성 · 달)</h2>
          {state.mode === "preview" ? (
            <EvidenceLevel level="L1" />
          ) : (
            <span className="kin-planet-compare__pill" data-compare-evidence="L2">
              L2 몬테카를로 비교
            </span>
          )}
        </div>

        <div className="kin-planet-compare__controls">
          <div
            role="radiogroup"
            aria-label="비교 실행 모드"
            className="kin-planet-compare__segmented"
          >
            <button
              type="button"
              role="radio"
              aria-checked={selectedMode === "preview"}
              data-ctl="비교 모드: 미리보기"
              className="kin-planet-compare__seg-btn"
              onClick={() => setSelectedMode("preview")}
            >
              1회 미리보기 비교 (L1)
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={selectedMode === "verdict"}
              data-ctl="비교 모드: 판정"
              className="kin-planet-compare__seg-btn"
              onClick={() => setSelectedMode("verdict")}
            >
              몬테카를로 판정 비교 (L2)
            </button>
          </div>

          <label className="kin-planet-compare__field">
            <span>시드</span>
            <input
              type="number"
              min={0}
              step={1}
              data-ctl="비교 시드"
              aria-label="공통 시드"
              className="kin-planet-compare__input"
              value={seedInput}
              onChange={(e) => setSeedInput(e.target.value)}
            />
          </label>

          <label className="kin-planet-compare__field">
            <span>길이 (s)</span>
            <input
              type="number"
              min={0.1}
              step={0.5}
              data-ctl="비교 길이"
              aria-label="실행 길이 (초)"
              className="kin-planet-compare__input"
              value={durationInput}
              onChange={(e) => setDurationInput(e.target.value)}
            />
          </label>

          {selectedMode === "verdict" && (
            <label className="kin-planet-compare__field">
              <span>표본 수</span>
              <input
                type="number"
                min={1}
                step={1}
                data-ctl="비교 표본 수"
                aria-label="몬테카를로 표본 수"
                className="kin-planet-compare__input"
                value={samplesInput}
                onChange={(e) => setSamplesInput(e.target.value)}
              />
            </label>
          )}

          {state.running ? (
            <button
              type="button"
              data-ctl="비교 취소"
              className="kin-planet-compare__btn kin-planet-compare__btn--danger"
              onClick={() => runner.cancel()}
            >
              실행 취소
            </button>
          ) : (
            <button
              type="button"
              data-ctl="3행성 동시 실행"
              className="kin-planet-compare__btn kin-planet-compare__btn--primary"
              onClick={handleRunAll}
            >
              3행성 동시 실행
            </button>
          )}
        </div>
      </header>

      {formError && (
        <div role="alert" className="kin-planet-compare__error">
          {formError}
        </div>
      )}

      <div className="kin-planet-compare__banners">
        <div className="kin-planet-compare__notice" data-compare-honesty-banner="1">
          <ul className="kin-planet-compare__notice-list">
            <li>
              {state.mode === "preview"
                ? COMPARE_HONESTY_LABELS.previewComparisonNote
                : COMPARE_HONESTY_LABELS.verdictMode}
            </li>
            <li>{COMPARE_HONESTY_LABELS.noAutoAdaptNotice}</li>
            {state.mode === "verdict" && <li>{COMPARE_HONESTY_LABELS.ciNotice}</li>}
          </ul>
          {state.allIdenticalInputsVerified && (
            <span className="kin-planet-compare__pill" data-identical-inputs="verified">
              동일 설계 · 시드({state.seed}) · 스케줄 검증됨
            </span>
          )}
        </div>

        <div
          className={platformBannerClass}
          role={state.platformComparison.status === "not_comparable" ? "alert" : "status"}
          data-platform-banner={state.platformComparison.status}
        >
          <span>{state.platformComparison.summary}</span>
          {state.platformComparison.status === "not_comparable" && (
            <span>{COMPARE_HONESTY_LABELS.platformMismatchWarning}</span>
          )}
        </div>
      </div>

      <div className="kin-planet-compare__grid" aria-label="행성별 나란히 재생">
        {COMPARE_PLANETS.map((planet) => {
          const row = state.deltaTable.find((r) => r.planet === planet)!;
          return (
            <PlanetCard
              key={planet}
              slot={state.slots[planet]}
              row={row}
              mode={state.mode}
              poseView={synchronizedPoses[planet]}
              trackedBodyId={state.trackedBodyId}
              renderViewport={renderViewport}
              onSelectBaseline={(p) => runner.setBaselinePlanet(p)}
              onInspectBadge={onInspectBadge}
            />
          );
        })}
      </div>

      <div className="kin-planet-compare__playback" aria-label="동기화 재생 제어">
        <button
          type="button"
          data-ctl="동기화 재생"
          className="kin-planet-compare__btn"
          onClick={() => runner.togglePlay()}
        >
          {state.playback.playing ? "일시정지" : "나란히 재생"}
        </button>

        <button
          type="button"
          data-ctl="처음으로"
          className="kin-planet-compare__btn"
          onClick={() => runner.seek(0)}
        >
          ↺ 0 s
        </button>

        <input
          type="range"
          min={0}
          max={Math.max(0.001, state.playback.maxDurationS)}
          step={0.01}
          value={state.playback.simTimeS}
          data-ctl="동기화 타임라인"
          aria-label="동기화 시뮬 시각 (초)"
          className="kin-planet-compare__scrubber"
          onChange={(e) => runner.seek(Number(e.target.value))}
        />

        <span className="kin-planet-compare__clock" data-compare-clock="1">
          {state.playback.simTimeS.toFixed(2)} / {state.playback.maxDurationS.toFixed(2)} s
        </span>

        <div
          role="radiogroup"
          aria-label="재생 배속"
          className="kin-planet-compare__segmented"
        >
          {PLAYBACK_SPEEDS.map((spd: PlaybackSpeed) => (
            <button
              key={spd}
              type="button"
              role="radio"
              aria-checked={state.playback.speed === spd}
              data-ctl={`재생 배속 ${spd}x`}
              className="kin-planet-compare__seg-btn"
              onClick={() => runner.setSpeed(spd)}
            >
              {spd}×
            </button>
          ))}
        </div>

        <span className="kin-planet-compare__meta-foot">
          {COMPARE_HONESTY_LABELS.playbackSpeedNotice}
        </span>
      </div>

      <div className="kin-planet-compare__table-wrap">
        <table
          className="kin-planet-compare__table"
          aria-label={`3행성 궤적 및 ${state.mode === "verdict" ? "판정 " : ""}델타 비교표 (기준: ${PLANET_LABELS[state.baselinePlanet]})`}
          data-compare-delta-table="1"
        >
          <thead>
            <tr>
              <th>행성</th>
              <th>상태</th>
              <th>수평 이동 거리 (Δ)</th>
              <th>최대 고도 (Δ)</th>
              <th>최대 속력 (Δ)</th>
              <th>파단 수 (Δ)</th>
              {state.mode === "verdict" && (
                <>
                  <th>p_success · 95% Wilson CI</th>
                  <th>Δ p_success</th>
                </>
              )}
              <th>플랫폼 태그 비교</th>
            </tr>
          </thead>
          <tbody>
            {state.deltaTable.map((row) => (
              <tr key={row.planet} data-delta-row={row.planet}>
                <td>
                  <strong>{row.labelKo}</strong>
                  {row.isBaseline && <span className="kin-planet-compare__delta-sub">기준</span>}
                </td>
                <td>{PHASE_LABELS[row.phase]}</td>
                <td className="kin-planet-compare__mono">
                  {formatMetricValue(row.horizontalDistanceM, "m")}
                  <span className="kin-planet-compare__delta-sub">
                    {formatMetricDelta(row.deltaHorizontalDistanceM, "m", row.isBaseline)}
                  </span>
                </td>
                <td className="kin-planet-compare__mono">
                  {formatMetricValue(row.maxHeightM, "m")}
                  <span className="kin-planet-compare__delta-sub">
                    {formatMetricDelta(row.deltaMaxHeightM, "m", row.isBaseline)}
                  </span>
                </td>
                <td className="kin-planet-compare__mono">
                  {formatMetricValue(row.peakSpeedMps, "m/s")}
                  <span className="kin-planet-compare__delta-sub">
                    {formatMetricDelta(row.deltaPeakSpeedMps, "m/s", row.isBaseline)}
                  </span>
                </td>
                <td className="kin-planet-compare__mono">
                  {row.breakCount !== null ? `${row.breakCount}건` : "—"}
                  <span className="kin-planet-compare__delta-sub">
                    {formatMetricDelta(row.deltaBreakCount, "건", row.isBaseline, 0)}
                  </span>
                </td>
                {state.mode === "verdict" && (
                  <>
                    <td className="kin-planet-compare__mono">
                      {formatProbabilityPct(row.pSuccess)}
                      <span className="kin-planet-compare__delta-sub">
                        {formatConfidenceIntervalPct(row.ciLow, row.ciHigh)}
                      </span>
                    </td>
                    <td
                      className={
                        row.deltaPSuccessWithheldByPlatform
                          ? "kin-planet-compare__delta-withheld"
                          : "kin-planet-compare__mono"
                      }
                      data-delta-p={row.planet}
                    >
                      {formatProbabilityDeltaPp(
                        row.deltaPSuccess,
                        row.isBaseline,
                        row.deltaPSuccessWithheldByPlatform,
                      )}
                    </td>
                  </>
                )}
                <td className="kin-planet-compare__mono" data-platform-match={row.planet}>
                  {row.platformMatchesBaseline === null
                    ? "대기"
                    : row.platformMatchesBaseline
                      ? row.isBaseline
                        ? "기준 태그"
                        : "일치"
                      : "불일치 (비교 불가)"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
