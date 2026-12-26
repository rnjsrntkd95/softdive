import {
  Environment,
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type Content,
  type Part,
} from "@google/genai";
import type { TokenUsage } from "./budget.ts";
import type { ThinkingLevelSetting } from "./config.ts";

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
  thinkingLevel?: ThinkingLevelSetting;
  timeoutMs?: number;
}

export interface ProviderStepOutput {
  actions: PlannedAction[];
  finalText?: string;
  usage: TokenUsage;
  modelContent?: Content;
}

export interface ComputerUseProvider {
  nextStep(input: ProviderStepInput): Promise<ProviderStepOutput>;
}

/**
 * Keeps only the most recent `maxImages` inline images across conversation
 * history while preserving text, functionCall, and functionResponse structure.
 */
export function pruneOldScreenshots(
  history: Content[],
  maxImages: number,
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

  const dropCount = locations.length - limit;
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

export class GeminiComputerUseProvider implements ComputerUseProvider {
  private readonly ai: GoogleGenAI;

  constructor(apiKey: string) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  private resolveThinkingLevel(input: ProviderStepInput): ThinkingLevel {
    if (input.model.includes("neon") || input.model.includes("carbon")) {
      return input.thinkingLevel === "LOW" ? ThinkingLevel.LOW : ThinkingLevel.MEDIUM;
    }
    switch (input.thinkingLevel) {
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
        const response = await this.ai.models.generateContent({
          model: input.model,
          contents,
          config: {
            abortSignal: controller.signal,
            thinkingConfig: {
              thinkingLevel: level,
            },
            systemInstruction:
              "You are Softdive, a calm, safe, accurate macOS desktop assistant. Always include a short Korean `intent` explaining what you are about to do. Prefer accurate single steps over reckless rapid clicks. For drawing on a canvas, use `drag_and_drop` for single lines or `draw_path` for multi-point strokes in one turn. To visually highlight or sketch guides directly on the screen overlay without clicking, use `annotate_screen`.",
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
                        intent: {
                          type: Type.STRING,
                          description: "Short Korean explanation of what is being drawn.",
                        },
                      },
                      required: ["points", "intent"],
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
                        intent: {
                          type: Type.STRING,
                          description: "Short Korean explanation of the annotation.",
                        },
                      },
                      required: ["shapes", "intent"],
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
            actions.length === 0 ? textParts || "작업을 완료했습니다." : undefined,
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
}

export class MockComputerUseProvider implements ComputerUseProvider {
  public async nextStep(input: ProviderStepInput): Promise<ProviderStepOutput> {
    // Tiny delay so kill_switch integration tests can abort in-flight tasks deterministically
    await new Promise((r) => setTimeout(r, 40));

    const isSensitivePrompt = /결제|삭제|전송|pay|delete|send/i.test(input.prompt);
    const isDrawingPrompt = /그림|그려|드로잉|draw|canvas|스케치/i.test(input.prompt);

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
}
