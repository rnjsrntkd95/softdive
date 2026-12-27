import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetTracker } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import {
  computeDomFingerprint,
  formatDomSnapshotForPrompt,
  isVisualCanvasPrompt,
  shouldAutoCreateDomSpace,
  type DomAction,
  type DomBridge,
  type DomSnapshot,
} from "../src/dom.ts";
import { MockComputerUseProvider, type ComputerUseProvider } from "../src/gemini.ts";
import type { CoreToShellMessage } from "../src/protocol.ts";
import { TaskSession } from "../src/session.ts";

function makeSampleSnapshot(overrides?: Partial<DomSnapshot>): DomSnapshot {
  return {
    url: "http://127.0.0.1:4789/bench",
    title: "Softdive 정밀도 벤치마크",
    textSummary: "월간 비용 감사\n조건 일치 항목: WAIT\n합계: WAIT",
    hasInteractiveCanvas: false,
    elements: [
      {
        ref: "@e1",
        tag: "button",
        text: "승인",
        context: "테스트 API 크레딧 | 인프라 | $9 | 대기",
        selector: "#reason-tbody > tr:nth-child(3) button:nth-of-type(1)",
      },
      {
        ref: "@e2",
        tag: "input",
        type: "text",
        text: "숫자 입력",
        context: "승인 합계 ($):",
        value: "",
        selector: "#reason-sum",
      },
      {
        ref: "@e3",
        tag: "select",
        text: "",
        context: "결재 등급:",
        value: "",
        options: [
          { value: "", label: "선택하세요", selected: true },
          { value: "team_lead", label: "팀장 전결", selected: false },
          { value: "executive", label: "임원 승인", selected: false },
        ],
        selector: "#reason-tier",
      },
    ],
    ...overrides,
  };
}

function createFakeBridge(initial?: DomSnapshot) {
  let released = false;
  let capturedCount = 0;
  const executedBatches: DomAction[][] = [];
  const snap = initial ?? makeSampleSnapshot();

  const bridge: DomBridge = {
    async isAvailable(activeApp: string) {
      return activeApp.toLowerCase().includes("ego");
    },
    async captureSnapshot() {
      capturedCount += 1;
      return snap;
    },
    async executeBatch(actions: DomAction[]) {
      executedBatches.push(actions);
      return {
        ok: true,
        executed: actions.length,
        total: actions.length,
        snapshot: {
          ...snap,
          textSummary: "월간 비용 감사\n조건 일치 항목: PASS\n합계: PASS\n결재 등급: PASS",
        },
      };
    },
    async releaseControl() {
      released = true;
    },
  };

  return {
    bridge,
    getReleased: () => released,
    getCapturedCount: () => capturedCount,
    executedBatches,
  };
}

describe("Stage 3 DOM text-first helpers", () => {
  test("formats row context, input labels, and select options compactly", () => {
    const formatted = formatDomSnapshotForPrompt(makeSampleSnapshot());
    expect(formatted).toContain("[DOM Snapshot] Softdive 정밀도 벤치마크");
    expect(formatted).toContain('@e1 <button> "승인" ctx="테스트 API 크레딧 | 인프라 | $9 | 대기"');
    expect(formatted).toContain('@e2 <input type=text> "숫자 입력" ctx="승인 합계 ($):"');
    expect(formatted).toContain('options=[="선택하세요"*, team_lead="팀장 전결", executive="임원 승인"]');
  });

  test("routes drawing/canvas prompts to Vision and form/table prompts to DOM", () => {
    expect(isVisualCanvasPrompt("캔버스에 집 그림 그려줘")).toBe(true);
    expect(isVisualCanvasPrompt("순수 캔버스 오밀조밀 버튼 클릭")).toBe(true);
    expect(isVisualCanvasPrompt("복합 추론 탭 월간 비용 감사 완료해줘")).toBe(false);
    expect(isVisualCanvasPrompt("인프라 항목 승인하고 합계 입력")).toBe(false);
  });

  test("formats checkbox state and detects DOM fingerprint changes", () => {
    const s1 = makeSampleSnapshot({
      elements: [
        {
          ref: "@e1",
          tag: "input",
          type: "checkbox",
          text: "약관 동의",
          checked: false,
          selector: "#agree",
        },
      ],
    });
    const s2 = makeSampleSnapshot({
      elements: [
        {
          ref: "@e1",
          tag: "input",
          type: "checkbox",
          text: "약관 동의",
          checked: true,
          selector: "#agree",
        },
      ],
    });
    expect(formatDomSnapshotForPrompt(s1)).toContain("checked=false");
    expect(formatDomSnapshotForPrompt(s2)).toContain("checked=true");
    expect(computeDomFingerprint(s1)).not.toBe(computeDomFingerprint(s2));
    expect(computeDomFingerprint(s1)).toBe(computeDomFingerprint(s1));
  });
});

describe("TaskSession Stage 3 DOM hybrid integration", () => {
  test("completes a multi-action form in 2 DOM turns with 1 initial screenshot and releases control", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-ok-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });
      const fake = createFakeBridge();
      const events: CoreToShellMessage[] = [];
      let screenshotCount = 0;

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider: new MockComputerUseProvider(),
        budget,
        domBridge: fake.bridge,
        send: (msg) => {
          events.push(msg);
          if (msg.type === "capture_screenshot") {
            screenshotCount += 1;
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: "h1",
              });
            });
          }
        },
      });

      await session.startTask("dom-ok-1", "복합 추론 탭에서 인프라 항목 승인하고 합계 입력해줘");

      expect(screenshotCount).toBe(1); // Only initial screenshot (lock-screen guard + activeApp)
      expect(fake.getCapturedCount()).toBe(1);
      expect(fake.executedBatches.length).toBe(1);
      expect(fake.executedBatches[0].length).toBe(3);
      expect(fake.getReleased()).toBe(true);
      expect(budget.getTaskUsd("dom-ok-1")).toBeGreaterThan(0);

      const finished = events.find((e) => e.type === "task_finished");
      expect(finished).toBeDefined();
      if (finished?.type === "task_finished") {
        expect(finished.status).toBe("completed");
        expect(finished.steps).toBe(3);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces Safety Guard approval in DOM mode and stops cleanly on rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-safe-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });
      const fake = createFakeBridge();
      const events: CoreToShellMessage[] = [];
      let sawApproval = false;

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider: new MockComputerUseProvider(),
        budget,
        domBridge: fake.bridge,
        send: (msg) => {
          events.push(msg);
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: "h1",
              });
            });
          } else if (msg.type === "request_approval") {
            sawApproval = true;
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "approval_response",
                requestId: msg.requestId,
                approved: false,
              });
            });
          }
        },
      });

      await session.startTask("dom-safe-1", "최종 결제 버튼 클릭해서 처리해줘");

      expect(sawApproval).toBe(true);
      expect(fake.executedBatches.length).toBe(0);
      expect(fake.getReleased()).toBe(true);

      const finished = events.find((e) => e.type === "task_finished");
      expect(finished?.type).toBe("task_finished");
      if (finished?.type === "task_finished") {
        expect(finished.status).toBe("stopped");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back seamlessly to Vision on fallback_to_vision and skips DOM for canvas prompts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-fb-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });

      const fake1 = createFakeBridge();
      let actionCount1 = 0;
      let session1!: TaskSession;
      session1 = new TaskSession({
        config: cfg,
        provider: new MockComputerUseProvider(),
        budget,
        domBridge: fake1.bridge,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session1.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: `h-${actionCount1}`,
              });
            });
          } else if (msg.type === "execute_action") {
            actionCount1 += 1;
            queueMicrotask(() => {
              session1.handleShellMessage({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              });
            });
          }
        },
      });
      await session1.startTask("dom-fb-1", "폴백 테스트 작업");
      expect(fake1.getCapturedCount()).toBe(1);
      expect(fake1.getReleased()).toBe(true);
      expect(actionCount1).toBeGreaterThan(0); // Vision took over and executed clicks

      const fake2 = createFakeBridge();
      let actionCount2 = 0;
      let session2!: TaskSession;
      session2 = new TaskSession({
        config: cfg,
        provider: new MockComputerUseProvider(),
        budget,
        domBridge: fake2.bridge,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session2.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: `c-${actionCount2}`,
              });
            });
          } else if (msg.type === "execute_action") {
            actionCount2 += 1;
            queueMicrotask(() => {
              session2.handleShellMessage({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              });
            });
          }
        },
      });
      await session2.startTask("dom-canvas-1", "캔버스에 집 그림 그려줘");
      expect(fake2.getCapturedCount()).toBe(0); // DOM skipped entirely
      expect(actionCount2).toBeGreaterThan(0); // Handled by Vision directly
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("respects runtime isHybridDomEnabled toggle without recreating session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-toggle-"));
    try {
      let enabled = false;
      const cfg = loadConfig({
        hybridDomEnabled: true,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });
      const fake = createFakeBridge();
      let visionActions = 0;

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider: new MockComputerUseProvider(),
        budget,
        domBridge: fake.bridge,
        isHybridDomEnabled: () => enabled,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: `t-${visionActions}`,
              });
            });
          } else if (msg.type === "execute_action") {
            visionActions += 1;
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              });
            });
          }
        },
      });

      await session.startTask("toggle-off", "복합 추론 탭 처리");
      expect(fake.getCapturedCount()).toBe(0);
      expect(visionActions).toBeGreaterThan(0);

      enabled = true;
      await session.startTask("toggle-on", "복합 추론 탭 처리");
      expect(fake.getCapturedCount()).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("flags Korean submit button in DOM mode without false-positiving on row context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-ctx-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });

      const snap = makeSampleSnapshot({
        elements: [
          {
            ref: "@e1",
            tag: "button",
            text: "상세보기",
            context: "최종 결제 내역 | 카드 | $99",
            selector: "#row-detail",
          },
          {
            ref: "@e2",
            tag: "button",
            text: "감사 완료 제출",
            selector: "#reason-submit",
          },
        ],
      });
      const fake = createFakeBridge(snap);
      const approvalIntents: string[] = [];

      const provider: ComputerUseProvider = {
        async nextStep() {
          return {
            actions: [],
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
          };
        },
        async nextDomStep(input) {
          if (input.step === 1) {
            return {
              actions: [
                {
                  id: "d1",
                  name: "dom_act_batch",
                  args: {
                    intent: "상세보기 후 제출",
                    actions: [
                      { op: "click", ref: "@e1", intent: "항목 상세보기 열기", risk: "none" },
                      {
                        op: "click",
                        ref: "@e2",
                        intent: "최종 완료 누르기",
                        risk: "irreversible",
                        risk_reason: "최종 감사 제출",
                      },
                    ],
                  },
                },
              ],
              usage: { promptTokens: 400, cachedTokens: 0, outputTokens: 50, thinkingTokens: 20 },
            };
          }
          return {
            actions: [],
            finalText: "완료",
            usage: { promptTokens: 400, cachedTokens: 0, outputTokens: 20, thinkingTokens: 10 },
          };
        },
      };

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider,
        budget,
        domBridge: fake.bridge,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: "h1",
              });
            });
          } else if (msg.type === "request_approval") {
            approvalIntents.push(msg.intent);
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "approval_response",
                requestId: msg.requestId,
                approved: true,
              });
            });
          }
        },
      });

      await session.startTask("dom-ctx-1", "감사 완료 처리");
      // Benign "상세보기" in a row containing "결제" MUST NOT trigger approval; Korean "제출" button MUST.
      expect(approvalIntents).toEqual(["최종 완료 누르기"]);
      expect(fake.executedBatches.length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("escalates thinkingLevel MEDIUM -> HIGH when DOM fingerprint stays unchanged twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-adapt-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        thinkingLevel: "MEDIUM",
        adaptiveThinking: true,
        recoveryThinkingLevel: "HIGH",
        escalationThreshold: 2,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });
      const staticSnap = makeSampleSnapshot();
      const unchangedBridge: DomBridge = {
        async isAvailable() {
          return true;
        },
        async captureSnapshot() {
          return staticSnap;
        },
        async executeBatch(actions) {
          return { ok: true, executed: actions.length, total: actions.length, snapshot: staticSnap };
        },
      };

      const seenLevels: Array<string | undefined> = [];
      const provider: ComputerUseProvider = {
        async nextStep() {
          return {
            actions: [],
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
          };
        },
        async nextDomStep(input) {
          seenLevels.push(input.thinkingLevel);
          if (input.step >= 3) {
            return {
              actions: [],
              finalText: "완료",
              usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
            };
          }
          return {
            actions: [
              {
                id: `d-${input.step}`,
                name: "dom_act_batch",
                args: {
                  intent: "클릭 재시도",
                  actions: [{ op: "click", ref: "@e1", intent: "항목 클릭" }],
                },
              },
            ],
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
          };
        },
      };

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider,
        budget,
        domBridge: unchangedBridge,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: "h1",
              });
            });
          }
        },
      });

      await session.startTask("dom-adapt-1", "정체 감지 테스트");
      expect(seenLevels).toEqual(["MEDIUM", "MEDIUM", "HIGH"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recaptures post-DOM screenshot, clears stale warmHistory, and passes executed handoff summary on fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-handoff-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        warmSessionTtlMs: 240_000,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });
      const fake = createFakeBridge();
      let enabled = false;
      let shotsBeforeVisionStep1 = 0;
      let screenshotCount = 0;
      let visionHistoryLen = -1;
      let visionPromptText = "";

      const provider: ComputerUseProvider = {
        async nextStep(input) {
          if (input.taskId === "handoff-task-2" && input.step === 1) {
            shotsBeforeVisionStep1 = screenshotCount;
            visionHistoryLen = input.history.length;
            const firstParts = input.history[0]?.parts ?? [];
            visionPromptText = firstParts
              .map((p) => (typeof p.text === "string" ? p.text : ""))
              .join("\n");
          }
          return {
            actions: [],
            finalText: "완료",
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
          };
        },
        async nextDomStep(input) {
          if (input.step === 1) {
            return {
              actions: [
                {
                  id: "d1",
                  name: "dom_act_batch",
                  args: {
                    intent: "행 삽입",
                    actions: [{ op: "click", ref: "@e1", intent: "3행 아래 행 삽입 클릭" }],
                  },
                },
              ],
              usage: { promptTokens: 200, cachedTokens: 0, outputTokens: 30, thinkingTokens: 10 },
            };
          }
          return {
            actions: [
              {
                id: "fb1",
                name: "fallback_to_vision",
                args: { reason: "셀이 DOM 목록에 없음" },
              },
            ],
            usage: { promptTokens: 220, cachedTokens: 0, outputTokens: 20, thinkingTokens: 10 },
          };
        },
      };

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider,
        budget,
        domBridge: fake.bridge,
        isHybridDomEnabled: () => enabled,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            screenshotCount += 1;
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: `hf-${screenshotCount}`,
              });
            });
          }
        },
      });

      // Warm up unrelated Vision history first
      await session.startTask("warm-task-1", "이전 캔버스 작업");
      expect(screenshotCount).toBe(1);

      // Now run DOM -> executes 1 action -> falls back to Vision
      screenshotCount = 0;
      enabled = true;
      await session.startTask("handoff-task-2", "미니 엑셀 작업");

      expect(shotsBeforeVisionStep1).toBe(2); // initial + fresh post-DOM recapture
      expect(visionHistoryLen).toBe(1); // stale warmHistory cleared
      expect(visionPromptText).toContain("[이전 DOM 단계에서 이미 실행된 작업 — 중복 실행 금지]");
      expect(visionPromptText).toContain("3행 아래 행 삽입 클릭");
      expect(visionPromptText).toContain("[Vision 전환 사유] 셀이 DOM 목록에 없음");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stays in DOM mode on about:blank and executes goto + scroll actions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-goto-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        fastDomModel: "gemini-3.5-flash-lite",
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });

      const blankSnap = makeSampleSnapshot({
        url: "about:blank",
        title: "",
        textSummary: "",
        elements: [],
        hasInteractiveCanvas: false,
      });
      const loadedSnap = makeSampleSnapshot({
        url: "https://www.threads.com/search?q=skydive",
        title: "검색 • Threads",
        textSummary: "skydive 리뷰 1",
      });

      const recordedOps: DomAction[] = [];
      const seenModels: string[] = [];
      const bridge: DomBridge = {
        async isAvailable() {
          return true;
        },
        async captureSnapshot() {
          return blankSnap;
        },
        async executeBatch(actions) {
          recordedOps.push(...actions);
          return {
            ok: true,
            executed: actions.length,
            total: actions.length,
            snapshot: loadedSnap,
          };
        },
      };

      const provider: ComputerUseProvider = {
        async nextStep() {
          throw new Error("Should NOT fall back to Vision on about:blank with goto");
        },
        async nextDomStep(input) {
          seenModels.push(input.model);
          if (input.step === 1) {
            return {
              actions: [
                {
                  id: "g1",
                  name: "dom_act_batch",
                  args: {
                    intent: "스레드 이동 및 스크롤",
                    actions: [
                      { op: "goto", url: "https://www.threads.com", intent: "스레드 접속" },
                      { op: "scroll", direction: "down", amount: 650, intent: "아래로 스크롤" },
                    ],
                  },
                },
              ],
              usage: { promptTokens: 150, cachedTokens: 0, outputTokens: 30, thinkingTokens: 10 },
            };
          }
          return {
            actions: [],
            finalText: "완료",
            usage: { promptTokens: 200, cachedTokens: 0, outputTokens: 20, thinkingTokens: 0 },
          };
        },
      };

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider,
        budget,
        domBridge: bridge,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: "h1",
              });
            });
          }
        },
      });

      await session.startTask("dom-goto-1", "스레드 이동해서 스크롤해줘");
      expect(recordedOps.map((o) => o.op)).toEqual(["goto", "scroll"]);
      expect(recordedOps[0].url).toBe("https://www.threads.com");
      expect(seenModels).toEqual(["gemini-helium", "gemini-3.5-flash-lite"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("executes Plan-and-Execute pipeline (goto -> wait_for -> fill -> press -> scroll_collect) and passes collectedText", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-pne-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });

      const blankSnap = makeSampleSnapshot({
        url: "about:blank",
        title: "",
        textSummary: "",
        elements: [],
        hasInteractiveCanvas: false,
      });
      const recordedOps: DomAction[] = [];
      let sawCollectedText = "";

      const bridge: DomBridge = {
        async isAvailable() {
          return true;
        },
        async captureSnapshot() {
          return blankSnap;
        },
        async executeBatch(actions) {
          recordedOps.push(...actions);
          return {
            ok: true,
            executed: actions.length,
            total: actions.length,
            collectedText: "skydive 리뷰 A: 속도가 아주 빠름\nskydive 리뷰 B: 가격 대비 만족",
            snapshot: makeSampleSnapshot({
              url: "https://www.threads.com/search?q=skydive",
              title: "검색 • Threads",
              textSummary: "skydive 검색 결과",
            }),
          };
        },
      };

      const provider: ComputerUseProvider = {
        async nextStep() {
          throw new Error("Should remain in DOM pipeline");
        },
        async nextDomStep(input) {
          if (input.step === 2) {
            const resp = input.history
              .flatMap((c) => c.parts ?? [])
              .find((p) => p.functionResponse)?.functionResponse?.response as
              | { collectedText?: string }
              | undefined;
            sawCollectedText = resp?.collectedText ?? "";
            return {
              actions: [],
              finalText: "요약 완료",
              usage: { promptTokens: 300, cachedTokens: 0, outputTokens: 20, thinkingTokens: 10 },
            };
          }
          return {
            actions: [
              {
                id: "pne-1",
                name: "dom_act_batch",
                args: {
                  intent: "스레드 이동 후 검색 및 리뷰 수집",
                  actions: [
                    { op: "goto", url: "https://www.threads.com", intent: "스레드 접속" },
                    { op: "wait_for", match_role: "search", timeout_ms: 3500, intent: "검색창 대기" },
                    { op: "fill", match_role: "search", value: "skydive", intent: "검색어 입력" },
                    { op: "press", key: "Enter", intent: "검색 실행" },
                    { op: "scroll_collect", times: 2, amount: 650, intent: "리뷰 2회 스크롤 수집" },
                  ],
                },
              },
            ],
            usage: { promptTokens: 250, cachedTokens: 0, outputTokens: 60, thinkingTokens: 30 },
          };
        },
      };

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider,
        budget,
        domBridge: bridge,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: "h1",
              });
            });
          }
        },
      });

      await session.startTask("dom-pne-1", "스레드 skydive 검색해서 리뷰 요약해줘");
      expect(recordedOps.map((o) => o.op)).toEqual([
        "goto",
        "wait_for",
        "fill",
        "press",
        "scroll_collect",
      ]);
      expect(recordedOps[1].matchRole).toBe("search");
      expect(recordedOps[1].timeoutMs).toBe(3500);
      expect(recordedOps[4].times).toBe(2);
      expect(sawCollectedText).toContain("skydive 리뷰 A");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces Safety Guard for model-declared risk and password fields without keyword regexes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-dom-sem-safe-"));
    try {
      const cfg = loadConfig({
        hybridDomEnabled: true,
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });
      const fake = createFakeBridge(
        makeSampleSnapshot({
          elements: [
            {
              ref: "@e1",
              tag: "input",
              type: "password",
              text: "Password",
              selector: "#pw",
            },
          ],
        }),
      );
      const reasons: string[] = [];

      const provider: ComputerUseProvider = {
        async nextStep() {
          return {
            actions: [],
            usage: { promptTokens: 50, cachedTokens: 0, outputTokens: 5, thinkingTokens: 0 },
          };
        },
        async nextDomStep() {
          return {
            actions: [
              {
                id: "sem-1",
                name: "dom_act_batch",
                args: {
                  intent: "최종 처리",
                  actions: [
                    { op: "fill", ref: "@e1", value: "pw123", intent: "입력" },
                    {
                      op: "click",
                      match_text: "확인",
                      intent: "최종 처리",
                      risk: "irreversible",
                      risk_reason: "송금 확정",
                    },
                  ],
                },
              },
            ],
            usage: { promptTokens: 150, cachedTokens: 0, outputTokens: 20, thinkingTokens: 10 },
          };
        },
      };

      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider,
        budget,
        domBridge: fake.bridge,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "ego lite",
                windowId: "w1",
                frameHash: "h1",
              });
            });
          } else if (msg.type === "request_approval") {
            reasons.push(msg.reason);
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "approval_response",
                requestId: msg.requestId,
                approved: reasons.length === 1,
              });
            });
          }
        },
      });

      await session.startTask("dom-sem-safe-1", "확인 처리");
      expect(reasons).toEqual(["비밀번호 입력 필드 감지", "송금 확정"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shouldAutoCreateDomSpace allows new navigation/search while protecting currently open user tabs & games", () => {
    expect(isVisualCanvasPrompt("브라우저에서 2048 게임 열어줘")).toBe(true);
    expect(isVisualCanvasPrompt("위키백과에서 애플 실리콘 검색해줘")).toBe(false);

    expect(shouldAutoCreateDomSpace("현재 열려 있는 페이지에서 버튼 클릭해줘")).toBe(false);
    expect(shouldAutoCreateDomSpace("이 페이지 아래로 스크롤해줘")).toBe(false);
    expect(shouldAutoCreateDomSpace("위키백과 한국어판에서 애플 실리콘 검색해줘")).toBe(true);
    expect(shouldAutoCreateDomSpace("https://example.com 접속해줘")).toBe(true);
  });
});
