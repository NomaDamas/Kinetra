import "@kinetra/ui/tokens.css";
import "@kinetra/ui/components.css";
import "./shell.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { StudioShell } from "./StudioShell.tsx";
import { initialStateFromSearch } from "./state.ts";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("missing #root mount element");
}

const initialState = initialStateFromSearch(window.location.search);

createRoot(rootEl).render(
  <StrictMode>
    <StudioShell initialState={initialState} />
  </StrictMode>,
);
