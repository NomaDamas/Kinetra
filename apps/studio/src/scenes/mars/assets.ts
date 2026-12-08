/**
 * CC0-1.0 Mars scene asset manifest (W-02b / W-02d).
 *
 * Every path, ledger ID, author, license, and SHA-256 hash matches `assets/LEDGER.csv`.
 * These files are checked in by W-02d (`8fdcda0`) and verified by `scripts/check_assets.py`.
 */

import type { MarsAssetRef, MarsGroundMaps } from "./types.ts";

export const MARS_GROUND_ALBEDO_ASSET: MarsAssetRef = {
  ledgerId: "asset-ph-terrain_red_01-diff-1k",
  path: "assets/scene/mars/terrain_red_01_diff_1k.jpg",
  license: "CC0-1.0",
  sha256: "sha256:f3f3fa6ebcddce22ece1fc8a343b469cbf67faefafac453ba53bce1fa28fc4b0",
  author: "Rob Tuytel, Poly Haven",
  visualProxy: true,
  proxyNote:
    "화성 표면의 측정 사진이 아니라 지구의 붉은 지면 사진(Poly Haven terrain_red_01)을 시각 대용으로 사용한다.",
};

export const MARS_GROUND_NORMAL_ASSET: MarsAssetRef = {
  ledgerId: "asset-ph-terrain_red_01-nor_gl-1k",
  path: "assets/scene/mars/terrain_red_01_nor_gl_1k.jpg",
  license: "CC0-1.0",
  sha256: "sha256:97b57469b655d40c2e4c39b7c5f8deb9cbaee2af16c0ee19cd85f435f48f1da6",
  author: "Rob Tuytel, Poly Haven",
  visualProxy: true,
  proxyNote:
    "화성 표면의 측정 법선 맵이 아니라 지구의 붉은 지면 사진(Poly Haven terrain_red_01, OpenGL Y+)을 시각 대용으로 사용한다.",
};

export const MARS_GROUND_ROUGHNESS_ASSET: MarsAssetRef = {
  ledgerId: "asset-ph-terrain_red_01-rough-1k",
  path: "assets/scene/mars/terrain_red_01_rough_1k.jpg",
  license: "CC0-1.0",
  sha256: "sha256:d28d3cb3cb1cff885eff978ebab96e2e887aad9c82294978554bc09ae00b2832",
  author: "Rob Tuytel, Poly Haven",
  visualProxy: true,
  proxyNote:
    "화성 표면의 측정 거칠기 맵이 아니라 지구의 붉은 지면 사진(Poly Haven terrain_red_01)을 시각 대용으로 사용한다.",
};

export const MARS_SKY_HDRI_ASSET: MarsAssetRef = {
  ledgerId: "asset-ph-syferfontein_1d_clear_puresky-1k",
  path: "assets/scene/mars/syferfontein_1d_clear_puresky_1k.hdr",
  license: "CC0-1.0",
  sha256: "sha256:d598873ab0acb88af990c54fd7a1634564d9ead0d5fd36f7a40da38c90632de2",
  author: "Greg Zaal (원본), Jarod Guest (하늘 편집), Poly Haven",
  visualProxy: true,
  proxyNote:
    "지평선 근처 낮은 해의 지구 맑은 하늘 HDRI(syferfontein_1d_clear_puresky)이며, 화성 하늘 색을 재현하지 않는 시각 대용이다.",
};

export const MARS_GROUND_MAPS: MarsGroundMaps = {
  albedo: MARS_GROUND_ALBEDO_ASSET,
  normalGl: MARS_GROUND_NORMAL_ASSET,
  roughness: MARS_GROUND_ROUGHNESS_ASSET,
};

export const MARS_SCENE_ASSETS: readonly MarsAssetRef[] = [
  MARS_GROUND_ALBEDO_ASSET,
  MARS_GROUND_NORMAL_ASSET,
  MARS_GROUND_ROUGHNESS_ASSET,
  MARS_SKY_HDRI_ASSET,
];
