import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Project } from "@kinetra/schemas";
import { tokens } from "@kinetra/ui";
import { describe, expect, it } from "vitest";
import {
  computePhysicsSignature,
  generateVisualSkin,
  hashProject,
  listPaletteColorSlots,
  sha256Hex,
  SKIN_PALETTE_LIST,
  SKIN_VISUAL_ONLY_LABEL,
  validateMeshSkinRef,
  verifyPhysicsInvariance,
  type GeneratedMeshSkinRef,
} from "../src/skins/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function loadProject(name: string): Project {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, "schemas", "examples", name), "utf8")) as Project;
}

function validMesh(): GeneratedMeshSkinRef {
  return {
    ledgerId: "asset-test-skin-0001",
    sha256: `sha256:${"ab".repeat(32)}`,
    format: "glb",
    generatorModel: "test-open-generator",
    modelLicense: "Apache-2.0",
    outputLicense: "CC0-1.0",
    attribution: "Kinetra M-06 test fixture",
    provenanceBadge: "declared",
    meshUsage: "visual-skin-only",
    collisionOverride: false,
  };
}

describe("M-06 visual skins", () => {
  it("implements SHA-256 correctly", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("is deterministic and independent of key order", () => {
    const project = loadProject("Project.four-wheel-car.json");
    const reordered = Object.fromEntries(Object.entries(project).reverse()) as unknown as Project;
    expect(hashProject(reordered)).toBe(hashProject(project));
    const first = generateVisualSkin(project);
    const second = generateVisualSkin(reordered);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.projectHash).toBe(hashProject(project));
    expect(first.instanceBindings.length).toBe(project.design?.instances?.length);
  });

  it("derives variants from the project hash and a salt", () => {
    const project = loadProject("Project.four-wheel-car.json");
    const base = generateVisualSkin(project);
    const salted = generateVisualSkin(project, { variantSalt: "alt-1" });
    expect(salted.projectHash).toBe(base.projectHash);
    expect(salted.derivationHash).not.toBe(base.derivationHash);
    const variants = new Set(
      ["a", "b", "c", "d", "e", "f", "g", "h"].map((salt) => {
        const s = generateVisualSkin(project, { variantSalt: salt });
        return `${s.palette.id}/${s.primaryFinish}/${s.primaryMaterialStyle}`;
      }),
    );
    expect(variants.size).toBeGreaterThan(2);
    const forced = generateVisualSkin(project, { paletteId: "cryo-slate", finish: "gloss", materialStyle: "polymer-shell" });
    expect(forced.palette.id).toBe("cryo-slate");
    expect(forced.instanceBindings.every((b) => b.finish === "gloss" && b.materialStyle === "polymer-shell")).toBe(true);
  });

  it("maps every palette color through @kinetra/ui tokens only", () => {
    for (const palette of SKIN_PALETTE_LIST) {
      for (const slot of listPaletteColorSlots(palette)) {
        expect(slot.token.startsWith("color.")).toBe(true);
        expect(slot.resolvedColor).toBe(tokens[slot.token]);
        expect(slot.cssVar).toBe(`--kin-${slot.token.replaceAll(".", "-")}`);
      }
    }
    const css = readFileSync(resolve(REPO_ROOT, "packages", "ui", "tokens", "tokens.css"), "utf8");
    const skin = generateVisualSkin(loadProject("Project.four-wheel-car.json"));
    for (const slot of listPaletteColorSlots(skin.palette)) expect(css).toContain(`${slot.cssVar}:`);
    expect(() => generateVisualSkin(loadProject("Project.empty.json"))).not.toThrow();
  });

  it("keeps PBR values in range and flags only actuator parts as emissive", () => {
    const project = loadProject("Project.rocket-car-skeleton.json");
    const skin = generateVisualSkin(project);
    for (const binding of skin.instanceBindings) {
      const a = binding.appearance;
      for (const v of [a.metallic, a.roughness, a.reflectance, a.clearcoat, a.clearcoatRoughness]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      const emissive = binding.partRole === "motor" || binding.partRole === "thruster";
      expect(a.emissiveIntensity > 0).toBe(emissive);
    }
  });

  it("does not mutate physics: project untouched and invariance check passes", () => {
    const project = loadProject("Project.four-wheel-car.json");
    const frozen = JSON.stringify(project);
    const instanceId = project.design!.instances![0]!.id;
    const skin = generateVisualSkin(project, {}, { [instanceId]: validMesh() });
    expect(JSON.stringify(project)).toBe(frozen);
    const report = verifyPhysicsInvariance(project, JSON.parse(frozen) as Project, skin);
    expect(report.invariant).toBe(true);
    expect(report.verifiedMeshCount).toBe(1);
    expect(skin.mutatesPhysics).toBe(false);
    expect(skin.evidenceLevel).toBe("L0");
    expect(skin.honestyLabel).toBe(SKIN_VISUAL_ONLY_LABEL);
  });

  it("detects any physics change as a violation", () => {
    const project = loadProject("Project.four-wheel-car.json");
    const skin = generateVisualSkin(project);
    const tampered = JSON.parse(JSON.stringify(project)) as Project;
    const instance = tampered.design!.instances![0]!;
    instance.pose.position.x += 0.5;
    const report = verifyPhysicsInvariance(project, tampered, skin);
    expect(report.invariant).toBe(false);
    expect(report.violations.some((v) => v.includes(instance.id))).toBe(true);
    expect(computePhysicsSignature(tampered).signatureHash).not.toBe(computePhysicsSignature(project).signatureHash);
  });

  it("accepts only license-verified, visual-only glb meshes", () => {
    expect(validateMeshSkinRef(validMesh()).valid).toBe(true);
    const bad = {
      ...validMesh(),
      modelLicense: "LicenseRef-unknown",
      sha256: "sha256:xyz",
      collisionOverride: true,
    } as unknown as GeneratedMeshSkinRef;
    const result = validateMeshSkinRef(bad);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(3);
    const project = loadProject("Project.four-wheel-car.json");
    expect(() => generateVisualSkin(project, {}, { [project.design!.instances![0]!.id]: bad })).toThrow(/rejected/);
    expect(() => generateVisualSkin(project, {}, { nope: validMesh() })).toThrow(/unknown instance/);
  });

  it("contains no gravity, liquid density, or raw color literals in skins source", () => {
    const dir = resolve(STUDIO_DIR, "src", "skins");
    const forbidden = [/\b9\.81\b/, /\b3\.72\b/, /\b1\.62\b/, /\b998\.2\b/, /\b102[56]\b/, /#[0-9a-fA-F]{6}\b/, /\brgba?\(/];
    for (const file of readdirSync(dir)) {
      const text = readFileSync(resolve(dir, file), "utf8");
      for (const pattern of forbidden) expect(text, `${file} ${pattern}`).not.toMatch(pattern);
    }
  });
});
