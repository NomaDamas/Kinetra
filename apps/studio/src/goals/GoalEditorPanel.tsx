/**
 * Goal condition block editor panel (`J-02b`, issue #168).
 *
 * Allows users to add, edit, and remove the five J-02a success condition blocks:
 * - `reach` (도달: target instance + world-frame AABB `min`/`max` [m])
 * - `rotation` (회전각: target instance + body axis `x`/`y`/`z` + `angle_deg` [°])
 * - `landing` (착지 자세·속도: target instance + `max_tilt_deg` [°] + `max_speed_m_s` [m/s] + `touch`)
 * - `time_limit` (시간 한도: `seconds` [s]; requires at least one achievement condition)
 * - `no_break` (파단 없음: optional `joints` filter; empty means all joints)
 *
 * Enforces:
 * - Explicit units on every numeric input (`m`, `°`, `m/s`, `s`).
 * - V5 provenance badges (`ValueBadge` `"declared"` once edited, `"default"` for starter values).
 * - V1 verdict invalidation notice whenever goal conditions are modified while a prior verdict
 *   existed, plus optional `onInvalidateVerdict` callback for shell/project state synchronization.
 * - Optional `evalResult` binding to show per-condition single-run satisfaction and timeline strip
 *   (`GoalTimelineTrack`).
 */

import { EvidenceLevel, ValueBadge } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";
import { CloseIcon, WarningIcon } from "../icons.tsx";
import {
  BODY_AXES,
  CONDITION_KIND_DESCRIPTIONS,
  CONDITION_KIND_LABELS,
  CONDITION_KINDS,
  createConditionBlock,
  GOAL_STATUS_LABELS,
  GOAL_VERDICT_INVALIDATION_DETAIL,
  GOAL_VERDICT_INVALIDATION_LABEL,
  isAchievementKind,
  serializeGoalDefinition,
  validateGoalConditions,
  type BodyAxis,
  type ConditionEvalResult,
  type ConditionKind,
  type GoalCondition,
  type GoalConditionBlock,
  type GoalDefinition,
  type GoalEvalResult,
  type GoalValueProvenance,
  type VerdictStatusContext,
} from "./contract.ts";
import { GoalTimelineTrack } from "./GoalTimelineTrack.tsx";

export interface GoalEditorPanelProps {
  readonly blocks: readonly GoalConditionBlock[];
  readonly onChange: (
    nextBlocks: readonly GoalConditionBlock[],
    serialized: GoalDefinition,
  ) => void;
  /** Available project instance IDs for condition target selectors. */
  readonly availableInstances?: readonly string[];
  /** Available project joint IDs for `no_break` joint filters. */
  readonly availableJoints?: readonly string[];
  /** Optional verdict context so editing a goal visibly invalidates an existing L2 verdict (V1). */
  readonly verdictStatus?: VerdictStatusContext;
  /** Called whenever a goal edit invalidates an existing valid verdict. */
  readonly onInvalidateVerdict?: (reason: "goal_changed") => void;
  /** Optional single-run J-02a evaluation result to show satisfaction per block and on the timeline. */
  readonly evalResult?: GoalEvalResult | null;
  /** Optional total duration of the evaluated run [s] for timeline axis scaling. */
  readonly runDurationS?: number;
  /** Optional seek callback from the embedded timeline satisfaction track. */
  readonly onSeekTick?: (tick: number, conditionId: string) => void;
  /** Optional ValueBadge inspection callback (V5). */
  readonly onInspectBadge?: (
    conditionId: string,
    fieldLabel: string,
    badgeKind: GoalValueProvenance | "sim",
  ) => void;
  /** Disables editing controls (e.g., during replay/read-only inspection). */
  readonly readOnly?: boolean;
}

function parseNumericInput(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === "") return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}


function InstanceField({
  conditionId,
  value,
  availableInstances,
  readOnly,
  onChange,
}: {
  readonly conditionId: string;
  readonly value: string;
  readonly availableInstances: readonly string[];
  readonly readOnly: boolean;
  readonly onChange: (nextInstance: string) => void;
}): ReactElement {
  const inputId = `goal-${conditionId}-instance`;
  const options =
    availableInstances.length > 0 && !availableInstances.includes(value)
      ? [value, ...availableInstances]
      : availableInstances;

  return (
    <div className="kin-goal-field">
      <div className="kin-goal-field__label-row">
        <label htmlFor={inputId} className="kin-goal-field__label">
          대상 인스턴스
        </label>
      </div>
      <div className="kin-goal-field__input-wrap">
        {options.length > 0 ? (
          <select
            id={inputId}
            className="kin-goal-field__select"
            data-goal-field="instance"
            value={value}
            disabled={readOnly}
            onChange={(e) => onChange(e.target.value)}
          >
            {options.map((inst) => (
              <option key={inst} value={inst}>
                {inst}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={inputId}
            type="text"
            className="kin-goal-field__input"
            data-goal-field="instance"
            value={value}
            disabled={readOnly}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </div>
    </div>
  );
}

function NumericUnitField({
  conditionId,
  fieldKey,
  label,
  value,
  unit,
  step = "any",
  min,
  provenance,
  readOnly,
  onChange,
  onInspectBadge,
}: {
  readonly conditionId: string;
  readonly fieldKey: string;
  readonly label: string;
  readonly value: number;
  readonly unit: string;
  readonly step?: string;
  readonly min?: number;
  readonly provenance: GoalValueProvenance;
  readonly readOnly: boolean;
  readonly onChange: (nextValue: number) => void;
  readonly onInspectBadge?: (
    conditionId: string,
    fieldLabel: string,
    badgeKind: GoalValueProvenance | "sim",
  ) => void;
}): ReactElement {
  const inputId = `goal-${conditionId}-${fieldKey}`;
  return (
    <div className="kin-goal-field">
      <div className="kin-goal-field__label-row">
        <label htmlFor={inputId} className="kin-goal-field__label">
          {label}
        </label>
        <ValueBadge
          kind={provenance}
          aria-label={`${label} 출처 배지`}
          onClick={
            onInspectBadge
              ? () => onInspectBadge(conditionId, label, provenance)
              : undefined
          }
        />
      </div>
      <div className="kin-goal-field__input-wrap">
        <input
          id={inputId}
          type="number"
          step={step}
          min={min}
          className="kin-goal-field__input"
          data-goal-field={fieldKey}
          data-goal-unit={unit}
          value={Number.isFinite(value) ? String(value) : ""}
          disabled={readOnly}
          onChange={(e) => onChange(parseNumericInput(e.target.value))}
        />
        <span className="kin-goal-field__unit" data-unit-label={unit}>
          {unit}
        </span>
      </div>
    </div>
  );
}

function ConditionBlockCard({
  block,
  evalCondition,
  validationMessages,
  availableInstances,
  availableJoints,
  readOnly,
  onUpdate,
  onRemove,
  onInspectBadge,
}: {
  readonly block: GoalConditionBlock;
  readonly evalCondition?: ConditionEvalResult;
  readonly validationMessages: readonly string[];
  readonly availableInstances: readonly string[];
  readonly availableJoints: readonly string[];
  readonly readOnly: boolean;
  readonly onUpdate: (nextCondition: GoalCondition) => void;
  readonly onRemove: () => void;
  readonly onInspectBadge?: (
    conditionId: string,
    fieldLabel: string,
    badgeKind: GoalValueProvenance | "sim",
  ) => void;
}): ReactElement {
  const { condition, provenance } = block;
  const hasErrors = validationMessages.length > 0;
  const cardClasses = [
    "kin-goal-card",
    hasErrors ? "kin-goal-card--invalid" : "",
    evalCondition ? `kin-goal-card--${evalCondition.status}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <article
      className={cardClasses}
      data-goal-block={condition.id}
      data-goal-kind={condition.kind}
      data-goal-provenance={provenance}
      data-goal-eval-status={evalCondition?.status ?? "none"}
      aria-label={`${CONDITION_KIND_LABELS[condition.kind]} 조건 ${condition.id}`}
    >
      <header className="kin-goal-card__header">
        <div className="kin-goal-card__head-left">
          <span className="kin-goal-card__kind">{CONDITION_KIND_LABELS[condition.kind]}</span>
          <ValueBadge
            kind={provenance}
            aria-label={`${condition.id} 조건 출처 배지`}
            onClick={
              onInspectBadge
                ? () => onInspectBadge(condition.id, CONDITION_KIND_LABELS[condition.kind], provenance)
                : undefined
            }
          />
          {evalCondition && (
            <span
              className={`kin-goal-status-pill kin-goal-status-pill--${evalCondition.status}`}
              data-block-eval-pill={evalCondition.status}
            >
              {GOAL_STATUS_LABELS[evalCondition.status]}
            </span>
          )}
        </div>

        <div className="kin-goal-card__head-right">
          <button
            type="button"
            className="kin-goal-card__remove"
            data-goal-ctl={`remove-${condition.id}`}
            aria-label={`${condition.id} 조건 삭제`}
            disabled={readOnly}
            onClick={onRemove}
          >
            <CloseIcon />
          </button>
        </div>
      </header>

      <p className="kin-goal-card__desc">{CONDITION_KIND_DESCRIPTIONS[condition.kind]}</p>

      <div className="kin-goal-fields">
        {/* Stable condition ID */}
        <div className="kin-goal-field">
          <div className="kin-goal-field__label-row">
            <label htmlFor={`goal-${condition.id}-id`} className="kin-goal-field__label">
              조건 ID
            </label>
          </div>
          <div className="kin-goal-field__input-wrap">
            <input
              id={`goal-${condition.id}-id`}
              type="text"
              className="kin-goal-field__input"
              data-goal-field="id"
              value={condition.id}
              disabled={readOnly}
              onChange={(e) => onUpdate({ ...condition, id: e.target.value })}
            />
          </div>
        </div>

        {/* Kind-specific fields */}
        {condition.kind === "reach" && (
          <>
            <InstanceField
              conditionId={condition.id}
              value={condition.instance}
              availableInstances={availableInstances}
              readOnly={readOnly}
              onChange={(instance) => onUpdate({ ...condition, instance })}
            />
            <fieldset className="kin-goal-fieldset">
              <legend className="kin-goal-fieldset__legend">목표 영역 최소 좌표 (min)</legend>
              <div className="kin-goal-field-row kin-goal-field-row--triple">
                {(["x", "y", "z"] as const).map((axis) => (
                  <NumericUnitField
                    key={`min-${axis}`}
                    conditionId={condition.id}
                    fieldKey={`region-min-${axis}`}
                    label={`min ${axis.toUpperCase()}`}
                    value={condition.region.min[axis]}
                    unit="m"
                    step="0.1"
                    provenance={provenance}
                    readOnly={readOnly}
                    onInspectBadge={onInspectBadge}
                    onChange={(nextVal) =>
                      onUpdate({
                        ...condition,
                        region: {
                          ...condition.region,
                          min: { ...condition.region.min, [axis]: nextVal },
                        },
                      })
                    }
                  />
                ))}
              </div>
            </fieldset>
            <fieldset className="kin-goal-fieldset">
              <legend className="kin-goal-fieldset__legend">목표 영역 최대 좌표 (max)</legend>
              <div className="kin-goal-field-row kin-goal-field-row--triple">
                {(["x", "y", "z"] as const).map((axis) => (
                  <NumericUnitField
                    key={`max-${axis}`}
                    conditionId={condition.id}
                    fieldKey={`region-max-${axis}`}
                    label={`max ${axis.toUpperCase()}`}
                    value={condition.region.max[axis]}
                    unit="m"
                    step="0.1"
                    provenance={provenance}
                    readOnly={readOnly}
                    onInspectBadge={onInspectBadge}
                    onChange={(nextVal) =>
                      onUpdate({
                        ...condition,
                        region: {
                          ...condition.region,
                          max: { ...condition.region.max, [axis]: nextVal },
                        },
                      })
                    }
                  />
                ))}
              </div>
            </fieldset>
          </>
        )}

        {condition.kind === "rotation" && (
          <>
            <InstanceField
              conditionId={condition.id}
              value={condition.instance}
              availableInstances={availableInstances}
              readOnly={readOnly}
              onChange={(instance) => onUpdate({ ...condition, instance })}
            />
            <div className="kin-goal-field-row">
              <div className="kin-goal-field">
                <div className="kin-goal-field__label-row">
                  <label htmlFor={`goal-${condition.id}-axis`} className="kin-goal-field__label">
                    회전 축 (몸 좌표)
                  </label>
                </div>
                <div className="kin-goal-field__input-wrap">
                  <select
                    id={`goal-${condition.id}-axis`}
                    className="kin-goal-field__select"
                    data-goal-field="axis"
                    value={condition.axis}
                    disabled={readOnly}
                    onChange={(e) =>
                      onUpdate({ ...condition, axis: e.target.value as BodyAxis })
                    }
                  >
                    {BODY_AXES.map((ax) => (
                      <option key={ax} value={ax}>
                        {ax.toUpperCase()}축
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <NumericUnitField
                conditionId={condition.id}
                fieldKey="angle_deg"
                label="목표 회전각"
                value={condition.angle_deg}
                unit="°"
                step="5"
                min={0}
                provenance={provenance}
                readOnly={readOnly}
                onInspectBadge={onInspectBadge}
                onChange={(angle_deg) => onUpdate({ ...condition, angle_deg })}
              />
            </div>
          </>
        )}

        {condition.kind === "landing" && (
          <>
            <InstanceField
              conditionId={condition.id}
              value={condition.instance}
              availableInstances={availableInstances}
              readOnly={readOnly}
              onChange={(instance) => onUpdate({ ...condition, instance })}
            />
            <div className="kin-goal-field-row">
              <NumericUnitField
                conditionId={condition.id}
                fieldKey="max_tilt_deg"
                label="허용 최대 기울기"
                value={condition.max_tilt_deg}
                unit="°"
                step="1"
                min={0}
                provenance={provenance}
                readOnly={readOnly}
                onInspectBadge={onInspectBadge}
                onChange={(max_tilt_deg) => onUpdate({ ...condition, max_tilt_deg })}
              />
              <NumericUnitField
                conditionId={condition.id}
                fieldKey="max_speed_m_s"
                label="허용 최대 착지 속력"
                value={condition.max_speed_m_s}
                unit="m/s"
                step="0.5"
                min={0}
                provenance={provenance}
                readOnly={readOnly}
                onInspectBadge={onInspectBadge}
                onChange={(max_speed_m_s) => onUpdate({ ...condition, max_speed_m_s })}
              />
            </div>

            {availableInstances.length > 0 && (
              <div className="kin-goal-field">
                <span className="kin-goal-field__label">
                  착지 접촉 대상 (비우면 모든 몸)
                </span>
                <div className="kin-goal-chips" data-goal-field="touch">
                  {availableInstances.map((inst) => {
                    const selected = condition.touch.includes(inst);
                    return (
                      <button
                        key={inst}
                        type="button"
                        className="kin-goal-chip"
                        data-touch-option={inst}
                        aria-pressed={selected}
                        disabled={readOnly}
                        onClick={() => {
                          const nextTouch = selected
                            ? condition.touch.filter((x) => x !== inst)
                            : [...condition.touch, inst];
                          onUpdate({ ...condition, touch: nextTouch });
                        }}
                      >
                        {inst}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}

        {condition.kind === "time_limit" && (
          <NumericUnitField
            conditionId={condition.id}
            fieldKey="seconds"
            label="제한 시간"
            value={condition.seconds}
            unit="s"
            step="0.5"
            min={0}
            provenance={provenance}
            readOnly={readOnly}
            onInspectBadge={onInspectBadge}
            onChange={(seconds) => onUpdate({ ...condition, seconds })}
          />
        )}

        {condition.kind === "no_break" && (
          <div className="kin-goal-field">
            <span className="kin-goal-field__label">
              감시 결합 ({condition.joints.length === 0 ? "비어 있음: 모든 결합 감시" : `${condition.joints.length}개 선택`})
            </span>
            {availableJoints.length > 0 ? (
              <div className="kin-goal-chips" data-goal-field="joints">
                {availableJoints.map((jointId) => {
                  const selected = condition.joints.includes(jointId);
                  return (
                    <button
                      key={jointId}
                      type="button"
                      className="kin-goal-chip"
                      data-joint-option={jointId}
                      aria-pressed={selected}
                      disabled={readOnly}
                      onClick={() => {
                        const nextJoints = selected
                          ? condition.joints.filter((j) => j !== jointId)
                          : [...condition.joints, jointId];
                        onUpdate({ ...condition, joints: nextJoints });
                      }}
                    >
                      {jointId}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="kin-goal-field__input-wrap">
                <input
                  type="text"
                  className="kin-goal-field__input"
                  data-goal-field="joints"
                  aria-label="감시 결합 ID 목록 (쉼표 구분, 비우면 모든 결합)"
                  placeholder="비우면 모든 결합 (예: mount, axle)"
                  value={condition.joints.join(", ")}
                  disabled={readOnly}
                  onChange={(e) => {
                    const parsed = e.target.value
                      .split(",")
                      .map((s) => s.trim())
                      .filter((s) => s.length > 0);
                    onUpdate({ ...condition, joints: parsed });
                  }}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {evalCondition && (
        <div className="kin-goal-card__eval-note" data-block-eval-reason={condition.id}>
          <span>{evalCondition.reason}</span>
          {evalCondition.time_s !== null && (
            <span className="kin-goal-editor__mono">
              {evalCondition.time_s.toFixed(3)} s (틱 {evalCondition.tick})
            </span>
          )}
        </div>
      )}

      {hasErrors && (
        <ul className="kin-goal-card__errors" data-block-errors={condition.id}>
          {validationMessages.map((msg, idx) => (
            <li key={`${condition.id}-err-${idx}`}>{msg}</li>
          ))}
        </ul>
      )}
    </article>
  );
}

/**
 * Main Goal Editor Panel (`J-02b`).
 */
export function GoalEditorPanel({
  blocks,
  onChange,
  availableInstances = [],
  availableJoints = [],
  verdictStatus,
  onInvalidateVerdict,
  evalResult = null,
  runDurationS,
  onSeekTick,
  onInspectBadge,
  readOnly = false,
}: GoalEditorPanelProps): ReactElement {
  const [locallyInvalidated, setLocallyInvalidated] = useState(false);

  const conditions = useMemo(() => blocks.map((b) => b.condition), [blocks]);
  const validation = useMemo(() => validateGoalConditions(conditions), [conditions]);
  const hasAchievement = useMemo(
    () => conditions.some((c) => isAchievementKind(c.kind)),
    [conditions],
  );

  const evalByConditionId = useMemo(() => {
    const map = new Map<string, ConditionEvalResult>();
    if (evalResult) {
      for (const c of evalResult.conditions) {
        map.set(c.id, c);
      }
    }
    return map;
  }, [evalResult]);

  const showInvalidationNotice =
    locallyInvalidated ||
    verdictStatus?.invalidatedByGoalEdit === true ||
    verdictStatus?.state === "invalid";

  const commitChange = (nextBlocks: readonly GoalConditionBlock[]): void => {
    if (verdictStatus && verdictStatus.state === "valid") {
      setLocallyInvalidated(true);
      onInvalidateVerdict?.("goal_changed");
    } else if (verdictStatus?.code) {
      setLocallyInvalidated(true);
      onInvalidateVerdict?.("goal_changed");
    }
    onChange(nextBlocks, serializeGoalDefinition(nextBlocks));
  };

  const handleAddCondition = (kind: ConditionKind): void => {
    const existingIds = blocks.map((b) => b.condition.id);
    const created = createConditionBlock(kind, {
      existingIds,
      defaultInstance: availableInstances[0] ?? "chassis",
    });
    commitChange([...blocks, created]);
  };

  const handleUpdateBlock = (index: number, nextCondition: GoalCondition): void => {
    const nextBlocks = blocks.map((block, i) =>
      i === index
        ? {
            condition: nextCondition,
            // Editing any value marks it as V5 user-declared.
            provenance: "declared" as const,
          }
        : block,
    );
    commitChange(nextBlocks);
  };

  const handleRemoveBlock = (index: number): void => {
    const nextBlocks = blocks.filter((_, i) => i !== index);
    commitChange(nextBlocks);
  };

  const goalLevelIssues = validation.issues.filter((i) => i.conditionId === null);

  return (
    <section
      className="kin-goal-editor"
      role="region"
      aria-label="성공 조건 편집기"
      data-goal-editor="1"
      data-goal-valid={validation.valid ? "true" : "false"}
      data-verdict-invalidated={showInvalidationNotice ? "true" : "false"}
    >
      <header className="kin-goal-editor__header">
        <div className="kin-goal-editor__title-row">
          <h2 className="kin-goal-editor__title">목표 · 성공 조건</h2>
          <span className="kin-goal-editor__count" data-goal-count={blocks.length}>
            조건 {blocks.length}개
          </span>
        </div>
        <p className="kin-goal-editor__subtitle">
          모든 조건이 충족되어야 실행이 성공합니다. 한도 값은 사용자가 정하며(V5 배지 표시) 판정은
          몬테카를로 시뮬로만 계산합니다.
        </p>
      </header>

      {/* V1 Verdict invalidation banner */}
      {showInvalidationNotice && (
        <div
          className="kin-goal-invalidation"
          role="status"
          data-goal-verdict-invalidated="1"
          data-dismissible="false"
        >
          <div className="kin-goal-invalidation__head">
            <WarningIcon />
            <span>{GOAL_VERDICT_INVALIDATION_LABEL}</span>
          </div>
          <EvidenceLevel level="none" reason="invalid" />
          <p className="kin-goal-invalidation__detail">{GOAL_VERDICT_INVALIDATION_DETAIL}</p>
          {verdictStatus?.code && (
            <div className="kin-goal-invalidation__prev">
              <span>이전 판정:</span>
              <span className="kin-goal-editor__mono">{verdictStatus.code}</span>
            </div>
          )}
        </div>
      )}

      {/* Add condition toolbar */}
      <div className="kin-goal-add-bar" data-goal-add-bar="1">
        <span className="kin-goal-add-bar__label">조건 블록 추가</span>
        <div className="kin-goal-add-bar__buttons">
          {CONDITION_KINDS.map((kind) => {
            const disabled = readOnly || (kind === "time_limit" && !hasAchievement);
            return (
              <button
                key={kind}
                type="button"
                className="kin-goal-add-btn"
                data-goal-add={kind}
                disabled={disabled}
                title={
                  kind === "time_limit" && !hasAchievement
                    ? "도달·회전각·착지 조건을 먼저 추가하세요"
                    : CONDITION_KIND_DESCRIPTIONS[kind]
                }
                onClick={() => handleAddCondition(kind)}
              >
                + {CONDITION_KIND_LABELS[kind]}
              </button>
            );
          })}
        </div>
      </div>

      {/* Goal-level validation errors */}
      {goalLevelIssues.length > 0 && (
        <div className="kin-goal-validation" role="alert" data-goal-validation-summary="1">
          <span className="kin-goal-validation__title">목표 설정 확인 필요</span>
          <ul className="kin-goal-validation__list">
            {goalLevelIssues.map((issue, idx) => (
              <li key={`goal-issue-${idx}`}>{issue.message}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Condition blocks */}
      <div className="kin-goal-list" data-goal-list="1">
        {blocks.length === 0 ? (
          <div className="kin-goal-empty" data-goal-empty="1">
            아직 성공 조건이 없습니다. 위에서 도달·회전각·착지·시간 한도·파단 없음 조건 블록을
            추가하세요.
          </div>
        ) : (
          blocks.map((block, index) => {
            const blockIssues = validation.issues
              .filter((issue) => issue.conditionId === block.condition.id)
              .map((issue) => issue.message);
            return (
              <ConditionBlockCard
                key={`${block.condition.kind}-${index}`}
                block={block}
                evalCondition={evalByConditionId.get(block.condition.id)}
                validationMessages={blockIssues}
                availableInstances={availableInstances}
                availableJoints={availableJoints}
                readOnly={readOnly}
                onUpdate={(nextCond) => handleUpdateBlock(index, nextCond)}
                onRemove={() => handleRemoveBlock(index)}
                onInspectBadge={onInspectBadge}
              />
            );
          })
        )}
      </div>

      {/* Timeline satisfaction track when a single-run evaluation is attached */}
      {evalResult && (
        <GoalTimelineTrack
          evalResult={evalResult}
          runDurationS={runDurationS}
          onSeekTick={onSeekTick}
          onInspectBadge={
            onInspectBadge
              ? (label, kind) => onInspectBadge("goal", label, kind)
              : undefined
          }
        />
      )}
    </section>
  );
}
