import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSoftdiveServer, type RunningSoftdiveServer } from "../src/index.ts";
import {
  isSafeMemoryItem,
  MAX_MEMORY_CHARS,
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
  test("allows durable user preferences and blocks sensitive or coordinate data", () => {
    expect(isSafeMemoryItem("브라우저는 Chrome을 우선 사용")).toBe(true);
    expect(isSafeMemoryItem("Prefer Slack over Mail for team updates")).toBe(true);

    // Secrets / credentials
    expect(isSafeMemoryItem("OpenAI 키는 sk-proj1234567890abcdef")).toBe(false);
    expect(isSafeMemoryItem("Gemini key AIzaSyB1234567890abcdefghijk")).toBe(false);
    expect(isSafeMemoryItem("GitHub ghp_1234567890abcdefghij")).toBe(false);
    expect(isSafeMemoryItem("Bearer eyJhbGciOiJIUzI1NiJ9.payload")).toBe(false);
    expect(isSafeMemoryItem("회사 비밀번호는 123456")).toBe(false);
    expect(isSafeMemoryItem("my password is hunter2")).toBe(false);
    expect(isSafeMemoryItem("카드 4111-1111-1111-1111")).toBe(false);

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

describe("MemoryManager persistence, security, and self-management", () => {
  test("persists MEMORY.md and memory-config.json with 0600 mode and rejects symlinks", () => {
    const baseDir = createTempDir();
    const manager = new MemoryManager({ baseDir, mockMode: true });

    const snap = manager.setContent("- 브라우저는 Chrome 우선 사용\n- 요약은 간결하게");
    expect(snap.count).toBe(2);
    expect(existsSync(manager.memoryPath)).toBe(true);
    expect(statSync(manager.memoryPath).mode & 0o777).toBe(0o600);

    manager.setEnabled(false);
    expect(existsSync(manager.configPath)).toBe(true);
    expect(statSync(manager.configPath).mode & 0o777).toBe(0o600);

    // Disabled state suppresses prompt injection but preserves MEMORY.md on disk
    expect(manager.formatForCli()).toBe("");
    expect(manager.formatForLive()).toBe("");
    expect(manager.getItems()).toEqual([
      "브라우저는 Chrome 우선 사용",
      "요약은 간결하게",
    ]);

    // Re-enabling restores prompt injection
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

  test("learns from explicit remember, steer corrections, forget, and clear", async () => {
    const baseDir = createTempDir();
    const manager = new MemoryManager({ baseDir, mockMode: true });

    const r1 = await manager.learnFromInteraction({
      prompt: "기억해 줘: 브라우저는 크롬 우선 사용",
      summary: "완료했습니다.",
    });
    expect(r1.updated).toBe(true);
    expect(manager.getItems()).toContain("브라우저는 크롬 우선 사용");

    const r2 = await manager.learnFromInteraction({
      prompt: "깃허브 열어줘",
      steers: ["사파리 말고 크롬으로 열어"],
      summary: "크롬에서 GitHub를 열었습니다.",
    });
    expect(r2.updated).toBe(true);
    expect(manager.getItems().some((i) => i.includes("사파리 말고 크롬으로 열어"))).toBe(true);

    // When disabled, learning is a no-op
    manager.setEnabled(false);
    const rDisabled = await manager.learnFromInteraction({
      prompt: "기억해 줘: 다크 모드 선호",
    });
    expect(rDisabled.updated).toBe(false);
    expect(manager.getItems().some((i) => i.includes("다크 모드"))).toBe(false);

    // Re-enable and test forget + clear
    manager.setEnabled(true);
    const rForget = await manager.learnFromInteraction({
      prompt: "사파리 기억 지워줘",
    });
    expect(rForget.updated).toBe(true);
    expect(manager.getItems().some((i) => i.includes("사파리"))).toBe(false);

    const rClear = await manager.learnFromInteraction({
      prompt: "메모리 초기화해줘",
    });
    expect(rClear.updated).toBe(true);
    expect(manager.getItems()).toEqual([]);
  });
});

describe("Memory HTTP API", () => {
  test("GET/POST /memory and POST /settings memoryEnabled require auth and persist", async () => {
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

    // Unauthenticated requests are rejected
    const unauthGet = await fetch(`${baseUrl}/memory`);
    expect(unauthGet.status).toBe(401);
    const unauthPost = await fetch(`${baseUrl}/memory`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "- unauthorized" }),
    });
    expect(unauthPost.status).toBe(401);

    // Health reflects initial enabled state and count 0
    const health1 = (await (
      await fetch(`${baseUrl}/health`, { headers: authHeaders })
    ).json()) as {
      memoryEnabled: boolean;
      memoryCount: number;
    };
    expect(health1.memoryEnabled).toBe(true);
    expect(health1.memoryCount).toBe(0);

    // Save memory via POST /memory (unsafe line filtered out)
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
      items: string[];
    };
    expect(saved.count).toBe(2);
    expect(saved.items).toEqual([
      "브라우저는 Chrome 우선 사용",
      "요약은 2줄 이내",
    ]);

    // Toggle off via POST /settings
    const toggleRes = await fetch(`${baseUrl}/settings`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ memoryEnabled: false }),
    });
    expect(toggleRes.status).toBe(200);
    const toggleBody = (await toggleRes.json()) as { memoryEnabled: boolean };
    expect(toggleBody.memoryEnabled).toBe(false);

    // GET /memory still returns preserved items with enabled=false
    const getRes = await fetch(`${baseUrl}/memory`, { headers: authHeaders });
    expect(getRes.status).toBe(200);
    const snap = (await getRes.json()) as { enabled: boolean; count: number };
    expect(snap.enabled).toBe(false);
    expect(snap.count).toBe(2);

    // Clear via POST /memory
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
