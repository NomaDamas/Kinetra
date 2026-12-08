/**
 * W-02a Earth Plain Scene — types, asset manifest, and descriptor/builder.
 *
 * Authority:
 * - Issue #78 `[W-02a] 지구 평지` (parent W-02 #77)
 * - W-01 `data/bodies/earth.json` (`docs/architecture/bodies.md`, rule C4: no gravity literals in code)
 * - W-02d `assets/scene/earth/` + `assets/LEDGER.csv` (Poly Haven CC0-1.0 ground maps & pure-sky HDRI)
 * - `docs/architecture/client-adapter.md` G4: SI metres, right-handed +Z up; renderer coordinate conversion
 *   happens strictly at the client boundary.
 *
 * Scope: flat Earth plain (ground plane, daytime sky, sunlight, shadows, horizon, scale reference).
 * Terrain elevation/undulation is explicitly out of scope for W-02a.
 */

import type { Badge, Body, Source } from "@kinetra/schemas";

export type Vec3 = readonly [number, number, number];
export type RgbHex = `#${string}`;

export type EarthAssetRole = "albedo" | "normal_gl" | "roughness" | "sky_hdri";

export interface SceneAssetRef {
  /** Ledger row ID in `assets/LEDGER.csv`. */
  readonly ledgerId: string;
  /** Repo-relative path to the unmodified CC0 asset file. */
  readonly repoPath: string;
  /** Role of this file inside the scene material/sky setup. */
  readonly role: EarthAssetRole;
  /** Color encoding expected by a PBR renderer. */
  readonly colorSpace: "srgb" | "linear" | "hdr-linear";
  /** SPDX license identifier recorded in `assets/LEDGER.csv`. */
  readonly license: "CC0-1.0";
  /** Author recorded in `assets/LEDGER.csv`. */
  readonly author: string;
  /** Content digest (`sha256:...`) recorded in `assets/LEDGER.csv`. */
  readonly sha256: `sha256:${string}`;
  /** Pixel dimensions `[width, height]`. */
  readonly dimensionsPx: readonly [number, number];
}

export interface EarthSceneAssets {
  readonly ground: {
    readonly albedo: SceneAssetRef;
    readonly normalGl: SceneAssetRef;
    readonly roughness: SceneAssetRef;
  };
  readonly sky: {
    readonly hdri: SceneAssetRef;
  };
}

export interface EarthGroundDescriptor {
  /** Flat plain: always `"flat_plane"` for W-02a (terrain relief is out of scope). */
  readonly geometryKind: "flat_plane";
  /** World-frame surface elevation in metres (+Z up, matches MJCF z = 0 ground plane). */
  readonly elevationM: 0;
  /** World-frame surface normal (+Z up). */
  readonly normal: Vec3;
  /** Visual half-extent [m] from origin in X and Y (total span = 2 * extentM). */
  readonly extentM: number;
  /** Physical size [m] represented by one tile of the 1k grass_ground PBR map. */
  readonly tileSizeM: number;
  /** UV repeat count `[u, v]` derived deterministically from `(2 * extentM) / tileSizeM`. */
  readonly uvRepeat: readonly [number, number];
  /** PBR material properties (dielectric soil/grass, OpenGL Y+ normal map). */
  readonly material: {
    readonly metalness: number;
    readonly roughnessScale: number;
    readonly normalScale: readonly [number, number];
    readonly normalConvention: "opengl-y-plus";
    readonly baseTintHex: RgbHex;
    readonly receiveShadow: true;
    readonly castShadow: false;
  };
  /** Visual-only honesty note (physics friction comes from `data/bodies/earth.json`, not textures). */
  readonly physicsNote: string;
}

export interface EarthSkyDescriptor {
  readonly hdri: SceneAssetRef;
  readonly projection: "equirectangular";
  readonly toneMapping: "aces-filmic";
  readonly exposure: number;
  /** Analytical daylight gradient fallback / backdrop stops (zenith → mid-sky → horizon). */
  readonly gradient: {
    readonly zenithHex: RgbHex;
    readonly midSkyHex: RgbHex;
    readonly horizonHex: RgbHex;
    readonly groundBounceHex: RgbHex;
  };
  /** Atmospheric haze/fog near the horizon to separate sky and distant plain cleanly. */
  readonly horizon: {
    readonly visible: true;
    readonly hazeColorHex: RgbHex;
    readonly fogNearM: number;
    readonly fogFarM: number;
    readonly skyDomeRadiusM: number;
  };
}

export interface EarthSunlightDescriptor {
  /** Sun elevation angle above horizon [deg] (clear daytime sky, strong legible ground shadows). */
  readonly elevationDeg: number;
  /** Sun azimuth angle [deg] in +Z-up world frame (0° = +X, 90° = +Y). */
  readonly azimuthDeg: number;
  /** Unit vector pointing FROM origin TOWARD the sun in +Z-up world frame. */
  readonly directionToSun: Vec3;
  /** Relative irradiance factor normalized to Earth's cited TOA insolation (`body.insolation.value`). */
  readonly insolationWm2: number;
  readonly insolationBadge: Badge;
  readonly insolationSource: Source;
  /** Directional sunlight intensity in renderer linear units (scaled from `body.insolation.value`). */
  readonly intensity: number;
  /** Warm-white daytime sun tint. */
  readonly colorHex: RgbHex;
  /** Hemisphere sky-fill light representing Rayleigh-scattered blue sky + grass bounce. */
  readonly hemisphereFill: {
    readonly skyColorHex: RgbHex;
    readonly groundColorHex: RgbHex;
    readonly intensity: number;
  };
  /** Directional shadow-map configuration for crisp, grounded contact shadows. */
  readonly shadow: {
    readonly enabled: true;
    readonly mapSizePx: number;
    readonly frustumHalfExtentM: number;
    readonly nearM: number;
    readonly farM: number;
    readonly bias: number;
    readonly normalBias: number;
    readonly pcfSoftnessPx: number;
  };
}

export interface ScaleGridSpec {
  /** Minor grid spacing [m] (1 m). */
  readonly minorStepM: number;
  /** Major grid spacing [m] (10 m). */
  readonly majorStepM: number;
  /** Half-extent of the subtle scale grid around origin [m]. */
  readonly halfExtentM: number;
  /** World elevation offset [m] above z=0 to avoid z-fighting. */
  readonly zOffsetM: number;
  readonly minorColorHex: RgbHex;
  readonly majorColorHex: RgbHex;
  readonly minorOpacity: number;
  readonly majorOpacity: number;
}

export interface ScaleMarkerSpec {
  readonly id: string;
  readonly label: string;
  /** Position in +Z-up world metres `[x, y, z]` (base at z = 0). */
  readonly positionM: Vec3;
  /** Marker height [m] (e.g. 1 m reference post / distance rings). */
  readonly heightM: number;
  /** Marker footprint radius [m]. */
  readonly radiusM: number;
  readonly colorHex: RgbHex;
  readonly castShadow: true;
  readonly receiveShadow: true;
}

export interface EarthScaleReferenceDescriptor {
  readonly grid: ScaleGridSpec;
  /** Distance markers along +X/+Y plus an origin reference post so human/vehicle scale is immediate. */
  readonly markers: readonly ScaleMarkerSpec[];
  /** Axis indicator lengths [m] at origin (`+X` east, `+Y` north, `+Z` up). */
  readonly originAxisLengthM: number;
}

export interface EarthCameraPreset {
  /** Camera eye position in +Z-up world metres. */
  readonly positionM: Vec3;
  /** Look-at target in +Z-up world metres. */
  readonly targetM: Vec3;
  /** World up axis (`[0, 0, 1]` per G4). */
  readonly up: Vec3;
  readonly fovDeg: number;
  readonly nearM: number;
  readonly farM: number;
}

/**
 * Physical context read directly from `data/bodies/earth.json` (W-01) — never hardcoded in client code.
 * Preserves provenance badges and sources (V5).
 */
export interface EarthBodyVisualContext {
  readonly planetId: "earth";
  readonly planetName: string;
  readonly planetLabelKo: "지구";
  readonly atmosphereDensityKgPerM3: number;
  readonly atmosphereDensityBadge: Badge;
  readonly insolationWm2: number;
  readonly insolationBadge: Badge;
  readonly groundFrictionNominal: number;
  readonly groundFrictionBadge: Badge;
  readonly hasAtmosphere: boolean;
  /** Provenance reminder: scene textures/HDRI are visual-only; physics uses `data/bodies/earth.json`. */
  readonly visualDisclaimer: string;
}

export interface EarthPlainSceneDescriptor {
  readonly schemaVersion: 1;
  readonly sceneId: "w02a-earth-plain";
  readonly planet: "earth";
  /** World coordinate convention (client-adapter.md G4). */
  readonly coordinateFrame: {
    readonly handedness: "right-handed";
    readonly upAxis: "+Z";
    readonly units: "m";
  };
  readonly body: EarthBodyVisualContext;
  readonly assets: EarthSceneAssets;
  readonly ground: EarthGroundDescriptor;
  readonly sky: EarthSkyDescriptor;
  readonly sunlight: EarthSunlightDescriptor;
  readonly scaleReference: EarthScaleReferenceDescriptor;
  readonly camera: EarthCameraPreset;
  /** Honesty label: scene preview is visual only and never a verdict. */
  readonly honestyLabel: string;
}

export interface EarthPlainSceneOptions {
  /** Override ground visual half-extent [m] (default 250 m → 500 m × 500 m plain). */
  readonly groundExtentM?: number;
  /** Override ground texture tile size [m] (default 4 m). */
  readonly tileSizeM?: number;
  /** Override sun elevation [deg] in (5, 85] (default 43°, matching Kloofendal 43d HDRI). */
  readonly sunElevationDeg?: number;
  /** Override sun azimuth [deg] (default 35°). */
  readonly sunAzimuthDeg?: number;
  /** Override shadow map resolution [px] (power of two, default 2048). */
  readonly shadowMapSizePx?: number;
}

/**
 * Verified CC0-1.0 Earth scene assets from W-02d (`assets/LEDGER.csv` rows 19–21, 28).
 * Every path, sha256, author, and SPDX identifier matches `assets/LEDGER.csv` verbatim.
 */
export const EARTH_SCENE_ASSETS: EarthSceneAssets = {
  ground: {
    albedo: {
      ledgerId: "asset-ph-grass_ground-diff-1k",
      repoPath: "assets/scene/earth/grass_ground_diff_1k.jpg",
      role: "albedo",
      colorSpace: "srgb",
      license: "CC0-1.0",
      author: "Charlotte Baglioni",
      sha256: "sha256:a79cc5ed65af0f80261b39a383b64a8c5272c5144d724deb43dbc29f0e4cd19b",
      dimensionsPx: [1024, 1024],
    },
    normalGl: {
      ledgerId: "asset-ph-grass_ground-nor_gl-1k",
      repoPath: "assets/scene/earth/grass_ground_nor_gl_1k.jpg",
      role: "normal_gl",
      colorSpace: "linear",
      license: "CC0-1.0",
      author: "Charlotte Baglioni",
      sha256: "sha256:7000e2ccd479bb7b66dcdf4faef7b47554324566886314ca620cbf03e274e826",
      dimensionsPx: [1024, 1024],
    },
    roughness: {
      ledgerId: "asset-ph-grass_ground-rough-1k",
      repoPath: "assets/scene/earth/grass_ground_rough_1k.jpg",
      role: "roughness",
      colorSpace: "linear",
      license: "CC0-1.0",
      author: "Charlotte Baglioni",
      sha256: "sha256:111341f948b7e073edf7ac6add8777e1bf10df8959400df3863243e89bbc8c08",
      dimensionsPx: [1024, 1024],
    },
  },
  sky: {
    hdri: {
      ledgerId: "asset-ph-kloofendal_43d_clear_puresky-1k",
      repoPath: "assets/scene/earth/kloofendal_43d_clear_puresky_1k.hdr",
      role: "sky_hdri",
      colorSpace: "hdr-linear",
      license: "CC0-1.0",
      author: "Greg Zaal",
      sha256: "sha256:de7ba9d0b070470dbb70d0144294c8708068df353537b26ab59c394707e84377",
      dimensionsPx: [1024, 512],
    },
  },
} as const;

/** Default visual tuning constants for the Earth plain (non-physical visual defaults, badge `default`). */
export const EARTH_SCENE_DEFAULTS = {
  groundExtentM: 250,
  tileSizeM: 4,
  /** Matches Kloofendal 43d Clear (Pure Sky) solar elevation (~43°). */
  sunElevationDeg: 43,
  sunAzimuthDeg: 35,
  /** Reference solar constant used to normalize renderer sun intensity across planets (1361 W/m² → 3.0). */
  sunIntensityAtEarthInsolation: 3.0,
  /** Earth reference irradiance [W/m²] for relative scaling across bodies (matches NASA Earth TOA solar constant). */
  referenceInsolationWm2: 1361.0,
  shadowMapSizePx: 2048,
  shadowFrustumHalfExtentM: 35,
  fogNearM: 85,
  fogFarM: 260,
  skyDomeRadiusM: 420,
} as const;

/** Convert solar elevation & azimuth [deg] to a unit direction vector pointing toward the sun in +Z-up frame. */
export function sunDirectionFromAngles(elevationDeg: number, azimuthDeg: number): Vec3 {
  const el = (elevationDeg * Math.PI) / 180;
  const az = (azimuthDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  const x = cosEl * Math.cos(az);
  const y = cosEl * Math.sin(az);
  const z = Math.sin(el);
  const len = Math.hypot(x, y, z);
  return [x / len, y / len, z / len];
}

/**
 * Convert a Kinetra +Z-up right-handed vector `[x, y, z]` into Three.js +Y-up right-handed `[x, z, -y]`.
 * Preserves handedness (`det = +1`) so scenes render upright without flipping chirality.
 */
export function zUpToYUp(v: Vec3): Vec3 {
  return [v[0], v[2], -v[1]];
}

/**
 * Validate that a `Body` payload is the Earth body definition from `data/bodies/earth.json`
 * and carries finite positive physical quantities with provenance.
 */
export function assertEarthBody(body: Body): void {
  if (body.id !== "earth") {
    throw new Error(`Earth plain scene requires body.id === "earth", got "${body.id}"`);
  }
  if (!Number.isFinite(body.insolation.value) || body.insolation.value <= 0) {
    throw new Error(`Earth body insolation must be finite and > 0, got ${String(body.insolation.value)}`);
  }
  if (!Number.isFinite(body.atmosphere_density.value) || body.atmosphere_density.value <= 0) {
    throw new Error(
      `Earth body atmosphere_density must be finite and > 0, got ${String(body.atmosphere_density.value)}`,
    );
  }
  if (!Number.isFinite(body.gravity.value) || body.gravity.value <= 0) {
    throw new Error(`Earth body gravity must be finite and > 0, got ${String(body.gravity.value)}`);
  }
  if (body.ground_friction.key !== "ground_friction") {
    throw new Error(`Earth body ground_friction.key must be "ground_friction"`);
  }
}

/**
 * Deterministically build the Earth plain scene descriptor from `data/bodies/earth.json` (`Body`).
 *
 * Pure function: identical `body` + `options` always produce byte-for-byte identical descriptors.
 * Never embeds gravity literals; reads insolation, atmosphere density, and friction provenance
 * directly from `body`.
 */
export function buildEarthPlainScene(
  body: Body,
  options: EarthPlainSceneOptions = {},
): EarthPlainSceneDescriptor {
  assertEarthBody(body);

  const groundExtentM = options.groundExtentM ?? EARTH_SCENE_DEFAULTS.groundExtentM;
  const tileSizeM = options.tileSizeM ?? EARTH_SCENE_DEFAULTS.tileSizeM;
  const sunElevationDeg = options.sunElevationDeg ?? EARTH_SCENE_DEFAULTS.sunElevationDeg;
  const sunAzimuthDeg = options.sunAzimuthDeg ?? EARTH_SCENE_DEFAULTS.sunAzimuthDeg;
  const shadowMapSizePx = options.shadowMapSizePx ?? EARTH_SCENE_DEFAULTS.shadowMapSizePx;

  if (!Number.isFinite(groundExtentM) || groundExtentM < 20) {
    throw new Error(`groundExtentM must be finite and >= 20 m, got ${String(groundExtentM)}`);
  }
  if (!Number.isFinite(tileSizeM) || tileSizeM <= 0) {
    throw new Error(`tileSizeM must be finite and > 0 m, got ${String(tileSizeM)}`);
  }
  if (!Number.isFinite(sunElevationDeg) || sunElevationDeg <= 5 || sunElevationDeg > 85) {
    throw new Error(`sunElevationDeg must be in (5, 85], got ${String(sunElevationDeg)}`);
  }
  if (!Number.isFinite(sunAzimuthDeg)) {
    throw new Error(`sunAzimuthDeg must be finite, got ${String(sunAzimuthDeg)}`);
  }
  if (!Number.isInteger(shadowMapSizePx) || shadowMapSizePx < 256 || (shadowMapSizePx & (shadowMapSizePx - 1)) !== 0) {
    throw new Error(`shadowMapSizePx must be a power of two >= 256, got ${String(shadowMapSizePx)}`);
  }

  const repeat = (2 * groundExtentM) / tileSizeM;
  const directionToSun = sunDirectionFromAngles(sunElevationDeg, sunAzimuthDeg);

  // Scale renderer sun intensity from the body's cited insolation (W-01 -> W-02 input).
  const insolationRatio = body.insolation.value / EARTH_SCENE_DEFAULTS.referenceInsolationWm2;
  const sunIntensity = Number((EARTH_SCENE_DEFAULTS.sunIntensityAtEarthInsolation * insolationRatio).toFixed(4));

  // Scale atmospheric haze & hemisphere fill lightly with presence of surface atmosphere.
  const hasAtmosphere = body.atmosphere_density.value > 0;

  return {
    schemaVersion: 1,
    sceneId: "w02a-earth-plain",
    planet: "earth",
    coordinateFrame: {
      handedness: "right-handed",
      upAxis: "+Z",
      units: "m",
    },
    body: {
      planetId: "earth",
      planetName: body.name,
      planetLabelKo: "지구",
      atmosphereDensityKgPerM3: body.atmosphere_density.value,
      atmosphereDensityBadge: body.atmosphere_density.badge,
      insolationWm2: body.insolation.value,
      insolationBadge: body.insolation.badge,
      groundFrictionNominal: body.ground_friction.value.value,
      groundFrictionBadge: body.ground_friction.value.badge,
      hasAtmosphere,
      visualDisclaimer:
        "지면 텍스처와 하늘 HDRI는 CC0 시각 재질이며, 물리 상수(중력·대기 밀도·지면 마찰)는 data/bodies/earth.json에서 읽습니다.",
    },
    assets: EARTH_SCENE_ASSETS,
    ground: {
      geometryKind: "flat_plane",
      elevationM: 0,
      normal: [0, 0, 1],
      extentM: groundExtentM,
      tileSizeM,
      uvRepeat: [repeat, repeat],
      material: {
        metalness: 0.0,
        roughnessScale: 0.92,
        normalScale: [0.85, 0.85],
        normalConvention: "opengl-y-plus",
        baseTintHex: "#ffffff",
        receiveShadow: true,
        castShadow: false,
      },
      physicsNote:
        "평지 시각 면(z=0). 지형 기복은 W-02a 범위 밖이며 접촉 마찰은 data/bodies/earth.json의 분포를 따른다.",
    },
    sky: {
      hdri: EARTH_SCENE_ASSETS.sky.hdri,
      projection: "equirectangular",
      toneMapping: "aces-filmic",
      exposure: 1.0,
      gradient: {
        zenithHex: "#2e6fc2",
        midSkyHex: "#6ca6e2",
        horizonHex: "#c9dff2",
        groundBounceHex: "#5d6846",
      },
      horizon: {
        visible: true,
        hazeColorHex: "#c9dff2",
        fogNearM: Math.min(EARTH_SCENE_DEFAULTS.fogNearM, Math.round(groundExtentM * 0.34)),
        fogFarM: Math.max(groundExtentM, EARTH_SCENE_DEFAULTS.fogFarM),
        skyDomeRadiusM: Math.max(EARTH_SCENE_DEFAULTS.skyDomeRadiusM, Math.round(groundExtentM * 1.65)),
      },
    },
    sunlight: {
      elevationDeg: sunElevationDeg,
      azimuthDeg: sunAzimuthDeg,
      directionToSun,
      insolationWm2: body.insolation.value,
      insolationBadge: body.insolation.badge,
      insolationSource: body.insolation.source,
      intensity: sunIntensity,
      colorHex: "#fff7e8",
      hemisphereFill: {
        skyColorHex: "#9ac7f5",
        groundColorHex: "#4d5939",
        intensity: hasAtmosphere ? 0.65 : 0.05,
      },
      shadow: {
        enabled: true,
        mapSizePx: shadowMapSizePx,
        frustumHalfExtentM: EARTH_SCENE_DEFAULTS.shadowFrustumHalfExtentM,
        nearM: 1,
        farM: 160,
        bias: -0.0004,
        normalBias: 0.02,
        pcfSoftnessPx: 2,
      },
    },
    scaleReference: {
      grid: {
        minorStepM: 1,
        majorStepM: 10,
        halfExtentM: 40,
        zOffsetM: 0.004,
        minorColorHex: "#ffffff",
        majorColorHex: "#e6f2ff",
        minorOpacity: 0.12,
        majorOpacity: 0.28,
      },
      markers: [
        {
          id: "ref-post-origin-1m",
          label: "1 m 기준 기둥",
          positionM: [2, 0, 0],
          heightM: 1.0,
          radiusM: 0.06,
          colorHex: "#e8eef5",
          castShadow: true,
          receiveShadow: true,
        },
        {
          id: "ref-marker-10m-x",
          label: "10 m 표지 (+X)",
          positionM: [10, 0, 0],
          heightM: 1.5,
          radiusM: 0.08,
          colorHex: "#f0b429",
          castShadow: true,
          receiveShadow: true,
        },
        {
          id: "ref-marker-10m-y",
          label: "10 m 표지 (+Y)",
          positionM: [0, 10, 0],
          heightM: 1.5,
          radiusM: 0.08,
          colorHex: "#38bdf8",
          castShadow: true,
          receiveShadow: true,
        },
      ],
      originAxisLengthM: 1.5,
    },
    camera: {
      positionM: [-9, -11, 4.2],
      targetM: [2, 1, 0.8],
      up: [0, 0, 1],
      fovDeg: 45,
      nearM: 0.1,
      farM: 1000,
    },
    honestyLabel: "지구 평지 시각 장면 · 물리 판정 아님",
  };
}

/** Return all CC0 asset references used by an Earth plain descriptor in stable order. */
export function listEarthSceneAssets(descriptor: EarthPlainSceneDescriptor): readonly SceneAssetRef[] {
  return [
    descriptor.assets.ground.albedo,
    descriptor.assets.ground.normalGl,
    descriptor.assets.ground.roughness,
    descriptor.assets.sky.hdri,
  ];
}
