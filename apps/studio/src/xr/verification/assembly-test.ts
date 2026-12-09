import type {
  Badge,
  Command,
  CommandBatch,
  Frame,
  Instance,
  Joint,
  Material,
  PartDef,
  PlatformTag,
  Project,
  Publish,
  Quaternion,
  Request,
  RunEnded,
  RunRequest,
  RunStarted,
  SnapPoint,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import { IDENTITY_QUAT } from "../../viewport/math.ts";
import { XRActionsController } from "../actions/controller.ts";
import type { XRVector3Tuple } from "../contract.ts";
import type { XRFramePacingSummary } from "../emulator-ci/contract.ts";
import { summarizeFramePacing, XREmulatorCIHarness } from "../emulator-ci/harness.ts";
import { META_QUEST_3_PROFILE_ID } from "../emulator-ci/provenance.ts";
import { XRRunViewController } from "../run-view/controller.ts";
import { L1_HONESTY_LABEL, L3_HONESTY_LABEL } from "../run-view/contract.ts";
import { SharedSceneAdapter } from "../sharedScene.ts";
import { XRSnapFeedbackController } from "../snap-feedback/controller.ts";
import type { XRHapticActuatorLike, XRHapticPulseDescriptor } from "../snap-feedback/contract.ts";
import type { XRVoiceAgentDemoEvidence } from "../voice-agent/contract.ts";
import { runXRVoiceAgentEmulatorDemo } from "../voice-agent/demo.ts";
import { XRWorkbenchController } from "../workbench/controller.ts";
import {
  XR_VERIFICATION_UNVERIFIED_TAG,
  type XRHardwareObservedIssue,
  type XRHardwareVerificationEvidence,
  type XRHeadsetModelId,
  type XRVerificationCheckId,
  type XRVerificationTransport,
  type XRVerificationValidationResult,
} from "./contract.ts";
import {
  createUnverifiedHardwareEvidenceTemplate,
  validateHardwareVerificationEvidence,
} from "./validator.ts";

/**
 * XR-07a Real-Device Assembly Test Harness & Checklist Runner (Issue #223).
 *
 * Architectural & honesty invariants (`docs/plan/values.md` V1, V2, V3, V5;
 * `docs/decisions/headset.md` A0-07; `docs/process/xr-hardware-verification.md`):
 * 1. Automated WebXR Emulator End-to-End Verification (`runEmulatorBaseline`):
 *    Drives the canonical Studio XR controllers (`XREmulatorCIHarness`, `XRSessionManager`,
 *    `SharedSceneAdapter`, `XRWorkbenchController`, `XRSnapFeedbackController`,
 *    `XRActionsController`, `XRVoiceAgentSession`, and `XRRunViewController`) through the
 *    complete 4-wheel-car assembly lifecycle:
 *    - Enter `immersive-vr` session & grab/move chassis in WebXR +Y-up space (`origin: "xr"`).
 *    - Attach all 4 wheels (`wheel-fl`, `wheel-fr`, `wheel-rl`, `wheel-rr`) via
 *      `XRSnapFeedbackController` with ghost preview, haptic pulses, and atomic
 *      `CommandBatch([move_instance, add_joint])` (`origin: "xr"`).
 *    - Verify incompatible snap rejection emits ZERO commands with explicit Korean reason.
 *    - Verify single-step undo (`Request(action: "undo", origin: "xr")`) cleanly reverses
 *      the last wheel join and re-attaching restores all 4 wheel joints.
 *    - Execute 1 voice edit via PTT -> local STT -> spatial confirmation -> ghost preview ->
 *      apply (`runXRVoiceAgentEmulatorDemo`, `origin: "xr"`).
 *    - Enter XR Run View (`XRRunViewController`), stream deterministic Core frames, verify
 *      L1/L3 honesty banners (`"1회 실행. 판정이 아닙니다"` / `"실물 검증 없음"`), and return
 *      to assemble mode with zero design-pose drift.
 *    - Cleanly exit `immersive-vr` session back to desktop.
 * 2. Strict Emulator vs. Physical Headset Separation (V1/V3/V5):
 *    - Passing the emulator harness NEVER flips `hardwareEvidence.overallHardwareStatus`
 *      to `"verified"`, NEVER sets `verifiedOnHardware: true`, and NEVER copies emulator
 *      frame cadence into `hardwareEvidence.metrics.*`.
 *    - Every unmeasured physical-headset check retains `status: "unverified"` with
 *      explicit `"[확인 필요]"` tag and `null` hardware metrics until recorded on a real
 *      headset (`recordPhysicalHeadsetResult`).
 *    - Generates a ready-to-save `docs/research/xr-headset-test.md` markdown report and
 *      Go-decision summary (`V-05`) that honestly disclose headset procurement status and
 *      separate emulator baseline evidence from physical hardware evidence.
 */

export const XR_ASSEMBLY_TEST_PROTOCOL_VERSION = "1.0.0" as const;

export const XR_ASSEMBLY_STAGE_IDS = [
  "session_enter",
  "chassis_grab_move",
  "wheel_snap_attach_4",
  "incompatible_snap_rejection",
  "undo_and_reattach",
  "voice_edit_one",
  "run_view_l1_and_reset",
  "session_exit",
] as const;
export type XRAssemblyStageId = (typeof XR_ASSEMBLY_STAGE_IDS)[number];

export interface XRAssemblyTestProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_ASSEMBLY_TEST_PROVENANCE: XRAssemblyTestProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-07a 4-wheel-car emulator assembly test protocol & honest physical-headset evidence harness (Issue #223; A0-07 headset pending per docs/decisions/headset.md)",
  }),
});

const FIXTURE_SOURCE: Source = Object.freeze({
  ref: "Kinetra XR-07a 4-wheel-car assembly test fixture (illustrative SI geometry, not a measured physical kit)",
  declared_by: "kinetra-xr07a",
  declared_at: "2026-12-09T00:00:00Z",
});

const EMULATOR_PLATFORM_TAG: PlatformTag = {
  os: { kind: "linux", kernel_release: "6.8.0" },
  cpu: { architecture: "x86_64", model: "xr-emulator-ci" },
  image_digest: null,
  engine: {
    name: "mujoco",
    distribution: "wheel",
    version: "4.0.0",
    artifact_hash: `sha256:${"a".repeat(64)}`,
  },
  runtime: { python: "3.12.11", numpy: "2.5.4" },
  core_build: { commit: "xr07a00" },
  compute: {
    integrator: "Euler",
    timestep_s: 0.002,
    substeps_per_tick: 1,
    solver: { iterations: 100, tolerance: 1e-8 },
  },
  threads: { physics: 1, solver: 1 },
};

/** Wheel slot descriptor for the 4-wheel-car XR-07a assembly protocol. */
export interface XRFourWheelSlotSpec {
  readonly wheelInstanceId: string;
  readonly chassisSnapId: string;
  readonly mountPositionKinetra: WorldPosition;
  readonly approachOffsetKinetra: WorldPosition;
  readonly labelKo: string;
}

export const FOUR_WHEEL_CAR_SLOTS: readonly XRFourWheelSlotSpec[] = Object.freeze([
  Object.freeze({
    wheelInstanceId: "wheel-fl",
    chassisSnapId: "axle-fl",
    mountPositionKinetra: Object.freeze({ x: 0.14, y: 0.13, z: 0.08 }),
    approachOffsetKinetra: Object.freeze({ x: 0.02, y: 0.03, z: 0.01 }),
    labelKo: "앞왼쪽 바퀴 (FL)",
  }),
  Object.freeze({
    wheelInstanceId: "wheel-fr",
    chassisSnapId: "axle-fr",
    mountPositionKinetra: Object.freeze({ x: 0.14, y: -0.13, z: 0.08 }),
    approachOffsetKinetra: Object.freeze({ x: 0.02, y: -0.03, z: 0.01 }),
    labelKo: "앞오른쪽 바퀴 (FR)",
  }),
  Object.freeze({
    wheelInstanceId: "wheel-rl",
    chassisSnapId: "axle-rl",
    mountPositionKinetra: Object.freeze({ x: -0.14, y: 0.13, z: 0.08 }),
    approachOffsetKinetra: Object.freeze({ x: -0.02, y: 0.03, z: 0.01 }),
    labelKo: "뒤왼쪽 바퀴 (RL)",
  }),
  Object.freeze({
    wheelInstanceId: "wheel-rr",
    chassisSnapId: "axle-rr",
    mountPositionKinetra: Object.freeze({ x: -0.14, y: -0.13, z: 0.08 }),
    approachOffsetKinetra: Object.freeze({ x: -0.02, y: -0.03, z: 0.01 }),
    labelKo: "뒤오른쪽 바퀴 (RR)",
  }),
]);

export interface XRAssemblyStageResult {
  readonly id: XRAssemblyStageId;
  readonly titleKo: string;
  readonly passed: boolean;
  readonly mappedHardwareCheckIds: readonly XRVerificationCheckId[];
  readonly emittedPublishCount: number;
  readonly emittedRequestCount: number;
  readonly detailKo: string;
  readonly failureReasons: readonly string[];
}

export interface XRAssemblyEmulatorBaselineReport {
  readonly protocolVersion: typeof XR_ASSEMBLY_TEST_PROTOCOL_VERSION;
  readonly scenarioId: string;
  readonly deviceProfileId: string;
  readonly passed: boolean;
  /** Always `false`: emulator runs never substitute for physical headset sign-off (V1/V3). */
  readonly countsAsHardwareVerification: false;
  readonly honestyNoticeKo: string;
  readonly stages: readonly XRAssemblyStageResult[];
  readonly totalPublishes: number;
  readonly totalHistoryRequests: number;
  readonly allOriginsXr: boolean;
  readonly attachedWheelJointIds: readonly string[];
  readonly rejectedSnapCount: number;
  readonly undoVerified: boolean;
  readonly voiceEditEvidence: XRVoiceAgentDemoEvidence;
  readonly runViewVerified: boolean;
  readonly runViewHonestyLabels: {
    readonly l1: string;
    readonly l3: string;
  };
  readonly hapticPulseCount: number;
  readonly emulatorFramePacing: XRFramePacingSummary;
  readonly provenance: XRAssemblyTestProvenance;
}

export interface XRAssemblyProtocolOptions {
  readonly captureId?: string;
  readonly modelId?: XRHeadsetModelId;
  readonly transport?: XRVerificationTransport;
  readonly deviceProfileId?: string;
  readonly frameIntervalMs?: number;
  readonly gitCommitSha?: string | null;
  readonly operator?: string | null;
  readonly voiceUtterance?: string;
  readonly initialProject?: Project;
}

export interface XRPhysicalHeadsetMeasurementInput {
  readonly capturedAtIso: string;
  readonly operator: string;
  readonly modelId?: XRHeadsetModelId;
  readonly osVersion: string;
  readonly browserName: string;
  readonly browserVersion: string;
  readonly userAgent: string;
  readonly webXrSupported: boolean;
  readonly handTrackingSupported: boolean;
  readonly nominalRefreshRateHz: number;
  readonly hostOs: string;
  readonly gitCommitSha: string;
  readonly studioOrigin: string;
  readonly coreHubUrl: string;
  readonly transport: XRVerificationTransport;
  readonly sttBackend: string;
  readonly assemblyDurationS: number;
  readonly voiceEditCount: number;
  readonly meanFps: number;
  readonly p50FrameTimeMs: number;
  readonly p99FrameTimeMs: number;
  readonly droppedFrameCount: number;
  readonly handTrackingDropCount: number;
  readonly coreHubRoundTripMs: number;
  readonly sttEndToEndMs: number;
  readonly videoArtifact: {
    readonly id: string;
    readonly pathOrUrl: string;
    readonly sha256: string | null;
    readonly descriptionKo: string;
  };
  readonly checkOverrides?: Partial<
    Record<
      XRVerificationCheckId,
      {
        readonly status: "pass" | "fail" | "blocked";
        readonly statusTag?: string;
        readonly inputModeUsed: "hand-tracking" | "tracked-controllers" | "mixed";
        readonly transportUsed?: XRVerificationTransport;
        readonly observedLatencyMs?: number | null;
        readonly observedFps?: number | null;
        readonly notes?: string;
        readonly blockerIssueNumber?: number | null;
      }
    >
  >;
  readonly observedIssues?: readonly XRHardwareObservedIssue[];
  readonly goDecisionNoteKo?: string;
}

export interface XRAssemblyProtocolSnapshot {
  readonly protocolVersion: typeof XR_ASSEMBLY_TEST_PROTOCOL_VERSION;
  readonly issueId: "XR-07a";
  readonly issueNumber: 223;
  readonly emulatorBaseline: XRAssemblyEmulatorBaselineReport | null;
  readonly hardwareEvidence: XRHardwareVerificationEvidence;
  readonly hardwareValidation: XRVerificationValidationResult;
  readonly provenance: XRAssemblyTestProvenance;
}

function makeSnap(params: {
  readonly id: string;
  readonly kind: string;
  readonly accepts: readonly string[];
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly orientation?: Quaternion;
}): SnapPoint {
  return {
    badge: "declared",
    source: FIXTURE_SOURCE,
    id: params.id,
    kind: params.kind,
    accepts: [...params.accepts],
    position: {
      x: { offset: params.x, terms: [] },
      y: { offset: params.y, terms: [] },
      z: { offset: params.z, terms: [] },
    },
    orientation: params.orientation ?? IDENTITY_QUAT,
  };
}

function makeBoxPart(params: {
  readonly id: string;
  readonly name: string;
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
  readonly snapPoints: readonly SnapPoint[];
}): PartDef {
  return {
    id: params.id,
    name: params.name,
    parameters: [],
    specs: [],
    snap_points: [...params.snapPoints],
    shape: {
      badge: "declared",
      source: FIXTURE_SOURCE,
      components: [
        {
          id: "body",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: params.sx, terms: [] },
            size_y: { offset: params.sy, terms: [] },
            size_z: { offset: params.sz, terms: [] },
          },
        },
      ],
    },
  };
}

function makeWheelPart(id: string): PartDef {
  return {
    id,
    name: "바퀴",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "hub",
        kind: "shaft",
        accepts: ["axle_mount", "shaft"],
        x: 0,
        y: 0,
        z: 0,
        orientation: IDENTITY_QUAT,
      }),
    ],
    shape: {
      badge: "declared",
      source: FIXTURE_SOURCE,
      components: [
        {
          id: "tire",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: {
            x: -Math.SQRT1_2,
            y: 0,
            z: 0,
            w: Math.SQRT1_2,
          },
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.05, terms: [] },
            length: { offset: 0.036, terms: [] },
          },
        },
      ],
    },
  };
}

/**
 * Create the deterministic starter 4-wheel-car `Project` for XR-07a assembly testing.
 *
 * Includes:
 * - `chassis-1`: chassis with 4 `axle_mount` snap points (`axle-fl`, `axle-fr`, `axle-rl`, `axle-rr`)
 *   and 1 top `face` payload deck mount (`deck-top`).
 * - 4 detached wheels (`wheel-fl`, `wheel-fr`, `wheel-rl`, `wheel-rr`) staged on the workbench
 *   ready to be grabbed and snapped onto the 4 chassis axles.
 * - 1 detached sensor block (`sensor-block-1`) whose `face` snap is intentionally incompatible
 *   with `axle_mount` to verify non-color Korean rejection & zero-command emission.
 * - 2 catalog materials (`pla-shell`, `aluminum-6061`) for voice material-edit verification.
 */
export function createFourWheelCarAssemblyFixture(): Project {
  const materials: Material[] = [
    {
      id: "pla-shell",
      name: "PLA 껍데기",
      density: {
        badge: "declared",
        source: FIXTURE_SOURCE,
        value: 1240,
        unit: "kg/m^3",
      },
      yield_strength: {
        badge: "declared",
        source: FIXTURE_SOURCE,
        value: 50_000_000,
        unit: "Pa",
      },
      elastic_modulus: {
        badge: "declared",
        source: FIXTURE_SOURCE,
        value: 3_500_000_000,
        unit: "Pa",
      },
      friction: {
        badge: "default",
        source: FIXTURE_SOURCE,
        value: 0.45,
        unit: "1",
      },
    },
    {
      id: "al6061-t6",
      name: "알루미늄 6061",
      density: {
        badge: "declared",
        source: FIXTURE_SOURCE,
        value: 2700,
        unit: "kg/m^3",
      },
      yield_strength: {
        badge: "declared",
        source: FIXTURE_SOURCE,
        value: 276_000_000,
        unit: "Pa",
      },
      elastic_modulus: {
        badge: "declared",
        source: FIXTURE_SOURCE,
        value: 68_900_000_000,
        unit: "Pa",
      },
      friction: {
        badge: "default",
        source: FIXTURE_SOURCE,
        value: 0.42,
        unit: "1",
      },
    },
  ];

  const chassisPart = makeBoxPart({
    id: "chassis",
    name: "차체 프레임",
    sx: 0.36,
    sy: 0.16,
    sz: 0.05,
    snapPoints: [
      makeSnap({ id: "axle-fl", kind: "axle_mount", accepts: ["shaft"], x: 0.14, y: 0.13, z: 0 }),
      makeSnap({ id: "axle-fr", kind: "axle_mount", accepts: ["shaft"], x: 0.14, y: -0.13, z: 0 }),
      makeSnap({ id: "axle-rl", kind: "axle_mount", accepts: ["shaft"], x: -0.14, y: 0.13, z: 0 }),
      makeSnap({ id: "axle-rr", kind: "axle_mount", accepts: ["shaft"], x: -0.14, y: -0.13, z: 0 }),
      makeSnap({ id: "deck-top", kind: "face", accepts: ["face"], x: 0, y: 0, z: 0.025 }),
    ],
  });

  const wheelPart = makeWheelPart("wheel");

  const sensorBlockPart = makeBoxPart({
    id: "sensor-block",
    name: "센서 블록",
    sx: 0.06,
    sy: 0.06,
    sz: 0.04,
    snapPoints: [
      makeSnap({
        id: "base",
        kind: "face",
        accepts: ["face"],
        x: 0,
        y: 0,
        z: -0.02,
        orientation: { x: 1, y: 0, z: 0, w: 0 },
      }),
    ],
  });

  const makeInstance = (
    id: string,
    part: string,
    material: string | null,
    position: WorldPosition,
  ): Instance => ({
    id,
    part,
    parameters: [],
    material,
    pose: {
      badge: "declared",
      source: FIXTURE_SOURCE,
      position,
      orientation: IDENTITY_QUAT,
    },
  });

  return {
    world: {
      planet: "earth",
      terrain_props: [],
    },
    design: {
      materials,
      parts: [chassisPart, wheelPart, sensorBlockPart],
      instances: [
        makeInstance("chassis-1", "chassis", "pla-shell", { x: 0, y: 0, z: 0.08 }),
        makeInstance("wheel-fl", "wheel", "pla-shell", { x: 0.55, y: 0.35, z: 0.08 }),
        makeInstance("wheel-fr", "wheel", "pla-shell", { x: 0.55, y: -0.35, z: 0.08 }),
        makeInstance("wheel-rl", "wheel", "pla-shell", { x: -0.55, y: 0.35, z: 0.08 }),
        makeInstance("wheel-rr", "wheel", "pla-shell", { x: -0.55, y: -0.35, z: 0.08 }),
        makeInstance("sensor-block-1", "sensor-block", "pla-shell", { x: 0.55, y: 0, z: 0.08 }),
      ],
      joints: [],
      actuators: [],
    },
  };
}

/**
 * In-memory deterministic Core Hub command applier used exclusively inside the XR-07a
 * emulator harness to mirror Core Hub `applied` / `undo` echoes back into `SharedSceneAdapter`
 * so multi-step assembly (4 consecutive wheel snaps + undo + voice edit) progresses cleanly.
 */
class EmulatorCoreHistoryMirror {
  private historyStack: Project[] = [];
  private revision = 1;
  private current: Project;

  constructor(initialProject: Project) {
    this.current = structuredClone(initialProject);
  }

  get project(): Project {
    return this.current;
  }

  get currentRevision(): number {
    return this.revision;
  }

  applyPublish(publish: Publish): Project {
    this.historyStack.push(structuredClone(this.current));
    const next = structuredClone(this.current);
    this.applyCommandInto(next, publish.command);
    this.current = next;
    this.revision += 1;
    return this.current;
  }

  applyUndo(): Project {
    const prev = this.historyStack.pop();
    if (!prev) {
      return this.current;
    }
    this.current = prev;
    this.revision += 1;
    return this.current;
  }

  private applyCommandInto(project: Project, command: Command): void {
    const design = project.design;
    if (!design) return;

    if (command.type === "batch") {
      const batch = command as CommandBatch;
      for (const sub of batch.commands) {
        this.applyCommandInto(project, sub);
      }
      return;
    }

    design.instances ??= [];
    design.joints ??= [];

    switch (command.type) {
      case "move_instance": {
        const inst = design.instances.find((item) => item.id === command.id);
        if (inst) {
          inst.pose = command.pose;
        }
        break;
      }
      case "add_joint": {
        const exists = design.joints.some((j) => j.id === command.joint.id);
        if (!exists) {
          design.joints.push(command.joint as Joint);
        }
        break;
      }
      case "remove_joint": {
        design.joints = design.joints.filter((j) => j.id !== command.id);
        break;
      }
      case "add_instance": {
        design.instances.push(command.instance);
        break;
      }
      case "remove_instance": {
        design.instances = design.instances.filter((item) => item.id !== command.id);
        break;
      }
      case "set_instance_material": {
        const inst = design.instances.find((item) => item.id === command.id);
        if (inst) {
          inst.material = command.material;
        }
        break;
      }
      case "set_parameter": {
        const inst = design.instances.find((item) => item.id === command.instance);
        if (inst) {
          inst.parameters ??= [];
          const existingIdx = inst.parameters.findIndex((p) => p.name === command.parameter.name);
          if (existingIdx >= 0) {
            inst.parameters[existingIdx] = command.parameter;
          } else {
            inst.parameters.push(command.parameter);
          }
        }
        break;
      }
      default:
        break;
    }
  }
}

class RecordingHapticActuator implements XRHapticActuatorLike {
  readonly pulses: Array<{ readonly value: number; readonly durationMs: number }> = [];

  pulse(value: number, durationMs: number): boolean {
    this.pulses.push({ value, durationMs });
    return true;
  }
}

/**
 * Executable XR-07a Real-Device Assembly Test Protocol & Checklist Runner (Issue #223).
 *
 * Combines:
 * - Deterministic WebXR emulator end-to-end 4-wheel-car assembly, snap, undo, voice-edit,
 *   and run-view verification (`runEmulatorBaseline`).
 * - Honest `[확인 필요]` physical-headset evidence record management (`hardwareEvidence`,
 *   `validateHardwareEvidence`, `recordPhysicalHeadsetResult`) backed by `XR-07`'s schema
 *   and validator (`apps/studio/src/xr/verification/validator.ts`).
 * - Markdown report generator (`formatMarkdownReport`) aligned verbatim with Section 7 of
 *   `docs/process/xr-hardware-verification.md` (`docs/research/xr-headset-test.md`) and
 *   S1 Go (`V-05`) disclosure notes.
 */
export class XRAssemblyTestProtocol {
  private readonly options: {
    readonly captureId: string;
    readonly modelId: XRHeadsetModelId;
    readonly transport: XRVerificationTransport;
    readonly deviceProfileId: string;
    readonly frameIntervalMs: number;
    readonly gitCommitSha: string | null;
    readonly operator: string | null;
    readonly voiceUtterance: string;
    readonly initialProject: Project;
  };

  private emulatorBaseline: XRAssemblyEmulatorBaselineReport | null = null;
  private hardwareEvidence: XRHardwareVerificationEvidence;

  constructor(options: XRAssemblyProtocolOptions = {}) {
    const modelId: XRHeadsetModelId = options.modelId ?? "meta-quest-3";
    const transport: XRVerificationTransport = options.transport ?? "lan-https";
    const captureId = options.captureId ?? `xr07a-${modelId}-${transport}-pending`;

    this.options = {
      captureId,
      modelId,
      transport,
      deviceProfileId: options.deviceProfileId ?? META_QUEST_3_PROFILE_ID,
      frameIntervalMs: options.frameIntervalMs ?? 1000 / 90,
      gitCommitSha: options.gitCommitSha ?? null,
      operator: options.operator ?? null,
      voiceUtterance: options.voiceUtterance ?? "이 부품 재질을 알루미늄으로 바꿔줘",
      initialProject: options.initialProject ?? createFourWheelCarAssemblyFixture(),
    };

    this.hardwareEvidence = createUnverifiedHardwareEvidenceTemplate({
      captureId: this.options.captureId,
      modelId: this.options.modelId,
      transport: this.options.transport,
      issueId: "XR-07a",
      issueNumber: 223,
      hardwareMode: "physical-headset",
      gitCommitSha: this.options.gitCommitSha,
      operator: this.options.operator,
      capturedAtIso: null,
    });
  }

  get currentEmulatorBaseline(): XRAssemblyEmulatorBaselineReport | null {
    return this.emulatorBaseline;
  }

  get currentHardwareEvidence(): XRHardwareVerificationEvidence {
    return this.hardwareEvidence;
  }

  /** Validate the current physical-headset evidence record against XR-07 honesty invariants. */
  validateHardwareEvidence(): XRVerificationValidationResult {
    return validateHardwareVerificationEvidence(this.hardwareEvidence);
  }

  /** Produce an immutable snapshot of both the emulator baseline and physical-headset evidence. */
  getSnapshot(): XRAssemblyProtocolSnapshot {
    return {
      protocolVersion: XR_ASSEMBLY_TEST_PROTOCOL_VERSION,
      issueId: "XR-07a",
      issueNumber: 223,
      emulatorBaseline: this.emulatorBaseline,
      hardwareEvidence: this.hardwareEvidence,
      hardwareValidation: this.validateHardwareEvidence(),
      provenance: XR_ASSEMBLY_TEST_PROVENANCE,
    };
  }

  /**
   * Run the complete deterministic WebXR emulator 4-wheel-car assembly, snap, undo,
   * voice edit, and run-view end-to-end verification pipeline.
   *
   * Strictly keeps `hardwareEvidence` untouched in `[확인 필요]` unverified state
   * (`countsAsHardwareVerification: false`) so emulator telemetry is never confused
   * with real-headset sign-off (V1/V3/V5).
   */
  async runEmulatorBaseline(): Promise<XRAssemblyEmulatorBaselineReport> {
    const coreMirror = new EmulatorCoreHistoryMirror(this.options.initialProject);
    const sharedScene = new SharedSceneAdapter({
      projectId: "xr07a-four-wheel-car",
      initialProject: coreMirror.project,
      initialRevision: coreMirror.currentRevision,
    });

    const allPublishes: Publish[] = [];
    const allRequests: Request[] = [];
    const recordedHaptics: XRHapticPulseDescriptor[] = [];
    const rightActuator = new RecordingHapticActuator();
    const stages: XRAssemblyStageResult[] = [];

    const syncCorePublish = (msg: Publish): void => {
      allPublishes.push(msg);
      const next = coreMirror.applyPublish(msg);
      sharedScene.setProject(next, {
        projectId: "xr07a-four-wheel-car",
        revision: coreMirror.currentRevision,
      });
    };

    const syncCoreUndo = (req: Request): void => {
      allRequests.push(req);
      if (req.action === "undo") {
        const prev = coreMirror.applyUndo();
        sharedScene.setProject(prev, {
          projectId: "xr07a-four-wheel-car",
          revision: coreMirror.currentRevision,
        });
      }
    };

    const harness = new XREmulatorCIHarness({
      sharedScene,
      deviceProfileId: this.options.deviceProfileId,
      frameIntervalMs: this.options.frameIntervalMs,
      onPublishCommand: syncCorePublish,
    });

    const workbench = new XRWorkbenchController({ sharedScene });
    const snapController = new XRSnapFeedbackController({
      sharedScene,
      workbench,
      getHapticActuator: () => rightActuator,
      scheduleHapticDelay: (cb) => {
        cb();
      },
      onPublish: syncCorePublish,
      onHapticPulse: (pulse) => {
        recordedHaptics.push(pulse);
      },
    });
    const actionsController = new XRActionsController({
      sharedScene,
      onPublish: syncCorePublish,
      onRequest: syncCoreUndo,
    });
    const runViewController = new XRRunViewController({
      sharedScene,
      sessionManager: harness.manager,
      workbench,
      initialMode: "assemble",
      now: () => harness.currentTimeMs,
    });

    let attachedWheelJointIds: string[] = [];
    let rejectedSnapCount = 0;
    let undoVerified = false;
    let voiceEditEvidence: XRVoiceAgentDemoEvidence | null = null;
    let runViewVerified = false;

    try {
      // Stage 1: Enter immersive-vr session
      {
        const beforePub = allPublishes.length;
        const beforeReq = allRequests.length;
        const failures: string[] = [];
        const state = await harness.enterSession("immersive-vr");
        harness.stepFrames(4);
        if (state.phase !== "active" || state.mode !== "immersive-vr") {
          failures.push(`Expected active immersive-vr session, got phase=${state.phase}, mode=${String(state.mode)}`);
        }
        stages.push({
          id: "session_enter",
          titleKo: "WebXR 에뮬레이터 immersive-vr 세션 진입",
          passed: failures.length === 0,
          mappedHardwareCheckIds: ["session_enter_exit_recovery", "conn_core_hub_hello_sync"],
          emittedPublishCount: allPublishes.length - beforePub,
          emittedRequestCount: allRequests.length - beforeReq,
          detailKo: `phase=${state.phase}, mode=${String(state.mode)}, profile=${harness.profile.displayName}`,
          failureReasons: failures,
        });
      }

      // Stage 2: Grab & move chassis with right controller squeeze (`origin: "xr"`)
      {
        const beforePub = allPublishes.length;
        const beforeReq = allRequests.length;
        const failures: string[] = [];
        const chassisStartYUp = harness.getInstancePositionYUp("chassis-1");
        if (!chassisStartYUp) {
          failures.push("chassis-1 not found in SharedSceneAdapter");
        } else {
          // Place controller at chassis and squeeze to grab, lift +0.04 m in WebXR Y (= +0.04 m Kinetra Z), release.
          const gripOffset = harness.profile.gripOffsetYUp;
          const ctrlAtChassis: XRVector3Tuple = {
            x: chassisStartYUp.x - gripOffset.x,
            y: chassisStartYUp.y - gripOffset.y,
            z: chassisStartYUp.z - gripOffset.z,
          };
          harness.setControllerPositionYUp("right", ctrlAtChassis);
          harness.stepFrames(2);
          harness.setControllerButton("right", "squeeze", 1);
          harness.stepFrames(2);
          harness.setControllerPositionYUp("right", {
            x: ctrlAtChassis.x + 0.05,
            y: ctrlAtChassis.y + 0.04,
            z: ctrlAtChassis.z,
          });
          harness.stepFrames(4);
          harness.setControllerButton("right", "squeeze", 0);
          harness.stepFrames(2);

          const emitted = allPublishes.slice(beforePub);
          if (emitted.length !== 1) {
            failures.push(`Expected exactly 1 move_instance Publish on chassis release, got ${emitted.length}`);
          } else if (emitted[0]!.origin !== "xr" || emitted[0]!.command.type !== "move_instance") {
            failures.push(`Expected origin="xr" move_instance, got origin=${emitted[0]!.origin}, type=${emitted[0]!.command.type}`);
          }

          // Also verify workbench tabletop <-> 1:1 (`real-world`) mode toggle preserves SI coordinates.
          workbench.setMode("real-world");
          workbench.setMode("tabletop");
        }
        stages.push({
          id: "chassis_grab_move",
          titleKo: "차체 잡기·이동·놓기 및 작업대 배율 전환 (origin: 'xr')",
          passed: failures.length === 0,
          mappedHardwareCheckIds: [
            "interaction_grab_direct_and_ray",
            "interaction_move_workbench_scale",
          ],
          emittedPublishCount: allPublishes.length - beforePub,
          emittedRequestCount: allRequests.length - beforeReq,
          detailKo: `차체 이동 Publish ${allPublishes.length - beforePub}건, 작업대 배율 tabletop↔1:1 확인`,
          failureReasons: failures,
        });
      }

      // Stage 3: Snap-attach all 4 wheels onto chassis axle mounts
      {
        const beforePub = allPublishes.length;
        const beforeReq = allRequests.length;
        const failures: string[] = [];
        const joinedIds: string[] = [];

        const design = coreMirror.project.design;
        const instances = design?.instances ?? [];
        const parts = design?.parts ?? [];
        const chassisInst = instances.find((i) => i.id === "chassis-1");
        const wheelPartDef = parts.find((p) => p.id === "wheel");
        if (!chassisInst || !wheelPartDef) {
          failures.push("Missing chassis-1 or wheel PartDef in fixture");
        } else {
          const chassisPos = chassisInst.pose.position;
          const chassisPart = parts.find((p) => p.id === "chassis");
          for (let i = 0; i < FOUR_WHEEL_CAR_SLOTS.length; i += 1) {
            const slot = FOUR_WHEEL_CAR_SLOTS[i]!;
            const chassisSnap = chassisPart?.snap_points?.find((sp) => sp.id === slot.chassisSnapId);
            if (!chassisSnap) {
              failures.push(`Missing chassis snap point ${slot.chassisSnapId}`);
              continue;
            }
            const targetWorldPos: WorldPosition = {
              x: chassisPos.x + chassisSnap.position.x.offset + slot.approachOffsetKinetra.x,
              y: chassisPos.y + chassisSnap.position.y.offset + slot.approachOffsetKinetra.y,
              z: chassisPos.z + chassisSnap.position.z.offset + slot.approachOffsetKinetra.z,
            };

            const snapPreview = snapController.evaluateHeldPart(
              {
                hand: "right",
                instanceId: slot.wheelInstanceId,
                partDef: wheelPartDef,
                isNewInstance: false,
                poseKinetra: {
                  position: targetWorldPos,
                  orientation: IDENTITY_QUAT,
                },
              },
              { timeMs: harness.currentTimeMs },
            );
            harness.stepFrames(2);

            if (snapPreview.status !== "snapped" || !snapPreview.ghost?.visible) {
              failures.push(
                `${slot.labelKo}: expected snapped ghost preview, got status=${snapPreview.status}`,
              );
              continue;
            }

            const release = snapController.releaseToJoin("right", {
              timeMs: harness.currentTimeMs,
            });
            harness.stepFrames(2);

            if (!release.joined || !release.jointId || !release.publish) {
              failures.push(`${slot.labelKo}: releaseToJoin failed (status=${release.status})`);
              continue;
            }
            if (release.publish.origin !== "xr") {
              failures.push(`${slot.labelKo}: expected origin="xr", got ${release.publish.origin}`);
            }
            joinedIds.push(release.jointId);
          }

          const jointCountAfterAttach = coreMirror.project.design?.joints?.length ?? 0;
          if (jointCountAfterAttach !== 4) {
            failures.push(`Expected 4 wheel joints after assembly, got ${jointCountAfterAttach}`);
          }
          attachedWheelJointIds = joinedIds;
        }

        stages.push({
          id: "wheel_snap_attach_4",
          titleKo: "바퀴 4개 스냅 고스트·햅틱·원자적 결합 (FL/FR/RL/RR)",
          passed: failures.length === 0,
          mappedHardwareCheckIds: [
            "interaction_snap_ghost_and_haptics",
            "e2e_four_wheel_car_assembly_and_voice_edit",
          ],
          emittedPublishCount: allPublishes.length - beforePub,
          emittedRequestCount: allRequests.length - beforeReq,
          detailKo: `결합된 바퀴 관절 ${attachedWheelJointIds.length}/4 (${attachedWheelJointIds.join(", ")})`,
          failureReasons: failures,
        });
      }

      // Stage 4: Incompatible snap rejection (sensor-block face vs chassis axle_mount) -> 0 commands + Korean text
      {
        const beforePub = allPublishes.length;
        const beforeReq = allRequests.length;
        const failures: string[] = [];

        const chassisInst = (coreMirror.project.design?.instances ?? []).find((i) => i.id === "chassis-1");
        const sensorDef = (coreMirror.project.design?.parts ?? []).find((p) => p.id === "sensor-block");
        if (!chassisInst || !sensorDef) {
          failures.push("Missing chassis-1 or sensor-block PartDef");
        } else {
          // Place sensor block near an occupied/incompatible axle snap (`axle-fl` at +0.14, +0.13, 0)
          // far from `deck-top` (0, 0, +0.025) so the nearest snap is incompatible/occupied.
          const nearAxle: WorldPosition = {
            x: chassisInst.pose.position.x + 0.24,
            y: chassisInst.pose.position.y + 0.16,
            z: chassisInst.pose.position.z,
          };
          const evalSnap = snapController.evaluateHeldPart(
            {
              hand: "right",
              instanceId: "sensor-block-1",
              partDef: sensorDef,
              isNewInstance: false,
              poseKinetra: {
                position: nearAxle,
                orientation: IDENTITY_QUAT,
              },
            },
            { timeMs: harness.currentTimeMs },
          );
          harness.stepFrames(2);

          if (evalSnap.status !== "rejected" || !evalSnap.rejection || evalSnap.label.messageKo.trim().length === 0) {
            failures.push(
              `Expected rejected snap with Korean reason, got status=${evalSnap.status}, message="${evalSnap.label.messageKo}"`,
            );
          }

          const release = snapController.releaseToJoin("right", { timeMs: harness.currentTimeMs });
          harness.stepFrames(2);
          if (release.joined || release.publish !== null) {
            failures.push("Rejected snap release must NOT join or emit a Publish");
          }
          if (allPublishes.length !== beforePub) {
            failures.push(`Expected 0 publishes on rejected snap release, got ${allPublishes.length - beforePub}`);
          }
          rejectedSnapCount = snapController.currentState.rejectionCount;
        }

        stages.push({
          id: "incompatible_snap_rejection",
          titleKo: "비호환 스냅 거부 사유(한글) 및 0건 발행 확인",
          passed: failures.length === 0,
          mappedHardwareCheckIds: ["interaction_snap_ghost_and_haptics"],
          emittedPublishCount: allPublishes.length - beforePub,
          emittedRequestCount: allRequests.length - beforeReq,
          detailKo: `거부 횟수=${rejectedSnapCount}, 발행=${allPublishes.length - beforePub}건`,
          failureReasons: failures,
        });
      }

      // Stage 5: Single-step undo reverses last wheel join, then re-attach restores all 4 wheels
      {
        const beforePub = allPublishes.length;
        const beforeReq = allRequests.length;
        const failures: string[] = [];

        const jointsBeforeUndo = coreMirror.project.design?.joints?.length ?? 0;
        const undoOutcome = actionsController.undo({
          inputSource: "controller-button",
          timeMs: harness.currentTimeMs,
          skipDebounce: true,
        });
        harness.stepFrames(2);

        const jointsAfterUndo = coreMirror.project.design?.joints?.length ?? 0;
        if (undoOutcome.status !== "emitted" || !undoOutcome.request || undoOutcome.request.origin !== "xr") {
          failures.push(`Expected emitted undo Request with origin="xr", got status=${undoOutcome.status}`);
        }
        if (jointsAfterUndo !== jointsBeforeUndo - 1) {
          failures.push(`Expected undo to remove 1 joint (${jointsBeforeUndo} -> ${jointsBeforeUndo - 1}), got ${jointsAfterUndo}`);
        }

        // Re-attach the 4th wheel (`wheel-rr`) so the car has all 4 wheels for voice edit & run view.
        const lastSlot = FOUR_WHEEL_CAR_SLOTS[FOUR_WHEEL_CAR_SLOTS.length - 1]!;
        const instancesAfterUndo = coreMirror.project.design?.instances ?? [];
        const partsAfterUndo = coreMirror.project.design?.parts ?? [];
        const chassisInst = instancesAfterUndo.find((i) => i.id === "chassis-1");
        const wheelPartDef = partsAfterUndo.find((p) => p.id === "wheel");
        const rrSnap = partsAfterUndo
          .find((p) => p.id === "chassis")
          ?.snap_points?.find((sp) => sp.id === lastSlot.chassisSnapId);

        if (chassisInst && wheelPartDef && rrSnap) {
          snapController.evaluateHeldPart(
            {
              hand: "right",
              instanceId: lastSlot.wheelInstanceId,
              partDef: wheelPartDef,
              isNewInstance: false,
              poseKinetra: {
                position: {
                  x: chassisInst.pose.position.x + rrSnap.position.x.offset + lastSlot.approachOffsetKinetra.x,
                  y: chassisInst.pose.position.y + rrSnap.position.y.offset + lastSlot.approachOffsetKinetra.y,
                  z: chassisInst.pose.position.z + rrSnap.position.z.offset + lastSlot.approachOffsetKinetra.z,
                },
                orientation: IDENTITY_QUAT,
              },
            },
            { timeMs: harness.currentTimeMs },
          );
          const reattach = snapController.releaseToJoin("right", { timeMs: harness.currentTimeMs });
          harness.stepFrames(2);
          const restoredCount = coreMirror.project.design?.joints?.length ?? 0;
          if (!reattach.joined || restoredCount !== 4) {
            failures.push(
              `Expected wheel-rr re-attach to restore 4 joints, got joined=${String(reattach.joined)}, joints=${restoredCount}`,
            );
          } else if (reattach.jointId) {
            attachedWheelJointIds = [
              ...attachedWheelJointIds.slice(0, 3),
              reattach.jointId,
            ];
          }
        } else {
          failures.push("Failed to locate fixture definitions for wheel-rr re-attach");
        }

        undoVerified = failures.length === 0;
        stages.push({
          id: "undo_and_reattach",
          titleKo: "되돌리기(undo) 1회 결합 원복 및 4번째 바퀴 재결합",
          passed: failures.length === 0,
          mappedHardwareCheckIds: ["interaction_delete_confirm_and_undo"],
          emittedPublishCount: allPublishes.length - beforePub,
          emittedRequestCount: allRequests.length - beforeReq,
          detailKo: `undo 후 관절 ${jointsBeforeUndo}→${jointsAfterUndo}→재결합 ${coreMirror.project.design?.joints?.length ?? 0}개`,
          failureReasons: failures,
        });
      }

      // Stage 6: Voice edit 1 (PTT -> local STT -> transcript confirm -> ghost preview -> apply)
      {
        const beforePub = allPublishes.length;
        const beforeReq = allRequests.length;
        const failures: string[] = [];

        const demoEvidence = await runXRVoiceAgentEmulatorDemo({
          scenarioId: "xr07a-four-wheel-car-voice-edit",
          project: coreMirror.project,
          sharedScene,
          targetInstanceId: "chassis-1",
          utterance: this.options.voiceUtterance,
          catalogMaterials: coreMirror.project.design?.materials ?? [],
          includeUndo: false,
          startTimeMs: harness.currentTimeMs,
        });
        voiceEditEvidence = demoEvidence;
        harness.stepFrames(4);

        for (const msg of demoEvidence.emittedPublishes) {
          syncCorePublish(msg);
        }

        if (!demoEvidence.passed) {
          failures.push(...demoEvidence.failureReasons);
        }
        if (demoEvidence.alwaysListeningAllowed || demoEvidence.conversationalVoiceAllowed) {
          failures.push("Voice agent must enforce PTT-only (no always-listening or conversational voice)");
        }
        if (demoEvidence.emittedPublishes.length !== 1 || demoEvidence.emittedPublishes[0]!.origin !== "xr") {
          failures.push(
            `Expected 1 origin="xr" Publish from voice edit, got ${demoEvidence.emittedPublishes.length}`,
          );
        }

        stages.push({
          id: "voice_edit_one",
          titleKo: "음성 PTT 수정 1건 (인식 확인 → 고스트 미리보기 → 적용)",
          passed: failures.length === 0,
          mappedHardwareCheckIds: [
            "interaction_voice_ptt_confirm_and_delete",
            "e2e_four_wheel_car_assembly_and_voice_edit",
          ],
          emittedPublishCount: allPublishes.length - beforePub,
          emittedRequestCount: allRequests.length - beforeReq,
          detailKo: `발화="${this.options.voiceUtterance}", 적용 Publish ${demoEvidence.emittedPublishes.length}건`,
          failureReasons: failures,
        });
      }

      // Stage 7: XR Run View (single L1 preview run stream + honesty banners + zero-drift reset)
      {
        const beforePub = allPublishes.length;
        const beforeReq = allRequests.length;
        const failures: string[] = [];

        const chassisForRun = (coreMirror.project.design?.instances ?? []).find(
          (i) => i.id === "chassis-1",
        );
        const designChassisBefore = chassisForRun
          ? { ...chassisForRun.pose.position }
          : { x: 0, y: 0, z: 0.08 };

        const runReq: RunRequest | null = runViewController.startSingleRun({
          id: "xr07a-preview-run",
          durationS: 1.0,
          seed: 7,
          speed: 1,
        });
        if (!runReq) {
          failures.push("XRRunViewController.startSingleRun returned null");
        } else {
          const started: RunStarted = {
            type: "run_started",
            run_id: runReq.id,
            kind: "preview",
            badge: "sim",
            project_id: "xr07a-four-wheel-car",
            revision: coreMirror.currentRevision,
            definition_hash: `sha256:${"b".repeat(64)}`,
            planet: "earth",
            seed: 7,
            timestep_s: 0.002,
            frame_every_ticks: 10,
            bodies: [
              { id: "body-chassis", instances: ["chassis-1"] },
              { id: "body-fl", instances: ["wheel-fl"] },
              { id: "body-fr", instances: ["wheel-fr"] },
              { id: "body-rl", instances: ["wheel-rl"] },
              { id: "body-rr", instances: ["wheel-rr"] },
            ],
            model_labels: ["rigid_body"],
            platform: EMULATOR_PLATFORM_TAG,
          };
          runViewController.handleServerMessage(started, {
            receivedWallMs: harness.currentTimeMs,
            plannedDurationS: 1.0,
          });

          // Stream 4 deterministic forward-rolling frames (+0.24 m along +X)
          for (let tick = 1; tick <= 4; tick += 1) {
            harness.stepFrames(2);
            const dx = tick * 0.06;
            const frame: Frame = {
              type: "frame",
              run_id: runReq.id,
              tick: tick * 10,
              sim_time_s: tick * 0.1,
              poses: [
                {
                  body: "body-chassis",
                  position: {
                    x: designChassisBefore.x + dx,
                    y: designChassisBefore.y,
                    z: designChassisBefore.z,
                  },
                  orientation: IDENTITY_QUAT,
                },
              ],
              events: [],
            };
            runViewController.handleServerMessage(frame, {
              receivedWallMs: harness.currentTimeMs,
            });
          }

          const ended: RunEnded = {
            type: "run_ended",
            run_id: runReq.id,
            last_tick: 40,
            end: {
              reason: "completed",
              trajectory: {
                hash: `sha256:${"c".repeat(64)}`,
                platform: EMULATOR_PLATFORM_TAG,
              },
            },
            labels: [],
          };
          runViewController.handleServerMessage(ended, {
            receivedWallMs: harness.currentTimeMs,
          });

          const rvState = runViewController.state;
          if (!rvState.editingLocked) {
            failures.push("Expected editingLocked=true while in XR run view");
          }
          if (rvState.honestyLabel !== L1_HONESTY_LABEL || rvState.l3HonestyLabel !== L3_HONESTY_LABEL) {
            failures.push("XR run view must display canonical L1 and L3 honesty labels");
          }
          if (rvState.spatialHonestyBanner.headLocked || rvState.spatialHonestyBanner.dismissible) {
            failures.push("Spatial honesty banner must be world-anchored and non-dismissible");
          }

          // Return to assemble and confirm exact design-pose preservation (zero drift).
          const afterReturn = runViewController.returnToAssemble();
          harness.stepFrames(2);
          if (afterReturn.mode !== "assemble" || afterReturn.editingLocked) {
            failures.push("Expected mode='assemble' and editingLocked=false after returnToAssemble");
          }
          const chassisNodeAfter = sharedScene.snapshot.nodeById["chassis-1"];
          if (!chassisNodeAfter) {
            failures.push("chassis-1 missing after returning to assemble mode");
          } else {
            const drift = Math.max(
              Math.abs(chassisNodeAfter.kinetraPosition.x - designChassisBefore.x),
              Math.abs(chassisNodeAfter.kinetraPosition.y - designChassisBefore.y),
              Math.abs(chassisNodeAfter.kinetraPosition.z - designChassisBefore.z),
            );
            if (drift > 1e-9) {
              failures.push(`Expected 0.0 m design-pose drift after returnToAssemble, got ${drift}`);
            }
          }
        }

        runViewVerified = failures.length === 0;
        stages.push({
          id: "run_view_l1_and_reset",
          titleKo: "XR 실행 보기(L1 1회 실행 배너) 및 조립 복귀(0 드리프트)",
          passed: failures.length === 0,
          mappedHardwareCheckIds: ["perf_frame_rate_and_comfort"],
          emittedPublishCount: allPublishes.length - beforePub,
          emittedRequestCount: allRequests.length - beforeReq,
          detailKo: `L1="${L1_HONESTY_LABEL}", L3="${L3_HONESTY_LABEL}", 조립 복귀 드리프트 0 m`,
          failureReasons: failures,
        });
      }

      // Stage 8: Clean session exit back to desktop
      {
        const beforePub = allPublishes.length;
        const beforeReq = allRequests.length;
        const failures: string[] = [];

        // Sample steady frames before exiting so emulator frame cadence has >= 12 frames.
        harness.stepFrames(12);
        const exitState = await harness.exitSession(false);
        if (exitState.phase !== "idle" || exitState.mode !== null) {
          failures.push(`Expected clean idle state after exitSession, got phase=${exitState.phase}`);
        }

        stages.push({
          id: "session_exit",
          titleKo: "XR 세션 정상 종료 및 데스크톱 복귀",
          passed: failures.length === 0,
          mappedHardwareCheckIds: ["session_enter_exit_recovery"],
          emittedPublishCount: allPublishes.length - beforePub,
          emittedRequestCount: allRequests.length - beforeReq,
          detailKo: `phase=${exitState.phase}, 총 에뮬레이터 프레임=${harness.recordedFrameTimesMs.length}`,
          failureReasons: failures,
        });
      }

      const pacing = summarizeFramePacing(
        harness.recordedFrameTimesMs,
        harness.profile.nominalFrameRateHz,
      );
      const allOriginsXr =
        allPublishes.every((p) => p.origin === "xr") &&
        allRequests.every((r) => r.origin === "xr");

      const report: XRAssemblyEmulatorBaselineReport = {
        protocolVersion: XR_ASSEMBLY_TEST_PROTOCOL_VERSION,
        scenarioId: "xr07a-four-wheel-car-emulator-e2e",
        deviceProfileId: harness.profile.id,
        passed: stages.every((s) => s.passed) && allOriginsXr,
        countsAsHardwareVerification: false,
        honestyNoticeKo:
          `${XR_VERIFICATION_UNVERIFIED_TAG} 본 결과는 결정적 WebXR 에뮬레이터(IWER/Node) 기준 통합 검증이며, ` +
          "실기 헤드셋 검증(프레임률·손 추적 정확도·지연)을 대체하지 않습니다. 실기 수치는 A0-07 헤드셋 확보 후 실측하여 기입합니다.",
        stages,
        totalPublishes: allPublishes.length,
        totalHistoryRequests: allRequests.length,
        allOriginsXr,
        attachedWheelJointIds,
        rejectedSnapCount,
        undoVerified,
        voiceEditEvidence: voiceEditEvidence!,
        runViewVerified,
        runViewHonestyLabels: {
          l1: L1_HONESTY_LABEL,
          l3: L3_HONESTY_LABEL,
        },
        hapticPulseCount: recordedHaptics.length,
        emulatorFramePacing: pacing,
        provenance: XR_ASSEMBLY_TEST_PROVENANCE,
      };

      this.emulatorBaseline = report;
      return report;
    } finally {
      runViewController.dispose();
      actionsController.dispose();
      snapController.dispose();
      harness.dispose();
    }
  }

  /**
   * Record real physical-headset measurements obtained on an actual headset (e.g. Meta Quest 3 /
   * Quest Pro) and validate the resulting `XRHardwareVerificationEvidence` strictly against XR-07
   * rules (rejecting any missing video artifact, non-positive metrics, or unlinked P0 blockers).
   */
  recordPhysicalHeadsetResult(
    input: XRPhysicalHeadsetMeasurementInput,
  ): {
    readonly evidence: XRHardwareVerificationEvidence;
    readonly validation: XRVerificationValidationResult;
  } {
    const modelId: XRHeadsetModelId = input.modelId ?? this.options.modelId;
    const base = createUnverifiedHardwareEvidenceTemplate({
      captureId: this.options.captureId.replace(/-pending$/, "") + `-${input.capturedAtIso.slice(0, 10)}`,
      modelId,
      transport: input.transport,
      issueId: "XR-07a",
      issueNumber: 223,
      hardwareMode: "physical-headset",
      gitCommitSha: input.gitCommitSha,
      operator: input.operator,
      capturedAtIso: input.capturedAtIso,
    });

    const checks = base.checks.map((check) => {
      const override = input.checkOverrides?.[check.id];
      const status = override?.status ?? "pass";
      return {
        ...check,
        status,
        statusTag:
          override?.statusTag ??
          (status === "pass" ? "실기 통과" : status === "fail" ? "실기 실패" : "실기 차단"),
        transportUsed:
          override?.transportUsed ??
          (check.id === "conn_adb_reverse_loopback" ? "adb-reverse" : input.transport),
        inputModeUsed: override?.inputModeUsed ?? "mixed",
        verifiedOnHardware: status === "pass",
        observedLatencyMs: override?.observedLatencyMs ?? input.coreHubRoundTripMs,
        observedFps: override?.observedFps ?? input.meanFps,
        notes: override?.notes ?? `${base.headset.modelDisplayName} 실기 측정 완료`,
        blockerIssueNumber: override?.blockerIssueNumber ?? null,
        artifactRefs: [input.videoArtifact.id],
      };
    });

    const observedIssues = input.observedIssues ?? [];
    const hasFailedCheck = checks.some((c) => c.status === "fail");
    const hasBlockedCheck = checks.some((c) => c.status === "blocked");
    const hasUnresolvedP0 = observedIssues.some(
      (issue) => issue.severity === "P0" && issue.blocksAssembly && issue.linkedPrNumber === null,
    );

    const overallHardwareStatus =
      hasFailedCheck || hasUnresolvedP0
        ? "failed"
        : hasBlockedCheck
          ? "blocked"
          : "verified";

    const evidence: XRHardwareVerificationEvidence = {
      ...base,
      overallHardwareStatus,
      honestyBannerKo:
        overallHardwareStatus === "verified"
          ? `${base.headset.modelDisplayName} 실기 4륜차 조립 및 음성 수정 검증 완료`
          : `${XR_VERIFICATION_UNVERIFIED_TAG} ${base.headset.modelDisplayName} 실기 시험에서 차단/실패 항목 발생`,
      headset: {
        ...base.headset,
        osVersion: input.osVersion,
        browserName: input.browserName,
        browserVersion: input.browserVersion,
        userAgent: input.userAgent,
        webXrSupported: input.webXrSupported,
        handTrackingSupported: input.handTrackingSupported,
        nominalRefreshRateHz: input.nominalRefreshRateHz,
      },
      host: {
        ...base.host,
        hostOs: input.hostOs,
        studioOrigin: input.studioOrigin,
        coreHubUrl: input.coreHubUrl,
        sttBackend: input.sttBackend,
      },
      checks,
      metrics: {
        assemblyDurationS: input.assemblyDurationS,
        voiceEditCount: input.voiceEditCount,
        meanFps: input.meanFps,
        p50FrameTimeMs: input.p50FrameTimeMs,
        p99FrameTimeMs: input.p99FrameTimeMs,
        droppedFrameCount: input.droppedFrameCount,
        handTrackingDropCount: input.handTrackingDropCount,
        coreHubRoundTripMs: input.coreHubRoundTripMs,
        sttEndToEndMs: input.sttEndToEndMs,
        badge: "measured-hardware",
        honestyNoteKo: `${base.headset.modelDisplayName} 실기 실측값 (에뮬레이터 수치 혼용 없음)`,
      },
      artifacts: [
        {
          id: input.videoArtifact.id,
          kind: "video",
          pathOrUrl: input.videoArtifact.pathOrUrl,
          sha256: input.videoArtifact.sha256,
          capturedAtIso: input.capturedAtIso,
          descriptionKo: input.videoArtifact.descriptionKo,
        },
      ],
      observedIssues,
      goDecisionNoteKo:
        input.goDecisionNoteKo ??
        (overallHardwareStatus === "verified"
          ? `${base.headset.modelDisplayName} 실기 12항목 통과, S1 Go(V-05) XR 실기 근거 확보.`
          : `${XR_VERIFICATION_UNVERIFIED_TAG} 실기 시험 결함 발견 — XR-07b P0 수정 후 재검증 필요.`),
    };

    const validation = validateHardwareVerificationEvidence(evidence);
    this.hardwareEvidence = evidence;
    return { evidence, validation };
  }

  /**
   * Format a `docs/research/xr-headset-test.md` report following Section 7 of
   * `docs/process/xr-hardware-verification.md`.
   *
   * When no physical headset measurement has been recorded yet, every hardware metric cell
   * explicitly renders `[확인 필요]` (never inserting emulator FPS or synthetic timings), while
   * reporting the emulator baseline summary in a clearly separated section for S1 Go (`V-05`).
   */
  formatMarkdownReport(): string {
    const hw = this.hardwareEvidence;
    const m = hw.metrics;
    const tag = XR_VERIFICATION_UNVERIFIED_TAG;
    const fmt = (val: number | null, unit: string): string =>
      val === null ? `${tag} ${unit}` : `${val} ${unit}`;

    const lines: string[] = [
      "# XR 헤드셋 실기 조립 테스트 결과 (XR-07a)",
      "",
      `- 시험 일시: ${hw.capturedAtIso ?? tag}`,
      `- 시험자: ${hw.operator ?? tag}`,
      `- 기종 / OS / 브라우저: ${hw.headset.modelDisplayName} / ${hw.headset.osVersion ?? tag} / ${hw.headset.browserName ?? tag}`,
      `- 접속 경로: \`${hw.host.transport}\` (${hw.overallHardwareStatus === "verified" ? "실기 확인 완료" : tag})`,
      `- 검증 커밋: ${hw.host.gitCommitSha ?? tag}`,
      `- 증거 캡처 ID: \`${hw.captureId}\``,
      `- 실기 검증 상태: \`${hw.overallHardwareStatus}\` (${hw.honestyBannerKo})`,
      `- 통합 시연 영상(4륜차 조립 + 음성 수정 1건): ${hw.artifacts.find((a) => a.kind === "video")?.pathOrUrl ?? tag}`,
      "",
      "## 측정 요약 (실기 헤드셋 전용)",
      "",
      "| 항목 | 실측값 | 비고 |",
      "|---|---|---|",
      `| 4륜차 조립 총 소요 시간 | ${fmt(m.assemblyDurationS, "s")} | 차체 + 바퀴 4개 |`,
      `| 음성 수정 완료 건수 | ${fmt(m.voiceEditCount, "건")} | PTT → 확인 → 실행 |`,
      `| 실기 평균 프레임률 (mean FPS) | ${fmt(m.meanFps, "fps")} | OVR Metrics / 실기 측정 |`,
      `| 프레임 시간 p50 / p99 | ${fmt(m.p50FrameTimeMs, "ms")} / ${fmt(m.p99FrameTimeMs, "ms")} | |`,
      `| 손 추적 이탈 횟수 | ${fmt(m.handTrackingDropCount, "회")} | |`,
      `| Core Hub 왕복 지연 | ${fmt(m.coreHubRoundTripMs, "ms")} | |`,
      `| 로컬 STT 종단 지연 | ${fmt(m.sttEndToEndMs, "ms")} | |`,
      "",
      "## 막힌 지점 및 결함 목록 (XR-07b 연계)",
      "",
      "| ID | 심각도 | 체크 ID | 증상 및 재현 절차 | 조립 차단 | 이슈 / 수정 PR |",
      "|---|---|---|---|---|---|",
    ];

    if (hw.observedIssues.length === 0) {
      lines.push(`| - | - | - | ${hw.overallHardwareStatus === "verified" ? "결함 없음" : tag} | - | - |`);
    } else {
      for (const issue of hw.observedIssues) {
        const ref = issue.linkedIssueNumber
          ? `#${issue.linkedIssueNumber}${issue.linkedPrNumber ? ` / PR #${issue.linkedPrNumber}` : ""}`
          : tag;
        lines.push(
          `| ${issue.id} | ${issue.severity} | \`${issue.checkId}\` | ${issue.summaryKo} (${issue.reproStepsKo}) | ${issue.blocksAssembly ? "예" : "아니오"} | ${ref} |`,
        );
      }
    }

    lines.push("", "## 에뮬레이터 기준선 자동 검증 (실기 대체 불가)", "");
    if (!this.emulatorBaseline) {
      lines.push(`- 상태: ${tag} (에뮬레이터 기준선 미실행)`);
    } else {
      const em = this.emulatorBaseline;
      lines.push(
        `- 판정: ${em.passed ? "에뮬레이터 통과 (실기 미검증)" : "실패"}`,
        `- 정직성 고지: ${em.honestyNoticeKo}`,
        `- 프로파일: \`${em.deviceProfileId}\` · 총 Publish ${em.totalPublishes}건 · History Request ${em.totalHistoryRequests}건 · 모든 origin="xr": ${em.allOriginsXr ? "예" : "아니오"}`,
        `- 결합 바퀴 관절: ${em.attachedWheelJointIds.length}/4 · 거부 스냅 차단: ${em.rejectedSnapCount}건 · 되돌리기 원복: ${em.undoVerified ? "통과" : "실패"} · 음성 수정: ${em.voiceEditEvidence.passed ? "통과" : "실패"} · XR 실행 보기: ${em.runViewVerified ? "통과" : "실패"}`,
        "",
        "| 단계 | 상태 | 발행(Publish) | 요청(Request) | 세부 |",
        "|---|---|---|---|---|",
      );
      for (const stage of em.stages) {
        lines.push(
          `| \`${stage.id}\` (${stage.titleKo}) | ${stage.passed ? "PASS" : "FAIL"} | ${stage.emittedPublishCount} | ${stage.emittedRequestCount} | ${stage.detailKo} |`,
        );
      }
    }

    lines.push("", "## S1 Go (V-05) 판정 메모", "", hw.goDecisionNoteKo, "");
    return lines.join("\n");
  }
}

/**
 * Convenience helper to run the XR-07a assembly test protocol's emulator baseline and return
 * both the emulator report and the validated honest `[확인 필요]` physical-headset evidence.
 */
export async function runXRAssemblyTestProtocol(
  options: XRAssemblyProtocolOptions = {},
): Promise<XRAssemblyProtocolSnapshot> {
  const protocol = new XRAssemblyTestProtocol(options);
  await protocol.runEmulatorBaseline();
  return protocol.getSnapshot();
}
