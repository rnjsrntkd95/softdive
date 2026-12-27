import type { UsageMetadata } from "@google/genai";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { getLiveModelPricing, getModelPricing } from "./config.ts";

export interface TokenUsage {
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

export interface LiveTokenUsage {
  textInputTokens: number;
  textCachedTokens: number;
  audioInputTokens: number;
  audioCachedTokens: number;
  videoInputTokens: number;
  videoCachedTokens: number;
  textOutputTokens: number;
  audioOutputTokens: number;
  thinkingTokens: number;
}

interface PersistedUsage {
  months: Record<string, number>;
}

export interface UsageRecordResult {
  monthlyUsd: number;
  taskUsd: number;
  stepUsd: number;
  warning: boolean;
  blocked: boolean;
}

export function currentMonthKey(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function calculateCostUsd(model: string, usage: TokenUsage): number {
  const pricing = getModelPricing(model);
  const cached = Math.min(Math.max(0, usage.cachedTokens), Math.max(0, usage.promptTokens));
  const uncachedInput = Math.max(0, usage.promptTokens - cached);
  const totalOutput = Math.max(0, usage.outputTokens) + Math.max(0, usage.thinkingTokens);

  const cost =
    (uncachedInput / 1_000_000) * pricing.inputPer1M +
    (cached / 1_000_000) * pricing.cachedInputPer1M +
    (totalOutput / 1_000_000) * pricing.outputPer1M;

  return Number(cost.toFixed(6));
}

export function extractLiveTokenUsage(meta?: UsageMetadata): LiveTokenUsage {
  const usage: LiveTokenUsage = {
    textInputTokens: 0,
    textCachedTokens: 0,
    audioInputTokens: 0,
    audioCachedTokens: 0,
    videoInputTokens: 0,
    videoCachedTokens: 0,
    textOutputTokens: 0,
    audioOutputTokens: 0,
    thinkingTokens: Math.max(0, meta?.thoughtsTokenCount ?? 0),
  };

  if (!meta) return usage;

  const promptDetails = meta.promptTokensDetails ?? [];
  if (promptDetails.length > 0) {
    for (const d of promptDetails) {
      const count = Math.max(0, d.tokenCount ?? 0);
      const modality = String(d.modality ?? "TEXT").toUpperCase();
      if (modality === "AUDIO") {
        usage.audioInputTokens += count;
      } else if (modality === "IMAGE" || modality === "VIDEO") {
        usage.videoInputTokens += count;
      } else {
        usage.textInputTokens += count;
      }
    }
  } else if ((meta.promptTokenCount ?? 0) > 0) {
    usage.textInputTokens = Math.max(0, meta.promptTokenCount ?? 0);
  }

  const cacheDetails = meta.cacheTokensDetails ?? [];
  if (cacheDetails.length > 0) {
    for (const d of cacheDetails) {
      const count = Math.max(0, d.tokenCount ?? 0);
      const modality = String(d.modality ?? "TEXT").toUpperCase();
      if (modality === "AUDIO") {
        usage.audioCachedTokens += count;
      } else if (modality === "IMAGE" || modality === "VIDEO") {
        usage.videoCachedTokens += count;
      } else {
        usage.textCachedTokens += count;
      }
    }
  } else if ((meta.cachedContentTokenCount ?? 0) > 0) {
    usage.textCachedTokens = Math.max(0, meta.cachedContentTokenCount ?? 0);
  }

  const responseDetails = meta.responseTokensDetails ?? [];
  if (responseDetails.length > 0) {
    for (const d of responseDetails) {
      const count = Math.max(0, d.tokenCount ?? 0);
      const modality = String(d.modality ?? "AUDIO").toUpperCase();
      if (modality === "AUDIO") {
        usage.audioOutputTokens += count;
      } else {
        usage.textOutputTokens += count;
      }
    }
  } else if ((meta.responseTokenCount ?? 0) > 0) {
    usage.audioOutputTokens = Math.max(0, meta.responseTokenCount ?? 0);
  }

  return usage;
}

export function calculateLiveCostUsd(model: string, usage: LiveTokenUsage): number {
  const pricing = getLiveModelPricing(model);

  const textCached = Math.min(
    Math.max(0, usage.textCachedTokens),
    Math.max(0, usage.textInputTokens),
  );
  const textUncached = Math.max(0, usage.textInputTokens - textCached);

  const audioCached = Math.min(
    Math.max(0, usage.audioCachedTokens),
    Math.max(0, usage.audioInputTokens),
  );
  const audioUncached = Math.max(0, usage.audioInputTokens - audioCached);

  const videoCached = Math.min(
    Math.max(0, usage.videoCachedTokens),
    Math.max(0, usage.videoInputTokens),
  );
  const videoUncached = Math.max(0, usage.videoInputTokens - videoCached);

  const thinkingRate =
    usage.audioOutputTokens > 0 || usage.textOutputTokens === 0
      ? pricing.audioOutputPer1M
      : pricing.textOutputPer1M;

  const cost =
    (textUncached / 1_000_000) * pricing.textInputPer1M +
    (textCached / 1_000_000) * pricing.textCachedPer1M +
    (audioUncached / 1_000_000) * pricing.audioInputPer1M +
    (audioCached / 1_000_000) * pricing.audioCachedPer1M +
    (videoUncached / 1_000_000) * pricing.videoInputPer1M +
    (videoCached / 1_000_000) * pricing.videoCachedPer1M +
    (Math.max(0, usage.textOutputTokens) / 1_000_000) * pricing.textOutputPer1M +
    (Math.max(0, usage.audioOutputTokens) / 1_000_000) * pricing.audioOutputPer1M +
    (Math.max(0, usage.thinkingTokens) / 1_000_000) * thinkingRate;

  return Number(cost.toFixed(6));
}

export class BudgetTracker {
  private readonly filePath: string;
  private warnUsd: number;
  private limitUsd: number;
  private data: PersistedUsage;
  private taskTotals = new Map<string, number>();

  constructor(options: { filePath: string; warnUsd: number; limitUsd: number }) {
    this.filePath = options.filePath;
    this.warnUsd = options.warnUsd;
    this.limitUsd = options.limitUsd;
    this.data = this.load();
  }

  public setLimits(warnUsd: number, limitUsd: number): void {
    const safeLimit = Math.max(1, Math.min(500, limitUsd));
    const safeWarn = Math.max(0, Math.min(safeLimit, warnUsd));
    this.warnUsd = safeWarn;
    this.limitUsd = safeLimit;
  }

  public getWarnUsd(): number {
    return this.warnUsd;
  }

  public getLimitUsd(): number {
    return this.limitUsd;
  }

  private load(): PersistedUsage {
    if (!existsSync(this.filePath)) {
      return { months: {} };
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedUsage>;
      if (raw && typeof raw.months === "object" && raw.months !== null) {
        return { months: { ...raw.months } };
      }
    } catch {
      // Ignore corrupt usage file and start fresh
    }
    return { months: {} };
  }

  private persist(): void {
    try {
      writeFileSync(this.filePath, JSON.stringify(this.data, null, 2) + "\n", "utf8");
    } catch {
      // Best-effort persistence
    }
  }

  public getMonthlyUsd(monthKey: string = currentMonthKey()): number {
    return Number((this.data.months[monthKey] ?? 0).toFixed(6));
  }

  public getTaskUsd(taskId: string): number {
    return Number((this.taskTotals.get(taskId) ?? 0).toFixed(6));
  }

  public canSpend(monthKey: string = currentMonthKey()): boolean {
    return this.getMonthlyUsd(monthKey) < this.limitUsd;
  }

  public isWarning(monthKey: string = currentMonthKey()): boolean {
    return this.getMonthlyUsd(monthKey) >= this.warnUsd;
  }

  public recordUsage(
    taskId: string,
    model: string,
    usage: TokenUsage,
    monthKey: string = currentMonthKey(),
  ): UsageRecordResult {
    return this.addCost(taskId, calculateCostUsd(model, usage), monthKey);
  }

  public recordLiveUsage(
    sessionId: string,
    model: string,
    usage: LiveTokenUsage,
    monthKey: string = currentMonthKey(),
  ): UsageRecordResult {
    return this.addCost(sessionId, calculateLiveCostUsd(model, usage), monthKey);
  }

  private addCost(
    taskId: string,
    stepUsd: number,
    monthKey: string,
  ): UsageRecordResult {
    const prevMonth = this.data.months[monthKey] ?? 0;
    const monthlyUsd = Number((prevMonth + stepUsd).toFixed(6));
    this.data.months[monthKey] = monthlyUsd;

    const prevTask = this.taskTotals.get(taskId) ?? 0;
    const taskUsd = Number((prevTask + stepUsd).toFixed(6));
    this.taskTotals.set(taskId, taskUsd);

    this.persist();

    return {
      monthlyUsd,
      taskUsd,
      stepUsd,
      warning: monthlyUsd >= this.warnUsd,
      blocked: monthlyUsd >= this.limitUsd,
    };
  }
}
