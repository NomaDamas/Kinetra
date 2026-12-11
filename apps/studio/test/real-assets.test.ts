import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ARENA_GAME_PHYSICS_NOTICE,
  formatRealAssetsAttributionSummary,
  getMaterialPbrSetById,
  getRealAssetById,
  listRealAssetsByCategory,
  listRealAssetsByExportPolicy,
  listRealAssetsByKind,
  REAL_3D_ASSET_LIST,
  REAL_3D_ASSETS,
  REAL_MATERIAL_PBR_SET_LIST,
  REAL_MATERIAL_PBR_SETS,
} from "../src/assets/real-assets.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function sha256File(absPath: string): `sha256:${string}` {
  const digest = createHash("sha256").update(readFileSync(absPath)).digest("hex");
  return `sha256:${digest}`;
}

describe("A1-01 / A1-03 / A1-04 Real 3D Assets & Material PBR Registry (V5)", () => {
  it("contains all 34 registered 3D models / 2K planet textures and 5 Poly Haven PBR material sets", () => {
    expect(REAL_3D_ASSET_LIST).toHaveLength(34);
    expect(listRealAssetsByKind("glb-model")).toHaveLength(31);
    expect(listRealAssetsByKind("planet-texture")).toHaveLength(3);
    expect(listRealAssetsByCategory("space")).toHaveLength(11);
    expect(listRealAssetsByCategory("vehicle")).toHaveLength(2);
    expect(listRealAssetsByCategory("maritime")).toHaveLength(3);
    expect(listRealAssetsByCategory("prop")).toHaveLength(5);
    expect(listRealAssetsByCategory("arena")).toHaveLength(10);
    expect(listRealAssetsByExportPolicy("game_only")).toHaveLength(10);
    expect(listRealAssetsByExportPolicy("visual_only")).toHaveLength(24);
    expect(REAL_MATERIAL_PBR_SET_LIST).toHaveLength(5);

    const ids = REAL_3D_ASSET_LIST.map((a) => a.id);
    expect(ids).toEqual([
      "saturn_v",
      "explorer_rocket",
      "mobile_launcher_pad",
      "perseverance_rover",
      "apollo_lunar_module",
      "iss",
      "water_bottle_prop",
      "rocket_modular_base",
      "rocket_modular_fins",
      "rocket_modular_fuel",
      "rocket_modular_top",
      "toy_car",
      "race_future",
      "boat_wsail",
      "sail_ship",
      "ship_cargo_a",
      "asteroid_rock",
      "rock_large_a",
      "debris_plate",
      "debris_tire",
      "gate_finish",
      "arena_turret_single",
      "arena_turret_double",
      "arena_cannon_classic",
      "arena_catapult",
      "arena_ballista",
      "arena_turret_td",
      "arena_kinetic_slug",
      "arena_kinetic_pod",
      "arena_armored_rover",
      "arena_craft_speeder",
      "earth_2k",
      "mars_2k",
      "moon_2k",
    ]);

    const matIds = REAL_MATERIAL_PBR_SET_LIST.map((m) => m.id);
    expect(matIds).toEqual([
      "blue_metal_plate",
      "metal_plate_02",
      "corrugated_iron_02",
      "beige_wall_001",
      "dark_rock",
    ]);
  });

  it("enforces CB-03 exportPolicy='game_only' and exact game-physics notice on every arena asset", () => {
    const expectedNotice = "게임 물리입니다. 실제 무기의 성능이 아닙니다";
    expect(ARENA_GAME_PHYSICS_NOTICE).toBe(expectedNotice);

    const arenaAssets = REAL_3D_ASSET_LIST.filter(
      (a) => a.category === "arena" || a.repoPath.startsWith("assets/models/arena/"),
    );
    expect(arenaAssets).toHaveLength(10);

    for (const asset of arenaAssets) {
      expect(asset.repoPath.startsWith("assets/models/arena/")).toBe(true);
      expect(asset.category).toBe("arena");
      expect(asset.license).toBe("CC0-1.0");
      expect(asset.exportPolicy).toBe("game_only");
      expect(asset.gameOnlyNotice).toBe(expectedNotice);
    }

    const nonArenaAssets = REAL_3D_ASSET_LIST.filter(
      (a) => !a.repoPath.startsWith("assets/models/arena/"),
    );
    for (const asset of nonArenaAssets) {
      expect(asset.exportPolicy).toBe("visual_only");
    }
  });

  it("verifies every GLB/planet asset exists on disk with exact SHA-256 and matching LEDGER.csv / CREDITS.md rows", () => {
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

  it("verifies all 5 Poly Haven PBR material sets (15 JPG maps) exist on disk with exact SHA-256 and LEDGER.csv rows", () => {
    const ledgerText = readFileSync(resolve(REPO_ROOT, "assets", "LEDGER.csv"), "utf8");
    const creditsText = readFileSync(resolve(REPO_ROOT, "CREDITS.md"), "utf8");

    for (const mat of REAL_MATERIAL_PBR_SET_LIST) {
      expect(mat.license).toBe("CC0-1.0");
      expect(mat.tileSizeM).toBeGreaterThan(0);
      for (const mapRef of [mat.maps.diff, mat.maps.norGl, mat.maps.arm]) {
        const absPath = resolve(REPO_ROOT, mapRef.repoPath);
        expect(existsSync(absPath), `Missing PBR map: ${mapRef.repoPath}`).toBe(true);
        expect(sha256File(absPath), `SHA-256 mismatch for ${mapRef.repoPath}`).toBe(mapRef.sha256);
        expect(ledgerText).toContain(mapRef.ledgerId);
        expect(ledgerText).toContain(mapRef.repoPath);
        expect(ledgerText).toContain(mapRef.sha256);
        expect(creditsText).toContain(mapRef.ledgerId);
      }
    }
  });

  it("supports lookup by id and formats non-empty attribution summary covering all providers", () => {
    expect(getRealAssetById("saturn_v")).toEqual(REAL_3D_ASSETS.saturnV);
    expect(getRealAssetById("arena_turret_single")?.exportPolicy).toBe("game_only");
    expect(getRealAssetById("arena_turret_single")?.gameOnlyNotice).toBe(
      ARENA_GAME_PHYSICS_NOTICE,
    );
    expect(getRealAssetById("rocket_modular_base")?.license).toBe("CC0-1.0");
    expect(getRealAssetById("water_bottle_prop")?.license).toBe("CC0-1.0");
    expect(getRealAssetById("race_future")?.license).toBe("CC0-1.0");
    expect(getRealAssetById("gate_finish")?.license).toBe("CC0-1.0");
    expect(getRealAssetById("boat_wsail")?.license).toBe("CC0-1.0");
    expect(getRealAssetById("ship_cargo_a")?.license).toBe("CC0-1.0");
    expect(getRealAssetById("explorer_rocket")?.license).toBe("LicenseRef-NASA-PublicDomain");
    expect(getRealAssetById("toy_car")?.license).toBe("CC0-1.0");
    expect(getRealAssetById("earth_2k")?.license).toBe("CC-BY-4.0");
    expect(getRealAssetById("nonexistent")).toBeUndefined();

    expect(getMaterialPbrSetById("blue_metal_plate")).toEqual(
      REAL_MATERIAL_PBR_SETS.blueMetalPlate,
    );
    expect(getMaterialPbrSetById("dark_rock")?.materialRole).toBe("rock-terrain");
    expect(getMaterialPbrSetById("unknown")).toBeUndefined();

    const summary = formatRealAssetsAttributionSummary();
    expect(summary).toContain("NASA");
    expect(summary).toContain("Khronos");
    expect(summary).toContain("Solar System Scope");
    expect(summary).toContain("Quaternius");
    expect(summary).toContain("Kenney");
    expect(summary).toContain("Poly Haven");
  });
});
