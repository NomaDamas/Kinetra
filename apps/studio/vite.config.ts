import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@kinetra/ui/tokens.css": resolve(import.meta.dirname, "../../packages/ui/tokens/tokens.css"),
      "@kinetra/ui/components.css": resolve(import.meta.dirname, "../../packages/ui/src/components.css"),
      "@kinetra/ui": resolve(import.meta.dirname, "../../packages/ui/src/index.ts"),
    },
  },
});
