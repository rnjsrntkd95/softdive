import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAcpClient } from "../src/acp-client.ts";
import { BudgetTracker } from "../src/budget.ts";
import { loadConfig } from "../src/config.ts";
import { MockComputerUseProvider } from "../src/gemini.ts";
import { startSoftdiveServer, type RunningSoftdiveServer } from "../src/index.ts";
import {
  BATCH_CHECK_INTERVAL,
  compactHistoryText,
  HISTORY_EDGE_CHARS,
  HISTORY_OMISSION_MARKER,
  isSafeMemoryItem,
  MAX_HISTORY_ENTRIES,
  MAX_HISTORY_TEXT_CHARS,
  MAX_MEMORY_CHARS,
  MAX_MEMORY_ITEMS,
  MemoryManager,
  normalizeMemoryLines,
} from "../src/memory.ts";
import type { CoreToShellMessage } from "../src/protocol.ts";
import { TaskSession } from "../src/session.ts";

const tempDirs: string[] = [];
const runningServers: RunningSoftdiveServer[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "softdive-memory-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (runningServers.length > 0) {
    runningServers.pop()?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("isSafeMemoryItem & normalizeMemoryLines", () => {
  test("allows durable preferences and blocks secrets, card numbers, and coordinates", () => {
    expect(isSafeMemoryItem("브라우저는 Chrome을 우선 사용")).toBe(true);
    expect(isSafeMemoryItem("Prefer Slack over Mail for team updates")).toBe(true);
    expect(isSafeMemoryItem("비밀번호 관리자는 1Password")).toBe(true);
    expect(isSafeMemoryItem("암호화폐는 업비트")).toBe(true);
    expect(isSafeMemoryItem("메일은 내 확인 없이 보내지 말 것")).toBe(true);

    expect(isSafeMemoryItem("OpenAI 키는 sk-proj1234567890abcdef")).toBe(false);
    expect(isSafeMemoryItem("Gemini key AIzaSyB1234567890abcdefghijk")).toBe(false);
    expect(isSafeMemoryItem("GitHub ghp_1234567890abcdefghij")).toBe(false);
    expect(isSafeMemoryItem("Bearer eyJhbGciOiJIUzI1NiJ9.payload")).toBe(false);
    expect(isSafeMemoryItem("회사 비밀번호는 123456")).toBe(false);
    expect(isSafeMemoryItem("my password is hunter2")).toBe(false);
    expect(isSafeMemoryItem("카드 4111-1111-1111-1111")).toBe(false);
    expect(isSafeMemoryItem("4111-1111-1111-1111 법인 결제용")).toBe(false);

    expect(isSafeMemoryItem("전송 버튼은 (420, 310) 위치")).toBe(false);
    expect(isSafeMemoryItem("버튼 좌표 500, 300")).toBe(false);
  });

  test("normalizes, deduplicates, strips unsafe lines, and enforces MAX_MEMORY_CHARS", () => {
    const raw = [
      "# Softdive Memory",
      "- 브라우저는 Chrome 우선 사용",
      "* 브라우저는 chrome 우선 사용",
      "1. 슬랙 메시지는 보내기 전 확인",
      "- 비밀번호는 9999",
      "- 버튼은 (100, 200)",
    ].join("\n");

    const items = normalizeMemoryLines(raw);
    expect(items).toEqual([
      "브라우저는 Chrome 우선 사용",
      "슬랙 메시지는 보내기 전 확인",
    ]);

    const manyLines = Array.from(
      { length: 40 },
      (_, i) => `- 사용자 환경 설정 항목 번호 ${i + 1} ${"가".repeat(100)}`,
    ).join("\n");
    const capped = normalizeMemoryLines(manyLines);
    const serialized = capped.map((line) => `- ${line}`).join("\n");
    expect(serialized.length).toBeLessThanOrEqual(MAX_MEMORY_CHARS);
  });
});

describe("MemoryManager utterance history, triggers, and model-only judgment", () => {
  test("persists recent 50 utterances in 0600 history file across restarts, filters sensitive utterances, and clears history on clear()", async () => {
    const baseDir = createTempDir();
    const manager = new MemoryManager({ baseDir, mockMode: true });

    // Sensitive utterances must be filtered BEFORE writing to history (even past 500 chars)
    await manager.learnFromInteraction({ prompt: "비밀번호는 987654로 로그인해줘" });
    await manager.learnFromInteraction({ prompt: "4111-1111-1111-1111 결제해줘" });
    await manager.learnFromInteraction({
      prompt: `${"가".repeat(600)} sk-proj1234567890abcdef`,
    });
    expect(manager.getHistory()).toEqual([]);

    // Long prompt & steer are compacted to first 250 + "…(중략)…" + last 250 chars
    await manager.learnFromInteraction({
      prompt: `${"가".repeat(300)}${"다".repeat(200)}${"라".repeat(300)}`,
      steers: [`${"나".repeat(300)}${"마".repeat(200)}${"바".repeat(300)}`],
    });
    const cappedEntry = manager.getHistory()[0];
    const expectedCompactedLen =
      HISTORY_EDGE_CHARS * 2 + HISTORY_OMISSION_MARKER.length;
    expect(cappedEntry?.prompt.length).toBe(expectedCompactedLen);
    expect(cappedEntry?.prompt.startsWith("가".repeat(250))).toBe(true);
    expect(cappedEntry?.prompt.includes(HISTORY_OMISSION_MARKER)).toBe(true);
    expect(cappedEntry?.prompt.endsWith("라".repeat(250))).toBe(true);
    expect(cappedEntry?.steers[0]?.length).toBe(expectedCompactedLen);
    expect(cappedEntry?.steers[0]?.includes(HISTORY_OMISSION_MARKER)).toBe(true);
    manager.clear();

    // Persist >50 utterances and verify cap at 50 + 0600 file permissions + survives reload
    for (let i = 1; i <= 55; i++) {
      await manager.learnFromInteraction({ prompt: `작업 요청 ${i}` });
    }
    expect(existsSync(manager.historyPath)).toBe(true);
    expect(statSync(manager.historyPath).mode & 0o777).toBe(0o600);

    const reloaded = new MemoryManager({ baseDir, mockMode: true });
    const history = reloaded.getHistory();
    expect(history.length).toBe(MAX_HISTORY_ENTRIES);
    expect(history[0]?.prompt).toBe("작업 요청 6");
    expect(history[history.length - 1]?.prompt).toBe("작업 요청 55");

    // clear() wipes both MEMORY.md and memory-history.json
    reloaded.setContent("- 브라우저는 Chrome");
    reloaded.clear();
    expect(reloaded.getItems()).toEqual([]);
    expect(reloaded.getHistory()).toEqual([]);
  });

  test("does NOT record history when disabled", async () => {
    const baseDir = createTempDir();
    const manager = new MemoryManager({ baseDir, mockMode: true });

    manager.setEnabled(false);
    const res = await manager.learnFromInteraction({
      prompt: "앞으로 링크는 사파리로 열어줘",
    });
    expect(res.checked).toBe(false);
    expect(res.updated).toBe(false);
    expect(existsSync(manager.historyPath)).toBe(false);
    expect(manager.getHistory()).toEqual([]);
  });

  test("does not wipe existing memory on '맥 메모리 비워줘' or 'forget it'", async () => {
    const baseDir = createTempDir();
    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async () =>
        JSON.stringify({ action: "none", add: [], remove: [] }),
    });
    manager.setContent("- Write concise summaries\n- GitHub uses Chrome");

    await manager.learnFromInteraction({ prompt: "맥 메모리 비워줘" });
    await manager.learnFromInteraction({ prompt: "forget it" });

    expect(manager.getItems()).toEqual([
      "Write concise summaries",
      "GitHub uses Chrome",
    ]);
  });

  test("checks immediately with previous request when user says '아니, 링크는 항상 사파리로 열어'", async () => {
    const baseDir = createTempDir();
    const receivedPrompts: string[] = [];

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async (prompt) => {
        receivedPrompts.push(prompt);
        return JSON.stringify({
          action: "update",
          add: ["링크는 사파리로 열기"],
          remove: [],
        });
      },
    });

    // Normal task first -> should NOT trigger immediate model check
    const r1 = await manager.learnFromInteraction({ prompt: "이 링크 열어줘" });
    expect(r1.checked).toBe(false);
    expect(receivedPrompts.length).toBe(0);

    // Follow-up correction -> triggers immediate check bundled with previous request
    const r2 = await manager.learnFromInteraction({
      prompt: "아니, 링크는 항상 사파리로 열어",
    });
    expect(r2.checked).toBe(true);
    expect(r2.updated).toBe(true);
    expect(r2.added).toEqual(["링크는 사파리로 열기"]);
    expect(receivedPrompts.length).toBe(1);
    expect(receivedPrompts[0]).toContain("이 링크 열어줘");
    expect(receivedPrompts[0]).toContain("아니, 링크는 항상 사파리로 열어");
    expect(manager.getItems()).toEqual(["링크는 사파리로 열기"]);
  });

  test("does not learn Chrome preference when AI picked Chrome 3 times without user mentioning Chrome", async () => {
    const baseDir = createTempDir();
    const receivedPrompts: string[] = [];

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async (prompt) => {
        receivedPrompts.push(prompt);
        // Model only sees user utterances (never AI-chosen actions like Chrome)
        if (/크롬|chrome/i.test(prompt)) {
          return JSON.stringify({
            action: "update",
            add: ["브라우저는 Chrome 사용"],
            remove: [],
          });
        }
        return JSON.stringify({ action: "none", add: [], remove: [] });
      },
    });

    // Run 10 normal tasks where user never mentions Chrome (even if AI used Chrome 3+ times)
    for (let i = 1; i <= BATCH_CHECK_INTERVAL; i++) {
      await manager.learnFromInteraction({ prompt: `뉴스 페이지 ${i} 열어줘` });
    }
    expect(receivedPrompts.length).toBe(1);
    expect(receivedPrompts[0]).not.toContain("Chrome");
    expect(receivedPrompts[0]).not.toContain("크롬");
    expect(manager.getItems()).toEqual([]);
  });

  test("memory deleted in Settings does not reappear from older history on subsequent checks", async () => {
    const baseDir = createTempDir();
    const receivedPrompts: string[] = [];

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async (prompt) => {
        receivedPrompts.push(prompt);
        const historySection = prompt.split("[사용자 발화 이력]")[1] ?? "";
        if (historySection.includes("파이어폭스")) {
          return JSON.stringify({
            action: "update",
            add: ["링크는 파이어폭스로 열기"],
            remove: [],
          });
        }
        return JSON.stringify({ action: "none", add: [], remove: [] });
      },
    });

    // Learn Firefox preference
    await manager.learnFromInteraction({ prompt: "앞으로 링크는 파이어폭스로 열어" });
    expect(manager.getItems()).toEqual(["링크는 파이어폭스로 열기"]);

    // User deletes it in Settings via setContent("")
    manager.setContent("");
    expect(manager.getItems()).toEqual([]);

    // Next 10 unrelated tasks trigger a batch check -> older Firefox history MUST NOT be passed
    receivedPrompts.length = 0;
    for (let i = 1; i <= BATCH_CHECK_INTERVAL; i++) {
      await manager.learnFromInteraction({ prompt: `문서 ${i} 열어줘` });
    }
    expect(receivedPrompts.length).toBe(1);
    const historySection = receivedPrompts[0]!.split("[사용자 발화 이력]")[1] ?? "";
    expect(historySection).not.toContain("파이어폭스");
    expect(manager.getItems()).toEqual([]);
  });

  test("protects against mid-flight race overwrites and reports capacityFull without evicting old items", async () => {
    const baseDir = createTempDir();

    // 1. Race condition: user clears while model is in flight -> stale delta discarded
    let releaseSlow!: (v: string | null) => void;
    const raceManager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: () =>
        new Promise<string | null>((res) => {
          releaseSlow = res;
        }),
    });
    const pending = raceManager.learnFromInteraction({
      prompt: "항상 크롬 써",
    });
    raceManager.clear();
    releaseSlow(
      JSON.stringify({
        action: "update",
        add: ["부활하면 안 되는 기억"],
        remove: [],
      }),
    );
    const raceResult = await pending;
    expect(raceResult.updated).toBe(false);
    expect(raceManager.getItems()).toEqual([]);

    // 2. Full capacity (25 items): never silently evicts existing rules, returns capacityFull: true
    const fullDir = createTempDir();
    const fullManager = new MemoryManager({
      baseDir: fullDir,
      mockMode: false,
      consolidateWithModel: async () =>
        JSON.stringify({
          action: "update",
          add: ["26번째 새 항목"],
          remove: [],
        }),
    });
    const seedLines = Array.from(
      { length: MAX_MEMORY_ITEMS },
      (_, i) => `- 선호 항목 ${i + 1}`,
    ).join("\n");
    fullManager.setContent(seedLines);
    const fullRes = await fullManager.learnFromInteraction({
      prompt: "항상 26번째 새 항목 적용해줘",
    });
    expect(fullRes.capacityFull).toBe(true);
    expect(fullManager.getItems()).toContain("선호 항목 1");
    expect(fullManager.getItems()).not.toContain("26번째 새 항목");
  });

  test("TaskSession executes '파일 저장하고 경로 기억해줘' normally without intercepting and emits 1-line learned caption", async () => {
    const baseDir = createTempDir();
    const sentMessages: CoreToShellMessage[] = [];
    let cliExecutedPrompt = "";

    const memoryManager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async () =>
        JSON.stringify({
          action: "update",
          add: ["파일은 ~/Documents에 저장"],
          remove: [],
        }),
    });

    const config = loadConfig({
      mockMode: false,
      usageFilePath: join(baseDir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: config.usageFilePath,
      warnUsd: config.warnUsd,
      limitUsd: config.limitUsd,
    });

    const session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      memoryManager,
      send: (msg) => {
        sentMessages.push(msg);
        if (msg.type === "capture_screenshot") {
          void session.handleShellMessage({
            type: "screenshot_result",
            requestId: msg.requestId,
            base64Jpeg: "AAAA",
            frameHash: "h-save-1",
            screenWidth: 1440,
            screenHeight: 900,
            activeApp: "TextEdit",
            windowId: "win-1",
          });
        } else if (msg.type === "ax_tree") {
          void session.handleShellMessage({
            type: "ax_tree_result",
            requestId: msg.requestId,
            appName: "TextEdit",
            windowTitle: "Untitled",
            windowId: "win-1",
            truncated: false,
            available: false,
            elements: [],
          });
        }
      },
      getActiveActionSelection: () => ({
        actionProvider: "claude",
        actionModel: "sonnet",
        actionEffort: "low",
        escalationEnabled: false,
        escalationProvider: "claude",
        escalationModel: "sonnet",
        escalationEffort: "low",
      }),
      runExternalTask: async (opts) => {
        cliExecutedPrompt = opts.prompt;
        return { summary: "파일을 저장했습니다.", modelLabel: "Claude · Sonnet (낮음)" };
      },
    });

    await session.handleShellMessage({
      type: "start_task",
      taskId: "save-and-remember-1",
      prompt: "파일 저장하고 경로 기억해줘",
    });

    // Wait briefly for fire-and-forget memory consolidation to finish
    await new Promise((r) => setTimeout(r, 30));

    // Task was NOT intercepted — CLI actually ran the task
    expect(cliExecutedPrompt).toContain("파일 저장하고 경로 기억해줘");
    expect(memoryManager.getItems()).toEqual(["파일은 ~/Documents에 저장"]);

    // Learning MUST stay silent — no extra task_finished caption emitted
    const finishedCaptions = sentMessages
      .filter((m): m is Extract<CoreToShellMessage, { type: "task_finished" }> => m.type === "task_finished")
      .map((m) => m.summary);
    expect(finishedCaptions).toEqual(["파일을 저장했습니다."]);

    // Turning memory OFF must preserve recentTasks ("아까 그거" still works)
    memoryManager.setEnabled(false);
    expect(session.getRecentTasks().length).toBe(1);
    expect(session.formatRecentTasksForLive()).toContain("파일 저장하고 경로 기억해줘");

    // Clearing memory via clearRecentTasks() wipes recentTasks too
    session.clearRecentTasks();
    expect(session.getRecentTasks()).toEqual([]);
    expect(session.formatRecentTasksForLive()).toBe("");
  });

  test("periodic 10-task batch check still runs multiple times across 50 tasks even with a correction every 9 tasks", async () => {
    const baseDir = createTempDir();
    let batchCount = 0;
    let immediateCount = 0;

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async (prompt) => {
        if (prompt.includes("누적된 사용자 발화 이력 전체")) {
          batchCount += 1;
        } else {
          immediateCount += 1;
        }
        return JSON.stringify({ action: "none", add: [], remove: [] });
      },
    });

    for (let i = 1; i <= 50; i++) {
      if (i % 9 === 0) {
        await manager.learnFromInteraction({
          prompt: `작업 ${i}`,
          steers: ["사파리 말고 크롬 써"],
        });
      } else {
        await manager.learnFromInteraction({ prompt: `일반 작업 ${i}` });
      }
    }

    expect(immediateCount).toBeGreaterThanOrEqual(4);
    expect(batchCount).toBe(5);
  });

  test("persists BOTH utterances finished while a model check is already in flight", async () => {
    const baseDir = createTempDir();
    let releaseFirst!: (v: string | null) => void;
    let calls = 0;

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<string | null>((res) => {
            releaseFirst = res;
          });
        }
        return Promise.resolve(JSON.stringify({ action: "none", add: [], remove: [] }));
      },
    });

    // Start an in-flight immediate check
    const firstCheck = manager.learnFromInteraction({
      prompt: "앞으로 사파리로 열어줘",
    });

    // While firstCheck is still in flight, 2 more tasks finish
    await manager.learnFromInteraction({ prompt: "동시 완료 작업 1" });
    await manager.learnFromInteraction({ prompt: "동시 완료 작업 2" });

    releaseFirst(JSON.stringify({ action: "none", add: [], remove: [] }));
    await firstCheck;

    const prompts = manager.getHistory().map((e) => e.prompt);
    expect(prompts).toEqual([
      "앞으로 사파리로 열어줘",
      "동시 완료 작업 1",
      "동시 완료 작업 2",
    ]);
  });

  test("retries failed 10-task batch check after 3 tasks (resetting to 0 on success) and allows deleting the sole remaining memory item", async () => {
    const baseDir = createTempDir();
    let batchAttempts = 0;

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async (prompt) => {
        if (prompt.includes("누적된 사용자 발화 이력 전체")) {
          batchAttempts += 1;
          // Fail on first attempt, succeed on retry
          if (batchAttempts === 1) return null;
          return JSON.stringify({
            action: "update",
            add: ["링크는 사파리로 열기"],
            remove: [],
          });
        }
        // Immediate forget check for sole item
        return JSON.stringify({
          action: "update",
          add: [],
          remove: ["링크는 사파리로 열기"],
        });
      },
    });

    for (let i = 1; i <= BATCH_CHECK_INTERVAL; i++) {
      await manager.learnFromInteraction({ prompt: `반복 작업 ${i}` });
    }
    expect(batchAttempts).toBe(1);
    expect(manager.getItems()).toEqual([]);

    // Backoff: next 2 tasks must NOT retry immediately
    await manager.learnFromInteraction({ prompt: "반복 작업 11" });
    await manager.learnFromInteraction({ prompt: "반복 작업 12" });
    expect(batchAttempts).toBe(1);

    // 3rd task after failure retries the batch check and succeeds
    await manager.learnFromInteraction({ prompt: "반복 작업 13" });
    expect(batchAttempts).toBe(2);
    expect(manager.getItems()).toEqual(["링크는 사파리로 열기"]);

    // Deleting the sole remaining item works when user asks to forget it
    await manager.learnFromInteraction({ prompt: "사파리 기억 잊어줘" });
    expect(manager.getItems()).toEqual([]);
  });

  test("does not throw when history file is unwritable (symlinked)", async () => {
    const baseDir = createTempDir();
    const outside = join(baseDir, "outside.json");
    writeFileSync(outside, "{}", "utf8");
    symlinkSync(outside, join(baseDir, "memory-history.json"));

    const manager = new MemoryManager({ baseDir, mockMode: true });
    const res = await manager.learnFromInteraction({
      prompt: "앞으로 사파리로 열어줘",
    });
    expect(res.updated).toBe(false);
    expect(res.checked).toBe(false);
  });

  test("delayed immediate check analyzes the queued correction task and its preceding request, not later unrelated tasks", async () => {
    const baseDir = createTempDir();
    let releaseFirst!: (v: string | null) => void;
    const receivedPrompts: string[] = [];

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: (prompt) => {
        receivedPrompts.push(prompt);
        if (receivedPrompts.length === 1) {
          return new Promise<string | null>((res) => {
            releaseFirst = res;
          });
        }
        return Promise.resolve(
          JSON.stringify({ action: "none", add: [], remove: [] }),
        );
      },
    });

    // 1. First immediate check stays in flight
    const first = manager.learnFromInteraction({ prompt: "항상 크롬 써" });
    // 2. While in flight, a normal task followed by a correction task and then an unrelated task finish
    await manager.learnFromInteraction({ prompt: "이 링크 열어줘" });
    await manager.learnFromInteraction({
      prompt: "아니, 링크는 사파리로 열어",
      steers: ["사파리 말고 크롬이 아니라 사파리로"],
    });
    await manager.learnFromInteraction({ prompt: "관계없는 이후 작업" });

    releaseFirst(JSON.stringify({ action: "none", add: [], remove: [] }));
    await first;
    // Let the chained delayed check settle
    await new Promise((r) => setTimeout(r, 20));

    expect(receivedPrompts.length).toBe(2);
    const delayedHistory = receivedPrompts[1]!.split("[사용자 발화 이력]")[1] ?? "";
    expect(delayedHistory).toContain("이 링크 열어줘");
    expect(delayedHistory).toContain("아니, 링크는 사파리로 열어");
    expect(delayedHistory).not.toContain("관계없는 이후 작업");
  });

  test("preserves 179-char user rule ending with '전송하지 말 것', rejects >2000-char save, drops >160-char model items, and triggers immediate check for trailing '앞으로 회의록은 항상 노션에'", async () => {
    const baseDir = createTempDir();
    const receivedPrompts: string[] = [];

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async (prompt) => {
        receivedPrompts.push(prompt);
        return JSON.stringify({
          action: "update",
          add: [
            "회의록은 항상 노션에 작성",
            "이것은 모델이 생성한 너무 긴 항목입니다 ".repeat(10), // >160 chars -> must be dropped, never truncated
          ],
          remove: [],
        });
      },
    });

    // 1. 179-char user rule ending with "전송하지 말 것" is saved intact and read back intact
    const suffix = "전송하지 말 것";
    const prefix = "외부 거래처 메일은 반드시 검토 후 임시저장만 하고 ".repeat(5);
    const rule179 = `${prefix}${"가".repeat(179 - prefix.length - suffix.length)}${suffix}`;
    expect(rule179.length).toBe(179);
    expect(rule179.endsWith(suffix)).toBe(true);

    const saved = manager.setContent(rule179);
    expect(saved.tooLong).toBeUndefined();
    expect(saved.items).toEqual([rule179]);
    // Reloading from disk never truncates it either
    const reloaded = new MemoryManager({ baseDir, mockMode: true });
    expect(reloaded.getItems()).toEqual([rule179]);

    // 2. Saving >2,000 chars OR >25 lines refuses to save and preserves existing memory
    const over2000 = Array.from({ length: 22 }, (_, i) => `- ${"가".repeat(95)} ${i}`).join("\n");
    const tooLongSnap = manager.setContent(over2000);
    expect(tooLongSnap.tooLong).toBe(true);
    expect(manager.getItems()).toEqual([rule179]);

    const over25Lines = Array.from({ length: 26 }, (_, i) => `- 짧은 선호 ${i + 1}`).join("\n");
    const tooManyLinesSnap = manager.setContent(over25Lines);
    expect(tooManyLinesSnap.tooLong).toBe(true);
    expect(manager.getItems()).toEqual([rule179]);

    // 2b. Even if MEMORY.md on disk already exceeds 25 lines, learning NEVER drops existing lines; only skips new ones
    const overFileDir = createTempDir();
    const overDiskLines = Array.from({ length: 26 }, (_, i) => `- 기존 규칙 ${i + 1}`);
    writeFileSync(
      join(overFileDir, "MEMORY.md"),
      overDiskLines.join("\n") + "\n",
      "utf8",
    );
    const overFileManager = new MemoryManager({
      baseDir: overFileDir,
      mockMode: false,
      consolidateWithModel: async () =>
        JSON.stringify({
          action: "update",
          add: ["새로 추가하려는 항목"],
          remove: [],
        }),
    });
    const overLearnRes = await overFileManager.learnFromInteraction({
      prompt: "항상 새로 추가하려는 항목 써줘",
    });
    expect(overLearnRes.capacityFull).toBe(true);
    expect(overFileManager.getItems().length).toBe(26);
    expect(overFileManager.getItems()).toContain("기존 규칙 1");
    expect(overFileManager.getItems()).toContain("기존 규칙 26");
    expect(overFileManager.getItems()).not.toContain("새로 추가하려는 항목");

    // 3. Long request (>500 chars) ending with "앞으로 회의록은 항상 노션에" triggers immediate check,
    //    stores head 250 + …(중략)… + tail 250, keeps the trailing cue, and drops >160-char model items without truncating.
    const longPrompt = `${"회의 내용을 정리해 줘. ".repeat(45)}앞으로 회의록은 항상 노션에`;
    expect(longPrompt.length).toBeGreaterThan(MAX_HISTORY_TEXT_CHARS);
    expect(compactHistoryText(longPrompt)).toContain(HISTORY_OMISSION_MARKER);

    const learnRes = await manager.learnFromInteraction({ prompt: longPrompt });
    expect(learnRes.checked).toBe(true);
    expect(receivedPrompts.length).toBe(1);
    expect(receivedPrompts[0]).toContain("앞으로 회의록은 항상 노션에");
    expect(receivedPrompts[0]).toContain(HISTORY_OMISSION_MARKER);
    expect(manager.getItems()).toEqual([rule179, "회의록은 항상 노션에 작성"]);
  });
});

describe("AgyAcpClient concurrent session isolation", () => {
  test("isolates response chunks across overlapping ACP sessions", async () => {
    const dir = createTempDir();
    const fakeAgyPath = join(dir, "fake-agy.mjs");
    const fakeScript = `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let sessSeq = 0;
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { promptCapabilities: { image: true } } } });
  } else if (msg.method === "session/new") {
    sessSeq += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + sessSeq } });
  } else if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt[0]?.text || "";
    const delay = text.includes("SLOW") ? 60 : 15;
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "REPLY:" + text }
          }
        }
      });
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }, delay);
  }
});
`;
    writeFileSync(fakeAgyPath, fakeScript, "utf8");
    chmodSync(fakeAgyPath, 0o755);

    const client = new AgyAcpClient({
      agyBinary: () => fakeAgyPath,
      agyHome: dir,
      workspaceDir: dir,
    });
    const ctrl = new AbortController();
    try {
      const s1 = await client.startSession({ modelId: "gemini-helium-low", signal: ctrl.signal });
      const s2 = await client.startSession({ modelId: "gemini-helium-low", signal: ctrl.signal });
      const [r1, r2] = await Promise.all([
        s1.sendTurn({ text: "SLOW_SCREEN_TASK" }, ctrl.signal),
        s2.sendTurn({ text: "FAST_MEMORY_TASK" }, ctrl.signal),
      ]);
      expect(r1).toBe("REPLY:SLOW_SCREEN_TASK");
      expect(r2).toBe("REPLY:FAST_MEMORY_TASK");
      s1.close();
      s2.close();
    } finally {
      client.dispose();
    }
  });
});

describe("Memory HTTP API", () => {
  test("GET/POST /memory and POST /settings memoryEnabled require auth, report filteredCount, and persist", async () => {
    const baseDir = createTempDir();
    const server = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        usageFilePath: join(baseDir, "usage.json"),
      },
      { providerBaseDir: baseDir },
    );
    runningServers.push(server);

    const baseUrl = `http://${server.host}:${server.port}`;
    const authHeaders = {
      Authorization: `Bearer ${server.authToken}`,
      "Content-Type": "application/json",
    };

    const unauthGet = await fetch(`${baseUrl}/memory`);
    expect(unauthGet.status).toBe(401);
    const unauthPost = await fetch(`${baseUrl}/memory`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "- unauthorized" }),
    });
    expect(unauthPost.status).toBe(401);

    const health1 = (await (
      await fetch(`${baseUrl}/health`, { headers: authHeaders })
    ).json()) as {
      memoryEnabled: boolean;
      memoryCount: number;
    };
    expect(health1.memoryEnabled).toBe(true);
    expect(health1.memoryCount).toBe(0);

    const saveRes = await fetch(`${baseUrl}/memory`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        content: "- 브라우저는 Chrome 우선 사용\n- 비밀번호는 1234\n- 요약은 2줄 이내",
      }),
    });
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as {
      enabled: boolean;
      count: number;
      filteredCount: number;
      items: string[];
    };
    expect(saved.count).toBe(2);
    expect(saved.filteredCount).toBe(1);
    expect(saved.items).toEqual([
      "브라우저는 Chrome 우선 사용",
      "요약은 2줄 이내",
    ]);

    const toggleRes = await fetch(`${baseUrl}/settings`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ memoryEnabled: false }),
    });
    expect(toggleRes.status).toBe(200);
    const toggleBody = (await toggleRes.json()) as { memoryEnabled: boolean };
    expect(toggleBody.memoryEnabled).toBe(false);

    const getRes = await fetch(`${baseUrl}/memory`, { headers: authHeaders });
    expect(getRes.status).toBe(200);
    const snap = (await getRes.json()) as { enabled: boolean; count: number };
    expect(snap.enabled).toBe(false);
    expect(snap.count).toBe(2);

    const clearRes = await fetch(`${baseUrl}/memory`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clear: true, enabled: true }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { enabled: boolean; count: number };
    expect(cleared.enabled).toBe(true);
    expect(cleared.count).toBe(0);
  });
});
