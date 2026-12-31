import { containsSensitiveData, readPrivateJson, writePrivateFile } from "./private-store.ts";

export const RECENT_TASK_COUNT = 5;
export const MAX_TASK_HISTORY = 50;
export const MAX_HISTORY_TEXT_CHARS = 500;
export const HISTORY_EDGE_CHARS = 250;
export const HISTORY_OMISSION_MARKER = "…(중략)…";

export type TaskStatus = "completed" | "stopped" | "error";

export interface FinishedTask {
  prompt: string;
  steers: string[];
  actions: string[];
  result: string;
  status: TaskStatus;
}

export interface HistoryEntry extends FinishedTask {
  at: number;
  checked: boolean;
  learnable: boolean;
}

export function compactHistoryText(raw: string): string {
  if (raw.length <= MAX_HISTORY_TEXT_CHARS) return raw;
  return `${raw.slice(0, HISTORY_EDGE_CHARS)}${HISTORY_OMISSION_MARKER}${raw.slice(-HISTORY_EDGE_CHARS)}`;
}

function compactTexts(texts: string[]): string[] {
  return texts.map((text) => compactHistoryText(text.trim())).filter(Boolean);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function parseEntry(value: unknown): HistoryEntry[] {
  const raw = (value ?? {}) as Partial<Record<keyof HistoryEntry, unknown>>;
  if (typeof raw.prompt !== "string" || !raw.prompt) return [];
  return [
    {
      at: typeof raw.at === "number" ? raw.at : 0,
      prompt: raw.prompt,
      steers: strings(raw.steers),
      actions: strings(raw.actions),
      result: typeof raw.result === "string" ? raw.result : "",
      status: "completed",
      checked: raw.checked === true,
      learnable: true,
    },
  ];
}

/**
 * The one list of finished tasks. New tasks see the last RECENT_TASK_COUNT of it, and learning is
 * due before an unchecked task drops out of that window, so nothing the user said falls in between.
 */
export class TaskHistory {
  public learningEnabled = true;
  private entries: HistoryEntry[];

  /** Without a path the history lives only as long as the process. */
  constructor(private readonly path?: string) {
    const saved = path ? readPrivateJson(path).entries : [];
    this.entries = Array.isArray(saved) ? saved.flatMap(parseEntry).slice(-MAX_TASK_HISTORY) : [];
  }

  public add(task: FinishedTask): void {
    if (!task.prompt.trim()) return;
    const texts = [task.prompt, ...task.steers, ...task.actions, task.result];
    const learnable =
      this.learningEnabled && task.status === "completed" && !texts.some(containsSensitiveData);
    this.entries.push({
      at: Date.now(),
      prompt: compactHistoryText(task.prompt.trim()),
      steers: compactTexts(task.steers),
      actions: compactTexts(task.actions).slice(-5),
      result: compactHistoryText(task.result.trim()),
      status: task.status,
      checked: false,
      learnable,
    });
    this.entries = this.entries.slice(-MAX_TASK_HISTORY);
    // Results may quote the screen, so they are kept only while new tasks still refer to them.
    for (const entry of this.entries.slice(0, -RECENT_TASK_COUNT)) {
      entry.actions = [];
      entry.result = "";
    }
    if (learnable) this.save();
  }

  public getRecent(): readonly HistoryEntry[] {
    return this.entries.slice(-RECENT_TASK_COUNT);
  }

  public getUnchecked(): HistoryEntry[] {
    return this.entries.filter((entry) => !entry.checked);
  }

  public getLearnable(): readonly HistoryEntry[] {
    return this.entries.filter((entry) => entry.learnable);
  }

  public isCheckDue(): boolean {
    const unchecked = this.getUnchecked();
    const wasCorrected = unchecked.some((entry) => entry.learnable && entry.steers.length > 0);
    return wasCorrected || unchecked.length >= RECENT_TASK_COUNT;
  }

  public markChecked(entries: HistoryEntry[]): void {
    for (const entry of entries) entry.checked = true;
    if (entries.some((entry) => entry.learnable)) this.save();
  }

  /** Recent tasks stay visible to new tasks, but nothing said so far is learned again. */
  public forgetForLearning(): void {
    for (const entry of this.entries) {
      entry.checked = true;
      entry.learnable = false;
    }
    this.save();
  }

  public clear(): void {
    this.entries = [];
    this.save();
  }

  // Only learnable tasks reach the disk; secrets and tasks done with memory off stay in the process.
  private save(): void {
    if (!this.path) return;
    const entries = this.getLearnable().map(({ learnable, status, ...saved }) => saved);
    try {
      writePrivateFile(this.path, JSON.stringify({ entries }, null, 2) + "\n");
    } catch {
      // The running app keeps working from the list in memory.
    }
  }
}
