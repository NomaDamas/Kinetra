import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  formatRealAssetsAttributionSummary,
  getRealAssetById,
  listRealAssetsByKind,
  REAL_3D_ASSET_LIST,
  REAL_3D_ASSETS,
} from "../src/assets/real-assets.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function sha256File(absPath: string): `sha256:${string}` {
  const digest = createHash("sha256").update(readFileSync(absPath)).digest("hex");
  return `sha256:${digest}`;
}

describe("A1-01 Real 3D Assets Registry (V5)", () => {
  it("contains all 8 registered realistic 3D models and 2K planet textures", () => {
    expect(REAL_3D_ASSET_LIST).toHaveLength(8);
    expect(listRealAssetsByKind("glb-model")).toHaveLength(5);
    expect(listRealAssetsByKind("planet-texture")).toHaveLength(3);

    const ids = REAL_3D_ASSET_LIST.map((a) => a.id);
    expect(ids).toEqual([
      "saturn_v",
      "perseverance_rover",
      "apollo_lunar_module",
      "iss",
      "toy_car",
      "earth_2k",
      "mars_2k",
      "moon_2k",
    ]);
  });

  it("verifies every asset exists on disk with exact SHA-256 and matching LEDGER.csv row", () => {
    const ledgerText = readFileSync(resolve(REPO_ROOT, "assets", "LEDGER.csv"), "utf8");
    const creditsText = readFileSync(resolve(REPO_ROOT, "CREDITS.md"), "utf8");

    for (const asset of REAL_3D_ASSET_LIST) {
      const absPath = resolve(REPO_ROOT, asset.repoPath);
      expect(existsSync(absPath), `Missing file on disk: ${asset.repoPath}`).toBe(true);
      expect(sha256File(absPath), `SHA-256 mismatch for ${asset.repoPath}`).toBe(asset.sha256);

      // Verify V5 LEDGER.csv and generated CREDITS.md entries
      expect(ledgerText).toContain(asset.ledgerId);
      expect(ledgerText).toContain(asset.repoPath);
      expect(ledgerText).toContain(asset.sha256);
      expect(ledgerText).toContain(asset.license);
      expect(creditsText).toContain(asset.ledgerId);

      // Verify positive scale metadata
      expect(asset.scale.defaultScale).toBeGreaterThan(0);
      expect(asset.scale.targetSpanM).toBeGreaterThan(0);
      expect(asset.attribution.length).toBeGreaterThan(10);
    }
  });

  it("supports lookup by id and formats non-empty attribution summary", () => {
    expect(getRealAssetById("saturn_v")).toEqual(REAL_3D_ASSETS.saturnV);
    expect(getRealAssetById("toy_car")?.license).toBe("CC0-1.0");
    expect(getRealAssetById("earth_2k")?.license).toBe("CC-BY-4.0");
    expect(getRealAssetById("nonexistent")).toBeUndefined();

    const summary = formatRealAssetsAttributionSummary();
    expect(summary).toContain("NASA");
    expect(summary).toContain("Khronos");
    expect(summary).toContain("Solar System Scope");
  });
});
