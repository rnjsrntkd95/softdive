export interface AcpClientOptions {
  agyBinary: () => string | null;
  agyHome: string;
  workspaceDir: string;
  maxWarmAgeMs?: number;
  getMcpServers?: () => Array<{
    name: string;
    command: string;
    args: string[];
    env?: Array<{ name: string; value: string }>;
  }>;
  onSessionConsumed?: () => void;
}

export interface AcpPromptInput {
  text: string;
  imageBase64?: string;
  imageMimeType?: string;
}

export interface AcpLiveSession {
  readonly sessionId: string;
  sendTurn(input: AcpPromptInput, signal: AbortSignal): Promise<string>;
  close(): void;
}

export interface AcpRunTaskOptions {
  modelId: string;
  prompt: string;
  initialScreenshotBase64?: string;
  initialScreenshotMimeType?: string;
  signal: AbortSignal;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface StandbySession {
  sessionId: string;
  modelId: string;
  createdAt: number;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export class AgyAcpClient {
  private readonly agyBinary: () => string | null;
  private readonly agyHome: string;
  private readonly workspaceDir: string;
  private readonly maxWarmAgeMs: number;
  private readonly getMcpServers?: AcpClientOptions["getMcpServers"];
  private readonly onSessionConsumed?: () => void;

  private proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private initPromise: Promise<void> | null = null;
  private supportsImagePrompt = false;
  private seq = 0;
  private pending = new Map<number, PendingRpc>();
  private standby: StandbySession | null = null;
  private prewarmPromise: Promise<void> | null = null;
  private sessionChunks = new Map<string, string[]>();
  private disposed = false;

  constructor(options: AcpClientOptions) {
    this.agyBinary = options.agyBinary;
    this.agyHome = options.agyHome;
    this.workspaceDir = options.workspaceDir;
    this.maxWarmAgeMs = options.maxWarmAgeMs ?? 10 * 60_000;
    this.getMcpServers = options.getMcpServers;
    this.onSessionConsumed = options.onSessionConsumed;
  }

  public isReady(): boolean {
    return (
      this.proc !== null &&
      this.standby !== null &&
      Date.now() - this.standby.createdAt < this.maxWarmAgeMs
    );
  }

  public getWarmModel(): string | null {
    if (!this.standby) return null;
    if (Date.now() - this.standby.createdAt >= this.maxWarmAgeMs) return null;
    return this.standby.modelId;
  }

  public prewarm(modelId: string): void {
    if (this.disposed) return;
    const agy = this.agyBinary();
    if (!agy) return;

    // Fast path: standby session already exists on the live ACP server
    if (
      this.proc !== null &&
      this.standby !== null &&
      Date.now() - this.standby.createdAt < this.maxWarmAgeMs
    ) {
      if (this.standby.modelId === modelId) {
        return;
      }
      const target = this.standby;
      target.modelId = modelId;
      void this.request("session/set_model", {
        sessionId: target.sessionId,
        modelId,
      }).catch(() => {
        if (this.standby === target) this.standby = null;
      });
      return;
    }

    if (this.prewarmPromise) return;
    const p = (async () => {
      try {
        await this.ensureInitialized();
        if (this.disposed || this.standby) return;
        const created = await this.createSession(modelId);
        if (!this.disposed && !this.standby) {
          this.standby = created;
        }
      } catch {
        // Ignore background prewarm failures; next runTask retries lazily
      }
    })().finally(() => {
      if (this.prewarmPromise === p) this.prewarmPromise = null;
    });
    this.prewarmPromise = p;
  }

  public clearStandby(): void {
    this.standby = null;
  }

  public dispose(): void {
    this.disposed = true;
    this.killProcess(new Error("ACP 클라이언트가 종료되었습니다."));
  }

  public async startSession(opts: {
    modelId: string;
    signal: AbortSignal;
  }): Promise<AcpLiveSession> {
    if (this.disposed) {
      throw new Error("ACP 클라이언트가 종료되었습니다.");
    }
    if (opts.signal.aborted) {
      throw new Error("작업이 중단되었습니다.");
    }
    await this.ensureInitialized();

    let sessionId: string;
    const isFreshStandby =
      this.standby !== null &&
      this.standby.modelId === opts.modelId &&
      Date.now() - this.standby.createdAt < this.maxWarmAgeMs;

    if (isFreshStandby) {
      sessionId = this.standby!.sessionId;
      this.standby = null;
      console.log(`[Softdive] acp-warm-hit model=${opts.modelId}`);
      this.onSessionConsumed?.();
    } else if (
      this.standby !== null &&
      Date.now() - this.standby.createdAt < this.maxWarmAgeMs
    ) {
      // Reuse warm standby session instantly via session/set_model
      sessionId = this.standby.sessionId;
      this.standby = null;
      console.log(`[Softdive] acp-warm-model-switch model=${opts.modelId}`);
      await this.request("session/set_model", {
        sessionId,
        modelId: opts.modelId,
      });
      this.onSessionConsumed?.();
    } else {
      this.standby = null;
      console.log(`[Softdive] acp-cold-session model=${opts.modelId}`);
      const created = await this.createSession(opts.modelId);
      sessionId = created.sessionId;
      this.onSessionConsumed?.();
    }

    let closed = false;
    const client = this;

    return {
      sessionId,
      async sendTurn(input: AcpPromptInput, signal: AbortSignal): Promise<string> {
        if (closed || client.disposed) {
          throw new Error("ACP 세션이 종료되었습니다.");
        }
        if (signal.aborted) {
          throw new Error("작업이 중단되었습니다.");
        }

        const promptParts: Array<Record<string, unknown>> = [];
        if (input.imageBase64 && client.supportsImagePrompt) {
          promptParts.push({
            type: "image",
            data: input.imageBase64,
            mimeType: input.imageMimeType ?? "image/jpeg",
          });
        }
        promptParts.push({ type: "text", text: input.text });

        const chunks: string[] = [];
        client.sessionChunks.set(sessionId, chunks);

        let cancelWatchdog: ReturnType<typeof setTimeout> | null = null;
        let abortedByCaller = false;
        let rejectOnAbort: ((err: Error) => void) | null = null;

        const abortPromise = new Promise<never>((_resolve, reject) => {
          rejectOnAbort = reject;
        });

        const onAbort = () => {
          abortedByCaller = true;
          client.sendNotification("session/cancel", { sessionId });
          cancelWatchdog = setTimeout(() => {
            // Force-recycle only if ACP server fails to settle after session/cancel
            client.killProcess(new Error("작업이 중단되었습니다."));
          }, 2_000);
          rejectOnAbort?.(new Error("작업이 중단되었습니다."));
        };

        signal.addEventListener("abort", onAbort, { once: true });

        try {
          const promptPromise = client.request(
            "session/prompt",
            { sessionId, prompt: promptParts },
            5 * 60_000,
          );
          await Promise.race([promptPromise, abortPromise]);
          if (abortedByCaller || signal.aborted) {
            throw new Error("작업이 중단되었습니다.");
          }
          return chunks.join("").trim() || "완료되었습니다.";
        } catch (err) {
          if (abortedByCaller || signal.aborted) {
            throw new Error("작업이 중단되었습니다.");
          }
          throw err;
        } finally {
          signal.removeEventListener("abort", onAbort);
          if (cancelWatchdog) clearTimeout(cancelWatchdog);
          client.sessionChunks.delete(sessionId);
        }
      },
      close(): void {
        if (closed) return;
        closed = true;
        client.sessionChunks.delete(sessionId);
      },
    };
  }

  public async runTask(opts: AcpRunTaskOptions): Promise<string> {
    const session = await this.startSession({
      modelId: opts.modelId,
      signal: opts.signal,
    });
    try {
      return await session.sendTurn(
        {
          text: opts.prompt,
          imageBase64: opts.initialScreenshotBase64,
          imageMimeType: opts.initialScreenshotMimeType,
        },
        opts.signal,
      );
    } finally {
      session.close();
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.proc !== null && this.initPromise) {
      return this.initPromise;
    }
    const agy = this.agyBinary();
    if (!agy) {
      throw new Error("Antigravity CLI(agy)가 설치되어 있지 않습니다.");
    }

    const proc = Bun.spawn(
      [
        agy,
        "acp",
        "--dangerously-skip-permissions",
        "--include-default-customizations=false",
      ],
      {
        env: { ...process.env, HOME: this.agyHome },
        cwd: this.workspaceDir,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    ) as Bun.Subprocess<"pipe", "pipe", "pipe">;

    this.proc = proc;
    this.standby = null;
    this.supportsImagePrompt = false;
    this.sessionChunks.clear();

    void proc.exited.then(() => {
      if (this.proc === proc) {
        this.proc = null;
        this.initPromise = null;
        this.standby = null;
        const err = new Error("Antigravity ACP 프로세스가 종료되었습니다.");
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(err);
          this.pending.delete(id);
        }
      }
    });

    void this.readLoop(proc);

    this.initPromise = (async () => {
      const result = (await this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "softdive", version: "1.0.0" },
      }, 20_000)) as {
        agentCapabilities?: {
          promptCapabilities?: { image?: boolean };
        };
      } | null;
      this.supportsImagePrompt = Boolean(
        result?.agentCapabilities?.promptCapabilities?.image,
      );
    })();

    try {
      await this.initPromise;
    } catch (err) {
      this.killProcess(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  private async createSession(modelId: string): Promise<StandbySession> {
    const mcpServers = this.getMcpServers?.() ?? [];
    const res = (await this.request(
      "session/new",
      {
        cwd: this.workspaceDir,
        mcpServers,
      },
      30_000,
    )) as { sessionId?: string } | null;
    const sessionId = res?.sessionId;
    if (!sessionId) {
      throw new Error("ACP session/new 응답에 sessionId가 없습니다.");
    }
    await this.request(
      "session/set_model",
      { sessionId, modelId },
      15_000,
    );
    return {
      sessionId,
      modelId,
      createdAt: Date.now(),
    };
  }

  private async readLoop(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let msg: JsonRpcMessage;
          try {
            msg = JSON.parse(line) as JsonRpcMessage;
          } catch {
            continue;
          }
          this.handleIncoming(msg);
        }
      }
    } catch {
      // Stream closed during shutdown
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
  }

  private handleIncoming(msg: JsonRpcMessage): void {
    // 1. Incoming server-to-client request (e.g. session/request_permission)
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      if (msg.method === "session/request_permission") {
        const options = Array.isArray(msg.params?.options)
          ? (msg.params.options as Array<{ optionId?: string; kind?: string }>)
          : [];
        const preferred =
          options.find((o) => o.kind === "allow_always") ??
          options.find((o) => o.kind === "allow_once") ??
          options[0];
        this.writeJson({
          jsonrpc: "2.0",
          id: msg.id,
          result: preferred?.optionId
            ? { outcome: { outcome: "selected", optionId: preferred.optionId } }
            : { outcome: { outcome: "cancelled" } },
        });
        return;
      }
      this.writeJson({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
      });
      return;
    }

    // 2. Notification (session/update)
    if (msg.method === "session/update") {
      const params = msg.params as
        | {
            sessionId?: string;
            update?: {
              sessionUpdate?: string;
              content?: { type?: string; text?: string };
            };
          }
        | undefined;
      const targetSessionId =
        params?.sessionId ??
        (this.sessionChunks.size === 1
          ? this.sessionChunks.keys().next().value
          : undefined);
      const targetChunks = targetSessionId
        ? this.sessionChunks.get(targetSessionId)
        : undefined;
      if (
        targetChunks &&
        params?.update?.sessionUpdate === "agent_message_chunk" &&
        params.update.content?.type === "text" &&
        typeof params.update.content.text === "string"
      ) {
        targetChunks.push(params.update.content.text);
      }
      return;
    }

    // 3. Response to our outgoing request
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || `ACP 오류 (${msg.error.code ?? "unknown"})`));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<unknown> {
    if (!this.proc) {
      return Promise.reject(new Error("Antigravity ACP 프로세스가 실행 중이 아닙니다."));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP ${method} 타임아웃`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    try {
      this.writeJson({ jsonrpc: "2.0", method, params });
    } catch {
      // Ignore closed stdin
    }
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.proc) throw new Error("ACP stdin closed");
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
    void this.proc.stdin.flush();
  }

  private killProcess(reason: Error): void {
    const proc = this.proc;
    this.proc = null;
    this.initPromise = null;
    this.standby = null;
    this.supportsImagePrompt = false;
    this.sessionChunks.clear();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      this.pending.delete(id);
    }
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // Ignore
    }
    try {
      proc.kill("SIGTERM");
    } catch {
      // Ignore
    }
  }
}
