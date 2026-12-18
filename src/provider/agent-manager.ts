import { posix } from "node:path";
import type { AppConfig } from "./config.js";
import { PiServer } from "./pi-server.js";
import {
  createE2bSandbox,
  normalizeWorkspacePath,
  shellQuote,
  WORKSPACE_ROOT,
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
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class AgentManager {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly sandboxFactory: SandboxFactory;

  constructor(
    private readonly config: AppConfig,
    private readonly deps: AgentManagerDeps = {},
  ) {
    this.sandboxFactory = deps.sandboxFactory ?? createE2bSandbox;
  }

  async create(): Promise<{ id: string }> {
    const sandbox = await this.sandboxFactory({
      template: this.config.template,
      apiKey: this.config.e2bApiKey,
      apiUrl: this.config.e2bApiUrl,
      domain: this.config.e2bDomain,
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

  async chat(id: string, message: string): Promise<Response> {
    const agent = this.agents.get(id);
    if (!agent) {
      throw new AgentNotFoundError(id);
    }
    return agent.pi.chat(agent.sessionId, message);
  }

  async delete(id: string): Promise<void> {
    const agent = this.agents.get(id);
    if (!agent) {
      throw new AgentNotFoundError(id);
    }
    await agent.sandbox.kill();
    this.agents.delete(id);
  }
  async writeFile(id: string, filePath: string, content: string): Promise<void> {
    const agent = this.require(id);
    const abs = posix.join(WORKSPACE_ROOT, normalizeWorkspacePath(filePath));
    const mkdir = await agent.sandbox.run(`mkdir -p ${shellQuote(posix.dirname(abs))}`);
    if (mkdir.exitCode !== 0) {
      throw new Error(`Failed to prepare workspace directory: ${mkdir.stderr || mkdir.stdout}`);
    }
    await agent.sandbox.writeFile(abs, content);
  }

  async readFile(id: string, filePath: string): Promise<string> {
    const agent = this.require(id);
    const abs = posix.join(WORKSPACE_ROOT, normalizeWorkspacePath(filePath));
    return agent.sandbox.readFile(abs);
  }

  async listFiles(id: string, prefix = ""): Promise<string[]> {
    const agent = this.require(id);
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
    const agent = this.require(id);
    const abs = posix.join(WORKSPACE_ROOT, normalizeWorkspacePath(filePath));
    const result = await agent.sandbox.run(`rm -f ${shellQuote(abs)}`);
    if (result.exitCode !== 0) {
      throw new Error(`Failed to delete workspace file: ${result.stderr || result.stdout}`);
    }
  }

  private require(id: string): AgentRecord {
    const agent = this.agents.get(id);
    if (!agent) {
      throw new AgentNotFoundError(id);
    }
    return agent;
  }

}
