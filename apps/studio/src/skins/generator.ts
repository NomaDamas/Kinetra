import type { Project } from "@kinetra/schemas";
import {
  ALLOWED_SKIN_MESH_LICENSES,
  SKIN_DEFAULT_PROVENANCE,
  SKIN_FINISH_KINDS,
  SKIN_FINISH_SPECS,
  SKIN_MATERIAL_STYLE_KINDS,
  SKIN_MATERIAL_STYLE_SPECS,
  SKIN_PALETTE_IDS,
  SKIN_VISUAL_ONLY_LABEL,
  SKIN_VISUAL_ONLY_SHORT_LABEL,
  VISUAL_SKIN_SCHEMA_VERSION,
  type GenerateVisualSkinOptions,
  type GeneratedMeshSkinRef,
  type InstanceSkinBinding,
  type PhysicsInvarianceReport,
  type PhysicsSignature,
  type PlanetAmbientContrastHint,
  type SkinFinishKind,
  type SkinMaterialStyleKind,
  type SkinPalette,
  type SkinMeshValidationResult,
  type VisualPbrAppearance,
  type VisualSkin,
} from "./contract.ts";
import { digestUint, hashJson, type Sha256Digest } from "./hash.ts";
import { getSkinPalette } from "./palette.ts";

/**
 * M-06 deterministic visual skin generator.
 *
 * Pure: the same `Project` content (and options) always yields a byte-identical `VisualSkin`.
 * Never mutates the `Project`; skins carry presentation data only (client-adapter.md A1/A5).
 */

const SHA256_REF = /^sha256:[0-9a-f]{64}$/;
const EMISSIVE_ROLES: Readonly<Record<string, true>> = { motor: true, thruster: true };
const EMISSIVE_INTENSITY = 0.35;

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function pick<T>(items: readonly T[], digest: Sha256Digest, offset: number): T {
  return items[digestUint(digest, offset) % items.length]!;
}

/** Visual-only lighting hint from the planet id; carries no physical constant. */
export function ambientContrastHintFor(planet: string): PlanetAmbientContrastHint {
  if (planet === "mars") return "dust-soft";
  if (planet === "moon") return "vacuum-harsh";
  return "daylight";
}

/** Canonical content hash of a Project (key-order independent). */
export function hashProject(project: Project): Sha256Digest {
  return hashJson(project);
}

/** Validate a generated/open-licensed mesh reference as a visual-skin-only asset (V5, A1, A5). */
export function validateMeshSkinRef(ref: GeneratedMeshSkinRef): SkinMeshValidationResult {
  const errors: string[] = [];
  const allowed: readonly string[] = ALLOWED_SKIN_MESH_LICENSES;
  if (ref.format !== "glb") errors.push("format must be glb (glTF 2.0 binary)");
  if (!SHA256_REF.test(ref.sha256)) errors.push("sha256 must be sha256:<64 lowercase hex>");
  if (ref.ledgerId.trim() === "") errors.push("ledgerId is required");
  if (ref.generatorModel.trim() === "") errors.push("generatorModel is required");
  if (ref.attribution.trim() === "") errors.push("attribution is required");
  if (!allowed.includes(ref.modelLicense)) errors.push(`model license not verified: ${ref.modelLicense}`);
  if (!allowed.includes(ref.outputLicense)) errors.push(`output license not verified: ${ref.outputLicense}`);
  if (ref.meshUsage !== "visual-skin-only") errors.push("meshUsage must be visual-skin-only");
  if (ref.collisionOverride !== false) errors.push("mesh must not override collision geometry");
  if ((ref.provenanceBadge as string) === "sim") errors.push("provenanceBadge must not be sim");
  if (ref.visualScale !== undefined && !(Number.isFinite(ref.visualScale) && ref.visualScale > 0)) {
    errors.push("visualScale must be a positive finite number");
  }
  return Object.freeze({ valid: errors.length === 0, errors: Object.freeze(errors) });
}

/** Fingerprint of everything physical in a Project: world, materials, parts, instances, joints, actuators, schedule. */
export function computePhysicsSignature(project: Project): PhysicsSignature {
  const design = project.design ?? {};
  const parts = design.parts ?? [];
  const materials = design.materials ?? [];
  const instances = design.instances ?? [];
  const partById = new Map(parts.map((part) => [part.id, part]));
  const materialById = new Map(materials.map((material) => [material.id, material]));

  const instancePhysicsHashes: Record<string, Sha256Digest> = {};
  for (const instance of instances) {
    instancePhysicsHashes[instance.id] = hashJson({
      instance,
      part: partById.get(instance.part) ?? null,
      material: instance.material ? (materialById.get(instance.material) ?? null) : null,
    });
  }

  return Object.freeze({
    signatureHash: hashJson({ world: project.world, design, assumptions: project.assumptions ?? null }),
    planet: project.world.planet,
    materialCount: materials.length,
    partCount: parts.length,
    instanceCount: instances.length,
    jointCount: (design.joints ?? []).length,
    actuatorCount: (design.actuators ?? []).length,
    shapeComponentCount: parts.reduce((sum, part) => sum + (part.shape?.components.length ?? 0), 0),
    instancePhysicsHashes: Object.freeze(instancePhysicsHashes),
  });
}

function buildAppearance(
  skin: { palette: SkinPalette },
  finish: SkinFinishKind,
  style: SkinMaterialStyleKind,
  baseIsPrimary: boolean,
  emissive: boolean,
): VisualPbrAppearance {
  const finishSpec = SKIN_FINISH_SPECS[finish];
  const styleSpec = SKIN_MATERIAL_STYLE_SPECS[style];
  const { palette } = skin;
  return Object.freeze({
    baseColor: baseIsPrimary ? palette.primary : palette.secondary,
    trimColor: palette.accent,
    emissiveColor: palette.emissive,
    metallic: clamp01(Math.min(finishSpec.maxMetallic, styleSpec.baseMetallic + finishSpec.metallicDelta)),
    roughness: clamp01(styleSpec.baseRoughness + finishSpec.roughnessDelta),
    reflectance: clamp01(styleSpec.baseReflectance),
    clearcoat: clamp01(finishSpec.clearcoat),
    clearcoatRoughness: clamp01(finishSpec.clearcoatRoughness),
    emissiveIntensity: emissive ? EMISSIVE_INTENSITY : 0,
    pattern: styleSpec.pattern,
    uvScale: styleSpec.uvScale,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  });
}

/**
 * Generate the deterministic visual skin of a Project.
 * `meshSkins` maps instance ids to license-verified meshes; invalid refs throw.
 */
export function generateVisualSkin(
  project: Project,
  options: GenerateVisualSkinOptions = {},
  meshSkins: Readonly<Record<string, GeneratedMeshSkinRef>> = {},
): VisualSkin {
  const projectHash = hashProject(project);
  const derivationHash =
    options.variantSalt === undefined ? projectHash : hashJson({ projectHash, salt: options.variantSalt });

  const palette = getSkinPalette(options.paletteId ?? pick(SKIN_PALETTE_IDS, derivationHash, 0));
  const primaryFinish = options.finish ?? pick(SKIN_FINISH_KINDS, derivationHash, 4);
  const primaryStyle = options.materialStyle ?? pick(SKIN_MATERIAL_STYLE_KINDS, derivationHash, 8);

  const design = project.design ?? {};
  const partById = new Map((design.parts ?? []).map((part) => [part.id, part]));
  const instances = design.instances ?? [];
  const knownInstances = new Set(instances.map((instance) => instance.id));

  for (const [instanceId, ref] of Object.entries(meshSkins)) {
    if (!knownInstances.has(instanceId)) throw new Error(`mesh skin targets unknown instance: ${instanceId}`);
    const result = validateMeshSkinRef(ref);
    if (!result.valid) throw new Error(`mesh skin for ${instanceId} rejected: ${result.errors.join("; ")}`);
  }

  const instanceBindings: InstanceSkinBinding[] = instances.map((instance) => {
    const part = partById.get(instance.part);
    const role = part?.role ?? null;
    const variantHash = hashJson({ derivationHash, instance: instance.id, part: instance.part });
    const finish = options.finish ?? (role === null ? pick(SKIN_FINISH_KINDS, variantHash, 0) : primaryFinish);
    const style = options.materialStyle ?? pick(SKIN_MATERIAL_STYLE_KINDS, variantHash, 4);
    return Object.freeze({
      instanceId: instance.id,
      partId: instance.part,
      partRole: role,
      physicalMaterialId: instance.material ?? null,
      variantHash,
      finish,
      materialStyle: style,
      appearance: buildAppearance(
        { palette },
        finish,
        style,
        digestUint(variantHash, 8, 1) % 2 === 0,
        role !== null && EMISSIVE_ROLES[role] === true,
      ),
      meshSkin: meshSkins[instance.id] ?? null,
      visualOnly: true,
      collisionProxyUntouched: true,
    } as const);
  });

  return Object.freeze({
    schemaVersion: VISUAL_SKIN_SCHEMA_VERSION,
    skinId: `m06-skin-${derivationHash.slice("sha256:".length, "sha256:".length + 12)}`,
    projectHash,
    derivationHash,
    planetContext: project.world.planet,
    ambientContrastHint: ambientContrastHintFor(project.world.planet),
    palette,
    primaryFinish,
    primaryMaterialStyle: primaryStyle,
    finishSpec: SKIN_FINISH_SPECS[primaryFinish],
    materialStyleSpec: SKIN_MATERIAL_STYLE_SPECS[primaryStyle],
    defaultAppearance: buildAppearance({ palette }, primaryFinish, primaryStyle, true, false),
    instanceBindings: Object.freeze(instanceBindings),
    evidenceLevel: "L0",
    visualOnly: true,
    mutatesPhysics: false,
    collisionGeometryUnchanged: true,
    honestyLabel: SKIN_VISUAL_ONLY_LABEL,
    shortLabel: SKIN_VISUAL_ONLY_SHORT_LABEL,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
  } as const);
}

/**
 * Physics-invariance check: attaching `skin` must leave the Project's physics fingerprint equal,
 * every binding must target an existing instance, and every mesh must be a verified visual-only skin.
 */
export function verifyPhysicsInvariance(
  before: Project,
  after: Project,
  skin: VisualSkin,
): PhysicsInvarianceReport {
  const beforeSig = computePhysicsSignature(before);
  const afterSig = computePhysicsSignature(after);
  const violations: string[] = [];

  if (beforeSig.signatureHash !== afterSig.signatureHash) violations.push("project physics signature changed");
  for (const [id, hash] of Object.entries(beforeSig.instancePhysicsHashes)) {
    if (afterSig.instancePhysicsHashes[id] !== hash) violations.push(`instance physics changed: ${id}`);
  }
  if (skin.mutatesPhysics !== false || skin.visualOnly !== true) violations.push("skin is not visual-only");
  if (skin.projectHash !== hashProject(before)) violations.push("skin was generated from a different project");

  let verifiedMeshCount = 0;
  for (const binding of skin.instanceBindings) {
    if (!(binding.instanceId in afterSig.instancePhysicsHashes)) {
      violations.push(`binding targets unknown instance: ${binding.instanceId}`);
    }
    if (binding.meshSkin) {
      const result = validateMeshSkinRef(binding.meshSkin);
      if (result.valid) verifiedMeshCount += 1;
      else violations.push(...result.errors.map((error) => `${binding.instanceId}: ${error}`));
    }
  }

  return Object.freeze({
    invariant: violations.length === 0,
    beforeHash: beforeSig.signatureHash,
    afterHash: afterSig.signatureHash,
    checkedInstanceCount: beforeSig.instanceCount,
    verifiedMeshCount,
    violations: Object.freeze(violations),
  });
}
