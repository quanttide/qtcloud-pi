import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { InvalidPathError } from "../src/provider/sandbox.js";
import { LocalExecution, resolveInside } from "../src/provider/local-exec.js";

async function createExecution(t: TestContext): Promise<LocalExecution> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-local-exec-"));
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace, { recursive: true });
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return new LocalExecution({ id: "pis-test", workspaceRoot: workspace });
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 2000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("waitFor timed out");
}

test("writeFile then readFile keeps content and creates parent dirs", async (t) => {
  const exec = await createExecution(t);
  await exec.writeFile("nested/deep/notes.md", "hello local\n");
  assert.equal(await exec.readFile("nested/deep/notes.md"), "hello local\n");
  const abs = path.join(exec.workspaceRoot, "nested/deep/notes.md");
  assert.equal(await fs.readFile(abs, "utf8"), "hello local\n");
});

test("listFiles lists sorted relative paths and filters by prefix", async (t) => {
  const exec = await createExecution(t);
  await exec.writeFile("a.txt", "a");
  await exec.writeFile("dir/b.md", "b");
  await exec.writeFile("dir/sub/c.ts", "c");

  assert.deepEqual(await exec.listFiles(), ["a.txt", "dir/b.md", "dir/sub/c.ts"]);
  assert.deepEqual(await exec.listFiles("dir/"), ["dir/b.md", "dir/sub/c.ts"]);
  assert.deepEqual(await exec.listFiles("dir"), ["dir/b.md", "dir/sub/c.ts"]);
  assert.deepEqual(await exec.listFiles("missing"), []);
  assert.deepEqual(await exec.listFiles("missing/"), []);

  const emptyRoot = path.join(exec.workspaceRoot, "empty");
  await fs.mkdir(emptyRoot, { recursive: true });
  assert.deepEqual(await exec.listFiles("empty"), []);
});

test("listFiles returns empty array when workspace does not exist", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-local-exec-"));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const exec = new LocalExecution({
    id: "pis-missing",
    workspaceRoot: path.join(root, "absent"),
  });
  assert.deepEqual(await exec.listFiles(), []);
});

test("deleteFile removes file and is idempotent", async (t) => {
  const exec = await createExecution(t);
  await exec.writeFile("docs/remove.md", "bye");
  await exec.deleteFile("docs/remove.md");
  await assert.rejects(() => exec.readFile("docs/remove.md"));
  assert.equal(await fs.stat(path.join(exec.workspaceRoot, "docs/remove.md")).catch(() => null), null);
  await exec.deleteFile("docs/never-existed.md");
  await exec.deleteFile("never/existed/deep.md");
});

test("path traversal inputs are rejected without escaping workspace", async (t) => {
  const exec = await createExecution(t);
  const outsideX = path.join(path.dirname(exec.workspaceRoot), "x");
  const outsidePasswd = path.join(path.dirname(exec.workspaceRoot), "passwd");
  const badInputs = ["../x", "/etc/passwd", "a/../../b", "dir\\x", "a\0b"];

  for (const input of badInputs) {
    assert.throws(() => resolveInside(exec.workspaceRoot, input), InvalidPathError);
    await assert.rejects(() => exec.writeFile(input, "bad"), InvalidPathError);
    await assert.rejects(() => exec.readFile(input), InvalidPathError);
    await assert.rejects(() => exec.deleteFile(input), InvalidPathError);
    await assert.rejects(() => exec.listFiles(input), InvalidPathError);
  }

  assert.equal(await fs.stat(outsideX).catch(() => null), null);
  assert.equal(await fs.stat(outsidePasswd).catch(() => null), null);
  assert.deepEqual(await exec.listFiles(), []);
});

test("run collects output and returns exit code without rejecting", async (t) => {
  const exec = await createExecution(t);
  const hello = await exec.run("printf hello");
  assert.equal(hello.exitCode, 0);
  assert.match(hello.stdout, /hello/);

  const failing = await exec.run("exit 3");
  assert.equal(failing.exitCode, 3);

  const pwd = await exec.run("pwd");
  assert.equal(pwd.exitCode, 0);
  assert.equal(realpathSync(pwd.stdout.trim()), realpathSync(exec.workspaceRoot));
});

test("run respects envs and timeoutMs", async (t) => {
  const exec = await createExecution(t);
  const env = await exec.run("printf %s \"$PI_LOCAL_TEST\"", {
    envs: { PI_LOCAL_TEST: "yes" },
  });
  assert.equal(env.exitCode, 0);
  assert.equal(env.stdout, "yes");

  const timed = await exec.run("sleep 5", { timeoutMs: 200 });
  assert.notEqual(timed.exitCode, 0);
});

test("runBackground runs detached and kill terminates background process group", async (t) => {
  const exec = await createExecution(t);
  await exec.runBackground("sleep 0.2; printf bg > marker.txt");
  const marker = path.join(exec.workspaceRoot, "marker.txt");
  await waitFor(async () => {
    const stat = await fs.stat(marker).catch(() => null);
    return stat !== null;
  });
  assert.equal(await exec.readFile("marker.txt"), "bg");

  await exec.kill();
  assert.equal(await exec.readFile("marker.txt"), "bg");

  const second = await createExecution(t);
  await second.runBackground("echo $$ > pid.txt; sleep 30");
  await waitFor(async () => {
    const stat = await fs.stat(path.join(second.workspaceRoot, "pid.txt")).catch(() => null);
    return stat !== null;
  });
  const pid = Number((await second.readFile("pid.txt")).trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  await second.kill();
  await waitFor(async () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(await second.readFile("pid.txt"), `${pid}\n`);
});

test("kill without background processes is a no-op", async (t) => {
  const exec = await createExecution(t);
  await exec.writeFile("keep.txt", "kept");
  await exec.kill();
  assert.equal(await exec.readFile("keep.txt"), "kept");
});

test("getHost returns loopback and id is preserved", async (t) => {
  const exec = await createExecution(t);
  assert.equal(exec.id, "pis-test");
  assert.equal(exec.getHost(8000), "127.0.0.1");
});
