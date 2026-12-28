import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/provider/config.js";
import { createSessionStore } from "../src/provider/session-store.js";

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://pi:pi@127.0.0.1:55432/qtcloud_pi";

interface QueryResultLike<T> {
  rows: T[];
  rowCount: number | null;
}

interface PoolLike {
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResultLike<T>>;
  end(): Promise<void>;
}

const require = createRequire(path.join(__dirname, "..", "src", "provider", "package.json"));
const pg = require("pg") as { Pool: new (options: { connectionString: string; connectionTimeoutMillis?: number }) => PoolLike };

test("SessionStore integration", async (t: TestContext) => {
  let available = false;
  const probe = new pg.Pool({
    connectionString: TEST_DATABASE_URL,
    connectionTimeoutMillis: 2000,
  });
  try {
    await probe.query("select 1");
    available = true;
  } catch {
    console.log("跳过 SessionStore 集成测试：无测试 PG");
  } finally {
    await probe.end().catch(() => undefined);
  }
  if (!available) {
    t.skip("no test postgres");
    return;
  }

  const helper = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  await helper.query("drop table if exists session_events, pi_sessions cascade");
  const store = createSessionStore(loadConfig({ QTCLOUD_PI_DATABASE_URL: TEST_DATABASE_URL }));
  try {
    await store.migrate();

    await t.test("migrate is idempotent", async () => {
      await store.migrate();
      await store.migrate();
    });

    await t.test("create and get round-trip, duplicate id rejects", async () => {
      const created = await store.create({
        id: "s-create-1",
        nasDir: "/mnt/qtcloud-pi/sessions/s-create-1",
        model: "deepseek/deepseek-flash",
        template: "base",
        caller: "qtcloud-work",
        externalRef: "ext-1",
        fcInstanceId: "fc-1",
      });
      assert.equal(created.id, "s-create-1");
      assert.equal(created.status, "active");
      assert.equal(created.nasDir, "/mnt/qtcloud-pi/sessions/s-create-1");
      assert.equal(created.model, "deepseek/deepseek-flash");
      assert.equal(created.caller, "qtcloud-work");
      assert.equal(created.externalRef, "ext-1");
      assert.equal(created.fcInstanceId, "fc-1");
      assert.ok(created.createdAt instanceof Date);
      assert.ok(created.lastActiveAt instanceof Date);
      assert.equal(created.expiresAt, null);

      const fetched = await store.get("s-create-1");
      assert.ok(fetched);
      assert.deepEqual(fetched, created);

      await assert.rejects(() => store.create({ id: "s-create-1", nasDir: "/other" }));
      assert.equal(await store.get("s-missing"), null);
    });

    await t.test("touch advances last_active_at", async () => {
      await store.create({ id: "s-touch-1", nasDir: "/nas/s-touch-1" });
      const past = new Date("2020-01-01T00:00:00.000Z");
      await helper.query("update pi_sessions set last_active_at = $2 where id = $1", [
        "s-touch-1",
        past,
      ]);
      const now = new Date();
      await store.touch("s-touch-1", now);
      const fetched = await store.get("s-touch-1");
      assert.ok(fetched);
      assert.equal(fetched.lastActiveAt.getTime(), now.getTime());
      assert.ok(fetched.lastActiveAt.getTime() > past.getTime());
    });

    await t.test("lease acquisition, renewal and release are owner-scoped", async () => {
      await store.create({ id: "s-lease-1", nasDir: "/nas/s-lease-1" });
      const future = new Date(Date.now() + 60_000);
      const later = new Date(Date.now() + 120_000);

      assert.equal(await store.setLease("s-lease-1", "inst-a", future), true);
      assert.equal(await store.setLease("s-lease-1", "inst-b", later), false);
      let fetched = await store.get("s-lease-1");
      assert.ok(fetched);
      assert.equal(fetched.leaseOwner, "inst-a");

      assert.equal(await store.setLease("s-lease-1", "inst-a", later), true);
      fetched = await store.get("s-lease-1");
      assert.ok(fetched);
      assert.equal(fetched.leaseOwner, "inst-a");
      assert.equal(fetched.leaseExpiresAt?.getTime(), later.getTime());

      await store.clearLease("s-lease-1", "inst-b");
      fetched = await store.get("s-lease-1");
      assert.ok(fetched);
      assert.equal(fetched.leaseOwner, "inst-a");

      await store.clearLease("s-lease-1", "inst-a");
      assert.equal(await store.setLease("s-lease-1", "inst-b", later), true);
      fetched = await store.get("s-lease-1");
      assert.ok(fetched);
      assert.equal(fetched.leaseOwner, "inst-b");
    });

    await t.test("markStatus deleted sets deleted_at and addEvent records audit event", async () => {
      await store.create({ id: "s-status-1", nasDir: "/nas/s-status-1" });
      const now = new Date("2025-06-01T00:00:00.000Z");
      await store.markStatus("s-status-1", "deleted", now);
      const fetched = await store.get("s-status-1");
      assert.ok(fetched);
      assert.equal(fetched.status, "deleted");
      assert.ok(fetched.deletedAt instanceof Date);
      assert.equal(fetched.deletedAt.getTime(), now.getTime());

      await store.markStatus("s-status-1", "expired", now);
      const expired = await store.get("s-status-1");
      assert.ok(expired);
      assert.equal(expired.status, "expired");
      assert.equal(expired.deletedAt?.getTime(), now.getTime());

      await store.addEvent("s-status-1", "expired", "inst-a", { reason: "ttl" });
      const events = await helper.query<{ type: string; actor: string | null; detail: unknown }>(
        "select type, actor, detail from session_events where session_id = $1",
        ["s-status-1"],
      );
      assert.equal(events.rows.length, 1);
      assert.equal(events.rows[0]?.type, "expired");
      assert.equal(events.rows[0]?.actor, "inst-a");
      assert.deepEqual(events.rows[0]?.detail, { reason: "ttl" });
    });

    await t.test("listActive and listExpiredActive filter by status and expiry", async () => {
      const pastNow = new Date("2025-01-01T00:00:00.000Z");
      await store.create({ id: "s-list-active", nasDir: "/nas/a" });
      await store.create({ id: "s-list-expired", nasDir: "/nas/b" });
      await store.create({ id: "s-list-deleted", nasDir: "/nas/c" });
      await store.markStatus("s-list-deleted", "deleted", pastNow);
      await helper.query("update pi_sessions set expires_at = $2 where id = $1", [
        "s-list-expired",
        new Date("2024-01-01T00:00:00.000Z"),
      ]);
      await helper.query("update pi_sessions set expires_at = $2 where id = $1", [
        "s-list-active",
        new Date("2030-01-01T00:00:00.000Z"),
      ]);

      const active = await store.listActive(100);
      const activeIds = active.map((s) => s.id);
      assert.ok(activeIds.includes("s-list-active"));
      assert.ok(activeIds.includes("s-list-expired"));
      assert.equal(activeIds.includes("s-list-deleted"), false);

      const expired = await store.listExpiredActive(new Date(), 100);
      const expiredIds = expired.map((s) => s.id);
      assert.ok(expiredIds.includes("s-list-expired"));
      assert.equal(expiredIds.includes("s-list-active"), false);
    });
  } finally {
    await store.close();
    await helper.end();
  }
});
