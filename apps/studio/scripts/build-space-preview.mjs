#!/usr/bin/env node
// Static SP-05 Space Studio preview generator for `.github/screenshots.json` (P0-04d).
// Uses Vite SSR to render the exact React `SpacePanel` with design-system tokens,
// writing `apps/studio/preview/space.html` with zero external network requests.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

const server = await createServer({
  root: STUDIO_DIR,
  logLevel: "error",
  server: { middlewareMode: true },
  appType: "custom",
});

try {
  const { SpacePanel } = await server.ssrLoadModule("/src/space/SpacePanel.tsx");

  const tokensCss = readFileSync(join(REPO_ROOT, "packages/ui/tokens/tokens.css"), "utf8");
  const componentsCss = readFileSync(join(REPO_ROOT, "packages/ui/src/components.css"), "utf8");
  const spaceCss = readFileSync(join(STUDIO_DIR, "src/space/space.css"), "utf8");

  const scenes = [
    {
      id: "space-water-rocket",
      title: "SP-05 물로켓 · 지구 발사",
      props: { initialTemplateId: "water-rocket", initialPlanet: "earth", initialTimeS: 1.5 },
    },
    {
      id: "space-two-stage-orbit",
      title: "SP-05 2단 우주발사체 · 지구 저궤도",
      props: { initialTemplateId: "two-stage-launcher", initialPlanet: "earth", initialTimeS: 210 },
    },
  ];

  const sections = scenes
    .map(({ id, title, props }) => {
      const markup = renderToStaticMarkup(h(SpacePanel, props));
      return `<section id="${id}" aria-label="${title}" class="space-preview-frame">${markup}</section>`;
    })
    .join("\n");

  const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<title>@kinetra/studio SP-05 Space Preview</title>
<style>
${tokensCss}
${componentsCss}
${spaceCss}
html, body { margin: 0; padding: 0; background: var(--kin-color-bg-app); }
.space-preview-frame { width: 1280px; margin: 0 auto var(--kin-space-600); box-sizing: border-box; }
</style>
</head>
<body>
${sections}
</body>
</html>
`;

  const out = join(REPO_ROOT, "design", "exports", "_impl", "space.html");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  console.log(`wrote ${out} (${scenes.map((s) => s.id).join(", ")})`);
} finally {
  await server.close();
}
