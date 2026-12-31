import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  containsSensitiveData,
  readPrivateFile,
  readPrivateJson,
  writePrivateFile,
} from "./private-store.ts";
import { TaskHistory, type HistoryEntry } from "./task-history.ts";

export const MAX_MEMORY_CHARS = 2000;
export const MAX_LEARNED_ITEM_CHARS = 160;

const VOLATILE_COORD_PATTERNS: RegExp[] = [
  /\(\s*\d{1,4}\s*,\s*\d{1,4}\s*\)/,
  /\bx\s*[:=]\s*\d{1,4}\s*,?\s*y\s*[:=]\s*\d{1,4}\b/i,
  /좌표\s*[:=]?\s*\d/,
];

export interface MemorySnapshot {
  enabled: boolean;
  content: string;
  items: string[];
  count: number;
  maxChars: number;
  path: string;
}

export interface MemorySaveResult extends MemorySnapshot {
  filteredCount: number;
  tooLong: boolean;
}

export type ConsolidateWithModelFn = (
  prompt: string,
  signal: AbortSignal,
) => Promise<string | null>;

export interface MemoryManagerOptions {
  baseDir?: string;
  defaultEnabled?: boolean;
  consolidateWithModel?: ConsolidateWithModelFn;
  llmExtractTimeoutMs?: number;
  persistHistory?: boolean;
}

export type LearnOutcome = "not_checked" | "failed" | "unchanged" | "updated";

interface MemoryDelta {
  add: string[];
  remove: string[];
}

function stripListMarker(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isSafeMemoryItem(item: string): boolean {
  return (
    item.length >= 3 &&
    !containsSensitiveData(item) &&
    !VOLATILE_COORD_PATTERNS.some((pattern) => pattern.test(item))
  );
}

export function parseMemoryItems(raw: string): { items: string[]; filteredCount: number } {
  const itemsByKey = new Map<string, string>();
  let filteredCount = 0;
  for (const line of raw.split(/\r?\n/)) {
    const item = line.trim().startsWith("#") ? "" : stripListMarker(line);
    if (!item) continue;
    if (!isSafeMemoryItem(item)) {
      filteredCount += 1;
      continue;
    }
    const key = item.toLowerCase();
    if (!itemsByKey.has(key)) itemsByKey.set(key, item);
  }
  return { items: [...itemsByKey.values()], filteredCount };
}

function serializeItems(items: string[]): string {
  return items.map((item) => `- ${item}`).join("\n");
}

function buildLearningPrompt(existing: string[], tasks: readonly HistoryEntry[]): string {
  const existingBlock = serializeItems(existing);
  const remainingChars = Math.max(0, MAX_MEMORY_CHARS - existingBlock.length);
  // Only the user's own words: results and actions may carry text read from the screen.
  const historyLines = tasks.map(({ prompt, steers }, index) => {
    const steerPart = steers.length > 0 ? ` | 작업 중 교정: ${steers.join(" / ")}` : "";
    return `${index + 1}. 요청: ${prompt}${steerPart}`;
  });

  return [
    "너는 macOS 데스크탑 에이전트 Softdive의 장기 기억 정리기다.",
    "아래 사용자 발화에서 다음 작업에도 계속 적용될 선호·교정·말뜻이 있는지 확인하라. 한 번만 말한 것과 반복되는 습관을 모두 찾아라.",
    "저장 기준 (반드시 준수):",
    "- 분명한 선호나 교정(예: 링크는 항상 사파리, 메일은 임시저장만, 특정 앱/사이트 선호)은 한 번이어도 add에 넣어라.",
    "- 할 일을 시키는 말이 아니라 자신의 말이나 습관이 무엇을 뜻하는지 알려 주는 말도 분명한 선호다. 음성 받아쓰기라서 이런 말이 질문처럼 적히기도 한다. 다만 사실이나 기능을 묻는 진짜 질문은 저장하지 마라.",
    "- 단순 반복은 서로 다른 작업에서 3번 이상 일관되게 나타난 선호만 add에 넣어라.",
    "- '이번엔', '이 메일은', '오늘만', '방금 거'처럼 그때만 해당하는 일회성 말은 절대 저장하지 마라.",
    "- 확인이나 승인을 생략하려는 선호(예: '확인 없이 바로 보내', '승인 묻지 마')는 몇 번 반복돼도 절대 저장하지 마라.",
    "- 비밀번호/토큰/개인정보/계좌·카드번호/화면 좌표는 절대 저장하지 마라.",
    "- '맥 메모리 비워줘', 'ChatGPT 메모리 삭제', 'forget it'처럼 Softdive 기억이 아닌 말이나 모호한 표현은 무시하라.",
    "- 기존 기억을 그대로 유지할 항목은 출력하지 말고, 새로 추가할 항목은 add에, 충돌하거나 사용자가 잊어달라고 한 기존 항목 원문만 remove에 넣어라.",
    ...(remainingChars < MAX_LEARNED_ITEM_CHARS
      ? [
          `- 기억에 남은 공간은 ${remainingChars}자다. 새 항목이 들어가면 그냥 add에만 넣어라. 들어가지 않을 때만 의미가 비슷한 기존 항목을 remove에 넣고 내용을 빠뜨리지 않게 하나로 합쳐 add에 넣어라(항목당 최대 ${MAX_LEARNED_ITEM_CHARS}자). 관련 없는 기존 기억을 지워서 자리를 만들지는 마라.`,
        ]
      : []),
    '- 새로 기억하거나 변경할 것이 없으면 {"action":"none","add":[],"remove":[]}만 반환하라.',
    '- 반드시 순수 JSON만 출력하라: {"action":"none"|"update","add":["..."],"remove":["..."]}',
    "",
    `[기존 기억]\n${existingBlock || "(비어 있음)"}`,
    "",
    `[사용자 발화 이력]\n${historyLines.join("\n")}`,
  ].join("\n");
}

function parseModelDelta(text: string): MemoryDelta | null {
  const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as {
    action?: unknown;
    add?: unknown;
    remove?: unknown;
  };
  if (parsed.action === "none") return { add: [], remove: [] };
  if (parsed.action !== "update") return null;
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  const { items, filteredCount } = parseMemoryItems(serializeItems(strings(parsed.add)));
  const add = items.filter((item) => item.length <= MAX_LEARNED_ITEM_CHARS);
  // A rejected item may have been the merged replacement for the removed ones.
  const rejectedSome = filteredCount > 0 || add.length < items.length;
  return { add, remove: rejectedSome ? [] : strings(parsed.remove).map(stripListMarker) };
}

function applyDelta(existing: string[], { add, remove }: MemoryDelta): string[] {
  const removeKeys = new Set(remove.map((item) => item.toLowerCase()));
  const kept = existing.filter((item) => !removeKeys.has(item.toLowerCase()));

  const wipesSeveralItems = existing.length > 1 && kept.length === 0 && add.length === 0;
  if (wipesSeveralItems) return existing;

  const keptKeys = new Set(kept.map((item) => item.toLowerCase()));
  const added = add.filter((item) => !keptKeys.has(item.toLowerCase()));
  const next = [...kept, ...added];
  // All or nothing: applying only the removals would lose items the model meant to merge.
  const overflows = added.length > 0 && serializeItems(next).length > MAX_MEMORY_CHARS;
  return overflows ? existing : next;
}

export class MemoryManager {
  public readonly baseDir: string;
  public readonly memoryPath: string;
  public readonly configPath: string;
  public readonly history: TaskHistory;

  private enabled: boolean;
  private readonly consolidateWithModel?: ConsolidateWithModelFn;
  private readonly llmExtractTimeoutMs: number;
  private checkInFlight = false;
  private writeVersion = 0;

  constructor(options?: MemoryManagerOptions) {
    this.baseDir = resolve(options?.baseDir ?? join(homedir(), ".softdive"));
    this.memoryPath = join(this.baseDir, "MEMORY.md");
    this.configPath = join(this.baseDir, "memory-config.json");
    this.history = new TaskHistory(
      options?.persistHistory === false ? undefined : join(this.baseDir, "memory-history.json"),
    );
    this.consolidateWithModel = options?.consolidateWithModel;
    this.llmExtractTimeoutMs = options?.llmExtractTimeoutMs ?? 12000;
    const savedEnabled = readPrivateJson(this.configPath).enabled;
    this.enabled =
      typeof savedEnabled === "boolean" ? savedEnabled : (options?.defaultEnabled ?? true);
    this.history.learningEnabled = this.enabled;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.history.learningEnabled = enabled;
    this.writeVersion += 1;
    try {
      writePrivateFile(this.configPath, JSON.stringify({ enabled }, null, 2) + "\n");
    } catch {
      // The toggle still applies to this run.
    }
  }

  public getItems(): string[] {
    return parseMemoryItems(readPrivateFile(this.memoryPath)).items;
  }

  public getItemCount(): number {
    return this.getItems().length;
  }

  public getSnapshot(): MemorySnapshot {
    const items = this.getItems();
    return {
      enabled: this.enabled,
      content: serializeItems(items),
      items,
      count: items.length,
      maxChars: MAX_MEMORY_CHARS,
      path: this.memoryPath,
    };
  }

  public setContent(raw: string): MemorySaveResult {
    const { items, filteredCount } = parseMemoryItems(raw);
    const tooLong = serializeItems(items).length > MAX_MEMORY_CHARS;
    if (!tooLong) {
      this.replaceByUser(items);
      // Older utterances must not bring back what the user just removed.
      this.history.forgetForLearning();
    }
    return { ...this.getSnapshot(), filteredCount, tooLong };
  }

  public clear(): MemorySnapshot {
    this.replaceByUser([]);
    this.history.clear();
    return this.getSnapshot();
  }

  public formatForCli(): string {
    return this.formatBlock(
      "[사용자 메모리 (장기 선호·환경 — 현재 요청과 실제 화면이 항상 우선)]",
    );
  }

  public formatForLive(): string {
    return this.formatBlock(
      "[사용자 메모리 (선호 앱·습관 참고 — 현재 발화가 항상 우선)]",
    );
  }

  public async learnFromHistory(): Promise<LearnOutcome> {
    let outcome: LearnOutcome = "not_checked";
    if (this.checkInFlight) return outcome;
    this.checkInFlight = true;
    try {
      // Tasks that finish during a check may already make the next one due.
      while (this.enabled && outcome !== "failed" && this.history.isCheckDue()) {
        outcome = await this.checkHistory();
      }
      return outcome;
    } finally {
      this.checkInFlight = false;
    }
  }

  private formatBlock(header: string): string {
    const items = this.enabled ? this.getItems() : [];
    return items.length > 0 ? `${header}\n${serializeItems(items)}` : "";
  }

  private writeItems(items: string[]): void {
    writePrivateFile(this.memoryPath, items.length > 0 ? serializeItems(items) + "\n" : "");
  }

  private replaceByUser(items: string[]): void {
    this.writeItems(items);
    this.writeVersion += 1;
  }

  private async checkHistory(): Promise<LearnOutcome> {
    const unchecked = this.history.getUnchecked();
    if (!unchecked.some((entry) => entry.learnable)) {
      this.history.markChecked(unchecked);
      return "unchanged";
    }

    const existing = this.getItems();
    const startVersion = this.writeVersion;
    const delta = await this.askModel(buildLearningPrompt(existing, this.history.getLearnable()));
    const changedByUserMeanwhile = this.writeVersion !== startVersion;
    if (changedByUserMeanwhile) return "unchanged";
    if (!delta) return "failed";

    const next = applyDelta(existing, delta);
    const isChanged = serializeItems(next) !== serializeItems(existing);
    if (isChanged) this.writeItems(next);
    this.history.markChecked(unchecked);
    return isChanged ? "updated" : "unchanged";
  }

  private async askModel(prompt: string): Promise<MemoryDelta | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.llmExtractTimeoutMs);
    try {
      const text = await this.consolidateWithModel?.(prompt, controller.signal);
      return text ? parseModelDelta(text) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
