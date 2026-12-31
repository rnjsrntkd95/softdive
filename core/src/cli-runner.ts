import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { AgyAcpClient, type AcpLiveSession } from "./acp-client.ts";
import {
  DEFAULT_LIVE_MODEL,
  LIVE_MODEL_CATALOG,
  type LiveModelOption,
  type SoftdiveConfig,
} from "./config.ts";

export type ActionProviderId = "antigravity" | "claude";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
};

export interface ProviderModelOption {
  id: string;
  label: string;
  badge?: string;
  supportedEfforts: ReasoningEffort[];
}

export interface ProviderStatusEntry {
  id: ActionProviderId;
  name: string;
  installed: boolean;
  loggedIn: boolean;
  enabled: boolean;
  accountLabel: string;
  statusText: string;
  billingHint: string;
  models: ProviderModelOption[];
}

export interface ProviderSelection {
  actionProvider: ActionProviderId;
  actionModel: string;
  actionEffort: ReasoningEffort;
  escalationEnabled: boolean;
  escalationProvider: ActionProviderId;
  escalationModel: string;
  escalationEffort: ReasoningEffort;
}

export interface ProviderSelectionPatch {
  actionProvider?: ActionProviderId;
  actionModel?: string;
  actionEffort?: ReasoningEffort;
  escalationEnabled?: boolean;
  escalationProvider?: ActionProviderId;
  escalationModel?: string;
  escalationEffort?: ReasoningEffort;
  liveModel?: string;
}

export interface ProvidersSnapshot {
  selection: ProviderSelection;
  enabledProviders: ActionProviderId[];
  live: {
    model: string;
    connected: boolean;
    freeTier: boolean;
    models: LiveModelOption[];
  };
  providers: ProviderStatusEntry[];
  isolatedHomes: {
    antigravity: string;
    claude: string;
  };
}

export const PROVIDER_MODEL_CATALOG: Record<ActionProviderId, ProviderModelOption[]> = {
  antigravity: [
    {
      id: "gemini-helium",
      label: "Gemini Helium",
      badge: "추천",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "gemini-4-hydrogen",
      label: "Gemini Hydrogen",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "gemini-4-carbon",
      label: "Gemini Carbon",
      supportedEfforts: ["low", "medium", "high"],
    },
    {
      id: "gemini-4-neon",
      label: "Gemini Neon",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
    },
  ],
  claude: [
    {
      id: "sonnet",
      label: "Claude Sonnet 5.6",
      badge: "추천",
      supportedEfforts: ["low", "medium", "high"],
    },
    {
      id: "haiku",
      label: "Claude Haiku 5.5",
      supportedEfforts: ["low", "medium", "high"],
    },
    {
      id: "opus",
      label: "Claude Opus 5.6",
      supportedEfforts: ["low", "medium", "high"],
    },
  ],
};

export const SOFTDIVE_CLI_SYSTEM_PROMPT = [
  "You control the user's macOS desktop strictly through Softdive MCP tools (`screen_observe`, `screen_act`, `browser_dom_act`).",
  "Do NOT call read_file on MCP schema JSON files — all Softdive MCP tool parameters are defined below:",
  "- `softdive.screen_observe`: `{ preferDom?: boolean, display?: number }` — captures current macOS screen (1-based `display` for multi-monitor) and optional macOS Accessibility UI tree snapshot.",
  "- `softdive.screen_act`: `{ display?: number, skip_screenshot?: boolean, actions: Array<{ action: 'click'|'double_click'|'right_click'|'move'|'drag'|'draw_path'|'type'|'key_combo'|'scroll'|'open'|'wait', x?: number, y?: number, end_x?: number, end_y?: number, points?: Array<{x:number,y:number}>, text?: string, press_enter?: boolean, clear_before_typing?: boolean, keys?: string, direction?: 'up'|'down'|'left'|'right', amount?: number, duration_ms?: number, app?: string, url?: string, risk?: 'safe'|'irreversible', risk_reason?: string }> }` — coordinates are normalized 0..1000. Set `skip_screenshot: true` ONLY on intermediate blind drawing strokes (`draw_path`/`drag`); never set it on clicks or interactive steps.",
  "- `softdive.browser_dom_act`: `{ mode?: 'snapshot'|'act', actions?: Array<{ op: 'click'|'fill'|'select'|'press'|'goto'|'scroll'|'scroll_collect'|'wait'|'wait_for', ref?: string, value?: string, key?: string, url?: string, direction?: 'down'|'up', amount?: number, durationMs?: number, matchText?: string, matchRole?: 'input'|'search'|'button'|'link'|'select'|'any', times?: number, timeoutMs?: number, intent: string }>, risk?: 'safe'|'irreversible', risk_reason?: string }` — control elements by name via the macOS Accessibility UI tree (browsers and native apps) using `ref` (@a1) or `matchText`. `fill` replaces the whole field value; use `screen_act` `type` to append.",
  "- `softdive.screen_annotate`: `{ display?: number, shapes: Array<{ kind: 'rect'|'circle'|'arrow'|'polyline', x?: number, y?: number, width?: number, height?: number, radius?: number, x1?: number, y1?: number, x2?: number, y2?: number, points?: Array<{x:number,y:number}>, label?: string, color?: string }> }` — draws persistent visual guide overlays (rect/circle/arrow/polyline + short label in the user's language) without clicking.",
  "",
  "Rules:",
  "- Act immediately and concisely; do NOT write verbose narration or filler.",
  "- If an initial screenshot is already attached to the prompt, act right away without calling `screen_observe` first.",
  "- Every act result already waits for the screen to settle and includes the resulting screenshot, so do not call `screen_observe` after it; add a `wait` only for content that loads slowly.",
  "- When the target is listed in the UI tree, use `browser_dom_act` with its `ref`; use `screen_act` for anything unlisted, canvases, games, or when Fast UI recognition is off.",
  "- Open apps, web pages, and System Settings panes with `action='open'` (`app` and/or `url`, e.g. `x-apple.systempreferences:com.apple.Displays-Settings.extension`) instead of Spotlight, the Dock, or the address bar. It returns once the window is ready, so do not add a `wait` after it.",
  "- Never paste the clipboard unless the user asked for its contents.",
  "- Use `screen_annotate` when the user asks to point out, highlight, or show where something is without clicking.",
  "- Batch multiple consecutive steps in a single `screen_act` or `browser_dom_act` call when predictable.",
  "- For curves, circles, arcs, or multi-segment strokes, use `screen_act` `action='draw_path'` with `points=[{x,y},...]` (up to 32 points per stroke) instead of short straight drags. Batch intermediate strokes with `skip_screenshot: true` and inspect after major phases to refine proportions and details.",
  "- When multiple displays are listed, pass `display=1|2|...` to view or act on a specific monitor.",
  "- If any tool response includes '[사용자 실시간 수정 지시]', immediately apply that new user instruction from the current screen without repeating prior steps.",
  "- Set `risk='irreversible'` and a brief `risk_reason` (1 line, <=40 chars, naming the concrete target, command, or amount) in the user's language before payment, deletion, or final submission.",
  "- If the user only states a preference or asks you to remember/forget something with no on-screen task to perform, do NOT click or manipulate the screen; finish immediately with a brief acknowledgement. If an on-screen task is included, perform the task normally.",
  "- Always verify the requested outcome actually took effect on screen before declaring completion, then reply in the user's language with 1 plain sentence (<=60 chars, no markdown, no bullets, no line breaks); use 2-3 short lines ONLY if the user explicitly asked a question or requested a summary/comparison.",
].join("\n");

const TEXT_PROMPT_SYSTEM_PROMPT =
  "Follow the instructions in the user message and reply with text only.";

export const SOFTDIVE_ACP_DIRECT_SYSTEM_PROMPT = [
  "You control the user's macOS desktop directly through Softdive's JSON protocol.",
  "CRITICAL: Do NOT call ANY tools (`read_file`, `run_command`, `screen_*`, etc.). Every screenshot is attached directly inline in the user message.",
  "Respond with EXACTLY ONE raw JSON object (no markdown prose outside JSON):",
  "- Act: `{\"actions\":[{\"action\":\"click|double_click|right_click|move|drag|draw_path|type|key_combo|scroll|open|wait\",\"x\":500,\"y\":300,\"end_x\":...,\"end_y\":...,\"points\":[{\"x\":...,\"y\":...}],\"text\":\"...\",\"press_enter\":true,\"clear_before_typing\":true,\"keys\":\"Return|Command+L\",\"direction\":\"up|down|left|right\",\"amount\":5,\"duration_ms\":500,\"app\":\"Notes\",\"url\":\"https://...\",\"intent\":\"brief intent in the user's language\",\"risk\":\"safe|irreversible\",\"risk_reason\":\"...\"}],\"display\":1,\"skip_screenshot\":false}`",
  "- Observe (switch display or read macOS Accessibility UI tree): `{\"observe\":{\"preferDom\":false,\"display\":1}}`",
  "- Fast UI (control by name via macOS Accessibility UI tree): `{\"dom\":{\"mode\":\"snapshot|act\",\"actions\":[{\"op\":\"click|fill|select|press|goto|scroll|scroll_collect|wait|wait_for\",\"ref\":\"...\",\"matchText\":\"...\",\"matchRole\":\"input|search|button|link|select|any\",\"value\":\"...\",\"key\":\"...\",\"url\":\"...\",\"intent\":\"...\"}],\"risk\":\"safe|irreversible\",\"risk_reason\":\"...\"}}`",
  "- Visual guide annotation (highlight without clicking): `{\"annotate\":[{\"kind\":\"rect|circle|arrow|polyline\",\"x\":500,\"y\":300,\"width\":80,\"height\":40,\"radius\":30,\"x1\":...,\"y1\":...,\"x2\":...,\"y2\":...,\"points\":[{\"x\":...,\"y\":...}],\"label\":\"short label in the user's language\",\"color\":\"#2DD4BF\"}],\"display\":1,\"done\":true,\"summary\":\"short summary in the user's language\"}`",
  "- Complete: `{\"done\":true,\"summary\":\"1 plain sentence <=60 chars in user's language (no markdown/bullets); 2-3 short lines only for explicit questions/summaries\"}`",
  "",
  "Rules:",
  "- All coordinates are normalized 0..1000 relative to the attached display.",
  "- Output actions immediately from the inline screenshot; never narrate.",
  "- Batch predictable consecutive actions inside one `actions` array.",
  "- Open apps, web pages, and System Settings panes with `action:\"open\"` (`app` and/or `url`, e.g. `x-apple.systempreferences:com.apple.Displays-Settings.extension`) instead of Spotlight, the Dock, or the address bar. It returns once the window is ready, so do not add a `wait` after it.",
  "- Never paste the clipboard unless the user asked for its contents.",
  "- For curves/circles/arcs, use `action:\"draw_path\"` with `points` (up to 32 points). Set `skip_screenshot:true` ONLY for intermediate blind drawing strokes (`draw_path`/`drag`); never set it on clicks or interactive steps.",
  "- When the user asks to point at or explain where something is without clicking, use `annotate`.",
  "- If a turn includes '[사용자 실시간 수정 지시]', immediately follow that new instruction from the current attached screenshot.",
  "- Set `risk:\"irreversible\"` and a brief `risk_reason` (1 line, <=40 chars, naming the concrete target, command, or amount) in the user's language before payment, deletion, or final submission.",
  "- If the user only states a preference or asks you to remember/forget something with no on-screen task to perform, do NOT act on the screen; return `{\"done\":true,\"summary\":\"...\"}` immediately. If an on-screen task is included, perform the task normally.",
  "- Always verify completion from the latest attached screenshot before returning `{\"done\":true,...}`.",
].join("\n");

const DEFAULT_SELECTION: ProviderSelection = {
  actionProvider: "antigravity",
  actionModel: "gemini-helium",
  actionEffort: "medium",
  escalationEnabled: false,
  escalationProvider: "antigravity",
  escalationModel: "gemini-helium",
  escalationEffort: "medium",
};

const VALID_EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

function parseLegacyModelAndEffort(
  provider: ActionProviderId,
  rawModel: unknown,
  rawEffort: unknown,
): { model: string; effort: ReasoningEffort } {
  const models = PROVIDER_MODEL_CATALOG[provider];
  let modelCandidate = typeof rawModel === "string" ? rawModel.trim() : "";
  let effortCandidate: ReasoningEffort =
    typeof rawEffort === "string" && VALID_EFFORTS.includes(rawEffort as ReasoningEffort)
      ? (rawEffort as ReasoningEffort)
      : "medium";

  // Migrate legacy suffixed model IDs (e.g. "gemini-helium-low" -> "gemini-helium" + "low")
  const suffixMatch = modelCandidate.match(/^(.*)-(low|medium|high|xhigh)$/);
  if (suffixMatch) {
    const base = suffixMatch[1]!;
    if (models.some((m) => m.id === base)) {
      modelCandidate = base;
      if (typeof rawEffort !== "string") {
        effortCandidate = suffixMatch[2] as ReasoningEffort;
      }
    }
  }

  const resolvedModel = models.some((m) => m.id === modelCandidate)
    ? modelCandidate
    : models[0]!.id;
  return {
    model: resolvedModel,
    effort: clampEffortForModel(provider, resolvedModel, effortCandidate),
  };
}

export function clampEffortForModel(
  provider: ActionProviderId,
  model: string,
  effort: ReasoningEffort,
): ReasoningEffort {
  const models = PROVIDER_MODEL_CATALOG[provider] ?? [];
  const entry = models.find((m) => m.id === model);
  if (!entry) return effort === "xhigh" ? "high" : effort;
  if (entry.supportedEfforts.includes(effort)) return effort;
  if (effort === "xhigh" && entry.supportedEfforts.includes("high")) return "high";
  return entry.supportedEfforts[entry.supportedEfforts.length - 1] ?? "low";
}

export function resolveCliModelInvocation(
  provider: ActionProviderId,
  model: string,
  effort: ReasoningEffort,
): { modelArg: string; effortArg?: "low" | "medium" | "high" } {
  const clamped = clampEffortForModel(provider, model, effort);
  if (provider === "antigravity") {
    return { modelArg: `${model}-${clamped}` };
  }
  return {
    modelArg: model,
    effortArg: clamped === "xhigh" ? "high" : clamped,
  };
}

interface CachedCliAuth {
  checkedAt: number;
  installed: boolean;
  loggedIn: boolean;
  accountLabel: string;
  statusText: string;
}

export function resolveProviderLabel(
  provider: ActionProviderId,
  model: string,
  effort?: ReasoningEffort,
): string {
  const models = PROVIDER_MODEL_CATALOG[provider] ?? [];
  const found = models.find((m) => m.id === model);
  const shortModel = found ? found.label : model;
  const effortSuffix = effort ? ` (${EFFORT_LABELS[clampEffortForModel(provider, model, effort)]})` : "";
  if (provider === "antigravity") return `AGY · ${shortModel}${effortSuffix}`;
  if (provider === "claude") return `Claude · ${shortModel}${effortSuffix}`;
  return `${shortModel}${effortSuffix}`;
}

function findBinary(name: string, extraPaths: string[]): string | null {
  const fromPath = Bun.which(name);
  if (fromPath && existsSync(fromPath)) return fromPath;
  for (const candidate of extraPaths) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findNvmClaudePaths(userHome: string): string[] {
  const results: string[] = [];
  const nvmDir = join(userHome, ".nvm/versions/node");
  try {
    if (existsSync(nvmDir)) {
      for (const ver of readdirSync(nvmDir).sort().reverse()) {
        results.push(join(nvmDir, ver, "bin/claude"));
      }
    }
  } catch {
  }
  return results;
}

export function resolveAgyBinary(userHome = homedir()): string | null {
  return findBinary("agy", [
    join(userHome, ".local/bin/agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ]);
}

export function resolveClaudeBinary(userHome = homedir()): string | null {
  return findBinary("claude", [
    ...findNvmClaudePaths(userHome),
    join(userHome, ".local/bin/claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ]);
}

export function resolveBunBinary(userHome = homedir()): string {
  if (process.execPath && process.execPath.endsWith("bun") && existsSync(process.execPath)) {
    return process.execPath;
  }
  return (
    findBinary("bun", [
      join(userHome, ".bun/bin/bun"),
      "/opt/homebrew/bin/bun",
      "/usr/local/bin/bun",
    ]) ?? "bun"
  );
}

export interface ProviderManagerOptions {
  baseDir?: string;
  userHome?: string;
  mockMode?: boolean;
  agyBinary?: string | null;
  claudeBinary?: string | null;
  authCacheTtlMs?: number;
}

export class ProviderManager {
  public readonly baseDir: string;
  public readonly agyHome: string;
  public readonly agyWorkspace: string;
  public readonly claudeConfigDir: string;
  public readonly claudeHome: string;
  public readonly claudeWorkspace: string;
  public readonly workspaceDir: string;
  public readonly claudeMcpConfigPath: string;
  public readonly settingsFilePath: string;

  private readonly userHome: string;
  private readonly mockMode: boolean;
  private readonly authCacheTtlMs: number;
  private readonly agyBinOverride?: string | null;
  private readonly claudeBinOverride?: string | null;

  private selection: ProviderSelection;
  private enabledProviders: ActionProviderId[] | null = null;
  private liveModel: string | null = null;
  private agyAuthCache: CachedCliAuth | null = null;
  private claudeAuthCache: CachedCliAuth | null = null;
  private agyAuthInFlight: Promise<CachedCliAuth> | null = null;
  private claudeAuthInFlight: Promise<CachedCliAuth> | null = null;
  private agyAuthEpoch = 0;
  private claudeAuthEpoch = 0;
  private loginProcs = new Map<string, ReturnType<typeof Bun.spawn>>();

  constructor(options?: ProviderManagerOptions) {
    this.userHome = options?.userHome ?? homedir();
    this.baseDir = resolve(options?.baseDir ?? join(this.userHome, ".softdive"));
    this.agyHome = this.baseDir;
    this.claudeConfigDir = join(this.baseDir, ".claude");
    this.claudeHome = this.claudeConfigDir;
    this.workspaceDir = join(this.baseDir, "workspace");
    this.agyWorkspace = this.workspaceDir;
    // Claude Code loads CLAUDE.md or AGENTS.md from its folder on top of --system-prompt, so it must not share agy's.
    this.claudeWorkspace = join(this.baseDir, "claude-workspace");
    this.claudeMcpConfigPath = join(this.claudeConfigDir, "mcp_config.json");
    this.settingsFilePath = join(this.baseDir, "provider-settings.json");
    this.mockMode = Boolean(options?.mockMode);
    this.authCacheTtlMs = options?.authCacheTtlMs ?? 60_000;
    this.agyBinOverride = options?.agyBinary;
    this.claudeBinOverride = options?.claudeBinary;
    const persisted = this.loadPersistedState();
    this.selection = persisted.selection;
    this.enabledProviders = persisted.enabledProviders;
    this.liveModel = persisted.liveModel;
  }

  public getAgyBinary(): string | null {
    if (this.agyBinOverride !== undefined) return this.agyBinOverride;
    return resolveAgyBinary(this.userHome);
  }

  public getClaudeBinary(): string | null {
    if (this.claudeBinOverride !== undefined) return this.claudeBinOverride;
    return resolveClaudeBinary(this.userHome);
  }

  public getSelection(): ProviderSelection {
    return { ...this.selection };
  }

  public loadSelection(): ProviderSelection {
    try {
      if (!existsSync(this.settingsFilePath)) {
        return { ...DEFAULT_SELECTION };
      }
      const raw = JSON.parse(readFileSync(this.settingsFilePath, "utf8")) as Record<string, unknown>;
      const rawProvider = raw.actionProvider;
      const actionProvider: ActionProviderId =
        rawProvider === "claude" ? "claude" : "antigravity";
      const parsedAction = parseLegacyModelAndEffort(
        actionProvider,
        rawProvider === "antigravity" || rawProvider === "claude"
          ? raw.actionModel
          : DEFAULT_SELECTION.actionModel,
        raw.actionEffort,
      );

      return {
        actionProvider,
        actionModel: parsedAction.model,
        actionEffort: parsedAction.effort,
        escalationEnabled: false,
        escalationProvider: actionProvider,
        escalationModel: parsedAction.model,
        escalationEffort: parsedAction.effort,
      };
    } catch {
      return { ...DEFAULT_SELECTION };
    }
  }

  private loadPersistedState(): {
    selection: ProviderSelection;
    enabledProviders: ActionProviderId[] | null;
    liveModel: string | null;
  } {
    const selection = this.loadSelection();
    try {
      if (!existsSync(this.settingsFilePath)) {
        return { selection, enabledProviders: null, liveModel: null };
      }
      const raw = JSON.parse(readFileSync(this.settingsFilePath, "utf8")) as Record<string, unknown>;
      let enabledProviders: ActionProviderId[] | null = null;
      if (Array.isArray(raw.enabledProviders)) {
        const seen = new Set<ActionProviderId>();
        const valid: ActionProviderId[] = [];
        for (const item of raw.enabledProviders) {
          if ((item === "antigravity" || item === "claude") && !seen.has(item)) {
            seen.add(item);
            valid.push(item);
          }
        }
        enabledProviders = valid;
      }
      const liveModel =
        typeof raw.liveModel === "string" &&
        LIVE_MODEL_CATALOG.some((m) => m.id === raw.liveModel)
          ? raw.liveModel
          : null;
      return { selection, enabledProviders, liveModel };
    } catch {
      return { selection, enabledProviders: null, liveModel: null };
    }
  }

  private persistState(): void {
    mkdirSync(this.baseDir, { recursive: true });
    const payload = {
      ...this.selection,
      ...(this.enabledProviders !== null ? { enabledProviders: this.enabledProviders } : {}),
      ...(this.liveModel !== null ? { liveModel: this.liveModel } : {}),
    };
    writeFileSync(this.settingsFilePath, JSON.stringify(payload, null, 2), "utf8");
  }

  public getLiveModel(fallback = DEFAULT_LIVE_MODEL): string {
    return this.liveModel ?? fallback;
  }

  public setLiveModel(model: string): string {
    const valid = LIVE_MODEL_CATALOG.some((m) => m.id === model)
      ? model
      : DEFAULT_LIVE_MODEL;
    this.liveModel = valid;
    this.persistState();
    return valid;
  }

  public getEnabledProviders(
    loggedInMap?: Partial<Record<ActionProviderId, boolean>>,
  ): ActionProviderId[] {
    if (this.enabledProviders !== null) {
      return [...this.enabledProviders];
    }
    const loggedIn = (["antigravity", "claude"] as const).filter((id) =>
      Boolean(loggedInMap?.[id]),
    );
    if (loggedIn.length > 0) {
      return [...loggedIn];
    }
    return [];
  }

  public addProvider(
    provider: ActionProviderId,
    loggedInMap?: Partial<Record<ActionProviderId, boolean>>,
  ): { selection: ProviderSelection; enabledProviders: ActionProviderId[] } {
    const current = this.getEnabledProviders(loggedInMap);
    const next = current.includes(provider) ? [...current] : [...current, provider];
    this.enabledProviders = next;
    if (current.length === 0) {
      const models = PROVIDER_MODEL_CATALOG[provider];
      const nextModel = models[0]!.id;
      const nextEffort = clampEffortForModel(provider, nextModel, "medium");
      this.selection = {
        actionProvider: provider,
        actionModel: nextModel,
        actionEffort: nextEffort,
        escalationEnabled: false,
        escalationProvider: provider,
        escalationModel: nextModel,
        escalationEffort: nextEffort,
      };
    }
    this.persistState();
    return {
      selection: this.getSelection(),
      enabledProviders: [...next],
    };
  }

  public removeProvider(
    provider: ActionProviderId,
    loggedInMap?: Partial<Record<ActionProviderId, boolean>>,
  ): { selection: ProviderSelection; enabledProviders: ActionProviderId[] } {
    const current = this.getEnabledProviders(loggedInMap);
    const next = current.filter((p) => p !== provider);
    this.enabledProviders = next;
    let nextSelection = { ...this.selection };

    if (nextSelection.actionProvider === provider && next.length > 0) {
      const fallback = next[0]!;
      const fbModel = PROVIDER_MODEL_CATALOG[fallback][0]!.id;
      nextSelection.actionProvider = fallback;
      nextSelection.actionModel = fbModel;
      nextSelection.actionEffort = clampEffortForModel(
        fallback,
        fbModel,
        nextSelection.actionEffort,
      );
    }

    nextSelection.escalationEnabled = false;
    nextSelection.escalationProvider = nextSelection.actionProvider;
    nextSelection.escalationModel = nextSelection.actionModel;
    nextSelection.escalationEffort = nextSelection.actionEffort;

    this.selection = nextSelection;
    this.persistState();
    return {
      selection: this.getSelection(),
      enabledProviders: [...next],
    };
  }

  public select(patch: ProviderSelectionPatch): ProviderSelection {
    const nextProvider: ActionProviderId =
      patch.actionProvider === "antigravity" || patch.actionProvider === "claude"
        ? patch.actionProvider
        : this.selection.actionProvider;
    const actionModels = PROVIDER_MODEL_CATALOG[nextProvider];
    const nextActionModel =
      patch.actionModel && actionModels.some((m) => m.id === patch.actionModel)
        ? patch.actionModel
        : patch.actionProvider && patch.actionProvider !== this.selection.actionProvider
          ? actionModels[0]!.id
          : actionModels.some((m) => m.id === this.selection.actionModel)
            ? this.selection.actionModel
            : actionModels[0]!.id;
    const nextActionEffort = clampEffortForModel(
      nextProvider,
      nextActionModel,
      patch.actionEffort && VALID_EFFORTS.includes(patch.actionEffort)
        ? patch.actionEffort
        : this.selection.actionEffort,
    );

    this.selection = {
      actionProvider: nextProvider,
      actionModel: nextActionModel,
      actionEffort: nextActionEffort,
      escalationEnabled: false,
      escalationProvider: nextProvider,
      escalationModel: nextActionModel,
      escalationEffort: nextActionEffort,
    };
    if (this.enabledProviders !== null) {
      if (
        patch.actionProvider &&
        (patch.actionProvider === "antigravity" || patch.actionProvider === "claude") &&
        !this.enabledProviders.includes(patch.actionProvider)
      ) {
        this.enabledProviders = [...this.enabledProviders, patch.actionProvider];
      }
    }
    this.persistState();
    return this.getSelection();
  }

  public getClaudeEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      HOME: this.userHome,
      CLAUDE_CONFIG_DIR: this.claudeConfigDir,
    };
  }

  private ensureAgyKeychainLink(): void {
    if (this.agyHome === this.userHome) return;
    const realKeychains = join(this.userHome, "Library", "Keychains");
    if (!existsSync(realKeychains)) return;
    const agyLibraryDir = join(this.agyHome, "Library");
    const agyKeychains = join(agyLibraryDir, "Keychains");
    try {
      mkdirSync(agyLibraryDir, { recursive: true });
      let exists = false;
      try {
        lstatSync(agyKeychains);
        exists = true;
      } catch {
        exists = false;
      }
      if (!exists) {
        symlinkSync(realKeychains, agyKeychains);
      }
    } catch {
    }
  }

  public ensureIsolatedHomes(
    coreUrl: string,
    mcpBridgePath: string,
    authToken?: string,
  ): void {
    // Migrate legacy ~/.softdive/agy-home/.gemini -> ~/.softdive/.gemini automatically
    const legacyAgyGemini = join(this.baseDir, "agy-home", ".gemini");
    const newAgyGemini = join(this.agyHome, ".gemini");
    if (existsSync(legacyAgyGemini) && !existsSync(newAgyGemini)) {
      mkdirSync(this.agyHome, { recursive: true, mode: 0o700 });
      renameSync(legacyAgyGemini, newAgyGemini);
    }

    const agyCliDir = join(this.agyHome, ".gemini/antigravity-cli");
    const agyConfigDir = join(this.agyHome, ".gemini/config");
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    mkdirSync(agyCliDir, { recursive: true, mode: 0o700 });
    mkdirSync(agyConfigDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.claudeConfigDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.workspaceDir, { recursive: true });
    mkdirSync(this.claudeWorkspace, { recursive: true });
    for (const dir of [this.baseDir, this.agyHome, this.claudeConfigDir]) {
      try {
        chmodSync(dir, 0o700);
      } catch {}
    }
    this.ensureAgyKeychainLink();

    const bunPath = resolveBunBinary(this.userHome);
    const mcpConfig = {
      mcpServers: {
        softdive: {
          command: bunPath,
          args: [mcpBridgePath],
          env: {
            SOFTDIVE_CORE_URL: coreUrl,
            ...(authToken ? { SOFTDIVE_AUTH_TOKEN: authToken } : {}),
          },
        },
      },
    };

    const mcpJson = JSON.stringify(mcpConfig, null, 2) + "\n";
    // agy v1.6.4 symlinks antigravity-cli/mcp_config.json -> config/mcp_config.json
    const agyConfigMcpPath = join(agyConfigDir, "mcp_config.json");
    writeFileSync(agyConfigMcpPath, mcpJson, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(agyConfigMcpPath, 0o600);
    } catch {}
    const agyCliMcpPath = join(agyCliDir, "mcp_config.json");
    let agyCliIsSymlink = false;
    try {
      const stat = lstatSync(agyCliMcpPath);
      if (stat.isSymbolicLink()) {
        if (readlinkSync(agyCliMcpPath).includes("agy-home")) {
          unlinkSync(agyCliMcpPath);
        } else {
          agyCliIsSymlink = true;
        }
      }
    } catch {
    }
    if (!agyCliIsSymlink) {
      writeFileSync(agyCliMcpPath, mcpJson, { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(agyCliMcpPath, 0o600);
      } catch {}
    }
    writeFileSync(this.claudeMcpConfigPath, mcpJson, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(this.claudeMcpConfigPath, 0o600);
    } catch {}

    const agySettingsPath = join(agyCliDir, "settings.json");
    if (!existsSync(agySettingsPath)) {
      writeFileSync(agySettingsPath, JSON.stringify({ agentMode: "auto" }, null, 2) + "\n", "utf8");
    }

    writeFileSync(join(this.workspaceDir, "AGENTS.md"), SOFTDIVE_ACP_DIRECT_SYSTEM_PROMPT + "\n", "utf8");
  }

  public invalidateAuthCache(provider?: "antigravity" | "claude"): void {
    if (!provider || provider === "antigravity") {
      this.agyAuthEpoch += 1;
      this.agyAuthCache = null;
      this.agyAuthInFlight = null;
    }
    if (!provider || provider === "claude") {
      this.claudeAuthEpoch += 1;
      this.claudeAuthCache = null;
      this.claudeAuthInFlight = null;
    }
  }

  public warmAuthCache(): void {
    void Promise.all([
      this.checkAgyAuth(false),
      this.checkClaudeAuth(false),
    ]).catch(() => {});
  }

  private async checkAgyAuth(forceRefresh: boolean): Promise<CachedCliAuth> {
    if (
      !forceRefresh &&
      this.agyAuthCache &&
      Date.now() - this.agyAuthCache.checkedAt < this.authCacheTtlMs
    ) {
      return this.agyAuthCache;
    }
    if (!forceRefresh && this.agyAuthInFlight) {
      return this.agyAuthInFlight;
    }
    const epoch = this.agyAuthEpoch;
    const pending = this.runAgyAuthCheck();
    this.agyAuthInFlight = pending;
    try {
      const res = await pending;
      if (this.agyAuthEpoch === epoch) {
        this.agyAuthCache = res;
      }
      return res;
    } finally {
      if (this.agyAuthInFlight === pending) {
        this.agyAuthInFlight = null;
      }
    }
  }

  private async runAgyAuthCheck(): Promise<CachedCliAuth> {
    const agy = this.getAgyBinary();
    if (!agy) {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: false,
        loggedIn: false,
        accountLabel: "",
        statusText: "CLI 미설치",
      };
      return res;
    }
    if (this.mockMode) {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: "Mock 모드",
      };
      return res;
    }

    try {
      this.ensureAgyKeychainLink();
      const proc = Bun.spawn([agy, "login", "--status"], {
        env: { ...process.env, HOME: this.agyHome },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
        }
      }, 5_000);
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      const combined = `${out}\n${err}`.trim();
      if (code === 0) {
        const emailMatch = combined.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
        const accountLabel = emailMatch ? emailMatch[0] : "Google 계정 연결됨";
        const res: CachedCliAuth = {
          checkedAt: Date.now(),
          installed: true,
          loggedIn: true,
          accountLabel,
          statusText: `${accountLabel} · 정액제 $0`,
        };
        return res;
      }
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: "로그인 필요 (격리 홈)",
      };
      return res;
    } catch {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: "상태 확인 실패",
      };
      return res;
    }
  }

  private async checkClaudeAuth(forceRefresh: boolean): Promise<CachedCliAuth> {
    if (
      !forceRefresh &&
      this.claudeAuthCache &&
      Date.now() - this.claudeAuthCache.checkedAt < this.authCacheTtlMs
    ) {
      return this.claudeAuthCache;
    }
    if (!forceRefresh && this.claudeAuthInFlight) {
      return this.claudeAuthInFlight;
    }
    const epoch = this.claudeAuthEpoch;
    const pending = this.runClaudeAuthCheck();
    this.claudeAuthInFlight = pending;
    try {
      const res = await pending;
      if (this.claudeAuthEpoch === epoch) {
        this.claudeAuthCache = res;
      }
      return res;
    } finally {
      if (this.claudeAuthInFlight === pending) {
        this.claudeAuthInFlight = null;
      }
    }
  }

  private async runClaudeAuthCheck(): Promise<CachedCliAuth> {
    const claude = this.getClaudeBinary();
    if (!claude) {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: false,
        loggedIn: false,
        accountLabel: "",
        statusText: "CLI 미설치",
      };
      return res;
    }
    if (this.mockMode) {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: "Mock 모드",
      };
      return res;
    }

    try {
      const proc = Bun.spawn([claude, "auth", "status"], {
        env: this.getClaudeEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
        }
      }, 5_000);
      const [out, , code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      const jsonMatch = out.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]) as {
          loggedIn?: boolean;
          email?: string | null;
          authMethod?: string;
        };
        if (parsed.loggedIn) {
          const accountLabel = parsed.email?.trim() || "Claude 계정 연결됨";
          const res: CachedCliAuth = {
            checkedAt: Date.now(),
            installed: true,
            loggedIn: true,
            accountLabel,
            statusText: `${accountLabel} · 정액제 $0`,
          };
          return res;
        }
      }
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: code === 0 ? "로그인 필요 · claude auth login" : "로그인 필요 (격리 홈)",
      };
      return res;
    } catch {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: "상태 확인 실패",
      };
      return res;
    }
  }

  public async getProvidersSnapshot(
    config: SoftdiveConfig,
    forceRefresh = false,
  ): Promise<ProvidersSnapshot> {
    const [agy, claude] = await Promise.all([
      this.checkAgyAuth(forceRefresh),
      this.checkClaudeAuth(forceRefresh),
    ]);
    const hasSeparateLiveKey = Boolean(config.liveFreeTier && config.liveApiKey);
    const liveConnected = config.mockMode || Boolean(config.liveApiKey);
    const loggedInMap: Record<ActionProviderId, boolean> = {
      antigravity: agy.loggedIn,
      claude: claude.loggedIn,
    };
    const enabledProviders = this.getEnabledProviders(loggedInMap);

    return {
      selection: this.getSelection(),
      enabledProviders,
      live: {
        model: config.liveModel,
        connected: liveConnected,
        freeTier: hasSeparateLiveKey,
        models: LIVE_MODEL_CATALOG,
      },
      providers: [
        {
          id: "antigravity",
          name: "Antigravity",
          installed: agy.installed,
          loggedIn: agy.loggedIn,
          enabled: enabledProviders.includes("antigravity"),
          accountLabel: agy.accountLabel,
          statusText: agy.statusText,
          billingHint: "정액제 $0",
          models: PROVIDER_MODEL_CATALOG.antigravity,
        },
        {
          id: "claude",
          name: "Claude",
          installed: claude.installed,
          loggedIn: claude.loggedIn,
          enabled: enabledProviders.includes("claude"),
          accountLabel: claude.accountLabel,
          statusText: claude.statusText,
          billingHint: "정액제 $0",
          models: PROVIDER_MODEL_CATALOG.claude,
        },
      ],
      isolatedHomes: {
        antigravity: this.agyHome,
        claude: this.claudeConfigDir,
      },
    };
  }

  public startOfficialLogin(provider: "antigravity" | "claude"): {
    started: boolean;
    message: string;
  } {
    const existing = this.loginProcs.get(provider);
    if (existing && existing.exitCode === null) {
      return { started: true, message: "이미 브라우저 로그인 절차가 진행 중입니다." };
    }

    if (provider === "antigravity") {
      const agy = this.getAgyBinary();
      if (!agy) {
        return { started: false, message: "Antigravity CLI(agy)가 설치되어 있지 않습니다." };
      }
      mkdirSync(this.agyWorkspace, { recursive: true });
      this.ensureAgyKeychainLink();
      const proc = Bun.spawn([agy, "login"], {
        env: { ...process.env, HOME: this.agyHome },
        cwd: this.agyWorkspace,
        stdout: "ignore",
        stderr: "ignore",
      });
      this.loginProcs.set(provider, proc);
      void proc.exited.finally(() => {
        this.loginProcs.delete(provider);
        this.invalidateAuthCache("antigravity");
      });
      return { started: true, message: "브라우저에서 Antigravity 로그인을 완료해 주세요." };
    }

    const claude = this.getClaudeBinary();
    if (!claude) {
      return { started: false, message: "Claude CLI(claude)가 설치되어 있지 않습니다." };
    }
    mkdirSync(this.claudeConfigDir, { recursive: true });
    mkdirSync(this.claudeWorkspace, { recursive: true });
    const proc = Bun.spawn([claude, "auth", "login", "--claudeai"], {
      env: this.getClaudeEnv(),
      cwd: this.claudeWorkspace,
      stdout: "ignore",
      stderr: "ignore",
    });
    this.loginProcs.set(provider, proc);
    void proc.exited.finally(() => {
      this.loginProcs.delete(provider);
      this.invalidateAuthCache("claude");
    });
    return { started: true, message: "브라우저에서 Claude 로그인을 완료해 주세요." };
  }

  public async logout(provider: "antigravity" | "claude"): Promise<{
    ok: boolean;
    message: string;
  }> {
    const active = this.loginProcs.get(provider);
    if (active) {
      try {
        active.kill();
      } catch {
      }
      this.loginProcs.delete(provider);
    }
    if (provider === "antigravity") {
      const agy = this.getAgyBinary();
      if (!agy) return { ok: false, message: "agy 미설치" };
      const proc = Bun.spawn([agy, "logout"], {
        env: { ...process.env, HOME: this.agyHome },
        stdout: "pipe",
        stderr: "pipe",
      });
      await proc.exited;
      this.invalidateAuthCache("antigravity");
      return { ok: true, message: "Antigravity 로그아웃 완료" };
    }
    const claude = this.getClaudeBinary();
    if (!claude) return { ok: false, message: "claude 미설치" };
    const proc = Bun.spawn([claude, "auth", "logout"], {
      env: this.getClaudeEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
    this.invalidateAuthCache("claude");
    return { ok: true, message: "Claude 로그아웃 완료" };
  }

  public dispose(): void {
    for (const proc of this.loginProcs.values()) {
      try {
        proc.kill();
      } catch {
      }
    }
    this.loginProcs.clear();
  }
}

interface LineReadableStream {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  decoder: TextDecoder;
  buffer: string;
}

interface WarmClaudeProcess extends LineReadableStream {
  model: string;
  effort: "low" | "medium" | "high";
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  spawnedAt: number;
  dead: boolean;
}

export interface WarmPoolStatus {
  provider: ActionProviderId | null;
  ready: boolean;
  model: string | null;
}

export const DEFAULT_MAX_SESSION_LOG_BYTES = 10 * 1024 * 1024;

export interface SessionLogPruneResult {
  deletedCount: number;
  freedBytes: number;
  remainingBytes: number;
}

export interface CliTaskRunnerOptions {
  maxSessionLogBytes?: number;
}

function measureDirBytes(dirPath: string): number {
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          total += measureDirBytes(fullPath);
        } else if (st.isFile()) {
          total += st.size;
        }
      } catch {
      }
    }
  } catch {
  }
  return total;
}

export async function pruneAgySessionLogs(opts: {
  agyHome: string;
  agyBinary: string | null;
  maxBytes?: number;
}): Promise<SessionLogPruneResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_SESSION_LOG_BYTES;
  const conversationsDir = join(opts.agyHome, ".gemini", "antigravity-cli", "conversations");
  const brainDir = join(opts.agyHome, ".gemini", "antigravity-cli", "brain");
  if (!existsSync(conversationsDir)) {
    return { deletedCount: 0, freedBytes: 0, remainingBytes: 0 };
  }

  interface AgyEntry {
    id: string;
    dbPath: string;
    bytes: number;
    mtimeMs: number;
  }

  const entries: AgyEntry[] = [];
  let totalBytes = 0;

  try {
    for (const name of readdirSync(conversationsDir)) {
      if (!name.endsWith(".db")) continue;
      const dbPath = join(conversationsDir, name);
      try {
        const st = lstatSync(dbPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const id = name.slice(0, -3);
        let bytes = st.size;
        for (const suffix of ["-wal", "-shm"]) {
          const companion = `${dbPath}${suffix}`;
          try {
            if (existsSync(companion)) {
              const cst = statSync(companion);
              if (cst.isFile()) bytes += cst.size;
            }
          } catch {
          }
        }
        bytes += measureDirBytes(join(brainDir, id));
        entries.push({ id, dbPath, bytes, mtimeMs: st.mtimeMs });
        totalBytes += bytes;
      } catch {
      }
    }
  } catch {
    return { deletedCount: 0, freedBytes: 0, remainingBytes: 0 };
  }

  if (totalBytes <= maxBytes) {
    return { deletedCount: 0, freedBytes: 0, remainingBytes: totalBytes };
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let keptBytes = 0;
  const toDelete: AgyEntry[] = [];
  for (const entry of entries) {
    if (keptBytes + entry.bytes <= maxBytes) {
      keptBytes += entry.bytes;
    } else {
      toDelete.push(entry);
    }
  }

  if (toDelete.length === 0 || !opts.agyBinary) {
    return { deletedCount: 0, freedBytes: 0, remainingBytes: totalBytes };
  }

  try {
    for (let i = 0; i < toDelete.length; i += 40) {
      const chunkIds = toDelete.slice(i, i + 40).map((e) => e.id);
      const proc = Bun.spawn([opts.agyBinary, "conversations", "clean", "--yes", ...chunkIds], {
        env: { ...process.env, HOME: opts.agyHome },
        stdout: "ignore",
        stderr: "ignore",
      });
      await proc.exited;
    }
  } catch {
  }

  let deletedCount = 0;
  let freedBytes = 0;
  for (const entry of toDelete) {
    if (!existsSync(entry.dbPath)) {
      deletedCount += 1;
      freedBytes += entry.bytes;
    }
  }
  return {
    deletedCount,
    freedBytes,
    remainingBytes: Math.max(0, totalBytes - freedBytes),
  };
}

export function pruneClaudeSessionLogs(opts: {
  claudeConfigDir: string;
  maxBytes?: number;
}): SessionLogPruneResult {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_SESSION_LOG_BYTES;
  const projectsDir = join(opts.claudeConfigDir, "projects");
  if (!existsSync(projectsDir)) {
    return { deletedCount: 0, freedBytes: 0, remainingBytes: 0 };
  }

  interface ClaudeEntry {
    filePath: string;
    siblingDir: string | null;
    bytes: number;
    mtimeMs: number;
  }

  const entries: ClaudeEntry[] = [];
  let totalBytes = 0;

  const walk = (dirPath: string): void => {
    let dirEntries;
    try {
      dirEntries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      const fullPath = join(dirPath, entry.name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walk(fullPath);
        } else if (st.isFile() && entry.name.endsWith(".jsonl")) {
          const stem = entry.name.slice(0, -6);
          const candidateDir = join(dirPath, stem);
          let siblingDir: string | null = null;
          let bytes = st.size;
          try {
            if (existsSync(candidateDir)) {
              const dst = lstatSync(candidateDir);
              if (!dst.isSymbolicLink() && dst.isDirectory()) {
                siblingDir = candidateDir;
                bytes += measureDirBytes(candidateDir);
              }
            }
          } catch {
          }
          entries.push({ filePath: fullPath, siblingDir, bytes, mtimeMs: st.mtimeMs });
          totalBytes += bytes;
        }
      } catch {
      }
    }
  };

  walk(projectsDir);

  if (totalBytes <= maxBytes) {
    return { deletedCount: 0, freedBytes: 0, remainingBytes: totalBytes };
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let keptBytes = 0;
  const toDelete: ClaudeEntry[] = [];
  for (const entry of entries) {
    if (keptBytes + entry.bytes <= maxBytes) {
      keptBytes += entry.bytes;
    } else {
      toDelete.push(entry);
    }
  }

  let deletedCount = 0;
  let freedBytes = 0;
  for (const entry of toDelete) {
    let removed = false;
    try {
      unlinkSync(entry.filePath);
      removed = true;
    } catch {
    }
    if (removed) {
      if (entry.siblingDir) {
        try {
          rmSync(entry.siblingDir, { recursive: true, force: true });
        } catch {
        }
      }
      deletedCount += 1;
      freedBytes += entry.bytes;
    }
  }

  return {
    deletedCount,
    freedBytes,
    remainingBytes: Math.max(0, totalBytes - freedBytes),
  };
}

export class CliTaskRunner {
  private readonly manager: ProviderManager;
  private readonly maxSessionLogBytes: number;
  private readonly pruning = new Set<ActionProviderId>();
  private readonly acpClient: AgyAcpClient;
  private warmClaude: WarmClaudeProcess | null = null;
  private activeProc: { kill: (sig?: number | NodeJS.Signals) => void } | null = null;
  private readonly maxWarmAgeMs = 10 * 60_000;
  private disposed = false;

  constructor(manager: ProviderManager, options?: CliTaskRunnerOptions) {
    this.manager = manager;
    this.maxSessionLogBytes = options?.maxSessionLogBytes ?? DEFAULT_MAX_SESSION_LOG_BYTES;
    this.acpClient = new AgyAcpClient({
      agyBinary: () => this.manager.getAgyBinary(),
      agyHome: this.manager.agyHome,
      workspaceDir: this.manager.agyWorkspace,
      maxWarmAgeMs: this.maxWarmAgeMs,
      getMcpServers: () => [],
      onSessionConsumed: () => {
        if (!this.disposed) {
          this.replenishActivePrimary();
        }
      },
    });
  }

  private readAgyMcpServers(): Array<{
    name: string;
    command: string;
    args: string[];
    env?: Array<{ name: string; value: string }>;
  }> {
    const cfgPath = join(this.manager.agyHome, ".gemini/config/mcp_config.json");
    try {
      if (!existsSync(cfgPath)) return [];
      const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        mcpServers?: Record<
          string,
          { command?: string; args?: string[]; env?: Record<string, string> }
        >;
      };
      const servers: Array<{
        name: string;
        command: string;
        args: string[];
        env?: Array<{ name: string; value: string }>;
      }> = [];
      for (const [name, entry] of Object.entries(raw.mcpServers ?? {})) {
        if (!entry.command) continue;
        const envList = entry.env
          ? Object.entries(entry.env).map(([k, v]) => ({ name: k, value: String(v) }))
          : undefined;
        servers.push({
          name,
          command: entry.command,
          args: Array.isArray(entry.args) ? entry.args : [],
          ...(envList && envList.length > 0 ? { env: envList } : {}),
        });
      }
      return servers;
    } catch {
      return [];
    }
  }

  public async pruneSessionLogs(provider?: ActionProviderId): Promise<void> {
    const targets: ActionProviderId[] = provider ? [provider] : ["antigravity", "claude"];
    await Promise.all(
      targets.map(async (p) => {
        if (this.pruning.has(p)) return;
        this.pruning.add(p);
        try {
          const res =
            p === "antigravity"
              ? await pruneAgySessionLogs({
                  agyHome: this.manager.agyHome,
                  agyBinary: this.manager.getAgyBinary(),
                  maxBytes: this.maxSessionLogBytes,
                })
              : pruneClaudeSessionLogs({
                  claudeConfigDir: this.manager.claudeConfigDir,
                  maxBytes: this.maxSessionLogBytes,
                });
          if (res.deletedCount > 0) {
            console.log(
              `[Softdive] pruned ${p} session logs: deleted=${res.deletedCount} freed=${res.freedBytes}B remaining=${res.remainingBytes}B`,
            );
          }
        } catch {
        } finally {
          this.pruning.delete(p);
        }
      }),
    );
  }

  public prewarm(
    provider: ActionProviderId,
    model: string,
    effort: ReasoningEffort = "medium",
  ): void {
    if (this.disposed) return;
    if (provider === "antigravity") {
      this.killWarmClaude();
      this.prewarmAgy(model, effort);
      return;
    }
    this.killWarmAgy();
    this.prewarmClaude(model, effort);
  }

  public prewarmAgy(model: string, effort: ReasoningEffort = "medium"): void {
    if (this.disposed) return;
    if (!this.manager.getAgyBinary()) return;
    mkdirSync(this.manager.agyWorkspace, { recursive: true });
    const { modelArg } = resolveCliModelInvocation("antigravity", model, effort);
    this.acpClient.prewarm(modelArg);
  }

  public prewarmClaude(model: string, effort: ReasoningEffort = "medium"): void {
    if (this.disposed) return;
    const claude = this.manager.getClaudeBinary();
    if (!claude) return;
    const { modelArg, effortArg } = resolveCliModelInvocation("claude", model, effort);
    const resolvedEffort = effortArg ?? "medium";
    if (
      this.warmClaude &&
      !this.warmClaude.dead &&
      this.warmClaude.model === modelArg &&
      this.warmClaude.effort === resolvedEffort &&
      Date.now() - this.warmClaude.spawnedAt < this.maxWarmAgeMs
    ) {
      return;
    }
    this.killWarmClaude();
    try {
      this.warmClaude = this.spawnWarmClaude(claude, modelArg, resolvedEffort);
    } catch {
      this.warmClaude = null;
    }
  }

  public clearWarmPool(provider?: ActionProviderId): void {
    if (!provider || provider === "antigravity") {
      this.acpClient.clearStandby();
    }
    if (!provider || provider === "claude") {
      this.killWarmClaude();
    }
  }

  public getWarmStatus(): WarmPoolStatus {
    if (this.acpClient.isReady()) {
      return {
        provider: "antigravity",
        ready: true,
        model: this.acpClient.getWarmModel(),
      };
    }
    if (this.warmClaude && !this.warmClaude.dead) {
      return {
        provider: "claude",
        ready: true,
        model: `${this.warmClaude.model}:${this.warmClaude.effort}`,
      };
    }
    return { provider: null, ready: false, model: null };
  }

  private replenishActivePrimary(): void {
    if (this.disposed) return;
    const sel = this.manager.getSelection();
    const enabled = this.manager.getEnabledProviders();
    if (enabled.length > 0 && !enabled.includes(sel.actionProvider)) {
      return;
    }
    this.prewarm(sel.actionProvider, sel.actionModel, sel.actionEffort);
  }

  private isStandbyMatchingPrimary(): boolean {
    const sel = this.manager.getSelection();
    if (sel.actionProvider === "antigravity") {
      const { modelArg } = resolveCliModelInvocation("antigravity", sel.actionModel, sel.actionEffort);
      return this.acpClient.isReady() && this.acpClient.getWarmModel() === modelArg;
    }
    if (sel.actionProvider === "claude" && this.warmClaude && !this.warmClaude.dead) {
      const { modelArg, effortArg } = resolveCliModelInvocation("claude", sel.actionModel, sel.actionEffort);
      return (
        this.warmClaude.model === modelArg &&
        this.warmClaude.effort === (effortArg ?? "medium") &&
        Date.now() - this.warmClaude.spawnedAt < this.maxWarmAgeMs
      );
    }
    return false;
  }

  private spawnWarmClaude(
    claude: string,
    model: string,
    effort: "low" | "medium" | "high",
  ): WarmClaudeProcess {
    mkdirSync(this.manager.claudeWorkspace, { recursive: true });
    const proc = Bun.spawn(
      [
        claude,
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--tools",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        this.manager.claudeMcpConfigPath,
        "--system-prompt",
        SOFTDIVE_CLI_SYSTEM_PROMPT,
        "--dangerously-skip-permissions",
        "--effort",
        effort,
        "--model",
        model,
      ],
      {
        env: this.manager.getClaudeEnv(),
        cwd: this.manager.claudeWorkspace,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    ) as Bun.Subprocess<"pipe", "pipe", "pipe">;

    const warm: WarmClaudeProcess = {
      model,
      effort,
      proc,
      reader: proc.stdout.getReader(),
      decoder: new TextDecoder(),
      buffer: "",
      spawnedAt: Date.now(),
      dead: false,
    };

    void proc.exited.then(() => {
      warm.dead = true;
      if (this.warmClaude === warm) this.warmClaude = null;
    });

    return warm;
  }

  private async readNextLine(stream: LineReadableStream): Promise<string | null> {
    while (true) {
      const nl = stream.buffer.indexOf("\n");
      if (nl >= 0) {
        const line = stream.buffer.slice(0, nl).trim();
        stream.buffer = stream.buffer.slice(nl + 1);
        if (line.length > 0) return line;
        continue;
      }
      const { value, done } = await stream.reader.read();
      if (done) return null;
      stream.buffer += stream.decoder.decode(value, { stream: true });
    }
  }

  private killWarmAgy(): void {
    this.acpClient.clearStandby();
  }

  private killWarmClaude(): void {
    const warm = this.warmClaude;
    this.warmClaude = null;
    if (!warm) return;
    warm.dead = true;
    try {
      warm.proc.stdin.end();
    } catch {
    }
    try {
      warm.proc.kill("SIGTERM");
    } catch {
    }
  }

  public async startAgyDirectSession(
    model: string,
    effort: ReasoningEffort = "medium",
    signal: AbortSignal,
  ): Promise<{ session: AcpLiveSession; modelLabel: string; cleanup: () => void }> {
    if (!this.manager.getAgyBinary()) {
      throw new Error("Antigravity CLI(agy)가 설치되어 있지 않습니다.");
    }
    mkdirSync(this.manager.agyWorkspace, { recursive: true });
    const invocation = resolveCliModelInvocation("antigravity", model, effort);
    const modelLabel = resolveProviderLabel("antigravity", model, effort);
    const session = await this.acpClient.startSession({
      modelId: invocation.modelArg,
      signal,
    });
    let cleaned = false;
    return {
      session,
      modelLabel,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        session.close();
        void this.pruneSessionLogs("antigravity");
        if (!this.disposed && !this.isStandbyMatchingPrimary()) {
          this.replenishActivePrimary();
        }
      },
    };
  }

  public async runTask(opts: {
    provider: "antigravity" | "claude";
    model: string;
    effort?: ReasoningEffort;
    prompt: string;
    initialScreenshotBase64?: string;
    initialScreenshotMimeType?: string;
    signal: AbortSignal;
  }): Promise<{ summary: string; modelLabel: string }> {
    const effort: ReasoningEffort = opts.effort ?? "medium";
    const invocation = resolveCliModelInvocation(opts.provider, opts.model, effort);
    const modelLabel = resolveProviderLabel(opts.provider, opts.model, effort);
    if (opts.provider === "antigravity") {
      return {
        summary: await this.runAgyTask(
          invocation.modelArg,
          opts.prompt,
          opts.signal,
          opts.initialScreenshotBase64,
          opts.initialScreenshotMimeType,
        ),
        modelLabel,
      };
    }
    return {
      summary: await this.runClaudeTask(
        invocation.modelArg,
        invocation.effortArg ?? "medium",
        opts.prompt,
        opts.signal,
        opts.initialScreenshotBase64,
        opts.initialScreenshotMimeType,
      ),
      modelLabel,
    };
  }

  private async runAgyTask(
    model: string,
    prompt: string,
    signal: AbortSignal,
    initialScreenshotBase64?: string,
    initialScreenshotMimeType?: string,
  ): Promise<string> {
    if (!this.manager.getAgyBinary()) {
      throw new Error("Antigravity CLI(agy)가 설치되어 있지 않습니다.");
    }
    mkdirSync(this.manager.agyWorkspace, { recursive: true });
    try {
      return await this.acpClient.runTask({
        modelId: model,
        prompt,
        initialScreenshotBase64,
        initialScreenshotMimeType,
        signal,
      });
    } finally {
      void this.pruneSessionLogs("antigravity");
      if (!this.disposed && !this.isStandbyMatchingPrimary()) {
        this.replenishActivePrimary();
      }
    }
  }

  private async runClaudeTask(
    model: string,
    effort: "low" | "medium" | "high",
    prompt: string,
    signal: AbortSignal,
    initialScreenshotBase64?: string,
    initialScreenshotMimeType = "image/jpeg",
  ): Promise<string> {
    const claude = this.manager.getClaudeBinary();
    if (!claude) {
      throw new Error("Claude CLI(claude)가 설치되어 있지 않습니다.");
    }

    let warm: WarmClaudeProcess;
    const isFreshWarmHit =
      this.warmClaude !== null &&
      !this.warmClaude.dead &&
      this.warmClaude.model === model &&
      this.warmClaude.effort === effort &&
      Date.now() - this.warmClaude.spawnedAt < this.maxWarmAgeMs;

    if (isFreshWarmHit) {
      warm = this.warmClaude!;
      this.warmClaude = null;
      console.log(`[Softdive] cli-warm-hit provider=claude model=${model} effort=${effort}`);
      // Immediately replenish standby so steer / queued / next task pays 0 boot cost
      this.replenishActivePrimary();
    } else {
      if (
        this.warmClaude &&
        (this.warmClaude.dead || Date.now() - this.warmClaude.spawnedAt >= this.maxWarmAgeMs)
      ) {
        this.killWarmClaude();
      }
      console.log(`[Softdive] cli-cold-start provider=claude model=${model} effort=${effort}`);
      warm = this.spawnWarmClaude(claude, model, effort);
    }

    this.activeProc = warm.proc;
    const onAbort = () => {
      warm.dead = true;
      try {
        warm.proc.kill("SIGTERM");
      } catch {
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      if (signal.aborted) {
        throw new Error("작업이 중단되었습니다.");
      }

      const content = initialScreenshotBase64
        ? [
            { type: "text", text: prompt },
            {
              type: "image",
              source: { type: "base64", media_type: initialScreenshotMimeType, data: initialScreenshotBase64 },
            },
          ]
        : prompt;
      const payload =
        JSON.stringify({
          type: "user",
          message: { role: "user", content },
        }) + "\n";
      warm.proc.stdin.write(payload);
      await warm.proc.stdin.flush();

      let finalResult = "";
      let lastError = "";

      while (true) {
        const line = await this.readNextLine(warm);
        if (line === null) {
          if (signal.aborted) {
            throw new Error("작업이 중단되었습니다.");
          }
          if (lastError) {
            throw new Error(lastError);
          }
          if (finalResult) {
            return finalResult;
          }
          const stderrText = await new Response(warm.proc.stderr).text().catch(() => "");
          throw new Error(
            stderrText.trim() || "Claude CLI 실행 중 프로세스가 종료되었습니다.",
          );
        }
        try {
          const obj = JSON.parse(line) as {
            type?: string;
            is_error?: boolean;
            result?: string;
            error?: string;
          };
          if (obj.type === "result") {
            if (obj.is_error) {
              lastError = obj.result || obj.error || "Claude 실행 실패";
              throw new Error(lastError);
            }
            finalResult = typeof obj.result === "string" ? obj.result.trim() : "";
            return finalResult || "완료되었습니다.";
          }
        } catch (err) {
          if (err instanceof Error && err.message === lastError && lastError) {
            throw err;
          }
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (this.activeProc === warm.proc) {
        this.activeProc = null;
      }
      warm.dead = true;
      try {
        warm.proc.stdin.end();
      } catch {
      }
      try {
        warm.proc.kill("SIGTERM");
      } catch {
      }
      void this.pruneSessionLogs("claude");
      if (!this.disposed && !this.isStandbyMatchingPrimary()) {
        this.replenishActivePrimary();
      }
    }
  }

  public async runTextPrompt(
    selection: ProviderSelection,
    prompt: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (this.disposed || signal.aborted) {
      return null;
    }

    if (selection.actionProvider === "claude") {
      const claude = this.manager.getClaudeBinary();
      if (!claude) return null;
      mkdirSync(this.manager.claudeConfigDir, { recursive: true });
      mkdirSync(this.manager.claudeWorkspace, { recursive: true });
      const invocation = resolveCliModelInvocation("claude", selection.actionModel, "low");
      const proc = Bun.spawn(
        [
          claude,
          "-p",
          "--output-format",
          "text",
          "--tools",
          "",
          "--strict-mcp-config",
          "--system-prompt",
          TEXT_PROMPT_SYSTEM_PROMPT,
          "--no-session-persistence",
          "--effort",
          invocation.effortArg ?? "low",
          "--model",
          invocation.modelArg,
        ],
        {
          env: this.manager.getClaudeEnv(),
          cwd: this.manager.claudeWorkspace,
          stdin: new Blob([prompt]),
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      const onAbort = () => {
        try {
          proc.kill("SIGTERM");
        } catch {}
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const text = await new Response(proc.stdout).text();
        const code = await proc.exited;
        if (signal.aborted || code !== 0) return null;
        return text.trim() || null;
      } catch {
        return null;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }

    // Antigravity (agy) via existing ACP client with low effort
    if (!this.manager.getAgyBinary()) return null;
    mkdirSync(this.manager.agyWorkspace, { recursive: true });
    const invocation = resolveCliModelInvocation("antigravity", selection.actionModel, "low");
    try {
      const session = await this.acpClient.startSession({
        modelId: invocation.modelArg,
        signal,
      });
      try {
        const text = await session.sendTurn({ text: prompt }, signal);
        return text.trim() || null;
      } finally {
        session.close();
      }
    } catch {
      return null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.acpClient.dispose();
    this.clearWarmPool("claude");
    if (this.activeProc) {
      try {
        this.activeProc.kill("SIGTERM");
      } catch {
      }
      this.activeProc = null;
    }
  }
}
