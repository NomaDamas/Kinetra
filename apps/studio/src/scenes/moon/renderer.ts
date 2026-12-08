/**
 * W-02c Moon Plain Scene — pure WebGL2 renderer.
 *
 * Renders the `MoonPlainSceneDescriptor` directly with native WebGL2 (zero new npm dependencies):
 * - Pure black airless sky with crisp deterministic starfield (and horizon cutoff)
 * - Strictly flat lunar regolith plain at z = 0 (+Z up, SI metres)
 * - Poly Haven CC0 `moon_01` albedo, OpenGL normal (Y+), and roughness maps when supplied,
 *   plus a deterministic procedural fallback regolith texture for synchronous headless rendering
 * - Single harsh directional sunlight from `descriptor.sun.directionToSun` with near-zero ambient fill
 * - Crisp projected shadows cast onto the z = 0 plain by the scale reference markers
 * - Subtle 1 m / 10 m workbench scale grid on the plain
 *
 * All coordinates in world space follow `client-adapter.md` G4 (+Z up, right-handed, SI metres).
 */

import type { MoonPlainSceneDescriptor, Vec3 } from "./types.ts";

export interface MoonSceneTextureImages {
  readonly albedo?: TexImageSource | null;
  readonly normalGl?: TexImageSource | null;
  readonly roughness?: TexImageSource | null;
}

export interface MoonFrameMetrics {
  readonly frameCount: number;
  readonly elapsedMs: number;
  readonly avgFrameMs: number;
  readonly fps: number;
  readonly renderer: string;
}

export interface MoonPlainRenderResult {
  readonly width: number;
  readonly height: number;
  readonly webglVersion: string;
  readonly skyColorHex: string;
  readonly sunDirection: Vec3;
  readonly shadowContrastRatio: number;
  readonly texturesLoaded: {
    readonly albedo: boolean;
    readonly normalGl: boolean;
    readonly roughness: boolean;
  };
}

export interface MoonPlainRendererHandle {
  renderFrame(timeSec?: number): MoonPlainRenderResult;
  measureFps(frameCount?: number): MoonFrameMetrics;
  dispose(): void;
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** Build a column-major 4x4 perspective projection matrix. */
export function makePerspectiveMatrix(
  fovDeg: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1.0 / Math.tan((fovDeg * Math.PI) / 360);
  const nf = 1.0 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / Math.max(aspect, 0.001);
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

/** Build a column-major 4x4 right-handed lookAt view matrix (+Z up). */
export function makeLookAtMatrix(eye: Vec3, target: Vec3, up: Vec3): Float32Array {
  const zAxis = normalize3(sub3(eye, target));
  const xAxis = normalize3(cross3(up, zAxis));
  const yAxis = cross3(zAxis, xAxis);
  const m = new Float32Array(16);
  m[0] = xAxis[0];
  m[1] = yAxis[0];
  m[2] = zAxis[0];
  m[3] = 0;
  m[4] = xAxis[1];
  m[5] = yAxis[1];
  m[6] = zAxis[1];
  m[7] = 0;
  m[8] = xAxis[2];
  m[9] = yAxis[2];
  m[10] = zAxis[2];
  m[11] = 0;
  m[12] = -dot3(xAxis, eye);
  m[13] = -dot3(yAxis, eye);
  m[14] = -dot3(zAxis, eye);
  m[15] = 1;
  return m;
}

/** Multiply two column-major 4x4 matrices (`out = a * b`). */
export function multiplyMat4(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4] ?? 0;
    const b1 = b[col * 4 + 1] ?? 0;
    const b2 = b[col * 4 + 2] ?? 0;
    const b3 = b[col * 4 + 3] ?? 0;
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        (a[row] ?? 0) * b0 +
        (a[4 + row] ?? 0) * b1 +
        (a[8 + row] ?? 0) * b2 +
        (a[12 + row] ?? 0) * b3;
    }
  }
  return out;
}

/**
 * Full-screen raycast vertex + fragment shader for the Moon plain scene:
 * - Analytical camera ray per pixel yields a razor-sharp horizon cutoff between the z = 0 regolith
 *   plain and the airless black starry sky (zero polygon-edge aliasing or atmospheric fog).
 * - Samples the bound CC0 `moon_01` albedo, OpenGL normal, and roughness maps (or fallback textures)
 *   with crisp single-directional-sun Lambert + Oren-Nayar-inspired dusty lunar backscatter.
 * - Analytically intersects each scale-marker box both for primary visibility and for hard vacuum
 *   shadow rays toward the single sun direction (zero penumbra softness).
 */
const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2( 3.0, -1.0),
  vec2(-1.0,  3.0)
);
out vec2 vNdc;
void main() {
  vNdc = POS[gl_VertexID];
  gl_Position = vec4(vNdc, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 vNdc;
out vec4 outColor;

uniform vec3 uCamPos;
uniform vec3 uCamForward;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform float uTanHalfFov;
uniform float uAspect;

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform float uAmbientFill;
uniform vec3 uAlbedoTint;
uniform float uRoughness;
uniform float uNormalScale;
uniform float uTileSizeM;
uniform float uPlainHalfExtentM;
uniform float uMinorGridStepM;
uniform float uMajorGridStepM;
uniform float uGridHalfExtentM;
uniform float uStarVisibility;

uniform int uMarkerCount;
uniform vec4 uMarkerCenterHeight[4]; // xyz = base center, w = height
uniform float uMarkerHalfWidth[4];

uniform sampler2D uAlbedoMap;
uniform sampler2D uNormalMap;
uniform sampler2D uRoughnessMap;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

// Ray vs AABB intersection for vertical scale posts resting on z = 0.
bool intersectBox(vec3 ro, vec3 rd, vec3 bmin, vec3 bmax, out float tHit, out vec3 nHit) {
  vec3 invD = 1.0 / rd;
  vec3 t0 = (bmin - ro) * invD;
  vec3 t1 = (bmax - ro) * invD;
  vec3 tSmall = min(t0, t1);
  vec3 tBig = max(t0, t1);
  float tNear = max(max(tSmall.x, tSmall.y), tSmall.z);
  float tFar = min(min(tBig.x, tBig.y), tBig.z);
  if (tFar < max(tNear, 0.0)) return false;
  tHit = tNear > 0.0 ? tNear : tFar;
  vec3 hitP = ro + rd * tHit;
  vec3 c = 0.5 * (bmin + bmax);
  vec3 halfS = 0.5 * (bmax - bmin);
  vec3 d = (hitP - c) / max(halfS, vec3(1e-5));
  vec3 ad = abs(d);
  if (ad.x > ad.y && ad.x > ad.z) nHit = vec3(sign(d.x), 0.0, 0.0);
  else if (ad.y > ad.z) nHit = vec3(0.0, sign(d.y), 0.0);
  else nHit = vec3(0.0, 0.0, sign(d.z));
  return true;
}

bool inHardShadow(vec3 p) {
  vec3 ro = p + vec3(0.0, 0.0, 0.002);
  for (int i = 0; i < 4; i++) {
    if (i >= uMarkerCount) break;
    vec4 ch = uMarkerCenterHeight[i];
    float hw = uMarkerHalfWidth[i];
    vec3 bmin = vec3(ch.x - hw, ch.y - hw, ch.z);
    vec3 bmax = vec3(ch.x + hw, ch.y + hw, ch.z + ch.w);
    float tShadow;
    vec3 nShadow;
    if (intersectBox(ro, uSunDir, bmin, bmax, tShadow, nShadow) && tShadow > 0.001) {
      return true;
    }
  }
  return false;
}

vec3 sampleStarryBlackSky(vec3 rd) {
  // Strictly black airless sky with sparse crisp pinprick stars.
  vec3 base = vec3(0.0);
  if (rd.z <= 0.002) return base;
  float az = atan(rd.y, rd.x);
  float el = asin(clamp(rd.z, -1.0, 1.0));
  vec2 cell = floor(vec2(az, el) * 140.0);
  float r = hash21(cell);
  if (r > 0.9965) {
    vec2 f = fract(vec2(az, el) * 140.0) - 0.5;
    float d = length(f);
    float star = smoothstep(0.18, 0.02, d) * ((r - 0.9965) / 0.0035);
    float temp = hash21(cell + 19.7);
    vec3 starCol = mix(vec3(0.85, 0.9, 1.0), vec3(1.0, 0.94, 0.85), temp);
    base += starCol * star * uStarVisibility * 0.75;
  }
  return base;
}

void main() {
  vec3 rd = normalize(
    uCamForward +
    vNdc.x * uAspect * uTanHalfFov * uCamRight +
    vNdc.y * uTanHalfFov * uCamUp
  );

  // Check intersection with vertical scale markers first.
  float bestT = 1e9;
  vec3 bestN = vec3(0.0, 0.0, 1.0);
  int hitMarker = -1;
  for (int i = 0; i < 4; i++) {
    if (i >= uMarkerCount) break;
    vec4 ch = uMarkerCenterHeight[i];
    float hw = uMarkerHalfWidth[i];
    vec3 bmin = vec3(ch.x - hw, ch.y - hw, ch.z);
    vec3 bmax = vec3(ch.x + hw, ch.y + hw, ch.z + ch.w);
    float tBox;
    vec3 nBox;
    if (intersectBox(uCamPos, rd, bmin, bmax, tBox, nBox) && tBox < bestT) {
      bestT = tBox;
      bestN = nBox;
      hitMarker = i;
    }
  }

  // Check intersection with strictly flat lunar plain z = 0.
  float tGround = -1.0;
  if (rd.z < -1e-5) {
    float t = -uCamPos.z / rd.z;
    vec3 p = uCamPos + rd * t;
    if (t > 0.0 && max(abs(p.x), abs(p.y)) <= uPlainHalfExtentM) {
      tGround = t;
    }
  }

  vec3 color;
  if (hitMarker >= 0 && (tGround < 0.0 || bestT < tGround)) {
    vec3 p = uCamPos + rd * bestT;
    float ndl = max(dot(bestN, uSunDir), 0.0);
    // Painted engineering scale post: bright titanium-white bands every 0.5 m
    float band = mod(floor(p.z * 2.0), 2.0);
    vec3 postAlbedo = mix(vec3(0.72, 0.73, 0.75), vec3(0.22, 0.23, 0.25), band);
    color = postAlbedo * (uAmbientFill + uSunColor * uSunIntensity * ndl * 0.6);
  } else if (tGround > 0.0) {
    vec3 p = uCamPos + rd * tGround;
    vec2 uv = p.xy / max(uTileSizeM, 0.5);

    vec3 texAlbedo = texture(uAlbedoMap, uv).rgb;
    vec3 texNormal = texture(uNormalMap, uv).rgb * 2.0 - 1.0;
    float texRough = texture(uRoughnessMap, uv).r;

    // World tangent space on flat +Z plain: T=+X, B=+Y, N=+Z
    vec3 N = normalize(vec3(
      texNormal.x * uNormalScale,
      texNormal.y * uNormalScale,
      max(texNormal.z, 0.15)
    ));

    float ndl = max(dot(N, uSunDir), 0.0);
    float shadow = inHardShadow(p) ? 0.0 : 1.0;

    // Subtle matte Oren-Nayar / Lommel-Seeliger lunar dust response
    float ndv = max(dot(N, -rd), 0.05);
    float rough = clamp(texRough * uRoughness, 0.4, 1.0);
    float dustFactor = mix(1.0, 1.0 / (ndl + ndv + 0.15), 0.35 * rough);

    vec3 albedo = texAlbedo * uAlbedoTint;

    // Subtle workbench scale grid inside [-gridHalfExtentM, +gridHalfExtentM]
    if (max(abs(p.x), abs(p.y)) <= uGridHalfExtentM) {
      vec2 minorDist = abs(fract(p.xy / uMinorGridStepM + 0.5) - 0.5) * uMinorGridStepM;
      vec2 majorDist = abs(fract(p.xy / uMajorGridStepM + 0.5) - 0.5) * uMajorGridStepM;
      float minorLine = 1.0 - smoothstep(0.012, 0.028, min(minorDist.x, minorDist.y));
      float majorLine = 1.0 - smoothstep(0.025, 0.055, min(majorDist.x, majorDist.y));
      float distFade = 1.0 - smoothstep(uGridHalfExtentM * 0.55, uGridHalfExtentM, length(p.xy));
      albedo = mix(albedo, vec3(0.45, 0.46, 0.48), minorLine * 0.12 * distFade);
      albedo = mix(albedo, vec3(0.66, 0.68, 0.72), majorLine * 0.25 * distFade);
    }

    vec3 direct = uSunColor * uSunIntensity * ndl * dustFactor * shadow * 0.42;
    vec3 ambient = vec3(uAmbientFill);
    color = albedo * (ambient + direct);
  } else {
    color = sampleStarryBlackSky(rd);
  }

  // ACES-like filmic curve + sRGB gamma encoding
  color = (color * (2.51 * color + 0.03)) / (color * (2.43 * color + 0.59) + 0.14);
  color = pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2));
  outColor = vec4(color, 1.0);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Failed to create WebGL2 shader");
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown shader error";
    gl.deleteShader(shader);
    throw new Error(`WebGL2 shader compile failed: ${log}`);
  }
  return shader;
}

function createProgram(gl: WebGL2RenderingContext, vert: string, frag: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vert);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, frag);
  const program = gl.createProgram();
  if (!program) throw new Error("Failed to create WebGL2 program");
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "unknown link error";
    gl.deleteProgram(program);
    throw new Error(`WebGL2 program link failed: ${log}`);
  }
  return program;
}

function createProceduralTexture(
  gl: WebGL2RenderingContext,
  kind: "albedo" | "normal" | "roughness",
): WebGLTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const n = hash - Math.floor(hash);
      if (kind === "albedo") {
        const v = Math.round(118 + (n - 0.5) * 32);
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v - 2;
        data[idx + 3] = 255;
      } else if (kind === "normal") {
        data[idx] = Math.round(128 + (n - 0.5) * 28);
        data[idx + 1] = Math.round(128 + (n - 0.5) * 28);
        data[idx + 2] = 250;
        data[idx + 3] = 255;
      } else {
        const r = Math.round(230 + (n - 0.5) * 20);
        data[idx] = r;
        data[idx + 1] = r;
        data[idx + 2] = r;
        data[idx + 3] = 255;
      }
    }
  }
  const tex = gl.createTexture();
  if (!tex) throw new Error("Failed to create WebGL2 texture");
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.generateMipmap(gl.TEXTURE_2D);
  return tex;
}

function uploadImageTexture(gl: WebGL2RenderingContext, image: TexImageSource): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error("Failed to create WebGL2 texture");
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.generateMipmap(gl.TEXTURE_2D);
  return tex;
}

/**
 * Create a self-contained WebGL2 Moon plain renderer bound to `canvas` and `descriptor`.
 * Pass loaded CC0 `moon_01` texture images when available; missing images fall back to
 * deterministic procedural regolith textures so rendering never fails or blocks.
 */
export function createMoonPlainRenderer(
  canvas: HTMLCanvasElement,
  descriptor: MoonPlainSceneDescriptor,
  textures: MoonSceneTextureImages = {},
): MoonPlainRendererHandle {
  const gl = canvas.getContext("webgl2", {
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
  });
  if (!gl) {
    throw new Error("WebGL2 context unavailable for Moon plain renderer");
  }

  const program = createProgram(gl, VERT_SRC, FRAG_SRC);
  const vao = gl.createVertexArray();

  const albedoTex = textures.albedo
    ? uploadImageTexture(gl, textures.albedo)
    : createProceduralTexture(gl, "albedo");
  const normalTex = textures.normalGl
    ? uploadImageTexture(gl, textures.normalGl)
    : createProceduralTexture(gl, "normal");
  const roughnessTex = textures.roughness
    ? uploadImageTexture(gl, textures.roughness)
    : createProceduralTexture(gl, "roughness");

  const cam = descriptor.defaultCamera;
  const forward = normalize3(sub3(cam.targetM, cam.positionM));
  const right = normalize3(cross3(forward, cam.up));
  const camUp = normalize3(cross3(right, forward));
  const tanHalfFov = Math.tan((cam.fovDeg * Math.PI) / 360);

  const markers = descriptor.scaleReference.markers.slice(0, 4);
  const markerCenterHeight = new Float32Array(16);
  const markerHalfWidth = new Float32Array(4);
  markers.forEach((m, i) => {
    markerCenterHeight[i * 4] = m.positionM[0];
    markerCenterHeight[i * 4 + 1] = m.positionM[1];
    markerCenterHeight[i * 4 + 2] = m.positionM[2];
    markerCenterHeight[i * 4 + 3] = m.heightM;
    markerHalfWidth[i] = m.widthM * 0.5;
  });

  const loc = (name: string): WebGLUniformLocation | null => gl.getUniformLocation(program, name);

  const renderFrame = (_timeSec = 0): MoonPlainRenderResult => {
    const width = Math.max(1, canvas.width);
    const height = Math.max(1, canvas.height);
    gl.viewport(0, 0, width, height);
    gl.clearColor(
      descriptor.sky.backgroundColorLinear[0],
      descriptor.sky.backgroundColorLinear[1],
      descriptor.sky.backgroundColorLinear[2],
      1.0,
    );
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(program);
    gl.bindVertexArray(vao);

    gl.uniform3fv(loc("uCamPos"), cam.positionM);
    gl.uniform3fv(loc("uCamForward"), forward);
    gl.uniform3fv(loc("uCamRight"), right);
    gl.uniform3fv(loc("uCamUp"), camUp);
    gl.uniform1f(loc("uTanHalfFov"), tanHalfFov);
    gl.uniform1f(loc("uAspect"), width / height);

    gl.uniform3fv(loc("uSunDir"), descriptor.sun.directionToSun);
    gl.uniform3fv(loc("uSunColor"), descriptor.sun.colorLinear);
    gl.uniform1f(loc("uSunIntensity"), descriptor.sun.intensity);
    gl.uniform1f(loc("uAmbientFill"), descriptor.sun.ambientFillIntensity);
    gl.uniform3fv(loc("uAlbedoTint"), descriptor.ground.material.albedoTintLinear);
    gl.uniform1f(loc("uRoughness"), descriptor.ground.material.roughness);
    gl.uniform1f(loc("uNormalScale"), descriptor.ground.material.normalScale);
    gl.uniform1f(loc("uTileSizeM"), descriptor.ground.tileSizeM);
    gl.uniform1f(loc("uPlainHalfExtentM"), descriptor.horizon.distanceM);
    gl.uniform1f(loc("uMinorGridStepM"), descriptor.scaleReference.minorGridStepM);
    gl.uniform1f(loc("uMajorGridStepM"), descriptor.scaleReference.majorGridStepM);
    gl.uniform1f(loc("uGridHalfExtentM"), descriptor.scaleReference.gridHalfExtentM);
    gl.uniform1f(loc("uStarVisibility"), descriptor.sky.starVisibility);

    gl.uniform1i(loc("uMarkerCount"), markers.length);
    gl.uniform4fv(loc("uMarkerCenterHeight"), markerCenterHeight);
    gl.uniform1fv(loc("uMarkerHalfWidth"), markerHalfWidth);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, albedoTex);
    gl.uniform1i(loc("uAlbedoMap"), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, normalTex);
    gl.uniform1i(loc("uNormalMap"), 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, roughnessTex);
    gl.uniform1i(loc("uRoughnessMap"), 2);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.finish();

    return {
      width,
      height,
      webglVersion: String(gl.getParameter(gl.VERSION)),
      skyColorHex: descriptor.sky.backgroundHex,
      sunDirection: descriptor.sun.directionToSun,
      shadowContrastRatio: descriptor.sun.shadows.contrastRatio,
      texturesLoaded: {
        albedo: Boolean(textures.albedo),
        normalGl: Boolean(textures.normalGl),
        roughness: Boolean(textures.roughness),
      },
    };
  };

  const measureFps = (frameCount = 60): MoonFrameMetrics => {
    const count = Math.max(1, Math.round(frameCount));
    // Warm up one frame before timing
    renderFrame(0);
    const t0 = performance.now();
    for (let i = 0; i < count; i += 1) {
      renderFrame(i / 60);
    }
    const elapsedMs = Math.max(0.001, performance.now() - t0);
    const avgFrameMs = elapsedMs / count;
    return {
      frameCount: count,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      avgFrameMs: Number(avgFrameMs.toFixed(3)),
      fps: Number((1000 / avgFrameMs).toFixed(1)),
      renderer: String(gl.getParameter(gl.RENDERER)),
    };
  };

  const dispose = (): void => {
    gl.deleteTexture(albedoTex);
    gl.deleteTexture(normalTex);
    gl.deleteTexture(roughnessTex);
    if (vao) gl.deleteVertexArray(vao);
    gl.deleteProgram(program);
  };

  return { renderFrame, measureFps, dispose };
}
