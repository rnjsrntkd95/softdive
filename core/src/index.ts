import { resolve } from "node:path";
import { KeepAwakeGuard } from "./awake.ts";
import { BudgetTracker } from "./budget.ts";
import {
  CliTaskRunner,
  ProviderManager,
  type ProviderSelectionPatch,
} from "./cli-runner.ts";
import { loadConfig, type SoftdiveConfig } from "./config.ts";
import { EgoBrowserDomBridge, type DomAction } from "./dom.ts";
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
import {
  isValidHttpUrl,
  LocalPttVoiceProvider,
  testLocalVoiceConnection,
  type LocalVoiceConfig,
  type VoiceProviderId,
} from "./local-voice.ts";
import { LocalVoiceRuntimeManager } from "./local-voice-runtime.ts";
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

export interface SoftdiveServerOptions {
  providerBaseDir?: string;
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
  const mcpBridgePath = resolve(import.meta.dir, "./mcp-bridge.ts");

  const providerManager = new ProviderManager({
    mockMode: config.mockMode,
    baseDir: options?.providerBaseDir,
  });
  const cliRunner = new CliTaskRunner(providerManager);

  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  const jsonCors = (data: unknown, init?: ResponseInit) =>
    Response.json(data, {
      ...init,
      headers: { ...corsHeaders, ...(init?.headers ?? {}) },
    });

  if (!config.mockMode && !config.liveApiKey) {
    console.log(
      "[Softdive Core] GEMINI_LIVE_API_KEY가 비어 있습니다. 실시간 음성 사용 시 설정(⌘,)에서 무료 티어 키를 등록해 주세요.",
    );
  }

  const provider: ComputerUseProvider = config.mockMode
    ? new MockComputerUseProvider()
    : new GeminiComputerUseProvider(config.apiKey);

  const localVoiceRuntime = new LocalVoiceRuntimeManager({
    baseDir: providerManager.baseDir,
    mockMode: config.mockMode,
  });
  const liveProvider: LiveProvider = config.mockMode
    ? new MockLiveProvider()
    : new GeminiLiveProvider(config.liveApiKey);
  const localVoiceProvider = new LocalPttVoiceProvider({
    getLocalConfig: () => providerManager.getVoiceSettings().local,
    resolveManagedSttUrl: (cfg) => localVoiceRuntime.ensureWorkerUrl(cfg),
  });
  const activeVoiceProvider: LiveProvider = {
    connect(options) {
      if (providerManager.getVoiceSettings().provider === "local_stt") {
        return localVoiceProvider.connect(options);
      }
      return liveProvider.connect(options);
    },
  };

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
  const onExitCleanup = () => {
    localVoiceRuntime.stopWorker();
    keepAwake.releaseAll();
  };
  process.once("exit", onExitCleanup);

  const getProvidersSnap = (forceRefresh = false) => {
    const voice = providerManager.getVoiceSettings();
    const managedReadiness = localVoiceRuntime.getManagedReadiness(voice.local);
    return providerManager.getProvidersSnapshot(config, forceRefresh, managedReadiness);
  };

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
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      if (url.pathname === "/health") {
        const selection = providerManager.getSelection();
        const voice = providerManager.getVoiceSettings();
        const voiceReady =
          voice.provider === "local_stt"
            ? voice.localEnabled &&
              (voice.local.mode === "managed"
                ? localVoiceRuntime.getManagedReadiness(voice.local).ready
                : isValidHttpUrl(voice.local.sttUrl))
            : config.mockMode || Boolean(config.liveApiKey);
        const warmStatus = cliRunner.getWarmStatus();
        return jsonCors({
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
          voiceProvider: voice.provider,
          voiceReady,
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
          return jsonCors(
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
        return jsonCors({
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

      if (url.pathname === "/providers" && req.method === "GET") {
        const refresh = url.searchParams.get("refresh") === "1";
        const snapshot = await getProvidersSnap(refresh);
        return jsonCors({ ok: true, ...snapshot });
      }

      if (url.pathname === "/providers/select" && req.method === "POST") {
        let body: ProviderSelectionPatch = {};
        try {
          body = (await req.json()) as ProviderSelectionPatch;
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (
          body.actionProvider !== undefined &&
          body.actionProvider !== "antigravity" &&
          body.actionProvider !== "claude"
        ) {
          return jsonCors({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        if (
          body.escalationProvider !== undefined &&
          body.escalationProvider !== "antigravity" &&
          body.escalationProvider !== "claude"
        ) {
          return jsonCors({ ok: false, error: "invalid_escalation_provider" }, { status: 400 });
        }
        const selection = providerManager.select(body);
        if (!config.mockMode) {
          cliRunner.prewarm(
            selection.actionProvider,
            selection.actionModel,
            selection.actionEffort,
          );
        }
        const snapshot = await getProvidersSnap(false);
        return jsonCors({ ok: true, ...snapshot });
      }

      if (url.pathname === "/providers/add" && req.method === "POST") {
        let body: { provider?: string; startLogin?: boolean } = {};
        try {
          body = (await req.json()) as { provider?: string; startLogin?: boolean };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (body.provider !== "antigravity" && body.provider !== "claude") {
          return jsonCors({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        const before = await getProvidersSnap(false);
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
        const after = await getProvidersSnap(false);
        return jsonCors({ ok: true, ...after, loginStarted, loginMessage });
      }

      if (url.pathname === "/providers/remove" && req.method === "POST") {
        let body: { provider?: string; logout?: boolean } = {};
        try {
          body = (await req.json()) as { provider?: string; logout?: boolean };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (body.provider !== "antigravity" && body.provider !== "claude") {
          return jsonCors({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        const before = await getProvidersSnap(false);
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
        const after = await getProvidersSnap(false);
        return jsonCors({ ok: true, ...after });
      }

      if (url.pathname === "/providers/voice" && req.method === "POST") {
        let body: {
          provider?: VoiceProviderId;
          localEnabled?: boolean;
          local?: Partial<LocalVoiceConfig>;
        } = {};
        try {
          body = (await req.json()) as {
            provider?: VoiceProviderId;
            localEnabled?: boolean;
            local?: Partial<LocalVoiceConfig>;
          };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (
          body.provider !== undefined &&
          body.provider !== "gemini_live" &&
          body.provider !== "local_stt"
        ) {
          return jsonCors({ ok: false, error: "invalid_voice_provider" }, { status: 400 });
        }
        if (
          typeof body.local?.sttUrl === "string" &&
          body.local.sttUrl.trim() &&
          !isValidHttpUrl(body.local.sttUrl)
        ) {
          return jsonCors(
            { ok: false, error: "invalid_stt_url", message: "유효한 STT URL(http/https)을 입력해 주세요." },
            { status: 400 },
          );
        }
        if (
          typeof body.local?.classifierUrl === "string" &&
          body.local.classifierUrl.trim() &&
          !isValidHttpUrl(body.local.classifierUrl)
        ) {
          return jsonCors(
            { ok: false, error: "invalid_classifier_url", message: "유효한 분류 모델 URL(http/https)을 입력해 주세요." },
            { status: 400 },
          );
        }
        const prevVoice = providerManager.getVoiceSettings();
        const nextProvider =
          body.provider ??
          (body.localEnabled === true && !config.liveApiKey && !config.mockMode
            ? "local_stt"
            : undefined);
        const inferredMode =
          body.local?.mode ??
          (body.local?.sttUrl &&
          !body.local?.managedModelId &&
          !body.local?.customModelPath
            ? "external"
            : undefined);
        const updatedVoice = providerManager.updateVoiceSettings({
          provider: nextProvider,
          localEnabled: body.localEnabled,
          local: inferredMode ? { ...body.local, mode: inferredMode } : body.local,
        });
        if (updatedVoice.provider !== prevVoice.provider) {
          for (const lc of activeLiveControllers) {
            lc.handleVoiceProviderUpdated();
          }
        }
        const snapshot = await getProvidersSnap(true);
        return jsonCors({ ok: true, ...snapshot });
      }

      if (url.pathname === "/providers/voice/models" && req.method === "GET") {
        const voice = providerManager.getVoiceSettings();
        return jsonCors({
          ok: true,
          ...localVoiceRuntime.listModels(
            voice.local.managedModelId,
            voice.local.customModelPath,
          ),
        });
      }

      if (url.pathname === "/providers/voice/models/download" && req.method === "POST") {
        let body: { modelId?: string } = {};
        try {
          body = (await req.json()) as { modelId?: string };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
        const res = localVoiceRuntime.startDownload(modelId, () => {
          const prev = providerManager.getVoiceSettings();
          const shouldAutoActivate =
            prev.provider === "local_stt" || (!config.liveApiKey && !config.mockMode);
          providerManager.updateVoiceSettings({
            localEnabled: true,
            provider: shouldAutoActivate ? "local_stt" : prev.provider,
            local: {
              mode: "managed",
              managedModelId: modelId,
              customModelPath: "",
            },
          });
          for (const lc of activeLiveControllers) {
            lc.handleVoiceProviderUpdated();
          }
        });
        const voice = providerManager.getVoiceSettings();
        return jsonCors(
          {
            ...res,
            models: localVoiceRuntime.listModels(
              voice.local.managedModelId,
              voice.local.customModelPath,
            ),
            providers: await getProvidersSnap(false),
          },
          { status: res.ok ? 200 : 400 },
        );
      }

      if (url.pathname === "/providers/voice/models/select" && req.method === "POST") {
        let body: { modelId?: string; customPath?: string } = {};
        try {
          body = (await req.json()) as { modelId?: string; customPath?: string };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        const customPath = typeof body.customPath === "string" ? body.customPath.trim() : "";
        const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";

        if (customPath) {
          const check = localVoiceRuntime.validateCustomModelPath(customPath);
          if (!check.valid) {
            return jsonCors(
              { ok: false, message: "존재하는 모델 폴더 또는 파일 경로를 입력해 주세요." },
              { status: 400 },
            );
          }
          providerManager.updateVoiceSettings({
            localEnabled: true,
            provider: "local_stt",
            local: {
              mode: "managed",
              managedModelId: "",
              customModelPath: check.resolvedPath,
            },
          });
        } else if (modelId) {
          if (!localVoiceRuntime.isModelDownloaded(modelId)) {
            return jsonCors(
              { ok: false, message: "먼저 모델을 다운로드해 주세요." },
              { status: 400 },
            );
          }
          providerManager.updateVoiceSettings({
            localEnabled: true,
            provider: "local_stt",
            local: {
              mode: "managed",
              managedModelId: modelId,
              customModelPath: "",
            },
          });
        } else {
          return jsonCors({ ok: false, message: "모델 또는 경로를 지정해 주세요." }, { status: 400 });
        }

        for (const lc of activeLiveControllers) {
          lc.handleVoiceProviderUpdated();
        }
        const voice = providerManager.getVoiceSettings();
        return jsonCors({
          ok: true,
          models: localVoiceRuntime.listModels(
            voice.local.managedModelId,
            voice.local.customModelPath,
          ),
          ...(await getProvidersSnap(true)),
        });
      }

      if (url.pathname === "/providers/voice/models/delete" && req.method === "POST") {
        let body: { modelId?: string } = {};
        try {
          body = (await req.json()) as { modelId?: string };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
        const res = localVoiceRuntime.deleteModel(modelId);
        if (!res.ok) {
          return jsonCors(res, { status: 400 });
        }
        const voice = providerManager.getVoiceSettings();
        if (voice.local.managedModelId === modelId) {
          providerManager.updateVoiceSettings({
            local: { managedModelId: "" },
          });
        }
        const updated = providerManager.getVoiceSettings();
        return jsonCors({
          ok: true,
          message: res.message,
          models: localVoiceRuntime.listModels(
            updated.local.managedModelId,
            updated.local.customModelPath,
          ),
          ...(await getProvidersSnap(true)),
        });
      }

      if (url.pathname === "/providers/voice/models/test" && req.method === "POST") {
        let body: { modelId?: string; customPath?: string } = {};
        try {
          body = (await req.json()) as { modelId?: string; customPath?: string };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        const saved = providerManager.getVoiceSettings().local;
        const target: LocalVoiceConfig = {
          ...saved,
          mode: "managed",
          managedModelId:
            typeof body.modelId === "string" ? body.modelId.trim() : saved.managedModelId,
          customModelPath:
            typeof body.customPath === "string" ? body.customPath.trim() : saved.customModelPath,
        };
        if (config.mockMode) {
          const check = localVoiceRuntime.getManagedReadiness(target);
          return jsonCors({
            ok: check.ready,
            message: check.ready ? `모델 정상 (${check.statusText})` : check.statusText,
          });
        }
        try {
          const liveUrl = await localVoiceRuntime.ensureWorkerUrl(target);
          const res = await testLocalVoiceConnection({ ...target, sttUrl: liveUrl, sttModel: "" });
          return jsonCors({
            ok: res.sttOk,
            message: res.sttOk ? "로컬 모델 응답 정상" : res.sttMessage,
          });
        } catch (err) {
          return jsonCors({
            ok: false,
            message: err instanceof Error ? err.message : "모델 테스트 실패",
          });
        }
      }

      if (url.pathname === "/providers/voice/test" && req.method === "POST") {
        let body: { local?: Partial<LocalVoiceConfig> } = {};
        try {
          body = (await req.json()) as { local?: Partial<LocalVoiceConfig> };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        const saved = providerManager.getVoiceSettings().local;
        const target: LocalVoiceConfig = {
          mode: body.local?.mode ?? saved.mode,
          managedModelId:
            typeof body.local?.managedModelId === "string"
              ? body.local.managedModelId.trim()
              : saved.managedModelId,
          customModelPath:
            typeof body.local?.customModelPath === "string"
              ? body.local.customModelPath.trim()
              : saved.customModelPath,
          sttUrl:
            typeof body.local?.sttUrl === "string" ? body.local.sttUrl.trim() : saved.sttUrl,
          sttModel:
            typeof body.local?.sttModel === "string" ? body.local.sttModel.trim() : saved.sttModel,
          language:
            typeof body.local?.language === "string" ? body.local.language.trim() : saved.language,
          classifierUrl:
            typeof body.local?.classifierUrl === "string"
              ? body.local.classifierUrl.trim()
              : saved.classifierUrl,
          classifierModel:
            typeof body.local?.classifierModel === "string"
              ? body.local.classifierModel.trim()
              : saved.classifierModel,
        };
        if (target.mode === "managed" && !body.local?.sttUrl) {
          if (config.mockMode) {
            const check = localVoiceRuntime.getManagedReadiness(target);
            return jsonCors({
              ok: check.ready,
              sttOk: check.ready,
              sttMessage: check.statusText,
            });
          }
          try {
            const liveUrl = await localVoiceRuntime.ensureWorkerUrl(target);
            const res = await testLocalVoiceConnection({ ...target, sttUrl: liveUrl, sttModel: "" });
            return jsonCors(res);
          } catch (err) {
            return jsonCors({
              ok: false,
              sttOk: false,
              sttMessage: err instanceof Error ? err.message : "로컬 모델 시작 실패",
            });
          }
        }
        const res = await testLocalVoiceConnection(target);
        return jsonCors(res);
      }

      if (url.pathname === "/providers/login" && req.method === "POST") {
        let body: { provider?: string } = {};
        try {
          body = (await req.json()) as { provider?: string };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (body.provider !== "antigravity" && body.provider !== "claude") {
          return jsonCors({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        const before = await getProvidersSnap(false);
        const loggedInMap = {
          antigravity: before.providers.find((p) => p.id === "antigravity")?.loggedIn ?? false,
          claude: before.providers.find((p) => p.id === "claude")?.loggedIn ?? false,
        };
        providerManager.addProvider(body.provider, loggedInMap);
        if (config.mockMode) {
          return jsonCors({ ok: true, started: false, message: "Mock 모드에서는 로그인을 건너뜁니다." });
        }
        const result = providerManager.startOfficialLogin(body.provider);
        return jsonCors({ ok: result.started, ...result });
      }

      if (url.pathname === "/providers/logout" && req.method === "POST") {
        let body: { provider?: string } = {};
        try {
          body = (await req.json()) as { provider?: string };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        if (body.provider !== "antigravity" && body.provider !== "claude") {
          return jsonCors({ ok: false, error: "invalid_provider" }, { status: 400 });
        }
        cliRunner.clearWarmPool(body.provider);
        const result = await providerManager.logout(body.provider);
        return jsonCors(result);
      }

      if (url.pathname === "/mcp/observe" && req.method === "POST") {
        if (!latestSession) {
          return jsonCors({ ok: false, error: "no_shell_connected" }, { status: 409 });
        }
        let body: { preferDom?: boolean } = {};
        try {
          body = (await req.json()) as { preferDom?: boolean };
        } catch {
          body = {};
        }
        return jsonCors(await latestSession.mcpObserveScreen(Boolean(body.preferDom)));
      }

      if (url.pathname === "/mcp/act" && req.method === "POST") {
        if (!latestSession) {
          return jsonCors({ ok: false, error: "no_shell_connected" }, { status: 409 });
        }
        let body: { actions?: Array<Record<string, unknown>> } = {};
        try {
          body = (await req.json()) as { actions?: Array<Record<string, unknown>> };
        } catch {
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        return jsonCors(await latestSession.mcpExecuteActionBatch(body.actions ?? []));
      }

      if (url.pathname === "/mcp/dom_act" && req.method === "POST") {
        if (!latestSession) {
          return jsonCors({ ok: false, error: "no_shell_connected" }, { status: 409 });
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
          return jsonCors({ ok: false, error: "invalid_json" }, { status: 400 });
        }
        return jsonCors(await latestSession.mcpDomAct(body));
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
            provider: activeVoiceProvider,
            budget,
            getShellSession: () => latestSession,
            send: sendLive,
            keepAwake,
            getHybridDomEnabled: () => hybridDomEnabled,
            setHybridDomEnabled: (enabled) => {
              hybridDomEnabled = enabled;
            },
            isLocalVoice: () =>
              providerManager.getVoiceSettings().provider === "local_stt",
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
          getActiveActionSelection: () => providerManager.getSelection(),
          runExternalTask: async ({ provider: cliProvider, model, effort, prompt, signal }) => {
            return await cliRunner.runTask({
              provider: cliProvider,
              model,
              effort,
              prompt,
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
  if (!config.mockMode) {
    try {
      providerManager.ensureIsolatedHomes(
        `http://${config.host}:${actualPort}`,
        mcpBridgePath,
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
    stop: () => {
      for (const lc of activeLiveControllers) {
        lc.dispose();
      }
      activeLiveControllers.clear();
      cliRunner.dispose();
      providerManager.dispose();
      localVoiceRuntime.stopWorker();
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
