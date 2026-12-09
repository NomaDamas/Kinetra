/**
 * Missing minimum configuration detection & honest Korean guidance (`G-09`, Issue #460).
 *
 * Detects what is still missing before running or driving a design in Kinetra Studio,
 * deriving its findings directly from the same `X-11` integrated pre-run checklist data
 * (`apps/studio/src/precheck/checklist.ts`) and the live `Project` / core check snapshots:
 *
 * Core 4 essential gaps (Issue #460 DoD — "움직이려면 빠진 것"):
 * 1. `missing_drive` — 구동원 없음 (no motor/thruster actuator, or drive part not wired to an actuator)
 * 2. `missing_energy_propellant` — 에너지원·추진제 없음 (thruster with no propellant tank / `supply: null`,
 *    or motor actuator without an attached battery power supply)
 * 3. `missing_control_schedule` — 제어 스케줄 없음 (actuators present with zero `actuate` entries,
 *    or specific actuators left unscheduled)
 * 4. `missing_support` — 지지 없음 (floating assembly, zero ground contact / `supportKind === "none"`,
 *    or degenerate point/segment support polygon)
 *
 * Additional studio pre-run essentials (empty workbench, missing/invalid joint wiring, missing goal):
 * 5. `empty_workbench` — 배치된 부품 없음 (`no_instance`)
 * 6. `missing_joint` — 결합 연결 누락 (`unattached_parts`, `motor_joint_invalid`, `spring_joint_invalid`,
 *    `separation_unjoined`, `invalid_snap`)
 * 7. `missing_goal` — 목표 조건 미설정 (optional check when preparing a goal-evaluated run / L2 verdict)
 *
 * Honesty & design invariants (`docs/plan/values.md` V1, V2, V3, V5; Issue #460 DoD):
 * 1. **Same data source as X-11**: every core missing-essential item cites its backing `ChecklistItem`
 *    cause keys (`checklistCauseKeys`) and exact evidence values computed by `buildPrecheckChecklist`
 *    and the project/core inputs.
 * 2. **Non-verdict V1 copy**: all agent guidance carries `is_verdict: false`,
 *    `MISSING_CONFIG_EXPLANATION_LABEL` (`에이전트 설명이며 판정이 아닙니다. 판정은 실행 뒤 시뮬로만 나옵니다`),
 *    and `L0 해석 계산` evidence tagging; forbidden verdict/guarantee phrases are audited out.
 * 3. **Never auto-applies**: guidance only prepares non-mutating agent suggestion prompts
 *    (`제안 → 미리보기 → 수락`) and jump-to-library / jump-to-inspector / jump-to-goal-editor actions.
 *    `autoApply` is structurally `false` everywhere and zero wire `Command` / `Publish` mutations are emitted.
 * 4. **Number grounding guard (G-05 parity)**: any agent reply citing the missing-config evidence is
 *    audited with `checkGroundedNumbers`; if even one number in the reply does not match the evidence
 *    data (exact rounding within half-ULP of the written precision), the whole reply is discarded
 *    (`status: "discarded"`).
 * 5. **No time limits**: zero countdowns, timers, expiry deadlines, or tutorial progression locks
 *    (`hasTimeLimit: false`, `deadlineMs: null`).
 * 6. **Zero hardcoded gravity or liquid density literals** (`test_bodies.py`, `test_liquids.py`).
 */

import type { Actuator, Instance, Joint, PartDef, Project } from "@kinetra/schemas";
import {
  createElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import type { GoalDefinition } from "../goals/contract.ts";
import type { PartCategory } from "../library/catalog.ts";
import {
  buildPrecheckChecklist,
  CHECKLIST_EVIDENCE_LABEL,
  CHECKLIST_EVIDENCE_LEVEL,
  CHECKLIST_EVIDENCE_TOKEN,
  FORBIDDEN_CHECKLIST_TERMS,
  type ChecklistCauseKey,
  type ChecklistItem,
  type ChecklistSeverity,
  type PrecheckChecklistInput,
  type PrecheckChecklistReport,
} from "../precheck/checklist.ts";
import {
  AGENT_BAR_EXPLANATION_LABEL,
  AGENT_BAR_VERDICT_NOTICE,
  FORBIDDEN_AGENT_BAR_PHRASES,
  type AgentPromptSubmission,
} from "./controller.ts";

// ---------------------------------------------------------------------------
// 1. Canonical V1 / G-09 Honesty Constants
// ---------------------------------------------------------------------------

export const MISSING_CONFIG_EVIDENCE_LEVEL = CHECKLIST_EVIDENCE_LEVEL;
export const MISSING_CONFIG_EVIDENCE_LABEL = CHECKLIST_EVIDENCE_LABEL;
export const MISSING_CONFIG_EVIDENCE_TOKEN = CHECKLIST_EVIDENCE_TOKEN;

/** Fixed V1 structural non-verdict explanation label (mirrors `kinetra_engine.agent.proposal.EXPLANATION_LABEL`). */
export const MISSING_CONFIG_EXPLANATION_LABEL = AGENT_BAR_EXPLANATION_LABEL;

/** Fixed V1 fallback notice when verdict-like sentences are stripped. */
export const MISSING_CONFIG_VERDICT_NOTICE = AGENT_BAR_VERDICT_NOTICE;

/** Honesty banner shown with missing-minimum-configuration guidance (V1, no auto-apply, no timer). */
export const MISSING_CONFIG_HONESTY_NOTE =
  "이 안내는 X-11 L0 점검 데이터만 인용합니다. 에이전트가 스스로 적용하지 않으며, 판정은 실행 뒤 시뮬로만 나옵니다." as const;

/** Shown instead of an agent reply when any written number is absent from the core evidence (G-05 parity). */
export const MISSING_CONFIG_DISCARDED_NOTICE =
  "에이전트 안내에 점검 데이터에 없는 수치가 있어 응답 전체를 버렸습니다" as const;

/** Fixed message when all checked minimum configuration essentials are present (never a verdict). */
export const MISSING_CONFIG_COMPLETE_MESSAGE_KO =
  "움직임에 필요한 기본 구성이 확인되었습니다. 실행 가능 여부의 판정이 아니며, 실제 거동은 시뮬 실행으로 확인합니다." as const;

/**
 * Terms strictly forbidden in missing-config guide output (`docs/plan/values.md` V1 + G-09 + SC-15).
 */
export const FORBIDDEN_MISSING_CONFIG_TERMS = Array.from(
  new Set([
    ...FORBIDDEN_CHECKLIST_TERMS,
    ...FORBIDDEN_AGENT_BAR_PHRASES,
    "자동 적용",
    "자동 수정",
    "제한 시간",
    "초 안에",
    "튜토리얼 잠금",
    "부품 해금",
    "성공합니다",
    "잘 움직입니다",
    "확실히 움직",
  ]),
) as readonly string[];

/** The four canonical "움직이려면 빠진 것" core essential categories from Issue #460 DoD. */
export const CORE_ESSENTIAL_KINDS = [
  "missing_drive",
  "missing_energy_propellant",
  "missing_control_schedule",
  "missing_support",
] as const;

export type CoreEssentialKind = (typeof CORE_ESSENTIAL_KINDS)[number];

/** All missing-configuration gap kinds tracked by the Studio guide. */
export const MISSING_CONFIG_KINDS = [
  "empty_workbench",
  ...CORE_ESSENTIAL_KINDS,
  "missing_joint",
  "missing_goal",
] as const;

export type MissingConfigKind = (typeof MISSING_CONFIG_KINDS)[number];

/**
 * Closed set of non-mutating navigation / proposal prompt actions offered by the guide.
 * None of these ever applies a command directly without user confirmation.
 */
export type MissingConfigActionKind =
  | "open_library"
  | "open_inspector"
  | "open_schedule"
  | "open_goal_editor"
  | "focus_viewport"
  | "prompt_agent";

export type InspectorSectionTarget = "rigid" | "joint" | "actuator" | "material" | "schedule";

export interface MissingConfigAction {
  readonly id: string;
  readonly kind: MissingConfigActionKind;
  readonly label: string;
  /** Always `false`: clicking an action NEVER mutates the project automatically (G-09 DoD). */
  readonly autoApply: false;
  /** Target part library category filter when `kind === "open_library"`. */
  readonly libraryCategory?: PartCategory;
  /** Suggested catalog part IDs to highlight in the library panel. */
  readonly suggestedPartIds?: readonly string[];
  /** Target inspector tab/section when `kind === "open_inspector"` or `"open_schedule"`. */
  readonly inspectorSection?: InspectorSectionTarget;
  /** Target instance/joint/actuator IDs to focus in the viewport or inspector. */
  readonly targetInstanceIds?: readonly string[];
  readonly targetJointIds?: readonly string[];
  readonly targetActuatorIds?: readonly string[];
  /**
   * Non-auto-applying Korean prompt seeded into the Agent Bar when `kind === "prompt_agent"`.
   * The agent responds with a reviewable proposal (`제안 → 미리보기 → 수락`).
   */
  readonly agentPrompt?: string;
}

export interface MissingConfigEvidenceRecord {
  /** Machine-readable counts/facts derived strictly from `Project` + `X-11` checklist. */
  readonly instanceCount: number;
  readonly jointCount: number;
  readonly actuatorCount: number;
  readonly motorActuatorCount: number;
  readonly thrusterActuatorCount: number;
  readonly batteryPartCount: number;
  readonly tankPartCount: number;
  readonly unmeteredThrusterCount: number;
  readonly unmeteredMotorCount: number;
  readonly unactuatedDrivePartCount: number;
  readonly actuateScheduleCount: number;
  readonly unscheduledActuatorCount: number;
  readonly detachedComponentCount: number;
  readonly supportPointCount: number | null;
  readonly tipoverMarginM: number | null;
  readonly tipoverAngleDeg: number | null;
  readonly goalConditionCount: number | null;
  readonly blockingChecklistCount: number;
  readonly advisoryChecklistCount: number;
  readonly affectedInstanceIds: readonly string[];
  readonly affectedJointIds: readonly string[];
  readonly affectedActuatorIds: readonly string[];
}

export interface MissingConfigItem {
  readonly id: string;
  readonly kind: MissingConfigKind;
  /** `true` for the 4 canonical DoD core essentials (`missing_drive`, `missing_energy_propellant`, `missing_control_schedule`, `missing_support`). */
  readonly isCoreEssential: boolean;
  readonly evidenceLevel: typeof MISSING_CONFIG_EVIDENCE_LEVEL;
  readonly evidenceLabel: typeof MISSING_CONFIG_EVIDENCE_LABEL;
  readonly colorToken: typeof MISSING_CONFIG_EVIDENCE_TOKEN;
  /** Severity inherited from X-11 checklist (`blocking` blocks run; `advisory` guides without hard-blocking). */
  readonly severity: ChecklistSeverity;
  readonly severityLabel: string;
  readonly severityGlyph: string;
  /** X-11 checklist `causeKey` entries backing this missing-config item. */
  readonly checklistCauseKeys: readonly ChecklistCauseKey[];
  readonly title: string;
  readonly summary: string;
  readonly detail: string;
  /** Plain Korean suggestion prompt the user can send to the Agent Bar (never auto-executed). */
  readonly agentPrompt: string;
  readonly affectedInstanceIds: readonly string[];
  readonly affectedJointIds: readonly string[];
  readonly affectedActuatorIds: readonly string[];
  readonly actions: readonly MissingConfigAction[];
}

export interface MissingConfigGuideOptions {
  /**
   * When `true`, also emit `missing_goal` when `goal` is absent or has zero conditions.
   * Defaults to `false` for pure sandbox preview runs, and `true` when `goal` is explicitly
   * passed (including `null`) or `requireGoal: true` is set.
   */
  readonly requireGoal?: boolean;
  /**
   * When `true`, flag motors without a linked battery supply (`supply == null`) under
   * `missing_energy_propellant`. Defaults to `true` so battery power gaps are surfaced
   * honestly alongside thruster propellant gaps.
   */
  readonly checkMotorPowerSupply?: boolean;
}

export interface MissingConfigGuideInput {
  readonly project?: Project | null;
  /** Optional pre-built X-11 checklist report; if omitted, built via `buildPrecheckChecklist`. */
  readonly checklistReport?: PrecheckChecklistReport | null;
  /** Optional full X-11 checklist input (core statics/compile/TWR/validator snapshots). */
  readonly checklistInput?: PrecheckChecklistInput | null;
  /** Optional goal definition (from `apps/studio/src/goals/`). */
  readonly goal?: GoalDefinition | null;
  readonly options?: MissingConfigGuideOptions;
}

export interface MissingConfigGuideReport {
  readonly evidenceLevel: typeof MISSING_CONFIG_EVIDENCE_LEVEL;
  readonly evidenceLabel: typeof MISSING_CONFIG_EVIDENCE_LABEL;
  readonly explanationLabel: typeof MISSING_CONFIG_EXPLANATION_LABEL;
  readonly honestyNote: typeof MISSING_CONFIG_HONESTY_NOTE;
  /** Structural V1 invariant: guidance is NEVER a verdict. */
  readonly isVerdict: false;
  /** Structural G-09 invariant: guidance NEVER auto-applies edits. */
  readonly autoApply: false;
  /** Structural G-09 invariant: guidance NEVER imposes a time limit or countdown. */
  readonly hasTimeLimit: false;
  readonly deadlineMs: null;
  /** All detected missing-configuration items, ordered by priority. */
  readonly items: readonly MissingConfigItem[];
  /** Subset of `items` matching the 4 canonical DoD core essentials. */
  readonly coreEssentialItems: readonly MissingConfigItem[];
  /** Set of detected `CoreEssentialKind` keys (exact parity with X-11 + core checks). */
  readonly missingCoreKinds: readonly CoreEssentialKind[];
  readonly hasMissingEssentials: boolean;
  readonly totalCount: number;
  readonly blockingCount: number;
  readonly advisoryCount: number;
  /** Backing X-11 precheck checklist report (single source of truth). */
  readonly checklistReport: PrecheckChecklistReport;
  /** Grounded numeric & ID evidence object (passed to G-05 number check and agent prompt). */
  readonly evidence: MissingConfigEvidenceRecord;
  /** Combined Korean agent prompt to request a reviewable proposal filling all missing essentials. */
  readonly combinedAgentPrompt: string | null;
  /** Non-verdict summary sentence for panel header / screen reader. */
  readonly headerSummary: string;
  readonly completeMessage: string | null;
}

// ---------------------------------------------------------------------------
// 2. Grounded Number Audit & V1 Verdict-Like Filter (G-05 + G-03a parity)
// ---------------------------------------------------------------------------

/**
 * Matches standalone numeric tokens in Korean/English text while ignoring digits embedded
 * inside ASCII identifiers (`plate-1`, `al6061-t6`, `X-11`, `v2.0`, `sha256`).
 * Mirrors `kinetra_engine.agent.explain.NUMBER`.
 */
const NUMBER_TOKEN_RE =
  /(?<![A-Za-z0-9_])(?<![A-Za-z0-9_][.\-])(?<![A-Za-z0-9_]-)-?(?:\d+|\.\d+)(?:[.,]\d+)*(?:[eE][-+]?\d+)?/g;

const PLAIN_NUMBER_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const GROUPED_NUMBER_RE = /^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?:[eE][-+]?\d+)?$/;

const MAX_EXPONENT = 300;

export interface GroundedNumberCitation {
  readonly text: string;
  readonly path: string;
  readonly value: number;
}

export interface NumberGroundingAudit {
  readonly ok: boolean;
  readonly citations: readonly GroundedNumberCitation[];
  readonly ungrounded: readonly string[];
}

interface ParsedDecimal {
  readonly negative: boolean;
  /** Normalized coefficient integer as BigInt (non-negative). */
  readonly digits: bigint;
  /** Base-10 exponent: value = (negative ? -1 : 1) * digits * 10^exponent. */
  readonly exponent: number;
}

function parseExactDecimal(raw: string): ParsedDecimal | null {
  if (!PLAIN_NUMBER_RE.test(raw) && !GROUPED_NUMBER_RE.test(raw)) {
    return null;
  }
  const cleaned = raw.replace(/,/g, "");
  const negative = cleaned.startsWith("-");
  const unsigned = negative ? cleaned.slice(1) : cleaned;
  const [mantissaPart, expPart] = unsigned.split(/[eE]/);
  if (!mantissaPart) return null;

  let exp = 0;
  if (expPart !== undefined) {
    const parsedExp = Number.parseInt(expPart, 10);
    if (!Number.isFinite(parsedExp) || Math.abs(parsedExp) > MAX_EXPONENT) {
      return null;
    }
    exp = parsedExp;
  }

  const dotIdx = mantissaPart.indexOf(".");
  let digitStr: string;
  if (dotIdx >= 0) {
    const intPart = mantissaPart.slice(0, dotIdx);
    const fracPart = mantissaPart.slice(dotIdx + 1);
    digitStr = `${intPart}${fracPart}`;
    exp -= fracPart.length;
  } else {
    digitStr = mantissaPart;
  }

  if (!/^\d+$/.test(digitStr)) return null;
  const digits = BigInt(digitStr);
  const adjusted = digits === 0n ? 0 : digitStr.replace(/^0+/, "").length - 1 + exp;
  if (Math.abs(adjusted) > MAX_EXPONENT) return null;

  return { negative: negative && digits !== 0n, digits, exponent: exp };
}

function pow10BigInt(n: number): bigint {
  if (n <= 0) return 1n;
  return 10n ** BigInt(n);
}

/**
 * Exact half-ULP distance test matching `kinetra_engine.agent.explain._gap`.
 * Returns `null` if `written` is not a valid rounding of `datum`, else a non-negative
 * scaled distance (smaller is closer) at a common scale factor.
 */
function roundingGap(
  writtenRaw: string,
  written: ParsedDecimal,
  datum: ParsedDecimal,
): number | null {
  // Explicit minus sign in reply must match a strictly negative datum.
  if (writtenRaw.startsWith("-") && (!datum.negative || datum.digits === 0n)) {
    return null;
  }
  // Half-ULP of written's precision = 5 * 10^(written.exponent - 1).
  const halfExp = written.exponent - 1;
  const minExp = Math.min(written.exponent, datum.exponent, halfExp);

  const wScaled = written.digits * pow10BigInt(written.exponent - minExp);
  const dScaled = datum.digits * pow10BigInt(datum.exponent - minExp);
  const halfScaled = 5n * pow10BigInt(halfExp - minExp);

  const diff = wScaled >= dScaled ? wScaled - dScaled : dScaled - wScaled;
  if (diff > halfScaled) return null;

  // Convert scaled gap to finite double for closest-match comparison.
  const scaleFloat = Number(diff) * 10 ** minExp;
  return Number.isFinite(scaleFloat) ? scaleFloat : 0;
}

interface EvidenceDatum {
  readonly path: string;
  readonly raw: number;
  readonly parsed: ParsedDecimal;
  readonly fromString: boolean;
}

function collectEvidenceData(evidence: unknown): readonly EvidenceDatum[] {
  const out: EvidenceDatum[] = [];
  const stack: Array<{ path: string; value: unknown }> = [{ path: "", value: evidence }];

  while (stack.length > 0) {
    const item = stack.pop()!;
    const { path, value } = item;
    if (value === null || value === undefined || typeof value === "boolean") continue;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) continue;
      const parsed = parseExactDecimal(String(value));
      if (parsed) {
        out.push({ path, raw: value, parsed, fromString: false });
      }
      continue;
    }
    if (typeof value === "string") {
      for (const match of value.matchAll(NUMBER_TOKEN_RE)) {
        const token = match[0];
        const parsed = parseExactDecimal(token);
        if (parsed) {
          const numVal = Number(token.replace(/,/g, ""));
          if (Number.isFinite(numVal)) {
            out.push({ path, raw: numVal, parsed, fromString: true });
          }
        }
      }
      continue;
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push({ path: `${path}[${i}]`, value: value[i] });
      }
      continue;
    }
    if (typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [k, v] = entries[i]!;
        stack.push({ path: path ? `${path}.${k}` : k, value: v });
      }
    }
  }
  return out;
}

/**
 * Check every standalone number in `text` against the core/checklist `evidence` payload.
 * Mirrors `kinetra_engine.agent.explain.check_numbers` (G-05):
 * if ANY number in `text` is not a rounding of a datum in `evidence`, `ok` is `false`
 * and `ungrounded` lists every ungrounded number.
 */
export function checkGroundedNumbers(
  text: string,
  evidence: Readonly<Record<string, unknown>>,
): NumberGroundingAudit {
  const data = collectEvidenceData(evidence);
  const citations: GroundedNumberCitation[] = [];
  const ungrounded: string[] = [];

  for (const match of text.matchAll(NUMBER_TOKEN_RE)) {
    const token = match[0];
    const parsed = parseExactDecimal(token);
    let best: { gap: number; fromString: boolean; path: string; raw: number } | null = null;

    if (parsed !== null) {
      for (const datum of data) {
        const gap = roundingGap(token, parsed, datum.parsed);
        if (
          gap !== null &&
          (best === null ||
            gap < best.gap ||
            (gap === best.gap && !datum.fromString && best.fromString))
        ) {
          best = { gap, fromString: datum.fromString, path: datum.path, raw: datum.raw };
        }
      }
    }

    if (best === null) {
      ungrounded.push(token);
    } else {
      citations.push({ text: token, path: best.path, value: best.raw });
    }
  }

  return {
    ok: ungrounded.length === 0,
    citations,
    ungrounded,
  };
}

/**
 * Audit any guide copy against forbidden V1 verdict / auto-apply / timer phrases.
 * Returns matching forbidden terms (empty array = clean).
 */
export function auditMissingConfigText(text: string): readonly string[] {
  const hits: string[] = [];
  for (const term of FORBIDDEN_MISSING_CONFIG_TERMS) {
    if (text.includes(term)) {
      hits.push(term);
    }
  }
  return hits;
}

const VERDICT_CLAIM_RE = new RegExp(
  [
    "\\d\\s*%",
    "퍼센트",
    "percent",
    "likel(?:y|ihood)",
    "(?:성공|통과|작동)(?:합니다|할 것|한다|해요|할 겁니다|됩니다)",
    "버팁니다|견딥니다|버틸 것|견딜 것|보장합니다",
    "(?:판정|결과|verdict|result|outcome)\\s*(?:[은는이가]|:|=|is|was|will be)?\\s*(?:an?\\s+)?(?:통과|실패|성공|합격|불합격|pass|fail|success)",
    "(?:통과|실패|성공|합격|불합격)(?:입니다|이다|이에요|예요|였|이었|으로 나|로 나|했|하였|합니다|할 겁니다)",
    "(?:확률|probability|chances?|odds)\\s*(?:[이은는도가]|is|are|of)?\\s*(?:높|낮|크|큽|작|적|희박|\\d|high|low|good|slim)",
    "(?:오를|올라갈|견딜|버틸|날|뛸|착지할|달릴|넘을|건널|지탱할|성공할|통과할|작동할|움직일|굴러갈|들어 올릴)\\s*수\\s*있",
    "잘 움직입니다|확실히 움직|충분합니다|문제\\s?없습니다|자동\\s*적용했습니다|자동으로\\s*적용",
    "\\b(?:will|can|should)\\s+(?:definitely\\s+|surely\\s+)?(?:work|pass|succeed|fly|climb|drive|survive|hold)\\b",
  ].join("|"),
  "i",
);

const SENTENCE_SPLIT_RE = /(?<=[.!?。])\s+|\n+/;

export type AgentGuidanceReplyStatus = "accepted" | "discarded";

export interface CheckedAgentGuidanceReply {
  readonly status: AgentGuidanceReplyStatus;
  readonly isVerdict: false;
  readonly explanationLabel: typeof MISSING_CONFIG_EXPLANATION_LABEL;
  readonly autoApply: false;
  readonly text: string | null;
  readonly notice: string | null;
  readonly citations: readonly GroundedNumberCitation[];
  readonly ungrounded: readonly string[];
  readonly verdictLikeRemoved: number;
  readonly rawReply: string;
}

/**
 * Validate an agent's missing-configuration guidance reply against:
 * 1. Non-empty text check
 * 2. G-05 number grounding guard (any ungrounded number discards the ENTIRE reply)
 * 3. G-03a / V1 verdict-like sentence filter (removes verdict/capability claims, appends `VERDICT_NOTICE`)
 * 4. Structural non-verdict & non-auto-apply metadata (`isVerdict: false`, `autoApply: false`)
 */
export function verifyAgentMissingConfigReply(
  replyText: string,
  report: MissingConfigGuideReport,
): CheckedAgentGuidanceReply {
  const trimmed = replyText.trim();
  if (!trimmed) {
    return {
      status: "discarded",
      isVerdict: false,
      explanationLabel: MISSING_CONFIG_EXPLANATION_LABEL,
      autoApply: false,
      text: null,
      notice: "에이전트 안내 응답이 비어 있어 버렸습니다.",
      citations: [],
      ungrounded: [],
      verdictLikeRemoved: 0,
      rawReply: replyText,
    };
  }

  const evidencePayload: Readonly<Record<string, unknown>> = {
    evidence: report.evidence,
    missingCoreKinds: report.missingCoreKinds,
    items: report.items.map((item) => ({
      kind: item.kind,
      severity: item.severity,
      checklistCauseKeys: item.checklistCauseKeys,
      affectedInstanceIds: item.affectedInstanceIds,
      affectedJointIds: item.affectedJointIds,
      affectedActuatorIds: item.affectedActuatorIds,
    })),
    checklistCounts: {
      totalCount: report.checklistReport.totalCount,
      blockingCount: report.checklistReport.blockingCount,
      advisoryCount: report.checklistReport.advisoryCount,
    },
  };

  // G-05 guard: check raw reply BEFORE filtering so an ungrounded number hidden in a
  // verdict sentence still discards the entire reply.
  const rawAudit = checkGroundedNumbers(trimmed, evidencePayload);
  if (!rawAudit.ok) {
    return {
      status: "discarded",
      isVerdict: false,
      explanationLabel: MISSING_CONFIG_EXPLANATION_LABEL,
      autoApply: false,
      text: null,
      notice: MISSING_CONFIG_DISCARDED_NOTICE,
      citations: [],
      ungrounded: rawAudit.ungrounded,
      verdictLikeRemoved: 0,
      rawReply: replyText,
    };
  }

  // V1 verdict-like sentence strip (G-03a parity)
  const sentences = trimmed
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const kept: string[] = [];
  let removedCount = 0;
  for (const sentence of sentences) {
    if (VERDICT_CLAIM_RE.test(sentence)) {
      removedCount += 1;
    } else {
      kept.push(sentence);
    }
  }

  const finalText = kept.length > 0 ? kept.join(" ") : MISSING_CONFIG_VERDICT_NOTICE;
  const finalAudit = checkGroundedNumbers(finalText, evidencePayload);

  return {
    status: "accepted",
    isVerdict: false,
    explanationLabel: MISSING_CONFIG_EXPLANATION_LABEL,
    autoApply: false,
    text: finalText,
    notice: removedCount > 0 ? MISSING_CONFIG_VERDICT_NOTICE : null,
    citations: finalAudit.citations,
    ungrounded: [],
    verdictLikeRemoved: removedCount,
    rawReply: replyText,
  };
}

// ---------------------------------------------------------------------------
// 3. Detection Engine (Single Source of Truth with X-11 Checklist)
// ---------------------------------------------------------------------------

function dedupeIds(lists: readonly (readonly string[])[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const id of list) {
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

function buildPartMap(project: Project | null | undefined): ReadonlyMap<string, PartDef> {
  const map = new Map<string, PartDef>();
  for (const part of project?.design?.parts ?? []) {
    map.set(part.id, part);
  }
  return map;
}

function countConnectedComponents(
  instances: readonly Instance[],
  joints: readonly Joint[],
): number {
  if (instances.length === 0) return 0;
  const adj = new Map<string, Set<string>>();
  for (const inst of instances) adj.set(inst.id, new Set());
  for (const j of joints) {
    adj.get(j.a.instance)?.add(j.b.instance);
    adj.get(j.b.instance)?.add(j.a.instance);
  }
  const visited = new Set<string>();
  let comps = 0;
  for (const inst of instances) {
    if (visited.has(inst.id)) continue;
    comps += 1;
    const queue: string[] = [inst.id];
    visited.add(inst.id);
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const next of adj.get(curr) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
  }
  return comps;
}

function makeChecklistIndex(
  report: PrecheckChecklistReport,
): ReadonlyMap<ChecklistCauseKey, ChecklistItem> {
  const map = new Map<ChecklistCauseKey, ChecklistItem>();
  for (const item of report.items) {
    map.set(item.causeKey, item);
  }
  return map;
}

function resolveSeverityFromCauses(
  byCause: ReadonlyMap<ChecklistCauseKey, ChecklistItem>,
  causeKeys: readonly ChecklistCauseKey[],
  fallback: ChecklistSeverity,
): ChecklistSeverity {
  for (const key of causeKeys) {
    if (byCause.get(key)?.severity === "blocking") {
      return "blocking";
    }
  }
  return fallback;
}

function severityMeta(severity: ChecklistSeverity): {
  readonly severityLabel: string;
  readonly severityGlyph: string;
} {
  return severity === "blocking"
    ? { severityLabel: "실행을 막음", severityGlyph: "■" }
    : { severityLabel: "안내", severityGlyph: "○" };
}

/**
 * Inspect `project` and X-11 checklist data to produce a structured, honest Korean
 * missing-minimum-configuration report (`G-09`, Issue #460).
 *
 * Pure function: NEVER mutates `project`, NEVER emits commands, and NEVER sets timers.
 */
export function detectMissingMinConfig(
  input: MissingConfigGuideInput = {},
): MissingConfigGuideReport {
  const project = input.project ?? input.checklistInput?.project ?? null;
  const checklistReport =
    input.checklistReport ??
    buildPrecheckChecklist(
      input.checklistInput
        ? { ...input.checklistInput, project: input.checklistInput.project ?? project }
        : { project },
    );

  const byCause = makeChecklistIndex(checklistReport);
  const partsById = buildPartMap(project);
  const instances: readonly Instance[] = project?.design?.instances ?? [];
  const joints: readonly Joint[] = project?.design?.joints ?? [];
  const actuators: readonly Actuator[] = project?.design?.actuators ?? [];
  const scheduleEntries = project?.design?.schedule?.entries ?? [];
  const actuateEntries = scheduleEntries.filter((e) => e.type === "actuate");
  const checkMotorPower = input.options?.checkMotorPowerSupply ?? true;
  const shouldCheckGoal = input.options?.requireGoal ?? input.goal !== undefined;

  const motorActuators = actuators.filter((a) => a.kind === "motor");
  const thrusterActuators = actuators.filter((a) => a.kind === "thruster");
  const actuatorsByInstance = new Map<string, Actuator[]>();
  for (const act of actuators) {
    const list = actuatorsByInstance.get(act.instance) ?? [];
    list.push(act);
    actuatorsByInstance.set(act.instance, list);
  }

  const batteryInstances = instances.filter((inst) => partsById.get(inst.part)?.role === "battery");
  const tankInstances = instances.filter((inst) => partsById.get(inst.part)?.role === "tank");
  const drivePartInstances = instances.filter((inst) => {
    const role = partsById.get(inst.part)?.role;
    return role === "motor" || role === "thruster";
  });

  const unactuatedDriveParts = drivePartInstances.filter(
    (inst) => (actuatorsByInstance.get(inst.id)?.length ?? 0) === 0,
  );
  const unmeteredThrusters = thrusterActuators.filter(
    (a) => a.supply === null || a.supply === undefined,
  );
  const unmeteredMotors = motorActuators.filter(
    (a) => a.supply === null || a.supply === undefined,
  );

  const scheduledActuatorIds = new Set(actuateEntries.map((e) => e.actuator));
  const unscheduledActuators = actuators.filter((a) => !scheduledActuatorIds.has(a.id));

  const componentCount = countConnectedComponents(instances, joints);
  const tipover = checklistReport.precheckReport?.tipover ?? input.checklistInput?.precheck?.tipover ?? null;
  const goalConditionCount =
    input.goal !== undefined && input.goal !== null ? input.goal.conditions.length : null;

  const items: MissingConfigItem[] = [];

  // -------------------------------------------------------------------------
  // 0. Empty workbench (`no_instance`)
  // -------------------------------------------------------------------------
  const noInstanceChecklist = byCause.get("no_instance");
  const isEmptyWorkbench =
    Boolean(noInstanceChecklist) || (project !== null && instances.length === 0);

  if (isEmptyWorkbench) {
    const causes: ChecklistCauseKey[] = noInstanceChecklist ? ["no_instance"] : [];
    const sev: ChecklistSeverity = "blocking";
    const meta = severityMeta(sev);
    const prompt =
      "빈 작업대에 시작할 기본 차체(판 또는 쉘), 구동 부품(모터·바퀴 또는 추력기), 에너지원, 제어 스케줄을 채우는 변경안을 제안해 줘. 수락 전에는 적용하지 마.";

    items.push({
      id: "missing-config:empty_workbench",
      kind: "empty_workbench",
      isCoreEssential: false,
      evidenceLevel: MISSING_CONFIG_EVIDENCE_LEVEL,
      evidenceLabel: MISSING_CONFIG_EVIDENCE_LABEL,
      colorToken: MISSING_CONFIG_EVIDENCE_TOKEN,
      severity: sev,
      ...meta,
      checklistCauseKeys: causes,
      title: "작업대에 배치된 부품이 없습니다",
      summary: "먼저 바탕이 되는 구조 부품을 작업대에 놓아야 조립과 실행을 시작할 수 있습니다.",
      detail:
        noInstanceChecklist?.detail ??
        "현재 설계에 배치된 부품 인스턴스가 0개입니다. 라이브러리에서 판이나 차체 쉘을 꺼내거나 에이전트에게 기본 구성 변경안을 요청해 보세요.",
      agentPrompt: prompt,
      affectedInstanceIds: [],
      affectedJointIds: [],
      affectedActuatorIds: [],
      actions: [
        {
          id: "empty-workbench:library",
          kind: "open_library",
          label: "구조 부품 라이브러리 열기",
          autoApply: false,
          libraryCategory: "structure",
          suggestedPartIds: ["plate", "shell", "beam"],
        },
        {
          id: "empty-workbench:agent",
          kind: "prompt_agent",
          label: "에이전트에게 기본 구성 제안 요청",
          autoApply: false,
          agentPrompt: prompt,
        },
      ],
    });
  }

  // -------------------------------------------------------------------------
  // 1. Core Essential #1: 구동원 없음 (`missing_drive`)
  // -------------------------------------------------------------------------
  const noActuatorsItem = byCause.get("no_actuators");
  const unactuatedDriveItem = byCause.get("unactuated_drive_part");
  const actuatorNoCurveItem = byCause.get("actuator_no_curve");
  const twrNoThruster = input.checklistInput?.twr?.noValueReason === "no_thruster";

  const hasMissingDrive =
    Boolean(noActuatorsItem) ||
    Boolean(unactuatedDriveItem) ||
    Boolean(actuatorNoCurveItem) ||
    (!isEmptyWorkbench && project !== null && actuators.length === 0) ||
    unactuatedDriveParts.length > 0 ||
    (isEmptyWorkbench && actuators.length === 0) ||
    (twrNoThruster && motorActuators.length === 0);

  if (hasMissingDrive) {
    const causes: ChecklistCauseKey[] = [];
    if (noActuatorsItem) causes.push("no_actuators");
    if (unactuatedDriveItem) causes.push("unactuated_drive_part");
    if (actuatorNoCurveItem) causes.push("actuator_no_curve");

    const affectedInstances = dedupeIds([
      unactuatedDriveParts.map((i) => i.id),
      unactuatedDriveItem?.highlightInstanceIds ?? [],
      actuatorNoCurveItem?.highlightInstanceIds ?? [],
    ]);
    const sev = resolveSeverityFromCauses(byCause, causes, "advisory");
    const meta = severityMeta(sev);

    const hasDrivePartsUnwired = unactuatedDriveParts.length > 0 && actuators.length === 0;
    const detail = hasDrivePartsUnwired
      ? `배치된 구동 부품(${unactuatedDriveParts.map((i) => i.id).join(", ")})에 액추에이터가 연결되지 않았습니다. 인스펙터에서 액추에이터를 연결하거나 에이전트에게 연결 변경안을 요청할 수 있습니다.`
      : actuatorNoCurveItem
        ? actuatorNoCurveItem.detail
        : "설계에 모터나 추력기 구동원이 없습니다. 구동을 주려면 라이브러리에서 기어모터나 냉가스 추력기를 붙이고 액추에이터를 연결하세요.";

    const prompt =
      affectedInstances.length > 0
        ? `현재 설계의 구동 부품(${affectedInstances.join(", ")})에 맞는 액추에이터를 연결하는 변경안을 제안해 줘. 수락 전에는 적용하지 마.`
        : "현재 설계에 움직일 구동원(기어모터와 바퀴, 또는 냉가스 추력기)을 추가하는 변경안을 제안해 줘. 수락 전에는 적용하지 마.";

    const actions: MissingConfigAction[] = [];
    if (affectedInstances.length > 0) {
      actions.push({
        id: "missing-drive:inspector",
        kind: "open_inspector",
        label: "액추에이터 인스펙터 열기",
        autoApply: false,
        inspectorSection: "actuator",
        targetInstanceIds: affectedInstances,
      });
    }
    actions.push(
      {
        id: "missing-drive:library-drive",
        kind: "open_library",
        label: "구동·모터 라이브러리 열기",
        autoApply: false,
        libraryCategory: "drive",
        suggestedPartIds: ["motor-37d-12v-50-1", "wheel"],
      },
      {
        id: "missing-drive:library-thruster",
        kind: "open_library",
        label: "추력기 라이브러리 열기",
        autoApply: false,
        libraryCategory: "thruster",
        suggestedPartIds: ["thruster-vacco-48003040"],
      },
      {
        id: "missing-drive:agent",
        kind: "prompt_agent",
        label: "구동원 추가 변경안 요청",
        autoApply: false,
        agentPrompt: prompt,
      },
    );

    items.push({
      id: "missing-config:missing_drive",
      kind: "missing_drive",
      isCoreEssential: true,
      evidenceLevel: MISSING_CONFIG_EVIDENCE_LEVEL,
      evidenceLabel: MISSING_CONFIG_EVIDENCE_LABEL,
      colorToken: MISSING_CONFIG_EVIDENCE_TOKEN,
      severity: sev,
      ...meta,
      checklistCauseKeys: causes,
      title: "구동원 없음",
      summary: "설계를 스스로 움직이게 할 모터 또는 추력기 액추에이터가 빠져 있습니다.",
      detail,
      agentPrompt: prompt,
      affectedInstanceIds: affectedInstances,
      affectedJointIds: [],
      affectedActuatorIds: [],
      actions,
    });
  }

  // -------------------------------------------------------------------------
  // 2. Core Essential #2: 에너지원·추진제 없음 (`missing_energy_propellant`)
  // -------------------------------------------------------------------------
  const thrusterNoPropItem = byCause.get("thruster_no_propellant");
  const motorNoCurrentItem = byCause.get("motor_no_current_spec");

  const hasThrusterPropellantGap =
    Boolean(thrusterNoPropItem) ||
    unmeteredThrusters.length > 0 ||
    (drivePartInstances.some((i) => partsById.get(i.part)?.role === "thruster") &&
      tankInstances.length === 0);

  const hasMotorEnergyGap =
    Boolean(motorNoCurrentItem) ||
    (checkMotorPower && unmeteredMotors.length > 0) ||
    (checkMotorPower &&
      drivePartInstances.some((i) => partsById.get(i.part)?.role === "motor") &&
      batteryInstances.length === 0);

  const hasGenericEnergyGap =
    batteryInstances.length === 0 &&
    tankInstances.length === 0 &&
    (isEmptyWorkbench || actuators.length === 0);

  const hasMissingEnergyPropellant =
    hasThrusterPropellantGap || hasMotorEnergyGap || hasGenericEnergyGap;

  if (hasMissingEnergyPropellant) {
    const causes: ChecklistCauseKey[] = [];
    if (thrusterNoPropItem) causes.push("thruster_no_propellant");
    if (motorNoCurrentItem) causes.push("motor_no_current_spec");

    const affectedInstances = dedupeIds([
      thrusterNoPropItem?.highlightInstanceIds ?? [],
      motorNoCurrentItem?.highlightInstanceIds ?? [],
      unmeteredThrusters.map((a) => a.instance),
      checkMotorPower ? unmeteredMotors.map((a) => a.instance) : [],
    ]);
    const affectedActuators = dedupeIds([
      unmeteredThrusters.map((a) => a.id),
      checkMotorPower ? unmeteredMotors.map((a) => a.id) : [],
    ]);
    const sev = resolveSeverityFromCauses(byCause, causes, "advisory");
    const meta = severityMeta(sev);

    const detailParts: string[] = [];
    if (hasThrusterPropellantGap) {
      detailParts.push(
        thrusterNoPropItem?.detail ??
          "추력기에 연결된 추진제 탱크가 없습니다. 추진제 탱크를 배치·결합하고 추력기 공급(supply)으로 연결하면 연소 시간과 질량 변화를 함께 계산합니다.",
      );
    }
    if (hasMotorEnergyGap) {
      detailParts.push(
        motorNoCurrentItem?.detail ??
          "모터에 연결된 배터리 전원 공급이 없습니다. 배터리 팩을 붙이고 모터 공급(supply)으로 연결하면 전력 소모를 함께 추적할 수 있습니다.",
      );
    }
    if (!hasThrusterPropellantGap && !hasMotorEnergyGap && hasGenericEnergyGap) {
      detailParts.push(
        "설계에 배터리(모터용 에너지원)나 추진제 탱크(추력기용 추진제)가 아직 배치되지 않았습니다.",
      );
    }

    const prompt = hasThrusterPropellantGap && !hasMotorEnergyGap
      ? "추력기에 맞는 추진제 탱크를 붙이고 공급(supply)을 연결하는 변경안을 제안해 줘. 수락 전에는 적용하지 마."
      : hasMotorEnergyGap && !hasThrusterPropellantGap
        ? "모터에 맞는 배터리 팩을 붙이고 공급(supply)을 연결하는 변경안을 제안해 줘. 수락 전에는 적용하지 마."
        : "구동 방식에 맞는 에너지원(배터리 팩) 또는 추진제 탱크를 배치하고 공급(supply)을 연결하는 변경안을 제안해 줘. 수락 전에는 적용하지 마.";

    const actions: MissingConfigAction[] = [];
    if (hasThrusterPropellantGap || hasGenericEnergyGap) {
      actions.push({
        id: "missing-energy:library-tank",
        kind: "open_library",
        label: "추진제 탱크 라이브러리 열기",
        autoApply: false,
        libraryCategory: "thruster",
        suggestedPartIds: ["tank"],
      });
    }
    if (hasMotorEnergyGap || hasGenericEnergyGap) {
      actions.push({
        id: "missing-energy:library-power",
        kind: "open_library",
        label: "배터리·전원 라이브러리 열기",
        autoApply: false,
        libraryCategory: "power",
        suggestedPartIds: ["battery-pack-4s", "battery-18650"],
      });
    }
    if (affectedInstances.length > 0) {
      actions.push({
        id: "missing-energy:inspector",
        kind: "open_inspector",
        label: "구동 공급 인스펙터 열기",
        autoApply: false,
        inspectorSection: "actuator",
        targetInstanceIds: affectedInstances,
        targetActuatorIds: affectedActuators,
      });
    }
    actions.push({
      id: "missing-energy:agent",
      kind: "prompt_agent",
      label: "에너지원·추진제 추가 변경안 요청",
      autoApply: false,
      agentPrompt: prompt,
    });

    items.push({
      id: "missing-config:missing_energy_propellant",
      kind: "missing_energy_propellant",
      isCoreEssential: true,
      evidenceLevel: MISSING_CONFIG_EVIDENCE_LEVEL,
      evidenceLabel: MISSING_CONFIG_EVIDENCE_LABEL,
      colorToken: MISSING_CONFIG_EVIDENCE_TOKEN,
      severity: sev,
      ...meta,
      checklistCauseKeys: causes,
      title: "에너지원·추진제 없음",
      summary: "구동원에 연결된 배터리 에너지원 또는 추진제 탱크가 빠져 있습니다.",
      detail: detailParts.join(" "),
      agentPrompt: prompt,
      affectedInstanceIds: affectedInstances,
      affectedJointIds: [],
      affectedActuatorIds: affectedActuators,
      actions,
    });
  }

  // -------------------------------------------------------------------------
  // 3. Core Essential #3: 제어 스케줄 없음 (`missing_control_schedule`)
  // -------------------------------------------------------------------------
  const unscheduledItem = byCause.get("unscheduled_actuator");
  const hasMissingControlSchedule =
    Boolean(unscheduledItem) ||
    (actuators.length > 0 && actuateEntries.length === 0) ||
    unscheduledActuators.length > 0 ||
    (project !== null && actuateEntries.length === 0);

  if (hasMissingControlSchedule) {
    const causes: ChecklistCauseKey[] = [];
    if (unscheduledItem) causes.push("unscheduled_actuator");

    const affectedInstances = dedupeIds([
      unscheduledItem?.highlightInstanceIds ?? [],
      unscheduledActuators.map((a) => a.instance),
    ]);
    const affectedActuators = dedupeIds([unscheduledActuators.map((a) => a.id)]);
    const sev = resolveSeverityFromCauses(byCause, causes, "advisory");
    const meta = severityMeta(sev);

    const detail =
      actuators.length === 0
        ? "등록된 구동 제어 스케줄이 없습니다. 구동원을 추가한 뒤 인스펙터나 타임라인에서 작동 구간을 예약하거나 실행 모드에서 수동 조종할 수 있습니다."
        : actuateEntries.length === 0
          ? `액추에이터 ${actuators.length}개에 예약된 제어 스케줄 항목이 없습니다. 제어 스케줄에 작동 시간과 명령값을 넣거나 실행 모드에서 수동 조종하세요.`
          : `일부 액추에이터(${affectedActuators.join(", ")})에 제어 스케줄이 연결되지 않았습니다.`;

    const prompt =
      affectedActuators.length > 0
        ? `액추에이터(${affectedActuators.join(", ")})를 작동시키는 기본 제어 스케줄 변경안을 제안해 줘. 수락 전에는 적용하지 마.`
        : "설계의 구동원이 지정 시간 동안 작동하도록 제어 스케줄을 추가하는 변경안을 제안해 줘. 수락 전에는 적용하지 마.";

    items.push({
      id: "missing-config:missing_control_schedule",
      kind: "missing_control_schedule",
      isCoreEssential: true,
      evidenceLevel: MISSING_CONFIG_EVIDENCE_LEVEL,
      evidenceLabel: MISSING_CONFIG_EVIDENCE_LABEL,
      colorToken: MISSING_CONFIG_EVIDENCE_TOKEN,
      severity: sev,
      ...meta,
      checklistCauseKeys: causes,
      title: "제어 스케줄 없음",
      summary: "구동원이 언제 어느 세기로 작동할지 정하는 제어 스케줄이 빠져 있습니다.",
      detail,
      agentPrompt: prompt,
      affectedInstanceIds: affectedInstances,
      affectedJointIds: [],
      affectedActuatorIds: affectedActuators,
      actions: [
        {
          id: "missing-schedule:inspector",
          kind: "open_schedule",
          label: "제어 스케줄 편집 열기",
          autoApply: false,
          inspectorSection: "schedule",
          targetInstanceIds: affectedInstances,
          targetActuatorIds: affectedActuators,
        },
        {
          id: "missing-schedule:agent",
          kind: "prompt_agent",
          label: "제어 스케줄 변경안 요청",
          autoApply: false,
          agentPrompt: prompt,
        },
      ],
    });
  }

  // -------------------------------------------------------------------------
  // 4. Core Essential #4: 지지 없음 (`missing_support`)
  // -------------------------------------------------------------------------
  const floatingItem = byCause.get("floating_assembly");
  const degenerateSupportItem = byCause.get("support_degenerate");
  const tipoverUnstableItem = byCause.get("tipover_unstable");
  const tipoverNoSupport = tipover !== null && tipover.supportKind === "none";

  const hasMissingSupport =
    Boolean(floatingItem) ||
    Boolean(degenerateSupportItem) ||
    tipoverNoSupport ||
    isEmptyWorkbench;

  if (hasMissingSupport) {
    const causes: ChecklistCauseKey[] = [];
    if (floatingItem) causes.push("floating_assembly");
    if (degenerateSupportItem) causes.push("support_degenerate");
    if (tipoverUnstableItem && !floatingItem) causes.push("tipover_unstable");

    const affectedInstances = dedupeIds([
      floatingItem?.highlightInstanceIds ?? [],
      degenerateSupportItem?.highlightInstanceIds ?? [],
    ]);
    const sev = resolveSeverityFromCauses(
      byCause,
      causes,
      floatingItem || tipoverNoSupport || isEmptyWorkbench ? "blocking" : "advisory",
    );
    const meta = severityMeta(sev);

    const detail = floatingItem
      ? floatingItem.detail
      : tipoverNoSupport
        ? "정역학 L0 검사에서 지면에 닿은 지지점이 0개입니다. 부품을 바닥(z = 0)에 닿게 배치하거나 바퀴·받침 구조를 더하세요."
        : degenerateSupportItem
          ? degenerateSupportItem.detail
          : "작업대에 지면을 딛는 지지 구조가 없습니다. 바닥에 닿는 판, 바퀴 또는 받침 프레임을 배치하세요.";

    const prompt =
      affectedInstances.length > 0
        ? `공중에 떠 있거나 지지가 부족한 부품(${affectedInstances.join(", ")})이 바닥에 안정적으로 닿도록 지지 구조를 추가하거나 배치하는 변경안을 제안해 줘. 수락 전에는 적용하지 마.`
        : "설계가 지면에 안정적으로 닿도록 지지 구조(바퀴 또는 받침대)를 배치하는 변경안을 제안해 줘. 수락 전에는 적용하지 마.";

    const actions: MissingConfigAction[] = [];
    if (affectedInstances.length > 0) {
      actions.push({
        id: "missing-support:viewport",
        kind: "focus_viewport",
        label: "지지 누락 부품 강조",
        autoApply: false,
        targetInstanceIds: affectedInstances,
      });
    }
    actions.push(
      {
        id: "missing-support:library",
        kind: "open_library",
        label: "받침·바퀴 라이브러리 열기",
        autoApply: false,
        libraryCategory: "structure",
        suggestedPartIds: ["plate", "wheel", "beam"],
      },
      {
        id: "missing-support:agent",
        kind: "prompt_agent",
        label: "지지 구조 추가 변경안 요청",
        autoApply: false,
        agentPrompt: prompt,
      },
    );

    items.push({
      id: "missing-config:missing_support",
      kind: "missing_support",
      isCoreEssential: true,
      evidenceLevel: MISSING_CONFIG_EVIDENCE_LEVEL,
      evidenceLabel: MISSING_CONFIG_EVIDENCE_LABEL,
      colorToken: MISSING_CONFIG_EVIDENCE_TOKEN,
      severity: sev,
      ...meta,
      checklistCauseKeys: causes,
      title: "지지 없음",
      summary: "지면에 닿아 무게를 받쳐 주는 지지점 또는 지지 영역이 부족합니다.",
      detail,
      agentPrompt: prompt,
      affectedInstanceIds: affectedInstances,
      affectedJointIds: [],
      affectedActuatorIds: [],
      actions,
    });
  }

  // -------------------------------------------------------------------------
  // 5. Missing / invalid joint wiring (`missing_joint`)
  // -------------------------------------------------------------------------
  const jointCauseCandidates: readonly ChecklistCauseKey[] = [
    "unattached_parts",
    "motor_joint_invalid",
    "spring_joint_invalid",
    "separation_unjoined",
    "invalid_snap",
  ];
  const matchedJointItems = jointCauseCandidates
    .map((k) => byCause.get(k))
    .filter((item): item is ChecklistItem => item !== undefined);

  const hasMissingJoint = matchedJointItems.length > 0 || componentCount > 1;
  if (hasMissingJoint) {
    const causes = matchedJointItems.map((i) => i.causeKey);
    const affectedInstances = dedupeIds(matchedJointItems.map((i) => i.highlightInstanceIds));
    const affectedJoints = dedupeIds(matchedJointItems.map((i) => i.highlightJointIds));
    const sev = resolveSeverityFromCauses(byCause, causes, "blocking");
    const meta = severityMeta(sev);

    const detail =
      matchedJointItems.length > 0
        ? matchedJointItems.map((i) => i.detail).join(" ")
        : `부품이 ${componentCount}개의 떨어진 묶음으로 나뉘어 있습니다. 스냅 결합(고정·힌지·슬라이더)으로 하나로 이어 주세요.`;

    const prompt =
      affectedInstances.length > 0
        ? `연결되지 않았거나 결합 설정이 빠진 부품(${affectedInstances.join(", ")})을 스냅 결합으로 잇는 변경안을 제안해 줘. 수락 전에는 적용하지 마.`
        : "떨어져 있는 부품들을 스냅 결합으로 하나로 잇는 변경안을 제안해 줘. 수락 전에는 적용하지 마.";

    items.push({
      id: "missing-config:missing_joint",
      kind: "missing_joint",
      isCoreEssential: false,
      evidenceLevel: MISSING_CONFIG_EVIDENCE_LEVEL,
      evidenceLabel: MISSING_CONFIG_EVIDENCE_LABEL,
      colorToken: MISSING_CONFIG_EVIDENCE_TOKEN,
      severity: sev,
      ...meta,
      checklistCauseKeys: causes,
      title: "결합 연결 누락",
      summary: "떨어져 있거나 구동에 필요한 결합(고정·힌지)이 연결되지 않은 부품이 있습니다.",
      detail,
      agentPrompt: prompt,
      affectedInstanceIds: affectedInstances,
      affectedJointIds: affectedJoints,
      affectedActuatorIds: [],
      actions: [
        {
          id: "missing-joint:inspector",
          kind: "open_inspector",
          label: "결합 인스펙터 열기",
          autoApply: false,
          inspectorSection: "joint",
          targetInstanceIds: affectedInstances,
          targetJointIds: affectedJoints,
        },
        {
          id: "missing-joint:library",
          kind: "open_library",
          label: "결합·스프링 라이브러리 열기",
          autoApply: false,
          libraryCategory: "joint",
          suggestedPartIds: ["spring-damper-lee-lc032b08", "separator"],
        },
        {
          id: "missing-joint:agent",
          kind: "prompt_agent",
          label: "결합 연결 변경안 요청",
          autoApply: false,
          agentPrompt: prompt,
        },
      ],
    });
  }

  // -------------------------------------------------------------------------
  // 6. Missing goal definition (`missing_goal`, optional when preparing goal/verdict)
  // -------------------------------------------------------------------------
  const hasMissingGoal =
    shouldCheckGoal && (input.goal === null || input.goal === undefined || input.goal.conditions.length === 0);

  if (hasMissingGoal) {
    const sev: ChecklistSeverity = "advisory";
    const meta = severityMeta(sev);
    const prompt =
      "이 설계로 시험할 목표 조건(예: 도달 거리, 착지 자세, 파단 없음)을 정하는 데 필요한 구성을 안내해 줘. 수락 전에는 적용하지 마.";

    items.push({
      id: "missing-config:missing_goal",
      kind: "missing_goal",
      isCoreEssential: false,
      evidenceLevel: MISSING_CONFIG_EVIDENCE_LEVEL,
      evidenceLabel: MISSING_CONFIG_EVIDENCE_LABEL,
      colorToken: MISSING_CONFIG_EVIDENCE_TOKEN,
      severity: sev,
      ...meta,
      checklistCauseKeys: [],
      title: "목표 조건 없음",
      summary: "실행 결과를 비교할 목표 조건이 아직 설정되지 않았습니다.",
      detail:
        "단순 1회 미리보기 실행은 목표 없이도 가능하지만, 조건 충족 여부를 확인하거나 L2 판정을 실행하려면 목표 편집기에서 조건을 하나 이상 정해야 합니다.",
      agentPrompt: prompt,
      affectedInstanceIds: [],
      affectedJointIds: [],
      affectedActuatorIds: [],
      actions: [
        {
          id: "missing-goal:editor",
          kind: "open_goal_editor",
          label: "목표 편집기 열기",
          autoApply: false,
        },
        {
          id: "missing-goal:agent",
          kind: "prompt_agent",
          label: "목표 설정 안내 요청",
          autoApply: false,
          agentPrompt: prompt,
        },
      ],
    });
  }

  const coreEssentialItems = items.filter((item) => item.isCoreEssential);
  const missingCoreKinds = coreEssentialItems.map((item) => item.kind as CoreEssentialKind);
  const blockingCount = items.filter((item) => item.severity === "blocking").length;
  const advisoryCount = items.length - blockingCount;

  const evidence: MissingConfigEvidenceRecord = {
    instanceCount: instances.length,
    jointCount: joints.length,
    actuatorCount: actuators.length,
    motorActuatorCount: motorActuators.length,
    thrusterActuatorCount: thrusterActuators.length,
    batteryPartCount: batteryInstances.length,
    tankPartCount: tankInstances.length,
    unmeteredThrusterCount: unmeteredThrusters.length,
    unmeteredMotorCount: unmeteredMotors.length,
    unactuatedDrivePartCount: unactuatedDriveParts.length,
    actuateScheduleCount: actuateEntries.length,
    unscheduledActuatorCount: unscheduledActuators.length,
    detachedComponentCount: componentCount > 1 ? componentCount : 0,
    supportPointCount: tipover ? tipover.supportPointCount : null,
    tipoverMarginM: tipover ? tipover.marginM : null,
    tipoverAngleDeg: tipover ? tipover.tipoverAngleDeg : null,
    goalConditionCount,
    blockingChecklistCount: checklistReport.blockingCount,
    advisoryChecklistCount: checklistReport.advisoryCount,
    affectedInstanceIds: dedupeIds(items.map((i) => i.affectedInstanceIds)),
    affectedJointIds: dedupeIds(items.map((i) => i.affectedJointIds)),
    affectedActuatorIds: dedupeIds(items.map((i) => i.affectedActuatorIds)),
  };

  const combinedAgentPrompt =
    items.length > 0
      ? `현재 X-11 점검 기준으로 빠진 구성(${items.map((i) => i.title).join(", ")})을 채우는 변경안을 제안해 줘. 수락 전에는 적용하지 마.`
      : null;

  const headerSummary =
    items.length === 0
      ? "빠진 최소 구성 없음"
      : blockingCount > 0
        ? `빠진 최소 구성 ${items.length}건 (실행을 막음 ${blockingCount}건)`
        : `빠진 최소 구성 ${items.length}건`;

  return {
    evidenceLevel: MISSING_CONFIG_EVIDENCE_LEVEL,
    evidenceLabel: MISSING_CONFIG_EVIDENCE_LABEL,
    explanationLabel: MISSING_CONFIG_EXPLANATION_LABEL,
    honestyNote: MISSING_CONFIG_HONESTY_NOTE,
    isVerdict: false,
    autoApply: false,
    hasTimeLimit: false,
    deadlineMs: null,
    items,
    coreEssentialItems,
    missingCoreKinds,
    hasMissingEssentials: items.length > 0,
    totalCount: items.length,
    blockingCount,
    advisoryCount,
    checklistReport,
    evidence,
    combinedAgentPrompt,
    headerSummary,
    completeMessage: items.length === 0 ? MISSING_CONFIG_COMPLETE_MESSAGE_KO : null,
  };
}

/**
 * Build a non-mutating Korean prompt submission object ready for `AgentBarController`
 * (`제안 → 미리보기 → 수락` flow; never auto-applies).
 */
export function buildAgentSuggestionSubmission(
  itemOrReport: MissingConfigItem | MissingConfigGuideReport,
  requestId: string,
): AgentPromptSubmission | null {
  const text =
    "agentPrompt" in itemOrReport
      ? itemOrReport.agentPrompt
      : itemOrReport.combinedAgentPrompt;
  if (!text) return null;
  return {
    requestId,
    text,
    inputMode: "text",
    selectionContext: null,
  };
}

// ---------------------------------------------------------------------------
// 4. Stateful Controller (Non-Mutating Action Dispatcher, Zero Timers)
// ---------------------------------------------------------------------------

export interface MissingConfigGuideCallbacks {
  readonly onOpenLibrary?: (category: PartCategory, suggestedPartIds: readonly string[]) => void;
  readonly onOpenInspector?: (
    section: InspectorSectionTarget,
    targets: {
      readonly instanceIds: readonly string[];
      readonly jointIds: readonly string[];
      readonly actuatorIds: readonly string[];
    },
  ) => void;
  readonly onOpenGoalEditor?: () => void;
  readonly onFocusViewport?: (instanceIds: readonly string[]) => void;
  /** Sends a suggestion prompt to the Agent Bar for reviewable proposal generation (never auto-applies). */
  readonly onPromptAgent?: (prompt: string, itemKind: MissingConfigKind | "all") => void;
}

export interface MissingConfigGuideSnapshot {
  readonly report: MissingConfigGuideReport;
  readonly activeItemId: string | null;
  readonly expandedItemId: string | null;
  readonly focusedIndex: number;
  readonly lastDispatchedAction: MissingConfigAction | null;
  readonly lastCheckedReply: CheckedAgentGuidanceReply | null;
}

export class MissingConfigGuideController {
  private report: MissingConfigGuideReport;
  private activeItemId: string | null = null;
  private expandedItemId: string | null = null;
  private focusedIndex = 0;
  private lastDispatchedAction: MissingConfigAction | null = null;
  private lastCheckedReply: CheckedAgentGuidanceReply | null = null;
  private readonly callbacks: MissingConfigGuideCallbacks;
  private readonly listeners = new Set<(snapshot: MissingConfigGuideSnapshot) => void>();

  constructor(
    initialReport: MissingConfigGuideReport,
    callbacks: MissingConfigGuideCallbacks = {},
  ) {
    this.report = initialReport;
    this.callbacks = callbacks;
  }

  getSnapshot(): MissingConfigGuideSnapshot {
    return {
      report: this.report,
      activeItemId: this.activeItemId,
      expandedItemId: this.expandedItemId,
      focusedIndex: this.focusedIndex,
      lastDispatchedAction: this.lastDispatchedAction,
      lastCheckedReply: this.lastCheckedReply,
    };
  }

  subscribe(listener: (snapshot: MissingConfigGuideSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  update(nextReport: MissingConfigGuideReport): void {
    this.report = nextReport;
    if (this.activeItemId && !nextReport.items.some((i) => i.id === this.activeItemId)) {
      this.activeItemId = null;
    }
    if (this.expandedItemId && !nextReport.items.some((i) => i.id === this.expandedItemId)) {
      this.expandedItemId = null;
    }
    if (nextReport.items.length === 0) {
      this.focusedIndex = 0;
    } else if (this.focusedIndex >= nextReport.items.length) {
      this.focusedIndex = nextReport.items.length - 1;
    }
    this.emit();
  }

  selectItem(itemId: string): void {
    const idx = this.report.items.findIndex((i) => i.id === itemId);
    if (idx < 0) return;
    this.activeItemId = itemId;
    this.focusedIndex = idx;
    const item = this.report.items[idx]!;
    if (item.affectedInstanceIds.length > 0) {
      this.callbacks.onFocusViewport?.(item.affectedInstanceIds);
    }
    this.emit();
  }

  toggleExpand(itemId: string): void {
    const idx = this.report.items.findIndex((i) => i.id === itemId);
    if (idx < 0) return;
    this.expandedItemId = this.expandedItemId === itemId ? null : itemId;
    this.focusedIndex = idx;
    this.emit();
  }

  /**
   * Dispatch a non-mutating UI navigation or agent-suggestion action.
   * Never mutates the project directly (`action.autoApply === false`).
   */
  triggerAction(action: MissingConfigAction, itemKind: MissingConfigKind | "all" = "all"): void {
    this.lastDispatchedAction = action;
    switch (action.kind) {
      case "open_library":
        this.callbacks.onOpenLibrary?.(
          action.libraryCategory ?? "structure",
          action.suggestedPartIds ?? [],
        );
        break;
      case "open_inspector":
      case "open_schedule":
        this.callbacks.onOpenInspector?.(action.inspectorSection ?? "actuator", {
          instanceIds: action.targetInstanceIds ?? [],
          jointIds: action.targetJointIds ?? [],
          actuatorIds: action.targetActuatorIds ?? [],
        });
        break;
      case "open_goal_editor":
        this.callbacks.onOpenGoalEditor?.();
        break;
      case "focus_viewport":
        this.callbacks.onFocusViewport?.(action.targetInstanceIds ?? []);
        break;
      case "prompt_agent":
        if (action.agentPrompt) {
          this.callbacks.onPromptAgent?.(action.agentPrompt, itemKind);
        }
        break;
    }
    this.emit();
  }

  /** Prompt the Agent Bar to propose fixes for all detected missing essentials at once. */
  requestCombinedProposal(): boolean {
    if (!this.report.combinedAgentPrompt) return false;
    const action: MissingConfigAction = {
      id: "missing-config:combined-agent",
      kind: "prompt_agent",
      label: "빠진 구성 전체 변경안 요청",
      autoApply: false,
      agentPrompt: this.report.combinedAgentPrompt,
    };
    this.triggerAction(action, "all");
    return true;
  }

  /** Audit an incoming agent explanation text with the G-05 number guard + V1 filter. */
  receiveAgentReply(replyText: string): CheckedAgentGuidanceReply {
    const checked = verifyAgentMissingConfigReply(replyText, this.report);
    this.lastCheckedReply = checked;
    this.emit();
    return checked;
  }

  handleKey(key: string): void {
    const count = this.report.items.length;
    if (count === 0) return;
    if (key === "ArrowDown") {
      this.focusedIndex = (this.focusedIndex + 1) % count;
      this.emit();
    } else if (key === "ArrowUp") {
      this.focusedIndex = (this.focusedIndex - 1 + count) % count;
      this.emit();
    } else if (key === "Home") {
      this.focusedIndex = 0;
      this.emit();
    } else if (key === "End") {
      this.focusedIndex = count - 1;
      this.emit();
    } else if (key === "ArrowRight") {
      const curr = this.report.items[this.focusedIndex];
      if (curr) {
        this.expandedItemId = curr.id;
        this.emit();
      }
    } else if (key === "ArrowLeft" || key === "Escape") {
      this.expandedItemId = null;
      this.emit();
    }
  }
}

// ---------------------------------------------------------------------------
// 5. React Component (`MissingConfigGuidePanel` — Zero Primary Buttons, V1 Copy)
// ---------------------------------------------------------------------------

export interface MissingConfigGuidePanelProps {
  readonly input?: MissingConfigGuideInput;
  readonly report?: MissingConfigGuideReport;
  readonly controller?: MissingConfigGuideController;
  readonly defaultOpen?: boolean;
  readonly onOpenLibrary?: MissingConfigGuideCallbacks["onOpenLibrary"];
  readonly onOpenInspector?: MissingConfigGuideCallbacks["onOpenInspector"];
  readonly onOpenGoalEditor?: MissingConfigGuideCallbacks["onOpenGoalEditor"];
  readonly onFocusViewport?: MissingConfigGuideCallbacks["onFocusViewport"];
  readonly onPromptAgent?: MissingConfigGuideCallbacks["onPromptAgent"];
}

/**
 * Honest Korean Missing Minimum Configuration Guide panel (`G-09`, Issue #460).
 *
 * - Cites X-11 `L0 해석 계산` evidence only, with non-dismissible V1 honesty notice.
 * - Uses secondary/ghost buttons only (zero `primary` buttons).
 * - Never auto-applies changes and never sets countdown timers or progression locks.
 */
export function MissingConfigGuidePanel({
  input,
  report: providedReport,
  controller: externalController,
  defaultOpen = true,
  onOpenLibrary,
  onOpenInspector,
  onOpenGoalEditor,
  onFocusViewport,
  onPromptAgent,
}: MissingConfigGuidePanelProps): ReactElement {
  const baseId = useId();
  const listId = `${baseId}-list`;
  const [sectionOpen, setSectionOpen] = useState(defaultOpen);

  const computedReport = useMemo<MissingConfigGuideReport>(() => {
    if (providedReport) return providedReport;
    return detectMissingMinConfig(input ?? {});
  }, [input, providedReport]);

  const internalControllerRef = useRef<MissingConfigGuideController | null>(null);
  if (!externalController && !internalControllerRef.current) {
    internalControllerRef.current = new MissingConfigGuideController(computedReport, {
      onOpenLibrary,
      onOpenInspector,
      onOpenGoalEditor,
      onFocusViewport,
      onPromptAgent,
    });
  }
  const ctrl = externalController ?? internalControllerRef.current!;

  const [snapshot, setSnapshot] = useState<MissingConfigGuideSnapshot>(() => ctrl.getSnapshot());

  useEffect(() => ctrl.subscribe(setSnapshot), [ctrl]);

  useEffect(() => {
    if (!externalController) {
      ctrl.update(computedReport);
    }
  }, [computedReport, ctrl, externalController]);

  const { report, activeItemId, expandedItemId, focusedIndex, lastCheckedReply } = snapshot;

  const handleListKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    const handled = [
      "ArrowDown",
      "ArrowUp",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      "Escape",
    ];
    if (handled.includes(event.key)) {
      event.preventDefault();
      ctrl.handleKey(event.key);
    }
  };

  const rows: ReactNode[] = report.items.map((item, idx) => {
    const isActive = activeItemId === item.id;
    const isExpanded = expandedItemId === item.id;
    const detailId = `${baseId}-detail-${item.kind}`;

    return createElement(
      "li",
      {
        key: item.id,
        className: "kin-missing-config-item",
        "data-missing-config-kind": item.kind,
        "data-core-essential": item.isCoreEssential ? "true" : "false",
        "data-severity": item.severity,
        "data-evidence-level": item.evidenceLevel,
        "data-color-token": item.colorToken,
        "data-auto-apply": "false",
      },
      createElement(
        "div",
        { className: "kin-missing-config-row" },
        createElement(
          "button",
          {
            type: "button",
            className: isActive
              ? "kin-missing-config-select kin-missing-config-select--active"
              : "kin-missing-config-select",
            "data-missing-config-ctl": `select-${item.kind}`,
            "aria-pressed": isActive ? "true" : "false",
            tabIndex: idx === focusedIndex ? 0 : -1,
            onClick: () => ctrl.selectItem(item.id),
          },
          createElement(
            "span",
            { className: "kin-missing-config-tag", "data-evidence": item.evidenceLevel },
            `${item.evidenceLevel} ${item.evidenceLabel}`,
          ),
          createElement(
            "span",
            {
              className: "kin-missing-config-severity",
              "data-severity-glyph": item.severityGlyph,
            },
            `${item.severityGlyph} ${item.severityLabel}`,
          ),
          createElement("span", { className: "kin-missing-config-title" }, item.title),
        ),
        createElement(
          "button",
          {
            type: "button",
            className: "kin-missing-config-toggle",
            "data-missing-config-ctl": `expand-${item.kind}`,
            "aria-expanded": isExpanded ? "true" : "false",
            "aria-controls": detailId,
            onClick: () => ctrl.toggleExpand(item.id),
          },
          isExpanded ? "접기" : "자세히",
        ),
      ),
      createElement("p", { className: "kin-missing-config-summary" }, item.summary),
      createElement(
        "div",
        { className: "kin-missing-config-actions" },
        ...item.actions.map((action) =>
          createElement(
            "button",
            {
              key: action.id,
              type: "button",
              className:
                action.kind === "prompt_agent"
                  ? "kin-missing-config-btn kin-missing-config-btn--secondary"
                  : "kin-missing-config-btn kin-missing-config-btn--ghost",
              "data-missing-config-action": action.id,
              "data-action-kind": action.kind,
              "data-auto-apply": "false",
              onClick: () => ctrl.triggerAction(action, item.kind),
            },
            action.label,
          ),
        ),
      ),
      isExpanded
        ? createElement(
            "div",
            {
              id: detailId,
              className: "kin-missing-config-detail",
              "data-missing-config-detail": item.kind,
            },
            createElement("p", { className: "kin-missing-config-detail-text" }, item.detail),
            item.checklistCauseKeys.length > 0
              ? createElement(
                  "p",
                  { className: "kin-missing-config-causes" },
                  `근거 점검 항목(X-11): ${item.checklistCauseKeys.join(", ")}`,
                )
              : null,
          )
        : null,
    );
  });

  return createElement(
    "section",
    {
      className: "kin-missing-config-panel",
      "aria-label": "빠진 최소 구성 안내",
      "data-missing-config-panel": "true",
      "data-evidence-level": report.evidenceLevel,
      "data-is-verdict": "false",
      "data-auto-apply": "false",
      "data-has-time-limit": "false",
    },
    createElement(
      "header",
      { className: "kin-missing-config-header" },
      createElement(
        "button",
        {
          type: "button",
          className: "kin-missing-config-header-toggle",
          "data-missing-config-ctl": "toggle-panel",
          "aria-expanded": sectionOpen ? "true" : "false",
          "aria-controls": listId,
          onClick: () => setSectionOpen((prev) => !prev),
        },
        createElement(
          "span",
          { className: "kin-missing-config-badge" },
          `${report.evidenceLevel} ${report.evidenceLabel}`,
        ),
        createElement("span", { className: "kin-missing-config-heading" }, report.headerSummary),
      ),
      report.combinedAgentPrompt
        ? createElement(
            "button",
            {
              type: "button",
              className: "kin-missing-config-btn kin-missing-config-btn--secondary",
              "data-missing-config-ctl": "request-combined-proposal",
              "data-auto-apply": "false",
              onClick: () => {
                ctrl.requestCombinedProposal();
              },
            },
            "빠진 구성 변경안 요청",
          )
        : null,
    ),
    createElement(
      "p",
      { className: "kin-missing-config-honesty", "data-missing-config-honesty": "true" },
      report.honestyNote,
    ),
    createElement(
      "p",
      {
        className: "kin-missing-config-explanation-label",
        "data-missing-config-explanation-label": "true",
      },
      report.explanationLabel,
    ),
    sectionOpen
      ? createElement(
          "div",
          { id: listId, className: "kin-missing-config-body" },
          report.items.length > 0
            ? createElement(
                "ul",
                {
                  className: "kin-missing-config-list",
                  role: "list",
                  onKeyDown: handleListKeyDown,
                },
                ...rows,
              )
            : createElement(
                "p",
                {
                  className: "kin-missing-config-complete",
                  "data-missing-config-complete": "true",
                },
                report.completeMessage,
              ),
          lastCheckedReply
            ? createElement(
                "div",
                {
                  className: "kin-missing-config-reply",
                  "data-agent-reply-status": lastCheckedReply.status,
                  "data-is-verdict": "false",
                },
                createElement(
                  "p",
                  { className: "kin-missing-config-reply-text" },
                  lastCheckedReply.status === "accepted"
                    ? lastCheckedReply.text
                    : lastCheckedReply.notice,
                ),
                lastCheckedReply.status === "accepted" && lastCheckedReply.notice
                  ? createElement(
                      "p",
                      { className: "kin-missing-config-reply-notice" },
                      lastCheckedReply.notice,
                    )
                  : null,
              )
            : null,
        )
      : null,
  );
}
