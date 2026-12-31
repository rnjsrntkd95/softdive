import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const MAX_MEMORY_CHARS = 2000;
export const MAX_LEARNED_ITEM_CHARS = 160;
export const MAX_HISTORY_ENTRIES = 50;
export const MAX_HISTORY_TEXT_CHARS = 500;
export const HISTORY_EDGE_CHARS = 250;
export const HISTORY_OMISSION_MARKER = "…(중략)…";
export const BATCH_CHECK_INTERVAL = 10;
export const BATCH_RETRY_DELAY = 3;

const SENSITIVE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/i,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/i,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/i,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/i,
  /(비밀번호(?!\s*관리자)|패스워드(?!\s*관리자)|암호(?!화폐|화)|인증번호|주민등록번호|주민번호|계좌번호|카드번호|보안코드|시크릿|액세스\s*키)/i,
  /\b(password(?!\s*manager)|passwd|secret|api[_\s-]?key|access[_\s-]?token|auth[_\s-]?token|otp|pin\s*code|cvc|cvv|ssn)\b/i,
  /(?:\d[ -]?){13,19}/,
];

const VOLATILE_COORD_PATTERNS: RegExp[] = [
  /\(\s*\d{1,4}\s*,\s*\d{1,4}\s*\)/,
  /\bx\s*[:=]\s*\d{1,4}\s*,?\s*y\s*[:=]\s*\d{1,4}\b/i,
  /좌표\s*[:=]?\s*\d/,
];

// Decides only WHEN to ask the model. What gets remembered is always the model's judgment.
const IMMEDIATE_CHECK_CUE_PATTERN =
  /(?:아니|말고|앞으로|항상|기억해|선호|기본으로|잊어|\b(?:no,|instead|always|from\s+now\s+on|remember|prefer|by\s+default|never)\b)/i;

export interface HistoryEntry {
  at: number;
  prompt: string;
  steers: string[];
}

interface HistoryState {
  pendingBatchCount: number;
  entries: HistoryEntry[];
}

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
}

export interface LearnInteractionInput {
  prompt: string;
  steers?: string[];
}

export type LearnOutcome = "not_checked" | "unchanged" | "updated";

interface ModelCheck {
  mode: "immediate" | "batch";
  entries: HistoryEntry[];
}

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

function containsSensitiveData(raw: string): boolean {
  const singleSpaced = raw.replace(/\s+/g, " ");
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(singleSpaced));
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

export function compactHistoryText(raw: string): string {
  if (raw.length <= MAX_HISTORY_TEXT_CHARS) return raw;
  return `${raw.slice(0, HISTORY_EDGE_CHARS)}${HISTORY_OMISSION_MARKER}${raw.slice(-HISTORY_EDGE_CHARS)}`;
}

function isSymlink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

function readPrivateFile(path: string): string {
  try {
    return isSymlink(path) ? "" : readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function writePrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (isSymlink(path)) {
    throw new Error(`Refusing to write through a symlink: ${path}`);
  }
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  // `mode` above applies only when the file is created.
  chmodSync(path, 0o600);
}

function readPrivateJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readPrivateFile(path));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function isHistoryEntry(value: unknown): value is HistoryEntry {
  const entry = value as Partial<HistoryEntry> | null;
  return typeof entry?.prompt === "string" && Array.isArray(entry.steers);
}

function buildLearningPrompt(existing: string[], { mode, entries }: ModelCheck): string {
  const modeHint =
    mode === "immediate"
      ? "이번 발화(및 직전 요청)에서 분명한 선호·교정이 있는지 확인하라."
      : "아래 누적된 사용자 발화 이력 전체에서 반복되는 습관·선호가 있는지 확인하라.";
  const existingBlock = serializeItems(existing);
  const remainingChars = Math.max(0, MAX_MEMORY_CHARS - existingBlock.length);
  const historyLines = entries.map(({ prompt, steers }, index) => {
    const steerPart = steers.length > 0 ? ` | 작업 중 교정: ${steers.join(" / ")}` : "";
    return `${index + 1}. 요청: ${prompt}${steerPart}`;
  });

  return [
    "너는 macOS 데스크탑 에이전트 Softdive의 장기 기억 정리기다.",
    modeHint,
    "저장 기준 (반드시 준수):",
    "- 분명한 선호나 교정(예: 링크는 항상 사파리, 메일은 임시저장만, 특정 앱/사이트 선호)은 한 번이어도 add에 넣어라.",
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
  public readonly historyPath: string;

  private enabled: boolean;
  private readonly consolidateWithModel?: ConsolidateWithModelFn;
  private readonly llmExtractTimeoutMs: number;
  private checkInFlight = false;
  private queuedCheck: ModelCheck | null = null;
  private writeVersion = 0;

  constructor(options?: MemoryManagerOptions) {
    this.baseDir = resolve(options?.baseDir ?? join(homedir(), ".softdive"));
    this.memoryPath = join(this.baseDir, "MEMORY.md");
    this.configPath = join(this.baseDir, "memory-config.json");
    this.historyPath = join(this.baseDir, "memory-history.json");
    this.consolidateWithModel = options?.consolidateWithModel;
    this.llmExtractTimeoutMs = options?.llmExtractTimeoutMs ?? 12000;
    const savedEnabled = readPrivateJson(this.configPath).enabled;
    this.enabled =
      typeof savedEnabled === "boolean" ? savedEnabled : (options?.defaultEnabled ?? true);
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.discardRunningChecks();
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

  public getHistory(): HistoryEntry[] {
    return this.loadHistory().entries;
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
    if (!tooLong) this.replaceByUser(items);
    return { ...this.getSnapshot(), filteredCount, tooLong };
  }

  public clear(): MemorySnapshot {
    this.replaceByUser([]);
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

  public async learnFromInteraction(input: LearnInteractionInput): Promise<LearnOutcome> {
    if (!this.enabled) return "not_checked";
    const check = this.recordUtterance(input);
    if (!check || !this.consolidateWithModel) return "not_checked";
    if (this.checkInFlight) {
      if (this.queuedCheck?.mode !== "batch") this.queuedCheck = check;
      return "not_checked";
    }
    return this.runModelCheck(check);
  }

  private formatBlock(header: string): string {
    const items = this.enabled ? this.getItems() : [];
    return items.length > 0 ? `${header}\n${serializeItems(items)}` : "";
  }

  private writeItems(items: string[]): void {
    writePrivateFile(this.memoryPath, items.length > 0 ? serializeItems(items) + "\n" : "");
  }

  private discardRunningChecks(): void {
    this.writeVersion += 1;
    this.queuedCheck = null;
  }

  private replaceByUser(items: string[]): void {
    this.writeItems(items);
    this.discardRunningChecks();
    try {
      // Older utterances must not bring back what the user just removed.
      this.saveHistory({ pendingBatchCount: 0, entries: [] });
    } catch {
      // The memory itself is already saved.
    }
  }

  private loadHistory(): HistoryState {
    const { entries, pendingBatchCount } = readPrivateJson(this.historyPath);
    return {
      pendingBatchCount: typeof pendingBatchCount === "number" ? pendingBatchCount : 0,
      entries: Array.isArray(entries) ? entries.filter(isHistoryEntry) : [],
    };
  }

  private saveHistory(state: HistoryState): void {
    writePrivateFile(this.historyPath, JSON.stringify(state, null, 2) + "\n");
  }

  private recordUtterance(input: LearnInteractionInput): ModelCheck | null {
    // Filter and look for cues in the full text; compacting may cut either one out.
    const prompt = containsSensitiveData(input.prompt) ? "" : input.prompt.trim();
    const steers = (input.steers ?? [])
      .map((steer) => steer.trim())
      .filter((steer) => steer && !containsSensitiveData(steer));
    if (!prompt && steers.length === 0) return null;

    try {
      const history = this.loadHistory();
      const entries = [
        ...history.entries,
        {
          at: Date.now(),
          prompt: compactHistoryText(prompt),
          steers: steers.map(compactHistoryText),
        },
      ].slice(-MAX_HISTORY_ENTRIES);
      const pendingBatchCount = history.pendingBatchCount + 1;
      const isBatchDue = pendingBatchCount >= BATCH_CHECK_INTERVAL;
      this.saveHistory({ pendingBatchCount: isBatchDue ? 0 : pendingBatchCount, entries });

      if (isBatchDue) return { mode: "batch", entries };
      const isCorrection = steers.length > 0 || IMMEDIATE_CHECK_CUE_PATTERN.test(prompt);
      return isCorrection ? { mode: "immediate", entries: entries.slice(-2) } : null;
    } catch {
      return null;
    }
  }

  private async runModelCheck(check: ModelCheck): Promise<LearnOutcome> {
    this.checkInFlight = true;
    try {
      const existing = this.getItems();
      const startVersion = this.writeVersion;
      const delta = await this.askModel(buildLearningPrompt(existing, check));
      const changedByUserMeanwhile = this.writeVersion !== startVersion;
      if (changedByUserMeanwhile) return "unchanged";
      if (!delta) {
        if (check.mode === "batch") this.retryBatchSoon();
        return "unchanged";
      }

      const next = applyDelta(existing, delta);
      if (serializeItems(next) === serializeItems(existing)) return "unchanged";
      this.writeItems(next);
      return "updated";
    } catch {
      return "unchanged";
    } finally {
      this.checkInFlight = false;
      const queued = this.queuedCheck;
      this.queuedCheck = null;
      if (queued) void this.runModelCheck(queued);
    }
  }

  private retryBatchSoon(): void {
    const history = this.loadHistory();
    history.pendingBatchCount += BATCH_CHECK_INTERVAL - BATCH_RETRY_DELAY;
    this.saveHistory(history);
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
