import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { AgentManager, type SandboxHandleLike } from "../src/provider/agent-manager.js";
import { createApp } from "../src/provider/app.js";
import type { AppConfig } from "../src/provider/config.js";
import type {
  CreateSessionInput,
  SessionRecord,
  SessionStatus,
  SessionStore,
} from "../src/provider/session-store.js";
import type { CommandResult, RunOptions } from "../src/provider/sandbox.js";

function makeConfig(dataRoot: string): AppConfig {
  return {
    port: 3000,
    e2bApiKey: "test-key",
    e2bApiUrl: "https://api.example.com",
    e2bDomain: "example.com",
    template: "base",
    sandboxTimeoutMs: 60000,
    piPort: 8000,
    piModel: "deepseek/deepseek-flash",
    deepseekApiKey: "test-deepseek",
    giteaBaseUrl: "https://gitea.example.com",
    giteaToken: "test-gitea-token",
    nodeVersion: "22.23.1",
    nodeMirror: "https://npmmirror.com/mirrors/node",
    piRemoteVersion: "0.5.0",
    piCodingAgentVersion: "1.10.0",
    healthTimeoutMs: 5000,
    dataRoot,
  };
}

async function createDataRoot(t: TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qtcloud-pi-recovery-"));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

class FakeExecution implements SandboxHandleLike {
  killed = false;
  commands: Array<{ command: string; options?: RunOptions }> = [];
  backgroundCommands: Array<{ command: string; envs?: Record<string, string> }> = [];
  files = new Map<string, string>();

  constructor(readonly id: string) {}

  async run(command: string, options?: RunOptions): Promise<CommandResult> {
    this.commands.push({ command, options });
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  async runBackground(command: string, options?: RunOptions): Promise<void> {
    this.backgroundCommands.push({ command, envs: options?.envs });
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }

  async readFile(filePath: string): Promise<string> {
    return this.files.get(filePath) ?? "";
  }

  async listFiles(prefix = ""): Promise<string[]> {
    const stripped = prefix.replace(/\/+$/, "");
    return [...this.files.keys()]
      .filter((key) => stripped === "" || key.startsWith(`${stripped}/`))
      .sort();
  }

  async deleteFile(filePath: string): Promise<void> {
    this.files.delete(filePath);
  }

  getHost(_port: number): string {
    return "127.0.0.1";
  }

  async kill(): Promise<void> {
    this.killed = true;
  }
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function createFakeFetch(calls: FetchCall[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/v1/sessions")) {
      return new Response(JSON.stringify({ sessionId: "agent-r" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/chat")) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: token\ndata: {"text":"ok"}\n\n'));
          controller.enqueue(encoder.encode('event: done\ndata: {"sessionId":"agent-r"}\n\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

class FakeSessionStore implements SessionStore {
  readonly records = new Map<string, SessionRecord>();
  readonly createCalls: CreateSessionInput[] = [];
  readonly events: Array<{ id: string; type: string; actor: string | null; detail?: unknown }> =
    [];
  failCreate = false;

  async migrate(): Promise<void> {}

  async create(input: CreateSessionInput): Promise<SessionRecord> {
    this.createCalls.push(input);
    if (this.failCreate) {
      throw new Error("ledger unavailable");
    }
    const now = new Date();
    const record: SessionRecord = {
      id: input.id,
      status: "active",
      model: input.model ?? null,
      template: input.template ?? null,
      nasDir: input.nasDir,
      caller: input.caller ?? null,
      externalRef: input.externalRef ?? null,
      fcInstanceId: input.fcInstanceId ?? null,
      leaseOwner: null,
      leaseExpiresAt: null,
      createdAt: now,
      lastActiveAt: now,
      expiresAt: null,
      deletedAt: null,
    };
    this.records.set(input.id, record);
    return record;
  }

  async get(id: string): Promise<SessionRecord | null> {
    return this.records.get(id) ?? null;
  }

  async touch(id: string, now: Date = new Date()): Promise<void> {
    const record = this.records.get(id);
    if (record) record.lastActiveAt = now;
  }

  async setLease(id: string, owner: string, expiresAt: Date): Promise<boolean> {
    const record = this.records.get(id);
    if (!record) return false;
    record.leaseOwner = owner;
    record.leaseExpiresAt = expiresAt;
    return true;
  }

  async clearLease(id: string, owner: string): Promise<void> {
    const record = this.records.get(id);
    if (record && record.leaseOwner === owner) {
      record.leaseOwner = null;
      record.leaseExpiresAt = null;
    }
  }

  async markStatus(id: string, status: SessionStatus, now: Date = new Date()): Promise<void> {
    const record = this.records.get(id);
    if (!record) return;
    record.status = status;
    if (status === "deleted") record.deletedAt = now;
  }

  async addEvent(id: string, type: string, actor: string | null, detail?: unknown): Promise<void> {
    this.events.push({ id, type, actor, detail });
  }

  async listActive(limit = 100): Promise<SessionRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.status === "active")
      .slice(0, limit);
  }

  async listExpiredActive(_now: Date = new Date(), _limit = 100): Promise<SessionRecord[]> {
    return [];
  }

  async listDeleted(limit = 500): Promise<SessionRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.status === "deleted")
      .slice(0, limit);
  }

  async listAll(limit = 500): Promise<SessionRecord[]> {
    return [...this.records.values()].slice(0, limit);
  }

  async close(): Promise<void> {}
}

test("create writes ledger record and creates session directories", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const exec = new FakeExecution("agent-r");
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    createId: () => "agent-r",
    executionFactory: () => exec,
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });
  const app = createApp(manager);

  const response = await app.request("/agents", { method: "POST" });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { id: "agent-r" });

  const expectedNasDir = path.join(dataRoot, "sessions", "agent-r");
  assert.equal(store.createCalls.length, 1);
  assert.equal(store.createCalls[0]?.id, "agent-r");
  assert.equal(store.createCalls[0]?.nasDir, expectedNasDir);
  const record = await store.get("agent-r");
  assert.equal(record?.status, "active");
  assert.equal((await fs.stat(path.join(expectedNasDir, "workspace"))).isDirectory(), true);
  assert.equal((await fs.stat(path.join(expectedNasDir, "agent"))).isDirectory(), true);
});

test("cold recovery on a fresh manager boots the same session and logs resumed", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const firstExec = new FakeExecution("agent-r");
  const firstManager = new AgentManager(makeConfig(dataRoot), {
    store,
    createId: () => "agent-r",
    executionFactory: () => firstExec,
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });
  const created = await createApp(firstManager).request("/agents", { method: "POST" });
  assert.equal(created.status, 201);

  const secondExec = new FakeExecution("agent-r");
  const calls: FetchCall[] = [];
  const secondManager = new AgentManager(makeConfig(dataRoot), {
    store,
    executionFactory: () => secondExec,
    fetchImpl: createFakeFetch(calls),
    sleep: async () => undefined,
  });
  const app = createApp(secondManager);
  assert.equal(secondManager.has("agent-r"), false);

  const response = await app.request("/agents/agent-r/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.match(await response.text(), /event: done/);

  assert.equal(secondExec.backgroundCommands.length, 1);
  assert.match(secondExec.backgroundCommands[0]?.command ?? "", /pi-remote start/);
  const agentDir = path.join(dataRoot, "sessions", "agent-r", "agent");
  const configCommand = secondExec.commands.find((entry) =>
    entry.command.includes(path.join(agentDir, "pi-server.json")),
  );
  assert.ok(configCommand);
  assert.match(
    configCommand.command,
    /--mode.*rpc.*--session-id.*agent-r.*--model.*deepseek\/deepseek-flash/,
  );
  const sessionCall = calls.find((call) => call.url.endsWith("/v1/sessions"));
  assert.ok(sessionCall);
  assert.equal(sessionCall.init?.body, JSON.stringify({ sessionId: "agent-r" }));
  assert.ok(store.events.some((event) => event.id === "agent-r" && event.type === "resumed"));
  assert.equal(secondManager.has("agent-r"), true);
});

test("deleted ledger record maps to 404 without booting an execution", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const nasDir = path.join(dataRoot, "sessions", "agent-r");
  await store.create({ id: "agent-r", nasDir });
  await fs.mkdir(path.join(nasDir, "workspace"), { recursive: true });
  await fs.mkdir(path.join(nasDir, "agent"), { recursive: true });
  await store.markStatus("agent-r", "deleted");

  let factoryCalls = 0;
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    executionFactory: () => {
      factoryCalls += 1;
      return new FakeExecution("agent-r");
    },
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });
  const app = createApp(manager);

  const response = await app.request("/agents/agent-r/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(response.status, 404);
  assert.equal(factoryCalls, 0);
});

test("missing NAS directory maps to 404 without starting an execution", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  await store.create({
    id: "agent-x",
    nasDir: path.join(dataRoot, "sessions", "agent-x-missing"),
  });

  let factoryCalls = 0;
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    executionFactory: () => {
      factoryCalls += 1;
      return new FakeExecution("agent-x");
    },
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });
  const app = createApp(manager);

  const response = await app.request("/agents/agent-x/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(response.status, 404);
  assert.equal(factoryCalls, 0);
});

test("create rolls back the local process when ledger create fails", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  store.failCreate = true;
  const exec = new FakeExecution("agent-r");
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    createId: () => "agent-r",
    executionFactory: () => exec,
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });
  const app = createApp(manager);

  const response = await app.request("/agents", { method: "POST" });
  assert.equal(response.status, 500);
  assert.equal(exec.killed, true);
  assert.equal(manager.has("agent-r"), false);
});

test("delete marks the ledger record deleted and kills the execution", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const exec = new FakeExecution("agent-r");
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    createId: () => "agent-r",
    executionFactory: () => exec,
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });
  const app = createApp(manager);
  assert.equal((await app.request("/agents", { method: "POST" })).status, 201);

  const response = await app.request("/agents/agent-r", { method: "DELETE" });
  assert.equal(response.status, 204);
  assert.equal(exec.killed, true);
  const record = await store.get("agent-r");
  assert.equal(record?.status, "deleted");
});
