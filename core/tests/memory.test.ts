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
import { startSoftdiveServer, type RunningSoftdiveServer } from "../src/index.ts";
import {
  isSafeMemoryItem,
  MAX_MEMORY_CHARS,
  MAX_MEMORY_ITEMS,
  MemoryManager,
  normalizeMemoryLines,
} from "../src/memory.ts";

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
  test("allows durable preferences including user safety rules and benign app names, while blocking secrets, card numbers, and coords", () => {
    expect(isSafeMemoryItem("브라우저는 Chrome을 우선 사용")).toBe(true);
    expect(isSafeMemoryItem("Prefer Slack over Mail for team updates")).toBe(true);
    expect(isSafeMemoryItem("비밀번호 관리자는 1Password")).toBe(true);
    expect(isSafeMemoryItem("암호화폐는 업비트")).toBe(true);
    expect(isSafeMemoryItem("메일은 내 확인 없이 보내지 말 것")).toBe(true);

    // Secrets / credentials / card numbers (including leading card number!)
    expect(isSafeMemoryItem("OpenAI 키는 sk-proj1234567890abcdef")).toBe(false);
    expect(isSafeMemoryItem("Gemini key AIzaSyB1234567890abcdefghijk")).toBe(false);
    expect(isSafeMemoryItem("GitHub ghp_1234567890abcdefghij")).toBe(false);
    expect(isSafeMemoryItem("Bearer eyJhbGciOiJIUzI1NiJ9.payload")).toBe(false);
    expect(isSafeMemoryItem("회사 비밀번호는 123456")).toBe(false);
    expect(isSafeMemoryItem("my password is hunter2")).toBe(false);
    expect(isSafeMemoryItem("카드 4111-1111-1111-1111")).toBe(false);
    expect(isSafeMemoryItem("4111-1111-1111-1111 법인 결제용")).toBe(false);

    // Volatile screen coordinates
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

describe("MemoryManager persistence, security, and regression checks", () => {
  test("persists MEMORY.md and memory-config.json with 0600 mode, reports filteredCount, and rejects symlinks", () => {
    const baseDir = createTempDir();
    const manager = new MemoryManager({ baseDir, mockMode: true });

    const snap = manager.setContent(
      "- 브라우저는 Chrome 우선 사용\n- 비밀번호는 1234\n- 요약은 간결하게",
    );
    expect(snap.count).toBe(2);
    expect(snap.filteredCount).toBe(1);
    expect(existsSync(manager.memoryPath)).toBe(true);
    expect(statSync(manager.memoryPath).mode & 0o777).toBe(0o600);

    manager.setEnabled(false);
    expect(existsSync(manager.configPath)).toBe(true);
    expect(statSync(manager.configPath).mode & 0o777).toBe(0o600);

    expect(manager.formatForCli()).toBe("");
    expect(manager.formatForLive()).toBe("");
    expect(manager.getItems()).toEqual([
      "브라우저는 Chrome 우선 사용",
      "요약은 간결하게",
    ]);

    manager.setEnabled(true);
    expect(manager.formatForCli()).toContain("브라우저는 Chrome 우선 사용");
    expect(manager.formatForLive()).toContain("브라우저는 Chrome 우선 사용");

    // Symlink attack protection
    const symlinkDir = createTempDir();
    const targetFile = join(symlinkDir, "outside.txt");
    writeFileSync(targetFile, "- injected\n", "utf8");
    symlinkSync(targetFile, join(symlinkDir, "MEMORY.md"));
    const symManager = new MemoryManager({ baseDir: symlinkDir, mockMode: true });
    expect(symManager.getItems()).toEqual([]);
    expect(() => symManager.setContent("- safe item")).toThrow(/symlink/i);
  });

  test("does not intercept compound desktop commands, ignores 'forget it', and saves user safety rules", async () => {
    const baseDir = createTempDir();
    const manager = new MemoryManager({ baseDir, mockMode: true });

    manager.setContent("- Write concise summaries\n- GitHub uses Chrome");

    // Compound tasks & screen references must NOT be intercepted
    expect(
      manager.tryHandleDirectMemoryCommand("김대리한테 메일 보내고 메일 주소 기억해줘").handled,
    ).toBe(false);
    expect(
      manager.tryHandleDirectMemoryCommand("Forget the current tab and open Mail").handled,
    ).toBe(false);
    expect(
      manager.tryHandleDirectMemoryCommand("화면에 있는 이메일 주소 기억해줘").handled,
    ).toBe(false);

    // "forget it" must NOT delete "Write" or "GitHub"
    expect(manager.tryHandleDirectMemoryCommand("forget it").handled).toBe(false);
    await manager.learnFromInteraction({ prompt: "forget it" });
    expect(manager.getItems()).toEqual([
      "Write concise summaries",
      "GitHub uses Chrome",
    ]);

    // User safety rule must be allowed
    const safetyRule = manager.tryHandleDirectMemoryCommand(
      "메일은 내 확인 없이 보내지 말라고 기억해줘",
    );
    expect(safetyRule.handled).toBe(true);
    expect(manager.getItems()).toContain("메일은 내 확인 없이 보내지 말");

    // Suffix remember captures content, never "주세요"
    const rSuffix = await manager.learnFromInteraction({
      prompt: "브라우저는 크롬이라고 기억해 주세요",
    });
    expect(rSuffix.updated).toBe(true);
    expect(manager.getItems()).toContain("브라우저는 크롬");

    // External app / OS memory commands must NOT clear Softdive memory
    expect(
      (await manager.learnFromInteraction({ prompt: "맥 메모리 비워줘" })).updated,
    ).toBe(false);
    expect(
      (
        await manager.learnFromInteraction({
          prompt: "ChatGPT 설정에서 메모리 삭제 버튼 눌러줘",
        })
      ).updated,
    ).toBe(false);

    // One-off commands must NOT be saved
    await manager.learnFromInteraction({ prompt: "앞으로 가기 버튼 눌러줘" });
    await manager.learnFromInteraction({ prompt: "기본 메일 앱 열어줘" });
    expect(manager.getItems().some((i) => i.includes("앞으로 가기"))).toBe(false);
    expect(manager.getItems().some((i) => i.includes("기본 메일"))).toBe(false);

    // Direct forget & clear work on pure memory commands
    const directForget = manager.tryHandleDirectMemoryCommand("크롬 기억 지워줘");
    expect(directForget.handled).toBe(true);
    expect(manager.getItems().some((i) => i.includes("크롬"))).toBe(false);

    const directClear = manager.tryHandleDirectMemoryCommand("기억 초기화해줘");
    expect(directClear.handled).toBe(true);
    expect(manager.getItems()).toEqual([]);
  });

  test("delta consolidation preserves existing items, omits summary, prevents race overwrites, and notifies on full capacity instead of evicting", async () => {
    const baseDir = createTempDir();
    let capturedPrompt = "";

    const manager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async (prompt) => {
        capturedPrompt = prompt;
        return JSON.stringify({
          action: "update",
          add: ["브라우저는 Chrome 우선 사용"],
          remove: [],
        });
      },
    });
    manager.setContent("- 메일은 임시저장만");

    // 1. Delta add preserves existing item without model needing to re-echo it; summary omitted
    const r1 = await manager.learnFromInteraction({
      prompt: "뉴스 열어줘",
      steers: ["사파리 말고 크롬으로 열어"],
      summary: "UNTRUSTED_WEB_PAGE_INJECTION_TEXT",
    });
    expect(r1.updated).toBe(true);
    expect(capturedPrompt).not.toContain("UNTRUSTED_WEB_PAGE_INJECTION_TEXT");
    expect(manager.getItems()).toEqual([
      "메일은 임시저장만",
      "브라우저는 Chrome 우선 사용",
    ]);

    // 2. Empty delta or remove-all-without-add must NOT wipe existing memory
    const emptyLlmManager = new MemoryManager({
      baseDir,
      mockMode: false,
      consolidateWithModel: async () =>
        JSON.stringify({
          action: "update",
          add: [],
          remove: ["메일은 임시저장만", "브라우저는 Chrome 우선 사용"],
        }),
    });
    const rEmpty = await emptyLlmManager.learnFromInteraction({
      prompt: "메일 열어줘",
      steers: ["다른 창 말고 이걸로"],
    });
    expect(rEmpty.updated).toBe(false);
    expect(emptyLlmManager.getItems()).toEqual([
      "메일은 임시저장만",
      "브라우저는 Chrome 우선 사용",
    ]);

    // 3. Race condition: user clears while LLM consolidation is in flight -> stale delta discarded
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
      prompt: "사이트 열어줘",
      steers: ["항상 크롬 써"],
    });
    raceManager.clear();
    expect(raceManager.getItems()).toEqual([]);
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

    // 4. Full capacity (25 items): never silently evicts existing rules, returns explicit notice
    const fullDir = createTempDir();
    const fullManager = new MemoryManager({ baseDir: fullDir, mockMode: true });
    const seedLines = Array.from(
      { length: MAX_MEMORY_ITEMS },
      (_, i) => `- 선호 항목 ${i + 1}`,
    ).join("\n");
    fullManager.setContent(seedLines);
    expect(fullManager.getItemCount()).toBe(MAX_MEMORY_ITEMS);
    const fullResp = fullManager.tryHandleDirectMemoryCommand(
      "기억해 줘: 26번째 새 항목",
    );
    expect(fullResp.handled).toBe(true);
    expect(fullResp.summary).toContain("가득 찼습니다");
    expect(fullManager.getItems()).toContain("선호 항목 1");
    expect(fullManager.getItems()).not.toContain("26번째 새 항목");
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
