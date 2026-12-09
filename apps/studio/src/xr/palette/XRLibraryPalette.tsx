import type { Badge } from "@kinetra/schemas";
import { ValueBadge, VALUE_BADGE_LABELS } from "@kinetra/ui";
import type { MouseEvent, PointerEvent, ReactElement } from "react";
import { useEffect, useState } from "react";
import {
  FILTERABLE_BADGES,
  PART_CATEGORIES,
  PART_CATEGORY_LABELS,
  formatLibraryNumber,
  type PartCategory,
  type PartLibraryEntry,
  type PartValueRow,
} from "../../library/catalog.ts";
import { PartThumbnailSvg } from "../../library/PartPreviewSvg.tsx";
import type { SavedAssembly } from "../../library/saved-assemblies.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand } from "../grab/contract.ts";
import {
  SC11_XR_PALETTE_METRICS,
  XR_PALETTE_UI_PROVENANCE,
  type XRPaletteState,
} from "./contract.ts";
import type { XRLibraryPaletteController } from "./controller.ts";
import "./palette.css";

/**
 * Self-contained React WebXR Spatial Library Palette (`XR-03a`, Issue #214).
 *
 * Aligns strictly with approved screen brief `design/briefs/sc-11.md`:
 * - S1 (expanded wrist/spatial palette): segmented source tabs (`기본 부품` | `내 것`),
 *   collapse button (`접기`), category filter chips, 2-column spatial part grid, expanded
 *   spec/source detail card, V5 `ValueBadge` provenance popover, and optional shell action row
 *   (`되돌리기`, `⋯`, `마이크`, single `primary` `실행하기`).
 * - S2 (collapsed wrist strip): `펼치기`, `마이크`, `실행하기` (3 controls).
 * - S3 (grab-to-place): pointing/focusing reveals full spec + unit + V5 `ValueBadge`; clicking
 *   the badge opens provenance details; grabbing/releasing places the part via atomic `origin: "xr"`
 *   `Publish`. Text explicitly describes `"1. 가리킴 → 2. 잡기 → 3. 놓으면 추가됨"`.
 * - S4 (empty / loading / error states): `"내 것"` empty state with guidance
 *   (`"데스크톱에서 가져오거나 저장합니다"`), skeleton loading tiles, and structured error card
 *   with reason, code, and `다시 시도`.
 * - §0 #3: At most ONE `primary` button (`실행하기`), never inside the grid, detail card, or
 *   provenance popover.
 * - §2.1: Minimum 48x48 px hit targets, >= 8 px gap, 360 px panel width, opaque `bg.panel`.
 * - §6: `data-head-locked="false"` (NEVER head-locked).
 */

const BADGE_HONESTY_NOTES: Readonly<Record<Badge, string>> = Object.freeze({
  cite: "출처와 위치가 기록된 인용 값입니다.",
  default: "사용자가 정하지 않아 시스템이 넣은 기본값입니다. 이 설계에 맞는지 확인된 적이 없습니다.",
  declared: "사용자가 직접 선언한 값입니다. 판정은 이 선언만큼만 맞습니다.",
  estimate: "근사 추정 값입니다. 적용하거나 수정하면 사용자 선언으로 바뀝니다.",
  sim: "엔진 계산으로 얻은 값입니다.",
});

export interface XRLibraryPaletteProps {
  readonly controller: XRLibraryPaletteController;
  /** Optional provider returning current pointer stage pose for drag-off-tile placement. */
  readonly getPointerStagePoseYUp?: (hand: XRGrabHand) => XRPoseTransform | null;
  /** Optional provider returning current viewer stage pose for spatial recentering / hand swap. */
  readonly getViewerPoseYUp?: () => XRPoseTransform | null;
  /** Optional wrist shell callbacks (SC-11 S1/S2/S5 integration with XR-02d, XR-04a, XR-05). */
  readonly onUndo?: () => void;
  readonly undoDisabled?: boolean;
  readonly onMicPress?: () => void;
  readonly onMicRelease?: () => void;
  readonly micActive?: boolean;
  readonly onRun?: () => void;
  readonly runDisabled?: boolean;
  readonly runLabel?: string;
  /** Show the SC-11 shell footer (`되돌리기`, `⋯`, `마이크`, `실행하기`). Default `false` for pure palette embed, `true` for full SC-11 wrist shell. */
  readonly showShellActions?: boolean;
  /** Show V5 value-badge filter chips inside the filter strip (default `true`). */
  readonly showBadgeFilters?: boolean;
  readonly className?: string;
}

export function XRLibraryPalette({
  controller,
  getPointerStagePoseYUp,
  getViewerPoseYUp,
  onUndo,
  undoDisabled = false,
  onMicPress,
  onMicRelease,
  micActive = false,
  onRun,
  runDisabled = false,
  runLabel = "실행하기",
  showShellActions = false,
  showBadgeFilters = true,
  className,
}: XRLibraryPaletteProps): ReactElement {
  const [state, setState] = useState<XRPaletteState>(() => controller.currentState);
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => {
    setState(controller.currentState);
    return controller.subscribe(setState);
  }, [controller]);

  const activeHand: XRGrabHand = state.wristHand === "left" ? "right" : "left";
  const activeGrab = state.activeGrabByHand.right ?? state.activeGrabByHand.left;

  const focusedPart: PartLibraryEntry | null =
    state.activeTab === "builtin" && state.focusedItemId
      ? (state.visibleParts.find((p) => p.id === state.focusedItemId) ?? null)
      : null;

  const focusedSaved: SavedAssembly | null =
    state.activeTab === "saved" && state.focusedItemId
      ? (state.savedAssemblies.find((a) => a.id === state.focusedItemId) ?? null)
      : null;

  const handleOpenBadgeProvenance = (
    event: MouseEvent<HTMLButtonElement>,
    entry: PartLibraryEntry,
    row: PartValueRow,
  ): void => {
    event.stopPropagation();
    controller.inspectValueRow(entry, row);
  };

  const handleTilePointerDown = (
    event: PointerEvent<HTMLDivElement>,
    itemKind: "part" | "saved-assembly",
    itemId: string,
  ): void => {
    // Do not start a grab when clicking an inner ValueBadge or action button.
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, select, input")) {
      return;
    }
    controller.setFocusedItem(itemId);
    const pointerPose = getPointerStagePoseYUp?.(activeHand);
    if (!pointerPose) return;

    if (itemKind === "part") {
      controller.beginGrabPart({
        hand: activeHand,
        inputKind: event.pointerType === "touch" ? "hand-pinch" : "controller-grip",
        partId: itemId,
        pointerStagePoseYUp: pointerPose,
      });
    } else {
      controller.beginGrabSavedAssembly({
        hand: activeHand,
        inputKind: event.pointerType === "touch" ? "hand-pinch" : "controller-grip",
        savedAssemblyId: itemId,
        pointerStagePoseYUp: pointerPose,
      });
    }
  };

  const handleTilePointerUp = (
    event: PointerEvent<HTMLDivElement>,
    itemKind: "part" | "saved-assembly",
    itemId: string,
  ): void => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, select, input")) {
      return;
    }
    const existingGrab = state.activeGrabByHand[activeHand];
    if (existingGrab) {
      controller.releaseGrab(activeHand);
      return;
    }
    controller.setFocusedItem(itemId);
    if (itemKind === "part" || itemKind === "saved-assembly") {
      // Hover/tap focuses and expands spec card (SC-11 S3); explicit button or 3D drag commits.
    }
  };

  // SC-11 S2: Collapsed wrist strip (`펼치기`, `마이크`, `실행하기`)
  if (!state.expanded) {
    return (
      <section
        className={
          className
            ? `kin-xr-palette kin-xr-palette--collapsed ${className}`
            : "kin-xr-palette kin-xr-palette--collapsed"
        }
        aria-label="XR 손목 라이브러리 팔레트 (접힘)"
        data-testid="xr-library-palette"
        data-palette-expanded="false"
        data-palette-visible={state.visible ? "true" : "false"}
        data-anchor-mode={state.anchorMode}
        data-wrist-hand={state.wristHand}
        data-head-locked="false"
        data-ui-library={XR_PALETTE_UI_PROVENANCE.libraryName}
        data-ui-license={XR_PALETTE_UI_PROVENANCE.license}
        data-min-hit-px={SC11_XR_PALETTE_METRICS.minHitTargetPx}
      >
        <button
          type="button"
          className="kin-xr-palette__btn"
          data-testid="xr-palette-expand-btn"
          onClick={() => controller.setExpanded(true)}
        >
          펼치기
        </button>

        {showShellActions ? (
          <>
            <button
              type="button"
              className="kin-xr-palette__btn"
              data-testid="xr-palette-mic-btn"
              aria-pressed={micActive}
              onPointerDown={onMicPress}
              onPointerUp={onMicRelease}
            >
              마이크
            </button>
            <button
              type="button"
              className="kin-xr-palette__btn kin-xr-palette__btn--primary"
              data-testid="xr-palette-run-btn"
              data-primary-button="true"
              disabled={runDisabled}
              onClick={onRun}
            >
              {runLabel}
            </button>
          </>
        ) : null}
      </section>
    );
  }

  return (
    <section
      className={className ? `kin-xr-palette ${className}` : "kin-xr-palette"}
      aria-label="XR 라이브러리 팔레트"
      data-testid="xr-library-palette"
      data-palette-expanded="true"
      data-palette-visible={state.visible ? "true" : "false"}
      data-active-tab={state.activeTab}
      data-anchor-mode={state.anchorMode}
      data-wrist-hand={state.wristHand}
      data-head-locked="false"
      data-load-state={state.loadState}
      data-ui-library={XR_PALETTE_UI_PROVENANCE.libraryName}
      data-ui-license={XR_PALETTE_UI_PROVENANCE.license}
      data-min-hit-px={SC11_XR_PALETTE_METRICS.minHitTargetPx}
    >
      {/* Header: Segmented source control (`기본 부품` | `내 것`) + Collapse (`접기`) */}
      <div className="kin-xr-palette__header">
        <div
          className="kin-xr-palette__segmented"
          role="tablist"
          aria-label="부품 라이브러리 출처"
          data-testid="xr-palette-tabs"
        >
          <button
            type="button"
            role="tab"
            className="kin-xr-palette__seg-btn"
            data-testid="xr-palette-tab-builtin"
            aria-selected={state.activeTab === "builtin"}
            onClick={() => controller.setTab("builtin")}
          >
            기본 부품
          </button>
          <button
            type="button"
            role="tab"
            className="kin-xr-palette__seg-btn"
            data-testid="xr-palette-tab-saved"
            aria-selected={state.activeTab === "saved"}
            onClick={() => controller.setTab("saved")}
          >
            내 것
          </button>
        </div>

        <button
          type="button"
          className="kin-xr-palette__btn kin-xr-palette__btn--ghost"
          data-testid="xr-palette-collapse-btn"
          aria-label="팔레트 접기"
          onClick={() => controller.setExpanded(false)}
        >
          접기
        </button>
      </div>

      {/* Category & V5 badge filters (built-in tab) */}
      {state.activeTab === "builtin" && state.loadState === "ready" ? (
        <div className="kin-xr-palette__filters" data-testid="xr-palette-filters">
          <div
            className="kin-xr-palette__chip-row"
            role="group"
            aria-label="부품 종류 필터"
            data-testid="xr-palette-category-filter"
          >
            <button
              type="button"
              className="kin-xr-palette__chip"
              data-testid="xr-palette-cat-all"
              aria-pressed={state.selectedCategory === null}
              onClick={() => controller.setCategory(null)}
            >
              전체
            </button>
            {PART_CATEGORIES.map((category: PartCategory) => (
              <button
                key={category}
                type="button"
                className="kin-xr-palette__chip"
                data-testid={`xr-palette-cat-${category}`}
                aria-pressed={state.selectedCategory === category}
                onClick={() => controller.toggleCategory(category)}
              >
                {PART_CATEGORY_LABELS[category]}
              </button>
            ))}
          </div>

          {showBadgeFilters ? (
            <div
              className="kin-xr-palette__chip-row"
              role="group"
              aria-label="값 배지 필터"
              data-testid="xr-palette-badge-filter"
            >
              {FILTERABLE_BADGES.map((badge) => (
                <button
                  key={badge}
                  type="button"
                  className="kin-xr-palette__chip"
                  data-testid={`xr-palette-badge-filter-${badge}`}
                  aria-pressed={state.selectedBadges.includes(badge)}
                  onClick={() => controller.toggleBadge(badge)}
                >
                  {VALUE_BADGE_LABELS[badge]}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Active grab ghost status banner (SC-11 S3) */}
      {activeGrab ? (
        <div
          className="kin-xr-palette__ghost-banner"
          role="status"
          data-testid="xr-palette-active-grab"
          data-inside-return-zone={activeGrab.insidePaletteReturnZone ? "true" : "false"}
          data-snap-status={activeGrab.snapPreview?.status ?? "idle"}
        >
          <span>
            {activeGrab.insidePaletteReturnZone
              ? "팔레트 위에서 놓으면 배치가 취소됩니다"
              : activeGrab.snapPreview?.status === "snapped"
                ? `${activeGrab.partEntry?.displayName ?? "부품"} · 스냅 정렬됨 (놓으면 결합)`
                : `${activeGrab.partEntry?.displayName ?? activeGrab.savedAssembly?.file.name ?? "항목"} 잡는 중 · 놓으면 추가됨`}
          </span>
          <button
            type="button"
            className="kin-xr-palette__btn"
            data-testid="xr-palette-cancel-grab-btn"
            onClick={() => controller.cancelGrab(activeGrab.hand, "user_cancel")}
          >
            취소
          </button>
        </div>
      ) : null}

      {/* SC-11 S4: Loading state */}
      {state.loadState === "loading" ? (
        <div
          className="kin-xr-palette__grid"
          aria-busy="true"
          aria-label="부품 목록 불러오는 중"
          data-testid="xr-palette-loading"
        >
          <div className="kin-xr-palette__skeleton" />
          <div className="kin-xr-palette__skeleton" />
          <div className="kin-xr-palette__skeleton" />
          <div className="kin-xr-palette__skeleton" />
        </div>
      ) : null}

      {/* SC-11 S4: Error state */}
      {state.loadState === "error" ? (
        <div
          className="kin-xr-palette__state-box kin-xr-palette__state-box--error"
          role="alert"
          data-testid="xr-palette-error"
        >
          <strong>{state.loadError?.message ?? "부품 목록을 불러오지 못했습니다"}</strong>
          <p className="kin-xr-palette__provenance-line">
            {state.loadError?.reason ?? "라이브러리 데이터를 읽는 중 오류가 발생했습니다."}
          </p>
          <p className="kin-xr-palette__provenance-line" data-testid="xr-palette-error-code">
            오류 코드: {state.loadError?.code ?? "XR_PALETTE_LOAD_ERR"}
          </p>
          <button
            type="button"
            className="kin-xr-palette__btn"
            data-testid="xr-palette-retry-btn"
            onClick={() => controller.retryLoad()}
          >
            다시 시도
          </button>
        </div>
      ) : null}

      {/* Built-in spatial part grid */}
      {state.loadState === "ready" && state.activeTab === "builtin" ? (
        state.visibleParts.length === 0 ? (
          <div className="kin-xr-palette__state-box" data-testid="xr-palette-empty-filtered">
            <strong>조건에 맞는 부품이 없습니다</strong>
            <button
              type="button"
              className="kin-xr-palette__btn"
              data-testid="xr-palette-clear-filters-btn"
              onClick={() => controller.clearFilters()}
            >
              필터 초기화
            </button>
          </div>
        ) : (
          <div
            className="kin-xr-palette__grid"
            role="grid"
            aria-label="공간 부품 목록"
            data-testid="xr-palette-grid"
          >
            {state.visibleParts.map((entry) => {
              const isFocused = state.focusedItemId === entry.id;
              const isGrabbed =
                activeGrab?.itemKind === "part" && activeGrab.partEntry?.id === entry.id;
              const headline = entry.headlineValue;
              const slot = state.gridSlots.find((s) => s.id === entry.id);

              return (
                <div
                  key={entry.id}
                  role="gridcell"
                  tabIndex={0}
                  className={[
                    "kin-xr-palette__tile",
                    isFocused ? "kin-xr-palette__tile--focused" : "",
                    isGrabbed ? "kin-xr-palette__tile--grabbed" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  data-testid={`xr-palette-part-${entry.id}`}
                  data-part-id={entry.id}
                  data-part-category={entry.category}
                  data-grid-row={slot?.row}
                  data-grid-col={slot?.column}
                  aria-selected={isFocused}
                  onPointerDown={(e) => handleTilePointerDown(e, "part", entry.id)}
                  onPointerUp={(e) => handleTilePointerUp(e, "part", entry.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      controller.setFocusedItem(entry.id);
                    }
                  }}
                >
                  <div className="kin-xr-palette__tile-top">
                    <span className="kin-xr-palette__thumb">
                      <PartThumbnailSvg partDef={entry.partDef} category={entry.category} />
                    </span>
                    <div>
                      <div className="kin-xr-palette__tile-name">{entry.displayName}</div>
                      <div className="kin-xr-palette__tile-cat">{entry.categoryLabel}</div>
                    </div>
                  </div>

                  <div className="kin-xr-palette__tile-metric">
                    {headline ? (
                      <>
                        <span>
                          <span className="kin-xr-palette__value-mono">
                            {headline.formattedValue}
                          </span>
                          <span className="kin-xr-palette__unit">{headline.displayUnit}</span>
                        </span>
                        <ValueBadge
                          kind={headline.badge}
                          data-testid={`xr-palette-badge-${entry.id}`}
                          aria-label={`${VALUE_BADGE_LABELS[headline.badge]}. ${entry.displayName} ${headline.label} 근거 열기`}
                          onClick={(e) => handleOpenBadgeProvenance(e, entry, headline)}
                        />
                      </>
                    ) : (
                      <span className="kin-xr-palette__tile-cat">정의 없음</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : null}

      {/* Saved assemblies ("내 것", L-01b) grid or SC-11 S4 empty state */}
      {state.loadState === "ready" && state.activeTab === "saved" ? (
        state.savedAssemblies.length === 0 ? (
          <div className="kin-xr-palette__state-box" data-testid="xr-palette-saved-empty">
            <strong>저장된 내 조립체가 없습니다</strong>
            <p className="kin-xr-palette__provenance-line">
              데스크톱에서 가져오거나 저장합니다
            </p>
          </div>
        ) : (
          <div
            className="kin-xr-palette__grid"
            role="grid"
            aria-label="내 조립체 목록"
            data-testid="xr-palette-saved-grid"
          >
            {state.savedAssemblies.map((assembly) => {
              const isFocused = state.focusedItemId === assembly.id;
              const isGrabbed =
                activeGrab?.itemKind === "saved-assembly" &&
                activeGrab.savedAssembly?.id === assembly.id;

              return (
                <div
                  key={assembly.id}
                  role="gridcell"
                  tabIndex={0}
                  className={[
                    "kin-xr-palette__tile",
                    isFocused ? "kin-xr-palette__tile--focused" : "",
                    isGrabbed ? "kin-xr-palette__tile--grabbed" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  data-testid={`xr-palette-saved-${assembly.id}`}
                  aria-selected={isFocused}
                  onPointerDown={(e) => handleTilePointerDown(e, "saved-assembly", assembly.id)}
                  onPointerUp={(e) => handleTilePointerUp(e, "saved-assembly", assembly.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      controller.setFocusedItem(assembly.id);
                    }
                  }}
                >
                  <div>
                    <div className="kin-xr-palette__tile-name">{assembly.file.name}</div>
                    <div className="kin-xr-palette__tile-cat">
                      부품 {assembly.summary.instanceCount} · 관절 {assembly.summary.jointCount}
                    </div>
                  </div>

                  <div className="kin-xr-palette__tile-metric">
                    <span>
                      <span className="kin-xr-palette__value-mono">
                        {formatLibraryNumber(assembly.summary.totalMassKg)}
                      </span>
                      <span className="kin-xr-palette__unit">kg</span>
                    </span>
                    <ValueBadge
                      kind={assembly.file.provenance.badge}
                      data-testid={`xr-palette-saved-badge-${assembly.id}`}
                      aria-label={`${VALUE_BADGE_LABELS[assembly.file.provenance.badge]}. ${assembly.file.name} 출처 열기`}
                      onClick={(e) => {
                        e.stopPropagation();
                        controller.inspectSavedAssemblyProvenance(assembly);
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : null}

      {/* SC-11 S3: Expanded focused part spec + V5 badges + grab-to-place instructions */}
      {focusedPart ? (
        <div
          className="kin-xr-palette__detail"
          data-testid="xr-palette-part-detail"
          data-focused-part-id={focusedPart.id}
        >
          <div className="kin-xr-palette__detail-head">
            <h3 className="kin-xr-palette__detail-title">{focusedPart.displayName}</h3>
            <button
              type="button"
              className="kin-xr-palette__btn kin-xr-palette__btn--ghost"
              data-testid="xr-palette-close-detail-btn"
              onClick={() => controller.setFocusedItem(null)}
            >
              닫기
            </button>
          </div>

          <div className="kin-xr-palette__spec-list">
            {focusedPart.headlineValue ? (
              <div className="kin-xr-palette__spec-row">
                <span className="kin-xr-palette__spec-label">
                  {focusedPart.headlineValue.label}
                </span>
                <span className="kin-xr-palette__spec-val">
                  <span>
                    <span className="kin-xr-palette__value-mono">
                      {focusedPart.headlineValue.formattedValue}
                    </span>
                    <span className="kin-xr-palette__unit">
                      {focusedPart.headlineValue.displayUnit}
                    </span>
                  </span>
                  <ValueBadge
                    kind={focusedPart.headlineValue.badge}
                    data-testid="xr-palette-detail-headline-badge"
                    aria-label={`${VALUE_BADGE_LABELS[focusedPart.headlineValue.badge]}. 근거 열기`}
                    onClick={(e) =>
                      handleOpenBadgeProvenance(e, focusedPart, focusedPart.headlineValue!)
                    }
                  />
                </span>
              </div>
            ) : null}

            {focusedPart.detailValues.slice(0, 3).map((row) => (
              <div key={row.id} className="kin-xr-palette__spec-row">
                <span className="kin-xr-palette__spec-label">{row.label}</span>
                <span className="kin-xr-palette__spec-val">
                  <span>
                    <span className="kin-xr-palette__value-mono">{row.formattedValue}</span>
                    <span className="kin-xr-palette__unit">{row.displayUnit}</span>
                  </span>
                  <ValueBadge
                    kind={row.badge}
                    data-testid={`xr-palette-detail-badge-${row.id}`}
                    aria-label={`${VALUE_BADGE_LABELS[row.badge]}. ${row.label} 근거 열기`}
                    onClick={(e) => handleOpenBadgeProvenance(e, focusedPart, row)}
                  />
                </span>
              </div>
            ))}
          </div>

          {focusedPart.usesMaterial && controller.materialCatalog.length > 0 ? (
            <label className="kin-xr-palette__spec-label">
              배치 재질
              <select
                className="kin-xr-palette__select"
                data-testid="xr-palette-material-select"
                value={controller.resolveMaterialForEntry(focusedPart)?.id ?? ""}
                onChange={(e) => controller.setPartMaterial(focusedPart.id, e.target.value)}
              >
                {controller.materialCatalog.map((mat) => (
                  <option key={mat.id} value={mat.id}>
                    {mat.shortName} ({formatLibraryNumber(mat.densityKgM3)} kg/m³)
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <p className="kin-xr-palette__steps" data-testid="xr-palette-grab-steps">
            1. 가리킴 → 2. 잡기 → 3. 놓으면 추가됨 · 라이선스 {focusedPart.assetProvenance.license}
          </p>

          <div className="kin-xr-palette__detail-actions">
            <button
              type="button"
              className="kin-xr-palette__btn"
              data-testid="xr-palette-quick-place-btn"
              onClick={() => controller.quickPlacePart(focusedPart.id)}
            >
              집어 꺼내기
            </button>
          </div>
        </div>
      ) : null}

      {/* Focused saved assembly detail */}
      {focusedSaved ? (
        <div
          className="kin-xr-palette__detail"
          data-testid="xr-palette-saved-detail"
          data-focused-saved-id={focusedSaved.id}
        >
          <div className="kin-xr-palette__detail-head">
            <h3 className="kin-xr-palette__detail-title">{focusedSaved.file.name}</h3>
            <button
              type="button"
              className="kin-xr-palette__btn kin-xr-palette__btn--ghost"
              data-testid="xr-palette-close-detail-btn"
              onClick={() => controller.setFocusedItem(null)}
            >
              닫기
            </button>
          </div>
          <p className="kin-xr-palette__steps">
            1. 가리킴 → 2. 잡기 → 3. 놓으면 내부 관절 {focusedSaved.summary.jointCount}개와 함께 추가됨
          </p>
          <div className="kin-xr-palette__detail-actions">
            <button
              type="button"
              className="kin-xr-palette__btn"
              data-testid="xr-palette-quick-place-saved-btn"
              onClick={() => controller.quickPlaceSavedAssembly(focusedSaved.id)}
            >
              집어 꺼내기
            </button>
          </div>
        </div>
      ) : null}

      {/* V5 Provenance Inspection Popover (SC-11 S3) */}
      {state.activeProvenance ? (
        <div
          className="kin-xr-palette__provenance-popover"
          role="dialog"
          aria-label="값 출처 및 근거"
          data-testid="xr-palette-provenance-popover"
          data-badge-kind={state.activeProvenance.badge}
        >
          <div className="kin-xr-palette__detail-head">
            <h4 className="kin-xr-palette__provenance-title">
              {state.activeProvenance.partName} · {state.activeProvenance.label}
            </h4>
            <button
              type="button"
              className="kin-xr-palette__btn kin-xr-palette__btn--ghost"
              data-testid="xr-palette-close-provenance-btn"
              onClick={() => controller.closeProvenance()}
            >
              닫기
            </button>
          </div>
          <p className="kin-xr-palette__provenance-line">
            <span className="kin-xr-palette__value-mono">
              {state.activeProvenance.formattedValue}
            </span>{" "}
            {state.activeProvenance.displayUnit} ·{" "}
            {VALUE_BADGE_LABELS[state.activeProvenance.badge]}
          </p>
          <p className="kin-xr-palette__provenance-line">
            {BADGE_HONESTY_NOTES[state.activeProvenance.badge]}
          </p>
          <p className="kin-xr-palette__provenance-line" data-testid="xr-palette-provenance-ref">
            출처: {state.activeProvenance.source.ref}
            {state.activeProvenance.source.locator
              ? ` (${state.activeProvenance.source.locator})`
              : ""}
          </p>
          <p
            className="kin-xr-palette__provenance-line"
            data-testid="xr-palette-provenance-license"
          >
            에셋 라이선스: {state.activeProvenance.assetProvenance.license} ·{" "}
            {state.activeProvenance.assetProvenance.attribution}
          </p>
        </div>
      ) : null}

      {/* Optional SC-11 S1/S5 shell footer (`되돌리기`, `⋯`, `마이크`, single primary `실행하기`) */}
      {showShellActions ? (
        <div className="kin-xr-palette__footer" data-testid="xr-palette-shell-footer">
          <div className="kin-xr-palette__toolbar">
            <button
              type="button"
              className="kin-xr-palette__btn"
              data-testid="xr-palette-undo-btn"
              disabled={undoDisabled}
              onClick={onUndo}
            >
              되돌리기
            </button>
            <button
              type="button"
              className="kin-xr-palette__btn"
              data-testid="xr-palette-more-btn"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              ⋯
            </button>
            <button
              type="button"
              className="kin-xr-palette__btn"
              data-testid="xr-palette-mic-btn"
              aria-pressed={micActive}
              onPointerDown={onMicPress}
              onPointerUp={onMicRelease}
            >
              마이크
            </button>
          </div>

          {moreOpen ? (
            <div className="kin-xr-palette__more-menu" data-testid="xr-palette-more-menu">
              <button
                type="button"
                className="kin-xr-palette__btn"
                data-testid="xr-palette-swap-hand-btn"
                onClick={() => controller.swapHand(getViewerPoseYUp?.() ?? null)}
              >
                손 바꾸기 ({state.wristHand === "left" ? "왼손 → 오른손" : "오른손 → 왼손"})
              </button>
              <button
                type="button"
                className="kin-xr-palette__btn"
                data-testid="xr-palette-toggle-anchor-btn"
                onClick={() =>
                  controller.setAnchorMode(
                    state.anchorMode === "wrist" ? "spatial" : "wrist",
                    getViewerPoseYUp?.() ?? null,
                  )
                }
              >
                {state.anchorMode === "wrist" ? "공간 패널로 띄우기" : "손목에 붙이기"}
              </button>
            </div>
          ) : null}

          <button
            type="button"
            className="kin-xr-palette__btn kin-xr-palette__btn--primary"
            data-testid="xr-palette-run-btn"
            data-primary-button="true"
            disabled={runDisabled}
            onClick={onRun}
          >
            {runLabel}
          </button>
        </div>
      ) : null}

      {state.lastOutcome && state.lastOutcome.message ? (
        <p
          className="kin-xr-palette__status"
          data-testid="xr-palette-status"
          data-outcome-status={state.lastOutcome.status}
        >
          {state.lastOutcome.message}
        </p>
      ) : null}
    </section>
  );
}
