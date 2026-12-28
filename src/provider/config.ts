import * as os from "node:os";
import * as path from "node:path";

export interface DbConfig {
  host: string;
  port: number;
  name: string;
  user: string;
  password?: string;
}

export interface AppConfig {
  port: number;
  e2bApiKey?: string;
  e2bApiUrl: string;
  e2bDomain: string;
  template: string;
  sandboxTimeoutMs: number;
  piPort: number;
  piModel: string;
  deepseekApiKey?: string;
  giteaBaseUrl?: string;
  giteaToken?: string;
  nodeVersion: string;
  nodeMirror: string;
  piRemoteVersion: string;
  piCodingAgentVersion: string;
  healthTimeoutMs: number;
  dataRoot: string;
  db?: DbConfig;
  databaseUrl?: string;
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: positiveInt(env.PORT, 3000, "PORT"),
    e2bApiKey: env.E2B_API_KEY,
    e2bApiUrl: env.E2B_API_URL ?? "https://api.cn-hangzhou.sandbox.aliyuncs.com",
    e2bDomain: env.E2B_DOMAIN ?? "cn-hangzhou.sandbox.aliyuncs.com",
    template: env.AGENT_TEMPLATE ?? "base",
    sandboxTimeoutMs: positiveInt(env.SANDBOX_TIMEOUT_MS, 30 * 60 * 1000, "SANDBOX_TIMEOUT_MS"),
    piPort: positiveInt(env.PI_PORT, 8000, "PI_PORT"),
    piModel: env.PI_MODEL ?? "deepseek/deepseek-flash",
    deepseekApiKey: env.DEEPSEEK_API_KEY,
    giteaBaseUrl: env.GITEA_BASE_URL,
    giteaToken: env.GITEA_TOKEN,
    nodeVersion: env.NODE_VERSION ?? "22.23.1",
    nodeMirror: env.NODE_MIRROR ?? "https://npmmirror.com/mirrors/node",
    piRemoteVersion: env.PI_REMOTE_VERSION ?? "0.5.0",
    piCodingAgentVersion: env.PI_CODING_AGENT_VERSION ?? "1.10.0",
    healthTimeoutMs: positiveInt(env.PI_HEALTH_TIMEOUT_MS, 30000, "PI_HEALTH_TIMEOUT_MS"),
    dataRoot: env.PI_DATA_ROOT || env.QTCLOUD_PI_DATA_ROOT || path.join(os.tmpdir(), "qtcloud-pi"),
    db: {
      host: env.QTCLOUD_PI_DB_HOST ?? "127.0.0.1",
      port: positiveInt(env.QTCLOUD_PI_DB_PORT, 5432, "QTCLOUD_PI_DB_PORT"),
      name: env.QTCLOUD_PI_DB_NAME ?? "qtcloud_pi",
      user: env.QTCLOUD_PI_DB_USER ?? "qtcloud_pi",
      password: env.QTCLOUD_PI_DB_PASSWORD,
    },
    databaseUrl: env.QTCLOUD_PI_DATABASE_URL,
  };
}
