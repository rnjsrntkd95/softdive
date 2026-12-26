import { resolve } from "node:path";
import { BudgetTracker } from "./budget.ts";
import { loadConfig, type SoftdiveConfig } from "./config.ts";
import {
  GeminiComputerUseProvider,
  MockComputerUseProvider,
  type ComputerUseProvider,
} from "./gemini.ts";
import type { CoreToShellMessage, ShellToCoreMessage } from "./protocol.ts";
import { TaskSession } from "./session.ts";

export interface RunningSoftdiveServer {
  port: number;
  host: string;
  stop: () => void;
  budget: BudgetTracker;
}

export function startSoftdiveServer(
  overrides?: Partial<SoftdiveConfig>,
): RunningSoftdiveServer {
  const cliMock = process.argv.includes("--mock");
  const cliNoAx = process.argv.includes("--no-ax");
  const config = loadConfig({
    ...overrides,
    mockMode: overrides?.mockMode ?? cliMock,
    disableAX: overrides?.disableAX ?? (cliNoAx || undefined),
  });
  const benchPath = resolve(import.meta.dir, "../../tools/precision-bench.html");

  if (!config.mockMode && !config.apiKey) {
    throw new Error(
      "GEMINI_API_KEY가 설정되지 않았습니다. .env에 키를 넣거나 --mock 모드로 실행하세요.",
    );
  }

  const provider: ComputerUseProvider = config.mockMode
    ? new MockComputerUseProvider()
    : new GeminiComputerUseProvider(config.apiKey);

  const budget = new BudgetTracker({
    filePath: config.usageFilePath,
    warnUsd: config.warnUsd,
    limitUsd: config.limitUsd,
  });

  const sessions = new WeakMap<object, TaskSession>();
  let latestSession: TaskSession | null = null;
  let lastBenchReport: unknown = null;

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        return Response.json({
          ok: true,
          service: "softdive-core",
          mockMode: config.mockMode,
          disableAX: config.disableAX,
          connectedShell: latestSession !== null,
          defaultModel: config.defaultModel,
          escalationModel: config.escalationModel,
          thinkingLevel: config.thinkingLevel,
          imageMaxWidth: config.imageMaxWidth,
          allowEscalation: config.allowEscalation,
          monthlyUsd: budget.getMonthlyUsd(),
          warnUsd: config.warnUsd,
          limitUsd: config.limitUsd,
        });
      }

      if (url.pathname === "/trigger" && req.method === "POST") {
        if (!latestSession) {
          return Response.json(
            { ok: false, error: "no_shell_connected" },
            { status: 409 },
          );
        }
        let body: { prompt?: string; taskId?: string } = {};
        try {
          body = (await req.json()) as { prompt?: string; taskId?: string };
        } catch {
          return Response.json(
            { ok: false, error: "invalid_json" },
            { status: 400 },
          );
        }
        const prompt = (body.prompt ?? "").trim();
        if (!prompt) {
          return Response.json(
            { ok: false, error: "missing_prompt" },
            { status: 400 },
          );
        }
        const taskId = body.taskId?.trim() || `trigger-${Date.now()}`;
        void latestSession.startTask(taskId, prompt);
        return Response.json({ ok: true, taskId, prompt });
      }

      if (url.pathname === "/bench") {
        return new Response(Bun.file(benchPath), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      if (url.pathname === "/bench-report") {
        if (req.method === "POST") {
          try {
            lastBenchReport = await req.json();
            return Response.json({ ok: true });
          } catch {
            return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
          }
        }
        return Response.json({ ok: true, report: lastBenchReport });
      }

      if (srv.upgrade(req)) {
        return undefined;
      }

      return new Response("Softdive Core WebSocket Server", { status: 200 });
    },
    websocket: {
      open(ws) {
        const send = (msg: CoreToShellMessage) => {
          try {
            ws.send(JSON.stringify(msg));
          } catch {
            // Socket already closed
          }
        };
        const session = new TaskSession({
          config,
          provider,
          budget,
          send,
        });
        sessions.set(ws, session);
        latestSession = session;
        session.emitStatus(
          "idle",
          config.defaultModel,
          0,
          config.mockMode ? "Mock 모드 대기 중" : "준비 완료",
        );
      },
      message(ws, raw) {
        const session = sessions.get(ws);
        if (!session) return;
        try {
          const text =
            typeof raw === "string" ? raw : new TextDecoder().decode(raw);
          const msg = JSON.parse(text) as ShellToCoreMessage;
          session.handleShellMessage(msg);
        } catch (err) {
          session.emitStatus(
            "error",
            config.defaultModel,
            0,
            `메시지 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
      close(ws) {
        const session = sessions.get(ws);
        if (session && session.isRunning()) {
          session.abort("menu_stop");
        }
        if (session && latestSession === session) {
          latestSession = null;
        }
        sessions.delete(ws);
      },
    },
  });

  const actualPort = server.port ?? config.port;
  return {
    port: actualPort,
    host: config.host,
    stop: () => server.stop(true),
    budget,
  };
}

if (import.meta.main) {
  const srv = startSoftdiveServer();
  const modeLabel = process.argv.includes("--mock") ? "MOCK" : "LIVE";
  const axLabel = process.argv.includes("--no-ax") ? "AX=OFF (Pure Pixel)" : "AX=ON (Hybrid)";
  console.log(
    `[Softdive Core] ${modeLabel} · ${axLabel} server listening on ws://${srv.host}:${srv.port} (health: /health, bench: http://${srv.host}:${srv.port}/bench)`,
  );
  console.log(
    `[Softdive Core] Monthly usage: $${srv.budget.getMonthlyUsd().toFixed(4)}`,
  );
}
