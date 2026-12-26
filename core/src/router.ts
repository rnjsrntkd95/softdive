import type { ThinkingLevelSetting } from "./config.ts";

export interface RouterSignal {
  frameChanged: boolean;
  axMismatch: boolean;
  forceEscalation?: boolean;
}

export interface ModelRouterOptions {
  allowEscalation?: boolean;
  unchangedThreshold?: number;
}

export class ModelRouter {
  private readonly defaultModel: string;
  private readonly escalationModel: string;
  private readonly allowEscalation: boolean;
  private readonly unchangedThreshold: number;
  private currentModel: string;
  private consecutiveUnchangedFrames = 0;
  private axMismatchCount = 0;
  private consecutiveChangedFrames = 0;

  constructor(
    defaultModel: string,
    escalationModel: string,
    options?: ModelRouterOptions,
  ) {
    this.defaultModel = defaultModel;
    this.escalationModel = escalationModel;
    this.allowEscalation = options?.allowEscalation ?? true;
    this.unchangedThreshold = Math.max(1, options?.unchangedThreshold ?? 2);
    this.currentModel = defaultModel;
  }

  public getCurrentModel(): string {
    return this.currentModel;
  }

  public isEscalated(): boolean {
    return this.currentModel === this.escalationModel;
  }

  public getStats(): {
    currentModel: string;
    consecutiveUnchangedFrames: number;
    axMismatchCount: number;
    consecutiveChangedFrames: number;
  } {
    return {
      currentModel: this.currentModel,
      consecutiveUnchangedFrames: this.consecutiveUnchangedFrames,
      axMismatchCount: this.axMismatchCount,
      consecutiveChangedFrames: this.consecutiveChangedFrames,
    };
  }

  public reset(): void {
    this.currentModel = this.defaultModel;
    this.consecutiveUnchangedFrames = 0;
    this.axMismatchCount = 0;
    this.consecutiveChangedFrames = 0;
  }

  public forceEscalate(): string {
    if (!this.allowEscalation) return this.currentModel;
    this.currentModel = this.escalationModel;
    this.consecutiveChangedFrames = 0;
    return this.currentModel;
  }

  public update(signal: RouterSignal): string {
    if (signal.forceEscalation) {
      this.currentModel = this.escalationModel;
      this.consecutiveChangedFrames = 0;
      return this.currentModel;
    }

    if (!this.allowEscalation) {
      this.currentModel = this.defaultModel;
      if (signal.axMismatch) this.axMismatchCount += 1;
      if (!signal.frameChanged) {
        this.consecutiveUnchangedFrames += 1;
        this.consecutiveChangedFrames = 0;
      } else {
        this.consecutiveUnchangedFrames = 0;
        this.consecutiveChangedFrames += 1;
      }
      return this.currentModel;
    }

    if (signal.axMismatch) {
      this.axMismatchCount += 1;
      this.consecutiveChangedFrames = 0;
      this.currentModel = this.escalationModel;
      return this.currentModel;
    }

    if (!signal.frameChanged) {
      this.consecutiveUnchangedFrames += 1;
      this.consecutiveChangedFrames = 0;
      if (this.consecutiveUnchangedFrames >= this.unchangedThreshold) {
        this.currentModel = this.escalationModel;
      }
      return this.currentModel;
    }

    // Frame changed cleanly
    this.consecutiveUnchangedFrames = 0;
    this.consecutiveChangedFrames += 1;

    if (this.currentModel === this.escalationModel && this.consecutiveChangedFrames >= 2) {
      this.currentModel = this.defaultModel;
      this.axMismatchCount = 0;
    }

    return this.currentModel;
  }
}

const THINKING_RANK: Record<ThinkingLevelSetting, number> = {
  MINIMAL: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
};

export interface ThinkingRouterSignal {
  frameChanged: boolean;
  axMismatch: boolean;
  batchStoppedEarly?: boolean;
  steered?: boolean;
  forceRecovery?: boolean;
}

export interface ThinkingLevelRouterOptions {
  enabled?: boolean;
  unchangedThreshold?: number;
  cruiseLevel?: ThinkingLevelSetting;
}

export interface ThinkingRouterUpdate {
  level: ThinkingLevelSetting;
  changed: boolean;
  reason: string | null;
}

export class ThinkingLevelRouter {
  private readonly baseLevel: ThinkingLevelSetting;
  private readonly cruiseLevel: ThinkingLevelSetting;
  private readonly recoveryLevel: ThinkingLevelSetting;
  private readonly enabled: boolean;
  private readonly unchangedThreshold: number;
  private currentLevel: ThinkingLevelSetting;
  private lastReason: string | null = null;
  private consecutiveUnchangedFrames = 0;
  private consecutiveChangedFrames = 0;

  constructor(
    baseLevel: ThinkingLevelSetting,
    recoveryLevel: ThinkingLevelSetting,
    options?: ThinkingLevelRouterOptions,
  ) {
    this.baseLevel = baseLevel;
    const requestedCruise = options?.cruiseLevel ?? baseLevel;
    this.cruiseLevel =
      THINKING_RANK[requestedCruise] <= THINKING_RANK[baseLevel]
        ? requestedCruise
        : baseLevel;
    this.recoveryLevel =
      THINKING_RANK[recoveryLevel] >= THINKING_RANK[baseLevel]
        ? recoveryLevel
        : baseLevel;
    this.enabled = options?.enabled ?? true;
    this.unchangedThreshold = Math.max(1, options?.unchangedThreshold ?? 2);
    this.currentLevel = baseLevel;
  }

  public getCurrentLevel(): ThinkingLevelSetting {
    return this.currentLevel;
  }

  public isEscalated(): boolean {
    return THINKING_RANK[this.currentLevel] > THINKING_RANK[this.baseLevel];
  }

  public getLastReason(): string | null {
    return this.lastReason;
  }

  public reset(): void {
    this.currentLevel = this.baseLevel;
    this.lastReason = null;
    this.consecutiveUnchangedFrames = 0;
    this.consecutiveChangedFrames = 0;
  }

  public escalateNow(reason: string): ThinkingLevelSetting {
    if (!this.enabled) return this.currentLevel;
    this.currentLevel = this.recoveryLevel;
    this.lastReason = reason;
    this.consecutiveChangedFrames = 0;
    return this.currentLevel;
  }

  public update(signal: ThinkingRouterSignal): ThinkingRouterUpdate {
    const prev = this.currentLevel;

    if (!this.enabled) {
      this.currentLevel = this.baseLevel;
      if (!signal.frameChanged) {
        this.consecutiveUnchangedFrames += 1;
        this.consecutiveChangedFrames = 0;
      } else {
        this.consecutiveUnchangedFrames = 0;
        this.consecutiveChangedFrames += 1;
      }
      return { level: this.currentLevel, changed: false, reason: null };
    }

    const immediateReason = signal.forceRecovery
      ? "verify_gate"
      : signal.axMismatch
        ? "ax_mismatch"
        : signal.batchStoppedEarly
          ? "batch_stopped"
          : signal.steered
            ? "user_steer"
            : null;

    if (immediateReason) {
      this.currentLevel = this.recoveryLevel;
      this.lastReason = immediateReason;
      this.consecutiveChangedFrames = 0;
      return {
        level: this.currentLevel,
        changed: this.currentLevel !== prev,
        reason: immediateReason,
      };
    }

    if (!signal.frameChanged) {
      this.consecutiveUnchangedFrames += 1;
      this.consecutiveChangedFrames = 0;
      if (this.consecutiveUnchangedFrames >= this.unchangedThreshold) {
        this.currentLevel = this.recoveryLevel;
        this.lastReason = "stuck_frames";
        return {
          level: this.currentLevel,
          changed: this.currentLevel !== prev,
          reason: "stuck_frames",
        };
      }
      return { level: this.currentLevel, changed: false, reason: null };
    }

    // Frame changed cleanly
    this.consecutiveUnchangedFrames = 0;
    this.consecutiveChangedFrames += 1;

    if (
      THINKING_RANK[this.currentLevel] > THINKING_RANK[this.baseLevel] &&
      this.consecutiveChangedFrames >= 2
    ) {
      this.currentLevel = this.baseLevel;
      this.lastReason = "recovered";
      return {
        level: this.currentLevel,
        changed: true,
        reason: "recovered",
      };
    }

    if (
      this.currentLevel === this.baseLevel &&
      this.cruiseLevel !== this.baseLevel &&
      this.consecutiveChangedFrames >= 1
    ) {
      this.currentLevel = this.cruiseLevel;
      this.lastReason = "cruise";
      return {
        level: this.currentLevel,
        changed: true,
        reason: "cruise",
      };
    }

    return { level: this.currentLevel, changed: false, reason: null };
  }
}
