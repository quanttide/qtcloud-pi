import { dirname } from "node:path";
import type { AppConfig } from "./config.js";
import { shellQuote, WORKSPACE_ROOT, type SandboxHandle } from "./sandbox.js";

const PI_SERVER_CONFIG_PATH = "/tmp/qtcloud-pi-pi-server.json";
const PI_NODE_BIN_PATH = "/tmp/qtcloud-pi-node-bin";
const PI_SETUP_SCRIPT_PATH = "/tmp/qtcloud-pi-setup.sh";
const PI_LOG_PATH = "/tmp/qtcloud-pi-remote.log";

const SETUP_SCRIPT = `#!/bin/sh
set -e
NODE_VERSION="\${NODE_VERSION:?}"
NODE_DIR="/tmp/node-v\${NODE_VERSION}-linux-x64"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] || [ "$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 22 ]; then
  if [ ! -x "$NODE_DIR/bin/node" ]; then
    curl -fsSL --max-time 180 "\${NODE_MIRROR:?}/v\${NODE_VERSION}/node-v\${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/qtcloud-pi-node.tar.xz
    tar -xJf /tmp/qtcloud-pi-node.tar.xz -C /tmp
  fi
  NODE_BIN="$NODE_DIR/bin/node"
fi
printf '%s\\n' "$NODE_BIN" > ${PI_NODE_BIN_PATH}
mkdir -p /tmp/pi
cd /tmp/pi
if [ ! -f node_modules/@k3_2o/pi-remote/dist/cli.js ] || [ ! -f node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js ]; then
  if [ ! -f package.json ]; then npm init -y >/dev/null; fi
  PATH="$(dirname "$NODE_BIN"):$PATH" "$(dirname "$NODE_BIN")/npm" install "@k3_2o/pi-remote@\${PI_REMOTE_VERSION}" "@earendil-works/pi-coding-agent@\${PI_CODING_AGENT_VERSION}" >/dev/null 2>&1
fi
printf '#!/bin/sh\\nexec "%s" /tmp/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js "$@"\\n' "$NODE_BIN" > /tmp/qtcloud-pi-pi
chmod +x /tmp/qtcloud-pi-pi
`;

export interface PiServerDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class PiServer {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly sandbox: SandboxHandle,
    private readonly config: AppConfig,
    deps: PiServerDeps = {},
  ) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  get baseUrl(): string {
    return `https://${this.sandbox.getHost(this.config.piPort)}`;
  }

  async setup(): Promise<void> {
    await this.sandbox.writeFile(PI_SETUP_SCRIPT_PATH, SETUP_SCRIPT);
    const result = await this.sandbox.run(`sh ${PI_SETUP_SCRIPT_PATH}`, {
      envs: {
        NODE_VERSION: this.config.nodeVersion,
        NODE_MIRROR: this.config.nodeMirror,
        PI_REMOTE_VERSION: this.config.piRemoteVersion,
        PI_CODING_AGENT_VERSION: this.config.piCodingAgentVersion,
      },
      timeoutMs: 300_000,
    });
    if (result.exitCode !== 0) {
      throw new Error(`Pi runtime setup failed: ${result.stderr || result.stdout}`);
    }
    const serverConfig = JSON.stringify({
      piArgs: ["--mode", "rpc", "--no-session", "--model", this.config.piModel],
    });
    await this.sandbox.writeFile(PI_SERVER_CONFIG_PATH, serverConfig);
  }

  async start(): Promise<void> {
    const nodeBin = (await this.sandbox.readFile(PI_NODE_BIN_PATH)).trim();
    if (!nodeBin) {
      throw new Error("Pi node binary path is empty");
    }
    const envs: Record<string, string> = {
      PATH: `${dirname(nodeBin)}:/usr/local/bin:/usr/bin:/bin`,
      PI_SERVER_PI_COMMAND: "/tmp/qtcloud-pi-pi",
    };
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
      `cd ${shellQuote(WORKSPACE_ROOT)} && ` +
      `PATH="${dirname(nodeBin)}:/usr/local/bin:/usr/bin:/bin" ` +
      `"${nodeBin}" /tmp/pi/node_modules/@k3_2o/pi-remote/dist/cli.js start ` +
      `--port ${this.config.piPort} --host 0.0.0.0 --config ${PI_SERVER_CONFIG_PATH} ` +
      `> ${PI_LOG_PATH} 2>&1`;
    await this.sandbox.runBackground(command, { envs });
  }

  async waitForHealth(): Promise<void> {
    const deadline = this.now() + this.config.healthTimeoutMs;
    while (this.now() < deadline) {
      const result = await this.sandbox.run(
        `curl -fsS --max-time 2 http://127.0.0.1:${this.config.piPort}/v1/health`,
      );
      if (result.exitCode === 0) return;
      await this.sleep(500);
    }
    const log = await this.sandbox.readFile(PI_LOG_PATH).catch(() => "");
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
