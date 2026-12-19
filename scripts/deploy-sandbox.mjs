import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const apiKey = process.env.E2B_API_KEY;
const deepseekApiKey = process.env.DEEPSEEK_API_KEY;
const giteaBaseUrl = process.env.GITEA_BASE_URL;
const giteaToken = process.env.GITEA_TOKEN;
if (!apiKey) throw new Error("E2B_API_KEY is required");
if (!deepseekApiKey) throw new Error("DEEPSEEK_API_KEY is required");

const apiUrl = process.env.E2B_API_URL ?? "https://api.cn-hangzhou.sandbox.aliyuncs.com";
const domain = process.env.E2B_DOMAIN ?? "cn-hangzhou.sandbox.aliyuncs.com";
const template = process.env.SERVICE_TEMPLATE ?? "qtcloud-pi-service";
const servicePort = Number(process.env.SERVICE_PORT ?? 3000);
const timeoutMs = Number(process.env.SERVICE_TIMEOUT_MS ?? 60 * 60 * 1000);
const serviceE2bApiUrl = process.env.SERVICE_E2B_API_URL ?? apiUrl;
const serviceE2bDomain = process.env.SERVICE_E2B_DOMAIN ?? domain;
const servicePrivateDomain = process.env.SERVICE_PRIVATE_DOMAIN ?? "cn-hangzhou-vpc.sandbox.aliyuncs.com";
const allowPublicTraffic = process.env.SERVICE_ALLOW_PUBLIC_TRAFFIC;
const agentTemplate = process.env.AGENT_TEMPLATE ?? "base";
const piModel = process.env.PI_MODEL ?? "deepseek/deepseek-flash";

const vpc =
  process.env.VPC_ID && process.env.VSWITCH_ID && process.env.SECURITY_GROUP_ID
    ? {
        vpcId: process.env.VPC_ID,
        securityGroupId: process.env.SECURITY_GROUP_ID,
        vSwitchIds: [process.env.VSWITCH_ID],
      }
    : null;

const providerDir = path.join("src", "provider");
if (!fs.existsSync(path.join(providerDir, "dist", "index.js"))) {
  throw new Error("src/provider/dist/index.js not found, run `npm run build` first");
}
const e2bEntry = path.join(providerDir, "node_modules", "e2b", "dist", "index.mjs");
if (!fs.existsSync(e2bEntry)) {
  throw new Error("e2b not installed, run `npm ci` in src/provider first");
}
const { Sandbox } = await import(pathToFileURL(e2bEntry).href);

async function killOldSandbox(item, reason) {
  try {
    const killed = await Sandbox.kill(item.sandboxId, { apiKey, apiUrl, domain });
    console.log(`oldServiceSandbox=${item.sandboxId} reason=${reason} killed=${killed}`);
  } catch (error) {
    console.warn(
      `failed to kill old service sandbox ${item.sandboxId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function cleanupOldServiceSandboxes(currentSandboxId) {
  const connection = { apiKey, apiUrl, domain };

  const markedPaginator = Sandbox.list({
    ...connection,
    query: {
      metadata: { "qtcloud-pi-role": "service" },
      state: ["running", "paused"],
    },
  });
  while (markedPaginator.hasNext) {
    const sandboxes = await markedPaginator.nextItems();
    for (const item of sandboxes) {
      if (item.sandboxId === currentSandboxId) continue;
      await killOldSandbox(item, "service");
    }
  }

  // 旧版部署脚本未写入角色标记，默认使用 24 小时 TTL；Pi 运行时沙箱为 30 分钟，
  // 因此 base 模板上存活时长超过 1 小时的沙箱按旧服务沙箱清理。
  const legacyPaginator = Sandbox.list({
    ...connection,
    query: { template: "base", state: ["running", "paused"] },
  });
  while (legacyPaginator.hasNext) {
    const sandboxes = await legacyPaginator.nextItems();
    for (const item of sandboxes) {
      if (item.sandboxId === currentSandboxId) continue;
      if (item.metadata && item.metadata["qtcloud-pi-role"]) continue;
      const ttlMs = item.endAt.getTime() - item.startedAt.getTime();
      if (ttlMs <= 60 * 60 * 1000) continue;
      await killOldSandbox(item, "legacy-service");
    }
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qtcloud-pi-package-"));
for (const file of ["package.json", "package-lock.json"]) {
  fs.copyFileSync(path.join(providerDir, file), path.join(tmpDir, file));
}
fs.cpSync(path.join(providerDir, "dist"), path.join(tmpDir, "dist"), { recursive: true });
execFileSync("npm", ["ci", "--omit=dev"], { cwd: tmpDir, stdio: "ignore" });

const zipPath = path.join(os.tmpdir(), "qtcloud-pi-provider.zip");
fs.rmSync(zipPath, { force: true });
execFileSync("zip", ["-qr", zipPath, "."], { cwd: tmpDir });
const zipBuffer = fs.readFileSync(zipPath);
fs.rmSync(tmpDir, { recursive: true, force: true });

const sandbox = await Sandbox.create(template, {
  apiKey,
  apiUrl,
  domain,
  timeoutMs,
  metadata: {
    "qtcloud-pi-role": "service",
    ...(vpc ? { "fc.sandbox.network.vpc": JSON.stringify(vpc) } : {}),
  },
  ...(allowPublicTraffic !== undefined
    ? { network: { allowPublicTraffic: allowPublicTraffic === "true" } }
    : {}),
});

try {
  console.log("serviceSandboxId=" + sandbox.sandboxId);
  await sandbox.files.write(
    "/tmp/qtcloud-pi-provider.zip",
    zipBuffer.buffer.slice(zipBuffer.byteOffset, zipBuffer.byteOffset + zipBuffer.byteLength),
  );
  await sandbox.commands.run(
    "mkdir -p /tmp/qtcloud-pi && python3 -c \"import zipfile; zipfile.ZipFile('/tmp/qtcloud-pi-provider.zip').extractall('/tmp/qtcloud-pi')\"",
  );

  const envs = {
    PORT: String(servicePort),
    E2B_API_KEY: apiKey,
    DEEPSEEK_API_KEY: deepseekApiKey,
    E2B_API_URL: serviceE2bApiUrl,
    E2B_DOMAIN: serviceE2bDomain,
    AGENT_TEMPLATE: agentTemplate,
    PI_MODEL: piModel,
  };
  if (giteaBaseUrl) envs.GITEA_BASE_URL = giteaBaseUrl;
  if (giteaToken) envs.GITEA_TOKEN = giteaToken;
  await sandbox.commands.run(
    "cd /tmp/qtcloud-pi && node dist/index.js > /tmp/qtcloud-pi-provider.log 2>&1",
    { background: true, envs },
  );

  let healthy = false;
  for (let i = 0; i < 30; i++) {
    try {
      const result = await sandbox.commands.run(
        `curl -fsS --max-time 2 http://127.0.0.1:${servicePort}/health`,
      );
      if (result.exitCode === 0) {
        healthy = true;
        break;
      }
    } catch {
      // service not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!healthy) {
    const log = await sandbox.commands.run(
      "cat /tmp/qtcloud-pi-provider.log 2>/dev/null || true",
    ).catch(() => ({ stdout: "", stderr: "" }));
    throw new Error("service did not become healthy: " + (log.stdout || log.stderr || ""));
  }

  try {
    await cleanupOldServiceSandboxes(sandbox.sandboxId);
  } catch (error) {
    console.warn(
      `failed to clean up old service sandboxes: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const publicHost = `https://${sandbox.getHost(servicePort)}`;
  console.log("serviceHost=" + publicHost);
  console.log(
    "servicePrivateHost=" +
      `https://${servicePort}-${sandbox.sandboxId}.${servicePrivateDomain}`,
  );
  console.log("serviceStatus=healthy");
} catch (error) {
  await sandbox.kill().catch(() => undefined);
  throw error;
}
