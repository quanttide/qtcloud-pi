import type { Dirent } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import {
  createSessionStore,
  type SessionRecord,
  type SessionStore,
} from "./session-store.js";

export interface GcOptions {
  dataRoot: string;
  store: SessionStore;
  now?: () => Date;
  remove?: (dir: string) => Promise<void>;
  exists?: (dir: string) => Promise<boolean>;
  actor?: string;
  dryRun?: boolean;
}

export interface GcReport {
  expired: string[];
  removed: string[];
  orphanDirs: string[];
  missingDirs: string[];
  events: string[];
}

function defaultExists(dir: string): Promise<boolean> {
  return stat(dir).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

function defaultRemove(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true });
}

export async function runGc(opts: GcOptions): Promise<GcReport> {
  const { dataRoot, store, dryRun = false } = opts;
  const now = opts.now ?? (() => new Date());
  const actor = opts.actor ?? "gc";
  const exists = opts.exists ?? defaultExists;
  const remove = opts.remove ?? defaultRemove;
  const sessionsRoot = resolve(dataRoot, "sessions");
  const report: GcReport = {
    expired: [],
    removed: [],
    orphanDirs: [],
    missingDirs: [],
    events: [],
  };
  const prefix = dryRun ? "[dry-run] " : "";

  // 1. 过期 active 会话置 expired
  const expiredRecords = await store.listExpiredActive(now(), 500);
  for (const rec of expiredRecords) {
    try {
      if (!dryRun) {
        await store.markStatus(rec.id, "expired");
        await store.addEvent(rec.id, "expired", actor, { reason: "ttl" });
      }
    } catch (error) {
      console.error(`[gc] failed to expire ${rec.id}:`, error);
      continue;
    }
    report.expired.push(rec.id);
    report.events.push(`${prefix}expired ${rec.id}`);
  }

  // 2. 回收 deleted / 刚置 expired 会话的 NAS 目录（保留 RDS 行）
  const candidates = new Map<string, SessionRecord>();
  for (const rec of await store.listDeleted(500)) candidates.set(rec.id, rec);
  for (const rec of expiredRecords) {
    if (!candidates.has(rec.id)) candidates.set(rec.id, rec);
  }

  for (const rec of candidates.values()) {
    try {
      const rawDir = rec.nasDir || join(sessionsRoot, rec.id);
      const dir = resolve(rawDir);
      if (!dir.startsWith(sessionsRoot + sep) || basename(dir) !== rec.id) {
        console.error(`[gc] skipped unsafe nasDir for ${rec.id}: ${rawDir}`);
        continue;
      }
      const present = await exists(dir);
      if (!present) continue;
      if (!dryRun) {
        await remove(dir);
        await store.addEvent(rec.id, "gc_removed", actor, { nasDir: rec.nasDir });
      }
      report.removed.push(rec.id);
      report.events.push(`${prefix}gc_removed ${rec.id} ${dir}`);
    } catch (error) {
      console.error(`[gc] failed to remove ${rec.id}:`, error);
    }
  }

  // 3. 对账 NAS 孤儿目录（只报告不自动删）
  let entries: Dirent[] = [];
  try {
    entries = await readdir(sessionsRoot, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(`[gc] failed to read ${sessionsRoot}:`, error);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const rec = await store.get(entry.name);
      if (!rec) report.orphanDirs.push(entry.name);
    } catch (error) {
      console.error(`[gc] failed to check ${entry.name}:`, error);
    }
  }

  // 4. RDS active 但 NAS 缺失（只报告，不改状态）
  const activeRecords = await store.listActive(500);
  for (const rec of activeRecords) {
    try {
      const dir = resolve(rec.nasDir || join(sessionsRoot, rec.id));
      if (!(await exists(dir))) report.missingDirs.push(rec.id);
    } catch (error) {
      console.error(`[gc] failed to check active ${rec.id}:`, error);
    }
  }

  return report;
}

const USAGE = `Usage: node dist/gc.js [--dry-run | --apply] [--data-root <path>] [--db-url <url>]

GC 与 RDS<->NAS 对账：
  1. 过期 active 会话置 expired
  2. 删除 deleted/expired 会话的 NAS 目录（保留 RDS 行）
  3. 报告 NAS 孤儿目录与 active 缺失目录
默认 dry-run，不写入任何变更；传 --apply 才真正执行删除与记账。`;

interface CliArgs {
  apply: boolean;
  dataRoot?: string;
  dbUrl?: string;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { apply: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--apply") {
      args.apply = true;
    } else if (arg === "--dry-run") {
      // 默认即 dry-run，显式传参也接受
    } else if (arg === "--data-root") {
      const value = argv[++i];
      if (!value) throw new Error("--data-root requires a value");
      args.dataRoot = value;
    } else if (arg.startsWith("--data-root=")) {
      args.dataRoot = arg.slice("--data-root=".length);
    } else if (arg === "--db-url") {
      const value = argv[++i];
      if (!value) throw new Error("--db-url requires a value");
      args.dbUrl = value;
    } else if (arg.startsWith("--db-url=")) {
      args.dbUrl = arg.slice("--db-url=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

export async function runGcCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(USAGE);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  const config = loadConfig();
  if (args.dbUrl) config.databaseUrl = args.dbUrl;
  const dataRoot = args.dataRoot ?? config.dataRoot;
  const dryRun = !args.apply;

  let store: SessionStore;
  try {
    store = createSessionStore(config);
  } catch (error) {
    console.error("[gc] failed to create session store:", error);
    return 2;
  }
  try {
    await store.migrate();
  } catch (error) {
    console.error("[gc] migration failed:", error);
    await store.close().catch(() => undefined);
    return 2;
  }

  try {
    const report = await runGc({ dataRoot, store, dryRun, actor: "gc-cli" });
    console.log(JSON.stringify(report, null, 2));
    console.log(
      `[gc] mode=${dryRun ? "dry-run" : "apply"} expired=${report.expired.length} removed=${report.removed.length} orphanDirs=${report.orphanDirs.length} missingDirs=${report.missingDirs.length}`,
    );
    return 0;
  } catch (error) {
    console.error("[gc] gc failed:", error);
    return 1;
  } finally {
    await store.close().catch(() => undefined);
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  runGcCli().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error("[gc] fatal:", error);
      process.exitCode = 1;
    },
  );
}
