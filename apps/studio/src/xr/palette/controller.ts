import type { Project, Publish, WorldPosition } from "@kinetra/schemas";
import {
  createSequentialCommandIdGenerator,
  nextUniqueInstanceId,
  type CommandIdGenerator,
} from "../../gizmo/commands.ts";
import {
  BUILTIN_MATERIAL_CATALOG,
  BUILTIN_PART_LIBRARY_ENTRIES,
  filterAndSortPartEntries,
  findMaterialOption,
  type FilterableBadge,
  type PartCategory,
  type PartLibraryEntry,
  type PartMaterialOption,
  type PartValueRow,
} from "../../library/catalog.ts";
import {
  canonicalAssemblyJson,
  SavedAssemblies,
  SavedAssemblyError,
  type InsertAssemblyResult,
  type SavedAssembly,
} from "../../library/saved-assemblies.ts";
import { evaluateSnapPreview, type SnapPreviewState } from "../../snap/session.ts";
import { sub3 } from "../../viewport/math.ts";
import { evaluateWristMenuVisibility } from "../actions/gestures.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand, XRGrabInputKind, XRGrabInputSample } from "../grab/contract.ts";
import {
  IDENTITY_WORKBENCH_TRANSFORM,
  isFinitePose,
  resolveGrabInputPointer,
} from "../grab/math.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";
import { kinetraPoseToStageYUp } from "../workbench/math.ts";
import {
  buildXrPalettePlacePartPublish,
  buildXrPaletteSnapPlacePublish,
} from "./commands.ts";
import {
  DEFAULT_XR_PALETTE_CONFIG,
  type XRPaletteAnchorMode,
  type XRPaletteCancelReason,
  type XRPaletteConfig,
  type XRPaletteControllerOptions,
  type XRPaletteErrorInfo,
  type XRPaletteGrabSession,
  type XRPaletteLoadState,
  type XRPalettePlaceOutcome,
  type XRPaletteProjectContext,
  type XRPaletteProvenanceInspection,
  type XRPaletteState,
  type XRPaletteTab,
} from "./contract.ts";
import {
  computeDefaultQuickPlaceStagePoseYUp,
  computeFloatingPalettePoseYUp,
  computePaletteGridSlots,
  computeWristPalettePoseYUp,
  hitTestPaletteGrid,
  isPointInPaletteReturnZone,
  resolvePaletteDropPoseKinetra,
} from "./layout.ts";

/**
 * Stateful WebXR Spatial Library Palette Controller (`XR-03a`, Issue #214).
 *
 * Manages:
 * 1. Spatial wrist or world-anchored floating palette state (`headLocked: false`, SC-11 §6).
 * 2. Built-in cited part catalog (`기본 부품`, L-01a) & saved assemblies (`내 것`, L-01b),
 *    with category filtering, V5 value-badge filtering, and source-first sorting.
 * 3. V5 provenance inspection popover state for every numeric spec/parameter/density badge.
 * 4. Hand-tracking pinch and tracked-controller grip/trigger grab-to-place lifecycle:
 *    - Hovering highlights/focuses a tile (never executes on hover; SC-11 §2).
 *    - Pinching/gripping a tile pulls out a local 3D ghost preview (zero commands emitted during
 *      motion, zero Project mutation; rules D1 & I4).
 *    - Optional snap alignment against existing scene snap points during hold.
 *    - Releasing outside the palette commits ONE atomic Core Hub `Publish` (`origin: "xr"`).
 *    - Releasing inside the palette return zone, cancelling, or losing tracking rolls back cleanly.
 */

export interface XRPaletteWristUpdateParams {
  readonly wristPoseYUp?: XRPoseTransform | null;
  readonly palmNormalStageYUp?: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly viewerPoseYUp?: XRPoseTransform | null;
}

export interface XRPaletteBeginGrabPartParams {
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly partId: string;
  readonly pointerStagePoseYUp: XRPoseTransform;
  readonly materialId?: string | null;
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly workbenchTransform?: WorkbenchTransform;
}

export interface XRPaletteBeginGrabSavedParams {
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly savedAssemblyId: string;
  readonly pointerStagePoseYUp: XRPoseTransform;
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly workbenchTransform?: WorkbenchTransform;
}

export interface XRPaletteUpdateGrabParams {
  readonly hand: XRGrabHand;
  readonly pointerStagePoseYUp: XRPoseTransform;
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly workbenchTransform?: WorkbenchTransform;
}

export interface XRPaletteStepOptions {
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly workbenchTransform?: WorkbenchTransform;
}

export interface XRPaletteQuickPlaceOptions {
  readonly hand?: XRGrabHand;
  readonly inputKind?: XRGrabInputKind;
  readonly stagePoseYUp?: XRPoseTransform;
  readonly materialId?: string | null;
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly workbenchTransform?: WorkbenchTransform;
}

function emptyHandRecord<T>(): Record<XRGrabHand, T | null> {
  return { left: null, right: null };
}

function createIdleOutcome(hand: XRGrabHand): XRPalettePlaceOutcome {
  return {
    status: "idle",
    itemKind: null,
    hand,
    inputKind: null,
    itemId: null,
    itemName: null,
    placedInstanceIds: [],
    snapped: false,
    seatedOnGround: false,
    finalPoseKinetra: null,
    finalPoseStageYUp: null,
    command: null,
    publish: null,
    snapCommit: null,
    savedInsertResult: null,
    snapRejection: null,
    cancelReason: null,
    message: "",
  };
}

function createCancelOutcome(params: {
  readonly session: XRPaletteGrabSession;
  readonly reason: XRPaletteCancelReason;
  readonly message: string;
}): XRPalettePlaceOutcome {
  const itemId =
    params.session.itemKind === "part"
      ? (params.session.partEntry?.id ?? null)
      : (params.session.savedAssembly?.id ?? null);
  const itemName =
    params.session.itemKind === "part"
      ? (params.session.partEntry?.displayName ?? null)
      : (params.session.savedAssembly?.file.name ?? null);
  return {
    status: "cancelled",
    itemKind: params.session.itemKind,
    hand: params.session.hand,
    inputKind: params.session.inputKind,
    itemId,
    itemName,
    placedInstanceIds: [],
    snapped: false,
    seatedOnGround: false,
    finalPoseKinetra: null,
    finalPoseStageYUp: null,
    command: null,
    publish: null,
    snapCommit: null,
    savedInsertResult: null,
    snapRejection: null,
    cancelReason: params.reason,
    message: params.message,
  };
}

function computeSavedAssemblyAnchor(assembly: SavedAssembly): WorldPosition {
  const rootId = assembly.file.bundle.root_instance_ids[0];
  const anchorInst =
    assembly.file.bundle.instances.find((inst) => inst.id === rootId) ??
    assembly.file.bundle.instances[0];
  if (!anchorInst) {
    return { x: 0, y: 0, z: 0 };
  }
  return {
    x: anchorInst.pose.position.x,
    y: anchorInst.pose.position.y,
    z: anchorInst.pose.position.z,
  };
}

export class XRLibraryPaletteController {
  private config: XRPaletteConfig;
  private allParts: readonly PartLibraryEntry[];
  private materials: readonly PartMaterialOption[];
  private savedAssembliesManager: SavedAssemblies | null = null;
  private savedAssembliesSnapshot: readonly SavedAssembly[] = [];
  private state: XRPaletteState;

  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly workbench: XRWorkbenchController | null;
  private readonly getWorkbenchTransformFn?: () => WorkbenchTransform;
  private readonly getProjectContextFn?: () => XRPaletteProjectContext;
  private readonly idGen: CommandIdGenerator;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onStateChange?: (state: XRPaletteState) => void;
  private readonly onPlacement?: (outcome: XRPalettePlaceOutcome) => void;
  private readonly onInspectProvenance?: (inspection: XRPaletteProvenanceInspection | null) => void;
  private readonly onRetryLoad?: () => void;
  private readonly listeners = new Set<(state: XRPaletteState) => void>();

  /** Per-hand actuator engagement memory for rising/falling edge detection. */
  private readonly lastEngagedByHand: Record<XRGrabHand, boolean> = {
    left: false,
    right: false,
  };

  constructor(options: XRPaletteControllerOptions = {}) {
    this.config = {
      ...DEFAULT_XR_PALETTE_CONFIG,
      ...options.config,
      metrics: {
        ...DEFAULT_XR_PALETTE_CONFIG.metrics,
        ...(options.config?.metrics ?? {}),
      },
    };
    this.allParts = options.parts ? [...options.parts] : BUILTIN_PART_LIBRARY_ENTRIES;
    this.materials = options.materials ? [...options.materials] : BUILTIN_MATERIAL_CATALOG;
    this.sharedScene = options.sharedScene ?? null;
    this.workbench = options.workbench ?? null;
    this.getWorkbenchTransformFn = options.getWorkbenchTransform;
    this.getProjectContextFn = options.getProjectContext;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-palette");
    this.onPublish = options.onPublish;
    this.onStateChange = options.onStateChange;
    this.onPlacement = options.onPlacement;
    this.onInspectProvenance = options.onInspectProvenance;
    this.onRetryLoad = options.onRetryLoad;

    this.applySavedAssembliesSource(options.savedAssemblies ?? null);

    const visibleParts = filterAndSortPartEntries(this.allParts, {
      query: "",
      categories: [],
      badges: [],
    });
    const gridSlots = computePaletteGridSlots({
      itemKind: "part",
      itemIds: visibleParts.map((entry) => entry.id),
      panelPoseStageYUp: null,
      metrics: this.config.metrics,
    });

    this.state = {
      activeTab: "builtin",
      expanded: this.config.initialExpanded,
      anchorMode: this.config.anchorMode,
      wristHand: this.config.wristHand,
      headLocked: false,
      visible: this.config.pinnedOpen,
      pinnedOpen: this.config.pinnedOpen,
      palmAlignmentCos: null,
      panelPoseStageYUp: null,
      selectedCategory: null,
      selectedBadges: [],
      query: "",
      focusedItemId: null,
      materialOverrides: {},
      visibleParts,
      totalPartCount: this.allParts.length,
      savedAssemblies: this.savedAssembliesSnapshot,
      gridSlots,
      activeProvenance: null,
      activeGrabByHand: emptyHandRecord<XRPaletteGrabSession>(),
      loadState: "ready",
      loadError: null,
      lastOutcome: null,
      placementCount: 0,
      cancelCount: 0,
      revision: 0,
    };
  }

  get currentState(): XRPaletteState {
    return this.state;
  }

  get currentConfig(): XRPaletteConfig {
    return this.config;
  }

  get materialCatalog(): readonly PartMaterialOption[] {
    return this.materials;
  }

  subscribe(listener: (state: XRPaletteState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.cancelAll("session_ended");
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // 1. Tabs, category/badge/query filtering, loading & error states
  // -------------------------------------------------------------------------

  setTab(tab: XRPaletteTab): XRPaletteState {
    if (this.state.activeTab === tab) return this.state;
    if (tab === "saved" && this.savedAssembliesManager) {
      this.savedAssembliesSnapshot = this.savedAssembliesManager.list();
    }
    return this.rebuildDerivedState({
      activeTab: tab,
      focusedItemId: null,
      activeProvenance: null,
      savedAssemblies: this.savedAssembliesSnapshot,
    });
  }

  setCategory(category: PartCategory | null): XRPaletteState {
    if (this.state.selectedCategory === category) return this.state;
    return this.rebuildDerivedState({
      selectedCategory: category,
    });
  }

  toggleCategory(category: PartCategory): XRPaletteState {
    return this.setCategory(this.state.selectedCategory === category ? null : category);
  }

  setBadges(badges: readonly FilterableBadge[]): XRPaletteState {
    const deduped = Array.from(new Set(badges));
    return this.rebuildDerivedState({
      selectedBadges: deduped,
    });
  }

  toggleBadge(badge: FilterableBadge): XRPaletteState {
    const exists = this.state.selectedBadges.includes(badge);
    const next = exists
      ? this.state.selectedBadges.filter((b) => b !== badge)
      : [...this.state.selectedBadges, badge];
    return this.setBadges(next);
  }

  setQuery(query: string): XRPaletteState {
    if (this.state.query === query) return this.state;
    return this.rebuildDerivedState({ query });
  }

  clearFilters(): XRPaletteState {
    return this.rebuildDerivedState({
      selectedCategory: null,
      selectedBadges: [],
      query: "",
    });
  }

  setParts(parts: readonly PartLibraryEntry[]): XRPaletteState {
    this.allParts = [...parts];
    return this.rebuildDerivedState({
      totalPartCount: this.allParts.length,
    });
  }

  setSavedAssemblies(source: SavedAssemblies | readonly SavedAssembly[] | null): XRPaletteState {
    this.applySavedAssembliesSource(source);
    return this.rebuildDerivedState({
      savedAssemblies: this.savedAssembliesSnapshot,
    });
  }

  refreshSavedAssemblies(): XRPaletteState {
    if (this.savedAssembliesManager) {
      this.savedAssembliesSnapshot = this.savedAssembliesManager.list();
      return this.rebuildDerivedState({
        savedAssemblies: this.savedAssembliesSnapshot,
      });
    }
    return this.state;
  }

  setLoadState(loadState: XRPaletteLoadState, loadError: XRPaletteErrorInfo | null = null): XRPaletteState {
    return this.commitState({
      ...this.state,
      loadState,
      loadError: loadState === "error" ? loadError : null,
    });
  }

  retryLoad(): XRPaletteState {
    this.onRetryLoad?.();
    if (this.state.loadState === "error") {
      return this.setLoadState("ready", null);
    }
    return this.state;
  }

  // -------------------------------------------------------------------------
  // 2. Panel presentation, wrist orientation, spatial floating anchor (SC-11)
  // -------------------------------------------------------------------------

  setExpanded(expanded: boolean): XRPaletteState {
    if (this.state.expanded === expanded) return this.state;
    return this.commitState({
      ...this.state,
      expanded,
      activeProvenance: expanded ? this.state.activeProvenance : null,
    });
  }

  toggleExpanded(): XRPaletteState {
    return this.setExpanded(!this.state.expanded);
  }

  setPinnedOpen(pinnedOpen: boolean): XRPaletteState {
    const visible =
      pinnedOpen ||
      this.state.anchorMode === "spatial" ||
      (this.state.palmAlignmentCos !== null &&
        this.state.palmAlignmentCos >= this.config.wristVisibilityCosThreshold);
    return this.commitState({
      ...this.state,
      pinnedOpen,
      visible,
    });
  }

  setAnchorMode(
    anchorMode: XRPaletteAnchorMode,
    viewerPoseYUp?: XRPoseTransform | null,
  ): XRPaletteState {
    let panelPoseStageYUp = this.state.panelPoseStageYUp;
    if (anchorMode === "spatial" && isFinitePose(viewerPoseYUp)) {
      panelPoseStageYUp = computeFloatingPalettePoseYUp({
        viewerPoseYUp,
        side: this.state.wristHand,
        metrics: this.config.metrics,
      });
    }
    return this.rebuildDerivedState({
      anchorMode,
      visible: anchorMode === "spatial" ? true : this.state.visible,
      panelPoseStageYUp,
    });
  }

  /**
   * Place the floating spatial palette once in front of the viewer (world-anchored, NEVER head-locked).
   */
  recenterSpatialPanel(viewerPoseYUp: XRPoseTransform): XRPaletteState {
    if (!isFinitePose(viewerPoseYUp)) return this.state;
    const panelPoseStageYUp = computeFloatingPalettePoseYUp({
      viewerPoseYUp,
      side: this.state.wristHand,
      metrics: this.config.metrics,
    });
    return this.rebuildDerivedState({
      anchorMode: "spatial",
      visible: true,
      panelPoseStageYUp,
    });
  }

  /** Swap the wrist/side hand hosting the palette (`손 바꾸기`, SC-11 §3). */
  swapHand(viewerPoseYUp?: XRPoseTransform | null): XRPaletteState {
    const nextHand: XRGrabHand = this.state.wristHand === "left" ? "right" : "left";
    let panelPoseStageYUp = this.state.panelPoseStageYUp;
    if (this.state.anchorMode === "spatial" && isFinitePose(viewerPoseYUp)) {
      panelPoseStageYUp = computeFloatingPalettePoseYUp({
        viewerPoseYUp,
        side: nextHand,
        metrics: this.config.metrics,
      });
    }
    return this.rebuildDerivedState({
      wristHand: nextHand,
      panelPoseStageYUp,
    });
  }

  /**
   * Update wrist palm visibility and wrist-anchored panel pose from live XR tracking frames.
   * When `anchorMode === "spatial"`, the world-anchored panel pose is intentionally NOT moved with
   * head or wrist motion so the panel is NEVER head-locked (SC-11 §6).
   */
  updateWristOrientation(params: XRPaletteWristUpdateParams): XRPaletteState {
    const evaluation = evaluateWristMenuVisibility({
      wristPoseYUp: params.wristPoseYUp,
      palmNormalStageYUp: params.palmNormalStageYUp,
      viewerPoseYUp: params.viewerPoseYUp,
      cosThreshold: this.config.wristVisibilityCosThreshold,
      pinnedOpen: this.state.pinnedOpen || this.state.anchorMode === "spatial",
    });

    const panelPoseStageYUp =
      this.state.anchorMode === "wrist" && isFinitePose(params.wristPoseYUp)
        ? computeWristPalettePoseYUp(params.wristPoseYUp, this.config.metrics)
        : this.state.panelPoseStageYUp;

    return this.rebuildDerivedState({
      visible: evaluation.visible,
      palmAlignmentCos: evaluation.palmAlignmentCos,
      panelPoseStageYUp,
    });
  }

  // -------------------------------------------------------------------------
  // 3. Focus, material override & V5 provenance popover (SC-11 S3)
  // -------------------------------------------------------------------------

  setFocusedItem(itemId: string | null): XRPaletteState {
    if (this.state.focusedItemId === itemId) return this.state;
    return this.commitState({
      ...this.state,
      focusedItemId: itemId,
    });
  }

  setPartMaterial(partId: string, materialId: string): XRPaletteState {
    if (this.state.materialOverrides[partId] === materialId) return this.state;
    return this.commitState({
      ...this.state,
      materialOverrides: {
        ...this.state.materialOverrides,
        [partId]: materialId,
      },
    });
  }

  resolveMaterialForEntry(
    entry: PartLibraryEntry,
    explicitMaterialId?: string | null,
  ): PartMaterialOption | null {
    if (!entry.usesMaterial) return null;
    const requestedId =
      explicitMaterialId ??
      this.state.materialOverrides[entry.id] ??
      entry.defaultMaterial?.id ??
      null;
    return findMaterialOption(requestedId, this.materials) ?? entry.defaultMaterial ?? null;
  }

  inspectValueRow(entry: PartLibraryEntry, row: PartValueRow): XRPaletteState {
    const inspection: XRPaletteProvenanceInspection = {
      partId: entry.id,
      partName: entry.displayName,
      label: row.label,
      formattedValue: row.formattedValue,
      displayUnit: row.displayUnit,
      badge: row.badge,
      source: row.source,
      assetProvenance: entry.assetProvenance,
    };
    this.onInspectProvenance?.(inspection);
    return this.commitState({
      ...this.state,
      activeProvenance: inspection,
    });
  }

  inspectSavedAssemblyProvenance(assembly: SavedAssembly): XRPaletteState {
    const inspection: XRPaletteProvenanceInspection = {
      partId: assembly.id,
      partName: assembly.file.name,
      label: "내 조립체 저장 출처",
      formattedValue: `${assembly.summary.instanceCount}`,
      displayUnit: "개 부품",
      badge: assembly.file.provenance.badge,
      source: assembly.file.provenance.source,
      assetProvenance: {
        license: "사용자 저장 조립체 (L-01b)",
        attribution: `조립체 해시 ${assembly.file.bundle_hash.slice(0, 19)}…`,
        ledgerRef: "apps/studio/src/library/saved-assemblies.ts",
      },
    };
    this.onInspectProvenance?.(inspection);
    return this.commitState({
      ...this.state,
      activeProvenance: inspection,
    });
  }

  closeProvenance(): XRPaletteState {
    if (!this.state.activeProvenance) return this.state;
    this.onInspectProvenance?.(null);
    return this.commitState({
      ...this.state,
      activeProvenance: null,
    });
  }

  // -------------------------------------------------------------------------
  // 4. Grab-to-place lifecycle (Hand pinch & Controller grip/trigger)
  // -------------------------------------------------------------------------

  /**
   * Begin pulling a built-in part off the palette into 3D space (local ghost only; zero commands).
   */
  beginGrabPart(params: XRPaletteBeginGrabPartParams): XRPaletteGrabSession | null {
    if (!isFinitePose(params.pointerStagePoseYUp)) return null;
    const entry = this.allParts.find((p) => p.id === params.partId);
    if (!entry) return null;

    if (this.state.activeGrabByHand[params.hand]) {
      this.cancelGrab(params.hand, "user_cancel");
    }

    const project = this.resolveProjectContext(params.project).project;
    const workbenchTransform = this.resolveWorkbenchTransform(params.workbenchTransform);
    const materialOption = this.resolveMaterialForEntry(entry, params.materialId);
    const previewInstanceId = nextUniqueInstanceId(entry.partDef.id, project);

    const drop = resolvePaletteDropPoseKinetra({
      pointerStagePoseYUp: params.pointerStagePoseYUp,
      workbenchTransform,
      partDef: entry.partDef,
      seatNearGroundPlane: this.config.seatNearGroundPlane,
      groundSnapClearanceM: this.config.groundSnapClearanceM,
      groundZM: this.config.groundZM,
    });

    const insidePaletteReturnZone = isPointInPaletteReturnZone({
      stagePointYUp: params.pointerStagePoseYUp.position,
      panelPoseStageYUp: this.state.panelPoseStageYUp,
      metrics: this.config.metrics,
    });

    const snapPreview = this.evaluatePaletteSnapPreview({
      partEntry: entry,
      previewInstanceId,
      poseKinetra: drop.poseKinetra,
      project,
      insidePaletteReturnZone,
    });

    const effectivePoseKinetra =
      snapPreview?.status === "snapped" &&
      snapPreview.previewPosition &&
      snapPreview.previewOrientation
        ? {
            position: snapPreview.previewPosition,
            orientation: snapPreview.previewOrientation,
          }
        : drop.poseKinetra;

    const effectivePoseStageYUp =
      snapPreview?.status === "snapped"
        ? kinetraPoseToStageYUp(
            effectivePoseKinetra.position,
            effectivePoseKinetra.orientation,
            workbenchTransform,
          )
        : drop.poseStageYUp;

    const nowMs = params.timeMs ?? Date.now();
    const session: XRPaletteGrabSession = {
      itemKind: "part",
      hand: params.hand,
      inputKind: params.inputKind,
      partEntry: entry,
      savedAssembly: null,
      materialId: materialOption?.id ?? null,
      materialOption,
      previewInstanceId,
      currentPoseKinetra: effectivePoseKinetra,
      currentPoseStageYUp: effectivePoseStageYUp,
      insidePaletteReturnZone,
      seatedOnGround: snapPreview?.status === "snapped" ? false : drop.seatedOnGround,
      snapPreview,
      startedAtMs: nowMs,
      lastUpdatedAtMs: nowMs,
    };

    this.lastEngagedByHand[params.hand] = true;
    this.commitState({
      ...this.state,
      focusedItemId: entry.id,
      activeGrabByHand: {
        ...this.state.activeGrabByHand,
        [params.hand]: session,
      },
    });
    return session;
  }

  /**
   * Begin pulling a saved user assembly ("내 것") off the palette (local ghost only; zero commands).
   */
  beginGrabSavedAssembly(params: XRPaletteBeginGrabSavedParams): XRPaletteGrabSession | null {
    if (!isFinitePose(params.pointerStagePoseYUp)) return null;
    const assembly = this.state.savedAssemblies.find((a) => a.id === params.savedAssemblyId);
    if (!assembly) return null;

    if (this.state.activeGrabByHand[params.hand]) {
      this.cancelGrab(params.hand, "user_cancel");
    }

    const workbenchTransform = this.resolveWorkbenchTransform(params.workbenchTransform);
    const drop = resolvePaletteDropPoseKinetra({
      pointerStagePoseYUp: params.pointerStagePoseYUp,
      workbenchTransform,
      partDef: undefined,
      seatNearGroundPlane: false,
      groundSnapClearanceM: this.config.groundSnapClearanceM,
      groundZM: this.config.groundZM,
    });
    const insidePaletteReturnZone = isPointInPaletteReturnZone({
      stagePointYUp: params.pointerStagePoseYUp.position,
      panelPoseStageYUp: this.state.panelPoseStageYUp,
      metrics: this.config.metrics,
    });

    const nowMs = params.timeMs ?? Date.now();
    const session: XRPaletteGrabSession = {
      itemKind: "saved-assembly",
      hand: params.hand,
      inputKind: params.inputKind,
      partEntry: null,
      savedAssembly: assembly,
      materialId: null,
      materialOption: null,
      previewInstanceId: assembly.id,
      currentPoseKinetra: drop.poseKinetra,
      currentPoseStageYUp: drop.poseStageYUp,
      insidePaletteReturnZone,
      seatedOnGround: false,
      snapPreview: null,
      startedAtMs: nowMs,
      lastUpdatedAtMs: nowMs,
    };

    this.lastEngagedByHand[params.hand] = true;
    this.commitState({
      ...this.state,
      focusedItemId: assembly.id,
      activeGrabByHand: {
        ...this.state.activeGrabByHand,
        [params.hand]: session,
      },
    });
    return session;
  }

  /**
   * Update an active palette grab ghost preview as the user moves their hand/controller.
   * Emits ZERO Core Hub commands (rule I4) and never mutates `Project` (rule D1).
   */
  updateGrabPose(params: XRPaletteUpdateGrabParams): XRPaletteGrabSession | null {
    const active = this.state.activeGrabByHand[params.hand];
    if (!active) return null;
    if (!isFinitePose(params.pointerStagePoseYUp)) {
      this.cancelGrab(params.hand, "invalid_pose");
      return null;
    }

    const project = this.resolveProjectContext(params.project).project;
    const workbenchTransform = this.resolveWorkbenchTransform(params.workbenchTransform);
    const insidePaletteReturnZone = isPointInPaletteReturnZone({
      stagePointYUp: params.pointerStagePoseYUp.position,
      panelPoseStageYUp: this.state.panelPoseStageYUp,
      metrics: this.config.metrics,
    });

    const drop = resolvePaletteDropPoseKinetra({
      pointerStagePoseYUp: params.pointerStagePoseYUp,
      workbenchTransform,
      partDef: active.partEntry?.partDef,
      seatNearGroundPlane:
        active.itemKind === "part" ? this.config.seatNearGroundPlane : false,
      groundSnapClearanceM: this.config.groundSnapClearanceM,
      groundZM: this.config.groundZM,
    });

    const snapPreview =
      active.itemKind === "part" && active.partEntry
        ? this.evaluatePaletteSnapPreview({
            partEntry: active.partEntry,
            previewInstanceId: active.previewInstanceId,
            poseKinetra: drop.poseKinetra,
            project,
            insidePaletteReturnZone,
          })
        : null;

    const effectivePoseKinetra =
      snapPreview?.status === "snapped" &&
      snapPreview.previewPosition &&
      snapPreview.previewOrientation
        ? {
            position: snapPreview.previewPosition,
            orientation: snapPreview.previewOrientation,
          }
        : drop.poseKinetra;

    const effectivePoseStageYUp =
      snapPreview?.status === "snapped"
        ? kinetraPoseToStageYUp(
            effectivePoseKinetra.position,
            effectivePoseKinetra.orientation,
            workbenchTransform,
          )
        : drop.poseStageYUp;

    const updated: XRPaletteGrabSession = {
      ...active,
      currentPoseKinetra: effectivePoseKinetra,
      currentPoseStageYUp: effectivePoseStageYUp,
      insidePaletteReturnZone,
      seatedOnGround: snapPreview?.status === "snapped" ? false : drop.seatedOnGround,
      snapPreview,
      lastUpdatedAtMs: params.timeMs ?? Date.now(),
    };

    this.commitState({
      ...this.state,
      activeGrabByHand: {
        ...this.state.activeGrabByHand,
        [params.hand]: updated,
      },
    });
    return updated;
  }

  /**
   * Release the held palette ghost:
   * - If released inside the palette return zone, cancels cleanly (zero commands).
   * - Otherwise emits ONE atomic Core Hub `Publish` (`origin: "xr"`) placing the new part
   *   (with optional snap joint) or inserting the saved user assembly.
   */
  releaseGrab(
    hand: XRGrabHand,
    options: XRPaletteStepOptions = {},
  ): XRPalettePlaceOutcome {
    const active = this.state.activeGrabByHand[hand];
    this.lastEngagedByHand[hand] = false;
    if (!active) {
      return createIdleOutcome(hand);
    }

    if (active.insidePaletteReturnZone) {
      return this.cancelGrab(hand, "returned_to_palette");
    }

    const ctx = this.resolveProjectContext(options.project, options.baseRevision);
    const workbenchTransform = this.resolveWorkbenchTransform(options.workbenchTransform);
    const commandId = this.idGen.next();

    if (active.itemKind === "part" && active.partEntry) {
      const partEntry = active.partEntry;
      let outcome: XRPalettePlaceOutcome;

      if (
        this.config.enableSnapOnRelease &&
        active.snapPreview?.status === "snapped" &&
        active.snapPreview.activeCandidate
      ) {
        const snapCommit = buildXrPaletteSnapPlacePublish({
          project: ctx.project,
          commandId,
          baseRevision: ctx.baseRevision,
          candidate: active.snapPreview.activeCandidate,
          partDef: partEntry.partDef,
          material: active.materialOption?.material ?? null,
          materialId: active.materialId,
          jointOptions: this.config.snapJointOptions,
        });
        this.emitPublish(snapCommit.publish);

        const finalPoseKinetra = active.snapPreview.activeCandidate.alignedPose;
        const finalPoseStageYUp = kinetraPoseToStageYUp(
          finalPoseKinetra.position,
          finalPoseKinetra.orientation,
          workbenchTransform,
        );
        outcome = {
          status: "committed",
          itemKind: "part",
          hand,
          inputKind: active.inputKind,
          itemId: partEntry.id,
          itemName: partEntry.displayName,
          placedInstanceIds: snapCommit.addedInstanceId
            ? [snapCommit.addedInstanceId]
            : [active.previewInstanceId],
          snapped: true,
          seatedOnGround: false,
          finalPoseKinetra,
          finalPoseStageYUp,
          command: snapCommit.command,
          publish: snapCommit.publish,
          snapCommit,
          savedInsertResult: null,
          snapRejection: null,
          cancelReason: null,
          message: `${partEntry.displayName} 스냅 결합 배치 완료`,
        };
      } else {
        const built = buildXrPalettePlacePartPublish({
          project: ctx.project,
          commandId,
          baseRevision: ctx.baseRevision,
          instanceId: active.previewInstanceId,
          partDef: partEntry.partDef,
          position: active.currentPoseKinetra.position,
          orientation: active.currentPoseKinetra.orientation,
          material: active.materialOption?.material ?? null,
          materialId: active.materialId,
          inputKind: active.inputKind,
        });
        this.emitPublish(built.publish);

        outcome = {
          status: "committed",
          itemKind: "part",
          hand,
          inputKind: active.inputKind,
          itemId: partEntry.id,
          itemName: partEntry.displayName,
          placedInstanceIds: [active.previewInstanceId],
          snapped: false,
          seatedOnGround: active.seatedOnGround,
          finalPoseKinetra: active.currentPoseKinetra,
          finalPoseStageYUp: active.currentPoseStageYUp,
          command: built.command,
          publish: built.publish,
          snapCommit: null,
          savedInsertResult: null,
          snapRejection: active.snapPreview?.rejection ?? null,
          cancelReason: null,
          message: `${partEntry.displayName} 배치 완료`,
        };
      }

      this.commitState({
        ...this.state,
        activeGrabByHand: {
          ...this.state.activeGrabByHand,
          [hand]: null,
        },
        lastOutcome: outcome,
        placementCount: this.state.placementCount + 1,
      });
      this.onPlacement?.(outcome);
      return outcome;
    }

    // Saved assembly ("내 것") placement via L-01b `SavedAssemblies.planInsert`
    if (active.itemKind === "saved-assembly" && active.savedAssembly) {
      return this.commitSavedAssemblyPlacement({
        active,
        project: ctx.project,
        baseRevision: ctx.baseRevision,
        commandId,
      });
    }

    return this.cancelGrab(hand, "invalid_pose");
  }

  /**
   * Step a raw WebXR hand-tracking or tracked-controller input sample against the spatial palette.
   * Handles hover focus, pinch/grip rising-edge grab off a grid slot, live ghost update, and
   * release commit/cancel.
   */
  stepInput(
    sample: XRGrabInputSample,
    options: XRPaletteStepOptions = {},
  ): XRPalettePlaceOutcome | null {
    const hand = sample.hand;
    const wasEngaged = this.lastEngagedByHand[hand];
    const pointer = resolveGrabInputPointer(sample, wasEngaged);
    const active = this.state.activeGrabByHand[hand];

    if (active) {
      if (!pointer.tracked) {
        return this.cancelGrab(hand, "tracking_lost");
      }
      if (pointer.cancelPressed) {
        return this.cancelGrab(hand, "user_cancel");
      }
      if (pointer.engaged) {
        this.lastEngagedByHand[hand] = true;
        this.updateGrabPose({
          hand,
          pointerStagePoseYUp: pointer.poseStageYUp,
          timeMs: options.timeMs,
          project: options.project,
          workbenchTransform: options.workbenchTransform,
        });
        return null;
      }
      return this.releaseGrab(hand, options);
    }

    this.lastEngagedByHand[hand] = pointer.engaged;

    if (!pointer.tracked || !this.state.visible || !this.state.expanded) {
      return null;
    }

    const hit = hitTestPaletteGrid({
      slots: this.state.gridSlots,
      panelPoseStageYUp: this.state.panelPoseStageYUp,
      pointerStagePoseYUp: pointer.poseStageYUp,
      rayStageYUp: pointer.rayStageYUp,
    });

    if (hit && this.state.focusedItemId !== hit.slot.id) {
      this.setFocusedItem(hit.slot.id);
    }

    // Rising edge on pinch/grip over a palette tile starts grab-to-place ghost.
    if (!wasEngaged && pointer.engaged && hit) {
      if (hit.slot.itemKind === "part") {
        this.beginGrabPart({
          hand,
          inputKind: pointer.inputKind,
          partId: hit.slot.id,
          pointerStagePoseYUp: pointer.poseStageYUp,
          timeMs: options.timeMs,
          project: options.project,
          workbenchTransform: options.workbenchTransform,
        });
      } else {
        this.beginGrabSavedAssembly({
          hand,
          inputKind: pointer.inputKind,
          savedAssemblyId: hit.slot.id,
          pointerStagePoseYUp: pointer.poseStageYUp,
          timeMs: options.timeMs,
          project: options.project,
          workbenchTransform: options.workbenchTransform,
        });
      }
    }

    return null;
  }

  /**
   * Accessible click/trigger placement fallback (SC-11 §2: fires on pointer release).
   * Places the selected part in front of the palette / workbench origin via one atomic `Publish`.
   */
  quickPlacePart(
    partId: string,
    options: XRPaletteQuickPlaceOptions = {},
  ): XRPalettePlaceOutcome {
    const hand: XRGrabHand =
      options.hand ?? (this.state.wristHand === "left" ? "right" : "left");
    const inputKind: XRGrabInputKind = options.inputKind ?? "controller-grip";
    const workbenchTransform = this.resolveWorkbenchTransform(options.workbenchTransform);
    const stagePoseYUp =
      options.stagePoseYUp ??
      computeDefaultQuickPlaceStagePoseYUp({
        panelPoseStageYUp: this.state.panelPoseStageYUp,
        workbenchTransform,
      });

    const session = this.beginGrabPart({
      hand,
      inputKind,
      partId,
      pointerStagePoseYUp: stagePoseYUp,
      materialId: options.materialId,
      project: options.project,
      workbenchTransform,
    });
    if (!session) {
      return createIdleOutcome(hand);
    }

    // Ensure quick-place never gets swallowed by the return-zone check even if panel pose is close.
    if (session.insidePaletteReturnZone) {
      this.commitState({
        ...this.state,
        activeGrabByHand: {
          ...this.state.activeGrabByHand,
          [hand]: {
            ...session,
            insidePaletteReturnZone: false,
          },
        },
      });
    }

    return this.releaseGrab(hand, {
      project: options.project,
      baseRevision: options.baseRevision,
      workbenchTransform,
    });
  }

  /** Accessible click/trigger placement for a saved assembly ("내 것"). */
  quickPlaceSavedAssembly(
    savedAssemblyId: string,
    options: XRPaletteQuickPlaceOptions = {},
  ): XRPalettePlaceOutcome {
    const hand: XRGrabHand =
      options.hand ?? (this.state.wristHand === "left" ? "right" : "left");
    const inputKind: XRGrabInputKind = options.inputKind ?? "controller-grip";
    const workbenchTransform = this.resolveWorkbenchTransform(options.workbenchTransform);
    const stagePoseYUp =
      options.stagePoseYUp ??
      computeDefaultQuickPlaceStagePoseYUp({
        panelPoseStageYUp: this.state.panelPoseStageYUp,
        workbenchTransform,
      });

    const session = this.beginGrabSavedAssembly({
      hand,
      inputKind,
      savedAssemblyId,
      pointerStagePoseYUp: stagePoseYUp,
      project: options.project,
      workbenchTransform,
    });
    if (!session) {
      return createIdleOutcome(hand);
    }

    if (session.insidePaletteReturnZone) {
      this.commitState({
        ...this.state,
        activeGrabByHand: {
          ...this.state.activeGrabByHand,
          [hand]: {
            ...session,
            insidePaletteReturnZone: false,
          },
        },
      });
    }

    return this.releaseGrab(hand, {
      project: options.project,
      baseRevision: options.baseRevision,
      workbenchTransform,
    });
  }

  /** Cancel an active palette grab without emitting any Core Hub command. */
  cancelGrab(
    hand: XRGrabHand,
    reason: XRPaletteCancelReason = "user_cancel",
  ): XRPalettePlaceOutcome {
    const active = this.state.activeGrabByHand[hand];
    this.lastEngagedByHand[hand] = false;
    if (!active) {
      return createIdleOutcome(hand);
    }

    const message =
      reason === "returned_to_palette"
        ? "팔레트로 되돌려 배치를 취소했습니다"
        : reason === "tracking_lost"
          ? "손/컨트롤러 추적이 끊겨 배치를 취소했습니다"
          : reason === "session_ended"
            ? "XR 세션이 종료되어 배치를 취소했습니다"
            : "배치를 취소했습니다";

    const outcome = createCancelOutcome({ session: active, reason, message });
    this.commitState({
      ...this.state,
      activeGrabByHand: {
        ...this.state.activeGrabByHand,
        [hand]: null,
      },
      lastOutcome: outcome,
      cancelCount: this.state.cancelCount + 1,
    });
    this.onPlacement?.(outcome);
    return outcome;
  }

  cancelAll(reason: XRPaletteCancelReason = "user_cancel"): void {
    if (this.state.activeGrabByHand.left) {
      this.cancelGrab("left", reason);
    }
    if (this.state.activeGrabByHand.right) {
      this.cancelGrab("right", reason);
    }
  }

  handleSessionEnded(): void {
    this.cancelAll("session_ended");
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private applySavedAssembliesSource(
    source: SavedAssemblies | readonly SavedAssembly[] | null,
  ): void {
    if (!source) {
      this.savedAssembliesManager = null;
      this.savedAssembliesSnapshot = [];
      return;
    }
    if (source instanceof SavedAssemblies) {
      this.savedAssembliesManager = source;
      this.savedAssembliesSnapshot = source.list();
      return;
    }
    this.savedAssembliesManager = null;
    this.savedAssembliesSnapshot = [...source];
  }

  private resolveWorkbenchTransform(override?: WorkbenchTransform): WorkbenchTransform {
    if (override) return override;
    if (this.workbench) return this.workbench.currentState.transform;
    if (this.getWorkbenchTransformFn) return this.getWorkbenchTransformFn();
    return IDENTITY_WORKBENCH_TRANSFORM;
  }

  private resolveProjectContext(
    projectOverride?: Project | null,
    baseRevisionOverride?: number,
  ): XRPaletteProjectContext {
    if (projectOverride !== undefined) {
      const fallback = this.getProjectContextFn?.();
      return {
        project: projectOverride,
        baseRevision:
          baseRevisionOverride ??
          fallback?.baseRevision ??
          this.sharedScene?.snapshot.revision ??
          0,
      };
    }
    if (this.getProjectContextFn) {
      const ctx = this.getProjectContextFn();
      return {
        project: ctx.project,
        baseRevision: baseRevisionOverride ?? ctx.baseRevision,
      };
    }
    if (this.sharedScene) {
      return {
        project: this.sharedScene.documentState.project,
        baseRevision: baseRevisionOverride ?? this.sharedScene.snapshot.revision ?? 0,
      };
    }
    return {
      project: null,
      baseRevision: baseRevisionOverride ?? 0,
    };
  }

  private evaluatePaletteSnapPreview(params: {
    readonly partEntry: PartLibraryEntry;
    readonly previewInstanceId: string;
    readonly poseKinetra: { readonly position: WorldPosition; readonly orientation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number } };
    readonly project: Project | null | undefined;
    readonly insidePaletteReturnZone: boolean;
  }): SnapPreviewState | null {
    if (!this.config.enableSnapOnRelease || params.insidePaletteReturnZone || !params.project) {
      return null;
    }
    if ((params.partEntry.partDef.snap_points?.length ?? 0) === 0) {
      return null;
    }
    if ((params.project.design?.instances?.length ?? 0) === 0) {
      return null;
    }
    return evaluateSnapPreview({
      moving: {
        instanceId: params.previewInstanceId,
        partDef: params.partEntry.partDef,
        position: params.poseKinetra.position,
        orientation: params.poseKinetra.orientation,
      },
      isNewInstance: true,
      project: params.project,
      options: {
        config: this.config.snapConfig,
      },
    });
  }

  private commitSavedAssemblyPlacement(params: {
    readonly active: XRPaletteGrabSession;
    readonly project: Project | null | undefined;
    readonly baseRevision: number;
    readonly commandId: string;
  }): XRPalettePlaceOutcome {
    const assembly = params.active.savedAssembly!;
    const hand = params.active.hand;

    if (!params.project) {
      const outcome: XRPalettePlaceOutcome = {
        status: "rejected",
        itemKind: "saved-assembly",
        hand,
        inputKind: params.active.inputKind,
        itemId: assembly.id,
        itemName: assembly.file.name,
        placedInstanceIds: [],
        snapped: false,
        seatedOnGround: false,
        finalPoseKinetra: null,
        finalPoseStageYUp: null,
        command: null,
        publish: null,
        snapCommit: null,
        savedInsertResult: null,
        snapRejection: null,
        cancelReason: "drop_rejected",
        message: "열린 프로젝트가 없어 내 조립체를 배치할 수 없습니다",
      };
      this.commitState({
        ...this.state,
        activeGrabByHand: {
          ...this.state.activeGrabByHand,
          [hand]: null,
        },
        lastOutcome: outcome,
        cancelCount: this.state.cancelCount + 1,
      });
      this.onPlacement?.(outcome);
      return outcome;
    }

    const anchor = computeSavedAssemblyAnchor(assembly);
    const offsetM = sub3(params.active.currentPoseKinetra.position, anchor);

    let insertResult: InsertAssemblyResult;
    try {
      let manager = this.savedAssembliesManager;
      let targetId = assembly.id;
      if (!manager || !manager.get(assembly.id)) {
        manager = new SavedAssemblies();
        const imported = manager.importJson(canonicalAssemblyJson(assembly.file));
        targetId = imported.id;
      }
      insertResult = manager.planInsert(targetId, {
        project: params.project,
        offsetM,
        commandId: params.commandId,
        baseRevision: params.baseRevision,
        origin: "xr",
      });
    } catch (error) {
      const isConflict =
        error instanceof SavedAssemblyError && error.code === "definition_conflict";
      const outcome: XRPalettePlaceOutcome = {
        status: "rejected",
        itemKind: "saved-assembly",
        hand,
        inputKind: params.active.inputKind,
        itemId: assembly.id,
        itemName: assembly.file.name,
        placedInstanceIds: [],
        snapped: false,
        seatedOnGround: false,
        finalPoseKinetra: null,
        finalPoseStageYUp: null,
        command: null,
        publish: null,
        snapCommit: null,
        savedInsertResult: null,
        snapRejection: null,
        cancelReason: isConflict ? "definition_conflict" : "drop_rejected",
        message:
          error instanceof Error
            ? `조립체 배치 거부: ${error.message}`
            : "조립체를 배치할 수 없습니다",
      };
      this.commitState({
        ...this.state,
        activeGrabByHand: {
          ...this.state.activeGrabByHand,
          [hand]: null,
        },
        lastOutcome: outcome,
        cancelCount: this.state.cancelCount + 1,
      });
      this.onPlacement?.(outcome);
      return outcome;
    }

    if (insertResult.publish) {
      this.emitPublish(insertResult.publish);
    }

    const placedInstanceIds = Object.values(insertResult.instanceIdMap);
    const outcome: XRPalettePlaceOutcome = {
      status: "committed",
      itemKind: "saved-assembly",
      hand,
      inputKind: params.active.inputKind,
      itemId: assembly.id,
      itemName: assembly.file.name,
      placedInstanceIds,
      snapped: false,
      seatedOnGround: false,
      finalPoseKinetra: params.active.currentPoseKinetra,
      finalPoseStageYUp: params.active.currentPoseStageYUp,
      command: insertResult.command,
      publish: insertResult.publish,
      snapCommit: null,
      savedInsertResult: insertResult,
      snapRejection: null,
      cancelReason: null,
      message: `${assembly.file.name} (${placedInstanceIds.length}개 부품) 배치 완료`,
    };

    this.commitState({
      ...this.state,
      activeGrabByHand: {
        ...this.state.activeGrabByHand,
        [hand]: null,
      },
      lastOutcome: outcome,
      placementCount: this.state.placementCount + 1,
    });
    this.onPlacement?.(outcome);
    return outcome;
  }

  private emitPublish(message: Publish): void {
    if (this.sharedScene) {
      this.sharedScene.publishXrCommand(message.command, message.id);
    }
    this.onPublish?.(message);
  }

  private rebuildDerivedState(partial: Partial<XRPaletteState>): XRPaletteState {
    const nextTab = partial.activeTab ?? this.state.activeTab;
    const nextCategory =
      partial.selectedCategory !== undefined
        ? partial.selectedCategory
        : this.state.selectedCategory;
    const nextBadges = partial.selectedBadges ?? this.state.selectedBadges;
    const nextQuery = partial.query ?? this.state.query;
    const nextPanelPose =
      partial.panelPoseStageYUp !== undefined
        ? partial.panelPoseStageYUp
        : this.state.panelPoseStageYUp;
    const nextSaved = partial.savedAssemblies ?? this.state.savedAssemblies;

    const visibleParts = filterAndSortPartEntries(this.allParts, {
      query: nextQuery,
      categories: nextCategory ? [nextCategory] : [],
      badges: nextBadges,
    });

    const gridSlots =
      nextTab === "builtin"
        ? computePaletteGridSlots({
            itemKind: "part",
            itemIds: visibleParts.map((entry) => entry.id),
            panelPoseStageYUp: nextPanelPose,
            metrics: this.config.metrics,
          })
        : computePaletteGridSlots({
            itemKind: "saved-assembly",
            itemIds: nextSaved.map((assembly) => assembly.id),
            panelPoseStageYUp: nextPanelPose,
            metrics: this.config.metrics,
          });

    return this.commitState({
      ...this.state,
      ...partial,
      visibleParts,
      totalPartCount: this.allParts.length,
      savedAssemblies: nextSaved,
      gridSlots,
    });
  }

  private commitState(next: Omit<XRPaletteState, "revision"> | XRPaletteState): XRPaletteState {
    const committed: XRPaletteState = {
      ...next,
      headLocked: false,
      revision: this.state.revision + 1,
    };
    this.state = committed;
    this.onStateChange?.(committed);
    for (const listener of this.listeners) {
      listener(committed);
    }
    return committed;
  }
}
