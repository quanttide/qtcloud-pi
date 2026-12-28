import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { runGc, type GcReport } from "../src/provider/gc.js";
import type {
  CreateSessionInput,
  SessionRecord,
  SessionStatus,
  SessionStore,
} from "../src/provider/session-store.js";

class FakeSessionStore implements SessionStore {
  readonly records = new Map<string, SessionRecord>();
  readonly events: Array<{ id: string; type: string; actor: string | null; detail?: unknown }> =
    [];

  async migrate(): Promise<void> {}

  async create(input: CreateSessionInput): Promise<SessionRecord> {
    const now = new Date();
    const record: SessionRecord = {
      id: input.id,
      status: "active",
      model: input.model ?? null,
      template: input.template ?? null,
      nasDir: input.nasDir,
      caller: input.caller ?? null,
      externalRef: input.externalRef ?? null,
      fcInstanceId: input.fcInstanceId ?? null,
      leaseOwner: null,
      leaseExpiresAt: null,
      createdAt: now,
      lastActiveAt: now,
      expiresAt: null,
      deletedAt: null,
    };
    this.records.set(input.id, record);
    return record;
  }

  async get(id: string): Promise<SessionRecord | null> {
    return this.records.get(id) ?? null;
  }

  async touch(id: string, now: Date = new Date()): Promise<void> {
    const record = this.records.get(id);
    if (record) record.lastActiveAt = now;
  }

  async setLease(id: string, owner: string, expiresAt: Date): Promise<boolean> {
    const record = this.records.get(id);
    if (!record) return false;
    record.leaseOwner = owner;
    record.leaseExpiresAt = expiresAt;
    return true;
  }

  async clearLease(id: string, owner: string): Promise<void> {
    const record = this.records.get(id);
    if (record && record.leaseOwner === owner) {
      record.leaseOwner = null;
      record.leaseExpiresAt = null;
    }
  }

  async markStatus(id: string, status: SessionStatus, now: Date = new Date()): Promise<void> {
    const record = this.records.get(id);
    if (!record) return;
    record.status = status;
    if (status === "deleted") record.deletedAt = now;
  }

  async addEvent(id: string, type: string, actor: string | null, detail?: unknown): Promise<void> {
    this.events.push({ id, type, actor, detail });
  }

  async listActive(limit = 100): Promise<SessionRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.status === "active")
      .slice(0, limit);
  }

  async listExpiredActive(now: Date = new Date(), limit = 100): Promise<SessionRecord[]> {
    return [...this.records.values()]
      .filter(
        (record) =>
          record.status === "active" &&
          record.expiresAt !== null &&
          record.expiresAt.getTime() < now.getTime(),
      )
      .slice(0, limit);
  }

  async listDeleted(limit = 500): Promise<SessionRecord[]> {
    return [...this.records.values()]
      .filter((record) => record.status === "deleted")
      .sort((a, b) => {
        if (a.deletedAt === null && b.deletedAt === null) return 0;
        if (a.deletedAt === null) return 1;
        if (b.deletedAt === null) return -1;
        return a.deletedAt.getTime() - b.deletedAt.getTime();
      })
      .slice(0, limit);
  }

  async listAll(limit = 500): Promise<SessionRecord[]> {
    return [...this.records.values()]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  }

  async close(): Promise<void> {}
}

async function makeDataRoot(t: TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-gc-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function makeSessionDirs(root: string, id: string): Promise<string> {
  const dir = path.join(root, "sessions", id);
  await fs.mkdir(path.join(dir, "workspace"), { recursive: true });
  await fs.mkdir(path.join(dir, "agent"), { recursive: true });
  return dir;
}

test("expired active session is marked expired and its NAS dir removed", async (t) => {
  const root = await makeDataRoot(t);
  const store = new FakeSessionStore();
  const dir = await makeSessionDirs(root, "e1");
  const record = await store.create({ id: "e1", nasDir: dir });
  record.expiresAt = new Date(Date.now() - 60_000);

  const report = await runGc({ dataRoot: root, store });

  assert.equal(await exists(dir), false);
  const after = await store.get("e1");
  assert.equal(after?.status, "expired");
  assert.ok(report.expired.includes("e1"));
  assert.ok(report.removed.includes("e1"));
  const eventTypes = store.events.map((event) => event.type);
  assert.ok(eventTypes.includes("expired"));
  assert.ok(eventTypes.includes("gc_removed"));
  assert.ok(report.events.some((line) => line.includes("expired")));
  assert.ok(report.events.some((line) => line.includes("gc_removed")));
});

test("deleted session dir removed while RDS row is kept for audit", async (t) => {
  const root = await makeDataRoot(t);
  const store = new FakeSessionStore();
  const dir = await makeSessionDirs(root, "d1");
  await store.create({ id: "d1", nasDir: dir });
  await store.markStatus("d1", "deleted");

  const report = await runGc({ dataRoot: root, store });

  assert.equal(await exists(dir), false);
  const after = await store.get("d1");
  assert.ok(after);
  assert.equal(after.status, "deleted");
  assert.ok(report.removed.includes("d1"));
  assert.ok(store.events.some((event) => event.id === "d1" && event.type === "gc_removed"));
});

test("orphan NAS dir is reported but not deleted", async (t) => {
  const root = await makeDataRoot(t);
  const store = new FakeSessionStore();
  const orphan = path.join(root, "sessions", "orphan-x");
  await fs.mkdir(orphan, { recursive: true });

  const report = await runGc({ dataRoot: root, store });

  assert.ok(report.orphanDirs.includes("orphan-x"));
  assert.equal(await exists(orphan), true);
});

test("active session without NAS dir is reported in missingDirs without throwing", async (t) => {
  const root = await makeDataRoot(t);
  const store = new FakeSessionStore();
  const dir = path.join(root, "sessions", "m1");
  await store.create({ id: "m1", nasDir: dir });

  const report = await runGc({ dataRoot: root, store });

  assert.ok(report.missingDirs.includes("m1"));
  assert.equal((await store.get("m1"))?.status, "active");
  assert.equal(await exists(dir), false);
});

test("dryRun mutates nothing but still reports would-be actions", async (t) => {
  const root = await makeDataRoot(t);
  const store = new FakeSessionStore();
  const eDir = await makeSessionDirs(root, "e2");
  const eRec = await store.create({ id: "e2", nasDir: eDir });
  eRec.expiresAt = new Date(Date.now() - 60_000);
  const dDir = await makeSessionDirs(root, "d2");
  await store.create({ id: "d2", nasDir: dDir });
  await store.markStatus("d2", "deleted");
  const orphan = path.join(root, "sessions", "orphan2");
  await fs.mkdir(orphan, { recursive: true });
  const mDir = path.join(root, "sessions", "m2");
  await store.create({ id: "m2", nasDir: mDir });

  const report = await runGc({ dataRoot: root, store, dryRun: true });

  assert.equal(await exists(eDir), true);
  assert.equal(await exists(dDir), true);
  assert.equal(await exists(orphan), true);
  assert.equal((await store.get("e2"))?.status, "active");
  assert.equal((await store.get("d2"))?.status, "deleted");
  assert.equal(store.events.length, 0);
  assert.ok(report.expired.includes("e2"));
  assert.ok(report.removed.includes("e2"));
  assert.ok(report.removed.includes("d2"));
  assert.ok(report.orphanDirs.includes("orphan2"));
  assert.ok(report.missingDirs.includes("m2"));
});

test("path traversal nasDir is rejected and outside dir is untouched", async (t) => {
  const root = await makeDataRoot(t);
  const store = new FakeSessionStore();
  await fs.mkdir(path.join(root, "sessions"), { recursive: true });
  const evil = path.join(root, "evil");
  await fs.mkdir(evil, { recursive: true });
  await fs.writeFile(path.join(evil, "keep.txt"), "keep");
  await store.create({
    id: "../evil",
    nasDir: path.join(root, "sessions", "..", "evil"),
  });
  await store.markStatus("../evil", "deleted");

  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  let report: GcReport;
  try {
    report = await runGc({ dataRoot: root, store });
  } finally {
    console.error = originalError;
  }

  assert.equal(await exists(path.join(evil, "keep.txt")), true);
  assert.equal(report.removed.includes("../evil"), false);
  assert.equal(
    store.events.some((event) => event.type === "gc_removed"),
    false,
  );
  assert.ok(errors.some((line) => line.includes("unsafe")));
});
