/**
 * React viewport canvas component for the Mars Plain scene (`W-02b`, Issue #79).
 *
 * Mounts `createMarsPlainRenderer`, loads the CC0 `terrain_red_01` maps when an
 * `assetBaseUrl` is supplied, and renders at display resolution while reporting
 * live frame stats via optional `onStats`.
 */

import type { CSSProperties, ReactElement } from "react";
import { useEffect, useRef } from "react";
import { DEFAULT_MARS_PLAIN_SCENE } from "./builder.ts";
import {
  createMarsPlainRenderer,
  type MarsLoadedTextures,
  type MarsPlainRenderer,
  type MarsRenderStats,
} from "./renderer.ts";
import type { MarsPlainSceneDescriptor } from "./types.ts";

export interface MarsPlainCanvasProps {
  readonly scene?: MarsPlainSceneDescriptor;
  /** Optional base URL prefix for serving repository-relative `assets/scene/mars/...` files. */
  readonly assetBaseUrl?: string;
  /** Explicit pixel width (defaults to 960 if container size is unavailable). */
  readonly width?: number;
  /** Explicit pixel height (defaults to 540 if container size is unavailable). */
  readonly height?: number;
  /** Whether to continuously animate/redraw via requestAnimationFrame. Default: false (render on demand). */
  readonly animate?: boolean;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly onReady?: (renderer: MarsPlainRenderer) => void;
  readonly onStats?: (stats: MarsRenderStats) => void;
}

function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function joinAssetUrl(baseUrl: string, assetPath: string): string {
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const trimmedPath = assetPath.replace(/^\/+/, "");
  return trimmedBase.length > 0 ? `${trimmedBase}/${trimmedPath}` : `/${trimmedPath}`;
}

export function MarsPlainCanvas({
  scene = DEFAULT_MARS_PLAIN_SCENE,
  assetBaseUrl,
  width = 960,
  height = 540,
  animate = false,
  className,
  style,
  onReady,
  onStats,
}: MarsPlainCanvasProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    canvas.width = width;
    canvas.height = height;

    const renderer = createMarsPlainRenderer(canvas, { scene });
    renderer.resize(width, height);
    renderer.renderFrame(0);
    onReady?.(renderer);
    onStats?.(renderer.getStats());

    let cancelled = false;
    let rafId: number | null = null;

    if (assetBaseUrl !== undefined) {
      const maps = scene.ground.maps;
      void Promise.all([
        loadImage(joinAssetUrl(assetBaseUrl, maps.albedo.path)),
        loadImage(joinAssetUrl(assetBaseUrl, maps.normalGl.path)),
        loadImage(joinAssetUrl(assetBaseUrl, maps.roughness.path)),
      ]).then(([albedo, normalGl, roughness]) => {
        if (cancelled) return;
        const textures: MarsLoadedTextures = { albedo, normalGl, roughness };
        renderer.setTextures(textures);
        renderer.renderFrame(0);
        onStats?.(renderer.getStats());
      });
    }

    if (animate && renderer.capabilities.ok) {
      const tick = (nowMs: number): void => {
        if (cancelled) return;
        renderer.renderFrame(nowMs * 0.001);
        onStats?.(renderer.getStats());
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      renderer.dispose();
    };
  }, [animate, assetBaseUrl, height, onReady, onStats, scene, width]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      className={className}
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        background: `linear-gradient(180deg, ${scene.sky.zenithHex} 0%, ${scene.sky.horizonHex} 52%, ${scene.ground.tintHex} 100%)`,
        ...style,
      }}
      data-scene-id={scene.id}
      data-planet={scene.planet}
      aria-label={`${scene.labelKo} 3D 뷰포트`}
    />
  );
}
