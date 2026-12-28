import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  InvalidPathError,
  normalizeWorkspacePath,
  type CommandResult,
  type RunOptions,
} from "./sandbox.js";

export interface LocalExecutionOptions {
  id: string;
  workspaceRoot: string;
}

const DEFAULT_TIMEOUT_MS = 120000;
const TIMEOUT_EXIT_CODE = 124;
const LOCAL_HOST = "127.0.0.1";

// resolveInside 把工作区相对路径解析为绝对路径，复用 normalizeWorkspacePath 做段校验，
// 再用 path.relative 兜底防止逃逸出 workspaceRoot。
// 防 symlink 逃逸：调用方若需严格隔离，可在父目录上用 realpath 校验；当前实现不跟随
// 目标路径上的符号链接读/写，父目录由本模块创建或由调用方提供。
export function resolveInside(root: string, input: string): string {
  const normalized = normalizeWorkspacePath(input);
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, normalized);
  const rel = path.relative(absRoot, abs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new InvalidPathError("path escapes workspace root");
  }
  return abs;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (typeof pid !== "number") return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // 进程已退出
    }
  }
}

export class LocalExecution {
  readonly id: string;
  readonly workspaceRoot: string;
  private readonly background = new Set<ChildProcess>();

  constructor(options: LocalExecutionOptions) {
    this.id = options.id;
    this.workspaceRoot = path.resolve(options.workspaceRoot);
  }

  async run(command: string, options?: RunOptions): Promise<CommandResult> {
    const envs = options?.envs;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    await fs.mkdir(this.workspaceRoot, { recursive: true });
    return new Promise<CommandResult>((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", command], {
        cwd: this.workspaceRoot,
        env: { ...process.env, ...envs },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child, "SIGKILL");
      }, timeoutMs);

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const exitCode = timedOut
          ? TIMEOUT_EXIT_CODE
          : typeof code === "number"
            ? code
            : signal
              ? 1
              : 0;
        resolve({ stdout, stderr, exitCode });
      });
    });
  }

  async runBackground(command: string, options?: RunOptions): Promise<void> {
    await fs.mkdir(this.workspaceRoot, { recursive: true });
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: this.workspaceRoot,
      env: { ...process.env, ...options?.envs },
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {
      this.background.delete(child);
    });
    child.on("close", () => {
      this.background.delete(child);
    });
    this.background.add(child);
    child.unref();
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const abs = resolveInside(this.workspaceRoot, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }

  async readFile(relPath: string): Promise<string> {
    const abs = resolveInside(this.workspaceRoot, relPath);
    return fs.readFile(abs, "utf8");
  }

  async listFiles(prefix = ""): Promise<string[]> {
    const stripped = prefix.replace(/\/+$/, "");
    const cleanPrefix = stripped === "" ? "" : normalizeWorkspacePath(stripped);
    const files = (await this.walk(this.workspaceRoot, "")).sort();
    if (cleanPrefix === "") return files;
    return files.filter(
      (file) => file === cleanPrefix || file.startsWith(`${cleanPrefix}/`),
    );
  }

  async deleteFile(relPath: string): Promise<void> {
    const abs = resolveInside(this.workspaceRoot, relPath);
    await fs.rm(abs, { force: true });
  }

  getHost(_port: number): string {
    return LOCAL_HOST;
  }

  async kill(): Promise<void> {
    for (const child of this.background) {
      killProcessGroup(child, "SIGKILL");
    }
    this.background.clear();
  }

  private async walk(dir: string, relDir: string): Promise<string[]> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const result: string[] = [];
    for (const entry of entries) {
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        result.push(...(await this.walk(path.join(dir, entry.name), rel)));
      } else if (entry.isFile()) {
        result.push(rel);
      }
    }
    return result;
  }
}
