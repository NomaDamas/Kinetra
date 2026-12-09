import type {
  Badge,
  MassProperties,
  Project,
  Source,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import {
  buildRigidBodyViewModel,
  convertMassFromKg,
  formatCoordMeters,
  formatDensityKgPerM3,
  formatRigidNumber,
  type MassDisplayUnit,
} from "../../inspector/contract.ts";
import { PLANET_LABELS, type PlanetId } from "../../state.ts";
import {
  auditVerdictCardText,
  buildVerdictCardViewModel,
  FORBIDDEN_NON_INFEASIBLE_PHRASES,
  FORBIDDEN_PREVIEW_VERDICT_TERMS,
  VERDICT_CARD_COPY,
  type VerdictCardInput,
  type VerdictCardViewModel,
  type VerdictOfflineNotice,
} from "../../verdict/card.ts";
import {
  add3,
  normalizeQuat,
  rotateVec3ByQuat,
  scale3,
  sub3,
  length3,
} from "../../viewport/math.ts";
import type { XRPoseTransform, XRVector3Tuple } from "../contract.ts";
import { isFinitePose } from "../grab/math.ts";
import {
  kinetraPointToStageYUp,
  quatFromYawYUp,
  viewerHorizontalForwardYUp,
} from "../workbench/math.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import {
  FORBIDDEN_XR_INSPECTOR_PHRASES,
  PART_ROLE_LABELS_KO,
  SC11_XR_INSPECTOR_METRICS,
  XR_INSPECTOR_COPY,
  type XRAssemblyMassSummaryInput,
  type XRAssemblyMassViewModel,
  type XREvidenceStripViewModel,
  type XRInspectorAnchorMode,
  type XRInspectorSpatialMetrics,
  type XRInspectorSpatialPlacement,
  type XRInspectorSummaryInput,
  type XRInspectorSummaryViewModel,
  type XRSelectedPartSummaryViewModel,
} from "./contract.ts";

/**
 * Pure view-model builder, spatial placement math, and honesty auditor for the XR Inspector
 * Summary & Evidence Badge (`XR-03b`, Issue #215).
 *
 * Architectural guarantees:
 * - Zero client-side physics fabrication (`client-adapter.md` D4): selected part properties come
 *   strictly from `buildRigidBodyViewModel` backed by server `MassProperties`; assembly totals
 *   come strictly from server `assemblyMass` or exact summation of authoritative server
 *   `MassProperties` entries (never estimating mass from shape primitives locally).
 * - Identical verdict phrasing to desktop `VerdictCard` (`J-04a` #171): all 4 asymmetric verdict
 *   outcomes, L0/L1 non-verdict phrases, L3 empty-state phrase, and invalidation/running/error
 *   messages are built directly through `buildVerdictCardViewModel` and `VERDICT_CARD_COPY`.
 * - Non-head-locked world-anchored placement (`headLocked: false`, SC-11 §6).
 */

const JOINT_KIND_LABELS_KO: Readonly<Record<string, string>> = Object.freeze({
  fixed: "고정",
  hinge: "힌지",
  slider: "슬라이더",
});

const ACTUATOR_KIND_LABELS_KO: Readonly<Record<string, string>> = Object.freeze({
  motor: "모터",
  thruster: "추력기",
  spring_damper: "스프링·댐퍼",
  separator: "분리 장치",
});

const DEFAULT_ASSEMBLY_MASS_SOURCE: Source = Object.freeze({
  ref: "서버 MassProperties 합산 (조립체 전체 질량 · 무게중심)",
});

function cleanZero(v: number): number {
  return Math.abs(v) < 1e-12 ? 0 : v;
}

/**
 * Resolve display unit for mass (`kg` or `t`).
 * When `preference === "auto"`, switches to `t` at `>= 1000 kg` (matching SC-02 / SC-11 `1.3 t`).
 */
export function resolveMassDisplayUnit(
  valueKg: number,
  preference: MassDisplayUnit | "auto" = "auto",
): MassDisplayUnit {
  if (preference === "kg" || preference === "t") {
    return preference;
  }
  return Math.abs(valueKg) >= 1000 ? "t" : "kg";
}

/**
 * Format a mass in kg according to `preference` (`"kg" | "t" | "auto"`).
 */
export function formatMassSummary(
  valueKg: number,
  preference: MassDisplayUnit | "auto" = "auto",
): { readonly formatted: string; readonly unit: MassDisplayUnit } {
  const unit = resolveMassDisplayUnit(valueKg, preference);
  const converted = convertMassFromKg(valueKg, unit);
  return {
    formatted: formatRigidNumber(converted, unit === "t" ? 3 : 4),
    unit,
  };
}

/**
 * Build an authoritative assembly-level mass & CoM view model from either an explicit server
 * `XRAssemblyMassSummaryInput` or exact aggregation of per-instance server `MassProperties`.
 *
 * Returns `null` when no authoritative server mass data exists (D4: never fabricate mass).
 */
export function buildAssemblyMassViewModel(params: {
  readonly project: Project | null;
  readonly assemblyMass?: XRAssemblyMassSummaryInput | null;
  readonly massPropertiesByInstance?: Readonly<Record<string, MassProperties>> | null;
  readonly massUnitPreference?: MassDisplayUnit | "auto";
}): XRAssemblyMassViewModel | null {
  const { project, assemblyMass, massPropertiesByInstance, massUnitPreference = "auto" } = params;
  const instances = project?.design?.instances ?? [];

  if (assemblyMass && Number.isFinite(assemblyMass.totalMassKg) && assemblyMass.totalMassKg >= 0) {
    const { formatted, unit } = formatMassSummary(assemblyMass.totalMassKg, massUnitPreference);
    const totalCount = assemblyMass.instanceCount ?? instances.length;
    const isPartial = assemblyMass.isPartial ?? false;
    return {
      totalMassKg: assemblyMass.totalMassKg,
      formattedMass: formatted,
      unit,
      badge: assemblyMass.badge ?? "sim",
      source: assemblyMass.source ?? DEFAULT_ASSEMBLY_MASS_SOURCE,
      centerOfMassWorldM: assemblyMass.centerOfMassWorldM ?? null,
      centerOfMassBadge: assemblyMass.centerOfMassBadge ?? "sim",
      centerOfMassSource:
        assemblyMass.centerOfMassSource ?? assemblyMass.source ?? DEFAULT_ASSEMBLY_MASS_SOURCE,
      instanceCount: totalCount,
      coveredInstanceCount: totalCount,
      isPartial,
      inputBadges: assemblyMass.inputBadges ?? [],
    };
  }

  if (!massPropertiesByInstance) {
    return null;
  }

  const keys =
    instances.length > 0
      ? instances.map((inst) => inst.id)
      : Object.keys(massPropertiesByInstance);

  let totalMassKg = 0;
  let weightedX = 0;
  let weightedY = 0;
  let weightedZ = 0;
  let coveredCount = 0;
  let canComputeWorldCom = instances.length > 0;
  const badgeSet = new Set<Badge>();

  for (const id of keys) {
    const mp = massPropertiesByInstance[id];
    if (!mp) continue;
    const m = mp.mass.value;
    if (!Number.isFinite(m) || m < 0) continue;

    totalMassKg += m;
    coveredCount += 1;
    for (const b of mp.derivation.input_badges) {
      badgeSet.add(b);
    }

    const inst = instances.find((item) => item.id === id);
    if (inst && canComputeWorldCom) {
      const localCom = {
        x: mp.center_of_mass.x,
        y: mp.center_of_mass.y,
        z: mp.center_of_mass.z,
      };
      const rotated = rotateVec3ByQuat(localCom, normalizeQuat(inst.pose.orientation));
      const worldCom = add3(inst.pose.position, rotated);
      weightedX += worldCom.x * m;
      weightedY += worldCom.y * m;
      weightedZ += worldCom.z * m;
    } else {
      canComputeWorldCom = false;
    }
  }

  if (coveredCount === 0) {
    return null;
  }

  const centerOfMassWorldM =
    canComputeWorldCom && totalMassKg > 0
      ? {
          x: cleanZero(weightedX / totalMassKg),
          y: cleanZero(weightedY / totalMassKg),
          z: cleanZero(weightedZ / totalMassKg),
        }
      : null;

  const { formatted, unit } = formatMassSummary(totalMassKg, massUnitPreference);
  const instanceCount = instances.length > 0 ? instances.length : coveredCount;

  return {
    totalMassKg,
    formattedMass: formatted,
    unit,
    badge: "sim",
    source: {
      ref: `서버 MassProperties 합산 (${coveredCount}/${instanceCount} 부품)`,
    },
    centerOfMassWorldM,
    centerOfMassBadge: "sim",
    centerOfMassSource: {
      ref: `서버 MassProperties 질량 가중 합산 (${coveredCount}/${instanceCount} 부품, +Z 위 월드 좌표계)`,
    },
    instanceCount,
    coveredInstanceCount: coveredCount,
    isPartial: coveredCount < instanceCount,
    inputBadges: Array.from(badgeSet),
  };
}

/**
 * Build the selected-part summary view model (SC-11 S6) reusing `B-06a` `buildRigidBodyViewModel`.
 */
export function buildSelectedPartSummaryViewModel(params: {
  readonly project: Project | null;
  readonly selectedInstanceId: string | null;
  readonly selectedMassProperties: MassProperties | null;
  readonly massUnitPreference?: MassDisplayUnit | "auto";
}): XRSelectedPartSummaryViewModel | null {
  const { project, selectedInstanceId, selectedMassProperties, massUnitPreference = "auto" } = params;
  if (!project?.design || !selectedInstanceId) {
    return null;
  }

  const design = project.design;
  const instance = design.instances?.find((item) => item.id === selectedInstanceId) ?? null;
  if (!instance) {
    return null;
  }

  const part = design.parts?.find((item) => item.id === instance.part) ?? null;
  if (!part) {
    return null;
  }

  const material =
    instance.material != null
      ? design.materials?.find((item) => item.id === instance.material) ?? null
      : null;

  const roleLabelKo = part.role ? PART_ROLE_LABELS_KO[part.role] : XR_INSPECTOR_COPY.rigidRoleLabel;
  const headerLabel = `${part.name} · ${roleLabelKo}`;

  const attachedJoints = (design.joints ?? []).filter(
    (joint) => joint.a.instance === instance.id || joint.b.instance === instance.id,
  );
  const attachedJointIds = new Set(attachedJoints.map((j) => j.id));

  const attachedActuators = (design.actuators ?? []).filter((act) => {
    if ("joint" in act && typeof act.joint === "string" && attachedJointIds.has(act.joint)) {
      return true;
    }
    if ("instance" in act && typeof act.instance === "string" && act.instance === instance.id) {
      return true;
    }
    if ("a" in act && act.a && typeof act.a === "object" && "instance" in act.a && act.a.instance === instance.id) {
      return true;
    }
    if ("b" in act && act.b && typeof act.b === "object" && "instance" in act.b && act.b.instance === instance.id) {
      return true;
    }
    return false;
  });

  const attachedJointSummaries = attachedJoints.map((joint) => ({
    id: joint.id,
    kindLabel: JOINT_KIND_LABELS_KO[joint.kind] ?? joint.kind,
    peerInstanceId: joint.a.instance === instance.id ? joint.b.instance : joint.a.instance,
  }));

  const attachedActuatorSummaries = attachedActuators.map((act) => ({
    id: act.id,
    kindLabel: ACTUATOR_KIND_LABELS_KO[act.kind] ?? act.kind,
  }));

  const detailSegments = [
    "관성",
    ...(attachedJoints.length > 0 ? [`관절 ${attachedJoints.length}`] : []),
    ...(attachedActuators.length > 0 ? [`액추에이터 ${attachedActuators.length}`] : []),
  ];
  const moreDetailsHeaderLabel = `${XR_INSPECTOR_COPY.moreDetailsPrefix} · ${detailSegments.join(", ")} (${XR_INSPECTOR_COPY.desktopEditHint})`;

  if (!selectedMassProperties) {
    const materialDisplay = material
      ? {
          materialId: material.id,
          materialName: material.name,
          densityFormatted: formatDensityKgPerM3(material.density.value),
          densityUnit: "kg/m³" as const,
          isEffectiveDensity: false,
          badge: material.density.badge,
          source: material.density.source,
        }
      : null;

    return {
      instanceId: instance.id,
      partId: part.id,
      partName: part.name,
      roleLabelKo,
      headerLabel,
      rigid: null,
      massDisplay: null,
      materialDisplay,
      centerOfMassDisplay: null,
      attachedJointCount: attachedJoints.length,
      attachedActuatorCount: attachedActuators.length,
      moreDetailsHeaderLabel,
      attachedJointSummaries,
      attachedActuatorSummaries,
    };
  }

  const rigid = buildRigidBodyViewModel({
    instance,
    part,
    material,
    massProperties: selectedMassProperties,
  });

  const { formatted, unit } = formatMassSummary(rigid.mass.valueKg, massUnitPreference);

  const massDisplay = {
    formattedValue: formatted,
    unit,
    valueKg: rigid.mass.valueKg,
    badge: rigid.mass.badge,
    source: rigid.mass.source,
    originLabel:
      rigid.mass.originKind === "declared"
        ? XR_INSPECTOR_COPY.declaredMassOriginLabel
        : XR_INSPECTOR_COPY.computedMassOriginLabel,
  };

  const materialDisplay = {
    materialId: rigid.density.materialId,
    materialName: rigid.density.isEffectiveDensity
      ? XR_INSPECTOR_COPY.effectiveDensityLabel
      : rigid.density.materialName ?? rigid.density.materialId ?? "재질 미지정",
    densityFormatted: formatDensityKgPerM3(rigid.density.value),
    densityUnit: "kg/m³" as const,
    isEffectiveDensity: rigid.density.isEffectiveDensity,
    badge: rigid.density.badge,
    source: rigid.density.source,
  };

  const centerOfMassDisplay = {
    xText: formatCoordMeters(rigid.centerOfMass.x),
    yText: formatCoordMeters(rigid.centerOfMass.y),
    zText: formatCoordMeters(rigid.centerOfMass.z),
    unit: "m" as const,
    badge: "sim" as const,
    source: rigid.centerOfMass.source,
    frameLabel: rigid.centerOfMass.frameLabel,
  };

  return {
    instanceId: instance.id,
    partId: part.id,
    partName: part.name,
    roleLabelKo,
    headerLabel,
    rigid,
    massDisplay,
    materialDisplay,
    centerOfMassDisplay,
    attachedJointCount: attachedJoints.length,
    attachedActuatorCount: attachedActuators.length,
    moreDetailsHeaderLabel,
    attachedJointSummaries,
    attachedActuatorSummaries,
  };
}

/**
 * Derive the top-level XR evidence strip (`증거 띠`, SC-11 S1 / S9) directly from the desktop
 * `VerdictCardViewModel` so evidence level, strength bars, and Korean honesty phrases are
 * guaranteed to match `design-system.md` §5.1 and `J-04a` character-for-character.
 */
export function buildXREvidenceStripViewModel(
  verdictVm: VerdictCardViewModel,
): XREvidenceStripViewModel {
  const planetLabelKo = verdictVm.planetLabelKo;

  if (verdictVm.phase === "verdict" && verdictVm.statusDescriptor) {
    const desc = verdictVm.statusDescriptor;
    if (desc.status === "OUT_OF_MODEL") {
      return {
        level: "none",
        tone: "none",
        strengthBars: 0,
        codeLabel: "모델 밖",
        nameLabel: "증거 없음",
        phrase: VERDICT_CARD_COPY.outOfModelPhrase,
        narrowPhrase: VERDICT_CARD_COPY.outOfModelPhrase,
        verdictStatus: "OUT_OF_MODEL",
        isWeakEvidence: false,
        isInvalid: false,
        isRunning: false,
        isError: false,
        isStale: verdictVm.isStale,
        basisDescription: "이 모델이 다루지 않는 현상이 포함되어 판정을 산출하지 않았습니다.",
        l3Notice: verdictVm.l3Notice,
        planetLabelKo,
      };
    }

    return {
      level: "L2",
      tone: "l2",
      strengthBars: 3,
      codeLabel: "L2",
      nameLabel: VERDICT_CARD_COPY.l2Name,
      phrase: desc.isWeakEvidence
        ? `${desc.code} · ${VERDICT_CARD_COPY.weakEvidenceTag}`
        : desc.code,
      narrowPhrase: desc.isWeakEvidence
        ? `${desc.code} · ${VERDICT_CARD_COPY.weakEvidenceTag}`
        : desc.code,
      verdictStatus: desc.status,
      isWeakEvidence: desc.isWeakEvidence,
      isInvalid: false,
      isRunning: false,
      isError: false,
      isStale: verdictVm.isStale,
      basisDescription: `탐색 + 몬테카를로 (${desc.evidenceBadgeSublabel}). 증거 색은 성공·실패가 아니라 증거의 강도를 나타냅니다.`,
      l3Notice: verdictVm.l3Notice,
      planetLabelKo,
    };
  }

  if (verdictVm.phase === "l1_preview") {
    return {
      level: "L1",
      tone: "l1",
      strengthBars: 2,
      codeLabel: "L1",
      nameLabel: VERDICT_CARD_COPY.l1Name,
      phrase: VERDICT_CARD_COPY.l1Phrase,
      narrowPhrase: VERDICT_CARD_COPY.l1PhraseNarrow,
      verdictStatus: null,
      isWeakEvidence: false,
      isInvalid: false,
      isRunning: false,
      isError: false,
      isStale: false,
      basisDescription: "명목 모델 1회 실행 결과입니다. 확률과 신뢰구간을 계산한 판정이 아닙니다.",
      l3Notice: verdictVm.l3Notice,
      planetLabelKo,
    };
  }

  if (verdictVm.phase === "invalid") {
    return {
      level: "none",
      tone: "none",
      strengthBars: 0,
      codeLabel: "무효",
      nameLabel: "증거 없음",
      phrase: VERDICT_CARD_COPY.invalidPhrase,
      narrowPhrase: VERDICT_CARD_COPY.invalidPhrase,
      verdictStatus: null,
      isWeakEvidence: false,
      isInvalid: true,
      isRunning: false,
      isError: false,
      isStale: false,
      basisDescription:
        verdictVm.invalidation?.detailKo ??
        "설계·가정·행성이 바뀌어 이전 판정이 무효가 되었습니다. 다시 판정해야 합니다.",
      l3Notice: verdictVm.l3Notice,
      planetLabelKo,
    };
  }

  if (verdictVm.phase === "running") {
    return {
      level: "none",
      tone: "none",
      strengthBars: 0,
      codeLabel: "계산 중",
      nameLabel: "진행 중",
      phrase: VERDICT_CARD_COPY.runningBadge,
      narrowPhrase: VERDICT_CARD_COPY.runningBadge,
      verdictStatus: null,
      isWeakEvidence: false,
      isInvalid: false,
      isRunning: true,
      isError: false,
      isStale: false,
      basisDescription: VERDICT_CARD_COPY.runningNotice,
      l3Notice: verdictVm.l3Notice,
      planetLabelKo,
    };
  }

  if (verdictVm.phase === "error") {
    return {
      level: "none",
      tone: "none",
      strengthBars: 0,
      codeLabel: VERDICT_CARD_COPY.errorBadge,
      nameLabel: "오류",
      phrase: VERDICT_CARD_COPY.errorHeading,
      narrowPhrase: VERDICT_CARD_COPY.errorHeading,
      verdictStatus: null,
      isWeakEvidence: false,
      isInvalid: false,
      isRunning: false,
      isError: true,
      isStale: false,
      basisDescription: VERDICT_CARD_COPY.errorPreservedNotice,
      l3Notice: verdictVm.l3Notice,
      planetLabelKo,
    };
  }

  // Default: L0 assembly stage ("l0_precheck" or "empty") — SC-11 S1 shows L0 조립
  return {
    level: "L0",
    tone: "l0",
    strengthBars: 1,
    codeLabel: "L0",
    nameLabel: VERDICT_CARD_COPY.l0Name,
    phrase: VERDICT_CARD_COPY.l0Phrase,
    narrowPhrase: VERDICT_CARD_COPY.l0Phrase,
    verdictStatus: null,
    isWeakEvidence: false,
    isInvalid: false,
    isRunning: false,
    isError: false,
    isStale: false,
    basisDescription: `해석 계산 단계입니다. ${VERDICT_CARD_COPY.l0NotVerdict}`,
    l3Notice: verdictVm.l3Notice,
    planetLabelKo,
  };
}

/**
 * Build the complete normalized `XRInspectorSummaryViewModel` from project, server mass properties,
 * selection, and verdict state.
 */
export function buildXRInspectorSummaryViewModel(
  input: XRInspectorSummaryInput,
): XRInspectorSummaryViewModel {
  const project = input.project ?? null;
  const engineOnline = input.engineOnline ?? true;
  const lastComputedAt = input.lastComputedAt ?? input.verdict?.offline?.lastComputedAtText ?? null;

  const resolvedPlanet: PlanetId | null =
    input.planet ??
    input.verdict?.planet ??
    (project?.world?.planet as PlanetId | undefined) ??
    null;

  const offlineNotice: VerdictOfflineNotice | null =
    !engineOnline
      ? {
          lastComputedAtText: lastComputedAt ?? "시각 미기록",
        }
      : input.verdict?.offline ?? null;

  const baseVerdictInput: VerdictCardInput = input.verdict
    ? {
        ...input.verdict,
        planet: input.verdict.planet ?? resolvedPlanet ?? undefined,
        offline: offlineNotice,
      }
    : {
        phase: "l0_precheck",
        planet: resolvedPlanet ?? undefined,
        offline: offlineNotice,
      };

  const verdictVm = buildVerdictCardViewModel(baseVerdictInput);
  const evidenceStrip = buildXREvidenceStripViewModel(verdictVm);

  const selectedInstanceId = input.selectedInstanceId ?? null;
  const selectedMassProperties =
    input.selectedMassProperties ??
    (selectedInstanceId && input.massPropertiesByInstance
      ? input.massPropertiesByInstance[selectedInstanceId] ?? null
      : null);

  const selectedPart = buildSelectedPartSummaryViewModel({
    project,
    selectedInstanceId,
    selectedMassProperties,
    massUnitPreference: input.massUnit ?? "auto",
  });

  const assemblyMass = buildAssemblyMassViewModel({
    project,
    assemblyMass: input.assemblyMass,
    massPropertiesByInstance: input.massPropertiesByInstance,
    massUnitPreference: input.massUnit ?? "auto",
  });

  const planet = resolvedPlanet ?? verdictVm.planet;
  const planetLabelKo = planet ? PLANET_LABELS[planet] : null;
  const isStale = !engineOnline || verdictVm.isStale;

  return {
    hasSelection: selectedPart !== null,
    evidenceStrip,
    verdictVm,
    selectedPart,
    assemblyMass,
    engineOnline,
    isStale,
    offlineNotice,
    lastComputedAt,
    planet,
    planetLabelKo,
    primaryButtonCount: 0,
    readOnly: true,
    headLocked: false,
  };
}

/**
 * Compute a world-anchored spatial placement for the XR information panel (`headLocked: false`,
 * SC-11 §6).
 *
 * - `"spatial"` mode: places the panel in front of and to the viewer's right (so it does not
 *   collide with the left wrist palette), facing horizontally toward the viewer.
 * - `"part-anchored"` mode: places the panel beside and slightly above the selected part in
 *   XR stage space (`WorkbenchTransform`-aware), facing horizontally toward the viewer.
 */
export function computeXRInspectorPanelPlacement(params: {
  readonly anchorMode?: XRInspectorAnchorMode;
  readonly viewerPoseYUp: XRPoseTransform;
  readonly selectedPartPositionKinetra?: XRVector3Tuple | null;
  readonly workbenchTransform?: WorkbenchTransform | null;
  readonly metrics?: XRInspectorSpatialMetrics;
}): XRInspectorSpatialPlacement {
  const metrics = params.metrics ?? SC11_XR_INSPECTOR_METRICS;
  const anchorMode: XRInspectorAnchorMode =
    params.anchorMode === "part-anchored" && params.selectedPartPositionKinetra
      ? "part-anchored"
      : "spatial";

  const viewerPos = isFinitePose(params.viewerPoseYUp)
    ? params.viewerPoseYUp.position
    : { x: 0, y: 1.5, z: 0 };
  const viewerOri = isFinitePose(params.viewerPoseYUp)
    ? params.viewerPoseYUp.orientation
    : { x: 0, y: 0, z: 0, w: 1 };

  const forward = viewerHorizontalForwardYUp(viewerOri);
  // Right-handed +Y up: right = forward × (0, 1, 0) = (-forward.z, 0, forward.x)
  const right: XRVector3Tuple = {
    x: cleanZero(-forward.z),
    y: 0,
    z: cleanZero(forward.x),
  };

  let position: XRVector3Tuple;

  if (anchorMode === "part-anchored" && params.selectedPartPositionKinetra) {
    const partStagePos = params.workbenchTransform
      ? kinetraPointToStageYUp(params.selectedPartPositionKinetra, params.workbenchTransform)
      : {
          x: params.selectedPartPositionKinetra.x,
          y: params.selectedPartPositionKinetra.z,
          z: -params.selectedPartPositionKinetra.y,
        };
    position = {
      x: cleanZero(partStagePos.x + right.x * metrics.partAnchorLateralOffsetM),
      y: cleanZero(partStagePos.y + metrics.partAnchorVerticalOffsetM),
      z: cleanZero(partStagePos.z + right.z * metrics.partAnchorLateralOffsetM),
    };
  } else {
    const base = add3(viewerPos, scale3(forward, metrics.spatialStandOffM));
    const shifted = add3(base, scale3(right, metrics.spatialLateralOffsetM));
    position = {
      x: cleanZero(shifted.x),
      y: cleanZero(shifted.y + metrics.spatialVerticalOffsetM),
      z: cleanZero(shifted.z),
    };
  }

  // Orient panel front (+Z normal in panel local frame) toward the viewer horizontally.
  const toViewer = sub3(viewerPos, position);
  const horizLen = length3({ x: toViewer.x, y: 0, z: toViewer.z });
  const yawRad = horizLen > 1e-6 ? Math.atan2(toViewer.x, toViewer.z) : 0;
  const orientation = quatFromYawYUp(yawRad);

  return {
    anchorMode,
    headLocked: false,
    poseStageYUp: { position, orientation },
    widthStageM: metrics.panelWidthStageM,
    heightStageM: metrics.panelHeightStageM,
  };
}

/**
 * Audit rendered text of `XRInspectorSummary` against SC-11 §4, `design-system.md` §9, and `J-04a`
 * honesty constraints. Returns an empty array when clean.
 */
export function auditXRInspectorSummaryText(
  text: string,
  vm: XRInspectorSummaryViewModel,
): readonly string[] {
  const violations: string[] = [];

  for (const phrase of FORBIDDEN_XR_INSPECTOR_PHRASES) {
    if (text.includes(phrase)) {
      violations.push(`Forbidden XR honesty phrase present: "${phrase}"`);
    }
  }

  // L3 "실물 검증 없음" must ALWAYS be present in every state (SC-11 §0 #6 & §4)
  if (!text.includes(VERDICT_CARD_COPY.l3EmptyPhrase)) {
    violations.push(`Missing always-visible L3 phrase: "${VERDICT_CARD_COPY.l3EmptyPhrase}"`);
  }

  // L1 preview must ALWAYS display the not-a-verdict phrase and never verdict codes / p_success
  if (vm.verdictVm.phase === "l1_preview") {
    if (
      !text.includes(VERDICT_CARD_COPY.l1Phrase) &&
      !text.includes(VERDICT_CARD_COPY.l1PhraseNarrow)
    ) {
      violations.push("Missing mandatory L1 not-a-verdict phrase");
    }
    for (const term of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
      if (text.includes(term)) {
        violations.push(`Forbidden verdict term on L1 XR inspector summary: "${term}"`);
      }
    }
  }

  // Delegate verdict-section audit to J-04a canonical auditor when verdict block is displayed
  if (vm.verdictVm.phase === "verdict" && vm.verdictVm.statusDescriptor) {
    const desktopViolations = auditVerdictCardText(text, {
      phase: "verdict",
      status: vm.verdictVm.statusDescriptor.status,
    });
    for (const v of desktopViolations) {
      if (!violations.includes(v)) {
        violations.push(v);
      }
    }
    if (
      vm.verdictVm.statusDescriptor.status === "NOT_FOUND_IN_BUDGET" ||
      vm.verdictVm.statusDescriptor.status === "OUT_OF_MODEL"
    ) {
      for (const phrase of FORBIDDEN_NON_INFEASIBLE_PHRASES) {
        if (text.includes(phrase)) {
          violations.push(`Forbidden non-infeasible phrase on ${vm.verdictVm.statusDescriptor.status}: "${phrase}"`);
        }
      }
    }
  }

  if (vm.verdictVm.phase === "invalid" && !text.includes(VERDICT_CARD_COPY.invalidPhrase)) {
    violations.push(`Invalidated XR inspector must show "${VERDICT_CARD_COPY.invalidPhrase}"`);
  }

  if (vm.verdictVm.phase === "running" && !text.includes(VERDICT_CARD_COPY.runningBadge)) {
    violations.push(`Running XR inspector must show "${VERDICT_CARD_COPY.runningBadge}"`);
  }

  return violations;
}
