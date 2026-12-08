import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@kinetra/ui/tokens.css": resolve(import.meta.dirname, "../../packages/ui/tokens/tokens.css"),
      "@kinetra/ui/components.css": resolve(import.meta.dirname, "../../packages/ui/src/components.css"),
      "@kinetra/ui": resolve(import.meta.dirname, "../../packages/ui/src/index.ts"),
    },
  },
  test: {
    environment: "happy-dom",
    include: ["test/**/*.test.{ts,tsx}"],
  },
});
