/**
 * Public entry point for `@kinetra/studio` WebXR Inspector Summary & Evidence Badge (`XR-03b`, Issue #215).
 *
 * Exports:
 * - Domain contracts, SC-11 §2.1 spatial metrics, provenance records, and copy constants (`contract.ts`)
 * - Pure view-model builder, assembly mass/CoM aggregator, world-anchored spatial placement math,
 *   and V1/V5 honesty auditor (`viewModel.ts`)
 * - Self-contained React component (`XRInspectorSummary.tsx`) aligned with `design/briefs/sc-11.md`
 *   (S1, S6, S7, S8, S9, S16) and desktop `B-06a` / `J-04a` contracts
 */

export {
  FORBIDDEN_XR_INSPECTOR_PHRASES,
  PART_ROLE_LABELS_KO,
  SC11_XR_INSPECTOR_METRICS,
  XR_INSPECTOR_ANCHOR_MODES,
  XR_INSPECTOR_COPY,
  XR_INSPECTOR_DEFAULT_PROVENANCE,
  XR_INSPECTOR_EXPANDABLE_SECTIONS,
  XR_INSPECTOR_UI_PROVENANCE,
  type XRAssemblyMassSummaryInput,
  type XRAssemblyMassViewModel,
  type XREvidenceStripViewModel,
  type XRInspectorAnchorMode,
  type XRInspectorBadgeInspection,
  type XRInspectorDefaultProvenance,
  type XRInspectorExpandableSection,
  type XRInspectorSpatialMetrics,
  type XRInspectorSpatialPlacement,
  type XRInspectorSummaryInput,
  type XRInspectorSummaryViewModel,
  type XRInspectorUiProvenance,
  type XRSelectedPartSummaryViewModel,
} from "./contract.ts";

export {
  auditXRInspectorSummaryText,
  buildAssemblyMassViewModel,
  buildSelectedPartSummaryViewModel,
  buildXREvidenceStripViewModel,
  buildXRInspectorSummaryViewModel,
  computeXRInspectorPanelPlacement,
  formatMassSummary,
  resolveMassDisplayUnit,
} from "./viewModel.ts";

export {
  XRInspectorSummary,
  type XRInspectorSummaryProps,
} from "./XRInspectorSummary.tsx";
