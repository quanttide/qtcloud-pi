// E2B 远程执行仅作 0.1.2-alpha.1 回退参考，alpha.2 起生产用 local-exec。
import { Sandbox, SandboxNotFoundError } from "e2b";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunOptions {
  envs?: Record<string, string>;
  timeoutMs?: number;
}

export interface SandboxHandle {
  readonly id: string;
  run(command: string, options?: RunOptions): Promise<CommandResult>;
  runBackground(command: string, options?: RunOptions): Promise<void>;
  writeFile(path: string, content: string): Promise<void>;
  readFile(path: string): Promise<string>;
  getHost(port: number): string;
  kill(): Promise<void>;
}

export interface SandboxConnectOptions {
  apiKey: string;
  apiUrl: string;
  domain: string;
  timeoutMs: number;
}

export interface SandboxOptions extends SandboxConnectOptions {
  template: string;
}

export type SandboxFactory = (options: SandboxOptions) => Promise<SandboxHandle>;
export type SandboxConnector = (id: string, options: SandboxConnectOptions) => Promise<SandboxHandle>;

function wrapSandbox(sandbox: Sandbox): SandboxHandle {
  return {
    id: sandbox.sandboxId,
    async run(command, runOptions) {
      try {
        const result = await sandbox.commands.run(command, {
          envs: runOptions?.envs,
          timeoutMs: runOptions?.timeoutMs,
        });
        return {
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
          exitCode: result.exitCode ?? 0,
        };
      } catch (error) {
        const result = (error as { result?: { exitCode?: number; stdout?: string; stderr?: string } })
          .result;
        if (result && typeof result.exitCode === "number") {
          return {
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
            exitCode: result.exitCode,
          };
        }
        throw error;
      }
    },
    async runBackground(command, runOptions) {
      await sandbox.commands.run(command, {
        background: true,
        envs: runOptions?.envs,
        timeoutMs: runOptions?.timeoutMs,
      });
    },
    async writeFile(path, content) {
      await sandbox.files.write(path, content);
    },
    async readFile(path) {
      const content = await sandbox.files.read(path);
      return String(content);
    },
    getHost(port) {
      return sandbox.getHost(port);
    },
    async kill() {
      await sandbox.kill();
    },
  };
}

export const createE2bSandbox: SandboxFactory = async (options) => {
  const sandbox = await Sandbox.create(options.template, {
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
    domain: options.domain,
    timeoutMs: options.timeoutMs,
  });
  return wrapSandbox(sandbox);
};

export const connectE2bSandbox: SandboxConnector = async (id, options) => {
  const sandbox = await Sandbox.connect(id, {
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
    domain: options.domain,
    timeoutMs: options.timeoutMs,
  });
  return wrapSandbox(sandbox);
};

export function isSandboxNotFoundError(error: unknown): boolean {
  if (error instanceof SandboxNotFoundError) return true;
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  return statusCode === 404;
}

export const WORKSPACE_ROOT = "/tmp/qtcloud-workspace";

export class InvalidPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPathError";
  }
}

// normalizeWorkspacePath 只接受工作区内的相对路径，拒绝绝对路径、反斜杠与 .. 段。
export function normalizeWorkspacePath(input: unknown): string {
  if (typeof input !== "string") {
    throw new InvalidPathError("path is required");
  }
  const raw = input.trim();
  if (!raw || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
    throw new InvalidPathError("path must be a relative workspace path");
  }
  if (raw.length > 1024) {
    throw new InvalidPathError("path is too long");
  }
  const parts = raw.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new InvalidPathError("path contains invalid segment");
  }
  return raw;
}

export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}
