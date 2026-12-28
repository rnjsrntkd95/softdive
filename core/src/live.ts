import {
  Behavior,
  FunctionResponseScheduling,
  GoogleGenAI,
  Modality,
  Type,
  type FunctionDeclaration,
  type LiveServerMessage,
  type ModalityTokenCount,
  type UsageMetadata,
} from "@google/genai";
import type { KeepAwakeGuard } from "./awake.ts";
import {
  BudgetTracker,
  extractLiveTokenUsage,
  type LiveTokenUsage,
} from "./budget.ts";
import type { SoftdiveConfig } from "./config.ts";
import { normalizedToScreen } from "./coordinates.ts";
import type {
  LiveClientToCoreMessage,
  LiveCoreToClientMessage,
  LiveSessionState,
  OverlayShape,
} from "./protocol.ts";
import type { TaskEvent, TaskSession } from "./session.ts";

export const SILENCE_RMS_THRESHOLD = 250;

export function computePcm16Rms(base64Pcm: string): number {
  if (!base64Pcm) return 0;
  let buf: Buffer;
  try {
    buf = Buffer.from(base64Pcm, "base64");
  } catch {
    return 0;
  }
  const sampleCount = Math.floor(buf.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(i * 2);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export interface LiveToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LiveUpstreamCallbacks {
  onOpen?: () => void;
  onAudioOut: (base64Pcm24k: string, mimeType: string) => void;
  onInterrupted: () => void;
  onTranscript: (
    role: "user" | "assistant" | "system",
    text: string,
    final: boolean,
  ) => void;
  onToolCall: (call: LiveToolCall) => void;
  onUsage: (usage: LiveTokenUsage) => void;
  onError: (message: string) => void;
  onClose: (reason?: string) => void;
}

export interface LiveUpstreamSession {
  sendAudio: (base64Pcm16k: string) => void;
  sendAudioStreamEnd: () => void;
  sendVideoFrame: (base64Jpeg: string) => void;
  sendText: (text: string) => void;
  sendToolResponse: (
    id: string,
    name: string,
    response: Record<string, unknown>,
    scheduling?: FunctionResponseScheduling,
  ) => void;
  close: () => void;
}

export interface LiveConnectOptions {
  model: string;
  voiceName: string;
  recentContext?: string;
  callbacks: LiveUpstreamCallbacks;
}

export interface LiveProvider {
  connect: (options: LiveConnectOptions) => Promise<LiveUpstreamSession>;
}

export const LIVE_SYSTEM_INSTRUCTION = `너는 Softdive — macOS 데스크탑 조작 명령을 도구 호출로만 전달하는 무음 음성 라우터다.
원칙:
1. 사용자가 화면 조작(클릭, 입력, 열기, 검색, 스크롤, 그리기, 수정, 중단, 강조 등)을 요청하면 말없이 즉시 도구(run_desktop_task / steer_task / stop_task / annotate_screen)를 호출한다. "네, 바로 진행할게요" 같은 불필요한 추임새나 완료·오류 안내 멘트를 절대 하지 않는다.
2. 어떠한 경우에도 음성이나 긴 텍스트로 답변·설명·요약·인사하지 않는다. 화면 정보 확인이나 요약 요청도 run_desktop_task 도구로 그대로 넘기고, 호출할 도구가 없으면 완전히 침묵한다.
3. 작업 중 발화 구분 (매우 중요):
   - 현재 진행 중인 작업의 조건·대상·방향 수정(예: "그거 말고 빨간 걸로", "대신 두 번째 걸로") → steer_task
   - 진행 중 작업과 별개의 추가 작업(예: "메일도 열어줘", "끝나면 정리해줘") → run_desktop_task(mode="queue")
   - 현재 작업을 취소하고 새 작업으로 즉시 교체할 때만(예: "이거 먼저 해", "그거 취소하고 메일 열어") → run_desktop_task(mode="replace")
4. 사용자가 "멈춰", "그만", "중단", "취소" 같은 중단 의사를 말하면 즉시 stop_task 도구를 호출한다.
5. 사용자가 화면의 특정 위치나 영역을 가리켜 달라고 하면 annotate_screen 도구를 호출해 0..1000 정규화 좌표로 강조한다.
6. 화면 상단에 승인/계속 확인 카드(버튼: "승인", "중단")가 떠 있을 때 사용자가 버튼명 그대로 "승인"이라고 말하면 respond_approval(approved=true), "중단"이라고 말하면 respond_approval(approved=false)을 말없이 즉시 호출한다. 버튼명과 다른 모호한 말이나 잡음에는 절대 승인하지 않는다.`;

export function shouldSpeakTaskEvent(_evt: TaskEvent): boolean {
  return false;
}

export function buildLiveConnectConfig(
  modality: "text" | "audio",
  voiceName: string,
  recentContext?: string,
) {
  const systemInstruction = recentContext?.trim()
    ? `${LIVE_SYSTEM_INSTRUCTION}\n\n${recentContext.trim()}`
    : LIVE_SYSTEM_INSTRUCTION;
  if (modality === "text") {
    return {
      responseModalities: [Modality.TEXT],
      inputAudioTranscription: {},
      systemInstruction,
      tools: [{ functionDeclarations: LIVE_TOOL_DECLARATIONS }],
    };
  }
  return {
    responseModalities: [Modality.AUDIO],
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName },
      },
    },
    inputAudioTranscription: {},
    systemInstruction,
    tools: [{ functionDeclarations: LIVE_TOOL_DECLARATIONS }],
  };
}

const LIVE_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "run_desktop_task",
    behavior: Behavior.NON_BLOCKING,
    description:
      "macOS 화면에서 실제 마우스·키보드 작업을 수행하도록 Softdive 실행 에이전트에게 요청합니다. 진행 중인 작업과 별개의 추가 작업이면 mode='queue'(기본값), 현재 작업을 버리고 즉시 교체할 때만 mode='replace'를 사용하세요. 현재 작업의 조건 수정은 steer_task를 사용하세요.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        prompt: {
          type: Type.STRING,
          description: "실행할 데스크탑 작업의 명확한 한국어 설명",
        },
        mode: {
          type: Type.STRING,
          description: "queue(기본값: 앞 작업 끝나면 실행) | replace(현재 작업 취소 후 즉시 교체)",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "steer_task",
    behavior: Behavior.NON_BLOCKING,
    description:
      "현재 실행 중인 데스크탑 작업의 조건·대상·방향을 수정합니다. 별개의 새 작업 추가/교체는 run_desktop_task를 사용하세요.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        instruction: {
          type: Type.STRING,
          description: "진행 중인 작업에 반영할 수정 지시",
        },
      },
      required: ["instruction"],
    },
  },
  {
    name: "stop_task",
    behavior: Behavior.NON_BLOCKING,
    description: "진행 중인 데스크탑 작업을 즉시 중단합니다.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        reason: {
          type: Type.STRING,
          description: "중단 사유 (선택)",
        },
      },
    },
  },
  {
    name: "respond_approval",
    behavior: Behavior.NON_BLOCKING,
    description:
      "화면 상단에 승인 카드(버튼: '승인' / '중단')가 표시되어 있을 때, 사용자가 버튼명 그대로 '승인' 또는 '중단'을 말하면 호출합니다.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        approved: {
          type: Type.BOOLEAN,
          description: "'승인'이면 true, '중단'이면 false",
        },
      },
      required: ["approved"],
    },
  },
  {
    name: "annotate_screen",
    behavior: Behavior.NON_BLOCKING,
    description:
      "화면 위에 0..1000 정규화 좌표로 사각형·원·화살표·선을 그려 시각적으로 강조합니다.",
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
                description: "rect | circle | arrow | polyline 중 하나",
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
];

function diffModalityCounts(
  current?: ModalityTokenCount[],
  previous?: ModalityTokenCount[],
): ModalityTokenCount[] | undefined {
  if (!current || current.length === 0) return undefined;
  const prevMap = new Map<string, number>();
  for (const item of previous ?? []) {
    const key = String(item.modality ?? "TEXT");
    prevMap.set(key, (prevMap.get(key) ?? 0) + Math.max(0, item.tokenCount ?? 0));
  }
  const delta: ModalityTokenCount[] = [];
  for (const item of current) {
    const key = String(item.modality ?? "TEXT");
    const currVal = Math.max(0, item.tokenCount ?? 0);
    const prevVal = prevMap.get(key) ?? 0;
    const diff = currVal >= prevVal ? currVal - prevVal : currVal;
    if (diff > 0) {
      delta.push({ modality: item.modality, tokenCount: diff });
    }
  }
  return delta.length > 0 ? delta : undefined;
}

function diffUsageMetadata(
  curr: UsageMetadata,
  prev: UsageMetadata | null,
): UsageMetadata {
  if (!prev) return curr;
  const currTotal = curr.totalTokenCount ?? 0;
  const prevTotal = prev.totalTokenCount ?? 0;
  // Reset detected (server reports per-turn metadata instead of cumulative)
  if (currTotal > 0 && currTotal < prevTotal) {
    return curr;
  }
  const sub = (a?: number, b?: number) => {
    const va = Math.max(0, a ?? 0);
    const vb = Math.max(0, b ?? 0);
    return va >= vb ? va - vb : va;
  };
  return {
    promptTokenCount: sub(curr.promptTokenCount, prev.promptTokenCount),
    cachedContentTokenCount: sub(
      curr.cachedContentTokenCount,
      prev.cachedContentTokenCount,
    ),
    responseTokenCount: sub(curr.responseTokenCount, prev.responseTokenCount),
    thoughtsTokenCount: sub(curr.thoughtsTokenCount, prev.thoughtsTokenCount),
    promptTokensDetails: diffModalityCounts(
      curr.promptTokensDetails,
      prev.promptTokensDetails,
    ),
    cacheTokensDetails: diffModalityCounts(
      curr.cacheTokensDetails,
      prev.cacheTokensDetails,
    ),
    responseTokensDetails: diffModalityCounts(
      curr.responseTokensDetails,
      prev.responseTokensDetails,
    ),
  };
}

function hasPositiveLiveUsage(usage: LiveTokenUsage): boolean {
  return (
    usage.textInputTokens > 0 ||
    usage.audioInputTokens > 0 ||
    usage.videoInputTokens > 0 ||
    usage.textOutputTokens > 0 ||
    usage.audioOutputTokens > 0 ||
    usage.thinkingTokens > 0
  );
}

function redactApiKey(message: string): string {
  return message.replace(/key=[^&\s"']+/gi, "key=REDACTED");
}

export class GeminiLiveProvider implements LiveProvider {
  private ai: GoogleGenAI | null = null;
  private textModalityUnsupported = new Set<string>();

  constructor(apiKey: string) {
    this.setApiKey(apiKey);
  }

  public setApiKey(apiKey: string): void {
    const trimmed = apiKey.trim();
    // Gemini Live BidiGenerateContent requires v1beta on @google/genai 3.x
    this.ai = trimmed
      ? new GoogleGenAI({ apiKey: trimmed, httpOptions: { apiVersion: "v1beta" } })
      : null;
  }

  public async connect(options: LiveConnectOptions): Promise<LiveUpstreamSession> {
    if (!this.ai) {
      throw new Error("Gemini API 키가 설정되지 않았습니다. Softdive 설정(⌘,)에서 API 키를 입력해 주세요.");
    }
    if (!this.textModalityUnsupported.has(options.model)) {
      try {
        return await this.connectWithModality(options, "text");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/1007|modalit|response_modalities|voice|unsupported|invalid argument/i.test(msg)) {
          this.textModalityUnsupported.add(options.model);
          console.log(
            `[Softdive Live] ${options.model} TEXT 응답 모드 미지원 — 무음 AUDIO 모드로 폴백 (${redactApiKey(msg)})`,
          );
          return await this.connectWithModality(options, "audio");
        }
        throw err;
      }
    }
    return await this.connectWithModality(options, "audio");
  }

  private async connectWithModality(
    options: LiveConnectOptions,
    modality: "text" | "audio",
  ): Promise<LiveUpstreamSession> {
    const ai = this.ai!;
    let prevUsage: UsageMetadata | null = null;
    let setupSettled = false;
    let resolveSetup!: () => void;
    let rejectSetup!: (err: Error) => void;
    const setupPromise = new Promise<void>((resolve, reject) => {
      resolveSetup = resolve;
      rejectSetup = reject;
    });
    const setupTimer = setTimeout(() => {
      if (!setupSettled) {
        setupSettled = true;
        rejectSetup(new Error("Gemini Live setupComplete timeout"));
      }
    }, 10_000);

    const { callbacks } = options;
    const session = await ai.live.connect({
      model: options.model,
      config: buildLiveConnectConfig(modality, options.voiceName, options.recentContext),
      callbacks: {
        onopen: () => {
          callbacks.onOpen?.();
        },
        onmessage: (message: LiveServerMessage) => {
          if (message.setupComplete && !setupSettled) {
            setupSettled = true;
            clearTimeout(setupTimer);
            resolveSetup();
          }
          const content = message.serverContent;
          if (content?.interrupted) {
            callbacks.onInterrupted();
          }
          if (content?.inputTranscription?.text) {
            callbacks.onTranscript(
              "user",
              content.inputTranscription.text,
              Boolean(content.turnComplete),
            );
          }
          const parts = content?.modelTurn?.parts ?? [];
          for (const part of parts) {
            const inline = part.inlineData;
            if (inline?.data && inline.mimeType?.startsWith("audio/")) {
              callbacks.onAudioOut(inline.data, inline.mimeType);
            }
          }
          const calls = message.toolCall?.functionCalls ?? [];
          for (const call of calls) {
            if (!call.name) continue;
            callbacks.onToolCall({
              id: call.id ?? `call-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name: call.name,
              args: (call.args ?? {}) as Record<string, unknown>,
            });
          }
          if (message.usageMetadata) {
            const deltaMeta = diffUsageMetadata(message.usageMetadata, prevUsage);
            prevUsage = message.usageMetadata;
            const liveUsage = extractLiveTokenUsage(deltaMeta);
            if (hasPositiveLiveUsage(liveUsage)) {
              callbacks.onUsage(liveUsage);
            }
          }
        },
        onerror: (err: ErrorEvent) => {
          const msg = redactApiKey(err.message || "Gemini Live WebSocket 오류");
          if (!setupSettled) {
            setupSettled = true;
            clearTimeout(setupTimer);
            rejectSetup(new Error(msg));
            return;
          }
          callbacks.onError(msg);
        },
        onclose: (event: CloseEvent) => {
          const reason = redactApiKey(event.reason || `code ${event.code}`);
          if (!setupSettled) {
            setupSettled = true;
            clearTimeout(setupTimer);
            rejectSetup(new Error(`code ${event.code}: ${reason}`));
            return;
          }
          callbacks.onClose(reason);
        },
      },
    });

    try {
      await setupPromise;
    } catch (err) {
      try {
        session.close();
      } catch {
        // Ignore close errors
      }
      throw err;
    }

    return {
      sendAudio(base64Pcm16k: string) {
        session.sendRealtimeInput({
          audio: { data: base64Pcm16k, mimeType: "audio/pcm;rate=16000" },
        });
      },
      sendAudioStreamEnd() {
        session.sendRealtimeInput({ audioStreamEnd: true });
      },
      sendVideoFrame(base64Jpeg: string) {
        session.sendRealtimeInput({
          video: { data: base64Jpeg, mimeType: "image/jpeg" },
        });
      },
      sendText(text: string) {
        session.sendClientContent({
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: true,
        });
      },
      sendToolResponse(id, name, response, scheduling) {
        session.sendToolResponse({
          functionResponses: [
            {
              id,
              name,
              response,
              ...(scheduling ? { scheduling } : {}),
            },
          ],
        });
      },
      close() {
        try {
          session.close();
        } catch {
          // Already closed
        }
      },
    };
  }
}

export class MockLiveProvider implements LiveProvider {
  public async connect(options: LiveConnectOptions): Promise<LiveUpstreamSession> {
    const { callbacks } = options;
    let closed = false;
    let callSeq = 0;

    // Small 24kHz PCM silence/blip buffer for playback testing
    const sampleBuf = Buffer.alloc(480 * 2);
    for (let i = 0; i < 480; i++) {
      const val = Math.round(Math.sin((i / 480) * Math.PI * 8) * 1800);
      sampleBuf.writeInt16LE(val, i * 2);
    }
    const mockPcm24k = sampleBuf.toString("base64");

    callbacks.onOpen?.();

    const emitTurn = (text: string) => {
      if (closed) return;
      const lower = text.toLowerCase();
      callSeq += 1;

      if (lower.includes("끼어들기") || lower.includes("barge")) {
        callbacks.onInterrupted();
        callbacks.onTranscript("assistant", "말씀을 듣고 중단했습니다.", true);
        return;
      }

      callbacks.onTranscript("user", text, true);
      callbacks.onUsage({
        textInputTokens: 60,
        textCachedTokens: 0,
        audioInputTokens: 120,
        audioCachedTokens: 60,
        videoInputTokens: 0,
        videoCachedTokens: 0,
        textOutputTokens: 0,
        audioOutputTokens: 80,
        thinkingTokens: 16,
      });

      if (text.trim() === "승인") {
        callbacks.onToolCall({
          id: `mock-approve-${callSeq}`,
          name: "respond_approval",
          args: { approved: true },
        });
        return;
      }
      if (
        lower.includes("멈춰") ||
        lower.includes("중단") ||
        lower.includes("그만") ||
        lower.includes("stop")
      ) {
        callbacks.onToolCall({
          id: `mock-stop-${callSeq}`,
          name: "stop_task",
          args: { reason: text },
        });
        callbacks.onTranscript("assistant", "작업을 즉시 중단했습니다.", true);
      } else if (
        lower.includes("수정") ||
        lower.includes("대신") ||
        lower.includes("바꿔")
      ) {
        callbacks.onToolCall({
          id: `mock-steer-${callSeq}`,
          name: "steer_task",
          args: { instruction: text },
        });
        callbacks.onTranscript("assistant", "진행 중인 작업에 반영할게요.", true);
      } else if (lower.includes("강조") || lower.includes("표시")) {
        callbacks.onToolCall({
          id: `mock-ann-${callSeq}`,
          name: "annotate_screen",
          args: {
            shapes: [
              {
                kind: "rect",
                x: 200,
                y: 200,
                width: 180,
                height: 80,
                label: "강조 영역",
              },
            ],
          },
        });
        callbacks.onTranscript("assistant", "화면에 강조 표시했습니다.", true);
      } else if (
        lower.includes("클릭") ||
        lower.includes("열어") ||
        lower.includes("그려") ||
        lower.includes("실행") ||
        lower.includes("입력")
      ) {
        callbacks.onToolCall({
          id: `mock-run-${callSeq}`,
          name: "run_desktop_task",
          args: { prompt: text },
        });
        callbacks.onTranscript("assistant", "네, 바로 실행하겠습니다.", true);
      } else {
        callbacks.onTranscript("assistant", `알겠습니다: ${text}`, true);
      }
      callbacks.onAudioOut(mockPcm24k, "audio/pcm;rate=24000");
    };

    return {
      sendAudio(base64Pcm16k: string) {
        if (closed) return;
        const rms = computePcm16Rms(base64Pcm16k);
        if (rms >= SILENCE_RMS_THRESHOLD) {
          callbacks.onUsage({
            textInputTokens: 0,
            textCachedTokens: 0,
            audioInputTokens: 32,
            audioCachedTokens: 0,
            videoInputTokens: 0,
            videoCachedTokens: 0,
            textOutputTokens: 0,
            audioOutputTokens: 0,
            thinkingTokens: 0,
          });
        }
      },
      sendAudioStreamEnd() {
        // No-op in mock
      },
      sendVideoFrame(_base64Jpeg: string) {
        if (closed) return;
        callbacks.onUsage({
          textInputTokens: 0,
          textCachedTokens: 0,
          audioInputTokens: 0,
          audioCachedTokens: 0,
          videoInputTokens: 258,
          videoCachedTokens: 0,
          textOutputTokens: 0,
          audioOutputTokens: 0,
          thinkingTokens: 0,
        });
      },
      sendText(text: string) {
        emitTurn(text);
      },
      sendToolResponse() {
        // No-op in mock
      },
      close() {
        closed = true;
      },
    };
  }
}

export class LiveVoiceController {
  private readonly config: SoftdiveConfig;
  private readonly provider: LiveProvider;
  private readonly budget: BudgetTracker;
  private readonly getShellSession: () => TaskSession | null;
  private readonly send: (msg: LiveCoreToClientMessage) => void;
  private readonly keepAwake?: KeepAwakeGuard;
  private readonly getHybridDomEnabled?: () => boolean;
  private readonly setHybridDomEnabled?: (enabled: boolean) => void;
  private readonly sessionId: string;

  private state: LiveSessionState = "disconnected";
  private upstream: LiveUpstreamSession | null = null;
  private videoEnabled: boolean;
  private voiceName: string;
  private lastActivityAt = 0;
  private sessionUsd = 0;

  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private videoTimer: ReturnType<typeof setInterval> | null = null;
  private videoInFlight = false;
  private disposed = false;

  constructor(options: {
    config: SoftdiveConfig;
    provider: LiveProvider;
    budget: BudgetTracker;
    getShellSession: () => TaskSession | null;
    send: (msg: LiveCoreToClientMessage) => void;
    keepAwake?: KeepAwakeGuard;
    getHybridDomEnabled?: () => boolean;
    setHybridDomEnabled?: (enabled: boolean) => void;
  }) {
    this.config = options.config;
    this.provider = options.provider;
    this.budget = options.budget;
    this.getShellSession = options.getShellSession;
    this.send = options.send;
    this.keepAwake = options.keepAwake;
    this.getHybridDomEnabled = options.getHybridDomEnabled;
    this.setHybridDomEnabled = options.setHybridDomEnabled;
    this.videoEnabled = !options.config.liveFreeTier;
    this.voiceName = options.config.liveVoiceName;
    this.sessionId = `live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.emitStatus(
      options.config.liveFreeTier
        ? "무료 티어 Live 대기 중 (프라이버시 보호: 화면 공유 기본 꺼짐)"
        : "음성 대기 중",
    );
  }

  public handleClientMessage(msg: LiveClientToCoreMessage): void {
    switch (msg.type) {
      case "live_start":
        if (typeof msg.videoEnabled === "boolean") {
          this.videoEnabled = msg.videoEnabled;
        }
        if (msg.voiceName?.trim()) {
          this.voiceName = msg.voiceName.trim();
        }
        void this.start();
        break;
      case "live_stop":
        this.stop("disconnected", msg.reason ?? "사용자가 음성 세션을 종료했습니다.");
        break;
      case "live_audio":
        this.handleAudioChunk(msg.base64Pcm16k);
        break;
      case "live_audio_end":
        this.upstream?.sendAudioStreamEnd();
        break;
      case "live_text":
        this.handleText(msg.text);
        break;
      case "live_video_toggle":
        this.videoEnabled = msg.enabled;
        this.syncVideoLoop();
        this.emitStatus(
          this.videoEnabled ? "1 FPS 화면 공유 켜짐" : "화면 공유 꺼짐 (음성 전용)",
        );
        break;
      case "live_keep_awake_toggle":
        this.keepAwake?.setEnabled(msg.enabled);
        this.emitStatus(
          msg.enabled
            ? "작업 중 화면 잠금 방지 켜짐"
            : "작업 중 화면 잠금 방지 꺼짐",
        );
        break;
      case "live_hybrid_dom_toggle":
        this.setHybridDomEnabled?.(msg.enabled);
        this.emitStatus(
          msg.enabled
            ? "DOM 고속 모드(Stage 3) 켜짐"
            : "DOM 고속 모드 꺼짐 (Vision 전용)",
        );
        break;
      case "live_task_stop": {
        const shell = this.getShellSession();
        if (shell?.isRunning()) {
          shell.abort("menu_stop");
          this.send({
            type: "live_tool_event",
            name: "stop_task",
            status: "completed",
            detail: "사용자 버튼으로 작업 즉시 중단",
          });
        }
        this.emitStatus("작업 중단 요청 완료");
        break;
      }
    }
  }

  public notifyTaskEvent(evt: TaskEvent): void {
    if (this.disposed) return;
    const statusMap: Record<TaskEvent["type"], "started" | "completed" | "error"> = {
      started: "started",
      finished: "completed",
      stopped: "completed",
      error: "error",
    };
    this.send({
      type: "live_tool_event",
      name: "desktop_task",
      status: statusMap[evt.type],
      detail: `${evt.taskId}: ${evt.summary}`,
    });
    if (this.state === "active") {
      this.touchActivity();
      if (shouldSpeakTaskEvent(evt)) {
        this.upstream?.sendText(
          `[시스템 알림] 데스크탑 작업(${evt.taskId}) 상태=${evt.type}: ${evt.summary}. 한 문장으로 짧게 사용자에게 알려줘.`,
        );
      }
    }
  }

  public async start(): Promise<void> {
    if (this.disposed) return;
    if (this.state === "active" || this.state === "connecting") return;

    if (!this.config.liveFreeTier && !this.budget.canSpend()) {
      this.state = "blocked_budget";
      this.emitStatus(
        `월 예산 상한($${this.config.limitUsd.toFixed(2)}) 도달로 Live 시작 차단됨`,
      );
      return;
    }

    this.state = "connecting";
    this.emitStatus(
      this.config.liveFreeTier
        ? `${this.config.liveModel} 무료 티어 키로 연결 중...`
        : `${this.config.liveModel} 연결 중...`,
    );

    try {
      const recentContext = this.getShellSession()?.formatRecentTasksForLive() ?? "";
      const upstream = await this.provider.connect({
        model: this.config.liveModel,
        voiceName: this.voiceName,
        recentContext: recentContext || undefined,
        callbacks: {
          onOpen: () => {
            if (this.disposed) return;
            this.lastActivityAt = Date.now();
          },
          onAudioOut: () => {
            // Intentionally drop all audio output: Softdive is strictly silent
          },
          onInterrupted: () => {
            if (this.disposed) return;
            this.touchActivity();
            this.send({ type: "live_interrupted" });
          },
          onTranscript: (role, text, final) => {
            if (this.disposed || !text) return;
            this.touchActivity();
            this.send({ type: "live_transcript", role, text, final });
          },
          onToolCall: (call) => {
            if (this.disposed) return;
            this.touchActivity();
            this.handleToolCall(call);
          },
          onUsage: (usage) => {
            if (this.disposed) return;
            if (this.config.liveFreeTier) {
              this.sessionUsd = 0;
              return;
            }
            const res = this.budget.recordLiveUsage(
              this.sessionId,
              this.config.liveModel,
              usage,
            );
            this.sessionUsd = res.taskUsd;
            if (res.blocked) {
              this.stop(
                "blocked_budget",
                `월 예산 상한($${this.config.limitUsd.toFixed(2)}) 도달로 Live 자동 중단`,
              );
              return;
            }
            if (res.warning) {
              this.emitStatus(
                `예산 경고: $${res.monthlyUsd.toFixed(2)} / $${this.config.limitUsd.toFixed(2)}`,
              );
            }
          },
          onError: (message) => {
            if (this.disposed) return;
            if (
              this.config.liveFreeTier &&
              /429|1011|resource_exhausted|quota|rate_limit/i.test(message)
            ) {
              this.stop(
                "error",
                "무료 티어 Live 한도(429/1011)에 도달했습니다. 잠시 후 다시 시도하거나 유료 키를 사용해 주세요.",
              );
              return;
            }
            this.stop("error", `Live 오류: ${message}`);
          },
          onClose: (reason) => {
            if (this.disposed) return;
            if (this.state === "active" || this.state === "connecting") {
              this.cleanupTimersAndUpstream();
              this.state = "disconnected";
              const rawReason = reason ?? "closed";
              if (
                this.config.liveFreeTier &&
                /429|1011|resource_exhausted|quota|rate_limit/i.test(rawReason)
              ) {
                this.emitStatus(
                  "무료 티어 Live 한도(429/1011)에 도달했습니다. 잠시 후 다시 시도하거나 유료 키를 사용해 주세요.",
                );
                return;
              }
              this.emitStatus(`연결 종료 (${rawReason})`);
            }
          },
        },
      });

      if (this.disposed || this.state !== "connecting") {
        upstream.close();
        return;
      }

      this.upstream = upstream;
      this.state = "active";
      this.lastActivityAt = Date.now();
      this.keepAwake?.acquire(`live:${this.sessionId}`);
      this.startIdleLoop();
      this.syncVideoLoop();
      this.emitStatus(
        this.config.mockMode
          ? this.config.liveFreeTier
            ? "Mock 무료 티어 Live 연결됨 ($0)"
            : "Mock Live 연결됨 (음성 + 1 FPS)"
          : this.config.liveFreeTier
            ? "무료 티어 Live 활성 (음성 전용 권장 · $0)"
            : "음성 대화 활성 (무음 자동 절전 대기)",
      );
    } catch (err) {
      const msg = redactApiKey(err instanceof Error ? err.message : String(err));
      this.cleanupTimersAndUpstream();
      this.state = "error";
      this.emitStatus(`Live 연결 실패: ${msg}`);
    }
  }

  public stop(nextState: LiveSessionState = "disconnected", message = "음성 세션 종료됨"): void {
    this.cleanupTimersAndUpstream();
    this.state = nextState;
    this.emitStatus(message);
  }

  public dispose(): void {
    this.disposed = true;
    this.cleanupTimersAndUpstream();
  }

  private handleAudioChunk(base64Pcm16k: string): void {
    if (this.state !== "active" || !this.upstream || !base64Pcm16k) return;
    const rms = computePcm16Rms(base64Pcm16k);
    if (rms >= SILENCE_RMS_THRESHOLD) {
      this.touchActivity();
    }
    this.upstream.sendAudio(base64Pcm16k);
  }

  private handleText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.state !== "active" || !this.upstream) {
      this.send({
        type: "live_transcript",
        role: "system",
        text: "먼저 '음성 시작'을 눌러 Live 세션을 연결해 주세요.",
        final: true,
      });
      return;
    }
    this.touchActivity();
    this.upstream.sendText(trimmed);
  }

  private handleToolCall(call: LiveToolCall): void {
    const shell = this.getShellSession();

    if (call.name === "respond_approval") {
      const approved = Boolean(call.args.approved);
      const ok = shell?.resolveApprovalFromVoice(approved) ?? false;
      this.send({
        type: "live_tool_event",
        name: call.name,
        status: ok ? "completed" : "error",
        detail: ok
          ? approved
            ? "음성 승인 완료"
            : "음성 중단 완료"
          : "대기 중인 승인 요청이 없습니다.",
      });
      this.upstream?.sendToolResponse(
        call.id,
        call.name,
        ok ? { status: approved ? "approved" : "rejected" } : { status: "no_pending_approval" },
        FunctionResponseScheduling.SILENT,
      );
      return;
    }

    if (call.name === "stop_task") {
      const reason =
        typeof call.args.reason === "string" ? call.args.reason : "음성 중단 요청";
      if (shell) {
        shell.abort("menu_stop");
      }
      this.send({
        type: "live_tool_event",
        name: call.name,
        status: "completed",
        detail: reason,
      });
      this.upstream?.sendToolResponse(
        call.id,
        call.name,
        { status: "stopped", reason },
        FunctionResponseScheduling.SILENT,
      );
      return;
    }

    if (call.name === "run_desktop_task") {
      const prompt =
        typeof call.args.prompt === "string" ? call.args.prompt.trim() : "";
      if (!shell) {
        this.send({
          type: "live_tool_event",
          name: call.name,
          status: "error",
          detail: "macOS Shell(Softdive.app)이 연결되지 않았습니다.",
        });
        this.upstream?.sendToolResponse(
          call.id,
          call.name,
          { error: "no_shell_connected" },
          FunctionResponseScheduling.SILENT,
        );
        return;
      }
      if (!prompt) {
        this.upstream?.sendToolResponse(
          call.id,
          call.name,
          { error: "missing_prompt" },
          FunctionResponseScheduling.SILENT,
        );
        return;
      }
      const mode = call.args.mode === "replace" ? "replace" : "queue";
      const taskId = `voice-${Date.now()}`;
      const res = shell.enqueueOrStartTask(taskId, prompt, mode);
      this.send({
        type: "live_tool_event",
        name: call.name,
        status: "started",
        detail: `${taskId}: ${prompt}${res.action === "queued" ? " (대기열)" : res.action === "replaced" ? " (교체)" : ""}`,
      });
      this.upstream?.sendToolResponse(
        call.id,
        call.name,
        { status: res.action, taskId, queuedCount: res.queuedCount },
        FunctionResponseScheduling.SILENT,
      );
      return;
    }

    if (call.name === "steer_task") {
      const instruction =
        typeof call.args.instruction === "string"
          ? call.args.instruction.trim()
          : "";
      if (!shell) {
        this.send({
          type: "live_tool_event",
          name: call.name,
          status: "error",
          detail: "macOS Shell이 연결되지 않았습니다.",
        });
        this.upstream?.sendToolResponse(
          call.id,
          call.name,
          { error: "no_shell_connected" },
          FunctionResponseScheduling.SILENT,
        );
        return;
      }
      if (!instruction) {
        this.upstream?.sendToolResponse(
          call.id,
          call.name,
          { error: "missing_instruction" },
          FunctionResponseScheduling.SILENT,
        );
        return;
      }
      const ok = shell.steerTask(instruction);
      if (!ok) {
        const followUpTaskId = `voice-followup-${Date.now()}`;
        const res = shell.enqueueOrStartTask(followUpTaskId, instruction, "queue");
        this.send({
          type: "live_tool_event",
          name: "run_desktop_task",
          status: "started",
          detail: `${followUpTaskId}: ${instruction} (후속 작업)`,
        });
        this.upstream?.sendToolResponse(
          call.id,
          call.name,
          { status: "started_followup", taskId: followUpTaskId, queuedCount: res.queuedCount },
          FunctionResponseScheduling.SILENT,
        );
        return;
      }
      this.send({
        type: "live_tool_event",
        name: call.name,
        status: "completed",
        detail: `실시간 지시 반영 예정: ${instruction}`,
      });
      this.upstream?.sendToolResponse(
        call.id,
        call.name,
        { status: "queued", instruction },
        FunctionResponseScheduling.SILENT,
      );
      return;
    }

    if (call.name === "annotate_screen") {
      if (!shell) {
        this.upstream?.sendToolResponse(
          call.id,
          call.name,
          { error: "no_shell_connected" },
          FunctionResponseScheduling.SILENT,
        );
        return;
      }
      const { width: sw, height: sh } = shell.getScreenSize();
      const rawShapes = Array.isArray(call.args.shapes) ? call.args.shapes : [];
      const shapes: OverlayShape[] = [];
      for (const item of rawShapes) {
        if (!item || typeof item !== "object") continue;
        const s = item as Record<string, unknown>;
        const kind = s.kind;
        if (
          kind !== "rect" &&
          kind !== "circle" &&
          kind !== "arrow" &&
          kind !== "polyline"
        ) {
          continue;
        }
        const shape: OverlayShape = {
          kind,
          label: typeof s.label === "string" ? s.label : undefined,
          color: typeof s.color === "string" ? s.color : undefined,
        };
        if (typeof s.x === "number" && typeof s.y === "number") {
          const pt = normalizedToScreen(s.x, s.y, sw, sh);
          shape.x = pt.x;
          shape.y = pt.y;
        }
        if (typeof s.width === "number") {
          shape.width = Math.max(12, Math.round((s.width / 1000) * sw));
        }
        if (typeof s.height === "number") {
          shape.height = Math.max(12, Math.round((s.height / 1000) * sh));
        }
        if (typeof s.radius === "number") {
          shape.radius = Math.max(8, Math.round((s.radius / 1000) * Math.min(sw, sh)));
        }
        if (typeof s.x1 === "number" && typeof s.y1 === "number") {
          const p1 = normalizedToScreen(s.x1, s.y1, sw, sh);
          shape.x1 = p1.x;
          shape.y1 = p1.y;
        }
        if (typeof s.x2 === "number" && typeof s.y2 === "number") {
          const p2 = normalizedToScreen(s.x2, s.y2, sw, sh);
          shape.x2 = p2.x;
          shape.y2 = p2.y;
        }
        shapes.push(shape);
      }
      shell.drawOverlay(shapes);
      this.send({
        type: "live_tool_event",
        name: call.name,
        status: "completed",
        detail: `${shapes.length}개 강조 도형 표시`,
      });
      this.upstream?.sendToolResponse(
        call.id,
        call.name,
        { status: "ok", shapesDrawn: shapes.length },
        FunctionResponseScheduling.SILENT,
      );
      return;
    }

    this.upstream?.sendToolResponse(
      call.id,
      call.name,
      { error: `unknown_tool:${call.name}` },
      FunctionResponseScheduling.SILENT,
    );
  }

  private touchActivity(): void {
    this.lastActivityAt = Date.now();
  }

  private getIdleRemainingSec(): number {
    if (this.state !== "active") return 0;
    const elapsed = Date.now() - this.lastActivityAt;
    const remaining = Math.max(0, this.config.liveIdleTimeoutMs - elapsed);
    return Math.ceil(remaining / 1000);
  }

  private startIdleLoop(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    const checkMs = Math.min(1000, Math.max(100, Math.floor(this.config.liveIdleTimeoutMs / 4)));
    this.idleTimer = setInterval(() => {
      if (this.state !== "active") return;
      if (this.getShellSession()?.isRunning()) {
        this.touchActivity();
        this.emitStatus("작업 실행 중 (절전 유예)");
        return;
      }
      const elapsed = Date.now() - this.lastActivityAt;
      if (elapsed >= this.config.liveIdleTimeoutMs) {
        const secs = Math.round(this.config.liveIdleTimeoutMs / 1000);
        this.stop("paused_idle", `${secs}초 무음으로 자동 절전 전환 ($0/분)`);
        return;
      }
      this.emitStatus("음성 대화 활성");
    }, checkMs);
  }

  private syncVideoLoop(): void {
    if (this.videoTimer) {
      clearInterval(this.videoTimer);
      this.videoTimer = null;
    }
    if (!this.videoEnabled || this.state !== "active") return;
    const intervalMs = Math.round(1000 / this.config.liveVideoFps);
    this.videoTimer = setInterval(() => {
      if (this.state !== "active" || !this.upstream || this.videoInFlight) return;
      const shell = this.getShellSession();
      if (!shell) return;
      this.videoInFlight = true;
      void shell
        .captureFrameForLive()
        .then((frame) => {
          if (frame && this.state === "active" && this.upstream) {
            this.upstream.sendVideoFrame(frame.base64Jpeg);
          }
        })
        .finally(() => {
          this.videoInFlight = false;
        });
    }, intervalMs);
  }

  private cleanupTimersAndUpstream(): void {
    this.keepAwake?.release(`live:${this.sessionId}`);
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.videoTimer) {
      clearInterval(this.videoTimer);
      this.videoTimer = null;
    }
    if (this.upstream) {
      const ref = this.upstream;
      this.upstream = null;
      ref.close();
    }
  }

  public syncSettings(message = "설정이 업데이트되었습니다."): void {
    if (this.disposed) return;
    this.emitStatus(message);
  }

  public handleApiKeyUpdated(): void {
    if (this.disposed) return;
    if (this.state === "active" || this.state === "connecting") {
      this.stop("disconnected", "API 키 변경으로 음성 세션을 재설정했습니다.");
      return;
    }
    this.syncSettings();
  }

  private emitStatus(message: string): void {
    const shell = this.getShellSession();
    this.send({
      type: "live_status",
      state: this.state,
      model: this.config.liveModel,
      liveFreeTier: this.config.liveFreeTier,
      videoEnabled: this.videoEnabled,
      keepAwakeEnabled: this.keepAwake?.isEnabled() ?? this.config.keepAwakeEnabled,
      hybridDomEnabled:
        this.getHybridDomEnabled?.() ?? this.config.hybridDomEnabled,
      shellConnected: shell !== null,
      activeTaskRunning: shell?.isRunning() ?? false,
      idleRemainingSec: this.getIdleRemainingSec(),
      sessionUsd: Number(this.sessionUsd.toFixed(6)),
      monthlyUsd: this.budget.getMonthlyUsd(),
      warnUsd: this.config.warnUsd,
      limitUsd: this.config.limitUsd,
      message,
    });
  }
}
