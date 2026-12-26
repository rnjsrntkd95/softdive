export interface KeepAwakeBackend {
  start(): void;
  stop(): void;
}

export class MacCaffeinateBackend implements KeepAwakeBackend {
  private readonly disabled: boolean;
  private proc: ReturnType<typeof Bun.spawn> | null = null;

  constructor(options?: { disabled?: boolean }) {
    this.disabled = options?.disabled ?? false;
  }

  public start(): void {
    if (this.disabled || process.platform !== "darwin" || this.proc) return;
    try {
      // -d: prevent display sleep (stops display-sleep-triggered lock)
      // -i: prevent system idle sleep
      // -u: declare user activity so the display wakes/stays awake
      // -w <pid>: auto-exit if Softdive Core terminates unexpectedly
      this.proc = Bun.spawn(
        ["/usr/bin/caffeinate", "-d", "-i", "-u", "-w", String(process.pid)],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      console.log("[Softdive] keep-awake ON (caffeinate -d -i -u)");
    } catch (err) {
      console.warn(
        `[Softdive] keep-awake failed to start: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.proc = null;
    }
  }

  public stop(): void {
    if (!this.proc) return;
    const ref = this.proc;
    this.proc = null;
    try {
      ref.kill("SIGTERM");
      console.log("[Softdive] keep-awake OFF");
    } catch {
      // Already exited
    }
  }
}

class NoopKeepAwakeBackend implements KeepAwakeBackend {
  public start(): void {}
  public stop(): void {}
}

export class KeepAwakeGuard {
  private readonly backend: KeepAwakeBackend;
  private readonly owners = new Set<string>();

  constructor(options?: { backend?: KeepAwakeBackend; disabled?: boolean }) {
    if (options?.backend) {
      this.backend = options.backend;
    } else if (options?.disabled) {
      this.backend = new NoopKeepAwakeBackend();
    } else {
      this.backend = new MacCaffeinateBackend();
    }
  }

  public isActive(): boolean {
    return this.owners.size > 0;
  }

  public getOwnerCount(): number {
    return this.owners.size;
  }

  public acquire(ownerId: string): void {
    if (!ownerId) return;
    const wasEmpty = this.owners.size === 0;
    this.owners.add(ownerId);
    if (wasEmpty) {
      this.backend.start();
    }
  }

  public release(ownerId: string): void {
    if (!this.owners.delete(ownerId)) return;
    if (this.owners.size === 0) {
      this.backend.stop();
    }
  }

  public releaseAll(): void {
    if (this.owners.size === 0) return;
    this.owners.clear();
    this.backend.stop();
  }
}
