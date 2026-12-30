import { describe, expect, test } from "bun:test";
import { MediaModality, Modality, type UsageMetadata } from "@google/genai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BudgetTracker,
  calculateLiveCostUsd,
  extractLiveTokenUsage,
} from "../src/budget.ts";
import { ProviderManager } from "../src/cli-runner.ts";
import { loadConfig, shortModelName } from "../src/config.ts";
import { startSoftdiveServer } from "../src/index.ts";
import {
  buildLiveConnectConfig,
  computePcm16Rms,
  LIVE_SYSTEM_INSTRUCTION,
  LiveVoiceController,
  shouldSpeakTaskEvent,
  type LiveConnectOptions,
  type LiveProvider,
  type LiveUpstreamCallbacks,
} from "../src/live.ts";
import { MockComputerUseProvider } from "../src/gemini.ts";
import { TaskSession } from "../src/session.ts";
import type {
  CoreToShellMessage,
  LiveCoreToClientMessage,
} from "../src/protocol.ts";

function makePcm16Base64(amplitude: number, sampleCount = 320): string {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    const val = Math.round(Math.sin((i / sampleCount) * Math.PI * 4) * amplitude);
    buf.writeInt16LE(val, i * 2);
  }
  return buf.toString("base64");
}

describe("live pricing & budget", () => {
  test("extracts modality token breakdown and calculates gemini-live-1 cost accurately", () => {
    const meta: UsageMetadata = {
      promptTokensDetails: [
        { modality: MediaModality.TEXT, tokenCount: 100_000 },
        { modality: MediaModality.AUDIO, tokenCount: 1_000_000 },
        { modality: MediaModality.IMAGE, tokenCount: 1_000_000 },
      ],
      cacheTokensDetails: [
        { modality: MediaModality.AUDIO, tokenCount: 500_000 },
        { modality: MediaModality.IMAGE, tokenCount: 950_000 },
      ],
      responseTokensDetails: [
        { modality: MediaModality.AUDIO, tokenCount: 100_000 },
      ],
      thoughtsTokenCount: 50_000,
    };

    const usage = extractLiveTokenUsage(meta);
    expect(usage.textInputTokens).toBe(100_000);
    expect(usage.audioInputTokens).toBe(1_000_000);
    expect(usage.audioCachedTokens).toBe(500_000);
    expect(usage.videoInputTokens).toBe(1_000_000);
    expect(usage.videoCachedTokens).toBe(950_000);
    expect(usage.audioOutputTokens).toBe(100_000);
    expect(usage.thinkingTokens).toBe(50_000);

    // text: 0.1M * 0.75 = 0.075
    // audio in: 0.5M * 3.0 + 0.5M * 0.15 = 1.575
    // video in: 0.05M * 1.0 + 0.95M * 0.05 = 0.0975
    // audio out + thinking: 0.15M * 12.0 = 1.8
    // total = 3.5475
    const cost = calculateLiveCostUsd("gemini-live-1", usage);
    expect(cost).toBeCloseTo(3.5475, 5);
    expect(calculateLiveCostUsd("gemini-4-live", usage)).toBeCloseTo(3.5475, 5);
    expect(loadConfig({ apiKey: "k" }).liveModel).toBe("gemini-4-live");
    expect(shortModelName("gemini-4-live")).toBe("4 Live");
    expect(shortModelName("gemini-live-1")).toBe("Live 1");
  });

  test("shares monthly warn ($30) and hard cap ($35) between Computer Use and Live", () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-live-budget-"));
    const usageFile = join(dir, "usage.json");
    try {
      const tracker = new BudgetTracker({
        filePath: usageFile,
        warnUsd: 30,
        limitUsd: 35,
      });

      const r1 = tracker.recordUsage("cu-1", "gemini-4-neon", {
        promptTokens: 10_000_000, // $30.00
        cachedTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
      });
      expect(r1.warning).toBe(true);
      expect(r1.blocked).toBe(false);

      const r2 = tracker.recordLiveUsage("live-1", "gemini-live-1", {
        textInputTokens: 0,
        textCachedTokens: 0,
        audioInputTokens: 0,
        audioCachedTokens: 0,
        videoInputTokens: 0,
        videoCachedTokens: 0,
        textOutputTokens: 0,
        audioOutputTokens: 500_000, // +$6.00 -> $36.00
        thinkingTokens: 0,
      });
      expect(r2.blocked).toBe(true);
      expect(tracker.canSpend()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects optional GEMINI_LIVE_API_KEY as free tier and falls back to GEMINI_API_KEY when unset", () => {
    const paidFallback = loadConfig({ apiKey: "paid-key", liveApiKey: "" });
    expect(paidFallback.liveApiKey).toBe("paid-key");
    expect(paidFallback.liveFreeTier).toBe(false);

    const sameKey = loadConfig({ apiKey: "paid-key", liveApiKey: "paid-key" });
    expect(sameKey.liveApiKey).toBe("paid-key");
    expect(sameKey.liveFreeTier).toBe(false);

    const freeKey = loadConfig({ apiKey: "paid-key", liveApiKey: "free-tier-key" });
    expect(freeKey.liveApiKey).toBe("free-tier-key");
    expect(freeKey.liveFreeTier).toBe(true);
  });
});

describe("pcm rms silence detection", () => {
  test("distinguishes silent PCM frames from voiced frames", () => {
    const silentRms = computePcm16Rms(makePcm16Base64(0));
    const quietRms = computePcm16Rms(makePcm16Base64(40));
    const loudRms = computePcm16Rms(makePcm16Base64(4000));
    expect(silentRms).toBe(0);
    expect(quietRms).toBeLessThan(100);
    expect(loudRms).toBeGreaterThan(2000);
  });
});

describe("silent-action mode", () => {
  test("never speaks task events (strict silent tool-only mode)", () => {
    expect(shouldSpeakTaskEvent({ type: "started", taskId: "t1", summary: "시작" })).toBe(false);
    expect(shouldSpeakTaskEvent({ type: "stopped", taskId: "t1", summary: "사용자 중단" })).toBe(false);
    expect(shouldSpeakTaskEvent({ type: "finished", taskId: "t1", summary: "OK" })).toBe(false);
    expect(shouldSpeakTaskEvent({ type: "finished", taskId: "t1", summary: "완료" })).toBe(false);
    expect(shouldSpeakTaskEvent({ type: "finished", taskId: "t1", summary: "" })).toBe(false);
    expect(
      shouldSpeakTaskEvent({
        type: "error",
        taskId: "t1",
        summary: "CAPTCHA가 감지되어 중단했습니다.",
      }),
    ).toBe(false);
    expect(
      shouldSpeakTaskEvent({
        type: "finished",
        taskId: "t1",
        summary: "스레드 리뷰 5건 중 4건이 빠른 속도를 호평했습니다.",
      }),
    ).toBe(false);
  });

  test("buildLiveConnectConfig uses AUDIO modality without output transcription and appends recentContext", () => {
    const audioCfg = buildLiveConnectConfig("Aoede");
    expect(audioCfg.responseModalities).toEqual([Modality.AUDIO]);
    expect(audioCfg.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe("Aoede");
    expect("outputAudioTranscription" in audioCfg).toBe(false);
    expect(audioCfg.inputAudioTranscription).toEqual({});

    const ctxCfg = buildLiveConnectConfig("Aoede", "[참고: 최근 작업]\n1. 메모장 열기 (완료)");
    expect(ctxCfg.systemInstruction).toContain("[참고: 최근 작업]");
    expect(ctxCfg.systemInstruction).toContain("메모장 열기");
  });

  test("LIVE_SYSTEM_INSTRUCTION clearly distinguishes steer_task, queue, and replace", () => {
    expect(LIVE_SYSTEM_INSTRUCTION).toContain("steer_task");
    expect(LIVE_SYSTEM_INSTRUCTION).toContain('mode="queue"');
    expect(LIVE_SYSTEM_INSTRUCTION).toContain('mode="replace"');
  });

  test("LiveVoiceController turns late steer_task into follow-up and passes recentContext on reconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-live-ctx-"));
    try {
      const config = loadConfig({
        mockMode: false,
        apiKey: "",
        liveApiKey: "test-key",
        liveFreeTier: true,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: join(dir, "usage.json"), warnUsd: 30, limitUsd: 35 });

      let session!: TaskSession;
      session = new TaskSession({
        config,
        provider: new MockComputerUseProvider(),
        budget,
        getActiveActionSelection: () => ({
          actionProvider: "antigravity",
          actionModel: "gemini-helium",
          actionEffort: "low",
          escalationEnabled: false,
          escalationProvider: "antigravity",
          escalationModel: "gemini-4-carbon",
          escalationEffort: "low",
        }),
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() =>
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "",
                frameHash: "h1",
                activeApp: "Finder",
                windowId: "w1",
                screenWidth: 1440,
                screenHeight: 900,
              }),
            );
          }
        },
        runExternalTask: async ({ prompt }) => {
          return { summary: `처리됨: ${prompt.split("\n")[0]}`, modelLabel: "AGY" };
        },
      });

      const connectCalls: LiveConnectOptions[] = [];
      let currentCb: LiveUpstreamCallbacks | null = null;
      const toolResponses: Array<{ name: string; response: Record<string, unknown> }> = [];

      const fakeProvider: LiveProvider = {
        connect: async (opts) => {
          connectCalls.push(opts);
          currentCb = opts.callbacks;
          opts.callbacks.onOpen?.();
          return {
            sendAudio() {},
            sendAudioStreamEnd() {},
            sendVideoFrame() {},
            sendText() {},
            sendToolResponse(_id, name, response) {
              toolResponses.push({ name, response });
            },
            close() {},
          };
        },
      };

      const controller = new LiveVoiceController({
        config,
        provider: fakeProvider,
        budget,
        getShellSession: () => session,
        send: () => {},
      });

      // Run and finish an initial task so recentTasks contains it
      await session.startTask("init-1", "노트 앱 열기");
      expect(session.isRunning()).toBe(false);

      // First Live connect after disconnect must receive recentContext!
      await controller.start();
      expect(connectCalls.length).toBe(1);
      expect(connectCalls[0]!.recentContext).toContain("노트 앱 열기");

      // Late steer_task with no active task must NOT drop the instruction -> launches follow-up
      currentCb!.onToolCall({
        id: "late-steer-1",
        name: "steer_task",
        args: { instruction: "방금 연 노트에서 검색창 클릭" },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(toolResponses[0]?.response.status).toBe("started_followup");
      expect(session.getRecentTasks().some((t) => t.prompt.includes("검색창 클릭"))).toBe(true);

      // Reconnect after stop must include the newly completed follow-up task
      controller.stop("paused_idle", "무음 절전");
      await controller.start();
      expect(connectCalls.length).toBe(2);
      expect(connectCalls[1]!.recentContext).toContain("검색창 클릭");

      controller.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("LIVE_SYSTEM_INSTRUCTION requests silent tool invocation without filler", () => {
    expect(LIVE_SYSTEM_INSTRUCTION).toContain("말없이 즉시 도구");
    expect(LIVE_SYSTEM_INSTRUCTION).toContain("불필요한 추임새");
    expect(LIVE_SYSTEM_INSTRUCTION).toContain("respond_approval");
    expect(LIVE_SYSTEM_INSTRUCTION).toContain('버튼명 그대로 "승인"');
    expect(LIVE_SYSTEM_INSTRUCTION).toContain('"중단"');
  });
});

describe("live websocket integration (mock mode)", () => {
  test("serves /voice console HTML", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-voice-html-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      devEndpointsEnabled: true,
      usageFilePath: join(dir, "usage.json"),
    });
    try {
      const res = await fetch(`http://${srv.host}:${srv.port}/voice`, {
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("Softdive Voice Console");
      expect(html).toContain("gemini-live-1");
      expect(html).toContain("길게 눌러 말하기");
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bridges run_desktop_task, steer_task, stop_task, and barge-in interruption", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-live-bridge-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      liveIdleTimeoutMs: 5_000,
      usageFilePath: join(dir, "usage.json"),
    });

    const liveEvents: LiveCoreToClientMessage[] = [];
    const shellEvents: string[] = [];

    try {
      await new Promise<void>((resolve, reject) => {
        const shellWs = new WebSocket(`ws://${srv.host}:${srv.port}?token=${srv.authToken}`);
        const liveWs = new WebSocket(`ws://${srv.host}:${srv.port}/live?token=${srv.authToken}`);
        const timer = setTimeout(() => {
          shellWs.close();
          liveWs.close();
          reject(new Error("Live bridge test timed out"));
        }, 5000);

        let shellReady = false;
        let liveReady = false;
        let steerSent = false;
        let stopSent = false;
        let interruptedSeen = false;
        let shellFinished = false;
        let liveStopSeen = false;

        const maybeFinish = () => {
          if (shellFinished && liveStopSeen) {
            clearTimeout(timer);
            shellWs.close();
            liveWs.close();
            resolve();
          }
        };

        const maybeStart = () => {
          if (shellReady && liveReady) {
            liveWs.send(JSON.stringify({ type: "live_start", videoEnabled: false }));
          }
        };

        shellWs.onopen = () => {
          shellWs.send(
            JSON.stringify({
              type: "hello",
              screenWidth: 1440,
              screenHeight: 900,
              scaleFactor: 2,
            }),
          );
          shellReady = true;
          maybeStart();
        };

        shellWs.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as CoreToShellMessage;
          shellEvents.push(msg.type);
          if (msg.type === "capture_screenshot" && !steerSent) {
            // Pause screenshot reply so task stays active while we send steer + stop
            steerSent = true;
            liveWs.send(JSON.stringify({ type: "live_text", text: "수정: 파란색 대신 초록색으로 해줘" }));
          }
          if (msg.type === "task_finished") {
            expect(msg.status).toBe("stopped");
            shellFinished = true;
            maybeFinish();
          }
        };

        liveWs.onopen = () => {
          liveReady = true;
          maybeStart();
        };

        liveWs.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as LiveCoreToClientMessage;
          liveEvents.push(msg);

          if (msg.type === "live_status" && msg.state === "active" && !interruptedSeen) {
            interruptedSeen = true;
            liveWs.send(JSON.stringify({ type: "live_text", text: "끼어들기" }));
          }
          if (msg.type === "live_interrupted") {
            liveWs.send(JSON.stringify({ type: "live_text", text: "벤치마크 버튼 클릭해줘" }));
          }
          if (
            msg.type === "live_tool_event" &&
            msg.name === "steer_task" &&
            msg.status === "completed" &&
            !stopSent
          ) {
            stopSent = true;
            liveWs.send(JSON.stringify({ type: "live_text", text: "멈춰" }));
          }
          if (msg.type === "live_tool_event" && msg.name === "stop_task") {
            liveStopSeen = true;
            maybeFinish();
          }
        };

        shellWs.onerror = () => reject(new Error("shell ws error"));
        liveWs.onerror = () => reject(new Error("live ws error"));
      });

      expect(liveEvents.some((e) => e.type === "live_interrupted")).toBe(true);
      expect(liveEvents.some((e) => e.type === "live_audio_out")).toBe(false);
      expect(
        liveEvents.some(
          (e) => e.type === "live_tool_event" && e.name === "run_desktop_task",
        ),
      ).toBe(true);
      expect(
        liveEvents.some(
          (e) =>
            e.type === "live_tool_event" &&
            e.name === "steer_task" &&
            e.status === "completed",
        ),
      ).toBe(true);
      expect(
        liveEvents.some(
          (e) => e.type === "live_tool_event" && e.name === "stop_task",
        ),
      ).toBe(true);
      expect(shellEvents).toContain("capture_screenshot");
      expect(shellEvents).toContain("task_finished");
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auto-pauses to paused_idle when only silent audio frames arrive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-live-idle-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      liveIdleTimeoutMs: 250,
      usageFilePath: join(dir, "usage.json"),
    });

    try {
      const silentChunk = makePcm16Base64(0);
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}/live?token=${srv.authToken}`);
        let silenceInterval: ReturnType<typeof setInterval> | null = null;
        const timer = setTimeout(() => {
          if (silenceInterval) clearInterval(silenceInterval);
          ws.close();
          reject(new Error("Expected paused_idle within 1500ms"));
        }, 1500);

        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "live_start", videoEnabled: false }));
        };

        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as LiveCoreToClientMessage;
          if (msg.type === "live_status" && msg.state === "active" && !silenceInterval) {
            silenceInterval = setInterval(() => {
              ws.send(
                JSON.stringify({
                  type: "live_audio",
                  base64Pcm16k: silentChunk,
                }),
              );
            }, 60);
          }
          if (msg.type === "live_status" && msg.state === "paused_idle") {
            if (silenceInterval) clearInterval(silenceInterval);
            clearTimeout(timer);
            expect(msg.message).toContain("$0/분");
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => reject(new Error("live ws error"));
      });
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("free-tier Live skips paid budget deduction, defaults videoEnabled=false, and runs even at $35 cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-live-free-"));
    const usageFile = join(dir, "usage.json");
    const preTracker = new BudgetTracker({ filePath: usageFile, warnUsd: 30, limitUsd: 35 });
    preTracker.recordUsage("old-cu", "gemini-4-neon", {
      promptTokens: 12_000_000, // $36.00 (over $35 paid cap)
      cachedTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
    });

    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      apiKey: "paid-key",
      liveApiKey: "free-tier-key",
      liveFreeTier: true,
      liveIdleTimeoutMs: 5_000,
      usageFilePath: usageFile,
    });

    try {
      const healthRes = await fetch(`http://${srv.host}:${srv.port}/health`, {
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      const health = (await healthRes.json()) as { liveFreeTier: boolean };
      expect(health.liveFreeTier).toBe(true);

      const beforeMonthly = srv.budget.getMonthlyUsd();
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}/live?token=${srv.authToken}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("Free-tier Live test timed out"));
        }, 4000);

        let initialStatusChecked = false;
        let turnSent = false;

        ws.onopen = () => {
          // Do not pass videoEnabled so server privacy default applies
          ws.send(JSON.stringify({ type: "live_start" }));
        };

        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as LiveCoreToClientMessage;
          if (msg.type === "live_status" && !initialStatusChecked) {
            initialStatusChecked = true;
            expect(msg.liveFreeTier).toBe(true);
            expect(msg.videoEnabled).toBe(false);
          }
          if (msg.type === "live_status" && msg.state === "active" && !turnSent) {
            turnSent = true;
            expect(msg.videoEnabled).toBe(false);
            ws.send(JSON.stringify({ type: "live_text", text: "안녕 테스트" }));
          }
          if (msg.type === "live_transcript" && msg.role === "assistant") {
            clearTimeout(timer);
            expect(srv.budget.getMonthlyUsd()).toBe(beforeMonthly);
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => reject(new Error("free live ws error"));
      });
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resets active Live session when API key changes via POST /settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-live-key-reset-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      apiKey: "old-main-key",
      liveApiKey: "",
      liveIdleTimeoutMs: 5_000,
      usageFilePath: join(dir, "usage.json"),
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}/live?token=${srv.authToken}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("Expected Live session disconnect on API key change"));
        }, 4000);

        let triggeredChange = false;

        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "live_start", videoEnabled: false }));
        };

        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as LiveCoreToClientMessage;
          if (msg.type === "live_status" && msg.state === "active" && !triggeredChange) {
            triggeredChange = true;
            void fetch(`http://${srv.host}:${srv.port}/settings`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${srv.authToken}`,
              },
              body: JSON.stringify({ apiKey: "new-main-key" }),
            });
          } else if (
            triggeredChange &&
            msg.type === "live_status" &&
            msg.state === "disconnected"
          ) {
            clearTimeout(timer);
            expect(msg.message).toContain("API 키 변경");
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => reject(new Error("live ws error"));
      });
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defaults liveModel to gemini-4-live, validates/persists selection, and resets active Live session on change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-live-model-"));
    const providerDir = join(dir, "providers");
    const srv = startSoftdiveServer(
      {
        port: 0,
        mockMode: true,
        apiKey: "main-key",
        liveIdleTimeoutMs: 5_000,
        usageFilePath: join(dir, "usage.json"),
      },
      { providerBaseDir: providerDir },
    );

    try {
      const provRes1 = await fetch(`http://${srv.host}:${srv.port}/providers`, {
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      const provJson1 = (await provRes1.json()) as {
        live: { model: string; models: Array<{ id: string; label: string }> };
      };
      expect(provJson1.live.model).toBe("gemini-4-live");
      expect(provJson1.live.models.map((m) => m.id)).toEqual([
        "gemini-4-live",
        "gemini-live-1",
      ]);

      const badRes = await fetch(`http://${srv.host}:${srv.port}/providers/select`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${srv.authToken}`,
        },
        body: JSON.stringify({ liveModel: "nonexistent-live-model" }),
      });
      expect(badRes.status).toBe(400);

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}/live?token=${srv.authToken}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("Expected Live session disconnect on liveModel change"));
        }, 4000);

        let triggeredChange = false;

        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "live_start", videoEnabled: false }));
        };

        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as LiveCoreToClientMessage;
          if (msg.type === "live_status" && msg.state === "active" && !triggeredChange) {
            expect(msg.model).toBe("gemini-4-live");
            triggeredChange = true;
            void fetch(`http://${srv.host}:${srv.port}/providers/select`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${srv.authToken}`,
              },
              body: JSON.stringify({ liveModel: "gemini-live-1" }),
            });
          } else if (
            triggeredChange &&
            msg.type === "live_status" &&
            msg.state === "disconnected"
          ) {
            clearTimeout(timer);
            expect(msg.message).toContain("음성 모델 변경");
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => reject(new Error("live ws error"));
      });

      const healthRes = await fetch(`http://${srv.host}:${srv.port}/health`, {
        headers: { Authorization: `Bearer ${srv.authToken}` },
      });
      const health = (await healthRes.json()) as { liveModel: string };
      expect(health.liveModel).toBe("gemini-live-1");

      const reloaded = new ProviderManager({ baseDir: providerDir, mockMode: true });
      expect(reloaded.getLiveModel()).toBe("gemini-live-1");
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
