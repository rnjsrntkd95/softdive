import { resolve } from "node:path";
import { KeepAwakeGuard } from "./awake.ts";
import { BudgetTracker } from "./budget.ts";
import { loadConfig, type SoftdiveConfig } from "./config.ts";
import { EgoBrowserDomBridge } from "./dom.ts";
import {
  GeminiComputerUseProvider,
  MockComputerUseProvider,
  type ComputerUseProvider,
} from "./gemini.ts";
import {
  GeminiLiveProvider,
  LiveVoiceController,
  MockLiveProvider,
  type LiveProvider,
} from "./live.ts";
import type {
  CoreToShellMessage,
  LiveClientToCoreMessage,
  LiveCoreToClientMessage,
  ShellToCoreMessage,
} from "./protocol.ts";
import { TaskSession } from "./session.ts";

interface WsData {
  channel: "shell" | "live";
}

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
  const voicePath = resolve(import.meta.dir, "../../tools/voice-console.html");

  if (!config.mockMode && !config.apiKey) {
    console.log(
      "[Softdive Core] GEMINI_API_KEY가 비어 있습니다. Softdive 설정(⌘,) 또는 POST /settings에서 API 키를 입력해 주세요.",
    );
  }

  const provider: ComputerUseProvider = config.mockMode
    ? new MockComputerUseProvider()
    : new GeminiComputerUseProvider(config.apiKey);

  const liveProvider: LiveProvider = config.mockMode
    ? new MockLiveProvider()
    : new GeminiLiveProvider(config.liveApiKey);

  const budget = new BudgetTracker({
    filePath: config.usageFilePath,
    warnUsd: config.warnUsd,
    limitUsd: config.limitUsd,
  });

  const keepAwake = new KeepAwakeGuard({
    disabled: config.mockMode,
    enabled: config.keepAwakeEnabled,
  });

  let separateLiveKey = config.liveFreeTier ? config.liveApiKey : "";
  let hybridDomEnabled = config.hybridDomEnabled;
  let hybridDomSpace = config.hybridDomSpace;
  const domBridge: EgoBrowserDomBridge | undefined = !config.mockMode
    ? new EgoBrowserDomBridge({ spaceName: hybridDomSpace })
    : undefined;
  const onExitCleanup = () => keepAwake.releaseAll();
  process.once("exit", onExitCleanup);

  const sessions = new WeakMap<object, TaskSession>();
  const liveControllers = new WeakMap<object, LiveVoiceController>();
  const activeLiveControllers = new Set<LiveVoiceController>();
  let latestSession: TaskSession | null = null;
  let latestShellSend: ((msg: CoreToShellMessage) => void) | null = null;
  let lastBenchReport: unknown = null;

  const server = Bun.serve<WsData>({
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
          hasApiKey: config.mockMode || Boolean(config.apiKey),
          hasSeparateLiveKey: Boolean(separateLiveKey),
          defaultModel: config.defaultModel,
          escalationModel: config.escalationModel,
          liveModel: config.liveModel,
          liveFreeTier: config.liveFreeTier,
          liveIdleTimeoutMs: config.liveIdleTimeoutMs,
          liveVideoFps: config.liveVideoFps,
          liveSessions: activeLiveControllers.size,
          thinkingLevel: config.thinkingLevel,
          cruiseThinkingLevel: config.cruiseThinkingLevel,
          adaptiveThinking: config.adaptiveThinking,
          recoveryThinkingLevel: config.recoveryThinkingLevel,
          fastDomModel: config.fastDomModel,
          mediaResolution: config.mediaResolution,
          maxScreenshotsInContext: config.maxScreenshotsInContext,
          pruneKeepScreenshots: config.pruneKeepScreenshots,
          maxDomSnapshotsInContext: config.maxDomSnapshotsInContext,
          pruneKeepDomSnapshots: config.pruneKeepDomSnapshots,
          maxStepsPerTask: config.maxStepsPerTask,
          maxUsdPerTask: config.maxUsdPerTask,
          maxConsecutiveStuckSteps: config.maxConsecutiveStuckSteps,
          warmSessionTtlMs: config.warmSessionTtlMs,
          imageMaxWidth: config.imageMaxWidth,
          allowEscalation: config.allowEscalation,
          verifyWithEscalationModel: config.verifyWithEscalationModel,
          keepAwakeEnabled: keepAwake.isEnabled(),
          keepAwakeActive: keepAwake.isActive(),
          hybridDomEnabled,
          hybridDomSpace,
          pendingApproval: latestSession?.getPendingApproval() ?? null,
          monthlyUsd: budget.getMonthlyUsd(),
          warnUsd: budget.getWarnUsd(),
          limitUsd: budget.getLimitUsd(),
        });
      }

      if (url.pathname === "/settings" && req.method === "POST") {
        let body: {
          keepAwakeEnabled?: boolean;
          hybridDomEnabled?: boolean;
          hybridDomSpace?: string;
          apiKey?: string;
          liveApiKey?: string;
          warnUsd?: number;
          limitUsd?: number;
        } = {};
        try {
          body = (await req.json()) as {
            keepAwakeEnabled?: boolean;
            hybridDomEnabled?: boolean;
            hybridDomSpace?: string;
            apiKey?: string;
            liveApiKey?: string;
            warnUsd?: number;
            limitUsd?: number;
          };
        } catch {
          return Response.json(
            { ok: false, error: "invalid_json" },
            { status: 400 },
          );
        }
        if (typeof body.keepAwakeEnabled === "boolean") {
          keepAwake.setEnabled(body.keepAwakeEnabled);
        }
        if (typeof body.hybridDomEnabled === "boolean") {
          hybridDomEnabled = body.hybridDomEnabled;
        }
        if (typeof body.hybridDomSpace === "string") {
          hybridDomSpace = body.hybridDomSpace.trim() || "auto";
          domBridge?.setSpaceName(hybridDomSpace);
        }
        const prevLiveApiKey = config.liveApiKey;
        if (typeof body.apiKey === "string") {
          config.apiKey = body.apiKey.trim();
          if (provider instanceof GeminiComputerUseProvider) {
            provider.setApiKey(config.apiKey);
          }
          if (!separateLiveKey) {
            config.liveApiKey = config.apiKey;
            if (liveProvider instanceof GeminiLiveProvider) {
              liveProvider.setApiKey(config.liveApiKey);
            }
          }
        }
        if (typeof body.liveApiKey === "string") {
          separateLiveKey = body.liveApiKey.trim();
          config.liveApiKey = separateLiveKey || config.apiKey;
          config.liveFreeTier =
            Boolean(separateLiveKey) && separateLiveKey !== config.apiKey;
          if (liveProvider instanceof GeminiLiveProvider) {
            liveProvider.setApiKey(config.liveApiKey);
          }
        }
        if (typeof body.warnUsd === "number" || typeof body.limitUsd === "number") {
          const nextLimit =
            typeof body.limitUsd === "number" && Number.isFinite(body.limitUsd)
              ? Math.max(1, Math.min(500, body.limitUsd))
              : budget.getLimitUsd();
          const nextWarn =
            typeof body.warnUsd === "number" && Number.isFinite(body.warnUsd)
              ? Math.max(0, Math.min(nextLimit, body.warnUsd))
              : Math.min(budget.getWarnUsd(), nextLimit);
          config.warnUsd = nextWarn;
          config.limitUsd = nextLimit;
          budget.setLimits(nextWarn, nextLimit);
        }
        const liveKeyChanged = config.liveApiKey !== prevLiveApiKey;
        for (const lc of activeLiveControllers) {
          if (liveKeyChanged) {
            lc.handleApiKeyUpdated();
          } else {
            lc.syncSettings();
          }
        }
        return Response.json({
          ok: true,
          keepAwakeEnabled: keepAwake.isEnabled(),
          keepAwakeActive: keepAwake.isActive(),
          hybridDomEnabled,
          hybridDomSpace,
          hasApiKey: config.mockMode || Boolean(config.apiKey),
          hasSeparateLiveKey: Boolean(separateLiveKey),
          liveFreeTier: config.liveFreeTier,
          warnUsd: budget.getWarnUsd(),
          limitUsd: budget.getLimitUsd(),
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

      if (url.pathname === "/preview" && req.method === "POST") {
        if (!latestShellSend) {
          return Response.json(
            { ok: false, error: "no_shell_connected" },
            { status: 409 },
          );
        }
        let body: {
          mode?: "idle" | "hands_free_standby" | "voice_active" | "acting" | "approval";
          level?: number;
          openSettings?: boolean;
        } = {};
        try {
          body = (await req.json()) as {
            mode?: "idle" | "hands_free_standby" | "voice_active" | "acting" | "approval";
            level?: number;
            openSettings?: boolean;
          };
        } catch {
          return Response.json(
            { ok: false, error: "invalid_json" },
            { status: 400 },
          );
        }
        latestShellSend({
          type: "preview_ui",
          mode: body.mode,
          level: typeof body.level === "number" ? body.level : undefined,
          openSettings: Boolean(body.openSettings),
        });
        return Response.json({ ok: true });
      }

      if (url.pathname === "/bench") {
        return new Response(Bun.file(benchPath), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      if (url.pathname === "/voice") {
        return new Response(Bun.file(voicePath), {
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

      if (url.pathname === "/live") {
        if (srv.upgrade(req, { data: { channel: "live" } })) {
          return undefined;
        }
      }

      if (srv.upgrade(req, { data: { channel: "shell" } })) {
        return undefined;
      }

      return new Response("Softdive Core WebSocket Server", { status: 200 });
    },
    websocket: {
      open(ws) {
        if (ws.data.channel === "live") {
          const sendLive = (msg: LiveCoreToClientMessage) => {
            try {
              ws.send(JSON.stringify(msg));
            } catch {
              // Socket already closed
            }
          };
          const controller = new LiveVoiceController({
            config,
            provider: liveProvider,
            budget,
            getShellSession: () => latestSession,
            send: sendLive,
            keepAwake,
            getHybridDomEnabled: () => hybridDomEnabled,
            setHybridDomEnabled: (enabled) => {
              hybridDomEnabled = enabled;
            },
          });
          liveControllers.set(ws, controller);
          activeLiveControllers.add(controller);
          return;
        }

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
          keepAwake,
          domBridge,
          isHybridDomEnabled: () => hybridDomEnabled,
          onTaskEvent: (evt) => {
            for (const lc of activeLiveControllers) {
              lc.notifyTaskEvent(evt);
            }
          },
        });
        sessions.set(ws, session);
        latestSession = session;
        latestShellSend = send;
        session.emitStatus(
          "idle",
          config.defaultModel,
          0,
          config.mockMode ? "Mock 모드 대기 중" : "준비 완료",
        );
      },
      message(ws, raw) {
        if (ws.data.channel === "live") {
          const controller = liveControllers.get(ws);
          if (!controller) return;
          try {
            const text =
              typeof raw === "string" ? raw : new TextDecoder().decode(raw);
            const msg = JSON.parse(text) as LiveClientToCoreMessage;
            controller.handleClientMessage(msg);
          } catch (err) {
            try {
              ws.send(
                JSON.stringify({
                  type: "live_transcript",
                  role: "system",
                  text: `Live 메시지 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
                  final: true,
                } satisfies LiveCoreToClientMessage),
              );
            } catch {
              // Ignore
            }
          }
          return;
        }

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
        if (ws.data.channel === "live") {
          const controller = liveControllers.get(ws);
          if (controller) {
            controller.dispose();
            activeLiveControllers.delete(controller);
            liveControllers.delete(ws);
          }
          return;
        }

        const session = sessions.get(ws);
        if (session && session.isRunning()) {
          session.abort("menu_stop");
        }
        if (session && latestSession === session) {
          latestSession = null;
          latestShellSend = null;
        }
        sessions.delete(ws);
      },
    },
  });

  const actualPort = server.port ?? config.port;
  return {
    port: actualPort,
    host: config.host,
    stop: () => {
      for (const lc of activeLiveControllers) {
        lc.dispose();
      }
      activeLiveControllers.clear();
      keepAwake.releaseAll();
      process.off("exit", onExitCleanup);
      server.stop(true);
    },
    budget,
  };
}

if (import.meta.main) {
  const srv = startSoftdiveServer();
  const modeLabel = process.argv.includes("--mock") ? "MOCK" : "LIVE";
  const axLabel = process.argv.includes("--no-ax") ? "AX=OFF (Pure Pixel)" : "AX=ON (Hybrid)";
  console.log(
    `[Softdive Core] ${modeLabel} · ${axLabel} server listening on ws://${srv.host}:${srv.port} (health: /health, bench: http://${srv.host}:${srv.port}/bench, voice: http://${srv.host}:${srv.port}/voice)`,
  );
  console.log(
    `[Softdive Core] Monthly usage: $${srv.budget.getMonthlyUsd().toFixed(4)}`,
  );
}
