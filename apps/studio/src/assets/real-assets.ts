/**
 * Verified real 3D asset catalog registered in `assets/LEDGER.csv` (A1-01 / A1-03 / V5).
 *
 * Every entry carries its exact ledger ID, SPDX license identifier, attribution
 * string, repository-relative path, SHA-256 digest, and visual default scale
 * metadata for Three.js / Halo viewport rendering.
 */

export type RealAssetKind = "glb-model" | "planet-texture" | "material-pbr";

export type RealAssetCategory =
  | "space"
  | "vehicle"
  | "maritime"
  | "prop"
  | "planet"
  | "material";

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
  readonly sourceUpAxis: "+Y" | "equirectangular" | "uv-tile";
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

export interface MaterialPbrMapRef {
  readonly ledgerId: string;
  readonly repoPath: string;
  readonly sha256: `sha256:${string}`;
  readonly sourceUrl: string;
}

export interface MaterialPbrSetEntry {
  readonly id: string;
  readonly name: string;
  readonly nameKo: string;
  readonly materialRole: "aluminum" | "steel" | "titanium-hull" | "polymer" | "rock-terrain";
  readonly license: "CC0-1.0";
  readonly author: string;
  readonly attribution: string;
  readonly tileSizeM: number;
  readonly maps: {
    readonly diff: MaterialPbrMapRef;
    readonly norGl: MaterialPbrMapRef;
    readonly arm: MaterialPbrMapRef;
  };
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
  explorerRocket: {
    id: "explorer_rocket",
    ledgerId: "asset-nasa-explorer_rocket-glb",
    name: "Explorer Jupiter-C Rocket",
    nameKo: "익스플로러 주피터-C 로켓",
    kind: "glb-model",
    category: "space",
    repoPath: "assets/models/space/explorer_rocket.glb",
    sha256: "sha256:6584639c0cdb982de8bfb24682c3f541789b73a396d11e95e564a78862393460",
    license: "LicenseRef-NASA-PublicDomain",
    author: "NASA (National Aeronautics and Space Administration)",
    attribution:
      "Explorer Jupiter-C Rocket 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).",
    sourceUrl:
      "https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Explorer%20Jupiter-C%20Rocket/Explorer%20Jupiter-C%20Rocket.glb",
    scale: {
      defaultScale: 0.42,
      targetSpanM: 2.8,
      sourceUpAxis: "+Y",
      dracoCompressed: true,
    },
  },
  mobileLauncherPad: {
    id: "mobile_launcher_pad",
    ledgerId: "asset-nasa-mobile_launcher_pad-glb",
    name: "NASA Mobile Launcher Pad",
    nameKo: "NASA 이동식 발사대 패드",
    kind: "glb-model",
    category: "space",
    repoPath: "assets/models/space/mobile_launcher_pad.glb",
    sha256: "sha256:b1678b4a1b9c286726b5efda03e0d1803e96edda4b723d94865dbe4946d6fcc6",
    license: "LicenseRef-NASA-PublicDomain",
    author: "NASA (National Aeronautics and Space Administration)",
    attribution:
      "Mobile Launcher (Pad Only) 3D Model, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).",
    sourceUrl:
      "https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/Mobile%20Launcher/Mobile%20Launcher%20(pad%20only).glb",
    scale: {
      defaultScale: 0.25,
      targetSpanM: 3.0,
      sourceUpAxis: "+Y",
      dracoCompressed: true,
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
  boatWsail: {
    id: "boat_wsail",
    ledgerId: "asset-quaternius-boat_wsail-glb",
    name: "Quaternius Boat With Sail",
    nameKo: "돛단 보트 (Quaternius)",
    kind: "glb-model",
    category: "maritime",
    repoPath: "assets/models/maritime/boat_wsail.glb",
    sha256: "sha256:dd0d959f66c058e2afcfc01227f80b83347b5105d324690596a0c0eb6e65fb95",
    license: "CC0-1.0",
    author: "Quaternius (Tomás Laulhé)",
    attribution: "BoatWSail 3D Model, Quaternius (Tomás Laulhé). CC0 1.0.",
    sourceUrl:
      "https://raw.githubusercontent.com/QuirkyCort/gears/master/public/models/Quaternius%20-%20Ships/BoatWSail.glb",
    scale: {
      defaultScale: 0.45,
      targetSpanM: 1.4,
      sourceUpAxis: "+Y",
      dracoCompressed: false,
    },
  },
  sailShip: {
    id: "sail_ship",
    ledgerId: "asset-quaternius-sail_ship-glb",
    name: "Quaternius Sail Ship",
    nameKo: "대형 범선 (Quaternius)",
    kind: "glb-model",
    category: "maritime",
    repoPath: "assets/models/maritime/sail_ship.glb",
    sha256: "sha256:797c86a5d558e543a623b7e963982f2c447941d79eeff19ee5ac77a4f02dc8ea",
    license: "CC0-1.0",
    author: "Quaternius (Tomás Laulhé)",
    attribution: "Sail Ship 3D Model, Quaternius (Tomás Laulhé). CC0 1.0.",
    sourceUrl:
      "https://raw.githubusercontent.com/QuirkyCort/gears/master/public/models/Quaternius%20-%20Ships/Sail%20ship.glb",
    scale: {
      defaultScale: 0.36,
      targetSpanM: 1.8,
      sourceUpAxis: "+Y",
      dracoCompressed: false,
    },
  },
  shipCargoA: {
    id: "ship_cargo_a",
    ledgerId: "asset-kenney-ship_cargo_a-glb",
    name: "Kenney Cargo Ship A",
    nameKo: "화물선 A (Kenney Watercraft)",
    kind: "glb-model",
    category: "maritime",
    repoPath: "assets/models/maritime/ship_cargo_a.glb",
    sha256: "sha256:db3bbb076894cee821ec9b24951e5537ebbdc5ab5413d6c17ffb7d4e649c14fb",
    license: "CC0-1.0",
    author: "Kenney (Kenney Vleugels)",
    attribution: "Watercraft Pack (ship-cargo-a), Kenney. CC0 1.0.",
    sourceUrl:
      "https://raw.githubusercontent.com/shorepine/kenney/main/3d/watercraft/ship-cargo-a.glb",
    scale: {
      defaultScale: 0.35,
      targetSpanM: 1.8,
      sourceUpAxis: "+Y",
      dracoCompressed: false,
    },
  },
  asteroidRock: {
    id: "asteroid_rock",
    ledgerId: "asset-nasa-asteroid_rock-glb",
    name: "1999 RQ36 Asteroid Rock",
    nameKo: "1999 RQ36 소행성 암석",
    kind: "glb-model",
    category: "prop",
    repoPath: "assets/models/props/asteroid_rock.glb",
    sha256: "sha256:644af15678447df90c2d9e85674809c7fc70f439e0865418aa6618a8483b7958",
    license: "LicenseRef-NASA-PublicDomain",
    author: "NASA/JPL-Caltech",
    attribution:
      "1999 RQ36 Asteroid 3D Model, NASA/JPL-Caltech, NASA 3D Resources. Public Domain (NASA Media Usage Guidelines).",
    sourceUrl:
      "https://raw.githubusercontent.com/nasa/NASA-3D-Resources/master/3D%20Models/1999%20RQ36%20asteroid/1999%20RQ36%20asteroid.glb",
    scale: {
      defaultScale: 0.65,
      targetSpanM: 0.75,
      sourceUpAxis: "+Y",
      dracoCompressed: false,
    },
  },
  rockLargeA: {
    id: "rock_large_a",
    ledgerId: "asset-kenney-rock_large_a-glb",
    name: "Kenney Large Terrain Rock A",
    nameKo: "대형 지형 바위 A (Kenney Nature)",
    kind: "glb-model",
    category: "prop",
    repoPath: "assets/models/props/rock_large_a.glb",
    sha256: "sha256:6dd15390fd96501dcd1454765a17ba61dbbd8d47705dfe5149c8dd92b353ce25",
    license: "CC0-1.0",
    author: "Kenney (Kenney Vleugels)",
    attribution: "Nature Kit (rock_largeA), Kenney. CC0 1.0.",
    sourceUrl:
      "https://raw.githubusercontent.com/shorepine/kenney/main/3d/nature/rock_largeA.glb",
    scale: {
      defaultScale: 0.85,
      targetSpanM: 0.9,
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

export const REAL_MATERIAL_PBR_SETS = {
  blueMetalPlate: {
    id: "blue_metal_plate",
    name: "Blue Metal Plate (Aluminum)",
    nameKo: "알루미늄 금속판 (Poly Haven blue_metal_plate)",
    materialRole: "aluminum",
    license: "CC0-1.0",
    author: "Rob Tuytel",
    attribution: "blue_metal_plate, Rob Tuytel, Poly Haven. CC0 1.0.",
    tileSizeM: 1.0,
    maps: {
      diff: {
        ledgerId: "asset-ph-blue_metal_plate-diff-1k",
        repoPath: "assets/textures/materials/blue_metal_plate/blue_metal_plate_diff_1k.jpg",
        sha256: "sha256:a0162bffce47d4a35613a12af22571b28c18412dc5805cbb69eac343554ef750",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/blue_metal_plate/blue_metal_plate_diff_1k.jpg",
      },
      norGl: {
        ledgerId: "asset-ph-blue_metal_plate-nor_gl-1k",
        repoPath: "assets/textures/materials/blue_metal_plate/blue_metal_plate_nor_gl_1k.jpg",
        sha256: "sha256:970f0273c9e2e3b4fc8338bfd58a28c413b70ac4d1734d9dc8a136724bde56e6",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/blue_metal_plate/blue_metal_plate_nor_gl_1k.jpg",
      },
      arm: {
        ledgerId: "asset-ph-blue_metal_plate-arm-1k",
        repoPath: "assets/textures/materials/blue_metal_plate/blue_metal_plate_arm_1k.jpg",
        sha256: "sha256:9321b539fe9cf0136ea04c3405b95ae82383f31c258b9c0e37ff8a1e577b637f",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/blue_metal_plate/blue_metal_plate_arm_1k.jpg",
      },
    },
  },
  metalPlate02: {
    id: "metal_plate_02",
    name: "Metal Plate 02 (Steel)",
    nameKo: "강철 금속판 (Poly Haven metal_plate_02)",
    materialRole: "steel",
    license: "CC0-1.0",
    author: "Rob Tuytel",
    attribution: "metal_plate_02, Rob Tuytel, Poly Haven. CC0 1.0.",
    tileSizeM: 1.0,
    maps: {
      diff: {
        ledgerId: "asset-ph-metal_plate_02-diff-1k",
        repoPath: "assets/textures/materials/metal_plate_02/metal_plate_02_diff_1k.jpg",
        sha256: "sha256:6e80877d0e9d5973d96298c6091df7ace906b0a6760afc4f3592e4855f3f1d4c",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/metal_plate_02/metal_plate_02_diff_1k.jpg",
      },
      norGl: {
        ledgerId: "asset-ph-metal_plate_02-nor_gl-1k",
        repoPath: "assets/textures/materials/metal_plate_02/metal_plate_02_nor_gl_1k.jpg",
        sha256: "sha256:58736fbb8aa4fc6690cf8152b174db65caf22a766375b625fb0087e1bc955bc7",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/metal_plate_02/metal_plate_02_nor_gl_1k.jpg",
      },
      arm: {
        ledgerId: "asset-ph-metal_plate_02-arm-1k",
        repoPath: "assets/textures/materials/metal_plate_02/metal_plate_02_arm_1k.jpg",
        sha256: "sha256:e099a8385d53f4a515b7e0ce94f85d88657fcac49c23979474f5394b22dd550b",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/metal_plate_02/metal_plate_02_arm_1k.jpg",
      },
    },
  },
  corrugatedIron02: {
    id: "corrugated_iron_02",
    name: "Corrugated Iron 02 (Titanium / Hull)",
    nameKo: "티타늄·선체 외판 (Poly Haven corrugated_iron_02)",
    materialRole: "titanium-hull",
    license: "CC0-1.0",
    author: "Sergej Majboroda (Photography); Jenelle van Heerden (Processing)",
    attribution:
      "corrugated_iron_02, Sergej Majboroda & Jenelle van Heerden, Poly Haven. CC0 1.0.",
    tileSizeM: 1.2,
    maps: {
      diff: {
        ledgerId: "asset-ph-corrugated_iron_02-diff-1k",
        repoPath: "assets/textures/materials/corrugated_iron_02/corrugated_iron_02_diff_1k.jpg",
        sha256: "sha256:7a7b43099d015c1b08ebb175da5965caeae44b86de65a727b3fffa20a7c69a93",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/corrugated_iron_02/corrugated_iron_02_diff_1k.jpg",
      },
      norGl: {
        ledgerId: "asset-ph-corrugated_iron_02-nor_gl-1k",
        repoPath: "assets/textures/materials/corrugated_iron_02/corrugated_iron_02_nor_gl_1k.jpg",
        sha256: "sha256:9743c93668689c36a67e9c4dc8d6a0870fe91202f82dcdaf70ddc330c12f9ecb",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/corrugated_iron_02/corrugated_iron_02_nor_gl_1k.jpg",
      },
      arm: {
        ledgerId: "asset-ph-corrugated_iron_02-arm-1k",
        repoPath: "assets/textures/materials/corrugated_iron_02/corrugated_iron_02_arm_1k.jpg",
        sha256: "sha256:da4197f5b3e199ef693082836ca803f9d5cad2b4998a1c1c3dc4ac384f93a890",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/corrugated_iron_02/corrugated_iron_02_arm_1k.jpg",
      },
    },
  },
  beigeWall001: {
    id: "beige_wall_001",
    name: "Beige Wall 001 (POM / Polymer)",
    nameKo: "POM·폴리머 표면 (Poly Haven beige_wall_001)",
    materialRole: "polymer",
    license: "CC0-1.0",
    author: "Dimitrios Savva (Photography); Rico Cilliers (Processing)",
    attribution: "beige_wall_001, Dimitrios Savva & Rico Cilliers, Poly Haven. CC0 1.0.",
    tileSizeM: 1.0,
    maps: {
      diff: {
        ledgerId: "asset-ph-beige_wall_001-diff-1k",
        repoPath: "assets/textures/materials/beige_wall_001/beige_wall_001_diff_1k.jpg",
        sha256: "sha256:72104704d0b9bd3713c5f6238971252b63eccf6e61263059c674caa8f3d0fa6d",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/beige_wall_001/beige_wall_001_diff_1k.jpg",
      },
      norGl: {
        ledgerId: "asset-ph-beige_wall_001-nor_gl-1k",
        repoPath: "assets/textures/materials/beige_wall_001/beige_wall_001_nor_gl_1k.jpg",
        sha256: "sha256:cec747be50f91da0693986080b6f59ef868d53cb2ab7d577982165ece63ed75e",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/beige_wall_001/beige_wall_001_nor_gl_1k.jpg",
      },
      arm: {
        ledgerId: "asset-ph-beige_wall_001-arm-1k",
        repoPath: "assets/textures/materials/beige_wall_001/beige_wall_001_arm_1k.jpg",
        sha256: "sha256:2382c7cccde8baedb61830a3c61264c5567aca4fbf825425fcc0544d40323f3d",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/beige_wall_001/beige_wall_001_arm_1k.jpg",
      },
    },
  },
  darkRock: {
    id: "dark_rock",
    name: "Dark Rock (Rock / Terrain)",
    nameKo: "암석·지형 표면 (Poly Haven dark_rock)",
    materialRole: "rock-terrain",
    license: "CC0-1.0",
    author: "Amal Kumar",
    attribution: "dark_rock, Amal Kumar, Poly Haven. CC0 1.0.",
    tileSizeM: 1.5,
    maps: {
      diff: {
        ledgerId: "asset-ph-dark_rock-diff-1k",
        repoPath: "assets/textures/materials/dark_rock/dark_rock_diff_1k.jpg",
        sha256: "sha256:7e1148b1749b2200de463b943d4c8994bb24467c96418aa3c283bf65c30e7300",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/dark_rock/dark_rock_diff_1k.jpg",
      },
      norGl: {
        ledgerId: "asset-ph-dark_rock-nor_gl-1k",
        repoPath: "assets/textures/materials/dark_rock/dark_rock_nor_gl_1k.jpg",
        sha256: "sha256:0693d68d1a01b07389c7db22f56f9519ef572135bc2c1e59afbcdb6f52130fcc",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/dark_rock/dark_rock_nor_gl_1k.jpg",
      },
      arm: {
        ledgerId: "asset-ph-dark_rock-arm-1k",
        repoPath: "assets/textures/materials/dark_rock/dark_rock_arm_1k.jpg",
        sha256: "sha256:face3801e899586af4868008705fcd5fe7a587aae88a13f18aadc3b2568300ca",
        sourceUrl:
          "https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/dark_rock/dark_rock_arm_1k.jpg",
      },
    },
  },
} as const satisfies Record<string, MaterialPbrSetEntry>;

export type RealAssetKey = keyof typeof REAL_3D_ASSETS;
export type MaterialPbrSetKey = keyof typeof REAL_MATERIAL_PBR_SETS;

export const REAL_3D_ASSET_LIST: readonly RealAssetEntry[] = Object.values(REAL_3D_ASSETS);
export const REAL_MATERIAL_PBR_SET_LIST: readonly MaterialPbrSetEntry[] =
  Object.values(REAL_MATERIAL_PBR_SETS);

export function getRealAssetById(id: string): RealAssetEntry | undefined {
  return REAL_3D_ASSET_LIST.find((entry) => entry.id === id);
}

export function getMaterialPbrSetById(id: string): MaterialPbrSetEntry | undefined {
  return REAL_MATERIAL_PBR_SET_LIST.find((entry) => entry.id === id);
}

export function listRealAssetsByKind(kind: RealAssetKind): readonly RealAssetEntry[] {
  return REAL_3D_ASSET_LIST.filter((entry) => entry.kind === kind);
}

export function listRealAssetsByCategory(category: RealAssetCategory): readonly RealAssetEntry[] {
  return REAL_3D_ASSET_LIST.filter((entry) => entry.category === category);
}

export function formatRealAssetsAttributionSummary(): string {
  const modelLines = REAL_3D_ASSET_LIST.map(
    (a) => `${a.name} (${a.license}) — ${a.attribution}`,
  );
  const matLines = REAL_MATERIAL_PBR_SET_LIST.map(
    (m) => `${m.name} (${m.license}) — ${m.attribution}`,
  );
  return [...modelLines, ...matLines].join("\n");
}
