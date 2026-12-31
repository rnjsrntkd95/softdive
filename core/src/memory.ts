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

function stripListMarker(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isSafeMemoryItem(raw: string): boolean {
  const cleaned = stripListMarker(raw);
  if (cleaned.length < 3 || cleaned.length > MAX_ITEM_CHARS) {
    return false;
  }
  for (const pat of SENSITIVE_PATTERNS) {
    if (pat.test(cleaned)) return false;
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
}

export function normalizeMemoryLinesDetailed(
  raw: string,
  options?: { filterUnsafe?: boolean },
): NormalizeMemoryResult {
  const filterUnsafe = options?.filterUnsafe ?? true;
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
    const clipped =
      stripped.length > MAX_ITEM_CHARS
        ? stripped.slice(0, MAX_ITEM_CHARS).trim()
        : stripped;
    if (filterUnsafe && !isSafeMemoryItem(clipped)) {
      filteredCount += 1;
      continue;
    }

    const dedupeKey = clipped.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    candidates.push(clipped);
  }

  const result: string[] = [];
  let totalChars = 0;
  let truncatedCount = 0;
  for (const item of candidates) {
    const formattedLen = item.length + 3; // "- " + item + "\n"
    if (
      result.length >= MAX_MEMORY_ITEMS ||
      totalChars + formattedLen > MAX_MEMORY_CHARS
    ) {
      truncatedCount += 1;
      continue;
    }
    result.push(item);
    totalChars += formattedLen;
  }

  return { items: result, filteredCount, truncatedCount };
}

export function normalizeMemoryLines(
  raw: string,
  options?: { filterUnsafe?: boolean },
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

export interface MemorySnapshot {
  enabled: boolean;
  content: string;
  items: string[];
  count: number;
  maxChars: number;
  path: string;
  filteredCount?: number;
  truncatedCount?: number;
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
  summary?: string;
}

// Guard against external-app or OS-level memory commands (e.g. "맥 메모리 비워줘", "ChatGPT 메모리 삭제 버튼 눌러줘")
const EXTERNAL_CLEAR_SUBJECT_PATTERN =
  /(맥|mac|컴퓨터|시스템|캐시|램|ram|chatgpt|챗지피티|클로드|claude|설정에서|버튼|클릭|눌러|열어)/i;
const EXTERNAL_FORGET_SUBJECT_PATTERN =
  /(설정에서|버튼|클릭|눌러|열어|chatgpt|챗지피티|맥\s*메모리|시스템\s*메모리|램\s*메모리)/i;

// Guard against compound desktop commands or screen references so direct interception never swallows real actions
const MIXED_TASK_OR_SCREEN_PATTERN =
  /(보내고|열고|누르고|클릭하고|검색하고|찾고|적고|입력하고|복사하고|닫고|이동하고|실행하고|화면에\s*있는|지금\s*보이는|현재\s*(?:탭|창|화면|페이지)|그리고\s+|\b(?:and\s+(?:open|click|send|type|search|close|go|switch|run|check|show|find|create|delete)|current\s+(?:tab|window|page|screen)|on\s+(?:the\s+)?screen)\b)/i;

const FORGET_STOPWORDS = new Set([
  "it",
  "that",
  "this",
  "them",
  "him",
  "her",
  "me",
  "us",
  "all",
  "everything",
  "nothing",
  "그거",
  "그것",
  "이거",
  "이것",
  "저거",
  "저것",
  "그냥",
  "다",
]);

function isValidForgetTarget(rawTarget: string): boolean {
  const target = rawTarget.trim().toLowerCase();
  if (!target) return false;
  if (FORGET_STOPWORDS.has(target)) return false;
  // Require >= 3 chars for pure ASCII targets so 2-letter tokens never match substrings like "Write"/"GitHub"
  if (/^[a-z0-9\s]+$/i.test(target) && target.length < 3) return false;
  return target.length >= 2;
}

const EXPLICIT_CLEAR_PATTERNS: RegExp[] = [
  /^(?:내\s*|소다\s*|소프트다이브\s*|softdive\s*)?(?:기억|메모리)\s*(?:을|를)?\s*(?:전체\s*|전부\s*|모두\s*|다\s*)?(?:초기화|비워|삭제|지워)(?:해\s*)?(?:줘|주세요)?[.!?]?$/i,
  /^(?:전체\s*|전부\s*|모두\s*)?(?:기억|메모리)\s*(?:을|를)?\s*(?:초기화|비워|삭제|지워)(?:해\s*)?(?:줘|주세요)?[.!?]?$/i,
  /^(?:clear|reset|wipe)\s+(?:all\s+)?(?:my\s+)?(?:softdive\s+)?memory[.!?]?$/i,
  /^forget\s+everything[.!?]?$/i,
];

const EXPLICIT_FORGET_PATTERNS: RegExp[] = [
  /^(.+?)\s*(?:에\s*대한\s*)?(?:기억|메모리)\s*(?:을|를)?\s*(?:지워|삭제|잊어)(?:줘|주세요)?[.!?]?$/i,
  /^(.+?)\s*잊어(?:버려)?(?:줘|주세요)?[.!?]?$/i,
  /^(?:please\s+)?forget\s+(?:that\s+|about\s+)?(.+?)[.!?]?$/i,
];

// Suffix form must be checked BEFORE prefix form so "...라고 기억해 주세요" never captures "주세요"
const EXPLICIT_REMEMBER_PATTERNS: RegExp[] = [
  /^(.+?)\s*(?:이라고|라고|으로|로)?\s*기억해\s*(?:줘|주세요|둬|두세요)[.!?]?$/i,
  /^(?:이거\s*)?기억해\s*(?:줘|주세요|둬|두세요)?\s*[:：-]\s*(.+)$/i,
  /^(?:이거\s*)?기억해\s*(?:줘|주세요|둬|두세요)\s+(.+)$/i,
  /^(?:please\s+)?remember\s+(?:that\s+)?(.+)$/i,
];

const EMPTY_POLITE_CANDIDATE = /^(?:줘|주세요|둬|두세요|해줘|해주세요)[.!?]?$/i;

const STEER_PREFERENCE_CUE_PATTERNS: RegExp[] = [
  /말고\s+.+?(?:써|쓰|열|사용|해)/i,
  /(?:항상|앞으로|기본|우선|대신|절대|하지\s*마|보내지\s*마|전송하지\s*마)/i,
  /\b(always|never|prefer|instead of|don't send|do not send|by default)\b/i,
];

type LlmDeltaOutcome =
  | { kind: "none" }
  | { kind: "error" }
  | { kind: "update"; add: string[]; remove: string[] };

export class MemoryManager {
  public readonly baseDir: string;
  public readonly memoryPath: string;
  public readonly configPath: string;

  private enabled: boolean;
  private readonly consolidateWithModel?: ConsolidateWithModelFn;
  private readonly mockMode: boolean;
  private readonly llmExtractTimeoutMs: number;
  private learningInFlight = false;
  private pendingLearn: LearnInteractionInput | null = null;
  private writeVersion = 0;

  constructor(options?: MemoryManagerOptions) {
    this.baseDir = resolve(options?.baseDir ?? join(homedir(), ".softdive"));
    this.memoryPath = join(this.baseDir, "MEMORY.md");
    this.configPath = join(this.baseDir, "memory-config.json");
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

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): boolean {
    this.enabled = Boolean(enabled);
    this.writeVersion += 1;
    if (!this.enabled) {
      this.pendingLearn = null;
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
      return normalizeMemoryLines(raw, { filterUnsafe: true });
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
    const normalized = normalizeMemoryLinesDetailed(
      items.map((i) => `- ${i}`).join("\n"),
      { filterUnsafe: true },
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
    const trimmed = raw.slice(0, MAX_MEMORY_CHARS * 2);
    const detailed = normalizeMemoryLinesDetailed(trimmed, {
      filterUnsafe: true,
    });
    this.writeItems(detailed.items);
    return this.getSnapshot({
      filteredCount: detailed.filteredCount,
      truncatedCount: detailed.truncatedCount,
    });
  }

  public clear(): MemorySnapshot {
    this.writeItems([]);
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

  public tryHandleDirectMemoryCommand(
    prompt: string,
    lang: "ko" | "en" = "ko",
  ): { handled: boolean; summary: string } {
    const trimmed = prompt.trim();
    if (!trimmed) return { handled: false, summary: "" };
    // Never intercept compound desktop tasks or screen-referencing commands
    if (MIXED_TASK_OR_SCREEN_PATTERN.test(trimmed)) {
      return { handled: false, summary: "" };
    }

    const existing = this.getItems();
    const det = this.applyDeterministicSignals(existing, [trimmed], []);

    if (det.explicitAction === "none") {
      return { handled: false, summary: "" };
    }

    if (!this.enabled) {
      return {
        handled: true,
        summary:
          lang === "en"
            ? "Memory is turned off in Settings."
            : "기억 관리가 꺼져 있어 반영하지 않았습니다.",
      };
    }

    if (det.explicitAction === "clear") {
      if (det.changed) {
        this.writeItems(det.items);
      }
      return {
        handled: true,
        summary:
          lang === "en"
            ? "Cleared all saved memory."
            : "저장된 기억을 모두 초기화했습니다.",
      };
    }

    if (det.explicitAction === "forget") {
      if (det.changed) {
        this.writeItems(det.items);
      }
      return {
        handled: true,
        summary: det.changed
          ? lang === "en"
            ? "Removed matching memory."
            : "해당 기억을 삭제했습니다."
          : lang === "en"
            ? "No matching memory found."
            : "일치하는 기억이 없습니다.",
      };
    }

    if (det.explicitAction === "remember") {
      if (det.blockedUnsafe) {
        return {
          handled: true,
          summary:
            lang === "en"
              ? "Skipped saving due to safety filter."
              : "민감한 정보 또는 좌표로 인해 기억하지 않았습니다.",
        };
      }
      if (det.capacityFull) {
        return {
          handled: true,
          summary:
            lang === "en"
              ? `Memory is full (max ${MAX_MEMORY_ITEMS} items). Remove an old item in Settings → Memory and try again.`
              : `기억이 가득 찼습니다(최대 ${MAX_MEMORY_ITEMS}개). 설정 → 기억 관리에서 기존 항목을 정리한 뒤 다시 저장해 주세요.`,
        };
      }
      if (det.changed) {
        this.writeItems(det.items);
      }
      return {
        handled: true,
        summary: lang === "en" ? "Saved to memory." : "기억에 저장했습니다.",
      };
    }

    return { handled: false, summary: "" };
  }

  private applyDeterministicSignals(
    existing: string[],
    promptUtterances: string[],
    steerUtterances: string[],
  ): {
    changed: boolean;
    items: string[];
    needsLlm: boolean;
    explicitAction: "none" | "clear" | "forget" | "remember";
    blockedUnsafe: boolean;
    capacityFull: boolean;
  } {
    let items = [...existing];
    let changed = false;
    let needsLlm = false;
    let explicitAction: "none" | "clear" | "forget" | "remember" = "none";
    let blockedUnsafe = false;
    let capacityFull = false;

    const allUtterances = [
      ...promptUtterances.map((text) => ({ text: text.trim(), isSteer: false })),
      ...steerUtterances.map((text) => ({ text: text.trim(), isSteer: true })),
    ];

    for (const { text, isSteer } of allUtterances) {
      if (!text) continue;

      if (
        !EXTERNAL_CLEAR_SUBJECT_PATTERN.test(text) &&
        EXPLICIT_CLEAR_PATTERNS.some((p) => p.test(text))
      ) {
        explicitAction = "clear";
        if (items.length > 0) {
          items = [];
          changed = true;
        }
        continue;
      }

      let matchedForget = false;
      if (
        !EXTERNAL_FORGET_SUBJECT_PATTERN.test(text) &&
        !MIXED_TASK_OR_SCREEN_PATTERN.test(text)
      ) {
        for (const pat of EXPLICIT_FORGET_PATTERNS) {
          const m = text.match(pat);
          if (m && m[1]) {
            const target = m[1].trim().toLowerCase();
            if (isValidForgetTarget(target)) {
              explicitAction = "forget";
              const next = items.filter(
                (item) => !item.toLowerCase().includes(target),
              );
              if (next.length !== items.length) {
                items = next;
                changed = true;
              }
              matchedForget = true;
              break;
            }
          }
        }
      }
      if (matchedForget) continue;

      let matchedRemember = false;
      if (!MIXED_TASK_OR_SCREEN_PATTERN.test(text)) {
        for (const pat of EXPLICIT_REMEMBER_PATTERNS) {
          const m = text.match(pat);
          if (m && m[1]) {
            const candidate = m[1]
              .trim()
              .replace(/[.!?]+$/, "")
              .trim();
            if (!candidate || EMPTY_POLITE_CANDIDATE.test(candidate)) {
              continue;
            }
            explicitAction = "remember";
            matchedRemember = true;
            if (isSafeMemoryItem(candidate)) {
              const detailed = normalizeMemoryLinesDetailed(
                [...items, candidate].map((i) => `- ${i}`).join("\n"),
                { filterUnsafe: true },
              );
              if (detailed.truncatedCount > 0) {
                // Do not silently evict existing items when full
                capacityFull = true;
              } else if (
                detailed.items.length !== items.length ||
                detailed.items.some((v, idx) => v !== items[idx])
              ) {
                items = detailed.items;
                changed = true;
              }
            } else {
              blockedUnsafe = true;
            }
            break;
          }
        }
      }
      if (matchedRemember) continue;

      // Compound tasks mentioning "기억해" or mid-task steers with preference cues delegate to LLM delta consolidation
      if (
        (isSteer && STEER_PREFERENCE_CUE_PATTERNS.some((p) => p.test(text))) ||
        (MIXED_TASK_OR_SCREEN_PATTERN.test(text) && /(기억해|remember)/i.test(text))
      ) {
        needsLlm = true;
      }
    }

    return {
      changed,
      items,
      needsLlm,
      explicitAction,
      blockedUnsafe,
      capacityFull,
    };
  }

  private async extractDeltaWithModel(
    existing: string[],
    input: LearnInteractionInput,
  ): Promise<LlmDeltaOutcome> {
    if (!this.consolidateWithModel) return { kind: "none" };
    const existingBlock =
      existing.length > 0 ? existing.map((i) => `- ${i}`).join("\n") : "(비어 있음)";
    const steersBlock =
      (input.steers ?? []).length > 0
        ? (input.steers ?? []).map((s, idx) => `${idx + 1}. ${s}`).join("\n")
        : "(없음)";

    // Security: NEVER pass untrusted task summary / screen text into memory consolidation.
    // Delta protocol: ask ONLY for items to add or remove so the model can never silently drop existing items.
    const prompt = [
      "너는 macOS 데스크탑 에이전트 Softdive의 장기 기억 정리기다.",
      "아래 사용자 발화에서만 앞으로도 반복 적용할 '장기 선호/환경 사실'을 찾아 추가(add) 또는 교체 시 제거할 기존 항목(remove)만 반환하라.",
      "규칙:",
      "- 포함 가능: 선호 브라우저/앱, 자주 쓰는 사이트/폴더, 작업 확인/금지 규칙(예: 메일은 확인 없이 보내지 말 것), 출력 언어/스타일 선호.",
      "- 절대 금지: 비밀번호/토큰/개인정보/계좌·카드번호, 화면 좌표, 일회성 작업 내용, 현재 열려 있는 탭·창 상태.",
      "- 기존 기억을 그대로 유지할 항목은 출력하지 말고, 새로 추가할 항목은 add에, 새 선호와 충돌해 지워야 할 기존 항목 원문만 remove에 넣어라.",
      "- 새로 기억하거나 변경할 것이 없으면 {\"action\":\"none\",\"add\":[],\"remove\":[]}만 반환하라.",
      "- 반드시 순수 JSON만 출력하라: {\"action\":\"none\"|\"update\",\"add\":[\"...\"],\"remove\":[\"...\"]}",
      "",
      `[기존 기억]\n${existingBlock}`,
      "",
      `[사용자 요청]\n${input.prompt}`,
      `[작업 중 사용자 교정(Steer)]\n${steersBlock}`,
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

      const safeAdd = normalizeMemoryLines(
        rawAdd.map((i) => `- ${i}`).join("\n"),
        { filterUnsafe: true },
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
  ): { items: string[]; changed: boolean; capacityFull: boolean } {
    const removeSet = new Set(remove.map((r) => r.toLowerCase()));
    const kept = existing.filter((item) => !removeSet.has(item.toLowerCase()));

    // Never allow a delta that removes everything when nothing is being added
    if (existing.length > 0 && kept.length === 0 && add.length === 0) {
      return { items: existing, changed: false, capacityFull: false };
    }

    const detailed = normalizeMemoryLinesDetailed(
      [...kept, ...add].map((i) => `- ${i}`).join("\n"),
      { filterUnsafe: true },
    );
    const changed =
      detailed.items.length !== existing.length ||
      detailed.items.some((v, idx) => v !== existing[idx]);

    return {
      items: detailed.items,
      changed,
      capacityFull: detailed.truncatedCount > 0,
    };
  }

  public async learnFromInteraction(
    input: LearnInteractionInput,
  ): Promise<{ updated: boolean; count: number; capacityFull?: boolean }> {
    if (!this.enabled) {
      return { updated: false, count: this.getItemCount() };
    }
    if (this.learningInFlight) {
      this.pendingLearn = input;
      return { updated: false, count: this.getItemCount() };
    }

    const steers = (input.steers ?? []).map((s) => s.trim()).filter(Boolean);
    this.learningInFlight = true;
    try {
      const existing = this.getItems();
      const det = this.applyDeterministicSignals(existing, [input.prompt], steers);

      // Explicit clear / forget must be applied deterministically and never overwritten by LLM
      if (det.explicitAction === "clear" || det.explicitAction === "forget") {
        if (det.changed && this.enabled) {
          const saved = this.writeItems(det.items);
          return { updated: true, count: saved.items.length };
        }
        return { updated: false, count: existing.length };
      }

      if (det.changed && this.enabled) {
        const saved = this.writeItems(det.items);
        return { updated: true, count: saved.items.length };
      }

      if (det.capacityFull) {
        return { updated: false, count: existing.length, capacityFull: true };
      }

      // Only invoke configured model when mid-task steers or compound remember cues occurred
      if (!this.mockMode && this.consolidateWithModel && (steers.length > 0 || det.needsLlm)) {
        const startVersion = this.writeVersion;
        const outcome = await this.extractDeltaWithModel(existing, input);
        if (!this.enabled || this.writeVersion !== startVersion) {
          return { updated: false, count: this.getItemCount() };
        }
        if (outcome.kind === "update") {
          const applied = this.applyDelta(existing, outcome.add, outcome.remove);
          if (applied.changed) {
            const saved = this.writeItems(applied.items);
            return {
              updated: true,
              count: saved.items.length,
              ...(applied.capacityFull ? { capacityFull: true } : {}),
            };
          }
          if (applied.capacityFull) {
            return { updated: false, count: existing.length, capacityFull: true };
          }
        }
      }

      return { updated: false, count: existing.length };
    } catch {
      return { updated: false, count: this.getItemCount() };
    } finally {
      this.learningInFlight = false;
      const queued = this.pendingLearn;
      this.pendingLearn = null;
      if (queued && this.enabled) {
        void this.learnFromInteraction(queued);
      }
    }
  }
}
