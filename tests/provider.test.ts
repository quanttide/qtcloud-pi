import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { AgentManager, type SandboxHandleLike } from "../src/provider/agent-manager.js";
import { createApp } from "../src/provider/app.js";
import { loadConfig, type AppConfig } from "../src/provider/config.js";
import { LocalExecution } from "../src/provider/local-exec.js";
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qtcloud-pi-test-"));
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

class FileExecution extends LocalExecution {
  killed = false;
  runCommands: string[] = [];

  constructor(id: string, workspaceRoot: string) {
    super({ id, workspaceRoot });
  }

  override async run(command: string, _options?: RunOptions): Promise<CommandResult> {
    this.runCommands.push(command);
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  override async runBackground(_command: string, _options?: RunOptions): Promise<void> {
    return undefined;
  }

  override async kill(): Promise<void> {
    this.killed = true;
    await super.kill();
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
      return new Response(JSON.stringify({ sessionId: "agent-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/chat")) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: token\ndata: {"text":"已"}\n\n'));
          controller.enqueue(encoder.encode('event: token\ndata: {"text":"记住"}\n\n'));
          controller.enqueue(encoder.encode('event: done\ndata: {"sessionId":"agent-1"}\n\n'));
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

test("create bootstraps local agent dirs, starts global pi-remote on 127.0.0.1 and creates session", async (t) => {
  const dataRoot = await createDataRoot(t);
  const config = makeConfig(dataRoot);
  const exec = new FakeExecution("agent-1");
  const calls: FetchCall[] = [];
  let received: { id: string; workspaceRoot: string } | undefined;
  const manager = new AgentManager(config, {
    createId: () => "agent-1",
    executionFactory: (options) => {
      received = options;
      return exec;
    },
    fetchImpl: createFakeFetch(calls),
    sleep: async () => undefined,
  });

  const result = await manager.create();

  const workspaceRoot = path.join(dataRoot, "sessions", "agent-1", "workspace");
  const agentDir = path.join(dataRoot, "sessions", "agent-1", "agent");
  assert.deepEqual(result, { id: "agent-1" });
  assert.deepEqual(received, { id: "agent-1", workspaceRoot });
  assert.equal(exec.killed, false);
  assert.equal((await fs.stat(workspaceRoot)).isDirectory(), true);
  assert.equal((await fs.stat(agentDir)).isDirectory(), true);

  assert.equal(exec.backgroundCommands.length, 1);
  const background = exec.backgroundCommands[0];
  assert.match(background.command, /^pi-remote start --port 8000 --host 127\.0\.0\.1 /);
  assert.ok(background.command.includes(path.join(agentDir, "pi-server.json")));
  assert.ok(background.command.includes(path.join(agentDir, "pi-remote.log")));
  assert.equal(background.envs?.PI_CODING_AGENT_DIR, agentDir);
  assert.equal(background.envs?.PI_CODING_AGENT_SESSION_DIR, path.join(agentDir, "sessions"));
  assert.equal(background.envs?.DEEPSEEK_API_KEY, "test-deepseek");
  assert.equal(background.envs?.GITEA_BASE_URL, "https://gitea.example.com");
  assert.equal(background.envs?.GITEA_TOKEN, "test-gitea-token");
  if (process.env.HOME) {
    assert.equal(background.envs?.HOME, process.env.HOME);
  }
  assert.equal(background.envs?.PI_SERVER_PI_COMMAND, undefined);

  const configCommand = exec.commands.find((entry) =>
    entry.command.includes(path.join(agentDir, "pi-server.json")),
  );
  assert.ok(configCommand);
  assert.equal(
    configCommand.command.includes("--no-session"),
    false,
  );
  assert.match(
    configCommand.command,
    /--mode.*rpc.*--session-id.*agent-1.*--model.*deepseek\/deepseek-flash/,
  );
  assert.equal(
    exec.commands.some((entry) => entry.command.includes("qtcloud-pi-setup")),
    false,
  );
  assert.equal(
    exec.commands.some((entry) => entry.command.includes("qtcloud-workspace")),
    false,
  );

  const sessionCall = calls.find((call) => call.url.endsWith("/v1/sessions"));
  assert.ok(sessionCall);
  assert.equal(sessionCall.url, "http://127.0.0.1:8000/v1/sessions");
  assert.equal(sessionCall.init?.body, JSON.stringify({ sessionId: "agent-1" }));
});

test("create kills execution when runtime check fails", async (t) => {
  const dataRoot = await createDataRoot(t);
  const exec = new FakeExecution("agent-1");
  exec.run = async (command: string, options?: RunOptions) => {
    exec.commands.push({ command, options });
    if (command.includes("command -v")) {
      return { stdout: "", stderr: "pi-remote not found", exitCode: 1 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  const manager = new AgentManager(makeConfig(dataRoot), {
    createId: () => "agent-1",
    executionFactory: () => exec,
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });

  await assert.rejects(() => manager.create(), /Pi runtime is not installed/);
  assert.equal(exec.killed, true);
  assert.equal(manager.has("agent-1"), false);
});

test("routes expose create, stream messages and delete", async (t) => {
  const dataRoot = await createDataRoot(t);
  const exec = new FakeExecution("agent-1");
  const calls: FetchCall[] = [];
  const manager = new AgentManager(makeConfig(dataRoot), {
    createId: () => "agent-1",
    executionFactory: () => exec,
    fetchImpl: createFakeFetch(calls),
    sleep: async () => undefined,
  });
  const app = createApp(manager);

  const healthResponse = await app.request("/health");
  assert.equal(healthResponse.status, 200);
  assert.deepEqual(await healthResponse.json(), { status: "ok" });

  const createResponse = await app.request("/agents", { method: "POST" });
  assert.equal(createResponse.status, 201);
  assert.deepEqual(await createResponse.json(), { id: "agent-1" });

  const messageResponse = await app.request("/agents/agent-1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "请记住 42" }),
  });
  assert.equal(messageResponse.status, 200);
  assert.equal(messageResponse.headers.get("content-type"), "text/event-stream");
  const sse = await messageResponse.text();
  assert.match(sse, /event: token/);
  assert.match(sse, /event: done/);
  const chatCall = calls.find((call) => call.url.endsWith("/v1/chat"));
  assert.ok(chatCall);
  assert.equal(chatCall.url, "http://127.0.0.1:8000/v1/chat");
  assert.deepEqual(JSON.parse(String(chatCall.init?.body)), {
    sessionId: "agent-1",
    message: "请记住 42",
  });

  const missingMessageResponse = await app.request("/agents/agent-1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(missingMessageResponse.status, 400);

  const unknownAgentResponse = await app.request("/agents/missing/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(unknownAgentResponse.status, 404);

  const deleteResponse = await app.request("/agents/agent-1", { method: "DELETE" });
  assert.equal(deleteResponse.status, 204);
  assert.equal(exec.killed, true);

  const afterDeleteMessage = await app.request("/agents/agent-1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(afterDeleteMessage.status, 404);

  const afterDeleteFiles = await app.request("/agents/agent-1/files?path=docs/notes.md");
  assert.equal(afterDeleteFiles.status, 404);
});

test("allocates distinct Pi ports across agents in one process", async (t) => {
  const dataRoot = await createDataRoot(t);
  const execs: FakeExecution[] = [];
  const calls: FetchCall[] = [];
  let index = 0;
  const manager = new AgentManager(makeConfig(dataRoot), {
    createId: () => `agent-${index + 1}`,
    executionFactory: (options) => {
      index += 1;
      const exec = new FakeExecution(options.id);
      execs.push(exec);
      return exec;
    },
    fetchImpl: createFakeFetch(calls),
    sleep: async () => undefined,
  });

  const first = await manager.create();
  const second = await manager.create();

  assert.deepEqual(first, { id: "agent-1" });
  assert.deepEqual(second, { id: "agent-2" });
  assert.match(execs[0].backgroundCommands[0].command, /--port 8000 --host 127\.0\.0\.1/);
  assert.match(execs[1].backgroundCommands[0].command, /--port 8001 --host 127\.0\.0\.1/);
  const sessionCalls = calls.filter((call) => call.url.endsWith("/v1/sessions"));
  assert.deepEqual(
    sessionCalls.map((call) => call.url),
    ["http://127.0.0.1:8000/v1/sessions", "http://127.0.0.1:8001/v1/sessions"],
  );
});

test("routes read, write, list and delete workspace files on real LocalExecution", async (t) => {
  const dataRoot = await createDataRoot(t);
  const execs: FileExecution[] = [];
  const manager = new AgentManager(makeConfig(dataRoot), {
    createId: () => "agent-1",
    executionFactory: (options) => {
      const exec = new FileExecution(options.id, options.workspaceRoot);
      execs.push(exec);
      return exec;
    },
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });
  const app = createApp(manager);
  const created = await app.request("/agents", { method: "POST" });
  assert.equal(created.status, 201);

  const putFile = await app.request("/agents/agent-1/files", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "docs/notes.md", content: "hello" }),
  });
  assert.equal(putFile.status, 204);
  const absolute = path.join(dataRoot, "sessions", "agent-1", "workspace", "docs", "notes.md");
  assert.equal(await fs.readFile(absolute, "utf8"), "hello");

  const putOther = await app.request("/agents/agent-1/files", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "z.txt", content: "z" }),
  });
  assert.equal(putOther.status, 204);

  const getFile = await app.request("/agents/agent-1/files?path=docs/notes.md");
  assert.equal(getFile.status, 200);
  assert.deepEqual(await getFile.json(), { path: "docs/notes.md", content: "hello" });

  const listFiles = await app.request("/agents/agent-1/files/list");
  assert.equal(listFiles.status, 200);
  assert.deepEqual(await listFiles.json(), { files: ["docs/notes.md", "z.txt"] });

  const listPrefixed = await app.request("/agents/agent-1/files/list?prefix=docs/");
  assert.equal(listPrefixed.status, 200);
  assert.deepEqual(await listPrefixed.json(), { files: ["docs/notes.md"] });

  const traversal = await app.request("/agents/agent-1/files", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "../escape.txt", content: "no" }),
  });
  assert.equal(traversal.status, 400);

  const missingPath = await app.request("/agents/agent-1/files");
  assert.equal(missingPath.status, 400);

  const removeFile = await app.request("/agents/agent-1/files?path=docs/notes.md", {
    method: "DELETE",
  });
  assert.equal(removeFile.status, 204);
  assert.equal(await fs.stat(absolute).catch(() => null), null);

  const removeAgain = await app.request("/agents/agent-1/files?path=docs/notes.md", {
    method: "DELETE",
  });
  assert.equal(removeAgain.status, 204);

  const unknownAgent = await app.request("/agents/missing/files?path=docs/notes.md");
  assert.equal(unknownAgent.status, 404);
});

test("missing local agent maps to 404 without remote reconnect", async (t) => {
  const dataRoot = await createDataRoot(t);
  const manager = new AgentManager(makeConfig(dataRoot));
  const app = createApp(manager);

  const messageResponse = await app.request("/agents/missing/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(messageResponse.status, 404);

  const fileResponse = await app.request("/agents/missing/files?path=docs/notes.md");
  assert.equal(fileResponse.status, 404);

  const deleteResponse = await app.request("/agents/missing", { method: "DELETE" });
  assert.equal(deleteResponse.status, 404);
});

test("chat upstream failure drops the local agent so callers get 404", async (t) => {
  const dataRoot = await createDataRoot(t);
  const exec = new FakeExecution("agent-1");
  const failingFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/v1/sessions")) {
      return new Response(JSON.stringify({ sessionId: "agent-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error("connection refused");
  }) as typeof fetch;
  const manager = new AgentManager(makeConfig(dataRoot), {
    createId: () => "agent-1",
    executionFactory: () => exec,
    fetchImpl: failingFetch,
    sleep: async () => undefined,
  });
  const app = createApp(manager);
  assert.equal((await app.request("/agents", { method: "POST" })).status, 201);

  const response = await app.request("/agents/agent-1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(response.status, 404);
  assert.equal(manager.has("agent-1"), false);
  assert.equal(exec.killed, true, "chat 上游失败必须停掉本地 pi-remote 进程，避免孤儿进程");
});

test("loadConfig reads Gitea settings, allows missing E2B key and defaults dataRoot", () => {
  const cfg = loadConfig({
    GITEA_BASE_URL: "https://gitea.example.com",
    GITEA_TOKEN: "test-gitea-token",
  });
  assert.equal(cfg.giteaBaseUrl, "https://gitea.example.com");
  assert.equal(cfg.giteaToken, "test-gitea-token");
  assert.equal(cfg.e2bApiKey, undefined);
  assert.equal(cfg.dataRoot, path.join(os.tmpdir(), "qtcloud-pi"));
});

test("loadConfig prefers PI_DATA_ROOT over QTCLOUD_PI_DATA_ROOT", () => {
  const fromQtcloud = loadConfig({ QTCLOUD_PI_DATA_ROOT: "/data/qtcloud" });
  assert.equal(fromQtcloud.dataRoot, "/data/qtcloud");

  const fromPi = loadConfig({
    PI_DATA_ROOT: "/mnt/qtcloud-pi",
    QTCLOUD_PI_DATA_ROOT: "/data/qtcloud",
  });
  assert.equal(fromPi.dataRoot, "/mnt/qtcloud-pi");
});
