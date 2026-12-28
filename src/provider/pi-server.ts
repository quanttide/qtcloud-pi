import { dirname, join } from "node:path";
import type { AppConfig } from "./config.js";
import { shellQuote, type SandboxHandle } from "./sandbox.js";

const SERVER_CONFIG_FILENAME = "pi-server.json";
const LOG_FILENAME = "pi-remote.log";

export interface PiServerDeps {
  agentDir: string;
  sessionId: string;
  port?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

// 一个 Agent 对应一个 pi-remote + 一个 Pi 进程：Pi 会话键固定为 sessionId，
// JSONL 落在 $PI_CODING_AGENT_SESSION_DIR（<agentDir>/sessions），
// 冷恢复靠同 sessionId + 同会话目录重建进程。
export class PiServer {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly agentDir: string;
  private readonly sessionId: string;
  private readonly port: number;

  constructor(
    private readonly sandbox: SandboxHandle,
    private readonly config: AppConfig,
    deps: PiServerDeps,
  ) {
    this.agentDir = deps.agentDir;
    this.sessionId = deps.sessionId;
    this.port = deps.port ?? config.piPort;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  private get configPath(): string {
    return join(this.agentDir, SERVER_CONFIG_FILENAME);
  }

  private get logPath(): string {
    return join(this.agentDir, LOG_FILENAME);
  }

  private get sessionDir(): string {
    return join(this.agentDir, "sessions");
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async setup(): Promise<void> {
    const runtime = await this.sandbox.run(
      "command -v pi-remote >/dev/null 2>&1 && command -v pi >/dev/null 2>&1",
      { timeoutMs: 10_000 },
    );
    if (runtime.exitCode !== 0) {
      throw new Error(
        `Pi runtime is not installed in container: pi-remote and pi must be on PATH (${runtime.stderr || runtime.stdout})`,
      );
    }
    const serverConfig = JSON.stringify({
      piArgs: ["--mode", "rpc", "--session-id", this.sessionId, "--model", this.config.piModel],
    });
    const result = await this.sandbox.run(
      `mkdir -p ${shellQuote(dirname(this.configPath))} ${shellQuote(this.sessionDir)} && ` +
        `printf '%s' ${shellQuote(serverConfig)} > ${shellQuote(this.configPath)}`,
      { timeoutMs: 10_000 },
    );
    if (result.exitCode !== 0) {
      throw new Error(`Failed to write Pi server config: ${result.stderr || result.stdout}`);
    }
  }

  async start(): Promise<void> {
    const envs: Record<string, string> = {
      PI_CODING_AGENT_DIR: this.agentDir,
      PI_CODING_AGENT_SESSION_DIR: this.sessionDir,
    };
    const home = process.env.HOME;
    if (home) {
      envs.HOME = home;
    }
    if (this.config.deepseekApiKey) {
      envs.DEEPSEEK_API_KEY = this.config.deepseekApiKey;
    }
    if (this.config.giteaBaseUrl) {
      envs.GITEA_BASE_URL = this.config.giteaBaseUrl;
    }
    if (this.config.giteaToken) {
      envs.GITEA_TOKEN = this.config.giteaToken;
    }
    const command =
      `pi-remote start --port ${this.port} --host 127.0.0.1 ` +
      `--config ${shellQuote(this.configPath)} ` +
      `> ${shellQuote(this.logPath)} 2>&1`;
    await this.sandbox.runBackground(command, { envs });
  }

  async waitForHealth(): Promise<void> {
    const deadline = this.now() + this.config.healthTimeoutMs;
    while (this.now() < deadline) {
      const result = await this.sandbox.run(
        `curl -fsS --max-time 2 http://127.0.0.1:${this.port}/v1/health`,
        { timeoutMs: 5_000 },
      );
      if (result.exitCode === 0) return;
      await this.sleep(500);
    }
    const logResult = await this.sandbox.run(`cat ${shellQuote(this.logPath)}`).catch(() => null);
    const log = logResult?.stdout ?? "";
    throw new Error(`Pi server did not become healthy in ${this.config.healthTimeoutMs}ms: ${log}`);
  }

  async createSession(sessionId: string): Promise<void> {
    const response = await this.fetchImpl(`${this.baseUrl}/v1/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    if (!response.ok) {
      throw new Error(`Failed to create Pi session: ${response.status} ${await response.text()}`);
    }
  }

  async chat(sessionId: string, message: string): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}/v1/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, message }),
    });
  }
}
