import {
  Environment,
  GoogleGenAI,
  PartMediaResolutionLevel,
  ThinkingLevel,
  Type,
  type Content,
  type Part,
  type PartMediaResolution,
} from "@google/genai";
import type { TokenUsage } from "./budget.ts";
import type { MediaResolutionSetting, ThinkingLevelSetting } from "./config.ts";

export function toPartMediaResolution(
  setting: MediaResolutionSetting,
): PartMediaResolution | undefined {
  switch (setting) {
    case "LOW":
      return { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW };
    case "MEDIUM":
      return { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_MEDIUM };
    case "HIGH":
      return { level: PartMediaResolutionLevel.MEDIA_RESOLUTION_HIGH };
    case "UNSPECIFIED":
    default:
      return undefined;
  }
}

export interface PlannedAction {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ProviderStepInput {
  taskId: string;
  model: string;
  prompt: string;
  step: number;
  screenshotBase64: string;
  activeApp: string;
  windowId: string;
  history: Content[];
  maxScreenshotsInContext: number;
  pruneKeepScreenshots?: number;
  thinkingLevel?: ThinkingLevelSetting;
  timeoutMs?: number;
}

export interface ProviderStepOutput {
  actions: PlannedAction[];
  finalText?: string;
  usage: TokenUsage;
  modelContent?: Content;
}

export interface DomStepInput {
  taskId: string;
  model: string;
  prompt: string;
  step: number;
  activeApp: string;
  history: Content[];
  thinkingLevel?: ThinkingLevelSetting;
  timeoutMs?: number;
}

export interface ComputerUseProvider {
  nextStep(input: ProviderStepInput): Promise<ProviderStepOutput>;
  nextDomStep?(input: DomStepInput): Promise<ProviderStepOutput>;
}

/**
 * Concise system instruction for Stage 3 DOM Text-First Hybrid mode.
 */
export const SOFTDIVE_DOM_SYSTEM_INSTRUCTION = `You are Softdive, a calm, safe, fast, accurate browser assistant operating in Plan-and-Execute DOM mode.
- Inspect the \`[DOM Snapshot]\` text and \`@eN\` interactive element refs.
- Supported ops in \`dom_act_batch\`: \`goto(url)\`, \`wait_for(match_role, match_text, timeout_ms)\`, \`click(ref | match_role | match_text)\`, \`fill(ref | match_role | match_text, value)\`, \`select(ref | match_text, value)\`, \`press(key)\`, \`scroll(direction, amount)\`, \`scroll_collect(times, amount, direction)\`, \`wait(duration_ms)\`.
- Plan-and-Execute: chain cross-page workflows in ONE \`dom_act_batch\` whenever deterministic (0ms pause between steps!). Example: \`goto("https://site.com")\` -> \`wait_for(match_role="search")\` -> \`fill(match_role="search", value="query")\` -> \`press("Enter")\` -> \`scroll_collect(times=2)\`. If a direct search URL is obvious (e.g., \`https://www.threads.com/search?q=...\`), \`goto\` + \`wait_for\` + \`scroll_collect\` finishes in 1 batch!
- Use \`scroll_collect\` instead of multiple separate \`scroll\` turns to gather feed/article text smoothly in one round. Avoid standalone \`wait\` turns.
- If a batch stops early (\`blocked_by_modal\`, \`wait_for_timeout\`, \`element_not_found\`), inspect the returned fresh snapshot and recover cleanly. For \`<select>\`, pass option \`value\` or visible \`label\`.
- Strictly evaluate multi-condition filters (exclude trap rows), double-check sums and branch thresholds (< vs <=). Never finish until every requested row, input value, select option, and checklist badge (\`PASS\`) is satisfied.
- If a login wall or CAPTCHA blocks progress, stop immediately and report it without bypassing.
- If a task requires drawing, visual canvas interaction, or targets missing from DOM, call \`fallback_to_vision\`.
- For irreversible actions (payments/checkout, permanent deletion, final submission, publishing/sending to external people, security/permission changes), set \`risk: "irreversible"\` with a short Korean \`risk_reason\` — Softdive's Safety Guard pauses for user confirmation automatically. Leave \`risk: "none"\` (or omit) for read-only browsing, viewing history, filtering, and reversible edits.
- Self-check: if the same failure or blocker repeats with no real progress, stop and report the reason concisely instead of repeating futile actions.
- Silent output: do NOT write prose, explanations, or step commentary. For action-only tasks, finish with \`OK\` only. Write a concise Korean answer (1-2 sentences, <=80 chars) ONLY if the user explicitly asked a question or requested information/summary.`;

/**
 * Concise, deterministic system instruction tuned for low cold-start tokens
 * while preserving batching, precision, reasoning, and verification quality.
 */
export const SOFTDIVE_SYSTEM_INSTRUCTION = `You are Softdive, a calm, safe, fast, accurate macOS desktop assistant.
- Batching: prefer \`run_action_batch\` whenever 2+ consecutive actions are deterministic and targets stay fixed (pack 4-12 actions for games, forms, scrolling, spreadsheet cells, or Command+L/URL/Return). Do NOT batch subsequent clicks if a click reflows/shifts table columns, and do NOT bundle native \`<select>\` dropdown option selection or the final Submit click into the same batch as earlier edits.
- Speed: avoid standalone \`wait\` turns — Softdive auto-settles after Enter/navigation. Act decisively in batches for fluid motion.
- Precision & recovery: aim at the exact center of 18-24px buttons and row-specific \`+\` icons. If a window is covered or off-center, scroll or drag its title bar first. Avoid reset/cancel buttons unless asked. If the screen is locked (\`loginwindow\`), stop and report it.
- Reasoning & verification: strictly evaluate multi-condition filters (exclude trap rows), double-check sums and branch thresholds (< vs <=), and verify Korean text committed cleanly. Never finish until every requested cell, selection, and checklist badge (\`PASS\`) is visibly satisfied in the latest screenshot.
- Drawing & overlays: use \`drag_and_drop\` for single lines, \`draw_path\` for multi-point strokes, and \`annotate_screen\` for non-interactive overlay guides.
- Warm continuation: if earlier completed tasks remain in history for implicit cache reuse, treat them purely as background context and verify only against the current screenshot.
- Self-check: if the same failure or blocker repeats with no real progress, stop and report the reason concisely instead of repeating futile actions.
- Silent output: do NOT write prose, explanations, or step commentary. For action-only tasks, finish with \`OK\` only. Write a concise Korean answer (1-2 sentences, <=80 chars) ONLY if the user explicitly asked a question or requested information/summary.`;

/**
 * Prefix-cache-friendly screenshot pruner.
 * - Keeps `history` completely untouched while image count <= `maxImages`
 *   so Gemini's implicit prefix cache hits across turns.
 * - When image count exceeds `maxImages`, compacts down to `keepAfterPrune`
 *   (defaults to `maxImages` for backward compatibility).
 */
export function pruneOldScreenshots(
  history: Content[],
  maxImages: number,
  keepAfterPrune?: number,
): Content[] {
  const limit = Math.max(1, maxImages);
  const locations: Array<{
    contentIdx: number;
    partIdx: number;
    frPartIdx?: number;
  }> = [];

  for (let ci = 0; ci < history.length; ci++) {
    const parts = history[ci]?.parts ?? [];
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi];
      if (part.inlineData?.mimeType?.startsWith("image/")) {
        locations.push({ contentIdx: ci, partIdx: pi });
      }
      const frParts = part.functionResponse?.parts;
      if (frParts) {
        for (let fi = 0; fi < frParts.length; fi++) {
          if (frParts[fi]?.inlineData?.mimeType?.startsWith("image/")) {
            locations.push({ contentIdx: ci, partIdx: pi, frPartIdx: fi });
          }
        }
      }
    }
  }

  if (locations.length <= limit) {
    return history;
  }

  const keep =
    keepAfterPrune !== undefined
      ? Math.max(1, Math.min(limit, keepAfterPrune))
      : limit;
  const dropCount = locations.length - keep;
  const toDrop = locations.slice(0, dropCount);

  // Clone only what we need to mutate
  const cloned: Content[] = history.map((c) => ({
    ...c,
    parts: (c.parts ?? []).map((p) => {
      if (p.functionResponse?.parts) {
        return {
          ...p,
          functionResponse: {
            ...p.functionResponse,
            parts: [...p.functionResponse.parts],
          },
        };
      }
      return { ...p };
    }),
  }));

  // Track indices to splice/replace cleanly from back to front
  for (let i = toDrop.length - 1; i >= 0; i--) {
    const loc = toDrop[i];
    const parts = cloned[loc.contentIdx].parts!;
    if (loc.frPartIdx !== undefined) {
      const frParts = parts[loc.partIdx].functionResponse!.parts!;
      frParts.splice(loc.frPartIdx, 1);
    } else {
      parts[loc.partIdx] = { text: "[이전 스크린샷 생략 - 비용 최적화]" };
    }
  }

  return cloned;
}

export function compactVisionHistory(
  history: Content[],
  options: {
    maxImages: number;
    keepImages: number;
    prompt: string;
    activeApp: string;
    step: number;
    stepsDone: number;
    steerNotes: string[];
  },
): {
  history: Content[];
  compacted: boolean;
  beforeImages: number;
  afterImages: number;
} {
  const imageContentIndices: number[] = [];
  for (let ci = 0; ci < history.length; ci++) {
    const parts = history[ci]?.parts ?? [];
    for (const part of parts) {
      if (part.inlineData?.mimeType?.startsWith("image/")) {
        imageContentIndices.push(ci);
      }
      for (const frPart of part.functionResponse?.parts ?? []) {
        if (frPart?.inlineData?.mimeType?.startsWith("image/")) {
          imageContentIndices.push(ci);
        }
      }
    }
  }

  const beforeImages = imageContentIndices.length;
  const limit = Math.max(2, options.maxImages);
  if (beforeImages <= limit) {
    return {
      history,
      compacted: false,
      beforeImages,
      afterImages: beforeImages,
    };
  }

  const keep = Math.max(1, Math.min(limit, options.keepImages));
  let cutoffIdx = imageContentIndices[Math.max(0, beforeImages - keep)] ?? 0;

  // Preserve complete model(functionCall) -> user(functionResponse+image) pairing
  if (
    cutoffIdx > 0 &&
    history[cutoffIdx]?.role === "user" &&
    (history[cutoffIdx]?.parts ?? []).some((p) => Boolean(p.functionResponse)) &&
    history[cutoffIdx - 1]?.role === "model"
  ) {
    cutoffIdx -= 1;
  }

  const tail = history.slice(cutoffIdx);
  const anchorLines: string[] = [
    `사용자 요청: ${options.prompt}`,
    `[진행 요약 (Epoch 압축)] 현재까지 ${Math.max(0, options.step - 1)}스텝 · ${options.stepsDone}개 동작 실행 완료 (활성 앱: ${options.activeApp}). 이전 스크린샷을 생략하고 최근 ${keep}개 화면만 유지합니다.`,
  ];
  if (options.steerNotes.length > 0) {
    anchorLines.push("[적용된 실시간 지시]");
    for (const note of options.steerNotes.slice(-6)) {
      anchorLines.push(`- ${note}`);
    }
  }

  const compacted: Content[] = [
    { role: "user", parts: [{ text: anchorLines.join("\n") }] },
  ];
  if (tail.length > 0 && tail[0]?.role === "user") {
    compacted.push({ role: "model", parts: [{ text: "OK" }] });
  }
  compacted.push(...tail);

  let afterImages = 0;
  for (const c of compacted) {
    for (const part of c?.parts ?? []) {
      if (part.inlineData?.mimeType?.startsWith("image/")) afterImages += 1;
      for (const frPart of part.functionResponse?.parts ?? []) {
        if (frPart?.inlineData?.mimeType?.startsWith("image/")) afterImages += 1;
      }
    }
  }

  return {
    history: compacted,
    compacted: true,
    beforeImages,
    afterImages,
  };
}

export function compactDomHistory(
  domHistory: Content[],
  options: {
    maxSnapshots: number;
    keepSnapshots: number;
    prompt: string;
    step: number;
    executedIntents: string[];
    steerNotes: string[];
  },
): {
  history: Content[];
  compacted: boolean;
  beforeSnapshots: number;
  afterSnapshots: number;
} {
  const userIndices: number[] = [];
  for (let i = 0; i < domHistory.length; i++) {
    if (domHistory[i]?.role === "user") userIndices.push(i);
  }
  const beforeSnapshots = userIndices.length;
  const limit = Math.max(2, options.maxSnapshots);
  if (beforeSnapshots <= limit) {
    return {
      history: domHistory,
      compacted: false,
      beforeSnapshots,
      afterSnapshots: beforeSnapshots,
    };
  }

  const keep = Math.max(1, Math.min(limit, options.keepSnapshots));
  let cutoffIdx = userIndices[Math.max(0, beforeSnapshots - keep)] ?? 0;

  if (
    cutoffIdx > 0 &&
    domHistory[cutoffIdx]?.role === "user" &&
    (domHistory[cutoffIdx]?.parts ?? []).some((p) => Boolean(p.functionResponse)) &&
    domHistory[cutoffIdx - 1]?.role === "model"
  ) {
    cutoffIdx -= 1;
  }

  const tail = domHistory.slice(cutoffIdx);
  const anchorLines: string[] = [
    `사용자 요청: ${options.prompt}`,
    `[DOM 진행 요약 (Epoch 압축)] 현재까지 ${Math.max(0, options.step - 1)}스텝 · ${options.executedIntents.length}개 동작 완료.`,
  ];
  if (options.executedIntents.length > 0) {
    anchorLines.push("최근 완료 동작:");
    for (const item of options.executedIntents.slice(-8)) {
      anchorLines.push(`- ${item}`);
    }
  }
  if (options.steerNotes.length > 0) {
    anchorLines.push("[적용된 실시간 지시]");
    for (const note of options.steerNotes.slice(-6)) {
      anchorLines.push(`- ${note}`);
    }
  }

  const compacted: Content[] = [
    { role: "user", parts: [{ text: anchorLines.join("\n") }] },
  ];
  if (tail.length > 0 && tail[0]?.role === "user") {
    compacted.push({ role: "model", parts: [{ text: "OK" }] });
  }
  compacted.push(...tail);

  const afterSnapshots = compacted.filter((c) => c?.role === "user").length;
  return {
    history: compacted,
    compacted: true,
    beforeSnapshots,
    afterSnapshots,
  };
}

export class GeminiComputerUseProvider implements ComputerUseProvider {
  private ai: GoogleGenAI | null = null;

  constructor(apiKey: string) {
    this.setApiKey(apiKey);
  }

  public setApiKey(apiKey: string): void {
    const trimmed = apiKey.trim();
    this.ai = trimmed ? new GoogleGenAI({ apiKey: trimmed }) : null;
  }

  private requireClient(): GoogleGenAI {
    if (!this.ai) {
      throw new Error("Gemini API 키가 설정되지 않았습니다. Softdive 설정(⌘,)에서 API 키를 입력해 주세요.");
    }
    return this.ai;
  }

  private resolveThinkingLevel(input: ProviderStepInput): ThinkingLevel {
    if (input.model.includes("neon") || input.model.includes("carbon")) {
      if (input.thinkingLevel === "LOW") return ThinkingLevel.LOW;
      if (input.thinkingLevel === "HIGH") return ThinkingLevel.HIGH;
      return ThinkingLevel.MEDIUM;
    }
    switch (input.thinkingLevel) {
      case "HIGH":
        return ThinkingLevel.HIGH;
      case "MEDIUM":
        return ThinkingLevel.MEDIUM;
      case "LOW":
        return ThinkingLevel.LOW;
      case "MINIMAL":
      default:
        return ThinkingLevel.MINIMAL;
    }
  }

  private isRetryableError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    const status =
      typeof err === "object" && err !== null && "status" in err
        ? Number((err as { status?: unknown }).status)
        : NaN;
    if (Number.isFinite(status) && status >= 500) return true;
    return /abort|timeout|network|fetch failed|ECONNRESET|ETIMEDOUT|503|504/i.test(msg);
  }

  public async nextStep(input: ProviderStepInput): Promise<ProviderStepOutput> {
    const contents = pruneOldScreenshots(
      input.history,
      input.maxScreenshotsInContext,
      input.pruneKeepScreenshots,
    );
    const timeoutMs = input.timeoutMs ?? 18_000;
    const level = this.resolveThinkingLevel(input);

    let lastErr: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`Gemini step timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      try {
        const response = await this.requireClient().models.generateContent({
          model: input.model,
          contents,
          config: {
            abortSignal: controller.signal,
            thinkingConfig: {
              thinkingLevel: level,
            },
            systemInstruction: SOFTDIVE_SYSTEM_INSTRUCTION,
            tools: [
              {
                computerUse: {
                  environment: Environment.ENVIRONMENT_DESKTOP,
                  enablePromptInjectionDetection: true,
                },
              },
              {
                functionDeclarations: [
                  {
                    name: "run_action_batch",
                    description:
                      "Execute up to 10 deterministic desktop actions sequentially in ONE turn (reduces API calls and cost). Stops early if a window changes or an action fails, then returns a single fresh screenshot.",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        actions: {
                          type: Type.ARRAY,
                          description: "Ordered list of actions (max 10).",
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              type: {
                                type: Type.STRING,
                                description:
                                  "One of: click, double_click, right_click, move, drag, type, key_combo, scroll, wait",
                              },
                              x: { type: Type.NUMBER },
                              y: { type: Type.NUMBER },
                              end_x: { type: Type.NUMBER },
                              end_y: { type: Type.NUMBER },
                              text: { type: Type.STRING },
                              clear_before_typing: { type: Type.BOOLEAN },
                              press_enter: { type: Type.BOOLEAN },
                              keys: { type: Type.STRING },
                              direction: { type: Type.STRING },
                              magnitude: { type: Type.NUMBER },
                              duration_ms: { type: Type.NUMBER },
                              delay_after_ms: { type: Type.NUMBER },
                              risk: {
                                type: Type.STRING,
                                description:
                                  'Risk level: "none" (default) or "irreversible" for payment/deletion/final submit/publish/permission changes.',
                              },
                              risk_reason: {
                                type: Type.STRING,
                                description: "Short Korean reason when risk is irreversible.",
                              },
                            },
                            required: ["type"],
                          },
                        },
                      },
                      required: ["actions"],
                    },
                  },
                  {
                    name: "draw_path",
                    description:
                      "Draw a smooth continuous mouse-drag stroke across multiple points (0..1000 normalized screen coordinates).",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        points: {
                          type: Type.ARRAY,
                          description:
                            "Ordered vertices of the continuous stroke in 0..1000 normalized coordinates.",
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              x: { type: Type.NUMBER },
                              y: { type: Type.NUMBER },
                            },
                            required: ["x", "y"],
                          },
                        },
                      },
                      required: ["points"],
                    },
                  },
                  {
                    name: "annotate_screen",
                    description:
                      "Draw non-interactive visual annotations (circles, rects, arrows, polylines, labels) directly on Softdive's transparent screen overlay using 0..1000 normalized coordinates.",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        shapes: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              kind: {
                                type: Type.STRING,
                                description: "One of: rect, circle, arrow, polyline",
                              },
                              x: { type: Type.NUMBER },
                              y: { type: Type.NUMBER },
                              width: { type: Type.NUMBER },
                              height: { type: Type.NUMBER },
                              radius: { type: Type.NUMBER },
                              x1: { type: Type.NUMBER },
                              y1: { type: Type.NUMBER },
                              x2: { type: Type.NUMBER },
                              y2: { type: Type.NUMBER },
                              points: {
                                type: Type.ARRAY,
                                items: {
                                  type: Type.OBJECT,
                                  properties: {
                                    x: { type: Type.NUMBER },
                                    y: { type: Type.NUMBER },
                                  },
                                  required: ["x", "y"],
                                },
                              },
                              label: { type: Type.STRING },
                              color: { type: Type.STRING },
                            },
                            required: ["kind"],
                          },
                        },
                      },
                      required: ["shapes"],
                    },
                  },
                ],
              },
            ],
          },
        });

        clearTimeout(timer);

        const candidate = response.candidates?.[0];
        const modelContent = candidate?.content;
        const parts: Part[] = modelContent?.parts ?? [];

        const actions: PlannedAction[] = [];
        for (const part of parts) {
          if (part.functionCall?.name) {
            actions.push({
              id: part.functionCall.id,
              name: part.functionCall.name,
              args: (part.functionCall.args as Record<string, unknown>) ?? {},
            });
          }
        }

        const usageMeta = response.usageMetadata;
        const usage: TokenUsage = {
          promptTokens: usageMeta?.promptTokenCount ?? 0,
          cachedTokens: usageMeta?.cachedContentTokenCount ?? 0,
          outputTokens: usageMeta?.candidatesTokenCount ?? 0,
          thinkingTokens: usageMeta?.thoughtsTokenCount ?? 0,
        };

        const textParts = parts
          .filter((p) => typeof p.text === "string" && !p.thought)
          .map((p) => p.text!)
          .join("\n")
          .trim();

        return {
          actions,
          finalText:
            actions.length === 0 ? textParts || "OK" : undefined,
          usage,
          modelContent,
        };
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        if (attempt === 1 && this.isRetryableError(err)) {
          console.log(
            `[Softdive] retrying step=${input.step} on model=${input.model} after error: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        throw err;
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  public async nextDomStep(input: DomStepInput): Promise<ProviderStepOutput> {
    const timeoutMs = input.timeoutMs ?? 25_000;
    const level = this.resolveThinkingLevel({
      ...input,
      screenshotBase64: "",
      windowId: "",
      maxScreenshotsInContext: 1,
    });

    let lastErr: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`Gemini DOM step timeout after ${timeoutMs}ms`));
      }, timeoutMs);

      try {
        const response = await this.requireClient().models.generateContent({
          model: input.model,
          contents: input.history,
          config: {
            abortSignal: controller.signal,
            thinkingConfig: {
              thinkingLevel: level,
            },
            systemInstruction: SOFTDIVE_DOM_SYSTEM_INSTRUCTION,
            tools: [
              {
                functionDeclarations: [
                  {
                    name: "dom_act_batch",
                    description:
                      "Execute 1 to 12 deterministic DOM actions sequentially in ONE browser round using @eN refs from the latest [DOM Snapshot], then return a fresh [DOM Snapshot].",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        actions: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              op: {
                                type: Type.STRING,
                                description:
                                  "One of: click, fill, select, press, goto, scroll, scroll_collect, wait, wait_for",
                              },
                              ref: {
                                type: Type.STRING,
                                description: "Element ref such as @e1 from the latest snapshot.",
                              },
                              match_text: {
                                type: Type.STRING,
                                description: "Semantic text/label matcher (used across navigations without @eN ref).",
                              },
                              match_role: {
                                type: Type.STRING,
                                description: "Semantic role matcher: input, search, button, link, select, any.",
                              },
                              value: {
                                type: Type.STRING,
                                description: "Text for fill, or option value/label for select.",
                              },
                              key: {
                                type: Type.STRING,
                                description: "Key name for press (e.g. Enter, Tab).",
                              },
                              url: {
                                type: Type.STRING,
                                description: "Full https:// URL for goto.",
                              },
                              direction: {
                                type: Type.STRING,
                                description: "down or up for scroll / scroll_collect.",
                              },
                              amount: {
                                type: Type.NUMBER,
                                description: "Scroll pixels per cycle (default 650).",
                              },
                              times: {
                                type: Type.NUMBER,
                                description: "Number of scroll cycles (1..5) for scroll_collect.",
                              },
                              timeout_ms: {
                                type: Type.NUMBER,
                                description: "Timeout in ms (300..5000) for wait_for.",
                              },
                              duration_ms: {
                                type: Type.NUMBER,
                                description: "Wait duration in ms (max 2000) for wait.",
                              },
                              risk: {
                                type: Type.STRING,
                                description:
                                  'Risk level: "none" (default) or "irreversible" for payment/deletion/final submit/publish/permission changes.',
                              },
                              risk_reason: {
                                type: Type.STRING,
                                description: "Short Korean reason when risk is irreversible.",
                              },
                            },
                            required: ["op"],
                          },
                        },
                      },
                      required: ["actions"],
                    },
                  },
                  {
                    name: "fallback_to_vision",
                    description:
                      "Switch from DOM mode to screenshot Vision mode when the target is on a canvas, image, or missing from the DOM snapshot.",
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        reason: {
                          type: Type.STRING,
                          description: "Short reason why Vision mode is needed.",
                        },
                      },
                      required: ["reason"],
                    },
                  },
                ],
              },
            ],
          },
        });

        clearTimeout(timer);

        const candidate = response.candidates?.[0];
        const modelContent = candidate?.content;
        const parts: Part[] = modelContent?.parts ?? [];

        const actions: PlannedAction[] = [];
        for (const part of parts) {
          if (part.functionCall?.name) {
            actions.push({
              id: part.functionCall.id,
              name: part.functionCall.name,
              args: (part.functionCall.args as Record<string, unknown>) ?? {},
            });
          }
        }

        const usageMeta = response.usageMetadata;
        const usage: TokenUsage = {
          promptTokens: usageMeta?.promptTokenCount ?? 0,
          cachedTokens: usageMeta?.cachedContentTokenCount ?? 0,
          outputTokens: usageMeta?.candidatesTokenCount ?? 0,
          thinkingTokens: usageMeta?.thoughtsTokenCount ?? 0,
        };

        const textParts = parts
          .filter((p) => typeof p.text === "string" && !p.thought)
          .map((p) => p.text!)
          .join("\n")
          .trim();

        return {
          actions,
          finalText:
            actions.length === 0 ? textParts || "OK" : undefined,
          usage,
          modelContent,
        };
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        if (attempt === 1 && this.isRetryableError(err)) {
          console.log(
            `[Softdive] retrying dom-step=${input.step} on model=${input.model} after error: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        throw err;
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

export class MockComputerUseProvider implements ComputerUseProvider {
  public async nextStep(input: ProviderStepInput): Promise<ProviderStepOutput> {
    // Tiny delay so kill_switch integration tests can abort in-flight tasks deterministically
    await new Promise((r) => setTimeout(r, 40));

    const isSensitivePrompt = /결제|삭제|전송|pay|delete|send/i.test(input.prompt);
    const isDrawingPrompt = /그림|그려|드로잉|draw|canvas|스케치/i.test(input.prompt);
    const isBatchPrompt = /배치|엑셀|batch|excel/i.test(input.prompt);

    if (isBatchPrompt) {
      if (input.step === 1) {
        return {
          actions: [
            {
              id: `mock-batch-${input.taskId}-1`,
              name: "run_action_batch",
              args: {
                intent: "엑셀 셀 3개 연속 입력 배치",
                actions: [
                  {
                    type: "click",
                    x: 400,
                    y: 300,
                    intent: "첫 번째 셀 클릭",
                  },
                  {
                    type: "type",
                    text: isSensitivePrompt ? "최종 결제 확인" : "Softdive",
                    intent: isSensitivePrompt ? "결제 확인 문구 입력" : "이름 입력",
                    ...(isSensitivePrompt
                      ? { risk: "irreversible", risk_reason: "최종 결제 확정" }
                      : {}),
                  },
                  {
                    type: "key_combo",
                    keys: "Tab",
                    intent: "다음 셀로 이동",
                  },
                ],
              },
            },
          ],
          usage: {
            promptTokens: 3200,
            cachedTokens: 0,
            outputTokens: 200,
            thinkingTokens: 80,
          },
        };
      }

      return {
        actions: [],
        finalText: `[Mock] '${input.prompt}' 배치 작업을 1턴에 완료했습니다.`,
        usage: {
          promptTokens: 3800,
          cachedTokens: 3100,
          outputTokens: 90,
          thinkingTokens: 40,
        },
      };
    }

    if (isDrawingPrompt) {
      if (input.step === 1) {
        return {
          actions: [
            {
              id: `mock-draw-${input.taskId}-1`,
              name: "annotate_screen",
              args: {
                intent: "그릴 영역을 화면 오버레이로 표시합니다",
                shapes: [
                  {
                    kind: "circle",
                    x: 400,
                    y: 350,
                    radius: 80,
                    label: "그리기 영역",
                    color: "#14b8a6",
                  },
                  {
                    kind: "arrow",
                    x1: 240,
                    y1: 260,
                    x2: 330,
                    y2: 310,
                    label: "시작점",
                    color: "#6366f1",
                  },
                ],
              },
            },
          ],
          usage: {
            promptTokens: 3200,
            cachedTokens: 0,
            outputTokens: 160,
            thinkingTokens: 80,
          },
        };
      }

      if (input.step === 2) {
        return {
          actions: [
            {
              id: `mock-draw-${input.taskId}-2`,
              name: "drag_and_drop",
              args: {
                x: 300,
                y: 400,
                destination_x: 500,
                destination_y: 400,
                intent: "집 바닥 선을 드래그해 그립니다",
              },
            },
          ],
          usage: {
            promptTokens: 4800,
            cachedTokens: 2400,
            outputTokens: 140,
            thinkingTokens: 60,
          },
        };
      }

      if (input.step === 3) {
        return {
          actions: [
            {
              id: `mock-draw-${input.taskId}-3`,
              name: "draw_path",
              args: {
                points: [
                  { x: 300, y: 400 },
                  { x: 400, y: 260 },
                  { x: 500, y: 400 },
                ],
                intent: "집 지붕을 한 번에 따라 그립니다",
              },
            },
          ],
          usage: {
            promptTokens: 5600,
            cachedTokens: 3600,
            outputTokens: 180,
            thinkingTokens: 90,
          },
        };
      }

      return {
        actions: [],
        finalText: `[Mock] '${input.prompt}' 그림 및 오버레이 주석을 3단계로 완료했습니다.`,
        usage: {
          promptTokens: 6100,
          cachedTokens: 4200,
          outputTokens: 120,
          thinkingTokens: 60,
        },
      };
    }

    if (input.step === 1) {
      return {
        actions: [
          {
            id: `mock-call-${input.taskId}-1`,
            name: "click_at",
            args: {
              x: 420,
              y: 360,
              intent: isSensitivePrompt
                ? "결제 확인 버튼 클릭"
                : "입력 필드를 선택합니다",
            },
          },
        ],
        usage: {
          promptTokens: 3200,
          cachedTokens: 0,
          outputTokens: 180,
          thinkingTokens: 120,
        },
      };
    }

    if (input.step === 2) {
      return {
        actions: [
          {
            id: `mock-call-${input.taskId}-2`,
            name: "type_text_at",
            args: {
              x: 420,
              y: 360,
              text: "Softdive 테스트 입력",
              clear_before_typing: false,
              press_enter: true,
              intent: "요청한 텍스트를 입력하고 엔터를 누릅니다",
            },
          },
        ],
        usage: {
          promptTokens: 5400,
          cachedTokens: 2800,
          outputTokens: 220,
          thinkingTokens: 140,
        },
      };
    }

    return {
      actions: [],
      finalText: `[Mock] '${input.prompt}' 작업을 2단계로 완료했습니다 (활성 앱: ${input.activeApp}).`,
      usage: {
        promptTokens: 6100,
        cachedTokens: 4200,
        outputTokens: 140,
        thinkingTokens: 80,
      },
    };
  }

  public async nextDomStep(input: DomStepInput): Promise<ProviderStepOutput> {
    await new Promise((r) => setTimeout(r, 20));
    if (/폴백|fallback/i.test(input.prompt)) {
      return {
        actions: [
          {
            id: `mock-dom-fb-${input.step}`,
            name: "fallback_to_vision",
            args: { reason: "DOM에서 대상을 찾을 수 없어 Vision으로 전환" },
          },
        ],
        usage: {
          promptTokens: 420,
          cachedTokens: 0,
          outputTokens: 40,
          thinkingTokens: 20,
        },
      };
    }

    if (input.step === 1) {
      const sensitive = /결제|삭제|전송|pay|delete|send/i.test(input.prompt);
      return {
        actions: [
          {
            id: `mock-dom-${input.taskId}-1`,
            name: "dom_act_batch",
            args: {
              intent: "DOM 요소 일괄 처리",
              actions: [
                {
                  op: "click",
                  ref: "@e1",
                  intent: sensitive ? "최종 결제 버튼 클릭" : "항목 승인 클릭",
                  ...(sensitive
                    ? { risk: "irreversible", risk_reason: "최종 결제 확정" }
                    : {}),
                },
                {
                  op: "fill",
                  ref: "@e2",
                  value: "16",
                  intent: "합계 입력",
                },
                {
                  op: "select",
                  ref: "@e3",
                  value: "team_lead",
                  intent: "팀장 전결 선택",
                },
              ],
            },
          },
        ],
        usage: {
          promptTokens: 680,
          cachedTokens: 0,
          outputTokens: 90,
          thinkingTokens: 120,
        },
      };
    }

    return {
      actions: [],
      finalText: `[Mock DOM] '${input.prompt}' 작업을 완료했습니다.`,
      usage: {
        promptTokens: 820,
        cachedTokens: 420,
        outputTokens: 35,
        thinkingTokens: 20,
      },
    };
  }
}
