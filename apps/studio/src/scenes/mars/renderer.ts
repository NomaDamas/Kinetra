/**
 * Pure WebGL2 / WebGL1 Mars Plain renderer (W-02b, Issue #79).
 *
 * Renders the flat Mars plain directly from a `MarsPlainSceneDescriptor`:
 * - Dusty butterscotch/ochre sky gradient dome + warm solar disc & dust horizon band
 * - Flat rusty regolith ground plane (`y = 0`) using the CC0 `terrain_red_01` albedo,
 *   OpenGL Y+ normal, and roughness maps (with deterministic procedural fallback before
 *   async image decode finishes or when textures are omitted)
 * - Insolation-scaled directional sunlight, soft dust-scattered hemisphere fill, and
 *   analytical ground shadow under the metric reference cube/worktable marker
 * - Exponential Martian dust haze blending the flat plain smoothly into the horizon
 * - Metric scale reference grid (`1 m` minor, `5 m` major), concentric distance rings,
 *   world X/Z axes, and a 1 m scale reference bar on the plain
 *
 * Zero external 3D library dependency: keeps `@kinetra/studio` bundle lean and avoids
 * unrecorded dependencies in `assets/LEDGER.csv`.
 */

import { DEFAULT_MARS_PLAIN_SCENE } from "./builder.ts";
import type { MarsPlainSceneDescriptor, Vec3 } from "./types.ts";

export interface MarsLoadedTextures {
  readonly albedo?: HTMLImageElement | ImageBitmap | HTMLCanvasElement | null;
  readonly normalGl?: HTMLImageElement | ImageBitmap | HTMLCanvasElement | null;
  readonly roughness?: HTMLImageElement | ImageBitmap | HTMLCanvasElement | null;
}

export interface MarsRendererOptions {
  readonly scene?: MarsPlainSceneDescriptor;
  readonly textures?: MarsLoadedTextures;
  /** Initial camera yaw [rad] around origin. Default: 0.62 rad. */
  readonly initialYawRad?: number;
  /** Initial camera pitch [rad] above horizon. Default: 0.24 rad. */
  readonly initialPitchRad?: number;
  /** Initial camera distance [m] from target. Default: 13.4 m. */
  readonly initialDistanceM?: number;
}

export interface MarsGlCapabilities {
  readonly ok: boolean;
  readonly renderer: string | null;
  readonly vendor: string | null;
  readonly version: string | null;
  readonly error: string | null;
}

export interface MarsRenderStats {
  readonly framesRendered: number;
  readonly lastFrameMs: number;
  readonly averageFps: number;
  readonly texturesBound: {
    readonly albedo: boolean;
    readonly normalGl: boolean;
    readonly roughness: boolean;
  };
}

export interface MarsPlainRenderer {
  readonly scene: MarsPlainSceneDescriptor;
  readonly capabilities: MarsGlCapabilities;
  renderFrame(timeSec?: number): number;
  setTextures(textures: MarsLoadedTextures): void;
  setCameraAngles(yawRad: number, pitchRad: number, distanceM?: number): void;
  resize(width: number, height: number): void;
  getStats(): MarsRenderStats;
  dispose(): void;
}

export function hexToLinearRgb(hex: string): Vec3 {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return [toLinear(r), toLinear(g), toLinear(b)];
}

export function hexToSrgbRgb(hex: string): Vec3 {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

const VERTEX_SHADER_SRC = `#version 100
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 100
precision highp float;

varying vec2 vUv;

uniform vec2 uResolution;
uniform vec3 uCamPos;
uniform vec3 uCamForward;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform float uTanHalfFov;

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uHemiSkyColor;
uniform vec3 uHemiGroundColor;
uniform float uHemiIntensity;
uniform vec3 uAmbientColor;
uniform float uAmbientIntensity;
uniform float uExposure;

uniform vec3 uSkyZenith;
uniform vec3 uSkyMid;
uniform vec3 uSkyHorizon;
uniform vec3 uHazeColor;
uniform float uHazeDensity;
uniform float uDustBandSin;

uniform vec3 uGroundTint;
uniform float uTileSizeM;
uniform float uGroundHalfExtentM;
uniform float uFadeStartM;
uniform float uFadeEndM;
uniform float uRoughnessScale;
uniform float uNormalScale;

uniform float uMinorSpacingM;
uniform float uMajorSpacingM;
uniform float uGridHalfExtentM;
uniform vec3 uGridMinorColor;
uniform vec3 uGridMajorColor;
uniform vec3 uAxisXColor;
uniform vec3 uAxisZColor;
uniform float uGridOpacity;
uniform float uScaleBarLengthM;

uniform sampler2D uAlbedoMap;
uniform sampler2D uNormalMap;
uniform sampler2D uRoughnessMap;
uniform float uHasAlbedoMap;
uniform float uHasNormalMap;
uniform float uHasRoughnessMap;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

vec3 sampleSky(vec3 dir) {
  float h = clamp(dir.y, 0.0, 1.0);
  // Warm horizon band transitioning into dusty ochre mid-sky and darker zenith
  float lowMix = smoothstep(0.0, uDustBandSin, h);
  float highMix = smoothstep(uDustBandSin * 0.7, 0.78, h);
  vec3 sky = mix(uSkyHorizon, uSkyMid, lowMix);
  sky = mix(sky, uSkyZenith, highMix);

  // Subtle Martian dust scattering glow around the sun
  float sunCos = max(dot(dir, uSunDir), 0.0);
  float sunHalo = pow(sunCos, 12.0) * 0.24 + pow(sunCos, 96.0) * 0.35;
  float sunDisc = smoothstep(0.99935, 0.99985, sunCos) * 2.2;
  sky += uSunColor * (sunHalo + sunDisc) * (0.45 + 0.35 * uSunIntensity);

  // Horizon dust glow band
  float horizonGlow = exp(-abs(dir.y) * 14.0) * 0.14;
  sky += uHazeColor * horizonGlow;
  return sky;
}

vec3 acesToneMap(vec3 x) {
  float a = 2.51;
  float b = 0.03;
  float c = 2.43;
  float d = 0.59;
  float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

float gridLineFactor(float coord, float spacing, float width) {
  float cell = abs(fract(coord / spacing + 0.5) - 0.5) * spacing;
  return 1.0 - smoothstep(width * 0.5, width * 1.5, cell);
}

void main() {
  vec2 ndc = vUv * 2.0 - 1.0;
  float aspect = uResolution.x / max(uResolution.y, 1.0);
  vec3 rayDir = normalize(
    uCamForward
    + uCamRight * (ndc.x * aspect * uTanHalfFov)
    + uCamUp * (ndc.y * uTanHalfFov)
  );

  vec3 skyColor = sampleSky(rayDir);
  vec3 finalLinear = skyColor;

  // Intersect flat plain at y = 0 (no terrain relief, W-02b)
  if (rayDir.y < -0.0002) {
    float t = -uCamPos.y / rayDir.y;
    vec3 hitPos = uCamPos + rayDir * t;
    float dist = length(hitPos.xz);

    if (t > 0.0) {
      vec2 tileUv = fract(hitPos.xz / uTileSizeM);

      // Albedo: CC0 terrain_red_01 diffuse map with rusty tint, or procedural regolith fallback
      vec3 baseAlbedo;
      if (uHasAlbedoMap > 0.5) {
        vec3 texSrgb = texture2D(uAlbedoMap, tileUv).rgb;
        vec3 texLinear = pow(texSrgb, vec3(2.2));
        // Preserve terrain_red_01 tonal richness while shifting chroma toward iron-oxide regolith
        baseAlbedo = mix(texLinear, texLinear * uGroundTint * 2.1, 0.45);
      } else {
        float n1 = valueNoise(hitPos.xz * 0.45);
        float n2 = valueNoise(hitPos.xz * 2.4);
        float grain = n1 * 0.65 + n2 * 0.35;
        baseAlbedo = uGroundTint * (0.76 + 0.42 * grain);
      }

      // OpenGL Y+ normal map (X=right, Y=forward, Z=up in tangent space mapped to world XZ + Y-up)
      vec3 normal = vec3(0.0, 1.0, 0.0);
      if (uHasNormalMap > 0.5) {
        vec3 nSample = texture2D(uNormalMap, tileUv).rgb * 2.0 - 1.0;
        vec3 worldN = vec3(nSample.x * uNormalScale, max(nSample.z, 0.15), -nSample.y * uNormalScale);
        normal = normalize(worldN);
      } else {
        float gx = valueNoise(hitPos.xz * 2.2 + vec2(0.05, 0.0)) - valueNoise(hitPos.xz * 2.2 - vec2(0.05, 0.0));
        float gz = valueNoise(hitPos.xz * 2.2 + vec2(0.0, 0.05)) - valueNoise(hitPos.xz * 2.2 - vec2(0.0, 0.05));
        normal = normalize(vec3(-gx * 0.45, 1.0, -gz * 0.45));
      }

      // Roughness map (matte regolith)
      float rough = uRoughnessScale;
      if (uHasRoughnessMap > 0.5) {
        float rSample = texture2D(uRoughnessMap, tileUv).r;
        rough = clamp(rSample * uRoughnessScale, 0.55, 1.0);
      }

      // Fade micro-normal with distance to eliminate horizon aliasing
      float normalFade = 1.0 - smoothstep(18.0, 120.0, dist);
      normal = normalize(mix(vec3(0.0, 1.0, 0.0), normal, normalFade));

      // Analytical sun shadow cast by a 1 m scale reference beacon post at (-2.0, 0, -2.0)
      float shadow = 1.0;
      vec3 beaconCenter = vec3(-2.0, 0.5, -2.0);
      vec3 toLight = uSunDir;
      if (toLight.y > 0.02) {
        float k = (beaconCenter.y - hitPos.y) / toLight.y;
        if (k > 0.0) {
          vec3 pShadow = hitPos + toLight * k;
          vec2 dBox = abs(pShadow.xz - beaconCenter.xz);
          if (dBox.x < 0.09 && dBox.y < 0.09) {
            shadow = 0.28;
          }
        }
      }

      // Insolation-scaled direct sun + dust-scattered hemisphere + subtle ambient
      float ndotl = max(dot(normal, uSunDir), 0.0);
      vec3 direct = uSunColor * (uSunIntensity * ndotl * shadow);

      // Subtle Oren-Nayar / rough specular sheen on dusty pebbles
      vec3 viewDir = -rayDir;
      vec3 halfVec = normalize(uSunDir + viewDir);
      float ndoth = max(dot(normal, halfVec), 0.0);
      float specPow = mix(64.0, 6.0, rough);
      float spec = pow(ndoth, specPow) * (1.0 - rough) * 0.12 * shadow;

      float hemiFactor = normal.y * 0.5 + 0.5;
      vec3 hemi = mix(uHemiGroundColor, uHemiSkyColor, hemiFactor) * uHemiIntensity;
      vec3 ambient = uAmbientColor * uAmbientIntensity;

      vec3 groundColor = baseAlbedo * (direct + hemi + ambient) + uSunColor * (spec * uSunIntensity);

      // Metric worktable scale grid (within gridHalfExtentM)
      if (abs(hitPos.x) <= uGridHalfExtentM && abs(hitPos.z) <= uGridHalfExtentM) {
        float pixelFootprint = clamp(t * 0.0022, 0.012, 0.16);
        float minorX = gridLineFactor(hitPos.x, uMinorSpacingM, pixelFootprint);
        float minorZ = gridLineFactor(hitPos.z, uMinorSpacingM, pixelFootprint);
        float majorX = gridLineFactor(hitPos.x, uMajorSpacingM, pixelFootprint * 1.45);
        float majorZ = gridLineFactor(hitPos.z, uMajorSpacingM, pixelFootprint * 1.45);

        float edgeFade = 1.0 - smoothstep(uGridHalfExtentM * 0.65, uGridHalfExtentM, max(abs(hitPos.x), abs(hitPos.z)));
        float minorMask = max(minorX, minorZ) * edgeFade * uGridOpacity * 0.55;
        float majorMask = max(majorX, majorZ) * edgeFade * uGridOpacity;

        groundColor = mix(groundColor, uGridMinorColor, minorMask);
        groundColor = mix(groundColor, uGridMajorColor, majorMask);

        // World X (+red) and Z (+blue) reference axes through origin
        float axisWidth = pixelFootprint * 2.0;
        float axisXMask = (1.0 - smoothstep(axisWidth * 0.5, axisWidth * 1.5, abs(hitPos.z))) * edgeFade;
        float axisZMask = (1.0 - smoothstep(axisWidth * 0.5, axisWidth * 1.5, abs(hitPos.x))) * edgeFade;
        groundColor = mix(groundColor, uAxisXColor, axisXMask * 0.65);
        groundColor = mix(groundColor, uAxisZColor, axisZMask * 0.65);
      }

      // Concentric metric distance rings at 5m, 10m, 25m, 50m
      float ringWidth = clamp(t * 0.0026, 0.02, 0.22);
      float ring5 = 1.0 - smoothstep(ringWidth * 0.5, ringWidth * 1.5, abs(dist - 5.0));
      float ring10 = 1.0 - smoothstep(ringWidth * 0.5, ringWidth * 1.5, abs(dist - 10.0));
      float ring25 = 1.0 - smoothstep(ringWidth * 0.5, ringWidth * 1.5, abs(dist - 25.0));
      float ring50 = 1.0 - smoothstep(ringWidth * 0.5, ringWidth * 1.5, abs(dist - 50.0));
      float ringMask = max(max(ring5, ring10), max(ring25, ring50)) * uGridOpacity * 0.85;
      groundColor = mix(groundColor, uGridMajorColor, ringMask);

      // 1 m ground scale reference bar at z = 3.0m, x in [-0.5, 0.5]
      if (abs(hitPos.z - 3.0) < 0.06 && abs(hitPos.x) <= uScaleBarLengthM * 0.5) {
        float stripe = step(0.0, sin(hitPos.x * 12.56637));
        vec3 barColor = mix(vec3(0.14, 0.09, 0.07), vec3(0.92, 0.84, 0.74), stripe);
        groundColor = mix(groundColor, barColor, 0.9);
      }

      // Exponential Martian dust haze + smooth horizon merge
      float expFog = 1.0 - exp(-uHazeDensity * t);
      float horizonFade = smoothstep(uFadeStartM, uFadeEndM, dist);
      float fogAmount = clamp(max(expFog, horizonFade), 0.0, 1.0);
      vec3 horizonSky = sampleSky(normalize(vec3(rayDir.x, 0.002, rayDir.z)));
      vec3 fogTarget = mix(uHazeColor, horizonSky, smoothstep(0.25, 0.9, fogAmount));
      finalLinear = mix(groundColor, fogTarget, fogAmount);
    }
  }

  // Tone-map and encode to sRGB
  vec3 mapped = acesToneMap(finalLinear * uExposure);
  vec3 srgb = pow(mapped, vec3(1.0 / 2.2));
  gl_FragColor = vec4(srgb, 1.0);
}
`;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error("Failed to allocate WebGLShader");
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown shader error";
    gl.deleteShader(shader);
    throw new Error(`Mars scene shader compilation failed: ${log}`);
  }
  return shader;
}

function createProgram(
  gl: WebGLRenderingContext,
  vertexSrc: string,
  fragmentSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSrc);
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error("Failed to allocate WebGLProgram");
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "unknown link error";
    gl.deleteProgram(program);
    throw new Error(`Mars scene program link failed: ${log}`);
  }
  return program;
}

function createFallbackTexture(
  gl: WebGLRenderingContext,
  rgba: readonly [number, number, number, number],
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error("Failed to allocate fallback WebGLTexture");
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array(rgba),
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

function uploadTextureImage(
  gl: WebGLRenderingContext,
  tex: WebGLTexture,
  image: HTMLImageElement | ImageBitmap | HTMLCanvasElement,
): void {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.generateMipmap(gl.TEXTURE_2D);
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

/**
 * Create a live WebGL renderer for the Mars Plain scene (`W-02b`).
 *
 * Renders flat regolith, dusty sky, insolation-scaled sun/hemisphere lighting, dust haze,
 * horizon blend, and metric scale reference onto the supplied `<canvas>`.
 */
export function createMarsPlainRenderer(
  canvas: HTMLCanvasElement,
  options: MarsRendererOptions = {},
): MarsPlainRenderer {
  const scene = options.scene ?? DEFAULT_MARS_PLAIN_SCENE;
  const gl =
    (canvas.getContext("webgl2", { antialias: true, preserveDrawingBuffer: true }) as
      | WebGLRenderingContext
      | null) ??
    (canvas.getContext("webgl", { antialias: true, preserveDrawingBuffer: true }) as
      | WebGLRenderingContext
      | null);

  if (!gl) {
    const capabilities: MarsGlCapabilities = {
      ok: false,
      renderer: null,
      vendor: null,
      version: null,
      error: "WebGL context unavailable on canvas",
    };
    return {
      scene,
      capabilities,
      renderFrame: () => 0,
      setTextures: () => {},
      setCameraAngles: () => {},
      resize: () => {},
      getStats: () => ({
        framesRendered: 0,
        lastFrameMs: 0,
        averageFps: 0,
        texturesBound: { albedo: false, normalGl: false, roughness: false },
      }),
      dispose: () => {},
    };
  }

  const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
  const capabilities: MarsGlCapabilities = {
    ok: true,
    renderer: debugInfo
      ? (gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) as string | null)
      : (gl.getParameter(gl.RENDERER) as string | null),
    vendor: debugInfo
      ? (gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) as string | null)
      : (gl.getParameter(gl.VENDOR) as string | null),
    version: gl.getParameter(gl.VERSION) as string | null,
    error: null,
  };

  const program = createProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC);
  const quadBuffer = gl.createBuffer();
  if (!quadBuffer) {
    throw new Error("Failed to allocate fullscreen quad buffer");
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  );

  const albedoTex = createFallbackTexture(gl, [196, 108, 72, 255]);
  const normalTex = createFallbackTexture(gl, [128, 128, 255, 255]);
  const roughnessTex = createFallbackTexture(gl, [240, 240, 240, 255]);

  let hasAlbedo = false;
  let hasNormal = false;
  let hasRoughness = false;

  const setTextures = (textures: MarsLoadedTextures): void => {
    if (textures.albedo) {
      uploadTextureImage(gl, albedoTex, textures.albedo);
      hasAlbedo = true;
    }
    if (textures.normalGl) {
      uploadTextureImage(gl, normalTex, textures.normalGl);
      hasNormal = true;
    }
    if (textures.roughness) {
      uploadTextureImage(gl, roughnessTex, textures.roughness);
      hasRoughness = true;
    }
  };

  if (options.textures) {
    setTextures(options.textures);
  }

  const dx0 = scene.camera.positionM[0] - scene.camera.targetM[0];
  const dy0 = scene.camera.positionM[1] - scene.camera.targetM[1];
  const dz0 = scene.camera.positionM[2] - scene.camera.targetM[2];
  const defaultDist = Math.hypot(dx0, dy0, dz0) || 12;
  let camYaw = options.initialYawRad ?? Math.atan2(dx0, dz0);
  let camPitch = options.initialPitchRad ?? Math.asin(Math.min(0.95, Math.max(0.05, dy0 / defaultDist)));
  let camDist = options.initialDistanceM ?? defaultDist;

  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const loc = {
    aPos: gl.getAttribLocation(program, "aPos"),
    uResolution: uniform("uResolution"),
    uCamPos: uniform("uCamPos"),
    uCamForward: uniform("uCamForward"),
    uCamRight: uniform("uCamRight"),
    uCamUp: uniform("uCamUp"),
    uTanHalfFov: uniform("uTanHalfFov"),
    uSunDir: uniform("uSunDir"),
    uSunColor: uniform("uSunColor"),
    uSunIntensity: uniform("uSunIntensity"),
    uHemiSkyColor: uniform("uHemiSkyColor"),
    uHemiGroundColor: uniform("uHemiGroundColor"),
    uHemiIntensity: uniform("uHemiIntensity"),
    uAmbientColor: uniform("uAmbientColor"),
    uAmbientIntensity: uniform("uAmbientIntensity"),
    uExposure: uniform("uExposure"),
    uSkyZenith: uniform("uSkyZenith"),
    uSkyMid: uniform("uSkyMid"),
    uSkyHorizon: uniform("uSkyHorizon"),
    uHazeColor: uniform("uHazeColor"),
    uHazeDensity: uniform("uHazeDensity"),
    uDustBandSin: uniform("uDustBandSin"),
    uGroundTint: uniform("uGroundTint"),
    uTileSizeM: uniform("uTileSizeM"),
    uGroundHalfExtentM: uniform("uGroundHalfExtentM"),
    uFadeStartM: uniform("uFadeStartM"),
    uFadeEndM: uniform("uFadeEndM"),
    uRoughnessScale: uniform("uRoughnessScale"),
    uNormalScale: uniform("uNormalScale"),
    uMinorSpacingM: uniform("uMinorSpacingM"),
    uMajorSpacingM: uniform("uMajorSpacingM"),
    uGridHalfExtentM: uniform("uGridHalfExtentM"),
    uGridMinorColor: uniform("uGridMinorColor"),
    uGridMajorColor: uniform("uGridMajorColor"),
    uAxisXColor: uniform("uAxisXColor"),
    uAxisZColor: uniform("uAxisZColor"),
    uGridOpacity: uniform("uGridOpacity"),
    uScaleBarLengthM: uniform("uScaleBarLengthM"),
    uAlbedoMap: uniform("uAlbedoMap"),
    uNormalMap: uniform("uNormalMap"),
    uRoughnessMap: uniform("uRoughnessMap"),
    uHasAlbedoMap: uniform("uHasAlbedoMap"),
    uHasNormalMap: uniform("uHasNormalMap"),
    uHasRoughnessMap: uniform("uHasRoughnessMap"),
  };

  const sunColor = hexToLinearRgb(scene.lighting.sun.colorHex);
  const hemiSky = hexToLinearRgb(scene.lighting.hemisphere.skyColorHex);
  const hemiGround = hexToLinearRgb(scene.lighting.hemisphere.groundColorHex);
  const ambientColor = hexToLinearRgb(scene.lighting.ambient.colorHex);
  const skyZenith = hexToLinearRgb(scene.sky.zenithHex);
  const skyMid = hexToLinearRgb(scene.sky.midSkyHex);
  const skyHorizon = hexToLinearRgb(scene.sky.horizonHex);
  const hazeColor = hexToLinearRgb(scene.sky.haze.colorHex);
  const groundTint = hexToLinearRgb(scene.ground.tintHex);
  const gridMinor = hexToLinearRgb(scene.scaleReference.minorLineHex);
  const gridMajor = hexToLinearRgb(scene.scaleReference.majorLineHex);
  const axisX = hexToLinearRgb(scene.scaleReference.axisXHex);
  const axisZ = hexToLinearRgb(scene.scaleReference.axisZHex);
  const tanHalfFov = Math.tan(((scene.camera.fovDeg * Math.PI) / 180) * 0.5);
  const dustBandSin = Math.sin((scene.horizon.dustBandHeightDeg * Math.PI) / 180);

  let framesRendered = 0;
  let lastFrameMs = 0;
  let totalFrameMs = 0;

  const resize = (width: number, height: number): void => {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
  };

  const renderFrame = (_timeSec = 0): number => {
    const t0 = performance.now();
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(program);

    const cosP = Math.cos(camPitch);
    const camPos: Vec3 = [
      scene.camera.targetM[0] + camDist * cosP * Math.sin(camYaw),
      Math.max(0.35, scene.camera.targetM[1] + camDist * Math.sin(camPitch)),
      scene.camera.targetM[2] + camDist * cosP * Math.cos(camYaw),
    ];
    const forward = normalize3([
      scene.camera.targetM[0] - camPos[0],
      scene.camera.targetM[1] - camPos[1],
      scene.camera.targetM[2] - camPos[2],
    ]);
    const right = normalize3(cross3(forward, [0, 1, 0]));
    const up = normalize3(cross3(right, forward));

    gl.uniform2f(loc.uResolution, canvas.width, canvas.height);
    gl.uniform3f(loc.uCamPos, camPos[0], camPos[1], camPos[2]);
    gl.uniform3f(loc.uCamForward, forward[0], forward[1], forward[2]);
    gl.uniform3f(loc.uCamRight, right[0], right[1], right[2]);
    gl.uniform3f(loc.uCamUp, up[0], up[1], up[2]);
    gl.uniform1f(loc.uTanHalfFov, tanHalfFov);

    gl.uniform3f(
      loc.uSunDir,
      scene.lighting.sun.direction[0],
      scene.lighting.sun.direction[1],
      scene.lighting.sun.direction[2],
    );
    gl.uniform3f(loc.uSunColor, sunColor[0], sunColor[1], sunColor[2]);
    gl.uniform1f(loc.uSunIntensity, scene.lighting.sun.intensity);
    gl.uniform3f(loc.uHemiSkyColor, hemiSky[0], hemiSky[1], hemiSky[2]);
    gl.uniform3f(loc.uHemiGroundColor, hemiGround[0], hemiGround[1], hemiGround[2]);
    gl.uniform1f(loc.uHemiIntensity, scene.lighting.hemisphere.intensity);
    gl.uniform3f(loc.uAmbientColor, ambientColor[0], ambientColor[1], ambientColor[2]);
    gl.uniform1f(loc.uAmbientIntensity, scene.lighting.ambient.intensity);
    gl.uniform1f(loc.uExposure, scene.lighting.exposure);

    gl.uniform3f(loc.uSkyZenith, skyZenith[0], skyZenith[1], skyZenith[2]);
    gl.uniform3f(loc.uSkyMid, skyMid[0], skyMid[1], skyMid[2]);
    gl.uniform3f(loc.uSkyHorizon, skyHorizon[0], skyHorizon[1], skyHorizon[2]);
    gl.uniform3f(loc.uHazeColor, hazeColor[0], hazeColor[1], hazeColor[2]);
    gl.uniform1f(loc.uHazeDensity, scene.sky.haze.densityPerM);
    gl.uniform1f(loc.uDustBandSin, dustBandSin);

    gl.uniform3f(loc.uGroundTint, groundTint[0], groundTint[1], groundTint[2]);
    gl.uniform1f(loc.uTileSizeM, scene.ground.tileSizeM);
    gl.uniform1f(loc.uGroundHalfExtentM, scene.ground.halfExtentM);
    gl.uniform1f(loc.uFadeStartM, scene.horizon.fadeStartM);
    gl.uniform1f(loc.uFadeEndM, scene.horizon.fadeEndM);
    gl.uniform1f(loc.uRoughnessScale, scene.ground.roughnessScale);
    gl.uniform1f(loc.uNormalScale, scene.ground.normalScale);

    gl.uniform1f(loc.uMinorSpacingM, scene.scaleReference.minorSpacingM);
    gl.uniform1f(loc.uMajorSpacingM, scene.scaleReference.majorSpacingM);
    gl.uniform1f(loc.uGridHalfExtentM, scene.scaleReference.gridHalfExtentM);
    gl.uniform3f(loc.uGridMinorColor, gridMinor[0], gridMinor[1], gridMinor[2]);
    gl.uniform3f(loc.uGridMajorColor, gridMajor[0], gridMajor[1], gridMajor[2]);
    gl.uniform3f(loc.uAxisXColor, axisX[0], axisX[1], axisX[2]);
    gl.uniform3f(loc.uAxisZColor, axisZ[0], axisZ[1], axisZ[2]);
    gl.uniform1f(loc.uGridOpacity, scene.scaleReference.lineOpacity);
    gl.uniform1f(loc.uScaleBarLengthM, scene.scaleReference.scaleBarLengthM);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, albedoTex);
    gl.uniform1i(loc.uAlbedoMap, 0);
    gl.uniform1f(loc.uHasAlbedoMap, hasAlbedo ? 1 : 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, normalTex);
    gl.uniform1i(loc.uNormalMap, 1);
    gl.uniform1f(loc.uHasNormalMap, hasNormal ? 1 : 0);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, roughnessTex);
    gl.uniform1i(loc.uRoughnessMap, 2);
    gl.uniform1f(loc.uHasRoughnessMap, hasRoughness ? 1 : 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    gl.enableVertexAttribArray(loc.aPos);
    gl.vertexAttribPointer(loc.aPos, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    const dt = performance.now() - t0;
    framesRendered += 1;
    lastFrameMs = dt;
    totalFrameMs += dt;
    return dt;
  };

  return {
    scene,
    capabilities,
    renderFrame,
    setTextures,
    setCameraAngles: (yawRad: number, pitchRad: number, distanceM?: number): void => {
      camYaw = yawRad;
      camPitch = Math.min(1.4, Math.max(0.05, pitchRad));
      if (distanceM !== undefined && Number.isFinite(distanceM) && distanceM > 1) {
        camDist = distanceM;
      }
    },
    resize,
    getStats: () => ({
      framesRendered,
      lastFrameMs,
      averageFps: totalFrameMs > 0 ? (framesRendered * 1000) / totalFrameMs : 0,
      texturesBound: {
        albedo: hasAlbedo,
        normalGl: hasNormal,
        roughness: hasRoughness,
      },
    }),
    dispose: (): void => {
      gl.deleteTexture(albedoTex);
      gl.deleteTexture(normalTex);
      gl.deleteTexture(roughnessTex);
      gl.deleteBuffer(quadBuffer);
      gl.deleteProgram(program);
    },
  };
}
