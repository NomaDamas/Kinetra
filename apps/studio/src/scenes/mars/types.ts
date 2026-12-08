/**
 * Mars Plain Scene Descriptor & Types (W-02b, Issue #79).
 *
 * Authority:
 * - Issue #79 `[W-02b] 화성 평지`
 * - `docs/plan/studio-plan.md` 3절, 4.6절
 * - `docs/architecture/bodies.md` (W-01): physical constants come ONLY from `data/bodies/mars.json`;
 *   no gravity literal may appear in client code.
 * - `assets/LEDGER.csv` (W-02d): CC0-1.0 Poly Haven textures and HDRI recorded in the ledger.
 *
 * Scope: flat Mars plain only (z = 0 in physics / y = 0 in renderer Y-up). No elevation relief.
 * Honesty: the ground textures (`terrain_red_01`) and sky HDRI (`syferfontein_1d_clear_puresky`)
 * are Earth-captured CC0 visual proxies recorded in `assets/LEDGER.csv`, NOT Mars surface
 * photography or spectral measurements.
 */

import type { Badge, Body, Insolation, Source } from "@kinetra/schemas";

export type Vec3 = readonly [number, number, number];
export type Vec2 = readonly [number, number];

/** Provenance metadata for a CC0 scene asset recorded in `assets/LEDGER.csv`. */
export interface MarsAssetRef {
  /** Exact ledger ID in `assets/LEDGER.csv`. */
  readonly ledgerId: string;
  /** Repository-relative POSIX path under `assets/scene/mars/`. */
  readonly path: string;
  /** SPDX license identifier (must be `CC0-1.0`). */
  readonly license: "CC0-1.0";
  /** SHA-256 hash matching `assets/LEDGER.csv` (`sha256:...`). */
  readonly sha256: string;
  /** Attribution author string from `assets/LEDGER.csv`. */
  readonly author: string;
  /** Whether this asset is an Earth-captured visual proxy rather than Mars measurement. */
  readonly visualProxy: true;
  /** Explicit honesty note describing the proxy nature. */
  readonly proxyNote: string;
}

/** PBR texture map set for the flat Mars regolith plain (`terrain_red_01`, 1K CC0). */
export interface MarsGroundMaps {
  readonly albedo: MarsAssetRef;
  readonly normalGl: MarsAssetRef;
  readonly roughness: MarsAssetRef;
}

/** Flat ground plane descriptor (no terrain relief, W-02b scope). */
export interface MarsGroundSpec {
  readonly kind: "flat_plain";
  /** World-space elevation of the plain [m] (always 0 for a flat plain). */
  readonly elevationM: 0;
  /** Half-extent of the rendered flat plain [m] (extends from -halfExtentM to +halfExtentM). */
  readonly halfExtentM: number;
  /** Tile repeat length in meters per 1 UV cycle so texture grain matches metric scale. */
  readonly tileSizeM: number;
  /** Derived UV repeat count across the full plain (`(2 * halfExtentM) / tileSizeM`). */
  readonly uvRepeat: Vec2;
  /** Base rusty iron-oxide tint multiplied with albedo map (sRGB hex). */
  readonly tintHex: string;
  /** Scalar roughness multiplier applied over the roughness map (matte regolith). */
  readonly roughnessScale: number;
  /** Scalar metalness (0 for non-metallic silicate/iron-oxide regolith). */
  readonly metalness: number;
  /** Normal map strength in OpenGL Y+ tangent space. */
  readonly normalScale: number;
  /** Ground receives crisp directional shadows from placed assemblies. */
  readonly receiveShadow: true;
  /** CC0 PBR texture maps. */
  readonly maps: MarsGroundMaps;
}

/** Dusty butterscotch/ochre Martian sky dome + atmospheric haze/fog descriptor. */
export interface MarsSkySpec {
  /** Zenith color of the dusty Martian sky (sRGB hex, muted butterscotch-taupe). */
  readonly zenithHex: string;
  /** Mid-sky dusty salmon/ochre gradient stop (sRGB hex). */
  readonly midSkyHex: string;
  /** Warm dusty horizon haze color (sRGB hex). */
  readonly horizonHex: string;
  /** Ground bounce / below-horizon hemisphere color (sRGB hex). */
  readonly groundBounceHex: string;
  /** Exponential distance fog approximating suspended Martian dust haze. */
  readonly haze: {
    readonly enabled: true;
    readonly colorHex: string;
    /** Exponential fog density [1/m]; thin enough to keep worktable crisp while softening distant horizon. */
    readonly densityPerM: number;
    /** Linear start/end reference distances [m] for renderers using linear fog fallback. */
    readonly nearM: number;
    readonly farM: number;
    /** Honesty badge for atmospheric haze tuning (visual default, not radiative transfer). */
    readonly badge: Badge;
  };
  /** CC0 HDRI environment map used for image-based lighting (tinted toward Mars dust). */
  readonly environmentHdri: MarsAssetRef;
  /** Multiplier applied to IBL environment intensity (scaled by Mars insolation ratio). */
  readonly environmentIntensity: number;
  /** Tint applied when sampling the Earth pure-sky HDRI to shift it toward dusty Martian scattering. */
  readonly environmentTintHex: string;
  /** Explicit honesty note stating sky tint is a visual default, not a spectral dust-opacity simulation. */
  readonly visualApproximationNote: string;
}

/** Directional sunlight + dust-scattered hemisphere fill derived from `mars.json` insolation. */
export interface MarsLightingSpec {
  /** Top-of-atmosphere solar irradiance from `data/bodies/mars.json` (`cite`, W/m^2). */
  readonly insolation: Insolation;
  /** Reference solar irradiance at 1 AU (`data/bodies/earth.json`, `cite`, W/m^2). */
  readonly referenceInsolationWPerM2: number;
  /** Dimensionless irradiance ratio `mars.insolation / referenceInsolation` (~0.431). */
  readonly insolationRatio: number;
  /** Attenuation factor applied for suspended Martian dust (`estimate` visual default, 0 < f <= 1). */
  readonly dustAttenuationFactor: number;
  /** Effective relative ground illumination (`insolationRatio * dustAttenuationFactor`). */
  readonly effectiveRelativeIlluminance: number;
  /** Primary solar directional light. */
  readonly sun: {
    /** Sun elevation angle above horizon [deg]. */
    readonly elevationDeg: number;
    /** Sun azimuth angle [deg] clockwise from +Z/+N reference. */
    readonly azimuthDeg: number;
    /** Unit direction vector pointing FROM origin TOWARD the sun (Y-up renderer coordinates). */
    readonly direction: Vec3;
    /** Warm solar color attenuated through Martian dust (sRGB hex). */
    readonly colorHex: string;
    /** Relative renderer intensity derived from `effectiveRelativeIlluminance` (dimmer than Earth noon). */
    readonly intensity: number;
    readonly castShadow: true;
    /** Shadow map resolution (square pixels). */
    readonly shadowMapSize: number;
    /** Shadow camera orthographic half-extent [m] around the worktable. */
    readonly shadowExtentM: number;
    /** Depth bias to prevent shadow acne on flat regolith. */
    readonly shadowBias: number;
  };
  /** Dust-scattered skylight + rusty ground bounce hemisphere fill. */
  readonly hemisphere: {
    readonly skyColorHex: string;
    readonly groundColorHex: string;
    readonly intensity: number;
  };
  /** Subtle ambient floor so shadowed crevices remain readable in dark Studio UI. */
  readonly ambient: {
    readonly colorHex: string;
    readonly intensity: number;
  };
  /** Tone-mapping and exposure parameters tuned for dimmer Martian sunlight (~43% of Earth TOA). */
  readonly exposure: number;
}

/** Distant flat horizon silhouette ring and fade-out band so the plain reads as endless Mars expanse. */
export interface MarsHorizonSpec {
  /** Distance [m] at which ground fades smoothly into horizon dust haze. */
  readonly fadeStartM: number;
  /** Distance [m] at which ground fully merges with the horizon sky color. */
  readonly fadeEndM: number;
  /** Horizon band accent color (sRGB hex, matches sky horizon & haze). */
  readonly bandColorHex: string;
  /** Vertical angular height of the warm dust band above 0 deg horizon [deg]. */
  readonly dustBandHeightDeg: number;
  /** Flat plain only — no elevation relief or craters (W-02b non-goal). */
  readonly relief: "none";
}

/** Metric scale reference around the worktable origin (grid + distance rings + metric marker). */
export interface MarsScaleReferenceSpec {
  /** Whether the metric worktable grid is enabled by default in Build mode. */
  readonly gridVisibleByDefault: true;
  /** Minor grid cell spacing [m]. */
  readonly minorSpacingM: number;
  /** Major grid line spacing [m]. */
  readonly majorSpacingM: number;
  /** Total half-extent of the metric grid [m]. */
  readonly gridHalfExtentM: number;
  /** Concentric distance rings [m] for gauging rover/jump distance on the flat plain. */
  readonly distanceRingsM: readonly number[];
  /** Reference scale bar length [m] shown on the ground plane near the worktable edge. */
  readonly scaleBarLengthM: number;
  /** Subtle colors tuned to remain legible over rusty regolith without overpowering parts. */
  readonly minorLineHex: string;
  readonly majorLineHex: string;
  readonly axisXHex: string;
  readonly axisZHex: string;
  readonly lineOpacity: number;
}

/** Default orbit/overview camera framing the Mars worktable and distant horizon. */
export interface MarsCameraSpec {
  readonly positionM: Vec3;
  readonly targetM: Vec3;
  readonly fovDeg: number;
  readonly nearM: number;
  readonly farM: number;
}

/**
 * Physical body summary attached to the Mars scene descriptor.
 *
 * Notice: NO gravity numeric literal is hardcoded anywhere in this module.
 * All physical quantities (`gravity`, `atmosphere_density`, `insolation`, `ground_friction`)
 * are passed straight through from `data/bodies/mars.json` (W-01) so the scene never drifts
 * from the authoritative body file.
 */
export interface MarsBodyReference {
  readonly id: "mars";
  readonly name: string;
  readonly bodyDataPath: "data/bodies/mars.json";
  readonly gravityUnit: Body["gravity"]["unit"];
  readonly gravityBadge: Badge;
  readonly gravitySource: Source;
  readonly atmosphereDensityKgPerM3: number;
  readonly atmosphereDensityBadge: Badge;
  readonly insolationWPerM2: number;
  readonly insolationBadge: Badge;
  readonly groundFrictionNominal: number;
  readonly groundFrictionRange: readonly [number, number];
  readonly groundFrictionBadge: Badge;
  readonly unverifiedItems: readonly string[];
}

/** Complete, deterministic, renderer-agnostic Mars Plain scene descriptor (W-02b). */
export interface MarsPlainSceneDescriptor {
  readonly schemaVersion: "w02b.mars-plain.v1";
  readonly id: "mars-plain";
  readonly planet: "mars";
  readonly labelKo: "화성 평지";
  readonly labelEn: "Mars Plain";
  readonly body: MarsBodyReference;
  readonly ground: MarsGroundSpec;
  readonly sky: MarsSkySpec;
  readonly lighting: MarsLightingSpec;
  readonly horizon: MarsHorizonSpec;
  readonly scaleReference: MarsScaleReferenceSpec;
  readonly camera: MarsCameraSpec;
  /** All CC0 assets referenced by this scene, for provenance auditing against `assets/LEDGER.csv`. */
  readonly assets: readonly MarsAssetRef[];
  /** Explicit non-goals & visual approximations surfaced for V1/V5 honesty. */
  readonly honestyNotes: readonly string[];
}

/** Optional builder overrides (strictly visual/framing parameters; never overrides physical body data). */
export interface MarsPlainSceneOptions {
  /** Override sun elevation angle [deg], clamped to (5, 75]. Default: 24 deg (low-to-mid Martian sun). */
  readonly sunElevationDeg?: number;
  /** Override sun azimuth angle [deg]. Default: 132 deg. */
  readonly sunAzimuthDeg?: number;
  /** Override rendered flat plain half-extent [m], >= 50. Default: 500 m. */
  readonly groundHalfExtentM?: number;
  /** Override ground texture tile size [m], > 0. Default: 8 m. */
  readonly tileSizeM?: number;
  /** Override dust attenuation factor (0.2..1.0). Default: 0.82 (clear-to-moderate Martian dust). */
  readonly dustAttenuationFactor?: number;
  /** Reference 1 AU solar irradiance [W/m^2] from `earth.json`. Default: 1361.0 W/m^2. */
  readonly referenceInsolationWPerM2?: number;
}
