import { tokens } from "@kinetra/ui";
import {
  SKIN_DEFAULT_PROVENANCE,
  SKIN_PALETTE_IDS,
  type SkinColorSlot,
  type SkinColorTokenName,
  type SkinCssColorVar,
  type SkinPalette,
  type SkinPaletteId,
} from "./contract.ts";

/**
 * M-06 Token-Only Visual Skin Palettes.
 *
 * Every visual skin color MUST come exclusively from `@kinetra/ui` `tokens`
 * (`packages/ui/tokens/tokens.ts` / `tokens.css`). Zero raw hex, rgb, or hsl
 * color literals exist anywhere in this module.
 */

const COLOR_TOKEN_KEYS: ReadonlySet<string> = new Set(
  Object.keys(tokens).filter((key) => key.startsWith("color.")),
);

/** Type guard asserting that a string is a valid `@kinetra/ui` `color.*` token name. */
export function isSkinColorTokenName(value: string): value is SkinColorTokenName {
  return COLOR_TOKEN_KEYS.has(value);
}

/** Convert a `@kinetra/ui` color token name (e.g. `"color.accent.primary"`) to its CSS var (`"--kin-color-accent-primary"`). */
export function tokenNameToCssVar(token: SkinColorTokenName): SkinCssColorVar {
  return `--kin-${token.replaceAll(".", "-")}` as SkinCssColorVar;
}

/** Resolve one `@kinetra/ui` color token into a frozen `SkinColorSlot`. */
export function resolveSkinColorSlot(token: SkinColorTokenName): SkinColorSlot {
  if (!isSkinColorTokenName(token)) {
    throw new Error(`Invalid @kinetra/ui color token: ${String(token)}`);
  }
  const resolvedColor = tokens[token];
  return Object.freeze({
    token,
    cssVar: tokenNameToCssVar(token),
    resolvedColor,
  });
}

interface PaletteTokenRecipe {
  readonly id: SkinPaletteId;
  readonly labelKo: string;
  readonly primary: SkinColorTokenName;
  readonly secondary: SkinColorTokenName;
  readonly accent: SkinColorTokenName;
  readonly trim: SkinColorTokenName;
  readonly hardware: SkinColorTokenName;
  readonly caution: SkinColorTokenName;
  readonly emissive: SkinColorTokenName;
}

const PALETTE_TOKEN_RECIPES: readonly PaletteTokenRecipe[] = Object.freeze([
  Object.freeze({
    id: "orbital-cobalt",
    labelKo: "궤도 코발트",
    primary: "color.bg.selected",
    secondary: "color.bg.raised",
    accent: "color.accent.primary",
    trim: "color.focus.ring",
    hardware: "color.border.strong",
    caution: "color.status.warning",
    emissive: "color.status.info",
  }),
  Object.freeze({
    id: "telemetry-violet",
    labelKo: "텔레메트리 바이올렛",
    primary: "color.evidence.l2.bg",
    secondary: "color.evidence.l1.bg",
    accent: "color.evidence.l2",
    trim: "color.evidence.l3",
    hardware: "color.badge.cite.text",
    caution: "color.badge.declared.text",
    emissive: "color.evidence.l1",
  }),
  Object.freeze({
    id: "foundry-amber",
    labelKo: "파운드리 앰버",
    primary: "color.badge.estimate.fill",
    secondary: "color.bg.raised",
    accent: "color.status.warning",
    trim: "color.badge.estimate.text",
    hardware: "color.border.strong",
    caution: "color.status.danger",
    emissive: "color.status.warning",
  }),
  Object.freeze({
    id: "cryo-slate",
    labelKo: "크라이오 슬레이트",
    primary: "color.badge.sim.fill",
    secondary: "color.bg.hover",
    accent: "color.status.info",
    trim: "color.text.primary",
    hardware: "color.badge.cite.border",
    caution: "color.status.warning",
    emissive: "color.focus.ring",
  }),
  Object.freeze({
    id: "signal-crimson",
    labelKo: "시그널 크림슨",
    primary: "color.badge.declared.fill",
    secondary: "color.bg.card",
    accent: "color.status.danger",
    trim: "color.badge.declared.text",
    hardware: "color.text.secondary",
    caution: "color.status.warning",
    emissive: "color.status.danger",
  }),
  Object.freeze({
    id: "regolith-graphite",
    labelKo: "레골리스 그라파이트",
    primary: "color.evidence.l0.bg",
    secondary: "color.bg.panel",
    accent: "color.badge.cite.text",
    trim: "color.evidence.l0",
    hardware: "color.border.default",
    caution: "color.status.warning",
    emissive: "color.accent.primary",
  }),
]);

function buildPalette(recipe: PaletteTokenRecipe): SkinPalette {
  return Object.freeze({
    id: recipe.id,
    labelKo: recipe.labelKo,
    badge: "default",
    source: SKIN_DEFAULT_PROVENANCE,
    primary: resolveSkinColorSlot(recipe.primary),
    secondary: resolveSkinColorSlot(recipe.secondary),
    accent: resolveSkinColorSlot(recipe.accent),
    trim: resolveSkinColorSlot(recipe.trim),
    hardware: resolveSkinColorSlot(recipe.hardware),
    caution: resolveSkinColorSlot(recipe.caution),
    emissive: resolveSkinColorSlot(recipe.emissive),
  });
}

/** Built-in token-only skin palettes in canonical order. */
export const SKIN_PALETTES: Readonly<Record<SkinPaletteId, SkinPalette>> = Object.freeze(
  Object.fromEntries(PALETTE_TOKEN_RECIPES.map((recipe) => [recipe.id, buildPalette(recipe)])) as Record<
    SkinPaletteId,
    SkinPalette
  >,
);

/** Ordered list of all token-only skin palettes. */
export const SKIN_PALETTE_LIST: readonly SkinPalette[] = Object.freeze(
  SKIN_PALETTE_IDS.map((id) => SKIN_PALETTES[id]),
);

/** Look up a token-only palette by ID. */
export function getSkinPalette(id: SkinPaletteId): SkinPalette {
  return SKIN_PALETTES[id];
}

/** List every color slot referenced by a palette (useful for token-only audits). */
export function listPaletteColorSlots(palette: SkinPalette): readonly SkinColorSlot[] {
  return [
    palette.primary,
    palette.secondary,
    palette.accent,
    palette.trim,
    palette.hardware,
    palette.caution,
    palette.emissive,
  ];
}
