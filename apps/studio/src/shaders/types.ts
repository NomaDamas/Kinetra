/**
 * Minimal structural Three.js runtime interface for A1-02 GLSL shaders.
 *
 * Allows `@kinetra/studio` shader modules to construct real Three.js `ShaderMaterial`,
 * `Mesh`, `Points`, `Group`, `PointLight`, `BufferGeometry`, etc. when passed any
 * Three.js namespace (`import * as THREE from "three"`), while keeping `@kinetra/studio`
 * free of extra npm dependencies and unit-testable in Node / Vitest with lightweight mocks.
 */

export interface ThreeUniform<T = unknown> {
  value: T;
}

export interface ThreeVector2Like {
  x: number;
  y: number;
  set(x: number, y: number): this;
}

export interface ThreeVector3Like {
  x: number;
  y: number;
  z: number;
  set(x: number, y: number, z: number): this;
  normalize?(): this;
}

export interface ThreeVector4Like {
  x: number;
  y: number;
  z: number;
  w: number;
  set(x: number, y: number, z: number, w: number): this;
}

export interface ThreeColorLike {
  r: number;
  g: number;
  b: number;
  set(color: string | number): this;
}

export interface ThreeObject3DLike {
  name: string;
  visible: boolean;
  position: ThreeVector3Like;
  rotation: { x: number; y: number; z: number; set?(x: number, y: number, z: number): unknown };
  scale: ThreeVector3Like;
  userData: Record<string, unknown>;
  add(...objects: ThreeObject3DLike[]): this;
}

export interface ThreeBufferAttributeLike {
  array: Float32Array;
  itemSize: number;
  needsUpdate: boolean;
}

export interface ThreeBufferGeometryLike {
  attributes?: Record<string, ThreeBufferAttributeLike>;
  setAttribute(name: string, attribute: ThreeBufferAttributeLike): this;
  rotateX?(angle: number): this;
  translate?(x: number, y: number, z: number): this;
  dispose(): void;
}

export interface ThreeShaderMaterialParams {
  vertexShader: string;
  fragmentShader: string;
  uniforms: Record<string, ThreeUniform>;
  transparent?: boolean;
  depthWrite?: boolean;
  blending?: number;
  side?: number;
}

export interface ThreeShaderMaterialLike {
  vertexShader: string;
  fragmentShader: string;
  uniforms: Record<string, ThreeUniform>;
  transparent: boolean;
  depthWrite: boolean;
  blending: number;
  side: number;
  dispose(): void;
}

export interface ThreeMeshLike extends ThreeObject3DLike {
  geometry: ThreeBufferGeometryLike;
  material: ThreeShaderMaterialLike;
  receiveShadow: boolean;
  castShadow: boolean;
  renderOrder: number;
}

export interface ThreePointsLike extends ThreeObject3DLike {
  geometry: ThreeBufferGeometryLike;
  material: ThreeShaderMaterialLike;
  renderOrder: number;
}

export interface ThreeGroupLike extends ThreeObject3DLike {
  children: ThreeObject3DLike[];
}

export interface ThreePointLightLike extends ThreeObject3DLike {
  color: ThreeColorLike;
  intensity: number;
  distance: number;
  decay: number;
}

export interface ThreeShaderRuntime {
  readonly Vector2: new (x?: number, y?: number) => ThreeVector2Like;
  readonly Vector3: new (x?: number, y?: number, z?: number) => ThreeVector3Like;
  readonly Vector4: new (x?: number, y?: number, z?: number, w?: number) => ThreeVector4Like;
  readonly Color: new (color?: string | number) => ThreeColorLike;
  readonly ShaderMaterial: new (params: ThreeShaderMaterialParams) => ThreeShaderMaterialLike;
  readonly BufferGeometry: new () => ThreeBufferGeometryLike;
  readonly BufferAttribute: new (array: Float32Array, itemSize: number) => ThreeBufferAttributeLike;
  readonly PlaneGeometry: new (
    width?: number,
    height?: number,
    widthSegments?: number,
    heightSegments?: number,
  ) => ThreeBufferGeometryLike;
  readonly CylinderGeometry: new (
    radiusTop?: number,
    radiusBottom?: number,
    height?: number,
    radialSegments?: number,
    heightSegments?: number,
    openEnded?: boolean,
  ) => ThreeBufferGeometryLike;
  readonly SphereGeometry: new (
    radius?: number,
    widthSegments?: number,
    heightSegments?: number,
  ) => ThreeBufferGeometryLike;
  readonly Mesh: new (
    geometry: ThreeBufferGeometryLike,
    material: ThreeShaderMaterialLike,
  ) => ThreeMeshLike;
  readonly Points: new (
    geometry: ThreeBufferGeometryLike,
    material: ThreeShaderMaterialLike,
  ) => ThreePointsLike;
  readonly Group: new () => ThreeGroupLike;
  readonly PointLight: new (
    color?: number | string,
    intensity?: number,
    distance?: number,
    decay?: number,
  ) => ThreePointLightLike;
  readonly DoubleSide: number;
  readonly FrontSide: number;
  readonly AdditiveBlending: number;
  readonly NormalBlending: number;
}

/** Shared visual-only shader provenance & invariance marker (V4 / V5). */
export interface VisualOnlyShaderContract {
  /** Hard invariant: visual shaders NEVER feed back into physics. */
  readonly affectsPhysics: false;
  /** Hard invariant: toggling or animating shaders NEVER alters simulation trajectory hashes. */
  readonly trajectoryHashInvariant: true;
}

export const VISUAL_ONLY_SHADER_CONTRACT: VisualOnlyShaderContract = Object.freeze({
  affectsPhysics: false,
  trajectoryHashInvariant: true,
});
