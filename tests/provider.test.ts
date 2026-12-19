import assert from "node:assert/strict";
import test from "node:test";
import { AgentManager } from "../src/provider/agent-manager.js";
import { createApp } from "../src/provider/app.js";
import { loadConfig, type AppConfig } from "../src/provider/config.js";
import type { SandboxFactory, SandboxHandle, CommandResult } from "../src/provider/sandbox.js";

const config: AppConfig = {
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
};

class FakeSandbox implements SandboxHandle {
  readonly id = "sandbox-1";
  killed = false;
  commands: string[] = [];
  backgroundCommands: Array<{ command: string; envs?: Record<string, string> }> = [];
  files = new Map<string, string>();

  async run(command: string): Promise<CommandResult> {
    this.commands.push(command);
    if (command.includes("curl")) {
      return { stdout: '{"status":"ok"}', stderr: "", exitCode: 0 };
    }
    if (command.includes("find ")) {
      const prefix = "/tmp/qtcloud-workspace/";
      const files = [...this.files.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .sort();
      return { stdout: files.join("\n"), stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  async runBackground(command: string, options?: { envs?: Record<string, string> }): Promise<void> {
    this.backgroundCommands.push({ command, envs: options?.envs });
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }

  async readFile(path: string): Promise<string> {
    const existing = this.files.get(path);
    if (existing !== undefined) return existing;
    if (path === "/tmp/qtcloud-pi-node-bin") return "/tmp/node/bin/node\n";
    return "";
  }

  getHost(port: number): string {
    return `${port}-${this.id}.example.com`;
  }

  async kill(): Promise<void> {
    this.killed = true;
  }
}

function sandboxNotFound(id: string): Error {
  const error = new Error(`Sandbox ${id} not found`) as Error & { statusCode?: number };
  error.name = "SandboxNotFoundError";
  error.statusCode = 404;
  return error;
}

const missingSandboxConnector = async (id: string): Promise<SandboxHandle> => {
  throw sandboxNotFound(id);
};

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function createFakeFetch(calls: FetchCall[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/v1/sessions")) {
      return new Response(JSON.stringify({ sessionId: "sandbox-1" }), {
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
          controller.enqueue(encoder.encode('event: done\ndata: {"sessionId":"sandbox-1"}\n\n'));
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

test("create bootstraps sandbox, starts pi server and creates session", async () => {
  const sandbox = new FakeSandbox();
  const calls: FetchCall[] = [];
  let receivedTemplate = "";
  const sandboxFactory: SandboxFactory = async (options) => {
    receivedTemplate = options.template;
    return sandbox;
  };
  const manager = new AgentManager(config, {
    sandboxFactory,
    sandboxConnector: missingSandboxConnector,
    fetchImpl: createFakeFetch(calls),
    sleep: async () => undefined,
  });

  const result = await manager.create();

  assert.deepEqual(result, { id: "sandbox-1" });
  assert.equal(receivedTemplate, "base");
  assert.equal(sandbox.killed, false);
  assert.equal(sandbox.backgroundCommands.length, 1);
  assert.match(sandbox.backgroundCommands[0].command, /cd '\/tmp\/qtcloud-workspace' && .*pi-remote\/dist\/cli\.js start/);
  assert.equal(
    sandbox.backgroundCommands[0].envs?.PI_SERVER_PI_COMMAND,
    "/tmp/qtcloud-pi-pi",
  );
  assert.equal(sandbox.backgroundCommands[0].envs?.DEEPSEEK_API_KEY, "test-deepseek");
  assert.equal(sandbox.backgroundCommands[0].envs?.GITEA_BASE_URL, "https://gitea.example.com");
  assert.equal(sandbox.backgroundCommands[0].envs?.GITEA_TOKEN, "test-gitea-token");
  const serverConfig = sandbox.files.get("/tmp/qtcloud-pi-pi-server.json");
  assert.ok(serverConfig);
  assert.deepEqual(JSON.parse(serverConfig), {
    piArgs: ["--mode", "rpc", "--no-session", "--model", "deepseek/deepseek-flash"],
  });
  const sessionCall = calls.find((call) => call.url.endsWith("/v1/sessions"));
  assert.ok(sessionCall);
  assert.equal(sessionCall.url, "https://8000-sandbox-1.example.com/v1/sessions");
  assert.equal(sessionCall.init?.body, JSON.stringify({ sessionId: "sandbox-1" }));
});

test("create kills sandbox when setup fails", async () => {
  const sandbox = new FakeSandbox();
  sandbox.run = async (command: string) => {
    sandbox.commands.push(command);
    if (command.includes("qtcloud-pi-setup")) {
      return { stdout: "", stderr: "setup failed", exitCode: 1 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  const manager = new AgentManager(config, {
    sandboxFactory: async () => sandbox,
    sandboxConnector: missingSandboxConnector,
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });

  await assert.rejects(() => manager.create(), /Pi runtime setup failed/);
  assert.equal(sandbox.killed, true);
  assert.equal(manager.has("sandbox-1"), false);
});

test("routes expose create, stream messages and delete", async () => {
  const sandbox = new FakeSandbox();
  const calls: FetchCall[] = [];
  const manager = new AgentManager(config, {
    sandboxFactory: async () => sandbox,
    sandboxConnector: missingSandboxConnector,
    fetchImpl: createFakeFetch(calls),
    sleep: async () => undefined,
  });
  const app = createApp(manager);

  const healthResponse = await app.request("/health");
  assert.equal(healthResponse.status, 200);
  assert.deepEqual(await healthResponse.json(), { status: "ok" });

  const createResponse = await app.request("/agents", { method: "POST" });
  assert.equal(createResponse.status, 201);
  assert.deepEqual(await createResponse.json(), { id: "sandbox-1" });

  const messageResponse = await app.request("/agents/sandbox-1/messages", {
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
  assert.equal(chatCall.url, "https://8000-sandbox-1.example.com/v1/chat");
  assert.deepEqual(JSON.parse(String(chatCall.init?.body)), {
    sessionId: "sandbox-1",
    message: "请记住 42",
  });

  const missingMessageResponse = await app.request("/agents/sandbox-1/messages", {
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

  const deleteResponse = await app.request("/agents/sandbox-1", { method: "DELETE" });
  assert.equal(deleteResponse.status, 204);
  assert.equal(sandbox.killed, true);

  const afterDeleteResponse = await app.request("/agents/sandbox-1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(afterDeleteResponse.status, 404);
});

test("routes read, write and delete workspace files", async () => {
  const sandbox = new FakeSandbox();
  const calls: FetchCall[] = [];
  const manager = new AgentManager(config, {
    sandboxFactory: async () => sandbox,
    sandboxConnector: missingSandboxConnector,
    fetchImpl: createFakeFetch(calls),
    sleep: async () => undefined,
  });
  const app = createApp(manager);
  const created = await app.request("/agents", { method: "POST" });
  assert.equal(created.status, 201);

  const putFile = await app.request("/agents/sandbox-1/files", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "docs/notes.md", content: "hello" }),
  });
  assert.equal(putFile.status, 204);
  assert.equal(sandbox.files.get("/tmp/qtcloud-workspace/docs/notes.md"), "hello");
  assert.ok(sandbox.commands.some((command) => command.includes("mkdir -p '/tmp/qtcloud-workspace/docs'")));

  const getFile = await app.request("/agents/sandbox-1/files?path=docs/notes.md");
  assert.equal(getFile.status, 200);
  assert.deepEqual(await getFile.json(), { path: "docs/notes.md", content: "hello" });

  const listFiles = await app.request("/agents/sandbox-1/files/list");
  assert.equal(listFiles.status, 200);
  assert.deepEqual(await listFiles.json(), { files: ["docs/notes.md"] });

  const listPrefixed = await app.request("/agents/sandbox-1/files/list?prefix=docs/");
  assert.equal(listPrefixed.status, 200);
  assert.deepEqual(await listPrefixed.json(), { files: ["docs/notes.md"] });

  const traversal = await app.request("/agents/sandbox-1/files", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "../escape.txt", content: "no" }),
  });
  assert.equal(traversal.status, 400);

  const missingPath = await app.request("/agents/sandbox-1/files");
  assert.equal(missingPath.status, 400);

  const removeFile = await app.request("/agents/sandbox-1/files?path=docs/notes.md", {
    method: "DELETE",
  });
  assert.equal(removeFile.status, 204);
  assert.ok(sandbox.commands.some((command) => command.includes("rm -f '/tmp/qtcloud-workspace/docs/notes.md'")));

  const unknownAgent = await app.request("/agents/missing/files?path=docs/notes.md");
  assert.equal(unknownAgent.status, 404);
});


test("reconnects to an existing sandbox when cache is empty", async () => {
  const sandbox = new FakeSandbox();
  const calls: FetchCall[] = [];
  let connectedID = "";
  const manager = new AgentManager(config, {
    sandboxConnector: async (id) => {
      connectedID = id;
      return sandbox;
    },
    fetchImpl: createFakeFetch(calls),
    sleep: async () => undefined,
  });

  const response = await manager.chat("sandbox-1", "继续聊");
  assert.equal(response.status, 200);
  assert.equal(connectedID, "sandbox-1");
  assert.equal(sandbox.backgroundCommands.length, 0);
  assert.equal(sandbox.commands.some((command) => command.includes("qtcloud-pi-setup")), false);
  const chatCall = calls.find((call) => call.url.endsWith("/v1/chat"));
  assert.ok(chatCall);
  assert.deepEqual(JSON.parse(String(chatCall.init?.body)), {
    sessionId: "sandbox-1",
    message: "继续聊",
  });
});

test("maps missing sandbox connector errors to 404", async () => {
  const manager = new AgentManager(config, {
    sandboxConnector: missingSandboxConnector,
    fetchImpl: createFakeFetch([]),
    sleep: async () => undefined,
  });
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

test("loadConfig reads Gitea integration settings", () => {
  const cfg = loadConfig({
    E2B_API_KEY: "test-key",
    GITEA_BASE_URL: "https://gitea.example.com",
    GITEA_TOKEN: "test-gitea-token",
  });
  assert.equal(cfg.giteaBaseUrl, "https://gitea.example.com");
  assert.equal(cfg.giteaToken, "test-gitea-token");
});
