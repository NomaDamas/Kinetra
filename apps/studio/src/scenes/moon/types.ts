/**
 * W-02c Moon Plain Scene — data-driven types and CC0 asset references.
 *
 * Authority:
 * - Issue #80 `[W-02c] 달 평지`
 * - `docs/architecture/bodies.md` (W-01): planet physical constants live strictly in `data/bodies/moon.json`.
 *   Client scene code NEVER embeds gravity literals; it reads `Body` fields from the core data file or
 *   receives a `Body` object.
 * - `docs/architecture/client-adapter.md` G2 & G4: renderer-neutral descriptor (+Z up, SI metres,
 *   right-handed world coordinates) that any renderer (WebGL2, three.js, headless) can consume.
 * - `assets/LEDGER.csv`: every visual texture and sky HDRI is a CC0-1.0 asset registered in the ledger.
 */

import type { Badge, Body } from "@kinetra/schemas";

export type Vec3 = readonly [number, number, number];

export interface MoonAssetRef {
  /** Stable ledger ID from `assets/LEDGER.csv`. */
  readonly ledgerId: string;
  /** Repo-relative POSIX path matching `assets/LEDGER.csv` `경로`. */
  readonly repoPath: string;
  /** SPDX license identifier recorded in `assets/LEDGER.csv`. */
  readonly license: "CC0-1.0";
  /** SHA-256 hash recorded in `assets/LEDGER.csv`. */
  readonly sha256: string;
  /** Explicit honesty note stating visual-proxy scope (V5). */
  readonly visualProxyNote: string;
}

/**
 * CC0-1.0 lunar regolith PBR textures and black starry night sky HDRI registered in `assets/LEDGER.csv`.
 * None of these are measurements of the lunar surface; they are visual proxies (V5).
 */
export const MOON_SCENE_ASSETS = {
  groundAlbedo: {
    ledgerId: "asset-ph-moon_01-diff-1k",
    repoPath: "assets/scene/moon/moon_01_diff_1k.jpg",
    license: "CC0-1.0",
    sha256: "sha256:ebe99635c8babc05620fb532eba8459b9168b5b09f9704e320938c231900ed62",
    visualProxyNote:
      "Poly Haven moon_01 albedo (lunar regolith simulant photographed at Spaceport Rostock); visual proxy only.",
  },
  groundNormalGl: {
    ledgerId: "asset-ph-moon_01-nor_gl-1k",
    repoPath: "assets/scene/moon/moon_01_nor_gl_1k.jpg",
    license: "CC0-1.0",
    sha256: "sha256:cd0f110d7a5079fa2ae3739f91cad85480b5314fd2b414998a08f1f444c6a110",
    visualProxyNote:
      "Poly Haven moon_01 OpenGL normal map (Y+); visual proxy only.",
  },
  groundRoughness: {
    ledgerId: "asset-ph-moon_01-rough-1k",
    repoPath: "assets/scene/moon/moon_01_rough_1k.jpg",
    license: "CC0-1.0",
    sha256: "sha256:483d2254502ddfd8a2310ec623418477e8a55e4d150717aef049ab3588506ba6",
    visualProxyNote:
      "Poly Haven moon_01 roughness map; visual proxy only.",
  },
  skyHdri: {
    ledgerId: "asset-acg-NightSkyHDRI008-1k",
    repoPath: "assets/scene/moon/NightSkyHDRI008_1K_HDR.exr",
    license: "CC0-1.0",
    sha256: "sha256:6ef147a43547248fca1954e82dea8744e35477c49c7dd768a0362bc224f856e2",
    visualProxyNote:
      "ambientCG NightSkyHDRI008 airless black sky with stars; visual proxy only (not real lunar constellations).",
  },
} as const satisfies Record<string, MoonAssetRef>;

export type MoonAssetKey = keyof typeof MOON_SCENE_ASSETS;

export interface MoonSkyConfig {
  /** Strictly black airless sky background color (linear RGB [0, 1]). */
  readonly backgroundColorLinear: Vec3;
  /** Hex representation for 2D/CSS/WebGL clear fallback. */
  readonly backgroundHex: "#000000";
  /** No atmospheric Rayleigh/Mie scattering (atmosphere_density = 0). */
  readonly atmosphereScattering: false;
  /** No atmospheric distance fog (hard airless contrast all the way to the horizon). */
  readonly fogEnabled: false;
  /** Subtle ambient environment map intensity so shadows remain near-black while stars remain visible. */
  readonly environmentIntensity: number;
  /** CC0 night sky HDRI used as airless starry backdrop. */
  readonly hdri: MoonAssetRef;
  /** Visible starfield contrast multiplier (kept subtle under direct sunlight exposure). */
  readonly starVisibility: number;
}

export interface MoonSunLightConfig {
  /** Single harsh directional sunlight; no secondary sky fill lights. */
  readonly kind: "directional";
  readonly lightCount: 1;
  /** Sun elevation angle above the lunar plain horizon [deg]. Low-to-mid angle yields crisp long shadows. */
  readonly elevationDeg: number;
  /** Sun azimuth angle in the XY plane [deg] (+X = 0, +Y = 90). */
  readonly azimuthDeg: number;
  /** Normalized world-space unit vector pointing FROM origin TOWARD the sun (+Z up). */
  readonly directionToSun: Vec3;
  /** Solar irradiance [W/m^2] sourced directly from `data/bodies/moon.json` (`insolation`). */
  readonly insolationWPerM2: number;
  /** Value badge for insolation (`cite` from `data/bodies/moon.json`). */
  readonly insolationBadge: Badge;
  /** Normalized directional intensity derived from `insolationWPerM2 / REFERENCE_SOLAR_IRRADIANCE_W_PER_M2`. */
  readonly intensity: number;
  /** Unfiltered crisp white solar color in vacuum (linear RGB, D5800/unscattered sunlight). */
  readonly colorLinear: Vec3;
  /** Near-zero ambient bounce (only subtle regolith back-scatter so shadows stay very dark/harsh). */
  readonly ambientFillIntensity: number;
  /** Harsh shadow contrast settings: tight shadow frustum, minimal blur/penumbra. */
  readonly shadows: {
    readonly enabled: true;
    readonly mapSize: number;
    readonly frustumHalfExtentM: number;
    readonly nearM: number;
    readonly farM: number;
    readonly bias: number;
    readonly normalBias: number;
    /** Penumbra softness (0 = razor-sharp vacuum shadow edge). */
    readonly penumbraSoftness: number;
    /** Target luminance ratio between sunlit regolith and shadowed regolith (harsh high contrast). */
    readonly contrastRatio: number;
  };
}

export interface MoonGroundConfig {
  /** Strictly flat infinite-look plain at z = 0 (`+Z` up). Terrain relief is explicitly out of scope (W-02c). */
  readonly kind: "flat_plain";
  readonly elevationZM: 0;
  readonly normal: readonly [0, 0, 1];
  /** Visual ground mesh extent [m] (square plain centered on origin). */
  readonly extentM: number;
  /** World-space metres covered by one repeat of the 1k regolith texture tile. */
  readonly tileSizeM: number;
  /** Computed UV repeat count across `extentM`. */
  readonly uvRepeat: number;
  /** PBR material parameters for dusty lunar regolith. */
  readonly material: {
    /** Low lunar Bond/geometric albedo base tint (linear RGB). */
    readonly albedoTintLinear: Vec3;
    /** High roughness for matte powdered regolith. */
    readonly roughness: number;
    /** Non-metallic silicate regolith. */
    readonly metalness: 0;
    /** Normal map strength to bring out fine regolith grain under raking sunlight. */
    readonly normalScale: number;
    readonly maps: {
      readonly albedo: MoonAssetRef;
      readonly normalGl: MoonAssetRef;
      readonly roughness: MoonAssetRef;
    };
  };
}

export interface MoonHorizonConfig {
  /** Sharp geometric cutoff between sunlit regolith plain and black vacuum sky (no atmospheric haze). */
  readonly sharpness: "crisp_vacuum";
  /** Visual horizon distance [m] matching the plain half-extent. */
  readonly distanceM: number;
  /** Apparent horizon line height fraction in default viewport framing (matches SC-01 studio horizon guide). */
  readonly viewportHorizonFraction: number;
  /** True: no haze gradient blurs the ground-to-sky transition. */
  readonly atmosphericHaze: false;
}

export interface MoonScaleMarker {
  readonly id: string;
  readonly label: string;
  /** Position on the plain [m], +Z up. */
  readonly positionM: Vec3;
  /** Height [m] for vertical scale posts or length [m] for ground ticks. */
  readonly heightM: number;
  /** Radius/width [m]. */
  readonly widthM: number;
  /** Marker casts a crisp shadow on the plain to demonstrate harsh lunar shadow contrast. */
  readonly castsShadow: boolean;
}

export interface MoonScaleReferenceConfig {
  /** SI metres, +Z up (client-adapter.md G4). */
  readonly unit: "m";
  /** Minor grid spacing [m] on the flat workbench area. */
  readonly minorGridStepM: number;
  /** Major grid spacing [m] on the flat workbench area. */
  readonly majorGridStepM: number;
  /** Half-extent of the subtle workbench scale grid around the origin [m]. */
  readonly gridHalfExtentM: number;
  /** Visual-only scale reference posts/markers casting harsh shadows on the plain. */
  readonly markers: readonly MoonScaleMarker[];
}

export interface MoonCameraPreset {
  readonly fovDeg: number;
  readonly nearM: number;
  readonly farM: number;
  readonly positionM: Vec3;
  readonly targetM: Vec3;
  readonly up: readonly [0, 0, 1];
}

export interface MoonPhysicsSummary {
  /** Body ID from `data/bodies/moon.json`. */
  readonly bodyId: "moon";
  readonly bodyName: string;
  /** Sourced from `Body.gravity` — never hardcoded in scene code. */
  readonly gravityMPerS2: number;
  readonly gravityBadge: Badge;
  /** Sourced from `Body.atmosphere_density` (`0.0`, `default`). */
  readonly atmosphereDensityKgPerM3: number;
  readonly atmosphereDensityBadge: Badge;
  /** Sourced from `Body.insolation` (`1361.0 W/m^2`, `cite`). */
  readonly insolationWPerM2: number;
  readonly insolationBadge: Badge;
  /** Sourced from `Body.ground_friction` (`estimate`, low confidence). */
  readonly groundFrictionNominal: number;
  readonly groundFrictionRange: readonly [number, number] | null;
  readonly groundFrictionBadge: Badge;
  /** Unverified items forwarded verbatim from `data/bodies/moon.json`. */
  readonly unverifiedItems: readonly string[];
}

export interface MoonPlainSceneDescriptor {
  readonly schemaVersion: 1;
  readonly id: "moon-plain";
  readonly planet: "moon";
  readonly displayNameKo: "달 평지";
  readonly displayNameEn: "Moon Plain";
  /** Coordinate convention per `docs/architecture/client-adapter.md` G4. */
  readonly coordinateSystem: {
    readonly handedness: "right";
    readonly upAxis: "+Z";
    readonly unit: "m";
  };
  /** Visual-only honesty declaration (V1, V4, V5). */
  readonly honesty: {
    readonly visualOnly: true;
    readonly affectsPhysics: false;
    readonly terrainReliefIncluded: false;
    readonly noticeKo: "시각 장면 전용 · 지형 기복 없음 · 물리는 data/bodies/moon.json 을 따릅니다";
  };
  readonly physics: MoonPhysicsSummary;
  readonly sky: MoonSkyConfig;
  readonly sun: MoonSunLightConfig;
  readonly ground: MoonGroundConfig;
  readonly horizon: MoonHorizonConfig;
  readonly scaleReference: MoonScaleReferenceConfig;
  readonly defaultCamera: MoonCameraPreset;
  /** Flat list of every CC0 asset referenced by this scene for ledger cross-checks. */
  readonly assets: readonly MoonAssetRef[];
}

export interface MoonPlainSceneOptions {
  /** Override sun elevation [deg], clamped to [5, 85]. Default: 24 deg (crisp long lunar shadows). */
  readonly sunElevationDeg?: number;
  /** Override sun azimuth [deg]. Default: 38 deg. */
  readonly sunAzimuthDeg?: number;
  /** Override ground visual extent [m]. Default: 400 m. */
  readonly groundExtentM?: number;
  /** Override texture tile world size [m]. Default: 8 m. */
  readonly tileSizeM?: number;
  /** Override shadow map resolution (power of two). Default: 2048. */
  readonly shadowMapSize?: number;
  /** Override ambient bounce intensity (clamped to [0, 0.08] to preserve harsh lunar shadows). Default: 0.03. */
  readonly ambientFillIntensity?: number;
}

/**
 * Type guard verifying a parsed `Body` record corresponds to the Moon data file.
 */
export function isMoonBody(body: Body): boolean {
  return body.id === "moon";
}
