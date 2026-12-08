import type {
  Command,
  EditCommand,
  Instance,
  Project,
  Publish,
  Quaternion,
  Reason,
  Request,
  RunRequest,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import {
  allocateDeterministicId,
  planDeleteInstances,
  planDuplicateInstances,
} from "../../assembly/ops.ts";
import {
  buildAddInstanceCommand,
  buildAtomicCommand,
  buildMoveInstanceCommand,
  buildPublishMessage,
  buildUndoRedoRequest,
  type PoseProvenanceOptions,
} from "../../gizmo/commands.ts";
import { quatFromAxisAngle } from "../../gizmo/math.ts";
import { createSelectPlanetCommand, isPlanetId } from "../../planetSwitch.ts";
import type { PlanetId } from "../../state.ts";
import { IDENTITY_QUAT, multiplyQuat, normalizeQuat, type Vec3 } from "../../viewport/math.ts";
import {
  XR_VOICE_DECLARED_BY,
  XR_VOICE_DEFAULT_RUN_DURATION_S,
  XR_VOICE_NEEDS_REVIEW_TAG,
  XR_VOICE_RUN_HONESTY_LABEL,
  type XRVoiceCoreBuildResult,
  type XRVoiceExtractedCommand,
} from "./contract.ts";

/**
 * Core Hub Wire Message Builders for Confirmed XR Voice Commands (`XR-04a`, Issue #218).
 *
 * Guarantees (`docs/architecture/client-adapter.md` C1, C2, C4, C7, D1, I1, I6, V1, V5):
 * - Every edit publishes as ONE atomic Core Hub `Publish` message with `origin: "xr"`.
 * - History commands (`undo` / `redo`) emit Core Hub `Request` messages with `origin: "xr"`.
 * - Planet switches emit canonical `{ type: "select_planet", planet }` with zero hardcoded
 *   physical constants (C4, V5).
 * - Preview simulation requests emit `RunRequest` with explicit `"1회 실행. 판정이 아닙니다"`
 *   honesty label; verdict requests never fabricate verdicts (V1).
 * - Never mutates `Project` directly (D1).
 */

export const DEFAULT_XR_VOICE_SOURCE_REF = "Kinetra Studio XR voice push-to-talk (XR-04a)" as const;

export function createXrVoicePoseProvenance(params: {
  readonly transcript: string;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}): PoseProvenanceOptions {
  const ref = params.transcript.trim().length > 0
    ? `${DEFAULT_XR_VOICE_SOURCE_REF}: ${params.transcript.trim()}`
    : DEFAULT_XR_VOICE_SOURCE_REF;
  const source: Source = {
    ref,
    declared_by: params.declaredBy ?? XR_VOICE_DECLARED_BY,
  };
  if (params.declaredAt !== undefined) {
    source.declared_at = params.declaredAt;
  }
  return {
    badge: "declared",
    source,
  };
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function findInstance(project: Project | null | undefined, id: string): Instance | null {
  const list = project?.design?.instances ?? [];
  return list.find((inst) => inst.id === id) ?? null;
}

function failureResult(
  action: XRVoiceExtractedCommand["action"],
  summary: string,
  reasons: readonly Reason[],
): XRVoiceCoreBuildResult {
  return {
    ok: false,
    action,
    summary,
    command: null,
    publish: null,
    request: null,
    runRequest: null,
    runMode: null,
    runLabel: null,
    targetPlanet: null,
    reasons,
  };
}

function axisToUnitVector(axis: unknown): Vec3 {
  if (axis === "x") return { x: 1, y: 0, z: 0 };
  if (axis === "y") return { x: 0, y: 1, z: 0 };
  return { x: 0, y: 0, z: 1 };
}

export interface BuildXrVoiceCoreMessagesParams {
  readonly extracted: XRVoiceExtractedCommand;
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
  readonly commandId: string;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}

/**
 * Translate a confirmed `XRVoiceExtractedCommand` into validated Core Hub `Publish`,
 * `Request` (`undo`/`redo`), or `RunRequest` wire messages with `origin: "xr"`.
 */
export function buildXrVoiceCoreMessages(
  params: BuildXrVoiceCoreMessagesParams,
): XRVoiceCoreBuildResult {
  const { extracted, project, baseRevision, commandId } = params;

  if (!extracted.isExecutable) {
    const reasons: readonly Reason[] =
      extracted.reasons.length > 0
        ? extracted.reasons
        : [
            {
              code: "invalid_command",
              message:
                extracted.reviewPrompt ||
                `${XR_VOICE_NEEDS_REVIEW_TAG} command is not ready for execution`,
            },
          ];
    return failureResult(
      extracted.action,
      `refused ${extracted.action}: requires review or was rejected`,
      reasons,
    );
  }

  const provenance = createXrVoicePoseProvenance({
    transcript: extracted.normalized,
    declaredBy: params.declaredBy,
    declaredAt: params.declaredAt,
  });

  const args = extracted.arguments;

  switch (extracted.action) {
    case "undo":
    case "redo": {
      const request: Request = buildUndoRedoRequest({
        id: commandId,
        action: extracted.action,
        origin: "xr",
      });
      return {
        ok: true,
        action: extracted.action,
        summary: extracted.action === "undo" ? "XR 음성 되돌리기 요청" : "XR 음성 다시 하기 요청",
        command: null,
        publish: null,
        request,
        runRequest: null,
        runMode: null,
        runLabel: null,
        targetPlanet: null,
        reasons: [],
      };
    }

    case "planet_switch": {
      const rawPlanet = typeof args.planet === "string" ? args.planet : "";
      if (!isPlanetId(rawPlanet)) {
        return failureResult("planet_switch", "invalid planet id", [
          { code: "invalid_command", message: `unsupported planet ${rawPlanet}` },
        ]);
      }
      const command: Command = createSelectPlanetCommand(rawPlanet);
      const publish: Publish = buildPublishMessage({
        id: commandId,
        baseRevision,
        command,
        origin: "xr",
      });
      return {
        ok: true,
        action: "planet_switch",
        summary: `행성을 ${rawPlanet}로 전환`,
        command,
        publish,
        request: null,
        runRequest: null,
        runMode: null,
        runLabel: null,
        targetPlanet: rawPlanet,
        reasons: [],
      };
    }

    case "add": {
      const partId = typeof args.part === "string" ? args.part : "";
      if (!partId) {
        return failureResult("add", "missing part id", [
          { code: "invalid_command", message: "missing part id for add command" },
        ]);
      }
      const count = Math.max(1, Math.floor(asFiniteNumber(args.count, 1)));
      const place = asRecord(args.place);
      const baseX = asFiniteNumber(place?.x, 0);
      const baseY = asFiniteNumber(place?.y, 0);
      const baseZ = asFiniteNumber(place?.z, 0);
      const material = typeof args.material === "string" ? args.material : null;

      const taken = new Set<string>((project?.design?.instances ?? []).map((inst) => inst.id));
      const edits: EditCommand[] = [];
      for (let idx = 0; idx < count; idx += 1) {
        const instanceId = allocateDeterministicId(partId, "", taken, "part");
        const position: WorldPosition = {
          x: Math.round((baseX + idx * 0.5) * 1e6) / 1e6,
          y: baseY,
          z: baseZ,
        };
        edits.push(
          buildAddInstanceCommand({
            id: instanceId,
            partId,
            position,
            orientation: IDENTITY_QUAT,
            material,
            provenance,
          }),
        );
      }

      const command = buildAtomicCommand(edits);
      if (!command) {
        return failureResult("add", "no instances generated", [
          { code: "invalid_command", message: "no instances generated for add command" },
        ]);
      }
      const publish = buildPublishMessage({
        id: commandId,
        baseRevision,
        command,
        origin: "xr",
      });
      return {
        ok: true,
        action: "add",
        summary: `${partId} 부품 ${count}개 추가`,
        command,
        publish,
        request: null,
        runRequest: null,
        runMode: null,
        runLabel: null,
        targetPlanet: null,
        reasons: [],
      };
    }

    case "move": {
      if (!project) {
        return failureResult("move", "no active project", [
          { code: "invalid_project", message: "project snapshot is required for move command" },
        ]);
      }
      const instanceId = typeof args.instance === "string" ? args.instance : "";
      const inst = findInstance(project, instanceId);
      if (!inst) {
        return failureResult("move", `unknown instance ${instanceId}`, [
          { code: "unknown_id", message: `no instance '${instanceId}'` },
        ]);
      }
      const pos = inst.pose.position;
      let targetPos: WorldPosition;
      if (args.mode === "absolute") {
        const p = asRecord(args.position);
        targetPos = {
          x: asFiniteNumber(p?.x, pos.x),
          y: asFiniteNumber(p?.y, pos.y),
          z: p?.z !== undefined ? asFiniteNumber(p.z, pos.z) : pos.z,
        };
      } else {
        const d = asRecord(args.delta);
        targetPos = {
          x: pos.x + asFiniteNumber(d?.x, 0),
          y: pos.y + asFiniteNumber(d?.y, 0),
          z: pos.z + asFiniteNumber(d?.z, 0),
        };
      }
      const command: Command = buildMoveInstanceCommand({
        id: inst.id,
        position: targetPos,
        orientation: inst.pose.orientation,
        provenance,
      });
      const publish = buildPublishMessage({
        id: commandId,
        baseRevision,
        command,
        origin: "xr",
      });
      return {
        ok: true,
        action: "move",
        summary: `${inst.id} 이동 (${targetPos.x}, ${targetPos.y}, ${targetPos.z}) m`,
        command,
        publish,
        request: null,
        runRequest: null,
        runMode: null,
        runLabel: null,
        targetPlanet: null,
        reasons: [],
      };
    }

    case "rotate": {
      if (!project) {
        return failureResult("rotate", "no active project", [
          { code: "invalid_project", message: "project snapshot is required for rotate command" },
        ]);
      }
      const instanceId = typeof args.instance === "string" ? args.instance : "";
      const inst = findInstance(project, instanceId);
      if (!inst) {
        return failureResult("rotate", `unknown instance ${instanceId}`, [
          { code: "unknown_id", message: `no instance '${instanceId}'` },
        ]);
      }
      const angleDeg = asFiniteNumber(args.angle_deg, 0);
      const axisVec = axisToUnitVector(args.axis);
      const qDelta: Quaternion = quatFromAxisAngle(axisVec, (angleDeg * Math.PI) / 180);
      const newOri: Quaternion = normalizeQuat(multiplyQuat(qDelta, inst.pose.orientation));

      const command: Command = buildMoveInstanceCommand({
        id: inst.id,
        position: inst.pose.position,
        orientation: newOri,
        provenance,
      });
      const publish = buildPublishMessage({
        id: commandId,
        baseRevision,
        command,
        origin: "xr",
      });
      return {
        ok: true,
        action: "rotate",
        summary: `${inst.id} ${String(args.axis ?? "z")}축 ${angleDeg}° 회전`,
        command,
        publish,
        request: null,
        runRequest: null,
        runMode: null,
        runLabel: null,
        targetPlanet: null,
        reasons: [],
      };
    }

    case "delete": {
      if (!project) {
        return failureResult("delete", "no active project", [
          { code: "invalid_project", message: "project snapshot is required for delete command" },
        ]);
      }
      const instanceId = typeof args.instance === "string" ? args.instance : "";
      const plan = planDeleteInstances({
        project,
        instanceIds: [instanceId],
        explicitJointCleanup: true,
        cleanupBoundAssumptions: true,
        commandId,
        baseRevision,
        origin: "xr",
      });
      if (plan.blockedAssumptionKeys.length > 0) {
        return failureResult("delete", "blocked by non-editable assumptions", [
          {
            code: "forbidden",
            message: `cannot delete '${instanceId}': blocked by non-editable assumptions (${plan.blockedAssumptionKeys.join(", ")})`,
          },
        ]);
      }
      if (!plan.command || !plan.publish) {
        return failureResult("delete", `unknown instance ${instanceId}`, [
          { code: "unknown_id", message: `no instance '${instanceId}'` },
        ]);
      }
      return {
        ok: true,
        action: "delete",
        summary: `${instanceId} 삭제 (결합 ${plan.removedJointIds.length}개 정리)`,
        command: plan.command,
        publish: plan.publish,
        request: null,
        runRequest: null,
        runMode: null,
        runLabel: null,
        targetPlanet: null,
        reasons: [],
      };
    }

    case "duplicate": {
      if (!project) {
        return failureResult("duplicate", "no active project", [
          { code: "invalid_project", message: "project snapshot is required for duplicate command" },
        ]);
      }
      const instanceId = typeof args.instance === "string" ? args.instance : "";
      const inst = findInstance(project, instanceId);
      if (!inst) {
        return failureResult("duplicate", `unknown instance ${instanceId}`, [
          { code: "unknown_id", message: `no instance '${instanceId}'` },
        ]);
      }
      const count = Math.max(1, Math.floor(asFiniteNumber(args.count, 1)));
      const offsetRec = asRecord(args.offset);
      const baseOffset: Vec3 = {
        x: asFiniteNumber(offsetRec?.x, 0.5),
        y: asFiniteNumber(offsetRec?.y, 0),
        z: asFiniteNumber(offsetRec?.z, 0),
      };

      if (count === 1) {
        const plan = planDuplicateInstances({
          project,
          instanceIds: [instanceId],
          offsetM: baseOffset,
          idSuffix: "copy",
          preserveInternalJoints: true,
          preserveActuators: true,
          provenance,
          commandId,
          baseRevision,
          origin: "xr",
        });
        if (!plan.command || !plan.publish) {
          return failureResult("duplicate", "duplicate plan produced no commands", [
            { code: "invalid_command", message: `failed to duplicate '${instanceId}'` },
          ]);
        }
        return {
          ok: true,
          action: "duplicate",
          summary: `${instanceId} 복제 1개`,
          command: plan.command,
          publish: plan.publish,
          request: null,
          runRequest: null,
          runMode: null,
          runLabel: null,
          targetPlanet: null,
          reasons: [],
        };
      }

      const taken = new Set<string>((project.design?.instances ?? []).map((item) => item.id));
      const edits: EditCommand[] = [];
      for (let idx = 1; idx <= count; idx += 1) {
        const newId = allocateDeterministicId(inst.id, "copy", taken, "copy");
        edits.push(
          buildAddInstanceCommand({
            id: newId,
            partId: inst.part,
            position: {
              x: inst.pose.position.x + baseOffset.x * idx,
              y: inst.pose.position.y + baseOffset.y * idx,
              z: inst.pose.position.z + baseOffset.z * idx,
            },
            orientation: inst.pose.orientation,
            material: inst.material ?? null,
            parameters: inst.parameters,
            provenance,
          }),
        );
      }
      const command = buildAtomicCommand(edits);
      if (!command) {
        return failureResult("duplicate", "duplicate produced no commands", [
          { code: "invalid_command", message: `failed to duplicate '${instanceId}'` },
        ]);
      }
      const publish = buildPublishMessage({
        id: commandId,
        baseRevision,
        command,
        origin: "xr",
      });
      return {
        ok: true,
        action: "duplicate",
        summary: `${instanceId} 복제 ${count}개`,
        command,
        publish,
        request: null,
        runRequest: null,
        runMode: null,
        runLabel: null,
        targetPlanet: null,
        reasons: [],
      };
    }

    case "run": {
      const mode = args.mode === "verdict" ? "verdict" : "preview";
      const seed = Math.max(0, Math.floor(asFiniteNumber(args.seed, 0)));
      const planet: PlanetId | null =
        typeof args.planet === "string" && isPlanetId(args.planet) ? args.planet : null;

      if (mode === "verdict") {
        // Verdict requests never fabricate verdicts client-side; forward to agent/core verdict path (V1).
        return {
          ok: true,
          action: "run",
          summary: planet ? `${planet} 판정 요청` : "판정 요청",
          command: null,
          publish: null,
          request: null,
          runRequest: null,
          runMode: "verdict",
          runLabel: null,
          targetPlanet: planet,
          reasons: [],
        };
      }

      const durationS = Math.max(
        0.02,
        asFiniteNumber(args.duration_s, XR_VOICE_DEFAULT_RUN_DURATION_S),
      );
      const runRequest: RunRequest = {
        type: "run",
        id: commandId,
        duration_s: durationS,
        seed,
        speed: 1,
      };
      return {
        ok: true,
        action: "run",
        summary: `미리보기 시뮬 실행 (${durationS}s · ${XR_VOICE_RUN_HONESTY_LABEL})`,
        command: null,
        publish: null,
        request: null,
        runRequest,
        runMode: "preview",
        runLabel: XR_VOICE_RUN_HONESTY_LABEL,
        targetPlanet: planet,
        reasons: [],
      };
    }

    case "agent_prompt": {
      return {
        ok: true,
        action: "agent_prompt",
        summary: `에이전트 요청 전달: "${extracted.normalized}"`,
        command: null,
        publish: null,
        request: null,
        runRequest: null,
        runMode: null,
        runLabel: null,
        targetPlanet: null,
        reasons: [],
      };
    }

    default:
      return failureResult(extracted.action, `unsupported action '${extracted.action}'`, [
        { code: "invalid_command", message: `unsupported voice action '${extracted.action}'` },
      ]);
  }
}

/** Type guard confirming a Core Hub `Publish` or `Request` carries `origin: "xr"`. */
export function isXrVoiceOriginMessage(message: Publish | Request): boolean {
  return message.origin === "xr";
}
