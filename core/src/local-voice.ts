import { computePcm16Rms, type LiveConnectOptions, type LiveProvider, type LiveToolCall, type LiveUpstreamSession } from "./live.ts";

export type VoiceProviderId = "gemini_live" | "local_stt";
export type LocalVoiceMode = "managed" | "external";

export interface LocalVoiceConfig {
  mode: LocalVoiceMode;
  managedModelId: string;
  customModelPath: string;
  sttUrl: string;
  sttModel: string;
  language: string;
  classifierUrl: string;
  classifierModel: string;
}

export interface VoiceSettings {
  provider: VoiceProviderId;
  localEnabled: boolean;
  local: LocalVoiceConfig;
}

export interface LocalVoiceTestResult {
  ok: boolean;
  sttOk: boolean;
  sttMessage: string;
  classifierOk?: boolean;
  classifierMessage?: string;
}

export type LocalRouteDecision =
  | { kind: "ignore" }
  | { kind: "tool"; call: LiveToolCall };

export interface LocalVoiceContext {
  hasPendingApproval: boolean;
  hasActiveTask: boolean;
  activeTaskPrompt: string | null;
  recentContext: string;
}

export const DEFAULT_LOCAL_STT_URL = "http://127.0.0.1:12017/v1/audio/transcriptions";

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  provider: "gemini_live",
  localEnabled: false,
  local: {
    mode: "managed",
    managedModelId: "",
    customModelPath: "",
    sttUrl: DEFAULT_LOCAL_STT_URL,
    sttModel: "",
    language: "ko",
    classifierUrl: "",
    classifierModel: "",
  },
};

const STOP_EXACT_WORDS = new Set(["멈춰", "그만", "중단", "취소", "스톱", "stop"]);
const REPLACE_PATTERN =
  /(이거\s*먼저|그거\s*취소하고|취소하고\s+.+|그만두고\s+.+|지금\s*하던\s*거\s*말고\s+.+)/;
const STEER_PATTERN =
  /(그거\s*말고|대신|바꿔|말고|거기서|로\s*해|로\s*변경|아니라)/;

const CLASSIFIER_SYSTEM_PROMPT = `너는 macOS 데스크탑 에이전트 Softdive의 PTT 음성 텍스트 라우터다.
사용자 발화를 읽고 반드시 JSON 한 줄만 출력하라. 설명·마크다운 없이 아래 중 하나만 반환한다.
- 명령이 아니거나 잡음/무의미: {"action":"ignore"}
- 현재 작업 중단: {"action":"stop"}
- 진행 중인 작업의 조건·대상·방향 수정(running=true일 때만): {"action":"steer","instruction":"핵심 수정 지시"}
- 새 작업 실행(별개 추가 작업은 queue, 현재 작업 취소 후 즉시 교체는 replace): {"action":"run","mode":"queue","prompt":"깔끔하게 정리한 한국어 명령"}`;

export function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function formatEndpointHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.host || rawUrl.trim();
  } catch {
    return rawUrl.trim();
  }
}

export function encodePcm16ToWav(
  pcmChunks: Buffer[],
  sampleRate = 16000,
): Uint8Array {
  const pcmData = pcmChunks.length === 1 ? pcmChunks[0]! : Buffer.concat(pcmChunks);
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = pcmData.byteLength;

  const wav = Buffer.alloc(44 + dataSize);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16); // PCM chunk size
  wav.writeUInt16LE(1, 20); // PCM format
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(byteRate, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataSize, 40);
  if (dataSize > 0) {
    pcmData.copy(wav, 44);
  }
  return new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength);
}

export async function probeLocalEndpointReachable(
  urlStr: string,
  timeoutMs = 800,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!isValidHttpUrl(urlStr)) return false;
  let originUrl: string;
  try {
    const parsed = new URL(urlStr.trim());
    originUrl = parsed.origin + "/";
  } catch {
    return false;
  }
  try {
    const res = await fetchImpl(originUrl, {
      method: "HEAD",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 405) return true;
  } catch {
    // Retry with GET in case server rejects HEAD
  }
  try {
    await fetchImpl(originUrl, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return true;
  } catch {
    return false;
  }
}

export async function transcribeLocalAudio(options: {
  wavBytes: Uint8Array;
  config: LocalVoiceConfig;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const { config, wavBytes } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const url = config.sttUrl.trim();
  if (!isValidHttpUrl(url)) {
    throw new Error("유효한 STT 서버 URL(http/https)을 설정해 주세요.");
  }

  const form = new FormData();
  const safeBytes = new Uint8Array(wavBytes.byteLength);
  safeBytes.set(wavBytes);
  form.append("file", new Blob([safeBytes], { type: "audio/wav" }), "audio.wav");
  form.append("response_format", "json");
  const lang = config.language.trim();
  if (lang && lang.toLowerCase() !== "auto") {
    form.append("language", lang);
  }
  const model = config.sttModel.trim();
  if (model) {
    form.append("model", model);
  }

  const host = formatEndpointHost(url);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`로컬 STT(${host}) 연결 실패: ${detail}`);
  }

  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).trim().slice(0, 140);
    throw new Error(
      `로컬 STT(${host}) 응답 오류 (${res.status})${errText ? `: ${errText}` : ""}`,
    );
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const data = (await res.json()) as { text?: unknown };
    return typeof data.text === "string" ? data.text.trim() : "";
  }
  const rawText = (await res.text()).trim();
  if (!rawText) return "";
  try {
    const parsed = JSON.parse(rawText) as { text?: unknown };
    if (typeof parsed.text === "string") return parsed.text.trim();
  } catch {
    // Plain-text transcription response
  }
  return rawText;
}

export async function testLocalVoiceConnection(
  local: LocalVoiceConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<LocalVoiceTestResult> {
  const sttUrl = local.sttUrl.trim();
  if (!isValidHttpUrl(sttUrl)) {
    return {
      ok: false,
      sttOk: false,
      sttMessage: "유효한 STT 서버 URL을 입력해 주세요.",
    };
  }

  let sttOk = false;
  let sttMessage = "";
  const host = formatEndpointHost(sttUrl);
  try {
    // 200ms silent 16kHz mono PCM16 WAV probe
    const silentPcm = Buffer.alloc(6400);
    const wavBytes = encodePcm16ToWav([silentPcm], 16000);
    await transcribeLocalAudio({
      wavBytes,
      config: local,
      timeoutMs: 5_000,
      fetchImpl,
    });
    sttOk = true;
    sttMessage = `STT 연결됨 (${host})`;
  } catch (err) {
    sttOk = false;
    sttMessage = err instanceof Error ? err.message : `STT 연결 실패 (${host})`;
  }

  const classifierUrl = local.classifierUrl.trim();
  if (!classifierUrl) {
    return { ok: sttOk, sttOk, sttMessage };
  }
  if (!isValidHttpUrl(classifierUrl)) {
    return {
      ok: false,
      sttOk,
      sttMessage,
      classifierOk: false,
      classifierMessage: "유효한 분류 모델 URL을 입력해 주세요.",
    };
  }

  const clsHost = formatEndpointHost(classifierUrl);
  const clsReachable = await probeLocalEndpointReachable(
    classifierUrl,
    2_500,
    fetchImpl,
  );
  return {
    ok: sttOk && clsReachable,
    sttOk,
    sttMessage,
    classifierOk: clsReachable,
    classifierMessage: clsReachable
      ? `분류 서버 응답됨 (${clsHost})`
      : `분류 서버 미실행 (${clsHost})`,
  };
}

function makeToolCall(name: string, args: Record<string, unknown>): LiveToolCall {
  return {
    id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    args,
  };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const unfenced = withoutThink
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const candidates = [unfenced];
  const braceStart = unfenced.indexOf("{");
  const braceEnd = unfenced.lastIndexOf("}");
  if (braceStart >= 0 && braceEnd > braceStart) {
    candidates.push(unfenced.slice(braceStart, braceEnd + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function classifyWithLocalLlm(options: {
  cleanTranscript: string;
  hasActiveTask: boolean;
  activeTaskPrompt: string | null;
  recentContext: string;
  classifierUrl: string;
  classifierModel: string;
  fetchImpl: typeof fetch;
}): Promise<LocalRouteDecision | null> {
  const url = options.classifierUrl.trim();
  if (!isValidHttpUrl(url)) return null;

  const userPayload = [
    `running: ${options.hasActiveTask}`,
    options.activeTaskPrompt ? `activePrompt: ${options.activeTaskPrompt}` : "",
    options.recentContext ? `recentContext:\n${options.recentContext}` : "",
    `transcript: ${options.cleanTranscript}`,
  ]
    .filter(Boolean)
    .join("\n");

  const body = {
    model: options.classifierModel.trim() || "default",
    temperature: 0,
    max_tokens: 140,
    messages: [
      { role: "system", content: CLASSIFIER_SYSTEM_PROMPT },
      { role: "user", content: userPayload },
    ],
  };

  let res: Response;
  try {
    res = await options.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;

  let content = "";
  try {
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const rawContent = data.choices?.[0]?.message?.content;
    content = typeof rawContent === "string" ? rawContent : "";
  } catch {
    return null;
  }

  const parsed = extractJsonObject(content);
  if (!parsed) return null;

  const action = typeof parsed.action === "string" ? parsed.action.trim().toLowerCase() : "";
  if (action === "ignore") {
    return { kind: "ignore" };
  }
  if (action === "stop") {
    return { kind: "tool", call: makeToolCall("stop_task", { reason: options.cleanTranscript }) };
  }
  if (action === "steer") {
    const instruction =
      typeof parsed.instruction === "string" && parsed.instruction.trim()
        ? parsed.instruction.trim()
        : options.cleanTranscript;
    if (options.hasActiveTask) {
      return { kind: "tool", call: makeToolCall("steer_task", { instruction }) };
    }
    return {
      kind: "tool",
      call: makeToolCall("run_desktop_task", { prompt: instruction, mode: "queue" }),
    };
  }
  if (action === "run") {
    const prompt =
      typeof parsed.prompt === "string" && parsed.prompt.trim()
        ? parsed.prompt.trim()
        : options.cleanTranscript;
    const mode = parsed.mode === "replace" ? "replace" : "queue";
    return { kind: "tool", call: makeToolCall("run_desktop_task", { prompt, mode }) };
  }
  return null;
}

export async function routeLocalTranscript(options: {
  transcript: string;
  hasPendingApproval: boolean;
  hasActiveTask: boolean;
  activeTaskPrompt: string | null;
  recentContext: string;
  classifierUrl: string;
  classifierModel: string;
  fetchImpl?: typeof fetch;
}): Promise<LocalRouteDecision> {
  const clean = options.transcript.trim().replace(/[.!?,~\s]+$/g, "").trim();
  if (!clean) return { kind: "ignore" };

  // Tier 1: Deterministic 0ms safety rules (exact matches only)
  if (options.hasPendingApproval) {
    if (clean === "승인") {
      return { kind: "tool", call: makeToolCall("respond_approval", { approved: true }) };
    }
    if (clean === "중단") {
      return { kind: "tool", call: makeToolCall("respond_approval", { approved: false }) };
    }
  }

  if (options.hasActiveTask && STOP_EXACT_WORDS.has(clean.toLowerCase())) {
    return { kind: "tool", call: makeToolCall("stop_task", { reason: clean }) };
  }

  // Tier 2: Optional local OpenAI-compatible classifier LLM
  if (options.classifierUrl.trim()) {
    const llmDecision = await classifyWithLocalLlm({
      cleanTranscript: clean,
      hasActiveTask: options.hasActiveTask,
      activeTaskPrompt: options.activeTaskPrompt,
      recentContext: options.recentContext,
      classifierUrl: options.classifierUrl,
      classifierModel: options.classifierModel,
      fetchImpl: options.fetchImpl ?? fetch,
    });
    if (llmDecision) return llmDecision;
  }

  // Tier 3: Built-in PTT rule fallback (e.g. TinyASR standalone)
  if (!options.hasActiveTask) {
    return {
      kind: "tool",
      call: makeToolCall("run_desktop_task", { prompt: clean, mode: "queue" }),
    };
  }
  if (REPLACE_PATTERN.test(clean)) {
    return {
      kind: "tool",
      call: makeToolCall("run_desktop_task", { prompt: clean, mode: "replace" }),
    };
  }
  if (STEER_PATTERN.test(clean)) {
    return {
      kind: "tool",
      call: makeToolCall("steer_task", { instruction: clean }),
    };
  }
  return {
    kind: "tool",
    call: makeToolCall("run_desktop_task", { prompt: clean, mode: "queue" }),
  };
}

export class LocalPttVoiceProvider implements LiveProvider {
  private readonly getLocalConfig: () => LocalVoiceConfig;
  private readonly resolveManagedSttUrl?: (cfg: LocalVoiceConfig) => Promise<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    getLocalConfig: () => LocalVoiceConfig;
    resolveManagedSttUrl?: (cfg: LocalVoiceConfig) => Promise<string>;
    fetchImpl?: typeof fetch;
  }) {
    this.getLocalConfig = options.getLocalConfig;
    this.resolveManagedSttUrl = options.resolveManagedSttUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async connect(options: LiveConnectOptions): Promise<LiveUpstreamSession> {
    let closed = false;
    let audioChunks: Buffer[] = [];
    const { callbacks } = options;
    const getLocalConfig = this.getLocalConfig;
    const resolveManagedSttUrl = this.resolveManagedSttUrl;
    const fetchImpl = this.fetchImpl;

    callbacks.onOpen?.();

    const routeAndEmit = async (text: string): Promise<void> => {
      if (closed) return;
      const trimmed = text.trim();
      if (!trimmed) return;
      callbacks.onTranscript("user", trimmed, true);

      const ctx: LocalVoiceContext = options.getVoiceContext?.() ?? {
        hasPendingApproval: false,
        hasActiveTask: false,
        activeTaskPrompt: null,
        recentContext: options.recentContext ?? "",
      };
      const cfg = getLocalConfig();
      const decision = await routeLocalTranscript({
        transcript: trimmed,
        hasPendingApproval: ctx.hasPendingApproval,
        hasActiveTask: ctx.hasActiveTask,
        activeTaskPrompt: ctx.activeTaskPrompt,
        recentContext: ctx.recentContext,
        classifierUrl: cfg.classifierUrl,
        classifierModel: cfg.classifierModel,
        fetchImpl,
      });
      if (closed || decision.kind === "ignore") return;
      callbacks.onToolCall(decision.call);
    };

    return {
      sendAudio(base64Pcm16k: string) {
        if (closed || !base64Pcm16k) return;
        audioChunks.push(Buffer.from(base64Pcm16k, "base64"));
      },
      sendAudioStreamEnd() {
        if (closed) return;
        const chunks = audioChunks;
        audioChunks = [];
        if (chunks.length === 0) return;
        const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
        // Require at least 100ms of 16kHz Int16 mono PCM (3200 bytes)
        if (combined.byteLength < 3200) return;
        const rms = computePcm16Rms(combined.toString("base64"));
        // 0.0005 normalized RMS ~= 16.4 on Int16 scale
        if (rms / 32768 < 0.0005) return;

        const wavBytes = encodePcm16ToWav([combined], 16000);
        const cfg = getLocalConfig();
        const runTranscribe = async () => {
          if (cfg.mode === "managed" && resolveManagedSttUrl) {
            const liveUrl = await resolveManagedSttUrl(cfg);
            return transcribeLocalAudio({
              wavBytes,
              config: { ...cfg, sttUrl: liveUrl, sttModel: "" },
              fetchImpl,
            });
          }
          return transcribeLocalAudio({
            wavBytes,
            config: cfg,
            fetchImpl,
          });
        };
        void runTranscribe()
          .then((transcript) => routeAndEmit(transcript))
          .catch((err) => {
            if (closed) return;
            callbacks.onError(err instanceof Error ? err.message : String(err));
          });
      },
      sendVideoFrame() {
        // Local STT PTT mode is strictly audio-only
      },
      sendText(text: string) {
        if (closed) return;
        void routeAndEmit(text).catch((err) => {
          if (closed) return;
          callbacks.onError(err instanceof Error ? err.message : String(err));
        });
      },
      sendToolResponse() {
        // No upstream roundtrip needed for local STT routing
      },
      close() {
        closed = true;
        audioChunks = [];
      },
    };
  }
}
