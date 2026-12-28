import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSoftdiveServer } from "../src/index.ts";
import {
  DEFAULT_LOCAL_STT_URL,
  encodePcm16ToWav,
  routeLocalTranscript,
  testLocalVoiceConnection,
  transcribeLocalAudio,
} from "../src/local-voice.ts";
import { LocalVoiceRuntimeManager } from "../src/local-voice-runtime.ts";
import type { LiveCoreToClientMessage } from "../src/protocol.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "softdive-local-voice-"));
  tempDirs.push(dir);
  return dir;
}

function makeSinePcm16Base64(amplitude = 4000, sampleCount = 3200): string {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const val = Math.round(Math.sin((i / sampleCount) * Math.PI * 16) * amplitude);
    buf.writeInt16LE(val, i * 2);
  }
  return buf.toString("base64");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("encodePcm16ToWav", () => {
  test("produces valid 44-byte RIFF/WAVE 16kHz mono PCM16 header", () => {
    const c1 = Buffer.alloc(1600, 1);
    const c2 = Buffer.alloc(1600, 2);
    const wav = encodePcm16ToWav([c1, c2], 16000);
    const buf = Buffer.from(wav);

    expect(buf.byteLength).toBe(44 + 3200);
    expect(buf.toString("ascii", 0, 4)).toBe("RIFF");
    expect(buf.readUInt32LE(4)).toBe(36 + 3200);
    expect(buf.toString("ascii", 8, 12)).toBe("WAVE");
    expect(buf.toString("ascii", 12, 16)).toBe("fmt ");
    expect(buf.readUInt32LE(16)).toBe(16); // PCM chunk size
    expect(buf.readUInt16LE(20)).toBe(1); // PCM format
    expect(buf.readUInt16LE(22)).toBe(1); // mono
    expect(buf.readUInt32LE(24)).toBe(16000);
    expect(buf.readUInt32LE(28)).toBe(32000); // byte rate
    expect(buf.readUInt16LE(32)).toBe(2); // block align
    expect(buf.readUInt16LE(34)).toBe(16); // bits per sample
    expect(buf.toString("ascii", 36, 40)).toBe("data");
    expect(buf.readUInt32LE(40)).toBe(3200);
    expect(buf[44]).toBe(1);
    expect(buf[44 + 1600]).toBe(2);
  });
});

describe("routeLocalTranscript", () => {
  test("Tier 1 exact approval and stop rules work deterministically without fuzzy approvals", async () => {
    const approve = await routeLocalTranscript({
      transcript: "승인.",
      hasPendingApproval: true,
      hasActiveTask: true,
      activeTaskPrompt: "파일 삭제",
      recentContext: "",
      classifierUrl: "",
      classifierModel: "",
    });
    expect(approve.kind).toBe("tool");
    if (approve.kind === "tool") {
      expect(approve.call.name).toBe("respond_approval");
      expect(approve.call.args).toEqual({ approved: true });
    }

    const reject = await routeLocalTranscript({
      transcript: "중단!",
      hasPendingApproval: true,
      hasActiveTask: true,
      activeTaskPrompt: "파일 삭제",
      recentContext: "",
      classifierUrl: "",
      classifierModel: "",
    });
    expect(reject.kind).toBe("tool");
    if (reject.kind === "tool") {
      expect(reject.call.name).toBe("respond_approval");
      expect(reject.call.args).toEqual({ approved: false });
    }

    // Ambiguous "응" must NOT trigger respond_approval
    const fuzzy = await routeLocalTranscript({
      transcript: "응",
      hasPendingApproval: true,
      hasActiveTask: true,
      activeTaskPrompt: "파일 삭제",
      recentContext: "",
      classifierUrl: "",
      classifierModel: "",
    });
    expect(fuzzy.kind).toBe("tool");
    if (fuzzy.kind === "tool") {
      expect(fuzzy.call.name).not.toBe("respond_approval");
    }

    const stop = await routeLocalTranscript({
      transcript: "멈춰",
      hasPendingApproval: false,
      hasActiveTask: true,
      activeTaskPrompt: "검색 중",
      recentContext: "",
      classifierUrl: "",
      classifierModel: "",
    });
    expect(stop.kind).toBe("tool");
    if (stop.kind === "tool") {
      expect(stop.call.name).toBe("stop_task");
    }
  });

  test("Tier 3 rule fallback classifies queue, replace, and steer cleanly", async () => {
    const idleRun = await routeLocalTranscript({
      transcript: "메모장 열어줘",
      hasPendingApproval: false,
      hasActiveTask: false,
      activeTaskPrompt: null,
      recentContext: "",
      classifierUrl: "",
      classifierModel: "",
    });
    expect(idleRun.kind === "tool" && idleRun.call.name).toBe("run_desktop_task");
    expect(idleRun.kind === "tool" && idleRun.call.args.mode).toBe("queue");

    const queued = await routeLocalTranscript({
      transcript: "메일도 열어줘",
      hasPendingApproval: false,
      hasActiveTask: true,
      activeTaskPrompt: "사파리 열기",
      recentContext: "",
      classifierUrl: "",
      classifierModel: "",
    });
    expect(queued.kind === "tool" && queued.call.name).toBe("run_desktop_task");
    expect(queued.kind === "tool" && queued.call.args.mode).toBe("queue");

    const replaced = await routeLocalTranscript({
      transcript: "이거 먼저 해줘",
      hasPendingApproval: false,
      hasActiveTask: true,
      activeTaskPrompt: "사파리 열기",
      recentContext: "",
      classifierUrl: "",
      classifierModel: "",
    });
    expect(replaced.kind === "tool" && replaced.call.name).toBe("run_desktop_task");
    expect(replaced.kind === "tool" && replaced.call.args.mode).toBe("replace");

    const steered = await routeLocalTranscript({
      transcript: "그거 말고 두 번째 걸로",
      hasPendingApproval: false,
      hasActiveTask: true,
      activeTaskPrompt: "검색 결과 클릭",
      recentContext: "",
      classifierUrl: "",
      classifierModel: "",
    });
    expect(steered.kind === "tool" && steered.call.name).toBe("steer_task");
  });

  test("Tier 2 local classifier LLM strips <think> and code fences and falls back gracefully on error", async () => {
    const mockFetchIgnore = (async () =>
      Response.json({
        choices: [
          {
            message: {
              content: '<think>noise</think>\n```json\n{"action":"ignore"}\n```',
            },
          },
        ],
      })) as unknown as typeof fetch;

    const ignored = await routeLocalTranscript({
      transcript: "시청해 주셔서 감사합니다",
      hasPendingApproval: false,
      hasActiveTask: false,
      activeTaskPrompt: null,
      recentContext: "",
      classifierUrl: "http://127.0.0.1:11434/v1/chat/completions",
      classifierModel: "qwen3:1.7b",
      fetchImpl: mockFetchIgnore,
    });
    expect(ignored).toEqual({ kind: "ignore" });

    const mockFetchSteer = (async () =>
      Response.json({
        choices: [
          {
            message: {
              content: '{"action":"steer","instruction":"8 더하기 9 계산"}',
            },
          },
        ],
      })) as unknown as typeof fetch;

    const llmSteer = await routeLocalTranscript({
      transcript: "팔 더하기 구로 해",
      hasPendingApproval: false,
      hasActiveTask: true,
      activeTaskPrompt: "1+2 계산",
      recentContext: "",
      classifierUrl: "http://127.0.0.1:11434/v1/chat/completions",
      classifierModel: "qwen2.5:3b",
      fetchImpl: mockFetchSteer,
    });
    expect(llmSteer.kind).toBe("tool");
    if (llmSteer.kind === "tool") {
      expect(llmSteer.call.name).toBe("steer_task");
      expect(llmSteer.call.args).toEqual({ instruction: "8 더하기 9 계산" });
    }

    const mockFetchError = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;

    const fallback = await routeLocalTranscript({
      transcript: "계산기 열어줘",
      hasPendingApproval: false,
      hasActiveTask: false,
      activeTaskPrompt: null,
      recentContext: "",
      classifierUrl: "http://127.0.0.1:11434/v1/chat/completions",
      classifierModel: "qwen2.5:3b",
      fetchImpl: mockFetchError,
    });
    expect(fallback.kind === "tool" && fallback.call.name).toBe("run_desktop_task");
  });
});

describe("Local STT HTTP + WebSocket end-to-end integration", () => {
  test("transcribeLocalAudio handles JSON and plain-text responses", async () => {
    const wav = encodePcm16ToWav([Buffer.alloc(6400)], 16000);
    const jsonText = await transcribeLocalAudio({
      wavBytes: wav,
      config: {
        mode: "external",
        managedModelId: "",
        customModelPath: "",
        sttUrl: DEFAULT_LOCAL_STT_URL,
        sttModel: "",
        language: "ko",
        classifierUrl: "",
        classifierModel: "",
      },
      fetchImpl: (async () =>
        Response.json({ text: "  계산기 열어줘  " })) as unknown as typeof fetch,
    });
    expect(jsonText).toBe("계산기 열어줘");

    const plainText = await transcribeLocalAudio({
      wavBytes: wav,
      config: {
        mode: "external",
        managedModelId: "",
        customModelPath: "",
        sttUrl: DEFAULT_LOCAL_STT_URL,
        sttModel: "tinyasr",
        language: "auto",
        classifierUrl: "",
        classifierModel: "",
      },
      fetchImpl: (async () =>
        new Response("메모장 실행", {
          headers: { "content-type": "text/plain" },
        })) as unknown as typeof fetch,
    });
    expect(plainText).toBe("메모장 실행");
  });

  test("serves /providers/voice, /providers/voice/test, /health without Gemini key, and routes PTT over /live", async () => {
    const dir = makeTmpDir();
    let nextTranscript = "계산기 열어줘";
    let receivedFormFields: Record<string, string> = {};
    let receivedFileSize = 0;

    const mockSttServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/audio/transcriptions" && req.method === "POST") {
          const form = await req.formData();
          receivedFormFields = {};
          for (const [k, v] of form.entries()) {
            if (typeof v === "string") {
              receivedFormFields[k] = v;
            } else {
              receivedFileSize = (v as Blob).size;
            }
          }
          return Response.json({ text: nextTranscript });
        }
        return new Response("ok", { status: 200 });
      },
    });

    const mockClassifierServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
          const payload = (await req.json()) as {
            messages?: Array<{ content?: string }>;
          };
          const userContent = payload.messages?.[1]?.content ?? "";
          if (userContent.includes("잡음")) {
            return Response.json({
              choices: [{ message: { content: '{"action":"ignore"}' } }],
            });
          }
          return Response.json({
            choices: [
              {
                message: {
                  content: '{"action":"run","mode":"queue","prompt":"계산기 열어줘"}',
                },
              },
            ],
          });
        }
        return new Response("ok", { status: 200 });
      },
    });

    const sttUrl = `http://127.0.0.1:${mockSttServer.port}/v1/audio/transcriptions`;
    const clsUrl = `http://127.0.0.1:${mockClassifierServer.port}/v1/chat/completions`;

    const srv = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        apiKey: "",
        liveApiKey: "",
        usageFilePath: join(dir, "usage.json"),
      },
      { providerBaseDir: dir },
    );

    try {
      // Test connection endpoint directly
      const testRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          local: {
            sttUrl,
            sttModel: "tinyasr",
            language: "ko",
            classifierUrl: clsUrl,
            classifierModel: "qwen2.5:3b",
          },
        }),
      });
      const testJson = (await testRes.json()) as {
        ok: boolean;
        sttOk: boolean;
        classifierOk: boolean;
      };
      expect(testJson.ok).toBe(true);
      expect(testJson.sttOk).toBe(true);
      expect(testJson.classifierOk).toBe(true);

      // Save local_stt voice settings
      const saveRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "local_stt",
          localEnabled: true,
          local: {
            sttUrl,
            sttModel: "tinyasr",
            language: "ko",
            classifierUrl: clsUrl,
            classifierModel: "qwen2.5:3b",
          },
        }),
      });
      const saveJson = (await saveRes.json()) as {
        ok: boolean;
        voice: { provider: string; localEnabled: boolean; localReachable: boolean };
      };
      expect(saveJson.ok).toBe(true);
      expect(saveJson.voice.provider).toBe("local_stt");
      expect(saveJson.voice.localEnabled).toBe(true);
      expect(saveJson.voice.localReachable).toBe(true);

      // Persisted in provider-settings.json
      const persisted = JSON.parse(
        readFileSync(join(dir, "provider-settings.json"), "utf8"),
      ) as { voice: { provider: string; local: { sttUrl: string } } };
      expect(persisted.voice.provider).toBe("local_stt");
      expect(persisted.voice.local.sttUrl).toBe(sttUrl);

      // /health reports voiceReady=true for local_stt even with zero Gemini keys
      const healthRes = await fetch(`http://${srv.host}:${srv.port}/health`);
      const health = (await healthRes.json()) as {
        voiceProvider: string;
        voiceReady: boolean;
      };
      expect(health.voiceProvider).toBe("local_stt");
      expect(health.voiceReady).toBe(true);

      // Reject invalid URL cleanly
      const badRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ local: { sttUrl: "ftp://invalid" } }),
      });
      expect(badRes.status).toBe(400);

      // Connect shell WS + live WS and send real PTT audio chunk
      const shellWs = new WebSocket(`ws://${srv.host}:${srv.port}`);
      const liveWs = new WebSocket(`ws://${srv.host}:${srv.port}/live`);
      const liveEvents: LiveCoreToClientMessage[] = [];

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          shellWs.onopen = () => resolve();
          shellWs.onerror = () => reject(new Error("shell ws error"));
        }),
        new Promise<void>((resolve, reject) => {
          liveWs.onopen = () => resolve();
          liveWs.onerror = () => reject(new Error("live ws error"));
        }),
      ]);

      const waitForEvent = (
        pred: (m: LiveCoreToClientMessage) => boolean,
        timeoutMs = 5000,
      ) =>
        new Promise<LiveCoreToClientMessage>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("event timeout")), timeoutMs);
          const check = (m: LiveCoreToClientMessage) => {
            if (pred(m)) {
              clearTimeout(timer);
              resolve(m);
              return true;
            }
            return false;
          };
          for (const e of liveEvents) {
            if (check(e)) return;
          }
          const orig = liveWs.onmessage;
          liveWs.onmessage = (ev) => {
            orig?.call(liveWs, ev);
            const m = JSON.parse(String(ev.data)) as LiveCoreToClientMessage;
            check(m);
          };
        });

      liveWs.onmessage = (ev) => {
        liveEvents.push(JSON.parse(String(ev.data)) as LiveCoreToClientMessage);
      };

      liveWs.send(JSON.stringify({ type: "live_start" }));
      await waitForEvent((m) => m.type === "live_status" && m.state === "active");

      // Send 200ms sine wave PCM16 audio + audio end
      liveWs.send(
        JSON.stringify({ type: "live_audio", base64Pcm16k: makeSinePcm16Base64() }),
      );
      liveWs.send(JSON.stringify({ type: "live_audio_end" }));

      const txMsg = await waitForEvent(
        (m) => m.type === "live_transcript" && m.text === "계산기 열어줘",
      );
      expect(txMsg.type).toBe("live_transcript");
      expect(receivedFormFields.language).toBe("ko");
      expect(receivedFormFields.model).toBe("tinyasr");
      expect(receivedFileSize).toBeGreaterThan(44);

      await waitForEvent(
        (m) => m.type === "live_tool_event" && m.name === "run_desktop_task",
      );

      // Noise transcript is ignored by classifier
      nextTranscript = "잡음";
      liveWs.send(
        JSON.stringify({ type: "live_audio", base64Pcm16k: makeSinePcm16Base64() }),
      );
      liveWs.send(JSON.stringify({ type: "live_audio_end" }));
      await waitForEvent(
        (m) => m.type === "live_transcript" && m.text === "잡음",
      );

      // Switch back to gemini_live live and confirm active session resets
      const switchRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "gemini_live" }),
      });
      expect(switchRes.status).toBe(200);
      await waitForEvent(
        (m) => m.type === "live_status" && m.state === "disconnected",
      );

      liveWs.close();
      shellWs.close();
    } finally {
      srv.stop();
      mockSttServer.stop(true);
      mockClassifierServer.stop(true);
    }
  });

  test("testLocalVoiceConnection reports unreachable STT server cleanly", async () => {
    const res = await testLocalVoiceConnection(
      {
        mode: "external",
        managedModelId: "",
        customModelPath: "",
        sttUrl: "http://127.0.0.1:12017/v1/audio/transcriptions",
        sttModel: "",
        language: "ko",
        classifierUrl: "",
        classifierModel: "",
      },
      (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    );
    expect(res.ok).toBe(false);
    expect(res.sttOk).toBe(false);
    expect(res.sttMessage).toContain("127.0.0.1:12017");
  });
});

describe("LocalVoiceRuntimeManager & managed model endpoints", () => {
  test("manages isolated ~/.softdive/voice/models and venv paths, custom folders, and delete", () => {
    const dir = makeTmpDir();
    const runtime = new LocalVoiceRuntimeManager({ baseDir: dir, mockMode: true });
    expect(runtime.getModelsDir()).toBe(join(dir, "voice/models"));
    expect(runtime.getVenvDir()).toBe(join(dir, "voice/venv"));

    const initial = runtime.listModels("", "");
    expect(initial.models.map((m) => m.id)).toContain("tinyasr-ko");
    expect(initial.models.map((m) => m.id)).toContain("qwen3-asr-0.6b");
    expect(initial.models.map((m) => m.id)).toContain("cohere-transcribe-nano");
    expect(initial.models.every((m) => !m.downloaded)).toBe(true);

    const dl = runtime.startDownload("tinyasr-ko");
    expect(dl.ok).toBe(true);
    expect(runtime.isModelDownloaded("tinyasr-ko")).toBe(true);
    expect(
      runtime.getManagedReadiness({
        mode: "managed",
        managedModelId: "tinyasr-ko",
        customModelPath: "",
        sttUrl: DEFAULT_LOCAL_STT_URL,
        sttModel: "",
        language: "ko",
        classifierUrl: "",
        classifierModel: "",
      }).ready,
    ).toBe(true);

    // Custom existing folder validation
    const customDir = join(dir, "my-qwen-asr");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "model.safetensors"), "fake", "utf8");
    expect(runtime.validateCustomModelPath(customDir).valid).toBe(true);
    expect(runtime.validateCustomModelPath(join(dir, "does-not-exist")).valid).toBe(false);

    // Delete removes model cleanly
    const del = runtime.deleteModel("tinyasr-ko");
    expect(del.ok).toBe(true);
    expect(runtime.isModelDownloaded("tinyasr-ko")).toBe(false);
  });

  test("serves /providers/voice/models download, select, customPath, test, delete, and /health voiceReady", async () => {
    const dir = makeTmpDir();
    const customDir = join(dir, "existing-cohere");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "model.safetensors"), "fake", "utf8");

    const srv = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        apiKey: "",
        liveApiKey: "",
        usageFilePath: join(dir, "usage.json"),
      },
      { providerBaseDir: dir },
    );

    try {
      const listRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice/models`);
      const listJson = (await listRes.json()) as {
        ok: boolean;
        modelsDir: string;
        models: Array<{ id: string; downloaded: boolean }>;
      };
      expect(listJson.ok).toBe(true);
      expect(listJson.modelsDir).toBe(join(dir, "voice/models"));

      // Download (mock mode creates ready marker immediately)
      const dlRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice/models/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "tinyasr-ko" }),
      });
      const dlJson = (await dlRes.json()) as {
        ok: boolean;
        models: { models: Array<{ id: string; downloaded: boolean }> };
      };
      expect(dlJson.ok).toBe(true);
      expect(dlJson.models.models.find((m) => m.id === "tinyasr-ko")?.downloaded).toBe(true);

      // Select downloaded model
      const selRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice/models/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "tinyasr-ko" }),
      });
      const selJson = (await selRes.json()) as {
        ok: boolean;
        voice: { provider: string; localReachable: boolean; localStatusText: string };
      };
      expect(selJson.ok).toBe(true);
      expect(selJson.voice.provider).toBe("local_stt");
      expect(selJson.voice.localReachable).toBe(true);
      expect(selJson.voice.localStatusText).toContain("TinyASR");

      const h1 = (await (await fetch(`http://${srv.host}:${srv.port}/health`)).json()) as {
        voiceProvider: string;
        voiceReady: boolean;
      };
      expect(h1.voiceProvider).toBe("local_stt");
      expect(h1.voiceReady).toBe(true);

      // Test managed model
      const testRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice/models/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "tinyasr-ko" }),
      });
      expect(((await testRes.json()) as { ok: boolean }).ok).toBe(true);

      // Select existing custom folder
      const custRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice/models/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customPath: customDir }),
      });
      const custJson = (await custRes.json()) as {
        ok: boolean;
        voice: { localReachable: boolean; localStatusText: string };
      };
      expect(custJson.ok).toBe(true);
      expect(custJson.voice.localReachable).toBe(true);
      expect(custJson.voice.localStatusText).toContain("existing-cohere");

      // Delete downloaded model
      const delRes = await fetch(`http://${srv.host}:${srv.port}/providers/voice/models/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "tinyasr-ko" }),
      });
      const delJson = (await delRes.json()) as {
        ok: boolean;
        models: { models: Array<{ id: string; downloaded: boolean }> };
      };
      expect(delJson.ok).toBe(true);
      expect(delJson.models.models.find((m) => m.id === "tinyasr-ko")?.downloaded).toBe(false);
    } finally {
      srv.stop();
    }
  });
});
