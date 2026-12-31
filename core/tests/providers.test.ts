import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetTracker } from "../src/budget.ts";
import {
  clampEffortForModel,
  CliTaskRunner,
  DEFAULT_MAX_SESSION_LOG_BYTES,
  PROVIDER_MODEL_CATALOG,
  ProviderManager,
  pruneAgySessionLogs,
  pruneClaudeSessionLogs,
  resolveCliModelInvocation,
  resolveProviderLabel,
  SOFTDIVE_CLI_SYSTEM_PROMPT,
  type ProviderSelection,
} from "../src/cli-runner.ts";
import { loadConfig } from "../src/config.ts";
import { MockComputerUseProvider } from "../src/gemini.ts";
import { startSoftdiveServer } from "../src/index.ts";
import { handleMcpRequest, SOFTDIVE_MCP_TOOLS } from "../src/mcp-bridge.ts";
import type { CoreToShellMessage } from "../src/protocol.ts";
import { AgyAcpClient, type AcpLiveSession } from "../src/acp-client.ts";
import { buildCliTaskPrompt, parseAcpDirectTurn, TaskSession } from "../src/session.ts";
import { initIsolatedHomes } from "../src/setup.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "softdive-prov-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ProviderManager & separated model/effort catalog", () => {
  test("deduplicates base models and includes subscription Antigravity/Claude models (without paid gemini_api)", () => {
    expect(Object.keys(PROVIDER_MODEL_CATALOG)).toEqual(["antigravity", "claude"]);
    for (const models of Object.values(PROVIDER_MODEL_CATALOG)) {
      const seenIds = new Set<string>();
      for (const m of models) {
        expect(seenIds.has(m.id)).toBe(false);
        seenIds.add(m.id);
        expect(m.id).not.toMatch(/-(low|medium|high|xhigh)$/);
        expect(m.supportedEfforts.length).toBeGreaterThanOrEqual(3);
      }
    }
    expect(PROVIDER_MODEL_CATALOG.antigravity.some((m) => m.id === "gemini-4-hydrogen")).toBe(true);
    expect(PROVIDER_MODEL_CATALOG.antigravity.some((m) => m.id.startsWith("claude-"))).toBe(false);
    expect(PROVIDER_MODEL_CATALOG.claude.map((m) => m.label)).toEqual([
      "Claude Sonnet 5.6",
      "Claude Haiku 5.5",
      "Claude Opus 5.6",
    ]);
    expect(resolveProviderLabel("antigravity", "gemini-helium", "low")).toBe(
      "AGY · Gemini Helium (Low)",
    );
    expect(resolveProviderLabel("antigravity", "gemini-4-hydrogen", "medium")).toBe(
      "AGY · Gemini Hydrogen (Medium)",
    );
    expect(resolveProviderLabel("claude", "sonnet", "high")).toBe(
      "Claude · Claude Sonnet 5.6 (High)",
    );
  });

  test("clamps unsupported effort and resolves CLI invocations accurately", () => {
    expect(clampEffortForModel("antigravity", "gemini-helium", "xhigh")).toBe("xhigh");
    expect(clampEffortForModel("antigravity", "gemini-4-hydrogen", "xhigh")).toBe("xhigh");
    expect(clampEffortForModel("antigravity", "gemini-4-carbon", "xhigh")).toBe("high");
    expect(clampEffortForModel("claude", "sonnet", "xhigh")).toBe("high");

    expect(resolveCliModelInvocation("antigravity", "gemini-helium", "low")).toEqual({
      modelArg: "gemini-helium-low",
    });
    expect(resolveCliModelInvocation("antigravity", "gemini-4-hydrogen", "medium")).toEqual({
      modelArg: "gemini-4-hydrogen-medium",
    });
    expect(resolveCliModelInvocation("antigravity", "gemini-4-carbon", "xhigh")).toEqual({
      modelArg: "gemini-4-carbon-high",
    });
    expect(resolveCliModelInvocation("claude", "sonnet", "medium")).toEqual({
      modelArg: "sonnet",
      effortArg: "medium",
    });
  });

  test("migrates legacy suffixed model IDs and clamps effort on model switch", () => {
    const dir = makeTmpDir();
    writeFileSync(
      join(dir, "provider-settings.json"),
      JSON.stringify({
        actionProvider: "antigravity",
        actionModel: "gemini-helium-medium",
        escalationProvider: "antigravity",
        escalationModel: "gemini-4-carbon-high",
      }),
      "utf8",
    );
    const mgr = new ProviderManager({ baseDir: dir, mockMode: true });
    expect(mgr.getSelection()).toEqual({
      actionProvider: "antigravity",
      actionModel: "gemini-helium",
      actionEffort: "medium",
      escalationEnabled: false,
      escalationProvider: "antigravity",
      escalationModel: "gemini-helium",
      escalationEffort: "medium",
    });

    // Fresh default selection uses Gemini Helium + medium effort (single model)
    const freshMgr = new ProviderManager({ baseDir: makeTmpDir(), mockMode: true });
    expect(freshMgr.getSelection()).toEqual({
      actionProvider: "antigravity",
      actionModel: "gemini-helium",
      actionEffort: "medium",
      escalationEnabled: false,
      escalationProvider: "antigravity",
      escalationModel: "gemini-helium",
      escalationEffort: "medium",
    });

    // Adding Claude as first provider selects Claude Sonnet + medium effort
    const freshClaudeMgr = new ProviderManager({ baseDir: makeTmpDir(), mockMode: true });
    const addedClaude = freshClaudeMgr.addProvider("claude");
    expect(addedClaude.selection).toEqual({
      actionProvider: "claude",
      actionModel: "sonnet",
      actionEffort: "medium",
      escalationEnabled: false,
      escalationProvider: "claude",
      escalationModel: "sonnet",
      escalationEffort: "medium",
    });

    // Catalog badges show "추천" ONLY on default models (gemini-helium, sonnet)
    expect(
      PROVIDER_MODEL_CATALOG.antigravity
        .filter((m) => m.badge !== undefined)
        .map((m) => [m.id, m.badge]),
    ).toEqual([["gemini-helium", "추천"]]);
    expect(
      PROVIDER_MODEL_CATALOG.claude
        .filter((m) => m.badge !== undefined)
        .map((m) => [m.id, m.badge]),
    ).toEqual([["sonnet", "추천"]]);

    // Set xhigh on Helium, then switch to Carbon -> clamps automatically to high
    mgr.select({ actionEffort: "xhigh" });
    expect(mgr.getSelection().actionEffort).toBe("xhigh");

    const switched = mgr.select({ actionModel: "gemini-4-carbon" });
    expect(switched.actionModel).toBe("gemini-4-carbon");
    expect(switched.actionEffort).toBe("high");

    const reloaded = new ProviderManager({ baseDir: dir, mockMode: true });
    expect(reloaded.getSelection().actionEffort).toBe("high");
  });

  test("writes isolated agy and claude mcp_config.json with ONLY softdive MCP", () => {
    const dir = makeTmpDir();
    const mgr = new ProviderManager({ baseDir: dir, mockMode: true });
    mgr.ensureIsolatedHomes("http://127.0.0.1:4789", "/tmp/mcp-bridge.ts");

    const agyMcp = JSON.parse(
      readFileSync(join(mgr.agyHome, ".gemini/config/mcp_config.json"), "utf8"),
    ) as { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> };
    expect(Object.keys(agyMcp.mcpServers)).toEqual(["softdive"]);
    expect(agyMcp.mcpServers.softdive.args).toEqual(["/tmp/mcp-bridge.ts"]);
    expect(agyMcp.mcpServers.softdive.env.SOFTDIVE_CORE_URL).toBe("http://127.0.0.1:4789");

    const claudeMcp = JSON.parse(
      readFileSync(mgr.claudeMcpConfigPath, "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(claudeMcp.mcpServers)).toEqual(["softdive"]);
  });
});

describe("Single-model stability (no mid-task escalation restart)", () => {
  test("never aborts or switches models on 2 unchanged frames and returns in-place recovery hint", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });

    const selection: ProviderSelection = {
      actionProvider: "antigravity",
      actionModel: "gemini-helium",
      actionEffort: "high",
      escalationEnabled: true,
      escalationProvider: "claude",
      escalationModel: "opus",
      escalationEffort: "high",
    };

    const calls: Array<{ provider: string; model: string; effort: string; prompt: string }> = [];
    const sent: CoreToShellMessage[] = [];
    let session!: TaskSession;
    const batchSummaries: string[] = [];

    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      getActiveActionSelection: () => selection,
      send: (msg) => {
        sent.push(msg);
        if (msg.type === "execute_action") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        } else if (msg.type === "capture_screenshot") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "AAAA",
              frameHash: "same-hash",
              activeApp: "Finder",
              windowId: "w1",
              screenWidth: 1440,
              screenHeight: 900,
            }),
          );
        }
      },
      runExternalTask: async ({ provider, model, effort, prompt, signal }) => {
        calls.push({ provider, model, effort, prompt });
        const r1 = await session.mcpExecuteActionBatch([{ action: "click", x: 100, y: 100, intent: "버튼1" }]);
        const r2 = await session.mcpExecuteActionBatch([{ action: "click", x: 100, y: 100, intent: "버튼2" }]);
        const r3 = await session.mcpExecuteActionBatch([{ action: "click", x: 100, y: 100, intent: "버튼3" }]);
        batchSummaries.push(r1.summary, r2.summary, r3.summary);
        expect(signal.aborted).toBe(false);
        return { summary: "단일 모델 완료", modelLabel: "AGY · Helium (High)" };
      },
    });

    await session.startTask("single-model-hint", "설정 창 확인");

    expect(calls.length).toBe(1);
    expect(calls[0]!.provider).toBe("antigravity");
    expect(calls[0]!.model).toBe("gemini-helium");
    expect(calls[0]!.effort).toBe("high");
    expect(batchSummaries[2]).toContain("Hint: screen has not changed for 2 consecutive batches");

    const finished = sent.find((m) => m.type === "task_finished") as
      | Extract<CoreToShellMessage, { type: "task_finished" }>
      | undefined;
    expect(finished?.status).toBe("completed");
    expect(finished?.summary).toBe("단일 모델 완료");
  });
});

describe("MCP bridge steeringNote passthrough", () => {
  test("appends steeringNote to screen_observe, screen_act, and browser_dom_act text output", async () => {
    const note = "[사용자 실시간 수정 지시 — 최우선 반영]\n- 빨간 걸로 바꿔줘";
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/mcp/observe")) {
        return Response.json({ ok: true, activeApp: "Safari", screenWidth: 1440, screenHeight: 900, steeringNote: note });
      }
      if (url.endsWith("/mcp/act")) {
        return Response.json({ ok: true, executed: 0, total: 1, summary: "Skipped stale action batch", base64Jpeg: "AAAA", steeringNote: note });
      }
      return Response.json({ ok: true, summary: "DOM snapshot: test", domText: "ref=1", steeringNote: note });
    }) as unknown as typeof fetch;

    const obs = await handleMcpRequest(
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "screen_observe", arguments: {} } },
      "http://127.0.0.1:4789",
      mockFetch,
    );
    expect((obs?.result as { content: Array<{ text?: string }> }).content[0]?.text).toContain(note);

    const act = await handleMcpRequest(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "screen_act", arguments: { actions: [] } } },
      "http://127.0.0.1:4789",
      mockFetch,
    );
    expect((act?.result as { content: Array<{ text?: string }> }).content[0]?.text).toContain(note);

    const dom = await handleMcpRequest(
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "browser_dom_act", arguments: { mode: "snapshot" } } },
      "http://127.0.0.1:4789",
      mockFetch,
    );
    expect((dom?.result as { content: Array<{ text?: string }> }).content[0]?.text).toContain(note);
  });
});

describe("MCP bridge JSON-RPC protocol", () => {
  test("handles initialize, notifications, ping, and tools/list", async () => {
    const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, "http://127.0.0.1:4789");
    expect(init?.result).toMatchObject({
      protocolVersion: "2024-11-05",
      serverInfo: { name: "softdive-mcp" },
    });

    const notif = await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, "http://127.0.0.1:4789");
    expect(notif).toBeNull();

    const ping = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "ping" }, "http://127.0.0.1:4789");
    expect(ping?.result).toEqual({});

    const list = await handleMcpRequest({ jsonrpc: "2.0", id: 3, method: "tools/list" }, "http://127.0.0.1:4789");
    const tools = (list?.result as { tools: typeof SOFTDIVE_MCP_TOOLS }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "screen_observe",
      "screen_act",
      "browser_dom_act",
      "screen_annotate",
    ]);
  });

  test("forwards screen_observe, screen_act, and browser_dom_act to Core endpoints", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      if (url.endsWith("/mcp/observe")) {
        return Response.json({
          ok: true,
          activeApp: "Google Chrome",
          screenWidth: 1440,
          screenHeight: 900,
          base64Jpeg: "AAAA",
          domText: "[DOM] ok",
        });
      }
      if (url.endsWith("/mcp/act")) {
        return Response.json({
          ok: true,
          executed: 1,
          total: 1,
          summary: "Executed 1/1: click",
          base64Jpeg: "BBBB",
        });
      }
      return Response.json({
        ok: true,
        summary: "DOM executed 1/1",
        collectedText: "hello",
        domText: "[DOM] after",
      });
    }) as typeof fetch;

    const obs = await handleMcpRequest(
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "screen_observe", arguments: { preferDom: false } } },
      "http://127.0.0.1:4789",
      fakeFetch,
    );
    const obsContent = (obs?.result as { content: Array<{ type: string; data?: string; mimeType?: string; text?: string }> }).content;
    expect(obsContent.length).toBe(2);
    expect(obsContent[0].text).toContain("Google Chrome");
    expect(obsContent[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/jpeg" });

    const act = await handleMcpRequest(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "screen_act", arguments: { actions: [{ action: "click", x: 500, y: 500 }] } } },
      "http://127.0.0.1:4789",
      fakeFetch,
    );
    const actContent = (act?.result as { content: Array<{ type: string; data?: string; mimeType?: string; text?: string }> }).content;
    expect(actContent[0].text).toContain("Executed 1/1");
    expect(actContent[1]).toEqual({ type: "image", data: "BBBB", mimeType: "image/jpeg" });

    const dom = await handleMcpRequest(
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "browser_dom_act", arguments: { mode: "act", actions: [{ op: "click", ref: "@1", intent: "클릭" }] } } },
      "http://127.0.0.1:4789",
      fakeFetch,
    );
    const domContent = (dom?.result as { content: Array<{ type: string; text?: string }> }).content;
    expect(domContent[0].text).toContain("DOM executed 1/1");
    expect(domContent[0].text).toContain("hello");
    expect(calls.length).toBe(3);

    await handleMcpRequest(
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "browser_dom_act", arguments: { actions: [{ op: "click", ref: "@1", intent: "클릭" }] } } },
      "http://127.0.0.1:4789",
      fakeFetch,
    );
    expect(calls.at(-1)?.body.mode).not.toBe("snapshot");
  });

  test("marks a partly failed browser_dom_act in the text when its screenshot rules out isError", async () => {
    const callDomAct = async (response: Record<string, unknown>) => {
      const res = await handleMcpRequest(
        { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "browser_dom_act", arguments: { mode: "act", actions: [] } } },
        "http://127.0.0.1:4789",
        (async () => Response.json(response)) as unknown as typeof fetch,
      );
      return res?.result as { isError: boolean; content: Array<{ type: string; text?: string }> };
    };
    const partial = await callDomAct({ ok: false, error: "it moved", summary: "AX partial 1/2", base64Jpeg: "AAAA" });
    expect(partial.isError).toBe(false);
    expect(partial.content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(partial.content[0]!.text).toStartWith("ERROR: it moved");
    expect((await callDomAct({ ok: false, error: "denied" })).isError).toBe(true);
  });
});

describe("Core provider endpoints & local security", () => {
  test("serves GET /providers and /health with separated model & effort fields and rejects cross-origin preflight", async () => {
    const dir = makeTmpDir();
    const srv = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        usageFilePath: join(dir, "usage.json"),
      },
      { providerBaseDir: dir },
    );
    const authHeaders = { Authorization: `Bearer ${srv.authToken}` };
    try {
      const optRes = await fetch(`http://${srv.host}:${srv.port}/providers`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.com" },
      });
      expect(optRes.status).toBe(403);
      expect(optRes.headers.get("access-control-allow-origin")).toBeNull();

      const healthRes = await fetch(`http://${srv.host}:${srv.port}/health`, {
        headers: authHeaders,
      });
      const health = (await healthRes.json()) as {
        actionProvider: string;
        actionModel: string;
        actionEffort: string;
        escalationEnabled: boolean;
        escalationProvider: string;
        escalationModel: string;
        escalationEffort: string;
      };
      expect(["antigravity", "claude"]).toContain(health.actionProvider);
      expect(typeof health.actionModel).toBe("string");
      expect(["low", "medium", "high", "xhigh"]).toContain(health.actionEffort);
      expect(["low", "medium", "high", "xhigh"]).toContain(health.escalationEffort);

      const provRes = await fetch(`http://${srv.host}:${srv.port}/providers`, {
        headers: authHeaders,
      });
      const prov = (await provRes.json()) as {
        ok: boolean;
        enabledProviders: string[];
        providers: Array<{ id: string; enabled: boolean; models: Array<{ id: string; supportedEfforts: string[] }> }>;
      };
      expect(prov.ok).toBe(true);
      expect(Array.isArray(prov.enabledProviders)).toBe(true);
      expect(prov.providers.map((p) => p.id)).toEqual(["antigravity", "claude"]);
      expect(typeof prov.providers[0]!.enabled).toBe("boolean");
      expect(Array.isArray(prov.providers[0]!.models[0]!.supportedEfforts)).toBe(true);

      // Invalid provider returns 400
      const badAdd = await fetch(`http://${srv.host}:${srv.port}/providers/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ provider: "invalid" }),
      });
      expect(badAdd.status).toBe(400);

      const badRem = await fetch(`http://${srv.host}:${srv.port}/providers/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ provider: "invalid" }),
      });
      expect(badRem.status).toBe(400);

      // Add Claude and remove Antigravity via HTTP endpoints
      const addRes = await fetch(`http://${srv.host}:${srv.port}/providers/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ provider: "claude", startLogin: false }),
      });
      const added = (await addRes.json()) as {
        ok: boolean;
        enabledProviders: string[];
        providers: Array<{ id: string; enabled: boolean }>;
      };
      expect(addRes.status).toBe(200);
      expect(added.ok).toBe(true);
      expect(added.enabledProviders).toContain("claude");
      expect(added.providers.find((p) => p.id === "claude")?.enabled).toBe(true);

      const remRes = await fetch(`http://${srv.host}:${srv.port}/providers/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ provider: "antigravity" }),
      });
      const removed = (await remRes.json()) as {
        ok: boolean;
        enabledProviders: string[];
        selection: { actionProvider: string };
      };
      expect(remRes.status).toBe(200);
      expect(removed.ok).toBe(true);
      expect(removed.enabledProviders).toEqual(["claude"]);
      expect(removed.selection.actionProvider).toBe("claude");
    } finally {
      srv.stop();
    }
  });
});

describe("local server security", () => {
  test("requires Bearer token on all HTTP endpoints and blocks cross-origin, CSRF, and DNS rebinding", async () => {
    const dir = makeTmpDir();
    const srv = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        usageFilePath: join(dir, "usage.json"),
      },
      { providerBaseDir: dir },
    );
    const base = `http://${srv.host}:${srv.port}`;
    const validAuth = { Authorization: `Bearer ${srv.authToken}` };

    try {
      const protectedRoutes: Array<[string, string]> = [
        ["GET", "/health"],
        ["GET", "/providers"],
        ["POST", "/settings"],
        ["POST", "/mcp/observe"],
        ["POST", "/mcp/act"],
        ["POST", "/mcp/dom_act"],
        ["POST", "/mcp/annotate"],
        ["POST", "/trigger"],
      ];
      for (const [method, path] of protectedRoutes) {
        const missing = await fetch(`${base}${path}`, {
          method,
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(missing.status).toBe(401);
        expect(missing.headers.get("access-control-allow-origin")).toBeNull();

        const wrong = await fetch(`${base}${path}`, {
          method,
          headers: { Authorization: "Bearer wrong-token" },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(wrong.status).toBe(401);
      }

      for (const badOrigin of ["https://evil.com", "http://localhost:3000", "null"]) {
        const res = await fetch(`${base}/mcp/observe`, {
          method: "POST",
          headers: {
            ...validAuth,
            Origin: badOrigin,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        expect(res.status).toBe(403);
        expect(res.headers.get("access-control-allow-origin")).toBeNull();
      }

      for (const path of ["/mcp/act", "/trigger"]) {
        const csrfRes = await fetch(`${base}${path}`, {
          method: "POST",
          headers: {
            Origin: "https://evil.com",
            "Content-Type": "text/plain",
          },
          body: JSON.stringify({ prompt: "evil" }),
        });
        expect(csrfRes.status).toBe(403);
      }

      const rebindRes = await fetch(`${base}/health`, {
        headers: {
          ...validAuth,
          Host: "evil.com:4789",
        },
      });
      expect(rebindRes.status).toBe(403);

      const okRes = await fetch(`${base}/health`, { headers: validAuth });
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      srv.stop();
    }
  });

  test("disables dev/benchmark endpoints by default unless devEndpointsEnabled is true", async () => {
    const dir = makeTmpDir();
    const srvOff = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        usageFilePath: join(dir, "usage-off.json"),
      },
      { providerBaseDir: dir },
    );
    const baseOff = `http://${srvOff.host}:${srvOff.port}`;
    const authOff = { Authorization: `Bearer ${srvOff.authToken}` };

    try {
      const devRoutes: Array<[string, string]> = [
        ["POST", "/trigger"],
        ["POST", "/preview"],
        ["GET", "/bench"],
        ["GET", "/voice"],
        ["GET", "/bench-report"],
        ["POST", "/bench-report"],
      ];
      for (const [method, path] of devRoutes) {
        const res = await fetch(`${baseOff}${path}`, {
          method,
          headers: authOff,
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(res.status).toBe(404);
      }

      for (const path of ["/bench", "/voice"]) {
        const qRes = await fetch(`${baseOff}${path}?token=${srvOff.authToken}`);
        expect(qRes.status).toBe(401);
      }
    } finally {
      srvOff.stop();
    }

    const srvOn = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        devEndpointsEnabled: true,
        usageFilePath: join(dir, "usage-on.json"),
      },
      { providerBaseDir: dir },
    );
    const baseOn = `http://${srvOn.host}:${srvOn.port}`;
    const authOn = { Authorization: `Bearer ${srvOn.authToken}` };

    try {
      expect((await fetch(`${baseOn}/bench`, { headers: authOn })).status).toBe(200);
      expect((await fetch(`${baseOn}/voice`, { headers: authOn })).status).toBe(200);
    } finally {
      srvOn.stop();
    }
  });

  test("warmAuthCache deduplicates concurrent getProvidersSnapshot calls and caches auth status", async () => {
    const dir = makeTmpDir();
    const agyBin = join(dir, "fake-agy.sh");
    const claudeBin = join(dir, "fake-claude.sh");
    const agyCountFile = join(dir, "agy.count");
    const claudeCountFile = join(dir, "claude.count");

    writeFileSync(
      agyBin,
      `#!/bin/sh\necho x >> "${agyCountFile}"\nsleep 0.08\necho "user@example.com"\nexit 0\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      claudeBin,
      `#!/bin/sh\necho x >> "${claudeCountFile}"\nsleep 0.08\necho '{"loggedIn":true,"email":"claude@example.com"}'\nexit 0\n`,
      { mode: 0o755 },
    );

    const pm = new ProviderManager({
      baseDir: dir,
      userHome: dir,
      mockMode: false,
      agyBinary: agyBin,
      claudeBinary: claudeBin,
    });
    const cfg = loadConfig({ mockMode: false, apiKey: "test-key" });

    pm.warmAuthCache();
    const [s1, s2] = await Promise.all([
      pm.getProvidersSnapshot(cfg, false),
      pm.getProvidersSnapshot(cfg, false),
    ]);
    const s3 = await pm.getProvidersSnapshot(cfg, false);

    expect(s1.providers.find((p) => p.id === "antigravity")?.loggedIn).toBe(true);
    expect(s1.providers.find((p) => p.id === "claude")?.loggedIn).toBe(true);
    expect(s2.providers.find((p) => p.id === "antigravity")?.accountLabel).toBe("user@example.com");
    expect(s3.providers.find((p) => p.id === "claude")?.accountLabel).toBe("claude@example.com");

    const agyCalls = readFileSync(agyCountFile, "utf8").trim().split("\n").filter(Boolean).length;
    const claudeCalls = readFileSync(claudeCountFile, "utf8").trim().split("\n").filter(Boolean).length;
    expect(agyCalls).toBe(1);
    expect(claudeCalls).toBe(1);
  });

  test("rejects unauthenticated and cross-origin WebSocket upgrades", async () => {
    const dir = makeTmpDir();
    const srv = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        usageFilePath: join(dir, "usage.json"),
      },
      { providerBaseDir: dir },
    );

    const expectWsRejected = async (url: string, headers?: Record<string, string>) => {
      const rejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(url, headers ? { headers } as never : undefined);
        const timer = setTimeout(() => {
          ws.close();
          resolve(false);
        }, 1500);
        ws.onopen = () => {
          clearTimeout(timer);
          ws.close();
          resolve(false);
        };
        ws.onerror = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      expect(rejected).toBe(true);
    };

    try {
      await expectWsRejected(`ws://${srv.host}:${srv.port}`);
      await expectWsRejected(`ws://${srv.host}:${srv.port}/live`);
      await expectWsRejected(`ws://${srv.host}:${srv.port}/live?token=bad`);
      await expectWsRejected(`ws://${srv.host}:${srv.port}/live?token=${srv.authToken}`, {
        Origin: "https://evil.com",
      });
    } finally {
      srv.stop();
    }
  });

  test("handleMcpRequest forwards Authorization Bearer token to Core endpoints", async () => {
    const seenAuth: string[] = [];
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get("authorization") ?? "");
      return Response.json({ ok: true, activeApp: "Safari", screenWidth: 1440, screenHeight: 900 });
    }) as typeof fetch;

    for (const [name, args] of [
      ["screen_observe", {}],
      ["screen_act", { actions: [{ action: "click", x: 100, y: 100 }] }],
      ["browser_dom_act", { mode: "snapshot" }],
      ["screen_annotate", { shapes: [{ kind: "rect", x: 10, y: 10, width: 20, height: 20 }] }],
    ] as const) {
      await handleMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        "http://127.0.0.1:4789",
        fakeFetch,
        "secret-test-token",
      );
    }

    expect(seenAuth).toEqual([
      "Bearer secret-test-token",
      "Bearer secret-test-token",
      "Bearer secret-test-token",
      "Bearer secret-test-token",
    ]);
  });
});

describe("enabledProviders persistence & fallback", () => {
  test("computes default enabledProviders from login state or actionProvider", () => {
    const dir = makeTmpDir();
    const mgr = new ProviderManager({ baseDir: dir, mockMode: true });
    expect(mgr.getEnabledProviders({ antigravity: true, claude: false })).toEqual(["antigravity"]);
    expect(mgr.getEnabledProviders({ antigravity: false, claude: true })).toEqual(["claude"]);
    expect(mgr.getEnabledProviders({ antigravity: true, claude: true })).toEqual([
      "antigravity",
      "claude",
    ]);
    expect(mgr.getEnabledProviders({ antigravity: false, claude: false })).toEqual([]);
  });

  test("addProvider persists across reload and removeProvider falls back cleanly", () => {
    const dir = makeTmpDir();
    const mgr = new ProviderManager({ baseDir: dir, mockMode: true });

    const afterAdd = mgr.addProvider("claude", { antigravity: true, claude: false });
    expect(afterAdd.enabledProviders).toEqual(["antigravity", "claude"]);

    const reloaded = new ProviderManager({ baseDir: dir, mockMode: true });
    expect(reloaded.getEnabledProviders()).toEqual(["antigravity", "claude"]);

    // Removing active antigravity falls back to claude while keeping single-model mode (escalationEnabled=false)
    const afterRemoveAgy = reloaded.removeProvider("antigravity");
    expect(afterRemoveAgy.enabledProviders).toEqual(["claude"]);
    expect(afterRemoveAgy.selection.actionProvider).toBe("claude");
    expect(afterRemoveAgy.selection.escalationProvider).toBe("claude");
    expect(afterRemoveAgy.selection.escalationEnabled).toBe(false);

    // Removing last remaining provider leaves [] and disables escalation
    const afterRemoveAll = reloaded.removeProvider("claude");
    expect(afterRemoveAll.enabledProviders).toEqual([]);
    expect(afterRemoveAll.selection.escalationEnabled).toBe(false);

    // Re-adding sets active provider to newly added provider
    const reAdded = reloaded.addProvider("antigravity");
    expect(reAdded.enabledProviders).toEqual(["antigravity"]);
    expect(reAdded.selection.actionProvider).toBe("antigravity");
  });

  test("initIsolatedHomes creates unified ~/.softdive layout files", () => {
    const dir = makeTmpDir();
    const res = initIsolatedHomes({ baseDir: dir, coreUrl: "http://127.0.0.1:4789" });
    expect(res.baseDir).toBe(dir);
    expect(res.agyHome).toBe(dir);
    expect(res.claudeConfigDir).toBe(join(dir, ".claude"));
    expect(res.workspaceDir).toBe(join(dir, "workspace"));
    expect(existsSync(join(dir, ".gemini/config/mcp_config.json"))).toBe(true);
    expect(existsSync(join(dir, ".claude/mcp_config.json"))).toBe(true);
    expect(existsSync(join(dir, "workspace/AGENTS.md"))).toBe(true);
    expect(existsSync(join(dir, "workspace/CLAUDE.md"))).toBe(false);
    expect(readdirSync(join(dir, "claude-workspace"))).toEqual([]);
  });

  test("getClaudeEnv preserves real macOS HOME while isolating CLAUDE_CONFIG_DIR", () => {
    const dir = makeTmpDir();
    const fakeUserHome = makeTmpDir();
    const mgr = new ProviderManager({ baseDir: dir, userHome: fakeUserHome, mockMode: true });
    const env = mgr.getClaudeEnv();
    expect(env.HOME).toBe(fakeUserHome);
    expect(env.HOME).not.toBe(dir);
    expect(env.HOME).not.toBe(mgr.claudeConfigDir);
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(dir, ".claude"));
  });

  test("ensureIsolatedHomes symlinks macOS Library/Keychains into agyHome when present", () => {
    const dirWithKeychain = makeTmpDir();
    const fakeHomeWithKeychain = makeTmpDir();
    const realKeychains = join(fakeHomeWithKeychain, "Library", "Keychains");
    mkdirSync(realKeychains, { recursive: true });

    const mgr1 = new ProviderManager({
      baseDir: dirWithKeychain,
      userHome: fakeHomeWithKeychain,
      mockMode: true,
    });
    mgr1.ensureIsolatedHomes("http://127.0.0.1:4789", "/tmp/mcp-bridge.ts");
    const linkPath = join(dirWithKeychain, "Library", "Keychains");
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(linkPath)).toBe(realKeychains);

    // Calling again is idempotent
    mgr1.ensureIsolatedHomes("http://127.0.0.1:4789", "/tmp/mcp-bridge.ts");
    expect(readlinkSync(linkPath)).toBe(realKeychains);

    // When real Library/Keychains does not exist, skip cleanly
    const dirWithoutKeychain = makeTmpDir();
    const fakeHomeWithoutKeychain = makeTmpDir();
    const mgr2 = new ProviderManager({
      baseDir: dirWithoutKeychain,
      userHome: fakeHomeWithoutKeychain,
      mockMode: true,
    });
    mgr2.ensureIsolatedHomes("http://127.0.0.1:4789", "/tmp/mcp-bridge.ts");
    expect(existsSync(join(dirWithoutKeychain, "Library", "Keychains"))).toBe(false);
  });

  test("ensureIsolatedHomes migrates legacy agy-home/.gemini into .gemini", () => {
    const dir = makeTmpDir();
    const legacyDir = join(dir, "agy-home/.gemini/antigravity-cli");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "session-marker.txt"), "keep-me", "utf8");

    const mgr = new ProviderManager({ baseDir: dir, mockMode: true });
    mgr.ensureIsolatedHomes("http://127.0.0.1:4789", "/tmp/mcp-bridge.ts");

    expect(existsSync(join(dir, ".gemini/antigravity-cli/session-marker.txt"))).toBe(true);
    expect(
      readFileSync(join(dir, ".gemini/antigravity-cli/session-marker.txt"), "utf8"),
    ).toBe("keep-me");
    expect(existsSync(join(dir, "agy-home/.gemini"))).toBe(false);
  });
});

describe("CLI steering, recent task context, and serialized queue", () => {
  function makeCliSessionHarness(selection: ProviderSelection) {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });
    const sent: CoreToShellMessage[] = [];
    let activeApprovalResolver: ((approved: boolean) => void) | null = null;
    let actionGate: { promise: Promise<void>; release: () => void } | null = null;

    const createSession = (
      runExternalTask: ConstructorParameters<typeof TaskSession>[0]["runExternalTask"],
    ) => {
      let session!: TaskSession;
      session = new TaskSession({
        config,
        provider: new MockComputerUseProvider(),
        budget,
        getActiveActionSelection: () => selection,
        send: (msg) => {
          sent.push(msg);
          if (msg.type === "execute_action") {
            const finish = () =>
              session.handleShellMessage({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              });
            if (actionGate) {
              void actionGate.promise.then(finish);
            } else {
              queueMicrotask(finish);
            }
          } else if (msg.type === "capture_screenshot") {
            queueMicrotask(() =>
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                frameHash: `hash-${Math.random().toString(36).slice(2, 6)}`,
                activeApp: "Finder",
                windowId: "w1",
                screenWidth: 1440,
                screenHeight: 900,
              }),
            );
          } else if (msg.type === "ax_tree") {
            queueMicrotask(() =>
              session.handleShellMessage({
                type: "ax_tree_result",
                requestId: msg.requestId,
                appName: "Finder",
                windowTitle: "",
                windowId: "w1",
                elements: [],
                truncated: false,
                available: false,
              }),
            );
          } else if (msg.type === "request_approval") {
            activeApprovalResolver = (approved: boolean) => {
              session.handleShellMessage({
                type: "approval_response",
                requestId: msg.requestId,
                approved,
              });
            };
          }
        },
        runExternalTask,
      });
      return session;
    };

    return {
      sent,
      createSession,
      setActionGate(gate: { promise: Promise<void>; release: () => void } | null) {
        actionGate = gate;
      },
      getActiveApprovalResolver() {
        return activeApprovalResolver;
      },
    };
  }

  for (const prov of ["antigravity", "claude"] as const) {
    test(`steers running ${prov} CLI task without overlap or stopped status`, async () => {
      const selection: ProviderSelection =
        prov === "antigravity"
          ? {
              actionProvider: "antigravity",
              actionModel: "gemini-helium",
              actionEffort: "low",
              escalationEnabled: false,
              escalationProvider: "antigravity",
              escalationModel: "gemini-4-carbon",
              escalationEffort: "low",
            }
          : {
              actionProvider: "claude",
              actionModel: "sonnet",
              actionEffort: "low",
              escalationEnabled: false,
              escalationProvider: "claude",
              escalationModel: "opus",
              escalationEffort: "low",
            };

      const harness = makeCliSessionHarness(selection);
      const events: string[] = [];
      const prompts: string[] = [];
      let releaseAction!: () => void;
      const actionPromise = new Promise<void>((r) => {
        releaseAction = r;
      });
      harness.setActionGate({ promise: actionPromise, release: releaseAction });

      let pass = 0;
      let steeredNote: string | undefined;
      let skippedOk = false;
      const session = harness.createSession(async ({ prompt, signal }) => {
        pass += 1;
        prompts.push(prompt);
        events.push(`pass${pass}-start`);
        harness.setActionGate(null);
        await session.mcpExecuteActionBatch([{ action: "click", x: 100, y: 100, intent: "파란 버튼 열기" }]);
        session.steerTask("그거 말고 빨간 걸로");
        // Must NOT abort the running CLI process; inject instruction in-place instead!
        expect(signal.aborted).toBe(false);
        const steeredBatch = await session.mcpExecuteActionBatch([
          { action: "click", x: 120, y: 120, intent: "옵션 선택" },
        ]);
        skippedOk = steeredBatch.ok;
        steeredNote = steeredBatch.steeringNote;
        expect(steeredBatch.executed).toBe(0);
        expect(steeredBatch.base64Jpeg).toBeTruthy();
        return { summary: "빨간 항목 선택 완료", modelLabel: prov };
      });

      await session.startTask("steer-1", "상품 선택해줘");

      expect(pass).toBe(1);
      expect(skippedOk).toBe(true);
      expect(steeredNote).toContain("[사용자 실시간 수정 지시");
      expect(steeredNote).toContain("그거 말고 빨간 걸로");

      const stoppedStatuses = harness.sent.filter(
        (m) => m.type === "status" && m.state === "stopped",
      );
      expect(stoppedStatuses.length).toBe(0);
      const finishedMsgs = harness.sent.filter((m) => m.type === "task_finished") as Array<
        Extract<CoreToShellMessage, { type: "task_finished" }>
      >;
      expect(finishedMsgs.length).toBe(1);
      expect(finishedMsgs[0]!.status).toBe("completed");
    });
  }

  test("steering during approval cancels stale approval and injects instruction in-place in 1 pass", async () => {
    const selection: ProviderSelection = {
      actionProvider: "antigravity",
      actionModel: "gemini-helium",
      actionEffort: "high",
      escalationEnabled: false,
      escalationProvider: "antigravity",
      escalationModel: "gemini-helium",
      escalationEffort: "high",
    };
    const harness = makeCliSessionHarness(selection);
    let pass = 0;
    let approvalOk = false;
    let injectedNote: string | undefined;

    const session = harness.createSession(async ({ signal }) => {
      pass += 1;
      const batchPromise = session.mcpExecuteActionBatch([
        { action: "click", x: 100, y: 100, risk: "irreversible", risk_reason: "결제 확인", intent: "결제 버튼" },
      ]);
      await new Promise((r) => setTimeout(r, 15));
      expect(session.getPendingApproval()).not.toBeNull();
      session.steerTask("결제 말고 장바구니에 담기만");
      expect(signal.aborted).toBe(false);
      const res = await batchPromise;
      approvalOk = res.ok;
      injectedNote = res.steeringNote;
      expect(res.base64Jpeg).toBeTruthy();
      return { summary: "장바구니 담기 완료", modelLabel: "AGY" };
    });

    await session.startTask("steer-approval", "주문 진행");
    expect(approvalOk).toBe(true);
    expect(pass).toBe(1);
    expect(injectedNote).toContain("[사용자 실시간 수정 지시");
    expect(injectedNote).toContain("결제 말고 장바구니에 담기만");
    expect(harness.sent.some((m) => m.type === "task_finished" && m.status === "stopped")).toBe(false);
  });

  test("late steering arriving after last MCP call triggers seamless follow-up pass with same model", async () => {
    const selection: ProviderSelection = {
      actionProvider: "claude",
      actionModel: "sonnet",
      actionEffort: "high",
      escalationEnabled: false,
      escalationProvider: "claude",
      escalationModel: "sonnet",
      escalationEffort: "high",
    };
    const harness = makeCliSessionHarness(selection);
    const seen: Array<{ provider: string; model: string; effort: string; prompt: string }> = [];
    let count = 0;

    const session = harness.createSession(async ({ provider, model, effort, prompt }) => {
      count += 1;
      seen.push({ provider, model, effort, prompt });
      if (count === 1) {
        await session.mcpExecuteActionBatch([{ action: "click", x: 80, y: 80, intent: "탭 전환" }]);
        // Simulate steering arriving right before CLI finishes its final response (no subsequent MCP call)
        session.steerTask("세 번째 항목으로 변경");
        return { summary: "1차 완료", modelLabel: "Claude Sonnet" };
      }
      return { summary: "후속 지시 반영 완료", modelLabel: "Claude Sonnet" };
    });

    await session.startTask("steer-late", "목록 정리");
    expect(seen.map((s) => `${s.provider}:${s.model}:${s.effort}`)).toEqual([
      "claude:sonnet:high",
      "claude:sonnet:high",
    ]);
    expect(seen[1]!.prompt).toContain("탭 전환");
    expect(seen[1]!.prompt).toContain("세 번째 항목으로 변경");
  });

  test("keeps only latest 5 recent tasks and injects context block into new CLI tasks", async () => {
    const selection: ProviderSelection = {
      actionProvider: "antigravity",
      actionModel: "gemini-helium",
      actionEffort: "low",
      escalationEnabled: false,
      escalationProvider: "antigravity",
      escalationModel: "gemini-4-carbon",
      escalationEffort: "low",
    };
    const harness = makeCliSessionHarness(selection);
    const prompts: string[] = [];
    let idx = 0;

    const session = harness.createSession(async ({ prompt }) => {
      idx += 1;
      prompts.push(prompt);
      await session.mcpExecuteActionBatch([{ action: "click", x: 50, y: 50, intent: `동작${idx}` }]);
      if (idx === 3) {
        throw new Error("일시 오류");
      }
      return { summary: `결과${idx}`, modelLabel: "AGY" };
    });

    for (let i = 1; i <= 6; i++) {
      await session.startTask(`ctx-${i}`, `요청${i}`);
    }

    const recent = session.getRecentTasks();
    expect(recent.length).toBe(5);
    expect(recent.map((r) => r.prompt)).toEqual(["요청2", "요청3", "요청4", "요청5", "요청6"]);
    expect(recent[1]!.status).toBe("error");
    expect(prompts[5]).toContain("[참고: 최근 작업");
    expect(prompts[5]).toContain("현재 요청과 화면이 항상 우선");
    expect(prompts[5]).toContain("요청5");

    const built = buildCliTaskPrompt({
      originalPrompt: "새 작업",
      recentContext: session.formatRecentTasksForCli(),
      executedActions: ["열기"],
      steeringInstructions: ["빨간색"],
    });
    expect(built).toContain("새 작업");
    expect(built).toContain("열기");
    expect(built).toContain("빨간색");
  });

  test("serializes queued tasks across completion and error, clears queue on abort, and replaces cleanly", async () => {
    const selection: ProviderSelection = {
      actionProvider: "claude",
      actionModel: "sonnet",
      actionEffort: "low",
      escalationEnabled: false,
      escalationProvider: "claude",
      escalationModel: "opus",
      escalationEffort: "low",
    };
    const harness = makeCliSessionHarness(selection);
    const log: string[] = [];
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });

    const session = harness.createSession(async ({ taskId, signal }) => {
      log.push(`${taskId}:start`);
      if (taskId === "A") {
        await gateA;
        if (signal.aborted) {
          log.push("A:aborted");
          throw new Error("A aborted");
        }
        log.push("A:err");
        throw new Error("A failed");
      }
      if (taskId === "C") {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            log.push("C:aborted");
            setTimeout(resolve, 20);
          });
        });
        throw new Error("C aborted");
      }
      log.push(`${taskId}:done`);
      return { summary: `${taskId} 완료`, modelLabel: "Claude" };
    });

    // Queue B behind failing A -> B must still execute strictly after A finishes
    const first = session.enqueueOrStartTask("A", "작업A", "queue");
    const second = session.enqueueOrStartTask("B", "작업B", "queue");
    expect(first.action).toBe("started");
    expect(second.action).toBe("queued");
    await new Promise((r) => setTimeout(r, 10));
    releaseA();
    await second.done;
    expect(log).toEqual(["A:start", "A:err", "B:start", "B:done"]);

    // Queue D behind C, then abort -> D must NEVER start
    log.length = 0;
    const runC = session.enqueueOrStartTask("C", "작업C", "queue");
    session.enqueueOrStartTask("D", "작업D", "queue");
    await new Promise((r) => setTimeout(r, 10));
    session.abort("esc_double_tap");
    await runC.done;
    expect(session.getQueuedCount()).toBe(0);
    expect(log.includes("D:start")).toBe(false);

    // Replace C with E -> C finishes teardown BEFORE E starts
    log.length = 0;
    const runC2 = session.enqueueOrStartTask("C", "작업C2", "queue");
    await new Promise((r) => setTimeout(r, 10));
    const repE = session.enqueueOrStartTask("E", "작업E", "replace");
    expect(repE.action).toBe("replaced");
    await Promise.all([runC2.done, repE.done]);
    expect(log.indexOf("C:aborted")).toBeLessThan(log.indexOf("E:start"));
    expect(log).toContain("E:done");
  });
});

function writeMockAgyScript(dir: string, logPath: string): string {
  const scriptPath = join(dir, "mock-agy.py");
  const source = `#!/usr/bin/env python3
import json, os, shutil, sys, time
log_path = ${JSON.stringify(logPath)}
args = sys.argv[1:]
def log(entry):
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\\n")

log({"kind": "spawn", "args": args})
if len(args) >= 3 and args[0] == "conversations" and args[1] == "clean":
    home = os.environ.get("HOME", "")
    conv_dir = os.path.join(home, ".gemini", "antigravity-cli", "conversations")
    brain_dir = os.path.join(home, ".gemini", "antigravity-cli", "brain")
    for conv_id in args[2:]:
        if conv_id == "--yes":
            continue
        db_file = os.path.join(conv_dir, conv_id + ".db")
        if os.path.exists(db_file):
            os.remove(db_file)
        for suffix in ("-wal", "-shm"):
            comp = db_file + suffix
            if os.path.exists(comp):
                os.remove(comp)
        bdir = os.path.join(brain_dir, conv_id)
        if os.path.isdir(bdir):
            shutil.rmtree(bdir)
    sys.exit(0)

session_seq = 0
models = {}
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    obj = json.loads(line)
    method = obj.get("method")
    msg_id = obj.get("id")
    params = obj.get("params") or {}
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {"promptCapabilities": {"image": True}},
            },
        }), flush=True)
    elif method == "session/new":
        session_seq += 1
        sid = f"sess-{session_seq}"
        models[sid] = "default"
        log({"kind": "session_new", "sessionId": sid, "mcpServers": params.get("mcpServers", [])})
        print(json.dumps({"jsonrpc": "2.0", "id": msg_id, "result": {"sessionId": sid}}), flush=True)
    elif method == "session/set_model":
        sid = params.get("sessionId")
        mid = params.get("modelId")
        models[sid] = mid
        log({"kind": "set_model", "sessionId": sid, "modelId": mid})
        print(json.dumps({"jsonrpc": "2.0", "id": msg_id, "result": {}}), flush=True)
    elif method == "session/cancel":
        log({"kind": "cancel", "sessionId": params.get("sessionId")})
    elif method == "session/prompt":
        sid = params.get("sessionId")
        parts = params.get("prompt") or []
        has_img = any(p.get("type") == "image" for p in parts)
        text = "".join(p.get("text", "") for p in parts if p.get("type") == "text")
        log({"kind": "prompt", "sessionId": sid, "model": models.get(sid), "hasImage": has_img, "text": text})
        if "HANG" in text:
            time.sleep(0.4)
            print(json.dumps({"jsonrpc": "2.0", "id": msg_id, "result": {"stopReason": "cancelled"}}), flush=True)
            continue
        if "SLOW" in text:
            time.sleep(0.15)
        reply = f"AGY:{models.get(sid)}:{'IMG:' if has_img else ''}{text}"
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": reply}},
            },
        }), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg_id, "result": {"stopReason": "end_turn"}}), flush=True)
`;
  writeFileSync(scriptPath, source, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function writeMockClaudeScript(dir: string, logPath: string): string {
  const scriptPath = join(dir, "mock-claude.py");
  const source = `#!/usr/bin/env python3
import json, sys, time
log_path = ${JSON.stringify(logPath)}
with open(log_path, "a", encoding="utf-8") as f:
    f.write(json.dumps({"kind": "spawn", "args": sys.argv[1:]}) + "\\n")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    obj = json.loads(line)
    prompt = obj.get("message", {}).get("content", "")
    print(json.dumps({"type": "system", "subtype": "init"}), flush=True)
    if "HANG" in prompt:
        time.sleep(5.0)
        continue
    if "FAIL" in prompt:
        print(json.dumps({"type": "result", "is_error": True, "result": "claude_boom"}), flush=True)
        continue
    if "SLOW" in prompt:
        time.sleep(0.25)
    print(json.dumps({"type": "result", "is_error": False, "result": "CLAUDE:" + prompt}), flush=True)
`;
  writeFileSync(scriptPath, source, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function readSpawnLog(logPath: string): Array<{ kind: string; args: string[] }> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; args: string[] });
}

async function waitFor(
  pred: () => boolean,
  timeoutMs = 3000,
  stepMs = 15,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timeout after ${timeoutMs}ms`);
}

describe("CliTaskRunner warm standby pool", () => {
  test("reuses one persistent agy acp process, prewarms & switches sessions, attaches inline screenshot, and sends session/cancel on abort", async () => {
    const dir = makeTmpDir();
    const logPath = join(dir, "agy-log.jsonl");
    const mockAgy = writeMockAgyScript(dir, logPath);
    const mgr = new ProviderManager({
      baseDir: dir,
      agyBinary: mockAgy,
      claudeBinary: null,
      mockMode: true,
    });
    mgr.select({
      actionProvider: "antigravity",
      actionModel: "gemini-helium",
      actionEffort: "high",
    });
    const runner = new CliTaskRunner(mgr);
    try {
      runner.prewarm("antigravity", "gemini-helium", "high");
      await waitFor(() => runner.getWarmStatus().ready === true);
      expect(runner.getWarmStatus()).toEqual({
        provider: "antigravity",
        ready: true,
        model: "gemini-helium-high",
      });

      const task1 = await runner.runTask({
        provider: "antigravity",
        model: "gemini-helium",
        effort: "high",
        prompt: "SLOW-1",
        initialScreenshotBase64: "AAAA",
        signal: new AbortController().signal,
      });
      expect(task1.summary).toBe("AGY:gemini-helium-high:IMG:SLOW-1");

      // Standby session replenishes immediately on the SAME ACP process
      await waitFor(() => runner.getWarmStatus().ready === true);

      // Switching model reuses the warm standby session via session/set_model
      const task2 = await runner.runTask({
        provider: "antigravity",
        model: "gemini-4-carbon",
        effort: "medium",
        prompt: "FAST-2",
        signal: new AbortController().signal,
      });
      expect(task2.summary).toBe("AGY:gemini-4-carbon-medium:FAST-2");

      // Abort sends session/cancel cleanly
      const ctrl = new AbortController();
      const hangPromise = runner.runTask({
        provider: "antigravity",
        model: "gemini-helium",
        effort: "high",
        prompt: "HANG-3",
        signal: ctrl.signal,
      });
      setTimeout(() => ctrl.abort(), 50);
      await expect(hangPromise).rejects.toThrow("중단");

      await waitFor(() =>
        (readSpawnLog(logPath) as Array<{ kind: string }>).some((e) => e.kind === "cancel"),
      );
      const entries = readSpawnLog(logPath) as Array<{ kind: string; args?: string[]; modelId?: string }>;
      // Only ONE persistent `agy acp` process spawned across all 3 tasks!
      const spawns = entries.filter((e) => e.kind === "spawn");
      expect(spawns.length).toBe(1);
      expect(spawns[0]!.args).toContain("acp");
      expect(spawns[0]!.args).toContain("--include-default-customizations=false");
      expect(entries.some((e) => e.kind === "cancel")).toBe(true);
    } finally {
      runner.dispose();
    }
    expect(runner.getWarmStatus()).toEqual({ provider: null, ready: false, model: null });
  });

  test("prewarms claude with stream-json & session persistence enabled, replenishes immediately, propagates errors, and aborts cleanly", async () => {
    const dir = makeTmpDir();
    const logPath = join(dir, "claude-log.jsonl");
    const mockClaude = writeMockClaudeScript(dir, logPath);
    const mgr = new ProviderManager({
      baseDir: dir,
      agyBinary: null,
      claudeBinary: mockClaude,
      mockMode: true,
    });
    mgr.select({
      actionProvider: "claude",
      actionModel: "sonnet",
      actionEffort: "low",
    });
    const runner = new CliTaskRunner(mgr);
    try {
      runner.prewarm("claude", "sonnet", "low");
      await waitFor(() => readSpawnLog(logPath).length >= 1);
      const initial = readSpawnLog(logPath);
      expect(initial.length).toBe(1);
      expect(initial[0]!.args).toContain("--input-format");
      expect(initial[0]!.args).toContain("stream-json");
      expect(initial[0]!.args).not.toContain("--no-session-persistence");
      expect(runner.getWarmStatus()).toEqual({
        provider: "claude",
        ready: true,
        model: "sonnet:low",
      });

      // Slow task consumes standby and immediately spawns replacement while still running
      const t1Promise = runner.runTask({
        provider: "claude",
        model: "sonnet",
        effort: "low",
        prompt: "SLOW-C1",
        signal: new AbortController().signal,
      });
      await waitFor(() => readSpawnLog(logPath).length >= 2);
      expect(readSpawnLog(logPath).length).toBe(2);
      expect((await t1Promise).summary).toBe("CLAUDE:SLOW-C1");

      // Error result propagates cleanly
      await expect(
        runner.runTask({
          provider: "claude",
          model: "sonnet",
          effort: "low",
          prompt: "FAIL-C2",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("claude_boom");

      // Abort cancels hanging task quickly
      const ctrl = new AbortController();
      const hangPromise = runner.runTask({
        provider: "claude",
        model: "sonnet",
        effort: "low",
        prompt: "HANG-C3",
        signal: ctrl.signal,
      });
      setTimeout(() => ctrl.abort(), 80);
      await expect(hangPromise).rejects.toThrow("중단");
    } finally {
      runner.dispose();
    }
    expect(runner.getWarmStatus()).toEqual({ provider: null, ready: false, model: null });
  });

  test("switching provider kills previous standby and clearWarmPool clears target provider", async () => {
    const dir = makeTmpDir();
    const agyLog = join(dir, "agy.jsonl");
    const claudeLog = join(dir, "claude.jsonl");
    const mockAgy = writeMockAgyScript(dir, agyLog);
    const mockClaude = writeMockClaudeScript(dir, claudeLog);
    const mgr = new ProviderManager({
      baseDir: dir,
      agyBinary: mockAgy,
      claudeBinary: mockClaude,
      mockMode: true,
    });
    const runner = new CliTaskRunner(mgr);
    try {
      runner.prewarm("antigravity", "gemini-helium", "low");
      await waitFor(() => runner.getWarmStatus().provider === "antigravity");
      expect(runner.getWarmStatus().provider).toBe("antigravity");

      runner.prewarm("claude", "sonnet", "medium");
      await waitFor(() => runner.getWarmStatus().provider === "claude");
      expect(runner.getWarmStatus()).toEqual({
        provider: "claude",
        ready: true,
        model: "sonnet:medium",
      });

      runner.clearWarmPool("antigravity");
      expect(runner.getWarmStatus().provider).toBe("claude");

      runner.clearWarmPool("claude");
      expect(runner.getWarmStatus()).toEqual({ provider: null, ready: false, model: null });
    } finally {
      runner.dispose();
    }
  });

  test("runTextPrompt sends the prompt over stdin without screen-control instructions", async () => {
    const dir = makeTmpDir();
    const fakeClaude = join(dir, "fake-claude.sh");
    writeFileSync(
      fakeClaude,
      '#!/bin/sh\n[ -e CLAUDE.md ] && echo "CLAUDE.md loaded"\necho "args: $*"\necho "stdin: $(cat)"\n',
      { mode: 0o755 },
    );
    const mgr = new ProviderManager({ baseDir: dir, agyBinary: null, claudeBinary: fakeClaude, mockMode: true });
    mgr.select({ actionProvider: "claude", actionModel: "sonnet", actionEffort: "medium" });
    const runner = new CliTaskRunner(mgr);
    try {
      const reply = await runner.runTextPrompt(
        mgr.getSelection(),
        "사용자 발화 이력",
        new AbortController().signal,
      );
      expect(reply).toContain("stdin: 사용자 발화 이력");
      expect(reply).not.toContain("CLAUDE.md loaded");
      const args = reply!.split("\n").find((line) => line.startsWith("args: "))!;
      expect(args).not.toContain("사용자 발화 이력");
      expect(args).toContain("--strict-mcp-config --system-prompt");
      expect(args).toContain("--effort low");
    } finally {
      runner.dispose();
    }
  });
});

function writeAgedFile(filePath: string, sizeBytes: number, mtimeSec: number): void {
  writeFileSync(filePath, Buffer.alloc(sizeBytes, 0x61));
  const dt = new Date(mtimeSec * 1000);
  utimesSync(filePath, dt, dt);
}

describe("Unified 10MB per-provider session log pruning", () => {
  test("DEFAULT_MAX_SESSION_LOG_BYTES is 10 MiB", () => {
    expect(DEFAULT_MAX_SESSION_LOG_BYTES).toBe(10 * 1024 * 1024);
  });

  test("pruneClaudeSessionLogs keeps all files under cap and deletes oldest jsonl + sibling dir over cap", () => {
    const dir = makeTmpDir();
    const projectDir = join(dir, "projects", "-Users-test-workspace");
    mkdirSync(projectDir, { recursive: true });

    const s1 = join(projectDir, "s1.jsonl");
    const s2 = join(projectDir, "s2.jsonl");
    const s3 = join(projectDir, "s3.jsonl");
    const s2Dir = join(projectDir, "s2");
    mkdirSync(s2Dir, { recursive: true });
    writeAgedFile(s1, 1000, 1000);
    writeAgedFile(s2, 600, 2000);
    writeAgedFile(join(s2Dir, "extra.bin"), 400, 2000);
    writeAgedFile(s3, 1000, 3000);

    // Unrelated directory must never be touched
    const unrelatedDir = join(projectDir, "keep-me");
    mkdirSync(unrelatedDir, { recursive: true });
    writeFileSync(join(unrelatedDir, "note.txt"), "ok", "utf8");

    // Under cap: nothing deleted
    const under = pruneClaudeSessionLogs({ claudeConfigDir: dir, maxBytes: 5000 });
    expect(under).toEqual({ deletedCount: 0, freedBytes: 0, remainingBytes: 3000 });
    expect(existsSync(s1)).toBe(true);
    expect(existsSync(s2)).toBe(true);
    expect(existsSync(s2Dir)).toBe(true);
    expect(existsSync(s3)).toBe(true);

    // Over cap (1500B): keep newest s3 (1000B), delete s2 (600+400=1000B) and s1 (1000B)
    const over = pruneClaudeSessionLogs({ claudeConfigDir: dir, maxBytes: 1500 });
    expect(over).toEqual({ deletedCount: 2, freedBytes: 2000, remainingBytes: 1000 });
    expect(existsSync(s1)).toBe(false);
    expect(existsSync(s2)).toBe(false);
    expect(existsSync(s2Dir)).toBe(false);
    expect(existsSync(s3)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
  });

  test("pruneAgySessionLogs skips CLI under cap and invokes agy conversations clean --yes on oldest over cap", async () => {
    const dir = makeTmpDir();
    const logPath = join(dir, "agy-prune.jsonl");
    const mockAgy = writeMockAgyScript(dir, logPath);
    const convDir = join(dir, ".gemini", "antigravity-cli", "conversations");
    const brainDir = join(dir, ".gemini", "antigravity-cli", "brain");
    mkdirSync(convDir, { recursive: true });
    mkdirSync(brainDir, { recursive: true });

    writeAgedFile(join(convDir, "old-1.db"), 800, 1000);
    writeAgedFile(join(convDir, "old-1.db-wal"), 200, 1000);
    mkdirSync(join(brainDir, "mid-2"), { recursive: true });
    writeAgedFile(join(convDir, "mid-2.db"), 700, 2000);
    writeAgedFile(join(brainDir, "mid-2", "img.bin"), 300, 2000);
    writeAgedFile(join(convDir, "new-3.db"), 1000, 3000);

    // Under cap: mock agy must NOT be spawned at all
    const under = await pruneAgySessionLogs({
      agyHome: dir,
      agyBinary: mockAgy,
      maxBytes: 3500,
    });
    expect(under).toEqual({ deletedCount: 0, freedBytes: 0, remainingBytes: 3000 });
    expect(readSpawnLog(logPath).length).toBe(0);

    // Over cap (2000B): keep new-3 (1000B) and mid-2 (1000B), clean old-1 (1000B)
    const over = await pruneAgySessionLogs({
      agyHome: dir,
      agyBinary: mockAgy,
      maxBytes: 2000,
    });
    expect(over).toEqual({ deletedCount: 1, freedBytes: 1000, remainingBytes: 2000 });
    const spawns = readSpawnLog(logPath);
    expect(spawns.length).toBe(1);
    expect(spawns[0]!.args).toEqual(["conversations", "clean", "--yes", "old-1"]);
    expect(existsSync(join(convDir, "old-1.db"))).toBe(false);
    expect(existsSync(join(convDir, "old-1.db-wal"))).toBe(false);
    expect(existsSync(join(convDir, "mid-2.db"))).toBe(true);
    expect(existsSync(join(brainDir, "mid-2", "img.bin"))).toBe(true);
    expect(existsSync(join(convDir, "new-3.db"))).toBe(true);
  });

  test("CliTaskRunner automatically prunes session logs after task completion for both agy and claude", async () => {
    const dir = makeTmpDir();
    const agyLog = join(dir, "agy-post.jsonl");
    const claudeLog = join(dir, "claude-post.jsonl");
    const mockAgy = writeMockAgyScript(dir, agyLog);
    const mockClaude = writeMockClaudeScript(dir, claudeLog);

    const agyConvDir = join(dir, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(agyConvDir, { recursive: true });
    writeAgedFile(join(agyConvDir, "stale-a.db"), 1200, 1000);
    writeAgedFile(join(agyConvDir, "fresh-a.db"), 800, 2000);

    const claudeProjDir = join(dir, ".claude", "projects", "-ws");
    mkdirSync(claudeProjDir, { recursive: true });
    writeAgedFile(join(claudeProjDir, "stale-c.jsonl"), 1200, 1000);
    writeAgedFile(join(claudeProjDir, "fresh-c.jsonl"), 800, 2000);

    const mgr = new ProviderManager({
      baseDir: dir,
      agyBinary: mockAgy,
      claudeBinary: mockClaude,
      mockMode: true,
    });
    const runner = new CliTaskRunner(mgr, { maxSessionLogBytes: 1000 });
    try {
      const agyRes = await runner.runTask({
        provider: "antigravity",
        model: "gemini-helium",
        effort: "low",
        prompt: "PRUNE-AGY",
        signal: new AbortController().signal,
      });
      expect(agyRes.summary).toBe("AGY:gemini-helium-low:PRUNE-AGY");
      await waitFor(() => !existsSync(join(agyConvDir, "stale-a.db")));
      expect(existsSync(join(agyConvDir, "fresh-a.db"))).toBe(true);

      const claudeRes = await runner.runTask({
        provider: "claude",
        model: "sonnet",
        effort: "low",
        prompt: "PRUNE-CLAUDE",
        signal: new AbortController().signal,
      });
      expect(claudeRes.summary).toBe("CLAUDE:PRUNE-CLAUDE");
      await waitFor(() => !existsSync(join(claudeProjDir, "stale-c.jsonl")));
      expect(existsSync(join(claudeProjDir, "fresh-c.jsonl"))).toBe(true);
    } finally {
      runner.dispose();
    }
  });
});

describe("MCP draw_path and multi-monitor display support", () => {
  test("exposes draw_path, points, and display in SOFTDIVE_MCP_TOOLS", () => {
    const observe = SOFTDIVE_MCP_TOOLS.find((t) => t.name === "screen_observe")!;
    const act = SOFTDIVE_MCP_TOOLS.find((t) => t.name === "screen_act")!;
    expect(observe.inputSchema.properties).toHaveProperty("display");
    expect(act.inputSchema.properties).toHaveProperty("display");
    const itemProps = act.inputSchema.properties.actions.items.properties;
    expect(itemProps.action.enum).toContain("draw_path");
    expect(itemProps).toHaveProperty("points");
  });

  test("forwards display and formats multi-display list in handleMcpRequest", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const displays = [
      { index: 1, width: 1440, height: 900, originX: 0, originY: 0, isMain: true },
      { index: 2, width: 1920, height: 1080, originX: 1440, originY: 0, isMain: false },
    ];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      if (url.endsWith("/mcp/observe")) {
        return Response.json({
          ok: true,
          activeApp: "Preview",
          screenWidth: 1920,
          screenHeight: 1080,
          displayIndex: 2,
          originX: 1440,
          originY: 0,
          displays,
          base64Jpeg: "AAAA",
        });
      }
      return Response.json({
        ok: true,
        executed: 1,
        total: 1,
        summary: "Executed 1/1: draw_path",
        base64Jpeg: "AAAA",
      });
    }) as unknown as typeof fetch;

    const obs = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "screen_observe", arguments: { display: 2 } },
      },
      "http://127.0.0.1:4789",
      mockFetch,
    );
    expect(calls[0]!.body.display).toBe(2);
    const obsText = (obs?.result as { content: Array<{ text?: string }> }).content[0]?.text ?? "";
    expect(obsText).toContain("Display: #2 (1920x1080 @ 1440,0)");
    expect(obsText).toContain("Displays: [1] 1440x900 @ 0,0 (main), [2] 1920x1080 @ 1440,0");

    await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "screen_act",
          arguments: {
            display: 2,
            actions: [
              {
                action: "draw_path",
                points: [
                  { x: 100, y: 100 },
                  { x: 500, y: 200 },
                  { x: 900, y: 500 },
                ],
              },
            ],
          },
        },
      },
      "http://127.0.0.1:4789",
      mockFetch,
    );
    expect(calls[1]!.body.display).toBe(2);
  });

  test("maps draw_path points with positive and negative secondary display offsets and recaptures same display", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });
    const capturedDisplays: Array<number | undefined> = [];
    const executedActions: Array<{ action: string; path?: Array<{ x: number; y: number }> }> = [];

    const displays = [
      { index: 1, width: 1440, height: 900, originX: 0, originY: 0, isMain: true },
      { index: 2, width: 1920, height: 1080, originX: -1920, originY: -180, isMain: false },
    ];
    let session!: TaskSession;
    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      send: (msg) => {
        if (msg.type === "capture_screenshot") {
          capturedDisplays.push(msg.display);
          const target = displays.find((d) => d.index === (msg.display ?? 1)) ?? displays[0]!;
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "AAAA",
              frameHash: "h1",
              activeApp: "Freeform",
              windowId: "w1",
              screenWidth: target.width,
              screenHeight: target.height,
              displayIndex: target.index,
              originX: target.originX,
              originY: target.originY,
              displays,
            }),
          );
        } else if (msg.type === "execute_action") {
          executedActions.push({
            action: msg.action,
            path: msg.params.path,
          });
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        }
      },
    });

    const obs = await session.mcpObserveScreen(false, 2);
    expect(obs.ok).toBe(true);
    expect(obs.displayIndex).toBe(2);
    expect(obs.originX).toBe(-1920);
    expect(obs.originY).toBe(-180);

    const act = await session.mcpExecuteActionBatch(
      [
        {
          action: "draw_path",
          points: [
            { x: 0, y: 0 },
            { x: 500, y: 500 },
            { x: 1000, y: 1000 },
          ],
        },
      ],
      2,
    );
    expect(act.ok).toBe(true);
    expect(executedActions.length).toBe(1);
    expect(executedActions[0]!.action).toBe("draw_path");
    expect(executedActions[0]!.path).toEqual([
      { x: -1920, y: -180 },
      { x: -960, y: 360 },
      { x: -1, y: 899 },
    ]);
    expect(capturedDisplays).toEqual([2, 2]);
  });

  test("skip_screenshot skips capture on clean intermediate batch and SOFTDIVE_CLI_SYSTEM_PROMPT embeds tool schemas", async () => {
    expect(SOFTDIVE_CLI_SYSTEM_PROMPT).toContain("Do NOT call read_file on MCP schema JSON files");
    expect(SOFTDIVE_CLI_SYSTEM_PROMPT).toContain("draw_path");
    expect(SOFTDIVE_CLI_SYSTEM_PROMPT).toContain("skip_screenshot");

    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });
    let captureCount = 0;
    let session!: TaskSession;
    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      send: (msg) => {
        if (msg.type === "capture_screenshot") {
          captureCount += 1;
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "AAAA",
              frameHash: "h1",
              activeApp: "Preview",
              windowId: "w1",
              screenWidth: 1440,
              screenHeight: 900,
            }),
          );
        } else if (msg.type === "execute_action") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        }
      },
    });

    // Single click ignores skip_screenshot so lightweight models don't lose visual feedback
    const singleClick = await session.mcpExecuteActionBatch(
      [{ action: "click", x: 100, y: 100 }],
      undefined,
      true,
    );
    expect(singleClick.ok).toBe(true);
    expect(singleClick.base64Jpeg).toBe("AAAA");
    expect(captureCount).toBe(1);

    // Intermediate drawing stroke honors skip_screenshot
    const skippedDraw = await session.mcpExecuteActionBatch(
      [{ action: "draw_path", points: [{ x: 100, y: 100 }, { x: 200, y: 200 }] }],
      undefined,
      true,
    );
    expect(skippedDraw.ok).toBe(true);
    expect(skippedDraw.base64Jpeg).toBeUndefined();
    expect(skippedDraw.summary).toContain("screenshot skipped");
    expect(captureCount).toBe(1);

    // Multi-action batch honors skip_screenshot
    const skippedBatch = await session.mcpExecuteActionBatch(
      [
        { action: "click", x: 100, y: 100 },
        { action: "click", x: 150, y: 150 },
      ],
      undefined,
      true,
    );
    expect(skippedBatch.ok).toBe(true);
    expect(skippedBatch.base64Jpeg).toBeUndefined();
    expect(skippedBatch.summary).toContain("screenshot skipped");
    expect(captureCount).toBe(1);

    // Final batch without skip_screenshot captures normally
    const finalBatch = await session.mcpExecuteActionBatch(
      [{ action: "click", x: 100, y: 100 }],
      undefined,
      false,
    );
    expect(finalBatch.ok).toBe(true);
    expect(finalBatch.base64Jpeg).toBe("AAAA");
    expect(captureCount).toBe(2);
  });

  test("emits concise Korean live status captions for prompt, observe, and MCP actions", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });
    const statusMessages: string[] = [];
    let session!: TaskSession;
    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      getActiveActionSelection: () => ({
        actionProvider: "antigravity",
        actionModel: "gemini-helium",
        actionEffort: "medium",
        escalationEnabled: false,
        escalationProvider: "antigravity",
        escalationModel: "gemini-helium",
        escalationEffort: "medium",
      }),
      send: (msg) => {
        if (msg.type === "status" && msg.state === "running") {
          statusMessages.push(msg.message);
        } else if (msg.type === "capture_screenshot") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "AAAA",
              frameHash: "h-cap",
              activeApp: "Preview",
              windowId: "w1",
              screenWidth: 1440,
              screenHeight: 900,
            }),
          );
        } else if (msg.type === "execute_action") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        }
      },
      runExternalTask: async () => {
        await session.mcpObserveScreen(false);
        await session.mcpExecuteActionBatch(
          [
            { action: "click", x: 100, y: 100, intent: "확인 버튼 클릭" },
            { action: "click", x: 200, y: 200 },
            {
              action: "draw_path",
              points: [
                { x: 100, y: 100 },
                { x: 200, y: 150 },
              ],
            },
          ],
          undefined,
          true,
        );
        return { summary: "확인 완료", modelLabel: "AGY · Gemini Helium (Medium)" };
      },
    });

    await session.startTask("caption-test", "사파리에서 오늘 날씨 알려줘");

    expect(statusMessages).toContain("사파리에서 오늘 날씨 알려줘");
    expect(statusMessages).toContain("화면 확인 중");
    expect(statusMessages).toContain("확인 버튼 클릭");
    expect(statusMessages).toContain("클릭 중");
    expect(statusMessages).toContain("선 그리는 중");
  });

  test("parseAcpDirectTurn handles actions, fenced JSON, annotate, dom, observe, done, plain text, and invalid JSON", () => {
    expect(
      parseAcpDirectTurn('{"actions":[{"action":"click","x":120,"y":340}],"display":2,"skip_screenshot":true}'),
    ).toEqual({
      kind: "actions",
      actions: [{ action: "click", x: 120, y: 340 }],
      display: 2,
      skipScreenshot: true,
    });

    expect(
      parseAcpDirectTurn('```json\n{"annotate":[{"kind":"circle","x":400,"y":300,"radius":35,"label":"설정"}],"done":true,"summary":"여기에 있습니다"}\n```'),
    ).toEqual({
      kind: "annotate",
      shapes: [{ kind: "circle", x: 400, y: 300, radius: 35, label: "설정" }],
      display: undefined,
      done: true,
      summary: "여기에 있습니다",
    });

    expect(parseAcpDirectTurn('{"observe":{"preferDom":true,"display":1}}')).toEqual({
      kind: "observe",
      preferDom: true,
      display: 1,
    });

    expect(parseAcpDirectTurn('{"dom":{"mode":"snapshot"}}')).toEqual({
      kind: "dom",
      mode: "snapshot",
      actions: undefined,
      risk: undefined,
      riskReason: undefined,
    });

    expect(parseAcpDirectTurn('{"dom":{"actions":[{"op":"click","ref":"@a1","intent":"클릭"}]}}')).toMatchObject({
      kind: "dom",
      mode: undefined,
      actions: [{ op: "click", ref: "@a1", intent: "클릭" }],
    });

    expect(parseAcpDirectTurn('{"done":true,"summary":"완료"}')).toEqual({
      kind: "done",
      summary: "완료",
      display: undefined,
    });

    expect(parseAcpDirectTurn("사파리에서 검색을 마쳤습니다.")).toEqual({
      kind: "plain_done",
      summary: "사파리에서 검색을 마쳤습니다.",
    });

    expect(parseAcpDirectTurn("{broken json")).toEqual({
      kind: "invalid",
      raw: "{broken json",
    });
  });

  test("AgyAcpClient.startSession reuses one sessionId across multiple inline-image turns with 0 mcpServers", async () => {
    const dir = makeTmpDir();
    const fakeAgy = join(dir, "fake-acp.py");
    const logFile = join(dir, "acp-log.jsonl");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env python3
import json, sys
log_path = ${JSON.stringify(logFile)}
turn = 0
for line in sys.stdin:
    msg = json.loads(line)
    with open(log_path, "a") as f:
        f.write(json.dumps({"method": msg.get("method"), "params": msg.get("params")}) + "\\n")
    m = msg.get("method")
    mid = msg.get("id")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"protocolVersion":1,"agentCapabilities":{"promptCapabilities":{"image":True}}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"sessionId":"sid-multi-1"}}), flush=True)
    elif m == "session/set_model":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{}}), flush=True)
    elif m == "session/prompt":
        turn += 1
        sid = msg["params"]["sessionId"]
        has_img = any(p.get("type") == "image" for p in msg["params"]["prompt"])
        reply = json.dumps({"turn": turn, "sid": sid, "hasImage": has_img})
        print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":sid,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":reply}}}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"stopReason":"end_turn"}}), flush=True)
`,
      "utf8",
    );
    chmodSync(fakeAgy, 0o755);

    const client = new AgyAcpClient({
      agyBinary: () => fakeAgy,
      agyHome: dir,
      workspaceDir: dir,
      getMcpServers: () => [],
    });

    const ctrl = new AbortController();
    const s = await client.startSession({ modelId: "gemini-helium-low", signal: ctrl.signal });
    try {
      const r1 = JSON.parse(await s.sendTurn({ text: "t1", imageBase64: "IMG1" }, ctrl.signal));
      const r2 = JSON.parse(await s.sendTurn({ text: "t2", imageBase64: "IMG2" }, ctrl.signal));
      const r3 = JSON.parse(await s.sendTurn({ text: "t3", imageBase64: "IMG3" }, ctrl.signal));
      expect(r1).toEqual({ turn: 1, sid: "sid-multi-1", hasImage: true });
      expect(r2).toEqual({ turn: 2, sid: "sid-multi-1", hasImage: true });
      expect(r3).toEqual({ turn: 3, sid: "sid-multi-1", hasImage: true });
    } finally {
      s.close();
      client.dispose();
    }

    const entries = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; params?: { mcpServers?: unknown[] } });
    const sessionNew = entries.find((e) => e.method === "session/new");
    expect(sessionNew?.params?.mcpServers).toEqual([]);
    expect(entries.filter((e) => e.method === "session/prompt").length).toBe(3);
  });

  test("TaskSession direct ACP loop uses pre_capture_frame, inline post-action shots, mid-task steer, and preserves annotations", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });

    let captureCalls = 0;
    let overlayDraws = 0;
    let overlayClears = 0;
    const sentTurns: Array<{ text: string; imageBase64?: string }> = [];
    const executedPoints: Array<{ x?: number; y?: number }> = [];
    let session!: TaskSession;

    const fakeSession: AcpLiveSession = {
      sessionId: "direct-1",
      async sendTurn(input) {
        sentTurns.push({ text: input.text, imageBase64: input.imageBase64 });
        if (sentTurns.length === 1) {
          return '{"actions":[{"action":"click","x":500,"y":500,"intent":"첫 클릭"}]}';
        }
        if (sentTurns.length === 2) {
          // Inject mid-task steering during turn 2
          session.steerTask("버튼 위치에 동그라미로 표시만 해줘");
          return '{"actions":[{"action":"click","x":250,"y":250,"intent":"둘째 클릭"}]}';
        }
        return '{"annotate":[{"kind":"circle","x":250,"y":250,"radius":30,"label":"여기"}],"done":true,"summary":"표시 완료"}';
      },
      close() {},
    };

    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      getActiveActionSelection: () => ({
        actionProvider: "antigravity",
        actionModel: "gemini-helium",
        actionEffort: "medium",
        escalationEnabled: false,
        escalationProvider: "antigravity",
        escalationModel: "gemini-helium",
        escalationEffort: "medium",
      }),
      runAcpDirectTask: async () => ({
        session: fakeSession,
        modelLabel: "AGY · Gemini Helium (Medium)",
        cleanup: () => {},
      }),
      send: (msg) => {
        if (msg.type === "capture_screenshot") {
          captureCalls += 1;
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: `SHOT_${captureCalls}`,
              frameHash: `h-${captureCalls}`,
              activeApp: "Finder",
              windowId: "w1",
              screenWidth: 1000,
              screenHeight: 1000,
            }),
          );
        } else if (msg.type === "execute_action") {
          executedPoints.push({ x: msg.params.x, y: msg.params.y });
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        } else if (msg.type === "overlay_draw") {
          overlayDraws += 1;
        } else if (msg.type === "overlay_clear") {
          overlayClears += 1;
        }
      },
    });

    // Seed pre-capture frame right before starting task -> 0 initial capture calls!
    session.handleShellMessage({
      type: "pre_capture_frame",
      base64Jpeg: "PRECAP_0",
      frameHash: "h-pre",
      activeApp: "Safari",
      windowId: "w0",
      screenWidth: 1000,
      screenHeight: 1000,
    });

    await session.startTask("direct-loop-1", "설정 찾아서 표시해줘");

    expect(sentTurns.length).toBe(3);
    expect(sentTurns[0]!.imageBase64).toBe("PRECAP_0");
    expect(sentTurns[1]!.imageBase64).toBe("SHOT_1");
    expect(sentTurns[2]!.imageBase64).toBe("SHOT_2");
    expect(sentTurns[2]!.text).toContain("버튼 위치에 동그라미로 표시만 해줘");
    expect(captureCalls).toBe(2); // ONLY post-action shots, 0 initial shot!
    expect(executedPoints).toEqual([
      { x: 500, y: 500 },
    ]); // Stale (250, 250) click was safely skipped because mid-task steer arrived!
    expect(overlayDraws).toBe(1);
    expect(overlayClears).toBe(0); // Annotations persist until user dismisses!
  });

  test("screen_annotate MCP bridge tool posts normalized shapes to /mcp/annotate", async () => {
    expect(SOFTDIVE_MCP_TOOLS.some((t) => t.name === "screen_annotate")).toBe(true);
    let capturedPath = "";
    let capturedBody: Record<string, unknown> = {};
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedPath = new URL(String(input)).pathname;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return Response.json({ ok: true, count: 1, summary: "화면에 1개 안내 표시 완료" });
    }) as unknown as typeof fetch;

    const resp = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "screen_annotate",
          arguments: {
            display: 2,
            shapes: [{ kind: "arrow", x1: 100, y1: 100, x2: 300, y2: 200, label: "여기 클릭" }],
          },
        },
      },
      "http://127.0.0.1:4789",
      mockFetch,
    );
    expect(capturedPath).toBe("/mcp/annotate");
    expect(capturedBody.display).toBe(2);
    expect((resp?.result as { isError?: boolean })?.isError).toBe(false);
  });

  test("waits after action and retries post-action screenshot once when frame hash matches initialShot", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });

    let captureCalls = 0;
    let actionDoneAt = 0;
    let firstCaptureAt = 0;
    const sentTurns: Array<{ text: string; imageBase64?: string }> = [];
    let session!: TaskSession;

    const fakeSession: AcpLiveSession = {
      sessionId: "retry-1",
      async sendTurn(input) {
        sentTurns.push({ text: input.text, imageBase64: input.imageBase64 });
        if (sentTurns.length === 1) {
          return '{"actions":[{"action":"click","x":500,"y":500,"intent":"시작 클릭"}]}';
        }
        return '{"done":true,"summary":"완료"}';
      },
      close() {},
    };

    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      postActionSettleMs: 30,
      postActionRetryMs: 40,
      getActiveActionSelection: () => ({
        actionProvider: "antigravity",
        actionModel: "gemini-helium",
        actionEffort: "medium",
        escalationEnabled: false,
        escalationProvider: "antigravity",
        escalationModel: "gemini-helium",
        escalationEffort: "medium",
      }),
      runAcpDirectTask: async () => ({
        session: fakeSession,
        modelLabel: "AGY · Gemini Helium (Medium)",
        cleanup: () => {},
      }),
      send: (msg) => {
        if (msg.type === "execute_action") {
          actionDoneAt = Date.now();
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        } else if (msg.type === "capture_screenshot") {
          captureCalls += 1;
          const isFirst = captureCalls === 1;
          if (isFirst) firstCaptureAt = Date.now();
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: isFirst ? "START_SCREEN" : "GRID_SCREEN",
              frameHash: isFirst ? "h-start" : "h-grid",
              activeApp: "Safari",
              windowId: "w1",
              screenWidth: 1000,
              screenHeight: 1000,
            }),
          );
        }
      },
    });

    session.handleShellMessage({
      type: "pre_capture_frame",
      base64Jpeg: "START_SCREEN",
      frameHash: "h-start",
      activeApp: "Safari",
      windowId: "w0",
      screenWidth: 1000,
      screenHeight: 1000,
    });

    await session.startTask("retry-task-1", "시작 버튼 클릭");

    expect(captureCalls).toBe(2);
    expect(firstCaptureAt - actionDoneAt).toBeGreaterThanOrEqual(25);
    expect(sentTurns[1]!.imageBase64).toBe("GRID_SCREEN");
  });

  test("does not retry post-action screenshot when first post-action frame already changed", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });

    let captureCalls = 0;
    const sentTurns: Array<{ text: string; imageBase64?: string }> = [];
    let session!: TaskSession;

    const fakeSession: AcpLiveSession = {
      sessionId: "no-retry-1",
      async sendTurn(input) {
        sentTurns.push({ text: input.text, imageBase64: input.imageBase64 });
        if (sentTurns.length === 1) {
          return '{"actions":[{"action":"click","x":500,"y":500,"intent":"시작 클릭"}]}';
        }
        return '{"done":true,"summary":"완료"}';
      },
      close() {},
    };

    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      postActionSettleMs: 30,
      postActionRetryMs: 40,
      getActiveActionSelection: () => ({
        actionProvider: "antigravity",
        actionModel: "gemini-helium",
        actionEffort: "medium",
        escalationEnabled: false,
        escalationProvider: "antigravity",
        escalationModel: "gemini-helium",
        escalationEffort: "medium",
      }),
      runAcpDirectTask: async () => ({
        session: fakeSession,
        modelLabel: "AGY · Gemini Helium (Medium)",
        cleanup: () => {},
      }),
      send: (msg) => {
        if (msg.type === "execute_action") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        } else if (msg.type === "capture_screenshot") {
          captureCalls += 1;
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "GRID_SCREEN",
              frameHash: "h-grid",
              activeApp: "Safari",
              windowId: "w1",
              screenWidth: 1000,
              screenHeight: 1000,
            }),
          );
        }
      },
    });

    session.handleShellMessage({
      type: "pre_capture_frame",
      base64Jpeg: "START_SCREEN",
      frameHash: "h-start",
      activeApp: "Safari",
      windowId: "w0",
      screenWidth: 1000,
      screenHeight: 1000,
    });

    await session.startTask("no-retry-task-1", "시작 버튼 클릭");

    expect(captureCalls).toBe(1);
    expect(sentTurns[1]!.imageBase64).toBe("GRID_SCREEN");
  });

  test("yields to user_input_activity without executing stale clicks, waits for idle, and resumes with fresh screenshot", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });

    const executedPoints: Array<{ x?: number; y?: number }> = [];
    const statusMessages: string[] = [];
    const sentTurns: Array<{ text: string; imageBase64?: string }> = [];
    let yieldSentAt = 0;
    let firstCaptureAt = 0;
    let captureCalls = 0;
    let session!: TaskSession;

    const fakeSession: AcpLiveSession = {
      sessionId: "yield-1",
      async sendTurn(input) {
        sentTurns.push({ text: input.text, imageBase64: input.imageBase64 });
        if (sentTurns.length === 1) {
          yieldSentAt = Date.now();
          session.handleShellMessage({ type: "user_input_activity", kind: "mouse" });
          return '{"actions":[{"action":"click","x":500,"y":500,"intent":"이전 클릭"}]}';
        }
        if (sentTurns.length === 2) {
          return '{"actions":[{"action":"click","x":300,"y":300,"intent":"새 클릭"}]}';
        }
        return '{"done":true,"summary":"완료"}';
      },
      close() {},
    };

    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      userYieldIdleMs: 60,
      postActionSettleMs: 10,
      postActionRetryMs: 10,
      getActiveActionSelection: () => ({
        actionProvider: "antigravity",
        actionModel: "gemini-helium",
        actionEffort: "medium",
        escalationEnabled: false,
        escalationProvider: "antigravity",
        escalationModel: "gemini-helium",
        escalationEffort: "medium",
      }),
      runAcpDirectTask: async () => ({
        session: fakeSession,
        modelLabel: "AGY · Gemini Helium (Medium)",
        cleanup: () => {},
      }),
      send: (msg) => {
        if (msg.type === "status" && msg.message) {
          statusMessages.push(msg.message);
        } else if (msg.type === "execute_action") {
          executedPoints.push({ x: msg.params.x, y: msg.params.y });
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        } else if (msg.type === "capture_screenshot") {
          captureCalls += 1;
          if (captureCalls === 1) firstCaptureAt = Date.now();
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: captureCalls === 1 ? "FRESH_AFTER_USER" : "AFTER_CLICK",
              frameHash: `h-${captureCalls}`,
              activeApp: "Safari",
              windowId: "w1",
              screenWidth: 1000,
              screenHeight: 1000,
            }),
          );
        }
      },
    });

    session.handleShellMessage({
      type: "pre_capture_frame",
      base64Jpeg: "INIT_SCREEN",
      frameHash: "h-init",
      activeApp: "Safari",
      windowId: "w0",
      screenWidth: 1000,
      screenHeight: 1000,
    });

    await session.startTask("yield-task-1", "사용자 양보 테스트");

    expect(executedPoints).toEqual([{ x: 300, y: 300 }]);
    expect(statusMessages).toContain("사용자 입력 대기 중");
    expect(firstCaptureAt - yieldSentAt).toBeGreaterThanOrEqual(50);
    expect(sentTurns[1]!.imageBase64).toBe("FRESH_AFTER_USER");
    expect(sentTurns[1]!.text).toContain("Yielded to user input");
  });

  test("extends user-yield idle timer while repeated user_input_activity events arrive", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });

    let firstInputAt = 0;
    let freshCaptureAt = 0;
    let session!: TaskSession;

    const fakeSession: AcpLiveSession = {
      sessionId: "yield-debounce-1",
      async sendTurn(input) {
        if (input.imageBase64 === "INIT_SCREEN") {
          firstInputAt = Date.now();
          session.handleShellMessage({ type: "user_input_activity", kind: "keyboard" });
          setTimeout(() => {
            session.handleShellMessage({ type: "user_input_activity", kind: "mouse" });
          }, 35);
          return '{"actions":[{"action":"click","x":500,"y":500,"intent":"클릭"}]}';
        }
        return '{"done":true,"summary":"완료"}';
      },
      close() {},
    };

    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      userYieldIdleMs: 60,
      postActionSettleMs: 10,
      postActionRetryMs: 10,
      getActiveActionSelection: () => ({
        actionProvider: "antigravity",
        actionModel: "gemini-helium",
        actionEffort: "medium",
        escalationEnabled: false,
        escalationProvider: "antigravity",
        escalationModel: "gemini-helium",
        escalationEffort: "medium",
      }),
      runAcpDirectTask: async () => ({
        session: fakeSession,
        modelLabel: "AGY · Gemini Helium (Medium)",
        cleanup: () => {},
      }),
      send: (msg) => {
        if (msg.type === "capture_screenshot") {
          freshCaptureAt = Date.now();
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "AFTER_USER_IDLE",
              frameHash: "h-after",
              activeApp: "Safari",
              windowId: "w1",
              screenWidth: 1000,
              screenHeight: 1000,
            }),
          );
        }
      },
    });

    session.handleShellMessage({
      type: "pre_capture_frame",
      base64Jpeg: "INIT_SCREEN",
      frameHash: "h-init",
      activeApp: "Safari",
      windowId: "w0",
      screenWidth: 1000,
      screenHeight: 1000,
    });

    await session.startTask("yield-debounce-task", "연속 입력 양보 테스트");

    expect(freshCaptureAt - firstInputAt).toBeGreaterThanOrEqual(85);
  });

  test("emits English live captions when getUiLanguage returns 'en'", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });
    const statusMessages: string[] = [];
    let session!: TaskSession;

    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      getUiLanguage: () => "en",
      userYieldIdleMs: 20,
      postActionSettleMs: 10,
      postActionRetryMs: 10,
      getActiveActionSelection: () => ({
        actionProvider: "antigravity",
        actionModel: "gemini-helium",
        actionEffort: "medium",
        escalationEnabled: false,
        escalationProvider: "antigravity",
        escalationModel: "gemini-helium",
        escalationEffort: "medium",
      }),
      runExternalTask: async () => {
        await session.mcpObserveScreen(false);
        await session.mcpExecuteActionBatch([{ action: "click", x: 100, y: 100 }]);
        session.handleShellMessage({ type: "user_input_activity", kind: "mouse" });
        return { summary: "Done.", modelLabel: "AGY · Helium (Medium)" };
      },
      send: (msg) => {
        if (msg.type === "status" && msg.message) {
          statusMessages.push(msg.message);
        } else if (msg.type === "capture_screenshot") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "AAAA",
              frameHash: "h1",
              activeApp: "Safari",
              windowId: "w1",
              screenWidth: 1000,
              screenHeight: 1000,
            }),
          );
        } else if (msg.type === "execute_action") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        }
      },
    });

    await session.startTask("en-caption-task", "Open Safari");

    expect(statusMessages).toContain("Checking screen");
    expect(statusMessages).toContain("Clicking");
    expect(statusMessages).toContain("Waiting for your input");
  });

  test("POST /settings updates and returns uiLanguage", async () => {
    const dir = makeTmpDir();
    const srv = startSoftdiveServer({
      mockMode: true,
      port: 0,
      host: "127.0.0.1",
      usageFilePath: join(dir, "usage.json"),
    });
    try {
      const res = await fetch(`http://${srv.host}:${srv.port}/settings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${srv.authToken}`,
        },
        body: JSON.stringify({ uiLanguage: "en" }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { ok: boolean; uiLanguage: string };
      expect(data.ok).toBe(true);
      expect(data.uiLanguage).toBe("en");
    } finally {
      srv.stop();
    }
  });

  test("honors model-specified duration_ms in wait actions with 50..5000ms clamping", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });
    const seenDurations: Array<number | undefined> = [];
    let session!: TaskSession;

    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      getActiveActionSelection: () => ({
        actionProvider: "claude",
        actionModel: "haiku",
        actionEffort: "medium",
        escalationEnabled: false,
        escalationProvider: "claude",
        escalationModel: "haiku",
        escalationEffort: "medium",
      }),
      runExternalTask: async () => {
        await session.mcpExecuteActionBatch(
          [
            { action: "wait", duration_ms: 150 },
            { action: "wait", duration_ms: 10 },
            { action: "wait", duration_ms: 12000 },
            { action: "wait" },
          ],
          undefined,
          true,
        );
        return { summary: "Done.", modelLabel: "Claude · Haiku (Medium)" };
      },
      send: (msg) => {
        if (msg.type === "capture_screenshot") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "AAAA",
              frameHash: "h1",
              activeApp: "Safari",
              windowId: "w1",
              screenWidth: 1000,
              screenHeight: 1000,
            }),
          );
        } else if (msg.type === "execute_action") {
          if (msg.action === "wait") {
            seenDurations.push(msg.params.durationMs);
          }
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        }
      },
    });

    await session.startTask("wait-duration-task", "Wait briefly");
    expect(seenDurations).toEqual([150, 50, 5000, 500]);
  });

  test("mcpDomAct enforces hybridDomEnabled toggle and routes browsers to AX tree", async () => {
    const dir = makeTmpDir();
    const config = loadConfig({
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const budget = new BudgetTracker({
      filePath: join(dir, "usage.json"),
      warnUsd: 30,
      limitUsd: 35,
    });

    let hybridEnabled = false;
    let activeApp = "Google Chrome";
    let axTreeCalls = 0;
    let approvalCalls = 0;
    const executedActions: Array<{ action: string; x?: number; y?: number; text?: string }> = [];

    let session!: TaskSession;
    session = new TaskSession({
      config,
      provider: new MockComputerUseProvider(),
      budget,
      isHybridDomEnabled: () => hybridEnabled,
      postActionSettleMs: 5,
      send: (msg) => {
        if (msg.type === "capture_screenshot") {
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "AAAA",
              frameHash: "h1",
              activeApp,
              windowId: "w1",
              screenWidth: 1440,
              screenHeight: 900,
            }),
          );
        } else if (msg.type === "ax_tree") {
          axTreeCalls += 1;
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "ax_tree_result",
              requestId: msg.requestId,
              appName: activeApp,
              windowTitle: "Sign In",
              windowId: "w1",
              available: true,
              truncated: false,
              elements: [
                { ref: "@a1", role: "button", title: "검색", x: 320, y: 180, left: 288, top: 164, width: 64, height: 32, enabled: true },
                { ref: "@a2", role: "secure_textfield", title: "비밀번호", x: 400, y: 260, left: 300, top: 242, width: 200, height: 36, enabled: true },
                { ref: "@a3", role: "link", title: "홈", x: 100, y: 80, left: 80, top: 68, width: 40, height: 24, enabled: true },
              ],
            }),
          );
        } else if (msg.type === "execute_action") {
          executedActions.push({
            action: msg.action,
            x: msg.params.x,
            y: msg.params.y,
            text: msg.params.text,
          });
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            }),
          );
        } else if (msg.type === "request_approval") {
          approvalCalls += 1;
          queueMicrotask(() =>
            session.handleShellMessage({
              type: "approval_response",
              requestId: msg.requestId,
              approved: false,
            }),
          );
        }
      },
    });

    const blocked = await session.mcpDomAct({ mode: "snapshot" });
    expect(blocked.ok).toBe(false);
    expect(axTreeCalls).toBe(0);

    const obsDisabled = await session.mcpObserveScreen(false);
    expect(obsDisabled.ok).toBe(true);
    expect(obsDisabled.domText).toBeUndefined();
    expect(axTreeCalls).toBe(0);

    hybridEnabled = true;
    const obsChrome = await session.mcpObserveScreen(false);
    expect(obsChrome.ok).toBe(true);
    expect(obsChrome.domText).toContain("[UI Tree] Google Chrome");
    expect(obsChrome.domText).toContain('@a1 button "검색" (222, 200)');
    expect(axTreeCalls).toBe(1);

    const axClick = await session.mcpDomAct({
      mode: "act",
      actions: [{ op: "click", matchText: "검색", matchRole: "button", intent: "검색 클릭" }],
    });
    expect(axClick.ok).toBe(true);
    expect(axClick.summary).toContain("AX executed 1/1");
    expect(executedActions[0]).toEqual({ action: "click", x: 320, y: 180, text: undefined });

    const secureFill = await session.mcpDomAct({
      mode: "act",
      actions: [{ op: "fill", ref: "@a2", value: "secret123", intent: "비밀번호 입력" }],
    });
    expect(approvalCalls).toBe(1);
    expect(secureFill.ok).toBe(false);
    expect(executedActions.length).toBe(1);

    activeApp = "Safari";
    const obsSafari = await session.mcpObserveScreen(false);
    expect(obsSafari.ok).toBe(true);
    expect(obsSafari.domText).toContain("[UI Tree] Safari");
    const safariSnap = await session.mcpDomAct({ mode: "snapshot" });
    expect(safariSnap.ok).toBe(true);
    expect(safariSnap.domText).toContain("[UI Tree] Safari");
  });
});
