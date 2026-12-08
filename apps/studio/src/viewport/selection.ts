import type { Instance, PartDef, Project, WorldPosition } from "@kinetra/schemas";
import type { ScreenBox } from "./picking.ts";

/**
 * Single & multi-selection state for the workbench viewport, plus bridges that deliver
 * the current selection to the Inspector panel and the Agent context (`B-05a`).
 *
 * Per `docs/architecture/client-adapter.md` rule D7, selection and hover are local client
 * state and are never persisted in Project JSON or sent over the document channel.
 */

export type SelectionApplyMode = "replace" | "add" | "toggle" | "subtract";

export interface MarqueeRect extends ScreenBox {
  readonly mode: "crossing" | "contained";
}

export interface SelectionState {
  /** Ordered unique selected instance IDs (stable selection order). */
  readonly selectedIds: readonly string[];
  /** Most recently focused/primary selected instance ID (drives single-item inspector focus). */
  readonly primaryId: string | null;
  /** Currently hovered instance ID under the pointer (not persisted). */
  readonly hoveredId: string | null;
  /** Active screen-space marquee drag rectangle, or null when idle. */
  readonly marquee: MarqueeRect | null;
}

export function createInitialSelectionState(
  selectedIds: readonly string[] = [],
): SelectionState {
  const unique = dedupeIds(selectedIds);
  return {
    selectedIds: unique,
    primaryId: unique.length > 0 ? unique[unique.length - 1]! : null,
    hoveredId: null,
    marquee: null,
  };
}

export type SelectionAction =
  | { readonly type: "select_single"; readonly instanceId: string | null }
  | { readonly type: "toggle_select"; readonly instanceId: string }
  | { readonly type: "set_selection"; readonly instanceIds: readonly string[]; readonly mode?: SelectionApplyMode }
  | { readonly type: "select_all"; readonly instanceIds: readonly string[] }
  | { readonly type: "clear_selection" }
  | { readonly type: "set_hovered"; readonly instanceId: string | null }
  | { readonly type: "start_marquee"; readonly x: number; readonly y: number }
  | { readonly type: "update_marquee"; readonly x: number; readonly y: number }
  | { readonly type: "cancel_marquee" }
  | { readonly type: "reconcile_instances"; readonly validInstanceIds: readonly string[] };

export function selectionReducer(
  state: SelectionState,
  action: SelectionAction,
): SelectionState {
  switch (action.type) {
    case "select_single": {
      if (action.instanceId === null) {
        if (state.selectedIds.length === 0 && state.primaryId === null) return state;
        return { ...state, selectedIds: [], primaryId: null };
      }
      if (
        state.selectedIds.length === 1 &&
        state.selectedIds[0] === action.instanceId &&
        state.primaryId === action.instanceId
      ) {
        return state;
      }
      return {
        ...state,
        selectedIds: [action.instanceId],
        primaryId: action.instanceId,
      };
    }

    case "toggle_select": {
      const exists = state.selectedIds.includes(action.instanceId);
      if (exists) {
        const next = state.selectedIds.filter((id) => id !== action.instanceId);
        const nextPrimary =
          state.primaryId === action.instanceId
            ? (next[next.length - 1] ?? null)
            : state.primaryId;
        return {
          ...state,
          selectedIds: next,
          primaryId: nextPrimary,
        };
      }
      return {
        ...state,
        selectedIds: [...state.selectedIds, action.instanceId],
        primaryId: action.instanceId,
      };
    }

    case "set_selection": {
      const mode: SelectionApplyMode = action.mode ?? "replace";
      const incoming = dedupeIds(action.instanceIds);
      let next: readonly string[];
      if (mode === "replace") {
        next = incoming;
      } else if (mode === "add") {
        next = dedupeIds([...state.selectedIds, ...incoming]);
      } else if (mode === "subtract") {
        const removeSet = new Set(incoming);
        next = state.selectedIds.filter((id) => !removeSet.has(id));
      } else {
        const currentSet = new Set(state.selectedIds);
        const mutable = [...state.selectedIds];
        for (const id of incoming) {
          if (currentSet.has(id)) {
            currentSet.delete(id);
            const idx = mutable.indexOf(id);
            if (idx >= 0) mutable.splice(idx, 1);
          } else {
            currentSet.add(id);
            mutable.push(id);
          }
        }
        next = mutable;
      }
      const nextPrimary =
        next.length === 0
          ? null
          : incoming.length > 0 && next.includes(incoming[incoming.length - 1]!)
            ? incoming[incoming.length - 1]!
            : state.primaryId !== null && next.includes(state.primaryId)
              ? state.primaryId
              : next[next.length - 1]!;
      return {
        ...state,
        selectedIds: next,
        primaryId: nextPrimary,
        marquee: null,
      };
    }

    case "select_all": {
      const unique = dedupeIds(action.instanceIds);
      return {
        ...state,
        selectedIds: unique,
        primaryId:
          state.primaryId !== null && unique.includes(state.primaryId)
            ? state.primaryId
            : (unique[unique.length - 1] ?? null),
      };
    }

    case "clear_selection": {
      if (state.selectedIds.length === 0 && state.primaryId === null && state.marquee === null) {
        return state;
      }
      return {
        ...state,
        selectedIds: [],
        primaryId: null,
        marquee: null,
      };
    }

    case "set_hovered": {
      if (state.hoveredId === action.instanceId) return state;
      return {
        ...state,
        hoveredId: action.instanceId,
      };
    }

    case "start_marquee": {
      return {
        ...state,
        marquee: {
          x0: action.x,
          y0: action.y,
          x1: action.x,
          y1: action.y,
          mode: "crossing",
        },
      };
    }

    case "update_marquee": {
      if (!state.marquee) return state;
      // Right-to-left drag = crossing (intersects); left-to-right drag = contained (CAD convention).
      const mode = action.x >= state.marquee.x0 ? "contained" : "crossing";
      return {
        ...state,
        marquee: {
          ...state.marquee,
          x1: action.x,
          y1: action.y,
          mode,
        },
      };
    }

    case "cancel_marquee": {
      if (state.marquee === null) return state;
      return { ...state, marquee: null };
    }

    case "reconcile_instances": {
      const validSet = new Set(action.validInstanceIds);
      const nextSelected = state.selectedIds.filter((id) => validSet.has(id));
      const nextHovered =
        state.hoveredId !== null && validSet.has(state.hoveredId) ? state.hoveredId : null;
      const nextPrimary =
        state.primaryId !== null && validSet.has(state.primaryId)
          ? state.primaryId
          : (nextSelected[nextSelected.length - 1] ?? null);

      if (
        nextSelected.length === state.selectedIds.length &&
        nextHovered === state.hoveredId &&
        nextPrimary === state.primaryId
      ) {
        return state;
      }
      return {
        ...state,
        selectedIds: nextSelected,
        primaryId: nextPrimary,
        hoveredId: nextHovered,
      };
    }
  }
}

export interface SelectedInstanceDetail {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly materialId: string | null;
  readonly role: PartDef["role"] | null;
  readonly position: WorldPosition;
  readonly parameterCount: number;
  readonly hasMissingDefinition: boolean;
}

/**
 * Payload forwarded from the viewport selection state to the right-side Inspector panel.
 */
export interface InspectorSelectionPayload {
  readonly kind: "empty" | "single" | "multi";
  readonly count: number;
  readonly selectedIds: readonly string[];
  readonly primaryId: string | null;
  readonly primary: SelectedInstanceDetail | null;
  readonly items: readonly SelectedInstanceDetail[];
  /** Human-readable heading for the Inspector panel (Korean UI copy). */
  readonly heading: string;
  /** Compatible partId for StudioShell `select_part` action (null when empty). */
  readonly shellSelectedPartId: string | null;
}

/**
 * Structured selection context forwarded to the Agent bar / LLM request context
 * (`B-05a` DoD: "선택이 인스펙터와 에이전트 문맥으로 전달된다").
 */
export interface AgentSelectionContext {
  readonly selected_instance_ids: readonly string[];
  readonly primary_instance_id: string | null;
  readonly selected_parts: readonly {
    readonly instance_id: string;
    readonly part_id: string;
    readonly part_name: string;
    readonly role: PartDef["role"] | null;
    readonly material_id: string | null;
    readonly position_m: WorldPosition;
  }[];
  /** Concise Korean summary chip/context line shown in or attached to the Agent bar. */
  readonly summary: string;
}

export interface SelectionContextSnapshot {
  readonly selection: SelectionState;
  readonly inspector: InspectorSelectionPayload;
  readonly agent: AgentSelectionContext;
}

function buildSelectedDetails(
  selection: SelectionState,
  project: Project | null | undefined,
): readonly SelectedInstanceDetail[] {
  const instances = project?.design?.instances ?? [];
  const instanceMap = new Map<string, Instance>();
  for (const inst of instances) {
    instanceMap.set(inst.id, inst);
  }
  const partMap = new Map<string, PartDef>();
  for (const part of project?.design?.parts ?? []) {
    partMap.set(part.id, part);
  }

  const details: SelectedInstanceDetail[] = [];
  for (const id of selection.selectedIds) {
    const inst = instanceMap.get(id);
    if (!inst) {
      details.push({
        instanceId: id,
        partId: id,
        partName: id,
        materialId: null,
        role: null,
        position: { x: 0, y: 0, z: 0 },
        parameterCount: 0,
        hasMissingDefinition: true,
      });
      continue;
    }
    const part = partMap.get(inst.part);
    details.push({
      instanceId: inst.id,
      partId: inst.part,
      partName: part?.name ?? inst.part,
      materialId: inst.material ?? null,
      role: part?.role ?? null,
      position: inst.pose.position,
      parameterCount: inst.parameters?.length ?? 0,
      hasMissingDefinition: part === undefined,
    });
  }
  return details;
}

/** Derive the Inspector panel payload from current selection and read-only Project. */
export function buildInspectorSelection(
  selection: SelectionState,
  project: Project | null | undefined,
): InspectorSelectionPayload {
  const items = buildSelectedDetails(selection, project);
  const count = items.length;
  const primary =
    items.find((item) => item.instanceId === selection.primaryId) ?? items[items.length - 1] ?? null;

  if (count === 0 || primary === null) {
    return {
      kind: "empty",
      count: 0,
      selectedIds: [],
      primaryId: null,
      primary: null,
      items: [],
      heading: "선택 없음",
      shellSelectedPartId: null,
    };
  }

  if (count === 1) {
    return {
      kind: "single",
      count: 1,
      selectedIds: [primary.instanceId],
      primaryId: primary.instanceId,
      primary,
      items,
      heading: `${primary.partName} (${primary.instanceId})`,
      shellSelectedPartId: primary.partId,
    };
  }

  return {
    kind: "multi",
    count,
    selectedIds: items.map((item) => item.instanceId),
    primaryId: primary.instanceId,
    primary,
    items,
    heading: `${count}개 선택됨 · 기준 ${primary.partName}`,
    shellSelectedPartId: primary.partId,
  };
}

/** Derive the structured Agent context payload from current selection and read-only Project. */
export function buildAgentSelectionContext(
  selection: SelectionState,
  project: Project | null | undefined,
): AgentSelectionContext {
  const items = buildSelectedDetails(selection, project);
  const selectedIds = items.map((item) => item.instanceId);
  const primaryId =
    selection.primaryId !== null && selectedIds.includes(selection.primaryId)
      ? selection.primaryId
      : (selectedIds[selectedIds.length - 1] ?? null);

  let summary: string;
  if (items.length === 0) {
    summary = "선택된 부품 없음";
  } else if (items.length === 1) {
    const only = items[0]!;
    summary = `선택: ${only.partName} (${only.instanceId})`;
  } else {
    summary = `선택 ${items.length}개: ${items.map((item) => item.instanceId).join(", ")}`;
  }

  return {
    selected_instance_ids: selectedIds,
    primary_instance_id: primaryId,
    selected_parts: items.map((item) => ({
      instance_id: item.instanceId,
      part_id: item.partId,
      part_name: item.partName,
      role: item.role,
      material_id: item.materialId,
      position_m: item.position,
    })),
    summary,
  };
}

/** Build both Inspector and Agent selection payloads atomically for callbacks/subscribers. */
export function buildSelectionContextSnapshot(
  selection: SelectionState,
  project: Project | null | undefined,
): SelectionContextSnapshot {
  return {
    selection,
    inspector: buildInspectorSelection(selection, project),
    agent: buildAgentSelectionContext(selection, project),
  };
}

function dedupeIds(ids: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
