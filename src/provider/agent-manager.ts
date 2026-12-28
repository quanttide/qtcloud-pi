import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import { LocalExecution } from "./local-exec.js";
import { PiServer } from "./pi-server.js";
import type { SandboxHandle } from "./sandbox.js";
import type { SessionRecord, SessionStore } from "./session-store.js";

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

export interface SessionSummary {
  id: string;
  status: string;
  hot: boolean;
  model: string | null;
  caller: string | null;
  fcInstanceId: string | null;
  leaseOwner: string | null;
  createdAt: string | null;
  lastActiveAt: string | null;
  expiresAt: string | null;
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
  store?: SessionStore;
  instanceId?: string;
}

const PORT_WINDOW = 200;

export class AgentManager {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly recovering = new Map<string, Promise<AgentRecord>>();
  private readonly agentPorts = new Map<string, number>();
  private readonly usedPorts = new Set<number>();
  private readonly executionFactory: ExecutionFactory;
  private readonly createId: () => string;
  private readonly store?: SessionStore;
  private readonly instanceId: string;
  private nextPort: number;

  constructor(
    private readonly config: AppConfig,
    private readonly deps: AgentManagerDeps = {},
  ) {
    this.executionFactory =
      deps.executionFactory ?? ((options) => new LocalExecution(options));
    this.createId = deps.createId ?? (() => `pis-${randomUUID()}`);
    this.store = deps.store;
    this.instanceId = deps.instanceId ?? hostname();
    this.nextPort = config.piPort;
  }

  private dirsFor(id: string): { sessionRoot: string; workspaceRoot: string; agentDir: string } {
    const sessionRoot = join(this.config.dataRoot, "sessions", id);
    return {
      sessionRoot,
      workspaceRoot: join(sessionRoot, "workspace"),
      agentDir: join(sessionRoot, "agent"),
    };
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

  private async bootAgent(id: string): Promise<AgentRecord> {
    const { workspaceRoot, agentDir } = this.dirsFor(id);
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
      const record: AgentRecord = { id, sessionId: id, sandbox: exec, pi };
      this.agents.set(id, record);
      this.agentPorts.set(id, port);
      return record;
    } catch (error) {
      if (exec) {
        await exec.kill().catch(() => undefined);
      }
      this.usedPorts.delete(port);
      throw error;
    }
  }

  async create(): Promise<{ id: string }> {
    const id = this.createId();
    const record = await this.bootAgent(id);
    if (this.store) {
      try {
        await this.store.create({
          id,
          nasDir: this.dirsFor(id).sessionRoot,
          model: this.config.piModel,
          template: this.config.template,
          fcInstanceId: this.instanceId,
        });
      } catch (error) {
        await record.sandbox.kill().catch(() => undefined);
        this.agents.delete(id);
        this.releasePort(id);
        throw error;
      }
      await this.store
        .addEvent(id, "created", this.instanceId)
        .catch((err) => console.error("session store addEvent failed:", err));
    }
    return { id };
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }

  get(id: string): AgentRecord | undefined {
    return this.agents.get(id);
  }

  private toSummary(rec: SessionRecord): SessionSummary {
    return {
      id: rec.id,
      status: rec.status,
      hot: this.agents.has(rec.id),
      model: rec.model,
      caller: rec.caller,
      fcInstanceId: rec.fcInstanceId,
      leaseOwner: rec.leaseOwner,
      createdAt: rec.createdAt ? rec.createdAt.toISOString() : null,
      lastActiveAt: rec.lastActiveAt ? rec.lastActiveAt.toISOString() : null,
      expiresAt: rec.expiresAt ? rec.expiresAt.toISOString() : null,
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    if (!this.store) return [];
    const records = await this.store.listActive();
    return records.map((rec) => this.toSummary(rec));
  }

  async getSessionSummary(id: string): Promise<SessionSummary | null> {
    if (this.store) {
      const rec = await this.store.get(id);
      return rec ? this.toSummary(rec) : null;
    }
    if (!this.agents.has(id)) return null;
    return {
      id,
      status: "active",
      hot: true,
      model: null,
      caller: null,
      fcInstanceId: null,
      leaseOwner: null,
      createdAt: null,
      lastActiveAt: null,
      expiresAt: null,
    };
  }

  private async requireAgent(id: string): Promise<AgentRecord> {
    const cached = this.agents.get(id);
    if (cached) return cached;
    const existing = this.recovering.get(id);
    if (existing) return existing;
    const pending = this.recover(id).finally(() => this.recovering.delete(id));
    this.recovering.set(id, pending);
    return pending;
  }

  private async recover(id: string): Promise<AgentRecord> {
    if (!this.store) {
      throw new AgentNotFoundError(id);
    }
    const rec: SessionRecord | null = await this.store.get(id);
    if (!rec || rec.status !== "active") {
      throw new AgentNotFoundError(id);
    }
    const workspaceStat = await stat(join(rec.nasDir, "workspace")).catch(() => null);
    const agentStat = await stat(join(rec.nasDir, "agent")).catch(() => null);
    if (!workspaceStat?.isDirectory() || !agentStat?.isDirectory()) {
      throw new AgentNotFoundError(id);
    }
    const booted = await this.bootAgent(id);
    await this.store
      .addEvent(id, "resumed", this.instanceId)
      .catch((err) => console.error("session store addEvent failed:", err));
    await this.store
      .touch(id)
      .catch((err) => console.error("session store touch failed:", err));
    return booted;
  }

  async chat(id: string, message: string): Promise<Response> {
    const agent = await this.requireAgent(id);
    try {
      const response = await agent.pi.chat(agent.sessionId, message);
      void this.store?.touch(id).catch(() => undefined);
      return response;
    } catch (error) {
      // 上游 pi-remote 不可用意味着该本地会话进程已不可信：停掉它并释放端口，
      // 避免遗留孤儿 pi-remote 进程；之后该 id 统一 404，由调用方新开 piSession。
      // 进程级失败只丢热进程，不把台账 markStatus deleted，下次请求可再次冷恢复。
      await agent.sandbox.kill().catch(() => undefined);
      this.agents.delete(id);
      this.releasePort(id);
      throw error instanceof AgentNotFoundError ? error : new AgentNotFoundError(id);
    }
  }

  async delete(id: string): Promise<void> {
    const agent = await this.requireAgent(id);
    try {
      await agent.sandbox.kill();
    } finally {
      this.agents.delete(id);
      this.releasePort(id);
    }
    if (this.store) {
      await this.store.markStatus(id, "deleted");
      await this.store
        .addEvent(id, "deleted", this.instanceId)
        .catch((err) => console.error("session store addEvent failed:", err));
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
    const agent = await this.requireAgent(id);
    await agent.sandbox.writeFile(filePath, content);
  }

  async readFile(id: string, filePath: string): Promise<string> {
    const agent = await this.requireAgent(id);
    return agent.sandbox.readFile(filePath);
  }

  async listFiles(id: string, prefix = ""): Promise<string[]> {
    const agent = await this.requireAgent(id);
    return agent.sandbox.listFiles(prefix);
  }

  async deleteFile(id: string, filePath: string): Promise<void> {
    const agent = await this.requireAgent(id);
    await agent.sandbox.deleteFile(filePath);
  }
}
