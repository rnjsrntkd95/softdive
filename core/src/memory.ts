import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const MAX_MEMORY_CHARS = 2000;
export const MAX_MEMORY_ITEMS = 25;
export const MAX_ITEM_CHARS = 160;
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

// Used ONLY to decide WHEN to trigger an immediate model check — NEVER to save deterministically.
const IMMEDIATE_CHECK_CUE_PATTERN =
  /(?:아니|말고|앞으로|항상|기억해|선호|기본으로|잊어|\b(?:no,|instead|always|from\s+now\s+on|remember|prefer|by\s+default|never)\b)/i;

function stripListMarker(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function containsSensitiveData(raw: string): boolean {
  const cleaned = stripListMarker(raw);
  for (const pat of SENSITIVE_PATTERNS) {
    if (pat.test(cleaned)) return true;
  }
  return false;
}

export function compactHistoryText(raw: string): string {
  if (raw.length <= MAX_HISTORY_TEXT_CHARS) {
    return raw;
  }
  return `${raw.slice(0, HISTORY_EDGE_CHARS)}${HISTORY_OMISSION_MARKER}${raw.slice(-HISTORY_EDGE_CHARS)}`;
}

export function isSafeMemoryItem(
  raw: string,
  options?: { enforceMaxItemChars?: boolean },
): boolean {
  const cleaned = stripListMarker(raw);
  if (cleaned.length < 3) {
    return false;
  }
  if ((options?.enforceMaxItemChars ?? true) && cleaned.length > MAX_ITEM_CHARS) {
    return false;
  }
  if (containsSensitiveData(cleaned)) {
    return false;
  }
  for (const pat of VOLATILE_COORD_PATTERNS) {
    if (pat.test(cleaned)) return false;
  }
  return true;
}

export interface NormalizeMemoryResult {
  items: string[];
  filteredCount: number;
  truncatedCount: number;
  totalChars: number;
}

export function normalizeMemoryLinesDetailed(
  raw: string,
  options?: {
    filterUnsafe?: boolean;
    enforceMaxItemChars?: boolean;
    enforceTotalLimits?: boolean;
  },
): NormalizeMemoryResult {
  const filterUnsafe = options?.filterUnsafe ?? true;
  const enforceMaxItemChars = options?.enforceMaxItemChars ?? true;
  const enforceTotalLimits = options?.enforceTotalLimits ?? true;
  const lines = raw.split(/\r?\n/);
  const candidates: string[] = [];
  const seen = new Set<string>();
  let filteredCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    const stripped = stripListMarker(trimmed);
    if (!stripped) continue;
    // Never truncate an item mid-sentence; either accept as-is or drop if unsafe/over model item limit
    if (
      filterUnsafe &&
      !isSafeMemoryItem(stripped, { enforceMaxItemChars })
    ) {
      filteredCount += 1;
      continue;
    }

    const dedupeKey = stripped.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    candidates.push(stripped);
  }

  const result: string[] = [];
  let totalChars = 0;
  let truncatedCount = 0;
  for (const item of candidates) {
    const formattedLen = item.length + 3; // "- " + item + "\n"
    if (
      enforceTotalLimits &&
      (result.length >= MAX_MEMORY_ITEMS ||
        totalChars + formattedLen > MAX_MEMORY_CHARS)
    ) {
      truncatedCount += 1;
      continue;
    }
    result.push(item);
    totalChars += formattedLen;
  }

  return { items: result, filteredCount, truncatedCount, totalChars };
}

function serializedMemoryLength(items: string[]): number {
  if (items.length === 0) return 0;
  return items.map((i) => `- ${i}`).join("\n").length;
}

export function normalizeMemoryLines(
  raw: string,
  options?: {
    filterUnsafe?: boolean;
    enforceMaxItemChars?: boolean;
    enforceTotalLimits?: boolean;
  },
): string[] {
  return normalizeMemoryLinesDetailed(raw, options).items;
}

function isSymlink(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

export interface UtteranceHistoryEntry {
  id: number;
  at: number;
  prompt: string;
  steers: string[];
}

interface PersistedHistoryFile {
  nextId: number;
  learnAfterId: number;
  pendingBatchCount: number;
  entries: UtteranceHistoryEntry[];
}

export interface MemorySnapshot {
  enabled: boolean;
  content: string;
  items: string[];
  count: number;
  maxChars: number;
  path: string;
  filteredCount?: number;
  truncatedCount?: number;
  tooLong?: boolean;
}

export type ConsolidateWithModelFn = (
  prompt: string,
  signal: AbortSignal,
) => Promise<string | null>;

export interface MemoryManagerOptions {
  baseDir?: string;
  defaultEnabled?: boolean;
  consolidateWithModel?: ConsolidateWithModelFn;
  mockMode?: boolean;
  llmExtractTimeoutMs?: number;
}

export interface LearnInteractionInput {
  prompt: string;
  steers?: string[];
}

export interface LearnInteractionResult {
  updated: boolean;
  count: number;
  added: string[];
  removed: string[];
  capacityFull?: boolean;
  checked: boolean;
}

type LlmDeltaOutcome =
  | { kind: "none" }
  | { kind: "error" }
  | { kind: "update"; add: string[]; remove: string[] };

export class MemoryManager {
  public readonly baseDir: string;
  public readonly memoryPath: string;
  public readonly configPath: string;
  public readonly historyPath: string;

  private enabled: boolean;
  private readonly consolidateWithModel?: ConsolidateWithModelFn;
  private readonly mockMode: boolean;
  private readonly llmExtractTimeoutMs: number;
  private learningInFlight = false;
  private pendingCheck:
    | { mode: "batch" }
    | { mode: "immediate"; targetEntryId: number }
    | null = null;
  private writeVersion = 0;

  constructor(options?: MemoryManagerOptions) {
    this.baseDir = resolve(options?.baseDir ?? join(homedir(), ".softdive"));
    this.memoryPath = join(this.baseDir, "MEMORY.md");
    this.configPath = join(this.baseDir, "memory-config.json");
    this.historyPath = join(this.baseDir, "memory-history.json");
    this.consolidateWithModel = options?.consolidateWithModel;
    this.mockMode = Boolean(options?.mockMode);
    this.llmExtractTimeoutMs = options?.llmExtractTimeoutMs ?? 12000;
    this.enabled = this.loadEnabled(options?.defaultEnabled ?? true);
  }

  private ensureBaseDir(): void {
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
  }

  private loadEnabled(defaultEnabled: boolean): boolean {
    try {
      if (!existsSync(this.configPath) || isSymlink(this.configPath)) {
        return defaultEnabled;
      }
      const parsed = JSON.parse(readFileSync(this.configPath, "utf8")) as {
        enabled?: unknown;
      };
      if (typeof parsed.enabled === "boolean") {
        return parsed.enabled;
      }
    } catch {
      // Ignore corrupt config and use default
    }
    return defaultEnabled;
  }

  private saveEnabled(enabled: boolean): void {
    this.ensureBaseDir();
    if (isSymlink(this.configPath)) {
      throw new Error("Refusing to write symlinked memory config");
    }
    writeFileSync(
      this.configPath,
      JSON.stringify({ enabled }, null, 2) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );
    try {
      chmodSync(this.configPath, 0o600);
    } catch {}
  }

  private loadHistory(): PersistedHistoryFile {
    const empty: PersistedHistoryFile = {
      nextId: 1,
      learnAfterId: 0,
      pendingBatchCount: 0,
      entries: [],
    };
    try {
      if (!existsSync(this.historyPath) || isSymlink(this.historyPath)) {
        return empty;
      }
      const parsed = JSON.parse(
        readFileSync(this.historyPath, "utf8"),
      ) as Partial<PersistedHistoryFile>;
      const entries = Array.isArray(parsed.entries)
        ? parsed.entries
            .filter(
              (e): e is UtteranceHistoryEntry =>
                Boolean(e) &&
                typeof e.id === "number" &&
                typeof e.prompt === "string" &&
                Array.isArray(e.steers),
            )
            .slice(-MAX_HISTORY_ENTRIES)
        : [];
      const maxId = entries.reduce((acc, e) => Math.max(acc, e.id), 0);
      const nextId =
        typeof parsed.nextId === "number" && parsed.nextId > maxId
          ? parsed.nextId
          : maxId + 1;
      const learnAfterId =
        typeof parsed.learnAfterId === "number" && parsed.learnAfterId >= 0
          ? parsed.learnAfterId
          : 0;
      const pendingBatchCount =
        typeof parsed.pendingBatchCount === "number" && parsed.pendingBatchCount >= 0
          ? parsed.pendingBatchCount
          : 0;
      return { nextId, learnAfterId, pendingBatchCount, entries };
    } catch {
      return empty;
    }
  }

  private saveHistory(state: PersistedHistoryFile): void {
    this.ensureBaseDir();
    if (isSymlink(this.historyPath)) {
      throw new Error("Refusing to write symlinked memory history");
    }
    const trimmed: PersistedHistoryFile = {
      nextId: state.nextId,
      learnAfterId: state.learnAfterId,
      pendingBatchCount: state.pendingBatchCount,
      entries: state.entries.slice(-MAX_HISTORY_ENTRIES),
    };
    writeFileSync(this.historyPath, JSON.stringify(trimmed, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.historyPath, 0o600);
    } catch {}
  }

  public getHistory(): UtteranceHistoryEntry[] {
    return this.loadHistory().entries;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): boolean {
    this.enabled = Boolean(enabled);
    this.writeVersion += 1;
    if (!this.enabled) {
      this.pendingCheck = null;
    }
    try {
      this.saveEnabled(this.enabled);
    } catch {
      // Best-effort persistence
    }
    return this.enabled;
  }

  public getItems(): string[] {
    try {
      if (!existsSync(this.memoryPath) || isSymlink(this.memoryPath)) {
        return [];
      }
      const raw = readFileSync(this.memoryPath, "utf8");
      // Never truncate items when reading from disk
      return normalizeMemoryLines(raw, {
        filterUnsafe: true,
        enforceMaxItemChars: false,
        enforceTotalLimits: false,
      });
    } catch {
      return [];
    }
  }

  public getItemCount(): number {
    return this.getItems().length;
  }

  public getContent(): string {
    const items = this.getItems();
    if (items.length === 0) return "";
    return items.map((item) => `- ${item}`).join("\n");
  }

  public getSnapshot(extra?: {
    filteredCount?: number;
    truncatedCount?: number;
  }): MemorySnapshot {
    const items = this.getItems();
    const content = items.length > 0 ? items.map((i) => `- ${i}`).join("\n") : "";
    return {
      enabled: this.enabled,
      content,
      items,
      count: items.length,
      maxChars: MAX_MEMORY_CHARS,
      path: this.memoryPath,
      ...(extra?.filteredCount !== undefined ? { filteredCount: extra.filteredCount } : {}),
      ...(extra?.truncatedCount !== undefined ? { truncatedCount: extra.truncatedCount } : {}),
    };
  }

  private writeItems(items: string[]): NormalizeMemoryResult {
    this.ensureBaseDir();
    if (isSymlink(this.memoryPath)) {
      throw new Error("Refusing to write symlinked MEMORY.md");
    }
    // Never silently drop already-approved items here; callers enforce limits without evicting existing entries.
    const normalized = normalizeMemoryLinesDetailed(
      items.map((i) => `- ${i}`).join("\n"),
      {
        filterUnsafe: true,
        enforceMaxItemChars: false,
        enforceTotalLimits: false,
      },
    );
    const body =
      normalized.items.length > 0
        ? normalized.items.map((i) => `- ${i}`).join("\n") + "\n"
        : "";
    writeFileSync(this.memoryPath, body, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(this.memoryPath, 0o600);
    } catch {}
    this.writeVersion += 1;
    return normalized;
  }

  public setContent(raw: string): MemorySnapshot {
    // User manual edits: reject save if >25 items OR >2,000 chars so not a single line is silently dropped.
    const parsedAll = normalizeMemoryLinesDetailed(raw, {
      filterUnsafe: true,
      enforceMaxItemChars: false,
      enforceTotalLimits: false,
    });
    if (
      parsedAll.items.length > MAX_MEMORY_ITEMS ||
      serializedMemoryLength(parsedAll.items) > MAX_MEMORY_CHARS
    ) {
      return {
        ...this.getSnapshot({
          filteredCount: parsedAll.filteredCount,
          truncatedCount: 0,
        }),
        tooLong: true,
      };
    }

    this.writeItems(parsedAll.items);
    // Advance learn watermark so history recorded BEFORE user manual edit/deletion is never re-learned
    try {
      const hist = this.loadHistory();
      hist.learnAfterId = hist.nextId - 1;
      hist.pendingBatchCount = 0;
      this.saveHistory(hist);
    } catch {
      // Best-effort watermark update
    }
    return this.getSnapshot({
      filteredCount: parsedAll.filteredCount,
      truncatedCount: 0,
    });
  }

  public clear(): MemorySnapshot {
    this.writeItems([]);
    // Clear persisted utterance history together with memory
    try {
      const hist = this.loadHistory();
      this.saveHistory({
        nextId: hist.nextId,
        learnAfterId: hist.nextId - 1,
        pendingBatchCount: 0,
        entries: [],
      });
    } catch {
      // Best-effort history clear
    }
    return this.getSnapshot({ filteredCount: 0, truncatedCount: 0 });
  }

  public formatForCli(): string {
    if (!this.enabled) return "";
    const items = this.getItems();
    if (items.length === 0) return "";
    const lines = [
      "[사용자 메모리 (장기 선호·환경 — 현재 요청과 실제 화면이 항상 우선)]",
      ...items.map((item) => `- ${item}`),
    ];
    return lines.join("\n");
  }

  public formatForLive(): string {
    if (!this.enabled) return "";
    const items = this.getItems();
    if (items.length === 0) return "";
    const lines = [
      "[사용자 메모리 (선호 앱·습관 참고 — 현재 발화가 항상 우선)]",
      ...items.map((item) => `- ${item}`),
    ];
    return lines.join("\n");
  }

  private async extractDeltaWithModel(
    existing: string[],
    entriesToAnalyze: UtteranceHistoryEntry[],
    mode: "immediate" | "batch",
  ): Promise<LlmDeltaOutcome> {
    if (!this.consolidateWithModel || entriesToAnalyze.length === 0) {
      return { kind: "none" };
    }
    const existingBlock =
      existing.length > 0 ? existing.map((i) => `- ${i}`).join("\n") : "(비어 있음)";

    const historyLines = entriesToAnalyze.map((entry, idx) => {
      const steerPart =
        entry.steers.length > 0
          ? ` | 작업 중 교정: ${entry.steers.join(" / ")}`
          : "";
      return `${idx + 1}. 요청: ${entry.prompt}${steerPart}`;
    });

    const modeHint =
      mode === "immediate"
        ? "이번 발화(및 직전 요청)에서 분명한 선호·교정이 있는지 확인하라."
        : "아래 누적된 사용자 발화 이력 전체에서 반복되는 습관·선호가 있는지 확인하라.";

    const existingChars = existing.reduce((acc, item) => acc + item.length + 3, 0);
    const isNearFull =
      existing.length >= MAX_MEMORY_ITEMS || existingChars >= MAX_MEMORY_CHARS - 120;
    const capacityHint = isNearFull
      ? `- 현재 기억이 가득 찼다(최대 ${MAX_MEMORY_ITEMS}개). 새 항목을 추가하려면 의미가 비슷한 기존 항목을 remove에 넣고 하나로 합쳐 add에 넣어라. 관련 없는 기존 기억을 지워서 자리를 만들지는 마라.`
      : "";

    // Security: ONLY user utterances (prompt + steers) are ever passed. Never screen summaries or AI-chosen actions.
    const prompt = [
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
      ...(capacityHint ? [capacityHint] : []),
      "- 새로 기억하거나 변경할 것이 없으면 {\"action\":\"none\",\"add\":[],\"remove\":[]}만 반환하라.",
      "- 반드시 순수 JSON만 출력하라: {\"action\":\"none\"|\"update\",\"add\":[\"...\"],\"remove\":[\"...\"]}",
      "",
      `[기존 기억]\n${existingBlock}`,
      "",
      `[사용자 발화 이력]\n${historyLines.join("\n")}`,
    ].join("\n");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.llmExtractTimeoutMs);
    try {
      const rawText = await this.consolidateWithModel(prompt, controller.signal);
      if (!rawText) return { kind: "error" };
      const text = rawText.trim();
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start < 0 || end <= start) return { kind: "error" };
      const parsed = JSON.parse(text.slice(start, end + 1)) as {
        action?: string;
        add?: unknown;
        remove?: unknown;
      };
      if (parsed.action === "none") {
        return { kind: "none" };
      }
      if (parsed.action !== "update") {
        return { kind: "error" };
      }
      const rawAdd = Array.isArray(parsed.add)
        ? parsed.add.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];
      const rawRemove = Array.isArray(parsed.remove)
        ? parsed.remove.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];

      // Model-generated items over 160 chars are rejected completely (never truncated)
      const safeAdd = normalizeMemoryLines(
        rawAdd.map((i) => `- ${i}`).join("\n"),
        { filterUnsafe: true, enforceMaxItemChars: true },
      );
      const cleanRemove = rawRemove.map((r) => stripListMarker(r)).filter(Boolean);

      if (safeAdd.length === 0 && cleanRemove.length === 0) {
        return { kind: "none" };
      }
      return { kind: "update", add: safeAdd, remove: cleanRemove };
    } catch {
      return { kind: "error" };
    } finally {
      clearTimeout(timer);
    }
  }

  private applyDelta(
    existing: string[],
    add: string[],
    remove: string[],
  ): {
    items: string[];
    changed: boolean;
    added: string[];
    removed: string[];
    capacityFull: boolean;
  } {
    const removeSet = new Set(remove.map((r) => r.toLowerCase()));
    const kept = existing.filter((item) => !removeSet.has(item.toLowerCase()));
    const actuallyRemoved = existing.filter((item) =>
      removeSet.has(item.toLowerCase()),
    );

    // Block accidental bulk wipe of multiple items when nothing is being added,
    // but allow deleting a single remaining item when the user explicitly asked to forget it.
    if (existing.length > 1 && kept.length === 0 && add.length === 0) {
      return {
        items: existing,
        changed: false,
        added: [],
        removed: [],
        capacityFull: false,
      };
    }

    // Keep EVERY existing item in `kept` unconditionally — never drop existing items due to limits.
    // Only skip new items from `add` that would exceed MAX_MEMORY_ITEMS or MAX_MEMORY_CHARS.
    const nextItems = [...kept];
    const seen = new Set(kept.map((k) => k.toLowerCase()));
    const actuallyAdded: string[] = [];
    let capacityFull = false;

    for (const candidate of add) {
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      const withCandidate = [...nextItems, candidate];
      if (
        withCandidate.length > MAX_MEMORY_ITEMS ||
        serializedMemoryLength(withCandidate) > MAX_MEMORY_CHARS
      ) {
        capacityFull = true;
        continue;
      }
      nextItems.push(candidate);
      seen.add(key);
      actuallyAdded.push(candidate);
    }

    const changed =
      nextItems.length !== existing.length ||
      nextItems.some((v, idx) => v !== existing[idx]);

    return {
      items: nextItems,
      changed,
      added: actuallyAdded,
      removed: actuallyRemoved,
      capacityFull,
    };
  }

  public async learnFromInteraction(
    input: LearnInteractionInput,
  ): Promise<LearnInteractionResult> {
    if (!this.enabled) {
      return {
        updated: false,
        count: this.getItemCount(),
        added: [],
        removed: [],
        checked: false,
      };
    }

    const rawPrompt = input.prompt.trim();
    const rawSteers = (input.steers ?? []).map((s) => s.trim()).filter(Boolean);
    if (!rawPrompt && rawSteers.length === 0) {
      return {
        updated: false,
        count: this.getItemCount(),
        added: [],
        removed: [],
        checked: false,
      };
    }

    // Filter out sensitive utterances on the FULL text first;
    // check immediate-trigger cues on the FULL text BEFORE compacting to 250 + …(중략)… + 250.
    const promptHasSensitive = containsSensitiveData(rawPrompt);
    const safeRawPrompt = promptHasSensitive ? "" : rawPrompt;
    const safeRawSteers = rawSteers.filter((s) => !containsSensitiveData(s));
    if (!safeRawPrompt && safeRawSteers.length === 0) {
      return {
        updated: false,
        count: this.getItemCount(),
        added: [],
        removed: [],
        checked: false,
      };
    }

    const hasImmediateTrigger =
      safeRawSteers.length > 0 ||
      IMMEDIATE_CHECK_CUE_PATTERN.test(safeRawPrompt) ||
      safeRawSteers.some((s) => IMMEDIATE_CHECK_CUE_PATTERN.test(s));

    const storedPrompt = compactHistoryText(safeRawPrompt);
    const storedSteers = safeRawSteers.map((s) => compactHistoryText(s));

    // Always persist the safe utterance to history FIRST — even if another model check is currently in flight.
    // Wrapped in try/catch so history I/O errors can never crash the core process.
    let entryId: number;
    let checkMode: "immediate" | "batch" | null = null;
    try {
      const hist = this.loadHistory();
      const entry: UtteranceHistoryEntry = {
        id: hist.nextId,
        at: Date.now(),
        prompt: storedPrompt,
        steers: storedSteers,
      };
      entryId = entry.id;
      hist.nextId += 1;
      hist.entries.push(entry);
      if (hist.entries.length > MAX_HISTORY_ENTRIES) {
        hist.entries = hist.entries.slice(-MAX_HISTORY_ENTRIES);
      }

      // Never reset pendingBatchCount on immediate correction checks so periodic repetition checks still fire every 10 tasks.
      hist.pendingBatchCount += 1;

      if (hist.pendingBatchCount >= BATCH_CHECK_INTERVAL) {
        checkMode = "batch";
      } else if (hasImmediateTrigger) {
        checkMode = "immediate";
      }

      this.saveHistory(hist);
    } catch {
      return {
        updated: false,
        count: this.getItemCount(),
        added: [],
        removed: [],
        checked: false,
      };
    }

    if (!checkMode || this.mockMode || !this.consolidateWithModel) {
      return {
        updated: false,
        count: this.getItemCount(),
        added: [],
        removed: [],
        checked: false,
      };
    }

    if (this.learningInFlight) {
      // Preserve highest-priority check mode ("batch" > "immediate") and exact entry ID for delayed immediate checks
      if (checkMode === "batch") {
        this.pendingCheck = { mode: "batch" };
      } else if (this.pendingCheck?.mode !== "batch") {
        this.pendingCheck = { mode: "immediate", targetEntryId: entryId };
      }
      return {
        updated: false,
        count: this.getItemCount(),
        added: [],
        removed: [],
        checked: false,
      };
    }

    return this.runModelCheck(checkMode, entryId);
  }

  private async runModelCheck(
    checkMode: "immediate" | "batch",
    targetEntryId?: number,
  ): Promise<LearnInteractionResult> {
    this.learningInFlight = true;
    try {
      const hist = this.loadHistory();
      const eligible = hist.entries.filter((e) => e.id > hist.learnAfterId);
      let entriesToAnalyze: UtteranceHistoryEntry[];
      if (checkMode === "batch") {
        entriesToAnalyze = eligible;
      } else if (targetEntryId !== undefined) {
        const idx = eligible.findIndex((e) => e.id === targetEntryId);
        entriesToAnalyze =
          idx >= 0 ? eligible.slice(Math.max(0, idx - 1), idx + 1) : eligible.slice(-2);
      } else {
        entriesToAnalyze = eligible.slice(-2);
      }

      if (entriesToAnalyze.length === 0) {
        return {
          updated: false,
          count: this.getItemCount(),
          added: [],
          removed: [],
          checked: false,
        };
      }

      const existing = this.getItems();
      const startVersion = this.writeVersion;
      const outcome = await this.extractDeltaWithModel(
        existing,
        entriesToAnalyze,
        checkMode,
      );

      // Update batch counter: reset to 0 on success; back off by BATCH_RETRY_DELAY (3 tasks) on failure/timeout
      if (checkMode === "batch") {
        try {
          const latestHist = this.loadHistory();
          latestHist.pendingBatchCount =
            outcome.kind === "error"
              ? Math.max(0, BATCH_CHECK_INTERVAL - BATCH_RETRY_DELAY)
              : 0;
          this.saveHistory(latestHist);
        } catch {
          // Best-effort counter update
        }
      }

      // Abort write if user disabled memory or manually edited/cleared while model was in flight
      if (!this.enabled || this.writeVersion !== startVersion) {
        return {
          updated: false,
          count: this.getItemCount(),
          added: [],
          removed: [],
          checked: true,
        };
      }

      if (outcome.kind === "update") {
        const applied = this.applyDelta(existing, outcome.add, outcome.remove);
        if (applied.changed) {
          const saved = this.writeItems(applied.items);
          return {
            updated: true,
            count: saved.items.length,
            added: applied.added,
            removed: applied.removed,
            ...(applied.capacityFull ? { capacityFull: true } : {}),
            checked: true,
          };
        }
        if (applied.capacityFull) {
          return {
            updated: false,
            count: existing.length,
            added: [],
            removed: [],
            capacityFull: true,
            checked: true,
          };
        }
      }

      return {
        updated: false,
        count: existing.length,
        added: [],
        removed: [],
        checked: true,
      };
    } catch {
      return {
        updated: false,
        count: this.getItemCount(),
        added: [],
        removed: [],
        checked: false,
      };
    } finally {
      this.learningInFlight = false;
      const next = this.pendingCheck;
      this.pendingCheck = null;
      if (next && this.enabled) {
        void this.runModelCheck(
          next.mode,
          next.mode === "immediate" ? next.targetEntryId : undefined,
        );
      }
    }
  }
}
