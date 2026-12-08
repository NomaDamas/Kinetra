/**
 * W-02c Moon Plain Canvas — standalone React component for the lunar plain viewport.
 *
 * Mounts a WebGL2 canvas driven by `MoonPlainSceneDescriptor`, loads the CC0 `moon_01` regolith
 * textures when `assetBaseUrl` is supplied, and exposes deterministic data attributes and an
 * accessible honesty caption without coupling to `StudioShell.tsx` or `TopBar.tsx`.
 */

import type { Body } from "@kinetra/schemas";
import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { buildMoonPlainScene } from "./buildMoonPlainScene.ts";
import {
  createMoonPlainRenderer,
  type MoonPlainRenderResult,
  type MoonSceneTextureImages,
} from "./renderer.ts";
import type { MoonPlainSceneDescriptor, MoonPlainSceneOptions } from "./types.ts";

export interface MoonPlainCanvasProps {
  /** Optional pre-built descriptor; if omitted, built deterministically from `options` + `body`. */
  readonly descriptor?: MoonPlainSceneDescriptor;
  readonly options?: MoonPlainSceneOptions;
  readonly body?: Body;
  /** Canvas pixel dimensions (defaults to 960x540). */
  readonly width?: number;
  readonly height?: number;
  /**
   * Optional base URL prefix for loading CC0 `assets/scene/moon/*.jpg` textures in a browser.
   * When omitted, the renderer draws immediately using its deterministic regolith texture.
   */
  readonly assetBaseUrl?: string;
  readonly className?: string;
  readonly onRendered?: (result: MoonPlainRenderResult) => void;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load texture ${src}`));
    img.src = src;
  });
}

function joinAssetUrl(baseUrl: string, repoPath: string): string {
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const trimmedPath = repoPath.replace(/^\/+/, "");
  return `${trimmedBase}/${trimmedPath}`;
}

export function MoonPlainCanvas({
  descriptor,
  options,
  body,
  width = 960,
  height = 540,
  assetBaseUrl,
  className,
  onRendered,
}: MoonPlainCanvasProps): ReactElement {
  const scene = useMemo(
    () => descriptor ?? buildMoonPlainScene(options, body),
    [descriptor, options, body],
  );
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    let disposeRenderer: (() => void) | null = null;

    const mount = async (): Promise<void> => {
      let textures: MoonSceneTextureImages = {};
      if (assetBaseUrl) {
        const maps = scene.ground.material.maps;
        const [albedo, normalGl, roughness] = await Promise.all([
          loadImage(joinAssetUrl(assetBaseUrl, maps.albedo.repoPath)).catch(() => null),
          loadImage(joinAssetUrl(assetBaseUrl, maps.normalGl.repoPath)).catch(() => null),
          loadImage(joinAssetUrl(assetBaseUrl, maps.roughness.repoPath)).catch(() => null),
        ]);
        if (cancelled) return;
        textures = { albedo, normalGl, roughness };
      }

      try {
        const handle = createMoonPlainRenderer(canvas, scene, textures);
        disposeRenderer = handle.dispose;
        const result = handle.renderFrame(0);
        if (!cancelled) {
          setRenderError(null);
          onRendered?.(result);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setRenderError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void mount();

    return () => {
      cancelled = true;
      disposeRenderer?.();
    };
  }, [scene, assetBaseUrl, width, height, onRendered]);

  return (
    <div
      className={className}
      data-scene-id={scene.id}
      data-planet={scene.planet}
      data-sky-color={scene.sky.backgroundHex}
      data-sun-lights={String(scene.sun.lightCount)}
      data-horizon-sharpness={scene.horizon.sharpness}
      data-terrain-relief={String(scene.honesty.terrainReliefIncluded)}
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        backgroundColor: scene.sky.backgroundHex,
      }}
    >
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        aria-label={`${scene.displayNameKo} 3D 뷰포트`}
        style={{
          display: "block",
          width: "100%",
          height: "100%",
        }}
      />
      <div
        data-scene-caption="moon-plain"
        style={{
          position: "absolute",
          left: 12,
          bottom: 12,
          padding: "4px 8px",
          fontSize: 11,
          lineHeight: "16px",
          color: "#d7dce5",
          background: "rgba(0, 0, 0, 0.72)",
          border: "1px solid rgba(255, 255, 255, 0.14)",
          borderRadius: 4,
          pointerEvents: "none",
        }}
      >
        {scene.displayNameKo} · {scene.honesty.noticeKo}
        {renderError ? ` (${renderError})` : ""}
      </div>
    </div>
  );
}
