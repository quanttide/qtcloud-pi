import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import {
  AgentManager,
  AgentNotFoundError,
  type SandboxHandleLike,
} from "../src/provider/agent-manager.js";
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qtcloud-pi-session-api-"));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

class FakeExecution implements SandboxHandleLike {
  killed = false;
  files = new Map<string, string>();

  constructor(readonly id: string) {}

  async run(_command: string, _options?: RunOptions): Promise<CommandResult> {
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  async runBackground(_command: string, _options?: RunOptions): Promise<void> {}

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

function createFakeFetch(): typeof fetch {
  return (async (input: string | URL | Request, _init?: RequestInit) => {
    const url = String(input);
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
  readonly events: Array<{ id: string; type: string; actor: string | null }> = [];

  async migrate(): Promise<void> {}

  async create(input: CreateSessionInput): Promise<SessionRecord> {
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

  async addEvent(id: string, type: string, actor: string | null): Promise<void> {
    this.events.push({ id, type, actor });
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

test("GET /sessions lists created sessions as safe summaries", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    createId: () => "s1",
    executionFactory: () => new FakeExecution("s1"),
    fetchImpl: createFakeFetch(),
    sleep: async () => undefined,
  });
  const app = createApp(manager);

  const empty = await app.request("/sessions");
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { sessions: [] });

  assert.equal((await app.request("/agents", { method: "POST" })).status, 201);

  const response = await app.request("/sessions");
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.doesNotMatch(text, /password|apiKey|DEEPSEEK_API_KEY/);
  const body = JSON.parse(text) as { sessions: Array<Record<string, unknown>> };
  assert.equal(body.sessions.length, 1);
  const summary = body.sessions[0]!;
  assert.equal(summary.id, "s1");
  assert.equal(summary.status, "active");
  assert.equal(summary.hot, true);
  assert.equal(typeof summary.createdAt, "string");
  assert.equal(typeof summary.lastActiveAt, "string");
  assert.ok(!Number.isNaN(Date.parse(summary.createdAt as string)));
});

test("GET /sessions/:id returns summary or 404", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    createId: () => "s1",
    executionFactory: () => new FakeExecution("s1"),
    fetchImpl: createFakeFetch(),
    sleep: async () => undefined,
  });
  const app = createApp(manager);
  assert.equal((await app.request("/agents", { method: "POST" })).status, 201);

  const found = await app.request("/sessions/s1");
  assert.equal(found.status, 200);
  const summary = (await found.json()) as { id: string; status: string; hot: boolean };
  assert.equal(summary.id, "s1");
  assert.equal(summary.status, "active");
  assert.equal(summary.hot, true);

  const missing = await app.request("/sessions/nope");
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Session not found: nope" });
});

test("manager without store returns empty sessions and 404 for unknown id", async (t) => {
  const dataRoot = await createDataRoot(t);
  const manager = new AgentManager(makeConfig(dataRoot));
  const app = createApp(manager);

  const list = await app.request("/sessions");
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { sessions: [] });

  const missing = await app.request("/sessions/x");
  assert.equal(missing.status, 404);
});

test("GET /sessions?status=deleted returns 400", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const manager = new AgentManager(makeConfig(dataRoot), { store });
  const app = createApp(manager);

  const response = await app.request("/sessions?status=deleted");
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "unsupported status filter" });
});

test("concurrent cold recovery boots the session only once", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const nasDir = path.join(dataRoot, "sessions", "s2");
  await store.create({ id: "s2", nasDir });
  await fs.mkdir(path.join(nasDir, "workspace"), { recursive: true });
  await fs.mkdir(path.join(nasDir, "agent"), { recursive: true });

  const factoryCalls = new Map<string, number>();
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    executionFactory: ({ id }) => {
      factoryCalls.set(id, (factoryCalls.get(id) ?? 0) + 1);
      return new FakeExecution(id);
    },
    fetchImpl: createFakeFetch(),
    sleep: async () => undefined,
  });

  const [a, b] = await Promise.all([manager.chat("s2", "a"), manager.chat("s2", "b")]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(factoryCalls.get("s2"), 1);
  assert.equal(manager.has("s2"), true);
});

test("failed recovery rejects all callers and clears the recovering entry", async (t) => {
  const dataRoot = await createDataRoot(t);
  const store = new FakeSessionStore();
  const nasDir = path.join(dataRoot, "sessions", "s3");
  await store.create({ id: "s3", nasDir });

  let factoryCalls = 0;
  const manager = new AgentManager(makeConfig(dataRoot), {
    store,
    executionFactory: ({ id }) => {
      factoryCalls += 1;
      return new FakeExecution(id);
    },
    fetchImpl: createFakeFetch(),
    sleep: async () => undefined,
  });

  const settled = await Promise.allSettled([manager.chat("s3", "a"), manager.chat("s3", "b")]);
  for (const result of settled) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") {
      assert.ok(result.reason instanceof AgentNotFoundError);
    }
  }
  assert.equal(factoryCalls, 0);

  await fs.mkdir(path.join(nasDir, "workspace"), { recursive: true });
  await fs.mkdir(path.join(nasDir, "agent"), { recursive: true });
  const response = await manager.chat("s3", "c");
  assert.equal(response.status, 200);
  assert.equal(factoryCalls, 1);
});
