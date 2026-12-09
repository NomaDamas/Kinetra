import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CommandBatch,
  Instance,
  Material,
  PartDef,
  Project,
  Publish,
  Request,
} from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_BAR_EXPLANATION_LABEL,
  AgentBar,
  AgentBarController,
  auditAgentBarText,
  type AgentBarProps,
  type AgentPromptSubmission,
  type AgentRequestOutcome,
} from "../src/agent/index.ts";
import type { AgentProposal, OutOfCatalogFinding } from "../src/proposal/index.ts";
import type { ProposalAcceptPlan } from "../src/proposal-actions/index.ts";
import type { AgentSelectionContext } from "../src/viewport/selection.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");

const TEST_SOURCE = {
  ref: "Kinetra G-07 deterministic unit test fixture",
  locator: "apps/studio/test/agent-bar.test.tsx",
} as const;

function makeMaterial(id: string, densityKgPerM3: number): Material {
  return {
    id,
    name: id,
    density: { badge: "cite", source: TEST_SOURCE, value: densityKgPerM3, unit: "kg/m^3" },
    yield_strength: { badge: "cite", source: TEST_SOURCE, value: 2.76e8, unit: "Pa" },
    elastic_modulus: { badge: "cite", source: TEST_SOURCE, value: 6.89e10, unit: "Pa" },
    friction: { badge: "default", source: { ref: "default friction" }, value: 0.5, unit: "1" },
  };
}

function makeBoxPart(id: string, name: string, sx: number, sy: number, sz: number): PartDef {
  return {
    id,
    name,
    parameters: [
      {
        name: "length",
        unit: "m",
        default: { badge: "default", source: { ref: "part default length" }, value: sx, unit: "m" },
        min: { badge: "default", source: { ref: "part min length" }, value: 0.05, unit: "m" },
        max: { badge: "default", source: { ref: "part max length" }, value: 2.5, unit: "m" },
      },
    ],
    snap_points: [],
    specs: [],
    shape: {
      badge: "cite",
      source: TEST_SOURCE,
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: 0, terms: [{ param: "length", factor: 1 }] },
            size_y: { offset: sy, terms: [] },
            size_z: { offset: sz, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    },
  };
}

function makeInstance(
  id: string,
  part: string,
  material: string,
  pos: { x: number; y: number; z: number },
): Instance {
  return {
    id,
    part,
    material,
    parameters: [],
    pose: {
      badge: "sim",
      source: TEST_SOURCE,
      position: pos,
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
  };
}

function makeProject(instances: Instance[], parts: PartDef[]): Project {
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [makeMaterial("al-6061", 2700)],
      parts,
      instances,
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
  };
}

function makeAddProposal(
  id: string,
  title: string,
  options: { readonly outOfCatalog?: readonly OutOfCatalogFinding[] } = {},
): AgentProposal {
  const chassisPart = makeBoxPart("part-chassis", "차체", 1.2, 0.6, 0.25);
  const wheelPart = makeBoxPart("part-wheel", "바퀴", 0.3, 0.15, 0.3);
  const thrusterPart = makeBoxPart("part-thruster", "냉가스 추력기", 0.2, 0.2, 0.4);

  const chassis = makeInstance("inst-chassis", "part-chassis", "al-6061", { x: 0, y: 0, z: 0.4 });
  const wheelFl = makeInstance("inst-wheel-fl", "part-wheel", "al-6061", { x: 0.5, y: 0.4, z: 0.2 });
  const wheelFr = makeInstance("inst-wheel-fr", "part-wheel", "al-6061", { x: 0.5, y: -0.4, z: 0.2 });

  const baseProject = makeProject([chassis], [chassisPart, wheelPart, thrusterPart]);
  const previewProject = makeProject(
    [chassis, wheelFl, wheelFr],
    [chassisPart, wheelPart, thrusterPart],
  );

  const addFl = {
    type: "add_instance" as const,
    instance: wheelFl,
  };
  const addFr = {
    type: "add_instance" as const,
    instance: wheelFr,
  };
  const command: CommandBatch = {
    type: "batch",
    commands: [addFl, addFr],
  };

  return {
    id,
    title,
    request: `${title} 배치`,
    baseRevision: 4,
    baseProject,
    previewProject,
    command,
    calls: [
      {
        tool: "add_instance",
        summary: "앞 왼쪽 바퀴 추가",
        command: addFl,
        out_of_catalog: options.outOfCatalog,
      },
      {
        tool: "add_instance",
        summary: "앞 오른쪽 바퀴 추가",
        command: addFr,
      },
    ],
    explanation: {
      by: "agent",
      is_verdict: false,
      label: AGENT_BAR_EXPLANATION_LABEL,
      text: `${title}: 앞바퀴 두 개를 차체에 배치하는 변경안입니다.`,
    },
  };
}

function makeDeleteProposal(): AgentProposal {
  const chassisPart = makeBoxPart("part-chassis", "차체", 1.2, 0.6, 0.25);
  const thrusterPart = makeBoxPart("part-thruster", "뒤 왼쪽 추력기", 0.2, 0.2, 0.4);

  const chassis = makeInstance("inst-chassis", "part-chassis", "al-6061", { x: 0, y: 0, z: 0.4 });
  const thruster = makeInstance("inst-thruster-rl", "part-thruster", "al-6061", {
    x: -0.6,
    y: 0.25,
    z: 0.4,
  });

  const baseProject = makeProject([chassis, thruster], [chassisPart, thrusterPart]);
  const previewProject = makeProject([chassis], [chassisPart, thrusterPart]);
  const removeCmd = {
    type: "remove_instance" as const,
    id: "inst-thruster-rl",
  };
  const command: CommandBatch = {
    type: "batch",
    commands: [removeCmd],
  };

  return {
    id: "prop-delete",
    title: "뒤쪽 추력기 정리",
    request: "뒤 왼쪽 추력기를 삭제해 줘",
    baseRevision: 5,
    baseProject,
    previewProject,
    command,
    calls: [
      {
        tool: "remove_instance",
        summary: "뒤 왼쪽 추력기 삭제",
        command: removeCmd,
      },
    ],
    explanation: {
      by: "agent",
      is_verdict: false,
      label: AGENT_BAR_EXPLANATION_LABEL,
      text: "뒤 왼쪽 추력기를 설계에서 제거합니다.",
    },
  };
}

const CHASSIS_SELECTION: AgentSelectionContext = {
  selected_instance_ids: ["inst-chassis"],
  primary_instance_id: "inst-chassis",
  selected_parts: [
    {
      instance_id: "inst-chassis",
      part_id: "part-chassis",
      part_name: "차체",
      role: null,
      material_id: "al-6061",
      position_m: { x: 0, y: 0, z: 0.4 },
    },
  ],
  summary: "선택된 부품: 차체 (inst-chassis)",
};

let container: HTMLDivElement;
let root: Root;

function renderBar(props: AgentBarProps = {}): HTMLDivElement {
  act(() => {
    root.render(<AgentBar {...props} />);
  });
  return container;
}

function click(el: Element | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  act(() => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe("AgentBar SC-03 UI & controller contract (G-07, #154)", () => {
  it("renders S1 idle state with exactly 2 persistent controls (마이크, 입력창) and zero primary buttons", () => {
    const dom = renderBar();

    const controls = [...dom.querySelectorAll("[data-ctl]")].map((el) =>
      el.getAttribute("data-ctl"),
    );
    expect(controls).toEqual(["마이크", "입력창"]);
    expect(dom.querySelectorAll('[data-primary="1"]').length).toBe(0);
    expect(dom.textContent).toContain("대기");
    expect(dom.textContent).toContain("Enter");
    expect(auditAgentBarText(dom.textContent ?? "")).toEqual([]);
  });

  it("shows 보내기 only when typing, displays selection context chip, and forwards selection context on Enter", async () => {
    const submitted: AgentPromptSubmission[] = [];
    const onClearSelection = vi.fn();

    const dom = renderBar({
      selectionContext: CHASSIS_SELECTION,
      onClearSelection,
      onSubmitRequest: async (sub) => {
        submitted.push(sub);
        return { status: "proposed", proposals: [makeAddProposal("p1", "차체와 바퀴")] };
      },
    });

    // Context chip visible before typing; 보내기 hidden until text entered
    expect(dom.querySelector('[data-ctl="문맥 칩"]')?.textContent).toContain("선택: 차체");
    expect(dom.querySelector('[data-ctl="보내기"]')).toBeNull();

    const input = dom.querySelector<HTMLInputElement>('[data-ctl="입력창"]')!;
    setInputValue(input, "이것만 더 가볍게 해 줘");
    expect(dom.querySelector('[data-ctl="보내기"]')).not.toBeNull();

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.text).toBe("이것만 더 가볍게 해 줘");
    expect(submitted[0]?.inputMode).toBe("text");
    expect(submitted[0]?.selectionContext?.selected_instance_ids).toEqual(["inst-chassis"]);
    expect(dom.querySelector('[role="region"][aria-label="변경안 카드 영역"]')).not.toBeNull();

    // Clicking context chip clears selection
    click(dom.querySelector('[data-ctl="문맥 칩"]'));
    expect(onClearSelection).toHaveBeenCalledTimes(1);
    expect(dom.querySelector('[data-ctl="문맥 칩"]')).toBeNull();
  });

  it("focuses the input on '/' shortcut (unless already editing another input) and handles voice dictation confirmation", async () => {
    const onVoiceTrigger = vi.fn();
    const submitted: AgentPromptSubmission[] = [];
    const controller = new AgentBarController({
      onSubmitRequest: (sub) => {
        submitted.push(sub);
        return { status: "proposed", proposals: [makeAddProposal("p-voice", "음성 변경안")] };
      },
    });

    const dom = renderBar({ controller, onVoiceTrigger });
    const input = dom.querySelector<HTMLInputElement>('[data-ctl="입력창"]')!;
    expect(document.activeElement).not.toBe(input);

    // '/' focuses input
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    expect(document.activeElement).toBe(input);

    // Voice flow: start listening -> stop (transcribing) -> confirm transcript -> never auto-sends before user clicks 보내기
    click(dom.querySelector('[data-ctl="마이크"]'));
    expect(onVoiceTrigger).toHaveBeenCalledWith("start");
    expect(dom.textContent).toContain("듣는 중입니다");

    click(dom.querySelector('[data-ctl="마이크"]'));
    expect(onVoiceTrigger).toHaveBeenCalledWith("stop");
    expect(dom.textContent).toContain("받아쓰는 중");

    act(() => {
      controller.dispatch({
        type: "voice_ready_confirm",
        transcript: "바퀴 두 개를 추가해 줘",
      });
    });
    expect(submitted).toHaveLength(0);
    expect(dom.querySelector<HTMLInputElement>('[data-ctl="인식문 입력"]')?.value).toBe(
      "바퀴 두 개를 추가해 줘",
    );

    // User explicitly clicks 보내기 to confirm transcript
    await act(async () => {
      dom.querySelector('[data-ctl="보내기"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.inputMode).toBe("voice");
    expect(submitted[0]?.text).toBe("바퀴 두 개를 추가해 줘");
  });

  it("supports voice 고치기 (moves transcript to text input) and graceful permission_denied / unsupported notices", () => {
    const controller = new AgentBarController();
    const dom = renderBar({ controller });

    act(() => {
      controller.dispatch({ type: "voice_ready_confirm", transcript: "차체 무게를 줄여 줘" });
    });
    click(dom.querySelector('[data-ctl="고치기"]'));
    expect(dom.querySelector<HTMLInputElement>('[data-ctl="입력창"]')?.value).toBe(
      "차체 무게를 줄여 줘",
    );

    act(() => {
      controller.dispatch({ type: "voice_set_unavailable", reason: "permission_denied" });
    });
    expect(dom.querySelector('[data-ctl="마이크"]')?.getAttribute("aria-disabled")).toBe("true");
    expect(dom.textContent).toContain("마이크 권한이 꺼져 있습니다");

    act(() => {
      controller.dispatch({ type: "voice_set_unavailable", reason: "unsupported" });
    });
    expect(dom.textContent).toContain("음성 입력을 지원하지 않습니다");
  });

  it("hands off multiple proposals one card at a time with V1 label, preview/Esc, partial accept, full accept, undo, reject, and out-of-catalog disclosure", () => {
    const oocFinding: OutOfCatalogFinding = {
      id: "ooc-thruster-8kn",
      kind: "thrust",
      instance: "inst-thruster-1",
      definition: "part-thruster",
      definition_hash: "sha256:test",
      field: "rated_thrust",
      label: "카탈로그 밖 · 사용자 선언",
      message: "노즐당 추력 8 kN (카탈로그 최대 8.9 N 초과)",
    };

    const p1 = makeAddProposal("prop-1", "차체와 바퀴");
    const p2 = makeAddProposal("prop-2", "추력기 배치", { outOfCatalog: [oocFinding] });

    const published: Array<{ publish: Publish; plan: ProposalAcceptPlan; proposal: AgentProposal }> = [];
    const rejected: AgentProposal[] = [];
    const undone: Array<{ request: Request; proposal: AgentProposal }> = [];
    const previewEvents: Array<{ id: string; active: boolean }> = [];

    const dom = renderBar({
      initialState: { proposals: [p1, p2] },
      onAcceptProposal: (publish, plan, proposal) => published.push({ publish, plan, proposal }),
      onRejectProposal: (proposal) => rejected.push(proposal),
      onUndoProposal: (request, proposal) => undone.push({ request, proposal }),
      onPreviewChange: (proposal, active) => previewEvents.push({ id: proposal.id, active }),
    });

    // Exactly 1 panel open, zero primary buttons, V1 non-verdict explanation label visible
    expect(dom.querySelectorAll('[role="tabpanel"]').length).toBe(1);
    expect(dom.querySelectorAll('[data-primary="1"]').length).toBe(0);
    expect(dom.querySelector('[data-v1-label="1"]')?.textContent).toBe(AGENT_BAR_EXPLANATION_LABEL);
    expect(dom.textContent).toContain("변경안 2건");
    expect(auditAgentBarText(dom.textContent ?? "")).toEqual([]);

    // Progressive disclosures start collapsed; clicking opens commands list
    expect(dom.querySelector('[data-disclosure="commands"]')).toBeNull();
    click(dom.querySelector('[data-ctl="접힌 머리: 명령"]'));
    expect(dom.querySelector('[data-disclosure="commands"]')?.textContent).toContain(
      "앞 왼쪽 바퀴 추가",
    );

    // Toggle ghost preview on -> Esc turns it off
    click(dom.querySelector('[data-ctl="미리보기"]'));
    expect(dom.textContent).toContain("미리보기 중");
    expect(dom.querySelector('[data-ctl="미리보기 끄기"]')).not.toBeNull();
    expect(previewEvents).toEqual([{ id: "prop-1", active: true }]);

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(dom.querySelector('[data-ctl="미리보기"]')).not.toBeNull();
    expect(previewEvents).toEqual([
      { id: "prop-1", active: true },
      { id: "prop-1", active: false },
    ]);

    // Partial accept: uncheck 1 of 2 items -> apply button says "선택 1개 적용" -> emit atomic batch Publish
    click(dom.querySelector('[data-ctl="부분 수락"]'));
    const checkbox2 = dom.querySelector<HTMLInputElement>('[data-ctl="명령 2"]')!;
    click(checkbox2);
    const applyBtn = dom.querySelector<HTMLButtonElement>('[data-ctl="선택 적용"]')!;
    expect(applyBtn.textContent).toContain("선택 1개 적용");
    expect(applyBtn.disabled).toBe(false);
    click(applyBtn);

    expect(published).toHaveLength(1);
    expect(published[0]?.plan.mode).toBe("partial");
    expect(published[0]?.plan.commands).toHaveLength(1);
    expect(dom.textContent).toContain("수락됨 · 명령 1개 적용");

    // Undo emits single Request(undo) and allows reopening
    click(dom.querySelector('[data-ctl="되돌리기"]'));
    expect(undone).toHaveLength(1);
    expect(undone[0]?.request.action).toBe("undo");
    expect(dom.textContent).toContain("되돌림");
    expect(dom.querySelector('[data-ctl="변경안 다시 열기"]')).not.toBeNull();

    // Switch to tab 2 via ArrowRight key -> shows uncollapsed out-of-catalog disclosure
    const tab1 = dom.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0]!;
    act(() => {
      tab1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(dom.querySelector('[data-ooc-notice="1"]')?.textContent).toContain(
      "카탈로그 밖 · 사용자 선언",
    );
    expect(dom.querySelector('[data-ooc-notice="1"]')?.textContent).toContain("8 kN");

    // Reject tab 2 emits zero mutations
    click(dom.querySelector('[data-ctl="거절"]'));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.id).toBe("prop-2");
    expect(dom.textContent).toContain("거절됨");
  });

  it("opens destructive delete confirmation alertdialog (S12) with initial focus on 취소 before publishing removals", () => {
    const published: Publish[] = [];
    const dom = renderBar({
      initialState: { proposals: [makeDeleteProposal()] },
      onAcceptProposal: (pub) => published.push(pub),
    });

    click(dom.querySelector('[data-ctl="수락"]'));
    expect(published).toHaveLength(0);

    const dialog = dom.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("부품을 삭제할까요?");
    expect(dialog?.textContent).toContain("뒤 왼쪽 추력기");
    expect(document.activeElement).toBe(dialog?.querySelector('[data-ctl="취소"]'));

    // Esc cancels without publishing
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(dom.querySelector('[role="alertdialog"]')).toBeNull();
    expect(published).toHaveLength(0);

    // Confirming 삭제 emits Publish
    click(dom.querySelector('[data-ctl="수락"]'));
    click(dom.querySelector('[role="alertdialog"] [data-ctl="삭제"]'));
    expect(published).toHaveLength(1);
    expect(dom.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("shows validator retry as non-error (S10a) and exhausted retries as failure with copyable code & retry (S10b)", async () => {
    let resolveDeferred!: (outcome: AgentRequestOutcome) => void;
    let notifyRetry!: (detail: { attempt: number; maxAttempts: number; code: string; message: string }) => void;
    let callCount = 0;
    const copied: string[] = [];

    const dom = renderBar({
      onCopyErrorCode: (code) => copied.push(code),
      onSubmitRequest: (_sub, cbs) => {
        callCount += 1;
        notifyRetry = cbs.onValidatorRetry;
        return new Promise<AgentRequestOutcome>((resolve) => {
          resolveDeferred = resolve;
        });
      },
    });

    const input = dom.querySelector<HTMLInputElement>('[data-ctl="입력창"]')!;
    setInputValue(input, "바퀴를 앞쪽에 붙여 줘");
    click(dom.querySelector('[data-ctl="보내기"]'));

    expect(dom.textContent).toContain("생각 중");
    expect(dom.querySelector('[data-ctl="취소"]')).not.toBeNull();

    // Validator retry: NOT role="alert", NOT status-line--danger
    act(() => {
      notifyRetry({
        attempt: 2,
        maxAttempts: 3,
        code: "overlap",
        message: "앞 왼쪽 바퀴와 차체가 겹칩니다",
      });
    });
    expect(dom.textContent).toContain("검증기 재시도 2 / 3회");
    expect(dom.textContent).toContain("오류가 아닙니다");
    expect(dom.querySelector('[role="alert"]')).toBeNull();
    expect(dom.querySelector(".kin-agent-status-line--danger")).toBeNull();

    // Exhaust retries -> terminal failure with role="alert", error code, copy, and retry
    await act(async () => {
      resolveDeferred({
        status: "retries_exhausted",
        errorCode: "AGENT_RETRIES_EXHAUSTED",
        summary: "검증기가 정해진 재시도 횟수를 모두 거부했습니다.",
        lastRefusalReason: "부품 겹침",
        attempts: [
          { attempt: 1, maxAttempts: 3, code: "overlap", message: "부품 겹침" },
          { attempt: 2, maxAttempts: 3, code: "overlap", message: "부품 겹침" },
          { attempt: 3, maxAttempts: 3, code: "overlap", message: "부품 겹침" },
        ],
      });
    });

    expect(dom.querySelector('[role="alert"]')).not.toBeNull();
    expect(dom.querySelector('[data-error-code="AGENT_RETRIES_EXHAUSTED"]')).not.toBeNull();
    expect(dom.textContent).toContain("실패");

    click(dom.querySelector('[data-ctl="복사"]'));
    expect(copied).toEqual(["AGENT_RETRIES_EXHAUSTED"]);
    expect(dom.querySelector('[data-ctl="복사"]')?.textContent).toBe("복사됨");

    click(dom.querySelector('[data-ctl="다시 요청"]'));
    expect(callCount).toBe(2);
    expect(dom.textContent).toContain("생각 중");
  });

  it("handles budget 80% warning, budget exceeded rejection (S11), and offline state gracefully", () => {
    const onSubmitRequest = vi.fn();
    const onReconnect = vi.fn();

    // 80% budget info pill + detail popover (Esc closes)
    const dom = renderBar({
      budget: {
        unit: "토큰",
        used: 160000,
        limit: 200000,
        limitBadge: "default",
        requestCount: 42,
      },
      onSubmitRequest,
      onReconnect,
    });

    const budgetBtn = dom.querySelector('[data-ctl="예산"]');
    expect(budgetBtn?.textContent).toContain("예산 80 % 사용");
    click(budgetBtn);
    expect(dom.querySelector('[role="dialog"][aria-label="LLM 예산 내역"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(dom.querySelector('[role="dialog"][aria-label="LLM 예산 내역"]')).toBeNull();

    // Budget exceeded: blocks request honestly without calling handler
    act(() => {
      root.render(
        <AgentBar
          budget={{
            unit: "토큰",
            used: 200000,
            limit: 200000,
            limitBadge: "default",
            requestCount: 55,
          }}
          onSubmitRequest={onSubmitRequest}
          onReconnect={onReconnect}
        />,
      );
    });
    expect(dom.textContent).toContain("예산 초과로 요청을 거절했습니다");
    const input = dom.querySelector<HTMLInputElement>('[data-ctl="입력창"]')!;
    setInputValue(input, "바퀴 추가");
    click(dom.querySelector('[data-ctl="보내기"]'));
    expect(onSubmitRequest).not.toHaveBeenCalled();

    // Offline state: preserves draft text, shows reconnect button, never calls handler
    act(() => {
      root.render(
        <AgentBar
          engineOnline={false}
          budget={null}
          onSubmitRequest={onSubmitRequest}
          onReconnect={onReconnect}
        />,
      );
    });
    expect(dom.textContent).toContain("엔진 연결 끊김");
    expect(dom.textContent).toContain("오프라인");
    expect(dom.querySelector<HTMLInputElement>('[data-ctl="입력창"]')?.value).toBe("바퀴 추가");
    click(dom.querySelector('[data-ctl="다시 연결"]'));
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it("uses design tokens exclusively in agent-bar.css (zero raw hex/rgb literals)", () => {
    const css = readFileSync(join(STUDIO_DIR, "src", "agent", "agent-bar.css"), "utf8");
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).not.toMatch(/\bhsla?\s*\(/i);
  });
});
