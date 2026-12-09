/**
 * Public entry point for `@kinetra/studio` WebXR Spatial Library Palette (`XR-03a`, Issue #214).
 *
 * Exports:
 * - Spatial palette contracts, SC-11 size metrics, and spatial UI provenance (`contract.ts`)
 * - Non-head-locked wrist/floating spatial layout & direct/ray grid hit-testing (`layout.ts`)
 * - Atomic `origin: "xr"` Core Hub placement & snap-attach `Publish` builders (`commands.ts`)
 * - Stateful `XRLibraryPaletteController` for built-in parts (`L-01a`) & saved assemblies (`L-01b`)
 *   with category/V5-badge filtering and grab-to-place ghost lifecycle (`controller.ts`)
 * - Self-contained React component (`XRLibraryPalette.tsx`) aligned with SC-11 (`design/briefs/sc-11.md`)
 */

export {
  DEFAULT_XR_PALETTE_CONFIG,
  FORBIDDEN_XR_PALETTE_PHRASES,
  SC11_XR_PALETTE_METRICS,
  XR_PALETTE_ANCHOR_MODES,
  XR_PALETTE_DEFAULT_PROVENANCE,
  XR_PALETTE_LOAD_STATES,
  XR_PALETTE_TABS,
  XR_PALETTE_UI_PROVENANCE,
  type XRPaletteAnchorMode,
  type XRPaletteCancelReason,
  type XRPaletteConfig,
  type XRPaletteControllerOptions,
  type XRPaletteDefaultProvenance,
  type XRPaletteDetailSpec,
  type XRPaletteErrorInfo,
  type XRPaletteGrabSession,
  type XRPaletteGridSlot,
  type XRPaletteLoadState,
  type XRPalettePlaceOutcome,
  type XRPalettePlaceStatus,
  type XRPaletteProjectContext,
  type XRPaletteProvenanceInspection,
  type XRPaletteSpatialMetrics,
  type XRPaletteState,
  type XRPaletteTab,
  type XRPaletteUiProvenance,
} from "./contract.ts";

export {
  computeDefaultQuickPlaceStagePoseYUp,
  computeFloatingPalettePoseYUp,
  computePaletteGridSlots,
  computePalmViewerDot,
  computeWristPalettePoseYUp,
  hitTestPaletteGrid,
  isPointInPaletteReturnZone,
  panelLocalPointToStageYUp,
  resolvePaletteDropPoseKinetra,
  stagePointToPanelLocalM,
  type XRPaletteSlotHit,
} from "./layout.ts";

export {
  buildXrPalettePlacePartPublish,
  buildXrPaletteSnapPlacePublish,
  createXrPalettePoseProvenance,
  DEFAULT_XR_PALETTE_SOURCE_REF,
  wrapXrPalettePublish,
  type BuildXrPalettePlacePartParams,
  type BuildXrPalettePlacePartResult,
  type BuildXrPaletteSnapPlaceParams,
} from "./commands.ts";

export {
  XRLibraryPaletteController,
  type XRPaletteBeginGrabPartParams,
  type XRPaletteBeginGrabSavedParams,
  type XRPaletteQuickPlaceOptions,
  type XRPaletteStepOptions,
  type XRPaletteUpdateGrabParams,
  type XRPaletteWristUpdateParams,
} from "./controller.ts";

export {
  XRLibraryPalette,
  type XRLibraryPaletteProps,
} from "./XRLibraryPalette.tsx";
