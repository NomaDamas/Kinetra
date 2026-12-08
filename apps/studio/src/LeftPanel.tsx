import type { Dispatch, KeyboardEvent, MouseEvent, ReactElement } from "react";
import { useEffect, useRef } from "react";
import { ValueBadge } from "@kinetra/ui";
import {
  LIBRARY_TABS,
  SHELL_CATALOG_PARTS,
  type LibraryTab,
  type ShellAction,
  type ShellState,
} from "./state.ts";
import { ChevronLeftIcon, LibraryRailIcon, SearchIcon } from "./icons.tsx";

interface LeftPanelProps {
  readonly state: ShellState;
  readonly dispatch: Dispatch<ShellAction>;
}

const LIBRARY_TAB_LABELS: Readonly<Record<LibraryTab, string>> = {
  catalog: "기본 부품",
  mine: "내 것",
};

export function LeftPanel({ state, dispatch }: LeftPanelProps): ReactElement {
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (state.librarySearchOpen) {
      searchInputRef.current?.focus();
    }
  }, [state.librarySearchOpen]);

  if (!state.leftPanelOpen) {
    return (
      <aside aria-label="라이브러리" className="studio-rail studio-rail--left">
        <button
          type="button"
          data-ctl="라이브러리 펼치기"
          aria-label="라이브러리 펼치기"
          aria-expanded="false"
          className="studio-icon-btn studio-rail-btn"
          onClick={() => dispatch({ type: "toggle_left_panel" })}
        >
          <LibraryRailIcon />
        </button>
        <span role="tooltip" className="studio-rail-tooltip">
          라이브러리 펼치기
        </span>
      </aside>
    );
  }

  const query = state.librarySearchQuery.trim();
  const visibleParts = query
    ? SHELL_CATALOG_PARTS.filter(
        (p) =>
          p.name.includes(query) ||
          (p.summary && p.summary.includes(query)) ||
          (p.citedSpec && p.citedSpec.label.includes(query)),
      )
    : SHELL_CATALOG_PARTS;

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const idx = LIBRARY_TABS.indexOf(state.libraryTab);
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const next = LIBRARY_TABS[(idx + 1) % LIBRARY_TABS.length]!;
      dispatch({ type: "set_library_tab", tab: next });
    }
  };

  const handleListKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "/") {
      e.preventDefault();
      dispatch({ type: "set_library_search_open", open: true });
      return;
    }
    if (visibleParts.length === 0) return;
    const currentIdx = visibleParts.findIndex((p) => p.id === state.selectedPartId);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = visibleParts[(currentIdx + 1) % visibleParts.length]!;
      dispatch({ type: "select_part", partId: next.id });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const next = visibleParts[(currentIdx - 1 + visibleParts.length) % visibleParts.length]!;
      dispatch({ type: "select_part", partId: next.id });
    } else if (e.key === "Escape" && state.selectedPartId !== null) {
      e.preventDefault();
      dispatch({ type: "select_part", partId: null });
    }
  };

  return (
    <aside aria-label="라이브러리" className="studio-left-panel">
      <div className="studio-panel-header">
        <span className="studio-panel-title">라이브러리</span>
        <button
          type="button"
          data-ctl="라이브러리 접기"
          aria-label="라이브러리 접기"
          aria-expanded="true"
          className="studio-icon-btn"
          onClick={() => dispatch({ type: "toggle_left_panel" })}
        >
          <ChevronLeftIcon />
        </button>
      </div>

      <div
        role="tablist"
        aria-label="라이브러리 탭"
        data-ctl="라이브러리 탭"
        className="studio-library-tabs"
        onKeyDown={handleTabKeyDown}
      >
        {LIBRARY_TABS.map((tab) => {
          const selected = state.libraryTab === tab;
          return (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className="studio-tab"
              onClick={() => dispatch({ type: "set_library_tab", tab })}
            >
              {LIBRARY_TAB_LABELS[tab]}
            </button>
          );
        })}
      </div>

      {state.librarySearchOpen && (
        <div data-transient="1" className="studio-library-search-wrap">
          <div className="studio-library-search-box">
            <SearchIcon />
            <input
              ref={searchInputRef}
              data-ctl="부품 검색"
              aria-label="부품 검색"
              placeholder="부품 검색"
              value={state.librarySearchQuery}
              className="studio-library-search-input"
              onChange={(e) => dispatch({ type: "set_library_search_query", query: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  dispatch({ type: "set_library_search_open", open: false });
                }
              }}
            />
            <kbd className="studio-kbd">Esc</kbd>
          </div>
        </div>
      )}

      {state.libraryTab === "catalog" ? (
        <div
          role="listbox"
          aria-label="기본 부품 목록"
          tabIndex={0}
          data-ctl="부품 목록"
          className="studio-part-list"
          onKeyDown={handleListKeyDown}
        >
          {visibleParts.map((part) => {
            const selected = state.selectedPartId === part.id;
            return (
              <div
                key={part.id}
                role="option"
                aria-selected={selected}
                className="studio-part-option"
                onClick={() =>
                  dispatch({ type: "select_part", partId: selected ? null : part.id })
                }
              >
                <span className="studio-part-name">{part.name}</span>
                {part.citedSpec ? (
                  <span className="studio-part-spec">
                    {part.citedSpec.label}
                    <span className="studio-part-spec__num">
                      {part.citedSpec.value}{" "}
                      <span className="studio-part-spec__unit">{part.citedSpec.unit}</span>
                    </span>
                    <ValueBadge
                      kind="cite"
                      tabIndex={-1}
                      aria-label="값 배지 인용. 누르면 출처를 엽니다"
                      onClick={(e: MouseEvent<HTMLButtonElement>) => {
                        e.stopPropagation();
                        dispatch({ type: "toggle_popover", surface: "evidence" });
                      }}
                    />
                  </span>
                ) : (
                  <span className="studio-part-desc">{part.summary}</span>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <>
          <div data-transient="1" className="studio-mine-actions">
            <button type="button" data-ctl="가져오기" className="studio-secondary-btn">
              가져오기
            </button>
          </div>
          <div
            role="listbox"
            aria-label="내 것 목록"
            tabIndex={0}
            data-ctl="부품 목록"
            className="studio-mine-empty"
          >
            <div className="studio-mine-empty__title">가져온 부품이 없습니다</div>
            <div className="studio-mine-empty__desc">
              glb 파일을 가져오면 여기에 쌓입니다. 가져오기 절차는 SC-05가 정합니다.
            </div>
          </div>
        </>
      )}

      <div className="studio-library-footer">
        <kbd className="studio-kbd">/</kbd>부품 검색
      </div>
    </aside>
  );
}
