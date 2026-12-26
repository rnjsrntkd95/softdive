import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { getModelPricing } from "./config.ts";

export interface TokenUsage {
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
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

export class BudgetTracker {
  private readonly filePath: string;
  private readonly warnUsd: number;
  private readonly limitUsd: number;
  private data: PersistedUsage;
  private taskTotals = new Map<string, number>();

  constructor(options: { filePath: string; warnUsd: number; limitUsd: number }) {
    this.filePath = options.filePath;
    this.warnUsd = options.warnUsd;
    this.limitUsd = options.limitUsd;
    this.data = this.load();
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
    const stepUsd = calculateCostUsd(model, usage);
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
