/**
 * Verified real 3D asset catalog registered in `assets/LEDGER.csv` (A1-01 / V5).
 *
 * Every entry carries its exact ledger ID, SPDX license identifier, attribution
 * string, repository-relative path, SHA-256 digest, and visual default scale
 * metadata for Three.js / Halo viewport rendering.
 */

export type RealAssetKind = "glb-model" | "planet-texture";

export type RealAssetCategory = "space" | "vehicle" | "planet";

export type RealAssetSpdxLicense =
  | "LicenseRef-NASA-PublicDomain"
  | "CC0-1.0"
  | "CC-BY-4.0";

export interface RealAssetScaleMetadata {
  /** Default uniform visual scale in Three.js showcase units (1 unit = 1 m). */
  readonly defaultScale: number;
  /** Target visual height or length in metres when normalized to unit bbox. */
  readonly targetSpanM: number;
  /** Up axis of the raw glTF/texture asset before Kinetra Z-up conversion. */
  readonly sourceUpAxis: "+Y" | "equirectangular";
  /** True when the GLB uses `KHR_draco_mesh_compression` (needs DRACOLoader). */
  readonly dracoCompressed: boolean;
}

export interface RealAssetEntry {
  readonly id: string;
  readonly ledgerId: string;
  readonly name: string;
  readonly nameKo: string;
  readonly kind: RealAssetKind;
  readonly category: RealAssetCategory;
  readonly repoPath: string;
  readonly sha256: `sha256:${string}`;
  readonly license: RealAssetSpdxLicense;
  readonly author: string;
  readonly attribution: string;
  readonly sourceUrl: string;
  readonly scale: RealAssetScaleMetadata;
}

export const REAL_3D_ASSETS = {
  saturnV: {
    id: "saturn_v",
    ledgerId: "asset-nasa-saturn_v-glb",
    name: "Saturn V Launch Vehicle",
    nameKo: "새턴 V 다단 발사체",
    kind: "glb-model",
    category: "space",
    repoPath: "assets/models/space/saturn_v.glb",
    sha256: "sha256:6c44497bce54ee0b09d0edb8e33a6f484762a320dab1c54b383e434f5bba06b5",
    license: "LicenseRef-NASA-PublicDomain",
    author: "NASA (National Aeronautics and Space Administration)",
    attribution:
      "Saturn V 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).",
    sourceUrl:
      "https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Saturn%20V/Saturn%20V.glb",
    scale: {
      defaultScale: 0.28,
      targetSpanM: 3.6,
      sourceUpAxis: "+Y",
      dracoCompressed: false,
    },
  },
  perseveranceRover: {
    id: "perseverance_rover",
    ledgerId: "asset-nasa-perseverance_rover-glb",
    name: "Mars 2020 Perseverance Rover",
    nameKo: "마스 2020 퍼서비어런스 로버",
    kind: "glb-model",
    category: "space",
    repoPath: "assets/models/space/perseverance_rover.glb",
    sha256: "sha256:10db7c03a5e63a5a3b3e7baa6243aa4918ba045fa8ff0a731d0217491adc727f",
    license: "LicenseRef-NASA-PublicDomain",
    author: "NASA/JPL-Caltech",
    attribution:
      "Mars 2020 Perseverance Rover 3D Model, NASA/JPL-Caltech, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).",
    sourceUrl:
      "https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Mars%202020%20Perseverance%20Rover/Mars%202020%20Perseverance%20Rover.glb",
    scale: {
      defaultScale: 0.011,
      targetSpanM: 2.0,
      sourceUpAxis: "+Y",
      dracoCompressed: true,
    },
  },
  apolloLunarModule: {
    id: "apollo_lunar_module",
    ledgerId: "asset-nasa-apollo_lunar_module-glb",
    name: "Apollo Lunar Module",
    nameKo: "아폴로 달 착륙선",
    kind: "glb-model",
    category: "space",
    repoPath: "assets/models/space/apollo_lunar_module.glb",
    sha256: "sha256:379101dfcee399267addf771709107c35e826b0b9e5233272f123e4c8a585c4e",
    license: "LicenseRef-NASA-PublicDomain",
    author: "NASA (National Aeronautics and Space Administration)",
    attribution:
      "Apollo Lunar Module 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).",
    sourceUrl:
      "https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Apollo%20Lunar%20Module/Apollo%20Lunar%20Module.glb",
    scale: {
      defaultScale: 0.34,
      targetSpanM: 2.2,
      sourceUpAxis: "+Y",
      dracoCompressed: true,
    },
  },
  iss: {
    id: "iss",
    ledgerId: "asset-nasa-iss-glb",
    name: "International Space Station (ISS)",
    nameKo: "국제우주정거장 (ISS)",
    kind: "glb-model",
    category: "space",
    repoPath: "assets/models/space/iss.glb",
    sha256: "sha256:2ba4427413b0dd89a33d2acaf962dea8a96a3b1d8dceda05cc7aad547ffd3d16",
    license: "LicenseRef-NASA-PublicDomain",
    author: "NASA (National Aeronautics and Space Administration)",
    attribution:
      "International Space Station (ISS) 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).",
    sourceUrl:
      "https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/International%20Space%20Station%20(ISS)%20(B)/International%20Space%20Station%20(ISS)%20(B).glb",
    scale: {
      defaultScale: 0.06,
      targetSpanM: 2.8,
      sourceUpAxis: "+Y",
      dracoCompressed: true,
    },
  },
  toyCar: {
    id: "toy_car",
    ledgerId: "asset-khronos-toy_car-glb",
    name: "Khronos Toy Car (Unbranded 4-Wheel Vehicle)",
    nameKo: "상표 없는 4륜 차량 (ToyCar)",
    kind: "glb-model",
    category: "vehicle",
    repoPath: "assets/models/vehicles/toy_car.glb",
    sha256: "sha256:01a60862de55cd4b9f3acfab0b0def86451800f9c42467fcd61052c16cb9838c",
    license: "CC0-1.0",
    author: "Khronos Group / Eric Chadwick (glTF Sample Assets)",
    attribution:
      "ToyCar glTF 2.0 Sample Model, Khronos Group (glTF-Sample-Assets). CC0 1.0.",
    sourceUrl:
      "https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/ToyCar/glTF-Binary/ToyCar.glb",
    scale: {
      defaultScale: 36.0,
      targetSpanM: 1.5,
      sourceUpAxis: "+Y",
      dracoCompressed: false,
    },
  },
  earthTexture2k: {
    id: "earth_2k",
    ledgerId: "asset-sss-earth-2k",
    name: "Earth 2K Daymap Texture",
    nameKo: "지구 2K 주간 표면 텍스처",
    kind: "planet-texture",
    category: "planet",
    repoPath: "assets/textures/planets/earth_2k.jpg",
    sha256: "sha256:767ee1dc6eb3802699bfccf6f264880f8acd0b80de3191cd24984fe279b07b7c",
    license: "CC-BY-4.0",
    author: "Solar System Scope (INOVE)",
    attribution:
      "2k Earth Daymap Texture, Solar System Scope (INOVE), CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
    sourceUrl:
      "https://upload.wikimedia.org/wikipedia/commons/c/c3/Solarsystemscope_texture_2k_earth_daymap.jpg",
    scale: {
      defaultScale: 1.0,
      targetSpanM: 2.0,
      sourceUpAxis: "equirectangular",
      dracoCompressed: false,
    },
  },
  marsTexture2k: {
    id: "mars_2k",
    ledgerId: "asset-sss-mars-2k",
    name: "Mars 2K Surface Texture",
    nameKo: "화성 2K 표면 텍스처",
    kind: "planet-texture",
    category: "planet",
    repoPath: "assets/textures/planets/mars_2k.jpg",
    sha256: "sha256:2d187f3e77a98eaa8cea5f4cc722f633c122ef170b9e94ace6b5fb6cbc3f8e01",
    license: "CC-BY-4.0",
    author: "Solar System Scope (INOVE)",
    attribution:
      "2k Mars Texture, Solar System Scope (INOVE), CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
    sourceUrl:
      "https://upload.wikimedia.org/wikipedia/commons/4/46/Solarsystemscope_texture_2k_mars.jpg",
    scale: {
      defaultScale: 1.0,
      targetSpanM: 1.8,
      sourceUpAxis: "equirectangular",
      dracoCompressed: false,
    },
  },
  moonTexture2k: {
    id: "moon_2k",
    ledgerId: "asset-sss-moon-2k",
    name: "Moon 2K Surface Texture",
    nameKo: "달 2K 표면 텍스처",
    kind: "planet-texture",
    category: "planet",
    repoPath: "assets/textures/planets/moon_2k.jpg",
    sha256: "sha256:2764ba6535ea0481a062846ee033cc7a909dae05b31a8fd13f3e98f3a7fd92bd",
    license: "CC-BY-4.0",
    author: "Solar System Scope (INOVE)",
    attribution:
      "2k Moon Texture, Solar System Scope (INOVE), CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
    sourceUrl:
      "https://upload.wikimedia.org/wikipedia/commons/2/26/Solarsystemscope_texture_2k_moon.jpg",
    scale: {
      defaultScale: 1.0,
      targetSpanM: 1.35,
      sourceUpAxis: "equirectangular",
      dracoCompressed: false,
    },
  },
} as const satisfies Record<string, RealAssetEntry>;

export type RealAssetKey = keyof typeof REAL_3D_ASSETS;

export const REAL_3D_ASSET_LIST: readonly RealAssetEntry[] = Object.values(REAL_3D_ASSETS);

export function getRealAssetById(id: string): RealAssetEntry | undefined {
  return REAL_3D_ASSET_LIST.find((entry) => entry.id === id);
}

export function listRealAssetsByKind(kind: RealAssetKind): readonly RealAssetEntry[] {
  return REAL_3D_ASSET_LIST.filter((entry) => entry.kind === kind);
}

export function formatRealAssetsAttributionSummary(): string {
  return REAL_3D_ASSET_LIST.map((a) => `${a.name} (${a.license}) — ${a.attribution}`).join("\n");
}
