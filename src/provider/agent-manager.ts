import { posix } from "node:path";
import type { AppConfig } from "./config.js";
import { PiServer } from "./pi-server.js";
import {
  connectE2bSandbox,
  createE2bSandbox,
  isSandboxNotFoundError,
  normalizeWorkspacePath,
  shellQuote,
  WORKSPACE_ROOT,
  type SandboxConnector,
  type SandboxFactory,
  type SandboxHandle,
} from "./sandbox.js";

export interface AgentRecord {
  id: string;
  sessionId: string;
  sandbox: SandboxHandle;
  pi: PiServer;
}

export class AgentNotFoundError extends Error {
  constructor(id: string) {
    super(`Agent not found: ${id}`);
    this.name = "AgentNotFoundError";
  }
}

export interface AgentManagerDeps {
  sandboxFactory?: SandboxFactory;
  sandboxConnector?: SandboxConnector;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class AgentManager {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly pending = new Map<string, Promise<AgentRecord>>();
  private readonly sandboxFactory: SandboxFactory;
  private readonly sandboxConnector: SandboxConnector;

  constructor(
    private readonly config: AppConfig,
    private readonly deps: AgentManagerDeps = {},
  ) {
    this.sandboxFactory = deps.sandboxFactory ?? createE2bSandbox;
    this.sandboxConnector = deps.sandboxConnector ?? connectE2bSandbox;
  }

  private connectionOptions() {
    return {
      apiKey: this.config.e2bApiKey,
      apiUrl: this.config.e2bApiUrl,
      domain: this.config.e2bDomain,
    };
  }

  async create(): Promise<{ id: string }> {
    const sandbox = await this.sandboxFactory({
      ...this.connectionOptions(),
      template: this.config.template,
      timeoutMs: this.config.sandboxTimeoutMs,
    });
    try {
      const pi = new PiServer(sandbox, this.config, {
        fetchImpl: this.deps.fetchImpl,
        sleep: this.deps.sleep,
        now: this.deps.now,
      });
      await pi.setup();
      const workspace = await sandbox.run(`mkdir -p ${shellQuote(WORKSPACE_ROOT)}`);
      if (workspace.exitCode !== 0) {
        throw new Error(`Failed to prepare workspace directory: ${workspace.stderr || workspace.stdout}`);
      }
      await pi.start();
      await pi.waitForHealth();
      const sessionId = sandbox.id;
      await pi.createSession(sessionId);
      this.agents.set(sandbox.id, { id: sandbox.id, sessionId, sandbox, pi });
      return { id: sandbox.id };
    } catch (error) {
      await sandbox.kill().catch(() => undefined);
      throw error;
    }
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }

  get(id: string): AgentRecord | undefined {
    return this.agents.get(id);
  }

  private async resolve(id: string): Promise<AgentRecord> {
    const cached = this.agents.get(id);
    if (cached) return cached;
    const inFlight = this.pending.get(id);
    if (inFlight) return inFlight;
    const promise = this.connect(id).finally(() => {
      this.pending.delete(id);
    });
    this.pending.set(id, promise);
    return promise;
  }

  private async connect(id: string): Promise<AgentRecord> {
    let sandbox: SandboxHandle;
    try {
      sandbox = await this.sandboxConnector(id, {
        ...this.connectionOptions(),
        timeoutMs: this.config.sandboxTimeoutMs,
      });
    } catch (error) {
      if (isSandboxNotFoundError(error)) {
        throw new AgentNotFoundError(id);
      }
      throw error;
    }
    const pi = new PiServer(sandbox, this.config, {
      fetchImpl: this.deps.fetchImpl,
      sleep: this.deps.sleep,
      now: this.deps.now,
    });
    const record: AgentRecord = { id, sessionId: id, sandbox, pi };
    this.agents.set(id, record);
    return record;
  }

  async chat(id: string, message: string): Promise<Response> {
    const agent = await this.resolve(id);
    try {
      return await agent.pi.chat(agent.sessionId, message);
    } catch (error) {
      if (this.agents.get(id) === agent) {
        this.agents.delete(id);
      }
      const fresh = await this.resolve(id);
      return fresh.pi.chat(fresh.sessionId, message);
    }
  }

  async delete(id: string): Promise<void> {
    const agent = await this.resolve(id);
    try {
      await agent.sandbox.kill();
    } finally {
      this.agents.delete(id);
    }
  }

  async writeFile(id: string, filePath: string, content: string): Promise<void> {
    const agent = await this.require(id);
    const abs = posix.join(WORKSPACE_ROOT, normalizeWorkspacePath(filePath));
    const mkdir = await agent.sandbox.run(`mkdir -p ${shellQuote(posix.dirname(abs))}`);
    if (mkdir.exitCode !== 0) {
      throw new Error(`Failed to prepare workspace directory: ${mkdir.stderr || mkdir.stdout}`);
    }
    await agent.sandbox.writeFile(abs, content);
  }

  async readFile(id: string, filePath: string): Promise<string> {
    const agent = await this.require(id);
    const abs = posix.join(WORKSPACE_ROOT, normalizeWorkspacePath(filePath));
    return agent.sandbox.readFile(abs);
  }

  async listFiles(id: string, prefix = ""): Promise<string[]> {
    const agent = await this.require(id);
    const strippedPrefix = prefix.replace(/\/+$/, "");
    const cleanPrefix = strippedPrefix === "" ? "" : normalizeWorkspacePath(strippedPrefix);
    const target = cleanPrefix === "" ? "." : cleanPrefix;
    const result = await agent.sandbox.run(
      `if [ -d ${shellQuote(WORKSPACE_ROOT)} ]; then cd ${shellQuote(WORKSPACE_ROOT)} && if [ -e ${shellQuote(target)} ]; then find ${shellQuote(target)} -type f -print; fi; fi`,
    );
    if (result.exitCode !== 0) {
      throw new Error(`Failed to list workspace files: ${result.stderr || result.stdout}`);
    }
    return result.stdout
      .split("\n")
      .map((line) => line.trim().replace(/^\.\//, ""))
      .filter((line) => line !== "" && !line.split("/").some((part) => part === "" || part === "." || part === ".."))
      .sort();
  }

  async deleteFile(id: string, filePath: string): Promise<void> {
    const agent = await this.require(id);
    const abs = posix.join(WORKSPACE_ROOT, normalizeWorkspacePath(filePath));
    const result = await agent.sandbox.run(`rm -f ${shellQuote(abs)}`);
    if (result.exitCode !== 0) {
      throw new Error(`Failed to delete workspace file: ${result.stderr || result.stdout}`);
    }
  }

  private async require(id: string): Promise<AgentRecord> {
    return this.resolve(id);
  }
}
