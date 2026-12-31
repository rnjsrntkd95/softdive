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
import { GoogleGenAI } from "@google/genai";

export const MAX_MEMORY_CHARS = 2000;
export const MAX_MEMORY_ITEMS = 25;
export const MAX_ITEM_CHARS = 160;

const SENSITIVE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/i,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/i,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/i,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/i,
  /(비밀번호|패스워드|암호|인증번호|주민등록번호|주민번호|계좌번호|카드번호|보안코드|시크릿|액세스\s*키)/i,
  /\b(password|passwd|secret|api[_\s-]?key|access[_\s-]?token|auth[_\s-]?token|otp|pin\s*code|cvc|cvv|ssn)\b/i,
  /(?:\d[ -]?){13,19}/,
];

const VOLATILE_COORD_PATTERNS: RegExp[] = [
  /\(\s*\d{1,4}\s*,\s*\d{1,4}\s*\)/,
  /\bx\s*[:=]\s*\d{1,4}\s*,?\s*y\s*[:=]\s*\d{1,4}\b/i,
  /좌표\s*[:=]?\s*\d/,
];

export function isSafeMemoryItem(raw: string): boolean {
  const cleaned = raw.replace(/^[-*•\d.)\s]+/, "").trim();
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

export function normalizeMemoryLines(
  raw: string,
  options?: { filterUnsafe?: boolean },
): string[] {
  const filterUnsafe = options?.filterUnsafe ?? true;
  const lines = raw.split(/\r?\n/);
  const result: string[] = [];
  const seen = new Set<string>();
  let totalChars = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    const stripped = trimmed
      .replace(/^[-*•]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!stripped) continue;
    const clipped =
      stripped.length > MAX_ITEM_CHARS
        ? stripped.slice(0, MAX_ITEM_CHARS).trim()
        : stripped;
    if (filterUnsafe && !isSafeMemoryItem(clipped)) continue;

    const dedupeKey = clipped.toLowerCase();
    if (seen.has(dedupeKey)) continue;

    const formatted = `- ${clipped}`;
    if (result.length >= MAX_MEMORY_ITEMS) break;
    if (totalChars + formatted.length + 1 > MAX_MEMORY_CHARS) break;

    seen.add(dedupeKey);
    result.push(clipped);
    totalChars += formatted.length + 1;
  }

  return result;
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
}

export interface MemoryManagerOptions {
  baseDir?: string;
  defaultEnabled?: boolean;
  getApiKey?: () => string;
  mockMode?: boolean;
  llmExtractTimeoutMs?: number;
}

export interface LearnInteractionInput {
  prompt: string;
  steers?: string[];
  summary?: string;
}

const EXPLICIT_CLEAR_PATTERNS: RegExp[] = [
  /메모리\s*(전체\s*)?(초기화|비워|삭제|다\s*지워)/i,
  /기억\s*(전체|다|모두)\s*(지워|잊어|초기화)/i,
  /\b(clear|reset|wipe)\s+(all\s+)?(my\s+)?memory\b/i,
  /\bforget\s+everything\b/i,
];

const EXPLICIT_FORGET_PATTERNS: RegExp[] = [
  /^(.+?)\s*(?:에\s*대한\s*)?(?:기억|메모리)\s*(?:을|를)?\s*(?:지워|삭제|잊어)(?:줘|주세요)?[.!?]?$/i,
  /^(.+?)\s*잊어(?:버려)?(?:줘|주세요)?[.!?]?$/i,
  /^(?:please\s+)?forget\s+(?:that\s+|about\s+)?(.+?)[.!?]?$/i,
];

const EXPLICIT_REMEMBER_PATTERNS: RegExp[] = [
  /(?:이거\s*)?기억해\s*(?:줘|주세요|둬|두세요)?\s*[:：-]?\s*(.+)$/i,
  /^(.+?)\s*(?:라고\s*)?기억해\s*(?:줘|주세요|둬|두세요)[.!?]?$/i,
  /^(?:앞으로는|앞으로|항상|기본적으로)\s+(.+)$/i,
  /^(?:please\s+)?remember\s+(?:that\s+)?(.+)$/i,
  /^always\s+(.+)$/i,
];

const STEER_PREFERENCE_CUE_PATTERNS: RegExp[] = [
  /말고\s+.+?(?:써|쓰|열|사용|해)/i,
  /(?:항상|앞으로|기본|우선|대신|절대|하지\s*마|보내지\s*마|전송하지\s*마)/i,
  /\b(always|never|prefer|instead of|don't send|do not send|by default)\b/i,
];

export class MemoryManager {
  public readonly baseDir: string;
  public readonly memoryPath: string;
  public readonly configPath: string;

  private enabled: boolean;
  private readonly getApiKey: () => string;
  private readonly mockMode: boolean;
  private readonly llmExtractTimeoutMs: number;
  private learningInFlight = false;

  constructor(options?: MemoryManagerOptions) {
    this.baseDir = resolve(options?.baseDir ?? join(homedir(), ".softdive"));
    this.memoryPath = join(this.baseDir, "MEMORY.md");
    this.configPath = join(this.baseDir, "memory-config.json");
    this.getApiKey = options?.getApiKey ?? (() => "");
    this.mockMode = Boolean(options?.mockMode);
    this.llmExtractTimeoutMs = options?.llmExtractTimeoutMs ?? 8000;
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

  public getSnapshot(): MemorySnapshot {
    const items = this.getItems();
    const content = items.length > 0 ? items.map((i) => `- ${i}`).join("\n") : "";
    return {
      enabled: this.enabled,
      content,
      items,
      count: items.length,
      maxChars: MAX_MEMORY_CHARS,
      path: this.memoryPath,
    };
  }

  private writeItems(items: string[]): string[] {
    this.ensureBaseDir();
    if (isSymlink(this.memoryPath)) {
      throw new Error("Refusing to write symlinked MEMORY.md");
    }
    const normalized = normalizeMemoryLines(
      items.map((i) => `- ${i}`).join("\n"),
      { filterUnsafe: true },
    );
    const body =
      normalized.length > 0
        ? normalized.map((i) => `- ${i}`).join("\n") + "\n"
        : "";
    writeFileSync(this.memoryPath, body, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(this.memoryPath, 0o600);
    } catch {}
    return normalized;
  }

  public setContent(raw: string): MemorySnapshot {
    const trimmed = raw.slice(0, MAX_MEMORY_CHARS * 2);
    const normalized = normalizeMemoryLines(trimmed, { filterUnsafe: true });
    this.writeItems(normalized);
    return this.getSnapshot();
  }

  public clear(): MemorySnapshot {
    this.writeItems([]);
    return this.getSnapshot();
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

  private applyDeterministicSignals(
    existing: string[],
    utterances: string[],
  ): { changed: boolean; items: string[]; needsLlm: boolean } {
    let items = [...existing];
    let changed = false;
    let needsLlm = false;

    for (const raw of utterances) {
      const text = raw.trim();
      if (!text) continue;

      if (EXPLICIT_CLEAR_PATTERNS.some((p) => p.test(text))) {
        if (items.length > 0) {
          items = [];
          changed = true;
        }
        continue;
      }

      let matchedForget = false;
      for (const pat of EXPLICIT_FORGET_PATTERNS) {
        const m = text.match(pat);
        if (m && m[1]) {
          const target = m[1].trim().toLowerCase();
          if (target.length >= 2) {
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
      if (matchedForget) continue;

      let matchedRemember = false;
      for (const pat of EXPLICIT_REMEMBER_PATTERNS) {
        const m = text.match(pat);
        if (m && m[1]) {
          const candidate = m[1]
            .trim()
            .replace(/[.!?]+$/, "")
            .trim();
          if (isSafeMemoryItem(candidate)) {
            const next = normalizeMemoryLines(
              [...items, candidate].map((i) => `- ${i}`).join("\n"),
              { filterUnsafe: true },
            );
            if (next.length !== items.length || next.some((v, idx) => v !== items[idx])) {
              items = next;
              changed = true;
            }
            matchedRemember = true;
            break;
          }
        }
      }
      if (matchedRemember) continue;

      if (STEER_PREFERENCE_CUE_PATTERNS.some((p) => p.test(text))) {
        needsLlm = true;
        if (isSafeMemoryItem(text)) {
          const next = normalizeMemoryLines(
            [...items, text].map((i) => `- ${i}`).join("\n"),
            { filterUnsafe: true },
          );
          if (next.length !== items.length || next.some((v, idx) => v !== items[idx])) {
            items = next;
            changed = true;
          }
        }
      }
    }

    return { changed, items, needsLlm };
  }

  private async extractWithLlm(
    existing: string[],
    input: LearnInteractionInput,
    apiKey: string,
  ): Promise<string[] | null> {
    const ai = new GoogleGenAI({ apiKey });
    const existingBlock =
      existing.length > 0 ? existing.map((i) => `- ${i}`).join("\n") : "(비어 있음)";
    const steersBlock =
      (input.steers ?? []).length > 0
        ? (input.steers ?? []).map((s, idx) => `${idx + 1}. ${s}`).join("\n")
        : "(없음)";
    const prompt = [
      "너는 macOS 데스크탑 에이전트 Softdive의 장기 메모리 정리기다.",
      "아래 상호작용에서 앞으로도 반복 적용할 만한 사용자의 '장기 선호/환경 사실'만 추출해 기존 메모리와 병합하라.",
      "규칙:",
      "- 포함 가능: 선호 브라우저/앱, 자주 쓰는 사이트/폴더, 작업 금지 규칙(예: 메일은 임시저장만), 출력 언어/스타일 선호.",
      "- 절대 금지: 비밀번호/토큰/개인정보/계좌·카드번호, 화면 좌표, 일회성 작업 내용, 현재 열려 있는 탭·창 상태.",
      "- 중복되거나 충돌하는 기존 항목은 새 선호로 교체·통합하라. 최대 20개 항목, 각 항목은 짧은 한 문장.",
      "- 새로 기억할 장기 선호가 없으면 {\"action\":\"none\",\"items\":[]}만 반환하라.",
      "- 반드시 순수 JSON만 출력하라: {\"action\":\"none\"|\"update\",\"items\":[\"...\"]}",
      "",
      `[기존 메모리]\n${existingBlock}`,
      "",
      `[사용자 요청]\n${input.prompt}`,
      `[작업 중 사용자 교정(Steer)]\n${steersBlock}`,
      `[작업 요약]\n${input.summary ?? ""}`,
    ].join("\n");

    const timeoutPromise = new Promise<null>((resolveTimeout) => {
      setTimeout(() => resolveTimeout(null), this.llmExtractTimeoutMs);
    });

    const callPromise = (async () => {
      const resp = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          temperature: 0.1,
          maxOutputTokens: 320,
          responseMimeType: "application/json",
        },
      });
      const text = (resp.text ?? "").trim();
      if (!text) return null;
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start < 0 || end <= start) return null;
      const parsed = JSON.parse(text.slice(start, end + 1)) as {
        action?: string;
        items?: unknown;
      };
      if (parsed.action !== "update" || !Array.isArray(parsed.items)) {
        return null;
      }
      const strItems = parsed.items.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      );
      return normalizeMemoryLines(
        strItems.map((i) => `- ${i}`).join("\n"),
        { filterUnsafe: true },
      );
    })();

    try {
      return await Promise.race([callPromise, timeoutPromise]);
    } catch {
      return null;
    }
  }

  public async learnFromInteraction(
    input: LearnInteractionInput,
  ): Promise<{ updated: boolean; count: number }> {
    if (!this.enabled) {
      return { updated: false, count: this.getItemCount() };
    }
    if (this.learningInFlight) {
      return { updated: false, count: this.getItemCount() };
    }
    const steers = (input.steers ?? []).map((s) => s.trim()).filter(Boolean);
    const utterances = [input.prompt, ...steers];

    this.learningInFlight = true;
    try {
      const existing = this.getItems();
      const apiKey = this.mockMode ? "" : this.getApiKey().trim();

      // If we have steering corrections or preference cues AND an API key, prefer LLM consolidation
      const det = this.applyDeterministicSignals(existing, utterances);
      const hasSteers = steers.length > 0;

      if (apiKey && (hasSteers || det.needsLlm)) {
        const llmItems = await this.extractWithLlm(existing, input, apiKey);
        if (llmItems !== null) {
          const saved = this.writeItems(llmItems);
          return { updated: true, count: saved.length };
        }
      }

      if (det.changed) {
        const saved = this.writeItems(det.items);
        return { updated: true, count: saved.length };
      }

      return { updated: false, count: existing.length };
    } catch {
      return { updated: false, count: this.getItemCount() };
    } finally {
      this.learningInFlight = false;
    }
  }
}
