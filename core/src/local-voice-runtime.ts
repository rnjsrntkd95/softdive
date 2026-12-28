import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { LocalVoiceConfig } from "./local-voice.ts";

export type ManagedSttEngine = "tinyasr" | "mlx-audio";

export interface LocalSttCatalogEntry {
  id: string;
  name: string;
  engine: ManagedSttEngine;
  repo: string;
  sizeLabel: string;
  badge: string;
  note: string;
}

export interface LocalSttModelStatus extends LocalSttCatalogEntry {
  downloaded: boolean;
  downloading: boolean;
  selected: boolean;
  localPath: string;
}

export interface ActiveModelDownload {
  modelId: string;
  stage: string;
  error?: string;
}

export interface LocalModelsSnapshot {
  modelsDir: string;
  venvDir: string;
  activeDownload: ActiveModelDownload | null;
  customModelPath: string;
  customPathValid: boolean;
  models: LocalSttModelStatus[];
}

export const LOCAL_STT_CATALOG: LocalSttCatalogEntry[] = [
  {
    id: "tinyasr-ko",
    name: "TinyASR 한국어",
    engine: "tinyasr",
    repo: "ko",
    sizeLabel: "~36 MB",
    badge: "초경량",
    note: "CPU 전용 · RAM ~45MB",
  },
  {
    id: "qwen3-asr-0.6b",
    name: "Qwen3-ASR 0.6B",
    engine: "mlx-audio",
    repo: "mlx-community/Qwen3-ASR-0.6B-4bit",
    sizeLabel: "~480 MB",
    badge: "빠름",
    note: "Apple Silicon · 한영 혼용",
  },
  {
    id: "cohere-transcribe-nano",
    name: "Cohere Transcribe 2 Nano",
    engine: "mlx-audio",
    repo: "mlx-community/cohere-transcribe-2.0-nano-8bit",
    sizeLabel: "~500 MB",
    badge: "추천",
    note: "Apple Silicon · 다국어 정밀",
  },
  {
    id: "qwen3-asr-1.7b",
    name: "Qwen3-ASR 1.7B",
    engine: "mlx-audio",
    repo: "mlx-community/Qwen3-ASR-1.7B-4bit",
    sizeLabel: "~1.1 GB",
    badge: "정밀",
    note: "높은 한국어 인식률",
  },
  {
    id: "whisper-large-v3-turbo",
    name: "Whisper Large V3 Turbo",
    engine: "mlx-audio",
    repo: "mlx-community/whisper-large-v3-turbo-asr-fp16",
    sizeLabel: "~1.6 GB",
    badge: "",
    note: "다국어 표준",
  },
];

export function findCatalogModel(modelId: string): LocalSttCatalogEntry | null {
  return LOCAL_STT_CATALOG.find((m) => m.id === modelId) ?? null;
}

export function expandUserPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

interface RunningWorker {
  proc: ReturnType<typeof Bun.spawn>;
  key: string;
  url: string;
  modelId: string;
}

export interface LocalVoiceRuntimeOptions {
  baseDir?: string;
  workerScriptPath?: string;
  uvBin?: string | null;
  mockMode?: boolean;
}

export class LocalVoiceRuntimeManager {
  public readonly baseDir: string;
  public readonly voiceDir: string;
  public readonly modelsDir: string;
  public readonly venvDir: string;

  private readonly workerScriptPath: string;
  private readonly uvBinOverride?: string | null;
  private readonly mockMode: boolean;

  private activeDownload: ActiveModelDownload | null = null;
  private runningWorker: RunningWorker | null = null;
  private startingPromise: Promise<string> | null = null;
  private startingKey = "";

  constructor(options?: LocalVoiceRuntimeOptions) {
    this.baseDir = resolve(options?.baseDir ?? join(homedir(), ".softdive"));
    this.voiceDir = join(this.baseDir, "voice");
    this.modelsDir = join(this.voiceDir, "models");
    this.venvDir = join(this.voiceDir, "venv");
    this.workerScriptPath =
      options?.workerScriptPath ??
      resolve(import.meta.dir, "../scripts/local_stt_worker.py");
    this.uvBinOverride = options?.uvBin;
    this.mockMode = Boolean(options?.mockMode);
  }

  public getModelsDir(): string {
    return this.modelsDir;
  }

  public getVenvDir(): string {
    return this.venvDir;
  }

  public getModelPath(modelId: string): string {
    return join(this.modelsDir, modelId);
  }

  public isModelDownloaded(modelId: string): boolean {
    const dir = this.getModelPath(modelId);
    if (!existsSync(dir)) return false;
    if (existsSync(join(dir, ".softdive-ready.json"))) return true;
    try {
      const files = readdirSync(dir);
      return files.some(
        (f) =>
          f.endsWith(".safetensors") ||
          f.endsWith(".gguf") ||
          f.endsWith(".onnx") ||
          f.endsWith(".bin") ||
          f.endsWith(".npz"),
      );
    } catch {
      return false;
    }
  }

  public validateCustomModelPath(rawPath: string): {
    valid: boolean;
    resolvedPath: string;
    engine: ManagedSttEngine;
    label: string;
  } {
    const resolvedPath = expandUserPath(rawPath);
    if (!resolvedPath || !existsSync(resolvedPath)) {
      return {
        valid: false,
        resolvedPath,
        engine: "mlx-audio",
        label: "",
      };
    }
    try {
      const st = statSync(resolvedPath);
      if (st.isDirectory()) {
        const entries = readdirSync(resolvedPath).map((s) => s.toLowerCase());
        const looksTinyAsr = entries.some(
          (e) => e.includes("tinyasr") || e.includes("zipformer"),
        );
        return {
          valid: true,
          resolvedPath,
          engine: looksTinyAsr ? "tinyasr" : "mlx-audio",
          label: basename(resolvedPath),
        };
      }
      if (st.isFile()) {
        const lower = basename(resolvedPath).toLowerCase();
        return {
          valid: true,
          resolvedPath,
          engine: lower.includes("tinyasr") ? "tinyasr" : "mlx-audio",
          label: basename(resolvedPath),
        };
      }
    } catch {
      // Invalid or unreadable path
    }
    return {
      valid: false,
      resolvedPath,
      engine: "mlx-audio",
      label: "",
    };
  }

  public listModels(
    activeModelId: string,
    customModelPath: string,
  ): LocalModelsSnapshot {
    const customCheck = customModelPath
      ? this.validateCustomModelPath(customModelPath)
      : { valid: false, resolvedPath: "" };
    const models: LocalSttModelStatus[] = LOCAL_STT_CATALOG.map((entry) => ({
      ...entry,
      downloaded: this.isModelDownloaded(entry.id),
      downloading: this.activeDownload?.modelId === entry.id && !this.activeDownload.error,
      selected: !customModelPath && activeModelId === entry.id,
      localPath: this.getModelPath(entry.id),
    }));
    return {
      modelsDir: this.modelsDir,
      venvDir: this.venvDir,
      activeDownload: this.activeDownload ? { ...this.activeDownload } : null,
      customModelPath,
      customPathValid: customCheck.valid,
      models,
    };
  }

  public getManagedReadiness(cfg: LocalVoiceConfig): {
    ready: boolean;
    statusText: string;
  } {
    if (cfg.customModelPath.trim()) {
      const check = this.validateCustomModelPath(cfg.customModelPath);
      return check.valid
        ? { ready: true, statusText: `로컬 폴더 · ${check.label}` }
        : { ready: false, statusText: "모델 폴더를 찾을 수 없음" };
    }
    if (cfg.managedModelId) {
      const entry = findCatalogModel(cfg.managedModelId);
      const label = entry?.name ?? cfg.managedModelId;
      if (this.isModelDownloaded(cfg.managedModelId)) {
        return { ready: true, statusText: `${label} · 준비됨` };
      }
      return { ready: false, statusText: `${label} · 다운로드 필요` };
    }
    return { ready: false, statusText: "모델 다운로드 필요" };
  }

  public resolveUvBinary(): string | null {
    if (this.uvBinOverride !== undefined) return this.uvBinOverride;
    const fromPath = Bun.which("uv");
    if (fromPath && existsSync(fromPath)) return fromPath;
    const home = homedir();
    const candidates = [
      "/opt/homebrew/bin/uv",
      "/usr/local/bin/uv",
      join(home, ".local/bin/uv"),
      join(home, ".cargo/bin/uv"),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    return null;
  }

  private getVenvPython(): string {
    return join(this.venvDir, "bin/python");
  }

  private async runProcess(cmd: string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
    const proc = Bun.spawn(cmd, {
      env: env ?? process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stderr: stderr.trim() };
  }

  private async ensureEngineInstalled(engine: ManagedSttEngine): Promise<string> {
    mkdirSync(this.voiceDir, { recursive: true });
    mkdirSync(this.modelsDir, { recursive: true });

    const uv = this.resolveUvBinary();
    const venvPy = this.getVenvPython();

    if (!existsSync(venvPy)) {
      if (!uv) {
        throw new Error("uv가 설치되어 있지 않습니다. 'brew install uv' 후 다시 시도해 주세요.");
      }
      let venvRes = await this.runProcess([uv, "venv", "--python", "3.12", this.venvDir]);
      if (venvRes.code !== 0) {
        venvRes = await this.runProcess([uv, "venv", this.venvDir]);
      }
      if (venvRes.code !== 0) {
        throw new Error(`로컬 음성 환경 생성 실패: ${venvRes.stderr.slice(0, 160)}`);
      }
    }

    const importCheck = engine === "tinyasr" ? "import tinyasr" : "import mlx_audio, huggingface_hub";
    const checkRes = await this.runProcess([venvPy, "-c", importCheck]);
    if (checkRes.code === 0) {
      return venvPy;
    }

    if (!uv) {
      throw new Error("uv가 설치되어 있지 않습니다. 'brew install uv' 후 다시 시도해 주세요.");
    }
    const pkgs =
      engine === "tinyasr" ? ["tinyasr"] : ["mlx-audio", "huggingface_hub"];
    const installRes = await this.runProcess([
      uv,
      "pip",
      "install",
      "--python",
      venvPy,
      ...pkgs,
    ]);
    if (installRes.code !== 0) {
      throw new Error(
        `음성 엔진(${engine}) 설치 실패: ${installRes.stderr.slice(0, 180)}`,
      );
    }
    return venvPy;
  }

  public startDownload(
    modelId: string,
    onComplete?: () => void,
  ): { ok: boolean; message: string; activeDownload: ActiveModelDownload | null } {
    const entry = findCatalogModel(modelId);
    if (!entry) {
      return { ok: false, message: "알 수 없는 모델입니다.", activeDownload: this.activeDownload };
    }
    if (this.activeDownload && !this.activeDownload.error) {
      return {
        ok: false,
        message: "이미 다른 모델을 다운로드 중입니다.",
        activeDownload: { ...this.activeDownload },
      };
    }

    if (this.mockMode) {
      const targetDir = this.getModelPath(entry.id);
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(
        join(targetDir, ".softdive-ready.json"),
        JSON.stringify({ engine: entry.engine, modelId: entry.id, mock: true }),
        "utf8",
      );
      this.activeDownload = null;
      onComplete?.();
      return { ok: true, message: `${entry.name} 준비 완료`, activeDownload: null };
    }

    this.activeDownload = { modelId: entry.id, stage: "런타임 준비 중…" };
    void (async () => {
      try {
        const venvPy = await this.ensureEngineInstalled(entry.engine);
        this.activeDownload = { modelId: entry.id, stage: "모델 다운로드 중…" };
        const targetDir = this.getModelPath(entry.id);
        mkdirSync(targetDir, { recursive: true });

        const proc = Bun.spawn(
          [
            venvPy,
            this.workerScriptPath,
            "--download",
            "--engine",
            entry.engine,
            "--model-id",
            entry.id,
            "--repo",
            entry.repo,
            "--dir",
            targetDir,
            "--lang",
            "ko",
          ],
          {
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (code !== 0) {
          let errMsg = stderr.trim().slice(0, 180) || "다운로드 실패";
          for (const line of stdout.split("\n").reverse()) {
            try {
              const parsed = JSON.parse(line) as { event?: string; message?: string };
              if (parsed.event === "error" && parsed.message) {
                errMsg = parsed.message.slice(0, 180);
                break;
              }
            } catch {
              // Ignore non-JSON lines
            }
          }
          this.activeDownload = { modelId: entry.id, stage: "오류", error: errMsg };
          return;
        }
        this.activeDownload = null;
        onComplete?.();
      } catch (err) {
        this.activeDownload = {
          modelId: entry.id,
          stage: "오류",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })();

    return {
      ok: true,
      message: `${entry.name} 다운로드를 시작했습니다.`,
      activeDownload: { ...this.activeDownload },
    };
  }

  public deleteModel(modelId: string): { ok: boolean; message: string } {
    if (!findCatalogModel(modelId)) {
      return { ok: false, message: "알 수 없는 모델입니다." };
    }
    if (this.runningWorker?.modelId === modelId) {
      this.stopWorker();
    }
    const dir = this.getModelPath(modelId);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
    return { ok: true, message: "모델 삭제됨" };
  }

  public async ensureWorkerUrl(cfg: LocalVoiceConfig): Promise<string> {
    let engine: ManagedSttEngine;
    let modelPath: string;
    let modelId = "";
    const lang = cfg.language.trim() || "ko";

    if (cfg.customModelPath.trim()) {
      const check = this.validateCustomModelPath(cfg.customModelPath);
      if (!check.valid) {
        throw new Error(`지정한 모델 폴더를 찾을 수 없습니다: ${cfg.customModelPath}`);
      }
      engine = check.engine;
      modelPath = check.resolvedPath;
    } else {
      const entry = findCatalogModel(cfg.managedModelId);
      if (!entry) {
        throw new Error("설정에서 음성 모델을 다운로드해 주세요.");
      }
      if (!this.isModelDownloaded(entry.id)) {
        throw new Error(`${entry.name} 모델이 아직 다운로드되지 않았습니다.`);
      }
      engine = entry.engine;
      modelPath = this.getModelPath(entry.id);
      modelId = entry.id;
    }

    const key = `${engine}|${modelPath}|${lang}`;
    if (
      this.runningWorker &&
      this.runningWorker.key === key &&
      this.runningWorker.proc.exitCode === null
    ) {
      return this.runningWorker.url;
    }
    if (this.startingPromise && this.startingKey === key) {
      return this.startingPromise;
    }

    this.startingKey = key;
    const p = (async () => {
      this.stopWorker();
      const venvPy = await this.ensureEngineInstalled(engine);
      const proc = Bun.spawn(
        [
          venvPy,
          this.workerScriptPath,
          "--serve",
          "--engine",
          engine,
          "--model-path",
          modelPath,
          "--lang",
          lang,
          "--host",
          "127.0.0.1",
          "--port",
          "0",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const port = await new Promise<number>((resolvePort, rejectPort) => {
        const timer = setTimeout(() => {
          try {
            proc.kill();
          } catch {
            // Ignore
          }
          rejectPort(new Error("로컬 음성 엔진 시작 시간 초과 (60초)"));
        }, 60_000);

        let stdoutBuf = "";
        let stderrBuf = "";

        const readStream = async (
          stream: ReadableStream<Uint8Array> | null,
          isStdout: boolean,
        ) => {
          if (!stream) return;
          const reader = stream.getReader();
          const decoder = new TextDecoder();
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              const chunk = decoder.decode(value, { stream: true });
              if (isStdout) {
                stdoutBuf += chunk;
                const match = stdoutBuf.match(/SOFTDIVE_STT_READY:(\d+)/);
                if (match) {
                  clearTimeout(timer);
                  resolvePort(Number(match[1]));
                  return;
                }
              } else {
                stderrBuf = (stderrBuf + chunk).slice(-600);
              }
            }
          } catch {
            // Stream closed
          }
        };

        void readStream(proc.stdout, true);
        void readStream(proc.stderr, false);
        void proc.exited.then((code) => {
          clearTimeout(timer);
          if (this.runningWorker?.proc === proc) {
            this.runningWorker = null;
          }
          rejectPort(
            new Error(
              `로컬 음성 엔진 종료 (code ${code})${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 140)}` : ""}`,
            ),
          );
        });
      });

      const url = `http://127.0.0.1:${port}/v1/audio/transcriptions`;
      this.runningWorker = { proc, key, url, modelId };
      return url;
    })().finally(() => {
      if (this.startingKey === key) {
        this.startingPromise = null;
        this.startingKey = "";
      }
    });

    this.startingPromise = p;
    return p;
  }

  public stopWorker(): void {
    const existing = this.runningWorker;
    this.runningWorker = null;
    if (existing) {
      try {
        existing.proc.kill();
      } catch {
        // Ignore
      }
    }
  }
}
