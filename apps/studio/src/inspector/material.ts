/**
 * Material inspector barrel module (`B-06b`, issue #116).
 *
 * Re-exports the `MaterialInspector` panel component alongside its domain contract,
 * built-in B-07 catalog loader, PBR mapping preview helpers, and protocol command builders.
 */

import "./material-inspector.css";

export {
  BUILTIN_S1_MATERIAL_CATALOG,
  buildMaterialInspectorViewModel,
  buildMaterialInspectorViewModelFromProject,
  buildMaterialPresetOptions,
  buildPbrRendererMapping,
  convertModulusFromPa,
  convertModulusToPa,
  convertStrengthFromPa,
  convertStrengthToPa,
  createMaterialPropertyOverrideCommands,
  createResetToCatalogMaterialCommands,
  createSelectMaterialPresetCommands,
  filamentReflectanceToF0,
  filamentReflectanceToIor,
  findCatalogEntry,
  FORBIDDEN_MATERIAL_TERMS,
  formatMaterialNumber,
  FRICTION_PROVENANCE_NOTE,
  inspectStrengthBasis,
  MATERIAL_KOREAN_NAMES,
  NEUTRAL_FALLBACK_PBR,
  sanitizeCustomMaterialId,
  srgbChannelToLinear,
  srgbHexToLinearRgba,
  STRENGTH_BASIS_COMPARISON_WARNING,
  validateMaterialPropertyInput,
  type BuildMaterialInspectorInput,
  type MaterialInspectorViewModel,
  type MaterialMassImpactViewModel,
  type MaterialNumericValidationResult,
  type MaterialPresetOption,
  type MaterialPropertyFieldViewModel,
  type MaterialPropertyKey,
  type MaterialValueEvidence,
  type ModulusDisplayUnit,
  type PbrRendererMapping,
  type PbrSlotKey,
  type StrengthBasisKind,
  type StrengthDisplayUnit,
} from "./material-contract.ts";

export { MaterialInspector, type MaterialInspectorProps } from "./MaterialInspector.tsx";
