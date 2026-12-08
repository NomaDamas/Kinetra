import type {
  Command,
  EditCommand,
  Instance,
  PartDef,
  Project,
  WorldPosition,
} from "@kinetra/schemas";
import {
  computeProposalGhostDiff,
  PROPOSAL_EXPLANATION_LABEL,
  type AgentProposal,
  type ProposalGhostDiff,
  type ProposedCallItem,
} from "../../proposal/index.ts";
import { IDENTITY_QUAT } from "../../viewport/math.ts";
import { applyContextualPreviewEdits } from "../selection-context/deictic.ts";
import type { XRAgentRequestEnvelope } from "../selection-context/contract.ts";
import type { XRVoiceCoreBuildResult, XRVoiceExtractedCommand } from "../voice/contract.ts";
import { XR_VOICE_AGENT_EXPLANATION_LABEL } from "./contract.ts";

/**
 * Pure Non-Mutating Preview Projection & Proposal Builder for XR Voice Agent (`XR-04`, Issue #217).
 *
 * Converts any validated direct voice edit `Command` (`add`, `move`, `rotate`, `delete`,
 * `duplicate`, `planet_switch`) into a non-mutating `AgentProposal` + `ProposalGhostDiff`
 * so the user sees a spatial ghost preview and explicit numeric/structural diff BEFORE
 * any Core Hub `Publish` (`origin: "xr"`) is emitted.
 *
 * Invariants (D1, D7, V1, V5):
 * - NEVER mutates `baseProject`.
 * - NEVER fabricates physics/material constants or verdicts (`is_verdict: false`).
 * - Every `AgentProposal.explanation` carries `XR_VOICE_AGENT_EXPLANATION_LABEL`.
 */

function flattenEditCommands(command: Command): readonly EditCommand[] {
  if (command.type === "batch") {
    return command.commands;
  }
  return [command];
}

function makeSyntheticPartDef(partId: string): PartDef {
  return {
    id: partId,
    name: partId,
    parameters: [],
    specs: [],
    snap_points: [],
    shape: {
      badge: "default",
      source: { ref: "xr-voice-agent ghost preview placeholder geometry" },
      components: [
        {
          id: "preview-body",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 0.25, terms: [] },
            size_y: { offset: 0.25, terms: [] },
            size_z: { offset: 0.25, terms: [] },
          },
        },
      ],
    },
  };
}

/**
 * Apply a canonical Core Hub `Command` (single `EditCommand` or `CommandBatch`) onto a shallowly
 * cloned `Project` purely for local ghost-preview diffing. Never mutates `baseProject` (D1).
 */
export function applyCommandPreviewProjection(
  baseProject: Project,
  command: Command,
): Project {
  const edits = flattenEditCommands(command);
  const contextualEdits: EditCommand[] = [];

  let parts = [...(baseProject.design?.parts ?? [])];
  let instances: Instance[] = (baseProject.design?.instances ?? []).map((inst) => ({
    ...inst,
    pose: {
      ...inst.pose,
      position: { ...inst.pose.position },
      orientation: { ...inst.pose.orientation },
    },
    parameters: inst.parameters ? inst.parameters.map((p) => ({ ...p })) : [],
  }));
  let joints = [...(baseProject.design?.joints ?? [])];
  let actuators = [...(baseProject.design?.actuators ?? [])];
  let scheduleEntries = [...(baseProject.design?.schedule?.entries ?? [])];
  let assumptions = [...(baseProject.assumptions?.assumptions ?? [])];
  let planet = baseProject.world.planet;

  for (const edit of edits) {
    switch (edit.type) {
      case "add_material_def":
      case "set_instance_material":
      case "set_parameter": {
        contextualEdits.push(edit);
        break;
      }

      case "add_part_def": {
        if (!parts.some((p) => p.id === edit.part.id)) {
          parts.push(edit.part);
        }
        break;
      }

      case "add_instance": {
        if (!parts.some((p) => p.id === edit.instance.part)) {
          parts = [...parts, makeSyntheticPartDef(edit.instance.part)];
        }
        if (!instances.some((inst) => inst.id === edit.instance.id)) {
          instances.push({
            ...edit.instance,
            pose: {
              ...edit.instance.pose,
              position: { ...edit.instance.pose.position },
              orientation: { ...edit.instance.pose.orientation },
            },
            parameters: edit.instance.parameters ? edit.instance.parameters.map((p) => ({ ...p })) : [],
          });
        }
        break;
      }

      case "move_instance": {
        const idx = instances.findIndex((inst) => inst.id === edit.id);
        if (idx >= 0) {
          const current = instances[idx]!;
          instances[idx] = {
            ...current,
            pose: {
              ...edit.pose,
              position: { ...edit.pose.position },
              orientation: { ...edit.pose.orientation },
            },
          };
        }
        break;
      }

      case "remove_instance": {
        instances = instances.filter((inst) => inst.id !== edit.id);
        joints = joints.filter((j) => j.a.instance !== edit.id && j.b.instance !== edit.id);
        break;
      }

      case "remove_joint": {
        joints = joints.filter((j) => j.id !== edit.id);
        const removedActuatorIds = new Set(
          actuators.filter((a) => a.joint === edit.id).map((a) => a.id),
        );
        actuators = actuators.filter((a) => a.joint !== edit.id);
        scheduleEntries = scheduleEntries.filter(
          (e) => !("actuator" in e && removedActuatorIds.has(e.actuator)),
        );
        break;
      }

      case "add_joint": {
        if (!joints.some((j) => j.id === edit.joint.id)) {
          joints.push(edit.joint);
        }
        break;
      }

      case "add_actuator": {
        if (!actuators.some((a) => a.id === edit.actuator.id)) {
          actuators.push(edit.actuator);
        }
        break;
      }

      case "remove_actuator": {
        actuators = actuators.filter((a) => a.id !== edit.id);
        scheduleEntries = scheduleEntries.filter(
          (e) => !("actuator" in e && e.actuator === edit.id),
        );
        break;
      }

      case "remove_assumption": {
        assumptions = assumptions.filter((a) => a.key !== edit.key);
        break;
      }

      case "select_planet": {
        planet = edit.planet;
        break;
      }

      default:
        break;
    }
  }

  let projected: Project = {
    ...baseProject,
    design: {
      ...baseProject.design,
      parts,
      instances,
      joints,
      actuators,
      schedule: {
        ...(baseProject.design?.schedule ?? { entries: [] }),
        entries: scheduleEntries,
      },
    },
    world: {
      ...baseProject.world,
      planet,
    },
    assumptions: {
      ...baseProject.assumptions,
      assumptions,
    },
  };

  if (contextualEdits.length > 0) {
    projected = applyContextualPreviewEdits(projected, contextualEdits);
  }

  return projected;
}

function summarizeEditCommand(edit: EditCommand): string {
  switch (edit.type) {
    case "add_instance":
      return `부품 인스턴스 추가: ${edit.instance.id} (${edit.instance.part})`;
    case "move_instance": {
      const p: WorldPosition = edit.pose.position;
      return `부품 배치 변경: ${edit.id} → (${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}) m`;
    }
    case "remove_instance":
      return `부품 삭제: ${edit.id}`;
    case "remove_joint":
      return `연결 관절 정리: ${edit.id}`;
    case "remove_actuator":
      return `연결 액추에이터 정리: ${edit.id}`;
    case "remove_assumption":
      return `연결 가정 정리: ${edit.key}`;
    case "add_joint":
      return `관절 추가: ${edit.joint.id}`;
    case "add_actuator":
      return `액추에이터 추가: ${edit.actuator.id}`;
    case "set_instance_material":
      return `재질 변경: ${edit.id} → ${edit.material}`;
    case "set_parameter":
      return `매개변수 변경: ${edit.instance}.${edit.parameter.name} = ${edit.parameter.value} ${edit.parameter.unit}`;
    case "select_planet":
      return `행성 전환: ${edit.planet}`;
    default:
      return `설계 편집: ${edit.type}`;
  }
}

export function extractTargetInstanceIdsFromCommand(command: Command): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (id: string | undefined): void => {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  for (const edit of flattenEditCommands(command)) {
    switch (edit.type) {
      case "add_instance":
        push(edit.instance.id);
        break;
      case "move_instance":
      case "remove_instance":
      case "set_instance_material":
        push(edit.id);
        break;
      case "set_parameter":
        push(edit.instance);
        break;
      default:
        break;
    }
  }
  return out;
}

export interface BuildDirectVoiceProposalParams {
  readonly proposalId: string;
  readonly baseProject: Project;
  readonly baseRevision: number;
  readonly extracted: XRVoiceExtractedCommand;
  readonly built: XRVoiceCoreBuildResult;
  readonly requestEnvelope: XRAgentRequestEnvelope;
}

/**
 * Wrap a validated direct voice command (`add`, `move`, `rotate`, `delete`, `duplicate`,
 * `planet_switch`) into an unapplied `AgentProposal` + `ProposalGhostDiff` so it flows through
 * the exact same ghost-preview & confirm-before-apply pipeline as contextual proposals.
 */
export function buildDirectVoiceProposal(
  params: BuildDirectVoiceProposalParams,
): { readonly proposal: AgentProposal; readonly ghostDiff: ProposalGhostDiff; readonly targetInstanceIds: readonly string[] } | null {
  const { built, baseProject, baseRevision, extracted, proposalId, requestEnvelope } = params;
  if (!built.ok || !built.command) {
    return null;
  }

  const previewProject = applyCommandPreviewProjection(baseProject, built.command);
  const edits = flattenEditCommands(built.command);
  const calls: ProposedCallItem[] = edits.map((edit) => ({
    tool: edit.type,
    summary: summarizeEditCommand(edit),
    command: edit,
  }));

  const targetInstanceIds = extractTargetInstanceIdsFromCommand(built.command);
  const explanationText =
    `XR 음성 인식문("${extracted.normalized}")을 기반으로 ${built.summary} 변경안을 고스트 미리보기로 준비했습니다. 수락하기 전까지 설계는 바뀌지 않습니다.`;

  const proposal: AgentProposal = {
    id: proposalId,
    title: built.summary,
    request: requestEnvelope.resolvedPrompt,
    baseRevision,
    baseProject,
    previewProject,
    command: built.command,
    calls,
    explanation: {
      by: "agent",
      is_verdict: false,
      label: PROPOSAL_EXPLANATION_LABEL || XR_VOICE_AGENT_EXPLANATION_LABEL,
      text: explanationText,
    },
  };

  const ghostDiff = computeProposalGhostDiff(proposal);
  return { proposal, ghostDiff, targetInstanceIds };
}

/** Ensure any externally returned `AgentProposal` enforces V1 honesty metadata (`is_verdict: false`). */
export function enforceHonestProposalExplanation(proposal: AgentProposal): AgentProposal {
  const existing = proposal.explanation;
  return {
    ...proposal,
    explanation: {
      by: "agent",
      is_verdict: false,
      label: XR_VOICE_AGENT_EXPLANATION_LABEL,
      text:
        existing?.text && existing.text.trim().length > 0
          ? existing.text
          : `${proposal.title} 변경안입니다. 수락하기 전까지 설계는 바뀌지 않습니다.`,
      ...(existing?.notice ? { notice: existing.notice } : {}),
      ...(existing?.verdict_like_removed !== undefined
        ? { verdict_like_removed: existing.verdict_like_removed }
        : {}),
    },
  };
}
