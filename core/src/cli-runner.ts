import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SoftdiveConfig } from "./config.ts";
import {
  DEFAULT_LOCAL_STT_URL,
  DEFAULT_VOICE_SETTINGS,
  formatEndpointHost,
  isValidHttpUrl,
  probeLocalEndpointReachable,
  type LocalVoiceConfig,
  type LocalVoiceMode,
  type VoiceProviderId,
  type VoiceSettings,
} from "./local-voice.ts";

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
}

export interface ProvidersSnapshot {
  selection: ProviderSelection;
  enabledProviders: ActionProviderId[];
  live: {
    model: string;
    connected: boolean;
    freeTier: boolean;
  };
  voice: {
    provider: VoiceProviderId;
    localEnabled: boolean;
    localReachable: boolean;
    localStatusText: string;
    local: LocalVoiceConfig;
    geminiLiveConnected: boolean;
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
      id: "gemini-4-carbon",
      label: "Gemini Carbon",
      supportedEfforts: ["low", "medium", "high"],
    },
    {
      id: "gemini-4-neon",
      label: "Gemini Neon",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      supportedEfforts: ["low", "medium", "high"],
    },
    {
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      supportedEfforts: ["low", "medium", "high"],
    },
  ],
  claude: [
    {
      id: "sonnet",
      label: "Claude Sonnet",
      supportedEfforts: ["low", "medium", "high"],
    },
    {
      id: "haiku",
      label: "Claude Haiku",
      badge: "빠름",
      supportedEfforts: ["low", "medium", "high"],
    },
    {
      id: "opus",
      label: "Claude Opus",
      supportedEfforts: ["low", "medium", "high"],
    },
  ],
};

export const SOFTDIVE_CLI_SYSTEM_PROMPT = [
  "You control the user's macOS desktop strictly through Softdive MCP tools (screen_observe, screen_act, browser_dom_act).",
  "- Act immediately and concisely; do NOT write verbose narration or filler.",
  "- Start with screen_observe (or browser_dom_act when working in a browser). Prefer browser_dom_act on web pages to stay fast and conserve quota.",
  "- Batch multiple consecutive steps in a single screen_act or browser_dom_act call when predictable.",
  "- Set risk='irreversible' and a brief Korean risk_reason before payment, deletion, or final submission.",
  "- When the task is complete, reply with a single short Korean confirmation line (no extra fluff).",
].join("\n");

const DEFAULT_SELECTION: ProviderSelection = {
  actionProvider: "antigravity",
  actionModel: "gemini-helium",
  actionEffort: "low",
  escalationEnabled: true,
  escalationProvider: "antigravity",
  escalationModel: "gemini-4-carbon",
  escalationEffort: "low",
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
      : "low";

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
    // Ignore unreadable dirs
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
  private voice: VoiceSettings;
  private localProbeCache: { url: string; reachable: boolean; checkedAt: number } | null = null;
  private agyAuthCache: CachedCliAuth | null = null;
  private claudeAuthCache: CachedCliAuth | null = null;
  private loginProcs = new Map<string, ReturnType<typeof Bun.spawn>>();

  constructor(options?: ProviderManagerOptions) {
    this.userHome = options?.userHome ?? homedir();
    this.baseDir = resolve(options?.baseDir ?? join(this.userHome, ".softdive"));
    this.agyHome = this.baseDir;
    this.claudeConfigDir = join(this.baseDir, ".claude");
    this.claudeHome = this.claudeConfigDir;
    this.workspaceDir = join(this.baseDir, "workspace");
    this.agyWorkspace = this.workspaceDir;
    this.claudeWorkspace = this.workspaceDir;
    this.claudeMcpConfigPath = join(this.claudeConfigDir, "mcp_config.json");
    this.settingsFilePath = join(this.baseDir, "provider-settings.json");
    this.mockMode = Boolean(options?.mockMode);
    this.authCacheTtlMs = options?.authCacheTtlMs ?? 15_000;
    this.agyBinOverride = options?.agyBinary;
    this.claudeBinOverride = options?.claudeBinary;
    const persisted = this.loadPersistedState();
    this.selection = persisted.selection;
    this.enabledProviders = persisted.enabledProviders;
    this.voice = persisted.voice;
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

      const escalationEnabled =
        typeof raw.escalationEnabled === "boolean"
          ? raw.escalationEnabled
          : DEFAULT_SELECTION.escalationEnabled;
      const rawEscProvider = raw.escalationProvider;
      const escalationProvider: ActionProviderId =
        rawEscProvider === "claude" ? "claude" : "antigravity";
      const parsedEsc = parseLegacyModelAndEffort(
        escalationProvider,
        rawEscProvider === "antigravity" || rawEscProvider === "claude"
          ? raw.escalationModel
          : DEFAULT_SELECTION.escalationModel,
        raw.escalationEffort,
      );

      return {
        actionProvider,
        actionModel: parsedAction.model,
        actionEffort: parsedAction.effort,
        escalationEnabled,
        escalationProvider,
        escalationModel: parsedEsc.model,
        escalationEffort: parsedEsc.effort,
      };
    } catch {
      return { ...DEFAULT_SELECTION };
    }
  }

  private parseVoiceSettings(rawVoice: unknown): VoiceSettings {
    if (!rawVoice || typeof rawVoice !== "object" || Array.isArray(rawVoice)) {
      return {
        provider: DEFAULT_VOICE_SETTINGS.provider,
        localEnabled: DEFAULT_VOICE_SETTINGS.localEnabled,
        local: { ...DEFAULT_VOICE_SETTINGS.local },
      };
    }
    const v = rawVoice as Record<string, unknown>;
    const localRaw =
      v.local && typeof v.local === "object" && !Array.isArray(v.local)
        ? (v.local as Record<string, unknown>)
        : {};
    const sttUrl =
      typeof localRaw.sttUrl === "string" && localRaw.sttUrl.trim()
        ? localRaw.sttUrl.trim()
        : DEFAULT_LOCAL_STT_URL;
    const sttModel = typeof localRaw.sttModel === "string" ? localRaw.sttModel.trim() : "";
    const managedModelId =
      typeof localRaw.managedModelId === "string" ? localRaw.managedModelId.trim() : "";
    const customModelPath =
      typeof localRaw.customModelPath === "string" ? localRaw.customModelPath.trim() : "";
    const mode: LocalVoiceMode =
      localRaw.mode === "external"
        ? "external"
        : localRaw.mode === "managed"
          ? "managed"
          : !managedModelId && !customModelPath && sttUrl !== DEFAULT_LOCAL_STT_URL
            ? "external"
            : "managed";
    const language =
      typeof localRaw.language === "string" && localRaw.language.trim()
        ? localRaw.language.trim()
        : "ko";
    const classifierUrl =
      typeof localRaw.classifierUrl === "string" ? localRaw.classifierUrl.trim() : "";
    const classifierModel =
      typeof localRaw.classifierModel === "string" ? localRaw.classifierModel.trim() : "";
    const localEnabled = Boolean(v.localEnabled);
    const provider: VoiceProviderId =
      v.provider === "local_stt" && localEnabled ? "local_stt" : "gemini_live";
    return {
      provider,
      localEnabled,
      local: {
        mode,
        managedModelId,
        customModelPath,
        sttUrl,
        sttModel,
        language,
        classifierUrl,
        classifierModel,
      },
    };
  }

  public getVoiceSettings(): VoiceSettings {
    return {
      provider: this.voice.provider,
      localEnabled: this.voice.localEnabled,
      local: { ...this.voice.local },
    };
  }

  public updateVoiceSettings(patch: {
    provider?: VoiceProviderId;
    localEnabled?: boolean;
    local?: Partial<LocalVoiceConfig>;
  }): VoiceSettings {
    const nextLocalEnabled =
      typeof patch.localEnabled === "boolean" ? patch.localEnabled : this.voice.localEnabled;
    const mergedLocal: LocalVoiceConfig = {
      mode:
        patch.local?.mode === "external" || patch.local?.mode === "managed"
          ? patch.local.mode
          : this.voice.local.mode,
      managedModelId:
        typeof patch.local?.managedModelId === "string"
          ? patch.local.managedModelId.trim()
          : this.voice.local.managedModelId,
      customModelPath:
        typeof patch.local?.customModelPath === "string"
          ? patch.local.customModelPath.trim()
          : this.voice.local.customModelPath,
      sttUrl:
        typeof patch.local?.sttUrl === "string"
          ? patch.local.sttUrl.trim() || (nextLocalEnabled ? DEFAULT_LOCAL_STT_URL : "")
          : this.voice.local.sttUrl,
      sttModel:
        typeof patch.local?.sttModel === "string"
          ? patch.local.sttModel.trim()
          : this.voice.local.sttModel,
      language:
        typeof patch.local?.language === "string"
          ? patch.local.language.trim() || "ko"
          : this.voice.local.language,
      classifierUrl:
        typeof patch.local?.classifierUrl === "string"
          ? patch.local.classifierUrl.trim()
          : this.voice.local.classifierUrl,
      classifierModel:
        typeof patch.local?.classifierModel === "string"
          ? patch.local.classifierModel.trim()
          : this.voice.local.classifierModel,
    };
    let nextProvider: VoiceProviderId =
      patch.provider === "local_stt" || patch.provider === "gemini_live"
        ? patch.provider
        : this.voice.provider;
    if (!nextLocalEnabled && nextProvider === "local_stt") {
      nextProvider = "gemini_live";
    }
    this.voice = {
      provider: nextProvider,
      localEnabled: nextLocalEnabled,
      local: mergedLocal,
    };
    this.localProbeCache = null;
    this.persistState();
    return this.getVoiceSettings();
  }

  private loadPersistedState(): {
    selection: ProviderSelection;
    enabledProviders: ActionProviderId[] | null;
    voice: VoiceSettings;
  } {
    const selection = this.loadSelection();
    const defaultVoice = this.parseVoiceSettings(null);
    try {
      if (!existsSync(this.settingsFilePath)) {
        return { selection, enabledProviders: null, voice: defaultVoice };
      }
      const raw = JSON.parse(readFileSync(this.settingsFilePath, "utf8")) as Record<string, unknown>;
      const voice = this.parseVoiceSettings(raw.voice);
      if (!Array.isArray(raw.enabledProviders)) {
        return { selection, enabledProviders: null, voice };
      }
      const seen = new Set<ActionProviderId>();
      const valid: ActionProviderId[] = [];
      for (const item of raw.enabledProviders) {
        if ((item === "antigravity" || item === "claude") && !seen.has(item)) {
          seen.add(item);
          valid.push(item);
        }
      }
      return { selection, enabledProviders: valid, voice };
    } catch {
      return { selection, enabledProviders: null, voice: defaultVoice };
    }
  }

  private persistState(): void {
    mkdirSync(this.baseDir, { recursive: true });
    const payload = {
      ...this.selection,
      ...(this.enabledProviders !== null ? { enabledProviders: this.enabledProviders } : {}),
      voice: this.voice,
    };
    writeFileSync(this.settingsFilePath, JSON.stringify(payload, null, 2), "utf8");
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
      this.selection = {
        ...this.selection,
        actionProvider: provider,
        actionModel: nextModel,
        actionEffort: clampEffortForModel(provider, nextModel, this.selection.actionEffort),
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

    if (nextSelection.escalationProvider === provider) {
      if (next.length > 0) {
        const fb = next[0]!;
        const fbModels = PROVIDER_MODEL_CATALOG[fb];
        const fbModel = (fbModels[1] ?? fbModels[0])!.id;
        nextSelection.escalationProvider = fb;
        nextSelection.escalationModel = fbModel;
        nextSelection.escalationEffort = clampEffortForModel(
          fb,
          fbModel,
          nextSelection.escalationEffort,
        );
      } else {
        nextSelection.escalationEnabled = false;
      }
    }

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

    const nextEscEnabled =
      typeof patch.escalationEnabled === "boolean"
        ? patch.escalationEnabled
        : this.selection.escalationEnabled;
    const nextEscProvider: ActionProviderId =
      patch.escalationProvider === "antigravity" || patch.escalationProvider === "claude"
        ? patch.escalationProvider
        : this.selection.escalationProvider;
    const escModels = PROVIDER_MODEL_CATALOG[nextEscProvider];
    const nextEscModel =
      patch.escalationModel && escModels.some((m) => m.id === patch.escalationModel)
        ? patch.escalationModel
        : patch.escalationProvider && patch.escalationProvider !== this.selection.escalationProvider
          ? escModels[0]!.id
          : escModels.some((m) => m.id === this.selection.escalationModel)
            ? this.selection.escalationModel
            : escModels[0]!.id;
    const nextEscEffort = clampEffortForModel(
      nextEscProvider,
      nextEscModel,
      patch.escalationEffort && VALID_EFFORTS.includes(patch.escalationEffort)
        ? patch.escalationEffort
        : this.selection.escalationEffort,
    );

    this.selection = {
      actionProvider: nextProvider,
      actionModel: nextActionModel,
      actionEffort: nextActionEffort,
      escalationEnabled: nextEscEnabled,
      escalationProvider: nextEscProvider,
      escalationModel: nextEscModel,
      escalationEffort: nextEscEffort,
    };
    if (this.enabledProviders !== null) {
      if (
        patch.actionProvider &&
        (patch.actionProvider === "antigravity" || patch.actionProvider === "claude") &&
        !this.enabledProviders.includes(patch.actionProvider)
      ) {
        this.enabledProviders = [...this.enabledProviders, patch.actionProvider];
      }
      if (
        patch.escalationProvider &&
        nextEscEnabled &&
        (patch.escalationProvider === "antigravity" || patch.escalationProvider === "claude") &&
        !this.enabledProviders.includes(patch.escalationProvider)
      ) {
        this.enabledProviders = [...this.enabledProviders, patch.escalationProvider];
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

  public ensureIsolatedHomes(coreUrl: string, mcpBridgePath: string): void {
    // Migrate legacy ~/.softdive/agy-home/.gemini -> ~/.softdive/.gemini automatically
    const legacyAgyGemini = join(this.baseDir, "agy-home", ".gemini");
    const newAgyGemini = join(this.agyHome, ".gemini");
    if (existsSync(legacyAgyGemini) && !existsSync(newAgyGemini)) {
      mkdirSync(this.agyHome, { recursive: true });
      renameSync(legacyAgyGemini, newAgyGemini);
    }

    const agyCliDir = join(this.agyHome, ".gemini/antigravity-cli");
    const agyConfigDir = join(this.agyHome, ".gemini/config");
    mkdirSync(agyCliDir, { recursive: true });
    mkdirSync(agyConfigDir, { recursive: true });
    mkdirSync(this.claudeConfigDir, { recursive: true });
    mkdirSync(this.workspaceDir, { recursive: true });

    const bunPath = resolveBunBinary(this.userHome);
    const mcpConfig = {
      mcpServers: {
        softdive: {
          command: bunPath,
          args: [mcpBridgePath],
          env: {
            SOFTDIVE_CORE_URL: coreUrl,
          },
        },
      },
    };

    const mcpJson = JSON.stringify(mcpConfig, null, 2) + "\n";
    // agy v1.6.4 symlinks antigravity-cli/mcp_config.json -> config/mcp_config.json
    writeFileSync(join(agyConfigDir, "mcp_config.json"), mcpJson, "utf8");
    const agyCliMcpPath = join(agyCliDir, "mcp_config.json");
    try {
      const stat = lstatSync(agyCliMcpPath);
      if (stat.isSymbolicLink() && readlinkSync(agyCliMcpPath).includes("agy-home")) {
        unlinkSync(agyCliMcpPath);
      }
    } catch {
      // File doesn't exist yet
    }
    if (!existsSync(agyCliMcpPath)) {
      writeFileSync(agyCliMcpPath, mcpJson, "utf8");
    }
    writeFileSync(this.claudeMcpConfigPath, mcpJson, "utf8");

    const agySettingsPath = join(agyCliDir, "settings.json");
    if (!existsSync(agySettingsPath)) {
      writeFileSync(agySettingsPath, JSON.stringify({ agentMode: "auto" }, null, 2) + "\n", "utf8");
    }

    writeFileSync(join(this.workspaceDir, "AGENTS.md"), SOFTDIVE_CLI_SYSTEM_PROMPT + "\n", "utf8");
    writeFileSync(join(this.workspaceDir, "CLAUDE.md"), SOFTDIVE_CLI_SYSTEM_PROMPT + "\n", "utf8");
  }

  public invalidateAuthCache(provider?: "antigravity" | "claude"): void {
    if (!provider || provider === "antigravity") this.agyAuthCache = null;
    if (!provider || provider === "claude") this.claudeAuthCache = null;
  }

  private async checkAgyAuth(forceRefresh: boolean): Promise<CachedCliAuth> {
    if (
      !forceRefresh &&
      this.agyAuthCache &&
      Date.now() - this.agyAuthCache.checkedAt < this.authCacheTtlMs
    ) {
      return this.agyAuthCache;
    }
    const agy = this.getAgyBinary();
    if (!agy) {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: false,
        loggedIn: false,
        accountLabel: "",
        statusText: "CLI 미설치",
      };
      this.agyAuthCache = res;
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
      this.agyAuthCache = res;
      return res;
    }

    try {
      const proc = Bun.spawn([agy, "login", "--status"], {
        env: { ...process.env, HOME: this.agyHome },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // Ignore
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
        this.agyAuthCache = res;
        return res;
      }
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: "로그인 필요 (격리 홈)",
      };
      this.agyAuthCache = res;
      return res;
    } catch {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: "상태 확인 실패",
      };
      this.agyAuthCache = res;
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
    const claude = this.getClaudeBinary();
    if (!claude) {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: false,
        loggedIn: false,
        accountLabel: "",
        statusText: "CLI 미설치",
      };
      this.claudeAuthCache = res;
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
      this.claudeAuthCache = res;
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
          // Ignore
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
          this.claudeAuthCache = res;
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
      this.claudeAuthCache = res;
      return res;
    } catch {
      const res: CachedCliAuth = {
        checkedAt: Date.now(),
        installed: true,
        loggedIn: false,
        accountLabel: "",
        statusText: "상태 확인 실패",
      };
      this.claudeAuthCache = res;
      return res;
    }
  }

  private async checkLocalVoiceReachable(forceRefresh: boolean): Promise<boolean> {
    if (!this.voice.localEnabled || !isValidHttpUrl(this.voice.local.sttUrl)) {
      return false;
    }
    const url = this.voice.local.sttUrl.trim();
    if (
      !forceRefresh &&
      this.localProbeCache &&
      this.localProbeCache.url === url &&
      Date.now() - this.localProbeCache.checkedAt < 5_000
    ) {
      return this.localProbeCache.reachable;
    }
    const reachable = await probeLocalEndpointReachable(url, 800);
    this.localProbeCache = { url, reachable, checkedAt: Date.now() };
    return reachable;
  }

  public async getProvidersSnapshot(
    config: SoftdiveConfig,
    forceRefresh = false,
    managedReadiness?: { ready: boolean; statusText: string },
  ): Promise<ProvidersSnapshot> {
    const voice = this.getVoiceSettings();
    const isManaged = voice.local.mode === "managed" && Boolean(managedReadiness);
    const [agy, claude, externalReachable] = await Promise.all([
      this.checkAgyAuth(forceRefresh),
      this.checkClaudeAuth(forceRefresh),
      isManaged ? Promise.resolve(false) : this.checkLocalVoiceReachable(forceRefresh),
    ]);
    const hasSeparateLiveKey = Boolean(config.liveFreeTier && config.liveApiKey);
    const liveConnected = config.mockMode || Boolean(config.liveApiKey);
    const localReachable = isManaged ? Boolean(managedReadiness?.ready) : externalReachable;
    const localStatusText = isManaged
      ? managedReadiness!.statusText
      : !isValidHttpUrl(voice.local.sttUrl)
        ? "URL 설정 필요"
        : `${formatEndpointHost(voice.local.sttUrl)} · ${localReachable ? "연결됨" : "서버 미실행"}`;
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
      },
      voice: {
        provider: voice.provider,
        localEnabled: voice.localEnabled,
        localReachable,
        localStatusText,
        local: voice.local,
        geminiLiveConnected: liveConnected,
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
    mkdirSync(this.workspaceDir, { recursive: true });
    const proc = Bun.spawn([claude, "auth", "login", "--claudeai"], {
      env: this.getClaudeEnv(),
      cwd: this.workspaceDir,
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
        // Ignore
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
        // Ignore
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

interface WarmAgyProcess extends LineReadableStream {
  model: string;
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  spawnedAt: number;
  ready: Promise<void>;
  isReady: boolean;
  dead: boolean;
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
        // Ignore unreadable entries
      }
    }
  } catch {
    // Ignore missing or unreadable directory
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
            // Ignore missing companion files
          }
        }
        bytes += measureDirBytes(join(brainDir, id));
        entries.push({ id, dbPath, bytes, mtimeMs: st.mtimeMs });
        totalBytes += bytes;
      } catch {
        // Ignore unreadable entry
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
    // Never throw into task execution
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
            // Ignore unreadable sibling dir
          }
          entries.push({ filePath: fullPath, siblingDir, bytes, mtimeMs: st.mtimeMs });
          totalBytes += bytes;
        }
      } catch {
        // Ignore unreadable entry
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
      // Ignore deletion failure
    }
    if (removed) {
      if (entry.siblingDir) {
        try {
          rmSync(entry.siblingDir, { recursive: true, force: true });
        } catch {
          // Ignore sibling deletion failure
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
  private warmAgy: WarmAgyProcess | null = null;
  private warmClaude: WarmClaudeProcess | null = null;
  private activeProc: { kill: (sig?: number | NodeJS.Signals) => void } | null = null;
  private readonly maxWarmAgeMs = 10 * 60_000;
  private disposed = false;

  constructor(manager: ProviderManager, options?: CliTaskRunnerOptions) {
    this.manager = manager;
    this.maxSessionLogBytes = options?.maxSessionLogBytes ?? DEFAULT_MAX_SESSION_LOG_BYTES;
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
          // Never throw into startup or task execution
        } finally {
          this.pruning.delete(p);
        }
      }),
    );
  }

  public prewarm(
    provider: ActionProviderId,
    model: string,
    effort: ReasoningEffort = "low",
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

  public prewarmAgy(model: string, effort: ReasoningEffort = "low"): void {
    if (this.disposed) return;
    const agy = this.manager.getAgyBinary();
    if (!agy) return;
    const { modelArg } = resolveCliModelInvocation("antigravity", model, effort);
    if (
      this.warmAgy &&
      !this.warmAgy.dead &&
      this.warmAgy.model === modelArg &&
      Date.now() - this.warmAgy.spawnedAt < this.maxWarmAgeMs
    ) {
      return;
    }
    this.killWarmAgy();
    try {
      const warm = this.spawnWarmAgy(agy, modelArg);
      this.warmAgy = warm;
      warm.ready.catch(() => {
        if (this.warmAgy === warm) this.warmAgy = null;
      });
    } catch {
      this.warmAgy = null;
    }
  }

  public prewarmClaude(model: string, effort: ReasoningEffort = "low"): void {
    if (this.disposed) return;
    const claude = this.manager.getClaudeBinary();
    if (!claude) return;
    const { modelArg, effortArg } = resolveCliModelInvocation("claude", model, effort);
    const resolvedEffort = effortArg ?? "low";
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
      this.killWarmAgy();
    }
    if (!provider || provider === "claude") {
      this.killWarmClaude();
    }
  }

  public getWarmStatus(): WarmPoolStatus {
    if (this.warmAgy && !this.warmAgy.dead) {
      return {
        provider: "antigravity",
        ready: this.warmAgy.isReady,
        model: this.warmAgy.model,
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
    if (sel.actionProvider === "antigravity" && this.warmAgy && !this.warmAgy.dead) {
      const { modelArg } = resolveCliModelInvocation("antigravity", sel.actionModel, sel.actionEffort);
      return (
        this.warmAgy.model === modelArg &&
        Date.now() - this.warmAgy.spawnedAt < this.maxWarmAgeMs
      );
    }
    if (sel.actionProvider === "claude" && this.warmClaude && !this.warmClaude.dead) {
      const { modelArg, effortArg } = resolveCliModelInvocation("claude", sel.actionModel, sel.actionEffort);
      return (
        this.warmClaude.model === modelArg &&
        this.warmClaude.effort === (effortArg ?? "low") &&
        Date.now() - this.warmClaude.spawnedAt < this.maxWarmAgeMs
      );
    }
    return false;
  }

  private spawnWarmAgy(agy: string, model: string): WarmAgyProcess {
    mkdirSync(this.manager.agyWorkspace, { recursive: true });
    const proc = Bun.spawn(
      [
        agy,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--dangerously-skip-permissions",
        "--model",
        model,
      ],
      {
        env: { ...process.env, HOME: this.manager.agyHome },
        cwd: this.manager.agyWorkspace,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    ) as Bun.Subprocess<"pipe", "pipe", "pipe">;
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    const warm: WarmAgyProcess = {
      model,
      proc,
      reader,
      decoder,
      buffer: "",
      spawnedAt: Date.now(),
      ready: Promise.resolve(),
      isReady: false,
      dead: false,
    };

    void proc.exited.then(() => {
      warm.dead = true;
      warm.isReady = false;
      if (this.warmAgy === warm) this.warmAgy = null;
    });

    warm.ready = (async () => {
      const started = Date.now();
      while (Date.now() - started < 20_000) {
        const line = await this.readNextLine(warm);
        if (line === null) {
          warm.dead = true;
          throw new Error("agy 프로세스가 초기화 전에 종료되었습니다.");
        }
        try {
          const obj = JSON.parse(line) as { event?: string };
          if (obj.event === "init") {
            warm.isReady = true;
            return;
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
      warm.dead = true;
      try {
        proc.kill();
      } catch {
        // Ignore
      }
      throw new Error("agy 초기화 타임아웃");
    })();

    return warm;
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
        cwd: this.manager.workspaceDir,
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
    const warm = this.warmAgy;
    this.warmAgy = null;
    if (!warm) return;
    warm.dead = true;
    warm.isReady = false;
    try {
      warm.proc.stdin.end();
    } catch {
      // Ignore
    }
    try {
      warm.proc.kill("SIGTERM");
    } catch {
      // Ignore
    }
  }

  private killWarmClaude(): void {
    const warm = this.warmClaude;
    this.warmClaude = null;
    if (!warm) return;
    warm.dead = true;
    try {
      warm.proc.stdin.end();
    } catch {
      // Ignore
    }
    try {
      warm.proc.kill("SIGTERM");
    } catch {
      // Ignore
    }
  }

  public async runTask(opts: {
    provider: "antigravity" | "claude";
    model: string;
    effort?: ReasoningEffort;
    prompt: string;
    signal: AbortSignal;
  }): Promise<{ summary: string; modelLabel: string }> {
    const effort: ReasoningEffort = opts.effort ?? "low";
    const invocation = resolveCliModelInvocation(opts.provider, opts.model, effort);
    const modelLabel = resolveProviderLabel(opts.provider, opts.model, effort);
    if (opts.provider === "antigravity") {
      return {
        summary: await this.runAgyTask(invocation.modelArg, opts.prompt, opts.signal),
        modelLabel,
      };
    }
    return {
      summary: await this.runClaudeTask(
        invocation.modelArg,
        invocation.effortArg ?? "low",
        opts.prompt,
        opts.signal,
      ),
      modelLabel,
    };
  }

  private async runAgyTask(
    model: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<string> {
    const agy = this.manager.getAgyBinary();
    if (!agy) {
      throw new Error("Antigravity CLI(agy)가 설치되어 있지 않습니다.");
    }

    let warm: WarmAgyProcess;
    const isFreshWarmHit =
      this.warmAgy !== null &&
      !this.warmAgy.dead &&
      this.warmAgy.model === model &&
      Date.now() - this.warmAgy.spawnedAt < this.maxWarmAgeMs;

    if (isFreshWarmHit) {
      warm = this.warmAgy!;
      this.warmAgy = null;
      console.log(`[Softdive] cli-warm-hit provider=antigravity model=${model}`);
      // Immediately replenish standby so steer / queued / next task pays 0 boot cost
      this.replenishActivePrimary();
    } else {
      if (this.warmAgy && (this.warmAgy.dead || Date.now() - this.warmAgy.spawnedAt >= this.maxWarmAgeMs)) {
        this.killWarmAgy();
      }
      console.log(`[Softdive] cli-cold-start provider=antigravity model=${model}`);
      warm = this.spawnWarmAgy(agy, model);
    }

    this.activeProc = warm.proc;
    const onAbort = () => {
      warm.dead = true;
      try {
        warm.proc.kill("SIGTERM");
      } catch {
        // Ignore
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      await warm.ready;
      if (signal.aborted) {
        throw new Error("작업이 중단되었습니다.");
      }

      const payload =
        JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";
      warm.proc.stdin.write(payload);
      await warm.proc.stdin.flush();

      while (true) {
        const line = await this.readNextLine(warm);
        if (line === null) {
          if (signal.aborted) {
            throw new Error("작업이 중단되었습니다.");
          }
          const stderrText = await new Response(warm.proc.stderr).text().catch(() => "");
          throw new Error(
            stderrText.trim() || "Antigravity CLI 실행 중 프로세스가 종료되었습니다.",
          );
        }
        let parsed: {
          event?: string;
          result?: { status?: string; response?: string; error?: string };
        };
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (parsed.event === "result") {
          if (parsed.result?.status && parsed.result.status !== "SUCCESS") {
            throw new Error(
              parsed.result.error || `Antigravity 실행 실패 (${parsed.result.status})`,
            );
          }
          return (parsed.result?.response ?? "").trim() || "완료되었습니다.";
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (this.activeProc === warm.proc) {
        this.activeProc = null;
      }
      // Recycle consumed session after each task to prevent screenshot accumulation
      warm.dead = true;
      try {
        warm.proc.stdin.end();
      } catch {
        // Ignore
      }
      try {
        warm.proc.kill("SIGTERM");
      } catch {
        // Ignore
      }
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
        // Ignore
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      if (signal.aborted) {
        throw new Error("작업이 중단되었습니다.");
      }

      const payload =
        JSON.stringify({
          type: "user",
          message: { role: "user", content: prompt },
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
          // Ignore non-JSON lines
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
        // Ignore
      }
      try {
        warm.proc.kill("SIGTERM");
      } catch {
        // Ignore
      }
      void this.pruneSessionLogs("claude");
      if (!this.disposed && !this.isStandbyMatchingPrimary()) {
        this.replenishActivePrimary();
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.clearWarmPool();
    if (this.activeProc) {
      try {
        this.activeProc.kill("SIGTERM");
      } catch {
        // Ignore
      }
      this.activeProc = null;
    }
  }
}
