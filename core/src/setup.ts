import { resolve } from "node:path";
import { ProviderManager } from "./cli-runner.ts";

export interface IsolatedHomeSetupResult {
  agyHome: string;
  claudeHome: string;
  agyInstalled: boolean;
  claudeInstalled: boolean;
}

export function initIsolatedHomes(options?: {
  baseDir?: string;
  coreUrl?: string;
}): IsolatedHomeSetupResult {
  const manager = new ProviderManager({ baseDir: options?.baseDir });
  const mcpBridgePath = resolve(import.meta.dir, "./mcp-bridge.ts");
  const coreUrl = options?.coreUrl ?? "http://127.0.0.1:4789";
  manager.ensureIsolatedHomes(coreUrl, mcpBridgePath);
  return {
    agyHome: manager.agyHome,
    claudeHome: manager.claudeHome,
    agyInstalled: Boolean(manager.getAgyBinary()),
    claudeInstalled: Boolean(manager.getClaudeBinary()),
  };
}

async function runIsolatedLogin(provider: "antigravity" | "claude"): Promise<number> {
  initIsolatedHomes();
  const manager = new ProviderManager();

  if (provider === "antigravity") {
    const agy = manager.getAgyBinary();
    if (!agy) {
      console.error("[Softdive] Antigravity CLI(agy)가 설치되어 있지 않습니다.");
      return 1;
    }
    console.log(`[Softdive] 전용 홈(${manager.agyHome})으로 Antigravity 로그인을 시작합니다...`);
    const proc = Bun.spawn([agy, "login"], {
      env: { ...process.env, HOME: manager.agyHome },
      cwd: manager.agyWorkspace,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return await proc.exited;
  }

  const claude = manager.getClaudeBinary();
  if (!claude) {
    console.error("[Softdive] Claude CLI(claude)가 설치되어 있지 않습니다.");
    return 1;
  }
  console.log(`[Softdive] 전용 홈(${manager.claudeHome})으로 Claude 로그인을 시작합니다...`);
  const proc = Bun.spawn([claude, "auth", "login", "--claudeai"], {
    env: {
      ...process.env,
      HOME: manager.claudeHome,
      CLAUDE_CONFIG_DIR: manager.claudeHome,
    },
    cwd: manager.claudeWorkspace,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await proc.exited;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const quiet = args.includes("--quiet");

  if (args[0] === "login") {
    const target = args[1];
    if (target !== "antigravity" && target !== "claude") {
      console.error("사용법: bun core/src/setup.ts login <antigravity|claude>");
      process.exit(1);
    }
    const code = await runIsolatedLogin(target);
    process.exit(code);
  }

  try {
    const res = initIsolatedHomes();
    if (!quiet) {
      console.log("[Softdive] 전용 격리 홈 초기화 완료");
      console.log(`- Antigravity 홈: ${res.agyHome} (${res.agyInstalled ? "agy 설치됨" : "agy 미설치"})`);
      console.log(`- Claude 홈:      ${res.claudeHome} (${res.claudeInstalled ? "claude 설치됨" : "claude 미설치"})`);
      console.log("로그인은 설정창(⌘,) → + 추가 또는 아래 명령으로 진행해 주세요:");
      console.log("  bun run login:agy");
      console.log("  bun run login:claude");
    }
  } catch (err) {
    if (!quiet) {
      console.error(
        `[Softdive] 격리 홈 초기화 실패: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    }
  }
}
