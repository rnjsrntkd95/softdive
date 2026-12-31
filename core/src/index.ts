import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { KeepAwakeGuard } from "./awake.ts";
import { BudgetTracker } from "./budget.ts";
import {
  CliTaskRunner,
  ProviderManager,
  type ProviderSelectionPatch,
} from "./cli-runner.ts";
import {
  LIVE_MODEL_CATALOG,
  loadConfig,
  type SoftdiveConfig,
} from "./config.ts";
import type { DomAction } from "./dom.ts";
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
import { MemoryManager } from "./memory.ts";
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
  authToken: string;
  stop: () => void;
  budget: BudgetTracker;
}

export interface SoftdiveServerOptions {
  providerBaseDir?: string;
  authToken?: string;
}

export function startSoftdiveServer(
  overrides?: Partial<SoftdiveConfig>,
  options?: SoftdiveServerOptions,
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
  const mcpBridgeTs = resolve(import.meta.dir, "./mcp-bridge.ts");
  const mcpBridgeJs = resolve(import.meta.dir, "./mcp-bridge.js");
  const mcpBridgePath = existsSync(mcpBridgeTs) ? mcpBridgeTs : mcpBridgeJs;

  const providerManager = new ProviderManager({
    mockMode: config.mockMode,
    baseDir: options?.providerBaseDir,
  });
  if (!config.mockMode) {
    providerManager.warmAuthCache();
  }
  if (!overrides?.liveModel && !process.env.SOFTDIVE_LIVE_MODEL) {
    config.liveModel = providerManager.getLiveModel(config.liveModel);
  }
  const cliRunner = new CliTaskRunner(providerManager);

  const authToken =
    options?.authToken?.trim() ||
    process.env.SOFTDIVE_AUTH_TOKEN?.trim() ||
    randomBytes(32).toString("hex");
  const tokenFilePath = join(providerManager.baseDir, "core.token");
  if (!config.mockMode) {
    try {
      mkdirSync(providerManager.baseDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(providerManager.baseDir, 0o700);
      } catch {}
      writeFileSync(tokenFilePath, `${authToken}\n`, { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(tokenFilePath, 0o600);
      } catch {}
    } catch (err) {
      console.log(
        `[Softdive Core] 토큰 파일 저장 건너뜀: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const isLocalHostHeader = (host: string): boolean =>
    /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host.trim());

  let actualPort = config.port;
  const isSameLocalOrigin = (origin: string): boolean => {
    const normalized = origin.trim().toLowerCase();
    return (
      normalized === `http://127.0.0.1:${actualPort}` ||
      normalized === `http://localhost:${actualPort}`
    );
  };

  const tokensMatch = (candidate: string): boolean => {
    if (!candidate) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(authToken, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const jsonResp = (data: unknown, init?: ResponseInit) => Response.json(data, init);

  if (!config.mockMode && !config.liveApiKey) {
    console.log(
      "[Softdive Core] GEMINI_LIVE_API_KEY가 비어 있습니다. 실시간 음성 사용 시 설정(⌘,)에서 무료 티어 키를 등록해 주세요.",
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

  const memoryManager = new MemoryManager({
    baseDir: providerManager.baseDir,
    defaultEnabled: config.memoryEnabled,
    consolidateWithModel: config.mockMode
      ? undefined
      : (prompt, signal) =>
          cliRunner.runTextPrompt(providerManager.getSelection(), prompt, signal),
  });

  let separateLiveKey = config.liveFreeTier ? config.liveApiKey : "";
  let hybridDomEnabled = config.hybridDomEnabled;
  let uiLanguage: "en" | "ko" = "ko";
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
      const hostHeader = req.headers.get("host");
      if (hostHeader && !isLocalHostHeader(hostHeader)) {
        return jsonResp({ ok: false, error: "forbidden_host" }, { status: 403 });
      }
      const secFetchSite = req.headers.get("sec-fetch-site")?.toLowerCase();
      if (secFetchSite === "cross-site") {
        return jsonResp({ ok: false, error: "forbidden_origin" }, { status: 403 });
      }
      const origin = req.headers.get("origin");
      const isDevEndpoint =
        url.pathname === "/trigger" ||
        url.pathname === "/preview" ||
        url.pathname === "/bench" ||
        url.pathname === "/voice" ||
        url.pathname === "/bench-report";
      const sameOriginAllowedPath =
        url.pathname === "/live" ||
        (config.devEndpointsEnabled &&
          (url.pathname === "/voice" ||
            url.pathname === "/bench" ||
            url.pathname === "/bench-report"));
      if (origin !== null) {
        if (!sameOriginAllowedPath || !isSameLocalOrigin(origin)) {
          return jsonResp({ ok: false, error: "forbidden_origin" }, { status: 403 });
        }
      }
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 405 });
      }
      const authHeader = req.headers.get("authorization") ?? "";
      const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
        ? authHeader.slice(7).trim()
        : "";
      const isWsUpgrade =
        req.headers.get("upgrade")?.toLowerCase() === "websocket";
      const allowsQueryToken =
        isWsUpgrade ||
        (config.devEndpointsEnabled &&
          (url.pathname === "/voice" || url.pathname === "/bench"));
      const queryToken = allowsQueryToken ? (url.searchParams.get("token")?.trim() ?? "") : "";
      if (!tokensMatch(bearerToken || queryToken)) {
        return jsonResp({ ok: false, error: "unauthorized" }, { status: 401 });
      }
      if (isDevEndpoint && !config.devEndpointsEnabled) {
        return jsonResp({ ok: false, error: "not_found" }, { status: 404 });
      }
      if (url.pathname === "/health") {
        const selection = providerManager.getSelection();
        const warmStatus = cliRunner.getWarmStatus();
        return jsonResp({
          ok: true,
          service: "softdive-core",
          mockMode: config.mockMode,
          disableAX: config.disableAX,
          connectedShell: latestSession !== null,
          actionProvider: selection.actionProvider,
          actionModel: selection.actionModel,
          actionEffort: selection.actionEffort,
          escalationEnabled: selection.escalationEnabled,
          escalationProvider: selection.escalationProvider,
          escalationModel: selection.escalationModel,
          escalationEffort: selection.escalationEffort,
          warmCliProvider: warmStatus.provider,
          warmCliReady: warmStatus.ready,
          hasApiKey: config.mockMode || Boolean(config.apiKey),
          hasSeparateLiveKey: Boolean(separateLiveKey),
          defaultModel: config.defaultModel,
          liveModel: config.liveModel,
          liveFreeTier: config.liveFreeTier,
          liveIdleTimeoutMs: config.liveIdleTimeoutMs,
          liveVideoFps: config.liveVideoFps,
          liveSessions: activeLiveControllers.size,
          thinkingLevel: config.thinkingLevel,
          cruiseThinkingLevel: config.cruiseThinkingLevel,
          adaptiveThinking: config.adaptiveThinking,
          recoveryThinkingLevel: config.recoveryThinkingLevel,
          mediaResolution: config.mediaResolution,
          maxScreenshotsInContext: config.maxScreenshotsInContext,
          pruneKeepScreenshots: config.pruneKeepScreenshots,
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
          memoryEnabled: memoryManager.isEnabled(),
          memoryCount: memoryManager.getItemCount(),
          devEndpointsEnabled: config.devEndpointsEnabled,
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
          memoryEnabled?: boolean;
          uiLanguage?: "en" | "ko";
          apiKey?: string;
          liveApiKey?: string;
          liveModel?: string;
          warnUsd?: number;
          limitUsd?: number;
        } = {};
        try {
          body = (await req.json()) as {
            keepAwakeEnabled?: boolean;
            hybridDomEnabled?: boolean;
            memoryEnabled?: boolean;
            uiLanguage?: "en" | "ko";
            apiKey?: string;
            liveApiKey?: string;
            liveModel?: string;
            warnUsd?: number;
            limitUsd?: number;
          };
        } catch {
          return jsonResp(
            { ok: false, error: "invalid_json" },
            { status: 400 },
          );
        }
        if (
          body.liveModel !== undefined &&
          (typeof body.liveModel !== "string" ||
            !LIVE_MODEL_CATALOG.some((m) => m.id === body.liveModel))
        ) {
          return jsonResp(
            { ok: false, error: "invalid_live_model" },
            { status: 400 },
          );
        }
        if (typeof body.keepAwakeEnabled === "boolean") {
          keepAwake.setEnabled(body.keepAwakeEnabled);
        }
        if (typeof body.hybridDomEnabled === "boolean") {
          hybridDomEnabled = body.hybridDomEnabled;
        }
        if (typeof body.memoryEnabled === "boolean") {
          memoryManager.setEnabled(body.memoryEnabled);
        }
        if (body.uiLanguage === "en" || body.uiLanguage === "ko") {
          uiLanguage = body.uiLanguage;
        }
        const prevLiveApiKey = config.liveApiKey;
        const prevLiveModel = config.liveModel;
        if (typeof body.liveModel === "string") {
          config.liveModel = providerManager.setLiveModel(body.liveModel);
        }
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
        const liveModelChanged = config.liveModel !== prevLiveModel;
        for (const lc of activeLiveControllers) {
          if (liveKeyChanged) {
            lc.handleApiKeyUpdated();
          } else if (liveModelChanged) {
            lc.handleModelUpdated();
          } else {
            lc.syncSettings();
          }
        }
        return jsonResp({
          ok: true,
          keepAwakeEnabled: keepAwake.isEnabled(),
          keepAwakeActive: keepAwake.isActive(),
          hybridDomEnabled,
          memoryEnabled: memoryManager.isEnabled(),
          memoryCount: memoryManager.getItemCount(),
          uiLanguage,
          hasApiKey: config.mockMode || Boolean(config.apiKey),
          hasSeparateLiveKey: Boolean(separateLiveKey),
          liveModel: config.liveModel,
          liveFreeTier: config.liveFreeTier,
          warnUsd: budget.getWarnUsd(),
          limitUsd: budget.getLimitUsd(),
        });
      }

      if (url.pathname === "/memory" && req.method === "GET") {
        return jsonResp({ ok: true, ...memoryManager.getSnapshot() });
      }

      if (url.pathname === "/memory" && req.method === "POST") {
        let body: { enabled?: boolean; content?: string; clear?: boolean } = {};
        try {
          body = (await req.json()) as {
            enabled?: boolean;
            content?: string;
            clear?: boolean;
          };
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        try {
          if (typeof body.enabled === "boolean") {
            memoryManager.setEnabled(body.enabled);
          }
          if (body.clear === true) {
            const cleared = memoryManager.clear();
            latestSession?.clearRecentTasks();
            return jsonResp({ ok: true, ...cleared });
          }
          if (typeof body.content === "string") {
            const saved = memoryManager.setContent(body.content);
            return saved.tooLong
              ? jsonResp({ ok: false, error: "too_long", ...saved }, { status: 400 })
              : jsonResp({ ok: true, ...saved });
          }
          return jsonResp({ ok: true, ...memoryManager.getSnapshot() });
        } catch {
          return jsonResp({ ok: false, error: "memory_write_failed" }, { status: 500 });
        }
      }

      if (url.pathname === "/providers" && req.method === "GET") {
        const refresh = url.searchParams.get("refresh") === "1";
        const snapshot = await providerManager.getProvidersSnapshot(config, refresh);
        return jsonResp({ ok: true, ...snapshot });
      }

      if (url.pathname === "/providers/select" && req.method === "POST") {
        let body: ProviderSelectionPatch = {};
        try {
          body = (await req.json()) as ProviderSelectionPatch;
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (
          body.actionProvider !== undefined &&
          body.actionProvider !== "antigravity" &&
          body.actionProvider !== "claude"
        ) {
          return jsonResp({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        if (
          body.escalationProvider !== undefined &&
          body.escalationProvider !== "antigravity" &&
          body.escalationProvider !== "claude"
        ) {
          return jsonResp({ ok: false, error: "invalid_escalation_provider" }, { status: 400 });
        }
        if (
          body.liveModel !== undefined &&
          (typeof body.liveModel !== "string" ||
            !LIVE_MODEL_CATALOG.some((m) => m.id === body.liveModel))
        ) {
          return jsonResp({ ok: false, error: "invalid_live_model" }, { status: 400 });
        }
        if (typeof body.liveModel === "string") {
          const prevLiveModel = config.liveModel;
          config.liveModel = providerManager.setLiveModel(body.liveModel);
          if (config.liveModel !== prevLiveModel) {
            for (const lc of activeLiveControllers) {
              lc.handleModelUpdated();
            }
          }
        }
        const hasActionPatch =
          body.actionProvider !== undefined ||
          body.actionModel !== undefined ||
          body.actionEffort !== undefined ||
          body.escalationEnabled !== undefined ||
          body.escalationProvider !== undefined ||
          body.escalationModel !== undefined ||
          body.escalationEffort !== undefined;
        if (hasActionPatch) {
          const selection = providerManager.select(body);
          if (!config.mockMode) {
            cliRunner.prewarm(
              selection.actionProvider,
              selection.actionModel,
              selection.actionEffort,
            );
          }
        }
        const snapshot = await providerManager.getProvidersSnapshot(config, false);
        return jsonResp({ ok: true, ...snapshot });
      }

      if (url.pathname === "/providers/add" && req.method === "POST") {
        let body: { provider?: string; startLogin?: boolean } = {};
        try {
          body = (await req.json()) as { provider?: string; startLogin?: boolean };
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (body.provider !== "antigravity" && body.provider !== "claude") {
          return jsonResp({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        const before = await providerManager.getProvidersSnapshot(config, false);
        const loggedInMap = {
          antigravity: before.providers.find((p) => p.id === "antigravity")?.loggedIn ?? false,
          claude: before.providers.find((p) => p.id === "claude")?.loggedIn ?? false,
        };
        providerManager.addProvider(body.provider, loggedInMap);
        let loginStarted = false;
        let loginMessage = "";
        if (body.startLogin && !config.mockMode) {
          const target = before.providers.find((p) => p.id === body.provider);
          if (target && target.installed && !target.loggedIn) {
            const res = providerManager.startOfficialLogin(body.provider);
            loginStarted = res.started;
            loginMessage = res.message;
          }
        }
        const after = await providerManager.getProvidersSnapshot(config, false);
        return jsonResp({ ok: true, ...after, loginStarted, loginMessage });
      }

      if (url.pathname === "/providers/remove" && req.method === "POST") {
        let body: { provider?: string; logout?: boolean } = {};
        try {
          body = (await req.json()) as { provider?: string; logout?: boolean };
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (body.provider !== "antigravity" && body.provider !== "claude") {
          return jsonResp({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        const before = await providerManager.getProvidersSnapshot(config, false);
        const loggedInMap = {
          antigravity: before.providers.find((p) => p.id === "antigravity")?.loggedIn ?? false,
          claude: before.providers.find((p) => p.id === "claude")?.loggedIn ?? false,
        };
        if (body.logout && !config.mockMode) {
          await providerManager.logout(body.provider);
        }
        cliRunner.clearWarmPool(body.provider);
        const removed = providerManager.removeProvider(body.provider, loggedInMap);
        if (!config.mockMode && removed.enabledProviders.includes(removed.selection.actionProvider)) {
          cliRunner.prewarm(
            removed.selection.actionProvider,
            removed.selection.actionModel,
            removed.selection.actionEffort,
          );
        }
        const after = await providerManager.getProvidersSnapshot(config, false);
        return jsonResp({ ok: true, ...after });
      }

      if (url.pathname === "/providers/login" && req.method === "POST") {
        let body: { provider?: string } = {};
        try {
          body = (await req.json()) as { provider?: string };
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (body.provider !== "antigravity" && body.provider !== "claude") {
          return jsonResp({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        const before = await providerManager.getProvidersSnapshot(config, false);
        const loggedInMap = {
          antigravity: before.providers.find((p) => p.id === "antigravity")?.loggedIn ?? false,
          claude: before.providers.find((p) => p.id === "claude")?.loggedIn ?? false,
        };
        providerManager.addProvider(body.provider, loggedInMap);
        if (config.mockMode) {
          return jsonResp({ ok: true, started: false, message: "Mock 모드에서는 로그인을 건너뜁니다." });
        }
        const result = providerManager.startOfficialLogin(body.provider);
        return jsonResp({ ok: result.started, ...result });
      }

      if (url.pathname === "/providers/logout" && req.method === "POST") {
        let body: { provider?: string } = {};
        try {
          body = (await req.json()) as { provider?: string };
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (body.provider !== "antigravity" && body.provider !== "claude") {
          return jsonResp({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        cliRunner.clearWarmPool(body.provider);
        const result = await providerManager.logout(body.provider);
        return jsonResp(result);
      }

      if (url.pathname === "/mcp/observe" && req.method === "POST") {
        if (!latestSession) {
          return jsonResp({ ok: false, error: "no_shell_connected" }, { status: 409 });
        }
        let body: { preferDom?: boolean; display?: number } = {};
        try {
          body = (await req.json()) as { preferDom?: boolean; display?: number };
        } catch {
          body = {};
        }
        return jsonResp(
          await latestSession.mcpObserveScreen(
            Boolean(body.preferDom),
            typeof body.display === "number" ? body.display : undefined,
          ),
        );
      }

      if (url.pathname === "/mcp/act" && req.method === "POST") {
        if (!latestSession) {
          return jsonResp({ ok: false, error: "no_shell_connected" }, { status: 409 });
        }
        let body: {
          actions?: Array<Record<string, unknown>>;
          display?: number;
          skipScreenshot?: boolean;
        } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        return jsonResp(
          await latestSession.mcpExecuteActionBatch(
            body.actions ?? [],
            typeof body.display === "number" ? body.display : undefined,
            Boolean(body.skipScreenshot),
          ),
        );
      }

      if (url.pathname === "/mcp/dom_act" && req.method === "POST") {
        if (!latestSession) {
          return jsonResp({ ok: false, error: "no_shell_connected" }, { status: 409 });
        }
        let body: {
          mode?: "snapshot" | "act";
          actions?: DomAction[];
          risk?: string;
          riskReason?: string;
        } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        return jsonResp(await latestSession.mcpDomAct(body));
      }

      if (url.pathname === "/mcp/annotate" && req.method === "POST") {
        if (!latestSession) {
          return jsonResp({ ok: false, error: "no_shell_connected" }, { status: 409 });
        }
        let body: {
          shapes?: Array<Record<string, unknown>>;
          display?: number;
        } = {};
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        return jsonResp(
          latestSession.mcpAnnotateScreen(
            body.shapes ?? [],
            typeof body.display === "number" ? body.display : undefined,
          ),
        );
      }

      if (url.pathname === "/trigger" && req.method === "POST") {
        if (!latestSession) {
          return jsonResp(
            { ok: false, error: "no_shell_connected" },
            { status: 409 },
          );
        }
        let body: { prompt?: string; taskId?: string } = {};
        try {
          body = (await req.json()) as { prompt?: string; taskId?: string };
        } catch {
          return jsonResp(
            { ok: false, error: "invalid_json" },
            { status: 400 },
          );
        }
        const prompt = (body.prompt ?? "").trim();
        if (!prompt) {
          return jsonResp(
            { ok: false, error: "missing_prompt" },
            { status: 400 },
          );
        }
        const taskId = body.taskId?.trim() || `trigger-${Date.now()}`;
        void latestSession.startTask(taskId, prompt);
        return jsonResp({ ok: true, taskId, prompt });
      }

      if (url.pathname === "/preview" && req.method === "POST") {
        if (!latestShellSend) {
          return jsonResp(
            { ok: false, error: "no_shell_connected" },
            { status: 409 },
          );
        }
        let body: {
          mode?: "idle" | "voice_active" | "acting" | "approval";
          level?: number;
          openSettings?: boolean;
        } = {};
        try {
          body = (await req.json()) as {
            mode?: "idle" | "voice_active" | "acting" | "approval";
            level?: number;
            openSettings?: boolean;
          };
        } catch {
          return jsonResp(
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
        return jsonResp({ ok: true });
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
            return jsonResp({ ok: true });
          } catch {
            return jsonResp({ ok: false, error: "invalid_json" }, { status: 400 });
          }
        }
        return jsonResp({ ok: true, report: lastBenchReport });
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
            } catch {}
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
          } catch {}
        };
        const session = new TaskSession({
          config,
          provider,
          budget,
          send,
          keepAwake,
          memoryManager,
          isHybridDomEnabled: () => hybridDomEnabled,
          getUiLanguage: () => uiLanguage,
          getActiveActionSelection: () => providerManager.getSelection(),
          runAcpDirectTask: async ({ model, effort, signal }) => {
            return await cliRunner.startAgyDirectSession(model, effort, signal);
          },
          runExternalTask: async ({
            provider: cliProvider,
            model,
            effort,
            prompt,
            initialScreenshotBase64,
            signal,
          }) => {
            return await cliRunner.runTask({
              provider: cliProvider,
              model,
              effort,
              prompt,
              initialScreenshotBase64,
              signal,
            });
          },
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
            } catch {}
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

  actualPort = server.port ?? config.port;
  if (!config.mockMode) {
    try {
      providerManager.ensureIsolatedHomes(
        `http://${config.host}:${actualPort}`,
        mcpBridgePath,
        authToken,
      );
      const sel = providerManager.getSelection();
      cliRunner.prewarm(sel.actionProvider, sel.actionModel, sel.actionEffort);
      void cliRunner.pruneSessionLogs();
    } catch (err) {
      console.log(
        `[Softdive Core] 격리 CLI 홈 초기화 건너뜀: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return {
    port: actualPort,
    host: config.host,
    authToken,
    stop: () => {
      for (const lc of activeLiveControllers) {
        lc.dispose();
      }
      activeLiveControllers.clear();
      cliRunner.dispose();
      providerManager.dispose();
      keepAwake.releaseAll();
      if (!config.mockMode) {
        try {
          if (readFileSync(tokenFilePath, "utf8").trim() === authToken) {
            unlinkSync(tokenFilePath);
          }
        } catch {}
      }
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
  const devSuffix =
    process.env.SOFTDIVE_DEV_ENDPOINTS === "1"
      ? `, bench: http://${srv.host}:${srv.port}/bench, voice: http://${srv.host}:${srv.port}/voice`
      : "";
  console.log(
    `[Softdive Core] ${modeLabel} · ${axLabel} server listening on ws://${srv.host}:${srv.port} (health: /health${devSuffix})`,
  );
  console.log(
    `[Softdive Core] Monthly usage: $${srv.budget.getMonthlyUsd().toFixed(4)}`,
  );
}
