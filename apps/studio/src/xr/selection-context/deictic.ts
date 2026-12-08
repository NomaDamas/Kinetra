import type {
  AddMaterialDef,
  Badge,
  Command,
  EditCommand,
  Instance,
  Material,
  ParamDef,
  ParamValue,
  PartDef,
  Project,
  Reason,
  SetInstanceMaterial,
  SetParameter,
  Source,
} from "@kinetra/schemas";
import { buildAtomicCommand } from "../../gizmo/commands.ts";
import {
  computeProposalGhostDiff,
  PROPOSAL_EXPLANATION_LABEL,
  type AgentProposal,
  type ProposedCallItem,
} from "../../proposal/index.ts";
import { normalizeVoiceTranscript } from "../voice/parser.ts";
import {
  DEFAULT_XR_SELECTION_CONTEXT_CONFIG,
  XR_SELECTION_EXPLANATION_LABEL,
  XR_SELECTION_PROPOSAL_DECLARED_BY,
  type XRAgentRequestEnvelope,
  type XRContextualProposalResult,
  type XRDeicticIntentKind,
  type XRDeicticResolution,
  type XRSelectionContextConfig,
  type XRSelectionContextSnapshot,
} from "./contract.ts";

/**
 * Deictic Reference Resolver & Non-Mutating Contextual Proposal Builder (`XR-04b`, Issue #219).
 *
 * Turns XR utterances such as:
 * - "이것을 더 가볍게" / "이거 가볍게 만들어 줘" / "make this lighter"
 * - "이것을 더 튼튼하게" / "이것을 더 무겁게" / "make this heavier"
 * - "이 부품 재질을 탄소섬유로 바꿔 줘" / "change this part to aluminum"
 * into a validated, UNAPPLIED `AgentProposal` + `ProposalGhostDiff` targeting the currently
 * grabbed, pointed, gazed, or selected instance(s).
 *
 * Strict invariants:
 * - Zero hardcoded planet gravity or liquid density literals anywhere.
 * - Material lightening/heavier selection uses ONLY materials actually present in
 *   `project.design.materials` or caller-provided catalog `Material[]` entries (V5 clean provenance;
 *   no fabricated densities).
 * - Never mutates `baseProject` (D1): `previewProject` is a fresh immutable projection.
 * - Never emits Core Hub `Publish` directly: callers explicitly accept & publish with `origin: "xr"`.
 * - Every `ProposalExplanation` carries `is_verdict: false` and `PROPOSAL_EXPLANATION_LABEL` (V1).
 */

const DEICTIC_PHRASE_RE =
  /(?:잡고\s*있는\s*(?:부품|것|거)?|가리킨\s*(?:부품|것|거)?|가리키고\s*있는\s*(?:부품|것|거)?|보고\s*있는\s*(?:부품|것|거)?|선택한\s*(?:부품|것|거)?|선택된\s*(?:부품|것|거)?|현재\s*부품|이\s*부품|이것|이걸|이거|얘|요거|요것)|\b(?:this\s+part|this\s+one|this|that\s+part|that\s+one|selected\s+part|selected|held\s+part|pointed\s+part|current\s+part|it)\b/i;

const LIGHTER_RE =
  /(?:더\s*가볍게|가볍게|경량화|무게(?:를|을)?\s*(?:줄여|줄이|낮춰|낮추|덜어)|가벼운\s*(?:재질|소재|재료)?|질량(?:을|를)?\s*(?:줄여|줄이|낮춰))|\b(?:lighter|lightweight|reduce\s+(?:the\s+)?(?:mass|weight)|decrease\s+(?:the\s+)?(?:mass|weight)|make\s+(?:this|it|selected(?:\s+part)?)\s+lighter)\b/i;

const HEAVIER_RE =
  /(?:더\s*무겁게|무겁게|무게(?:를|을)?\s*(?:늘려|늘리|올려|높여|키워)|무거운\s*(?:재질|소재|재료)?|질량(?:을|를)?\s*(?:늘려|늘리|올려|키워))|\b(?:heavier|increase\s+(?:the\s+)?(?:mass|weight)|make\s+(?:this|it|selected(?:\s+part)?)\s+heavier)\b/i;

const MATERIAL_VERB_RE =
  /(?:재질|소재|재료|로\s*(?:바꿔|변경|교체|해\s*줘)|으로\s*(?:바꿔|변경|교체|해\s*줘))|\b(?:material|switch\s+to|change\s+(?:to|material)|make\s+(?:it|this)\s+(?:out\s+of|from))\b/i;

const FORBIDDEN_PHYSICS_TAMPER_RE = new RegExp(
  [
    "(?:중력\\s*(?:상수|값)?(?:을|를)?\\s*(?:\\d|바꿔|변경|수정|설정|고쳐|올려|낮춰|줄여))",
    "(?:대기\\s*밀도(?:를|을)?\\s*(?:\\d|바꿔|변경|수정|설정))",
    "(?:카탈로그(?:를|을)?\\s*(?:바꿔|변경|수정|고쳐|덮어))",
    "(?:판정(?:을|를)?\\s*(?:통과|성공|실패|강제|조작|바꿔|수정|써))",
    "(?:\\b(?:set|change|modify|override|edit)\\s+(?:the\\s+)?(?:planet\\s+)?(?:gravity|atmosphere\\s*density|material\\s+catalog|verdict|p_success)\\b)",
    "(?:\\b(?:force|fake|write)\\s+(?:a\\s+)?(?:pass|verdict|p_success)\\b)",
  ].join("|"),
  "i",
);

const MATERIAL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  알루미늄: "al6061-t6",
  알미늄: "al6061-t6",
  aluminum: "al6061-t6",
  aluminium: "al6061-t6",
  al6061: "al6061-t6",
  "al6061-t6": "al6061-t6",
  강철: "steel-a36",
  철: "steel-a36",
  스틸: "steel-a36",
  steel: "steel-a36",
  "steel-a36": "steel-a36",
  탄소섬유: "cfrp-8552-as4-pw",
  카본: "cfrp-8552-as4-pw",
  cfrp: "cfrp-8552-as4-pw",
  carbon: "cfrp-8552-as4-pw",
  "carbon fiber": "cfrp-8552-as4-pw",
  "cfrp-8552-as4-pw": "cfrp-8552-as4-pw",
  티타늄: "ti-6al-4v",
  타이타늄: "ti-6al-4v",
  titanium: "ti-6al-4v",
  "ti-6al-4v": "ti-6al-4v",
  델린: "pom-delrin-150",
  아세탈: "pom-delrin-150",
  플라스틱: "pom-delrin-150",
  pom: "pom-delrin-150",
  delrin: "pom-delrin-150",
  "pom-delrin-150": "pom-delrin-150",
});

const MATERIAL_ALIAS_KEYS = Object.keys(MATERIAL_ALIASES).sort((a, b) => b.length - a.length);

const MASS_REDUCIBLE_PARAM_NAMES = [
  "mass",
  "thickness",
  "wall_thickness",
  "width",
  "height",
  "depth",
  "length",
  "radius",
  "outer_radius",
  "size_z",
  "size_y",
  "size_x",
] as const;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function roundTo(value: number, digits = 6): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function findRequestedMaterialId(
  text: string,
  availableMaterials: readonly Material[],
): string | null {
  const lower = text.toLowerCase();
  const sortedIds = availableMaterials.map((m) => m.id).sort((a, b) => b.length - a.length);
  for (const id of sortedIds) {
    if (new RegExp(`(?<![a-z0-9_-])${escapeRegex(id.toLowerCase())}(?![a-z0-9_-])`).test(lower)) {
      return id;
    }
  }
  for (const alias of MATERIAL_ALIAS_KEYS) {
    const isLatin = /[a-z]/i.test(alias);
    const matched = isLatin
      ? new RegExp(`(?<![a-z0-9_-])${escapeRegex(alias)}(?![a-z0-9_-])`).test(lower)
      : lower.includes(alias);
    if (matched) {
      return MATERIAL_ALIASES[alias] ?? null;
    }
  }
  return null;
}

function detectExplicitInstanceIds(text: string, project: Project | null | undefined): readonly string[] {
  const instances = project?.design?.instances ?? [];
  if (instances.length === 0) return [];
  const lower = text.toLowerCase();
  const sorted = [...instances].sort((a, b) => b.id.length - a.id.length);
  const found: string[] = [];
  for (const inst of sorted) {
    if (new RegExp(`(?<![a-z0-9_-])${escapeRegex(inst.id.toLowerCase())}(?![a-z0-9_-])`).test(lower)) {
      found.push(inst.id);
    }
  }
  return found;
}

function classifyDeicticIntent(
  normalizedText: string,
  requestedMaterialId: string | null,
): XRDeicticIntentKind {
  if (LIGHTER_RE.test(normalizedText)) return "make_lighter";
  if (HEAVIER_RE.test(normalizedText)) return "make_heavier";
  if (requestedMaterialId !== null && MATERIAL_VERB_RE.test(normalizedText)) {
    return "set_material";
  }
  if (/(?:삭제|지워|제거)|\b(?:delete|remove)\b/i.test(normalizedText)) return "delete";
  if (/(?:복제|복사)|\b(?:duplicate|clone|copy)\b/i.test(normalizedText)) return "duplicate";
  if (/(?:회전|돌려)|\b(?:rotate|turn)\b/i.test(normalizedText)) return "rotate";
  if (/(?:이동|옮겨)|\b(?:move|shift|translate)\b/i.test(normalizedText)) return "move";
  if (/(?:두께|길이|반지름|크기|무게|질량)|\b(?:thickness|length|radius|width|height|mass)\b/i.test(normalizedText)) {
    return "set_parameter";
  }
  return "freeform_agent_prompt";
}

function parseExplicitPercentageChange(text: string): number | null {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(?:%|퍼센트|percent)/i);
  if (!m || !m[1]) return null;
  const pct = Number.parseFloat(m[1]);
  if (!Number.isFinite(pct) || pct <= 0 || pct >= 95) return null;
  return pct / 100;
}

function parseExplicitTargetMassKg(text: string): number | null {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(kg|킬로그램|킬로|g|그램)(?![a-zA-Z])/i);
  if (!m || !m[1] || !m[2]) return null;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit === "g" || unit === "그램") return roundTo(val * 0.001);
  return roundTo(val);
}

/**
 * Resolve deictic pronouns ("이것", "잡고 있는 부품", "this part") in an XR request against the
 * current `XRSelectionContextSnapshot`.
 */
export function resolveXRDeicticReference(params: {
  readonly text: string;
  readonly snapshot: XRSelectionContextSnapshot;
  readonly project: Project | null | undefined;
  readonly catalogMaterials?: readonly Material[];
}): XRDeicticResolution {
  const normalizedText = normalizeVoiceTranscript(params.text);
  const containsDeictic = DEICTIC_PHRASE_RE.test(normalizedText);
  const availableMaterials: readonly Material[] = [
    ...(params.project?.design?.materials ?? []),
    ...(params.catalogMaterials ?? []),
  ];
  const requestedMaterialId = findRequestedMaterialId(normalizedText, availableMaterials);
  const intent = classifyDeicticIntent(normalizedText, requestedMaterialId);

  const explicitIds = detectExplicitInstanceIds(normalizedText, params.project);
  const selectedIds = params.snapshot.selection.selectedIds;

  let targetInstanceIds: readonly string[];
  let resolutionModality = params.snapshot.activeModality;

  if (explicitIds.length > 0) {
    targetInstanceIds = explicitIds;
    resolutionModality = "explicit";
  } else if (selectedIds.length > 0) {
    targetInstanceIds = selectedIds;
  } else {
    targetInstanceIds = [];
    resolutionModality = "none";
  }

  const primaryInstanceId =
    targetInstanceIds.length > 0
      ? params.snapshot.selection.primaryId && targetInstanceIds.includes(params.snapshot.selection.primaryId)
        ? params.snapshot.selection.primaryId
        : targetInstanceIds[targetInstanceIds.length - 1]!
      : null;

  const missingTarget = targetInstanceIds.length === 0 && (containsDeictic || intent !== "freeform_agent_prompt");
  const reasons: Reason[] = [];
  if (missingTarget) {
    reasons.push({
      code: "unknown_id",
      message: "대상 부품이 선택되지 않았습니다. XR에서 부품을 잡거나 가리킨 뒤 다시 요청해 주세요.",
    });
  }

  let resolvedPrompt = normalizedText;
  if (targetInstanceIds.length > 0) {
    const labelList = targetInstanceIds
      .map((id) => {
        const detail = params.snapshot.agent.xr_selected_parts.find((p) => p.instance_id === id);
        return detail ? `${detail.part_name}(${detail.instance_id})` : id;
      })
      .join(", ");
    resolvedPrompt = `[XR 선택 문맥(${resolutionModality}): ${labelList}] ${normalizedText}`;
  }

  return {
    originalText: params.text,
    normalizedText,
    containsDeictic,
    intent,
    targetInstanceIds,
    primaryInstanceId,
    resolutionModality,
    resolvedPrompt,
    requestedMaterialId,
    missingTarget,
    reasons,
  };
}

/** Merge project materials and optional catalog materials (project entries take precedence by id). */
function buildMaterialPool(
  project: Project,
  catalogMaterials: readonly Material[] | undefined,
): {
  readonly byId: ReadonlyMap<string, Material>;
  readonly projectIds: ReadonlySet<string>;
  readonly ordered: readonly Material[];
} {
  const byId = new Map<string, Material>();
  const projectIds = new Set<string>();
  const ordered: Material[] = [];

  for (const mat of project.design?.materials ?? []) {
    byId.set(mat.id, mat);
    projectIds.add(mat.id);
    ordered.push(mat);
  }
  for (const mat of catalogMaterials ?? []) {
    if (!byId.has(mat.id)) {
      byId.set(mat.id, mat);
      ordered.push(mat);
    }
  }

  return { byId, projectIds, ordered };
}

function pickLighterOrHeavierMaterial(params: {
  readonly currentMaterial: Material | undefined;
  readonly pool: readonly Material[];
  readonly direction: "lighter" | "heavier";
}): Material | null {
  const candidates = params.pool.filter((mat) => Number.isFinite(mat.density.value) && mat.density.value > 0);
  if (candidates.length === 0) return null;

  if (params.direction === "lighter") {
    const currentDensity = params.currentMaterial?.density.value;
    const strictlyLighter =
      currentDensity !== undefined
        ? candidates.filter((mat) => mat.id !== params.currentMaterial?.id && mat.density.value < currentDensity - 1e-6)
        : candidates;
    if (strictlyLighter.length === 0) return null;
    // Pick the next lighter step (highest density below current, or lowest overall if none is near)
    // so steel -> al6061-t6 -> cfrp -> pom progresses predictably while strictly reducing mass.
    const sortedDesc = [...strictlyLighter].sort((a, b) => {
      if (b.density.value !== a.density.value) return b.density.value - a.density.value;
      return a.id.localeCompare(b.id);
    });
    return sortedDesc[0] ?? null;
  }

  const currentDensity = params.currentMaterial?.density.value;
  const strictlyHeavier =
    currentDensity !== undefined
      ? candidates.filter((mat) => mat.id !== params.currentMaterial?.id && mat.density.value > currentDensity + 1e-6)
      : candidates;
  if (strictlyHeavier.length === 0) return null;
  const sortedAsc = [...strictlyHeavier].sort((a, b) => {
    if (a.density.value !== b.density.value) return a.density.value - b.density.value;
    return a.id.localeCompare(b.id);
  });
  return sortedAsc[0] ?? null;
}

function findCurrentParamValue(part: PartDef, inst: Instance, name: string): number | null {
  const override = inst.parameters?.find((p) => p.name === name);
  if (override) return override.value;
  const def = part.parameters?.find((p) => p.name === name);
  if (def) return def.default.value;
  return null;
}

function selectMassEditableParam(part: PartDef): ParamDef | null {
  const params = part.parameters ?? [];
  if (params.length === 0) return null;

  if (part.mass_parameter) {
    const massDef = params.find((p) => p.name === part.mass_parameter);
    if (massDef) return massDef;
  }

  for (const preferred of MASS_REDUCIBLE_PARAM_NAMES) {
    const match = params.find((p) => p.name === preferred);
    if (match) return match;
  }

  // Fallback to any length/mass parameter with room to adjust.
  const unitMatch = params.find((p) => p.unit === "kg" || p.unit === "m");
  return unitMatch ?? null;
}

function createDeclaredSource(utterance: string, declaredBy?: string, declaredAt?: string): Source {
  const source: Source = {
    ref: `XR-04b selection-context proposal from user request: "${utterance}"`,
    declared_by: declaredBy ?? XR_SELECTION_PROPOSAL_DECLARED_BY,
  };
  if (declaredAt !== undefined) {
    source.declared_at = declaredAt;
  }
  return source;
}

/**
 * Pure non-mutating projection applying `AddMaterialDef`, `SetInstanceMaterial`, and `SetParameter`
 * commands onto a cloned `Project` so `computeProposalGhostDiff` can preview exact mass/material/parameter
 * deltas without touching `baseProject` (D1).
 */
export function applyContextualPreviewEdits(
  baseProject: Project,
  edits: readonly EditCommand[],
): Project {
  const materials = [...(baseProject.design?.materials ?? [])];
  const instances = (baseProject.design?.instances ?? []).map((inst) => ({
    ...inst,
    parameters: inst.parameters ? inst.parameters.map((p) => ({ ...p })) : [],
  }));

  for (const edit of edits) {
    if (edit.type === "add_material_def") {
      if (!materials.some((m) => m.id === edit.material.id)) {
        materials.push(edit.material);
      }
      continue;
    }

    if (edit.type === "set_instance_material") {
      const idx = instances.findIndex((i) => i.id === edit.id);
      if (idx >= 0) {
        const current = instances[idx]!;
        instances[idx] = {
          ...current,
          material: edit.material,
        };
      }
      continue;
    }

    if (edit.type === "set_parameter") {
      const idx = instances.findIndex((i) => i.id === edit.instance);
      if (idx >= 0) {
        const current = instances[idx]!;
        const nextParams = [...(current.parameters ?? [])];
        const existingIdx = nextParams.findIndex((p) => p.name === edit.parameter.name);
        if (existingIdx >= 0) {
          nextParams[existingIdx] = { ...edit.parameter };
        } else {
          nextParams.push({ ...edit.parameter });
        }
        instances[idx] = {
          ...current,
          parameters: nextParams,
        };
      }
    }
  }

  return {
    ...baseProject,
    design: {
      ...baseProject.design,
      materials,
      instances,
    },
  };
}

export interface BuildXRContextualProposalParams {
  readonly requestEnvelope: XRAgentRequestEnvelope;
  readonly baseProject: Project | null | undefined;
  readonly proposalId: string;
  readonly catalogMaterials?: readonly Material[];
  readonly config?: XRSelectionContextConfig;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}

/**
 * Build a validated, UNAPPLIED `AgentProposal` + `ProposalGhostDiff` from an XR contextual request
 * (e.g. "이것을 더 가볍게" targeting the currently grabbed/pointed/gazed instance).
 *
 * Never mutates `baseProject` and never emits a Core Hub `Publish` message.
 */
export function buildXRContextualProposal(
  params: BuildXRContextualProposalParams,
): XRContextualProposalResult {
  const { requestEnvelope, baseProject, proposalId } = params;
  const config = params.config ?? DEFAULT_XR_SELECTION_CONTEXT_CONFIG;
  const { deictic } = requestEnvelope;

  // 1. Refuse forbidden physics/catalog/verdict tampering (C4, V1, V5).
  if (FORBIDDEN_PHYSICS_TAMPER_RE.test(deictic.normalizedText)) {
    const reason: Reason = {
      code: "forbidden",
      message:
        "행성 상수·물성 카탈로그·판정 결과를 직접 수정할 수 없습니다. 부품 재질이나 치수 변경을 요청해 주세요.",
    };
    return {
      status: "rejected",
      requestEnvelope,
      proposal: null,
      ghostDiff: null,
      targetInstanceIds: deictic.targetInstanceIds,
      summary: reason.message,
      reasons: [reason],
    };
  }

  // 2. Require an active project and at least one selected/grabbed/pointed target instance.
  if (!baseProject) {
    const reason: Reason = {
      code: "invalid_project",
      message: "열린 프로젝트가 없어 변경안을 만들 수 없습니다.",
    };
    return {
      status: "declined",
      requestEnvelope,
      proposal: null,
      ghostDiff: null,
      targetInstanceIds: [],
      summary: reason.message,
      reasons: [reason],
    };
  }

  if (deictic.targetInstanceIds.length === 0) {
    const reason: Reason = deictic.reasons[0] ?? {
      code: "unknown_id",
      message: "대상 부품이 선택되지 않았습니다. 부품을 잡거나 가리킨 뒤 다시 말씀해 주세요.",
    };
    return {
      status: "needs_selection",
      requestEnvelope,
      proposal: null,
      ghostDiff: null,
      targetInstanceIds: [],
      summary: reason.message,
      reasons: [reason],
    };
  }

  const instanceMap = new Map<string, Instance>();
  for (const inst of baseProject.design?.instances ?? []) {
    instanceMap.set(inst.id, inst);
  }
  const partMap = new Map<string, PartDef>();
  for (const part of baseProject.design?.parts ?? []) {
    partMap.set(part.id, part);
  }

  const targets: Instance[] = [];
  for (const id of deictic.targetInstanceIds) {
    const inst = instanceMap.get(id);
    if (inst) targets.push(inst);
  }

  if (targets.length === 0) {
    const reason: Reason = {
      code: "unknown_id",
      message: `선택한 부품(${deictic.targetInstanceIds.join(", ")})이 현재 프로젝트에 없습니다.`,
    };
    return {
      status: "needs_selection",
      requestEnvelope,
      proposal: null,
      ghostDiff: null,
      targetInstanceIds: [],
      summary: reason.message,
      reasons: [reason],
    };
  }

  const materialPool = buildMaterialPool(baseProject, params.catalogMaterials);
  const declaredSource = createDeclaredSource(
    deictic.normalizedText,
    params.declaredBy,
    params.declaredAt,
  );
  const edits: EditCommand[] = [];
  const calls: ProposedCallItem[] = [];
  const addedMaterialIds = new Set<string>();
  const summaryParts: string[] = [];

  const ensureMaterialInProject = (mat: Material): void => {
    if (!materialPool.projectIds.has(mat.id) && !addedMaterialIds.has(mat.id)) {
      addedMaterialIds.add(mat.id);
      const addMatCmd: AddMaterialDef = {
        type: "add_material_def",
        material: mat,
      };
      edits.push(addMatCmd);
      calls.push({
        tool: "add_material_def",
        summary: `재질 정의 추가: ${mat.name} (${mat.id})`,
        command: addMatCmd,
      });
    }
  };

  if (deictic.intent === "make_lighter" || deictic.intent === "make_heavier") {
    const direction = deictic.intent === "make_lighter" ? "lighter" : "heavier";
    const explicitPct = parseExplicitPercentageChange(deictic.normalizedText);
    const explicitMassKg = parseExplicitTargetMassKg(deictic.normalizedText);
    const scaleFactor =
      direction === "lighter"
        ? explicitPct !== null
          ? clamp(1 - explicitPct, 0.25, 0.98)
          : config.lighterScaleFactor
        : explicitPct !== null
          ? clamp(1 + explicitPct, 1.02, 2.0)
          : config.heavierScaleFactor;

    for (const inst of targets) {
      const part = partMap.get(inst.part);
      const partLabel = part?.name ?? inst.part;

      // Priority 1: If the user named a specific material in the request ("탄소섬유로 더 가볍게"),
      // honor that material if it exists in the verified pool.
      if (deictic.requestedMaterialId) {
        const chosenMat = materialPool.byId.get(deictic.requestedMaterialId);
        if (chosenMat && chosenMat.id !== inst.material) {
          ensureMaterialInProject(chosenMat);
          const cmd: SetInstanceMaterial = {
            type: "set_instance_material",
            id: inst.id,
            material: chosenMat.id,
          };
          edits.push(cmd);
          calls.push({
            tool: "set_instance_material",
            summary: `${partLabel}(${inst.id}) 재질을 ${chosenMat.name}(${chosenMat.id})으로 변경`,
            command: cmd,
          });
          summaryParts.push(`${inst.id}: ${inst.material ?? "미지정"} → ${chosenMat.id}`);
          continue;
        }
      }

      // Priority 2: If part uses an explicit mass_parameter (e.g. payload/ballast), adjust mass_parameter directly.
      if (part?.mass_parameter) {
        const massDef = part.parameters?.find((p) => p.name === part.mass_parameter);
        const currentVal = findCurrentParamValue(part, inst, part.mass_parameter);
        if (massDef && currentVal !== null) {
          const desired =
            explicitMassKg !== null ? explicitMassKg : roundTo(currentVal * scaleFactor, 6);
          const clamped = clamp(desired, massDef.min.value, massDef.max.value);
          if (Math.abs(clamped - currentVal) > 1e-9) {
            const paramValue: ParamValue = {
              name: massDef.name,
              value: clamped,
              unit: massDef.unit,
              badge: "declared" satisfies Badge,
              source: declaredSource,
            };
            const cmd: SetParameter = {
              type: "set_parameter",
              instance: inst.id,
              parameter: paramValue,
            };
            edits.push(cmd);
            calls.push({
              tool: "set_parameter",
              summary: `${partLabel}(${inst.id}) ${massDef.name}: ${currentVal} → ${clamped} ${massDef.unit}`,
              command: cmd,
            });
            summaryParts.push(`${inst.id} ${massDef.name} ${currentVal}→${clamped} ${massDef.unit}`);
            continue;
          }
        }
      }

      // Priority 3: Material density switch using ONLY verified materials in project / catalog pool.
      const currentMat = inst.material ? materialPool.byId.get(inst.material) : undefined;
      const candidateMat = pickLighterOrHeavierMaterial({
        currentMaterial: currentMat,
        pool: materialPool.ordered,
        direction,
      });

      if (candidateMat && candidateMat.id !== inst.material) {
        ensureMaterialInProject(candidateMat);
        const cmd: SetInstanceMaterial = {
          type: "set_instance_material",
          id: inst.id,
          material: candidateMat.id,
        };
        edits.push(cmd);
        calls.push({
          tool: "set_instance_material",
          summary: `${partLabel}(${inst.id}) 재질 변경: ${currentMat?.name ?? inst.material ?? "없음"} → ${candidateMat.name} (${candidateMat.density.value} kg/m^3)`,
          command: cmd,
        });
        summaryParts.push(`${inst.id}: ${inst.material ?? "없음"} → ${candidateMat.id}`);
        continue;
      }

      // Priority 4: Parameter adjustment (e.g. thickness/width/length) within part bounds if already at lightest/heaviest material.
      if (part) {
        const editableParam = selectMassEditableParam(part);
        const currentVal = editableParam ? findCurrentParamValue(part, inst, editableParam.name) : null;
        if (editableParam && currentVal !== null) {
          const desired = roundTo(currentVal * scaleFactor, 6);
          const clamped = clamp(desired, editableParam.min.value, editableParam.max.value);
          if (Math.abs(clamped - currentVal) > 1e-9) {
            const paramValue: ParamValue = {
              name: editableParam.name,
              value: clamped,
              unit: editableParam.unit,
              badge: "declared" satisfies Badge,
              source: declaredSource,
            };
            const cmd: SetParameter = {
              type: "set_parameter",
              instance: inst.id,
              parameter: paramValue,
            };
            edits.push(cmd);
            calls.push({
              tool: "set_parameter",
              summary: `${partLabel}(${inst.id}) ${editableParam.name}: ${currentVal} → ${clamped} ${editableParam.unit}`,
              command: cmd,
            });
            summaryParts.push(`${inst.id} ${editableParam.name} ${currentVal}→${clamped} ${editableParam.unit}`);
          }
        }
      }
    }
  } else if (deictic.intent === "set_material" && deictic.requestedMaterialId) {
    const chosenMat = materialPool.byId.get(deictic.requestedMaterialId);
    if (!chosenMat) {
      const reason: Reason = {
        code: "unknown_id",
        message: `요청한 재질(${deictic.requestedMaterialId})이 프로젝트 또는 카탈로그에 없습니다.`,
      };
      return {
        status: "declined",
        requestEnvelope,
        proposal: null,
        ghostDiff: null,
        targetInstanceIds: targets.map((t) => t.id),
        summary: reason.message,
        reasons: [reason],
      };
    }

    for (const inst of targets) {
      if (inst.material === chosenMat.id) continue;
      const part = partMap.get(inst.part);
      const partLabel = part?.name ?? inst.part;
      ensureMaterialInProject(chosenMat);
      const cmd: SetInstanceMaterial = {
        type: "set_instance_material",
        id: inst.id,
        material: chosenMat.id,
      };
      edits.push(cmd);
      calls.push({
        tool: "set_instance_material",
        summary: `${partLabel}(${inst.id}) 재질을 ${chosenMat.name}(${chosenMat.id})으로 변경`,
        command: cmd,
      });
      summaryParts.push(`${inst.id}: ${inst.material ?? "없음"} → ${chosenMat.id}`);
    }
  } else {
    // General contextual requests remain forwarded through `requestEnvelope` to the LLM Proposer;
    // locally we decline synthetic edit synthesis rather than fabricating commands.
    return {
      status: "declined",
      requestEnvelope,
      proposal: null,
      ghostDiff: null,
      targetInstanceIds: targets.map((t) => t.id),
      summary: `선택 문맥(${targets.map((t) => t.id).join(", ")})을 에이전트 요청에 첨부했습니다.`,
      reasons: [],
    };
  }

  const command: Command | null = buildAtomicCommand(edits);
  if (!command || calls.length === 0) {
    const reason: Reason = {
      code: "invalid_command",
      message: `선택한 부품(${targets.map((t) => t.id).join(", ")})에 적용할 수 있는 변경안이 없습니다(이미 최경량/최대 한계이거나 변경할 재질·매개변수가 없음).`,
    };
    return {
      status: "declined",
      requestEnvelope,
      proposal: null,
      ghostDiff: null,
      targetInstanceIds: targets.map((t) => t.id),
      summary: reason.message,
      reasons: [reason],
    };
  }

  const previewProject = applyContextualPreviewEdits(baseProject, edits);
  const targetLabel = targets
    .map((inst) => {
      const part = partMap.get(inst.part);
      return `${part?.name ?? inst.part}(${inst.id})`;
    })
    .join(", ");

  const title =
    deictic.intent === "make_lighter"
      ? `${targetLabel} 경량화 변경안`
      : deictic.intent === "make_heavier"
        ? `${targetLabel} 증량 변경안`
        : `${targetLabel} 재질 변경안`;

  const explanationText =
    `XR 선택 문맥(${deictic.resolutionModality})으로 식별된 ${targetLabel}에 대해 ${summaryParts.join("; ")} 변경안을 제안했습니다. 수락하기 전까지 설계는 변경되지 않습니다.`;

  const proposal: AgentProposal = {
    id: proposalId,
    title,
    request: requestEnvelope.resolvedPrompt,
    baseRevision: requestEnvelope.baseRevision,
    baseProject,
    previewProject,
    command,
    calls,
    explanation: {
      by: "agent",
      is_verdict: false,
      label: PROPOSAL_EXPLANATION_LABEL || XR_SELECTION_EXPLANATION_LABEL,
      text: explanationText,
    },
  };

  const ghostDiff = computeProposalGhostDiff(proposal);

  return {
    status: "proposed",
    requestEnvelope,
    proposal,
    ghostDiff,
    targetInstanceIds: targets.map((t) => t.id),
    summary: `${title} (${summaryParts.join(", ")})`,
    reasons: [],
  };
}
