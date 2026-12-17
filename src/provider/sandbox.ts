import { Sandbox } from "e2b";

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

export interface SandboxOptions {
  template: string;
  apiKey: string;
  apiUrl: string;
  domain: string;
  timeoutMs: number;
}

export type SandboxFactory = (options: SandboxOptions) => Promise<SandboxHandle>;

export const createE2bSandbox: SandboxFactory = async (options) => {
  const sandbox = await Sandbox.create(options.template, {
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
    domain: options.domain,
    timeoutMs: options.timeoutMs,
  });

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
};
