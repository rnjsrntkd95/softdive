import { resolve } from "node:path";

export interface ModelPricing {
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
}

export const MODEL_PRICING: Record<string, ModelPricing> = {
  "gemini-helium": {
    inputPer1M: 1.5,
    cachedInputPer1M: 0.075,
    outputPer1M: 7.5,
  },
  "gemini-4-hydrogen": {
    inputPer1M: 1.5,
    cachedInputPer1M: 0.075,
    outputPer1M: 7.5,
  },
  "gemini-4-neon": {
    inputPer1M: 3.0,
    cachedInputPer1M: 0.15,
    outputPer1M: 15.0,
  },
  "gemini-4-carbon": {
    inputPer1M: 4.0,
    cachedInputPer1M: 0.2,
    outputPer1M: 20.0,
  },
  "gemini-3.8-flash": {
    inputPer1M: 1.5,
    cachedInputPer1M: 0.15,
    outputPer1M: 7.5,
  },
  "gemini-3.5-flash-lite": {
    inputPer1M: 0.3,
    cachedInputPer1M: 0.03,
    outputPer1M: 2.5,
  },
  "gemini-3.1-flash-lite": {
    inputPer1M: 0.3,
    cachedInputPer1M: 0.03,
    outputPer1M: 2.5,
  },
};

export interface LiveModelPricing {
  textInputPer1M: number;
  textCachedPer1M: number;
  textOutputPer1M: number;
  audioInputPer1M: number;
  audioCachedPer1M: number;
  audioOutputPer1M: number;
  videoInputPer1M: number;
  videoCachedPer1M: number;
}

export const LIVE_MODEL_PRICING: Record<string, LiveModelPricing> = {
  "gemini-live-1": {
    textInputPer1M: 0.75,
    textCachedPer1M: 0.0375,
    textOutputPer1M: 4.5,
    audioInputPer1M: 3.0,
    audioCachedPer1M: 0.15,
    audioOutputPer1M: 12.0,
    videoInputPer1M: 1.0,
    videoCachedPer1M: 0.05,
  },
};

export type ThinkingLevelSetting = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";

export function defaultStepTimeoutForThinking(
  level: ThinkingLevelSetting,
): number {
  return level === "HIGH" ? 35_000 : level === "MEDIUM" ? 25_000 : 18_000;
}

export type MediaResolutionSetting = "LOW" | "MEDIUM" | "HIGH" | "UNSPECIFIED";

export interface SoftdiveConfig {
  port: number;
  host: string;
  apiKey: string;
  liveApiKey: string;
  liveFreeTier: boolean;
  defaultModel: string;
  escalationModel: string;
  liveModel: string;
  liveIdleTimeoutMs: number;
  liveVideoFps: number;
  liveVoiceName: string;
  thinkingLevel: ThinkingLevelSetting;
  cruiseThinkingLevel: ThinkingLevelSetting;
  adaptiveThinking: boolean;
  recoveryThinkingLevel: ThinkingLevelSetting;
  fastDomModel: string;
  mediaResolution: MediaResolutionSetting;
  stepTimeoutMs: number;
  imageMaxWidth: number;
  allowEscalation: boolean;
  escalationThreshold: number;
  verifyWithEscalationModel: boolean;
  warnUsd: number;
  limitUsd: number;
  maxScreenshotsInContext: number;
  pruneKeepScreenshots: number;
  maxDomSnapshotsInContext: number;
  pruneKeepDomSnapshots: number;
  warmSessionTtlMs: number;
  keepAwakeEnabled: boolean;
  maxStepsPerTask: number;
  maxUsdPerTask: number;
  maxConsecutiveStuckSteps: number;
  usageFilePath: string;
  mockMode: boolean;
  disableAX: boolean;
  hybridDomEnabled: boolean;
  hybridDomSpace: string;
  protectedDomains: string[];
}

function parseNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function loadConfig(overrides?: Partial<SoftdiveConfig>): SoftdiveConfig {
  const port = overrides?.port ?? parseNumber(process.env.SOFTDIVE_PORT, 4789);
  const host = overrides?.host ?? "127.0.0.1";
  const apiKey = overrides?.apiKey ?? process.env.GEMINI_API_KEY ?? "";
  const rawLiveKey = (
    overrides?.liveApiKey ??
    process.env.GEMINI_LIVE_API_KEY ??
    ""
  ).trim();
  const liveApiKey = rawLiveKey || apiKey;
  const liveFreeTier =
    overrides?.liveFreeTier ??
    ((Boolean(rawLiveKey) && rawLiveKey !== apiKey) ||
      process.env.SOFTDIVE_LIVE_FREE_TIER === "1");
  const defaultModel =
    overrides?.defaultModel ??
    process.env.SOFTDIVE_DEFAULT_MODEL ??
    "gemini-helium";
  const escalationModel =
    overrides?.escalationModel ??
    process.env.SOFTDIVE_ESCALATION_MODEL ??
    "gemini-helium";
  const liveModel =
    overrides?.liveModel ?? process.env.SOFTDIVE_LIVE_MODEL ?? "gemini-live-1";
  const liveIdleTimeoutMs =
    overrides?.liveIdleTimeoutMs !== undefined
      ? Math.min(300_000, Math.max(200, Math.round(overrides.liveIdleTimeoutMs)))
      : Math.min(
          300_000,
          Math.max(5_000, Math.round(parseNumber(process.env.SOFTDIVE_LIVE_IDLE_SEC, 20) * 1000)),
        );
  const rawLiveFps =
    overrides?.liveVideoFps ?? parseNumber(process.env.SOFTDIVE_LIVE_VIDEO_FPS, 1);
  const liveVideoFps = Math.min(2, Math.max(0.2, rawLiveFps));
  const liveVoiceName =
    overrides?.liveVoiceName ?? process.env.SOFTDIVE_LIVE_VOICE ?? "Kore";
  const rawThinking = (
    overrides?.thinkingLevel ??
    process.env.SOFTDIVE_THINKING_LEVEL ??
    "MEDIUM"
  ).toUpperCase();
  const thinkingLevel: ThinkingLevelSetting =
    rawThinking === "MINIMAL" ||
    rawThinking === "LOW" ||
    rawThinking === "MEDIUM" ||
    rawThinking === "HIGH"
      ? rawThinking
      : "MEDIUM";
  const rawCruiseThinking = (
    overrides?.cruiseThinkingLevel ??
    process.env.SOFTDIVE_CRUISE_THINKING_LEVEL ??
    "LOW"
  ).toUpperCase();
  const cruiseThinkingLevel: ThinkingLevelSetting =
    rawCruiseThinking === "MINIMAL" ||
    rawCruiseThinking === "LOW" ||
    rawCruiseThinking === "MEDIUM" ||
    rawCruiseThinking === "HIGH"
      ? rawCruiseThinking
      : "LOW";
  const adaptiveThinking =
    overrides?.adaptiveThinking ??
    process.env.SOFTDIVE_ADAPTIVE_THINKING !== "0";
  const rawRecoveryThinking = (
    overrides?.recoveryThinkingLevel ??
    process.env.SOFTDIVE_RECOVERY_THINKING_LEVEL ??
    "HIGH"
  ).toUpperCase();
  const recoveryThinkingLevel: ThinkingLevelSetting =
    rawRecoveryThinking === "MINIMAL" ||
    rawRecoveryThinking === "LOW" ||
    rawRecoveryThinking === "MEDIUM" ||
    rawRecoveryThinking === "HIGH"
      ? rawRecoveryThinking
      : "HIGH";
  const fastDomModel = (
    overrides?.fastDomModel ??
    process.env.SOFTDIVE_FAST_DOM_MODEL ??
    ""
  ).trim();
  const rawMediaRes = (
    overrides?.mediaResolution ??
    process.env.SOFTDIVE_MEDIA_RESOLUTION ??
    "MEDIUM"
  ).toUpperCase();
  const mediaResolution: MediaResolutionSetting =
    rawMediaRes === "LOW" ||
    rawMediaRes === "MEDIUM" ||
    rawMediaRes === "HIGH" ||
    rawMediaRes === "UNSPECIFIED"
      ? rawMediaRes
      : "MEDIUM";
  const defaultStepTimeout = defaultStepTimeoutForThinking(thinkingLevel);
  const stepTimeoutMs =
    overrides?.stepTimeoutMs ??
    parseNumber(process.env.SOFTDIVE_STEP_TIMEOUT_MS, defaultStepTimeout);
  const rawMaxW = overrides?.imageMaxWidth ?? parseNumber(process.env.SOFTDIVE_IMAGE_MAX_WIDTH, 960);
  const imageMaxWidth = Math.min(1920, Math.max(480, Math.round(rawMaxW)));
  const isPaidHeavyEscalation =
    escalationModel.includes("neon") || escalationModel.includes("carbon");
  const allowEscalation =
    overrides?.allowEscalation ??
    process.env.SOFTDIVE_ALLOW_ESCALATION === "1";
  const escalationThreshold =
    overrides?.escalationThreshold ??
    Math.max(2, Math.round(parseNumber(process.env.SOFTDIVE_ESCALATION_THRESHOLD, 2)));
  const verifyWithEscalationModel =
    overrides?.verifyWithEscalationModel ??
    (process.env.SOFTDIVE_VERIFY_ESCALATION !== undefined
      ? process.env.SOFTDIVE_VERIFY_ESCALATION === "1"
      : allowEscalation &&
        defaultModel !== escalationModel &&
        !isPaidHeavyEscalation);
  const warnUsd = overrides?.warnUsd ?? parseNumber(process.env.SOFTDIVE_WARN_USD, 30);
  const limitUsd = overrides?.limitUsd ?? parseNumber(process.env.SOFTDIVE_LIMIT_USD, 35);
  const maxScreenshotsInContext = Math.min(
    32,
    Math.max(
      2,
      Math.round(
        overrides?.maxScreenshotsInContext ??
          parseNumber(process.env.SOFTDIVE_MAX_SCREENSHOTS, 16),
      ),
    ),
  );
  const pruneKeepScreenshots = Math.min(
    maxScreenshotsInContext,
    Math.max(
      1,
      Math.round(
        overrides?.pruneKeepScreenshots ??
          parseNumber(process.env.SOFTDIVE_PRUNE_KEEP_SCREENSHOTS, 3),
      ),
    ),
  );
  const maxDomSnapshotsInContext = Math.min(
    32,
    Math.max(
      2,
      Math.round(
        overrides?.maxDomSnapshotsInContext ??
          parseNumber(process.env.SOFTDIVE_MAX_DOM_SNAPSHOTS, 14),
      ),
    ),
  );
  const pruneKeepDomSnapshots = Math.min(
    maxDomSnapshotsInContext,
    Math.max(
      1,
      Math.round(
        overrides?.pruneKeepDomSnapshots ??
          parseNumber(process.env.SOFTDIVE_PRUNE_KEEP_DOM_SNAPSHOTS, 3),
      ),
    ),
  );
  const warmSessionTtlMs =
    overrides?.warmSessionTtlMs !== undefined
      ? Math.min(600_000, Math.max(0, Math.round(overrides.warmSessionTtlMs)))
      : Math.min(
          600_000,
          Math.max(
            0,
            Math.round(parseNumber(process.env.SOFTDIVE_WARM_SESSION_SEC, 240) * 1000),
          ),
        );
  const keepAwakeEnabled =
    overrides?.keepAwakeEnabled ?? process.env.SOFTDIVE_KEEP_AWAKE !== "0";
  const maxStepsPerTask = Math.max(
    1,
    Math.round(
      overrides?.maxStepsPerTask ??
        parseNumber(process.env.SOFTDIVE_MAX_STEPS, 100),
    ),
  );
  const maxUsdPerTask = Math.max(
    0,
    overrides?.maxUsdPerTask ??
      parseNumber(process.env.SOFTDIVE_MAX_TASK_USD, 1.0),
  );
  const maxConsecutiveStuckSteps = Math.max(
    0,
    Math.round(
      overrides?.maxConsecutiveStuckSteps ??
        parseNumber(process.env.SOFTDIVE_MAX_STUCK_STEPS, 6),
    ),
  );
  const usageFilePath =
    overrides?.usageFilePath ??
    resolve(process.cwd(), ".softdive-usage.json");
  const mockMode = overrides?.mockMode ?? false;
  const disableAX = overrides?.disableAX ?? process.env.SOFTDIVE_DISABLE_AX === "1";
  const hybridDomEnabled =
    overrides?.hybridDomEnabled ?? process.env.SOFTDIVE_HYBRID_DOM !== "0";
  const hybridDomSpace =
    overrides?.hybridDomSpace ??
    process.env.SOFTDIVE_DOM_SPACE ??
    "auto";
  const protectedDomains = (
    overrides?.protectedDomains ??
    (process.env.SOFTDIVE_PROTECTED_DOMAINS ?? "").split(",")
  )
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d.length > 0);

  return {
    port,
    host,
    apiKey,
    liveApiKey,
    liveFreeTier,
    defaultModel,
    escalationModel,
    liveModel,
    liveIdleTimeoutMs,
    liveVideoFps,
    liveVoiceName,
    thinkingLevel,
    cruiseThinkingLevel,
    adaptiveThinking,
    recoveryThinkingLevel,
    fastDomModel,
    mediaResolution,
    stepTimeoutMs,
    imageMaxWidth,
    allowEscalation,
    escalationThreshold,
    verifyWithEscalationModel,
    warnUsd,
    limitUsd,
    maxScreenshotsInContext,
    pruneKeepScreenshots,
    maxDomSnapshotsInContext,
    pruneKeepDomSnapshots,
    warmSessionTtlMs,
    keepAwakeEnabled,
    maxStepsPerTask,
    maxUsdPerTask,
    maxConsecutiveStuckSteps,
    usageFilePath,
    mockMode,
    disableAX,
    hybridDomEnabled,
    hybridDomSpace,
    protectedDomains,
  };
}

export function getModelPricing(model: string): ModelPricing {
  return MODEL_PRICING[model] ?? MODEL_PRICING["gemini-helium"];
}

export function getLiveModelPricing(model: string): LiveModelPricing {
  return LIVE_MODEL_PRICING[model] ?? LIVE_MODEL_PRICING["gemini-live-1"];
}

export function shortModelName(model: string): string {
  if (model.includes("live")) return "Live 1";
  if (model.includes("helium")) return "Helium";
  if (model.includes("hydrogen")) return "Hydrogen";
  if (model.includes("neon")) return "Neon";
  if (model.includes("carbon")) return "Carbon";
  if (model.includes("flash-lite")) return "Flash-Lite";
  if (model.includes("flash")) return "Flash";
  return model;
}
