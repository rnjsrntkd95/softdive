import type { Content, Part } from "@google/genai";
import type { KeepAwakeGuard } from "./awake.ts";
import {
  axTreeFingerprint,
  displayHoldingMost,
  findAxTarget,
  withoutStackedMenuItems,
  type AxTargetResult,
} from "./ax-target.ts";
import { BudgetTracker } from "./budget.ts";
import {
  computeDomFingerprint,
  formatDomSnapshotForPrompt,
  isVisualCanvasPrompt,
  shouldAutoCreateDomSpace,
  type DomAction,
  type DomBridge,
  type DomMatchRole,
} from "./dom.ts";
import {
  SOFTDIVE_ACP_DIRECT_SYSTEM_PROMPT,
  type ActionProviderId,
  type ProviderSelection,
  type ReasoningEffort,
} from "./cli-runner.ts";
import type { AcpLiveSession } from "./acp-client.ts";
import {
  defaultStepTimeoutForThinking,
  shortModelName,
  type SoftdiveConfig,
} from "./config.ts";
import { normalizedToScreen } from "./coordinates.ts";
import {
  compactDomHistory,
  compactVisionHistory,
  toPartMediaResolution,
  type ComputerUseProvider,
  type PlannedAction,
} from "./gemini.ts";
import { ensurePngBase64 } from "./image.ts";
import type {
  AXElementInfo,
  AXTreeElement,
  ActionParams,
  ActionType,
  CoreToShellMessage,
  DisplayInfo,
  KillReason,
  OverlayShape,
  Point2D,
  ShellToCoreMessage,
} from "./protocol.ts";
import { ModelRouter, ThinkingLevelRouter } from "./router.ts";
import { evaluateActionSafety, hasSafetyDecision } from "./safety.ts";

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface TaskEvent {
  type: "started" | "finished" | "stopped" | "error";
  taskId: string;
  summary: string;
}

export type TaskQueueMode = "queue" | "replace";

export interface TaskContextEntry {
  taskId: string;
  prompt: string;
  actions: string[];
  result: string;
  status: "completed" | "stopped" | "error";
  finishedAt: number;
}

const MAX_RECENT_TASKS = 5;

function truncateInline(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
}

const RAW_ACTION_NAMES = new Set([
  "click",
  "double_click",
  "right_click",
  "move",
  "drag",
  "draw_path",
  "type",
  "key_combo",
  "scroll",
  "open",
  "wait",
]);

function describeMcpActionCaption(
  action: string,
  intent?: string,
  lang: "en" | "ko" = "ko",
): string {
  const cleanIntent = (intent ?? "").trim();
  if (cleanIntent && !RAW_ACTION_NAMES.has(cleanIntent)) {
    return truncateInline(cleanIntent, 44);
  }
  const en = lang === "en";
  switch (action) {
    case "click":
      return en ? "Clicking" : "클릭 중";
    case "double_click":
      return en ? "Double-clicking" : "더블 클릭 중";
    case "right_click":
      return en ? "Right-clicking" : "우클릭 중";
    case "drag":
      return en ? "Dragging" : "드래그 중";
    case "draw_path":
      return en ? "Drawing path" : "선 그리는 중";
    case "type":
      return en ? "Typing text" : "텍스트 입력 중";
    case "key_combo":
      return en ? "Pressing shortcut" : "단축키 입력 중";
    case "scroll":
      return en ? "Scrolling" : "스크롤 중";
    case "move":
      return en ? "Moving cursor" : "커서 이동 중";
    case "open":
      return en ? "Opening" : "여는 중";
    case "wait":
      return en ? "Waiting" : "잠시 대기 중";
    default:
      return en ? "Controlling screen" : "화면 조작 중";
  }
}

export type AcpDirectTurn =
  | {
      kind: "done";
      summary: string;
      annotate?: Array<Record<string, unknown>>;
      display?: number;
    }
  | {
      kind: "actions";
      actions: Array<Record<string, unknown>>;
      display?: number;
      skipScreenshot?: boolean;
      annotate?: Array<Record<string, unknown>>;
    }
  | {
      kind: "observe";
      preferDom?: boolean;
      display?: number;
    }
  | {
      kind: "dom";
      mode: "snapshot" | "act";
      actions?: DomAction[];
      risk?: string;
      riskReason?: string;
    }
  | {
      kind: "annotate";
      shapes: Array<Record<string, unknown>>;
      display?: number;
      done?: boolean;
      summary?: string;
    }
  | {
      kind: "plain_done";
      summary: string;
    }
  | {
      kind: "invalid";
      raw: string;
    };

function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

export function parseAcpDirectTurn(rawText: string): AcpDirectTurn {
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1]!.trim();
  }
  if (!cleaned) {
    return { kind: "done", summary: "완료되었습니다." };
  }
  if (!cleaned.includes("{")) {
    return { kind: "plain_done", summary: cleaned };
  }
  const candidate = extractFirstJsonObject(cleaned);
  if (!candidate) {
    return { kind: "invalid", raw: rawText };
  }
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(candidate);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "invalid", raw: rawText };
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    return { kind: "invalid", raw: rawText };
  }

  const display = typeof obj.display === "number" ? obj.display : undefined;
  const annotateArr = Array.isArray(obj.annotate)
    ? (obj.annotate.filter((s) => s && typeof s === "object") as Array<Record<string, unknown>>)
    : undefined;

  if (Array.isArray(obj.actions) && obj.actions.length > 0) {
    return {
      kind: "actions",
      actions: obj.actions.filter((a) => a && typeof a === "object") as Array<Record<string, unknown>>,
      display,
      skipScreenshot: Boolean(obj.skip_screenshot ?? obj.skipScreenshot),
      ...(annotateArr && annotateArr.length > 0 ? { annotate: annotateArr } : {}),
    };
  }

  if (obj.observe && typeof obj.observe === "object") {
    const obs = obj.observe as Record<string, unknown>;
    return {
      kind: "observe",
      preferDom: Boolean(obs.preferDom),
      display: typeof obs.display === "number" ? obs.display : display,
    };
  }
  if (obj.observe === true) {
    return { kind: "observe", display };
  }

  if (obj.dom && typeof obj.dom === "object") {
    const dom = obj.dom as Record<string, unknown>;
    const mode =
      dom.mode === "act" && Array.isArray(dom.actions) && dom.actions.length > 0
        ? "act"
        : "snapshot";
    return {
      kind: "dom",
      mode,
      actions: Array.isArray(dom.actions) ? (dom.actions as DomAction[]) : undefined,
      risk: typeof dom.risk === "string" ? dom.risk : undefined,
      riskReason: typeof dom.risk_reason === "string" ? dom.risk_reason : undefined,
    };
  }

  if (annotateArr && annotateArr.length > 0) {
    return {
      kind: "annotate",
      shapes: annotateArr,
      display,
      done: Boolean(obj.done),
      summary: typeof obj.summary === "string" ? obj.summary.trim() : undefined,
    };
  }

  if (obj.done === true || typeof obj.summary === "string") {
    return {
      kind: "done",
      summary: typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "완료되었습니다.",
      display,
    };
  }

  return { kind: "invalid", raw: rawText };
}

export function buildCliTaskPrompt(opts: {
  originalPrompt: string;
  recentContext?: string;
  executedActions?: string[];
  steeringInstructions?: string[];
  escalationReason?: string;
}): string {
  const parts: string[] = [opts.originalPrompt];
  if (opts.recentContext?.trim()) {
    parts.push("", opts.recentContext.trim());
  }
  if (opts.escalationReason?.trim()) {
    parts.push("", `[상위 모델 승급 사유] ${opts.escalationReason.trim()}`);
  }
  const actions = (opts.executedActions ?? []).slice(-8);
  if (actions.length > 0) {
    parts.push("[이전 단계 실행 내역 — 중복 실행 금지]");
    actions.forEach((item, idx) => {
      parts.push(`${idx + 1}. ${item}`);
    });
  }
  const steers = (opts.steeringInstructions ?? []).filter((s) => s.trim().length > 0);
  if (steers.length > 0) {
    parts.push("[사용자 실시간 수정 지시 — 현재 요청에 우선 반영]");
    steers.forEach((item, idx) => {
      parts.push(`${idx + 1}. ${item.trim()}`);
    });
  }
  if (opts.escalationReason?.trim() || actions.length > 0 || steers.length > 0) {
    parts.push(
      "먼저 현재 화면(screen_observe 또는 browser_dom_act snapshot)을 확인한 뒤, 중복 동작 없이 남은 작업만 이어서 완료하세요.",
    );
  }
  return parts.join("\n");
}

class ScreenLockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScreenLockedError";
  }
}

function countImagesInHistory(history: Content[]): number {
  let count = 0;
  for (const content of history) {
    for (const part of content?.parts ?? []) {
      if (part.inlineData?.mimeType?.startsWith("image/")) count += 1;
      for (const frPart of part.functionResponse?.parts ?? []) {
        if (frPart?.inlineData?.mimeType?.startsWith("image/")) count += 1;
      }
    }
  }
  return count;
}

function formatCachePct(promptTokens: number, cachedTokens: number): string {
  if (promptTokens <= 0) return "0%";
  return `${Math.round((cachedTokens / promptTokens) * 100)}%`;
}

export function normalizeShellKeyCombo(raw: string): string {
  return raw
    .split("+")
    .map((part) => {
      const trimmed = part.trim();
      const lower = trimmed.toLowerCase();
      if (lower === "arrowleft" || lower === "left_arrow" || lower === "leftarrow") {
        return "Left";
      }
      if (lower === "arrowright" || lower === "right_arrow" || lower === "rightarrow") {
        return "Right";
      }
      if (lower === "arrowdown" || lower === "down_arrow" || lower === "downarrow") {
        return "Down";
      }
      if (lower === "arrowup" || lower === "up_arrow" || lower === "uparrow") {
        return "Up";
      }
      if (lower === "back_space") return "Backspace";
      if (lower === "spacebar") return "Space";
      return trimmed;
    })
    .filter((tok) => tok.length > 0)
    .join("+");
}

interface AxTree {
  appName: string;
  windowTitle: string;
  elements: AXTreeElement[];
  truncated: boolean;
  available: boolean;
}

interface DomActResponse {
  ok: boolean;
  error?: string;
  summary?: string;
  collectedText?: string;
  domText?: string;
  base64Jpeg?: string;
  steeringNote?: string;
}

const AX_TREE_MAX_ELEMENTS = 150;
// The title changes before the new page has drawn its content.
const NEW_PAGE_STABLE_MS = 500;
const SCREEN_CHANGING_OPS = new Set<DomAction["op"]>(["click", "select", "press", "goto"]);

export class TaskSession {
  private readonly config: SoftdiveConfig;
  private readonly provider: ComputerUseProvider;
  private readonly budget: BudgetTracker;
  private readonly send: (msg: CoreToShellMessage) => void;
  private readonly keepAwake?: KeepAwakeGuard;
  private readonly domBridge?: DomBridge;
  private readonly isHybridDomEnabled: () => boolean;
  private readonly getUiLanguage: () => "en" | "ko";
  private readonly getActiveActionSelection?: () => ProviderSelection;
  private readonly runAcpDirectTask?: (opts: {
    taskId: string;
    model: string;
    effort: ReasoningEffort;
    signal: AbortSignal;
  }) => Promise<{ session: AcpLiveSession; modelLabel: string; cleanup: () => void }>;
  private readonly runExternalTask?: (opts: {
    taskId: string;
    provider: ActionProviderId;
    model: string;
    effort: ReasoningEffort;
    prompt: string;
    initialScreenshotBase64?: string;
    signal: AbortSignal;
  }) => Promise<{ summary: string; modelLabel: string }>;
  private readonly postActionSettleMs: number;
  private readonly postActionRetryMs: number;
  private readonly userYieldIdleMs: number;
  private userYieldUntil = 0;
  private userYieldNotified = false;
  private userYieldOccurredSinceLastCapture = false;
  private externalAbortController: AbortController | null = null;
  private cliMcpState: {
    lastFrameHash: string;
    lastCapturedFrameHash: string;
    lastDomFp: string;
    unchangedCount: number;
    failedCount: number;
    executedActions: string[];
    steeredApproval: boolean;
    deliveredSteers: string[];
    hasAnnotations: boolean;
  } | null = null;
  private preCapturedFrame: {
    frame: Extract<ShellToCoreMessage, { type: "screenshot_result" }>;
    capturedAt: number;
  } | null = null;
  private onTaskEvent?: (evt: TaskEvent) => void;

  private router: ModelRouter;
  private thinkingRouter: ThinkingLevelRouter;
  private activeTaskId: string | null = null;
  private activePrompt: string | null = null;
  private pendingSteering: string[] = [];
  private recentTasks: TaskContextEntry[] = [];
  private taskQueue: Array<{ taskId: string; prompt: string }> = [];
  private activeTaskPromise: Promise<void> | null = null;
  private replacingCurrentTask = false;
  private inFlightMcpOps = new Set<Promise<unknown>>();
  private warmHistory: Content[] = [];
  private warmHistoryUpdatedAt = 0;
  private warmHistoryApp = "";
  private lastShot: {
    base64Jpeg: string;
    activeApp: string;
    screenWidth: number;
    screenHeight: number;
    capturedAt: number;
  } | null = null;
  private aborted = false;
  private abortReason: KillReason | null = null;
  private requestCounter = 0;

  private screenWidth = 1440;
  private screenHeight = 900;
  private activeDisplay: DisplayInfo = {
    index: 1,
    width: 1440,
    height: 900,
    originX: 0,
    originY: 0,
    isMain: true,
  };
  private knownDisplays: DisplayInfo[] = [];

  private pendingScreenshots = new Map<
    string,
    PendingRequest<Extract<ShellToCoreMessage, { type: "screenshot_result" }>>
  >();
  private pendingAX = new Map<
    string,
    PendingRequest<Extract<ShellToCoreMessage, { type: "ax_inspect_result" }>>
  >();
  private pendingAXTree = new Map<
    string,
    PendingRequest<Extract<ShellToCoreMessage, { type: "ax_tree_result" }>>
  >();
  private shownAxTree: AxTree | null = null;
  private pendingActions = new Map<
    string,
    PendingRequest<Extract<ShellToCoreMessage, { type: "action_result" }>>
  >();
  private pendingApprovals = new Map<
    string,
    PendingRequest<Extract<ShellToCoreMessage, { type: "approval_response" }>>
  >();
  private activeApproval: {
    requestId: string;
    intent: string;
    reason: string;
    actionSummary: string;
  } | null = null;

  constructor(options: {
    config: SoftdiveConfig;
    provider: ComputerUseProvider;
    budget: BudgetTracker;
    send: (msg: CoreToShellMessage) => void;
    keepAwake?: KeepAwakeGuard;
    domBridge?: DomBridge;
    isHybridDomEnabled?: () => boolean;
    getUiLanguage?: () => "en" | "ko";
    getActiveActionSelection?: () => ProviderSelection;
    runAcpDirectTask?: (opts: {
      taskId: string;
      model: string;
      effort: ReasoningEffort;
      signal: AbortSignal;
    }) => Promise<{ session: AcpLiveSession; modelLabel: string; cleanup: () => void }>;
    runExternalTask?: (opts: {
      taskId: string;
      provider: ActionProviderId;
      model: string;
      effort: ReasoningEffort;
      prompt: string;
      initialScreenshotBase64?: string;
      signal: AbortSignal;
    }) => Promise<{ summary: string; modelLabel: string }>;
    postActionSettleMs?: number;
    postActionRetryMs?: number;
    userYieldIdleMs?: number;
    onTaskEvent?: (evt: TaskEvent) => void;
  }) {
    this.config = options.config;
    this.provider = options.provider;
    this.budget = options.budget;
    this.send = options.send;
    this.keepAwake = options.keepAwake;
    this.domBridge = options.domBridge;
    this.isHybridDomEnabled =
      options.isHybridDomEnabled ?? (() => this.config.hybridDomEnabled);
    this.getUiLanguage = options.getUiLanguage ?? (() => "ko");
    this.getActiveActionSelection = options.getActiveActionSelection;
    this.runAcpDirectTask = options.runAcpDirectTask;
    this.runExternalTask = options.runExternalTask;
    this.postActionSettleMs = options.postActionSettleMs ?? 150;
    this.postActionRetryMs = options.postActionRetryMs ?? 220;
    this.userYieldIdleMs = options.userYieldIdleMs ?? 1_500;
    this.onTaskEvent = options.onTaskEvent;
    this.router = new ModelRouter(
      this.config.defaultModel,
      this.config.escalationModel,
      {
        allowEscalation: this.config.allowEscalation,
        unchangedThreshold: this.config.escalationThreshold,
      },
    );
    this.thinkingRouter = new ThinkingLevelRouter(
      this.config.thinkingLevel,
      this.config.recoveryThinkingLevel,
      {
        enabled: this.config.adaptiveThinking,
        unchangedThreshold: this.config.escalationThreshold,
        cruiseLevel: this.config.cruiseThinkingLevel,
      },
    );
  }

  public setTaskEventListener(listener?: (evt: TaskEvent) => void): void {
    this.onTaskEvent = listener;
  }

  private isEn(): boolean {
    return this.getUiLanguage() === "en";
  }

  private t(en: string, ko: string): string {
    return this.isEn() ? en : ko;
  }

  public isRunning(): boolean {
    return this.activeTaskId !== null;
  }

  public getPendingApproval() {
    return this.activeApproval;
  }

  public resolveApprovalFromVoice(approved: boolean): boolean {
    const active = this.activeApproval;
    if (!active) return false;
    if (approved) {
      // Clear waiting_approval card immediately in Softdive.app without Swift rebuild
      this.emitStatus("idle", this.router.getCurrentModel(), 0, "음성 승인됨");
    }
    this.handleShellMessage({
      type: "approval_response",
      requestId: active.requestId,
      approved,
    });
    return true;
  }

  public getActiveTaskInfo(): { taskId: string; prompt: string } | null {
    if (!this.activeTaskId || !this.activePrompt) return null;
    return { taskId: this.activeTaskId, prompt: this.activePrompt };
  }

  public getScreenSize(): { width: number; height: number } {
    return { width: this.screenWidth, height: this.screenHeight };
  }

  public getQueuedTasks(): Array<{ taskId: string; prompt: string }> {
    return this.taskQueue.map((item) => ({ ...item }));
  }

  public getQueuedCount(): number {
    return this.taskQueue.length;
  }

  public getRecentTasks(): TaskContextEntry[] {
    return this.recentTasks.map((entry) => ({
      ...entry,
      actions: [...entry.actions],
    }));
  }

  private recordRecentTask(entry: Omit<TaskContextEntry, "finishedAt">): void {
    const cleanPrompt = truncateInline(entry.prompt, 120);
    if (!cleanPrompt) return;
    const cleanActions = entry.actions
      .map((a) => truncateInline(a, 60))
      .filter((a) => a.length > 0)
      .slice(-5);
    const cleanResult = truncateInline(entry.result, 140);
    this.recentTasks.push({
      taskId: entry.taskId,
      prompt: cleanPrompt,
      actions: cleanActions,
      result: cleanResult,
      status: entry.status,
      finishedAt: Date.now(),
    });
    if (this.recentTasks.length > MAX_RECENT_TASKS) {
      this.recentTasks = this.recentTasks.slice(-MAX_RECENT_TASKS);
    }
  }

  public formatRecentTasksForCli(): string {
    if (this.recentTasks.length === 0) return "";
    const statusLabel: Record<TaskContextEntry["status"], string> = {
      completed: "완료",
      stopped: "중단",
      error: "오류",
    };
    const lines = [
      "[참고: 최근 작업 (현재 요청과 화면이 항상 우선이며, 명시적 요청 없이 이전 작업을 임의로 재개·반복하지 말 것)]",
    ];
    this.recentTasks.forEach((entry, idx) => {
      const actionPart = entry.actions.length > 0
        ? ` | 동작: ${entry.actions.join(", ")}`
        : "";
      const resultPart = entry.result ? ` | 결과: ${entry.result}` : "";
      lines.push(
        `${idx + 1}. [${statusLabel[entry.status]}] ${entry.prompt}${actionPart}${resultPart}`,
      );
    });
    return lines.join("\n");
  }

  public formatRecentTasksForLive(): string {
    if (this.recentTasks.length === 0) return "";
    const statusLabel: Record<TaskContextEntry["status"], string> = {
      completed: "완료",
      stopped: "중단",
      error: "오류",
    };
    const lines = [
      "[참고: 최근 작업 (사용자가 \"아까 그거\", \"방금 찾은 것\" 등을 말할 때만 참고. 관련 없는 새 요청에는 섞지 말 것)]",
    ];
    this.recentTasks.forEach((entry, idx) => {
      const resultPart = entry.result ? ` -> ${entry.result}` : "";
      lines.push(
        `${idx + 1}. ${entry.prompt} (${statusLabel[entry.status]})${resultPart}`,
      );
    });
    return lines.join("\n");
  }

  private trackMcpOp<T>(fn: () => Promise<T>): Promise<T> {
    const p = fn();
    this.inFlightMcpOps.add(p);
    void p.finally(() => {
      this.inFlightMcpOps.delete(p);
    });
    return p;
  }

  private async waitForInFlightMcpOps(): Promise<void> {
    while (this.inFlightMcpOps.size > 0) {
      const pending = Array.from(this.inFlightMcpOps);
      await Promise.allSettled(pending);
    }
  }

  private drainPendingSteeringNote(): string | undefined {
    if (this.pendingSteering.length === 0) return undefined;
    const notes = this.pendingSteering.splice(0, this.pendingSteering.length);
    if (this.cliMcpState) {
      this.cliMcpState.deliveredSteers.push(...notes);
      this.cliMcpState.unchangedCount = 0;
      this.cliMcpState.failedCount = 0;
    }
    this.emitStatus(
      "running",
      this.router.getCurrentModel(),
      this.cliMcpState?.executedActions.length ?? 0,
      "실시간 지시 반영 중",
    );
    const lines = notes.map((n) => `- ${n}`).join("\n");
    return `[사용자 실시간 수정 지시 — 최우선 반영]\n${lines}\n이미 실행된 동작은 반복하지 말고, 방금 확인한 현재 화면에서 바로 새 지시대로 이어서 진행하세요.`;
  }

  public steerTask(instruction: string): boolean {
    const trimmed = instruction.trim();
    if (!this.isRunning() || !trimmed) return false;
    this.pendingSteering.push(trimmed);
    const activeApproval = this.activeApproval;
    if (activeApproval) {
      if (this.cliMcpState) {
        this.cliMcpState.steeredApproval = true;
      }
      this.handleShellMessage({
        type: "approval_response",
        requestId: activeApproval.requestId,
        approved: false,
      });
      this.emitStatus("idle", this.router.getCurrentModel(), 0, "지시 변경으로 이전 승인 취소");
      this.emitStatus(
        "running",
        this.router.getCurrentModel(),
        0,
        `실시간 지시 반영: ${trimmed}`,
      );
    } else {
      this.emitStatus(
        "running",
        this.router.getCurrentModel(),
        0,
        `실시간 지시 반영 예정: ${trimmed}`,
      );
    }
    return true;
  }

  public drawOverlay(shapes: OverlayShape[]): void {
    this.send({ type: "overlay_draw", shapes });
  }

  public async captureFrameForLive(): Promise<{
    base64Jpeg: string;
    activeApp: string;
    screenWidth: number;
    screenHeight: number;
  } | null> {
    if (this.lastShot && Date.now() - this.lastShot.capturedAt < 900) {
      return {
        base64Jpeg: this.lastShot.base64Jpeg,
        activeApp: this.lastShot.activeApp,
        screenWidth: this.lastShot.screenWidth,
        screenHeight: this.lastShot.screenHeight,
      };
    }
    if (this.aborted) return null;
    try {
      const requestId = this.nextRequestId("live");
      const promise = this.waitForResponse(
        this.pendingScreenshots,
        requestId,
        4_000,
        "live_screenshot_result",
      );
      this.send({ type: "capture_screenshot", requestId });
      const res = await promise;
      this.updateScreenInfo(res.screenWidth, res.screenHeight);
      if (!res.base64Jpeg) return null;
      this.lastShot = {
        base64Jpeg: res.base64Jpeg,
        activeApp: res.activeApp,
        screenWidth: res.screenWidth,
        screenHeight: res.screenHeight,
        capturedAt: Date.now(),
      };
      return {
        base64Jpeg: res.base64Jpeg,
        activeApp: res.activeApp,
        screenWidth: res.screenWidth,
        screenHeight: res.screenHeight,
      };
    } catch {
      return null;
    }
  }

  public updateScreenInfo(width: number, height: number): void {
    if (width > 0 && height > 0) {
      this.screenWidth = width;
      this.screenHeight = height;
    }
  }

  public emitStatus(
    state: "idle" | "running" | "waiting_approval" | "stopped" | "error",
    model: string,
    step: number,
    message: string,
  ): void {
    this.send({
      type: "status",
      state,
      model,
      step,
      monthlyUsd: this.budget.getMonthlyUsd(),
      warnUsd: this.config.warnUsd,
      limitUsd: this.config.limitUsd,
      message,
    });
  }

  public handleShellMessage(msg: ShellToCoreMessage): void {
    switch (msg.type) {
      case "hello":
        this.updateScreenInfo(msg.screenWidth, msg.screenHeight);
        this.emitStatus(
          this.isRunning() ? "running" : "idle",
          this.router.getCurrentModel(),
          0,
          this.config.mockMode ? "Mock 모드로 연결됨" : "준비 완료",
        );
        break;
      case "start_task":
        void this.startTask(msg.taskId, msg.prompt);
        break;
      case "screenshot_result":
        this.resolvePending(this.pendingScreenshots, msg.requestId, msg);
        break;
      case "pre_capture_frame":
        if (msg.base64Jpeg && msg.activeApp.toLowerCase() !== "loginwindow") {
          this.preCapturedFrame = {
            frame: {
              type: "screenshot_result",
              requestId: "pre-capture",
              base64Jpeg: msg.base64Jpeg,
              frameHash: msg.frameHash,
              activeApp: msg.activeApp,
              windowId: msg.windowId,
              screenWidth: msg.screenWidth,
              screenHeight: msg.screenHeight,
              displayIndex: msg.displayIndex,
              originX: msg.originX,
              originY: msg.originY,
              displays: msg.displays,
            },
            capturedAt: Date.now(),
          };
        }
        break;
      case "ax_inspect_result":
        this.resolvePending(this.pendingAX, msg.requestId, msg);
        break;
      case "ax_tree_result":
        this.resolvePending(this.pendingAXTree, msg.requestId, msg);
        break;
      case "action_result":
        this.resolvePending(this.pendingActions, msg.requestId, msg);
        break;
      case "approval_response":
        this.resolvePending(this.pendingApprovals, msg.requestId, msg);
        break;
      case "kill_switch":
        this.abort(msg.reason);
        break;
      case "user_input_activity":
        if (this.activeTaskId !== null && !this.aborted && !this.activeApproval) {
          this.noteUserInputYield();
        }
        break;
    }
  }

  private noteUserInputYield(): void {
    this.userYieldUntil = Date.now() + this.userYieldIdleMs;
    this.userYieldOccurredSinceLastCapture = true;
    if (!this.userYieldNotified) {
      this.userYieldNotified = true;
      this.emitStatus(
        "running",
        this.router.getCurrentModel(),
        this.cliMcpState?.executedActions.length ?? 0,
        this.t("Waiting for your input", "사용자 입력 대기 중"),
      );
    }
  }

  private resetUserInputYield(): void {
    this.userYieldUntil = 0;
    this.userYieldNotified = false;
    this.userYieldOccurredSinceLastCapture = false;
  }

  private async waitForUserInputYield(): Promise<boolean> {
    if (!this.userYieldOccurredSinceLastCapture && Date.now() >= this.userYieldUntil) {
      return false;
    }
    while (Date.now() < this.userYieldUntil) {
      if (this.aborted || this.pendingSteering.length > 0) {
        this.userYieldUntil = 0;
        this.userYieldNotified = false;
        return true;
      }
      const sleepMs = Math.min(80, Math.max(20, this.userYieldUntil - Date.now()));
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
    this.userYieldNotified = false;
    return true;
  }

  public clearWarmHistory(): void {
    this.warmHistory = [];
    this.warmHistoryUpdatedAt = 0;
    this.warmHistoryApp = "";
  }

  private abortCurrentTaskOnly(reason: KillReason): void {
    this.replacingCurrentTask = true;
    this.aborted = true;
    this.abortReason = reason;
    this.resetUserInputYield();
    this.externalAbortController?.abort();
    this.externalAbortController = null;
    this.clearWarmHistory();

    const err = new Error(`Replaced by new task: ${reason}`);
    this.rejectAll(this.pendingScreenshots, err);
    this.rejectAll(this.pendingAX, err);
    this.rejectAll(this.pendingAXTree, err);
    this.rejectAll(this.pendingActions, err);
    this.rejectAll(this.pendingApprovals, err);
    this.send({ type: "overlay_clear" });
  }

  public abort(reason: KillReason): void {
    this.taskQueue = [];
    this.replacingCurrentTask = false;
    this.aborted = true;
    this.abortReason = reason;
    this.resetUserInputYield();
    this.externalAbortController?.abort();
    this.externalAbortController = null;
    this.clearWarmHistory();

    const err = new Error(`Aborted by kill switch: ${reason}`);
    this.rejectAll(this.pendingScreenshots, err);
    this.rejectAll(this.pendingAX, err);
    this.rejectAll(this.pendingAXTree, err);
    this.rejectAll(this.pendingActions, err);
    this.rejectAll(this.pendingApprovals, err);

    this.send({ type: "overlay_clear" });
    this.emitStatus(
      "stopped",
      this.router.getCurrentModel(),
      0,
      `즉시 중단됨 (${reason})`,
    );
  }

  private nextRequestId(prefix: string): string {
    this.requestCounter += 1;
    return `${prefix}-${Date.now()}-${this.requestCounter}`;
  }

  private resolvePending<T>(
    map: Map<string, PendingRequest<T>>,
    requestId: string,
    value: T,
  ): void {
    const entry = map.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    map.delete(requestId);
    entry.resolve(value);
  }

  private rejectAll<T>(map: Map<string, PendingRequest<T>>, err: Error): void {
    for (const [id, entry] of map.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      map.delete(id);
    }
  }

  private waitForResponse<T>(
    map: Map<string, PendingRequest<T>>,
    requestId: string,
    timeoutMs: number,
    timeoutLabel: string,
  ): Promise<T> {
    if (this.aborted) {
      return Promise.reject(
        new Error(`Aborted by kill switch: ${this.abortReason ?? "menu_stop"}`),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        map.delete(requestId);
        reject(new Error(`Timeout waiting for ${timeoutLabel}`));
      }, timeoutMs);
      map.set(requestId, { resolve, reject, timer });
    });
  }

  private consumePreCapturedScreenshot(maxAgeMs = 2_500) {
    const cached = this.preCapturedFrame;
    this.preCapturedFrame = null;
    if (!cached) return null;
    if (Date.now() - cached.capturedAt > maxAgeMs) return null;
    const res = cached.frame;
    this.updateScreenInfo(res.screenWidth, res.screenHeight);
    if (Array.isArray(res.displays) && res.displays.length > 0) {
      this.knownDisplays = res.displays;
    }
    const idx = typeof res.displayIndex === "number" ? res.displayIndex : this.activeDisplay.index;
    const matched = this.knownDisplays.find((d) => d.index === idx);
    this.activeDisplay = {
      index: idx,
      width: res.screenWidth > 0 ? res.screenWidth : matched?.width ?? this.screenWidth,
      height: res.screenHeight > 0 ? res.screenHeight : matched?.height ?? this.screenHeight,
      originX: typeof res.originX === "number" ? res.originX : matched?.originX ?? 0,
      originY: typeof res.originY === "number" ? res.originY : matched?.originY ?? 0,
      isMain: matched ? matched.isMain : idx === 1,
    };
    this.lastShot = {
      base64Jpeg: res.base64Jpeg,
      activeApp: res.activeApp,
      screenWidth: res.screenWidth,
      screenHeight: res.screenHeight,
      capturedAt: cached.capturedAt,
    };
    console.log(`[Softdive] pre-capture-hit age=${Date.now() - cached.capturedAt}ms app="${res.activeApp}"`);
    return res;
  }

  private async captureScreenshot(display?: number | "focused_window", timeoutMs = 15_000) {
    const requestId = this.nextRequestId("shot");
    const promise = this.waitForResponse(
      this.pendingScreenshots,
      requestId,
      timeoutMs,
      "screenshot_result",
    );
    this.send({
      type: "capture_screenshot",
      requestId,
      ...(typeof display === "number" ? { display } : {}),
      ...(display === "focused_window" ? { followFocusedWindow: true } : {}),
    });
    const res = await promise;
    this.updateScreenInfo(res.screenWidth, res.screenHeight);
    if (Array.isArray(res.displays) && res.displays.length > 0) {
      this.knownDisplays = res.displays;
    }
    const idx =
      typeof res.displayIndex === "number"
        ? res.displayIndex
        : typeof display === "number"
          ? display
          : this.activeDisplay.index;
    const matched = this.knownDisplays.find((d) => d.index === idx);
    this.activeDisplay = {
      index: idx,
      width: res.screenWidth > 0 ? res.screenWidth : matched?.width ?? this.screenWidth,
      height: res.screenHeight > 0 ? res.screenHeight : matched?.height ?? this.screenHeight,
      originX: typeof res.originX === "number" ? res.originX : matched?.originX ?? 0,
      originY: typeof res.originY === "number" ? res.originY : matched?.originY ?? 0,
      isMain: matched ? matched.isMain : idx === 1,
    };
    if (res.activeApp.toLowerCase() === "loginwindow") {
      throw new ScreenLockedError(
        "화면 잠금(loginwindow)이 감지되어 작업을 안전하게 중단했습니다.",
      );
    }
    if (res.base64Jpeg) {
      this.lastShot = {
        base64Jpeg: res.base64Jpeg,
        activeApp: res.activeApp,
        screenWidth: res.screenWidth,
        screenHeight: res.screenHeight,
        capturedAt: Date.now(),
      };
    }
    return res;
  }

  private async inspectAX(x: number, y: number): Promise<AXElementInfo> {
    const requestId = this.nextRequestId("ax");
    const promise = this.waitForResponse(
      this.pendingAX,
      requestId,
      5_000,
      "ax_inspect_result",
    );
    this.send({ type: "ax_inspect", requestId, x, y });
    const res = await promise;
    return {
      role: res.role,
      title: res.title,
      label: res.label,
      windowId: res.windowId,
      available: res.available,
    };
  }

  private async captureAxTree(maxElements = AX_TREE_MAX_ELEMENTS): Promise<AxTree> {
    try {
      const requestId = this.nextRequestId("axtree");
      const promise = this.waitForResponse(this.pendingAXTree, requestId, 1_500, "ax_tree_result");
      this.send({ type: "ax_tree", requestId, maxElements });
      const { appName, windowTitle, elements, truncated, available } = await promise;
      return { appName, windowTitle, elements: withoutStackedMenuItems(elements), truncated, available };
    } catch {
      return { appName: "", windowTitle: "", elements: [], truncated: false, available: false };
    }
  }

  private async frontmostAppName(): Promise<string> {
    const { appName } = await this.captureAxTree(0);
    return appName || this.lastShot?.activeApp || "";
  }

  private async waitForUiToSettle(
    before: AxTree | null,
    expectNewTitle: boolean,
    maxMs?: number,
  ): Promise<AxTree> {
    const startedAt = Date.now();
    let previous = "";
    let stableSince = startedAt;
    while (true) {
      await this.waitSettle(this.postActionSettleMs);
      const tree = await this.captureAxTree();
      const now = Date.now();
      const fingerprint = axTreeFingerprint(tree.windowTitle, tree.elements);
      if (fingerprint !== previous) {
        previous = fingerprint;
        stableSince = now;
      }
      const isNewPage = before !== null && tree.windowTitle !== before.windowTitle;
      const isWaitingForPage = expectNewTitle && before !== null && !isNewPage;
      const stableMs = now - stableSince;
      const isSettled = isNewPage ? stableMs >= NEW_PAGE_STABLE_MS : stableMs > 0;
      const limitMs = maxMs ?? (expectNewTitle || isNewPage ? 3_000 : 900);
      if (!tree.available || (isSettled && !isWaitingForPage) || now - startedAt >= limitMs) return tree;
      if (this.aborted || this.pendingSteering.length > 0) return tree;
    }
  }

  private presentAxTree(tree: AxTree): string {
    this.shownAxTree = tree;
    const { originX, originY, width, height } = this.activeDisplay;
    const title = tree.windowTitle
      ? `[UI Tree] ${tree.appName} — ${tree.windowTitle}`
      : `[UI Tree] ${tree.appName}`;
    const home = displayHoldingMost(tree.elements, this.knownDisplays);
    const isElsewhere = home !== undefined && home.index !== this.activeDisplay.index;
    const header = isElsewhere
      ? `${title} (this window is on display ${home.index}, not on the attached display ${this.activeDisplay.index})`
      : title;
    const lines = [header, `## Interactive Elements (${tree.elements.length}), positions in 0..1000`];
    for (const el of tree.elements) {
      const parts: string[] = [`${el.ref} ${el.role}`];
      if (el.title) parts.push(`"${el.title}"`);
      if (el.value) parts.push(`val="${el.value}"`);
      if (el.enabled === false) parts.push("(disabled)");
      const nx = Math.round(((el.x - originX) / width) * 1000);
      const ny = Math.round(((el.y - originY) / height) * 1000);
      if (nx >= 0 && nx <= 1000 && ny >= 0 && ny <= 1000) parts.push(`(${nx}, ${ny})`);
      lines.push(parts.join(" "));
    }
    if (tree.truncated) {
      lines.push("(list truncated; anything missing here may still be visible on screen)");
    }
    return lines.join("\n");
  }

  private async locateAxTarget(action: DomAction, timeoutMs: number): Promise<AxTargetResult> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const tree = await this.captureAxTree();
      if (this.shownAxTree && action.ref && tree.available && tree.appName !== this.shownAxTree.appName) {
        return { kind: "missing", reason: `front app changed to ${tree.appName}` };
      }
      const result = findAxTarget(action, this.shownAxTree?.elements ?? [], tree.elements);
      if (result.kind !== "missing" || Date.now() >= deadline || this.aborted || this.pendingSteering.length > 0) {
        return result;
      }
      await this.waitSettle(120);
    }
  }

  private isBrowserAppName(appName: string): boolean {
    const low = appName.toLowerCase();
    return (
      low.includes("chrome") ||
      low.includes("safari") ||
      low.includes("brave") ||
      low.includes("arc") ||
      low.includes("edge") ||
      low.includes("firefox") ||
      low.includes("whale") ||
      low.includes("vivaldi")
    );
  }

  private async requestApproval(
    intent: string,
    reason: string,
    actionSummary: string,
  ): Promise<boolean> {
    const requestId = this.nextRequestId("approve");
    this.activeApproval = { requestId, intent, reason, actionSummary };
    console.log(
      `[Softdive] approval-wait req=${requestId} reason=${JSON.stringify(reason)} intent=${JSON.stringify(intent)}`,
    );
    const promise = this.waitForResponse(
      this.pendingApprovals,
      requestId,
      120_000,
      "approval_response",
    );
    this.send({
      type: "request_approval",
      requestId,
      intent,
      reason,
      actionSummary,
    });
    try {
      const res = await promise;
      console.log(
        `[Softdive] approval-done req=${requestId} approved=${res.approved}`,
      );
      return res.approved;
    } finally {
      if (this.activeApproval?.requestId === requestId) {
        this.activeApproval = null;
      }
    }
  }

  private async executeAction(action: ActionType, params: ActionParams) {
    const requestId = this.nextRequestId("act");
    const promise = this.waitForResponse(
      this.pendingActions,
      requestId,
      15_000,
      "action_result",
    );
    this.send({ type: "execute_action", requestId, action, params });
    return await promise;
  }

  private mapPlannedAction(
    planned: PlannedAction,
    width: number,
    height: number,
    offsetX = 0,
    offsetY = 0,
  ): { action: ActionType; params: ActionParams; hasCoords: boolean } {
    const args = planned.args ?? {};
    const intent =
      typeof args.intent === "string" && args.intent.trim().length > 0
        ? args.intent.trim()
        : planned.name;

    const toGlobal = (nx: number, ny: number): Point2D => {
      const local = normalizedToScreen(nx, ny, width, height);
      return { x: local.x + offsetX, y: local.y + offsetY };
    };

    const rawX =
      typeof args.x === "number"
        ? args.x
        : typeof args.start_x === "number"
          ? args.start_x
          : undefined;
    const rawY =
      typeof args.y === "number"
        ? args.y
        : typeof args.start_y === "number"
          ? args.start_y
          : undefined;
    const hasCoords = rawX !== undefined && rawY !== undefined;
    const point = hasCoords ? toGlobal(rawX, rawY) : undefined;

    switch (planned.name) {
      case "click":
      case "click_at":
      case "left_click":
        return {
          action:
            args.button === "right"
              ? "right_click"
              : args.clicks === 2
                ? "double_click"
                : "click",
          params: { x: point?.x, y: point?.y, intent },
          hasCoords,
        };
      case "double_click":
      case "double_click_at":
        return {
          action: "double_click",
          params: { x: point?.x, y: point?.y, intent },
          hasCoords,
        };
      case "right_click":
      case "right_click_at":
        return {
          action: "right_click",
          params: { x: point?.x, y: point?.y, intent },
          hasCoords,
        };
      case "move":
      case "hover_at":
      case "move_cursor":
        return {
          action: "move",
          params: { x: point?.x, y: point?.y, intent },
          hasCoords,
        };
      case "drag":
      case "drag_and_drop": {
        const rawEndX =
          typeof args.end_x === "number"
            ? args.end_x
            : typeof args.destination_x === "number"
              ? args.destination_x
              : undefined;
        const rawEndY =
          typeof args.end_y === "number"
            ? args.end_y
            : typeof args.destination_y === "number"
              ? args.destination_y
              : undefined;
        const endPoint =
          rawEndX !== undefined && rawEndY !== undefined
            ? toGlobal(rawEndX, rawEndY)
            : undefined;
        return {
          action: "drag",
          params: {
            x: point?.x,
            y: point?.y,
            endX: endPoint?.x,
            endY: endPoint?.y,
            intent,
          },
          hasCoords,
        };
      }
      case "draw_path": {
        const rawPoints = Array.isArray(args.points)
          ? args.points
          : Array.isArray(args.path)
            ? args.path
            : [];
        const path: Point2D[] = [];
        for (const item of rawPoints) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as Record<string, unknown>).x === "number" &&
            typeof (item as Record<string, unknown>).y === "number"
          ) {
            path.push(
              toGlobal(
                (item as { x: number }).x,
                (item as { y: number }).y,
              ),
            );
          }
        }
        const first = path[0];
        return {
          action: "draw_path",
          params: {
            x: first?.x,
            y: first?.y,
            path,
            intent,
          },
          hasCoords: Boolean(first),
        };
      }
      case "type":
      case "type_text_at":
        return {
          action: "type",
          params: {
            x: point?.x,
            y: point?.y,
            text: typeof args.text === "string" ? args.text : "",
            clearBeforeTyping: Boolean(args.clear_before_typing),
            pressEnter: Boolean(args.press_enter),
            intent,
          },
          hasCoords,
        };
      case "key_combo":
      case "key_combination":
      case "press_key":
      case "key": {
        const keysStr = Array.isArray(args.keys)
          ? args.keys.filter((k): k is string => typeof k === "string").join("+")
          : typeof args.keys === "string"
            ? args.keys
            : typeof args.key === "string"
              ? args.key
              : "";
        return {
          action: "key_combo",
          params: {
            keys: normalizeShellKeyCombo(keysStr),
            intent,
          },
          hasCoords: false,
        };
      }
      case "scroll":
      case "scroll_at":
      case "scroll_document":
        return {
          action: "scroll",
          params: {
            x: point?.x,
            y: point?.y,
            direction:
              args.direction === "up" ||
              args.direction === "down" ||
              args.direction === "left" ||
              args.direction === "right"
                ? args.direction
                : "down",
            magnitude:
              typeof args.magnitude_in_pixels === "number"
                ? args.magnitude_in_pixels
                : typeof args.magnitude === "number"
                  ? args.magnitude
                  : 300,
            intent,
          },
          hasCoords,
        };
      case "open":
        return {
          action: "open",
          params: {
            app: typeof args.app === "string" ? args.app : undefined,
            url: typeof args.url === "string" ? args.url : undefined,
            intent,
          },
          hasCoords: false,
        };
      case "wait":
      case "wait_5_seconds":
      default: {
        const rawDuration =
          planned.name === "wait_5_seconds"
            ? 5000
            : typeof args.duration_ms === "number" && Number.isFinite(args.duration_ms)
              ? args.duration_ms
              : typeof args.durationMs === "number" && Number.isFinite(args.durationMs)
                ? args.durationMs
                : 500;
        const durationMs = Math.max(50, Math.min(5000, Math.round(rawDuration)));
        return {
          action: "wait",
          params: { durationMs, intent },
          hasCoords: false,
        };
      }
    }
  }

  public enqueueOrStartTask(
    taskId: string,
    prompt: string,
    mode: TaskQueueMode = "queue",
  ): {
    action: "started" | "queued" | "replaced";
    queuedCount: number;
    done: Promise<void>;
  } {
    if (!this.isRunning() && !this.activeTaskPromise) {
      this.taskQueue.push({ taskId, prompt });
      const done = this.ensureQueueDrain();
      return { action: "started", queuedCount: this.taskQueue.length, done };
    }
    if (mode === "replace") {
      this.taskQueue.unshift({ taskId, prompt });
      this.abortCurrentTaskOnly("menu_stop");
      const done = this.ensureQueueDrain();
      return { action: "replaced", queuedCount: this.taskQueue.length, done };
    }
    this.taskQueue.push({ taskId, prompt });
    const done = this.ensureQueueDrain();
    return { action: "queued", queuedCount: this.taskQueue.length, done };
  }

  private ensureQueueDrain(): Promise<void> {
    if (this.activeTaskPromise) return this.activeTaskPromise;
    const drainPromise = (async () => {
      try {
        while (this.taskQueue.length > 0) {
          const next = this.taskQueue.shift()!;
          this.replacingCurrentTask = false;
          await this.executeSingleTask(next.taskId, next.prompt);
        }
      } finally {
        this.replacingCurrentTask = false;
        this.activeTaskPromise = null;
      }
    })();
    this.activeTaskPromise = drainPromise;
    return drainPromise;
  }

  public async startTask(
    taskId: string,
    prompt: string,
    mode: TaskQueueMode = "queue",
  ): Promise<void> {
    await this.enqueueOrStartTask(taskId, prompt, mode).done;
  }

  private async executeSingleTask(taskId: string, prompt: string): Promise<void> {
    if (!this.budget.canSpend()) {
      this.emitStatus(
        "error",
        this.config.defaultModel,
        0,
        `월 예산 상한($${this.config.limitUsd.toFixed(2)}) 도달로 실행 차단됨`,
      );
      this.send({
        type: "task_finished",
        taskId,
        status: "blocked_budget",
        summary: `월 누적 비용($${this.budget.getMonthlyUsd().toFixed(2)})이 상한($${this.config.limitUsd.toFixed(2)})에 도달했습니다.`,
        steps: 0,
        estimatedUsd: 0,
      });
      return;
    }

    const activeSelection = this.getActiveActionSelection?.();
    if (!this.config.mockMode && activeSelection && (this.runAcpDirectTask || this.runExternalTask)) {
      await this.startExternalCliTask(taskId, prompt, activeSelection);
      return;
    }

    this.activeTaskId = taskId;
    this.activePrompt = prompt;
    this.pendingSteering = [];
    this.aborted = false;
    this.abortReason = null;
    this.resetUserInputYield();
    this.router.reset();
    this.thinkingRouter.reset();
    this.keepAwake?.acquire(`task:${taskId}`);
    this.onTaskEvent?.({ type: "started", taskId, summary: prompt });

    let history: Content[] = [];
    let stepsDone = 0;
    let verifiedByEscalation = false;
    const appliedSteers: string[] = [];
    let stepLimit = this.config.maxStepsPerTask;
    let nextTaskUsdCheckpoint = this.config.maxUsdPerTask;
    let consecutiveStuckSteps = 0;

    try {
      console.log(`[Softdive] start task=${taskId} prompt="${prompt}"`);
      let currentShot = await this.captureScreenshot();
      console.log(
        `[Softdive] shot app="${currentShot.activeApp}" size=${currentShot.screenWidth}x${currentShot.screenHeight} b64len=${currentShot.base64Jpeg.length} hash=${currentShot.frameHash}`,
      );
      if (!currentShot.base64Jpeg) {
        throw new Error(
          "화면 캡처 실패(base64 비어 있음): 시스템 설정 → 개인정보 보호 및 보안 → 화면 및 시스템 오디오 녹음에서 Softdive 권한을 허용해 주세요.",
        );
      }

      let domHandoffNote = "";
      if (
        this.isHybridDomEnabled() &&
        this.domBridge &&
        this.provider.nextDomStep &&
        !isVisualCanvasPrompt(prompt) &&
        (await this.domBridge.isAvailable(currentShot.activeApp))
      ) {
        const domOutcome = await this.runDomFirstLoop(
          taskId,
          prompt,
          currentShot.activeApp,
        );
        if (domOutcome.status === "handled") {
          return;
        }
        console.log(
          `[Softdive] dom-fallback -> vision executed=${domOutcome.executedIntents.length}${domOutcome.reason ? ` reason=${JSON.stringify(domOutcome.reason)}` : ""}`,
        );
        // Never reuse warm history from an earlier unrelated task when falling back from DOM
        this.clearWarmHistory();

        if (domOutcome.executedIntents.length > 0) {
          currentShot = await this.captureScreenshot();
          if (this.aborted) {
            return;
          }
          if (!currentShot.base64Jpeg) {
            throw new Error(
              "화면 캡처 실패(base64 비어 있음): DOM 폴백 이후 스크린샷을 가져오지 못했습니다.",
            );
          }
          stepsDone += domOutcome.executedIntents.length;
        }

        const lines: string[] = [];
        if (domOutcome.executedIntents.length > 0) {
          lines.push("[이전 DOM 단계에서 이미 실행된 작업 — 중복 실행 금지]");
          domOutcome.executedIntents.forEach((item, idx) => {
            lines.push(`${idx + 1}. ${item}`);
          });
          lines.push("첨부된 최신 스크린샷은 위 작업 실행 이후 화면입니다. 위 작업을 반복하지 말고 남은 작업만 이어서 완료하세요.");
        }
        if (domOutcome.reason) {
          lines.push(`[Vision 전환 사유] ${domOutcome.reason}`);
        }
        domHandoffNote = lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
      }

      const warmImages = countImagesInHistory(this.warmHistory);
      const canReuseWarm =
        this.config.warmSessionTtlMs > 0 &&
        this.warmHistory.length > 0 &&
        Date.now() - this.warmHistoryUpdatedAt <= this.config.warmSessionTtlMs &&
        (!this.warmHistoryApp || this.warmHistoryApp === currentShot.activeApp) &&
        warmImages < Math.max(1, this.config.maxScreenshotsInContext - 2);
      if (canReuseWarm) {
        history = [...this.warmHistory];
        console.log(
          `[Softdive] warm-cache reused turns=${history.length} imgs=${warmImages} app="${currentShot.activeApp}"`,
        );
      } else if (this.warmHistory.length > 0) {
        this.clearWarmHistory();
      }

      const initialPngB64 = await ensurePngBase64(
        currentShot.base64Jpeg,
        this.config.imageMaxWidth,
      );
      const mediaResolution = toPartMediaResolution(this.config.mediaResolution);
      history.push({
        role: "user",
        parts: [
          {
            text: `사용자 요청: ${prompt}\n현재 활성 앱: ${currentShot.activeApp} (windowId: ${currentShot.windowId})${domHandoffNote}`,
          },
          {
            inlineData: {
              mimeType: "image/png",
              data: initialPngB64,
            },
            ...(mediaResolution ? { mediaResolution } : {}),
          },
        ],
      });

      for (let step = 1; ; step++) {
        if (this.aborted) break;

        if (!this.budget.canSpend()) {
          const summary = `작업 중 월 예산 상한($${this.config.limitUsd.toFixed(2)})에 도달해 중단했습니다.`;
          this.send({ type: "overlay_clear" });
          this.send({
            type: "task_finished",
            taskId,
            status: "blocked_budget",
            summary,
            steps: stepsDone,
            estimatedUsd: this.budget.getTaskUsd(taskId),
          });
          this.emitStatus(
            "stopped",
            this.router.getCurrentModel(),
            step,
            "예산 상한 도달로 중단",
          );
          this.onTaskEvent?.({ type: "stopped", taskId, summary });
          return;
        }

        const taskUsdBeforeStep = this.budget.getTaskUsd(taskId);
        if (this.config.maxUsdPerTask > 0 && taskUsdBeforeStep >= nextTaskUsdCheckpoint) {
          const cpTitle = "작업 계속 진행할까요?";
          const cpReason = `현재 비용 $${taskUsdBeforeStep.toFixed(2)} (${step - 1}스텝 진행)`;
          this.emitStatus("waiting_approval", this.router.getCurrentModel(), step, cpReason);
          const cont = await this.requestApproval(cpTitle, cpReason, "checkpoint_budget");
          if (this.aborted) break;
          if (!cont) {
            const summary = `사용자 확인으로 작업을 중단했습니다 ($${taskUsdBeforeStep.toFixed(2)}).`;
            this.send({ type: "overlay_clear" });
            this.send({
              type: "task_finished",
              taskId,
              status: "stopped",
              summary,
              steps: stepsDone,
              estimatedUsd: taskUsdBeforeStep,
            });
            this.emitStatus("stopped", this.router.getCurrentModel(), step, "체크포인트 중단");
            this.onTaskEvent?.({ type: "stopped", taskId, summary });
            return;
          }
          nextTaskUsdCheckpoint += this.config.maxUsdPerTask;
          this.emitStatus("running", this.router.getCurrentModel(), step, "작업 연장됨 - 계속 진행 중...");
        }

        if (step > stepLimit) {
          const cpTitle = "작업 계속 진행할까요?";
          const cpReason = `${step - 1}스텝 도달 (현재 $${taskUsdBeforeStep.toFixed(2)})`;
          this.emitStatus("waiting_approval", this.router.getCurrentModel(), step, cpReason);
          const cont = await this.requestApproval(cpTitle, cpReason, "checkpoint_steps");
          if (this.aborted) break;
          if (!cont) {
            const summary = `사용자 확인으로 작업을 중단했습니다 (${step - 1}스텝).`;
            this.send({ type: "overlay_clear" });
            this.send({
              type: "task_finished",
              taskId,
              status: "stopped",
              summary,
              steps: stepsDone,
              estimatedUsd: taskUsdBeforeStep,
            });
            this.emitStatus("stopped", this.router.getCurrentModel(), step, "체크포인트 중단");
            this.onTaskEvent?.({ type: "stopped", taskId, summary });
            return;
          }
          stepLimit += this.config.maxStepsPerTask;
          this.emitStatus("running", this.router.getCurrentModel(), step, "스텝 연장됨 - 계속 진행 중...");
        }

        if (
          this.config.maxConsecutiveStuckSteps > 0 &&
          consecutiveStuckSteps >= this.config.maxConsecutiveStuckSteps
        ) {
          const cpTitle = "화면 변화가 없습니다. 계속할까요?";
          const cpReason = `${consecutiveStuckSteps}턴 연속 화면 동일`;
          this.emitStatus("waiting_approval", this.router.getCurrentModel(), step, cpReason);
          const cont = await this.requestApproval(cpTitle, cpReason, "checkpoint_stuck");
          if (this.aborted) break;
          if (!cont) {
            const summary = `${consecutiveStuckSteps}턴 연속 정체로 작업을 중단했습니다.`;
            this.send({ type: "overlay_clear" });
            this.send({
              type: "task_finished",
              taskId,
              status: "stopped",
              summary,
              steps: stepsDone,
              estimatedUsd: taskUsdBeforeStep,
            });
            this.emitStatus("stopped", this.router.getCurrentModel(), step, "정체 확인으로 중단");
            this.onTaskEvent?.({ type: "stopped", taskId, summary });
            return;
          }
          consecutiveStuckSteps = 0;
          this.emitStatus("running", this.router.getCurrentModel(), step, "계속 시도 중...");
        }

        let steeredThisStep = false;
        if (this.pendingSteering.length > 0) {
          steeredThisStep = true;
          consecutiveStuckSteps = 0;
          const instructions = this.pendingSteering.splice(0, this.pendingSteering.length);
          appliedSteers.push(...instructions);
          const merged = `[사용자 실시간 수정 지시]\n${instructions.join("\n")}`;
          history.push({ role: "user", parts: [{ text: merged }] });
          const prevLvl = this.thinkingRouter.getCurrentLevel();
          const nextLvl = this.thinkingRouter.escalateNow("user_steer");
          if (nextLvl !== prevLvl) {
            console.log(
              `[Softdive] thinking-shift step=${step} ${prevLvl} -> ${nextLvl} reason=user_steer`,
            );
          }
          console.log(`[Softdive] steer applied task=${taskId}: ${instructions.join(" | ")}`);
        }

        const compacted = compactVisionHistory(history, {
          maxImages: this.config.maxScreenshotsInContext,
          keepImages: this.config.pruneKeepScreenshots,
          prompt,
          activeApp: currentShot.activeApp,
          step,
          stepsDone,
          steerNotes: appliedSteers,
        });
        if (compacted.compacted) {
          const prevTurns = history.length;
          history = compacted.history;
          console.log(
            `[Softdive] epoch-compact mode=vision step=${step} imgs=${compacted.beforeImages}->${compacted.afterImages} turns=${prevTurns}->${history.length}`,
          );
        }

        const baseModel = this.router.getCurrentModel();
        const useFastDomCruise =
          step >= 2 &&
          !this.thinkingRouter.isEscalated() &&
          Boolean(this.config.fastDomModel);
        const model = useFastDomCruise ? this.config.fastDomModel : baseModel;
        const stepThinkingLevel = useFastDomCruise
          ? "MINIMAL"
          : this.thinkingRouter.getCurrentLevel();
        const stepTimeoutMs = Math.max(
          this.config.stepTimeoutMs,
          defaultStepTimeoutForThinking(stepThinkingLevel),
        );
        const stepStart = performance.now();
        this.emitStatus(
          "running",
          model,
          step,
          `${shortModelName(model)} 분석 중... (step ${step})`,
        );

        const apiStart = performance.now();
        const stepOut = await this.provider.nextStep({
          taskId,
          model,
          prompt,
          step,
          screenshotBase64: currentShot.base64Jpeg,
          activeApp: currentShot.activeApp,
          windowId: currentShot.windowId,
          history,
          maxScreenshotsInContext: this.config.maxScreenshotsInContext,
          pruneKeepScreenshots: this.config.pruneKeepScreenshots,
          thinkingLevel: stepThinkingLevel,
          timeoutMs: stepTimeoutMs,
        });
        const apiMs = Math.round(performance.now() - apiStart);

        const usageRes = this.budget.recordUsage(taskId, model, stepOut.usage);
        if (usageRes.warning) {
          this.emitStatus(
            "running",
            model,
            step,
            `예산 경고: $${usageRes.monthlyUsd.toFixed(2)} / $${this.config.limitUsd.toFixed(2)}`,
          );
        }

        if (this.aborted) break;

        if (stepOut.actions.length === 0) {
          const shouldVerifyWithEscalation =
            this.config.verifyWithEscalationModel &&
            this.config.allowEscalation &&
            !verifiedByEscalation &&
            stepsDone > 0 &&
            model !== this.config.escalationModel &&
            step < stepLimit;

          if (shouldVerifyWithEscalation) {
            verifiedByEscalation = true;
            this.thinkingRouter.escalateNow("verify_gate");
            currentShot = await this.captureScreenshot();
            if (this.aborted) break;
            const verifyPngB64 = await ensurePngBase64(
              currentShot.base64Jpeg,
              this.config.imageMaxWidth,
            );
            const verifyModel = this.router.forceEscalate();
            console.log(
              `[Softdive] verify-gate step=${step} ${shortModelName(model)} -> ${shortModelName(verifyModel)}`,
            );
            this.emitStatus(
              "running",
              verifyModel,
              step,
              `최종 검수 전환: ${shortModelName(model)} → ${shortModelName(verifyModel)}`,
            );
            if (stepOut.modelContent) {
              history.push(stepOut.modelContent);
            } else {
              history.push({
                role: "model",
                parts: [{ text: stepOut.finalText ?? "OK" }],
              });
            }
            history.push({
              role: "user",
              parts: [
                {
                  text: `[최종 검수 요청] 실행 모델이 작업 완료를 선언했습니다. 현재 스크린샷을 꼼꼼히 확인해 원래 요청("${prompt}")의 모든 조건이 100% 충족되었는지 검증하세요. 빠진 입력·오타·체크리스트 미통과(WAIT/FAIL)·잘못 선택된 항목이 보이면 즉시 수정 액션을 실행하고, 모든 조건이 완벽히 통과했을 때만 액션 없이 최종 완료 보고를 출력하세요.`,
                },
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: verifyPngB64,
                  },
                  ...(mediaResolution ? { mediaResolution } : {}),
                },
              ],
            });
            continue;
          }

          this.send({ type: "overlay_clear" });
          const summary = stepOut.finalText ?? "OK";
          if (this.config.warmSessionTtlMs > 0) {
            history.push(
              stepOut.modelContent ?? {
                role: "model",
                parts: [{ text: summary }],
              },
            );
            this.warmHistory = history;
            this.warmHistoryUpdatedAt = Date.now();
            this.warmHistoryApp = currentShot.activeApp;
          }
          this.send({
            type: "task_finished",
            taskId,
            status: "completed",
            summary,
            steps: stepsDone,
            estimatedUsd: this.budget.getTaskUsd(taskId),
          });
          this.emitStatus("idle", model, step, "작업 완료");
          this.onTaskEvent?.({ type: "finished", taskId, summary });
          return;
        }

        if (stepOut.modelContent) {
          history.push(stepOut.modelContent);
        } else {
          history.push({
            role: "model",
            parts: stepOut.actions.map((a) => ({
              functionCall: { id: a.id, name: a.name, args: a.args },
            })),
          });
        }

        const responseParts: Part[] = [];
        let axMismatchThisStep = false;
        let batchStoppedEarlyThisStep = false;
        const prevFrameHash = currentShot.frameHash;
        const prevWindowId = currentShot.windowId;

        for (const planned of stepOut.actions) {
          if (this.aborted) break;

          if (planned.name === "run_action_batch") {
            const batchNeedsSafetyAck = hasSafetyDecision(planned.args ?? {});
            const batchSafety = evaluateActionSafety(planned.name, planned.args ?? {});
            if (batchSafety.requiresApproval) {
              const batchIntent =
                typeof planned.args?.intent === "string" && planned.args.intent.trim().length > 0
                  ? planned.args.intent.trim()
                  : "배치 작업";
              this.emitStatus(
                "waiting_approval",
                model,
                step,
                `사용자 승인 대기: ${batchSafety.reason}`,
              );
              const approved = await this.requestApproval(
                batchIntent,
                batchSafety.reason ?? "민감 작업 확인",
                "run_action_batch",
              );
              if (this.aborted) break;
              if (!approved) {
                const summary = `사용자 거부로 '${batchIntent}' 작업을 중단했습니다.`;
                this.send({ type: "overlay_clear" });
                this.send({
                  type: "task_finished",
                  taskId,
                  status: "stopped",
                  summary,
                  steps: stepsDone,
                  estimatedUsd: this.budget.getTaskUsd(taskId),
                });
                this.emitStatus("stopped", model, step, "사용자 거부로 중단");
                this.onTaskEvent?.({ type: "stopped", taskId, summary });
                return;
              }
              this.emitStatus("running", model, step, "승인됨 - 배치 실행 중...");
            }

            const rawActions = Array.isArray(planned.args?.actions)
              ? planned.args.actions.slice(0, 12)
              : [];
            let executed = 0;
            let stoppedReason: string | undefined;
            let lastBatchActionWasEnter = false;
            const batchActStart = performance.now();

            for (let subIdx = 0; subIdx < rawActions.length; subIdx++) {
              if (this.aborted) break;
              const rawSub = rawActions[subIdx];
              if (!rawSub || typeof rawSub !== "object") continue;
              const subArgs = rawSub as Record<string, unknown>;
              const subType =
                typeof subArgs.type === "string" ? subArgs.type : "wait";
              const subPlanned: PlannedAction = { name: subType, args: subArgs };
              const subMapped = this.mapPlannedAction(
                subPlanned,
                currentShot.screenWidth,
                currentShot.screenHeight,
              );
              const subIntent = subMapped.params.intent ?? subType;

              let subAxInfo: AXElementInfo | undefined;
              if (
                !this.config.disableAX &&
                subMapped.hasCoords &&
                subMapped.params.x !== undefined &&
                subMapped.params.y !== undefined
              ) {
                subAxInfo = await this.inspectAX(
                  subMapped.params.x,
                  subMapped.params.y,
                );
                if (
                  subAxInfo.available &&
                  prevWindowId &&
                  subAxInfo.windowId &&
                  subAxInfo.windowId !== prevWindowId
                ) {
                  axMismatchThisStep = true;
                  stoppedReason = "stale_window_mismatch";
                  break;
                }
              }

              const subSafety = evaluateActionSafety(
                subPlanned.name,
                subPlanned.args,
                subAxInfo,
                { protectedDomains: this.config.protectedDomains },
              );
              if (subSafety.requiresApproval) {
                const hasExplicitSubIntent =
                  typeof subArgs.intent === "string" && subArgs.intent.trim().length > 0;
                const approvalTitle = hasExplicitSubIntent
                  ? subIntent
                  : subSafety.reason ?? "민감 작업 확인";
                const approvalReason =
                  subSafety.reason && subSafety.reason !== approvalTitle
                    ? subSafety.reason
                    : "";
                this.emitStatus(
                  "waiting_approval",
                  model,
                  step,
                  `사용자 승인 대기: ${subSafety.reason}`,
                );
                const approved = await this.requestApproval(
                  approvalTitle,
                  approvalReason,
                  `${subMapped.action}${subMapped.params.text ? `: "${subMapped.params.text}"` : ""}`,
                );
                if (this.aborted) break;
                if (!approved) {
                  const summary = `사용자 거부로 '${approvalTitle}' 작업을 중단했습니다.`;
                  this.send({ type: "overlay_clear" });
                  this.send({
                    type: "task_finished",
                    taskId,
                    status: "stopped",
                    summary,
                    steps: stepsDone,
                    estimatedUsd: this.budget.getTaskUsd(taskId),
                  });
                  this.emitStatus("stopped", model, step, "사용자 거부로 중단");
                  this.onTaskEvent?.({ type: "stopped", taskId, summary });
                  return;
                }
                this.emitStatus("running", model, step, "승인됨 - 배치 실행 중...");
              }

              if (
                subMapped.hasCoords &&
                subMapped.params.x !== undefined &&
                subMapped.params.y !== undefined
              ) {
                this.send({
                  type: "overlay_show",
                  x: subMapped.params.x,
                  y: subMapped.params.y,
                  width: 52,
                  height: 52,
                  intent: `${subIntent} (${subIdx + 1}/${rawActions.length})`,
                  model: shortModelName(model),
                  step,
                });
              }

              const subRes = await this.executeAction(
                subMapped.action,
                subMapped.params,
              );
              executed += 1;
              stepsDone += 1;
              if (subMapped.action === "key_combo") {
                const k = (subMapped.params.keys ?? "").toLowerCase();
                lastBatchActionWasEnter = k.includes("enter") || k.includes("return");
              } else {
                lastBatchActionWasEnter = Boolean(subMapped.params.pressEnter);
              }
              if (!subRes.ok) {
                stoppedReason = subRes.error ?? "action_failed";
                break;
              }

              const defaultDelay =
                subMapped.action === "key_combo" || subMapped.action === "scroll"
                  ? 85
                  : 140;
              const rawDelay =
                typeof subArgs.delay_after_ms === "number"
                  ? subArgs.delay_after_ms
                  : this.config.mockMode
                    ? 0
                    : subIdx < rawActions.length - 1
                      ? defaultDelay
                      : 0;
              const delayMs = Math.min(2000, Math.max(0, Math.round(rawDelay)));
              if (delayMs > 0 && !this.aborted) {
                await new Promise((r) => setTimeout(r, delayMs));
              }
            }

            if (this.aborted) break;
            const actMs = Math.round(performance.now() - batchActStart);

            if (lastBatchActionWasEnter && !this.config.mockMode && !this.aborted) {
              await new Promise((r) => setTimeout(r, 450));
            }
            const shotStart = performance.now();
            currentShot = await this.captureScreenshot();
            if (
              lastBatchActionWasEnter &&
              !this.config.mockMode &&
              !this.aborted &&
              currentShot.frameHash === prevFrameHash
            ) {
              await new Promise((r) => setTimeout(r, 450));
              currentShot = await this.captureScreenshot();
            }
            const shotMs = Math.round(performance.now() - shotStart);

            const pngStart = performance.now();
            const nextPngB64 = await ensurePngBase64(
              currentShot.base64Jpeg,
              this.config.imageMaxWidth,
            );
            const pngMs = Math.round(performance.now() - pngStart);
            const pngKB = Math.round((nextPngB64.length * 0.75) / 1024);
            const stepMs = Math.round(performance.now() - stepStart);
            if (stoppedReason) {
              batchStoppedEarlyThisStep = true;
            }

            console.log(
              `[Softdive] step=${step} model=${shortModelName(model)} thinking=${stepThinkingLevel} res=${this.config.mediaResolution} imgW=${this.config.imageMaxWidth} pngKB=${pngKB} batch=${executed}/${rawActions.length}${stoppedReason ? ` stop=${stoppedReason}` : ""} in=${stepOut.usage.promptTokens} cached=${stepOut.usage.cachedTokens}(${formatCachePct(stepOut.usage.promptTokens, stepOut.usage.cachedTokens)}) out=${stepOut.usage.outputTokens} think=${stepOut.usage.thinkingTokens} api=${apiMs}ms act=${actMs}ms shot=${shotMs}ms png=${pngMs}ms total=${stepMs}ms cost=$${usageRes.stepUsd.toFixed(4)} ax=${this.config.disableAX ? "off" : "on"}`,
            );

            responseParts.push({
              functionResponse: {
                id: planned.id,
                name: planned.name,
                response: stoppedReason
                  ? {
                      output: "partial",
                      executed,
                      total: rawActions.length,
                      error: stoppedReason,
                      activeApp: currentShot.activeApp,
                      windowId: currentShot.windowId,
                      verifyHint:
                        "Inspect the attached post-batch screenshot carefully before finishing; if any click missed, a dropdown was not selected, or any checklist item still shows WAIT/FAIL, perform follow-up actions.",
                      ...(batchNeedsSafetyAck ? { safety_acknowledgement: "true" } : {}),
                    }
                  : {
                      output: "ok",
                      executed,
                      total: rawActions.length,
                      activeApp: currentShot.activeApp,
                      windowId: currentShot.windowId,
                      verifyHint:
                        "Inspect the attached post-batch screenshot carefully before finishing; if any click missed, a dropdown was not selected, or any checklist item still shows WAIT/FAIL, perform follow-up actions.",
                      ...(batchNeedsSafetyAck ? { safety_acknowledgement: "true" } : {}),
                    },
                parts: [
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: nextPngB64,
                    },
                    ...(mediaResolution ? { mediaResolution } : {}),
                  },
                ],
              },
            });
            continue;
          }

          if (planned.name === "annotate_screen") {
            const rawShapes = Array.isArray(planned.args?.shapes)
              ? planned.args.shapes
              : [];
            const shapes: OverlayShape[] = [];
            const sw = currentShot.screenWidth;
            const sh = currentShot.screenHeight;
            for (const raw of rawShapes) {
              if (!raw || typeof raw !== "object") continue;
              const s = raw as Record<string, unknown>;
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
              if (Array.isArray(s.points)) {
                shape.points = s.points
                  .filter(
                    (p): p is { x: number; y: number } =>
                      Boolean(p) &&
                      typeof p === "object" &&
                      typeof (p as Record<string, unknown>).x === "number" &&
                      typeof (p as Record<string, unknown>).y === "number",
                  )
                  .map((p) => normalizedToScreen(p.x, p.y, sw, sh));
              }
              shapes.push(shape);
            }

            this.send({ type: "overlay_draw", shapes });
            stepsDone += 1;
            const stepMs = Math.round(performance.now() - stepStart);
            console.log(
              `[Softdive] step=${step} model=${shortModelName(model)} action=annotate_screen shapes=${shapes.length} ms=${stepMs} cost=$${usageRes.stepUsd.toFixed(4)} ax=${this.config.disableAX ? "off" : "on"}`,
            );
            responseParts.push({
              functionResponse: {
                id: planned.id,
                name: planned.name,
                response: { output: "ok", shapesDrawn: shapes.length },
              },
            });
            continue;
          }

          const needsSafetyAck = hasSafetyDecision(planned.args ?? {});
          const mapped = this.mapPlannedAction(
            planned,
            currentShot.screenWidth,
            currentShot.screenHeight,
          );
          const intent = mapped.params.intent ?? planned.name;

          let axInfo: AXElementInfo | undefined;
          if (
            !this.config.disableAX &&
            mapped.hasCoords &&
            mapped.params.x !== undefined &&
            mapped.params.y !== undefined
          ) {
            axInfo = await this.inspectAX(mapped.params.x, mapped.params.y);
            if (
              axInfo.available &&
              prevWindowId &&
              axInfo.windowId &&
              axInfo.windowId !== prevWindowId
            ) {
              // Stale click guard: window changed since screenshot was captured
              axMismatchThisStep = true;
              responseParts.push({
                functionResponse: {
                  id: planned.id,
                  name: planned.name,
                  response: {
                    error: "stale_window_mismatch",
                    message: "활성 창이 변경되어 클릭을 취소하고 화면을 다시 확인합니다.",
                    ...(needsSafetyAck ? { safety_acknowledgement: "true" } : {}),
                  },
                },
              });
              continue;
            }
          }

          const safety = evaluateActionSafety(planned.name, planned.args, axInfo, {
            protectedDomains: this.config.protectedDomains,
          });
          if (safety.requiresApproval) {
            const hasExplicitIntent =
              typeof planned.args?.intent === "string" && planned.args.intent.trim().length > 0;
            const approvalTitle = hasExplicitIntent
              ? intent
              : safety.reason ?? "민감 작업 확인";
            const approvalReason =
              safety.reason && safety.reason !== approvalTitle
                ? safety.reason
                : "";
            this.emitStatus(
              "waiting_approval",
              model,
              step,
              `사용자 승인 대기: ${safety.reason}`,
            );
            const approved = await this.requestApproval(
              approvalTitle,
              approvalReason,
              `${mapped.action}${mapped.params.text ? `: "${mapped.params.text}"` : ""}`,
            );
            if (this.aborted) break;
            if (!approved) {
              this.send({ type: "overlay_clear" });
              this.send({
                type: "task_finished",
                taskId,
                status: "stopped",
                summary: `사용자 거부로 '${approvalTitle}' 작업을 중단했습니다.`,
                steps: stepsDone,
                estimatedUsd: this.budget.getTaskUsd(taskId),
              });
              this.emitStatus("stopped", model, step, "사용자 거부로 중단");
              this.onTaskEvent?.({
                type: "stopped",
                taskId,
                summary: `사용자 거부로 '${approvalTitle}' 작업을 중단했습니다.`,
              });
              return;
            }
            this.emitStatus("running", model, step, "승인됨 - 작업 실행 중...");
          }

          if (mapped.hasCoords && mapped.params.x !== undefined && mapped.params.y !== undefined) {
            this.send({
              type: "overlay_show",
              x: mapped.params.x,
              y: mapped.params.y,
              width: 52,
              height: 52,
              intent,
              model: shortModelName(model),
              step,
            });
          }

          const actStart = performance.now();
          const actionRes = await this.executeAction(mapped.action, mapped.params);
          const actMs = Math.round(performance.now() - actStart);
          stepsDone += 1;

          if (this.aborted) break;

          const isEnterNav =
            (mapped.action === "key_combo" &&
              /enter|return/i.test(mapped.params.keys ?? "")) ||
            Boolean(mapped.params.pressEnter);
          if (isEnterNav && !this.config.mockMode && !this.aborted) {
            await new Promise((r) => setTimeout(r, 450));
          }
          const shotStart = performance.now();
          currentShot = await this.captureScreenshot();
          if (
            isEnterNav &&
            !this.config.mockMode &&
            !this.aborted &&
            currentShot.frameHash === prevFrameHash
          ) {
            await new Promise((r) => setTimeout(r, 450));
            currentShot = await this.captureScreenshot();
          }
          const shotMs = Math.round(performance.now() - shotStart);

          const pngStart = performance.now();
          const nextPngB64 = await ensurePngBase64(
            currentShot.base64Jpeg,
            this.config.imageMaxWidth,
          );
          const pngMs = Math.round(performance.now() - pngStart);
          const pngKB = Math.round((nextPngB64.length * 0.75) / 1024);

          const stepMs = Math.round(performance.now() - stepStart);
          const coordText =
            mapped.params.x !== undefined && mapped.params.y !== undefined
              ? `(${mapped.params.x},${mapped.params.y})`
              : "-";
          console.log(
            `[Softdive] step=${step} model=${shortModelName(model)} thinking=${stepThinkingLevel} res=${this.config.mediaResolution} imgW=${this.config.imageMaxWidth} pngKB=${pngKB} raw=${planned.name} action=${mapped.action} ${coordText} in=${stepOut.usage.promptTokens} cached=${stepOut.usage.cachedTokens}(${formatCachePct(stepOut.usage.promptTokens, stepOut.usage.cachedTokens)}) out=${stepOut.usage.outputTokens} think=${stepOut.usage.thinkingTokens} api=${apiMs}ms act=${actMs}ms shot=${shotMs}ms png=${pngMs}ms total=${stepMs}ms cost=$${usageRes.stepUsd.toFixed(4)} ax=${this.config.disableAX ? "off" : "on"}`,
          );

          responseParts.push({
            functionResponse: {
              id: planned.id,
              name: planned.name,
              response: actionRes.ok
                ? {
                    output: "ok",
                    activeApp: currentShot.activeApp,
                    windowId: currentShot.windowId,
                    ...(needsSafetyAck ? { safety_acknowledgement: "true" } : {}),
                  }
                : {
                    error: actionRes.error ?? "action_failed",
                    ...(needsSafetyAck ? { safety_acknowledgement: "true" } : {}),
                  },
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: nextPngB64,
                  },
                  ...(mediaResolution ? { mediaResolution } : {}),
                },
              ],
            },
          });
        }

        if (this.aborted) break;

        if (responseParts.length > 0) {
          history.push({ role: "user", parts: responseParts });
        }

        const frameChanged = currentShot.frameHash !== prevFrameHash;
        if (frameChanged || steeredThisStep) {
          consecutiveStuckSteps = 0;
        } else {
          consecutiveStuckSteps += 1;
        }
        const nextModel = this.router.update({
          frameChanged,
          axMismatch: axMismatchThisStep,
          forceEscalation: verifiedByEscalation,
        });
        if (nextModel !== model) {
          this.emitStatus(
            "running",
            nextModel,
            step,
            `모델 자동 전환: ${shortModelName(model)} → ${shortModelName(nextModel)}`,
          );
        }
        const thinkingUpdate = this.thinkingRouter.update({
          frameChanged,
          axMismatch: axMismatchThisStep,
          batchStoppedEarly: batchStoppedEarlyThisStep,
          forceRecovery: verifiedByEscalation,
        });
        if (thinkingUpdate.changed) {
          console.log(
            `[Softdive] thinking-shift step=${step} ${stepThinkingLevel} -> ${thinkingUpdate.level} reason=${thinkingUpdate.reason}`,
          );
        }
      }

      if (this.aborted) {
        this.clearWarmHistory();
        const summary = `즉시 중단되었습니다 (${this.abortReason ?? "menu_stop"}).`;
        this.send({ type: "overlay_clear" });
        this.send({
          type: "task_finished",
          taskId,
          status: "stopped",
          summary,
          steps: stepsDone,
          estimatedUsd: this.budget.getTaskUsd(taskId),
        });
        this.recordRecentTask({
          taskId,
          prompt,
          actions: [],
          result: summary,
          status: "stopped",
        });
        this.onTaskEvent?.({ type: "stopped", taskId, summary });
        return;
      }

      const maxSummary = `최대 스텝(${this.config.maxStepsPerTask})에 도달해 작업을 종료했습니다.`;
      this.send({ type: "overlay_clear" });
      this.send({
        type: "task_finished",
        taskId,
        status: "completed",
        summary: maxSummary,
        steps: stepsDone,
        estimatedUsd: this.budget.getTaskUsd(taskId),
      });
      this.emitStatus("idle", this.router.getCurrentModel(), stepsDone, "준비 완료");
      this.recordRecentTask({
        taskId,
        prompt,
        actions: [],
        result: maxSummary,
        status: "completed",
      });
      this.onTaskEvent?.({ type: "finished", taskId, summary: maxSummary });
    } catch (err) {
      if (this.aborted) {
        this.clearWarmHistory();
        const summary = `즉시 중단되었습니다 (${this.abortReason ?? "menu_stop"}).`;
        this.send({ type: "overlay_clear" });
        this.send({
          type: "task_finished",
          taskId,
          status: "stopped",
          summary,
          steps: stepsDone,
          estimatedUsd: this.budget.getTaskUsd(taskId),
        });
        this.recordRecentTask({
          taskId,
          prompt,
          actions: [],
          result: summary,
          status: "stopped",
        });
        this.onTaskEvent?.({ type: "stopped", taskId, summary });
        return;
      }

      if (err instanceof ScreenLockedError) {
        this.clearWarmHistory();
        this.send({ type: "overlay_clear" });
        this.emitStatus("stopped", this.router.getCurrentModel(), stepsDone, err.message);
        this.send({
          type: "task_finished",
          taskId,
          status: "stopped",
          summary: err.message,
          steps: stepsDone,
          estimatedUsd: this.budget.getTaskUsd(taskId),
        });
        this.recordRecentTask({
          taskId,
          prompt,
          actions: [],
          result: err.message,
          status: "stopped",
        });
        this.onTaskEvent?.({ type: "stopped", taskId, summary: err.message });
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      this.clearWarmHistory();
      console.error(`[Softdive] ERROR task=${taskId}: ${message}`);
      this.send({ type: "overlay_clear" });
      this.emitStatus("error", this.router.getCurrentModel(), stepsDone, message);
      this.send({
        type: "task_finished",
        taskId,
        status: "error",
        summary: `오류 발생: ${message}`,
        steps: stepsDone,
        estimatedUsd: this.budget.getTaskUsd(taskId),
      });
      this.recordRecentTask({
        taskId,
        prompt,
        actions: [],
        result: message,
        status: "error",
      });
      this.onTaskEvent?.({ type: "error", taskId, summary: message });
    } finally {
      this.keepAwake?.release(`task:${taskId}`);
      if (this.activeTaskId === taskId) {
        this.activeTaskId = null;
        this.activePrompt = null;
        this.pendingSteering = [];
        this.resetUserInputYield();
      }
    }
  }

  private async runDomFirstLoop(
    taskId: string,
    prompt: string,
    activeApp: string,
  ): Promise<
    | { status: "handled" }
    | { status: "fallback"; reason?: string; executedIntents: string[] }
  > {
    if (!this.domBridge || !this.provider.nextDomStep) {
      return { status: "fallback", executedIntents: [] };
    }
    let domHistory: Content[] = [];
    const executedIntents: string[] = [];
    const appliedDomSteers: string[] = [];
    let stepsDone = 0;
    let stepLimit = this.config.maxStepsPerTask;
    let nextTaskUsdCheckpoint = this.config.maxUsdPerTask;
    let consecutiveStuckSteps = 0;

    try {
      let snap;
      try {
        snap = await this.domBridge.captureSnapshot({
          allowAutoCreate: shouldAutoCreateDomSpace(prompt),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`[Softdive] dom-capture failed, falling back to vision: ${msg}`);
        return { status: "fallback", reason: `DOM 스냅샷 실패: ${msg}`, executedIntents };
      }

      const isBlankNavigable =
        snap.url === "about:blank" ||
        snap.url.startsWith("chrome://newtab") ||
        snap.url.startsWith("edge://newtab");
      if (
        (snap.hasInteractiveCanvas && snap.elements.length < 3) ||
        (snap.elements.length === 0 && !isBlankNavigable)
      ) {
        console.log(
          `[Softdive] dom-skip elements=${snap.elements.length} canvas=${snap.hasInteractiveCanvas}`,
        );
        return {
          status: "fallback",
          reason: snap.hasInteractiveCanvas
            ? "캔버스 위주 화면"
            : "조작 가능한 DOM 요소 없음",
          executedIntents,
        };
      }

      let prevDomFp = computeDomFingerprint(snap);
      domHistory.push({
        role: "user",
        parts: [
          {
            text: `사용자 요청: ${prompt}\n활성 앱: ${activeApp}\n\n${formatDomSnapshotForPrompt(snap)}`,
          },
        ],
      });

      for (let step = 1; ; step++) {
        if (this.aborted) {
          const summary = `즉시 중단되었습니다 (${this.abortReason ?? "menu_stop"}).`;
          this.send({ type: "overlay_clear" });
          this.send({
            type: "task_finished",
            taskId,
            status: "stopped",
            summary,
            steps: stepsDone,
            estimatedUsd: this.budget.getTaskUsd(taskId),
          });
          this.onTaskEvent?.({ type: "stopped", taskId, summary });
          return { status: "handled" };
        }

        if (!this.budget.canSpend()) {
          const summary = `월 예산 상한($${this.config.limitUsd.toFixed(2)}) 도달로 중단되었습니다.`;
          this.send({ type: "overlay_clear" });
          this.send({
            type: "task_finished",
            taskId,
            status: "blocked_budget",
            summary,
            steps: stepsDone,
            estimatedUsd: this.budget.getTaskUsd(taskId),
          });
          this.emitStatus(
            "stopped",
            this.router.getCurrentModel(),
            step,
            "예산 상한 도달로 중단",
          );
          this.onTaskEvent?.({ type: "stopped", taskId, summary });
          return { status: "handled" };
        }

        const taskUsdBeforeStep = this.budget.getTaskUsd(taskId);
        if (this.config.maxUsdPerTask > 0 && taskUsdBeforeStep >= nextTaskUsdCheckpoint) {
          const cpTitle = "작업 계속 진행할까요?";
          const cpReason = `현재 비용 $${taskUsdBeforeStep.toFixed(2)} (${step - 1}스텝 진행)`;
          this.emitStatus("waiting_approval", this.router.getCurrentModel(), step, cpReason);
          const cont = await this.requestApproval(cpTitle, cpReason, "checkpoint_budget");
          if (this.aborted) continue;
          if (!cont) {
            const summary = `사용자 확인으로 작업을 중단했습니다 ($${taskUsdBeforeStep.toFixed(2)}).`;
            this.send({ type: "overlay_clear" });
            this.send({
              type: "task_finished",
              taskId,
              status: "stopped",
              summary,
              steps: stepsDone,
              estimatedUsd: taskUsdBeforeStep,
            });
            this.emitStatus("stopped", this.router.getCurrentModel(), step, "체크포인트 중단");
            this.onTaskEvent?.({ type: "stopped", taskId, summary });
            return { status: "handled" };
          }
          nextTaskUsdCheckpoint += this.config.maxUsdPerTask;
          this.emitStatus("running", this.router.getCurrentModel(), step, "작업 연장됨 - 계속 진행 중...");
        }

        if (step > stepLimit) {
          const cpTitle = "작업 계속 진행할까요?";
          const cpReason = `${step - 1}스텝 도달 (현재 $${taskUsdBeforeStep.toFixed(2)})`;
          this.emitStatus("waiting_approval", this.router.getCurrentModel(), step, cpReason);
          const cont = await this.requestApproval(cpTitle, cpReason, "checkpoint_steps");
          if (this.aborted) continue;
          if (!cont) {
            const summary = `사용자 확인으로 작업을 중단했습니다 (${step - 1}스텝).`;
            this.send({ type: "overlay_clear" });
            this.send({
              type: "task_finished",
              taskId,
              status: "stopped",
              summary,
              steps: stepsDone,
              estimatedUsd: taskUsdBeforeStep,
            });
            this.emitStatus("stopped", this.router.getCurrentModel(), step, "체크포인트 중단");
            this.onTaskEvent?.({ type: "stopped", taskId, summary });
            return { status: "handled" };
          }
          stepLimit += this.config.maxStepsPerTask;
          this.emitStatus("running", this.router.getCurrentModel(), step, "스텝 연장됨 - 계속 진행 중...");
        }

        if (
          this.config.maxConsecutiveStuckSteps > 0 &&
          consecutiveStuckSteps >= this.config.maxConsecutiveStuckSteps
        ) {
          const cpTitle = "화면 변화가 없습니다. 계속할까요?";
          const cpReason = `${consecutiveStuckSteps}턴 연속 DOM 동일`;
          this.emitStatus("waiting_approval", this.router.getCurrentModel(), step, cpReason);
          const cont = await this.requestApproval(cpTitle, cpReason, "checkpoint_stuck");
          if (this.aborted) continue;
          if (!cont) {
            const summary = `${consecutiveStuckSteps}턴 연속 정체로 작업을 중단했습니다.`;
            this.send({ type: "overlay_clear" });
            this.send({
              type: "task_finished",
              taskId,
              status: "stopped",
              summary,
              steps: stepsDone,
              estimatedUsd: taskUsdBeforeStep,
            });
            this.emitStatus("stopped", this.router.getCurrentModel(), step, "정체 확인으로 중단");
            this.onTaskEvent?.({ type: "stopped", taskId, summary });
            return { status: "handled" };
          }
          consecutiveStuckSteps = 0;
          this.emitStatus("running", this.router.getCurrentModel(), step, "계속 시도 중...");
        }

        let steeredDomThisStep = false;
        if (this.pendingSteering.length > 0) {
          steeredDomThisStep = true;
          consecutiveStuckSteps = 0;
          const instructions = this.pendingSteering.splice(0, this.pendingSteering.length);
          appliedDomSteers.push(...instructions);
          domHistory.push({
            role: "user",
            parts: [{ text: `[사용자 실시간 수정 지시]\n${instructions.join("\n")}` }],
          });
          const prevLvl = this.thinkingRouter.getCurrentLevel();
          const nextLvl = this.thinkingRouter.escalateNow("user_steer");
          if (nextLvl !== prevLvl) {
            console.log(
              `[Softdive] thinking-shift step=${step} ${prevLvl} -> ${nextLvl} reason=user_steer`,
            );
          }
        }

        const compactedDom = compactDomHistory(domHistory, {
          maxSnapshots: this.config.maxDomSnapshotsInContext,
          keepSnapshots: this.config.pruneKeepDomSnapshots,
          prompt,
          step,
          executedIntents,
          steerNotes: appliedDomSteers,
        });
        if (compactedDom.compacted) {
          const prevTurns = domHistory.length;
          domHistory = compactedDom.history;
          console.log(
            `[Softdive] epoch-compact mode=dom step=${step} snaps=${compactedDom.beforeSnapshots}->${compactedDom.afterSnapshots} turns=${prevTurns}->${domHistory.length}`,
          );
        }

        const baseModel = this.router.getCurrentModel();
        const useFastDomCruise =
          step >= 2 &&
          !this.thinkingRouter.isEscalated() &&
          Boolean(this.config.fastDomModel);
        const model = useFastDomCruise ? this.config.fastDomModel : baseModel;
        const stepThinkingLevel = useFastDomCruise
          ? "MINIMAL"
          : this.thinkingRouter.getCurrentLevel();
        const stepTimeoutMs = Math.max(
          this.config.stepTimeoutMs,
          defaultStepTimeoutForThinking(stepThinkingLevel),
        );
        const stepStart = performance.now();
        this.emitStatus(
          "running",
          model,
          step,
          `${shortModelName(model)} DOM 분석 중... (step ${step})`,
        );

        const apiStart = performance.now();
        const stepOut = await this.provider.nextDomStep({
          taskId,
          model,
          prompt,
          step,
          activeApp,
          history: domHistory,
          thinkingLevel: stepThinkingLevel,
          timeoutMs: stepTimeoutMs,
        });
        const apiMs = Math.round(performance.now() - apiStart);
        const usageRes = this.budget.recordUsage(taskId, model, stepOut.usage);
        if (this.aborted) continue;

        if (stepOut.actions.some((a) => a.name === "fallback_to_vision")) {
          const fb = stepOut.actions.find((a) => a.name === "fallback_to_vision");
          const fbReason =
            typeof fb?.args?.reason === "string" ? fb.args.reason : "";
          console.log(
            `[Softdive] dom-step=${step} model=${shortModelName(model)} action=fallback_to_vision reason=${JSON.stringify(fbReason)} cost=$${usageRes.stepUsd.toFixed(4)}`,
          );
          return { status: "fallback", reason: fbReason || undefined, executedIntents };
        }

        if (stepOut.actions.length === 0) {
          this.send({ type: "overlay_clear" });
          const summary = stepOut.finalText ?? "OK";
          console.log(
            `[Softdive] dom-step=${step} model=${shortModelName(model)} thinking=${stepThinkingLevel} done in=${stepOut.usage.promptTokens} cached=${stepOut.usage.cachedTokens}(${formatCachePct(stepOut.usage.promptTokens, stepOut.usage.cachedTokens)}) out=${stepOut.usage.outputTokens} think=${stepOut.usage.thinkingTokens} api=${apiMs}ms cost=$${usageRes.stepUsd.toFixed(4)}`,
          );
          this.send({
            type: "task_finished",
            taskId,
            status: "completed",
            summary,
            steps: stepsDone,
            estimatedUsd: this.budget.getTaskUsd(taskId),
          });
          this.emitStatus("idle", model, step, "작업 완료 (DOM)");
          this.onTaskEvent?.({ type: "finished", taskId, summary });
          return { status: "handled" };
        }

        if (stepOut.modelContent) {
          domHistory.push(stepOut.modelContent);
        } else {
          domHistory.push({
            role: "model",
            parts: stepOut.actions.map((a) => ({
              functionCall: { id: a.id, name: a.name, args: a.args },
            })),
          });
        }

        const responseParts: Part[] = [];
        for (const planned of stepOut.actions) {
          if (planned.name !== "dom_act_batch") {
            responseParts.push({
              functionResponse: {
                id: planned.id,
                name: planned.name,
                response: { error: `unsupported_dom_tool:${planned.name}` },
              },
            });
            continue;
          }

          const rawActions = Array.isArray(planned.args?.actions)
            ? (planned.args.actions as Array<Record<string, unknown>>)
            : [];
          const actionsToRun: DomAction[] = [];

          for (const raw of rawActions.slice(0, 12)) {
            const op = raw.op;
            if (
              op !== "click" &&
              op !== "fill" &&
              op !== "select" &&
              op !== "press" &&
              op !== "goto" &&
              op !== "scroll" &&
              op !== "scroll_collect" &&
              op !== "wait" &&
              op !== "wait_for"
            ) {
              continue;
            }
            const ref = typeof raw.ref === "string" ? raw.ref.trim() : undefined;
            const value = typeof raw.value === "string" ? raw.value : undefined;
            const key = typeof raw.key === "string" ? raw.key : undefined;
            const url = typeof raw.url === "string" ? raw.url.trim() : undefined;
            const direction =
              raw.direction === "up" || raw.direction === "down"
                ? raw.direction
                : undefined;
            const amount = typeof raw.amount === "number" ? raw.amount : undefined;
            const durationMs =
              typeof raw.duration_ms === "number" ? raw.duration_ms : undefined;
            const matchText =
              typeof raw.match_text === "string" && raw.match_text.trim().length > 0
                ? raw.match_text.trim()
                : undefined;
            const rawRole = typeof raw.match_role === "string" ? raw.match_role.trim().toLowerCase() : "";
            const matchRole: DomMatchRole | undefined =
              rawRole === "input" ||
              rawRole === "search" ||
              rawRole === "button" ||
              rawRole === "link" ||
              rawRole === "select" ||
              rawRole === "any"
                ? rawRole
                : undefined;
            const times = typeof raw.times === "number" ? raw.times : undefined;
            const timeoutMs =
              typeof raw.timeout_ms === "number" ? raw.timeout_ms : undefined;
            const targetEl = ref ? snap.elements.find((e) => e.ref === ref) : undefined;
            const risk = raw.risk === "irreversible" ? "irreversible" : "none";
            const riskReason =
              typeof raw.risk_reason === "string" && raw.risk_reason.trim().length > 0
                ? raw.risk_reason.trim()
                : undefined;
            const intent =
              typeof raw.intent === "string" && raw.intent.trim().length > 0
                ? raw.intent.trim()
                : (riskReason ??
                  (targetEl?.text
                    ? `${op}: ${targetEl.text}`
                    : `${op} ${url ?? matchText ?? ref ?? ""}`.trim()));
            const safety = evaluateActionSafety(
              `dom_${op}`,
              {
                intent,
                value,
                url,
                risk,
                risk_reason: riskReason,
              },
              undefined,
              {
                domElementType: targetEl?.type,
                currentUrl: snap.url,
                protectedDomains: this.config.protectedDomains,
              },
            );
            if (safety.requiresApproval) {
              if (actionsToRun.length > 0) {
                const preRes = await this.domBridge.executeBatch(actionsToRun);
                for (const a of actionsToRun.slice(0, preRes.executed)) {
                  executedIntents.push(a.intent);
                }
                stepsDone += preRes.executed;
                snap = preRes.snapshot;
                actionsToRun.length = 0;
                if (!preRes.ok) {
                  responseParts.push({
                    functionResponse: {
                      id: planned.id,
                      name: planned.name,
                      response: {
                        output: "partial",
                        executed: preRes.executed,
                        total: rawActions.length,
                        error: preRes.error,
                        snapshot: formatDomSnapshotForPrompt(snap),
                      },
                    },
                  });
                  break;
                }
              }

              this.emitStatus(
                "waiting_approval",
                model,
                step,
                `사용자 승인 대기: ${safety.reason}`,
              );
              const approved = await this.requestApproval(
                intent,
                safety.reason ?? "민감 작업 확인",
                `dom_${op}${targetEl?.text ? `: "${targetEl.text}"` : value ? `: "${value}"` : ""}`,
              );
              if (this.aborted) {
                return { status: "handled" };
              }
              if (!approved) {
                const summary = `사용자 거부로 '${intent}' 작업을 중단했습니다.`;
                this.send({ type: "overlay_clear" });
                this.send({
                  type: "task_finished",
                  taskId,
                  status: "stopped",
                  summary,
                  steps: stepsDone,
                  estimatedUsd: this.budget.getTaskUsd(taskId),
                });
                this.emitStatus("stopped", model, step, "사용자 거부로 중단");
                this.onTaskEvent?.({ type: "stopped", taskId, summary });
                return { status: "handled" };
              }
              this.emitStatus("running", model, step, "승인됨 - DOM 작업 실행 중...");
            }

            actionsToRun.push({
              op,
              ref,
              value,
              key,
              url,
              direction,
              amount,
              durationMs,
              matchText,
              matchRole,
              times,
              timeoutMs,
              intent,
            });
          }

          if (responseParts.length > 0) continue;

          const actStart = performance.now();
          let batchRes;
          try {
            batchRes = await this.domBridge.executeBatch(actionsToRun);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.log(`[Softdive] dom-exec failed, falling back to vision: ${msg}`);
            return { status: "fallback", reason: `DOM 실행 실패: ${msg}`, executedIntents };
          }
          for (const a of actionsToRun.slice(0, batchRes.executed)) {
            executedIntents.push(a.intent);
          }
          const actMs = Math.round(performance.now() - actStart);
          stepsDone += batchRes.executed;
          snap = batchRes.snapshot;

          const stepMs = Math.round(performance.now() - stepStart);
          console.log(
            `[Softdive] dom-step=${step} model=${shortModelName(model)} thinking=${stepThinkingLevel} batch=${batchRes.executed}/${actionsToRun.length}${batchRes.error ? ` err=${batchRes.error}` : ""} in=${stepOut.usage.promptTokens} cached=${stepOut.usage.cachedTokens}(${formatCachePct(stepOut.usage.promptTokens, stepOut.usage.cachedTokens)}) out=${stepOut.usage.outputTokens} think=${stepOut.usage.thinkingTokens} api=${apiMs}ms act=${actMs}ms total=${stepMs}ms cost=$${usageRes.stepUsd.toFixed(4)}`,
          );

          const nextDomFp = computeDomFingerprint(snap);
          const domChanged = batchRes.ok && nextDomFp !== prevDomFp;
          if (domChanged || steeredDomThisStep) {
            consecutiveStuckSteps = 0;
          } else {
            consecutiveStuckSteps += 1;
          }
          prevDomFp = nextDomFp;
          const thinkingUpdate = this.thinkingRouter.update({
            frameChanged: domChanged,
            axMismatch: false,
            batchStoppedEarly: !batchRes.ok,
          });
          if (thinkingUpdate.changed) {
            console.log(
              `[Softdive] thinking-shift step=${step} ${stepThinkingLevel} -> ${thinkingUpdate.level} reason=${thinkingUpdate.reason}`,
            );
          }

          responseParts.push({
            functionResponse: {
              id: planned.id,
              name: planned.name,
              response: {
                output: batchRes.ok ? "ok" : "partial",
                executed: batchRes.executed,
                total: actionsToRun.length,
                ...(batchRes.failedStepIndex !== undefined
                  ? { failedStepIndex: batchRes.failedStepIndex }
                  : {}),
                ...(batchRes.error ? { error: batchRes.error } : {}),
                ...(batchRes.collectedText
                  ? { collectedText: batchRes.collectedText }
                  : {}),
                snapshot: formatDomSnapshotForPrompt(snap),
              },
            },
          });
        }

        if (responseParts.length > 0) {
          domHistory.push({ role: "user", parts: responseParts });
        }
      }

      const maxSummary = `작업이 종료되었습니다.`;
      this.send({ type: "overlay_clear" });
      this.send({
        type: "task_finished",
        taskId,
        status: "completed",
        summary: maxSummary,
        steps: stepsDone,
        estimatedUsd: this.budget.getTaskUsd(taskId),
      });
      this.emitStatus("idle", this.router.getCurrentModel(), stepsDone, "준비 완료");
      this.recordRecentTask({
        taskId,
        prompt,
        actions: [],
        result: maxSummary,
        status: "completed",
      });
      this.onTaskEvent?.({ type: "finished", taskId, summary: maxSummary });
      return { status: "handled" };
    } finally {
      await this.domBridge.releaseControl?.();
    }
  }

  private async startExternalCliTask(
    taskId: string,
    prompt: string,
    selection: ProviderSelection,
  ): Promise<void> {
    this.activeTaskId = taskId;
    this.activePrompt = prompt;
    this.pendingSteering = [];
    this.aborted = false;
    this.abortReason = null;
    this.resetUserInputYield();

    const outerCtrl = new AbortController();
    this.externalAbortController = outerCtrl;

    const mcpState: NonNullable<TaskSession["cliMcpState"]> = {
      lastFrameHash: "",
      lastCapturedFrameHash: "",
      lastDomFp: "",
      unchangedCount: 0,
      failedCount: 0,
      executedActions: [] as string[],
      steeredApproval: false,
      deliveredSteers: [],
      hasAnnotations: false,
    };
    this.cliMcpState = mcpState;

    const recentContext = this.formatRecentTasksForCli();
    this.keepAwake?.acquire(`task:${taskId}`);
    const primaryLabel = `${selection.actionProvider}:${selection.actionModel}:${selection.actionEffort}`;
    this.emitStatus(
      "running",
      primaryLabel,
      0,
      prompt.trim() ? truncateInline(prompt, 44) : this.t("Starting task", "작업 시작"),
    );
    this.onTaskEvent?.({ type: "started", taskId, summary: prompt });

    const emitStopped = () => {
      const stopSummary = this.t(
        `Stopped (${this.abortReason ?? "menu_stop"})`,
        `즉시 중단됨 (${this.abortReason ?? "menu_stop"})`,
      );
      this.recordRecentTask({
        taskId,
        prompt,
        actions: mcpState.executedActions,
        result: stopSummary,
        status: "stopped",
      });
      if (this.replacingCurrentTask) {
        this.send({ type: "overlay_clear" });
        return;
      }
      this.send({ type: "overlay_clear" });
      this.send({
        type: "task_finished",
        taskId,
        status: "stopped",
        summary: stopSummary,
        steps: mcpState.executedActions.length,
        estimatedUsd: 0,
      });
      this.emitStatus("idle", primaryLabel, 0, this.t("Ready", "준비 완료"));
      this.onTaskEvent?.({ type: "stopped", taskId, summary: stopSummary });
    };

    try {
      console.log(
        `[Softdive] cli-start task=${taskId} model=${primaryLabel} prompt="${prompt}"`,
      );
      const appliedSteers: string[] = [];
      let passCount = 0;
      const maxPasses = 12;
      let finalOutcome: { summary: string; modelLabel: string } | null = null;

      const formatDisplayMeta = (activeApp?: string) => {
        const listStr =
          this.knownDisplays.length > 1
            ? ` | Displays: ${this.knownDisplays.map((d) => `[${d.index}] ${d.width}x${d.height} @ ${d.originX},${d.originY}${d.isMain ? " (main)" : ""}`).join(", ")}`
            : "";
        return `[Active app=${activeApp ?? "unknown"} | Display=#${this.activeDisplay.index} (${this.activeDisplay.width}x${this.activeDisplay.height} @ ${this.activeDisplay.originX},${this.activeDisplay.originY})${listStr}]`;
      };

      const useDirectAcp =
        selection.actionProvider === "antigravity" && Boolean(this.runAcpDirectTask);

      if (useDirectAcp) {
        let initialShot: Extract<ShellToCoreMessage, { type: "screenshot_result" }> | null =
          this.consumePreCapturedScreenshot(2_500);
        if (!initialShot) {
          try {
            initialShot = await this.captureScreenshot(undefined, 2_000);
          } catch {
            initialShot = null;
          }
        }
        if (initialShot?.frameHash) {
          mcpState.lastCapturedFrameHash = initialShot.frameHash;
        }

        const acp = await this.runAcpDirectTask!({
          taskId,
          model: selection.actionModel,
          effort: selection.actionEffort,
          signal: outerCtrl.signal,
        });

        try {
          let turn = 0;
          const maxTurns = 40;
          let invalidRetries = 0;
          let nextImage: string | undefined = initialShot?.base64Jpeg || undefined;
          const baseTaskPrompt = buildCliTaskPrompt({
            originalPrompt: prompt,
            recentContext,
          });
          let nextText = `${SOFTDIVE_ACP_DIRECT_SYSTEM_PROMPT}\n\n${baseTaskPrompt}\n${formatDisplayMeta(initialShot?.activeApp)}`;

          while (turn < maxTurns) {
            if (this.aborted || outerCtrl.signal.aborted) {
              emitStopped();
              return;
            }
            if (this.pendingSteering.length > 0 && turn > 0) {
              const steerNote = this.drainPendingSteeringNote();
              if (steerNote) {
                nextText = `${nextText}\n\n${steerNote}`;
              }
            }

            turn += 1;
            const reply = await acp.session.sendTurn(
              {
                text: nextText,
                imageBase64: nextImage,
                imageMimeType: "image/jpeg",
              },
              outerCtrl.signal,
            );
            await this.waitForInFlightMcpOps();
            if (this.aborted || outerCtrl.signal.aborted) {
              emitStopped();
              return;
            }

            const parsed = parseAcpDirectTurn(reply);

            if (parsed.kind === "invalid") {
              invalidRetries += 1;
              if (invalidRetries <= 2) {
                nextImage = undefined;
                nextText =
                  "Invalid JSON response. Do NOT call tools or add commentary. Reply with EXACTLY ONE valid JSON object (`actions`, `observe`, `dom`, `annotate`, or `done`).";
                continue;
              }
              finalOutcome = {
                summary: truncateInline(reply, 140) || this.t("Done.", "완료되었습니다."),
                modelLabel: acp.modelLabel,
              };
              break;
            }
            invalidRetries = 0;

            if (parsed.kind === "annotate") {
              const ann = this.mcpAnnotateScreen(parsed.shapes, parsed.display);
              if (parsed.done) {
                if (this.pendingSteering.length > 0) {
                  const fresh = await this.captureScreenshot(this.activeDisplay.index, 2_000).catch(() => null);
                  if (fresh?.frameHash) mcpState.lastCapturedFrameHash = fresh.frameHash;
                  nextImage = fresh?.base64Jpeg || undefined;
                  nextText = `${ann.summary}\n${formatDisplayMeta(fresh?.activeApp)}\n\n${this.drainPendingSteeringNote() ?? ""}`;
                  continue;
                }
                finalOutcome = {
                  summary: parsed.summary || ann.summary || this.t("Highlighted on screen.", "화면에 표시했습니다."),
                  modelLabel: acp.modelLabel,
                };
                break;
              }
              nextImage = undefined;
              nextText = `${ann.summary}${ann.steeringNote ? `\n\n${ann.steeringNote}` : ""}`;
              continue;
            }

            if (parsed.kind === "done" || parsed.kind === "plain_done") {
              if (this.pendingSteering.length > 0) {
                const steerNote = this.drainPendingSteeringNote();
                const fresh = await this.captureScreenshot(this.activeDisplay.index, 2_000).catch(() => null);
                if (fresh?.frameHash) mcpState.lastCapturedFrameHash = fresh.frameHash;
                nextImage = fresh?.base64Jpeg || undefined;
                nextText = `Previous turn finished, but user sent a follow-up steering instruction.\n${formatDisplayMeta(fresh?.activeApp)}\n\n${steerNote ?? ""}`;
                continue;
              }
              finalOutcome = {
                summary: parsed.summary || this.t("Done.", "완료되었습니다."),
                modelLabel: acp.modelLabel,
              };
              break;
            }

            if (parsed.kind === "actions") {
              if (parsed.annotate && parsed.annotate.length > 0) {
                this.mcpAnnotateScreen(parsed.annotate, parsed.display);
              }
              const res = await this.mcpExecuteActionBatch(
                parsed.actions,
                parsed.display,
                Boolean(parsed.skipScreenshot),
              );
              if (this.aborted || outerCtrl.signal.aborted) {
                emitStopped();
                return;
              }
              nextImage = res.base64Jpeg || undefined;
              const lines = [
                res.ok ? res.summary : `ERROR: ${res.error || res.summary}`,
                formatDisplayMeta(res.activeApp),
              ];
              if (res.steeringNote) lines.push("", res.steeringNote);
              nextText = lines.join("\n");
              continue;
            }

            if (parsed.kind === "observe") {
              const res = await this.mcpObserveScreen(Boolean(parsed.preferDom), parsed.display);
              if (this.aborted || outerCtrl.signal.aborted) {
                emitStopped();
                return;
              }
              nextImage = res.base64Jpeg || undefined;
              const lines = [formatDisplayMeta(res.activeApp)];
              if (res.domText) lines.push(res.domText);
              if (!res.ok && res.error) lines.unshift(`ERROR: ${res.error}`);
              if (res.steeringNote) lines.push("", res.steeringNote);
              nextText = lines.join("\n");
              continue;
            }

            if (parsed.kind === "dom") {
              const res = await this.mcpDomAct({
                mode: parsed.mode,
                actions: parsed.actions,
                risk: parsed.risk,
                riskReason: parsed.riskReason,
              });
              if (this.aborted || outerCtrl.signal.aborted) {
                emitStopped();
                return;
              }
              nextImage = res.base64Jpeg;
              const parts: string[] = [];
              if (!res.ok && res.error) parts.push(`ERROR: ${res.error}`);
              if (res.summary) parts.push(res.summary);
              if (res.collectedText) parts.push(`[collected]\n${res.collectedText}`);
              if (res.domText) parts.push(res.domText);
              if (res.steeringNote) parts.push(res.steeringNote);
              nextText = parts.join("\n\n") || "ok";
              continue;
            }
          }

          if (!finalOutcome) {
            finalOutcome = {
              summary: this.t(
                "Stopped — reached maximum steps.",
                "최대 단계 수에 도달해 작업을 마쳤습니다.",
              ),
              modelLabel: acp.modelLabel,
            };
          }
        } finally {
          acp.cleanup();
        }
      } else {
        let initialScreenshotBase64: string | undefined;
        let initialScreenMeta = "";
        const initialShot =
          this.consumePreCapturedScreenshot(2_500) ??
          (await this.captureScreenshot(undefined, 2_000).catch(() => null));
        if (initialShot?.frameHash) {
          mcpState.lastCapturedFrameHash = initialShot.frameHash;
        }
        if (initialShot?.base64Jpeg) {
          initialScreenshotBase64 = initialShot.base64Jpeg;
          initialScreenMeta = `\n[초기 화면 첨부됨: ${formatDisplayMeta(initialShot.activeApp)}] — 첫 화면이 이미 첨부되어 있으므로 screen_observe 없이 바로 조작할 수 있습니다.`;
          if (!this.isHybridDomEnabled()) {
            initialScreenMeta += "\n[빠른 UI 인식 꺼짐] browser_dom_act 는 사용할 수 없습니다. screen_act 만 사용하세요.";
          } else if (!(await this.domBridge?.isAvailable(initialShot.activeApp))) {
            const tree = await this.captureAxTree();
            if (tree.available && tree.elements.length > 0) {
              initialScreenMeta += `\n${this.presentAxTree(tree)}`;
            }
          }
        }

        while (passCount < maxPasses) {
          if (this.pendingSteering.length > 0) {
            appliedSteers.push(...this.pendingSteering.splice(0));
          }

          const basePrompt = buildCliTaskPrompt({
            originalPrompt: prompt,
            recentContext,
            executedActions: passCount > 0 ? mcpState.executedActions : undefined,
            steeringInstructions: appliedSteers,
          });
          const passPrompt =
            passCount === 0 && initialScreenMeta
              ? `${basePrompt}${initialScreenMeta}`
              : basePrompt;
          const passInitialShot = passCount === 0 ? initialScreenshotBase64 : undefined;
          passCount += 1;

          const passOutcome = await this.runExternalTask!({
            taskId,
            provider: selection.actionProvider,
            model: selection.actionModel,
            effort: selection.actionEffort,
            prompt: passPrompt,
            initialScreenshotBase64: passInitialShot,
            signal: outerCtrl.signal,
          });

          // Wait for any in-flight MCP screen/DOM op before checking late steering or exiting
          await this.waitForInFlightMcpOps();

          if (this.aborted || outerCtrl.signal.aborted) {
            emitStopped();
            return;
          }

          // Only restart if steering arrived AFTER the last MCP tool call (undelivered)
          if (this.pendingSteering.length > 0) {
            const lateSteers = this.pendingSteering.splice(0);
            appliedSteers.push(...lateSteers);
            mcpState.deliveredSteers.push(...lateSteers);
            mcpState.unchangedCount = 0;
            mcpState.failedCount = 0;
            console.log(
              `[Softdive] cli-late-steer task=${taskId} model=${primaryLabel} actions=${mcpState.executedActions.length} steers=${appliedSteers.length}`,
            );
            this.emitStatus(
              "running",
              primaryLabel,
              mcpState.executedActions.length,
              this.t("Applying live instruction", "실시간 지시 반영 중"),
            );
            continue;
          }

          finalOutcome = passOutcome ?? {
            summary: this.t("Done.", "완료되었습니다."),
            modelLabel: primaryLabel,
          };
          break;
        }
      }

      const completed = finalOutcome ?? {
        summary: this.t("Done.", "완료되었습니다."),
        modelLabel: primaryLabel,
      };
      this.recordRecentTask({
        taskId,
        prompt,
        actions: mcpState.executedActions,
        result: completed.summary,
        status: "completed",
      });
      if (!mcpState.hasAnnotations) {
        this.send({ type: "overlay_clear" });
      }
      this.send({
        type: "task_finished",
        taskId,
        status: "completed",
        summary: completed.summary,
        steps: mcpState.executedActions.length,
        estimatedUsd: 0,
      });
      this.emitStatus(
        "idle",
        completed.modelLabel,
        mcpState.executedActions.length,
        this.t("Ready", "준비 완료"),
      );
      this.onTaskEvent?.({
        type: "finished",
        taskId,
        summary: completed.summary,
      });
    } catch (err) {
      await this.waitForInFlightMcpOps();
      if (this.aborted || outerCtrl.signal.aborted) {
        emitStopped();
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.recordRecentTask({
        taskId,
        prompt,
        actions: mcpState.executedActions,
        result: message,
        status: "error",
      });
      this.send({ type: "overlay_clear" });
      this.send({
        type: "task_finished",
        taskId,
        status: "error",
        summary: message,
        steps: mcpState.executedActions.length,
        estimatedUsd: 0,
      });
      this.emitStatus("error", primaryLabel, 0, message);
      this.onTaskEvent?.({ type: "error", taskId, summary: message });
    } finally {
      if (this.cliMcpState === mcpState) {
        this.cliMcpState = null;
      }
      if (this.externalAbortController === outerCtrl) {
        this.externalAbortController = null;
      }
      if (this.activeTaskId === taskId) {
        this.activeTaskId = null;
        this.activePrompt = null;
        this.pendingSteering = [];
        this.resetUserInputYield();
      }
      this.keepAwake?.release(`task:${taskId}`);
      await this.domBridge?.releaseControl?.().catch(() => {});
    }
  }

  public mcpAnnotateScreen(
    rawShapes: Array<Record<string, unknown>>,
    display?: number,
  ): {
    ok: boolean;
    error?: string;
    count: number;
    summary: string;
    steeringNote?: string;
  } {
    if (!Array.isArray(rawShapes) || rawShapes.length === 0) {
      return { ok: false, error: "shapes array is empty", count: 0, summary: "No shapes provided" };
    }
    const target =
      (typeof display === "number"
        ? this.knownDisplays.find((d) => d.index === display)
        : undefined) ?? this.activeDisplay;
    const width = target.width > 0 ? target.width : this.screenWidth;
    const height = target.height > 0 ? target.height : this.screenHeight;
    const offsetX = target.originX;
    const offsetY = target.originY;
    const toGlobal = (nx: number, ny: number): Point2D => {
      const local = normalizedToScreen(nx, ny, width, height);
      return { x: local.x + offsetX, y: local.y + offsetY };
    };

    const shapes: OverlayShape[] = [];
    for (const raw of rawShapes) {
      const kindRaw = String(raw.kind ?? "");
      if (kindRaw !== "rect" && kindRaw !== "circle" && kindRaw !== "arrow" && kindRaw !== "polyline") {
        continue;
      }
      const shape: OverlayShape = {
        kind: kindRaw,
        label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : undefined,
        color: typeof raw.color === "string" && raw.color.trim() ? raw.color.trim() : undefined,
      };
      if (kindRaw === "rect") {
        const pt = toGlobal(Number(raw.x ?? 0), Number(raw.y ?? 0));
        shape.x = pt.x;
        shape.y = pt.y;
        shape.width = Math.max(12, Math.round((Number(raw.width ?? 80) / 1000) * width));
        shape.height = Math.max(12, Math.round((Number(raw.height ?? 40) / 1000) * height));
      } else if (kindRaw === "circle") {
        const pt = toGlobal(Number(raw.x ?? 0), Number(raw.y ?? 0));
        shape.x = pt.x;
        shape.y = pt.y;
        shape.radius = Math.max(10, Math.round((Number(raw.radius ?? 36) / 1000) * Math.min(width, height)));
      } else if (kindRaw === "arrow") {
        const p1 = toGlobal(Number(raw.x1 ?? 0), Number(raw.y1 ?? 0));
        const p2 = toGlobal(Number(raw.x2 ?? 0), Number(raw.y2 ?? 0));
        shape.x1 = p1.x;
        shape.y1 = p1.y;
        shape.x2 = p2.x;
        shape.y2 = p2.y;
      } else if (kindRaw === "polyline" && Array.isArray(raw.points)) {
        shape.points = raw.points
          .filter((p) => p && typeof p === "object")
          .map((p) => {
            const ptObj = p as Record<string, unknown>;
            return toGlobal(Number(ptObj.x ?? 0), Number(ptObj.y ?? 0));
          });
        if (shape.points.length < 2) continue;
      }
      shapes.push(shape);
    }
    if (shapes.length === 0) {
      return { ok: false, error: "no valid shapes", count: 0, summary: "No valid shapes" };
    }
    this.send({ type: "overlay_draw", shapes });
    if (this.cliMcpState) {
      this.cliMcpState.hasAnnotations = true;
    }
    if (this.activeTaskId !== null && !this.aborted) {
      this.emitStatus(
        "running",
        this.router.getCurrentModel(),
        this.cliMcpState?.executedActions.length ?? 0,
        this.t("Highlighted on screen", "화면에 표시함"),
      );
    }
    return {
      ok: true,
      count: shapes.length,
      summary: this.t(
        `Highlighted ${shapes.length} item(s) on screen`,
        `화면에 ${shapes.length}개 안내 표시 완료`,
      ),
      steeringNote: this.drainPendingSteeringNote(),
    };
  }

  public async mcpObserveScreen(
    preferDom = false,
    display?: number,
  ): Promise<{
    ok: boolean;
    error?: string;
    activeApp?: string;
    screenWidth?: number;
    screenHeight?: number;
    displayIndex?: number;
    originX?: number;
    originY?: number;
    displays?: DisplayInfo[];
    base64Jpeg?: string;
    domText?: string;
    steeringNote?: string;
  }> {
    return this.trackMcpOp(async () => {
      try {
        if (this.activeTaskId !== null && !this.aborted) {
          this.emitStatus(
            "running",
            this.router.getCurrentModel(),
            this.cliMcpState?.executedActions.length ?? 0,
            typeof display === "number" && display > 1
              ? this.t(`Checking display ${display}`, `화면 ${display} 확인 중`)
              : this.t("Checking screen", "화면 확인 중"),
          );
        }
        const hasWorkingDisplay = Boolean(this.cliMcpState?.lastCapturedFrameHash);
        const shot = await this.captureScreenshot(
          display ?? (hasWorkingDisplay ? this.activeDisplay.index : undefined),
        );
        if (this.cliMcpState && shot.frameHash) {
          this.cliMcpState.lastCapturedFrameHash = shot.frameHash;
        }
        const displayMeta = {
          displayIndex: this.activeDisplay.index,
          originX: this.activeDisplay.originX,
          originY: this.activeDisplay.originY,
          ...(this.knownDisplays.length > 0 ? { displays: this.knownDisplays } : {}),
        };
        let domText: string | undefined;
        if (this.isHybridDomEnabled()) {
          if (this.domBridge && (await this.domBridge.isAvailable(shot.activeApp))) {
            try {
              const snap = await this.domBridge.captureSnapshot({ allowAutoCreate: false });
              domText = formatDomSnapshotForPrompt(snap);
              if (preferDom && !snap.hasInteractiveCanvas) {
                return {
                  ok: true,
                  activeApp: shot.activeApp,
                  screenWidth: shot.screenWidth,
                  screenHeight: shot.screenHeight,
                  ...displayMeta,
                  domText,
                  steeringNote: this.drainPendingSteeringNote(),
                };
              }
            } catch {
              // Fall back to screenshot cleanly
            }
          } else {
            const axTree = await this.captureAxTree();
            if (axTree.available && axTree.elements.length > 0) {
              domText = this.presentAxTree(axTree);
              if (preferDom && axTree.elements.length >= 3) {
                return {
                  ok: true,
                  activeApp: shot.activeApp,
                  screenWidth: shot.screenWidth,
                  screenHeight: shot.screenHeight,
                  ...displayMeta,
                  domText,
                  steeringNote: this.drainPendingSteeringNote(),
                };
              }
            }
          }
        }
        return {
          ok: true,
          activeApp: shot.activeApp,
          screenWidth: shot.screenWidth,
          screenHeight: shot.screenHeight,
          ...displayMeta,
          base64Jpeg: shot.base64Jpeg,
          domText,
          steeringNote: this.drainPendingSteeringNote(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  private async waitSettle(ms: number): Promise<void> {
    if (ms <= 0 || this.aborted || this.pendingSteering.length > 0) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      const poll = setInterval(() => {
        if (this.aborted || this.pendingSteering.length > 0) {
          finish();
        }
      }, 25);
    });
  }

  public async mcpExecuteActionBatch(
    rawActions: Array<Record<string, unknown>>,
    display?: number,
    skipScreenshot = false,
  ): Promise<{
    ok: boolean;
    error?: string;
    executed: number;
    total: number;
    summary: string;
    activeApp?: string;
    screenWidth?: number;
    screenHeight?: number;
    displayIndex?: number;
    originX?: number;
    originY?: number;
    displays?: DisplayInfo[];
    base64Jpeg?: string;
    steeringNote?: string;
  }> {
    if (!Array.isArray(rawActions) || rawActions.length === 0) {
      return {
        ok: false,
        error: "actions array is empty",
        executed: 0,
        total: 0,
        summary: "No actions provided",
      };
    }
    return this.trackMcpOp(async () => {
      let executed = 0;
      const doneNotes: string[] = [];

      try {
        if (typeof display === "number" && display !== this.activeDisplay.index) {
          const matched = this.knownDisplays.find((d) => d.index === display);
          if (matched) {
            this.activeDisplay = { ...matched };
          } else {
            await this.captureScreenshot(display);
          }
        }
        const opensUrl = rawActions.some((a) => a.action === "open" && a.url);
        const beforeOpen = opensUrl && this.isHybridDomEnabled() ? await this.captureAxTree() : null;
        const target = { ...this.activeDisplay };
        const width = target.width > 0 ? target.width : this.screenWidth;
        const height = target.height > 0 ? target.height : this.screenHeight;
        const offsetX = target.originX;
        const offsetY = target.originY;
        const displayMeta = () => ({
          displayIndex: this.activeDisplay.index,
          originX: this.activeDisplay.originX,
          originY: this.activeDisplay.originY,
          ...(this.knownDisplays.length > 0 ? { displays: this.knownDisplays } : {}),
        });

        for (let i = 0; i < rawActions.length; i++) {
          if (this.aborted) {
            return {
              ok: false,
              error: `Aborted (${this.abortReason ?? "menu_stop"})`,
              executed,
              total: rawActions.length,
              summary: `Aborted after ${executed}/${rawActions.length}`,
            };
          }
          if (this.pendingSteering.length > 0) {
            const postShot = await this.captureScreenshot(target.index);
            if (this.cliMcpState && postShot.frameHash) {
              this.cliMcpState.lastCapturedFrameHash = postShot.frameHash;
            }
            const steeringNote = this.drainPendingSteeringNote();
            return {
              ok: true,
              executed,
              total: rawActions.length,
              summary:
                executed > 0
                  ? `Executed ${executed}/${rawActions.length} before user steering`
                  : "Skipped stale action batch for new user instruction",
              activeApp: postShot.activeApp,
              screenWidth: postShot.screenWidth,
              screenHeight: postShot.screenHeight,
              ...displayMeta(),
              base64Jpeg: postShot.base64Jpeg,
              steeringNote,
            };
          }
          if (this.userYieldOccurredSinceLastCapture || Date.now() < this.userYieldUntil) {
            await this.waitForUserInputYield();
            if (this.aborted) {
              return {
                ok: false,
                error: `Aborted (${this.abortReason ?? "menu_stop"})`,
                executed,
                total: rawActions.length,
                summary: `Aborted after ${executed}/${rawActions.length}`,
              };
            }
            this.userYieldOccurredSinceLastCapture = false;
            this.emitStatus(
              "running",
              this.router.getCurrentModel(),
              executed,
              this.t("Checking screen after your input", "사용자 조작 후 화면 확인 중"),
            );
            const postShot = await this.captureScreenshot(target.index);
            if (this.cliMcpState && postShot.frameHash) {
              this.cliMcpState.lastCapturedFrameHash = postShot.frameHash;
            }
            return {
              ok: true,
              executed,
              total: rawActions.length,
              summary:
                executed > 0
                  ? `Executed ${executed}/${rawActions.length} before user took control; user finished interacting — inspect this fresh screen and continue remaining work without undoing user changes.`
                  : "Yielded to user input before executing; user finished interacting — inspect this fresh screen and continue remaining work without undoing user changes.",
              activeApp: postShot.activeApp,
              screenWidth: postShot.screenWidth,
              screenHeight: postShot.screenHeight,
              ...displayMeta(),
              base64Jpeg: postShot.base64Jpeg,
              steeringNote: this.drainPendingSteeringNote(),
            };
          }
          const item = rawActions[i] ?? {};
          const name = String(item.action ?? "");
          const mapped = this.mapPlannedAction({ name, args: item }, width, height, offsetX, offsetY);
          const safety = evaluateActionSafety(
            mapped.action,
            item,
            undefined,
            {
              currentUrl: typeof item.url === "string" ? item.url : undefined,
              protectedDomains: this.config.protectedDomains,
            },
          );
          if (safety.requiresApproval) {
            const reason = safety.reason ?? this.t("Confirm sensitive action", "민감 작업 확인");
            this.emitStatus("waiting_approval", this.router.getCurrentModel(), executed, reason);
            const approved = await this.requestApproval(
              mapped.params.intent || name,
              reason,
              `${mapped.action}${mapped.params.text ? `: "${mapped.params.text}"` : ""}`,
            );
            if (!approved) {
              if (this.cliMcpState?.steeredApproval || this.pendingSteering.length > 0) {
                if (this.cliMcpState) this.cliMcpState.steeredApproval = false;
                const postShot = await this.captureScreenshot(target.index);
                if (this.cliMcpState && postShot.frameHash) {
                  this.cliMcpState.lastCapturedFrameHash = postShot.frameHash;
                }
                const steeringNote = this.drainPendingSteeringNote();
                return {
                  ok: true,
                  executed,
                  total: rawActions.length,
                  summary: "Previous approval cancelled by new user instruction",
                  activeApp: postShot.activeApp,
                  screenWidth: postShot.screenWidth,
                  screenHeight: postShot.screenHeight,
                  ...displayMeta(),
                  base64Jpeg: postShot.base64Jpeg,
                  steeringNote,
                };
              }
              return {
                ok: false,
                error: `User denied action (${reason})`,
                executed,
                total: rawActions.length,
                summary: `Denied at step ${i + 1}: ${reason}`,
              };
            }
            if (!this.aborted && this.pendingSteering.length === 0) {
              this.emitStatus(
                "running",
                this.router.getCurrentModel(),
                executed,
                this.t("Approved — continuing", "승인됨 - 계속 진행 중"),
              );
            }
          }
          if (this.pendingSteering.length > 0) {
            const postShot = await this.captureScreenshot(target.index);
            if (this.cliMcpState && postShot.frameHash) {
              this.cliMcpState.lastCapturedFrameHash = postShot.frameHash;
            }
            const steeringNote = this.drainPendingSteeringNote();
            return {
              ok: true,
              executed,
              total: rawActions.length,
              summary:
                executed > 0
                  ? `Executed ${executed}/${rawActions.length} before user steering`
                  : "Skipped stale action batch for new user instruction",
              activeApp: postShot.activeApp,
              screenWidth: postShot.screenWidth,
              screenHeight: postShot.screenHeight,
              ...displayMeta(),
              base64Jpeg: postShot.base64Jpeg,
              steeringNote,
            };
          }
          if (mapped.params.x !== undefined && mapped.params.y !== undefined) {
            this.send({
              type: "overlay_show",
              x: mapped.params.x,
              y: mapped.params.y,
              width: 36,
              height: 36,
              intent: mapped.params.intent || name,
              model: this.router.getCurrentModel(),
              step: i + 1,
            });
          }
          if (this.activeTaskId !== null && !this.aborted) {
            this.emitStatus(
              "running",
              this.router.getCurrentModel(),
              executed,
              describeMcpActionCaption(mapped.action, mapped.params.intent, this.getUiLanguage()),
            );
          }
          const res = await this.executeAction(mapped.action, mapped.params);
          if (!res.ok) {
            let recoveryHint = "";
            if (this.cliMcpState) {
              this.cliMcpState.failedCount += 1;
              if (this.cliMcpState.failedCount >= 2) {
                this.cliMcpState.failedCount = 0;
                recoveryHint = ` (Hint: ${mapped.action} failed twice; inspect the current screen and try a different approach or element.)`;
              }
            }
            return {
              ok: false,
              error: `${res.error || `Action ${mapped.action} failed`}${recoveryHint}`,
              executed,
              total: rawActions.length,
              summary: `Failed at step ${i + 1} (${mapped.action}): ${res.error ?? "unknown"}${recoveryHint}`,
              steeringNote: this.drainPendingSteeringNote(),
            };
          }
          executed += 1;
          doneNotes.push(mapped.action);
          if (this.cliMcpState) {
            this.cliMcpState.failedCount = 0;
            this.cliMcpState.executedActions.push(mapped.params.intent || mapped.action);
          }
        }

        const allowSkipScreenshot =
          skipScreenshot &&
          (rawActions.length >= 2 ||
            doneNotes.some((a) => a === "draw_path" || a === "drag"));
        if (allowSkipScreenshot && this.pendingSteering.length === 0) {
          return {
            ok: true,
            executed,
            total: rawActions.length,
            summary: `Executed ${executed}/${rawActions.length}: ${doneNotes.join(" -> ")} (screenshot skipped)`,
            ...displayMeta(),
            steeringNote: this.drainPendingSteeringNote(),
          };
        }

        const lastAction = doneNotes[doneNotes.length - 1];
        const shouldSettle =
          executed > 0 && lastAction !== "wait" && lastAction !== "move";
        const prevCapturedHash = this.cliMcpState?.lastCapturedFrameHash || "";
        const openedWindow = doneNotes.includes("open");
        if (lastAction === "open" && this.isHybridDomEnabled()) {
          await this.waitForUiToSettle(beforeOpen, opensUrl);
        } else if (shouldSettle) {
          await this.waitSettle(this.postActionSettleMs);
        }
        const postDisplay = openedWindow ? "focused_window" : target.index;
        let postShot = await this.captureScreenshot(postDisplay);
        if (
          shouldSettle &&
          prevCapturedHash &&
          postShot.frameHash === prevCapturedHash &&
          this.postActionRetryMs > 0 &&
          !this.aborted &&
          this.pendingSteering.length === 0
        ) {
          await this.waitSettle(this.postActionRetryMs);
          if (!this.aborted && this.pendingSteering.length === 0) {
            postShot = await this.captureScreenshot(postDisplay);
          }
        }
        if (this.cliMcpState && postShot.frameHash) {
          this.cliMcpState.lastCapturedFrameHash = postShot.frameHash;
        }
        if (this.userYieldOccurredSinceLastCapture || Date.now() < this.userYieldUntil) {
          await this.waitForUserInputYield();
          if (!this.aborted && this.pendingSteering.length === 0) {
            this.userYieldOccurredSinceLastCapture = false;
            this.emitStatus(
              "running",
              this.router.getCurrentModel(),
              executed,
              this.t("Checking screen after your input", "사용자 조작 후 화면 확인 중"),
            );
            postShot = await this.captureScreenshot(postDisplay);
            if (this.cliMcpState && postShot.frameHash) {
              this.cliMcpState.lastCapturedFrameHash = postShot.frameHash;
            }
          }
        }
        let recoveryHint = "";
        if (this.cliMcpState && postShot.frameHash) {
          if (this.cliMcpState.lastFrameHash === postShot.frameHash) {
            this.cliMcpState.unchangedCount += 1;
            if (this.cliMcpState.unchangedCount >= 2) {
              this.cliMcpState.unchangedCount = 0;
              recoveryHint =
                " (Hint: screen has not changed for 2 consecutive batches; verify the target coordinates, focus, or try keyboard/DOM control.)";
            }
          } else {
            this.cliMcpState.lastFrameHash = postShot.frameHash;
            this.cliMcpState.unchangedCount = 0;
          }
        }
        return {
          ok: true,
          executed,
          total: rawActions.length,
          summary: `Executed ${executed}/${rawActions.length}: ${doneNotes.join(" -> ")}${recoveryHint}`,
          activeApp: postShot.activeApp,
          screenWidth: postShot.screenWidth,
          screenHeight: postShot.screenHeight,
          ...displayMeta(),
          base64Jpeg: postShot.base64Jpeg,
          steeringNote: this.drainPendingSteeringNote(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          executed,
          total: rawActions.length,
          summary: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  private async executeAxDomAct(opts: {
    mode: "snapshot" | "act";
    actions?: DomAction[];
    risk?: string;
    riskReason?: string;
  }): Promise<DomActResponse> {
    const before = await this.captureAxTree();
    if (!before.available) {
      return {
        ok: false,
        error: "Accessibility UI tree is unavailable; use screen_observe and screen_act instead.",
      };
    }
    if (opts.mode === "snapshot") {
      this.emitRunningStatus(this.t("Reading UI tree", "화면 요소 읽는 중"));
      return {
        ok: true,
        summary: `AX UI tree: ${before.appName}${before.windowTitle ? ` — ${before.windowTitle}` : ""} (${before.elements.length} elements)`,
        domText: this.presentAxTree(before),
        steeringNote: this.drainPendingSteeringNote(),
      };
    }

    const actions = opts.actions ?? [];
    if (this.pendingSteering.length > 0) {
      return this.presentFreshAxState("Skipped stale UI action batch for new user instruction");
    }

    const hasSecureFill = actions.some((a) => {
      if (a.op !== "fill") return false;
      const target = findAxTarget(a, this.shownAxTree?.elements ?? [], before.elements);
      return target.kind === "found" && target.element.role === "secure_textfield";
    });
    if (opts.risk === "irreversible" || hasSecureFill) {
      const reason =
        opts.riskReason?.trim() ||
        (hasSecureFill
          ? this.t("Confirm password/credential input", "비밀번호·인증 정보 입력 확인")
          : this.t("Confirm sensitive UI action", "민감 화면 작업 확인"));
      this.emitStatus("waiting_approval", this.router.getCurrentModel(), 0, reason);
      const approved = await this.requestApproval(
        actions[0]?.intent || this.t("UI action", "화면 조작"),
        reason,
        `ax_act (${actions.length})`,
      );
      if (!approved) {
        if (this.cliMcpState?.steeredApproval || this.pendingSteering.length > 0) {
          if (this.cliMcpState) this.cliMcpState.steeredApproval = false;
          return this.presentFreshAxState("Previous UI approval cancelled by new user instruction");
        }
        return { ok: false, error: `User denied action (${reason})` };
      }
      this.emitRunningStatus(this.t("Approved — continuing", "승인됨 - 계속 진행 중"));
    }

    let executed = 0;
    let failure: string | undefined;
    for (const [i, act] of actions.entries()) {
      if (this.userYieldOccurredSinceLastCapture || Date.now() < this.userYieldUntil) {
        await this.waitForUserInputYield();
        if (!this.aborted) {
          this.userYieldOccurredSinceLastCapture = false;
          return this.presentFreshAxState(
            `Executed ${executed}/${actions.length} before user took control; inspect this fresh state and continue remaining work without undoing user changes.`,
          );
        }
      }
      if (this.aborted) {
        failure = `Aborted (${this.abortReason ?? "menu_stop"})`;
        break;
      }
      if (this.pendingSteering.length > 0) break;
      this.emitRunningStatus(
        act.intent?.trim() ? truncateInline(act.intent.trim(), 44) : this.t("Acting on UI element", "요소 조작 중"),
      );
      if (i > 0 && SCREEN_CHANGING_OPS.has(actions[i - 1]!.op)) {
        await this.waitSettle(Math.min(80, this.postActionSettleMs));
      }
      failure = await this.runAxAction(act, before, i + 1, hasSecureFill || opts.risk === "irreversible");
      if (failure) break;
      executed += 1;
      this.cliMcpState?.executedActions.push(act.intent || act.op);
    }

    const lastOp = actions[executed - 1]?.op;
    let settled: AxTree | undefined;
    if (lastOp && SCREEN_CHANGING_OPS.has(lastOp)) {
      settled = await this.waitForUiToSettle(before, lastOp === "goto");
    } else if (lastOp && lastOp !== "wait" && lastOp !== "wait_for") {
      await this.waitSettle(this.postActionSettleMs);
    }
    const fresh = await this.presentFreshAxState(
      failure ? `AX partial ${executed}/${actions.length}: ${failure}` : `AX executed ${executed}/${actions.length}`,
      failure ? undefined : settled,
    );
    return { ...fresh, ok: !failure, error: failure };
  }

  private async presentFreshAxState(summary: string, settled?: AxTree): Promise<DomActResponse> {
    const shot = await this.captureScreenshot("focused_window");
    if (this.cliMcpState && shot.frameHash) this.cliMcpState.lastCapturedFrameHash = shot.frameHash;
    const tree = settled ?? (await this.captureAxTree());
    return {
      ok: true,
      summary,
      domText: tree.available ? this.presentAxTree(tree) : undefined,
      base64Jpeg: shot.base64Jpeg || undefined,
      steeringNote: this.drainPendingSteeringNote(),
    };
  }

  private emitRunningStatus(message: string): void {
    if (this.activeTaskId === null || this.aborted || this.pendingSteering.length > 0) return;
    this.emitStatus(
      "running",
      this.router.getCurrentModel(),
      this.cliMcpState?.executedActions.length ?? 0,
      message,
    );
  }

  private async waitForMenuOption(title: string): Promise<AXTreeElement | undefined> {
    const deadline = Date.now() + 900;
    while (Date.now() < deadline && !this.aborted) {
      await this.waitSettle(Math.min(100, this.postActionSettleMs));
      const { elements } = await this.captureAxTree();
      const options = elements.filter((el) => el.role === "menuitem" && el.title.trim() === title);
      if (options.length === 1) return options[0];
    }
    return undefined;
  }

  // A closing menu swallows the next click or keystroke.
  private async waitForMenuToClose(item: AXTreeElement): Promise<void> {
    const deadline = Date.now() + 900;
    while (Date.now() < deadline && !this.aborted) {
      await this.waitSettle(Math.min(100, this.postActionSettleMs));
      const { elements } = await this.captureAxTree();
      if (!elements.some((el) => el.role === "menuitem" && el.x === item.x && el.y === item.y)) return;
    }
  }

  private async runAxAction(
    act: DomAction,
    before: AxTree,
    step: number,
    isApproved: boolean,
  ): Promise<string | undefined> {
    const run = async (action: ActionType, params: ActionParams): Promise<string | undefined> => {
      const res = await this.executeAction(action, { ...params, intent: act.intent });
      return res.ok ? undefined : res.error || `${action}_failed`;
    };

    switch (act.op) {
      case "wait": {
        const durationMs = Math.max(50, Math.min(5_000, Math.round(Number(act.durationMs) || 500)));
        await this.waitForUiToSettle(before, true, durationMs);
        return undefined;
      }
      case "press":
        return run("key_combo", { keys: normalizeShellKeyCombo(act.key?.trim() || "Return") });
      case "goto": {
        if (!act.url) return "goto requires url";
        if (!this.isBrowserAppName(before.appName)) {
          return `goto is only supported in browser apps (active: ${before.appName})`;
        }
        return (
          (await run("key_combo", { keys: "cmd+l" })) ??
          (await run("type", { text: act.url, clearBeforeTyping: true, pressEnter: true }))
        );
      }
      case "wait_for": {
        const target = await this.locateAxTarget(act, Math.max(200, Math.min(10_000, act.timeoutMs ?? 5_000)));
        return target.kind === "missing" ? `wait_for timed out: ${target.reason}` : undefined;
      }
      case "scroll": {
        const magnitude = typeof act.amount === "number" && act.amount > 0 ? act.amount : 360;
        return run("scroll", { direction: act.direction === "up" ? "up" : "down", magnitude });
      }
      case "click":
      case "fill": {
        const target = await this.locateAxTarget(act, 600);
        if (target.kind !== "found") {
          return `${target.reason}. Pick from the fresh UI tree or use screen_act.`;
        }
        const el = target.element;
        if (act.op === "fill" && el.role === "secure_textfield" && !isApproved) {
          return `${el.ref} is a password field; send this fill in its own call so the user can approve it`;
        }
        this.send({
          type: "overlay_show",
          x: el.x,
          y: el.y,
          width: Math.max(24, Math.min(240, el.width || 36)),
          height: Math.max(20, Math.min(120, el.height || 36)),
          intent: act.intent || el.title || act.op,
          model: this.router.getCurrentModel(),
          step,
        });
        if (act.op === "click") {
          const failure = await run("click", { x: el.x, y: el.y });
          if (el.role === "menuitem") await this.waitForMenuToClose(el);
          return failure;
        }
        return run("type", { x: el.x, y: el.y, text: act.value ?? "", clearBeforeTyping: true, pressEnter: false });
      }
      case "select": {
        const target = await this.locateAxTarget(act, 600);
        if (target.kind !== "found") {
          return `${target.reason}. Pick from the fresh UI tree or use screen_act.`;
        }
        const wanted = act.value?.trim() ?? "";
        if (target.element.value?.trim() === wanted) return undefined;
        const failure = await run("click", { x: target.element.x, y: target.element.y });
        if (failure) return failure;
        const option = await this.waitForMenuOption(wanted);
        if (!option) return `the list is open; choose "${wanted}" on the attached screen, then continue`;
        const optionFailure = await run("click", { x: option.x, y: option.y });
        await this.waitForMenuToClose(option);
        return optionFailure;
      }
      default:
        return `Unsupported op '${act.op}' in AX UI mode; use screen_act instead.`;
    }
  }

  public async mcpDomAct(opts: {
    mode?: "snapshot" | "act";
    actions?: DomAction[];
    risk?: string;
    riskReason?: string;
  }): Promise<DomActResponse> {
    if (!this.isHybridDomEnabled()) {
      return {
        ok: false,
        error: "Fast UI recognition is disabled in Settings; use screen_observe and screen_act instead.",
      };
    }
    return this.trackMcpOp(async () => {
      try {
        const mode = opts.mode === "act" && Array.isArray(opts.actions) && opts.actions.length > 0
          ? "act"
          : "snapshot";

        const useEgoDom = Boolean(
          this.domBridge && (await this.domBridge.isAvailable(await this.frontmostAppName())),
        );
        const guard = (opts.actions ?? [])
          .map((a) =>
            evaluateActionSafety(a.op, { value: a.value, key: a.key }, undefined, {
              currentUrl: a.url,
              protectedDomains: this.config.protectedDomains,
            }),
          )
          .find((safety) => safety.requiresApproval);
        const risk = guard ? "irreversible" : opts.risk;
        const riskReason = opts.riskReason?.trim() || guard?.reason;

        if (!useEgoDom) {
          return await this.executeAxDomAct({
            mode,
            actions: opts.actions,
            risk,
            riskReason,
          });
        }

        if (mode === "snapshot") {
          if (this.activeTaskId !== null && !this.aborted) {
            this.emitStatus(
              "running",
              this.router.getCurrentModel(),
              this.cliMcpState?.executedActions.length ?? 0,
              this.t("Reading web page", "웹 페이지 읽는 중"),
            );
          }
          const snap = await this.domBridge!.captureSnapshot({ allowAutoCreate: false });
          return {
            ok: true,
            summary: `DOM snapshot: ${snap.title || snap.url}`,
            domText: formatDomSnapshotForPrompt(snap),
            steeringNote: this.drainPendingSteeringNote(),
          };
        }
        if (this.pendingSteering.length > 0) {
          const snap = await this.domBridge!.captureSnapshot({ allowAutoCreate: false });
          return {
            ok: true,
            summary: "Skipped stale DOM batch for new user instruction",
            domText: formatDomSnapshotForPrompt(snap),
            steeringNote: this.drainPendingSteeringNote(),
          };
        }
        if (risk === "irreversible") {
          const reason = riskReason || this.t("Confirm sensitive browser action", "민감 브라우저 작업 확인");
          this.emitStatus("waiting_approval", this.router.getCurrentModel(), 0, reason);
          const approved = await this.requestApproval(
            opts.actions![0]?.intent || "브라우저 작업",
            reason,
            `dom_act (${opts.actions!.length})`,
          );
          if (!approved) {
            if (this.cliMcpState?.steeredApproval || this.pendingSteering.length > 0) {
              if (this.cliMcpState) this.cliMcpState.steeredApproval = false;
              const snap = await this.domBridge!.captureSnapshot({ allowAutoCreate: false });
              return {
                ok: true,
                summary: "Previous DOM approval cancelled by new user instruction",
                domText: formatDomSnapshotForPrompt(snap),
                steeringNote: this.drainPendingSteeringNote(),
              };
            }
            return {
              ok: false,
              error: `User denied action (${reason})`,
            };
          }
          if (!this.aborted && this.pendingSteering.length === 0) {
            this.emitStatus(
              "running",
              this.router.getCurrentModel(),
              0,
              this.t("Approved — continuing", "승인됨 - 계속 진행 중"),
            );
          }
        }
        if (this.pendingSteering.length > 0) {
          const snap = await this.domBridge!.captureSnapshot({ allowAutoCreate: false });
          return {
            ok: true,
            summary: "Skipped stale DOM batch for new user instruction",
            domText: formatDomSnapshotForPrompt(snap),
            steeringNote: this.drainPendingSteeringNote(),
          };
        }
        if (this.userYieldOccurredSinceLastCapture || Date.now() < this.userYieldUntil) {
          await this.waitForUserInputYield();
          if (this.aborted) {
            return { ok: false, error: `Aborted (${this.abortReason ?? "menu_stop"})` };
          }
          this.userYieldOccurredSinceLastCapture = false;
          const snap = await this.domBridge!.captureSnapshot({ allowAutoCreate: false });
          return {
            ok: true,
            summary: "Yielded to user input; inspect fresh DOM snapshot and continue remaining work.",
            domText: formatDomSnapshotForPrompt(snap),
            steeringNote: this.drainPendingSteeringNote(),
          };
        }
        if (this.activeTaskId !== null && !this.aborted) {
          const firstIntent = opts.actions![0]?.intent?.trim();
          this.emitStatus(
            "running",
            this.router.getCurrentModel(),
            this.cliMcpState?.executedActions.length ?? 0,
            firstIntent ? truncateInline(firstIntent, 44) : this.t("Updating web page", "웹 페이지 조작 중"),
          );
        }
        const res = await this.domBridge!.executeBatch(opts.actions!);
        let recoveryHint = "";
        if (this.cliMcpState) {
          const fp = computeDomFingerprint(res.snapshot);
          if (res.ok) {
            this.cliMcpState.failedCount = 0;
            this.cliMcpState.executedActions.push(
              opts.actions!.map((a) => a.intent || a.op).join(", "),
            );
            if (this.cliMcpState.lastDomFp === fp) {
              this.cliMcpState.unchangedCount += 1;
              if (this.cliMcpState.unchangedCount >= 2) {
                this.cliMcpState.unchangedCount = 0;
                recoveryHint =
                  " (Hint: DOM unchanged for 2 consecutive batches; re-check refs or try screen_observe/screen_act.)";
              }
            } else {
              this.cliMcpState.lastDomFp = fp;
              this.cliMcpState.unchangedCount = 0;
            }
          } else {
            this.cliMcpState.failedCount += 1;
            if (this.cliMcpState.failedCount >= 2) {
              this.cliMcpState.failedCount = 0;
              recoveryHint =
                " (Hint: DOM action failed twice; try a fresh snapshot or screen_act fallback.)";
            }
          }
        }
        return {
          ok: res.ok,
          error: res.error,
          summary: `${res.ok ? `DOM executed ${res.executed}/${res.total}` : `DOM partial ${res.executed}/${res.total}: ${res.error ?? ""}`}${recoveryHint}`,
          collectedText: res.collectedText,
          domText: formatDomSnapshotForPrompt(res.snapshot),
          steeringNote: this.drainPendingSteeringNote(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }
}
