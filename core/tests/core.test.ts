import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetTracker, calculateCostUsd } from "../src/budget.ts";
import { normalizedToScreen } from "../src/coordinates.ts";
import { pruneOldScreenshots } from "../src/gemini.ts";
import { startSoftdiveServer } from "../src/index.ts";
import type { CoreToShellMessage } from "../src/protocol.ts";
import { ModelRouter } from "../src/router.ts";
import { evaluateActionSafety } from "../src/safety.ts";
import type { Content } from "@google/genai";

describe("coordinates", () => {
  test("scales 0..1000 normalized grid to clamped macOS screen points", () => {
    expect(normalizedToScreen(0, 0, 1440, 900)).toEqual({ x: 0, y: 0 });
    expect(normalizedToScreen(500, 500, 1440, 900)).toEqual({ x: 720, y: 450 });
    expect(normalizedToScreen(1000, 1000, 1440, 900)).toEqual({ x: 1439, y: 899 });
    expect(normalizedToScreen(-50, 1200, 1920, 1080)).toEqual({ x: 0, y: 1079 });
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
  test("flags sensitive Korean and English actions", () => {
    expect(
      evaluateActionSafety("click_at", { intent: "최종 결제 버튼 클릭" }).requiresApproval,
    ).toBe(true);
    expect(
      evaluateActionSafety("click_at", { intent: "파일 영구 삭제" }).requiresApproval,
    ).toBe(true);
    expect(
      evaluateActionSafety("type_text_at", { text: "sudo rm -rf /tmp/foo" }).requiresApproval,
    ).toBe(true);
    expect(
      evaluateActionSafety("click_at", {
        intent: "확인 버튼",
      }, {
        role: "AXButton",
        title: "Send Email",
        label: "",
        windowId: "123",
        available: true,
      }).requiresApproval,
    ).toBe(true);
  });

  test("allows benign navigation and typing actions", () => {
    expect(
      evaluateActionSafety("click_at", { intent: "검색 입력창 클릭" }).requiresApproval,
    ).toBe(false);
    expect(
      evaluateActionSafety("type_text_at", {
        intent: "오늘 할 일 입력",
        text: "장보기 목록 작성",
      }).requiresApproval,
    ).toBe(false);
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
      const health = (await healthRes.json()) as { ok: boolean; mockMode: boolean };
      expect(health.ok).toBe(true);
      expect(health.mockMode).toBe(true);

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
});
