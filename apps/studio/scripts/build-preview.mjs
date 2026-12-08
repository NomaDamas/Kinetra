#!/usr/bin/env node
// Static SC-01 preview generator for design:compare (D0-04).
// Uses Vite's SSR loader to execute the exact React StudioShell components and stylesheets
// (tokens.css, components.css, shell.css), writing dist/preview.html with zero external requests.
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
  const { StudioShell } = await server.ssrLoadModule("/src/StudioShell.tsx");
  const { createInitialShellState } = await server.ssrLoadModule("/src/state.ts");

  const tokensCss = readFileSync(join(REPO_ROOT, "packages/ui/tokens/tokens.css"), "utf8");
  const componentsCss = readFileSync(join(REPO_ROOT, "packages/ui/src/components.css"), "utf8");
  const shellCss = readFileSync(join(STUDIO_DIR, "src/shell.css"), "utf8");

  const scenes = [
    { id: "s1", title: "S1 기본", state: createInitialShellState() },
    {
      id: "s2",
      title: "S2 조립 · 부품 선택",
      state: createInitialShellState({
        selectedPartId: "chassis",
        rightPanelOpen: true,
        rightPanelView: "inspector",
      }),
    },
    {
      id: "s4",
      title: "S4 판정 · 판정 없음",
      state: createInitialShellState({
        mode: "judge",
        rightPanelOpen: true,
        rightPanelView: "verdict",
        timelineOpen: true,
      }),
    },
    {
      id: "s7c",
      title: "S7 (c) 모두 접힘",
      state: createInitialShellState({
        mode: "run",
        leftPanelOpen: false,
        rightPanelOpen: false,
        timelineOpen: false,
        hasRunSample: true,
      }),
    },
    {
      id: "s8",
      title: "S8 행성 전환 직후",
      state: createInitialShellState({
        planet: "moon",
        planetChangedBanner: "moon",
        planetCompiling: true,
        verdictInvalidated: true,
      }),
    },
  ];

  const sections = scenes
    .map(({ id, title, state }) => {
      const markup = renderToStaticMarkup(h(StudioShell, { initialState: state }));
      return `<section id="${id}" aria-label="${title}" class="preview-frame">${markup}</section>`;
    })
    .join("\n");

  const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<title>@kinetra/studio SC-01 preview</title>
<style>
${tokensCss}
${componentsCss}
${shellCss}
html, body { height: auto; }
.preview-frame { width: 1440px; height: 900px; }
</style>
</head>
<body>
${sections}
</body>
</html>
`;

  const out = join(STUDIO_DIR, "dist", "preview.html");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  console.log(`wrote ${out} (${scenes.map((s) => s.id).join(", ")})`);
} finally {
  await server.close();
}
