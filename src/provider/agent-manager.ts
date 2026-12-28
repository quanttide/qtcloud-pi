import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import { LocalExecution } from "./local-exec.js";
import { PiServer } from "./pi-server.js";
import type { SandboxHandle } from "./sandbox.js";

export interface SandboxHandleLike extends SandboxHandle {
  listFiles(prefix?: string): Promise<string[]>;
  deleteFile(path: string): Promise<void>;
}

export type ExecutionFactory = (options: {
  id: string;
  workspaceRoot: string;
}) => SandboxHandleLike;

export interface AgentRecord {
  id: string;
  sessionId: string;
  sandbox: SandboxHandleLike;
  pi: PiServer;
}

export class AgentNotFoundError extends Error {
  constructor(id: string) {
    super(`Agent not found: ${id}`);
    this.name = "AgentNotFoundError";
  }
}

export interface AgentManagerDeps {
  executionFactory?: ExecutionFactory;
  createId?: () => string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const PORT_WINDOW = 200;

export class AgentManager {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly agentPorts = new Map<string, number>();
  private readonly usedPorts = new Set<number>();
  private readonly executionFactory: ExecutionFactory;
  private readonly createId: () => string;
  private nextPort: number;

  constructor(
    private readonly config: AppConfig,
    private readonly deps: AgentManagerDeps = {},
  ) {
    this.executionFactory =
      deps.executionFactory ?? ((options) => new LocalExecution(options));
    this.createId = deps.createId ?? (() => `pis-${randomUUID()}`);
    this.nextPort = config.piPort;
  }

  private allocatePort(): number {
    for (let i = 0; i < PORT_WINDOW; i++) {
      const offset = (this.nextPort - this.config.piPort + i) % PORT_WINDOW;
      const candidate = this.config.piPort + offset;
      if (this.usedPorts.has(candidate)) continue;
      this.usedPorts.add(candidate);
      this.nextPort = this.config.piPort + ((offset + 1) % PORT_WINDOW);
      return candidate;
    }
    throw new Error("No available Pi server ports");
  }

  async create(): Promise<{ id: string }> {
    const id = this.createId();
    const workspaceRoot = join(this.config.dataRoot, "sessions", id, "workspace");
    const agentDir = join(this.config.dataRoot, "sessions", id, "agent");
    const port = this.allocatePort();
    let exec: SandboxHandleLike | undefined;
    try {
      await mkdir(workspaceRoot, { recursive: true });
      await mkdir(agentDir, { recursive: true });
      exec = this.executionFactory({ id, workspaceRoot });
      const pi = new PiServer(exec, this.config, {
        agentDir,
        sessionId: id,
        port,
        fetchImpl: this.deps.fetchImpl,
        sleep: this.deps.sleep,
        now: this.deps.now,
      });
      await pi.setup();
      await pi.start();
      await pi.waitForHealth();
      await pi.createSession(id);
      this.agents.set(id, { id, sessionId: id, sandbox: exec, pi });
      this.agentPorts.set(id, port);
      return { id };
    } catch (error) {
      if (exec) {
        await exec.kill().catch(() => undefined);
      }
      this.usedPorts.delete(port);
      throw error;
    }
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }

  get(id: string): AgentRecord | undefined {
    return this.agents.get(id);
  }

  private require(id: string): AgentRecord {
    const agent = this.agents.get(id);
    if (!agent) {
      throw new AgentNotFoundError(id);
    }
    return agent;
  }

  async chat(id: string, message: string): Promise<Response> {
    const agent = this.require(id);
    try {
      return await agent.pi.chat(agent.sessionId, message);
    } catch (error) {
      // 上游 pi-remote 不可用意味着该本地会话进程已不可信：停掉它并释放端口，
      // 避免遗留孤儿 pi-remote 进程；之后该 id 统一 404，由调用方新开 piSession。
      await agent.sandbox.kill().catch(() => undefined);
      this.agents.delete(id);
      this.releasePort(id);
      throw error instanceof AgentNotFoundError ? error : new AgentNotFoundError(id);
    }
  }

  async delete(id: string): Promise<void> {
    const agent = this.require(id);
    try {
      await agent.sandbox.kill();
    } finally {
      this.agents.delete(id);
      this.releasePort(id);
    }
  }

  private releasePort(id: string): void {
    const port = this.agentPorts.get(id);
    if (port !== undefined) {
      this.usedPorts.delete(port);
      this.agentPorts.delete(id);
    }
  }

  async writeFile(id: string, filePath: string, content: string): Promise<void> {
    const agent = this.require(id);
    await agent.sandbox.writeFile(filePath, content);
  }

  async readFile(id: string, filePath: string): Promise<string> {
    const agent = this.require(id);
    return agent.sandbox.readFile(filePath);
  }

  async listFiles(id: string, prefix = ""): Promise<string[]> {
    const agent = this.require(id);
    return agent.sandbox.listFiles(prefix);
  }

  async deleteFile(id: string, filePath: string): Promise<void> {
    const agent = this.require(id);
    await agent.sandbox.deleteFile(filePath);
  }
}
