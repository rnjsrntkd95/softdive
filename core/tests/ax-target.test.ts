import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAxTarget } from "../src/ax-target.ts";
import { BudgetTracker } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import type { AXTreeElement, CoreToShellMessage, DisplayInfo } from "../src/protocol.ts";
import { MockComputerUseProvider } from "../src/gemini.ts";
import { TaskSession } from "../src/session.ts";

const el = (ref: string, role: string, title: string, x: number, y: number): AXTreeElement => ({
  ref, role, title, x, y, left: x - 20, top: y - 10, width: 40, height: 20,
});

describe("findAxTarget", () => {
  const shown = [el("@a1", "button", "취소", 100, 100), el("@a2", "button", "저장", 200, 100)];

  test("follows the element the model saw when refs are renumbered", () => {
    const current = [el("@a1", "link", "배너", 50, 50), el("@a2", "button", "취소", 100, 140), el("@a3", "button", "저장", 200, 140)];
    const result = findAxTarget({ ref: "@a2" }, shown, current);
    expect(result).toEqual({ kind: "found", element: current[2]! });
  });

  test("accepts a ref written without @", () => {
    expect(findAxTarget({ ref: "a2" }, shown, shown)).toEqual({ kind: "found", element: shown[1]! });
  });

  test("reports a ref whose element disappeared instead of clicking its replacement", () => {
    const result = findAxTarget({ ref: "@a2" }, shown, [el("@a2", "button", "삭제", 200, 100)]);
    expect(result.kind).toBe("missing");
  });

  test("refuses same-named elements that moved", () => {
    const rows = [el("@a1", "button", "삭제", 300, 100), el("@a2", "button", "삭제", 300, 140), el("@a3", "button", "삭제", 300, 180)];
    expect(findAxTarget({ ref: "@a2" }, rows, rows)).toEqual({ kind: "found", element: rows[1]! });
    expect(findAxTarget({ ref: "@a2" }, rows, rows.slice(1)).kind).toBe("ambiguous");
    expect(findAxTarget({ ref: "@a2" }, rows, rows.map((r) => ({ ...r, y: r.y - 25 }))).kind).toBe("ambiguous");
  });

  test("matches text exactly first, merges nested duplicates, and refuses several matches", () => {
    const current = [el("@a1", "button", "저장 안 함", 100, 100), el("@a2", "button", "저장", 200, 100), el("@a3", "link", "저장", 202, 101)];
    expect(findAxTarget({ matchText: "저장" }, [], current)).toEqual({ kind: "found", element: current[1]! });
    expect(findAxTarget({ matchText: "저" }, [], current).kind).toBe("ambiguous");
    expect(findAxTarget({ matchText: "저장", matchRole: "link" }, [], current)).toEqual({ kind: "found", element: current[2]! });
    expect(findAxTarget({ matchText: "없음" }, [], current).kind).toBe("missing");
  });

  test("refuses two separate links with one name when the first is clicked off its center", () => {
    const wide = { ...el("@a1", "link", "더보기", 60, 50), left: 0, top: 30, width: 600, height: 40 };
    const separate = el("@a2", "link", "더보기", -150, 50);
    const nested = el("@a3", "link", "더보기", 500, 50);
    expect(findAxTarget({ matchText: "더보기" }, [], [wide, separate]).kind).toBe("ambiguous");
    expect(findAxTarget({ matchText: "더보기" }, [], [wide, nested])).toEqual({ kind: "found", element: wide });
  });
});

function makeSession(world: {
  app: string;
  title?: string;
  elements: AXTreeElement[];
  approve?: boolean;
  onAction?: (action: string, params: Record<string, unknown>) => void;
  display?: { width: number; height: number; originX: number; originY: number };
  displays?: DisplayInfo[];
  focusedDisplay?: number;
  truncated?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "softdive-ax-"));
  const config = loadConfig({ mockMode: false, apiKey: "", liveApiKey: "", usageFilePath: join(dir, "usage.json"), protectedDomains: ["bank.example"] });
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  const approvals: string[] = [];
  const captures: Array<number | "focused_window" | undefined> = [];
  const display = world.display ?? { width: 1000, height: 1000, originX: 0, originY: 0 };
  const reply = (msg: Parameters<TaskSession["handleShellMessage"]>[0]) =>
    queueMicrotask(() => session.handleShellMessage(msg));
  const session: TaskSession = new TaskSession({
    config,
    provider: new MockComputerUseProvider(),
    budget: new BudgetTracker({ filePath: join(dir, "usage.json"), warnUsd: 30, limitUsd: 35 }),
    isHybridDomEnabled: () => true,
    postActionSettleMs: 5,
    postActionRetryMs: 5,
    send: (msg: CoreToShellMessage) => {
      if (msg.type === "capture_screenshot") {
        captures.push(msg.followFocusedWindow ? "focused_window" : msg.display);
        const index = msg.display ?? (msg.followFocusedWindow ? world.focusedDisplay : undefined) ?? 1;
        const shown = world.displays?.find((d) => d.index === index) ?? display;
        reply({
          type: "screenshot_result", requestId: msg.requestId, base64Jpeg: "AAAA", frameHash: "h",
          activeApp: world.app, windowId: "w", screenWidth: shown.width, screenHeight: shown.height,
          displayIndex: index, originX: shown.originX, originY: shown.originY, displays: world.displays,
        });
      } else if (msg.type === "ax_tree") {
        reply({
          type: "ax_tree_result", requestId: msg.requestId, appName: world.app, windowTitle: world.title ?? "t", windowId: "w",
          available: true, truncated: world.truncated ?? false, elements: world.elements.slice(0, msg.maxElements),
        });
      } else if (msg.type === "execute_action") {
        actions.push({ action: msg.action, params: { ...msg.params } });
        world.onAction?.(msg.action, { ...msg.params });
        reply({ type: "action_result", requestId: msg.requestId, ok: true });
      } else if (msg.type === "request_approval") {
        approvals.push(msg.reason);
        reply({ type: "approval_response", requestId: msg.requestId, approved: world.approve ?? false });
      }
    },
  });
  return { session, actions, approvals, captures };
}

describe("click by name in a session", () => {
  test("shows positions in the same 0..1000 unit as screen_act on an offset display", async () => {
    const { session } = makeSession({
      app: "Notes",
      elements: [el("@a1", "button", "공유", 3000, 600)],
      display: { width: 2000, height: 1200, originX: 2000, originY: 0 },
    });
    expect((await session.mcpObserveScreen()).domText).toContain('@a1 button "공유" (500, 500)');
  });

  test("says so when the listed window is not on the attached display, and follows it after acting", async () => {
    const { session, captures } = makeSession({
      app: "Notes",
      elements: [el("@a1", "button", "공유", 2500, 500)],
      displays: [
        { index: 1, width: 1000, height: 1000, originX: 0, originY: 0, isMain: true },
        { index: 2, width: 1000, height: 1000, originX: 2000, originY: 0, isMain: false },
      ],
      focusedDisplay: 2,
    });
    const before = await session.mcpObserveScreen(false, 1);
    expect(before.domText).toContain("this window is on display 2, not on the attached display 1");
    expect(before.domText).not.toContain("(500, 500)");

    const after = await session.mcpDomAct({ mode: "act", actions: [{ op: "click", ref: "@a1", intent: "x" }] });
    expect(captures.at(-1)).toBe("focused_window");
    expect(after.domText).toContain('@a1 button "공유" (500, 500)');
    expect(after.domText).not.toContain("this window is on display");
  });

  test("runs the listed actions when the model leaves out mode, and only reads when asked to", async () => {
    const { session, actions } = makeSession({ app: "Notes", elements: [el("@a1", "button", "공유", 500, 500)] });
    const click = [{ op: "click" as const, ref: "@a1", intent: "x" }];

    await session.mcpDomAct({ mode: "snapshot", actions: click });
    await session.mcpDomAct({});
    expect(actions).toEqual([]);

    expect((await session.mcpDomAct({ actions: click })).summary).toContain("AX executed 1/1");
    expect(actions.map((a) => a.action)).toEqual(["click"]);
  });

  test("still asks before an irreversible action when mode is left out", async () => {
    const { session, actions, approvals } = makeSession({ app: "Shop", elements: [el("@a1", "button", "결제", 500, 500)], approve: false });
    const res = await session.mcpDomAct({ actions: [{ op: "click", ref: "@a1", intent: "결제" }], risk: "irreversible" });
    expect(res.ok).toBe(false);
    expect(approvals.length).toBe(1);
    expect(actions).toEqual([]);
  });

  test("tells the model when the list was cut short, whatever its length", async () => {
    const world = { app: "Notes", elements: [el("@a1", "button", "공유", 10, 10)], truncated: true };
    const { session } = makeSession(world);
    expect((await session.mcpObserveScreen()).domText).toContain("list truncated");
    world.truncated = false;
    expect((await session.mcpObserveScreen()).domText).not.toContain("list truncated");
  });

  test("asks before going to a protected domain, with or without a scheme", async () => {
    const { session, actions, approvals } = makeSession({ app: "Google Chrome", elements: [] });
    for (const url of ["https://pay.bank.example/transfer", "bank.example", "bank.example:443/login"]) {
      const res = await session.mcpDomAct({ mode: "act", actions: [{ op: "goto", url, intent: "x" }] });
      expect(res.ok).toBe(false);
    }
    expect(approvals.length).toBe(3);
    expect(actions).toEqual([]);
  });

  test("waits for a menu opened earlier in the same batch", async () => {
    const world = {
      app: "Notes",
      elements: [el("@a1", "button", "메뉴", 10, 10)],
      onAction: () => {
        setTimeout(() => world.elements.push(el("@a2", "menuitem", "내보내기", 20, 60)), 60);
        world.onAction = () => {};
      },
    };
    const { session, actions } = makeSession(world);
    const res = await session.mcpDomAct({
      mode: "act",
      actions: [
        { op: "click", matchText: "메뉴", intent: "열기" },
        { op: "click", matchText: "내보내기", intent: "선택" },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.base64Jpeg).toBe("AAAA");
    expect(actions.map((a) => [a.params.x, a.params.y])).toEqual([[10, 10], [20, 60]]);
  });

  test("select picks a listed option, and otherwise leaves the list open for the model", async () => {
    const world = {
      app: "Finder",
      elements: [el("@a1", "select", "부서", 10, 10), el("@a2", "link", "개발", 500, 500)],
      onAction: (_action: string, params: Record<string, unknown>) => {
        const isMenuOpen = world.elements.length > 2;
        if (isMenuOpen && params.y === 40) world.elements.length = 2;
        else world.elements.push(
          el("@a3", "menuitem", "디자인", 10, 40), el("@a4", "menuitem", "인사", 10, 60),
          el("@a5", "menuitem", "디자인", 12, 10), el("@a6", "menuitem", "인사", 12, 10),
        );
      },
    };
    const { session, actions } = makeSession(world);
    const listed = await session.mcpDomAct({ mode: "act", actions: [{ op: "select", matchText: "부서", value: "디자인", intent: "x" }] });
    expect(listed.ok).toBe(true);
    expect(actions.map((a) => [a.params.x, a.params.y])).toEqual([[10, 10], [10, 40]]);

    actions.length = 0;
    const unlisted = await session.mcpDomAct({ mode: "act", actions: [{ op: "select", matchText: "부서", value: "개발", intent: "x" }] });
    expect(unlisted.error).toContain("the list is open");
    expect(unlisted.base64Jpeg).toBe("AAAA");
    expect(actions.length).toBe(1);
  });

  test("select leaves a list alone when it already has the wanted value", async () => {
    const { session, actions } = makeSession({
      app: "Finder",
      elements: [{ ...el("@a1", "select", "부서", 10, 10), value: "개발" }],
    });
    const res = await session.mcpDomAct({ mode: "act", actions: [{ op: "select", ref: "@a1", matchText: "부서", value: "개발", intent: "x" }] });
    expect(res.ok).toBe(true);
    expect(actions).toEqual([]);
  });

  test("wait ends early only after the page title changed", async () => {
    const world = { app: "Chrome", title: "검색", elements: [el("@a1", "link", "결과", 10, 10)] };
    const { session } = makeSession(world);
    const run = async () => {
      const startedAt = Date.now();
      await session.mcpDomAct({ mode: "act", actions: [{ op: "wait", durationMs: 1_200, intent: "x" }] });
      return Date.now() - startedAt;
    };
    expect(await run()).toBeGreaterThanOrEqual(1_190);
    setTimeout(() => { world.title = "새 페이지"; }, 60);
    const elapsed = await run();
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(900);
  });

  test("does not click when the front app changed after the model looked", async () => {
    const world = { app: "Notes", elements: [el("@a1", "button", "삭제", 10, 10)] };
    const { session, actions } = makeSession(world);
    await session.mcpObserveScreen();
    world.app = "Finder";
    const res = await session.mcpDomAct({ mode: "act", actions: [{ op: "click", ref: "@a1", intent: "x" }] });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("front app changed to Finder");
    expect(actions).toEqual([]);
  });

  test("asks before typing a destructive command or a password that appears mid-batch", async () => {
    const world = {
      app: "Terminal",
      elements: [el("@a1", "textarea", "shell", 10, 10)],
      onAction: () => { world.elements = [el("@a1", "secure_textfield", "암호", 10, 10)]; },
    };
    const { session, actions, approvals } = makeSession(world);
    const denied = await session.mcpDomAct({ mode: "act", actions: [{ op: "fill", ref: "@a1", matchText: "shell", value: "sudo rm -rf /", intent: "x" }] });
    expect(denied.ok).toBe(false);
    expect(approvals.length).toBe(1);
    expect(actions).toEqual([]);

    const midBatch = await session.mcpDomAct({
      mode: "act",
      actions: [
        { op: "click", matchText: "shell", intent: "다음" },
        { op: "fill", matchText: "암호", value: "secret", intent: "암호" },
      ],
    });
    expect(midBatch.error).toContain("password field");
    expect(actions.map((a) => a.action)).toEqual(["click"]);
  });

  test("stops the batch when the user takes the mouse", async () => {
    const world = {
      app: "Notes",
      elements: [el("@a1", "button", "하나", 10, 10), el("@a2", "button", "둘", 90, 90)],
      onAction: () => session.handleShellMessage({ type: "user_input_activity", kind: "mouse" }),
    };
    const made = makeSession(world);
    const session = made.session;
    Object.assign(session, { activeTaskId: "t", userYieldIdleMs: 40 });
    const res = await session.mcpDomAct({
      mode: "act",
      actions: [
        { op: "click", ref: "@a1", matchText: "하나", intent: "1" },
        { op: "click", ref: "@a2", matchText: "둘", intent: "2" },
      ],
    });
    expect(res.summary).toContain("before user took control");
    expect(made.actions.length).toBe(1);
  });
});

describe("open action", () => {
  test("opens an app and follows its window to whichever display it is on", async () => {
    const { session, actions, captures } = makeSession({ app: "Notes", elements: [] });
    await session.mcpObserveScreen();
    const res = await session.mcpExecuteActionBatch([{ action: "open", app: "Notes" }], 1);
    expect(res.ok).toBe(true);
    expect(actions[0]).toMatchObject({ action: "open", params: { app: "Notes" } });
    expect(captures.at(-1)).toBe("focused_window");
  });

  test("later looks in the same task stay on the display being worked on", async () => {
    const { session, captures } = makeSession({
      app: "Notes",
      elements: [],
      displays: [
        { index: 1, width: 1000, height: 1000, originX: 0, originY: 0, isMain: true },
        { index: 2, width: 1000, height: 1000, originX: 1000, originY: 0, isMain: false },
      ],
      focusedDisplay: 2,
    });
    Object.assign(session, { cliMcpState: { executedActions: [], failedCount: 0, unchangedCount: 0 } });
    await session.mcpObserveScreen();
    await session.mcpExecuteActionBatch([{ action: "open", app: "Notes" }]);
    await session.mcpObserveScreen();
    expect([captures[0], captures[1], captures.at(-1)]).toEqual([undefined, "focused_window", 2]);
  });

  test("asks before opening a protected domain", async () => {
    const { session, actions, approvals } = makeSession({ app: "Chrome", elements: [] });
    const res = await session.mcpExecuteActionBatch([{ action: "open", url: "https://www.bank.example/transfer" }]);
    expect(res.ok).toBe(false);
    expect(approvals.length).toBe(1);
    expect(actions).toEqual([]);
  });
});
