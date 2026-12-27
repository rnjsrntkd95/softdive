import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeepAwakeGuard } from "../src/awake.ts";
import { BudgetTracker, calculateCostUsd } from "../src/budget.ts";
import { loadConfig, shortModelName } from "../src/config.ts";
import { normalizedToScreen } from "../src/coordinates.ts";
import {
  compactDomHistory,
  compactVisionHistory,
  pruneOldScreenshots,
  SOFTDIVE_DOM_SYSTEM_INSTRUCTION,
  SOFTDIVE_SYSTEM_INSTRUCTION,
  type ComputerUseProvider,
} from "../src/gemini.ts";
import { startSoftdiveServer } from "../src/index.ts";
import type { CoreToShellMessage } from "../src/protocol.ts";
import { ModelRouter, ThinkingLevelRouter } from "../src/router.ts";
import { evaluateActionSafety } from "../src/safety.ts";
import { normalizeShellKeyCombo, TaskSession } from "../src/session.ts";
import type { Content } from "@google/genai";

describe("coordinates", () => {
  test("scales 0..1000 normalized grid to clamped macOS screen points", () => {
    expect(normalizedToScreen(0, 0, 1440, 900)).toEqual({ x: 0, y: 0 });
    expect(normalizedToScreen(500, 500, 1440, 900)).toEqual({ x: 720, y: 450 });
    expect(normalizedToScreen(1000, 1000, 1440, 900)).toEqual({ x: 1439, y: 899 });
    expect(normalizedToScreen(-50, 1200, 1920, 1080)).toEqual({ x: 0, y: 1079 });
  });

  test("normalizes arrow and special key names for macOS InputDriver", () => {
    expect(normalizeShellKeyCombo("ArrowDown")).toBe("Down");
    expect(normalizeShellKeyCombo("Cmd+ArrowLeft")).toBe("Cmd+Left");
    expect(normalizeShellKeyCombo("arrowup")).toBe("Up");
    expect(normalizeShellKeyCombo("right_arrow")).toBe("Right");
    expect(normalizeShellKeyCombo("spacebar")).toBe("Space");
    expect(normalizeShellKeyCombo("back_space")).toBe("Backspace");
  });
});

describe("budget", () => {
  test("calculates Helium and Neon costs including cached and thinking tokens", () => {
    const heliumCost = calculateCostUsd("gemini-helium", {
      promptTokens: 1_000_000,
      cachedTokens: 500_000,
      outputTokens: 100_000,
      thinkingTokens: 100_000,
    });
    // uncached 0.5M * 1.5 + cached 0.5M * 0.075 + out 0.2M * 7.5 = 0.75 + 0.0375 + 1.5 = 2.2875
    expect(heliumCost).toBeCloseTo(2.2875, 5);

    const neonCost = calculateCostUsd("gemini-4-neon", {
      promptTokens: 1_000_000,
      cachedTokens: 0,
      outputTokens: 100_000,
      thinkingTokens: 0,
    });
    // 1M * 3.0 + 0.1M * 15.0 = 4.5
    expect(neonCost).toBeCloseTo(4.5, 5);

    const flashLiteCost = calculateCostUsd("gemini-3.5-flash-lite", {
      promptTokens: 1_000_000,
      cachedTokens: 500_000,
      outputTokens: 100_000,
      thinkingTokens: 100_000,
    });
    // uncached 0.5M * 0.3 + cached 0.5M * 0.03 + out 0.2M * 2.5 = 0.15 + 0.015 + 0.5 = 0.665
    expect(flashLiteCost).toBeCloseTo(0.665, 5);
  });

  test("defaults to Helium thinking=MEDIUM (25s timeout), adaptive HIGH recovery, and res=MEDIUM", () => {
    const keys = [
      "SOFTDIVE_DEFAULT_MODEL",
      "SOFTDIVE_ESCALATION_MODEL",
      "SOFTDIVE_THINKING_LEVEL",
      "SOFTDIVE_CRUISE_THINKING_LEVEL",
      "SOFTDIVE_ADAPTIVE_THINKING",
      "SOFTDIVE_RECOVERY_THINKING_LEVEL",
      "SOFTDIVE_FAST_DOM_MODEL",
      "SOFTDIVE_STEP_TIMEOUT_MS",
      "SOFTDIVE_MEDIA_RESOLUTION",
      "SOFTDIVE_ALLOW_ESCALATION",
      "SOFTDIVE_VERIFY_ESCALATION",
      "SOFTDIVE_ESCALATION_THRESHOLD",
      "SOFTDIVE_MAX_SCREENSHOTS",
      "SOFTDIVE_PRUNE_KEEP_SCREENSHOTS",
      "SOFTDIVE_WARM_SESSION_SEC",
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const k of keys) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
    try {
      const def = loadConfig();
      expect(def.defaultModel).toBe("gemini-helium");
      expect(def.escalationModel).toBe("gemini-helium");
      expect(def.thinkingLevel).toBe("MEDIUM");
      expect(def.cruiseThinkingLevel).toBe("LOW");
      expect(def.stepTimeoutMs).toBe(25_000);
      expect(def.adaptiveThinking).toBe(true);
      expect(def.recoveryThinkingLevel).toBe("HIGH");
      expect(def.fastDomModel).toBe("");
      expect(def.mediaResolution).toBe("MEDIUM");
      expect(def.maxScreenshotsInContext).toBe(16);
      expect(def.pruneKeepScreenshots).toBe(3);
      expect(def.maxDomSnapshotsInContext).toBe(14);
      expect(def.pruneKeepDomSnapshots).toBe(3);
      expect(def.maxStepsPerTask).toBe(100);
      expect(def.maxUsdPerTask).toBe(1.0);
      expect(def.maxConsecutiveStuckSteps).toBe(6);
      expect(def.warmSessionTtlMs).toBe(240_000);
      expect(def.allowEscalation).toBe(false);
      expect(def.verifyWithEscalationModel).toBe(false);
      expect(def.escalationThreshold).toBe(2);
      expect(shortModelName("gemini-3.5-flash-lite")).toBe("Flash-Lite");

      const highCfg = loadConfig({ thinkingLevel: "HIGH" });
      expect(highCfg.stepTimeoutMs).toBe(35_000);

      const lowCfg = loadConfig({ thinkingLevel: "LOW" });
      expect(lowCfg.stepTimeoutMs).toBe(18_000);

      const twoTier = loadConfig({
        defaultModel: "gemini-3.5-flash-lite",
        escalationModel: "gemini-helium",
        allowEscalation: true,
      });
      expect(twoTier.verifyWithEscalationModel).toBe(true);

      const neonCfg = loadConfig({ escalationModel: "gemini-4-neon" });
      expect(neonCfg.allowEscalation).toBe(false);
      expect(neonCfg.verifyWithEscalationModel).toBe(false);
    } finally {
      for (const k of keys) {
        const val = saved.get(k);
        if (val === undefined) delete process.env[k];
        else process.env[k] = val;
      }
    }
  });

  test("warns at $30, blocks at $35, and persists across instances", () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-budget-"));
    const usageFile = join(dir, "usage.json");
    try {
      const tracker = new BudgetTracker({
        filePath: usageFile,
        warnUsd: 30,
        limitUsd: 35,
      });

      const r1 = tracker.recordUsage("t1", "gemini-4-neon", {
        promptTokens: 10_000_000, // $30.00
        cachedTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
      });
      expect(r1.warning).toBe(true);
      expect(r1.blocked).toBe(false);
      expect(tracker.canSpend()).toBe(true);

      const r2 = tracker.recordUsage("t1", "gemini-4-neon", {
        promptTokens: 2_000_000, // +$6.00 -> $36.00
        cachedTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
      });
      expect(r2.blocked).toBe(true);
      expect(tracker.canSpend()).toBe(false);

      const reloaded = new BudgetTracker({
        filePath: usageFile,
        warnUsd: 30,
        limitUsd: 35,
      });
      expect(reloaded.getMonthlyUsd()).toBeCloseTo(36, 4);
      expect(reloaded.canSpend()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("safety", () => {
  test("Layer 1: read-only capabilities bypass approval without keyword regexes", () => {
    expect(
      evaluateActionSafety("dom_scroll_collect", {
        intent: "검색 결과를 아래로 2번 스크롤하며 게시글 수집",
      }).requiresApproval,
    ).toBe(false);
    expect(
      evaluateActionSafety("dom_wait_for", { intent: "결제 내역 로딩 대기" }).requiresApproval,
    ).toBe(false);
    expect(
      evaluateActionSafety("scroll", { intent: "아래로 스크롤" }).requiresApproval,
    ).toBe(false);
  });

  test("Layer 2: honors model-declared risk: irreversible with Korean risk_reason", () => {
    const res = evaluateActionSafety("dom_click", {
      intent: "확인 버튼 클릭",
      risk: "irreversible",
      risk_reason: "최종 감사 제출",
    });
    expect(res.requiresApproval).toBe(true);
    expect(res.source).toBe("model_risk");
    expect(res.reason).toBe("최종 감사 제출");
  });

  test("Layer 3: enforces mechanical credential, shell command, and protected domain guards", () => {
    const pwDom = evaluateActionSafety(
      "dom_fill",
      { value: "secret" },
      undefined,
      { domElementType: "password" },
    );
    expect(pwDom.requiresApproval).toBe(true);
    expect(pwDom.source).toBe("mechanical_credential");

    const pwAx = evaluateActionSafety(
      "type_text_at",
      { text: "secret" },
      { role: "AXSecureTextField", title: "Password", label: "", windowId: "1", available: true },
    );
    expect(pwAx.requiresApproval).toBe(true);
    expect(pwAx.source).toBe("mechanical_credential");

    const cmd = evaluateActionSafety("type_text_at", { text: "sudo rm -rf /tmp/foo" });
    expect(cmd.requiresApproval).toBe(true);
    expect(cmd.source).toBe("mechanical_command");

    const domProtected = evaluateActionSafety(
      "dom_click",
      { intent: "확인 클릭" },
      undefined,
      {
        currentUrl: "https://pay.bank.example.com/transfer",
        protectedDomains: ["bank.example.com"],
      },
    );
    expect(domProtected.requiresApproval).toBe(true);
    expect(domProtected.source).toBe("protected_domain");
  });

  test("eliminates natural-language keyword false positives", () => {
    const benign = [
      evaluateActionSafety("click_at", { intent: "검색 입력창 클릭" }),
      evaluateActionSafety("type_text_at", { intent: "오늘 할 일 입력", text: "장보기 목록 작성" }),
      evaluateActionSafety("dom_click", { intent: "결제 내역 조회" }),
      evaluateActionSafety("dom_click", { intent: "게시글 수집" }),
      evaluateActionSafety("dom_click", { intent: "게시판 이동" }),
      evaluateActionSafety("dom_click", { intent: "삭제된 항목 복구 보기" }),
      evaluateActionSafety("dom_fill", { intent: "비밀번호 관리자 리뷰 검색", value: "1password review" }),
    ];
    for (const r of benign) {
      expect(r.requiresApproval).toBe(false);
    }
  });

  test("handles Gemini safety_decision require_confirmation and regular flags", () => {
    const confirmEval = evaluateActionSafety("click", {
      x: 500,
      y: 500,
      intent: "버튼 클릭",
      safety_decision: {
        decision: "require_confirmation",
        explanation: "Potential sensitive click",
      },
    });
    expect(confirmEval.requiresApproval).toBe(true);
    expect(confirmEval.hasModelSafetyDecision).toBe(true);
    expect(confirmEval.reason).toContain("Potential sensitive click");

    const regularEval = evaluateActionSafety("click", {
      x: 500,
      y: 500,
      intent: "일반 클릭",
      safety_decision: { decision: "regular" },
    });
    expect(regularEval.requiresApproval).toBe(false);
    expect(regularEval.hasModelSafetyDecision).toBe(true);
  });

  test("acknowledges safety_decision with safety_acknowledgement='true' in functionResponse after approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-safety-ack-"));
    try {
      let capturedAck: unknown = undefined;
      let approvalSeen = false;
      const provider: ComputerUseProvider = {
        async nextStep(input) {
          if (input.step === 1) {
            return {
              actions: [
                {
                  id: "sd-call-1",
                  name: "click",
                  args: {
                    x: 400,
                    y: 400,
                    intent: "확인 클릭",
                    safety_decision: {
                      decision: "require_confirmation",
                      explanation: "confirm",
                    },
                  },
                },
              ],
              usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 20, thinkingTokens: 0 },
            };
          }
          const lastMsg = input.history[input.history.length - 1];
          const fr = lastMsg?.parts?.[0]?.functionResponse?.response as
            | Record<string, unknown>
            | undefined;
          capturedAck = fr?.safety_acknowledgement;
          return {
            actions: [],
            finalText: "완료",
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
          };
        },
      };

      const budget = new BudgetTracker({
        filePath: join(dir, "usage.json"),
        warnUsd: 30,
        limitUsd: 35,
      });
      const config = loadConfig({
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });

      const session = new TaskSession({
        config,
        provider,
        budget,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "ZmFrZQ==",
              frameHash: "h1",
              activeApp: "Test",
              windowId: "w1",
              screenWidth: 1440,
              screenHeight: 900,
            });
          } else if (msg.type === "request_approval") {
            approvalSeen = true;
            session.handleShellMessage({
              type: "approval_response",
              requestId: msg.requestId,
              approved: true,
            });
          } else if (msg.type === "execute_action") {
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            });
          }
        },
      });

      await session.startTask("sd-task-1", "안전 확인 테스트");
      expect(approvalSeen).toBe(true);
      expect(capturedAck).toBe("true");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("router", () => {
  test("escalates after 2 unchanged frames and recovers after 2 changed frames", () => {
    const router = new ModelRouter("gemini-helium", "gemini-4-neon");
    expect(router.getCurrentModel()).toBe("gemini-helium");

    expect(router.update({ frameChanged: false, axMismatch: false })).toBe("gemini-helium");
    expect(router.update({ frameChanged: false, axMismatch: false })).toBe("gemini-4-neon");

    expect(router.update({ frameChanged: true, axMismatch: false })).toBe("gemini-4-neon");
    expect(router.update({ frameChanged: true, axMismatch: false })).toBe("gemini-helium");
  });

  test("escalates immediately on AX window mismatch", () => {
    const router = new ModelRouter("gemini-helium", "gemini-4-neon");
    expect(router.update({ frameChanged: true, axMismatch: true })).toBe("gemini-4-neon");
  });

  test("never escalates to Neon when allowEscalation is false", () => {
    const router = new ModelRouter("gemini-helium", "gemini-4-neon", {
      allowEscalation: false,
      unchangedThreshold: 2,
    });
    expect(router.update({ frameChanged: false, axMismatch: false })).toBe("gemini-helium");
    expect(router.update({ frameChanged: false, axMismatch: false })).toBe("gemini-helium");
    expect(router.update({ frameChanged: false, axMismatch: true })).toBe("gemini-helium");
  });
});

describe("screenshot sliding window", () => {
  test("keeps only the most recent maxImages screenshots", () => {
    const history: Content[] = Array.from({ length: 6 }, (_, i) => ({
      role: "user",
      parts: [
        { text: `step ${i}` },
        { inlineData: { mimeType: "image/jpeg", data: `img-${i}` } },
      ],
    }));

    const pruned = pruneOldScreenshots(history, 4);
    const remainingImages = pruned.flatMap((c) =>
      (c.parts ?? []).filter((p) => p.inlineData?.mimeType?.startsWith("image/")),
    );
    expect(remainingImages.length).toBe(4);
    expect(remainingImages[0].inlineData?.data).toBe("img-2");
    expect(remainingImages[3].inlineData?.data).toBe("img-5");
  });

  test("preserves prefix untouched up to high-water mark then compacts to keepAfterPrune", () => {
    const history8: Content[] = Array.from({ length: 8 }, (_, i) => ({
      role: "user",
      parts: [
        { text: `step ${i}` },
        { inlineData: { mimeType: "image/png", data: `img-${i}` } },
      ],
    }));

    const untouched = pruneOldScreenshots(history8, 8, 2);
    expect(untouched).toBe(history8); // exact same reference -> prefix cache intact

    const history9: Content[] = [
      ...history8,
      {
        role: "user",
        parts: [
          { text: "step 8" },
          { inlineData: { mimeType: "image/png", data: "img-8" } },
        ],
      },
    ];
    const compacted = pruneOldScreenshots(history9, 8, 2);
    const remainingImages = compacted.flatMap((c) =>
      (c.parts ?? []).filter((p) => p.inlineData?.mimeType?.startsWith("image/")),
    );
    expect(remainingImages.length).toBe(2);
    expect(remainingImages[0].inlineData?.data).toBe("img-7");
    expect(remainingImages[1].inlineData?.data).toBe("img-8");
  });
});

describe("mock websocket integration", () => {
  test("runs full mock observe -> ax_inspect -> overlay_show -> execute_action -> task_finished flow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-ws-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      usageFilePath: join(dir, "usage.json"),
    });

    const receivedTypes: string[] = [];
    let frameCounter = 0;

    try {
      const healthRes = await fetch(`http://${srv.host}:${srv.port}/health`);
      const health = (await healthRes.json()) as {
        ok: boolean;
        mockMode: boolean;
        keepAwakeActive: boolean;
      };
      expect(health.ok).toBe(true);
      expect(health.mockMode).toBe(true);
      expect(health.keepAwakeActive).toBe(false);

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("Integration test timed out"));
        }, 5000);

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: "hello",
              screenWidth: 1440,
              screenHeight: 900,
              scaleFactor: 2,
            }),
          );
          ws.send(
            JSON.stringify({
              type: "start_task",
              taskId: "it-1",
              prompt: "메모장에 테스트 입력해줘",
            }),
          );
        };

        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data)) as CoreToShellMessage;
          receivedTypes.push(msg.type);

          if (msg.type === "capture_screenshot") {
            frameCounter += 1;
            ws.send(
              JSON.stringify({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "ZmFrZQ==",
                frameHash: `hash-${frameCounter}`,
                activeApp: "Notes",
                windowId: "win-1",
                screenWidth: 1440,
                screenHeight: 900,
              }),
            );
          } else if (msg.type === "ax_inspect") {
            ws.send(
              JSON.stringify({
                type: "ax_inspect_result",
                requestId: msg.requestId,
                role: "AXTextField",
                title: "노트",
                label: "",
                windowId: "win-1",
                available: true,
              }),
            );
          } else if (msg.type === "execute_action") {
            ws.send(
              JSON.stringify({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              }),
            );
          } else if (msg.type === "task_finished") {
            clearTimeout(timer);
            expect(msg.status).toBe("completed");
            expect(msg.steps).toBe(2);
            expect(msg.estimatedUsd).toBeGreaterThan(0);
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("WebSocket error"));
        };
      });

      expect(receivedTypes).toContain("capture_screenshot");
      expect(receivedTypes).toContain("ax_inspect");
      expect(receivedTypes).toContain("overlay_show");
      expect(receivedTypes).toContain("execute_action");
      expect(receivedTypes).toContain("overlay_clear");
      expect(receivedTypes).toContain("task_finished");
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("aborts in-flight task within <200ms on kill_switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-kill-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      usageFilePath: join(dir, "usage.json"),
    });

    try {
      const elapsedMs = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}`);
        let killSentAt = 0;

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: "hello",
              screenWidth: 1440,
              screenHeight: 900,
              scaleFactor: 2,
            }),
          );
          ws.send(
            JSON.stringify({
              type: "start_task",
              taskId: "kill-1",
              prompt: "긴 작업 테스트",
            }),
          );
        };

        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data)) as CoreToShellMessage;
          if (msg.type === "capture_screenshot" && killSentAt === 0) {
            // Do not reply to screenshot; send kill_switch immediately
            killSentAt = performance.now();
            ws.send(JSON.stringify({ type: "kill_switch", reason: "esc_double_tap" }));
          } else if (msg.type === "task_finished" && killSentAt > 0) {
            expect(msg.status).toBe("stopped");
            const delta = performance.now() - killSentAt;
            ws.close();
            resolve(delta);
          }
        };

        ws.onerror = () => reject(new Error("WebSocket error"));
      });

      expect(elapsedMs).toBeLessThan(200);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips ax_inspect completely when disableAX is true (--no-ax pure pixel mode)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-noax-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      disableAX: true,
      usageFilePath: join(dir, "usage.json"),
    });

    const receivedTypes: string[] = [];
    let frameCounter = 0;

    try {
      const healthRes = await fetch(`http://${srv.host}:${srv.port}/health`);
      const health = (await healthRes.json()) as { ok: boolean; disableAX: boolean };
      expect(health.ok).toBe(true);
      expect(health.disableAX).toBe(true);

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("no-ax integration test timed out"));
        }, 5000);

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: "hello",
              screenWidth: 1440,
              screenHeight: 900,
              scaleFactor: 2,
            }),
          );
          ws.send(
            JSON.stringify({
              type: "start_task",
              taskId: "noax-1",
              prompt: "순수 픽셀 캔버스 버튼 클릭",
            }),
          );
        };

        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data)) as CoreToShellMessage;
          receivedTypes.push(msg.type);

          if (msg.type === "capture_screenshot") {
            frameCounter += 1;
            ws.send(
              JSON.stringify({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "ZmFrZQ==",
                frameHash: `hash-noax-${frameCounter}`,
                activeApp: "Google Chrome",
                windowId: "win-bench",
                screenWidth: 1440,
                screenHeight: 900,
              }),
            );
          } else if (msg.type === "execute_action") {
            ws.send(
              JSON.stringify({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              }),
            );
          } else if (msg.type === "task_finished") {
            clearTimeout(timer);
            expect(msg.status).toBe("completed");
            expect(msg.steps).toBe(2);
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("WebSocket error"));
        };
      });

      expect(receivedTypes).not.toContain("ax_inspect");
      expect(receivedTypes).toContain("execute_action");
      expect(receivedTypes).toContain("task_finished");
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves precision benchmark HTML at GET /bench with all 3 tabs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-bench-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      usageFilePath: join(dir, "usage.json"),
    });

    try {
      const res = await fetch(`http://${srv.host}:${srv.port}/bench`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("오밀조밀 버튼");
      expect(html).toContain("순수 캔버스");
      expect(html).toContain("미니 엑셀");
      expect(html).toContain("그림 그리기");
      expect(html).toContain("복합 추론");
      expect(html).toContain("panel-reason");
      expect(html).toContain("reason-submit");
      expect(html).toContain("팀장 전결");
      expect(html).toContain("pure-canvas");
      expect(html).toContain("draw-canvas");
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runs mock drawing flow: overlay_draw -> drag -> draw_path -> completed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-draw-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      usageFilePath: join(dir, "usage.json"),
    });

    const receivedTypes: string[] = [];
    const receivedActions: string[] = [];
    let drawPathPoints = 0;
    let frameCounter = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("drawing integration test timed out"));
        }, 5000);

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: "hello",
              screenWidth: 1440,
              screenHeight: 900,
              scaleFactor: 2,
            }),
          );
          ws.send(
            JSON.stringify({
              type: "start_task",
              taskId: "draw-1",
              prompt: "캔버스에 집 그림 그려줘",
            }),
          );
        };

        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data)) as CoreToShellMessage;
          receivedTypes.push(msg.type);

          if (msg.type === "capture_screenshot") {
            frameCounter += 1;
            ws.send(
              JSON.stringify({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "ZmFrZQ==",
                frameHash: `hash-draw-${frameCounter}`,
                activeApp: "Google Chrome",
                windowId: "win-draw",
                screenWidth: 1440,
                screenHeight: 900,
              }),
            );
          } else if (msg.type === "ax_inspect") {
            ws.send(
              JSON.stringify({
                type: "ax_inspect_result",
                requestId: msg.requestId,
                role: "AXGroup",
                title: "",
                label: "",
                windowId: "win-draw",
                available: false,
              }),
            );
          } else if (msg.type === "execute_action") {
            receivedActions.push(msg.action);
            if (msg.action === "draw_path") {
              drawPathPoints = msg.params.path?.length ?? 0;
              expect(msg.params.path?.[0].x).toBeGreaterThan(0);
              expect(msg.params.path?.[0].y).toBeGreaterThan(0);
            }
            ws.send(
              JSON.stringify({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              }),
            );
          } else if (msg.type === "task_finished") {
            clearTimeout(timer);
            expect(msg.status).toBe("completed");
            expect(msg.steps).toBe(3);
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => {
          clearTimeout(timer);
          reject(new Error("WebSocket error"));
        };
      });

      expect(receivedTypes).toContain("overlay_draw");
      expect(receivedActions).toEqual(["drag", "draw_path"]);
      expect(drawPathPoints).toBe(3);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runs run_action_batch in 1 turn with only 2 screenshots total (initial + post-batch)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-batch-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      usageFilePath: join(dir, "usage.json"),
    });

    const executedActions: string[] = [];
    let screenshotCount = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("batch integration test timed out"));
        }, 5000);

        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "hello", screenWidth: 1440, screenHeight: 900, scaleFactor: 2 }));
          ws.send(JSON.stringify({ type: "start_task", taskId: "batch-1", prompt: "미니 엑셀 배치 입력" }));
        };

        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data)) as CoreToShellMessage;
          if (msg.type === "capture_screenshot") {
            screenshotCount += 1;
            ws.send(
              JSON.stringify({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "ZmFrZQ==",
                frameHash: `hash-batch-${screenshotCount}`,
                activeApp: "Google Chrome",
                windowId: "win-excel",
                screenWidth: 1440,
                screenHeight: 900,
              }),
            );
          } else if (msg.type === "ax_inspect") {
            ws.send(
              JSON.stringify({
                type: "ax_inspect_result",
                requestId: msg.requestId,
                role: "AXTextField",
                title: "셀",
                label: "",
                windowId: "win-excel",
                available: true,
              }),
            );
          } else if (msg.type === "execute_action") {
            executedActions.push(msg.action);
            ws.send(JSON.stringify({ type: "action_result", requestId: msg.requestId, ok: true }));
          } else if (msg.type === "task_finished") {
            clearTimeout(timer);
            expect(msg.status).toBe("completed");
            expect(msg.steps).toBe(3);
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => reject(new Error("WebSocket error"));
      });

      expect(executedActions).toEqual(["click", "type", "key_combo"]);
      expect(screenshotCount).toBe(2);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stops run_action_batch mid-batch when user rejects sensitive action approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-batch-safe-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      usageFilePath: join(dir, "usage.json"),
    });

    const executedActions: string[] = [];
    let approvalRequested = false;

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("batch safety test timed out"));
        }, 5000);

        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "hello", screenWidth: 1440, screenHeight: 900, scaleFactor: 2 }));
          ws.send(JSON.stringify({ type: "start_task", taskId: "batch-safe-1", prompt: "미니 엑셀 배치 결제" }));
        };

        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data)) as CoreToShellMessage;
          if (msg.type === "capture_screenshot") {
            ws.send(
              JSON.stringify({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "ZmFrZQ==",
                frameHash: "hash-safe-1",
                activeApp: "Google Chrome",
                windowId: "win-excel",
                screenWidth: 1440,
                screenHeight: 900,
              }),
            );
          } else if (msg.type === "ax_inspect") {
            ws.send(
              JSON.stringify({
                type: "ax_inspect_result",
                requestId: msg.requestId,
                role: "AXTextField",
                title: "셀",
                label: "",
                windowId: "win-excel",
                available: true,
              }),
            );
          } else if (msg.type === "request_approval") {
            approvalRequested = true;
            ws.send(JSON.stringify({ type: "approval_response", requestId: msg.requestId, approved: false }));
          } else if (msg.type === "execute_action") {
            executedActions.push(msg.action);
            ws.send(JSON.stringify({ type: "action_result", requestId: msg.requestId, ok: true }));
          } else if (msg.type === "task_finished") {
            clearTimeout(timer);
            expect(msg.status).toBe("stopped");
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => reject(new Error("WebSocket error"));
      });

      expect(approvalRequested).toBe(true);
      expect(executedActions).toEqual(["click"]);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("aborts run_action_batch immediately on AX stale_window_mismatch without executing actions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-batch-ax-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      usageFilePath: join(dir, "usage.json"),
    });

    const executedActions: string[] = [];
    let shotCount = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${srv.host}:${srv.port}`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("batch AX mismatch test timed out"));
        }, 5000);

        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "hello", screenWidth: 1440, screenHeight: 900, scaleFactor: 2 }));
          ws.send(JSON.stringify({ type: "start_task", taskId: "batch-ax-1", prompt: "미니 엑셀 배치 입력" }));
        };

        ws.onmessage = (event) => {
          const msg = JSON.parse(String(event.data)) as CoreToShellMessage;
          if (msg.type === "capture_screenshot") {
            shotCount += 1;
            ws.send(
              JSON.stringify({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "ZmFrZQ==",
                frameHash: `hash-ax-${shotCount}`,
                activeApp: "Google Chrome",
                windowId: "win-excel",
                screenWidth: 1440,
                screenHeight: 900,
              }),
            );
          } else if (msg.type === "ax_inspect") {
            // Different windowId triggers stale_window_mismatch
            ws.send(
              JSON.stringify({
                type: "ax_inspect_result",
                requestId: msg.requestId,
                role: "AXButton",
                title: "다른 창",
                label: "",
                windowId: "win-other-popup",
                available: true,
              }),
            );
          } else if (msg.type === "execute_action") {
            executedActions.push(msg.action);
            ws.send(JSON.stringify({ type: "action_result", requestId: msg.requestId, ok: true }));
          } else if (msg.type === "task_finished") {
            clearTimeout(timer);
            expect(msg.status).toBe("completed");
            expect(msg.steps).toBe(0);
            ws.close();
            resolve();
          }
        };

        ws.onerror = () => reject(new Error("WebSocket error"));
      });

      expect(executedActions).toEqual([]);
      expect(shotCount).toBe(2);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("escalates final completion check to escalationModel (verify gate) and lets it finish fixes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-verify-gate-"));
    try {
      const modelsCalled: string[] = [];
      let sawVerifyPrompt = false;
      let finishStatus = "";
      let finishSteps = 0;

      const provider: ComputerUseProvider = {
        async nextStep(input) {
          modelsCalled.push(input.model);
          if (input.step === 1) {
            return {
              actions: [{ id: "vg-1", name: "click", args: { x: 400, y: 300, intent: "첫 클릭" } }],
              usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 20, thinkingTokens: 0 },
            };
          }
          if (input.step === 2) {
            // Premature completion by Flash-Lite
            return {
              actions: [],
              finalText: "완료했다고 생각합니다.",
              usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 15, thinkingTokens: 0 },
            };
          }
          if (input.step === 3) {
            const lastText = input.history[input.history.length - 1]?.parts?.[0]?.text ?? "";
            sawVerifyPrompt = lastText.includes("[최종 검수 요청]");
            return {
              actions: [{ id: "vg-fix", name: "type", args: { text: "통과", intent: "누락된 값 보완" } }],
              usage: { promptTokens: 120, cachedTokens: 0, outputTokens: 20, thinkingTokens: 0 },
            };
          }
          return {
            actions: [],
            finalText: "최종 검수 통과",
            usage: { promptTokens: 120, cachedTokens: 0, outputTokens: 15, thinkingTokens: 0 },
          };
        },
      };

      const budget = new BudgetTracker({
        filePath: join(dir, "usage.json"),
        warnUsd: 30,
        limitUsd: 35,
      });
      const config = loadConfig({
        defaultModel: "gemini-3.5-flash-lite",
        escalationModel: "gemini-helium",
        allowEscalation: true,
        verifyWithEscalationModel: true,
        disableAX: true,
        mockMode: true,
        usageFilePath: join(dir, "usage.json"),
      });

      const session = new TaskSession({
        config,
        provider,
        budget,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "ZmFrZQ==",
              frameHash: `h-${modelsCalled.length}`,
              activeApp: "Test",
              windowId: "w1",
              screenWidth: 1440,
              screenHeight: 900,
            });
          } else if (msg.type === "execute_action") {
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            });
          } else if (msg.type === "task_finished") {
            finishStatus = msg.status;
            finishSteps = msg.steps;
          }
        },
      });

      await session.startTask("vg-task-1", "복합 작업 테스트");
      expect(sawVerifyPrompt).toBe(true);
      expect(modelsCalled).toEqual([
        "gemini-3.5-flash-lite",
        "gemini-3.5-flash-lite",
        "gemini-helium",
        "gemini-helium",
      ]);
      expect(finishStatus).toBe("completed");
      expect(finishSteps).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reuses warm history across consecutive same-app tasks and resets on app change or abort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-warm-"));
    try {
      const historyLens: number[] = [];
      let currentApp = "Google Chrome";

      const provider: ComputerUseProvider = {
        async nextStep(input) {
          historyLens.push(input.history.length);
          return {
            actions: [],
            finalText: "완료",
            usage: { promptTokens: 5000, cachedTokens: 4200, outputTokens: 20, thinkingTokens: 0 },
          };
        },
      };

      const budget = new BudgetTracker({
        filePath: join(dir, "usage.json"),
        warnUsd: 30,
        limitUsd: 35,
      });
      const config = loadConfig({
        defaultModel: "gemini-helium",
        escalationModel: "gemini-helium",
        allowEscalation: false,
        verifyWithEscalationModel: false,
        warmSessionTtlMs: 60_000,
        disableAX: true,
        mockMode: true,
        usageFilePath: join(dir, "usage.json"),
      });

      const session = new TaskSession({
        config,
        provider,
        budget,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "ZmFrZQ==",
              frameHash: `h-${historyLens.length}`,
              activeApp: currentApp,
              windowId: "w1",
              screenWidth: 1440,
              screenHeight: 900,
            });
          }
        },
      });

      await session.startTask("warm-1", "첫 작업");
      await session.startTask("warm-2", "같은 앱 후속 작업");
      currentApp = "Notes";
      await session.startTask("warm-3", "다른 앱 작업");
      session.abort("menu_stop");
      await session.startTask("warm-4", "중단 이후 작업");

      expect(historyLens[0]).toBe(1); // cold start
      expect(historyLens[1]).toBe(3); // warm carry-over: [t1 user, t1 model, t2 user]
      expect(historyLens[2]).toBe(1); // reset on app switch
      expect(historyLens[3]).toBe(1); // reset on abort
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("aborts with $0 API spend when screenshot activeApp is loginwindow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-lock-"));
    try {
      let providerCalls = 0;
      let finishStatus = "";
      let finishSummary = "";

      const provider: ComputerUseProvider = {
        async nextStep() {
          providerCalls += 1;
          return {
            actions: [],
            usage: { promptTokens: 1000, cachedTokens: 0, outputTokens: 20, thinkingTokens: 0 },
          };
        },
      };

      const budget = new BudgetTracker({
        filePath: join(dir, "usage.json"),
        warnUsd: 30,
        limitUsd: 35,
      });
      const config = loadConfig({
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });

      const session = new TaskSession({
        config,
        provider,
        budget,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "ZmFrZQ==",
              frameHash: "lock-hash",
              activeApp: "loginwindow",
              windowId: "lock",
              screenWidth: 2560,
              screenHeight: 1440,
            });
          } else if (msg.type === "task_finished") {
            finishStatus = msg.status;
            finishSummary = msg.summary;
          }
        },
      });

      await session.startTask("lock-1", "테스트 작업");
      expect(providerCalls).toBe(0);
      expect(finishStatus).toBe("stopped");
      expect(finishSummary).toContain("loginwindow");
      expect(budget.getMonthlyUsd()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stops cleanly mid-task when screen locks during execution without calling Gemini again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-mid-lock-"));
    try {
      let providerCalls = 0;
      let shotCount = 0;
      let finishStatus = "";
      let finishSummary = "";

      const provider: ComputerUseProvider = {
        async nextStep() {
          providerCalls += 1;
          return {
            actions: [{ id: "ml-1", name: "click", args: { x: 400, y: 300, intent: "클릭" } }],
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 20, thinkingTokens: 0 },
          };
        },
      };

      const budget = new BudgetTracker({
        filePath: join(dir, "usage.json"),
        warnUsd: 30,
        limitUsd: 35,
      });
      const config = loadConfig({
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });

      const session = new TaskSession({
        config,
        provider,
        budget,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            shotCount += 1;
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "ZmFrZQ==",
              frameHash: `ml-h-${shotCount}`,
              activeApp: shotCount === 1 ? "ego lite" : "loginwindow",
              windowId: shotCount === 1 ? "w1" : "lock",
              screenWidth: 1440,
              screenHeight: 900,
            });
          } else if (msg.type === "execute_action") {
            session.handleShellMessage({
              type: "action_result",
              requestId: msg.requestId,
              ok: true,
            });
          } else if (msg.type === "task_finished") {
            finishStatus = msg.status;
            finishSummary = msg.summary;
          }
        },
      });

      await session.startTask("mid-lock-1", "도중 잠금 테스트");
      expect(providerCalls).toBe(1);
      expect(finishStatus).toBe("stopped");
      expect(finishSummary).toContain("loginwindow");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("keep-awake guard", () => {
  test("reference-counts overlapping owners and releases cleanly via releaseAll", () => {
    let starts = 0;
    let stops = 0;
    const guard = new KeepAwakeGuard({
      backend: {
        start: () => { starts += 1; },
        stop: () => { stops += 1; },
      },
    });

    expect(guard.isActive()).toBe(false);
    guard.acquire("task:1");
    expect(guard.isActive()).toBe(true);
    expect(starts).toBe(1);
    expect(stops).toBe(0);

    guard.acquire("live:1");
    expect(starts).toBe(1);
    guard.release("task:1");
    expect(guard.isActive()).toBe(true);
    expect(stops).toBe(0);

    guard.release("live:1");
    expect(guard.isActive()).toBe(false);
    expect(stops).toBe(1);

    guard.acquire("task:2");
    guard.acquire("live:2");
    guard.releaseAll();
    expect(guard.isActive()).toBe(false);
    expect(starts).toBe(2);
    expect(stops).toBe(2);
  });

  test("TaskSession holds keep-awake during active execution and always releases in finally", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-awake-"));
    try {
      let starts = 0;
      let stops = 0;
      let activeDuringStep = false;
      const keepAwake = new KeepAwakeGuard({
        backend: {
          start: () => { starts += 1; },
          stop: () => { stops += 1; },
        },
      });

      const provider: ComputerUseProvider = {
        async nextStep() {
          activeDuringStep = keepAwake.isActive();
          return {
            actions: [],
            finalText: "완료",
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
          };
        },
      };

      const budget = new BudgetTracker({
        filePath: join(dir, "usage.json"),
        warnUsd: 30,
        limitUsd: 35,
      });
      const config = loadConfig({
        mockMode: true,
        disableAX: true,
        usageFilePath: join(dir, "usage.json"),
      });

      const session = new TaskSession({
        config,
        provider,
        budget,
        keepAwake,
        send: (msg) => {
          if (msg.type === "capture_screenshot") {
            session.handleShellMessage({
              type: "screenshot_result",
              requestId: msg.requestId,
              base64Jpeg: "ZmFrZQ==",
              frameHash: "h1",
              activeApp: "ego lite",
              windowId: "w1",
              screenWidth: 1440,
              screenHeight: 900,
            });
          }
        },
      });

      await session.startTask("awake-1", "테스트");
      expect(activeDuringStep).toBe(true);
      expect(keepAwake.isActive()).toBe(false);
      expect(starts).toBe(1);
      expect(stops).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("toggles keep-awake off and back on immediately while an owner is active", () => {
    let starts = 0;
    let stops = 0;
    const guard = new KeepAwakeGuard({
      enabled: true,
      backend: {
        start: () => { starts += 1; },
        stop: () => { stops += 1; },
      },
    });

    guard.acquire("task:1");
    expect(guard.isActive()).toBe(true);
    expect(starts).toBe(1);

    guard.setEnabled(false);
    expect(guard.isEnabled()).toBe(false);
    expect(guard.isActive()).toBe(false);
    expect(stops).toBe(1);

    guard.setEnabled(true);
    expect(guard.isEnabled()).toBe(true);
    expect(guard.isActive()).toBe(true);
    expect(starts).toBe(2);
  });

  test("exposes POST /settings to toggle keepAwakeEnabled and hybridDomEnabled live", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-settings-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: true,
      keepAwakeEnabled: true,
      hybridDomEnabled: true,
      usageFilePath: join(dir, "usage.json"),
    });
    try {
      const h1 = (await (await fetch(`http://${srv.host}:${srv.port}/health`)).json()) as {
        keepAwakeEnabled: boolean;
        hybridDomEnabled: boolean;
        hybridDomSpace: string;
      };
      expect(h1.keepAwakeEnabled).toBe(true);
      expect(h1.hybridDomEnabled).toBe(true);
      expect(h1.hybridDomSpace).toBe("auto");

      const s1 = (await (
        await fetch(`http://${srv.host}:${srv.port}/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            keepAwakeEnabled: false,
            hybridDomEnabled: false,
            hybridDomSpace: "my work space",
          }),
        })
      ).json()) as {
        ok: boolean;
        keepAwakeEnabled: boolean;
        hybridDomEnabled: boolean;
        hybridDomSpace: string;
      };
      expect(s1.ok).toBe(true);
      expect(s1.keepAwakeEnabled).toBe(false);
      expect(s1.hybridDomEnabled).toBe(false);
      expect(s1.hybridDomSpace).toBe("my work space");

      const h2 = (await (await fetch(`http://${srv.host}:${srv.port}/health`)).json()) as {
        keepAwakeEnabled: boolean;
        hybridDomEnabled: boolean;
        hybridDomSpace: string;
      };
      expect(h2.keepAwakeEnabled).toBe(false);
      expect(h2.hybridDomEnabled).toBe(false);
      expect(h2.hybridDomSpace).toBe("my work space");

      const s2 = (await (
        await fetch(`http://${srv.host}:${srv.port}/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hybridDomEnabled: true }),
        })
      ).json()) as { ok: boolean; hybridDomEnabled: boolean };
      expect(s2.ok).toBe(true);
      expect(s2.hybridDomEnabled).toBe(true);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("thinking level router", () => {
  test("stays at MEDIUM on progress, escalates to HIGH after 2 stuck frames, and recovers after 2 changed frames", () => {
    const tr = new ThinkingLevelRouter("MEDIUM", "HIGH", {
      enabled: true,
      unchangedThreshold: 2,
    });
    expect(tr.getCurrentLevel()).toBe("MEDIUM");
    expect(tr.isEscalated()).toBe(false);

    expect(tr.update({ frameChanged: true, axMismatch: false })).toEqual({
      level: "MEDIUM",
      changed: false,
      reason: null,
    });
    expect(tr.update({ frameChanged: false, axMismatch: false })).toEqual({
      level: "MEDIUM",
      changed: false,
      reason: null,
    });
    expect(tr.update({ frameChanged: false, axMismatch: false })).toEqual({
      level: "HIGH",
      changed: true,
      reason: "stuck_frames",
    });
    expect(tr.isEscalated()).toBe(true);

    // 1 changed frame stays HIGH
    expect(tr.update({ frameChanged: true, axMismatch: false })).toEqual({
      level: "HIGH",
      changed: false,
      reason: null,
    });
    // 2nd changed frame recovers to MEDIUM
    expect(tr.update({ frameChanged: true, axMismatch: false })).toEqual({
      level: "MEDIUM",
      changed: true,
      reason: "recovered",
    });
    expect(tr.isEscalated()).toBe(false);
  });

  test("escalates immediately on axMismatch, batchStoppedEarly, and escalateNow", () => {
    const tr = new ThinkingLevelRouter("MEDIUM", "HIGH", { enabled: true });
    expect(tr.update({ frameChanged: true, axMismatch: true })).toEqual({
      level: "HIGH",
      changed: true,
      reason: "ax_mismatch",
    });

    tr.reset();
    expect(
      tr.update({ frameChanged: true, axMismatch: false, batchStoppedEarly: true }),
    ).toEqual({
      level: "HIGH",
      changed: true,
      reason: "batch_stopped",
    });

    tr.reset();
    expect(tr.escalateNow("user_steer")).toBe("HIGH");
    expect(tr.getLastReason()).toBe("user_steer");
  });

  test("stays fixed when disabled and never downgrades when base is HIGH", () => {
    const disabled = new ThinkingLevelRouter("MEDIUM", "HIGH", { enabled: false });
    expect(disabled.update({ frameChanged: false, axMismatch: true })).toEqual({
      level: "MEDIUM",
      changed: false,
      reason: null,
    });
    expect(disabled.escalateNow("user_steer")).toBe("MEDIUM");

    const alreadyHigh = new ThinkingLevelRouter("HIGH", "LOW", { enabled: true });
    expect(alreadyHigh.update({ frameChanged: false, axMismatch: true })).toEqual({
      level: "HIGH",
      changed: false,
      reason: "ax_mismatch",
    });
    expect(alreadyHigh.update({ frameChanged: true, axMismatch: false }).level).toBe("HIGH");
    expect(alreadyHigh.update({ frameChanged: true, axMismatch: false }).level).toBe("HIGH");
  });

  test("supports 3-gear cruise MEDIUM -> LOW -> HIGH (stuck) -> MEDIUM (recovered)", () => {
    const tr = new ThinkingLevelRouter("MEDIUM", "HIGH", {
      enabled: true,
      unchangedThreshold: 2,
      cruiseLevel: "LOW",
    });
    expect(tr.getCurrentLevel()).toBe("MEDIUM");
    expect(tr.update({ frameChanged: true, axMismatch: false })).toEqual({
      level: "LOW",
      changed: true,
      reason: "cruise",
    });
    expect(tr.isEscalated()).toBe(false);

    expect(tr.update({ frameChanged: false, axMismatch: false }).level).toBe("LOW");
    expect(tr.update({ frameChanged: false, axMismatch: false })).toEqual({
      level: "HIGH",
      changed: true,
      reason: "stuck_frames",
    });
    expect(tr.isEscalated()).toBe(true);

    expect(tr.update({ frameChanged: true, axMismatch: false }).level).toBe("HIGH");
    expect(tr.update({ frameChanged: true, axMismatch: false })).toEqual({
      level: "MEDIUM",
      changed: true,
      reason: "recovered",
    });
  });

  test("TaskSession passes MEDIUM (25s) -> HIGH (35s) on stuck frames -> MEDIUM on recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-adaptive-"));
    try {
      const cfg = loadConfig({
        thinkingLevel: "MEDIUM",
        cruiseThinkingLevel: "MEDIUM",
        adaptiveThinking: true,
        recoveryThinkingLevel: "HIGH",
        stepTimeoutMs: 25_000,
        escalationThreshold: 2,
        disableAX: true,
        mockMode: true,
        warmSessionTtlMs: 0,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({
        filePath: cfg.usageFilePath,
        warnUsd: 30,
        limitUsd: 35,
      });

      const observed: Array<{ step: number; thinkingLevel?: string; timeoutMs?: number }> = [];
      const provider: ComputerUseProvider = {
        async nextStep(input) {
          observed.push({
            step: input.step,
            thinkingLevel: input.thinkingLevel,
            timeoutMs: input.timeoutMs,
          });
          if (input.step >= 6) {
            return {
              actions: [],
              finalText: "완료",
              usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
            };
          }
          return {
            actions: [{ id: `c-${input.step}`, name: "click", args: { x: 400, y: 400, intent: "클릭" } }],
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
          };
        },
      };

      const hashes = ["h0", "h0", "h0", "h1", "h2", "h3"];
      let shotIdx = 0;
      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider,
        budget,
        send: (msg: CoreToShellMessage) => {
          if (msg.type === "capture_screenshot") {
            const hash = hashes[Math.min(shotIdx, hashes.length - 1)];
            shotIdx += 1;
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "Test",
                windowId: "w1",
                frameHash: hash,
              });
            });
          } else if (msg.type === "execute_action") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              });
            });
          }
        },
      });

      await session.startTask("adapt-1", "적응형 사고 테스트");

      expect(observed).toEqual([
        { step: 1, thinkingLevel: "MEDIUM", timeoutMs: 25_000 },
        { step: 2, thinkingLevel: "MEDIUM", timeoutMs: 25_000 },
        { step: 3, thinkingLevel: "HIGH", timeoutMs: 35_000 },
        { step: 4, thinkingLevel: "HIGH", timeoutMs: 35_000 },
        { step: 5, thinkingLevel: "MEDIUM", timeoutMs: 25_000 },
        { step: 6, thinkingLevel: "MEDIUM", timeoutMs: 25_000 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("settings hot-reload & API key safety", () => {
  test("boots without API key, hot-reloads keys and budget limits via POST /settings, and never echoes raw keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-settings-key-"));
    const srv = startSoftdiveServer({
      port: 0,
      mockMode: false,
      apiKey: "",
      liveApiKey: "",
      usageFilePath: join(dir, "usage.json"),
    });
    const fakeMainKey = "TEST_MAIN_KEY_SECRET_9876";
    const fakeLiveKey = "TEST_LIVE_FREE_KEY_5432";

    try {
      const h1Text = await (await fetch(`http://${srv.host}:${srv.port}/health`)).text();
      const h1 = JSON.parse(h1Text) as { hasApiKey: boolean; hasSeparateLiveKey: boolean };
      expect(h1.hasApiKey).toBe(false);
      expect(h1.hasSeparateLiveKey).toBe(false);

      const sRes = await fetch(`http://${srv.host}:${srv.port}/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: fakeMainKey,
          liveApiKey: fakeLiveKey,
          warnUsd: 20,
          limitUsd: 40,
        }),
      });
      const sText = await sRes.text();
      expect(sText.includes(fakeMainKey)).toBe(false);
      expect(sText.includes(fakeLiveKey)).toBe(false);
      const sJson = JSON.parse(sText) as {
        ok: boolean;
        hasApiKey: boolean;
        hasSeparateLiveKey: boolean;
        liveFreeTier: boolean;
        warnUsd: number;
        limitUsd: number;
      };
      expect(sJson.ok).toBe(true);
      expect(sJson.hasApiKey).toBe(true);
      expect(sJson.hasSeparateLiveKey).toBe(true);
      expect(sJson.liveFreeTier).toBe(true);
      expect(sJson.warnUsd).toBe(20);
      expect(sJson.limitUsd).toBe(40);

      const h2Text = await (await fetch(`http://${srv.host}:${srv.port}/health`)).text();
      expect(h2Text.includes(fakeMainKey)).toBe(false);
      expect(h2Text.includes(fakeLiveKey)).toBe(false);
      const h2 = JSON.parse(h2Text) as { hasApiKey: boolean; liveFreeTier: boolean; warnUsd: number; limitUsd: number };
      expect(h2.hasApiKey).toBe(true);
      expect(h2.liveFreeTier).toBe(true);
      expect(h2.warnUsd).toBe(20);
      expect(h2.limitUsd).toBe(40);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("output token compression", () => {
  test("system instructions omit mandatory Korean intent and instruct silent OK completion", () => {
    for (const inst of [SOFTDIVE_SYSTEM_INSTRUCTION, SOFTDIVE_DOM_SYSTEM_INSTRUCTION]) {
      expect(inst).not.toContain("Always include a short Korean `intent`");
      expect(inst).toContain("Silent output:");
      expect(inst).toContain("finish with `OK` only");
      expect(inst).toContain("do NOT write prose");
    }
    expect(SOFTDIVE_DOM_SYSTEM_INSTRUCTION).toContain('risk: "irreversible"');
    expect(SOFTDIVE_DOM_SYSTEM_INSTRUCTION).toContain("risk_reason");
  });
});

describe("epoch compaction & renewable checkpoints", () => {
  test("compactVisionHistory leaves <=16 images untouched and compacts 17 images to 3 recent turns with valid alternation and steer notes", () => {
    const history: Content[] = [
      {
        role: "user",
        parts: [
          { text: "원래 목표" },
          { inlineData: { mimeType: "image/png", data: "IMG0" } },
        ],
      },
    ];
    for (let i = 1; i <= 15; i++) {
      history.push({
        role: "model",
        parts: [{ functionCall: { id: `c-${i}`, name: "click", args: { x: i, y: i } } }],
      });
      history.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              id: `c-${i}`,
              name: "click",
              response: { output: "ok" },
              parts: [{ inlineData: { mimeType: "image/png", data: `IMG${i}` } }],
            },
          },
        ],
      });
    }

    const untouched = compactVisionHistory(history, {
      maxImages: 16,
      keepImages: 3,
      prompt: "원래 목표",
      activeApp: "ego lite",
      step: 16,
      stepsDone: 15,
      steerNotes: ["초록색으로"],
    });
    expect(untouched.compacted).toBe(false);
    expect(untouched.beforeImages).toBe(16);
    expect(untouched.history).toBe(history);

    // Add 17th image
    history.push({
      role: "model",
      parts: [{ functionCall: { id: "c-16", name: "click", args: { x: 16, y: 16 } } }],
    });
    history.push({
      role: "user",
      parts: [
        {
          functionResponse: {
            id: "c-16",
            name: "click",
            response: { output: "ok" },
            parts: [{ inlineData: { mimeType: "image/png", data: "IMG16" } }],
          },
        },
      ],
    });

    const compacted = compactVisionHistory(history, {
      maxImages: 16,
      keepImages: 3,
      prompt: "원래 목표",
      activeApp: "ego lite",
      step: 17,
      stepsDone: 16,
      steerNotes: ["초록색으로"],
    });
    expect(compacted.compacted).toBe(true);
    expect(compacted.beforeImages).toBe(17);
    expect(compacted.afterImages).toBe(3);
    expect(compacted.history[0]?.role).toBe("user");
    const anchorText = compacted.history[0]?.parts?.[0]?.text ?? "";
    expect(anchorText).toContain("원래 목표");
    expect(anchorText).toContain("초록색으로");
    expect(anchorText).toContain("Epoch 압축");

    // Verify strict user/model alternation and preserved functionCall/functionResponse pair
    for (let i = 1; i < compacted.history.length; i++) {
      expect(compacted.history[i]?.role).not.toBe(compacted.history[i - 1]?.role);
    }
    const serialized = JSON.stringify(compacted.history);
    expect(serialized).toContain("IMG14");
    expect(serialized).toContain("IMG15");
    expect(serialized).toContain("IMG16");
    expect(serialized).not.toContain("IMG13");
  });

  test("compactDomHistory compacts >14 snapshots to 3 recent turns + executed intents ledger", () => {
    const domHistory: Content[] = [
      { role: "user", parts: [{ text: "snap-0" }] },
    ];
    for (let i = 1; i <= 14; i++) {
      domHistory.push({
        role: "model",
        parts: [{ functionCall: { id: `d-${i}`, name: "dom_act_batch", args: {} } }],
      });
      domHistory.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              id: `d-${i}`,
              name: "dom_act_batch",
              response: { snapshot: `snap-${i}` },
            },
          },
        ],
      });
    }
    expect(domHistory.filter((c) => c.role === "user").length).toBe(15);

    const compacted = compactDomHistory(domHistory, {
      maxSnapshots: 14,
      keepSnapshots: 3,
      prompt: "반복 작업",
      step: 15,
      executedIntents: ["행1 처리", "행2 처리"],
      steerNotes: [],
    });
    expect(compacted.compacted).toBe(true);
    expect(compacted.history[0]?.role).toBe("user");
    expect(compacted.history[0]?.parts?.[0]?.text).toContain("행2 처리");
    for (let i = 1; i < compacted.history.length; i++) {
      expect(compacted.history[i]?.role).not.toBe(compacted.history[i - 1]?.role);
    }
    const serialized = JSON.stringify(compacted.history);
    expect(serialized).toContain("snap-12");
    expect(serialized).toContain("snap-14");
    expect(serialized).not.toContain("snap-11");
  });

  test("renewable checkpoints pause on step/budget/stall limits, continue when approved via voice, and stop when rejected", async () => {
    const dir = mkdtempSync(join(tmpdir(), "softdive-checkpoint-"));
    try {
      const cfg = loadConfig({
        mockMode: true,
        disableAX: true,
        hybridDomEnabled: false,
        maxStepsPerTask: 2,
        maxUsdPerTask: 1.0,
        maxConsecutiveStuckSteps: 6,
        usageFilePath: join(dir, "usage.json"),
      });
      const budget = new BudgetTracker({ filePath: cfg.usageFilePath, warnUsd: 30, limitUsd: 35 });
      const approvals: Array<{ intent: string; reason: string }> = [];
      const statuses: string[] = [];
      let finishStatus = "";

      const provider: ComputerUseProvider = {
        async nextStep(input) {
          if (input.step <= 3) {
            return {
              actions: [{ id: `cp-${input.step}`, name: "click", args: { x: 400, y: 400 } }],
              usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
            };
          }
          return {
            actions: [],
            finalText: "OK",
            usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 5, thinkingTokens: 0 },
          };
        },
      };

      let frameSeq = 0;
      let session!: TaskSession;
      session = new TaskSession({
        config: cfg,
        provider,
        budget,
        send: (msg: CoreToShellMessage) => {
          if (msg.type === "status") {
            statuses.push(msg.state);
          } else if (msg.type === "capture_screenshot") {
            frameSeq += 1;
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "Notes",
                windowId: "w1",
                frameHash: `f-${frameSeq}`,
              });
            });
          } else if (msg.type === "execute_action") {
            queueMicrotask(() => {
              session.handleShellMessage({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              });
            });
          } else if (msg.type === "request_approval") {
            approvals.push({ intent: msg.intent, reason: msg.reason });
            queueMicrotask(() => {
              expect(session.resolveApprovalFromVoice(true)).toBe(true);
            });
          } else if (msg.type === "task_finished") {
            finishStatus = msg.status;
          }
        },
      });

      await session.startTask("cp-1", "체크포인트 연장 테스트");
      expect(approvals.length).toBe(1);
      expect(approvals[0]?.intent).toBe("작업 계속 진행할까요?");
      expect(approvals[0]?.reason).toContain("2스텝 도달");
      expect(finishStatus).toBe("completed");
      // Voice approval emits idle to dismiss approval card immediately before resuming running
      const waitingIdx = statuses.indexOf("waiting_approval");
      expect(waitingIdx).toBeGreaterThanOrEqual(0);
      expect(statuses[waitingIdx + 1]).toBe("idle");
      expect(statuses[waitingIdx + 2]).toBe("running");

      // Now verify stall checkpoint rejects cleanly
      const stallCfg = loadConfig({
        mockMode: true,
        disableAX: true,
        hybridDomEnabled: false,
        maxStepsPerTask: 10,
        maxUsdPerTask: 1.0,
        maxConsecutiveStuckSteps: 2,
        usageFilePath: join(dir, "usage-stall.json"),
      });
      const stallApprovals: string[] = [];
      let stallStatus = "";
      let stallSession!: TaskSession;
      stallSession = new TaskSession({
        config: stallCfg,
        provider: {
          async nextStep(input) {
            return {
              actions: [{ id: `st-${input.step}`, name: "click", args: { x: 400, y: 400 } }],
              usage: { promptTokens: 100, cachedTokens: 0, outputTokens: 10, thinkingTokens: 0 },
            };
          },
        },
        budget: new BudgetTracker({ filePath: stallCfg.usageFilePath, warnUsd: 30, limitUsd: 35 }),
        send: (msg: CoreToShellMessage) => {
          if (msg.type === "capture_screenshot") {
            queueMicrotask(() => {
              stallSession.handleShellMessage({
                type: "screenshot_result",
                requestId: msg.requestId,
                base64Jpeg: "AAAA",
                screenWidth: 1440,
                screenHeight: 900,
                activeApp: "Notes",
                windowId: "w1",
                frameHash: "SAME_HASH",
              });
            });
          } else if (msg.type === "execute_action") {
            queueMicrotask(() => {
              stallSession.handleShellMessage({
                type: "action_result",
                requestId: msg.requestId,
                ok: true,
              });
            });
          } else if (msg.type === "request_approval") {
            stallApprovals.push(msg.intent);
            queueMicrotask(() => {
              stallSession.resolveApprovalFromVoice(false);
            });
          } else if (msg.type === "task_finished") {
            stallStatus = msg.status;
          }
        },
      });
      await stallSession.startTask("stall-1", "정체 테스트");
      expect(stallApprovals).toEqual(["화면 변화가 없습니다. 계속할까요?"]);
      expect(stallStatus).toBe("stopped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
